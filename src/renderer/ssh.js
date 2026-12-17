// ZTerm - session selector + SSH manager + menu popup (moved verbatim from renderer.html, logic unchanged)

// Dynamically fills the shortcut text in the top-bar "⋮" menu: must read the
// current bindings via _getShortcutBindings(), otherwise the menu display
// diverges from the actual shortcuts after the user rebinds them
function updateMenuShortcuts() {
    const bindings = _getShortcutBindings();
    document.querySelectorAll('.menu-shortcut[data-action]').forEach(el => {
        const actionId = el.getAttribute('data-action');
        // '' (cleared binding) renders no hint: the action has no combo.
        const combo = bindings[actionId] || '';
        el.textContent = combo ? _comboDisplay(combo) : '';
    });
}

function toggleMenuPopup() {
    const popup = document.getElementById('menu-popup');
    const backdrop = document.getElementById('menu-backdrop');
    if (popup.classList.contains('open')) {
        popup.classList.remove('open');
        backdrop.classList.remove('open');
        document.body.classList.remove('menu-open');
        return;
    }
    const btn = document.getElementById('btn-menu');
    if (btn) {
        const rect = btn.getBoundingClientRect();
        const popupWidth = popup.offsetWidth || 228;
        popup.style.top = (rect.bottom + 4) + 'px';
        // Align the left edge to the button, clamped so the popup never runs
        // past the right edge (the menu is wider than the old 180px hint).
        popup.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8)) + 'px';
        popup.style.right = 'auto';
    }
    // Disable SFTP menu item when no connected SSH session backs the dock
    // (same focused-pane rule as the bar button's visibility)
    const sftpItem = popup.querySelector('[data-action="sftp"]');
    if (sftpItem) {
        const hasTarget = (typeof SFTP !== 'undefined' && SFTP.currentTargetTabId) ? !!SFTP.currentTargetTabId() : false;
        sftpItem.classList.toggle('disabled', !hasTarget);
    }
    popup.classList.add('open');
    backdrop.classList.add('open');
    document.body.classList.add('menu-open');
}
function closeMenuPopup() {
    document.getElementById('menu-popup').classList.remove('open');
    document.getElementById('menu-backdrop').classList.remove('open');
    document.body.classList.remove('menu-open');
}
function openSFTPFromMenu() {
    // The dock follows the focused pane: opening it bound to a non-focused
    // session would be suspended immediately by the next updateTarget, so the
    // menu uses the same focused-SSH toggle as the bar button.
    SFTP.toggleFromBar();
}
// Close menu popup on click outside — the transparent backdrop intercepts all mouse events
// (clicks, hover) so buttons underneath (e.g. "+") are never triggered while menu is open
document.addEventListener('click', (e) => {
    const popup = document.getElementById('menu-popup');
    if (popup && popup.classList.contains('open') && !e.target.closest('.menu-popup') && !e.target.closest('#btn-menu')) {
        closeMenuPopup();
    }
}, true);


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
    // Apply aria-selected and aria-activedescendant before opening so the
    // first visible paint holds the selected state without flashing a CSS
    // transition when scrollTop resets.
    _syncSessionSelection(false);
    openOverlay('overlay-sessions');
    const list = document.getElementById('sessions-list');
    if (list) list.scrollTop = 0;
    // Scroll the preselected row into view after opening so scrollIntoView
    // runs on a visible layout box; resetting scrollTop first clears stale
    // scroll offsets while leaving first-fold selections at the top.
    _syncSessionSelection(true);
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

// Every SSH profile uses the same server glyph; profile names are not icons.
function _sessionIconHtml(profile, cls) {
    return `<span class="${cls}" aria-hidden="true">${Icons.iconSvg('server', 19)}</span>`;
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

// ── Undecryptable stored credential ──
// The backend distinguishes "credential exists but DPAPI decrypt failed"
// (the config was copied from another Windows user/machine; DPAPI keys are
// per-user) from "no credential": register-credential then carries errorKind
// 'credential-decrypt-failed' (older builds only a decrypt-flavored error
// string) and mints NO empty-password handle. Match both shapes tolerantly —
// this case must surface a specific reason, not a generic auth/registration
// failure, and the stored credential must not be treated as healthy.
function _isCredentialDecryptFailure(res, err) {
    const kind = res && (res.errorKind || res.kind);
    if (kind === 'credential-decrypt-failed') return true;
    const msg = String((res && res.error) || (err && err.message) || err || '');
    return /decrypt|解密/i.test(msg);
}
const _CRED_DECRYPT_FAIL_MSG = '已保存的密码无法在此计算机上解密，请编辑该连接并重新输入密码';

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
        const p = item.sshProfile;
        if (p.encryptedPassword || p.privateKeyPath) {
            ipcRenderer.invoke('register-credential', {
                encryptedPassword: p.encryptedPassword || '',
                privateKeyPath: p.privateKeyPath || '',
            }).then((res) => {
                const { credId, error } = res || {};
                if (_isCredentialDecryptFailure(res)) {
                    showToast(_CRED_DECRYPT_FAIL_MSG, true);
                    return;
                }
                if (error || !credId) {
                    showToast('凭据注册失败: ' + (error || 'unknown'), true);
                    return;
                }
                TabManager.createTab({
                    name: p.name, type: 'ssh',
                    host: p.host, port: p.port, user: p.username,
                    credId, sshProfileId: p.id,
                });
            }).catch((e) => {
                if (_isCredentialDecryptFailure(null, e)) showToast(_CRED_DECRYPT_FAIL_MSG, true);
                else showToast('凭据注册失败: ' + ((e && e.message) || e || 'unknown'), true);
            });
        } else {
            TabManager.createTab({
                name: p.name, type: 'ssh',
                host: p.host, port: p.port, user: p.username,
                credId: null, sshProfileId: p.id,
            });
        }
    }
}

// ── SSH Manager (scheme-A rows shared by settings page and overlay) ──
let _editingSSHId = null;
let _sshEditGeneration = 0;

// The backend persists the whole collection (and background auth upgrades
// rewrite a single profile in place). Serialize every profile write/upgrade
// through one queue so a save, rename, deletion, or auth upgrade cannot
// interleave and republish another operation's stale collection.
const _sshProfileOps = [];
let _sshProfileOpActive = false;

function _serializeSSHProfileOp(run) {
    return new Promise((resolve, reject) => {
        _sshProfileOps.push({ run, resolve, reject });
        _drainSSHProfileOps();
    });
}

function _drainSSHProfileOps() {
    if (_sshProfileOpActive || !_sshProfileOps.length) return;
    _sshProfileOpActive = true;
    const task = _sshProfileOps.shift();
    const finish = (settle, value) => {
        _sshProfileOpActive = false;
        settle(value);
        _drainSSHProfileOps();
    };
    // An idle queue dispatches synchronously; callers retain their immediate
    // action semantics. Rejection releases the queue without changing memory.
    let pending;
    try {
        pending = Promise.resolve(task.run());
    } catch (error) {
        finish(task.reject, error);
        return;
    }
    pending.then(value => finish(task.resolve, value), error => finish(task.reject, error));
}

function _mutateSSHProfiles(mutate) {
    return _serializeSSHProfileOp(async () => {
        const current = TabManager.sshProfiles || [];
        const next = mutate(current);
        if (!next || next === current) return false;
        await ipcRenderer.invoke('save-ssh-profiles', { sshProfiles: next });
        TabManager.sshProfiles = next;
        return true;
    });
}

// Per-container in-memory view state: search query + collapse choices.
// Collapse state deliberately has no storage contract — it lives here for
// the app run only, so re-renders (CRUD, filtering) preserve it and clearing
// the search restores the pre-query collapse view for free.
const _sshMgrViews = new Map();
function _sshMgrView(containerId) {
    let v = _sshMgrViews.get(containerId);
    if (!v) {
        v = { query: '', collapsed: new Set() };
        _sshMgrViews.set(containerId, v);
    }
    return v;
}

function openSSHManager() {
    // Same single-overlay rule as openSessionSelector: the manager can also be
    // opened by keyboard (Ctrl+Shift+S) while the add-connection menu is
    // floating; close it so only one overlay layer stays on screen.
    closeSSHAddMenu(false);
    renderSSHManager();
    openOverlay('overlay-ssh-manager');
    setTimeout(() => {
        const s = document.getElementById('ssh-manager-search');
        if (s) s.focus();
    }, 100);
}

function getSSHGroups() {
    const profiles = TabManager.sshProfiles || [];
    const groups = {};
    profiles.forEach(p => {
        const g = p.group || '默认';
        if (!groups[g]) groups[g] = [];
        groups[g].push(p);
    });
    return groups;
}

// Focus continuity across a redraw: remember the focused control, re-focus
// the same logical control afterwards; a vanished control falls back to the
// container's stable search field (never strands focus on a removed node).
function _sshFocusSnapshot(listEl) {
    const el = document.activeElement;
    if (!el || !listEl || !listEl.contains(el)) return null;
    const row = el.closest('.ssh-mgr-row');
    if (row) {
        // Identity (row body) and icon buttons both carry data-action; record
        // which kind held focus so the restore lands on the same control.
        if (el.closest('.ssh-mgr-identity') && row.contains(el)) {
            return { profileId: row.dataset.profileId, action: '' };
        }
        const btn = el.closest('.ssh-mgr-btn');
        if (btn && row.contains(btn)) {
            return { profileId: row.dataset.profileId, action: btn.dataset.action || '' };
        }
        return { profileId: row.dataset.profileId, action: '' };
    }
    const group = el.closest('.ssh-mgr-group-title');
    if (group) return { group: group.dataset.group || '' };
    return null;
}
function _sshFocusRestore(listEl, snap) {
    if (!snap) return;
    let target = null;
    if (snap.profileId) {
        const row = [...listEl.querySelectorAll('.ssh-mgr-row')]
            .find(r => r.dataset.profileId === snap.profileId);
        if (row) {
            const known = ['connect', 'edit', 'delete'].includes(snap.action);
            target = snap.action === '' || !known
                ? row.querySelector('.ssh-mgr-identity')
                : row.querySelector(`.ssh-mgr-btn[data-action="${snap.action}"]`);
        }
    } else if (snap.group) {
        target = [...listEl.querySelectorAll('.ssh-mgr-group-title')]
            .find(h => h.dataset.group === snap.group);
    }
    if (target) { target.focus({ preventScroll: true }); return; }
    const search = document.querySelector(`[data-ssh-search="${listEl.id}"]`);
    if (search) search.focus({ preventScroll: true });
}

function _sshRowHtml(p) {
    const m = SshDisplay.sshDisplayModel(p);
    const metaText = m.named ? `${m.endpoint} · ${m.user}` : `${m.user} · 端口 ${m.port}`;
    const keyBadge = m.keyAuth
        ? `<span class="ssh-mgr-key" role="img" aria-label="密钥认证" title="密钥认证">${Icons.iconSvg('key', 11)}</span>` : '';
    const meta = m.named
        ? `<span class="mono">${escHtml(m.endpoint)}</span><span class="dot">·</span><span>${escHtml(m.user)}</span>`
        : `<span>${escHtml(m.user)}</span><span class="dot">·</span><span>端口 <span class="mono">${escHtml(String(m.port))}</span></span>`;
    // No profile values in inline JS: clicks resolve the action
    // and profile id from data attributes via the container delegation below.
    // No title tooltip on the identity: it would just repeat the visible text.
    const iconHtml = `<span class="ssh-mgr-server" aria-hidden="true">${Icons.iconSvg('server', 21)}</span>`;
    return `<article class="ssh-mgr-row" data-profile-id="${escAttr(p.id)}">
      ${iconHtml}
      <div class="ssh-mgr-identity" role="button" tabindex="0" data-action="edit" aria-label="编辑 ${escAttr(m.primary)} — ${escAttr(metaText)}">
        <span class="ssh-mgr-primary ${m.primaryIsHost ? 'host' : ''}">${escHtml(m.primary)}</span>
        <span class="ssh-mgr-meta">${meta}${keyBadge}</span>
      </div>
      <div class="ssh-mgr-actions">
        <button class="ssh-mgr-btn connect" data-action="connect" title="连接" aria-label="连接 ${escAttr(m.primary)}">${Icons.iconSvg('play', 14)}</button>
        <button class="ssh-mgr-btn" data-action="edit" title="编辑" aria-label="编辑 ${escAttr(m.primary)}">${Icons.iconSvg('pencil', 14)}</button>
        <button class="ssh-mgr-btn danger" data-action="delete" title="删除" aria-label="删除 ${escAttr(m.primary)}">${Icons.iconSvg('trash', 14)}</button>
      </div>
    </article>`;
}

// Thin delegates to SshDisplay so minimal test stubs without the new pure
// helpers keep working while production always uses the single source of truth.
function _countMatchingSshProfiles(profiles, query) {
    if (typeof SshDisplay !== 'undefined' && SshDisplay) {
        if (typeof SshDisplay.countMatchingSshProfiles === 'function') {
            return SshDisplay.countMatchingSshProfiles(profiles, query);
        }
        if (typeof SshDisplay.sshProfileMatches === 'function') {
            return (profiles || []).filter(p => SshDisplay.sshProfileMatches(p, query)).length;
        }
    }
    return 0;
}

function _parseSshSearchPrefill(rawQuery) {
    if (typeof SshDisplay !== 'undefined' && SshDisplay && typeof SshDisplay.parseSshSearchPrefill === 'function') {
        return SshDisplay.parseSshSearchPrefill(rawQuery);
    }
    return null;
}

// Open the new-connection editor prefilled from an SSH manager search query.
function openSSHQuickAddFromSearch(rawQuery) {
    const prefill = _parseSshSearchPrefill(rawQuery);
    if (!prefill || (!prefill.host && !prefill.name)) return false;
    closeSSHAddMenu(false);
    openSSHEdit(true, null, prefill);
    return true;
}

function _handleSshSearchKeydown(e, inputEl) {
    if (!e || e.key !== 'Enter') return;
    // IME composition: confirming a candidate must not jump to add-connection.
    if (e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const input = inputEl || e.currentTarget || e.target;
    const rawQuery = input && typeof input.value === 'string' ? input.value : '';
    const trimmed = rawQuery.trim();
    if (!trimmed) return;
    if (_countMatchingSshProfiles(TabManager.sshProfiles || [], trimmed) > 0) return;
    if (!openSSHQuickAddFromSearch(rawQuery)) return;
    e.preventDefault();
    e.stopPropagation();
}

// Idempotently bind Enter quick-add on every SSH manager search field
// (standalone overlay and settings page share the same data-ssh-search hook).
function bindSSHSearchQuickAdd(root) {
    const scope = root || document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll('[data-ssh-search]').forEach(input => {
        if (input._sshSearchQuickAddBound) return;
        input._sshSearchQuickAddBound = true;
        input.addEventListener('keydown', e => _handleSshSearchKeydown(e, input));
    });
}

// Delegated row interaction for both manager containers: no inline handlers,
// so config values (ids, names) never enter an HTML/JS quoting context.
(function bindSSHManagerDelegation() {
    const wire = () => {
        document.querySelectorAll('.ssh-mgr-list').forEach(list => {
            if (list._sshMgrBound) return;
            list._sshMgrBound = true;
            list.addEventListener('click', e => {
                const row = e.target.closest('.ssh-mgr-row');
                if (!row || !list.contains(row)) return;
                const actionEl = e.target.closest('[data-action]');
                if (!actionEl || !row.contains(actionEl)) return;
                const id = row.dataset.profileId;
                if (!id) return;
                const action = actionEl.dataset.action;
                if (action === 'connect') connectSSHProfile(id);
                else if (action === 'edit') openSSHEdit(false, id);
                else if (action === 'delete') deleteSSHProfile(id);
            });
            list.addEventListener('keydown', e => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                const identity = e.target.closest('.ssh-mgr-identity');
                if (!identity || !list.contains(identity)) return;
                const row = identity.closest('.ssh-mgr-row');
                const id = row && row.dataset.profileId;
                if (!id) return;
                e.preventDefault();
                openSSHEdit(false, id);
            });
        });
        bindSSHSearchQuickAdd();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
})();

function _sshGroupHtml(gname, matched, expanded) {
    const rows = expanded ? matched.map(_sshRowHtml).join('') : '';
    return `<section class="ssh-mgr-group" aria-label="${escAttr(gname)}">
      <div class="ssh-mgr-group-title${expanded ? '' : ' collapsed'}" role="button" tabindex="0" aria-expanded="${expanded}"
           data-group="${escAttr(gname)}" onclick="toggleSSHGroup(this)" onkeydown="sshGroupHeaderKey(event)">
        <span class="group-chevron">${Icons.iconSvg('chevron-down', 12)}</span>
        <span class="group-name-text">${escHtml(gname)}</span>
        <button class="group-rename" title="重命名分组" aria-label="重命名分组 ${escAttr(gname)}" onclick="event.stopPropagation();startRenameGroup(this)">${Icons.iconSvg('pencil', 11)}</button>
        <span class="ssh-group-count">${matched.length}</span>
        <span class="group-rule" aria-hidden="true"></span>
      </div>
      <div class="ssh-mgr-group-items${expanded ? '' : ' collapsed'}">${rows}</div>
    </section>`;
}

function _sshUpdateCount(containerId, matched, total) {
    const el = document.querySelector(`[data-ssh-count="${containerId}"]`);
    if (!el) return;
    el.textContent = matched === total ? `${total} 个连接` : `${matched} / ${total} 个连接`;
}

// Shared A-scheme renderer for both manager entries. Display format comes
// from ssh-display.js; order and IDs are the stored profile order/identity.
function renderSSHManagerInto(listEl, view) {
    if (!listEl) return;
    const profiles = TabManager.sshProfiles || [];
    const snap = _sshFocusSnapshot(listEl);
    const querying = view.query.trim().length > 0;
    const prefill = querying ? _parseSshSearchPrefill(view.query) : null;
    if (profiles.length === 0) {
        const emptyHint = prefill && prefill.host
            ? '按 Enter 直接添加该主机，或点击下方按钮新建。'
            : (prefill && prefill.name
                ? '按 Enter 新建连接并预填名称，或点击下方按钮新建。'
                : '密码使用 Windows DPAPI 加密存储');
        listEl.innerHTML = `<div class="ssh-mgr-empty">暂无 SSH 连接
          <div class="ssh-mgr-empty-hint">${emptyHint}</div>
          <div class="ssh-mgr-empty-actions"><button class="btn-primary" onclick="openSSHEdit(true)">+ 添加第一个连接</button></div></div>`;
        _sshUpdateCount(listEl.id, 0, 0);
        // Rows are gone: return focus to the container's stable search field
        // instead of stranding it on a removed node.
        _sshFocusRestore(listEl, snap);
        return;
    }
    const groups = getSSHGroups();
    let html = '', totalMatches = 0;
    Object.keys(groups).forEach(gname => {
        const matched = groups[gname].filter(p => SshDisplay.sshProfileMatches(p, view.query));
        if (!matched.length) return;
        totalMatches += matched.length;
        // While querying, matched groups are force-expanded so results stay
        // visible; the collapse set itself is untouched and reappears as-is
        // once the query is cleared.
        const expanded = querying || !view.collapsed.has(gname);
        html += _sshGroupHtml(gname, matched, expanded);
    });
    const noMatchHint = prefill && prefill.host
        ? '按 Enter 直接添加该主机，或调整/清空搜索。'
        : (prefill && prefill.name
            ? '按 Enter 新建连接并预填名称，或调整/清空搜索。'
            : '试试调整或清空搜索。');
    listEl.innerHTML = totalMatches === 0
        ? `<div class="ssh-mgr-empty">没有匹配的连接<div class="ssh-mgr-empty-hint">${noMatchHint}</div></div>`
        : html;
    _sshUpdateCount(listEl.id, totalMatches, profiles.length);
    _sshFocusRestore(listEl, snap);
}

function renderSSHManager() {
    renderSSHManagerInto(document.getElementById('ssh-manager-list'), _sshMgrView('ssh-manager-list'));
    // Both manager entries show the same data: keep the settings page in sync.
    renderSSHManagerInSettings();
}

function filterSSHManager(containerId, query) {
    const view = _sshMgrView(containerId);
    view.query = query || '';
    renderSSHManagerInto(document.getElementById(containerId), view);
}

function toggleSSHGroup(header) {
    if (header.querySelector('input')) return; // group rename in progress
    const list = header.closest('.ssh-mgr-list');
    if (!list) return;
    const view = _sshMgrView(list.id);
    // Force-expansion during search is display-only; collapse toggles resume
    // once the query is cleared, so ignore them while a query is active.
    if (view.query.trim()) return;
    const gname = header.dataset.group || '';
    if (view.collapsed.has(gname)) view.collapsed.delete(gname);
    else view.collapsed.add(gname);
    // Re-render through the single render path: a collapsed group then has no
    // rows in the DOM at all (same shape as its initially-rendered form), and
    // focus continuity comes from the snapshot/restore inside the renderer.
    renderSSHManagerInto(list, view);
}

function sshGroupHeaderKey(e) {
    if (e.target !== e.currentTarget) return; // inner rename button keeps native behavior
    if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleSSHGroup(e.currentTarget);
    }
}

// Collapse/expand-all applies to its own manager container only
// (settings page and overlay do not affect each other)
function collapseAllGroups(containerId) {
    const view = _sshMgrView(containerId);
    Object.keys(getSSHGroups()).forEach(g => view.collapsed.add(g));
    renderSSHManagerInto(document.getElementById(containerId), view);
}

function expandAllGroups(containerId) {
    const view = _sshMgrView(containerId);
    view.collapsed.clear();
    renderSSHManagerInto(document.getElementById(containerId), view);
}

function startRenameGroup(btn, oldName) {
    const header = btn.closest('.ssh-mgr-group-title, .ssh-group-header');
    if (!header) return;
    const nameSpan = header.querySelector('.group-name-text');
    if (!nameSpan) return;
    // The manager renderer passes no name: derive it from the header's data
    // attribute so group names never enter an inline-JS quoting context.
    if (oldName === undefined) oldName = header.dataset.group || '';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'group-name-input inline-edit';
    input.value = oldName;
    nameSpan.replaceWith(input);
    btn.innerHTML = '<span class="ic-green">' + Icons.iconSvg('check', 12) + '</span>';
    btn.style.color = '';
    input.focus();
    input.select();
    // Keep the original onclick string (the HTML attribute) and restore it on
    // Esc — otherwise after finish(false) the leftover btn.onclick closure
    // would run the finish(true) save path on the next click instead of
    // re-entering rename mode
    const originalOnClick = btn.getAttribute('onclick');

    // One-shot guard (same pattern as sftp.js _editPath): finish() removes the
    // still-focused input from the document, which makes Blink dispatch blur
    // SYNCHRONOUSLY — without the guard the nested blur re-enters finish(true)
    // and an Esc cancel still saves the typed name.
    let done = false;
    const finish = (save) => {
        if (done) return;
        done = true;
        const newName = save ? input.value.trim() : oldName;
        const span = document.createElement('span');
        span.className = 'group-name-text';
        span.textContent = newName || oldName;
        input.replaceWith(span);
        btn.innerHTML = Icons.iconSvg('pencil', 11);
        btn.style.color = '';
        // Restore the original onclick (the HTML attribute overridden by
        // startRenameGroup), otherwise the leftover finish closure would take
        // the save path on the next click instead of restarting the rename
        btn.onclick = null;
        btn.onmousedown = null;
        if (originalOnClick) btn.setAttribute('onclick', originalOnClick);

        if (save && newName && newName !== oldName) {
            // The default group is stored as '' but displayed (and passed
            // here via data-group) as '默认': match on the display name or
            // renaming the default group hits nothing.
            _mutateSSHProfiles(profiles => {
                const next = profiles.map(p => ((p.group || '默认') === oldName) ? { ...p, group: newName } : p);
                return next.some((p, i) => p !== profiles[i]) ? next : null;
            }).then(changed => {
                if (changed) {
                    renderSSHManager();
                    showToast('分组已重命名');
                }
            }).catch((e) => {
                showToast('SSH 分组重命名失败: ' + ((e && e.message) || e || 'unknown'), true);
                // Replace the optimistic row label with the committed state.
                renderSSHManager();
            });
        }
    };

    btn.onclick = (e) => { e.stopPropagation(); finish(true); };
    // Block the mousedown focus shift (same treatment as the inline password
    // buttons below): otherwise the press first blurs the input — committing
    // through the blur path — and the arriving click then lands on the
    // just-restored pencil handler, re-entering rename instead of confirming.
    btn.onmousedown = (e) => e.preventDefault();
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
}

// State control for an already-configured password: dirty=true means the user
// clicked the edit button in the "configured" state — only then may
// saveSSHEdit actually write a new password; false means keep the original
// encryptedPassword
let _sshPwdDirty = false;
// Encrypted password carried into a template-created profile: the DPAPI
// ciphertext stays decryptable for the same user, so a copied connection
// keeps its credential without the user retyping it. Reset by openSSHEdit.
let _sshTemplatePwd = '';
// Ciphertext the profile showed when the edit dialog opened. A background
// upgrade may clear the stored password while the dialog is open; a later save
// must keep what the dialog displayed as saved instead of writing ''.
let _sshOpenedPwd = '';
// Ciphertext staged by an inline save on a key profile whose auth-mode switch
// has not yet been committed by full Save. Takes precedence over any stale
// legacy ciphertext left on the stored profile until full Save completes.
let _sshStagedPwd = '';

function _updatePwdBtnVisibility() {
    const inputEl = document.getElementById('ssh-edit-password');
    const eyeBtn = document.getElementById('ssh-pwd-inline-eye');
    const saveBtn = document.getElementById('ssh-pwd-inline-save');
    const hasText = inputEl && inputEl.value.length > 0;
    // Eye shows whenever the field has text; ✓ only for an existing profile
    // (a new profile is saved with the whole dialog — there is no existing
    // profile to write inline); × is the edit-existing cancel-back path.
    if (eyeBtn) eyeBtn.classList.toggle('show', hasText);
    if (saveBtn) saveBtn.classList.toggle('show', hasText && !!_editingSSHId);
}

// The "view" mode row claims the password is saved encrypted — only truthful
// when the profile being edited actually carries one. A password-less profile
// has no status row to fall back to, so its field behaves like a new
// profile's (plain edit input, no cancel-back button).
function _editingProfileHasPassword() {
    if (!_editingSSHId) return false;
    if (_sshStagedPwd || _sshOpenedPwd) return true;
    const p = (TabManager.sshProfiles || []).find(x => x.id === _editingSSHId);
    return !!(p && p.encryptedPassword);
}

function _renderPasswordField(mode) {
    const statusEl = document.getElementById('ssh-pwd-status');
    const wrapEl = document.getElementById('ssh-pwd-input-wrap');
    const inputEl = document.getElementById('ssh-edit-password');
    const saveBtn = document.getElementById('ssh-pwd-inline-save');
    const cancelBtn = document.getElementById('ssh-pwd-inline-cancel');
    const eyeBtn = document.getElementById('ssh-pwd-inline-eye');
    if (mode === 'view') {
        statusEl.style.display = 'flex';
        // Hide the whole input wrapper, not just the input: with every child
        // hidden the wrapper is still a flex item of the form-group, so the
        // column gap (5px) kept a dead slot under the status row.
        if (wrapEl) wrapEl.style.display = 'none';
        inputEl.style.display = 'none';
        [saveBtn, cancelBtn, eyeBtn].forEach(b => { if (b) b.classList.remove('show'); });
        if (eyeBtn) { eyeBtn.classList.remove('active'); eyeBtn.title = '显示密码'; }
        inputEl.value = '';
        inputEl.type = 'password';
    } else {
        statusEl.style.display = 'none';
        if (wrapEl) wrapEl.style.display = '';
        inputEl.style.display = '';
        inputEl.type = 'password';
        if (eyeBtn) { eyeBtn.classList.remove('active'); eyeBtn.title = '显示密码'; }
        inputEl.value = '';
        inputEl.focus();
        // New or password-less profile: the password is saved together with
        // the dialog, so the inline ✓ (saves into an existing profile) and ×
        // (restores the "已加密保存" status row — a lie without a saved
        // password) both stay hidden; the eye moves to the trailing slot.
        const isNew = !_editingSSHId || !_editingProfileHasPassword();
        if (cancelBtn) cancelBtn.classList.toggle('show', !isNew);
        if (eyeBtn) eyeBtn.style.right = isNew ? '8px' : '44px';
        inputEl.style.paddingRight = isNew ? '32px' : '64px';
        // Eye and ✓ visibility is content-driven (via the input event)
        _updatePwdBtnVisibility();
    }
}

function _togglePasswordVisibility() {
    const inputEl = document.getElementById('ssh-edit-password');
    const eyeBtn = document.getElementById('ssh-pwd-inline-eye');
    if (!inputEl || !eyeBtn) return;
    const showing = inputEl.type === 'text';
    // Switching type resets the cursor position; remember it and restore below
    const pos = inputEl.selectionStart != null ? inputEl.selectionStart : inputEl.value.length;
    inputEl.type = showing ? 'password' : 'text';
    // Persistent active-state highlight (hover-like visual) indicating
    // "show plaintext" is on
    eyeBtn.classList.toggle('active', !showing);
    eyeBtn.title = showing ? '显示密码' : '隐藏密码';
    // Restore the cursor (wait a frame for the type switch to take effect) and
    // keep focus
    inputEl.focus();
    requestAnimationFrame(() => {
        try { inputEl.setSelectionRange(pos, pos); } catch(e) {}
    });
}

function _cancelPasswordEdit() {
    _sshPwdDirty = false;
    _renderPasswordField('view');
    showToast('已取消密码修改');
}

async function _savePasswordInline() {
    // Inline save is a password-branch action only; key auth never persists a
    // password here (the branch is hidden, this is the logic-level guard).
    const authSel = document.getElementById('ssh-edit-auth');
    if (authSel && authSel.value === '密钥') return;
    const password = document.getElementById('ssh-edit-password').value;
    if (!password || !_editingSSHId) return;
    const profileId = _editingSSHId;
    const editGeneration = _sshEditGeneration;
    const isCurrentEdit = () => _sshEditGeneration === editGeneration && _editingSSHId === profileId;
    try {
        const result = await ipcRenderer.invoke('encrypt-password', { plaintext: password });
        if (result.error) {
            if (isCurrentEdit()) showToast('密码加密失败: ' + result.error, true);
            return;
        }
        let stagedOnly = false;
        const changed = await _mutateSSHProfiles(current => {
            const idx = current.findIndex(p => p.id === profileId);
            if (idx < 0) return null;
            // Never persist a password onto a stored key profile before the
            // user commits the auth-mode switch via full Save — writing both
            // privateKeyPath and encryptedPassword to disk breaks the single-
            // credential invariant and lets a key reconnect drop the password.
            if (current[idx].privateKeyPath) {
                stagedOnly = true;
                return null;
            }
            const profiles = [...current];
            profiles[idx] = { ...profiles[idx], encryptedPassword: result.encrypted };
            return profiles;
        });
        if ((changed || stagedOnly) && isCurrentEdit()) {
            // The dialog now owns this ciphertext: a staged key-profile switch
            // keeps it in _sshStagedPwd so full Save overrides any stale legacy
            // ciphertext still on disk; a persisted save updates _sshOpenedPwd.
            if (stagedOnly) {
                _sshStagedPwd = result.encrypted;
            } else {
                _sshStagedPwd = '';
                _sshOpenedPwd = result.encrypted;
            }
            _sshPwdDirty = false;
            _renderPasswordField('view');
            showToast(stagedOnly ? '密码已暂存，保存连接后生效' : '密码已保存');
        }
    } catch(e) {
        if (isCurrentEdit()) showToast('密码保存失败: ' + e.message, true);
    }
}

// Open the editor as a NEW connection prefilled from an existing profile
// (create-from-template — the user typically only changes the
// host). Reached from the add menu's "从模板新建" picker, never from a row
// action. The encrypted password carries over via the "已保存" status row;
// everything else (group/auth/login scripts/toggles) is copied verbatim.
function openSSHEditFromTemplate(profileId) {
    const src = (TabManager.sshProfiles || []).find(p => p.id === profileId);
    if (!src) return;
    openSSHEdit(true);
    document.getElementById('ssh-edit-title').textContent = '从模板新建 SSH 连接';
    document.getElementById('ssh-edit-name').value = src.name ? src.name + ' 副本' : '';
    document.getElementById('ssh-edit-host').value = src.host || '';
    document.getElementById('ssh-edit-port').value = src.port || '22';
    document.getElementById('ssh-edit-user').value = src.username || '';
    document.getElementById('ssh-edit-note').value = src.note || '';
    document.getElementById('ssh-edit-keypath').value = src.privateKeyPath || '';
    document.getElementById('ssh-edit-group').value = src.group || '';
    document.getElementById('ssh-edit-auth').value = (src.authType === 'key' || !!src.privateKeyPath) ? '密钥' : '密码';
    document.getElementById('ssh-edit-followcwd').classList.toggle('on', !!src.followCwd);
    document.getElementById('ssh-edit-clearonconnect').classList.toggle('on', src.clearOnConnect !== false);
    updateAuthFields();
    _sshTemplatePwd = src.encryptedPassword || '';
    if (_sshTemplatePwd) {
        _sshPwdDirty = false; // untouched = keep the carried password on save
        _renderPasswordField('view');
    }
    if (src.loginScripts && src.loginScripts.length > 0) {
        src.loginScripts.forEach(s => addLoginScriptRow(s.expect, s.send, s.isRegex, s.optional));
    }
    // The field the user almost always edits next — preselect it (runs after
    // openSSHEdit's own 100ms name focus).
    setTimeout(() => {
        const hostEl = document.getElementById('ssh-edit-host');
        hostEl.focus();
        hostEl.select();
    }, 120);
}

// ── Add-connection menu + template picker ──
// The "添加连接" buttons (settings page + manager overlay, both marked
// data-ssh-add) open a small menu: blank new, or new-from-template. The
// template choice opens a picker overlay that mirrors the session selector's
// chrome and keyboard model but lists only SSH profiles and dispatches to
// openSSHEditFromTemplate.

let _sshAddMenu = null; // { trigger } while the add menu is open

function openSSHAddMenu(trigger) {
    const menu = document.getElementById('ssh-add-menu');
    if (!menu || !trigger) return;
    if (_sshAddMenu && _sshAddMenu.trigger === trigger) { closeSSHAddMenu(true); return; }
    closeSSHAddMenu(false);
    _sshAddMenu = { trigger };
    const tpl = document.getElementById('ssh-add-template');
    // No profiles yet -> nothing can serve as a template.
    const noTemplates = (TabManager.sshProfiles || []).length === 0;
    tpl.classList.toggle('disabled', noTemplates);
    tpl.setAttribute('aria-disabled', String(noTemplates));
    // Left-aligned under the trigger (opens toward bottom-right) when the menu
    // fits to the right; otherwise fall back to right-aligned (mirrors the
    // toolbar popup). The .menu-popup base style keeps it measurable while
    // closed (opacity 0).
    const r = trigger.getBoundingClientRect();
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    const left = (r.left + mw + 8 <= window.innerWidth) ? r.left : r.right - mw;
    menu.style.left = Math.max(8, Math.min(left, window.innerWidth - mw - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(r.bottom + 6, window.innerHeight - mh - 8)) + 'px';
    menu.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', _sshAddMenuKeys, true);
    // The menu is position:fixed while its trigger lives in scrollable
    // settings content — close on scroll/resize instead of floating detached
    // (the toolbar menu-popup gets this for free from its full-screen
    // backdrop; this menu has none).
    document.addEventListener('scroll', _sshAddMenuDetach, true);
    window.addEventListener('resize', _sshAddMenuDetach);
}

function _sshAddMenuDetach() {
    closeSSHAddMenu(false);
}

function closeSSHAddMenu(restoreFocus) {
    if (!_sshAddMenu) return;
    const trigger = _sshAddMenu.trigger;
    _sshAddMenu = null;
    document.removeEventListener('keydown', _sshAddMenuKeys, true);
    document.removeEventListener('scroll', _sshAddMenuDetach, true);
    window.removeEventListener('resize', _sshAddMenuDetach);
    const menu = document.getElementById('ssh-add-menu');
    if (menu) menu.classList.remove('open');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
}

function _sshAddMenuKeys(e) {
    const menu = document.getElementById('ssh-add-menu');
    if (!_sshAddMenu || !menu || !menu.classList.contains('open')) {
        document.removeEventListener('keydown', _sshAddMenuKeys, true);
        return;
    }
    if (e.isComposing || e.keyCode === 229) return;
    const items = [...menu.querySelectorAll('.menu-item:not(.disabled)')];
    if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        closeSSHAddMenu(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown'
            ? items[(idx + 1) % items.length]
            : items[(idx - 1 + items.length) % items.length];
        next.focus();
    } else if ((e.key === 'Enter' || e.key === ' ') && items.includes(document.activeElement)) {
        e.preventDefault(); e.stopPropagation();
        document.activeElement.click();
    } else if (e.key === 'Tab') {
        closeSSHAddMenu(false); // let focus move on naturally
    }
}

// Outside clicks close the menu; clicks on any add trigger re-target or
// toggle it inside openSSHAddMenu, so they are excluded here.
document.addEventListener('click', (e) => {
    if (!_sshAddMenu) return;
    if (e.target.closest('#ssh-add-menu') || e.target.closest('[data-ssh-add]')) return;
    closeSSHAddMenu(false);
}, true);

function sshAddMenuPick(choice) {
    const trigger = _sshAddMenu && _sshAddMenu.trigger;
    closeSSHAddMenu(false);
    if (choice === 'template') {
        if (!(TabManager.sshProfiles || []).length) return; // disabled entry guard
        openSSHTemplatePicker(trigger);
    } else {
        openSSHEdit(true);
    }
}

// Selection tracked by stable item id ('ssh_' + profile id), never by
// filtered DOM index — same discipline as the session selector.
let _sshTpl = null;

function openSSHTemplatePicker(opener) {
    _sshTpl = {
        activeId: null,
        opener: opener && opener.isConnected ? opener : null,
        keysBound: false,
    };
    const search = document.getElementById('ssh-template-search');
    search.value = '';
    _updateSshTemplateClearBtn();
    const items = renderSSHTemplateList('');
    _sshTpl.activeId = items.length ? items[0].id : null;
    // Apply aria-selected before opening so the first visible paint has no
    // transition flash when scrollTop resets.
    _syncSshTemplateSelection(false);
    openOverlay('overlay-ssh-template');
    const list = document.getElementById('ssh-template-list');
    if (list) list.scrollTop = 0;
    _syncSshTemplateSelection(true);
    _bindSshTemplateKeys();
    // Focus only while this exact opening is still live.
    const openToken = _sshTpl;
    setTimeout(() => {
        if (_sshTpl !== openToken) return;
        const s = document.getElementById('ssh-template-search');
        if (s) s.focus();
    }, 100);
}

function _closeSSHTemplatePicker(restoreFocus) {
    _unbindSshTemplateKeys();
    closeOverlay('overlay-ssh-template');
    const opener = _sshTpl ? _sshTpl.opener : null;
    _sshTpl = null;
    if (!restoreFocus) return;
    if (opener && opener.isConnected && opener.getClientRects().length > 0) {
        opener.focus({ preventScroll: true });
    } else if (typeof _refocusActiveTerminal === 'function') {
        _refocusActiveTerminal();
    }
}

function _bindSshTemplateKeys() {
    if (!_sshTpl || _sshTpl.keysBound) return;
    _sshTpl.keysBound = true;
    document.addEventListener('keydown', _sshTemplateKeyHandler, true);
}
function _unbindSshTemplateKeys() {
    if (_sshTpl) _sshTpl.keysBound = false;
    document.removeEventListener('keydown', _sshTemplateKeyHandler, true);
}

function _sshTemplateKeyHandler(e) {
    const overlay = document.getElementById('overlay-ssh-template');
    if (!overlay || !overlay.classList.contains('open')) {
        _unbindSshTemplateKeys(); // closed via an external path: self-clean
        return;
    }
    // IME composition: never select or close; confirming a candidate is not
    // "use this template".
    if (e.isComposing || e.keyCode === 229) return;
    const onButton = e.target && e.target.closest && e.target.closest('button');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        _moveSshTemplateActive(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter') {
        if (onButton) return; // native buttons (clear/close) run their own action
        e.preventDefault(); e.stopPropagation();
        if (_sshTpl && _sshTpl.activeId) selectSSHTemplate(_sshTpl.activeId);
    } else if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        _closeSSHTemplatePicker(true);
    } else if (e.key === 'Tab') {
        _trapSshTemplateTab(e);
    }
}

function _moveSshTemplateActive(delta) {
    if (!_sshTpl) return;
    const search = document.getElementById('ssh-template-search');
    const items = getSshTemplateItems(search ? search.value : '');
    if (!items.length) return;
    const idx = items.findIndex(i => i.id === _sshTpl.activeId);
    const next = idx < 0
        ? (delta > 0 ? items[0] : items[items.length - 1])
        : items[(idx + delta + items.length) % items.length];
    _sshTpl.activeId = next.id;
    _syncSshTemplateSelection(true);
}

function _trapSshTemplateTab(e) {
    const panel = document.querySelector('#overlay-ssh-template .panel');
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
// focus; a click picks exactly the clicked row's stable id.
(function bindSshTemplateListDelegation() {
    const wire = () => {
        const list = document.getElementById('ssh-template-list');
        if (!list) return;
        list.addEventListener('mousedown', e => {
            if (e.target.closest('.ss-row')) e.preventDefault();
        });
        list.addEventListener('click', e => {
            const row = e.target.closest('.ss-row');
            if (!row) return;
            const id = row.dataset.id;
            if (id) selectSSHTemplate(id);
        });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
    else wire();
})();

function selectSSHTemplate(itemId) {
    const profileId = String(itemId).slice(4); // 'ssh_' prefix from buildSessionItems
    _closeSSHTemplatePicker(false);
    openSSHEditFromTemplate(profileId);
}

function getSshTemplateItems(filter) {
    const items = buildSessionItems([], TabManager.sshProfiles || []);
    return filterSessionItems(items, filter);
}

function renderSSHTemplateList(filter) {
    const list = document.getElementById('ssh-template-list');
    const status = document.getElementById('ssh-template-status');
    const items = getSshTemplateItems(filter);
    if (!items.length) {
        list.innerHTML = '<div class="ss-empty" role="presentation"><strong>没有匹配的连接</strong><p>试试名称、地址、用户名或分组。</p></div>';
        if (status) status.textContent = '没有匹配的连接';
        return items;
    }
    list.innerHTML = items.map(_sshTemplateRowHtml).join('');
    if (status) status.textContent = `${items.length} 个可用模板`;
    return items;
}

// Same display algorithm as the SSH manager (ssh-display.js); only the
// selection presentation differs.
function _sshTemplateRowHtml(item) {
    const selected = !!_sshTpl && _sshTpl.activeId === item.id;
    const m = SshDisplay.sshDisplayModel(item.sshProfile);
    const keyBadge = m.keyAuth
        ? `<span class="ss-key" role="img" aria-label="密钥认证" title="密钥认证">${Icons.iconSvg('key', 11)}</span>` : '';
    const primary = `<span class="ss-primary ${m.primaryIsHost ? 'host' : ''}">${escHtml(m.primary)}</span>`;
    const meta = m.named
        ? `<span class="mono">${escHtml(m.endpoint)}</span><span class="dot">·</span><span>${escHtml(m.user)}</span>${keyBadge}`
        : `<span>${escHtml(m.user)}</span><span class="dot">·</span><span>端口 <span class="mono">${escHtml(String(m.port))}</span></span>${keyBadge}`;
    const titleText = m.named ? `${m.primary} — ${m.endpoint} · ${m.user}` : `${m.primary} — ${m.user} · 端口 ${m.port}`;
    const group = item.badge || '';
    const iconHtml = _sessionIconHtml(item.sshProfile, 'ss-row-icon');
    return `<div class="ss-row" role="option" id="ssh-tpl-opt-${escAttr(item.id)}" aria-selected="${selected}" data-id="${escAttr(item.id)}" title="${escAttr(titleText)}">
      ${iconHtml}
      <span class="ss-identity">${primary}<span class="ss-meta">${meta}</span></span>
      ${group ? `<span class="ss-group-name">${escHtml(group)}</span>` : ''}
      <span class="ss-open" aria-hidden="true">${Icons.iconSvg('enter-arrow', 15)}</span>
    </div>`;
}

function _syncSshTemplateSelection(scroll) {
    const list = document.getElementById('ssh-template-list');
    const search = document.getElementById('ssh-template-search');
    const activeId = _sshTpl ? _sshTpl.activeId : null;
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
    if (activeEl && scroll) activeEl.scrollIntoView({ block: 'nearest' });
}

function filterSSHTemplates(query) {
    const items = renderSSHTemplateList(query || '');
    _updateSshTemplateClearBtn();
    if (!_sshTpl) return;
    if (!(_sshTpl.activeId && items.some(i => i.id === _sshTpl.activeId))) {
        _sshTpl.activeId = items.length ? items[0].id : null;
    }
    _syncSshTemplateSelection(true);
}

function _updateSshTemplateClearBtn() {
    const search = document.getElementById('ssh-template-search');
    const clear = document.getElementById('ssh-template-clear');
    if (clear && search) clear.hidden = !search.value;
}

function clearSSHTemplateSearch() {
    const search = document.getElementById('ssh-template-search');
    if (!search) return;
    search.value = '';
    filterSSHTemplates('');
    search.focus();
}

function _applySshEditPrefill(prefill) {
    if (!prefill || typeof prefill !== 'object') return;
    const host = prefill.host ? String(prefill.host) : '';
    // Default connection name to host so first-try Save succeeds; sshDisplayModel
    // treats name === host as unnamed and renders the host once cleanly.
    const name = prefill.name ? String(prefill.name) : host;
    if (name) document.getElementById('ssh-edit-name').value = name;
    if (host) document.getElementById('ssh-edit-host').value = host;
    if (prefill.user) document.getElementById('ssh-edit-user').value = String(prefill.user);
    if (prefill.port) document.getElementById('ssh-edit-port').value = String(prefill.port);
}

// Default focus lands on connection name. When quick-add prefilled a host
// without a username, jump straight to username; when both host and username
// are already filled, focus the visible password input (falling back to name)
// so typing the password and pressing Enter saves immediately. When quick-add
// only prefilled a connection name, focus the host input so the user can enter
// the address right away.
function _resolveSshEditFocusTarget(isNew, prefill) {
    if (isNew && prefill && typeof prefill === 'object') {
        if (prefill.host) {
            if (!prefill.user) return document.getElementById('ssh-edit-user');
            const pwdEl = document.getElementById('ssh-edit-password');
            if (pwdEl && !pwdEl.disabled && pwdEl.style.display !== 'none') return pwdEl;
        } else if (prefill.name) {
            return document.getElementById('ssh-edit-host');
        }
    }
    return document.getElementById('ssh-edit-name');
}

function openSSHEdit(isNew, profileId, prefill) {
    _sshEditGeneration++;
    const editGeneration = _sshEditGeneration;
    _editingSSHId = isNew ? null : profileId;
    _sshTemplatePwd = '';
    _sshOpenedPwd = '';
    _sshStagedPwd = '';
    document.getElementById('ssh-edit-title').textContent = isNew ? '添加 SSH 连接' : '编辑 SSH 连接';

    // Remove old custom dropdown wrappers
    document.querySelectorAll('#overlay-ssh-edit .cust-dropdown').forEach(d => d.remove());

    // Reset form
    const nameEl = document.getElementById('ssh-edit-name');
    const hostEl = document.getElementById('ssh-edit-host');
    const userEl = document.getElementById('ssh-edit-user');
    const pwdEl = document.getElementById('ssh-edit-password');
    nameEl.value = '';
    nameEl.classList.remove('ssh-autofocus');
    hostEl.value = '';
    hostEl.classList.remove('ssh-autofocus');
    document.getElementById('ssh-edit-port').value = '22';
    userEl.value = '';
    userEl.classList.remove('ssh-autofocus');
    if (pwdEl) pwdEl.classList.remove('ssh-autofocus');
    _sshPwdDirty = true; // new profile: default true so any typed input counts as a password to save
    _renderPasswordField('edit'); // show the input field by default (new profile)
    document.getElementById('ssh-edit-note').value = '';
    document.getElementById('ssh-edit-keypath').value = '';
    document.getElementById('ssh-edit-group').value = '';
    document.getElementById('ssh-edit-auth').selectedIndex = 0;
    document.getElementById('ssh-edit-followcwd').classList.remove('on');
    document.getElementById('ssh-edit-clearonconnect').classList.add('on');
    // Clear the auth slider's inline placement so the first measurable sync of
    // this open is treated as a first placement (placed without transition).
    const authSlider = document.getElementById('ssh-auth-slider');
    if (authSlider) { authSlider.style.left = ''; authSlider.style.width = ''; }
    updateAuthFields();

    // Reset to connection tab
    switchSSHTab('conn');
    // Populate group select from existing profiles
    initGroupCombo();
    clearLoginScripts();

    // Password field: rebind handlers on every openSSHEdit (they may have been
    // overwritten)
    const pwdEditBtn = document.getElementById('ssh-pwd-edit-btn');
    if (pwdEditBtn) pwdEditBtn.onclick = () => { _sshPwdDirty = true; _renderPasswordField('edit'); };
    const pwdInput = document.getElementById('ssh-edit-password');
    if (pwdInput) {
        pwdInput.oninput = () => _updatePwdBtnVisibility();
        pwdInput.onkeydown = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (!_editingSSHId || !_editingProfileHasPassword()) {
                    // New or password-less profile: no status row to cancel
                    // back to. The global Esc handler skips inline-edit
                    // inputs, so close the dialog here — same as Esc on the
                    // name/host/user fields.
                    closeAllOverlays();
                    const tab = TabManager.getActive();
                    if (tab && tab.term) setTimeout(() => tab.term.focus(), 50);
                    return;
                }
                _sshPwdDirty = false;
                _renderPasswordField('view');
                showToast('已取消密码修改');
            } else if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                if (_editingSSHId) {
                    if (document.getElementById('ssh-pwd-inline-save').classList.contains('show')) {
                        _savePasswordInline();
                    }
                } else {
                    // New profile: Enter saves the whole dialog (the password
                    // is read from the input by saveSSHEdit).
                    saveSSHEdit();
                }
            }
        };
        pwdInput.onblur = () => {
            // Only the edit-existing flow with a saved password cancels back
            // to the status row on blur. For a new or password-less profile
            // the typed password must survive until the dialog saves —
            // discarding it here silently saved the profile without a
            // password (and the status row would lie about one existing).
            if (_editingSSHId && _sshPwdDirty && _editingProfileHasPassword()) {
                _sshPwdDirty = false;
                _renderPasswordField('view');
                showToast('已取消密码修改');
            }
        };
    }
    // Save-button mousedown must prevent the input from blurring: otherwise the
    // blur handler reverts the field to view mode (clearing the value and
    // switching back to the status row) before the save reads input.value,
    // losing the password. mousedown fires before blur (mousedown -> button
    // focus -> input blur), so preventDefault stops the default focus shift,
    // the input keeps focus, and the save reads the value normally; after a
    // successful save closeSSHEdit closes the panel anyway.
    // The button is a static page element and openSSHEdit runs on every open:
    // bind the guard once (same marker discipline as the manager lists) or
    // each open stacks another mousedown handler (legacy K3).
    const saveBtn = document.getElementById('ssh-edit-save-btn');
    if (saveBtn && !saveBtn._pwdBlurGuardBound) {
        saveBtn._pwdBlurGuardBound = true;
        saveBtn.addEventListener('mousedown', (e) => {
            if (document.activeElement && document.activeElement.id === 'ssh-edit-password') {
                e.preventDefault();
            }
        });
    }
    // The inline save/cancel buttons likewise block blur from racing ahead
    // (same one-shot binding rule)
    const inlineSave = document.getElementById('ssh-pwd-inline-save');
    const inlineCancel = document.getElementById('ssh-pwd-inline-cancel');
    const inlineEye = document.getElementById('ssh-pwd-inline-eye');
    [inlineSave, inlineCancel, inlineEye].forEach(btn => {
        if (!btn || btn._pwdBlurGuardBound) return;
        btn._pwdBlurGuardBound = true;
        btn.addEventListener('mousedown', (e) => e.preventDefault());
    });

    if (!isNew && profileId) {
        const p = (TabManager.sshProfiles || []).find(x => x.id === profileId);
        if (p) {
            // Snapshot before any render call reads the password state: the
            // profile may be upgraded in the background while the dialog is open.
            _sshOpenedPwd = p.encryptedPassword || '';
            document.getElementById('ssh-edit-name').value = p.name || '';
            document.getElementById('ssh-edit-host').value = p.host || '';
            document.getElementById('ssh-edit-port').value = p.port || '22';
            document.getElementById('ssh-edit-user').value = p.username || '';
            document.getElementById('ssh-edit-note').value = p.note || '';
            document.getElementById('ssh-edit-keypath').value = p.privateKeyPath || '';
            document.getElementById('ssh-edit-group').value = p.group || '';
            document.getElementById('ssh-edit-followcwd').classList.toggle('on', !!p.followCwd);
            document.getElementById('ssh-edit-clearonconnect').classList.toggle('on', p.clearOnConnect !== false);
            if (p.authType === 'key' || !!p.privateKeyPath) {
                document.getElementById('ssh-edit-auth').value = '密钥';
            }
            updateAuthFields();
            // Password configured: show the status row (🔒 password saved
            // encrypted + edit button), hide the input field.
            // _renderPasswordField must run after updateAuthFields — it operates
            // on the password row whose visibility updateAuthFields controls
            if (p.encryptedPassword) {
                _renderPasswordField('view');
                _sshPwdDirty = false; // password set and user didn't click edit = unchanged, keep the original
            }
            // Restore login scripts
            if (p.loginScripts && p.loginScripts.length > 0) {
                p.loginScripts.forEach(s => addLoginScriptRow(s.expect, s.send, s.isRegex, s.optional));
            }
        }
    } else if (isNew && prefill && typeof prefill === 'object') {
        _applySshEditPrefill(prefill);
    }
    openOverlay('overlay-ssh-edit');
    setTimeout(() => {
        const overlay = document.getElementById('overlay-ssh-edit');
        if (_sshEditGeneration !== editGeneration || !overlay || !overlay.classList.contains('open')) return;
        _initTabSlider();
        _syncSSHAuthTabs();
        convertSelects();
        const focusEl = _resolveSshEditFocusTarget(isNew, prefill);
        if (focusEl) {
            focusEl.focus();
            // Convenience autofocus must not paint the keyboard focus ring on
            // open; drop the suppression as soon as the field loses focus so a
            // later keyboard visit shows the normal accent ring.
            focusEl.classList.add('ssh-autofocus');
            focusEl.addEventListener('blur', () => focusEl.classList.remove('ssh-autofocus'), { once: true });
        }
    }, 100);
}

// ── Group combobox ──
// openSSHEdit calls initGroupCombo on every dialog open, but the input and
// menu are static page elements: the listeners are bound ONCE and each call
// only refreshes the option data (groups) and resets the keyboard index.
// Binding afresh per open stacked duplicate handlers and made typing in the
// group field progressively slower over a long session (legacy K3).
let _groupComboGroups = [];
let _groupComboActiveIdx = -1;
let _groupComboBound = false;

function initGroupCombo() {
    const input = document.getElementById('ssh-edit-group');
    const menu = document.getElementById('group-menu');
    _groupComboGroups = [...new Set((TabManager.sshProfiles || []).map(p => p.group).filter(Boolean))];
    _groupComboActiveIdx = -1;

    function renderOptions(filter) {
        const q = (filter || '').toLowerCase();
        const matched = _groupComboGroups.filter(g => g.toLowerCase().includes(q));
        menu.innerHTML = '';
        matched.forEach((g, i) => {
            const div = document.createElement('div');
            div.className = 'dd-option';
            div.textContent = g;
            // The keydown Enter branch picks via click(): answer both events.
            // A real mouse press fires mousedown then click; the pick is
            // idempotent, so handling it twice is harmless.
            const pick = (e) => {
                e.preventDefault();
                input.value = g;
                menu.classList.remove('open');
            };
            div.addEventListener('mousedown', pick);
            div.addEventListener('click', pick);
            menu.appendChild(div);
        });
        // "Create new" option when no exact match
        if (q && !_groupComboGroups.some(g => g.toLowerCase() === q)) {
            const div = document.createElement('div');
            div.className = 'dd-option create';
            // filter is user input: escape it now that the row is HTML, not plain text
            div.innerHTML = Icons.iconSvg('plusSmall', 11) + ' 创建分组 "' + escHtml(filter) + '"';
            const pickCreate = (e) => {
                e.preventDefault();
                menu.classList.remove('open');
            };
            div.addEventListener('mousedown', pickCreate);
            div.addEventListener('click', pickCreate);
            menu.appendChild(div);
        }
        if (matched.length > 0 || q) {
            menu.classList.add('open');
        } else {
            menu.classList.remove('open');
        }
        _groupComboActiveIdx = -1;
    }

    if (_groupComboBound) return;
    _groupComboBound = true;
    input.addEventListener('focus', () => renderOptions(input.value));
    input.addEventListener('input', () => renderOptions(input.value));
    // mousedown re-triggers renderOptions: after the user closes the menu with
    // Esc, clicking the input again (input never blurred, so focus/input events
    // don't fire) must reopen the dropdown
    input.addEventListener('mousedown', () => renderOptions(input.value));
    input.addEventListener('blur', () => setTimeout(() => menu.classList.remove('open'), 150));
    input.addEventListener('keydown', (e) => {
        const items = [...menu.querySelectorAll('.dd-option')];
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            _groupComboActiveIdx = Math.min(_groupComboActiveIdx + 1, items.length - 1);
            items.forEach((el, i) => el.classList.toggle('active', i === _groupComboActiveIdx));
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            _groupComboActiveIdx = Math.max(_groupComboActiveIdx - 1, 0);
            items.forEach((el, i) => el.classList.toggle('active', i === _groupComboActiveIdx));
        } else if (e.key === 'Enter' && _groupComboActiveIdx >= 0) {
            e.preventDefault();
            items[_groupComboActiveIdx].click();
        } else if (e.key === 'Escape') {
            e.stopPropagation();
            menu.classList.remove('open');
        }
    });
}
function _syncSSHAuthTabs() {
    const sel = document.getElementById('ssh-edit-auth');
    const tabs = document.getElementById('ssh-auth-tabs');
    const slider = document.getElementById('ssh-auth-slider');
    if (!sel || !tabs || !slider) return;
    tabs.querySelectorAll('.auth-tab').forEach(b => {
        const on = b.dataset.auth === sel.value;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const active = tabs.querySelector('.auth-tab.active');
    if (!active) return;
    // The overlay is display:none while the dialog opens; measuring then
    // yields 0, and the first real write would animate the pill growing in
    // from zero width. Skip unmeasurable writes and place the first
    // measurable one with transitions off (same first-frame suppression idiom
    // as _initTabSlider); openSSHEdit resets the inline width on every open
    // so the first placement of each open is instant. Only genuine auth-tab
    // switches animate.
    if (!active.offsetWidth) return;
    if (!slider.style.width) {
        slider.style.transition = 'none';
        slider.style.left = active.offsetLeft + 'px';
        slider.style.width = active.offsetWidth + 'px';
        void slider.offsetWidth; // force the style flush before restoring
        slider.style.transition = '';
        return;
    }
    slider.style.left = active.offsetLeft + 'px';
    slider.style.width = active.offsetWidth + 'px';
}
function setSSHAuth(value) {
    const sel = document.getElementById('ssh-edit-auth');
    if (!sel) return;
    sel.value = value;
    updateAuthFields();
}
// Native file picker for the private key path: fills the input, manual typing
// stays possible. Reuses the shared show-open-dialog invoke (single file). The
// dialog is non-modal to the app: a busy flag blocks stacked dialogs, and a
// late resolve is dropped when the edit overlay closed meanwhile (it would
// otherwise land in a freshly opened form for a different profile).
let _keyBrowseBusy = false;
async function browseSshKeyPath() {
    if (_keyBrowseBusy) return;
    _keyBrowseBusy = true;
    try {
        const result = await ipcRenderer.invoke('show-open-dialog', { properties: ['openFile'] });
        if (!result || result.canceled || !result.filePaths || !result.filePaths.length) return;
        if (!document.getElementById('overlay-ssh-edit').classList.contains('open')) return;
        document.getElementById('ssh-edit-keypath').value = result.filePaths[0];
    } catch (e) {
        showToast('无法打开文件选择框: ' + (e && e.message || e), true);
    } finally {
        _keyBrowseBusy = false;
    }
}
function updateAuthFields() {
    const sel = document.getElementById('ssh-edit-auth');
    if (!sel) return;
    const isKey = sel.value === '密钥';
    // The inactive branch is hidden outright (pre-v12 behavior): the dimmed
    // variant stayed in the tab order, so keyboard/Enter could still edit and
    // even save a password inline while the profile was on key auth. The two
    // credential branches are siblings inside #ssh-pwd-row and swap visibility
    // in place — the note sharing the row is auth-independent and stays
    // visible/editable, so the row count (and the dialog height) is identical
    // in both modes.
    const pwdField = document.getElementById('ssh-pwd-field');
    if (pwdField) pwdField.style.display = isKey ? 'none' : '';
    const keyRow = document.getElementById('ssh-key-row');
    if (keyRow) keyRow.style.display = isKey ? '' : 'none';
    // Belt-and-braces inertness in case a later restyle re-shows the row.
    const pwdInput = document.getElementById('ssh-edit-password');
    if (pwdInput) pwdInput.disabled = isKey;
    const keyInput = document.getElementById('ssh-edit-keypath');
    if (keyInput) keyInput.disabled = !isKey;
    const keyBrowse = document.getElementById('ssh-key-browse');
    if (keyBrowse) keyBrowse.disabled = !isKey;
    // A revealed or typed plaintext must not survive the switch to key auth
    // in readable form. Mask (do not clear): the value is never persisted
    // under key auth, and clearing would destroy it on an accidental toggle.
    if (isKey && pwdInput) {
        pwdInput.type = 'password';
        const eyeBtn = document.getElementById('ssh-pwd-inline-eye');
        if (eyeBtn) { eyeBtn.classList.remove('active'); eyeBtn.title = '显示密码'; }
    }
    // Switching back to password auth restores the saved-password row. The
    // background upgrade may have cleared the profile while this dialog was
    // open, but the dialog still holds the ciphertext it opened with.
    if (!isKey && _editingSSHId && !_sshPwdDirty && _editingProfileHasPassword()) {
        _renderPasswordField('view');
    }
    _syncSSHAuthTabs();
}

function switchSSHTab(name) {
    document.querySelectorAll('.panel-tab').forEach(t => t.classList.toggle('active', t.getAttribute('data-tab') === name));
    document.querySelectorAll('.ssh-tab-panel').forEach(p => p.classList.toggle('active', p.id === 'ssh-tab-' + name));
    // Animate pill slider
    const targetTab = document.querySelector('.panel-tab[data-tab="' + name + '"]');
    const tabsEl = document.getElementById('ssh-edit-tabs');
    const slider = document.getElementById('panel-tab-slider');
    if (targetTab && tabsEl && slider) {
        const tr = targetTab.getBoundingClientRect();
        const pr = tabsEl.getBoundingClientRect();
        slider.style.left = (tr.left - pr.left) + 'px';
        slider.style.top = (tr.top - pr.top) + 'px';
        slider.style.width = tr.width + 'px';
        slider.style.height = tr.height + 'px';
    }
    if (name === 'scripts') {
        requestAnimationFrame(() => _updateLSBadge());
    }
}

// Initialize slider position when panel opens
function _initTabSlider() {
    const activeTab = document.querySelector('.panel-tab.active');
    const tabsEl = document.getElementById('ssh-edit-tabs');
    const slider = document.getElementById('panel-tab-slider');
    if (!activeTab || !tabsEl || !slider) return;
    const tr = activeTab.getBoundingClientRect();
    const pr = tabsEl.getBoundingClientRect();
    slider.style.left = (tr.left - pr.left) + 'px';
    slider.style.top = (tr.top - pr.top) + 'px';
    slider.style.width = tr.width + 'px';
    slider.style.height = tr.height + 'px';
    // Disable transition on first render so it doesn't fly in from 0,0
    slider.style.transition = 'none';
    requestAnimationFrame(() => { slider.style.transition = ''; });
}

function _updateLSBadge() {
    const badge = document.getElementById('ls-tab-badge');
    if (!badge) return;
    const n = document.querySelectorAll('#login-scripts-container .login-script-row').length;
    badge.textContent = n > 0 ? n : '';
}

function clearLoginScripts() {
    const container = document.getElementById('login-scripts-container');
    if (container) container.innerHTML = '';
    _updateLSBadge();
}

function addLoginScriptRow(expect, send, isRegex, optional) {
    const container = document.getElementById('login-scripts-container');
    if (!container) return;
    const row = document.createElement('div');
    row.className = 'login-script-row';
    const makeValueInput = (className, placeholder, value) => {
        const input = document.createElement('input');
        input.className = className;
        input.placeholder = placeholder;
        input._rawValue = value || '';
        input.value = input._rawValue;
        // Single-line inputs strip newlines even through the value setter.
        // Keep the stored bytes until a real edit replaces them.
        input.addEventListener('input', () => { input._rawValue = input.value; });
        return input;
    };
    const expectInput = makeValueInput('ls-expect', 'Expect', expect);
    const sendInput = makeValueInput('ls-send', 'Send', send);
    const makeToggle = (label, title, enabled) => {
        const toggle = document.createElement('span');
        toggle.className = 'ls-toggle' + (enabled ? ' on' : '');
        toggle.title = title;
        toggle.textContent = label;
        toggle.addEventListener('click', () => toggle.classList.toggle('on'));
        return toggle;
    };
    const regexToggle = makeToggle('正则', '正则匹配', isRegex);
    const optionalToggle = makeToggle('可选', '可选匹配', optional);
    const deleteButton = document.createElement('button');
    deleteButton.className = 'ls-del';
    deleteButton.innerHTML = Icons.iconSvg('x', 12);
    deleteButton.addEventListener('click', () => deleteLoginScriptRow(deleteButton));
    row.appendChild(expectInput);
    row.appendChild(sendInput);
    row.appendChild(regexToggle);
    row.appendChild(optionalToggle);
    row.appendChild(deleteButton);
    container.appendChild(row);
    _updateLSBadge();
}

function deleteLoginScriptRow(btn) {
    const row = btn.closest('.login-script-row');
    if (row) { row.remove(); _updateLSBadge(); }
}

function collectLoginScripts() {
    const rows = document.querySelectorAll('#login-scripts-container .login-script-row');
    const scripts = [];
    const valueOf = input => input ? (input._rawValue ?? input.value ?? '') : '';
    rows.forEach(row => {
        const expect = valueOf(row.querySelector('.ls-expect'));
        const send = valueOf(row.querySelector('.ls-send'));
        const toggles = row.querySelectorAll('.ls-toggle');
        const isRegex = toggles[0]?.classList.contains('on') || false;
        const optional = toggles[1]?.classList.contains('on') || false;
        if (expect || send) {
            scripts.push({ expect, send, isRegex, optional });
        }
    });
    return scripts;
}

function closeSSHEdit() {
    _sshEditGeneration++;
    closeOverlay('overlay-ssh-edit');
}

async function saveSSHEdit() {
    const profileId = _editingSSHId;
    const editGeneration = _sshEditGeneration;
    const isCurrentEdit = () => _sshEditGeneration === editGeneration && _editingSSHId === profileId;
    const templatePassword = _sshTemplatePwd || '';
    // Snapshot the dialog's saved/staged ciphertext before queuing: the
    // callback may run after the dialog was closed and reopened on another
    // profile, and it must never read the new dialog's globals.
    const openedPwd = _sshOpenedPwd;
    const stagedPwd = _sshStagedPwd;
    const loginScripts = collectLoginScripts();
    const name = document.getElementById('ssh-edit-name').value.trim();
    const host = document.getElementById('ssh-edit-host').value.trim();
    const port = parseInt(document.getElementById('ssh-edit-port').value) || 22;
    const username = document.getElementById('ssh-edit-user').value.trim();
    // Password: read the input only when the user clicked "edit"
    // (_sshPwdDirty=true); in configured state without clicking edit = keep the
    // original password; clicked edit but cleared the input = keep the original
    // (clearing does not delete it)
    const password = _sshPwdDirty ? document.getElementById('ssh-edit-password').value : '';
    const note = document.getElementById('ssh-edit-note').value.trim();
    const group = document.getElementById('ssh-edit-group').value.trim();
    const authType = document.getElementById('ssh-edit-auth').value === '密钥' ? 'key' : 'password';
    const privateKeyPath = document.getElementById('ssh-edit-keypath').value.trim();
    const followCwd = document.getElementById('ssh-edit-followcwd').classList.contains('on');
    const clearOnConnect = document.getElementById('ssh-edit-clearonconnect').classList.contains('on');

    if (!name || !host) {
        showToast('名称和主机地址不能为空', true);
        return;
    }
    if (authType === 'key' && !privateKeyPath) {
        showToast('请选择私钥文件', true);
        document.getElementById('ssh-edit-keypath').focus();
        return;
    }

    const doSave = async (encryptedPassword) => {
        try {
            const changed = await _mutateSSHProfiles(current => {
                const idx = profileId ? current.findIndex(p => p.id === profileId) : -1;
                // A pending edit cannot resurrect a profile deleted while
                // encryption or an earlier persistence operation was pending.
                if (profileId && idx < 0) return null;
                const profile = {
                    id: profileId || ('ssh_' + Date.now()),
                    name, group, host, port, username, authType,
                    // Key authentication never uses a stored password: drop any
                    // ciphertext left over from an earlier password setup instead
                    // of keeping (and decrypting) a secret the profile does not use.
                    encryptedPassword: authType === 'key' ? ''
                        : (encryptedPassword !== undefined ? encryptedPassword
                            // A dialog-staged inline password (from switching a
                            // key profile to password mode) always overrides any
                            // stale legacy ciphertext left on disk. Otherwise,
                            // keep the stored ciphertext (or fall back to the
                            // opened snapshot if a background clear emptied it).
                            : (stagedPwd || (profileId ? ((current[idx].encryptedPassword || '') || openedPwd) : templatePassword))),
                    privateKeyPath: authType === 'key' ? privateKeyPath : '',
                    note, followCwd, clearOnConnect,
                    loginScripts,
                };
                const profiles = [...current];
                if (profileId) profiles[idx] = profile;
                else profiles.push(profile);
                return profiles;
            });
            if (!changed) return;
        } catch (e) {
            if (isCurrentEdit()) showToast('SSH 连接保存失败: ' + ((e && e.message) || e || 'unknown'), true);
            return;
        }
        if (!isCurrentEdit()) return;
        renderSSHManager();
        closeSSHEdit();
        showToast('SSH 连接已保存');
    };

    if (authType === 'password' && password) {
        try {
            const result = await ipcRenderer.invoke('encrypt-password', { plaintext: password });
            if (result.error) {
                if (isCurrentEdit()) showToast('密码加密失败: ' + result.error, true);
                return;
            }
            await doSave(result.encrypted);
        } catch(e) {
            if (isCurrentEdit()) showToast('密码加密失败', true);
        }
    } else {
        // No new password typed: editing keeps the profile's own ciphertext;
        // a template-created profile keeps the template's carried ciphertext.
        await doSave();
    }
}

function connectSSHProfile(profileId) {
    closeAllOverlays();
    const p = (TabManager.sshProfiles || []).find(x => x.id === profileId);
    if (!p) return;
    if (p.encryptedPassword || p.privateKeyPath) {
        ipcRenderer.invoke('register-credential', {
            encryptedPassword: p.encryptedPassword || '',
            privateKeyPath: p.privateKeyPath || '',
        }).then((res) => {
            const { credId, error } = res || {};
            if (_isCredentialDecryptFailure(res)) {
                showToast(_CRED_DECRYPT_FAIL_MSG, true);
                return;
            }
            if (error || !credId) {
                showToast('凭据注册失败: ' + (error || 'unknown'), true);
                return;
            }
            TabManager.createTab({
                name: p.name, type: 'ssh',
                host: p.host, port: p.port, user: p.username,
                credId, sshProfileId: p.id,
            });
        }).catch((e) => {
            if (_isCredentialDecryptFailure(null, e)) showToast(_CRED_DECRYPT_FAIL_MSG, true);
            else showToast('凭据注册失败: ' + ((e && e.message) || e || 'unknown'), true);
        });
    } else {
        TabManager.createTab({
            name: p.name, type: 'ssh',
            host: p.host, port: p.port, user: p.username,
            credId: null, sshProfileId: p.id,
        });
    }
}

function deleteSSHProfile(id) {
    showConfirm('确定删除此 SSH 连接？', async () => {
        try {
            await _mutateSSHProfiles(profiles => profiles.filter(p => p.id !== id));
        } catch (e) {
            showToast('SSH 连接删除失败: ' + ((e && e.message) || e || 'unknown'), true);
            return;
        }
        renderSSHManager();
        showToast('SSH 连接已删除');
    });
}

// ── Confirm dialog ──
