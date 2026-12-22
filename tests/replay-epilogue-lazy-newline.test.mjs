// Regression tests for lazy REPLAY_EPILOGUE capture:
// `REPLAY_EPILOGUE` resets SGR, character sets, scroll region, cursor
// visibility, and ends with `\r\n`, affecting subsequent terminal output
// without previously entering `_contentBuffer`. Capturing `REPLAY_EPILOGUE`
// lazily only when the first post-replay live chunk arrives keeps multi-round
// restores line-aligned (80/80) and prevents SGR/charset bleed while idle
// restarts accumulate zero extra bytes.
//
// Exercises REAL vendored src/vendor/xterm.js + REAL restore-content.js,
// unicode-width.js, tab-serialize.js, terminal.js, tabs.js, ipc.js, settings.js, and main.js.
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
    appendTabCapture,
    buildReplayPlan,
    clearTabCapture,
    markTabReplaySeparator,
    REPLAY_EPILOGUE,
    restoreTabCapture,
    serializeTabCapture,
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

function trimTrailingEmpty(lines) {
    const out = lines.slice();
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    return out;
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

function makeRng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return x >>> 0;
    };
}

test('idle restarts never accumulate trailing blank lines across 5 restore cycles', async t => {
    const initial = 'prompt$ ls\r\nalpha\r\nbeta';
    let entry = {
        name: 'IdleTab',
        type: 'local',
        command: 'bash.exe',
        args: [],
        content: initial,
        contentCols: 80,
        contentRows: 24,
    };

    for (let round = 1; round <= 5; round++) {
        const h = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
        t.after(() => h.disposeAll());
        await h.restoreLastTabs([entry]);
        const tab = h.ctx.TabManager.tabs[0];
        h.ctx.wireTerminal(tab, `local_idle_${round}`);
        await settleReplay(tab.term);
        h.ctx.__tq.advance(50);
        await settleReplay(tab.term);

        // Empty live chunk preserves pending separator without mutating content
        h.ctx.appendTabCapture(tab, '', 80, 24);
        assert.equal(tab._replaySeparatorPending, true);

        await h.ctx.saveConfig();
        const saved = clone(h.savedPayloads[h.savedPayloads.length - 1][0]);
        assert.equal(saved.content, initial, `round ${round} must not grow trailing CRLF when no output arrived`);
        assert.equal(saved.content.endsWith('\r\n'), false);
        entry = saved;
    }
});

test('80-seed real-xterm multi-round restore (new + legacy saves) matches 80/80 after clears and resizes', async t => {
    const totalSeeds = 80; // 40 new saves + 40 legacy saves with omitted segment rows

    const runMultiRoundSeed = async (seed) => {
        const isLegacy = seed > 40;
        const nextInt = makeRng(seed * 7919);
        const startCols = 65 + (nextInt() % 50);
        const startRows = 14 + (nextInt() % 18);

        // Round 1 capture via real BundledTerminal + capture helpers
        const tab1 = {};
        const live1 = new BundledTerminal({ cols: startCols, rows: startRows, scrollback: 5000, allowProposedApi: true });
        let cols = startCols;
        let rows = startRows;
        let seq = 0;

        for (let step = 0; step < 12; step++) {
            let chunk = '';
            const count = 4 + (nextInt() % 10);
            for (let k = 0; k < count; k++) chunk += `r1_${seed}_${++seq}\r\n`;
            if (step % 4 === 2) chunk += `\x1b[H\x1b[2J$ prompt_${seq}> `;
            else chunk += `$ cmd_${seq}`;
            appendTabCapture(tab1, chunk, cols, rows);
            await writeAsync(live1, chunk);
            if (step % 3 === 1) {
                cols = 60 + (nextInt() % 65);
                rows = 12 + (nextInt() % 22);
                live1.resize(cols, rows);
            }
        }
        live1.dispose();

        let saved1 = serializeTabCapture(tab1, { restoreEnabled: true });
        if (isLegacy) {
            if (!saved1.contentColSegments) {
                saved1.contentColSegments = [{ offset: 0, cols: saved1.contentCols }];
            } else {
                saved1.contentColSegments = saved1.contentColSegments.map(s => ({ offset: s.offset, cols: s.cols }));
            }
        }

        // Restore #1 -> continue 20 steps with clears & resizes
        const tab2 = {};
        restoreTabCapture(tab2, saved1);
        const plan1 = buildReplayPlan({
            content: tab2._contentBuffer,
            savedCols: tab2._contentCols,
            savedRows: tab2._contentRows,
            savedSegments: tab2._contentColSegments,
            viewportCols: cols,
            viewportRows: rows,
        });
        const live2 = new BundledTerminal({
            cols: plan1.cols || cols,
            rows: plan1.rows || rows,
            scrollback: 5000,
            allowProposedApi: true,
        });
        for (const seg of plan1.segments) {
            const tc = seg.cols || live2.cols;
            const tr = seg.rows || live2.rows;
            if (live2.cols !== tc || live2.rows !== tr) live2.resize(tc, tr);
            await writeAsync(live2, seg.text);
        }
        if (live2.cols !== cols || live2.rows !== rows) live2.resize(cols, rows);
        markTabReplaySeparator(tab2);

        for (let step = 0; step < 20; step++) {
            if (step % 3 === 0) {
                cols = 60 + (nextInt() % 65);
                rows = 12 + (nextInt() % 22);
                live2.resize(cols, rows);
            }
            const op = nextInt() % 5;
            let chunk = '';
            if (op === 0) {
                // Immediate screen clear right after restore exercises exact post-epilogue cursor row
                chunk = `\x1b[H\x1b[2Jr2_clr_${seed}_${++seq}\r\n`;
            } else if (op === 1) {
                chunk = `r2_cup_${++seq}\x1b[4;1Hrow4_${seq}\r\n`;
            } else {
                const count = 3 + (nextInt() % 9);
                for (let k = 0; k < count; k++) chunk += `r2_${seed}_${++seq}\r\n`;
            }
            appendTabCapture(tab2, chunk, cols, rows);
            await writeAsync(live2, chunk);
        }
        const liveRaw = bufferLines(live2);
        const liveAfterR2 = trimTrailingEmpty(liveRaw);
        const liveTrailingEmpty = liveRaw.length - liveAfterR2.length;
        live2.dispose();

        // Save -> Restore #2
        const saved2 = serializeTabCapture(tab2, { restoreEnabled: true });
        const plan2 = buildReplayPlan({
            content: saved2.content,
            savedCols: saved2.contentCols,
            savedRows: saved2.contentRows,
            savedSegments: saved2.contentColSegments,
            viewportCols: cols,
            viewportRows: rows,
        });
        const rest2 = new BundledTerminal({
            cols: plan2.cols || cols,
            rows: plan2.rows || rows,
            scrollback: 5000,
            allowProposedApi: true,
        });
        for (const seg of plan2.segments) {
            const tc = seg.cols || rest2.cols;
            const tr = seg.rows || rest2.rows;
            if (rest2.cols !== tc || rest2.rows !== tr) rest2.resize(tc, tr);
            await writeAsync(rest2, seg.text);
        }
        if (rest2.cols !== cols || rest2.rows !== rows) rest2.resize(cols, rows);
        const restRaw = bufferLines(rest2);
        const restoredAfterR2 = trimTrailingEmpty(restRaw);
        const restTrailingEmpty = restRaw.length - restoredAfterR2.length;
        rest2.dispose();

        return {
            seed,
            isLegacy,
            match: JSON.stringify(liveAfterR2) === JSON.stringify(restoredAfterR2)
                && (restTrailingEmpty - liveTrailingEmpty) <= 1,
        };
    };

    const results = [];
    for (let base = 1; base <= totalSeeds; base += 40) {
        const batch = [];
        for (let s = base; s < Math.min(base + 40, totalSeeds + 1); s++) batch.push(runMultiRoundSeed(s));
        results.push(...await Promise.all(batch));
    }
    const failures = results.filter(r => !r.match);
    assert.equal(failures.length, 0, `expected 80/80 exact multi-round matches, failures: ${JSON.stringify(failures)}`);

    // RED control: omitting markTabReplaySeparator drifts multi-round restores across clear/cursor steps
    let brokenMatches = 0;
    for (const seed of [1, 2, 3, 4, 5]) {
        const nextInt = makeRng(seed * 7919);
        const startCols = 65 + (nextInt() % 50);
        const startRows = 14 + (nextInt() % 18);
        const t1 = {};
        let c = startCols; let r = startRows; let sq = 0;
        for (let st = 0; st < 12; st++) {
            let ch = '';
            const n = 4 + (nextInt() % 10);
            for (let k = 0; k < n; k++) ch += `r1_${seed}_${++sq}\r\n`;
            ch += (st % 4 === 2) ? `\x1b[H\x1b[2J$ prompt_${sq}> ` : `$ cmd_${sq}`;
            appendTabCapture(t1, ch, c, r);
            if (st % 3 === 1) { c = 60 + (nextInt() % 65); r = 12 + (nextInt() % 22); }
        }
        const s1 = serializeTabCapture(t1, { restoreEnabled: true });
        const t2 = {};
        restoreTabCapture(t2, s1);
        const p1 = buildReplayPlan({
            content: t2._contentBuffer, savedCols: t2._contentCols, savedRows: t2._contentRows,
            savedSegments: t2._contentColSegments, viewportCols: c, viewportRows: r,
        });
        const l2 = new BundledTerminal({ cols: p1.cols || c, rows: p1.rows || r, scrollback: 5000, allowProposedApi: true });
        for (const seg of p1.segments) {
            if (l2.cols !== (seg.cols || l2.cols) || l2.rows !== (seg.rows || l2.rows)) l2.resize(seg.cols || l2.cols, seg.rows || l2.rows);
            await writeAsync(l2, seg.text);
        }
        if (l2.cols !== c || l2.rows !== r) l2.resize(c, r);
        // Deliberately omit markTabReplaySeparator(t2)
        for (let st = 0; st < 20; st++) {
            if (st % 3 === 0) { c = 60 + (nextInt() % 65); r = 12 + (nextInt() % 22); l2.resize(c, r); }
            const op = nextInt() % 5;
            let ch = op === 0 ? `\x1b[H\x1b[2Jr2_clr_${seed}_${++sq}\r\n`
                : op === 1 ? `r2_cup_${++sq}\x1b[4;1Hrow4_${sq}\r\n`
                : Array.from({ length: 3 + (nextInt() % 9) }, () => `r2_${seed}_${++sq}\r\n`).join('');
            appendTabCapture(t2, ch, c, r);
            await writeAsync(l2, ch);
        }
        const liveB = trimTrailingEmpty(bufferLines(l2));
        l2.dispose();
        const s2 = serializeTabCapture(t2, { restoreEnabled: true });
        const p2 = buildReplayPlan({
            content: s2.content, savedCols: s2.contentCols, savedRows: s2.contentRows,
            savedSegments: s2.contentColSegments, viewportCols: c, viewportRows: r,
        });
        const r2 = new BundledTerminal({ cols: p2.cols || c, rows: p2.rows || r, scrollback: 5000, allowProposedApi: true });
        for (const seg of p2.segments) {
            if (r2.cols !== (seg.cols || r2.cols) || r2.rows !== (seg.rows || r2.rows)) r2.resize(seg.cols || r2.cols, seg.rows || r2.rows);
            await writeAsync(r2, seg.text);
        }
        if (r2.cols !== c || r2.rows !== r) r2.resize(c, r);
        const restB = trimTrailingEmpty(bufferLines(r2));
        r2.dispose();
        if (JSON.stringify(liveB) === JSON.stringify(restB)) brokenMatches++;
    }
    assert.ok(brokenMatches < 5, `expected RED baseline without lazy separator capture to diverge across multi-round clears, got ${brokenMatches}/5`);

    // Full VM end-to-end check across 10 multi-round seeds (REAL terminal.js + ipc.js + tabs.js + main.js)
    for (let seed = 1; seed <= 10; seed++) {
        const initCols = 76 + seed * 2;
        const initRows = 18 + (seed % 8);
        const h1 = createRestoreHarness({ viewportCols: initCols, viewportRows: initRows });
        const h2 = createRestoreHarness({ viewportCols: initCols, viewportRows: initRows });
        const h3 = createRestoreHarness({ viewportCols: 92, viewportRows: 24 });
        t.after(() => { h1.disposeAll(); h2.disposeAll(); h3.disposeAll(); });

        const tab1 = { id: 't_e2e', name: 'E2E', type: 'local', command: 'bash.exe', args: [], connected: true };
        h1.ctx.TabManager._restored = true;
        h1.ctx.TabManager.tabs.push(tab1);
        h1.ctx.TabManager.activeId = tab1.id;
        h1.ctx.wireTerminal(tab1, 'local_e2e_1');
        h1.ctx.__tq.advance(50);
        // Exceed max viewportRows (25) so scrollback rows above the later clear survive into Restore #2.
        const head = Array.from({ length: 30 }, (_, i) => `e1_${seed}_${i}`).join('\r\n') + '\r\nprompt>';
        h1.ctx.__emit('pty-output', { tabId: 'local_e2e_1', data: head });
        await settleReplay(tab1.term);
        await h1.ctx.saveConfig();
        const saved1 = clone(h1.savedPayloads[h1.savedPayloads.length - 1]);
        h1.disposeAll();

        await h2.restoreLastTabs(saved1);
        const tab2 = h2.ctx.TabManager.tabs[0];
        h2.ctx.wireTerminal(tab2, 'local_e2e_2');
        await settleReplay(tab2.term);
        h2.ctx.__tq.advance(50);
        await settleReplay(tab2.term);

        // First post-replay chunk prints below REPLAY_EPILOGUE's CRLF without overwriting prompt>; resize + clear then preserves scrollback.
        const after1 = `AFTER_1_${seed}\r\n`;
        const afterClr = `\x1b[H\x1b[2JAFTER_CLR_${seed}\r\n`;
        h2.ctx.__emit('pty-output', { tabId: 'local_e2e_2', data: after1 });
        await settleReplay(tab2.term);
        h2.resizeViewport(92, 24, tab2);
        h2.ctx.__emit('pty-output', { tabId: 'local_e2e_2', data: afterClr });
        await settleReplay(tab2.term);
        const live2Lines = trimTrailingEmpty(bufferLines(tab2.term));
        await h2.ctx.saveConfig();
        const saved2 = clone(h2.savedPayloads[h2.savedPayloads.length - 1]);
        assert.equal(saved2[0].content, head + REPLAY_EPILOGUE + after1 + afterClr);
        assert.deepEqual(saved2[0].contentColSegments, [
            { offset: 0, cols: initCols, rows: initRows },
            { offset: head.length + REPLAY_EPILOGUE.length + after1.length, cols: 92, rows: 24 },
        ]);
        h2.disposeAll();

        await h3.restoreLastTabs(saved2);
        const tab3 = h3.ctx.TabManager.tabs[0];
        h3.ctx.wireTerminal(tab3, 'local_e2e_3');
        await settleReplay(tab3.term);
        h3.ctx.__tq.advance(50);
        await settleReplay(tab3.term);
        const restored2Lines = trimTrailingEmpty(bufferLines(tab3.term));
        h3.disposeAll();
        assert.deepEqual(restored2Lines, live2Lines, `VM harness seed ${seed} matches verbatim after Restore #2`);
    }
});

test('alt-screen output preserves pending separator, lifecycle clears reset it, and head-trim keeps single-geometry clean', async t => {
    // 1. Alt-screen output before first normal output keeps separator armed until exit returns to normal buffer
    const hAlt = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hAlt.disposeAll());
    await hAlt.restoreLastTabs([{
        name: 'AltSep', type: 'local', command: 'bash.exe', args: [],
        content: 'prompt$', contentCols: 80, contentRows: 24,
    }]);
    const tabAlt = hAlt.ctx.TabManager.tabs[0];
    hAlt.ctx.wireTerminal(tabAlt, 'local_alt');
    await settleReplay(tabAlt.term);
    hAlt.ctx.__tq.advance(50);
    await settleReplay(tabAlt.term);
    assert.equal(tabAlt._replaySeparatorPending, true);

    hAlt.ctx.__emit('pty-output', { tabId: 'local_alt', data: '\x1b[?1049h\x1b[2JTUI_BODY' });
    assert.equal(tabAlt._replaySeparatorPending, true, 'alt-screen chunk skips capture and leaves pending separator untouched');
    assert.equal(tabAlt._contentBuffer, 'prompt$');

    hAlt.ctx.__emit('pty-output', { tabId: 'local_alt', data: '\x1b[?1049lAFTER_ALT\r\n' });
    assert.equal(tabAlt._replaySeparatorPending, undefined, 'first captured exit chunk flushes separator and disarms flag');
    assert.equal(tabAlt._contentBuffer, 'prompt$' + REPLAY_EPILOGUE + '\x1b[?1049lAFTER_ALT\r\n');

    // 2. Lifecycle clears (clearTabCapture, restoreTabCapture, split entry, saveTerminal restore=false) wipe pending flag
    const directTab = { _contentBuffer: 'old', _contentCols: 80, _contentRows: 24 };
    markTabReplaySeparator(directTab);
    assert.equal(directTab._replaySeparatorPending, true);
    clearTabCapture(directTab);
    assert.equal(directTab._replaySeparatorPending, undefined);
    appendTabCapture(directTab, 'fresh\r\n', 80, 24);
    assert.equal(directTab._contentBuffer, 'fresh\r\n', 'cleared tab receives no stray leading CRLF');

    const emptyMark = {};
    markTabReplaySeparator(emptyMark);
    assert.equal(emptyMark._replaySeparatorPending, undefined, 'empty buffer never arms pending separator');

    const rehydratedEmpty = { _replaySeparatorPending: true };
    restoreTabCapture(rehydratedEmpty, { content: '' });
    assert.equal(rehydratedEmpty._replaySeparatorPending, undefined);

    const rehydratedNonEmpty = { _replaySeparatorPending: true };
    restoreTabCapture(rehydratedNonEmpty, { content: 'non-empty\r\n', contentCols: 80, contentRows: 24 });
    assert.equal(rehydratedNonEmpty._replaySeparatorPending, undefined, 'restoreTabCapture resets stale flag even on non-empty saves');

    // 3. Head-trim across flushed REPLAY_EPILOGUE (single-geometry and multi-segment) preserves valid segment offsets
    const trimTab = {};
    restoreTabCapture(trimTab, {
        content: 'AAAAAA\r\nBBBBBB',
        contentCols: 80,
        contentRows: 24,
    });
    markTabReplaySeparator(trimTab);
    const singleMaxTail = ('BBBBBB' + REPLAY_EPILOGUE + 'CCCCCC').length + 2;
    appendTabCapture(trimTab, 'CCCCCC', 80, 24, singleMaxTail);
    assert.equal(trimTab._replaySeparatorPending, undefined);
    assert.equal(trimTab._contentBuffer, 'BBBBBB' + REPLAY_EPILOGUE + 'CCCCCC');
    assert.deepEqual(trimTab._contentColSegments, [{ offset: 0, cols: 80, rows: 24 }]);
    const ser = serializeTabCapture(trimTab, { restoreEnabled: true });
    assert.equal('contentColSegments' in ser, false, 'single-geometry remains compact after separator flush');

    const multiTrimTab = {};
    restoreTabCapture(multiTrimTab, {
        content: '012345\r\nABCDEF\r\nGHIJKL',
        contentCols: 100,
        contentRows: 30,
        contentColSegments: [
            { offset: 0, cols: 80, rows: 24 },
            { offset: 8, cols: 100, rows: 30 },
        ],
    });
    markTabReplaySeparator(multiTrimTab);
    const multiMaxTail = ('ABCDEF\r\nGHIJKL' + REPLAY_EPILOGUE + 'NEW_90').length + 2;
    appendTabCapture(multiTrimTab, 'NEW_90', 90, 26, multiMaxTail);
    assert.equal(multiTrimTab._replaySeparatorPending, undefined);
    assert.equal(multiTrimTab._contentBuffer, 'ABCDEF\r\nGHIJKL' + REPLAY_EPILOGUE + 'NEW_90');
    assert.deepEqual(multiTrimTab._contentColSegments, [
        { offset: 0, cols: 100, rows: 30 },
        { offset: ('ABCDEF\r\nGHIJKL' + REPLAY_EPILOGUE).length, cols: 90, rows: 26 },
    ]);

    // 4. Split entry and saveTerminal(restoreLocalContent=false) symmetry in real VM
    const hSym = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
    t.after(() => hSym.disposeAll());
    await hSym.restoreLastTabs([{
        name: 'SymTab', type: 'local', command: 'bash.exe', args: [],
        content: 'sym_old', contentCols: 80, contentRows: 24,
    }]);
    const symTab = hSym.ctx.TabManager.tabs[0];
    hSym.ctx.wireTerminal(symTab, 'local_sym');
    await settleReplay(symTab.term);
    assert.equal(symTab._replaySeparatorPending, true);

    vm.runInContext(src('settings.js').match(/function saveTerminal\(\) \{[\s\S]*?\n\}/)[0], hSym.ctx, { filename: 'settings.js' });
    hSym.ctx.getToggle = id => id !== 'toggle-restore-local';
    hSym.ctx.persistSettings = () => Promise.resolve();
    hSym.ctx.saveTerminal();
    assert.equal(symTab._replaySeparatorPending, undefined, 'saveTerminal(restoreLocalContent=false) clears _replaySeparatorPending');

    symTab._replaySeparatorPending = true;
    hSym.ctx.TabManager.addPaneRelativeTo(symTab, 'r');
    assert.equal(symTab._replaySeparatorPending, undefined, 'split entry clears _replaySeparatorPending');
});

test('multi-round restore prevents SGR color/bold bleed and DEC Special Graphics charset corruption across restarts', async t => {
    const inspectRow = (term, prefix) => {
        const buf = term.buffer.active;
        for (let y = 0; y < buf.length; y++) {
            const line = buf.getLine(y);
            if (!line) continue;
            const text = line.translateToString(true);
            if (text.startsWith(prefix)) {
                const cell = line.getCell(0);
                return {
                    found: true,
                    text,
                    bold: cell.isBold() !== 0,
                    fgDefault: cell.isFgDefault(),
                };
            }
        }
        return { found: false };
    };

    // 1. Unclosed SGR (\x1b[1;31m) in Round 1 must not bleed onto Round 2 post-restore output after Restore #2
    {
        const sgrHead = 'ok_line\r\n\x1b[1;31mRED_UNCLOSED';
        const h1 = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
        const h2 = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
        t.after(() => { h1.disposeAll(); h2.disposeAll(); });

        await h1.restoreLastTabs([{
            name: 'SGR', type: 'local', command: 'bash.exe', args: [],
            content: sgrHead, contentCols: 80, contentRows: 24,
        }]);
        const t1 = h1.ctx.TabManager.tabs[0];
        h1.ctx.wireTerminal(t1, 'local_sgr_1');
        await settleReplay(t1.term);
        h1.ctx.__tq.advance(50);
        await settleReplay(t1.term);
        h1.ctx.__emit('pty-output', { tabId: 'local_sgr_1', data: 'PLAIN_AFTER_SGR\r\n' });
        await settleReplay(t1.term);
        const liveSgr = inspectRow(t1.term, 'PLAIN_AFTER_SGR');
        assert.deepEqual(liveSgr, { found: true, text: 'PLAIN_AFTER_SGR', bold: false, fgDefault: true });
        await h1.ctx.saveConfig();
        const saved = clone(h1.savedPayloads[h1.savedPayloads.length - 1]);
        h1.disposeAll();

        await h2.restoreLastTabs(saved);
        const t2 = h2.ctx.TabManager.tabs[0];
        h2.ctx.wireTerminal(t2, 'local_sgr_2');
        await settleReplay(t2.term);
        h2.ctx.__tq.advance(50);
        await settleReplay(t2.term);
        const restSgr = inspectRow(t2.term, 'PLAIN_AFTER_SGR');
        assert.deepEqual(restSgr, { found: true, text: 'PLAIN_AFTER_SGR', bold: false, fgDefault: true }, 'full REPLAY_EPILOGUE resets SGR so Round 2 text is unstyled after Restore #2');
        h2.disposeAll();

        // RED control: saving only '\r\n' instead of REPLAY_EPILOGUE bleeds bold/red SGR into Restore #2
        const staleTerm = new BundledTerminal({ cols: 80, rows: 24, allowProposedApi: true });
        await writeAsync(staleTerm, buildReplayPlan({
            content: sgrHead + '\r\nPLAIN_AFTER_SGR\r\n', savedCols: 80, savedRows: 24, viewportCols: 80, viewportRows: 24,
        }).segments[0].text);
        const bled = inspectRow(staleTerm, 'PLAIN_AFTER_SGR');
        staleTerm.dispose();
        assert.equal(bled.found && bled.bold && !bled.fgDefault, true, 'RED control confirms plain CRLF separator bleeds SGR');
    }

    // 2. Unclosed DEC Special Graphics charset (\x1b(0) in Round 1 must not garble Round 2 ASCII into box-drawing glyphs
    {
        const decHead = 'head_line\r\n\x1b(0lqqk';
        const h1 = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
        const h2 = createRestoreHarness({ viewportCols: 80, viewportRows: 24 });
        t.after(() => { h1.disposeAll(); h2.disposeAll(); });

        await h1.restoreLastTabs([{
            name: 'Charset', type: 'local', command: 'bash.exe', args: [],
            content: decHead, contentCols: 80, contentRows: 24,
        }]);
        const t1 = h1.ctx.TabManager.tabs[0];
        h1.ctx.wireTerminal(t1, 'local_dec_1');
        await settleReplay(t1.term);
        h1.ctx.__tq.advance(50);
        await settleReplay(t1.term);
        h1.ctx.__emit('pty-output', { tabId: 'local_dec_1', data: 'new 1 qxk\r\n' });
        await settleReplay(t1.term);
        const liveDec = inspectRow(t1.term, 'new 1 qxk');
        assert.equal(liveDec.found, true, 'live Round 2 prints uncorrupted ASCII after REPLAY_EPILOGUE');
        await h1.ctx.saveConfig();
        const saved = clone(h1.savedPayloads[h1.savedPayloads.length - 1]);
        h1.disposeAll();

        await h2.restoreLastTabs(saved);
        const t2 = h2.ctx.TabManager.tabs[0];
        h2.ctx.wireTerminal(t2, 'local_dec_2');
        await settleReplay(t2.term);
        h2.ctx.__tq.advance(50);
        await settleReplay(t2.term);
        const restDec = trimTrailingEmpty(bufferLines(t2.term));
        assert.equal(restDec.includes('new 1 qxk'), true, `full REPLAY_EPILOGUE resets G0 charset so Round 2 ASCII survives Restore #2, got: ${JSON.stringify(restDec)}`);
        h2.disposeAll();

        // RED control: saving only '\r\n' instead of REPLAY_EPILOGUE turns 'new 1 qxk' into box-drawing glyphs
        const brokenTerm = new BundledTerminal({ cols: 80, rows: 24, allowProposedApi: true });
        await writeAsync(brokenTerm, buildReplayPlan({
            content: decHead + '\r\nnew 1 qxk\r\n', savedCols: 80, savedRows: 24, viewportCols: 80, viewportRows: 24,
        }).segments[0].text);
        const brokenLines = trimTrailingEmpty(bufferLines(brokenTerm));
        brokenTerm.dispose();
        assert.equal(brokenLines.includes('new 1 qxk'), false, 'RED control confirms plain CRLF separator garbles Round 2 ASCII under G0 DEC charset');
    }
});
