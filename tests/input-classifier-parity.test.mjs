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

const ipcSource = readFileSync(new URL('../src/renderer/ipc.js', import.meta.url), 'utf8');

function createWebglCursorFixture(t, {
  cols = 10,
  rows = 3,
  buffer = null,
  getCoreBuffer = null,
  workCell = null,
  initialHidden = false,
  initialBufferType = 'normal',
  getClock = () => 0,
} = {}) {
  const cellState = { bg: 0x03000000 | 0xdcdfe4, fg: 0x03000000 | 0x282c34, ext: 0, code: 100, chars: 'd', width: 1 };
  const defaultWorkCell = {
    get bg() { return cellState.bg; },
    get fg() { return cellState.fg; },
    get extended() { return { get ext() { return cellState.ext; } }; },
    getCode() { return cellState.code; },
    getChars() { return cellState.chars; },
    getWidth() { return cellState.width; },
  };
  const canvas = { width: cols * 10, height: rows * 20 };
  const gl = { canvas, SCISSOR_TEST: 0x0C11, enable() {}, disable() {}, scissor() {} };
  const rectangle = {
    _gl: gl,
    _verticesCursor: { attributes: new Float32Array(160), count: 0 },
    _cursorFloat: new Float32Array([1, 1, 1, 1]),
    _colorToFloat32Array(c) {
      return new Float32Array([((c.rgba >>> 24) & 255) / 255, ((c.rgba >>> 16) & 255) / 255, ((c.rgba >>> 8) & 255) / 255, (c.rgba & 255) / 255]);
    },
    _addRectangleFloat(attributes, offset, x, y, width, height, color) {
      attributes.set([x / canvas.width, y / canvas.height, width / canvas.width, height / canvas.height, ...color], offset);
    },
    renderCursor() {},
  };
  const glyph = {
    _gl: gl,
    _activeBuffer: 0,
    _vertices: { attributes: new Float32Array(330), attributesBuffers: [new Float32Array(330), new Float32Array(330)], count: 330 },
    _updateCell(attributes, x, y, code) { attributes[0] = code; },
    render() { this._activeBuffer = (this._activeBuffer + 1) % 2; },
  };
  let hidden = initialHidden;
  const coreService = {
    get isCursorHidden() { return hidden; },
    set isCursorHidden(v) { hidden = v; },
    isCursorInitialized: true,
  };
  const active = {
    type: initialBufferType,
    baseY: 0,
    cursorY: 0,
    cursorX: 1,
    viewportY: 0,
    getLine() { return { getCell() { return { getWidth() { return cellState.width; } }; } }; },
  };
  const renderer = {
    _gl: gl,
    _canvas: canvas,
    _rectangleRenderer: { value: rectangle },
    _glyphRenderer: { value: glyph },
    _coreService: coreService,
    _coreBrowserService: { isFocused: true },
    _themeService: { colors: { cursor: { rgba: 0xffffffff }, cursorAccent: { rgba: 0x1e1e1eff }, background: { rgba: 0x1a1b26ff }, foreground: { rgba: 0xc0caf5ff } } },
    _workCell: workCell || defaultWorkCell,
    _devicePixelRatio: 1,
    dimensions: { device: { cell: { width: 10, height: 20 }, canvas } },
    renderRows() {},
    _requestRedrawViewport() {},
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
  const defaultCoreBuffer = { ydisp: 0, lines: { get: () => ({ loadCell() {} }) } };
  const terminal = {
    cols,
    rows,
    options: { cursorWidth: 1, cursorStyle: 'block' },
    optionsService,
    buffer: buffer || { active },
    element,
    _core: {
      optionsService,
      coreService,
      _renderService: { _renderer: { value: renderer } },
      get buffer() { return getCoreBuffer ? getCoreBuffer() : defaultCoreBuffer; },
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
    now: getClock,
  });
  t.after(() => adapter.dispose());
  return { adapter, active, renderer, coreService };
}

function createSoftwareCreditFixture(t) {
  let time = 0;
  const { adapter, renderer } = createWebglCursorFixture(t, {
    initialHidden: true,
    initialBufferType: 'alternate',
    getClock: () => time,
  });
  const cand = (over) => ({ x: 4, y: 1, char: 'd', width: 1, style: 'truecolor', fg: '40;44;52', bg: '220;223;228', unitSeq: 1, chunkSeq: 1, ...over });
  const render = () => renderer.renderRows(0, 2);
  const p = adapter.softwareCaretPort;
  p.candidate(cand({ chunkSeq: 1, x: 4 })); p.parsed(1);
  p.candidate(cand({ chunkSeq: 2, x: 5 })); p.parsed(2);
  render();
  return { adapter, cand, port: p, render, setTime(v) { time = v; } };
}

// Observe smooth cursor's input classification strictly through public noteInput +
// echoSlides counters:
// - trailingPrintable: fresh noteInput(data) sets lastPrintableInputAt at t=0
// - voidedPriorEcho: after priming 'z' credit at t=0, calling noteInput(data) at
//   t=50 leaves a zero net echo-credit balance for a cold software-caret move at
//   t=300 (returns true on trailing barriers or when an un-recharged barrier voids
//   the primed credit; false when data either has no barrier or re-banks after one)
function probeSmoothEcho(t, data) {
  const f = createWebglCursorFixture(t);
  f.renderer.renderRows(0, 2);
  f.adapter.noteInput(data);
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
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
// exact multi-codepoint runs queued in echoInputQueue via classifyMergedRunEcho.
async function createMergedQueueFixture(t) {
  let time = 100;
  const source = new BundledTerminal({ cols: 80, rows: 24, scrollback: 50, allowProposedApi: true });
  unicodeWidth.installOn(source);
  const { adapter, renderer, coreService } = createWebglCursorFixture(t, {
    cols: 80,
    rows: 24,
    buffer: source.buffer,
    getCoreBuffer: () => source._core.buffer,
    workCell: source._core._inputHandler._workCell,
    getClock: () => time,
  });
  Object.defineProperty(coreService, 'isCursorHidden', {
    get: () => source._core.coreService.isCursorHidden,
    set: v => { source._core.coreService.isCursorHidden = v; },
  });
  const owner = { id: 'parity', tabId: 'offline', type: 'ssh', term: source, _smoothCursor: { _adapter: adapter } };
  const context = { ipcRenderer: { on() {} }, TabManager: { tabs: [owner] }, window: {}, createInkCaretObserver };
  vm.createContext(context);
  vm.runInContext(ipcSource, context);
  t.after(() => source.dispose());

  async function write(raw) {
    const ink = context._inkFeed(owner, owner, null, raw);
    await new Promise(resolve => source.write(raw, () => { context._outputParsed(owner, ink)(); resolve(); }));
    renderer.renderRows(0, 23);
  }

  await write('\x1b[?1049h\x1b[2J\x1b[1;1Habcdef\x1b[1;5H\x1b[?25h');
  return {
    adapter,
    async runMerged(runText) {
      const codepoints = Array.from(runText);
      assert.ok(codepoints.length >= 2, 'merged-run probe must contain >=2 codepoints so classifyMergedRunEcho owns it');
      const cellAdvance = codepoints.reduce((sum, ch) => sum + unicodeWidth.wcwidth(ch.codePointAt(0)), 0);
      assert.ok(cellAdvance >= 2, 'merged-run probe must advance >=2 cells');
      time = 420; // outside 200ms time window -> multi-cell move requires echoInputQueue match
      const parkCol = 5 + cellAdvance;
      const before = adapter.snapshot().counters.echoSlides;
      await write(`\x1b[?25l\x1b[1;5H${runText}ef\x1b[1;${parkCol}H\x1b[?25h`);
      return adapter.snapshot().counters.echoSlides - before;
    },
  };
}

test('exhaustive 0x00..0xFF and Unicode codepoint parity across post-parse and smooth-cursor', t => {
  assert.equal(globalThis.__unicodeWidth, unicodeWidth, 'unicode-width.js registers itself on globalThis on load');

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
      assert.deepEqual(intents, [{ kind: 'printable', char: ch, width: 1 }],
        `cp=0x${cp.toString(16)} post-parse printable intent`);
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
    ['\u303F', 1], // U+303F ideographic half fill space (width 1 exception in CJK block)
  ]) {
    assert.deepEqual(classifyInputData(sample), [{ kind: 'printable', char: sample, width: expectedWidth }]);
    const smooth = probeSmoothEcho(t, sample);
    assert.equal(smooth.trailingPrintable, true, `codepoint ${sample} is printable in smooth cursor`);
    assert.equal(smooth.voidedPriorEcho, false);
  }
});

test('intentional divergence: combining marks are barriers in post-parse but printable in smooth-cursor', t => {
  const cases = [
    ['\u0301', [{ kind: 'barrier' }]],
    ['e\u0301', [{ kind: 'printable', char: 'e', width: 1 }, { kind: 'barrier' }]],
    ['e\u0301x', [{ kind: 'printable', char: 'e', width: 1 }, { kind: 'barrier' }, { kind: 'printable', char: 'x', width: 1 }]],
    ['\u2764\uFE0F', [{ kind: 'printable', char: '\u2764', width: 1 }, { kind: 'barrier' }]],
    ['\x1b[200~e\u0301\x1b[201~', [{ kind: 'barrier' }]],
  ];
  for (const [sample, expectedIntents] of cases) {
    assert.deepEqual(classifyInputData(sample), expectedIntents,
      `post-parse rejects combining codepoint in ${JSON.stringify(sample)}`);
    const smooth = probeSmoothEcho(t, sample);
    assert.equal(smooth.trailingPrintable, true,
      `smooth-cursor treats non-control ${JSON.stringify(sample)} as printable at isPrintableChar level`);
    assert.equal(smooth.voidedPriorEcho, false);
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

test('mid-string C0 controls split both classifiers; ESC poisons both; DEL poisons smooth-cursor', async t => {
  for (const [ctl, intent] of [
    ['\x08', { kind: 'backspace' }],
    ['\r', { kind: 'barrier' }],
    ['\n', { kind: 'barrier' }],
    ['\t', { kind: 'barrier' }],
    ['\x03', { kind: 'barrier' }],
    ['\x01', { kind: 'nav', dir: 'home' }],
    ['\x02', { kind: 'nav', dir: 'left' }],
    ['\x05', { kind: 'nav', dir: 'end' }],
    ['\x06', { kind: 'nav', dir: 'right' }],
  ]) {
    const data = `a${ctl}b`;
    assert.deepEqual(classifyInputData(data), [
      { kind: 'printable', char: 'a', width: 1 },
      intent,
      { kind: 'printable', char: 'b', width: 1 },
    ], `post-parse splits mid-string ${JSON.stringify(data)}`);
    const smooth = probeSmoothEcho(t, data);
    assert.equal(smooth.trailingPrintable, true, `smooth re-banks after ${JSON.stringify(data)}`);
    assert.equal(smooth.voidedPriorEcho, false, `smooth re-banks trailing printable after mid-string barrier in ${JSON.stringify(data)}`);

    const mergedData = `a${ctl}bc`;
    const mqVoid = await createMergedQueueFixture(t);
    mqVoid.adapter.noteInput(mergedData);
    assert.equal(await mqVoid.runMerged('abc'), 0,
      `smooth clears pre-control a on ${JSON.stringify(mergedData)}`);
    const mqTail = await createMergedQueueFixture(t);
    mqTail.adapter.noteInput(mergedData);
    assert.equal(await mqTail.runMerged('bc'), 1,
      `smooth queues post-control bc run on ${JSON.stringify(mergedData)}`);
  }

  assert.deepEqual(classifyInputData('a\x1b[D'), [
    { kind: 'printable', char: 'a', width: 1 },
    { kind: 'barrier' },
  ]);
  const escSmooth = probeSmoothEcho(t, 'a\x1b[D');
  assert.equal(escSmooth.trailingPrintable, false);
  assert.equal(escSmooth.voidedPriorEcho, true);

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
  assert.equal(validPasteSmooth.voidedPriorEcho, false);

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
  // in smooth-cursor (voids pre-newline 'f', while still queueing multi-char post-newline 'ab').
  assert.deepEqual(classifyInputData('\x1b[200~f\nab\x1b[201~'), [{ kind: 'barrier' }]);
  const mqNewline = await createMergedQueueFixture(t);
  mqNewline.adapter.noteInput('\x1b[200~f\nab\x1b[201~');
  assert.equal(await mqNewline.runMerged('fab'), 0, 'pre-newline f was cleared at newline barrier');
  const mqNewlineTail = await createMergedQueueFixture(t);
  mqNewlineTail.adapter.noteInput('\x1b[200~f\nab\x1b[201~');
  assert.equal(await mqNewlineTail.runMerged('ab'), 1,
    'multi-codepoint post-newline run ab must match echoInputQueue in classifyMergedRunEcho');

  // 5. Empty paste: barrier in post-parse; empty segment list in smooth-cursor
  // (neither banks echo nor clears prior echo).
  assert.deepEqual(classifyInputData('\x1b[200~\x1b[201~'), [{ kind: 'barrier' }]);
  const emptySmooth = probeSmoothEcho(t, '\x1b[200~\x1b[201~');
  assert.equal(emptySmooth.trailingPrintable, false);
  assert.equal(emptySmooth.voidedPriorEcho, false);

  // 6. Oversized paste/chunk inclusive bounds vs reject bounds:
  // MAX_PASTE_TEXT_LEN = 32, MAX_INPUT_CLASSIFY_LEN = 256.
  const pasteAtLimit = '\x1b[200~' + 'a'.repeat(32) + '\x1b[201~';
  const pasteOverLimit = '\x1b[200~' + 'a'.repeat(33) + '\x1b[201~';
  const astralPasteAtLimit = '\x1b[200~' + '\u{1F600}'.repeat(32) + '\x1b[201~';
  assert.equal(classifyInputData(pasteAtLimit).length, 32);
  assert.ok(classifyInputData(pasteAtLimit).every(i => i.kind === 'printable'));
  const astralPasteIntents = classifyInputData(astralPasteAtLimit);
  assert.equal(astralPasteIntents.length, 32);
  assert.ok(astralPasteIntents.every(i => i.kind === 'printable' && i.width === 2));
  assert.deepEqual(classifyInputData(pasteOverLimit), [{ kind: 'barrier' }]);
  const pasteOverSmooth = probeSmoothEcho(t, pasteOverLimit);
  assert.equal(pasteOverSmooth.trailingPrintable, true);
  assert.equal(pasteOverSmooth.voidedPriorEcho, false);

  const chunkAtLimit = 'a'.repeat(256);
  const chunkOverLimit = 'a'.repeat(257);
  const astralChunkAtLimit = '\u{1F600}'.repeat(128);
  const astralChunkOverLimit = '\u{1F600}'.repeat(129);
  assert.equal(classifyInputData(chunkAtLimit).length, 256);
  assert.ok(classifyInputData(chunkAtLimit).every(i => i.kind === 'printable'));
  const astralChunkIntents = classifyInputData(astralChunkAtLimit);
  assert.equal(astralChunkIntents.length, 128);
  assert.ok(astralChunkIntents.every(i => i.kind === 'printable' && i.width === 2));
  assert.deepEqual(classifyInputData(chunkOverLimit), [{ kind: 'barrier' }]);
  assert.deepEqual(classifyInputData(astralChunkOverLimit), [{ kind: 'barrier' }]);
  const longSmooth = probeSmoothEcho(t, chunkOverLimit);
  assert.equal(longSmooth.trailingPrintable, true);
  assert.equal(longSmooth.voidedPriorEcho, false);

  // 7. Mixed wide CJK + astral emoji queued and matched by cell width
  const mqWide = await createMergedQueueFixture(t);
  mqWide.adapter.noteInput('\u4E2D\u{1F600}');
  assert.equal(await mqWide.runMerged('\u4E2D\u{1F600}'), 1,
    'wide + astral codepoint run matches queued echoInputQueue');
  const mqWideNone = await createMergedQueueFixture(t);
  assert.equal(await mqWideNone.runMerged('\u4E2D\u{1F600}'), 0,
    'negative control: un-queued wide + astral advance must not slide');
});

test('empty and non-string inputs are safe no-ops in both classifiers', t => {
  for (const input of ['', null, undefined, 42]) {
    assert.deepEqual(classifyInputData(input), []);
    const smooth = probeSmoothEcho(t, input);
    assert.equal(smooth.trailingPrintable, false);
    assert.equal(smooth.voidedPriorEcho, false);
  }
});
