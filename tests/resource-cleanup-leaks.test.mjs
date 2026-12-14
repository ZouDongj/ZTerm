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

test('closing a split tab right after _maximizePane suppresses disposed fit and stray pty-resize across real 200ms fade window', () => {
    const ctx = loadVm();
    const { tab, p1 } = wiredSplitTab(ctx, 'tab_max_close', 'local_m1', 'a\n', 'local_m2', 'b\n');
    const keep = wiredTab(ctx, 'tab_keep_max', 'local_km', 'k\n');
    ctx.__tq.advance(500);

    // Mount a real .tab[data-tab] DOM node so closeTab enters the 200ms fade
    // window (_closingTabs.has(tab.id)) instead of immediate splice.
    const tabEl = ctx.document.createElement('div');
    tabEl.classList.add('tab');
    tabEl.dataset.tab = tab.id;
    tabEl.setAttribute('data-tab', tab.id);
    ctx.document.body.appendChild(tabEl);

    // Arm _maximizePane's 220ms timer at t=500 (fires at t=720), then advance
    // 100ms (t=600) and call closeTab (fade doRemove fires at t=800). That
    // forces _maximizePane's callback to fire at t=720 strictly INSIDE the
    // [600, 800) closing fade window while p1.term is still alive, proving the
    // `_closingTabs.has(tab.id)` guard (not disposal alone) blocks pty-resize.
    ctx.TabManager._maximizePane(tab.id, p1.id);
    ctx.__tq.advance(100);
    const p1Term = p1.term;
    const sentBefore = ctx.__sends.length;
    ctx.TabManager.closeTab(tab.id);
    assert.equal(ctx.TabManager._closingTabs.has(tab.id), true, 'closeTab entered real 200ms fade window');

    // Advance +150ms (t=750): _maximizePane fired at t=720 while tab is still fading!
    ctx.__tq.advance(150);
    assert.equal(ctx.TabManager._closingTabs.has(tab.id), true, 'still inside 200ms fade window after _maximizePane timer fired');
    assert.equal(p1Term.disposed, false, 'p1.term was still live when _maximizePane fired at t=720');
    const strayMidFade = ctx.__sends.slice(sentBefore).filter(s => s.cmd === 'pty-resize' && (s.payload?.tabId === 'local_m1' || s.payload?.tabId === 'local_m2'));
    assert.equal(strayMidFade.length, 0, '_closingTabs guard suppressed pty-resize inside 200ms fade window');

    // Finish the fade window and verify full disposal + zero stray resizes.
    ctx.__tq.advance(2000);

    assert.equal(p1.fitAddon, null, 'split pane fitAddon nulled on closeTab');
    assert.equal(p1.tabId, null, 'split pane tabId nulled on closeTab');
    assert.equal(p1Term._ztermDisposed, true, 'split pane term marked disposed');
    assert.equal(p1Term.disposed, true, 'split pane term disposed');
    const stray = ctx.__sends.slice(sentBefore).filter(s => s.cmd === 'pty-resize' && (s.payload?.tabId === 'local_m1' || s.payload?.tabId === 'local_m2'));
    assert.equal(stray.length, 0, 'closed split tab emits no stray pty-resize from _maximizePane timer');
    assert.equal(keep.term.disposed, false);
});

test('addPaneRelativeTo + _closePane and _moveTerminalToTab release parent tab _inkObserver* and _caretFilter references (M1)', () => {
    const ctx = loadVm();
    const tab = wiredTab(ctx, 'tab_m1_split', 'local_m1_1', 'hello\n');
    const origTerm = tab.term;
    tab._inkObserver = { feed() {} };
    tab._inkObserverAdapter = { id: 'adapter-1' };
    tab._inkObserverTerm = origTerm;
    tab._inkWrites = ['pending'];
    tab._caretFilter = { push: (d) => d };

    // Promote single tab to split -> parent tab drops all 5 single-tab ink/caret refs.
    ctx.TabManager.addPaneRelativeTo(tab, 'r');
    assert.equal(tab._inkObserver, null, 'parent tab._inkObserver cleared on split promotion');
    assert.equal(tab._inkObserverAdapter, null, 'parent tab._inkObserverAdapter cleared on split promotion');
    assert.equal(tab._inkObserverTerm, null, 'parent tab._inkObserverTerm cleared on split promotion');
    assert.equal(tab._inkWrites, null, 'parent tab._inkWrites cleared on split promotion');
    assert.equal(tab._caretFilter, undefined, 'parent tab._caretFilter deleted on split promotion');

    // Close the promoted original pane -> surviving parent tab must not retain origTerm.
    const panes = ctx.getAllPanes(tab);
    const origPane = panes.find(p => p.term === origTerm);
    const newPane = panes.find(p => p !== origPane);
    newPane.tabId = 'local_m1_2';
    ctx.wireTerminalToPane(tab, newPane);
    ctx.TabManager._closePane(tab.id, origPane.id);
    ctx.__tq.advance(500);
    assert.equal(origTerm.disposed, true, 'closed original pane terminal disposed');
    assert.notEqual(tab._inkObserverTerm, origTerm, 'parent tab does not retain disposed Terminal');
    assert.equal(tab._inkObserverAdapter, null, 'parent tab does not retain disposed SmoothCursor adapter');

    // Same symmetry when _moveTerminalToTab promotes targetTab from single tab to split.
    const src = wiredTab(ctx, 'tab_m1_src', 'local_m1_src', 's\n');
    const tgt = wiredTab(ctx, 'tab_m1_tgt', 'local_m1_tgt', 't\n');
    tgt._inkObserver = { feed() {} };
    tgt._inkObserverAdapter = { id: 'tgt-adapter' };
    tgt._inkObserverTerm = tgt.term;
    tgt._inkWrites = ['x'];
    tgt._caretFilter = { push: (d) => d };
    ctx.TabManager._moveTerminalToTab(src.id, tgt.id, 'r', null);
    assert.equal(tgt._inkObserver, null);
    assert.equal(tgt._inkObserverAdapter, null);
    assert.equal(tgt._inkObserverTerm, null);
    assert.equal(tgt._inkWrites, null);
    assert.equal(tgt._caretFilter, undefined);
});

test('M2 symmetry: wireTerminal disconnects old wrap observer, _syncFitAndReportSize honors _ztermDisposed, and migrated panes stop init-fit timers', () => {
    const ctx = loadVm();
    class TrackRO {
        constructor() { this.disconnected = false; }
        observe() {}
        disconnect() { this.disconnected = true; }
    }
    ctx.ResizeObserver = TrackRO;

    // 1. wireTerminal self-healing removes duplicate wrap_<id> after disconnecting its observer.
    const tab = wiredTab(ctx, 'tab_m2_wrap', 'local_m2_1', 'a\n');
    const firstWrap = ctx.document.getElementById('wrap_' + tab.id);
    assert.ok(firstWrap && firstWrap._resizeObserver);
    ctx.wireTerminal(tab, 'local_m2_2');
    assert.equal(firstWrap._resizeObserver.disconnected, true, 'wireTerminal disconnects old wrap ResizeObserver before removing it');

    // 2. _syncFitAndReportSize skips a terminal already marked _ztermDisposed (staggered close window).
    // Give parentEl non-zero dimensions and run a live positive control first so
    // the test cannot pass vacuously when clientWidth === 0.
    const disposedTab = wiredTab(ctx, 'tab_m2_disp', 'local_m2_d', 'd\n');
    disposedTab.term.element.parentElement._cw = 800;
    disposedTab.term.element.parentElement._ch = 400;
    let proposedCalled = 0;
    disposedTab.fitAddon.proposeDimensions = () => { proposedCalled += 1; return { cols: 80, rows: 24 }; };
    disposedTab.term._ztermReplayPending = true;
    ctx._syncFitAndReportSize(disposedTab, null);
    ctx.__tq.advance(50);
    assert.equal(proposedCalled, 1, 'positive control: live replay-pending terminal calls proposeDimensions');

    disposedTab.term._ztermDisposed = true;
    ctx._syncFitAndReportSize(disposedTab, null);
    ctx.__tq.advance(50);
    assert.equal(proposedCalled, 1, '_syncFitAndReportSize skips terminal marked _ztermDisposed');

    // 3. _extractPaneToTab and _exitSplit cancel pending wireTerminalToPane init-fit timers on detached panes.
    const splitTab = wiredTab(ctx, 'tab_m2_split', 'local_m2_s1', 's1\n');
    ctx.TabManager.addPaneRelativeTo(splitTab, 'r');
    const [sp1, sp2] = ctx.getAllPanes(splitTab);
    sp2.tabId = 'local_m2_s2';
    ctx.wireTerminalToPane(splitTab, sp2);
    assert.ok(sp2.term._ztermInitFitTimer, 'wireTerminalToPane armed 300ms init-fit timer');
    ctx.TabManager._extractPaneToTab(splitTab.id, sp2.id);
    assert.equal(sp2._retired, true, 'detached pane marked retired on extract');
    assert.equal(sp2.term._ztermInitFitTimer, null, 'extract cancelled pending pane init-fit timer immediately');

    const exitTab = wiredTab(ctx, 'tab_m2_exit', 'local_m2_e1', 'e1\n');
    ctx.TabManager.addPaneRelativeTo(exitTab, 'r');
    const [ep1, ep2] = ctx.getAllPanes(exitTab);
    ep2.tabId = 'local_m2_e2';
    ctx.wireTerminalToPane(exitTab, ep2);
    ep1.term._ztermInitFitTimer = ctx.setTimeout(() => {}, 300);
    ctx.TabManager._exitSplit(exitTab);
    assert.equal(ep1._retired, true, 'surviving pane shell marked retired on _exitSplit');
    assert.equal(ep1.term._ztermInitFitTimer, null, '_exitSplit cancelled pending pane init-fit timer immediately');

    // 4. closeTab dead-shell / empty-split reset disconnects stale observers and clears resize timers (M2.3).
    const soloCtx = loadVm();
    soloCtx.ResizeObserver = TrackRO;
    const deadTab = wiredTab(soloCtx, 'tab_m2_dead', 'local_m2_dead', '');
    const staleWrap = soloCtx.document.getElementById('wrap_' + deadTab.id);
    assert.ok(staleWrap && staleWrap._resizeObserver);
    soloCtx._scheduleSettleResize(deadTab);
    assert.ok(deadTab._resizeSettleTimer, 'settle timer armed before dead-shell reset');
    // Simulate a terminal-less dead shell (all panes gone, nothing pending).
    deadTab.term = null;
    deadTab.fitAddon = null;
    deadTab.tabId = null;
    deadTab._ptyRequestId = null;
    soloCtx.TabManager.closeTab(deadTab.id);
    assert.equal(staleWrap._resizeObserver.disconnected, true, 'dead-shell reset disconnects stale wrap ResizeObserver');
    assert.equal(deadTab._resizeSettleTimer, null, 'dead-shell reset clears pending resize settle timer');
});

test('_maximizePane 220ms timer skips retired panes and guards overlapping transitions with sequence tokens', () => {
    const ctx = loadVm();

    // Positive control: a live, non-retired pane emits pty-resize at +220ms and resets _maximizing.
    const live = wiredSplitTab(ctx, 'tab_max_live', 'local_ml1', 'a\n', 'local_ml2', 'b\n');
    ctx.__tq.advance(500);
    const liveBefore = ctx.__sends.length;
    ctx.TabManager._maximizePane(live.tab.id, live.p1.id);
    assert.equal(ctx.TabManager._maximizing, true, '_maximizing set during transition');
    ctx.__tq.advance(250);
    assert.equal(ctx.TabManager._maximizing, false, '_maximizing clears once timer settles');
    const liveResizes = ctx.__sends.slice(liveBefore).filter(s => s.cmd === 'pty-resize' && s.payload?.tabId === 'local_ml1');
    assert.equal(liveResizes.length, 1, 'positive control: live pane emits pty-resize when _maximizePane timer fires');

    // 1. Extract the maximized pane inside the 220ms window -> pane._retired suppresses stale pty-resize
    //    while _maximizing still clears to false when no newer maximize superseded it.
    // Relative to maximize (+0ms): extract runs at +50ms (its own 50ms fit runs at +100ms);
    // snapshot at +150ms so only the retired _maximizePane timer (+220ms) fires inside [+150ms, +250ms].
    const ext = wiredSplitTab(ctx, 'tab_max_ext', 'local_me1', 'a\n', 'local_me2', 'b\n');
    ctx.__tq.advance(500);
    ctx.TabManager._maximizePane(ext.tab.id, ext.p2.id);
    ctx.__tq.advance(50);
    ctx.TabManager._extractPaneToTab(ext.tab.id, ext.p2.id);
    assert.equal(ext.p2._retired, true, 'extracted pane marked retired');
    ctx.__tq.advance(100); // +150ms: extract's 50ms fit settled; _maximizePane timer pending at +220ms
    const extBeforeMaxFire = ctx.__sends.length;
    ctx.__tq.advance(100); // +250ms: crosses _maximizePane timer at +220ms
    assert.equal(ctx.TabManager._maximizing, false, '_maximizing resets cleanly after retired-pane timer fires alone');
    const staleExt = ctx.__sends.slice(extBeforeMaxFire).filter(s => s.cmd === 'pty-resize' && s.payload?.tabId === 'local_me2');
    assert.equal(staleExt.length, 0, '_maximizePane timer emits no redundant pty-resize for retired extracted pane');

    // 2. Collapse split via _exitSplit inside the 220ms window -> surviving pane shell is retired.
    const col = wiredSplitTab(ctx, 'tab_max_col', 'local_mc1', 'a\n', 'local_mc2', 'b\n');
    ctx.__tq.advance(500);
    ctx.TabManager._maximizePane(col.tab.id, col.p1.id);
    ctx.__tq.advance(50);
    ctx.TabManager._exitSplit(col.tab);
    assert.equal(col.p1._retired, true, 'collapsed pane shell marked retired');
    ctx.__tq.advance(100); // +150ms: collapse's 50ms fit settled; _maximizePane timer pending at +220ms
    const colBeforeMaxFire = ctx.__sends.length;
    ctx.__tq.advance(100); // +250ms: crosses _maximizePane timer at +220ms
    assert.equal(ctx.TabManager._maximizing, false, '_maximizing resets cleanly after collapsed-pane timer fires alone');
    const staleCol = ctx.__sends.slice(colBeforeMaxFire).filter(s => s.cmd === 'pty-resize' && s.payload?.tabId === 'local_mc1');
    assert.equal(staleCol.length, 0, '_maximizePane timer emits no redundant pty-resize for retired collapsed pane');

    // 3. Rapid maximize(tabA) -> extract(tabA) -> maximize(tabB) must NOT let tabA's stale
    //    Timer #1 clear global _maximizing early while tabB's Timer #2 is still in flight.
    const tabA = wiredSplitTab(ctx, 'tab_max_seq_a', 'local_msa1', 'a\n', 'local_msa2', 'b\n');
    const tabB = wiredSplitTab(ctx, 'tab_max_seq_b', 'local_msb1', 'c\n', 'local_msb2', 'd\n');
    ctx.__tq.advance(500);
    ctx.TabManager._maximizePane(tabA.tab.id, tabA.p1.id); // Timer #1 at +220ms
    ctx.__tq.advance(50);
    ctx.TabManager._extractPaneToTab(tabA.tab.id, tabA.p1.id);
    ctx.__tq.advance(50); // +100ms
    ctx.TabManager._maximizePane(tabB.tab.id, tabB.p1.id); // Timer #2 at +320ms
    ctx.__tq.advance(150); // +250ms: Timer #1 (+220ms) has fired, Timer #2 (+320ms) is still active
    assert.equal(ctx.TabManager._maximizing, true, 'stale Timer #1 must not clear _maximizing while Timer #2 is active');
    ctx.__tq.advance(100); // +350ms: Timer #2 (+320ms) has now fired
    assert.equal(ctx.TabManager._maximizing, false, '_maximizing clears once the latest Timer #2 completes');

    // 4. Rapid maximize -> unmaximize on the same tab suppresses Timer #1's premature resize.
    const rapid = wiredSplitTab(ctx, 'tab_max_rapid', 'local_mr1', 'a\n', 'local_mr2', 'b\n');
    ctx.__tq.advance(500);
    ctx.TabManager._maximizePane(rapid.tab.id, rapid.p1.id); // Timer #1 at +220ms
    ctx.__tq.advance(100);
    const rapidBeforeToggle = ctx.__sends.length;
    ctx.TabManager._maximizePane(rapid.tab.id, rapid.p1.id); // unmaximize: Timer #2 at +320ms
    ctx.__tq.advance(150); // +250ms: Timer #1 fired while unmaximize transition is still in flight
    assert.equal(ctx.TabManager._maximizing, true, 'Timer #1 does not clear _maximizing during unmaximize transition');
    const prematureResizes = ctx.__sends.slice(rapidBeforeToggle).filter(s => s.cmd === 'pty-resize' && s.payload?.tabId === 'local_mr1');
    assert.equal(prematureResizes.length, 0, 'stale Timer #1 emits no premature pty-resize during rapid maximize->unmaximize');
    ctx.__tq.advance(100); // +350ms: Timer #2 fires and emits final settled resize
    assert.equal(ctx.TabManager._maximizing, false, '_maximizing clears after Timer #2 settles');
    const settledResizes = ctx.__sends.slice(rapidBeforeToggle).filter(s => s.cmd === 'pty-resize' && s.payload?.tabId === 'local_mr1');
    assert.equal(settledResizes.length, 1, 'final Timer #2 emits exactly one settled pty-resize');
});
