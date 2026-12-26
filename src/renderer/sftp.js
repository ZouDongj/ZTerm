// ZTerm - SFTP panel + transfer manager + drag-and-drop upload

// Canonicalize an absolute remote path for upload-conflict comparisons:
// collapse duplicate slashes, drop '.' segments, resolve '..' lexically
// (never above the root) and strip the trailing slash ('/' itself stays '/').
// This is a conservative conflict heuristic, never a mutation path: remote
// symlinks can make lexically equal strings resolve to different directories.
// Case is preserved — remote filesystems may be case-sensitive. Non-absolute
// or non-string input is returned unchanged so exotic pass-through values
// keep their existing comparison semantics.
function normalizeRemotePath(p) {
    if (typeof p !== 'string' || p === '' || p[0] !== '/') return p;
    const segs = [];
    for (const seg of p.split('/')) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') { if (segs.length) segs.pop(); continue; }
        segs.push(seg);
    }
    return segs.length ? '/' + segs.join('/') : '/';
}

// Breadcrumb root crumb: a filled hard drive marks the remote filesystem root
// (the click-to-root affordance). It is the only leading glyph on the row —
// the pathbar no longer carries a separate icon — so the row reads as one
// inline line: drive, then chevron-separated directory segments.
const SFTP_ROOT_ICON = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" stroke="none"><path d="M13.85 7.85 11.9 3.73v-.01A1.2 1.2 0 0 0 10.75 3h-5.5a1.2 1.2 0 0 0-1.13.72L2.15 7.86Q2 8.16 2 8.5v2A1.5 1.5 0 0 0 3.5 12h9a1.5 1.5 0 0 0 1.5-1.5v-2q0-.33-.15-.65M5.25 4h5.5a.24.24 0 0 1 .23.14L12.34 7H3.66l1.36-2.86A.24.24 0 0 1 5.25 4M13 10.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-2a.5.5 0 0 1 .5-.5h9a.5.5 0 0 1 .5.5zm-1-1a.5.5 0 1 1-1 0 .5.5 0 0 1 1 0"/></svg>';

// Exact messages emitted by zterm.rs open_sftp_channel_classified and
// sftp_open_message(SftpOpenStage::Subsystem, ...). Checked only on invoke
// rejections (SftpOpOutcome::NoChannel) so channel limits, handshake failures,
// missing sessions, and directory-op JSON errors never match. Only an explicit
// server refusal warrants the OpenSSH config-reload + reconnect UI; 10s
// subsystem send/reply timeouts share the Subsystem prefix in Rust but reflect
// a stalled/unresponsive channel rather than a disabled subsystem.
const SFTP_SUBSYSTEM_ERROR_PREFIX = 'SFTP subsystem not enabled on the server:';
const SFTP_SUBSYSTEM_REJECTED_DETAIL = 'the server rejected the "sftp" subsystem request';
const SFTP_SUBSYSTEM_REJECTED_MESSAGE = `${SFTP_SUBSYSTEM_ERROR_PREFIX} ${SFTP_SUBSYSTEM_REJECTED_DETAIL}`;
const SFTP_SUBSYSTEM_TIMEOUT_MESSAGES = new Set([
    `${SFTP_SUBSYSTEM_ERROR_PREFIX} could not send the subsystem request within 10s`,
    `${SFTP_SUBSYSTEM_ERROR_PREFIX} no reply to the subsystem request within 10s`,
]);
const SFTP_SUBSYSTEM_UNAVAILABLE_TOAST = '服务器未启用 SFTP 子系统；若刚开启配置，当前 SSH 会话不会热加载，请重连 SSH';
const SFTP_UNRESPONSIVE_MESSAGE = 'SFTP 无响应';
const SFTP_RECONNECT_CONFIG_REASON = '服务器修改 SFTP 配置后，需要新连接才能生效。';

// ── SFTP Panel ──
// Fit suppression while the dock's open/close width animation runs (180ms CSS
// transition; the flag drops at ~220ms when one settle pass refits). Same
// convention as split.js's _windowResizing: the ResizeObserver guards in
// terminal.js/tabs.js read it to skip per-frame fits. Declared with var so
// test harnesses that predeclare it (renderer-vm) can co-load this script.
var _sftpAnimating = false;
// True while the dock's width handle holds pointer capture: the drag owns the
// suppression flag from pointerdown to pointerup, so a dock animation timer
// firing mid-drag must not lift the suppression or run the settle.
var _sftpResizing = false;

const SFTP = {
    _tabId: null,      // main-process tabId of the current SSH connection (the pty/ssh tabId)
    _path: '/',        // current remote path
    _files: [],        // file list of the current directory
    _listed: false,    // whether the current panel binding has a valid rendered listing (reset on open)
    _reqSeq: 0,        // request sequence number: async response ownership check (prevents stale responses after fast tab switches)
    _viewReq: null,    // identity {seq,epoch} of the LATEST unsettled view request (open/navigate) of the current binding; the view is loading while this is set. Superseded requests of the same binding no longer count: only the latest request owns the loading state
    _viewEpoch: 0,     // panel-binding generation: open()/close() bump it, so an obsolete request's finally block cannot touch the loading identity
    _refreshInFlight: null,  // identity {epoch} of the upload-refresh run that owns the coalescing slot; only that run's own finally may clear/drain it (a stale finally cannot touch a successor view)
    _refreshQueued: null,    // owner {tabId,path} owed one coalesced follow-up refresh once the current binding's in-flight refresh settles
    _editingPath: false, // breadcrumb path edit in progress (a cwd follow must not destroy it)
    _crumbRO: null,    // ResizeObserver refitting the breadcrumb collapse on dock width changes (created once)
    _crumbWidth: null, // breadcrumb box width at the last fit, dedupes observer callbacks
    _saveDialogOpen: false, // a save dialog is up: re-entrant download() calls return early
    _mkdir: null,      // inline mkdir edit state {tabId, base, ready, moving, row} while its input row is open
    _renaming: null,   // inline rename edit state {snap, input, done} while a row name is being edited (cancelled safely on any rebuild/rebind)
    _sessionDead: false, // the bound session died mid-panel: navigations are refused until a fresh open() rebinds
    _pinned: {},       // backend session id -> boolean, per-session pin state
    _pinnedPath: {},   // backend session id -> path, per-session pinned path
    _openTabs: new Set(), // FRONTEND tab ids (TabManager tab id, not the backend session id — a tab can hold several sessions via split, and reconnect changes the backend id) where the user opened the dock. Per-tab open state: switching to a tab that never opened SFTP shows no dock.
    _lastPath: {},     // backend session id -> last directory the panel successfully listed for it; rebind restore priority: pin > last path > fresh sftp-open. Explicit close keeps it (reopen resumes); tab close / session teardown clears it.
    _reconnectRestore: {}, // backend session id -> pre-disconnect directory pending reconnect restore (one-shot fallback to sftp-open if the directory fails to list after reconnect)
    _suppressInitialCwd: new Set(), // backend session ids restoring a pre-disconnect directory that consume the newly spawned login shell's first startup OSC 7 ($HOME) report once
    _cwdFollowUnavailable: new Set(), // backend session ids whose RC cwd-follow wrapper failed to prepare (no startup OSC 7 will arrive)
    _startDirApplied: new Set(), // backend session ids where the remote shell wrapper applied startDir directly (panel follows OSC 7 instead of panel-only restore unless pinned)

    _isValidRemotePath(path) {
        return typeof path === 'string' && path.length > 0 && path[0] === '/';
    },

    // Locate the frontend tab/pane wrapper that currently owns a backend session id.
    // Matches _findSessionOwner in ipc.js: a split tab's own tabId is
    // structurally null, so panes are searched whenever splitRoot is set.
    _findSessionOwner(sessionId) {
        if (!sessionId || typeof TabManager === 'undefined' || !Array.isArray(TabManager.tabs)) return null;
        if (typeof _findSessionOwner === 'function') {
            const found = _findSessionOwner(sessionId, null);
            return found ? { tab: found.tab, pane: found.pane || null, owner: found.pane || found.tab } : null;
        }
        for (const tab of TabManager.tabs) {
            if (tab.splitRoot) {
                const pane = getAllPanes(tab).find(p => p.tabId === sessionId);
                if (pane) return { tab, pane, owner: pane };
            } else if (tab.tabId === sessionId) {
                return { tab, pane: null, owner: tab };
            }
        }
        return null;
    },

    // Stable endpoint fingerprint for an SSH wrapper so a directory remembered
    // on one host/user/port/profile never leaks if the wrapper switches target.
    // ADR-0004: when a pane is present, read strictly from the pane's own
    // _ssh* fields and never fall back to the container tab's fields.
    _sessionEndpoint(tab, pane) {
        if (!tab && !pane) return '';
        if (pane) {
            const host = pane._sshHost || '';
            const port = pane._sshPort || 22;
            const user = pane._sshUser || '';
            const profileId = pane._sshProfileId || '';
            return `${profileId}|${user}@${host}:${port}`;
        }
        const host = tab.host || '';
        const port = tab.port || 22;
        const user = tab.user || '';
        const profileId = tab.sshProfileId || '';
        return `${profileId}|${user}@${host}:${port}`;
    },

    // Record the terminal shell's latest reported directory onto the owning
    // tab or split pane independently of SFTP pin state or panel open state.
    _recordTerminalCwd(sessionId, path, ownerInfo) {
        if (!sessionId || !this._isValidRemotePath(path)) return;
        const info = ownerInfo || this._findSessionOwner(sessionId);
        if (!info || !info.owner || info.owner.type === 'local' || info.tab.type === 'settings') return;
        info.owner._termLastCwd = {
            path,
            endpoint: this._sessionEndpoint(info.tab, info.pane),
            sessionId,
        };
    },

    // Record a committed remote directory for a live backend session and mirror
    // it onto the owning frontend wrapper so it survives disconnect -> reconnect
    // across backend session id replacement.
    _recordSessionPath(sessionId, path, ownerInfo) {
        if (!sessionId || !this._isValidRemotePath(path)) return;
        this._lastPath[sessionId] = path;
        const info = ownerInfo || this._findSessionOwner(sessionId);
        if (!info || !info.owner || info.owner.type === 'local' || info.tab.type === 'settings') return;
        info.owner._sftpLastCwd = {
            path,
            endpoint: this._sessionEndpoint(info.tab, info.pane),
            sessionId,
            pinned: this._isPinned(sessionId),
        };
    },

    _clearOwnerReconnectPath(owner, expectedPath) {
        if (!owner || !owner._sftpLastCwd) return;
        if (expectedPath === undefined || owner._sftpLastCwd.path === expectedPath) {
            delete owner._sftpLastCwd;
        }
    },

    // Snapshot a session's committed directory (pin or last listed path) onto
    // its frontend wrapper before disconnect/reconnect clears the dying backend
    // id's map entries. Never reads the uninitialized '/' placeholder.
    _snapshotForReconnect(sessionId) {
        if (!sessionId) return;
        const info = this._findSessionOwner(sessionId);
        if (!info || !info.owner || info.owner.type === 'local' || info.tab.type === 'settings') return;
        const pinned = this._isPinned(sessionId);
        const path = (pinned && this._isValidRemotePath(this._pinnedPath[sessionId]))
            ? this._pinnedPath[sessionId]
            : (this._isValidRemotePath(this._lastPath[sessionId]) ? this._lastPath[sessionId] : null);
        if (path) {
            info.owner._sftpLastCwd = {
                path,
                endpoint: this._sessionEndpoint(info.tab, info.pane),
                sessionId,
                pinned,
            };
        }
    },

    // Record that the cwd-follow RC wrapper could not be prepared for this
    // session (emitted before ssh-connected): no startup OSC 7 report will
    // arrive, so initial-cwd suppression must not be armed for it.
    markCwdFollowUnavailable(sessionId) {
        if (!sessionId) return;
        this._cwdFollowUnavailable.add(sessionId);
        this._suppressInitialCwd.delete(sessionId);
    },

    // Disarm initial-startup OSC 7 suppression once the user submits an
    // interactive command (\r or \n) to that session so shells without startup
    // OSC 7 never lose their first genuine `cd` report.
    noteTerminalInput(sessionId, data) {
        if (!sessionId || typeof data !== 'string') return;
        if (data.indexOf('\r') !== -1 || data.indexOf('\n') !== -1) {
            this._suppressInitialCwd.delete(sessionId);
        }
    },

    // Prime a newly connected SSH backend session with its wrapper's preserved
    // pre-disconnect directory when the wrapper reconnected to the same SSH
    // endpoint, and arm one-shot suppression for the fresh login shell's
    // startup OSC 7 ($HOME) report when applicable. When the backend wrapper
    // already applied startDir (`opts.startDirApplied === true`) and the panel
    // was not pinned, skip panel-only restore and initial-cwd suppression so
    // the panel follows the terminal shell's landed directory via OSC 7.
    onSessionConnected(tab, pane, sessionId, opts) {
        if (!tab || !sessionId) return;
        const owner = pane || tab;
        const startDirApplied = !!(opts && opts.startDirApplied);
        if (owner.type === 'local' || tab.type === 'settings') {
            delete owner._sftpLastCwd;
            delete owner._termLastCwd;
            return;
        }
        const endpoint = this._sessionEndpoint(tab, pane);
        if (owner._termLastCwd && owner._termLastCwd.endpoint !== endpoint) {
            delete owner._termLastCwd;
        }
        if (startDirApplied) {
            this._startDirApplied.add(sessionId);
        }
        const saved = owner._sftpLastCwd;
        if (!saved || !this._isValidRemotePath(saved.path)) return;
        if (saved.endpoint !== endpoint) {
            delete owner._sftpLastCwd;
            return;
        }
        if (saved.sessionId === sessionId) return;
        if (startDirApplied && !saved.pinned) {
            this._suppressInitialCwd.delete(sessionId);
            delete this._reconnectRestore[sessionId];
            return;
        }
        this._lastPath[sessionId] = saved.path;
        this._reconnectRestore[sessionId] = saved.path;
        if (!saved.pinned && !this._cwdFollowUnavailable.has(sessionId)) {
            this._suppressInitialCwd.add(sessionId);
        }
        if (saved.pinned) {
            this._pinned[sessionId] = true;
            this._pinnedPath[sessionId] = saved.path;
        }
    },

    togglePin() {
        const tabId = this._tabId;
        if (!tabId || this._sessionDead) return;
        const enabling = !this._pinned[tabId];
        if (enabling) {
            // Never pin the uninitialized '/' placeholder before a real
            // listing or committed session directory exists.
            const committedPath = this._listed ? this._path : this._lastPath[tabId];
            if (!this._isValidRemotePath(committedPath)) return;
            this._pinned[tabId] = true;
            this._pinnedPath[tabId] = committedPath;
        } else {
            this._pinned[tabId] = false;
            delete this._pinnedPath[tabId];
            this._suppressInitialCwd.delete(tabId);
        }
        const btn = document.getElementById('sftp-pin-btn');
        if (btn) btn.classList.toggle('pinned', !!this._pinned[tabId]);
        const info = this._findSessionOwner(tabId);
        if (info && info.owner.type !== 'local' && info.tab.type !== 'settings') {
            const committedPath = this._listed ? this._path : this._lastPath[tabId];
            if (this._isValidRemotePath(committedPath)) {
                info.owner._sftpLastCwd = {
                    path: committedPath,
                    endpoint: this._sessionEndpoint(info.tab, info.pane),
                    sessionId: tabId,
                    pinned: !!this._pinned[tabId],
                };
            }
        }
    },

    _isPinned(tabId) {
        return !!this._pinned[tabId];
    },

    // User-open on the ACTIVE frontend tab: the tab joins the open set (its
    // dock will show whenever it is active with a connected SSH focus), then
    // the given backend session is bound and shown. Passing an explicit
    // backend id (rather than re-deriving the target) keeps the toggle, the
    // menu action and the E2E drivers on one path.
    async open(tabId) {
        const active = TabManager.getActive();
        if (active) this._openTabs.add(active.id);
        await this._bind(tabId);
    },

    // Bind + show the dock for one backend session (idempotent rebind used by
    // open() and updateTarget; never touches the per-tab open set). Restore
    // priority: this session's pin > this session's remembered directory >
    // fresh sftp-open at the remote home.
    async _bind(tabId, opts) {
        const background = !!(opts && opts.refresh);
        const immediate = !!(opts && opts.immediate);
        const held = background ? this._holdMkdirRow() : null;
        // tabId here is the main-process tabId, not TabManager's tab id
        this._tabId = tabId;
        // set connection info — pane-aware: a split tab's own tabId is
        // structurally null (the session lives on its panes), so the pane
        // holding this backend id names the connection (same lookup order as
        // _findSessionOwner in ipc.js).
        const ownerInfo = this._findSessionOwner(tabId);
        const sessionName = ownerInfo
            ? (ownerInfo.pane ? (ownerInfo.pane.name || ownerInfo.tab.name || '') : (ownerInfo.tab.name || ''))
            : null;
        const connEl = document.getElementById('sftp-conn');
        if (connEl && sessionName !== null) connEl.textContent = sessionName;
        // Hydrate reconnect restoration if a new backend id landed on this
        // wrapper without routing through ipc.js's ssh-connected hook.
        if (ownerInfo && !this._lastPath[tabId] && !this._reconnectRestore[tabId] && !this._startDirApplied.has(tabId)) {
            this.onSessionConnected(ownerInfo.tab, ownerInfo.pane, tabId);
        }
        // always show the loading state first, then fetch the file list; reset ALL
        // session-bound listing state before the first await so a later failure can
        // never render the previous session's rows into this panel
        this._path = '/';
        this._files = [];
        this._listed = false;
        this._sessionDead = false;
        this._editingPath = false;
        this._mkdir = held;
        // A fresh binding starts a new request generation: in-flight requests of
        // the previous binding (even of this same backend after close/reopen) no
        // longer count as loads of this view and cannot re-arm its refreshes.
        // Retiring the refresh slot also disowns the previous binding's running
        // refresh: its finally can no longer clear or drain anything here.
        this._viewEpoch++;
        this._viewReq = null;
        this._refreshQueued = null;
        this._refreshInFlight = null;
        document.getElementById('sftp-breadcrumb').innerHTML = `<span class="seg seg-root" title="/" aria-label="根目录">${SFTP_ROOT_ICON}</span>`;
        const body = document.getElementById('sftp-body');
        body.innerHTML = '<div class="sftp-empty">加载中…</div>';
        this._restoreMkdirRow(held, body);
        // Non-modal dock: the terminal keeps the keyboard focus while the
        // panel is open (no focus move on open; close() still refocuses).
        this._setDockVisible(true, immediate ? { immediate: true } : undefined);
        this._syncToggleBtn();
        // restore this tab's pin state onto the button
        const pinBtn = document.getElementById('sftp-pin-btn');
        if (pinBtn) pinBtn.classList.toggle('pinned', this._isPinned(tabId));
        const reconnectTarget = this._reconnectRestore[tabId];
        // if this tab is pinned, navigate straight to the pinned directory
        if (this._isPinned(tabId) && this._pinnedPath[tabId]) {
            const navOpts = reconnectTarget
                ? { restore: true, reconnectRestore: true, refresh: background }
                : (background ? { refresh: true } : undefined);
            await this.navigate(this._pinnedPath[tabId], navOpts);
            return;
        }
        // Resume the session's remembered directory. Memory is written only
        // on listing success (or a live shell cwd report), so it is always a
        // real directory and a suspend landing mid-restore cannot corrupt it.
        // A same-session restore failure drops the record so the next open goes
        // fresh; a reconnect restore failure falls back immediately to sftp-open.
        if (this._lastPath[tabId]) {
            await this.navigate(this._lastPath[tabId], {
                restore: true,
                reconnectRestore: !!reconnectTarget,
                refresh: background,
            });
            return;
        }
        await this._openDefault(tabId, { refresh: background });
    },

    // Open the session's default remote directory (tracked cwd or remote home)
    // via sftp-open. Shared by fresh binds and reconnect-restore fallbacks.
    async _openDefault(tabId, opts) {
        const background = !!(opts && opts.refresh);
        // Request sequence + ownership check: the user may switch tabs or close
        // the panel meanwhile; a stale response must not overwrite the current panel state
        const myTab = tabId;
        const seq = ++SFTP._reqSeq;
        const req = { seq, epoch: this._viewEpoch, user: !background };
        this._viewReq = req;
        try {
            let result;
            try {
                result = await ipcRenderer.invoke('sftp-open', { tabId });
            } catch (e) {
                // Rust returns Err (invoke rejects) when the session is missing/disconnected; do not leave an unhandled rejection.
                // The ownership check applies to failures and to hidden panels
                // alike: the dock may have been closed or suspended while the
                // request was in flight (isOpen gates both), so a request whose
                // panel is no longer visible must not surface its obsolete error.
                if (seq !== SFTP._reqSeq || this._tabId !== myTab || !SFTP.isOpen) return;
                const errMsg = this._errorMessage(e, '会话不可用');
                if (!this._sessionDead && this._isSubsystemRefusal(errMsg) && this._resolveLiveSshOwner(myTab)) {
                    showToast(SFTP_SUBSYSTEM_UNAVAILABLE_TOAST, true);
                    this._renderSubsystemError(myTab, this._viewEpoch, seq);
                    return;
                }
                if (!this._sessionDead && this._isSubsystemTimeout(errMsg)) {
                    showToast(SFTP_UNRESPONSIVE_MESSAGE, true);
                    document.getElementById('sftp-body').innerHTML = `<div class="sftp-empty">${SFTP_UNRESPONSIVE_MESSAGE}</div>`;
                    return;
                }
                showToast('无法打开 SFTP: ' + errMsg, true);
                document.getElementById('sftp-body').innerHTML = '<div class="sftp-empty">加载失败</div>';
                return;
            }
            if (seq !== SFTP._reqSeq || this._tabId !== myTab || !SFTP.isOpen) return;
            const { path: homePath, files, error } = result;
            if (error) {
                showToast(error, true);
                document.getElementById('sftp-body').innerHTML = '<div class="sftp-empty">加载失败</div>';
                return;
            }
            this._path = homePath || '/';
            delete this._reconnectRestore[myTab];
            this._recordSessionPath(myTab, this._path);
            this._files = (files || []).sort((a, b) => {
                if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                return a.name.localeCompare(b.name);
            });
            this._listed = true;
            this._renderListing(background);
        } finally {
            // Only the latest request of the current binding owns the loading
            // state; a superseded or retired request's finally touches nothing.
            if (this._viewReq === req) this._viewReq = null;
        }
    },

    // One-shot fallback when a reconnect-restored directory no longer exists or
    // fails to list: clear the stale reconnect target before calling sftp-open
    // so recovery lands cleanly on the default directory with no error loop.
    async _fallbackReconnectRestore(tabId, failedPath, opts) {
        delete this._lastPath[tabId];
        delete this._reconnectRestore[tabId];
        this._suppressInitialCwd.delete(tabId);
        if (this._pinned[tabId]) {
            delete this._pinned[tabId];
            delete this._pinnedPath[tabId];
            const pinBtn = document.getElementById('sftp-pin-btn');
            if (pinBtn && this._tabId === tabId) pinBtn.classList.remove('pinned');
        }
        const info = this._findSessionOwner(tabId);
        if (info) this._clearOwnerReconnectPath(info.owner, failedPath);
        await this._openDefault(tabId, opts);
    },

    // User close for the ACTIVE frontend tab: that tab alone leaves the open
    // set (other tabs' docks and memories are untouched), the dock hides and
    // the binding drops. The per-session directory memory deliberately
    // SURVIVES an explicit close — reopening resumes where the user left off
    // (tab close / session teardown clear it instead).
    close() {
        const active = TabManager.getActive();
        if (active) this._openTabs.delete(active.id);
        this._teardownDockView();
    },

    // Teardown close for one NAMED (possibly BACKGROUND) frontend tab whose
    // sessions are going away (tab close, dead-shell reset). The caller
    // (_closeSftpForSessions) only invokes this when the dock's binding
    // points at one of that tab's sessions, so the visual teardown below is
    // always owed; the open-set removal names the DYING tab — close()'s
    // active-tab guess would wipe the ACTIVE tab's open state whenever a
    // suspended dock still carries a background tab's binding.
    closeForTab(tabId, opts) {
        this._openTabs.delete(tabId);
        this._teardownDockView(opts);
    },

    // Shared visual/state teardown of the dock view: hide, unbind, retire the
    // request generation and hand the keyboard back to the active terminal.
    _teardownDockView(opts) {
        this._setDockVisible(false, opts && opts.immediate ? { immediate: true } : undefined);
        this._tabId = null;
        // The binding is gone: retire its request generation so no in-flight
        // open/navigate of the old view can touch the loading identity or re-arm
        // a deferred refresh, and disown the old view's running refresh so its
        // finally cannot clear/drain a successor view's slot; the next open()
        // starts from a clean slate.
        this._viewEpoch++;
        this._viewReq = null;
        this._refreshQueued = null;
        this._refreshInFlight = null;
        this._syncToggleBtn();
        // Refocus terminal after closing SFTP panel
        const tab = TabManager.getActive();
        if (tab) {
            if (tab.splitRoot) {
                const focused = getAllPanes(tab).find(p => p.focused);
                if (focused && focused.term) setTimeout(() => {
                    // Fire-time liveness check (openToken convention): a pane
                    // close or reconnect inside the delay nulls or disposes
                    // the terminal; focusing through the scheduling-time
                    // guard would throw.
                    const term = focused.term;
                    if (!term) return;
                    try { term.focus(); } catch (e) {}
                }, 50);
            } else if (tab.term) {
                setTimeout(() => {
                    // Same fire-time liveness check for the non-split tab.
                    const term = tab.term;
                    if (!term) return;
                    try { term.focus(); } catch (e) {}
                }, 50);
            }
        }
    },

    get isOpen() {
        return document.getElementById('overlay-sftp').classList.contains('open');
    },

    // Dock visibility model (per-tab open state): the dock is shown only on a
    // frontend tab the user explicitly opened SFTP on (_openTabs) AND only
    // while that tab's focused pane is a CONNECTED SSH session — focusing a
    // local pane, the settings tab or a dead SSH session suspends the dock
    // (visual hide only) until a connected SSH focus returns. Switching to a
    // tab that never opened SFTP shows no dock at all.
    currentTargetTabId() {
        const tab = TabManager.getActive();
        if (!tab || tab.type === 'settings') return null;
        if (tab.splitRoot) {
            const panes = getAllPanes(tab);
            const target = panes.find(p => p.focused) || panes[0];
            // connected !== false keeps an undefined (not-yet-flipped) flag
            // usable — same tri-state read as the disconnect-reason listener.
            return (target && target.type === 'ssh' && target.tabId && target.connected !== false) ? target.tabId : null;
        }
        return (tab.type === 'ssh' && tab.tabId && tab.connected !== false) ? tab.tabId : null;
    },

    toggleFromBar() {
        const t = this.currentTargetTabId();
        if (!t) return;
        if (this.isOpen && this._tabId === t) this.close();
        else this.open(t);
    },

    // Re-evaluate the bar-button visibility and the dock binding after focus /
    // tab / connection changes. Pure REFLECTION of state, never an auto-open:
    // the dock shows iff the ACTIVE frontend tab is in the open set AND the
    // focused pane resolves to a connected SSH session; anything else hides
    // the dock (visual only — no tab's open state or memory is discarded).
    // Cheap early-outs keep hot paths (pane drag rebuilds) free of rebinds.
    updateTarget(opts) {
        const immediate = !!(opts && opts.immediate);
        const t = this.currentTargetTabId();
        this._syncToggleBtn();
        const active = TabManager.getActive();
        if (!active || !this._openTabs.has(active.id) || !t) {
            if (this.isOpen) this._suspend(immediate ? { immediate: true } : undefined);
            else if (immediate) this._cancelRunningDockAnim();
            return;
        }
        if (this.isOpen && this._tabId === t) {
            if (immediate) this._cancelRunningDockAnim();
            return;
        }
        this._bind(t, immediate ? { immediate: true } : undefined);
    },

    _syncToggleBtn() {
        const btn = document.getElementById('sftp-toggle-btn');
        if (!btn) return;
        const t = this.currentTargetTabId();
        btn.classList.toggle('visible', !!t);
        btn.classList.toggle('on', this.isOpen && this._tabId === t);
    },

    // Visual hide without touching any tab's open state or any session's
    // directory memory: retire the view generation so in-flight responses of
    // the hidden view are dropped, then rebind fresh on the next updateTarget
    // with an eligible target (the restore re-reads pin/_lastPath, which are
    // recorded at listing success and so never need a suspend-time snapshot).
    // Deliberate contract: a teardown of the bound session never routes
    // through here — tab close clears the tab's open state (forgetTabState),
    // reconnect detaches the dying backend while preserving open state and
    // directory memory (prepareReconnect), and pane close keeps open state
    // and lets updateTarget rebind (forgetSession) — a hidden view can never
    // resurrect over a destroyed session.
    _suspend(opts) {
        this._setDockVisible(false, opts && opts.immediate ? { immediate: true } : undefined);
        this._viewEpoch++;
        this._viewReq = null;
        this._refreshQueued = null;
        this._refreshInFlight = null;
        this._syncToggleBtn();
    },

    // Dock visibility = the element's legacy .open class (isOpen semantics and
    // E2E probes keep working) plus the .main inset classes that shrink the
    // terminal area. Animation bookkeeping suppresses observer fits for the
    // 180ms reveal transition and settles once afterwards; the observers read
    // _sftpAnimating directly — no borrowing of TabManager._layoutAnimating, so
    // a dock timer can never lift a split render's own suppression. A missing
    // #main-area (minimal test fixtures) still toggles the dock class alone.
    // opts.immediate (tab switch / tab close) snaps the dock state without
    // starting a width transition or predictive resize so a tab that already
    // owns its dock state never transiently re-wraps its terminal.
    _setDockVisible(v, opts) {
        const dock = document.getElementById('overlay-sftp');
        if (!dock) return;
        dock.setAttribute('aria-hidden', String(!v));
        const main = document.getElementById('main-area');
        const immediate = !!(opts && opts.immediate);
        const animating = !!(main && (main.classList.contains('sftp-animating') || this._dockAnimTimer));
        const sameState = dock.classList.contains('open') === v
            && (!main || main.classList.contains('sftp-open') === v);
        // Repeated call targeting the same dock state (close after suspend,
        // pane-to-pane rebind mid-animation, refresh): never re-run predictive
        // resize (which would double-apply the delta). An immediate tab switch
        // still cancels any lingering dock animation from the outgoing tab.
        if (sameState) {
            if (immediate && animating) this._cancelDockAnim();
            return;
        }
        dock.classList.toggle('open', v);
        if (!main) return;
        const noAnim = typeof _settingsConfig !== 'undefined' && _settingsConfig && _settingsConfig.animations === false;
        if (immediate || noAnim) {
            if (animating) this._cancelDockAnim();
            main.classList.toggle('sftp-open', v);
            if (noAnim && !immediate) {
                // With animations disabled (.window.no-animations disables CSS
                // transitions), the layout snaps immediately: fit synchronously
                // when wired, else fall back to target-width prediction, and
                // keep the backend settle report.
                const tab = (typeof TabManager !== 'undefined') ? TabManager.getActive() : null;
                if (!this._tryFitActiveTabImmediate(tab)) this._predictiveTermResize(main, v);
                if (tab && !_sftpResizing && typeof _scheduleSettleResize === 'function') _scheduleSettleResize(tab);
            }
            return;
        }
        // The transition-enabling class must land BEFORE the property change:
        // _predictiveTermResize below forces a synchronous layout (element
        // rects), and if sftp-open is already applied at that point the wrap
        // right/split-root width snap to their final values with no
        // transition defined yet — the reveal animation dies.
        main.classList.add('sftp-animating');
        main.classList.toggle('sftp-open', v);
        // Move the terminal re-grid to the START of the reveal animation:
        // the 180ms width transition keeps observer fits suppressed, so
        // without this the refit lands only in the post-animation settle
        // (~540ms after the click) — a full canvas re-grid + reflow +
        // backend redraw arriving half a second after the panel settled
        // reads as a flicker.
        this._predictiveTermResize(main, v);
        clearTimeout(this._dockAnimTimer);
        _sftpAnimating = true;
        this._dockAnimTimer = setTimeout(() => {
            this._dockAnimTimer = null;
            main.classList.remove('sftp-animating');
            // A width drag that started mid-animation owns the flag now: its
            // pointerup performs the final clear + settle.
            if (_sftpResizing) return;
            _sftpAnimating = false;
            const tab = (typeof TabManager !== 'undefined') ? TabManager.getActive() : null;
            if (tab && typeof _scheduleSettleResize === 'function') _scheduleSettleResize(tab);
        }, 220);
    },

    // Fit the active tab synchronously when its terminal(s) have a live
    // fitAddon and non-zero container size (used for manual toggles when
    // animations are disabled). Returns false when no fittable terminal exists
    // so callers can fall back to predictive sizing.
    _tryFitActiveTabImmediate(tab) {
        if (!tab || tab.type === 'settings') return true;
        if (typeof _fitActiveTabSync !== 'function') return false;
        let hasFittable = false;
        if (tab.splitRoot) {
            hasFittable = getAllPanes(tab).some(p => {
                if (!p.term || !p.fitAddon) return false;
                const body = document.getElementById('pane-body_' + p.id);
                return !!(body && body.clientWidth > 0 && body.clientHeight > 0);
            });
        } else if (tab.term && tab.fitAddon) {
            const parent = tab.term.element ? tab.term.element.parentElement : null;
            hasFittable = !!(parent && parent.clientWidth > 0 && parent.clientHeight > 0);
        }
        if (!hasFittable) return false;
        _fitActiveTabSync();
        return true;
    },

    // Predictive terminal re-grid at the START of the dock open/close
    // animation. The wrap/split-root width transition (180ms) keeps the
    // ResizeObserver fits suppressed (_sftpAnimating), so the exact fit
    // would otherwise only happen in the settle pass ~540ms after the click
    // (the flicker this avoids). When container geometry is present, derive
    // the idempotent absolute column count from the final target width so a
    // terminal already at that width never double-shrinks or double-widens;
    // minimal fixtures without wrap/body DOM fall back to the delta estimate.
    // The post-animation settle fit still runs as the authoritative net.
    _predictiveTermResize(main, opening) {
        try {
            if (typeof TabManager === 'undefined') return;
            const tab = TabManager.getActive();
            if (!tab || tab.type === 'settings') return;
            // Dock total width = panel + its 12px gutter, mirroring the
            // .sftp-dock / .main.sftp-open rules in app.css:
            // min(--sftp-width, mainW - 240px) + 12px.
            const mainW = main.getBoundingClientRect().width;
            if (!(mainW > 0)) return;
            const cssW = parseFloat(main.style.getPropertyValue('--sftp-width')) || 320;
            const delta = Math.max(0, Math.min(cssW, mainW - 240) + 12);
            if (delta <= 0) return;
            const targetMainW = opening ? Math.max(0, mainW - delta) : mainW;
            const sign = opening ? -1 : 1;
            const resolveCellW = (term) => {
                const coreCellW = term._core && term._core._renderService && term._core._renderService.dimensions
                    && term._core._renderService.dimensions.css && term._core._renderService.dimensions.css.cell
                    ? term._core._renderService.dimensions.css.cell.width : 0;
                if (Number.isFinite(coreCellW) && coreCellW > 0) return coreCellW;
                const canvas = term.element && typeof term.element.querySelector === 'function'
                    ? term.element.querySelector('canvas') : null;
                if (!canvas) return 0;
                const w = canvas.getBoundingClientRect().width / term.cols;
                return (Number.isFinite(w) && w > 0) ? w : 0;
            };
            const targetColsFromWidth = (term, targetParentW, cellW) => {
                let termPadH = 0;
                if (term.element && typeof getComputedStyle === 'function') {
                    const ts = getComputedStyle(term.element);
                    if (ts && typeof ts.getPropertyValue === 'function') {
                        termPadH = (parseInt(ts.getPropertyValue('padding-left'), 10) || 0)
                            + (parseInt(ts.getPropertyValue('padding-right'), 10) || 0);
                    }
                }
                // Mirror FitAddon.proposeDimensions() scrollbar reserve.
                const scrollBarW = (term.options && term.options.scrollback === 0)
                    ? 0
                    : ((term.options && term.options.overviewRuler && term.options.overviewRuler.width) || 14);
                const availW = Math.max(0, Math.floor(targetParentW) - termPadH - scrollBarW);
                return Math.max(2, Math.floor(availW / cellW));
            };
            const resizeOne = (term, outerW, innerW, rootW) => {
                if (!term || term._ztermReplayPending || !(term.cols > 0) || !term.rows) return;
                const cellW = resolveCellW(term);
                if (!(cellW > 0)) return;
                let cols;
                if (outerW > 0 && innerW > 0) {
                    const chromeW = Math.max(0, outerW - innerW);
                    const targetOuterW = rootW > 0 ? (targetMainW * outerW / rootW) : targetMainW;
                    cols = targetColsFromWidth(term, Math.max(0, targetOuterW - chromeW), cellW);
                } else {
                    // Fallback for minimal fixtures that omit wrap/body DOM:
                    // split panes absorb their proportional share of the delta.
                    const paneDelta = rootW > 0 && outerW > 0 ? outerW * delta / rootW : delta;
                    cols = Math.max(2, term.cols + sign * Math.round(paneDelta / cellW));
                }
                // Repaint in the same frame: resize clears the canvas bitmap
                // synchronously while the debounced paint lands a frame later
                // — without the flush the animation starts on a blank frame.
                if (cols !== term.cols) {
                    term.resize(cols, term.rows);
                    if (typeof _flushTermRender === 'function') _flushTermRender(term);
                }
            };
            if (tab.splitRoot) {
                const rootEl = document.getElementById('split_' + tab.id);
                const rootW = rootEl ? rootEl.getBoundingClientRect().width : 0;
                if (rootEl && !(rootW > 0)) return;
                getAllPanes(tab).forEach(p => {
                    const paneEl = rootEl ? rootEl.querySelector('.split-pane[data-pane="' + p.id + '"]') : null;
                    const paneW = paneEl ? paneEl.getBoundingClientRect().width : 0;
                    // Skip panes hidden under a maximized sibling (display:none -> 0px).
                    if (paneEl && !(paneW > 0)) return;
                    const bodyEl = document.getElementById('pane-body_' + p.id)
                        || (p.term && p.term.element ? p.term.element.parentElement : null);
                    const bodyW = bodyEl ? bodyEl.getBoundingClientRect().width : 0;
                    resizeOne(p.term, paneW, bodyW, rootW);
                });
            } else {
                const wrapEl = document.getElementById('wrap_' + tab.id);
                const wrapW = wrapEl ? wrapEl.getBoundingClientRect().width : 0;
                if (wrapEl && !(wrapW > 0)) return;
                const parentEl = tab.term && tab.term.element ? tab.term.element.parentElement : null;
                const parentW = parentEl ? parentEl.getBoundingClientRect().width : 0;
                resizeOne(tab.term, wrapW, parentW, 0);
            }
        } catch (e) { /* prediction is best-effort; the settle fit stays authoritative */ }
    },

    // Cancel a pending open/close animation (the width drag calls this on
    // pointerdown: it must own the suppression flag alone, and a width
    // transition must not lag behind the pointer). Never clear _sftpAnimating
    // while a live width drag owns it.
    _cancelDockAnim() {
        clearTimeout(this._dockAnimTimer);
        this._dockAnimTimer = null;
        const main = document.getElementById('main-area');
        if (main) main.classList.remove('sftp-animating');
        if (!_sftpResizing) _sftpAnimating = false;
    },

    // Cancel an in-flight dock open/close animation only when one is actually
    // active, leaving standalone suppression (active drag or externally held
    // _sftpAnimating) untouched.
    _cancelRunningDockAnim() {
        const main = document.getElementById('main-area');
        if (this._dockAnimTimer || (main && main.classList.contains('sftp-animating'))) {
            this._cancelDockAnim();
        }
    },

    // Frontend-tab teardown (tab close, dead-shell reset): the tab's open
    // state and the directory memory of the listed backend sessions (plus any
    // reconnect memory held on the tab/panes) go. The dock itself is NOT
    // touched here — the caller closes it through _closeSftpForSessions when
    // the dying tab is the bound one, so other tabs' docks always survive.
    forgetTabState(tabId, sessionIds) {
        this._openTabs.delete(tabId);
        for (const s of sessionIds || []) {
            if (!s) continue;
            delete this._lastPath[s];
            delete this._reconnectRestore[s];
            delete this._pinned[s];
            delete this._pinnedPath[s];
            this._suppressInitialCwd.delete(s);
            this._cwdFollowUnavailable.delete(s);
            this._startDirApplied.delete(s);
        }
        if (typeof TabManager !== 'undefined' && Array.isArray(TabManager.tabs)) {
            const tab = TabManager.tabs.find(t => t.id === tabId);
            if (tab) {
                delete tab._sftpLastCwd;
                delete tab._termLastCwd;
                if (tab.splitRoot) {
                    for (const p of getAllPanes(tab)) {
                        delete p._sftpLastCwd;
                        delete p._termLastCwd;
                    }
                }
            }
        }
    },

    // Backend-session teardown while its tab survives (pane close): the dying
    // session's memory goes; the tab's open state survives and the next
    // updateTarget rebinds to the remaining focused connected pane or hides
    // the dock. Invariant: when the dock is still bound to the dying session
    // (the no-live-sibling case), its in-flight requests are retired HERE, at
    // the moment the memory entry is deleted — a late navigate response must
    // never re-create `_lastPath` for an already-forgotten session, whatever
    // visual path (rebind or the ≤200ms fade transient, resolved by
    // closeTab/_exitSplit) settles the dock afterwards.
    forgetSession(sessionId) {
        if (!sessionId) return;
        delete this._lastPath[sessionId];
        delete this._reconnectRestore[sessionId];
        delete this._pinned[sessionId];
        delete this._pinnedPath[sessionId];
        this._suppressInitialCwd.delete(sessionId);
        this._cwdFollowUnavailable.delete(sessionId);
        this._startDirApplied.delete(sessionId);
        if (this._tabId === sessionId) {
            this._viewEpoch++;
            this._reqSeq++;
            this._viewReq = null;
            this._refreshQueued = null;
            this._refreshInFlight = null;
        }
    },

    // Reconnect detachment for one SSH session whose wrapper is staying alive
    // (reconnectTab / _reconnectPane): preserve the tab's open state and the
    // session's last committed directory on its wrapper so the reconnected
    // session restores it, while detaching any dock binding to the dying
    // backend session so it can never point at a replaced generation.
    prepareReconnect(tabId, sessionId) {
        if (!sessionId) return;
        const bound = this._tabId === sessionId;
        const wasOpen = this.isOpen;
        this._snapshotForReconnect(sessionId);
        this.forgetSession(sessionId);
        if (bound) {
            if (wasOpen) {
                this._teardownDockView();
            } else {
                this._tabId = null;
                this._syncToggleBtn();
            }
        }
    },

    // The SSH session itself died (not a pane close): the dock keeps its
    // open state for the tab and preserves the wrapper's last committed
    // directory for reconnect restoration, while a panel bound to this session
    // stops presenting a live listing. The ssh-disconnect-reason event is
    // optional (a user-initiated close carries none), so ssh-disconnected calls
    // this unconditionally.
    sessionDied(sessionId) {
        if (!sessionId) return;
        const bound = this._tabId === sessionId;
        this._snapshotForReconnect(sessionId);
        this.forgetSession(sessionId);
        if (bound) {
            this._markSessionDead();
        }
        // Always sync the toggle button: even when the panel was not bound to
        // this session (closed or bound elsewhere), the active tab or pane may
        // just have transitioned to connected === false.
        this._syncToggleBtn();
    },

    async navigate(path, opts) {
        if (!this._tabId) return;
        // A dead binding can only fail: keep the explicit dead state on
        // screen instead of churning error toasts and failure renders.
        if (this._sessionDead) return;
        // validate the path before refreshing the view
        const body = document.getElementById('sftp-body');
        // An in-progress mkdir edit follows the breadcrumb precedent: a user
        // navigation ends it; a background follow/refresh must preserve the
        // typed input across the loading swap and the re-render (hold/restore).
        const nonUser = !!(opts && (opts.follow || opts.refresh));
        let held = null;
        if (this._mkdir) {
            if (nonUser) held = this._holdMkdirRow();
            else this._mkdir = null;
        }
        // Any navigation swaps the listing: an open rename edit cannot
        // survive it and is cancelled BEFORE the wipe (the browser fires
        // blur on removal too — the done guard makes that a no-op).
        this._cancelRename();
        body.innerHTML = '<div class="sftp-empty">加载中…</div>';
        this._restoreMkdirRow(held, body);
        // Request sequence + ownership check (same as open); a hidden panel
        // (closed, or suspended with the binding retired) owns nothing
        const myTab = this._tabId;
        const seq = ++SFTP._reqSeq;
        // A manual user navigation in SFTP disarms startup OSC 7 suppression
        // so subsequent terminal `cd` events are never swallowed on shells
        // that omit an initial login prompt OSC 7 report.
        const isManualUserNav = !(opts && (opts.follow || opts.refresh || opts.restore || opts.reconnectRestore));
        if (isManualUserNav) this._suppressInitialCwd.delete(myTab);
        // user: a direct user navigation re-renders the breadcrumb on
        // completion and so cannot preserve an in-progress path edit;
        // background follows/refreshes render with nonUser and can.
        const req = { seq, epoch: this._viewEpoch, user: !(opts && (opts.follow || opts.refresh)) };
        // The latest request takes over the loading state: an earlier request of
        // this same binding is now obsolete and must no longer suppress the
        // view's upload refreshes once it settles.
        this._viewReq = req;
        try {
            let result;
            try {
                result = await ipcRenderer.invoke('sftp-readdir', { tabId: myTab, path });
            } catch (e) {
                // Rust returns Err (invoke rejects) exclusively on SftpOpOutcome::NoChannel
                // (session closed, SFTP subsystem disabled, channel timeout). Never erase
                // reconnect memory or hammer a redundant sftp-open on channel failures;
                // obey the same ownership check as successes so superseded rejections stay silent.
                if (seq === SFTP._reqSeq && this._tabId === myTab && SFTP.isOpen) {
                    if (opts && opts.follow && this._isPinned(myTab)) { this._dropFollow(); return; }
                    this._navFailed(this._errorMessage(e, '会话不可用'), opts, true, seq);
                }
                return;
            }
            if (seq !== SFTP._reqSeq || this._tabId !== myTab || !SFTP.isOpen) return;
            if (opts && opts.follow && this._isPinned(myTab)) { this._dropFollow(); return; }
            const { files, error, path: resolvedPath } = result;
            if (error) {
                // Structured { error } comes from SftpOpOutcome::Failed on a live channel
                // (e.g. deleted directory or permission denied): fall back once to sftp-open
                // when restoring a pre-disconnect directory after reconnect.
                if (opts && opts.reconnectRestore && !this._sessionDead) {
                    await this._fallbackReconnectRestore(myTab, path, opts);
                    return;
                }
                this._navFailed(error, opts, false);
                return;
            }
            const effectivePath = (typeof resolvedPath === 'string' && resolvedPath) ? resolvedPath : path;
            this._path = effectivePath;
            delete this._reconnectRestore[myTab];
            // Per-session directory memory: only a listing the panel actually
            // rendered counts, so suspended/superseded in-flight results never
            // corrupt it.
            this._recordSessionPath(myTab, effectivePath);
            // directories first, then alphabetical by name within each kind
            this._files = (files || []).sort((a, b) => {
                if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                return a.name.localeCompare(b.name);
            });
            this._listed = true;
            this._renderListing(opts && (opts.follow || opts.refresh));
        } finally {
            // Only the latest request of the current binding owns the loading
            // state; a superseded or retired request's finally touches nothing.
            if (this._viewReq === req) this._viewReq = null;
        }
    },

    // A cwd follow that was in flight when the user pinned the panel: the pinned
    // directory stays fixed, so the stale follow result (success or failure) is
    // dropped silently and the pinned listing is put back on screen.
    _dropFollow() {
        this._renderListing(true);
    },

    // Render breadcrumb + file list. A non-user navigation (cwd follow, upload
    // refresh) arriving while the user is editing the breadcrumb path must not
    // destroy the editor: the listing state is still updated (the panel did move
    // for a follow), the file list renders so the body is never stuck loading,
    // and the editor's own Enter/Esc exit re-renders the breadcrumb from the
    // then-current path. Direct user navigations still end an in-progress edit.
    _renderListing(nonUser) {
        if (!(nonUser && this._editingPath)) this._renderBreadcrumb();
        // The mkdir edit tracks the background view: a non-user listing
        // landing keeps the input (restored by _renderFiles) and re-targets
        // its pending commit at the directory now on screen; a user listing
        // already ended the edit (navigate's loading swap retired it).
        if (this._mkdir) {
            if (nonUser) { this._mkdir.base = this._path; this._mkdir.ready = this._listed; }
            else this._mkdir = null;
        }
        this._renderFiles();
    },

    // Current-owner navigation failure: report the error, and either keep this
    // panel's last valid listing or — when the panel never obtained one (fresh
    // open, pinned reopen, follow that superseded the initial listing request) —
    // show an honest failure state instead of the previous session's rows or a
    // misleading "empty directory". A restore-from-memory navigation failing
    // means the remembered directory is gone: its record is dropped so the
    // next open self-heals to a fresh sftp-open (old one-shot-suspend parity;
    // a pinned path is an explicit user decision and keeps failing loudly).
    _navFailed(msg, opts, channelFailure, seq) {
        if (opts && opts.restore && !(opts.reconnectRestore && channelFailure)) {
            const failedTab = this._tabId;
            const failedPath = this._lastPath[failedTab];
            delete this._lastPath[failedTab];
            delete this._reconnectRestore[failedTab];
            if (!channelFailure) {
                const info = this._findSessionOwner(failedTab);
                if (info) this._clearOwnerReconnectPath(info.owner, failedPath);
            }
        }
        const failToast = (opts && typeof opts.failToast === 'string' && opts.failToast) ? opts.failToast : null;
        if (channelFailure && !this._sessionDead && this._isSubsystemRefusal(msg) && this._resolveLiveSshOwner(this._tabId)) {
            this._files = [];
            this._listed = false;
            showToast(failToast || SFTP_SUBSYSTEM_UNAVAILABLE_TOAST, true);
            this._renderSubsystemError(this._tabId, this._viewEpoch, seq);
            return;
        }
        if (channelFailure && !this._sessionDead && this._isSubsystemTimeout(msg)) {
            showToast(failToast || SFTP_UNRESPONSIVE_MESSAGE, true);
            if (!this._listed) {
                document.getElementById('sftp-body').innerHTML = `<div class="sftp-empty">${SFTP_UNRESPONSIVE_MESSAGE}</div>`;
            } else {
                this._renderListing(opts && (opts.follow || opts.refresh));
            }
            return;
        }
        showToast(failToast || ('无法访问: ' + msg), true);
        if (!this._listed) {
            document.getElementById('sftp-body').innerHTML = '<div class="sftp-empty">加载失败</div>';
        } else {
            this._renderListing(opts && (opts.follow || opts.refresh));
        }
    },

    _errorMessage(err, fallback) {
        if (typeof err === 'string') return err || fallback;
        if (err && typeof err.message === 'string' && err.message) return err.message;
        return err ? String(err) : fallback;
    },

    // Matches an explicit server rejection emitted by zterm.rs
    // open_sftp_channel_classified / sftp_open_message(SftpOpenStage::Subsystem, ...).
    // Callers only pass invoke-rejection errors (SftpOpOutcome::NoChannel),
    // never JSON { error } payloads from directory operations.
    _isSubsystemRefusal(err) {
        const msg = this._errorMessage(err, '');
        return msg === SFTP_SUBSYSTEM_REJECTED_MESSAGE;
    },

    // Matches the exact 10s send/reply timeouts emitted under
    // SftpOpenStage::Subsystem in zterm.rs so stalled channels report
    // SFTP_UNRESPONSIVE_MESSAGE instead of claiming the server disabled SFTP
    // or suggesting an OpenSSH config reload.
    _isSubsystemTimeout(err) {
        const msg = this._errorMessage(err, '');
        return SFTP_SUBSYSTEM_TIMEOUT_MESSAGES.has(msg);
    },

    // Validate that sessionId still belongs to a live, non-closing SSH tab or
    // split pane using the tri-state connected !== false convention shared
    // with currentTargetTabId().
    _resolveLiveSshOwner(sessionId) {
        const owner = this._findSessionOwner(sessionId);
        if (!owner || !owner.tab) return null;
        const { tab, pane } = owner;
        if (typeof TabManager !== 'undefined' && TabManager._closingTabs && TabManager._closingTabs.has(tab.id)) {
            return null;
        }
        if (pane) {
            if (pane._closing || pane.type !== 'ssh' || pane.tabId !== sessionId || pane.connected === false) {
                return null;
            }
            return owner;
        }
        if (tab.type !== 'ssh' || tab.tabId !== sessionId || tab.connected === false) {
            return null;
        }
        return owner;
    },

    // Render the actionable subsystem-refusal state in #sftp-body. Built purely
    // with DOM nodes and textContent (no raw backend text in innerHTML and no
    // inline onclick). The button captures sessionId and view generation so a
    // stale click after rebind, suspend, close, or a newer request cannot
    // reconnect another tab or pane.
    _renderSubsystemError(sessionId, epoch, seq) {
        const body = document.getElementById('sftp-body');
        if (!body) return;
        this._mkdir = null;
        this._cancelRename();
        if (this._editingPath) this._renderBreadcrumb();
        body.innerHTML = '';

        const box = document.createElement('div');
        box.className = 'sftp-empty sftp-error-state';

        const title = document.createElement('div');
        title.className = 'sftp-error-title';
        title.textContent = '服务器未启用 SFTP 子系统';
        box.appendChild(title);

        const hint = document.createElement('div');
        hint.className = 'sftp-error-hint';
        hint.textContent = '若刚在服务端启用 SFTP，当前 SSH 会话进程不会热加载新配置，请重连 SSH 后重试。';
        box.appendChild(hint);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary sftp-error-action';
        if (typeof Icons !== 'undefined' && Icons.iconSvg) {
            const icon = document.createElement('span');
            icon.className = 'sftp-error-action-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.innerHTML = Icons.iconSvg('rotate-cw', 12);
            btn.appendChild(icon);
        }
        const label = document.createElement('span');
        label.textContent = '重连 SSH';
        btn.appendChild(label);
        // Swallow mousedown so clicking acts without pulling keyboard focus off
        // the terminal (same dock-button contract as header/toolbar buttons).
        btn.addEventListener('mousedown', (e) => {
            if (e && e.preventDefault) e.preventDefault();
        });
        btn.addEventListener('click', (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            this._reconnectBoundSession(sessionId, epoch, seq);
        });
        box.appendChild(btn);

        body.appendChild(box);
    },

    // Count in-flight SFTP transfers currently bound to backend sessionId via
    // SftpTransferGuard (single source of truth across close/reconnect guards).
    _countActiveTransfers(sessionId) {
        if (!sessionId || typeof sessionId !== 'string' || typeof TransferManager === 'undefined' || !Array.isArray(TransferManager._transfers)) {
            return 0;
        }
        return SftpTransferGuard.countActiveTransfers(TransferManager._transfers, [sessionId]);
    },

    // Reusable confirmation prompt before reconnecting an SSH session. Explains
    // that the current terminal session and running programs will terminate
    // (plus any active SFTP transfers on that session) and uses showConfirm's
    // default danger tone with the reconnect okText label. Accepts either an
    // options object { reason, onDismiss } or a bare onDismiss callback.
    _confirmSshReconnect(sessionId, onConfirm, opts) {
        const isFn = typeof opts === 'function';
        const onDismiss = isFn ? opts : (opts && typeof opts.onDismiss === 'function' ? opts.onDismiss : undefined);
        const reason = !isFn && opts && typeof opts.reason === 'string' ? opts.reason : '';
        const activeTransfers = this._countActiveTransfers(sessionId);
        const spec = (typeof SftpTransferGuard !== 'undefined' && SftpTransferGuard.formatTransferReconnectConfirm)
            ? SftpTransferGuard.formatTransferReconnectConfirm(activeTransfers, reason)
            : {
                message: (activeTransfers > 0
                    ? '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 ' + activeTransfers + ' 个 SFTP 传输会被取消。'
                    : '重连会断开当前终端会话，终端里正在运行的程序会被结束。') + reason + '确定重连？',
                okText: '重连',
            };
        return showConfirm(spec.message, () => {
            if (typeof onConfirm === 'function') onConfirm();
        }, spec.okText, undefined, onDismiss);
    },

    // Validate panel binding, view generation, active dock target, and live
    // SSH owner for a bound-session reconnect. Called both before opening the
    // confirm modal and inside onOk so state changes while the dialog is open
    // cannot reconnect a stale, dead, or switched session.
    _validateBoundReconnect(sessionId, expectedEpoch, expectedSeq) {
        if (!sessionId || !this.isOpen || this._sessionDead) return null;
        if (this._tabId !== sessionId) return null;
        if (expectedEpoch !== undefined && this._viewEpoch !== expectedEpoch) return null;
        if (expectedSeq !== undefined && this._reqSeq !== expectedSeq) return null;
        if (this._viewReq) return null;
        if (this.currentTargetTabId() !== sessionId) return null;
        return this._resolveLiveSshOwner(sessionId);
    },

    // Re-validate panel binding, view generation, active dock target, and
    // session owner before opening the confirm modal, then re-validate again
    // inside onOk before dispatching reconnect.
    _reconnectBoundSession(sessionId, expectedEpoch, expectedSeq) {
        if (!this._validateBoundReconnect(sessionId, expectedEpoch, expectedSeq)) return false;
        const targetEpoch = expectedEpoch !== undefined ? expectedEpoch : this._viewEpoch;
        const targetSeq = expectedSeq !== undefined ? expectedSeq : this._reqSeq;
        this._confirmSshReconnect(sessionId, () => {
            this._executeBoundReconnect(sessionId, targetEpoch, targetSeq);
        }, { reason: SFTP_RECONNECT_CONFIG_REASON });
        return true;
    },

    _executeBoundReconnect(sessionId, expectedEpoch, expectedSeq) {
        const owner = this._validateBoundReconnect(sessionId, expectedEpoch, expectedSeq);
        if (!owner) return false;
        const { tab, pane } = owner;
        // Confirmation already happened in _reconnectBoundSession via
        // _confirmSshReconnect; skip the downstream transfer prompt so the user
        // never sees a second modal for the same reconnect action.
        if (pane) {
            TabManager._reconnectPane(tab.id, pane.id, { skipTransferConfirm: true });
        } else {
            TabManager.reconnectTab(tab.id, { skipTransferConfirm: true });
        }
        return true;
    },

    // Enter the explicit dead-session state: the dead listing is cleared
    // (its rows must not invite interactions that can only fail with
    // "会话不可用"), in-flight requests of the dead binding are retired (the
    // same reset close() performs, so their late responses/rejections can
    // neither repaint nor toast over this state), and further navigations
    // are refused until a fresh open() rebinds the panel. Reconnects detach
    // the dead binding via prepareReconnect while keeping the tab's open state
    // and remembered directory, so recovery rebinds to the new backend session
    // and restores the pre-disconnect directory.
    _markSessionDead() {
        this._files = [];
        this._listed = false;
        this._sessionDead = true;
        this._reqSeq++;
        this._viewReq = null;
        this._refreshQueued = null;
        this._refreshInFlight = null;
        this._mkdir = null;
        // A rename edit on a dead session can never commit — cancel it
        // before the listing wipe (same parity as the mkdir edit).
        this._cancelRename();
        // Same parity as the mkdir edit: a path edit in progress can never
        // commit on a dead session (navigate refuses), so tear it down —
        // Enter would otherwise consume the editor's finish lock with
        // nothing rendered, sticking the input open (Esc included).
        if (this._editingPath) this._renderBreadcrumb();
        document.getElementById('sftp-body').innerHTML = '<div class="sftp-empty">会话已断开，请重新连接后再使用 SFTP</div>';
    },

    _renderBreadcrumb() {
        const el = document.getElementById('sftp-breadcrumb');
        el.innerHTML = '';
        this._editingPath = false; // any listing render ends an in-progress path edit
        const parts = this._path.split('/').filter(Boolean);
        const paths = [];
        let current = '';
        parts.forEach(p => { current += '/' + p; paths.push(current); });
        const build = (hidden) => {
            el.innerHTML = '';
            const root = document.createElement('span');
            root.className = 'seg seg-root';
            root.innerHTML = SFTP_ROOT_ICON;
            root.title = '/';
            root.setAttribute('aria-label', '根目录');
            root.addEventListener('click', () => this.navigate('/'));
            el.appendChild(root);
            const addSep = () => {
                const sep = document.createElement('span');
                sep.className = 'sep';
                sep.textContent = '›';
                el.appendChild(sep);
            };
            if (hidden > 0 && parts.length > 1) {
                addSep();
                const more = document.createElement('span');
                more.className = 'more';
                more.textContent = '…';
                more.title = paths[hidden - 1]; // the collapsed range ends here
                el.appendChild(more);
            }
            for (let i = hidden; i < parts.length; i++) {
                addSep();
                const seg = document.createElement('span');
                seg.className = 'seg';
                seg.textContent = parts[i]; // textContent prevents filename injection
                const path = paths[i];
                seg.addEventListener('click', () => this.navigate(path));
                el.appendChild(seg);
            }
        };
        build(0);
        // Explorer/Dolphin convention: collapse middle segments into a "…"
        // crumb while the bar overflows. The guaranteed invariant is that
        // root and the current directory stay visible — a long directory
        // name can still ellipsize-fill the whole bar, so the edit entry
        // never relies on empty space alone: separators and the "…" crumb
        // are clickable non-segment space, and double-click works anywhere. The "…" crumb is deliberately not a segment: its click
        // falls through to the bar's edit entry.
        let hidden = 0;
        while (hidden < parts.length - 1 && this._crumbOverflows(el)) {
            hidden++;
            build(hidden);
        }
        this._crumbWidth = el.clientWidth;
        // Re-fit on dock width changes. Live refit during the width drag is
        // intentional (unlike the terminal fit, which _sftpAnimating and
        // _sftpResizing suppress): the collapse stays truthful while the
        // user sizes the dock, and a fit here moves only a few small nodes.
        // A re-render while editing would end the edit, so the observer
        // stays out then (the listing's own next render re-fits).
        if (!this._crumbRO && typeof ResizeObserver === 'function') {
            this._crumbRO = new ResizeObserver(() => {
                if (this._editingPath || !this._listed) return;
                if (el.clientWidth === this._crumbWidth) return;
                this._renderBreadcrumb();
            });
            this._crumbRO.observe(el);
        }
        // Edit entries (Explorer/Dolphin convention): a single click on
        // empty space — or a separator, the "…" crumb — edits the path; a
        // double-click anywhere (segments included) edits too. Segment
        // single clicks navigate and never reach the edit branch: closest
        // resolves the click to its .seg wherever inside one it lands — the
        // root glyph's SVG child included, whose SVGAnimatedString className
        // a class-word test could never see. Both entries route through
        // _editPathPreempt so a navigation the gesture itself started is
        // superseded first; the input also keeps the focus _editPath gives
        // it because neither handler runs ahead of the press's default
        // focus action (the tab-rename input works the same way).
        const bar = document.getElementById('sftp-pathbar');
        if (bar) {
            bar.onclick = (e) => {
                const t = e.target;
                if (t && t.closest?.('.seg')) return;
                this._editPathPreempt(this._path);
            };
            bar.ondblclick = () => this._editPathPreempt(this._path);
        }
    },

    _crumbOverflows(el) {
        return el.clientWidth > 0 && el.scrollWidth > el.clientWidth;
    },

    // The double-click gesture's segment clicks may have started a
    // navigation. Supersede it: its completion must neither move the view
    // nor tear the editor down, and its loading swap is undone — the
    // current listing is still held in _files. Only a navigation is
    // superseded: the initial open load (nothing listed yet) still refuses
    // the editor through _editPath's guard.
    _editPathPreempt(path) {
        const el = document.getElementById('sftp-breadcrumb');
        if (!el || el.querySelector('input')) return; // already in edit mode
        if (this._listed && this._viewReq && this._viewReq.user) {
            SFTP._reqSeq++;
            this._viewReq = null;
            this._renderFiles();
        }
        this._editPath(path);
    },

    _editPath(prefill) {
        const el = document.getElementById('sftp-breadcrumb');
        if (!el || el.querySelector('input')) return; // already in edit mode
        // A dead session refuses every navigation, so an editor opened on
        // it could never commit (and Enter would stick it open).
        if (this._sessionDead) return;
        // A user navigation/open in flight re-renders the breadcrumb on
        // completion, which would destroy the half-typed editor; entry is
        // refused instead (the double-click gesture preempts a segment
        // navigation first, so it never reaches this guard with one in
        // flight). Background follow/refresh completions preserve an editor
        // (_renderListing nonUser), so they do not block entry.
        if (this._viewReq && this._viewReq.user) return;
        this._editingPath = true;
        const input = document.createElement('input');
        input.className = 'sftp-path-input inline-edit';
        input.setAttribute('aria-label', '远程目录路径');
        input.autocomplete = 'off';
        input.value = prefill || this._path || '/';
        input.spellcheck = false;
        el.innerHTML = '';
        el.appendChild(input);
        input.focus();
        // select the trailing directory name so typing overwrites it
        const lastSlash = input.value.lastIndexOf('/');
        if (lastSlash >= 0 && lastSlash < input.value.length - 1) {
            input.setSelectionRange(lastSlash + 1, input.value.length);
        } else {
            input.select();
        }
        let done = false;
        const finish = (navigate) => {
            if (done) return;
            done = true;
            const val = input.value.trim() || '/';
            if (navigate && val !== this._path) {
                this.navigate(val);
            } else {
                this._renderBreadcrumb();
            }
        };
        input.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
        });
        input.addEventListener('blur', () => finish(false));
    },

    _renderFiles() {
        const body = document.getElementById('sftp-body');
        // A rebuild destroys every row: an open rename edit is cancelled
        // first (never committed, never left half-typed on a dead row).
        this._cancelRename();
        // Preserve an in-progress mkdir input across the rebuild: the row is
        // held (detached, not destroyed) and restored at the top afterwards.
        const held = this._holdMkdirRow();
        body.innerHTML = '';
        // ".." row
        if (this._path !== '/') {
            const up = document.createElement('div');
            up.className = 'sftp-item';
            up.innerHTML = '<span class="sftp-item-icon ic-accent">' + Icons.iconSvg('folder', 16) + '</span><span class="sftp-item-name">..</span>';
            up.addEventListener('click', () => this.goUp());
            // The parent row is immutable: the gesture is still suppressed
            // (no browser menu) but offers no actions. An open menu from a
            // previous gesture closes (in the page the document-capture
            // router already did this; the row keeps it self-contained).
            up.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (typeof ContextMenu !== 'undefined' && ContextMenu.isOpen && ContextMenu.isOpen()) ContextMenu.close();
                this._clearSelection();
            });
            body.appendChild(up);
        }
        this._files.forEach(f => {
            const icon = f.isDir ? '<span class="ic-accent">' + Icons.iconSvg('folder', 16) + '</span>' : Icons.iconSvg('file', 16);
            // Directories carry no size: the column shows an em dash so the
            // right edge stays visually aligned across mixed listings.
            const size = f.isDir ? '—' : formatSize(f.size);
            const date = formatDate(f.mtime);
            const fullPath = (this._path === '/' ? '' : this._path) + '/' + f.name;
            const el = document.createElement('div');
            el.className = 'sftp-item';
            el.innerHTML = '<span class="sftp-item-icon">' + icon + '</span>' +
                '<span class="sftp-item-name">' + escHtml(f.name) + '</span>' +
                '<span class="sftp-item-size">' + size + '</span>' +
                '<span class="sftp-item-date">' + date + '</span>';
            // The dock hides the date column and truncates long names; the
            // tooltip keeps the full name/size/date reachable.
            el.title = f.name + (f.isDir ? '' : '  ·  ' + formatSize(f.size)) + (date ? '  ·  ' + date : '');
            // no inline onclick with concatenated paths — a malicious server filename could inject HTML attributes
            el.addEventListener('click', () => {
                if (f.isDir) this.navigate(fullPath);
                else this.download(fullPath, f.name);
            });
            // Right-click selects the row and offers its menu. The action
            // data is captured from the row's closure (never from HTML
            // attributes), so a hostile filename cannot inject anything; the
            // snapshot travels with the menu and its async dialogs.
            el.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this._selectRow(el);
                this._showRowMenu(e, {
                    tabId: this._tabId,
                    base: this._path,
                    name: f.name,
                    isDir: !!f.isDir,
                    names: new Set(this._files.map(x => x.name)),
                    row: el,
                });
            });
            // Hover-revealed download action (file rows only): same target as
            // the row click, but stopPropagation keeps the row itself inert.
            if (!f.isDir) {
                const dl = document.createElement('button');
                dl.className = 'sftp-item-dl';
                dl.title = '下载';
                dl.innerHTML = Icons.iconSvg('download', 12);
                dl.addEventListener('mousedown', (e) => e.preventDefault());
                dl.addEventListener('click', (e) => { e.stopPropagation(); this.download(fullPath, f.name); });
                el.appendChild(dl);
            }
            body.appendChild(el);
        });
        if (!body.children.length) body.innerHTML = '<div class="sftp-empty">空目录</div>';
        this._restoreMkdirRow(held, body);
    },

    goUp() {
        const parts = this._path.split('/').filter(Boolean);
        parts.pop();
        this.navigate('/' + parts.join('/'));
    },

    async refresh(opts) {
        if (!this._tabId || this._sessionDead) return;
        const navOpts = Object.assign({ refresh: true }, opts || {});
        // A failed initial open has no directory to re-list; retry the bind so
        // the backend resolves home/tracked cwd instead of the placeholder "/".
        if (!this._listed && this.isOpen) {
            await this._bind(this._tabId, navOpts);
            return;
        }
        await this.navigate(this._path, navOpts);
    },

    // Upload-triggered refreshes are background cleanup of the unchanged view:
    // concurrent completions coalesce behind the one refresh already in flight,
    // and the owed follow-up re-validates ownership before firing so a newer
    // user navigation or panel binding is never overwritten by the cleanup.
    // Each run carries its binding identity: only the run that still owns the
    // slot may clear it and drain the queue, so a stale finally (its panel was
    // closed/rebound, or a newer run already took the slot) touches nothing.
    _startOwnerRefresh() {
        this._refreshQueued = null;
        const run = { epoch: this._viewEpoch };
        this._refreshInFlight = run;
        this.refresh().catch(() => {}).finally(() => {
            if (this._refreshInFlight !== run) return;
            this._refreshInFlight = null;
            this._drainQueuedRefresh();
        });
    },

    _drainQueuedRefresh() {
        if (!this._refreshQueued || this._refreshInFlight) return;
        const owed = this._refreshQueued;
        this._refreshQueued = null;
        if (SFTP.isOpen && this._tabId === owed.tabId && this._path === owed.path && !this._viewReq) {
            this._startOwnerRefresh();
        }
    },

    async download(remotePath, filename, ownerTabId) {
        // Snapshot the session BEFORE the save-dialog await: the panel may
        // be closed or rebound to another session while the dialog is open —
        // the transfer must go to the session the user clicked, not
        // this._tabId's post-dialog value (same contract as upload()).
        // Menu actions pass the session captured at right-click time
        // (ownerTabId); row clicks use the current binding.
        const owner = { tabId: ownerTabId != null ? ownerTabId : this._tabId };
        // Re-entrancy guard: a double-click on a row (or its download button)
        // fires download() twice; the second call must not stack a second
        // save dialog on top of the first.
        if (this._saveDialogOpen) return;
        this._saveDialogOpen = true;
        let result;
        try {
            result = await ipcRenderer.invoke('show-save-dialog', { defaultPath: filename });
        } finally {
            this._saveDialogOpen = false;
        }
        if (result.canceled) return;
        // Display name follows the local file actually written: the user may
        // have renamed it in the save dialog, so the transfer list and history
        // must show the chosen name, not the remote original.
        const saveName = result.filePath.split(/[\\/]/).pop();
        const tid = TransferManager.add(saveName, 'download', owner.tabId, result.filePath);
        let transferResult;
        try {
            transferResult = await ipcRenderer.invoke('sftp-download', { tabId: owner.tabId, remotePath, localPath: result.filePath, transferId: tid });
        } catch (e) {
            TransferManager.cancel(tid);
            showToast('下载失败: ' + (e && e.message || e || '会话不可用'), true);
            return;
        }
        const { error, total } = transferResult;
        if (error) {
            TransferManager.cancel(tid);
            if (error === 'Transfer cancelled') {
                showToast('下载已取消');
            } else {
                showToast('下载失败: ' + error, true);
            }
        } else {
            TransferManager.complete(tid);
        }
    },

    // owner = { tabId, path } captured when the batch started: every file in the
    // batch targets that session/path even if the panel closes or rebinds to
    // another session mid-batch (transfers are background work by design).
    // Mutation paths retain the server's interpretation of every component,
    // especially symlink/..; comparison normalization never rewrites them.
    _uploadRemotePath(owner, filename) {
        return owner.path + (owner.path.endsWith('/') ? '' : '/') + filename;
    },

    _captureUploadOwner() {
        if (!this.isOpen || !this._tabId || this._sessionDead) return null;
        if (!this._listed || (this._viewReq && this._viewReq.user)) {
            showToast('目录列表尚未加载，无法上传', true);
            return null;
        }
        return { tabId: this._tabId, path: this._path, names: new Set(this._files.map(f => f.name)) };
    },
    async uploadLocal(localPath, owner) {
        const filename = localPath.split(/[\\/]/).pop();
        const remotePath = this._uploadRemotePath(owner, filename);
        const tid = TransferManager.add(filename, 'upload', owner.tabId, undefined, remotePath);
        let transferResult;
        try {
            transferResult = await ipcRenderer.invoke('sftp-upload', { tabId: owner.tabId, localPath, remotePath, transferId: tid });
        } catch (e) {
            TransferManager.cancel(tid);
            showToast('上传失败: ' + (e && e.message || e || '会话不可用'), true);
            return;
        }
        const { error } = transferResult;
        if (error) {
            TransferManager.cancel(tid);
            if (error === 'Transfer cancelled') {
                showToast('上传已取消');
            } else {
                showToast('上传失败: ' + error, true);
            }
        } else {
            TransferManager.complete(tid);
            // Refresh only the view that still owns this upload, and only as
            // background cleanup: the panel must still be open on the owner's
            // session/path, and the LATEST view request of that binding being in
            // flight (a newer USER navigation) owns the view — issuing a refresh
            // here would supersede it with the upload's now-stale path. A refresh
            // already running for THIS binding's earlier completion coalesces into
            // one follow-up readdir; a foreign binding's refresh (its panel was
            // closed/rebound) owns nothing here and must not delay this view.
            if (SFTP.isOpen && this._tabId === owner.tabId && this._path === owner.path) {
                const inflight = this._refreshInFlight;
                if (inflight && inflight.epoch === this._viewEpoch) {
                    this._refreshQueued = owner;
                } else if (!this._viewReq) {
                    this._startOwnerRefresh();
                }
            }
        }
    },

    // Duplicate basenames inside ONE batch all map to the same remote path
    // (different local folders, same file name): whichever transfer finalizes
    // last silently replaces the other's data. That overwrite is never what
    // the user meant, so the batch is refused up front instead of confirmed.
    _duplicateBasenames(localPaths) {
        const seen = new Set();
        const dups = new Set();
        for (const p of (localPaths || [])) {
            const name = String(p).split(/[\\/]/).pop();
            if (!name) continue;
            if (seen.has(name)) dups.add(name); else seen.add(name);
        }
        return [...dups];
    },

    // Best-effort remote same-name detection for an upload batch, judged
    // against the operation's captured listing plus any newer listing of the
    // same directory and uploads still in flight. A cwd-follow event or panel
    // rebind while the picker is open cannot erase a known original conflict.
    _uploadConflictCount(owner, localPaths) {
        // The listing is judged only when the panel really shows the owner
        // directory; textual aliases of the same directory (typed '/srv/app/'
        // vs the canonical cwd follow '/srv/app') must count as equal.
        const onOwnerDir = this._listed && this._tabId === owner.tabId
            && normalizeRemotePath(this._path) === normalizeRemotePath(owner.path);
        const remote = new Set(owner.names || []);
        if (onOwnerDir) this._files.forEach(f => remote.add(f.name));
        let count = 0;
        for (const p of (localPaths || [])) {
            const name = String(p).split(/[\\/]/).pop();
            if (!name) continue;
            if (remote.has(name)) { count++; continue; }
            if (TransferManager.hasPendingUploadTo(owner.tabId, this._uploadRemotePath(owner, name))) count++;
        }
        return count;
    },

    // Overwrite confirmation for an upload batch that would replace remote
    // files (reuses the shared #overlay-confirm via showConfirm). Resolves
    // true only on the dialog's OK; cancel, backdrop and Escape (through
    // closeAllOverlays) run onDismiss and settle it false, so the awaiting
    // batch is dropped and its async caller completes instead of staying
    // suspended forever.
    _confirmUploadOverwrite(count) {
        return new Promise(resolve => {
            let settled = false;
            const settle = value => {
                if (settled) return;
                settled = true;
                resolve(value);
            };
            showConfirm(
                `远程目录已有 ${count} 个同名文件，继续上传将覆盖远端文件。是否继续？`,
                () => settle(true), '覆盖', undefined, () => settle(false));
        });
    },

    async upload(owner) {
        // Snapshot the operation target BEFORE the file-dialog await: the panel
        // may be closed or rebound to another session while the dialog is open.
        // A caller (the blank-area context menu) passes the snapshot captured
        // at right-click time; the toolbar button captures the current view.
        const snap = (owner && owner.tabId && typeof owner.path === 'string')
            ? owner
            : this._captureUploadOwner();
        if (!snap) return;
        const ownerArg = snap;
        const result = await ipcRenderer.invoke('show-open-dialog', { properties: ['openFile', 'multiSelections'] });
        if (result.canceled || !result.filePaths.length) return;
        // Same-basename refusal (same-basename files in one batch would
        // silently overwrite each other — see _duplicateBasenames).
        const dups = this._duplicateBasenames(result.filePaths);
        if (dups.length) {
            showToast('同批上传中存在同名文件: ' + dups.join('、') + '，将互相覆盖；请分批上传', true);
            return;
        }
        // Same-name overwrite gate: one confirmation for the whole batch,
        // judged against the listing the user is looking at.
        const conflicts = this._uploadConflictCount(ownerArg, result.filePaths);
        if (conflicts > 0 && !(await this._confirmUploadOverwrite(conflicts))) return;
        for (const localPath of result.filePaths) {
            await this.uploadLocal(localPath, ownerArg);
        }
    },

    mkdir() {
        // Electron does not support window.prompt() — use an inline input row at the top of the file list instead
        const body = document.getElementById('sftp-body');
        if (document.getElementById('sftp-mkdir-row')) return;
        // Entry guard, same as the breadcrumb editor (_editPath): a user
        // navigation/open in flight re-renders the view on completion, which
        // would destroy the half-typed input; background follow/refresh
        // completions preserve it (_renderListing nonUser), so they do not
        // block entry.
        if (this._viewReq && this._viewReq.user) return;
        if (this._sessionDead) return; // a dead session accepts no mkdir
        // Commit snapshot, taken when the input opens (upload-owner
        // precedent): the commit never re-reads this._path/this._tabId — a
        // cwd follow may have moved the view meanwhile — and a snapshot from
        // a view whose listing never landed (a fresh open still shows the '/'
        // placeholder) refuses to commit, so Enter during the initial load
        // cannot create the directory at the filesystem root.
        const snap = this._mkdir = { tabId: this._tabId, base: this._path, ready: this._listed, moving: false, row: null };
        const row = document.createElement('div');
        row.className = 'sftp-item';
        row.id = 'sftp-mkdir-row';
        row.innerHTML = '<span class="sftp-item-icon ic-accent">' + Icons.iconSvg('folder', 16) + '</span><input class="inline-edit" placeholder="新建目录名称，Enter 确认 / Esc 取消" style="flex:1;background:rgba(var(--accent-rgb),0.06);border:1.5px solid rgba(var(--accent-rgb),0.25);border-radius:8px;padding:4px 10px;color:#abb2bf;font-size:12.5px;font-family:inherit;outline:none">';
        snap.row = row;
        body.insertBefore(row, body.firstChild);
        const input = row.querySelector('input');
        input.focus();
        var removed = false;
        const close = () => {
            if (!removed) { removed = true; row.remove(); }
            if (SFTP._mkdir === snap) SFTP._mkdir = null;
        };
        input.addEventListener('keydown', async (e) => {
            if (e.key === 'Escape') {
                e.preventDefault(); e.stopPropagation();
                close();
                return;
            }
            if (e.key !== 'Enter') return;
            // Product decision for NEW names: surrounding whitespace trims
            // away before validation and dispatch (a rename target, by
            // contrast, travels byte-for-byte), and a value left empty by
            // the trim — blank input included — closes silently like an
            // empty one. Inner spaces and Unicode stay verbatim.
            const name = String(input.value == null ? '' : input.value).trim();
            if (!name) { close(); return; }
            if (!snap.ready) {
                // Listing not ready: the snapshot's base is a still-loading
                // view's '/' placeholder — refuse and keep the row (a
                // background listing landing while the row stays open
                // re-arms the snapshot, so a retry works).
                showToast('目录列表尚未加载，无法创建', true);
                return;
            }
            // Same single-entry rule as rename — a new directory is ONE
            // named component of the listed base: "../x" would escape the
            // base through a bare MKDIR, "a/b" is a nested target the
            // server refuses. Refuse here and keep the row for a fix; the
            // dispatch carries the base and the trimmed name, and the
            // backend applies the same rule (plus a blank refusal) before
            // joining them itself.
            const nameError = this._entryNameError(name);
            if (nameError) {
                showToast(nameError, true);
                return;
            }
            close();
            let result;
            try {
                result = await ipcRenderer.invoke('sftp-mkdir', { tabId: snap.tabId, base: snap.base, name });
            } catch (e) {
                showToast('创建失败: ' + (e && e.message || e || '会话不可用'), true);
                return;
            }
            if (result && result.uncertain) {
                await this._handleMutationUncertain(
                    '创建目录',
                    result.error,
                    this._tabId === snap.tabId && this._path === snap.base,
                );
                return;
            }
            const { error } = result;
            if (error) { showToast('创建失败: ' + error, true); return; }
            showToast('目录已创建');
            // Same ownership guard as the upload-completion refresh: a newer
            // in-flight view request (user navigation, cwd follow) owns the
            // view; the refresh's navigate would supersede it and its response
            // would be dropped, snapping the view back to the old directory.
            if (!this._viewReq) {
                await this.refresh();
            }
        });
        // `moving` gates this handler for programmatic hold/restore cycles
        // (_holdMkdirRow detaches the row, which blurs the input).
        input.addEventListener('blur', () => { if (!removed && !snap.moving) close(); });
    },

    // Hold/restore the in-progress mkdir input row across a body rebuild: the
    // row is detached (not destroyed) so the typed value, caret and listeners
    // survive; `moving` keeps the input's blur handler from consuming the
    // row for a programmatic move it did not cause.
    _holdMkdirRow() {
        const snap = this._mkdir;
        if (!snap || !snap.row || !snap.row.parentElement) return null;
        snap.moving = true;
        snap.row.remove();
        return snap;
    },

    _restoreMkdirRow(snap, body) {
        if (!snap) return;
        body.insertBefore(snap.row, body.firstChild);
        snap.moving = false;
        const input = snap.row.querySelector('input');
        if (input) input.focus();
    },

    // ── Row context menu (right-click) ──
    // Selection is right-click-only and single; left-click semantics are
    // untouched.

    _selectRow(el) {
        const body = document.getElementById('sftp-body');
        if (body && body.querySelectorAll) {
            body.querySelectorAll('.sftp-item').forEach(r => r.classList.remove('selected'));
        }
        if (el) el.classList.add('selected');
    },

    _clearSelection() {
        this._selectRow(null);
    },

    _childPath(base, name) {
        return (base === '/' ? '' : base) + '/' + name;
    },

    // One name rule shared by the panel's entry editors (rename, mkdir): a
    // remote entry name is a SINGLE component — non-empty, neither "." nor
    // "..", and free of "/" and NUL. Everything else (inner spaces,
    // Unicode) is a legal name and travels byte-for-byte. The rule itself
    // never trims or rewrites what it accepts: rename names pass through
    // untouched, and mkdir applies its own trim before calling it.
    _entryNameError(name) {
        if (name === '' || name === '.' || name === '..'
            || name.indexOf('/') !== -1 || name.indexOf('\0') !== -1) {
            return '名称不能为空，且不能是 "."、".."、包含 / 或空字符';
        }
        return null;
    },

    // Menu actions that kick off long async flows (native dialogs, network)
    // return nothing to the menu (it closes immediately); every failure path
    // reports its own toast, so this only logs unexpected rejections.
    _bg(p) {
        if (p && typeof p.catch === 'function') {
            p.catch(e => console.error('[ZTerm] menu action failed:', e));
        }
    },

    _showRowMenu(e, snap) {
        // A dead or unbound panel offers no actions (its rows are normally
        // gone already); the gesture itself stays suppressed.
        if (!this._tabId || this._sessionDead) return;
        const items = [];
        if (snap.isDir) {
            items.push({
                label: '打开',
                action: () => {
                    // A stale gesture (rebind/navigate while the menu was
                    // open) must never steer the CURRENT binding to the old
                    // session's directory — and a view request in flight
                    // owns the view: navigating here would supersede it and
                    // snap the view back (same settled/live gate as the
                    // blank-area menu).
                    if (this.isOpen && this._tabId === snap.tabId && this._path === snap.base
                        && this._listed && !this._sessionDead && !this._viewReq) {
                        this._bg(this.navigate(this._childPath(snap.base, snap.name)));
                    }
                },
            });
        } else {
            items.push({
                label: '下载',
                action: () => this._bg(this.download(this._childPath(snap.base, snap.name), snap.name, snap.tabId)),
            });
        }
        items.push({ label: '重命名', action: () => this._startRename(snap) });
        items.push({ label: '删除', danger: true, action: () => this._confirmRemove(snap) });
        ContextMenu.show(e.clientX, e.clientY, items, { onClosed: () => this._clearSelection() });
    },

    // Inline rename: the row's name span becomes an input. Enter commits
    // through sftp-rename against the snapshot captured at right-click;
    // Escape/blur cancel; empty/./../NUL/slash names and existing targets
    // are refused; any listing rebuild (navigation, refresh, follow, death)
    // cancels the edit instead of committing it somewhere else.
    _startRename(snap) {
        const body = document.getElementById('sftp-body');
        const row = snap.row;
        if (!body || !row || row.parentElement !== body) return; // rows rebuilt since the gesture
        if (this._tabId !== snap.tabId || this._path !== snap.base) return; // gesture went stale with the view
        if (this._sessionDead || !this.isOpen) return;
        const nameSpan = row.querySelector('.sftp-item-name');
        if (!nameSpan || row.querySelector('input')) return;
        const self = this;
        const input = document.createElement('input');
        input.className = 'inline-edit sftp-rename-input';
        input.value = snap.name;
        input.spellcheck = false;
        input.autocomplete = 'off';
        const state = { snap, input, done: false };
        this._renaming = state;
        row.insertBefore(input, nameSpan);
        nameSpan.remove();
        try {
            input.focus();
            if (typeof input.select === 'function') input.select();
        } catch (err) {}

        // Restore the row's name span. On a row that has been rebuilt (or is
        // being rebuilt) there is nothing to restore.
        const close = () => {
            if (state.done) return;
            state.done = true;
            if (self._renaming === state) self._renaming = null;
            if (row.parentElement !== body) return;
            const span = document.createElement('span');
            span.className = 'sftp-item-name';
            span.textContent = state.snap.name; // the pre-edit name; a commit's refresh re-renders the row
            if (input.parentElement === row) row.insertBefore(span, input);
            else row.appendChild(span);
            if (input.parentElement) input.remove();
        };

        const commit = async () => {
            if (state.done) return;
            // NO trimming: remote names travel byte-for-byte (`a` and `a `
            // are different files); only the shared single-entry rule
            // refuses a name.
            const name = String(input.value == null ? '' : input.value);
            const nameError = self._entryNameError(name);
            if (nameError) {
                showToast(nameError, true);
                return; // keep editing
            }
            if (name === snap.name) { close(); return; } // unchanged: a silent no-op
            // No-overwrite gate: judge against the freshest listing of the
            // same directory when the panel still shows it, else the names
            // captured at the right-click (upload-conflict precedent).
            const names = (self._tabId === snap.tabId && self._path === snap.base && self._listed)
                ? self._files.map(f => f.name)
                : Array.from(snap.names);
            if (names.indexOf(name) !== -1) {
                showToast('已存在同名项目: ' + name, true);
                return; // keep editing
            }
            close();
            const oldPath = self._childPath(snap.base, snap.name);
            const newPath = self._childPath(snap.base, name);
            let result;
            try {
                result = await ipcRenderer.invoke('sftp-rename', { tabId: snap.tabId, oldPath, newPath });
            } catch (err) {
                showToast('重命名失败: ' + (err && err.message || err || '会话不可用'), true);
                return;
            }
            if (result && result.uncertain) {
                await self._handleMutationUncertain(
                    '重命名',
                    result.error,
                    self._tabId === snap.tabId && self._path === snap.base,
                );
                return;
            }
            if (result && result.error) {
                showToast('重命名失败: ' + result.error, true);
                return;
            }
            showToast('已重命名');
            // Refresh only the view that still belongs to this session AND
            // directory, and only when no newer request owns the view (the
            // mkdir-completion contract): a rebind or navigation in flight
            // must not be superseded by this cleanup.
            if (self.isOpen && self._tabId === snap.tabId && self._path === snap.base && !self._viewReq) {
                await self.refresh();
            }
        };

        input.addEventListener('keydown', (e) => {
            // IME composition owns the key: the Enter that confirms a
            // candidate must neither commit nor cancel (same guard as
            // _editPath and the tab rename).
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                commit();
            }
        });
        input.addEventListener('blur', () => close());
        // Clicks inside the editor must never reach the row's left-click
        // semantics (navigate / download) — the editor replaces the name
        // span inside the very row that carries them.
        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('dblclick', (e) => e.stopPropagation());
        input.addEventListener('mousedown', (e) => e.stopPropagation());
    },

    // Consume an open rename edit ahead of a body wipe: the edit is CANCELLED
    // (never committed) and the blur the removal fires in a real browser hits
    // the done guard as a no-op. Minimal variant of the _mkdir hold/restore
    // contract, chosen because a rename row must follow a listing that may
    // no longer contain the entry at all.
    _cancelRename() {
        const state = this._renaming;
        if (!state) return;
        state.done = true;
        this._renaming = null;
    },

    _confirmRemove(snap) {
        const target = this._childPath(snap.base, snap.name);
        const msg = snap.isDir
            ? '确定删除空目录 ' + snap.name + ' ？目录必须为空，服务器不会递归删除。'
            : '确定删除文件 ' + snap.name + ' ？';
        // showConfirm focuses the cancel button by default (safe Enter).
        showConfirm(msg, () => {
            this._removeEntry({ tabId: snap.tabId, base: snap.base, name: snap.name, isDir: !!snap.isDir, target });
        }, '删除');
    },

    async _handleMutationUncertain(opLabel, errorMsg, sameView) {
        if (errorMsg) console.warn('[sftp] mutation outcome uncertain:', opLabel, errorMsg);
        const canRefresh = !!(sameView && this.isOpen && this._listed && !this._viewReq && !this._sessionDead);
        const actionHint = canRefresh ? '正在刷新核对' : '请刷新核对远端状态';
        showToast(`${opLabel}状态未确认（可能已在远端生效），${actionHint}`, true);
        if (canRefresh) {
            await this.refresh({ failToast: `${opLabel}状态未确认，刷新核对失败，当前列表可能不是最新` });
        }
    },

    async _removeEntry(op) {
        let result;
        try {
            result = await ipcRenderer.invoke('sftp-remove', { tabId: op.tabId, path: op.target, isDir: !!op.isDir });
        } catch (err) {
            showToast('删除失败: ' + (err && err.message || err || '会话不可用'), true);
            return;
        }
        if (result && result.uncertain) {
            await this._handleMutationUncertain(
                op.isDir ? '删除目录' : '删除文件',
                result.error,
                this._tabId === op.tabId && this._path === op.base,
            );
            return;
        }
        if (result && result.error) {
            // A non-empty directory (or a vanished entry) is a server-side
            // refusal: report it and keep the current listing usable.
            showToast('删除失败: ' + result.error, true);
            return;
        }
        showToast(op.isDir ? '目录已删除' : '文件已删除');
        // Same ownership guard as rename/mkdir completions.
        if (this.isOpen && this._tabId === op.tabId && this._path === op.base && !this._viewReq) {
            await this.refresh();
        }
    },

};

// ── Global Transfer Manager ──
const TransferManager = {
    _transfers: [],
    _nextId: 1,
    _history: [],
    _collapsedGroups: new Set(),
    _batchCompletedBytes: 0,
    _completeRingTimer: null,
    _ringCompleteFlash: false,

    _ringApi() {
        return (typeof SftpProgressRing !== 'undefined' && SftpProgressRing)
            || (typeof window !== 'undefined' && window.SftpProgressRing)
            || null;
    },

    _isActive(t) {
        return SftpTransferGuard.isActiveTransfer(t);
    },

    _escAttr(s) {
        return escAttr(s == null ? '' : String(s));
    },

    _activeCount() {
        let count = 0;
        for (const t of this._transfers) {
            if (this._isActive(t)) count++;
        }
        return count;
    },

    _clearRingCompleteFlash() {
        if (this._completeRingTimer) {
            clearTimeout(this._completeRingTimer);
            this._completeRingTimer = null;
        }
        this._ringCompleteFlash = false;
    },

    _triggerRingCompleteFlash() {
        this._clearRingCompleteFlash();
        this._ringCompleteFlash = true;
        this._completeRingTimer = setTimeout(() => {
            this._completeRingTimer = null;
            this._ringCompleteFlash = false;
            this._renderRing(document.getElementById('transfer-btn'));
        }, 1600);
    },

    _computeRingState() {
        const api = this._ringApi();
        if (api && typeof api.computeTransferRingState === 'function') {
            return api.computeTransferRingState(this._transfers, {
                batchCompletedBytes: this._batchCompletedBytes,
                justCompleted: this._ringCompleteFlash,
            });
        }
        const activeCount = this._activeCount();
        if (activeCount === 0) {
            if (this._ringCompleteFlash) {
                return { mode: 'complete', activeCount: 0, percent: 100, transferredBytes: 0, totalBytes: 0, ariaValueText: '传输已完成', tooltip: '传输任务（已完成）' };
            }
            return { mode: 'idle', activeCount: 0, percent: 0, transferredBytes: 0, totalBytes: 0, ariaValueText: '', tooltip: '传输任务' };
        }
        return {
            mode: 'indeterminate',
            activeCount,
            percent: null,
            transferredBytes: 0,
            totalBytes: 0,
            ariaValueText: '正在传输 ' + activeCount + ' 个任务',
            tooltip: '传输任务（进行中 ' + activeCount + '）',
        };
    },

    _renderRing(btn) {
        if (!btn) return;
        const state = this._computeRingState();
        const wasComplete = btn.classList.contains('progress-complete');
        const keepCompleteFade = state.mode === 'idle'
            && (wasComplete || btn.classList.contains('progress-complete-fade'));
        btn.title = state.tooltip;
        btn.classList.toggle('progress-active', state.mode === 'determinate');
        btn.classList.toggle('progress-indeterminate', state.mode === 'indeterminate');
        btn.classList.toggle('progress-complete', state.mode === 'complete');
        btn.classList.toggle('progress-complete-fade', keepCompleteFade);

        const ringEl = typeof btn.querySelector === 'function'
            ? btn.querySelector('.transfer-progress-ring')
            : null;
        if (!ringEl) return;

        const setProgressVar = (val) => {
            if (!ringEl.style) return;
            if (typeof ringEl.style.setProperty === 'function') {
                ringEl.style.setProperty('--transfer-progress', String(val));
            } else {
                ringEl.style['--transfer-progress'] = String(val);
            }
        };
        const removeAttr = (name) => {
            if (typeof ringEl.removeAttribute === 'function') {
                ringEl.removeAttribute(name);
            }
        };

        if (state.mode === 'determinate') {
            ringEl.setAttribute('value', String(state.percent));
            setProgressVar(state.percent);
            ringEl.setAttribute('aria-valuetext', state.ariaValueText);
        } else if (state.mode === 'indeterminate') {
            removeAttr('value');
            setProgressVar(0);
            if (state.ariaValueText) ringEl.setAttribute('aria-valuetext', state.ariaValueText);
            else removeAttr('aria-valuetext');
        } else if (state.mode === 'complete') {
            ringEl.setAttribute('value', '100');
            setProgressVar(100);
            ringEl.setAttribute('aria-valuetext', state.ariaValueText);
        } else {
            ringEl.setAttribute('value', '0');
            // Hold the completed ring at 100 while opacity fades out so it never
            // snaps to accent blue or rewinds visually to 0% mid-fade.
            if (!keepCompleteFade) setProgressVar(0);
            removeAttr('aria-valuetext');
        }
    },

    // Session display name for a transfer owner (snapshotted at add/complete
    // time so closed sessions still group correctly afterwards).
    _sessionLabel(tabId) {
        // A split tab's own tabId is structurally null (the session lives on
        // its panes), so panes must be searched first — same lookup order as
        // _findSessionOwner in ipc.js.
        for (const tab of (TabManager.tabs || [])) {
            if (tab.splitRoot) {
                const pane = getAllPanes(tab).find(p => p.tabId === tabId);
                if (pane) return pane.name || tab.name || tab.host || tabId;
            } else if (tab.tabId === tabId) {
                return tab.name || tab.host || tabId;
            }
        }
        return '已关闭会话';
    },

    add(name, type, tabId, localPath, remotePath) {
        this._clearRingCompleteFlash();
        const id = this._nextId++;
        this._transfers.push({ id, name, type, tabId, localPath, remotePath, sessionLabel: this._sessionLabel(tabId), transferred: 0, total: 0, done: false, cancelled: false, startTime: Date.now(), _lastUpdate: Date.now(), _lastBytes: 0, _speed: 0 });
        this._render();
        this._syncButtonVisibility();
        showToast(type === 'download' ? '开始下载: ' + name : '开始上传: ' + name);
        return id;
    },

    // Does an upload still in flight target exactly this remote path? The
    // panel listing cannot see it (the file only appears once the transfer
    // completes), so the upload conflict gate asks here — two concurrent
    // uploads to one target finalize independently and the later one silently
    // replaces the earlier one's data. Both sides are normalized so textual
    // aliases of one target ('/srv/app//f', '/srv/./app/f') still collide.
    hasPendingUploadTo(tabId, remotePath) {
        const target = normalizeRemotePath(remotePath);
        return this._transfers.some(t => t.type === 'upload' && this._isActive(t)
            && t.tabId === tabId && normalizeRemotePath(t.remotePath) === target);
    },

    update(id, transferred, total) {
        const t = this._transfers.find(x => x.id === id);
        if (!t) return;
        t.transferred = transferred;
        t.total = total;
        // Speed is smoothed with a continuous-time EMA (0.6s time constant)
        // inside update() rather than render, so _renderPanel() stays pure,
        // smoothing stays invariant across 50ms progress ticks, and group rates
        // reflect the current tick immediately without distorting dt on UI toggles.
        if (this._isActive(t)) {
            const now = Date.now();
            if (!Number.isFinite(t._lastUpdate)) {
                t._lastUpdate = now;
                t._lastBytes = Number(t.transferred) || 0;
            } else {
                const dt = (now - t._lastUpdate) / 1000;
                if (dt > 0.05) {
                    const inst = Math.max(0, (Number(t.transferred) || 0) - (Number(t._lastBytes) || 0)) / dt;
                    const alpha = 1 - Math.exp(-dt / 0.6);
                    t._speed = t._speed > 0 ? t._speed * (1 - alpha) + inst * alpha : inst;
                    t._lastUpdate = now;
                    t._lastBytes = Number(t.transferred) || 0;
                }
            }
        }
        // Throttled rendering: sftp-progress events arrive far faster than the eye can perceive,
        // and rebuilding the whole panel per event makes the speed/progress text flicker;
        // coalescing to one render per 300ms keeps speed and progress visually stable
        if (this._panelTimer) return;
        this._panelTimer = setTimeout(() => {
            this._panelTimer = null;
            this._render();
        }, 300);
    },

    complete(id) {
        const t = this._transfers.find(x => x.id === id);
        if (!t) return;
        const rawTotal = Number(t.total);
        const rawTransferred = Number(t.transferred);
        const safeTotal = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0;
        const safeTransferred = Number.isFinite(rawTransferred) && rawTransferred > 0 ? rawTransferred : 0;
        const completedSize = Math.max(safeTotal, safeTransferred);
        t.done = true;
        // Save to in-memory history (lost on app restart, kept during session);
        // tabId + label snapshot keeps the session grouping intact after close
        this._history.unshift({ name: t.name, type: t.type, total: t.total, localPath: t.localPath, tabId: t.tabId, sessionLabel: t.sessionLabel, completedAt: Date.now() });
        if (this._history.length > 50) this._history.length = 50;
        // The history record is the single representation from here on:
        // keeping the entry in the active list as well listed and counted it
        // twice until the removal timer fired (P3-06).
        this._transfers = this._transfers.filter(x => x.id !== id);
        if (this._activeCount() > 0) {
            if (completedSize > 0) {
                this._batchCompletedBytes += completedSize;
            }
            this._clearRingCompleteFlash();
        } else {
            this._batchCompletedBytes = 0;
            this._triggerRingCompleteFlash();
        }
        this._render();
        this._syncButtonVisibility();
        showToast((t.type === 'download' ? '下载完成: ' : '上传完成: ') + t.name);
    },

    cancel(id) {
        const t = this._transfers.find(x => x.id === id);
        if (!t) return;
        const wasActive = this._isActive(t);
        t.cancelled = true;
        if (wasActive && this._activeCount() === 0) {
            this._batchCompletedBytes = 0;
            this._clearRingCompleteFlash();
        }
        ipcRenderer.send('sftp-cancel-transfer', { tabId: t.tabId, transferId: id });
        this._render();
        setTimeout(() => this.remove(id), 1000);
    },

    remove(id) {
        const removed = this._transfers.find(x => x.id === id);
        const wasActive = this._isActive(removed);
        this._transfers = this._transfers.filter(x => x.id !== id);
        if (this._activeCount() === 0) {
            this._batchCompletedBytes = 0;
            if (wasActive || (this._transfers.length === 0 && this._history.length === 0)) {
                this._clearRingCompleteFlash();
            }
        }
        this._render();
        this._syncButtonVisibility();
    },

    _render() {
        // Top-bar button: count badge + progress ring + legacy activity dot
        // (dot stays toggled for state parity while CSS suppresses it when the
        // ring is active).
        const btn = document.getElementById('transfer-btn');
        if (btn) {
            const active = this._activeCount();
            const isMulti = active >= 2;
            btn.classList.toggle('count-multi', isMulti);
            const countEl = btn.querySelector('.transfer-count');
            if (countEl) {
                const prevCount = countEl.textContent;
                countEl.textContent = active > 0 ? active : '';
                if (isMulti) countEl.setAttribute('data-badge', active > 9 ? '9+' : String(active));
                else countEl.removeAttribute('data-badge');
                if (active > 0 && String(active) !== prevCount) {
                    countEl.classList.remove('pulse');
                    void countEl.offsetWidth;
                    countEl.classList.add('pulse');
                }
            }
            const panelOpen = document.getElementById('transfer-panel')?.classList.contains('open');
            btn.classList.toggle('has-active', active > 0 && !panelOpen);
            this._renderRing(btn);
        }
        // update panel content
        const panel = document.getElementById('transfer-panel');
        if (panel && panel.classList.contains('open')) {
            this._renderPanel();
        }
    },

    // Bar-button visibility (accepted-prototype semantics): records OR an
    // open flyout keep the button mounted; with both gone it hides. Clearing
    // the last record while the flyout is open therefore keeps the button
    // (and the flyout) — only the user closing the flyout with nothing left
    // hides it again (closePanel re-runs this).
    _syncButtonVisibility() {
        const btn = document.getElementById('transfer-btn');
        if (!btn) return;
        const empty = this._transfers.length === 0 && this._history.length === 0;
        const panelOpen = !!document.getElementById('transfer-panel')?.classList.contains('open');
        btn.classList.toggle('visible', !empty || panelOpen);
    },

    openPanel() {
        this._renderPanel();
        const panel = document.getElementById('transfer-panel');
        const win = document.getElementById('transfer-window');
        panel.classList.add('open');
        // Flyout anchors below its titlebar button (bottom-left aligned,
        // WinUI MenuFlyout style), not centered like the old status-bar panel.
        const btn = document.getElementById('transfer-btn');
        if (btn && win) {
            const r = btn.getBoundingClientRect();
            win.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 380)) + 'px';
            win.style.right = 'auto';
        }
        btn?.classList.remove('has-active'); // dot hides while the flyout is open
        this._syncButtonVisibility(); // an open flyout always keeps the button
    },

    // The titlebar button is a toggle (prototype open-transfers semantics).
    togglePanel() {
        if (document.getElementById('transfer-panel')?.classList.contains('open')) this.closePanel();
        else this.openPanel();
    },

    closePanel() {
        document.getElementById('transfer-panel').classList.remove('open');
        this._render(); // re-evaluate the activity dot now that the flyout closed
        this._syncButtonVisibility(); // empty + closed → the button may hide now
    },

    toggleGroup(tabId) {
        if (!this._collapsedGroups.delete(tabId)) this._collapsedGroups.add(tabId);
        this._renderPanel();
    },

    expandAll() { this._collapsedGroups.clear(); this._renderPanel(); },
    collapseAll() { this._groups().forEach(g => this._collapsedGroups.add(g.tabId)); this._renderPanel(); },

    // Bulk-clear the finished records (accepted prototype's「清除已完成」):
    // done/cancelled in-flight entries and the whole history go, active
    // transfers stay.
    clearDone() {
        this._transfers = this._transfers.filter(t => this._isActive(t));
        this._history = [];
        if (this._activeCount() === 0) {
            this._batchCompletedBytes = 0;
            this._clearRingCompleteFlash();
        }
        // Drop collapse state of groups that no longer have any record
        // (only active entries remain as group owners after the wipe).
        const live = new Set(this._transfers.map(t => t.tabId));
        this._collapsedGroups.forEach(id => { if (!live.has(id)) this._collapsedGroups.delete(id); });
        this._render();
        this._syncButtonVisibility();
        showToast('已清除已完成的传输记录');
    },

    // Group transfers by owning session, first-seen order (active entries
    // establish group order; history-only groups follow). Order never jumps
    // while transfers progress — ported from the Flutter flyout semantics.
    _groups() {
        const order = [];
        const activeBy = new Map();
        const historyBy = new Map();
        const owner = (tabId, label) => {
            if (!activeBy.has(tabId)) { order.push(tabId); activeBy.set(tabId, []); historyBy.set(tabId, []); }
        };
        for (const t of this._transfers) { owner(t.tabId); activeBy.get(t.tabId).push(t); }
        for (const h of this._history) { owner(h.tabId || 'history'); historyBy.get(h.tabId || 'history').push(h); }
        return order.map(tabId => {
            const active = activeBy.get(tabId);
            const rate = active.reduce((sum, t) => sum + (this._isActive(t) ? (t._speed || 0) : 0), 0);
            const uploads = active.filter(t => t.type === 'upload' && this._isActive(t)).length;
            const running = active.filter(t => this._isActive(t)).length;
            // Transfer direction indicator (download / upload / mixed) as inline SVG
            const dirIcon = running === 0 ? '' : uploads === 0 ? '<span class="ic-green">' + Icons.iconSvg('arrow-down', 12) + '</span>' : uploads === running ? '<span class="ic-accent">' + Icons.iconSvg('arrow-up', 12) + '</span>' : '<span class="ic-accent">' + Icons.iconSvg('arrow-up-down', 12) + '</span>';
            return {
                tabId,
                label: (active[0] || historyBy.get(tabId)[0] || {}).sessionLabel || '已关闭会话',
                active, history: historyBy.get(tabId), rate, dirIcon, running,
            };
        });
    },

    _findActionTarget(target, boundary) {
        let cur = target;
        while (cur && cur !== boundary) {
            if (typeof cur.getAttribute === 'function') {
                const action = cur.getAttribute('data-action');
                if (action) return { el: cur, action };
            } else if (cur.dataset && cur.dataset.action) {
                return { el: cur, action: cur.dataset.action };
            }
            cur = cur.parentElement || cur.parentNode || null;
        }
        return null;
    },

    _readAttr(el, attrName, datasetKey) {
        if (!el) return null;
        if (typeof el.getAttribute === 'function') {
            const val = el.getAttribute(attrName);
            if (val !== null && val !== undefined) return val;
        }
        if (el.dataset && Object.prototype.hasOwnProperty.call(el.dataset, datasetKey)) {
            return el.dataset[datasetKey];
        }
        return null;
    },

    _readNonNegativeIntAttr(el, attrName, datasetKey) {
        const raw = this._readAttr(el, attrName, datasetKey);
        if (raw === null || raw === undefined) return null;
        const trimmed = String(raw).trim();
        if (!trimmed) return null;
        const num = Number(trimmed);
        return Number.isInteger(num) && num >= 0 ? num : null;
    },

    _HEADER_ACTION_HANDLERS: {
        'clear-done'(mgr) { mgr.clearDone(); },
        'expand-all'(mgr) { mgr.expandAll(); },
        'collapse-all'(mgr) { mgr.collapseAll(); },
    },

    _BODY_ACTION_HANDLERS: {
        'toggle-group'(mgr, el) {
            const groupId = mgr._readAttr(el, 'data-group-id', 'groupId');
            if (groupId !== null && groupId !== undefined) mgr.toggleGroup(groupId);
        },
        'remove'(mgr, el) {
            const id = mgr._readNonNegativeIntAttr(el, 'data-transfer-id', 'transferId');
            if (id !== null) mgr.remove(id);
        },
        'cancel'(mgr, el) {
            const id = mgr._readNonNegativeIntAttr(el, 'data-transfer-id', 'transferId');
            if (id !== null) mgr.cancel(id);
        },
        'open-in-explorer'(mgr, el) {
            const idx = mgr._readNonNegativeIntAttr(el, 'data-history-index', 'historyIndex');
            if (idx !== null) mgr.openInExplorer(idx);
        },
        'remove-history'(mgr, el) {
            const idx = mgr._readNonNegativeIntAttr(el, 'data-history-index', 'historyIndex');
            if (idx !== null) mgr.removeHistory(idx);
        },
    },

    _dispatchDelegatedAction(handlers, hit) {
        if (!hit || !Object.prototype.hasOwnProperty.call(handlers, hit.action)) return;
        handlers[hit.action](this, hit.el);
    },

    _bindPanelDelegation(body, actionsEl) {
        if (actionsEl && !actionsEl._transferActionsBound && typeof actionsEl.addEventListener === 'function') {
            actionsEl._transferActionsBound = true;
            actionsEl.addEventListener('mousedown', (e) => {
                if (this._findActionTarget(e && e.target, actionsEl)) {
                    e.preventDefault?.();
                }
            });
            actionsEl.addEventListener('click', (e) => {
                const hit = this._findActionTarget(e && e.target, actionsEl);
                this._dispatchDelegatedAction(this._HEADER_ACTION_HANDLERS, hit);
            });
        }
        if (body && !body._transferBodyBound && typeof body.addEventListener === 'function') {
            body._transferBodyBound = true;
            body.addEventListener('mousedown', (e) => {
                const hit = this._findActionTarget(e && e.target, body);
                if (hit && hit.el && (hit.el.tagName === 'BUTTON' || hit.el.classList?.contains('transfer-item-btn'))) {
                    e.preventDefault?.();
                }
            });
            body.addEventListener('click', (e) => {
                const hit = this._findActionTarget(e && e.target, body);
                this._dispatchDelegatedAction(this._BODY_ACTION_HANDLERS, hit);
            });
        }
    },

    _renderPanel() {
        const body = document.getElementById('transfer-panel-body');
        const countEl = document.getElementById('transfer-header-count');
        const actionsEl = document.getElementById('transfer-header-actions');
        this._bindPanelDelegation(body, actionsEl);
        const groups = this._groups();
        const activeTotal = groups.reduce((s, g) => s + g.running, 0);
        if (countEl) {
            countEl.textContent = String(activeTotal);
            countEl.classList.toggle('live', activeTotal > 0);
        }
        if (actionsEl) {
            // The clear-done affordance appears only when something finished
            // is actually listed (done/cancelled/failed entries or history); the
            // expand/collapse pair only when more than one group exists.
            // Assign innerHTML only when the markup CHANGED: _render runs on
            // the 300ms progress throttle, and rebuilding the action row each
            // tick swallows clicks mid-press and kills hover feedback.
            const hasDone = this._transfers.some(t => !this._isActive(t)) || this._history.length > 0;
            const html =
                (hasDone ? '<button class="transfer-group-btn" data-action="clear-done">清除已完成</button>' : '') +
                (groups.length > 1
                    ? '<button class="transfer-group-btn" data-action="expand-all">全部展开</button>' +
                      '<button class="transfer-group-btn" data-action="collapse-all">全部折叠</button>'
                    : '');
            if (actionsEl._lastActionsHtml !== html) {
                actionsEl._lastActionsHtml = html;
                actionsEl.innerHTML = html;
            }
        }
        let html = '';
        for (const g of groups) {
            const collapsed = this._collapsedGroups.has(g.tabId);
            const rateText = g.running > 0 && g.rate > 0 ? g.dirIcon + ' ' + formatSize(g.rate) + '/s' : '';
            html += '<div class="transfer-group">' +
                '<div class="transfer-group-header" data-action="toggle-group" data-group-id="' + this._escAttr(g.tabId) + '">' +
                    '<span class="transfer-group-caret">' + (collapsed ? Icons.iconSvg('chevron-right', 12) : Icons.iconSvg('chevron-down', 12)) + '</span>' +
                    '<span class="transfer-group-name">' + escHtml(g.label) + '</span>' +
                    '<span class="transfer-group-count">' + (g.active.length + g.history.length) + '</span>' +
                    (rateText ? '<span class="transfer-group-rate">' + rateText + '</span>' : '') +
                '</div>';
            if (!collapsed) {
                html += '<div class="transfer-group-body">';
                for (const t of g.active) html += this._activeItemHtml(t);
                for (let i = 0; i < g.history.length; i++) {
                    // history index is global (removeHistory splices by it)
                    const globalIdx = this._history.indexOf(g.history[i]);
                    html += this._historyItemHtml(g.history[i], globalIdx);
                }
                html += '</div>';
            }
            html += '</div>';
        }
        body.innerHTML = html || '<div class="transfer-empty">暂无传输记录</div>';
    },

    _activeItemHtml(t) {
        const pct = t.total > 0 ? Math.min(100, (t.transferred / t.total) * 100) : 0;
        const icon = t.type === 'download' ? Icons.iconSvg('download', 14) : Icons.iconSvg('upload', 14);
        const barClass = t.cancelled ? 'cancelled' : t.done ? 'done' : '';
        // Delegated mousedown on #transfer-panel-body suppresses focus shift so
        // clicking item buttons never pulls keyboard focus off the terminal.
        const btn = t.done
            ? '<button class="transfer-item-btn" data-action="remove" data-transfer-id="' + this._escAttr(t.id) + '">' + Icons.iconSvg('check', 12) + '</button>'
            : !this._isActive(t)
                ? '<button class="transfer-item-btn" data-action="remove" data-transfer-id="' + this._escAttr(t.id) + '">' + Icons.iconSvg('x', 12) + '</button>'
                : '<button class="transfer-item-btn" data-action="cancel" data-transfer-id="' + this._escAttr(t.id) + '">' + Icons.iconSvg('x', 12) + '</button>';
        const speed = this._isActive(t) ? (t._speed || 0) : 0;
        const speedText = t.done ? '完成' : t.cancelled ? '已取消' : (t.failed || t.error ? '失败' : (speed > 0 ? formatSize(speed) + '/s' : '0 B/s'));
        // 4px bar with eased width transitions (Flutter TransferProgressBar:
        // 0.001-equivalent dead zone is covered by the 300ms render throttle)
        return '<div class="transfer-item">' +
            '<span class="transfer-item-icon">' + icon + '</span>' +
            '<div class="transfer-item-main">' +
                '<div class="transfer-item-name">' + escHtml(t.name) + '</div>' +
                '<div class="transfer-item-bar"><div class="transfer-item-bar-fill ' + barClass + '" style="width:' + pct.toFixed(1) + '%"></div></div>' +
                '<div class="transfer-item-meta">' +
                    '<span>' + formatSize(t.transferred) + ' / ' + formatSize(t.total) + '</span>' +
                    '<span class="speed">' + speedText + '</span>' +
                '</div>' +
            '</div>' +
            btn +
        '</div>';
    },

    _historyItemHtml(h, globalIdx) {
        const icon = h.type === 'download' ? Icons.iconSvg('download', 14) : Icons.iconSvg('upload', 14);
        const canOpen = h.type === 'download' && h.localPath;
        const idxAttr = this._escAttr(globalIdx);
        return '<div class="transfer-item"' + (canOpen ? ' style="cursor:pointer" data-action="open-in-explorer" data-history-index="' + idxAttr + '"' : '') + '>' +
            '<span class="transfer-item-icon">' + icon + '</span>' +
            '<div class="transfer-item-main">' +
                '<div class="transfer-item-name">' + escHtml(h.name) + '</div>' +
                '<div class="transfer-item-meta">' +
                    '<span>' + formatSize(h.total) + '</span>' +
                    '<span class="speed">' + formatDate(h.completedAt) + '</span>' +
                '</div>' +
            '</div>' +
            (canOpen ? '<button class="transfer-item-btn" data-action="open-in-explorer" data-history-index="' + idxAttr + '" title="打开所在文件夹">' + Icons.iconSvg('folder-open', 13) + '</button>' : '') +
            '<button class="transfer-item-btn" data-action="remove-history" data-history-index="' + idxAttr + '" title="删除记录">' + Icons.iconSvg('x', 12) + '</button>' +
        '</div>';
    },

    removeHistory(index) {
        this._history.splice(index, 1);
        if (this._activeCount() === 0 && this._transfers.length === 0 && this._history.length === 0) {
            this._batchCompletedBytes = 0;
            this._clearRingCompleteFlash();
        }
        this._render();
        this._syncButtonVisibility();
    },

    openInExplorer(index) {
        const h = this._history[index];
        if (h && h.localPath) {
            ipcRenderer.send('open-in-explorer', { path: h.localPath });
        }
    },

    // Non-modal flyout: a click anywhere outside the window (and outside the
    // titlebar button that opens it) closes the flyout while the click keeps
    // falling through to whatever was underneath — no preventDefault, no
    // stopPropagation, so a click on a pane still focuses it.
    _onDocClick(e) {
        const panel = document.getElementById('transfer-panel');
        if (!panel || !panel.classList.contains('open')) return;
        if (!e || !e.target) return;
        const win = document.getElementById('transfer-window');
        const btn = document.getElementById('transfer-btn');
        const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
        if (win && (win.contains(e.target) || (path && path.includes(win)))) return;
        if (btn && (btn.contains(e.target) || (path && path.includes(btn)))) return;
        this.closePanel();
    },
};

// The click-outside closer itself (bubble phase; the flyout's own clicks are
// filtered by _onDocClick's contains checks, not by stopping propagation).
document.addEventListener('click', (e) => TransferManager._onDocClick(e));

// SFTP transfer progress
ipcRenderer.on('sftp-progress', (event, { tabId, transferred, total, transferId }) => {
    TransferManager.update(transferId, transferred, total);
});

// SFTP cwd follow: auto-navigate when the SSH terminal cd's. Ownership rules:
// only the OPEN panel's own live session follows (background other-session
// events never steer it), pinned sessions stay fixed, and an in-progress
// breadcrumb path edit must not be destroyed by a follow re-render. On SSH
// reconnect with a remembered directory, the newly spawned login shell emits a
// one-shot startup OSC 7 for $HOME before the user runs any command; consume
// that initial report once so it does not overwrite the restored directory.
ipcRenderer.on('sftp-cwd-changed', (event, { tabId, cwd } = {}) => {
    if (!tabId || !SFTP._isValidRemotePath(cwd)) return;
    const isDead = SFTP._tabId === tabId && SFTP._sessionDead;
    const info = SFTP._findSessionOwner(tabId);
    const liveOwner = !isDead && info && info.owner.connected !== false
        && info.owner.type !== 'local' && info.tab.type !== 'settings';
    // Record the terminal shell's latest reported directory onto the owning
    // wrapper BEFORE checking pin state or panel open state so SSH reconnect
    // restores the terminal's own directory even when SFTP is pinned or closed.
    if (liveOwner) {
        SFTP._recordTerminalCwd(tabId, cwd, info);
    }
    if (SFTP._suppressInitialCwd.has(tabId)) {
        SFTP._suppressInitialCwd.delete(tabId);
        return;
    }
    if (SFTP._isPinned(tabId)) return;
    if (SFTP.isOpen && SFTP._tabId === tabId) {
        if (!SFTP._editingPath && !SFTP._sessionDead) {
            SFTP.navigate(cwd, { follow: true });
        }
        return;
    }
    if (!liveOwner) return;
    delete SFTP._reconnectRestore[tabId];
    SFTP._recordSessionPath(tabId, cwd, info);
});

// Mid-session channel death recovery: an established SFTP channel killed on
// the server (e.g. a subsystem restart) is rebuilt on demand and the failed
// op retried once; the backend emits this after a successful rebuild so the
// recovery is visible like the reconnect toasts.
ipcRenderer.on('sftp-channel-rebuilt', () => {
    showToast('SFTP 通道已断开，已自动重建');
});

// SFTP session death: a mid-session disconnect leaves the panel bound to a
// dead backend id — every command would reject with "会话不可用" while the
// listing still showed the dead session's files. When the disconnect reason
// for the panel's own session lands (same gating as the terminal's reason
// line in ipc.js: user-initiated closes are excluded) and that session is
// already marked disconnected, the panel switches to the explicit dead
// state instead of keeping the stale listing.
ipcRenderer.on('ssh-disconnect-reason', (event, { tabId, kind, reason } = {}) => {
    if (kind === 'closed' || !reason) return;
    if (!SFTP.isOpen || SFTP._tabId !== tabId) return;
    // The reason event can race ahead of ssh-disconnected (which flips the
    // connected flag): only an owner that is already in the disconnected
    // state counts as dead; an id no tab owns anymore cannot be alive.
    let dead = true;
    for (const tab of TabManager.tabs) {
        if (tab.splitRoot) {
            const pane = getAllPanes(tab).find(p => p.tabId === tabId);
            if (!pane) continue;
            // Owner-level gate (same predicate as the terminal's reason line
            // in ipc.js): a split tab aggregates connected across panes, so a
            // live sibling would otherwise keep THIS dead session's panel
            // looking alive. connected === false means the pane's own session
            // is confirmed disconnected (undefined = the flip has not landed).
            dead = pane.connected === false;
        } else if (tab.tabId !== tabId) {
            continue;
        } else {
            dead = !tab.connected;
        }
        break;
    }
    if (dead) SFTP._markSessionDead();
});

// ── SFTP drag-and-drop upload (drop files onto the panel to upload into the current remote directory) ──
(() => {
    const win = document.querySelector('#overlay-sftp .sftp-window');
    if (!win) return;
    // Tauri (WebView2) has no webUtils.getPathForFile; file paths come from window-level tauri://drag-* events instead
    const isTauri = !!(window.__TAURI__ && window.__TAURI__.event);
    let dragDepth = 0;

    // Handle a batch of local paths uniformly: reject folders + upload files one by one
    async function _handleDroppedPaths(paths) {
        // Same ownership contract as upload(): one snapshot for the whole batch,
        // taken synchronously at drop time (uploads still start concurrently).
        const owner = SFTP._captureUploadOwner();
        if (!owner) return;
        // Same-basename refusal as the toolbar upload() (same-basename files
        // in one batch would silently overwrite each other).
        const dups = SFTP._duplicateBasenames(paths);
        if (dups.length) {
            showToast('同批上传中存在同名文件: ' + dups.join('、') + '，将互相覆盖；请分批上传', true);
            return;
        }
        // Same-name overwrite gate as the toolbar upload(): one confirmation
        // for the whole batch, judged against the listing being dropped onto.
        const conflicts = SFTP._uploadConflictCount(owner, paths);
        if (conflicts > 0 && !(await SFTP._confirmUploadOverwrite(conflicts))) return;
        for (const p of (paths || [])) {
            if (!p) continue;
            // The renderer fs shim's statSync is a stub whose isDirectory() is
            // always false, so folders are detected through the backend BEFORE
            // a transfer entry and its toasts are created; a failed stat falls
            // through to the backend's own init guard (the backstop).
            try {
                const st = await ipcRenderer.invoke('local-path-stat', { path: p });
                if (st && st.isDir) {
                    showToast('暂不支持上传文件夹: ' + String(p).split(/[\\/]/).pop(), true);
                    continue;
                }
            } catch (err) {}
            SFTP.uploadLocal(p, owner);
        }
    }

    // Tauri drag events are window-level, so we must check whether the drop point falls inside the SFTP panel
    // Note: payload.position is in physical pixels; divide by devicePixelRatio to get CSS coordinates
    function _pointInPanel(x, y) {
        const dpr = window.devicePixelRatio || 1;
        const el = document.elementFromPoint(x / dpr, y / dpr);
        return !!(el && win.contains(el));
    }

    win.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; win.classList.add('drag-over'); });
    win.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    win.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; win.classList.remove('drag-over'); } });
    win.addEventListener('drop', e => {
        e.preventDefault();
        dragDepth = 0;
        win.classList.remove('drag-over');
        if (isTauri) return; // under Tauri, dataTransfer.files has no paths; use the tauri://drag-drop event instead
        if (!SFTP.isOpen || !SFTP._tabId) return;
        [...(e.dataTransfer.files || [])].forEach(f => {
            // Electron 32+ removed File.path; must use webUtils.getPathForFile
            let localPath = '';
            try { localPath = webUtils.getPathForFile(f); } catch(err) {}
            if (!localPath) return;
            _handleDroppedPaths([localPath]);
        });
    });

    if (isTauri) {
        const tauriEvent = window.__TAURI__.event;
        // highlight while hovering over the panel (drag-over payload only carries position)
        tauriEvent.listen('tauri://drag-over', (event) => {
            const pos = event.payload && event.payload.position;
            if (pos && _pointInPanel(pos.x, pos.y)) win.classList.add('drag-over');
            else win.classList.remove('drag-over');
        });
        // dragged out of the window / cancelled
        tauriEvent.listen('tauri://drag-leave', () => { win.classList.remove('drag-over'); });
        // drop: upload only when released inside the panel
        tauriEvent.listen('tauri://drag-drop', (event) => {
            win.classList.remove('drag-over');
            const payload = event.payload || {};
            const pos = payload.position;
            if (pos && !_pointInPanel(pos.x, pos.y)) return;
            _handleDroppedPaths(payload.paths);
        });
    }
})();

// ── SFTP dock width drag ──
// Pointer capture on the handle, applied as a CSS var on #main-area so the
// dock width and the terminal inset follow the same value. The clamp keeps
// 220-480px AND never widens past the main area minus 240px of terminal (the
// same bound the CSS min() enforces). Each rAF writes the var and live-fits
// the active tab's terminals with a same-frame repaint (_fitActiveTabSync):
// the grid follows the pointer in single-column steps with clear+repaint kept
// atomic per frame, instead of one re-grid jump ~320ms after release (whose
// cleared-canvas frame read as a flash). Observer fits stay suppressed while
// dragging (_sftpAnimating, same contract as the open/close animation) so the
// drag path is the only resizer; a final settle pass remains as the
// authoritative net. The handle is keyboard-operable too (Left/Right move it
// by 16px).
(() => {
    const handle = document.getElementById('sftp-resize');
    const main = document.getElementById('main-area');
    if (!handle || !main) return;
    const clamp = (w, rect) => Math.round(Math.min(480, Math.max(220, Math.min(w, rect.width - 240))));
    handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        try { handle.setPointerCapture(e.pointerId); } catch (err) {}
        handle.classList.add('dragging');
        // A pending open/close animation must not fight the pointer (its
        // width transition would lag behind the drag); from here to pointerup
        // the drag alone owns the suppression flag.
        SFTP._cancelDockAnim();
        _sftpResizing = true;
        _sftpAnimating = true;
        // The window does not move while the handle is captured: cache the
        // rect once instead of re-reading it on every pointermove.
        const rect = main.getBoundingClientRect();
        // rAF throttle: at most one --sftp-width write per frame, always at
        // the latest pointer position (moves during a pending frame update
        // the value the frame will write, never get dropped).
        let rafPending = false;
        let pendingWidth = null;
        const onMove = (ev) => {
            // The handle lives in the 12px gutter left of the panel; subtract
            // half the gutter so the handle midpoint tracks the cursor.
            pendingWidth = clamp(rect.right - ev.clientX - 6, rect);
            if (rafPending) return;
            rafPending = true;
            requestAnimationFrame(() => {
                rafPending = false;
                main.style.setProperty('--sftp-width', pendingWidth + 'px');
                if (typeof _fitActiveTabSync === 'function') _fitActiveTabSync();
            });
        };
        const onUp = () => {
            handle.classList.remove('dragging');
            handle.removeEventListener('pointermove', onMove);
            handle.removeEventListener('pointerup', onUp);
            handle.removeEventListener('pointercancel', onUp);
            _sftpResizing = false;
            // A dock open/close animation scheduled DURING the drag still
            // owns the flag — its timer performs the final clear + settle.
            if (SFTP._dockAnimTimer) return;
            _sftpAnimating = false;
            // Land the written position immediately; a move rAF still queued
            // past this point fits once more with the latest pendingWidth.
            if (typeof _fitActiveTabSync === 'function') _fitActiveTabSync();
            const tab = (typeof TabManager !== 'undefined') ? TabManager.getActive() : null;
            if (tab && typeof _scheduleSettleResize === 'function') _scheduleSettleResize(tab);
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
        handle.addEventListener('pointercancel', onUp);
    });
    // Keyboard resize: Left moves the handle left (dock grows), Right shrinks
    // it; same clamp and live-fit as the drag. The observers still fire for
    // the same change (no drag suppression here) — their fit no-ops on the
    // already-matching dimensions.
    handle.addEventListener('keydown', (e) => {
        let delta = 0;
        if (e.key === 'ArrowLeft') delta = 16;
        else if (e.key === 'ArrowRight') delta = -16;
        else return;
        e.preventDefault();
        const rect = main.getBoundingClientRect();
        const cur = parseFloat(main.style.getPropertyValue('--sftp-width')) || 320;
        main.style.setProperty('--sftp-width', clamp(cur + delta, rect) + 'px');
        if (typeof _fitActiveTabSync === 'function') _fitActiveTabSync();
    });
})();

// ── SFTP blank-area context menu ──
// Right-click on the listing's empty space (below/around the rows, including
// the empty-directory message) offers the directory-level actions. Rows and
// text controls never reach this handler: rows stop propagation in their own
// contextmenu listener and text controls are claimed earlier by the
// capture-phase app edit menu.
//
// OWNERSHIP: the operation target is captured at RIGHT-CLICK time
// ({tabId, base, names, ready} — the upload-owner contract). Actions must
// never re-read the panel at action time: a cwd follow or a rebind while the
// menu was open must not redirect them at the new view. Mutations (and
// refresh) are only OFFERED on a live, fully listed view with no view
// request in flight — an UNLISTED panel (fresh open, mid-navigation swap)
// or a dead session gets no fake-available items; a LISTED empty directory
// is a perfectly valid target. An action captured on a settled view is
// refused once that view re-pends (a refresh here would supersede the newer
// navigation and snap the view back).
(() => {
    const body = document.getElementById('sftp-body');
    if (!body) return;
    body.addEventListener('contextmenu', (e) => {
        const t = e.target;
        if (t && t !== body && t.closest && t.closest('.sftp-item')) return; // a row handled it
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return; // text menu territory
        e.preventDefault();
        const snap = {
            tabId: SFTP._tabId,
            base: SFTP._path,
            names: new Set(SFTP._files.map(f => f.name)),
            // A pending view request (open/navigate/follow in flight) means
            // the panel shows a loading swap, not a listing — _listed still
            // carries the PREVIOUS listing's flag, so it is not enough.
            ready: !!(SFTP._tabId && SFTP._listed && !SFTP._sessionDead && SFTP.isOpen && !SFTP._viewReq),
        };
        // Strict action-time liveness: the view must still be the very one
        // the menu was opened on, and it must still be that view's SETTLED
        // listing (listed, nothing newer in flight, alive).
        const live = () => SFTP.isOpen && SFTP._tabId === snap.tabId && SFTP._path === snap.base
            && SFTP._listed && !SFTP._sessionDead && !SFTP._viewReq;
        ContextMenu.show(e.clientX, e.clientY, [
            {
                label: '新建目录',
                disabled: !snap.ready,
                action: () => { if (live()) SFTP.mkdir(); },
            },
            {
                label: '上传',
                disabled: !snap.ready,
                // The batch owner is the snapshot; upload() must not
                // re-capture the (possibly rebound) current view. The
                // snapshot alone is not enough though: a view request
                // pending at ACTION time (cwd follow/navigate mid-menu)
                // blocks the batch too.
                action: () => { if (snap.ready && !SFTP._viewReq) SFTP._bg(SFTP.upload({ tabId: snap.tabId, path: snap.base, names: snap.names })); },
            },
            {
                label: '刷新',
                disabled: !snap.ready,
                action: () => { if (live()) SFTP._bg(SFTP.refresh()); },
            },
        ]);
    });
})();

