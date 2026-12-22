// Regression tests for GitHub Issue #92:
// Restart-restore previously stored only a single `contentCols` / `contentRows`
// (the latest width when output arrived). Output emitted at 120 cols (such as
// `dnf` / `yum` CR progress bars) followed by narrowing the window to 80 cols
// and receiving later output at 80 cols replayed the entire buffer at 80 cols,
// wrapping in-place progress redraws into duplicated frames.
//
// Exercises REAL vendored src/vendor/xterm.js + REAL restore-content.js,
// unicode-width.js, terminal.js, tabs.js, ipc.js, settings.js, and main.js.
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
    appendContentWithCols,
    appendTabCapture,
    normalizeColSegments,
    buildReplayPlan,
    replayPayload,
    clearTabCapture,
    restoreTabCapture,
    serializeTabCapture,
    REPLAY_EPILOGUE,
    MAX_CONTENT_TAIL,
    MAX_CONTENT_COL_SEGMENTS,
    MAX_REPLAY_COLS,
} = require('../src/renderer/restore-content.js');

const src = name => readFileSync(new URL('../src/renderer/' + name, import.meta.url), 'utf8');

const clone = value => JSON.parse(JSON.stringify(value));

function displayWidth(text) {
    let w = 0;
    for (let i = 0; i < text.length;) {
        const cp = text.codePointAt(i);
        i += cp > 0xffff ? 2 : 1;
        const cw = wcwidth(cp);
        if (cw > 0) w += cw;
    }
    return w;
}

// Build realistic `dnf install` progress-bar output formatted for `cols`
// columns: 3 packages, each with 5 CR-overwritten `#` ticks and a final
// space-cleared completion line terminated by CRLF.
function buildDnfInstallStream(cols, { chinese = false, packages } = {}) {
    const pkgs = packages || [
        'kernel-core-6.8.12-300.fc40.x86_64',
        'glibc-common-2.39-17.fc40.x86_64',
        'openssl-libs-3.2.2-3.fc40.x86_64',
    ];
    const action = chinese ? '  正在安装    : ' : '  Installing  : ';
    let raw = '';
    pkgs.forEach((pkg, idx) => {
        const prefix = action + pkg + ' ';
        const suffix = ` ${idx + 1}/${pkgs.length}`;
        const inner = cols - displayWidth(prefix) - displayWidth(suffix) - 2;
        assert.ok(inner >= 12, `cols=${cols} must leave room for progress bar (inner=${inner})`);
        for (const pct of [0.2, 0.4, 0.6, 0.8, 1.0]) {
            const filled = Math.round(inner * pct);
            raw += '\r' + prefix + '[' + '#'.repeat(filled) + ' '.repeat(inner - filled) + ']' + suffix;
        }
        const pad = Math.max(1, cols - displayWidth(action + pkg) - displayWidth(suffix));
        raw += '\r' + action + pkg + ' '.repeat(pad) + suffix + '\r\n';
    });
    return raw;
}

function nonEmptyBufferLines(term) {
    const buf = term.buffer.active;
    const lines = [];
    for (let y = 0; y < buf.length; y++) {
        const line = buf.getLine(y);
        const text = line ? line.translateToString(true) : '';
        if (text) lines.push({ y, isWrapped: !!line.isWrapped, text });
    }
    return lines;
}

function writeAsync(term, data) {
    return new Promise(resolve => term.write(data, resolve));
}

// Wait until both multi-segment replay chaining and xterm's async WriteBuffer
// have completely drained (including any flushed pending live writes).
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

// Harness mounting REAL vendored xterm + REAL restore-content + unicode-width +
// terminal.js + tabs.js + ipc.js + saveConfig + saveTerminal.
function createRestoreHarness({ viewportCols = 120, viewportRows = 30 } = {}) {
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

// ── 1. Exact Issue #92 reproduction (red-vs-green proof) ─────────────────────

test('Issue #92 repro (red vs green): dnf at 120 cols -> narrow to 80 cols + 80-col output -> restart matches live line-for-line', async t => {
    const dnf120 = buildDnfInstallStream(120);
    const tail80 = 'Complete!\r\n[root@fc40 ~]# ls\r\nanaconda-ks.cfg  deploy.sh\r\n[root@fc40 ~]# ';

    // Session 1: live capture at 120x30, then narrow to 80x28 and receive 80-col output
    const s1 = createRestoreHarness({ viewportCols: 120, viewportRows: 30 });
    t.after(() => s1.disposeAll());
    s1.ctx.TabManager._restored = true;
    const tab1 = { id: 't_1', name: 'Fedora', type: 'ssh', host: '10.0.0.1', port: 22, user: 'root', connected: true };
    s1.ctx.TabManager.tabs.push(tab1);
    s1.ctx.TabManager.activeId = tab1.id;
    s1.ctx.wireTerminal(tab1, 'ssh_1');
    s1.ctx.__tq.advance(50);
    assert.equal(tab1.term.cols, 120);

    s1.ctx.__emit('pty-output', { tabId: 'ssh_1', data: dnf120 });
    await settleReplay(tab1.term);

    s1.resizeViewport(80, 28, tab1);
    assert.equal(tab1.term.cols, 80);
    assert.equal(tab1.term.rows, 28);

    s1.ctx.__emit('pty-output', { tabId: 'ssh_1', data: tail80 });
    await settleReplay(tab1.term);

    const liveLines = nonEmptyBufferLines(tab1.term).map(l => l.text);
    assert.ok(liveLines.every(l => !l.includes('###')), 'live 120->80 session has zero leaked progress ### bars');

    await s1.ctx.saveConfig();
    const persisted = clone(s1.savedPayloads[0]);
    assert.equal(persisted[0].contentCols, 80, 'latest contentCols remains 80 for backwards compatibility');
    assert.equal(persisted[0].contentRows, 28);
    assert.deepEqual(
        persisted[0].contentColSegments,
        [{ offset: 0, cols: 120, rows: 30 }, { offset: dnf120.length, cols: 80, rows: 28 }],
        'persisted contentColSegments records the 120 -> 80 transition offset',
    );

    // RED control: pre-fix single-width replay at 80 cols duplicates progress frames
    const buggyTerm = new BundledTerminal({ cols: 80, rows: 28, scrollback: 1000, allowProposedApi: true });
    installOn(buggyTerm);
    t.after(() => buggyTerm.dispose());
    await writeAsync(buggyTerm, replayPayload(persisted[0].content));
    const buggyLines = nonEmptyBufferLines(buggyTerm).map(l => l.text);
    assert.ok(
        buggyLines.some(l => l.includes('###')),
        'pre-fix single-80-col replay leaves duplicated ### progress bar frames on extra rows',
    );
    assert.notDeepEqual(buggyLines, liveLines);

    // GREEN path: restart at 80x28 with persisted segmented entry
    const s2 = createRestoreHarness({ viewportCols: 80, viewportRows: 28 });
    t.after(() => s2.disposeAll());
    await s2.restoreLastTabs(persisted);
    const restoredTab = s2.ctx.TabManager.tabs[0];
    s2.ctx.wireTerminal(restoredTab, 'ssh_2');
    assert.equal(restoredTab.term.cols, 120, 'segmented replay starts at segment 0 width (120 cols)');
    await settleReplay(restoredTab.term);
    s2.ctx.__tq.advance(50);

    assert.equal(restoredTab.term.cols, 80, 'terminal finishes at narrowed 80 cols');
    assert.equal(restoredTab.term.rows, 28);
    assert.equal(restoredTab.term._ztermNeedsPostReplayFit, false);
    const restoredLines = nonEmptyBufferLines(restoredTab.term).map(l => l.text);
    assert.deepEqual(
        restoredLines,
        liveLines,
        'segmented replay reproduces the live 120->80 session line-for-line',
    );
});

test('Issue #92 variant: dnf at 120 cols -> narrow to 80 cols WITHOUT later output saves lean single-width config and matches live', async t => {
    const dnf120 = buildDnfInstallStream(120);

    const s1 = createRestoreHarness({ viewportCols: 120, viewportRows: 30 });
    t.after(() => s1.disposeAll());
    s1.ctx.TabManager._restored = true;
    const tab1 = { id: 't_1', name: 'Fedora', type: 'local', command: 'bash.exe', args: [], connected: true };
    s1.ctx.TabManager.tabs.push(tab1);
    s1.ctx.TabManager.activeId = tab1.id;
    s1.ctx.wireTerminal(tab1, 'local_1');
    s1.ctx.__tq.advance(50);

    s1.ctx.__emit('pty-output', { tabId: 'local_1', data: dnf120 });
    await settleReplay(tab1.term);
    s1.resizeViewport(80, 28, tab1);
    const liveLines = nonEmptyBufferLines(tab1.term).map(l => l.text);

    await s1.ctx.saveConfig();
    const persisted = s1.savedPayloads[0];
    assert.equal(persisted[0].contentCols, 120);
    assert.equal('contentColSegments' in persisted[0], false, 'single-width tab omits contentColSegments to avoid config bloat');

    const s2 = createRestoreHarness({ viewportCols: 80, viewportRows: 28 });
    t.after(() => s2.disposeAll());
    await s2.restoreLastTabs(persisted);
    const tab2 = s2.ctx.TabManager.tabs[0];
    s2.ctx.wireTerminal(tab2, 'local_2');
    await settleReplay(tab2.term);
    s2.ctx.__tq.advance(50);

    assert.equal(tab2.term.cols, 80);
    assert.deepEqual(nonEmptyBufferLines(tab2.term).map(l => l.text), liveLines);
});

// ── 2. Multi-transition (140 -> 80 -> 110 cols, including CJK wide glyphs) ───

test('multi-transition 140 -> 80 -> 110 cols with CJK wide glyphs matches live session line-for-line', async t => {
    const part140 = buildDnfInstallStream(140, { chinese: true });
    const part80 = buildDnfInstallStream(80, {
        chinese: false,
        packages: ['zlib-1.3.1-1.fc40.x86_64', 'xz-libs-5.4.6-3.fc40.x86_64'],
    });
    const part110 = buildDnfInstallStream(110, {
        chinese: true,
        packages: ['curl-8.6.0-8.fc40.x86_64', 'git-core-2.45.2-1.fc40.x86_64'],
    }) + '[user@host ~]$ ';

    const s1 = createRestoreHarness({ viewportCols: 140, viewportRows: 35 });
    t.after(() => s1.disposeAll());
    s1.ctx.TabManager._restored = true;
    const tab1 = { id: 't_1', name: 'Multi', type: 'local', command: 'bash.exe', args: [], connected: true };
    s1.ctx.TabManager.tabs.push(tab1);
    s1.ctx.TabManager.activeId = tab1.id;
    s1.ctx.wireTerminal(tab1, 'local_1');
    s1.ctx.__tq.advance(50);

    s1.ctx.__emit('pty-output', { tabId: 'local_1', data: part140 });
    await settleReplay(tab1.term);

    s1.resizeViewport(80, 26, tab1);
    s1.ctx.__emit('pty-output', { tabId: 'local_1', data: part80 });
    await settleReplay(tab1.term);

    s1.resizeViewport(110, 32, tab1);
    s1.ctx.__emit('pty-output', { tabId: 'local_1', data: part110 });
    await settleReplay(tab1.term);

    const liveLines = nonEmptyBufferLines(tab1.term).map(l => l.text);
    assert.ok(liveLines.every(l => !l.includes('#')), 'live multi-transition session cleared all progress bars');

    await s1.ctx.saveConfig();
    const persisted = clone(s1.savedPayloads[0]);
    assert.deepEqual(persisted[0].contentColSegments, [
        { offset: 0, cols: 140, rows: 35 },
        { offset: part140.length, cols: 80, rows: 26 },
        { offset: part140.length + part80.length, cols: 110, rows: 32 },
    ]);

    const s2 = createRestoreHarness({ viewportCols: 110, viewportRows: 32 });
    t.after(() => s2.disposeAll());
    await s2.restoreLastTabs(persisted);
    const tab2 = s2.ctx.TabManager.tabs[0];
    s2.ctx.wireTerminal(tab2, 'local_2');
    assert.equal(tab2.term.cols, 140, 'starts at first segment width (140)');
    await settleReplay(tab2.term);
    s2.ctx.__tq.advance(50);

    assert.equal(tab2.term.cols, 110);
    assert.equal(tab2.term.rows, 32);
    assert.deepEqual(
        nonEmptyBufferLines(tab2.term).map(l => l.text),
        liveLines,
        '140 -> 80 -> 110 segmented replay with CJK matches live line-for-line',
    );
});

// ── 3. Head-trimming across MAX_CONTENT_TAIL & small maxTail ─────────────────

test('head-trimming shifts segment offsets accurately, collapses dropped prefix to last active segment, and handles surrogate boundary', async t => {
    // 3a: Pure cap trimming across 4 segments (140 -> 120 -> 90 -> 80)
    const s140 = 'A'.repeat(20) + '\n'; // 21
    const s120 = 'B'.repeat(20) + '\n'; // 21 (offset 21)
    const s90 = 'C'.repeat(20) + '\n';  // 21 (offset 42)
    const s80 = 'D'.repeat(20) + '\n';  // 21 (offset 63)

    let state = { buffer: '', segments: [], cols: null, rows: null };
    state = appendContentWithCols(state, s140, 140, 30, 50);
    state = appendContentWithCols(state, s120, 120, 30, 50);
    assert.deepEqual(state.segments, [{ offset: 0, cols: 140, rows: 30 }, { offset: 21, cols: 120, rows: 30 }]);

    // Total 63 > 50 -> raw cut drops 13 -> advances to newline at offset 21 (s140 dropped completely!)
    state = appendContentWithCols(state, s90, 90, 30, 50);
    assert.equal(state.buffer, s120 + s90);
    assert.deepEqual(state.segments, [{ offset: 0, cols: 120, rows: 30 }, { offset: 21, cols: 90, rows: 30 }]);

    // Total 63 > 50 again -> s120 dropped, s90 becomes offset 0, s80 becomes offset 21
    state = appendContentWithCols(state, s80, 80, 30, 50);
    assert.equal(state.buffer, s90 + s80);
    assert.deepEqual(state.segments, [{ offset: 0, cols: 90, rows: 30 }, { offset: 21, cols: 80, rows: 30 }]);

    // 3b: Raw cut landing on a low surrogate advances by 1 extra code unit and shifts offsets identically
    const emojiHead = 'x'.repeat(10) + '\uD83D\uDE00' + 'y'.repeat(10); // len 22, low surrogate at index 11
    const tailPart = 'Z'.repeat(8); // offset 22
    let surState = appendContentWithCols({ buffer: '', segments: [], cols: null, rows: null }, emojiHead, 120, 30, 100);
    // Combined len 30, maxTail 19 -> raw drop = 11 (lands on \uDE00!) -> extra +1 -> dropped = 12, no newline
    surState = appendContentWithCols(surState, tailPart, 80, 30, 19);
    assert.equal(surState.buffer, 'y'.repeat(10) + tailPart);
    assert.deepEqual(surState.segments, [{ offset: 0, cols: 120, rows: 30 }, { offset: 10, cols: 80, rows: 30 }]);

    // 3c: Full MAX_CONTENT_TAIL overflow with real dnf streams replays identically to live surviving lines
    const filler140 = ('LOG140 ' + 'x'.repeat(92) + '\r\n').repeat(1100); // ~111KB at 140
    const dnf120 = buildDnfInstallStream(120); // at 120
    const dnf100 = buildDnfInstallStream(100); // at 100
    const tail80 = 'after-trim-80\r\n';
    const big140 = filler140; // push over 131072 when combined with dnf120 + filler80
    const filler120 = ('LOG120 ' + 'y'.repeat(92) + '\r\n').repeat(300); // ~30KB

    let capState = { buffer: '', segments: [], cols: null, rows: null };
    capState = appendContentWithCols(capState, big140, 140, 30);
    capState = appendContentWithCols(capState, filler120 + dnf120, 120, 30);
    capState = appendContentWithCols(capState, dnf100, 100, 30);
    capState = appendContentWithCols(capState, tail80, 80, 30);

    assert.ok(capState.buffer.length <= MAX_CONTENT_TAIL, 'buffer stays bounded at MAX_CONTENT_TAIL');
    assert.equal(capState.segments[0].offset, 0);
    assert.equal(capState.segments[0].cols, 140, 'surviving 140-col tail keeps offset 0 at 140 cols');
    assert.deepEqual(capState.segments.map(s => s.cols), [140, 120, 100, 80]);

    // Verify buildReplayPlan on the trimmed state replays cleanly with zero leaked # bars
    const plan = buildReplayPlan({
        content: capState.buffer,
        savedCols: capState.cols,
        savedRows: capState.rows,
        savedSegments: capState.segments,
        charWidth: wcwidth,
    });
    assert.deepEqual(plan.segments.map(s => s.cols), [140, 120, 100, 80]);

    const term = new BundledTerminal({ cols: plan.cols, rows: 30, scrollback: 5000, allowProposedApi: true });
    installOn(term);
    t.after(() => term.dispose());
    for (let i = 0; i < plan.segments.length; i++) {
        if (i > 0) term.resize(plan.segments[i].cols, term.rows);
        await writeAsync(term, plan.segments[i].text);
    }
    const lines = nonEmptyBufferLines(term).map(l => l.text);
    assert.ok(lines.every(l => !l.includes('###')), 'all dnf bars after head-trim replay with zero duplicated frames');
    assert.equal(lines[lines.length - 1], 'after-trim-80');

    // 3d: buildReplayPlan also shifts savedSegments if an oversized raw config exceeds MAX_CONTENT_TAIL
    const oversizedRaw = 'P'.repeat(MAX_CONTENT_TAIL) + '\n' + 'AFTER_TRIM\r\n';
    const oversizedPlan = buildReplayPlan({
        content: oversizedRaw,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [
            { offset: 0, cols: 140 },
            { offset: MAX_CONTENT_TAIL + 1, cols: 80 },
        ],
    });
    assert.equal(oversizedPlan.segments.length, 1);
    assert.equal(oversizedPlan.segments[0].cols, 80);
    assert.equal(oversizedPlan.segments[0].text, 'AFTER_TRIM\r\n' + REPLAY_EPILOGUE);
});

// ── 4. Sanitization & alt-screen across segment boundaries ───────────────────

test('sanitization and alt-screen balancing preserve security invariants and exact offsets across segment boundaries', async t => {
    // 4a: Split allowed SGR sequence across segment boundary (\x1b[ in seg0, 32m in seg1)
    const splitSgr = 'seg0\x1b[' + '32mseg1\r\n';
    const sgrPlan = buildReplayPlan({
        content: splitSgr,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: 6, cols: 80 }],
    });
    assert.equal(sgrPlan.segments.length, 2);
    assert.equal(sgrPlan.segments[0].text, 'seg0\x1b[32m', 'atomic SGR is never split across segments');
    assert.equal(sgrPlan.segments[0].cols, 120);
    assert.equal(sgrPlan.segments[1].text, 'seg1\r\n' + REPLAY_EPILOGUE);
    assert.equal(sgrPlan.segments[1].cols, 80);

    // 4b: Disallowed CSI query split across segment boundary (\x1b[6 in seg0, n in seg1) + OSC/DCS queries
    const hostile0 = 'alpha\x1b]52;c;?\x07\x1bP$qm\x1b\\\x1b[6';
    const hostile1 = 'nbeta\x1b[c\r\n';
    const hostilePlan = buildReplayPlan({
        content: hostile0 + hostile1,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: hostile0.length, cols: 80 }],
    });
    assert.equal(hostilePlan.segments.length, 2);
    assert.equal(hostilePlan.segments[0].text, 'alpha');
    assert.equal(hostilePlan.segments[1].text, 'beta\r\n' + REPLAY_EPILOGUE);

    // End-to-end verification in harness: zero pty-input query replies emitted
    const h = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'Hostile', type: 'local', command: 'bash.exe', args: [],
        content: hostile0 + hostile1,
        contentCols: 80, contentRows: 24,
        contentColSegments: [{ offset: 0, cols: 120 }, { offset: hostile0.length, cols: 80 }],
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_hostile');
    await settleReplay(tab.term);
    assert.deepEqual(h.ctx.__sends.filter(s => s.cmd === 'pty-input'), [], 'zero query replies across segmented replay');
    assert.deepEqual(nonEmptyBufferLines(tab.term).map(l => l.text), ['alphabeta']);

    // 4c: Surrogate pair with corrupt segment boundary between high and low surrogate stays atomic
    const emojiRaw = 'hi\uD83D\uDE00ok\r\n'; // high at 2, low at 3
    const emojiPlan = buildReplayPlan({
        content: emojiRaw,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: 3, cols: 80 }],
    });
    assert.equal(emojiPlan.segments[0].text, 'hi\uD83D\uDE00', 'surrogate pair is kept intact');
    assert.equal(emojiPlan.segments[1].text, 'ok\r\n' + REPLAY_EPILOGUE);

    // 4d: Stray \x1b[?1049l stripped before/at segment boundary with accurate shifted offsets
    const stray0 = 'pre\r\n\x1b[?1049lmid\r\n';
    const stray1 = '\x1b[?1049lpost\r\n';
    const strayPlan = buildReplayPlan({
        content: stray0 + stray1,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: stray0.length, cols: 80 }],
    });
    assert.equal(strayPlan.segments.length, 2);
    assert.equal(strayPlan.segments[0].text, 'pre\r\nmid\r\n');
    assert.equal(strayPlan.segments[1].text, 'post\r\n' + REPLAY_EPILOGUE);

    // 4e: Balanced 1049h...1049l spanning segment boundary stays intact
    const bal0 = 'before\r\n\x1b[?1049hTUI_A';
    const bal1 = 'TUI_B\x1b[?1049lafter\r\n';
    const balPlan = buildReplayPlan({
        content: bal0 + bal1,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: bal0.length, cols: 80 }],
    });
    assert.equal(balPlan.segments.length, 2);
    assert.equal(balPlan.segments[0].text, bal0);
    assert.equal(balPlan.segments[1].text, bal1 + REPLAY_EPILOGUE);

    // 4f: Unbalanced trailing 1049h truncates accurately and drops later TUI segments
    const unbal0 = 'keep0\r\n';
    const unbal1 = 'keep1\r\n\x1b[?1049hTUI_PART1';
    const unbal2 = 'TUI_PART2';
    const unbalPlan = buildReplayPlan({
        content: unbal0 + unbal1 + unbal2,
        savedCols: 60,
        savedRows: 24,
        savedSegments: [
            { offset: 0, cols: 120 },
            { offset: unbal0.length, cols: 80 },
            { offset: unbal0.length + unbal1.length, cols: 60 },
        ],
    });
    assert.equal(unbalPlan.segments.length, 2, 'trailing TUI-only segment dropped after truncation');
    assert.equal(unbalPlan.segments[0].text, 'keep0\r\n');
    assert.equal(unbalPlan.segments[0].cols, 120);
    assert.equal(unbalPlan.segments[1].text, 'keep1\r\n' + REPLAY_EPILOGUE);
    assert.equal(unbalPlan.segments[1].cols, 80);

    // 4g: Segment stripped to empty (OSC-only) drops and coalesces identical neighboring cols
    const oscMid = '\x1b]0;window-title\x07';
    const collapsePlan = buildReplayPlan({
        content: 'one\r\n' + oscMid + 'two\r\n',
        savedCols: 120,
        savedRows: 24,
        savedSegments: [
            { offset: 0, cols: 120 },
            { offset: 5, cols: 90 },
            { offset: 5 + oscMid.length, cols: 120 },
        ],
    });
    assert.equal(collapsePlan.segments.length, 1, 'identical neighboring segments coalesce after stripped middle vanishes');
    assert.equal(collapsePlan.segments[0].cols, 120);
    assert.equal(collapsePlan.segments[0].text, 'one\r\ntwo\r\n' + REPLAY_EPILOGUE);
});

// ── 5. Async interleaving (mandatory!): ptyBuffers + live pty-output + banners ─

test('async interleaving: ptyBuffers, live pty-output, and SSH banner arriving during segment 0 parse strictly AFTER all replay segments and post-replay fit', async t => {
    const seg0 = buildDnfInstallStream(120);
    const seg1 = 'SEG1_AT_90\r\n';
    const h = createRestoreHarness({ viewportCols: 80, viewportRows: 25 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([{
        name: 'AsyncOrder', type: 'ssh', host: '10.0.0.5', port: 22, user: 'root',
        content: seg0 + seg1,
        contentCols: 90, contentRows: 25,
        contentColSegments: [{ offset: 0, cols: 120 }, { offset: seg0.length, cols: 90 }],
    }]);
    const tab = h.ctx.TabManager.tabs[0];

    // Pre-wire buffered output (arrived before wireTerminal mounted the terminal)
    h.ctx.ptyBuffers.ssh_async = 'EARLY_BUFFERED\r\n';

    // Instrument _outputParsed to record the exact parse order + terminal cols at callback time
    const parseEvents = [];
    const origOutputParsed = h.ctx._outputParsed;
    h.ctx._outputParsed = function (owner, ink, diagnostic, tabArg, data, options) {
        const innerCb = origOutputParsed.call(this, owner, ink, diagnostic, tabArg, data, options);
        return () => {
            parseEvents.push({
                data: String(data).trim(),
                cols: owner.term.cols,
                replayPending: owner.term._ztermReplayPending,
                needsPostReplayFit: owner.term._ztermNeedsPostReplayFit,
            });
            if (typeof innerCb === 'function') innerCb();
        };
    };

    // Wire terminal: segment 0 is queued asynchronously in WriteBuffer
    h.ctx.wireTerminal(tab, 'ssh_async');
    assert.equal(tab.term._ztermReplayPending, true);
    assert.equal(tab.term._ztermReplayQueueing, true, 'multi-segment replay activates live-write queueing');
    assert.equal(tab.term.cols, 120);

    // Emit live pty-output AND an SSH status banner while segment 0 is still queued
    h.ctx.__emit('pty-output', { tabId: 'ssh_async', data: 'LIVE_CHUNK_1\r\n' });
    h.ctx._writeTerm(tab.term, '[SSH Banner]\r\n');
    h.ctx.__emit('pty-output', { tabId: 'ssh_async', data: 'LIVE_CHUNK_2\r\n' });

    assert.equal(parseEvents.length, 0, 'no live output parses while segment 0 is still queued');
    assert.ok(
        Array.isArray(tab.term._ztermPendingLiveWrites) && tab.term._ztermPendingLiveWrites.length >= 3,
        'live writes remain buffered in FIFO order while queueing is active',
    );

    await settleReplay(tab.term);
    assert.equal(tab.term._ztermReplayPending, false);
    assert.equal(tab.term._ztermReplayQueueing, false);
    assert.equal(tab.term._ztermPendingLiveWrites, null);
    assert.equal(tab.term.cols, 80, 'post-replay fit settled terminal to 80 cols');

    // Every live _outputParsed callback ran in exact FIFO order AFTER replay + post-replay fit!
    assert.deepEqual(parseEvents, [
        { data: 'EARLY_BUFFERED', cols: 80, replayPending: false, needsPostReplayFit: false },
        { data: 'LIVE_CHUNK_1', cols: 80, replayPending: false, needsPostReplayFit: false },
        { data: 'LIVE_CHUNK_2', cols: 80, replayPending: false, needsPostReplayFit: false },
    ]);

    // Verify exact non-interleaved buffer order
    const lines = nonEmptyBufferLines(tab.term).map(l => l.text);
    const idxSeg1 = lines.indexOf('SEG1_AT_90');
    const idxEarly = lines.indexOf('EARLY_BUFFERED');
    const idxLive1 = lines.indexOf('LIVE_CHUNK_1');
    const idxBanner = lines.indexOf('[SSH Banner]');
    const idxLive2 = lines.indexOf('LIVE_CHUNK_2');
    assert.ok(idxSeg1 > 0, 'SEG1_AT_90 follows seg0');
    assert.ok(idxEarly > idxSeg1, 'EARLY_BUFFERED follows SEG1_AT_90');
    assert.ok(idxLive1 > idxEarly, 'LIVE_CHUNK_1 follows EARLY_BUFFERED');
    assert.ok(idxBanner > idxLive1, 'SSH banner follows LIVE_CHUNK_1');
    assert.ok(idxLive2 > idxBanner, 'LIVE_CHUNK_2 follows SSH banner');
    assert.ok(lines.every(l => !l.includes('###')), 'seg0 dnf bars replayed cleanly with zero interleaving');
});

// ── 6. B1 guard: intermediate replay resizes never leak to pty-resize / segments ─

test('B1 guard: intermediate multi-segment resizes never emit pty-resize or pollute _contentColSegments (active and hidden tabs)', async t => {
    const seg0 = buildDnfInstallStream(140);
    const seg1 = buildDnfInstallStream(90, { packages: ['zlib-1.3.1-1.fc40.x86_64'] });
    const seg2 = 'END_110\r\n';
    const raw = seg0 + seg1 + seg2;
    const segs = [
        { offset: 0, cols: 140 },
        { offset: seg0.length, cols: 90 },
        { offset: seg0.length + seg1.length, cols: 110 },
    ];
    const expectedSegs = segs.map(s => ({ ...s, rows: 30 }));

    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 30 });
    t.after(() => h.disposeAll());

    await h.restoreLastTabs([
        { name: 'ActiveMulti', type: 'ssh', host: '10.0.0.1', port: 22, user: 'root', content: raw, contentCols: 110, contentRows: 30, contentColSegments: segs },
        { name: 'HiddenMulti', type: 'ssh', host: '10.0.0.2', port: 22, user: 'root', content: raw, contentCols: 110, contentRows: 30, contentColSegments: segs },
    ]);
    const [activeTab, hiddenTab] = h.ctx.TabManager.tabs;

    // 6a: Active tab — intermediate resizes (140 -> 90 -> 110) must never emit pty-resize;
    // only the final settled 100x30 post-replay fit may reach the backend.
    h.ctx.__sends.length = 0;
    h.ctx.wireTerminal(activeTab, 'ssh_active');
    await settleReplay(activeTab.term);
    h.ctx.__tq.advance(500);

    const activeResizes = h.ctx.__sends.filter(s => s.cmd === 'pty-resize' && s.payload.tabId === 'ssh_active');
    assert.ok(activeResizes.length >= 1, 'settled active tab reports real 100x30');
    assert.ok(
        activeResizes.every(s => s.payload.cols === 100 && s.payload.rows === 30),
        `intermediate replay widths (140/90/110) must never reach pty-resize; got ${JSON.stringify(activeResizes)}`,
    );
    assert.deepEqual(clone(activeTab._contentColSegments), expectedSegs, 'replay itself does not mutate _contentColSegments');

    // 6b: Hidden tab — replays all 3 segments (140 -> 90 -> 110) while hidden with ZERO pty-resize,
    // and live output arriving while hidden/unfitted never stamps 110 into _contentColSegments.
    h.ctx.__sends.length = 0;
    h.ctx.wireTerminal(hiddenTab, 'ssh_hidden');
    h.ctx._syncFitAndReportSize(hiddenTab, null);
    h.ctx._scheduleSettleResize(hiddenTab);
    await settleReplay(hiddenTab.term);
    h.ctx.__tq.advance(1200);

    assert.equal(hiddenTab.term.cols, 110, 'hidden tab stops at last segment width until visited');
    assert.equal(hiddenTab.term._ztermNeedsPostReplayFit, true);
    assert.deepEqual(
        h.ctx.__sends.filter(s => s.cmd === 'pty-resize' && s.payload.tabId === 'ssh_hidden'),
        [],
        'hidden multi-segment tab emits zero pty-resize across 140->90->110 transitions',
    );

    // Output while hidden/unfitted appends text without pushing a bogus segment
    h.ctx.__emit('pty-output', { tabId: 'ssh_hidden', data: 'bg-motd\r\n' });
    assert.deepEqual(clone(hiddenTab._contentColSegments), expectedSegs, 'unfitted hidden output does not append temporary cols segment');

    // First visit fits cleanly to 100x30 and emits real 100x30
    h.ctx.TabManager.switchTo(hiddenTab.id);
    h.ctx.__tq.advance(20);
    assert.equal(hiddenTab.term.cols, 100);
    assert.equal(hiddenTab.term._ztermNeedsPostReplayFit, false);
    const hiddenVisitResizes = h.ctx.__sends.filter(s => s.cmd === 'pty-resize' && s.payload.tabId === 'ssh_hidden');
    assert.ok(hiddenVisitResizes.some(s => s.payload.cols === 100 && s.payload.rows === 30));
    assert.ok(hiddenVisitResizes.every(s => s.payload.cols === 100 && s.payload.rows === 30));
});

// ── 7. Mid-replay dispose & error recovery ───────────────────────────────────

test('mid-replay dispose (direct term.dispose and _disposeOwnerTerminal) drops queued writes safely with zero throws or pty-resize', async t => {
    const seg0 = buildDnfInstallStream(120);
    const seg1 = 'SEG1_AFTER\r\n';

    for (const mode of ['direct-dispose', 'owner-dispose']) {
        const h = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
        t.after(() => h.disposeAll());
        await h.restoreLastTabs([{
            name: 'Disposing', type: 'local', command: 'bash.exe', args: [],
            content: seg0 + seg1,
            contentCols: 80, contentRows: 24,
            contentColSegments: [{ offset: 0, cols: 120 }, { offset: seg0.length, cols: 80 }],
        }]);
        const tab = h.ctx.TabManager.tabs[0];
        h.ctx.wireTerminal(tab, 'local_disp');
        const term = tab.term;
        assert.equal(term._ztermReplayQueueing, true);

        let leakedCbCalled = false;
        h.ctx._writeOrQueueTerm(term, 'QUEUED_LIVE\r\n', () => { leakedCbCalled = true; });
        assert.equal(term._ztermPendingLiveWrites.length, 1);

        h.ctx.__sends.length = 0;
        if (mode === 'direct-dispose') {
            term.dispose();
        } else {
            h.ctx._disposeOwnerTerminal(tab);
        }

        assert.equal(term._ztermReplayQueueing, false, `${mode}: clears queueing flag immediately`);
        assert.equal(term._ztermPendingLiveWrites, null, `${mode}: releases queued live writes immediately`);
        assert.equal(term._ztermReplayPending, false, `${mode}: clears replay pending flag`);

        // Drain async ticks and timers to ensure no late callback throws or sends pty-resize
        await new Promise(resolve => setTimeout(resolve, 25));
        h.ctx.__tq.advance(1200);
        assert.equal(leakedCbCalled, false, `${mode}: queued live write callback never runs after dispose`);
        assert.deepEqual(
            h.ctx.__sends.filter(s => s.cmd === 'pty-resize'),
            [],
            `${mode}: emits zero pty-resize after mid-replay dispose`,
        );
    }
});

test('mid-replay resize error invokes onReplayDone even after initFitTimer fired mid-replay (no wedged _ztermNeedsPostReplayFit)', async t => {
    const h = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => h.disposeAll());
    await h.restoreLastTabs([{
        name: 'ThrowMid', type: 'local', command: 'bash.exe', args: [],
        content: 'SEG0\r\nSEG1\r\n',
        contentCols: 80, contentRows: 24,
        contentColSegments: [{ offset: 0, cols: 120 }, { offset: 6, cols: 80 }],
    }]);
    const tab = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tab, 'local_err');
    const term = tab.term;
    assert.equal(term.cols, 120);
    assert.equal(term._ztermReplayPending, true);

    // Fire wireTerminal's 50ms initFitTimer while segment 0 is still pending
    // (suppressed mid-replay); error recovery must still run onReplayDone().
    h.ctx.__tq.advance(50);
    assert.equal(term._ztermNeedsPostReplayFit, true);
    assert.equal(term.cols, 120);

    let liveParsed = false;
    h.ctx._writeOrQueueTerm(term, 'AFTER_ERR\r\n', () => { liveParsed = true; });
    const origResize = term.resize.bind(term);
    let threwOnce = false;
    term.resize = (c, r) => {
        if (!threwOnce) { threwOnce = true; throw new Error('synthetic resize failure'); }
        return origResize(c, r);
    };

    await settleReplay(term);
    assert.equal(threwOnce, true);
    assert.equal(term._ztermReplayPending, false, 'replay pending cleared after error');
    assert.equal(term._ztermReplayQueueing, false, 'queueing cleared after error');
    assert.equal(term._ztermNeedsPostReplayFit, false, 'onReplayDone completed post-replay fit after error');
    assert.equal(term.cols, 80, 'terminal fitted to live 80-col viewport after error recovery');
    assert.equal(liveParsed, true, 'queued live write flushed safely after error');

    // Single-segment term.write error must also invoke onReplayDone so the
    // terminal is never wedged in _ztermNeedsPostReplayFit = true.
    const hSingle = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hSingle.disposeAll());
    await hSingle.restoreLastTabs([{
        name: 'ThrowSingle', type: 'local', command: 'bash.exe', args: [],
        content: 'SINGLE\r\n', contentCols: 120, contentRows: 24,
    }]);
    const OrigTerm = hSingle.ctx.Terminal;
    let singleThrew = false;
    hSingle.ctx.Terminal = class extends OrigTerm {
        write(data, cb) {
            if (!singleThrew && String(data).includes('SINGLE')) {
                singleThrew = true;
                throw new Error('synthetic single-segment write failure');
            }
            return super.write(data, cb);
        }
    };
    const tabSingle = hSingle.ctx.TabManager.tabs[0];
    hSingle.ctx.wireTerminal(tabSingle, 'local_err_single');
    assert.equal(singleThrew, true);
    assert.equal(tabSingle.term._ztermReplayPending, false);
    assert.equal(tabSingle.term._ztermNeedsPostReplayFit, false, 'single-segment write throw still completes post-replay fit');
    assert.equal(tabSingle.term.cols, 80);
});

// ── 8. Backwards compatibility (legacy configs & legacy prefix + suffix) ─────

test('backwards compatibility: legacy 60-col wrapped shell editing (no contentColSegments) and legacy prefix + tracked suffix', async t => {
    // 8a: Legacy save with contentCols=60 and NO contentColSegments (issue #91 parity)
    const longCmd = 'user@host:~$ echo alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma';
    const raw60 =
        'user@host:~$ ls /usr\r\n'
        + 'bin  include  lib  local  sbin  share\r\n'
        + longCmd + '\r\n'
        + longCmd + '\x1b[1A\r\x1b[Juser@host:~$ seq 3\r\n'
        + '1\r\n2\r\n3\r\n'
        + 'user@host:~$ ';

    const live60 = new BundledTerminal({ cols: 60, rows: 24, scrollback: 1000, allowProposedApi: true });
    installOn(live60);
    t.after(() => live60.dispose());
    await writeAsync(live60, raw60);
    const expected60 = nonEmptyBufferLines(live60).map(l => l.text);

    const h60 = createRestoreHarness({ viewportCols: 60, viewportRows: 24 });
    t.after(() => h60.disposeAll());
    await h60.restoreLastTabs([{
        name: 'Shell60', type: 'local', command: 'bash.exe', args: [],
        content: raw60, contentCols: 60, contentRows: 24,
    }]);
    const tab60 = h60.ctx.TabManager.tabs[0];
    h60.ctx.wireTerminal(tab60, 'local_60');
    assert.equal(tab60.term.cols, 60);
    assert.equal(tab60.term._ztermReplayQueueing, undefined, 'single-segment legacy replay skips queueing overhead');
    await settleReplay(tab60.term);
    h60.ctx.__tq.advance(100);
    assert.deepEqual(nonEmptyBufferLines(tab60.term).map(l => l.text), expected60);

    // 8b: Legacy save WITHOUT contentCols receives new 80-col output -> persists offset > 0 segment
    // so next restart replays the untracked legacy prefix at viewport width (never stamped down to
    // the suffix's cols and never widened via inferReplayCols) while replaying the suffix at 80 cols.
    const legacy120 = buildDnfInstallStream(120);
    const hLegacy = createRestoreHarness({ viewportCols: 80, viewportRows: 28 });
    t.after(() => hLegacy.disposeAll());
    await hLegacy.restoreLastTabs([{
        name: 'LegacyNoCols', type: 'local', command: 'bash.exe', args: [],
        content: legacy120,
    }]);
    const tLeg = hLegacy.ctx.TabManager.tabs[0];
    assert.equal(tLeg._contentCols, undefined);
    assert.equal(tLeg._contentColSegments, undefined);

    hLegacy.ctx.wireTerminal(tLeg, 'local_leg');
    await settleReplay(tLeg.term);
    hLegacy.ctx.__tq.advance(50);
    assert.equal(tLeg.term.cols, 80);

    // Emit new output at 80 cols
    hLegacy.ctx.__emit('pty-output', { tabId: 'local_leg', data: 'new-80-line\r\n' });
    await settleReplay(tLeg.term);
    const liveLegacyLines = nonEmptyBufferLines(tLeg.term).map(l => l.text);

    await hLegacy.ctx.saveConfig();
    const savedLeg = clone(hLegacy.savedPayloads[0][0]);
    assert.deepEqual(
        savedLeg.contentColSegments,
        [{ offset: legacy120.length + REPLAY_EPILOGUE.length, cols: 80, rows: 28 }],
        'legacy prefix stays untagged while tracked suffix records offset > 0',
    );

    // Restart at 80 cols: untracked legacy prefix replays directly at viewport width (80), not inferred 120
    const hLegacy2 = createRestoreHarness({ viewportCols: 80, viewportRows: 28 });
    t.after(() => hLegacy2.disposeAll());
    await hLegacy2.restoreLastTabs([savedLeg]);
    const tLeg2 = hLegacy2.ctx.TabManager.tabs[0];
    hLegacy2.ctx.wireTerminal(tLeg2, 'local_leg2');
    assert.equal(tLeg2.term.cols, 80, 'untracked legacy prefix uses 80-col viewport directly without inferReplayCols');
    await settleReplay(tLeg2.term);
    hLegacy2.ctx.__tq.advance(50);
    assert.equal(tLeg2.term.cols, 80);
    assert.deepEqual(nonEmptyBufferLines(tLeg2.term).map(l => l.text), liveLegacyLines);

    // Restart at 120 cols: untracked legacy prefix adopts 120-col viewport (not stamped down to 80), suffix replays at 80
    const hLegacyWide = createRestoreHarness({ viewportCols: 120, viewportRows: 28 });
    t.after(() => hLegacyWide.disposeAll());
    await hLegacyWide.restoreLastTabs([savedLeg]);
    const tLegWide = hLegacyWide.ctx.TabManager.tabs[0];
    hLegacyWide.ctx.wireTerminal(tLegWide, 'local_leg_wide');
    assert.equal(tLegWide.term.cols, 120, 'untracked legacy prefix adopts 120-col viewport instead of being stamped with 80');
    await settleReplay(tLegWide.term);
    hLegacyWide.ctx.__tq.advance(50);
    assert.equal(tLegWide.term.cols, 120);
    const wideLines = nonEmptyBufferLines(tLegWide.term).map(l => l.text);
    assert.ok(wideLines.every(l => !l.includes('###')), '120-col dnf prefix replays cleanly at 120-col viewport');
    assert.equal(wideLines[wideLines.length - 1], 'new-80-line');
});

// ── 9. Lifecycle symmetry, settings toggle & corrupt-config resilience ───────

test('lifecycle symmetry: unwired preservation, split/extract/collapse/drag clear, reconnect fallback, and restoreLocalContent=false clear', async t => {
    const segs = [{ offset: 0, cols: 120 }, { offset: 8, cols: 80 }];
    const expectedSegs = segs.map(s => ({ ...s, rows: 30 }));
    const h = createRestoreHarness({ viewportCols: 120, viewportRows: 30 });
    t.after(() => h.disposeAll());

    // 9a: Unwired background tab preserves contentColSegments across saveConfig
    await h.restoreLastTabs([{
        name: 'UnwiredBg', type: 'ssh', host: '10.0.0.9', port: 22, user: 'root',
        content: '120_part80_part\r\n', contentCols: 80, contentRows: 30, contentColSegments: segs,
    }]);
    await h.ctx.saveConfig();
    assert.deepEqual(clone(h.savedPayloads[0][0].contentColSegments), expectedSegs, 'unwired tab retains backfilled contentColSegments');

    // 9b: Split, extract, collapse, and cross-tab drag all clear _contentColSegments
    const tabA = h.ctx.TabManager.tabs[0];
    h.ctx.wireTerminal(tabA, 'ssh_a');
    await settleReplay(tabA.term);
    h.ctx.__tq.advance(50);

    // 9b-0: reconnectTab with clearOnConnect preserves existing multi-segment _contentColSegments
    // and seeds fallback _contentColSegments when dims were missing.
    tabA.sshProfileId = 'prof_clear';
    h.ctx.TabManager.sshProfiles = [{ id: 'prof_clear', host: '10.0.0.9', username: 'root', clearOnConnect: true }];
    h.ctx.TabManager.reconnectTab(tabA.id);
    assert.deepEqual(clone(tabA._contentColSegments), expectedSegs, 'clearOnConnect reconnect preserves existing multi-segment history');
    h.ctx.__tq.advance(500);
    h.ctx.wireTerminal(tabA, 'ssh_a2');
    await settleReplay(tabA.term);
    h.ctx.__tq.advance(50);
    delete tabA._contentCols;
    delete tabA._contentRows;
    delete tabA._contentColSegments;
    h.ctx.TabManager.reconnectTab(tabA.id);
    assert.equal(tabA._contentCols, 120);
    assert.equal(tabA._contentRows, 30);
    assert.deepEqual(clone(tabA._contentColSegments), [{ offset: 0, cols: 120, rows: 30 }], 'clearOnConnect seeds consistent _contentColSegments with fallback dims');
    h.ctx.__tq.advance(500);
    h.ctx.wireTerminal(tabA, 'ssh_a3');
    await settleReplay(tabA.term);
    h.ctx.__tq.advance(50);

    // Split entry
    h.ctx.TabManager.addPaneRelativeTo(tabA, 'r');
    assert.equal(tabA._contentBuffer, '');
    assert.equal(tabA._contentCols, undefined);
    assert.equal(tabA._contentRows, undefined);
    assert.equal(tabA._contentColSegments, undefined, 'split entry clears _contentColSegments');

    // Extract collapse
    const [p1, p2] = h.ctx.getAllPanes(tabA);
    p2.tabId = 'ssh_b';
    h.ctx.wireTerminalToPane(tabA, p2);
    tabA._contentBuffer = 'stale';
    tabA._contentCols = 80;
    tabA._contentColSegments = [{ offset: 0, cols: 120 }, { offset: 2, cols: 80 }];
    h.ctx.TabManager._extractPaneToTab(tabA.id, p1.id);
    assert.equal(tabA._contentColSegments, undefined, 'extract collapse clears _contentColSegments');
    const extracted = h.ctx.TabManager.tabs.find(x => x.tabId === 'ssh_a3');
    assert.ok(extracted, 'extracted tab exists');
    assert.equal(extracted._contentColSegments, undefined, 'extracted tab starts without stale _contentColSegments');

    // Cross-tab drag into a single target tab clears target's _contentColSegments
    tabA._contentBuffer = 'target_hist';
    tabA._contentCols = 80;
    tabA._contentColSegments = [{ offset: 0, cols: 120 }, { offset: 5, cols: 80 }];
    h.ctx.TabManager._moveTerminalToTab(extracted.id, tabA.id, 'r', null);
    assert.equal(tabA._contentColSegments, undefined, 'cross-tab drag into single tab clears _contentColSegments');

    // Close-pane collapse (_exitSplit) clears _contentColSegments
    const panesAfterDrag = h.ctx.getAllPanes(tabA);
    tabA._contentBuffer = 'stale2';
    tabA._contentColSegments = [{ offset: 0, cols: 120 }, { offset: 3, cols: 80 }];
    h.ctx.TabManager._closePane(tabA.id, panesAfterDrag[1].id);
    h.ctx.__tq.advance(250);
    assert.equal(tabA.splitRoot, null);
    assert.equal(tabA._contentColSegments, undefined, 'close-pane collapse clears _contentColSegments');

    // 9c: Turning restoreLocalContent off via saveTerminal clears _contentColSegments and deletes dims
    tabA._contentBuffer = 'secret\r\n';
    tabA._contentCols = 80;
    tabA._contentRows = 30;
    tabA._contentColSegments = [{ offset: 0, cols: 120 }, { offset: 3, cols: 80 }];
    const settingsSrc = src('settings.js');
    const saveTermMatch = settingsSrc.match(/function saveTerminal\(\) \{[\s\S]*?\n\}/);
    assert.ok(saveTermMatch);
    h.ctx.getToggle = id => id !== 'toggle-restore-local';
    h.ctx.persistSettings = () => Promise.resolve();
    h.ctx.TabManager.profiles = [];
    const origGetById = h.ctx.document.getElementById;
    h.ctx.document.getElementById = () => null;
    vm.runInContext(saveTermMatch[0], h.ctx);
    h.ctx.saveTerminal();
    h.ctx.document.getElementById = origGetById;

    assert.equal(tabA._contentBuffer, '');
    assert.equal(tabA._contentCols, undefined, 'saveTerminal deletes _contentCols instead of leaving 0');
    assert.equal(tabA._contentRows, undefined, 'saveTerminal deletes _contentRows instead of leaving 0');
    assert.equal(tabA._contentColSegments, undefined, 'saveTerminal clears _contentColSegments');
});

test('corrupt contentColSegments inputs degrade safely without throwing and respect MAX_CONTENT_COL_SEGMENTS bound', () => {
    // Non-arrays
    for (const bad of [null, undefined, 'bad', 123, { offset: 0, cols: 80 }]) {
        assert.deepEqual(normalizeColSegments(bad, 100), []);
    }

    // Mixed valid + corrupt entries (negative, NaN, Infinity, float, out-of-range, bad cols, duplicates, unsorted)
    const dirty = [
        null,
        { offset: -5, cols: 80 },
        { offset: NaN, cols: 80 },
        { offset: Infinity, cols: 80 },
        { offset: 1.5, cols: 80 },
        { offset: '10', cols: 80 },
        { offset: 100, cols: 80 }, // === contentLength (empty tail)
        { offset: 999, cols: 80 }, // > contentLength
        { offset: 10, cols: 1 },   // < MIN_REPLAY_COLS
        { offset: 10, cols: NaN },
        { offset: 30, cols: 9999 }, // clamped to MAX_REPLAY_COLS
        { offset: 0, cols: 120 },
        { offset: 0, cols: 100 },  // duplicate offset 0 -> later entry wins (100)
        { offset: 15, cols: 100 }, // consecutive identical cols -> coalesced
    ];
    assert.deepEqual(normalizeColSegments(dirty, 100), [
        { offset: 0, cols: 100 },
        { offset: 30, cols: MAX_REPLAY_COLS },
    ]);

    // >256 entries: bounded to <= MAX_CONTENT_COL_SEGMENTS, keeping active prefix + latest segments
    const huge = [];
    for (let i = 0; i < 400; i++) {
        huge.push({ offset: i * 10, cols: 80 + (i % 50) });
    }
    const bounded = normalizeColSegments(huge, 10000);
    assert.ok(bounded.length <= MAX_CONTENT_COL_SEGMENTS, `bounded length ${bounded.length} <= ${MAX_CONTENT_COL_SEGMENTS}`);
    assert.deepEqual(bounded[0], { offset: 0, cols: 80 }, 'keeps active prefix at offset 0');
    assert.deepEqual(bounded[bounded.length - 1], huge[huge.length - 1], 'keeps latest segment');

    // End-to-end buildReplayPlan with corrupt segments degrades cleanly to savedCols / viewport
    const plan = buildReplayPlan({
        content: 'hello\r\n',
        savedCols: 110,
        savedRows: 30,
        savedSegments: [{ offset: -1, cols: 50 }, { offset: 999, cols: 40 }],
    });
    assert.equal(plan.cols, 110);
    assert.equal(plan.rows, 30);
    assert.equal(plan.segments.length, 1);
    assert.equal(plan.segments[0].text, 'hello\r\n' + REPLAY_EPILOGUE);

    // Tab helper roundtrip: clearTabCapture / restoreTabCapture / serializeTabCapture
    const tab = {};
    restoreTabCapture(tab, {
        content: 'abcdef',
        contentCols: 80,
        contentRows: 24,
        contentColSegments: [{ offset: -1, cols: 50 }, { offset: 999, cols: 40 }],
    });
    assert.equal(tab._contentCols, 80);
    assert.deepEqual(tab._contentColSegments, [{ offset: 0, cols: 80, rows: 24 }]);
    const ser = serializeTabCapture(tab, { restoreEnabled: true });
    assert.equal(ser.contentCols, 80);
    assert.equal('contentColSegments' in ser, false);
    clearTabCapture(tab);
    assert.equal(tab._contentBuffer, '');
    assert.equal(tab._contentCols, undefined);
    assert.equal(tab._contentRows, undefined);
    assert.equal(tab._contentColSegments, undefined);
});

// ── 10. Review regression checks: legacy prefix, overflow, hot path, polish ──

test('untracked legacy prefix + narrower tracked suffix resolves prefix via viewportCols and falls back to first tracked segment when viewportCols is omitted', async t => {
    const prefix70 = 'P'.repeat(69) + '1\r' + 'D'.repeat(69) + '2\r\n'; // 70-col CR redraw
    const suffix60 = 'narrow-60\r\n';

    // With viewportCols=80: prefix uses viewport width (80), not stamped down to 60 and not inferred
    const planWithViewport = buildReplayPlan({
        content: prefix70 + suffix60,
        savedCols: 60,
        savedRows: 24,
        savedSegments: [{ offset: prefix70.length, cols: 60 }],
        viewportCols: 80,
        viewportRows: 24,
        charWidth: wcwidth,
    });
    assert.equal(planWithViewport.segments.length, 2, 'prefix is not stamped down to narrower 60-col suffix when viewportCols is 80');
    assert.equal(planWithViewport.segments[0].cols, 80, 'untracked legacy prefix resolves to viewport width 80');
    assert.equal(planWithViewport.segments[1].cols, 60);
    assert.equal(planWithViewport.needsViewportCols, true);

    // Replay in real xterm and verify the 70-col CR redraw overwrites cleanly on 1 line before 60-col reflow
    const term = new BundledTerminal({ cols: planWithViewport.cols, rows: 24, scrollback: 100, allowProposedApi: true });
    installOn(term);
    t.after(() => term.dispose());
    await writeAsync(term, planWithViewport.segments[0].text);
    term.resize(planWithViewport.segments[1].cols, term.rows);
    await writeAsync(term, planWithViewport.segments[1].text);
    const lines = nonEmptyBufferLines(term).map(l => l.text);
    assert.ok(lines.every(l => !l.includes('PPPP')), 'no leaked first CR progress frame');
    assert.equal(lines[lines.length - 1], 'narrow-60');

    // Without viewportCols: falls back cleanly to first tracked segment cols (60) without running inferReplayCols
    const planWithoutViewport = buildReplayPlan({
        content: prefix70 + suffix60,
        savedCols: 60,
        savedRows: 24,
        savedSegments: [{ offset: prefix70.length, cols: 60 }],
        charWidth: wcwidth,
    });
    assert.equal(planWithoutViewport.segments.length, 1, 'prefix falls back to first tracked segment cols (60) and coalesces');
    assert.equal(planWithoutViewport.cols, 60);
    assert.equal(planWithoutViewport.needsViewportCols, true, 'still requests live viewport width once visible');
});

test('pending live-write queue overflow preserves evicted callbacks post-replay and keeps ANSI/UTF-16 boundaries intact', async t => {
    // 10a: Entry-count overflow (> 4096 entries with callbacks)
    const hCount = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hCount.disposeAll());
    await hCount.restoreLastTabs([{
        name: 'OverflowCount', type: 'local', command: 'bash.exe', args: [],
        content: 'SEG0\r\nSEG1\r\n',
        contentCols: 80, contentRows: 24,
        contentColSegments: [{ offset: 0, cols: 120 }, { offset: 6, cols: 80 }],
    }]);
    const tab1 = hCount.ctx.TabManager.tabs[0];
    hCount.ctx.wireTerminal(tab1, 'local_ovf_cnt');
    const term1 = tab1.term;
    assert.equal(term1._ztermReplayQueueing, true);

    const ranEvents = [];
    const total = 4105; // > MAX_PENDING_LIVE_WRITES (4096) -> 9 entries evicted
    for (let i = 0; i < total; i++) {
        const idx = i;
        // Put a torn low surrogate + partial SGR line on the entry that becomes the new head (idx 9)
        const payload = idx === 9
            ? '\uDE0031mfragment\r\nHEAD_SURVIVED\r\n'
            : (idx === total - 1 ? 'TAIL_SURVIVED\r\n' : `L${idx}\r\n`);
        hCount.ctx._writeOrQueueTerm(term1, payload, () => {
            if (idx < 10 || idx === total - 1) {
                ranEvents.push({
                    idx,
                    replayPending: term1._ztermReplayPending,
                    needsFit: term1._ztermNeedsPostReplayFit,
                    cols: term1.cols,
                });
            }
        });
    }
    assert.equal(ranEvents.length, 0, 'evicted callbacks wait until replay finishes');

    await settleReplay(term1);
    // All 9 evicted callbacks (0..8) + surviving idx 9 + tail idx 4104 executed AFTER replay & post-replay fit!
    assert.deepEqual(
        ranEvents.map(e => e.idx),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, total - 1],
        'evicted callbacks execute in order before surviving callbacks',
    );
    assert.ok(
        ranEvents.every(e => e.replayPending === false && e.needsFit === false && e.cols === 80),
        'all overflow and surviving callbacks run strictly after replay and post-replay fit',
    );
    const lines1 = nonEmptyBufferLines(term1).map(l => l.text);
    assert.ok(lines1.includes('HEAD_SURVIVED'), 'aligned head line survives cleanly');
    assert.ok(lines1.includes('TAIL_SURVIVED'), 'tail line survives cleanly');
    assert.ok(lines1.every(l => !l.includes('\uFFFD') && !l.includes('31mfragment')), 'torn low surrogate and partial SGR line are dropped cleanly');

    // 10b: Single oversized > 1 MiB chunk with surrogate pair at cut edge & SGR state
    const hBig = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hBig.disposeAll());
    await hBig.restoreLastTabs([{
        name: 'OverflowBig', type: 'local', command: 'bash.exe', args: [],
        content: 'SEG0\r\nSEG1\r\n',
        contentCols: 80, contentRows: 24,
        contentColSegments: [{ offset: 0, cols: 120 }, { offset: 6, cols: 80 }],
    }]);
    const tab2 = hBig.ctx.TabManager.tabs[0];
    hBig.ctx.wireTerminal(tab2, 'local_ovf_big');
    const term2 = tab2.term;

    const halfCap = 524288;
    // Place an emoji surrogate pair directly across the -halfCap cut edge and end with a clean line
    const bigTail = 'after-cut\r\nBIG_END_MARKER\r\n';
    const padBeforeEmoji = 'A'.repeat(halfCap + 100);
    const padAfterEmoji = 'B'.repeat(halfCap - bigTail.length - 1);
    const hugeChunk = '\x1b[31m' + padBeforeEmoji + '\uD83D\uDE00' + padAfterEmoji + bigTail;
    assert.ok(hugeChunk.length > 1048576);

    let bigCbRan = false;
    hBig.ctx._writeOrQueueTerm(term2, hugeChunk, () => { bigCbRan = true; });
    assert.equal(term2._ztermPendingLiveWriteOverflowed, true);

    await settleReplay(term2);
    assert.equal(bigCbRan, true, 'oversized chunk callback still runs post-replay');
    const lines2 = nonEmptyBufferLines(term2).map(l => l.text);
    assert.ok(lines2.includes('BIG_END_MARKER'), 'oversized tail survives cleanly');
    assert.ok(lines2.every(l => !l.includes('\uFFFD')), 'no lone low-surrogate replacement glyph after oversized trim');
});

test('hot-path zero-sort / zero-clone on steady-state capture, fractional maxTail floor, and B1 _sendResizeForTerm guard', () => {
    const origSort = Array.prototype.sort;
    let sortCalls = 0;
    Array.prototype.sort = function (...args) {
        sortCalls++;
        return origSort.apply(this, args);
    };
    try {
        // Steady-state same-width chunks reuse segments array reference with zero sort
        const tab = {};
        appendTabCapture(tab, 'line1\r\n', 120, 30);
        const segRef = tab._contentColSegments;
        for (let i = 0; i < 50; i++) {
            appendTabCapture(tab, `chunk-${i}\r\n`, 120, 30);
            assert.equal(tab._contentColSegments, segRef, 'steady-state capture reuses segments array without cloning');
        }
        // Width transition + head-trim also run with zero Array.prototype.sort calls
        appendTabCapture(tab, 'resized-line\r\n', 80, 28);
        assert.deepEqual(tab._contentColSegments.map(s => s.cols), [120, 80]);
        appendTabCapture(tab, 'tail-line\r\n', 80, 28, 30.9); // fractional maxTail floors to 30
        assert.equal(sortCalls, 0, 'capture hot path (steady, transition, and head-trim) performs zero Array.sort calls');
        assert.ok(Number.isInteger(tab._contentColSegments[0].offset), 'fractional maxTail produces integer offsets');

        // Pure appendContentWithCols also reuses segments ref on steady-state same-width chunk
        const s1 = appendContentWithCols({ buffer: '', segments: [], cols: null, rows: null }, 'a\n', 120, 30);
        const s2 = appendContentWithCols(s1, 'b\n', 120, 30);
        assert.equal(s2.segments, s1.segments, 'appendContentWithCols reuses segments reference on steady-state same-width chunk');
        assert.equal(sortCalls, 0);
    } finally {
        Array.prototype.sort = origSort;
    }

    // _sendResizeForTerm B1 guard blocks mid-replay and unfitted post-replay terms unconditionally
    const h = createRestoreHarness({ viewportCols: 100, viewportRows: 30 });
    h.ctx.TabManager.tabs.push({ id: 't_b1', tabId: 'ssh_b1', term: { _ztermReplayPending: true } });
    h.ctx.__sends.length = 0;
    h.ctx._sendResizeForTerm(h.ctx.TabManager.tabs[0].term, 140, 30);
    h.ctx.TabManager.tabs[0].term._ztermReplayPending = false;
    h.ctx.TabManager.tabs[0].term._ztermNeedsPostReplayFit = true;
    h.ctx._sendResizeForTerm(h.ctx.TabManager.tabs[0].term, 140, 30);
    assert.deepEqual(h.ctx.__sends.filter(s => s.cmd === 'pty-resize'), [], '_sendResizeForTerm blocks replay-pending and unfitted terms');
    h.ctx.TabManager.tabs[0].term._ztermNeedsPostReplayFit = false;
    h.ctx._sendResizeForTerm(h.ctx.TabManager.tabs[0].term, 100, 30);
    assert.equal(h.ctx.__sends.filter(s => s.cmd === 'pty-resize').length, 1, '_sendResizeForTerm resumes once settled');
});

test('edge polish: 256-segment alternating-width coalescing, offset-0 unbalanced 1049h, split stray 1049l, and trailing OSC-only segment', () => {
    // Alternating two widths > 256 times triggers tail[0].cols === first.cols coalescing branch
    const alternating = [];
    for (let i = 0; i < 300; i++) {
        alternating.push({ offset: i * 10, cols: i % 2 === 0 ? 120 : 80 });
    }
    const bounded = normalizeColSegments(alternating, 10000);
    assert.ok(bounded.length <= MAX_CONTENT_COL_SEGMENTS);
    assert.equal(bounded[0].offset, 0);
    assert.equal(bounded[0].cols, 120);
    for (let i = 1; i < bounded.length; i++) {
        assert.notEqual(bounded[i].cols, bounded[i - 1].cols, 'no consecutive duplicate cols after 256-cap coalescing');
    }

    // Unbalanced 1049h at offset 0 spanning multiple segments -> lastZeroOut === 0 -> empty plan
    const emptyAltPlan = buildReplayPlan({
        content: '\x1b[?1049hTUI_SEG0_TUI_SEG1',
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: 16, cols: 80 }],
    });
    assert.deepEqual(emptyAltPlan.segments, []);
    assert.equal(emptyAltPlan.cols, null);

    // Stray 1049l split right across a segment boundary (\x1b[?104 | 9l)
    const splitStray0 = 'before\x1b[?104';
    const splitStray1 = '9lafter\r\n';
    const splitStrayPlan = buildReplayPlan({
        content: splitStray0 + splitStray1,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: splitStray0.length, cols: 80 }],
    });
    assert.equal(splitStrayPlan.segments.length, 2);
    assert.equal(splitStrayPlan.segments[0].text, 'before');
    assert.equal(splitStrayPlan.segments[1].text, 'after\r\n' + REPLAY_EPILOGUE);
    assert.ok(!splitStrayPlan.segments.some(s => s.text.includes('\x1b[?1049l')));

    // Trailing OSC-only segment collapses cleanly with REPLAY_EPILOGUE appended once
    const trailingOsc = '\x1b]0;title\x07';
    const trailingPlan = buildReplayPlan({
        content: 'body\r\n' + trailingOsc,
        savedCols: 80,
        savedRows: 24,
        savedSegments: [{ offset: 0, cols: 120 }, { offset: 6, cols: 80 }],
    });
    assert.equal(trailingPlan.segments.length, 1);
    assert.equal(trailingPlan.segments[0].cols, 120);
    assert.equal(trailingPlan.segments[0].text, 'body\r\n' + REPLAY_EPILOGUE);
});
