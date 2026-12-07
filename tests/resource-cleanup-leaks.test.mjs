// Step 0.2 regression tests: memory leaks and resource cleanup on tab/pane
// close, reconnect, and smooth-cursor disposal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadVm, wiredTab, wiredSplitTab } from './helpers/renderer-vm.mjs';

const require = createRequire(import.meta.url);
const win32Input = require('../src/renderer/win32-input.js');
const { createXtermWebglSmoothCursor } = require('../src/renderer/xterm-smooth-cursor.js');
const { SmoothCursorMotion } = require('../src/renderer/smooth-cursor-overlay.js');

function readSearchInternals(ctx) {
    return ctx.__eval('() => ({ owner: _searchOwnerTerm, selection: _searchSelection, lastQuery: _searchLastQuery })')();
}

test('closeTab releases _searchOwnerTerm and _searchSelection for the disposed terminal only', () => {
    const ctx = loadVm();
    const t1 = wiredTab(ctx, 'tab_1', 'local_1', 'hello needle world\n');
    const t2 = wiredTab(ctx, 'tab_2', 'local_2', 'other buffer\n');
    const t3 = wiredTab(ctx, 'tab_3', 'local_3', 'keepalive\n');
    ctx.TabManager.activeId = t1.id;

    // Open search bar and match on t1.
    ctx.openSearch();
    ctx.__searchInput.value = 'needle';
    ctx.doSearch();
    let state = readSearchInternals(ctx);
    assert.equal(state.owner, t1.term, 't1 owns the active search');
    assert.equal(state.selection?.term, t1.term, 'search selection tracks t1');
    assert.equal(ctx.__searchCount.textContent, '1/1');

    // Closing an unrelated tab (t2) must not disturb t1's search state.
    ctx.TabManager.closeTab(t2.id);
    ctx.__tq.advance(500);
    state = readSearchInternals(ctx);
    assert.equal(state.owner, t1.term, 'closing unrelated tab preserves active search owner');
    assert.equal(state.selection?.term, t1.term);

    // Close t1 in the background (activeId moved to t3 without a search refresh
    // — e.g. empty query or hidden bar): _disposeTerminal must still release
    // the strong references to t1.term instead of pinning the disposed Terminal.
    ctx.TabManager.activeId = t3.id;
    ctx.TabManager.closeTab(t1.id);
    ctx.__tq.advance(500);
    state = readSearchInternals(ctx);
    assert.equal(state.owner, null, 'disposed terminal must not stay pinned in _searchOwnerTerm');
    assert.equal(state.selection, null, 'disposed terminal must not stay pinned in _searchSelection');
    assert.equal(ctx.__searchCount.textContent, '', 'stale search count cleared');
    assert.ok(t3.term && !t3.term.disposed);
});

test('_closePane releases search strong references for the closed pane terminal', () => {
    const ctx = loadVm();
    const { tab, p1, p2 } = wiredSplitTab(ctx, 'tab_s', 'local_a', 'alpha\n', 'local_b', 'beta needle\n');
    ctx.TabManager.activeId = tab.id;
    p1.focused = false;
    p2.focused = true;

    ctx.openSearch();
    ctx.__searchInput.value = 'needle';
    ctx.doSearch();
    assert.equal(readSearchInternals(ctx).owner, p2.term);

    ctx.TabManager._closePane(tab.id, p2.id);
    const state = readSearchInternals(ctx);
    assert.equal(state.owner, null, 'closing searched pane releases _searchOwnerTerm');
    assert.equal(state.selection, null, 'closing searched pane releases _searchSelection');
});

test('_reconnectPane disconnects body._resizeObserver before clearing DOM and cleans backend caches', () => {
    const ctx = loadVm();
    const clearedAlt = [];
    ctx.clearAlternateScreen = (id) => clearedAlt.push(id);
    ctx.__win32Input = win32Input;

    const { tab, p1, p2 } = wiredSplitTab(ctx, 'tab_ssh', 'ssh_1', 'a\n', 'ssh_2', 'b\n');
    tab.type = 'ssh';
    p2.type = 'ssh';
    p2._sshHost = '10.0.0.2';
    p2._sshUser = 'root';
    p2._sshPort = 22;
    ctx.ptyBuffers['ssh_2'] = 'buffered';
    win32Input.markGated('ssh_2');

    const body = ctx.document.getElementById('pane-body_' + p2.id);
    let disconnected = 0;
    body._resizeObserver = { disconnect() { disconnected += 1; } };

    ctx.TabManager.activeId = tab.id;
    p1.focused = false;
    p2.focused = true;
    ctx.openSearch();
    ctx.__searchInput.value = 'b';
    ctx.doSearch();
    assert.equal(readSearchInternals(ctx).owner, p2.term);

    ctx.TabManager._reconnectPane(tab.id, p2.id);

    assert.equal(disconnected, 1, '_reconnectPane must disconnect previous ResizeObserver');
    assert.equal(body._resizeObserver, null, 'body._resizeObserver reference cleared');
    assert.equal(ctx.ptyBuffers['ssh_2'], undefined, 'old ptyBuffers entry released');
    assert.ok(clearedAlt.includes('ssh_2'), 'old highlight stream cleared on pane reconnect');
    assert.equal(win32Input.isGated('ssh_2'), false, 'old win32 gate entry cleared');
    assert.equal(readSearchInternals(ctx).owner, null, 'search owner cleared on pane reconnect');
});

test('reconnectTab cleans backend caches even when clearOnConnect is false', () => {
    const ctx = loadVm();
    const clearedAlt = [];
    ctx.clearAlternateScreen = (id) => clearedAlt.push(id);
    ctx.__win32Input = win32Input;

    ctx.TabManager.sshProfiles = [{ id: 'prof_keep', host: '10.0.0.1', username: 'u', clearOnConnect: false }];
    const tab = wiredTab(ctx, 'tab_keep', 'ssh_old', 'content\n', {
        type: 'ssh', host: '10.0.0.1', port: 22, user: 'u', sshProfileId: 'prof_keep',
    });
    ctx.ptyBuffers['ssh_old'] = 'stale';
    win32Input.markGated('ssh_old');

    ctx.TabManager.reconnectTab(tab.id);

    assert.equal(tab.tabId, null);
    assert.equal(ctx.ptyBuffers['ssh_old'], undefined, 'stale ptyBuffers removed even when preserving content');
    assert.ok(clearedAlt.includes('ssh_old'), 'stale highlight stream cleared');
    assert.equal(win32Input.isGated('ssh_old'), false, 'stale win32 gate removed');
});

test('closeTab cancels pending resize/fit timers and cleans highlight & win32 caches', () => {
    const ctx = loadVm();
    const clearedAlt = [];
    ctx.clearAlternateScreen = (id) => clearedAlt.push(id);
    ctx.__win32Input = win32Input;

    const tab = wiredTab(ctx, 'tab_t', 'local_t', 'hi\n');
    const keep = wiredTab(ctx, 'tab_keep2', 'local_k', 'ok\n');
    win32Input.markGated('local_t');
    ctx.ptyBuffers['local_t'] = 'leftover';

    // Arm settle timer, resize debounce timer, and post-replay fit timer.
    ctx._scheduleSettleResize(tab);
    tab.term.resize(100, 30);
    tab.term._ztermNeedsPostReplayFit = true;
    ctx._schedulePostReplayFit(tab.term);
    assert.ok(tab._resizeSettleTimer, 'settle timer armed');
    assert.ok(tab.term._ztermResizeDebounceTimer, 'resize debounce timer armed');
    assert.ok(tab.term._ztermPostReplayFitTimer, 'post-replay timer armed');

    const closedTerm = tab.term;
    const sentBefore = ctx.__sends.length;
    ctx.TabManager.closeTab(tab.id);
    ctx.__tq.advance(2000);

    assert.equal(tab.tabId, null, 'tab.tabId nulled on close');
    assert.equal(tab.fitAddon, null, 'tab.fitAddon nulled on close');
    assert.equal(closedTerm._ztermDisposed, true, 'closed term marked disposed');
    assert.equal(tab._resizeSettleTimer, null, 'settle timer cleared on close');
    assert.equal(closedTerm._ztermResizeDebounceTimer, null, 'resize debounce timer cleared');
    assert.equal(closedTerm._ztermPostReplayFitTimer, null, 'post-replay fit timer cleared');
    assert.equal(closedTerm._ztermInitFitTimer, null, 'init fit timer cleared');
    assert.equal(closedTerm._ztermFallbackResizeTimer, null, 'fallback resize timer cleared');
    assert.ok(clearedAlt.includes('local_t'), 'highlight stream cleared on closeTab');
    assert.equal(win32Input.isGated('local_t'), false, 'win32 gate cleared on closeTab');
    assert.equal(ctx.ptyBuffers['local_t'], undefined, 'ptyBuffers cleared on closeTab');

    const strayResizes = ctx.__sends.slice(sentBefore).filter(s => s.cmd === 'pty-resize' && s.payload?.tabId === 'local_t');
    assert.equal(strayResizes.length, 0, 'closed tab must not emit stray pty-resize after timers advance');
    assert.ok(!keep.term.disposed);
});

test('pty-exit clears win32-input gate entry for the exited local session', () => {
    const ctx = loadVm();
    ctx.__win32Input = win32Input;
    const tab = wiredTab(ctx, 'tab_exit', 'local_exit', '');
    win32Input.markGated('local_exit');
    assert.equal(win32Input.isGated('local_exit'), true);

    ctx.__emit('pty-exit', { tabId: 'local_exit' });
    assert.equal(win32Input.isGated('local_exit'), false, 'pty-exit clears gatedSessions entry');
    assert.equal(tab.connected, false);
});

test('xterm-smooth-cursor dispose cancels a pending requestAnimationFrame continuation', () => {
    const cancelled = [];
    let nextId = 41;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = () => ++nextId;
    globalThis.cancelAnimationFrame = (id) => cancelled.push(id);
    try {
        const renderer = {
            renderRows() {},
            _requestRedrawViewport() {},
            _gl: { SCISSOR_TEST: 0x0c11, enable() {}, disable() {}, scissor() {}, isEnabled() { return false; } },
            _canvas: { width: 800, height: 600 },
            _rectangleRenderer: { value: { _verticesCursor: { attributes: new Float32Array(32), count: 0 }, _cursorFloat: new Float32Array(4), _addRectangleFloat() {}, renderCursor() {} } },
            _glyphRenderer: { value: { _vertices: {}, _activeBuffer: {}, _updateCell() {}, render() {} } },
            _coreService: { isCursorHidden: false, isCursorInitialized: true },
            _coreBrowserService: { isFocused: true },
            _themeService: { colors: { cursor: { rgba: 0xffffffff }, cursorAccent: { rgba: 0xff000000 }, background: { rgba: 0xff000000 }, foreground: { rgba: 0xffffffff } } },
            _devicePixelRatio: 1,
            dimensions: { css: { cell: { width: 8, height: 16 } }, device: { cell: { width: 8, height: 16 }, canvas: { width: 800, height: 600 } } },
        };
        let onScrollCb = null;
        const terminal = {
            cols: 80, rows: 24,
            options: { cursorStyle: 'bar' },
            buffer: { active: { type: 'normal', baseY: 0, viewportY: 0, cursorX: 0, cursorY: 0 } },
            _core: {
                _renderService: { _renderer: { value: renderer } },
                optionsService: { onSpecificOptionChange: () => ({ dispose() {} }) },
            },
            onScroll: (cb) => { onScrollCb = cb; return { dispose() {} }; },
            onResize: () => ({ dispose() {} }),
            onBufferChange: () => ({ dispose() {} }),
        };
        const adapter = createXtermWebglSmoothCursor({
            terminal,
            addon: { _renderer: renderer },
            MotionClass: SmoothCursorMotion,
            reducedMotionQuery: { matches: false, addEventListener() {}, removeEventListener() {} },
        });
        // Trigger scheduleContinuation via terminal.onScroll -> requestSnap().
        assert.equal(typeof onScrollCb, 'function');
        onScrollCb();
        assert.equal(nextId, 42, 'one continuation rAF was queued');
        adapter.dispose();
        assert.deepEqual(cancelled, [42], 'dispose() must cancel the pending rAF handle');
    } finally {
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCancel;
    }
});

test('addPaneRelativeTo and _moveTerminalToTab disconnect single-wrap ResizeObservers before DOM removal', () => {
    const ctx = loadVm();
    class TrackRO {
        constructor() { this.disconnected = false; }
        observe() {}
        disconnect() { this.disconnected = true; }
    }
    ctx.ResizeObserver = TrackRO;

    const tab = wiredTab(ctx, 'tab_split_ro', 'local_ro1', 'hi\n');
    const oldWrap = ctx.document.getElementById('wrap_' + tab.id);
    assert.ok(oldWrap && oldWrap._resizeObserver, 'single tab wrap has ResizeObserver');
    assert.equal(oldWrap._resizeObserver.disconnected, false);

    ctx.TabManager.addPaneRelativeTo(tab, 'r');
    assert.equal(oldWrap._resizeObserver.disconnected, true, 'addPaneRelativeTo disconnects wrap ResizeObserver before removing wrap');

    // Cross-tab drag of single tab onto another single tab disconnects both wraps.
    const src = wiredTab(ctx, 'tab_drag_src', 'local_src', 's\n');
    const tgt = wiredTab(ctx, 'tab_drag_tgt', 'local_tgt', 't\n');
    const srcWrap = ctx.document.getElementById('wrap_' + src.id);
    const tgtWrap = ctx.document.getElementById('wrap_' + tgt.id);
    assert.ok(srcWrap._resizeObserver && tgtWrap._resizeObserver);
    ctx.TabManager._moveTerminalToTab(src.id, tgt.id, 'r', null);
    assert.equal(srcWrap._resizeObserver.disconnected, true, 'source wrap ResizeObserver disconnected on drag');
    assert.equal(tgtWrap._resizeObserver.disconnected, true, 'target wrap ResizeObserver disconnected on drag');
});

test('reconnectTab with clearOnConnect clears _inkObserverTerm and _inkObserverAdapter so disposed Terminal is not retained', () => {
    const ctx = loadVm();
    const tab = wiredTab(ctx, 'tab_ink_rec', 'ssh_ink_1', 'hi\n', {
        type: 'ssh', host: '10.0.0.2', port: 22, user: 'root', sshProfileId: 'p_ink',
    });
    ctx.TabManager.sshProfiles = [{ id: 'p_ink', clearOnConnect: true }];
    const oldTerm = tab.term;
    tab._inkObserver = { feed() {} };
    tab._inkObserverAdapter = { id: 'old-adapter' };
    tab._inkObserverTerm = oldTerm;
    tab._inkWrites = [];

    ctx.TabManager.reconnectTab(tab.id);
    assert.equal(oldTerm.disposed, true);
    assert.equal(tab.term, null);
    assert.equal(tab._inkObserver, null, '_inkObserver cleared on dispose');
    assert.equal(tab._inkObserverAdapter, null, '_inkObserverAdapter cleared on dispose');
    assert.equal(tab._inkObserverTerm, null, '_inkObserverTerm cleared so disposed Terminal is not retained');
    assert.equal(tab._inkWrites, null, '_inkWrites cleared on dispose');
});

test('closing a split tab right after _maximizePane suppresses disposed fit and stray pty-resize', () => {
    const ctx = loadVm();
    const { tab, p1 } = wiredSplitTab(ctx, 'tab_max_close', 'local_m1', 'a\n', 'local_m2', 'b\n');
    const keep = wiredTab(ctx, 'tab_keep_max', 'local_km', 'k\n');
    ctx.__tq.advance(500);

    // Arm _maximizePane's 220ms timer, then close the split tab immediately.
    ctx.TabManager._maximizePane(tab.id, p1.id);
    const p1Term = p1.term;
    const sentBefore = ctx.__sends.length;
    ctx.TabManager.closeTab(tab.id);
    ctx.__tq.advance(2000);

    assert.equal(p1.fitAddon, null, 'split pane fitAddon nulled on closeTab');
    assert.equal(p1.tabId, null, 'split pane tabId nulled on closeTab');
    assert.equal(p1Term._ztermDisposed, true, 'split pane term marked disposed');
    assert.equal(p1Term.disposed, true, 'split pane term disposed');
    const stray = ctx.__sends.slice(sentBefore).filter(s => s.cmd === 'pty-resize' && (s.payload?.tabId === 'local_m1' || s.payload?.tabId === 'local_m2'));
    assert.equal(stray.length, 0, 'closed split tab emits no stray pty-resize from _maximizePane timer');
    assert.equal(keep.term.disposed, false);
});
