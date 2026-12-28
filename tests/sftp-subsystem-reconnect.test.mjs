// Issue #39 (Plan A): explicit SFTP subsystem refusal renders a clear Chinese
// reload explanation and a confirmation-guarded reconnect SSH button, while
// 10s subsystem timeouts report the unresponsive-SFTP error, preserving Refresh
// retry recovery and guarding against misclassification, XSS, and stale confirmations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import nodeVm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';
import { readCombinedRustSources } from './helpers/repo-files.mjs';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const utilsSrc = readFileSync(new URL('../src/renderer/utils.js', import.meta.url), 'utf8');
const modalManagerSrc = readFileSync(new URL('../src/renderer/modal-manager.js', import.meta.url), 'utf8');

const SUBSYSTEM_REJECTED = 'SFTP subsystem not enabled on the server: the server rejected the "sftp" subsystem request';
const SUBSYSTEM_TIMEOUT = 'SFTP subsystem not enabled on the server: no reply to the subsystem request within 10s';
const SUBSYSTEM_SEND_TIMEOUT = 'SFTP subsystem not enabled on the server: could not send the subsystem request within 10s';
const SUBSYSTEM_TRANSPORT_ERR = 'SFTP subsystem not enabled on the server: connection reset by peer';
const CHANNEL_REFUSED = 'SFTP channel refused or unavailable (a server channel limit such as MaxSessions, or a dropped connection): AdministrativelyProhibited';
const CHANNEL_TIMEOUT = 'SFTP channel refused or unavailable (a server channel limit such as MaxSessions, or a dropped connection): no reply to the channel-open request within 10s';
const HANDSHAKE_FAILED = 'SFTP handshake failed: unexpected EOF';

const EXPECTED_CONFIRM_NO_TRANSFERS =
    '重连会断开当前终端会话，终端里正在运行的程序会被结束。服务器修改 SFTP 配置后，需要新连接才能生效。确定重连？';
const expectedConfirmWithTransfers = (n) =>
    '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 ' + n + ' 个 SFTP 传输会被取消。服务器修改 SFTP 配置后，需要新连接才能生效。确定重连？';
const EXPECTED_GENERIC_CONFIRM_NO_TRANSFERS =
    '重连会断开当前终端会话，终端里正在运行的程序会被结束。确定重连？';
const expectedGenericConfirmWithTransfers = (n) =>
    '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 ' + n + ' 个 SFTP 传输会被取消。确定重连？';

function findLatestSubsystemError(body) {
    const boxes = body.querySelectorAll('.sftp-error-state');
    return boxes.length ? boxes[boxes.length - 1] : null;
}

function buttonLabel(btn) {
    return btn.children.map(c => c.textContent || '').join('');
}

function clickButton(btn) {
    let stopped = false;
    btn.dispatch('click', { stopPropagation() { stopped = true; } });
    return stopped;
}

function captureConfirms(vm) {
    const confirms = [];
    vm.ctx.showConfirm = (msg, onOk, okText, tone, onDismiss) => {
        const entry = { msg, onOk, okText, tone, onDismiss };
        confirms.push(entry);
        return () => {};
    };
    return confirms;
}

// Bridge the REAL modal-manager.js showConfirm into the SFTP VM so tests verify
// the actual #overlay-confirm DOM, danger tone, Cancel/backdrop dismissal, and OK.
function loadConfirmHost() {
    const host = loadVm();
    host.window.addEventListener = () => {};
    host.require = (name) => {
        if (name === 'electron') return { ipcRenderer: host.ipcRenderer, webUtils: {} };
        if (name === '@xterm/xterm') return { Terminal: host.Terminal };
        if (name === '@xterm/addon-fit') return { FitAddon: host.FitAddon };
        if (name === '@xterm/addon-webgl') return { WebglAddon: host.WebglAddon };
        if (name === '@xterm/addon-search') return { SearchAddon: host.SearchAddon };
        if (name === '@xterm/addon-clipboard') return { ClipboardAddon: host.ClipboardAddon };
        if (name === '@xterm/addon-web-links') return { WebLinksAddon: class {} };
        return {};
    };
    nodeVm.runInContext(utilsSrc, host, { filename: 'utils.js' });
    nodeVm.runInContext(modalManagerSrc, host, { filename: 'modal-manager.js' });

    const mk = (id, cls) => {
        const el = host.document.createElement('div');
        if (id) el.setAttribute('id', id);
        if (cls) el.className = cls;
        return el;
    };
    host.__body.appendChild(mk('toast'));
    const overlay = mk('overlay-confirm', 'overlay');
    const backdrop = mk(null, 'overlay-backdrop');
    const msgEl = mk('confirm-msg');
    const cancelBtn = mk('confirm-cancel');
    const okBtn = mk('confirm-ok');
    overlay.appendChild(backdrop);
    overlay.appendChild(msgEl);
    overlay.appendChild(cancelBtn);
    overlay.appendChild(okBtn);
    host.__body.appendChild(overlay);
    return { host, overlay, backdrop, msgEl, cancelBtn, okBtn };
}

function spyReconnects(ctx, { invokeReal = false } = {}) {
    const calls = { tab: [], pane: [] };
    const origTab = ctx.TabManager.reconnectTab.bind(ctx.TabManager);
    const origPane = ctx.TabManager._reconnectPane.bind(ctx.TabManager);
    ctx.TabManager.reconnectTab = (id) => {
        calls.tab.push(id);
        if (invokeReal) origTab(id);
    };
    ctx.TabManager._reconnectPane = (tabId, paneId) => {
        calls.pane.push({ tabId, paneId });
        if (invokeReal) origPane(tabId, paneId);
    };
    return calls;
}

function addSplitTab(ctx, { id = 'tabSplit', focusId = 'paneR' } = {}) {
    const tab = {
        id,
        tabId: null,
        name: 'Split SSH',
        type: 'ssh',
        connected: true,
        host: 'split.example',
        user: 'ops',
        splitRoot: {
            orientation: 'h',
            ratios: [0.5, 0.5],
            children: [
                { id: 'paneL', tabId: 'sessL', name: 'Pane Left', type: 'ssh', connected: true, focused: focusId === 'paneL' },
                { id: 'paneR', tabId: 'sessR', name: 'Pane Right', type: 'ssh', connected: true, focused: focusId === 'paneR' },
            ],
        },
    };
    ctx.TabManager.tabs.push(tab);
    return tab;
}

async function openAndFailSubsystem(vm, sessionId, err = SUBSYSTEM_REJECTED) {
    const p = vm.SFTP.open(sessionId);
    await vm.drain();
    const call = vm.pending('sftp-open', c => c.args.tabId === sessionId)[0];
    assert.ok(call, `sftp-open dispatched for ${sessionId}`);
    // Support testing both raw Tauri string rejections and Error rejections.
    if (typeof err === 'string') {
        call.settled = true;
        call.reject(err);
    } else {
        vm.fail(call, err);
    }
    await vm.drain();
    await p;
}

// ── Backend contract & exact subsystem refusal vs 10s timeout classification ─

test('subsystem refusal and 10s timeout classifiers match exact contract strings', async () => {
    // SftpOpenStage::Subsystem formatting and explicit server refusal are
    // verified behaviorally by Rust's sftp_channel_reports_subsystem_stage_when_the_server_lacks_sftp
    // test; lock the full refusal contract string and the two inline 10s
    // timeout detail anchors via formatting-independent raw literals in Rust.
    const rustSrc = readCombinedRustSources(REPO_ROOT);
    assert.ok(
        rustSrc.includes(JSON.stringify(SUBSYSTEM_REJECTED)),
        'Rust subsystem refusal contract string stays aligned with frontend classifier',
    );
    assert.ok(
        rustSrc.includes('"could not send the subsystem request within 10s"'),
        'Rust subsystem send timeout detail exists in Rust sources',
    );
    assert.ok(
        rustSrc.includes('"no reply to the subsystem request within 10s"'),
        'Rust subsystem reply timeout detail exists in Rust sources',
    );

    const vm = await loadSftpVm();

    // Only explicit rejection matches _isSubsystemRefusal.
    assert.equal(vm.SFTP._isSubsystemRefusal(SUBSYSTEM_REJECTED), true, 'matches raw explicit rejection');
    assert.equal(vm.SFTP._isSubsystemRefusal(new Error(SUBSYSTEM_REJECTED)), true, 'matches Error explicit rejection');

    for (const notRefusal of [
        SUBSYSTEM_TIMEOUT,
        SUBSYSTEM_SEND_TIMEOUT,
        SUBSYSTEM_TRANSPORT_ERR,
        CHANNEL_REFUSED,
        CHANNEL_TIMEOUT,
        HANDSHAKE_FAILED,
        'SFTP not available (no SSH session)',
        'SFTP not available (session closed)',
        'SFTP not available (session replaced)',
        'Permission denied',
        'No such file',
        'No such file: /tmp/' + SUBSYSTEM_REJECTED,
        SUBSYSTEM_REJECTED + ' extra',
        '',
        null,
        undefined,
    ]) {
        assert.equal(vm.SFTP._isSubsystemRefusal(notRefusal), false,
            `_isSubsystemRefusal rejects: ${String(notRefusal)}`);
    }

    // Both 10s subsystem timeouts match _isSubsystemTimeout; everything else does not.
    for (const timeoutMsg of [SUBSYSTEM_TIMEOUT, SUBSYSTEM_SEND_TIMEOUT]) {
        assert.equal(vm.SFTP._isSubsystemTimeout(timeoutMsg), true, `matches raw timeout: ${timeoutMsg}`);
        assert.equal(vm.SFTP._isSubsystemTimeout(new Error(timeoutMsg)), true, `matches Error timeout: ${timeoutMsg}`);
    }
    for (const notTimeout of [
        SUBSYSTEM_REJECTED,
        SUBSYSTEM_TRANSPORT_ERR,
        SUBSYSTEM_TIMEOUT + ' extra',
        SUBSYSTEM_SEND_TIMEOUT + ' extra',
        'SFTP subsystem not enabled on the server: arbitrary detail within 10s',
        'SFTP subsystem not enabled on the server: <img src=x onerror=alert(1)> within 10s',
        CHANNEL_REFUSED,
        CHANNEL_TIMEOUT,
        HANDSHAKE_FAILED,
        'No such file: /tmp/' + SUBSYSTEM_TIMEOUT,
        '',
        null,
        undefined,
    ]) {
        assert.equal(vm.SFTP._isSubsystemTimeout(notTimeout), false,
            `_isSubsystemTimeout rejects: ${String(notTimeout)}`);
    }
});

test('10s subsystem timeouts show generic "SFTP 无响应" without subsystem-disabled copy or reconnect button, and allow Refresh retry', async () => {
    for (const timeoutMsg of [SUBSYSTEM_TIMEOUT, SUBSYSTEM_SEND_TIMEOUT]) {
        const vm = await loadSftpVm();
        await openAndFailSubsystem(vm, 'sessA', timeoutMsg);

        assert.equal(findLatestSubsystemError(vm.els.body), null,
            `no subsystem-refusal UI or reconnect button for timeout: ${timeoutMsg}`);
        assert.equal(vm.els.body.querySelector('.sftp-error-action'), null,
            `no reconnect action button rendered for timeout: ${timeoutMsg}`);
        assert.ok(vm.els.body.innerHTML.includes('SFTP 无响应'),
            `error body shows "SFTP 无响应" for timeout: ${timeoutMsg}`);
        assert.ok(!vm.els.body.innerHTML.includes('未启用 SFTP 子系统') && !vm.els.body.innerHTML.includes('热加载'),
            `error body does not claim SFTP is disabled for timeout: ${timeoutMsg}`);

        const toast = vm.toasts[vm.toasts.length - 1];
        assert.ok(toast && toast.isErr, `error toast emitted for timeout: ${timeoutMsg}`);
        assert.equal(toast.msg, 'SFTP 无响应', `toast reports generic "SFTP 无响应" for timeout: ${timeoutMsg}`);
        assert.ok(!toast.msg.includes('未启用 SFTP 子系统') && !toast.msg.includes('SFTP subsystem not enabled'),
            `toast never claims SFTP subsystem is disabled for timeout: ${timeoutMsg}`);

        // Refresh stays retryable and recovers once the server responds.
        assert.equal(vm.SFTP._listed, false);
        assert.equal(vm.SFTP._sessionDead, false);
        const refreshing = vm.SFTP.refresh();
        await vm.drain();
        const retry = vm.pending('sftp-open', c => c.args.tabId === 'sessA')[0];
        assert.ok(retry, `Refresh retries sftp-open after timeout: ${timeoutMsg}`);
        vm.settle(retry, { path: '/home/ops', files: [{ name: 'ok.txt', isDir: false, size: 12, mtime: 0 }] });
        await vm.drain();
        await refreshing;

        assert.equal(vm.SFTP._listed, true, 'Refresh recovered listing after subsystem timeout');
        assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('ok.txt')), 'recovered listing rendered');
    }

    // sftp-readdir 10s subsystem timeout on an unlisted pinned bind shows the unresponsive-SFTP message and stays retryable.
    {
        const vm = await loadSftpVm();
        vm.SFTP._pinned.sessA = true;
        vm.SFTP._pinnedPath.sessA = '/var/log';
        const opening = vm.SFTP.open('sessA');
        await vm.drain();
        vm.fail(vm.pending('sftp-readdir')[0], SUBSYSTEM_TIMEOUT);
        await vm.drain();
        await opening;

        assert.equal(findLatestSubsystemError(vm.els.body), null);
        assert.ok(vm.els.body.innerHTML.includes('SFTP 无响应'));
        assert.equal(vm.toasts[vm.toasts.length - 1].msg, 'SFTP 无响应');

        const refreshing = vm.SFTP.refresh();
        await vm.drain();
        const retry = vm.pending('sftp-readdir')[0];
        assert.ok(retry, 'Refresh retries pinned sftp-readdir after timeout');
        vm.settle(retry, { files: [{ name: 'syslog', isDir: false, size: 5, mtime: 0 }] });
        await vm.drain();
        await refreshing;
        assert.equal(vm.SFTP._listed, true);
    }

    // sftp-readdir 10s subsystem timeout after a listing already loaded reports the unresponsive-SFTP message and keeps the listing.
    {
        const vm = await loadSftpVm();
        const openOk = vm.SFTP.open('sessA');
        await vm.drain();
        vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [{ name: 'keep.txt', isDir: false, size: 1, mtime: 0 }] });
        await vm.drain();
        await openOk;

        const nav = vm.SFTP.navigate('/opt');
        await vm.drain();
        vm.fail(vm.pending('sftp-readdir')[0], SUBSYSTEM_SEND_TIMEOUT);
        await vm.drain();
        await nav;

        assert.equal(findLatestSubsystemError(vm.els.body), null);
        assert.equal(vm.toasts[vm.toasts.length - 1].msg, 'SFTP 无响应');
        assert.equal(vm.SFTP._listed, true, 'existing listing survives transient readdir subsystem timeout');
    }
});

test('non-subsystem rejections (Channel, Handshake, transport error, session closed) keep generic failure UI without reconnect button', async () => {
    for (const errMsg of [CHANNEL_REFUSED, CHANNEL_TIMEOUT, HANDSHAKE_FAILED, SUBSYSTEM_TRANSPORT_ERR, 'SFTP not available (session closed)']) {
        const vm = await loadSftpVm();
        const opening = vm.SFTP.open('sessA');
        await vm.drain();
        vm.fail(vm.pending('sftp-open')[0], errMsg);
        await vm.drain();
        await opening;

        assert.equal(findLatestSubsystemError(vm.els.body), null, `no subsystem UI for: ${errMsg}`);
        assert.ok(vm.els.body.innerHTML.includes('加载失败'), `generic failure state shown for: ${errMsg}`);
        assert.ok(vm.toasts.some(t => t.isErr && t.msg.includes('无法打开 SFTP: ' + errMsg)),
            `generic toast preserves backend cause for: ${errMsg}`);
    }
});

test('directory-op JSON { error } payloads (Permission denied, No such file, or spoofed text) never trigger subsystem UI or timeout', async () => {
    for (const payloadErr of ['Permission denied', 'No such file', SUBSYSTEM_REJECTED, SUBSYSTEM_TIMEOUT, SUBSYSTEM_SEND_TIMEOUT]) {
        const vm = await loadSftpVm();
        const opening = vm.SFTP.open('sessA');
        await vm.drain();
        vm.settle(vm.pending('sftp-open')[0], { error: payloadErr });
        await vm.drain();
        await opening;

        assert.equal(findLatestSubsystemError(vm.els.body), null,
            `sftp-open JSON error must never classify as subsystem refusal: ${payloadErr}`);
        assert.ok(vm.els.body.innerHTML.includes('加载失败'),
            `sftp-open JSON error keeps generic failure body: ${payloadErr}`);
        assert.ok(!vm.els.body.innerHTML.includes('SFTP 无响应'),
            `sftp-open JSON error must never classify as subsystem timeout: ${payloadErr}`);
    }

    // Same invariant on sftp-readdir JSON { error } payload.
    const vm = await loadSftpVm();
    const openOk = vm.SFTP.open('sessA');
    await vm.drain();
    vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [{ name: 'keep.txt', isDir: false, size: 1, mtime: 0 }] });
    await vm.drain();
    await openOk;

    for (const spoofed of [SUBSYSTEM_REJECTED, SUBSYSTEM_TIMEOUT]) {
        const nav = vm.SFTP.navigate('/root');
        await vm.drain();
        vm.settle(vm.pending('sftp-readdir')[0], { error: spoofed });
        await vm.drain();
        await nav;

        assert.equal(findLatestSubsystemError(vm.els.body), null,
            `sftp-readdir JSON error cannot spoof subsystem refusal: ${spoofed}`);
        assert.equal(vm.SFTP._listed, true, 'existing listing survives directory-op error');
        assert.ok(vm.toasts[vm.toasts.length - 1].msg.includes('无法访问: ' + spoofed),
            'directory-op JSON error keeps generic access toast');
    }
});

test('dead SSH session never renders subsystem reload hint or reconnect button', async () => {
    const vm = await loadSftpVm();
    const tabA = vm.ctx.TabManager.tabs.find(t => t.id === 'tabA');
    tabA.connected = false;

    const opening = vm.SFTP.open('sessA');
    await vm.drain();
    vm.fail(vm.pending('sftp-open')[0], SUBSYSTEM_REJECTED);
    await vm.drain();
    await opening;

    assert.equal(findLatestSubsystemError(vm.els.body), null,
        'disconnected owner must not get live-session subsystem hint');
    assert.ok(vm.els.body.innerHTML.includes('加载失败'));

    // Explicitly dead session via sessionDied keeps its dead-session state.
    const vm2 = await loadSftpVm();
    const p2 = vm2.SFTP.open('sessA');
    await vm2.drain();
    const call = vm2.pending('sftp-open')[0];
    vm2.ctx.TabManager.tabs.find(t => t.id === 'tabA').connected = false;
    vm2.SFTP.sessionDied('sessA');
    vm2.fail(call, SUBSYSTEM_REJECTED);
    await vm2.drain();
    await p2;

    assert.equal(vm2.SFTP._sessionDead, true);
    assert.equal(findLatestSubsystemError(vm2.els.body), null);
    assert.ok(vm2.els.body.innerHTML.includes('会话已断开'));
});

// ── Rendering, toast, and XSS safety ────────────────────────────────────────

test('explicit subsystem refusal renders Chinese hot-reload explanation and "重连 SSH" button without XSS', async () => {
    const vm = await loadSftpVm();
    await openAndFailSubsystem(vm, 'sessA', SUBSYSTEM_REJECTED);

    const box = findLatestSubsystemError(vm.els.body);
    assert.ok(box, 'subsystem error container rendered');
    const title = box.querySelector('.sftp-error-title');
    const hint = box.querySelector('.sftp-error-hint');
    const btn = box.querySelector('.sftp-error-action');
    assert.ok(title && title.textContent.includes('未启用 SFTP 子系统'), `title rendered: ${title && title.textContent}`);
    assert.ok(hint && hint.textContent.includes('不会热加载') && hint.textContent.includes('重连 SSH'),
        `hint explains non-hot-reload and reconnect: ${hint && hint.textContent}`);
    assert.ok(btn && btn.tagName === 'BUTTON' && btn.type === 'button', 'action rendered as <button type="button">');
    assert.equal(buttonLabel(btn), '重连 SSH');
    assert.equal(btn.getAttribute('onclick'), null, 'no inline onclick attribute');
    assert.equal(btn.onclick, undefined, 'no inline onclick handler');

    const toast = vm.toasts[vm.toasts.length - 1];
    assert.ok(toast && toast.isErr, 'error toast emitted');
    assert.ok(toast.msg.includes('SFTP') && toast.msg.includes('热加载') && toast.msg.includes('重连 SSH'),
        `toast explains non-hot-reload and reconnect: ${toast.msg}`);

    // Dock-button contract: mousedown prevents focus theft from terminal.
    let prevented = false;
    btn.dispatch('mousedown', { preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'mousedown calls preventDefault');

    // Hostile payloads under the subsystem prefix (with or without timeout suffix)
    // never match explicit refusal and never leak HTML into the panel body.
    for (const hostile of [
        'SFTP subsystem not enabled on the server: <img src=x onerror=alert(1)>',
        'SFTP subsystem not enabled on the server: <img src=x onerror=alert(1)> within 10s',
    ]) {
        const vmHostile = await loadSftpVm();
        await openAndFailSubsystem(vmHostile, 'sessA', hostile);
        assert.equal(findLatestSubsystemError(vmHostile.els.body), null, `hostile detail never renders subsystem box: ${hostile}`);
        assert.ok(!vmHostile.els.body.innerHTML.includes('<img') && !vmHostile.els.body.innerHTML.includes('onerror='),
            `raw hostile backend detail must not leak into DOM: ${vmHostile.els.body.innerHTML}`);
    }
});

test('sftp-readdir explicit subsystem refusal (pinned path or mid-session channel death) renders subsystem UI, closes breadcrumb edit, and blocks upload', async () => {
    const vm = await loadSftpVm();
    const openOk = vm.SFTP.open('sessA');
    await vm.drain();
    vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [{ name: 'old.txt', isDir: false, size: 1, mtime: 0 }] });
    await vm.drain();
    await openOk;
    assert.equal(vm.SFTP._listed, true);

    // Stage an active breadcrumb editor before the background refresh fails.
    vm.SFTP._editPath();
    assert.equal(vm.SFTP._editingPath, true, 'staging: breadcrumb path editor active');

    const nav = vm.SFTP.navigate('/home/a', { refresh: true });
    await vm.drain();
    vm.fail(vm.pending('sftp-readdir')[0], SUBSYSTEM_REJECTED);
    await vm.drain();
    await nav;

    assert.equal(vm.SFTP._listed, false, 'stale listing flag cleared when SFTP subsystem is refused');
    assert.equal(vm.SFTP._files.length, 0, 'stale file rows cleared');
    assert.equal(vm.SFTP._editingPath, false, 'active breadcrumb edit closed on subsystem refusal');
    assert.equal(vm.SFTP._captureUploadOwner(), null, 'upload gate refuses unloaded subsystem-error state');
    const box = findLatestSubsystemError(vm.els.body);
    assert.ok(box && box.querySelector('.sftp-error-action'), 'subsystem reconnect UI rendered on readdir refusal');
});

// ── Confirmation modal & reconnect dispatch (plain SSH tab and split pane) ──

test('clicking "重连 SSH" opens showConfirm (okText "重连", default danger tone); Cancel does not reconnect; Confirm reconnects plain SSH tab', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const calls = spyReconnects(vm.ctx, { invokeReal: true });
    await openAndFailSubsystem(vm, 'sessA');

    const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    const stopped = clickButton(btn);
    assert.equal(stopped, true, 'click stops propagation');

    // Confirm modal opened; reconnect has NOT fired yet.
    assert.equal(confirms.length, 1, 'showConfirm invoked once');
    assert.equal(confirms[0].msg, EXPECTED_CONFIRM_NO_TRANSFERS);
    assert.equal(confirms[0].okText, '重连', 'confirm button label is "重连"');
    assert.equal(confirms[0].tone, undefined, 'keeps default danger tone');
    assert.deepEqual(calls.tab, [], 'clicking button alone does not reconnect before confirmation');
    assert.deepEqual(calls.pane, []);
    assert.equal(vm.SFTP.isOpen, true, 'dock stays open while awaiting confirmation');

    // User dismisses/cancels (onOk is not called): nothing reconnects.
    if (typeof confirms[0].onDismiss === 'function') confirms[0].onDismiss();
    assert.deepEqual(calls.tab, [], 'cancelling confirm does not reconnect');
    assert.equal(vm.SFTP.isOpen, true);

    // User clicks again and confirms: plain SSH tab reconnects via TabManager.reconnectTab(tab.id).
    clickButton(btn);
    assert.equal(confirms.length, 2);
    confirms[1].onOk();

    assert.deepEqual(calls.tab, ['tabA'], 'plain SSH tab reconnects with tab.id after confirm');
    assert.deepEqual(calls.pane, [], 'plain SSH tab does not call _reconnectPane');

    // Verify real tabs.js prepareReconnect ran cleanly: dock tears down the
    // dead binding while keeping tabA in _openTabs so SFTP auto-reopens once
    // the reconnected SSH session connects (#47).
    const tabA = vm.ctx.TabManager.tabs.find(t => t.id === 'tabA');
    assert.equal(vm.SFTP.isOpen, false, 'reconnect tears down the SFTP dock');
    assert.equal(vm.SFTP._tabId, null, 'SFTP binding cleared');
    assert.equal(vm.SFTP._openTabs.has('tabA'), true, 'tab open state preserved across reconnect (#47)');
    assert.equal(tabA.tabId, null, 'old backend id cleared on tab');
    assert.equal(tabA.connected, false, 'tab marked disconnected for reconnect window');
    assert.equal(tabA._reconnectPending, true, 'reconnect scheduled');
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'ssh-disconnect' && s.payload?.tabId === 'sessA'),
        'old SSH backend disconnected');

    // Second click on the same button after teardown opens no modal and does not re-dispatch.
    clickButton(btn);
    assert.equal(confirms.length, 2, 'post-teardown click does not reopen confirm');
    assert.deepEqual(calls.tab, ['tabA'], 'double-click after teardown does not re-dispatch');
});

test('real modal-manager.js showConfirm renders danger tone "重连" button; Cancel/backdrop abort and OK reconnects', async () => {
    const vm = await loadSftpVm();
    const { host, overlay, backdrop, msgEl, cancelBtn, okBtn } = loadConfirmHost();
    vm.ctx.showConfirm = host.showConfirm;
    const calls = spyReconnects(vm.ctx, { invokeReal: true });
    await openAndFailSubsystem(vm, 'sessA');

    const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

    // 1. Open and click Cancel.
    clickButton(btn);
    assert.equal(overlay.classList.contains('open'), true, 'confirm overlay opened');
    assert.equal(msgEl.textContent, EXPECTED_CONFIRM_NO_TRANSFERS);
    assert.equal(okBtn.textContent, '重连', 'OK button text set to "重连"');
    assert.equal(okBtn.className, 'btn-danger', 'OK button uses default danger tone');
    cancelBtn.dispatch('click');
    assert.equal(overlay.classList.contains('open'), false, 'cancel closes overlay');
    assert.deepEqual(calls.tab, [], 'cancel does not reconnect');

    // 2. Open and click backdrop.
    clickButton(btn);
    assert.equal(overlay.classList.contains('open'), true);
    backdrop.dispatch('click');
    assert.equal(overlay.classList.contains('open'), false, 'backdrop closes overlay');
    assert.deepEqual(calls.tab, [], 'backdrop dismiss does not reconnect');

    // 3. Open and click OK.
    clickButton(btn);
    assert.equal(overlay.classList.contains('open'), true);
    okBtn.dispatch('click');
    assert.equal(overlay.classList.contains('open'), false, 'OK closes overlay');
    assert.deepEqual(calls.tab, ['tabA'], 'OK dispatches reconnectTab');
    assert.equal(vm.SFTP.isOpen, false, 'dock closed on confirmed reconnect');
});

test('clicking "重连 SSH" confirms and reconnects a split SSH pane via TabManager._reconnectPane(tab.id, pane.id)', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit', focusId: 'paneR' });
    vm.ctx.TabManager.activeId = 'tabSplit';
    const calls = spyReconnects(vm.ctx, { invokeReal: true });

    await openAndFailSubsystem(vm, 'sessR');
    const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    clickButton(btn);

    assert.equal(confirms.length, 1, 'split pane reconnect asks confirmation first');
    assert.equal(confirms[0].msg, EXPECTED_CONFIRM_NO_TRANSFERS);
    assert.equal(confirms[0].okText, '重连');
    assert.equal(confirms[0].tone, undefined);
    assert.deepEqual(calls.pane, [], 'no reconnect before confirm');

    confirms[0].onOk();

    assert.deepEqual(calls.tab, [], 'split SSH pane does not route through reconnectTab');
    assert.deepEqual(calls.pane, [{ tabId: 'tabSplit', paneId: 'paneR' }],
        'split SSH pane passes (tab.id, pane.id) to _reconnectPane');

    // Verify real tabs.js _reconnectPane ran only on paneR and left paneL intact.
    const [paneL, paneR] = vm.ctx.getAllPanes(splitTab);
    assert.equal(paneR.tabId, null, 'target pane session cleared');
    assert.equal(paneR._reconnectPending, true, 'target pane reconnect scheduled');
    assert.equal(paneL.tabId, 'sessL', 'sibling pane session untouched');
    assert.equal(paneL.connected, true, 'sibling pane stays connected');
    assert.equal(vm.SFTP.isOpen, false, 'SFTP dock closed on pane reconnect');
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'ssh-disconnect' && s.payload?.tabId === 'sessR'),
        'only the target pane SSH session disconnected');
});

test('confirm message counts active TransferManager transfers on the target session and excludes completed, cancelled, failed, and other-session entries', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    await openAndFailSubsystem(vm, 'sessA');
    const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

    // Two active transfers on sessA (one upload, one download).
    const activeUp = vm.TransferManager.add('up.bin', 'upload', 'sessA', undefined, '/tmp/up.bin');
    const activeDown = vm.TransferManager.add('down.bin', 'download', 'sessA', 'C:\\down.bin');
    // Completed transfer on sessA (removed from _transfers into _history).
    const completed = vm.TransferManager.add('done.txt', 'download', 'sessA', 'C:\\done.txt');
    vm.TransferManager.complete(completed);
    // Cancelled transfer on sessA (still inside _transfers with cancelled: true until removal timer fires).
    const cancelled = vm.TransferManager.add('cancelled.bin', 'upload', 'sessA', undefined, '/tmp/cancelled.bin');
    vm.TransferManager.cancel(cancelled);
    // Synthetic lingering done / failed / errored entries on sessA, plus
    // malformed entries (empty/null tabId) to pin the !sessionId guard.
    vm.TransferManager._transfers.push(
        { id: 901, name: 'lingering-done', type: 'upload', tabId: 'sessA', done: true, cancelled: false },
        { id: 902, name: 'failed-entry', type: 'upload', tabId: 'sessA', done: false, cancelled: false, failed: true },
        { id: 903, name: 'errored-entry', type: 'download', tabId: 'sessA', done: false, cancelled: false, error: 'I/O error' },
        { id: 904, name: 'empty-tab', type: 'upload', tabId: '', done: false, cancelled: false },
        { id: 905, name: 'null-tab', type: 'download', tabId: null, done: false, cancelled: false },
    );
    // Active transfers on a DIFFERENT session (sessB).
    vm.TransferManager.add('other1.bin', 'upload', 'sessB', undefined, '/tmp/other1.bin');
    vm.TransferManager.add('other2.bin', 'download', 'sessB', 'C:\\other2.bin');

    assert.equal(vm.SFTP._countActiveTransfers('sessA'), 2, 'counts only active transfers on sessA');
    assert.equal(vm.SFTP._countActiveTransfers('sessB'), 2, 'counts only active transfers on sessB');
    assert.equal(vm.SFTP._countActiveTransfers(''), 0, 'empty sessionId guard ignores empty-tab entry');
    assert.equal(vm.SFTP._countActiveTransfers(null), 0, 'null sessionId guard ignores null-tab entry');

    // Pin t && and Array.isArray guards in isolation without leaving a null
    // entry behind for TransferManager._render().
    const savedTransfers = vm.TransferManager._transfers;
    try {
        vm.TransferManager._transfers = [null, ...savedTransfers];
        assert.equal(vm.SFTP._countActiveTransfers('sessA'), 2, 'null slot in _transfers is ignored safely');
        vm.TransferManager._transfers = null;
        assert.equal(vm.SFTP._countActiveTransfers('sessA'), 0, 'non-array _transfers safely returns 0');
    } finally {
        vm.TransferManager._transfers = savedTransfers;
    }

    clickButton(btn);
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].msg, expectedConfirmWithTransfers(2));
    assert.equal(confirms[0].okText, '重连');
    assert.equal(confirms[0].tone, undefined);

    // Cancelling one active transfer drops the count to 1.
    vm.TransferManager.cancel(activeUp);
    assert.equal(vm.SFTP._countActiveTransfers('sessA'), 1);
    clickButton(btn);
    assert.equal(confirms[1].msg, expectedConfirmWithTransfers(1));

    // Completing the last active transfer restores the zero-transfer message.
    vm.TransferManager.complete(activeDown);
    assert.equal(vm.SFTP._countActiveTransfers('sessA'), 0);
    clickButton(btn);
    assert.equal(confirms[2].msg, EXPECTED_CONFIRM_NO_TRANSFERS);
});

test('_confirmSshReconnect defaults to generic non-SFTP-config copy and forwards onDismiss (options object or bare function)', async () => {
    const vm = await loadSftpVm();
    const { host, overlay, cancelBtn, okBtn, msgEl } = loadConfirmHost();
    vm.ctx.showConfirm = host.showConfirm;

    // 1. Generic copy with 0 active transfers and options-object onDismiss.
    let confirmed = 0;
    let dismissed = 0;
    vm.SFTP._confirmSshReconnect('sessA', () => { confirmed++; }, { onDismiss: () => { dismissed++; } });
    assert.equal(overlay.classList.contains('open'), true);
    assert.equal(msgEl.textContent, EXPECTED_GENERIC_CONFIRM_NO_TRANSFERS);
    assert.equal(okBtn.textContent, '重连');
    assert.equal(okBtn.className, 'btn-danger');
    cancelBtn.dispatch('click');
    assert.equal(confirmed, 0, 'cancel does not invoke onConfirm');
    assert.equal(dismissed, 1, 'options.onDismiss fires on cancel');

    // 2. Generic copy with active transfers and bare-function onDismiss.
    vm.TransferManager.add('a.bin', 'upload', 'sessA', undefined, '/tmp/a.bin');
    vm.TransferManager.add('b.bin', 'download', 'sessA', 'C:\\b.bin');
    let bareDismissed = 0;
    vm.SFTP._confirmSshReconnect('sessA', () => { confirmed++; }, () => { bareDismissed++; });
    assert.equal(msgEl.textContent, expectedGenericConfirmWithTransfers(2));
    cancelBtn.dispatch('click');
    assert.equal(confirmed, 0);
    assert.equal(bareDismissed, 1, 'bare function third arg acts as onDismiss');

    // 3. Confirm invokes onConfirm and does not invoke onDismiss.
    let okDismissed = 0;
    vm.SFTP._confirmSshReconnect('sessA', () => { confirmed++; }, { onDismiss: () => { okDismissed++; } });
    okBtn.dispatch('click');
    assert.equal(confirmed, 1, 'OK invokes onConfirm');
    assert.equal(okDismissed, 0, 'OK does not invoke onDismiss');
});

// ── Staleness re-validation inside onOk (while confirm modal is open) ───────

test('staleness re-validation inside onOk: tab switch, close, rebind, epoch/seq bump, pending req, or session death while modal is open safely no-ops', async () => {
    // 1. Active tab switched to tabB while modal is open (without updateTarget).
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.ctx.TabManager.activeId = 'tabB';
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'switching active tab while modal is open blocks onOk');
        assert.deepEqual(calls.pane, []);
    }

    // 2. Active tab switched and SFTP rebound to sessB while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.ctx.TabManager.activeId = 'tabB';
        const openB = vm.SFTP.open('sessB');
        await vm.drain();
        vm.settle(vm.pending('sftp-open', c => c.args.tabId === 'sessB')[0], { path: '/home/b', files: [] });
        await vm.drain();
        await openB;

        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'rebinding to sessB while modal is open never reconnects tabA or tabB');
        assert.deepEqual(calls.pane, []);
    }

    // 3. SFTP panel closed while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.SFTP.close();
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'closing panel while modal is open blocks onOk');
    }

    // 4. SFTP panel suspended while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.SFTP._suspend();
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'suspending panel while modal is open blocks onOk');
    }

    // 5. Panel closed and reopened on the SAME session (epoch bumped) while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.SFTP.close();
        const reopen = vm.SFTP.open('sessA');
        await vm.drain();
        vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [] });
        await vm.drain();
        await reopen;

        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'epoch bump on same session while modal is open blocks onOk');
    }

    // 6. Same-epoch navigate() completes (seq bumped) while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        const nav = vm.SFTP.navigate('/tmp');
        await vm.drain();
        vm.settle(vm.pending('sftp-readdir')[0], { files: [] });
        await vm.drain();
        await nav;

        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'seq bump while modal is open blocks onOk');
    }

    // 7. Pending refresh() (_viewReq non-null) while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        const refreshing = vm.SFTP.refresh();
        await vm.drain();
        assert.ok(vm.SFTP._viewReq, 'staging: _viewReq is pending');
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'pending _viewReq while modal is open blocks onOk');
        vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [] });
        await vm.drain();
        await refreshing;
    }

    // 8. Session dies via sessionDied while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.ctx.TabManager.tabs.find(t => t.id === 'tabA').connected = false;
        vm.SFTP.sessionDied('sessA');
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'session death while modal is open blocks onOk');
    }

    // 9. Tab starts closing (_closingTabs) while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        vm.ctx.TabManager._closingTabs.add('tabA');
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'closing tab while modal is open blocks onOk');
    }

    // 10. Split pane closing or focus moved to sibling pane while modal is open.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit', focusId: 'paneR' });
        vm.ctx.TabManager.activeId = 'tabSplit';
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessR');
        clickButton(findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action'));
        assert.equal(confirms.length, 1);

        const [paneL, paneR] = vm.ctx.getAllPanes(splitTab);
        paneR.focused = false;
        paneL.focused = true;
        confirms[0].onOk();
        assert.deepEqual(calls.pane, [], 'focus shift to sibling pane while modal is open blocks onOk');

        // Restore focus but mark pane closing.
        paneL.focused = false;
        paneR.focused = true;
        paneR._closing = true;
        confirms[0].onOk();
        assert.deepEqual(calls.pane, [], 'closing pane while modal is open blocks onOk');
    }

    // 11. Direct _reconnectBoundSession('sessA') with omitted epoch/seq still snapshots
    //     both at modal-open time so a mid-dialog seq or epoch change blocks onOk.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA'), true);
        assert.equal(confirms.length, 1);

        vm.SFTP._reqSeq++;
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'snapshotted seq blocks onOk even when caller omitted expectedSeq');
    }
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA'), true);
        assert.equal(confirms.length, 1);

        vm.SFTP._viewEpoch++;
        confirms[0].onOk();
        assert.deepEqual(calls.tab, [], 'snapshotted epoch blocks onOk even when caller omitted expectedEpoch');
    }
});

// ── Pre-confirm stale-click guards ──────────────────────────────────────────

test('stale-click guard: rebinding to another tab/session blocks the old button from opening confirm or reconnecting either tab', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const calls = spyReconnects(vm.ctx);
    await openAndFailSubsystem(vm, 'sessA');
    const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

    // User switches to tabB and opens SFTP there.
    vm.ctx.TabManager.activeId = 'tabB';
    const openB = vm.SFTP.open('sessB');
    await vm.drain();
    vm.settle(vm.pending('sftp-open', c => c.args.tabId === 'sessB')[0], { path: '/home/b', files: [] });
    await vm.drain();
    await openB;

    clickButton(oldBtn);
    assert.equal(confirms.length, 0, 'stale button does not even open confirm modal');
    assert.deepEqual(calls.tab, [], 'old button does not reconnect tabA or tabB after rebind');
    assert.deepEqual(calls.pane, []);
});

test('stale-click guard: closing, suspending, or switching active tab before click blocks confirm and reconnect', async () => {
    // Case 1: panel closed
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
        vm.SFTP.close();
        clickButton(oldBtn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'closed panel button is inert');
    }

    // Case 2: panel suspended (binding still holds sessA, but dock is hidden)
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
        vm.ctx.TabManager.tabs.push({ id: 'tabLocal', tabId: 'local_1', name: 'PowerShell', type: 'local', connected: true });
        vm.ctx.TabManager.activeId = 'tabLocal';
        vm.SFTP.updateTarget();
        assert.equal(vm.SFTP.isOpen, false);
        assert.equal(vm.SFTP._tabId, 'sessA');
        clickButton(oldBtn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'suspended panel button is inert');
    }

    // Case 3: close + reopen on the SAME session bumps view epoch
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
        vm.SFTP.close();
        const reopen = vm.SFTP.open('sessA');
        await vm.drain();
        vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [] });
        await vm.drain();
        await reopen;
        clickButton(oldBtn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'previous-epoch button is inert even on same session');
    }

    // Case 4: active tab changed before updateTarget settled
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
        vm.ctx.TabManager.activeId = 'tabB';
        clickButton(oldBtn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'button cannot reconnect a background tab');
    }

    // Case 5: session died after the error rendered
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
        vm.ctx.TabManager.tabs.find(t => t.id === 'tabA').connected = false;
        vm.SFTP.sessionDied('sessA');
        clickButton(oldBtn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'dead session button is inert');
    }

    // Case 6: split pane focus moves to sibling pane before click
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit', focusId: 'paneR' });
        vm.ctx.TabManager.activeId = 'tabSplit';
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessR');
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

        const [paneL, paneR] = vm.ctx.getAllPanes(splitTab);
        paneR.focused = false;
        paneL.focused = true;
        vm.SFTP.updateTarget();
        await vm.drain();
        vm.settle(vm.pending('sftp-open', c => c.args.tabId === 'sessL')[0], { path: '/home/l', files: [] });
        await vm.drain();

        clickButton(oldBtn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'stale split button never calls reconnectTab');
        assert.deepEqual(calls.pane, [], 'stale split button never reconnects sibling pane or old pane');
    }
});

// ── Refresh retry recovery stays intact ─────────────────────────────────────

test('Refresh keeps retrying sftp-open after subsystem refusal and recovers if server enables SFTP', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const calls = spyReconnects(vm.ctx);

    // First open fails with exact Rust SftpOpenStage::Subsystem explicit rejection.
    await openAndFailSubsystem(vm, 'sessA', SUBSYSTEM_REJECTED);
    const firstBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    assert.ok(firstBtn, 'first failure renders reconnect button');
    assert.equal(vm.SFTP._listed, false);
    assert.equal(vm.SFTP._sessionDead, false);

    // First Refresh still fails (OpenSSH per-connection child keeps old config):
    // old button becomes stale, fresh button works.
    const refresh1 = vm.SFTP.refresh();
    await vm.drain();
    const retry1 = vm.pending('sftp-open')[0];
    assert.ok(retry1, 'first refresh retries sftp-open');
    vm.fail(retry1, SUBSYSTEM_REJECTED);
    await vm.drain();
    await refresh1;

    clickButton(firstBtn);
    assert.equal(confirms.length, 0, 'button from prior attempt does not open confirm after refresh');
    assert.deepEqual(calls.tab, [], 'button from prior attempt is invalidated after refresh');

    const secondBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    assert.ok(secondBtn && secondBtn !== firstBtn, 'fresh reconnect button rendered');

    // Second Refresh succeeds (non-OpenSSH server or hot-reload capable daemon).
    const refresh2 = vm.SFTP.refresh();
    await vm.drain();
    const retry2 = vm.pending('sftp-open')[0];
    assert.ok(retry2, 'second refresh retries sftp-open');
    vm.settle(retry2, { path: '/home/ops', files: [{ name: 'ok.txt', isDir: false, size: 42, mtime: 0 }] });
    await vm.drain();
    await refresh2;

    assert.equal(vm.SFTP._listed, true, 'refresh recovered listing');
    assert.equal(vm.SFTP._path, '/home/ops');
    assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('ok.txt')), 'recovered file rendered');

    // Previous button is now inert once listing recovered.
    clickButton(secondBtn);
    assert.equal(confirms.length, 0);
    assert.deepEqual(calls.tab, [], 'error button cannot reconnect after listing recovered');
});

// ── Unmasked guard-pinning tests (_reconnectBoundSession & _resolveLiveSshOwner) ──

test('guard pinning: expectedSeq blocks stale click after a same-epoch navigate()', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const calls = spyReconnects(vm.ctx);
    await openAndFailSubsystem(vm, 'sessA', SUBSYSTEM_REJECTED);
    const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    const epochBefore = vm.SFTP._viewEpoch;
    const seqBefore = vm.SFTP._reqSeq;

    // A same-epoch navigate() keeps _viewEpoch unchanged while advancing _reqSeq.
    const nav = vm.SFTP.navigate('/tmp');
    await vm.drain();
    vm.settle(vm.pending('sftp-readdir')[0], { files: [{ name: 'a.txt', isDir: false, size: 1, mtime: 0 }] });
    await vm.drain();
    await nav;

    assert.equal(vm.SFTP._viewEpoch, epochBefore, 'epoch unchanged across navigate()');
    assert.ok(vm.SFTP._reqSeq > seqBefore, '_reqSeq advanced by navigate()');
    assert.equal(vm.SFTP.isOpen, true);
    assert.equal(vm.SFTP._tabId, 'sessA');
    assert.equal(vm.SFTP._sessionDead, false);
    assert.equal(vm.SFTP._viewReq, null);
    assert.equal(vm.SFTP.currentTargetTabId(), 'sessA');

    // Every guard except expectedSeq passes: oldBtn is blocked solely by _reqSeq !== expectedSeq.
    clickButton(oldBtn);
    assert.equal(confirms.length, 0);
    assert.deepEqual(calls.tab, [], 'oldBtn blocked solely by _reqSeq mismatch on same epoch');
    assert.equal(vm.SFTP._reconnectBoundSession('sessA', epochBefore, seqBefore), false,
        'explicit stale expectedSeq returns false on same epoch');
    assert.equal(vm.SFTP._reconnectBoundSession('sessA', epochBefore, vm.SFTP._reqSeq), true,
        'control: current expectedSeq opens confirm');
    assert.equal(confirms.length, 1);
    confirms[0].onOk();
    assert.deepEqual(calls.tab, ['tabA']);
});

test('guard pinning: unsettled _viewReq blocks reconnect until request settles', async () => {
    // 1. Unsettled same-epoch navigate() (sftp-readdir pending): every guard
    //    except _viewReq passes when expectedEpoch/expectedSeq match or are omitted.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA', SUBSYSTEM_REJECTED);

        const nav = vm.SFTP.navigate('/tmp');
        await vm.drain();
        assert.ok(vm.SFTP._viewReq, 'staging: _viewReq is non-null while navigate is pending');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA'), false,
            'unmasked _viewReq guard blocks reconnect (omitted epoch/seq)');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA', vm.SFTP._viewEpoch, vm.SFTP._reqSeq), false,
            'unmasked _viewReq guard blocks reconnect even with matching epoch/seq');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
        vm.settle(vm.pending('sftp-readdir')[0], { files: [] });
        await vm.drain();
        await nav;
    }

    // 2. Unsettled refresh() (sftp-open pending) keeps oldBtn and direct calls blocked.
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA', SUBSYSTEM_REJECTED);
        const oldBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

        const refreshing = vm.SFTP.refresh();
        await vm.drain();
        assert.ok(vm.SFTP._viewReq, 'staging: _viewReq is non-null while refresh is pending');
        clickButton(oldBtn);
        assert.equal(vm.SFTP._reconnectBoundSession('sessA'), false,
            'unmasked _viewReq guard blocks reconnect during pending refresh');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA', vm.SFTP._viewEpoch, vm.SFTP._reqSeq), false,
            'unmasked _viewReq guard blocks reconnect with current epoch/seq during pending refresh');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
        vm.settle(vm.pending('sftp-open')[0], { path: '/home/a', files: [] });
        await vm.drain();
        await refreshing;
    }
});

test('guard pinning: each individual guard in _reconnectBoundSession blocks in isolation', async () => {
    // 1. !sessionId
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        assert.equal(vm.SFTP._reconnectBoundSession(''), false, 'empty sessionId refused');
        assert.equal(vm.SFTP._reconnectBoundSession(null), false, 'null sessionId refused');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
    }

    // 2. !this.isOpen (via _suspend() WITHOUT switching activeId so _tabId and currentTargetTabId still match)
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        vm.SFTP._suspend();
        assert.equal(vm.SFTP.isOpen, false);
        assert.equal(vm.SFTP._tabId, 'sessA');
        assert.equal(vm.SFTP.currentTargetTabId(), 'sessA');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA'), false,
            '!this.isOpen alone blocks reconnect when expectedEpoch/expectedSeq are omitted');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
    }

    // 3. this._sessionDead (tab.connected still true, dock open, _tabId matches)
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        vm.SFTP._sessionDead = true;
        assert.equal(vm.SFTP.isOpen, true);
        assert.equal(vm.SFTP._tabId, 'sessA');
        assert.equal(vm.SFTP.currentTargetTabId(), 'sessA');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA'), false,
            '_sessionDead alone blocks reconnect');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
    }

    // 4. this._tabId !== sessionId (activeId switched to tabB so currentTargetTabId === 'sessB'
    //    and _resolveLiveSshOwner('sessB') is live, while _tabId is still 'sessA')
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        vm.ctx.TabManager.activeId = 'tabB';
        assert.equal(vm.SFTP.isOpen, true);
        assert.equal(vm.SFTP._tabId, 'sessA');
        assert.equal(vm.SFTP.currentTargetTabId(), 'sessB');
        assert.equal(vm.SFTP._reconnectBoundSession('sessB'), false,
            '_tabId !== sessionId alone blocks reconnect');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
    }

    // 5. expectedEpoch mismatch without expectedSeq
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        assert.equal(vm.SFTP._reconnectBoundSession('sessA', vm.SFTP._viewEpoch - 1), false,
            'expectedEpoch mismatch alone blocks reconnect when expectedSeq is omitted');
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, []);
    }
});

test('guard pinning: _resolveLiveSshOwner rejects disconnected split pane, closing pane, and closing tab, and supports mixed-split SSH pane', async () => {
    // 1. Split tab connected with live sibling paneL, but focused paneR is disconnected.
    {
        const vm = await loadSftpVm();
        const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit', focusId: 'paneR' });
        const [, paneR] = vm.ctx.getAllPanes(splitTab);
        paneR.connected = false;
        vm.ctx.TabManager.activeId = 'tabSplit';

        assert.equal(vm.SFTP._resolveLiveSshOwner('sessR'), null,
            'disconnected split pane refused even while tab and sibling pane stay connected');
        const opening = vm.SFTP.open('sessR');
        await vm.drain();
        vm.fail(vm.pending('sftp-open')[0], SUBSYSTEM_REJECTED);
        await vm.drain();
        await opening;
        assert.equal(findLatestSubsystemError(vm.els.body), null,
            'disconnected split pane does not render live-session subsystem hint');
        assert.ok(vm.els.body.innerHTML.includes('加载失败'));
    }

    // 2. pane._closing === true (unmasked: paneR.connected is true so currentTargetTabId() still returns 'sessR')
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit', focusId: 'paneR' });
        vm.ctx.TabManager.activeId = 'tabSplit';
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessR');
        const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

        const [, paneR] = vm.ctx.getAllPanes(splitTab);
        paneR._closing = true;
        assert.equal(vm.SFTP.currentTargetTabId(), 'sessR', 'staging: currentTargetTabId still matches');
        assert.equal(vm.SFTP._resolveLiveSshOwner('sessR'), null, 'closing pane rejected by _resolveLiveSshOwner');
        clickButton(btn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.pane, [], 'closing split pane cannot be reconnected');
    }

    // 3. TabManager._closingTabs.has(tab.id) (unmasked: tab.connected is true so currentTargetTabId() still returns 'sessA')
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const calls = spyReconnects(vm.ctx);
        await openAndFailSubsystem(vm, 'sessA');
        const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');

        vm.ctx.TabManager._closingTabs.add('tabA');
        assert.equal(vm.SFTP.currentTargetTabId(), 'sessA', 'staging: currentTargetTabId still matches');
        assert.equal(vm.SFTP._resolveLiveSshOwner('sessA'), null, 'closing tab rejected by _resolveLiveSshOwner');
        clickButton(btn);
        assert.equal(confirms.length, 0);
        assert.deepEqual(calls.tab, [], 'closing tab cannot be reconnected');
    }

    // 4. Mixed-split tab (tab.type === 'local' with a focused SSH pane) confirms and routes through _reconnectPane(tab.id, pane.id)
    {
        const vm = await loadSftpVm();
        const confirms = captureConfirms(vm);
        const mixedTab = {
            id: 'tabMixed',
            tabId: null,
            name: 'Mixed Split',
            type: 'local',
            connected: true,
            splitRoot: {
                orientation: 'h',
                ratios: [0.5, 0.5],
                children: [
                    { id: 'paneLoc', tabId: 'local_1', name: 'PowerShell', type: 'local', connected: true, focused: false },
                    { id: 'paneSsh', tabId: 'sessMixed', name: 'Prod SSH', type: 'ssh', connected: true, focused: true },
                ],
            },
        };
        vm.ctx.TabManager.tabs.push(mixedTab);
        vm.ctx.TabManager.activeId = 'tabMixed';
        const calls = spyReconnects(vm.ctx, { invokeReal: true });

        await openAndFailSubsystem(vm, 'sessMixed');
        const btn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
        assert.ok(btn, 'mixed-split SSH pane renders subsystem reconnect button');
        clickButton(btn);
        assert.equal(confirms.length, 1);
        confirms[0].onOk();

        assert.deepEqual(calls.tab, [], 'mixed-split SSH pane must not call reconnectTab (tab.type is local)');
        assert.deepEqual(calls.pane, [{ tabId: 'tabMixed', paneId: 'paneSsh' }],
            'mixed-split SSH pane dispatches _reconnectPane(tab.id, pane.id)');
        const [paneLoc, paneSsh] = vm.ctx.getAllPanes(mixedTab);
        assert.equal(paneSsh.tabId, null, 'SSH pane session cleared by real _reconnectPane');
        assert.equal(paneSsh._reconnectPending, true, 'SSH pane reconnect scheduled');
        assert.equal(paneLoc.tabId, 'local_1', 'local sibling pane untouched');
    }
});

test('UX round-trip: switching away to local tab and back retries sftp-open with a fresh working button while invalidating the old one', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const calls = spyReconnects(vm.ctx, { invokeReal: true });
    vm.ctx.TabManager.tabs.push({ id: 'tabLocal', tabId: 'local_1', name: 'PowerShell', type: 'local', connected: true });

    await openAndFailSubsystem(vm, 'sessA', SUBSYSTEM_REJECTED);
    const preSwitchBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    assert.ok(preSwitchBtn, 'initial failure renders reconnect button');

    // Switch away to local tab: dock suspends while keeping tabA in _openTabs.
    vm.ctx.TabManager.activeId = 'tabLocal';
    vm.SFTP.updateTarget();
    assert.equal(vm.SFTP.isOpen, false, 'dock suspended on local tab');

    // Switch back to tabA: updateTarget() rebinds and retries sftp-open.
    vm.ctx.TabManager.activeId = 'tabA';
    vm.SFTP.updateTarget();
    await vm.drain();
    const retry = vm.pending('sftp-open', c => c.args.tabId === 'sessA')[0];
    assert.ok(retry, 'switching back retries sftp-open');
    vm.fail(retry, SUBSYSTEM_REJECTED);
    await vm.drain();

    const freshBtn = findLatestSubsystemError(vm.els.body).querySelector('.sftp-error-action');
    assert.ok(freshBtn && freshBtn !== preSwitchBtn, 'fresh reconnect button rendered after returning');

    // Pre-switch button remains invalidated.
    clickButton(preSwitchBtn);
    assert.equal(confirms.length, 0);
    assert.deepEqual(calls.tab, [], 'pre-switch button is inert after round-trip');

    // Fresh button opens confirm and reconnects tabA cleanly upon confirmation.
    clickButton(freshBtn);
    assert.equal(confirms.length, 1);
    confirms[0].onOk();
    assert.deepEqual(calls.tab, ['tabA'], 'fresh button reconnects tabA');
    assert.equal(vm.SFTP.isOpen, false, 'dock closed on reconnect');
});

test('reconnect-restore NoChannel explicit subsystem refusal preserves remembered cwd and restores panel after confirmed reconnect (#47 + #39)', async () => {
    const vm = await loadSftpVm();
    const confirms = captureConfirms(vm);
    const calls = spyReconnects(vm.ctx, { invokeReal: true });
    const tabA = vm.ctx.TabManager.tabs.find(t => t.id === 'tabA');
    tabA.host = '10.0.0.1';
    tabA.port = 22;
    tabA.user = 'root';

    // Simulate a prior committed directory before a reconnect where SFTP is temporarily refused.
    const endpoint = vm.SFTP._sessionEndpoint(tabA, null);
    tabA._sftpLastCwd = { path: '/srv/app', endpoint, sessionId: 'sessPrev', pinned: false };
    vm.SFTP._openTabs.add('tabA');
    vm.SFTP.onSessionConnected(tabA, null, 'sessA', { startDirApplied: false });
    assert.equal(vm.SFTP._reconnectRestore.sessA, '/srv/app', 'onSessionConnected hydrates _reconnectRestore before updateTarget');
    vm.SFTP.updateTarget();
    await vm.drain();

    const restoreReq = vm.pending('sftp-readdir', c => c.args.tabId === 'sessA' && c.args.path === '/srv/app')[0];
    assert.ok(restoreReq, 'reconnect restore attempts sftp-readdir on remembered /srv/app');
    vm.fail(restoreReq, SUBSYSTEM_REJECTED);
    await vm.drain();

    // Reconnect memory is preserved on NoChannel refusal while subsystem UI + button render.
    assert.equal(vm.SFTP._lastPath.sessA, '/srv/app', '_lastPath preserved on reconnect-restore NoChannel refusal');
    assert.equal(vm.SFTP._reconnectRestore.sessA, '/srv/app', '_reconnectRestore preserved on NoChannel refusal');
    assert.equal(tabA._sftpLastCwd?.path, '/srv/app', 'owner._sftpLastCwd preserved on NoChannel refusal');
    assert.equal(vm.SFTP._listed, false, '_listed cleared on subsystem refusal');
    assert.equal(vm.SFTP._captureUploadOwner(), null, 'uploads stay gated while subsystem refused');

    const btn = findLatestSubsystemError(vm.els.body)?.querySelector('.sftp-error-action');
    assert.ok(btn, 'subsystem refusal button rendered during reconnect restore');

    // Confirming reconnect tears down dock binding while keeping tabA open and memory intact.
    clickButton(btn);
    assert.equal(confirms.length, 1);
    confirms[0].onOk();
    assert.deepEqual(calls.tab, ['tabA']);
    assert.equal(vm.SFTP.isOpen, false);
    assert.equal(vm.SFTP._openTabs.has('tabA'), true, 'open state kept across confirmed reconnect');
    assert.equal(tabA._sftpLastCwd?.path, '/srv/app', 'remembered cwd survives confirmed reconnect');

    // Simulate the new SSH session connecting after server enables SFTP (distinct session id).
    tabA.tabId = 'sessA2';
    tabA.connected = true;
    tabA._reconnectPending = false;
    vm.SFTP.onSessionConnected(tabA, null, 'sessA2', { startDirApplied: false });
    assert.equal(vm.SFTP._reconnectRestore.sessA2, '/srv/app', 'onSessionConnected hydrates _reconnectRestore for the new session');
    vm.SFTP.updateTarget();
    await vm.drain();

    const restoredReq = vm.pending('sftp-readdir', c => c.args.tabId === 'sessA2' && c.args.path === '/srv/app')[0];
    assert.ok(restoredReq, 'panel auto-reopens after confirmed reconnect and restores /srv/app');
    vm.settle(restoredReq, { files: [{ name: 'index.js', isDir: false, size: 128, mtime: 0 }] });
    await vm.drain();

    assert.equal(vm.SFTP.isOpen, true);
    assert.equal(vm.SFTP._path, '/srv/app');
    assert.equal(vm.SFTP._listed, true);
    assert.equal(vm.SFTP._files.length, 1);
});

test('reconnect-restore NoChannel 10s subsystem timeout preserves remembered cwd, shows unresponsive UI, and recovers via Refresh (#47 + #39)', async () => {
    const vm = await loadSftpVm();
    const tabA = vm.ctx.TabManager.tabs.find(t => t.id === 'tabA');
    tabA.host = '10.0.0.1';
    tabA.port = 22;
    tabA.user = 'root';

    const endpoint = vm.SFTP._sessionEndpoint(tabA, null);
    tabA._sftpLastCwd = { path: '/var/log', endpoint, sessionId: 'sessPrev', pinned: false };
    vm.SFTP._openTabs.add('tabA');
    vm.SFTP.onSessionConnected(tabA, null, 'sessA', { startDirApplied: false });
    assert.equal(vm.SFTP._reconnectRestore.sessA, '/var/log', 'onSessionConnected hydrates _reconnectRestore before updateTarget');
    vm.SFTP.updateTarget();
    await vm.drain();

    const restoreReq = vm.pending('sftp-readdir', c => c.args.tabId === 'sessA' && c.args.path === '/var/log')[0];
    assert.ok(restoreReq, 'reconnect restore attempts /var/log');
    vm.fail(restoreReq, SUBSYSTEM_TIMEOUT);
    await vm.drain();

    assert.equal(vm.SFTP._lastPath.sessA, '/var/log', '_lastPath preserved on reconnect-restore timeout');
    assert.equal(vm.SFTP._reconnectRestore.sessA, '/var/log', '_reconnectRestore preserved on timeout');
    assert.equal(tabA._sftpLastCwd?.path, '/var/log', 'owner._sftpLastCwd preserved on timeout');
    assert.equal(findLatestSubsystemError(vm.els.body), null, 'timeout must not render subsystem-disabled button');
    assert.ok(vm.els.body.innerHTML.includes('SFTP 无响应'), 'timeout renders generic unresponsive state');

    // Refresh retries the preserved remembered directory and recovers.
    const refreshing = vm.SFTP.refresh();
    await vm.drain();
    const retryReq = vm.pending('sftp-readdir', c => c.args.tabId === 'sessA' && c.args.path === '/var/log')[0];
    assert.ok(retryReq, 'Refresh retries remembered /var/log after reconnect-restore timeout');
    vm.settle(retryReq, { files: [{ name: 'syslog', isDir: false, size: 64, mtime: 0 }] });
    await refreshing;

    assert.equal(vm.SFTP._path, '/var/log');
    assert.equal(vm.SFTP._listed, true);
    assert.equal(vm.SFTP._files[0].name, 'syslog');
});
