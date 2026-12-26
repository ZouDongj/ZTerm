// Baseline parity and fragmented-chunk corpus locking the four renderer
// Unicode width helpers and the four renderer VT scanners prior to any future
// consolidation. Pure test coverage: intentionally documents both exact
// invariants and verified behavioral divergences so future refactoring cannot
// change edge-case semantics silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const unicodeWidth = require('../src/renderer/unicode-width.js');
const postParseCaret = require('../src/renderer/post-parse-caret.js');
const inkCaretObserver = require('../src/renderer/ink-caret-observer.js');
const conptyCaret = require('../src/renderer/conpty-caret.js');
const highlightUtils = require('../src/renderer/highlight-utils.js');
const restoreContent = require('../src/renderer/restore-content.js');

function readRendererSrc(file) {
    return readFileSync(new URL(`../src/renderer/${file}`, import.meta.url), 'utf8');
}

function loadIsolatedRendererExport(file, expr) {
    const ctx = vm.createContext({});
    ctx.globalThis = ctx;
    vm.runInContext(readRendererSrc(file), ctx, { filename: file });
    return vm.runInContext(expr, ctx);
}

function diffCodepointWidths(baselineFn, candidateFn, takesString) {
    const diffs = { bmp: {}, astral: {} };
    let total = 0;
    for (let cp = 0; cp <= 0x10FFFF; cp++) {
        const expected = baselineFn(cp);
        const actual = takesString ? candidateFn(String.fromCodePoint(cp)) : candidateFn(cp);
        if (expected === actual) continue;
        total += 1;
        const bucket = cp < 0x10000 ? diffs.bmp : diffs.astral;
        const key = `${expected}->${actual}`;
        bucket[key] = (bucket[key] || 0) + 1;
    }
    return { diffs, total };
}

// ── 1. Full-codepoint width census across all four renderer width helpers ────

const EXPECTED_WIDTH_DIFFS = {
    postParseWithProvider: {
        total: 0,
        diffs: { bmp: {}, astral: {} },
    },
    postParseFallback: {
        total: 1355,
        diffs: {
            bmp: { '0->1': 861, '2->1': 101, '0->2': 8 },
            astral: { '0->1': 383, '1->2': 2 },
        },
    },
    inkWithProvider: {
        total: 1255,
        diffs: {
            bmp: { '0->1': 861, '0->2': 8, '1->2': 1 },
            astral: { '0->1': 383, '1->2': 2 },
        },
    },
    inkFallback: {
        total: 1356,
        diffs: {
            bmp: { '0->1': 861, '2->1': 101, '0->2': 8, '1->2': 1 },
            astral: { '0->1': 383, '1->2': 2 },
        },
    },
    restoreFallback: {
        total: 1276,
        diffs: {
            bmp: { '0->1': 796, '2->1': 89, '0->2': 8 },
            astral: { '0->1': 383 },
        },
    },
};

test('width census compares all four width helpers across U+0000..U+10FFFF and locks known divergences', (t) => {
    const postParseIso = loadIsolatedRendererExport('post-parse-caret.js', '__postParseCaretInternals.charWidth');
    const inkIso = loadIsolatedRendererExport('ink-caret-observer.js', '__inkCaretObserverInternals.charWidth');
    const restoreIsoFallback = loadIsolatedRendererExport('restore-content.js', '_fallbackCharWidth');

    const measured = {
        postParseWithProvider: diffCodepointWidths(unicodeWidth.wcwidth, postParseCaret.charWidth, true),
        postParseFallback: diffCodepointWidths(unicodeWidth.wcwidth, postParseIso, true),
        inkWithProvider: diffCodepointWidths(unicodeWidth.wcwidth, inkCaretObserver.charWidth, true),
        inkFallback: diffCodepointWidths(unicodeWidth.wcwidth, inkIso, true),
        restoreFallback: diffCodepointWidths(unicodeWidth.wcwidth, restoreIsoFallback, false),
    };

    t.diagnostic(JSON.stringify({ codepointsCompared: 0x110000, measured }));

    for (const [name, expected] of Object.entries(EXPECTED_WIDTH_DIFFS)) {
        assert.deepEqual(measured[name], expected, `${name} full-codepoint census matches baseline`);
    }

    // Lock the sentinel codepoints behind those counts.
    assert.equal(unicodeWidth.wcwidth(0x303F), 1, 'zterm6 treats U+303F as width 1');
    assert.equal(postParseCaret.charWidth('\u303F'), 1, 'post-parse-caret keeps U+303F at width 1');
    assert.equal(postParseIso('\u303F'), 1, 'post-parse-caret fallback keeps U+303F at width 1');
    assert.equal(inkCaretObserver.charWidth('\u303F'), 2, 'ink-caret-observer widens U+303F via BMP 2E80..A4CF');

    // Ink delegates only BMP width===2 to unicodeWidth, falling back for controls/astral.
    assert.equal(inkCaretObserver.charWidth('\u26A1'), 2, 'ink-caret-observer picks up BMP-widened U+26A1 via provider');
    assert.equal(inkIso('\u26A1'), 1, 'ink-caret-observer without provider drops U+26A1 to 1');
    assert.equal(postParseIso('\u26A1'), 1, 'post-parse-caret without provider drops U+26A1 to 1');
    assert.equal(inkCaretObserver.charWidth('\x00'), 1, 'ink-caret-observer returns 1 for C0 control');
    assert.equal(postParseCaret.charWidth('\x00'), 0, 'post-parse-caret with provider returns 0 for C0 control');

    // Surrogate-border non-characters 0x2FFFE / 0x2FFFF and 0x2329 / 0xFE10..0xFE19.
    assert.equal(unicodeWidth.wcwidth(0x2FFFE), 1);
    assert.equal(unicodeWidth.wcwidth(0x2FFFF), 1);
    assert.equal(postParseIso(String.fromCodePoint(0x2FFFE)), 2);
    assert.equal(inkCaretObserver.charWidth(String.fromCodePoint(0x2FFFE)), 2);
    assert.equal(restoreIsoFallback(0x2FFFE), 1);
    assert.equal(restoreIsoFallback(0x2329), 2);
    assert.equal(restoreIsoFallback(0xFE10), 2);
    assert.equal(restoreIsoFallback(0x26A1), 1);
    assert.equal(restoreIsoFallback(0x0301), 1);

    // Behavioral check on restore-content inferReplayCols (with and without provider on globalThis).
    const restoreIsoInfer = loadIsolatedRendererExport('restore-content.js', 'inferReplayCols');
    const prevGlobalWidth = globalThis.__unicodeWidth;
    try {
        delete globalThis.__unicodeWidth;
        assert.equal(restoreContent.inferReplayCols('A\u26A1\rB'), 2, 'inferReplayCols falls back when __unicodeWidth is absent');
        assert.equal(restoreContent.inferReplayCols('A\u{1F311}\rB'), 3, 'inferReplayCols treats astral emoji as width 2 without provider');
        globalThis.__unicodeWidth = unicodeWidth;
        assert.equal(restoreContent.inferReplayCols('A\u26A1\rB'), 3, 'inferReplayCols uses global __unicodeWidth when registered');
        assert.equal(restoreIsoInfer('A\u26A1\rB'), 2, 'isolated restore-content without __unicodeWidth uses _fallbackCharWidth');
    } finally {
        if (prevGlobalWidth !== undefined) globalThis.__unicodeWidth = prevGlobalWidth;
        else delete globalThis.__unicodeWidth;
    }
});

// ── 2. Shared fragmented-chunk VT corpus across all four VT scanners ────────

const VT_STREAM_CORPUS = [
    {
        name: 'ConPTY painted-caret sync block',
        input: '\x1b[?2026h\x1b[?25l\x1b[1;1H\x1b[0;39;49ma\x1b[0;7;39;49m \x1b[0m\x1b[1;2H\x1b[?25l\x1b[?2026l',
    },
    {
        name: 'DA1, win32-input, DECSCUSR space intermediate, DECRQM, and OSC 8 ST',
        input: '\x1b[c\x1b[?9001hhello\x1b[0 qw\x1b[?1049$p\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\',
    },
    {
        name: 'Ink sync unit with truecolor caret',
        input: '\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[0;39;49mab\x1b[0;38;2;0;0;0;48;2;255;255;255mc\x1b[0m\x1b[2;4H\x1b[?25l\x1b[?2026l',
    },
    {
        name: 'Ink frame-form unit with BEL OSC 8',
        input: '\x1b[0m\x1b]8;;\x07\x1b[H\x1b[1B\x1b[2C\x1b[7mx\x1b[27my\x1b[24;1H\x1b[2;4H',
    },
    {
        name: 'SCS charset designations, 2-byte ESC, DCS/PM/APC with ST',
        input: '\x1b(B\x1b)0\x1b7\x1b8\x1bD\x1bM\x1bPq#0\x1b\\\x1b^pm\x1b\\\x1b_apc\x1b\\ok',
    },
    {
        name: 'Malformed CSI followed by valid CSI SGR and newline',
        input: '\x1b[12\x1b[31mred\x1b[0m\x1b[12\nnext',
    },
    {
        name: 'Mixed BMP widened emoji, astral emoji, and CJK inside sync unit',
        input: '\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[0;39;49ma\u26A1\u{1F311}\u4E2D\x1b[0;7;39;49m \x1b[0m\x1b[2;8H\x1b[?25l\x1b[?2026l',
    },
];

function runConPty(chunks) {
    let da1 = 0;
    let win32 = 0;
    let out = '';
    const filter = conptyCaret.createConPtyCaretFilter({
        mode: 'fix',
        onDa1Query: () => { da1 += 1; },
        onWin32InputMode: () => { win32 += 1; },
    });
    for (const chunk of chunks) out += filter.push(chunk);
    return { out, da1, win32, state: filter.state() };
}

function runInkObserver(chunks) {
    const candidates = [];
    const units = [];
    const cells = [];
    const eraseRows = [];
    let hidAny = false;
    const obs = inkCaretObserver.createInkCaretObserver({
        rows: 24,
        cols: 80,
        onCandidate: ({ chunkSeq, ...rest }) => candidates.push(rest),
        onUnit: ({ chunkSeq, ...rest }) => units.push(rest),
        onChunkWrites: (report) => {
            cells.push(...report.cells);
            eraseRows.push(...report.rows);
            if (report.hid) hidAny = true;
        },
    });
    for (const chunk of chunks) obs.push(chunk);
    const state = obs.state();
    delete state.chunkSeq;
    return { candidates, units, cells, eraseRows, hidAny, state };
}

function runHighlightScanner(chunks) {
    const streamState = highlightUtils.createHighlightStreamState();
    const protectedMask = [];
    for (const chunk of chunks) {
        const { ranges } = highlightUtils.scanHighlightLine(chunk, streamState, true);
        const mask = new Array(chunk.length).fill(0);
        for (const r of ranges) {
            for (let i = r.start; i < r.end; i++) mask[i] = 1;
        }
        protectedMask.push(...mask);
    }
    return { streamState, protectedMask };
}

function runRestoreCapture(chunks) {
    const tab = {};
    for (const chunk of chunks) restoreContent.appendTabCapture(tab, chunk, 80, 24);
    const serialized = restoreContent.serializeTabCapture(tab, { restoreEnabled: true });
    return {
        tail: tab._contentBuffer,
        replay: restoreContent.displayOnlyReplay(tab._contentBuffer),
        plan: restoreContent.buildReplayPlan({
            content: serialized.content,
            savedCols: serialized.contentCols,
            savedRows: serialized.contentRows,
            savedSegments: serialized.contentColSegments,
            viewportCols: 80,
            viewportRows: 24,
        }),
    };
}

test('all four VT scanners are invariant across every scalar split point and 1-scalar streaming', () => {
    for (const { name, input } of VT_STREAM_CORPUS) {
        const baseConPty = runConPty([input]);
        const baseInk = runInkObserver([input]);
        const baseHighlight = runHighlightScanner([input]);
        const baseRestore = runRestoreCapture([input]);

        for (let k = 1; k < input.length; k++) {
            const prevCode = input.charCodeAt(k - 1);
            // Keep UTF-16 surrogate pairs together (transport TextDecoder emits scalars).
            if (prevCode >= 0xD800 && prevCode <= 0xDBFF) continue;
            const twoChunks = [input.slice(0, k), input.slice(k)];
            assert.deepEqual(runConPty(twoChunks), baseConPty, `${name}: conpty split@${k}`);
            assert.deepEqual(runInkObserver(twoChunks), baseInk, `${name}: ink split@${k}`);
            assert.deepEqual(runHighlightScanner(twoChunks), baseHighlight, `${name}: highlight split@${k}`);
            assert.deepEqual(runRestoreCapture(twoChunks), baseRestore, `${name}: restore split@${k}`);
        }

        const singleScalars = Array.from(input);
        assert.deepEqual(runConPty(singleScalars), baseConPty, `${name}: conpty 1-scalar`);
        assert.deepEqual(runInkObserver(singleScalars), baseInk, `${name}: ink 1-scalar`);
        assert.deepEqual(runHighlightScanner(singleScalars), baseHighlight, `${name}: highlight 1-scalar`);
        assert.deepEqual(runRestoreCapture(singleScalars), baseRestore, `${name}: restore 1-scalar`);
    }
});

test('conpty-caret is invariant across arbitrary raw UTF-8 byte splits inside multi-byte emoji', () => {
    const sample = VT_STREAM_CORPUS[6].input;
    const bytes = new TextEncoder().encode(sample);
    const expected = runConPty([bytes]);
    assert.equal(
        expected.out,
        '\x1b[?2026h\x1b[2;1H\x1b[0;39;49ma\u26A1\u{1F311}\u4E2D\x1b[0;39;49m \x1b[0m\x1b[2;8H\x1b[?2026l\x1b[?25h',
    );
    for (let k = 1; k < bytes.length; k++) {
        assert.deepEqual(
            runConPty([bytes.subarray(0, k), bytes.subarray(k)]),
            expected,
            `conpty UTF-8 byte split@${k}`,
        );
    }
});

test('conpty-caret readSequence handles complete, prefix-truncated, and malformed sequences cleanly', () => {
    const completeCases = [
        { seq: '\x1b[38;2;224;108;117m', kind: 'csi' },
        { seq: '\x1b[0 q', kind: 'csi' },
        { seq: '\x1b]0;title\x07', kind: 'str' },
        { seq: '\x1b]8;;https://example.com\x1b\\', kind: 'str' },
        { seq: '\x1bPq#0\x1b\\', kind: 'str' },
        { seq: '\x1b^pm\x1b\\', kind: 'str' },
        { seq: '\x1b_apc\x1b\\', kind: 'str' },
        { seq: '\x1b(B', kind: 'esc' },
        { seq: '\x1b#8', kind: 'esc' },
        { seq: '\x1b7', kind: 'esc' },
    ];
    for (const { seq, kind } of completeCases) {
        assert.deepEqual(conptyCaret.readSequence(seq, 0), { end: seq.length, kind });
        for (let k = 1; k < seq.length; k++) {
            assert.equal(conptyCaret.readSequence(seq.slice(0, k), 0), null, `truncated prefix k=${k}`);
        }
    }
    assert.deepEqual(conptyCaret.readSequence('\x1b[12\nnext', 0), { reject: true });
    assert.deepEqual(conptyCaret.readSequence('\x1b[12\x1b[31m', 0), { reject: true });
});

test('applyHighlightToLine never injects ANSI inside split escape, OSC, DCS, or C1 protected spans', () => {
    const rule = [{ text: 'token', isRegExp: false, isCaseSensitive: true, foreground: true, foregroundColor: '#ff0000' }];
    const line = '\x1b]8;;https://token.example\x1b\\token\x1b]8;;\x1b\\';
    const wholeState = highlightUtils.createHighlightStreamState();
    const wholeOut = highlightUtils.applyHighlightToLine(line, rule, null, wholeState);
    assert.ok(wholeOut.includes('\x1b]8;;https://token.example\x1b\\'), 'URL inside OSC 8 stays untouched');
    assert.ok(wholeOut.includes('\x1b[38;2;255;0;0mtoken\x1b[39m'), 'visible label token is highlighted');

    // Feed broken mid-OSC chunks via streamState across calls: the second half still stays protected.
    const splitIdx = line.indexOf('https://') + 'https://tok'.length;
    const splitState = highlightUtils.createHighlightStreamState();
    const part1 = highlightUtils.applyHighlightToLine(line.slice(0, splitIdx), rule, null, splitState);
    const part2 = highlightUtils.applyHighlightToLine(line.slice(splitIdx), rule, null, splitState);
    assert.equal(part1 + part2, wholeOut, 'splitting mid-OSC preserves exact highlight boundary');
});

// ── 3. Verified cross-scanner divergence matrix (fail-closed contract lock) ─

test('verified cross-scanner divergences are pinned explicitly before any future unification', () => {
    // 1. BEL inside DCS (\x1bPfoo\x07bar\x1b\\OK):
    //    conpty-caret & ink-caret-observer terminate DCS on BEL; highlight-utils & restore-content require ST/C1/CAN/SUB.
    const dcsBel = '\x1bPfoo\x07bar\x1b\\OK';
    assert.deepEqual(conptyCaret.readSequence(dcsBel, 0), { end: 6, kind: 'str' });
    const inkDcsCells = [];
    const inkDcsObs = inkCaretObserver.createInkCaretObserver({
        rows: 24,
        cols: 80,
        onChunkWrites: (w) => inkDcsCells.push(...w.cells.map((c) => c[2])),
    });
    inkDcsObs.push(dcsBel);
    assert.equal(inkDcsCells.join(''), 'bar', 'ink ends DCS at BEL (prints bar), then loses position on bare ST');
    assert.equal(inkDcsObs.state().positionKnown, false);
    assert.deepEqual(
        highlightUtils.scanHighlightLine(dcsBel, highlightUtils.createHighlightStreamState(), false).ranges,
        [{ start: 0, end: 11 }],
        'highlight-utils keeps BEL inside DCS protected until ST',
    );
    assert.equal(restoreContent.displayOnlyReplay(dcsBel), 'OK', 'restore-content skips DCS..ST across BEL');

    // 2. ESC # 8 (DECALN):
    //    conpty-caret, highlight-utils, restore-content consume 3 bytes; ink-caret-observer consumes only ESC #.
    const decaln = '\x1b#8A';
    assert.deepEqual(conptyCaret.readSequence(decaln, 0), { end: 3, kind: 'esc' });
    let inkDecalnComplete = true;
    const inkDecalnObs = inkCaretObserver.createInkCaretObserver({
        rows: 24,
        cols: 80,
        onChunkWrites: (w) => { inkDecalnComplete = w.complete; },
    });
    inkDecalnObs.push(decaln);
    assert.equal(inkDecalnObs.state().positionKnown, false, 'ink loses position on 2-byte ESC #');
    assert.equal(inkDecalnComplete, false, 'trailing 8A runs after position loss');
    assert.deepEqual(
        highlightUtils.scanHighlightLine(decaln, highlightUtils.createHighlightStreamState(), false).ranges,
        [{ start: 0, end: 3 }],
    );
    assert.equal(restoreContent.displayOnlyReplay(decaln), 'A');

    // 3. 8-bit C1 controls (\u009b31m), ESC X (SOS), and CAN (0x18) sequence abort:
    //    recognized by highlight-utils & restore-content; not parsed as controls/aborts by conpty-caret or ink-caret-observer.
    const c1AndAbort = '\u009b31mA\x1bXsos\x1b\\B\x1b[12\x18C';
    assert.equal(conptyCaret.createConPtyCaretFilter({ mode: 'fix' }).push(c1AndAbort), c1AndAbort);
    const inkC1Cells = [];
    inkCaretObserver.createInkCaretObserver({
        rows: 24,
        cols: 80,
        onChunkWrites: (w) => inkC1Cells.push(...w.cells.map((c) => c[2])),
    }).push(c1AndAbort);
    assert.equal(inkC1Cells.join(''), '\u009b31mA', 'ink treats 0x9b as printable and loses position on ESC X');

    const hlC1State = highlightUtils.createHighlightStreamState();
    const hlC1 = highlightUtils.scanHighlightLine(c1AndAbort, hlC1State, false);
    assert.deepEqual(hlC1.ranges, [
        { start: 0, end: 4 },
        { start: 5, end: 12 },
        { start: 13, end: 18 },
    ]);
    assert.equal(hlC1State.sgr.fg, '31');
    assert.equal(restoreContent.displayOnlyReplay(c1AndAbort), '\x1b[31mABC');

    // 4. Malformed CSI aborted by fresh ESC (\x1b[12\x1b[31mX):
    const malformed = '\x1b[12\x1b[31mX';
    assert.equal(conptyCaret.createConPtyCaretFilter({ mode: 'fix' }).push(malformed), malformed);
    const inkMalCells = [];
    inkCaretObserver.createInkCaretObserver({
        rows: 24,
        cols: 80,
        onChunkWrites: (w) => inkMalCells.push(...w.cells.map((c) => c[2])),
    }).push(malformed);
    assert.equal(inkMalCells.join(''), '[12X', 'ink ignores malformed ESC, prints [12, then parses CSI 31m before X');
    const hlMalState = highlightUtils.createHighlightStreamState();
    assert.deepEqual(
        highlightUtils.scanHighlightLine(malformed, hlMalState, false).ranges,
        [{ start: 0, end: 9 }],
    );
    assert.equal(hlMalState.sgr.fg, '31');
    assert.equal(restoreContent.displayOnlyReplay(malformed), '\x1b[31mX');
});
