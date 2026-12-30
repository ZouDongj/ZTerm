// Regression tests for Issue #85 (multi-tab SSH stall, protocol-cursor flicker
// under queued WriteBuffer chunks, idle background observer retention,
// opt-in content capture gating, and highlight regex caching).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { loadVm, wiredTab } from './helpers/renderer-vm.mjs';

const require = createRequire(import.meta.url);
require('../src/vendor/xterm.js');
const { SmoothCursorMotion } = require('../src/renderer/smooth-cursor-overlay.js');
const { createXtermWebglSmoothCursor } = require('../src/renderer/xterm-smooth-cursor.js');
const {
  buildHighlightRegex,
  _getCachedHighlightRegex,
  MAX_HIGHLIGHT_REGEX_CACHE,
  applyHighlightToLine,
  createHighlightStreamState,
  scanHighlightLine,
} = require('../src/renderer/highlight-utils.js');
const source = f => readFileSync(new URL('../src/renderer/' + f, import.meta.url), 'utf8');

function createProtocolCursorHarness(opts = {}) {
  const blinkManager = Object.prototype.hasOwnProperty.call(opts, 'blinkManager')
    ? opts.blinkManager
    : { isCursorVisible: true };
  const customLoadCell = opts.customLoadCell ?? null;
  let now = 0;
  let cursorX = 0;
  let nativeCursorPainted = 0;
  const rafQueue = [];
  const gl = { enable() {}, disable() {}, scissor() {} };
  const rect = {
    _gl: gl,
    _cursorFloat: new Float32Array(4),
    _verticesCursor: null,
    _addRectangleFloat() {},
    renderCursor() {},
  };
  const glyph = { _gl: gl };
  const coreService = { isCursorHidden: false, isCursorInitialized: true };
  const coreBrowserService = { isFocused: true };
  const line = {
    loadCell(x, cell) {
      if (customLoadCell) {
        customLoadCell(x, cell);
        return;
      }
      cell._c = 'a';
      cell._w = 1;
      cell.fg = 0;
      cell.bg = 0;
    },
    getCell() { return { getChars: () => 'a', getWidth: () => 1 }; },
  };
  const renderer = {
    _gl: gl,
    _canvas: { width: 800, height: 600 },
    _rectangleRenderer: { value: rect },
    _glyphRenderer: { value: glyph },
    _coreService: coreService,
    _coreBrowserService: coreBrowserService,
    _cursorBlinkStateManager: { value: blinkManager },
    _workCell: { _c: 'a', _w: 1, fg: 0, bg: 0, getChars() { return this._c; }, getWidth() { return this._w; } },
    _devicePixelRatio: 1,
    _themeService: { colors: {} },
    dimensions: { device: { cell: { width: 10, height: 20 } } },
    _requestRedrawViewport() {},
    renderRows() {
      if (!coreService.isCursorHidden) nativeCursorPainted += 1;
    },
  };
  const terminal = {
    cols: 80,
    rows: 24,
    options: { cursorStyle: 'bar', cursorWidth: 2 },
    buffer: {
      active: {
        type: 'normal',
        baseY: 0,
        viewportY: 0,
        get cursorX() { return cursorX; },
        cursorY: 0,
        getLine() { return line; },
      },
    },
    _core: {
      _renderService: { _renderer: { value: renderer } },
      buffer: { ydisp: 0, ybase: 0, lines: { get: () => line } },
    },
  };
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = cb => { rafQueue.push(cb); return rafQueue.length; };
  const adapter = createXtermWebglSmoothCursor({
    terminal,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    now: () => now,
    duration: 90,
    jumpDistance: 8,
    renderScope: 'cursor',
    reducedMotionQuery: { matches: false },
  });
  return {
    adapter,
    terminal,
    renderer,
    coreService,
    coreBrowserService,
    rafQueue,
    setNow(v) { now = v; },
    setCursorX(v) { cursorX = v; },
    get nativeCursorPainted() { return nativeCursorPainted; },
    drainRaf() {
      let ran = 0;
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift();
        cb();
        ran += 1;
      }
      return ran;
    },
    cleanup() {
      adapter.dispose();
      globalThis.requestAnimationFrame = prevRaf;
    },
  };
}

test('pure protocol cursor stays smooth and never flashes native base-only while chunks are queued (issue #85)', t => {
  const h = createProtocolCursorHarness();
  t.after(() => h.cleanup());
  const port = h.adapter.softwareCaretPort;

  // Initial settled draw at x=0.
  h.renderer.renderRows(0, 23);
  assert.equal(h.nativeCursorPainted, 0);

  // Keystroke 1 parsed -> starts 90ms smooth slide.
  port.enqueued(1);
  h.setCursorX(1);
  port.parsed(1);
  h.setNow(16);
  h.renderer.renderRows(0, 23);
  assert.equal(h.adapter.instrumentation.drawPassStatus, 'base+rectangle');
  assert.equal(h.adapter.instrumentation.customDrawSource, 'protocol');
  assert.equal(h.adapter.motion.animating, true);
  assert.equal(h.rafQueue.length, 1);

  // Chunks #2 and #3 arrive and remain queued (WriteBuffer setTimeout delayed).
  port.enqueued(2);
  port.enqueued(3);
  h.setNow(32);
  const frame1 = h.rafQueue.shift();
  frame1();
  assert.equal(h.adapter.instrumentation.drawPassStatus, 'base+rectangle',
    'queued chunks must not revert a pure protocol cursor to base-only');
  assert.equal(h.adapter.instrumentation.customDrawSource, 'protocol');
  assert.equal(h.nativeCursorPainted, 0, 'stock native cursor must never flash through');
  assert.equal(h.rafQueue.length, 1, 'continuation loop stays alive across queued frames');

  // Parse catches up with cursor advancing to x=3.
  h.setCursorX(3);
  port.parsed(2);
  port.parsed(3);
  h.setNow(48);
  const frame2 = h.rafQueue.shift();
  frame2();
  assert.equal(h.adapter.instrumentation.drawPassStatus, 'base+rectangle');
  assert.equal(h.adapter.instrumentation.target.x, 3);
  assert.equal(h.nativeCursorPainted, 0);
});

test('real vendored WriteBuffer async setTimeout window keeps pure protocol cursor smooth via ipc _inkFeed', async t => {
  const ctx = loadVm();
  vm.runInContext(source('restore-content.js'), ctx);
  vm.runInContext(source('ink-caret-observer.js'), ctx);
  ctx.applyHighlight = data => data;

  const term = new globalThis.TabbyXterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true, cursorStyle: 'bar' });
  t.after(() => term.dispose());
  let now = 0;
  let nativeCursorPainted = 0;
  const rafQueue = [];
  const gl = { enable() {}, disable() {}, scissor() {} };
  const rect = { _gl: gl, _cursorFloat: new Float32Array(4), _verticesCursor: null, _addRectangleFloat() {}, renderCursor() {} };
  const glyph = { _gl: gl };
  const coreService = term._core.coreService;
  coreService.isCursorHidden = false;
  coreService.isCursorInitialized = true;
  const coreBrowserService = { isFocused: true };
  const renderer = {
    _gl: gl,
    _canvas: { width: 800, height: 600 },
    _rectangleRenderer: { value: rect },
    _glyphRenderer: { value: glyph },
    _coreService: coreService,
    _coreBrowserService: coreBrowserService,
    _cursorBlinkStateManager: { value: { isCursorVisible: true } },
    _workCell: term._core.buffer.getNullCell(),
    _devicePixelRatio: 1,
    _themeService: { colors: {} },
    dimensions: { device: { cell: { width: 10, height: 20 } } },
    _requestRedrawViewport() {},
    renderRows() {
      if (!coreService.isCursorHidden) nativeCursorPainted += 1;
    },
  };
  term._core._renderService = { _renderer: { value: renderer }, refreshRows() {} };

  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = cb => { rafQueue.push(cb); return rafQueue.length; };
  t.after(() => { globalThis.requestAnimationFrame = prevRaf; });

  const adapter = createXtermWebglSmoothCursor({
    terminal: term,
    addon: { _renderer: renderer },
    MotionClass: SmoothCursorMotion,
    now: () => now,
    duration: 90,
    jumpDistance: 8,
    renderScope: 'cursor',
    reducedMotionQuery: { matches: false },
  });
  t.after(() => adapter.dispose());

  const tab = { id: 't_ssh_real', name: 'ssh', type: 'ssh', tabId: 'ssh_real', term, connected: true, _smoothCursor: { _adapter: adapter } };
  ctx.TabManager.tabs.push(tab);
  ctx.TabManager.activeId = tab.id;

  // Initial settled draw at x=0, then parse first character to start a smooth slide.
  renderer.renderRows(0, 23);
  ctx.__emit('pty-output', { tabId: 'ssh_real', data: 'a' });
  await new Promise(resolve => term.write('', resolve));
  now = 16;
  renderer.renderRows(0, 23);
  assert.equal(adapter.motion.animating, true);
  assert.equal(adapter.instrumentation.drawPassStatus, 'base+rectangle');

  // Enqueue next SSH packet through real ipc.js -> real xterm WriteBuffer.write(),
  // which schedules an async setTimeout(_innerWrite). Fire continuation rAF BEFORE
  // the setTimeout parses chunk 2 (enqueued > watermark in real runtime).
  ctx.__emit('pty-output', { tabId: 'ssh_real', data: 'bc' });
  const snapBeforeParse = adapter.snapshot().caretOwnership;
  assert.ok(snapBeforeParse.queued > snapBeforeParse.parsed, 'real WriteBuffer defers parsing asynchronously');
  assert.equal(snapBeforeParse.active, false);

  now = 32;
  const frame = rafQueue.shift();
  assert.ok(frame, 'continuation rAF should be queued');
  frame();
  assert.equal(adapter.instrumentation.drawPassStatus, 'base+rectangle',
    'real async WriteBuffer gap must not flash base-only on pure protocol cursor');
  assert.equal(nativeCursorPainted, 0, 'native cursor must never paint through');
  assert.equal(rafQueue.length, 1, 'continuation loop stays alive');

  await new Promise(resolve => term.write('', resolve));
  const snapAfterParse = adapter.snapshot().caretOwnership;
  assert.equal(snapAfterParse.queued, snapAfterParse.parsed);
});

test('parsed() protocol continuation resume branch directly re-arms after non-revoking warmup suspension and respects blink state', t => {
  // Cell x=5 matches reverse-video 'x' so a step-1 warmup candidate (runStreak===1,
  // sw.active===false, sw.published!==null) publishes WITHOUT calling revokeSoftware().
  const customLoadCell = (x, cell) => {
    if (x === 5) {
      cell._c = 'x';
      cell._w = 1;
      cell.fg = 0x04000000;
      cell.bg = 0;
    } else {
      cell._c = 'a';
      cell._w = 1;
      cell.fg = 0;
      cell.bg = 0;
    }
  };

  for (const scenario of [
    { name: 'blink visible re-arms', blinkManager: { isCursorVisible: true }, expectArmed: 1 },
    { name: 'blink disabled (value undefined) re-arms', blinkManager: undefined, expectArmed: 1 },
    { name: 'blink off-phase suppresses re-arm', blinkManager: { isCursorVisible: false }, expectArmed: 0 },
  ]) {
    const h = createProtocolCursorHarness({ blinkManager: scenario.blinkManager, customLoadCell });
    t.after(() => h.cleanup());
    assert.equal(h.renderer._cursorBlinkStateManager.value, scenario.blinkManager, scenario.name);
    const port = h.adapter.softwareCaretPort;

    // Start a protocol smooth slide (sw.active === false) while cursor is visible.
    if (scenario.blinkManager) scenario.blinkManager.isCursorVisible = true;
    h.renderer.renderRows(0, 23);
    port.enqueued(1);
    h.setCursorX(1);
    port.parsed(1);
    h.setNow(16);
    h.renderer.renderRows(0, 23);
    assert.equal(h.adapter.motion.animating, true, scenario.name);
    assert.equal(h.rafQueue.length, 1, scenario.name);

    // Step-1 matching candidate at x=5 sets sw.pending !== null, legitimately
    // suspending the queued continuation rAF (base-only, rafQueue drained -> 0).
    port.candidate({ x: 5, y: 0, char: 'x', width: 1, style: 'reverse', chunkSeq: 2 });
    port.enqueued(2);
    h.setNow(32);
    h.rafQueue.shift()();
    assert.equal(h.adapter.instrumentation.drawPassStatus, 'base-only', scenario.name);
    assert.equal(h.rafQueue.length, 0, scenario.name);

    // Toggle blink off for the blink-off subcase right before parsed(2) runs.
    if (scenario.name.includes('off-phase')) scenario.blinkManager.isCursorVisible = false;

    // parsed(2) publishes the step-1 warmup descriptor (sw.active stays false,
    // revokeSoftware is NOT called), falling straight through to the new
    // protocol continuation-resume clause at the end of parsed().
    h.setNow(48);
    port.parsed(2);
    assert.equal(h.adapter.snapshot().caretOwnership.active, false, scenario.name);
    assert.equal(h.adapter.instrumentation.softwareCaret, undefined,
      `${scenario.name}: must not have revoked via early return`);
    assert.equal(h.rafQueue.length, scenario.expectArmed,
      `${scenario.name}: expected ${scenario.expectArmed} queued continuation(s)`);
  }
});

test('unfocused software-caret tab does not schedule WebGL continuation on parsed() (with drained positive control)', t => {
  const customLoadCell = (_x, cell) => {
    cell._c = 'a';
    cell._w = 1;
    cell.fg = 0x04000000;
    cell.bg = 0;
  };
  const h = createProtocolCursorHarness({ customLoadCell });
  t.after(() => h.cleanup());
  const port = h.adapter.softwareCaretPort;

  port.candidate({ x: 2, y: 0, char: 'a', width: 1, style: 'reverse', chunkSeq: 1 });
  port.enqueued(1);
  port.parsed(1);
  port.candidate({ x: 3, y: 0, char: 'a', width: 1, style: 'reverse', chunkSeq: 2 });
  port.enqueued(2);
  port.parsed(2);
  assert.equal(h.adapter.snapshot().caretOwnership.active, true);

  // Drain rAF cleanly so internal continuationQueued resets to false.
  h.setNow(100); // complete any slide so renderRows does not re-queue itself
  assert.ok(h.drainRaf() >= 1, 'initial continuation drained');
  assert.equal(h.rafQueue.length, 0);

  // Positive control: while focused, parsed() DOES queue a continuation.
  port.enqueued(3);
  port.parsed(3);
  assert.equal(h.rafQueue.length, 1, 'focused software-caret tab must schedule continuation on parsed()');
  h.drainRaf();
  assert.equal(h.rafQueue.length, 0);

  // Background/unfocused tab: once continuationQueued is false, parsed() must
  // NOT schedule hidden WebGL renders.
  h.coreBrowserService.isFocused = false;
  port.enqueued(4);
  port.parsed(4);
  assert.equal(h.rafQueue.length, 0, 'unfocused software-caret tab must not schedule continuation');
});

test('_inkFeed releases idle background observer once unread and no WebGL adapter is attached (issue #85)', async t => {
  const ctx = loadVm();
  vm.runInContext(source('restore-content.js'), ctx);
  vm.runInContext(source('ink-caret-observer.js'), ctx);
  ctx.applyHighlight = data => data;

  const active = wiredTab(ctx, 't_active', 'local_active', '');
  const bg = wiredTab(ctx, 't_bg', 'ssh_bg', '', { type: 'ssh' });
  bg.term = new globalThis.TabbyXterm.Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  t.after(() => bg.term.dispose());
  bg._smoothCursor = null; // No WebGL adapter (hidden past grace / LRU evicted)
  ctx.TabManager.activeId = active.id;

  // First chunk while unread=false builds observer to evaluate unread state.
  ctx.__emit('pty-output', { tabId: 'ssh_bg', data: 'first line\r\n' });
  assert.ok(bg._inkObserver, 'observer is created while tracking unread');
  await new Promise(resolve => bg.term.write('', resolve));
  assert.equal(bg._bgUnread, true);

  // Subsequent chunk on already-unread background tab drops observer and skips VT scanning.
  ctx.__emit('pty-output', { tabId: 'ssh_bg', data: 'second line\r\n' });
  assert.equal(bg._inkObserver, null, 'idle background observer must be released');

  // Returning to the tab and leaving it again re-arms unread tracking and rebuilds cleanly.
  bg._bgUnread = false;
  bg._bgUnreadPendingVisit = false;
  ctx.__emit('pty-output', { tabId: 'ssh_bg', data: 'third line\r\n' });
  assert.ok(bg._inkObserver, 'observer cleanly rebuilds when unread tracking resumes');
  await new Promise(resolve => bg.term.write('', resolve));
  assert.equal(bg._bgUnread, true);
});

test('pty-output skips _contentBuffer capture when restoreLocalContent is off and disabling clears retained buffers', () => {
  const ctx = loadVm();
  vm.runInContext(source('restore-content.js'), ctx);
  ctx.applyHighlight = data => data;
  ctx._settingsConfig.restoreLocalContent = false;

  const tab = wiredTab(ctx, 't_ssh', 'ssh_1', '', { type: 'ssh' });
  ctx.__emit('pty-output', { tabId: 'ssh_1', data: 'normal output while opt-out\r\n' });
  assert.equal(tab._contentBuffer, '', 'no plaintext captured when restoreLocalContent is false');

  // Entering alt screen while opt-out must still track _altScreen for later opt-in.
  ctx.__emit('pty-output', { tabId: 'ssh_1', data: '\x1b[?1049hTUI FRAME' });
  assert.equal(tab._altScreen, true);

  ctx._settingsConfig.restoreLocalContent = true;
  ctx.__emit('pty-output', { tabId: 'ssh_1', data: 'STILL IN TUI' });
  assert.equal(tab._contentBuffer, '', 'alt-screen gate remains accurate after opt-in');
  ctx.__emit('pty-output', { tabId: 'ssh_1', data: '\x1b[?1049lBACK TO NORMAL\r\n' });
  assert.match(tab._contentBuffer, /BACK TO NORMAL/);

  // Toggling restoreLocalContent off via saveTerminal clears retained _contentBuffer.
  ctx.getToggle = id => id !== 'toggle-restore-local';
  ctx.TabManager.profiles = [];
  ctx.document.getElementById = () => null;
  ctx.ipcRenderer.invoke = (cmd) => (cmd.startsWith('save-') ? Promise.resolve() : new Promise(() => {}));
  vm.runInContext(source('color-utils.js'), ctx, { filename: 'color-utils.js' });
  vm.runInContext(source('settings-dropdown.js'), ctx, { filename: 'settings-dropdown.js' });
  vm.runInContext(source('settings.js'), ctx, { filename: 'settings.js' });
  ctx.saveTerminal();
  assert.equal(tab._contentBuffer, '', 'turning off restoreLocalContent must clear retained _contentBuffer');
});

test('highlight regex cache reuses compiled RegExp without d flag, evicts FIFO, guards non-strings, and short-circuits protected alt-screen lines', () => {
  const fresh = buildHighlightRegex('ERROR', false, false);
  assert.equal(fresh.flags, 'gi', 'unused indices (d) flag must not be enabled');

  const c1 = _getCachedHighlightRegex('ERROR', false, false);
  const c2 = _getCachedHighlightRegex('ERROR', false, false);
  assert.equal(c1, c2, 'identical rule compiles once and reuses cached RegExp');
  assert.equal(_getCachedHighlightRegex('([bad', true, false), null, 'invalid regex caches null');
  assert.equal(_getCachedHighlightRegex('([bad', true, false), null);

  // Non-string rule.text must fail closed without poisoning literal 'undefined'.
  assert.equal(_getCachedHighlightRegex(undefined, false, false), null);
  const literalUndef = _getCachedHighlightRegex('undefined', false, false);
  assert.ok(literalUndef instanceof RegExp, 'literal "undefined" rule stays unpoisoned');

  // Bounded FIFO eviction actually replaces oldest entry past MAX_HIGHLIGHT_REGEX_CACHE.
  const firstKw0 = _getCachedHighlightRegex('kw_evict_0', false, true);
  for (let i = 1; i <= MAX_HIGHLIGHT_REGEX_CACHE + 5; i++) {
    assert.ok(_getCachedHighlightRegex(`kw_evict_${i}`, false, true));
  }
  const recompiledKw0 = _getCachedHighlightRegex('kw_evict_0', false, true);
  assert.notEqual(recompiledKw0, firstKw0, 'oldest cache entry must be evicted once cap is exceeded');

  // Alternate-screen fully protected line short-circuits without decorating.
  const altStream = createHighlightStreamState();
  const rules = [{ id: 'r1', text: 'ERROR', enabled: true, isRegExp: false, isCaseSensitive: false, foreground: true, foregroundColor: '#ff0000' }];
  applyHighlightToLine('\x1b[?1049h', rules, altStream.sgr, altStream, true);
  assert.equal(altStream.alternate, true);
  assert.equal(applyHighlightToLine('ERROR inside alt screen', rules, altStream.sgr, altStream, true), 'ERROR inside alt screen');

  // Single-line and no-rules fast paths in highlight.js keep exact cross-chunk SGR/escape parity.
  const ctx = {
    createHighlightStreamState,
    applyHighlightToLine,
    scanHighlightLine,
    ipcRenderer: { once() {}, send() {} },
    document: { getElementById: () => null },
    showToast() {},
  };
  vm.createContext(ctx);
  vm.runInContext(source('highlight.js'), ctx, { filename: 'highlight.js' });
  const setRules = vm.runInContext('(r, s) => { _highlightRules = r; _highlightSettings = s; }', ctx);

  // Disabled highlight still tracks cross-chunk SGR through the single-pass fast path.
  setRules(rules, { highlightEnabled: false, highlightAlternateDisable: true });
  assert.equal(ctx.applyHighlight('\x1b[32mgreen line\nnext ', 'tab1'), '\x1b[32mgreen line\nnext ');
  // Re-enabling on a single-line chunk must restore carried green SGR after ERROR.
  setRules(rules, { highlightEnabled: true, highlightAlternateDisable: true });
  const singleOut = ctx.applyHighlight('ERROR tail', 'tab1');
  assert.ok(singleOut.includes('\x1b[38;2;255;0;0mERROR\x1b[32m tail'), `expected carried green restore, got: ${JSON.stringify(singleOut)}`);
});
