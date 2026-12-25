// Issue #47: Automatic SFTP directory restoration across SSH disconnect ->
// reconnect. Drives the REAL sftp.js, tabs.js, ipc.js, pane-fields.js and
// ssh-attempts.js together in the shared SFTP VM seam.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSftpVm } from './helpers/sftp-vm.mjs';

const F = (name, isDir = false) => ({ name, isDir, size: isDir ? 0 : 12, mtime: 0 });

function stageToggleBtn(ctx) {
    const btn = ctx.document.createElement('button');
    btn.id = 'sftp-toggle-btn';
    ctx.document.body.appendChild(btn);
    return btn;
}

function makeOpenTerm(ctx) {
    const term = new ctx.Terminal();
    term.open(ctx.document.createElement('div'));
    return term;
}

function setupSshTabs(vm, tabs) {
    vm.ctx.TabManager.tabs.length = 0;
    for (const cfg of tabs) {
        const tab = {
            name: cfg.id,
            type: 'ssh',
            host: '10.0.0.10',
            port: 22,
            user: 'alice',
            sshProfileId: 'prof-a',
            connected: true,
            term: makeOpenTerm(vm.ctx),
            fitAddon: { fit() {} },
            ...cfg,
        };
        vm.ctx.TabManager.tabs.push(tab);
    }
    vm.ctx.TabManager.activeId = vm.ctx.TabManager.tabs[0]?.id || null;
    vm.SFTP._syncToggleBtn();
    return vm.ctx.TabManager.tabs;
}

async function openDockAt(vm, sessionId, path, files = []) {
    const p = vm.SFTP.open(sessionId);
    await vm.drain();
    const call = vm.pending('sftp-open', k => k.args.tabId === sessionId)[0];
    assert.ok(call, `expected sftp-open for ${sessionId}`);
    vm.settle(call, { path, files });
    await vm.drain();
    await p;
}

async function navigateTo(vm, path, files = []) {
    const p = vm.SFTP.navigate(path);
    await vm.drain();
    const call = vm.pending('sftp-readdir', k => k.args.path === path)[0];
    assert.ok(call, `expected sftp-readdir for ${path}`);
    vm.settle(call, { files });
    await vm.drain();
    await p;
}

// Drive the real reconnectTab -> 500ms delay -> ssh-connect -> ssh-connecting ->
// ssh-connected lifecycle for a non-split tab (or _reconnectPane when paneId is given).
async function runRealReconnect(vm, tabId, newBackendId, opts = {}) {
    if (opts.paneId) vm.ctx.TabManager._reconnectPane(tabId, opts.paneId);
    else vm.ctx.TabManager.reconnectTab(tabId);
    await vm.drain();

    // Advance past reconnectTab / _reconnectPane's 500ms pre-attempt timer.
    vm.ctx.__tq.advance(500);
    await vm.drain();

    const connCall = vm.pending('ssh-connect').at(-1);
    assert.ok(connCall, 'reconnect dispatched a real ssh-connect invoke');
    const attemptId = connCall.args.attemptId;
    assert.ok(attemptId, 'ssh-connect carries an attemptId');

    if (opts.rpcFirst) {
        const rpcRes = opts.startDirApplied
            ? { tabId: newBackendId, attemptId, startDirApplied: true }
            : { tabId: newBackendId, attemptId, ...(opts.startDirApplied === false ? { startDirApplied: false } : {}) };
        vm.settle(connCall, rpcRes);
        await vm.drain();
        vm.emit('ssh-connecting', { tabId: newBackendId, attemptId });
        vm.emit('ssh-connected', rpcRes);
        await vm.drain();
    } else {
        const connPayload = opts.startDirApplied !== undefined
            ? { tabId: newBackendId, attemptId, startDirApplied: opts.startDirApplied }
            : { tabId: newBackendId, attemptId };
        vm.emit('ssh-connecting', { tabId: newBackendId, attemptId });
        await vm.drain();
        vm.emit('ssh-connected', connPayload);
        await vm.drain();
        vm.settle(connCall, connPayload);
        await vm.drain();
    }
    return { attemptId, connCall };
}

// ── 1. Open panel reconnect restore ──────────────────────────────────────────

test('reconnect with open SFTP panel restores the remembered pre-disconnect directory', async () => {
    const vm = await loadSftpVm();
    const btn = stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', [F('bashrc')]);
    await navigateTo(vm, '/srv/app/releases', [F('v1.tar.gz')]);
    assert.equal(vm.SFTP._path, '/srv/app/releases');
    assert.ok(vm.SFTP._openTabs.has('tabA'));

    // Mid-session disconnect marks the panel dead without wiping remembered cwd.
    vm.emit('ssh-disconnected', { tabId: 'sess1', reason: 'network reset' });
    await vm.drain();
    assert.equal(tabA.connected, false);
    assert.equal(vm.SFTP._sessionDead, true);
    assert.equal(vm.SFTP._lastPath['sess1'], undefined, 'dead backend id map entry cleared');
    assert.equal(tabA._sftpLastCwd?.path, '/srv/app/releases', 'pre-disconnect directory preserved on wrapper');
    assert.ok(vm.SFTP._openTabs.has('tabA'), 'open state survives disconnect');
    assert.equal(btn.classList.contains('visible'), false, 'toggle hides while offline');

    // Reconnect detaches dead session during handshake, then auto-restores on connect.
    vm.ctx.TabManager.reconnectTab('tabA');
    await vm.drain();
    assert.equal(vm.SFTP.isOpen, false, 'dock hides while reconnecting');
    assert.equal(vm.SFTP._tabId, null, 'dead backend binding detached');
    assert.ok(vm.SFTP._openTabs.has('tabA'), 'open state kept across reconnect');

    vm.ctx.__tq.advance(500);
    await vm.drain();
    const conn = vm.pending('ssh-connect')[0];
    assert.ok(conn, 'ssh-connect dispatched');
    vm.emit('ssh-connecting', { tabId: 'sess2', attemptId: conn.args.attemptId });
    vm.emit('ssh-connected', { tabId: 'sess2', attemptId: conn.args.attemptId });
    await vm.drain();
    vm.settle(conn, { tabId: 'sess2', attemptId: conn.args.attemptId });
    await vm.drain();

    assert.equal(vm.SFTP.isOpen, true, 'dock automatically reopens on reconnect');
    assert.equal(vm.SFTP._tabId, 'sess2', 'dock bound to the new backend session');
    assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0,
        'reconnect restore navigates directly instead of resetting via sftp-open');
    const restoreRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/app/releases')[0];
    assert.ok(restoreRd, 'sftp-readdir issued for the remembered pre-disconnect directory');

    vm.settle(restoreRd, { files: [F('v2.tar.gz')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/app/releases');
    assert.equal(vm.SFTP._listed, true);
    assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('v2.tar.gz')), 'restored listing rendered');
    assert.equal(btn.classList.contains('visible'), true);
    assert.equal(btn.classList.contains('on'), true);
});

test('force-reconnect of a connected tab with open SFTP panel restores the current directory', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/var/log/app', [F('app.log')]);

    // User clicks reconnect while still connected (no prior ssh-disconnected).
    await runRealReconnect(vm, 'tabA', 'sess2');

    assert.equal(vm.SFTP.isOpen, true);
    assert.equal(vm.SFTP._tabId, 'sess2');
    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/log/app')[0];
    assert.ok(rd, 'force-reconnect snapshots and restores the active directory');
    vm.settle(rd, { files: [F('app.log')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/log/app');
});

test('RPC-first ssh-connect settlement restores the open panel cleanly once', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/opt/service', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    await runRealReconnect(vm, 'tabA', 'sess2', { rpcFirst: true });

    const rds = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/opt/service');
    assert.equal(rds.length, 1, 'exactly one restore readdir even when RPC resolves before ssh-connected');
    vm.settle(rds[0], { files: [F('svc.conf')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/opt/service');
    assert.equal(vm.SFTP._listed, true);
});

// ── 2. Closed panel reconnect then reopen ────────────────────────────────────

test('reconnect with closed SFTP panel stays closed, then reopening restores the remembered directory', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/app/deploy', []);
    vm.SFTP.close();
    assert.equal(vm.SFTP.isOpen, false);
    assert.ok(!vm.SFTP._openTabs.has('tabA'));

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Panel was explicitly closed before disconnect: must NOT auto-open.
    assert.equal(vm.SFTP.isOpen, false, 'closed panel stays closed after reconnect');
    assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0);
    assert.equal(vm.of('sftp-readdir').filter(c => c.args.tabId === 'sess2').length, 0);

    // Reopening manually navigates straight to the pre-disconnect directory.
    vm.SFTP.toggleFromBar();
    await vm.drain();
    assert.equal(vm.SFTP.isOpen, true);
    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/app/deploy')[0];
    assert.ok(rd, 'manual reopen after reconnect restores remembered directory');
    assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0);
    vm.settle(rd, { files: [F('deploy.sh')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/app/deploy');
    assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('deploy.sh')));
});

test('closing the dead SFTP panel while disconnected prevents auto-reopen but keeps remembered directory', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/etc/nginx', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    assert.equal(vm.SFTP._sessionDead, true);

    // User closes the dead dock before clicking reconnect.
    vm.SFTP.close();
    assert.ok(!vm.SFTP._openTabs.has('tabA'));

    await runRealReconnect(vm, 'tabA', 'sess2');
    assert.equal(vm.SFTP.isOpen, false, 'explicitly closed dock does not auto-reopen');

    vm.SFTP.toggleFromBar();
    await vm.drain();
    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/etc/nginx')[0];
    assert.ok(rd, 'reopening still restores /etc/nginx');
    vm.settle(rd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/etc/nginx');
});

// ── 3. Interaction with sftp-cwd-changed (directory follow) ──────────────────

test('initial startup $HOME OSC 7 after reconnect does not overwrite restored directory, and subsequent cd follows normally', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/project/api' });
    await vm.drain();
    vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/srv/project/api')[0], { files: [F('main.rs')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/project/api');

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Finish restoring /srv/project/api.
    const restoreRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/project/api')[0];
    assert.ok(restoreRd);
    vm.settle(restoreRd, { files: [F('main.rs')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/project/api');

    // Newly spawned login shell prints its first prompt and emits OSC 7 for $HOME.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    assert.equal(vm.pending('sftp-readdir').length, 0,
        'startup $HOME OSC 7 must not yank SFTP away from the restored directory');
    assert.equal(vm.SFTP._path, '/srv/project/api');

    // User actually cd's afterward: directory follow resumes normally!
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/var/log/nginx' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/log/nginx')[0];
    assert.ok(followRd, 'subsequent cd after reconnect follows normally');
    vm.settle(followRd, { files: [F('access.log')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/log/nginx');

    // Even cd'ing back to $HOME afterward works normally once startup suppression was consumed.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    const homeFollow = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/home/alice')[0];
    assert.ok(homeFollow, 'subsequent explicit cd to $HOME also follows');
    vm.settle(homeFollow, { files: [F('bashrc')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/home/alice');
});

test('startup $HOME OSC 7 racing while reconnect restore readdir is still in flight does not supersede restore', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/slow-restore', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    const restoreRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/slow-restore')[0];
    assert.ok(restoreRd, 'restore readdir in flight');

    // Startup OSC 7 arrives BEFORE restore readdir completes.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    assert.equal(vm.of('sftp-readdir').filter(c => c.args.tabId === 'sess2' && c.args.path === '/home/alice').length, 0,
        'in-flight restore is not superseded by startup $HOME');

    // Original restore still owns the sequence and renders.
    vm.settle(restoreRd, { files: [F('ok.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/slow-restore');
    assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('ok.txt')));

    // Subsequent real cd follows immediately.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/tmp/after' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/tmp/after')[0];
    assert.ok(followRd);
    vm.settle(followRd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/tmp/after');
});

test('closed panel during reconnect ignores startup $HOME OSC 7, then tracks real cd before reopen', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/pre-drop', []);
    vm.SFTP.close();

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Startup $HOME arrives while closed -> consumed, remembered path preserved.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    assert.equal(vm.SFTP._lastPath['sess2'], '/srv/pre-drop');

    // Reopen without any cd -> lands on /srv/pre-drop.
    vm.SFTP.toggleFromBar();
    await vm.drain();
    const rd1 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/pre-drop')[0];
    assert.ok(rd1);
    vm.settle(rd1, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/pre-drop');

    // Second scenario: closed panel + reconnect + startup $HOME + user cd before reopen.
    vm.SFTP.close();
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess3');

    vm.emit('sftp-cwd-changed', { tabId: 'sess3', cwd: '/home/alice' }); // startup $HOME ignored
    vm.emit('sftp-cwd-changed', { tabId: 'sess3', cwd: '/opt/user-cd' }); // explicit user cd tracked
    await vm.drain();
    assert.equal(vm.of('sftp-readdir').filter(c => c.args.tabId === 'sess3').length, 0,
        'closed panel never dispatches readdir before open');

    vm.SFTP.toggleFromBar();
    await vm.drain();
    const rd2 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/opt/user-cd')[0];
    assert.ok(rd2, 'reopening after an explicit cd goes to the new shell cwd');
    vm.settle(rd2, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/opt/user-cd');
});

test('cwd tracked via followCwd before SFTP was ever opened still restores after reconnect', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    // User never opens SFTP, just cd's in terminal with followCwd enabled.
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/home/alice' });
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/never-opened' });
    await vm.drain();
    assert.equal(vm.of('sftp-readdir').length, 0);

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Startup $HOME ignored while closed; user now opens SFTP for the first time.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    vm.SFTP.toggleFromBar();
    await vm.drain();

    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/never-opened')[0];
    assert.ok(rd, 'remembered followCwd directory restores on first SFTP open after reconnect');
    vm.settle(rd, { files: [F('tracked.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/never-opened');
});

// ── 4. Graceful fallback when remembered directory is gone / fails ───────────

test('nonexistent remembered directory after reconnect falls back cleanly to default directory via sftp-open', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/tmp/ephemeral-dir', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Reconnect tries /tmp/ephemeral-dir first, and server reports it no longer exists.
    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/tmp/ephemeral-dir')[0];
    assert.ok(rd, 'reconnect attempts remembered directory first');
    const errToastsBefore = vm.toasts.filter(t => t.isErr).length;
    vm.settle(rd, { error: 'No such file or directory' });
    await vm.drain();

    // Immediately falls back to sftp-open (default home) with no error loop.
    const fallbackOpen = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
    assert.ok(fallbackOpen, 'failed reconnect restore falls back to sftp-open');
    assert.equal(vm.toasts.filter(t => t.isErr).length, errToastsBefore,
        'graceful fallback does not spam an error toast when sftp-open recovers');
    assert.equal(vm.SFTP._reconnectRestore['sess2'], undefined, 'reconnect restore slot cleared before fallback');

    vm.settle(fallbackOpen, { path: '/home/alice', files: [F('home.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/home/alice');
    assert.equal(vm.SFTP._listed, true);
    assert.equal(tabA._sftpLastCwd?.path, '/home/alice', 'wrapper memory updated to the fallback directory');
    assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('home.txt')), 'fallback listing rendered');

    // Subsequent refresh lists /home/alice and never loops back to /tmp/ephemeral-dir.
    const ref = vm.SFTP.refresh();
    await vm.drain();
    const refRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2')[0];
    assert.ok(refRd && refRd.args.path === '/home/alice', 'refresh stays on fallback home directory');
    vm.settle(refRd, { files: [F('home.txt')] });
    await vm.drain();
    await ref;

    // Follow-cwd keeps working after fallback.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/var/tmp' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/tmp')[0];
    assert.ok(followRd, 'follow-cwd works normally after fallback');
    vm.settle(followRd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/tmp');
});

test('structured path error fallback does not loop if fallback sftp-open also fails', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/gone', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Real Rust SftpOpOutcome::Failed resolves as { error }.
    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/gone')[0];
    assert.ok(rd);
    vm.settle(rd, { error: 'No such file or directory' });
    await vm.drain();

    const fallbackOpen = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
    assert.ok(fallbackOpen, 'structured path error falls back once to sftp-open');
    vm.fail(fallbackOpen, 'SFTP subsystem disabled');
    await vm.drain();

    assert.equal(vm.pending('sftp-open').length, 0, 'no retry loop after fallback fails');
    assert.equal(vm.pending('sftp-readdir').length, 0, 'no readdir loop after fallback fails');
    assert.ok(vm.els.body.innerHTML.includes('加载失败'), 'honest failure rendered');

    // Manual refresh retries sftp-open directly, never /srv/gone again.
    const ref = vm.SFTP.refresh();
    await vm.drain();
    const retryOpen = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
    assert.ok(retryOpen, 'refresh retries sftp-open directly');
    assert.equal(vm.pending('sftp-readdir').length, 0);
    vm.settle(retryOpen, { path: '/home/alice', files: [F('ok.txt')] });
    await vm.drain();
    await ref;
    assert.equal(vm.SFTP._path, '/home/alice');
});

test('NoChannel rejection preserves remembered cwd and pin without hammering sftp-open, and refresh recovers directly', async () => {
    for (const pinned of [false, true]) {
        const vm = await loadSftpVm();
        stageToggleBtn(vm.ctx);
        const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

        await openDockAt(vm, 'sess1', '/home/alice', []);
        await navigateTo(vm, '/srv/app', []);
        if (pinned) vm.SFTP.togglePin();
        vm.emit('ssh-disconnected', { tabId: 'sess1' });
        await vm.drain();
        await runRealReconnect(vm, 'tabA', 'sess2');

        // Real Rust SftpOpOutcome::NoChannel rejects the invoke (e.g. #39 SFTP disabled).
        const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/app')[0];
        assert.ok(rd, `pinned=${pinned}: reconnect tries remembered directory`);
        vm.fail(rd, 'SFTP subsystem not enabled on the fixture server');
        await vm.drain();

        assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0,
            `pinned=${pinned}: NoChannel rejection must not hammer a redundant sftp-open`);
        assert.equal(vm.SFTP._listed, false, 'unlisted failure state preserved');
        assert.ok(vm.els.body.innerHTML.includes('加载失败'), 'honest failure shown');
        assert.equal(tabA._sftpLastCwd?.path, '/srv/app', 'wrapper remembered cwd preserved on NoChannel');
        assert.equal(vm.SFTP._lastPath['sess2'], '/srv/app', 'session remembered cwd preserved on NoChannel');
        assert.equal(vm.SFTP._reconnectRestore['sess2'], '/srv/app', 'reconnect restore target preserved');
        assert.equal(vm.SFTP._isPinned('sess2'), pinned, 'pin state preserved on NoChannel');

        // Once SFTP is enabled on the host, refresh() recovers directly to /srv/app.
        const ref = vm.SFTP.refresh();
        await vm.drain();
        const retryRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/app')[0];
        assert.ok(retryRd, `pinned=${pinned}: refresh retries remembered directory directly`);
        assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0);
        vm.settle(retryRd, { files: [F('recovered.txt')] });
        await vm.drain();
        await ref;
        assert.equal(vm.SFTP._path, '/srv/app');
        assert.equal(vm.SFTP._listed, true);
        assert.equal(vm.SFTP._isPinned('sess2'), pinned);
    }
});

test('reverse-ordered mid-restore drop (NoChannel rejection before ssh-disconnected) preserves remembered cwd and pin', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/important', []);
    vm.SFTP.togglePin();
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    await runRealReconnect(vm, 'tabA', 'sess2');
    const rd2 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/important')[0];
    assert.ok(rd2);

    // Rejection arrives BEFORE ssh-disconnected (reverse race order).
    vm.fail(rd2, 'SFTP not available (session closed)');
    await vm.drain();
    assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0,
        'no redundant sftp-open on session-closed rejection');
    assert.equal(tabA._sftpLastCwd?.path, '/srv/important');
    assert.equal(tabA._sftpLastCwd?.pinned, true);

    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    assert.equal(tabA._sftpLastCwd?.path, '/srv/important', 'remembered cwd survives reverse-ordered drop');
    assert.equal(tabA._sftpLastCwd?.pinned, true, 'pin state survives reverse-ordered drop');

    // Third generation still restores /srv/important with pin intact.
    await runRealReconnect(vm, 'tabA', 'sess3');
    const rd3 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/srv/important')[0];
    assert.ok(rd3);
    vm.settle(rd3, { files: [F('kept.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/important');
    assert.equal(vm.SFTP._isPinned('sess3'), true);
});

// ── 5. Placeholder '/' and empty values never overwrite remembered cwd ───────

test('disconnect during initial unsettled open never records the placeholder "/" as remembered cwd', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    // Start initial open and leave it unsettled (SFTP._path is the '/' placeholder, _listed is false).
    const openP = vm.SFTP.open('sess1');
    await vm.drain();
    assert.equal(vm.SFTP._path, '/');
    assert.equal(vm.SFTP._listed, false);

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    assert.equal(tabA._sftpLastCwd, undefined, 'uninitialized "/" placeholder must not be remembered');

    await runRealReconnect(vm, 'tabA', 'sess2');
    // Settle the orphaned sess1 open late to prove it cannot pollute sess2.
    vm.settle(vm.pending('sftp-open', c => c.args.tabId === 'sess1')[0], { path: '/stale', files: [] });
    await vm.drain();
    await openP;

    const freshOpen = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
    assert.ok(freshOpen, 'reconnect without any prior committed listing calls fresh sftp-open');
    assert.equal(vm.of('sftp-readdir').filter(c => c.args.tabId === 'sess2').length, 0);
    vm.settle(freshOpen, { path: '/home/alice', files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/home/alice');
});

test('double disconnect mid-restore preserves the original remembered directory instead of "/"', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/important', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    // First reconnect starts restoring /srv/important (_path temporarily '/' and _listed false).
    await runRealReconnect(vm, 'tabA', 'sess2');
    const rd2 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/important')[0];
    assert.ok(rd2);
    assert.equal(vm.SFTP._path, '/');
    assert.equal(vm.SFTP._listed, false);

    // Session 2 drops BEFORE the restore listing lands!
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    assert.equal(tabA._sftpLastCwd?.path, '/srv/important',
        'mid-restore disconnect keeps /srv/important rather than overwriting with "/"');

    // Second reconnect still restores /srv/important.
    await runRealReconnect(vm, 'tabA', 'sess3');
    vm.fail(rd2, 'session ended');
    await vm.drain();
    const rd3 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/srv/important')[0];
    assert.ok(rd3, 'third generation still restores /srv/important');
    vm.settle(rd3, { files: [F('kept.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/important');
});

test('invalid/empty sftp-cwd-changed payloads are ignored, while a genuinely committed "/" is preserved', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/real', []);

    // Malformed / empty cwd reports must never corrupt remembered cwd.
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '' });
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: null });
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: 'relative/path' });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/real');
    assert.equal(vm.SFTP._lastPath['sess1'], '/srv/real');

    // A genuine user navigation to "/" IS committed and restores across reconnect.
    await navigateTo(vm, '/', [F('etc', true)]);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/')[0];
    assert.ok(rd, 'genuinely navigated "/" is restored on reconnect');
    vm.settle(rd, { files: [F('etc', true)] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/');
});

// ── 6. Isolation: tabs, closeTab, host/profile changes, splits, retry, pin ──

test('switching tabs, background reconnect, and closing tabs do not cross-contaminate remembered cwd', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    // Two separate tabs connected to the SAME host must stay isolated.
    const [tabA, tabB] = setupSshTabs(vm, [
        { id: 'tabA', tabId: 'sessA1', name: 'Prod #1', host: '10.0.0.10', user: 'alice', sshProfileId: 'prof-a' },
        { id: 'tabB', tabId: 'sessB1', name: 'Prod #2', host: '10.0.0.10', user: 'alice', sshProfileId: 'prof-a' },
    ]);

    await openDockAt(vm, 'sessA1', '/home/alice', []);
    await navigateTo(vm, '/srv/tab-a', []);

    vm.ctx.TabManager.switchTo('tabB');
    await vm.drain();
    await openDockAt(vm, 'sessB1', '/home/alice', []);
    await navigateTo(vm, '/srv/tab-b', []);

    // Background tab A disconnects and reconnects while tab B is active.
    vm.emit('ssh-disconnected', { tabId: 'sessA1' });
    await vm.drain();
    assert.equal(vm.SFTP._tabId, 'sessB1', 'active tab B dock unaffected by background tab A disconnect');
    assert.equal(vm.SFTP._path, '/srv/tab-b');

    await runRealReconnect(vm, 'tabA', 'sessA2');
    assert.equal(vm.SFTP._tabId, 'sessB1', 'active tab B dock unaffected by background tab A reconnect');
    assert.equal(vm.SFTP._path, '/srv/tab-b');

    // Background tab A's login shell emits startup $HOME -> ignored without touching tab B.
    vm.emit('sftp-cwd-changed', { tabId: 'sessA2', cwd: '/home/alice' });
    await vm.drain();
    assert.equal(vm.SFTP._tabId, 'sessB1');
    assert.equal(vm.SFTP._path, '/srv/tab-b');

    // Switch back to tab A -> restores tab A's own /srv/tab-a.
    vm.ctx.TabManager.switchTo('tabA');
    await vm.drain();
    const rdA = vm.pending('sftp-readdir', c => c.args.tabId === 'sessA2' && c.args.path === '/srv/tab-a')[0];
    assert.ok(rdA, 'switching back to reconnected tab A restores /srv/tab-a');
    vm.settle(rdA, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/tab-a');

    // Closing tab A clears tab A's memory without harming tab B.
    vm.ctx.TabManager.closeTab('tabA');
    await vm.drain();
    assert.equal(tabA._sftpLastCwd, undefined, 'closed tab clears its remembered directory');
    assert.equal(vm.SFTP._lastPath['sessA2'], undefined);
    assert.equal(tabB._sftpLastCwd?.path, '/srv/tab-b', 'surviving tab B keeps its remembered directory');
});

test('changing SSH host/profile on a wrapper discards stale remembered directory instead of leaking', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [
        { id: 'tabA', tabId: 'sess1', name: 'Host A', host: 'host-a.example', user: 'alice', sshProfileId: 'prof-a' },
    ]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/host-a-only', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    // Wrapper target switched to a different SSH host/profile before reconnect.
    tabA.host = 'host-b.example';
    tabA.sshProfileId = 'prof-b';

    await runRealReconnect(vm, 'tabA', 'sess2');
    assert.equal(vm.of('sftp-readdir').filter(c => c.args.tabId === 'sess2' && c.args.path === '/srv/host-a-only').length, 0,
        'stale directory from host-a must never be requested on host-b');
    const freshOpen = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
    assert.ok(freshOpen, 'new host/profile opens cleanly via sftp-open');
    vm.settle(freshOpen, { path: '/home/bob', files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/home/bob');
});

test('split panes keep independent remembered directories across _reconnectPane and pane collapse', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const p1 = {
        id: 'p_1', type: 'ssh', tabId: 'sessP1', focused: true, connected: true,
        name: 'Pane 1', _sshHost: 'host-1', _sshPort: 22, _sshUser: 'u1', _sshProfileId: 'p1',
        term: new vm.ctx.Terminal(), fitAddon: { fit() {} },
    };
    const p2 = {
        id: 'p_2', type: 'ssh', tabId: 'sessP2', focused: false, connected: true,
        name: 'Pane 2', _sshHost: 'host-2', _sshPort: 22, _sshUser: 'u2', _sshProfileId: 'p2',
        term: new vm.ctx.Terminal(), fitAddon: { fit() {} },
    };
    const [tab] = setupSshTabs(vm, [{
        id: 'tabSplit', tabId: null, name: 'Split', type: 'ssh', connected: true,
        splitRoot: { orientation: 'h', children: [p1, p2], ratios: [0.5, 0.5] },
    }]);

    // Browse separate directories on pane 1 and pane 2.
    await openDockAt(vm, 'sessP1', '/home/u1', []);
    await navigateTo(vm, '/srv/pane-one', []);
    p1.focused = false; p2.focused = true;
    vm.SFTP.updateTarget();
    await vm.drain();
    vm.settle(vm.pending('sftp-open', c => c.args.tabId === 'sessP2')[0], { path: '/home/u2', files: [] });
    await vm.drain();
    await navigateTo(vm, '/srv/pane-two', []);

    // Disconnect and reconnect pane 2 while focused: restores /srv/pane-two.
    vm.emit('ssh-disconnected', { tabId: 'sessP2' });
    await vm.drain();
    await runRealReconnect(vm, 'tabSplit', 'sessP2_new', { paneId: 'p_2' });

    const rd2 = vm.pending('sftp-readdir', c => c.args.tabId === 'sessP2_new' && c.args.path === '/srv/pane-two')[0];
    assert.ok(rd2, 'focused split pane restores its own pre-disconnect directory');
    vm.settle(rd2, { files: [F('p2.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/pane-two');

    // Focus pane 1: still has /srv/pane-one untouched.
    p2.focused = false; p1.focused = true;
    vm.SFTP.updateTarget();
    await vm.drain();
    const rd1 = vm.pending('sftp-readdir', c => c.args.tabId === 'sessP1' && c.args.path === '/srv/pane-one')[0];
    assert.ok(rd1, 'sibling pane directory memory untouched');
    vm.settle(rd1, { files: [F('p1.txt')] });
    await vm.drain();

    // Close pane 1 so split collapses around pane 2 -> pane 2's _sftpLastCwd migrates onto tab!
    vm.ctx.TabManager._closePane('tabSplit', 'p_1');
    vm.ctx.__tq.advance(250);
    await vm.drain();
    assert.equal(tab.splitRoot, null, 'split collapsed back to single tab');
    assert.equal(tab._sftpLastCwd?.path, '/srv/pane-two', 'surviving pane remembered cwd adopted onto tab');
});

test('remembered directory survives transient ssh-error handshake retries before succeeding', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/retry-keep', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    // First reconnect attempt fails handshake transiently -> auto-retry schedules backoff.
    vm.ctx.TabManager.reconnectTab('tabA');
    vm.ctx.__tq.advance(500);
    await vm.drain();
    const firstConn = vm.pending('ssh-connect')[0];
    assert.ok(firstConn);
    vm.emit('ssh-connecting', { tabId: 'sess2_fail', attemptId: firstConn.args.attemptId });
    await vm.drain();
    vm.emit('ssh-error', { tabId: 'sess2_fail', attemptId: firstConn.args.attemptId, error: 'connection reset by peer' });
    vm.fail(firstConn, 'connection reset by peer');
    await vm.drain();

    // Advance 2000ms for the first automatic backoff retry.
    vm.ctx.__tq.advance(2000);
    await vm.drain();
    const retryConn = vm.pending('ssh-connect')[0];
    assert.ok(retryConn, 'automatic retry dispatched a second ssh-connect');
    vm.emit('ssh-connecting', { tabId: 'sess3_ok', attemptId: retryConn.args.attemptId });
    vm.emit('ssh-connected', { tabId: 'sess3_ok', attemptId: retryConn.args.attemptId });
    await vm.drain();
    vm.settle(retryConn, { tabId: 'sess3_ok', attemptId: retryConn.args.attemptId });
    await vm.drain();

    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3_ok' && c.args.path === '/srv/retry-keep')[0];
    assert.ok(rd, 'remembered directory survives transient handshake retries');
    vm.settle(rd, { files: [F('recovered.txt')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/retry-keep');
});

test('pinned directory restores pin state on reconnect, and unpins cleanly if deleted remotely', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/var/log', []);
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess1'), true);

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    // Directory still exists -> restores /var/log and stays pinned (ignores follow-cwd).
    const rd1 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/log')[0];
    assert.ok(rd1);
    vm.settle(rd1, { files: [F('syslog')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/log');
    assert.equal(vm.SFTP._isPinned('sess2'), true, 'pin state preserved across reconnect');
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/tmp' });
    await vm.drain();
    assert.equal(vm.pending('sftp-readdir').length, 0, 'pinned restored session does not follow cwd');

    // Disconnect again, and now /var/log was deleted on the server -> unpins and falls back cleanly.
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess3');
    const rd2 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/var/log')[0];
    assert.ok(rd2);
    vm.settle(rd2, { error: 'No such file or directory' });
    await vm.drain();

    const fallback = vm.pending('sftp-open', c => c.args.tabId === 'sess3')[0];
    assert.ok(fallback, 'missing pinned directory on reconnect falls back to sftp-open');
    assert.equal(vm.SFTP._isPinned('sess3'), false, 'pin cleared on fallback');
    vm.settle(fallback, { path: '/home/alice', files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/home/alice');
});

test('first split migrates remembered cwd to the existing pane only, cloneTab starts fresh, and local adoption clears it', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/original', []);
    assert.equal(tabA._sftpLastCwd?.path, '/srv/original');

    // Cloning creates an independent tab with no inherited reconnect cwd.
    const clonedId = vm.ctx.TabManager.cloneTab('tabA');
    const clonedTab = vm.ctx.TabManager.tabs.find(t => t.id === clonedId);
    assert.ok(clonedTab);
    assert.equal(clonedTab._sftpLastCwd, undefined, 'cloned tab must not inherit source remembered cwd');

    // First split moves _sftpLastCwd onto the existing pane, leaving the new sibling clean.
    vm.ctx.TabManager.switchTo('tabA');
    vm.ctx.TabManager.addPaneRelativeTo(tabA, 'r');
    const panes = vm.ctx.getAllPanes(tabA);
    const existingPane = panes.find(p => p.tabId === 'sess1');
    const newPane = panes.find(p => p.tabId !== 'sess1');
    assert.ok(existingPane && newPane);
    assert.equal(existingPane._sftpLastCwd?.path, '/srv/original', 'existing pane inherits its session cwd');
    assert.equal(newPane._sftpLastCwd, undefined, 'new split pane starts with no stale cwd');
    assert.equal(tabA._sftpLastCwd, undefined, 'container tab cleared after promoting session to pane');

    // Adopting a local pane onto a tab clears any SSH _sftpLastCwd.
    const tmpTab = { id: 't_tmp', type: 'ssh', host: 'h', _sftpLastCwd: { path: '/srv/old', endpoint: 'x', sessionId: 's1', pinned: false } };
    vm.ctx.adoptPaneFieldsIntoTab(tmpTab, { type: 'local', _command: 'powershell.exe', _args: [] });
    assert.equal(tmpTab._sftpLastCwd, undefined, 'local pane adoption clears SSH remembered cwd');
});

test('late sftp-cwd-changed from a disconnected session never overwrites remembered cwd', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/good', []);
    vm.SFTP.close();

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    // Stale event arriving after disconnect must be ignored.
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/stale/after-drop' });
    await vm.drain();
    assert.equal(tabA._sftpLastCwd?.path, '/srv/good', 'late cwd event on dead session ignored');

    await runRealReconnect(vm, 'tabA', 'sess2');
    vm.SFTP.toggleFromBar();
    await vm.drain();
    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/good')[0];
    assert.ok(rd, 'reconnect restores /srv/good instead of stale post-disconnect path');
    vm.settle(rd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/good');
});

// ── 7. Bounded initial-cwd suppression (shells without startup OSC 7) ────────

test('shell without startup OSC 7: submitting a command via terminal input disarms suppression so first cd follows', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/project', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    const rd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/project')[0];
    assert.ok(rd);
    vm.settle(rd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), true, 'suppression armed before user input');

    // Non-submit typing does not disarm before Enter, while submitting `cd /tmp\r` disarms immediately.
    vm.ctx._sendPaneInput(tabA, tabA, 'cd /tmp');
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), true, 'partial keystrokes without Enter keep startup guard');
    vm.ctx._sendPaneInput(tabA, tabA, '\r');
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), false, 'command submission disarms startup guard');

    // First (and only) OSC 7 from a shell with chpwd-only hook follows immediately!
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/tmp' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/tmp')[0];
    assert.ok(followRd, 'first genuine cd after Enter is never swallowed');
    vm.settle(followRd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/tmp');
});

test('manual user navigation in SFTP disarms startup OSC 7 suppression', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/project', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');
    vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/srv/project')[0], { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), true);

    await navigateTo(vm, '/srv/project/sub', []);
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), false, 'manual navigation disarms startup guard');

    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/var/tmp' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/tmp')[0];
    assert.ok(followRd, 'first cd after manual navigation follows immediately');
    vm.settle(followRd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/tmp');
});

test('delayed startup $HOME OSC 7 arriving before any user input is still suppressed', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/slow-bashrc', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');
    vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/srv/slow-bashrc')[0], { files: [] });
    await vm.drain();

    // Simulate slow .bashrc finishing seconds later with no user input yet.
    vm.ctx.__tq.advance(5000);
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    assert.equal(vm.pending('sftp-readdir').length, 0, 'delayed startup $HOME still suppressed before user input');
    assert.equal(vm.SFTP._path, '/srv/slow-bashrc');
});

test('sftp-cwd-follow-unavailable before ssh-connected prevents arming startup suppression', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/degraded', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    vm.ctx.TabManager.reconnectTab('tabA');
    vm.ctx.__tq.advance(500);
    await vm.drain();
    const conn = vm.pending('ssh-connect')[0];
    const attemptId = conn.args.attemptId;
    vm.emit('ssh-connecting', { tabId: 'sess2', attemptId });
    // Real Rust emits sftp-cwd-follow-unavailable BEFORE ssh-connected.
    vm.emit('sftp-cwd-follow-unavailable', { tabId: 'sess2', reason: 'wrapper unsupported' });
    vm.emit('ssh-connected', { tabId: 'sess2', attemptId });
    await vm.drain();
    vm.settle(conn, { tabId: 'sess2', attemptId });
    await vm.drain();

    vm.settle(vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/degraded')[0], { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), false,
        'unavailable followCwd wrapper must never arm startup suppression');

    // If user's own rc later emits OSC 7 on `cd`, the very first one is followed.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/opt/custom-rc' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/opt/custom-rc')[0];
    assert.ok(followRd, 'first cd on degraded session is never swallowed');
    vm.settle(followRd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/opt/custom-rc');
});

test('pinned reconnect does not arm _suppressInitialCwd so unpinning follows the very first cd', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/var/log', []);
    vm.SFTP.togglePin();
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabA', 'sess2');

    vm.settle(vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/log')[0], { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._isPinned('sess2'), true);
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), false, 'pinned session does not arm startup suppression');

    // User unpins and runs `cd /tmp` (even without any prior startup OSC 7): follows immediately.
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess2'), false);
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/tmp' });
    await vm.drain();
    const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/tmp')[0];
    assert.ok(followRd, 'first cd after unpinning a restored pinned session follows immediately');
    vm.settle(followRd, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/tmp');
});

// ── 8. togglePin() guards against uninitialized '/' and dead panels ──────────

test('togglePin refuses mid-open uninitialized "/" placeholder and dead panels, and pins committed path mid-restore', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);
    const pinBtn = vm.ctx.document.getElementById('sftp-pin-btn');

    // Case A: Mid initial open (_listed=false, _path='/', no _lastPath) -> refused!
    const openP = vm.SFTP.open('sess1');
    await vm.drain();
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess1'), false, 'pin refused before any committed listing');
    assert.equal(vm.SFTP._pinnedPath['sess1'], undefined);
    assert.equal(pinBtn.classList.contains('pinned'), false);
    assert.equal(tabA._sftpLastCwd, undefined, 'uninitialized "/" never persisted via togglePin');

    // Case B: Dead pre-listing panel -> refused!
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    assert.equal(vm.SFTP._sessionDead, true);
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess1'), false, 'pin refused on dead pre-listing panel');
    assert.equal(tabA._sftpLastCwd, undefined);
    vm.fail(vm.pending('sftp-open', c => c.args.tabId === 'sess1')[0], 'closed');
    await vm.drain();
    await openP;

    // Now establish a real listing at /srv/real, disconnect, and reconnect.
    await runRealReconnect(vm, 'tabA', 'sess2');
    vm.settle(vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0], { path: '/home/alice', files: [] });
    await vm.drain();
    await navigateTo(vm, '/srv/real', []);
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    // Dead post-listing panel also refuses togglePin.
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess2'), false, 'pin refused on dead post-listing panel');

    // Case C: Mid reconnect restore (_listed=false, _path='/', _lastPath['/srv/real']) -> pins '/srv/real', never '/'.
    await runRealReconnect(vm, 'tabA', 'sess3');
    const rd3 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/srv/real')[0];
    assert.ok(rd3);
    assert.equal(vm.SFTP._listed, false);
    assert.equal(vm.SFTP._path, '/');

    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess3'), true, 'pin mid-restore succeeds against committed _lastPath');
    assert.equal(vm.SFTP._pinnedPath['sess3'], '/srv/real', 'mid-restore pin records /srv/real, never "/"');
    assert.equal(tabA._sftpLastCwd?.path, '/srv/real');
    assert.equal(tabA._sftpLastCwd?.pinned, true);
    vm.settle(rd3, { files: [] });
    await vm.drain();
});

// ── 9. ADR-0004 pane endpoint isolation across cross-tab drag & extract ──────

test('ad-hoc SSH pane keeps its own endpoint across drag-in to a profile-backed tab and extract back to a tab', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [adhocTab, profTab] = setupSshTabs(vm, [
        { id: 'tabAdhoc', tabId: 'sessAdhoc1', name: 'Adhoc', host: 'adhoc.example', port: undefined, user: 'ops', sshProfileId: undefined },
        { id: 'tabProf', tabId: 'sessProf1', name: 'Profile', host: 'prod.example', port: 2222, user: 'alice', sshProfileId: 'prof-prod' },
    ]);

    await openDockAt(vm, 'sessAdhoc1', '/home/ops', []);
    await navigateTo(vm, '/srv/adhoc-work', []);
    assert.equal(adhocTab._sftpLastCwd?.endpoint, '|ops@adhoc.example:22');

    // Drag ad-hoc tab into the profile-backed container tab (different port & sshProfileId).
    vm.ctx.TabManager._moveTerminalToTab('tabAdhoc', 'tabProf', 'r', null);
    await vm.drain();
    const movedPane = vm.ctx.getAllPanes(profTab).find(p => p.tabId === 'sessAdhoc1');
    assert.ok(movedPane, 'ad-hoc pane moved into profile-backed tab');
    assert.equal(movedPane._sshPort, undefined);
    assert.equal(movedPane._sshProfileId, undefined);
    assert.equal(vm.SFTP._sessionEndpoint(profTab, movedPane), '|ops@adhoc.example:22',
        'pane endpoint must not inherit container tab port or sshProfileId');

    // Reconnect the moved ad-hoc pane -> endpoint matches and restores /srv/adhoc-work!
    vm.SFTP._openTabs.add('tabProf');
    vm.emit('ssh-disconnected', { tabId: 'sessAdhoc1' });
    await vm.drain();
    await runRealReconnect(vm, 'tabProf', 'sessAdhoc2', { paneId: movedPane.id });
    const rdInSplit = vm.pending('sftp-readdir', c => c.args.tabId === 'sessAdhoc2' && c.args.path === '/srv/adhoc-work')[0];
    assert.ok(rdInSplit, 'moved ad-hoc pane restores /srv/adhoc-work inside profile-backed container');
    vm.settle(rdInSplit, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/adhoc-work');

    // Extract the ad-hoc pane back into its own standalone tab, disconnect, and reconnect -> still restores!
    vm.ctx.TabManager._extractPaneToTab('tabProf', movedPane.id);
    await vm.drain();
    const extracted = vm.ctx.TabManager.tabs.find(t => t.tabId === 'sessAdhoc2');
    assert.ok(extracted, 'pane extracted to standalone tab');
    vm.SFTP._openTabs.add(extracted.id);
    vm.emit('ssh-disconnected', { tabId: 'sessAdhoc2' });
    await vm.drain();
    await runRealReconnect(vm, extracted.id, 'sessAdhoc3');
    const rdExtracted = vm.pending('sftp-readdir', c => c.args.tabId === 'sessAdhoc3' && c.args.path === '/srv/adhoc-work')[0];
    assert.ok(rdExtracted, 'extracted ad-hoc tab still restores /srv/adhoc-work');
    vm.settle(rdExtracted, { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/adhoc-work');
});

// ── 10. Late duplicate RPC settlement preserves dead-session dock ────────────

test('late duplicate RPC ok after ssh-connected and ssh-disconnected stays a true no-op on the dead dock', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/srv/app', []);
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();

    // Start reconnect; emit ssh-connected FIRST, leaving the ssh-connect RPC pending.
    vm.ctx.TabManager.reconnectTab('tabA');
    vm.ctx.__tq.advance(500);
    await vm.drain();
    const conn = vm.pending('ssh-connect')[0];
    const attemptId = conn.args.attemptId;
    vm.emit('ssh-connecting', { tabId: 'sess2', attemptId });
    vm.emit('ssh-connected', { tabId: 'sess2', attemptId });
    await vm.drain();
    vm.settle(vm.pending('sftp-readdir', c => c.args.tabId === 'sess2')[0], { files: [] });
    await vm.drain();
    assert.equal(vm.SFTP.isOpen, true);

    // Session 2 immediately disconnects BEFORE the duplicate ssh-connect RPC resolves.
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    assert.equal(tabA.connected, false);
    assert.equal(vm.SFTP._sessionDead, true);
    assert.equal(vm.SFTP.isOpen, true, 'dead-session dock remains visible showing disconnect message');

    // Now the late duplicate RPC resolves ok: must be a true no-op (must NOT hide the dead dock).
    vm.settle(conn, { tabId: 'sess2', attemptId });
    await vm.drain();
    assert.equal(tabA.connected, false, 'duplicate RPC does not regress disconnected state');
    assert.equal(vm.SFTP._sessionDead, true, 'dead state preserved');
    assert.equal(vm.SFTP.isOpen, true, 'late duplicate RPC must not suspend/hide the dead-session dock');
});

// ── 11. Terminal CWD tracking (_termLastCwd) & reconnect startDir ────────────

test('terminal CWD is tracked independently of SFTP open/pin/breadcrumb-edit state and never overwritten by SFTP navigate', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);

    // 1. SFTP never opened: live sftp-cwd-changed still records _termLastCwd.
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/never-opened' });
    await vm.drain();
    assert.equal(tabA._termLastCwd?.path, '/srv/never-opened');
    assert.equal(tabA._termLastCwd?.endpoint, 'prof-a|alice@10.0.0.10:22');
    assert.equal(tabA._termLastCwd?.sessionId, 'sess1');

    // 2. Open SFTP (resumes directly at /srv/never-opened via sftp-readdir), then navigate manually:
    // manual navigation updates _sftpLastCwd only, never _termLastCwd.
    const openP = vm.SFTP.open('sess1');
    await vm.drain();
    const initialRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess1' && c.args.path === '/srv/never-opened')[0];
    assert.ok(initialRd, 'first SFTP open resumes tracked shell cwd');
    vm.settle(initialRd, { files: [] });
    await vm.drain();
    await openP;
    await navigateTo(vm, '/etc/nginx', []);
    assert.equal(tabA._sftpLastCwd?.path, '/etc/nginx');
    assert.equal(tabA._termLastCwd?.path, '/srv/never-opened', 'manual SFTP navigation must not overwrite terminal cwd');

    // 3. Pin SFTP at /etc/nginx, then cd in terminal -> _termLastCwd updates while panel stays pinned.
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess1'), true);
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/pinned-term-dir' });
    await vm.drain();
    assert.equal(tabA._termLastCwd?.path, '/srv/pinned-term-dir', 'terminal cwd updates even while SFTP is pinned');
    assert.equal(tabA._sftpLastCwd?.path, '/etc/nginx', 'pinned SFTP path stays untouched');
    assert.equal(tabA._sftpLastCwd?.pinned, true);
    assert.equal(vm.pending('sftp-readdir').length, 0);

    // 4. Unpin and enter breadcrumb editing mode: terminal cd still updates _termLastCwd.
    vm.SFTP.togglePin();
    vm.SFTP._editingPath = true;
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/while-editing' });
    await vm.drain();
    assert.equal(tabA._termLastCwd?.path, '/srv/while-editing', 'terminal cwd updates while breadcrumb is being edited');
    assert.equal(vm.pending('sftp-readdir').length, 0, 'breadcrumb edit still suppresses panel navigation');
    vm.SFTP._editingPath = false;

    // 5. Disconnect and emit a stale event -> dead session cannot overwrite _termLastCwd.
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/stale/dead' });
    await vm.drain();
    assert.equal(tabA._termLastCwd?.path, '/srv/while-editing', 'late cwd event on dead session ignored');
});

test('reconnect passes startDir as a separate top-level parameter (outside profile) only when followCwd is on and endpoint matches', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [
        { id: 'prof-follow', name: 'Follow', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true },
        { id: 'prof-nofollow', name: 'NoFollow', host: '10.0.0.11', port: 22, username: 'alice', followCwd: false },
    ];
    const [tabFollow, tabNoFollow] = setupSshTabs(vm, [
        { id: 'tabFollow', tabId: 'sessF1', name: 'Follow', host: '10.0.0.10', port: 22, user: 'alice', sshProfileId: 'prof-follow' },
        { id: 'tabNoFollow', tabId: 'sessN1', name: 'NoFollow', host: '10.0.0.11', port: 22, user: 'alice', sshProfileId: 'prof-nofollow' },
    ]);

    // Track terminal CWD on both tabs (SFTP never opened).
    vm.emit('sftp-cwd-changed', { tabId: 'sessF1', cwd: '/var/log/app' });
    vm.emit('sftp-cwd-changed', { tabId: 'sessN1', cwd: '/var/log/other' });
    await vm.drain();

    // Reconnect followCwd=true tab -> startDir sent at top level, NOT inside profile.
    vm.emit('ssh-disconnected', { tabId: 'sessF1' });
    await vm.drain();
    const { connCall: followCall } = await runRealReconnect(vm, 'tabFollow', 'sessF2', { startDirApplied: true });
    assert.equal(followCall.args.startDir, '/var/log/app', 'top-level startDir sent on reconnect');
    assert.equal('startDir' in followCall.args.profile, false, 'startDir must NOT be placed inside profile');
    assert.equal(followCall.args.profile.followCwd, true);

    // Reconnect followCwd=false tab -> startDir omitted.
    vm.emit('ssh-disconnected', { tabId: 'sessN1' });
    await vm.drain();
    const { connCall: noFollowCall } = await runRealReconnect(vm, 'tabNoFollow', 'sessN2', { startDirApplied: false });
    assert.equal('startDir' in noFollowCall.args, false, 'startDir omitted when followCwd is disabled');
    assert.equal('startDir' in noFollowCall.args.profile, false);

    // Endpoint mismatch before reconnect -> startDir omitted and stale _termLastCwd discarded.
    vm.emit('ssh-disconnected', { tabId: 'sessF2' });
    await vm.drain();
    tabFollow.host = '10.0.0.99';
    vm.ctx.TabManager.sshProfiles[0].host = '10.0.0.99';
    const { connCall: switchedCall } = await runRealReconnect(vm, 'tabFollow', 'sessF3', { startDirApplied: false });
    assert.equal('startDir' in switchedCall.args, false, 'startDir omitted after endpoint change');
    assert.equal(tabFollow._termLastCwd, undefined, 'stale _termLastCwd cleared on endpoint mismatch');
});

test('startDirApplied=true (event-first and RPC-first) lets OSC 7 follow move the unpinned panel without suppression or stale restore', async () => {
    for (const rpcFirst of [false, true]) {
        const vm = await loadSftpVm();
        stageToggleBtn(vm.ctx);
        vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
        const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);

        await openDockAt(vm, 'sess1', '/home/alice', []);
        vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/project/api' });
        await vm.drain();
        vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/srv/project/api')[0], { files: [F('main.rs')] });
        await vm.drain();
        // Manually browse SFTP somewhere else (unpinned) while terminal remains at /srv/project/api.
        await navigateTo(vm, '/etc/systemd', []);
        assert.equal(tabA._termLastCwd?.path, '/srv/project/api');
        assert.equal(tabA._sftpLastCwd?.path, '/etc/systemd');

        vm.emit('ssh-disconnected', { tabId: 'sess1' });
        await vm.drain();
        const { connCall } = await runRealReconnect(vm, 'tabA', 'sess2', { rpcFirst, startDirApplied: true });
        assert.equal(connCall.args.startDir, '/srv/project/api', 'reconnect sends terminal cwd, not unpinned SFTP path');

        // Unpinned + startDirApplied=true: must NOT arm _suppressInitialCwd or _reconnectRestore.
        assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), false, `rpcFirst=${rpcFirst}: no startup cwd suppression`);
        assert.equal(vm.SFTP._reconnectRestore['sess2'], undefined, `rpcFirst=${rpcFirst}: no panel-only reconnectRestore`);
        assert.equal(vm.of('sftp-readdir').filter(c => c.args.tabId === 'sess2' && c.args.path === '/etc/systemd').length, 0,
            `rpcFirst=${rpcFirst}: stale unpinned SFTP path must not fight shell startDir`);

        // Initial bind invokes sftp-open (which uses tracked_cwd or $HOME).
        const open2 = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
        assert.ok(open2, `rpcFirst=${rpcFirst}: initial bind opens via sftp-open`);
        vm.settle(open2, { path: '/home/alice', files: [F('bashrc')] });
        await vm.drain();
        assert.equal(vm.SFTP._path, '/home/alice');

        // First OSC 7 arrives from the remote shell landing in /srv/project/api -> panel immediately follows!
        vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/srv/project/api' });
        await vm.drain();
        const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/project/api')[0];
        assert.ok(followRd, `rpcFirst=${rpcFirst}: first OSC 7 immediately moves panel to landed directory`);
        vm.settle(followRd, { files: [F('main.rs')] });
        await vm.drain();
        assert.equal(vm.SFTP._path, '/srv/project/api');
        assert.equal(tabA._termLastCwd?.sessionId, 'sess2');
    }
});

test('startDirApplied=true: deleted remote directory silently lands shell in $HOME and panel follows $HOME consistently', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/tmp/ephemeral' });
    await vm.drain();
    vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/tmp/ephemeral')[0], { files: [] });
    await vm.drain();

    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    const errToastsBefore = vm.toasts.filter(t => t.isErr).length;
    const { connCall } = await runRealReconnect(vm, 'tabA', 'sess2', { startDirApplied: true });
    assert.equal(connCall.args.startDir, '/tmp/ephemeral');

    // Shell `cd -- '/tmp/ephemeral' 2>/dev/null` failed silently -> shell stays in /home/alice and emits OSC 7 /home/alice
    // even while sftp-open is still in flight.
    const open2 = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
    assert.ok(open2);
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    const followHome = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/home/alice')[0];
    assert.ok(followHome, 'first OSC 7 ($HOME) supersedes pending sftp-open and moves panel to $HOME');
    vm.settle(open2, { path: '/home/alice', files: [] });
    vm.settle(followHome, { files: [F('bashrc')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/home/alice');
    assert.equal(tabA._termLastCwd?.path, '/home/alice', 'terminal cwd updated to actual landed $HOME');
    assert.equal(vm.toasts.filter(t => t.isErr).length, errToastsBefore, 'zero error toasts');
});

test('pinned panel with startDirApplied=true restores pinned panel path while terminal still returns to its own _termLastCwd', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    await navigateTo(vm, '/var/log', [F('syslog')]);
    vm.SFTP.togglePin();
    assert.equal(vm.SFTP._isPinned('sess1'), true);

    // Terminal cd's elsewhere while panel is pinned at /var/log.
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/backend/service' });
    await vm.drain();
    assert.equal(tabA._termLastCwd?.path, '/srv/backend/service');
    assert.equal(tabA._sftpLastCwd?.path, '/var/log');

    // Reconnect #1: terminal receives startDir=/srv/backend/service AND panel restores pinned /var/log.
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    const { connCall: conn2 } = await runRealReconnect(vm, 'tabA', 'sess2', { startDirApplied: true });
    assert.equal(conn2.args.startDir, '/srv/backend/service', 'terminal receives its own pre-disconnect cwd');

    const pinnedRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/var/log')[0];
    assert.ok(pinnedRd, 'pinned panel still restores /var/log even when startDirApplied=true');
    assert.equal(vm.of('sftp-open').filter(c => c.args.tabId === 'sess2').length, 0);
    vm.settle(pinnedRd, { files: [F('syslog')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/log');
    assert.equal(vm.SFTP._isPinned('sess2'), true);
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), false);

    // Terminal reports landed dir and then cd's again while panel remains pinned at /var/log.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/srv/backend/service' });
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/opt/build' });
    await vm.drain();
    assert.equal(vm.pending('sftp-readdir').length, 0, 'pinned panel ignores terminal cwd changes');
    assert.equal(tabA._termLastCwd?.path, '/opt/build', 'terminal cwd continues tracking while pinned');

    // Reconnect #2: terminal receives /opt/build while panel still restores pinned /var/log.
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    const { connCall: conn3 } = await runRealReconnect(vm, 'tabA', 'sess3', { startDirApplied: true });
    assert.equal(conn3.args.startDir, '/opt/build');
    const pinnedRd3 = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/var/log')[0];
    assert.ok(pinnedRd3);
    vm.settle(pinnedRd3, { files: [F('syslog')] });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/var/log');
});

test('degraded wrapper (startDirApplied=false) retains panel-only restore and fish retains bounded startup suppression', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
    setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);

    await openDockAt(vm, 'sess1', '/home/alice', []);
    vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/fish-work' });
    await vm.drain();
    vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/srv/fish-work')[0], { files: [] });
    await vm.drain();

    // Case A: fish shell — startDir is sent, wrapper didn't deploy (no unavailable toast), startDirApplied=false.
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    const { connCall: fishConn } = await runRealReconnect(vm, 'tabA', 'sess2', { startDirApplied: false });
    assert.equal(fishConn.args.startDir, '/srv/fish-work');
    const rdFish = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/fish-work')[0];
    assert.ok(rdFish, 'degraded fish reconnect falls back to panel-only restore');
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess2'), true, 'fish fallback arms one-shot $HOME suppression');
    vm.settle(rdFish, { files: [] });
    await vm.drain();
    // Fish startup OSC 1337 reports $HOME -> consumed once, panel stays on /srv/fish-work.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/home/alice' });
    await vm.drain();
    assert.equal(vm.SFTP._path, '/srv/fish-work');

    // Case B: wrapper rejected / unavailable -> sftp-cwd-follow-unavailable + startDirApplied=false.
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    vm.ctx.TabManager.reconnectTab('tabA');
    vm.ctx.__tq.advance(500);
    await vm.drain();
    const degConn = vm.pending('ssh-connect')[0];
    vm.emit('ssh-connecting', { tabId: 'sess3', attemptId: degConn.args.attemptId });
    vm.emit('sftp-cwd-follow-unavailable', { tabId: 'sess3', reason: '目录跟随组件启动失败' });
    vm.emit('ssh-connected', { tabId: 'sess3', attemptId: degConn.args.attemptId, startDirApplied: false });
    await vm.drain();
    vm.settle(degConn, { tabId: 'sess3', attemptId: degConn.args.attemptId, startDirApplied: false });
    await vm.drain();
    const rdDeg = vm.pending('sftp-readdir', c => c.args.tabId === 'sess3' && c.args.path === '/srv/fish-work')[0];
    assert.ok(rdDeg, 'rejected wrapper falls back to panel-only restore');
    assert.equal(vm.SFTP._suppressInitialCwd.has('sess3'), false, 'unavailable wrapper does not arm suppression');
    vm.settle(rdDeg, { files: [] });
    await vm.drain();
});

test('_termLastCwd migrates across split, drag, extract, collapse, survives retry, and clears on close/reset/local adoption', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [
        { id: 'prof-1', name: 'H1', host: 'host-1', port: 22, username: 'u1', followCwd: true },
        { id: 'prof-2', name: 'H2', host: 'host-2', port: 2222, username: 'u2', followCwd: true },
    ];
    const [tab1, tab2] = setupSshTabs(vm, [
        { id: 'tab1', tabId: 's1', name: 'H1', host: 'host-1', port: 22, user: 'u1', sshProfileId: 'prof-1' },
        { id: 'tab2', tabId: 's2', name: 'H2', host: 'host-2', port: 2222, user: 'u2', sshProfileId: 'prof-2' },
    ]);

    vm.emit('sftp-cwd-changed', { tabId: 's1', cwd: '/srv/one' });
    vm.emit('sftp-cwd-changed', { tabId: 's2', cwd: '/srv/two' });
    await vm.drain();
    assert.equal(tab1._termLastCwd?.path, '/srv/one');
    assert.equal(tab2._termLastCwd?.path, '/srv/two');

    // 1. cloneTab must NOT inherit _termLastCwd.
    const clonedId = vm.ctx.TabManager.cloneTab('tab1');
    await vm.drain();
    const cloned = vm.ctx.TabManager.tabs.find(t => t.id === clonedId);
    assert.equal(cloned._termLastCwd, undefined, 'cloned tab starts without _termLastCwd');
    const cloneConn = vm.pending('ssh-connect').at(-1);
    assert.ok(cloneConn, 'cloned tab dispatched ssh-connect');
    assert.equal('startDir' in cloneConn.args, false, 'cloned tab ssh-connect omits startDir');
    vm.ctx.TabManager.closeTab(clonedId);
    vm.ctx.__tq.advance(300);
    await vm.drain();

    // 2. First split moves _termLastCwd onto existing pane only; new sibling starts clean.
    vm.ctx.TabManager.switchTo('tab1');
    vm.ctx.TabManager.addPaneRelativeTo(tab1, 'r');
    await vm.drain();
    const panes1 = vm.ctx.getAllPanes(tab1);
    const existingP1 = panes1.find(p => p.tabId === 's1');
    const siblingP = panes1.find(p => p.tabId !== 's1');
    assert.equal(existingP1._termLastCwd?.path, '/srv/one');
    assert.equal(siblingP._termLastCwd, undefined);
    assert.equal(tab1._termLastCwd, undefined);

    // Close the un-started sibling pane so tab1 collapses back to a standalone tab -> adopts _termLastCwd back!
    vm.ctx.TabManager._closePane('tab1', siblingP.id);
    vm.ctx.__tq.advance(250);
    await vm.drain();
    assert.equal(tab1.splitRoot, null);
    assert.equal(tab1._termLastCwd?.path, '/srv/one', 'collapse adopts surviving pane _termLastCwd');

    // 3. Drag tab1 into tab2 -> both fp (tab2's pane) and np (tab1's pane) retain their own _termLastCwd!
    vm.ctx.TabManager._moveTerminalToTab('tab1', 'tab2', 'r', null);
    await vm.drain();
    const pOne = vm.ctx.getAllPanes(tab2).find(p => p.tabId === 's1');
    const pTwo = vm.ctx.getAllPanes(tab2).find(p => p.tabId === 's2');
    assert.equal(pOne._termLastCwd?.path, '/srv/one');
    assert.equal(pTwo._termLastCwd?.path, '/srv/two');
    assert.equal(tab2._termLastCwd, undefined);

    // 4. Reconnect pOne inside split with transient ssh-error retry -> retry STILL passes startDir=/srv/one!
    vm.emit('ssh-disconnected', { tabId: 's1' });
    await vm.drain();
    vm.ctx.TabManager._reconnectPane('tab2', pOne.id);
    vm.ctx.__tq.advance(500);
    await vm.drain();
    const firstTry = vm.pending('ssh-connect').at(-1);
    assert.equal(firstTry.args.startDir, '/srv/one', '_reconnectPane passes pane startDir');
    vm.emit('ssh-connecting', { tabId: 's1_fail', attemptId: firstTry.args.attemptId });
    vm.emit('ssh-error', { tabId: 's1_fail', attemptId: firstTry.args.attemptId, error: 'connection reset by peer' });
    vm.fail(firstTry, 'connection reset by peer');
    await vm.drain();
    vm.ctx.__tq.advance(2000);
    await vm.drain();
    const retryTry = vm.pending('ssh-connect').at(-1);
    assert.equal(retryTry.args.startDir, '/srv/one', 'transient handshake retry preserves pane startDir');
    vm.emit('ssh-connecting', { tabId: 's1_ok', attemptId: retryTry.args.attemptId });
    vm.emit('ssh-connected', { tabId: 's1_ok', attemptId: retryTry.args.attemptId, startDirApplied: true });
    vm.settle(retryTry, { tabId: 's1_ok', attemptId: retryTry.args.attemptId, startDirApplied: true });
    await vm.drain();

    // 5. Extract pOne to standalone tab -> keeps _termLastCwd, and tab2 (collapsed around pTwo) keeps /srv/two!
    vm.ctx.TabManager._extractPaneToTab('tab2', pOne.id);
    await vm.drain();
    const extracted = vm.ctx.TabManager.tabs.find(t => t.tabId === 's1_ok');
    assert.equal(extracted._termLastCwd?.path, '/srv/one', 'extracted tab keeps _termLastCwd');
    assert.equal(tab2._termLastCwd?.path, '/srv/two', 'collapsed source tab adopts surviving pane _termLastCwd');

    // 6. Close extracted tab clears its _termLastCwd; local adoption clears _termLastCwd; dead-shell reset clears it.
    vm.ctx.TabManager.closeTab(extracted.id);
    await vm.drain();
    assert.equal(extracted._termLastCwd, undefined, 'closeTab clears _termLastCwd');

    const tmpTab = { id: 't_loc', type: 'ssh', host: 'h', _termLastCwd: { path: '/srv/x', endpoint: 'e', sessionId: 's' } };
    vm.ctx.adoptPaneFieldsIntoTab(tmpTab, { type: 'local', _command: 'powershell.exe', _args: [] });
    assert.equal(tmpTab._termLastCwd, undefined, 'local adoption clears _termLastCwd');

    // Last-tab dead-shell reset on tab2 clears _termLastCwd.
    vm.ctx.__tq.advance(300);
    await vm.drain();
    tab2.term = null; tab2.fitAddon = null; tab2.tabId = null; tab2.connected = false;
    vm.ctx.TabManager.closeTab(tab2.id);
    await vm.drain();
    assert.equal(tab2._termLastCwd, undefined, 'dead-shell reset clears _termLastCwd');
});

test('_sshReconnectStartDir rejects C0/DEL/C1 control characters while preserving valid UTF-8 paths', async () => {
    const vm = await loadSftpVm();
    stageToggleBtn(vm.ctx);
    vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
    const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);
    const endpoint = vm.SFTP._sessionEndpoint(tabA, null);

    // C1 control characters (NEL U+0085, 8-bit CSI U+009B, 8-bit OSC U+009D) and C0/DEL are rejected.
    for (const badPath of ['/srv/\u009bfoo', '/srv/\u0085bar', '/srv/\u009d7;x', '/srv/\x1b[31m', '/srv/\x7fdel', '/srv/a\nb']) {
        tabA._termLastCwd = { path: badPath, endpoint, sessionId: 'sess1' };
        assert.equal(vm.ctx._sshReconnectStartDir(tabA, null, true), null, `must reject control path ${JSON.stringify(badPath)}`);
    }

    // Reconnect with a C1-contaminated _termLastCwd omits startDir on the wire.
    tabA._termLastCwd = { path: '/srv/\u009bfoo', endpoint, sessionId: 'sess1' };
    vm.emit('ssh-disconnected', { tabId: 'sess1' });
    await vm.drain();
    const { connCall: rejectedCall } = await runRealReconnect(vm, 'tabA', 'sess2', { startDirApplied: false });
    assert.equal('startDir' in rejectedCall.args, false, 'C1 control path must never be sent as startDir');

    // Valid UTF-8 paths remain accepted and sent cleanly.
    vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/srv/项目/café' });
    await vm.drain();
    assert.equal(vm.ctx._sshReconnectStartDir(tabA, null, true), '/srv/项目/café');
    vm.emit('ssh-disconnected', { tabId: 'sess2' });
    await vm.drain();
    const { connCall: utf8Call } = await runRealReconnect(vm, 'tabA', 'sess3', { startDirApplied: true });
    assert.equal(utf8Call.args.startDir, '/srv/项目/café');
});

test('startDirApplied=true (unpinned) out-of-order race: slow sftp-open settling after sftp-cwd-changed cannot overwrite /srv/app', async () => {
    for (const openResolvesAfterFollow of [true, false]) {
        const vm = await loadSftpVm();
        stageToggleBtn(vm.ctx);
        vm.ctx.TabManager.sshProfiles = [{ id: 'prof-a', name: 'Prod', host: '10.0.0.10', port: 22, username: 'alice', followCwd: true }];
        const [tabA] = setupSshTabs(vm, [{ id: 'tabA', tabId: 'sess1', name: 'Prod', sshProfileId: 'prof-a' }]);

        await openDockAt(vm, 'sess1', '/home/user', []);
        vm.emit('sftp-cwd-changed', { tabId: 'sess1', cwd: '/srv/app' });
        await vm.drain();
        vm.settle(vm.pending('sftp-readdir', c => c.args.path === '/srv/app')[0], { files: [F('app.bin')] });
        await vm.drain();

        vm.emit('ssh-disconnected', { tabId: 'sess1' });
        await vm.drain();
        await runRealReconnect(vm, 'tabA', 'sess2', { startDirApplied: true });

        // Initial bind dispatches sftp-open; leave it pending while first OSC 7 arrives for /srv/app.
        const slowOpen = vm.pending('sftp-open', c => c.args.tabId === 'sess2')[0];
        assert.ok(slowOpen, 'initial bind invokes sftp-open');

        vm.emit('sftp-cwd-changed', { tabId: 'sess2', cwd: '/srv/app' });
        await vm.drain();
        const followRd = vm.pending('sftp-readdir', c => c.args.tabId === 'sess2' && c.args.path === '/srv/app')[0];
        assert.ok(followRd, 'sftp-cwd-changed dispatches follow readdir for /srv/app');

        if (openResolvesAfterFollow) {
            // Follow readdir settles FIRST, then the older slow sftp-open resolves with /home/user.
            vm.settle(followRd, { files: [F('app.bin')] });
            await vm.drain();
            assert.equal(vm.SFTP._path, '/srv/app');

            vm.settle(slowOpen, { path: '/home/user', files: [F('home.txt')] });
            await vm.drain();
        } else {
            // Older sftp-open resolves first (already superseded by _reqSeq), then follow readdir settles.
            vm.settle(slowOpen, { path: '/home/user', files: [F('home.txt')] });
            await vm.drain();
            assert.equal(vm.SFTP._listed, false, 'superseded sftp-open must not render /home/user');

            vm.settle(followRd, { files: [F('app.bin')] });
            await vm.drain();
        }

        assert.equal(vm.SFTP._path, '/srv/app', `openResolvesAfterFollow=${openResolvesAfterFollow}: panel stays on /srv/app`);
        assert.equal(vm.SFTP._listed, true);
        assert.ok(vm.els.body.children.some(r => r.innerHTML.includes('app.bin')), 'listing shows /srv/app files');
        assert.ok(!vm.els.body.children.some(r => r.innerHTML.includes('home.txt')), 'stale /home/user files never rendered');
        assert.equal(tabA._sftpLastCwd?.path, '/srv/app');
        assert.equal(tabA._termLastCwd?.path, '/srv/app');
    }
});




