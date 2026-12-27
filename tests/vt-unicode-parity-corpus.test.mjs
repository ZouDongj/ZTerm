// Baseline parity and fragmented-chunk corpus locking the four renderer
// Unicode width helpers and the four renderer VT scanners prior to any future
// consolidation. Pure test coverage: intentionally locks exact golden
// outputs, full-codepoint SHA-256 digests, split-index invariance, and
// verified cross-scanner divergences so future refactoring cannot change
// edge-case semantics silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

function measureWidthTable(baselineFn, candidateFn, takesString) {
    const diffs = { bmp: {}, astral: {} };
    let total = 0;
    const raw = Buffer.allocUnsafe(0x110000);
    for (let cp = 0; cp <= 0x10FFFF; cp++) {
        const expected = baselineFn(cp);
        const actual = takesString ? candidateFn(String.fromCodePoint(cp)) : candidateFn(cp);
        raw[cp] = actual & 0xff;
        if (expected === actual) continue;
        total += 1;
        const bucket = cp < 0x10000 ? diffs.bmp : diffs.astral;
        const key = `${expected}->${actual}`;
        bucket[key] = (bucket[key] || 0) + 1;
    }
    return {
        diffs,
        total,
        sha256: createHash('sha256').update(raw).digest('hex'),
    };
}

// ── 1. Full-codepoint width census + SHA-256 across all four width helpers ──

const ZTERM6_WIDTH_SHA256 = '905fecdcbe0b3eafe8446b06415a0186c05c924e0a62dd45ac519fb025c03acb';

const EXPECTED_WIDTH_TABLES = {
    postParseWithProvider: {
        total: 0,
        diffs: { bmp: {}, astral: {} },
        sha256: ZTERM6_WIDTH_SHA256,
    },
    postParseFallback: {
        total: 1355,
        diffs: {
            bmp: { '0->1': 861, '2->1': 101, '0->2': 8 },
            astral: { '0->1': 383, '1->2': 2 },
        },
        sha256: '51e41b50a0ab825e4c58d76654face0a836797c421075bc642d6e31e6bae4d0c',
    },
    inkWithProvider: {
        total: 1255,
        diffs: {
            bmp: { '0->1': 861, '0->2': 8, '1->2': 1 },
            astral: { '0->1': 383, '1->2': 2 },
        },
        sha256: '87e8b9b681018920a25821a40f5ddd33f8886c173cf58d6de84181ff86fe80ad',
    },
    inkFallback: {
        total: 1356,
        diffs: {
            bmp: { '0->1': 861, '2->1': 101, '0->2': 8, '1->2': 1 },
            astral: { '0->1': 383, '1->2': 2 },
        },
        sha256: '65e76888fb5397eba3f4653c6d2f1e4abbd7dcbca0aecf5441d95bf62026e12c',
    },
    restoreFallback: {
        total: 1276,
        diffs: {
            bmp: { '0->1': 796, '2->1': 89, '0->2': 8 },
            astral: { '0->1': 383 },
        },
        sha256: '98f543c5e5ee7bc0a5f5107ad4336026d7be27601d70e7637e4f1b6755f56f45',
    },
};

test('width census locks diffs and SHA-256 hashes across U+0000..U+10FFFF for all four helpers', (t) => {
    const postParseIso = loadIsolatedRendererExport('post-parse-caret.js', '__postParseCaretInternals.charWidth');
    const inkIso = loadIsolatedRendererExport('ink-caret-observer.js', '__inkCaretObserverInternals.charWidth');
    const restoreIsoFallback = loadIsolatedRendererExport('restore-content.js', '_fallbackCharWidth');

    const baselineTable = measureWidthTable(unicodeWidth.wcwidth, unicodeWidth.wcwidth, false);
    assert.equal(baselineTable.total, 0);
    assert.equal(baselineTable.sha256, ZTERM6_WIDTH_SHA256, 'zterm6 provider full table SHA-256');

    const measured = {
        postParseWithProvider: measureWidthTable(unicodeWidth.wcwidth, postParseCaret.charWidth, true),
        postParseFallback: measureWidthTable(unicodeWidth.wcwidth, postParseIso, true),
        inkWithProvider: measureWidthTable(unicodeWidth.wcwidth, inkCaretObserver.charWidth, true),
        inkFallback: measureWidthTable(unicodeWidth.wcwidth, inkIso, true),
        restoreFallback: measureWidthTable(unicodeWidth.wcwidth, restoreIsoFallback, false),
    };

    t.diagnostic(JSON.stringify({ codepointsCompared: 0x110000, measured }));

    for (const [name, expected] of Object.entries(EXPECTED_WIDTH_TABLES)) {
        assert.deepEqual(measured[name], expected, `${name} full-codepoint table matches baseline`);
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

    // Plane-end non-characters 0x2FFFE / 0x2FFFF and 0x2329 / 0xFE10..0xFE19.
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

// ── 2. Shared fragmented-chunk & golden-output VT corpus ────────────────────

const VT_STREAM_CORPUS = [
    {
        name: 'ConPTY painted-caret sync block',
        input: '\x1b[?2026h\x1b[?25l\x1b[1;1H\x1b[0;39;49ma\x1b[0;7;39;49m \x1b[0m\x1b[1;2H\x1b[?25l\x1b[?2026l',
        golden: {
            conpty: { out: '\x1b[?2026h\x1b[1;1H\x1b[0;39;49ma\x1b[0;39;49m \x1b[0m\x1b[1;2H\x1b[?2026l\x1b[?25h', da1: 0, win32: 0 },
            ink: {
                candidates: [{ unitSeq: 1, x: 1, y: 0, char: ' ', width: 1, fg: null, bg: null, style: 'reverse', restoreSgr: '0' }],
                chars: 'a ',
                positionKnown: true,
                frameUnits: 0,
            },
            highlight: { ranges: [{ start: 0, end: 30 }, { start: 31, end: 43 }, { start: 44, end: 68 }], sgrFg: null },
            restore: { replay: '\x1b[?25l\x1b[1;1H\x1b[0;39;49ma\x1b[0;7;39;49m \x1b[0m\x1b[1;2H\x1b[?25l' },
        },
    },
    {
        name: 'DA1, win32-input, DECSCUSR space intermediate, DECRQM, and OSC 8 ST',
        input: '\x1b[c\x1b[?9001hhello\x1b[0 qw\x1b[?1049$p\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\',
        golden: {
            conpty: { out: '\x1b[?9001hhello\x1b[0 qw\x1b[?1049$p\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\', da1: 1, win32: 1 },
            ink: { candidates: [], chars: 'hellowlink', positionKnown: true, frameUnits: 0 },
            highlight: { ranges: [{ start: 0, end: 11 }, { start: 16, end: 21 }, { start: 22, end: 57 }, { start: 61, end: 68 }], sgrFg: null },
            restore: { replay: 'hellowlink' },
        },
    },
    {
        name: 'Ink sync unit with truecolor caret',
        input: '\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[0;39;49mab\x1b[0;38;2;0;0;0;48;2;255;255;255mc\x1b[0m\x1b[2;4H\x1b[?25l\x1b[?2026l',
        golden: {
            conpty: { out: '\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[0;39;49mab\x1b[0;38;2;0;0;0;48;2;255;255;255mc\x1b[0m\x1b[2;4H\x1b[?25l\x1b[?2026l', da1: 0, win32: 0 },
            ink: {
                candidates: [{ unitSeq: 1, x: 2, y: 1, char: 'c', width: 1, fg: '0;0;0', bg: '255;255;255', style: 'truecolor', restoreSgr: '0;39;49' }],
                chars: 'abc',
                positionKnown: true,
                frameUnits: 0,
            },
            highlight: { ranges: [{ start: 0, end: 30 }, { start: 32, end: 64 }, { start: 65, end: 89 }], sgrFg: null },
            restore: { replay: '\x1b[?25l\x1b[2;1H\x1b[0;39;49mab\x1b[0;38;2;0;0;0;48;2;255;255;255mc\x1b[0m\x1b[2;4H\x1b[?25l' },
        },
    },
    {
        name: 'Ink frame-form unit with BEL OSC 8',
        input: '\x1b[0m\x1b]8;;\x07\x1b[H\x1b[1B\x1b[2C\x1b[7mx\x1b[27my\x1b[24;1H\x1b[2;4H',
        golden: {
            conpty: { out: '\x1b[0m\x1b]8;;\x07\x1b[H\x1b[1B\x1b[2C\x1b[7mx\x1b[27my\x1b[24;1H\x1b[2;4H', da1: 0, win32: 0 },
            ink: {
                candidates: [{ unitSeq: 1, x: 2, y: 1, char: 'x', width: 1, fg: null, bg: null, style: 'reverse', restoreSgr: '0' }],
                chars: 'xy',
                positionKnown: true,
                frameUnits: 1,
            },
            highlight: { ranges: [{ start: 0, end: 25 }, { start: 26, end: 31 }, { start: 32, end: 45 }], sgrFg: null },
            restore: { replay: '\x1b[0m\x1b[H\x1b[1B\x1b[2C\x1b[7mx\x1b[27my\x1b[24;1H\x1b[2;4H' },
        },
    },
    {
        name: 'SCS charset designations, 2-byte ESC, DCS/PM/APC with ST',
        input: '\x1b(B\x1b)0\x1b7\x1b8\x1bD\x1bM\x1bPq#0\x1b\\\x1b^pm\x1b\\\x1b_apc\x1b\\ok',
        golden: {
            conpty: { out: '\x1b(B\x1b)0\x1b7\x1b8\x1bD\x1bM\x1bPq#0\x1b\\\x1b^pm\x1b\\\x1b_apc\x1b\\ok', da1: 0, win32: 0 },
            ink: { candidates: [], chars: '', positionKnown: false, frameUnits: 0 },
            highlight: { ranges: [{ start: 0, end: 34 }], sgrFg: null },
            restore: { replay: '\x1b(B\x1b)0\x1b7\x1b8\x1bD\x1bMok' },
        },
    },
    {
        name: 'Malformed CSI followed by valid CSI SGR and newline',
        input: '\x1b[12\x1b[31mred\x1b[0m\x1b[12\nnext',
        golden: {
            conpty: { out: '\x1b[12\x1b[31mred\x1b[0m\x1b[12\nnext', da1: 0, win32: 0 },
            ink: { candidates: [], chars: '[12red[12next', positionKnown: true, frameUnits: 0 },
            highlight: { ranges: [{ start: 0, end: 9 }, { start: 12, end: 22 }], sgrFg: null },
            restore: { replay: '\x1b[31mred\x1b[0m\nnext' },
        },
    },
    {
        name: 'Mixed BMP widened emoji, astral emoji, and CJK inside sync unit',
        input: '\x1b[?2026h\x1b[?25l\x1b[2;1H\x1b[0;39;49ma\u26A1\u{1F311}\u4E2D\x1b[0;7;39;49m \x1b[0m\x1b[2;8H\x1b[?25l\x1b[?2026l',
        golden: {
            conpty: { out: '\x1b[?2026h\x1b[2;1H\x1b[0;39;49ma\u26A1\u{1F311}\u4E2D\x1b[0;39;49m \x1b[0m\x1b[2;8H\x1b[?2026l\x1b[?25h', da1: 0, win32: 0 },
            ink: {
                candidates: [{ unitSeq: 1, x: 7, y: 1, char: ' ', width: 1, fg: null, bg: null, style: 'reverse', restoreSgr: '0' }],
                chars: 'a\u26A1\u{1F311}\u4E2D ',
                positionKnown: true,
                frameUnits: 0,
            },
            highlight: { ranges: [{ start: 0, end: 30 }, { start: 35, end: 47 }, { start: 48, end: 72 }], sgrFg: null },
            restore: { replay: '\x1b[?25l\x1b[2;1H\x1b[0;39;49ma\u26A1\u{1F311}\u4E2D\x1b[0;7;39;49m \x1b[0m\x1b[2;8H\x1b[?25l' },
        },
    },
    {
        name: 'ESC ( B followed by DCS, PM, and APC keeps ink positionKnown while skipping payloads',
        input: '\x1b(Ba\x1bPq#0\x1b\\b\x1b^pm\x1b\\c\x1b_apc\x1b\\d',
        golden: {
            conpty: { out: '\x1b(Ba\x1bPq#0\x1b\\b\x1b^pm\x1b\\c\x1b_apc\x1b\\d', da1: 0, win32: 0 },
            ink: { candidates: [], chars: 'abcd', positionKnown: true, frameUnits: 0 },
            highlight: { ranges: [{ start: 0, end: 3 }, { start: 4, end: 11 }, { start: 12, end: 18 }, { start: 19, end: 26 }], sgrFg: null },
            restore: { replay: '\x1b(Babcd' },
        },
    },
];

// Tabular cross-scanner divergence matrix covering all 9 divergence families
// (also fed through the exhaustive split-index invariance harness below).
const DIVERGENCE_MATRIX = [
    {
        name: '1. BEL inside DCS terminates in conpty/ink but stays protected until ST in highlight/restore',
        input: '\x1bPfoo\x07bar\x1b\\OK',
        conpty: { readSeqAt0: { end: 6, kind: 'str' }, out: '\x1bPfoo\x07bar\x1b\\OK', hidesSeen: 0 },
        ink: { chars: 'bar', positionKnown: false, textAny: true, completeAll: false },
        highlight: { ranges: [{ start: 0, end: 11 }], sgrFg: null },
        restore: 'OK',
    },
    {
        name: '2. ESC # 8 consumes 3 bytes in conpty/highlight/restore vs 2 bytes (leaking 8 as text) in ink',
        input: '\x1b#8',
        conpty: { readSeqAt0: { end: 3, kind: 'esc' }, out: '\x1b#8', hidesSeen: 0 },
        ink: { chars: '', positionKnown: false, textAny: true, completeAll: false },
        highlight: { ranges: [{ start: 0, end: 3 }], sgrFg: null },
        restore: '',
    },
    {
        name: '3a. 8-bit C1 CSI (?25l) recognized by highlight/restore, ignored as control by conpty/ink',
        input: '\u009b?25l',
        conpty: { readSeqAt0: null, out: '\u009b?25l', hidesSeen: 0 },
        ink: { chars: '\u009b?25l', positionKnown: true, textAny: true, completeAll: true },
        highlight: { ranges: [{ start: 0, end: 5 }], sgrFg: null },
        restore: '\x1b[?25l',
    },
    {
        name: '3b. ESC X (SOS) treated as string in highlight/restore vs 2-byte ESC + losePosition in conpty/ink',
        input: '\x1bXsos\x1b\\B',
        conpty: { readSeqAt0: { end: 2, kind: 'esc' }, out: '\x1bXsos\x1b\\B', hidesSeen: 0 },
        ink: { chars: '', positionKnown: false, textAny: true, completeAll: false },
        highlight: { ranges: [{ start: 0, end: 7 }], sgrFg: null },
        restore: 'B',
    },
    {
        name: '3c. CAN (0x18) aborts CSI in highlight/restore vs malformed CSI + literal C in conpty/ink',
        input: '\x1b[12\x18C',
        conpty: { readSeqAt0: { reject: true }, out: '\x1b[12\x18C', hidesSeen: 0 },
        ink: { chars: '[12C', positionKnown: true, textAny: true, completeAll: true },
        highlight: { ranges: [{ start: 0, end: 5 }], sgrFg: null },
        restore: 'C',
    },
    {
        name: '4. Malformed CSI aborted by fresh ESC preserves second SGR in all 4 with different prefix handling',
        input: '\x1b[12\x1b[31mX',
        conpty: { readSeqAt0: { reject: true }, out: '\x1b[12\x1b[31mX', hidesSeen: 0 },
        ink: { chars: '[12X', positionKnown: true, textAny: true, completeAll: true },
        highlight: { ranges: [{ start: 0, end: 9 }], sgrFg: '31' },
        restore: '\x1b[31mX',
    },
    {
        name: '5. Unterminated OSC interrupted by ESC[31m',
        input: '\x1b]0;t\x1b[31mX\x07Y',
        conpty: { readSeqAt0: { end: 12, kind: 'str' }, out: '\x1b]0;t\x1b[31mX\x07Y', hidesSeen: 0 },
        ink: { chars: 'Y', positionKnown: true, textAny: true, completeAll: true },
        highlight: { ranges: [{ start: 0, end: 10 }, { start: 11, end: 12 }], sgrFg: '31' },
        restore: 'Y',
    },
    {
        name: '6. Newline inside malformed CSI splits recovery differently across the 4 scanners',
        input: '\x1b[12\nnext',
        conpty: { readSeqAt0: { reject: true }, out: '\x1b[12\nnext', hidesSeen: 0 },
        ink: { chars: '[12next', positionKnown: true, textAny: true, completeAll: true },
        highlight: { ranges: [{ start: 0, end: 6 }], sgrFg: null },
        restore: '\nnext',
    },
    {
        name: '7. Other ESC intermediate byte (ESC % G) consumes 3 bytes in highlight/restore vs 2 in conpty/ink',
        input: '\x1b%G',
        conpty: { readSeqAt0: { end: 2, kind: 'esc' }, out: '\x1b%G', hidesSeen: 0 },
        ink: { chars: '', positionKnown: false, textAny: true, completeAll: false },
        highlight: { ranges: [{ start: 0, end: 3 }], sgrFg: null },
        restore: '',
    },
    {
        name: '8. Consecutive ESC before CSI (ESC ESC [31m X)',
        input: '\x1b\x1b[31mX',
        conpty: { readSeqAt0: { end: 2, kind: 'esc' }, out: '\x1b\x1b[31mX', hidesSeen: 0 },
        ink: { chars: '', positionKnown: false, textAny: true, completeAll: false },
        highlight: { ranges: [{ start: 0, end: 6 }], sgrFg: '31' },
        restore: '\x1b[31mX',
    },
    {
        name: '9. CAN inside OSC aborts in highlight/restore while conpty/ink scan until BEL',
        input: '\x1b]0;t\x18X\x07Y',
        conpty: { readSeqAt0: { end: 8, kind: 'str' }, out: '\x1b]0;t\x18X\x07Y', hidesSeen: 0 },
        ink: { chars: 'Y', positionKnown: true, textAny: true, completeAll: true },
        highlight: { ranges: [{ start: 0, end: 6 }, { start: 7, end: 8 }], sgrFg: null },
        restore: 'XY',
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
    let textAny = false;
    let completeAll = true;
    const obs = inkCaretObserver.createInkCaretObserver({
        rows: 24,
        cols: 80,
        onCandidate: ({ chunkSeq, ...rest }) => candidates.push(rest),
        onUnit: ({ chunkSeq, ...rest }) => units.push(rest),
        onChunkWrites: (report) => {
            cells.push(...report.cells);
            eraseRows.push(...report.rows);
            if (report.hid) hidAny = true;
            if (report.text) textAny = true;
            if (!report.complete) completeAll = false;
        },
    });
    for (const chunk of chunks) obs.push(chunk);
    const state = obs.state();
    delete state.chunkSeq;
    return {
        candidates,
        units,
        cells,
        chars: cells.map((c) => c[2]).join(''),
        eraseRows,
        hidAny,
        textAny,
        completeAll,
        state,
    };
}

function runHighlightScanner(chunks, disableAlternate = true) {
    const streamState = highlightUtils.createHighlightStreamState();
    const protectedMask = [];
    let offset = 0;
    const mergedRanges = [];
    for (const chunk of chunks) {
        const { ranges } = highlightUtils.scanHighlightLine(chunk, streamState, disableAlternate);
        const mask = new Array(chunk.length).fill(0);
        for (const r of ranges) {
            for (let i = r.start; i < r.end; i++) mask[i] = 1;
            const absStart = offset + r.start;
            const absEnd = offset + r.end;
            const prev = mergedRanges[mergedRanges.length - 1];
            if (prev && prev.end === absStart) prev.end = absEnd;
            else mergedRanges.push({ start: absStart, end: absEnd });
        }
        protectedMask.push(...mask);
        offset += chunk.length;
    }
    return { streamState, protectedMask, ranges: mergedRanges };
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

test('all four VT scanners match golden outputs and stay invariant across every scalar split point', () => {
    for (const entry of VT_STREAM_CORPUS) {
        const { name, input, golden } = entry;
        const baseConPty = runConPty([input]);
        const baseInk = runInkObserver([input]);
        const baseHighlight = runHighlightScanner([input], true);
        const baseRestore = runRestoreCapture([input]);

        assert.deepEqual(
            { out: baseConPty.out, da1: baseConPty.da1, win32: baseConPty.win32 },
            golden.conpty,
            `${name}: conpty golden baseline`,
        );
        assert.deepEqual(
            {
                candidates: baseInk.candidates,
                chars: baseInk.chars,
                positionKnown: baseInk.state.positionKnown,
                frameUnits: baseInk.state.frameUnits,
            },
            golden.ink,
            `${name}: ink golden baseline`,
        );
        assert.deepEqual(
            { ranges: baseHighlight.ranges, sgrFg: baseHighlight.streamState.sgr.fg },
            golden.highlight,
            `${name}: highlight golden baseline`,
        );
        assert.equal(baseRestore.replay, golden.restore.replay, `${name}: restore golden baseline`);

        for (let k = 1; k < input.length; k++) {
            const prevCode = input.charCodeAt(k - 1);
            // Keep UTF-16 surrogate pairs together (transport TextDecoder emits scalars).
            if (prevCode >= 0xD800 && prevCode <= 0xDBFF) continue;
            const twoChunks = [input.slice(0, k), input.slice(k)];
            assert.deepEqual(runConPty(twoChunks), baseConPty, `${name}: conpty split@${k}`);
            assert.deepEqual(runInkObserver(twoChunks), baseInk, `${name}: ink split@${k}`);
            assert.deepEqual(runHighlightScanner(twoChunks, true), baseHighlight, `${name}: highlight split@${k}`);
            assert.deepEqual(runRestoreCapture(twoChunks), baseRestore, `${name}: restore split@${k}`);
        }

        const singleScalars = Array.from(input);
        assert.deepEqual(runConPty(singleScalars), baseConPty, `${name}: conpty 1-scalar`);
        assert.deepEqual(runInkObserver(singleScalars), baseInk, `${name}: ink 1-scalar`);
        assert.deepEqual(runHighlightScanner(singleScalars, true), baseHighlight, `${name}: highlight 1-scalar`);
        assert.deepEqual(runRestoreCapture(singleScalars), baseRestore, `${name}: restore 1-scalar`);
    }
});

test('conpty-caret is invariant across arbitrary raw UTF-8 byte splits inside multi-byte emoji', () => {
    const sample = VT_STREAM_CORPUS[6].input;
    const bytes = new TextEncoder().encode(sample);
    const expected = runConPty([bytes]);
    assert.equal(expected.out, VT_STREAM_CORPUS[6].golden.conpty.out);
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

test('applyHighlightToLine never injects ANSI inside split OSC 8 protected spans', () => {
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

// ── 3. Verified cross-scanner divergence matrix (golden + split invariance) ─

test('cross-scanner divergence matrix pins all nine edge-case families and split invariance', () => {
    for (const row of DIVERGENCE_MATRIX) {
        const { name, input } = row;
        if (row.conpty.readSeqAt0 !== null) {
            assert.deepEqual(conptyCaret.readSequence(input, 0), row.conpty.readSeqAt0, `${name}: conpty readSequence`);
        }

        const baseConPty = runConPty([input]);
        assert.equal(baseConPty.out, row.conpty.out, `${name}: conpty output`);
        assert.equal(baseConPty.state.hidesSeen, row.conpty.hidesSeen, `${name}: conpty hidesSeen`);

        const baseInk = runInkObserver([input]);
        assert.deepEqual(
            {
                chars: baseInk.chars,
                positionKnown: baseInk.state.positionKnown,
                textAny: baseInk.textAny,
                completeAll: baseInk.completeAll,
            },
            row.ink,
            `${name}: ink`,
        );

        const baseHighlight = runHighlightScanner([input], false);
        assert.deepEqual(
            { ranges: baseHighlight.ranges, sgrFg: baseHighlight.streamState.sgr.fg },
            row.highlight,
            `${name}: highlight`,
        );

        const baseRestore = runRestoreCapture([input]);
        assert.equal(baseRestore.replay, row.restore, `${name}: restore`);

        for (let k = 1; k < input.length; k++) {
            const chunks = [input.slice(0, k), input.slice(k)];
            assert.deepEqual(runConPty(chunks), baseConPty, `${name}: conpty split@${k}`);
            assert.deepEqual(runInkObserver(chunks), baseInk, `${name}: ink split@${k}`);
            assert.deepEqual(runHighlightScanner(chunks, false), baseHighlight, `${name}: highlight split@${k}`);
            assert.deepEqual(runRestoreCapture(chunks), baseRestore, `${name}: restore split@${k}`);
        }
    }
});
