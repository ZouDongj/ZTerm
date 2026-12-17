// Regression tests for GitHub Issue #109:
// Upgrading from v1.2.5 produces legacy saved tabs containing only `content`
// (no `contentCols` / `contentRows` / `contentColSegments`). Calling
// `inferReplayCols` on those legacy archives lacks a soft-wrap model, so
// wrapped bash/zsh command edits inflate replay cols up to MAX_REPLAY_COLS
// (512) and scramble screen lines when reflowed back to viewport width.
//
// Exercises REAL vendored src/vendor/xterm.js + REAL restore-content.js,
// unicode-width.js, tab-serialize.js, terminal.js, tabs.js, and ipc.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';

const require = createRequire(import.meta.url);
require('../src/vendor/xterm.js');
const BundledTerminal = globalThis.TabbyXterm.Terminal;
const { wcwidth, installOn } = require('../src/renderer/unicode-width.js');
const {
    inferReplayCols,
    resolveReplayDimensions,
    buildReplayPlan,
    replayPayload,
    MAX_REPLAY_COLS,
} = require('../src/renderer/restore-content.js');

const src = name => readFileSync(new URL('../src/renderer/' + name, import.meta.url), 'utf8');

// Verbatim bash 5 recording at 80x24 from GitHub Issue #109 (`legacy-bash80.json`),
// with ESC control characters encoded as standard JSON `\u001b`.
const LEGACY_BASH80 = {"cols":80,"rows":24,"content":"\u001b[?2004h[user@host rec103]$ echo alpha00 alpha01 alpha02 alpha03 alpha04 alpha05 alpha06 \r alpha07 alpha08 alpha09 alpha10 alpha11 alpha12 alpha13 alpha14 alpha15\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\r\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\bI alpha01 alpha02 alpha03 alpha04 alpha05 alpha06\u001b[1@ \u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CN alpha01 alpha02 alpha03 alpha04 alpha05 alpha0\u001b[1@6\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CS alpha01 alpha02 alpha03 alpha04 alpha05 alpha\u001b[1@0\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CE alpha01 alpha02 alpha03 alpha04 alpha05 alph\u001b[1@a\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CR alpha01 alpha02 alpha03 alpha04 alpha05 alp\u001b[1@h\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CT alpha01 alpha02 alpha03 alpha04 alpha05 al\u001b[1@p\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CE alpha01 alpha02 alpha03 alpha04 alpha05 a\u001b[1@l\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CD alpha01 alpha02 alpha03 alpha04 alpha05 alpha06 alpha07 alpha08 alpha09 alpha10 alpha11 alpha12 alpha13 alpha14 alpha15 \u001b[A\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\r\n\r\n\r\u001b[?2004l\ralpha00INSERTED alpha01 alpha02 alpha03 alpha04 alpha05 alpha06 alpha07 alpha08 alpha09 alpha10 alpha11 alpha12 alpha13 alpha14 alpha15\r\n\u001b[?2004h[user@host rec103]$ echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\b\b\b\bQxxxx\b\b\b\bQxxxx\b\b\b\b\r\n\u001b[?2004l\rxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxQQxxxx\r\n\u001b[?2004h[user@host rec103]$ echo hello world\b\b\b\b\bbworld\b\b\b\b\biworld\b\b\b\b\bgworld\b\b\b\b\b world\b\b\b\b\b\b\b\b\u001b[1P\b\u001b[1P\r\n\u001b[?2004l\rhello g world\r\n\u001b[?2004h[user@host rec103]$ echo hello g world\b\b\b\b\b\b\b\b\b\b\b\b\bxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxQQxxxx\b\b\b\b\b\b\b\b\b\bZxxxxQQxxxx\b\b\b\b\b\b\b\b\b\bZxxxxQQxxxx\b\b\b\b\b\b\b\b\b\bZxxxxQQxxxx \u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C^C\r\n\r\u001b[?2004l\r\u001b[?2004h\u001b[?2004l\r\r\n\u001b[?2004h[user@host rec103]$ echo beta00 beta01 beta02 beta03 beta04 beta05 beta06 beta07 \r beta08 beta09 beta10 beta11 beta12 beta13 beta14 beta15 beta16 beta17 beta18 be \rta19\b\b\b\r\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\b\r\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\b\b\b\bAeta07 beta08 beta09 beta10 beta11 beta12 beta13 beta14 beta15 beta16 beta17 beta18 beta19\u001b[A\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CBeta07 beta08 beta09 beta10 beta11 beta12 beta13 beta14 beta15 beta16 beta17 beta18 beta19\u001b[A\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\b\b\bCbABeta07 beta08 beta09 beta10 beta11 beta12 beta13 beta14 beta15 beta16 beta17 beta18 beta19\u001b[A\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[CDbABeta07 beta08 beta09 beta10 beta11 beta12 beta13 beta14 beta15 beta16 beta17 beta18 beta19\u001b[A\u001b[A\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\u001b[C\r\n\r\n\r\r\n\u001b[?2004l\rbeta00 beta01 beta02 beta03 beta04 beta05 beta06 CDbABeta07 beta08 beta09 beta10 beta11 beta12 beta13 beta14 beta15 beta16 beta17 beta18 beta19\r\n\u001b[?2004h[user@host rec103]$ "};

function writeAsync(term, data) {
    return new Promise(resolve => term.write(data, resolve));
}

function settleWrites(term) {
    return new Promise(resolve => term.write('', resolve));
}

function snapshotBufferLines(term) {
    const buf = term.buffer.active;
    const lines = [];
    for (let y = 0; y < buf.length; y++) {
        const line = buf.getLine(y);
        lines.push({
            text: line ? line.translateToString(true) : '',
            isWrapped: !!(line && line.isWrapped),
        });
    }
    while (lines.length > 0 && lines[lines.length - 1].text === '') {
        lines.pop();
    }
    return lines;
}

function countDiffLines(expected, actual) {
    const len = Math.max(expected.length, actual.length);
    let diffs = 0;
    for (let i = 0; i < len; i++) {
        const a = expected[i]?.text ?? '';
        const b = actual[i]?.text ?? '';
        const aw = expected[i]?.isWrapped ?? false;
        const bw = actual[i]?.isWrapped ?? false;
        if (a !== b || aw !== bw) diffs++;
    }
    return diffs;
}

async function runReplayPlanInXterm(t, plan, { finalCols, finalRows }) {
    const initCols = plan.cols || 80;
    const initRows = plan.rows || finalRows;
    const term = new BundledTerminal({
        cols: initCols,
        rows: initRows,
        scrollback: 1000,
        allowProposedApi: true,
    });
    installOn(term);
    t.after(() => term.dispose());
    for (let i = 0; i < plan.segments.length; i++) {
        const seg = plan.segments[i];
        const segCols = seg.cols || term.cols;
        if (i > 0 && segCols !== term.cols) {
            term.resize(segCols, term.rows);
        }
        await writeAsync(term, seg.text);
    }
    if (term.cols !== finalCols || term.rows !== finalRows) {
        term.resize(finalCols, finalRows);
    }
    return snapshotBufferLines(term);
}

function createRestoreHarness({ viewportCols = 80, viewportRows = 24 } = {}) {
    const ctx = loadVm();
    vm.runInContext(src('tab-serialize.js'), ctx, { filename: 'tab-serialize.js' });
    vm.runInContext(src('restore-content.js'), ctx, { filename: 'restore-content.js' });
    vm.runInContext(src('unicode-width.js'), ctx, { filename: 'unicode-width.js' });
    ctx.window.__unicodeWidth = ctx.__unicodeWidth;
    ctx.applyHighlight = data => data;
    ctx._settingsConfig.restoreLocalContent = true;
    ctx.ClipboardAddon = class { activate() {} dispose() {} };
    ctx.WebglAddon = class { activate() {} dispose() {} onContextLoss() {} };
    ctx._createWebLinksAddon = () => ({ activate() {}, dispose() {} });

    const viewport = { cols: viewportCols, rows: viewportRows };
    const createdTerms = [];

    ctx.Terminal = class extends BundledTerminal {
        constructor(opts) {
            super(opts);
            createdTerms.push(this);
        }
        open(parent) {
            const el = ctx.document.createElement('div');
            el.classList.add('xterm');
            parent.appendChild(el);
            Object.defineProperty(this, 'element', { value: el, configurable: true });
        }
        focus() {}
    };

    ctx.FitAddon = class {
        activate(term) { this._term = term; }
        dispose() {}
        proposeDimensions() {
            const parent = this._term?.element?.parentElement;
            if (!parent || parent.clientWidth <= 0 || parent.clientHeight <= 0) return undefined;
            return { cols: viewport.cols, rows: viewport.rows };
        }
        fit() {
            const dim = this.proposeDimensions();
            if (!dim || !this._term) return;
            if (this._term.cols !== dim.cols || this._term.rows !== dim.rows) {
                this._term.resize(dim.cols, dim.rows);
            }
        }
    };

    const origCreateWrap = ctx.createTermWrap;
    ctx.createTermWrap = function (tab) {
        const res = origCreateWrap(tab);
        Object.defineProperty(res.inner, 'clientWidth', {
            get() { return res.wrap.parentElement && res.wrap.classList.contains('active') ? viewport.cols * 9 : 0; },
        });
        Object.defineProperty(res.inner, 'clientHeight', {
            get() { return res.wrap.parentElement && res.wrap.classList.contains('active') ? viewport.rows * 20 : 0; },
        });
        return res;
    };

    let profilesHandler = null;
    ctx.ipcRenderer.once = (ch, fn) => { if (ch === 'profiles') profilesHandler = fn; };
    ctx.ipcRenderer.invoke = (cmd) => {
        if (cmd === 'get-local-shells') return Promise.resolve([]);
        return Promise.resolve({});
    };

    return {
        ctx,
        async restoreLastTabs(lastTabs) {
            ctx.TabManager.init();
            assert.ok(profilesHandler, 'TabManager.init registered the profiles handler');
            await profilesHandler({}, { profiles: [], sshProfiles: [], lastTabs });
        },
        disposeAll() {
            for (const term of createdTerms) {
                try { term.dispose(); } catch {}
            }
        },
    };
}

test('Issue #109: legacy-bash80 fixture triggers 512-col over-estimation in inferReplayCols, while legacy and new-format replay match live 80x24 with 0 diff lines', async t => {
    const { cols, rows, content } = LEGACY_BASH80;
    assert.equal(cols, 80);
    assert.equal(rows, 24);

    // (a) Standalone inferReplayCols remains exported and reproduces the 512-col over-estimation
    assert.equal(inferReplayCols(content), MAX_REPLAY_COLS);
    assert.equal(inferReplayCols(content, wcwidth), MAX_REPLAY_COLS);

    // (b) buildReplayPlan on a legacy v1.2.5 archive (no savedCols/savedRows/savedSegments)
    //     uses viewportCols (80) directly without running inferReplayCols
    const legacyPlan = buildReplayPlan({
        content,
        savedCols: null,
        savedRows: null,
        savedSegments: null,
        viewportCols: 80,
        viewportRows: 24,
    });
    assert.equal(legacyPlan.cols, 80, 'legacy archive resolves to viewport width 80, never 512');
    assert.equal(legacyPlan.rows, 24);
    assert.equal(legacyPlan.segments.length, 1);
    assert.equal(legacyPlan.segments[0].cols, 80);
    assert.equal(legacyPlan.needsViewportCols, true);
    assert.equal(legacyPlan.needsViewportRows, true);

    const newFormatPlan = buildReplayPlan({
        content,
        savedCols: 80,
        savedRows: 24,
        savedSegments: null,
        viewportCols: 80,
        viewportRows: 24,
    });
    assert.equal(newFormatPlan.cols, 80);
    assert.equal(newFormatPlan.rows, 24);
    assert.equal(newFormatPlan.needsViewportCols, false);
    assert.equal(newFormatPlan.needsViewportRows, false);

    // (c) Real xterm.js live 80x24 reference buffer
    const liveTerm = new BundledTerminal({ cols: 80, rows: 24, scrollback: 1000, allowProposedApi: true });
    installOn(liveTerm);
    t.after(() => liveTerm.dispose());
    await writeAsync(liveTerm, content);
    const liveLines = snapshotBufferLines(liveTerm);
    assert.ok(liveLines.length > 10, 'fixture produces multi-line wrapped bash history');

    // Positive red control: replaying at inferReplayCols (512) then resizing to 80 corrupts screen lines
    const inferredTerm = new BundledTerminal({ cols: inferReplayCols(content), rows: 24, scrollback: 1000, allowProposedApi: true });
    installOn(inferredTerm);
    t.after(() => inferredTerm.dispose());
    await writeAsync(inferredTerm, replayPayload(content));
    inferredTerm.resize(80, 24);
    const inferredLines = snapshotBufferLines(inferredTerm);
    const inferredDiffs = countDiffLines(liveLines, inferredLines);
    assert.ok(
        inferredDiffs >= 20,
        `expected 512-col inferred replay to corrupt >=20 lines (proving fixture fidelity), got ${inferredDiffs}`,
    );

    // Green path 1: legacy v1.2.5 archive -> 0 diff lines vs live 80x24
    const legacyLines = await runReplayPlanInXterm(t, legacyPlan, { finalCols: 80, finalRows: 24 });
    assert.equal(countDiffLines(liveLines, legacyLines), 0, 'legacy v1.2.5 archive replay has 0 diff lines vs live 80x24');
    assert.deepEqual(legacyLines, liveLines);

    // Green path 2: new-format archive (savedCols=80, savedRows=24) -> 0 diff lines vs live 80x24
    const newFormatLines = await runReplayPlanInXterm(t, newFormatPlan, { finalCols: 80, finalRows: 24 });
    assert.equal(countDiffLines(liveLines, newFormatLines), 0, 'new-format archive replay has 0 diff lines vs live 80x24');
    assert.deepEqual(newFormatLines, liveLines);

    // Green path 3: full renderer restore harness (TabManager.init -> wireTerminal -> FitAddon)
    const h = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'LegacyBash80',
        type: 'local',
        command: 'bash.exe',
        args: [],
        content,
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    assert.equal(tab._contentCols, undefined);
    assert.equal(tab._contentRows, undefined);
    assert.equal(tab._contentColSegments, undefined);
    h.ctx.wireTerminal(tab, 'local_bash80');
    assert.equal(tab.term.cols, 80, 'wireTerminal replays legacy v1.2.5 tab at live 80-col viewport, never 512');
    await settleWrites(tab.term);
    h.ctx.__tq.advance(50);
    assert.equal(tab.term.cols, 80);
    assert.equal(tab.term._ztermNeedsPostReplayFit, false);
    const harnessLines = snapshotBufferLines(tab.term);
    assert.equal(countDiffLines(liveLines, harnessLines), 0, 'full renderer restore harness reproduces live 80x24 with 0 diff lines');
    assert.deepEqual(harnessLines, liveLines);
});

test('Issue #109: resolveReplayDimensions and buildReplayPlan return null cols when both savedCols and viewportCols are absent (no hidden widening to 512)', () => {
    const { content } = LEGACY_BASH80;
    const replay = replayPayload(content);

    assert.deepEqual(
        resolveReplayDimensions({ savedCols: null, savedRows: null, viewportCols: null, viewportRows: null, replay, charWidth: wcwidth }),
        { cols: null, rows: null },
        'missing savedCols and viewportCols yields cols: null instead of inferred 512',
    );
    assert.deepEqual(
        resolveReplayDimensions({ savedCols: null, savedRows: null, viewportCols: null, viewportRows: 24, replay, charWidth: wcwidth }),
        { cols: null, rows: 24 },
        'viewportRows still resolves cleanly while cols stays null',
    );
    assert.deepEqual(
        resolveReplayDimensions({ savedCols: null, savedRows: 30, viewportCols: null, viewportRows: 24, replay, charWidth: wcwidth }),
        { cols: null, rows: 30 },
        'savedRows takes precedence while cols stays null',
    );

    const plan = buildReplayPlan({
        content,
        savedCols: null,
        savedRows: null,
        savedSegments: null,
        viewportCols: null,
        viewportRows: null,
        charWidth: wcwidth,
    });
    assert.equal(plan.cols, null, 'buildReplayPlan keeps cols null when both savedCols and viewportCols are null');
    assert.equal(plan.rows, null);
    assert.equal(plan.segments.length, 1);
    assert.equal(plan.segments[0].cols, null);
    assert.equal(plan.needsViewportCols, true);
    assert.equal(plan.needsViewportRows, true);
});

test('Issue #109: untracked legacy prefix containing legacy-bash80 before a tracked segment stays at viewport width (80), never 512', async t => {
    const { content } = LEGACY_BASH80;
    const suffix = '\r\ntracked-suffix-line\r\n';

    // Case 1: tracked suffix at same 80 cols -> prefix resolves to 80 and coalesces cleanly
    const sameWidthPlan = buildReplayPlan({
        content: content + suffix,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: content.length, cols: 80 }],
        viewportCols: 80,
        viewportRows: 24,
        charWidth: wcwidth,
    });
    assert.equal(sameWidthPlan.cols, 80, 'untracked legacy prefix stays at 80 cols, never 512');
    assert.equal(sameWidthPlan.segments.length, 1);
    assert.equal(sameWidthPlan.segments[0].cols, 80);
    assert.equal(sameWidthPlan.needsViewportCols, true);

    // Case 2: tracked suffix narrower (60 cols) -> prefix uses 80-col viewport, suffix keeps 60 cols
    const narrowerSuffixPlan = buildReplayPlan({
        content: content + suffix,
        savedCols: 60,
        savedRows: 24,
        savedSegments: [{ offset: content.length, cols: 60 }],
        viewportCols: 80,
        viewportRows: 24,
        charWidth: wcwidth,
    });
    assert.equal(narrowerSuffixPlan.cols, 80, 'untracked legacy prefix stays at viewport 80 cols instead of 512 or 60');
    assert.equal(narrowerSuffixPlan.segments.length, 2);
    assert.equal(narrowerSuffixPlan.segments[0].cols, 80);
    assert.equal(narrowerSuffixPlan.segments[1].cols, 60);
    assert.equal(narrowerSuffixPlan.needsViewportCols, true);

    // Case 3: viewportCols omitted -> prefix falls back to first tracked segment cols (80), never 512
    const omittedViewportPlan = buildReplayPlan({
        content: content + suffix,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: content.length, cols: 80 }],
        viewportCols: null,
        viewportRows: 24,
        charWidth: wcwidth,
    });
    assert.equal(omittedViewportPlan.cols, 80, 'omitted viewportCols falls back to tracked segment width 80, never 512');
    assert.equal(omittedViewportPlan.segments.length, 1);
    assert.equal(omittedViewportPlan.needsViewportCols, true);

    // End-to-end xterm check for Case 1: matches live 80x24 of (content + suffix) with 0 diff lines
    const liveTerm = new BundledTerminal({ cols: 80, rows: 24, scrollback: 1000, allowProposedApi: true });
    installOn(liveTerm);
    t.after(() => liveTerm.dispose());
    await writeAsync(liveTerm, content + suffix);
    const liveLines = snapshotBufferLines(liveTerm);

    const replayedLines = await runReplayPlanInXterm(t, sameWidthPlan, { finalCols: 80, finalRows: 24 });
    assert.equal(countDiffLines(liveLines, replayedLines), 0, 'untracked legacy-bash80 prefix + tracked suffix replays with 0 diff lines');
    assert.deepEqual(replayedLines, liveLines);
});
