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
    ];
    for (const key of expectedApi) {
        assert.equal(typeof minimalCtx.ModalManager[key], 'function', `ModalManager.${key} is a function`);
    }
    assert.equal('_focusConfirmSafeDefault' in minimalCtx.ModalManager, false, 'internal focus helper is not on public ModalManager');
    assert.equal('_restoreFocusAfterModal' in minimalCtx.ModalManager, false, 'internal focus helper is not on public ModalManager');
    assert.equal(typeof minimalCtx._focusConfirmSafeDefault, 'function', '_focusConfirmSafeDefault stays a top-level function');
    assert.equal(typeof minimalCtx._restoreFocusAfterModal, 'function', '_restoreFocusAfterModal stays a top-level function');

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

test('missing DOM or missing document fails closed once for both showConfirm and showHostkeyChallenge', () => {
    // 1. Minimal VM without document at all (with and without console).
    {
        const bareCtx = vm.createContext({});
        vm.runInContext(modalManagerSrc, bareCtx, { filename: 'modal-manager.js' });
        let bareDismiss = 0;
        assert.doesNotThrow(() => {
            bareCtx.showConfirm('bare no doc', () => {}, '确定', undefined, () => { bareDismiss++; });
        });
        assert.equal(bareDismiss, 1);

        const minErrors = [];
        const minCtx = vm.createContext({
            console: { error: (...args) => minErrors.push(args.join(' ')) },
        });
        vm.runInContext(modalManagerSrc, minCtx, { filename: 'modal-manager.js' });
        let okCalls = 0;
        let dismissCalls = 0;
        assert.doesNotThrow(() => {
            minCtx.showConfirm('no doc', () => { okCalls++; }, '确定', undefined, () => { dismissCalls++; });
        });
        assert.equal(okCalls, 0);
        assert.equal(dismissCalls, 1);
        assert.equal(minCtx.ModalManager.hasActiveDialog(), false);
        assert.ok(minErrors.some(e => e.includes('DOM unavailable')), 'logs diagnostic when confirm DOM is absent');

        const hkDecisions = [];
        assert.doesNotThrow(() => {
            minCtx.showHostkeyChallenge('no doc hk', (accept, trust) => hkDecisions.push({ accept, trust }));
        });
        assert.deepEqual(hkDecisions, [{ accept: false, trust: false }]);
        assert.equal(minCtx.ModalManager.hasActiveDialog(), false);
        assert.doesNotThrow(() => minCtx.closeAllOverlays());
        assert.doesNotThrow(() => minCtx.closeOverlay('overlay-confirm'));
    }

    // 2. Document present without #overlay-confirm, and with partial #overlay-confirm nodes.
    for (const partialIds of [[], ['confirm-msg', 'confirm-cancel']]) {
        const ctx = loadVm();
        loadUtils(ctx);
        if (partialIds.length > 0) {
            const ov = ctx.document.createElement('div');
            ov.setAttribute('id', 'overlay-confirm');
            ov.className = 'overlay';
            for (const id of partialIds) {
                const el = ctx.document.createElement('div');
                el.setAttribute('id', id);
                ov.appendChild(el);
            }
            ctx.__body.appendChild(ov);
        }
        let okCalls = 0;
        let dismissCalls = 0;
        ctx.showConfirm('missing dom', () => { okCalls++; }, '确定', undefined, () => { dismissCalls++; });
        assert.equal(okCalls, 0);
        assert.equal(dismissCalls, 1, 'showConfirm settles onDismiss once without DOM');
        assert.equal(ctx.ModalManager.hasActiveDialog(), false);

        const hkDecisions = [];
        ctx.showHostkeyChallenge('missing dom hk', (accept, trust) => hkDecisions.push({ accept, trust }));
        assert.deepEqual(hkDecisions, [{ accept: false, trust: false }]);
        assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    }
});

test('closeOverlay("overlay-confirm") settles active dialog, detaches listeners, and restores defaults and focus', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = tabWithTerminal(ctx, 't_close_ov', 'b_close_ov');
    installRefocusStub(ctx, tab.term);
    let okCalls = 0;
    let dismissCalls = 0;

    ctx.showConfirm('confirm closeOverlay', () => { okCalls++; }, '继续', 'primary', () => { dismissCalls++; });
    assert.equal(ctx.ModalManager.hasActiveDialog(), true);
    assert.equal(okBtn(ctx).className, 'btn-primary');

    ctx.closeOverlay('overlay-other');
    assert.equal(overlay.classList.contains('open'), true, 'closing another overlay leaves #overlay-confirm open');
    assert.equal(dismissCalls, 0);

    ctx.closeOverlay('overlay-confirm');
    assert.equal(overlay.classList.contains('open'), false);
    assert.equal(dismissCalls, 1, 'closeOverlay("overlay-confirm") settles onDismiss once');
    assert.equal(okCalls, 0);
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);
    assert.equal(cancelBtn(ctx).textContent, '取消');
    assert.equal(okBtn(ctx).textContent, '删除');
    assert.equal(okBtn(ctx).className, 'btn-danger');
    assert.equal(ctx.__refocusCalls, 1);
    assert.equal((okBtn(ctx)._listeners.get('click') || []).length, 0);
    assert.equal((cancelBtn(ctx)._listeners.get('click') || []).length, 0);

    okBtn(ctx).dispatch('click');
    assert.equal(okCalls, 0, 'detached OK listener does not fire after closeOverlay');
});

test('synchronous re-entrancy in onOk and cancel onDismiss opens follow-up dialog cleanly', () => {
    // 1. onOk synchronously opens a follow-up confirm.
    {
        const ctx = loadVm();
        loadUtils(ctx);
        const overlay = mountConfirmDom(ctx);
        const tab = tabWithTerminal(ctx, 't_re_ok', 'b_re_ok');
        installRefocusStub(ctx, tab.term);
        let secondOk = 0;
        let secondDismiss = 0;

        ctx.showConfirm('first ok', () => {
            ctx.showConfirm('second from ok', () => { secondOk++; }, '继续', 'primary', () => { secondDismiss++; });
        });
        okBtn(ctx).dispatch('click');

        assert.equal(overlay.classList.contains('open'), true, 'follow-up from onOk stays open');
        assert.equal(ctx.ModalManager.getActiveDialogKind(), 'confirm');
        assert.equal(ctx.document.getElementById('confirm-msg').textContent, 'second from ok');
        assert.equal(okBtn(ctx).className, 'btn-primary');
        assert.equal(ctx.document.activeElement, cancelBtn(ctx));
        assert.equal(secondDismiss, 0);

        okBtn(ctx).dispatch('click');
        assert.equal(secondOk, 1);
        assert.equal(secondDismiss, 0);
        assert.equal(overlay.classList.contains('open'), false);
        assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    }

    // 2. Cancel onDismiss synchronously opens a follow-up confirm.
    {
        const ctx = loadVm();
        loadUtils(ctx);
        const overlay = mountConfirmDom(ctx);
        const tab = tabWithTerminal(ctx, 't_re_cancel', 'b_re_cancel');
        installRefocusStub(ctx, tab.term);
        let secondOk = 0;

        ctx.showConfirm('first cancel', () => {}, '覆盖', undefined, () => {
            ctx.showConfirm('second from cancel', () => { secondOk++; });
        });
        cancelBtn(ctx).dispatch('click');

        assert.equal(overlay.classList.contains('open'), true, 'follow-up from cancel onDismiss stays open');
        assert.equal(ctx.ModalManager.getActiveDialogKind(), 'confirm');
        assert.equal(ctx.document.getElementById('confirm-msg').textContent, 'second from cancel');
        assert.equal(ctx.document.activeElement, cancelBtn(ctx));

        okBtn(ctx).dispatch('click');
        assert.equal(secondOk, 1);
        assert.equal(overlay.classList.contains('open'), false);
        assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    }
});

test('synchronous re-entrancy during superseding open and closeAllOverlays drains all dialogs without listener leak or zombie state', () => {
    // 1. A.onDismiss synchronously opens B; C supersedes A -> both A and B settle, only C receives clicks.
    {
        const ctx = loadVm();
        loadUtils(ctx);
        const overlay = mountConfirmDom(ctx);
        let aOk = 0, aDismiss = 0;
        let bOk = 0, bDismiss = 0;
        let cOk = 0, cDismiss = 0;

        ctx.showConfirm('A', () => { aOk++; }, '确认A', undefined, () => {
            aDismiss++;
            ctx.showConfirm('B', () => { bOk++; }, '确认B', undefined, () => { bDismiss++; });
        });
        ctx.showConfirm('C', () => { cOk++; }, '确认C', 'primary', () => { cDismiss++; });

        assert.equal(aDismiss, 1);
        assert.equal(bDismiss, 1, 're-entrantly opened B is also drained before C opens');
        assert.equal(cDismiss, 0);
        assert.equal(aOk, 0);
        assert.equal(bOk, 0);
        assert.equal(overlay.classList.contains('open'), true);
        assert.equal(ctx.document.getElementById('confirm-msg').textContent, 'C');
        assert.equal((okBtn(ctx)._listeners.get('click') || []).length, 1, 'only C click listener is attached');
        assert.equal((cancelBtn(ctx)._listeners.get('click') || []).length, 1);

        okBtn(ctx).dispatch('click');
        assert.equal(cOk, 1, 'clicking OK triggers only C');
        assert.equal(bOk, 0, 'B listener did not leak');
        assert.equal(aOk, 0);
        assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    }

    // 2. A.onDismiss synchronously opens B; closeAllOverlays drains both without leaving a hidden zombie.
    {
        const ctx = loadVm();
        loadUtils(ctx);
        const overlay = mountConfirmDom(ctx);
        let aDismiss = 0;
        let bOk = 0, bDismiss = 0;

        ctx.showConfirm('A2', () => {}, '确认A2', undefined, () => {
            aDismiss++;
            ctx.showConfirm('B2', () => { bOk++; }, '确认B2', undefined, () => { bDismiss++; });
        });

        ctx.closeAllOverlays();
        assert.equal(aDismiss, 1);
        assert.equal(bDismiss, 1, 'closeAllOverlays also drains re-entrantly opened B2');
        assert.equal(overlay.classList.contains('open'), false);
        assert.equal(ctx.ModalManager.hasActiveDialog(), false);
        assert.equal(ctx.ModalManager.getActiveDialogKind(), null);
        assert.equal((okBtn(ctx)._listeners.get('click') || []).length, 0);
        assert.equal((cancelBtn(ctx)._listeners.get('click') || []).length, 0);

        okBtn(ctx).dispatch('click');
        assert.equal(bOk, 0);
    }

    // 3. Pathological infinite synchronous re-entrancy hits the loop cap cleanly and fails closed on C without stacking listeners.
    {
        const ctx = loadVm();
        loadUtils(ctx);
        mountConfirmDom(ctx);
        const errors = [];
        ctx.console = { ...ctx.console, error: (...args) => errors.push(args.join(' ')) };

        let loopCount = 0;
        const openLoop = () => {
            loopCount++;
            ctx.showConfirm(`loop-${loopCount}`, () => {}, '确定', undefined, () => {
                openLoop();
            });
        };
        openLoop();

        let cOk = 0;
        let cDismiss = 0;
        assert.doesNotThrow(() => {
            ctx.showConfirm('C-capped', () => { cOk++; }, '确定', undefined, () => { cDismiss++; });
        });
        assert.equal(cOk, 0);
        assert.equal(cDismiss, 1, 'incoming dialog fails closed when re-entrancy guard trips');
        assert.ok(errors.some(e => e.includes('re-entrancy limit')), 're-entrancy limit error logged');
        assert.equal((okBtn(ctx)._listeners.get('click') || []).length, 1, 'no duplicate OK listener stacked');
        assert.equal((cancelBtn(ctx)._listeners.get('click') || []).length, 1, 'no duplicate cancel listener stacked');
        assert.equal(vm.runInContext('_cancelReentrancyDepth', ctx), 0, 'module re-entrancy counter resets after unwind');
    }

    // 4. Recursive synchronous re-entrancy (onDismiss opens dialog + invokes closeAllOverlays)
    // shares the module-level _cancelReentrancyDepth cap without stack overflow and
    // leaves #overlay-confirm visible rather than stripping .open off an active dialog.
    {
        const ctx = loadVm();
        loadUtils(ctx);
        const confirmOv = mountConfirmDom(ctx);
        const otherOv = ctx.document.createElement('div');
        otherOv.setAttribute('id', 'overlay-other');
        otherOv.className = 'overlay open';
        ctx.__body.appendChild(otherOv);
        let layerClosed = 0;
        ctx.pushModalLayer('color-picker', () => { layerClosed++; });
        const errors = [];
        ctx.console = { ...ctx.console, error: (...args) => errors.push(args.join(' ')) };

        let depth = 0;
        const openRecursive = () => {
            depth++;
            ctx.showConfirm(`rec-${depth}`, () => {}, '确定', undefined, () => {
                openRecursive();
                ctx.closeAllOverlays();
            });
        };
        openRecursive();

        assert.doesNotThrow(() => ctx.closeAllOverlays());
        assert.equal(depth, 17, 'shared module-level cap bounds recursive re-entrancy at 16 cancels');
        assert.ok(errors.some(e => e.includes('re-entrancy limit')), 're-entrancy limit error logged once');
        assert.equal(confirmOv.classList.contains('open'), true, 'un-drained #overlay-confirm stays visible instead of becoming an invisible zombie');
        assert.equal(ctx.ModalManager.hasActiveDialog(), true);
        assert.equal(otherOv.classList.contains('open'), false, 'other .overlay.open overlays still close');
        assert.equal(layerClosed, 1, 'modal layer stack still drains');
        assert.equal(ctx.hasModalLayer(), false);
        assert.equal(vm.runInContext('_cancelReentrancyDepth', ctx), 0, 'module re-entrancy counter resets after unwind');
    }
});
