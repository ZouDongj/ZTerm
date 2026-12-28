// ZTerm - new-session selector overlay (and shared getDefaultLocalProfile helper for tabs.js / settings.js)
// Depends on utils.js, modal-manager.js, icons.js, ssh-display.js, session-items.js, ssh.js (_openSelectorOverlay, _sessionIconHtml, _launchSSHProfile, closeSSHAddMenu),
// and runtime TabManager / _settingsConfig / _refocusActiveTerminal; loads after ssh.js.

// ── Session Selector (new-session overlay) ──
// Selection is tracked by stable session ID (local_/ssh_ + profile id), never
// by filtered DOM index; key/focus/Esc routing is consolidated in this
// module's own listeners, bound on open and unbound on close.
let _sessionSel = null;

function openSessionSelector() {
    // The add-connection menu is a floating popup (not an .overlay), so the
    // closeAllOverlays pass inside openOverlay never dismisses it: close it
    // here, or a keyboard open (Ctrl+Shift+N) leaves it floating above the
    // fullscreen selector after a session is picked.
    closeSSHAddMenu(false);
    const opener = document.activeElement;
    _sessionSel = {
        activeId: null,
        opener: opener && opener !== document.body && opener.isConnected ? opener : null,
        keysBound: false,
    };
    const search = document.getElementById('sessions-search');
    search.value = '';
    _updateSessionClearBtn();
    renderSessionList('');
    // Pre-select the visible default-local-profile item, else the first item;
    // with no visible items the selection stays empty
    const items = getSessionItems('');
    const defId = 'local_' + getDefaultLocalProfile().id;
    _sessionSel.activeId = items.some(i => i.id === defId) ? defId : (items.length ? items[0].id : null);
    _openSelectorOverlay('overlay-sessions', 'sessions-list', _syncSessionSelection);
    _bindSessionKeys();
    // Focus only while this exact opening is still live (a close/reopen within
    // the delay must not steal focus back).
    const openToken = _sessionSel;
    setTimeout(() => {
        if (_sessionSel !== openToken) return;
        const s = document.getElementById('sessions-search');
        if (s) s.focus();
    }, 100);
}

// Unified close path: unbind listeners and clear selection state. A plain
// close restores the invoking control, falling back to the active terminal
// when it is gone; navigating to the manager or opening a session hands
// focus to the destination instead.
function _closeSessionSelector(restoreFocus) {
    _unbindSessionKeys();
    closeOverlay('overlay-sessions');
    const opener = _sessionSel ? _sessionSel.opener : null;
    _sessionSel = null;
    if (!restoreFocus) return;
    // A still-connected but hidden opener (e.g. a button inside an overlay
    // that has since closed) swallows focus() as a silent no-op; treat it as
    // gone and fall back to the active terminal.
    if (opener && opener.isConnected && opener.getClientRects().length > 0) {
        opener.focus({ preventScroll: true });
    } else if (typeof _refocusActiveTerminal === 'function') {
        _refocusActiveTerminal();
    }
}

function _bindSessionKeys() {
    if (!_sessionSel || _sessionSel.keysBound) return;
    _sessionSel.keysBound = true;
    document.addEventListener('keydown', _sessionKeyHandler, true);
}
function _unbindSessionKeys() {
    if (_sessionSel) _sessionSel.keysBound = false;
    document.removeEventListener('keydown', _sessionKeyHandler, true);
}

function _sessionKeyHandler(e) {
    const overlay = document.getElementById('overlay-sessions');
    if (!overlay || !overlay.classList.contains('open')) {
        // Closed via an external path (closeAllOverlays / another overlay):
        // self-clean so no stale listener survives
        _unbindSessionKeys();
        return;
    }
    // IME composition: never select, connect or close; confirming a
    // candidate is not "open session".
    if (e.isComposing || e.keyCode === 229) return;
    const onButton = e.target && e.target.closest && e.target.closest('button');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        _moveSessionActive(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter') {
        if (onButton) return; // native buttons (footer/clear/close) run their own action
        e.preventDefault(); e.stopPropagation();
        if (_sessionSel && _sessionSel.activeId) selectSession(_sessionSel.activeId);
    } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        _closeSessionSelector(true);
    } else if (e.key === 'Tab') {
        _trapSessionTab(e);
    }
    // Left/right/Home/End keep the search field's native text editing
}

function _moveSessionActive(delta) {
    if (!_sessionSel) return;
    const search = document.getElementById('sessions-search');
    const items = getSessionItems(search ? search.value : '');
    if (!items.length) return; // no results: no selection change, no error
    const idx = items.findIndex(i => i.id === _sessionSel.activeId);
    // No current selection (edge): Down lands on the first item, Up on the
    // last — never a wrapped-around middle item.
    const next = idx < 0
        ? (delta > 0 ? items[0] : items[items.length - 1])
        : items[(idx + delta + items.length) % items.length];
    _sessionSel.activeId = next.id;
    _syncSessionSelection(true);
}

function _trapSessionTab(e) {
    const panel = document.querySelector('#overlay-sessions .panel');
    if (!panel) return;
    const focusables = [...panel.querySelectorAll('input, button')]
        .filter(el => !el.hidden && el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (!panel.contains(document.activeElement)) {
        e.preventDefault(); first.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault(); first.focus();
    } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault(); last.focus();
    }
}

// Delegated row interaction: mousedown must not steal the search field's
// focus; a click opens exactly the clicked row's stable ID (not a stale
// keyboard selection); hover is CSS-only and never changes the selection.
(function bindSessionListDelegation() {
    const wire = () => {
        const list = document.getElementById('sessions-list');
        if (!list) return;
        list.addEventListener('mousedown', e => {
            if (e.target.closest('.ss-row')) e.preventDefault();
        });
        list.addEventListener('click', e => {
            const row = e.target.closest('.ss-row');
            if (!row) return;
            const id = row.dataset.id;
            if (id) selectSession(id);
        });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
})();

// Default local terminal: the defaultShell setting (also matching legacy
// values stored as command) -> first profile -> fall back to pwsh
function getDefaultLocalProfile() {
    const profiles = TabManager.profiles || [];
    const cur = _settingsConfig.defaultShell || '';
    return profiles.find(x => x.id === cur) || profiles.find(x => x.command === cur) || profiles[0]
        || { id: 'powershell', name: 'PowerShell', type: 'local', command: 'powershell.exe', args: [] };
}

function getSessionItems(filter) {
    const hidden = _settingsConfig.hiddenProfiles || [];
    const items = buildSessionItems(TabManager.profiles, TabManager.sshProfiles, hidden);
    return filterSessionItems(items, filter);
}

function renderSessionList(filter) {
    const list = document.getElementById('sessions-list');
    const status = document.getElementById('sessions-status');
    const items = getSessionItems(filter);
    if (items.length === 0) {
        list.innerHTML = '<div class="ss-empty" role="presentation"><strong>没有匹配的会话</strong><p>试试名称、地址、用户名或分组。</p></div>';
        if (status) status.textContent = '没有匹配的会话';
        return items;
    }
    let html = '';
    let lastType = '';
    items.forEach(item => {
        if (item.type !== lastType) {
            if (lastType) html += '</div>';
            const label = item.type === 'local' ? '本地终端' : 'SSH 连接';
            html += `<div class="ss-section" role="group" aria-label="${label}"><div class="ss-section-label" aria-hidden="true">${label}</div>`;
            lastType = item.type;
        }
        html += _sessionRowHtml(item);
    });
    if (lastType) html += '</div>';
    list.innerHTML = html;
    if (status) status.textContent = `${items.length} 个可用会话`;
    return items;
}

// Same display algorithm as the SSH manager (ssh-display.js); only grouping
// and selection presentation differ
function _sessionRowHtml(item) {
    const selected = !!_sessionSel && _sessionSel.activeId === item.id;
    let iconHtml, primary, meta, group = '', titleText = '';
    if (item.type === 'ssh') {
        const m = SshDisplay.sshDisplayModel(item.sshProfile);
        const keyBadge = m.keyAuth
            ? `<span class="ss-key" role="img" aria-label="密钥认证" title="密钥认证">${Icons.iconSvg('key', 11)}</span>` : '';
        iconHtml = _sessionIconHtml(item.sshProfile, 'ss-row-icon');
        primary = `<span class="ss-primary ${m.primaryIsHost ? 'host' : ''}">${escHtml(m.primary)}</span>`;
        meta = m.named
            ? `<span class="mono">${escHtml(m.endpoint)}</span><span class="dot">·</span><span>${escHtml(m.user)}</span>${keyBadge}`
            : `<span>${escHtml(m.user)}</span><span class="dot">·</span><span>端口 <span class="mono">${escHtml(String(m.port))}</span></span>${keyBadge}`;
        titleText = m.named ? `${m.primary} — ${m.endpoint} · ${m.user}` : `${m.primary} — ${m.user} · 端口 ${m.port}`;
        group = item.badge || '';
    } else {
        iconHtml = `<span class="ss-row-icon" aria-hidden="true">${Icons.iconSvg('terminal', 19)}</span>`;
        primary = `<span class="ss-primary">${escHtml(item.name)}</span>`;
        meta = `<span>${escHtml(item.detail)}</span>`;
        titleText = item.detail ? `${item.name} — ${item.detail}` : item.name;
    }
    return `<div class="ss-row" role="option" id="sess-opt-${escAttr(item.id)}" aria-selected="${selected}" data-id="${escAttr(item.id)}" title="${escAttr(titleText)}">
      ${iconHtml}
      <span class="ss-identity">${primary}<span class="ss-meta">${meta}</span></span>
      ${group ? `<span class="ss-group-name">${escHtml(group)}</span>` : ''}
      <span class="ss-open" aria-hidden="true">${Icons.iconSvg('enter-arrow', 15)}</span>
    </div>`;
}

function _syncSessionSelection(scroll) {
    const list = document.getElementById('sessions-list');
    const search = document.getElementById('sessions-search');
    const activeId = _sessionSel ? _sessionSel.activeId : null;
    let activeEl = null;
    list.querySelectorAll('.ss-row').forEach(row => {
        const on = !!activeId && row.dataset.id === activeId;
        row.setAttribute('aria-selected', String(on));
        if (on) activeEl = row;
    });
    if (search) {
        if (activeEl) search.setAttribute('aria-activedescendant', activeEl.id);
        else search.removeAttribute('aria-activedescendant');
    }
    // Scroll only the inner list so the active row enters the nearest visible
    // area; the search field, footer and background must not jump
    if (activeEl && scroll) activeEl.scrollIntoView({ block: 'nearest' });
}

function filterSessions(query) {
    const items = renderSessionList(query || '');
    _updateSessionClearBtn();
    if (!_sessionSel) return;
    if (_sessionSel.activeId && items.some(i => i.id === _sessionSel.activeId)) {
        // Keep the selection while it remains in the results (also when the
        // query is cleared and the selection is still valid)
    } else {
        const defId = 'local_' + getDefaultLocalProfile().id;
        const cleared = !query || !query.trim();
        _sessionSel.activeId = cleared && items.some(i => i.id === defId)
            ? defId
            : (items.length ? items[0].id : null);
    }
    _syncSessionSelection(true);
}

function _updateSessionClearBtn() {
    const search = document.getElementById('sessions-search');
    const clear = document.getElementById('sessions-clear');
    if (clear && search) clear.hidden = !search.value;
}

function clearSessionSearch() {
    const search = document.getElementById('sessions-search');
    if (!search) return;
    search.value = '';
    filterSessions('');
    search.focus();
}

function selectSession(sessionId) {
    const items = getSessionItems();
    const item = items.find(i => i.id === sessionId);
    if (!item) return;
    _closeSessionSelector(false); // focus is taken over by the new session/tab flow
    if (item.type === 'local') {
        TabManager.createTab({ name: item.name, type: 'local', command: item.profile.command, args: item.profile.args });
    } else {
        // SSH: register the credential in the main process for a credentialId;
        // the plaintext password never comes back to the renderer
        _launchSSHProfile(item.sshProfile);
    }
}
