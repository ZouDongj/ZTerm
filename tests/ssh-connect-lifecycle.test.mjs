// End-to-end R1B renderer lifecycle tests for SSH connect snapshots,
// single-point credential registration, endpoint-change blocking, and unified
// dual-arrival failure handling. Loads REAL ssh-attempts.js,
// ssh-connect-orchestrator.js, ssh-display.js, tab-serialize.js, tabs.js,
// ipc.js, and ssh.js in one VM.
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
    ctx._closeSessionSelector = () => {};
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
    for (const f of ['tab-serialize.js', 'session-items.js', 'ssh-display.js', 'ssh.js']) {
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
    for (const consumer of ['tabs.js', 'ipc.js', 'ssh.js']) {
        assert.ok(idxOf(consumer) > orchIdx, `ssh-connect-orchestrator.js loads before ${consumer}`);
    }
});

test('orchestrator pure invariants: endpoint matching, frozen scripts, and error classification', () => {
    assert.equal(SshConnectOrchestrator.normalizePort('2222'), 2222);
    assert.equal(SshConnectOrchestrator.normalizePort(0), 22);
    assert.equal(SshConnectOrchestrator.normalizePort('99999'), 22);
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
    assert.equal(portOnlySaved.blocked, true, 'port-only mismatch in saved restore entry must fail closed');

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

// ── 3. Endpoint-change refusal across all 7 SSH paths ───────────────────────

test('endpoint change (host/port/username) blocks credentials & connect across reconnect, split, clone, retry, and restore', async () => {
    // A. reconnectTab (mutating host, port, and username separately)
    for (const [label, mutation] of [
        ['host changed', { host: 'other.example' }],
        ['port changed', { port: 2222 }],
        ['username changed', { username: 'other_user' }],
    ]) {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile();
        vmEnv.ctx.TabManager.sshProfiles = [prof];
        const tab = wiredTab(vmEnv.ctx, 't_rc_' + label, 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: prof.id, _credId: 'cred_old', connected: false,
        });
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile(mutation)];

        vmEnv.ctx.TabManager.reconnectTab(tab.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();

        assert.equal(vmEnv.regs().length, 0, `reconnectTab (${label}): zero register-credential`);
        assert.equal(vmEnv.connects().length, 0, `reconnectTab (${label}): zero ssh-connect`);
        assert.equal(tab.connected, false);
        assert.equal(tab._sshErrored, true);
        assert.ok(termText(tab.term).includes('SSH Error'), `reconnectTab (${label}): error written to terminal`);
        assert.ok(vmEnv.toasts.some(t => t.isError && t.msg.includes(SshConnectOrchestrator.ENDPOINT_MISMATCH_MSG)));

        // Advance well past all retry backoff windows -> zero automatic retries.
        vmEnv.ctx.__tq.advance(20000);
        await flushAsync();
        assert.equal(vmEnv.connects().length, 0, `reconnectTab (${label}): zero auto-retries`);
    }

    // B. _reconnectPane
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile()];
        const tab = wiredTab(vmEnv.ctx, 't_sp_rc', 'ssh_A', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_old', connected: true,
        });
        vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'r');
        const p1 = vmEnv.ctx.getAllPanes(tab)[0];
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'moved.example' })];
        const regsBefore = vmEnv.regs().length;
        const connectsBefore = vmEnv.connects().length;

        vmEnv.ctx.TabManager._reconnectPane(tab.id, p1.id);
        vmEnv.ctx.__tq.advance(500);
        await flushAsync();
        assert.equal(vmEnv.regs().length, regsBefore, '_reconnectPane: zero register-credential');
        assert.equal(vmEnv.connects().length, connectsBefore, '_reconnectPane: zero ssh-connect');
        assert.equal(p1.connected, false);
        assert.equal(p1._sshErrored, true);
        assert.ok(termText(p1.term).includes('SSH Error'));
    }

    // C. addPaneRelativeTo split after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'edited.example' })];
        const tab = wiredTab(vmEnv.ctx, 't_split_blk', 'ssh_A', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_old', connected: true,
        });

        vmEnv.ctx.TabManager.addPaneRelativeTo(tab, 'b');
        await flushAsync();
        const newPane = vmEnv.ctx.getAllPanes(tab)[1];
        assert.equal(vmEnv.regs().length, 0, 'split: zero register-credential on mismatch');
        assert.equal(vmEnv.connects().length, 0, 'split: zero ssh-connect on mismatch');
        assert.equal(newPane.connected, false);
        assert.equal(newPane._sshErrored, true);
        assert.equal(newPane._sessionFailed, true);
    }

    // D. cloneTab after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ port: 2202 })];
        const src = wiredTab(vmEnv.ctx, 't_clone_src', 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops',
            sshProfileId: 'prof_1', _credId: 'cred_old', connected: true,
        });

        const cloneId = vmEnv.ctx.TabManager.cloneTab(src.id);
        await flushAsync();
        const cloned = vmEnv.ctx.TabManager.tabs.find(t => t.id === cloneId);
        assert.ok(cloned, 'cloned tab created');
        assert.equal(vmEnv.regs().length, 0, 'cloneTab: zero register-credential');
        assert.equal(vmEnv.connects().length, 0, 'cloneTab: zero ssh-connect');
        assert.equal(cloned.connected, false);
        assert.equal(cloned._sshErrored, true);
    }

    // E. Single-tab init restore after profile endpoint edited
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.init();
        const profilesFn = vmEnv.onceHandlers.get('profiles');
        assert.ok(profilesFn);
        await profilesFn({}, {
            profiles: [],
            sshProfiles: [makeProfile({ username: 'admin' })],
            lastTabs: [{ name: 'Prod Box', type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1' }],
        });
        await flushAsync();
        const tab = vmEnv.ctx.TabManager.tabs.find(t => t.type === 'ssh');
        assert.equal(vmEnv.regs().length, 0, 'single-tab restore: zero register-credential');
        assert.equal(vmEnv.connects().length, 0, 'single-tab restore: zero ssh-connect');
        assert.equal(tab.connected, false);
        assert.equal(tab._sshErrored, true);
        assert.equal(tab._sessionFailed, true);
        assert.ok(vmEnv.toasts.some(t => t.isError && t.msg.includes(SshConnectOrchestrator.ENDPOINT_MISMATCH_MSG)));
    }

    // F. Single-tab restore without saved port (defaults to 22) blocks when profile port changed to 2222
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
        assert.equal(vmEnv.regs().length, 0, 'legacy-port restore mismatch: zero register-credential');
        assert.equal(vmEnv.connects().length, 0, 'legacy-port restore mismatch: zero ssh-connect');
        assert.equal(tab.connected, false);
        assert.equal(tab._sshErrored, true);
        assert.ok(vmEnv.toasts.some(t => t.isError && t.msg.includes(SshConnectOrchestrator.ENDPOINT_MISMATCH_MSG)));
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
        assert.equal(vmEnv.regs().length, 0, 'split restore: zero register-credential');
        assert.equal(vmEnv.connects().length, 0, 'split restore: zero ssh-connect');
        assert.equal(p1.connected, false);
        assert.equal(p1._sshErrored, true);
        assert.equal(p1._sessionFailed, true);
    }

    // H. Handshake auto-retry backoff interrupted by profile endpoint edit
    {
        const vmEnv = loadLifecycleVm();
        const prof = makeProfile({ encryptedPassword: '', privateKeyPath: '' });
        vmEnv.ctx.TabManager.sshProfiles = [prof];
        vmEnv.ctx.connectSSHProfile(prof.id);
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1);
        const tab = vmEnv.ctx.TabManager.tabs[0];
        const att1 = tab._pendingAttempt;

        vmEnv.ctx.__emit('ssh-error', {
            tabId: null, attemptId: att1,
            error: 'SSH connect (tcp/handshake 10.0.0.10:22): connection refused', retryable: true,
        });
        vmEnv.connects()[0].reject(new Error('SSH connect (tcp/handshake 10.0.0.10:22): connection refused'));
        await flushAsync();
        assert.equal(tab._sshRetried, 1);

        // User edits profile host during 2s backoff: scheduled retry must abort safely.
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'new-target.example', encryptedPassword: '', privateKeyPath: '' })];
        vmEnv.ctx.__tq.advance(2100);
        await flushAsync();
        assert.equal(vmEnv.connects().length, 1, 'auto-retry aborts when endpoint changed during backoff');
        assert.equal(tab._sshErrored, true);
        assert.ok(termText(tab.term).includes(SshConnectOrchestrator.ENDPOINT_MISMATCH_MSG));
    }

    // I. Degraded _restoreSplitTab (empty split tree -> !tab.splitRoot) blocks endpoint mismatch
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
        assert.equal(vmEnv.regs().length, 0, 'degraded split restore: zero register-credential on mismatch');
        assert.equal(vmEnv.connects().length, 0, 'degraded split restore: zero ssh-connect on mismatch');
        assert.equal(tab.connected, false);
        assert.equal(tab._sshErrored, true);
        assert.equal(tab._sessionFailed, true);
        assert.ok(vmEnv.toasts.some(t => t.isError && t.msg.includes(SshConnectOrchestrator.ENDPOINT_MISMATCH_MSG)));
    }

    // J. _cloneSplitTab blocks panes whose bound profile endpoint changed
    {
        const vmEnv = loadLifecycleVm();
        vmEnv.ctx.TabManager.sshProfiles = [makeProfile({ host: 'retargeted.example', encryptedPassword: '', privateKeyPath: '' })];
        const src = wiredTab(vmEnv.ctx, 't_sp_clone_src', 'ssh_live', '', {
            type: 'ssh', host: '10.0.0.10', port: 22, user: 'ops', sshProfileId: 'prof_1', connected: true,
        });
        vmEnv.ctx.TabManager.addPaneRelativeTo(src, 'b');
        const cloneId = vmEnv.ctx.TabManager.cloneTab(src.id);
        await flushAsync();
        const cloned = vmEnv.ctx.TabManager.tabs.find(t => t.id === cloneId);
        assert.ok(cloned && cloned.splitRoot, 'split clone created');
        assert.equal(vmEnv.regs().length, 0);
        assert.equal(vmEnv.connects().length, 0, 'split clone with changed endpoint never calls ssh-connect');
        for (const p of vmEnv.ctx.getAllPanes(cloned)) {
            assert.equal(p.connected, false);
            assert.equal(p._sshErrored, true);
        }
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

    // Split restore symmetry: ad-hoc passwordless SSH pane & deleted-profile empty-_sshHost pane stay idle (never auto-connect or fall back to tab.host).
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
        assert.equal(deletedProfPane.connected, false);
        assert.ok(!deletedProfPane._sshErrored, 'deleted-profile pane with empty _sshHost must not spuriously error via tab.host');
        assert.equal(vmEnv.toasts.filter(t => t.isError).length, 0);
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
