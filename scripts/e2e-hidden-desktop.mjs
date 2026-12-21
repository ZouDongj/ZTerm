import { spawn, execFileSync, execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  BACKGROUND_CLOCK_DOMAIN,
  awaitExitWithStallSafeTimeout,
  backgroundNow,
  createBackgroundLease,
  readHostProcessDiagnostic,
} from './e2e-background-policy.mjs';
import {
  HIDDEN_DESKTOP_PROTOCOL_MARKER,
  requireHiddenDesktopCapability,
} from './e2e-background-capability.mjs';
import { writeBackgroundJson } from './e2e-background-json.mjs';
import { killOwnedRuntime, probeDebugPortRange } from './e2e-isolation.mjs';
import { connectVerifiedEndpoint } from './e2e-ownership.mjs';

export const HIDDEN_DESKTOP_NAME_PREFIX = 'ZTermE2E_';
export const OBSERVATION_MAX_AGE_MS = 1500;
export { HIDDEN_DESKTOP_PROTOCOL_MARKER };

const DEFAULT_SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HIDDEN_DESKTOP_NAME_RE = /^ZTermE2E_[A-Za-z0-9_-]{12,48}$/;
const RESERVED_DESKTOP_NAMES = new Set(['default', 'winlogon', 'disconnect']);
const HWND_RE = /^0x[0-9a-f]{1,16}$/i;
const STATUS_READ_RETRY_LIMIT_MS = 50;
const STATUS_POLL_MS = 50;
const LAUNCHER_START_TIMEOUT_MS = 15000;
const PHASE_WAIT_TIMEOUT_MS = 25000;
const LEASE_RENEW_INTERVAL_MS = 250;
const GRACEFUL_STOP_TIMEOUT_MS = 8000;
const FORCE_KILL_TIMEOUT_MS = 2000;
const MAX_STDOUT_BUFFER = 65536;
const MAX_STDERR_BUFFER = 16384;
const retryWait = new Int32Array(new SharedArrayBuffer(4));

export function validateHiddenDesktopName(name) {
  if (typeof name !== 'string' || !name) {
    throw new Error('Hidden desktop name must be a non-empty string');
  }
  if (RESERVED_DESKTOP_NAMES.has(name.toLowerCase())) {
    throw new Error(`Refusing reserved system desktop name: ${name}`);
  }
  if (!HIDDEN_DESKTOP_NAME_RE.test(name)) {
    throw new Error(`Invalid hidden desktop name: ${name}`);
  }
  return name;
}

export function createHiddenDesktopName(token) {
  if (typeof token !== 'string' || !/^[0-9a-f-]+$/i.test(token)) {
    throw new Error('Invalid hidden desktop token');
  }
  const hex = token.replace(/[^0-9a-f]/gi, '').slice(0, 32);
  if (hex.length < 12) {
    throw new Error('Hidden desktop token must provide at least 12 hexadecimal characters');
  }
  return validateHiddenDesktopName(HIDDEN_DESKTOP_NAME_PREFIX + hex);
}

export function validateHiddenDesktopStatus(status, expected, now = backgroundNow()) {
  if (status?.phase === 'failed') {
    throw new Error(
      typeof status.error === 'string' && status.error
        ? status.error
        : 'Hidden-desktop background host failed',
    );
  }
  if (!status || typeof status !== 'object' || !expected || typeof expected !== 'object') {
    throw new Error('Fresh hidden-desktop host proof is unavailable');
  }
  const expectedDesktop = validateHiddenDesktopName(expected.desktopName);
  if (typeof status.desktopName !== 'string'
      || !status.desktopName
      || RESERVED_DESKTOP_NAMES.has(status.desktopName.toLowerCase())
      || status.desktopName.toLowerCase() !== expectedDesktop.toLowerCase()
      || status.clockDomain !== BACKGROUND_CLOCK_DOMAIN
      || status.backgroundProtocol !== HIDDEN_DESKTOP_PROTOCOL_MARKER
      || status.mode !== 'hidden-desktop'
      || typeof expected.token !== 'string' || !expected.token
      || status.token !== expected.token
      || !Number.isInteger(expected.pid) || expected.pid <= 0
      || status.pid !== expected.pid
      || typeof status.hwnd !== 'string' || !HWND_RE.test(status.hwnd)
      || BigInt(status.hwnd) === 0n
      || (expected.hwnd !== undefined && expected.hwnd !== null && status.hwnd !== expected.hwnd)
      || (status.phase !== 'placed' && status.phase !== 'shown')
      || (expected.phase !== undefined && status.phase !== expected.phase)
      || (expected.released === true && status.phase !== 'shown')
      || typeof status.visible !== 'boolean'
      || typeof status.minimized !== 'boolean'
      || ((expected.requireVisibleRestored === true
        || (expected.phase === 'shown' && expected.released !== true))
        && (status.visible !== true || status.minimized !== false))
      || !Number.isSafeInteger(status.checkedAt) || status.checkedAt <= 0
      || status.checkedAt > now + 1
      || now - status.checkedAt > OBSERVATION_MAX_AGE_MS) {
    throw new Error('Fresh hidden-desktop host proof is unavailable');
  }
  return status;
}

export async function assertUnusedPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid CDP port');
  await new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => server.close(resolvePromise));
  });
}

export function isolatedShellArgs(command, args = []) {
  const name = String(command || 'powershell.exe').replaceAll('\\', '/').split('/').pop().toLowerCase();
  if (/^(powershell|pwsh)(\.exe)?$/.test(name)) {
    return ['-NoProfile', ...args.filter(arg => !/^-noprofile$/i.test(arg))];
  }
  if (/^cmd(\.exe)?$/.test(name)) return ['/d', ...args.filter(arg => !/^\/d$/i.test(arg))];
  if (/^bash(\.exe)?$/.test(name)) {
    return ['--noprofile', '--norc', ...args.filter(arg => !['--noprofile', '--norc', '--login', '-l'].includes(arg))];
  }
  throw new Error(`E2E shell has no isolated startup policy: ${name}`);
}

export async function waitForRendererPage({
  port,
  signal,
  assertHealthy,
  timeoutMs = 30000,
  includeDiagnostics = false,
}) {
  assertHealthy();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    assertHealthy();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
      });
      if (res.ok) {
        const pages = await res.json();
        const page = pages.find(p => p.type === 'page' && p.url.includes('renderer.html'));
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await sleep(500);
  }
  if (!includeDiagnostics) {
    throw new Error(`页面在 ${timeoutMs}ms 内未就绪`);
  }
  let procInfo = '(不可用)';
  assertHealthy();
  try { procInfo = await readHostProcessDiagnostic(execFile, signal); } catch {}
  let portInfo = '(不可用)';
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    });
    portInfo = r.ok ? '调试端口已开放' : `HTTP ${r.status}`;
  } catch { portInfo = '调试端口未开放'; }
  let targetsInfo = '(不可用)';
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    });
    const list = await r.json();
    targetsInfo = list.length
      ? list.map(t => `${t.type}:${String(t.url).slice(0, 90)}`).join(' | ')
      : '(空目标列表)';
  } catch { targetsInfo = '(目标列表获取失败)'; }
  throw new Error(`页面在 ${timeoutMs}ms 内未就绪。进程: ${procInfo}; ${portInfo}; 目标: ${targetsInfo}`);
}

function readStatusFileWithSharingRetry(statusPath) {
  const deadline = performance.now() + STATUS_READ_RETRY_LIMIT_MS;
  for (;;) {
    try {
      return JSON.parse(readFileSync(statusPath, 'utf8'));
    } catch (error) {
      const transient = process.platform === 'win32'
        && (error?.code === 'EPERM' || error?.code === 'EBUSY');
      const remaining = deadline - performance.now();
      if (!transient || remaining <= 0) throw error;
      Atomics.wait(retryWait, 0, 0, Math.min(5, remaining));
    }
  }
}

function tryReadNativeFailure(statusPath) {
  try {
    if (!existsSync(statusPath)) return null;
    const status = readStatusFileWithSharingRetry(statusPath);
    if (status?.phase === 'failed' && typeof status.error === 'string' && status.error) {
      return status.error;
    }
  } catch {}
  return null;
}

function captureProcessClose(child) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once('error', error => finish({ exited: false, error }));
    child.once('close', (code, signal) => finish({ exited: true, code, signal }));
  });
}

function overrideEnvCaseInsensitive(baseEnv, overrides) {
  const overrideKeys = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (overrideKeys.has(key.toLowerCase())) continue;
    env[key] = value;
  }
  return Object.assign(env, overrides);
}

export function withIsolatedTempEnv(baseEnv, directory) {
  return overrideEnvCaseInsensitive(baseEnv, {
    TEMP: directory,
    TMP: directory,
    TMPDIR: directory,
  });
}

function compileHiddenDesktopLauncher(sandboxDirectory, scriptDir) {
  const src = join(scriptDir, 'e2e-hidden-desktop.cs');
  if (!existsSync(src)) throw new Error('Hidden-desktop launcher source missing');
  const windir = process.env.WINDIR || 'C:\\Windows';
  const csc = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find(existsSync);
  if (!csc) throw new Error('Hidden-desktop launcher compiler unavailable');
  const out = join(sandboxDirectory, 'e2e-hidden-desktop.exe');
  execFileSync(csc, ['/nologo', '/target:exe', '/platform:x64', '/out:' + out, src], {
    stdio: 'pipe',
    timeout: 60000,
    windowsHide: true,
    cwd: sandboxDirectory,
    env: withIsolatedTempEnv(process.env, sandboxDirectory),
  });
  if (!existsSync(out)) throw new Error('Hidden-desktop launcher compilation produced no executable');
  return out;
}

export function createHiddenDesktopSession({
  sandbox,
  scriptDir = DEFAULT_SCRIPT_DIR,
  onFailure = () => {},
  spawnProcess = spawn,
  resolveLauncher: resolveLauncherOverride = null,
  killRuntime = killOwnedRuntime,
  probePorts = probeDebugPortRange,
  requireCapability = requireHiddenDesktopCapability,
  now = backgroundNow,
  leaseIntervalMs = LEASE_RENEW_INTERVAL_MS,
  phaseTimeoutMs = PHASE_WAIT_TIMEOUT_MS,
  launcherStartTimeoutMs = LAUNCHER_START_TIMEOUT_MS,
  gracefulStopTimeoutMs = GRACEFUL_STOP_TIMEOUT_MS,
  forceKillTimeoutMs = FORCE_KILL_TIMEOUT_MS,
  statusPollMs = STATUS_POLL_MS,
}) {
  if (!sandbox?.directory) throw new Error('Hidden-desktop session requires a valid sandbox');

  let launcherExe = null;
  let activeRun = null;
  let lastStopPromise = null;
  let sessionFailure = null;
  const lastRuntime = {
    hostHandle: null,
    exe: sandbox.exe,
    launchPort: null,
    launched: false,
  };

  function resolveLauncher() {
    if (!launcherExe) {
      launcherExe = resolveLauncherOverride
        ? resolveLauncherOverride()
        : compileHiddenDesktopLauncher(sandbox.directory, scriptDir);
    }
    return launcherExe;
  }

  // Only record a host exit code when the launcher explicitly observed the
  // child process exit code. Leaving exitCode as null otherwise forces
  // killOwnedRuntime to perform real OS/handle verification on the host PID.
  function recordHostExitCode(run, childExitCode) {
    if (!run?.hostHandle) return;
    if (run.hostHandle.exitCode !== null || run.hostHandle.signalCode !== null) return;
    if (Number.isInteger(childExitCode)) {
      run.hostHandle.exitCode = childExitCode;
    }
  }

  function fail(error) {
    if (sessionFailure) return;
    sessionFailure = error instanceof Error ? error : new Error(String(error));
    void stopLauncher(sessionFailure);
    onFailure(sessionFailure);
  }

  function expectedFor(run) {
    return {
      token: run.token,
      pid: run.hostHandle.pid,
      desktopName: run.desktopName,
      hwnd: run.binding.hwnd,
      released: run.released,
    };
  }

  function assertHealthyFor(run) {
    if (sessionFailure) throw sessionFailure;
    if (!run || activeRun !== run || run.stopping) {
      throw new Error('Hidden-desktop session is not active');
    }
    if (run.launcher.exitCode !== null || run.launcher.signalCode !== null) {
      const nativeError = tryReadNativeFailure(run.statusPath);
      throw new Error(nativeError || 'Hidden-desktop launcher exited unexpectedly');
    }
    if (run.hostHandle && (run.hostHandle.exitCode !== null || run.hostHandle.signalCode !== null)) {
      const nativeError = tryReadNativeFailure(run.statusPath);
      throw new Error(nativeError || 'Owned hidden-desktop host exited');
    }
    if (!run.binding) return null;
    const status = readStatusFileWithSharingRetry(run.statusPath);
    const validated = validateHiddenDesktopStatus(status, expectedFor(run), now());
    run.lastStatus = validated;
    return validated;
  }

  function assertHealthy() {
    return assertHealthyFor(activeRun);
  }

  async function waitForPhase(run, phase, extraExpected = {}) {
    const deadline = Date.now() + phaseTimeoutMs;
    while (Date.now() < deadline) {
      assertHealthyFor(run);
      if (existsSync(run.statusPath)) {
        let status;
        try {
          status = readStatusFileWithSharingRetry(run.statusPath);
        } catch (error) {
          if (error?.code === 'ENOENT') {
            await sleep(statusPollMs);
            continue;
          }
          throw error;
        }
        if (status?.phase === 'failed') {
          throw new Error(status.error || 'Hidden-desktop host refused isolation');
        }
        if (status?.phase === phase) {
          return validateHiddenDesktopStatus(status, {
            token: run.token,
            pid: run.hostHandle.pid,
            desktopName: run.desktopName,
            hwnd: run.binding?.hwnd,
            phase,
            ...extraExpected,
          }, now());
        }
      }
      await sleep(statusPollMs);
    }
    throw new Error(`Hidden-desktop host timed out waiting for ${phase}`);
  }

  async function start({ exe, launchPort, udf, extraBrowserArgs = '' }) {
    if (sessionFailure) throw sessionFailure;
    if (activeRun) throw new Error('Previous hidden-desktop session has not been stopped');
    if (lastStopPromise) {
      const previous = await lastStopPromise;
      if (previous !== true) {
        const detail = Array.isArray(previous?.reasons) ? previous.reasons.join('; ') : 'previous cleanup incomplete';
        throw new Error(`Previous hidden-desktop cleanup was not established: ${detail}`);
      }
      lastStopPromise = null;
    }
    await requireCapability(exe);

    const occupied = probePorts(launchPort, 1);
    if (occupied.length > 0) {
      const o = occupied[0];
      const detail = o.unknown
        ? `${o.port}（监听查询失败）`
        : `${o.port}（${o.holders.map(h => `${h.pid}:${h.name ?? '未知进程'}`).join('/')}，不会被终止）`;
      throw new Error(`调试端口 ${detail} 在启动前被占用；拒绝在非自有端口上启动`);
    }

    const helper = resolveLauncher();
    const token = randomUUID();
    const desktopName = createHiddenDesktopName(token);
    const policyPath = join(sandbox.directory, `background-${token}.json`);
    const statusPath = join(sandbox.directory, `background-${token}.status.json`);
    const leasePath = join(sandbox.directory, `background-${token}.lease.json`);
    const releasePath = join(sandbox.directory, `background-${token}.release.json`);

    writeBackgroundJson(policyPath, { token, mode: 'hidden-desktop', desktopName });

    const baseBrowserArgs = `--remote-debugging-port=${launchPort} --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling`;
    const browserArgs = extraBrowserArgs
      ? `${baseBrowserArgs} ${String(extraBrowserArgs).trim()}`
      : baseBrowserArgs;

    const launcher = spawnProcess(helper, [desktopName, exe, dirname(exe), String(process.pid)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: overrideEnvCaseInsensitive(process.env, {
        APPDATA: sandbox.appData,
        LOCALAPPDATA: sandbox.localAppData,
        ZTERM_E2E_BACKGROUND_POLICY: policyPath,
        WEBVIEW2_USER_DATA_FOLDER: udf,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: browserArgs,
      }),
    });

    let resolveStarted, rejectStarted;
    const startedPromise = new Promise((resolvePromise, rejectPromise) => {
      resolveStarted = resolvePromise;
      rejectStarted = rejectPromise;
    });
    // Prevent unhandled rejection if startup fails before await.
    startedPromise.catch(() => {});

    const run = {
      token,
      desktopName,
      exe,
      launchPort,
      statusPath,
      leasePath,
      releasePath,
      launcher,
      launcherClosed: captureProcessClose(launcher),
      abortController: new AbortController(),
      hostHandle: null,
      binding: null,
      released: false,
      started: false,
      stopping: false,
      stopPromise: null,
      timer: null,
      closedInfo: null,
      lastStatus: null,
      stderr: '',
    };
    activeRun = run;

    launcher.stdout?.setEncoding?.('utf8');
    launcher.stderr?.setEncoding?.('utf8');
    launcher.stdin?.on('error', error => {
      if (error?.code === 'EPIPE' || error?.code === 'EOF' || error?.code === 'ERR_STREAM_DESTROYED') {
        return;
      }
      if (!run.stopping) fail(error);
    });

    let stdoutBuffer = '';
    launcher.stderr?.on('data', chunk => {
      if (run.stderr.length < MAX_STDERR_BUFFER) {
        run.stderr += String(chunk).slice(0, MAX_STDERR_BUFFER - run.stderr.length);
      }
    });

    launcher.stdout?.on('data', chunk => {
      stdoutBuffer += String(chunk);
      if (stdoutBuffer.length > MAX_STDOUT_BUFFER) {
        const overflow = new Error('Hidden-desktop launcher output exceeded its bound');
        rejectStarted(overflow);
        if (!run.stopping) fail(overflow);
        return;
      }
      let newline;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (parseError) {
          const error = new Error(`Hidden-desktop launcher emitted malformed JSON: ${parseError.message}`);
          rejectStarted(error);
          if (!run.stopping) fail(error);
          return;
        }
        if (parsed?.ok === false) {
          const error = new Error(parsed.error || 'Hidden-desktop launcher reported startup failure');
          rejectStarted(error);
          if (!run.stopping) fail(error);
          return;
        }
        if (parsed?.ok === true && !run.started) {
          if (!Number.isInteger(parsed.pid) || parsed.pid <= 0
              || parsed.clockDomain !== BACKGROUND_CLOCK_DOMAIN
              || typeof parsed.desktopName !== 'string'
              || parsed.desktopName.toLowerCase() !== desktopName.toLowerCase()) {
            const error = new Error('Hidden-desktop launcher returned invalid startup metadata');
            rejectStarted(error);
            if (!run.stopping) fail(error);
            return;
          }
          run.started = true;
          run.hostHandle = { pid: parsed.pid, exitCode: null, signalCode: null };
          lastRuntime.hostHandle = run.hostHandle;
          lastRuntime.exe = exe;
          lastRuntime.launchPort = launchPort;
          lastRuntime.launched = true;
          resolveStarted(parsed);
          continue;
        }
        if (parsed?.closed === true) {
          run.closedInfo = parsed;
          recordHostExitCode(run, parsed.childExitCode);
        }
      }
    });

    launcher.on('error', error => {
      rejectStarted(error);
      if (!run.stopping) fail(error);
    });

    launcher.on('close', (code, signal) => {
      recordHostExitCode(run, run.closedInfo?.childExitCode);
      const nativeError = tryReadNativeFailure(run.statusPath);
      const stderrNote = run.stderr.trim() ? ` (stderr: ${run.stderr.trim()})` : '';
      const childExitNote = Number.isInteger(run.closedInfo?.childExitCode)
        ? ` (child exit code ${run.closedInfo.childExitCode})`
        : '';
      const error = new Error(
        nativeError || `Hidden-desktop launcher exited (${signal || code})${childExitNote}${stderrNote}`,
      );
      rejectStarted(error);
      if (!run.stopping) fail(error);
    });

    const startTimer = setTimeout(() => {
      rejectStarted(new Error('Hidden-desktop launcher timed out before starting host'));
    }, launcherStartTimeoutMs);

    try {
      await startedPromise;
      clearTimeout(startTimer);

      const placed = await waitForPhase(run, 'placed');
      const binding = { token, pid: run.hostHandle.pid, hwnd: placed.hwnd };
      run.binding = binding;

      const checkRun = () => assertHealthyFor(run);
      writeBackgroundJson(leasePath, createBackgroundLease(binding, now()), checkRun);
      writeBackgroundJson(releasePath, binding);

      run.timer = setInterval(() => {
        if (run.stopping) return;
        try {
          checkRun();
          writeBackgroundJson(leasePath, createBackgroundLease(binding, now()), checkRun);
        } catch (error) {
          fail(error);
        }
      }, leaseIntervalMs);

      await waitForPhase(run, 'shown', { requireVisibleRestored: true });
      run.released = true;
      assertHealthyFor(run);

      console.log('[e2e] hidden-desktop placement/release verified: ' + JSON.stringify({
        pid: run.hostHandle.pid,
        hwnd: binding.hwnd,
        desktopName,
      }));

      return {
        pid: run.hostHandle.pid,
        hwnd: binding.hwnd,
        token,
        desktopName,
        hostHandle: run.hostHandle,
        abortController: run.abortController,
        assertHealthy,
      };
    } catch (error) {
      clearTimeout(startTimer);
      fail(error);
      throw error;
    }
  }

  function stopLauncher(reason = new Error('Owned hidden-desktop runtime stopped')) {
    const run = activeRun;
    if (!run) return lastStopPromise ?? Promise.resolve(true);
    if (run.stopPromise) return run.stopPromise;

    // Perform synchronous teardown steps before the first await so
    // createOwnedCleanupCoordinator and process exit handlers immediately
    // withdraw the lease, cancel CDP, and signal the launcher.
    run.stopping = true;
    activeRun = null;
    clearInterval(run.timer);
    run.timer = null;

    const reasons = [];
    try { rmSync(run.leasePath, { force: true }); }
    catch (error) { reasons.push(`hidden-desktop lease cleanup failed: ${error.message}`); }

    run.abortController.abort(reason);

    const stdin = run.launcher.stdin;
    if (run.launcher.exitCode === null && run.launcher.signalCode === null
        && stdin?.writable && !stdin.writableEnded && !stdin.destroyed) {
      try {
        stdin.write('stop\n');
        stdin.end();
      } catch (error) {
        if (error?.code !== 'EPIPE' && error?.code !== 'EOF' && error?.code !== 'ERR_STREAM_DESTROYED') {
          reasons.push(`hidden-desktop stop signal failed: ${error.message}`);
        }
      }
    }

    run.stopPromise = (async () => {
      let outcome = await awaitExitWithStallSafeTimeout(run.launcherClosed, gracefulStopTimeoutMs);
      if (outcome?.timedOut && run.launcher.exitCode === null && run.launcher.signalCode === null) {
        reasons.push(`hidden-desktop launcher graceful stop timed out after ${gracefulStopTimeoutMs}ms`);
        try {
          if (run.launcher.kill() === false) reasons.push('hidden-desktop launcher kill returned false');
        } catch (error) {
          reasons.push(`hidden-desktop launcher kill failed: ${error.message}`);
        }
        outcome = await awaitExitWithStallSafeTimeout(run.launcherClosed, forceKillTimeoutMs);
      }

      if (outcome?.timedOut) {
        reasons.push(`hidden-desktop launcher exit timed out after ${forceKillTimeoutMs}ms`);
      } else if (outcome?.error) {
        reasons.push(`hidden-desktop launcher exit failed: ${outcome.error.message}`);
      } else if (outcome?.exited !== true) {
        reasons.push('hidden-desktop launcher exit proof is unavailable');
      } else {
        recordHostExitCode(run, run.closedInfo?.childExitCode);
        if (run.started) {
          if (run.closedInfo?.closed !== true) {
            reasons.push('hidden-desktop launcher exited without desktop closure confirmation');
          } else if (run.closedInfo.deskClosed !== true) {
            reasons.push(`hidden desktop ${run.desktopName} failed to close cleanly`);
          }
        }
      }

      return reasons.length > 0 ? { ok: false, reasons } : true;
    })();
    lastStopPromise = run.stopPromise;
    return run.stopPromise;
  }

  function cleanOwnedRuntime() {
    const result = killRuntime({
      child: lastRuntime.hostHandle,
      executable: lastRuntime.exe,
      sandboxDirectory: sandbox.directory,
      launchPort: lastRuntime.launchPort,
      launched: lastRuntime.launched,
    });
    if (result === true || result.hostDisposition === 'dead' || result.hostDisposition === 'killed') {
      lastRuntime.hostHandle = null;
    }
    return result;
  }

  async function connectPage({ timeoutMs = 30000, includeDiagnostics = false, onDuration } = {}) {
    const run = activeRun;
    if (!run || !run.hostHandle) throw new Error('Hidden-desktop session has no active host');
    return connectVerifiedEndpoint({
      discover: () => waitForRendererPage({
        port: run.launchPort,
        signal: run.abortController.signal,
        assertHealthy: () => assertHealthyFor(run),
        timeoutMs,
        includeDiagnostics,
      }),
      port: run.launchPort,
      executable: run.exe,
      sandboxDirectory: sandbox.directory,
      child: run.hostHandle,
      signal: run.abortController.signal,
      isCurrent: () => activeRun === run && !run.stopping,
      assertHealthy: () => assertHealthyFor(run),
      onDuration: onDuration ?? (result => console.log('[e2e] endpoint ownership verification: ' + JSON.stringify(result))),
    });
  }

  return {
    start,
    assertHealthy,
    stopLauncher,
    cleanOwnedRuntime,
    connectPage,
    hasActiveHost: () => Boolean(activeRun || lastRuntime.hostHandle),
  };
}
