// ZTerm - startup sequence + periodic save + window.electronAPI (moved verbatim out of renderer.html, logic unchanged)
// ── Window controls ──
function _refocusActiveTerminal() {
    const tab = TabManager.getActive();
    if (!tab || tab.type === 'settings') return;
    if (tab.splitRoot) {
        const focused = getAllPanes(tab).find(p => p.focused);
        if (focused && focused.term) focused.term.focus();
    } else if (tab.term) {
        tab.term.focus();
    }
}

// Fire-time focus target for the active tab: the focused pane of a split tab,
// else the tab terminal; null when there is nothing to refocus (settings tab,
// pane without a terminal), so scheduled focus work no-ops instead.
function _activeTerminalTerm() {
    const tab = TabManager.getActive();
    if (!tab || tab.type === 'settings') return null;
    if (tab.splitRoot) {
        const focused = getAllPanes(tab).find(p => p.focused);
        return (focused && focused.term) || null;
    }
    return tab.term || null;
}

window.electronAPI = {
    minimize: () => ipcRenderer.send('window-minimize'),
    maximize: () => {
        ipcRenderer.send('window-maximize');
        // Toggle icon will update via window-state-changed event
        // Passive scheduled focus, not a bare timer: the owner is re-resolved
        // at fire time, and the intent guard yields to any form focus the user
        // took within the window (search bar, rename input, ...).
        _scheduleTerminalFocus(_activeTerminalTerm, 200, true);
    },
    close: () => { saveConfig({ force: true }); ipcRenderer.send('window-close'); },
};

// Shared applier for the maximize/restore presentation (button glyph + window
// class). Both the button-path event below and the native-state sync use it,
// so the two paths can never disagree about the visible state.
function _applyMaximizeState(maximized) {
    const btn = document.getElementById('win-maximize');
    // Restore = overlapping rectangles (copy glyph), Maximize = square
    if (btn) btn.innerHTML = Icons.iconSvg(maximized ? 'copy' : 'square', 12);
    const winEl = document.querySelector('.window');
    if (winEl) winEl.classList.toggle('is-maximized', maximized);
}

// Update the maximize/restore icon when the window state changes
ipcRenderer.on('window-state-changed', (event, { maximized }) => {
    // The button path states the post-toggle fact: retire any in-flight
    // native-state query and cancel any pending trailing resize probe so a
    // stale answer cannot overwrite or redundantly re-query it.
    _maxSyncSeq++;
    if (typeof _syncMaximizeStateFromWindow === 'function' && _syncMaximizeStateFromWindow._timer) {
        if (typeof clearTimeout === 'function') clearTimeout(_syncMaximizeStateFromWindow._timer);
        _syncMaximizeStateFromWindow._timer = null;
    }
    _applyMaximizeState(maximized);
});

// Native maximize paths (titlebar double-click, Win+Up, edge snap, startup
// restore) never reach the window_maximize command, so window-state-changed
// stays silent and the glyph/class go stale — the button then acts opposite
// to its icon. Re-read the authoritative window state on every viewport
// resize (plus once at window-shown, covering a maximize that settles before
// any renderer-visible resize) and apply it through the same applier. Only
// presentation is synced here; window management behavior is untouched.
let _maxSyncSeq = 0;
function _syncMaximizeStateFromWindow() {
    const runQuery = () => {
        const tauriWindow = (window.__TAURI__ && window.__TAURI__.window) || null;
        if (!tauriWindow || typeof tauriWindow.getCurrentWindow !== 'function') return;
        let win = null;
        try { win = tauriWindow.getCurrentWindow(); } catch (e) { return; }
        if (!win || typeof win.isMaximized !== 'function') return;
        const seq = ++_maxSyncSeq; // only the latest query may apply its answer
        Promise.resolve(win.isMaximized())
            .then(m => { if (seq === _maxSyncSeq) _applyMaximizeState(!!m); })
            .catch(() => {});
    };
    // Leading + trailing 100ms throttle collapses 144Hz drag-resize floods into
    // bounded IPC while keeping Win+Up / double-click / window-shown instant on
    // the leading edge. Falls back to direct execution in timer-less test VMs.
    if (typeof setTimeout !== 'function') {
        runQuery();
        return;
    }
    const THROTTLE_MS = 100;
    const now = Date.now();
    const last = _syncMaximizeStateFromWindow._lastRunAt || 0;
    const elapsed = now - last;
    if (elapsed < 0 || elapsed >= THROTTLE_MS) {
        if (_syncMaximizeStateFromWindow._timer) {
            clearTimeout(_syncMaximizeStateFromWindow._timer);
            _syncMaximizeStateFromWindow._timer = null;
        }
        _syncMaximizeStateFromWindow._lastRunAt = now;
        runQuery();
    } else if (!_syncMaximizeStateFromWindow._timer) {
        const remaining = THROTTLE_MS - elapsed;
        _syncMaximizeStateFromWindow._timer = setTimeout(() => {
            _syncMaximizeStateFromWindow._timer = null;
            _syncMaximizeStateFromWindow._lastRunAt = Date.now();
            runQuery();
        }, remaining);
    }
}
window.addEventListener('resize', _syncMaximizeStateFromWindow);
ipcRenderer.on('window-shown', () => _syncMaximizeStateFromWindow());

// ── Globally disable form autofill / spellcheck suggestions ──
// WebView2 autofill is already disabled in the main process (general_autofill_enabled(false));
// this adds a second layer: turn off autocomplete/autocorrect/spellcheck on all inputs,
// so dynamically created inputs (login script rows, rename fields, etc.) cannot trigger browser-style suggestion popups
function _isTerminalRenderSubtree(node) {
    // Walk parentElement (fake DOMs in unit tests may not implement .closest()).
    // Vendored xterm.js mounts `.xterm-helpers > textarea.xterm-helper-textarea`
    // INSIDE `.xterm-screen`, so `.xterm-screen` MUST NOT be skipped here —
    // scanning it once at Terminal.open() applies autocomplete="off" to the
    // helper textarea, while skipping `.xterm-rows`, `.xterm-viewport`,
    // `.xterm-decoration-container`, and `<canvas>` nodes still eliminates all
    // per-frame DOM/canvas churn.
    for (let cur = node; cur; cur = cur.parentElement) {
        if (cur.tagName === 'CANVAS') return true;
        const cl = cur.classList;
        if (cl && typeof cl.contains === 'function'
            && (cl.contains('xterm-rows') || cl.contains('xterm-viewport') || cl.contains('xterm-decoration-container'))) {
            return true;
        }
    }
    return false;
}
function _disableFormEnhancements(root) {
    // The guard must reach the ROOT itself too: a MutationObserver record can
    // hand over the input/textarea node DIRECTLY (no descendants), and a
    // querySelectorAll-only sweep would miss exactly that node.
    const targets = [];
    if (root && root.matches && root.matches('input, textarea')) targets.push(root);
    if (root.querySelectorAll) {
        for (const el of root.querySelectorAll('input, textarea')) targets.push(el);
    }
    for (const el of targets) {
        if (!el.hasAttribute('autocomplete')) el.setAttribute('autocomplete', 'off');
        if (!el.hasAttribute('autocorrect')) el.setAttribute('autocorrect', 'off');
        if (!el.hasAttribute('spellcheck')) el.setAttribute('spellcheck', 'false');
    }
}
new MutationObserver(muts => {
    for (const m of muts) {
        if (m.target && _isTerminalRenderSubtree(m.target)) continue;
        for (const n of m.addedNodes) {
            if (n.nodeType === 1 && !_isTerminalRenderSubtree(n)) _disableFormEnhancements(n);
        }
    }
}).observe(document.documentElement, { childList: true, subtree: true });
_disableFormEnhancements(document);

// ── Save / Periodic ──
// Returns a Promise: the quit flow must wait for the save to hit disk, so this cannot be fire-and-forget
function saveConfig() {
    // Never persist lastTabs before the profiles restore finished: the tab
    // list is still empty then, and a save (periodic tick or quit racing the
    // restore) would wipe the user's saved session. Settings saves go through
    // their own commands, so skipping here loses nothing.
    if (!TabManager._restored) return Promise.resolve();
    const force = Boolean(arguments[0] && arguments[0].force);

    const buildSnapshot = () => {
        const tabs = TabManager.tabs
            .filter(t => t.type !== 'settings')
            // A tab inside its close window (backend already destroyed, DOM entry
            // still fading) must never reach disk: the periodic 15s save or the
            // quit-time save landing in that window would resurrect the tab — and
            // its SSH panes' auto-reconnect — on the next start.
            .filter(t => !TabManager._closingTabs?.has(t.id))
            .map((t, i) => {
                let saveName = t.name;
                // 'Restore terminal content' is opt-in (default off): the captured
                // scrollback reaches the persisted payload only when the setting is
                // on. Reconnect keeps content via the live xterm buffer, not this
                // snapshot, so gating it off here cannot affect reconnect.
                const capture = typeof serializeTabCapture === 'function'
                    ? serializeTabCapture(t, { restoreEnabled: !!_settingsConfig.restoreLocalContent })
                    : (() => {
                        const content = (!t.splitRoot && _settingsConfig.restoreLocalContent) ? (t._contentBuffer || '') : '';
                        const out = { content };
                        if (content) {
                            const liveTerm = t.term && !t.term._ztermReplayPending && !t.term._ztermNeedsPostReplayFit ? t.term : null;
                            const cols = Number.isInteger(t._contentCols) && t._contentCols >= 2
                                ? Math.min(512, t._contentCols)
                                : (liveTerm && Number.isInteger(liveTerm.cols) && liveTerm.cols >= 2 ? Math.min(512, liveTerm.cols) : 0);
                            const rows = Number.isInteger(t._contentRows) && t._contentRows >= 1
                                ? Math.min(200, t._contentRows)
                                : (liveTerm && Number.isInteger(liveTerm.rows) && liveTerm.rows >= 1 ? Math.min(200, liveTerm.rows) : 0);
                            if (cols > 0) out.contentCols = cols;
                            if (rows > 0) out.contentRows = rows;
                        }
                        return out;
                    })();
                // customName persists the manual-rename lock (tabs.js sets _customName
                // so pane changes stop overwriting the name); without it a restart
                // would recompute the name over the user's rename.
                const entry = { name: saveName, type: t.type, command: t.command || 'powershell.exe', args: t.args || [], ...capture, customName: t._customName === true };
                if (t.splitRoot) {
                    entry.splitRoot = serializeSplitNode(t.splitRoot);
                }
                if (t.type === 'ssh') {
                    entry.host = t.host; entry.port = t.port; entry.user = t.user;
                    entry.sshProfileId = t.sshProfileId;
                }
                return entry;
            });
        let sig = null;
        try {
            const cfgPrefix = typeof CONFIG_FILE === 'string' ? CONFIG_FILE + '\0' : '';
            sig = cfgPrefix + JSON.stringify(tabs);
        } catch (e) {}
        return { tabs, sig };
    };

    const startWrite = (tabs, sig) => {
        const writeEpoch = saveConfig._epoch || 0;
        let invokePromise;
        try {
            // Save the current state even when there is no content / all tabs are closed, otherwise stale lastTabs would resurrect closed tabs.
            // invoke waits until the Rust side has written to disk, so calling it before quit guarantees persistence.
            invokePromise = Promise.resolve(ipcRenderer.invoke('save-last-tabs', tabs));
        } catch (syncErr) {
            if (sig !== null && saveConfig._lastSavedJson === sig) {
                saveConfig._lastSavedJson = null;
            }
            console.error('[saveConfig]', syncErr);
            const rejected = Promise.reject(syncErr);
            rejected.catch(() => {});
            return rejected;
        }
        let doneResolve, doneReject;
        const cycle = new Promise((res, rej) => { doneResolve = res; doneReject = rej; });
        saveConfig._inflight = cycle;
        saveConfig._inflightSig = sig;
        saveConfig._inflightEpoch = writeEpoch;

        const pumpNext = () => {
            if (!saveConfig._nextPromise) return;
            const nextResolve = saveConfig._nextResolve;
            const nextReject = saveConfig._nextReject;
            const nextForce = Boolean(saveConfig._nextForce);
            saveConfig._nextPromise = null;
            saveConfig._nextResolve = null;
            saveConfig._nextReject = null;
            saveConfig._nextForce = false;

            if (!TabManager._restored) {
                nextResolve();
                return;
            }
            let nextSnap;
            try {
                nextSnap = buildSnapshot();
            } catch (snapErr) {
                console.error('[saveConfig]', snapErr);
                nextReject(snapErr);
                return;
            }
            if (!nextForce && nextSnap.sig !== null && nextSnap.sig === saveConfig._lastSavedJson) {
                nextResolve();
                return;
            }
            startWrite(nextSnap.tabs, nextSnap.sig).then(nextResolve, nextReject);
        };

        // Observe background failures without converting the promise returned to
        // quit/update callers into a successful save. Single-flight sequencing
        // guarantees an older write can never finish after a newer write and
        // leave stale lastTabs on disk.
        invokePromise.then(val => {
            if (saveConfig._inflight === cycle) {
                saveConfig._inflight = null;
                saveConfig._inflightSig = null;
            }
            if (sig !== null && writeEpoch === (saveConfig._epoch || 0)) {
                saveConfig._lastSavedJson = sig;
            }
            doneResolve(val);
            pumpNext();
        }, err => {
            if (saveConfig._inflight === cycle) {
                saveConfig._inflight = null;
                saveConfig._inflightSig = null;
            }
            if (sig !== null && saveConfig._lastSavedJson === sig) {
                saveConfig._lastSavedJson = null;
            }
            console.error('[saveConfig]', err);
            doneReject(err);
            pumpNext();
        });
        cycle.catch(() => {});
        return cycle;
    };

    const currentEpoch = saveConfig._epoch || 0;
    const snap = buildSnapshot();

    // Single-flight serial queue: at most one save-last-tabs IPC runs at a time.
    // While a write is active, identical non-forced calls coalesce onto it (if
    // still in the same epoch with no follow-up queued); any newer state or
    // forced flush coalesces into one follow-up pass that recomputes the latest
    // snapshot once the active write settles.
    if (saveConfig._inflight) {
        if (!force && !saveConfig._nextPromise && snap.sig !== null
            && saveConfig._inflightEpoch === currentEpoch
            && snap.sig === saveConfig._inflightSig) {
            return saveConfig._inflight;
        }
        saveConfig._nextForce = Boolean(saveConfig._nextForce || force);
        if (!saveConfig._nextPromise) {
            saveConfig._nextPromise = new Promise((res, rej) => {
                saveConfig._nextResolve = res;
                saveConfig._nextReject = rej;
            });
            saveConfig._nextPromise.catch(() => {});
        }
        return saveConfig._nextPromise;
    }

    // Skip redundant disk writes when the serialized snapshot has not changed
    // since the last successful save. Quit / close / update callers pass
    // `{ force: true }` to guarantee an explicit flush.
    if (!force && snap.sig !== null && snap.sig === saveConfig._lastSavedJson) {
        return Promise.resolve();
    }
    return startWrite(snap.tabs, snap.sig);
}

setInterval(() => { saveConfig(); }, 15000);

// Invalidate saveConfig's on-disk fingerprint cache when external disk state
// changes (corrupt config rebuild or data directory switch). Bumping `_epoch`
// prevents any already in-flight pre-change write from repopulating the cache.
function resetSaveConfigCache() {
    if (typeof saveConfig !== 'function') return;
    saveConfig._lastSavedJson = null;
    saveConfig._inflightSig = null;
    saveConfig._epoch = (saveConfig._epoch || 0) + 1;
}

// Restore and focus the window before opening a quit-blocking confirmation
// modal (e.g., taskbar close while minimized). Swallows IPC errors so minimal
// mocks or native failures can never block showConfirm or wedge _confirmPending.
async function _revealWindowForPrompt() {
    try {
        await ipcRenderer.invoke('reveal-window-for-prompt');
    } catch (revealError) {
        console.error('[reveal-window-for-prompt]', revealError);
    }
}

// The main process grants one final save before the window closes. Active SFTP
// transfers pause the quit behind a confirmation dialog (disarming the native
// watchdog first so reading the prompt cannot trigger a forced exit). A failed
// save aborts the native quit attempt; only the explicit discard action may
// bypass persistence after that failure.
async function _handleBeforeQuit() {
    const finalizeQuit = async () => {
        _handleBeforeQuit._finalizing = true;
        try {
            // Drain any in-flight settings writes before persisting tabs and exiting.
            let awaitedPending = null;
            while (typeof persistSettings === 'function' && persistSettings._pending && persistSettings._pending !== awaitedPending) {
                awaitedPending = persistSettings._pending;
                await awaitedPending;
            }
            await saveConfig({ force: true });
        } catch (e) {
            const raw = e && e.message ? e.message : String(e);
            try {
                try { await ipcRenderer.invoke('cancel-quit'); } catch (cancelError) {
                    console.error('[cancel-quit]', cancelError);
                }
                await _revealWindowForPrompt();
            } finally {
                _handleBeforeQuit._finalizing = false;
            }
            showToast('退出前保存失败，已取消退出。请检查配置目录的写入权限和可用空间后重试：' + raw, true);
            showConfirm('退出前保存失败：' + raw + '\n退出已取消，可关闭此提示并修复问题后重试。也可以明确放弃本次未保存的状态并退出。', () => {
                ipcRenderer.send('quit-ready');
            }, '放弃未保存状态并退出');
            return;
        }
        _handleBeforeQuit._finalizing = false;
        ipcRenderer.send('quit-ready');
    };

    if (_handleBeforeQuit._confirmPending || _handleBeforeQuit._finalizing) {
        // A repeated close request while the transfer confirmation dialog or
        // final save is active arms a fresh native watchdog generation; disarm
        // it without stacking a duplicate modal. While the confirmation modal
        // is pending, re-reveal the window so a re-minimized prompt comes back
        // into view; do not reveal during final save.
        const revealConfirm = Boolean(_handleBeforeQuit._confirmPending);
        try { await ipcRenderer.invoke('cancel-quit'); } catch (cancelError) {
            console.error('[cancel-quit]', cancelError);
        }
        if (revealConfirm && _handleBeforeQuit._confirmPending) {
            await _revealWindowForPrompt();
        }
        return;
    }

    const transfers = (typeof TransferManager !== 'undefined' && Array.isArray(TransferManager._transfers))
        ? TransferManager._transfers
        : null;
    const activeCount = transfers
        ? (typeof SftpTransferGuard !== 'undefined' && SftpTransferGuard.countActiveTransfers
            ? SftpTransferGuard.countActiveTransfers(transfers, null)
            : transfers.filter(t => t && typeof t === 'object' && !t.done && !t.cancelled && !t.failed && !t.error).length)
        : 0;

    if (activeCount > 0 && typeof showConfirm === 'function') {
        _handleBeforeQuit._confirmPending = true;
        try { await ipcRenderer.invoke('cancel-quit'); } catch (cancelError) {
            console.error('[cancel-quit]', cancelError);
        }
        await _revealWindowForPrompt();
        const confirmSpec = (typeof SftpTransferGuard !== 'undefined' && SftpTransferGuard.formatTransferCloseConfirm)
            ? SftpTransferGuard.formatTransferCloseConfirm(activeCount)
            : { message: '有 ' + activeCount + ' 个传输正在进行，关闭后会被取消。确定关闭？', okText: '关闭' };
        try {
            showConfirm(
                confirmSpec.message,
                () => {
                    _handleBeforeQuit._confirmPending = false;
                    finalizeQuit();
                },
                confirmSpec.okText,
                undefined,
                () => {
                    _handleBeforeQuit._confirmPending = false;
                }
            );
        } catch (err) {
            _handleBeforeQuit._confirmPending = false;
            throw err;
        }
        return;
    }

    await finalizeQuit();
}
ipcRenderer.on('app-before-quit', _handleBeforeQuit);

// Startup animation: once the window state (position/size/maximized) has been restored and the window shown,
// the main process emits this event to trigger the .window fade-in (a restrained 0.4s so startup does not feel abrupt)
ipcRenderer.on('window-shown', () => {
    const winEl = document.querySelector('.window');
    if (winEl && !winEl.classList.contains('win-in')) {
        winEl.classList.add('win-in');
        setTimeout(() => winEl.classList.remove('win-in'), 400);
    }
    // Window shown: lift the splash-hide ban; if a hide was deferred earlier (first frame beat the window), retry it now
    _windowShownAt = Date.now();
    if (_splashHidePending) { _splashHidePending = false; hideStartupSplash(); }
});

// Renderer finished loading and listeners are registered: tell the main process to restore the window state and show the window.
// This lets the main process guarantee window-shown is only emitted after listeners are ready (otherwise the splash would stall).
ipcRenderer.invoke('renderer-ready').catch(() => {});

// Startup splash: fades out once the first terminal's first frame has rendered (precise xterm onRender detection + 3s fallback)
let _splashHidden = false;
// Window-shown timestamp: the splash must not hide before the window is shown (so it cannot vanish before the window appears);
// after the window is shown, fade out the moment the terminal's first frame arrives, with no extra dwell
let _windowShownAt = 0;
let _splashHidePending = false;
// Green-dot loader animation: cycles one-way along the Z-shaped cells, one cell per step (current cell turns white, next turns green), slow
let _splashLoaderTimer = null;
function startSplashLoader() {
    const cells = document.querySelectorAll('#splash-cells .cell');
    if (!cells.length) return;
    let idx = 0;
    cells[idx].classList.add('loading');
    _splashLoaderTimer = setInterval(() => {
        cells[idx].classList.remove('loading');
        idx = (idx + 1) % cells.length;
        cells[idx].classList.add('loading');
    }, 450); // 450ms per cell; 13 cells ≈ 5.9s per lap, stepping slowly one cell at a time
}
function hideStartupSplash(force) {
    if (_splashHidden) return;
    // Window not shown yet (still restoring state / not visible): defer the hide until window-shown
    if (!force && !_windowShownAt) { _splashHidePending = true; return; }
    // Terminal first frame rendered → fade out immediately (no extra dwell; the force fallback path is equally immediate)
    _splashHidden = true;
    _splashHidePending = false;
    if (_splashLoaderTimer) { clearInterval(_splashLoaderTimer); _splashLoaderTimer = null; }
    const s = document.getElementById('startup-splash');
    if (s) {
        s.classList.add('leaving');
        setTimeout(() => s.remove(), 450);
    }
}

function armSplashHide() {
    const waitTerm = () => {
        const t = TabManager.tabs.find(t => t.term || (t.splitRoot && getAllPanes(t)[0] && getAllPanes(t)[0].term));
        if (t) {
            const term = t.term || getAllPanes(t)[0].term;
            if (term) {
                const un = term.onRender(() => { un.dispose(); hideStartupSplash(); });
                return;
            }
        }
        setTimeout(waitTerm, 200);
    };
    waitTerm();
    // Fallback 1: if the window-shown event was lost (the normal path only emits it after the page loads),
    // forcibly lift the "window not shown" ban and retry, so the splash cannot stick around forever
    setTimeout(() => {
        if (!_windowShownAt) {
            console.warn('[startup] window-shown 1.2s 未收到，假定窗口已显示并重试隐藏 splash');
            _windowShownAt = Date.now();
        }
        if (_splashHidePending) { _splashHidePending = false; hideStartupSplash(); }
    }, 1200);
    // Fallback 2: force-hide after 3s regardless of first frame / events (bypassing the dwell restriction).
    // Per Tabby's behavior, a timeout must not remove the splash silently — log startup diagnostics before hiding;
    // only log when the splash still exists (on the normal path the first frame removed it long ago, so this avoids misleading logs)
    setTimeout(() => {
        if (_splashHidden) return;
        console.warn('[startup] splash 3s 兜底强制隐藏（未检测到终端首帧）', {
            tabs: TabManager.tabs.length,
            terminalReady: TabManager.tabs.some(t => t.term || (t.splitRoot && getAllPanes(t)[0] && getAllPanes(t)[0].term)),
            windowShownAt: _windowShownAt || null,
        });
        hideStartupSplash(true);
    }, 3000);
}

// ── Settings ──
// Mirror OS reduced-motion preference onto document.body so CSS rules can
// suppress transitions and animations uniformly alongside .window.no-animations.
function bindReducedMotionBodyClass(reducedMotion, doc = (typeof document !== 'undefined' ? document : null)) {
    const query = reducedMotion && reducedMotion.query;
    const sync = () => {
        if (!doc || !doc.body || !doc.body.classList || !query) return;
        doc.body.classList.toggle('reduced-motion', query.matches === true);
    };
    if (query && typeof query.addEventListener === 'function') {
        query.addEventListener('change', sync);
    }
    sync();
    return sync;
}

// ── Init ──
(async () => {
    // Preload terminal fonts before any terminal opens: xterm measures cell
    // size at open() time, and a first frame on the fallback font would both
    // flash and poison the measurement until the next resize (Tabby parity).
    // The loads start immediately but are awaited only just before
    // TabManager.init() — the first point a terminal can be created — so the
    // font fetches overlap the settings-load IPC chain instead of serializing
    // ahead of it. The catch is attached at creation so a font failure can
    // never surface as an unhandled rejection before the await below.
    //
    // The vendored JetBrainsMonoNL Nerd Font Mono faces (src/assets/fonts/,
    // SIL OFL-1.1, see PROVENANCE.json there) are registered as document fonts
    // under BUNDLED_NF_MONO_FAMILY — the exact family the font-governance
    // resolver swaps the default chain to — so a machine without any Nerd
    // Font Mono installed still renders the governed chain. Registration is
    // best-effort: a missing/corrupt file must not break startup.
    const fontLoads = [
        document.fonts.load('400 16px "JetBrainsMonoNL NF"', 'Study Z'),
        document.fonts.load('600 16px "JetBrainsMonoNL NF"', 'Study Z'),
        document.fonts.load('400 16px "HarmonyOS Sans SC"', '中文'),
    ];
    if (typeof BUNDLED_NF_MONO_FAMILY !== 'undefined' && typeof FontFace === 'function') {
        for (const [file, weight] of [
            ['JetBrainsMonoNLNerdFontMono-Regular.ttf', '400'],
            ['JetBrainsMonoNLNerdFontMono-SemiBold.ttf', '600'],
            ['JetBrainsMonoNLNerdFontMono-Bold.ttf', '700'],
        ]) {
            // Per-weight try/catch: one bad file must not skip the rest.
            try {
                const face = new FontFace(BUNDLED_NF_MONO_FAMILY,
                    `url('assets/fonts/${file}') format('truetype')`, { style: 'normal', weight });
                document.fonts.add(face);
                fontLoads.push(face.load());
            } catch (e) {
                console.warn('bundled font registration failed:', file, e);
            }
        }
    }
    const fontPreload = Promise.all(fontLoads).catch(() => { /* missing fonts fall back silently */ });
    const syncReducedMotionBody = bindReducedMotionBodyClass(
        typeof ZTermReducedMotion !== 'undefined' ? ZTermReducedMotion : null
    );
    // Fetch the live Windows animation preference in parallel with font preload
    // so the very first terminal frame uses the authoritative native gate even
    // if WebView2 cached prefers-reduced-motion: reduce during a remote session.
    // Bounded wait guarantees an unavailable IPC never blocks TabManager.init().
    const reducedMotionReady = (() => {
        if (typeof ZTermReducedMotion === 'undefined' || !ZTermReducedMotion || typeof ZTermReducedMotion.start !== 'function') {
            return Promise.resolve();
        }
        let timer = null;
        return Promise.race([
            Promise.resolve().then(() => ZTermReducedMotion.start()).catch(() => {}),
            new Promise(resolve => { timer = setTimeout(resolve, 500); }),
        ]).finally(() => { if (timer !== null) clearTimeout(timer); });
    })();
    // The data directory is resolved by the main process (release builds default to the account's Local AppData; a user-defined pointer is supported)
    try {
        const info = await ipcRenderer.invoke('get-data-dir-info');
        if (info && info.current) CONFIG_FILE = path.join(info.current, 'config.json');
    } catch(e) {}
    await loadSettings();
    loadQuickCommands();
    loadHighlightRules();
    applyAccentColor(_settingsConfig.accentColor || '#61afef');
    applyTerminalScheme();
    applyUiFont();
    // Top-bar menu shortcut hints must reflect user customization: fill them right after loadSettings
    if (typeof updateMenuShortcuts === 'function') updateMenuShortcuts();
    const _winEl = document.querySelector('.window');
    if (_winEl && _settingsConfig.animations === false) {
        _winEl.classList.add('no-animations');
        // The splash lives outside .window, so sibling selectors cannot reach it: mirror the anchor onto body (app.css depends on it)
        document.body.classList.add('no-animations');
    }
    // The font preload and initial native reduced-motion query must land before
    // the first terminal opens and draws; everything above does not create terminals.
    await Promise.all([fontPreload, reducedMotionReady]);
    syncReducedMotionBody();
    TabManager.init();
    startSplashLoader();
    armSplashHide();
})();
