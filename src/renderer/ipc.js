// ZTerm - ipcRenderer listeners and pty-output routing

// SSH attempt identity registry (ssh-attempts.js). Optional-chained so
// partial harnesses loading only this file keep working; the real renderer
// always loads the module first (renderer.html script order).
const _sshAttempts = (typeof sshAttempts !== 'undefined') ? sshAttempts : null;

// Update the pane's connected flag and sync its header DOM. TabManager.render()
// repaints the tab strip but NEVER pane headers (a header is built once per pane
// node in buildPane), so this manual sync is the only path that keeps a live
// pane header truthful: the dot class AND the reconnect button follow the
// pane's state flags together through _refreshPaneHeaderState (tabs.js).
function _updatePaneDot(pane, connected) {
    pane.connected = connected;
    if (typeof _refreshPaneHeaderState === 'function') {
        _refreshPaneHeaderState(pane);
        return;
    }
    // Inline fallback for partial harnesses loading only this file (tabs.js,
    // which owns the pane header markup, is absent): dot-class patch only.
    const state = pane._sshConnecting ? 'connecting'
        : pane._sshErrored ? 'error'
        : (connected ? 'connected' : 'disconnected');
    const el = document.querySelector(`.split-pane[data-pane="${pane.id}"] .pane-header .dot`);
    if (el) {
        el.classList.remove('connected', 'disconnected', 'connecting', 'error');
        el.classList.add(state);
    }
}

// A split tab's connected state is AGGREGATED across its panes: tab.connected
// drives the tab dot / "(已断开)" label, and writing it from the latest pane
// event let ONE dead pane mark a tab with live panes disconnected. Runs after
// the triggering pane's state landed; uses the same per-pane predicate as the
// pane dots (pane-fields.js). The inline fallback keeps partial harnesses
// loading only this file working.
function _aggregateSplitConnected(tab) {
    if (!tab.splitRoot) return;
    const alive = typeof paneConnectedState === 'function'
        ? paneConnectedState
        : (p) => !!p && p.connected === true;
    tab.connected = getAllPanes(tab).some(alive);
}

// Issue #26: unread is a backend-owner property, aggregated onto its tab.
// Mounted and replayed terminals decide only after xterm parses the write.
// Ordinary chunks compare just the cells/rows reported by the ink observer;
// buffer switches use one bounded screen comparison, while missing or
// incomplete evidence takes an O(1) conservative path instead of rescanning.
function _terminalBufferSnapshot(term) {
    const buffer = term?.buffer?.active;
    if (!buffer || typeof buffer.getLine !== 'function' || !(term.rows > 0)) return null;
    const lines = [];
    for (let row = 0; row < term.rows; row++) {
        const line = buffer.getLine((buffer.baseY || 0) + row);
        lines.push(line ? line.translateToString(false) : '');
    }
    return { type: buffer.type || 'normal', baseY: buffer.baseY || 0, text: lines.join('\n') };
}

function _terminalWriteSnapshot(buffer, baseY, report) {
    const cells = report?.cells || [];
    const rows = report?.rows || [];
    if (!cells.length && !rows.length) return { cells: [], rows: [] };
    if (!buffer || typeof buffer.getLine !== 'function') return null;
    const lines = new Map();
    const lineAt = row => {
        if (!lines.has(row)) lines.set(row, buffer.getLine((baseY || 0) + row));
        return lines.get(row);
    };
    const cellState = [];
    const seen = new Set();
    for (const [row, col] of cells) {
        const key = row + ':' + col;
        if (seen.has(key)) continue;
        seen.add(key);
        const cell = lineAt(row)?.getCell?.(col);
        cellState.push([row, col, cell ? cell.getChars() : null, cell ? cell.getWidth() : -1]);
    }
    const rowState = rows.map(row => {
        const line = lineAt(row);
        return line ? line.translateToString(false) : null;
    });
    return { cells: cellState, rows: rowState };
}

function _writeSnapshotChanged(before, after) {
    if (before && before.cells.length === 0 && before.rows.length === 0) return false;
    if (!before || !after) return true;
    for (let i = 0; i < before.cells.length; i++) {
        const a = before.cells[i], b = after.cells[i];
        if (!b || a[2] !== b[2] || a[3] !== b[3]) return true;
    }
    for (let i = 0; i < before.rows.length; i++) {
        if (before.rows[i] !== after.rows[i]) return true;
    }
    return false;
}

function _backgroundOutputSnapshot(tab, owner, data, ink, options) {
    if (!tab || tab.id === TabManager.activeId || tab._bgUnread || owner?._bgUnreadPendingVisit === true) return null;
    if (typeof data !== 'string' || !data || !owner?.term) return null;
    const term = owner.term;
    const report = ink?.writes || null;
    const beforeBuffer = term.buffer?.active;
    const hasEffects = !report || report.text || report.buffer || report.scroll
        || !!(report.cells?.length || report.rows?.length);
    let conservative = !report || (options?.conservative && hasEffects)
        || (!report.buffer && report.text && !report.complete);
    const beforeScreen = !conservative && report.buffer ? _terminalBufferSnapshot(term) : null;
    const beforeWrites = !conservative && !report.buffer
        ? _terminalWriteSnapshot(beforeBuffer, beforeBuffer?.baseY || 0, report) : null;
    if (!conservative && ((report.buffer && !beforeScreen)
        || (!report.buffer && (report.scroll || report.cells?.length || report.rows?.length)
            && (!beforeBuffer || !beforeWrites)))) conservative = true;
    return { owner, term, backendId: owner.tabId, report, conservative,
        beforeBuffer, beforeBaseY: beforeBuffer?.baseY || 0, beforeScreen, beforeWrites };
}

function _backgroundOutputParsed(unread) {
    const resolved = typeof _resolveTermOwner === 'function'
        ? _resolveTermOwner(unread.term)
        : (unread.owner.term === unread.term ? { tab: unread.owner, owner: unread.owner } : null);
    if (!resolved || resolved.owner.tabId !== unread.backendId) return;
    if (resolved.tab.id === TabManager.activeId || resolved.tab._bgUnread || resolved.owner._bgUnreadPendingVisit === true) return;
    if (typeof TabManager.markBackgroundOutput !== 'function') return;
    if (unread.conservative) {
        TabManager.markBackgroundOutput(resolved.tab, resolved.owner);
        return;
    }
    const report = unread.report;
    const afterBuffer = unread.term.buffer?.active;
    if (report.buffer) {
        const after = _terminalBufferSnapshot(unread.term);
        const before = unread.beforeScreen;
        if (after && before && (after.text !== before.text
            || (after.type === before.type && after.baseY !== before.baseY))) {
            TabManager.markBackgroundOutput(resolved.tab, resolved.owner);
        }
        return;
    }
    if (report.scroll && afterBuffer && unread.beforeBuffer) {
        const beforeType = unread.beforeBuffer.type || 'normal';
        const afterType = afterBuffer.type || 'normal';
        const fullScroll = report.scroll === 'full' || report.scroll === true;
        const scrollback = unread.term.options?.scrollback;
        // Only a full-screen scroll can trim the normal buffer. Partial-region
        // scrolling is real output too, but never satisfies this capacity path.
        const trimmedNormal = fullScroll && afterType === 'normal' && Number.isFinite(scrollback)
            && afterBuffer.length === unread.term.rows + scrollback;
        if (afterType === beforeType && (report.scroll === 'partial' || (fullScroll
            && ((afterBuffer.baseY || 0) !== unread.beforeBaseY
                || afterType === 'alternate' || trimmedNormal)))) {
            TabManager.markBackgroundOutput(resolved.tab, resolved.owner);
            return;
        }
    }
    const afterWrites = _terminalWriteSnapshot(afterBuffer, afterBuffer?.baseY || 0, report);
    if (_writeSnapshotChanged(unread.beforeWrites, afterWrites)) {
        TabManager.markBackgroundOutput(resolved.tab, resolved.owner);
    }
}

// ConPTY rewrites the app's trailing `ESC[?25h` into `ESC[?25l` and paints its
// own reverse-video caret cell, which permanently hides the real cursor and
// kills smooth-cursor animations inside TUI apps (herdr etc.). The filter is
// per-tab/per-pane because it carries cross-chunk state (sync blocks, UTF-8).
// The same stream position also answers the ConPTY bring-up handshake: the
// filter swallows OpenConsole's opening DA1 probe and onDa1Query replies with
// a VT220-class response, or the shell's first output stalls ~3s.
function _conPtyCaretFix(owner, data, ownerType) {
    const factory = typeof createConPtyCaretFilter === 'function'
        ? createConPtyCaretFilter
        : window.createConPtyCaretFilter;
    if (!factory) return data;
    // Transport policy: the repair addresses ConPTY byte-stream
    // mutations and applies to LOCAL PTY sessions only. SSH streams reach
    // xterm exactly as the application emitted them — the old blanket fix
    // mode ran on them too, deleting painted caret cells (content loss) and
    // forcing a second cursor beside the app's own caret during deletion and
    // navigation (the reported double caret).
    const allowed = typeof caretRepairAllowed === 'function'
        ? caretRepairAllowed
        : (typeof window !== 'undefined' ? window.__conPtyCaretInternals?.caretRepairAllowed : null);
    if (allowed ? !allowed(ownerType) : ownerType === 'ssh') return data;
    if (!owner._caretFilter) owner._caretFilter = factory({ mode: 'fix', onDa1Query: () => {
        // OpenConsole blocks the shell's first output on a VT220-class DA1
        // reply; xterm's own answer (ESC[?1;2c) is ignored by it, so the
        // filter swallowed the query and we answer here instead.
        const response = globalThis.__conPtyCaretInternals?.CONPTY_DA1_RESPONSE;
        if (response && owner.tabId) ipcRenderer.send('pty-input', { tabId: owner.tabId, data: response });
    }, onWin32InputMode: () => {
        // conhost invited win32-input-mode on this (local) session: key
        // events may now be serialized as full INPUT_RECORDs (win32-input.js).
        // SSH never enters this filter, so the flag can only stick locally.
        owner._win32InputMode = true;
        // Gate keyed by the backend session id: split/drag migration moves
        // this terminal to a different tab/pane wrapper, and the id is the
        // only handle that survives the move.
        globalThis.__win32Input?.markGated?.(owner.tabId);
    } });
    const out = owner._caretFilter.push(data);
    return typeof out === 'string' ? out : data;
}

// Feed the RAW stream (pre-filter, pre-highlight) into the per-owner ink
// observer. The parse callback returns the ordinal to the caret adapter and
// uses the bounded write report for unread comparison after xterm parses it.
function _inkFeed(owner, tab, pane, data) {
    if (typeof data !== 'string' || !data) return null;
    const liveTerm = (pane || tab)?.term;
    if (!liveTerm) return null;
    const adapter = (pane || tab)?._smoothCursor?._adapter;
    const port = adapter?.softwareCaretPort;
    const trackUnread = tab && tab.id !== TabManager.activeId && !tab._bgUnread && owner._bgUnreadPendingVisit !== true;
    if (!port && !trackUnread) {
        // Drop any retained observer once neither a live WebGL caret adapter
        // nor unread tracking needs stream scanning (issue #85); the rebuild
        // path below re-seeds from the live buffer whenever either resumes.
        if (owner._inkObserver) {
            owner._inkObserver = null;
            owner._inkObserverAdapter = null;
            owner._inkObserverTerm = null;
            owner._inkWrites = null;
        }
        return null;
    }
    // Adapter identity changes on WebGL context loss / renderer rebuild —
    // the observer's port closure would feed a disposed adapter. Recreate
    // with the live port whenever the adapter changed. An adapter-less DOM
    // terminal keeps one observer for bounded unread write reports.
    if (owner._inkObserver && (owner._inkObserverAdapter !== adapter || owner._inkObserverTerm !== liveTerm)) {
        owner._inkObserver = null;
    }
    owner._inkObserverAdapter = adapter;
    owner._inkObserverTerm = liveTerm;
    owner._inkWrites = null;
    if (!owner._inkObserver) {
        const factory = typeof createInkCaretObserver === 'function'
            ? createInkCaretObserver
            : window.createInkCaretObserver;
        if (!factory) return null;
        // Wrapper migration (split/extract/collapse/drag) moved this adapter
        // and terminal onto a new owner: the fresh observer created below
        // restarts chunkSeq at 1 while the adapter still counts the dead
        // observer's numbering. Rebase the adapter's watermark counters
        // BEFORE the first push (port.candidate fires synchronously inside
        // it) or the Math.max-pinned counters suspend the cursor chain until
        // a reconnect. No-op for genuinely fresh adapters/sessions.
        port?.rebindObserver?.();
        const buffer = liveTerm?.buffer?.active;
        const coreBuffer = liveTerm?._core?._bufferService?.buffer;
        const normal = liveTerm?._core?._bufferService?.buffers?.normal;
        const originMode = liveTerm?._core?.coreService?.decPrivateModes?.origin === true;
        owner._inkObserver = factory({
            rows: liveTerm?.rows,
            cols: liveTerm?.cols,
            row: (buffer?.cursorY || 0) + 1,
            col: (buffer?.cursorX || 0) + 1,
            pendingWrap: !!liveTerm && buffer?.cursorX === liveTerm.cols,
            // A rebuilt observer starts from the real terminal state. Under
            // DECOM its coordinates are intentionally unknown (fail closed).
            scrollTop: coreBuffer?.scrollTop,
            scrollBottom: coreBuffer?.scrollBottom,
            normalScrollTop: normal?.scrollTop,
            normalScrollBottom: normal?.scrollBottom,
            originMode,
            bufferType: buffer?.type,
            positionKnown: !originMode,
            onCandidate: c => port?.candidate(c),
            onUnit: u => port?.unit(u),
            onChunkWrites: w => { owner._inkWrites = w; port?.chunkWrites?.(w); },
            onInvalidate: reason => port?.invalidate('observer:' + reason),
        });
    }
    // Scroll/wrap modeling needs the live geometry (cheap no-op normally).
    if (liveTerm) owner._inkObserver.setSize?.(liveTerm.rows, liveTerm.cols);
    const seq = owner._inkObserver.push(data).chunkSeq;
    port?.enqueued?.(seq);
    return { seq, port, adapter, observer: owner._inkObserver, term: liveTerm, writes: owner._inkWrites,
        generation: port?.generation?.(), epoch: owner._inkSessionEpoch || 0 };
}

function _inkParsedCheckpoint(ink) {
    const term = ink.term;
    if (!term || !ink.port.isParsed?.(ink.seq)) return;
    const active = term.buffer?.active;
    const core = term._core;
    const buffer = core?.buffer;
    const modes = core?.coreService?.decPrivateModes;
    const attr = core?._inputHandler?._curAttrData;
    const safe = !!active && !!buffer && !!modes && !!attr
        && active.viewportY === active.baseY
        && modes.origin === false && modes.wraparound === true && modes.reverseWraparound === false
        && core.coreService.modes?.insertMode === false
        && buffer.scrollTop === 0 && buffer.scrollBottom === term.rows - 1
        && attr.fg === 0 && attr.bg === 0 && attr.extended?.ext === 0 && attr.extended?.urlId === 0;
    ink.observer.checkpoint?.({ seq: ink.seq, safe, x: active?.cursorX, y: active?.cursorY,
        rows: term.rows, cols: term.cols });
}

function _outputParsed(owner, ink, diagnostic, tab, data, options) {
    const unread = _backgroundOutputSnapshot(tab, owner, data, ink, options);
    const hasInk = !!ink?.port;
    if (!hasInk && !diagnostic && !unread) return undefined;
    return () => {
        if (hasInk && (owner._inkSessionEpoch || 0) === ink.epoch && owner._smoothCursor?._adapter === ink.adapter
            && owner._inkObserver === ink.observer && owner.term === ink.term) {
            ink.port.parsed(ink.seq);
            if (ink.port.generation?.() === ink.generation) _inkParsedCheckpoint(ink);
        }
        if (diagnostic) globalThis.ZTermDiagnostics?.parsed(diagnostic);
        if (unread) _backgroundOutputParsed(unread);
    };
}

// Route live writes through terminal.js's replay-aware queue when loaded so
// multi-segment restore replays never interleave with live output or banners.
function _writeTerm(term, data, cb) {
    if (!term) return;
    if (typeof _writeOrQueueTerm === 'function') _writeOrQueueTerm(term, data, cb);
    else term.write(data, cb);
}

function _writeBufferedOutput(tab, owner, data, options) {
    if (!owner?.term || typeof data !== 'string' || !data) return;
    const ink = _inkFeed(owner, tab, owner === tab ? null : owner, data);
    _writeTerm(owner.term, data, _outputParsed(owner, ink, null, tab, data, options));
}

function _findPaneInNode(node, tabId) {
    if (!node || typeof node !== 'object') return null;
    if (node.orientation) {
        const children = node.children;
        if (!Array.isArray(children)) return null;
        for (let i = 0; i < children.length; i++) {
            const found = _findPaneInNode(children[i], tabId);
            if (found) return found;
        }
        return null;
    }
    return node.tabId === tabId ? node : null;
}

function _findPaneByBackendId(tab, tabId) {
    if (!tab || !tab.splitRoot || !tabId) return null;
    const root = tab.splitRoot;
    // Fast zero-allocation walk over real split trees (container or leaf node).
    if (typeof root === 'object' && (root.orientation || 'tabId' in root || 'id' in root)) {
        return _findPaneInNode(root, tabId);
    }
    // Compatibility fallback for unit-test stubs that set a sentinel splitRoot
    // (e.g. `true` or `{}`) and override `getAllPanes(tab)`.
    return typeof getAllPanes === 'function' ? (getAllPanes(tab).find(p => p.tabId === tabId) || null) : null;
}

// Drop the caret filter at session boundaries. If a TUI left the filter in
// the middle of a synchronized-output block (inSync=true, e.g. the SSH
// connection died mid-frame), the filter would swallow every byte of the
// next session's output into its block buffer — the terminal would look
// frozen until some other TUI happened to open and close a sync block.
function _resetCaretFilterById(tabId) {
    for (const tab of TabManager.tabs) {
        if (tab.splitRoot) {
            const pane = _findPaneByBackendId(tab, tabId);
            if (pane) { _resetCaretState(pane); return; }
        }
        if (tab.tabId === tabId) { _resetCaretState(tab); return; }
    }
}
function _resetCaretState(owner) {
    owner._inkSessionEpoch = (owner._inkSessionEpoch || 0) + 1;
    if (globalThis.ZTermDiagnostics?.enabled) globalThis.ZTermDiagnostics.reset(owner);
    delete owner._caretFilter;
    // Session reset: the ink observer's candidates and terminal/adapter refs
    // belong to the dead session's coordinate space — drop them and invalidate
    // the descriptor so disposed terminals are never retained on the wrapper.
    owner._inkObserver = null;
    owner._inkObserverAdapter = null;
    owner._inkObserverTerm = null;
    owner._inkWrites = null;
    owner._smoothCursor?._adapter?.softwareCaretPort?.invalidate('session-reset');
}

ipcRenderer.on('pty-output', (event, { tabId, data, nativeTrace }) => {
    const diagnostics = globalThis.ZTermDiagnostics?.enabled ? globalThis.ZTermDiagnostics : null;
    const diagnostic = diagnostics?.receive(tabId, data, nativeTrace);
    // Diagnostic-only RAW capture: grabs the stream BEFORE any caret
    // filtering so samples are pristine pre-filter evidence, not the
    // post-fix cache. Armed by setting globalThis.__ztRawCapture = [];
    // one property check per chunk when disarmed. Bounded by the armer.
    if (globalThis.__ztRawCapture) globalThis.__ztRawCapture.push(data);
    // Diagnostic-only stream volume counter: armed by setting globalThis.__ztStreamBytes
    // to an object (a plain global lookup otherwise — no cost when off).
    if (globalThis.__ztStreamBytes) globalThis.__ztStreamBytes[tabId] = (globalThis.__ztStreamBytes[tabId] || 0) + (data ? data.length : 0);
    for (const tab of TabManager.tabs) {
        if (tab.splitRoot) {
            const pane = _findPaneByBackendId(tab, tabId);
            if (pane) {
                diagnostics?.routed(diagnostic, pane, data);
                if (!tab._contentBuffer) tab._contentBuffer = '';
                if (pane.term && ptyBuffers[tabId]) {
                    const pending = ptyBuffers[tabId];
                    delete ptyBuffers[tabId];
                    _writeBufferedOutput(tab, pane, pending,
                        pane.term._ztermReplayPending ? { conservative: true } : undefined);
                }
                // Observe the RAW bytes first, then the transport filter,
                // then write with a parse-watermark callback.
                const inkSeq = _inkFeed(pane, tab, pane, data);
                // ConPTY caret fix must run before buffering so the filter sees
                // the full stream in order; ptyBuffers then holds repaired bytes.
                if (typeof data === 'string' && data) data = _conPtyCaretFix(pane, data, pane.type || tab.type);
                diagnostics?.filtered(diagnostic, data);
                // Split content is not captured, but its screen state follows
                // the session so a later collapse can resume capture safely.
                if (data.includes('\x1b[?1049h')) pane._altScreen = true;
                if (data.includes('\x1b[?1049l')) pane._altScreen = false;
                // Advance stream state even before the terminal mounts; raw
                // pending bytes are replayed in order when it becomes ready.
                const highlighted = applyHighlight(data, tabId);
                if (pane.term) {
                    _writeTerm(pane.term, highlighted,
                        _outputParsed(pane, inkSeq, diagnostic, tab, data,
                            pane.term._ztermReplayPending ? { conservative: true } : undefined));
                } else {
                    let pending = (ptyBuffers[tabId] || '') + data;
                    if (pending.length > 1048576) {
                        pending = pending.slice(-524288);
                        resetHighlightStateFromBuffer(pending, tabId);
                    }
                    ptyBuffers[tabId] = pending;
                }
                return;
            }
        }
        if (tab.tabId === tabId) {
            diagnostics?.routed(diagnostic, tab, data);
            if (!tab._contentBuffer) tab._contentBuffer = '';
            if (tab.term && ptyBuffers[tabId]) {
                const pending = ptyBuffers[tabId];
                delete ptyBuffers[tabId];
                _writeBufferedOutput(tab, tab, pending,
                    tab.term._ztermReplayPending ? { conservative: true } : undefined);
            }
            const inkSeq = _inkFeed(tab, tab, null, data);
            if (typeof data === 'string' && data) data = _conPtyCaretFix(tab, data, tab.type);
            diagnostics?.filtered(diagnostic, data);
            // Track alternate screen (nvim, less, etc.) — don't save TUI content.
            // Gate is chunk-granular and order matters: a chunk containing the
            // alt-screen ENTER is not captured (flag set before the gate), while
            // a chunk containing the EXIT is captured including the exit itself
            // — replay's alt-balance scan strips that stray token (its enter
            // was never captured), so it cannot teleport the replay cursor.
            if (data.includes('\x1b[?1049h')) tab._altScreen = true;
            if (data.includes('\x1b[?1049l')) tab._altScreen = false;
            if (!tab._altScreen && typeof _settingsConfig !== 'undefined' && _settingsConfig?.restoreLocalContent === true) {
                const liveTerm = tab.term && !tab.term._ztermReplayPending && !tab.term._ztermNeedsPostReplayFit
                    ? tab.term
                    : null;
                if (typeof appendTabCapture === 'function') {
                    appendTabCapture(tab, data, liveTerm ? liveTerm.cols : null, liveTerm ? liveTerm.rows : null);
                } else if (typeof appendContentWithCols === 'function') {
                    const next = appendContentWithCols(
                        {
                            buffer: tab._contentBuffer,
                            segments: tab._contentColSegments,
                            cols: tab._contentCols,
                            rows: tab._contentRows,
                        },
                        data,
                        liveTerm ? liveTerm.cols : null,
                        liveTerm ? liveTerm.rows : null,
                    );
                    tab._contentBuffer = next.buffer;
                    if (next.segments.length > 0) tab._contentColSegments = next.segments;
                    else delete tab._contentColSegments;
                    if (next.cols !== null) tab._contentCols = next.cols;
                    else delete tab._contentCols;
                    if (next.rows !== null) tab._contentRows = next.rows;
                    else delete tab._contentRows;
                } else {
                    tab._contentBuffer = appendContentTail(tab._contentBuffer, data);
                    if (liveTerm && liveTerm.cols >= 2 && liveTerm.rows >= 1) {
                        tab._contentCols = liveTerm.cols;
                        tab._contentRows = liveTerm.rows;
                    }
                }
            }
            const highlighted = applyHighlight(data, tabId);
            if (tab.term) {
                _writeTerm(tab.term, highlighted,
                    _outputParsed(tab, inkSeq, diagnostic, tab, data,
                        tab.term._ztermReplayPending ? { conservative: true } : undefined));
            } else {
                let pending = (ptyBuffers[tabId] || '') + data;
                if (pending.length > 1048576) {
                    pending = pending.slice(-524288);
                    resetHighlightStateFromBuffer(pending, tabId);
                }
                ptyBuffers[tabId] = pending;
            }
            return;
        }
    }
});

// ── IPC: PTY created (local) ──
ipcRenderer.on('pty-created', (event, { tabId, requestId, spawnError, executionOwner }) => {
    if (typeof ZTermExecutionTrust !== 'undefined' && !ZTermExecutionTrust.acceptLocalResult(requestId, executionOwner)) {
        if (tabId) ipcRenderer.send('pty-destroy', { tabId });
        return;
    }
    if (requestId) {
        for (const tab of TabManager.tabs) {
            // A tab inside its close window cancelled its pending requests at
            // initiation and must not claim a new backend during the fade —
            // skip it so the result falls through to the orphan destroy.
            if (TabManager._closingTabs?.has(tab.id)) continue;
            if (tab.splitRoot) {
                // Claim only through a still-live request marker: close
                // initiation clears pane.requestId, and a bare pane-id lookup
                // (requestId === pane.id at spawn time) would match the dying
                // pane anyway and resurrect a terminal nobody disposes.
                const pane = getAllPanes(tab).find(p => p.requestId === requestId);
                if (pane) {
                    if (globalThis.ZTermDiagnostics?.enabled) globalThis.ZTermDiagnostics.reset(pane);
                    pane.tabId = tabId;
                    // Owner-scoped reset: at this point the pane still carried
                    // the PREVIOUS session's tabId, so a lookup by the new
                    // tabId never matched (respawn would inherit the old
                    // filter with da1Seen=1 and never answer the handshake).
                    _resetCaretState(pane);
                    // Fresh local generation: a successful claim is live for
                    // input again; a failed spawn is correctly represented as
                    // a failed session (paste stays cancelled). Sessions that
                    // start in the background stay green through their initial
                    // shell banner/prompt until the user visits the tab once.
                    pane._sessionFailed = !!spawnError;
                    pane._bgUnread = false;
                    pane._bgUnreadPendingVisit = tab.id !== TabManager.activeId;
                    wireTerminalToPane(tab, pane);
                    // Inline guard: pty-created is regex-extracted standalone in execution-trust.test.mjs.
                    if (spawnError && pane.term) {
                        const errLine = '\r\n\x1b[31m[ZTerm] 启动失败: ' + spawnError + '\x1b[0m\r\n';
                        if (typeof _writeOrQueueTerm === 'function') _writeOrQueueTerm(pane.term, errLine);
                        else pane.term.write(errLine);
                    }
                    // Sync fit + report the size immediately: the local pty starts at 80x24, so this shortens the window before it reaches the real size
                    _syncFitAndReportSize(tab, pane);
                    // A backend landing on (or failing) a pane changes the
                    // pane set's liveness: re-aggregate the tab dot and
                    // repaint the strip, or a restored/cloned local split tab
                    // keeps its initial gray dot while every pane header
                    // already reads green (P3-13).
                    _aggregateSplitConnected(tab);
                    TabManager._reaggregateBackgroundUnread?.(tab);
                    TabManager.render();
                    return;
                }
            } else if (tab.id === requestId || tab._ptyRequestId === requestId) {
                if (globalThis.ZTermDiagnostics?.enabled) globalThis.ZTermDiagnostics.reset(tab);
                delete tab._ptyRequestId;
                _resetCaretState(tab); // see the split branch above
                // Same generation rule as the pane claim: success is live,
                // a failed spawn stays failed; background bring-up waits for
                // the first user visit before arming unread notifications.
                tab._sessionFailed = !!spawnError;
                tab._bgUnread = false;
                tab._bgUnreadPendingVisit = tab.id !== TabManager.activeId;
                if (!tab.term) {
                    wireTerminal(tab, tabId);
                    if (spawnError && tab.term) {
                        const errLine = '\r\n\x1b[31m[ZTerm] 启动失败: ' + spawnError + '\x1b[0m\r\n';
                        if (typeof _writeOrQueueTerm === 'function') _writeOrQueueTerm(tab.term, errLine);
                        else tab.term.write(errLine);
                    }
                    _syncFitAndReportSize(tab, null);
                    return;
                }
            }
        }
    }
    // Unclaimed orphan pty — destroy it to avoid leaking the process
    ipcRenderer.send('pty-destroy', { tabId });
});

// ── IPC: unclaimed SSH creation results ──
// A creation result whose consumer is gone (tab closed while the handshake
// was running, or a stale generation after a reconnect) owns a backend nobody
// will ever input into or close — the main process registers the session and
// its reader/keepalive tasks keep running until app exit. Dispose it here,
// the same commitment the orphan branch of pty-created makes for local
// creates: the backend id disconnects a registered session (and cancels a
// still-in-flight attempt of exactly that generation), the attempt token
// cancels a pre-claim attempt. Idempotent by construction.
function _disposeUnclaimedSsh(tabId, attemptId) {
    const payload = {};
    if (tabId) payload.tabId = tabId;
    if (attemptId) payload.attemptId = attemptId;
    if (payload.tabId || payload.attemptId) ipcRenderer.send('ssh-disconnect', payload);
}

// ── IPC: SSH connecting ──
// The SSH handshake starts here (onReady only arrives after auth completes, a window of seconds):
// build the term and fit now, then immediately send the real cols/rows to the main process,
// which caches them as pendingSizes and uses them when opening the PTY on onReady — the PTY starts at the real size, no 80x24 flicker
function _syncFitAndReportSize(tab, pane) {
    const term = pane ? pane.term : tab.term;
    const fitAddon = pane ? pane.fitAddon : tab.fitAddon;
    const parentEl = pane
        ? document.getElementById('pane-body_' + pane.id)
        : (term && term.element ? term.element.parentElement : null);
    if (!term || !fitAddon || !parentEl) return;
    // Wait one frame for the DOM to settle, then fit + send the size straight to the main process (the PTY is not open yet; the main process caches it as pendingSizes)
    requestAnimationFrame(() => {
        if (typeof _isTermDisposed === 'function'
            ? _isTermDisposed(term)
            : (term._isDisposed || term._core?._isDisposed || term.disposed || term._ztermDisposed)) return;
        if (term._ztermReplayPending) {
            // Keep the replay column width intact until xterm finishes parsing
            // restored scrollback; still report the live viewport size when
            // measurable so SSH pendingSizes opens at the real grid.
            if (parentEl.clientWidth > 0 && parentEl.clientHeight > 0
                && typeof fitAddon.proposeDimensions === 'function') {
                try {
                    const proposed = fitAddon.proposeDimensions();
                    const backendTabId = pane ? pane.tabId : tab.tabId;
                    if (backendTabId && proposed && proposed.cols > 0 && proposed.rows > 0) {
                        ipcRenderer.send('pty-resize', { tabId: backendTabId, cols: proposed.cols, rows: proposed.rows });
                    }
                } catch (e) {}
            }
            return;
        }
        const hadPostReplayFit = term._ztermNeedsPostReplayFit === true;
        _fitWithScroll(term, fitAddon, parentEl);
        // Never send unfitted replay dims when hidden or still unmeasured.
        if (term._ztermNeedsPostReplayFit) return;
        const backendTabId = pane ? pane.tabId : tab.tabId;
        if (!hadPostReplayFit && backendTabId && term.cols && term.rows) {
            ipcRenderer.send('pty-resize', { tabId: backendTabId, cols: term.cols, rows: term.rows });
        }
    });
}

// ── Session-owner resolution for backend lifecycle events ──
// The backend id is a session's CURRENT identity (authoritative pass 1: a
// delayed event reaches the session's CURRENT owner even after its terminal
// migrated to another tab/pane). Pass 2 resolves the ATTEMPT TOKEN to the
// wrapper currently awaiting it — identity, never a display address, so a
// stale event for a replaced/cancelled attempt finds no owner (its token is
// detached) and a migrated wrapper is still found after extract/collapse.
function _findSessionOwner(tabId, attemptId) {
    for (const tab of TabManager.tabs) {
        if (tab.splitRoot) {
            const pane = _findPaneByBackendId(tab, tabId);
            if (pane) return { tab, pane };
        } else if (tabId && tab.tabId === tabId) {
            return { tab, pane: null };
        }
    }
    if (!_sshAttempts || !attemptId || !_sshAttempts.ownerWants(attemptId)) return null;
    const w = _sshAttempts.ownerOf(attemptId);
    if (!w) return null;
    for (const tab of TabManager.tabs) {
        // A tab inside its close window cancelled its attempts at initiation;
        // it must not claim a new session during the fade.
        if (TabManager._closingTabs?.has(tab.id)) continue;
        if (tab.splitRoot) {
            const pane = getAllPanes(tab).find(p => p === w);
            if (pane) return { tab, pane };
        } else if (tab === w) {
            return { tab, pane: null };
        }
    }
    return null;
}

// ── Shared, idempotent attempt-lifecycle transitions ──
// The lifecycle events and the own invocation result travel independent
// channels and may arrive in ANY order. Both sides funnel into these three
// appliers; the attempt registry's beginClaim/finishUi guards make each UI
// application happen exactly once, so neither order duplicates terminals,
// banners or notifications, and a late duplicate regresses nothing.
// Each applier returns true when an owner consumed the transition; false
// means unclaimed (the caller disposes the result's own backend).

function _applySshConnecting(attemptId, tabId) {
    const hit = _findSessionOwner(tabId, attemptId);
    if (!hit) return false;
    const { tab, pane } = hit;
    // First connecting-application wins; a late/second one (duplicate event,
    // or an event after an rpc-first claim) must not regress the owner.
    // Legacy events without an attempt token skip the registry guard (the
    // real producer always sends attemptId; pass 1 routed by backend id).
    if (_sshAttempts && attemptId && !_sshAttempts.beginClaim(attemptId, tabId)) return true;
    const pendingVisit = tab.id !== TabManager.activeId;
    if (pane) {
        if (globalThis.ZTermDiagnostics?.enabled) globalThis.ZTermDiagnostics.reset(pane);
        pane.tabId = tabId;
        // A fresh connect attempt is a NEW session generation: any
        // failure or stale unread marker from a previous generation no longer
        // applies, and background connections wait for the user's first visit.
        pane._sessionFailed = false;
        pane._sshConnecting = true;
        pane._sshErrored = false;
        pane._bgUnread = false;
        pane._bgUnreadPendingVisit = pendingVisit;
        TabManager._reaggregateBackgroundUnread?.(tab);
        // In preserve mode (clearOnConnect=false) the terminal already exists: do not rebuild it, or the preserved content would be replaced with an empty terminal
        if (!pane.term) wireTerminalToPane(tab, pane);
        if (pane.term) {
            _writeTerm(pane.term, '\x1b[33mConnecting to ' + (pane._sshHost || tab.host || pane.name || tab.name) + '...\x1b[0m\r\n');
            _syncFitAndReportSize(tab, pane);
        }
        // Pane headers do not repaint on render() (see _updatePaneDot): sync
        // the dot to the connecting state and drop any stale reconnect button.
        if (typeof _refreshPaneHeaderState === 'function') _refreshPaneHeaderState(pane);
        TabManager.render();
        return true;
    }
    if (globalThis.ZTermDiagnostics?.enabled) globalThis.ZTermDiagnostics.reset(tab);
    tab.tabId = tabId;
    tab._sessionFailed = false; // new generation — see the pane branch
    tab._sshConnecting = true;
    tab._sshErrored = false;
    tab._bgUnread = false;
    tab._bgUnreadPendingVisit = pendingVisit;
    if (!tab.term) wireTerminal(tab, tabId);
    if (tab.term) _writeTerm(tab.term, '\x1b[33mConnecting to ' + (tab.host || tab.name) + '...\x1b[0m\r\n');
    _syncFitAndReportSize(tab, null);
    TabManager.render();
    return true;
}

function _applySshConnected(attemptId, tabId, opts) {
    if (!tabId) return false;
    const hit = _findSessionOwner(tabId, attemptId);
    if (!hit) return false;
    const { tab, pane } = hit;
    const firstApplication = !_sshAttempts || !attemptId || _sshAttempts.finishUi(attemptId, 'ok');
    if (firstApplication) {
        // First terminal application (either channel): full connected UI.
        // Background connections (startup restore, background reconnect, or
        // switching away during handshake) stay idle green through their
        // initial MOTD/prompt until the user visits the tab once.
        _resetCaretFilterById(tabId);
        const pendingVisit = tab.id !== TabManager.activeId;
        if (pane) {
            if (!pane.tabId) pane.tabId = tabId;
            // The budget belongs to the pane that failed; a sibling's success
            // must not re-arm another pane's handshake retries.
            pane._sshRetried = 0;
            pane._bgUnread = false;
            pane._bgUnreadPendingVisit = pendingVisit;
            if (!pane.term) wireTerminalToPane(tab, pane);
            if (pane.term) _writeTerm(pane.term, '\r\n\x1b[32m[SSH Connected]\x1b[0m\r\n');
            tab.connected = true;
            pane._sessionFailed = false; // live again — pending input is valid
            pane._sshConnecting = false;
            pane._sshErrored = false;
            _updatePaneDot(pane, true);
            // Aggregated AFTER the pane state lands: this pane is live, so the
            // tab reads connected (uniform with the disconnect paths).
            _aggregateSplitConnected(tab);
            TabManager._reaggregateBackgroundUnread?.(tab);
        } else {
            if (!tab.tabId) tab.tabId = tabId;
            tab._sshRetried = 0; // the tab itself owns this (non-split) session
            tab.connected = true;
            tab._sessionFailed = false; // live again — see the split branch
            tab._sshConnecting = false;
            tab._sshErrored = false;
            tab._bgUnread = false;
            tab._bgUnreadPendingVisit = pendingVisit;
            if (!tab.term) wireTerminal(tab, tabId);
            if (tab.term) _writeTerm(tab.term, '\r\n\x1b[32m[SSH Connected]\x1b[0m\r\n');
        }
        // Prime SFTP reconnect restoration before updateTarget() or startup
        // OSC 7 cwd events run for the new backend session id.
        if (typeof SFTP !== 'undefined' && SFTP.onSessionConnected) {
            SFTP.onSessionConnected(tab, pane, tabId, opts);
        }
        const wasReconnect = !!tab._sshReconnectNotice;
        tab._sshReconnectNotice = false;
        TabManager.render();
        TabManager.updateStatus();
        showToast((wasReconnect ? 'SSH 已重新连接: ' : 'SSH 已连接: ') + _sshDisplayName(tab, pane));
        // Fallback size settle: the connecting phase already fit and opened the PTY at the right size via pendingSizes,
        // but if the container had zero size during connecting (tab hidden, etc.), settle once more here; after connected the size is registered and usable
        _scheduleSettleResize(tab);
        _upgradeStoredSshAuth(tab, pane);
        // Sync SFTP dock/button eligibility once on first settlement so a late
        // duplicate RPC/event settlement stays a true no-op.
        if (typeof SFTP !== 'undefined' && SFTP.updateTarget) SFTP.updateTarget();
        return true;
    }
    // Already applied by the other channel: a TRUE no-op. A duplicate success
    // (late rpc result or duplicate event) must not regress newer lifecycle
    // state — a real disconnection after the first success stays terminal
    // (connected=false, _sessionFailed=true, terminal text and caret filter
    // untouched), and no second banner/toast fires.
    return true;
}

// A stored password from an older format still authenticates and is upgraded
// in place to DPAPI at rest; a key profile may also carry leftover ciphertext
// it never uses. After a successful connect, ask the backend to rewrite that
// one profile in place (only while it still holds the value this connect used)
// and patch memory so a later profile save cannot restore stale ciphertext.
// Failures stay silent: the next connect retries.
function _sshProfileUsesKeyAuth(profile) {
    if (!profile) return false;
    // A non-empty key path is what makes the backend pick publickey auth;
    // authType alone is not enough because legacy data may say "key" without a
    // path and still authenticate with its password.
    return !!profile.privateKeyPath;
}

function _upgradeStoredSshAuth(tab, pane) {
    if (!tab) return;
    const profileId = (pane && pane._sshProfileId) || tab.sshProfileId;
    if (!profileId) return;
    const runUpgrade = async () => {
        const list = TabManager.sshProfiles || [];
        const idx = list.findIndex(p => p.id === profileId);
        if (idx < 0) return;
        const profile = list[idx];
        const expected = profile.encryptedPassword || '';
        if (!expected) return;
        const wasKey = _sshProfileUsesKeyAuth(profile);
        if (!wasKey && expected.startsWith('dpapi:')) return;
        // Snapshot the auth the connect actually used: the edit dialog may
        // switch this profile to password auth (or another key) while the
        // reply is in flight, and a late rewrite must not undo that edit.
        const authType = profile.authType || '';
        const keyPath = profile.privateKeyPath || '';
        const res = await ipcRenderer.invoke('upgrade-ssh-profile-auth', { profileId, expectedPassword: expected });
        if (!res || !res.changed || typeof res.encryptedPassword !== 'string') return;
        const latest = TabManager.sshProfiles || [];
        const curIdx = latest.findIndex(p => p.id === profileId);
        if (curIdx < 0) return;
        const current = latest[curIdx];
        if ((current.encryptedPassword || '') !== expected) return;
        if ((current.authType || '') !== authType) return;
        if ((current.privateKeyPath || '') !== keyPath) return;
        // Only a key profile may lose its password; a password profile keeps
        // the ciphertext it authenticated with.
        if (res.encryptedPassword === '' && !wasKey) return;
        const nextProfile = { ...current, encryptedPassword: res.encryptedPassword };
        if (wasKey && res.authType === 'key') nextProfile.authType = 'key';
        const nextList = [...latest];
        nextList[curIdx] = nextProfile;
        TabManager.sshProfiles = nextList;
    };
    const scheduled = typeof _serializeSSHProfileOp === 'function'
        ? _serializeSSHProfileOp(runUpgrade)
        : runUpgrade();
    Promise.resolve(scheduled).catch(() => {});
}

// Failure application shared by the ssh-error event and the own invocation
// rejection (Rust validates host/port/username/attemptId BEFORE any emit, so
// the rejection can be the ONLY failure signal). Applies at most once.
function _applySshFailed(attemptId, tabId, error) {
    const hit = _findSessionOwner(tabId, attemptId);
    if (!hit) return false;
    const { tab, pane } = hit;
    if (_sshAttempts && attemptId && !_sshAttempts.finishUi(attemptId, 'failed')) return true; // other channel applied (legacy events without a token always apply)
    const msg = error || 'SSH connect failed';
    if (pane) {
        if (pane.term) {
            _writeTerm(pane.term, '\r\n\x1b[31m[SSH Error] ' + msg + '\x1b[0m\r\n');
        } else {
            wireTerminalToPane(tab, pane);
            if (pane.term) _writeTerm(pane.term, '\r\n\x1b[31m[SSH Error] ' + msg + '\x1b[0m\r\n');
        }
        tab.connected = false;
        // The terminal (and the backend id) is preserved, but the session is
        // known failed — pending input for THIS pane must be cancelled even
        // though the old id remains (sync input would relay it to siblings).
        pane._sessionFailed = true;
        pane._sshConnecting = false;
        pane._sshErrored = true;
        _updatePaneDot(pane, false);
        tab._sshReconnectNotice = false;
        // The failed pane is dead, but live siblings keep the tab connected.
        _aggregateSplitConnected(tab);
    } else {
        tab.connected = false;
        tab._sessionFailed = true; // same liveness marker as the pane branch
        tab._sshConnecting = false;
        tab._sshErrored = true;
        tab._sshReconnectNotice = false;
        if (!tab.tabId && tabId) tab.tabId = tabId;
        if (tab.term) {
            _writeTerm(tab.term, '\r\n\x1b[31m[SSH Error] ' + msg + '\x1b[0m\r\n');
        } else {
            wireTerminal(tab, tabId);
            if (tab.term) _writeTerm(tab.term, '\r\n\x1b[31m[SSH Error] ' + msg + '\x1b[0m\r\n');
        }
    }
    TabManager.render();
    TabManager.updateStatus();
    showToast('SSH 连接失败: ' + msg, true);
    return true;
}

ipcRenderer.on('ssh-connecting', (event, { tabId, rendererId, attemptId } = {}) => {
    // attemptId is always present from the current producer; without it the
    // event still routes by backend identity (legacy shape) but cannot
    // correlate with an attempt for the pending fallback.
    if (!_applySshConnecting(attemptId, tabId)) _disposeUnclaimedSsh(tabId, attemptId);
});

// ── IPC: SSH connected ──
// SSH display name: prefer the SSH profile name over the dynamically composed tab name (split panes compose names like "A | B")
function _sshDisplayName(tab, pane) {
    const pId = (pane && pane._sshProfileId) || tab.sshProfileId;
    const prof = pId ? (TabManager.sshProfiles || []).find(x => x.id === pId) : null;
    return (prof && prof.name) || (pane && pane.name) || tab.host || tab.name;
}

ipcRenderer.on('ssh-connected', (event, { tabId, rendererId, attemptId, startDirApplied } = {}) => {
    if (!_applySshConnected(attemptId, tabId, { startDirApplied: !!startDirApplied })) _disposeUnclaimedSsh(tabId, attemptId);
});

// The own invocation result may arrive before, between or after the
// lifecycle events (independent channels). The registry calls this applier
// on every rpc terminal state; it reuses the same guarded transitions, so
// either order applies exactly once and a missed event still completes the
// UI handoff (the success result carries the backend id).
if (_sshAttempts) {
    _sshAttempts.setRpcApplier((token, kind, backendId, errText, meta) => {
        if (kind === 'ok') {
            _applySshConnecting(token, backendId);
            if (!_applySshConnected(token, backendId, meta)) _disposeUnclaimedSsh(backendId, token);
        } else if (kind === 'failed') {
            // No-event failure paths (early validation, transport rejection):
            // apply to the still-current owner at most once; the attempt
            // record retires with this terminal state.
            _applySshFailed(token, backendId, errText);
        }
        // 'cancelled': our own cancel already released everything; the
        // invocation exit is silent by design.
    });
}

// ── IPC: SSH error ──
ipcRenderer.on('ssh-error', (event, { tabId, rendererId, attemptId, error, retryable }) => {
    // Backend identity first (see _findSessionOwner): a delayed error must
    // reach the session's current owner, never a wrapper that merely shares
    // a display address with a different live session.
    const hit = _findSessionOwner(tabId, attemptId);
    const tab = hit ? hit.tab : null;
    const pane = hit ? hit.pane : null;
    // Stale-generation failures (the owner replaced/cancelled this attempt)
    // surface nothing: the toast would describe a connection the user
    // explicitly discarded, not the pending replacement.
    if (!tab) {
        if (_sshAttempts && attemptId ? _sshAttempts.finalState(attemptId) == null : true) showToast('[SSH] ' + error, true);
        _disposeUnclaimedSsh(tabId, attemptId);
        return;
    }
    // Classify transient errors from the russh error text (timeout / connection dropped / key exchange failure)
    // and auto-retry only those; deterministic errors like auth failure or unknown host key are not retried.
    // The old regex /handshake|lost before/ was written for Electron ssh2 errors; regular russh errors never matched it, so transient failures were never retried
    // Handshake-class failures include the bare russh "Disconnected" that
    // strict sshd configs (MaxStartups-style random early drop, fail2ban)
    // produce while several connections arrive close together — retry with
    // backoff rides out the server-side drop instead of surfacing it.
    // Windows io errors localize on non-English locales, so the WSA codes are
    // matched directly: 10050 netdown / 10051 netunreach / 10053 aborted /
    // 10054 reset / 10060 timeout / 10061 refused.
    // Deterministic host-key verification failures (explicit retryable === false
    // or the structured host-key prefix) must never enter handshake auto-retry,
    // even if a hostname, profile path, or OS IO error contains words like
    // "network", "eof", or "timeout".
    const isHandshakeErr = retryable !== false
        && !/^SSH host key verification\b/i.test(error || '')
        && /timeout|timed out|connection (aborted|closed|refused|reset)|key exchange|network|eof|tcp\/handshake.*disconnected|os error 100(50|51|53|54|60|61)/i.test(error);
    // The handshake retry budget (count + supersede token) belongs to the
    // wrapper that owns the failing session: a split pane, or the tab for a
    // non-split session. A shared tab-level budget let one pane's failure
    // silently cancel a sibling's pending retry and let a sibling's success
    // re-arm a still-failing pane.
    const owner = pane || tab;
    const retryCount = (owner._sshRetried || 0);
    if (isHandshakeErr && retryCount < 3) {
        // The failed attempt's UI side is terminal from here on (the retry
        // line below is its own presentation); the shared failure applier is
        // not used on this branch.
        if (_sshAttempts && attemptId) _sshAttempts.finishUi(attemptId, 'failed');
        owner._sshRetried = retryCount + 1;
        const backoffMs = [2000, 5000, 10000][Math.min(retryCount, 2)];
        // Keep the terminal mounted through automatic retries: write the
        // status line into the existing xterm instead of disposing it. The
        // old flow (dispose term + remove wrap) blanked the tab's whole
        // display area for the entire backoff window and churned a fresh
        // WebGL stack per attempt. Content accumulates so the user sees the
        // full retry trail; a manual reconnect (reconnectTab) still honors
        // clearOnConnect for a clean slate.
        const retryTerm = pane ? pane.term : tab.term;
        if (retryTerm) _writeTerm(retryTerm, `\r\n\x1b[33m[SSH] handshake dropped, retrying in ${Math.round(backoffMs / 1000)}s (${owner._sshRetried}/3)...\x1b[0m\r\n`);
        if (pane) {
            if (pane.tabId) {
                // The retry REPLACES the failed generation: cancel its
                // attempt by identity (backend id + token) — never a display
                // address — and release its queue slot.
                _cancelSshAttemptOf(pane, pane.tabId, 'ssh-disconnect');
                if (typeof _cleanupBackendSessionState === 'function') _cleanupBackendSessionState(pane.tabId);
                else {
                    delete ptyBuffers[pane.tabId];
                    if (typeof clearAlternateScreen === 'function') clearAlternateScreen(pane.tabId);
                    globalThis.__win32Input?.clearGated?.(pane.tabId);
                }
                // Reset the caret filter explicitly: the ssh-disconnected
                // event lookup happens after pane.tabId is nulled and would
                // miss, leaving a filter stuck mid-sync-block on the KEPT
                // term to swallow the reconnect's fresh output.
                delete pane._caretFilter;
            }
            pane.tabId = null;
            // The source session is known dead: pending input (e.g. an
            // in-flight right-click paste) must be cancelled, not delivered.
            pane._sessionFailed = true;
            pane._sshConnecting = false;
            pane._sshErrored = true;
            _updatePaneDot(pane, false);
            _aggregateSplitConnected(tab);
        } else {
            if (tab.tabId) {
                _cancelSshAttemptOf(tab, tab.tabId, 'ssh-disconnect'); // same identity-exact discard
                if (typeof _cleanupBackendSessionState === 'function') _cleanupBackendSessionState(tab.tabId);
                else {
                    delete ptyBuffers[tab.tabId];
                    if (typeof clearAlternateScreen === 'function') clearAlternateScreen(tab.tabId);
                    globalThis.__win32Input?.clearGated?.(tab.tabId);
                }
                delete tab._caretFilter; // same as the pane branch above
                // The retry keeps the terminal, including its screen capture gate.
            }
            tab.tabId = null;
            tab._sessionFailed = true; // same liveness marker as the pane branch
            tab._sshConnecting = false;
            tab._sshErrored = true;
        }
        // Keep the reconnect notice armed across the whole automatic retry
        // chain: a retry that eventually succeeds must toast "reconnected",
        // not "connected". Only a terminal failure (_applySshFailed) or a
        // user-visible disconnect clears the flag.
        TabManager.render();
        TabManager.updateStatus();
        // The discarded session no longer backs an SSH target: drop the dock
        // binding and the bar button until the retry reconnects
        if (typeof SFTP !== 'undefined' && SFTP.updateTarget) SFTP.updateTarget();
        // A manual reconnect (reconnectTab / clicking a down tab) or a tab
        // split supersedes this scheduled retry via a globally monotonic token,
        // so adopting a pane's token onto the tab during collapse can never
        // collide with an older tab token. Pane liveness is checked separately
        // — closing the pane (not the tab) during the backoff must not spawn a
        // backend for a dead pane.
        const token = (owner._sshRetryToken = typeof nextSshRetryToken === 'function'
            ? nextSshRetryToken()
            : ((owner._sshRetryToken || 0) + 1));
        // A split collapse during the backoff adopts the failed pane back
        // into the tab (_exitSplit: tab.term = pane.term, splitRoot = null) —
        // the pane leaves the tree, yet its session is still owed this retry.
        // Term identity detects the adoption (a destroyed pane's terminal
        // never matches the adopted one); extract and cross-tab drag cannot
        // race this — both require pane.tabId, which the retry branch above
        // already cleared.
        const paneAdopted = () => !!pane && !tab.splitRoot && !!retryTerm && tab.term === retryTerm;
        // Committed-to-close is dead even while the object is still in the
        // tree: closeTab/_closePane leave their target in place for the
        // staggered doRemove fade, which can outlive the backoff. Firing for
        // such a tab/pane would start an orphan SSH handshake the teardown
        // must then dispose (same guard as the reconnectTab/_reconnectPane
        // fire-time checks).
        const stillWanted = () => {
            if (owner._sshRetryToken !== token) return false;
            if (!TabManager.tabs.includes(tab) || TabManager._closingTabs.has(tab.id)) return false;
            // A tab-level failure is only retried while the tab still owns a
            // tab-level terminal. Splitting the tab moves that session into a
            // pane, so connecting the tab would spawn a second backend for it
            // and the connected transition would then dispose the newcomer.
            if (!pane) return !tab.splitRoot;
            if (pane._closing) return false;
            // An adopted pane's session now lives on the tab: adoptPaneFieldsIntoTab
            // copied this pane's globally unique token onto tab._sshRetryToken, so
            // only a later tab-level reconnect can supersede it.
            if (paneAdopted()) return (tab._sshRetryToken || 0) === token;
            return TabManager.tabs.some(t => t.id === tab.id && getAllPanes(t).some(p => p.id === pane.id));
        };
        setTimeout(() => {
            if (!stillWanted()) return; // superseded / tab or pane closed
            // The retry is a NEW attempt identity (the old one was cancelled
            // explicitly above — no implicit supersede). An adopted pane's
            // wrapper is dead — its session fields moved onto the tab with the
            // terminal, so the retry connects the tab instead.
            _sshConnectWithCredentials(tab, paneAdopted() ? null : pane);
        }, backoffMs);
        return;
    }
    // Deterministic failure: the shared, once-guarded application.
    _applySshFailed(attemptId, tabId, error);
});

// ── IPC: SSH disconnected ──
ipcRenderer.on('ssh-disconnected', (event, { tabId, reason, path }) => {
    // The filter may be stuck mid-sync-block from the dead session; drop it so
    // a reconnect cannot inherit a filter that swallows all fresh output.
    _resetCaretFilterById(tabId);
    clearAlternateScreen(tabId);
    if (TabManager._consumeClosed(tabId)) {
        return;
    }
    const line = '\r\n\x1b[33m[SSH Disconnected]\x1b[0m' + (reason ? ` \x1b[2m${reason}\x1b[0m` : '') + '\r\n';
    // Session-level event (no attempt payload): backend-id routing only.
    const hit = _findSessionOwner(tabId, null);
    if (!hit) {
        // Still retire any orphaned SFTP binding for this dead backend id.
        if (typeof SFTP !== 'undefined' && SFTP.sessionDied) SFTP.sessionDied(tabId);
        return;
    }
    const { tab, pane } = hit;
    if (pane) {
        tab.connected = false;
        // Known-disconnected source session: cancel pending input.
        pane._sessionFailed = true;
        pane._sshConnecting = false;
        pane._sshErrored = false;
        _updatePaneDot(pane, false);
        tab._sshReconnectNotice = false;
        // This pane is dead, but live siblings keep the tab connected.
        _aggregateSplitConnected(tab);
        // Flip connected state BEFORE notifying SFTP so SFTP._syncToggleBtn()
        // observes the updated target state immediately.
        if (typeof SFTP !== 'undefined' && SFTP.sessionDied) SFTP.sessionDied(tabId);
        if (pane.term) _writeTerm(pane.term, line);
        TabManager.render();
        TabManager.updateStatus();
        return;
    }
    tab.connected = false;
    tab._sessionFailed = true; // same liveness marker as the pane branch
    tab._sshConnecting = false;
    tab._sshErrored = false;
    tab._sshReconnectNotice = false;
    // Flip connected state BEFORE notifying SFTP so SFTP._syncToggleBtn()
    // hides the toolbar button instead of seeing a stale connected === true.
    if (typeof SFTP !== 'undefined' && SFTP.sessionDied) SFTP.sessionDied(tabId);
    if (tab.term) _writeTerm(tab.term, line);
    TabManager.render();
    TabManager.updateStatus();
});

// ── IPC: SSH disconnect reason (session-level, from russh's disconnected() callback) ──
// Arrives independently of ssh-disconnected — the channel reader usually
// wins the race, so the reason typically lands AFTER the disconnect line.
// Append it as a dim line, but only onto a tab that is actually in the
// disconnected state; user-initiated closes (kind "closed") go to the
// console only, since the user knows they closed it.
ipcRenderer.on('ssh-disconnect-reason', (event, { tabId, kind, reason, at }) => {
    console.debug('[ssh] disconnect reason:', { tabId, kind, reason, at: at ? new Date(at).toISOString() : null });
    if (kind === 'closed' || !reason) return;
    for (const tab of TabManager.tabs) {
        let term = null, pane = null;
        if (tab.splitRoot) {
            pane = _findPaneByBackendId(tab, tabId);
            if (pane) term = pane.term;
            else continue;
        } else if (tab.tabId === tabId) {
            term = tab.term;
        } else continue;
        // Gate on the OWNING wrapper's state, not tab.connected: a split tab
        // aggregates connected across panes (a live sibling keeps the tab
        // green), but this reason line belongs to the ONE session that died —
        // its own pane flag still reads disconnected.
        if (term && (tab.splitRoot ? pane.connected === false : !tab.connected)) {
            const ts = at ? new Date(at).toLocaleTimeString() : '';
            _writeTerm(term, `\x1b[2m[SSH] ${reason}${ts ? ' · ' + ts : ''}\x1b[0m\r\n`);
        }
        return;
    }
});

// ── IPC: login script retire (required steps never matched) ──
// The login-script auto-answer window closed with required steps that never
// matched: the script did not run as configured and auto-answer is retired.
// stderr is invisible in release builds (windows_subsystem = "windows"), so
// this toast is the only visible surface for the retirement.
ipcRenderer.on('ssh-login-script-timeout', (event, { tabId, rendererId, expects } = {}) => {
    const steps = Array.isArray(expects) ? expects.join(' | ') : '';
    showToast('登录脚本步骤未匹配，自动应答已停用' + (steps ? `: ${steps}` : ''), true);
});

// ── IPC: followCwd unavailable ──
// The SFTP RC wrapper (the only supported cwd-follow bootstrap) could not be
// prepared; the connection continues as a plain shell. Surface the reason so
// the degradation stays visible (stderr is invisible in release builds).
ipcRenderer.on('sftp-cwd-follow-unavailable', (event, { tabId, rendererId, reason } = {}) => {
    if (tabId && typeof SFTP !== 'undefined' && SFTP.markCwdFollowUnavailable) {
        SFTP.markCwdFollowUnavailable(tabId);
    }
    showToast('SFTP 目录跟随不可用（终端不受影响）' + (reason ? `: ${reason}` : ''), true);
});

// ── IPC: PTY exit ──
ipcRenderer.on('pty-exit', (event, { tabId }) => {
    _resetCaretFilterById(tabId);
    clearAlternateScreen(tabId);
    globalThis.__win32Input?.clearGated?.(tabId);
    if (TabManager._consumeClosed(tabId)) {
        return;
    }
    for (const tab of TabManager.tabs) {
        if (tab.splitRoot) {
            const pane = _findPaneByBackendId(tab, tabId);
            if (pane) {
                if (pane.term) _writeTerm(pane.term, '\r\n\x1b[33m[Process exited]\x1b[0m\r\n');
                tab.connected = false;
                // Local twin of an SSH failure: process gone, id retained —
                // pending input for THIS pane is cancelled.
                pane._sessionFailed = true;
                _updatePaneDot(pane, false);
                // The exited pane is dead, but live siblings keep the tab connected.
                _aggregateSplitConnected(tab);
                TabManager.render();
                return;
            }
        } else if (tab.tabId === tabId) {
            tab.connected = false;
            tab._sessionFailed = true; // same liveness marker as the pane branch
            if (tab.term) _writeTerm(tab.term, '\r\n\x1b[33m[Process exited]\x1b[0m\r\n');
            TabManager.render();
            return;
        }
    }
});

ipcRenderer.on('pty-destroyed', () => {});

// ── IPC: Refocus terminal after window state changes ──
ipcRenderer.on('trigger-search', () => {
    const tab = TabManager.getActive();
    if (tab && tab.type !== 'settings') openSearch();
});

ipcRenderer.on('trigger-split-h', () => {
    if (!document.querySelector('.overlay.open')) {
        TabManager.splitHorizontal();
    }
});

ipcRenderer.on('trigger-split-v', () => {
    if (!document.querySelector('.overlay.open')) {
        TabManager.splitVertical();
    }
});

ipcRenderer.on('refocus-terminal', () => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
        _refocusActiveTerminal();
    }));
});

ipcRenderer.on('window-state-changed', (event, { maximized }) => {
    const winEl = document.querySelector('.window');
    if (!winEl) return;
    winEl.classList.toggle('is-maximized', maximized);
    // Recalculate gap percentages and relayout panes/spanners for the new viewport size
    requestAnimationFrame(() => {
        TabManager.tabs.forEach(tab => {
            if (tab.splitRoot) TabManager._layoutSplit(tab);
            // After a window size change, settle the final terminal size for every tab (covers corners a single terminal's wrap ResizeObserver may miss)
            _scheduleSettleResize(tab);
        });
    });
});

// The main process has backed up and rebuilt the corrupted config file; notify the user
ipcRenderer.on('config-corrupted', () => {
    if (typeof resetSaveConfigCache === 'function') resetSaveConfigCache();
    else if (typeof saveConfig === 'function') {
        saveConfig._lastSavedJson = null;
        saveConfig._inflightSig = null;
        saveConfig._epoch = (saveConfig._epoch || 0) + 1;
    }
    showToast('配置文件已损坏，已备份并恢复默认设置', true);
});

// Off-UI-thread detached config saves emit this when disk persistence fails so
// failures are surfaced even in Windows GUI builds where stderr is detached.
ipcRenderer.on('config-write-error', (event, payload) => {
    const op = payload && payload.operation ? payload.operation : 'config';
    const err = payload && payload.error ? payload.error : '未知错误';
    console.error('[config-write-error]', op, err);
    if (typeof showToast === 'function') {
        showToast('保存配置失败：' + err, true);
    }
});

// SSH host key mismatch alert (possible MITM): let the user decide whether to keep connecting.
// Cleanup for the currently active hostkey dialog. EVERY dismissal path must
// resolve the backend's suspended decision: check_server_key awaits it on a
// oneshot (zterm.rs), so a dialog that vanishes without one hangs the attempt
// at "Connecting to ..." forever and leaks the russh task. The cleanup below
// therefore sends an idempotent reject itself; only the buttons record an
// explicit decision first. closeAllOverlays (Escape) runs this cleanup, and a
// second mismatch / showConfirm supersedes the dialog through it.
let _activeHostkeyCleanup = null;

ipcRenderer.on('ssh-hostkey-mismatch', (event, { tabId, attemptId, host, oldAlgorithm, oldFingerprint, newAlgorithm, newFingerprint }) => {
    // Correlate with the attempt BEFORE touching the shared dialog: the
    // mismatch fires after the NATIVE connecting emit but possibly before
    // the frontend processed the claim, so only the attempt token reliably
    // identifies the consumer. A dead/unknown attempt (closed, cancelled,
    // superseded, or a pre-reload epoch) must NOT open a modal or clean up
    // another live attempt's dialog — reject only its own decision by
    // backend id so the suspended task unblocks and exits. No security
    // decision is ever auto-accepted.
    if (!attemptId || !_sshAttempts || !_sshAttempts.ownerWants(attemptId)) {
        ipcRenderer.send('ssh-hostkey-decision', { tabId, accept: false, trust: false });
        return;
    }
    if (_activeHostkeyCleanup) _activeHostkeyCleanup();
    // showConfirm (delete/update confirmations) shares this DOM but keeps its
    // own cleanup registry; unbind it too or this dialog's buttons would also
    // fire its stale callbacks.
    if (typeof _activeConfirmCleanup === 'function' && _activeConfirmCleanup) _activeConfirmCleanup();
    const msg = `⚠ 主机密钥变更警告\n\n主机 ${host} 的密钥指纹与已知记录不符，可能存在中间人攻击。\n\n旧指纹 (${oldAlgorithm}):\n${oldFingerprint}\n\n新指纹 (${newAlgorithm}):\n${newFingerprint}\n\n是否信任新密钥并继续连接？`;
    document.getElementById('confirm-msg').textContent = msg;
    const overlay = document.getElementById('overlay-confirm');
    const cancelBtn = document.getElementById('confirm-cancel');
    const okBtn = document.getElementById('confirm-ok');
    cancelBtn.textContent = '拒绝';
    okBtn.textContent = '信任并连接';

    // Exactly one decision per dialog, whatever the dismissal path: the
    // non-button paths (Escape via closeAllOverlays, superseded by a second
    // mismatch or by showConfirm) only run cleanup, so the refusal defaults
    // here — reject, never auto-accept. onAccept pre-records its decision.
    let decided = false;
    const decide = (accept, trust) => {
        if (decided) return;
        decided = true;
        ipcRenderer.send('ssh-hostkey-decision', { tabId, accept, trust });
    };
    const cleanup = () => {
        _activeHostkeyCleanup = null;
        overlay.classList.remove('open');
        cancelBtn.removeEventListener('click', onReject);
        okBtn.removeEventListener('click', onAccept);
        overlay.querySelector('.overlay-backdrop').removeEventListener('click', onReject);
        // Restore the default button labels
        cancelBtn.textContent = '取消';
        okBtn.textContent = '删除';
        decide(false, false);
        // The modal releases the keyboard back to the terminal (utils.js owns
        // the shared focus helpers; guarded like _activeConfirmCleanup above
        // for partial harnesses).
        if (typeof _restoreFocusAfterModal === 'function') _restoreFocusAfterModal();
    };
    const onReject = () => {
        cleanup();
    };
    const onAccept = () => {
        decide(true, true);
        cleanup();
    };

    cancelBtn.addEventListener('click', onReject);
    okBtn.addEventListener('click', onAccept);
    overlay.querySelector('.overlay-backdrop').addEventListener('click', onReject);
    overlay.classList.add('open');
    // The modal owns the keyboard while open (T04): focus the SAFE default
    // (拒绝) so a stray Enter refuses — never accepts — and keys cannot reach
    // the terminal behind the backdrop.
    if (typeof _focusConfirmSafeDefault === 'function') _focusConfirmSafeDefault(cancelBtn);
    _activeHostkeyCleanup = cleanup;
});
