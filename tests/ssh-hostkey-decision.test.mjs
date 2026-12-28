// Hostkey mismatch dialog: EVERY dismissal path must resolve the backend's
// suspended decision exactly once (reject by default — never auto-accept).
// Driven through the REAL ipc.js ssh-hostkey-mismatch handler plus the REAL
// modal-manager.js closeAllOverlays / showConfirm / showHostkeyChallenge in the
// shared renderer VM (tests/helpers/renderer-vm.mjs).
//
// Old-code failure notes per test: the three non-button disappearance paths
// (Escape via closeAllOverlays, superseded by a second mismatch, superseded
// by showConfirm) only tore down the DOM and never sent ssh-hostkey-decision,
// so the oneshot in Rust's check_server_key pended forever — the tab stuck at
// "Connecting to ..." with no error, and the russh connection task (plus the
// server-side TCP) leaked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';

const utilsSrc = readFileSync(new URL('../src/renderer/utils.js', import.meta.url), 'utf8');
const modalManagerSrc = readFileSync(new URL('../src/renderer/modal-manager.js', import.meta.url), 'utf8');

// Load the REAL utils.js + modal-manager.js into an already-built renderer VM.
// renderer.html loads utils.js and modal-manager.js before ipc.js, so all
// scripts share one global scope (its lexical const ipcRenderer is what
// ipc.js's handlers resolve at call time). Replicate that here: utils.js's
// top-level requires must resolve to the SAME fakes the VM was built with, or
// its bindings would shadow the recording bus.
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
        return {}; // fs / path: only touched by functions these tests never call
    };
    vm.runInContext(utilsSrc, ctx, { filename: 'utils.js' });
    vm.runInContext(modalManagerSrc, ctx, { filename: 'modal-manager.js' });
}

// The confirm-dialog DOM surface the real handlers bind by id (the shared VM
// page does not ship it; renderer.html does).
function mountConfirmDom(ctx) {
    const mk = (id, cls) => {
        const el = ctx.document.createElement('div');
        if (id) el.setAttribute('id', id);
        if (cls) el.className = cls;
        return el;
    };
    ctx.__body.appendChild(mk('toast'));
    const overlay = mk('overlay-confirm', 'overlay');
    overlay.appendChild(mk('confirm-msg'));
    overlay.appendChild(mk('confirm-cancel'));
    overlay.appendChild(mk('confirm-ok'));
    overlay.appendChild(mk(null, 'overlay-backdrop'));
    ctx.__body.appendChild(overlay);
    return overlay;
}

// A REAL pending SSH attempt: _sshConnectWithCredentials creates the attempt
// record synchronously (ownerWants(att) === true from here on); the queued
// invocation never settles in this harness, which a suspended attempt needs.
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

test('Escape (closeAllOverlays) rejects the pending decision exactly once', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hk1');
    emitMismatch(ctx, 'ssh_hk1', tab._pendingAttempt);
    assert.equal(overlay.classList.contains('open'), true, 'dialog opened');
    assert.equal(decisions(ctx, 'ssh_hk1').length, 0, 'no decision before a dismissal');

    ctx.closeAllOverlays(); // what the Escape keydown handler calls
    assert.equal(overlay.classList.contains('open'), false);
    const ds = decisions(ctx, 'ssh_hk1');
    assert.equal(ds.length, 1, 'the suspended backend attempt is unblocked');
    assert.deepEqual({ accept: ds[0].payload.accept, trust: ds[0].payload.trust },
        { accept: false, trust: false }, 'a non-button dismissal refuses — never auto-accepts');
    assert.equal(ctx.document.getElementById('confirm-cancel').textContent, '取消', 'labels restored');
    assert.equal(ctx.document.getElementById('confirm-ok').textContent, '删除', 'labels restored');

    ctx.closeAllOverlays(); // a repeated sweep must not re-answer the oneshot
    assert.equal(decisions(ctx, 'ssh_hk1').length, 1, 'idempotent: exactly one decision per dialog');
});

test('a second mismatch supersedes the first dialog and rejects the first attempt', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tabA = pendingSshTab(ctx, 't_hkA');
    const tabB = pendingSshTab(ctx, 't_hkB');
    emitMismatch(ctx, 'ssh_A', tabA._pendingAttempt);
    assert.equal(overlay.classList.contains('open'), true);

    emitMismatch(ctx, 'ssh_B', tabB._pendingAttempt); // replaces A's dialog
    assert.equal(overlay.classList.contains('open'), true, 'the second dialog is open');
    const dA = decisions(ctx, 'ssh_A');
    assert.equal(dA.length, 1, 'the superseded attempt still gets its decision');
    assert.equal(dA[0].payload.accept, false);
    assert.equal(decisions(ctx, 'ssh_B').length, 0, 'the live dialog is unanswered');

    ctx.document.getElementById('confirm-ok').dispatch('click'); // user trusts B
    const dB = decisions(ctx, 'ssh_B');
    assert.equal(dB.length, 1);
    assert.deepEqual({ accept: dB[0].payload.accept, trust: dB[0].payload.trust },
        { accept: true, trust: true });
    assert.equal(decisions(ctx, 'ssh_A').length, 1, 'A answered exactly once (no stale listener fired)');
});

test('showConfirm taking the shared DOM rejects the displaced hostkey attempt', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hkC');
    emitMismatch(ctx, 'ssh_C', tab._pendingAttempt);
    assert.equal(overlay.classList.contains('open'), true);

    let okCalls = 0;
    ctx.showConfirm('删除？', () => { okCalls++; });
    assert.equal(overlay.classList.contains('open'), true, 'the confirm dialog shows');
    const dC = decisions(ctx, 'ssh_C');
    assert.equal(dC.length, 1, 'the displaced hostkey attempt is rejected, not left hanging');
    assert.equal(dC[0].payload.accept, false);

    ctx.document.getElementById('confirm-ok').dispatch('click'); // user confirms the delete
    assert.equal(okCalls, 1, 'the confirm callback runs once');
    assert.equal(decisions(ctx, 'ssh_C').length, 1, 'no second hostkey decision leaks through the shared buttons');
});

test('button decisions stay exactly-once against later overlay sweeps', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hkD');
    emitMismatch(ctx, 'ssh_D1', tab._pendingAttempt);
    ctx.document.getElementById('confirm-cancel').dispatch('click');
    assert.equal(decisions(ctx, 'ssh_D1').length, 1, 'explicit reject sent');
    ctx.closeAllOverlays();
    assert.equal(decisions(ctx, 'ssh_D1').length, 1, 'a later sweep does not re-answer');

    const tab2 = pendingSshTab(ctx, 't_hkE');
    emitMismatch(ctx, 'ssh_D2', tab2._pendingAttempt);
    ctx.document.getElementById('confirm-ok').dispatch('click');
    const d2 = decisions(ctx, 'ssh_D2');
    assert.equal(d2.length, 1, 'explicit accept sent once');
    assert.equal(d2[0].payload.accept, true);
    ctx.closeAllOverlays();
    assert.equal(decisions(ctx, 'ssh_D2').length, 1, 'no compensating reject follows an accept');
});

// A throwing focus handoff (for example a disposed terminal) used to escape
// the hostkey cleanup, aborting the rest of closeAllOverlays before the modal
// lock could drain. The hostkey path calls _restoreFocusAfterModal directly,
// so the helper itself must contain the failure.
test('_restoreFocusAfterModal contains a throwing focus handoff', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    vm.runInContext('console.error = function() {};', ctx);
    vm.runInContext('_refocusActiveTerminal = function() { throw new Error("focus failed"); };', ctx);

    assert.doesNotThrow(() => ctx._restoreFocusAfterModal(),
        'the modal helper absorbs focus failures for every caller');
});

test('a throwing focus restore in the hostkey cleanup still drains the overlay sweep', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    const overlay = mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hkF');
    emitMismatch(ctx, 'ssh_F', tab._pendingAttempt);
    assert.equal(overlay.classList.contains('open'), true, 'hostkey dialog opened');

    // The color picker / tab context menu register here instead of being
    // .overlay elements; the sweep drains them after the dialog cleanups.
    let layerClosed = 0;
    ctx.pushModalLayer('color-picker', () => { layerClosed++; });

    vm.runInContext('console.error = function() {};', ctx);
    vm.runInContext('_refocusActiveTerminal = function() { throw new Error("focus failed"); };', ctx);

    ctx.closeAllOverlays();

    assert.equal(layerClosed, 1, 'the registered layer still closes');
    assert.equal(ctx.hasModalLayer(), false, 'the modal layer stack is drained');
    assert.equal(overlay.classList.contains('open'), false, 'the hostkey dialog is closed');
    assert.equal(decisions(ctx, 'ssh_F').length, 1, 'the pending decision was still sent');
});

test('host-key verification ssh-error never auto-retries even when host, path, or OS text matches handshake keywords', async () => {
    const hostkeyMsg = 'SSH host key verification (network.corp:22): read known_hosts C:\\Users\\geoff\\AppData\\Roaming\\ZTerm\\known_hosts.json: The semaphore timeout period has expired';
    for (const { label, payload } of [
        {
            label: 'explicit retryable:false with keyword-heavy hostkey error',
            payload: { error: hostkeyMsg, retryable: false },
        },
        {
            label: 'prefix guard without retryable field',
            payload: { error: hostkeyMsg },
        },
        {
            label: 'explicit retryable:false on rejected key for keyword-bearing hostname',
            payload: { error: 'SSH connect (tcp/handshake network.corp:22): Unknown server key', retryable: false },
        },
        {
            label: 'explicit retryable:false with os error 10050/10051',
            payload: { error: 'SSH connect (tcp/handshake 10.0.0.1:22): host unreachable (os error 10051)', retryable: false },
        },
        {
            label: 'host-key prefix guard with os error 10050',
            payload: { error: 'SSH host key verification (10.0.0.1:22): dead network (os error 10050)' },
        },
        {
            label: 'explicit retryable:false with os error 10053',
            payload: { error: 'SSH connect (tcp/handshake 10.0.0.1:22): connection aborted (os error 10053)', retryable: false },
        },
        {
            label: 'host-key prefix guard with os error 10053 and connection aborted',
            payload: { error: 'SSH host key verification (10.0.0.1:22): connection aborted (os error 10053)' },
        },
    ]) {
        const ctx = loadVm();
        const toasts = [];
        ctx.showToast = (msg, isError) => toasts.push({ msg, isError: !!isError });
        const invokes = [];
        ctx.ipcRenderer.invoke = (cmd, p) => {
            invokes.push({ cmd, payload: p });
            return new Promise(() => {});
        };
        const tab = pendingSshTab(ctx, 't_hk_err');
        const attemptId = tab._pendingAttempt;
        await new Promise(r => setTimeout(r, 0));
        ctx.__emit('ssh-connecting', { tabId: 'ssh_hk_err', attemptId });
        const initialConnects = invokes.filter(i => i.cmd === 'ssh-connect').length;
        assert.equal(initialConnects, 1, `${label}: initial ssh-connect started`);

        ctx.__emit('ssh-error', { tabId: 'ssh_hk_err', attemptId, ...payload });

        const termText = tab.term.buffer.active.lines.map(l => l.text).join('\n');
        assert.equal(tab._sshRetried || 0, 0, `${label}: must not consume retry budget`);
        assert.equal(tab._sessionFailed, true, `${label}: must mark session failed immediately`);
        assert.equal(tab._sshErrored, true, `${label}: must mark tab errored immediately`);
        assert.equal(tab._sshConnecting, false, `${label}: must clear connecting flag`);
        assert.ok(
            termText.includes('[SSH Error]') && termText.includes(payload.error),
            `${label}: must write actionable [SSH Error] into terminal`
        );
        assert.ok(
            !termText.includes('retrying in'),
            `${label}: must not print retry notice`
        );
        assert.ok(
            toasts.some(t => t.isError && t.msg.includes(payload.error)),
            `${label}: must surface actionable error in error toast`
        );

        // Advancing well past every retry backoff window must never spawn a retry connect.
        ctx.__tq.advance(30000);
        await new Promise(r => setTimeout(r, 0));
        assert.equal(
            invokes.filter(i => i.cmd === 'ssh-connect').length,
            initialConnects,
            `${label}: advancing virtual clock must not spawn any retry ssh-connect`
        );
    }

    // Control guard: a retryable transient handshake timeout still enters auto-retry in this harness.
    const ctrlCtx = loadVm();
    const ctrlTab = pendingSshTab(ctrlCtx, 't_hk_ctrl');
    const ctrlAttempt = ctrlTab._pendingAttempt;
    ctrlCtx.__emit('ssh-connecting', { tabId: 'ssh_hk_ctrl', attemptId: ctrlAttempt });
    ctrlCtx.__emit('ssh-error', {
        tabId: 'ssh_hk_ctrl',
        attemptId: ctrlAttempt,
        error: 'SSH connect (tcp/handshake 10.0.0.1:22): timed out after 30s (no response)',
        retryable: true,
    });
    assert.equal(ctrlTab._sshRetried, 1, 'control guard: retryable transient error still auto-retries');
});

test('fail-closed fallback rejects immediately when ModalManager is unavailable', () => {
    // 1. ModalManager never loaded (undefined).
    {
        const ctx = loadVm();
        const overlay = mountConfirmDom(ctx);
        const tab = pendingSshTab(ctx, 't_no_mm');
        assert.equal(typeof ctx.ModalManager, 'undefined');

        emitMismatch(ctx, 'ssh_no_mm', tab._pendingAttempt);
        const ds = decisions(ctx, 'ssh_no_mm');
        assert.equal(ds.length, 1, 'reject decision sent immediately when ModalManager is undefined');
        assert.deepEqual({ accept: ds[0].payload.accept, trust: ds[0].payload.trust }, { accept: false, trust: false });
        assert.equal(overlay.classList.contains('open'), false, 'dialog never opens on fail-closed fallback');
    }

    // 2. ModalManager missing showHostkeyChallenge method or nulled out.
    for (const [label, brokenValue, tabKey, backendId] of [
        ['empty object', {}, 't_bad_mm_obj', 'ssh_bad_mm_obj'],
        ['null', null, 't_bad_mm_null', 'ssh_bad_mm_null'],
    ]) {
        const ctx = loadVm();
        loadUtils(ctx);
        const overlay = mountConfirmDom(ctx);
        const tab = pendingSshTab(ctx, tabKey);
        ctx.ModalManager = brokenValue;

        emitMismatch(ctx, backendId, tab._pendingAttempt);
        const ds = decisions(ctx, backendId);
        assert.equal(ds.length, 1, `reject decision sent immediately when ModalManager is ${label}`);
        assert.deepEqual({ accept: ds[0].payload.accept, trust: ds[0].payload.trust }, { accept: false, trust: false });
        assert.equal(overlay.classList.contains('open'), false);
    }
});

test('ModalManager tracks hostkey dialog state and removes legacy _activeHostkeyCleanup global', () => {
    const ctx = loadVm();
    loadUtils(ctx);
    mountConfirmDom(ctx);
    const tab = pendingSshTab(ctx, 't_hk_state');
    assert.equal(vm.runInContext('typeof _activeHostkeyCleanup', ctx), 'undefined');
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);

    emitMismatch(ctx, 'ssh_hk_state', tab._pendingAttempt);
    assert.equal(ctx.ModalManager.hasActiveDialog(), true);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), 'hostkey');

    ctx.document.getElementById('confirm-cancel').dispatch('click');
    assert.equal(ctx.ModalManager.hasActiveDialog(), false);
    assert.equal(ctx.ModalManager.getActiveDialogKind(), null);
    assert.equal(decisions(ctx, 'ssh_hk_state').length, 1);
    assert.equal(decisions(ctx, 'ssh_hk_state')[0].payload.accept, false);
});
