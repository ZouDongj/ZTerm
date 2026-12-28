// End-to-end R1B renderer lifecycle tests for SSH connect snapshots,
// single-point credential registration, profile-endpoint sync, and unified
// dual-arrival failure handling. Loads REAL ssh-attempts.js,
// ssh-connect-orchestrator.js, ssh-display.js, tab-serialize.js, tabs.js,
// ipc.js, ssh.js, and session-selector.js in one VM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadVm, wiredTab } from './helpers/renderer-vm.mjs';
import { SshConnectOrchestrator } from '../src/renderer/ssh-connect-orchestrator.js';

const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const flushAsync = () => new Promise(r => setImmediate(r)).then(() => new Promise(r => setImmediate(r)));
const toPlain = (v) => JSON.parse(JSON.stringify(v));
const termText = (term) => Array.from(term?.buffer?.active?.lines || [], l => l.text).join('\n');

// Note on intentional VM seams: ZTermExecutionTrust (execution-trust.test.mjs,
// e2e-execution-fixtures.test.mjs) and SFTP (issue47-sftp-reconnect-cwd.test.mjs)
// are omitted here so tests isolate credential registration, snapshot binding,
// and failure disposition.
function loadLifecycleVm() {
    const ctx = loadVm();
    const invokes = [];
    const toasts = [];
    const onceHandlers = new Map();
    ctx.showToast = (msg, isError) => toasts.push({ msg: String(msg), isError: !!isError });
    ctx.openOverlay = () => {};
    ctx.closeOverlay = () => {};
    ctx.closeAllOverlays = () => {};
    ctx.convertSelects = () => {};
    ctx.renderSSHManagerInSettings = () => {};
    ctx.applyNoAnimationsClass = () => {};
    ctx._refocusActiveTerminal = () => {};
    ctx.ipcRenderer.once = (ch, fn) => onceHandlers.set(ch, fn);
    ctx.ipcRenderer.invoke = (cmd, payload) => {
        if (cmd === 'get-local-shells') return Promise.resolve([]);
        const rec = { cmd, payload, state: 'pending' };
        rec.promise = new Promise((resolve, reject) => {
            rec.resolve = (v) => { if (rec.state !== 'pending') return; rec.state = 'ok'; resolve(v); };
            rec.reject = (e) => { if (rec.state !== 'pending') return; rec.state = 'err'; reject(e); };
        });
        invokes.push(rec);
        return rec.promise;
    };
    for (const f of ['tab-serialize.js', 'session-items.js', 'ssh-display.js', 'ssh.js', 'session-selector.js']) {
        vm.runInContext(readSrc(`src/renderer/${f}`), ctx, { filename: f });
    }
    ctx.sshAttempts = vm.runInContext('sshAttempts', ctx);
    return {
        ctx,
        invokes,
        toasts,
        onceHandlers,
        regs: () => invokes.filter(i => i.cmd === 'register-credential'),
        connects: () => invokes.filter(i => i.cmd === 'ssh-connect'),
        upgrades: () => invokes.filter(i => i.cmd === 'upgrade-ssh-profile-auth'),
        revokes: (credId) => ctx.__sends.filter(
            s => s.cmd === 'revoke-credential' && (credId == null || s.payload?.credId === credId),
        ),
        disconnects: (predicate) => ctx.__sends.filter(
            s => s.cmd === 'ssh-disconnect' && (!predicate || predicate(s.payload || {})),
        ),
    };
}

function makeProfile(overrides = {}) {
    return {
        id: 'prof_1',
        name: 'Prod Box',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        authType: 'password',
        encryptedPassword: 'dpapi:secret-1',
        privateKeyPath: '',
        followCwd: true,
        clearOnConnect: false,
        loginScripts: [{ expect: 'otp:', send: '123456', isRegex: false, optional: true }],
        ...overrides,
    };
}

// ── 1. Script order & pure snapshot invariants ──────────────────────────────

test('renderer.html loads ssh-connect-orchestrator.js after ssh-attempts.js and before consumers', () => {
    const html = readSrc('src/renderer.html');
    const idxOf = (f) => html.indexOf(`<script src="renderer/${f}"></script>`);
    const attemptsIdx = idxOf('ssh-attempts.js');
    const orchIdx = idxOf('ssh-connect-orchestrator.js');
    assert.ok(attemptsIdx > 0, 'ssh-attempts.js present');
    assert.ok(orchIdx > attemptsIdx, 'ssh-connect-orchestrator.js loads after ssh-attempts.js');
    for (const consumer of ['tabs.js', 'ipc.js', 'ssh.js', 'session-selector.js']) {
        assert.ok(idxOf(consumer) > orchIdx, `ssh-connect-orchestrator.js loads before ${consumer}`);
    }
    assert.ok(idxOf('session-selector.js') > idxOf('ssh.js'), 'session-selector.js loads after ssh.js');
});

test('orchestrator pure invariants: endpoint matching, port preservation, frozen scripts, and error classification', () => {
    assert.equal(SshConnectOrchestrator.normalizePort(undefined), 22);
    assert.equal(SshConnectOrchestrator.normalizePort(''), 22);
    assert.equal(SshConnectOrchestrator.normalizePort('2222'), 2222);
    assert.equal(SshConnectOrchestrator.normalizePort(0), 0);
    assert.equal(SshConnectOrchestrator.normalizePort(70000), 70000);
    assert.equal(SshConnectOrchestrator.normalizePort('99999'), 99999);
    assert.equal(SshConnectOrchestrator.normalizePort('abc'), 0);
    const badPortSnap = SshConnectOrchestrator.resolveConnectSnapshot(
        { host: '10.0.0.10', port: 22, username: 'ops', profileId: 'prof_bad' },
        [makeProfile({ id: 'prof_bad', port: 70000 })],
    );
    assert.equal(badPortSnap.port, 70000, 'out-of-range port is preserved for backend validation');
    assert.equal(badPortSnap.credentialMode, 'none', 'out-of-range port skips credential registration');
    assert.equal(
        SshConnectOrchestrator.endpointsMatch(
            { host: '  PROD.Example.COM ', port: '22', username: 'alice' },
            { host: 'prod.example.com', port: 22, username: 'alice' },
        ),
        true,
    );
    assert.equal(
        SshConnectOrchestrator.endpointsMatch(
            { host: 'prod.example.com', port: 22, username: 'Alice' },
            { host: 'prod.example.com', port: 22, username: 'alice' },
        ),
        false,
        'username comparison stays case-sensitive',
    );

    const prof = makeProfile();
    const snap = SshConnectOrchestrator.createLaunchSnapshot(prof);
    assert.equal('profileMatched' in snap, false, 'unused profileMatched field is absent from launch snapshot');
    assert.equal('profileMatched' in badPortSnap, false, 'unused profileMatched field is absent from connect snapshot');
    assert.equal(Object.isFrozen(snap), true);
    assert.equal(Object.isFrozen(snap.loginScripts), true);
    assert.equal(Object.isFrozen(snap.loginScripts[0]), true);
    // Mutating source profile after launch snapshot cannot leak into snapshot.
    prof.name = 'Renamed Evil';
    prof.host = 'evil.example';
    prof.loginScripts[0].send = 'pwned';
    assert.equal(snap.name, 'Prod Box');
    assert.equal(snap.host, '10.0.0.10');
    assert.equal(snap.loginScripts[0].send, '123456');

    const portOnlySaved = SshConnectOrchestrator.resolveRestoreSnapshot(
        { port: 2222, sshProfileId: 'prof_1' },
        [makeProfile({ port: 22 })],
    );
    assert.equal(portOnlySaved.endpointChanged, true, 'port-only mismatch in saved restore entry is flagged as endpoint change');
    assert.equal(portOnlySaved.host, '10.0.0.10');
    assert.equal(portOnlySaved.port, 22);
    assert.equal(portOnlySaved.username, 'ops');

    assert.equal(
        SshConnectOrchestrator.canUpgradeProfileAuth({ host: '', port: 22, username: 'ops' }, makeProfile()),
        false,
        'auth upgrade fails closed when owner host is missing',
    );
    assert.equal(
        SshConnectOrchestrator.canUpgradeProfileAuth({ host: '10.0.0.10', port: 22, username: 'ops' }, makeProfile({ host: '' })),
        false,
        'auth upgrade fails closed when profile host is missing',
    );

    assert.equal(
        SshConnectOrchestrator.isRetryableHandshakeError(
            'SSH connect (tcp/handshake timeout.example.com:22): Unknown server key',
        ),
        false,
    );
    assert.equal(
        SshConnectOrchestrator.isRetryableHandshakeError(
            'SSH connect (tcp/handshake timeout.example.com:22): Authentication failed',
        ),
        false,
    );
    assert.equal(
        SshConnectOrchestrator.isRetryableHandshakeError(
            'SSH host key verification (10.0.0.10:22): timeout reading known_hosts',
        ),
        false,
    );
    assert.equal(
        SshConnectOrchestrator.isRetryableHandshakeError(
            'SSH connect (tcp/handshake 10.0.0.10:22): Disconnected',
        ),
        true,
    );
    assert.equal(
        SshConnectOrchestrator.isRetryableHandshakeError(
            'SSH auth: timed out (establishment budget of 30s exhausted)',
        ),
        true,
    );
});

// ── 2. Single-point registration & launch snapshot freeze ───────────────────

test('connectSSHProfile and selectSession register credential ONCE and freeze launch snapshot against mid-flight edits', async () => {
    for (const launchMode of ['connectSSHProfile', 'selectSession']) {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.sshProfiles = [prof];

        if (launchMode === 'connectSSHProfile') {
            vmEnv.ctx.connectSSHProfile(prof.id);
        } else {
            vmEnv.ctx.selectSession('ssh_' + prof.id);
        }

        assert.equal(vmEnv.regs().length, 1, `${launchMode}: registers credential once`);
        assert.equal(vmEnv.ctx.TabManager.tabs.length, 0, `${launchMode}: defers tab creation until registration completes`);

        // User edits profile endpoints/scripts/followCwd while register-credential is in flight.
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            host: 'new-host.example',
            port: 2222,
            username: 'root',
            encryptedPassword: 'dpapi:new-secret',
            followCwd: false,
            loginScripts: [{ expect: 'sudo:', send: 'hijacked', isRegex: false, optional: false }],
        })];

        vmEnv.regs()[0].resolve({ credId: 'cred_launch_1' });
        await flushAsync();

        assert.equal(vmEnv.regs().length, 1, `${launchMode}: zero duplicate register-credential in _sshConnectWithCredentials`);
        assert.equal(vmEnv.connects().length, 1, `${launchMode}: enqueues exactly one ssh-connect`);
        const sent = vmEnv.connects()[0].payload.profile;
        assert.equal(sent.host, '10.0.0.10');
        assert.equal(sent.port, 22);
        assert.equal(sent.username, 'ops');
        assert.equal(sent.credentialId, 'cred_launch_1');
        assert.equal(sent.followCwd, true);
        assert.deepEqual(toPlain(sent.loginScripts), [{ expect: 'otp:', send: '123456', isRegex: false, optional: true }]);
    }
});

test('passwordless connectSSHProfile creates tab synchronously with zero register-credential calls', async () => {
    const vmEnv = loadLifecycleVm();
    const prof = makeProfile({ encryptedPassword: '', privateKeyPath: '', followCwd: false, loginScripts: [] });
    vmEnv.ctx.TabManager.sshProfiles = [prof];

    vmEnv.ctx.connectSSHProfile(prof.id);
    assert.equal(vmEnv.ctx.TabManager.tabs.length, 1, 'synchronous tab creation preserved for passwordless launch');
    await flushAsync();
    assert.equal(vmEnv.regs().length, 0, 'zero register-credential calls');
    assert.equal(vmEnv.connects().length, 1);
    assert.equal(vmEnv.connects()[0].payload.profile.credentialId, null);
});

// ── 3. Profile-endpoint edits atomically sync owner & credentials ────────────

test('profile endpoint changes (host/port/username) sync owner, rotate credentials, clear stale cwd, and revoke old handles across all 7 SSH paths', async () => {
    // A. reconnectTab (mutating host, port, and username separately)
    for (const [label, mutation] of [
        ['host changed', { host: 'other.example' }],
        ['port changed', { port: 2222 }],
        ['username changed', { username: 'other_user' }],
    ]) {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile()];
        const tab = wiredTab(vmEnv.ctx, 't_rc_' + label, 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_old', connected: false,
            _termLastCwd: { path: '/var/log/app', endpoint: 'prof_1|ops@10.0.0.10:22' },
        });
        const nextProf = makeProfile({
            ...mutation,
            encryptedPassword: 'dpapi:new-endpoint-secret',
            loginScripts: [{ expect: 'otp:', send: '999999', isRegex: false, optional: false }],
        });
        vmEnv.ctx.TabManager.sshProfiles = [nextProf];

        vmEnv.ctx.TabManager.reconnectTab(tab.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();

        assert.equal(tab.host, nextProf.host, `reconnectTab (${label}): syncs host`);
        assert.equal(tab.port, nextProf.port, `reconnectTab (${label}): syncs port`);
        assert.equal(tab.user, nextProf.username, `reconnectTab (${label}): syncs username`);
        assert.equal(tab._termLastCwd, undefined, `reconnectTab (${label}): clears stale cwd bound to old endpoint`);
        assert.equal(vmEnv.revokes('cred_old').length, 1, `reconnectTab (${label}): detaches & revokes old credId immediately`);
        assert.equal(vmEnv.regs().length, 1, `reconnectTab (${label}): registers credential once`);
        assert.equal(vmEnv.regs()[0].payload.encryptedPassword, 'dpapi:new-endpoint-secret');

        const freshCred = 'cred_new_' + label.replace(/\s+/g, '_');
        vmEnv.regs()[0].resolve({ credId: freshCred });
        await flushAsync();

        assert.equal(tab._credId, freshCred);
        assert.equal(vmEnv.connects().length, 1, `reconnectTab (${label}): connects to updated endpoint`);
        const sent = vmEnv.connects()[0].payload;
        assert.equal(sent.profile.host, nextProf.host);
        assert.equal(sent.profile.port, nextProf.port);
        assert.equal(sent.profile.username, nextProf.username);
        assert.equal(sent.profile.credentialId, freshCred);
        assert.equal(sent.startDir ?? null, null, `reconnectTab (${label}): never forwards stale startDir across endpoint change`);
        assert.deepEqual(toPlain(sent.profile.loginScripts), [{ expect: 'otp:', send: '999999', isRegex: false, optional: false }]);
    }

    // A2. When endpoint changed and new registration fails, old credId is still detached & revoked (never connects to old or new host)
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            host: 'repointed.example',
            encryptedPassword: 'dpapi:new-fail-secret',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_rc_fail', 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_old_fail', connected: false,
        });

        vmEnv.ctx.TabManager.reconnectTab(tab.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(tab.host, 'repointed.example');
        assert.equal(tab._credId, null, 'old credId detached before re-registration completes');
        assert.equal(vmEnv.revokes('cred_old_fail').length, 1, 'old credId revoked even before registration settles');

        vmEnv.regs()[0].reject(new Error('vault unavailable'));
        await flushAsync();
        assert.equal(vmEnv.connects().length, 0);
        assert.equal(tab._credId, null);
        assert.equal(tab._sshErrored, true);
    }

    // B. _reconnectPane (including ordinary split promotion clearing tab._credId & container status sync)
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile()];
        const tab = wiredTab(vmEnv.ctx, 't_sp_rc', 'ssh_A', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_tab_old', connected: true,
        });
        vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'r');
        assert.equal(tab._credId, null, 'split promotion clears container _credId so panes exclusively own handles');
        const [p1, p2] = vmEnv.ctx.getAllPanes(tab);
        p1._termLastCwd = { path: '/srv/old', endpoint: 'prof_1|ops@10.0.0.10:22' };
        assert.equal(vmEnv.regs().length, 1, 'initial split pane registers fresh credential');
        vmEnv.regs()[0].resolve({ credId: 'cred_tab_new_initial' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1, 'initial split pane connects once credential registration resolves');
        vmEnv.connects()[0].resolve({ tabId: 'ssh_B' });
        await flushAsync();

        // First split copied 'cred_tab_old' onto both panes, and p2 rotated to
        // 'cred_tab_new_initial', leaving p1 as the sole remaining holder.
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'moved.example', encryptedPassword: 'dpapi:moved-secret' })];
        const regsBefore = vmEnv.regs().length;
        const connectsBefore = vmEnv.connects().length;

        vmEnv.ctx.TabManager._reconnectPane(tab.id, p1.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(p1._sshHost, 'moved.example');
        assert.equal(tab.host, 'moved.example', 'container tab.host syncs so status bar does not display stale host');
        assert.equal(p1._termLastCwd, undefined);
        assert.equal(vmEnv.revokes('cred_tab_old').length, 1, 'old split secret is revoked as soon as last pane moves off it');
        assert.equal(vmEnv.regs().length, regsBefore + 1);

        vmEnv.regs()[regsBefore].resolve({ credId: 'cred_pane_new' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, connectsBefore + 1);
        assert.equal(vmEnv.connects()[connectsBefore].payload.profile.host, 'moved.example');
        assert.equal(vmEnv.connects()[connectsBefore].payload.profile.credentialId, 'cred_pane_new');
        assert.equal(vmEnv.connects()[connectsBefore].payload.startDir ?? null, null);
    }

    // C. addPaneRelativeTo split after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'edited.example', encryptedPassword: 'dpapi:split-new' })];
        const tab = wiredTab(vmEnv.ctx, 't_split_follow', 'ssh_A', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_src_alive', connected: true,
        });

        vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'b');
        await flushAsync();
        const [origPane, newPane] = vmEnv.ctx.getAllPanes(tab);
        assert.equal(origPane._sshCredId, 'cred_src_alive', 'existing live pane keeps its own handle');
        assert.equal(newPane._sshHost, 'edited.example', 'new split pane syncs to updated profile endpoint');
        assert.equal(newPane._sshCredId, null, 'new split pane drops inherited stale credId before re-registering');
        assert.equal(vmEnv.revokes('cred_src_alive').length, 0, 'does not revoke handle still referenced by sibling');
        assert.equal(vmEnv.regs().length, 1);

        vmEnv.regs()[0].resolve({ credId: 'cred_split_new' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.host, 'edited.example');
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_split_new');
    }

    // D. cloneTab after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ port: 2202, encryptedPassword: 'dpapi:clone-new' })];
        const src = wiredTab(vmEnv.ctx, 't_clone_src', 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_src_clone', connected: true,
        });

        const cloneId = vmEnv.ctx.TabManager.cloneTab(src.id);
        await flushAsync();
        const cloned = vmEnv.ctx.TabManager.tabs.find(t => t.id === cloneId);
        assert.ok(cloned, 'cloned tab created');
        assert.equal(cloned.port, 2202);
        assert.equal(cloned._credId, null);
        assert.equal(vmEnv.revokes('cred_src_clone').length, 0, 'source tab keeps its own handle');
        assert.equal(vmEnv.regs().length, 1);

        vmEnv.regs()[0].resolve({ credId: 'cred_clone_new' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.port, 2202);
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_clone_new');
    }

    // E. Single-tab init restore after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        assert.ok(profilesFn);
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [makeProfile({ username: 'admin', encryptedPassword: 'dpapi:admin-pw' })],
            lastTabs: [{ name: 'Prod Box', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1' }],
        });
        await flushAsync();
        const tab = vmEnv.ctx.TabManager.tabs.find(t => t.type === 'ssh');
        assert.equal(tab.user, 'admin');
        assert.equal(vmEnv.regs().length, 1);
        vmEnv.regs()[0].resolve({ credId: 'cred_restore_admin' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.username, 'admin');
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_restore_admin');
    }

    // F. Single-tab restore without saved port follows profile port updated to 2222
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [makeProfile({ port: 2222 })],
            lastTabs: [{ name: 'LegacyPort', type: 'ssh', host: '10.0.0.10', user: 'ops', sshProfileId: 'prof_1' }],
        });
        await flushAsync();
        const tab = vmEnv.ctx.TabManager.tabs.find(t => t.type === 'ssh');
        assert.equal(tab.port, 2222);
        assert.equal(vmEnv.regs().length, 1);
        vmEnv.regs()[0].resolve({ credId: 'cred_restore_2222' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.port, 2222);
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_restore_2222');
    }

    // G. Split-pane _restoreSplitTab after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'different.example' })];
        const tab = vmEnv.ctx.TabManager._restoreSplitTab({
            name: 'Split',
            type: 'ssh',
            host: '10.0.0.10',
            port: 22,
            user: 'ops',
            sshProfileId: 'prof_1',
            splitRoot: {
                orientation: 'h',
                ratios: [0.5, 0.5],
                children: [
                    { type: 'leaf', name: 'A', paneType: 'ssh', sshHost: '10.0.0.10', sshPort: 22, sshUser: 'ops', sshProfileId: 'prof_1' },
                    { type: 'leaf', name: 'B', paneType: 'local', command: 'powershell.exe', args: [] },
                ],
            },
        });
        await flushAsync();
        const p1 = vmEnv.ctx.getAllPanes(tab)[0];
        assert.equal(p1._sshHost, 'different.example');
        assert.equal(vmEnv.regs().length, 1);
        vmEnv.regs()[0].resolve({ credId: 'cred_split_restore' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.host, 'different.example');
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_split_restore');
    }

    // H. Handshake auto-retry backoff switches cleanly to edited profile endpoint and clears stale cwd
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile({ encryptedPassword: '', privateKeyPath: '' });
        vmEnv.ctx.TabManager.sshProfiles = [prof];
        vmEnv.ctx.connectSSHProfile(prof.id);
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        const tab = vmEnv.ctx.TabManager.tabs[0];
        tab._termLastCwd = { path: '/home/ops', endpoint: 'prof_1|ops@10.0.0.10:22' };
        const att1 = tab._pendingAttempt;

        vmEnv.ctx.__emit('ssh-error', {
            tabId: null, attemptId: att1,
            error: 'SSH connect (tcp/handshake 10.0.0.10:22): connection refused', retryable: true,
        });
        vmEnv.connects()[0].reject(new Error('SSH connect (tcp/handshake 10.0.0.10:22): connection refused'));
        await flushAsync();
        assert.equal(tab._sshRetried, 1);

        // User edits profile host + credentials during 2s backoff: retry follows new endpoint+creds and drops old cwd.
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            host: 'new-target.example',
            port: 2200,
            username: 'ops2',
            encryptedPassword: 'dpapi:retry-new-secret',
            privateKeyPath: '',
        })];
        vmEnv.ctx.__tq.advance(2100);
        await flushAsync();
        assert.equal(vmEnv.regs().length, 1, 'auto-retry registers updated profile credentials once');
        assert.equal(tab.host, 'new-target.example');
        assert.equal(tab.port, 2200);
        assert.equal(tab.user, 'ops2');
        assert.equal(tab._termLastCwd, undefined);

        vmEnv.regs()[0].resolve({ credId: 'cred_retry_target' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 2, 'auto-retry connects to updated endpoint');
        assert.equal(vmEnv.connects()[1].payload.profile.host, 'new-target.example');
        assert.equal(vmEnv.connects()[1].payload.profile.port, 2200);
        assert.equal(vmEnv.connects()[1].payload.profile.username, 'ops2');
        assert.equal(vmEnv.connects()[1].payload.profile.credentialId, 'cred_retry_target');
        assert.equal(vmEnv.connects()[1].payload.startDir ?? null, null);
    }

    // I. Degraded _restoreSplitTab (empty split tree -> !tab.splitRoot) follows updated profile endpoint
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ username: 'changed_user' })];
        const tab = vmEnv.ctx.TabManager._restoreSplitTab({
            name: 'Degraded Split',
            type: 'ssh',
            host: '10.0.0.10',
            port: 22,
            user: 'ops',
            sshProfileId: 'prof_1',
            splitRoot: { orientation: 'h', ratios: [], children: [] },
        });
        await flushAsync();
        assert.equal(tab.splitRoot, null);
        assert.equal(tab.user, 'changed_user');
        assert.equal(vmEnv.regs().length, 1);
        vmEnv.regs()[0].resolve({ credId: 'cred_degraded_follow' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.username, 'changed_user');
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_degraded_follow');
    }

    // J. _cloneSplitTab syncs cloned panes to updated profile endpoint & credentials
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'retargeted.example', encryptedPassword: '', privateKeyPath: '' })];
        const src = wiredTab(vmEnv.ctx, 't_sp_clone_src', 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1', connected: true,
        });
        vmEnv.ctx.TabManager.addPaneRelativeTo(src, 'b');
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        vmEnv.connects()[0].resolve({ tabId: 'ssh_split_init' });
        await flushAsync();

        const cloneId = vmEnv.ctx.TabManager.cloneTab(src.id);
        await flushAsync();
        assert.equal(vmEnv.connects().length, 2, 'first cloned pane enqueued after initial split slot drained');
        vmEnv.connects()[1].resolve({ tabId: 'ssh_clone_p1' });
        await flushAsync();

        const cloned = vmEnv.ctx.TabManager.tabs.find(t => t.id === cloneId);
        assert.ok(cloned && cloned.splitRoot, 'split clone created');
        assert.equal(vmEnv.regs().length, 0);
        assert.equal(vmEnv.connects().length, 3, 'initial split pane + both cloned panes connect to retargeted endpoint');
        for (const p of vmEnv.ctx.getAllPanes(cloned)) {
            assert.equal(p._sshHost, 'retargeted.example');
        }
        for (const c of vmEnv.connects()) {
            assert.equal(c.payload.profile.host, 'retargeted.example');
        }
    }

    // K. Container fallback & pane isolation regressions
    // K1: Legacy/tab-held _credId split container clears tab._credId, syncs tab.host, and revokes old container credId
    {
        const vmEnv = loadLifecycleVm();
        const tab = wiredTab(vmEnv.ctx, 't_leg_sp', null, '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_container_old', connected: false,
        });
        const p1 = { id: 'p_leg_1', requestId: 'p_leg_1', type: 'ssh', connected: false, focused: true,
            _sshHost: '10.0.0.10', _sshPort: 22, _sshUser: 'ops', _sshProfileId: 'prof_1', _sshCredId: 'cred_container_old' };
        const pane2 = { id: 'p_leg_2', requestId: 'p_leg_2', type: 'local', connected: true, focused: false, _command: 'pwsh.exe', _args: [] };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [p1, pane2] };
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'new.example', encryptedPassword: 'dpapi:new-k1' })];
        vmEnv.ctx.TabManager._reconnectPane(tab.id, p1.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();

        assert.equal(tab._credId, null, 'legacy split container _credId cleared on pane sync');
        assert.equal(tab.host, 'new.example', 'legacy split container host synced for status bar');
        assert.equal(vmEnv.revokes('cred_container_old').length, 1, 'old container credId revoked immediately');
        vmEnv.regs()[0].resolve({ credId: 'cred_k1_new' });
        await flushAsync();
        assert.equal(vmEnv.connects()[0].payload.profile.host, 'new.example');
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_k1_new');
    }

    // K2: Ad-hoc no-profile pane inside a profile-backed split tab NEVER inherits tab.sshProfileId or tab._credId (even when sshProfiles holds that profile)
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            id: 'prof-prod', host: 'prod.example', port: 2222, username: 'alice', encryptedPassword: 'dpapi:prod-secret',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_adhoc_in_prof', null, '', {
            type: 'ssh', host: 'prod.example', port: 2222, user: 'alice',
            sshProfileId: 'prof-prod', _credId: 'cred_prod', connected: true,
        });
        const adhocPane = {
            id: 'p_adhoc', requestId: 'p_adhoc', type: 'ssh', connected: false, focused: true,
            _sshHost: 'adhoc.example', _sshPort: undefined, _sshUser: 'ops',
            _sshProfileId: undefined, _sshCredId: undefined,
        };
        const profPane = {
            id: 'p_prof', requestId: 'p_prof', type: 'ssh', connected: true, focused: false,
            tabId: 'ssh_prof_live', _sshHost: 'prod.example', _sshPort: 2222, _sshUser: 'alice',
            _sshProfileId: 'prof-prod', _sshCredId: 'cred_prod',
        };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [adhocPane, profPane] };

        vmEnv.ctx.TabManager._reconnectPane(tab.id, adhocPane.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(vmEnv.regs().length, 0, 'ad-hoc pane inside profile-backed tab skips profile credential registration');
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.host, 'adhoc.example');
        assert.equal(vmEnv.connects()[0].payload.profile.port, 22);
        assert.equal(vmEnv.connects()[0].payload.profile.username, 'ops');
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, null, 'never leaks container cred_prod onto ad-hoc pane');
        assert.equal(adhocPane._sshHost, 'adhoc.example');
        assert.equal(adhocPane._sshProfileId, undefined);
        vmEnv.connects()[0].resolve({ tabId: 'ssh_adhoc_1' });
        await flushAsync();

        // Splitting from the focused ad-hoc pane also preserves ad-hoc isolation.
        vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'b');
        await flushAsync();
        const splitFromAdhoc = vmEnv.ctx.getAllPanes(tab).find(p => p !== adhocPane && p !== profPane);
        assert.equal(splitFromAdhoc._sshHost, 'adhoc.example');
        assert.equal(splitFromAdhoc._sshProfileId, undefined);
        assert.equal(vmEnv.regs().length, 0);
        assert.equal(vmEnv.connects().length, 2);
        assert.equal(vmEnv.connects()[1].payload.profile.host, 'adhoc.example');
        assert.equal(vmEnv.connects()[1].payload.profile.credentialId, null);
    }

    // K3: Credential-less pane whose profile is deleted + split collapse never sends or resurrects stale container tab._credId
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [];
        const tab = wiredTab(vmEnv.ctx, 't_k3', null, '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_deleted', _credId: 'cred_old_container', connected: false,
        });
        const p1 = {
            id: 'p_k3_1', requestId: 'p_k3_1', type: 'ssh', connected: false, focused: true,
            _sshHost: 'new-ep.example', _sshPort: 22, _sshUser: 'ops',
            _sshProfileId: 'prof_deleted', _sshCredId: null,
        };
        const p2 = { id: 'p_k3_2', requestId: 'p_k3_2', type: 'local', connected: true, focused: false, _command: 'pwsh.exe', _args: [] };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [p1, p2] };

        vmEnv.ctx._sshConnectWithCredentials(tab, p1);
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, null, 'explicit null _sshCredId never falls back to container _credId');
        vmEnv.connects()[0].resolve({ tabId: 'ssh_k3_1' });
        await flushAsync();

        vmEnv.ctx._adoptPaneFieldsIntoTab(tab, p1);
        assert.equal(tab._credId, null, 'split collapse preserves explicit null _sshCredId without resurrecting container _credId');
    }

    // L. Invalid profile port (e.g. 70000) reaches _enqueueSshConnect intact without registering credentials or rewriting to 22
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ port: 70000 })];
        vmEnv.ctx.connectSSHProfile('prof_1');
        await flushAsync();
        assert.equal(vmEnv.regs().length, 0, 'invalid port skips credential registration');
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.port, 70000, 'invalid port preserved for backend rejection');
    }
});

// ── 4. Same-endpoint case-insensitive host & credential rotation ────────────

test('same-endpoint reconnect (case-insensitive host) rotates credential & scripts cleanly and revokes old unreferenced handle', async () => {
    const vmEnv = loadLifecycleVm();
    vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
        host: 'PROD-01.Internal',
        port: '22',
        username: 'ops',
        encryptedPassword: 'dpapi:rotated-secret',
        followCwd: false,
        loginScripts: [{ expect: 'otp:', send: '654321', isRegex: false, optional: false }],
    })];
    const tab = wiredTab(vmEnv.ctx, 't_rot', 'ssh_live', '', {
        type: 'ssh', host: 'prod-01.internal', port: 22, user: 'ops',
        sshProfileId: 'prof_1', _credId: 'cred_stale', connected: false,
    });

    vmEnv.ctx.TabManager.reconnectTab(tab.id);
    vmEnv.ctx.__tq.advance(500);
    await flushAsync();
    assert.equal(vmEnv.regs().length, 1);
    assert.equal(vmEnv.regs()[0].payload.encryptedPassword, 'dpapi:rotated-secret');

    vmEnv.regs()[0].resolve({ credId: 'cred_fresh' });
    await flushAsync();
    assert.equal(tab._credId, 'cred_fresh');
    assert.equal(vmEnv.revokes('cred_stale').length, 1, 'replaced handle revoked once when unreferenced');
    assert.equal(vmEnv.connects().length, 1);
    assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_fresh');
    assert.equal(vmEnv.connects()[0].payload.profile.followCwd, false);
    assert.deepEqual(toPlain(vmEnv.connects()[0].payload.profile.loginScripts), [
        { expect: 'otp:', send: '654321', isRegex: false, optional: false },
    ]);
});

// ── 5. Single-tab & split-pane restore register at most once & handle cancels ─

test('single-tab and split-pane restore register credential ONCE per SSH owner and revoke on cancellation races', async () => {
    // Happy path: 1 single SSH tab + 1 split SSH pane => 2 register-credential calls total (1 each).
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [prof],
            lastTabs: [
                { name: 'Single', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1' },
                {
                    name: 'Split',
                    type: 'ssh',
                    host: '10.0.0.10',
                    port: 22,
                    user: 'ops',
                    sshProfileId: 'prof_1',
                    splitRoot: {
                        orientation: 'h',
                        ratios: [0.5, 0.5],
                        children: [
                            { type: 'leaf', name: 'P1', paneType: 'ssh', sshHost: '10.0.0.10', sshPort: 22, sshUser: 'ops', sshProfileId: 'prof_1' },
                            { type: 'leaf', name: 'P2', paneType: 'local', command: 'powershell.exe', args: [] },
                        ],
                    },
                },
            ],
        });
        assert.equal(vmEnv.regs().length, 2);
        vmEnv.regs()[0].resolve({ credId: 'cred_s1' });
        vmEnv.regs()[1].resolve({ credId: 'cred_sp1' });
        await flushAsync();

        assert.equal(vmEnv.regs().length, 2, 'zero duplicate re-registration after restore registration completes');
        assert.equal(vmEnv.connects().length, 1, 'first connect holds serial _sshConnectChain slot');
        vmEnv.connects()[0].resolve({ tabId: 'ssh_restored_1' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 2, 'second connect dispatches once serial slot releases');
        assert.equal(vmEnv.regs().length, 2, 'still zero duplicate registrations');
        assert.deepEqual(
            toPlain(Array.from(vmEnv.connects(), c => c.payload.profile.credentialId).sort()),
            ['cred_s1', 'cred_sp1'],
        );
    }

    // Race: manual reconnectTab during single-tab restore registration revokes late orphan and runs reconnect once.
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [prof],
            lastTabs: [{ name: 'Single', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1' }],
        });
        const tab = vmEnv.ctx.TabManager.tabs[0];
        assert.equal(vmEnv.regs().length, 1);

        // User hits reconnect while initial restore register-credential is in flight.
        vmEnv.ctx.TabManager.reconnectTab(tab.id);
        vmEnv.regs()[0].resolve({ credId: 'cred_stale_restore' });
        await flushAsync();
        assert.equal(vmEnv.revokes('cred_stale_restore').length, 1, 'late restore credential revoked');
        assert.equal(vmEnv.connects().length, 0);

        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(vmEnv.regs().length, 2, 'manual reconnect registers its own credential');
        vmEnv.regs()[1].resolve({ credId: 'cred_manual_rc' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_manual_rc');
    }

    // Cancel during registration: closing pane revokes its orphan credential and sends zero ssh-connect.
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.sshProfiles = [prof];
        const tab = vmEnv.ctx.TabManager._restoreSplitTab({
            name: 'Split',
            type: 'ssh',
            host: '10.0.0.10',
            port: 22,
            user: 'ops',
            sshProfileId: 'prof_1',
            splitRoot: {
                orientation: 'h',
                ratios: [0.5, 0.5],
                children: [
                    { type: 'leaf', name: 'P1', paneType: 'ssh', sshHost: '10.0.0.10', sshPort: 22, sshUser: 'ops', sshProfileId: 'prof_1' },
                    { type: 'leaf', name: 'P2', paneType: 'local', command: 'powershell.exe', args: [] },
                ],
            },
        });
        const p1 = vmEnv.ctx.getAllPanes(tab)[0];
        assert.equal(vmEnv.regs().length, 1);

        vmEnv.ctx.TabManager._closePane(tab.id, p1.id);
        vmEnv.regs()[0].resolve({ credId: 'cred_closed_pane' });
        await flushAsync();
        assert.equal(vmEnv.revokes('cred_closed_pane').length, 1);
        assert.equal(vmEnv.connects().length, 0);
    }

    // Key-only (privateKeyPath without encryptedPassword) restore registers ONCE (no double registration).
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile({ encryptedPassword: '', privateKeyPath: 'C:/keys/id_ed25519' });
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [prof],
            lastTabs: [{ name: 'KeyOnly', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1' }],
        });
        assert.equal(vmEnv.regs().length, 1, 'key-only restore registers once');
        vmEnv.regs()[0].resolve({ credId: 'cred_key_only' });
        await flushAsync();
        assert.equal(vmEnv.regs().length, 1, 'zero duplicate key registration in _sshConnectWithCredentials');
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_key_only');
    }

    // Split restore symmetry & restore notices: ad-hoc passwordless SSH pane & deleted-profile empty-_sshHost pane stay idle (never auto-connect or fall back to tab.host) and write clear terminal reasons.
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [];
        const tab = vmEnv.ctx.TabManager._restoreSplitTab({
            name: 'AdHocSplit',
            type: 'ssh',
            host: 'parent.example',
            port: 22,
            user: 'parentUser',
            splitRoot: {
                orientation: 'h',
                ratios: [0.5, 0.5],
                children: [
                    { type: 'leaf', name: 'AdHocPane', paneType: 'ssh', sshHost: '10.0.0.55', sshPort: 22, sshUser: 'ops' },
                    { type: 'leaf', name: 'DeletedProf', paneType: 'ssh', sshHost: '', sshUser: '', sshProfileId: 'deleted_prof' },
                ],
            },
        });
        await flushAsync();
        const [adHocPane, deletedProfPane] = vmEnv.ctx.getAllPanes(tab);
        assert.equal(vmEnv.regs().length, 0);
        assert.equal(vmEnv.connects().length, 0, 'neither ad-hoc nor deleted-profile split pane auto-connects');
        assert.equal(adHocPane.connected, false);
        assert.ok(!adHocPane._sshErrored, 'ad-hoc pane stays idle without error flag');
        assert.ok(termText(adHocPane.term).includes('未找到关联的 SSH 配置'), 'ad-hoc pane explains skipped auto-connect in terminal');
        assert.equal(deletedProfPane.connected, false);
        assert.equal(deletedProfPane._sshHost, '', 'deleted-profile pane with empty _sshHost must never inherit tab.host');
        assert.equal(deletedProfPane._sshErrored, true);
        assert.equal(deletedProfPane._sessionFailed, true);
        assert.ok(termText(deletedProfPane.term).includes('关联的 SSH 配置已删除'), 'deleted-profile pane explains missing profile in terminal');
        assert.equal(vmEnv.toasts.filter(t => t.isError).length, 0);
    }

    // Restore credential failures (decrypt error vs general registration error) and missing profile host write clear notices into the terminal.
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [
                makeProfile({ id: 'prof_dec', name: 'DecryptFail' }),
                makeProfile({ id: 'prof_reg', name: 'RegFail' }),
                makeProfile({ id: 'prof_incomplete', name: 'NoHost', host: '' }),
            ],
            lastTabs: [
                { name: 'DecryptFail', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_dec' },
                { name: 'RegFail', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_reg' },
                { name: 'NoHost', type: 'ssh', host: '', port: 22, user: 'ops', sshProfileId: 'prof_incomplete' },
                { name: 'DeletedSingle', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_gone' },
            ],
        });
        assert.equal(vmEnv.regs().length, 2, 'incomplete/deleted profiles skip credential registration');
        vmEnv.regs()[0].resolve({ errorKind: 'credential-decrypt-failed', error: 'dpapi decrypt failed' });
        vmEnv.regs()[1].reject(new Error('keychain locked'));
        await flushAsync();

        const [tabDec, tabReg, tabIncomplete, tabDeleted] = vmEnv.ctx.TabManager.tabs;
        assert.equal(tabDec._sshErrored, true);
        assert.equal(tabDec._sessionFailed, true);
        assert.ok(termText(tabDec.term).includes(SshConnectOrchestrator.CRED_DECRYPT_FAIL_MSG));
        assert.equal(tabReg.connected, false);
        assert.ok(!tabReg._sshErrored, 'non-decrypt registration failure keeps tab plain disconnected');
        assert.ok(termText(tabReg.term).includes('凭据注册失败: keychain locked'));
        assert.equal(tabIncomplete._sshErrored, true);
        assert.equal(tabIncomplete._sessionFailed, true);
        assert.ok(termText(tabIncomplete.term).includes('SSH 配置缺少主机或用户名'));
        assert.equal(tabDeleted._sshErrored, true);
        assert.equal(tabDeleted._sessionFailed, true);
        assert.ok(termText(tabDeleted.term).includes('关联的 SSH 配置已删除'));
        assert.equal(vmEnv.connects().length, 0);
    }

    // Retry-token liveness race: manual reconnect starts & fails before slow restore register-credential finishes.
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [prof],
            lastTabs: [{ name: 'Race', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1' }],
        });
        const tab = vmEnv.ctx.TabManager.tabs[0];
        assert.equal(vmEnv.regs().length, 1);

        // User starts manual reconnect; 500ms passes; manual attempt registers & fails (leaving _pendingAttempt=null, _reconnectPending=false, connected=false).
        vmEnv.ctx.TabManager.reconnectTab(tab.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(vmEnv.regs().length, 2);
        vmEnv.regs()[1].resolve({ credId: 'cred_manual_2' });
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        vmEnv.connects()[0].reject('SSH auth: Authentication failed');
        await flushAsync();
        assert.equal(tab.connected, false);
        assert.equal(tab._pendingAttempt, null);

        // Initial slow restore registration now resolves: bumped _sshRetryToken rejects stale restore!
        vmEnv.regs()[0].resolve({ credId: 'cred_slow_restore_stale' });
        await flushAsync();
        assert.equal(vmEnv.revokes('cred_slow_restore_stale').length, 1, 'stale restore credential revoked after superseded reconnect failed');
        assert.equal(vmEnv.connects().length, 1, 'stale restore must not enqueue a second connect');
    }

    // Launch & connect paths fail closed on credential registration errors & stray credId (never fall back to bare connect).
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.sshProfiles = [prof];

        // 1) _launchSSHProfile with resolved error + stray credId
        vmEnv.ctx.connectSSHProfile(prof.id);
        vmEnv.regs()[0].resolve({ credId: 'cred_stray_launch', error: 'store unavailable' });
        await flushAsync();
        assert.equal(vmEnv.revokes('cred_stray_launch').length, 1, 'stray launch credId revoked');
        assert.equal(vmEnv.ctx.TabManager.tabs.length, 0, 'failed launch registration creates no tab');
        assert.equal(vmEnv.connects().length, 0);

        // 2) _launchSSHProfile with rejected invoke
        vmEnv.ctx.connectSSHProfile(prof.id);
        vmEnv.regs()[1].reject(new Error('ipc timeout'));
        await flushAsync();
        assert.equal(vmEnv.ctx.TabManager.tabs.length, 0);
        assert.equal(vmEnv.connects().length, 0);

        // 3) _sshConnectWithCredentials (reconnect path) with non-decrypt resolved error + stray credId, and with rejected invoke
        const tab = wiredTab(vmEnv.ctx, 't_reg_fail', 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: prof.id, connected: false,
        });
        vmEnv.ctx._sshConnectWithCredentials(tab, null);
        vmEnv.regs()[2].resolve({ credId: 'cred_stray_rc', error: 'store busy' });
        await flushAsync();
        assert.equal(vmEnv.revokes('cred_stray_rc').length, 1, 'stray connect credId revoked');
        assert.equal(vmEnv.connects().length, 0, 'resolved registration failure never connects bare');
        assert.equal(tab._sshErrored, true);

        vmEnv.ctx._sshConnectWithCredentials(tab, null);
        vmEnv.regs()[3].reject(new Error('dpapi service restarting'));
        await flushAsync();
        assert.equal(vmEnv.connects().length, 0, 'rejected registration failure never connects bare');
        assert.ok(termText(tab.term).includes('凭据注册失败: dpapi service restarting'));
    }
});

// ── 6. Dual arrival equivalence (ssh-error first vs RPC reject first) ───────

test('dual arrival order equivalence for transient errors (with & without ssh-connecting, tab & split pane)', async () => {
    for (const order of ['event-first', 'rpc-first']) {
        for (const claimed of [false, true]) {
            for (const mode of ['tab', 'pane']) {
                const vmEnv = loadLifecycleVm();
                const prof = makeProfile({ encryptedPassword: '', privateKeyPath: '' });
                vmEnv.ctx.TabManager.sshProfiles = [prof];

                let owner;
                if (mode === 'tab') {
                    vmEnv.ctx.connectSSHProfile(prof.id);
                    await flushAsync();
                    owner = vmEnv.ctx.TabManager.tabs[0];
                } else {
                    const tab = wiredTab(vmEnv.ctx, 't_split_' + order, 'local_base', '');
                    vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'r');
                    owner = vmEnv.ctx.getAllPanes(tab)[1];
                    owner.type = 'ssh';
                    owner._sshHost = '10.0.0.10';
                    owner._sshPort = 22;
                    owner._sshUser = 'ops';
                    owner._sshProfileId = prof.id;
                    vmEnv.ctx._sshConnectWithCredentials(tab, owner);
                    await flushAsync();
                }

                // Queue a second connection behind the slot to verify immediate slot release on retry.
                const bystander = wiredTab(vmEnv.ctx, 't_bystander', null, '', {
                    type: 'ssh', host: '10.0.0.99', port: 22, user: 'u2', connected: false,
                });
                vmEnv.ctx._sshConnectWithCredentials(bystander, null);
                await flushAsync();
                assert.equal(vmEnv.connects().length, 1, `${mode}/${order}/${claimed}: bystander stays queued while slot held`);

                const att1 = owner._pendingAttempt;
                const conn1 = vmEnv.connects()[0];
                const bid1 = claimed ? 'ssh_claimed_1' : null;
                if (claimed) {
                    vmEnv.ctx.__emit('ssh-connecting', { tabId: bid1, rendererId: owner.requestId || owner.id, attemptId: att1 });
                }

                const errMsg = 'SSH connect (tcp/handshake 10.0.0.10:22): An established connection was aborted by the software in your host machine. (os error 10053)';
                if (order === 'event-first') {
                    vmEnv.ctx.__emit('ssh-error', { tabId: bid1, attemptId: att1, error: errMsg, retryable: true });
                    await flushAsync();
                    conn1.reject(errMsg);
                    await flushAsync();
                } else {
                    conn1.reject(errMsg);
                    await flushAsync();
                    vmEnv.ctx.__emit('ssh-error', { tabId: bid1, attemptId: att1, error: errMsg, retryable: true });
                    await flushAsync();
                }

                assert.equal(owner._sshRetried, 1, `${mode}/${order}/${claimed}: retry budget spent once`);
                assert.equal(owner.tabId, null, `${mode}/${order}/${claimed}: dead backend id cleared`);
                assert.equal(vmEnv.toasts.filter(t => t.isError).length, 0, `${mode}/${order}/${claimed}: transient retry suppresses error toast`);
                if (claimed) {
                    assert.equal(
                        termText(owner.term).split('[SSH] handshake dropped').length - 1,
                        1,
                        `${mode}/${order}/${claimed}: retry banner written once`,
                    );
                } else {
                    assert.equal(owner.term ?? null, null, `${mode}/${order}/${claimed}: pre-claim retry avoids spurious term mount`);
                }
                assert.equal(vmEnv.connects().length, 2, `${mode}/${order}/${claimed}: queued bystander released immediately`);

                // Resolve bystander so queue drains, then advance past 2s retry backoff.
                vmEnv.connects()[1].resolve({ tabId: 'ssh_bystander' });
                await flushAsync();
                // Pre-claim transient retry marks the old attempt cancelled so duplicate
                // ssh-error or late ssh-connecting during backoff never surfaces phantom [SSH]
                // error toasts or re-claims the owner.
                if (!claimed && order === 'event-first') {
                    vmEnv.ctx.__emit('ssh-connecting', { tabId: 'ssh_late_ghost', attemptId: att1 });
                    assert.equal(owner.tabId, null, `${mode}/${order}/${claimed}: cancelled backoff attempt ignores late ssh-connecting`);
                    assert.ok(
                        vmEnv.disconnects(p => p.tabId === 'ssh_late_ghost' && p.attemptId === att1).length >= 1,
                        `${mode}/${order}/${claimed}: late ssh-connecting on pre-claim backoff attempt is orphan-disposed`,
                    );
                }
                vmEnv.ctx.__tq.advance(2100);
                await flushAsync();
                if (!claimed && order === 'event-first') {
                    vmEnv.ctx.__emit('ssh-error', { tabId: null, attemptId: att1, error: 'late duplicate' });
                    assert.equal(vmEnv.toasts.filter(t => t.isError).length, 0, `${mode}/${order}/${claimed}: detached pre-claim duplicate suppresses phantom [SSH] toast`);
                }
                assert.equal(vmEnv.connects().length, 3, `${mode}/${order}/${claimed}: scheduled retry fires`);
                assert.notEqual(vmEnv.connects()[2].payload.attemptId, att1, `${mode}/${order}/${claimed}: retry uses a fresh attemptId`);
            }
        }
    }
});

test('4th failure exhausts retry budget and applies terminal error once in both arrival orders', async () => {
    for (const order of ['event-first', 'rpc-first']) {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile({ encryptedPassword: '', privateKeyPath: '' });
        vmEnv.ctx.TabManager.sshProfiles = [prof];
        vmEnv.ctx.connectSSHProfile(prof.id);
        await flushAsync();
        const tab = vmEnv.ctx.TabManager.tabs[0];
        tab._sshRetried = 3;
        const att = tab._pendingAttempt;
        const conn = vmEnv.connects()[0];
        const errMsg = 'SSH connect (tcp/handshake 10.0.0.10:22): connection timed out';

        if (order === 'event-first') {
            vmEnv.ctx.__emit('ssh-error', { tabId: null, attemptId: att, error: errMsg, retryable: true });
            conn.reject(errMsg);
        } else {
            conn.reject(errMsg);
            await flushAsync();
            vmEnv.ctx.__emit('ssh-error', { tabId: null, attemptId: att, error: errMsg, retryable: true });
        }
        await flushAsync();

        assert.equal(tab._sshRetried, 3);
        assert.equal(tab._sshErrored, true);
        assert.equal(tab._sessionFailed, true);
        assert.equal(termText(tab.term).split('[SSH Error]').length - 1, 1, `${order}: one terminal error line`);
        assert.equal(vmEnv.toasts.filter(t => t.isError).length, 1, `${order}: one terminal error toast`);
    }
});

test('deterministic errors never auto-retry and emit one terminal failure in both arrival orders', async () => {
    const cases = [
        { error: 'SSH auth: Authentication failed', retryable: false },
        { error: 'SSH host key verification (10.0.0.10:22): timeout reading C:/timeout/known_hosts', retryable: undefined },
        { error: 'SSH connect (tcp/handshake timeout.example.com:22): Unknown server key', retryable: undefined },
    ];
    for (const tc of cases) {
        for (const order of ['event-first', 'rpc-first']) {
            const vmEnv = loadLifecycleVm();
            const prof = makeProfile({ encryptedPassword: '', privateKeyPath: '' });
            vmEnv.ctx.TabManager.sshProfiles = [prof];
            vmEnv.ctx.connectSSHProfile(prof.id);
            await flushAsync();
            const tab = vmEnv.ctx.TabManager.tabs[0];
            const att = tab._pendingAttempt;
            const conn = vmEnv.connects()[0];

            if (order === 'event-first') {
                vmEnv.ctx.__emit('ssh-error', { tabId: 'ssh_det', attemptId: att, error: tc.error, retryable: tc.retryable });
                conn.reject(tc.error);
            } else {
                conn.reject(tc.error);
                await flushAsync();
                vmEnv.ctx.__emit('ssh-error', { tabId: 'ssh_det', attemptId: att, error: tc.error, retryable: tc.retryable });
            }
            await flushAsync();

            assert.equal(tab._sshRetried || 0, 0, `${order} (${tc.error}): zero retries`);
            assert.equal(tab._sshErrored, true);
            assert.equal(termText(tab.term).split('[SSH Error]').length - 1, 1);
            assert.equal(vmEnv.toasts.filter(t => t.isError).length, 1);
            vmEnv.ctx.__tq.advance(20000);
            await flushAsync();
            assert.equal(vmEnv.connects().length, 1, `${order} (${tc.error}): never spawns retry connect`);
        }
    }
});

// ── 7. Auth upgrade respects endpoint binding ───────────────────────────────

test('_upgradeStoredSshAuth skips rewriting profile when endpoint changed before or during upgrade', async () => {
    // Changed before upgrade starts
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            host: 'new-host.example',
            encryptedPassword: 'bGVnYWN5',
            privateKeyPath: '',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_up1', 'ssh_1', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1',
        });

        vmEnv.ctx._upgradeStoredSshAuth(tab, null);
        await flushAsync();
        assert.equal(vmEnv.upgrades().length, 0, 'skips upgrade IPC when endpoint already diverged');
    }

    // Changed while upgrade IPC is in flight
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            encryptedPassword: 'bGVnYWN5',
            privateKeyPath: '',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_up2', 'ssh_2', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1',
        });

        vmEnv.ctx._upgradeStoredSshAuth(tab, null);
        await flushAsync();
        assert.equal(vmEnv.upgrades().length, 1);

        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            host: 'changed-in-flight.example',
            encryptedPassword: 'bGVnYWN5',
            privateKeyPath: '',
        })];
        vmEnv.upgrades()[0].resolve({ changed: true, encryptedPassword: 'dpapi:upgraded' });
        await flushAsync();
        assert.equal(
            vmEnv.ctx.TabManager.sshProfiles[0].encryptedPassword,
            'bGVnYWN5',
            'in-flight upgrade reply must not overwrite a profile whose endpoint changed',
        );
    }
});

// ── 8. Shared owner endpoint resolution & split profile isolation ───────────

test('resolveOwnerEndpoint isolates ad-hoc panes from container profile settings and keeps inherited profile bindings across reconnects', async () => {
    // Pure resolveOwnerEndpoint contract across tab, profile pane, ad-hoc pane, and empty-field pane
    {
        const tab = {
            host: 'container.example',
            port: 2222,
            user: 'container-user',
            sshProfileId: 'prof_container',
            _credId: 'cred_container',
        };
        assert.deepEqual(SshConnectOrchestrator.resolveOwnerEndpoint(tab, null), {
            host: 'container.example',
            port: 2222,
            username: 'container-user',
            credentialId: 'cred_container',
            profileId: 'prof_container',
        });

        const adhocPane = {
            _sshHost: 'adhoc.example',
            _sshPort: undefined,
            _sshUser: 'guest',
            _sshProfileId: null,
            _sshCredId: 'cred_adhoc',
        };
        assert.deepEqual(SshConnectOrchestrator.resolveOwnerEndpoint(tab, adhocPane), {
            host: 'adhoc.example',
            port: undefined,
            username: 'guest',
            credentialId: 'cred_adhoc',
            profileId: null,
        });

        const emptyPane = { _sshCredId: undefined };
        assert.deepEqual(SshConnectOrchestrator.resolveOwnerEndpoint(tab, emptyPane), {
            host: 'container.example',
            port: 2222,
            username: 'container-user',
            credentialId: 'cred_container',
            profileId: 'prof_container',
        });
    }

    // Empty-field pane inheriting tab.sshProfileId persists _sshProfileId so subsequent profile edits still follow
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            id: 'prof_inh',
            host: 'first.example',
            port: 22,
            username: 'ops',
            encryptedPassword: '',
            privateKeyPath: '',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_inh', null, '', {
            type: 'ssh', host: 'first.example', port: 22, user: 'ops',
            sshProfileId: 'prof_inh', connected: false,
        });
        const emptyPane = {
            id: 'p_empty_ssh',
            requestId: 'p_empty_ssh',
            type: 'ssh',
            connected: false,
            focused: true,
        };
        const sibling = {
            id: 'p_sib_local',
            requestId: 'p_sib_local',
            type: 'local',
            connected: true,
            focused: false,
            _command: 'pwsh.exe',
            _args: [],
        };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [emptyPane, sibling] };

        vmEnv.ctx._sshConnectWithCredentials(tab, emptyPane);
        await flushAsync();
        assert.equal(emptyPane._sshHost, 'first.example');
        assert.equal(emptyPane._sshProfileId, 'prof_inh', '_syncOwnerEndpoint preserves inherited profileId on the pane');
        vmEnv.connects()[0].resolve({ tabId: 'ssh_inh_1' });
        await flushAsync();

        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            id: 'prof_inh',
            host: 'second.example',
            port: 2202,
            username: 'ops',
            encryptedPassword: '',
            privateKeyPath: '',
        })];
        vmEnv.ctx.TabManager._reconnectPane(tab.id, emptyPane.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(emptyPane._sshHost, 'second.example', 'pane remains bound to profile after initial sync');
        assert.equal(emptyPane._sshPort, 2202);
        assert.equal(vmEnv.connects()[1].payload.profile.host, 'second.example');
        assert.equal(vmEnv.connects()[1].payload.profile.port, 2202);
    }

    // Ad-hoc pane inside profile-backed container ignores container clearOnConnect: false and container display name/host
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            id: 'prof_cont',
            name: 'Container Profile',
            host: 'container.example',
            clearOnConnect: false,
            encryptedPassword: '',
            privateKeyPath: '',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_adhoc_ui', null, '', {
            type: 'ssh', host: 'container.example', port: 22, user: 'ops',
            sshProfileId: 'prof_cont', connected: true,
        });
        const adhocPane = {
            id: 'p_adhoc_ui',
            requestId: 'p_adhoc_ui',
            type: 'ssh',
            name: '',
            connected: true,
            focused: true,
            tabId: 'ssh_adhoc_old',
            term: {
                _disposed: false,
                dispose() { this._disposed = true; },
                write() {},
                buffer: { active: { lines: [] } },
            },
            fitAddon: { fit() {} },
            _sshHost: 'adhoc-ui.example',
            _sshPort: 22,
            _sshUser: 'guest',
            _sshProfileId: null,
        };
        const sibling = {
            id: 'p_cont_sib',
            requestId: 'p_cont_sib',
            type: 'local',
            connected: true,
            focused: false,
            _command: 'pwsh.exe',
            _args: [],
        };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [adhocPane, sibling] };

        assert.equal(vmEnv.ctx._clearOnConnect(tab, adhocPane), true, 'ad-hoc pane keeps default clearOnConnect: true');
        assert.equal(vmEnv.ctx._sshDisplayName(tab, adhocPane), 'adhoc-ui.example', 'ad-hoc pane uses own host rather than container profile name or host');

        vmEnv.ctx.TabManager._reconnectPane(tab.id, adhocPane.id);
        assert.equal(adhocPane.term, null, 'reconnect disposes ad-hoc pane terminal instead of honoring container clearOnConnect: false');
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        const att = adhocPane._pendingAttempt;
        const toastsBefore = vmEnv.toasts.length;
        vmEnv.ctx.__emit('ssh-connected', { tabId: 'ssh_adhoc_new', rendererId: adhocPane.requestId, attemptId: att });
        vmEnv.connects()[0].resolve({ tabId: 'ssh_adhoc_new' });
        await flushAsync();

        const connectToast = vmEnv.toasts.slice(toastsBefore).find(t => !t.isError && t.msg.includes('SSH'));
        assert.ok(connectToast, 'ssh-connected emits toast');
        assert.equal(connectToast.msg.includes('adhoc-ui.example'), true, `expected ad-hoc host in toast, got: ${connectToast.msg}`);
        assert.equal(connectToast.msg.includes('Container Profile'), false, 'must not leak container profile name into ad-hoc pane toast');
        assert.equal(connectToast.msg.includes('container.example'), false, 'must not leak container host into ad-hoc pane toast');
    }

    // Ad-hoc pane at the exact same endpoint as container profile never triggers container legacy auth upgrade
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({
            id: 'prof_up_iso',
            name: 'Shared Container',
            host: 'shared.example',
            port: 22,
            username: 'guest',
            encryptedPassword: 'bGVnYWN5',
            privateKeyPath: '',
        })];
        const tab = wiredTab(vmEnv.ctx, 't_up_iso', null, '', {
            type: 'ssh', host: 'shared.example', port: 22, user: 'guest',
            sshProfileId: 'prof_up_iso', connected: true,
        });
        const adhocPane = {
            id: 'p_up_iso',
            requestId: 'p_up_iso',
            type: 'ssh',
            connected: true,
            focused: true,
            tabId: 'ssh_up_iso',
            _sshHost: 'shared.example',
            _sshPort: 22,
            _sshUser: 'guest',
            _sshProfileId: null,
        };
        const sibling = {
            id: 'p_up_sib',
            requestId: 'p_up_sib',
            type: 'local',
            connected: true,
            focused: false,
            _command: 'pwsh.exe',
            _args: [],
        };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [adhocPane, sibling] };

        vmEnv.ctx._upgradeStoredSshAuth(tab, adhocPane);
        await flushAsync();
        assert.equal(vmEnv.upgrades().length, 0, 'ad-hoc pane with matching host/port/user skips container profile auth upgrade');
    }

    // Second split from a credential-holding pane copies its endpoint via _newPaneData and registers cleanly without touching tab._credId
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ id: 'prof_sp2', host: 'sp2.example', encryptedPassword: 'dpapi:sp2-secret' })];
        const tab = wiredTab(vmEnv.ctx, 't_sp2', null, '', {
            type: 'ssh', host: 'sp2.example', port: 22, user: 'ops',
            sshProfileId: 'prof_sp2', _credId: null, connected: true,
        });
        const focused = {
            id: 'p_sp2_1',
            requestId: 'p_sp2_1',
            type: 'ssh',
            name: 'P1',
            connected: true,
            focused: true,
            tabId: 'ssh_sp2_1',
            _sshHost: 'sp2.example',
            _sshPort: 22,
            _sshUser: 'ops',
            _sshProfileId: 'prof_sp2',
            _sshCredId: 'cred_sp2_alive',
        };
        const sibling = {
            id: 'p_sp2_sib',
            requestId: 'p_sp2_sib',
            type: 'local',
            connected: true,
            focused: false,
            _command: 'pwsh.exe',
            _args: [],
        };
        tab.splitRoot = { orientation: 'h', ratios: [0.5, 0.5], children: [focused, sibling] };

        vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'b');
        await flushAsync();
        const third = vmEnv.ctx.getAllPanes(tab).find(p => p !== focused && p !== sibling);
        assert.ok(third, 'second split created third pane');
        assert.equal(focused._sshCredId, 'cred_sp2_alive', 'focused pane retains its live credential');
        assert.equal(third._sshCredId, 'cred_sp2_alive', '_newPaneData copies focused credential handle directly onto new split pane');
        assert.equal(tab._credId, null, 'container _credId remains null');
        assert.equal(vmEnv.revokes('cred_sp2_alive').length, 0, 'does not revoke credential still held by focused pane');
        assert.equal(vmEnv.regs().length, 1);
        vmEnv.regs()[0].resolve({ credId: 'cred_sp2_third' });
        await flushAsync();
        assert.equal(third._sshCredId, 'cred_sp2_third', 'new split pane rotates to its own fresh handle once registered');
        assert.equal(vmEnv.revokes('cred_sp2_alive').length, 0, 'focused pane still retains cred_sp2_alive after new pane rotates');
        assert.equal(vmEnv.connects().length, 1);
        assert.equal(vmEnv.connects()[0].payload.profile.credentialId, 'cred_sp2_third');
    }
});
