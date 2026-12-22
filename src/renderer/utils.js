// ZTerm - shared utilities (extracted verbatim from renderer.html; logic unchanged)
const { ipcRenderer, webUtils } = require('electron');
const { Terminal } = require('@xterm/xterm');
const { FitAddon } = require('@xterm/addon-fit');
const { WebglAddon } = require('@xterm/addon-webgl');
const { SearchAddon } = require('@xterm/addon-search');
const { ClipboardAddon } = require('@xterm/addon-clipboard');
const { WebLinksAddon } = require('@xterm/addon-web-links');
const fs = require('fs');
const path = require('path');
// ── Global error hooks (exceptions go to the console, never swallowed) ──
window.addEventListener('error', e => { console.error('[ZTerm]', e.message, e.filename + ':' + e.lineno); });
window.addEventListener('unhandledrejection', e => { console.error('[ZTerm] unhandled rejection:', e.reason); });

// ── Toast ──
function showToast(msg, isError) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' error' : '');
    el.classList.add('show');
    clearTimeout(el._timeout);
    el._timeout = setTimeout(() => el.classList.remove('show'), 2500);
}

// ── Overlay helpers ──
function closeAllOverlays() {
    // Both shared dialogs own work that must not outlive the overlay. The
    // hostkey dialog owes the backend a decision on EVERY dismissal
    // (check_server_key awaits it; a dialog that just loses .open hangs the
    // connection attempt forever). The confirm dialog settles its onDismiss
    // callback for a visible confirmation dialog (for example upload-overwrite),
    // and clears its pointer so a follow-up prompt queued after dismissal is
    // not blocked by a stale cleanup. Both cleanups are idempotent.
    if (typeof _activeHostkeyCleanup === 'function' && _activeHostkeyCleanup) _activeHostkeyCleanup();
    if (_activeConfirmCleanup) _activeConfirmCleanup();
    document.querySelectorAll('.overlay.open').forEach(o => o.classList.remove('open'));
    // Non-.overlay layers (color picker, tab context menu) belong to the same
    // teardown: a new modal must never open underneath a lingering layer.
    while (popModalLayer()) {}
}

function closeOverlay(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('open');
}

function openOverlay(id) {
    closeAllOverlays();
    // The transfer flyout is not an .overlay (non-modal), so the sweep above
    // never meets it — close it explicitly: opening a real modal dismisses
    // the flyout (prototype showTransfers mutual exclusion, mirrored).
    if (typeof TransferManager !== 'undefined' && TransferManager.closePanel) TransferManager.closePanel();
    // A hover tip survives keyboard-driven overlay opens (no mousemove → no
    // leave event); its z-index sits above overlays, so hide it explicitly.
    if (typeof LinkOpen !== 'undefined' && LinkOpen.hideLinkTip) LinkOpen.hideLinkTip();
    const el = document.getElementById(id);
    if (el) el.classList.add('open');
}

// ── Modal layer stack ──
// Layers that are not .overlay elements (the color picker, the tab context
// menu) register here so the global key handling treats them like overlays:
// Escape peels the topmost layer first (a picker stacked over the highlight
// edit overlay closes without touching the overlay underneath) and global
// shortcuts stay blocked while any layer is open. The opener pushes; every
// close route of the layer (backdrop click, item click, Esc) removes.
const _modalLayers = [];
function pushModalLayer(id, close) {
    removeModalLayer(id);
    _modalLayers.push({ id, close });
}
function removeModalLayer(id) {
    const i = _modalLayers.findIndex(l => l.id === id);
    if (i !== -1) _modalLayers.splice(i, 1);
}
// Closes the topmost registered layer; returns false when none is open so the
// Esc chain falls through to the next owner (.overlay, flyout, maximized pane).
function popModalLayer() {
    const top = _modalLayers[_modalLayers.length - 1];
    if (!top) return false;
    _modalLayers.pop();
    top.close();
    return true;
}
function hasModalLayer() {
    return _modalLayers.length > 0;
}

function formatSize(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    // Clamp the unit index: without it, sizes past the table (>= 1 TB before
    // TB/PB were added) rendered as 'N undefined' (SFTP file sizes are u64).
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatDate(ts) {
    // Accepts both seconds (SFTP mtime) and milliseconds (Date.now())
    const d = new Date(ts > 1e12 ? ts : ts * 1000);
    if (isNaN(d.getTime())) return '';
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    return months[d.getMonth()] + ' ' + d.getDate();
}

// Escape an HTML text node (only & < >; quotes have no special meaning in text nodes)
function escHtml(s) { return (s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

// Escape an HTML attribute value, including newlines as reversible character references.
function escAttr(s) { return escHtml(s).replace(/"/g,'&quot;').replace(/'/g,'&#39;').replace(/\r/g,'&#13;').replace(/\n/g,'&#10;'); }

// Escape a single-quoted JS string (' \ and newlines, for embedded-string contexts like onclick='fn("...")')
// Prevents user-controlled data from closing the quote and injecting arbitrary JS (XSS)
function escJsString(s) { return (s || '').replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/\n/g,'\\n').replace(/\r/g,'\\r'); }

// Cleanup of the currently active confirm dialog. closeAllOverlays runs it
// together with the hostkey cleanup, so Escape settles pending work instead
// of only removing the .open class. Opening a new dialog also runs it, which
// unbinds stale listeners before the shared DOM is reused.
let _activeConfirmCleanup = null;

// Modal keyboard ownership: while the shared confirm dialog is open its
// controls own the keyboard. Focus the SAFE default button on open — a stray
// Enter then lands on the non-destructive action (the hostkey variant reuses
// this dialog and must never auto-accept), and the focused button keeps every
// key away from the terminal behind the backdrop. Shared with ipc.js's hostkey
// dialog (same DOM); guarded so partial harnesses loading only one file work.
function _focusConfirmSafeDefault(cancelBtn) {
    if (cancelBtn && typeof cancelBtn.focus === 'function') cancelBtn.focus();
}

// Dismissal returns the keyboard to the terminal — but only when no other
// overlay stays open beneath (a confirm layered on the SSH manager etc. leaves
// focus where the click put it, exactly as before). The Escape path already
// refocuses through shortcuts.js's closeAllOverlays handler. A throwing focus
// handoff must never abort the caller's remaining overlay cleanup, so the
// exception stops here.
function _restoreFocusAfterModal() {
    if (document.querySelector('.overlay.open')) return;
    try {
        if (typeof _refocusActiveTerminal === 'function') _refocusActiveTerminal();
    } catch (error) {
        console.error('[ZTerm] modal focus restore failed:', error);
    }
}

// `onDismiss` (optional) runs when the dialog closes by any path other than
// OK: cancel button, backdrop, or a superseding dialog/overlay. Callers that
// await a choice use it to settle instead of leaving a forever-pending promise.
function showConfirm(msg, onOk, okText, tone, onDismiss) {
    if (_activeConfirmCleanup) _activeConfirmCleanup();
    // The hostkey dialog shares this DOM but keeps its own cleanup registry;
    // unbind it too or a following OK click would fire its stale callbacks
    // (trusting an unconfirmed host key).
    if (typeof _activeHostkeyCleanup === 'function' && _activeHostkeyCleanup) _activeHostkeyCleanup();
    document.getElementById('confirm-msg').textContent = msg;
    const overlay = document.getElementById('overlay-confirm');
    const cancelBtn = document.getElementById('confirm-cancel');
    const okBtn = document.getElementById('confirm-ok');
    okBtn.textContent = okText || '删除';
    okBtn.className = tone === 'primary' ? 'btn-primary' : 'btn-danger';

    let closed = false;
    let accepted = false;
    const cleanup = () => {
        if (closed) return;
        closed = true;
        _activeConfirmCleanup = null;
        overlay.classList.remove('open');
        cancelBtn.removeEventListener('click', onCancel);
        okBtn.removeEventListener('click', onOkClick);
        overlay.querySelector('.overlay-backdrop').removeEventListener('click', onCancel);
        // Restore the default label and tone so delete flows are unaffected.
        okBtn.textContent = '删除';
        okBtn.className = 'btn-danger';
        // Focus restoration must never prevent onDismiss from settling a
        // pending confirmation or upload promise.
        _restoreFocusAfterModal();
        if (!accepted && typeof onDismiss === 'function') {
            try { onDismiss(); } catch (error) { console.error('[ZTerm] confirm dismiss callback failed:', error); }
        }
    };
    const onCancel = () => cleanup();
    const onOkClick = () => { accepted = true; cleanup(); onOk(); };

    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOkClick);
    overlay.querySelector('.overlay-backdrop').addEventListener('click', onCancel);
    overlay.classList.add('open');
    // The modal owns the keyboard from the moment it opens (T04): focus the
    // safe default so terminal keys (incl. Enter) cannot reach behind it.
    _focusConfirmSafeDefault(cancelBtn);
    _activeConfirmCleanup = cleanup;
    return cleanup;
}

// ── Smart copy helpers ──
function _stripSoftWrap(text, term) {
    // xterm.js soft-wrapped lines end with a space when selected
    // Join lines that were soft-wrapped (no actual newline in the source)
    try {
        const lines = text.split('\n');
        const result = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            // If line ends with space and next line exists, it might be a soft wrap
            if (i < lines.length - 1 && line.endsWith(' ') && lines[i + 1].length > 0) {
                // Check if this is actually a soft wrap by looking at the terminal buffer
                result.push(line.slice(0, -1)); // Remove trailing space
            } else {
                result.push(line);
                if (i < lines.length - 1) result.push('\n');
            }
        }
        return result.join('');
    } catch(e) {
        return text;
    }
}

// ── Build terminal options from settings ──
function _getAccentColor() {
    const rgb = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim();
    return rgb ? 'rgb(' + rgb + ')' : '#61afef';
}

function _getAccentColorAlpha(alpha) {
    const rgb = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim();
    return rgb ? 'rgba(' + rgb + ',' + alpha + ')' : 'rgba(97,175,239,' + alpha + ')';
}

// Terminal link opening: the vendored addon's built-in regex is http(s)-only
// and `requireModifier` is not a real option — the gesture gate lives in the
// unified LinkOpen entry (bare Ctrl+click).
// The vendored default bounds URLs only at ASCII punctuation, so CJK sentence
// punctuation directly after a URL (ideographic comma/period, full-width
// marks, corner/book-title brackets, curly quotes) is swallowed into the link
// text. ZTerm ships its own urlRegex: same shape as the vendor default plus
// explicit CJK/full-width boundary ranges in both the body and the trailing
// class. Everything else non-ASCII stays matchable (CJK ideographs in paths,
// punycode hosts, ports, query strings), and any-case http(s) schemes are
// accepted (the backend validator is case-insensitive). Raw Unicode hostnames
// remain subject to the vendored validator's host-prefix check.
const _CJK_URL_BOUNDARY =
    '\\u2010-\\u2027\\u2030-\\u203e' // dashes, quotes, ellipses and sentence marks
    + '\\u3000-\\u3004'              // ideographic space, comma, period and ditto marks
    + '\\u3008-\\u3011\\u3014-\\u301f' // corner/book-title brackets; keep 々〆〇
    + '\\ufe10-\\ufe1f\\ufe30-\\ufe4f\\ufe50-\\ufe6b' // vertical/small punctuation forms
    + '\\uff01-\\uff0f'              // fullwidth ASCII punctuation !"#$%&'()*+,-./
    + '\\uff1a-\\uff20'              // fullwidth :;<=>?@
    + '\\uff3b-\\uff40'              // fullwidth [\]^_`
    + '\\uff5b-\\uff64';             // fullwidth {|}~; keep halfwidth middle dot ･
const _URL_REGEX = new RegExp(
    '[hH][tT][tT][pP][sS]?:[/]{2}'
    + '[^\\s"\'!*(){}|\\\\^<>`' + _CJK_URL_BOUNDARY + ']*'
    + '[^\\s"\':,.!?{}|\\\\^~\\[\\]`()<>' + _CJK_URL_BOUNDARY + ']'
);
function _createWebLinksAddon(term) {
    return new WebLinksAddon(
        (event, uri) => LinkOpen.handleLinkActivate(event, uri, { term }),
        {
            hover: (event, text) => LinkOpen.showLinkTip(event, text),
            leave: () => LinkOpen.hideLinkTip(),
            urlRegex: _URL_REGEX,
        }
    );
}

// Normalize fontFamily: quote font names (names with spaces must be quoted);
// CSS generic family keywords (monospace/serif/sans-serif etc.) stay unquoted.
// Key: the fallback font (usually a CJK font) must be inserted *before* the
// generic keyword, otherwise monospace wins (on Windows monospace maps to
// SimSun by default) and Chinese would fall back to SimSun instead of the
// user-specified fallback font.
// Startup (_buildTerminalOptions) and settings hot update (saveAppearance) must share this logic
const _GENERIC_FONT_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
    'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji',
    'math', 'fangsong', 'inherit', 'initial', 'revert', 'unset',
]);
function _normalizeFontFamily(fontFamily, fallbackFont) {
    const quote = (name) => {
        const t = (name || '').trim();
        if (!t) return '';
        if (t.startsWith('"') || t.startsWith("'")) return t;
        if (_GENERIC_FONT_FAMILIES.has(t.toLowerCase())) return t; // generic keywords stay unquoted
        return '"' + t + '"';
    };
    let parts = (fontFamily || '').split(',').map(quote).filter(Boolean);
    if (fallbackFont) {
        const fb = quote(fallbackFont);
        // Insert before the first generic keyword so monospace etc. cannot hijack CJK fallback
        const idx = parts.findIndex(p => _GENERIC_FONT_FAMILIES.has(p.toLowerCase()));
        if (idx === -1) parts.push(fb);
        else parts.splice(idx, 0, fb);
    }
    return parts.join(',');
}

// Extract the first font name from a CSS font-family string for display
function _firstFontName(fontFamily) {
    if (!fontFamily) return '';
    const first = fontFamily.split(',')[0].trim();
    if ((first.startsWith('"') && first.endsWith('"')) ||
        (first.startsWith("'") && first.endsWith("'"))) {
        return first.slice(1, -1);
    }
    return first;
}

function _clampFontWeight(v, dflt) {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) return parseInt(dflt, 10);
    return Math.min(1000, Math.max(1, n));
}

// Double-click word separators (the vendored xterm option `wordSeparator`: a
// plain character set matched by membership, no regex syntax). Returns the
// configured string verbatim -- spaces, quotes and backticks are literal
// separators, so the value is never trimmed -- or '' when the config is
// unset/empty/not a string. '' means "follow the vendored default" on both
// consume sides: _buildTerminalOptions omits the option entirely (a future
// vendor default change stays free), and the live reset assigns '' (xterm's
// option sanitizer substitutes its own default for falsy values). Startup
// (_buildTerminalOptions) and the settings hot update (saveTerminal) must
// share this logic.
function _normalizeWordSeparators(value) {
    return typeof value === 'string' && value ? value : '';
}

// Mirror the in-app animations setting onto both .window and document.body so
// body-level sibling overlays outside .window (startup splash, session selector,
// SSH template picker) suppress CSS transitions identically. Startup (main.js)
// and the settings hot update (saveAppearance) must share this logic.
function applyNoAnimationsClass(animationsEnabled, doc = (typeof document !== 'undefined' ? document : null)) {
    if (!doc) return;
    const disabled = animationsEnabled === false;
    const winEl = typeof doc.querySelector === 'function' ? doc.querySelector('.window') : null;
    if (winEl && winEl.classList && typeof winEl.classList.toggle === 'function') {
        winEl.classList.toggle('no-animations', disabled);
    }
    if (doc.body && doc.body.classList && typeof doc.body.classList.toggle === 'function') {
        doc.body.classList.toggle('no-animations', disabled);
    }
}

