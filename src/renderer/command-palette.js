// Command palette — lists every shortcut action; search + keyboard navigation + Enter to execute
let _paletteSelected = 0;

// Action display order (semantic: tabs → splits → SSH → search → settings/quick commands)
const _paletteOrder = [
    'newTab', 'closeTab', 'nextTab', 'prevTab', 'renameTab', 'cloneTab', 'reconnectTab',
    'closePane', 'splitH', 'splitV', 'maximizePane',
    'extractPane', 'nextPane', 'prevPane', 'syncInput',
    'sshPanel', 'sftp',
    'search', 'openSettings', 'quickCommands'
];

function openPalette() {
    document.getElementById('overlay-palette').classList.add('open');
    _paletteSelected = 0;
    renderPaletteList();
    setTimeout(() => {
        const inp = document.getElementById('palette-input');
        if (inp) { inp.value = ''; inp.focus(); }
    }, 50);
}

function closePalette() {
    document.getElementById('overlay-palette').classList.remove('open');
    // Closing via the mask or the × button leaves focus on <body>; restore the
    // active terminal like closeSearch does. Re-checked at fire time: when the
    // close ran an action that opened another overlay (or the palette itself
    // reopened), that overlay keeps its focus.
    setTimeout(() => {
        if (document.querySelector('.overlay.open')) return;
        if (typeof _refocusActiveTerminal === 'function') _refocusActiveTerminal();
    }, 50);
}

function renderPaletteList(filter = '') {
    const list = document.getElementById('palette-list');
    const empty = document.getElementById('palette-empty');
    if (!list) return;
    const q = filter.toLowerCase();
    const bindings = typeof _getShortcutBindings === 'function' ? _getShortcutBindings() : {};

    const visibleIds = _paletteOrder.filter(id => {
        if (!q) return true;
        const label = (typeof SHORTCUT_LABELS !== 'undefined' ? SHORTCUT_LABELS[id] : '') || '';
        const shortcut = (bindings[id] || '').toLowerCase();
        return label.toLowerCase().includes(q) || shortcut.includes(q);
    });

    if (visibleIds.length === 0) {
        list.innerHTML = '';
        if (empty) empty.style.display = 'block';
        return;
    }
    if (empty) empty.style.display = 'none';

    let html = '';
    visibleIds.forEach((id, i) => {
        const label = (typeof SHORTCUT_LABELS !== 'undefined' ? SHORTCUT_LABELS[id] : id) || id;
        const combo = bindings[id] || '';
        const comboDisplay = typeof _comboDisplay === 'function' ? _comboDisplay(combo) : combo;
        const sel = i === _paletteSelected ? ' data-selected' : '';
        // V3 list item (flat list, no groups): name + shortcut
        html += `<div class="v3-item" role="option" aria-selected="${i === _paletteSelected}"${sel} data-action-id="${id}"
                  onclick="paletteClickItem('${id}')"
                  onmouseenter="paletteSelect(${i})">
                  <span class="v3-name">${escHtml(label)}</span>
                  ${comboDisplay ? `<span class="v3-kbd">${escHtml(comboDisplay)}</span>` : ''}
                </div>`;
    });
    list.innerHTML = html;
}

function paletteSelect(i) {
    _paletteSelected = i;
    const items = document.querySelectorAll('#palette-list .v3-item');
    items.forEach((el, idx) => {
        if (idx === i) {
            el.setAttribute('data-selected', '');
            el.setAttribute('aria-selected', 'true');
            el.scrollIntoView({ block: 'nearest' });
        } else {
            el.removeAttribute('data-selected');
            el.setAttribute('aria-selected', 'false');
        }
    });
}

function paletteFilter() {
    const inp = document.getElementById('palette-input');
    const q = inp ? inp.value : '';
    _paletteSelected = 0;
    renderPaletteList(q);
}

function paletteKeyDown(e) {
    // IME composition: Enter confirms a candidate, not "run the highlighted
    // action"; the arrows and Escape belong to the IME window as well.
    // Same guard as the session selector (session-selector.js).
    if (e.isComposing || e.keyCode === 229) return;
    const inp = document.getElementById('palette-input');
    const q = inp ? inp.value.toLowerCase() : '';
    const bindings = typeof _getShortcutBindings === 'function' ? _getShortcutBindings() : {};

    // The palette's own binding toggles it closed. The global dispatcher never
    // sees the combo here (its input guard returns while this field holds
    // focus), so the toggle branch in SHORTCUT_ACTIONS is unreachable without
    // this check. Compared against the CURRENT binding, not a hardcoded Ctrl+P.
    if (bindings.commandPalette && typeof comboFromEvent === 'function'
        && comboFromEvent(e) === bindings.commandPalette) {
        e.preventDefault();
        closePalette();
        return;
    }

    const visibleIds = _paletteOrder.filter(id => {
        if (!q) return true;
        const label = (typeof SHORTCUT_LABELS !== 'undefined' ? SHORTCUT_LABELS[id] : '') || '';
        const shortcut = (bindings[id] || '').toLowerCase();
        return label.toLowerCase().includes(q) || shortcut.includes(q);
    });

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        const n = Math.max(visibleIds.length, 1);
        _paletteSelected = (_paletteSelected + 1) % n;
        paletteSelect(_paletteSelected);
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const n = Math.max(visibleIds.length, 1);
        _paletteSelected = (_paletteSelected - 1 + n) % n;
        paletteSelect(_paletteSelected);
    } else if (e.key === 'Enter') {
        e.preventDefault();
        const id = visibleIds[_paletteSelected];
        if (id && typeof SHORTCUT_ACTIONS !== 'undefined' && SHORTCUT_ACTIONS[id]) {
            closePalette();
            SHORTCUT_ACTIONS[id]();
        }
    } else if (e.key === 'Escape') {
        closePalette();
    }
}

function paletteClickItem(id) {
    closePalette();
    if (typeof SHORTCUT_ACTIONS !== 'undefined' && SHORTCUT_ACTIONS[id]) {
        SHORTCUT_ACTIONS[id]();
    }
}
