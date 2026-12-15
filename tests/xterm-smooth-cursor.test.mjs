import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { SmoothCursorMotion } = require("../src/renderer/smooth-cursor-overlay.js");
const { createXtermWebglSmoothCursor } = require("../src/renderer/xterm-smooth-cursor.js");

function fixture({ reduced = false, cursorStyle = 'bar', renderScope } = {}) {
  let time = 0;
  let widthByColumn = new Map();
  let currentCol = 0;
  const rawCell = {
    bg: 0,
    fg: 0,
    extended: { ext: 0 },
    getCode() { return 65; },
    getChars() { return 'A'; },
    getWidth() { return widthByColumn.get(currentCol) ?? 1; },
  };
  const canvas = { width: 100, height: 60 };
  const scissorCalls = [];
  const gl = {
    canvas,
    SCISSOR_TEST: 0x0C11,
    enable() {},
    disable() {},
    scissor(x, y, w, h) { scissorCalls.push([x, y, w, h]); },
  };
  const originalRectangleVertices = { attributes: new Float32Array(160), count: 0 };
  const originalGlyphVertices = { attributes: new Float32Array(330), attributesBuffers: [new Float32Array(330), new Float32Array(330)], count: 330 };
  const rectangleDraws = [];
  const glyphDraws = [];
  const baseHiddenStates = [];
  let redraws = 0;
  let stockRecolors = 0;
  const rectangle = {
    _gl: gl,
    _verticesCursor: originalRectangleVertices,
    _cursorFloat: new Float32Array([1, 1, 1, 1]),
    _addRectangleFloat(attributes, offset, x, y, width, height, color) {
      attributes.set([x / canvas.width, y / canvas.height, width / canvas.width, height / canvas.height, ...color], offset);
    },
    renderCursor() { rectangleDraws.push(Array.from(this._verticesCursor.attributes.slice(0, 8))); },
  };
  const glyphCellCalls = [];
  const glyph = {
    _gl: gl,
    _activeBuffer: 0,
    _vertices: originalGlyphVertices,
    _updateCell(attributes, x, y, code, bg, fg, ext, chars, lastBg) {
      glyphCellCalls.push({ code, bg, fg, ext, chars, lastBg });
      attributes.set([code, 2, 0.1, 0.2, 0, 0.2, 0.3, 0.1, 0.2], 0);
    },
    render() {
      this._activeBuffer = (this._activeBuffer + 1) % 2;
      glyphDraws.push(Array.from(this._vertices.attributes));
    },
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
    renderRows() {
      baseHiddenStates.push(coreService.isCursorHidden);
      if (!coreService.isCursorHidden) stockRecolors += 1;
    },
    _requestRedrawViewport() { redraws += 1; },
  };
  const listeners = [];
  const active = {
    type: 'normal',
    baseY: 0,
    cursorY: 0,
    cursorX: 1,
    viewportY: 0,
    getLine() {
      return { getCell(column) { return { getWidth() { return widthByColumn.get(column) ?? 1; } }; } };
    },
  };
  const screen = {
    contains(value) { return value === canvas; },
    querySelectorAll() { return [canvas]; },
  };
  const element = {
    addEventListener(event, callback) { listeners.push({ event, callback }); },
    removeEventListener() {},
    querySelector(selector) { return selector === '.xterm-screen' ? screen : null; },
    querySelectorAll() { return []; },
  };
  const cursorStyleListeners = new Set();
  const optionsService = {
    options: { cursorStyle },
    onSpecificOptionChange(name, callback) {
      if (name !== 'cursorStyle') return { dispose() {} };
      cursorStyleListeners.add(callback);
      return { dispose() { cursorStyleListeners.delete(callback); } };
    },
  };
  const terminal = {
    cols: 10,
    rows: 3,
    options: { cursorWidth: 1, cursorStyle },
    optionsService,
    buffer: { active },
    element,
    _core: {
      optionsService,
      _renderService: { _renderer: { value: renderer } },
      buffer: { ydisp: 0, lines: { get() { return { loadCell(col) { currentCol = col; } }; } } },
    },
    onScroll() { return { dispose() {} }; },
    onResize() { return { dispose() {} }; },
  };
  const media = {
    matches: reduced,
    addEventListener() {},
    removeEventListener() {},
  };
  const root = { performance: { now: () => time }, queueMicrotask };
  const adapter = createXtermWebglSmoothCursor({
    terminal,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    reducedMotionQuery: media,
    renderScope,
    now: () => time,
  });
  return {
    adapter,
    terminal,
    active,
    coreService,
    renderer,
    rectangle,
    glyph,
    rectangleDraws,
    glyphDraws,
    scissorCalls,
    baseHiddenStates,
    originalRectangleVertices,
    originalGlyphVertices,
    media,
    rawCell,
    glyphCellCalls,
    setTime(value) { time = value; },
    setWidths(entries) { widthByColumn = new Map(entries); },
    fireCursorStyle(value) {
      terminal.options.cursorStyle = value;
      optionsService.options.cursorStyle = value;
      for (const callback of [...cursorStyleListeners]) callback(value);
    },
    counts() { return { redraws, stockRecolors }; },
  };
}

test('stale-row cleanup suppresses the native cursor while the custom caret owns it', async () => {
  const f = fixture({ renderScope: 'cursor' });
  f.renderer.renderRows(0, 2);
  f.active.cursorY = 1;
  f.renderer.renderRows(0, 2);
  f.setTime(200);
  f.renderer.renderRows(0, 2);

  assert.deepEqual(f.baseHiddenStates, [true, true, true, true]);
  assert.equal(f.counts().stockRecolors, 0);
  assert.equal(f.coreService.isCursorHidden, false);
});

test('wraps the actual render hook, restores stock visibility, and draws a fractional bar in the same pass', async () => {
  const f = fixture();
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);

  assert.deepEqual(f.baseHiddenStates, [true, true, true]);
  assert.equal(f.coreService.isCursorHidden, false);
  assert.equal(f.counts().stockRecolors, 0);
  const visualX = f.adapter.snapshot().visual.x;
  assert.ok(visualX > 2 && visualX < 3, `mid-slide visual.x ${visualX} in (2, 3)`);
  // Device-pixel origin is snapped to an integer px (canvas width 100, cell width 10).
  const expectedPx = Math.round(visualX * 10);
  assert.ok(Math.abs(f.rectangleDraws.at(-1)[0] - expectedPx / 100) < 1e-6);
  assert.equal(f.adapter.snapshot().surface.baseGlIsCursorGl, true);
  assert.equal(f.adapter.snapshot().surface.baseCanvasIsCursorCanvas, true);
  assert.equal(f.rectangle._verticesCursor, f.originalRectangleVertices);
  await Promise.resolve();
  assert.ok(f.counts().redraws >= 1);
});

test('normalizes a wide tail to its lead and uses temporary native glyph vertices for a block cursor', () => {
  const f = fixture();
  f.setWidths([[1, 2], [2, 0]]);
  f.active.cursorX = 2;
  f.rawCell.getCode = () => 0x4e2d;
  f.rawCell.getChars = () => '中';
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2);

  const snapshot = f.adapter.snapshot();
  assert.deepEqual(snapshot.target, { x: 1, y: 0 });
  assert.equal(snapshot.lastRectangle.widthCells, 2);
  assert.equal(snapshot.lastRectangle.widthPx, 20);
  assert.equal(snapshot.lastGlyph.chars, '中');
  assert.equal(f.glyphDraws.length, 1);
  assert.ok(Math.abs(f.glyphDraws[0][9] - 0.1) < 1e-6);
  assert.equal(f.glyph._vertices, f.originalGlyphVertices);
  assert.equal(f.glyph._activeBuffer, 0);
});

test('hidden, reduced-motion, disabled, and disposal paths restore native behavior without lingering animation', () => {
  const f = fixture({ reduced: true });
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 4;
  f.renderer.renderRows(0, 2);
  assert.deepEqual(f.adapter.snapshot().visual, { x: 4, y: 0 });
  assert.equal(f.adapter.snapshot().animationActive, false);

  const customDraws = f.rectangleDraws.length;
  f.coreService.isCursorHidden = true;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, customDraws);
  assert.equal(f.coreService.isCursorHidden, true);

  f.coreService.isCursorHidden = false;
  f.adapter.setEnabled(false);
  f.renderer.renderRows(0, 2);
  assert.ok(f.counts().stockRecolors >= 1);
  const wrapped = f.renderer.renderRows;
  f.adapter.setCursorStyle('block');
  f.adapter.dispose();
  assert.notEqual(f.renderer.renderRows, wrapped);
  assert.equal(f.terminal.options.cursorStyle, 'block', 'disposal keeps the live style');
  f.renderer.renderRows(0, 2);
  assert.ok(f.counts().stockRecolors >= 2);
});

test('cursor blink off-phase suppresses the custom cursor and freezes the animation anchor', () => {
  const f = fixture();
  f.renderer._cursorBlinkStateManager = { value: { isCursorVisible: true } };
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 4;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, true);
  const drawn = f.rectangleDraws.length;

  // Blink off-phase: the adapter must not paint its own cursor, and the
  // in-flight animation freezes exactly like any other hidden period.
  f.setTime(45);
  f.renderer._cursorBlinkStateManager.value.isCursorVisible = false;
  f.active.cursorX = 8;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, drawn, 'no cursor draw during the blink off-phase');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');
  assert.deepEqual(f.adapter.snapshot().visual, { x: 1, y: 0 });
  assert.equal(f.adapter.snapshot().animationActive, true);

  // Blink on-phase: the slide resumes from the frozen anchor.
  f.setTime(60);
  f.renderer._cursorBlinkStateManager.value.isCursorVisible = true;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.from.x, 1);
  assert.equal(f.adapter.motion.target.x, 8);
  assert.equal(f.rectangleDraws.length, drawn + 1);
});

test('refuses to bind on an unknown cursor style, but binds and slides underline', () => {
  assert.throws(() => fixture({ cursorStyle: 'crosshair' }), /cursor style/);
  const f = fixture({ cursorStyle: 'underline' });
  f.adapter.setCursorStyle('underline');
  f.renderer.renderRows(0, 2);
  // Stock underline geometry: 1 device px high at the cell bottom, spanning
  // the cursor cells (canvas 100x60, cell 10x20, cursor at x=1 → px 10..20).
  const draw = f.rectangleDraws.at(-1);
  assert.ok(Math.abs(draw[0] - 0.1) < 1e-6);
  assert.ok(Math.abs(draw[1] - 19 / 60) < 1e-6);
  assert.ok(Math.abs(draw[2] - 0.1) < 1e-6);
  assert.ok(Math.abs(draw[3] - 1 / 60) < 1e-6);
  // Underline slides with the same motion as bar/block and snaps device px.
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);
  const underlineX = f.adapter.snapshot().visual.x;
  assert.ok(underlineX > 2 && underlineX < 3);
  assert.ok(Math.abs(f.rectangleDraws.at(-1)[0] - Math.round(underlineX * 10) / 100) < 1e-6);
});

test('follows external cursorStyle option changes (DECSCUSR)', () => {
  const f = fixture({ cursorStyle: 'bar' });
  assert.equal(f.adapter.snapshot().cursorStyle, 'bar');
  f.fireCursorStyle('underline');
  assert.equal(f.adapter.snapshot().cursorStyle, 'underline');
  f.fireCursorStyle('block');
  assert.equal(f.adapter.snapshot().cursorStyle, 'block');
  f.fireCursorStyle('bar');
  assert.equal(f.adapter.snapshot().cursorStyle, 'bar');
});

test('vendored DECSCUSR publishes cursorStyle to optionsService', async t => {
  require('../src/vendor/xterm.js');
  const term = new globalThis.TabbyXterm.Terminal({ cols: 80, rows: 24, scrollback: 0, allowProposedApi: true });
  t.after(() => term.dispose());
  const seen = [];
  const subscription = term._core.optionsService.onSpecificOptionChange('cursorStyle', value => seen.push(value));
  t.after(() => subscription.dispose());
  await new Promise(resolve => term.write('\u001b[5 q', resolve));
  assert.equal(term.options.cursorStyle, 'bar');
  assert.deepEqual(seen, ['bar']);
});

test('block glyphs stay anchored to their cells while the caret rectangle slides', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);

  const midX = f.adapter.snapshot().visual.x;
  assert.ok(midX > 2 && midX < 3, `mid-slide visual.x ${midX} in (2, 3)`);
  // Covered columns 2..3: one inverted glyph per cell, each at its OWN cell
  // position — never at the interpolated visual.x.
  const draws = f.glyphDraws.slice(-2);
  assert.ok(Math.abs(draws[0][9] - 0.2) < 1e-6);
  assert.ok(Math.abs(draws[1][9] - 0.3) < 1e-6);
  // Scissor matches drawCursor's integer-snapped block rect exactly:
  // px0 = round(midX * 10), width 10px, height 20px (WebGL y bottom-up: 60 - 20 = 40).
  const px0 = Math.round(midX * 10);
  assert.deepEqual(f.scissorCalls.at(-1), [px0, 40, 10, 20]);
  assert.ok(Math.abs(f.rectangleDraws.at(-1)[0] - px0 / 100) < 1e-6,
    'block rectangle and block glyph scissor share identical integer device-px origin');
  assert.equal(f.adapter.snapshot().lastGlyph.cells, 2);
});

test('a vertical slide draws inverted glyphs from both covered rows at their own positions', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2);
  f.active.cursorY = 1;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);

  const midY = f.adapter.snapshot().visual.y;
  assert.ok(midY > 0.5 && midY < 1, `mid-slide visual.y ${midY} in (0.5, 1)`);
  const draws = f.glyphDraws.slice(-2);
  assert.ok(Math.abs(draws[0][10] - 0) < 1e-6);
  assert.ok(Math.abs(draws[1][10] - 1 / 3) < 1e-6);
  // Snapped py0 = round(midY * 20), height 20 → bottom-up scissor y = 60 - (py0 + 20).
  const py0 = Math.round(midY * 20);
  assert.deepEqual(f.scissorCalls.at(-1), [10, 60 - (py0 + 20), 10, 20]);
});

test('a caret covering only a wide-glyph tail redraws the lead cell clipped by the scissor', () => {
  const f = fixture();
  f.setWidths([[2, 2], [3, 0]]); // wide glyph occupies columns 2-3
  f.rawCell.getCode = () => 0x4e2d;
  f.rawCell.getChars = () => '中';
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 4;
  f.renderer.renderRows(0, 2);
  f.setTime(40);
  f.renderer.renderRows(0, 2);

  const visualX = f.adapter.snapshot().visual.x;
  assert.ok(visualX > 3 && visualX < 4, `mid-slide x ${visualX} covers the tail cell`);
  const draws = f.glyphDraws.slice(-2);
  // Column 3 is the tail: the lead glyph is redrawn at column 2 (0.2), the
  // scissor cuts it down to the caret's coverage; column 4 draws normally.
  assert.ok(Math.abs(draws[0][9] - 0.2) < 1e-6);
  assert.ok(Math.abs(draws[1][9] - 0.4) < 1e-6);
});

test('dispose keeps an externally applied cursor style instead of rolling it back', () => {
  const f = fixture();
  // An external style change applies to terminal.options directly; disposal
  // must not restore the stale construction-time style over it.
  f.terminal.options.cursorStyle = 'underline';
  f.adapter.dispose();
  assert.equal(f.terminal.options.cursorStyle, 'underline');
});

test('a settled block cursor on a narrow cell draws exactly one inverted glyph', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2);
  assert.equal(f.glyphDraws.length, 1);
  assert.ok(Math.abs(f.glyphDraws[0][9] - 0.1) < 1e-6);
  assert.equal(f.adapter.snapshot().lastGlyph.chars, 'A');
  assert.deepEqual(f.scissorCalls.at(-1), [10, 40, 10, 20]);
});

test('rapid target changes retarget from the current visual and long jumps land immediately', () => {
  const f = fixture();
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 5;
  f.renderer.renderRows(0, 2);
  f.setTime(30);
  f.renderer.renderRows(0, 2);
  const before = f.adapter.snapshot().visual.x;
  f.active.cursorX = 7;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.from.x, before);

  // v3.1 (flterm parity): a jump beyond jumpDistance lands immediately.
  f.adapter.motion.jumpDistance = 1;
  f.active.cursorY = 2;
  f.active.cursorX = 9;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, false);
  assert.deepEqual(f.adapter.snapshot().visual, { x: 9, y: 2 });

  // A short move (exactly 1 cell) still slides from the current position.
  f.active.cursorX = 8;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, true);
  assert.deepEqual(f.adapter.motion.from, { x: 9, y: 2 });

  f.setTime(200);
  f.renderer.renderRows(0, 2);
  assert.deepEqual(f.adapter.snapshot().visual, { x: 8, y: 2 });
  assert.equal(f.adapter.snapshot().animationActive, false);
});

test('hidden frames freeze the animation anchor and re-show slides from the frozen position', () => {
  const f = fixture();
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 4;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, true);
  assert.deepEqual(f.adapter.snapshot().visual, { x: 1, y: 0 });

  // Hidden mid-flight: the anchor and the tracked target stay frozen, and the
  // hidden period must not age the animation.
  f.setTime(45);
  f.coreService.isCursorHidden = true;
  f.active.cursorX = 8;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');
  assert.deepEqual(f.adapter.snapshot().visual, { x: 1, y: 0 });
  assert.deepEqual(f.adapter.snapshot().target, { x: 4, y: 0 });
  assert.equal(f.adapter.snapshot().animationActive, true);
  assert.equal(f.rectangleDraws.length, 2, 'no cursor draw while hidden');

  // Re-show at a new cell: slide starts exactly at the frozen anchor.
  f.setTime(60);
  f.coreService.isCursorHidden = false;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.from.x, 1);
  assert.equal(f.adapter.motion.target.x, 8);
  assert.equal(f.adapter.motion.animating, true);
  assert.equal(f.adapter.snapshot().visual.x, 1);

  f.setTime(310);
  f.renderer.renderRows(0, 2);
  assert.deepEqual(f.adapter.snapshot().visual, { x: 8, y: 0 });
  assert.equal(f.adapter.snapshot().animationActive, false);
});

test('cursor-scope continuation re-renders the full two-row caret span during a vertical slide', () => {
  const rafQueue = [];
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  try {
    const f = fixture({ renderScope: 'cursor' });
    f.adapter.setCursorStyle('block');
    f.renderer.renderRows(0, 2); // settle at (1, 0)
    const rangeCalls = [];
    const hooked = f.renderer.renderRows;
    f.renderer.renderRows = (a, b) => { rangeCalls.push([a, b]); return hooked(a, b); };
    f.active.cursorY = 1;
    f.renderer.renderRows(0, 2); // retarget → continuation queued
    assert.equal(rafQueue.length, 1);
    f.setTime(45);
    rafQueue.shift()();
    // Mid-slide the caret rectangle straddles rows 0-1; the continuation must
    // re-render both, or the row below keeps a stale inverted sliver.
    assert.deepEqual(rangeCalls.at(-1), [0, 1]);
  } finally {
    delete globalThis.requestAnimationFrame;
  }
});

test('block caret slides as a plain block over just-typed text and inverts on settle', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2); // settle at x=1: one inverted glyph
  assert.equal(f.glyphDraws.length, 1);

  f.adapter.noteInput('a'); // typing at t=0
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);

  // Mid echo slide: the rectangle glides, but no inverted glyph pass — the
  // block simply covers the typed characters.
  const echoMidX = f.adapter.snapshot().visual.x;
  assert.ok(echoMidX > 2 && echoMidX < 3);
  assert.equal(f.adapter.motion.animating, true);
  assert.equal(f.glyphDraws.length, 1);
  assert.equal(f.adapter.snapshot().counters.echoSlides, 1);

  f.setTime(250);
  f.renderer.renderRows(0, 2); // settled: inversion resumes at the target
  assert.equal(f.adapter.snapshot().animationActive, false);
  assert.equal(f.glyphDraws.length, 2);
  assert.ok(Math.abs(f.glyphDraws.at(-1)[9] - 0.3) < 1e-6);
});

test('a slide started inside the echo window stays plain to completion', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2); // settle: one inverted glyph
  assert.equal(f.glyphDraws.length, 1);
  f.adapter.noteInput('a'); // t=0
  f.active.cursorX = 2;
  f.renderer.renderRows(0, 2); // plain slide starts (latch on)
  f.setTime(150);
  f.active.cursorX = 4; // app retarget with no new input
  f.renderer.renderRows(0, 2);
  f.setTime(210); // outside the 200ms window, still animating
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, true);
  assert.equal(f.glyphDraws.length, 1, 'latched plain: no mid-slide inversion flip');
  assert.equal(f.adapter.snapshot().counters.echoSlides, 1);
  f.setTime(400); // slide completes
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.snapshot().animationActive, false);
  assert.equal(f.glyphDraws.length, 2, 'inversion resumes on settle');
});

test('navigation slides keep the in-place inversion (echo window passed, escape input, IME)', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  f.adapter.noteInput('\x1b[C'); // right arrow: not typing
  f.renderer.renderRows(0, 2);
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);
  assert.ok(f.scissorCalls.length > 0, 'scissored inversion active mid-slide');
  assert.equal(f.adapter.snapshot().counters.echoSlides, 0);

  const g = fixture();
  g.adapter.setCursorStyle('block');
  g.adapter.noteInput('中'); // IME commit counts as typing
  g.renderer.renderRows(0, 2);
  g.active.cursorX = 3;
  g.renderer.renderRows(0, 2);
  assert.equal(g.adapter.snapshot().counters.echoSlides, 1);

  const h = fixture();
  h.adapter.setCursorStyle('block');
  h.adapter.noteInput('a');
  h.setTime(300); // echo window expired before the move
  h.renderer.renderRows(0, 2);
  h.active.cursorX = 3;
  h.renderer.renderRows(0, 2);
  assert.equal(h.adapter.snapshot().counters.echoSlides, 0);
  assert.ok(h.scissorCalls.length > 0);
});

test('inverted block redraw keeps the cell style bits and skips the differential clip', () => {
  const f = fixture();
  f.adapter.setCursorStyle('block');
  // Fully styled cell: the atlas picks rasterized variants from these bits
  // (vendored AttributeData: bg 0x04000000 italic / 0x10000000 extended /
  // 0x40000000 overline; fg 0x08000000 bold / 0x10000000 underline /
  // 0x40000000 invisible / 0x80000000 strikethrough), so the inverted redraw
  // must carry them or the covered glyph visibly morphs. fg also gets the
  // INVERSE bit (0x04000000), which must NOT survive: the inversion is the
  // cursor itself, carrying it would double-invert the atlas colors.
  f.rawCell.bg = 0x04000000 | 0x10000000 | 0x40000000;
  f.rawCell.fg = 0x08000000 | 0x10000000 | 0x40000000 | 0x80000000 | 0x04000000;
  f.renderer.renderRows(0, 2);

  assert.equal(f.glyphCellCalls.length, 1);
  const call = f.glyphCellCalls[0];
  // cursor rgba 0xffffffff -> 0x03ffffff; accent 0x1e1e1eff -> 0x031e1e1e.
  assert.equal(call.bg >>> 0, (0x03ffffff | 0x04000000 | 0x10000000 | 0x40000000) >>> 0);
  assert.equal(call.fg >>> 0, (0x031e1e1e | 0x08000000 | 0x10000000 | 0x40000000 | 0x80000000) >>> 0,
    'shape/decoration bits kept, INVERSE stripped');
  // lastBg === bg keeps _updateCell's differential left-clip off; the scissor
  // alone bounds the redraw to the caret's coverage.
  assert.equal(call.lastBg, call.bg);
});

test('echo classification is suspended for a protocol cursor on the alternate buffer (TUI navigation inverts)', () => {
  const f = fixture();
  f.active.type = 'alternate';
  f.adapter.setCursorStyle('block');
  f.renderer.renderRows(0, 2); // settle at x=1
  f.adapter.noteInput('j'); // printable key: typing in a shell, navigation in nvim
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  f.setTime(45);
  f.renderer.renderRows(0, 2);

  // A full-screen TUI never gets the covering plain block: the slide keeps
  // the scissored inversion so the text under the caret stays readable.
  assert.equal(f.adapter.motion.animating, true);
  assert.equal(f.adapter.snapshot().counters.echoSlides, 0);
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base+rectangle+glyph');

  // The same keystroke on the normal buffer still classifies as typing.
  const g = fixture();
  g.adapter.setCursorStyle('block');
  g.renderer.renderRows(0, 2);
  g.adapter.noteInput('j');
  g.active.cursorX = 3;
  g.renderer.renderRows(0, 2);
  assert.equal(g.adapter.snapshot().counters.echoSlides, 1);
  assert.equal(g.adapter.snapshot().drawPassStatus, 'base+rectangle');
});

test('motion gate history records the first frame and observed transitions, bounded at 32, never altering motion', () => {
  const f = fixture();
  f.renderer.renderRows(0, 2);
  let changes = f.adapter.snapshot().motionGateChanges;
  assert.equal(changes.length, 1, 'the first drawn frame records the initial gate');
  assert.deepEqual(changes[0], { at: 0, smoothEnabled: true, reducedMotion: false, motionDuration: 90 });
  assert.equal(f.adapter.snapshot().motionDuration, 90);

  // An unchanged gate on later frames records nothing.
  f.active.cursorX = 3;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.snapshot().motionGateChanges.length, 1);

  // reduced-motion flipping at the media query is observed on the next drawn
  // frame as motionDuration 0.
  f.setTime(100);
  f.media.matches = true;
  f.renderer.renderRows(0, 2);
  changes = f.adapter.snapshot().motionGateChanges;
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1], { at: 100, smoothEnabled: true, reducedMotion: true, motionDuration: 0 });
  assert.equal(f.adapter.snapshot().motionDuration, 0);

  f.setTime(200);
  f.media.matches = false;
  f.renderer.renderRows(0, 2);
  assert.deepEqual(f.adapter.snapshot().motionGateChanges[2], { at: 200, smoothEnabled: true, reducedMotion: false, motionDuration: 90 });

  f.setTime(300);
  f.adapter.setSmooth(false);
  f.renderer.renderRows(0, 2);
  assert.deepEqual(f.adapter.snapshot().motionGateChanges[3], { at: 300, smoothEnabled: false, reducedMotion: false, motionDuration: 0 });

  f.setTime(400);
  f.adapter.setSmooth(true);
  f.renderer.renderRows(0, 2);
  assert.deepEqual(f.adapter.snapshot().motionGateChanges[4], { at: 400, smoothEnabled: true, reducedMotion: false, motionDuration: 90 });

  // The snapshot hands out a copy: mutating it never rewrites the history.
  const copy = f.adapter.snapshot().motionGateChanges;
  copy.pop();
  copy.push({ at: 999, smoothEnabled: false, reducedMotion: false, motionDuration: 0 });
  const afterMutation = f.adapter.snapshot().motionGateChanges;
  assert.equal(afterMutation.length, 5);
  assert.deepEqual(afterMutation[4], { at: 400, smoothEnabled: true, reducedMotion: false, motionDuration: 90 });

  // Bounded ring: 40 more observed transitions keep only the newest 32.
  for (let i = 0; i < 40; i += 1) {
    f.adapter.setSmooth(i % 2 === 1);
    f.setTime(500 + i * 10);
    f.renderer.renderRows(0, 2);
  }
  const bounded = f.adapter.snapshot().motionGateChanges;
  assert.equal(bounded.length, 32);
  assert.equal(bounded[0].at, 580, 'the 13 oldest transitions were dropped');
  assert.equal(bounded[0].smoothEnabled, false);

  // The ring is pure metadata: motion still slides smoothly as before.
  f.setTime(1000);
  f.renderer.renderRows(0, 2); // settle at x=3
  f.active.cursorX = 8;
  f.setTime(1010);
  f.renderer.renderRows(0, 2); // retarget 3 -> 8
  f.setTime(1055); // halfway through a 90ms critically damped spring slide
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, true);
  const gateMidX = f.adapter.snapshot().visual.x;
  assert.ok(gateMidX > 6.5 && gateMidX < 8, `mid-slide visual.x ${gateMidX} in (6.5, 8)`);
  assert.equal(f.adapter.snapshot().motionDuration, 90);
});

test('finite diagnostic capture holds only requested animation frames and excludes hold time', async () => {
  const f = fixture();
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.armFrameCapture(2), 2);
  f.active.cursorX = 4;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.snapshot().capture.held, true);
  f.setTime(500);
  assert.equal(f.adapter.releaseCapturedFrame(), true);
  await Promise.resolve();
  f.setTime(516);
  f.renderer.renderRows(0, 2);
  const capture = f.adapter.snapshot().capture;
  assert.equal(capture.held, true);
  assert.equal(capture.records.length, 2);
  assert.ok(capture.records[1].visual.x > capture.records[0].visual.x);
  assert.ok(capture.records[1].visual.x < 4);
});

test('drawCursor snaps device-pixel coordinates to integers across bar, underline, and block slides', () => {
  for (const style of ['bar', 'underline', 'block']) {
    const f = fixture({ cursorStyle: style });
    const rawCoords = [];
    const origAdd = f.rectangle._addRectangleFloat.bind(f.rectangle);
    f.rectangle._addRectangleFloat = (attrs, offset, x, y, w, h, color) => {
      rawCoords.push({ x, y, w, h });
      return origAdd(attrs, offset, x, y, w, h, color);
    };
    f.adapter.setCursorStyle(style);
    f.renderer.renderRows(0, 2); // settle at (1, 0)
    f.active.cursorX = 4;
    f.active.cursorY = 1;
    f.renderer.renderRows(0, 2); // start diagonal slide
    for (const t of [7, 14, 21, 35, 49, 70]) {
      f.setTime(t);
      f.renderer.renderRows(0, 2);
      const raw = rawCoords.at(-1);
      assert.equal(Number.isInteger(raw.x), true, `${style} t=${t}: x ${raw.x} must be exact integer device px`);
      assert.equal(Number.isInteger(raw.y), true, `${style} t=${t}: y ${raw.y} must be exact integer device px`);
      const visual = f.adapter.snapshot().visual;
      assert.equal(raw.x, Math.round(visual.x * 10));
      if (style === 'block') {
        const scissor = f.scissorCalls.at(-1);
        assert.equal(scissor[0], raw.x, `block t=${t}: scissor x matches snapped rect x`);
        assert.equal(scissor[2], 10, `block t=${t}: scissor width matches 1-cell block width exactly`);
        assert.equal(scissor[3], 20, `block t=${t}: scissor height matches cell height exactly`);
      }
    }
    f.adapter.dispose();
  }
});

test('movement-aware blink hold suppresses mid-flight and post-move/typing blink-off while respecting idle, blur, and hide', () => {
  const f = fixture({ cursorStyle: 'bar' });
  f.terminal.options.cursorBlink = true;
  f.renderer._cursorBlinkStateManager = { value: { isCursorVisible: true } };

  // Initial settle at t=0 (no movement or typing yet): idle blink-off takes effect immediately.
  f.renderer.renderRows(0, 2);
  const drawsAtIdle = f.rectangleDraws.length;
  f.renderer._cursorBlinkStateManager.value.isCursorVisible = false;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, drawsAtIdle, 'idle steady-state blink-off suppresses cursor');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');

  // Turn blink back on and start a move at t=1000.
  f.setTime(1000);
  f.renderer._cursorBlinkStateManager.value.isCursorVisible = true;
  f.active.cursorX = 4;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, true);

  // Mid-flight at t=1040: blinkManager flips off, but active slide holds cursor visible.
  f.setTime(1040);
  f.renderer._cursorBlinkStateManager.value.isCursorVisible = false;
  const beforeMidFlight = f.rectangleDraws.length;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, beforeMidFlight + 1, 'mid-flight blink-off is suppressed');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base+rectangle');

  // Settled at t=1180 (< 220ms after move at 1000): post-move hold still suppresses blink-off.
  f.setTime(1180);
  const beforePostMove = f.rectangleDraws.length;
  f.renderer.renderRows(0, 2);
  assert.equal(f.adapter.motion.animating, false, 'slide settled by 180ms');
  assert.equal(f.rectangleDraws.length, beforePostMove + 1, 'post-movement 220ms hold keeps cursor lit');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base+rectangle');

  // Past 220ms idle at t=1225: steady-state blink-off resumes.
  f.setTime(1225);
  const beforeIdleOff = f.rectangleDraws.length;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, beforeIdleOff, 'blink-off resumes once 220ms move hold expires');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');

  // Typing hold (400ms): printable input at t=1500 holds cursor lit through 1899ms, then off at 1900ms.
  f.setTime(1500);
  f.adapter.noteInput('a');
  f.setTime(1850); // 350ms after typing (< 400ms)
  const beforeTypingHold = f.rectangleDraws.length;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, beforeTypingHold + 1, 'typing hold keeps cursor lit within 400ms');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base+rectangle');

  // Unfocused or DECTCEM-hidden MUST stay off even during an active typing hold.
  f.setTime(1860);
  f.renderer._coreBrowserService.isFocused = false;
  const beforeBlur = f.rectangleDraws.length;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, beforeBlur, 'unfocused terminal stays off during blink hold');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');
  f.renderer._coreBrowserService.isFocused = true;

  f.coreService.isCursorHidden = true;
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, beforeBlur, 'DECTCEM-hidden cursor stays off during blink hold');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');
  f.coreService.isCursorHidden = false;

  // Once 400ms typing hold expires (t=1905), idle blink-off takes effect cleanly.
  f.setTime(1905);
  f.renderer.renderRows(0, 2);
  assert.equal(f.rectangleDraws.length, beforeBlur, 'steady-state blink-off resumes after 400ms typing hold');
  assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');

  f.adapter.dispose();
});

test('blink-hold settle frame after hidden freeze schedules follow-up repaint to transition to base-only', () => {
  const rafQueue = [];
  const origRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  try {
    const f = fixture({ cursorStyle: 'bar' });
    f.terminal.options.cursorBlink = true;
    f.renderer._cursorBlinkStateManager = { value: { isCursorVisible: true } };

    // Initial settle at t=0, then move 1 -> 5 at t=100.
    f.renderer.renderRows(0, 2);
    f.setTime(100);
    f.active.cursorX = 5;
    f.renderer.renderRows(0, 2);
    assert.equal(f.adapter.motion.animating, true);
    assert.equal(rafQueue.length, 1);

    // Advance 20ms via queued continuation rAF, then freeze under ?25l from t=120..300.
    f.setTime(120);
    rafQueue.shift()();
    assert.equal(rafQueue.length, 1);
    f.coreService.isCursorHidden = true;
    rafQueue.shift()();
    assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');
    assert.equal(rafQueue.length, 0);

    // Re-show at t=300; blink-off flips false at t=350 while still animating.
    f.setTime(300);
    f.coreService.isCursorHidden = false;
    f.renderer.renderRows(0, 2);
    assert.equal(f.adapter.motion.animating, true);
    assert.equal(rafQueue.length, 1);

    f.setTime(350);
    f.renderer._cursorBlinkStateManager.value.isCursorVisible = false;
    rafQueue.shift()();
    assert.equal(f.adapter.snapshot().drawPassStatus, 'base+rectangle', 'still animating -> held lit');
    assert.equal(rafQueue.length, 1);

    // Settle frame at t=500 (500 - 100 = 400ms >= 220ms move hold): readCursor saw
    // animating=true so this frame draws lit, then motion.tick(500) settles.
    // The adapter MUST schedule a follow-up continuation so blink-off paints
    // immediately instead of staying stuck lit until the next 600ms blink tick.
    f.setTime(500);
    rafQueue.shift()();
    assert.equal(f.adapter.motion.animating, false, 'spring settled on this frame');
    assert.equal(f.adapter.snapshot().drawPassStatus, 'base+rectangle', 'settle frame itself painted lit');
    assert.equal(rafQueue.length, 1, 'follow-up continuation scheduled to clear lit cursor into blink-off');

    const beforeBlinkOff = f.rectangleDraws.length;
    f.setTime(507);
    rafQueue.shift()();
    assert.equal(f.rectangleDraws.length, beforeBlinkOff, 'follow-up pass does not draw cursor during blink-off');
    assert.equal(f.adapter.snapshot().drawPassStatus, 'base-only');
    assert.equal(rafQueue.length, 0, 'no further continuation queued once settled in blink-off');

    f.adapter.dispose();
  } finally {
    globalThis.requestAnimationFrame = origRaf;
  }
});
