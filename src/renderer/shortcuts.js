// ZTerm - shortcut registry + dispatch + customization UI + data directory/about page (pure logic lives in shortcut-utils.js, loaded first by renderer.html)
// ── Keyboard shortcuts ──
// Capture-phase handler for keys that terminal would otherwise eat
// ── Keyboard shortcuts ──
// Must intercept in the capture phase: xterm turns F2/Ctrl+Shift+W/Ctrl+Tab etc. into escape sequences
// and calls stopPropagation, so bubble-phase listeners never fire while the terminal is focused.
function _comboFromEvent(e) {
    return comboFromEvent(e);
}

// Default shortcut bindings (user-defined overrides live in _settingsConfig.shortcuts)
const DEFAULT_SHORTCUTS = {
    newTab: 'Ctrl+Shift+N',
    sshPanel: 'Ctrl+Shift+S',
    openSettings: 'Ctrl+,',
    closeTab: 'Ctrl+Shift+W',
    closePane: 'Alt+Shift+W',
    nextTab: 'Ctrl+Tab',
    prevTab: 'Ctrl+Shift+Tab',
    renameTab: 'F2',
    splitH: 'Ctrl+Shift+H',
    splitV: 'Ctrl+Shift+V',
    maximizePane: 'Alt+Shift+Enter',
    extractPane: 'Ctrl+Shift+ArrowUp',
    nextPane: 'Ctrl+Alt+ArrowRight',
    prevPane: 'Ctrl+Alt+ArrowLeft',
    syncInput: 'Ctrl+Shift+I',
    search: 'Ctrl+F',
    sftp: 'Ctrl+Shift+F',
    quickCommands: 'Alt+Q',
    commandPalette: 'Ctrl+Shift+P',
    cloneTab: 'Ctrl+Shift+T',
    // MobaXterm-style reconnect key (issue #19). Ctrl+Shift+R is unclaimed by
    // every binding above and by common shell/readline usage; plain Ctrl+R
    // (readline reverse search) stays free because the combo differs.
    reconnectTab: 'Ctrl+Shift+R',
    'toggle-statusbar': 'Ctrl+Shift+B',
    perfCapture: 'Ctrl+Shift+D',
};

// Merged-bindings cache: _shortcutPassthrough consults these bindings on
// EVERY terminal key event (xterm invokes customKeyEventHandler once per
// keydown/keypress/keyup), so re-running the {...defaults, ...overrides}
// spread just to hand out a fresh object is avoidable hot-path allocation.
// The cache is keyed on the overrides object identity: every path that
// replaces the whole _settingsConfig (loadSettings reload, saveAppearance/
// saveTerminal spreads, resetAllShortcuts) either hands over a new reference
// (re-keys implicitly) or keeps the old one (bindings unchanged), so no
// cross-file invalidation hook is needed. In-place mutations keep the same
// reference — persistShortcuts(), the single funnel every customization
// write passes through, drops the cache for them. Callers only READ the
// result (verified: none mutates it), so sharing one object is safe.
let _shortcutBindingsCache = null;

function _getShortcutBindings() {
    const overrides = _settingsConfig.shortcuts;
    if (!_shortcutBindingsCache || _shortcutBindingsCache.overrides !== overrides) {
        _shortcutBindingsCache = { overrides, merged: mergeShortcutBindings(DEFAULT_SHORTCUTS, overrides) };
    }
    return _shortcutBindingsCache.merged;
}

function _cycleTab(delta) {
    // Cycle among ALIVE tabs only — a rapid-close burst can leave dying tabs
    // in the array for their staggered removal window; landing on one would
    // strand activeId on a removed tab. Follow the bar's VISUAL order
    // (orderedTabs): the raw array can hold the settings tab mid-list, which
    // made cycling jump in a different order than the bar shows (issue #7).
    const alive = TabManager.orderedTabs().filter(t => !TabManager._closingTabs.has(t.id));
    const idx = alive.findIndex(t => t.id === TabManager.activeId);
    if (idx === -1 || alive.length < 2) return;
    const next = alive[(idx + delta + alive.length) % alive.length];
    TabManager.switchTo(next.id);
}

const SHORTCUT_ACTIONS = {
    newTab: () => openSessionSelector(),
    sshPanel: () => openSSHManager(),
    quickCommands: () => openQC(),
    openSettings: () => openSettings(),
    closeTab: () => {
        const tab = TabManager.getActive();
        if (!tab || tab.type === 'settings') return;
        if (TabManager.aliveCount() <= 1) {
            // Keep at least one tab (ZTerm must never be empty); guard on the alive count,
            // not tabs.length — on rapid repeat a closing tab is not spliced yet, so a length guard leaks
            showToast('至少保留一个标签页');
            return;
        }
        if (!document.querySelector('.overlay.open')) TabManager.closeTab(tab.id);
    },
    closePane: () => {
        const tab = TabManager.getActive();
        if (!tab || tab.type === 'settings') return;
        if (tab.splitRoot) {
            // An open overlay owns the keyboard: never destroy the focused
            // pane behind a confirm dialog (the only pane action that lacked
            // this guard).
            if (document.querySelector('.overlay.open')) return;
            const focused = getAllPanes(tab).find(p => p.focused);
            if (focused) TabManager._closePane(tab.id, focused.id);
        } else if (!document.querySelector('.overlay.open') && TabManager.aliveCount() > 1) {
            // Not in a split (single terminal, or down to one pane after leaving a split): act like
            // closeTab and close the current tab — matches tabby (alive-count guard keeps the last tab)
            TabManager.closeTab(tab.id);
        }
    },
    nextTab: () => { if (!document.querySelector('.overlay.open')) _cycleTab(1); },
    prevTab: () => { if (!document.querySelector('.overlay.open')) _cycleTab(-1); },
    renameTab: () => {
        const tab = TabManager.getActive();
        if (tab && tab.type !== 'settings' && !document.querySelector('.overlay.open')) {
            TabManager.startRenameTab(tab.id);
        }
    },
    splitH: () => { if (!document.querySelector('.overlay.open')) TabManager.splitHorizontal(); },
    splitV: () => { if (!document.querySelector('.overlay.open')) TabManager.splitVertical(); },
    syncInput: () => {
        // Split sync-input toggle (same as Tabby): when on, input broadcasts to all panes of the current tab
        const tab = TabManager.getActive();
        if (!tab || !tab.splitRoot) return;
        tab.syncInput = !tab.syncInput;
        const rootEl = document.getElementById('split_' + tab.id);
        if (rootEl) rootEl.classList.toggle('sync-input', tab.syncInput);
        showToast(tab.syncInput ? '同步输入已开启（输入广播到所有窗格）' : '同步输入已关闭');
    },
    maximizePane: () => {
        if (document.querySelector('.overlay.open')) return;
        const tab = TabManager.getActive();
        if (tab && tab.splitRoot) {
            const focused = getAllPanes(tab).find(p => p.focused);
            if (focused) TabManager._maximizePane(tab.id, focused.id);
        }
    },
    extractPane: () => {
        // Extract the focused pane into its own tab (no-op without a split)
        if (document.querySelector('.overlay.open')) return;
        const tab = TabManager.getActive();
        if (tab && tab.splitRoot) {
            const focused = getAllPanes(tab).find(p => p.focused);
            if (focused) TabManager._extractPaneToTab(tab.id, focused.id);
        }
    },
    nextPane: () => {
        // Cycle focus to the next pane in the split (getAllPanes is depth-first = visual left→right, top→bottom)
        if (document.querySelector('.overlay.open')) return;
        const tab = TabManager.getActive();
        if (!tab || !tab.splitRoot) return;
        const panes = getAllPanes(tab);
        if (panes.length < 2) return;
        const cur = panes.findIndex(p => p.focused);
        const next = panes[(cur + 1) % panes.length];
        TabManager._focusPane(tab, next.id);
    },
    prevPane: () => {
        if (document.querySelector('.overlay.open')) return;
        const tab = TabManager.getActive();
        if (!tab || !tab.splitRoot) return;
        const panes = getAllPanes(tab);
        if (panes.length < 2) return;
        const cur = panes.findIndex(p => p.focused);
        const prev = panes[(cur - 1 + panes.length) % panes.length];
        TabManager._focusPane(tab, prev.id);
    },
    search: () => {
        const tab = TabManager.getActive();
        if (tab && tab.type !== 'settings' && !document.querySelector('.overlay.open')) openSearch();
    },
    sftp: () => {
        if (document.querySelector('.overlay.open')) return;
        // Same target rule as the bar button: the focused SSH pane's session
        SFTP.toggleFromBar();
    },
    commandPalette: () => {
        const palette = document.getElementById('overlay-palette');
        if (palette && palette.classList.contains('open')) {
            closePalette();  // toggle: palette already open -> close it
            return;
        }
        if (document.querySelector('.overlay.open')) return;  // ignore while another overlay is open
        openPalette();
    },
    cloneTab: () => {
        const tab = TabManager.getActive();
        if (tab && tab.type !== 'settings' && !document.querySelector('.overlay.open')) {
            TabManager.cloneTab(tab.id);
        }
    },
    reconnectTab: (fromKeyboard) => {
        // Only SSH tabs have a session to reconnect; local/settings tabs no-op
        // (TabManager.reconnectTab guards the same way). An open overlay owns
        // the keyboard, same rule as cloneTab. Direct callers (the command
        // palette entry) get the original FORCE semantics: an explicitly
        // picked command may intentionally drop a live session. The keyboard
        // dispatcher passes fromKeyboard=true, and issue #37 gates only that
        // path — a bound key is a reconnect gesture, so the TARGET session
        // must already be down: the focused pane in a split, the tab itself
        // otherwise (the same target TabManager.reconnectTab routes to).
        // _paneReconnectWanted is the pane-header offer predicate (SSH type +
        // explicitly disconnected + not connecting); a non-split tab carries
        // the same field family, so it decides both shapes. The mouse buttons
        // (tab-strip force button / pane-header) call into TabManager
        // directly and are unaffected either way.
        const tab = TabManager.getActive();
        if (!tab || tab.type !== 'ssh' || document.querySelector('.overlay.open')) return;
        if (fromKeyboard) {
            const target = tab.splitRoot ? getAllPanes(tab).find(p => p.focused) : tab;
            if (!target || !_paneReconnectWanted(target)) return;
        }
        TabManager.reconnectTab(tab.id);
    },
    'toggle-statusbar': () => {
        // Show/hide bottom status bar; feedback toast names the CURRENT binding
        // (the user may have customized the combo).
        const on = toggleStatusbar();
        const combo = _comboDisplay(_getShortcutBindings()['toggle-statusbar'] || 'Ctrl+Shift+B');
        showToast(on ? '状态栏已显示' : `状态栏已隐藏（${combo} 恢复）`);
    },
    perfCapture: () => {
        // Metadata only. rAF callback gaps measure scheduling, not presented FPS.
        if (window.__perfCapturing) { showToast('采样已在进行中', true); return; }
        window.__perfCapturing = true;
        const diagnostics = globalThis.ZTermDiagnostics;
        let ownedSession = null, tl = null, deadline = null, frame = null;
        let ltObs = null, etObs = null, finished = false;
        const cleanup = () => {
            clearInterval(tl);
            clearTimeout(deadline);
            if (frame !== null) cancelAnimationFrame(frame);
            try { ltObs && ltObs.disconnect(); } catch (e) {}
            try { etObs && etObs.disconnect(); } catch (e) {}
            if (ownedSession !== null && diagnostics.sessionId === ownedSession) diagnostics.stop('perf-complete');
            window.__perfCapturing = false;
        };
        const snapshot = a => {
            try { return a && a.snapshot ? a.snapshot() : null; }
            catch (e) { return null; }
        };
        try {
        if (diagnostics && !diagnostics.enabled) {
            diagnostics.start({ durationMs: 4000 });
            ownedSession = diagnostics.sessionId;
        }
        showToast('性能采样中（4 秒）—— 打字 / 划动鼠标 / 或保持待测状态');
        const t0 = performance.now();
        const raf = [];
        const loop = (t) => { if (finished) return; raf.push(t); if (t - t0 < 4000) frame = requestAnimationFrame(loop); else finish(); };
        const tab = TabManager.getActive();
        const adapter = tab && tab._smoothCursor && tab._smoothCursor._adapter;
        // stability counters: stream volume per backend tabId + every tab's
        // adapter counters (hidden tabs included — are they drawing too?)
        globalThis.__ztStreamBytes = {};
        const adaptersBefore = TabManager.tabs.map(t => {
            const a = t._smoothCursor && t._smoothCursor._adapter;
            const s = snapshot(a)?.counters;
            return { id: t.id, visible: t.id === TabManager.activeId,
                cursorDrawPasses: s ? s.cursorDrawPasses : null, baseDrawPasses: s ? s.baseDrawPasses : null };
        });
        // long tasks + slow input handlers during the window
        const longTasks = [];
        const slowEvents = [];
        try {
            ltObs = new PerformanceObserver(list => {
                for (const e of list.getEntries()) {
                    if (longTasks.length < 20) longTasks.push({ dur: Math.round(e.duration) });
                }
            });
            ltObs.observe({ entryTypes: ['longtask'] });
        } catch (e) {}
        try {
            etObs = new PerformanceObserver(list => {
                for (const e of list.getEntries()) if (e.duration > 50 && slowEvents.length < 20) slowEvents.push({ type: e.name, dur: Math.round(e.duration) });
            });
            etObs.observe({ type: 'event', buffered: false, durationThreshold: 50 });
        } catch (e) {}
        const before = snapshot(adapter)?.counters;
        // Current motion gate as the sampled adapter reports it; sanitized so
        // a snapshot lacking the fields (older/disposed adapter) yields nulls.
        const gateOf = s => {
            const boolean = v => typeof v === 'boolean' ? v : null;
            const number = v => Number.isFinite(v) ? v : null;
            let nativeAnimationsEnabled = null, remoteSession = null, pageReducedMotion = null, source = null;
            try {
                const rm = (typeof ZTermReducedMotion !== 'undefined' && ZTermReducedMotion && typeof ZTermReducedMotion.snapshot === 'function')
                    ? ZTermReducedMotion.snapshot() : null;
                nativeAnimationsEnabled = boolean(rm?.nativeAnimationsEnabled);
                remoteSession = boolean(rm?.remoteSession);
                pageReducedMotion = boolean(rm?.pageReducedMotion);
                source = ['native', 'page-match-media', 'default'].includes(rm?.source) ? rm.source : null;
            } catch (e) {
                nativeAnimationsEnabled = remoteSession = pageReducedMotion = source = null;
            }
            return {
                enabled: boolean(s?.enabled), smoothEnabled: boolean(s?.smoothEnabled),
                reducedMotion: boolean(s?.reducedMotion), duration: number(s?.duration),
                jumpDistance: number(s?.jumpDistance), motionDuration: number(s?.motionDuration),
                nativeAnimationsEnabled,
                remoteSession,
                pageReducedMotion,
                source,
            };
        };
        const caretMetadata = s => {
            const c = s?.caretOwnership;
            const o = tab?._inkObserver?.state?.();
            const reason = value => [
                'cell-overwritten', 'candidate-cell-mismatch', 'out-of-range', 'buffer-switch',
                'invalidate:scroll', 'invalidate:resize', 'invalidate:session-reset',
                'invalidate:observer:resize', 'invalidate:observer:unmodeled-coordinate-change',
                'invalidate:observer:decom', 'decom',
                'unmodeled-coordinate-change', 'resize', 'stale-watermark', 'open-lexical-unit',
                'unsupported-parser-state', 'non-default-style', 'invalid-geometry',
            ].includes(value) ? value : null;
            const number = value => Number.isFinite(value) ? value : null;
            return {
                customDrawSource: ['none', 'software', 'protocol'].includes(c?.customDrawSource) ? c.customDrawSource : null,
                active: typeof c?.active === 'boolean' ? c.active : null,
                queued: number(c?.queued), parsed: number(c?.parsed), generation: number(c?.generation), trustRun: number(c?.trustRun),
                reason: reason(c?.reason), positionKnown: typeof o?.positionKnown === 'boolean' ? o.positionKnown : null,
                positionReason: reason(o?.positionReason), checkpointReason: reason(o?.checkpointReason), recoveries: number(o?.recoveries),
            };
        };
        // drawable/hidden timeline: the missing observable — 100ms samples of
        // the adapter status reveal idle-hide cycles (ink TUIs hide the caret
        // ~1s after the last keystroke) vs continuous animation.
        const timeline = [];
        tl = setInterval(() => {
            // Mid-capture tab close disposes the adapter/term — every tick
            // would throw into the console for the rest of the window.
            try {
                const s = snapshot(adapter);
                // WHY the cursor is (not) drawable — via the PUBLIC buffer API:
                // term._core.buffer has no '.active' (that path threw every 100ms
                // and silently emptied this timeline).
                const core = tab && tab.term ? tab.term._core : null;
                const buf = tab && tab.term ? tab.term.buffer : null;
                const flags = {
                    hidden: core && core.coreService ? core.coreService.isCursorHidden : null,
                    initialized: core && core.coreService ? core.coreService.isCursorInitialized : null,
                    cx: buf && buf.active ? buf.active.cursorX : null,
                    cy: buf && buf.active ? buf.active.cursorY : null,
                };
                timeline.push({ t: Math.round(performance.now() - t0), st: s ? s.drawPassStatus : '-', anim: s ? s.animationActive : null, flags, caret: caretMetadata(s) });
            } catch (e) { /* disposed mid-capture */ }
        }, 100);
        deadline = setTimeout(finish, 4000);
        frame = requestAnimationFrame(loop);
        function finish() {
            if (finished) return;
            finished = true;
            cleanup();
            try {
            const gaps = [];
            for (let i = 1; i < raf.length; i++) gaps.push(+(raf[i] - raf[i - 1]).toFixed(1));
            gaps.sort((a, b) => a - b);
            const q = (p) => (gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))] : null);
            const after = snapshot(adapter);
            const adaptersAfter = TabManager.tabs.map(t => {
                const a = t._smoothCursor && t._smoothCursor._adapter;
                const s = snapshot(a)?.counters;
                return { id: t.id, visible: t.id === TabManager.activeId,
                    cursorDrawPasses: s ? s.cursorDrawPasses : null, baseDrawPasses: s ? s.baseDrawPasses : null };
            });
            const adaptersDelta = adaptersAfter.map(a => {
                const b = adaptersBefore.find(x => x.id === a.id) || {};
                return { id: a.id, visible: a.visible,
                    cursorDrawPasses: (a.cursorDrawPasses != null && b.cursorDrawPasses != null) ? a.cursorDrawPasses - b.cursorDrawPasses : null,
                    baseDrawPasses: (a.baseDrawPasses != null && b.baseDrawPasses != null) ? a.baseDrawPasses - b.baseDrawPasses : null };
            });
            // Opt-in capture only: no terminal text, commands or session names.
            let glyphs = null;
            try {
                const active = TabManager.getActive();
                const panes = active?.splitRoot ? getAllPanes(active) : active ? [active] : [];
                glyphs = { scope: 'active-tab-at-capture-end',
                    panes: panes.slice(0, 8).map(p => globalThis.__glyphDiagnostics?.snapshot(p.term) ?? null),
                    truncatedPanes: panes.length > 8 };
            } catch { glyphs = { unavailable: true }; }
            // Read-only WebGL lifecycle metadata for the active tab's panes:
            // renderer type, bounded context-loss recovery counters/timers and
            // the live-context budget. Metadata only — never terminal text,
            // keys or session names.
            let webgl = null;
            try {
                webgl = typeof _webglDiagnosticsSnapshot === 'function' ? _webglDiagnosticsSnapshot() : null;
            } catch { webgl = { unavailable: true }; }
            const report = {
                at: new Date().toISOString(),
                interaction: diagnostics ? diagnostics.snapshot() : null,
                durationMs: +(performance.now() - t0).toFixed(0),
                display: { dpr: window.devicePixelRatio, w: window.innerWidth, h: window.innerHeight },
                glyphs,
                webgl,
                raf: { measurement: 'callback-gap-ms-not-presented-fps', count: raf.length, p50: q(0.5), p95: q(0.95), max: gaps[gaps.length - 1] || null },
                stability: {
                    longTasks: longTasks.slice(0, 20),
                    slowEvents: slowEvents.slice(0, 20),
                    streamBytesByTabId: globalThis.__ztStreamBytes || {},
                    adaptersDelta,
                    jsHeapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
                    tabCount: TabManager.tabs.length,
                },
                cursor: after ? {
                    countersDelta: before ? {
                        cursorDrawPasses: after.counters.cursorDrawPasses - before.cursorDrawPasses,
                        baseDrawPasses: after.counters.baseDrawPasses - before.baseDrawPasses,
                        echoSlides: after.counters.echoSlides - before.echoSlides,
                    } : null,
                    recentDrawGapMs: after.recentDrawGapMs,
                    // only retargets INSIDE the sample window (clock values >= t0)
                    retargets: after.retargets.filter(r => r.at >= t0 - 50).slice(-40).map(r => ({ dt: Math.round(r.at - t0), from: (+r.from.x.toFixed(2)) + ',' + (+r.from.y.toFixed(2)), to: r.target.x + ',' + r.target.y })),
                    // Gate as it stands at sampling end, the settings it was
                    // configured from, and the newest observed transitions.
                    // Gate-change dt is relative to t0 and MAY be negative: a
                    // transition before the window is the evidence this report
                    // exists for, so pre-sampling entries are kept, not filtered.
                    gate: gateOf(after),
                    // Boolean only: false (animations off) passes through, any
                    // abnormal type stays out of the clipboard report.
                    configuredAnimations: (typeof _settingsConfig !== 'undefined' && _settingsConfig
                        && typeof _settingsConfig.animations === 'boolean') ? _settingsConfig.animations : null,
                    motionGateChanges: (Array.isArray(after.motionGateChanges) ? after.motionGateChanges.slice(-32) : [])
                        .map(c => ({
                            dt: Number.isFinite(c?.at) ? Math.round(c.at - t0) : null,
                            smoothEnabled: typeof c?.smoothEnabled === 'boolean' ? c.smoothEnabled : null,
                            reducedMotion: typeof c?.reducedMotion === 'boolean' ? c.reducedMotion : null,
                            motionDuration: Number.isFinite(c?.motionDuration) ? c.motionDuration : null,
                        })),
                    drawPassStatus: after.drawPassStatus,
                    caret: caretMetadata(after),
                    tabType: tab ? tab.type : null,
                    timeline,
                } : 'no-adapter',
            };
            const text = JSON.stringify(report);
            navigator.clipboard.writeText(text).then(
                () => showToast('采样完成：数据已复制到剪贴板，直接粘贴给开发者'),
                () => showToast('采样完成（剪贴板写入失败，见控制台）', true),
            );
            console.log('[perf-sample]', text);
            } catch (e) { showToast('采样未能生成报告', true); }
        }
        } catch (e) {
            finished = true;
            cleanup();
            showToast('采样未能启动', true);
        }
    },
};

// ── Shortcut customization (settings page) ──
const SHORTCUT_LABELS = {
    newTab: '新建标签页',
    sshPanel: 'SSH 连接面板',
    openSettings: '打开设置',
    closeTab: '关闭标签页',
    closePane: '关闭聚焦窗格',
    nextTab: '下一个标签页',
    prevTab: '上一个标签页',
    renameTab: '重命名标签页',
    splitH: '左右分屏',
    splitV: '上下分屏',
    maximizePane: '窗格最大化/恢复',
    extractPane: '提取窗格为标签页',
    nextPane: '聚焦下一个窗格',
    prevPane: '聚焦上一个窗格',
    syncInput: '同步输入到所有窗格',
    search: '终端搜索',
    sftp: 'SFTP 文件面板',
    quickCommands: '快捷命令',
    commandPalette: '命令面板',
    cloneTab: '克隆标签页',
    reconnectTab: '重新连接 SSH 会话',
    'toggle-statusbar': '显示/隐藏状态栏',
    perfCapture: '性能采样（4秒，复制到剪贴板）',
};

function _comboDisplay(combo) {
    return comboDisplay(combo);
}

let _shortcutCapture = null;

function renderShortcutsList() {
    const table = document.getElementById('shortcuts-table');
    if (!table) return;
    const bindings = _getShortcutBindings();
    const overrides = _settingsConfig.shortcuts || {};
    let html = '<tr><th>操作</th><th>快捷键</th><th style="width:110px"></th></tr>';
    Object.keys(SHORTCUT_LABELS).forEach(id => {
        const combo = bindings[id] || '';
        const overridden = overrides[id] !== undefined;
        // '' = explicit cleared binding (distinct from "no override = default"): show an em dash
        const kbd = combo ? escHtml(_comboDisplay(combo)) : '—';
        html += `<tr><td>${SHORTCUT_LABELS[id]}</td><td><kbd>${kbd}</kbd></td>`
            + `<td style="white-space:nowrap;text-align:right">`
            + `<button class="btn-outline shortcut-edit-btn" onclick="startShortcutCapture('${id}',this)">修改</button>`
            + (overridden ? `<button class="btn-outline shortcut-reset-btn" title="恢复默认（${escHtml(_comboDisplay(DEFAULT_SHORTCUTS[id]))}）" onclick="resetShortcut('${id}')">${Icons.iconSvg('rotate-ccw', 11)}</button>` : '')
            + `</td></tr>`;
    });
    html += `<tr><td>关闭面板 / 退出最大化 / 关闭搜索</td><td><kbd>Esc</kbd></td><td></td></tr>`;
    table.innerHTML = html;
}

function startShortcutCapture(actionId, btn) {
    if (_shortcutCapture) return;
    _shortcutCapture = { actionId };
    btn.textContent = '⌫ 清除 / Esc 取消';
    btn.classList.add('capturing');
    const onKey = (e) => {
        e.preventDefault(); e.stopPropagation();
        if (e.key === 'Escape') { finish(null); return; }
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return; // wait for a non-modifier key
        // Bare Backspace/Delete (no modifiers) clears the binding. With any
        // modifier they fall through and record as normal combos.
        if ((e.key === 'Backspace' || e.key === 'Delete')
            && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { finish(''); return; }
        finish(_comboFromEvent(e));
    };
    // Clicking anywhere (tab bar, settings close, another control) cancels the
    // capture like Esc: otherwise the keydown listener stays armed after the
    // user moved on and silently binds the next combo pressed anywhere.
    const onMouseDown = () => finish(null);
    // result: null = cancelled (Esc / click), '' = cleared binding, string = recorded combo
    const finish = (result) => {
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('mousedown', onMouseDown, true);
        _shortcutCapture = null;
        if (result === '') {
            // Explicit unbind: '' is an override that survives the
            // mergeShortcutBindings spread (kept across reloads), distinct
            // from an absent key (= default). Skips the conflict/validation
            // checks — an empty binding is not a combo.
            if (!_settingsConfig.shortcuts) _settingsConfig.shortcuts = {};
            _settingsConfig.shortcuts[actionId] = '';
            persistShortcuts();
        } else if (result) {
            const combo = result;
            const keyPart = combo.split('+').pop();
            // Win counts as a qualifying modifier (issue #23): a recorded
            // Win+X combo only ever exists when the keydown actually reached
            // the page, so OS-reserved chords simply cannot be captured. Bare
            // Win alone never gets here — the modifier wait above holds the
            // capture open until a non-modifier key arrives.
            const ok = combo.includes('Ctrl+') || combo.includes('Alt+') || combo.includes('Win+')
                || /^F\d{1,2}$/.test(keyPart);
            const conflict = ok && _findShortcutConflict(combo, actionId);
            if (!ok) showToast('普通按键不能单独作为快捷键（需含 Ctrl/Alt/Win，或使用 F1-F12）');
            else if (conflict) showToast('快捷键已被「' + SHORTCUT_LABELS[conflict] + '」占用');
            else {
                if (!_settingsConfig.shortcuts) _settingsConfig.shortcuts = {};
                if (combo === DEFAULT_SHORTCUTS[actionId]) delete _settingsConfig.shortcuts[actionId];
                else _settingsConfig.shortcuts[actionId] = combo;
                persistShortcuts();
            }
        }
        renderShortcutsList();
        // The top-bar menu's shortcut hints must immediately follow the user's latest bindings
        if (typeof updateMenuShortcuts === 'function') updateMenuShortcuts();
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onMouseDown, true);
}

// First action other than excludeId currently bound to this combo, or null.
// Shared by the capture path and both reset paths so their conflict rules
// cannot drift apart.
function _findShortcutConflict(combo, excludeId) {
    if (!combo) return null;
    const bindings = _getShortcutBindings();
    return Object.keys(bindings).find(id => id !== excludeId && bindings[id] === combo) || null;
}

function resetShortcut(actionId) {
    // Restoring a default must not duplicate another action's live combo
    // (issue #33): with quickCommands cleared and SFTP rebound onto the freed
    // Alt+Q, an unconditional delete bound Alt+Q twice. Same rule as a fresh
    // capture: name the holder and keep the current binding.
    const conflict = _findShortcutConflict(DEFAULT_SHORTCUTS[actionId], actionId);
    if (conflict) {
        showToast('快捷键已被「' + SHORTCUT_LABELS[conflict] + '」占用');
        return;
    }
    if (_settingsConfig.shortcuts) delete _settingsConfig.shortcuts[actionId];
    persistShortcuts();
    renderShortcutsList();
    if (typeof updateMenuShortcuts === 'function') updateMenuShortcuts();
}

function resetAllShortcuts() {
    // A full reset lands exactly on DEFAULT_SHORTCUTS, so the only duplicate
    // it could create is one baked into the defaults themselves (a future
    // defaults edit claiming the same combo twice). Same rule as the single
    // reset: name the collision and keep the current bindings (issue #33).
    const seen = new Map();
    for (const id of Object.keys(DEFAULT_SHORTCUTS)) {
        const combo = DEFAULT_SHORTCUTS[id];
        if (seen.has(combo)) {
            showToast('默认快捷键冲突：「' + SHORTCUT_LABELS[seen.get(combo)] + '」与「'
                + SHORTCUT_LABELS[id] + '」均为 ' + _comboDisplay(combo) + '，已保留当前快捷键');
            return;
        }
        seen.set(combo, id);
    }
    _settingsConfig.shortcuts = {};
    persistShortcuts();
    renderShortcutsList();
    if (typeof updateMenuShortcuts === 'function') updateMenuShortcuts();
}

function persistShortcuts() {
    // In-place writes (startShortcutCapture / resetShortcut) mutate the same
    // overrides object, so the identity-keyed cache cannot see them — drop it.
    _shortcutBindingsCache = null;
    ipcRenderer.send('save-shortcuts', _settingsConfig.shortcuts || {});
}

// ── Data directory (settings → About) ──
async function loadDataDirInfo() {
    const el = document.getElementById('data-dir-path');
    const resetBtn = document.getElementById('data-dir-reset');
    try {
        const info = await ipcRenderer.invoke('get-data-dir-info');
        if (!info) return;
        if (info.current && typeof path !== 'undefined' && typeof path.join === 'function') {
            CONFIG_FILE = path.join(info.current, 'config.json');
        }
        if (el) el.textContent = info.current + (info.isCustom ? '（自定义）' : '（默认）');
        if (resetBtn) resetBtn.style.display = info.isCustom ? '' : 'none';
    } catch (e) {
        // The main process refuses to resolve any path when no per-account
        // profile root exists; surface that loudly instead of guessing a path.
        if (el) el.textContent = '数据目录不可用：' + (e && e.message ? e.message : e);
        if (resetBtn) resetBtn.style.display = 'none';
    }
}

// ── About info (version numbers read dynamically by the main process) ──
async function loadAboutInfo() {
    try {
        const info = await ipcRenderer.invoke('get-about-info');
        if (!info) return;
        const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
        set('about-ver', '版本 ' + (info.version || '?'));
        set('about-fw', 'Electron ' + (info.electron || '?'));
        set('about-engine', 'xterm.js ' + (info.xterm || '?') + ' + node-pty');
        set('about-ssh', 'russh ' + (info.russh || '?'));
    } catch(e) {}
    // Reset the update card each time the about page opens: no stale result.
    _stopUpdatePoll();
    const desc = document.getElementById('update-check-desc');
    if (desc) { desc.textContent = '从 GitHub Releases 检查新版本'; desc.style.color = ''; }
    const dl = document.getElementById('btn-update-download');
    if (dl) { dl.style.display = 'none'; dl.disabled = false; dl.textContent = '下载更新'; }
    const apply = document.getElementById('btn-update-apply');
    if (apply) apply.style.display = 'none';
    const notes = document.getElementById('update-release-notes');
    if (notes) notes.style.display = 'none';
    const check = document.getElementById('btn-check-update');
    if (check) { check.disabled = false; check.textContent = '检查更新'; }
    window.__updateUrl = null;
    window.__updateTag = null;
    // A download started on an earlier visit may still run (or be done) in
    // the main process; sync the card from its state instead of staying idle.
    _syncUpdateCardFromState();
}

// ── In-app update download (about page state machine) ──
let _updatePollTimer = null;
// Toast at most once per downloaded tag (poll path and invoke-return path
// both reach the ready state).
let _updateToastTag = null;

function _stopUpdatePoll() {
    if (_updatePollTimer) { clearInterval(_updatePollTimer); _updatePollTimer = null; }
}

function _setUpdateDesc(text, color) {
    const desc = document.getElementById('update-check-desc');
    if (desc) { desc.textContent = text; desc.style.color = color || ''; }
}

// Manual-download fallback: every check/download failure keeps a way forward
// even when the API is rate-limited. The URL is restricted to this project's
// releases pages by updateReleasePageUrl.
function _showUpdateManualLink(label) {
    const notes = document.getElementById('update-release-notes');
    if (!notes) return;
    window.__updateUrl = updateReleasePageUrl(window.__updateUrl);
    notes.style.display = '';
    const link = notes.querySelector('a');
    if (link) link.textContent = label || '打开发行页';
}

function _toastUpdateReadyOnce(tag) {
    if (_updateToastTag === tag) return;
    _updateToastTag = tag;
    showToast('更新已下载完成，可在关于页安装');
}

function _renderUpdateDownloading(st) {
    const dl = document.getElementById('btn-update-download');
    const apply = document.getElementById('btn-update-apply');
    const check = document.getElementById('btn-check-update');
    if (apply) apply.style.display = 'none';
    if (check) check.disabled = true;
    if (dl) {
        dl.style.display = '';
        dl.disabled = true;
        let pct = '';
        if (st.total > 0) pct = ' ' + Math.floor(st.downloaded * 100 / st.total) + '%';
        else if (st.downloaded > 0) pct = ' ' + (st.downloaded / 1048576).toFixed(1) + 'MB';
        dl.textContent = '下载中' + pct;
    }
    _setUpdateDesc('正在下载 ' + formatUpdateTagLabel(st.tag) + ' 安装包…');
}

function _renderUpdateReady(tag, isPrerelease) {
    const dl = document.getElementById('btn-update-download');
    const apply = document.getElementById('btn-update-apply');
    const check = document.getElementById('btn-check-update');
    const label = formatUpdateTagLabel(tag, isPrerelease);
    if (dl) dl.style.display = 'none';
    if (check) { check.disabled = false; check.textContent = '检查更新'; }
    if (apply) { apply.style.display = ''; apply.disabled = false; apply.textContent = '重启并安装 ' + label; }
    _setUpdateDesc((label || '新版本') + ' 已下载完成，随时可安装', 'rgba(120,200,120,0.9)');
}

// Map the backend's stable error tag ([timeout]/[resolve]/[connect]/[http])
// to friendly guidance; unknown errors pass through with their raw detail so
// diagnosis stays possible. The tag is classified from WinHTTP error codes in
// Rust (update_http.rs), independent of any error display wording.
function _friendlyUpdateError(raw) {
    const s = (raw && raw !== '未知错误') ? String(raw) : '';
    if (s.includes('TLS-to-proxy')) return '暂不支持 HTTPS 代理，请使用 HTTP 代理端点（仍可访问 HTTPS 更新地址）。详细信息：' + s;
    const envProxy = /invalid update proxy environment (\w+)/.exec(s);
    if (envProxy) return '环境变量 ' + envProxy[1] + ' 中的更新代理地址无效（仅支持 HTTP 代理），请修正或清除该环境变量后重启 ZTerm。详细信息：' + s;
    if (s.includes('invalid update proxy')) return '更新代理地址无效（仅支持 HTTP 代理），请在 设置 → 关于 中修正。详细信息：' + s;
    if (s.includes('rate-limit:')) {
        const tail = s.slice(s.indexOf('rate-limit:') + 'rate-limit:'.length);
        const maxHintMs = 24 * 60 * 60 * 1000;
        const retry = /retry_in=(\d+)/.exec(tail);
        if (retry) {
            const secs = Number(retry[1]);
            if (secs > 0 && secs * 1000 <= maxHintMs) {
                const mins = Math.max(1, Math.ceil(secs / 60));
                return `GitHub 更新接口请求过于频繁（已限流），约 ${mins} 分钟后重试。详细信息：${s}`;
            }
        }
        const reset = /reset_at=(\d+)/.exec(tail);
        if (reset) {
            const at = Number(reset[1]) * 1000;
            const diff = at - Date.now();
            if (diff > 0 && diff <= maxHintMs) {
                const mins = Math.max(1, Math.ceil(diff / 60000));
                const clock = new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
                return `GitHub 更新接口请求过于频繁（已限流），约 ${mins} 分钟后（${clock}）重试。详细信息：${s}`;
            }
        }
        return 'GitHub 更新接口请求过于频繁（已限流），请稍后重试。详细信息：' + s;
    }
    const m = /\[(\w+)\]/.exec(s);
    const tag = m && m[1];
    let msg = '';
    if (tag === 'timeout') msg = '网络超时，无法连接更新服务器（请检查网络或代理设置）';
    else if (tag === 'resolve') msg = '无法解析更新服务器域名（请检查网络或 DNS 设置）';
    else if (tag === 'connect') msg = '无法连接更新服务器（请检查网络或代理设置）';
    else if (tag === 'http') msg = '更新服务器返回错误';
    if (!msg) return s || '未知错误';
    return msg + '。详细信息：' + s;
}

function _renderUpdateFailed(err) {
    const dl = document.getElementById('btn-update-download');
    const apply = document.getElementById('btn-update-apply');
    const check = document.getElementById('btn-check-update');
    if (apply) apply.style.display = 'none';
    if (check) { check.disabled = false; check.textContent = '检查更新'; }
    if (dl) { dl.style.display = ''; dl.disabled = false; dl.textContent = '重试下载'; }
    _showUpdateManualLink('打开发行页');
    _setUpdateDesc('下载失败：' + _friendlyUpdateError(err), 'rgba(220,120,120,0.9)');
}

function _restoreUpdateTargetFromState(st) {
    if (!st || typeof st.tag !== 'string' || !st.tag.trim()) return;
    const tag = st.tag.trim();
    const candidateUrl = `https://github.com/ZouDongj/ZTerm/releases/tag/${tag}`;
    const safeUrl = updateReleasePageUrl(candidateUrl);
    window.__updateTag = safeUrl === candidateUrl ? tag : null;
    window.__updateUrl = safeUrl;
}

function _startUpdatePoll() {
    _stopUpdatePoll();
    _updatePollTimer = setInterval(async () => {
        // Stop when the about page is hidden; the main-process download
        // continues and is re-synced on the next visit.
        const desc = document.getElementById('update-check-desc');
        if (!desc || desc.offsetParent === null) { _stopUpdatePoll(); return; }
        try {
            const st = await ipcRenderer.invoke('update-download-state');
            if (!st) return;
            if (st.phase === 'downloading') {
                _restoreUpdateTargetFromState(st);
                _renderUpdateDownloading(st);
            } else if (st.phase === 'ready') {
                _restoreUpdateTargetFromState(st);
                _stopUpdatePoll();
                _renderUpdateReady(st.tag);
                _toastUpdateReadyOnce(st.tag);
            } else if (st.phase === 'failed') {
                _restoreUpdateTargetFromState(st);
                _stopUpdatePoll();
                _renderUpdateFailed(st.error);
            }
        } catch(e) {}
    }, 500);
}

async function _syncUpdateCardFromState() {
    try {
        const st = await ipcRenderer.invoke('update-download-state');
        if (!st || !st.phase) return;
        if (st.phase === 'downloading') {
            _restoreUpdateTargetFromState(st);
            _renderUpdateDownloading(st);
            _startUpdatePoll();
        } else if (st.phase === 'ready') {
            _restoreUpdateTargetFromState(st);
            _renderUpdateReady(st.tag);
        } else if (st.phase === 'failed') {
            _restoreUpdateTargetFromState(st);
            _renderUpdateFailed(st.error);
        }
    } catch(e) {}
}

// Update check (about page): check -> download -> ready -> restart & install.
async function checkForUpdates() {
    const btn = document.getElementById('btn-check-update');
    const desc = document.getElementById('update-check-desc');
    const dl = document.getElementById('btn-update-download');
    const apply = document.getElementById('btn-update-apply');
    const notes = document.getElementById('update-release-notes');
    if (!btn || !desc) return;
    btn.disabled = true;
    btn.textContent = '检查中…';
    desc.style.color = '';
    try {
        const r = await ipcRenderer.invoke('check-update');
        if (r && r.none) {
            desc.textContent = r.channel === 'prerelease' ? '没有可用的发布版本' : '没有可用的稳定版本';
            if (dl) dl.style.display = 'none';
            if (apply) apply.style.display = 'none';
            window.__updateUrl = null;
            window.__updateTag = null;
            _showUpdateManualLink('打开发行页');
        } else if (r && r.newer) {
            window.__updateUrl = updateReleasePageUrl(r.url);
            window.__updateTag = r.tag;
            if (notes) {
                notes.style.display = '';
                const link = notes.querySelector('a');
                if (link) link.textContent = '查看发布说明';
            }
            if (r.ready) {
                // Verified installer already on disk from an earlier
                // download (survives restarts): skip straight to apply.
                _renderUpdateReady(r.tag, isUpdatePrerelease(r));
            } else {
                desc.textContent = formatUpdateFoundDesc(r);
                desc.style.color = 'rgba(120,200,120,0.9)';
                if (apply) apply.style.display = 'none';
                if (r.download_available === false) {
                    if (dl) dl.style.display = 'none';
                    _showUpdateManualLink('打开发行页');
                    if (r.rate_limited) {
                        desc.textContent += '；GitHub API 限流，内置下载暂不可用，请手动下载';
                    } else if (r.asset_error) {
                        desc.textContent += '；安装包信息获取失败（' + _friendlyUpdateError(r.asset_error) + '），请稍后重试或手动下载';
                    } else {
                        desc.textContent += '；该版本没有可用的自动安装包，请手动下载';
                    }
                } else if (dl) {
                    dl.style.display = '';
                    dl.disabled = false;
                    dl.textContent = formatUpdateDownloadButton(r);
                }
            }
        } else if (r) {
            desc.textContent = `已是最新版本 (${r.current})`;
            if (dl) dl.style.display = 'none';
            if (apply) apply.style.display = 'none';
            if (notes) notes.style.display = 'none';
            window.__updateUrl = null;
            window.__updateTag = null;
        } else {
            window.__updateUrl = null;
            window.__updateTag = null;
            desc.textContent = '检查失败：空响应';
            _showUpdateManualLink('打开发行页');
        }
    } catch (e) {
        window.__updateUrl = null;
        window.__updateTag = null;
        _showUpdateManualLink('打开发行页');
        desc.textContent = '检查失败：' + _friendlyUpdateError(e && e.message ? e.message : String(e));
        desc.style.color = 'rgba(220,120,120,0.9)';
    } finally {
        btn.disabled = false;
        btn.textContent = '检查更新';
    }
}

function goUpdateReleaseNotes() {
    // Unified open + categorized failure toast: release
    // notes go through the same backend validation as terminal links.
    if (window.__updateUrl) LinkOpen.invokeOpenUrl(window.__updateUrl);
}

async function startUpdateDownload() {
    const dl = document.getElementById('btn-update-download');
    if (!dl || dl.disabled) return;
    dl.disabled = true;
    dl.textContent = '下载中…';
    _startUpdatePoll();
    try {
        const st = await ipcRenderer.invoke('download-update', { tag: window.__updateTag || '' });
        _stopUpdatePoll();
        _restoreUpdateTargetFromState(st);
        if (st && st.phase === 'ready') {
            _renderUpdateReady(st.tag);
            _toastUpdateReadyOnce(st.tag);
        } else {
            _renderUpdateFailed(st && st.error ? st.error : '未知错误');
        }
    } catch (e) {
        _stopUpdatePoll();
        _renderUpdateFailed(e && e.message ? e.message : String(e));
    }
}

// Exit blockers: only live SSH sessions and in-flight SFTP transfers are
// worth a confirmation; local shells die on every ordinary exit anyway.
// Counting itself is the pure countUpdateBlockers (update-utils.js).
function _countUpdateBlockers() {
    try {
        const transfers = (typeof TransferManager !== 'undefined') ? TransferManager._transfers : [];
        return countUpdateBlockers(TabManager.tabs || [], transfers, typeof getAllPanes === 'function' ? getAllPanes : null);
    } catch(e) {
        return { ssh: 0, sftp: 0 };
    }
}

async function applyUpdate() {
    const apply = document.getElementById('btn-update-apply');
    if (apply && apply.disabled) return;
    const { ssh, sftp } = _countUpdateBlockers();
    if (ssh + sftp > 0) {
        const parts = [];
        if (ssh > 0) parts.push(ssh + ' 个已连接的 SSH 会话');
        if (sftp > 0) parts.push(sftp + ' 个传输中的 SFTP 任务');
        showConfirm('退出安装将中断 ' + parts.join('、') + '。确定继续？', _doApplyUpdate, '退出并安装');
        return;
    }
    _doApplyUpdate();
}

async function _doApplyUpdate() {
    const apply = document.getElementById('btn-update-apply');
    if (apply) { apply.disabled = true; apply.textContent = '正在保存…'; }
    // Drain queued settings with a fresh snapshot before the final tab save.
    try {
        if (typeof persistSettings === 'function') await persistSettings();
        if (typeof saveConfig === 'function') await saveConfig({ force: true });
    } catch (e) {
        if (apply) { apply.disabled = false; apply.textContent = '重启并安装'; }
        const raw = e && e.message ? e.message : String(e);
        _setUpdateDesc('保存状态失败，更新未安装：' + raw, 'rgba(220,120,120,0.9)');
        showToast('保存状态失败，已取消退出安装，请重试', true);
        return;
    }
    if (apply) apply.textContent = '正在退出…';
    showToast('正在退出并启动安装…');
    try {
        await ipcRenderer.invoke('apply-update');
        // On success the main process exits and the installer takes over;
        // control only returns here when the launch failed.
    } catch (e) {
        if (apply) { apply.disabled = false; apply.textContent = '重启并安装'; }
        const raw = e && e.message ? e.message : String(e);
        const msg = raw.includes('elevation prompt declined')
            ? '已取消管理员授权，更新未安装'
            : '启动安装失败：' + raw;
        _setUpdateDesc(msg, 'rgba(220,120,120,0.9)');
    }
}

// Shared switch/reset flow for the data dir. The backend refuses with code
// "target-config-exists" when the target dir already holds a non-empty
// config.json (SSH profiles and stored passwords would be lost): confirm with
// the user first, then retry with force. Any other error keeps the old dir.
async function _applyDataDirChange(dir, okMsg, failMsg) {
    const invalidateSaveCache = () => {
        if (typeof resetSaveConfigCache === 'function') resetSaveConfigCache();
        else if (typeof saveConfig === 'function') {
            saveConfig._lastSavedJson = null;
            saveConfig._inflightSig = null;
            saveConfig._epoch = (saveConfig._epoch || 0) + 1;
        }
    };
    const r = await ipcRenderer.invoke('set-data-dir', { dir });
    if (r && r.code === 'target-config-exists') {
        showConfirm('目标目录已有配置文件，切换将覆盖其中现有的配置（含 SSH 配置与已存密码）。确定继续？', async () => {
            const retry = await ipcRenderer.invoke('set-data-dir', { dir, force: true });
            if (retry && retry.error) { showToast(failMsg + retry.error, true); return; }
            invalidateSaveCache();
            showToast(okMsg);
            await loadDataDirInfo();
        }, '覆盖并切换');
        return;
    }
    if (r && r.error) { showToast(failMsg + r.error, true); return; }
    invalidateSaveCache();
    showToast(okMsg);
    await loadDataDirInfo();
}

async function changeDataDir() {
    const result = await ipcRenderer.invoke('show-open-dialog', { properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths.length) return;
    _applyDataDirChange(result.filePaths[0], '数据目录已更改，配置已迁移', '更改失败: ');
}

async function resetDataDir() {
    _applyDataDirChange('', '已恢复默认数据目录', '恢复失败: ');
}

// Browser-accelerator guard (WebView2 gap): see browserAcceleratorDenied in
// shortcut-utils.js. preventDefault marks the key consumed in every focus
// context, including the textarea-blurred corner case that opened the Edge
// downloads hub. Combos ZTerm binds itself are already consumed
// by the dispatcher below; the denylist is only for Edge-OOUI keys.
document.addEventListener('keydown', e => {
    if (browserAcceleratorDenied(e)) e.preventDefault();
}, true);

// True when the event target is a form field that owns its keys; xterm's
// helper textarea IS the terminal, so it does not count.
function _isFormFieldTarget(t) {
    return !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')
        && !(t.classList && t.classList.contains('xterm-helper-textarea')));
}

document.addEventListener('keydown', e => {
    if (_shortcutCapture) return; // recording a new shortcut; leave it to the capture listener
    // Escape: closing popups / restoring a maximized pane has top priority; otherwise pass through to xterm (vim etc. need it)
    if (e.key === 'Escape') {
        // An IME-composition Escape cancels the COMPOSITION, not the dialog.
        // This capture listener registers before the app menu's own keydown
        // listener (per-open) and the focused input's handler, so without
        // this guard a composing Escape pops the modal layer (closing the
        // menu) before the input/menu IME guards ever see the key. Only a
        // plain Escape closes layers LIFO. keyCode 229 is the composition
        // marker, the same convention the inline editors use.
        // (Synthetic-composition testing only — NOT an OS IME acceptance test.)
        if (e.isComposing || e.keyCode === 229) return;
        // Escape inside an inline-edit input (SFTP path/mkdir, group rename, etc.)
        // must be handled by the input itself (cancel edit), not close the whole overlay.
        // This listener runs in the capture phase, before the input's keydown, so it must pass through here.
        if (e.target && e.target.classList && e.target.classList.contains('inline-edit')) {
            return;
        }
        // While a combo dropdown menu is open (group field in the SSH/QC edit panels), Escape
        // closes just the menu, not the whole edit form; the input keydown already stopPropagations (bubble), so pass through here
        if (document.querySelector('.dd-menu.open')) {
            return;
        }
        // The session selector routes Esc/IME/focus through its own capture listener (registered on open in ssh.js); let it pass here to avoid double handling.
        const sessionsOv = document.getElementById('overlay-sessions');
        if (sessionsOv && sessionsOv.classList.contains('open')) {
            return;
        }
        // The SSH template picker and the add-connection menu run their own
        // capture listeners in ssh.js (Esc closes just them and restores
        // focus to the opener); do not closeAllOverlays underneath them.
        const sshTplOv = document.getElementById('overlay-ssh-template');
        if (sshTplOv && sshTplOv.classList.contains('open')) {
            return;
        }
        const sshAddMenu = document.getElementById('ssh-add-menu');
        if (sshAddMenu && sshAddMenu.classList.contains('open')) {
            return;
        }
        // Non-.overlay modal layers (color picker, tab context menu) stack
        // above real overlays (a picker opens over the highlight edit layer),
        // so Esc peels the topmost layer before the overlay branch below.
        // This check precedes the menu popup on purpose: the popup is NOT on
        // the modal stack, and with a menu plus a modal layer both open, LIFO
        // means the topmost layer pops first — not the menu underneath it.
        if (typeof popModalLayer === 'function' && popModalLayer()) {
            e.preventDefault(); e.stopPropagation();
            return;
        }
        const menuPopup = document.getElementById('menu-popup');
        if (menuPopup && menuPopup.classList.contains('open')) {
            // Full close, same as the backdrop click path: clearing only the
            // popup class would leave the fullscreen #menu-backdrop.open and
            // body.menu-open behind — the invisible backdrop (z-index 299)
            // would then swallow the next click.
            closeMenuPopup();
            e.preventDefault(); e.stopPropagation();
            return;
        }
        if (document.querySelector('.overlay.open')) {
            closeAllOverlays();
            // Split-aware refocus: a split tab has tab.term === null, so the
            // focused pane must be resolved at fire time. A queued dialog can
            // take the shared overlay in the same task (execution-trust opens
            // the next prompt as soon as the visible one settles); it owns the
            // keyboard, so never steal focus back to the terminal.
            setTimeout(() => {
                if (document.querySelector('.overlay.open')) return;
                _refocusActiveTerminal();
            }, 50);
            e.preventDefault(); e.stopPropagation();
            return;
        }
        // The transfer flyout is non-modal: Esc closes it without reaching
        // the terminal below — but only once no real modal overlay is open
        // (those keep their priority above).
        const transferPanel = document.getElementById('transfer-panel');
        if (transferPanel && transferPanel.classList.contains('open')
            && typeof TransferManager !== 'undefined' && TransferManager.closePanel) {
            // Whether the flyout subtree HELD the keyboard is captured before
            // closing: hiding the panel can hand activeElement to <body>
            // first, and a flyout button that had focus owes the terminal a
            // refocus (same 50ms convention as the overlay branch above).
            const win = document.getElementById('transfer-window');
            const flyoutHadFocus = !!(win && document.activeElement && win.contains(document.activeElement));
            TransferManager.closePanel();
            if (flyoutHadFocus && typeof _refocusActiveTerminal === 'function') {
                setTimeout(() => _refocusActiveTerminal(), 50);
            }
            e.preventDefault(); e.stopPropagation();
            return;
        }
        // Maximize state lives on the tab (per-tab source of truth): only the
        // ACTIVE tab's field may drive Esc — a manager-level copy could be set
        // by a background tab and wedge Esc for every other tab.
        // A form field owns its Esc first (this capture listener runs before
        // the field's own keydown): Esc in the search box closes the search
        // bar there and must not restore the maximized pane underneath it.
        const tab = TabManager.getActive();
        if (tab && tab.splitRoot && tab._maximizedPaneId && !_isFormFieldTarget(e.target)) {
            e.preventDefault(); e.stopPropagation();
            TabManager._maximizePane(tab.id, tab._maximizedPaneId);
        }
        return;
    }

    // Do not trigger global shortcuts while typing in an input/select (except xterm's helper textarea)
    const t = e.target;
    if (_isFormFieldTarget(t)) return;
    // An open modal layer outside .overlay (color picker, tab context menu)
    // owns the keyboard the same way an open overlay does.
    if (typeof hasModalLayer === 'function' && hasModalLayer()) return;

    const combo = _comboFromEvent(e);
    const bindings = _getShortcutBindings();
    // A cleared binding ('' override) never matches: comboFromEvent always
    // yields at least the key part, so the freed combo falls through to the
    // terminal instead of firing the action.
    const actionId = Object.keys(bindings).find(id => bindings[id] === combo);
    if (!actionId || !SHORTCUT_ACTIONS[actionId]) return;
    e.preventDefault(); e.stopPropagation();
    // Keyboard-origin flag: the only caller that distinguishes dispatch
    // provenance today is reconnectTab (issue #37) — a bound key reconnects
    // only an already-down session, while direct action callers (command
    // palette) keep force semantics. Every other action ignores the flag.
    SHORTCUT_ACTIONS[actionId](true);
}, true);

