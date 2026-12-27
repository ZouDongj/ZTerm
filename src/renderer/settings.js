// ZTerm - settings page body (custom dropdown/font-combo in settings-dropdown.js; color picker in color-picker.js; color conversion in color-utils.js)

function openSettings(page) {
    // If a live settings tab is already open, just switch to it. A tab whose
    // close is already committed (inside the exit-animation window) must not
    // be resurrected: switchTo would re-activate an id doRemove is about to
    // splice out, and the reopen would land on a terminal instead of the
    // settings page — create a fresh tab in that case, exactly like the
    // no-existing-tab path.
    const existing = TabManager.tabs.find(t => t.type === 'settings' && !TabManager._closingTabs.has(t.id));
    if (existing) { TabManager.switchTo(existing.id); }
    else {
        const id = 't_' + (TabManager._counter++);
        const tab = { id, name: '设置', type: 'settings', connected: true, command: '' };
        TabManager.tabs.push(tab);
        TabManager.switchTo(id);
        TabManager.render();
    }
    if (page) {
        // Switch to specific page after opening
        setTimeout(() => {
            const sidebarItem = document.querySelector(`.settings-sidebar-item[onclick*="${page}"]`);
            if (sidebarItem) switchSettingsTab(sidebarItem, page);
        }, 50);
    }
}

function closeSettingsTab() {
    // Same race guard as openSettings: only a tab NOT already committed to
    // close can be closed again (a reopen may have created a fresh settings
    // tab while an older one is still animating out).
    const tab = TabManager.tabs.find(t => t.type === 'settings' && !TabManager._closingTabs.has(t.id));
    if (!tab) return;
    TabManager.closeTab(tab.id);
}

function switchSettingsTab(el, page) {
    document.querySelectorAll('#settings-sidebar .settings-sidebar-item').forEach(x => x.classList.remove('active'));
    el.classList.add('active');
    document.querySelectorAll('#settings-content .settings-page').forEach(p => p.classList.remove('active'));
    const target = document.querySelector(`#settings-content .settings-page[data-page="${page}"]`);
    if (target) {
        target.classList.add('active');
        // Refresh SSH list when switching to ssh page
        if (page === 'ssh') renderSSHManagerInSettings();
        // Refresh quick commands list when switching to quickcommands page
        if (page === 'quickcommands') renderQCCommandsList();
        // Refresh highlight rules list when switching to highlight page
        if (page === 'highlight') { updateHighlightToggles(); renderHighlightRulesList(); }
        // Populate settings when switching to terminal/appearance
        if (page === 'terminal' || page === 'appearance') loadSettingsIntoForm();
        // Render shortcut list when switching to keys page
        if (page === 'keys') renderShortcutsList();
        // Refresh data dir info when switching to about page
        if (page === 'about') {
            loadDataDirInfo();
            loadAboutInfo();
            // The update-proxy input lives on this page — repopulate it here
            // too instead of relying solely on the tab-activation hook.
            const upEl = document.getElementById('set-update-proxy');
            if (upEl) upEl.value = _settingsConfig.updateProxy || '';
        }
        // Convert selects
        setTimeout(convertSelects, 50);
    }
}

function renderSSHManagerInSettings() {
    // Same renderer as the standalone manager overlay (ssh.js): identical row
    // content, actions and visual hierarchy
    renderSSHManagerInto(document.getElementById('settings-ssh-list'), _sshMgrView('settings-ssh-list'));
}

// The sidebar ships as plain labels so the markup stays easy to scan; decorate
// it once at startup with the same icon set used by the rest of the chrome.
function decorateSettingsSidebar() {
    const map = {
        terminal: 'terminal',
        appearance: 'palette',
        ssh: 'server',
        highlight: 'highlighter',
        quickcommands: 'zap',
        keys: 'keyboard',
        about: 'info',
    };
    document.querySelectorAll('.settings-sidebar-item').forEach(item => {
        if (item.querySelector('.settings-nav-icon')) return;
        const match = (item.getAttribute('onclick') || '').match(/'([^']+)'/);
        const name = match && map[match[1]];
        if (!name || typeof Icons === 'undefined') return;
        const span = document.createElement('span');
        span.className = 'settings-nav-icon';
        span.setAttribute('aria-hidden', 'true');
        span.innerHTML = Icons.iconSvg(name, 15);
        item.prepend(span);
    });
    // Elements carrying data-app-icon (menu icons such as the settings gear
    // and the SSH server) get their small artwork rendered here instead of
    // duplicating SVG inline.
    document.querySelectorAll('[data-app-icon]').forEach(el => {
        if (!el.querySelector('svg') && typeof Icons !== 'undefined') {
            el.innerHTML = Icons.iconSvg(el.dataset.appIcon, 14);
        }
    });
}
decorateSettingsSidebar();

function toggleSwitch(el) {
    el.classList.toggle('on');
}

function loadSettingsIntoForm() {
    const config = _settingsConfig;
    // Terminal
    const cursorEl = document.getElementById('set-cursor');
    if (cursorEl) cursorEl.value = config.cursor || 'bar';
    const sbEl = document.getElementById('set-scrollback');
    if (sbEl) sbEl.value = config.scrollback ?? 10000;
    const bellEl = document.getElementById('set-bell');
    if (bellEl) bellEl.value = config.bell || 'off';
    const blinkEl = document.getElementById('set-blink');
    if (blinkEl) blinkEl.value = config.cursorBlink !== false ? 'on' : 'off';
    const contrastEl = document.getElementById('set-contrast');
    if (contrastEl && config.minimumContrastRatio) contrastEl.value = config.minimumContrastRatio;
    const wsEl = document.getElementById('set-word-separators');
    if (wsEl) wsEl.value = _normalizeWordSeparators(config.wordSeparators);
    // Local shell defaults (options come from auto-detected profiles)
    const dsEl = document.getElementById('set-default-shell');
    if (dsEl) {
        dsEl.innerHTML = '';
        (TabManager.profiles || []).forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.id; opt.textContent = p.name;
            dsEl.appendChild(opt);
        });
        const def = getDefaultLocalProfile();
        if (def && def.id) dsEl.value = def.id;
    }
    const sdEl = document.getElementById('set-startup-dir');
    if (sdEl) sdEl.value = config.startupDir || '';
    const upEl = document.getElementById('set-update-proxy');
    if (upEl) upEl.value = config.updateProxy || '';
    // Shell visibility in session selector: one toggle row per local shell.
    // The group-level hint is static markup under the section title in
    // renderer.html (.settings-section-desc), not injected here.
    const svEl = document.getElementById('shell-visibility-list');
    if (svEl) {
        const hidden = config.hiddenProfiles || [];
        svEl.innerHTML = '';
        (TabManager.profiles || []).forEach(p => {
            const row = document.createElement('div');
            row.className = 'settings-row';
            const label = document.createElement('div');
            label.className = 'settings-card-label';
            const title = document.createElement('div');
            title.className = 'settings-card-title';
            title.textContent = p.name || '';
            label.appendChild(title);
            const toggle = document.createElement('div');
            toggle.className = `toggle-switch ${hidden.includes(p.id) ? '' : 'on'}`;
            toggle.id = 'toggle-shell-' + p.id;
            toggle.addEventListener('click', () => { toggleSwitch(toggle); saveTerminal(); });
            row.appendChild(label);
            row.appendChild(toggle);
            svEl.appendChild(row);
        });
    }
    setToggle('toggle-autocopy', config.autoCopy !== false);
    setToggle('toggle-rightclick', config.rightClickPaste !== false);
    // Appearance
    const fontEl = document.getElementById('set-font');
    if (fontEl) {
        // Extract the first font name from CSS font-family string for display
        const fullFamily = config.fontFamily || '';
        const firstFont = _firstFontName(fullFamily);
        const match = [...fontEl.options].find(o => o.value === firstFont);
        if (match) fontEl.value = firstFont;
    }
    const fontSizeEl = document.getElementById('set-font-size');
    if (fontSizeEl) fontSizeEl.value = config.fontSize || 16;
    const lhEl = document.getElementById('set-line-height');
    if (lhEl) lhEl.value = config.lineHeight || 1.125;
    const fwEl = document.getElementById('set-font-weight');
    if (fwEl) fwEl.value = config.fontWeight || '400';
    const fwbEl = document.getElementById('set-font-weight-bold');
    if (fwbEl) fwbEl.value = config.fontWeightBold || '600';
    const fallbackEl = document.getElementById('set-fallback-font');
    if (fallbackEl && config.fallbackFont) fallbackEl.value = config.fallbackFont;
    const schemeEl = document.getElementById('set-terminal-scheme');
    if (schemeEl) populateTerminalSchemeSelect(schemeEl, config.terminalScheme || 'onedark');
    const accentInput = document.getElementById('set-accent');
    if (accentInput && config.accentColor) {
        accentInput.value = config.accentColor;
        updateAccentDot();
    }
    setToggle('toggle-animations', config.animations !== false);
    setToggle('toggle-statusdot', config.showStatusDot !== false);
    setToggle('toggle-adaptive-tab-width', config.adaptiveTabWidth === true);
    setToggle('toggle-pane-ring', config.paneRing === true);
    setToggle('toggle-panel-edge', config.panelEdge !== false);
    setToggle('toggle-sftp-material', config.sftpMaterial === true);
    setToggle('toggle-smartcopy', config.smartCopy !== false);
    setToggle('toggle-osc52', config.osc52 !== false);
    setToggle('toggle-restore-local', config.restoreLocalContent === true);

    renderAccentSwatches();
    populateFontList();
    setTimeout(convertSelects, 80);
}

function selectAccent(hex) {
    const input = document.getElementById('set-accent');
    if (input) {
        input.value = hex;
        // updateAccentDot is the single sync point for swatch .active /
        // aria-checked / roving tabindex (it also covers the picker and the
        // hex field); nothing swatch-related is re-written here.
        updateAccentDot();
        saveAppearance();
    }
}

function renderAccentSwatches() {
    const container = document.getElementById('accent-swatches');
    if (!container) return;
    const colors = ['#61afef', '#9CA3FF', '#8BC4FF', '#A8DAB5', '#FFB74D', '#F2B8B5', '#abb2bf', '#87CEEB'];
    const current = document.getElementById('set-accent')?.value || '#61afef';
    container.setAttribute('role', 'radiogroup');
    container.setAttribute('aria-label', '强调色预设');
    container.innerHTML = '';
    let anyOn = false;
    colors.forEach(c => {
        const sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'accent-swatch';
        sw.style.background = c;
        sw.style.color = c;
        sw.setAttribute('data-color', c.replace('#', ''));
        sw.title = c;
        sw.setAttribute('role', 'radio');
        // WCAG relative luminance: pick the tick that stays visible on any
        // current or future preset (0.179 matches the shadcn recipe).
        const r = parseInt(c.slice(1, 3), 16) / 255;
        const g = parseInt(c.slice(3, 5), 16) / 255;
        const b = parseInt(c.slice(5, 7), 16) / 255;
        const lin = v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        sw.style.setProperty('--swatch-tick', lum > 0.179 ? '#111111' : '#ffffff');
        const on = c.toUpperCase() === current.toUpperCase();
        sw.setAttribute('aria-checked', on ? 'true' : 'false');
        // Roving tabindex: one tab stop for the whole group, on the checked
        // swatch (or the first when a custom hex checks nothing).
        sw.setAttribute('tabindex', on ? '0' : '-1');
        anyOn = anyOn || on;
        if (on) sw.classList.add('active');
        sw.onclick = () => selectAccent(c);
        container.appendChild(sw);
    });
    if (!anyOn && container.children[0]) container.children[0].setAttribute('tabindex', '0');
    // Radiogroup keyboard model: arrows/Home/End move AND select (the roving
    // tab stop follows the selection via updateAccentDot). Space/Enter keep
    // their native button activation (click → selectAccent). Assigned, not
    // bound, so re-renders stay idempotent.
    container.onkeydown = (e) => {
        const swatches = [...container.querySelectorAll('.accent-swatch')];
        if (!swatches.length) return;
        let idx;
        if (e.key === 'Home') idx = 0;
        else if (e.key === 'End') idx = swatches.length - 1;
        else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            const dir = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
            const cur = swatches.indexOf(document.activeElement);
            idx = (cur < 0 ? 0 : cur + dir + swatches.length) % swatches.length;
        } else return;
        e.preventDefault();
        const target = swatches[idx];
        target.focus();
        // Route through the swatch's own click so keyboard selection shares
        // the exact click path (canonical-case hex, single selection owner).
        target.click();
    };
}

// Font lists barely change while the app runs; the enumeration cache lives in
// font-governance.js (getSystemFonts/peekSystemFonts, loaded before this file)
// and is shared with the terminal font-chain governance, so each settings
// visit does not re-enumerate fonts and rebuild thousands of <option> nodes.
function populateFontList() {
    const cached = typeof peekSystemFonts === 'function' ? peekSystemFonts() : null;
    if (cached) {
        _buildFontSelects(cached);
        return;
    }
    if (typeof getSystemFonts !== 'function') return;
    // On failure the shared getter resets itself, so the next settings visit
    // retries the enumeration instead of latching a rejected promise forever.
    getSystemFonts().then(fonts => { if (fonts) _buildFontSelects(fonts); });
}

// Split from populateFontList so the cached path can rebuild synchronously.
function _buildFontSelects(allFonts) {
    {

        // Populate terminal font dropdown with ALL system fonts
        // Restore the value from _settingsConfig: on the first settings visit
        // the select is still empty and select.value has lost the configured
        // value; restoring from config keeps later saveAppearance reads correct
        const fontEl = document.getElementById('set-font');
        if (fontEl) {
            const current = _settingsConfig.fontFamily || fontEl.value;
            fontEl.innerHTML = '';
            allFonts.forEach(f => {
                const opt = document.createElement('option');
                opt.value = `'${f}',monospace`;
                opt.textContent = f;
                fontEl.appendChild(opt);
            });
            const opt = document.createElement('option');
            opt.value = 'monospace';
            opt.textContent = 'Monospace';
            fontEl.appendChild(opt);
            // Configured font is missing from the enumerated list (uninstalled?) → append an option to preserve the configured value
            if (current && ![...fontEl.options].some(o => o.value === current)) {
                const extra = document.createElement('option');
                extra.value = current;
                extra.textContent = current.replace(/'/g, '').replace(/,monospace$/, '');
                fontEl.appendChild(extra);
            }
            if (current) fontEl.value = current;
        }

        // Populate UI font dropdown (UI font; defaults to the system font stack)
        const uiFontEl = document.getElementById('set-ui-font');
        if (uiFontEl) {
            const current = _settingsConfig.uiFont || '';
            uiFontEl.innerHTML = '';
            allFonts.forEach(f => {
                const opt = document.createElement('option');
                opt.value = `'${f}',sans-serif`;
                opt.textContent = f;
                uiFontEl.appendChild(opt);
            });
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '系统默认';
            uiFontEl.appendChild(opt);
            // Configured font is missing from the enumerated list → append an option to preserve the configured value
            if (current && ![...uiFontEl.options].some(o => o.value === current)) {
                const extra = document.createElement('option');
                extra.value = current;
                extra.textContent = current.replace(/'/g, '').replace(/,sans-serif$/, '');
                uiFontEl.appendChild(extra);
            }
            // Same restore pattern as the fallback selects below: assign even
            // an empty current so a saved '系统默认' re-selects that option
            // instead of leaving the first font auto-selected.
            uiFontEl.value = current || '';
        }

        // Populate UI fallback font dropdown
        const uiFbEl = document.getElementById('set-ui-fallback-font');
        if (uiFbEl) {
            const current = _settingsConfig.uiFallbackFont || '';
            uiFbEl.innerHTML = '';
            allFonts.forEach(f => {
                const opt = document.createElement('option');
                opt.value = f;
                opt.textContent = f;
                uiFbEl.appendChild(opt);
            });
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '无';
            uiFbEl.appendChild(opt);
            if (current && ![...uiFbEl.options].some(o => o.value === current)) {
                const extra = document.createElement('option');
                extra.value = current;
                extra.textContent = current;
                uiFbEl.appendChild(extra);
            }
            uiFbEl.value = current || '';
        }

        // Sync the follow-terminal toggle state and row visibility
        syncUiFollowUI();

        // Populate fallback font dropdown with ALL system fonts
        const fallbackEl = document.getElementById('set-fallback-font');
        if (fallbackEl) {
            const current = _settingsConfig.fallbackFont !== undefined ? _settingsConfig.fallbackFont : fallbackEl.value;
            fallbackEl.innerHTML = '';
            allFonts.forEach(f => {
                const opt = document.createElement('option');                opt.value = f;
                opt.textContent = f;
                fallbackEl.appendChild(opt);
            });
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '无';
            fallbackEl.appendChild(opt);
            if (current && ![...fallbackEl.options].some(o => o.value === current)) {
                const extra = document.createElement('option');
                extra.value = current;
                extra.textContent = current;
                fallbackEl.appendChild(extra);
            }
            fallbackEl.value = current || '';
        }

        // Re-convert selects to custom dropdowns with new options
        setTimeout(convertSelects, 50);
        // The hint depends on the enumerated list — refresh it whenever the
        // options are (re)built, including the async enumeration arrival.
        _updateNfMonoHint();
    }
}

// Default UI font: system font stack (no external font dependency; stable on intranet/offline networks)
const DEFAULT_UI_FONT = "'Segoe UI','Microsoft YaHei UI',system-ui,sans-serif";

// Follow-terminal-font toggle for the UI font: when on, the UI reuses the terminal font combination and the UI font settings are hidden
function toggleUiFollowTerminal() {
    _settingsConfig.uiFollowTerminal = !(_settingsConfig.uiFollowTerminal !== false);
    syncUiFollowUI();
    const saving = persistSettings();
    applyUiFont();
    return saving;
}

function syncUiFollowUI() {
    const follow = _settingsConfig.uiFollowTerminal !== false;
    const sw = document.getElementById('toggle-ui-follow');
    if (sw) sw.classList.toggle('on', follow);
    const rowUi = document.getElementById('row-ui-font');
    const rowFb = document.getElementById('row-ui-fallback');
    if (rowUi) rowUi.style.display = follow ? 'none' : '';
    if (rowFb) rowFb.style.display = follow ? 'none' : '';
}

// Apply the UI font to body:
// follow terminal → terminal font + terminal fallback; independent → UI font + UI fallback
function applyUiFont() {
    const follow = _settingsConfig.uiFollowTerminal !== false;
    let family;
    if (follow) {
        family = _normalizeFontFamily(_settingsConfig.fontFamily, _settingsConfig.fallbackFont) + ',system-ui,sans-serif';
    } else {
        family = _normalizeFontFamily(_settingsConfig.uiFont, _settingsConfig.uiFallbackFont) + ',system-ui,sans-serif';
    }
    document.body.style.fontFamily = family || DEFAULT_UI_FONT;
}

// Read a font select's current value. While the async system-font enumeration
// has not populated any options yet the select reads ''; persist the
// configured value in that window instead, so an early appearance save cannot
// blank the stored fonts. Once options exist the select is authoritative —
// '' is then a real choice ('系统默认' / '无').
function _fontSelectValue(id, fallback) {
    const el = document.getElementById(id);
    if (!el || el.options.length === 0) return fallback || '';
    return el.value;
}

// NF Mono hint under the terminal-font field: when the chosen family is a
// Nerd Font NON-Mono variant whose Mono counterpart is installed, suggest the
// swap (non-Mono NF icons measure 1.19-1.88x the cell width and overprint or
// truncate in the WebGL atlas). Informational only — no warning styling, and
// the UI-font fields never get the hint.
function _updateNfMonoHint() {
    const hint = document.getElementById('set-font-nf-hint');
    if (!hint) return;
    const installed = typeof peekSystemFonts === 'function' ? peekSystemFonts() : null;
    const mono = installed && typeof suggestNfMonoCounterpart === 'function'
        ? suggestNfMonoCounterpart(_fontSelectValue('set-font', _settingsConfig.fontFamily), installed)
        : null;
    if (mono) {
        hint.textContent = `当前为非等宽版 Nerd Font，图标可能超宽溢出；建议改用已安装的等宽版「${mono}」`;
        hint.style.display = '';
    } else {
        hint.style.display = 'none';
    }
}

// Font-weight validation: a number 1-1000 (xterm accepts only a number 1-1000 or 'normal'/'bold'/'100'..'900'
// hundred-step strings; numeric strings like '550' are silently reset to the default — so this must return a number)
function saveAppearance() {
    const fontFamily = _fontSelectValue('set-font', _settingsConfig.fontFamily);
    const uiFont = _fontSelectValue('set-ui-font', _settingsConfig.uiFont);
    const uiFallbackFont = _fontSelectValue('set-ui-fallback-font', _settingsConfig.uiFallbackFont);
    const fontSize = parseFloat(document.getElementById('set-font-size')?.value) || 16;
    // Line-height validation: xterm's option setter throws on any value < 1,
    // which would abort every later appearance hot-apply with no feedback
    // until the app restarts. Reject the bad value instead: revert the input
    // to the last valid config value (default 1.125), toast, and keep saving
    // the remaining fields — same policy as the accent check below.
    const lhEl = document.getElementById('set-line-height');
    let lineHeight = parseFloat(lhEl?.value);
    if (!Number.isFinite(lineHeight) || lineHeight < 1) {
        const prev = parseFloat(_settingsConfig.lineHeight);
        lineHeight = (Number.isFinite(prev) && prev >= 1) ? prev : 1.125;
        if (lhEl) lhEl.value = String(lineHeight);
        showToast('行高需为不小于 1 的数值', true);
    }
    const fontWeight = _clampFontWeight(document.getElementById('set-font-weight')?.value, '400');
    const fontWeightBold = _clampFontWeight(document.getElementById('set-font-weight-bold')?.value, '600');
    // The persisted accent must pass the same 6-digit hex check as
    // applyAccentColor; an invalid input (e.g. 3-digit '#fff', which the
    // accent dot still renders as valid CSS) would otherwise be saved and
    // silently fall back to the default on the next launch. Revert the input
    // to the last valid value instead of persisting the bad one.
    const accentInput = document.getElementById('set-accent');
    const hex6 = /^#?[0-9a-f]{6}$/i;
    let accentColor = accentInput?.value || '#61afef';
    if (!hex6.test(accentColor)) {
        const prev = _settingsConfig.accentColor;
        accentColor = (prev && hex6.test(prev)) ? prev : '#61afef';
        if (accentInput) accentInput.value = accentColor;
        showToast('强调色需为 6 位十六进制颜色', true);
    }
    const fallbackFont = _fontSelectValue('set-fallback-font', _settingsConfig.fallbackFont);
    updateAccentDot();
    const animations = getToggle('toggle-animations');
    const showStatusDot = getToggle('toggle-statusdot');
    const adaptiveTabWidth = getToggle('toggle-adaptive-tab-width');
    const paneRing = getToggle('toggle-pane-ring');
    const panelEdge = getToggle('toggle-panel-edge');
    const sftpMaterial = getToggle('toggle-sftp-material');
    const terminalScheme = document.getElementById('set-terminal-scheme')?.value || 'onedark';
    const minimumContrastRatio = parseFloat(document.getElementById('set-contrast')?.value) || 1;

    const config = { fontFamily, uiFont, uiFallbackFont, fontSize, lineHeight, fontWeight, fontWeightBold, accentColor, fallbackFont, animations, showStatusDot, adaptiveTabWidth, paneRing, panelEdge, sftpMaterial, terminalScheme, minimumContrastRatio, theme: 'dark' };
    _settingsConfig = { ..._settingsConfig, ...config };
    const saving = persistSettings();
    applyUiFont();
    _updateNfMonoHint();

    // Apply animations setting (mirrors onto both .window and document.body).
    applyNoAnimationsClass(animations);
    if (typeof applyChromeFlags === 'function') applyChromeFlags();

    // Apply status dot and adaptive tab width settings; TabManager.render()
    // detects adaptiveTabWidth flips via _lastAdaptiveTabWidth, invalidates
    // cached widths, re-measures under the new CSS floor, and forces relayout.
    TabManager.render();

    // Apply terminal color scheme (all terminals + container background)
    applyTerminalScheme();

    // Apply font settings to existing terminals
    // Must use the same quote normalization as startup, otherwise an unquoted monospace becomes a CSS generic keyword and changes CJK fallback
    // Governance (font-governance.js) remediates only the built-in default
    // chains (non-Mono NF swap / NF Mono append); an explicitly configured
    // chain hot-applies verbatim — the same scope terminal init applies, so a
    // settings save cannot reintroduce a rewrite the user did not choose. With
    // a cold enumeration cache a governed chain passes through unchanged and
    // terminal.js's governance kick re-applies the governed form when the list
    // arrives.
    const normalizedFontFamily = _normalizeFontFamily(fontFamily, fallbackFont);
    const appliedFontFamily = fontFamily
        ? ((typeof governTerminalFontFamily === 'function'
            && (typeof isDefaultTerminalFontFamily !== 'function' || isDefaultTerminalFontFamily(fontFamily)))
            ? governTerminalFontFamily(normalizedFontFamily)
            : normalizedFontFamily)
        : '';
    TabManager.tabs.forEach(t => {
        if (t.term) {
            if (appliedFontFamily) t.term.options.fontFamily = appliedFontFamily;
            t.term.options.fontSize = fontSize;
            t.term.options.lineHeight = lineHeight;
            t.term.options.fontWeight = fontWeight;
            t.term.options.fontWeightBold = fontWeightBold;
            t.term.options.minimumContrastRatio = minimumContrastRatio;
            if (t._smoothCursor) t._smoothCursor.setOptions({ animations });
        }
        if (t.splitRoot) {
            getAllPanes(t).forEach(p => {
                if (p.term) {
                    if (appliedFontFamily) p.term.options.fontFamily = appliedFontFamily;
                    p.term.options.fontSize = fontSize;
                    p.term.options.lineHeight = lineHeight;
                    p.term.options.fontWeight = fontWeight;
                    p.term.options.fontWeightBold = fontWeightBold;
                    p.term.options.minimumContrastRatio = minimumContrastRatio;
                    if (p._smoothCursor) p._smoothCursor.setOptions({ animations });
                }
            });
        }
    });
    return saving;
}

function saveTerminal() {
    const cursor = document.getElementById('set-cursor')?.value || 'bar';
    // Scrollback validation: xterm's option setter throws on a negative
    // value, which would abort every later terminal-settings hot-apply.
    // Reject the bad value instead: revert the input to the last valid
    // config value (default 10000), toast, and keep saving the remaining
    // fields — same policy as the invalid-accent check in saveAppearance.
    const sbEl = document.getElementById('set-scrollback');
    let scrollback = parseInt(sbEl?.value);
    if (!Number.isFinite(scrollback) || scrollback < 0) {
        const prev = parseInt(_settingsConfig.scrollback);
        scrollback = (Number.isFinite(prev) && prev >= 0) ? prev : 10000;
        if (sbEl) sbEl.value = String(scrollback);
        showToast('回滚行数需为不小于 0 的整数', true);
    }
    const bell = document.getElementById('set-bell')?.value || 'off';
    const cursorBlink = (document.getElementById('set-blink')?.value || 'on') === 'on';
    // Double-click word separators: the raw input string, verbatim (spaces,
    // quotes and backticks are literal separator characters, so no trim).
    // '' means "follow the vendored default" on the apply side below.
    const wordSeparators = _normalizeWordSeparators(document.getElementById('set-word-separators')?.value);
    const autoCopy = getToggle('toggle-autocopy');
    const rightClickPaste = getToggle('toggle-rightclick');
    // Rich-text copy was removed while unimplemented; never call getToggle on
    // the absent element because getToggle defaults missing elements to true.
    const richTextCopy = false;
    const smartCopy = getToggle('toggle-smartcopy');
    const osc52 = getToggle('toggle-osc52');
    const restoreLocalContent = getToggle('toggle-restore-local');
    const defaultShell = document.getElementById('set-default-shell')?.value || '';
    const startupDir = document.getElementById('set-startup-dir')?.value || '';
    const updateProxy = (document.getElementById('set-update-proxy')?.value || '').trim();
    const hiddenProfiles = (TabManager.profiles || [])
        .filter(p => { const el = document.getElementById('toggle-shell-' + p.id); return el && !el.classList.contains('on'); })
        .map(p => p.id);

    const config = { cursor, scrollback, bell, cursorBlink, wordSeparators, autoCopy, rightClickPaste, richTextCopy, smartCopy, osc52, restoreLocalContent, defaultShell, startupDir, updateProxy, hiddenProfiles };
    _settingsConfig = { ..._settingsConfig, ...config };
    if (typeof _syncOsc52Permission === 'function') _syncOsc52Permission();
    const saving = persistSettings();

    TabManager.tabs.forEach(t => {
        if (!restoreLocalContent) {
            if (typeof clearTabCapture === 'function') {
                clearTabCapture(t);
            } else {
                t._contentBuffer = '';
                delete t._contentCols;
                delete t._contentRows;
                delete t._contentColSegments;
                delete t._replaySeparatorPending;
            }
        }
        if (t.term) {
            t.term.options.cursorBlink = cursorBlink;
            t.term.options.cursorStyle = cursor;
            t.term.options.scrollback = scrollback;
            // Word separators are read live from rawOptions at click time,
            // so the assignment takes effect on the next double-click without
            // a repaint. Assigning '' (setting cleared) resets to the vendored
            // default: xterm's option sanitizer substitutes its own default
            // for falsy values, so no hardcoded copy of the default is needed.
            t.term.options.wordSeparator = wordSeparators;
            if (t._smoothCursor) t._smoothCursor.setOptions({ cursorBlink, cursorStyle: cursor });
            t.term._cursorStyleDefaults?.setUserOptions({ cursorStyle: cursor, cursorBlink });
        }
        if (t.splitRoot) {
            getAllPanes(t).forEach(p => {
                if (p.term) {
                    p.term.options.cursorBlink = cursorBlink;
                    p.term.options.cursorStyle = cursor;
                    p.term.options.scrollback = scrollback;
                    p.term.options.wordSeparator = wordSeparators;
                    if (p._smoothCursor) p._smoothCursor.setOptions({ cursorBlink, cursorStyle: cursor });
                    p.term._cursorStyleDefaults?.setUserOptions({ cursorStyle: cursor, cursorBlink });
                }
            });
        }
    });
    return saving;
}

function persistSettings() {
    const config = { ..._settingsConfig };
    if (Array.isArray(config.hiddenProfiles)) config.hiddenProfiles = [...config.hiddenProfiles];
    // Queue the entire captured snapshot. Sequencing only its two commands
    // would still let a later appearance reply overtake an older terminal write.
    const writeSnapshot = () => ipcRenderer.invoke('save-appearance', {
        fontFamily: config.fontFamily,
        uiFont: config.uiFont,
        uiFallbackFont: config.uiFallbackFont,
        uiFollowTerminal: config.uiFollowTerminal,
        fontSize: config.fontSize,
        lineHeight: config.lineHeight,
        fontWeight: config.fontWeight,
        fontWeightBold: config.fontWeightBold,
        accentColor: config.accentColor,
        fallbackFont: config.fallbackFont,
        terminalScheme: config.terminalScheme,
        theme: 'dark',
        animations: config.animations,
        showStatusDot: config.showStatusDot,
        adaptiveTabWidth: config.adaptiveTabWidth,
        showStatusbar: config.showStatusbar,
        paneRing: config.paneRing,
        panelEdge: config.panelEdge,
        sftpMaterial: config.sftpMaterial,
        minimumContrastRatio: config.minimumContrastRatio,
    }).then(() => ipcRenderer.invoke('save-terminal-settings', {
        cursor: config.cursor,
        scrollback: config.scrollback,
        bell: config.bell,
        cursorBlink: config.cursorBlink,
        wordSeparators: config.wordSeparators,
        autoCopy: config.autoCopy,
        rightClickPaste: config.rightClickPaste,
        richTextCopy: config.richTextCopy,
        smartCopy: config.smartCopy,
        osc52: config.osc52,
        restoreLocalContent: config.restoreLocalContent,
        defaultShell: config.defaultShell,
        startupDir: config.startupDir,
        updateProxy: config.updateProxy,
        hiddenProfiles: config.hiddenProfiles,
        qcAutoEnter: config.qcAutoEnter,
    }));
    const previous = persistSettings._pending;
    const saving = previous ? previous.then(writeSnapshot, writeSnapshot) : writeSnapshot();
    persistSettings._pending = saving;
    const finish = () => {
        if (persistSettings._pending === saving) persistSettings._pending = null;
    };
    // UI events may ignore the result; explicit callers still receive the
    // original rejecting promise rather than a fulfilled logging promise.
    saving.then(finish, error => {
        finish();
        console.error('[persistSettings]', error);
        const message = error && error.message ? error.message : String(error);
        showToast('设置保存失败，请重试：' + message, true);
    });
    return saving;
}

async function loadSettings() {
    try {
        const full = await ipcRenderer.invoke('load-settings');
        if (full) {
            _settingsConfig = {
                ...(full.terminal || {}),
                ...(full.appearance || {}),
                shortcuts: full.shortcuts || {},
            };
            if (typeof _syncOsc52Permission === 'function') _syncOsc52Permission();
            // Restore persisted statusbar visibility as soon as config is in
            if (typeof applyChromeFlags === 'function') applyChromeFlags();
            applyStatusbarVisibility();
            return;
        }
    } catch(e) { console.error('[loadSettings]', e); }
    _settingsConfig = { cursor: 'bar', scrollback: 10000, bell: 'off', cursorBlink: true, autoCopy: true, rightClickPaste: true, fontFamily: '"JetBrainsMonoNL NF", "HarmonyOS Sans SC", monospace', fontSize: 16, lineHeight: 1.125, fontWeight: '400', fontWeightBold: '600', accentColor: '#61afef', theme: 'dark', animations: true, showStatusDot: true, adaptiveTabWidth: false, paneRing: false, panelEdge: true, sftpMaterial: false, restoreLocalContent: false, smartCopy: true, osc52: true, richTextCopy: false };
    if (typeof _syncOsc52Permission === 'function') _syncOsc52Permission();
    if (typeof applyChromeFlags === 'function') applyChromeFlags();
    applyStatusbarVisibility();
}

