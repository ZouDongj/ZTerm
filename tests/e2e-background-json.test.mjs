import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { E2E_TMP_ROOT, registerExitCleanup } from '../scripts/e2e-isolation.mjs';
import { writeBackgroundJson } from '../scripts/e2e-background-json.mjs';
import { BACKGROUND_CLOCK_DOMAIN, createBackgroundLease, validateFreshDesktopSnapshot,
  validateNativeHostHealth } from '../scripts/e2e-background-policy.mjs';

let directory;
let readerExe;
let fixtureCount = 0;
let releaseSeq = 0;
function fixture() {
  if (!directory) {
    fs.mkdirSync(E2E_TMP_ROOT, { recursive: true });
    directory = registerExitCleanup(fs.mkdtempSync(join(E2E_TMP_ROOT, 'inert-background-json-')));
  }
  const path = join(directory, `background-fixture-${fixtureCount++}.lease.json`);
  writeBackgroundJson(path, { renewedAt: 1 });
  return path;
}

async function reader(path) {
  if (!readerExe) {
    const source = join(directory, 'reader.rs');
    const compiled = join(directory, 'reader.exe');
    fs.writeFileSync(source, `use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;
fn main() {
    let args: Vec<String> = std::env::args().collect();
    assert!(!std::fs::read_to_string(&args[1]).unwrap().is_empty());
    // Force contention independently of default Windows reader sharing.
    let mut file = std::fs::OpenOptions::new().read(true).share_mode(3).open(&args[1]).unwrap();
    let mut text = String::new();
    std::io::Read::read_to_string(&mut file, &mut text).unwrap();
    println!("ready");
    std::io::stdout().flush().unwrap();
    let release_flag = std::path::Path::new(&args[2]);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !release_flag.exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    drop(file);
}
`);
    execFileSync('rustc', ['--edition=2021', source, '-o', compiled], { windowsHide: true, timeout: 60000,
      cwd: directory, env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory } });
    readerExe = compiled;
  }
  const releasePath = join(directory, `reader-release-${releaseSeq++}.flag`);
  const child = spawn(readerExe, [path, releasePath], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  let isClosed = false;
  const closed = once(child, 'close').then(() => { isClosed = true; });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    fs.writeFileSync(releasePath, 'x');
  };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Inert file reader did not become ready')), 15000);
      child.stdout.once('data', bytes => {
        clearTimeout(timer);
        if (String(bytes).trim() === 'ready') resolve();
        else reject(new Error('Unexpected inert file reader output'));
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Inert file reader exited ${code}: ${stderr}`)); });
    });
  } catch (error) {
    release();
    if (!isClosed) child.kill();
    await closed;
    throw error;
  }
  return { child, release, isClosed: () => isClosed, closed };
}

test('a persistent replacement lock stays fail-closed and preserves the previous lease',
  { skip: process.platform !== 'win32' }, async () => {
    const path = fixture();
    const lockReader = await reader(path);
    try {
      const started = performance.now();
      assert.throws(() => writeBackgroundJson(path, { renewedAt: 2 }, () => {}), { code: 'EPERM' });
      assert.ok(performance.now() - started < 1500, 'Contention handling must have a short fixed bound');
      assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')), { renewedAt: 1 });
    } finally { await releaseReader(lockReader); }
  });

for (const stale of ['observer', 'native']) test(`stale ${stale} proof during contention cannot publish the prepared lease`,
  { skip: process.platform !== 'win32' }, async () => {
    const path = fixture();
    const lockReader = await reader(path);
    const originalRename = fs.renameSync;
    let now = 10000;
    const desktop = { ok: true, clockDomain: BACKGROUND_CLOCK_DOMAIN,
      currentDesktopId: '11111111-1111-1111-1111-111111111111',
      targetDesktopId: '22222222-2222-2222-2222-222222222222',
      foregroundHwnd: '0x1234', foregroundPid: 10, foregroundOwnerPids: [10], observedAt: now };
    const binding = { token: 'fixture-token', pid: 20, hwnd: '0x5678', targetDesktopId: desktop.targetDesktopId };
    const status = { ...binding, clockDomain: BACKGROUND_CLOCK_DOMAIN, phase: 'shown', disabled: true,
      noActivate: true, visible: true, minimized: false, onCurrentDesktop: false, onTargetDesktop: true, checkedAt: now };
    let checks = 0;
    try {
      fs.renameSync = (from, to) => {
        try { return originalRename(from, to); }
        catch (error) {
          assert.equal(error.code, 'EPERM');
          now += 1501;
          if (stale === 'observer') status.checkedAt = now;
          else desktop.observedAt = now;
          lockReader.release();
          throw error;
        }
      };
      syncBuiltinESMExports();
      assert.throws(() => writeBackgroundJson(path, createBackgroundLease(binding, now), () => {
        checks++;
        validateFreshDesktopSnapshot(desktop, now);
        validateNativeHostHealth(status, binding, now);
      }), stale === 'observer' ? /Fresh background observer proof/ : /Fresh owned native guard proof/);
      assert.equal(checks, 2);
      assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')), { renewedAt: 1 });
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
      await releaseReader(lockReader);
    }
  });
async function releaseReader(lockReader) {
  lockReader.release();
  if (!lockReader.isClosed()) await lockReader.closed;
}

test('a transient Windows replacement lock does not abort a healthy atomic lease renewal',
  { skip: process.platform !== 'win32' }, async () => {
    const path = fixture();
    const lockReader = await reader(path);
    const originalRename = fs.renameSync;
    const lease = createBackgroundLease({ token: 'fixture-token', pid: 20, hwnd: '0x5678' }, 10000);
    let contentions = 0;
    try {
      fs.renameSync = (from, to) => {
        try { return originalRename(from, to); }
        catch (error) {
          assert.equal(error.code, 'EPERM');
          contentions++;
          lockReader.release();
          throw error;
        }
      };
      syncBuiltinESMExports();
      writeBackgroundJson(path, lease, () => {});
      assert.ok(contentions > 0, 'The real Windows rename must encounter the held file lock');
      assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')), lease);
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
      await releaseReader(lockReader);
    }
  });

test('non-sharing errors are not retried', () => {
  const path = fixture();
  const originalRename = fs.renameSync;
  let attempts = 0;
  try {
    fs.renameSync = () => { attempts++; throw Object.assign(new Error('fixture I/O failure'), { code: 'EIO' }); };
    syncBuiltinESMExports();
    assert.throws(() => writeBackgroundJson(path, { renewedAt: 2 }, () => {}), { code: 'EIO' });
    assert.equal(attempts, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')), { renewedAt: 1 });
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  }
});
