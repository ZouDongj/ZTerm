// ZTerm - modal, overlay, and shared confirmation dialog manager (pure browser global script)
//
// Owns the overlay visibility helpers, non-.overlay modal layer stack, modal
// focus handoff, and the shared #overlay-confirm dialog state machine across
// both generic confirmation prompts and SSH host-key mismatch challenges.

const _modalLayers = [];
let _activeDialog = null; // { kind: 'confirm' | 'hostkey', cleanup: Function } | null
let _cancelReentrancyDepth = 0;

function _logError(message, detail) {
    if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
        if (detail !== undefined) console.error(message, detail);
        else console.error(message);
    }
}

function _getDoc() {
    return (typeof document !== 'undefined' && document) ? document : null;
}

function _byId(id) {
    const doc = _getDoc();
    return (doc && typeof doc.getElementById === 'function') ? doc.getElementById(id) : null;
}

function hasActiveDialog() {
    return _activeDialog !== null;
}

function getActiveDialogKind() {
    return _activeDialog ? _activeDialog.kind : null;
}

function _cancelActiveDialog() {
    const isOutermost = _cancelReentrancyDepth === 0;
    try {
        while (_activeDialog && typeof _activeDialog.cleanup === 'function') {
            if (++_cancelReentrancyDepth > 16) {
                if (_cancelReentrancyDepth === 17) {
                    _logError('[ZTerm] active dialog cancel loop exceeded re-entrancy limit');
                }
                return false;
            }
            const current = _activeDialog;
            try {
                current.cleanup();
            } catch (error) {
                _logError('[ZTerm] active dialog cleanup failed:', error);
                if (_activeDialog === current) _activeDialog = null;
            }
        }
        return _activeDialog === null;
    } finally {
        if (isOutermost) {
            _cancelReentrancyDepth = 0;
        }
    }
}

// ── Overlay helpers ──
function closeAllOverlays() {
    // Both shared dialogs own work that must not outlive the overlay. The
    // hostkey dialog owes the backend a decision on EVERY dismissal
    // (check_server_key awaits it; a dialog that just loses .open hangs the
    // connection attempt forever). The confirm dialog settles its onDismiss
    // callback for a visible confirmation dialog (for example upload-overwrite),
    // and clears the active dialog state so a follow-up prompt queued after
    // dismissal is not blocked by stale cleanup. Both cleanups are idempotent.
    const drained = _cancelActiveDialog();
    const doc = _getDoc();
    if (doc && typeof doc.querySelectorAll === 'function') {
        const confirmOverlay = drained ? null : _byId('overlay-confirm');
        doc.querySelectorAll('.overlay.open').forEach(o => {
            // If re-entrancy cap kept an active dialog alive, never strip .open
            // from #overlay-confirm and leave an invisible zombie dialog behind.
            if (!drained && (o === confirmOverlay || o.id === 'overlay-confirm')) return;
            o.classList.remove('open');
        });
    }
    // Non-.overlay layers (color picker, tab context menu) belong to the same
    // teardown: a new modal must never open underneath a lingering layer.
    while (popModalLayer()) {}
}

function closeOverlay(id) {
    if (id === 'overlay-confirm' && !_cancelActiveDialog()) return;
    const el = _byId(id);
    if (el) el.classList.remove('open');
}

function openOverlay(id) {
    closeAllOverlays();
    // The transfer flyout is not an .overlay (non-modal), so the sweep above
    // never meets it — close it explicitly: opening a real modal dismisses
    // the flyout (prototype showTransfers mutual exclusion, mirrored).
    if (typeof TransferManager !== 'undefined' && TransferManager && TransferManager.closePanel) TransferManager.closePanel();
    // A hover tip survives keyboard-driven overlay opens (no mousemove -> no
    // leave event); its z-index sits above overlays, so hide it explicitly.
    if (typeof LinkOpen !== 'undefined' && LinkOpen && LinkOpen.hideLinkTip) LinkOpen.hideLinkTip();
    const el = _byId(id);
    if (el) el.classList.add('open');
}

// ── Modal layer stack ──
// Layers that are not .overlay elements (the color picker, the tab context
// menu) register here so the global key handling treats them like overlays:
// Escape peels the topmost layer first (a picker stacked over the highlight
// edit overlay closes without touching the overlay underneath) and global
// shortcuts stay blocked while any layer is open. The opener pushes; every
// close route of the layer (backdrop click, item click, Esc) removes.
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
    if (typeof top.close === 'function') top.close();
    return true;
}

function hasModalLayer() {
    return _modalLayers.length > 0;
}

// Modal keyboard ownership: while the shared confirm dialog is open its
// controls own the keyboard. Focus the SAFE default button on open — a stray
// Enter then lands on the non-destructive action (the hostkey variant reuses
// this dialog and must never auto-accept), and the focused button keeps every
// key away from the terminal behind the backdrop.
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
    const doc = _getDoc();
    if (doc && typeof doc.querySelector === 'function' && doc.querySelector('.overlay.open')) return;
    try {
        if (typeof _refocusActiveTerminal === 'function') _refocusActiveTerminal();
    } catch (error) {
        _logError('[ZTerm] modal focus restore failed:', error);
    }
}

function _openConfirmDialog(spec) {
    if (!_cancelActiveDialog()) {
        if (typeof spec.onCleanup === 'function') {
            spec.onCleanup({ accepted: false });
        }
        return () => {};
    }

    const overlay = _byId('overlay-confirm');
    const msgEl = _byId('confirm-msg');
    const cancelBtn = _byId('confirm-cancel');
    const okBtn = _byId('confirm-ok');
    if (!overlay || !msgEl || !cancelBtn || !okBtn) {
        _logError('[ZTerm] confirm dialog DOM unavailable; closing dialog fail-closed');
        if (typeof spec.onCleanup === 'function') {
            spec.onCleanup({ accepted: false });
        }
        return () => {};
    }
    const backdrop = typeof overlay.querySelector === 'function' ? overlay.querySelector('.overlay-backdrop') : null;

    msgEl.textContent = spec.message;
    cancelBtn.textContent = spec.cancelText || '取消';
    okBtn.textContent = spec.okText || '删除';
    okBtn.className = spec.okClass || 'btn-danger';

    let closed = false;
    let accepted = false;
    const dialog = {
        kind: spec.kind,
        cleanup: null,
    };

    const cleanup = () => {
        if (closed) return;
        closed = true;
        if (_activeDialog === dialog) _activeDialog = null;
        overlay.classList.remove('open');
        cancelBtn.removeEventListener('click', onCancel);
        okBtn.removeEventListener('click', onOkClick);
        if (backdrop) backdrop.removeEventListener('click', onCancel);
        // Restore the default labels and tone so delete flows are unaffected.
        cancelBtn.textContent = '取消';
        okBtn.textContent = '删除';
        okBtn.className = 'btn-danger';
        if (typeof spec.onCleanup === 'function') {
            spec.onCleanup({ accepted });
        }
    };

    const onCancel = () => cleanup();
    const onOkClick = () => {
        accepted = true;
        if (typeof spec.onOkClick === 'function') {
            spec.onOkClick(cleanup);
        } else {
            cleanup();
        }
    };

    dialog.cleanup = cleanup;
    _activeDialog = dialog;

    cancelBtn.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOkClick);
    if (backdrop) backdrop.addEventListener('click', onCancel);
    overlay.classList.add('open');
    // The modal owns the keyboard from the moment it opens: focus the safe
    // default so terminal keys (incl. Enter) cannot reach behind it.
    _focusConfirmSafeDefault(cancelBtn);
    return cleanup;
}

// `onDismiss` (optional) runs when the dialog closes by any path other than
// OK: cancel button, backdrop, or a superseding dialog/overlay. Callers that
// await a choice use it to settle instead of leaving a forever-pending promise.
function showConfirm(msg, onOk, okText, tone, onDismiss) {
    return _openConfirmDialog({
        kind: 'confirm',
        message: msg,
        cancelText: '取消',
        okText: okText || '删除',
        okClass: tone === 'primary' ? 'btn-primary' : 'btn-danger',
        onOkClick: (cleanup) => {
            cleanup();
            if (typeof onOk === 'function') onOk();
        },
        onCleanup: ({ accepted }) => {
            // Focus restoration must never prevent onDismiss from settling a
            // pending confirmation or upload promise.
            _restoreFocusAfterModal();
            if (!accepted && typeof onDismiss === 'function') {
                try {
                    onDismiss();
                } catch (error) {
                    _logError('[ZTerm] confirm dismiss callback failed:', error);
                }
            }
        },
    });
}

// Host-key mismatch prompt sharing #overlay-confirm: guarantees onDecision(accept, trust)
// fires AT MOST ONCE and defaults to (false, false) on every non-accept dismissal.
function showHostkeyChallenge(message, onDecision) {
    let decided = false;
    const decide = (accept, trust) => {
        if (decided) return;
        decided = true;
        if (typeof onDecision === 'function') {
            try {
                onDecision(accept, trust);
            } catch (error) {
                _logError('[ZTerm] hostkey decision callback failed:', error);
            }
        }
    };
    return _openConfirmDialog({
        kind: 'hostkey',
        message,
        cancelText: '拒绝',
        okText: '信任并连接',
        okClass: 'btn-danger',
        onOkClick: (cleanup) => {
            decide(true, true);
            cleanup();
        },
        onCleanup: () => {
            decide(false, false);
            _restoreFocusAfterModal();
        },
    });
}

var ModalManager = {
    closeAllOverlays,
    closeOverlay,
    openOverlay,
    pushModalLayer,
    removeModalLayer,
    popModalLayer,
    hasModalLayer,
    showConfirm,
    showHostkeyChallenge,
    hasActiveDialog,
    getActiveDialogKind,
};
if (typeof window !== 'undefined') window.ModalManager = ModalManager;
