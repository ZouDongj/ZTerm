// ZTerm - terminal search bar controller and addon ownership

// ── Terminal search ──
// Search capability is keyed by the terminal instance rather than the wrapper
// it was wired for: split/extract/drag migrations move terminals between the
// tab and pane wrapper slots, and a wrapper-slot lookup would miss the addon
// after the move — or keep serving another session's addon from a stale slot.
// The addon itself is loaded ON the terminal; this map is only the ownership
// handle that survives every migration.
const _searchAddonByTerm = new WeakMap();
// The terminal whose addon currently owns the global search bar (its query,
// counter and match decorations). Every result event is gated on it: the
// addon also refreshes results from background writes/resizes, and an
// unguarded handler would let a background terminal overwrite the active
// one's counter or repopulate a closed search bar.
let _searchOwnerTerm = null;
// The query that produced the current selection. The addon anchors a find
// call on the terminal's existing selection; when the QUERY changes that
// selection belongs to the old query and would start the new search
// mid-buffer, so doSearch drops it and every edited query restarts from the
// top. Navigation (Enter/Shift+Enter) keeps the selection to advance.
let _searchLastQuery = '';
function _getActiveSearchTerm() {
    const tab = TabManager.getActive();
    if (!tab || tab.type === 'settings') return null;
    return tab.splitRoot
        ? (getAllPanes(tab).find(p => p.focused)?.term ?? null)
        : (tab.term ?? null);
}
function _getActiveSearchTarget() {
    const term = _getActiveSearchTerm();
    if (!term) return null;
    const addon = _searchAddonByTerm.get(term) || null;
    return addon ? { term, addon } : null;
}
// Shared registration for both wiring paths (tab + pane): the WeakMap
// ownership handle plus the owner-gated counter update.
function _wireSearchAddon(term, searchAddon) {
    if (!term || !searchAddon) return;
    _searchAddonByTerm.set(term, searchAddon);
    // Open the placing window around every addon find, not just the explicit
    // doSearch/_navigateSearch calls: the addon also re-runs finds on its own
    // (onWriteParsed/onResize schedule a delayed refresh whose findPrevious
    // re-selects a match, possibly at coordinates that moved since the last
    // find — resize reflow, scrollback trim). select() fires onSelectionChange
    // BEFORE the addon's results event refreshes the snapshot, so the snapshot
    // alone cannot recognize those re-selections and auto-copy would clobber
    // the clipboard with the match text. The flag makes every addon-placed
    // selection search-owned; a later manual selection still copies normally.
    for (const name of ['findNext', 'findPrevious']) {
        const orig = searchAddon[name];
        if (typeof orig !== 'function') continue;
        searchAddon[name] = function (...args) {
            const prev = _searchPlacingSelection;
            _searchPlacingSelection = true;
            try { return orig.apply(this, args); }
            finally { _searchPlacingSelection = prev; }
        };
    }
    searchAddon.onDidChangeResults(r => {
        if (_searchOwnerTerm !== term) return;
        document.getElementById('search-count').textContent = _formatSearchCount(r);
        // Keep the search-owned-selection snapshot current: the event fires
        // after every find (including the addon's own background refresh,
        // which re-selects a match and moves the selection).
        _captureSearchSelection(term);
    });
}
// The selection the last find left on the owner terminal, in buffer
// coordinates. The addon clears and sets the terminal selection itself while
// SEARCHING; the cleanup paths (close/reopen/empty query/owner switch) may
// only drop a selection that is still exactly the one the search placed —
// the user may have made a manual selection afterwards, and erasing that on
// close would destroy their selection.
let _searchSelection = null; // { term, start: {x,y}, end: {x,y} } | null
// Set for exactly the synchronous window in which a find call places its
// match selection: the vendored addon's findNext/findPrevious call
// terminal.select(), which fires onSelectionChange BEFORE the addon's own
// onDidChangeResults (where the snapshot below is refreshed) — at event time
// the snapshot still describes the PREVIOUS match, so the snapshot alone
// cannot recognize the selection being placed right now.
let _searchPlacingSelection = false;
function _captureSearchSelection(term) {
    let pos = null;
    try { pos = term.getSelectionPosition(); } catch(e) { pos = null; }
    _searchSelection = pos ? { term, start: pos.start, end: pos.end } : null;
}
// Clears the terminal's selection ONLY while it is still bit-for-bit the
// selection the search placed (same start/end). Anything else — a later
// manual selection, or no selection — is left untouched.
function _clearSearchOwnedSelection(term) {
    const snapshot = _searchSelection && _searchSelection.term === term ? _searchSelection : null;
    _searchSelection = null;
    if (!snapshot) return;
    let pos = null;
    try { pos = term.getSelectionPosition(); } catch(e) { pos = null; }
    if (!pos) return;
    if (pos.start.x === snapshot.start.x && pos.start.y === snapshot.start.y
        && pos.end.x === snapshot.end.x && pos.end.y === snapshot.end.y) {
        try { term.clearSelection(); } catch(e) {}
    }
}
// True while the terminal's current selection belongs to the search rather
// than the user: either it is being placed synchronously inside a find call
// (flag above), or it is still bit-for-bit the selection the last find left
// behind (same start/end as the snapshot — a later manual selection at a
// different range is the user's and must copy normally). Auto-copy skips
// both: a search match must never overwrite the system clipboard.
function _isSearchOwnedSelection(term) {
    if (_searchPlacingSelection) return true;
    const snapshot = _searchSelection && _searchSelection.term === term ? _searchSelection : null;
    if (!snapshot) return false;
    let pos = null;
    try { pos = term.getSelectionPosition(); } catch(e) { return false; }
    return !!pos && pos.start.x === snapshot.start.x && pos.start.y === snapshot.start.y
        && pos.end.x === snapshot.end.x && pos.end.y === snapshot.end.y;
}
// The vendored addon only fires onDidChangeResults when the find options
// carry a `decorations` object (its internal gate is
// fireResultsChanged(!!options?.decorations)), and the same options drive the
// match highlights and overview-ruler marks. One stable option set for every
// find call also keeps the addon's own didOptionsChange check from
// re-highlighting on each navigation step.
function _searchOptions() {
    return {
        caseSensitive: false,
        regex: false,
        wholeWord: false,
        decorations: {
            matchBackground: _getAccentColorAlpha(0.25),
            activeMatchBackground: _getAccentColorAlpha(0.55),
            matchOverviewRuler: _getAccentColorAlpha(0.45),
            activeMatchColorOverviewRuler: _getAccentColorAlpha(0.8),
        },
    };
}
// resultIndex is -1 when the current selection is not among the tracked
// results (e.g. a refresh race inside the addon) — show nothing rather than
// a bogus "0/N".
function _formatSearchCount(r) {
    return (r && r.resultCount > 0 && r.resultIndex >= 0) ? `${r.resultIndex + 1}/${r.resultCount}` : '';
}
// Releases global search strong references when `term` is being disposed so a
// closed or reconnected Terminal (scrollback, addons, detached DOM) is not
// retained until a later search runs.
function _releaseSearchOwner(term) {
    if (!term) return;
    if (_searchSelection && _searchSelection.term === term) {
        _searchSelection = null;
    }
    if (_searchOwnerTerm === term) {
        _searchOwnerTerm = null;
        _searchLastQuery = '';
        const countEl = typeof document !== 'undefined' ? document.getElementById('search-count') : null;
        if (countEl) countEl.textContent = '';
    }
}
// Clears every trace of the current query: the counter, the decorations and
// the SEARCH-OWNED selection on the OWNING terminal (which may no longer be
// the active one — switching tabs mid-search leaves the old owner
// highlighted), and the owner handle itself. A selection the user made after
// the last match is not search-owned and survives. With the owner cleared,
// the per-terminal result handlers write nothing and the addon's background
// refresh goes inert (no cached search term left on the old owner).
function _resetActiveSearch() {
    document.getElementById('search-count').textContent = '';
    _searchLastQuery = '';
    const owner = _searchOwnerTerm;
    _searchOwnerTerm = null;
    if (!owner) { _searchSelection = null; return; }
    try { _searchAddonByTerm.get(owner)?.clearDecorations(); } catch(e) {}
    _clearSearchOwnedSelection(owner);
}
// Makes `term` the search owner, dropping the previous owner's decorations
// and SEARCH-OWNED selection when the owner actually changes (a tab/pane
// switch moved the search to another terminal; the old owner's highlights
// must not linger on a background surface, and a retained search selection
// would make returning continue from a stale match instead of restarting
// from the top — a manual selection there is not ours to erase). Returns
// true when the owner changed.
function _adoptSearchOwner(term) {
    if (_searchOwnerTerm === term) return false;
    const prev = _searchOwnerTerm;
    _searchOwnerTerm = term;
    if (prev && prev !== term) {
        try { _searchAddonByTerm.get(prev)?.clearDecorations(); } catch(e) {}
        _clearSearchOwnedSelection(prev);
    }
    return true;
}
// TabManager notifies this whenever the ACTIVE TERMINAL may have changed
// (tab switch, pane focus move, split promotion, pane-close fallback). The
// search bar is global: with a query typed, its counter and highlights must
// follow the newly active terminal instead of showing the previous one's
// results. Idempotent by design — a notification that did not move the
// active terminal does nothing, so a repeated notification can never
// double-advance the navigation position.
function _refreshSearchAfterActiveChange() {
    const bar = document.getElementById('search-bar');
    if (!bar || !bar.classList.contains('open')) return;
    if (!document.getElementById('search-input').value) return;
    if (_getActiveSearchTerm() === _searchOwnerTerm) return;
    doSearch();
}
function openSearch() {
    const bar = document.getElementById('search-bar');
    bar.classList.add('open');
    document.getElementById('search-input').value = '';
    // A fresh open drops the previous query's owner state entirely: input and
    // counter start blank, the old owner keeps no decorations, and no
    // background addon refresh can repopulate the counter for the dead query.
    _cancelSearchInputDebounce();
    _resetActiveSearch();
    setTimeout(() => {
        if (bar.classList.contains('open')) document.getElementById('search-input').focus();
    }, 50);
}
function closeSearch() {
    document.getElementById('search-bar').classList.remove('open');
    _cancelSearchInputDebounce();
    _resetActiveSearch();
    // Focus is re-resolved AT FIRE time: the terminal captured at close can
    // be gone within the 50ms window (tab close disposes it, a switch moved
    // the active slot), and focusing a disposed terminal throws.
    setTimeout(() => {
        const bar = document.getElementById('search-bar');
        if (bar.classList.contains('open')) return;
        const term = _getActiveSearchTerm();
        if (term) { try { term.focus(); } catch(e) {} }
    }, 50);
}
function doSearch() {
    const query = document.getElementById('search-input').value;
    const target = _getActiveSearchTarget();
    if (!target || !query) { _resetActiveSearch(); return; }
    const queryChanged = _searchLastQuery !== query;
    _adoptSearchOwner(target.term);
    // An edited query restarts from the top: the previous query's selection
    // would anchor the new search mid-buffer (addon semantics). Only the
    // search's OWN selection is dropped — a manual selection is not ours.
    if (queryChanged) _clearSearchOwnedSelection(target.term);
    _searchLastQuery = query;
    // The find places its match selection synchronously; flag the window so
    // the auto-copy handler recognizes it as search-owned (see
    // _isSearchOwnedSelection). finally: a throwing addon must not leave the
    // flag set and suppress user copies forever.
    _searchPlacingSelection = true;
    try {
        target.addon.findNext(query, _searchOptions());
    } finally {
        _searchPlacingSelection = false;
    }
    // The event handler captured the fresh selection; capture here too so the
    // snapshot exists even on the no-event paths (e.g. a fresh owner with no
    // decorations wiring ever firing).
    _captureSearchSelection(target.term);
}
// Debounced wrapper for the TYPED search path (the input event). One scan is
// a synchronous walk of the whole scrollback plus a rebuild of up to 1000
// match decorations; typing a query letter by letter must not run that on
// every keystroke — one scan after the typing pause is what the user sees.
// doSearch itself stays synchronous for its programmatic callers (Enter
// navigation, the active-terminal refresh, the e2e contract); the takeover
// below rebinds only the DOM input path.
let _searchInputDebounce = null;
function _cancelSearchInputDebounce() {
    if (_searchInputDebounce) { clearTimeout(_searchInputDebounce); _searchInputDebounce = null; }
}
function scheduleSearchInput() {
    _cancelSearchInputDebounce();
    _searchInputDebounce = setTimeout(() => {
        _searchInputDebounce = null;
        doSearch();
    }, 200);
}
(() => {
    // Take over the inline oninput wiring (renderer.html): the inline handler
    // would keep calling doSearch per keystroke. The page always has the
    // element; minimal load-time contexts (tests) run function declarations
    // only and skip this.
    if (typeof document === 'undefined') return;
    const input = document.getElementById('search-input');
    if (!input) return;
    input.oninput = null;
    input.addEventListener('input', scheduleSearchInput);
})();
function searchNext() { _navigateSearch(1); }
function searchPrev() { _navigateSearch(-1); }
function _navigateSearch(direction) {
    // The navigation just ran the find with the fresh input value; a pending
    // typed scan would only repeat it and bump the selection a second time.
    _cancelSearchInputDebounce();
    const query = document.getElementById('search-input').value;
    const target = _getActiveSearchTarget();
    if (!target || !query) { _resetActiveSearch(); return; }
    const ownerChanged = _adoptSearchOwner(target.term);
    // Enter can beat the 200ms typing debounce, so compare the last EXECUTED
    // query here rather than trusting the debounce to have run: an edited
    // query restarts from the top like doSearch — anchoring the new term on
    // the previous query's selection would skip every match above it.
    const queryChanged = _searchLastQuery !== query;
    if (queryChanged) _clearSearchOwnedSelection(target.term);
    _searchLastQuery = query;
    // A fresh owner always STARTS a search rather than navigating: its addon
    // has no cached term, and findPrevious from the viewport bottom would
    // land on the LAST match — findNext from the top matches every other
    // fresh start (openSearch → type → Enter). An edited query restarts the
    // same way, including from Shift+Enter.
    // Same synchronous find window as doSearch: the placed match selection is
    // search-owned and must not reach the clipboard.
    _searchPlacingSelection = true;
    try {
        if (ownerChanged || queryChanged || direction > 0) target.addon.findNext(query, _searchOptions());
        else target.addon.findPrevious(query, _searchOptions());
    } finally {
        _searchPlacingSelection = false;
    }
    // Keep the search-owned-selection snapshot fresh on this path too (the
    // event handler already captures, this covers any no-event edge).
    _captureSearchSelection(target.term);
}
function onSearchKey(e) {
    // IME composition: Enter confirms a candidate, not "jump to the next
    // match"; Escape belongs to the IME window as well. Same guard as the
    // session selector (session-selector.js).
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); e.shiftKey ? searchPrev() : searchNext(); }
    if (e.key === 'Escape') { closeSearch(); }
}
