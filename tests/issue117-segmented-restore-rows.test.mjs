// Regression tests for GitHub Issue #117:
// Segmented restart-restore previously only recorded `{ offset, cols }`, so
// `ESC[H ESC[2J` (Ctrl+L) before a viewport height change wiped the wrong number
// of rows on replay (dropping scrollback lines when resized taller, or
// resurrecting cleared lines when resized shorter).
//
// Exercises REAL vendored src/vendor/xterm.js + REAL restore-content.js,
// unicode-width.js, tab-serialize.js, terminal.js, tabs.js, ipc.js, and main.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { loadVm } from './helpers/renderer-vm.mjs';

const require = createRequire(import.meta.url);
require('../src/vendor/xterm.js');
const BundledTerminal = globalThis.TabbyXterm.Terminal;
const {
    appendContentWithCols,
    appendTabCapture,
    normalizeColSegments,
    buildReplayPlan,
    replayPayload,
    restoreTabCapture,
    serializeTabCapture,
    REPLAY_EPILOGUE,
    MAX_CONTENT_COL_SEGMENTS,
} = require('../src/renderer/restore-content.js');

const src = name => readFileSync(new URL('../src/renderer/' + name, import.meta.url), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));

function bufferLines(term) {
    const buf = term.buffer.active;
    const lines = [];
    for (let y = 0; y < buf.length; y++) {
        const line = buf.getLine(y);
        lines.push(line ? line.translateToString(true) : '');
    }
    return lines;
}

const nonEmptyLines = lines => lines.filter(l => l.trim() !== '');

function writeAsync(term, data) {
    return new Promise(resolve => term.write(data, resolve));
}

async function settleReplay(term, maxTurns = 50) {
    for (let i = 0; i < maxTurns; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (!term._ztermReplayPending && !term._ztermReplayQueueing) {
            await new Promise(resolve => term.write('', resolve));
            if (!term._ztermReplayPending && !term._ztermReplayQueueing) return;
        }
    }
    throw new Error('settleReplay timed out while replay was still pending');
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
    ctx._wireSmoothCursorWebgl = () => ({ _adapter: null, setOptions() {}, dispose() {} });

    const mainSrc = src('main.js');
    vm.runInContext(
        mainSrc.slice(mainSrc.indexOf('function saveConfig()'), mainSrc.indexOf('setInterval(() => { saveConfig(); }')),
        ctx,
        { filename: 'main.js' },
    );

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
    const savedPayloads = [];
    ctx.ipcRenderer.invoke = (cmd, payload) => {
        if (cmd === 'get-local-shells') return Promise.resolve([]);
        if (cmd === 'save-last-tabs') {
            savedPayloads.push(payload);
            return Promise.resolve();
        }
        if (cmd === 'ssh-connect') return new Promise(() => {});
        return Promise.resolve({});
    };

    return {
        ctx,
        viewport,
        createdTerms,
        savedPayloads,
        resizeViewport(cols, rows, tab) {
            viewport.cols = cols;
            viewport.rows = rows;
            if (tab?.term && tab?.fitAddon) {
                ctx._fitWithScroll(tab.term, tab.fitAddon, tab.term.element.parentElement);
            }
        },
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

async function runClearResizeScenario({ cols = 80, rowsAtClear, rowsAfter, clearSeq }) {
    const s1 = createRestoreHarness({ viewportCols: cols, viewportRows: rowsAtClear });
    s1.ctx.TabManager._restored = true;
    const tab1 = { id: 't_1', name: 'L', type: 'local', command: 'bash.exe', args: [], connected: true };
    s1.ctx.TabManager.tabs.push(tab1);
    s1.ctx.TabManager.activeId = tab1.id;
    s1.ctx.wireTerminal(tab1, 'local_1');
    s1.ctx.__tq.advance(50);

    const emit = async (data) => {
        s1.ctx.__emit('pty-output', { tabId: 'local_1', data });
        await settleReplay(tab1.term);
    };

    let out = '$ seq 60\r\n';
    for (let i = 1; i <= 60; i++) {
        out += 'line ' + String(i).padStart(2, '0') + '\r\n';
    }
    await emit(out + '$ ');
    await emit(clearSeq + '$ ');
    s1.resizeViewport(cols, rowsAfter, tab1);
    await emit('echo after\r\nafter\r\n$ ');

    const live = nonEmptyLines(bufferLines(tab1.term));
    await s1.ctx.saveConfig();
    const persisted = clone(s1.savedPayloads[s1.savedPayloads.length - 1]);
    s1.disposeAll();

    const s2 = createRestoreHarness({ viewportCols: cols, viewportRows: rowsAfter });
    await s2.restoreLastTabs(persisted);
    const tab2 = s2.ctx.TabManager.tabs[0];
    s2.ctx.wireTerminal(tab2, 'local_2');
    await settleReplay(tab2.term);
    s2.ctx.__tq.advance(50);
    await settleReplay(tab2.term);
    const restored = nonEmptyLines(bufferLines(tab2.term));
    const finalCols = tab2.term.cols;
    const finalRows = tab2.term.rows;
    s2.disposeAll();

    return { live, restored, persisted: persisted[0], finalCols, finalRows };
}

test('Issue #117 repro (red vs green): Ctrl+L before height increase (20->30) and decrease (30->20), same height control, and ESC[3J', async t => {
    // 1. Red-vs-green: 20 rows -> Ctrl+L -> resize to 30 rows -> 45 non-empty lines preserved (was 35!)
    const taller = await runClearResizeScenario({ rowsAtClear: 20, rowsAfter: 30, clearSeq: '\x1b[H\x1b[2J' });
    assert.equal(taller.live.length, 45);
    assert.equal(taller.restored.length, 45, 'Ctrl+L 20->30 must not lose 10 scrollback lines on restore');
    assert.deepEqual(taller.restored, taller.live, 'Ctrl+L 20->30 restored lines match live verbatim');
    assert.equal(taller.finalRows, 30);
    assert.equal(taller.persisted.contentColSegments.length, 2, 'rows transition splits segments even when cols stays 80');

    // Negative control: replaying at only final rows (30) drops lines 32..41 down to 35 lines
    const buggyTaller = new BundledTerminal({ cols: 80, rows: 30, scrollback: 1000, allowProposedApi: true });
    t.after(() => buggyTaller.dispose());
    await writeAsync(buggyTaller, replayPayload(taller.persisted.content));
    assert.equal(nonEmptyLines(bufferLines(buggyTaller)).length, 35, 'single-height 30-row replay drops 10 lines');

    // 2. Red-vs-green: 30 rows -> Ctrl+L -> resize to 20 rows -> 35 non-empty lines preserved (was 45!)
    const shorter = await runClearResizeScenario({ rowsAtClear: 30, rowsAfter: 20, clearSeq: '\x1b[H\x1b[2J' });
    assert.equal(shorter.live.length, 35);
    assert.equal(shorter.restored.length, 35, 'Ctrl+L 30->20 must not resurrect 10 cleared lines on restore');
    assert.deepEqual(shorter.restored, shorter.live, 'Ctrl+L 30->20 restored lines match live verbatim');
    assert.equal(shorter.finalRows, 20);

    // Negative control: replaying at only final rows (20) resurrects cleared lines up to 45 lines
    const buggyShorter = new BundledTerminal({ cols: 80, rows: 20, scrollback: 1000, allowProposedApi: true });
    t.after(() => buggyShorter.dispose());
    await writeAsync(buggyShorter, replayPayload(shorter.persisted.content));
    assert.equal(nonEmptyLines(bufferLines(buggyShorter)).length, 45, 'single-height 20-row replay resurrects 10 lines');

    // 3. Control: same height 30 -> 30 stays lean (omits contentColSegments) and matches 35/35
    const same = await runClearResizeScenario({ rowsAtClear: 30, rowsAfter: 30, clearSeq: '\x1b[H\x1b[2J' });
    assert.equal(same.live.length, 35);
    assert.deepEqual(same.restored, same.live);
    assert.equal('contentColSegments' in same.persisted, false, 'single-geometry tab omits contentColSegments');

    // 4. ESC[3J control in both directions -> 3/3 lines
    for (const [r1, r2] of [[20, 30], [30, 20]]) {
        const j3 = await runClearResizeScenario({ rowsAtClear: r1, rowsAfter: r2, clearSeq: '\x1b[H\x1b[2J\x1b[3J' });
        assert.equal(j3.live.length, 3);
        assert.deepEqual(j3.restored, j3.live);
    }
});

test('Issue #117: post-restart height change on previously single-geometry tab preserves Session 1 row count across second restart', async t => {
    const s1 = createRestoreHarness({ viewportCols: 80, viewportRows: 20 });
    t.after(() => s1.disposeAll());
    s1.ctx.TabManager._restored = true;
    const tab1 = { id: 't_1', name: 'L', type: 'local', command: 'bash.exe', args: [], connected: true };
    s1.ctx.TabManager.tabs.push(tab1);
    s1.ctx.TabManager.activeId = tab1.id;
    s1.ctx.wireTerminal(tab1, 'local_1');
    s1.ctx.__tq.advance(50);

    let out = '$ seq 60\r\n';
    for (let i = 1; i <= 60; i++) out += 'line ' + String(i).padStart(2, '0') + '\r\n';
    s1.ctx.__emit('pty-output', { tabId: 'local_1', data: out + '$ \x1b[H\x1b[2Jready\r\n' });
    await settleReplay(tab1.term);
    await s1.ctx.saveConfig();
    const persisted1 = clone(s1.savedPayloads[s1.savedPayloads.length - 1]);
    assert.equal('contentColSegments' in persisted1[0], false, 'session 1 is lean single-geometry');

    // Session 2 restores at 80x30, then emits new output at 80x30
    const s2 = createRestoreHarness({ viewportCols: 80, viewportRows: 30 });
    t.after(() => s2.disposeAll());
    await s2.restoreLastTabs(persisted1);
    const tab2 = s2.ctx.TabManager.tabs[0];
    assert.deepEqual(clone(tab2._contentColSegments), [{ offset: 0, cols: 80, rows: 20 }]);
    s2.ctx.wireTerminal(tab2, 'local_2');
    await settleReplay(tab2.term);
    s2.ctx.__tq.advance(50);
    await settleReplay(tab2.term);
    // Append new output after the restored epilogue newline so Session 2 and
    // Session 3 start from the exact same line boundary.
    s2.ctx.__emit('pty-output', { tabId: 'local_2', data: '\r\nafter-second-start\r\n$ ' });
    await settleReplay(tab2.term);
    const live2 = nonEmptyLines(bufferLines(tab2.term));
    await s2.ctx.saveConfig();
    const persisted2 = clone(s2.savedPayloads[s2.savedPayloads.length - 1]);
    assert.equal(persisted2[0].contentColSegments.length, 2, 'session 2 records both 80x20 prefix and 80x30 suffix');

    // Session 3 restores at 80x30 and still matches live2 line-for-line
    const s3 = createRestoreHarness({ viewportCols: 80, viewportRows: 30 });
    t.after(() => s3.disposeAll());
    await s3.restoreLastTabs(persisted2);
    const tab3 = s3.ctx.TabManager.tabs[0];
    s3.ctx.wireTerminal(tab3, 'local_3');
    await settleReplay(tab3.term);
    s3.ctx.__tq.advance(50);
    await settleReplay(tab3.term);
    assert.deepEqual(nonEmptyLines(bufferLines(tab3.term)), live2);
});

test('window-drag height/width jitter coalesces zero-output transitions and keeps steady-state hot path zero-sort/zero-alloc', async t => {
    // 1. Live harness: 320 consecutive height/width changes with zero output between two emits -> 2 segments
    const h = createRestoreHarness({ viewportCols: 80, viewportRows: 20 });
    t.after(() => h.disposeAll());
    h.ctx.TabManager._restored = true;
    const tab = { id: 't_drag', name: 'Drag', type: 'local', command: 'bash.exe', args: [], connected: true };
    h.ctx.TabManager.tabs.push(tab);
    h.ctx.TabManager.activeId = tab.id;
    h.ctx.wireTerminal(tab, 'local_drag');
    h.ctx.__tq.advance(50);

    h.ctx.__emit('pty-output', { tabId: 'local_drag', data: 'first\r\n' });
    await settleReplay(tab.term);
    for (let r = 21; r <= 340; r++) {
        const clampedRows = 12 + (r % 25);
        const clampedCols = 70 + (r % 40);
        h.resizeViewport(clampedCols, clampedRows, tab);
    }
    h.resizeViewport(96, 33, tab);
    h.ctx.__emit('pty-output', { tabId: 'local_drag', data: 'second\r\n' });
    await settleReplay(tab.term);

    assert.deepEqual(clone(tab._contentColSegments), [
        { offset: 0, cols: 80, rows: 20 },
        { offset: 7, cols: 96, rows: 33 },
    ]);

    // 2. Direct capture / normalizeColSegments geometry invariants + MAX_CONTENT_COL_SEGMENTS cap
    const origSort = Array.prototype.sort;
    let sortCalls = 0;
    Array.prototype.sort = function (...args) {
        sortCalls++;
        return origSort.apply(this, args);
    };
    try {
        const liveTab = {};
        appendTabCapture(liveTab, 'a\n', 80, 20);
        const segRef = liveTab._contentColSegments;
        appendTabCapture(liveTab, 'b\n', 80, 20);
        assert.equal(liveTab._contentColSegments, segRef, 'same (cols, rows) reuses segments array reference');

        // Same cols, different rows splits cleanly
        appendTabCapture(liveTab, 'c\n', 80, 30);
        assert.deepEqual(liveTab._contentColSegments, [
            { offset: 0, cols: 80, rows: 20 },
            { offset: 4, cols: 80, rows: 30 },
        ]);
        assert.equal(sortCalls, 0, 'steady and transition hot path perform zero Array.sort calls');
    } finally {
        Array.prototype.sort = origSort;
    }

    const deduped = normalizeColSegments([
        { offset: 0, cols: 80, rows: 20 },
        { offset: 0, cols: 80, rows: 30 },
        { offset: 5, cols: 80, rows: 30 },
        { offset: 5, cols: 80, rows: 25 },
        { offset: 12, cols: 80, rows: 25 },
    ], 100);
    assert.deepEqual(deduped, [
        { offset: 0, cols: 80, rows: 30 },
        { offset: 5, cols: 80, rows: 25 },
    ]);

    const huge = [];
    for (let i = 0; i < 350; i++) {
        huge.push({ offset: i * 10, cols: 80, rows: 15 + (i % 30) });
    }
    const bounded = normalizeColSegments(huge, 10000);
    assert.ok(bounded.length <= MAX_CONTENT_COL_SEGMENTS);
    assert.deepEqual(bounded[0], { offset: 0, cols: 80, rows: 15 });
    assert.deepEqual(bounded[bounded.length - 1], huge[huge.length - 1]);
});

test('backwards compatibility: legacy contentColSegments without rows preserve existing replay behavior', async t => {
    const legacyEntry = {
        name: 'LegacySegNoRows',
        type: 'local',
        command: 'bash.exe',
        args: [],
        content: 'one\r\ntwo\r\n',
        contentCols: 80,
        contentColSegments: [
            { offset: 0, cols: 120 },
            { offset: 5, cols: 80 },
        ],
    };
    const plan = buildReplayPlan({
        content: legacyEntry.content,
        savedCols: legacyEntry.contentCols,
        savedRows: null,
        savedSegments: legacyEntry.contentColSegments,
        viewportCols: 100,
        viewportRows: 26,
    });
    assert.equal(plan.cols, 120);
    assert.equal(plan.rows, 26);
    assert.equal(plan.needsViewportRows, true);
    assert.deepEqual(plan.segments.map(s => ({ cols: s.cols, rows: s.rows })), [
        { cols: 120, rows: 26 },
        { cols: 80, rows: 26 },
    ]);

    const tab = {};
    restoreTabCapture(tab, legacyEntry);
    assert.deepEqual(tab._contentColSegments, legacyEntry.contentColSegments, 'legacy segments without rows do not synthesize fake rows');
    assert.equal(tab._contentRows, undefined);
    const ser = serializeTabCapture(tab, { restoreEnabled: true });
    assert.deepEqual(ser.contentColSegments, legacyEntry.contentColSegments);

    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 26 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([legacyEntry]);
    const restoredTab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(restoredTab, 'local_legacy');
    await settleReplay(restoredTab.term);
    h.ctx.__tq.advance(50);
    assert.equal(restoredTab.term.cols, 100);
    assert.equal(restoredTab.term.rows, 26);
    assert.deepEqual(nonEmptyLines(bufferLines(restoredTab.term)), ['one', 'two']);

    // Mixed legacy (no rows) + new (with rows) segments keep each segment's contract
    const mixedPlan1 = buildReplayPlan({
        content: 'old_part\r\nnew_part\r\n',
        savedCols: 80,
        savedRows: null,
        savedSegments: [
            { offset: 0, cols: 80 },
            { offset: 10, cols: 80, rows: 30 },
        ],
        viewportCols: 80,
        viewportRows: 22,
    });
    assert.equal(mixedPlan1.needsViewportRows, true);
    assert.deepEqual(mixedPlan1.segments.map(s => ({ cols: s.cols, rows: s.rows })), [
        { cols: 80, rows: 22 },
        { cols: 80, rows: 30 },
    ]);

    const mixedPlan2 = buildReplayPlan({
        content: 'old_with\r\ntail_leg\r\n',
        savedCols: 80,
        savedRows: null,
        savedSegments: [
            { offset: 0, cols: 80, rows: 18 },
            { offset: 10, cols: 80 },
        ],
        viewportCols: 80,
        viewportRows: 24,
    });
    assert.equal(mixedPlan2.needsViewportRows, true);
    assert.deepEqual(mixedPlan2.segments.map(s => ({ cols: s.cols, rows: s.rows })), [
        { cols: 80, rows: 18 },
        { cols: 80, rows: 24 },
    ]);

    // Head-trimming across a rows-only transition preserves shifted offsets and rows
    const trimHead = 'A'.repeat(20) + '\n';
    const trimMid = 'B'.repeat(20) + '\n';
    const trimTail = 'C'.repeat(20) + '\n';
    let trimState = { buffer: '', segments: [], cols: null, rows: null };
    trimState = appendContentWithCols(trimState, trimHead, 80, 20, 50);
    trimState = appendContentWithCols(trimState, trimMid, 80, 30, 50);
    assert.deepEqual(trimState.segments, [{ offset: 0, cols: 80, rows: 20 }, { offset: 21, cols: 80, rows: 30 }]);
    trimState = appendContentWithCols(trimState, trimTail, 80, 15, 50);
    assert.equal(trimState.buffer, trimMid + trimTail);
    assert.deepEqual(trimState.segments, [{ offset: 0, cols: 80, rows: 30 }, { offset: 21, cols: 80, rows: 15 }]);

    // Corrupt / out-of-range rows sanitize cleanly via normalizeColSegments
    const dirtyRows = normalizeColSegments([
        { offset: 0, cols: 80, rows: null },
        { offset: 5, cols: 80, rows: 0 },
        { offset: 10, cols: 80, rows: 999 },
        { offset: 15, cols: 80, rows: 'bad' },
        { offset: 20, cols: 80, rows: 20 },
        { offset: 25, cols: 80, rows: 20 },
    ], 100);
    assert.deepEqual(dirtyRows, [
        { offset: 0, cols: 80 },
        { offset: 10, cols: 80, rows: 200 },
        { offset: 15, cols: 80 },
        { offset: 20, cols: 80, rows: 20 },
    ]);
});

test('150-seed randomized cols + rows stress test matches live post-clear screen 150/150 and full scrollback >= 149/150', async () => {
    const totalSeeds = 150;
    const runSingleSeed = async (seed) => {
        let s = (seed * 2654435761) >>> 0;
        const rand = (max) => {
            s = (Math.imul(1664525, s) + 1013904223) >>> 0;
            return s % max;
        };

        let cols = 50 + rand(80); // 50..129
        let rows = 12 + rand(24); // 12..35
        const liveTerm = new BundledTerminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
        const liveTab = {};

        for (let step = 0; step < 40; step++) {
            const action = rand(10);
            let chunk = '';
            if (action < 4) {
                const count = 1 + rand(8);
                for (let k = 0; k < count; k++) {
                    const widthHint = 10 + rand(95);
                    chunk += `s${seed}_${step}_${k}_` + 'x'.repeat(Math.max(1, widthHint % 45)) + '\r\n';
                }
            } else if (action < 6) {
                const w = Math.max(10, cols - 10);
                chunk = '\r' + 'A'.repeat(w) + '\r' + 'B'.repeat(w) + '\r\n';
            } else if (action === 6) {
                chunk = '\x1b[H\x1b[2J$ ';
            } else if (action === 7) {
                chunk = `\r\x1b[Kstep_${step}\r\n`;
            } else {
                cols = 50 + rand(80);
                rows = 12 + rand(24);
                liveTerm.resize(cols, rows);
                continue;
            }
            appendTabCapture(liveTab, chunk, liveTerm.cols, liveTerm.rows);
            await writeAsync(liveTerm, chunk);
        }

        const endChunk = `END_${seed}\r\n$ `;
        appendTabCapture(liveTab, endChunk, liveTerm.cols, liveTerm.rows);
        await writeAsync(liveTerm, endChunk);
        const liveAll = nonEmptyLines(bufferLines(liveTerm));
        const liveActiveScreen = (() => {
            const buf = liveTerm.buffer.active;
            const out = [];
            for (let y = buf.ybase; y < buf.ybase + liveTerm.rows; y++) {
                const line = buf.getLine(y);
                const t = line ? line.translateToString(true) : '';
                if (t.trim()) out.push(t);
            }
            return out;
        })();
        liveTerm.dispose();

        liveTab.term = { cols, rows };
        const persisted = clone(serializeTabCapture(liveTab, { restoreEnabled: true }));
        const plan = buildReplayPlan({
            content: persisted.content,
            savedCols: persisted.contentCols,
            savedRows: persisted.contentRows,
            savedSegments: persisted.contentColSegments,
            viewportCols: cols,
            viewportRows: rows,
        });
        const restTerm = new BundledTerminal({
            cols: plan.cols || cols,
            rows: plan.rows || rows,
            scrollback: 1000,
            allowProposedApi: true,
        });
        for (let i = 0; i < plan.segments.length; i++) {
            const seg = plan.segments[i];
            if (i > 0) {
                const tc = seg.cols || restTerm.cols;
                const tr = seg.rows || restTerm.rows;
                if (tc !== restTerm.cols || tr !== restTerm.rows) restTerm.resize(tc, tr);
            }
            await writeAsync(restTerm, seg.text);
        }
        if (restTerm.cols !== cols || restTerm.rows !== rows) restTerm.resize(cols, rows);
        const restoredAll = nonEmptyLines(bufferLines(restTerm));
        const restoredActiveScreen = (() => {
            const buf = restTerm.buffer.active;
            const out = [];
            for (let y = buf.ybase; y < buf.ybase + restTerm.rows; y++) {
                const line = buf.getLine(y);
                const t = line ? line.translateToString(true) : '';
                if (t.trim()) out.push(t);
            }
            return out;
        })();
        restTerm.dispose();

        return {
            seed,
            screenMatch: JSON.stringify(liveActiveScreen) === JSON.stringify(restoredActiveScreen),
            fullMatch: JSON.stringify(liveAll) === JSON.stringify(restoredAll),
            liveActiveScreen,
            restoredActiveScreen,
        };
    };

    // Run seeds in concurrent batches so Windows setTimeout(0) ticks overlap across terminals.
    const results = [];
    for (let base = 1; base <= totalSeeds; base += 50) {
        const batch = [];
        for (let s = base; s < Math.min(base + 50, totalSeeds + 1); s++) {
            batch.push(runSingleSeed(s));
        }
        results.push(...await Promise.all(batch));
    }

    const screenMismatches = results.filter(r => !r.screenMatch);
    const fullMatches = results.filter(r => r.fullMatch).length;

    // 2. Full end-to-end renderer harness check across 10 multi-resize seeds.
    for (let seed = 1; seed <= 10; seed++) {
        const s1 = createRestoreHarness({ viewportCols: 70 + seed * 3, viewportRows: 14 + (seed % 12) });
        s1.ctx.TabManager._restored = true;
        const tab1 = { id: 't_h', name: 'H', type: 'local', command: 'bash.exe', args: [], connected: true };
        s1.ctx.TabManager.tabs.push(tab1);
        s1.ctx.TabManager.activeId = tab1.id;
        s1.ctx.wireTerminal(tab1, 'local_h1');
        s1.ctx.__tq.advance(50);

        let cols = tab1.term.cols;
        let rows = tab1.term.rows;
        for (let step = 0; step < 5; step++) {
            let block = '';
            for (let k = 0; k < 18; k++) block += `h_${seed}_${step}_${k}\r\n`;
            s1.ctx.__emit('pty-output', { tabId: 'local_h1', data: block + '\x1b[H\x1b[2J$ ' });
            await settleReplay(tab1.term);
            cols = 60 + ((seed * 17 + step * 19) % 65);
            rows = 12 + ((seed * 7 + step * 11) % 24);
            s1.resizeViewport(cols, rows, tab1);
        }
        s1.ctx.__emit('pty-output', { tabId: 'local_h1', data: `H_END_${seed}\r\n$ ` });
        await settleReplay(tab1.term);
        const live = nonEmptyLines(bufferLines(tab1.term));
        await s1.ctx.saveConfig();
        const persisted = clone(s1.savedPayloads[s1.savedPayloads.length - 1]);
        s1.disposeAll();

        const s2 = createRestoreHarness({ viewportCols: cols, viewportRows: rows });
        await s2.restoreLastTabs(persisted);
        const tab2 = s2.ctx.TabManager.tabs[0];
        s2.ctx.wireTerminal(tab2, 'local_h2');
        await settleReplay(tab2.term);
        s2.ctx.__tq.advance(50);
        await settleReplay(tab2.term);
        const restored = nonEmptyLines(bufferLines(tab2.term));
        s2.disposeAll();
        assert.deepEqual(restored, live, `full harness seed ${seed} matches live verbatim`);
    }

    // Full-scrollback comparison is the primary regression discriminator across random
    // resizes + Ctrl+L (since later outputs overwrite the active viewport), alongside
    // the 10-seed full harness check above and explicit red/green scenarios.
    assert.equal(
        screenMismatches.length,
        0,
        `expected 0 active-screen mismatches across ${totalSeeds} random cols+rows seeds: ${JSON.stringify(screenMismatches.slice(0, 3))}`,
    );
    assert.ok(
        fullMatches >= totalSeeds - 1,
        `expected at least ${totalSeeds - 1}/${totalSeeds} exact full-scrollback matches (only zero-output shrink->expand edge may shift 1 scrollback row), got ${fullMatches}`,
    );
});

test('restoreTabCapture backfills contentRows into legacy segments without rows across restore -> resize -> save -> restore', async t => {
    // 1. Legacy multi-segment save with outer contentRows=20 and segments omitting rows
    let seg0 = '';
    for (let i = 1; i <= 25; i++) seg0 += `leg90_${i}\r\n`;
    const seg1 = '\x1b[H\x1b[2J' + Array.from({ length: 10 }, (_, k) => `leg70_${k + 1}`).join('\r\n') + '\r\n';
    const legacyWithRows = {
        name: 'LegacyBackfill',
        type: 'local',
        command: 'bash.exe',
        args: [],
        content: seg0 + seg1,
        contentCols: 70,
        contentRows: 20,
        contentColSegments: [
            { offset: 0, cols: 90 },
            { offset: seg0.length, cols: 70 },
        ],
    };

    // Hydrating stamps contentRows=20 onto missing segments; coalescing works on mixed legacy+new saves
    const hydrated = {};
    restoreTabCapture(hydrated, legacyWithRows);
    assert.deepEqual(hydrated._contentColSegments, [
        { offset: 0, cols: 90, rows: 20 },
        { offset: seg0.length, cols: 70, rows: 20 },
    ]);

    const mixedTab = {};
    restoreTabCapture(mixedTab, {
        content: 'abcd1234',
        contentCols: 80,
        contentRows: 26,
        contentColSegments: [
            { offset: 0, cols: 80 },
            { offset: 4, cols: 80, rows: 26 },
        ],
    });
    assert.deepEqual(
        mixedTab._contentColSegments,
        [{ offset: 0, cols: 80, rows: 26 }],
        'backfilled legacy segment coalesces with adjacent same-geometry segment',
    );

    // 2. Restore #1 -> resize to 32 rows -> continue output -> save -> Restore #2 keeps legacy segments at 20 rows
    const h1 = createRestoreHarness({ viewportCols: 70, viewportRows: 20 });
    t.after(() => h1.disposeAll());
    await h1.restoreLastTabs([legacyWithRows]);
    const tab1 = h1.ctx.TabManager.tabs[0];
    h1.ctx.wireTerminal(tab1, 'local_r1');
    await settleReplay(tab1.term);
    h1.ctx.__tq.advance(50);
    await settleReplay(tab1.term);

    h1.resizeViewport(85, 32, tab1);
    const liveFollow = Array.from({ length: 12 }, (_, k) => `new85_${k + 1}`).join('\r\n') + '\r\n';
    h1.ctx.__emit('pty-output', { tabId: 'local_r1', data: liveFollow });
    await settleReplay(tab1.term);
    const liveAfterUse = nonEmptyLines(bufferLines(tab1.term));

    await h1.ctx.saveConfig();
    const persisted = clone(h1.savedPayloads[h1.savedPayloads.length - 1]);
    assert.equal(persisted[0].contentRows, 32);
    assert.deepEqual(persisted[0].contentColSegments, [
        { offset: 0, cols: 90, rows: 20 },
        { offset: seg0.length, cols: 70, rows: 20 },
        { offset: seg0.length + seg1.length + REPLAY_EPILOGUE.length, cols: 85, rows: 32 },
    ]);

    const h2 = createRestoreHarness({ viewportCols: 85, viewportRows: 32 });
    t.after(() => h2.disposeAll());
    await h2.restoreLastTabs(persisted);
    const tab2 = h2.ctx.TabManager.tabs[0];
    h2.ctx.wireTerminal(tab2, 'local_r2');
    await settleReplay(tab2.term);
    h2.ctx.__tq.advance(50);
    await settleReplay(tab2.term);
    const restoredRound2 = nonEmptyLines(bufferLines(tab2.term));
    assert.deepEqual(restoredRound2, liveAfterUse, 'round-2 restore reproduces exact live scrollback after legacy height backfill');
});
