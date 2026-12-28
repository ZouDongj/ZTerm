// Confirm/hostkey modal keyboard ownership (T04): the shared #overlay-confirm
// dialog is a modal — while open its controls must own the keyboard. The old
// code only toggled the .open class, so the xterm helper textarea kept focus:
// typing (including Enter) went straight into the terminal BEHIND the modal.
// Driven through the REAL modal-manager.js showConfirm / closeAllOverlays and
// the REAL ipc.js ssh-hostkey-mismatch handler in the shared renderer VM,
// mirroring tests/ssh-hostkey-decision.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';

const utilsSrc = readFileSync(new URL('../src/renderer/utils.js', import.meta.url), 'utf8');
const modalManagerSrc = readFileSync(new URL('../src/renderer/modal-manager.js', import.meta.url), 'utf8');
const rendererHtml = readFileSync(new URL('../src/renderer.html', import.meta.url), 'utf8');
const shortcutsSrc = readFileSync(new URL('../src/renderer/shortcuts.js', import.meta.url), 'utf8');
const shortcutUtilsSrc = readFileSync(new URL('../src/renderer/shortcut-utils.js', import.meta.url), 'utf8');

// Same loader as ssh-hostkey-decision.test.mjs: utils.js + modal-manager.js run
// after the VM's scripts, sharing one global scope, with utils.js requires
// resolving to the VM fakes (see that file for the binding rationale).
function loadUtils(ctx) {
    ctx.window.addEventListener = () => {};
    ctx.require = (name) => {
        if (name === 'electron') return { ipcRenderer: ctx.ipcRenderer, webUtils: {} };
        if (name === '@xterm/xterm') return { Terminal: ctx.Terminal };
        if (name === '@xterm/addon-fit') return { FitAddon: ctx.FitAddon };
        if (name === '@xterm/addon-webgl') return { WebglAddon: ctx.WebglAddon };
        if (name === '@xterm/addon-search') return { SearchAddon: ctx.SearchAddon };
        if (name === '@xterm/addon-clipboard') return { ClipboardAddon: ctx.ClipboardAddon };
        if (name === '@xterm/addon-web-links') return { WebLinksAddon: class {} };
        return {};
    };
    vm.runInContext(utilsSrc, ctx, { filename: 'utils.js' });
    vm.runInContext(modalManagerSrc, ctx, { filename: 'modal-manager.js' });
}

function mountConfirmDom(ctx) {
    const mk = (id, cls) => {
        const el = ctx.document.createElement('div');
        if (id) el.setAttribute('id', id);
        if (cls) el.className = cls;
        return el;
    };
    ctx.__body.appendChild(mk('toast'));
    const overlay = mk('overlay-confirm', 'overlay');
    overlay.appendChild(mk(null, 'overlay-backdrop'));
    overlay.appendChild(mk('confirm-msg'));
    overlay.appendChild(mk('confirm-cancel'));
    overlay.appendChild(mk('confirm-ok'));
    ctx.__body.appendChild(overlay);
    return overlay;
}

// A tab with a mounted terminal, no backend wiring (focus tests only need the
// .xterm surface that owns the keyboard while no modal is open).
function tabWithTerminal(ctx, id, backendId) {
    const tab = { id, name: id, type: 'local', connected: true, tabId: backendId };
    ctx.TabManager.tabs.push(tab);
    const host = ctx.document.createElement('div');
    ctx.__body.appendChild(host);
    tab.term = new ctx.Terminal();
    tab.term.open(host);
    return tab;
}

// main.js is not part of the VM; install the focus handoff it provides so the
// dialog's dismissal path is observable (counting calls, forwarding to the
// staged terminal so focus really lands there, as in the real page).
function installRefocusStub(ctx, term) {
    ctx.__refocusCalls = 0;
    ctx.__refocusTerm = term || null;
    vm.runInContext(
        'function _refocusActiveTerminal() { globalThis.__refocusCalls++;' +
        ' if (globalThis.__refocusTerm && !globalThis.__refocusTerm.disposed) globalThis.__refocusTerm.focus(); }',
        ctx, { filename: 'refocus-stub.js' });
}

function pendingSshTab(ctx, id) {
    const tab = { id, name: id, type: 'ssh', host: 'h', user: 'u', connected: false, tabId: null, term: null, fitAddon: null };
    ctx.TabManager.tabs.push(tab);
    ctx._sshConnectWithCredentials(tab, null);
    return tab;
}

const emitMismatch = (ctx, tabId, attemptId) =>
    ctx.__emit('ssh-hostkey-mismatch', { tabId, attemptId, host: 'h', oldAlgorithm: 'ssh-ed25519', oldFingerprint: 'OLD', newAlgorithm: 'ssh-ed25519', newFingerprint: 'NEW' });
const decisions = (ctx, tabId) =>
    ctx.__sends.filter(s => s.cmd === 'ssh-hostkey-decision' && s.payload && s.payload.tabId === tabId);

const cancelBtn = ctx => ctx.document.getElementById('confirm-cancel');
const okBtn = ctx => ctx.document.getElementById('confirm-ok');

test('showConfirm moves keyboard focus into the modal (safe default button)', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = tabWithTerminal(ctx, 't1', 'b1');
    installRefocusStub(ctx, tab.term);
    ctx.document.activeElement = tab.term.element; // "user is typing in the terminal"

    ctx.showConfirm('确定删除？', () => {});
    assert.equal(overlay.classList.contains('open'), true, 'dialog opened');
    assert.ok(ctx.document.activeElement === cancelBtn(ctx),
        'the safe default (cancel) button owns the keyboard, not the terminal behind the backdrop');
    assert.ok(ctx.document.activeElement !== tab.term.element, 'the xterm surface no longer holds focus');
});

test('showConfirm button dismissal runs the callback once and returns focus to the terminal', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    const tab = tabWithTerminal(ctx, 't2', 'b2');
    installRefocusStub(ctx, tab.term);
    ctx.document.activeElement = tab.term.element;

    let okCalls = 0;
    ctx.showConfirm('确定删除？', () => { okCalls++; });
    okBtn(ctx).dispatch('click'); // what a focused button's native Enter/Space activation fires
    assert.equal(okCalls, 1, 'OK runs exactly once');
    assert.equal(ctx.__refocusCalls, 1, 'dismissal hands focus back to the terminal');
    assert.ok(ctx.document.activeElement === tab.term.element, 'focus lands on the terminal');
    assert.ok(ctx.document.activeElement !== cancelBtn(ctx), 'the modal no longer owns the keyboard');

    // Cancel dismissal restores focus the same way.
    ctx.showConfirm('再次确认？', () => {});
    cancelBtn(ctx).dispatch('click');
    assert.equal(ctx.__refocusCalls, 2, 'cancel also restores terminal focus');
});

test('hostkey dialog focuses the reject default and restores focus on every decision', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hk');
    installRefocusStub(ctx, tab.term);
    ctx.document.activeElement = ctx.document.body;

    emitMismatch(ctx, 'ssh_hk', tab._pendingAttempt);
    assert.equal(overlay.classList.contains('open'), true);
    assert.ok(ctx.document.activeElement === cancelBtn(ctx),
        'the hostkey modal focuses 拒绝 — a stray Enter refuses, never accepts');

    okBtn(ctx).dispatch('click'); // explicit 信任并连接
    const ds = decisions(ctx, 'ssh_hk');
    assert.equal(ds.length, 1);
    assert.deepEqual({ accept: ds[0].payload.accept, trust: ds[0].payload.trust }, { accept: true, trust: true });
    assert.equal(ctx.__refocusCalls, 1, 'focus returns to the terminal after the decision');

    // The same focus discipline holds for the reject default: a stray Enter on
    // the focused button refuses without accepting.
    const tab2 = pendingSshTab(ctx, 't_hkR');
    emitMismatch(ctx, 'ssh_hkR', tab2._pendingAttempt);
    assert.ok(ctx.document.activeElement === cancelBtn(ctx), 'reject default focused again');
    cancelBtn(ctx).dispatch('click'); // what the focused button's Enter fires
    const dR = decisions(ctx, 'ssh_hkR');
    assert.equal(dR.length, 1);
    assert.equal(dR[0].payload.accept, false, 'the focused default refuses');
    assert.equal(ctx.__refocusCalls, 2, 'reject dismissal also restores focus');
});

test('hostkey Escape dismissal (closeAllOverlays) decides reject once and restores focus', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hkE');
    installRefocusStub(ctx, tab.term);

    emitMismatch(ctx, 'ssh_hkE', tab._pendingAttempt);
    ctx.closeAllOverlays(); // the Escape keydown handler's action
    const ds = decisions(ctx, 'ssh_hkE');
    assert.equal(ds.length, 1, 'backend decision resolved');
    assert.deepEqual({ accept: ds[0].payload.accept, trust: ds[0].payload.trust }, { accept: false, trust: false });
    assert.equal(ctx.__refocusCalls, 1, 'Escape dismissal also returns focus to the terminal');
});

test('a confirm layered on another open overlay does not steal focus to the terminal', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    // The SSH manager/settings-style overlay that stays open beneath.
    const beneath = ctx.document.createElement('div');
    beneath.className = 'overlay';
    beneath.setAttribute('id', 'overlay-ssh-manager');
    ctx.__body.appendChild(beneath);
    beneath.classList.add('open');
    const tab = tabWithTerminal(ctx, 't3', 'b3');
    installRefocusStub(ctx, tab.term);

    ctx.showConfirm('确定删除？', () => {});
    cancelBtn(ctx).dispatch('click');
    assert.equal(ctx.__refocusCalls, 0,
        'the still-open overlay keeps the keyboard — no focus jump behind its back (pre-fix behavior)');
});

// Non-destructive prompts opt into the primary tone; cleanup restores danger.
test('showConfirm tone styles the allow button once and cleanup restores the shared default', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    const tab = tabWithTerminal(ctx, 't4', 'b4');
    installRefocusStub(ctx, tab.term);

    ctx.showConfirm('确认打开外部地址？', () => {}, '继续打开', 'primary');
    const ok = okBtn(ctx);
    assert.equal(ok.className, 'btn-primary', 'non-destructive confirm allow button is primary');
    assert.ok(ctx.document.activeElement === cancelBtn(ctx),
        'the safe default (cancel) still owns the keyboard under a primary tone');

    cancelBtn(ctx).dispatch('click');
    assert.equal(ok.className, 'btn-danger', 'cleanup restores the shared danger tone');
    assert.equal(ok.textContent, '删除', 'cleanup restores the default label');

    // The next (tone-less) dialog — a delete flow — is not styled by the
    // previous one.
    ctx.showConfirm('确定删除此 SSH 连接？', () => {});
    assert.equal(ok.className, 'btn-danger');
    assert.equal(okBtn(ctx).textContent, '删除');
    cancelBtn(ctx).dispatch('click');
    assert.equal(ok.className, 'btn-danger');
});

// Pending work behind a confirmation (the SFTP overwrite batch) needs a
// dismissal signal distinct from OK: every non-OK close settles it false.
test('showConfirm onDismiss fires once for cancel, backdrop and supersede, never for OK', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    const backdrop = () => ctx.document.getElementById('overlay-confirm').querySelector('.overlay-backdrop');
    let dismissed = 0;

    ctx.showConfirm('取消路径', () => {}, '覆盖', undefined, () => { dismissed++; });
    cancelBtn(ctx).dispatch('click');
    assert.equal(dismissed, 1, 'cancel button dismisses');
    cancelBtn(ctx).dispatch('click');
    assert.equal(dismissed, 1, 'cleanup is idempotent after the listeners are gone');

    ctx.showConfirm('确认路径', () => {}, '覆盖', undefined, () => { dismissed++; });
    okBtn(ctx).dispatch('click');
    assert.equal(dismissed, 1, 'OK accepts instead of dismissing');

    ctx.showConfirm('背景点击', () => {}, '覆盖', undefined, () => { dismissed++; });
    backdrop().dispatch('click');
    assert.equal(dismissed, 2, 'backdrop dismissal counts');

    let superseded = 0;
    ctx.showConfirm('被替换', () => {}, '覆盖', undefined, () => { superseded++; });
    ctx.showConfirm('新对话框', () => {});
    assert.equal(superseded, 1, 'a superseding dialog dismisses the previous one');

    let repeated = 0;
    const cleanup = ctx.showConfirm('repeat cleanup', () => {}, '覆盖', undefined, () => { repeated++; });
    cleanup();
    cleanup();
    assert.equal(repeated, 1, 'the closed guard makes cleanup idempotent');
});

// A throwing focus handoff must not strand the work behind the dialog: the
// dismissal callback (e.g. SFTP upload-overwrite) has to run regardless.
test('onDismiss still runs when restoring terminal focus throws', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    vm.runInContext('console.error = function() {};', ctx);
    vm.runInContext('_refocusActiveTerminal = function() { throw new Error("focus failed"); };', ctx);
    let dismissed = 0;

    ctx.showConfirm('restore throws', () => {}, '确定', undefined, () => { dismissed++; });
    ctx.closeAllOverlays();

    assert.equal(dismissed, 1, 'the dismissal still settles pending work');
});

test('closeAllOverlays clears active dialog state so later confirm modals work normally', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlayEl = mountConfirmDom(ctx);
    ctx.showConfirm('plain delete', () => {});
    assert.equal(ctx.ModalManager.hasActiveDialog(), true);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), 'confirm');

    ctx.closeAllOverlays();
    assert.equal(ctx.ModalManager.hasActiveDialog(), false, 'Escape clears active dialog');
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null, 'Escape clears dialog kind');

    let okCount = 0;
    ctx.showConfirm('later prompt', () => { okCount++; });
    assert.equal(overlayEl.classList.contains('open'), true, 'subsequent confirm dialog is not blocked');
    assert.equal(ctx.document.getElementById('confirm-msg').textContent, 'later prompt');
    okBtn(ctx).dispatch('click');
    assert.equal(okCount, 1);
    assert.equal(overlayEl.classList.contains('open'), false);
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);
});

test('active showConfirm replaced by live showHostkeyChallenge settles old onDismiss once and applies hostkey labels and focus', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hk_replace');
    installRefocusStub(ctx, tab.term);
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);

    let confirmOk = 0;
    let confirmDismissed = 0;
    ctx.showConfirm('确认覆盖？', () => { confirmOk++; }, '覆盖', 'primary', () => { confirmDismissed++; });
    assert.equal(ctx.ModalManager.hasActiveDialog(), true);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), 'confirm');
    assert.equal(okBtn(ctx).className, 'btn-primary');

    emitMismatch(ctx, 'ssh_hk_replace', tab._pendingAttempt);
    assert.equal(confirmDismissed, 1, 'old confirm onDismiss runs once on hostkey replacement');
    assert.equal(confirmOk, 0, 'old confirm onOk never runs');
    assert.equal(ctx.ModalManager.hasActiveDialog(), true);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), 'hostkey');
    assert.equal(overlay.classList.contains('open'), true);
    assert.equal(cancelBtn(ctx).textContent, '拒绝');
    assert.equal(okBtn(ctx).textContent, '信任并连接');
    assert.equal(okBtn(ctx).className, 'btn-danger');
    assert.ok(ctx.document.activeElement === cancelBtn(ctx), 'hostkey replacement focuses safe reject button');

    okBtn(ctx).dispatch('click');
    assert.equal(confirmOk, 0, 'old confirm onOk still never runs after hostkey accept');
    assert.equal(confirmDismissed, 1, 'old confirm onDismiss still ran exactly once');
    const ds = decisions(ctx, 'ssh_hk_replace');
    assert.equal(ds.length, 1);
    assert.deepEqual({ accept: ds[0].payload.accept, trust: ds[0].payload.trust }, { accept: true, trust: true });
    assert.equal(overlay.classList.contains('open'), false);
    assert.equal(cancelBtn(ctx).textContent, '取消');
    assert.equal(okBtn(ctx).textContent, '删除');
    assert.equal(okBtn(ctx).className, 'btn-danger');
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);

    // Repeat with Escape dismissal after replacement: rejects once and transitions back to null.
    const tab2 = pendingSshTab(ctx, 't_hk_replace_esc');
    let confirm2Dismissed = 0;
    let confirm2Ok = 0;
    ctx.showConfirm('第二个确认？', () => { confirm2Ok++; }, '继续', undefined, () => { confirm2Dismissed++; });
    assert.equal(ctx.ModalManager.getActiveDialogKind(), 'confirm');
    emitMismatch(ctx, 'ssh_hk_replace_esc', tab2._pendingAttempt);
    assert.equal(confirm2Dismissed, 1);
    assert.equal(confirm2Ok, 0);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), 'hostkey');
    ctx.closeAllOverlays();
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);
    const dsEsc = decisions(ctx, 'ssh_hk_replace_esc');
    assert.equal(dsEsc.length, 1);
    assert.deepEqual({ accept: dsEsc[0].payload.accept, trust: dsEsc[0].payload.trust }, { accept: false, trust: false });
});

test('modal-manager.js loads cleanly in minimal VM, exposes ModalManager API, drops legacy globals, and follows utils.js before ipc.js in renderer.html', () => {
    assert.equal(modalManagerSrc.includes('require('), false, 'modal-manager.js has no top-level require()');

    const minimalCtx = vm.createContext({});
    assert.doesNotThrow(() => {
        vm.runInContext(modalManagerSrc, minimalCtx, { filename: 'modal-manager.js' });
    }, 'modal-manager.js loads cleanly in minimal VM with no DOM or require');

    const expectedApi = [
        'closeAllOverlays',
        'closeOverlay',
        'openOverlay',
        'pushModalLayer',
        'removeModalLayer',
        'popModalLayer',
        'hasModalLayer',
        'showConfirm',
        'showHostkeyChallenge',
        'hasActiveDialog',
        'getActiveDialogKind',
        '_focusConfirmSafeDefault',
        '_restoreFocusAfterModal',
    ];
    for (const key of expectedApi) {
        assert.equal(typeof minimalCtx.ModalManager[key], 'function', `ModalManager.${key} is a function`);
    }

    const utilsIdx = rendererHtml.indexOf('renderer/utils.js');
    const modalIdx = rendererHtml.indexOf('renderer/modal-manager.js');
    const ipcIdx = rendererHtml.indexOf('renderer/ipc.js');
    assert.ok(utilsIdx > 0 && modalIdx > utilsIdx && modalIdx < ipcIdx,
        'renderer.html loads utils.js < modal-manager.js < ipc.js');

    const ctx = loadVm();
    loadUtils(ctx);
    assert.equal(vm.runInContext('typeof _activeConfirmCleanup', ctx), 'undefined', '_activeConfirmCleanup global removed');
    assert.equal(vm.runInContext('typeof _activeHostkeyCleanup', ctx), 'undefined', '_activeHostkeyCleanup global removed');
    for (const key of expectedApi) {
        assert.equal(typeof ctx.ModalManager[key], 'function', `full VM exposes ModalManager.${key}`);
    }
});

test('Escape opening a follow-up confirm from onDismiss keeps keyboard focus on the second dialog', async () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlayEl = mountConfirmDom(ctx);
    const timers = [];
    const focusLog = [];
    let seq = 0;
    let now = 0;
    ctx.setTimeout = (fn, ms = 0) => {
        const id = ++seq;
        timers.push({ id, fn, at: now + (Number(ms) || 0) });
        return id;
    };
    ctx.clearTimeout = id => {
        const index = timers.findIndex(timer => timer.id === id);
        if (index >= 0) timers.splice(index, 1);
    };
    ctx._refocusActiveTerminal = () => {
        focusLog.push(ctx.document.activeElement);
        ctx.document.activeElement = ctx.document.body;
    };
    const listeners = [];
    const add = ctx.document.addEventListener.bind(ctx.document);
    ctx.document.addEventListener = (type, fn, capture) => {
        if (type === 'keydown' && capture) listeners.push(fn);
        add(type, fn, capture);
    };
    vm.runInContext(shortcutUtilsSrc, ctx, { filename: 'shortcut-utils.js' });
    vm.runInContext(shortcutsSrc, ctx, { filename: 'shortcuts.js' });

    let firstDismissed = 0;
    let secondDismissed = 0;
    ctx.showConfirm('first prompt', () => {}, '确定', undefined, () => {
        firstDismissed++;
        queueMicrotask(() => {
            ctx.showConfirm('second prompt', () => {}, '确定', undefined, () => { secondDismissed++; });
        });
    });
    assert.equal(overlayEl.classList.contains('open'), true);

    const escapeEvent = {
        key: 'Escape', isComposing: false, keyCode: 0,
        target: { tagName: 'TEXTAREA', classList: { contains: () => false } },
        preventDefault() {}, stopPropagation() {},
    };
    for (const fn of listeners) fn(escapeEvent);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(firstDismissed, 1, 'first confirm dismissed once');
    assert.equal(secondDismissed, 0, 'second confirm stays open');
    assert.equal(overlayEl.classList.contains('open'), true, 'second confirm took over overlay');
    assert.equal(ctx.document.getElementById('confirm-msg').textContent, 'second prompt');
    assert.equal(ctx.document.activeElement, cancelBtn(ctx), 'second confirm owns keyboard focus');

    // Clear the synchronous refocus emitted when closing the first confirm;
    // only the 50ms delayed Escape refocus must stay away while the second is open.
    focusLog.length = 0;
    now += 50;
    for (const timer of timers.filter(t => t.at <= now).sort((a, b) => a.at - b.at || a.id - b.id)) {
        timer.fn();
    }
    assert.equal(focusLog.length, 0, '50ms delayed refocus must not steal focus from open follow-up confirm');
    assert.equal(ctx.document.activeElement, cancelBtn(ctx), 'focus stays on second confirm modal');

    ctx.closeAllOverlays();
    assert.equal(secondDismissed, 1);
    assert.equal(overlayEl.classList.contains('open'), false);
});
