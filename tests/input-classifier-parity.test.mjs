// Differential safety net locking parity and intentional divergences between
// post-parse-caret.js (`classifyInputData`) and xterm-smooth-cursor.js
// (`segmentInputEvent` / `isPrintableChar` driven strictly through the public
// `createXtermWebglSmoothCursor(...).noteInput(data)` API). Zero regex slicing.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const unicodeWidth = require('../src/renderer/unicode-width.js');
const { classifyInputData } = require('../src/renderer/post-parse-caret.js');
const { SmoothCursorMotion } = require('../src/renderer/smooth-cursor-overlay.js');
const { createXtermWebglSmoothCursor } = require('../src/renderer/xterm-smooth-cursor.js');
const { createInkCaretObserver } = require('../src/renderer/ink-caret-observer.js');
require('../src/vendor/xterm.js');
const BundledTerminal = globalThis.TabbyXterm.Terminal;

const restoreContentSource = readFileSync(new URL('../src/renderer/restore-content.js', import.meta.url), 'utf8');
const ipcSource = readFileSync(new URL('../src/renderer/ipc.js', import.meta.url), 'utf8');

function createEchoFixture(t) {
  let time = 0;
  const rawCell = {
    bg: 0,
    fg: 0,
    extended: { ext: 0 },
    getCode() { return 65; },
    getChars() { return 'A'; },
    getWidth() { return 1; },
  };
  const canvas = { width: 100, height: 60 };
  const gl = { canvas, SCISSOR_TEST: 0x0C11, enable() {}, disable() {}, scissor() {} };
  const rectangle = {
    _gl: gl,
    _verticesCursor: { attributes: new Float32Array(160), count: 0 },
    _cursorFloat: new Float32Array([1, 1, 1, 1]),
    _addRectangleFloat(attributes, offset, x, y, width, height, color) {
      attributes.set([x / canvas.width, y / canvas.height, width / canvas.width, height / canvas.height, ...color], offset);
    },
    renderCursor() {},
  };
  const glyph = {
    _gl: gl,
    _activeBuffer: 0,
    _vertices: { attributes: new Float32Array(330), attributesBuffers: [new Float32Array(330), new Float32Array(330)], count: 330 },
    _updateCell(attributes, x, y, code) {
      attributes.set([code, 2, 0.1, 0.2, 0, 0.2, 0.3, 0.1, 0.2], 0);
    },
    render() { this._activeBuffer = (this._activeBuffer + 1) % 2; },
  };
  const coreService = { isCursorInitialized: true, isCursorHidden: false };
  const renderer = {
    _gl: gl,
    _canvas: canvas,
    _rectangleRenderer: { value: rectangle },
    _glyphRenderer: { value: glyph },
    _coreService: coreService,
    _coreBrowserService: { isFocused: true },
    _themeService: { colors: { cursor: { rgba: 0xffffffff }, cursorAccent: { rgba: 0x1e1e1eff } } },
    _workCell: rawCell,
    _devicePixelRatio: 1,
    dimensions: { device: { cell: { width: 10, height: 20 }, canvas: { width: 100, height: 60 } } },
    renderRows() {},
    _requestRedrawViewport() {},
  };
  const active = {
    type: 'normal',
    baseY: 0,
    cursorY: 0,
    cursorX: 1,
    viewportY: 0,
    getLine() { return { getCell() { return { getWidth() { return 1; } }; } }; },
  };
  const screen = { contains(v) { return v === canvas; }, querySelectorAll() { return [canvas]; } };
  const element = {
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) { return sel === '.xterm-screen' ? screen : null; },
    querySelectorAll() { return []; },
  };
  const optionsService = {
    options: { cursorStyle: 'block' },
    onSpecificOptionChange() { return { dispose() {} }; },
  };
  const terminal = {
    cols: 10,
    rows: 3,
    options: { cursorWidth: 1, cursorStyle: 'block' },
    optionsService,
    buffer: { active },
    element,
    _core: {
      optionsService,
      _renderService: { _renderer: { value: renderer } },
      buffer: { ydisp: 0, lines: { get() { return { loadCell() {} }; } } },
    },
    onScroll() { return { dispose() {} }; },
    onResize() { return { dispose() {} }; },
  };
  const adapter = createXtermWebglSmoothCursor({
    terminal,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
    now: () => time,
    cursorStyle: 'block',
  });
  t.after(() => adapter.dispose());
  return {
    adapter,
    active,
    renderer,
    setTime(v) { time = v; },
    render() { renderer.renderRows(0, 2); },
  };
}

function createSoftwareCreditFixture(t) {
  let time = 0;
  const cellState = { bg: 0x03000000 | 0xdcdfe4, fg: 0x03000000 | 0x282c34, ext: 0, code: 100, chars: 'd', width: 1 };
  const cell = {
    get bg() { return cellState.bg; },
    get fg() { return cellState.fg; },
    get extended() { return { get ext() { return cellState.ext; } }; },
    getCode() { return cellState.code; },
    getChars() { return cellState.chars; },
    getWidth() { return cellState.width; },
  };
  const canvas = { width: 100, height: 60 };
  const gl = { canvas, SCISSOR_TEST: 0x0C11, enable() {}, disable() {}, scissor() {} };
  const rectangle = {
    _gl: gl,
    _verticesCursor: { attributes: new Float32Array(32), count: 0 },
    _cursorFloat: new Float32Array([1, 1, 1, 1]),
    _colorToFloat32Array(c) { return new Float32Array([(c.rgba >>> 24 & 255) / 255, (c.rgba >>> 16 & 255) / 255, (c.rgba >>> 8 & 255) / 255, (c.rgba & 255) / 255]); },
    _addRectangleFloat(attributes, offset, x, y, width, height, color) {
      attributes.set([x, y, width, height, ...color], offset);
    },
    renderCursor() {},
  };
  const glyph = {
    _gl: gl,
    _activeBuffer: 0,
    _vertices: { attributes: new Float32Array(11), attributesBuffers: [new Float32Array(11), new Float32Array(11)], count: 11 },
    _updateCell(attributes, x, y, code) { attributes[0] = code; },
    render() { this._activeBuffer = (this._activeBuffer + 1) % 2; },
  };
  const coreService = { isCursorInitialized: true, isCursorHidden: true };
  const coreBrowserService = { isFocused: true };
  const renderer = {
    _gl: gl,
    _canvas: canvas,
    _rectangleRenderer: { value: rectangle },
    _glyphRenderer: { value: glyph },
    _coreService: coreService,
    _coreBrowserService: coreBrowserService,
    _themeService: { colors: { cursor: { rgba: 0xffffffff }, cursorAccent: { rgba: 0x1e1e1eff }, background: { rgba: 0x1a1b26ff }, foreground: { rgba: 0xc0caf5ff } } },
    _workCell: cell,
    _devicePixelRatio: 1,
    dimensions: { device: { cell: { width: 10, height: 20 }, canvas: { width: 100, height: 60 } } },
    renderRows() {},
    _requestRedrawViewport() {},
  };
  const active = {
    baseY: 0, cursorY: 0, cursorX: 1, viewportY: 0, type: 'alternate',
    getLine() { return { getCell() { return { getWidth() { return cellState.width; } }; } }; },
  };
  const terminal = {
    cols: 10, rows: 3,
    options: { cursorWidth: 1, cursorStyle: 'block' },
    buffer: { active },
    element: { addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } },
    _core: {
      _renderService: { _renderer: { value: renderer } },
      buffer: { ydisp: 0, lines: { get: () => ({ loadCell() {} }) } },
      coreService, coreBrowserService,
    },
    onScroll() { return { dispose() {} }; },
    onResize() { return { dispose() {} }; },
  };
  const adapter = createXtermWebglSmoothCursor({
    terminal,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
    cursorStyle: 'block',
    now: () => time,
  });
  t.after(() => adapter.dispose());
  const cand = (over) => ({ x: 4, y: 1, char: 'd', width: 1, style: 'truecolor', fg: '40;44;52', bg: '220;223;228', unitSeq: 1, chunkSeq: 1, ...over });
  const render = () => renderer.renderRows(0, terminal.rows - 1);
  const p = adapter.softwareCaretPort;
  p.candidate(cand({ chunkSeq: 1, x: 4 })); p.parsed(1);
  p.candidate(cand({ chunkSeq: 2, x: 5 })); p.parsed(2);
  render(); // active at x=5
  return {
    adapter,
    cand,
    port: p,
    render,
    setTime(v) { time = v; },
  };
}

// Observe smooth cursor's input classification strictly through public noteInput +
// echoSlides counters:
// - trailingPrintable: fresh noteInput(data) sets lastPrintableInputAt at t=0
// - voidedPriorEcho: after priming 'z' credit at t=0, noteInput(data) at t=50
//   clears echoInputCredits before a cold software-caret move at t=300
function probeSmoothEcho(t, data) {
  const f = createEchoFixture(t);
  f.render();
  f.adapter.noteInput(data);
  f.active.cursorX = 3;
  f.render();
  const trailingPrintable = f.adapter.snapshot().counters.echoSlides === 1;

  const g = createSoftwareCreditFixture(t);
  g.setTime(0);
  g.adapter.noteInput('z');
  g.setTime(50);
  g.adapter.noteInput(data);
  g.setTime(300); // past ECHO_PLAIN_WINDOW_MS (200ms) -> cold zone relies solely on credits
  g.port.candidate(g.cand({ chunkSeq: 3, x: 6 }));
  g.port.parsed(3);
  g.render();
  const voidedPriorEcho = g.adapter.snapshot().counters.echoSlides === 0;

  return { trailingPrintable, voidedPriorEcho };
}

// Real bundled-xterm + ipc.js merged-run fixture (no source slicing) to observe
// exact codepoints queued by noteInput() across mixed/pasted/poisoned inputs.
async function createMergedQueueFixture(t) {
  let time = 100;
  const source = new BundledTerminal({ cols: 80, rows: 24, scrollback: 50, allowProposedApi: true });
  unicodeWidth.installOn(source);
  const canvas = { width: 800, height: 480 };
  const gl = { canvas, SCISSOR_TEST: 0x0C11, enable() {}, disable() {}, scissor() {} };
  const coreService = {
    get isCursorHidden() { return source._core.coreService.isCursorHidden; },
    set isCursorHidden(v) { source._core.coreService.isCursorHidden = v; },
    isCursorInitialized: true,
  };
  const renderer = {
    _gl: gl,
    _canvas: canvas,
    _devicePixelRatio: 1,
    _coreService: coreService,
    _coreBrowserService: { isFocused: true },
    _workCell: source._core._inputHandler._workCell,
    _rectangleRenderer: {
      value: {
        _gl: gl,
        _verticesCursor: { attributes: new Float32Array(160), count: 0 },
        _cursorFloat: new Float32Array([1, 1, 1, 1]),
        _addRectangleFloat() {},
        renderCursor() {},
      },
    },
    _glyphRenderer: {
      value: {
        _gl: gl,
        _activeBuffer: 0,
        _vertices: { attributes: new Float32Array(330), attributesBuffers: [new Float32Array(330), new Float32Array(330)], count: 330 },
        _updateCell() {},
        render() { this._activeBuffer = (this._activeBuffer + 1) % 2; },
      },
    },
    _themeService: { colors: { cursor: { rgba: 0xffffffff }, cursorAccent: { rgba: 0x1e1e1eff } } },
    dimensions: { device: { cell: { width: 10, height: 20 }, canvas: { width: 800, height: 480 } } },
    renderRows() {},
    _requestRedrawViewport() {},
  };
  const terminal = {
    cols: 80,
    rows: 24,
    options: { cursorWidth: 1, cursorStyle: 'block' },
    buffer: source.buffer,
    element: null,
    onScroll: cb => source.onScroll(cb),
    onResize: cb => source.onResize(cb),
    _core: {
      get buffer() { return source._core.buffer; },
      coreService,
      _renderService: { _renderer: { value: renderer } },
      optionsService: { onSpecificOptionChange: () => ({ dispose() {} }) },
    },
  };
  const adapter = createXtermWebglSmoothCursor({
    terminal,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
    now: () => time,
    cursorStyle: 'block',
  });
  const owner = { id: 'parity', tabId: 'offline', type: 'ssh', term: source, _smoothCursor: { _adapter: adapter } };
  const context = { ipcRenderer: { on() {} }, TabManager: { tabs: [owner] }, window: {}, createInkCaretObserver };
  vm.createContext(context);
  vm.runInContext(restoreContentSource, context);
  vm.runInContext(ipcSource, context);
  t.after(() => { adapter.dispose(); source.dispose(); });

  async function write(raw) {
    const ink = context._inkFeed(owner, owner, null, raw);
    await new Promise(resolve => source.write(raw, () => { context._outputParsed(owner, ink)(); resolve(); }));
    renderer.renderRows(0, 23);
  }

  await write('\x1b[?1049h\x1b[2J\x1b[1;1Habcdef\x1b[1;5H\x1b[?25h');
  return {
    adapter,
    setTime(v) { time = v; },
    async runMerged(runText, parkCol = 5 + runText.length) {
      time = 420; // outside 200ms time window so ONLY exact ordered inputQueue classifies merged runs
      const before = adapter.snapshot().counters.echoSlides;
      await write(`\x1b[?25l\x1b[1;5H${runText}ef\x1b[1;${parkCol}H\x1b[?25h`);
      return adapter.snapshot().counters.echoSlides - before;
    },
  };
}

function withUnicodeWidth(t, provider) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, '__unicodeWidth');
  const prev = globalThis.__unicodeWidth;
  globalThis.__unicodeWidth = provider;
  t.after(() => {
    if (had) globalThis.__unicodeWidth = prev;
    else delete globalThis.__unicodeWidth;
  });
}

test('exhaustive 0x00..0xFF and Unicode codepoint parity across post-parse and smooth-cursor', t => {
  withUnicodeWidth(t, unicodeWidth);

  const postParseOnlyControlKinds = new Map([
    [0x01, 'nav'],
    [0x02, 'nav'],
    [0x05, 'nav'],
    [0x06, 'nav'],
    [0x08, 'backspace'],
    [0x7f, 'backspace'],
  ]);

  for (let cp = 0x00; cp <= 0xff; cp += 1) {
    const ch = String.fromCodePoint(cp);
    const intents = classifyInputData(ch);
    const smooth = probeSmoothEcho(t, ch);
    const isAsciiOrLatinPrintable = (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff);

    if (isAsciiOrLatinPrintable) {
      assert.equal(intents.length, 1, `cp=0x${cp.toString(16)} post-parse printable count`);
      assert.equal(intents[0].kind, 'printable', `cp=0x${cp.toString(16)} post-parse kind`);
      assert.equal(intents[0].char, ch);
      assert.equal(smooth.trailingPrintable, true, `cp=0x${cp.toString(16)} smooth printable`);
      assert.equal(smooth.voidedPriorEcho, false);
    } else {
      const expectedKind = postParseOnlyControlKinds.get(cp) || 'barrier';
      assert.equal(intents.length, 1, `cp=0x${cp.toString(16)} post-parse control count`);
      assert.equal(intents[0].kind, expectedKind, `cp=0x${cp.toString(16)} post-parse control kind`);
      assert.equal(smooth.trailingPrintable, false, `cp=0x${cp.toString(16)} smooth barrier`);
      assert.equal(smooth.voidedPriorEcho, true, `cp=0x${cp.toString(16)} smooth voids prior echo`);
    }
  }

  for (const [sample, expectedWidth] of [
    ['中', 2],
    ['\u2705', 2], // widened BMP symbol per zterm6 unicode-width.js
    ['\u{1F600}', 2], // astral emoji
    ['\u303F', 1], // CJK variation indicator width 1
  ]) {
    const intents = classifyInputData(sample);
    assert.deepEqual(intents, [{ kind: 'printable', char: sample, width: expectedWidth }]);
    const smooth = probeSmoothEcho(t, sample);
    assert.equal(smooth.trailingPrintable, true, `codepoint ${sample} is printable in smooth cursor`);
  }
});

test('intentional divergence: combining marks are barriers in post-parse but printable in smooth-cursor', t => {
  withUnicodeWidth(t, unicodeWidth);

  for (const sample of ['\u0301', 'e\u0301']) {
    const intents = classifyInputData(sample);
    const hasBarrier = intents.some(i => i.kind === 'barrier');
    assert.equal(hasBarrier, true, `post-parse rejects combining sequence ${JSON.stringify(sample)} with a barrier`);

    const smooth = probeSmoothEcho(t, sample);
    assert.equal(smooth.trailingPrintable, true,
      `smooth-cursor treats non-control ${JSON.stringify(sample)} as printable at isPrintableChar level`);
  }
});

test('single-key escapes and control nav: mapped semantically by post-parse, barrier-voided by smooth-cursor', t => {
  const cases = [
    ['\x1b[A', [{ kind: 'nav', dir: 'up' }]],
    ['\x1bOA', [{ kind: 'nav', dir: 'up' }]],
    ['\x1b[B', [{ kind: 'nav', dir: 'down' }]],
    ['\x1bOB', [{ kind: 'nav', dir: 'down' }]],
    ['\x1b[C', [{ kind: 'nav', dir: 'right' }]],
    ['\x1bOC', [{ kind: 'nav', dir: 'right' }]],
    ['\x1b[D', [{ kind: 'nav', dir: 'left' }]],
    ['\x1bOD', [{ kind: 'nav', dir: 'left' }]],
    ['\x1b[H', [{ kind: 'nav', dir: 'home' }]],
    ['\x1bOH', [{ kind: 'nav', dir: 'home' }]],
    ['\x1b[1~', [{ kind: 'nav', dir: 'home' }]],
    ['\x1b[7~', [{ kind: 'nav', dir: 'home' }]],
    ['\x1b[F', [{ kind: 'nav', dir: 'end' }]],
    ['\x1bOF', [{ kind: 'nav', dir: 'end' }]],
    ['\x1b[4~', [{ kind: 'nav', dir: 'end' }]],
    ['\x1b[8~', [{ kind: 'nav', dir: 'end' }]],
    ['\x1b[3~', [{ kind: 'delete' }]],
    ['\x01', [{ kind: 'nav', dir: 'home' }]],
    ['\x02', [{ kind: 'nav', dir: 'left' }]],
    ['\x05', [{ kind: 'nav', dir: 'end' }]],
    ['\x06', [{ kind: 'nav', dir: 'right' }]],
    ['\x08', [{ kind: 'backspace' }]],
    ['\x7f', [{ kind: 'backspace' }]],
    ['\r', [{ kind: 'barrier' }]],
    ['\n', [{ kind: 'barrier' }]],
    ['\t', [{ kind: 'barrier' }]],
    ['\x1b', [{ kind: 'barrier' }]],
    ['\x1b[1;5C', [{ kind: 'barrier' }]],
  ];

  for (const [seq, expectedIntents] of cases) {
    assert.deepEqual(classifyInputData(seq), expectedIntents, `post-parse ${JSON.stringify(seq)}`);
    const smooth = probeSmoothEcho(t, seq);
    assert.equal(smooth.trailingPrintable, false, `smooth ${JSON.stringify(seq)} has no trailing echo`);
    assert.equal(smooth.voidedPriorEcho, true, `smooth ${JSON.stringify(seq)} clears prior echo`);
  }
});

test('mid-string ESC poisons both classifiers; DEL poisons ONLY smooth-cursor (intentional)', t => {
  // Both stop before ESC parameter bytes become printable characters.
  assert.deepEqual(classifyInputData('a\x1b[D'), [
    { kind: 'printable', char: 'a', width: 1 },
    { kind: 'barrier' },
  ]);
  const escSmooth = probeSmoothEcho(t, 'a\x1b[D');
  assert.equal(escSmooth.trailingPrintable, false);
  assert.equal(escSmooth.voidedPriorEcho, true);

  // Mid-string DEL: post-parse emits backspace then trailing printable 'b',
  // whereas smooth-cursor treats DEL identically to ESC and poisons trailing 'b'.
  assert.deepEqual(classifyInputData('a\x7fb'), [
    { kind: 'printable', char: 'a', width: 1 },
    { kind: 'backspace' },
    { kind: 'printable', char: 'b', width: 1 },
  ]);
  const delSmooth = probeSmoothEcho(t, 'a\x7fb');
  assert.equal(delSmooth.trailingPrintable, false);
  assert.equal(delSmooth.voidedPriorEcho, true);
});

test('bracketed paste parity and intentional boundary divergences', async t => {
  // 1. Valid standalone printable paste: parity
  assert.deepEqual(classifyInputData('\x1b[200~fa\x1b[201~'), [
    { kind: 'printable', char: 'f', width: 1 },
    { kind: 'printable', char: 'a', width: 1 },
  ]);
  const validPasteSmooth = probeSmoothEcho(t, '\x1b[200~fa\x1b[201~');
  assert.equal(validPasteSmooth.trailingPrintable, true);

  // 2. Unterminated pastes (standalone or prefixed): fail closed as barrier in both
  for (const [broken, expectedPostParse] of [
    ['\x1b[200~fa', [{ kind: 'barrier' }]],
    ['x\x1b[200~fa', [{ kind: 'printable', char: 'x', width: 1 }, { kind: 'barrier' }]],
  ]) {
    assert.deepEqual(classifyInputData(broken), expectedPostParse);
    const brokenSmooth = probeSmoothEcho(t, broken);
    assert.equal(brokenSmooth.trailingPrintable, false);
    assert.equal(brokenSmooth.voidedPriorEcho, true);
  }

  // 3. Mixed plain+paste and consecutive pastes: post-parse rejects (poisoned by
  // mid-string ESC or suffix past PASTE_END), whereas smooth-cursor flattens wrappers.
  assert.deepEqual(classifyInputData('x\x1b[200~fa\x1b[201~y'), [
    { kind: 'printable', char: 'x', width: 1 },
    { kind: 'barrier' },
  ]);
  assert.deepEqual(classifyInputData('\x1b[200~f\x1b[201~\x1b[200~a\x1b[201~'), [
    { kind: 'barrier' },
  ]);

  const mq1 = await createMergedQueueFixture(t);
  mq1.adapter.noteInput('x\x1b[200~fa\x1b[201~y');
  assert.equal(await mq1.runMerged('xfay'), 1, 'smooth-cursor queues mixed plain+paste in source order');

  const mq2 = await createMergedQueueFixture(t);
  mq2.adapter.noteInput('\x1b[200~f\x1b[201~\x1b[200~a\x1b[201~');
  assert.equal(await mq2.runMerged('fa'), 1, 'smooth-cursor joins adjacent complete pastes');

  // 4. Internal newline inside paste: single barrier in post-parse; splits segments
  // in smooth-cursor (voids pre-newline 'f', still banks post-newline 'a').
  assert.deepEqual(classifyInputData('\x1b[200~f\na\x1b[201~'), [{ kind: 'barrier' }]);
  const mqNewline = await createMergedQueueFixture(t);
  mqNewline.adapter.noteInput('\x1b[200~f\na\x1b[201~');
  assert.equal(await mqNewline.runMerged('fa', 7), 0, 'pre-newline f was cleared at newline barrier');
  const mqNewlineTail = await createMergedQueueFixture(t);
  mqNewlineTail.adapter.noteInput('\x1b[200~f\na\x1b[201~');
  assert.equal(await mqNewlineTail.runMerged('a', 6), 1, 'post-newline a still queues in smooth-cursor');

  // 5. Empty paste: barrier in post-parse; empty segment list in smooth-cursor
  // (neither banks echo nor clears prior echo).
  assert.deepEqual(classifyInputData('\x1b[200~\x1b[201~'), [{ kind: 'barrier' }]);
  const emptySmooth = probeSmoothEcho(t, '\x1b[200~\x1b[201~');
  assert.equal(emptySmooth.trailingPrintable, false);
  assert.equal(emptySmooth.voidedPriorEcho, false);

  // 6. Oversized paste/chunk: fast-fails to barrier in post-parse (>32 paste chars or >256 UTF-16),
  // while smooth-cursor still banks trailing printable echo.
  assert.deepEqual(classifyInputData('\x1b[200~' + 'a'.repeat(33) + '\x1b[201~'), [{ kind: 'barrier' }]);
  assert.deepEqual(classifyInputData('a'.repeat(257)), [{ kind: 'barrier' }]);
  const longSmooth = probeSmoothEcho(t, 'a'.repeat(257));
  assert.equal(longSmooth.trailingPrintable, true);
});

test('empty and non-string inputs are safe no-ops in both classifiers', t => {
  for (const input of ['', null, undefined, 42]) {
    assert.deepEqual(classifyInputData(input), []);
    const smooth = probeSmoothEcho(t, input);
    assert.equal(smooth.trailingPrintable, false);
    assert.equal(smooth.voidedPriorEcho, false);
  }
});
