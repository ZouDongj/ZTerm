// ZTerm - global SFTP transfer manager and flyout UI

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
            Promise.resolve(ipcRenderer.invoke('open-in-explorer', { path: h.localPath }))
                .then(res => {
                    if (res && (res.ok === false || res.error)) {
                        if (typeof showToast === 'function') {
                            showToast('无法打开所在文件夹：' + (res.error || '未知错误'), true);
                        }
                    }
                })
                .catch(err => {
                    const detail = err && err.message ? err.message : String(err);
                    if (typeof showToast === 'function') {
                        showToast('无法打开所在文件夹：' + detail, true);
                    }
                });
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
