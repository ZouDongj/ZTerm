// ZTerm - terminal creation/wiring/search/sync-input (extracted verbatim from renderer.html, logic unchanged)
// Rendering engine: xterm.js + WebGL (the experimental libghostty WASM engine has been removed)

// ── Shared: re-sync xterm viewport geometry & DOM scrollTop ──
// Hiding a tab/pane via display:none collapses offsetHeight to 0 and resets
// DOM scrollTop to 0 without emitting a scroll event. Background output that
// runs Viewport._innerRefresh() while hidden computes .xterm-scroll-area height
// as round(rowH * lines) + (0 - canvas.height) — one full page too short — and
// leaves _ignoreNextScrollEvent dangling true. Re-syncing immediately on show
// (and after fit/renderer swaps) restores the scroll area, repairs stale
// renderer-dimension references across WebGL attach/dispose, flushes any
// paused-resize geometry, and reconciles scrollTop with buffer.ydisp without
// overriding an intentional scrolled-up position (issue #46).
function _syncTerminalViewport(term) {
    const core = term && term._core;
    const viewport = core && core.viewport;
    if (!core || !viewport) return;
    if (core._isDisposed || viewport._isDisposed) return;
    const vpEl = viewport._viewportElement;
    // Never refresh while detached or hidden: display:none yields
    // offsetHeight === 0 and would shrink .xterm-scroll-area by a full page.
    if (!vpEl || vpEl.isConnected === false || !(vpEl.offsetHeight > 0)) return;
    const rs = core._renderService;
    if (rs && typeof rs.hasRenderer === 'function' && !rs.hasRenderer()) return;
    try {
        const charSize = core._charSizeService;
        if (charSize && !charSize.hasValidSize && typeof charSize.measure === 'function') {
            charSize.measure();
        }
        if (rs && rs._pausedResizeTask && typeof rs._pausedResizeTask.flush === 'function') {
            rs._pausedResizeTask.flush();
        }
        if (rs && rs.dimensions) {
            viewport._renderDimensions = rs.dimensions;
        }
        const buf = core._bufferService && core._bufferService.buffer;
        if (buf && buf.lines) {
            viewport._lastRecordedBufferLength = buf.lines.length;
        }
        // Cancel any queued rAF before refreshing synchronously: xterm's
        // _refresh(true) runs _innerRefresh() first (which nulls
        // _refreshAnimationFrame) and only then checks the id to cancel it.
        if (viewport._refreshAnimationFrame !== null && viewport._refreshAnimationFrame !== undefined) {
            try {
                const win = (viewport._coreBrowserService && viewport._coreBrowserService.window) || window;
                win.cancelAnimationFrame(viewport._refreshAnimationFrame);
            } catch (e) {}
            viewport._refreshAnimationFrame = null;
        }
        const wasHidden = viewport._lastRecordedViewportHeight === 0
            || (vpEl.scrollTop === 0 && viewport._lastScrollTop > 0);
        if (wasHidden) viewport._ignoreNextScrollEvent = false;
        const hadIgnoreBefore = !!viewport._ignoreNextScrollEvent;
        const beforeTop = vpEl.scrollTop;
        if (typeof viewport._innerRefresh === 'function') {
            viewport._innerRefresh();
        } else if (typeof viewport.syncScrollArea === 'function') {
            viewport.syncScrollArea(true);
        }
        const afterTop = vpEl.scrollTop;
        viewport._lastScrollTop = afterTop;
        if (afterTop === beforeTop) {
            // Preserve a genuinely pending visible scroll event; otherwise
            // clear any flag left by a no-op clamped write (e.g. fractional
            // DPR or ydisp === 0) instead of adding a new dangling ignore flag.
            viewport._ignoreNextScrollEvent = !wasHidden && hadIgnoreBefore;
        }
    } catch (e) {}
}

function _syncActiveTabViewports() {
    if (typeof TabManager === 'undefined' || !TabManager || typeof TabManager.getActive !== 'function') return false;
    const tab = TabManager.getActive();
    if (!tab || tab.type === 'settings') return false;
    const terms = [];
    if (tab.splitRoot && typeof getAllPanes === 'function') {
        getAllPanes(tab).forEach(p => { if (p.term) terms.push(p.term); });
    } else if (tab.term) {
        terms.push(tab.term);
    }
    let needsRetry = false;
    for (const term of terms) {
        const vpEl = term._core && term._core.viewport && term._core.viewport._viewportElement;
        if (vpEl && vpEl.isConnected !== false && !(vpEl.offsetHeight > 0)) needsRetry = true;
        _syncTerminalViewport(term);
    }
    return needsRetry;
}

let _viewportVisibilityWired = false;
let _viewportVisibilityRaf = 0;
function _wireViewportVisibilitySync() {
    if (_viewportVisibilityWired) return;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    _viewportVisibilityWired = true;
    try {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'visible') return;
            // On Windows restore from SW_MINIMIZE, visibilitychange can fire
            // one frame before WM_SIZE commits non-zero layout height; retry
            // once on the next animation frame when an active viewport is 0px.
            if (_syncActiveTabViewports() && typeof requestAnimationFrame === 'function' && !_viewportVisibilityRaf) {
                _viewportVisibilityRaf = requestAnimationFrame(() => {
                    _viewportVisibilityRaf = 0;
                    if (document.visibilityState === 'visible') _syncActiveTabViewports();
                });
            }
        });
    } catch (e) {}
}

function _isTermDisposed(term) {
    return !term || term._isDisposed === true || term._core?._isDisposed === true || term.disposed === true || term._ztermDisposed === true;
}

// Recover a visible post-replay fit that was suppressed by an active layout,
// drag, or maximize animation. Retries on a bounded schedule until the flags
// clear and the terminal actually fits; stops if disposed, already fitted, or
// hidden (a later switchTo picks up _ztermNeedsPostReplayFit).
function _schedulePostReplayFit(term, attemptsLeft = 40) {
    if (_isTermDisposed(term) || !term._ztermNeedsPostReplayFit || term._ztermReplayPending) return;
    if (term._ztermPostReplayFitTimer) {
        clearTimeout(term._ztermPostReplayFitTimer);
        term._ztermPostReplayFitTimer = null;
    }
    if (attemptsLeft <= 0) return;
    term._ztermPostReplayFitTimer = setTimeout(() => {
        term._ztermPostReplayFitTimer = null;
        if (_isTermDisposed(term) || !term._ztermNeedsPostReplayFit || term._ztermReplayPending) return;
        const resolved = _resolveTermOwner(term);
        if (!resolved) return;
        const owner = resolved.owner;
        const parentEl = term.element ? term.element.parentElement : null;
        if (!parentEl || parentEl.clientWidth === 0 || parentEl.clientHeight === 0) return;
        if (_spannerDrag || TabManager._maximizing || _windowResizing || _sftpAnimating) {
            _schedulePostReplayFit(term, attemptsLeft - 1);
            return;
        }
        if (owner.fitAddon) _fitTermSync(term, owner.fitAddon, parentEl);
    }, 50);
}

// ── Shared: fit terminal + preserve scroll-to-bottom ──
function _fitWithScroll(term, fitAddon, parentEl) {
    if (!term || !fitAddon || !parentEl || _isTermDisposed(term)) return;
    // Defer fitting while restored scrollback is still queued in xterm's async
    // write buffer so narrowing cols mid-replay cannot wrap CR-redrawn lines.
    if (term._ztermReplayPending) return;
    if (parentEl.clientWidth === 0 || parentEl.clientHeight === 0) return;
    const neededPostReplayFit = term._ztermNeedsPostReplayFit === true;
    let canCompletePostReplayFit = neededPostReplayFit;
    if (neededPostReplayFit && typeof fitAddon.proposeDimensions === 'function') {
        try {
            const proposed = fitAddon.proposeDimensions();
            canCompletePostReplayFit = !!(proposed && proposed.cols >= 2 && proposed.rows >= 1);
        } catch (e) {
            canCompletePostReplayFit = false;
        }
    }
    const activeBuf = term.buffer && term.buffer.active;
    const hasBufferPos = !!activeBuf && Number.isFinite(activeBuf.viewportY) && Number.isFinite(activeBuf.baseY);
    let wasAtBottom;
    if (hasBufferPos) {
        // Use xterm's authoritative buffer position rather than DOM scrollTop,
        // which resets to 0 under display:none while the terminal is hidden.
        wasAtBottom = activeBuf.viewportY >= activeBuf.baseY;
    } else {
        const vp = parentEl.querySelector('.xterm-viewport');
        const dist = vp ? (vp.scrollHeight - vp.scrollTop - vp.clientHeight) : 0;
        const rowH = vp && term.rows ? (vp.clientHeight / term.rows) : 20;
        wasAtBottom = dist < rowH;
    }
    const colsBefore = term.cols, rowsBefore = term.rows;
    fitAddon.fit();
    const resized = term.cols !== colsBefore || term.rows !== rowsBefore;
    if (canCompletePostReplayFit) {
        term._ztermNeedsPostReplayFit = false;
        if (term._ztermPostReplayFitTimer) {
            clearTimeout(term._ztermPostReplayFitTimer);
            term._ztermPostReplayFitTimer = null;
        }
    }
    if (wasAtBottom && (resized || !hasBufferPos || activeBuf.viewportY < activeBuf.baseY)) {
        try { term.scrollToBottom(); } catch (e) {}
    }
    // Always re-sync viewport geometry & scrollTop even when cols/rows did not
    // change (returning from a hidden tab, sub-row height changes, or after a
    // paused resize). Preserves scrolled-up viewportY when wasAtBottom is false.
    _syncTerminalViewport(term);
    // Unfitted replay terminals suppress backend pty-resize until the first
    // real visible fit; report the settled size even when fit() was a no-op
    // (e.g. savedCols === viewportCols) so a backend opened at 80x24 updates.
    if (canCompletePostReplayFit && term.cols && term.rows) {
        _sendResizeForTerm(term, term.cols, term.rows);
    }
}

// Same-frame repaint after a grid resize. fit()/term.resize() clears the
// WebGL canvas bitmap synchronously but repaints through the render
// debouncer's rAF, so without this flush the cleared (background-colored)
// canvas composites for one frame — the flash at the end of an SFTP width
// drag. Flushing the debouncer inside the same frame callback keeps
// clear+repaint atomic. Best-effort: the internals are shape-checked, so an
// xterm upgrade degrades to the debounced (previous) behavior.
function _flushTermRender(term) {
    let rd = null;
    try {
        rd = term && term._core && term._core._renderService && term._core._renderService._renderDebouncer;
        if (!rd || typeof rd._innerRefresh !== 'function') return;
        if (rd._animationFrame) {
            try {
                const win = (rd._coreBrowserService && rd._coreBrowserService.window) || window;
                win.cancelAnimationFrame(rd._animationFrame);
            } catch (e) {}
            rd._animationFrame = undefined;
        }
        rd._innerRefresh();
    } catch (e) {
        // The flush consumed the debouncer's pending frame before throwing —
        // re-schedule through the normal path or the cleared canvas would
        // stay blank until the next unrelated refresh.
        try { if (rd && typeof rd.refresh === 'function') rd.refresh(0, term.rows - 1, term.rows); } catch (e2) {}
    }
}

// Fit with a same-frame repaint when the grid actually changed (fit() no-ops
// on unchanged dimensions, so per-frame calls during a width drag cost only
// a proposeDimensions pass then).
function _fitTermSync(term, fitAddon, parentEl) {
    if (!term || !fitAddon) return;
    const cols = term.cols, rows = term.rows;
    try {
        _fitWithScroll(term, fitAddon, parentEl);
    } catch (e) { return; /* a disposed terminal mid-drag simply stops fitting */ }
    if (term.cols !== cols || term.rows !== rows) _flushTermRender(term);
}

// Live-fit the active tab's terminal(s) during the SFTP width drag: the grid
// follows the pointer in single-column steps instead of jumping once ~320ms
// after release. Observer fits stay suppressed (_sftpAnimating) — this direct
// path is the only resizer while dragging. The other layout suppressions
// (split-spanner drag, maximize animation, whole-window drag) still apply:
// those widths are transient too. The backend size notice rides the existing
// onResize → 150ms trailing debounce, collapsing a continuous drag into one
// SIGWINCH per pause or release.
function _fitActiveTabSync() {
    if (typeof TabManager === 'undefined') return;
    if (_spannerDrag || TabManager._maximizing || _windowResizing) return;
    const tab = TabManager.getActive();
    if (!tab || tab.type === 'settings') return;
    if (tab.splitRoot) {
        getAllPanes(tab).forEach(p => {
            if (!p.term || !p.fitAddon) return;
            const body = document.getElementById('pane-body_' + p.id);
            if (!body || body.clientWidth === 0 || body.clientHeight === 0) return;
            _fitTermSync(p.term, p.fitAddon, body);
        });
    } else if (tab.term && tab.fitAddon) {
        _fitTermSync(tab.term, tab.fitAddon, tab.term.element ? tab.term.element.parentElement : null);
    }
}

// Size settlement after the layout animation (200ms) ends:
// onResize is suppressed for 300ms after _layoutTime (two places in terminal.js), so the
// animation's final size falls inside the suppression window and is dropped, leaving the
// backend stuck at the old size (nvim UI garbled after splitting). Re-fit and explicitly
// report the size once after 320ms. The fit goes through _fitTermSync so a settle that
// still corrects the grid (dock open/close ±1 column) repaints in the same frame too.
function _clearTabResizeTimers(tab) {
    if (!tab || !tab._resizeSettleTimer) return;
    clearTimeout(tab._resizeSettleTimer);
    tab._resizeSettleTimer = null;
}

function _clearTerminalTimers(term) {
    if (!term) return;
    for (const key of ['_ztermPostReplayFitTimer', '_ztermInitFitTimer', '_ztermFallbackResizeTimer', '_ztermResizeDebounceTimer']) {
        if (term[key]) {
            clearTimeout(term[key]);
            term[key] = null;
        }
    }
}

// Single authoritative teardown for a terminal instance (tab close, pane close,
// reconnect clear, split exit). Releases global search strong references,
// clears owner ink-observer refs, cancels all pending fit/resize timers,
// detaches WebGL + smooth-cursor + cursor-style listeners, and disposes the
// xterm instance. Each step is isolated so an earlier error cannot skip
// term.dispose().
function _disposeTerminal(owner, explicitTerm) {
    const term = explicitTerm || (owner && owner.term) || (owner && typeof owner.dispose === 'function' ? owner : null);
    if (owner && typeof owner === 'object') {
        owner._inkObserver = null;
        owner._inkObserverAdapter = null;
        owner._inkObserverTerm = null;
        owner._inkWrites = null;
        delete owner._caretFilter;
    }
    if (!term) return;
    term._ztermDisposed = true;
    _clearPendingLiveWrites(term);
    _releaseSearchOwner(term);
    _clearTerminalTimers(term);
    try {
        if (typeof _releaseWebglForTerm === 'function') _releaseWebglForTerm(term);
    } catch (e) {}
    try {
        if (owner && owner._smoothCursor) {
            owner._smoothCursor.dispose();
            owner._smoothCursor = null;
        }
    } catch (e) {}
    try {
        if (term._cursorStyleDefaults) {
            term._cursorStyleDefaults.dispose?.();
            term._cursorStyleDefaults = null;
        }
    } catch (e) {}
    try {
        if (typeof term.dispose === 'function') term.dispose();
    } catch (e) {}
}

function _scheduleSettleResize(tab) {
    _clearTabResizeTimers(tab);
    tab._resizeSettleTimer = setTimeout(() => {
        tab._resizeSettleTimer = null;
        if (typeof TabManager !== 'undefined' && TabManager._closingTabs?.has(tab.id)) return;
        if (tab.splitRoot) {
            getAllPanes(tab).forEach(p => {
                if (p.term && p.fitAddon) {
                    const body = document.getElementById('pane-body_' + p.id);
                    // Zero size (pane of a hidden tab): neither fit nor send — otherwise the initial 80x24 would be wrongly pushed to the backend
                    if (!body || body.clientWidth === 0 || body.clientHeight === 0) return;
                    _fitTermSync(p.term, p.fitAddon, body);
                    if (p.tabId && p.term.cols && p.term.rows) {
                        ipcRenderer.send('pty-resize', { tabId: p.tabId, cols: p.term.cols, rows: p.term.rows });
                    }
                }
            });
        } else if (tab.term && tab.fitAddon) {
            const parentEl = tab.term.element ? tab.term.element.parentElement : null;
            // Match the split branch: hidden single tabs (zero size) and
            // terminals mid-replay or awaiting their first visible post-replay
            // fit must not push unfitted replay dimensions to the backend.
            if (!parentEl || parentEl.clientWidth === 0 || parentEl.clientHeight === 0) return;
            if (tab.term._ztermReplayPending) return;
            const hadPostReplayFit = tab.term._ztermNeedsPostReplayFit === true;
            _fitTermSync(tab.term, tab.fitAddon, parentEl);
            if (tab.term._ztermNeedsPostReplayFit) return;
            if (!hadPostReplayFit && tab.tabId && tab.term.cols && tab.term.rows) {
                ipcRenderer.send('pty-resize', { tabId: tab.tabId, cols: tab.term.cols, rows: tab.term.rows });
            }
        }
    }, 320);
}

// ── Resize observer helper for single-terminal wraps ──
function setupWrapResizeObserver(wrap, tab) {
    if (!wrap || !tab.term || !tab.fitAddon) return;
    if (wrap._resizeObserver) wrap._resizeObserver.disconnect();
    const inner = wrap.querySelector('.term-inner') || wrap;
    let rafPending = false;
    const ro = new ResizeObserver(() => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            // _windowResizing: suppress fit while the window is being drag-resized;
            // after the drag stops, split.js's resize settlement fits everything
            // at once (avoids the jitter of a full-viewport repaint every frame)
            // _sftpAnimating: same suppression while the SFTP dock animates its width
            if (!_spannerDrag && !TabManager._maximizing && !_windowResizing && !_sftpAnimating && !_isTermDisposed(tab.term)) _fitWithScroll(tab.term, tab.fitAddon, inner);
            rafPending = false;
        });
    });
    ro.observe(wrap);
    wrap._resizeObserver = ro;
}

// WebGL-layer smooth cursor (90ms critically damped 2D spring, >8-cell jump).
// Wraps the adapter so settings hot-reload keeps the overlay-era interface
// (setOptions/dispose). The Motion class comes from smooth-cursor-overlay.js.
// Falls back to the bare native caret if the adapter cannot bind to this
// xterm build's renderer internals.
function _wireSmoothCursorWebgl(term, webglAddon) {
    if (!webglAddon) return null;
    let adapter = null;
    const create = () => createXtermWebglSmoothCursor({
        terminal: term,
        addon: webglAddon,
        duration: 90,
        jumpDistance: 8,
        cursorStyle: ['bar', 'block', 'underline'].includes(term.options.cursorStyle)
            ? term.options.cursorStyle : 'bar',
        // Narrow scope: continuation frames re-render only the rows the caret
        // spans (1-2) instead of the whole viewport. 'full' multiplied every
        // animation frame by a full-viewport WebGL pass — on content-heavy
        // TUIs (ink input boxes redraw ~15KB/keystroke) that stacked dozens
        // of full-screen passes per key and read as severe jank.
        renderScope: 'cursor',
        reducedMotionQuery: (typeof ZTermReducedMotion !== 'undefined' && ZTermReducedMotion && ZTermReducedMotion.query)
            ? ZTermReducedMotion.query : undefined,
    });
    try {
        adapter = create();
    } catch (e) {
        console.warn('WebGL smooth cursor unavailable, using native caret:', e);
        return null;
    }
    // Context loss leaves the adapter's hooks pointing at dead renderer
    // internals and would throw on every frame. The wrapper retires for
    // good: it must never rebuild the adapter from this (about-to-be
    // disposed) addon closure — recovery is a fresh addon plus a fresh
    // wrapper at the record level (_scheduleWebglRecovery / the next
    // _attachWebglRenderer), which re-points the holder's slot.
    webglAddon.onContextLoss?.(() => {
        try { adapter?.dispose(); } catch (e) {}
        adapter = null;
        wrapper._adapter = null;
    });
    const wrapper = {
        _adapter: adapter, // exposed for e2e diagnostics
        setOptions(opts) {
            if (!opts) return;
            if ('animations' in opts) {
                // The adapter recomputes motion.duration every render pass;
                // only setSmooth() flips its internal smoothing switch.
                adapter?.setSmooth(opts.animations !== false);
            }
            if ('cursorBlink' in opts) term.options.cursorBlink = opts.cursorBlink === true;
            if ('cursorStyle' in opts) {
                const style = opts.cursorStyle || 'bar';
                term.options.cursorStyle = style;
                if (adapter) {
                    try { adapter.setCursorStyle(style); } catch (e) {}
                }
                wrapper._adapter = adapter;
            }
        },
        dispose() {
            if (adapter) { try { adapter.dispose(); } catch (e) {} adapter = null; }
            wrapper._adapter = null;
        },
    };
    // The persisted animations setting wins over the adapter's smooth-on
    // default, so toggling works in both directions without a restart.
    if (_settingsConfig.animations === false) adapter.setSmooth(false);
    return wrapper;
}

// ── WebGL context budget: attach on show, release on idle-hide ──
// Chromium caps live WebGL contexts per page (~16) and LRU-evicts the oldest
// past the cap; a terminal whose context was evicted composites WHITE until
// the browser restores it (the rapid tab-close white flash — a restored
// session with many tabs held one resident context each). Hidden terminals
// do not need GPU rendering: the addon is created only for a visible wrap and
// released after the wrap has stayed hidden for WEBGL_IDLE_RELEASE_MS (the
// vendored dispose restores the DOM renderer and re-handleResize()s, so
// background output keeps rendering; the idle grace avoids GL churn on quick
// tab hops — and the ADR4 e2e reads a hidden source tab's
// _smoothCursor._adapter a few seconds after extract, so the grace must
// exceed that read delay). Live contexts stay bounded by recently-visible
// panes.
// Records are keyed BY TERMINAL, not by holder slot: terminals migrate
// across tab/pane wrappers (split/extract/drag/collapse/reconnect) and
// holder-keyed bookkeeping orphaned the record on every migration — the
// stranded context leaked past the cap, and the zombie slot blocked
// re-attach, stacking a SECOND WebglAddon (and canvas) onto one terminal.
const WEBGL_IDLE_RELEASE_MS = 20000;
// Hard budget on simultaneously-live contexts, enforced by LRU force-release
// at attach time: the idle grace alone cannot bound a rapid creation burst
// (a dozen tabs inside one grace window still hold one context each), and
// past Chromium's per-page cap (~16) the oldest context is evicted — the
// evicted terminal composites WHITE for seconds. Eight keeps generous
// headroom (one window shows one tab, split into at most a few panes;
// everything else is hidden and DOM-rendered).
const WEBGL_CONTEXT_BUDGET = 8;
// Unrecoverable context loss is retried on a bounded schedule. Index 0 keeps
// the pre-fix immediate re-attach (a momentary GPU reset is rebuilt at once);
// every failed attempt walks the list and the delay caps at 60s. The list
// length is also the per-episode attempt cap, so a permanently broken GPU
// (context creation throwing "WebGL2 not supported", or every new context
// dying at creation) stops instead of churning fresh contexts forever.
// A user-driven attach (tab switch / migration / healthy reuse) starts a fresh
// episode; an automatic recovery only re-arms after the recovered context
// stayed healthy for WEBGL_RECOVERY_HEALTHY_RESET_MS, so a flapping GPU keeps
// consuming the same budget (issue #44).
const WEBGL_RECOVERY_BACKOFF_MS = [0, 2000, 4000, 8000, 16000, 32000, 60000];
const WEBGL_RECOVERY_MAX_ATTEMPTS = WEBGL_RECOVERY_BACKOFF_MS.length;
const WEBGL_RECOVERY_HEALTHY_RESET_MS = 60000;
// User-return signals (window focus, tab visible again, terminal input/focus)
// are an INDEPENDENT bounded probe, not part of the automatic episode budget:
// typing while the GPU is down must never consume the timed retries (a user
// emits several keystrokes before the first 2s backoff slot). A probe never
// increments retryAttempts and never recomputes a scheduled deadline: a
// borrowed timer is restored at its original due time, a missing timer on a
// non-exhausted episode re-arms the bounded schedule, and an exhausted episode
// keeps only the bounded probe path (no automatic timer). Probes are rate
// limited per terminal: 30s while the episode still has automatic attempts
// left, 60s once it is exhausted — so an exhausted episode keeps a bounded way
// back after sleep/lock without re-arming an automatic schedule.
const WEBGL_RECOVERY_PROBE_MIN_MS = 30000;
const WEBGL_RECOVERY_PROBE_EXHAUSTED_MIN_MS = 60000;
// Do not race an automatic attempt that is already due: inside this window the
// scheduled retry owns the context creation (double build).
const WEBGL_RECOVERY_PROBE_TIMER_GUARD_MS = 1500;
const _webglByTerm = new WeakMap(); // term → WebGL record, see _ensureWebglRecord
const _webglLive = new Set(); // terms holding a live addon, LRU attach order
// Strong set of terminals with an active loss episode (a loss was seen and the
// context has not been healthy for the reset window yet). A WeakMap cannot be
// iterated and the user-return listeners must find every terminal awaiting
// recovery; entries are removed on teardown and once a context survives the
// health window, so dead terminals never linger.
const _webglRecoveryPending = new Set();

// Live context-loss probe: inside the vendor's 3s restore window the record
// still holds the addon while its GL context is already dead. Shape-checked
// reach into the vendored addon (its public surface is only textureAtlas/
// clearTextureAtlas); an xterm upgrade that moves the field degrades to
// "not lost" — the 3s onContextLoss fallback then still releases the addon.
function _webglContextLost(addon) {
    try { return addon?._renderer?._gl?.isContextLost?.() === true; } catch (e) { return false; }
}

// Bounded, metadata-like error tag for diagnostics — the Ctrl+Shift+D report
// never carries arbitrary error payloads.
function _webglErrorTag(error) {
    try {
        const name = error && error.name ? String(error.name) : 'Error';
        const message = error && error.message ? String(error.message) : '';
        return (name + (message ? ': ' + message : '')).slice(0, 120);
    } catch (e) { return 'Error'; }
}

// Per-terminal WebGL record, created on first attach and kept for the
// terminal's lifetime so loss/recovery counters survive holder migrations.
function _ensureWebglRecord(term) {
    let rec = _webglByTerm.get(term);
    if (rec) return rec;
    rec = {
        addon: null, idleTimer: null, wrapper: null,
        // Bounded loss-recovery episode (see the constants above): attempts
        // made, pending timer/deadline, and the cumulative diagnostics trail.
        retryTimer: null, nextRetryAt: 0, retryAttempts: 0,
        lossCount: 0, lastLossAt: 0,
        lastRetrySource: null, lastRetryResult: null, lastRetryError: null,
        healthTimer: null, lastUserRetryAt: 0,
    };
    _webglByTerm.set(term, rec);
    return rec;
}

function _cancelWebglRetry(rec) {
    if (!rec || !rec.retryTimer) return;
    clearTimeout(rec.retryTimer);
    rec.retryTimer = null;
    rec.nextRetryAt = 0;
}

function _cancelWebglHealthReset(rec) {
    if (!rec || !rec.healthTimer) return;
    clearTimeout(rec.healthTimer);
    rec.healthTimer = null;
}

// Rebuild the automatic retry timer at its ORIGINAL deadline after an
// independent probe borrowed the timer slot. The probe must not move the
// automatic episode schedule; this helper only re-arms the same deadline and
// never touches the diagnostics fields.
function _armWebglRetryAt(term, rec, dueAt) {
    if (!rec || rec.addon) return;
    if (rec.retryTimer) { clearTimeout(rec.retryTimer); rec.retryTimer = null; }
    rec.nextRetryAt = dueAt;
    rec.retryTimer = setTimeout(() => {
        rec.retryTimer = null;
        rec.nextRetryAt = 0;
        _attemptWebglRecovery(term, 'backoff');
    }, Math.max(0, dueAt - Date.now()));
}

// Explicit user-driven attach starts a fresh bounded episode: pending timers
// stop and the attempt budget is re-armed. Loss counters stay cumulative for
// diagnostics (they answer "how often did this terminal lose WebGL?").
function _resetWebglRecovery(term, rec) {
    _cancelWebglRetry(rec);
    _cancelWebglHealthReset(rec);
    rec.retryAttempts = 0;
    rec.lastRetrySource = null;
    rec.lastRetryResult = null;
    rec.lastRetryError = null;
    // Start the probe throttle window now: the delayed focus of the terminal
    // being activated must not immediately build a second context after a
    // failed user-driven attach.
    rec.lastUserRetryAt = Date.now();
    _webglRecoveryPending.delete(term);
}

// Schedule the next bounded retry for a terminal whose context is gone. Only
// the ACTIVE tab is retried: creating contexts for hidden or closing terminals
// wastes GPU budget and can pin an off-screen white canvas; their next user
// activation re-arms through the normal attach path instead.
function _scheduleWebglRecovery(term, source) {
    const rec = term ? _webglByTerm.get(term) : null;
    if (!rec || rec.addon || rec.retryTimer) return;
    const resolved = _resolveTermOwner(term);
    if (!resolved || TabManager.activeId !== resolved.tab.id) {
        rec.lastRetryResult = 'deferred-inactive';
        _webglRecoveryPending.delete(term);
        return;
    }
    if (rec.retryAttempts >= WEBGL_RECOVERY_MAX_ATTEMPTS) {
        rec.lastRetryResult = 'exhausted';
        rec.nextRetryAt = 0;
        // An exhausted episode must stay discoverable: the bounded user-return
        // probes (window focus / visibility) are the only path back left.
        _webglRecoveryPending.add(term);
        return;
    }
    // A failed user probe just attempted a context on this tick; skip the
    // immediate 0ms slot so re-arming backs off instead of building twice at
    // 0ms and clobbering the probe's diagnostics source.
    const slot = source === 'probe-failed' ? Math.max(1, rec.retryAttempts) : rec.retryAttempts;
    const delay = WEBGL_RECOVERY_BACKOFF_MS[Math.min(slot, WEBGL_RECOVERY_BACKOFF_MS.length - 1)];
    rec.lastRetrySource = source;
    rec.nextRetryAt = Date.now() + delay;
    rec.retryTimer = setTimeout(() => {
        rec.retryTimer = null;
        rec.nextRetryAt = 0;
        _attemptWebglRecovery(term, 'backoff');
    }, delay);
    _webglRecoveryPending.add(term);
}

// One bounded recovery attempt. A live attach stops the episode (the health
// timer decides when the budget may be re-armed); every failure — constructor
// throw, dead-at-creation context, or a replacement that dies later through
// the loss callback — advances the same bounded schedule.
function _attemptWebglRecovery(term, source) {
    const rec = term ? _webglByTerm.get(term) : null;
    if (!rec || rec.addon) return false;
    if (rec.retryAttempts >= WEBGL_RECOVERY_MAX_ATTEMPTS) {
        rec.lastRetryResult = 'exhausted';
        rec.nextRetryAt = 0;
        _webglRecoveryPending.add(term);
        return false;
    }
    _cancelWebglRetry(rec);
    const resolved = _resolveTermOwner(term);
    if (!resolved || TabManager.activeId !== resolved.tab.id) {
        rec.lastRetryResult = 'deferred-inactive';
        _webglRecoveryPending.delete(term);
        return false;
    }
    rec.retryAttempts += 1;
    rec.lastRetrySource = source;
    const result = _attachWebglRenderer(resolved.owner, term, { lossRecovery: true });
    if (result && result.ok) {
        rec.lastRetryResult = result.adapter ? 'attached' : 'attached-no-adapter';
        rec.lastRetryError = null;
        _scheduleWebglHealthReset(term, rec);
        return true;
    }
    rec.lastRetryResult = result?.reason || 'failed';
    rec.lastRetryError = result?.error || null;
    _scheduleWebglRecovery(term, 'backoff');
    return false;
}

// A recovered context only counts as healed after surviving the reset window:
// losing it sooner continues the SAME bounded episode, so a GPU that flaps
// cannot restart the budget (and churn contexts) every time an attach sticks
// for a moment.
function _scheduleWebglHealthReset(term, rec) {
    _cancelWebglHealthReset(rec);
    rec.healthTimer = setTimeout(() => {
        rec.healthTimer = null;
        if (!rec.addon || _webglContextLost(rec.addon)) return;
        rec.retryAttempts = 0;
        rec.lastRetrySource = null;
        rec.lastRetryResult = 'healthy';
        rec.lastRetryError = null;
        _webglRecoveryPending.delete(term);
    }, WEBGL_RECOVERY_HEALTHY_RESET_MS);
}

// Record an unrecovered loss episode. The context has already been released
// (the DOM renderer is live, so background output keeps rendering); the caller
// decides whether to schedule now (_handleWebglContextLoss) or after its own
// attach attempt fails (the lost-context replacement path).
function _noteWebglLoss(term, rec) {
    rec.lossCount += 1;
    rec.lastLossAt = Date.now();
    rec.lastRetryResult = 'lost';
    rec.lastRetryError = null;
    _cancelWebglHealthReset(rec);
    _webglRecoveryPending.add(term);
}

function _handleWebglContextLoss(term, rec) {
    _noteWebglLoss(term, rec);
    _scheduleWebglRecovery(term, 'loss');
}

// Dispose the context attached to a record. Keeps the recovery state: the loss
// path needs it to advance the bounded schedule.
function _disposeWebglAddon(term, rec) {
    if (rec.idleTimer) { clearTimeout(rec.idleTimer); rec.idleTimer = null; }
    const addon = rec.addon;
    rec.addon = null;
    const wrapper = rec.wrapper;
    rec.wrapper = null;
    _webglLive.delete(term);
    try { wrapper?.dispose?.(); } catch (e) {}
    if (addon) try { addon.dispose(); } catch (e) {}
}

// Immediate release: cancels every pending timer and disposes the addon (the
// vendored dispose restores the DOM renderer, so background output keeps
// rendering). Called on every terminal dispose path so the ledger never
// retains dead terminals, and by the budget enforcer for hidden laggards.
function _releaseWebglForTerm(term) {
    const rec = term ? _webglByTerm.get(term) : null;
    if (!rec) return;
    _cancelWebglRetry(rec);
    _cancelWebglHealthReset(rec);
    _webglRecoveryPending.delete(term);
    _disposeWebglAddon(term, rec);
}

// ── User-return signals ──
// A lost context is probed when the user comes back (window focus, tab visible
// again, typing/focusing the terminal): after a sleep/lock or a remote-session
// switch the GPU is often back before the next backoff slot, and the first
// user action should heal the cursor rather than wait for the cap. Probes are
// independent of the automatic episode budget and rate limited per terminal —
// see _tryWebglUserRetry and the probe constants above.
let _webglUserSignalsWired = false;
function _wireWebglUserSignals() {
    if (_webglUserSignalsWired) return;
    _webglUserSignalsWired = true;
    try {
        window.addEventListener('focus', () => _retryWebglRecoveryForUserSignal(null, 'window-focus'));
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') _retryWebglRecoveryForUserSignal(null, 'visibility-visible');
        });
    } catch (e) {}
}

const _webglFocusWatched = new WeakSet();
function _watchWebglTerminalFocus(term) {
    if (!term || _webglFocusWatched.has(term)) return;
    const textarea = term.textarea;
    if (!textarea || typeof textarea.addEventListener !== 'function') return;
    _webglFocusWatched.add(term);
    try { textarea.addEventListener('focus', () => _retryWebglRecoveryForUserSignal(term, 'terminal-focus')) } catch (e) {}
}

function _retryWebglRecoveryForUserSignal(term, source) {
    if (term) { _tryWebglUserRetry(term, source); return; }
    // Snapshot the set: an attempt may resolve the episode mid-iteration.
    for (const pendingTerm of [..._webglRecoveryPending]) _tryWebglUserRetry(pendingTerm, source);
}

function _tryWebglUserRetry(term, source) {
    const rec = term ? _webglByTerm.get(term) : null;
    if (!rec || rec.addon || !rec.lossCount) return;
    const resolved = _resolveTermOwner(term);
    if (!resolved || TabManager.activeId !== resolved.tab.id) return;
    const now = Date.now();
    // Independent probe: never consumes retryAttempts and never moves the
    // automatic retry timer. An exhausted episode gets a slower (but still
    // bounded) path back.
    const probeMinMs = rec.retryAttempts >= WEBGL_RECOVERY_MAX_ATTEMPTS
        ? WEBGL_RECOVERY_PROBE_EXHAUSTED_MIN_MS
        : WEBGL_RECOVERY_PROBE_MIN_MS;
    if (now - rec.lastUserRetryAt < probeMinMs) return;
    // The scheduled automatic attempt owns a context creation that is already
    // due; racing it would build two contexts.
    if (rec.retryTimer && rec.nextRetryAt - now <= WEBGL_RECOVERY_PROBE_TIMER_GUARD_MS) return;
    // The probe borrows the timer slot while it tries: the automatic episode
    // must survive it with its deadline unchanged.
    const hadRetryTimer = !!rec.retryTimer;
    const retryDueAt = rec.nextRetryAt;
    rec.lastUserRetryAt = now;
    const result = _attachWebglRenderer(resolved.owner, term, { lossRecovery: true });
    if (result && result.ok) {
        _cancelWebglRetry(rec);
        rec.lastRetrySource = 'user:' + source;
        rec.lastRetryResult = result.adapter ? 'attached' : 'attached-no-adapter';
        rec.lastRetryError = null;
        _webglRecoveryPending.add(term);
        _scheduleWebglHealthReset(term, rec);
        return;
    }
    // Failure: keep the automatic episode intact; a probe never consumes an
    // attempt. Three cases:
    // - the probe borrowed a scheduled timer slot: restore the original
    //   deadline without recomputing the backoff;
    // - no timer but attempts remain (e.g. a context-budget LRU release):
    //   re-arm the bounded schedule, otherwise the terminal loses its
    //   time-driven retries;
    // - exhausted: keep the terminal discoverable for bounded probes only and
    //   never create another automatic timer.
    if (hadRetryTimer) {
        _armWebglRetryAt(term, rec, retryDueAt);
    } else if (rec.retryAttempts < WEBGL_RECOVERY_MAX_ATTEMPTS) {
        _scheduleWebglRecovery(term, 'probe-failed');
    } else {
        _webglRecoveryPending.add(term);
    }
    // Diagnostics are assigned AFTER the schedule restore so the automatic
    // helpers cannot overwrite the user-probe source.
    rec.lastRetrySource = 'user:' + source;
    rec.lastRetryResult = 'probe-' + (result?.reason || 'failed');
    rec.lastRetryError = result?.error || null;
}

// Read-only, metadata-only snapshot for the Ctrl+Shift+D report: renderer type,
// loss/recovery counters and the live-context budget of the active tab's panes.
// Never includes terminal text, key data or session names.
function _webglDiagnosticsSnapshot() {
    const snapshot = {
        liveContexts: _webglLive.size,
        budget: WEBGL_CONTEXT_BUDGET,
        recoveryPending: _webglRecoveryPending.size,
        reattachLimit: WEBGL_RECOVERY_MAX_ATTEMPTS,
        retryScheduleMs: WEBGL_RECOVERY_BACKOFF_MS.slice(),
        healthyResetMs: WEBGL_RECOVERY_HEALTHY_RESET_MS,
        panes: [],
    };
    try {
        const active = (typeof TabManager !== 'undefined' && TabManager && typeof TabManager.getActive === 'function')
            ? TabManager.getActive() : null;
        const panes = active && active.splitRoot && typeof getAllPanes === 'function'
            ? getAllPanes(active)
            : active ? [active] : [];
        for (const holder of panes.slice(0, 8)) {
            const term = holder && holder.term;
            if (!term) continue;
            const rec = _webglByTerm.get(term);
            let renderer = 'dom';
            let liveGl = null;
            try { liveGl = term._core?._renderService?._renderer?.value?._gl || null; } catch (e) {}
            if (liveGl) {
                let lost = false;
                try { lost = liveGl.isContextLost?.() === true; } catch (e) {}
                renderer = (lost || (rec?.addon && _webglContextLost(rec.addon))) ? 'webgl-lost' : 'webgl';
            } else if (rec && rec.addon) {
                renderer = _webglContextLost(rec.addon) ? 'webgl-lost' : 'webgl';
            }
            snapshot.panes.push({
                renderer,
                lossCount: rec ? rec.lossCount : 0,
                lastLossAgoMs: rec && rec.lastLossAt ? Math.max(0, Date.now() - rec.lastLossAt) : null,
                reattachAttempts: rec ? rec.retryAttempts : 0,
                reattachLimit: WEBGL_RECOVERY_MAX_ATTEMPTS,
                lastResult: rec ? rec.lastRetryResult : null,
                lastError: rec ? rec.lastRetryError : null,
                lastRetrySource: rec ? rec.lastRetrySource : null,
                nextRetryDelayMs: rec && rec.nextRetryAt ? Math.max(0, rec.nextRetryAt - Date.now()) : null,
            });
        }
    } catch (e) { snapshot.panes = null; }
    return snapshot;
}

function _attachWebglRenderer(holder, term, opts) {
    if (!holder || !term) return null;
    const rec = _ensureWebglRecord(term);
    _wireWebglUserSignals();
    if (rec.idleTimer) { clearTimeout(rec.idleTimer); rec.idleTimer = null; }
    if (rec.addon) {
        if (_webglContextLost(rec.addon)) {
            // Dead context inside the vendor's restore window: reusing the
            // record would pin a white canvas until the loss handler runs.
            // Release it (restores the DOM renderer), record the loss and
            // attach a fresh context below — the same path an idle re-attach
            // takes. If the replacement cannot be created either, the loss
            // episode keeps the bounded retry schedule alive.
            _disposeWebglAddon(term, rec);
            _noteWebglLoss(term, rec);
        } else {
            // Still attached (within the idle grace): re-point the holder's
            // smooth cursor — a migration may have moved or cleared the slot.
            holder._smoothCursor = rec.wrapper;
            _webglLive.delete(term); _webglLive.add(term); // LRU touch
            // A user-driven activation is trusted to re-arm the bounded budget.
            if (opts?.lossRecovery !== true) {
                const hadLoss = rec.lossCount > 0;
                _resetWebglRecovery(term, rec);
                if (hadLoss) rec.lastRetryResult = rec.wrapper?._adapter ? 'attached' : 'attached-no-adapter';
            }
            _watchWebglTerminalFocus(term);
            return { ok: true, adapter: !!rec.wrapper?._adapter, reused: true };
        }
    } else {
        // A scheduled retry is being served by this attach.
        _cancelWebglRetry(rec);
    }
    // The WebGL addon must load AFTER open(): loading it before open loses the
    // render-service registration race to the DOM renderer, silently falling
    // back to DOM rendering (verified: no .xterm-webgl canvas, adapter idle).
    let addon = null;
    try {
        addon = new WebglAddon();
        term.loadAddon(addon);
    } catch (e) {
        // AddonManager.loadAddon pushes before activate(); dispose so failed
        // retries never leak _addons entries or partial WebglRenderer state.
        // Sync viewport so a fallback back to DomRenderer rebinds dimensions.
        try { addon?.dispose?.(); } catch (_) {}
        _syncTerminalViewport(term);
        console.warn('WebglAddon init failed:', e);
        const error = _webglErrorTag(e);
        // A user-driven attach failure (including first attach on a tab created
        // or switched during a GPU outage) starts/re-arms the bounded schedule:
        // the failed attach counts as the first attempt, so the next backs off
        // (2s) instead of rebuilding immediately or stranding the terminal on DOM.
        if (opts?.lossRecovery !== true && typeof WebglAddon === 'function') {
            if (rec.lossCount === 0) {
                rec.lossCount = 1;
                rec.lastLossAt = Date.now();
            }
            _resetWebglRecovery(term, rec);
            rec.retryAttempts = 1;
            rec.lastRetryResult = 'load-failed';
            rec.lastRetryError = error;
            _scheduleWebglRecovery(term, 'attach-failed');
        } else {
            rec.lastRetryResult = 'load-failed';
            rec.lastRetryError = error;
        }
        return { ok: false, reason: 'load-failed', error };
    }
    const hadLossBeforeAttach = rec.lossCount > 0;
    rec.addon = addon;
    // User-driven attaches start a fresh bounded episode; the recovery's own
    // attach must not (that would make the retry unbounded).
    if (opts?.lossRecovery !== true) _resetWebglRecovery(term, rec);
    _watchWebglTerminalFocus(term);
    // Unrecoverable context loss (the vendored addon's own 3s restore window
    // elapsed): fall back to the DOM renderer — its dispose path restores it —
    // instead of keeping a dead white canvas, then continue the bounded
    // schedule. Deferred out of the emit; the rec.addon identity check keeps
    // callbacks of a since-replaced addon inert.
    try {
        addon.onContextLoss?.(() => {
            setTimeout(() => {
                if (rec.addon !== addon) return;
                _disposeWebglAddon(term, rec);
                // WebglAddon.dispose() swaps RenderService back to a fresh
                // DomRenderer without firing onDimensionsChange; rebind
                // Viewport._renderDimensions while the terminal stays live.
                _syncTerminalViewport(term);
                _handleWebglContextLoss(term, rec);
            }, 0);
        });
    } catch (e) {}
    // A context that is already dead when created (GPU outage at creation
    // time) must never be wired: bind no adapter to a dead renderer, release
    // it, and treat it as a failed attempt so the bounded schedule advances.
    if (_webglContextLost(addon)) {
        _disposeWebglAddon(term, rec);
        _syncTerminalViewport(term);
        if (opts?.lossRecovery !== true) {
            if (rec.lossCount === 0) {
                rec.lossCount = 1;
                rec.lastLossAt = Date.now();
            }
            _resetWebglRecovery(term, rec);
            rec.retryAttempts = 1;
            rec.lastRetryResult = 'context-lost';
            rec.lastRetryError = 'context lost at creation';
            _scheduleWebglRecovery(term, 'attach-failed');
        } else {
            rec.lastRetryResult = 'context-lost';
            rec.lastRetryError = 'context lost at creation';
        }
        return { ok: false, reason: 'context-lost', error: 'context lost at creation' };
    }
    _webglLive.delete(term);
    _webglLive.add(term);
    // Over budget: force-release the least-recently attached contexts. The
    // just-attached terminal is visible and is never the victim.
    while (_webglLive.size > WEBGL_CONTEXT_BUDGET) {
        const oldest = _webglLive.values().next().value;
        if (!oldest || oldest === term) break;
        _releaseWebglForTerm(oldest);
        // Live eviction restores DomRenderer via setRenderer without firing
        // onDimensionsChange; re-sync if the evicted terminal is still visible
        // (no-op for hidden tabs).
        _syncTerminalViewport(oldest);
    }
    try { holder._smoothCursor?.dispose?.() } catch (e) {}
    holder._smoothCursor = _wireSmoothCursorWebgl(term, addon);
    rec.wrapper = holder._smoothCursor;
    if (opts?.lossRecovery !== true && hadLossBeforeAttach) {
        rec.lastRetryResult = holder._smoothCursor?._adapter ? 'attached' : 'attached-no-adapter';
        rec.lastRetryError = null;
    }
    // Only animations need re-syncing. Cursor style and blink are read from
    // the live term.options, so an app-owned DECSCUSR survives re-attach;
    // settings.js already writes those options for every tab and pane term.
    if (holder._smoothCursor) {
        try {
            holder._smoothCursor.setOptions({ animations: _settingsConfig.animations });
        } catch (e) {}
    }
    // Re-sync viewport dimensions (and flush any paused resize) BEFORE the
    // refresh+flush so a deferred handleResize cannot clear the WebGL canvas
    // after _flushTermRender repaints it, and so Viewport references the new
    // WebglRenderer.dimensions instead of the disposed renderer's.
    _syncTerminalViewport(term);
    try { term.refresh(0, term.rows - 1); } catch (e) {}
    _flushTermRender(term);
    return { ok: true, adapter: !!holder._smoothCursor?._adapter };
}

function _detachWebglRenderer(holder, term) {
    const rec = term ? _webglByTerm.get(term) : null;
    if (!rec) return;
    // Leaving the screen cancels a pending automatic recovery: contexts are
    // only created for visible terminals; the next activation re-arms the
    // normal user-driven attach path. Also drop hidden exhausted terminals from
    // _webglRecoveryPending so inactive tabs never bloat diagnostics or probes.
    if (rec.retryTimer) {
        _cancelWebglRetry(rec);
        rec.lastRetryResult = 'deferred-inactive';
        _webglRecoveryPending.delete(term);
    } else if (!rec.addon && _webglRecoveryPending.has(term)) {
        _webglRecoveryPending.delete(term);
        rec.lastRetryResult = 'deferred-inactive';
    }
    if (!rec.addon || rec.idleTimer) return;
    rec.idleTimer = setTimeout(() => {
        rec.idleTimer = null;
        // A dispose path or the budget enforcer may have released the record
        // while the grace timer was pending — both clear rec.addon first.
        if (!rec.addon) return;
        _releaseWebglForTerm(term);
    }, WEBGL_IDLE_RELEASE_MS);
}

// Create a .term-wrap with an inner content wrapper. The inner wrapper fills the
// area inside .term-wrap's padding, so xterm's FitAddon measures the real terminal
// area instead of the padded container.
function createTermWrap(tab) {
    const wrap = document.createElement('div');
    wrap.className = 'term-wrap' + (TabManager.activeId === tab.id ? ' active' : '');
    wrap.id = 'wrap_' + tab.id;
    const inner = document.createElement('div');
    inner.className = 'term-inner';
    wrap.appendChild(inner);
    return { wrap, inner };
}

// Font-stack governance (N1 Phase 1): run the chain through the resolver in
// font-governance.js (non-Mono NF families swap to their installed Mono
// counterparts). The enumeration cache is cold for the first terminal at
// startup; that terminal gets the raw chain here and is re-governed when the
// list arrives (see _ensureFontGovernanceKick), while later terminals resolve
// synchronously from the warm cache. Scope: only the built-in default chains
// are governed (isDefaultTerminalFontFamily); a user-configured chain renders
// verbatim.
function _governTerminalFontChain(chain) {
    if (typeof governTerminalFontFamily !== 'function') return chain;
    return governTerminalFontFamily(chain);
}

let _fontGovernanceKickStarted = false;
function _ensureFontGovernanceKick() {
    if (_fontGovernanceKickStarted) return;
    if (typeof getSystemFonts !== 'function' || typeof TabManager === 'undefined') return;
    _fontGovernanceKickStarted = true;
    try {
        getSystemFonts().then(fonts => {
            if (!fonts) {
                // Enumeration failed: allow a later terminal create to retry
                // instead of latching governance off for the whole session.
                _fontGovernanceKickStarted = false;
                return;
            }
            // The kick exists to apply the default-chain governance once the
            // enumeration arrives; an explicitly configured chain renders
            // verbatim, so there is nothing to re-apply. (getSystemFonts still
            // ran: the enumeration cache warms for the settings pickers and
            // for a later switch back to a default chain.) A stale
            // font-governance module without the new export degrades to
            // governed, matching _buildTerminalOptions.
            if (typeof isDefaultTerminalFontFamily === 'function'
                && !isDefaultTerminalFontFamily(_settingsConfig.fontFamily)) return;
            const c = _settingsConfig;
            const governed = _governTerminalFontChain(_normalizeFontFamily(
                c.fontFamily || '"JetBrainsMonoNL NF", "HarmonyOS Sans SC", monospace',
                c.fallbackFont
            ));
            // Same hot-apply pattern as saveAppearance: assign through the options
            // setter so existing terminals re-measure and repaint in place.
            TabManager.tabs.forEach(t => {
                if (t.term && t.term.options.fontFamily !== governed) t.term.options.fontFamily = governed;
                if (t.splitRoot && typeof getAllPanes === 'function') {
                    getAllPanes(t).forEach(p => {
                        if (p.term && p.term.options.fontFamily !== governed) p.term.options.fontFamily = governed;
                    });
                }
            });
        });
    } catch (e) {
        // Never let the governance kick break terminal creation.
        _fontGovernanceKickStarted = false;
    }
}

function _buildTerminalOptions() {
    const c = _settingsConfig;
    _ensureFontGovernanceKick();
    // Governance remediates the built-in default chains only; an explicitly
    // configured chain is the user's choice and renders verbatim. A missing
    // font-governance module degrades to governed, where the same guard inside
    // _governTerminalFontChain then passes the chain through unchanged.
    const normalizedFontFamily = _normalizeFontFamily(
        c.fontFamily || '"JetBrainsMonoNL NF", "HarmonyOS Sans SC", monospace',
        c.fallbackFont
    );
    const fontFamily = (typeof isDefaultTerminalFontFamily !== 'function' || isDefaultTerminalFontFamily(c.fontFamily))
        ? _governTerminalFontChain(normalizedFontFamily)
        : normalizedFontFamily;
    const accentColor = _getAccentColor();
    const terminalTheme = getTerminalTheme();
    // Rendering defaults follow the user's Tabby terminal: same extracted
    // bundles, JetBrainsMonoNL NF 16px (the default names the non-Mono variant
    // because it is the commonly installed one; the font-governance resolver
    // upgrades the chain to the Mono counterpart when present), weight 400/600,
    // Tabby's linePadding=1 (=> lineHeight 1.125, cell height 23px) and
    // allowTransparency=true, which switches the glyph atlas to an alpha canvas
    // and therefore to grayscale anti-aliasing (Tabby does not use LCD subpixel
    // AA; confirmed by pixel-level A/B comparison).
    const options = {
        cursorBlink: c.cursorBlink === true,
        cursorStyle: c.cursor || 'bar',
        fontSize: c.fontSize || 16,
        fontFamily: fontFamily,
        fontWeight: _clampFontWeight(c.fontWeight, '400'),
        fontWeightBold: _clampFontWeight(c.fontWeightBold, '600'),
        lineHeight: c.lineHeight || 1.125,
        allowTransparency: true,
        scrollback: c.scrollback ?? 10000,
        minimumContrastRatio: c.minimumContrastRatio || 1,
        drawBoldTextInBrightColors: false,
        // The WebGL smooth-cursor adapter animates the real xterm caret, so
        // the theme caret color must stay visible (the overlay-era
        // transparent-cursor hack would render the animated caret invisible).
        // The foreground fallback keeps the caret contrast-safe if a scheme
        // ever ships without a derived caret color (P3-15).
        theme: { ...terminalTheme, cursor: terminalTheme.cursor || terminalTheme.foreground || '#ffffff' },
        allowProposedApi: true,
        customGlyphs: true,
        overviewRuler: { width: 6 },
    };
    // Double-click word separators: pass the option only when the user
    // configured a non-empty set (see _normalizeWordSeparators); an unset
    // config must keep following the vendored default instead of pinning a
    // copy of it.
    const wordSeparators = _normalizeWordSeparators(c.wordSeparators);
    if (wordSeparators) options.wordSeparator = wordSeparators;
    return options;
}

// OSC 8 hyperlinks: same unified entry as plain links, replacing the vendored
// default (confirm() + window.open, which wry swallows). Assigned after
// construction because the activate closure needs the term for the TUI-mode
// consumption gate; OscLinkProvider reads options.linkHandler lazily at
// provideLinks time, so setting it before term.open() still replaces the
// default from birth.
function _installLinkHandler(term) {
    term.options.linkHandler = {
        activate: (event, uri) => LinkOpen.handleLinkActivate(event, uri, { osc8: true, term }),
        hover: (event, uri) => LinkOpen.showLinkTip(event, uri),
        leave: () => LinkOpen.hideLinkTip(),
    };
}

// ── OSC 52 clipboard provider ──
let _osc52PermissionGeneration = 0;
let _osc52PermissionEnabled;

function _syncOsc52Permission() {
    const enabled = _settingsConfig.osc52 !== false;
    if (_osc52PermissionEnabled !== enabled) {
        _osc52PermissionEnabled = enabled;
        _osc52PermissionGeneration++;
    }
    return enabled;
}

// Tauri: goes through a Rust command (system clipboard, not subject to WebView2's
// user-gesture restriction — OSC 52 is triggered by terminal output, and
// navigator.clipboard throws NotAllowedError outside a gesture)
// Electron: goes through the native clipboard (synchronous, wrapped in a Promise to match the addon interface)
function _createClipboardAddon() {
    const isTauri = !!(window.__TAURI__ && window.__TAURI__.event);
    let term, activeRequest = null, disposed = false;
    _syncOsc52Permission();
    const allowed = () => {
        if (!_syncOsc52Permission() || disposed || !activeRequest) return false;
        if (activeRequest.generation !== _osc52PermissionGeneration) return false;
        const owner = _resolveTermOwner(term)?.owner;
        return !!owner && !!activeRequest.backend && owner.tabId === activeRequest.backend && !owner._sessionFailed;
    };
    const provider = {
        readText: (clipboard) => {
            if (clipboard !== 'c' || !allowed()) return Promise.resolve('');
            if (isTauri) return ipcRenderer.invoke('clipboard-read-text').catch(() => '');
            return Promise.resolve(require('electron').clipboard.readText());
        },
        writeText: (clipboard, text) => {
            if (clipboard !== 'c' || !allowed()) return Promise.resolve();
            if (isTauri) {
                // OSC 52 output is newer than any in-flight selection write, so
                // advance the bridge generation before writing directly.
                const bridgeClipboard = require('electron').clipboard;
                if (bridgeClipboard && typeof bridgeClipboard.noteDirectWrite === 'function') {
                    bridgeClipboard.noteDirectWrite();
                }
                return ipcRenderer.invoke('clipboard-write-text', { text }).catch(() => {});
            }
            require('electron').clipboard.writeText(text);
            return Promise.resolve();
        },
    };
    const addon = new ClipboardAddon(undefined, provider);
    return {
        activate(terminal) {
            term = terminal;
            // The bundled addon uses only parser registration and input on
            // this facade. Guard both ends of its asynchronous query without
            // relying on private addon methods or modifying the vendor.
            addon.activate({
                parser: { registerOscHandler: (id, handler) => term.parser.registerOscHandler(id, data => {
                    _syncOsc52Permission();
                    activeRequest = {
                        generation: _osc52PermissionGeneration,
                        backend: _resolveTermOwner(term)?.owner?.tabId,
                    };
                    if (!allowed()) { activeRequest = null; return true; }
                    // xterm suspends this parser until the returned promise
                    // settles, so the token belongs to exactly one request.
                    const finish = () => { activeRequest = null; return true; };
                    try {
                        const result = handler(data);
                        return result && typeof result.then === 'function' ? result.then(finish, finish) : finish();
                    } catch (e) { return finish(); }
                }) },
                input(data, userInput) {
                    // A disable/re-enable, close, or reconnect invalidates a
                    // pending read even if its native request already finished.
                    if (allowed()) term.input(data, userInput);
                },
            });
        },
        dispose() {
            disposed = true;
            activeRequest = null;
            addon.dispose?.();
        },
    };
}

// Shortcut passthrough handler (single entry point): the CURRENT command
// palette / quick commands combos are handed to shortcuts.js for dispatch.
// The check reads the live bindings: once the user rebinds those actions, the
// freed combo must fall through to the terminal (bash history, vim completion)
// instead of dying here. xterm semantics: returning false stops processing
// (true continues).
function _shortcutPassthrough(term, e) {
    if (typeof _getShortcutBindings !== 'function' || typeof comboFromEvent !== 'function') return true;
    const bindings = _getShortcutBindings();
    const combo = comboFromEvent(e);
    // '' (cleared binding) never equals a real combo, so a cleared panel
    // action's keys always reach the terminal.
    return combo !== bindings.commandPalette && combo !== bindings.quickCommands;
}

// Ctrl+J over win32-input-mode (local ConPTY sessions only). The legacy byte
// path makes OpenConsole rewrite LF into a Ctrl+Enter INPUT_RECORD, so
// event-level stdin readers (crossterm, kimi) never see Ctrl+J; serializing
// the key as a full INPUT_RECORD (what Windows Terminal emits) delivers it
// intact. Returns true when the event was handled (swallow it), false to
// let xterm process it normally. keyup/keypress are swallowed without a
// resend — only keydown serializes.
//
// The owner is resolved at EVENT TIME by terminal identity: split/drag
// migration moves a term between tab and pane wrappers, and a handler closed
// over the original pair keeps targeting the stale wrapper — whose tabId was
// nulled by the move, so the key was handled yet sent nowhere (swallowed).
// The gate is keyed by backend session id (win32-input.js gatedSessions) for
// the same reason: the id is the only handle that travels with the session.
function _resolveTermOwner(term) {
    if (typeof TabManager === 'undefined' || !TabManager?.tabs) return null;
    for (const tab of TabManager.tabs) {
        // Closing is committed at initiation: from the moment closeTab marks
        // the tab, its session is dead for routing even though the tab object
        // (with term/backend) stays alive for the exit animation's deferred
        // removal. Skipping it here invalidates every owner-resolved consumer
        // (keyboard input, resize debounces, right-click paste) immediately,
        // without touching the animation or its timers.
        if (TabManager._closingTabs && TabManager._closingTabs.has(tab.id)) continue;
        if (tab.term === term) return { tab, owner: tab };
        if (tab.splitRoot && typeof getAllPanes === 'function') {
            const pane = getAllPanes(tab).find(p => p.term === term);
            if (pane) return { tab, owner: pane };
        }
    }
    return null;
}

// IME caret anchor provider: the smooth-cursor wrapper follows the terminal
// across migrations (split/extract/drag move it between the tab and pane
// slots), so the provider must read the CURRENT owner's wrapper at call
// time. A closure over the wrapper it was wired for keeps reading the old
// owner's cleared slot after the move — IME anchoring would silently fall
// back to the protocol cursor for the rest of the session. An unresolvable
// owner (mid-teardown) yields null, which anchors to the protocol cursor.
function _perceivedCaretProvider(term) {
    return () => {
        const resolved = _resolveTermOwner(term);
        return resolved?.owner?._smoothCursor?._adapter?.perceivedCaretCell?.() ?? null;
    };
}

// Right-click paste, shared by tab- and pane-wired terminals. The target is
// re-resolved after the async clipboard read (the terminal may have migrated
// to another wrapper mid-read), and validated against the backend id captured
// BEFORE the read: a same-session migration is allowed, while a close or a
// reconnect that swapped the backend generation drops the stale paste instead
// of delivering it to whatever session now owns the terminal. A source session
// KNOWN to have failed/disconnected (ssh error/drop or local process exit —
// see the _sessionFailed markers in ipc.js) cancels the paste even when its
// old backend id remains: with sync input on, delivering it would broadcast
// into the still-healthy siblings of the current tab.
async function _pasteFromClipboardInto(term) {
    const startBackend = _resolveTermOwner(term)?.owner?.tabId ?? null;
    try {
        const clipboard = require('electron').clipboard;
        const text = clipboard.readTextAsync ? await clipboard.readTextAsync() : clipboard.readText();
        if (!text) return;
        const resolved = _resolveTermOwner(term);
        if (!resolved) return;
        if ((resolved.owner.tabId ?? null) !== startBackend) return;
        if (resolved.owner._sessionFailed === true) return;
        // Deliver through xterm's paste path (its onData fires into
        // _sendInputForTerm, the same event-time owner resolution keyboard
        // input uses): scrolls the viewport to the bottom like a keystroke
        // and wraps the payload in bracketed-paste markers when the
        // application enabled mode 2004 — parity with Windows Terminal /
        // WezTerm hosts. The guards above already validated the owner, and
        // the send-time resolution repeats them at delivery.
        term.paste(text);
    } catch(e) {}
}

// Input routing for a terminal whose owning wrapper may have changed since the
// listener was registered (split/extract/drag migration): resolve the owner at
// SEND time. An unresolvable term (mid-teardown) sends nowhere instead of into
// a stale wrapper's session; sync-input broadcast follows the CURRENT tab, so
// no input leaks to pre-migration siblings.
function _sendInputForTerm(term, data) {
    // User input is a return signal for a pending WebGL recovery (throttled in
    // _tryWebglUserRetry; the input itself is routed unconditionally below).
    _retryWebglRecoveryForUserSignal(term, 'terminal-input');
    const resolved = _resolveTermOwner(term);
    if (!resolved) return;
    _sendPaneInput(resolved.tab, resolved.owner, data);
}

// Resize routing with the same event-time owner resolution: a debounce that
// fires after a migration must address the terminal's CURRENT backend, and a
// wrapper whose backend id is still pending sends nothing.
function _sendResizeForTerm(term, cols, rows) {
    if (!term || term._ztermReplayPending || term._ztermNeedsPostReplayFit) return;
    const resolved = _resolveTermOwner(term);
    if (!resolved) return;
    const owner = resolved.owner;
    if (owner && owner.tabId && cols && rows) {
        ipcRenderer.send('pty-resize', { tabId: owner.tabId, cols, rows });
    }
}

// ── Delayed terminal focus (fire-time validation) ──
// Terminals are focused through timers all over the tab/pane lifecycle
// (switchTo, _focusPane, the pane-close survivor, _maximizePane, migrations,
// terminal wiring). The callback runs tens to hundreds of milliseconds after
// scheduling, and inside that window the world moves: panes close (their term
// slot is nulled and the xterm disposed at close initiation), tabs close or
// switch away, panes are extracted/dragged to other owners, and the user can
// focus the search input or an overlay. A scheduling-time guard sees none of
// that, so every delayed focus re-validates at FIRE time:
// 1. resolve the term's CURRENT owner — a closed pane/tab, a terminal on a
//    closing tab or a detached term resolves to none: no focus, no deref;
// 2. the owner's tab must still be the ACTIVE tab;
// 3. in a split, the owner pane must still be the FOCUSED pane — the latest
//    explicit focus target stays authoritative;
// 4. the overlay/form-intent rule below, which depends on WHY the focus was
//    scheduled. Two modes (user focus intent is relative to the ORIGINAL
//    user operation, not to the moment a delayed completion schedules its
//    own timer):
//    - EXPLICIT activation (pane click, tab switch, close/maximize/move):
//      an open overlay (the existing .overlay.open keyboard policy) or a
//      form field (search input, rename field, palette input) that took
//      focus AFTER the activation is newer intent and blocks. A form field
//      that ALREADY held focus at activation does not — the real DOM moves
//      focus into .xterm at mousedown, so a pane click with the search bar
//      open still focuses the clicked terminal.
//    - PASSIVE completion (backend-ready wiring of a fresh terminal, refit,
//      deferred close/collapse machinery): no user activation stands behind
//      the timer — a LIVE form field holding focus at fire time is the
//      user's current state and must survive, even if it was focused before
//      the completion scheduled its timer (the user's original close/split
//      action predates their search/form entry).
//    An element inside .xterm is the terminal's own helper textarea and
//    never blocks.
// Validation gates FOCUS only: callbacks that also fit/resize keep doing
// that work — a skipped stale focus must not suppress required layout.
// A focused form field is LIVE user intent only while its surface is
// actually visible. The one hidden-focus quirk in this app: closeSearch
// leaves the now-invisible search input holding focus; while the bar is
// closed that focus is not live intent (its user dismissed it, and
// closeSearch's own fire-time callback owns the terminal refocus).
function _formFocusIsLive(el) {
    if (el && el.id === 'search-input') {
        const bar = typeof document !== 'undefined' ? document.getElementById('search-bar') : null;
        return !!(bar && bar.classList && bar.classList.contains('open'));
    }
    return true;
}

function _terminalFocusBlockedByIntent(priorFocus, passive) {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('.overlay.open')) return true;
    const el = document.activeElement;
    if (!el) return false;
    if (el.closest && el.closest('.xterm')) return false;
    const tag = el.tagName;
    const isForm = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
    if (!isForm) return false;
    // Passive completion is not a user activation: the user's LIVE form
    // focus always survives it (a dismissed search bar's hidden input does
    // not — see _formFocusIsLive).
    if (passive) return _formFocusIsLive(el);
    // Explicit activation: only a form focus NEWER than the activation
    // blocks (one already focused at activation time reflects the pre-click
    // state, which the real DOM's mousedown replaced).
    return el !== priorFocus;
}

// Focus `term` only if it is still the terminal the user should land on.
// `priorFocus` is the activeElement captured when the delayed work was
// SCHEDULED (null when unknown); `passive` selects the completion-mode
// intent rule. Returns whether the focus landed.
function _focusTerminalIfCurrent(term, priorFocus, passive) {
    if (!term) return false;
    const resolved = _resolveTermOwner(term);
    if (!resolved) return false;
    const { tab, owner } = resolved;
    if (TabManager.activeId !== tab.id) return false;
    if (tab.splitRoot) {
        const focusedPane = typeof getAllPanes === 'function' ? getAllPanes(tab).find(p => p.focused) : null;
        if (!focusedPane || focusedPane !== owner) return false;
    }
    if (_terminalFocusBlockedByIntent(priorFocus, passive)) return false;
    try { term.focus(); return true; } catch (e) { return false; }
}

// Focus-only delayed focus: reads the wrapper's term slot at fire time (a
// close inside the window nulls it), validated by _focusTerminalIfCurrent.
function _scheduleTerminalFocus(getTerm, delay, passive) {
    const priorFocus = (typeof document !== 'undefined' && document.activeElement) || null;
    setTimeout(() => {
        _focusTerminalIfCurrent(typeof getTerm === 'function' ? getTerm() : getTerm, priorFocus, passive);
    }, delay);
}

function _tryWin32CtrlJ(term, e) {
    const w32 = typeof window !== 'undefined' ? window.__win32Input : null;
    if (!w32 || !term || !w32.isCtrlJ(e)) return false;
    const resolved = _resolveTermOwner(term);
    if (!resolved) return false;
    const { tab, owner } = resolved;
    if (!owner.tabId || !w32.isGated?.(owner.tabId)) return false;
    // sync-input broadcasts to every pane of the tab — including SSH panes,
    // which must never receive win32 INPUT_RECORD bytes. Use the win32 path
    // only when every recipient's session is gated.
    if (tab.syncInput && tab.splitRoot) {
        const panes = typeof getAllPanes === 'function' ? getAllPanes(tab) : [];
        if (!panes.length || !panes.every(p => p.tabId && w32.isGated(p.tabId))) return false;
    }
    // We own the key from here. Suppress the browser default: WebView2 maps
    // Ctrl+J to its downloads flyout (browser accelerator keys are on the
    // default-action path, so preventDefault suppresses them).
    e.preventDefault?.();
    if (e.type !== 'keydown') return true;
    _sendPaneInput(tab, owner, w32.ctrlJSequence());
    // xterm's swallowed path would also scroll-on-input and re-show the
    // cursor; mirror the part the user can notice.
    owner.term?.scrollToBottom?.();
    return true;
}

// Per-terminal behavior installs: the zterm6 width provider (plane-1 emoji
// are 2 cells, matching what modern TUIs assume — the vendored UnicodeV6
// says 1, which breaks their CUP-based layouts) and the IME caret anchor
// guard (while the protocol cursor is hidden, the IME anchor follows the
// smooth-cursor adapter's perceived caret — the app-drawn caret the user
// actually sees — and falls back to stock protocol anchoring when no caret
// is known, which tracks the insertion point during input phases). Both
// live in our own modules loaded via renderer.html; failures are loud but
// must not break terminal creation. perceivedCaret is looked up lazily
// because the smooth-cursor adapter is only created after term.open().
function _installTerminalBehavior(term, perceivedCaret) {
    try {
        const install = window.ZTermCursorStyleDefaults?.installCursorStyleDefaults;
        if (install) {
            term._cursorStyleDefaults = install(term, {
                cursorStyle: term.options.cursorStyle,
                cursorBlink: term.options.cursorBlink,
            });
        }
    } catch(e) { console.warn('cursor style defaults install failed:', e); }
    try { window.__unicodeWidth?.installOn(term); } catch(e) { console.warn('unicode width install failed:', e); }
    try { window.__imeCaretAnchor?.patchTerminal(term, { perceivedCaret }); } catch(e) { console.warn('IME anchor patch failed:', e); }
}

function _wireTerminalBell(term) {
    let notificationPending = false;
    term.onBell(() => {
        const mode = _settingsConfig.bell || 'off';
        if (mode === 'off') return;
        // A terminal can move between tabs and panes without being rewired.
        const resolved = _resolveTermOwner(term);
        if (!resolved) return;
        const { tab, owner } = resolved;
        const foreground = TabManager.activeId === tab.id &&
            (!tab.splitRoot || owner.focused) && document.hasFocus?.() !== false;
        if ((mode === 'notification' || mode === 'notification+flash') &&
            !foreground && !notificationPending) {
            const label = resolveTabDisplayName(tab, [owner]) || '终端';
            showToast(label + '：终端程序请求关注');
            notificationPending = true;
            setTimeout(() => { notificationPending = false; }, 2500);
        }
        // Flash is an explicit visual preference, including in the foreground.
        if (mode === 'flash' || mode === 'notification+flash') {
            const tabEl = document.querySelector(`.tab[data-tab="${tab.id}"]`);
            if (tabEl) {
                clearTimeout(tabEl._bellFlashTimer);
                tabEl.classList.add('bell-flash');
                tabEl._bellFlashTimer = setTimeout(() => tabEl.classList.remove('bell-flash'), 2000);
            }
        }
    });
}

// Fallback viewport dimensions for a hidden restored tab whose legacy config
// has no saved contentCols/contentRows: reuse another visible single-terminal
// tab's grid since all unsplit tabs share #main-area's geometry and font
// metrics. Skipped while the SFTP dock narrows #main-area.
function _referenceViewportSize(excludeTab) {
    if (typeof TabManager === 'undefined' || !TabManager?.tabs) return null;
    const mainEl = typeof document !== 'undefined' ? document.getElementById('main-area') : null;
    if (mainEl?.classList?.contains('sftp-open')) return null;
    const active = typeof TabManager.getActive === 'function' ? TabManager.getActive() : null;
    const candidates = active && active !== excludeTab
        ? [active, ...TabManager.tabs.filter(t => t !== active && t !== excludeTab)]
        : TabManager.tabs.filter(t => t !== excludeTab);
    for (const t of candidates) {
        if (!t || t.type === 'settings' || t.splitRoot || !t.term) continue;
        const wrap = typeof document !== 'undefined' ? document.getElementById('wrap_' + t.id) : null;
        const inner = t.term.element ? t.term.element.parentElement : null;
        const visible = (wrap && wrap.classList?.contains('active'))
            || (inner && inner.clientWidth > 0 && inner.clientHeight > 0);
        if (!visible) continue;
        if (inner && inner.clientWidth > 0 && inner.clientHeight > 0
            && t.fitAddon && typeof t.fitAddon.proposeDimensions === 'function') {
            try {
                const proposed = t.fitAddon.proposeDimensions();
                if (proposed && proposed.cols >= 2 && proposed.rows >= 1) return proposed;
            } catch (e) {}
        }
        if (!t.term._ztermReplayPending && !t.term._ztermNeedsPostReplayFit
            && t.term.cols >= 2 && t.term.rows >= 1) {
            return { cols: t.term.cols, rows: t.term.rows };
        }
    }
    return null;
}

// Bounded FIFO live-write queue active only while a multi-segment restore
// replay still has later segments to enqueue. Prevents live output, buffered
// early bytes, or SSH status banners from interleaving between replay segments
// in xterm's async WriteBuffer.
const MAX_PENDING_LIVE_WRITES = 4096;
const MAX_PENDING_LIVE_WRITE_CHARS = 1048576;
const MAX_PENDING_OVERFLOW_CBS = 256;

function _clearPendingLiveWrites(term) {
    if (!term) return;
    term._ztermReplayQueueing = false;
    term._ztermPendingLiveWrites = null;
    term._ztermPendingLiveWriteChars = 0;
    term._ztermPendingOverflowCbs = null;
    term._ztermPendingLiveWriteOverflowed = false;
}

// Retain bounded callbacks from evicted overflow entries so parser watermarks
// (softwareCaretPort), background unread tracking, and diagnostics stay paired
// without unbounded growth under pathological floods.
function _recordPendingOverflowCb(term, cb) {
    if (typeof cb !== 'function') return;
    if (!Array.isArray(term._ztermPendingOverflowCbs)) {
        term._ztermPendingOverflowCbs = [cb];
        return;
    }
    const list = term._ztermPendingOverflowCbs;
    if (list.length < MAX_PENDING_OVERFLOW_CBS) {
        list.push(cb);
    } else {
        // Keep the earliest callbacks intact and always preserve the very
        // latest evicted callback so monotonic watermarks advance completely.
        list[list.length - 1] = cb;
    }
}

// Advance past a leading lone low surrogate and partial first line after
// overflow truncation/eviction so surviving output never starts mid-token.
function _alignPendingOverflowHead(text) {
    if (typeof text !== 'string' || !text) return '';
    let next = text;
    const first = next.charCodeAt(0);
    if (first >= 0xDC00 && first <= 0xDFFF) next = next.slice(1);
    const nl = next.indexOf('\n');
    if (nl >= 0 && nl < next.length - 1) next = next.slice(nl + 1);
    return next;
}

function _trimPendingOversizedChunk(text, targetCap) {
    if (typeof text !== 'string' || !text) return '';
    if (typeof _trimContentTail === 'function') {
        return _trimContentTail(text, targetCap).text;
    }
    return text.length > targetCap ? _alignPendingOverflowHead(text.slice(-targetCap)) : text;
}

function _flushPendingLiveWrites(term) {
    const queued = term && term._ztermPendingLiveWrites;
    const overflowCbs = term && term._ztermPendingOverflowCbs;
    const overflowed = !!(term && term._ztermPendingLiveWriteOverflowed);
    if (term) {
        term._ztermPendingLiveWrites = null;
        term._ztermPendingLiveWriteChars = 0;
        term._ztermPendingOverflowCbs = null;
        term._ztermPendingLiveWriteOverflowed = false;
        term._ztermReplayQueueing = false;
    }
    if (!term || _isTermDisposed(term)) return;
    if (overflowCbs && overflowCbs.length > 0) {
        const runOverflow = () => {
            if (_isTermDisposed(term)) return;
            for (let i = 0; i < overflowCbs.length; i++) {
                try { overflowCbs[i](); } catch (e) {}
            }
        };
        try { term.write('', runOverflow); } catch (e) {}
    }
    if (!queued || queued.length === 0) return;
    for (let i = 0; i < queued.length; i++) {
        const item = queued[i];
        if (_isTermDisposed(term)) break;
        const payload = (i === 0 && overflowed) ? ('\x1b[0m' + item.data) : item.data;
        try { term.write(payload, item.cb); } catch (e) {}
    }
}

function _writeOrQueueTerm(term, data, cb) {
    if (!term || _isTermDisposed(term)) return;
    if (term._ztermReplayQueueing) {
        if (!Array.isArray(term._ztermPendingLiveWrites)) {
            term._ztermPendingLiveWrites = [];
            term._ztermPendingLiveWriteChars = 0;
        }
        const text = typeof data === 'string' ? data : String(data ?? '');
        const queue = term._ztermPendingLiveWrites;
        const last = queue.length > 0 ? queue[queue.length - 1] : null;
        if (last && !last.cb && !cb) {
            last.data += text;
        } else {
            queue.push({ data: text, cb });
        }
        term._ztermPendingLiveWriteChars = (term._ztermPendingLiveWriteChars || 0) + text.length;
        let evicted = false;
        while (queue.length > 1 && (queue.length > MAX_PENDING_LIVE_WRITES || term._ztermPendingLiveWriteChars > MAX_PENDING_LIVE_WRITE_CHARS)) {
            const dropped = queue.shift();
            term._ztermPendingLiveWriteChars = Math.max(0, term._ztermPendingLiveWriteChars - dropped.data.length);
            _recordPendingOverflowCb(term, dropped.cb);
            evicted = true;
        }
        if (queue.length === 1 && queue[0].data.length > MAX_PENDING_LIVE_WRITE_CHARS) {
            const trimmed = _trimPendingOversizedChunk(queue[0].data, Math.floor(MAX_PENDING_LIVE_WRITE_CHARS / 2));
            queue[0].data = trimmed;
            term._ztermPendingLiveWriteChars = trimmed.length;
            term._ztermPendingLiveWriteOverflowed = true;
        } else if (evicted && queue.length > 0) {
            const prevLen = queue[0].data.length;
            const aligned = _alignPendingOverflowHead(queue[0].data);
            queue[0].data = aligned;
            term._ztermPendingLiveWriteChars = Math.max(0, term._ztermPendingLiveWriteChars - (prevLen - aligned.length));
            term._ztermPendingLiveWriteOverflowed = true;
        }
        return;
    }
    term.write(data, cb);
}

// Build a single- or multi-segment replay plan for a restoring tab. Delegates
// to `buildReplayPlan` (restore-content.js) with a safe fallback for minimal
// VM harnesses that omit restore-content.js.
function _buildTerminalReplayPlan(tab, viewportSize) {
    if (!_settingsConfig.restoreLocalContent || !tab || !tab._contentBuffer) return null;
    if (typeof buildReplayPlan === 'function') {
        return buildReplayPlan({
            content: tab._contentBuffer,
            savedCols: tab._contentCols,
            savedRows: tab._contentRows,
            savedSegments: tab._contentColSegments,
            viewportCols: viewportSize?.cols,
            viewportRows: viewportSize?.rows,
        });
    }
    if (typeof replayPayload !== 'function') return null;
    const replay = replayPayload(tab._contentBuffer);
    if (!replay) return { cols: null, rows: null, segments: [], needsViewportCols: false, needsViewportRows: false };
    const savedCols = typeof normalizeReplayCols === 'function'
        ? normalizeReplayCols(tab._contentCols)
        : (Number.isInteger(tab._contentCols) && tab._contentCols >= 2 ? tab._contentCols : null);
    const savedRows = typeof normalizeReplayRows === 'function'
        ? normalizeReplayRows(tab._contentRows)
        : (Number.isInteger(tab._contentRows) && tab._contentRows >= 1 ? tab._contentRows : null);
    const resolved = typeof resolveReplayDimensions === 'function'
        ? resolveReplayDimensions({
            savedCols,
            savedRows,
            viewportCols: viewportSize?.cols,
            viewportRows: viewportSize?.rows,
        })
        : { cols: savedCols || viewportSize?.cols || null, rows: savedRows || viewportSize?.rows || null };
    return {
        cols: resolved.cols,
        rows: resolved.rows,
        segments: [{ text: replay, cols: resolved.cols, rows: resolved.rows }],
        needsViewportCols: savedCols === null,
        needsViewportRows: savedRows === null,
    };
}

// Run a single- or multi-segment restore replay plan. Single-segment plans
// write directly in one pass; multi-segment plans chain
// `term.resize(cols, rows)` through xterm's WriteBuffer callbacks so each
// segment parses at its exact captured column and row dimensions while live
// writes queue in FIFO order until the final segment is enqueued.
function _runReplayPlan(term, plan, onReplayDone) {
    const segments = plan && Array.isArray(plan.segments) ? plan.segments : [];
    if (!term || segments.length === 0) return false;
    term._ztermReplayPending = true;
    term._ztermNeedsPostReplayFit = true;

    const finishDone = () => {
        term._ztermReplayPending = false;
        onReplayDone();
    };

    if (segments.length === 1) {
        try {
            term.write(segments[0].text, finishDone);
        } catch (e) {
            term._ztermReplayPending = false;
            try { onReplayDone(); } catch (e2) {}
        }
        return true;
    }

    term._ztermReplayQueueing = true;
    term._ztermPendingLiveWrites = [];
    term._ztermPendingLiveWriteChars = 0;
    term._ztermPendingOverflowCbs = null;
    term._ztermPendingLiveWriteOverflowed = false;

    const hadOwnDispose = Object.prototype.hasOwnProperty.call(term, 'dispose');
    const origDispose = typeof term.dispose === 'function' ? term.dispose : null;
    const restoreDispose = () => {
        if (!origDispose || term.dispose !== guardedDispose) return;
        if (hadOwnDispose) term.dispose = origDispose;
        else delete term.dispose;
    };
    const guardedDispose = function (...args) {
        _clearPendingLiveWrites(term);
        term._ztermReplayPending = false;
        restoreDispose();
        return origDispose.apply(this, args);
    };
    if (origDispose) term.dispose = guardedDispose;

    const abortReplay = () => {
        restoreDispose();
        term._ztermReplayPending = false;
        try { onReplayDone(); } catch (e2) {}
        _flushPendingLiveWrites(term);
    };

    const writeSegment = (idx) => {
        if (_isTermDisposed(term)) {
            restoreDispose();
            _clearPendingLiveWrites(term);
            term._ztermReplayPending = false;
            return;
        }
        const seg = segments[idx];
        try {
            if (idx > 0) {
                const targetCols = seg.cols || term.cols;
                const targetRows = seg.rows || term.rows;
                if (targetCols !== term.cols || targetRows !== term.rows) {
                    term.resize(targetCols, targetRows);
                }
            }
            if (idx === segments.length - 1) {
                restoreDispose();
                term._ztermReplayQueueing = false;
                term.write(seg.text, finishDone);
                _flushPendingLiveWrites(term);
            } else {
                term.write(seg.text, () => writeSegment(idx + 1));
            }
        } catch (e) {
            abortReplay();
        }
    };

    writeSegment(0);
    return true;
}

// ── Terminal wiring (shared by PTY and SSH) ──
function wireTerminal(tab, tabId) {
    tab.tabId = tabId;

    const { wrap, inner } = createTermWrap(tab);
    // Self-heal duplicate wraps: an SSH retry disposes the xterm but can leave
    // the previous wrap mounted. Two elements sharing 'wrap_<id>' break
    // switchTo()'s getElementById (first match wins), and a retry-created wrap
    // keeps its 'active' class forever — a full-viewport absolute layer that
    // covers every tab (the restore "all tabs show one session" bug). Drop
    // any survivor before mounting the new one.
    const oldWrap = document.getElementById('wrap_' + tab.id);
    if (oldWrap) {
        if (typeof _disconnectObserversIn === 'function') _disconnectObserversIn(oldWrap);
        else if (oldWrap._resizeObserver) oldWrap._resizeObserver.disconnect();
        oldWrap.remove();
    }
    document.getElementById('main-area').appendChild(wrap);

    const termOpts = _buildTerminalOptions();
    let replayPlan = null;
    if (_settingsConfig.restoreLocalContent && tab._contentBuffer) {
        const savedReplayCols = typeof normalizeReplayCols === 'function'
            ? normalizeReplayCols(tab._contentCols)
            : (Number.isInteger(tab._contentCols) && tab._contentCols >= 2 ? tab._contentCols : null);
        const savedReplayRows = typeof normalizeReplayRows === 'function'
            ? normalizeReplayRows(tab._contentRows)
            : (Number.isInteger(tab._contentRows) && tab._contentRows >= 1 ? tab._contentRows : null);
        const normSavedSegs = typeof normalizeColSegments === 'function'
            ? normalizeColSegments(tab._contentColSegments, tab._contentBuffer.length)
            : [];
        const hasUntrackedPrefix = normSavedSegs.length > 0 && normSavedSegs[0].offset > 0;
        const anySegMissingRows = normSavedSegs.length === 0 || normSavedSegs.some(s => s.rows === undefined);
        const needRefSize = hasUntrackedPrefix
            || (!savedReplayCols && normSavedSegs.length === 0)
            || (!savedReplayRows && anySegMissingRows);
        const refSize = needRefSize ? _referenceViewportSize(tab) : null;
        replayPlan = _buildTerminalReplayPlan(tab, refSize);
        if (replayPlan && replayPlan.segments.length > 0) {
            if (replayPlan.cols) termOpts.cols = replayPlan.cols;
            if (replayPlan.rows) termOpts.rows = replayPlan.rows;
        }
    }

    const term = new Terminal(termOpts);
    _installLinkHandler(term);
    _installTerminalBehavior(term, _perceivedCaretProvider(term));
    let fitAddon, searchAddon;
    try { fitAddon = new FitAddon(); term.loadAddon(fitAddon); } catch(e) { console.warn('FitAddon init failed:', e); }
    try { searchAddon = new SearchAddon(); term.loadAddon(searchAddon); } catch(e) { console.warn('SearchAddon init failed:', e); }
    // Keep one permission-gated handler installed across live setting changes.
    try { term.loadAddon(_createClipboardAddon()); } catch(e) { console.warn('ClipboardAddon init failed:', e); }
    try { term.loadAddon(_createWebLinksAddon(term)); } catch(e) { console.warn('WebLinksAddon init failed:', e); }
    _wireSearchAddon(term, searchAddon);

    term.open(inner);
    // For a visible tab restoring scrollback missing saved width/height (legacy
    // saves or untracked legacy prefix), adopt the live viewport grid
    // synchronously before writing replay bytes while preserving any stored
    // capture dimensions.
    if (replayPlan && replayPlan.segments.length > 0
        && (replayPlan.needsViewportCols || replayPlan.needsViewportRows)
        && inner.clientWidth > 0 && inner.clientHeight > 0
        && fitAddon && typeof fitAddon.proposeDimensions === 'function') {
        try {
            const proposed = fitAddon.proposeDimensions();
            if (proposed && proposed.cols >= 2 && proposed.rows >= 1) {
                const livePlan = _buildTerminalReplayPlan(tab, proposed);
                if (livePlan && livePlan.segments.length > 0) {
                    replayPlan = livePlan;
                    const targetCols = replayPlan.cols || term.cols;
                    const targetRows = replayPlan.rows || term.rows;
                    if (targetCols !== term.cols || targetRows !== term.rows) {
                        term.resize(targetCols, targetRows);
                    }
                }
            }
        } catch (e) {}
    }
    term.attachCustomKeyEventHandler(e => {
        if (_tryWin32CtrlJ(term, e)) return false;
        return _shortcutPassthrough(term, e);
    });
    // Assign tab.term before _attachWebglRenderer so _resolveTermOwner resolves
    // this owner immediately if initial attach fails and schedules recovery.
    tab.term = term;
    tab.fitAddon = fitAddon;
    // WebGL attaches only while the wrap is visible (context budget — see
    // _attachWebglRenderer); a background tab renders through the DOM
    // renderer until activation.
    if (wrap.classList.contains('active')) _attachWebglRenderer(tab, term);
    _wireViewportVisibilitySync();

    function applyFit() {
        if (_isTermDisposed(term) || tab.term !== term) return;
        if (_spannerDrag || TabManager._maximizing) return;
        _fitWithScroll(tab.term, fitAddon, inner);
    }

    // First fit: wait for DOM layout to settle; later size changes are covered by setupWrapResizeObserver
    term._ztermInitFitTimer = setTimeout(() => {
        term._ztermInitFitTimer = null;
        applyFit();
    }, 50);

    setupWrapResizeObserver(wrap, tab);

    term.onResize(({ cols, rows }) => {
        if (_isTermDisposed(term)) return;
        // Intermediate resizes during segmented replay must never leak to pty-resize.
        if (term._ztermReplayPending) return;
        if (TabManager._maximizing) return;
        if (TabManager._layoutTime && (Date.now() - TabManager._layoutTime) < 300) return;
        clearTimeout(term._ztermResizeDebounceTimer);
        term._ztermResizeDebounceTimer = setTimeout(() => {
            term._ztermResizeDebounceTimer = null;
            if (_isTermDisposed(term) || term._ztermReplayPending) return;
            // Owner resolved at FIRE time: the terminal may have migrated to
            // another wrapper during the debounce window, and a closure-captured
            // tabId would send the size to a dead or foreign session
            _sendResizeForTerm(term, cols, rows);
        }, 150);
    });

    // Fallback resize after 1s — covers slow-starting shells that missed the initial resize
    term._ztermFallbackResizeTimer = setTimeout(() => {
        term._ztermFallbackResizeTimer = null;
        if (term && !_isTermDisposed(term) && !term._ztermReplayPending && !term._ztermNeedsPostReplayFit && term.cols && term.rows) {
            _sendResizeForTerm(term, term.cols, term.rows);
        }
    }, 1000);

    tab._onDataDisp = term.onData(data => {
        // Owner resolved at send time (reconnect with preserved content swaps
        // the backend id; split/drag migration moves the terminal onto pane
        // wrappers without rebinding this listener)
        _sendInputForTerm(term, data);
    });
    _wireTabRenameChannel(term);
    _bindSyncExitOnClick(tab, term.element, term);

    // ── Bell notification ──
    _wireTerminalBell(term);

    // ── Select to copy (with smart wrap handling) ──
    term.onSelectionChange(() => {
        if (_settingsConfig.autoCopy === false) return;
        // A search-placed selection is not a user selection: copying it would
        // silently replace the clipboard with the latest match on every
        // typed character.
        if (_isSearchOwnedSelection(term)) return;
        const sel = term.getSelection();
        if (sel) {
            let text = sel;
            // Smart copy: strip soft-wrap line continuations
            if (_settingsConfig.smartCopy !== false) {
                text = _stripSoftWrap(text, term);
            }
            try {
                const clipboard = require('electron').clipboard;
                clipboard.writeText(text);
            } catch(e) {}
        }
    });

    // ── Right-click paste ──
    // Electron's clipboard.readText() is synchronous; Tauri (WebView2) only has the async
    // Clipboard API, read via the readTextAsync branch — both share the same
    // logic and the shared _pasteFromClipboardInto implementation (owner
    // re-resolution + session-generation validation).
    term.element.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (_settingsConfig.rightClickPaste === false) return;
        _pasteFromClipboardInto(term);
    });

    let historyReplay = false;
    if (replayPlan && replayPlan.segments.length > 0) {
        const onReplayDone = () => {
            if (_isTermDisposed(term)) return;
            const resolved = _resolveTermOwner(term);
            if (!resolved) return;
            const owner = resolved.owner;
            const parentEl = term.element ? term.element.parentElement : null;
            const visible = !!(parentEl && parentEl.clientWidth > 0 && parentEl.clientHeight > 0);
            if (!visible) return;
            if (_spannerDrag || TabManager._maximizing || _windowResizing || _sftpAnimating) {
                _schedulePostReplayFit(term);
                return;
            }
            if (owner.fitAddon) _fitTermSync(term, owner.fitAddon, parentEl);
        };
        historyReplay = _runReplayPlan(term, replayPlan, onReplayDone);
        if (historyReplay) {
            if (typeof markTabReplaySeparator === 'function') {
                markTabReplaySeparator(tab);
            } else if (typeof tab._contentBuffer === 'string' && tab._contentBuffer.length > 0) {
                tab._replaySeparatorPending = true;
            }
        }
    }
    if (!historyReplay) {
        delete tab._replaySeparatorPending;
    }

    // Both writes share xterm's ordered queue (and multi-segment replays hold
    // live writes in FIFO order until the final segment enters WriteBuffer).
    // History is display-only, so live input remains usable while it parses
    // and live output follows it.
    if (ptyBuffers[tabId]) {
        const pending = ptyBuffers[tabId];
        delete ptyBuffers[tabId];
        if (typeof _writeBufferedOutput === 'function') {
            _writeBufferedOutput(tab, tab, pending, { conservative: historyReplay });
        } else {
            _writeOrQueueTerm(term, pending);
        }
    }

    if (TabManager.activeId === tab.id) {
        // Fire-time validated, PASSIVE mode: backend-ready wiring is a
        // completion, not a user activation — a close/reconnect inside the
        // 150ms window disposes this terminal or nulls the tab slot, and any
        // form field the user is holding focus in survives the arrival.
        _scheduleTerminalFocus(() => tab.term, 150, true);
        // The ACTIVE terminal just became usable (late backend arrival /
        // reconnect of the active tab): an open search bar with a query must
        // rebind to it now instead of waiting for the next user action.
        // No-ops unless the bar is open with a query and the owner moved.
        _refreshSearchAfterActiveChange();
    }
}

// Split-pane sync input: when syncInput is on, input is broadcast to every pane of the tab.
// Every receiving pane's caret adapter sees the input for echo classification
// (typing slides draw plain, navigation slides invert), not just the focused one.
function _sendPaneInput(tab, pane, data) {
    if (tab.syncInput && tab.splitRoot) {
        getAllPanes(tab).forEach(p => {
            p._smoothCursor?._adapter?.noteInput?.(data);
            if (p.tabId) {
                if (typeof SFTP !== 'undefined' && SFTP.noteTerminalInput) SFTP.noteTerminalInput(p.tabId, data);
                ipcRenderer.send('pty-input', { tabId: p.tabId, data });
            }
        });
    } else if (pane.tabId) {
        pane._smoothCursor?._adapter?.noteInput?.(data);
        if (typeof SFTP !== 'undefined' && SFTP.noteTerminalInput) SFTP.noteTerminalInput(pane.tabId, data);
        ipcRenderer.send('pty-input', { tabId: pane.tabId, data });
    }
}

// Explicit opt-in tab rename channel: OSC 1337 with a `ZTermTabName=` payload
// (ESC ] 1337 ; ZTermTabName=<name> ST, BEL or ST terminator; empty value
// clears). Plain OSC 0/2 window titles deliberately do NOT rename tabs. The
// owner is resolved at EVENT TIME by terminal identity: split/unsplit/
// extract/drag migrations move a term between tab and pane wrappers without
// re-wiring this hook, so a closure over the original tab/pane pair would
// keep writing the stale wrapper (and the display overlay reads `_toolName`
// from whichever slot the term is owned by NOW — tab for single-terminal
// tabs, pane for splits).
function _wireTabRenameChannel(term) {
    if (!term || !term.parser || typeof term.parser.registerOscHandler !== 'function') return;
    // One registration per terminal: the OSC registry is a per-id handler
    // list, so a re-wire of the same term would double-apply every rename.
    if (term._ztermRenameChannelWired) return;
    term._ztermRenameChannelWired = true;
    term.parser.registerOscHandler('1337', (data) => {
        const name = parseTabRenamePayload(data);
        // Not our payload (iTerm2/WezTerm 1337 sequences, ...): decline so a
        // later-registered handler can still consume it.
        if (name === null) return false;
        const resolved = _resolveTermOwner(term);
        if (resolved) _applyToolName(resolved.tab, resolved.owner, name);
        return true;
    });
}

// The tool name is stored on the pane (or on the tab itself for single-
// terminal tabs) and is a pure display overlay: it must never be written into
// tab.name and never persisted. An empty name clears the tool name. Only
// refresh when the visible label actually moved — a manual rename
// (_customName) keeps winning, and a no-op write skips the re-render.
function _applyToolName(ownerTab, paneLike, name) {
    if (!ownerTab || !paneLike) return;
    const oldDisplay = TabManager._tabDisplayName(ownerTab);
    if (name === '') delete paneLike._toolName;
    else paneLike._toolName = name;
    if (TabManager._tabDisplayName(ownerTab) !== oldDisplay) TabManager.refreshTabDisplay(ownerTab);
}

// While sync input is on, clicking any pane (including the focused one) exits it.
// The owning tab is looked up dynamically: term.element's DOM position changes after a
// move (drag-split), so resolve .split-pane[data-pane] back to its pane and then its tab,
// avoiding a closure over the stale tab that would break the exit.
function _bindSyncExitOnClick(tab, element, term) {
    if (!element || element._syncExitBound) return;
    element._syncExitBound = true;
    element.addEventListener('mousedown', () => {
        // Dynamic reverse lookup: term.element's ancestor .split-pane[data-pane] gives the
        // pane.id, then TabManager.tabs yields the owning tab (automatically points at the
        // new tab after a move)
        const paneEl = element.closest('.split-pane');
        let ownerTab = null;
        if (paneEl) {
            ownerTab = tab; // fallback: pane id matched nothing, keep the wired tab
            const paneId = paneEl.getAttribute('data-pane');
            for (const t of TabManager.tabs) {
                if (t.splitRoot && getAllPanes(t).some(p => p.id === paneId)) { ownerTab = t; break; }
            }
        } else {
            // No .split-pane ancestor: single-tab DOM. The captured tab is
            // only a guess here — an extract/drag may have moved this
            // terminal onto another tab without rebinding (the
            // _syncExitBound guard), so resolve the CURRENT owner by
            // terminal identity. An unresolvable owner (mid-teardown) exits
            // nothing: flipping the stale capture would silently turn sync
            // input off on a tab the user is not even looking at.
            const resolved = _resolveTermOwner(term);
            if (!resolved) return;
            ownerTab = resolved.tab;
        }
        if (!ownerTab.syncInput) return;
        ownerTab.syncInput = false;
        const rootEl = document.getElementById('split_' + ownerTab.id);
        if (rootEl) rootEl.classList.remove('sync-input');
        showToast('同步输入已关闭');
    });
}

function wireTerminalToPane(tab, pane) {
    const bodyEl = document.getElementById('pane-body_' + pane.id);
    if (!bodyEl) return;

    const term = new Terminal(_buildTerminalOptions());
    _installLinkHandler(term);
    _installTerminalBehavior(term, _perceivedCaretProvider(term));
    let fitAddon, searchAddon;
    try { fitAddon = new FitAddon(); term.loadAddon(fitAddon); } catch(e) { console.warn('FitAddon init failed:', e); }
    try { searchAddon = new SearchAddon(); term.loadAddon(searchAddon); } catch(e) { console.warn('SearchAddon init failed:', e); }
    // Keep one permission-gated handler installed across live setting changes.
    try { term.loadAddon(_createClipboardAddon()); } catch(e) { console.warn('ClipboardAddon init failed:', e); }
    try { term.loadAddon(_createWebLinksAddon(term)); } catch(e) { console.warn('WebLinksAddon init failed:', e); }
    _wireSearchAddon(term, searchAddon);

    term.open(bodyEl);
    term.attachCustomKeyEventHandler(e => {
        if (_tryWin32CtrlJ(term, e)) return false;
        return _shortcutPassthrough(term, e);
    });
    // Assign pane.term before _attachWebglRenderer so _resolveTermOwner resolves
    // this owner immediately if initial attach fails and schedules recovery.
    pane.term = term;
    pane.fitAddon = fitAddon;
    // WebGL addon loads after open() — see _attachWebglRenderer for the race
    // details; contexts are budgeted by visibility (only the active tab's
    // panes hold one).
    if (TabManager.activeId === tab.id) _attachWebglRenderer(pane, term);
    _wireViewportVisibilitySync();

    function applyFit(retries = 10) {
        if (_isTermDisposed(term) || pane._retired || pane.term !== term) return;
        // _windowResizing: suppress fit (and the immediate resize report)
        // while the window is being drag-resized — this observer replaced the
        // guarded one _renderSplit installed, so it must honor the same
        // contract as setupWrapResizeObserver: per-frame full fits fire a
        // pty-resize storm at the remote (nvim/htop resized every frame);
        // split.js's resize settlement performs the final fit after the drag.
        // _sftpAnimating: same suppression while the SFTP dock animates its
        // width (open/close/drag); the dock settle pass performs the final fit.
        if (_spannerDrag || TabManager._maximizing || _windowResizing || _sftpAnimating) return;
        if (retries <= 0) return;
        if (bodyEl.clientWidth === 0 || bodyEl.clientHeight === 0) {
            clearTimeout(term._ztermInitFitTimer);
            term._ztermInitFitTimer = setTimeout(() => {
                term._ztermInitFitTimer = null;
                applyFit(retries - 1);
            }, 50);
            return;
        }
        _fitWithScroll(pane.term, fitAddon, bodyEl);
        // After the initial fit, explicitly send the final size directly: the first fit's
        // onResize may fall inside the _layoutTime suppression window and be dropped, and
        // a later fit with unchanged size never fires onResize again — the backend would
        // stay at 80x24 forever (nvim UI garbled). The owner is resolved at send time —
        // this terminal may already have migrated off the pane it was wired for.
        const suppressed = TabManager._layoutTime && (Date.now() - TabManager._layoutTime) < 300;
        if (!suppressed && pane.term?.cols && pane.term.rows) {
            _sendResizeForTerm(term, pane.term.cols, pane.term.rows);
        }
    }

    // Wait for the CSS transition (200ms) to finish before the initial fit, to avoid measuring an intermediate size
    term._ztermInitFitTimer = setTimeout(() => {
        term._ztermInitFitTimer = null;
        applyFit();
    }, 300);

    // Disconnect any previous ResizeObserver on this body to avoid double-fit
    if (bodyEl._resizeObserver) { bodyEl._resizeObserver.disconnect(); }
    let rafPending = false;
    const observer = new ResizeObserver(() => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            applyFit();
            rafPending = false;
        });
    });
    observer.observe(bodyEl);
    bodyEl._resizeObserver = observer;

    term.onResize(({ cols, rows }) => {
        if (_isTermDisposed(term)) return;
        if (term._ztermReplayPending) return;
        if (TabManager._maximizing) return;
        // Intermediate sizes during the split layout animation (200ms) are not sent; send once the animation has settled
        if (TabManager._layoutTime && (Date.now() - TabManager._layoutTime) < 300) return;
        clearTimeout(term._ztermResizeDebounceTimer);
        term._ztermResizeDebounceTimer = setTimeout(() => {
            term._ztermResizeDebounceTimer = null;
            if (_isTermDisposed(term) || term._ztermReplayPending) return;
            // Owner resolved at FIRE time: extract/drag migration may have moved
            // this terminal onto another wrapper during the debounce window
            _sendResizeForTerm(term, cols, rows);
        }, 150);
    });

    pane._onDataDisp = term.onData(data => {
        _sendInputForTerm(term, data);
    });
    _wireTabRenameChannel(term);
    _bindSyncExitOnClick(tab, term.element, term);

    // ── Bell notification ──
    _wireTerminalBell(term);

    // ── Select to copy (with smart wrap handling) ──
    term.onSelectionChange(() => {
        if (_settingsConfig.autoCopy === false) return;
        // Search-owned selections never reach the clipboard (see wireTerminal).
        if (_isSearchOwnedSelection(term)) return;
        const sel = term.getSelection();
        if (sel) {
            let text = sel;
            // Smart copy: strip soft-wrap line continuations
            if (_settingsConfig.smartCopy !== false) {
                text = _stripSoftWrap(text, term);
            }
            try {
                const clipboard = require('electron').clipboard;
                clipboard.writeText(text);
            } catch(e) {}
        }
    });

    // ── Right-click paste ──
    // Owner re-resolution + session-generation validation live in
    // _pasteFromClipboardInto (shared with wireTerminal's handler).
    term.element.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (_settingsConfig.rightClickPaste === false) return;
        _pasteFromClipboardInto(term);
    });

    // Sync pane focus visual when terminal receives focus
    const syncFocus = () => {
        const ownerTab = TabManager.tabs.find(t => t.splitRoot && getAllPanes(t).some(pp => pp.id === pane.id));
        if (!ownerTab) return;
        // Maximize state is per-tab (the owning tab is the single source of
        // truth): while it shows a maximized pane, focus changes are suppressed
        if (ownerTab._maximizedPaneId) return;
        getAllPanes(ownerTab).forEach(p => p.focused = (p.id === pane.id));
        const container = document.getElementById('split_' + ownerTab.id);
        if (container) {
            container.querySelectorAll('.split-pane').forEach(el => {
                el.classList.toggle('active', el.getAttribute('data-pane') === pane.id);
            });
        }
    };
    // Use xterm onFocus if available (v5+), else fall back to textarea focus
    if (typeof term.onFocus === 'function') {
        term.onFocus(syncFocus);
    } else {
        term.textarea?.addEventListener('focus', syncFocus);
    }

    if (ptyBuffers[pane.tabId]) {
        const pending = ptyBuffers[pane.tabId];
        delete ptyBuffers[pane.tabId];
        if (typeof _writeBufferedOutput === 'function') _writeBufferedOutput(tab, pane, pending);
        else term.write(pending);
    }

    if (TabManager.activeId === tab.id && pane.focused) {
        // Fire-time validated, PASSIVE mode: backend-ready wiring is a
        // completion, not a user activation — a close/migration inside the
        // 150ms window changes or clears the pane slot, and any form field
        // the user is holding focus in survives the arrival (their split
        // action predates their search/form entry).
        _scheduleTerminalFocus(() => pane.term, 150, true);
        // The ACTIVE pending pane just received its terminal (pty-created →
        // wireTerminalToPane): an open search bar with a query must rebind to
        // the now-usable active terminal. No-ops unless the bar is open with a
        // query and the owner moved.
        _refreshSearchAfterActiveChange();
    }
    // After wiring is complete, schedule one more size-settlement fallback (covers cases where onResize was suppressed or the size never changed)
    if (tab.splitRoot) _scheduleSettleResize(tab);
}

// ── Terminal search ──
// Search capability is keyed by the terminal instance rather than the wrapper
// it was wired for: split/extract/drag migrations move terminals between the
// tab and pane wrapper slots, and a wrapper-slot lookup would miss the addon
// after the move — or keep serving another session's addon from a stale slot.
// The addon itself is loaded ON the terminal; this map is only the ownership
// handle that survives every migration.
const _searchAddonByTerm = new WeakMap();
// The terminal whose addon currently owns the global search bar (its query,
// counter and match decorations). Every result event is gated on it: the
// addon also refreshes results from background writes/resizes, and an
// unguarded handler would let a background terminal overwrite the active
// one's counter or repopulate a closed search bar.
let _searchOwnerTerm = null;
// The query that produced the current selection. The addon anchors a find
// call on the terminal's existing selection; when the QUERY changes that
// selection belongs to the old query and would start the new search
// mid-buffer, so doSearch drops it and every edited query restarts from the
// top. Navigation (Enter/Shift+Enter) keeps the selection to advance.
let _searchLastQuery = '';
function _getActiveSearchTerm() {
    const tab = TabManager.getActive();
    if (!tab || tab.type === 'settings') return null;
    return tab.splitRoot
        ? (getAllPanes(tab).find(p => p.focused)?.term ?? null)
        : (tab.term ?? null);
}
function _getActiveSearchTarget() {
    const term = _getActiveSearchTerm();
    if (!term) return null;
    const addon = _searchAddonByTerm.get(term) || null;
    return addon ? { term, addon } : null;
}
// Shared registration for both wiring paths (tab + pane): the WeakMap
// ownership handle plus the owner-gated counter update.
function _wireSearchAddon(term, searchAddon) {
    if (!term || !searchAddon) return;
    _searchAddonByTerm.set(term, searchAddon);
    // Open the placing window around every addon find, not just the explicit
    // doSearch/_navigateSearch calls: the addon also re-runs finds on its own
    // (onWriteParsed/onResize schedule a delayed refresh whose findPrevious
    // re-selects a match, possibly at coordinates that moved since the last
    // find — resize reflow, scrollback trim). select() fires onSelectionChange
    // BEFORE the addon's results event refreshes the snapshot, so the snapshot
    // alone cannot recognize those re-selections and auto-copy would clobber
    // the clipboard with the match text. The flag makes every addon-placed
    // selection search-owned; a later manual selection still copies normally.
    for (const name of ['findNext', 'findPrevious']) {
        const orig = searchAddon[name];
        if (typeof orig !== 'function') continue;
        searchAddon[name] = function (...args) {
            const prev = _searchPlacingSelection;
            _searchPlacingSelection = true;
            try { return orig.apply(this, args); }
            finally { _searchPlacingSelection = prev; }
        };
    }
    searchAddon.onDidChangeResults(r => {
        if (_searchOwnerTerm !== term) return;
        document.getElementById('search-count').textContent = _formatSearchCount(r);
        // Keep the search-owned-selection snapshot current: the event fires
        // after every find (including the addon's own background refresh,
        // which re-selects a match and moves the selection).
        _captureSearchSelection(term);
    });
}
// The selection the last find left on the owner terminal, in buffer
// coordinates. The addon clears and sets the terminal selection itself while
// SEARCHING; the cleanup paths (close/reopen/empty query/owner switch) may
// only drop a selection that is still exactly the one the search placed —
// the user may have made a manual selection afterwards, and erasing that on
// close would destroy their selection.
let _searchSelection = null; // { term, start: {x,y}, end: {x,y} } | null
// Set for exactly the synchronous window in which a find call places its
// match selection: the vendored addon's findNext/findPrevious call
// terminal.select(), which fires onSelectionChange BEFORE the addon's own
// onDidChangeResults (where the snapshot below is refreshed) — at event time
// the snapshot still describes the PREVIOUS match, so the snapshot alone
// cannot recognize the selection being placed right now.
let _searchPlacingSelection = false;
function _captureSearchSelection(term) {
    let pos = null;
    try { pos = term.getSelectionPosition(); } catch(e) { pos = null; }
    _searchSelection = pos ? { term, start: pos.start, end: pos.end } : null;
}
// Clears the terminal's selection ONLY while it is still bit-for-bit the
// selection the search placed (same start/end). Anything else — a later
// manual selection, or no selection — is left untouched.
function _clearSearchOwnedSelection(term) {
    const snapshot = _searchSelection && _searchSelection.term === term ? _searchSelection : null;
    _searchSelection = null;
    if (!snapshot) return;
    let pos = null;
    try { pos = term.getSelectionPosition(); } catch(e) { pos = null; }
    if (!pos) return;
    if (pos.start.x === snapshot.start.x && pos.start.y === snapshot.start.y
        && pos.end.x === snapshot.end.x && pos.end.y === snapshot.end.y) {
        try { term.clearSelection(); } catch(e) {}
    }
}
// True while the terminal's current selection belongs to the search rather
// than the user: either it is being placed synchronously inside a find call
// (flag above), or it is still bit-for-bit the selection the last find left
// behind (same start/end as the snapshot — a later manual selection at a
// different range is the user's and must copy normally). Auto-copy skips
// both: a search match must never overwrite the system clipboard.
function _isSearchOwnedSelection(term) {
    if (_searchPlacingSelection) return true;
    const snapshot = _searchSelection && _searchSelection.term === term ? _searchSelection : null;
    if (!snapshot) return false;
    let pos = null;
    try { pos = term.getSelectionPosition(); } catch(e) { return false; }
    return !!pos && pos.start.x === snapshot.start.x && pos.start.y === snapshot.start.y
        && pos.end.x === snapshot.end.x && pos.end.y === snapshot.end.y;
}
// The vendored addon only fires onDidChangeResults when the find options
// carry a `decorations` object (its internal gate is
// fireResultsChanged(!!options?.decorations)), and the same options drive the
// match highlights and overview-ruler marks. One stable option set for every
// find call also keeps the addon's own didOptionsChange check from
// re-highlighting on each navigation step.
function _searchOptions() {
    return {
        caseSensitive: false,
        regex: false,
        wholeWord: false,
        decorations: {
            matchBackground: _getAccentColorAlpha(0.25),
            activeMatchBackground: _getAccentColorAlpha(0.55),
            matchOverviewRuler: _getAccentColorAlpha(0.45),
            activeMatchColorOverviewRuler: _getAccentColorAlpha(0.8),
        },
    };
}
// resultIndex is -1 when the current selection is not among the tracked
// results (e.g. a refresh race inside the addon) — show nothing rather than
// a bogus "0/N".
function _formatSearchCount(r) {
    return (r && r.resultCount > 0 && r.resultIndex >= 0) ? `${r.resultIndex + 1}/${r.resultCount}` : '';
}
// Releases global search strong references when `term` is being disposed so a
// closed or reconnected Terminal (scrollback, addons, detached DOM) is not
// retained until a later search runs.
function _releaseSearchOwner(term) {
    if (!term) return;
    if (_searchSelection && _searchSelection.term === term) {
        _searchSelection = null;
    }
    if (_searchOwnerTerm === term) {
        _searchOwnerTerm = null;
        _searchLastQuery = '';
        const countEl = typeof document !== 'undefined' ? document.getElementById('search-count') : null;
        if (countEl) countEl.textContent = '';
    }
}
// Clears every trace of the current query: the counter, the decorations and
// the SEARCH-OWNED selection on the OWNING terminal (which may no longer be
// the active one — switching tabs mid-search leaves the old owner
// highlighted), and the owner handle itself. A selection the user made after
// the last match is not search-owned and survives. With the owner cleared,
// the per-terminal result handlers write nothing and the addon's background
// refresh goes inert (no cached search term left on the old owner).
function _resetActiveSearch() {
    document.getElementById('search-count').textContent = '';
    _searchLastQuery = '';
    const owner = _searchOwnerTerm;
    _searchOwnerTerm = null;
    if (!owner) { _searchSelection = null; return; }
    try { _searchAddonByTerm.get(owner)?.clearDecorations(); } catch(e) {}
    _clearSearchOwnedSelection(owner);
}
// Makes `term` the search owner, dropping the previous owner's decorations
// and SEARCH-OWNED selection when the owner actually changes (a tab/pane
// switch moved the search to another terminal; the old owner's highlights
// must not linger on a background surface, and a retained search selection
// would make returning continue from a stale match instead of restarting
// from the top — a manual selection there is not ours to erase). Returns
// true when the owner changed.
function _adoptSearchOwner(term) {
    if (_searchOwnerTerm === term) return false;
    const prev = _searchOwnerTerm;
    _searchOwnerTerm = term;
    if (prev && prev !== term) {
        try { _searchAddonByTerm.get(prev)?.clearDecorations(); } catch(e) {}
        _clearSearchOwnedSelection(prev);
    }
    return true;
}
// TabManager notifies this whenever the ACTIVE TERMINAL may have changed
// (tab switch, pane focus move, split promotion, pane-close fallback). The
// search bar is global: with a query typed, its counter and highlights must
// follow the newly active terminal instead of showing the previous one's
// results. Idempotent by design — a notification that did not move the
// active terminal does nothing, so a repeated notification can never
// double-advance the navigation position.
function _refreshSearchAfterActiveChange() {
    const bar = document.getElementById('search-bar');
    if (!bar || !bar.classList.contains('open')) return;
    if (!document.getElementById('search-input').value) return;
    if (_getActiveSearchTerm() === _searchOwnerTerm) return;
    doSearch();
}
function openSearch() {
    const bar = document.getElementById('search-bar');
    bar.classList.add('open');
    document.getElementById('search-input').value = '';
    // A fresh open drops the previous query's owner state entirely: input and
    // counter start blank, the old owner keeps no decorations, and no
    // background addon refresh can repopulate the counter for the dead query.
    _cancelSearchInputDebounce();
    _resetActiveSearch();
    setTimeout(() => {
        if (bar.classList.contains('open')) document.getElementById('search-input').focus();
    }, 50);
}
function closeSearch() {
    document.getElementById('search-bar').classList.remove('open');
    _cancelSearchInputDebounce();
    _resetActiveSearch();
    // Focus is re-resolved AT FIRE time: the terminal captured at close can
    // be gone within the 50ms window (tab close disposes it, a switch moved
    // the active slot), and focusing a disposed terminal throws.
    setTimeout(() => {
        const bar = document.getElementById('search-bar');
        if (bar.classList.contains('open')) return;
        const term = _getActiveSearchTerm();
        if (term) { try { term.focus(); } catch(e) {} }
    }, 50);
}
function doSearch() {
    const query = document.getElementById('search-input').value;
    const target = _getActiveSearchTarget();
    if (!target || !query) { _resetActiveSearch(); return; }
    const queryChanged = _searchLastQuery !== query;
    _adoptSearchOwner(target.term);
    // An edited query restarts from the top: the previous query's selection
    // would anchor the new search mid-buffer (addon semantics). Only the
    // search's OWN selection is dropped — a manual selection is not ours.
    if (queryChanged) _clearSearchOwnedSelection(target.term);
    _searchLastQuery = query;
    // The find places its match selection synchronously; flag the window so
    // the auto-copy handler recognizes it as search-owned (see
    // _isSearchOwnedSelection). finally: a throwing addon must not leave the
    // flag set and suppress user copies forever.
    _searchPlacingSelection = true;
    try {
        target.addon.findNext(query, _searchOptions());
    } finally {
        _searchPlacingSelection = false;
    }
    // The event handler captured the fresh selection; capture here too so the
    // snapshot exists even on the no-event paths (e.g. a fresh owner with no
    // decorations wiring ever firing).
    _captureSearchSelection(target.term);
}
// Debounced wrapper for the TYPED search path (the input event). One scan is
// a synchronous walk of the whole scrollback plus a rebuild of up to 1000
// match decorations; typing a query letter by letter must not run that on
// every keystroke — one scan after the typing pause is what the user sees.
// doSearch itself stays synchronous for its programmatic callers (Enter
// navigation, the active-terminal refresh, the e2e contract); the takeover
// below rebinds only the DOM input path.
let _searchInputDebounce = null;
function _cancelSearchInputDebounce() {
    if (_searchInputDebounce) { clearTimeout(_searchInputDebounce); _searchInputDebounce = null; }
}
function scheduleSearchInput() {
    _cancelSearchInputDebounce();
    _searchInputDebounce = setTimeout(() => {
        _searchInputDebounce = null;
        doSearch();
    }, 200);
}
(() => {
    // Take over the inline oninput wiring (renderer.html): the inline handler
    // would keep calling doSearch per keystroke. The page always has the
    // element; minimal load-time contexts (tests) run function declarations
    // only and skip this.
    if (typeof document === 'undefined') return;
    const input = document.getElementById('search-input');
    if (!input) return;
    input.oninput = null;
    input.addEventListener('input', scheduleSearchInput);
})();
function searchNext() { _navigateSearch(1); }
function searchPrev() { _navigateSearch(-1); }
function _navigateSearch(direction) {
    // The navigation just ran the find with the fresh input value; a pending
    // typed scan would only repeat it and bump the selection a second time.
    _cancelSearchInputDebounce();
    const query = document.getElementById('search-input').value;
    const target = _getActiveSearchTarget();
    if (!target || !query) { _resetActiveSearch(); return; }
    const ownerChanged = _adoptSearchOwner(target.term);
    // Enter can beat the 200ms typing debounce, so compare the last EXECUTED
    // query here rather than trusting the debounce to have run: an edited
    // query restarts from the top like doSearch — anchoring the new term on
    // the previous query's selection would skip every match above it.
    const queryChanged = _searchLastQuery !== query;
    if (queryChanged) _clearSearchOwnedSelection(target.term);
    _searchLastQuery = query;
    // A fresh owner always STARTS a search rather than navigating: its addon
    // has no cached term, and findPrevious from the viewport bottom would
    // land on the LAST match — findNext from the top matches every other
    // fresh start (openSearch → type → Enter). An edited query restarts the
    // same way, including from Shift+Enter.
    // Same synchronous find window as doSearch: the placed match selection is
    // search-owned and must not reach the clipboard.
    _searchPlacingSelection = true;
    try {
        if (ownerChanged || queryChanged || direction > 0) target.addon.findNext(query, _searchOptions());
        else target.addon.findPrevious(query, _searchOptions());
    } finally {
        _searchPlacingSelection = false;
    }
    // Keep the search-owned-selection snapshot fresh on this path too (the
    // event handler already captures, this covers any no-event edge).
    _captureSearchSelection(target.term);
}
function onSearchKey(e) {
    // IME composition: Enter confirms a candidate, not "jump to the next
    // match"; Escape belongs to the IME window as well. Same guard as the
    // session selector (ssh.js).
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); e.shiftKey ? searchPrev() : searchNext(); }
    if (e.key === 'Escape') { closeSearch(); }
}

