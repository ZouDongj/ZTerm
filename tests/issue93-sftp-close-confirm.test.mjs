// Issue #93: confirm before closing tabs, panes, or the window — or
// reconnecting an SSH session — when in-flight SFTP transfers would be
// cancelled. Exercises the real sftp-transfer-guard.js, sftp-path.js,
// transfer-manager.js, sftp.js, tabs.js,
// main.js (_handleBeforeQuit / saveConfig), and modal-manager.js (showConfirm /
// closeAllOverlays).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import nodeVm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const require = createRequire(import.meta.url);
const SftpTransferGuard = require('../src/renderer/sftp-transfer-guard.js');
const { getAllPanes } = require('../src/renderer/split-layout.js');

const utilsSrc = readFileSync(new URL('../src/renderer/utils.js', import.meta.url), 'utf8');
const modalManagerSrc = readFileSync(new URL('../src/renderer/modal-manager.js', import.meta.url), 'utf8');
const mainSrc = readFileSync(new URL('../src/renderer/main.js', import.meta.url), 'utf8');
const rendererHtml = readFileSync(new URL('../src/renderer.html', import.meta.url), 'utf8');

const saveConfigSrc = mainSrc.match(/function saveConfig\(\) \{[\s\S]*?\n\}/)?.[0];
const revealWindowSrc = mainSrc.match(/async function _revealWindowForPrompt\(\) \{[\s\S]*?\n\}/)?.[0];
const handleBeforeQuitSrc = mainSrc.match(/async function _handleBeforeQuit\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(saveConfigSrc && revealWindowSrc && handleBeforeQuitSrc,
    'production saveConfig, _revealWindowForPrompt, and _handleBeforeQuit extracted from main.js');

const SUBSYSTEM_REJECTED = 'SFTP subsystem not enabled on the server: the server rejected the "sftp" subsystem request';

// Install the real modal-manager.js showConfirm / closeAllOverlays (after utils.js)
// into a VM context with the real #overlay-confirm DOM structure so tests verify
// actual DOM state, danger tone, Cancel safe-default focus, backdrop click, and Esc.
function installRealShowConfirm(ctx) {
    const origAdd = ctx.window.addEventListener;
    ctx.window.addEventListener = () => {};
    const origRequire = ctx.require;
    ctx.require = (name) => {
        if (name === 'electron') return { ipcRenderer: ctx.ipcRenderer, webUtils: ctx.webUtils || {} };
        if (name === '@xterm/xterm') return { Terminal: ctx.Terminal };
        if (name === '@xterm/addon-fit') return { FitAddon: ctx.FitAddon };
        if (name === '@xterm/addon-webgl') return { WebglAddon: ctx.WebglAddon };
        if (name === '@xterm/addon-search') return { SearchAddon: ctx.SearchAddon };
        if (name === '@xterm/addon-clipboard') return { ClipboardAddon: ctx.ClipboardAddon };
        if (name === '@xterm/addon-web-links') return { WebLinksAddon: class {} };
        return origRequire ? origRequire(name) : {};
    };
    const origShowToast = ctx.showToast;
    nodeVm.runInContext(utilsSrc, ctx, { filename: 'utils.js' });
    nodeVm.runInContext(modalManagerSrc, ctx, { filename: 'modal-manager.js' });
    ctx.window.addEventListener = origAdd;
    if (origShowToast) ctx.showToast = origShowToast;

    const mk = (id, cls) => {
        const el = ctx.document.createElement('div');
        if (id) el.setAttribute('id', id);
        if (cls) el.className = cls;
        return el;
    };
    if (!ctx.document.getElementById('toast')) ctx.__body.appendChild(mk('toast'));
    const overlay = mk('overlay-confirm', 'overlay');
    const backdrop = mk(null, 'overlay-backdrop');
    const msgEl = mk('confirm-msg');
    const cancelBtn = mk('confirm-cancel');
    const okBtn = mk('confirm-ok');
    overlay.appendChild(backdrop);
    overlay.appendChild(msgEl);
    overlay.appendChild(cancelBtn);
    overlay.appendChild(okBtn);
    ctx.__body.appendChild(overlay);

    const opens = [];
    const realShowConfirm = ctx.showConfirm;
    ctx.showConfirm = (msg, onOk, okText, tone, onDismiss) => {
        opens.push({ msg, okText, tone });
        return realShowConfirm(msg, onOk, okText, tone, onDismiss);
    };

    return { overlay, backdrop, msgEl, cancelBtn, okBtn, opens };
}

function addSplitTab(ctx, {
    id = 'tabSplit',
    panes = [
        { id: 'paneL', tabId: 'sessL', name: 'Pane Left', type: 'ssh', connected: true, focused: false },
        { id: 'paneR', tabId: 'sessR', name: 'Pane Right', type: 'ssh', connected: true, focused: true },
    ],
    type = 'ssh',
} = {}) {
    const tab = {
        id,
        tabId: null,
        name: 'Split SSH',
        type,
        connected: true,
        host: 'split.example',
        user: 'ops',
        splitRoot: {
            orientation: 'h',
            ratios: panes.map(() => 1 / panes.length),
            children: panes,
        },
    };
    ctx.TabManager.tabs.push(tab);
    return tab;
}

function flushQuit() {
    return new Promise(r => setImmediate(r)).then(() => new Promise(r => setImmediate(r)));
}

// ── 1. Pure SftpTransferGuard unit tests ────────────────────────────────────

test('SftpTransferGuard pure API: isActiveTransfer, countActiveTransfers, collectTabSessionIds, and confirm formatters', () => {
    // isActiveTransfer
    assert.equal(SftpTransferGuard.isActiveTransfer({ tabId: 's1', done: false, cancelled: false }), true);
    assert.equal(SftpTransferGuard.isActiveTransfer({ tabId: 's1' }), true);
    assert.equal(SftpTransferGuard.isActiveTransfer({ tabId: 's1', done: true, cancelled: false }), false);
    assert.equal(SftpTransferGuard.isActiveTransfer({ tabId: 's1', done: false, cancelled: true }), false);
    assert.equal(SftpTransferGuard.isActiveTransfer({ tabId: 's1', done: false, cancelled: false, failed: true }), false);
    assert.equal(SftpTransferGuard.isActiveTransfer({ tabId: 's1', done: false, cancelled: false, error: 'EOF' }), false);
    assert.equal(SftpTransferGuard.isActiveTransfer(null), false);
    assert.equal(SftpTransferGuard.isActiveTransfer(undefined), false);
    assert.equal(SftpTransferGuard.isActiveTransfer('not-an-object'), false);

    // countActiveTransfers (scoped vs global)
    const transfers = [
        { id: 1, tabId: 'sessA', done: false, cancelled: false },
        { id: 2, tabId: 'sessA', done: false, cancelled: false },
        { id: 3, tabId: 'sessA', done: true, cancelled: false },
        { id: 4, tabId: 'sessA', done: false, cancelled: true },
        { id: 5, tabId: 'sessA', done: false, cancelled: false, failed: true },
        { id: 6, tabId: 'sessA', done: false, cancelled: false, error: 'denied' },
        { id: 7, tabId: 'sessB', done: false, cancelled: false },
        { id: 8, tabId: '', done: false, cancelled: false },
        { id: 9, tabId: null, done: false, cancelled: false },
        null,
    ];
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, ['sessA']), 2);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, 'sessA'), 2);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, new Set(['sessA', 'sessB'])), 3);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, ['sessA', 'sessA', 'sessB']), 3);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, []), 0);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, ''), 0);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, [null, '', undefined]), 0);
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, null), 5, 'null sessionIds counts all active transfers globally');
    assert.equal(SftpTransferGuard.countActiveTransfers(transfers, undefined), 5, 'undefined sessionIds counts all active transfers globally');
    assert.equal(SftpTransferGuard.countActiveTransfers(null, null), 0);

    // collectTabSessionIds
    const tabs = [
        { id: 't1', type: 'ssh', tabId: 'sess1' },
        { id: 't2', type: 'settings', tabId: 'ignored-settings' },
        { id: 't3', type: 'ssh', tabId: '' },
        {
            id: 't4',
            type: 'ssh',
            tabId: null,
            splitRoot: {
                orientation: 'h',
                ratios: [0.5, 0.5],
                children: [
                    { id: 'p1', tabId: 'sess2' },
                    {
                        orientation: 'v',
                        ratios: [0.5, 0.5],
                        children: [
                            { id: 'p2', tabId: 'sess3' },
                            { id: 'p3', tabId: 'sessClosing', _closing: true },
                        ],
                    },
                ],
            },
        },
        { id: 't5', type: 'ssh', tabId: 'sess1' }, // duplicate session id deduped
        null,
    ];
    assert.deepEqual(
        SftpTransferGuard.collectTabSessionIds(tabs, getAllPanes),
        ['sess1', 'sess2', 'sess3'],
    );
    assert.deepEqual(SftpTransferGuard.collectTabSessionIds([], getAllPanes), []);
    assert.deepEqual(SftpTransferGuard.collectTabSessionIds(null, getAllPanes), []);

    // formatTransferCloseConfirm & formatTransferReconnectConfirm
    assert.deepEqual(
        SftpTransferGuard.formatTransferCloseConfirm(3),
        { message: '有 3 个传输正在进行，关闭后会被取消。确定关闭？', okText: '关闭' },
    );
    assert.deepEqual(
        SftpTransferGuard.formatTransferReconnectConfirm(2),
        {
            message: '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 2 个 SFTP 传输会被取消。确定重连？',
            okText: '重连',
        },
    );
    assert.deepEqual(
        SftpTransferGuard.formatTransferReconnectConfirm(0, '服务器修改 SFTP 配置后，需要新连接才能生效。'),
        {
            message: '重连会断开当前终端会话，终端里正在运行的程序会被结束。服务器修改 SFTP 配置后，需要新连接才能生效。确定重连？',
            okText: '重连',
        },
    );

    // renderer.html script load order: sftp-transfer-guard.js before tabs.js, transfer-manager.js, sftp.js, and main.js.
    const guardIdx = rendererHtml.indexOf('renderer/sftp-transfer-guard.js');
    const tabsIdx = rendererHtml.indexOf('renderer/tabs.js');
    const tmIdx = rendererHtml.indexOf('renderer/transfer-manager.js');
    const sftpIdx = rendererHtml.indexOf('renderer/sftp.js');
    const mainIdx = rendererHtml.indexOf('renderer/main.js');
    assert.ok(guardIdx > 0, 'renderer.html loads sftp-transfer-guard.js');
    assert.ok(guardIdx < tabsIdx && guardIdx < tmIdx && guardIdx < sftpIdx && guardIdx < mainIdx,
        'sftp-transfer-guard.js loads before tabs.js, transfer-manager.js, sftp.js, and main.js');
});

// ── 2. TabManager.closeTab (single + split + last-tab + staleness) ──────────

test('closeTab: 0 transfers closes immediately; >0 transfers confirms with Cancel/Esc/Confirm; terminal transfers ignored; last tab does not prompt', async () => {
    const vm = await loadSftpVm();
    const ui = installRealShowConfirm(vm.ctx);
    vm.ctx.TabManager.tabs.push({ id: 'tabC', tabId: 'sessC', name: 'Host C', type: 'ssh', connected: true });

    // Terminal states (completed, cancelled, failed, errored) do not trigger confirm.
    const doneId = vm.TransferManager.add('done.bin', 'download', 'sessC', 'C:\\done.bin');
    vm.TransferManager.complete(doneId);
    const cancelId = vm.TransferManager.add('cancel.bin', 'upload', 'sessC', undefined, '/tmp/cancel.bin');
    vm.TransferManager.cancel(cancelId);
    vm.TransferManager._transfers.push(
        { id: 801, name: 'failed.bin', type: 'upload', tabId: 'sessC', done: false, cancelled: false, failed: true },
        { id: 802, name: 'err.bin', type: 'download', tabId: 'sessC', done: false, cancelled: false, error: 'EIO' },
    );

    vm.ctx.TabManager.closeTab('tabC');
    assert.equal(ui.opens.length, 0, '0 active transfers closes immediately without confirmation');
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabC'), false, 'tabC closed immediately');

    // Active transfers on tabA prompt before closing.
    vm.TransferManager.add('up.bin', 'upload', 'sessA', undefined, '/tmp/up.bin');
    vm.TransferManager.add('down.bin', 'download', 'sessA', 'C:\\down.bin');
    vm.TransferManager.add('other.bin', 'upload', 'sessB', undefined, '/tmp/other.bin');

    vm.ctx.TabManager.closeTab('tabA');
    assert.equal(ui.opens.length, 1);
    assert.equal(ui.overlay.classList.contains('open'), true);
    assert.equal(ui.msgEl.textContent, '有 2 个传输正在进行，关闭后会被取消。确定关闭？');
    assert.equal(ui.okBtn.textContent, '关闭');
    assert.equal(ui.okBtn.className, 'btn-danger');
    assert.equal(vm.ctx.document.activeElement, ui.cancelBtn, 'safe default focuses Cancel button');
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabA'), true, 'tabA stays alive before confirmation');

    // Cancel keeps tabA alive.
    ui.cancelBtn.dispatch('click');
    assert.equal(ui.overlay.classList.contains('open'), false);
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabA'), true, 'Cancel preserves tabA');
    assert.ok(!vm.ctx.__sends.some(s => s.cmd === 'pty-destroy' && s.payload?.tabId === 'sessA'));

    // Esc (closeAllOverlays) keeps tabA alive.
    vm.ctx.TabManager.closeTab('tabA');
    assert.equal(ui.opens.length, 2);
    vm.ctx.closeAllOverlays();
    assert.equal(ui.overlay.classList.contains('open'), false);
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabA'), true, 'Esc preserves tabA');

    // Confirm closes tabA (committed immediately, then removed after fade timer).
    vm.ctx.TabManager.closeTab('tabA');
    assert.equal(ui.opens.length, 3);
    ui.okBtn.dispatch('click');
    assert.equal(ui.overlay.classList.contains('open'), false);
    assert.equal(vm.ctx.TabManager._closingTabs.has('tabA'), true, 'Confirm commits tabA to close immediately');
    vm.ctx.__tq.advance(500);
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabA'), false, 'Confirm closes tabA');
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'pty-destroy' && s.payload?.tabId === 'sessA'));

    // Last remaining tab (tabB has 1 active transfer): closing is refused without prompting.
    assert.equal(vm.ctx.TabManager.aliveCount(), 1);
    vm.ctx.TabManager.closeTab('tabB');
    assert.equal(ui.opens.length, 3, 'last tab never opens a transfer confirmation modal');
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabB'), true, 'last tab remains open');
});

test('closeTab on split tab aggregates active transfers across all panes and re-validates stale targets on Confirm', async () => {
    const vm = await loadSftpVm();
    const ui = installRealShowConfirm(vm.ctx);
    const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit' });

    // Transfers on BOTH panes (paneL unfocused: 1, paneR focused: 2) + unrelated tabA: 4.
    vm.TransferManager.add('l1.bin', 'upload', 'sessL', undefined, '/tmp/l1.bin');
    vm.TransferManager.add('r1.bin', 'download', 'sessR', 'C:\\r1.bin');
    vm.TransferManager.add('r2.bin', 'upload', 'sessR', undefined, '/tmp/r2.bin');
    vm.TransferManager.add('a1.bin', 'upload', 'sessA', undefined, '/tmp/a1.bin');

    vm.ctx.TabManager.closeTab(splitTab.id);
    assert.equal(ui.opens.length, 1);
    assert.equal(ui.msgEl.textContent, '有 3 个传输正在进行，关闭后会被取消。确定关闭？',
        'split tab close sums active transfers across all panes and excludes other tabs');

    // Cancel preserves split tab.
    ui.backdrop.dispatch('click');
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === splitTab.id), true);

    // Confirm closes split tab and destroys both pane sessions.
    vm.ctx.TabManager.closeTab(splitTab.id);
    assert.equal(ui.opens.length, 2);
    ui.okBtn.dispatch('click');
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === splitTab.id), false);
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'pty-destroy' && s.payload?.tabId === 'sessL'));
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'pty-destroy' && s.payload?.tabId === 'sessR'));

    // Stale target: if all other tabs close while confirm is open, confirming
    // does not violate the last-tab guard.
    vm.ctx.TabManager.closeTab('tabA');
    assert.equal(ui.opens.length, 3);
    vm.ctx.TabManager.closeTab('tabB', { skipTransferConfirm: true });
    assert.equal(vm.ctx.TabManager.aliveCount(), 1);
    ui.okBtn.dispatch('click');
    assert.equal(vm.ctx.TabManager.tabs.some(t => t.id === 'tabA'), true,
        'stale confirm respects last-tab invariant when tabA became the sole tab');
});

// ── 3. TabManager._closePane ────────────────────────────────────────────────

test('_closePane: 0 transfers closes immediately; >0 transfers scopes to target pane and re-validates on Confirm', async () => {
    const vm = await loadSftpVm();
    const ui = installRealShowConfirm(vm.ctx);
    const splitTab = addSplitTab(vm.ctx, {
        id: 'tabSplit',
        panes: [
            { id: 'pane1', tabId: 'sess1', name: 'P1', type: 'ssh', connected: true, focused: false },
            { id: 'pane2', tabId: 'sess2', name: 'P2', type: 'ssh', connected: true, focused: true },
            { id: 'pane3', tabId: 'sess3', name: 'P3', type: 'ssh', connected: true, focused: false },
        ],
    });

    // Only pane2 has active transfers; pane1 has 0.
    vm.TransferManager.add('p2a.bin', 'upload', 'sess2', undefined, '/tmp/p2a.bin');
    vm.TransferManager.add('p2b.bin', 'download', 'sess2', 'C:\\p2b.bin');

    // Closing pane1 (0 transfers) does not prompt even though sibling pane2 has 2.
    vm.ctx.TabManager._closePane(splitTab.id, 'pane1');
    assert.equal(ui.opens.length, 0, 'closing pane with 0 transfers does not prompt');
    assert.equal(vm.ctx.getAllPanes(splitTab).some(p => p.id === 'pane1'), false, 'pane1 closed');

    // Closing pane2 (2 transfers) opens confirm; Cancel preserves it.
    vm.ctx.TabManager._closePane(splitTab.id, 'pane2');
    assert.equal(ui.opens.length, 1);
    assert.equal(ui.msgEl.textContent, '有 2 个传输正在进行，关闭后会被取消。确定关闭？');
    assert.equal(ui.okBtn.textContent, '关闭');
    ui.cancelBtn.dispatch('click');
    const p2AfterCancel = vm.ctx.findPane(splitTab, 'pane2');
    assert.ok(p2AfterCancel && !p2AfterCancel._closing && p2AfterCancel.tabId === 'sess2',
        'Cancel leaves pane2 intact');

    // Stale confirm: if the tab starts closing while the pane modal is open, Confirm no-ops.
    vm.ctx.TabManager._closePane(splitTab.id, 'pane2');
    assert.equal(ui.opens.length, 2);
    vm.ctx.TabManager._closingTabs.add(splitTab.id);
    ui.okBtn.dispatch('click');
    assert.equal(vm.ctx.findPane(splitTab, 'pane2')._closing, undefined,
        'stale pane confirm no-ops if parent tab is already closing');
    vm.ctx.TabManager._closingTabs.delete(splitTab.id);

    // Confirm closes pane2 while pane3 survives (collapsing the split onto tabSplit after fade timer).
    vm.ctx.TabManager._closePane(splitTab.id, 'pane2');
    assert.equal(ui.opens.length, 3);
    ui.okBtn.dispatch('click');
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'pty-destroy' && s.payload?.tabId === 'sess2'));
    vm.ctx.__tq.advance(500);
    assert.equal(splitTab.tabId, 'sess3', 'sibling pane3 survived and collapsed onto tabSplit');
});

// ── 4. TabManager.closeOtherTabs (batch aggregation) ────────────────────────

test('closeOtherTabs: aggregates transfers across all targeted tabs into ONE modal, excludes kept tab and newly opened tabs', async () => {
    const vm = await loadSftpVm();
    const ui = installRealShowConfirm(vm.ctx);
    vm.ctx.TabManager.tabs.push({ id: 'tabSettings', tabId: null, name: '设置', type: 'settings' });
    const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit' });

    // Kept tab (tabA): 5 active transfers — MUST NOT be counted.
    for (let i = 0; i < 5; i++) vm.TransferManager.add(`keep${i}.bin`, 'upload', 'sessA', undefined, `/tmp/keep${i}`);
    // Targeted tabs: tabB has 1, tabSplit has 1 (paneL) + 2 (paneR) = 3 -> total 4.
    vm.TransferManager.add('b1.bin', 'download', 'sessB', 'C:\\b1.bin');
    vm.TransferManager.add('l1.bin', 'upload', 'sessL', undefined, '/tmp/l1.bin');
    vm.TransferManager.add('r1.bin', 'upload', 'sessR', undefined, '/tmp/r1.bin');
    vm.TransferManager.add('r2.bin', 'download', 'sessR', 'C:\\r2.bin');

    // First attempt: Cancel closes none.
    vm.ctx.TabManager.closeOtherTabs('tabA');
    assert.equal(ui.opens.length, 1, 'batch close opens exactly ONE confirm modal');
    assert.equal(ui.msgEl.textContent, '有 4 个传输正在进行，关闭后会被取消。确定关闭？',
        'aggregates all targeted single + split tabs and excludes kept tab');
    assert.equal(ui.okBtn.textContent, '关闭');
    ui.cancelBtn.dispatch('click');
    assert.deepEqual(
        Array.from(vm.ctx.TabManager.tabs, t => t.id),
        ['tabA', 'tabB', 'tabSettings', 'tabSplit'],
        'Cancel leaves all tabs untouched',
    );

    // Second attempt: while confirm is open, a brand-new tab opens.
    vm.ctx.TabManager.closeOtherTabs('tabA');
    assert.equal(ui.opens.length, 2);
    vm.ctx.TabManager.tabs.push({ id: 'tabNew', tabId: 'sessNew', name: 'New', type: 'ssh', connected: true });

    // Confirm closes ONLY originally targeted tabs (tabB, tabSplit) with NO extra per-tab modals!
    ui.okBtn.dispatch('click');
    vm.ctx.__tq.advance(1000);
    assert.equal(ui.opens.length, 2, 'Confirm closes targeted tabs without popping per-tab modals');
    assert.deepEqual(
        Array.from(vm.ctx.TabManager.tabs, t => t.id),
        ['tabA', 'tabSettings', 'tabNew'],
        'kept tab, settings tab, and newly opened tab survive batch close',
    );

    // Zero active transfers in other tabs (even while kept tabA still has 5) closes immediately.
    vm.ctx.TabManager.closeOtherTabs('tabA');
    vm.ctx.__tq.advance(1000);
    assert.equal(ui.opens.length, 2, '0 active transfers on targeted tabs skips dialog even when kept tab has transfers');
    assert.deepEqual(Array.from(vm.ctx.TabManager.tabs, t => t.id), ['tabA', 'tabSettings']);
});

// ── 5. reconnectTab & _reconnectPane + PR #90 single-modal unification ──────

test('reconnectTab & _reconnectPane: 0 transfers reconnects immediately; >0 transfers uses unified reconnect prompt with stale/pending guards', async () => {
    const vm = await loadSftpVm();
    const ui = installRealShowConfirm(vm.ctx);
    const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit' });

    // 1. Plain tab with 0 transfers reconnects immediately without dialog.
    vm.ctx.TabManager.reconnectTab('tabB');
    assert.equal(ui.opens.length, 0, '0 transfers reconnects plain tab immediately');
    assert.equal(vm.ctx.TabManager.tabs.find(t => t.id === 'tabB')._reconnectPending, true);

    // 2. Plain tab with 2 active transfers opens unified reconnect confirm.
    const tabA = vm.ctx.TabManager.tabs.find(t => t.id === 'tabA');
    tabA._sshRetryToken = 7;
    vm.TransferManager.add('a1.bin', 'upload', 'sessA', undefined, '/tmp/a1.bin');
    vm.TransferManager.add('a2.bin', 'download', 'sessA', 'C:\\a2.bin');

    vm.ctx.TabManager.reconnectTab('tabA');
    assert.equal(ui.opens.length, 1);
    assert.equal(
        ui.msgEl.textContent,
        '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 2 个 SFTP 传输会被取消。确定重连？',
    );
    assert.equal(ui.okBtn.textContent, '重连');
    assert.equal(ui.okBtn.className, 'btn-danger');
    assert.equal(tabA._reconnectPending, undefined, 'pending flag not set before confirm');
    assert.equal(tabA._sshRetryToken, 7, 'retry token not mutated before confirm');

    // Cancel aborts without mutating tabA.
    ui.cancelBtn.dispatch('click');
    assert.equal(tabA.tabId, 'sessA');
    assert.equal(tabA._reconnectPending, undefined);
    assert.equal(tabA._sshRetryToken, 7);

    // Stale confirm: if tabA's session changed before Confirm, Confirm safely no-ops.
    vm.ctx.TabManager.reconnectTab('tabA');
    assert.equal(ui.opens.length, 2);
    tabA.tabId = 'sessA_new';
    ui.okBtn.dispatch('click');
    assert.equal(tabA.tabId, 'sessA_new', 'stale reconnect confirm does not kill a newer session');
    assert.equal(tabA._reconnectPending, undefined);
    tabA.tabId = 'sessA';

    // Confirm reconnects tabA.
    vm.ctx.TabManager.reconnectTab('tabA');
    assert.equal(ui.opens.length, 3);
    ui.okBtn.dispatch('click');
    assert.equal(tabA.tabId, null, 'tabA session cleared after confirmed reconnect');
    assert.equal(tabA._reconnectPending, true, 'tabA reconnect pending after confirm');
    assert.ok(vm.ctx.__sends.some(s => s.cmd === 'ssh-disconnect' && s.payload?.tabId === 'sessA'));

    // Calling reconnectTab again while _reconnectPending is true does NOT prompt.
    tabA.tabId = 'sessA'; // synthetic guard check: _reconnectPending alone must block
    vm.ctx.TabManager.reconnectTab('tabA');
    assert.equal(ui.opens.length, 3, 'pending reconnect never re-opens confirmation modal');

    // 3. Split tab: sibling paneL has 3 transfers, focused paneR has 1 transfer.
    vm.TransferManager.add('l1.bin', 'upload', 'sessL', undefined, '/tmp/l1.bin');
    vm.TransferManager.add('l2.bin', 'upload', 'sessL', undefined, '/tmp/l2.bin');
    vm.TransferManager.add('l3.bin', 'upload', 'sessL', undefined, '/tmp/l3.bin');
    vm.TransferManager.add('r1.bin', 'download', 'sessR', 'C:\\r1.bin');

    vm.ctx.TabManager.reconnectTab(splitTab.id);
    assert.equal(ui.opens.length, 4, 'split reconnectTab delegates to focused pane with ONE modal');
    assert.equal(
        ui.msgEl.textContent,
        '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 1 个 SFTP 传输会被取消。确定重连？',
        'split reconnect counts only the focused target pane transfers',
    );
    ui.okBtn.dispatch('click');
    const [paneL, paneR] = vm.ctx.getAllPanes(splitTab);
    assert.equal(paneR.tabId, null, 'target paneR reconnected');
    assert.equal(paneR._reconnectPending, true);
    assert.equal(paneL.tabId, 'sessL', 'sibling paneL untouched');
    assert.equal(paneL._reconnectPending, undefined);
    assert.equal(ui.opens.length, 4, 'no second modal opened during split pane reconnect');
});

test('PR #90 unification: SFTP subsystem "重连 SSH" with active transfers shows ONLY ONE confirm modal (plain tab & split pane)', async () => {
    // 1. Plain SSH tab with active transfers on sessA.
    {
        const vm = await loadSftpVm();
        const ui = installRealShowConfirm(vm.ctx);
        vm.TransferManager.add('up.bin', 'upload', 'sessA', undefined, '/tmp/up.bin');
        vm.TransferManager.add('down.bin', 'download', 'sessA', 'C:\\down.bin');

        const openP = vm.SFTP.open('sessA');
        await vm.drain();
        vm.fail(vm.pending('sftp-open', c => c.args.tabId === 'sessA')[0], SUBSYSTEM_REJECTED);
        await vm.drain();
        await openP;

        const btn = vm.els.body.querySelector('.sftp-error-action');
        assert.ok(btn, 'subsystem error reconnect button rendered');
        btn.dispatch('click', { stopPropagation() {} });

        assert.equal(ui.opens.length, 1, 'SFTP reconnect button opens ONE confirm modal');
        assert.equal(
            ui.msgEl.textContent,
            '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 2 个 SFTP 传输会被取消。服务器修改 SFTP 配置后，需要新连接才能生效。确定重连？',
        );

        ui.okBtn.dispatch('click');
        assert.equal(ui.opens.length, 1, 'confirming SFTP reconnect NEVER pops a second confirm modal from TabManager.reconnectTab');
        const tabA = vm.ctx.TabManager.tabs.find(t => t.id === 'tabA');
        assert.equal(tabA.tabId, null, 'plain tab reconnected after single confirmation');
        assert.equal(tabA._reconnectPending, true);
    }

    // 2. Split SSH pane with active transfers on sessR.
    {
        const vm = await loadSftpVm();
        const ui = installRealShowConfirm(vm.ctx);
        const splitTab = addSplitTab(vm.ctx, { id: 'tabSplit' });
        vm.ctx.TabManager.activeId = 'tabSplit';
        vm.TransferManager.add('pane.bin', 'upload', 'sessR', undefined, '/tmp/pane.bin');

        const openP = vm.SFTP.open('sessR');
        await vm.drain();
        vm.fail(vm.pending('sftp-open', c => c.args.tabId === 'sessR')[0], SUBSYSTEM_REJECTED);
        await vm.drain();
        await openP;

        const btn = vm.els.body.querySelector('.sftp-error-action');
        btn.dispatch('click', { stopPropagation() {} });

        assert.equal(ui.opens.length, 1, 'split SFTP reconnect button opens ONE confirm modal');
        ui.okBtn.dispatch('click');
        assert.equal(ui.opens.length, 1, 'confirming split SFTP reconnect NEVER pops a second confirm modal from _reconnectPane');
        const [, paneR] = vm.ctx.getAllPanes(splitTab);
        assert.equal(paneR.tabId, null, 'split pane reconnected after single confirmation');
        assert.equal(paneR._reconnectPending, true);
    }
});

test('reconnectTab fallback works cleanly when SFTP is absent (minimal renderer VM)', () => {
    const ctx = loadVm();
    const ui = installRealShowConfirm(ctx);
    ctx.TabManager.tabs.push({ id: 't1', tabId: 'sess1', name: 'SSH 1', type: 'ssh', connected: true });
    ctx.TransferManager = {
        _transfers: [{ id: 1, tabId: 'sess1', done: false, cancelled: false }],
    };

    ctx.TabManager.reconnectTab('t1');
    assert.equal(ui.opens.length, 1, 'fallback reconnect guard opens confirm even without sftp.js');
    assert.equal(
        ui.msgEl.textContent,
        '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 1 个 SFTP 传输会被取消。确定重连？',
    );
    assert.equal(ui.okBtn.textContent, '重连');
    ui.okBtn.dispatch('click');
    assert.equal(ctx.TabManager.tabs[0].tabId, null, 'fallback confirm completes reconnect');
});

// ── 6. _handleBeforeQuit (window close / app quit + watchdog disarmament) ───

function buildQuitFixture({ invoke } = {}) {
    const ctx = loadVm();
    const ui = installRealShowConfirm(ctx);
    const calls = [];
    const errors = [];
    const toasts = [];
    const origConsoleError = ctx.console.error;
    ctx.console = { ...ctx.console, error: (...args) => errors.push(args) };
    ctx.showToast = (msg, isErr) => toasts.push({ msg: String(msg), isErr: !!isErr });
    ctx.TabManager._restored = true;
    ctx.TabManager.tabs.push({ id: 'tabA', tabId: 'sessA', name: 'Host A', type: 'ssh', connected: true });
    ctx.TransferManager = { _transfers: [] };
    ctx.ipcRenderer.invoke = (cmd, payload) => {
        calls.push({ cmd, payload });
        return invoke ? invoke(cmd, payload) : Promise.resolve();
    };
    nodeVm.runInContext(`${saveConfigSrc}\n${revealWindowSrc}\n${handleBeforeQuitSrc}`, ctx, { filename: 'main-quit.js' });
    return {
        ctx, ui, calls, errors, toasts,
        sentCommands: () => ctx.__sends.map(s => s.cmd),
        invokeCommands: () => calls.map(c => c.cmd),
        restoreConsole: () => { ctx.console.error = origConsoleError; },
    };
}

test('_handleBeforeQuit: 0 active transfers skips dialog, never reveals window, and sends quit-ready after saveConfig', async () => {
    const f = buildQuitFixture();
    f.ctx.TransferManager._transfers.push(
        { id: 1, tabId: 'sessA', done: true, cancelled: false },
        { id: 2, tabId: 'sessA', done: false, cancelled: true },
        { id: 3, tabId: 'sessA', done: false, cancelled: false, failed: true },
        { id: 4, tabId: 'sessA', done: false, cancelled: false, error: 'reset' },
    );

    await f.ctx._handleBeforeQuit();
    assert.deepEqual(f.invokeCommands(), ['save-last-tabs'],
        'clean quit with 0 active transfers never invokes cancel-quit or reveal-window-for-prompt');
    assert.deepEqual(f.sentCommands(), ['quit-ready']);
    assert.equal(f.ui.opens.length, 0, 'no confirmation modal for 0 active transfers');
});

test('_handleBeforeQuit: >0 transfers disarms 15s watchdog and reveals window before showConfirm, handles Cancel/Esc, duplicate quit requests, and Confirm', async () => {
    const order = [];
    const f = buildQuitFixture({
        invoke: (cmd) => {
            order.push('invoke:' + cmd);
            return Promise.resolve();
        },
    });
    const origShowConfirm = f.ctx.showConfirm;
    f.ctx.showConfirm = (...args) => {
        order.push('showConfirm');
        return origShowConfirm(...args);
    };

    f.ctx.TransferManager._transfers.push(
        { id: 1, tabId: 'sessA', done: false, cancelled: false },
        { id: 2, tabId: 'sessB', done: false, cancelled: false },
        { id: 3, tabId: 'sessB', done: true, cancelled: false },
    );

    // 1. First quit request disarms watchdog and reveals window BEFORE opening showConfirm.
    await f.ctx._handleBeforeQuit();
    assert.deepEqual(order, ['invoke:cancel-quit', 'invoke:reveal-window-for-prompt', 'showConfirm'],
        'cancel-quit then reveal-window-for-prompt run before showConfirm');
    assert.deepEqual(f.sentCommands(), [], 'quit-ready not sent before user confirms');
    assert.equal(f.ui.opens.length, 1);
    assert.equal(f.ui.overlay.classList.contains('open'), true);
    assert.equal(f.ui.msgEl.textContent, '有 2 个传输正在进行，关闭后会被取消。确定关闭？');
    assert.equal(f.ui.okBtn.textContent, '关闭');
    assert.equal(f.ui.okBtn.className, 'btn-danger');
    assert.equal(f.ctx.document.activeElement, f.ui.cancelBtn, 'safe default focuses Cancel');

    // 2. Duplicate app-before-quit while modal is open disarms the new watchdog
    //    and re-reveals the window without stacking a second modal.
    await f.ctx._handleBeforeQuit();
    assert.deepEqual(order, [
        'invoke:cancel-quit',
        'invoke:reveal-window-for-prompt',
        'showConfirm',
        'invoke:cancel-quit',
        'invoke:reveal-window-for-prompt',
    ], 'duplicate quit while _confirmPending disarms watchdog and re-reveals window without stacking a modal');
    assert.equal(f.ui.opens.length, 1, 'modal is not stacked on duplicate quit');
    assert.equal(f.ui.overlay.classList.contains('open'), true);

    // 3. Cancel keeps app alive and clears pending lock for future attempts.
    f.ui.cancelBtn.dispatch('click');
    assert.equal(f.ui.overlay.classList.contains('open'), false);
    assert.deepEqual(f.sentCommands(), [], 'Cancel never sends quit-ready');

    // 4. Esc (closeAllOverlays) also clears pending lock and keeps app alive.
    await f.ctx._handleBeforeQuit();
    assert.equal(f.ui.opens.length, 2, 'retry after Cancel opens confirm cleanly');
    f.ctx.closeAllOverlays();
    assert.equal(f.ui.overlay.classList.contains('open'), false);
    assert.deepEqual(f.sentCommands(), [], 'Esc never sends quit-ready');

    // 5. Confirm runs saveConfig({ force: true }) and sends quit-ready; a
    //    duplicate quit arriving while saveConfig is in flight disarms its
    //    watchdog and does NOT reveal the window or re-open the transfer modal.
    let releaseSave;
    const pendingSave = new Promise(resolve => { releaseSave = resolve; });
    const f2 = buildQuitFixture({
        invoke: (cmd) => cmd === 'save-last-tabs' ? pendingSave : Promise.resolve(),
    });
    f2.ctx.TransferManager._transfers.push({ id: 1, tabId: 'sessA', done: false, cancelled: false });

    await f2.ctx._handleBeforeQuit();
    assert.equal(f2.ui.opens.length, 1);
    f2.ui.okBtn.dispatch('click');
    await flushQuit();
    assert.deepEqual(f2.invokeCommands(), ['cancel-quit', 'reveal-window-for-prompt', 'save-last-tabs']);
    assert.deepEqual(f2.sentCommands(), [], 'quit-ready waits for saveConfig to finish');

    await f2.ctx._handleBeforeQuit();
    assert.equal(f2.ui.opens.length, 1, 'duplicate quit during final save does not re-open transfer modal');
    assert.deepEqual(
        f2.invokeCommands(),
        ['cancel-quit', 'reveal-window-for-prompt', 'save-last-tabs', 'cancel-quit'],
        'duplicate quit while _finalizing disarms watchdog without revealing the window',
    );

    releaseSave();
    await flushQuit();
    assert.deepEqual(f2.sentCommands(), ['quit-ready'], 'quit-ready sent once final save succeeds');
});

test('_handleBeforeQuit: save failure invokes cancel-quit then reveal-window-for-prompt before discard confirm', async () => {
    // 1. Save failure after confirming active-transfer cancellation.
    {
        const order = [];
        const f = buildQuitFixture({
            invoke: (cmd) => {
                order.push('invoke:' + cmd);
                return cmd === 'save-last-tabs'
                    ? Promise.reject(new Error('synthetic disk full'))
                    : Promise.resolve();
            },
        });
        const origShowConfirm = f.ctx.showConfirm;
        f.ctx.showConfirm = (...args) => {
            order.push('showConfirm:' + args[2]);
            return origShowConfirm(...args);
        };
        f.ctx.TransferManager._transfers.push({ id: 1, tabId: 'sessA', done: false, cancelled: false });

        await f.ctx._handleBeforeQuit();
        assert.equal(f.ui.opens.length, 1);
        assert.equal(f.ui.okBtn.textContent, '关闭');

        // User confirms cancelling transfers -> final save fails -> save-failure recovery prompt appears.
        f.ui.okBtn.dispatch('click');
        await flushQuit();

        assert.deepEqual(order, [
            'invoke:cancel-quit',
            'invoke:reveal-window-for-prompt',
            'showConfirm:关闭',
            'invoke:save-last-tabs',
            'invoke:cancel-quit',
            'invoke:reveal-window-for-prompt',
            'showConfirm:放弃未保存状态并退出',
        ], 'save failure invokes cancel-quit then reveal-window-for-prompt before discard confirm');
        assert.deepEqual(f.sentCommands(), [], 'save failure blocks quit-ready');
        assert.equal(f.ui.opens.length, 2, 'save-failure discard modal opens after failed save');
        assert.equal(f.ui.okBtn.textContent, '放弃未保存状态并退出');
        assert.ok(f.toasts.some(t => t.isErr && t.msg.includes('synthetic disk full')));

        // Explicit discard sends quit-ready.
        f.ui.okBtn.dispatch('click');
        assert.deepEqual(f.sentCommands(), ['quit-ready']);
    }

    // 2. Direct save failure on 0-transfer quit (e.g. minimized taskbar close).
    {
        const order = [];
        const f = buildQuitFixture({
            invoke: (cmd) => {
                order.push('invoke:' + cmd);
                return cmd === 'save-last-tabs'
                    ? Promise.reject(new Error('synthetic read-only dir'))
                    : Promise.resolve();
            },
        });
        const origShowConfirm = f.ctx.showConfirm;
        f.ctx.showConfirm = (...args) => {
            order.push('showConfirm:' + args[2]);
            return origShowConfirm(...args);
        };

        await f.ctx._handleBeforeQuit();
        assert.deepEqual(order, [
            'invoke:save-last-tabs',
            'invoke:cancel-quit',
            'invoke:reveal-window-for-prompt',
            'showConfirm:放弃未保存状态并退出',
        ], '0-transfer save failure reveals window after cancel-quit and before showConfirm');
        assert.deepEqual(f.sentCommands(), []);
    }
});

test('_handleBeforeQuit: reveal-window-for-prompt IPC rejection still opens showConfirm and clears _confirmPending cleanly', async () => {
    const f = buildQuitFixture({
        invoke: (cmd) => cmd === 'reveal-window-for-prompt'
            ? Promise.reject(new Error('synthetic reveal IPC error'))
            : Promise.resolve(),
    });
    f.ctx.TransferManager._transfers.push({ id: 1, tabId: 'sessA', done: false, cancelled: false });

    // 1. Rejection on first quit still opens showConfirm and logs the error.
    await f.ctx._handleBeforeQuit();
    assert.equal(f.ui.opens.length, 1, 'showConfirm still opens when reveal-window-for-prompt rejects');
    assert.equal(f.ui.overlay.classList.contains('open'), true);
    assert.equal(f.ctx._handleBeforeQuit._confirmPending, true);
    assert.ok(f.errors.some(args => args[0] === '[reveal-window-for-prompt]'),
        'reveal IPC failure is logged');

    // 2. Dismiss via Cancel clears _confirmPending cleanly.
    f.ui.cancelBtn.dispatch('click');
    assert.equal(f.ui.overlay.classList.contains('open'), false);
    assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);
    assert.deepEqual(f.sentCommands(), []);

    // 3. Retry after dismiss opens modal again; Esc also clears _confirmPending cleanly.
    await f.ctx._handleBeforeQuit();
    assert.equal(f.ui.opens.length, 2, 'retry after Cancel works cleanly');
    f.ctx.closeAllOverlays();
    assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);

    // 4. Confirm clears _confirmPending, runs saveConfig, and sends quit-ready.
    await f.ctx._handleBeforeQuit();
    assert.equal(f.ui.opens.length, 3);
    f.ui.okBtn.dispatch('click');
    await flushQuit();
    assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);
    assert.deepEqual(f.sentCommands(), ['quit-ready']);
});

test('_handleBeforeQuit: deferred async-barrier ordering awaits cancel-quit before reveal-window-for-prompt and reveal before showConfirm', async () => {
    const order = [];
    const cancelQueue = [];
    const revealQueue = [];
    const defer = (queue) => new Promise(resolve => { queue.push(resolve); });

    const f = buildQuitFixture({
        invoke: (cmd) => {
            order.push('invoke:' + cmd);
            if (cmd === 'cancel-quit') return defer(cancelQueue);
            if (cmd === 'reveal-window-for-prompt') return defer(revealQueue);
            return Promise.resolve();
        },
    });
    const origShowConfirm = f.ctx.showConfirm;
    f.ctx.showConfirm = (...args) => {
        order.push('showConfirm');
        return origShowConfirm(...args);
    };
    f.ctx.TransferManager._transfers.push({ id: 1, tabId: 'sessA', done: false, cancelled: false });

    // 1. Initial quit request: reveal-window-for-prompt waits for cancel-quit,
    //    and showConfirm waits for reveal-window-for-prompt.
    const quitP = f.ctx._handleBeforeQuit();
    await flushQuit();
    assert.deepEqual(order, ['invoke:cancel-quit'],
        'reveal-window-for-prompt must not dispatch before cancel-quit resolves');
    assert.equal(f.ui.opens.length, 0, 'showConfirm must not open while cancel-quit is pending');

    cancelQueue.shift()();
    await flushQuit();
    assert.deepEqual(order, ['invoke:cancel-quit', 'invoke:reveal-window-for-prompt'],
        'reveal-window-for-prompt dispatches after cancel-quit resolves');
    assert.equal(f.ui.opens.length, 0, 'showConfirm must not open until reveal-window-for-prompt settles');

    revealQueue.shift()();
    await quitP;
    assert.deepEqual(order, ['invoke:cancel-quit', 'invoke:reveal-window-for-prompt', 'showConfirm'],
        'showConfirm opens only after reveal-window-for-prompt settles');
    assert.equal(f.ui.opens.length, 1);

    // 2. Repeated quit while _confirmPending: re-reveal also waits for cancel-quit.
    const dupP = f.ctx._handleBeforeQuit();
    await flushQuit();
    assert.deepEqual(order, [
        'invoke:cancel-quit',
        'invoke:reveal-window-for-prompt',
        'showConfirm',
        'invoke:cancel-quit',
    ], 'duplicate quit waits for cancel-quit before re-revealing window');

    cancelQueue.shift()();
    await flushQuit();
    assert.deepEqual(order, [
        'invoke:cancel-quit',
        'invoke:reveal-window-for-prompt',
        'showConfirm',
        'invoke:cancel-quit',
        'invoke:reveal-window-for-prompt',
    ]);

    revealQueue.shift()();
    await dupP;
    assert.equal(f.ui.opens.length, 1, 'duplicate quit never stacks a second modal');
});

test('_handleBeforeQuit: duplicate quit during save-failure recovery awaits keeps _finalizing locked (0-transfer and >0-transfer)', async () => {
    const defer = () => {
        let resolve;
        const promise = new Promise(r => { resolve = r; });
        return { promise, resolve };
    };

    // 1. 0-transfer save failure: duplicate quit during cancel-quit and
    //    during reveal-window-for-prompt must not re-enter saveConfig or reveal.
    {
        const cancelGate = defer();
        const revealGate = defer();
        let cancelCount = 0;
        let revealCount = 0;
        let saveCount = 0;
        const f = buildQuitFixture({
            invoke: (cmd) => {
                if (cmd === 'save-last-tabs') {
                    saveCount++;
                    return Promise.reject(new Error('synthetic disk full'));
                }
                if (cmd === 'cancel-quit') {
                    cancelCount++;
                    return cancelCount === 1 ? cancelGate.promise : Promise.resolve();
                }
                if (cmd === 'reveal-window-for-prompt') {
                    revealCount++;
                    return revealGate.promise;
                }
                return Promise.resolve();
            },
        });

        const quit1 = f.ctx._handleBeforeQuit();
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._finalizing, true,
            '_finalizing stays true while catch awaits cancel-quit');
        assert.equal(saveCount, 1);
        assert.equal(cancelCount, 1);
        assert.equal(revealCount, 0);
        assert.equal(f.ui.opens.length, 0);

        // Duplicate quit while catch awaits cancel-quit.
        const dupDuringCancel = f.ctx._handleBeforeQuit();
        await flushQuit();
        assert.equal(saveCount, 1, 'duplicate quit during catch cancel-quit must not re-enter saveConfig');
        assert.equal(cancelCount, 2, 'duplicate quit disarms its own watchdog via cancel-quit');
        assert.equal(revealCount, 0, 'duplicate quit during _finalizing must not call reveal-window-for-prompt');
        assert.equal(f.ui.opens.length, 0);

        // Unblock catch cancel-quit -> catch now awaits reveal-window-for-prompt.
        cancelGate.resolve();
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._finalizing, true,
            '_finalizing stays true while catch awaits reveal-window-for-prompt');
        assert.equal(revealCount, 1);
        assert.equal(f.ui.opens.length, 0);

        // Duplicate quit while catch awaits reveal-window-for-prompt.
        const dupDuringReveal = f.ctx._handleBeforeQuit();
        await flushQuit();
        assert.equal(saveCount, 1, 'duplicate quit during catch reveal must not re-enter saveConfig');
        assert.equal(cancelCount, 3, 'duplicate quit disarms its own watchdog via cancel-quit');
        assert.equal(revealCount, 1, 'duplicate quit during catch reveal must not call reveal-window-for-prompt again');
        assert.equal(f.ui.opens.length, 0);

        // Unblock catch reveal-window-for-prompt -> _finalizing clears and discard confirm opens.
        revealGate.resolve();
        await Promise.all([quit1, dupDuringCancel, dupDuringReveal]);
        assert.equal(f.ctx._handleBeforeQuit._finalizing, false,
            '_finalizing clears once catch recovery finishes');
        assert.equal(saveCount, 1);
        assert.equal(revealCount, 1);
        assert.equal(f.ui.opens.length, 1);
        assert.equal(f.ui.okBtn.textContent, '放弃未保存状态并退出');
        assert.deepEqual(f.sentCommands(), []);
    }

    // 2. >0-transfer save failure after confirming close: duplicate quit during
    //    catch cancel-quit or catch reveal-window-for-prompt must NOT re-open the
    //    transfer-close confirm modal or clobber the save-failure discard dialog.
    {
        const catchCancelGate = defer();
        const catchRevealGate = defer();
        let cancelCount = 0;
        let revealCount = 0;
        let saveCount = 0;
        const f = buildQuitFixture({
            invoke: (cmd) => {
                if (cmd === 'save-last-tabs') {
                    saveCount++;
                    return Promise.reject(new Error('synthetic disk full'));
                }
                if (cmd === 'cancel-quit') {
                    cancelCount++;
                    // Call #1 is initial transfer-confirm cancel-quit; call #2 is finalizeQuit catch.
                    return cancelCount === 2 ? catchCancelGate.promise : Promise.resolve();
                }
                if (cmd === 'reveal-window-for-prompt') {
                    revealCount++;
                    // Call #1 is initial transfer-confirm reveal; call #2 is finalizeQuit catch.
                    return revealCount === 2 ? catchRevealGate.promise : Promise.resolve();
                }
                return Promise.resolve();
            },
        });
        f.ctx.TransferManager._transfers.push({ id: 1, tabId: 'sessA', done: false, cancelled: false });

        await f.ctx._handleBeforeQuit();
        assert.equal(f.ui.opens.length, 1);
        assert.equal(f.ui.okBtn.textContent, '关闭');

        // User confirms cancelling active transfers -> finalizeQuit fails -> enters catch.
        f.ui.okBtn.dispatch('click');
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);
        assert.equal(f.ctx._handleBeforeQuit._finalizing, true,
            '_finalizing remains true across catch cancel-quit after transfer confirm');
        assert.equal(saveCount, 1);
        assert.equal(cancelCount, 2);
        assert.equal(revealCount, 1);
        assert.equal(f.ui.opens.length, 1);

        // Duplicate quit while catch awaits cancel-quit must NOT re-open transfer modal.
        const dupDuringCancel = f.ctx._handleBeforeQuit();
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);
        assert.equal(cancelCount, 3);
        assert.equal(revealCount, 1);
        assert.equal(saveCount, 1);
        assert.equal(f.ui.opens.length, 1, 'no transfer modal stacked during catch cancel-quit');

        // Unblock catch cancel-quit -> catch now awaits reveal-window-for-prompt.
        catchCancelGate.resolve();
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._finalizing, true,
            '_finalizing remains true across catch reveal-window-for-prompt');
        assert.equal(revealCount, 2);
        assert.equal(f.ui.opens.length, 1);

        // Duplicate quit while catch awaits reveal-window-for-prompt must NOT re-open transfer modal.
        const dupDuringReveal = f.ctx._handleBeforeQuit();
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);
        assert.equal(cancelCount, 4);
        assert.equal(revealCount, 2, 'duplicate quit during catch reveal must not call reveal again');
        assert.equal(saveCount, 1);
        assert.equal(f.ui.opens.length, 1, 'no transfer modal stacked during catch reveal');

        // Unblock catch reveal -> save-failure discard confirm opens cleanly and un-clobbered.
        catchRevealGate.resolve();
        await Promise.all([dupDuringCancel, dupDuringReveal]);
        await flushQuit();
        assert.equal(f.ctx._handleBeforeQuit._finalizing, false);
        assert.equal(f.ctx._handleBeforeQuit._confirmPending, false);
        assert.equal(saveCount, 1);
        assert.equal(revealCount, 2);
        assert.equal(f.ui.opens.length, 2, 'only initial transfer confirm and save-failure discard confirm opened');
        assert.equal(f.ui.okBtn.textContent, '放弃未保存状态并退出');
        assert.deepEqual(f.sentCommands(), []);
    }
});
