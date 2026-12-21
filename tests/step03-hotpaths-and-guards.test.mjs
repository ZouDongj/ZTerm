// Regression & verification tests for Phase 0 Step 0.3:
// frontend hot-path optimizations (highlight trackOnly + zero-match fast path,
// smooth cursor normal-buffer skip & reusable scratch vertex buffers,
// zero-allocation split-pane backend-id lookup, main.js MutationObserver xterm
// subtree skip, resize maximize-state throttle, saveConfig fingerprint skip)
// and ConPTY Windows-only platform pre-guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const readRenderer = (name) => fs.readFileSync(new URL(`../src/renderer/${name}`, import.meta.url), 'utf8');

// ── 1. Highlight trackOnly & multiline zero-match fast path ──────────────────

test('scanHighlightLine trackOnly advances SGR and alternate-screen state identically without building ranges/changes', () => {
    const utils = require('../src/renderer/highlight-utils.js');
    const chunks = [
        'plain ascii line without escapes 12345',
        '\x1b[1;38;2;255;0;0mred bold',
        '\x1b[?1049halt screen chunk\x1b[4',
        'mstill underline\x1b[?1049l\x1b[0mreset',
    ];
    const fullState = utils.createHighlightStreamState();
    const trackState = utils.createHighlightStreamState();
    for (const chunk of chunks) {
        utils.scanHighlightLine(chunk, fullState, true, false);
        const res = utils.scanHighlightLine(chunk, trackState, true, true);
        assert.deepEqual(res.ranges, [], 'trackOnly returns empty ranges');
        assert.deepEqual(res.changes, [], 'trackOnly returns empty changes');
        assert.deepEqual(trackState, fullState, `stream state matches after chunk ${JSON.stringify(chunk)}`);
    }
});

test('scanHighlightLine trackOnly stays identical across split OSC, DCS, C1, CAN/SUB, RIS, and sgrKnown=false', () => {
    const utils = require('../src/renderer/highlight-utils.js');
    const chunks = [
        '\x1b[32mgreen',
        '\x1b]0;window title part 1',
        ' part 2\x07after bel osc',
        '\x1b]8;;https://example.test',
        '\x1b\\after st osc',
        '\x1bP1$r0;1',
        'm\x1b\\after dcs',
        '\x9b1;31mc1 csi\x9d0;c1 osc\x9c\x90c1 dcs\x9cplain',
        '\x1b[38;2;10;20\x18cancelled csi by CAN\x1b]0;aborted\x1aosc by SUB',
        '\x1b[4:3munknown sgr param',
        'still unknown',
        '\x1b[0mrecovered sgr\x1b[?1049h\x1b[35min alt',
        '\x1bcreset by RIS',
    ];
    const fullState = utils.createHighlightStreamState();
    const trackState = utils.createHighlightStreamState();
    for (const chunk of chunks) {
        utils.scanHighlightLine(chunk, fullState, true, false);
        const res = utils.scanHighlightLine(chunk, trackState, true, true);
        assert.deepEqual(res.ranges, [], 'trackOnly returns empty ranges');
        assert.deepEqual(res.changes, [], 'trackOnly returns empty changes');
        assert.deepEqual(trackState, fullState, `trackOnly matches full scan after ${JSON.stringify(chunk)}`);
    }
    assert.equal(trackState.mode, 'ground');
    assert.equal(trackState.sgrKnown, true);
    assert.equal(trackState.alternate, false);
});

test('applyHighlight returns unchanged multiline chunk on 0 matches and highlights matching lines accurately', () => {
    const utilsSrc = readRenderer('highlight-utils.js');
    const hlSrc = readRenderer('highlight.js');
    const ctx = vm.createContext({
        console,
        document: { getElementById: () => null, querySelectorAll: () => [] },
        window: {},
        ipcRenderer: { invoke: () => Promise.resolve(null), on() {}, send() {} },
        _settingsConfig: {},
    });
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.runInContext(utilsSrc, ctx, { filename: 'highlight-utils.js' });
    vm.runInContext(hlSrc, ctx, { filename: 'highlight.js' });

    // Enable one active rule
    vm.runInContext(`
        _highlightSettings.highlightEnabled = true;
        _highlightSettings.highlightAlternateDisable = true;
        _highlightRules = [{
            id: 'r1',
            text: 'ERROR',
            enabled: true,
            isRegExp: false,
            isCaseSensitive: true,
            foreground: true,
            foregroundColor: '#ff0000',
            background: false,
            backgroundColor: '',
            bold: true,
            italic: false,
            underline: false,
        }];
    `, ctx);

    const noMatch = 'line 1 ok\nline 2 ok\nline 3 ok';
    assert.strictEqual(ctx.applyHighlight(noMatch, 'tab1'), noMatch, '0-match multiline returns exact original string');

    // SGR continuity across the 0-match multiline fast path: a green color
    // opened in a 0-match multiline chunk must still be restored after the
    // match in the very next chunk.
    const noMatchWithSgr = '\x1b[32mline 1 green\nline 2 green';
    assert.strictEqual(ctx.applyHighlight(noMatchWithSgr, 'tab_sgr'), noMatchWithSgr, '0-match multiline with SGR keeps fast path');
    const nextMatch = ctx.applyHighlight('prefix ERROR suffix', 'tab_sgr');
    assert.ok(nextMatch.includes('\x1b[38;2;255;0;0m\x1b[1mERROR'), 'subsequent chunk highlights match');
    assert.ok(nextMatch.includes('\x1b[22m\x1b[32m suffix'), 'SGR state carried through 0-match fast path restores green after highlight');

    const withMatch = 'line 1 ok\nline 2 ERROR here\nline 3 ok';
    const out = ctx.applyHighlight(withMatch, 'tab1');
    assert.notEqual(out, withMatch);
    assert.ok(out.includes('\x1b[38;2;255;0;0m\x1b[1mERROR'), 'matching line is decorated');
    assert.ok(out.startsWith('line 1 ok\n') && out.endsWith('\nline 3 ok'), 'non-matching lines remain untouched');
});

test('_getHighlightBeginSeq caches by rule attributes without key collisions', () => {
    const utils = require('../src/renderer/highlight-utils.js');
    const r1 = { foreground: true, foregroundColor: '#112233', background: false, bold: true, italic: false, underline: false };
    const r2 = { foreground: true, foregroundColor: '#112233', background: false, bold: false, italic: true, underline: false };
    const s1a = utils._getHighlightBeginSeq(r1);
    const s1b = utils._getHighlightBeginSeq({ ...r1 });
    const s2 = utils._getHighlightBeginSeq(r2);
    assert.equal(s1a, '\x1b[38;2;17;34;51m\x1b[1m');
    assert.equal(s1b, s1a);
    assert.equal(s2, '\x1b[38;2;17;34;51m\x1b[3m');
    assert.notEqual(s1a, s2);
});

// ── 2. Smooth cursor normal-buffer skip & reusable scratch vertex buffers ──

function createSmoothCursorFixture(bufferType = 'normal', cursorStyle = 'bar') {
    const { SmoothCursorMotion } = require('../src/renderer/smooth-cursor-overlay.js');
    const { createXtermWebglSmoothCursor } = require('../src/renderer/xterm-smooth-cursor.js');

    let now = 100;
    let clockCalls = 0;
    let loadCellCalls = 0;
    const seenRectVertexObjects = [];
    const seenGlyphVertexObjects = [];

    const canvas = { width: 100, height: 100 };
    const gl = { canvas, SCISSOR_TEST: 0x0c11, enable() {}, disable() {}, scissor() {} };
    const origRectVertices = { attributes: new Float32Array(32), count: 0 };
    const origGlyphVertices = { attributes: new Float32Array(11), attributesBuffers: [new Float32Array(11), new Float32Array(11)], count: 0 };

    const rectangle = {
        _gl: gl,
        _cursorFloat: new Float32Array([1, 1, 1, 1]),
        _verticesCursor: origRectVertices,
        _colorToFloat32Array: () => new Float32Array([0, 0, 0, 1]),
        _addRectangleFloat(attrs, offset, x, y, w, h) {
            attrs[offset] = x;
            attrs[offset + 1] = y;
            attrs[offset + 2] = w;
            attrs[offset + 3] = h;
        },
        renderCursor() {
            seenRectVertexObjects.push(this._verticesCursor);
        },
    };
    const glyph = {
        _gl: gl,
        _vertices: origGlyphVertices,
        _activeBuffer: 0,
        _updateCell(attrs) { attrs[0] = 42; },
        render() {
            seenGlyphVertexObjects.push(this._vertices);
        },
    };

    const rowData = Array.from({ length: 10 }, (_, c) => ({ chars: String.fromCharCode(65 + c), width: 1, code: 65 + c }));
    const makeLine = () => ({
        loadCell(col, workCell) {
            loadCellCalls += 1;
            const d = rowData[col] || { chars: '', width: 1, code: 0 };
            workCell._chars = d.chars;
            workCell._width = d.width;
            workCell._code = d.code;
        },
    });
    const workCell = {
        bg: 0,
        fg: 0,
        extended: { ext: 0 },
        getChars() { return this._chars || ''; },
        getWidth() { return this._width ?? 1; },
        getCode() { return this._code ?? 0; },
    };

    const coreService = { isCursorInitialized: true, isCursorHidden: false };
    const lines = { get: () => makeLine() };
    const activeBuffer = {
        type: bufferType,
        cursorX: 0,
        cursorY: 0,
        viewportY: 0,
        baseY: 0,
        getLine: () => ({ getCell: () => ({ getWidth: () => 1 }) }),
    };
    const renderer = {
        _gl: gl,
        _canvas: canvas,
        _coreService: coreService,
        _coreBrowserService: { isFocused: true },
        _devicePixelRatio: 1,
        _workCell: workCell,
        _themeService: {
            colors: {
                cursor: { rgba: 0xffffffff },
                cursorAccent: { rgba: 0x000000ff },
                background: { rgba: 0x101010ff },
                foreground: { rgba: 0xeeeeeeff },
            },
        },
        _rectangleRenderer: { value: rectangle },
        _glyphRenderer: { value: glyph },
        dimensions: { device: { cell: { width: 10, height: 20 }, canvas } },
        renderRows() {},
        _requestRedrawViewport() {},
    };
    const screen = {
        contains: (v) => v === canvas,
        querySelectorAll: () => [canvas],
    };
    const element = {
        addEventListener() {},
        removeEventListener() {},
        querySelector: (sel) => (sel === '.xterm-screen' ? screen : null),
        querySelectorAll: () => [],
    };
    const styleListeners = new Set();
    const optionsService = {
        options: { cursorStyle },
        onSpecificOptionChange(name, cb) {
            if (name !== 'cursorStyle') return { dispose() {} };
            styleListeners.add(cb);
            return { dispose() { styleListeners.delete(cb); } };
        },
    };
    const terminal = {
        cols: 10,
        rows: 5,
        options: { cursorStyle, cursorWidth: 2 },
        optionsService,
        buffer: { active: activeBuffer },
        element,
        _core: {
            optionsService,
            coreService,
            _renderService: { _renderer: { value: renderer } },
            buffer: { lines, ydisp: 0, ybase: 0 },
        },
        onResize: () => ({ dispose() {} }),
        onScroll: () => ({ dispose() {} }),
        onRender: () => ({ dispose() {} }),
    };

    const adapter = createXtermWebglSmoothCursor({
        terminal,
        addon: { _renderer: renderer },
        MotionClass: SmoothCursorMotion,
        reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
        now: () => { clockCalls += 1; return now; },
        duration: 80,
        enabled: true,
    });

    return {
        adapter,
        terminal,
        renderer,
        rectangle,
        glyph,
        coreService,
        workCell,
        activeBuffer,
        seenRectVertexObjects,
        seenGlyphVertexObjects,
        setCursorStyle(next) {
            terminal.options.cursorStyle = next;
            optionsService.options.cursorStyle = next;
            for (const cb of styleListeners) cb(next);
        },
        setNow: (t) => { now = t; },
        getClockCalls: () => clockCalls,
        resetClockCalls: () => { clockCalls = 0; },
        getLoadCellCalls: () => loadCellCalls,
        resetLoadCellCalls: () => { loadCellCalls = 0; },
    };
}

test('xterm-smooth-cursor skips protocolRowText row scans on normal buffer and reuses scratch Float32Arrays across frames', () => {
    const f = createSmoothCursorFixture('normal', 'bar');

    // Frame 1: initial snap on normal buffer with bar cursor -> zero loadCell scans
    f.renderer.renderRows(0, 4);
    assert.equal(f.getLoadCellCalls(), 0, 'normal buffer renderRows must not scan full row via protocolRowText');

    // Frame 2 & 3: move cursor and animate -> still zero loadCell scans on normal buffer
    f.activeBuffer.cursorX = 4;
    f.setNow(120);
    f.renderer.renderRows(0, 4);
    f.activeBuffer.cursorX = 7;
    f.setNow(140);
    f.renderer.renderRows(0, 4);
    assert.equal(f.getLoadCellCalls(), 0, 'normal buffer retargets must not scan row text');

    // Verify scratch rectangle vertex buffer is reused (same object & Float32Array across frames)
    assert.equal(f.seenRectVertexObjects.length, 3);
    assert.strictEqual(f.seenRectVertexObjects[0], f.seenRectVertexObjects[1]);
    assert.strictEqual(f.seenRectVertexObjects[1], f.seenRectVertexObjects[2]);

    // Switch to block cursor and render two settled frames -> glyph scratch buffer reused too
    f.setCursorStyle('block');
    f.activeBuffer.cursorX = 2;
    f.setNow(300);
    f.renderer.renderRows(0, 4);
    f.setNow(450);
    f.renderer.renderRows(0, 4);
    const snapA = f.adapter.snapshot();
    f.activeBuffer.cursorX = 5;
    f.setNow(500);
    f.renderer.renderRows(0, 4);
    f.setNow(700);
    f.renderer.renderRows(0, 4);
    const snapB = f.adapter.snapshot();

    assert.ok(f.seenGlyphVertexObjects.length >= 2, 'block cursor drew glyph passes');
    assert.strictEqual(f.seenGlyphVertexObjects[0], f.seenGlyphVertexObjects[1], 'glyph scratch buffer reused');
    assert.ok(Array.isArray(snapA.lastRectangle.attributes), 'lastRectangle.attributes is a plain array');
    assert.notDeepEqual(snapA.lastRectangle.attributes, snapB.lastRectangle.attributes, 'snapshots are independent copies');

    f.adapter.dispose();
});

test('xterm-smooth-cursor still captures row fingerprint on alternate buffer', () => {
    const f = createSmoothCursorFixture('alternate', 'bar');
    f.renderer.renderRows(0, 4);
    assert.equal(f.getLoadCellCalls(), f.terminal.cols, 'alternate buffer captures full row fingerprint for rich echo detection');
    f.adapter.dispose();
});

test('xterm-smooth-cursor gates softwareCaretPort unit/chunkWrites on normal buffer and reuses drawRestoreCell scratch buffers', () => {
    const f = createSmoothCursorFixture('normal', 'bar');
    const port = f.adapter.softwareCaretPort;
    assert.ok(port && typeof port.unit === 'function' && typeof port.chunkWrites === 'function');

    // On normal buffer, unit() and chunkWrites() must hit their Step 0.3 early
    // returns BEFORE calling clock() or iterating wrote/cells to allocate echo
    // Set/Map entries (verifying the early return directly, not just loadCell).
    let wroteElemReads = 0;
    let cellElemReads = 0;
    const trackedWrote = [];
    Object.defineProperty(trackedWrote, 0, { enumerable: true, get() { wroteElemReads += 1; return [0, 0]; } });
    Object.defineProperty(trackedWrote, 1, { enumerable: true, get() { wroteElemReads += 1; return [0, 1]; } });
    const trackedCells = [];
    Object.defineProperty(trackedCells, 0, { enumerable: true, get() { cellElemReads += 1; return [0, 0, 'A', 1]; } });

    f.resetLoadCellCalls();
    f.resetClockCalls();
    port.unit({ chunkSeq: 1, hadCandidate: false, wrote: trackedWrote });
    port.chunkWrites({ seq: 1, cells: trackedCells, scroll: false, buffer: false });
    assert.equal(f.getClockCalls(), 0, 'normal buffer softwareCaretPort.unit/chunkWrites exit before clock()');
    assert.equal(wroteElemReads, 0, 'normal buffer noteUnitWrites does not iterate wrote entries');
    assert.equal(cellElemReads, 0, 'normal buffer noteChunkWrites does not iterate cells entries');
    assert.equal(f.getLoadCellCalls(), 0, 'normal buffer softwareCaretPort.unit/chunkWrites perform zero row scans');

    // Positive control: on alternate buffer, unit() and small col-0 chunkWrites()
    // read clock(), iterate entries, and snapshot prior row text via loadCell.
    f.activeBuffer.type = 'alternate';
    port.unit({ chunkSeq: 2, hadCandidate: false, wrote: trackedWrote });
    port.chunkWrites({ seq: 2, cells: trackedCells, scroll: false, buffer: false });
    assert.ok(f.getClockCalls() >= 2, 'alternate buffer unit/chunkWrites record clock timestamps');
    assert.ok(wroteElemReads > 0 && cellElemReads > 0, 'alternate buffer unit/chunkWrites iterate entries');
    assert.equal(f.getLoadCellCalls(), f.terminal.cols, 'alternate buffer col-0 chunkWrites still snapshots prior row text');

    // Activate software-caret ownership (2 matching reverse-video candidates while
    // protocol cursor is hidden) and render 2 frames to exercise drawRestoreCell
    // scratch vertex buffer reuse.
    const INVERSE_ATTR_FLAG = 0x04000000;
    f.coreService.isCursorHidden = true;
    f.workCell.fg = INVERSE_ATTR_FLAG;
    f.workCell.bg = 0;
    f.seenRectVertexObjects.length = 0;
    f.seenGlyphVertexObjects.length = 0;

    port.candidate({ x: 2, y: 0, width: 1, char: 'C', style: 'reverse', chunkSeq: 3 });
    port.parsed(3);
    port.candidate({ x: 3, y: 0, width: 1, char: 'D', style: 'reverse', chunkSeq: 4 });
    port.parsed(4);
    assert.equal(f.adapter.snapshot().caretOwnership.active, true, 'software caret activated after 2 matching candidates');

    f.setNow(200);
    f.renderer.renderRows(0, 4);
    f.setNow(240);
    f.renderer.renderRows(0, 4);
    assert.equal(f.adapter.snapshot().caretOwnership.customDrawSource, 'software', 'rendered through software-caret + drawRestoreCell path');

    // Each active software-caret frame draws drawRestoreCell (rect + glyph) + drawCursor (rect).
    assert.ok(f.seenRectVertexObjects.length >= 4, 'drawRestoreCell + drawCursor rendered across both frames');
    assert.ok(f.seenGlyphVertexObjects.length >= 2, 'drawRestoreCell rendered covering glyph across both frames');
    for (let i = 1; i < f.seenRectVertexObjects.length; i++) {
        assert.strictEqual(f.seenRectVertexObjects[i], f.seenRectVertexObjects[0], 'drawRestoreCell reuses scratch rect buffer');
    }
    for (let i = 1; i < f.seenGlyphVertexObjects.length; i++) {
        assert.strictEqual(f.seenGlyphVertexObjects[i], f.seenGlyphVertexObjects[0], 'drawRestoreCell reuses scratch glyph buffer');
    }
    f.adapter.dispose();
});

// ── 3. Zero-allocation split-pane backend-id lookup in ipc.js ──────────────

test('ipc.js _findPaneByBackendId traverses nested split trees without calling getAllPanes and still supports stubbed splitRoot', () => {
    const ipcSrc = readRenderer('ipc.js');
    const start = ipcSrc.indexOf('function _findPaneInNode(');
    const end = ipcSrc.indexOf('// Drop the caret filter', start);
    assert.ok(start >= 0 && end > start, '_findPaneInNode / _findPaneByBackendId found in ipc.js');

    let getAllPanesCalls = 0;
    const ctx = vm.createContext({
        getAllPanes(tab) {
            getAllPanesCalls += 1;
            return tab._stubPanes || [];
        },
    });
    vm.runInContext(ipcSrc.slice(start, end), ctx);

    const p1 = { id: 'p1', tabId: 'local_1' };
    const p2 = { id: 'p2', tabId: 'ssh_2' };
    const p3 = { id: 'p3', tabId: 'local_3' };
    const realTab = {
        id: 't1',
        splitRoot: {
            orientation: 'horizontal',
            children: [
                p1,
                { orientation: 'vertical', children: [p2, p3] },
            ],
        },
    };

    assert.strictEqual(ctx._findPaneByBackendId(realTab, 'ssh_2'), p2);
    assert.strictEqual(ctx._findPaneByBackendId(realTab, 'local_3'), p3);
    assert.strictEqual(ctx._findPaneByBackendId(realTab, 'missing'), null);
    assert.equal(getAllPanesCalls, 0, 'real split tree lookup never allocates via getAllPanes');

    // Compatibility fallback for stubbed test fixtures (splitRoot: true or {})
    const stubTab = { id: 't2', splitRoot: true, _stubPanes: [p2] };
    assert.strictEqual(ctx._findPaneByBackendId(stubTab, 'ssh_2'), p2);
    assert.equal(getAllPanesCalls, 1, 'stubbed splitRoot falls back to getAllPanes');
});

// ── 4. main.js: MutationObserver xterm skip, resize throttle, saveConfig skip ──

function makeClassEl(tag, classes = []) {
    const classSet = new Set(classes);
    const attrs = new Map();
    let qsaCalls = 0;
    const el = {
        tagName: String(tag).toUpperCase(),
        nodeType: 1,
        children: [],
        parentElement: null,
        classList: {
            add: (c) => classSet.add(c),
            remove: (c) => classSet.delete(c),
            toggle: (c, f) => (f === undefined ? !classSet.has(c) : !!f) ? (classSet.add(c), true) : (classSet.delete(c), false),
            contains: (c) => classSet.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        hasAttribute: (k) => attrs.has(k),
        matches: (sel) => sel.split(',').map(s => s.trim().toUpperCase()).includes(el.tagName),
        appendChild(c) { c.parentElement = el; el.children.push(c); return c; },
        addEventListener() {},
        removeEventListener() {},
        querySelectorAll(sel) {
            qsaCalls += 1;
            const names = sel.split(',').map(s => s.trim().toUpperCase());
            const out = [];
            const walk = (n) => {
                for (const c of n.children) {
                    if (names.includes(c.tagName)) out.push(c);
                    walk(c);
                }
            };
            walk(el);
            return out;
        },
        querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
        getQsaCalls: () => qsaCalls,
    };
    return el;
}

test('main.js MutationObserver skips xterm render subtrees while still guarding xterm-helper-textarea and normal inputs', () => {
    const mainSrc = readRenderer('main.js');
    const observers = [];
    const root = makeClassEl('html');
    const body = makeClassEl('body');
    root.appendChild(body);
    const ctx = vm.createContext({
        console,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        requestAnimationFrame: (fn) => { if (typeof fn === 'function') fn(); return 0; },
        MutationObserver: class {
            constructor(cb) { this._cb = cb; observers.push(this); }
            observe() {}
            disconnect() {}
        },
        document: {
            documentElement: root,
            body,
            querySelector: (s) => body.querySelector(s),
            querySelectorAll: (s) => body.querySelectorAll(s),
            getElementById: () => null,
            fonts: { load: () => Promise.resolve() },
            addEventListener() {},
        },
        window: { addEventListener() {}, electronAPI: null },
        ipcRenderer: { on() {}, send() {}, invoke: () => Promise.resolve(null) },
        _settingsConfig: {},
        TabManager: { init() {}, tabs: [] },
        loadSettings: () => {},
        loadQuickCommands: () => {},
        loadHighlightRules: () => {},
        applyAccentColor: () => {},
        applyTerminalScheme: () => {},
        applyUiFont: () => {},
        applyNoAnimationsClass: () => {},
        showToast: () => {},
        CONFIG_FILE: null,
        BUNDLED_NF_MONO_FAMILY: undefined,
    });
    ctx.globalThis = ctx;
    vm.runInContext(mainSrc, ctx, { filename: 'main.js' });

    // Construct the REAL vendored xterm.js:687-689 DOM hierarchy:
    // div.xterm > [div.xterm-viewport, div.xterm-screen > [div.xterm-helpers > textarea.xterm-helper-textarea, div.xterm-rows, canvas]]
    const xterm = makeClassEl('div', ['terminal', 'xterm']);
    const viewport = makeClassEl('div', ['xterm-viewport']);
    const screen = makeClassEl('div', ['xterm-screen']);
    const helpers = makeClassEl('div', ['xterm-helpers']);
    const helperTa = makeClassEl('textarea', ['xterm-helper-textarea']);
    const rows = makeClassEl('div', ['xterm-rows']);
    const canvas = makeClassEl('canvas');
    helpers.appendChild(helperTa);
    screen.appendChild(helpers);
    screen.appendChild(rows);
    screen.appendChild(canvas);
    body.appendChild(xterm);
    xterm.appendChild(viewport);
    xterm.appendChild(screen);

    // 1. Terminal.open() appends [viewport, screen] to .xterm -> must guard helperTa inside .xterm-screen > .xterm-helpers
    observers[0]._cb([
        { target: xterm, addedNodes: [viewport, screen] },
    ]);
    assert.equal(helperTa.getAttribute('autocomplete'), 'off', 'xterm-helper-textarea inside .xterm-screen > .xterm-helpers gets autocomplete="off"');

    // 2. High-frequency runtime churn inside .xterm-rows, .xterm-viewport, and <canvas> must skip querySelectorAll
    const rowDiv = makeClassEl('div');
    rows.appendChild(rowDiv);
    const scrollArea = makeClassEl('div', ['xterm-scroll-area']);
    viewport.appendChild(scrollArea);
    const addedCanvas = makeClassEl('canvas');
    screen.appendChild(addedCanvas);
    const normalInput = makeClassEl('input');
    body.appendChild(normalInput);

    observers[0]._cb([
        { target: rows, addedNodes: [rowDiv] },
        { target: viewport, addedNodes: [scrollArea] },
        { target: screen, addedNodes: [addedCanvas] },
        { target: body, addedNodes: [normalInput] },
    ]);

    assert.equal(rowDiv.getQsaCalls(), 0, 'xterm-rows mutation skips querySelectorAll scan');
    assert.equal(scrollArea.getQsaCalls(), 0, 'xterm-viewport mutation skips querySelectorAll scan');
    assert.equal(addedCanvas.getQsaCalls(), 0, 'canvas mutation skips querySelectorAll scan');
    assert.equal(normalInput.getAttribute('autocomplete'), 'off', 'regular dynamic input still gets guarded');
});

test('main.js _syncMaximizeStateFromWindow throttles rapid resize bursts with leading + trailing edge', async () => {
    const mainSrc = readRenderer('main.js');
    const seqDecl = mainSrc.match(/let _maxSyncSeq = 0;/)[0];
    const applySrc = mainSrc.match(/function _applyMaximizeState\(maximized\) \{[\s\S]*?\n\}/)[0];
    const syncSrc = mainSrc.match(/function _syncMaximizeStateFromWindow\(\) \{[\s\S]*?\n\}/)[0];
    const { iconSvg } = require('../src/renderer/icons.js');

    let now = 1000;
    let nextTimerId = 1;
    const timers = new Map();
    let maximized = false;
    let queryCount = 0;
    const btn = makeClassEl('button');
    const winEl = makeClassEl('div', ['window']);

    const ctx = vm.createContext({
        Icons: { iconSvg },
        Date: { now: () => now },
        setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, due: now + ms });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        document: {
            getElementById: (id) => (id === 'win-maximize' ? btn : null),
            querySelector: (sel) => (sel === '.window' ? winEl : null),
        },
        window: {
            __TAURI__: {
                window: {
                    getCurrentWindow: () => ({
                        isMaximized: () => {
                            queryCount += 1;
                            return Promise.resolve(maximized);
                        },
                    }),
                },
            },
        },
    });
    vm.runInContext(`${seqDecl}\n${applySrc}\n${syncSrc}`, ctx);

    // 20 rapid resize events across 60ms -> only 1 leading IPC query immediately
    for (let i = 0; i < 20; i++) {
        if (i === 19) maximized = true;
        ctx._syncMaximizeStateFromWindow();
        now += 3;
    }
    await new Promise(r => setImmediate(r));
    assert.equal(queryCount, 1, 'burst collapses to 1 leading query during throttle window');
    assert.equal(winEl.classList.contains('is-maximized'), false);

    // Advance past 100ms throttle window -> trailing timer fires and catches final maximized=true state
    now = 1120;
    for (const [id, entry] of [...timers.entries()]) {
        if (entry.due <= now) {
            timers.delete(id);
            entry.fn();
        }
    }
    await new Promise(r => setImmediate(r));
    assert.equal(queryCount, 2, 'trailing query fires once after throttle window');
    assert.equal(winEl.classList.contains('is-maximized'), true, 'settled maximize state applied');
});

test('main.js window-state-changed cancels pending _syncMaximizeStateFromWindow._timer and retires stale probes', async () => {
    const mainSrc = readRenderer('main.js');
    const seqDecl = mainSrc.match(/let _maxSyncSeq = 0;/)[0];
    const applySrc = mainSrc.match(/function _applyMaximizeState\(maximized\) \{[\s\S]*?\n\}/)[0];
    const listenerSrc = mainSrc.match(/ipcRenderer\.on\('window-state-changed',[\s\S]*?\n\}\);/)[0];
    const syncSrc = mainSrc.match(/function _syncMaximizeStateFromWindow\(\) \{[\s\S]*?\n\}/)[0];
    const { iconSvg } = require('../src/renderer/icons.js');

    let now = 2000;
    let nextTimerId = 1;
    const timers = new Map();
    const listeners = new Map();
    const pendingProbes = [];
    const btn = makeClassEl('button');
    const winEl = makeClassEl('div', ['window']);

    const ctx = vm.createContext({
        Icons: { iconSvg },
        Date: { now: () => now },
        setTimeout: (fn, ms) => {
            const id = nextTimerId++;
            timers.set(id, { fn, due: now + ms });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        ipcRenderer: {
            on: (ch, cb) => listeners.set(ch, cb),
        },
        document: {
            getElementById: (id) => (id === 'win-maximize' ? btn : null),
            querySelector: (sel) => (sel === '.window' ? winEl : null),
        },
        window: {
            __TAURI__: {
                window: {
                    getCurrentWindow: () => ({
                        isMaximized: () => new Promise(resolve => pendingProbes.push(resolve)),
                    }),
                },
            },
        },
    });
    vm.runInContext(`${seqDecl}\n${applySrc}\n${listenerSrc}\n${syncSrc}`, ctx);

    // Leading call launches probe #1; second call within 100ms arms trailing _timer.
    ctx._syncMaximizeStateFromWindow();
    now += 20;
    ctx._syncMaximizeStateFromWindow();
    assert.equal(pendingProbes.length, 1);
    assert.equal(timers.size, 1, 'trailing throttle timer armed');
    assert.ok(ctx._syncMaximizeStateFromWindow._timer, '_timer reference stored');

    // Authoritative window-state-changed event arrives before trailing timer or probe #1 settles.
    listeners.get('window-state-changed')({}, { maximized: true });
    assert.equal(timers.size, 0, 'window-state-changed cancels pending trailing timer');
    assert.equal(ctx._syncMaximizeStateFromWindow._timer, null, '_timer reference cleared');
    assert.equal(winEl.classList.contains('is-maximized'), true, 'authoritative maximized=true applied immediately');

    // Late resolution of probe #1 with stale false must not clobber authoritative true.
    pendingProbes[0](false);
    await new Promise(r => setImmediate(r));
    assert.equal(winEl.classList.contains('is-maximized'), true, 'stale in-flight probe ignored');
    assert.equal(pendingProbes.length, 1, 'no trailing probe fired after cancellation');
});

test('main.js saveConfig skips unchanged snapshots, retries after failures, and honors force', async () => {
    const mainSrc = readRenderer('main.js');
    const saveSrc = mainSrc.match(/function saveConfig\(\) \{[\s\S]*?\n\}/)[0];

    const calls = [];
    let shouldFail = false;
    const tabs = [{ id: 't1', name: 'Shell', type: 'local', command: 'powershell.exe', args: [] }];
    const ctx = vm.createContext({
        console: { error() {} },
        TabManager: { _restored: true, tabs },
        _settingsConfig: {},
        serializeSplitNode: () => ({}),
        ipcRenderer: {
            invoke: (cmd, payload) => {
                calls.push({ cmd, payload });
                if (shouldFail) return Promise.reject(new Error('disk full'));
                return Promise.resolve();
            },
        },
    });
    vm.runInContext(saveSrc, ctx);

    // 1. First call persists; identical 2nd call skips IPC
    await ctx.saveConfig();
    await ctx.saveConfig();
    assert.equal(calls.length, 1, 'unchanged snapshot skips redundant disk write');

    // 2. Force flag persists unconditionally (quit / window-close path)
    await ctx.saveConfig({ force: true });
    assert.equal(calls.length, 2, 'force: true bypasses skip');

    // 3. State change triggers a new save; if that save fails, retrying with the same changed state persists again
    tabs[0].name = 'Renamed';
    shouldFail = true;
    await assert.rejects(ctx.saveConfig(), /disk full/);
    assert.equal(calls.length, 3);
    shouldFail = false;
    await ctx.saveConfig();
    assert.equal(calls.length, 4, 'failed save does not suppress retry');
    await ctx.saveConfig();
    assert.equal(calls.length, 4, 'retry success updates fingerprint so subsequent idle tick skips');
});

test('main.js saveConfig serializes single-flight writes (A -> B in-flight -> C -> A) without out-of-order overwrite, and _doApplyUpdate forces persistence', async () => {
    const mainSrc = readRenderer('main.js');
    const shortcutsSrc = readRenderer('shortcuts.js');
    const saveSrc = mainSrc.match(/function saveConfig\(\) \{[\s\S]*?\n\}/)[0];
    const applySrc = shortcutsSrc.match(/async function _doApplyUpdate\(\) \{[\s\S]*?\n\}/)[0];

    const dispatched = [];
    let failNextSave = false;
    const tabs = [{ id: 't1', name: 'A', type: 'local', command: 'powershell.exe', args: [] }];
    const ctx = vm.createContext({
        console: { error() {} },
        TabManager: { _restored: true, tabs },
        _settingsConfig: {},
        serializeSplitNode: () => ({}),
        document: { getElementById: () => null },
        _setUpdateDesc() {},
        showToast() {},
        ipcRenderer: {
            invoke: (cmd, payload) => {
                if (cmd === 'save-last-tabs') {
                    let resolve, reject;
                    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
                    const entry = { cmd, names: payload.map(t => t.name), resolve, reject, promise: p };
                    dispatched.push(entry);
                    if (failNextSave) {
                        failNextSave = false;
                        reject(new Error('disk readonly'));
                    }
                    return p;
                }
                dispatched.push({ cmd });
                return Promise.resolve();
            },
        },
    });
    vm.runInContext(`${saveSrc}\n${applySrc}`, ctx);

    // Save A and settle it.
    const pA1 = ctx.saveConfig();
    assert.equal(dispatched.length, 1);
    dispatched[0].resolve();
    await pA1;

    // Transition to B (in-flight): duplicate identical B coalesces onto the in-flight promise.
    tabs[0].name = 'B';
    const pB1 = ctx.saveConfig();
    const pB2 = ctx.saveConfig();
    assert.strictEqual(pB1, pB2, 'identical concurrent in-flight save coalesces to same promise');
    assert.equal(dispatched.length, 2);

    // Transition B -> C -> A while B is STILL in-flight: single-flight queue must NOT
    // dispatch a second overlapping IPC before B settles (preventing B from finishing
    // after A and leaving stale B on disk).
    tabs[0].name = 'C';
    const pC = ctx.saveConfig();
    tabs[0].name = 'A';
    const pA2 = ctx.saveConfig();
    assert.strictEqual(pC, pA2, 'intermediate queued updates coalesce into one latest-snapshot follow-up pass');
    assert.equal(dispatched.length, 2, 'strict single-flight: no second IPC dispatched while B is still in-flight');

    // Resolve B -> follow-up pass immediately dispatches the latest snapshot A (skipping obsolete C).
    dispatched[1].resolve();
    await new Promise(r => setImmediate(r));
    assert.equal(dispatched.length, 3, 'follow-up pass dispatched after B settled');
    assert.deepEqual(dispatched[2].names, ['A'], 'follow-up pass writes latest state A strictly after B');

    dispatched[2].resolve();
    await Promise.all([pB1, pA2]);

    // Periodic save at A now skips because disk is guaranteed at A.
    await ctx.saveConfig();
    assert.equal(dispatched.length, 3, 'settled A matches cache and skips redundant write');

    // Now _doApplyUpdate runs when snapshot A is already saved, and disk fails -> must still invoke save-last-tabs (force) and abort apply-update.
    failNextSave = true;
    await ctx._doApplyUpdate();
    assert.equal(dispatched.length, 4, '_doApplyUpdate forces save-last-tabs even when snapshot matches lastSavedJson');
    assert.equal(dispatched.some(d => d.cmd === 'apply-update'), false, 'failed forced save aborts apply-update');

    // Verify B (in-flight) -> force: true queues a forced follow-up whether B resolves or rejects.
    tabs[0].name = 'B2';
    const pB3 = ctx.saveConfig();
    assert.equal(dispatched.length, 5);
    const pForceAfterOk = ctx.saveConfig({ force: true });
    assert.equal(dispatched.length, 5, 'force waits behind active in-flight write');
    dispatched[4].resolve();
    await new Promise(r => setImmediate(r));
    assert.equal(dispatched.length, 6, 'forced follow-up dispatches even when snapshot matches settled B2');
    dispatched[5].resolve();
    await Promise.all([pB3, pForceAfterOk]);

    tabs[0].name = 'B3';
    const pB4 = ctx.saveConfig();
    const pForceAfterFail = ctx.saveConfig({ force: true });
    dispatched[6].reject(new Error('transient io err'));
    await assert.rejects(pB4, /transient io err/);
    await new Promise(r => setImmediate(r));
    assert.equal(dispatched.length, 8, 'forced follow-up still dispatches after prior write rejected');
    dispatched[7].resolve();
    await pForceAfterFail;
});

test('main.js saveConfig invalidates cache on config-corrupted and _applyDataDirChange/loadDataDirInfo, handles config-write-error, and recovers from sync throws', async () => {
    const mainSrc = readRenderer('main.js');
    const ipcSrc = readRenderer('ipc.js');
    const shortcutsSrc = readRenderer('shortcuts.js');
    const saveSrc = mainSrc.match(/function saveConfig\(\) \{[\s\S]*?\n\}/)[0];
    const resetSrc = mainSrc.match(/function resetSaveConfigCache\(\) \{[\s\S]*?\n\}/)[0];
    const corruptSrc = ipcSrc.match(/ipcRenderer\.on\('config-corrupted',[\s\S]*?\n\}\);/)[0];
    const writeErrSrc = ipcSrc.match(/ipcRenderer\.on\('config-write-error',[\s\S]*?\n\}\);/)[0];
    const loadDirSrc = shortcutsSrc.match(/async function loadDataDirInfo\(\) \{[\s\S]*?\n\}/)[0];
    const applyDirSrc = shortcutsSrc.match(/async function _applyDataDirChange\([\s\S]*?\n\}/)[0];

    const dispatched = [];
    const listeners = new Map();
    const toasts = [];
    const errors = [];
    const confirmCallbacks = [];
    let currentDir = 'C:\\data-dir-1';
    let conflictOnFirstSetDir = false;
    let syncThrowNext = false;
    const tabs = [{ id: 't1', name: 'Shell', type: 'local', command: 'powershell.exe', args: [] }];
    const ctx = vm.createContext({
        CONFIG_FILE: 'C:\\data-dir-1\\config.json',
        path: { join: (...parts) => parts.join('\\') },
        console: { error: (...args) => errors.push(args) },
        TabManager: { _restored: true, tabs },
        _settingsConfig: {},
        serializeSplitNode: () => ({}),
        document: { getElementById: () => null },
        showToast: (msg, isErr) => toasts.push({ msg, isErr }),
        showConfirm: (msg, onOk) => confirmCallbacks.push({ msg, onOk }),
        ipcRenderer: {
            on: (ch, cb) => listeners.set(ch, cb),
            invoke: (cmd, payload) => {
                if (cmd === 'save-last-tabs') {
                    if (syncThrowNext) {
                        syncThrowNext = false;
                        throw new Error('sync ipc boom');
                    }
                    let resolve, reject;
                    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
                    dispatched.push({ cmd, payload, resolve, reject });
                    return p;
                }
                if (cmd === 'set-data-dir') {
                    if (conflictOnFirstSetDir && !payload.force) {
                        conflictOnFirstSetDir = false;
                        return Promise.resolve({ code: 'target-config-exists' });
                    }
                    currentDir = payload.dir || 'C:\\default-dir';
                    return Promise.resolve({ ok: true });
                }
                if (cmd === 'get-data-dir-info') {
                    return Promise.resolve({ current: currentDir, defaultDir: 'C:\\default-dir', isCustom: !!currentDir });
                }
                return Promise.resolve();
            },
        },
    });
    vm.runInContext(`${saveSrc}\n${resetSrc}\n${corruptSrc}\n${writeErrSrc}\n${loadDirSrc}\n${applyDirSrc}`, ctx);

    // 1. config-corrupted arriving while a pre-corruption save is in-flight prevents that write from populating cache.
    const p1 = ctx.saveConfig();
    assert.equal(dispatched.length, 1);
    listeners.get('config-corrupted')();
    dispatched[0].resolve();
    await p1;
    const p2 = ctx.saveConfig();
    assert.equal(dispatched.length, 2, 'after config-corrupted, next saveConfig must rewrite tabs to fresh config');
    dispatched[1].resolve();
    await p2;

    // 2. _applyDataDirChange invalidates cache & awaits loadDataDirInfo() to update CONFIG_FILE before next save.
    tabs[0].name = 'Shell2';
    const p3 = ctx.saveConfig();
    assert.equal(dispatched.length, 3);
    // Switch data dir while p3 (old dir) is still in-flight.
    await ctx._applyDataDirChange('C:\\data-dir-2', 'switched', 'failed: ');
    assert.equal(ctx.CONFIG_FILE, 'C:\\data-dir-2\\config.json', 'loadDataDirInfo updated CONFIG_FILE');
    dispatched[2].resolve();
    await p3;
    const p4 = ctx.saveConfig();
    assert.equal(dispatched.length, 4, 'after data-dir switch, next saveConfig writes to new directory even if pre-switch write settled');
    dispatched[3].resolve();
    await p4;

    // 2b. target-config-exists confirmation retry branch also invalidates cache & updates CONFIG_FILE.
    conflictOnFirstSetDir = true;
    await ctx._applyDataDirChange('C:\\data-dir-3', 'overwritten', 'failed: ');
    assert.equal(confirmCallbacks.length, 1, 'target-config-exists prompted user confirmation');
    await confirmCallbacks[0].onOk();
    assert.equal(ctx.CONFIG_FILE, 'C:\\data-dir-3\\config.json', 'confirmed overwrite updated CONFIG_FILE');
    const p4b = ctx.saveConfig();
    assert.equal(dispatched.length, 5, 'after confirmed data-dir overwrite, next saveConfig persists');
    dispatched[4].resolve();
    await p4b;

    // 3. config-write-error surfaces detached Rust config write failures via error toast + console.error (and handles null payload).
    const errCountBefore = errors.length;
    listeners.get('config-write-error')({}, { operation: 'save-shortcuts', error: 'disk full' });
    listeners.get('config-write-error')({}, null);
    assert.equal(errors.length, errCountBefore + 2);
    assert.ok(toasts.some(t => t.isErr === true && t.msg.includes('disk full')), 'config-write-error shows error toast');

    // 4. Synchronous throw inside ipcRenderer.invoke (both initial call and inside pumpNext) does not leak _inflight.
    tabs[0].name = 'Shell3';
    syncThrowNext = true;
    await assert.rejects(ctx.saveConfig(), /sync ipc boom/);
    assert.equal(ctx.saveConfig._inflight, null, 'sync invoke throw leaves no leaked _inflight handle');
    const p5 = ctx.saveConfig();
    assert.equal(dispatched.length, 6, 'subsequent saveConfig proceeds normally after sync throw');
    tabs[0].name = 'Shell4';
    const p6 = ctx.saveConfig();
    syncThrowNext = true;
    dispatched[5].resolve();
    await p5;
    await assert.rejects(p6, /sync ipc boom/, 'sync invoke throw inside pumpNext rejects queued caller cleanly');
    assert.equal(ctx.saveConfig._inflight, null, 'pumpNext sync throw leaves _inflight clean');
});

// ── 5. ConPTY Windows platform pre-guard ────────────────────────────────────

test('conpty-caret caretRepairAllowed gates repair to Windows local PTYs only', () => {
    const mod = require('../src/renderer/conpty-caret.js');
    assert.equal(mod.caretRepairAllowed('local', 'win32'), true);
    assert.equal(mod.caretRepairAllowed('local', 'Windows'), true);
    assert.equal(mod.caretRepairAllowed('local', 'darwin'), false);
    assert.equal(mod.caretRepairAllowed('local', 'linux'), false);
    assert.equal(mod.caretRepairAllowed('local', 'MacIntel'), false);
    assert.equal(mod.caretRepairAllowed('ssh', 'win32'), false);
    assert.equal(mod.caretRepairAllowed('ssh', 'darwin'), false);

    // Verify browser/WebView runtime detection (no Node process global)
    const src = readRenderer('conpty-caret.js');
    for (const [label, nav, expected] of [
        ['macOS WKWebView', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' }, false],
        ['Darwin platform string (must not false-match /win/)', { platform: 'Darwin', userAgent: '' }, false],
        ['Darwin userAgentData', { userAgentData: { platform: 'Darwin' }, platform: '' }, false],
        ['Linux WebKitGTK', { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, false],
        ['Windows WebView2', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, true],
    ]) {
        const ctx = vm.createContext({ navigator: nav });
        ctx.globalThis = ctx;
        vm.runInContext(src, ctx);
        assert.equal(ctx.__conPtyCaretInternals.caretRepairAllowed('local'), expected, `${label}: local caretRepairAllowed`);
        assert.equal(ctx.__conPtyCaretInternals.caretRepairAllowed('ssh'), false, `${label}: ssh always false`);
    }
});
