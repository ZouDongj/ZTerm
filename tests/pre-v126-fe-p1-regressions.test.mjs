// Regression tests for pre-v1.2.6 Frontend P1 Stability, Security & CSP fixes:
// 1. Unified 4-flag isActiveTransfer semantics across update-utils, sftp-progress-ring,
//    sftp.js (TransferManager + SFTP), tabs.js, main.js, and renderer.html script order.
// 2. Delegated transfer flyout click/mousedown handling (zero inline onclick XSS risk)
//    and pure read-only _renderPanel()/_activeItemHtml() with EMA speed updated in update().
// 3. Split-pane SSH restore credential decrypt-failure handling & close-in-flight revoke.
// 4. Split-pane pty-output draining of buffered ptyBuffers preserving _ztermReplayPending.
// 5. Split-pane pty-exit cleanup when pane exits before pane.term mounts.
// 6. _handleBeforeQuit awaiting in-flight persistSettings._pending before final save/exit.
// 7. CSP free of 'unsafe-eval' and fail-closed Windows platform detection in
//    conpty-caret.js and renderer.html.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const require = createRequire(import.meta.url);
const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const flushAsync = () => new Promise(r => setImmediate(r)).then(() => new Promise(r => setImmediate(r)));

// ── Fix 1: Unified isActiveTransfer across all consumers ─────────────────────

test('Fix 1: update-utils countUpdateBlockers excludes failed/errored/null transfers and delegates to SftpTransferGuard', () => {
    const { countUpdateBlockers } = require('../src/renderer/update-utils.js');
    const mixed = [
        { id: 1, done: false, cancelled: false },
        { id: 2, done: true, cancelled: false },
        { id: 3, done: false, cancelled: true },
        { id: 4, done: false, cancelled: false, failed: true },
        { id: 5, done: false, cancelled: false, error: 'connection reset' },
        null,
        undefined,
        'bogus',
    ];
    assert.deepEqual(
        countUpdateBlockers([], mixed, () => []),
        { ssh: 0, sftp: 1 },
        'standalone CJS fallback excludes done, cancelled, failed, errored, and non-object entries',
    );

    // When SftpTransferGuard is loaded in browser global scope, countUpdateBlockers delegates to it.
    let guardCalls = 0;
    const guardSrc = readSrc('src/renderer/sftp-transfer-guard.js');
    const updateSrc = readSrc('src/renderer/update-utils.js');
    const ctx = vm.createContext({});
    ctx.globalThis = ctx;
    vm.runInContext(guardSrc, ctx, { filename: 'sftp-transfer-guard.js' });
    const origIsActive = ctx.SftpTransferGuard.isActiveTransfer;
    ctx.SftpTransferGuard.isActiveTransfer = (t) => {
        guardCalls++;
        return origIsActive(t);
    };
    vm.runInContext(updateSrc, ctx, { filename: 'update-utils.js' });

    const res = ctx.countUpdateBlockers([], mixed, () => []);
    assert.deepEqual({ ...res }, { ssh: 0, sftp: 1 });
    assert.equal(guardCalls, mixed.length, 'countUpdateBlockers delegates each entry to SftpTransferGuard.isActiveTransfer');
});

test('Fix 1: sftp-progress-ring delegates to SftpTransferGuard when present and enforces 4-flag object fallback standalone', () => {
    const ringCjs = require('../src/renderer/sftp-progress-ring.js');
    assert.equal(ringCjs.isActiveTransfer({ done: false, cancelled: false }), true);
    assert.equal(ringCjs.isActiveTransfer({ done: false, cancelled: false, failed: true }), false);
    assert.equal(ringCjs.isActiveTransfer({ done: false, cancelled: false, error: 'EIO' }), false);
    assert.equal(ringCjs.isActiveTransfer('not-an-object'), false);
    assert.equal(ringCjs.isActiveTransfer(null), false);

    let guardCalls = 0;
    const ctx = vm.createContext({});
    ctx.globalThis = ctx;
    vm.runInContext(readSrc('src/renderer/sftp-transfer-guard.js'), ctx, { filename: 'sftp-transfer-guard.js' });
    const orig = ctx.SftpTransferGuard.isActiveTransfer;
    ctx.SftpTransferGuard.isActiveTransfer = (t) => {
        guardCalls++;
        return orig(t);
    };
    vm.runInContext(readSrc('src/renderer/sftp-progress-ring.js'), ctx, { filename: 'sftp-progress-ring.js' });

    const state = ctx.SftpProgressRing.computeTransferRingState([
        { transferred: 40, total: 100, done: false, cancelled: false, failed: true },
        { transferred: 50, total: 100, done: false, cancelled: false, error: 'EOF' },
        { transferred: 25, total: 100, done: false, cancelled: false },
    ]);
    assert.equal(state.activeCount, 1);
    assert.equal(state.percent, 25);
    assert.equal(guardCalls, 3, 'SftpProgressRing delegates to SftpTransferGuard.isActiveTransfer');
});

test('Fix 1: TransferManager and SFTP._countActiveTransfers treat failed/errored transfers as inactive everywhere', async () => {
    const vmEnv = await loadSftpVm();
    const activeId = vmEnv.TransferManager.add('live.bin', 'upload', 'sessA', undefined, '/srv/live.bin');
    const failedId = vmEnv.TransferManager.add('broken.bin', 'upload', 'sessA', undefined, '/srv/broken.bin');
    const errId = vmEnv.TransferManager.add('errored.bin', 'upload', 'sessA', undefined, '/srv/errored.bin');
    const failedEntry = vmEnv.TransferManager._transfers.find(t => t.id === failedId);
    const errEntry = vmEnv.TransferManager._transfers.find(t => t.id === errId);
    failedEntry.failed = true;
    failedEntry._speed = 5000;
    errEntry.error = 'broken pipe';
    errEntry._speed = 8000;
    const activeEntry = vmEnv.TransferManager._transfers.find(t => t.id === activeId);
    activeEntry._speed = 1200;

    assert.equal(vmEnv.TransferManager._isActive(activeEntry), true);
    assert.equal(vmEnv.TransferManager._isActive(failedEntry), false);
    assert.equal(vmEnv.TransferManager._isActive(errEntry), false);
    assert.equal(vmEnv.TransferManager._activeCount(), 1);
    assert.equal(vmEnv.SFTP._countActiveTransfers('sessA'), 1);

    // Same-name upload gate must ignore failed/errored transfers.
    assert.equal(vmEnv.TransferManager.hasPendingUploadTo('sessA', '/srv/live.bin'), true);
    assert.equal(vmEnv.TransferManager.hasPendingUploadTo('sessA', '/srv/broken.bin'), false);
    assert.equal(vmEnv.TransferManager.hasPendingUploadTo('sessA', '/srv/errored.bin'), false);

    // Group aggregates exclude failed/errored entries from running count and rate.
    const groups = vmEnv.TransferManager._groups();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].running, 1);
    assert.equal(groups[0].rate, 1200);

    // Panel renders clear-done button and dismiss (remove) controls for failed/errored rows.
    vmEnv.TransferManager.openPanel();
    const actionsHtml = vmEnv.ctx.document.getElementById('transfer-header-actions').innerHTML;
    const bodyHtml = vmEnv.ctx.document.getElementById('transfer-panel-body').innerHTML;
    assert.ok(actionsHtml.includes('清除已完成'), 'failed/errored entries expose clear-done action');
    assert.ok(bodyHtml.includes('data-action="remove" data-transfer-id="' + failedId + '"'));
    assert.ok(bodyHtml.includes('data-action="remove" data-transfer-id="' + errId + '"'));
    assert.ok(bodyHtml.includes('data-action="cancel" data-transfer-id="' + activeId + '"'));

    // clearDone clears failed/errored entries while preserving active transfers.
    vmEnv.TransferManager.clearDone();
    assert.deepEqual(Array.from(vmEnv.TransferManager._transfers, t => t.id), [activeId]);

    // Fallback when SftpTransferGuard is unavailable still excludes failed/errored entries.
    vmEnv.ctx.SftpTransferGuard = undefined;
    vmEnv.TransferManager._transfers.push({ id: 99, tabId: 'sessA', done: false, cancelled: false, failed: true });
    assert.equal(vmEnv.SFTP._countActiveTransfers('sessA'), 1);
    assert.equal(vmEnv.TransferManager._activeCount(), 1);
});

test('Fix 1: renderer.html loads sftp-transfer-guard.js before all consumers', () => {
    const html = readSrc('src/renderer.html');
    const idxOf = (file) => html.indexOf(`<script src="renderer/${file}"></script>`);
    const guardIdx = idxOf('sftp-transfer-guard.js');
    assert.ok(guardIdx > 0, 'sftp-transfer-guard.js tag present');
    for (const consumer of ['update-utils.js', 'tabs.js', 'sftp-progress-ring.js', 'sftp.js', 'main.js']) {
        const idx = idxOf(consumer);
        assert.ok(idx > guardIdx, `sftp-transfer-guard.js must load before ${consumer}`);
    }
});

// ── Fix 2: Flyout delegation (zero inline onclick XSS) + pure render EMA ─────

test('Fix 2: transfer flyout uses delegated data-action handlers with zero inline onclick and handles hostile tabIds safely', async () => {
    const vmEnv = await loadSftpVm();
    const hostileId = `sess'\\");alert(1);//<img src=x>`;
    const id1 = vmEnv.TransferManager.add('a.bin', 'upload', hostileId, undefined, '/srv/a.bin');
    const id2 = vmEnv.TransferManager.add('b.bin', 'download', 'sessB', 'C:\\b.bin');
    vmEnv.TransferManager.complete(id2);
    vmEnv.TransferManager.openPanel();

    const body = vmEnv.ctx.document.getElementById('transfer-panel-body');
    const actions = vmEnv.ctx.document.getElementById('transfer-header-actions');

    assert.doesNotMatch(body.innerHTML, /\bon(click|mousedown)\s*=/i, 'body markup has zero inline event handlers');
    assert.doesNotMatch(actions.innerHTML, /\bon(click|mousedown)\s*=/i, 'actions markup has zero inline event handlers');
    assert.ok(body.innerHTML.includes('data-action="toggle-group"'), 'group header carries delegated data-action');
    assert.ok(body.innerHTML.includes('data-group-id="'), 'group header carries escaped data-group-id');
    assert.ok(!body.innerHTML.includes('<img src=x>'), 'hostile tabId HTML is escaped in attribute');

    // Re-rendering multiple times must not double-bind listeners.
    vmEnv.TransferManager._renderPanel();
    vmEnv.TransferManager._renderPanel();
    assert.equal((body._listeners.get('click') || []).length, 1, 'body click listener bound exactly once');
    assert.equal((actions._listeners.get('click') || []).length, 1, 'actions click listener bound exactly once');

    // Simulate a delegated click on a child span inside the hostile group's header.
    const header = vmEnv.ctx.document.createElement('div');
    header.className = 'transfer-group-header';
    header.setAttribute('data-action', 'toggle-group');
    header.setAttribute('data-group-id', hostileId);
    const labelSpan = vmEnv.ctx.document.createElement('span');
    header.appendChild(labelSpan);
    body.appendChild(header);

    let stopped = false;
    body.dispatch('click', { target: labelSpan, stopPropagation() { stopped = true; } });
    assert.equal(stopped, true, 'handled flyout click stops propagation before document click-outside');
    assert.equal(vmEnv.TransferManager._collapsedGroups.has(hostileId), true, 'hostile group collapsed via delegation');

    body.dispatch('click', { target: labelSpan, stopPropagation() {} });
    assert.equal(vmEnv.TransferManager._collapsedGroups.has(hostileId), false, 'hostile group expanded cleanly on second click');

    // Clicking a nested remove-history button inside a clickable open-in-explorer row fires ONLY removeHistory.
    const row = vmEnv.ctx.document.createElement('div');
    row.className = 'transfer-item';
    row.setAttribute('data-action', 'open-in-explorer');
    row.setAttribute('data-history-index', '0');
    const rmBtn = vmEnv.ctx.document.createElement('button');
    rmBtn.className = 'transfer-item-btn';
    rmBtn.setAttribute('data-action', 'remove-history');
    rmBtn.setAttribute('data-history-index', '0');
    const iconSpan = vmEnv.ctx.document.createElement('span');
    rmBtn.appendChild(iconSpan);
    row.appendChild(rmBtn);
    body.appendChild(row);

    const openCallsBefore = vmEnv.ctx.__sends.filter(s => s.cmd === 'open-in-explorer').length;
    body.dispatch('click', { target: iconSpan, stopPropagation() {} });
    assert.equal(vmEnv.TransferManager._history.length, 0, 'remove-history button removed history entry');
    assert.equal(
        vmEnv.ctx.__sends.filter(s => s.cmd === 'open-in-explorer').length,
        openCallsBefore,
        'clicking nested remove-history button does not also fire outer open-in-explorer action',
    );

    // Delegated mousedown on item buttons prevents default (dock-button focus contract).
    let mousedownPrevented = false;
    body.dispatch('mousedown', { target: iconSpan, preventDefault() { mousedownPrevented = true; } });
    assert.equal(mousedownPrevented, true, 'item button mousedown prevents focus steal');

    // Delegated cancel button cancels the active transfer.
    const cancelBtn = vmEnv.ctx.document.createElement('button');
    cancelBtn.className = 'transfer-item-btn';
    cancelBtn.setAttribute('data-action', 'cancel');
    cancelBtn.setAttribute('data-transfer-id', String(id1));
    body.appendChild(cancelBtn);
    body.dispatch('click', { target: cancelBtn, stopPropagation() {} });
    assert.equal(vmEnv.TransferManager._transfers.find(t => t.id === id1).cancelled, true);

    // Delegated clear-done action button works via #transfer-header-actions.
    const clearBtn = vmEnv.ctx.document.createElement('button');
    clearBtn.className = 'transfer-group-btn';
    clearBtn.setAttribute('data-action', 'clear-done');
    actions.appendChild(clearBtn);
    let actionsPrevented = false;
    actions.dispatch('mousedown', { target: clearBtn, preventDefault() { actionsPrevented = true; } });
    assert.equal(actionsPrevented, true);
    actions.dispatch('click', { target: clearBtn, stopPropagation() {} });
    assert.equal(vmEnv.TransferManager._transfers.length, 0);
});

test('Fix 2: EMA speed updates inside TransferManager.update() on the same tick and _renderPanel() never mutates speed state', async () => {
    const vmEnv = await loadSftpVm();
    let nowMs = 1000;
    vmEnv.ctx.Date = class extends Date {
        static now() { return nowMs; }
    };

    const id = vmEnv.TransferManager.add('big.iso', 'download', 'sessA', 'C:\\big.iso');
    const entry = vmEnv.TransferManager._transfers.find(t => t.id === id);
    assert.equal(entry._lastUpdate, 1000);
    assert.equal(entry._speed, 0);

    // 1 second later, 1000 bytes progress -> instantaneous rate = 1000 B/s immediately visible in _groups().
    nowMs = 2000;
    vmEnv.TransferManager.update(id, 1000, 10000);
    assert.equal(entry._speed, 1000, 'EMA speed updated synchronously inside update()');
    assert.equal(entry._lastUpdate, 2000);
    assert.equal(entry._lastBytes, 1000);
    assert.equal(vmEnv.TransferManager._groups()[0].rate, 1000, 'group rate reflects updated speed on the exact same tick');

    // Time passes without new bytes; opening panel, rendering, and toggling groups MUST NOT mutate speed or dt.
    nowMs = 6000;
    vmEnv.TransferManager.openPanel();
    vmEnv.TransferManager.toggleGroup('sessA');
    vmEnv.TransferManager.toggleGroup('sessA');
    vmEnv.TransferManager._renderPanel();
    assert.equal(entry._speed, 1000, 'pure render and group toggle do not decay or mutate _speed');
    assert.equal(entry._lastUpdate, 2000, 'pure render does not advance _lastUpdate');
    assert.equal(entry._lastBytes, 1000, 'pure render does not mutate _lastBytes');

    // Next progress update applies EMA smoothing: 2000 bytes over 4s -> inst = 500 -> 1000*0.6 + 500*0.4 = 800.
    vmEnv.TransferManager.update(id, 3000, 10000);
    assert.equal(entry._speed, 800, 'subsequent update() smooths speed with EMA');
    assert.equal(entry._lastUpdate, 6000);
    assert.equal(entry._lastBytes, 3000);
});

// ── Fix 3: Split-pane SSH restore decrypt & close-in-flight guards ───────────

function loadSplitRestoreVm() {
    const ctx = loadVm();
    vm.runInContext(readSrc('src/renderer/tab-serialize.js'), ctx, { filename: 'tab-serialize.js' });
    const toasts = [];
    const invokes = [];
    ctx.showToast = (msg, isError) => toasts.push({ msg: String(msg), isError: !!isError });
    ctx.ipcRenderer.invoke = (cmd, payload) => {
        const rec = { cmd, payload };
        rec.promise = new Promise((resolve, reject) => {
            rec.resolve = resolve;
            rec.reject = reject;
        });
        invokes.push(rec);
        return rec.promise;
    };
    return { ctx, toasts, invokes };
}

function splitSshRestoreSpec(profileId = 'prof1') {
    return {
        name: 'Split SSH',
        type: 'ssh',
        host: 'host.example',
        user: 'ops',
        sshProfileId: profileId,
        splitRoot: {
            orientation: 'h',
            ratios: [0.5, 0.5],
            children: [
                { type: 'leaf', name: 'Pane A', paneType: 'ssh', sshHost: 'host.example', sshPort: 22, sshUser: 'ops', sshProfileId: profileId },
                { type: 'leaf', name: 'Pane B', paneType: 'local', command: 'powershell.exe', args: [] },
            ],
        },
    };
}

test('Fix 3: split-pane SSH restore skips register-credential when encryptedPassword is empty string and no key', async () => {
    const { ctx, invokes } = loadSplitRestoreVm();
    ctx.TabManager.sshProfiles = [{ id: 'prof_empty', host: 'host.example', username: 'ops', encryptedPassword: '', privateKeyPath: '' }];

    ctx.TabManager._restoreSplitTab(splitSshRestoreSpec('prof_empty'));
    await flushAsync();

    assert.equal(invokes.filter(i => i.cmd === 'register-credential').length, 0,
        'empty encryptedPassword with no privateKeyPath must not trigger register-credential');
    assert.equal(invokes.filter(i => i.cmd === 'ssh-connect').length, 1,
        'pane spawns directly without credential registration');
});

test('Fix 3: split-pane SSH restore handles decrypt refusal (resolved & rejected) without falling back to bare connect', async () => {
    // Case A: resolved credential-decrypt-failed
    {
        const { ctx, invokes, toasts } = loadSplitRestoreVm();
        ctx.TabManager.sshProfiles = [{ id: 'prof1', host: 'host.example', username: 'ops', encryptedPassword: 'enc_blob' }];
        const tab = ctx.TabManager._restoreSplitTab(splitSshRestoreSpec('prof1'));
        const [paneA] = ctx.getAllPanes(tab);

        const reg = invokes.find(i => i.cmd === 'register-credential');
        assert.ok(reg, 'register-credential invoked for split SSH pane');
        reg.resolve({ credId: null, error: 'DPAPI decrypt failed', errorKind: 'credential-decrypt-failed' });
        await flushAsync();

        assert.equal(paneA.connected, false);
        assert.equal(paneA._sshErrored, true, 'pane flagged errored on decrypt refusal');
        assert.equal(invokes.filter(i => i.cmd === 'ssh-connect').length, 0, 'no bare ssh-connect fallback on decrypt failure');
        assert.ok(toasts.some(t => t.isError && /无法在此计算机上解密/.test(t.msg)), 'decrypt error toast shown');
    }

    // Case B: rejected invoke with decrypt error
    {
        const { ctx, invokes, toasts } = loadSplitRestoreVm();
        ctx.TabManager.sshProfiles = [{ id: 'prof1', host: 'host.example', username: 'ops', encryptedPassword: 'enc_blob' }];
        const tab = ctx.TabManager._restoreSplitTab(splitSshRestoreSpec('prof1'));
        const [paneA] = ctx.getAllPanes(tab);

        const reg = invokes.find(i => i.cmd === 'register-credential');
        reg.reject(new Error('credential decrypt error'));
        await flushAsync();

        assert.equal(paneA.connected, false);
        assert.equal(paneA._sshErrored, true, 'pane flagged errored when invoke rejects with decrypt error');
        assert.equal(invokes.filter(i => i.cmd === 'ssh-connect').length, 0, 'rejection must never fall back to doSpawn(null)');
        assert.ok(toasts.some(t => t.isError && /无法在此计算机上解密/.test(t.msg)));
    }

    // Case C: non-decrypt registration failure stays disconnected without bare connect or decrypt toast
    {
        const { ctx, invokes, toasts } = loadSplitRestoreVm();
        ctx.TabManager.sshProfiles = [{ id: 'prof1', host: 'host.example', username: 'ops', encryptedPassword: 'enc_blob' }];
        const tab = ctx.TabManager._restoreSplitTab(splitSshRestoreSpec('prof1'));
        const [paneA] = ctx.getAllPanes(tab);

        invokes.find(i => i.cmd === 'register-credential').resolve({ credId: null, error: 'credential store full' });
        await flushAsync();

        assert.equal(paneA.connected, false);
        assert.ok(!paneA._sshErrored);
        assert.equal(invokes.filter(i => i.cmd === 'ssh-connect').length, 0);
        assert.equal(toasts.filter(t => t.isError).length, 0);
    }
});

test('Fix 3: split-pane SSH restore revokes credential and aborts spawn if pane or tab closes while registration is in flight', async () => {
    // Subcase 1: specific pane closed while register-credential is in flight
    {
        const { ctx, invokes } = loadSplitRestoreVm();
        ctx.TabManager.sshProfiles = [{ id: 'prof1', host: 'host.example', username: 'ops', encryptedPassword: 'enc_blob' }];
        const tab = ctx.TabManager._restoreSplitTab(splitSshRestoreSpec('prof1'));
        const [paneA] = ctx.getAllPanes(tab);

        const reg = invokes.find(i => i.cmd === 'register-credential');
        assert.ok(reg);

        ctx.TabManager._closePane(tab.id, paneA.id);
        reg.resolve({ credId: 'cred_orphan_pane' });
        await flushAsync();

        const revokes = ctx.__sends.filter(s => s.cmd === 'revoke-credential' && s.payload?.credId === 'cred_orphan_pane');
        assert.equal(revokes.length, 1, 'orphaned pane credential revoked immediately');
        assert.equal(invokes.filter(i => i.cmd === 'ssh-connect').length, 0, 'closed pane never spawns ssh-connect');
        assert.equal(paneA._sshCredId ?? null, null, 'dead pane does not retain revoked credId');
    }

    // Subcase 2: whole tab closing (in _closingTabs) while register-credential is in flight
    {
        const { ctx, invokes } = loadSplitRestoreVm();
        ctx.TabManager.tabs.push({ id: 't_keep', name: 'keep', type: 'local', tabId: 'local_keep', connected: true });
        ctx.TabManager.sshProfiles = [{ id: 'prof1', host: 'host.example', username: 'ops', encryptedPassword: 'enc_blob' }];
        const tab = ctx.TabManager._restoreSplitTab(splitSshRestoreSpec('prof1'));

        const reg = invokes.find(i => i.cmd === 'register-credential');
        ctx.TabManager.closeTab(tab.id);
        reg.resolve({ credId: 'cred_orphan_tab' });
        await flushAsync();

        const revokes = ctx.__sends.filter(s => s.cmd === 'revoke-credential' && s.payload?.credId === 'cred_orphan_tab');
        assert.equal(revokes.length, 1, 'orphaned tab credential revoked immediately while tab is closing');
        assert.equal(invokes.filter(i => i.cmd === 'ssh-connect').length, 0, 'closing tab never spawns ssh-connect');
    }
});

// ── Fix 4: Split-pane pty-output flushes ptyBuffers ──────────────────────────

test('Fix 4: split-pane pty-output drains buffered ptyBuffers in order and respects _ztermReplayPending queueing', () => {
    // Subcase 1: early chunks buffered before pane.term arrives flush before subsequent live chunk
    {
        const ctx = loadVm();
        ctx.applyHighlight = (s) => s;
        const writes = [];
        const pane = { id: 'p1', tabId: 'local_sp_1', type: 'local', connected: true, term: null };
        const tab = {
            id: 't1', name: 'Split', type: 'local', connected: true,
            splitRoot: { orientation: 'h', ratios: [1], children: [pane] },
        };
        ctx.TabManager.tabs.push(tab);

        // Early output arrives before pane.term is mounted.
        ctx.__emit('pty-output', { tabId: 'local_sp_1', data: 'early-chunk-1\r\n' });
        ctx.__emit('pty-output', { tabId: 'local_sp_1', data: 'early-chunk-2\r\n' });
        assert.equal(ctx.ptyBuffers['local_sp_1'], 'early-chunk-1\r\nearly-chunk-2\r\n');

        // Mount pane.term (leaving buffered chunks intact) and deliver a live chunk.
        pane.term = {
            write(data, cb) { writes.push(data); cb?.(); },
        };
        ctx.__emit('pty-output', { tabId: 'local_sp_1', data: 'live-chunk-3' });

        assert.equal('local_sp_1' in ctx.ptyBuffers, false, 'ptyBuffers[tabId] cleared after flush');
        assert.deepEqual(
            writes,
            ['early-chunk-1\r\nearly-chunk-2\r\n', 'live-chunk-3'],
            'buffered early chunks drain strictly before live chunk',
        );
    }

    // Subcase 2: replay-pending terminal queues both drained buffer and live chunk behind replay
    {
        const ctx = loadVm();
        ctx.applyHighlight = (s) => s;
        const directWrites = [];
        const pane = { id: 'p2', tabId: 'local_sp_2', type: 'local', connected: true, term: null };
        const tab = {
            id: 't2', name: 'Split Replay', type: 'local', connected: true,
            splitRoot: { orientation: 'h', ratios: [1], children: [pane] },
        };
        ctx.TabManager.tabs.push(tab);

        ctx.__emit('pty-output', { tabId: 'local_sp_2', data: 'buffered-before-term' });
        pane.term = {
            _ztermReplayPending: true,
            _ztermReplayQueueing: true,
            write(data, cb) { directWrites.push(data); cb?.(); },
        };
        ctx.__emit('pty-output', { tabId: 'local_sp_2', data: 'live-during-replay' });

        assert.equal('local_sp_2' in ctx.ptyBuffers, false, 'ptyBuffers drained into replay queue');
        assert.deepEqual(directWrites, [], 'neither buffered nor live chunks bypass replay queue');
        assert.deepEqual(
            Array.from(pane.term._ztermPendingLiveWrites, w => w.data),
            ['buffered-before-term', 'live-during-replay'],
            'drained buffer precedes live chunk inside _ztermPendingLiveWrites queue',
        );
    }
});

// ── Fix 5: Split-pane pty-exit cleanup before pane.term mounts ───────────────

test('Fix 5: pty-exit cleans up pane.connected, _sessionFailed, header dot, and tab state even when pane.term is null', () => {
    const ctx = loadVm();
    const p1 = { id: 'p_early', tabId: 'local_early', type: 'local', connected: true, term: null };
    const p2 = { id: 'p_sib', tabId: 'local_sib', type: 'local', connected: true, term: null };
    const tab = {
        id: 't_split_exit', name: 'Split Exit', type: 'local', connected: true,
        splitRoot: { orientation: 'h', ratios: [0.5, 0.5], children: [p1, p2] },
    };
    ctx.TabManager.tabs.push(tab);

    // Mount minimal pane header DOM for p1 so _refreshPaneHeaderState dot update is verified.
    const paneEl = ctx.document.createElement('div');
    paneEl.className = 'split-pane';
    paneEl.setAttribute('data-pane', p1.id);
    const hdr = ctx.document.createElement('div');
    hdr.className = 'pane-header';
    const dot = ctx.document.createElement('span');
    dot.className = 'dot connected';
    hdr.appendChild(dot);
    paneEl.appendChild(hdr);
    ctx.__mainArea.appendChild(paneEl);

    // First pane exits before pane.term is mounted: p1 becomes disconnected, tab stays connected via live sibling p2.
    ctx.__emit('pty-exit', { tabId: 'local_early' });
    assert.equal(p1.connected, false, 'p1.connected cleared even without pane.term');
    assert.equal(p1._sessionFailed, true, 'p1._sessionFailed marked on early exit');
    assert.equal(dot.className, 'dot disconnected', 'pane header dot refreshed on early exit');
    assert.equal(tab.connected, true, 'live sibling p2 keeps split tab connected');

    // Second pane exits before pane.term is mounted: both panes dead -> tab becomes disconnected.
    ctx.__emit('pty-exit', { tabId: 'local_sib' });
    assert.equal(p2.connected, false, 'p2.connected cleared even without pane.term');
    assert.equal(p2._sessionFailed, true);
    assert.equal(tab.connected, false, 'all panes dead -> split tab becomes disconnected');
});

// ── Fix 6: _handleBeforeQuit awaits persistSettings._pending ─────────────────

function buildQuitSettingsFixture(invokeImpl) {
    const main = readSrc('src/renderer/main.js');
    const settings = readSrc('src/renderer/settings.js');
    const save = main.match(/function saveConfig\(\) \{[\s\S]*?\n\}/)?.[0];
    const reveal = main.match(/async function _revealWindowForPrompt\(\) \{[\s\S]*?\n\}/)?.[0];
    const beforeQuit = main.match(/async function _handleBeforeQuit\(\) \{[\s\S]*?\n\}/)?.[0];
    const persist = settings.match(/function persistSettings\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(save && reveal && beforeQuit && persist, 'extracted production quit & persistSettings functions');

    const calls = [];
    const sent = [];
    const toasts = [];
    const confirmations = [];
    const errors = [];
    const ctx = vm.createContext({
        console: { error: (...a) => errors.push(a) },
        TabManager: { _restored: true, tabs: [{ id: 't1', type: 'local', name: 'Shell' }] },
        _settingsConfig: { scrollback: 10000, fontSize: 16 },
        serializeSplitNode: () => { throw new Error('unexpected split'); },
        ipcRenderer: {
            invoke: (cmd, payload) => {
                calls.push({ cmd, payload });
                return invokeImpl(cmd, payload);
            },
            send: (cmd, payload) => sent.push({ cmd, payload }),
        },
        showToast: (msg, isError) => toasts.push({ msg: String(msg), isError: !!isError }),
        showConfirm: (msg, onOk, okText) => confirmations.push({ msg, onOk, okText }),
    });
    vm.runInContext(`${save}\n${reveal}\n${beforeQuit}\n${persist}`, ctx);
    return { ctx, calls, sent, toasts, confirmations, errors };
}

test('Fix 6: _handleBeforeQuit drains in-flight and chained persistSettings._pending before saving tabs and quitting', async () => {
    let releaseFirst;
    const firstAppearance = new Promise(resolve => { releaseFirst = resolve; });
    const f = buildQuitSettingsFixture((cmd, payload) => {
        if (cmd === 'save-appearance' && payload.fontSize === 16) return firstAppearance;
        return Promise.resolve();
    });

    // Queue first settings save, then chain a second one behind it while the first is in flight.
    const p1 = f.ctx.persistSettings();
    f.ctx._settingsConfig = { ...f.ctx._settingsConfig, fontSize: 18, scrollback: 20000 };
    const p2 = f.ctx.persistSettings();

    const quitting = f.ctx._handleBeforeQuit();
    await flushAsync();
    assert.deepEqual(f.calls.map(c => c.cmd), ['save-appearance'],
        'quit waits for in-flight settings writes before calling save-last-tabs');
    assert.deepEqual(f.sent, [], 'quit-ready must not fire while persistSettings._pending is unsettled');

    releaseFirst();
    await Promise.all([p1, p2, quitting]);

    assert.deepEqual(
        f.calls.map(c => c.cmd),
        ['save-appearance', 'save-terminal-settings', 'save-appearance', 'save-terminal-settings', 'save-last-tabs'],
        'all queued settings snapshots finish strictly before save-last-tabs',
    );
    assert.deepEqual(f.sent.map(s => s.cmd), ['quit-ready']);
});

test('Fix 6: _handleBeforeQuit aborts quit and opens discard prompt if persistSettings._pending rejects', async () => {
    let rejectSettings;
    const failingSave = new Promise((_resolve, reject) => { rejectSettings = reject; });
    const f = buildQuitSettingsFixture((cmd) => {
        if (cmd === 'save-appearance') return failingSave;
        return Promise.resolve();
    });

    const pending = f.ctx.persistSettings();
    const expectedReject = assert.rejects(pending, /synthetic settings write failure/);
    const quitting = f.ctx._handleBeforeQuit();
    await flushAsync();

    rejectSettings(new Error('synthetic settings write failure'));
    await Promise.all([expectedReject, quitting]);

    assert.deepEqual(
        f.calls.map(c => c.cmd),
        ['save-appearance', 'cancel-quit', 'reveal-window-for-prompt'],
        'failed pending settings write cancels quit and reveals window without saving tabs',
    );
    assert.deepEqual(f.sent, [], 'failed settings write must not send quit-ready');
    assert.equal(f.ctx._handleBeforeQuit._finalizing, false, '_finalizing cleared after failure');
    assert.equal(f.confirmations.length, 1);
    assert.equal(f.confirmations[0].okText, '放弃未保存状态并退出');
});

test('Fix 6: _handleBeforeQuit handles non-clearing mock persistSettings._pending without looping', async () => {
    const f = buildQuitSettingsFixture(() => Promise.resolve());
    f.ctx.persistSettings = Object.assign(() => {}, { _pending: Promise.resolve() });

    await f.ctx._handleBeforeQuit();
    assert.deepEqual(f.calls.map(c => c.cmd), ['save-last-tabs']);
    assert.deepEqual(f.sent.map(s => s.cmd), ['quit-ready']);
});

// ── Fix 7: CSP free of 'unsafe-eval' & fail-closed platform detection ────────

test('Fix 7: tauri.conf.json CSP omits unsafe-eval and renderer scripts contain zero eval/new Function calls', () => {
    const conf = JSON.parse(readSrc('src-tauri/tauri.conf.json'));
    const csp = conf?.app?.security?.csp || '';
    assert.ok(csp.length > 0, 'CSP configured in tauri.conf.json');
    assert.ok(!csp.includes('unsafe-eval'), 'CSP must not allow unsafe-eval');
    assert.match(csp, /script-src\s+'self'\s+'unsafe-inline'(?:;|$)/, 'script-src retains self + unsafe-inline only');

    const rendererDir = new URL('../src/renderer/', import.meta.url);
    const files = readdirSync(rendererDir).filter(f => f.endsWith('.js'));
    assert.ok(files.length > 0);
    for (const f of files) {
        const src = readSrc(`src/renderer/${f}`);
        assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\b/, `${f} must not use eval() or new Function`);
    }
    const html = readSrc('src/renderer.html');
    assert.doesNotMatch(html, /\beval\s*\(|new\s+Function\b/, 'renderer.html must not use eval() or new Function');
});

test('Fix 7: conpty-caret isWindowsPlatform fails closed when platform signals are missing or unrecognized', () => {
    const src = readSrc('src/renderer/conpty-caret.js');

    const evalWith = (globals) => {
        const ctx = vm.createContext(globals);
        ctx.globalThis = ctx;
        vm.runInContext(src, ctx, { filename: 'conpty-caret.js' });
        return ctx.__conPtyCaretInternals;
    };

    // Completely unknown environment (neither navigator nor process) -> false (fail closed).
    const bare = evalWith({});
    assert.equal(bare.isWindowsPlatform(), false, 'missing navigator & process must fail closed');
    assert.equal(bare.caretRepairAllowed('local'), false);

    // Empty navigator + unknown process.platform -> false.
    const unknown = evalWith({ navigator: { platform: '', userAgent: '' }, process: { platform: 'unknown' } });
    assert.equal(unknown.isWindowsPlatform(), false);
    assert.equal(unknown.caretRepairAllowed('local'), false);

    // Unrecognized browser UA + no process -> false.
    const unrecognizedUa = evalWith({ navigator: { platform: '', userAgent: 'CustomWebView/1.0' } });
    assert.equal(unrecognizedUa.isWindowsPlatform(), false);

    // Explicit Windows via process.platform (e.g. Node on Windows or Windows VM harness) -> true.
    const winProcess = evalWith({ process: { platform: 'win32' } });
    assert.equal(winProcess.isWindowsPlatform(), true);
    assert.equal(winProcess.caretRepairAllowed('local'), true);

    // Explicit Windows via navigator -> true.
    const winNav = evalWith({ navigator: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
    assert.equal(winNav.isWindowsPlatform(), true);
    assert.equal(winNav.caretRepairAllowed('local'), true);
});

test('Fix 7: renderer.html process.platform shim resolves win32/darwin/linux and falls back to unknown', () => {
    const html = readSrc('src/renderer.html');
    const match = html.match(/const _navPlatform = [\s\S]*?window\.process = \{[\s\S]*?platform: _shimPlatform \};/);
    assert.ok(match, 'found inline process.platform shim in renderer.html');
    const snippet = match[0];

    const runShim = (navigator) => {
        const ctx = vm.createContext({ window: {}, navigator });
        vm.runInContext(snippet, ctx);
        return ctx.window.process.platform;
    };

    assert.equal(runShim({ platform: 'Win32', userAgent: '' }), 'win32');
    assert.equal(runShim({ userAgentData: { platform: 'Windows' }, platform: '', userAgent: '' }), 'win32');
    assert.equal(runShim({ platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'win32');
    assert.equal(runShim({ platform: 'MacIntel', userAgent: '' }), 'darwin');
    assert.equal(runShim({ platform: 'Darwin', userAgent: '' }), 'darwin');
    assert.equal(runShim({ platform: 'Linux x86_64', userAgent: '' }), 'linux');
    assert.equal(runShim({ platform: '', userAgent: '' }), 'unknown', 'empty UA/platform must fall back to unknown');
    assert.equal(runShim({ platform: 'FreeBSD', userAgent: 'FreeBSD' }), 'unknown', 'unrecognized OS falls back to unknown');
    assert.equal(runShim({ platform: 'Cygwin', userAgent: '' }), 'unknown', 'Cygwin must not false-match win32');
});
