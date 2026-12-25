// ZTerm - pane → tab session-field adoption (pure logic, no DOM, dual export, node:test-able)
//
// Contract (ADR-0004 §3.2 migration field checklist): when a pane's terminal
// is promoted back onto a tab (split collapse, extract-to-tab, cross-tab move
// leaving one pane), the tab's session-identity fields must be adopted from
// THAT pane's session and never fall back to the old container's values — the
// container may belong to a different session (wrong host on reconnect, wrong
// shell on a later split).
//
// Fields handled here:
//   type                       → pane.type ('local' when unset)
//   host/port/user/sshProfileId → pane._ssh* for SSH; cleared to undefined for local
//   command/args               → '' / [] for SSH; pane._command / pane._args for local
//   _credId                    → pane._sshCredId wins for SSH (tab fallback); cleared for local
//   connected                  → paneConnectedState(pane) — the adopted session's state
//   _sessionFailed             → pane._sessionFailed (known-failed liveness marker)
//   _sshConnecting/_sshErrored → pane flags (busy ring / error dot follow the session)
//
//   _sshRetried/_sshRetryToken - handshake retry budget/token (a pending
//                                 retry must survive the collapse)
//   _sftpLastCwd               - last committed SFTP directory for reconnect
//                                 restoration (SSH only; cleared for local)
//   _termLastCwd               - latest terminal shell cwd reported via OSC 7/1337
//                                 for SSH reconnect startDir (SSH only; cleared for local)
//
// NOT handled here (each caller owns them): term/fitAddon, tabId,
// _ptyRequestId, _smoothCursor, name, _toolName, onData disposal/rebind, DOM
// mounts and resize observers.

// Global monotonic token generator for SSH handshake retry timers. Using a
// single sequence across all tabs and panes guarantees that adopting a pane's
// retry token onto a tab during split collapse can never collide with an older
// tab-level retry token and resurrect a superseded timer.
let _sshRetryTokenSeq = 0;
function nextSshRetryToken() {
    _sshRetryTokenSeq += 1;
    return _sshRetryTokenSeq;
}

// Connection state of a wrapper about to hand its terminal over. An explicit
// connected === false (a dropped session, or an SSH pane that is merely
// connecting) always wins; the `!!tabId` fallback only covers panes that
// never recorded a state (legacy local panes), so a backend id alone never
// reads as online.
function paneConnectedState(pane) {
    if (!pane) return false;
    return pane.connected !== false && (pane.connected || !!pane.tabId);
}

function adoptPaneFieldsIntoTab(tab, pane) {
    if (!tab || !pane) return;
    tab.type = pane.type || 'local';
    if (pane.type === 'ssh') {
        tab.host = pane._sshHost;
        tab.port = pane._sshPort;
        tab.user = pane._sshUser;
        tab.sshProfileId = pane._sshProfileId;
        tab.command = '';
        tab.args = [];
        if (pane._sftpLastCwd) tab._sftpLastCwd = pane._sftpLastCwd;
        else delete tab._sftpLastCwd;
        if (pane._termLastCwd) tab._termLastCwd = pane._termLastCwd;
        else delete tab._termLastCwd;
    } else {
        tab.host = undefined;
        tab.port = undefined;
        tab.user = undefined;
        tab.sshProfileId = undefined;
        tab.command = pane._command || '';
        tab.args = pane._args || [];
        delete tab._sftpLastCwd;
        delete tab._termLastCwd;
    }
    tab._credId = pane.type === 'ssh' ? (pane._sshCredId !== undefined ? pane._sshCredId : tab._credId) : undefined;
    // Status dot and reconnect entry must describe the ADOPTED session, not
    // the container it happened to live in.
    tab.connected = paneConnectedState(pane);
    // The known-failed/disconnected liveness marker (ipc.js sets it on ssh
    // error/drop and local process exit) is session state and migrates with
    // the terminal — a pending paste must stay cancelled after the move.
    tab._sessionFailed = pane._sessionFailed === true;
    // Visual connection state (busy ring / error dot) follows the adopted
    // session too, so a collapse does not leave the tab strip stale.
    tab._sshConnecting = pane._sshConnecting === true;
    tab._sshErrored = pane._sshErrored === true;
    // A handshake retry budget already spent on this session stays spent, and
    // a timer scheduled under its token must stay valid: adopting the pane
    // without these fields would restart the 3-attempt budget (or orphan the
    // pending timer) at the exact moment the session moved onto the tab.
    tab._sshRetried = pane._sshRetried || 0;
    tab._sshRetryToken = pane._sshRetryToken || 0;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { adoptPaneFieldsIntoTab, paneConnectedState, nextSshRetryToken };
}
