import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { captureProcessExit, DesktopObserverTransientError, stopBackgroundRun } from '../scripts/e2e-background-policy.mjs';
import { runWithDesktopRetry } from '../scripts/e2e-desktop-retry.mjs';

function fixture(kill) {
  const observer = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    kill,
  });
  const run = {
    observer,
    observerExit: captureProcessExit(observer),
    observation: null,
    leasePath: null,
    timer: null,
    abortController: new AbortController(),
    stopping: false,
  };
  return { observer, run };
}

async function cleanupAndRetry(run, reports, respawns, timeoutMs) {
  return runWithDesktopRetry({
    main: async () => { throw new DesktopObserverTransientError(); },
    cleanup: () => stopBackgroundRun(run, new Error('fixture stop'), () => {}, { timeoutMs }),
    respawn: async () => { respawns.count++; return 0; },
    env: {},
    report: message => reports.push(message),
  });
}

test('observer cleanup waits for a delayed exact-child exit before retrying', async () => {
  let kills = 0;
  const { observer, run } = fixture(() => { kills++; return true; });
  const reports = [];
  const respawns = { count: 0 };
  const result = cleanupAndRetry(run, reports, respawns, 500);
  await sleep(15);
  assert.equal(respawns.count, 0, 'retry cannot start while the old observer is alive');
  assert.equal(run.abortController.signal.aborted, true, 'abort is still synchronous');
  observer.exitCode = 0;
  observer.emit('exit', 0, null);
  assert.equal(await result, 0);
  assert.equal(kills, 1);
  assert.equal(respawns.count, 1);
});

test('kill=false forbids retry even if an exit event arrives later', async () => {
  const { observer, run } = fixture(() => false);
  const reports = [];
  const respawns = { count: 0 };
  const result = cleanupAndRetry(run, reports, respawns, 500);
  setTimeout(() => { observer.exitCode = 0; observer.emit('exit', 0, null); }, 5);
  assert.equal(await result, 1);
  assert.equal(respawns.count, 0);
  assert.match(reports.join('\n'), /observer kill returned false/);
});

test('an observer that does not exit within its bound forbids retry', async () => {
  const { run } = fixture(() => true);
  const reports = [];
  const respawns = { count: 0 };
  const result = cleanupAndRetry(run, reports, respawns, 15);
  assert.equal(await result, 1);
  assert.equal(respawns.count, 0);
  assert.match(reports.join('\n'), /observer exit timed out/);
});

async function realObserver() {
  const observer = spawn(process.execPath, ['-e', "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);"], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = once(observer, 'close');
  try {
    await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Real observer fixture did not become ready'));
      }, 15000);
      const onData = chunk => {
        stdout += String(chunk);
        if (stdout.includes('ready')) {
          cleanup();
          resolve();
        }
      };
      const onError = error => { cleanup(); reject(error); };
      const onExit = (code, signal) => {
        cleanup();
        reject(new Error(`Real observer exited before ready (${code ?? signal})`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        observer.stdout.off('data', onData);
        observer.off('error', onError);
        observer.off('exit', onExit);
      };
      observer.stdout.on('data', onData);
      observer.once('error', onError);
      observer.once('exit', onExit);
    });
  } catch (error) {
    if (observer.exitCode === null && observer.signalCode === null) observer.kill('SIGKILL');
    await closed;
    throw error;
  }
  const run = {
    observer,
    observerExit: captureProcessExit(observer),
    observation: null,
    leasePath: null,
    timer: null,
    abortController: new AbortController(),
    stopping: false,
  };
  return { observer, run, closed, kill: observer.kill.bind(observer) };
}

async function disposeRealObserver(context) {
  if (context.observer.exitCode === null && context.observer.signalCode === null) context.kill('SIGKILL');
  await context.closed;
}

test('a real delayed observer exit is awaited before the fresh process starts', async () => {
  const context = await realObserver();
  const reports = [];
  const respawns = { count: 0 };
  let exited = false;
  let killCalled = false;
  let markKillInvoked;
  const killInvoked = new Promise(resolve => { markKillInvoked = resolve; });
  context.observer.once('exit', () => { exited = true; });
  context.observer.kill = () => {
    killCalled = true;
    markKillInvoked();
    return true;
  };
  try {
    const result = cleanupAndRetry(context.run, reports, respawns, 5000);
    await Promise.race([killInvoked, result]);
    await sleep(25);
    assert.equal(killCalled, true);
    assert.equal(respawns.count, 0);
    assert.equal(exited, false);
    context.kill('SIGKILL');
    assert.equal(await result, 0);
    assert.equal(exited, true);
    assert.equal(respawns.count, 1);
  } finally { await disposeRealObserver(context); }
});

test('a real observer kill=false cannot retry even after its actual exit', async () => {
  const context = await realObserver();
  const reports = [];
  const respawns = { count: 0 };
  context.observer.kill = () => false;
  setTimeout(() => context.kill('SIGKILL'), 25);
  try {
    assert.equal(await cleanupAndRetry(context.run, reports, respawns, 5000), 1);
    assert.equal(respawns.count, 0);
    assert.match(reports.join('\n'), /observer kill returned false/);
  } finally { await disposeRealObserver(context); }
});

test('a real observer timeout cannot retry and leaves no child behind', async () => {
  const context = await realObserver();
  const reports = [];
  const respawns = { count: 0 };
  context.observer.kill = () => true;
  try {
    assert.equal(await cleanupAndRetry(context.run, reports, respawns, 25), 1);
    assert.equal(respawns.count, 0);
    assert.equal(context.observer.exitCode, null, 'fault injection kept the real observer alive');
    assert.match(reports.join('\n'), /observer exit timed out/);
  } finally { await disposeRealObserver(context); }
  assert.equal(context.observer.exitCode !== null || context.observer.signalCode !== null, true);
});

function blockEventLoopSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function nextCheckPhase() {
  return new Promise(resolve => setImmediate(resolve));
}

test('a real observer exit is not falsely timed out when synchronous cleanup blocks longer than timeoutMs', async () => {
  const context = await realObserver();
  try {
    // Enter libuv's check phase so the stall immediately precedes uv__run_timers.
    await nextCheckPhase();
    const stopping = stopBackgroundRun(context.run, new Error('sync stall stop'), () => {}, { timeoutMs: 300 });
    blockEventLoopSync(1200);
    assert.equal(await stopping, true);
    assert.equal(context.observer.exitCode !== null || context.observer.signalCode !== null, true);
  } finally { await disposeRealObserver(context); }
});

test('a real observer exit wins over an expired timeout after a mid-wait synchronous stall', async () => {
  const context = await realObserver();
  context.observer.kill = () => true;
  try {
    const stopping = stopBackgroundRun(context.run, new Error('mid-wait stall stop'), () => {}, { timeoutMs: 300 });
    // FIFO setImmediate runs after stopBackgroundRun's armImmediate in the same
    // check phase, so timer is armed and this stall immediately precedes
    // uv__run_timers -> uv__poll (forcing timer to fire before poll delivers exit).
    await nextCheckPhase();
    assert.equal(context.observer.exitCode, null);
    assert.equal(context.observer.signalCode, null);
    context.kill('SIGKILL');
    blockEventLoopSync(1200);
    assert.equal(await stopping, true);
    assert.equal(context.observer.exitCode !== null || context.observer.signalCode !== null, true);
  } finally { await disposeRealObserver(context); }
});
