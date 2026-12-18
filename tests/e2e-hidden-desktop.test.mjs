import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { E2E_TMP_ROOT, registerExitCleanup } from '../scripts/e2e-isolation.mjs';
import {
  BACKGROUND_PROTOCOL_MARKER,
  HIDDEN_DESKTOP_PROTOCOL_MARKER,
  requireHiddenDesktopCapability,
} from '../scripts/e2e-background-capability.mjs';
import { BACKGROUND_CLOCK_DOMAIN } from '../scripts/e2e-background-policy.mjs';
import {
  OBSERVATION_MAX_AGE_MS,
  createHiddenDesktopName,
  createHiddenDesktopSession,
  validateHiddenDesktopName,
  validateHiddenDesktopStatus,
  withIsolatedTempEnv,
} from '../scripts/e2e-hidden-desktop.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const launcherSourcePath = join(repoRoot, 'scripts', 'e2e-hidden-desktop.cs');

function writeBinaryFixture(bytes) {
  mkdirSync(E2E_TMP_ROOT, { recursive: true });
  const directory = registerExitCleanup(mkdtempSync(join(E2E_TMP_ROOT, 'inert-hidden-cap-')));
  const executable = join(directory, 'fixture.exe');
  writeFileSync(executable, bytes);
  return executable;
}

test('createHiddenDesktopName and validateHiddenDesktopName accept valid scoped names and reject unsafe inputs', () => {
  const token = '11112222-3333-4444-5555-666677778888';
  const generated = createHiddenDesktopName(token);
  assert.equal(generated, 'ZTermE2E_11112222333344445555666677778888');
  assert.equal(validateHiddenDesktopName(generated), generated);
  assert.equal(validateHiddenDesktopName('ZTermE2E_abcdef012345'), 'ZTermE2E_abcdef012345');
  assert.equal(
    validateHiddenDesktopName('ZTermE2E_0123456789abcdef_0123456789-ABCDEF0123456789'),
    'ZTermE2E_0123456789abcdef_0123456789-ABCDEF0123456789',
  );

  for (const invalidName of [
    '',
    null,
    undefined,
    12345,
    'Default',
    'default',
    'DEFAULT',
    'Winlogon',
    'winlogon',
    'Disconnect',
    'disconnect',
    'ZTermE2E_',
    'ZTermE2E_short12345',
    'ztermE2E_1111222233334444',
    'WinSta0\\ZTermE2E_1111222233334444',
    'ZTermE2E_111122223333\\evil',
    'ZTermE2E_11112222 3333',
    'ZTermE2E_11112222"3333',
    'ZTermE2E_../111122223333',
    'ZTermE2E_11112222\n3333',
    'ZTermE2E_0123456789012345678901234567890123456789012345678',
  ]) {
    assert.throws(() => validateHiddenDesktopName(invalidName), `must reject desktop name: ${String(invalidName)}`);
  }

  for (const invalidToken of [
    '',
    null,
    undefined,
    '123456789ab',
    '../1111222233334444',
    'Default',
    'zzzzzzzz-1111-2222-3333-444455556666',
  ]) {
    assert.throws(() => createHiddenDesktopName(invalidToken), `must reject token: ${String(invalidToken)}`);
  }
});

test('validateHiddenDesktopStatus verifies identity, mode, protocol, phase, visibility, and freshness', () => {
  const now = 20000;
  const expected = {
    token: '11112222-3333-4444-5555-666677778888',
    pid: 4242,
    desktopName: 'ZTermE2E_11112222333344445555666677778888',
    hwnd: '0x1a2b',
  };
  const placed = {
    token: expected.token,
    pid: expected.pid,
    hwnd: expected.hwnd,
    desktopName: expected.desktopName,
    mode: 'hidden-desktop',
    clockDomain: BACKGROUND_CLOCK_DOMAIN,
    backgroundProtocol: HIDDEN_DESKTOP_PROTOCOL_MARKER,
    phase: 'placed',
    visible: false,
    minimized: false,
    checkedAt: now,
  };
  const shown = { ...placed, phase: 'shown', visible: true, minimized: false };

  // Valid placed, handshake shown, case-insensitive desktopName match, and steady-state minimize.
  assert.equal(validateHiddenDesktopStatus(placed, { ...expected, phase: 'placed' }, now), placed);
  assert.equal(
    validateHiddenDesktopStatus(shown, { ...expected, phase: 'shown', requireVisibleRestored: true }, now),
    shown,
  );
  assert.equal(
    validateHiddenDesktopStatus(
      { ...shown, desktopName: expected.desktopName.toLowerCase() },
      { ...expected, released: true },
      now,
    ).phase,
    'shown',
  );
  assert.doesNotThrow(() =>
    validateHiddenDesktopStatus({ ...shown, minimized: true }, { ...expected, released: true }, now),
  );
  assert.doesNotThrow(() =>
    validateHiddenDesktopStatus({ ...shown, visible: false }, { ...expected, released: true }, now),
  );

  // Handshake shown rejects hidden or minimized window.
  assert.throws(() =>
    validateHiddenDesktopStatus({ ...shown, visible: false }, { ...expected, phase: 'shown', requireVisibleRestored: true }, now),
  );
  assert.throws(() =>
    validateHiddenDesktopStatus({ ...shown, minimized: true }, { ...expected, phase: 'shown', requireVisibleRestored: true }, now),
  );

  // Freshness boundaries (1500ms max age + 1ms quantization tolerance).
  assert.doesNotThrow(() => validateHiddenDesktopStatus({ ...shown, checkedAt: now - OBSERVATION_MAX_AGE_MS }, { ...expected, released: true }, now));
  assert.doesNotThrow(() => validateHiddenDesktopStatus({ ...shown, checkedAt: now + 1 }, { ...expected, released: true }, now));
  for (const badCheckedAt of [now - OBSERVATION_MAX_AGE_MS - 1, now + 2, 0, -1, null, undefined, '20000']) {
    assert.throws(
      () => validateHiddenDesktopStatus({ ...shown, checkedAt: badCheckedAt }, { ...expected, released: true }, now),
      `must reject checkedAt=${String(badCheckedAt)}`,
    );
  }

  // Identity, protocol, mode, desktop, and phase mismatches fail closed.
  for (const mutation of [
    { desktopName: 'Default' },
    { desktopName: 'ZTermE2E_99999999999999999999999999999999' },
    { token: 'old-token' },
    { pid: 9999 },
    { hwnd: '0x0' },
    { hwnd: '0x9999' },
    { hwnd: 'not-hex' },
    { mode: 'virtual-desktop' },
    { mode: undefined },
    { backgroundProtocol: BACKGROUND_PROTOCOL_MARKER },
    { backgroundProtocol: undefined },
    { clockDomain: 'unix-ms' },
    { phase: 'placed' },
    { phase: 'showing' },
    { visible: null },
    { minimized: 'false' },
  ]) {
    assert.throws(
      () => validateHiddenDesktopStatus({ ...shown, ...mutation }, { ...expected, released: true }, now),
      `must reject mutation ${JSON.stringify(mutation)}`,
    );
  }

  // phase === 'failed' surfaces the native error message.
  assert.throws(
    () => validateHiddenDesktopStatus({ ...shown, phase: 'failed', error: 'refusing to run on Default' }, { ...expected, released: true }, now),
    /refusing to run on Default/,
  );
  assert.throws(
    () => validateHiddenDesktopStatus({ ...shown, phase: 'failed' }, { ...expected, released: true }, now),
    /Hidden-desktop background host failed/,
  );
});

test('requireHiddenDesktopCapability scans across chunk boundaries and rejects legacy or missing markers', async () => {
  const marker = Buffer.from(HIDDEN_DESKTOP_PROTOCOL_MARKER);
  const acrossBoundary = writeBinaryFixture(Buffer.concat([Buffer.alloc(64 * 1024 - 9), marker, Buffer.alloc(64)]));
  await assert.doesNotReject(requireHiddenDesktopCapability(acrossBoundary));

  for (const unsupported of [
    Buffer.alloc(0),
    Buffer.from('inert binary without protocol marker'),
    Buffer.from(BACKGROUND_PROTOCOL_MARKER),
    Buffer.from(HIDDEN_DESKTOP_PROTOCOL_MARKER.replace('_V1_', '_V0_')),
  ]) {
    await assert.rejects(
      requireHiddenDesktopCapability(writeBinaryFixture(unsupported)),
      /Rebuild with npm run build:release/,
    );
  }
});

test('e2e-hidden-desktop.cs never calls SwitchDesktop and enforces isolated launcher invariants', () => {
  const source = readFileSync(launcherSourcePath, 'utf8');
  assert.doesNotMatch(source, /\bSwitchDesktop\b/, 'hidden-desktop launcher must never call or import SwitchDesktop');
  assert.match(source, /\bCreateDesktopW\b/);
  assert.match(source, /\bCloseDesktop\b/);
  assert.match(source, /\bJOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE\b/);
  assert.match(source, /\bCREATE_SUSPENDED\b/);
  assert.match(source, /"ZTermE2E_"/);
  assert.match(source, /"Default"/);
  assert.match(source, /"Winlogon"/);
  assert.match(source, /"Disconnect"/);
  assert.match(source, /Console\.OutputEncoding\s*=\s*new UTF8Encoding\(false\)/);
  assert.match(source, /c < 0x20 \|\| c > 0x7e/);

  for (const script of ['scripts/e2e-check.mjs', 'scripts/e2e-webgl-context-recovery.mjs']) {
    const content = readFileSync(join(repoRoot, script), 'utf8');
    assert.match(content, /createHiddenDesktopSession/, `${script} must use shared createHiddenDesktopSession`);
    assert.match(content, /requireHiddenDesktopCapability/, `${script} must check hidden-desktop capability`);
    assert.doesNotMatch(content, /e2e-vdesktop-move\.cs/, `${script} must not duplicate legacy desktop observer wiring`);
  }
});

test('e2e-hidden-desktop.cs compiles cleanly and rejects reserved desktop names', { skip: process.platform !== 'win32' }, () => {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const csc = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find(existsSync);
  assert.ok(csc, 'csc.exe must be available on Windows');
  mkdirSync(E2E_TMP_ROOT, { recursive: true });
  const dir = registerExitCleanup(mkdtempSync(join(E2E_TMP_ROOT, 'inert-hidden-launcher-')));
  const out = join(dir, 'e2e-hidden-desktop.exe');
  execFileSync(csc, ['/nologo', '/target:exe', '/platform:x64', '/out:' + out, launcherSourcePath], {
    stdio: 'pipe',
    timeout: 60000,
    windowsHide: true,
    cwd: dir,
    env: withIsolatedTempEnv(process.env, dir),
  });
  assert.equal(existsSync(out), true);

  let rejected = null;
  try {
    execFileSync(out, ['Default', out, dir, String(process.pid)], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 10000,
      windowsHide: true,
    });
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected, 'launcher must reject Default desktop name');
  const parsed = JSON.parse(String(rejected.stdout || '').trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /invalid hidden desktop name/i);
});

function createSandboxFixture() {
  mkdirSync(E2E_TMP_ROOT, { recursive: true });
  const directory = registerExitCleanup(mkdtempSync(join(E2E_TMP_ROOT, 'inert-hidden-session-')));
  const appData = join(directory, 'appdata');
  const localAppData = join(directory, 'localappdata');
  mkdirSync(appData);
  mkdirSync(localAppData);
  const exe = join(directory, 'zterm.exe');
  writeFileSync(exe, Buffer.from(HIDDEN_DESKTOP_PROTOCOL_MARKER));
  return { directory, exe, appData, localAppData };
}

function createFakeLauncher({ onStop } = {}) {
  const stdout = Object.assign(new EventEmitter(), {
    encoding: null,
    setEncoding(enc) { this.encoding = enc; },
  });
  const stderr = Object.assign(new EventEmitter(), {
    encoding: null,
    setEncoding(enc) { this.encoding = enc; },
  });
  const writes = [];
  const stdin = Object.assign(new EventEmitter(), {
    writable: true,
    writableEnded: false,
    destroyed: false,
    write(text) {
      writes.push(String(text));
      if (String(text).trim() === 'stop') onStop?.(launcher);
      return true;
    },
    end() {
      this.writableEnded = true;
      this.writable = false;
    },
  });
  let killCalls = 0;
  const launcher = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null,
    signalCode: null,
    writes,
    get killCalls() { return killCalls; },
    kill() {
      killCalls += 1;
      return true;
    },
    emitLine(obj) {
      stdout.emit('data', JSON.stringify(obj) + '\n');
    },
    finish(code = 0, signal = null) {
      if (this.exitCode !== null || this.signalCode !== null) return;
      this.exitCode = code;
      this.signalCode = signal;
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    },
  });
  return launcher;
}

function writeStatusFixture(statusPath, { token, pid, hwnd, desktopName, phase, visible, minimized, checkedAt, error }) {
  const payload = {
    token,
    pid,
    hwnd,
    desktopName,
    mode: 'hidden-desktop',
    clockDomain: BACKGROUND_CLOCK_DOMAIN,
    backgroundProtocol: HIDDEN_DESKTOP_PROTOCOL_MARKER,
    phase,
    visible,
    minimized,
    checkedAt,
  };
  if (error !== undefined) payload.error = error;
  writeFileSync(statusPath, JSON.stringify(payload), 'utf8');
}

test('withIsolatedTempEnv strips case-variant temp variables before pinning sandbox directory', () => {
  const env = withIsolatedTempEnv({ Temp: 'C:\\Temp', tmp: 'C:\\Tmp', TMPDIR: 'C:\\Old', KEEP: '1' }, 'D:\\Sandbox');
  assert.equal(env.TEMP, 'D:\\Sandbox');
  assert.equal(env.TMP, 'D:\\Sandbox');
  assert.equal(env.TMPDIR, 'D:\\Sandbox');
  assert.equal(env.Temp, undefined);
  assert.equal(env.tmp, undefined);
  assert.equal(env.KEEP, '1');
});

test('createHiddenDesktopSession completes placed->lease->release->shown handshake, stops cleanly, and supports multi-cycle restart', async () => {
  const sandbox = createSandboxFixture();
  const clockNow = 50000;
  let nextPid = 4100;
  const spawned = [];
  const runtimeCleanups = [];

  const session = createHiddenDesktopSession({
    sandbox,
    resolveLauncher: () => join(sandbox.directory, 'fake-launcher.exe'),
    probePorts: () => [],
    now: () => clockNow,
    leaseIntervalMs: 30,
    statusPollMs: 10,
    phaseTimeoutMs: 2000,
    killRuntime: request => {
      runtimeCleanups.push({ ...request, childSnapshot: request.child ? { ...request.child } : null });
      return true;
    },
    spawnProcess: (_cmd, args, options) => {
      const desktopName = args[0];
      const policyPath = options.env.ZTERM_E2E_BACKGROUND_POLICY;
      const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
      const statusPath = join(sandbox.directory, `background-${policy.token}.status.json`);
      const leasePath = join(sandbox.directory, `background-${policy.token}.lease.json`);
      const releasePath = join(sandbox.directory, `background-${policy.token}.release.json`);
      const pid = ++nextPid;
      const hwnd = `0x${(0x2000 + spawned.length).toString(16)}`;
      const launcher = createFakeLauncher({
        onStop: self => {
          queueMicrotask(() => {
            self.emitLine({ closed: true, deskClosed: true, childExitCode: 0 });
            self.finish(0, null);
          });
        },
      });
      spawned.push({ desktopName, policy, statusPath, leasePath, releasePath, pid, hwnd, launcher });
      queueMicrotask(() => {
        launcher.emitLine({
          ok: true,
          pid,
          desktopName,
          clockDomain: BACKGROUND_CLOCK_DOMAIN,
          startedAt: clockNow,
        });
        writeStatusFixture(statusPath, {
          token: policy.token, pid, hwnd, desktopName,
          phase: 'placed', visible: false, minimized: false, checkedAt: clockNow,
        });
        const releaseCheck = setInterval(() => {
          if (!existsSync(releasePath) || !existsSync(leasePath)) return;
          clearInterval(releaseCheck);
          writeStatusFixture(statusPath, {
            token: policy.token, pid, hwnd, desktopName,
            phase: 'shown', visible: true, minimized: false, checkedAt: clockNow,
          });
        }, 10);
      });
      return launcher;
    },
  });

  // Cycle 1
  const run1 = await session.start({ exe: sandbox.exe, launchPort: 9322, udf: join(sandbox.directory, 'udf-1') });
  assert.equal(run1.pid, 4101);
  assert.equal(run1.hwnd, '0x2000');
  assert.equal(spawned[0].launcher.stdout.encoding, 'utf8');
  assert.equal(spawned[0].launcher.stderr.encoding, 'utf8');
  assert.equal(existsSync(spawned[0].leasePath), true);
  assert.equal(existsSync(spawned[0].releasePath), true);
  assert.equal(session.assertHealthy().phase, 'shown');
  assert.equal(await session.stopLauncher(), true);
  assert.equal(existsSync(spawned[0].leasePath), false, 'lease file must be withdrawn on stop');
  assert.equal(run1.abortController.signal.aborted, true);
  assert.equal(session.cleanOwnedRuntime(), true);
  assert.equal(runtimeCleanups[0].childSnapshot.exitCode, 0);

  // Cycle 2 (restart)
  const run2 = await session.start({ exe: sandbox.exe, launchPort: 9323, udf: join(sandbox.directory, 'udf-2') });
  assert.equal(run2.pid, 4102);
  assert.notEqual(run2.token, run1.token);
  assert.notEqual(run2.desktopName, run1.desktopName);
  assert.equal(await session.stopLauncher(), true);
  assert.equal(session.cleanOwnedRuntime(), true);
  assert.equal(spawned.length, 2);
});

test('createHiddenDesktopSession handles early launcher failure and async stdin EPIPE without uncaught errors', async () => {
  const sandbox = createSandboxFixture();
  const failures = [];
  let launcherRef = null;

  const session = createHiddenDesktopSession({
    sandbox,
    resolveLauncher: () => join(sandbox.directory, 'fake-launcher.exe'),
    probePorts: () => [],
    onFailure: error => failures.push(error),
    spawnProcess: () => {
      const launcher = createFakeLauncher();
      launcherRef = launcher;
      queueMicrotask(() => {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        launcher.stdin.emit('error', epipe);
        launcher.emitLine({ ok: false, error: 'CreateDesktopW access denied' });
        launcher.finish(3, null);
      });
      return launcher;
    },
  });

  await assert.rejects(
    session.start({ exe: sandbox.exe, launchPort: 9332, udf: join(sandbox.directory, 'udf-1') }),
    /CreateDesktopW access denied/,
  );
  // Emit a late async EPIPE after teardown too; it must stay handled.
  assert.doesNotThrow(() => {
    launcherRef.stdin.emit('error', Object.assign(new Error('late EPIPE'), { code: 'EPIPE' }));
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /CreateDesktopW access denied/);
  assert.equal(await session.stopLauncher(), true);
});

test('createHiddenDesktopSession closes timers, lease, abortController, and launcher on midway failure with default onFailure', async () => {
  for (const mode of ['native-failed', 'shown-timeout']) {
    const sandbox = createSandboxFixture();
    const clockNow = 60000;
    let leasePath = null;
    let launcherRef = null;

    const session = createHiddenDesktopSession({
      sandbox,
      resolveLauncher: () => join(sandbox.directory, 'fake-launcher.exe'),
      probePorts: () => [],
      now: () => clockNow,
      leaseIntervalMs: 25,
      statusPollMs: 10,
      phaseTimeoutMs: 120,
      spawnProcess: (_cmd, args, options) => {
        const desktopName = args[0];
        const policy = JSON.parse(readFileSync(options.env.ZTERM_E2E_BACKGROUND_POLICY, 'utf8'));
        const statusPath = join(sandbox.directory, `background-${policy.token}.status.json`);
        leasePath = join(sandbox.directory, `background-${policy.token}.lease.json`);
        const releasePath = join(sandbox.directory, `background-${policy.token}.release.json`);
        const pid = 5100;
        const hwnd = '0x3333';
        const launcher = createFakeLauncher({
          onStop: self => {
            queueMicrotask(() => {
              self.emitLine({ closed: true, deskClosed: true, childExitCode: 1 });
              self.finish(0, null);
            });
          },
        });
        launcherRef = launcher;
        queueMicrotask(() => {
          launcher.emitLine({
            ok: true, pid, desktopName, clockDomain: BACKGROUND_CLOCK_DOMAIN, startedAt: clockNow,
          });
          writeStatusFixture(statusPath, {
            token: policy.token, pid, hwnd, desktopName,
            phase: 'placed', visible: false, minimized: false, checkedAt: clockNow,
          });
          if (mode === 'native-failed') {
            const poll = setInterval(() => {
              if (!existsSync(releasePath)) return;
              clearInterval(poll);
              writeStatusFixture(statusPath, {
                token: policy.token, pid, hwnd, desktopName,
                phase: 'failed', visible: false, minimized: false, checkedAt: clockNow,
                error: 'hidden-desktop show dispatch timed out',
              });
            }, 10);
          }
        });
        return launcher;
      },
    });

    await assert.rejects(
      session.start({ exe: sandbox.exe, launchPort: 9342, udf: join(sandbox.directory, 'udf-1') }),
      mode === 'native-failed' ? /hidden-desktop show dispatch timed out/ : /timed out waiting for shown/,
    );
    assert.equal(await session.stopLauncher(), true, mode);
    assert.equal(existsSync(leasePath), false, `${mode}: lease file must be deleted`);
    assert.ok(launcherRef.writes.some(w => w.trim() === 'stop'), `${mode}: launcher must receive stop`);
    // Wait past several leaseIntervalMs ticks to confirm the interval was cleared and never re-creates leasePath.
    await sleep(80);
    assert.equal(existsSync(leasePath), false, `${mode}: cleared timer must not recreate lease`);
  }

  // Also verify steady-state 250ms lease-renewal failure with default onFailure
  // aborts abortController, withdraws lease, clears interval, and stops launcher.
  const sandbox = createSandboxFixture();
  let clockNow = 65000;
  let leasePath = null;
  let launcherRef = null;
  const session = createHiddenDesktopSession({
    sandbox,
    resolveLauncher: () => join(sandbox.directory, 'fake-launcher.exe'),
    probePorts: () => [],
    now: () => clockNow,
    leaseIntervalMs: 25,
    statusPollMs: 10,
    phaseTimeoutMs: 2000,
    spawnProcess: (_cmd, args, options) => {
      const desktopName = args[0];
      const policy = JSON.parse(readFileSync(options.env.ZTERM_E2E_BACKGROUND_POLICY, 'utf8'));
      const statusPath = join(sandbox.directory, `background-${policy.token}.status.json`);
      leasePath = join(sandbox.directory, `background-${policy.token}.lease.json`);
      const releasePath = join(sandbox.directory, `background-${policy.token}.release.json`);
      const launcher = createFakeLauncher({
        onStop: self => {
          queueMicrotask(() => {
            self.emitLine({ closed: true, deskClosed: true, childExitCode: 0 });
            self.finish(0, null);
          });
        },
      });
      launcherRef = launcher;
      queueMicrotask(() => {
        launcher.emitLine({
          ok: true, pid: 5200, desktopName, clockDomain: BACKGROUND_CLOCK_DOMAIN, startedAt: clockNow,
        });
        writeStatusFixture(statusPath, {
          token: policy.token, pid: 5200, hwnd: '0x3456', desktopName,
          phase: 'placed', visible: false, minimized: false, checkedAt: clockNow,
        });
        const poll = setInterval(() => {
          if (!existsSync(releasePath)) return;
          clearInterval(poll);
          writeStatusFixture(statusPath, {
            token: policy.token, pid: 5200, hwnd: '0x3456', desktopName,
            phase: 'shown', visible: true, minimized: false, checkedAt: clockNow,
          });
        }, 10);
      });
      return launcher;
    },
  });
  const started = await session.start({ exe: sandbox.exe, launchPort: 9343, udf: join(sandbox.directory, 'udf-2') });
  assert.equal(started.abortController.signal.aborted, false);
  // Advance clock past OBSERVATION_MAX_AGE_MS so the next renewal tick fails.
  clockNow += OBSERVATION_MAX_AGE_MS + 100;
  await sleep(60);
  assert.equal(started.abortController.signal.aborted, true, 'renewal failure must abort abortController');
  assert.equal(existsSync(leasePath), false, 'renewal failure must delete leasePath');
  assert.ok(launcherRef.writes.some(w => w.trim() === 'stop'), 'renewal failure must stop launcher');
  assert.equal(await session.stopLauncher(), true);
  await sleep(60);
  assert.equal(existsSync(leasePath), false, 'cleared renewal interval must not recreate leasePath');
});

test('createHiddenDesktopSession preserves null hostHandle.exitCode when childExitCode is null and reports deskClosed=false', async () => {
  const sandbox = createSandboxFixture();
  const clockNow = 70000;
  let observedKillRequest = null;

  const session = createHiddenDesktopSession({
    sandbox,
    resolveLauncher: () => join(sandbox.directory, 'fake-launcher.exe'),
    probePorts: () => [],
    now: () => clockNow,
    leaseIntervalMs: 30,
    statusPollMs: 10,
    phaseTimeoutMs: 2000,
    killRuntime: request => {
      observedKillRequest = {
        ...request,
        childSnapshot: request.child ? { ...request.child } : null,
      };
      return true;
    },
    spawnProcess: (_cmd, args, options) => {
      const desktopName = args[0];
      const policy = JSON.parse(readFileSync(options.env.ZTERM_E2E_BACKGROUND_POLICY, 'utf8'));
      const statusPath = join(sandbox.directory, `background-${policy.token}.status.json`);
      const releasePath = join(sandbox.directory, `background-${policy.token}.release.json`);
      const pid = 6100;
      const hwnd = '0x4444';
      const launcher = createFakeLauncher({
        onStop: self => {
          queueMicrotask(() => {
            // Simulate a launcher teardown where the child process exit code
            // could not be observed and CloseDesktop failed.
            self.emitLine({ closed: true, deskClosed: false, childExitCode: null });
            self.finish(0, null);
          });
        },
      });
      queueMicrotask(() => {
        launcher.emitLine({
          ok: true, pid, desktopName, clockDomain: BACKGROUND_CLOCK_DOMAIN, startedAt: clockNow,
        });
        writeStatusFixture(statusPath, {
          token: policy.token, pid, hwnd, desktopName,
          phase: 'placed', visible: false, minimized: false, checkedAt: clockNow,
        });
        const poll = setInterval(() => {
          if (!existsSync(releasePath)) return;
          clearInterval(poll);
          writeStatusFixture(statusPath, {
            token: policy.token, pid, hwnd, desktopName,
            phase: 'shown', visible: true, minimized: false, checkedAt: clockNow,
          });
        }, 10);
      });
      return launcher;
    },
  });

  const started = await session.start({ exe: sandbox.exe, launchPort: 9352, udf: join(sandbox.directory, 'udf-1') });
  const stopResult = await session.stopLauncher();
  assert.notEqual(stopResult, true);
  assert.equal(stopResult.ok, false);
  assert.match(stopResult.reasons.join('; '), /failed to close cleanly/);
  assert.equal(started.hostHandle.exitCode, null, 'hostHandle.exitCode must not be fabricated when childExitCode is null');
  assert.equal(started.hostHandle.signalCode, null);

  assert.equal(session.cleanOwnedRuntime(), true);
  assert.equal(observedKillRequest.childSnapshot.pid, 6100);
  assert.equal(observedKillRequest.childSnapshot.exitCode, null, 'live hostHandle must be passed to killRuntime for OS verification');
});
