import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createUiSshFixture, createSshFailureEndpoint } from '../scripts/e2e-execution-fixtures.mjs';

const endpoint = { host: '127.0.0.1', port: 32123 };
const profile = () => ({ ...endpoint, username: 'e2e', credentialId: null, followCwd: false, loginScripts: [] });

test('UI fixture tickets are owner-bound, immutable, one-use, and never forwarded to native', async () => {
  const native = [];
  const fixture = createUiSshFixture((command, args) => { native.push({ command, args }); return Promise.resolve('native'); });
  const payload = { ...profile(), host: 'stub.invalid', port: 22, credentialId: 'synthetic-ui-handle' };
  const { ticket } = await fixture.invoke('prepare-execution', { kind: 'ssh', owner: 'ssh:ui', payload });
  const launch = { profile: payload, attemptId: 'ui', executionOwner: 'ssh:ui', executionTicket: ticket };
  await assert.rejects(fixture.invoke('ssh-connect', { ...launch, profile: { ...payload, host: 'other.invalid' } }));
  await assert.rejects(fixture.invoke('pty-create', { ...launch }));
  assert.equal(native.length, 0);
  assert.equal((await fixture.invoke('ssh-connect', launch)).tabId, 'e2e-ssh-stub-1');
  await assert.rejects(fixture.invoke('ssh-connect', launch));
  await fixture.invoke('cancel-execution', { owner: 'ssh:ui' });
  assert.equal(native.length, 0);
  assert.equal(await fixture.invoke('get-profiles', {}), 'native');
  assert.equal(native.length, 1);
  assert.equal(fixture.calls, 1);
});

test('UI fixture cancellation invalidates its ticket before connection', async () => {
  const fixture = createUiSshFixture(() => assert.fail('no fixture command may reach native'));
  const payload = { ...profile(), host: 'stub.invalid', port: 22 };
  const { ticket } = await fixture.invoke('prepare-execution', { kind: 'ssh', owner: 'ssh:closed', payload });
  await fixture.invoke('cancel-execution', { owner: 'ssh:closed' });
  await assert.rejects(fixture.invoke('ssh-connect', { profile: payload, attemptId: 'closed', executionOwner: 'ssh:closed', executionTicket: ticket }));
});

test('browser fixture factory serializes without Node dependencies', () => {
  const context = vm.createContext({ previous: () => Promise.resolve({}), endpoint });
  assert.equal(vm.runInContext(`typeof (${createUiSshFixture.toString()})(previous).invoke`, context), 'function');
});

test('real SSH broker and queue use UI fixture ticket without native traffic', async () => {
  const native = [];
  const terminal = [];
  const fixture = createUiSshFixture((command, args) => { native.push({ command, args }); return Promise.resolve(); });
  const context = vm.createContext({
    window: {}, ipcRenderer: { invoke: fixture.invoke }, console,
    setTimeout: () => 1, clearTimeout() {}, showToast: () => assert.fail('a granted UI fixture needs no toast'),
    sshAttempts: { ownerWants: () => true, armSlot() {}, releaseSlot() {}, markInvoked() {},
      onRpcTerminal: (...args) => terminal.push(args) },
  });
  const read = file => readFileSync(new URL('../src/renderer/' + file, import.meta.url), 'utf8');
  vm.runInContext(read('execution-trust.js'), context);
  const enqueue = read('tabs.js').match(/function _enqueueSshConnect\([^)]*\) \{[\s\S]*?\n\}/)[0];
  vm.runInContext('let _sshConnectChain=Promise.resolve();const SSH_CONNECT_SLOT_FALLBACK_MS=75000;\n' + enqueue, context);
  context._enqueueSshConnect({ ...profile(), host: 'stub.invalid', port: 22 }, 'ui');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.prepares, 1);
  assert.equal(fixture.calls, 1);
  assert.deepEqual(terminal, [['ui', 'ok', 'e2e-ssh-stub-1']]);
  assert.deepEqual(native, []);
});

test('owned loopback failure endpoint closes before any SSH protocol or authentication', { timeout: 5000 }, async () => {
  const fixture = await createSshFailureEndpoint();
  try {
    let received = 0;
    await new Promise((resolve, reject) => {
      const socket = connect({ host: fixture.host, port: fixture.port });
      socket.on('data', data => { received += data.length; });
      socket.on('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
      socket.on('close', resolve);
    });
    assert.equal(fixture.state.connections, 1);
    assert.equal(received, 0);
    assert.equal(fixture.state.error, null);
  } finally {
    await fixture.close();
    await fixture.close();
  }
});

test('full E2E covers direct ticket issuance, invalid-cwd error, zero grant file, and SSH retry retirement', () => {
  const source = readFileSync(new URL('../scripts/e2e-check.mjs', import.meta.url), 'utf8');
  for (const pattern of [/createSshFailureEndpoint\(\)/, /createUiSshFixture\.toString\(\)/,
    /missing-startup-dir/, /sshTabAlive && appAlive && sshErrCount > 0/,
    /hdrCleanup\.stubCalls >= 2/, /hdrCleanup\.stubPrepares >= hdrCleanup\.stubCalls/]) {
    assert.ok(pattern.test(source), `the E2E runner must retain ${pattern}`);
  }
  const retryWait = source.indexOf('const retryCycleReady = await waitForValue');
  const retryPredicate = source.indexOf('(window.__sshErrCount || 0) >= 2');
  const retryThrow = source.indexOf('Automatic SSH retry did not complete a full failure cycle before cleanup');
  const tokenBump = source.indexOf('t._sshRetryToken = (t._sshRetryToken || 0) + 1');
  const nativeCleanup = source.indexOf('const sshFixtureCleanup =');
  assert.ok(retryWait > 0 && retryPredicate > retryWait && retryThrow > retryPredicate,
    'the runner must bounded-wait for one automatic retry cycle before retiring the chain');
  assert.ok(tokenBump > retryThrow && nativeCleanup > tokenBump,
    'the retry token may only be invalidated after the bounded wait, and only then may fixture cleanup run');
  assert.ok(/waitForValue\(cdp,[\s\S]*?, true, 20000\)/.test(source.slice(retryWait, retryThrow)),
    'the retry-cycle wait must stay bounded (20s), not block the runner forever');
  assert.ok(source.includes("join(sandbox.directory, 'execution-trust.v1.bin')") && source.includes('!existsSync(grantStorePath)'),
    'E2E must verify execution-trust.v1.bin is never created in the owned Node sandbox');
});
