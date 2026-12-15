// Targeted unit tests for single-rAF RenderDebouncer unification and the
// pure-continuation WebGL VBO replay fast-path (src/vendor/addon-webgl.js +
// src/renderer/xterm-smooth-cursor.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { SmoothCursorMotion } = require('../src/renderer/smooth-cursor-overlay.js');
const { createXtermWebglSmoothCursor } = require('../src/renderer/xterm-smooth-cursor.js');

// Load real vendored classes from src/vendor/addon-webgl.js and RenderDebouncer
// from src/vendor/xterm.js in isolated VM contexts using exact single-hit anchors.
const fake2dCtx = () => ({
  drawImage() {},
  clearRect() {},
  putImageData() {},
  fillRect() {},
  fillText() {},
  beginPath() {},
  rect() {},
  clip() {},
  createLinearGradient: () => ({ addColorStop() {} }),
  getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }),
});
const fakeDocument = {
  body: { contains: () => true },
  createElement: () => ({
    width: 0,
    height: 0,
    style: {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    getContext: () => fake2dCtx(),
  }),
};

function loadWebglInternals() {
  const raw = readFileSync(new URL('../src/vendor/addon-webgl.js', import.meta.url), 'utf8');
  const exposures = [
    ['t.GlyphRenderer = g;', 'globalThis.__ztermWebgl.GlyphRenderer = g;'],
    ['t.RectangleRenderer = f;', 'globalThis.__ztermWebgl.RectangleRenderer = f;'],
    ['t.WebglRenderer = C;', 'globalThis.__ztermWebgl.WebglRenderer = C; globalThis.__ztermWebgl.RenderModel = f.RenderModel;'],
    ['t.TextureAtlas = g;', 'globalThis.__ztermWebgl.TextureAtlas = g;'],
  ];
  let source = raw;
  for (const [anchor, injection] of exposures) {
    const hits = raw.split(anchor).length - 1;
    if (hits !== 1) throw new Error(`Expected 1 anchor hit for ${anchor}, found ${hits}`);
    source = source.replace(anchor, `${anchor}${injection}`);
  }
  const ctx = {
    console,
    document: fakeDocument,
    Float32Array,
    Uint8Array,
    Int32Array,
    Uint16Array,
    Uint32Array,
    Uint8ClampedArray,
  };
  vm.createContext(ctx);
  vm.runInContext(
    'var self = globalThis; var window = globalThis; var __ztermWebgl = {};' +
    'var navigator = { userAgent: "zterm-fastpath-tests", platform: "Win32" };',
    ctx,
  );
  vm.runInContext(source, ctx, { filename: 'addon-webgl.js' });
  return ctx.__ztermWebgl;
}

function loadRenderDebouncer() {
  const raw = readFileSync(new URL('../src/vendor/xterm.js', import.meta.url), 'utf8');
  const anchor = 't.RenderDebouncer = void 0, t.RenderDebouncer = class {';
  const hits = raw.split(anchor).length - 1;
  if (hits !== 1) throw new Error(`Expected 1 RenderDebouncer anchor, found ${hits}`);
  const start = raw.indexOf(anchor);
  // Extract the module factory body cleanly by injecting an export hook on RenderDebouncer.
  const injected = raw.replace(
    't.RenderDebouncer = void 0, t.RenderDebouncer = class {',
    't.RenderDebouncer = void 0, t.RenderDebouncer = globalThis.__ztermRenderDebouncer = class {',
  );
  const ctx = {
    console,
    document: fakeDocument,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    Float32Array,
    Uint8Array,
    Int32Array,
    Uint16Array,
    Uint32Array,
  };
  vm.createContext(ctx);
  vm.runInContext(
    'var self = globalThis; var window = globalThis; var __ztermRenderDebouncer = null;' +
    'var navigator = { userAgent: "zterm-fastpath-tests", platform: "Win32" };',
    ctx,
  );
  vm.runInContext(injected, ctx, { filename: 'xterm.js' });
  // Trigger module 6193 instantiation via creating a minimal Terminal? No, load directly:
  // TabbyXterm.Terminal creates RenderService only on open(), so inspect module constructor:
  if (typeof ctx.__ztermRenderDebouncer !== 'function') {
    // Fallback: instantiate the exact extracted class from the vendored bundle slice.
    const end = raw.indexOf('      3236:', start);
    const slice = raw.slice(start, end);
    const modCtx = { t: {} };
    vm.createContext(modCtx);
    vm.runInContext(slice.slice(0, slice.lastIndexOf('};') + 2), modCtx);
    return modCtx.t.RenderDebouncer;
  }
  return ctx.__ztermRenderDebouncer;
}

const { GlyphRenderer, RectangleRenderer, WebglRenderer, RenderModel, TextureAtlas } = loadWebglInternals();
const RenderDebouncer = loadRenderDebouncer();

// Recording WebGL2 context that distinguishes individual buffers and VAOs so
// tests can verify exactly which VBO received bufferData uploads.
function createRecordingGl(canvas) {
  let nextId = 1;
  let boundArrayBuffer = null;
  let boundVao = null;
  let contextLost = false;
  const bufferUploads = [];
  const draws = [];
  const texUploads = [];

  const gl = {
    canvas,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    TRIANGLE_STRIP: 0x0005,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    SCISSOR_TEST: 0x0c11,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_TEXTURE_SIZE: 0x0d33,
    isContextLost: () => contextLost,
    setContextLost(v) { contextLost = v; },
    getParameter(p) {
      if (p === gl.MAX_TEXTURE_IMAGE_UNITS) return 4;
      if (p === gl.MAX_TEXTURE_SIZE) return 4096;
      return 0;
    },
    createShader: () => ({ id: nextId++ }),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader() {},
    createProgram: () => ({ id: nextId++ }),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram() {},
    getUniformLocation: (_p, name) => ({ name }),
    createVertexArray: () => ({ kind: 'vao', id: nextId++ }),
    deleteVertexArray() {},
    bindVertexArray(vao) { boundVao = vao; },
    createBuffer: () => ({ kind: 'buffer', id: nextId++ }),
    deleteBuffer() {},
    bindBuffer(target, buf) {
      if (target === gl.ARRAY_BUFFER) boundArrayBuffer = buf;
    },
    bufferData(target, data, usage) {
      if (target === gl.ARRAY_BUFFER) {
        bufferUploads.push({
          buffer: boundArrayBuffer,
          vao: boundVao,
          byteLength: data?.byteLength ?? 0,
          length: data?.length ?? 0,
          usage,
        });
      }
    },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    useProgram() {},
    uniform1iv() {},
    uniformMatrix4fv() {},
    uniform2f() {},
    viewport() {},
    createTexture: () => ({ kind: 'tex', id: nextId++ }),
    deleteTexture() {},
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    texImage2D() { texUploads.push(1); },
    generateMipmap() {},
    enable() {},
    disable() {},
    blendFunc() {},
    scissor() {},
    drawElementsInstanced(_mode, _count, _type, _offset, primcount) {
      draws.push({ vao: boundVao, primcount });
    },
  };
  return { gl, bufferUploads, draws, texUploads };
}

function createRealWebglHarness({ cols = 12, rows = 4, cursorStyle = 'bar', renderScope = 'cursor' } = {}) {
  let time = 0;
  const rafQueue = [];
  let nextRafId = 1;
  const cancelledRafs = [];
  const win = {
    document: fakeDocument,
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb, cancelled: false });
      return id;
    },
    cancelAnimationFrame(id) {
      cancelledRafs.push(id);
      const entry = rafQueue.find(r => r.id === id);
      if (entry) entry.cancelled = true;
    },
  };

  const canvas = { width: cols * 10, height: rows * 20, style: {} };
  const { gl, bufferUploads, draws, texUploads } = createRecordingGl(canvas);
  const dimensions = {
    device: {
      cell: { width: 10, height: 20 },
      char: { width: 10, height: 20, top: 0, left: 0 },
      canvas: { width: cols * 10, height: rows * 20 },
    },
    css: {
      cell: { width: 10, height: 20 },
      canvas: { width: cols * 10, height: rows * 20 },
    },
  };

  // Backing cell grid for buffer reads.
  const grid = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, (_, x) => ({
      code: x < 4 ? 65 + x : 0,
      chars: x < 4 ? String.fromCharCode(65 + x) : '',
      width: 1,
      fg: 0,
      bg: 0,
      ext: 0,
    })),
  );

  const workCell = {
    _c: '',
    _code: 0,
    _w: 1,
    fg: 0,
    bg: 0,
    extended: { ext: 0 },
    getCode() { return this._code; },
    getChars() { return this._c; },
    getWidth() { return this._w; },
  };

  const active = {
    type: 'normal',
    baseY: 0,
    viewportY: 0,
    cursorX: 0,
    cursorY: 0,
    getLine(absRow) {
      const row = grid[absRow] || grid[0];
      return {
        getCell(col) {
          const cell = row[col] || { width: 1, chars: '' };
          return { getWidth: () => cell.width, getChars: () => cell.chars };
        },
        loadCell(col, out) {
          const cell = row[col] || { code: 0, chars: '', width: 1, fg: 0, bg: 0, ext: 0 };
          out._code = cell.code;
          out._c = cell.chars;
          out._w = cell.width;
          out.fg = cell.fg;
          out.bg = cell.bg;
          out.extended.ext = cell.ext;
        },
      };
    },
  };

  const colorListeners = [];
  const themeService = {
    colors: {
      background: { rgba: 0x1a1b26ff },
      foreground: { rgba: 0xc0caf5ff },
      cursor: { rgba: 0xffffffff },
      cursorAccent: { rgba: 0x1a1b26ff },
      ansi: Array.from({ length: 256 }, () => ({ rgba: 0xffffffff })),
    },
    onChangeColors(fn) {
      colorListeners.push(fn);
      return { dispose() {} };
    },
  };

  const coreService = { isCursorInitialized: true, isCursorHidden: false };
  const coreBrowserService = { isFocused: true, dpr: 1, window: win };
  const scrollListeners = [];
  const resizeListeners = [];

  const terminal = {
    cols,
    rows,
    options: { cursorWidth: 1, cursorStyle },
    buffer: { active },
    element: {
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => ({ contains: c => c === canvas, querySelectorAll: () => [canvas] }),
      querySelectorAll: () => [],
    },
    onScroll(cb) { scrollListeners.push(cb); return { dispose() {} }; },
    onResize(cb) { resizeListeners.push(cb); return { dispose() {} }; },
    _core: {
      cols,
      rows,
      screenElement: { style: {} },
      options: { cursorStyle, cursorWidth: 1, cursorInactiveStyle: 'outline' },
      buffers: { active },
      buffer: {
        get ydisp() { return active.viewportY; },
        get ybase() { return active.baseY; },
        lines: { get: absRow => active.getLine(absRow) },
      },
      _renderService: null,
    },
  };

  // Real GlyphRenderer, RectangleRenderer, TextureAtlas, RenderModel, WebglRenderer.
  const unicodeService = { wcwidth: () => 1, getStringCellWidth: s => s.length };
  const atlas = new TextureAtlas(fakeDocument, {
    deviceCellWidth: 10,
    deviceCellHeight: 20,
    deviceCharWidth: 10,
    deviceCharHeight: 20,
    devicePixelRatio: 1,
    fontSize: 12,
    allowTransparency: false,
  }, unicodeService);
  // Stub rasterization to return deterministic glyph descriptors without real 2D canvas pixels.
  atlas.getRasterizedGlyph = () => ({
    texturePage: 0,
    texturePosition: { x: 1, y: 1 },
    texturePositionClipSpace: { x: 0.01, y: 0.01 },
    size: { x: 10, y: 20 },
    sizeClipSpace: { x: 0.02, y: 0.04 },
    offset: { x: 0, y: 0 },
  });
  atlas.getRasterizedGlyphCombinedChar = atlas.getRasterizedGlyph;

  const glyphRenderer = new GlyphRenderer(terminal, gl, dimensions);
  glyphRenderer.setAtlas(atlas);
  const rectRenderer = new RectangleRenderer(terminal, gl, dimensions, themeService);
  rectRenderer.handleResize();

  const model = new RenderModel();
  model.resize(cols, rows);
  const renderer = Object.create(WebglRenderer.prototype);
  const redrawListeners = [];
  Object.assign(renderer, {
    _terminal: terminal,
    _core: terminal._core,
    _gl: gl,
    _canvas: canvas,
    _isAttached: true,
    _baseDirty: true,
    _devicePixelRatio: 1,
    _renderLayers: [],
    _model: model,
    _workCell: workCell,
    _coreService: coreService,
    _coreBrowserService: coreBrowserService,
    _themeService: themeService,
    _charSizeService: { width: 10, height: 20 },
    _optionsService: { rawOptions: { lineHeight: 1, letterSpacing: 0 } },
    _characterJoinerService: { getJoinedCharacters: () => [] },
    _cellColorResolver: {
      result: { bg: 0, fg: 0, ext: 0 },
      resolve(cell) {
        this.result.bg = cell.bg;
        this.result.fg = cell.fg;
        this.result.ext = cell.extended.ext;
      },
    },
    _charAtlas: atlas,
    _glyphRenderer: { value: glyphRenderer },
    _rectangleRenderer: { value: rectRenderer },
    _cursorBlinkStateManager: { value: null },
    _onRequestRedraw: {
      fire(ev) { for (const fn of redrawListeners) fn(ev); },
    },
    dimensions,
  });
  // Keep _refreshCharAtlas safe without global texture atlas cache side effects.
  renderer._refreshCharAtlas = function () {
    this._baseDirty = true;
    this._glyphRenderer.value?.setAtlas(this._charAtlas);
  };

  let updateModelCalls = 0;
  const realUpdateModel = WebglRenderer.prototype._updateModel;
  renderer._updateModel = function (s, e) {
    updateModelCalls += 1;
    return realUpdateModel.call(this, s, e);
  };

  // Mirror real vendored RenderService (vendor/xterm.js:2352-2387) with the real RenderDebouncer.
  const renderRowsLog = [];
  const renderService = {
    _rowCount: rows,
    _isPaused: false,
    _needsFullRefresh: false,
    _isNextRenderRedrawOnly: true,
    _renderer: { value: renderer },
    _renderDebouncer: null,
    refreshRows(start, end, isRedrawOnly = false) {
      if (this._isPaused) {
        this._needsFullRefresh = true;
      } else {
        if (!isRedrawOnly) this._isNextRenderRedrawOnly = false;
        this._renderDebouncer.refresh(start, end, this._rowCount);
      }
    },
    _renderRows(start, end) {
      if (!this._renderer.value) return;
      start = Math.min(start, this._rowCount - 1);
      end = Math.min(end, this._rowCount - 1);
      renderRowsLog.push({ start, end, redrawOnly: this._isNextRenderRedrawOnly });
      this._renderer.value.renderRows(start, end);
      this._isNextRenderRedrawOnly = true;
    },
  };
  renderService._renderDebouncer = new RenderDebouncer(
    (s, e) => renderService._renderRows(s, e),
    coreBrowserService,
  );
  redrawListeners.push(ev => renderService.refreshRows(ev.start, ev.end, true));
  terminal._core._renderService = renderService;

  const adapter = createXtermWebglSmoothCursor({
    terminal,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
    cursorStyle,
    renderScope,
    now: () => time,
  });

  function drainNextVsync() {
    // WebView2 runs all rAFs queued prior to this vsync in a single snapshot turn.
    const batch = rafQueue.splice(0, rafQueue.length);
    let ran = 0;
    for (const entry of batch) {
      if (entry.cancelled) continue;
      entry.cb();
      ran += 1;
    }
    return ran;
  }

  function countUploadsFor(buf) {
    return bufferUploads.filter(u => u.buffer === buf).length;
  }

  return {
    adapter,
    terminal,
    renderer,
    glyphRenderer,
    rectRenderer,
    renderService,
    atlas,
    active,
    grid,
    gl,
    coreService,
    coreBrowserService,
    rafQueue,
    cancelledRafs,
    renderRowsLog,
    bufferUploads,
    draws,
    texUploads,
    countUploadsFor,
    getUpdateModelCalls: () => updateModelCalls,
    setTime(t) { time = t; },
    drainNextVsync,
    fireScroll() { for (const cb of scrollListeners) cb(); },
    fireResize() { for (const cb of resizeListeners) cb(); },
    fireColorChange() { for (const cb of colorListeners) cb(themeService.colors); },
  };
}

test('RenderDebouncer unification produces 0 double-draws when term.write and cursor continuation coincide', () => {
  const h = createRealWebglHarness({ cursorStyle: 'bar', renderScope: 'cursor' });
  try {
    // Frame 0: initial settle.
    h.renderService.refreshRows(0, 3, false);
    assert.equal(h.drainNextVsync(), 1);
    assert.equal(h.renderRowsLog.length, 1);

    // Frame 1: cursor moves 0 -> 3 -> starts 90ms slide -> schedules continuation via RenderDebouncer.
    h.active.cursorX = 3;
    h.renderService.refreshRows(0, 0, false);
    assert.equal(h.rafQueue.length, 1);
    h.setTime(10);
    assert.equal(h.drainNextVsync(), 1);
    assert.equal(h.adapter.motion.animating, true);
    assert.equal(h.rafQueue.length, 1, 'continuation queued exactly 1 rAF on RenderDebouncer');

    // Mid-frame: PTY write dirties rows 2..3 and parsed() calls scheduleContinuation().
    h.grid[2][0].code = 90;
    h.grid[2][0].chars = 'Z';
    h.renderService.refreshRows(2, 3, false);
    h.adapter.softwareCaretPort.enqueued(1);
    h.adapter.softwareCaretPort.parsed(1);

    // Must still have ONLY 1 queued rAF for the next vsync (zero dual-rAF!).
    assert.equal(h.rafQueue.length, 1, 'term.write + continuation coalesce into 1 single rAF');

    const logBefore = h.renderRowsLog.length;
    const baseBefore = h.adapter.snapshot().counters.baseDrawPasses;
    const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;
    const updateBefore = h.getUpdateModelCalls();
    h.setTime(24);
    assert.equal(h.drainNextVsync(), 1, 'exactly 1 rAF runs on the vsync');

    // Exactly ONE renderRows pass ran, with the coalesced union range [0, 3], and full _updateModel ran.
    assert.equal(h.renderRowsLog.length - logBefore, 1, 'zero double-draws in the same vsync turn');
    assert.equal(h.adapter.snapshot().counters.baseDrawPasses - baseBefore, 1);
    assert.deepEqual(h.renderRowsLog.at(-1), { start: 0, end: 3, redrawOnly: false });
    assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, cachedBefore,
      'coalesced dirty write must not use cached base fast-path');
    assert.ok(h.getUpdateModelCalls() > updateBefore, 'dirty write executed _updateModel');
  } finally {
    h.adapter.dispose();
  }
});

test('RenderDebouncer unification respects _isPaused occlusion and dispose never cancels dirty text refreshes', () => {
  const h = createRealWebglHarness({ cursorStyle: 'bar', renderScope: 'cursor' });
  try {
    h.renderService.refreshRows(0, 3, false);
    h.drainNextVsync();

    // Occluded terminal: _isPaused = true prevents queuing rAFs and marks _needsFullRefresh.
    h.renderService._isPaused = true;
    h.active.cursorX = 3;
    h.renderer.renderRows(0, 0);
    assert.equal(h.adapter.motion.animating, true);
    assert.equal(h.rafQueue.length, 0, 'paused RenderService queues zero rAFs');
    assert.equal(h.renderService._needsFullRefresh, true);

    // Unpause, queue a dirty text refresh in RenderDebouncer, then dispose adapter.
    h.renderService._isPaused = false;
    h.renderService.refreshRows(1, 2, false);
    assert.equal(h.rafQueue.length, 1);
    const dirtyRafId = h.rafQueue[0].id;
    h.adapter.dispose();
    assert.equal(h.cancelledRafs.includes(dirtyRafId), false,
      'dispose must never cancel pending dirty text refreshes in RenderDebouncer');
    assert.equal(h.drainNextVsync(), 1, 'dirty text refresh still delivers after adapter disposal');
  } finally {
    h.adapter.dispose();
  }
});

test('pure-continuation frames skip _updateModel and glyph/background VBO uploads for bar and block cursors', () => {
  for (const cursorStyle of ['bar', 'block']) {
    const h = createRealWebglHarness({ cursorStyle, renderScope: 'cursor' });
    try {
      // Frame 0: initial full render.
      h.renderService.refreshRows(0, 3, false);
      h.drainNextVsync();

      // Frame 1: move cursor 0 -> 4 (dirty refresh).
      h.active.cursorX = 4;
      h.renderService.refreshRows(0, 0, false);
      h.setTime(10);
      h.drainNextVsync();
      assert.equal(h.adapter.motion.animating, true, `${cursorStyle}: slide active`);
      assert.equal(h.rafQueue.length, 1, `${cursorStyle}: continuation queued`);

      const glyphVbo = h.glyphRenderer._attributesBuffer;
      const bgVbo = h.rectRenderer._attributesBuffer;
      const transientGlyphVbo = h.glyphRenderer._transientAttributesBuffer;
      const cursorRectVbo = h.rectRenderer._cursorAttributesBuffer;

      const updateBefore = h.getUpdateModelCalls();
      const glyphUploadsBefore = h.countUploadsFor(glyphVbo);
      const bgUploadsBefore = h.countUploadsFor(bgVbo);
      const drawsBefore = h.draws.length;
      const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;

      // Frame 2 & Frame 3: pure cursor continuations (no dirty rows, no invalidations).
      h.setTime(24);
      assert.equal(h.drainNextVsync(), 1);
      h.setTime(38);
      assert.equal(h.drainNextVsync(), 1);

      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses - cachedBefore, 2,
        `${cursorStyle}: both pure continuations hit cached base replay`);
      assert.equal(h.getUpdateModelCalls(), updateBefore,
        `${cursorStyle}: pure continuation skips _updateModel`);
      assert.equal(h.countUploadsFor(glyphVbo), glyphUploadsBefore,
        `${cursorStyle}: pure continuation skips full glyph VBO bufferData re-upload`);
      assert.equal(h.countUploadsFor(bgVbo), bgUploadsBefore,
        `${cursorStyle}: pure continuation skips background VBO bufferData re-upload`);
      assert.ok(h.countUploadsFor(cursorRectVbo) >= 2,
        `${cursorStyle}: cursor rectangle still uploads via dedicated cursor VBO`);
      if (cursorStyle === 'block') {
        assert.ok(h.countUploadsFor(transientGlyphVbo) >= 2,
          'block glyph inversion uploads via dedicated transient VBO without clobbering base VBO');
      }
      // Every frame still issues drawElementsInstanced for backgrounds + glyphs + cursor
      // (preserving preserveDrawingBuffer: false and single-canvas atomicity).
      assert.ok(h.draws.length - drawsBefore >= 6,
        `${cursorStyle}: backgrounds, glyphs, and cursor still draw every frame`);
      assert.equal(h.adapter.snapshot().surface.baseCanvasIsCursorCanvas, true);
    } finally {
      h.adapter.dispose();
    }
  }
});

for (const trigger of [
  'dirty-row',
  'parsed-chunk',
  'scroll',
  'selection',
  'resize',
  'atlas-layout-bump',
  'context-loss',
  'context-restore',
  'theme-change',
  'focus-blur',
  'software-caret-restore',
]) {
  test(`pure-continuation invalidation: ${trigger} forces full base render and VBO upload`, () => {
    const h = createRealWebglHarness({ cursorStyle: 'bar', renderScope: 'cursor' });
    try {
      // Prime clean base + start slide so a pure continuation is armed.
      h.renderService.refreshRows(0, 3, false);
      h.drainNextVsync();
      h.active.cursorX = 4;
      h.renderService.refreshRows(0, 0, false);
      h.setTime(10);
      h.drainNextVsync();
      assert.equal(h.adapter.motion.animating, true);
      assert.equal(h.rafQueue.length, 1);

      // Verify fast-path works before the invalidation (positive control).
      h.setTime(20);
      h.drainNextVsync();
      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, 1);
      assert.equal(h.rafQueue.length, 1);

      const glyphVbo = h.glyphRenderer._attributesBuffer;
      const bgVbo = h.rectRenderer._attributesBuffer;
      const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;
      const updateBefore = h.getUpdateModelCalls();
      const glyphUploadsBefore = h.countUploadsFor(glyphVbo);
      const bgUploadsBefore = h.countUploadsFor(bgVbo);

      if (trigger === 'dirty-row') {
        h.grid[1][0].code = 88;
        h.grid[1][0].chars = 'X';
        h.grid[1][0].bg = 0x03224466;
        h.renderService.refreshRows(1, 1, false);
      } else if (trigger === 'parsed-chunk') {
        h.grid[1][1].code = 89;
        h.grid[1][1].chars = 'Y';
        h.adapter.softwareCaretPort.enqueued(1);
        h.adapter.softwareCaretPort.parsed(1);
      } else if (trigger === 'scroll') {
        h.active.viewportY = 1;
        h.grid[1][0].code = 83;
        h.grid[1][0].chars = 'S';
        h.fireScroll();
      } else if (trigger === 'selection') {
        h.renderer.handleSelectionChanged([0, 0], [3, 0], false);
        // Simulate selection mutating cell color on the next _updateModel.
        h.grid[0][0].bg = 0x03112233;
      } else if (trigger === 'resize') {
        h.renderer.handleResize(h.terminal.cols, h.terminal.rows);
        h.fireResize();
      } else if (trigger === 'atlas-layout-bump') {
        h.atlas.pages[0].currentRow.y = 1;
        h.atlas.clearTexture();
        assert.equal(h.glyphRenderer.atlasLayoutVersionDelta(), 1);
      } else if (trigger === 'context-loss') {
        h.gl.setContextLost(true);
        // Force a cell diff so once renderRows runs we verify full path (even when lost).
        h.grid[0][0].code = 75;
        h.grid[0][0].chars = 'K';
      } else if (trigger === 'context-restore') {
        // Simulate webglcontextrestored replacing the sub-renderers on the same WebglRenderer.
        const freshGlyph = new GlyphRenderer(h.terminal, h.gl, h.renderer.dimensions);
        freshGlyph.setAtlas(h.atlas);
        const freshRect = new RectangleRenderer(h.terminal, h.gl, h.renderer.dimensions, h.renderer._themeService);
        freshRect.handleResize();
        h.renderer._glyphRenderer.value = freshGlyph;
        h.renderer._rectangleRenderer.value = freshRect;
        h.renderer._requestRedrawViewport();
      } else if (trigger === 'theme-change') {
        h.renderer._handleColorChange();
        h.fireColorChange();
      } else if (trigger === 'focus-blur') {
        h.renderer.handleFocus();
        h.grid[0][0].code = 70;
        h.grid[0][0].chars = 'F';
      } else if (trigger === 'software-caret-restore') {
        // Engage a trusted reverse-video software caret at (2, 0).
        const INVERSE_ATTR_FLAG = 0x04000000;
        h.grid[0][2].fg = INVERSE_ATTR_FLAG;
        h.grid[0][2].bg = 0;
        h.coreService.isCursorHidden = true;
        const p = h.adapter.softwareCaretPort;
        p.candidate({ x: 2, y: 0, char: 'C', width: 1, style: 'reverse', chunkSeq: 1 });
        p.parsed(1);
        p.candidate({ x: 2, y: 0, char: 'C', width: 1, style: 'reverse', chunkSeq: 2 });
        p.parsed(2);
        assert.equal(h.adapter.snapshot().caretOwnership.active, true);
      }

      h.setTime(35);
      h.drainNextVsync();

      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, cachedBefore,
        `${trigger}: cached base fast-path must NOT run`);
      assert.ok(h.getUpdateModelCalls() > updateBefore,
        `${trigger}: full _updateModel must run`);
      const activeGlyphVbo = h.renderer._glyphRenderer.value._attributesBuffer;
      const expectedBefore = activeGlyphVbo === glyphVbo ? glyphUploadsBefore : 0;
      assert.ok(h.countUploadsFor(activeGlyphVbo) > expectedBefore,
        `${trigger}: glyph VBO must re-upload`);
      if (trigger === 'dirty-row' || trigger === 'theme-change') {
        assert.ok(h.countUploadsFor(bgVbo) > bgUploadsBefore,
          `${trigger}: background VBO must re-upload`);
      }
      if (trigger === 'atlas-layout-bump') {
        assert.equal(h.glyphRenderer.atlasLayoutVersionDelta(), 0,
          'fallback renderRows observed and confirmed the atlas layout version bump');
      }
    } finally {
      h.adapter.dispose();
    }
  });
}

test('non-pure transitions (setRenderScope full / setEnabled false) widen a queued cursor-scope RenderDebouncer range', () => {
  for (const action of ['setRenderScope-full', 'setEnabled-false']) {
    const h = createRealWebglHarness({ cols: 12, rows: 6, cursorStyle: 'bar', renderScope: 'cursor' });
    try {
      // Frame 0: settle at row 0.
      h.renderService.refreshRows(0, 5, false);
      h.drainNextVsync();

      // Frame 1: move horizontally on row 0 -> queues pure cursor-scope continuation [0, 1].
      h.active.cursorX = 4;
      h.renderService.refreshRows(0, 0, false);
      h.setTime(10);
      h.drainNextVsync();
      assert.equal(h.adapter.motion.animating, true);
      assert.equal(h.rafQueue.length, 1);
      assert.equal(h.renderService._renderDebouncer._rowStart, 0);
      assert.equal(h.renderService._renderDebouncer._rowEnd, 1);
      assert.equal(h.renderService._isNextRenderRedrawOnly, true);

      // Before the queued rAF fires, trigger a non-pure transition.
      const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;
      const updateBefore = h.getUpdateModelCalls();
      if (action === 'setRenderScope-full') {
        h.adapter.setRenderScope('full');
      } else {
        // Move cursor onto row 4 as well to verify disabling repaints the whole viewport.
        h.active.cursorY = 4;
        h.adapter.setEnabled(false);
      }

      // Must reuse the single queued rAF (0 extra rAFs), widen range to [0, 5], and clear redrawOnly.
      assert.equal(h.rafQueue.length, 1, `${action}: reuses existing single rAF with 0 double-draws`);
      assert.equal(h.renderService._isNextRenderRedrawOnly, false, `${action}: clears _isNextRenderRedrawOnly`);

      const logBefore = h.renderRowsLog.length;
      h.setTime(24);
      assert.equal(h.drainNextVsync(), 1);
      assert.equal(h.renderRowsLog.length - logBefore, 1, `${action}: exactly 1 draw pass`);
      assert.deepEqual(h.renderRowsLog.at(-1), { start: 0, end: 5, redrawOnly: false },
        `${action}: expanded RenderDebouncer range to full viewport [0, 5]`);
      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, cachedBefore,
        `${action}: bypassed cached base replay`);
      assert.ok(h.getUpdateModelCalls() > updateBefore, `${action}: executed full _updateModel`);
    } finally {
      h.adapter.dispose();
    }
  }
});

test('async WriteBuffer interleaving: frame between enqueued+refreshRows and parsed runs full base render, then resumes cached replay', () => {
  const h = createRealWebglHarness({ cols: 12, rows: 5, cursorStyle: 'bar', renderScope: 'cursor' });
  try {
    // Frame 0: initial full render, then start a smooth slide 0 -> 5.
    h.renderService.refreshRows(0, 4, false);
    h.drainNextVsync();
    h.active.cursorX = 5;
    h.renderService.refreshRows(0, 0, false);
    h.setTime(10);
    h.drainNextVsync();
    assert.equal(h.adapter.motion.animating, true);

    // Positive control: pure continuation before WriteBuffer output hits cached base.
    h.setTime(17);
    h.drainNextVsync();
    assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, 1);

    const glyphVbo = h.glyphRenderer._attributesBuffer;
    const bgVbo = h.rectRenderer._attributesBuffer;
    const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;
    const updateBefore = h.getUpdateModelCalls();
    const glyphUploadsBefore = h.countUploadsFor(glyphVbo);
    const bgUploadsBefore = h.countUploadsFor(bgVbo);

    // Interleaved WriteBuffer window: chunk enqueued and dirty rows refreshed
    // BEFORE parsed(1) callback fires (explicitly verifying _isNextRenderRedrawOnly
    // independently forces full base render without waiting for parsed()).
    h.adapter.softwareCaretPort.enqueued(1);
    h.grid[2][0].code = 77;
    h.grid[2][0].chars = 'M';
    h.grid[2][0].bg = 0x03335577;
    h.renderService.refreshRows(2, 3, false);
    assert.equal(h.rafQueue.length, 1, 'dirty refresh coalesces with queued continuation into 1 rAF');

    h.setTime(24);
    assert.equal(h.drainNextVsync(), 1);
    assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, cachedBefore,
      'interleaved dirty frame before parsed() must not reuse cached base');
    assert.ok(h.getUpdateModelCalls() > updateBefore, 'interleaved frame ran _updateModel');
    assert.ok(h.countUploadsFor(glyphVbo) > glyphUploadsBefore, 'interleaved frame re-uploaded glyph VBO');
    assert.ok(h.countUploadsFor(bgVbo) > bgUploadsBefore, 'interleaved frame re-uploaded background VBO');

    // Now parsed(1) completes asynchronously -> triggers full base pass, after which
    // subsequent pure continuations cleanly resume cached VBO replay.
    h.adapter.softwareCaretPort.parsed(1);
    h.setTime(31);
    assert.equal(h.drainNextVsync(), 1);
    assert.equal(h.adapter.motion.animating, true);

    const cachedAfterParsed = h.adapter.snapshot().counters.cachedBaseDrawPasses;
    const updatesAfterParsed = h.getUpdateModelCalls();
    const glyphAfterParsed = h.countUploadsFor(glyphVbo);
    const bgAfterParsed = h.countUploadsFor(bgVbo);

    h.setTime(38);
    assert.equal(h.drainNextVsync(), 1);
    assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, cachedAfterParsed + 1,
      'pure continuation resumes cached replay once parsed frame completes');
    assert.equal(h.getUpdateModelCalls(), updatesAfterParsed, '0 _updateModel on resumed cached replay');
    assert.equal(h.countUploadsFor(glyphVbo), glyphAfterParsed, '0 glyph VBO uploads on resumed cached replay');
    assert.equal(h.countUploadsFor(bgVbo), bgAfterParsed, '0 bg VBO uploads on resumed cached replay');
  } finally {
    h.adapter.dispose();
  }
});

test('cursor-scope vertical slide replays cleanly from cached VBO across row transitions with zero stale-row fallback draws', () => {
  const h = createRealWebglHarness({ cols: 12, rows: 5, cursorStyle: 'block', renderScope: 'cursor' });
  try {
    h.renderService.refreshRows(0, 4, false);
    h.drainNextVsync();

    // Retarget vertically across 2 rows (y: 0 -> 2).
    h.active.cursorY = 2;
    h.renderService.refreshRows(0, 2, false);
    h.setTime(10);
    h.drainNextVsync();
    assert.equal(h.adapter.motion.animating, true);

    const glyphVbo = h.glyphRenderer._attributesBuffer;
    const bgVbo = h.rectRenderer._attributesBuffer;
    const updateBefore = h.getUpdateModelCalls();
    const glyphUploadsBefore = h.countUploadsFor(glyphVbo);
    const bgUploadsBefore = h.countUploadsFor(bgVbo);
    const observedRows = new Set();

    // Pump 5 continuation frames across row boundaries (0 -> 1 -> 2).
    let steps = 0;
    for (const t of [17, 25, 35, 50, 75]) {
      const baseBefore = h.adapter.snapshot().counters.baseDrawPasses;
      const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;
      h.setTime(t);
      assert.equal(h.drainNextVsync(), 1);
      assert.equal(h.adapter.snapshot().counters.baseDrawPasses - baseBefore, 1,
        `t=${t}: exactly 1 base pass (no extra stale-row originalRenderRows draw)`);
      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses - cachedBefore, 1,
        `t=${t}: vertical-slide continuation hit cached replay`);
      observedRows.add(Math.floor(h.adapter.snapshot().visual.y));
      steps += 1;
      if (!h.adapter.motion.animating) break;
    }
    assert.ok(steps >= 3 && observedRows.size >= 2, 'vertical slide spanned multiple rows during cached replay');
    assert.equal(h.getUpdateModelCalls(), updateBefore, 'zero _updateModel calls across vertical slide continuations');
    assert.equal(h.countUploadsFor(glyphVbo), glyphUploadsBefore, 'zero base glyph VBO uploads');
    assert.equal(h.countUploadsFor(bgVbo), bgUploadsBefore, 'zero background VBO uploads');
  } finally {
    h.adapter.dispose();
  }
});

for (const mode of ['alternate-buffer-switch', 'same-type-buffer-swap']) {
  test(`bufferSame invalidation: ${mode} falls back to full render even when _baseDirty stays false`, () => {
    const h = createRealWebglHarness({ cols: 12, rows: 4, cursorStyle: 'bar', renderScope: 'cursor' });
    try {
      // Prime clean base and start a slide so a pure continuation is queued.
      h.renderService.refreshRows(0, 3, false);
      h.drainNextVsync();
      h.active.cursorX = 4;
      h.renderService.refreshRows(0, 0, false);
      h.setTime(10);
      h.drainNextVsync();
      assert.equal(h.adapter.motion.animating, true);

      // Positive control: cached replay works before the buffer identity switches.
      h.setTime(18);
      h.drainNextVsync();
      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, 1);
      assert.equal(h.renderer._baseDirty, false, 'precondition: renderer _baseDirty is false');
      assert.equal(h.rafQueue.length, 1);

      const glyphVbo = h.glyphRenderer._attributesBuffer;
      const cachedBefore = h.adapter.snapshot().counters.cachedBaseDrawPasses;
      const updateBefore = h.getUpdateModelCalls();
      const glyphUploadsBefore = h.countUploadsFor(glyphVbo);

      // Mutate backing cell so _updateModel produces a VBO diff, then swap buffer.active
      // identity WITHOUT marking renderer._baseDirty or calling refreshRows(false).
      h.grid[0][0].code = 90;
      h.grid[0][0].chars = 'Z';
      const replacementBuffer = {
        ...h.active,
        type: mode === 'alternate-buffer-switch' ? 'alternate' : h.active.type,
      };
      h.terminal.buffer.active = replacementBuffer;
      h.terminal._core.buffers.active = replacementBuffer;
      assert.equal(h.renderer._baseDirty, false, 'renderer._baseDirty stayed false across buffer identity swap');

      h.setTime(28);
      assert.equal(h.drainNextVsync(), 1);
      assert.equal(h.adapter.snapshot().counters.cachedBaseDrawPasses, cachedBefore,
        `${mode}: bufferSame must reject cached replay`);
      assert.ok(h.getUpdateModelCalls() > updateBefore, `${mode}: full _updateModel ran`);
      assert.ok(h.countUploadsFor(glyphVbo) > glyphUploadsBefore, `${mode}: glyph VBO re-uploaded`);
    } finally {
      h.adapter.dispose();
    }
  });
}

test('cursorDrawable() respects movement-aware blink hold during clearSoftwareVisual stale-row repaint', () => {
  const h = createRealWebglHarness({ cols: 12, rows: 4, cursorStyle: 'bar', renderScope: 'cursor' });
  try {
    const blinkManager = { isCursorVisible: true };
    h.terminal.options.cursorBlink = true;
    h.renderer._cursorBlinkStateManager = { value: blinkManager };

    const hiddenDuringUpdateModel = [];
    const origUpdateModel = h.renderer._updateModel.bind(h.renderer);
    h.renderer._updateModel = function (start, end) {
      hiddenDuringUpdateModel.push(h.coreService.isCursorHidden);
      return origUpdateModel(start, end);
    };

    const INVERSE_ATTR_FLAG = 0x04000000;
    const engageSoftwareCaret = (col, seqBase, atMs) => {
      h.grid[0][col].fg = INVERSE_ATTR_FLAG;
      h.grid[0][col].bg = 0;
      h.coreService.isCursorHidden = true;
      const p = h.adapter.softwareCaretPort;
      p.candidate({ x: col, y: 0, char: h.grid[0][col].chars, width: 1, style: 'reverse', chunkSeq: seqBase });
      p.parsed(seqBase);
      p.candidate({ x: col, y: 0, char: h.grid[0][col].chars, width: 1, style: 'reverse', chunkSeq: seqBase + 1 });
      p.parsed(seqBase + 1);
      h.setTime(atMs);
      h.renderService.refreshRows(0, 3, false);
      h.drainNextVsync();
      assert.equal(h.adapter.snapshot().caretOwnership.active, true);
    };

    // Part A: engage software caret at (2, 0), then slide to (3, 0) at t=10 so
    // motion.animating and the 220ms move blink hold are active.
    engageSoftwareCaret(2, 1, 0);
    h.grid[0][2].fg = 0;
    h.grid[0][3].fg = INVERSE_ATTR_FLAG;
    h.grid[0][3].bg = 0;
    h.adapter.softwareCaretPort.candidate({ x: 3, y: 0, char: 'D', width: 1, style: 'reverse', chunkSeq: 3 });
    h.adapter.softwareCaretPort.parsed(3);
    h.setTime(10);
    h.renderService.refreshRows(0, 0, false);
    h.drainNextVsync();
    assert.equal(h.adapter.motion.animating, true);

    // Protocol cursor becomes visible while blink manager is OFF, still inside active blink hold.
    // Revoking software ownership triggers clearSoftwareVisual() -> currentlyOwnsCursor() ->
    // cursorDrawable(). Because blink hold is active, cursorDrawable() must return true so
    // clearSoftwareVisual() suppresses coreService.isCursorHidden during originalRenderRows.
    blinkManager.isCursorVisible = false;
    h.coreService.isCursorHidden = false;
    h.setTime(30);
    hiddenDuringUpdateModel.length = 0;
    h.adapter.softwareCaretPort.invalidate('session-reset');
    assert.ok(hiddenDuringUpdateModel.length >= 1, 'clearSoftwareVisual repainted stale row via originalRenderRows');
    assert.equal(hiddenDuringUpdateModel[0], true,
      'cursorDrawable() kept cursor owned under active blink hold (suppressing native flash during stale-row clear)');
    assert.equal(h.coreService.isCursorHidden, false, 'clearSoftwareVisual restored coreService.isCursorHidden');

    // Part B (negative control): once idle past the 220ms move hold with blink OFF,
    // cursorDrawable() must return false so clearSoftwareVisual() does not suppress.
    blinkManager.isCursorVisible = true;
    engageSoftwareCaret(2, 10, 400);
    assert.equal(h.adapter.motion.animating, false, 'software caret settled without active slide');
    blinkManager.isCursorVisible = false;
    h.coreService.isCursorHidden = false;
    h.setTime(400);
    hiddenDuringUpdateModel.length = 0;
    h.adapter.softwareCaretPort.invalidate('session-reset');
    assert.ok(hiddenDuringUpdateModel.length >= 1, 'idle clearSoftwareVisual repainted stale row');
    assert.equal(hiddenDuringUpdateModel[0], false,
      'cursorDrawable() returns false once idle past blink hold with isCursorVisible === false');
  } finally {
    h.adapter.dispose();
  }
});
