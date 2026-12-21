// Regression tests for PR 5:
//   - S0-1: empty-selection scroll double WebGL redraw elimination (src/vendor/xterm.js)
//   - S0-2: mouse-wheel / scrollbar smooth-cursor immediate snap (src/renderer/xterm-smooth-cursor.js)
//   - S0-4: pixel-wheel partial scroll reset + non-mouse alt-screen arrow cap + VT mouse single-packet invariant (src/vendor/xterm.js)
//   - Mobile GPU highp UV fix in GlyphRenderer fragment shader (src/vendor/addon-webgl.js) & PROVENANCE.json
//
// Exercises REAL vendored src/vendor/xterm.js, REAL vendored src/vendor/addon-webgl.js,
// REAL src/renderer/xterm-smooth-cursor.js, and REAL src/renderer/smooth-cursor-overlay.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { SmoothCursorMotion } = require('../src/renderer/smooth-cursor-overlay.js');
const { createXtermWebglSmoothCursor } = require('../src/renderer/xterm-smooth-cursor.js');

const XTERM_BUNDLE = readFileSync(new URL('../src/vendor/xterm.js', import.meta.url), 'utf8');
const ADDON_WEBGL_BUNDLE = readFileSync(new URL('../src/vendor/addon-webgl.js', import.meta.url), 'utf8');
const PROVENANCE_RAW = readFileSync(new URL('../src/vendor/PROVENANCE.json', import.meta.url), 'utf8');

const CELL_W = 10;
const CELL_H = 20;

function classSet(str) {
  return new Set(String(str || '').split(/\s+/).filter(Boolean));
}

function createRealXtermEnv({ cols = 40, rows = 10, scrollback = 200, startNow = 100, withPerformance = true } = {}) {
  let fakeNow = startNow;
  let rafId = 0;
  let rafQueue = [];
  const windowListeners = new Map();

  let doc;
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    Date: withPerformance ? Date : { now: () => fakeNow },
    WheelEvent: { DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 },
    navigator: { userAgent: 'zterm-s0-tests', platform: 'Win32', language: 'en-US' },
    Float32Array,
    Uint8Array,
    Int32Array,
    Uint16Array,
    Uint32Array,
    Uint8ClampedArray,
  };
  if (withPerformance) {
    ctx.performance = { now: () => fakeNow };
  }

  function mkEl(over = {}) {
    const el = {
      tagName: 'DIV',
      style: {},
      dataset: {},
      children: [],
      _listeners: new Map(),
      className: '',
      id: '',
      textContent: '',
      value: '',
      disabled: false,
      tabIndex: 0,
      scrollTop: 0,
      scrollLeft: 0,
      _w: cols * CELL_W,
      _h: rows * CELL_H,
      parentElement: null,
      ownerDocument: null,
      offsetParent: {},
      setAttribute(k, v) { this['$' + k] = v; if (k === 'id') this.id = v; },
      getAttribute(k) { const v = this['$' + k]; return v === undefined ? null : v; },
      appendChild(c) {
        if (c._fragment) {
          for (const fc of [...c.children]) this.appendChild(fc);
          c.children.length = 0;
          return c;
        }
        if (c.parentElement) {
          const i = c.parentElement.children.indexOf(c);
          if (i >= 0) c.parentElement.children.splice(i, 1);
        }
        c.parentElement = this;
        this.children.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentElement) {
          const i = c.parentElement.children.indexOf(c);
          if (i >= 0) c.parentElement.children.splice(i, 1);
        }
        c.parentElement = this;
        const at = ref ? this.children.indexOf(ref) : -1;
        if (at >= 0) this.children.splice(at, 0, c); else this.children.push(c);
        return c;
      },
      insertAdjacentElement(_pos, c) { return this.appendChild(c); },
      removeChild(c) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        c.parentElement = null;
        return c;
      },
      remove() { if (this.parentElement) this.parentElement.removeChild(this); },
      replaceChildren(...cs) { this.children.length = 0; for (const c of cs) this.appendChild(c); },
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = this._listeners.get(type) || [];
        let i;
        while ((i = list.indexOf(fn)) >= 0) list.splice(i, 1);
      },
      dispatch(type, ev = {}) {
        const event = {
          type,
          defaultPrevented: false,
          cancelable: true,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() {},
          stopImmediatePropagation() {},
          ...ev,
        };
        for (const fn of (this._listeners.get(type) || []).slice()) {
          fn(event);
        }
        return event;
      },
      contains(n) {
        let cur = n;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const walk = node => {
          for (const ch of node.children) {
            if (cls ? ch.classList.contains(cls) : ch.tagName.toLowerCase() === sel.toLowerCase()) return ch;
            const found = walk(ch);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
      querySelectorAll(sel) {
        const out = [];
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const walk = node => {
          for (const ch of node.children) {
            if (cls ? ch.classList.contains(cls) : ch.tagName.toLowerCase() === sel.toLowerCase()) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      getBoundingClientRect() {
        return {
          left: 0,
          top: 0,
          right: this.offsetWidth,
          bottom: this.offsetHeight,
          width: this.offsetWidth,
          height: this.offsetHeight,
        };
      },
      get offsetWidth() { return classSet(el.className).has('xterm-char-measure-element') ? 32 * CELL_W : this._w; },
      get offsetHeight() { return classSet(el.className).has('xterm-char-measure-element') ? CELL_H : this._h; },
      get clientWidth() { return this.offsetWidth; },
      get clientHeight() { return this.offsetHeight; },
      get scrollHeight() { return parseInt(this.style.height, 10) || this.offsetHeight; },
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur._rootMark) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      focus() { ctx._activeElement = this; },
      blur() {},
      select() {},
      getRootNode() { return doc; },
    };
    el.classList = {
      add: (...cs) => { const s = classSet(el.className); cs.forEach(c => s.add(c)); el.className = [...s].join(' '); },
      remove: (...cs) => { const s = classSet(el.className); cs.forEach(c => s.delete(c)); el.className = [...s].join(' '); },
      toggle: (c, force) => {
        const s = classSet(el.className);
        const on = force === undefined ? !s.has(c) : !!force;
        on ? s.add(c) : s.delete(c);
        el.className = [...s].join(' ');
        return on;
      },
      contains: c => classSet(el.className).has(c),
    };
    el.ownerDocument = doc;
    Object.assign(el, over);
    return el;
  }

  const fake2dCtx = () => ({
    globalCompositeOperation: '',
    fillStyle: '',
    createLinearGradient: () => ({ addColorStop() {} }),
    fillRect() {},
    drawImage() {},
    clearRect() {},
    putImageData() {},
    fillText() {},
    beginPath() {},
    rect() {},
    clip() {},
    measureText: () => ({ width: CELL_W, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }),
  });

  ctx.self = ctx;
  ctx.window = ctx;
  ctx.devicePixelRatio = 1;
  ctx.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  ctx.requestAnimationFrame = fn => {
    const id = ++rafId;
    rafQueue.push({ id, fn });
    return id;
  };
  ctx.cancelAnimationFrame = id => {
    rafQueue = rafQueue.filter(entry => entry.id !== id);
  };
  ctx.addEventListener = (t, fn) => {
    if (!windowListeners.has(t)) windowListeners.set(t, []);
    windowListeners.get(t).push(fn);
  };
  ctx.removeEventListener = (t, fn) => {
    const list = windowListeners.get(t) || [];
    let i;
    while ((i = list.indexOf(fn)) >= 0) list.splice(i, 1);
  };
  ctx.getComputedStyle = () => ({ getPropertyValue: () => '0px' });
  ctx.dispatchEvent = () => true;

  doc = {
    defaultView: ctx,
    head: null,
    body: null,
    _listeners: new Map(),
    createElement(tag) {
      const el = mkEl({ tagName: String(tag).toUpperCase() });
      if (el.tagName === 'CANVAS') {
        el.getContext = () => fake2dCtx();
      }
      return el;
    },
    createElementNS(_ns, tag) { return this.createElement(tag); },
    createTextNode(text) { return mkEl({ tagName: '#text', textContent: text }); },
    createDocumentFragment() { return mkEl({ _fragment: true }); },
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      let i;
      while ((i = list.indexOf(fn)) >= 0) list.splice(i, 1);
    },
    get activeElement() { return ctx._activeElement || doc.body; },
    hasFocus() { return true; },
  };
  doc.head = mkEl({ tagName: 'HEAD', _rootMark: true });
  doc.body = mkEl({ tagName: 'BODY', _rootMark: true });
  ctx.document = doc;

  vm.createContext(ctx);
  vm.runInContext(XTERM_BUNDLE, ctx, { filename: 'xterm.js' });

  const container = mkEl({ _w: cols * CELL_W, _h: rows * CELL_H });
  doc.body.appendChild(container);
  const term = new ctx.TabbyXterm.Terminal({ cols, rows, scrollback });
  term.open(container);
  const core = term._core;

  function flushRaf(maxRounds = 10) {
    let executed = 0;
    for (let round = 0; round < maxRounds && rafQueue.length > 0; round++) {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const entry of batch) {
        entry.fn(fakeNow);
        executed++;
      }
    }
    return executed;
  }

  async function writeSync(data) {
    await new Promise(resolve => term.write(data, resolve));
  }

  function syncViewport() {
    core.viewport.syncScrollArea(true);
    if (core.viewport._ignoreNextScrollEvent) {
      core._viewportElement.dispatch('scroll');
    }
    flushRaf();
  }

  flushRaf();
  syncViewport();

  return {
    ctx,
    doc,
    term,
    core,
    flushRaf,
    syncViewport,
    writeSync,
    setNow(v) { fakeNow = v; },
    advanceNow(dt) { fakeNow += dt; },
    getNow() { return fakeNow; },
    pendingRafCount() { return rafQueue.length; },
  };
}

function loadWebglInternals() {
  const exposures = [
    ['t.GlyphRenderer = g;', 'globalThis.__ztermWebgl.GlyphRenderer = g;'],
    ['t.RectangleRenderer = f;', 'globalThis.__ztermWebgl.RectangleRenderer = f;'],
    ['t.WebglRenderer = C;', 'globalThis.__ztermWebgl.WebglRenderer = C;'],
    ['t.TextureAtlas = g;', 'globalThis.__ztermWebgl.TextureAtlas = g;'],
  ];
  let source = ADDON_WEBGL_BUNDLE;
  for (const [anchor, injection] of exposures) {
    const hits = ADDON_WEBGL_BUNDLE.split(anchor).length - 1;
    assert.equal(hits, 1, `Expected 1 anchor hit for ${anchor}, found ${hits}`);
    source = source.replace(anchor, `${anchor}${injection}`);
  }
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
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(0, w * h * 4)) }),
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
    'var navigator = { userAgent: "zterm-s0-tests", platform: "Win32" };',
    ctx,
  );
  vm.runInContext(source, ctx, { filename: 'addon-webgl.js' });
  return ctx.__ztermWebgl;
}

function createRecordingWebgl2Context() {
  const shaderSources = [];
  let nextId = 1;
  return {
    canvas: { width: 400, height: 200 },
    shaderSources,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_TEXTURE_SIZE: 0x0D33,
    VERTEX_SHADER: 0x8B31,
    FRAGMENT_SHADER: 0x8B30,
    COMPILE_STATUS: 0x8B81,
    LINK_STATUS: 0x8B82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88E4,
    DYNAMIC_DRAW: 0x88E8,
    FLOAT: 0x1406,
    TEXTURE0: 0x84C0,
    TEXTURE_2D: 0x0DE1,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    CLAMP_TO_EDGE: 0x812F,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    BLEND: 0x0BE2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    getParameter(param) {
      if (param === 0x8872) return 8;
      if (param === 0x0D33) return 2048;
      return 1;
    },
    createProgram() { return { id: nextId++ }; },
    createShader(type) { return { id: nextId++, type }; },
    shaderSource(shader, src) { shaderSources.push({ type: shader.type, src }); },
    compileShader() {},
    getShaderParameter(_shader, pname) { return pname === 0x8B81 ? true : null; },
    getShaderInfoLog() { return ''; },
    attachShader() {},
    linkProgram() {},
    getProgramParameter(_program, pname) { return pname === 0x8B82 ? true : null; },
    getProgramInfoLog() { return ''; },
    deleteShader() {},
    deleteProgram() {},
    getUniformLocation(_p, name) { return { name }; },
    createVertexArray() { return { id: nextId++ }; },
    bindVertexArray() {},
    deleteVertexArray() {},
    createBuffer() { return { id: nextId++ }; },
    bindBuffer() {},
    bufferData() {},
    deleteBuffer() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    useProgram() {},
    uniform1iv() {},
    uniform2f() {},
    uniformMatrix4fv() {},
    createTexture() { return { id: nextId++ }; },
    deleteTexture() {},
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    texImage2D() {},
    enable() {},
    blendFunc() {},
    viewport() {},
    isContextLost() { return false; },
  };
}

function attachMockWebglRendererToRealTerm(env, { cursorStyle = 'bar', duration = 90 } = {}) {
  const { term, core } = env;
  const cols = term.cols;
  const rows = term.rows;
  const canvas = env.doc.createElement('canvas');
  canvas.width = cols * CELL_W;
  canvas.height = rows * CELL_H;
  core.screenElement.appendChild(canvas);

  const gl = {
    canvas,
    SCISSOR_TEST: 0x0C11,
    enable() {},
    disable() {},
    scissor() {},
    isContextLost() { return false; },
  };
  const rectangle = {
    _gl: gl,
    _verticesCursor: { attributes: new Float32Array(160), count: 0 },
    _cursorFloat: new Float32Array([1, 1, 1, 1]),
    _colorToFloat32Array: () => new Float32Array([0, 0, 0, 1]),
    _addRectangleFloat(attributes, offset, x, y, width, height, color) {
      attributes.set([x / canvas.width, y / canvas.height, width / canvas.width, height / canvas.height, ...color], offset);
    },
    renderCursor() {},
  };
  const glyph = {
    _gl: gl,
    _activeBuffer: 0,
    _vertices: { attributes: new Float32Array(330), attributesBuffers: [new Float32Array(330), new Float32Array(330)], count: 330 },
    _updateCell(attributes, _x, _y, code) {
      attributes.set([code || 65, 2, 0.1, 0.2, 0, 0.2, 0.3, 0.1, 0.2], 0);
    },
    render() { this._activeBuffer = (this._activeBuffer + 1) % 2; },
  };

  let handleSelectionChangedCalls = 0;
  let lastSelectionArgs = null;
  let renderRowsCalls = 0;
  let cachedBaseCalls = 0;
  const baseDirtyState = { value: false };
  const renderer = {
    _gl: gl,
    _canvas: canvas,
    _rectangleRenderer: { value: rectangle },
    _glyphRenderer: { value: glyph },
    _coreService: core.coreService,
    _coreBrowserService: core._coreBrowserService,
    _themeService: core._themeService,
    _workCell: core.buffer.getNullCell(),
    _devicePixelRatio: 1,
    dimensions: {
      css: { canvas: { width: cols * CELL_W, height: rows * CELL_H }, cell: { width: CELL_W, height: CELL_H } },
      device: { canvas: { width: cols * CELL_W, height: rows * CELL_H }, cell: { width: CELL_W, height: CELL_H }, char: { width: CELL_W, height: CELL_H, left: 0, top: 0 } },
    },
    onRequestRedraw: () => ({ dispose() {} }),
    renderRows() { renderRowsCalls += 1; baseDirtyState.value = false; },
    renderCachedFrame() {
      if (baseDirtyState.value) return false;
      cachedBaseCalls += 1;
      return true;
    },
    handleSelectionChanged(start, end, colSelect) {
      handleSelectionChangedCalls += 1;
      lastSelectionArgs = { start, end, colSelect };
      baseDirtyState.value = true;
      core._renderService.refreshRows(0, rows - 1, true);
    },
    handleResize() { baseDirtyState.value = true; },
    handleCharSizeChanged() { baseDirtyState.value = true; },
    handleDevicePixelRatioChange() { baseDirtyState.value = true; },
    handleCursorMove() {},
    handleBlur() {},
    handleFocus() {},
    clear() { baseDirtyState.value = true; },
    dispose() {},
    _requestRedrawViewport() { core._renderService.refreshRows(0, rows - 1, true); },
  };

  // Focus the terminal so the protocol cursor is drawable through real CoreBrowserService.
  term.focus();
  core.textarea.dispatch('focus');
  core.coreService.isCursorInitialized = true;
  core.coreService.isCursorHidden = false;
  term.options.cursorStyle = cursorStyle;
  core._renderService.setRenderer(renderer);
  env.flushRaf();

  const adapter = createXtermWebglSmoothCursor({
    terminal: term,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
    cursorStyle,
    duration,
    now: () => env.getNow(),
  });

  return {
    renderer,
    adapter,
    resetRendererCounters() {
      handleSelectionChangedCalls = 0;
      lastSelectionArgs = null;
      renderRowsCalls = 0;
      cachedBaseCalls = 0;
    },
    get handleSelectionChangedCalls() { return handleSelectionChangedCalls; },
    get lastSelectionArgs() { return lastSelectionArgs; },
    get renderRowsCalls() { return renderRowsCalls; },
    get cachedBaseCalls() { return cachedBaseCalls; },
  };
}

// ---------------------------------------------------------------------------
// S0-1: Empty-selection scroll double redraw elimination (real vendored xterm.js)
// ---------------------------------------------------------------------------

test('S0-1: empty-selection scroll fires 0 selection redraws across onScroll and viewport scroll paths', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10 });
  const { term, core, flushRaf, writeSync } = env;

  const lines = Array.from({ length: 40 }, (_, i) => `line-${i}`).join('\r\n');
  await writeSync(lines);
  flushRaf();
  env.syncViewport();

  let redrawRequests = 0;
  let selectionChangedOnRenderService = 0;
  let refreshMethodCalls = 0;
  core._selectionService.onRequestRedraw(() => { redrawRequests += 1; });
  const origHandleSel = core._renderService.handleSelectionChanged.bind(core._renderService);
  core._renderService.handleSelectionChanged = function (...args) {
    selectionChangedOnRenderService += 1;
    return origHandleSel(...args);
  };
  const origSelRefresh = core._selectionService.refresh.bind(core._selectionService);
  core._selectionService.refresh = function (...args) {
    refreshMethodCalls += 1;
    return origSelRefresh(...args);
  };

  assert.equal(term.hasSelection(), false);
  assert.ok(term.buffer.active.baseY >= 20);

  // 1. Programmatic scrollLines (fires _onScroll.event)
  term.scrollLines(-3);
  flushRaf();
  assert.equal(refreshMethodCalls, 0, 'empty-selection _onScroll must not call selectionService.refresh()');
  assert.equal(redrawRequests, 0, 'empty-selection _onScroll must fire 0 selection redraw requests');
  assert.equal(selectionChangedOnRenderService, 0, 'empty-selection _onScroll must not invoke handleSelectionChanged');

  // 2. Viewport DOM scroll event (mouse wheel / scrollbar drag path)
  core._viewportElement.scrollTop = Math.max(0, (term.buffer.active.viewportY - 3) * CELL_H);
  core._viewportElement.dispatch('scroll');
  flushRaf();
  assert.equal(refreshMethodCalls, 0, 'empty-selection viewport scroll must not call selectionService.refresh()');
  assert.equal(redrawRequests, 0, 'empty-selection viewport scroll must fire 0 selection redraw requests');
  assert.equal(selectionChangedOnRenderService, 0, 'empty-selection viewport scroll must not invoke handleSelectionChanged');

  // 3. Defense-in-depth: direct SelectionService.refresh() while empty still emits 0 redraw requests
  origSelRefresh();
  flushRaf();
  assert.equal(redrawRequests, 0, 'defense-in-depth _refresh() must emit 0 redraws when never drawn and empty');
  assert.equal(selectionChangedOnRenderService, 0);
});

test('S0-1: active selection scrolls redraw normally, clearSelection() fires exactly 1 redraw, and subsequent empty scrolls fire 0', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10 });
  const { term, core, flushRaf, writeSync } = env;

  const lines = Array.from({ length: 40 }, (_, i) => `selectable-line-${i}`).join('\r\n');
  await writeSync(lines);
  flushRaf();
  env.syncViewport();

  const redrawPayloads = [];
  let handleSelCalls = 0;
  core._selectionService.onRequestRedraw(e => { redrawPayloads.push(e); });
  const origHandleSel = core._renderService.handleSelectionChanged.bind(core._renderService);
  core._renderService.handleSelectionChanged = function (...args) {
    handleSelCalls += 1;
    return origHandleSel(...args);
  };

  // Create an active selection -> 1 redraw to draw highlight
  term.select(0, 5, 10);
  assert.equal(term.hasSelection(), true);
  flushRaf();
  assert.equal(redrawPayloads.length, 1, 'initial selection must request 1 redraw');
  assert.equal(handleSelCalls, 1);
  assert.ok(redrawPayloads[0].start && redrawPayloads[0].end);

  // Scroll while selection is active -> must still redraw selection highlight
  redrawPayloads.length = 0;
  handleSelCalls = 0;
  term.scrollLines(-2);
  flushRaf();
  assert.equal(redrawPayloads.length, 1, 'scroll with active selection must still request redraw');
  assert.equal(handleSelCalls, 1);

  redrawPayloads.length = 0;
  handleSelCalls = 0;
  core._viewportElement.scrollTop = Math.max(0, (term.buffer.active.viewportY - 2) * CELL_H);
  core._viewportElement.dispatch('scroll');
  flushRaf();
  assert.equal(redrawPayloads.length, 1, 'viewport scroll with active selection must still request redraw');
  assert.equal(handleSelCalls, 1);

  // CRITICAL ANTI-TRAP: clearSelection() clears _model before calling refresh().
  // It MUST still emit exactly 1 redraw to erase the previously drawn highlight!
  redrawPayloads.length = 0;
  handleSelCalls = 0;
  term.clearSelection();
  assert.equal(term.hasSelection(), false);
  flushRaf();
  assert.equal(redrawPayloads.length, 1, 'clearSelection() after active selection must fire exactly 1 redraw to clear highlight');
  assert.equal(handleSelCalls, 1);
  assert.equal(redrawPayloads[0].start, undefined);
  assert.equal(redrawPayloads[0].end, undefined);

  // Subsequent scrolls and redundant clearSelection() must fire 0 redraws
  redrawPayloads.length = 0;
  handleSelCalls = 0;
  term.scrollLines(-2);
  flushRaf();
  core._viewportElement.scrollTop = Math.max(0, (term.buffer.active.viewportY - 2) * CELL_H);
  core._viewportElement.dispatch('scroll');
  flushRaf();
  term.clearSelection();
  flushRaf();
  assert.equal(redrawPayloads.length, 0, 'subsequent empty scrolls and redundant clearSelection() must fire 0 redraws');
  assert.equal(handleSelCalls, 0);

  // Selecting and clearing within the same frame (never drawn) fires 0 redraws
  term.select(0, 2, 5);
  term.clearSelection();
  flushRaf();
  assert.equal(redrawPayloads.length, 0, 'same-frame select+clear before draw needs 0 redraws');

  // Verify real WebglRenderer._baseDirty is untouched by empty-selection scroll
  // and dirtied once when clearing a previously drawn selection.
  const { WebglRenderer } = loadWebglInternals();
  assert.equal(typeof WebglRenderer.prototype.handleSelectionChanged, 'function');
  const fakeWebgl = {
    _baseDirty: false,
    _renderLayers: [],
    _terminal: term,
    _core: core,
    _model: { selection: { update() {} } },
    _requestRedrawViewport() {},
  };
  let webglSelCalls = 0;
  const sub = core._selectionService.onRequestRedraw(e => {
    webglSelCalls += 1;
    WebglRenderer.prototype.handleSelectionChanged.call(fakeWebgl, e.start, e.end, e.columnSelectMode);
  });
  term.scrollLines(-1);
  flushRaf();
  assert.equal(webglSelCalls, 0);
  assert.equal(fakeWebgl._baseDirty, false, 'empty-selection scroll must keep WebglRenderer._baseDirty false');
  term.select(0, 3, 5);
  flushRaf();
  assert.equal(webglSelCalls, 1);
  assert.equal(fakeWebgl._baseDirty, true);
  fakeWebgl._baseDirty = false;
  term.clearSelection();
  flushRaf();
  assert.equal(webglSelCalls, 2);
  assert.equal(fakeWebgl._baseDirty, true, 'clearSelection() must dirty WebglRenderer once to erase highlight');
  fakeWebgl._baseDirty = false;
  term.scrollLines(-1);
  flushRaf();
  assert.equal(webglSelCalls, 2);
  assert.equal(fakeWebgl._baseDirty, false, 'empty scroll after clearSelection() must keep _baseDirty false');
  sub.dispose();
});

test('S0-1: handleTrim collapsing a drawn equal-column selection still flushes 1 erase redraw on scroll', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 5, scrollback: 5 });
  const { term, core, flushRaf, writeSync } = env;

  // Fill the scrollback ring buffer to capacity (rows + scrollback = 10 lines).
  const initialLines = Array.from({ length: 10 }, (_, i) => `trim-line-${i}`).join('\r\n');
  await writeSync(initialLines);
  flushRaf();
  env.syncViewport();
  assert.equal(core.buffer.lines.isFull, true, 'scrollback buffer must be at capacity before trim test');

  const redrawPayloads = [];
  core._selectionService.onRequestRedraw(e => { redrawPayloads.push(e); });

  // Simulate a drawn drag selection spanning rows 0..1 with equal start/end column:
  // selectionStart = [5, 0], selectionEnd = [5, 1] -> hasSelection === true.
  core._selectionService._model.selectionStart = [5, 0];
  core._selectionService._model.selectionEnd = [5, 1];
  core._selectionService._model.selectionStartLength = 0;
  core._selectionService.refresh();
  flushRaf();
  assert.equal(core._selectionService.hasSelection, true);
  assert.equal(core._selectionService._lastDrawnHadSelection, true);
  assert.equal(redrawPayloads.length, 1);

  // One additional newline trims line 0: SelectionModel.handleTrim(1) clamps
  // selectionStart[1] to 0 and shifts selectionEnd[1] to 0, collapsing
  // hasSelection to false while returning false (so _handleTrim does NOT call refresh()).
  // The subsequent _onScroll event must still flush 1 erase redraw because
  // _lastDrawnHadSelection is true!
  redrawPayloads.length = 0;
  await writeSync('\r\n');
  assert.equal(core._selectionService.hasSelection, false, 'trim must collapse equal-column selection to empty');
  flushRaf();
  assert.equal(redrawPayloads.length, 1, 'trim-collapsed drawn selection must flush exactly 1 erase redraw on scroll');
  assert.deepEqual(redrawPayloads[0].start, [5, 0]);
  assert.deepEqual(redrawPayloads[0].end, [5, 0]);
  assert.equal(core._selectionService._lastDrawnHadSelection, false, '_lastDrawnHadSelection must clear after erase redraw');

  // Subsequent scrolls after the ghost highlight is erased must return to 0 redraws.
  redrawPayloads.length = 0;
  await writeSync('\r\n');
  flushRaf();
  term.scrollLines(-2);
  flushRaf();
  assert.equal(redrawPayloads.length, 0, 'scrolls after trim-collapse erase must emit 0 redraws');
});

// ---------------------------------------------------------------------------
// S0-2: Smooth-cursor immediate snap on suppressScrollEvent: true scroll
// ---------------------------------------------------------------------------

test('S0-2: suppressScrollEvent mouse-wheel/scrollbar scroll snaps smooth cursor on the same frame with zero drift and zero scrollLines monkey-patch', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10, startNow: 1000 });
  const { term, core, flushRaf, writeSync } = env;

  const origScrollLines = core._bufferService.scrollLines;
  const webgl = attachMockWebglRendererToRealTerm(env, { cursorStyle: 'bar', duration: 90 });

  // S0-2 architectural invariant: must NOT monkey-patch _bufferService.scrollLines
  assert.equal(
    core._bufferService.scrollLines,
    origScrollLines,
    'xterm-smooth-cursor must NOT monkey-patch core._bufferService.scrollLines',
  );

  // Populate scrollback so baseY > 0 and cursor sits near row 4 (still visible after scrolling up 3 rows).
  const lines = Array.from({ length: 30 }, (_, i) => `row-${i}`).join('\r\n');
  await writeSync(lines + '\r\n\x1b[5;6H');
  flushRaf();
  env.syncViewport();

  // Force an initial settled render at the bottom.
  const baseY = term.buffer.active.baseY;
  assert.ok(baseY >= 20);
  assert.equal(term.buffer.active.viewportY, baseY);
  const startCursorX = term.buffer.active.cursorX;
  const startVisualY = baseY + term.buffer.active.cursorY - term.buffer.active.viewportY;
  assert.equal(startVisualY, 4);

  env.advanceNow(100);
  webgl.renderer.renderRows(0, term.rows - 1);
  let snap = webgl.adapter.snapshot();
  assert.deepEqual(snap.target, { x: startCursorX, y: startVisualY });
  assert.deepEqual(snap.visual, { x: startCursorX, y: startVisualY });
  assert.equal(snap.animationActive, false);

  // Track onScroll calls to prove the mouse-wheel / scrollbar path suppresses onScroll.
  let onScrollCalls = 0;
  const onScrollDisp = term.onScroll(() => { onScrollCalls += 1; });

  // Simulate mouse-wheel / scrollbar scroll UP 3 rows via real Viewport._handleScroll
  // (which fires BufferService.scrollLines(-3, true, 1) -> refresh(0, rows - 1)).
  const retargetsBefore = snap.retargets.length;
  env.advanceNow(16);
  core._viewportElement.scrollTop = (baseY - 3) * CELL_H;
  core._viewportElement.dispatch('scroll');
  assert.equal(onScrollCalls, 0, 'real Viewport._handleScroll must suppress onScroll');
  assert.equal(term.buffer.active.viewportY, baseY - 3);

  // Flush the single render frame triggered by scrollLines -> refresh(0, rows - 1).
  // Execute ONE rAF tick (not a multi-frame loop) to verify ZERO 1-frame stale lag!
  flushRaf(1);
  snap = webgl.adapter.snapshot();
  const expectedY = startVisualY + 3;
  assert.deepEqual(snap.target, { x: startCursorX, y: expectedY }, 'target must reflect new scrolled row');
  assert.deepEqual(snap.visual, { x: startCursorX, y: expectedY }, 'visual cursor must snap on the VERY SAME rendered frame');
  assert.equal(snap.animationActive, false, 'mouse-wheel scroll must NOT leave a 90ms spring animation running');
  assert.equal(snap.retargets.length, retargetsBefore, 'mouse-wheel scroll must NOT push a spring retarget');

  // Mid-flight typing slide interrupted by suppressScrollEvent scroll also snaps immediately on that frame.
  await writeSync('abc');
  env.advanceNow(16);
  flushRaf(1);
  const midFlight = webgl.adapter.snapshot();
  assert.equal(midFlight.animationActive, true, 'typing must still start smooth spring animation');

  const cachedBeforeMidFlightScroll = webgl.cachedBaseCalls;
  env.advanceNow(16);
  core._viewportElement.scrollTop = (baseY - 4) * CELL_H;
  core._viewportElement.dispatch('scroll');
  flushRaf(1);
  const afterMidFlightScroll = webgl.adapter.snapshot();
  assert.equal(afterMidFlightScroll.visual.y, expectedY + 1, 'mid-flight scroll must snap immediately to new row');
  assert.equal(afterMidFlightScroll.visual.x, afterMidFlightScroll.target.x, 'mid-flight scroll must snap x cleanly too');
  assert.equal(afterMidFlightScroll.animationActive, false);
  assert.equal(webgl.cachedBaseCalls, cachedBeforeMidFlightScroll, 'mid-flight wheel scroll must NOT replay stale renderCachedFrame()');

  // Scrolling cursor off-screen and then back on-screen via suppressScrollEvent also snaps cleanly.
  env.advanceNow(16);
  core._viewportElement.scrollTop = 0;
  core._viewportElement.dispatch('scroll');
  flushRaf(1);
  assert.equal(term.buffer.active.viewportY, 0);
  assert.equal(webgl.adapter.snapshot().drawPassStatus, 'base-only', 'off-screen cursor should render base-only');

  env.advanceNow(16);
  core._viewportElement.scrollTop = (baseY - 2) * CELL_H;
  core._viewportElement.dispatch('scroll');
  flushRaf(1);
  const backOnScreen = webgl.adapter.snapshot();
  assert.equal(backOnScreen.visual.y, startVisualY + 2, 'scrolling cursor back on-screen must snap on the first visible frame');
  assert.equal(backOnScreen.animationActive, false);

  onScrollDisp.dispose();
  webgl.adapter.dispose();
  assert.equal(core._bufferService.scrollLines, origScrollLines);
});

test('S0-2 hard invariant: normal typing, arrow navigation, buffer switches, and alt-buffer movement keep multi-frame spring smooth cursor identical', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10, startNow: 2000 });
  const { term, core, flushRaf, writeSync } = env;
  const webgl = attachMockWebglRendererToRealTerm(env, { cursorStyle: 'bar', duration: 90 });

  // Seed scrollback so normal buffer has baseY > 0 and viewportY === baseY.
  const lines = Array.from({ length: 20 }, (_, i) => `history-${i}`).join('\r\n');
  await writeSync(lines + '\r\n\x1b[3;2H');
  flushRaf();
  env.syncViewport();
  env.advanceNow(50);
  webgl.renderer.renderRows(0, term.rows - 1);

  const settled = webgl.adapter.snapshot();
  assert.equal(settled.animationActive, false);
  const startX = settled.visual.x;
  const startY = settled.visual.y;

  // 1. Normal typing (viewportY unchanged): must run full multi-frame 2D spring matching SmoothCursorMotion.
  const reference = new SmoothCursorMotion({ duration: 90, jumpDistance: 8, now: () => env.getNow() });
  reference.reposition(startX, startY, env.getNow());

  await writeSync('X');
  env.advanceNow(16);
  reference.setTarget(startX + 1, startY, env.getNow());
  flushRaf(1);
  const typingFrame1 = webgl.adapter.snapshot();
  assert.equal(typingFrame1.animationActive, true, 'typing must animate smoothly');
  assert.equal(typingFrame1.target.x, startX + 1);
  assert.deepEqual(typingFrame1.visual, reference.tick(env.getNow()));

  env.advanceNow(20);
  flushRaf(1);
  const typingFrame2 = webgl.adapter.snapshot();
  assert.equal(typingFrame2.animationActive, true, 'typing spring must still be in flight at 20ms');
  assert.ok(typingFrame2.visual.x > startX && typingFrame2.visual.x < startX + 1);
  assert.deepEqual(typingFrame2.visual, reference.tick(env.getNow()));
  assert.ok(typingFrame2.counters.cachedBaseDrawPasses >= 1, 'pure smooth-cursor continuation must still use cached base VBO fast-path');

  // Settle
  env.advanceNow(120);
  flushRaf();
  assert.equal(webgl.adapter.snapshot().animationActive, false);

  // 2. Arrow / CSI cursor navigation on normal buffer (viewportY unchanged): must animate smoothly in 2D.
  const navStart = webgl.adapter.snapshot().visual;
  await writeSync('\x1b[2B\x1b[3C');
  env.advanceNow(16);
  flushRaf(1);
  env.advanceNow(20);
  flushRaf(1);
  const navMid = webgl.adapter.snapshot();
  assert.equal(navMid.animationActive, true, 'arrow/CSI navigation must animate smoothly');
  assert.ok(navMid.visual.x > navStart.x && navMid.visual.x < navStart.x + 3);
  assert.ok(navMid.visual.y > navStart.y && navMid.visual.y < navStart.y + 2);

  env.advanceNow(120);
  flushRaf();

  // 3. Normal -> Alternate buffer switch (viewportY changes from baseY to 0 across buffer types):
  // S0-2 viewport-scroll branch MUST NOT fire invalidate('scroll') on buffer switch.
  const genBeforeAlt = webgl.adapter.snapshot().caretOwnership.generation;
  await writeSync('\x1b[?1049h\x1b[2;3H');
  env.advanceNow(16);
  flushRaf();
  assert.equal(term.buffer.active.type, 'alternate');
  assert.equal(term.buffer.active.viewportY, 0);
  assert.equal(
    webgl.adapter.snapshot().caretOwnership.generation,
    genBeforeAlt,
    'normal->alt buffer switch must NOT trigger viewport-scroll invalidation',
  );

  // Settle in alt screen
  env.advanceNow(150);
  flushRaf();
  const altStart = webgl.adapter.snapshot().visual;

  // 4. Movement inside alternate screen (Vim/less, viewportY === 0): multi-frame spring smooth cursor intact!
  await writeSync('\x1b[4;7H');
  env.advanceNow(16);
  flushRaf(1);
  env.advanceNow(20);
  flushRaf(1);
  const altMid = webgl.adapter.snapshot();
  assert.equal(altMid.animationActive, true, 'alt-screen cursor movement must keep smooth spring animation');
  assert.ok(altMid.visual.x > altStart.x && altMid.visual.x < 6);
  assert.ok(altMid.visual.y > altStart.y && altMid.visual.y < 3);

  // 5. Alternate -> Normal buffer switch: also must NOT trigger viewport-scroll invalidation.
  const genBeforeNorm = webgl.adapter.snapshot().caretOwnership.generation;
  await writeSync('\x1b[?1049l');
  env.advanceNow(16);
  flushRaf();
  assert.equal(term.buffer.active.type, 'normal');
  assert.equal(
    webgl.adapter.snapshot().caretOwnership.generation,
    genBeforeNorm,
    'alt->normal buffer switch must NOT trigger viewport-scroll invalidation',
  );

  webgl.adapter.dispose();
});

test('S0-2: suppressScrollEvent scroll revokes active software caret on the same frame before drawing', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10, startNow: 3000 });
  const { term, core, flushRaf, writeSync } = env;
  const webgl = attachMockWebglRendererToRealTerm(env, { cursorStyle: 'block', duration: 90 });

  // Populate scrollback and place a reverse-video cell at viewport row 2, col 3 to form a trusted software caret.
  const lines = Array.from({ length: 20 }, (_, i) => `sw-line-${i}`).join('\r\n');
  await writeSync(lines + '\r\n\x1b[?25l\x1b[3;4H\x1b[7mA\x1b[0m');
  flushRaf();
  env.syncViewport();

  const port = webgl.adapter.softwareCaretPort;
  port.candidate({ x: 3, y: 2, char: 'A', width: 1, style: 'reverse', chunkSeq: 1 });
  port.parsed(1);
  port.candidate({ x: 3, y: 2, char: 'A', width: 1, style: 'reverse', chunkSeq: 2 });
  port.parsed(2);
  env.advanceNow(16);
  webgl.renderer.renderRows(0, term.rows - 1);
  assert.equal(webgl.adapter.snapshot().caretOwnership.active, true, 'software caret should be active before wheel scroll');

  // Now scroll up 2 rows via suppressScrollEvent: true (real Viewport._handleScroll).
  env.advanceNow(16);
  const baseY = term.buffer.active.baseY;
  core._viewportElement.scrollTop = (baseY - 2) * CELL_H;
  core._viewportElement.dispatch('scroll');
  flushRaf(1);

  const afterScroll = webgl.adapter.snapshot();
  assert.equal(afterScroll.caretOwnership.active, false, 'suppressScrollEvent scroll must invalidate active software caret on the same frame');
  assert.equal(afterScroll.caretOwnership.reason, 'invalidate:scroll');
  webgl.adapter.dispose();
});

// ---------------------------------------------------------------------------
// S0-4: Pixel-wheel partial scroll reset + alt-screen cap + VT mouse single packet
// ---------------------------------------------------------------------------

test('S0-4: Viewport.getLinesScrolled resets _wheelPartialScroll on sign reversal and >200ms idle gap', () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10, startNow: 100 });
  const { core, ctx } = env;
  const vp = core.viewport;
  assert.equal(vp._currentRowHeight, CELL_H);

  const pixelWheel = deltaY => ({ deltaY, deltaMode: ctx.WheelEvent.DOM_DELTA_PIXEL, shiftKey: false, ctrlKey: false, altKey: false });

  // 1. Direction reversal resets accumulated partial scroll immediately.
  env.setNow(100);
  assert.equal(vp.getLinesScrolled(pixelWheel(15)) + 0, 0); // +0.75 accumulated
  env.setNow(116);
  assert.equal(vp.getLinesScrolled(pixelWheel(-12)) + 0, 0); // sign flipped -> reset 0, now -0.60
  env.setNow(132);
  assert.equal(vp.getLinesScrolled(pixelWheel(-10)), -1, 'reversing direction must reset prior +0.75 so -0.60 + -0.50 crosses -1');

  // 2. Continuous same-direction events within <=200ms continue accumulating.
  env.setNow(1000);
  assert.equal(vp.getLinesScrolled(pixelWheel(16)), 0); // +0.80 (reset after >200ms gap from 132ms)
  env.setNow(1200); // exact 200ms boundary: does NOT exceed 200ms
  assert.equal(vp.getLinesScrolled(pixelWheel(6)), 1, 'elapsed === 200ms must preserve partial scroll (+0.80 + +0.30 = 1.10)');

  // 3. Idle gap > 200ms clears stale partial scroll.
  env.setNow(1250);
  assert.equal(vp.getLinesScrolled(pixelWheel(16)), 0); // 0.10 + 0.80 = 0.90
  env.setNow(1451); // 201ms > 200ms
  assert.equal(vp.getLinesScrolled(pixelWheel(6)), 0, 'elapsed > 200ms must reset stale 0.90 so +0.30 does not jump a line');

  // 4. Viewport.reset() clears both _wheelPartialScroll and _lastWheelEventTime cleanly.
  env.setNow(1500);
  assert.equal(vp.getLinesScrolled(pixelWheel(12)), 0); // 0.30 + 0.60 = 0.90
  vp.reset();
  assert.equal(vp._wheelPartialScroll, 0, 'Viewport.reset() must clear _wheelPartialScroll');
  assert.equal(vp._lastWheelEventTime, -Infinity, 'Viewport.reset() must reset _lastWheelEventTime');
  env.syncViewport();
  env.setNow(1516);
  assert.equal(vp.getLinesScrolled(pixelWheel(6)), 0, 'pixel wheel right after Viewport.reset() must not carry over pre-reset residual');
});

test('S0-4: Viewport.getLinesScrolled falls back cleanly to Date.now() when performance is unavailable', () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10, startNow: 500, withPerformance: false });
  const { core, ctx } = env;
  const vp = core.viewport;
  const pixelWheel = deltaY => ({ deltaY, deltaMode: ctx.WheelEvent.DOM_DELTA_PIXEL, shiftKey: false, ctrlKey: false, altKey: false });

  env.setNow(500);
  assert.equal(vp.getLinesScrolled(pixelWheel(16)), 0);
  env.setNow(750); // 250ms > 200ms via Date.now() fallback
  assert.equal(vp.getLinesScrolled(pixelWheel(6)), 0, 'Date.now() fallback must still enforce >200ms reset');
});

test('S0-4: non-mouse alt-screen caps per-wheel-event arrows at 3 while VT mouse tracking keeps exactly 1 button 64/65 packet', async () => {
  const env = createRealXtermEnv({ cols: 40, rows: 10, startNow: 100 });
  const { term, core, ctx, writeSync } = env;

  const emitted = [];
  term.onData(data => emitted.push(data));

  // Enter alternate screen (no scrollback, mouse tracking OFF).
  await writeSync('\x1b[?1049h');
  assert.equal(core.buffer.hasScrollback, false);

  const dispatchWheel = deltaY => {
    env.advanceNow(16);
    core.element.dispatch('wheel', {
      deltaY,
      deltaMode: ctx.WheelEvent.DOM_DELTA_PIXEL,
      clientX: 25,
      clientY: 45,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
    });
  };

  // Single Windows discrete notch (100px / 20px = 5 lines) -> capped at 3 arrows.
  emitted.length = 0;
  dispatchWheel(100);
  assert.deepEqual(emitted, ['\x1b[B\x1b[B\x1b[B'], 'single 100px wheel notch in alt-screen must cap at 3 down-arrows');

  // Application cursor keys (DECCKM ?1h) + upward notch (-100px -> -5 lines) -> capped at 3 SS3 A arrows.
  await writeSync('\x1b[?1h');
  emitted.length = 0;
  dispatchWheel(-100);
  assert.deepEqual(emitted, ['\x1bOA\x1bOA\x1bOA'], 'upward 100px notch with DECCKM must cap at 3 ESC O A arrows');

  // Smaller deltas (<= 3 lines) keep exact count.
  emitted.length = 0;
  dispatchWheel(40);
  assert.deepEqual(emitted, ['\x1bOB\x1bOB'], '2-line wheel event must still send 2 arrows');

  emitted.length = 0;
  dispatchWheel(-20);
  assert.deepEqual(emitted, ['\x1bOA'], '1-line wheel event must still send 1 arrow');

  // CRITICAL ANTI-TRAP: VT mouse tracking mode (?1000h + SGR ?1006h -> 16 & events active)
  // MUST emit EXACTLY 1 button 64/65 packet per qualifying wheel event (NEVER multiplied by lines!).
  await writeSync('\x1b[?1000h\x1b[?1006h');
  assert.equal(core.coreMouseService.areMouseEventsActive, true);

  emitted.length = 0;
  dispatchWheel(100); // 5 lines, but VT mouse tracking MUST send exactly 1 button-65 packet
  assert.equal(emitted.length, 1, 'VT mouse tracking must emit exactly 1 packet per wheel event');
  assert.match(emitted[0], /^\x1b\[<65;\d+;\d+M$/, 'downward wheel in VT mouse mode must be single button 65 SGR packet');

  emitted.length = 0;
  dispatchWheel(-100); // -5 lines, MUST send exactly 1 button-64 packet
  assert.equal(emitted.length, 1, 'VT mouse tracking must emit exactly 1 packet per upward wheel event');
  assert.match(emitted[0], /^\x1b\[<64;\d+;\d+M$/, 'upward wheel in VT mouse mode must be single button 64 SGR packet');
});

// ---------------------------------------------------------------------------
// Mobile GPU highp UV fix in addon-webgl.js + PROVENANCE.json compliance
// ---------------------------------------------------------------------------

test('addon-webgl.js GlyphRenderer fragment shader upgrades v_texcoord to GLSL ES 3.00 highp while preserving lowp color precision', () => {
  const { GlyphRenderer } = loadWebglInternals();
  const gl = createRecordingWebgl2Context();
  const terminal = { cols: 40, rows: 10 };
  const dimensions = {
    device: {
      canvas: { width: 400, height: 200 },
      cell: { width: 10, height: 20 },
      char: { width: 10, height: 20, left: 0, top: 0 },
    },
  };
  const renderer = new GlyphRenderer(terminal, gl, dimensions);
  const frag = gl.shaderSources.find(s => s.type === gl.FRAGMENT_SHADER);
  assert.ok(frag, 'GlyphRenderer must compile a fragment shader');
  assert.match(frag.src, /^#version 300 es\n/, 'shader must target GLSL ES 3.00');
  assert.match(frag.src, /\bprecision lowp float;/, 'default float/color precision must remain lowp');
  assert.match(frag.src, /\bin highp vec2 v_texcoord;/, 'v_texcoord must be explicitly highp in fragment shader');
  assert.match(frag.src, /\bout vec4 outColor;/, 'outColor declaration must remain intact');
  assert.doesNotMatch(frag.src, /\bvarying\b/, 'GLSL ES 3.00 shader must not use legacy ES 1.00 varying keyword');
  renderer.dispose();
});

test('src/vendor/PROVENANCE.json is valid JSON and records all local vendor patches', () => {
  const provenance = JSON.parse(PROVENANCE_RAW);
  assert.ok(Array.isArray(provenance.localModifications), 'localModifications must be an array');

  const webglMods = provenance.localModifications.filter(m => m.file === 'addon-webgl.js');
  const xtermMods = provenance.localModifications.filter(m => m.file === 'xterm.js');

  assert.ok(
    webglMods.some(m => /renderCachedFrame|VBO/i.test(m.description)),
    'PROVENANCE.json must document PR #100 VBO fast-path in addon-webgl.js',
  );
  assert.ok(
    webglMods.some(m => /highp/i.test(m.description) && /v_texcoord|UV/i.test(m.description)),
    'PROVENANCE.json must document highp UV precision fix in addon-webgl.js',
  );
  assert.ok(
    xtermMods.some(m => /hasSelection|_lastDrawnHadSelection/i.test(m.description)),
    'PROVENANCE.json must document S0-1 empty-selection scroll redraw guard in xterm.js',
  );
  assert.ok(
    xtermMods.some(m => /_wheelPartialScroll|getLinesScrolled/i.test(m.description) && /alt|arrow|3/i.test(m.description)),
    'PROVENANCE.json must document S0-4 pixel-wheel reset and alt-screen arrow cap in xterm.js',
  );
});
