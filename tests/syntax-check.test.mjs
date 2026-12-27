// Syntax gate for every first-party script. The CI frontend job used to
// hard-code a `node --check` line per renderer file, so a newly added module
// could silently escape the check. This test discovers the files instead:
// scripts loaded by src/renderer.html (including src/ipc-polyfill.js), every
// src/renderer/**/*.js, and every scripts/**/*.mjs, plus guards against
// nested skipped test files, missing/duplicate <script> tags, and global
// lexical collisions across inline and external page scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { listRepoFiles } from './helpers/repo-files.mjs';

// Resolved from this module, never from cwd: `node --test` may run from any
// working directory.
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function parsePageScripts(html) {
  const stripped = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
  const ordered = [];
  let inlineCount = 0;
  for (const match of stripped.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = match[1] || '';
    const inlineCode = match[2] || '';
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (srcMatch) {
      const src = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim();
      if (!src || src.startsWith('vendor/')) continue;
      ordered.push({ kind: 'external', path: `src/${src}` });
    } else if (inlineCode.trim()) {
      ordered.push({ kind: 'inline', label: `renderer.html#inline-${++inlineCount}`, code: inlineCode });
    }
  }
  return ordered;
}

const pageEntries = parsePageScripts(readFileSync(join(repoRoot, 'src', 'renderer.html'), 'utf8'));
const htmlExternalScripts = pageEntries.filter((e) => e.kind === 'external').map((e) => e.path);
const rendererScriptsOnDisk = listRepoFiles(repoRoot, 'src/renderer', '.js');

const files = [...new Set([
  'src/ipc-polyfill.js',
  ...htmlExternalScripts,
  ...rendererScriptsOnDisk,
  ...listRepoFiles(repoRoot, 'scripts', '.mjs'),
])].sort();

test('syntax gate discovers the frontend scripts and Node scripts', () => {
  assert.ok(files.includes('src/ipc-polyfill.js'));
  assert.ok(files.includes('src/renderer/main.js'));
  assert.ok(files.includes('scripts/e2e-check.mjs'));
  assert.ok(files.every((file) => file.endsWith('.js') || file.endsWith('.mjs')));
});

test('no unit tests are hidden inside subdirectories of tests/', () => {
  // package.json runs `node --test "tests/*.test.mjs"`, which only matches
  // top-level test files; nested *.test.mjs files would be skipped silently.
  const nestedTests = listRepoFiles(repoRoot, 'tests', '.test.mjs')
    .filter((relPath) => relPath.slice('tests/'.length).includes('/'));
  assert.deepEqual(nestedTests, []);
});

test('renderer.html loads ipc-polyfill.js and every renderer script exactly once', () => {
  const counts = new Map();
  for (const src of htmlExternalScripts) {
    counts.set(src, (counts.get(src) || 0) + 1);
  }
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1);
  assert.deepEqual(duplicates, [], 'duplicate <script src> tags in renderer.html');
  assert.ok(htmlExternalScripts.includes('src/ipc-polyfill.js'), 'renderer.html loads src/ipc-polyfill.js');
  const htmlRendererScripts = htmlExternalScripts.filter((src) => src.startsWith('src/renderer/')).sort();
  assert.deepEqual(htmlRendererScripts, rendererScriptsOnDisk);
});

test('concatenated page scripts compile cleanly without global const/let collisions', () => {
  // All non-module <script> tags (including inline shims in renderer.html) share
  // the global lexical scope: a duplicate top-level const/let/class silently
  // aborts the later script at runtime while passing isolated `node --check`.
  // Compile (without running) the ordered concatenation via vm.Script.
  const bundle = pageEntries
    .map((entry) => entry.kind === 'external'
      ? `// === ${entry.path} ===\n${readFileSync(join(repoRoot, entry.path), 'utf8')}`
      : `// === ${entry.label} ===\n${entry.code}`)
    .join('\n;\n');
  assert.doesNotThrow(() => {
    new vm.Script(bundle, { filename: 'renderer-page-bundle.js' });
  });
});

for (const file of files) {
  test(`node --check ${file}`, () => {
    execFileSync(process.execPath, ['--check', join(repoRoot, file)], { stdio: 'pipe' });
  });
}
