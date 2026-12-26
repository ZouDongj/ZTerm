// ZTerm PoC 7a: local terminal + SSH connections + window control + config IO + login scripts
// SessionMap manages both local PTY and SSH sessions uniformly

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use parking_lot::Mutex;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, oneshot};

#[cfg(test)]
use crate::precise_timer::duration_to_relative_due_time_100ns;
use crate::precise_timer::PreciseSleep;
#[cfg(windows)]
use crate::precise_timer::{WaitOutcome, WinCoalesceWaiter};
use crate::update_release::{
    is_stable_tag, is_valid_tag, rate_limit_error, resolve_latest_update_for_channel,
    resolve_release_asset_for_channel, version_newer_checked, ReleaseHttp, SetupAsset,
    UpdateChannel, WinHttpRelease,
};
#[cfg(test)]
use crate::update_release::{
    resolve_latest_tag, resolve_release_asset, select_setup_asset, version_newer,
};

#[path = "native_trace.rs"]
mod native_trace;

// Registered once at setup; used to emit events that need an AppHandle (e.g. config-corrupted)
static APP_HANDLE: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
// A corrupt config is backed up / reported only once, not re-handled on every load_config
static CONFIG_CORRUPT_HANDLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
// Set while load_config_from returned defaults because an existing config file
// could not be READ (IO failure): save_config refuses to write so factory
// defaults never overwrite the unreadable file. Any later successful read
// clears it, so saving resumes as soon as the real config is readable again.
static CONFIG_PERSIST_SUPPRESSED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
// Set for the whole process when the one-time account seed could not publish
// its config (unwritable target dir): a save would plant a derived/default
// config over the seed source's data, so save_config refuses everything
// until the next launch retries the seed (see seed_account_config).
static CONFIG_SEED_PENDING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
// Serial write lock for config/known_hosts: the load-modify-save cycle of the
// save_* commands must be atomic, or concurrent saves overwrite each other with stale snapshots
static CONFIG_WRITE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
static KNOWN_HOSTS_WRITE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Dedicated single-thread FIFO queue for off-UI-thread config reads and
/// writes. Fire-and-forget `ipcRenderer.send` saves (`save_highlight_rules`,
/// `save_quick_commands`, `save_shortcuts`, `save_window_state`) enqueue
/// synchronously in IPC arrival order with zero UI-thread disk I/O, and all
/// config reads serialize through the same queue under `CONFIG_WRITE_LOCK` so
/// Windows `read_to_string` / `rename` calls never collide and reads after
/// writes observe committed state. Process exit paths (`quit_ready`,
/// `apply_update`) drain with a bounded timeout before exiting.
const CONFIG_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

struct ConfigWriteQueue {
    tx: Option<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>>,
}

impl ConfigWriteQueue {
    fn spawn(name: &str) -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
        match std::thread::Builder::new()
            .name(name.to_string())
            .spawn(move || {
                while let Ok(task) = rx.recv() {
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(task)).is_err() {
                        eprintln!("[config-write] worker task panicked; keeping writer alive");
                    }
                }
            }) {
            Ok(_) => Self { tx: Some(tx) },
            Err(e) => {
                eprintln!("[config-write] failed to spawn worker thread ({name}): {e}; falling back to inline writes");
                Self { tx: None }
            }
        }
    }

    fn enqueue<T, F>(&self, job: F) -> impl std::future::Future<Output = Result<T, String>>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        let (reply_tx, reply_rx) = oneshot::channel();
        let send_err = match &self.tx {
            Some(tx) => tx
                .send(Box::new(move || {
                    let _ = reply_tx.send(job());
                }))
                .is_err(),
            None => {
                let _ = reply_tx.send(job());
                false
            }
        };
        async move {
            if send_err {
                return Err("config writer unavailable".to_string());
            }
            reply_rx
                .await
                .map_err(|_| "config writer task dropped".to_string())?
        }
    }

    fn run_sync<T, F>(&self, job: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        let Some(tx) = &self.tx else {
            return job();
        };
        let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel::<Result<T, String>>(1);
        tx.send(Box::new(move || {
            let _ = reply_tx.send(job());
        }))
        .map_err(|_| "config writer unavailable".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "config writer task dropped".to_string())?
    }

    fn enqueue_detached<F>(&self, label: &'static str, job: F) -> Result<(), String>
    where
        F: FnOnce() -> Result<(), String> + Send + 'static,
    {
        match &self.tx {
            Some(tx) => tx
                .send(Box::new(move || {
                    if let Err(e) = job() {
                        eprintln!("[config-write] {label} failed: {e}");
                    }
                }))
                .map_err(|_| "config writer unavailable".to_string()),
            None => job(),
        }
    }

    /// Block until every task enqueued before this call has finished running,
    /// bounded by `timeout`. Returns `true` when drained and `false` on timeout.
    fn drain_timeout(&self, timeout: std::time::Duration) -> bool {
        let Some(tx) = &self.tx else { return true };
        let (done_tx, done_rx) = std::sync::mpsc::sync_channel::<()>(1);
        if tx
            .send(Box::new(move || {
                let _ = done_tx.send(());
            }))
            .is_err()
        {
            return true;
        }
        match done_rx.recv_timeout(timeout) {
            Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => true,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                eprintln!("[config-write] drain timed out after {timeout:?}");
                false
            }
        }
    }

    /// Block until every prior task finishes or the default drain cap elapses.
    fn drain(&self) -> bool {
        self.drain_timeout(CONFIG_DRAIN_TIMEOUT)
    }
}

static CONFIG_WRITE_QUEUE: std::sync::OnceLock<ConfigWriteQueue> = std::sync::OnceLock::new();

fn config_write_queue() -> &'static ConfigWriteQueue {
    CONFIG_WRITE_QUEUE.get_or_init(|| ConfigWriteQueue::spawn("zterm-config-writer"))
}

fn emit_config_write_error(operation: &'static str, error: &str) {
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit(
            "config-write-error",
            json!({ "operation": operation, "error": error }),
        );
    }
}

fn enqueue_config_write<T, F>(job: F) -> impl std::future::Future<Output = Result<T, String>>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    config_write_queue().enqueue(move || {
        let _config_guard = CONFIG_WRITE_LOCK.lock();
        job()
    })
}

fn enqueue_config_write_detached<F>(
    label: &'static str,
    notify_renderer: bool,
    job: F,
) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String> + Send + 'static,
{
    config_write_queue().enqueue_detached(label, move || {
        let res = {
            let _config_guard = CONFIG_WRITE_LOCK.lock();
            job()
        };
        if let Err(ref e) = res {
            if notify_renderer {
                emit_config_write_error(label, e);
            }
        }
        res
    })
}

/// Read config through the FIFO writer queue and `CONFIG_WRITE_LOCK` so
/// concurrent Windows `read_to_string` / `rename` calls cannot race or trigger
/// false `CONFIG_PERSIST_SUPPRESSED`, and reads after writes observe committed state.
async fn load_config_async() -> Value {
    enqueue_config_write(|| Ok(load_config()))
        .await
        .unwrap_or_else(|_| {
            let _config_guard = CONFIG_WRITE_LOCK.lock();
            load_config()
        })
}

fn load_config_blocking() -> Value {
    config_write_queue()
        .run_sync(|| {
            let _config_guard = CONFIG_WRITE_LOCK.lock();
            Ok(load_config())
        })
        .unwrap_or_else(|_| {
            let _config_guard = CONFIG_WRITE_LOCK.lock();
            load_config()
        })
}

fn drain_config_writes() {
    if let Some(queue) = CONFIG_WRITE_QUEUE.get() {
        let _ = queue.drain();
    }
}

pub fn init_app_handle(app: &AppHandle) {
    let _ = APP_HANDLE.set(app.clone());
}

// ── Login script types ──

#[derive(Debug, Clone)]
pub struct LoginScript {
    pub expect: String,
    pub send: String,
    pub is_regex: bool,
    pub optional: bool,
    compiled_regex: Option<regex::Regex>,
}

impl LoginScript {
    pub fn new(expect: String, send: String, is_regex: bool, optional: bool) -> Self {
        let compiled_regex = if is_regex && !expect.is_empty() {
            regex::Regex::new(&expect).ok()
        } else {
            None
        };
        Self {
            expect,
            send,
            is_regex,
            optional,
            compiled_regex,
        }
    }

    fn matches(&self, data: &str) -> bool {
        if self.is_regex {
            self.compiled_regex
                .as_ref()
                .is_some_and(|re| re.is_match(data))
        } else {
            data.contains(&self.expect)
        }
    }
}

fn parse_login_scripts(scripts_val: &Value) -> Vec<LoginScript> {
    let arr = match scripts_val.as_array() {
        Some(a) => a,
        None => return vec![],
    };
    arr.iter()
        .filter_map(|s| {
            let expect = s
                .get("expect")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let send = s
                .get("send")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if expect.is_empty() && send.is_empty() {
                return None;
            }
            Some(LoginScript::new(
                unescape(&expect),
                unescape(&send),
                s.get("isRegex").and_then(|v| v.as_bool()).unwrap_or(false),
                s.get("optional").and_then(|v| v.as_bool()).unwrap_or(false),
            ))
        })
        .collect()
}

fn ensure_newline(s: &str) -> String {
    if s.ends_with('\n') || s.ends_with('\r') {
        s.to_string()
    } else {
        format!("{}\n", s)
    }
}

fn unescape(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => result.push('\n'),
                Some('r') => result.push('\r'),
                Some('t') => result.push('\t'),
                Some('\\') => result.push('\\'),
                Some(other) => {
                    result.push('\\');
                    result.push(other);
                }
                None => result.push('\\'),
            }
        } else {
            result.push(c);
        }
    }
    result
}

/// Process terminal output against login scripts. Returns the texts to send
/// (possibly several: a matched step may be followed by due unconditional steps).
///
/// Queue semantics:
/// - A leading unconditional step (empty expect) fires immediately and is
///   removed: every conditional step before it has already matched, so it is
///   due regardless of the current output. (Previously these were skipped here
///   and, unless leading at connect time, never sent at all.)
/// - The first matching conditional step fires and is removed; any optional
///   steps skipped before it are dropped with it — their prompt can no longer
///   appear once a later prompt was answered.
/// - An optional step that does not match STAYS queued: its prompt may still
///   appear in a later chunk. (Previously a single miss discarded it, so
///   banner/MOTD chunking decided whether an optional step ever answered.)
/// - A required (non-optional) miss stops the scan: later steps wait for it.
fn feed_login_scripts(data: &str, scripts: &mut Vec<LoginScript>) -> Vec<String> {
    let mut sends = Vec::new();
    loop {
        if scripts.is_empty() {
            break;
        }
        if scripts[0].expect.is_empty() {
            sends.push(ensure_newline(&scripts[0].send));
            scripts.remove(0);
            continue;
        }
        // First matching conditional step: scan past optional misses, stop at
        // a required miss or an unconditional step (that one only fires at the head).
        let mut matched = None;
        for (i, s) in scripts.iter().enumerate() {
            if s.expect.is_empty() {
                break;
            }
            let is_match = s.matches(data);
            if is_match {
                matched = Some(i);
                break;
            }
            if !s.optional {
                break;
            }
        }
        match matched {
            Some(i) => {
                sends.push(ensure_newline(&scripts[i].send));
                // Drop the matched step and the optionals skipped before it.
                scripts.drain(0..=i);
            }
            None => break,
        }
    }
    sends
}

/// Execute all unconditional scripts (empty expect field) and return their send texts.
fn execute_unconditional(scripts: &mut Vec<LoginScript>) -> Vec<String> {
    let mut result = Vec::new();
    while !scripts.is_empty() {
        if scripts[0].expect.is_empty() {
            result.push(ensure_newline(&scripts[0].send));
            scripts.remove(0);
        } else {
            break;
        }
    }
    result
}

/// Quiet deadline for login-script retirement: once this much time passes
/// without a consumed step, whatever is still queued never matched its prompt
/// and stops auto-answering. Generous enough for slow banners/PAM between
/// prompts of a live login; every consumed step re-arms it.
const LOGIN_SCRIPT_RETIRE_TIMEOUT_MS: u64 = 30_000;

/// Feed one output chunk to the login-script queue through a cross-chunk tail
/// window. A prompt split across two SSH Data blocks is invisible to a
/// per-chunk match — neither chunk contains the whole expect string — so the
/// window joins the trailing bytes of previous chunks with the new text and
/// refeeds the joined tail to whatever is still queued. The chunk alone is fed
/// first (unchanged single-chunk semantics, ^-anchored regexes included);
/// only unmatched steps see the joined window. Afterwards the window shrinks
/// to one byte less than the longest still-queued expect: no queued step can
/// need more tail, and matched text cannot linger to re-trigger later steps.
fn feed_login_scripts_windowed(
    window: &mut String,
    text: &str,
    scripts: &mut Vec<LoginScript>,
) -> Vec<String> {
    let mut sends = feed_login_scripts(text, scripts);
    window.push_str(text);
    if !scripts.is_empty() {
        sends.extend(feed_login_scripts(window, scripts));
    }
    let keep = scripts
        .iter()
        .map(|s| s.expect.len())
        .max()
        .unwrap_or(0)
        .saturating_sub(1);
    if window.len() > keep {
        let mut cut = window.len() - keep;
        while !window.is_char_boundary(cut) {
            cut += 1;
        }
        window.drain(..cut);
    }
    sends
}

/// Retire the login-script queue (login complete, unmatched steps stop
/// auto-answering). Returns the expect strings of the still-required steps
/// for the visible notice — empty when only optional steps were left (their
/// miss is expected, nothing to report) — or None when nothing was queued.
fn retire_login_scripts(scripts: &mut Vec<LoginScript>) -> Option<Vec<String>> {
    if scripts.is_empty() {
        return None;
    }
    let missed_required: Vec<String> = scripts
        .iter()
        .filter(|s| !s.optional)
        .map(|s| s.expect.clone())
        .collect();
    scripts.clear();
    Some(missed_required)
}

// ── Session types ──

pub struct PtySession {
    pub writer_tx: mpsc::Sender<LocalInput>,
    pub flush_ms: u64,
    /// Master half behind its own cloneable handle: pty_resize copies the Arc
    /// under a short session-map lock and runs the resize (a synchronous
    /// ConPTY syscall) off both the map lock and the window's UI thread.
    pub master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>,
    pub child: Box<dyn portable_pty::Child + Send + Sync>,
    /// Shared output queue: finished explicitly on session teardown so a
    /// flooding shell cannot keep the reader parked at high-water while
    /// ClosePseudoConsole drains the ConPTY pipe.
    outbox: Arc<LocalPtyOutbox>,
}

impl Drop for PtySession {
    fn drop(&mut self) {
        // Runs before struct fields drop so any high-water-parked reader thread
        // unblocks before `master` invokes ClosePseudoConsole on every teardown
        // path, not only `close_plan_for_session`.
        self.outbox.finish();
    }
}

pub struct LocalInput {
    data: Vec<u8>,
    trace: Option<native_trace::Ticket>,
}

pub struct SshSession {
    pub writer_tx: mpsc::Sender<Vec<u8>>,
    pub resize_tx: mpsc::Sender<(u16, u16)>,
    pub handle: Arc<russh::client::Handle<SshHandler>>,
    pub sftp: Option<Arc<russh_sftp::client::SftpSession>>,
    pub sftp_transfer: Option<Arc<russh_sftp::client::SftpSession>>,
    pub transfer_cancels: TransferCancels,
    pub cwd: Arc<Mutex<Option<String>>>,
    /// Shared with the SshHandler and the reader task: user-initiated closes
    /// (ssh_disconnect / tab close) pre-fill it, and the handler's
    /// disconnected() keeps an existing label; otherwise the handler fills in
    /// the label russh reports.
    pub disconnect_reason: Arc<Mutex<Option<String>>>,
    /// One ssh-disconnected per session lifetime: the reader task and the
    /// command paths race, and losing the race must not print a second
    /// "[SSH Disconnected]" line or a second reason.
    pub disconnected_announced: Arc<AtomicBool>,
    /// Post-start followCwd wrapper verifier: probes whether the remote shell
    /// consumed its uploaded wrapper and cleans up any unconsumed residue
    /// before the SSH transport disconnects on early session teardown.
    wrapper_verifier: Option<CwdWrapperVerifier>,
}

pub enum SessionType {
    Local(PtySession),
    Ssh(SshSession),
}

pub type SessionMap = Arc<Mutex<HashMap<String, SessionType>>>;

// ── SSH Handler ──

/// The user's decision on a host key change (parity with the Electron version's pendingHostKeyDecisions)
pub struct HostKeyDecision {
    pub accept: bool,
    pub trust: bool,
}

/// tabId -> channel awaiting the user's decision (registered while check_server_key is suspended)
pub type KeyDecisionMap = Arc<Mutex<HashMap<String, oneshot::Sender<HostKeyDecision>>>>;

/// Registry of in-flight SSH connection ATTEMPTS, keyed by the renderer's
/// immutable per-attempt token (attemptId) — never by a display address.
/// Before a connection is registered in SessionMap, tab close / reconnect
/// cancel the task through it, preventing orphan sessions and duplicate
/// connections. Each entry also records the backend id this attempt will
/// register under, so a cancellation naming a backend id locates exactly
/// that pending generation wherever it lives (identity-changing migrations
/// move the display address, never the attempt).
pub struct PendingConnection {
    pub cancel: Arc<std::sync::atomic::AtomicBool>,
    pub backend: String,
    /// Latest terminal size the renderer reported for this attempt's backend id
    /// while the handshake was still in flight (the session is registered only
    /// after the handshake, so a pty_resize before that has nowhere to go).
    /// ssh_connect uses it for request_pty instead of the 80x24 default.
    pub size: Option<(u16, u16)>,
}
pub type PendingMap = Arc<Mutex<HashMap<String, PendingConnection>>>;

/// How a cancellation names the attempt it targets.
pub enum PendingSelector<'a> {
    /// Backend identity (authoritative once assigned): locates the pending
    /// generation with this backend id ANYWHERE in the registry. An unknown
    /// backend cancels nothing — it never falls through to another attempt.
    Backend(&'a str),
    /// The attempt's own token (close before the backend id is known to the
    /// renderer): selects exactly that one attempt.
    Attempt(&'a str),
}

/// Cancel the attempt named by the selector. Returns the cancelled attempt's
/// backend id so the caller can also reject a hostkey decision suspended for
/// exactly that attempt. Idempotent; unknown selectors are a no-op.
pub fn cancel_pending(
    pm: &mut HashMap<String, PendingConnection>,
    selector: PendingSelector,
) -> Option<String> {
    let key = match selector {
        PendingSelector::Backend(backend) => pm
            .iter()
            .find(|(_, entry)| entry.backend == backend)
            .map(|(k, _)| k.clone())?,
        PendingSelector::Attempt(attempt) => attempt.to_string(),
    };
    let entry = pm.remove(&key)?;
    entry
        .cancel
        .store(true, std::sync::atomic::Ordering::Relaxed);
    Some(entry.backend)
}

/// Registration + unconditional own-attempt cleanup as one cohesive unit.
/// `new` inserts the pending entry (register-BEFORE-emit: create the guard,
/// then emit the connecting event); `Drop` removes exactly this attempt's
/// entry on EVERY terminal return — success tail, any post-registration
/// error return (`?` on handshake/auth/key/PTY/shell), the silent cancelled
/// exits, and task drop. An explicit `complete_pending`/`cancel_pending`
/// that already removed the entry makes the drop a no-op; a successor
/// attempt lives under its own key and is never touched.
pub struct PendingGuard {
    pm: PendingMap,
    attempt: String,
    backend: String,
    cancel: Arc<std::sync::atomic::AtomicBool>,
}

impl PendingGuard {
    #[cfg(test)]
    pub fn new(pm: PendingMap, attempt: String, backend: String) -> Self {
        Self::with_cancel_flag(
            pm,
            attempt,
            backend,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
        )
    }

    pub(crate) fn with_cancel_flag(
        pm: PendingMap,
        attempt: String,
        backend: String,
        cancel: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        // The SAME cancel Arc is inserted into the registry and retained
        // here. A concurrent cancel_pending(Attempt(token)) between this
        // insert and any later use sets THIS flag; the task must observe it
        // at its checkpoints. Re-looking the entry up would race: the entry
        // may already be removed-and-cancelled, and a fresh false fallback
        // would discard the cancellation.
        pm.lock().insert(
            attempt.clone(),
            PendingConnection {
                cancel: Arc::clone(&cancel),
                backend: backend.clone(),
                size: None,
            },
        );
        PendingGuard {
            pm,
            attempt,
            backend,
            cancel,
        }
    }

    /// The task's own cancel flag — the exact Arc the registry held, so a
    /// cancellation that lands any time after construction is observed.
    pub fn cancel_flag(&self) -> Arc<std::sync::atomic::AtomicBool> {
        Arc::clone(&self.cancel)
    }
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        complete_pending(&mut *self.pm.lock(), &self.attempt, &self.backend);
    }
}

/// Remove this attempt's registration on completion. Identity-checked (the
/// key must be this attempt's token AND carry this attempt's backend id), so
/// a finished task deletes only its own entry. Returns true when removed.
pub fn complete_pending(
    pm: &mut HashMap<String, PendingConnection>,
    attempt: &str,
    backend: &str,
) -> bool {
    if pm
        .get(attempt)
        .map(|e| e.backend == backend)
        .unwrap_or(false)
    {
        pm.remove(attempt);
        true
    } else {
        false
    }
}

/// Cache a renderer-reported terminal size for the in-flight attempt owning
/// this backend id (session not registered yet, so pty_resize has no session
/// to forward to). Unknown or already-registered ids match no attempt and
/// cache nothing — stale resizes must not grow the registry. Latest wins.
/// Returns true when a pending attempt absorbed the size.
fn cache_pending_size(
    pm: &mut HashMap<String, PendingConnection>,
    backend: &str,
    size: (u16, u16),
) -> bool {
    match pm.values_mut().find(|e| e.backend == backend) {
        Some(entry) => {
            entry.size = Some(size);
            true
        }
        None => false,
    }
}

/// The size cached for this attempt, if the renderer reported one.
fn pending_size_for(pm: &HashMap<String, PendingConnection>, attempt: &str) -> Option<(u16, u16)> {
    pm.get(attempt).and_then(|e| e.size)
}

pub struct SshHandler {
    pub host: String,
    pub port: u16,
    pub tab_id: String,
    /// The renderer attempt token this connection belongs to. The hostkey
    /// mismatch event fires after the NATIVE connecting emit but possibly
    /// before the FRONTEND processed the claim — the token lets the renderer
    /// correlate the dialog with the right attempt regardless of order.
    pub attempt: String,
    pub app: AppHandle,
    pub decisions: Arc<Mutex<HashMap<String, oneshot::Sender<HostKeyDecision>>>>,
    pub disconnect_reason: Arc<Mutex<Option<String>>>,
    /// Set while a host-key-mismatch dialog is awaiting the user's decision:
    /// pauses ssh_connect's establishment deadline so user thinking time never
    /// counts as a stuck server (P3-08).
    pub user_waiting: Arc<std::sync::atomic::AtomicBool>,
    /// Actionable failure reason recorded when `check_server_key` fails closed
    /// due to a `known_hosts` path, read, parse, or write error, so
    /// `ssh_connect` surfaces the real cause instead of russh's generic
    /// "Unknown server key".
    pub hostkey_error: Arc<Mutex<Option<String>>>,
}

/// Format a failed `russh::client::connect` error for `ssh-error` and RPC
/// return. When `check_server_key` recorded an actionable `known_hosts`
/// failure before returning `Ok(false)`, surface that reason directly instead
/// of russh's opaque `Unknown server key`.
fn format_ssh_connect_error(addr: &str, hostkey_error: Option<&str>, err: &russh::Error) -> String {
    if let Some(reason) = hostkey_error {
        format!("SSH host key verification ({addr}): {reason}")
    } else {
        format!("SSH connect (tcp/handshake {addr}): {err}")
    }
}

/// Host-key verification failures (either a fail-closed `known_hosts` error or
/// a rejected server key) are deterministic and must never trigger renderer
/// handshake auto-retries, even if the hostname, profile path, or OS error
/// message happens to contain transient-error keywords.
fn ssh_connect_error_is_retryable(hostkey_error: Option<&str>, err: &russh::Error) -> bool {
    hostkey_error.is_none() && !matches!(err, russh::Error::UnknownKey)
}

/// Classify a session-level disconnect into a UI kind + human-readable text.
/// Pure function so the mapping is unit-testable without a live session.
/// Kinds: "server" (protocol DISCONNECT message), "keepalive" (silent death
/// detected by unanswered keepalives), "closed" (user-initiated or otherwise
/// expected end), "error" (anything else, e.g. TCP reset).
pub fn classify_disconnect(
    reason: &russh::client::DisconnectReason<russh::Error>,
) -> (&'static str, String) {
    use russh::client::DisconnectReason as R;
    match reason {
        R::ReceivedDisconnect(info) => (
            "server",
            format!(
                "server sent disconnect: {} ({:?})",
                info.message, info.reason_code
            ),
        ),
        R::Error(russh::Error::KeepaliveTimeout) => (
            "keepalive",
            "server stopped replying (keepalive timeout)".to_string(),
        ),
        R::Error(russh::Error::Disconnect) => ("closed", "session closed".to_string()),
        R::Error(e) => ("error", format!("session error: {e}")),
    }
}

/// Claim the single ssh-disconnected announcement of a session. Returns true
/// for the one caller that may emit, false for everyone after it.
fn claim_disconnect_announcement(announced: &AtomicBool) -> bool {
    !announced.swap(true, std::sync::atomic::Ordering::AcqRel)
}

/// Pick the kind/text to report for a session-level disconnect. `existing` is
/// the reason slot at the time of the callback: a user close pre-filled it,
/// and another path may have classified the end first, in which case its text
/// is kept. Pure so the "keep the real reason" rule is testable.
fn disconnect_report(
    existing: Option<String>,
    reason: &russh::client::DisconnectReason<russh::Error>,
) -> (&'static str, String) {
    match existing {
        Some(text) => (recorded_reason_kind(&text), text),
        None => classify_disconnect(reason),
    }
}

/// Recover the UI kind from a reason text another path recorded first. The
/// text was produced by classify_disconnect (or the user-close label), so the
/// kind must be derived from it rather than from the reason this caller sees:
/// a keepalive text paired with a "closed" kind would make the UI lie.
fn recorded_reason_kind(text: &str) -> &'static str {
    if text == USER_CLOSE_REASON {
        "closed"
    } else if text == "session closed" {
        // classify_disconnect maps russh Error::Disconnect to this text.
        "closed"
    } else if text == "server stopped replying (keepalive timeout)" {
        "keepalive"
    } else if text.starts_with("server sent disconnect: ") {
        "server"
    } else {
        "error"
    }
}

/// Build the single ssh-disconnected payload of a session, or None when a
/// previous caller already claimed the announcement. Pure so the once-per-
/// session rule and the reason attachment are testable without an AppHandle.
fn disconnect_event_payload(
    tab_id: &str,
    renderer_id: Option<&str>,
    path: Option<&str>,
    reason: &Arc<Mutex<Option<String>>>,
    announced: &AtomicBool,
) -> Option<Value> {
    if !claim_disconnect_announcement(announced) {
        return None;
    }
    let mut payload = json!({ "tabId": tab_id });
    if let Some(rid) = renderer_id {
        payload["rendererId"] = json!(rid);
    }
    if let Some(p) = path {
        payload["path"] = json!(p);
    }
    if let Some(r) = reason.lock().clone() {
        payload["reason"] = json!(r);
    }
    Some(payload)
}

/// Emit ssh-disconnected at most once per session, attaching the session-level
/// disconnect reason when one is recorded. The reader task passes the renderer
/// id and the reader path; the command paths only know the tab id.
fn emit_ssh_disconnected(
    app: &AppHandle,
    tab_id: &str,
    renderer_id: Option<&str>,
    path: Option<&str>,
    reason: &Arc<Mutex<Option<String>>>,
    announced: &AtomicBool,
) {
    if let Some(payload) = disconnect_event_payload(tab_id, renderer_id, path, reason, announced) {
        let _ = app.emit("ssh-disconnected", payload);
    }
}

/// SSH client config. SSH-level keepalive every 30s: keeps middlebox (NAT /
/// firewall) state alive on idle connections and detects a silently dead
/// peer within keepalive_max × interval (~120s) instead of hours later.
/// inactivity_timeout stays None on purpose — an idle-but-alive session is
/// exactly what a terminal must preserve.
pub fn ssh_client_config() -> russh::client::Config {
    russh::client::Config {
        keepalive_interval: Some(std::time::Duration::from_secs(30)),
        ..Default::default()
    }
}

/// Establishment budget for the TCP connect + SSH handshake (P3-08). A
/// tarpitted peer would otherwise park the connection task until the OS TCP
/// timeout, and a closed tab could not abort it. While a host-key-mismatch
/// dialog waits on the user the deadline PAUSES — thinking time is not a
/// stuck server (see SshHandler::user_waiting).
const SSH_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// Shared deadline for everything after the handshake: auth, the session
/// channel, the PTY request, the SFTP channels and the shell start (P3-08).
/// Together with SSH_CONNECT_TIMEOUT this bounds a whole connect attempt;
/// the renderer's queue-slot fallback (SSH_CONNECT_SLOT_FALLBACK_MS in
/// tabs.js) derives from that sum plus slack — bump it when these change.
const SSH_ESTABLISH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// Per-step cap for the best-effort SFTP opens and the followCwd SFTP prep
/// inside the establishment budget: one stalled SFTP subsystem degrades to
/// "no SFTP" (followCwd reports its own follow-unavailable reason) instead of
/// eating the budget the shell start still needs — and instead of failing a
/// working terminal session. The panel lazily rebuilds its channel on demand
/// (issue #29).
const SSH_SFTP_STEP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// Cancel-flag poll interval at establishment/transfer await points: a tab
/// close lands within this interval instead of whenever the stuck peer's next
/// reply happens to arrive. (AtomicBool has no async notify, hence polling.)
const CANCEL_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);

/// Wait until the cancel flag is set.
async fn wait_cancelled(flag: &std::sync::atomic::AtomicBool) {
    while !flag.load(std::sync::atomic::Ordering::Relaxed) {
        tokio::time::sleep(CANCEL_POLL_INTERVAL).await;
    }
}

/// A deadline that pauses while `pause` is set: fires after `timeout` of
/// un-paused time (each pause re-arms the full timeout once it ends).
async fn pausable_deadline(timeout: std::time::Duration, pause: &std::sync::atomic::AtomicBool) {
    loop {
        tokio::time::sleep(timeout).await;
        if !pause.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        while pause.load(std::sync::atomic::Ordering::Relaxed) {
            tokio::time::sleep(CANCEL_POLL_INTERVAL).await;
        }
    }
}

/// Outcome of an establishment step raced against cancel + deadline (P3-08).
enum EstablishOutcome<T> {
    Done(T),
    Cancelled,
    TimedOut,
}

/// Run one establishment await, racing it against the attempt's cancel flag
/// (tab close / reconnect aborts promptly — dropping the in-flight request is
/// safe: russh's session loop discards the unclaimed reply) and a deadline
/// future (tarpit guard).
async fn establish_cancellable<F, D>(
    fut: F,
    cancel: &std::sync::atomic::AtomicBool,
    deadline: D,
) -> EstablishOutcome<F::Output>
where
    F: std::future::Future,
    D: std::future::Future<Output = ()>,
{
    tokio::select! {
        out = fut => EstablishOutcome::Done(out),
        _ = wait_cancelled(cancel) => EstablishOutcome::Cancelled,
        _ = deadline => EstablishOutcome::TimedOut,
    }
}

struct KeyDecisionGuard {
    decisions: KeyDecisionMap,
    tab_id: String,
    user_waiting: Arc<std::sync::atomic::AtomicBool>,
    rx: Option<oneshot::Receiver<HostKeyDecision>>,
}

impl KeyDecisionGuard {
    fn register(
        decisions: KeyDecisionMap,
        tab_id: String,
        user_waiting: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        let (tx, rx) = oneshot::channel::<HostKeyDecision>();
        decisions.lock().insert(tab_id.clone(), tx);
        user_waiting.store(true, std::sync::atomic::Ordering::Relaxed);
        Self {
            decisions,
            tab_id,
            user_waiting,
            rx: Some(rx),
        }
    }

    async fn wait(mut self) -> Option<HostKeyDecision> {
        match self.rx.as_mut() {
            Some(rx) => rx.await.ok(),
            None => None,
        }
    }
}

impl Drop for KeyDecisionGuard {
    fn drop(&mut self) {
        // Drop our receiver first so if no caller removed our sender from
        // `decisions`, its `is_closed()` becomes true and we clean up only our
        // own stale slot without disturbing any replacement entry.
        drop(self.rx.take());
        self.user_waiting
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let mut map = self.decisions.lock();
        if map.get(&self.tab_id).is_some_and(|tx| tx.is_closed()) {
            map.remove(&self.tab_id);
        }
    }
}

impl russh::client::Handler for SshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKey,
    ) -> Result<bool, Self::Error> {
        // TOFU (parity with the Electron version's known-hosts.js): record the fingerprint on first connect, allow known matches, require user confirmation on mismatch
        use russh::keys::HashAlg;
        let fingerprint = server_public_key.fingerprint(HashAlg::Sha256).to_string();
        let algorithm = server_public_key.algorithm().to_string();
        let host = self.host.clone();
        let port = self.port;
        let tab_id = self.tab_id.clone();
        let attempt = self.attempt.clone();
        let app = self.app.clone();
        let decisions = Arc::clone(&self.decisions);
        let user_waiting = Arc::clone(&self.user_waiting);
        let new_algorithm = algorithm.clone();
        let new_fingerprint = fingerprint.clone();
        let accepted = verify_server_host_key(
            known_hosts_path(),
            &self.host,
            self.port,
            &algorithm,
            &fingerprint,
            &self.hostkey_error,
            move |old_algorithm, old_fingerprint| async move {
                // Fingerprint changed, possible MITM: suspend the connection until the user decides (parity with the Electron version's onHostKey)
                let guard = KeyDecisionGuard::register(decisions, tab_id.clone(), user_waiting);
                let _ = app.emit(
                    "ssh-hostkey-mismatch",
                    json!({
                        "tabId": tab_id,
                        "attemptId": attempt,
                        "host": host,
                        "port": port,
                        "oldAlgorithm": old_algorithm,
                        "oldFingerprint": old_fingerprint,
                        "newAlgorithm": new_algorithm,
                        "newFingerprint": new_fingerprint,
                    }),
                );
                // The dialog's wait is user time, not a stuck server: pause the
                // connect deadline while it is outstanding (P3-08). `KeyDecisionGuard`
                // cleans up `decisions` and `user_waiting` on every exit (including cancellation drop).
                guard.wait().await
            },
        )
        .await;
        Ok(accepted)
    }

    async fn disconnected(
        &mut self,
        reason: russh::client::DisconnectReason<russh::Error>,
    ) -> Result<(), Self::Error> {
        // User-initiated closes (ssh_disconnect / tab close) pre-fill the
        // slot; the Error::Disconnect russh reports for those carries no
        // information, so keep the explicit label and report kind "closed".
        // One lock, then work on the clone: a check-then-lock pair could see
        // a label written in between and report the wrong cause.
        let mut slot = self.disconnect_reason.lock();
        let existing = slot.clone();
        let (kind, text) = disconnect_report(existing.clone(), &reason);
        if existing.is_none() {
            *slot = Some(text.clone());
        }
        drop(slot);
        let at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let _ = self.app.emit(
            "ssh-disconnect-reason",
            json!({ "tabId": self.tab_id, "kind": kind, "reason": text, "at": at_ms }),
        );
        match reason {
            russh::client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            russh::client::DisconnectReason::Error(e) => Err(e),
        }
    }
}

// ── Known hosts (TOFU: Trust On First Use) ──
// Parity with the Electron version's known-hosts.js: %APPDATA%/ZTerm/known_hosts.json
// Format: { "host:port": { "algorithm": "ssh-ed25519", "fingerprint": "SHA256:..." } }

fn known_hosts_path() -> Result<PathBuf, String> {
    known_hosts_path_from(std::env::var_os("APPDATA"), std::env::var_os("HOME"))
}

/// Derive the account-isolated `known_hosts.json` path from per-account
/// environment roots (`APPDATA`, falling back to `HOME`), reusing
/// `AccountDirs` so `%APPDATA%\ZTerm\known_hosts.json` is preserved and a
/// missing account profile fails closed instead of falling back to `"."`.
fn known_hosts_path_from(
    appdata: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Result<PathBuf, String> {
    let roaming = appdata
        .filter(|value| !value.is_empty())
        .or_else(|| home.filter(|value| !value.is_empty()));
    let dirs = account_dirs_from(roaming, None)
        .map_err(|err| format!("known_hosts path unavailable: {err}"))?;
    Ok(dirs.known_hosts_path())
}

/// Read and validate `known_hosts.json` fail-closed.
/// Only a genuine `NotFound` maps to an empty JSON object (first-time TOFU).
/// Any other IO error, invalid JSON, or non-object JSON root returns `Err`
/// without modifying the file on disk.
fn load_known_hosts_at(path: &std::path::Path) -> Result<Value, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(e) => return Err(format!("read known_hosts {}: {e}", path.display())),
    };
    let parsed = serde_json::from_str::<Value>(&content).map_err(|e| {
        // Avoid serde_json's "EOF" wording so truncated files never match the
        // renderer's transient-handshake retry heuristic.
        if e.is_eof() {
            format!(
                "parse known_hosts {}: unexpected end of JSON at line {} column {}",
                path.display(),
                e.line(),
                e.column()
            )
        } else {
            format!("parse known_hosts {}: {e}", path.display())
        }
    })?;
    if !parsed.is_object() {
        return Err(format!(
            "invalid known_hosts {}: expected JSON object",
            path.display()
        ));
    }
    Ok(parsed)
}

fn save_known_hosts_at(path: &std::path::Path, hosts: &Value) -> Result<(), String> {
    if !hosts.is_object() {
        return Err(format!(
            "refusing to save non-object known_hosts {}",
            path.display()
        ));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("create known_hosts directory {}: {e}", parent.display()))?;
        }
    }
    let serialized = serde_json::to_string_pretty(hosts)
        .map_err(|e| format!("serialize known_hosts {}: {e}", path.display()))?;
    // Atomic write: tmp + rename (parity with known-hosts.js)
    atomic_write_config(path, &serialized)
        .map_err(|e| format!("write known_hosts {}: {e}", path.display()))
}

#[derive(Debug)]
enum HostKeyStatus {
    Known,
    Unknown,
    Mismatch {
        old_algorithm: String,
        old_fingerprint: String,
    },
}

/// Known-host entry comparison (pure logic, unit-testable): no record -> Unknown;
/// matching fingerprint -> Known; mismatch -> Mismatch (carries the old algorithm and fingerprint).
fn check_known_host_entry(entry: Option<&Value>, fingerprint: &str) -> HostKeyStatus {
    match entry {
        None => HostKeyStatus::Unknown,
        Some(entry) => {
            let known_fp = entry
                .get("fingerprint")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if known_fp == fingerprint {
                HostKeyStatus::Known
            } else {
                HostKeyStatus::Mismatch {
                    old_algorithm: entry
                        .get("algorithm")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    old_fingerprint: known_fp.to_string(),
                }
            }
        }
    }
}

/// Read the known-hosts file on the blocking pool under `KNOWN_HOSTS_WRITE_LOCK`
/// so a concurrent trust rewrite cannot race with the check and a slow or
/// AV-scanned APPDATA read cannot park an async worker. Any IO, parse, root
/// shape, or blocking-task failure returns `Err` so verification fails closed
/// instead of auto-trusting or overwriting existing entries.
#[cfg(test)]
async fn known_hosts_check_at(
    path: PathBuf,
    host: String,
    port: u16,
    fingerprint: String,
) -> Result<HostKeyStatus, String> {
    let id = format!("{}:{}", host, port);
    tokio::task::spawn_blocking(move || {
        let _guard = KNOWN_HOSTS_WRITE_LOCK.lock();
        let hosts = load_known_hosts_at(&path)?;
        Ok(check_known_host_entry(hosts.get(&id), &fingerprint))
    })
    .await
    .map_err(|e| format!("known_hosts check task failed: {e}"))?
}

fn insert_and_save_known_host(
    path: &std::path::Path,
    hosts: &mut Value,
    id: String,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    let obj = hosts.as_object_mut().ok_or_else(|| {
        format!(
            "invalid known_hosts {}: expected JSON object",
            path.display()
        )
    })?;
    obj.insert(
        id,
        json!({ "algorithm": algorithm, "fingerprint": fingerprint }),
    );
    save_known_hosts_at(path, hosts)
}

#[derive(Debug)]
enum HostKeyTofuOutcome {
    /// Entry matched an existing record or was atomically persisted on first use.
    Accepted,
    /// Existing entry had a different fingerprint; disk was not modified.
    Mismatch {
        old_algorithm: String,
        old_fingerprint: String,
    },
}

/// Atomically check a host key and persist it on genuine first use (TOFU)
/// under a single `KNOWN_HOSTS_WRITE_LOCK` critical section on the blocking
/// pool. Eliminates the check-then-act window where concurrent first-use
/// connects to the same `host:port` could overwrite each other's fingerprint
/// without triggering a mismatch prompt, and avoids reading the file twice on
/// first connect. Existing differing keys are never overwritten; any IO,
/// parse, non-object-root, or save failure fails closed without wiping disk.
async fn known_hosts_check_or_tofu_at(
    path: PathBuf,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> Result<HostKeyTofuOutcome, String> {
    tokio::task::spawn_blocking(move || {
        let _guard = KNOWN_HOSTS_WRITE_LOCK.lock();
        let id = format!("{}:{}", host, port);
        let mut hosts = load_known_hosts_at(&path)?;
        match check_known_host_entry(hosts.get(&id), &fingerprint) {
            HostKeyStatus::Known => Ok(HostKeyTofuOutcome::Accepted),
            HostKeyStatus::Unknown => {
                insert_and_save_known_host(&path, &mut hosts, id, algorithm, fingerprint)?;
                Ok(HostKeyTofuOutcome::Accepted)
            }
            HostKeyStatus::Mismatch {
                old_algorithm,
                old_fingerprint,
            } => Ok(HostKeyTofuOutcome::Mismatch {
                old_algorithm,
                old_fingerprint,
            }),
        }
    })
    .await
    .map_err(|e| format!("known_hosts check task failed: {e}"))?
}

/// Serialize load-modify-save so concurrent trusts cannot overwrite each
/// other's records, and run it on the blocking pool: both this write and the
/// check read in check_server_key touch APPDATA from an async task, and a slow
/// or AV-scanned read must not park a runtime worker (and every other
/// session's I/O behind it). Reloads fail-closed via `load_known_hosts_at` so
/// an unreadable or corrupt file is never wiped, and propagates all save errors.
async fn known_hosts_trust_at(
    path: PathBuf,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let _guard = KNOWN_HOSTS_WRITE_LOCK.lock();
        let id = format!("{}:{}", host, port);
        let mut hosts = load_known_hosts_at(&path)?;
        insert_and_save_known_host(&path, &mut hosts, id, algorithm, fingerprint)
    })
    .await
    .map_err(|e| format!("known_hosts trust task failed: {e}"))?
}

/// Verify a server's host key against `known_hosts` with fail-closed semantics:
/// - Resets `hostkey_error` on entry so stale state cannot leak across calls.
/// - Any path-resolution, read, parse, or non-object-root error fails closed
///   (returns `false` and records an actionable reason in `hostkey_error`),
///   never falling back to TOFU or overwriting the file.
/// - First-use TOFU runs check + persist atomically under a single
///   `KNOWN_HOSTS_WRITE_LOCK` acquisition; if saving fails, verification fails
///   closed and records the save error.
/// - On a mismatch where the user accepts and trusts (`accept && trust`),
///   persisting the replacement key must succeed or verification fails closed
///   with the save error recorded (never silently ignored or clobbered by the
///   post-connect toast).
/// - On a mismatch where the user rejects or dismisses the dialog, returns
///   `false` without setting `hostkey_error` (ordinary key rejection).
async fn verify_server_host_key<F, Fut>(
    path: Result<PathBuf, String>,
    host: &str,
    port: u16,
    algorithm: &str,
    fingerprint: &str,
    hostkey_error: &Mutex<Option<String>>,
    prompt_mismatch: F,
) -> bool
where
    F: FnOnce(String, String) -> Fut,
    Fut: std::future::Future<Output = Option<HostKeyDecision>>,
{
    *hostkey_error.lock() = None;
    let path = match path {
        Ok(path) => path,
        Err(err) => {
            eprintln!(
                "[zterm] known_hosts path failed closed for {}:{}: {}",
                host, port, err
            );
            *hostkey_error.lock() = Some(err);
            return false;
        }
    };
    let outcome = match known_hosts_check_or_tofu_at(
        path.clone(),
        host.to_string(),
        port,
        algorithm.to_string(),
        fingerprint.to_string(),
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(err) => {
            eprintln!(
                "[zterm] known_hosts verification failed closed for {}:{}: {}",
                host, port, err
            );
            *hostkey_error.lock() = Some(err);
            return false;
        }
    };
    match outcome {
        HostKeyTofuOutcome::Accepted => true,
        HostKeyTofuOutcome::Mismatch {
            old_algorithm,
            old_fingerprint,
        } => match prompt_mismatch(old_algorithm, old_fingerprint).await {
            Some(decision) => {
                if decision.accept && decision.trust {
                    if let Err(err) = known_hosts_trust_at(
                        path,
                        host.to_string(),
                        port,
                        algorithm.to_string(),
                        fingerprint.to_string(),
                    )
                    .await
                    {
                        eprintln!(
                            "[zterm] known_hosts save failed closed after mismatch approval for {}:{}: {}",
                            host, port, err
                        );
                        *hostkey_error.lock() = Some(err);
                        return false;
                    }
                }
                decision.accept
            }
            // No response (tab close / window exit force-rejects as fallback) -> refuse the connection
            None => false,
        },
    }
}

// ── Credential store ──

pub type CredentialStore = Arc<Mutex<HashMap<String, Credential>>>;

pub struct Credential {
    password: Option<String>,
    private_key_path: Option<String>,
    authorization: crate::execution_trust::AuthSource,
}

fn execution_auth_source(
    profile: &Value,
    credentials: &CredentialStore,
) -> Result<crate::execution_trust::AuthSource, String> {
    let Some(id) = profile
        .get("credentialId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return Ok(crate::execution_trust::AuthSource::none());
    };
    credentials
        .lock()
        .get(id)
        .map(|credential| credential.authorization.clone())
        .ok_or_else(|| "startup credential was revoked or is unavailable".into())
}

#[tauri::command]
pub async fn prepare_execution(
    app: AppHandle,
    cred_state: State<'_, CredentialStore>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let request = args.first().cloned().unwrap_or(json!({}));
    let kind = request
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let owner = request
        .get("owner")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let payload = request.get("payload").cloned().unwrap_or(json!({}));
    let auth = if kind == "ssh" {
        execution_auth_source(&payload, &cred_state)?
    } else {
        crate::execution_trust::AuthSource::none()
    };
    let request_id = payload.get("requestId").cloned();
    let kind_for_task = kind.clone();
    let owner_for_task = owner.clone();
    let result = tokio::task::spawn_blocking(move || {
        crate::execution_trust::prepare(&kind_for_task, &owner_for_task, &payload, auth)
    })
    .await
    .unwrap_or_else(|e| Err(format!("execution prepare task failed: {e}")));
    if let Err(ref error) = result {
        if kind == "local" {
            let _ = app.emit(
                "pty-created",
                json!({ "tabId":"", "requestId":request_id, "executionOwner":owner, "spawnError":error }),
            );
        }
    }
    result
}

#[tauri::command]
pub async fn cancel_execution(app: AppHandle, args: Vec<Value>) -> Result<(), String> {
    let request = args.first().cloned().unwrap_or(json!({}));
    let owner = request
        .get("owner")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let request_id = request
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let owner_for_task = owner.clone();
    tokio::task::spawn_blocking(move || crate::execution_trust::cancel(&owner_for_task))
        .await
        .unwrap_or_else(|e| Err(format!("execution cancel task failed: {e}")))?;
    if owner.starts_with("local:") {
        if let Some(request_id) = request_id {
            let _ = app.emit("pty-created", json!({ "tabId":"", "requestId":request_id, "executionOwner":owner, "spawnError":"启动已取消" }));
        }
    }
    Ok(())
}

// ── Config helpers ──

// ── Data directory resolution (per-account isolation, fail-closed) ──
// Anchor: %APPDATA%\ZTerm\config.json — holds the optional dataDir pointer
// (custom data dir) and acts as the fallback/mirror.
// Default data dir (no pointer): the current account's Local App Data
// (release builds) or the anchor dir (dev builds). The install directory is
// never the default: a per-machine install would make every account share
// one `<exe>/data` config. The legacy release copy beside the executable is
// only a one-time seed source for the account-local dir (see
// migrate_legacy_config).
// Every path is derived from AccountDirs, which fails closed when neither
// APPDATA nor HOME names an account profile: the current working directory
// or a shared temporary location must never become a configuration path.

/// The per-account directory roots every configuration path is derived from.
#[derive(Clone, Debug)]
struct AccountDirs {
    roaming_root: PathBuf,
    local_root: Option<PathBuf>,
}

impl AccountDirs {
    fn anchor_config_path(&self) -> PathBuf {
        self.roaming_root.join("ZTerm").join("config.json")
    }

    fn known_hosts_path(&self) -> PathBuf {
        self.roaming_root.join("ZTerm").join("known_hosts.json")
    }

    fn default_data_dir(&self) -> PathBuf {
        release_default_data_dir(self.local_root.as_deref(), &self.roaming_root)
    }

    // Resolve the effective data dir: anchor dataDir pointer first, else
    // default.
    fn resolve_data_dir(&self) -> PathBuf {
        let anchor = self.anchor_config_path();
        if anchor.exists() {
            if let Some(dir) = anchor_data_dir_pointer(&anchor) {
                return PathBuf::from(dir);
            }
        }
        self.default_data_dir()
    }

    fn config_path(&self) -> PathBuf {
        self.resolve_data_dir().join("config.json")
    }
}

fn account_dirs() -> Result<AccountDirs, String> {
    account_dirs_from(
        std::env::var_os("APPDATA").or_else(|| std::env::var_os("HOME")),
        account_local_app_data(),
    )
}

/// Split from the environment lookup for unit tests. An empty environment
/// value is no root at all: without a roaming root there is no anchor, no
/// pointer to read and no account-owned default dir, so the whole config
/// pipeline fails closed instead of touching a shared location.
fn account_dirs_from(
    roaming: Option<std::ffi::OsString>,
    local_root: Option<PathBuf>,
) -> Result<AccountDirs, String> {
    let roaming_root = roaming
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            "no per-account profile directory is available (APPDATA and HOME are unset)".to_string()
        })?;
    Ok(AccountDirs {
        roaming_root,
        local_root,
    })
}

#[cfg(all(windows, not(debug_assertions)))]
fn account_local_app_data() -> Option<PathBuf> {
    use winapi::um::knownfolders::FOLDERID_LocalAppData;
    crate::execution_trust::known_folder(&FOLDERID_LocalAppData)
        .map_err(|error| eprintln!("[zterm] account local app data unavailable: {error}"))
        .ok()
}

#[cfg(any(not(windows), debug_assertions))]
fn account_local_app_data() -> Option<PathBuf> {
    // Dev builds resolve no local-app-data root, so the account's roaming
    // anchor dir stays the default data dir — the historical dev behavior.
    None
}

/// The release default data dir follows the Windows account, not the install
/// location. Split from the known-folder lookup for unit tests; a missing
/// known folder falls back to the account's roaming profile dir — never to
/// the executable's directory.
fn release_default_data_dir(
    local_app_data: Option<&std::path::Path>,
    roaming_root: &std::path::Path,
) -> PathBuf {
    local_app_data.unwrap_or(roaming_root).join("ZTerm")
}

/// The anchor's custom dataDir pointer, when it parses to a non-empty string.
/// Tolerant by design (startup resolution), unlike set_data_dir's strict read.
fn anchor_data_dir_pointer(anchor: &std::path::Path) -> Option<String> {
    let content = std::fs::read_to_string(anchor).ok()?;
    let value = serde_json::from_str::<Value>(&content).ok()?;
    value
        .get("dataDir")?
        .as_str()
        .filter(|dir| !dir.is_empty())
        .map(str::to_owned)
}

/// What the one-time account seed did. `Failed` means nothing was published:
/// no file was overwritten and config saves stay suppressed until the next
/// launch retries the seed.
#[derive(Debug, PartialEq, Eq)]
enum AccountSeed {
    Skipped,
    Seeded,
    Failed,
}

// One-time per-account seed of the default data dir's config, run at startup
// before the first load. Precedence:
//   1. a valid custom dataDir pointer already routes this account to its own
//      dir — nothing to seed;
//   2. an existing config in the target dir wins — never overwritten;
//   3. account-local sources (the roaming anchor mirror or a legacy copy inside
//      the current account's dirs) copy verbatim, while external shared
//      sources retain only portable UI/bookmark preferences; invalid or empty
//      filtered external configs fall through to the anchor mirror;
//   4. the seed publishes through a unique temp sibling plus a
//      non-overwriting hard link, so a concurrent writer can never be clobbered.
// Only config.json is seeded: sibling files (private keys) are never copied.
// Account-local publish or read failures suppress default-config saves for the
// process (CONFIG_SEED_PENDING) so the next launch can retry instead of masking
// user settings with defaults.
// Dev builds resolve the anchor dir itself as the data dir, so the existing
// target check makes this a natural no-op there.
pub fn migrate_legacy_config() {
    migrate_legacy_config_with(account_dirs(), legacy_release_data_config())
}

fn migrate_legacy_config_with(dirs: Result<AccountDirs, String>, legacy: Option<PathBuf>) {
    let dirs = match dirs {
        Ok(dirs) => dirs,
        Err(error) => {
            // Without account roots there is nothing account-owned to seed
            // into and no pointer to honor: reading or writing a shared
            // location here would defeat the isolation the seed exists for.
            // The load that follows fails closed the same way.
            eprintln!("[zterm] account config seed skipped: {error}");
            return;
        }
    };
    let anchor = dirs.anchor_config_path();
    let target_dir = dirs.default_data_dir();
    match seed_account_config(&anchor, &target_dir, legacy.as_deref()) {
        AccountSeed::Seeded => eprintln!(
            "[zterm] seeded the account config in {}",
            target_dir.join("config.json").display()
        ),
        AccountSeed::Failed => {
            eprintln!(
                "[zterm] account config seed to {} failed; it retries on the next launch",
                target_dir.join("config.json").display()
            );
        }
        AccountSeed::Skipped => {}
    }
}

fn legacy_release_data_config() -> Option<PathBuf> {
    legacy_release_data_config_from(
        std::env::current_exe()
            .ok()
            .as_deref()
            .and_then(|exe| exe.parent()),
    )
}

/// The config location used by pre-isolation release builds: `<exe
/// dir>/data/config.json`. Split from the current_exe lookup for unit tests.
fn legacy_release_data_config_from(exe_dir: Option<&std::path::Path>) -> Option<PathBuf> {
    Some(exe_dir?.join("data").join("config.json"))
}

fn seed_account_config(
    anchor: &std::path::Path,
    target_dir: &std::path::Path,
    legacy: Option<&std::path::Path>,
) -> AccountSeed {
    let outcome = seed_account_config_inner(anchor, target_dir, legacy);
    if outcome == AccountSeed::Failed {
        // Every failure path funnels here — a remnant that cannot be cleared
        // or a publish that cannot land: nothing was published, and saves
        // stay suppressed until the next launch retries the seed.
        CONFIG_SEED_PENDING.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    outcome
}

fn seed_account_config_inner(
    anchor: &std::path::Path,
    target_dir: &std::path::Path,
    legacy: Option<&std::path::Path>,
) -> AccountSeed {
    if anchor_data_dir_pointer(anchor).is_some() {
        return AccountSeed::Skipped;
    }
    let target = target_dir.join("config.json");
    if config_has_content(&target) {
        return AccountSeed::Skipped;
    }
    // A zero-length regular file remnant counts as absent (same rule as the
    // data-dir switch): clear it so the non-overwriting publish can land.
    // Check via symlink_metadata so symbolic links are left untouched rather
    // than unlinking user links (a symlink to a zero-length target stays in
    // place and fails publish cleanly until resolved).
    if matches!(std::fs::symlink_metadata(&target), Ok(meta) if meta.is_file() && meta.len() == 0) {
        if let Err(error) = std::fs::remove_file(&target) {
            eprintln!("[zterm] remove {} failed: {error}", target.display());
            return AccountSeed::Failed;
        }
    }
    let mut chosen_bytes: Option<Vec<u8>> = None;
    if let Some(legacy_path) = legacy.filter(|path| config_has_content(path)) {
        match crate::config_seed::read_and_classify_seed_file(legacy_path, anchor, target_dir) {
            Ok((crate::config_seed::SeedOrigin::InAccount, bytes)) => {
                chosen_bytes = Some(bytes);
            }
            Ok((crate::config_seed::SeedOrigin::External, bytes)) => {
                chosen_bytes = crate::config_seed::prepare_external_seed_bytes(&bytes);
                if chosen_bytes.is_none() {
                    eprintln!(
                        "[zterm] skipped empty or invalid external seed config at {}",
                        legacy_path.display()
                    );
                }
            }
            Err(error) => {
                if crate::config_seed::classify_seed_origin(legacy_path, anchor, target_dir)
                    == crate::config_seed::SeedOrigin::InAccount
                {
                    eprintln!("[zterm] read {} failed: {error}", legacy_path.display());
                    return AccountSeed::Failed;
                }
                eprintln!(
                    "[zterm] skipped unreadable external seed config at {}: {error}",
                    legacy_path.display()
                );
            }
        }
    }
    if chosen_bytes.is_none() && anchor != target && config_has_content(anchor) {
        match std::fs::read(anchor) {
            Ok(bytes) => chosen_bytes = Some(bytes),
            Err(error) => {
                eprintln!("[zterm] read {} failed: {error}", anchor.display());
                return AccountSeed::Failed;
            }
        }
    }
    let Some(to_write) = chosen_bytes else {
        return AccountSeed::Skipped;
    };
    match publish_account_seed_bytes(&to_write, target_dir, &target) {
        Ok(true) => AccountSeed::Seeded,
        Ok(false) => AccountSeed::Skipped,
        Err(()) => AccountSeed::Failed,
    }
}

/// Read `seed` and publish it into `target` via [`publish_account_seed_bytes`].
#[cfg(test)]
fn publish_account_seed(
    seed: &std::path::Path,
    target_dir: &std::path::Path,
    target: &std::path::Path,
) -> Result<bool, ()> {
    let bytes = match std::fs::read(seed) {
        Ok(bytes) => bytes,
        Err(error) => {
            eprintln!("[zterm] read {} failed: {error}", seed.display());
            return Err(());
        }
    };
    publish_account_seed_bytes(&bytes, target_dir, target)
}

/// Write `bytes` to a unique temp sibling, flush them, then publish with a
/// hard link: linking fails when the target already exists, so the publish can
/// never overwrite an account config that appeared meanwhile.
/// Returns Ok(false) for that benign lost race, Err(()) when nothing was
/// published. The temp sibling is removed on every path.
fn publish_account_seed_bytes(
    bytes: &[u8],
    target_dir: &std::path::Path,
    target: &std::path::Path,
) -> Result<bool, ()> {
    if let Err(error) = std::fs::create_dir_all(target_dir) {
        eprintln!("[zterm] create {} failed: {error}", target_dir.display());
        return Err(());
    }
    let tmp = target_dir.join(format!("config.json.{}-seed.tmp", unique_file_suffix()));
    let publish = (|| -> std::io::Result<bool> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        match std::fs::hard_link(&tmp, target) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                // Only a raced non-empty regular file is a benign skip: an
                // empty or non-file target would mask the seed source forever,
                // so anything else fails loudly and retries on the next
                // launch.
                if matches!(std::fs::metadata(target), Ok(meta) if meta.is_file() && meta.len() > 0)
                {
                    Ok(false)
                } else {
                    Err(error)
                }
            }
            Err(error) => Err(error),
        }
    })();
    let _ = std::fs::remove_file(&tmp);
    match publish {
        Ok(published) => Ok(published),
        Err(error) => {
            eprintln!(
                "[zterm] seed publish to {} failed: {error}",
                target.display()
            );
            Err(())
        }
    }
}

fn unique_file_suffix() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{}-{nanos}", std::process::id())
}

fn default_config() -> Value {
    json!({
        "version": 1,
        "profiles": [
            { "id": "powershell", "name": "PowerShell", "type": "local", "command": "powershell.exe", "icon": "local" },
            { "id": "cmd", "name": "Command Prompt", "type": "local", "command": "cmd.exe", "icon": "local" }
        ],
        "sshProfiles": [],
        "lastTabs": [],
        "appearance": {
            "fontFamily": "\"JetBrains Mono\",\"Cascadia Code\",Consolas,monospace",
            "fontSize": 14,
            "fontWeight": "450",
            "fontWeightBold": "700",
            "theme": "dark",
            "adaptiveTabWidth": false
        }
    })
}

/// Recursive merge: object fields merge key by key (user value wins); non-objects are
/// replaced wholesale, so hand-edited partial fields (e.g. only appearance.fontSize) keep the remaining defaults.
fn merge_value(base: &mut Value, over: &Value) {
    if base.is_object() && over.is_object() {
        for (k, v) in over.as_object().unwrap() {
            if let Some(b) = base.get_mut(k) {
                merge_value(b, v);
            } else {
                base[k] = v.clone();
            }
        }
    } else {
        *base = over.clone();
    }
}

/// Content for the anchor recovery write in save_config: the existing anchor's
/// keys survive (above all the dataDir pointer — the anchor is its only store,
/// and resolve_data_dir reads it from nowhere else), overlaid by the new config.
/// Split from save_config's file IO for unit testing.
fn anchor_fallback_content(existing: Option<Value>, new_config: &Value) -> Value {
    let mut base = match existing {
        Some(v) if v.is_object() => v,
        _ => json!({}),
    };
    merge_value(&mut base, new_config);
    base
}

/// Validate and merge user config: a non-object root counts as corrupt (returns Null +
/// corrupt flag); an object merges over the defaults. Split from load_config's file IO / backup logic for unit testing.
fn sanitize_config(raw: Value) -> (Value, bool) {
    // The root value must be an object (array/string/number/null all count as corrupt —
    // otherwise fields are silently ignored, no backup triggers, and a later save overwrites user data)
    if !raw.is_object() {
        return (Value::Null, true);
    }
    let mut merged = default_config();
    merge_value(&mut merged, &raw);
    (merged, false)
}

fn load_config() -> Value {
    load_config_with(account_dirs())
}

/// Split from the environment lookup for unit tests: without account roots
/// the load returns defaults with saves suppressed — a later save must not
/// plant those defaults into a shared working directory.
fn load_config_with(dirs: Result<AccountDirs, String>) -> Value {
    let dirs = match dirs {
        Ok(dirs) => dirs,
        Err(error) => {
            eprintln!("[zterm] config load failed closed: {error}");
            CONFIG_PERSIST_SUPPRESSED.store(true, std::sync::atomic::Ordering::SeqCst);
            return default_config();
        }
    };
    load_config_from(&dirs.config_path(), &dirs.anchor_config_path())
}

/// A loaded config plus where it came from. The anchor mirror is a recovery
/// copy: writing it back over the primary would replace newer data with an
/// older snapshot, so writers that only touch one field must skip that case.
struct ConfigSnapshot {
    config: Value,
    from_anchor: bool,
}

/// Data-dir config first; when it is missing entirely or cannot be READ (an
/// IO condition, not corruption), read the anchor's recovery copy back.
/// A readable primary still wins; save_config uses this same precedence to
/// decide whether an anchor-only write is authoritative. Split for unit tests.
fn load_config_from(path: &std::path::Path, anchor: &std::path::Path) -> Value {
    load_config_from_with_source(path, anchor).config
}

fn load_config_from_with_source(
    path: &std::path::Path,
    anchor: &std::path::Path,
) -> ConfigSnapshot {
    // True when an existing config file could not be read (IO failure): the
    // defaults below are then not known to be safe to save over it.
    let mut read_failed = false;
    if path.exists() {
        match std::fs::read_to_string(path) {
            Ok(content) => {
                if let Ok(raw) = serde_json::from_str::<Value>(&content) {
                    let (merged, corrupt) = sanitize_config(raw);
                    if !corrupt {
                        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
                        return ConfigSnapshot {
                            config: merged,
                            from_anchor: false,
                        };
                    }
                }
                // Corrupt config: back up the original file and notify the renderer (once only),
                // so later saves don't silently overwrite user data (SSH profiles / encrypted passwords) with defaults
                if !CONFIG_CORRUPT_HANDLED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    backup_corrupt_config(path);
                }
                // Corruption is a known state (remnants backed up above), so
                // saving defaults is safe — clear any stale suppression from
                // an earlier unreadable load instead of refusing saves until
                // the process restarts.
                CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
                return ConfigSnapshot {
                    config: default_config(),
                    from_anchor: false,
                };
            }
            Err(e) => {
                // Read failure is an IO condition (AV exclusive lock, OneDrive
                // placeholder, read-denying ACL, transient device error), not
                // corruption: the same condition defeats backup_corrupt_config's
                // copy too, so the backup+notify path would promise a backup
                // that does not exist. Leave the file alone and try the anchor
                // mirror below, so a later save persists mirrored settings
                // instead of factory defaults over the unreadable config.
                eprintln!("[zterm] read {} failed: {e}", path.display());
                read_failed = true;
            }
        }
    }
    if anchor.exists() {
        match std::fs::read_to_string(anchor) {
            Ok(content) => {
                if let Ok(raw) = serde_json::from_str::<Value>(&content) {
                    let (mut merged, corrupt) = sanitize_config(raw);
                    if !corrupt {
                        // The dataDir pointer lives only in the anchor; don't leak
                        // it into the effective config (and from there into the
                        // data-dir config on the next save).
                        if let Value::Object(ref mut m) = merged {
                            m.remove("dataDir");
                        }
                        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
                        return ConfigSnapshot {
                            config: merged,
                            from_anchor: true,
                        };
                    }
                }
                // Corrupt anchor: keep a timestamped copy of the remnants, then
                // rebuild the anchor with defaults so the next launch does not
                // re-detect (and re-back-up) the same corruption and the fallback
                // mirror keeps working. Same notify-once policy as the branch above.
                if !CONFIG_CORRUPT_HANDLED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    backup_corrupt_config(anchor);
                    if let Some(parent) = anchor.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = atomic_write_config(
                        anchor,
                        &serde_json::to_string_pretty(&default_config()).unwrap_or_default(),
                    );
                }
            }
            Err(e) => {
                // An anchor read failure is an IO condition like the one above, not
                // corruption: rebuilding would clobber a possibly intact mirror, so
                // leave the file as is.
                eprintln!("[zterm] read {} failed: {e}", anchor.display());
                read_failed = true;
            }
        }
    }
    // Defaults returned with an existing file unreadable: suppress saves until
    // a successful read proves the on-disk state, so a later save cannot
    // overwrite the unreadable config (SSH profiles / encrypted passwords)
    // with factory defaults. With nothing unreadable (files simply absent, or
    // corruption already backed up) the state is known — clear any stale
    // suppression so first-run saving keeps working.
    CONFIG_PERSIST_SUPPRESSED.store(read_failed, std::sync::atomic::Ordering::SeqCst);
    ConfigSnapshot {
        config: default_config(),
        from_anchor: false,
    }
}

/// Copy a corrupt config file aside as a timestamped sibling and notify the
/// renderer, before any later save overwrites the remnants. The once-per-
/// process notification cadence is the caller's CONFIG_CORRUPT_HANDLED
/// check. Split from load_config_from's file IO for unit testing.
fn backup_corrupt_config(path: &std::path::Path) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let backup = path.with_file_name(format!("config.json.corrupt-{}", ts));
    let _ = std::fs::copy(path, &backup);
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("config-corrupted", json!({}));
    }
}

/// Atomic config write: write to a temp sibling, then rename it over the
/// target, so a crash mid-write cannot truncate an existing config (rename
/// replaces an existing destination). Any leftover temp file is removed when
/// a step fails. Split from save_config for unit testing.
fn atomic_write_config(path: &std::path::Path, content: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    let res = write_config_tmp(&tmp, content).and_then(|()| std::fs::rename(&tmp, path));
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

fn write_config_tmp(tmp: &std::path::Path, content: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut file = std::fs::File::create(tmp)?;
    file.write_all(content.as_bytes())?;
    // Flush the data pages before the rename: NTFS journals the rename itself
    // but not cached file data, so without sync_all a sudden power loss can
    // resurrect the target at full length with zeroed content.
    file.sync_all()
}

fn save_config(config: &Value) -> Result<(), String> {
    save_config_with(account_dirs(), config)
}

/// Split from the environment lookup for unit tests: without account roots
/// there is no account-owned path to write, so the save fails loudly rather
/// than touching a shared location.
fn save_config_with(dirs: Result<AccountDirs, String>, config: &Value) -> Result<(), String> {
    let dirs = dirs.map_err(|error| {
        eprintln!("[zterm] config save failed closed: {error}");
        error
    })?;
    save_config_to(&dirs.config_path(), &dirs.anchor_config_path(), config)
}

/// Save body split from save_config's path resolution for unit testing
/// (passes explicit paths). Refuses to write while CONFIG_PERSIST_SUPPRESSED
/// is set: the last load returned defaults without reading an existing
/// (locked/unreadable) config, and writing now would replace its contents —
/// SSH profiles, encrypted passwords — with factory defaults once the IO
/// condition heals. The next successful load clears the flag and saving
/// resumes automatically (every save_* command re-loads before saving).
/// Also refuses while CONFIG_SEED_PENDING is set: the account seed failed to
/// publish, and a save now could plant derived defaults over the seed
/// source's data; the next launch retries the seed instead.
fn save_config_to(
    path: &std::path::Path,
    anchor: &std::path::Path,
    config: &Value,
) -> Result<(), String> {
    if CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst) {
        eprintln!(
            "[zterm] config save suppressed: the config was unreadable at load, refusing to overwrite it with defaults"
        );
        return Err(
            "config save suppressed: the on-disk config was unreadable, writing defaults would destroy it"
                .to_string(),
        );
    }
    if CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst) {
        eprintln!(
            "[zterm] config save suppressed: the account config seed did not complete; it retries on the next launch"
        );
        return Err(
            "config save suppressed: the account config seed did not complete; it retries on the next launch"
                .to_string(),
        );
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let content = serde_json::to_string_pretty(config).unwrap_or_default();
    let primary_error = match atomic_write_config(path, &content) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    if path == anchor {
        return Err(format!(
            "write config to {} failed: {primary_error}",
            path.display()
        ));
    }
    // Only a missing primary makes the anchor unconditionally authoritative.
    // An existing unreadable primary can become readable again and expose its
    // stale contents on a later load, so that case must remain a loud failure.
    let primary_missing_before_fallback = matches!(
        std::fs::read_to_string(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    );
    eprintln!(
        "[zterm] write {} failed, attempting a recovery copy in the anchor",
        path.display()
    );
    if let Some(parent) = anchor.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let existing = match std::fs::read_to_string(anchor) {
        Ok(content) => match serde_json::from_str::<Value>(&content) {
            Ok(value) if value.is_object() => Some(value),
            _ => return Err(format!(
                "write config to {} failed: {primary_error}; the anchor is invalid and was left unchanged",
                path.display()
            )),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!(
            "write config to {} failed: {primary_error}; read anchor failed: {error}; the anchor was left unchanged",
            path.display()
        )),
    };
    let merged = anchor_fallback_content(existing, config);
    match atomic_write_config(
        anchor,
        &serde_json::to_string_pretty(&merged).unwrap_or_default(),
    ) {
        Ok(()) => {
            // Recheck after the anchor write so a primary that appeared during
            // the fallback cannot be hidden by a false success.
            let primary_missing_after_fallback = matches!(
                std::fs::read_to_string(path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            );
            if primary_missing_before_fallback && primary_missing_after_fallback {
                Ok(())
            } else {
                Err(format!(
                    "write config to {} failed: {primary_error}; a recovery copy was saved to {}, but the active configuration was not saved",
                    path.display(), anchor.display()
                ))
            }
        }
        Err(error) => Err(format!(
            "write config to {} failed: {primary_error}; the anchor recovery copy also failed: {error}",
            path.display()
        )),
    }
}

// ── Command: get_profiles (emit profiles event) ──

#[tauri::command]
pub async fn get_profiles(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    let config = load_config_async().await;
    let profiles = config.get("profiles").cloned().unwrap_or(json!([]));
    let ssh_profiles = config.get("sshProfiles").cloned().unwrap_or(json!([]));
    let last_tabs = config.get("lastTabs").cloned().unwrap_or(json!([]));
    let _ = app.emit(
        "profiles",
        json!({ "profiles": profiles, "sshProfiles": ssh_profiles, "lastTabs": last_tabs }),
    );
    Ok(json!({ "ok": true }))
}

// ── Command: pty_create (local shell, emits pty-created) ──

/// OSC 7 cwd report pattern (`ESC]7;file://host/path` + BEL/ST terminator).
const OSC7_CWD_PATTERN: &str = r"\x1b\]7;file://[^/\x07\x1b\\]*(/[^\x07\x1b\\]*?)(?:\x07|\x1b\\)";

/// Parse an OSC 7 cwd (`ESC]7;file://host/pathESC\`, as printed by _zt_cwd's
/// printf). Valid %XX escapes are decoded leniently, matching
/// latest_cwd_report: standard emitters percent-encode the file URI path, and
/// the built-in wrapper escapes each literal % to %25 so decoding is lossless.
/// Pure function for unit tests; returns the path (with leading /) of the
/// LATEST complete report — the reader feeds a rolling window that can retain
/// earlier reports — or None when unmatched.
#[cfg(test)]
fn parse_osc7_cwd(text: &str) -> Option<String> {
    let caps = OSC7_CWD_RE.captures_iter(text).last()?;
    caps.get(1).map(|g| percent_decode_loose(g.as_str()))
}

/// Parse an iTerm2 OSC 1337 CurrentDir (`ESC]1337;CurrentDir=<path>BEL` or `ST`).
/// fish ≥3.x emits this natively at every prompt (no shell integration needed),
/// making it the primary follow-cwd source under fish; iTerm2-style toolchains
/// often send the `file://host/path` variant. Pure function for unit tests;
/// returns the absolute path (without scheme/host) of the LATEST complete
/// report — the reader feeds a rolling window that can retain earlier
/// reports — or None when unmatched.
/// OSC 1337 CurrentDir report pattern (`ESC]1337;CurrentDir=<path>` with an
/// optional `file://host` prefix, BEL/ST terminator).
const CURRENTDIR_1337_PATTERN: &str =
    r"\x1b\]1337;CurrentDir=(?:file://[^/\x07\x1b\\]*)?(/[^\x07\x1b\\]*?)(?:\x07|\x1b\\)";

// Compiled once: latest_cwd_report runs on every SSH data chunk, so the two
// regexes must not be rebuilt per chunk.
static OSC7_CWD_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(OSC7_CWD_PATTERN).expect("OSC7_CWD_PATTERN is a valid regex")
});
static CURRENTDIR_1337_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(CURRENTDIR_1337_PATTERN).expect("CURRENTDIR_1337_PATTERN is a valid regex")
});

#[cfg(test)]
fn parse_1337_currentdir(text: &str) -> Option<String> {
    // path segment: up to the terminator; an optional file://[host] prefix is allowed (take from the first /)
    let caps = CURRENTDIR_1337_RE.captures_iter(text).last()?;
    let raw = caps.get(1)?.as_str();
    // fish prints $PWD verbatim (spaces unescaped); iTerm2 variants may %XX-encode, so decode where possible
    let decoded = percent_decode_loose(raw);
    if decoded.starts_with('/') {
        Some(decoded)
    } else {
        None
    }
}

/// Rolling cwd-report window update from the SSH reader loop (pure function
/// for unit tests; the reader keeps the per-session dedup + emit). Appends the
/// chunk to the persistent window, selects the cwd the window proves, and only
/// then trims the history: selection happens before the trim so a complete
/// report followed by a long burst of output is never silently dropped.
fn window_cwd_after(window: &mut String, text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    // Fast path: when neither the rolling tail nor the incoming chunk holds an
    // ESC byte, no OSC 7 or OSC 1337 sequence can start or complete here.
    if !window.contains('\x1b') && !text.contains('\x1b') {
        window.clear();
        return None;
    }
    window.push_str(text);
    let selected = latest_cwd_report(window);
    // UTF-8 byte length is an upper bound on char count, so short windows skip
    // walking chars entirely; long windows count chars only once.
    if window.len() > 1024 {
        let char_count = window.chars().count();
        if char_count > 1024 {
            let keep = window
                .char_indices()
                .nth(char_count - 512)
                .map(|(i, _)| i)
                .unwrap_or(0);
            window.drain(..keep);
        }
    }
    selected
}

/// The LATEST complete cwd report in the window, across both protocols (the
/// login wrapper's OSC 7 and fish's per-prompt 1337 CurrentDir). Reports never
/// overlap, so sequence start order equals emission order: the report that
/// starts latest is the newest, and older reports retained in the rolling
/// window must not shadow it. Both protocols decode valid %XX escapes
/// leniently (percent_decode_loose): standard emitters percent-encode the
/// file URI path, while the built-in wrapper escapes each literal % to %25 so
/// its reports stay lossless. Reports whose path is not absolute are skipped.
fn latest_cwd_report(window: &str) -> Option<String> {
    if !window.contains("\x1b]") {
        return None;
    }
    let mut best: Option<(usize, String)> = None;
    if window.contains("\x1b]7;") {
        for caps in OSC7_CWD_RE.captures_iter(window) {
            if let (Some(all), Some(path)) = (caps.get(0), caps.get(1)) {
                let decoded = percent_decode_loose(path.as_str());
                if decoded.starts_with('/')
                    && best.as_ref().is_none_or(|(pos, _)| all.start() > *pos)
                {
                    best = Some((all.start(), decoded));
                }
            }
        }
    }
    if window.contains("\x1b]1337;CurrentDir=") {
        for caps in CURRENTDIR_1337_RE.captures_iter(window) {
            if let (Some(all), Some(path)) = (caps.get(0), caps.get(1)) {
                let decoded = percent_decode_loose(path.as_str());
                if decoded.starts_with('/')
                    && best.as_ref().is_none_or(|(pos, _)| all.start() > *pos)
                {
                    best = Some((all.start(), decoded));
                }
            }
        }
    }
    best.map(|(_, path)| path)
}

/// Lenient %XX decoding: only valid percent escapes are decoded; invalid sequences pass through unchanged (a bare % is common in real paths).
fn percent_decode_loose(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            if i + 2 < bytes.len() {
                if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    out.push(hi * 16 + lo);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// ConPTY emits local echo as ~6 tiny (~9 byte) blocks per keystroke; emitting
/// each read as its own IPC message starves the WebView renderer frame budget
/// (visible as per-keystroke stutter). The PTY reader therefore only appends
/// to a shared outbox and a single flusher thread coalesces it into one
/// message per tick.
const PTY_FLUSH_INTERVAL_MS: u64 = 4;
/// A/B switch (default off): `ZTERM_PTY_COALESCE=loose` widens the flush
/// window to wait out ConPTY's 27-36ms twin-wave output splits. Costs up to
/// PTY_LOOSE_FLUSH_WINDOW_MS of added local typing latency. An explicit
/// `ZTERM_PTY_FLUSH_MS=<n>` always wins, so both settings stay scriptable.
const PTY_LOOSE_FLUSH_WINDOW_MS: u64 = 40;
const PTY_MAX_FLUSH_WINDOW_MS: u64 = 200;
/// SSH channels can emit bursts of small (~30-80B) packets across many open
/// tabs; emitting every ChannelMsg::Data as its own WebView2 IPC starves the
/// renderer frame budget and xterm's WriteBuffer timers (issue #85). Coalesce
/// per SSH reader on demand with the same 4ms default window as local PTY,
/// bounded by SSH_OUTBOX_MAX_BYTES so sustained floods still flush promptly.
const SSH_FLUSH_INTERVAL_MS: u64 = PTY_FLUSH_INTERVAL_MS;
const SSH_OUTBOX_MAX_BYTES: usize = 64 * 1024;

fn pty_flush_interval_ms(loose: bool) -> u64 {
    pty_flush_interval_from(std::env::var("ZTERM_PTY_FLUSH_MS").ok().as_deref(), loose)
}

fn pty_flush_interval_from(explicit: Option<&str>, loose: bool) -> u64 {
    if let Some(raw) = explicit {
        if let Ok(ms) = raw.trim().parse::<u64>() {
            return ms.min(PTY_MAX_FLUSH_WINDOW_MS);
        }
    }
    if loose {
        return PTY_LOOSE_FLUSH_WINDOW_MS;
    }
    PTY_FLUSH_INTERVAL_MS
}

fn ssh_flush_interval_ms() -> u64 {
    ssh_flush_interval_from(std::env::var("ZTERM_SSH_FLUSH_MS").ok().as_deref())
}

fn ssh_flush_interval_from(explicit: Option<&str>) -> u64 {
    if let Some(raw) = explicit {
        if let Ok(ms) = raw.trim().parse::<u64>() {
            return ms.min(PTY_MAX_FLUSH_WINDOW_MS);
        }
    }
    SSH_FLUSH_INTERVAL_MS
}

#[derive(Debug, PartialEq, Eq)]
enum SshOutboxAction {
    None,
    ArmTimer(std::time::Duration),
    FlushNow(String),
}

struct SshOutbox {
    buf: String,
    flush_ms: u64,
    max_bytes: usize,
}

impl SshOutbox {
    fn new(flush_ms: u64, max_bytes: usize) -> Self {
        Self {
            buf: String::new(),
            flush_ms,
            max_bytes: max_bytes.max(1),
        }
    }

    fn push(&mut self, text: &str, timer_armed: bool) -> SshOutboxAction {
        if text.is_empty() {
            return SshOutboxAction::None;
        }
        self.buf.push_str(text);
        if self.flush_ms == 0 || self.buf.len() >= self.max_bytes {
            return SshOutboxAction::FlushNow(std::mem::take(&mut self.buf));
        }
        if !timer_armed {
            return SshOutboxAction::ArmTimer(std::time::Duration::from_millis(self.flush_ms));
        }
        SshOutboxAction::None
    }

    fn take(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.buf))
        }
    }
}

fn flush_ssh_outbox(
    app: &AppHandle,
    tid: &str,
    outbox: &mut SshOutbox,
    flush_sleep: &mut PreciseSleep,
    flush_armed: &mut bool,
) {
    *flush_armed = false;
    flush_sleep.cancel();
    if let Some(data) = outbox.take() {
        let _ = app.emit("pty-output", json!({ "tabId": tid, "data": data }));
    }
}

const PTY_OUTBOX_MAX_BYTES: usize = SSH_OUTBOX_MAX_BYTES;
/// Backpressure cap for local PTY output bursts so sustained floods cannot grow
/// the outbox unboundedly while the IPC emitter catches up.
const PTY_OUTBOX_HIGH_WATER_BYTES: usize = 512 * 1024;

// Every tick drains the available bytes. Equal-sized consecutive bursts are
// unrelated; comparing their lengths can hold the second burst indefinitely.
fn drain_pty_outbox(outbox: &mut Vec<u8>) -> Vec<u8> {
    std::mem::take(outbox)
}

struct LocalPtyOutboxState {
    buf: Vec<u8>,
    finished: bool,
    #[cfg(test)]
    coalesce_wait_entries: usize,
}

/// Demand-driven coalescing outbox for a local PTY session. Parks the flusher
/// thread on a condvar while idle (zero timer wakeups), coalesces bursts over
/// `flush_ms` (using a Windows high-resolution waitable timer + wake event on
/// Windows and `Condvar::wait_until` on Unix), flushes immediately once
/// `flush_threshold` bytes accumulate, and applies bounded backpressure at
/// `high_water` without dropping bytes.
struct LocalPtyOutbox {
    state: Mutex<LocalPtyOutboxState>,
    data_ready: parking_lot::Condvar,
    space_ready: parking_lot::Condvar,
    #[cfg(test)]
    coalesce_wait_entered: parking_lot::Condvar,
    #[cfg(windows)]
    coalesce_waiter: Option<WinCoalesceWaiter>,
    flush_ms: u64,
    flush_threshold: usize,
    high_water: usize,
}

impl LocalPtyOutbox {
    fn new(flush_ms: u64, flush_threshold: usize, high_water: usize) -> Self {
        let flush_threshold = flush_threshold.max(1);
        let high_water = high_water.max(flush_threshold);
        Self {
            state: Mutex::new(LocalPtyOutboxState {
                buf: Vec::new(),
                finished: false,
                #[cfg(test)]
                coalesce_wait_entries: 0,
            }),
            data_ready: parking_lot::Condvar::new(),
            space_ready: parking_lot::Condvar::new(),
            #[cfg(test)]
            coalesce_wait_entered: parking_lot::Condvar::new(),
            #[cfg(windows)]
            coalesce_waiter: if flush_ms > 0 {
                WinCoalesceWaiter::new()
            } else {
                None
            },
            flush_ms,
            flush_threshold,
            high_water,
        }
    }

    #[cfg(test)]
    fn wait_for_coalesce_entry(&self, expected: usize) {
        let mut st = self.state.lock();
        while st.coalesce_wait_entries < expected {
            self.coalesce_wait_entered.wait(&mut st);
        }
    }

    fn push(&self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let mut st = self.state.lock();
        while st.buf.len() >= self.high_water && !st.finished {
            self.space_ready.wait(&mut st);
        }
        if st.finished {
            return;
        }
        let was_empty = st.buf.is_empty();
        let was_below_threshold = st.buf.len() < self.flush_threshold;
        st.buf.extend_from_slice(chunk);
        let reached_threshold = st.buf.len() >= self.flush_threshold;
        if was_empty || (was_below_threshold && reached_threshold) {
            self.data_ready.notify_one();
        }
        #[cfg(windows)]
        if was_below_threshold && reached_threshold {
            if let Some(waiter) = &self.coalesce_waiter {
                waiter.signal_wake();
            }
        }
    }

    fn finish(&self) {
        let mut st = self.state.lock();
        st.finished = true;
        self.data_ready.notify_one();
        self.space_ready.notify_all();
        #[cfg(windows)]
        if let Some(waiter) = &self.coalesce_waiter {
            waiter.signal_wake();
        }
    }

    #[cfg(windows)]
    fn wait_coalesce_window(
        &self,
        st: &mut parking_lot::MutexGuard<'_, LocalPtyOutboxState>,
        deadline: std::time::Instant,
    ) {
        if let Some(waiter) = &self.coalesce_waiter {
            while !st.finished && st.buf.len() < self.flush_threshold {
                let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now())
                else {
                    break;
                };
                if remaining.is_zero() {
                    break;
                }
                if !waiter.reset_wake() {
                    if self.data_ready.wait_until(st, deadline).timed_out() {
                        break;
                    }
                    continue;
                }
                #[cfg(test)]
                {
                    st.coalesce_wait_entries += 1;
                    self.coalesce_wait_entered.notify_all();
                }
                let outcome = parking_lot::MutexGuard::unlocked(st, || waiter.wait_for(remaining));
                match outcome {
                    WaitOutcome::TimedOut => break,
                    WaitOutcome::Woken => {}
                    WaitOutcome::Failed => {
                        if !st.finished
                            && st.buf.len() < self.flush_threshold
                            && self.data_ready.wait_until(st, deadline).timed_out()
                        {
                            break;
                        }
                    }
                }
            }
            return;
        }
        while !st.finished && st.buf.len() < self.flush_threshold {
            if self.data_ready.wait_until(st, deadline).timed_out() {
                break;
            }
        }
    }

    #[cfg(not(windows))]
    fn wait_coalesce_window(
        &self,
        st: &mut parking_lot::MutexGuard<'_, LocalPtyOutboxState>,
        deadline: std::time::Instant,
    ) {
        while !st.finished && st.buf.len() < self.flush_threshold {
            #[cfg(test)]
            {
                st.coalesce_wait_entries += 1;
                self.coalesce_wait_entered.notify_all();
            }
            if self.data_ready.wait_until(st, deadline).timed_out() {
                break;
            }
        }
    }

    fn next_batch(&self) -> Option<Vec<u8>> {
        let mut st = self.state.lock();
        while st.buf.is_empty() && !st.finished {
            self.data_ready.wait(&mut st);
        }
        if st.buf.is_empty() {
            return None;
        }
        if self.flush_ms > 0 && !st.finished && st.buf.len() < self.flush_threshold {
            let deadline =
                std::time::Instant::now() + std::time::Duration::from_millis(self.flush_ms);
            self.wait_coalesce_window(&mut st, deadline);
        }
        let taken = drain_pty_outbox(&mut st.buf);
        self.space_ready.notify_all();
        Some(taken)
    }
}

/// RAII guard bound in both PTY reader and flusher threads so normal exit or
/// panic unwind always marks the shared outbox finished and wakes any peer
/// blocked on `data_ready` or `space_ready`.
struct FinishOnDrop(Arc<LocalPtyOutbox>);

impl Drop for FinishOnDrop {
    fn drop(&mut self) {
        self.0.finish();
    }
}

#[tauri::command]
pub fn pty_diagnostics(state: State<'_, SessionMap>, args: Vec<Value>) -> Result<Value, String> {
    let params = args.first().cloned().unwrap_or(json!({}));
    let action = params
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("snapshot");
    let tab_id = params.get("tabId").and_then(Value::as_str).unwrap_or("");
    let flush_ms = if action == "arm" {
        match state.lock().get(tab_id) {
            Some(SessionType::Local(s)) => s.flush_ms,
            _ => return Err("diagnostics require an existing local session".into()),
        }
    } else {
        0
    };
    native_trace::control(
        action,
        tab_id,
        params
            .get("durationMs")
            .and_then(Value::as_u64)
            .unwrap_or(10000),
        params
            .get("capacity")
            .and_then(Value::as_u64)
            .unwrap_or(4096)
            .min(8192) as usize,
        flush_ms,
    )
}

/// Incremental UTF-8 decoding: new bytes are appended to carry and all complete
/// characters are decoded and returned; an incomplete multi-byte sequence at the
/// block tail (error_len None) stays in carry for the next chunk, so per-chunk from_utf8_lossy cannot corrupt cross-chunk characters (Chinese/emoji) into U+FFFD (the � replacement character).
/// Truly invalid bytes (error_len Some) become U+FFFD and are skipped, matching from_utf8_lossy.
fn drain_utf8(carry: &mut Vec<u8>, data: &[u8]) -> String {
    carry.extend_from_slice(data);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(carry) {
            Ok(s) => {
                out.push_str(s);
                carry.clear();
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                if valid > 0 {
                    // valid_up_to guarantees [..valid] is a valid UTF-8 prefix
                    out.push_str(
                        std::str::from_utf8(&carry[..valid])
                            .expect("valid_up_to prefix is valid UTF-8"),
                    );
                }
                match e.error_len() {
                    Some(n) => {
                        // Truly invalid bytes: replace and skip, then keep decoding the rest
                        out.push('\u{FFFD}');
                        carry.drain(..valid + n);
                    }
                    None => {
                        // Incomplete sequence at the block tail: keep it, wait for the next chunk
                        carry.drain(..valid);
                        break;
                    }
                }
            }
        }
    }
    out
}

/// Whitelist for the renderer-supplied COLORFGBG value ("15;0" dark /
/// "0;15" light background, rxvt convention). The value lands in the child
/// process environment, so only these exact strings are accepted; anything
/// else (empty, extra segments, trailing newline, injection attempts) is
/// rejected and no variable is set — degrading to the legacy behavior.
/// Pure function for unit tests.
fn sanitize_colorfgbg(v: &str) -> Option<&str> {
    match v {
        "15;0" | "0;15" => Some(v),
        _ => None,
    }
}

/// Drain local input messages and write them to the PTY master in arrival
/// order. Each write runs on the blocking pool: the ConPTY input pipe is a
/// Win32 handle whose write can wait while conhost drains, and parking an
/// async worker there stalls unrelated commands (one worker per core, see
/// issue #55). Awaiting each write keeps per-session ordering and the
/// channel's backpressure intact. The writer slot is cleared when the channel
/// closes so a later teardown cannot race a half-closed writer.
async fn run_local_writer<W: std::io::Write + Send + 'static>(
    mut writer_rx: mpsc::Receiver<LocalInput>,
    writer: Arc<Mutex<Option<W>>>,
    tab_id: String,
) {
    while let Some(input) = writer_rx.recv().await {
        let bytes = input.data.len();
        let trace = input.trace;
        native_trace::input_stage(&tab_id, "write-begin", bytes, trace, None);
        let data = input.data;
        let writer_for_write = writer.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            let mut guard = writer_for_write.lock();
            match guard.as_mut() {
                Some(w) => std::io::Write::write_all(w, &data).map_err(|e| e.kind()),
                None => Err(std::io::ErrorKind::BrokenPipe),
            }
        })
        .await
        .unwrap_or(Err(std::io::ErrorKind::Other));
        native_trace::input_stage(&tab_id, "write-end", bytes, trace, Some(outcome.is_ok()));
        // The child exited and its ConPTY end is gone: no later write can
        // succeed, and keeping the loop alive only parks a task per keystroke.
        if matches!(
            outcome,
            Err(std::io::ErrorKind::BrokenPipe) | Err(std::io::ErrorKind::NotConnected)
        ) {
            break;
        }
    }
    *writer.lock() = None;
}

#[tauri::command]
pub async fn pty_create(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let requested = args.into_iter().next().unwrap_or(json!({}));
    let execution = match crate::execution_trust::take_local(&requested) {
        Ok(execution) => execution,
        Err(error) => {
            let _ = app.emit("pty-created", json!({ "tabId":"", "requestId":requested.get("requestId"), "executionOwner":requested.get("executionOwner"), "spawnError":error }));
            return Err(error);
        }
    };
    let params = execution.payload.clone();
    let execution_owner = requested
        .get("executionOwner")
        .and_then(Value::as_str)
        .unwrap_or("");
    let shell = params
        .get("shell")
        .and_then(|v| v.as_str())
        .unwrap_or("powershell.exe")
        .to_string();
    let shell_args: Vec<String> = params
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let cwd = params.get("cwd").and_then(|v| v.as_str()).map(String::from);
    // COLORFGBG seeding: ConPTY/conhost does not forward OSC 10/11 color
    // queries, so TUI apps read this env var to detect a light/dark
    // background. Always overwrite (never "only if unset"): an inherited
    // value (e.g. mintty's COLORFGBG picked up via Git Bash) describes a
    // foreign terminal's theme, while ours mirrors the rendered scheme.
    let colorfgbg = params
        .get("colorFgbg")
        .and_then(|v| v.as_str())
        .and_then(sanitize_colorfgbg)
        .map(str::to_string);
    let request_id = params
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
    let rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;

    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let tab_id = format!(
        "local_{}",
        COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    );

    // A local-session create has no other failure signal: the renderer claims
    // a pty-created event by requestId, and a silent error return leaves the
    // tab blank forever. Each failure below therefore announces itself with a
    // spawnError payload (empty tabId: the session was never registered; the
    // renderer claims by requestId alone) before the error return.
    let emit_spawn_error = |app: &AppHandle, request_id: &str, msg: &str| {
        let _ = app.emit(
            "pty-created",
            json!({ "tabId": "", "requestId": request_id, "executionOwner":execution_owner, "spawnError": msg }),
        );
    };

    // ConPTY creation and the process spawn are blocking calls (openpty can
    // take tens of milliseconds under load, and CreateProcess waits on the
    // child's loader). Run the pair on the blocking pool so the window thread
    // and async workers stay free (same class as issue #55). Ordering is
    // unchanged: the PTY is created, the shell spawned, then the session is
    // registered with the master/child produced here.
    let spawn = tokio::task::spawn_blocking(move || {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("openpty failed: {e}"))?;

        let mut cmd = CommandBuilder::new(shell);
        for arg in &shell_args {
            cmd.arg(arg);
        }
        if let Some(ref cwd) = cwd {
            cmd.cwd(cwd);
        }
        if let Some(v) = colorfgbg {
            cmd.env("COLORFGBG", v);
        }
        // The renderer (xterm.js) draws 24-bit color; advertise it so truecolor-
        // aware TUI apps (which key on COLORTERM) enable their direct-color paths.
        cmd.env("COLORTERM", "truecolor");

        let mut child = execution.start(|| {
            pair.slave.spawn_command(cmd).map_err(|e| {
                // os error 267 ("The directory name is invalid") is the common
                // case: the profile's startup directory no longer exists. Name
                // the cwd so the user knows what to fix instead of a blank tab.
                let msg = match &cwd {
                    Some(dir) => format!("spawn failed (cwd: {dir}): {e}"),
                    None => format!("spawn failed: {e}"),
                };
                msg
            })
        })?;
        // Clone reader and take writer inside the blocking task so any failure
        // kills the child and drops ConPTY handles off the async worker.
        let reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => {
                let _ = child.kill();
                return Err(format!("reader failed: {e}"));
            }
        };
        let writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                return Err(format!("writer failed: {e}"));
            }
        };
        Ok::<_, String>((pair, child, reader, writer))
    })
    .await
    .unwrap_or_else(|e| Err(format!("pty spawn task failed: {e}")));

    let (pair, child, mut reader, writer) = spawn.map_err(|msg| {
        emit_spawn_error(&app, &request_id, &msg);
        msg
    })?;

    let loose = std::env::var("ZTERM_PTY_COALESCE")
        .map(|v| v.trim() == "loose")
        .unwrap_or(false);
    let flush_ms = pty_flush_interval_ms(loose);
    let (writer_tx, writer_rx) = mpsc::channel::<LocalInput>(64);
    let outbox = Arc::new(LocalPtyOutbox::new(
        flush_ms,
        PTY_OUTBOX_MAX_BYTES,
        PTY_OUTBOX_HIGH_WATER_BYTES,
    ));

    // Announce the session BEFORE starting the output threads: the first
    // output burst carries the ConPTY DA1 handshake, and a chunk that beats
    // pty-created to the renderer would have no owner and be silently dropped.
    let replaced = {
        let mut map = state.lock();
        map.insert(
            tab_id.clone(),
            SessionType::Local(PtySession {
                writer_tx,
                flush_ms,
                master: Arc::new(Mutex::new(pair.master)),
                child,
                outbox: Arc::clone(&outbox),
            }),
        )
    };
    // Local backend ids come from a process-wide counter, so this insert cannot
    // replace a live session. Bind the return value and drop it outside the
    // guard anyway: teardown must never run under the shared lock.
    debug_assert!(replaced.is_none(), "local session ids are unique");
    drop(replaced);
    let _ = app.emit(
        "pty-created",
        json!({ "tabId": tab_id, "requestId": request_id, "executionOwner":execution_owner }),
    );

    let writer = Arc::new(Mutex::new(Some(writer)));
    tokio::spawn(run_local_writer(writer_rx, writer, tab_id.clone()));

    let app2 = app.clone();
    let tid = tab_id.clone();
    let outbox_for_flush = Arc::clone(&outbox);
    // Use dedicated OS threads (not Tokio's bounded blocking pool) for the
    // session lifetime: the flusher parks on a condvar while idle (zero CPU
    // wakeups) and wakes immediately on output bursts or EOF.
    if let Err(e) = std::thread::Builder::new()
        .name(format!("zterm-pty-flush-{tid}"))
        .spawn(move || {
            let _flusher_finish_guard = FinishOnDrop(Arc::clone(&outbox_for_flush));
            let outbox = outbox_for_flush;
            {
                let outbox_for_reader = Arc::clone(&outbox);
                let read_tab_id = tid.clone();
                if let Err(e) = std::thread::Builder::new()
                    .name(format!("zterm-pty-read-{read_tab_id}"))
                    .spawn(move || {
                        let _finish_guard = FinishOnDrop(Arc::clone(&outbox_for_reader));
                        let mut buf = [0u8; 8192];
                        loop {
                            use std::io::Read;
                            match reader.read(&mut buf) {
                                Ok(0) => break,
                                Ok(n) => {
                                    native_trace::record(
                                        &read_tab_id,
                                        "raw-read",
                                        n,
                                        None,
                                        None,
                                        None,
                                    );
                                    outbox_for_reader.push(&buf[..n]);
                                }
                                Err(_) => break,
                            }
                        }
                    })
                {
                    eprintln!("[pty] failed to spawn reader thread for {tid}: {e}");
                    outbox.finish();
                }
            }

            // Flusher thread: the only emitter. Coalesces micro-blocks on demand
            // and preserves output ordering. The UTF-8 carry lives here so
            // multi-byte characters split across reads survive.
            // Cross-chunk character carry: a read boundary can split a UTF-8 multi-byte
            // sequence, and per-chunk from_utf8_lossy would turn the halves into U+FFFD (the � replacement char)
            let mut utf8_carry: Vec<u8> = Vec::new();
            while let Some(taken) = outbox.next_batch() {
                if !taken.is_empty() {
                    let text = drain_utf8(&mut utf8_carry, &taken);
                    let stamp =
                        native_trace::record(&tid, "output-emit", taken.len(), None, None, None);
                    let mut payload = json!({ "tabId": tid, "data": text });
                    if let Some(stamp) = stamp {
                        payload["nativeTrace"] = stamp;
                    }
                    let _ = app2.emit("pty-output", payload);
                }
            }
            let _ = app2.emit("pty-exit", json!({ "tabId": tid }));
        })
    {
        eprintln!("[pty] failed to spawn flusher thread for {tab_id}: {e}");
        outbox.finish();
        let _ = app.emit("pty-exit", json!({ "tabId": tab_id }));
    }

    Ok(json!({ "tabId": tab_id, "requestId": request_id }))
}

// ── Command: ssh_connect (emits ssh-connecting → ssh-connected / ssh-error) ──

/// Which stage of SFTP channel establishment failed (issue #29). The panel
/// toast names the stage so "the server has no SFTP subsystem" is
/// distinguishable from "the server refused another channel".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SftpOpenStage {
    /// channel_open_session failed (server channel limit / administratively prohibited)
    Channel,
    /// request_subsystem("sftp") failed (the server has no SFTP subsystem enabled)
    Subsystem,
    /// the SFTP protocol handshake failed on an opened channel
    Handshake,
}

async fn open_sftp_channel_classified<H>(
    handle: &russh::client::Handle<H>,
) -> Result<Arc<russh_sftp::client::SftpSession>, (SftpOpenStage, String)>
where
    H: russh::client::Handler<Error = russh::Error>,
{
    // The channel open itself is also reply-bounded: a wedged connection
    // would otherwise park this await forever (the handle has no internal
    // timeout for it).
    let mut channel =
        match tokio::time::timeout(SSH_SFTP_STEP_TIMEOUT, handle.channel_open_session()).await {
            Ok(Ok(c)) => c,
            Ok(Err(e)) => return Err((SftpOpenStage::Channel, format!("{e}"))),
            Err(_) => {
                return Err((
                    SftpOpenStage::Channel,
                    "no reply to the channel-open request within 10s".into(),
                ))
            }
        };
    // request_subsystem only SENDS the request — the reply is what tells
    // whether the server has the subsystem at all. Wait for that reply so a
    // server without SFTP reports Subsystem here instead of a confusing
    // handshake failure on a dead channel (issue #29's exact scenario).
    match tokio::time::timeout(
        SSH_SFTP_STEP_TIMEOUT,
        channel.request_subsystem(true, "sftp"),
    )
    .await
    {
        Ok(Ok(())) => {}
        result => {
            // A blocked sender also needs a finite deadline. Keep ownership
            // until an explicit close has been attempted; raw Channel drop
            // alone does not release the server-side channel.
            let _ = tokio::time::timeout(SSH_SFTP_STEP_TIMEOUT, channel.close()).await;
            let detail = match result {
                Ok(Err(error)) => error.to_string(),
                _ => "could not send the subsystem request within 10s".to_string(),
            };
            return Err((SftpOpenStage::Subsystem, detail));
        }
    }
    let granted = match tokio::time::timeout(SSH_SFTP_STEP_TIMEOUT, async {
        loop {
            match channel.wait().await {
                Some(russh::ChannelMsg::Success) => break true,
                // Failure reply, channel EOF, anything terminal: not granted.
                Some(russh::ChannelMsg::Failure) | None => break false,
                // WindowAdjust and friends: keep waiting for the reply.
                _ => {}
            }
        }
    })
    .await
    {
        Ok(g) => g,
        Err(_) => {
            // Explicit close: dropping a russh Channel without close leaves
            // the server-side channel open until the connection dies, and
            // repeated SFTP retries then pile up against MaxSessions.
            let _ = tokio::time::timeout(SSH_SFTP_STEP_TIMEOUT, channel.close()).await;
            return Err((
                SftpOpenStage::Subsystem,
                "no reply to the subsystem request within 10s".into(),
            ));
        }
    };
    if !granted {
        let _ = tokio::time::timeout(SSH_SFTP_STEP_TIMEOUT, channel.close()).await;
        return Err((
            SftpOpenStage::Subsystem,
            "the server rejected the \"sftp\" subsystem request".into(),
        ));
    }
    let stream = channel.into_stream();
    // russh-sftp 2.3 bounds init and optional limits discovery separately by
    // its default 10s request timeout. ChannelStream owns close-on-drop.
    russh_sftp::client::SftpSession::new(stream)
        .await
        .map(Arc::new)
        .map_err(|e| (SftpOpenStage::Handshake, format!("{e}")))
}

fn sftp_open_message(stage: SftpOpenStage, detail: &str) -> String {
    match stage {
        SftpOpenStage::Channel => format!(
            "SFTP channel refused or unavailable (a server channel limit such as MaxSessions, or a dropped connection): {detail}"
        ),
        SftpOpenStage::Subsystem => {
            format!("SFTP subsystem not enabled on the server: {detail}")
        }
        SftpOpenStage::Handshake => format!("SFTP handshake failed: {detail}"),
    }
}

async fn open_sftp_channel(
    handle: &russh::client::Handle<SshHandler>,
) -> Option<Arc<russh_sftp::client::SftpSession>> {
    open_sftp_channel_classified(handle).await.ok()
}

/// Issue #29: the SFTP channels are opened once at connect; when the server
/// had no SFTP subsystem then, `None` was cached forever and only an SSH
/// reconnect could recover. ensure_sftp rebuilds the panel channel on demand:
/// the open runs OUTSIDE the session-map lock (channel setup awaits the
/// server), and the result is stored only when the session is still the same
/// generation (Arc::ptr_eq on the handle) and still channel-less — a
/// concurrent ensure that lost the race drops its channel (closed by Drop).
async fn ensure_sftp(
    state: &SessionMap,
    tab_id: &str,
) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
    let handle = {
        let map = state.lock();
        match map.get(tab_id) {
            Some(SessionType::Ssh(s)) => match &s.sftp {
                Some(existing) => return Ok(existing.clone()),
                None => Arc::clone(&s.handle),
            },
            _ => return Err("SFTP not available (no SSH session)".into()),
        }
    };
    let opened = open_sftp_channel_classified(&handle).await;
    let mut map = state.lock();
    match map.get_mut(tab_id) {
        Some(SessionType::Ssh(s)) => {
            if !Arc::ptr_eq(&s.handle, &handle) {
                return Err("SFTP not available (session replaced)".into());
            }
            match opened {
                Ok(new_channel) => match &s.sftp {
                    Some(existing) => Ok(existing.clone()),
                    None => {
                        s.sftp = Some(new_channel.clone());
                        Ok(new_channel)
                    }
                },
                Err((stage, detail)) => Err(sftp_open_message(stage, &detail)),
            }
        }
        _ => Err("SFTP not available (session closed)".into()),
    }
}

/// B-P2-08: only a CHANNEL-stage refusal (server channel limit, e.g. a low
/// MaxSessions) justifies sharing the panel channel; a subsystem or handshake
/// failure would fail the panel channel identically.
fn transfer_shares_panel_on(stage: SftpOpenStage) -> bool {
    stage == SftpOpenStage::Channel
}

/// The transfer channel gets the same on-demand rebuild, plus the B-P2-08
/// fallback: a low MaxSessions refuses the second channel (Channel stage
/// only — a subsystem/handshake failure would fail the panel channel
/// identically), and SFTP multiplexes requests by id, so the transfer can
/// share the panel channel instead of failing.
async fn ensure_sftp_transfer(
    state: &SessionMap,
    tab_id: &str,
) -> Result<(Arc<russh_sftp::client::SftpSession>, TransferCancels), String> {
    enum Opened {
        Ready(Arc<russh_sftp::client::SftpSession>),
        Refused(String),
        Gone,
    }
    let (handle, cancels) = {
        let map = state.lock();
        match map.get(tab_id) {
            Some(SessionType::Ssh(s)) => match &s.sftp_transfer {
                Some(existing) => return Ok((existing.clone(), s.transfer_cancels.clone())),
                None => (Arc::clone(&s.handle), s.transfer_cancels.clone()),
            },
            _ => return Err("SFTP transfer not available (no SSH session)".into()),
        }
    };
    let opened = open_sftp_channel_classified(&handle).await;
    let outcome = {
        let mut map = state.lock();
        match map.get_mut(tab_id) {
            Some(SessionType::Ssh(s)) => {
                if !Arc::ptr_eq(&s.handle, &handle) {
                    Opened::Gone
                } else {
                    match opened {
                        Ok(new_channel) => {
                            let chosen = match &s.sftp_transfer {
                                Some(existing) => existing.clone(),
                                None => {
                                    s.sftp_transfer = Some(new_channel.clone());
                                    new_channel
                                }
                            };
                            Opened::Ready(chosen)
                        }
                        Err((stage, detail)) => {
                            if transfer_shares_panel_on(stage) {
                                Opened::Refused(sftp_open_message(stage, &detail))
                            } else {
                                return Err(sftp_open_message(stage, &detail));
                            }
                        }
                    }
                }
            }
            _ => Opened::Gone,
        }
    };
    match outcome {
        Opened::Ready(sftp) => Ok((sftp, cancels)),
        Opened::Gone => Err("SFTP transfer not available (session replaced)".into()),
        Opened::Refused(transfer_err) => {
            // The lock is released: ensure_sftp re-locks internally.
            match ensure_sftp(state, tab_id).await {
                Ok(shared) => {
                    // Re-validate under a fresh lock: the session may have
                    // been replaced while ensure_sftp awaited. The shared
                    // channel must be the CURRENT session's panel channel,
                    // and the cancel map must come from that same session —
                    // the `cancels` captured above belongs to the generation
                    // that opened the (refused) transfer attempt.
                    let map = state.lock();
                    match map.get(tab_id) {
                        Some(SessionType::Ssh(s))
                            if s.sftp.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, &shared)) =>
                        {
                            Ok((shared, s.transfer_cancels.clone()))
                        }
                        _ => Err(transfer_err),
                    }
                }
                Err(_) => Err(transfer_err),
            }
        }
    }
}

use crate::sftp_panel_ops::{
    dir_read_outcome_payload, mutation_outcome_payload, run_sftp_op_with_rebuild, SftpOpFailure,
    SftpOpKind, SftpOpOutcome,
};

/// Evict the dead channel from the session's caches, guarded by identity
/// (a reconnect may already have replaced the session — only the channel
/// that proved dead may be evicted). The next ensure_* reopens on demand.
fn forget_dead_sftp_channel(
    state: &SessionMap,
    tab_id: &str,
    dead: &Arc<russh_sftp::client::SftpSession>,
) {
    if let Some(SessionType::Ssh(s)) = state.lock().get_mut(tab_id) {
        if s.sftp.as_ref().is_some_and(|c| Arc::ptr_eq(c, dead)) {
            s.sftp = None;
        }
        if s.sftp_transfer
            .as_ref()
            .is_some_and(|c| Arc::ptr_eq(c, dead))
        {
            s.sftp_transfer = None;
        }
    }
}

/// Panel-channel ops split into idempotent reads (`sftp_open` / `sftp_readdir`)
/// and non-idempotent mutations (`sftp_mkdir` / `sftp_rename` / `sftp_remove`).
/// Reads replay once on a rebuilt channel; mutations only retry when
/// `provably_unsent` proves no bytes entered the stream, otherwise returning
/// `SftpOpOutcome::Uncertain`.
async fn panel_sftp_op<T, F, Fut>(
    state: &SessionMap,
    tab_id: &str,
    kind: SftpOpKind,
    op_name: &str,
    op: F,
) -> SftpOpOutcome<T>
where
    F: Fn(Arc<russh_sftp::client::SftpSession>) -> Fut,
    Fut: std::future::Future<Output = Result<T, SftpOpFailure>>,
{
    let cached = match ensure_sftp(state, tab_id).await {
        Ok(s) => s,
        Err(m) => return SftpOpOutcome::NoChannel(m),
    };
    run_sftp_op_with_rebuild(
        kind,
        op_name,
        cached,
        |dead| forget_dead_sftp_channel(state, tab_id, dead),
        || ensure_sftp(state, tab_id),
        op,
    )
    .await
}

async fn panel_sftp_read<T, F, Fut>(
    state: &SessionMap,
    tab_id: &str,
    op_name: &str,
    op: F,
) -> SftpOpOutcome<T>
where
    F: Fn(Arc<russh_sftp::client::SftpSession>) -> Fut,
    Fut: std::future::Future<Output = Result<T, SftpOpFailure>>,
{
    panel_sftp_op(state, tab_id, SftpOpKind::Read, op_name, op).await
}

async fn panel_sftp_mutate<F, Fut>(
    state: &SessionMap,
    tab_id: &str,
    op_name: &str,
    op: F,
) -> SftpOpOutcome<()>
where
    F: Fn(Arc<russh_sftp::client::SftpSession>) -> Fut,
    Fut: std::future::Future<Output = Result<(), SftpOpFailure>>,
{
    panel_sftp_op(state, tab_id, SftpOpKind::Mutate, op_name, op).await
}

fn panel_mutation_outcome_json(
    app: &AppHandle,
    tab_id: &str,
    outcome: SftpOpOutcome<()>,
) -> Result<Value, String> {
    let (emit_rebuilt, payload) = mutation_outcome_payload(outcome)?;
    emit_sftp_channel_rebuilt(app, tab_id, emit_rebuilt);
    Ok(payload)
}

/// Event-driven cancellation signal for SFTP transfers: wakes `select!` awaits
/// immediately without registering a 200ms sleep timer on every chunk.
#[derive(Debug)]
pub(crate) struct CancelSignal {
    flag: std::sync::atomic::AtomicBool,
    notify: tokio::sync::Notify,
}

impl CancelSignal {
    fn new() -> Self {
        Self {
            flag: std::sync::atomic::AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn cancel(&self) {
        self.flag.store(true, std::sync::atomic::Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.flag.load(std::sync::atomic::Ordering::Acquire)
    }

    async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

/// Minimum cadence for `sftp-progress` IPC events during high-speed transfers.
/// First chunk and final completion byte count are always delivered promptly.
const SFTP_PROGRESS_INTERVAL: std::time::Duration = std::time::Duration::from_millis(50);

struct ProgressThrottle {
    interval: std::time::Duration,
    last_emit: Option<std::time::Instant>,
    last_bytes: u64,
}

impl ProgressThrottle {
    fn new(interval: std::time::Duration) -> Self {
        Self {
            interval,
            last_emit: None,
            last_bytes: 0,
        }
    }

    fn should_emit(&mut self, transferred: u64, total: u64, now: std::time::Instant) -> bool {
        let is_final = total > 0 && transferred == total;
        let due = match self.last_emit {
            None => true,
            Some(prev) => now.saturating_duration_since(prev) >= self.interval,
        };
        if (due || is_final) && (self.last_emit.is_none() || transferred != self.last_bytes) {
            self.last_emit = Some(now);
            self.last_bytes = transferred;
            true
        } else {
            false
        }
    }

    fn needs_final_emit(&self, transferred: u64) -> bool {
        self.last_emit.is_none() || self.last_bytes != transferred
    }
}

pub(crate) type TransferCancels = Arc<Mutex<HashMap<String, Arc<CancelSignal>>>>;

/// Own one registration from before channel preparation until file cleanup.
/// Pointer-checked cleanup cannot remove a successor operation with the same id.
#[derive(Debug)]
struct TransferRegistration {
    cancels: TransferCancels,
    key: String,
    cancelled: Arc<CancelSignal>,
}

impl TransferRegistration {
    fn new(cancels: TransferCancels, key: String) -> Result<Self, String> {
        let cancelled = Arc::new(CancelSignal::new());
        {
            let mut map = cancels.lock();
            if map.contains_key(&key) {
                return Err("Transfer already registered".to_string());
            }
            map.insert(key.clone(), cancelled.clone());
        }
        Ok(Self {
            cancels,
            key,
            cancelled,
        })
    }

    fn check(&self) -> Result<(), String> {
        if self.cancelled.is_cancelled() {
            return Err("Transfer cancelled".to_string());
        }
        Ok(())
    }

    fn check_registry(&self, current: &TransferCancels) -> Result<(), String> {
        self.check()?;
        if !Arc::ptr_eq(&self.cancels, current) {
            return Err("SFTP transfer not available (session replaced)".to_string());
        }
        Ok(())
    }

    async fn prepare<T, F>(&self, preparation: F) -> Result<T, String>
    where
        F: std::future::Future<Output = Result<T, String>>,
    {
        self.check()?;
        // Channel setup owns a raw russh Channel until subsystem acceptance.
        // It must reach its bounded success/failure cleanup rather than being
        // dropped by cancellation while that channel still needs explicit close.
        let result = preparation.await;
        self.check()?;
        result
    }
}

impl Drop for TransferRegistration {
    fn drop(&mut self) {
        let mut map = self.cancels.lock();
        if map
            .get(&self.key)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.cancelled))
        {
            map.remove(&self.key);
        }
    }
}

fn transfer_registry(state: &SessionMap, tab_id: &str) -> Result<TransferCancels, String> {
    match state.lock().get(tab_id) {
        Some(SessionType::Ssh(session)) => Ok(session.transfer_cancels.clone()),
        _ => Err("SFTP transfer not available (no SSH session)".to_string()),
    }
}

async fn register_and_prepare_transfer<T, F>(
    cancels: TransferCancels,
    key: String,
    preparation: F,
) -> Result<(T, TransferRegistration), String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    let registration = TransferRegistration::new(cancels, key)?;
    let result = registration.prepare(preparation).await?;
    Ok((result, registration))
}

fn cancel_registered_transfer(cancels: &TransferCancels, key: &str) -> bool {
    if let Some(signal) = cancels.lock().get(key) {
        signal.cancel();
        true
    } else {
        false
    }
}

/// Transfer init with one rebuild on mid-session channel death (4a): when
/// the init proves the cached channel died, evict it, rebuild once via
/// ensure_sftp_transfer and retry the init on the fresh channel — no byte
/// has moved at init, so the retry cannot duplicate transfer state. The
/// registration stays with its original SSH generation. A channel rebuild
/// must not retarget the operation onto a replacement SSH session.
async fn transfer_init_with_rebuild<T, F, Fut>(
    app: &AppHandle,
    state: &SessionMap,
    tab_id: &str,
    registration: &TransferRegistration,
    sftp: Arc<russh_sftp::client::SftpSession>,
    init: F,
) -> Result<
    (
        Arc<russh_sftp::client::SftpSession>,
        Result<T, SftpOpFailure>,
    ),
    String,
>
where
    F: Fn(Arc<russh_sftp::client::SftpSession>) -> Fut,
    Fut: std::future::Future<Output = Result<T, SftpOpFailure>>,
{
    registration.check()?;
    let first = init(sftp.clone()).await;
    match &first {
        Err(e) if e.channel_dead => {}
        _ => return Ok((sftp, first)),
    }
    registration.check()?;
    forget_dead_sftp_channel(state, tab_id, &sftp);
    match registration
        .prepare(ensure_sftp_transfer(state, tab_id))
        .await
    {
        Ok((rebuilt, rebuilt_cancels)) => {
            registration.check_registry(&rebuilt_cancels)?;
            let retry = init(rebuilt.clone()).await;
            if retry.is_ok() {
                let _ = app.emit("sftp-channel-rebuilt", json!({ "tabId": tab_id }));
            }
            Ok((rebuilt, retry))
        }
        Err(m) => Err(m),
    }
}

/// Fields of `username`'s /etc/passwd entry after the username itself:
/// [password, uid, gid, gecos, home, shell].
fn passwd_entry_fields<'a>(passwd: &'a str, username: &str) -> Option<Vec<&'a str>> {
    let prefix = format!("{}:", username);
    passwd
        .lines()
        .find_map(|l| l.strip_prefix(&prefix))
        .map(|rest| rest.split(':').collect())
}

/// Login shell of `username` from /etc/passwd contents (last field of the entry).
fn passwd_login_shell(passwd: &str, username: &str) -> Option<String> {
    passwd_entry_fields(passwd, username).and_then(|f| f.last().map(|s| s.trim().to_string()))
}

/// Directory permissions for the generated wrapper: only the SSH user may
/// list or traverse it. Other users on a multi-user host must not read the
/// wrapper (it reveals the user's startup files) nor replace it.
fn cwd_wrapper_dir_attributes() -> russh_sftp::protocol::FileAttributes {
    russh_sftp::protocol::FileAttributes {
        permissions: Some(0o700),
        ..russh_sftp::protocol::FileAttributes::empty()
    }
}

/// File permissions for the generated wrapper: owner read/write only. The
/// EXCLUDE create flag (see cwd_wrapper_write_flags) makes the mode apply
/// atomically instead of following a pre-existing entry.
///
/// Start from `empty()`: it has every attribute unset, so the request carries
/// only the permissions flag. `Default` is the SFTP reply placeholder with
/// size/uid/gid/atime/mtime all set to zero, and OpenSSH's setstat rejects a
/// directory truncate or an uid/gid change from a non-root user.
fn cwd_wrapper_file_attributes() -> russh_sftp::protocol::FileAttributes {
    russh_sftp::protocol::FileAttributes {
        permissions: Some(0o600),
        ..russh_sftp::protocol::FileAttributes::empty()
    }
}

fn cwd_wrapper_write_flags() -> russh_sftp::protocol::OpenFlags {
    russh_sftp::protocol::OpenFlags::WRITE
        | russh_sftp::protocol::OpenFlags::CREATE
        | russh_sftp::protocol::OpenFlags::EXCLUDE
}

/// Write one wrapper file into the fresh private directory. EXCLUDE refuses to
/// follow or replace an existing path: a collision means the unguessable
/// directory was raced, and the caller removes the whole directory.
async fn sftp_write_private_file(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
    data: &[u8],
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let mut file = sftp
        .open_with_flags_and_attributes(
            path,
            cwd_wrapper_write_flags(),
            cwd_wrapper_file_attributes(),
        )
        .await
        .map_err(|e| format!("open {}: {e}", path))?;
    file.write_all(data)
        .await
        .map_err(|e| format!("write {}: {e}", path))?;
    // write_all only queues the packet; shutdown drains the write acks and
    // closes the handle. The exec request travels on another channel, so the
    // rc file must be acknowledged by the server before the shell can start.
    file.shutdown()
        .await
        .map_err(|e| format!("close {}: {e}", path))?;
    Ok(())
}

/// Detect user's login shell by reading /etc/passwd via SFTP
async fn detect_shell(sftp: &russh_sftp::client::SftpSession, username: &str) -> Option<String> {
    let content = sftp.read("/etc/passwd").await.ok()?;
    passwd_login_shell(&String::from_utf8_lossy(&content), username)
}

const MAX_SSH_START_DIR_BYTES: usize = 4096;

/// Validate an optional remote starting directory for SSH reconnect restore.
/// Accepts only absolute POSIX paths free of C0/DEL/C1 control characters and
/// within the byte length bound; everything else returns None so the remote
/// shell stays in its default home directory.
fn sanitize_ssh_start_dir(raw: Option<&str>) -> Option<&str> {
    let dir = raw?;
    if dir.is_empty() || dir.len() > MAX_SSH_START_DIR_BYTES || !dir.starts_with('/') {
        return None;
    }
    if dir.chars().any(char::is_control) {
        return None;
    }
    Some(dir)
}

/// Escape an arbitrary string as one literal POSIX single-quoted word.
/// Every embedded single quote is encoded as `'\''`; inside single quotes no
/// other character is expanded or interpreted by bash or zsh.
fn shell_single_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// True only when the remote shell actually launched with the RC wrapper
/// carrying a validated startDir (and did not degrade to a plain shell).
fn ssh_start_dir_applied(
    follow_cwd: bool,
    start_dir: Option<&str>,
    wrapper_deployed: bool,
    wrapper_rejected: bool,
) -> bool {
    follow_cwd
        && sanitize_ssh_start_dir(start_dir).is_some()
        && wrapper_deployed
        && !wrapper_rejected
}

/// Generate the followCwd RC wrapper files (pure function, unit-testable).
/// Returns (file list [(remote path, content)], exec command); None for non-bash/zsh shells.
/// The _zt_cwd printf escapes each literal % in $PWD to %25 so the reader's
/// %XX decoding stays lossless for directories like /data/v2%20final.
///
/// Both shells keep their files in one fresh private directory
/// (`/tmp/.zterm-<stamp>`), created by the caller with 0700: /tmp is
/// world-writable, so a predictable or directly-created rc path could be
/// symlinked or replaced by another local user. Using a two-level directory
/// `/tmp/.zterm-<stamp>/w` ensures the outer directory is locked to 0700
/// before the inner `ZDOTDIR` / rc directory is created, eliminating the 1-RTT
/// `umask 002/000` window where another local user could plant `.zshenv.zwc`
/// or sibling startup files inside `ZDOTDIR`.
fn cwd_wrapper_files(
    shell: &str,
    stamp: &str,
    start_dir: Option<&str>,
) -> Option<(Vec<(String, Vec<u8>)>, String)> {
    if stamp.is_empty()
        || !stamp
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let outer = format!("/tmp/.zterm-{}", stamp);
    let dir = format!("{}/w", outer);
    let safe_start_dir = sanitize_ssh_start_dir(start_dir);
    if shell.ends_with("/bash") {
        let rc_path = format!("{}/rc", dir);
        // bash --rcfile starts a NON-login interactive shell: it reads neither
        // /etc/profile (RHEL/CentOS keep their PATH setup in /etc/profile.d/*.sh,
        // sourced from there) nor the user's login profile / ~/.bashrc. Remove
        // the temporary rcfile and private directories first (symmetric with
        // zsh; GNU bash reads --rcfile into memory before executing line 1), so
        // slow or early-exiting profiles neither leak temp files nor trigger a
        // false post-start residue alert. Source /etc/profile next, then use
        // if/elif to source only the first existing user login profile (matching
        // bash login semantics: a non-zero exit status from ~/.bash_profile must
        // not fall through to ~/.bash_login or ~/.profile), with ~/.bashrc as
        // the final fallback when no login profile exists.
        //
        // When a validated reconnect startDir is provided, run `builtin cd --
        // '<dir>' 2>/dev/null || :` after profile/rc loading so user `cd`
        // aliases/functions are bypassed and `set -e` cannot abort startup or
        // leave a non-zero exit status; if the directory was deleted or lacks
        // permission, `cd` fails silently and the first PROMPT_COMMAND OSC 7
        // reports $HOME.
        let start_dir_cmd = match safe_start_dir {
            Some(target) => format!(
                "builtin cd -- {} 2>/dev/null || :\n",
                shell_single_quote(target)
            ),
            None => String::new(),
        };
        let rc = format!(
            concat!(
                "rm -f {rc_path}\n",
                "rmdir {dir} {outer} 2>/dev/null || :\n",
                "[ -f /etc/profile ] && . /etc/profile\n",
                "if [ -f ~/.bash_profile ]; then . ~/.bash_profile\n",
                "elif [ -f ~/.bash_login ]; then . ~/.bash_login\n",
                "elif [ -f ~/.profile ]; then . ~/.profile\n",
                "elif [ -f ~/.bashrc ]; then . ~/.bashrc\n",
                "fi\n",
                "_zt_cwd() {{ printf '\\033]7;file://%s%s\\033\\\\' \"$HOSTNAME\" \"${{PWD//\\%/%25}}\"; }}\n",
                "PROMPT_COMMAND=\"_zt_cwd;${{PROMPT_COMMAND}}\"\n",
                "export COLORTERM=truecolor\n",
                "{start_dir_cmd}",
            ),
            rc_path = rc_path,
            dir = dir,
            outer = outer,
            start_dir_cmd = start_dir_cmd,
        );
        Some((
            vec![(rc_path.clone(), rc.into_bytes())],
            format!("exec bash --rcfile {} -i", rc_path),
        ))
    } else if shell.ends_with("/zsh") {
        // Single-file .zshenv bootstrap: unset ZDOTDIR and remove the temporary
        // wrapper immediately before any user startup file runs. Leaving
        // ZDOTDIR pointed at /tmp across .zprofile/.zshrc/.zlogin breaks users
        // who set a custom ZDOTDIR in ~/.zshenv, causes compinit to write
        // .zcompdump into /tmp (failing rmdir and leaking the directory), and
        // makes macOS /etc/zshrc or frameworks like prezto/zim derive HISTFILE
        // inside /tmp. Unsetting ZDOTDIR up front lets zsh natively read
        // .zprofile, .zshrc, .zlogin, and .zlogout from $HOME (or the user's
        // own ZDOTDIR) and prevents child processes (tmux, screen, etc.) from
        // inheriting /tmp.
        //
        // Conditional /etc/zshenv preservation (issue #75): hosts with XDG-style
        // `export ZDOTDIR="${ZDOTDIR:-$HOME/.config/zsh}"` in /etc/zshenv (or
        // PAM environment) set ZDOTDIR in the outer `zsh -c` shell before exec.
        // Capture that non-empty outer ZDOTDIR into `_ZT_ORIG_ZDOTDIR` so our
        // wrapper can still unset the temporary `/tmp` ZDOTDIR on line 1, clear
        // `_ZT_ORIG_ZDOTDIR` before forwarding `~/.zshenv`, and restore the
        // outer ZDOTDIR (plus source `"$ZDOTDIR/.zshenv"` when distinct from
        // `$HOME` after trailing-slash normalization) if `~/.zshenv` did not
        // set ZDOTDIR itself. Guard each dot-source with `|| :` so a user
        // dotfile ending with a non-zero status never aborts restoration or
        // kills the shell under `setopt ERR_EXIT` / `ERR_RETURN`. Because
        // OpenSSH `exec` launches an outer `zsh -c`, a host with both a
        // conditional `/etc/zshenv` and a pre-existing `~/.zshenv` that leaves
        // `ZDOTDIR` unset will source `~/.zshenv` before falling back to
        // `$ZDOTDIR/.zshenv` (unavoidable without knowing which file set the
        // outer `ZDOTDIR`). Hosts whose /etc/zshenv unconditionally overwrites
        // ZDOTDIR bypass this file altogether and are detected and cleaned up
        // by `CwdWrapperVerifier`.
        //
        // Register _zt_cwd on both precmd_functions and chpwd_functions (plus
        // COLORTERM) under an interactive guard before forwarding ~/.zshenv so
        // user startup files (and any custom ZDOTDIR they configure) already see
        // them. Also registering on chpwd_functions keeps directory tracking
        // working across `cd` even if ~/.zshrc overwrites precmd_functions=(...)
        // wholesale; normal shells emit one extra OSC 7 per `cd`, which the
        // Rust OSC 7 parser deduplicates by value.
        //
        // When a validated reconnect startDir is provided, execute `builtin cd
        // -- '<dir>' 2>/dev/null || _zt_cwd` directly inside the interactive
        // branch after registering _zt_cwd (never inside precmd, so a user's
        // ~/.zshrc overwriting precmd_functions cannot drop the restore).
        // Keeping `builtin` unquoted preserves zsh's precommand modifier (which
        // bypasses `cd` aliases/functions while still running chpwd_functions),
        // and `|| _zt_cwd` prevents ERR_EXIT from aborting ~/.zshenv forwarding
        // while still emitting $HOME via OSC 7 when startDir is missing and
        // ~/.zshrc overwrites precmd_functions.
        let start_dir_cmd = match safe_start_dir {
            Some(target) => format!(
                "  builtin cd -- {} 2>/dev/null || _zt_cwd\n",
                shell_single_quote(target)
            ),
            None => String::new(),
        };
        let zshenv = format!(
            concat!(
                "[ \"$ZDOTDIR\" = \"{dir}\" ] && unset ZDOTDIR\n",
                "rm -f {dir}/.zshenv\n",
                "rmdir {dir} {outer} 2>/dev/null || :\n",
                "if [[ -o interactive ]]; then\n",
                "  _zt_cwd() {{ printf '\\033]7;file://%s%s\\033\\\\' \"$HOSTNAME\" \"${{PWD//\\%/%25}}\"; }}\n",
                "  precmd_functions+=(_zt_cwd)\n",
                "  chpwd_functions+=(_zt_cwd)\n",
                "  export COLORTERM=truecolor\n",
                "{start_dir_cmd}",
                "fi\n",
                "if [ -n \"${{_ZT_ORIG_ZDOTDIR:-}}\" ] && [ \"$_ZT_ORIG_ZDOTDIR\" != \"{dir}\" ]; then\n",
                "  _zt_orig=\"$_ZT_ORIG_ZDOTDIR\"\n",
                "  unset _ZT_ORIG_ZDOTDIR\n",
                "  if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi\n",
                "  if [ -z \"${{ZDOTDIR:-}}\" ]; then\n",
                "    export ZDOTDIR=\"$_zt_orig\"\n",
                "    if [ \"${{ZDOTDIR%/}}\" != \"${{HOME%/}}\" ] && [ -f \"$ZDOTDIR/.zshenv\" ]; then . \"$ZDOTDIR/.zshenv\" || :; fi\n",
                "  fi\n",
                "  unset _zt_orig\n",
                "else\n",
                "  unset _ZT_ORIG_ZDOTDIR\n",
                "  if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi\n",
                "fi\n",
            ),
            dir = dir,
            outer = outer,
            start_dir_cmd = start_dir_cmd,
        );
        let exec = format!(
            "if [ -n \"${{ZDOTDIR:-}}\" ]; then exec env _ZT_ORIG_ZDOTDIR=\"$ZDOTDIR\" ZDOTDIR={dir} zsh -il; else exec env ZDOTDIR={dir} zsh -il; fi",
            dir = dir,
        );
        Some((
            vec![(format!("{}/.zshenv", dir), zshenv.into_bytes())],
            exec,
        ))
    } else {
        None
    }
}

/// Why the followCwd RC wrapper could not be prepared or started. Each
/// variant maps to the one-line reason carried by the
/// sftp-cwd-follow-unavailable event. A confirmed wrapper rejection permits
/// plain-shell fallback; an unknown startup outcome instead ends the attempt.
#[derive(Debug)]
enum CwdFollowUnavailable {
    /// No SFTP channel survived establishment — nothing to upload through.
    NoSftpChannel,
    /// /etc/passwd unreadable or the user has no entry in it.
    ShellUndetected,
    /// Login shell is neither bash nor zsh — no wrapper exists for it.
    /// Carries the detected shell path (the caller exempts fish: its native
    /// OSC 1337 reporting keeps follow working on the plain shell).
    ShellUnsupported(String),
    /// A wrapper startup file could not be written over SFTP.
    WrapperUploadFailed,
    /// Wrapper preparation exceeded its sub-deadline.
    PrepTimedOut,
    /// The wrapped shell could not be started over the exec channel; the
    /// session falls back to a plain shell request on the same channel.
    WrapperStartFailed,
    /// The deployed wrapper stayed on disk after shell startup (e.g., system
    /// /etc/zshenv unconditionally overwrote ZDOTDIR) and was cleaned up over SFTP.
    WrapperNotLoaded,
}

impl CwdFollowUnavailable {
    /// Short user-facing reason, shown verbatim in the renderer toast.
    fn reason(&self) -> &'static str {
        match self {
            Self::NoSftpChannel => "SFTP 通道不可用",
            Self::ShellUndetected => "无法识别远程 shell",
            Self::ShellUnsupported(_) => "当前 Shell 暂不支持目录跟随",
            Self::WrapperUploadFailed => "目录跟随组件部署失败",
            Self::PrepTimedOut => "目录跟随组件准备超时",
            Self::WrapperStartFailed => "目录跟随组件启动失败",
            Self::WrapperNotLoaded => "目录跟随组件未被远程 Shell 加载",
        }
    }
}

fn emit_cwd_follow_unavailable(
    app: &AppHandle,
    tab_id: &str,
    renderer_id: &str,
    cause: &CwdFollowUnavailable,
) {
    let _ = app.emit(
        "sftp-cwd-follow-unavailable",
        json!({
            "tabId": tab_id,
            "rendererId": renderer_id,
            "reason": cause.reason(),
        }),
    );
}

/// Remote paths deployed for a followCwd RC wrapper, paired with the SFTP
/// session used to probe or remove them.
struct DeployedWrapperPaths {
    sftp: Arc<russh_sftp::client::SftpSession>,
    /// Directories ordered deepest-first (`[inner, outer]`) for sequential rmdir.
    dirs: Vec<String>,
    files: Vec<String>,
}

impl DeployedWrapperPaths {
    fn new(
        sftp: Arc<russh_sftp::client::SftpSession>,
        dirs: Vec<String>,
        files: Vec<String>,
    ) -> Self {
        Self { sftp, dirs, files }
    }

    fn take_paths(&mut self) -> Self {
        Self {
            sftp: Arc::clone(&self.sftp),
            dirs: std::mem::take(&mut self.dirs),
            files: std::mem::take(&mut self.files),
        }
    }
}

impl std::fmt::Debug for DeployedWrapperPaths {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeployedWrapperPaths")
            .field("dirs", &self.dirs)
            .field("files", &self.files)
            .finish()
    }
}

/// Handle to the single bounded cleanup task spawned if `prepare_cwd_wrapper`
/// is dropped mid-flight (cancellation or timeout). Storing the task handle
/// lets `EstablishOutcome::Cancelled` await that same single cleanup before
/// disconnecting instead of launching a duplicate concurrent cleanup.
type WrapperSlot = Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>;

async fn prepare_cwd_wrapper(
    sftp: Arc<russh_sftp::client::SftpSession>,
    username: &str,
    start_dir: Option<&str>,
    slot: WrapperSlot,
) -> Result<CwdWrapper, CwdFollowUnavailable> {
    let shell = detect_shell(&sftp, username)
        .await
        .ok_or(CwdFollowUnavailable::ShellUndetected)?;
    // 256-bit random name instead of pid+clock: /tmp is world-writable, so a
    // predictable path lets another local user pre-create a symlink or a
    // directory with their own rc files (code execution as this user).
    let stamp =
        crate::execution_trust::nonce().map_err(|_| CwdFollowUnavailable::WrapperUploadFailed)?;
    let (files, exec) = cwd_wrapper_files(&shell, &stamp, start_dir)
        .ok_or_else(|| CwdFollowUnavailable::ShellUnsupported(shell.clone()))?;
    let inner_dir = files
        .first()
        .and_then(|(path, _)| path.rsplit_once('/').map(|(parent, _)| parent.to_string()))
        .ok_or(CwdFollowUnavailable::WrapperUploadFailed)?;
    let outer_dir = inner_dir
        .rsplit_once('/')
        .map(|(parent, _)| parent.to_string())
        .ok_or(CwdFollowUnavailable::WrapperUploadFailed)?;
    let file_paths: Vec<String> = files.iter().map(|(path, _)| path.clone()).collect();
    // The guard covers cancellation and timeout: dropping this future before
    // the function returns spawns one bounded cleanup task and publishes its
    // handle into `slot`. It is disarmed once the caller owns the paths or an
    // inline error runs bounded cleanup directly.
    let mut cleanup = CwdWrapperCleanup {
        paths: DeployedWrapperPaths::new(Arc::clone(&sftp), Vec::new(), Vec::new()),
        cleanup_slot: Some(Arc::clone(&slot)),
        active: false,
    };
    // Step 1: atomically create the outer directory under /tmp; EEXIST fails
    // closed if anything already exists there.
    if sftp.create_dir(&outer_dir).await.is_err() {
        return Err(CwdFollowUnavailable::WrapperUploadFailed);
    }
    cleanup.paths.dirs = vec![outer_dir.clone()];
    cleanup.active = true;
    // Step 2: lock the outer directory to 0700 BEFORE creating the inner
    // wrapper directory. Even on hosts with umask 002/000, no non-owner can
    // traverse the locked outer directory once set_metadata succeeds.
    if sftp
        .set_metadata(&outer_dir, cwd_wrapper_dir_attributes())
        .await
        .is_err()
    {
        cleanup_cwd_wrapper(DeployedWrapperPaths::new(
            Arc::clone(&sftp),
            vec![outer_dir],
            Vec::new(),
        ))
        .await;
        cleanup.active = false;
        return Err(CwdFollowUnavailable::WrapperUploadFailed);
    }
    // Step 3: create the inner directory `w` inside the 0700-locked outer
    // directory. Register `inner_dir` in the cleanup guard before awaiting
    // mkdir so cancellation while mkdir is in flight still removes `w` before
    // `outer_dir` (removing a non-existent inner dir is a harmless ENOENT). If
    // another user somehow planted `w` during the 1-RTT window before outer
    // chmod, create_dir fails with EEXIST and aborts; any other planted file in
    // `outer_dir` is ignored because ZDOTDIR/rcfile point only to `inner_dir`.
    let dirs_deepest_first = vec![inner_dir.clone(), outer_dir.clone()];
    cleanup.paths.dirs = dirs_deepest_first.clone();
    if sftp.create_dir(&inner_dir).await.is_err() {
        cleanup_cwd_wrapper(DeployedWrapperPaths::new(
            Arc::clone(&sftp),
            vec![outer_dir],
            Vec::new(),
        ))
        .await;
        cleanup.active = false;
        return Err(CwdFollowUnavailable::WrapperUploadFailed);
    }
    cleanup.paths.files = file_paths.clone();
    if sftp
        .set_metadata(&inner_dir, cwd_wrapper_dir_attributes())
        .await
        .is_err()
    {
        cleanup_cwd_wrapper(DeployedWrapperPaths::new(
            Arc::clone(&sftp),
            dirs_deepest_first,
            Vec::new(),
        ))
        .await;
        cleanup.active = false;
        return Err(CwdFollowUnavailable::WrapperUploadFailed);
    }
    for (path, content) in &files {
        if sftp_write_private_file(&sftp, path, content).await.is_err() {
            // Fail closed: run bounded cleanup to remove any uploaded files
            // and both directories, then degrade to a plain shell.
            cleanup_cwd_wrapper(DeployedWrapperPaths::new(
                Arc::clone(&sftp),
                dirs_deepest_first,
                file_paths,
            ))
            .await;
            cleanup.active = false;
            return Err(CwdFollowUnavailable::WrapperUploadFailed);
        }
    }
    // Preparation succeeded: detach the preparation-cancel slot so the wrapper
    // guard owns the deployed paths independently from here on.
    cleanup.cleanup_slot = None;
    Ok(CwdWrapper { exec, cleanup })
}

/// A deployed wrapper plus the guard that removes it until the remote shell
/// takes ownership.
#[derive(Debug)]
struct CwdWrapper {
    exec: String,
    cleanup: CwdWrapperCleanup,
}

impl CwdWrapper {
    #[cfg(test)]
    fn disarm(&mut self) {
        self.cleanup.active = false;
    }

    /// Stop guarding and hand the deployed paths to an explicit cleanup or
    /// post-start residue verifier.
    fn take_cleanup(&mut self) -> DeployedWrapperPaths {
        self.cleanup.active = false;
        self.cleanup.paths.take_paths()
    }
}

/// Removes an abandoned wrapper when prep is cancelled, the future is dropped,
/// or the shell never starts. Cleanup is best effort: the SFTP channel may
/// already be unusable, and it must never delay the fallback to a plain shell.
///
/// Only one case stays uncovered by design: a cancel before the server's outer
/// mkdir reply can leave a directory this process never learned about. Once
/// shell startup succeeds, `CwdWrapperVerifier` covers both wrappers bypassed
/// by remote startup files (e.g., unconditional ZDOTDIR in /etc/zshenv) and
/// shells killed or closed before sourcing their rc.
struct CwdWrapperCleanup {
    paths: DeployedWrapperPaths,
    cleanup_slot: Option<WrapperSlot>,
    active: bool,
}

impl std::fmt::Debug for CwdWrapperCleanup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CwdWrapperCleanup")
            .field("paths", &self.paths)
            .field("active", &self.active)
            .finish()
    }
}

impl Drop for CwdWrapperCleanup {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let handle = spawn_cwd_wrapper_cleanup(self.paths.take_paths());
        if let Some(slot) = self.cleanup_slot.take() {
            *slot.lock() = handle;
        }
    }
}

/// Detached cleanup after a confirmed exec rejection. The fallback shell keeps
/// running, so remote file removal must not gate it.
fn discard_cwd_wrapper(wrapper: &mut Option<CwdWrapper>) {
    if let Some(mut deployed) = wrapper.take() {
        spawn_cwd_wrapper_cleanup(deployed.take_cleanup());
    }
}

/// Bounded cleanup before the session is closed (shell start failed, so the rc
/// never sources and the wrapper would otherwise stay on the host).
async fn discard_cwd_wrapper_awaited(wrapper: &mut Option<CwdWrapper>) {
    if let Some(mut deployed) = wrapper.take() {
        cleanup_cwd_wrapper(deployed.take_cleanup()).await;
    }
}

/// Settle the deployed wrapper once the shell-start outcome is known.
///
/// A running shell's deployed paths are returned (with the drop guard disarmed)
/// for post-start residue verification, a rejected exec is discarded while the
/// fallback shell keeps running, and a failed start is cleaned up before the
/// session closes. A confirmed rejection with a failed start takes the awaited
/// path, because no shell survives to wait on it.
async fn settle_cwd_wrapper(
    wrapper: &mut Option<CwdWrapper>,
    rejected: bool,
    started: bool,
) -> Option<DeployedWrapperPaths> {
    if !started {
        discard_cwd_wrapper_awaited(wrapper).await;
        None
    } else if rejected {
        discard_cwd_wrapper(wrapper);
        None
    } else {
        wrapper.take().map(|mut deployed| deployed.take_cleanup())
    }
}

/// Cleanup budget used at the 60s verification deadline while the session is
/// still alive (no teardown waits on it), giving slow SFTP hosts enough room
/// to finish `remove_file` plus both nested `rmdir` calls.
const SSH_CWD_WRAPPER_DEADLINE_CLEANUP_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(10);

async fn cleanup_cwd_wrapper_with_timeout(
    paths: DeployedWrapperPaths,
    timeout: std::time::Duration,
) {
    let DeployedWrapperPaths { sftp, dirs, files } = paths;
    let _ = tokio::time::timeout(timeout, async move {
        // Remove the files concurrently, then remove each directory deepest-first.
        let mut removals = tokio::task::JoinSet::new();
        for path in files {
            let sftp = Arc::clone(&sftp);
            removals.spawn(async move {
                let _ = sftp.remove_file(path).await;
            });
        }
        while removals.join_next().await.is_some() {}
        for dir in dirs {
            let _ = sftp.remove_dir(dir).await;
        }
    })
    .await;
}

/// Remove a wrapper the shell never consumed. Callers either await it
/// (bounded to 1s) before closing the SFTP channel or let it run detached.
async fn cleanup_cwd_wrapper(paths: DeployedWrapperPaths) {
    cleanup_cwd_wrapper_with_timeout(paths, SSH_SHELL_CLEANUP_TIMEOUT).await;
}

/// Start a detached cleanup when a runtime is available. Without one (process
/// teardown) the paths are skipped silently.
fn spawn_cwd_wrapper_cleanup(paths: DeployedWrapperPaths) -> Option<tokio::task::JoinHandle<()>> {
    let runtime = tokio::runtime::Handle::try_current().ok()?;
    Some(runtime.spawn(cleanup_cwd_wrapper(paths)))
}

/// Polling interval after shell startup while checking whether the remote shell
/// consumed and self-deleted its followCwd wrapper. Both bash and zsh wrappers
/// remove their own files on lines 1-2 before loading user profiles, while
/// slow-starting remote shells (heavy `/etc/zshenv`, NFS/autofs, or high load)
/// may need more than one interval before reaching the wrapper.
const SSH_CWD_WRAPPER_VERIFY_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

/// Maximum window after shell startup before lingering followCwd wrapper files
/// are treated as bypassed, cleaned up over SFTP, and reported to the user.
const SSH_CWD_WRAPPER_VERIFY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Polling schedule for post-start wrapper verification. Grouping `interval`,
/// `timeout`, and `probe_timeout` into a named struct prevents argument-order swaps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WrapperVerifyTiming {
    interval: std::time::Duration,
    timeout: std::time::Duration,
    probe_timeout: std::time::Duration,
}

const SSH_CWD_WRAPPER_VERIFY_TIMING: WrapperVerifyTiming = WrapperVerifyTiming {
    interval: SSH_CWD_WRAPPER_VERIFY_INTERVAL,
    timeout: SSH_CWD_WRAPPER_VERIFY_TIMEOUT,
    probe_timeout: SSH_SHELL_CLEANUP_TIMEOUT,
};

#[cfg(test)]
impl WrapperVerifyTiming {
    fn for_test(interval: std::time::Duration, timeout: std::time::Duration) -> Self {
        Self {
            interval,
            timeout,
            probe_timeout: SSH_SHELL_CLEANUP_TIMEOUT,
        }
    }

    fn with_probe_timeout(mut self, probe_timeout: std::time::Duration) -> Self {
        self.probe_timeout = probe_timeout;
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WrapperProbeState {
    Present,
    Absent,
    /// Single lstat probe exceeded the short `probe_timeout` (e.g. slow NFS or
    /// loaded host) without proving the SFTP channel is dead.
    TimedOut,
    /// Non-NoSuchFile SFTP failure or dead/closed channel: stop polling immediately.
    Indeterminate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WrapperLstatErrorKind {
    Absent,
    TimedOut,
    Failed,
}

/// Separate transient request timeouts (`Error::Timeout`) from dead-channel or
/// permission errors during wrapper probing (outer `probe_timeout` normally
/// fires at 1s before `russh-sftp`'s 10s default request timeout). Panel
/// operations keep using `sftp_channel_died` (10s timeout triggers rebuild).
fn classify_wrapper_lstat_error(err: &russh_sftp::client::error::Error) -> WrapperLstatErrorKind {
    match err {
        russh_sftp::client::error::Error::Status(status)
            if status.status_code == russh_sftp::protocol::StatusCode::NoSuchFile =>
        {
            WrapperLstatErrorKind::Absent
        }
        russh_sftp::client::error::Error::Timeout => WrapperLstatErrorKind::TimedOut,
        _ => WrapperLstatErrorKind::Failed,
    }
}

/// Result of checking whether the remote shell consumed its deployed wrapper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WrapperVerifyOutcome {
    /// Every deployed wrapper file returned SFTP NoSuchFile (self-deleted).
    Consumed,
    /// At least one wrapper file remained on disk on a live session with no
    /// observed CWD report; the leftover wrapper was cleaned up over SFTP.
    BypassedAndCleaned,
    /// Probe was inconclusive (SFTP error/timeout, session ending early, or a
    /// valid CWD report already arrived). Confirmed residue is still cleaned up
    /// silently without surfacing a user notification.
    Inconclusive,
}

async fn probe_deployed_wrapper_files(
    paths: &DeployedWrapperPaths,
    probe_timeout: std::time::Duration,
) -> WrapperProbeState {
    if paths.files.is_empty() {
        return WrapperProbeState::Absent;
    }
    let mut saw_error = false;
    let probed = tokio::time::timeout(probe_timeout, async {
        let mut saw_timeout = false;
        for path in &paths.files {
            // Use lstat (symlink_metadata) to avoid following symlinks in /tmp.
            match paths.sftp.symlink_metadata(path.as_str()).await {
                Ok(_) => return WrapperProbeState::Present,
                Err(err) => match classify_wrapper_lstat_error(&err) {
                    WrapperLstatErrorKind::Absent => {}
                    WrapperLstatErrorKind::TimedOut => saw_timeout = true,
                    WrapperLstatErrorKind::Failed => saw_error = true,
                },
            }
        }
        if saw_error {
            WrapperProbeState::Indeterminate
        } else if saw_timeout {
            WrapperProbeState::TimedOut
        } else {
            WrapperProbeState::Absent
        }
    })
    .await;
    match probed {
        Ok(state) => state,
        Err(_) if saw_error => WrapperProbeState::Indeterminate,
        Err(_) => WrapperProbeState::TimedOut,
    }
}

/// Poll at `timing.interval` up to `timing.timeout` (or immediately on early
/// `shutdown_rx`) to check whether the remote shell consumed its deployed
/// followCwd wrapper. Wrapper files remain untouched while polling so
/// slow-starting shells can still source and self-delete them; transient probe
/// timeouts keep polling across the window, dead SFTP channels exit
/// immediately as `Inconclusive`, and unconsumed files are removed over SFTP
/// once `timing.timeout` expires or the session ends.
async fn verify_cwd_wrapper_consumed(
    paths: DeployedWrapperPaths,
    cwd: Arc<Mutex<Option<String>>>,
    disconnected: Arc<AtomicBool>,
    timing: WrapperVerifyTiming,
    shutdown_rx: oneshot::Receiver<()>,
) -> WrapperVerifyOutcome {
    tokio::pin!(shutdown_rx);
    let deadline = tokio::time::Instant::now() + timing.timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let step = if timing.interval.is_zero() {
            remaining
        } else {
            timing.interval.min(remaining)
        };
        let shutdown_triggered = tokio::select! {
            biased;
            _ = &mut shutdown_rx => true,
            () = tokio::time::sleep(step) => false,
        };
        // Every arm returns immediately when `shutdown_triggered` is true, so
        // `&mut shutdown_rx` is never polled again after completion.
        match probe_deployed_wrapper_files(&paths, timing.probe_timeout).await {
            WrapperProbeState::Absent => return WrapperVerifyOutcome::Consumed,
            WrapperProbeState::Indeterminate => return WrapperVerifyOutcome::Inconclusive,
            WrapperProbeState::TimedOut => {
                if shutdown_triggered || disconnected.load(std::sync::atomic::Ordering::Acquire) {
                    cleanup_cwd_wrapper(paths).await;
                    return WrapperVerifyOutcome::Inconclusive;
                }
                if tokio::time::Instant::now() >= deadline {
                    cleanup_cwd_wrapper_with_timeout(
                        paths,
                        SSH_CWD_WRAPPER_DEADLINE_CLEANUP_TIMEOUT,
                    )
                    .await;
                    return WrapperVerifyOutcome::Inconclusive;
                }
            }
            WrapperProbeState::Present => {
                if shutdown_triggered || disconnected.load(std::sync::atomic::Ordering::Acquire) {
                    cleanup_cwd_wrapper(paths).await;
                    return WrapperVerifyOutcome::Inconclusive;
                }
                if tokio::time::Instant::now() >= deadline {
                    cleanup_cwd_wrapper_with_timeout(
                        paths,
                        SSH_CWD_WRAPPER_DEADLINE_CLEANUP_TIMEOUT,
                    )
                    .await;
                    return if cwd.lock().is_some() {
                        WrapperVerifyOutcome::Inconclusive
                    } else {
                        WrapperVerifyOutcome::BypassedAndCleaned
                    };
                }
            }
        }
    }
}

/// Lifecycle handle for the post-start wrapper verification task owned by a
/// live `SshSession`. Signalling shutdown wakes the probe before transport
/// disconnect so a shell killed or closed prior to sourcing its rc still gets
/// bounded SFTP cleanup without raising a stale toast.
struct CwdWrapperVerifier {
    shutdown_tx: Option<oneshot::Sender<()>>,
    session_ended: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl CwdWrapperVerifier {
    fn spawn(
        paths: DeployedWrapperPaths,
        cwd: Arc<Mutex<Option<String>>>,
        session_ended: Arc<AtomicBool>,
        disconnected_announced: Arc<AtomicBool>,
        timing: WrapperVerifyTiming,
        on_bypassed: impl FnOnce() + Send + 'static,
    ) -> Self {
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let ended_for_task = Arc::clone(&session_ended);
        let task = tokio::spawn(async move {
            let outcome = verify_cwd_wrapper_consumed(
                paths,
                cwd,
                Arc::clone(&ended_for_task),
                timing,
                shutdown_rx,
            )
            .await;
            if outcome == WrapperVerifyOutcome::BypassedAndCleaned
                && !ended_for_task.load(std::sync::atomic::Ordering::Acquire)
                && !disconnected_announced.load(std::sync::atomic::Ordering::Acquire)
            {
                on_bypassed();
            }
        });
        Self {
            shutdown_tx: Some(shutdown_tx),
            session_ended,
            task,
        }
    }

    /// Lock-free signal callable while holding the SessionMap lock so a
    /// concurrent verification cannot emit a stale notice during teardown.
    fn mark_ending(&self) {
        self.session_ended
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Wake the verifier for early teardown and wait (bounded) for probe and
    /// any residue cleanup to complete before disconnecting the SSH transport.
    async fn finish(mut self) {
        self.mark_ending();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        // Probe and cleanup each bound themselves to SSH_SHELL_CLEANUP_TIMEOUT (1s);
        // allow room for both (plus small scheduling slack) when SFTP is
        // responsive or hung, while a closed channel exits immediately via
        // Indeterminate.
        let outer_timeout = SSH_SHELL_CLEANUP_TIMEOUT
            .saturating_mul(2)
            .saturating_add(std::time::Duration::from_millis(100));
        if tokio::time::timeout(outer_timeout, &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
        }
    }
}

impl Drop for CwdWrapperVerifier {
    fn drop(&mut self) {
        self.mark_ending();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

struct ShellStartup {
    prefetched: std::collections::VecDeque<russh::ChannelMsg>,
    wrapper_rejected: bool,
}

#[derive(Debug)]
enum ShellStartError {
    Cancelled,
    TimedOut,
    Failed(String),
}

const SSH_SHELL_CLEANUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);
const SSH_SHELL_PRELUDE_BYTES: usize = 256 * 1024;
const SSH_SHELL_PRELUDE_MESSAGES: usize = 256;

async fn start_shell_requests(
    channel: &mut russh::Channel<russh::client::Msg>,
    wrapper: Option<&str>,
    wrapper_rejected: &std::sync::atomic::AtomicBool,
) -> Result<ShellStartup, String> {
    let mut started = ShellStartup {
        prefetched: std::collections::VecDeque::new(),
        wrapper_rejected: false,
    };
    let mut waiting_for_wrapper = wrapper.is_some();
    if let Some(command) = wrapper {
        channel
            .exec(true, command)
            .await
            .map_err(|error| error.to_string())?;
    } else {
        channel
            .request_shell(true)
            .await
            .map_err(|error| error.to_string())?;
    }
    // PTY/env requests use want_reply=false and SFTP owns separate channels,
    // so this channel has exactly one reply-bearing startup request pending.
    let mut prelude_bytes = 0usize;
    loop {
        match channel.wait().await {
            Some(russh::ChannelMsg::Success) => return Ok(started),
            Some(russh::ChannelMsg::Failure) if waiting_for_wrapper => {
                // Only a confirmed rejection permits another program request.
                // Unknown outcomes must never replay a login through a second shell.
                waiting_for_wrapper = false;
                started.wrapper_rejected = true;
                wrapper_rejected.store(true, std::sync::atomic::Ordering::Relaxed);
                channel
                    .request_shell(true)
                    .await
                    .map_err(|error| error.to_string())?;
            }
            Some(russh::ChannelMsg::Failure) => {
                return Err("the server rejected the shell request".into())
            }
            Some(
                message @ (russh::ChannelMsg::Data { .. } | russh::ChannelMsg::ExtendedData { .. }),
            ) => {
                let bytes = match &message {
                    russh::ChannelMsg::Data { data }
                    | russh::ChannelMsg::ExtendedData { data, .. } => data.len(),
                    _ => unreachable!(),
                };
                if bytes > SSH_SHELL_PRELUDE_BYTES.saturating_sub(prelude_bytes)
                    || started.prefetched.len() >= SSH_SHELL_PRELUDE_MESSAGES
                {
                    return Err("excessive output before the shell request was accepted".into());
                }
                prelude_bytes += bytes;
                started.prefetched.push_back(message);
            }
            Some(
                russh::ChannelMsg::Eof
                | russh::ChannelMsg::Close
                | russh::ChannelMsg::ExitStatus { .. }
                | russh::ChannelMsg::ExitSignal { .. },
            )
            | None => {
                return Err("the channel ended before the shell request was accepted".into());
            }
            _ => {}
        }
    }
}

async fn start_ssh_shell_tracking_rejection(
    channel: &mut russh::Channel<russh::client::Msg>,
    wrapper: Option<&str>,
    cancel: &std::sync::atomic::AtomicBool,
    deadline: tokio::time::Instant,
    wrapper_rejected: &std::sync::atomic::AtomicBool,
) -> Result<ShellStartup, ShellStartError> {
    let result = if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        Err(ShellStartError::Cancelled)
    } else if tokio::time::Instant::now() >= deadline {
        Err(ShellStartError::TimedOut)
    } else {
        match establish_cancellable(
            start_shell_requests(channel, wrapper, wrapper_rejected),
            cancel,
            tokio::time::sleep_until(deadline),
        )
        .await
        {
            EstablishOutcome::Done(result) => result.map_err(ShellStartError::Failed),
            EstablishOutcome::Cancelled => Err(ShellStartError::Cancelled),
            EstablishOutcome::TimedOut => Err(ShellStartError::TimedOut),
        }
    };
    let result = if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        Err(ShellStartError::Cancelled)
    } else if result.is_ok() && tokio::time::Instant::now() >= deadline {
        Err(ShellStartError::TimedOut)
    } else {
        result
    };
    if result.is_err() {
        let _ = tokio::time::timeout(SSH_SHELL_CLEANUP_TIMEOUT, channel.close()).await;
    }
    result
}

#[cfg(test)]
async fn start_ssh_shell(
    channel: &mut russh::Channel<russh::client::Msg>,
    wrapper: Option<&str>,
    cancel: &std::sync::atomic::AtomicBool,
    deadline: tokio::time::Instant,
) -> Result<ShellStartup, ShellStartError> {
    let wrapper_rejected = std::sync::atomic::AtomicBool::new(false);
    start_ssh_shell_tracking_rejection(channel, wrapper, cancel, deadline, &wrapper_rejected).await
}

async fn next_shell_message(
    prefetched: &mut std::collections::VecDeque<russh::ChannelMsg>,
    channel: &mut russh::Channel<russh::client::Msg>,
) -> Option<russh::ChannelMsg> {
    if let Some(message) = prefetched.pop_front() {
        Some(message)
    } else {
        channel.wait().await
    }
}

/// Parse and validate the SSH port from a profile: must be within 1-65535.
/// Values above 65535 are rejected with the offending value in the message —
/// a bare `as u16` would silently truncate them (70000 becomes 4464), pointing
/// the connection and every error report at the wrong port.
pub(crate) fn parse_ssh_port(profile: &Value) -> Result<u16, String> {
    let raw = profile.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
    if raw == 0 {
        return Err("ssh-connect: missing or invalid port".into());
    }
    if raw > u16::MAX as u64 {
        return Err(format!(
            "ssh-connect: invalid port {raw} (expected 1-65535)"
        ));
    }
    Ok(raw as u16)
}

fn ssh_cancelled_payload(tab_id: &str, renderer_id: &str, attempt_id: &str) -> Value {
    json!({
        "cancelled": true,
        "tabId": tab_id,
        "rendererId": renderer_id,
        "attemptId": attempt_id,
    })
}

async fn disconnect_ssh_handle_bounded<H: russh::client::Handler + 'static>(
    handle: &russh::client::Handle<H>,
    reason: &str,
) {
    let _ = tokio::time::timeout(
        SSH_SHELL_CLEANUP_TIMEOUT,
        handle.disconnect(russh::Disconnect::ByApplication, reason, ""),
    )
    .await;
}

async fn finish_post_handshake_failure<H: russh::client::Handler + 'static>(
    app: &AppHandle,
    handle: &russh::client::Handle<H>,
    cancel_flag: &std::sync::atomic::AtomicBool,
    tab_id: &str,
    renderer_id: &str,
    attempt_id: &str,
    disconnect_reason: &str,
    msg: String,
) -> Result<Value, String> {
    if cancel_flag.load(std::sync::atomic::Ordering::Relaxed) {
        disconnect_ssh_handle_bounded(handle, "ZTerm cancelled").await;
        return Ok(ssh_cancelled_payload(tab_id, renderer_id, attempt_id));
    }
    disconnect_ssh_handle_bounded(handle, disconnect_reason).await;
    let _ = app.emit(
        "ssh-error",
        json!({ "tabId": tab_id, "rendererId": renderer_id, "attemptId": attempt_id, "error": msg }),
    );
    Err(msg)
}

#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    state: State<'_, SessionMap>,
    cred_state: State<'_, CredentialStore>,
    decision_state: State<'_, KeyDecisionMap>,
    pending_state: State<'_, PendingMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let requested_profile = params.get("profile").cloned().unwrap_or(json!({}));
    let expected_owner = format!(
        "ssh:{}",
        params
            .get("attemptId")
            .and_then(Value::as_str)
            .unwrap_or("")
    );
    if params.get("executionOwner").and_then(Value::as_str) != Some(expected_owner.as_str()) {
        return Err("startup authorization belongs to another SSH attempt".into());
    }
    let (auth, password, key_path) = {
        let credentials = cred_state.lock();
        if let Some(id) = requested_profile
            .get("credentialId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            let credential = credentials
                .get(id)
                .ok_or("startup credential was revoked or is unavailable")?;
            (
                credential.authorization.clone(),
                credential.password.clone(),
                credential.private_key_path.clone(),
            )
        } else {
            (crate::execution_trust::AuthSource::none(), None, None)
        }
    };
    let execution = crate::execution_trust::take_ssh(
        &requested_profile,
        params
            .get("executionOwner")
            .and_then(Value::as_str)
            .unwrap_or(""),
        params
            .get("executionTicket")
            .and_then(Value::as_str)
            .unwrap_or(""),
        &auth,
    )?;
    let profile = &execution.payload;
    let renderer_id = params
        .get("rendererId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Strict parameter validation: reject invalid input instead of silently falling back to defaults
    let host = profile
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if host.is_empty() {
        return Err("ssh-connect: missing host".into());
    }
    let port = parse_ssh_port(profile)?;
    let username = profile
        .get("username")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if username.is_empty() {
        return Err("ssh-connect: missing username".into());
    }
    // The renderer's immutable per-attempt token. Required: the queue slot,
    // the claim correlation and every cancellation key on it. Rejected here
    // BEFORE any emit — the own invocation rejection is the only failure
    // signal for this path (no ssh-error event exists for it).
    let attempt_id = params
        .get("attemptId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if attempt_id.is_empty() {
        return Err("ssh-connect: missing attemptId".into());
    }

    // Parse login scripts
    let login_scripts = profile
        .get("loginScripts")
        .map(|v| parse_login_scripts(v))
        .unwrap_or_default();
    let mut login_scripts_mut = login_scripts.clone();

    // Parse followCwd flag
    let follow_cwd = profile
        .get("followCwd")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // Optional reconnect start directory carried at top-level params (separate
    // from the saved `profile` payload). Invalid values sanitize to None and
    // never fail the connection.
    let start_dir =
        sanitize_ssh_start_dir(params.get("startDir").and_then(|v| v.as_str())).map(str::to_string);

    static SSH_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let tab_id = format!(
        "ssh_{}",
        SSH_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    );

    // In-flight registration BEFORE the connecting event: once the renderer
    // learns the backend id it may close the tab, and the cancellation must
    // find this attempt already registered — a fast usual emit round trip is
    // not synchronization. Keyed by the attempt token; a successor attempt of
    // the same lineage registers separately (the renderer cancels the old one
    // explicitly by identity before re-enqueueing — no implicit supersede).
    // The guard's Drop removes exactly this attempt's entry on every terminal
    // return (success, any post-registration error, silent cancel, task drop).
    // The task's cancel flag is the SAME Arc the guard inserted — never
    // re-read from the registry: a cancel_pending(Attempt) issued after the
    // insert (the renderer knows the token before the backend id arrives)
    // removes the entry and sets the flag; re-looking it up would miss the
    // removal and fall back to a fresh false flag, discarding the
    // cancellation.
    // Gate cancellation and this handoff share one decision lock. The exact
    // same flag remains reachable through both guards during establishment.
    // Lock order is execution gate -> pending registry; pending cleanup never
    // acquires the execution gate.
    let _guard = execution.start(|| {
        Ok(PendingGuard::with_cancel_flag(
            Arc::clone(&*pending_state.inner()),
            attempt_id.clone(),
            tab_id.clone(),
            execution.cancel_flag(),
        ))
    })?;
    let cancel_flag = _guard.cancel_flag();
    let _ = app.emit(
        "ssh-connecting",
        json!({ "tabId": tab_id, "rendererId": renderer_id, "attemptId": attempt_id }),
    );
    // Exit silently when cancelled (the frontend already closed the tab or started a new connection; no more events)
    macro_rules! cancelled {
        ($h:expr) => {
            if cancel_flag.load(std::sync::atomic::Ordering::Relaxed) {
                // After shell start the writer/reader tasks are running and hold
                // handle clones: disconnect explicitly or this task never exits (leak)
                disconnect_ssh_handle_bounded(&$h, "ZTerm cancelled").await;
                return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
            }
        };
        ($h:expr, $settled:expr) => {
            if cancel_flag.load(std::sync::atomic::Ordering::Relaxed) {
                if let Some(paths) = $settled.take() {
                    cleanup_cwd_wrapper(paths).await;
                }
                disconnect_ssh_handle_bounded(&$h, "ZTerm cancelled").await;
                return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
            }
        };
    }

    // Credential provenance and values were snapshotted together before the
    // authorization ticket was consumed; a second lookup cannot change them.

    // Connect via russh — use mut handle for auth/channel (needs &mut self)
    let addr = format!("{}:{}", host, port);
    let config = Arc::new(ssh_client_config());
    // Shared disconnect-reason slot: handler callback fills it on
    // session-level death, reader task attaches it to ssh-disconnected when
    // it loses the race, ssh_disconnect/tab-close pre-fill it for
    // user-initiated closes.
    let disconnect_reason = Arc::new(Mutex::new(None::<String>));
    // Shared between the reader task and ssh_disconnect/pty_destroy: whichever
    // path observes the end of the session first emits ssh-disconnected, and
    // the others stay silent.
    let disconnected_announced = Arc::new(AtomicBool::new(false));
    // The handler sets this while a host-key-mismatch dialog awaits the user:
    // the connect deadline pauses for it (thinking time is not a tarpit).
    let user_waiting = Arc::new(std::sync::atomic::AtomicBool::new(false));
    // Shared host-key verification failure slot: check_server_key records
    // actionable known_hosts path/read/parse/write failures here before
    // returning Ok(false), so ssh_connect surfaces the real cause instead of
    // russh's generic "Unknown server key".
    let hostkey_error = Arc::new(Mutex::new(None::<String>));

    // The handshake races the cancel flag and a pausable deadline (P3-08): a
    // tarpitted peer or a tab close no longer parks the task forever.
    // Dropping the in-flight connect future closes the socket with it.
    let mut handle = match establish_cancellable(
        russh::client::connect(
            config,
            &addr,
            SshHandler {
                host: host.clone(),
                port,
                tab_id: tab_id.clone(),
                attempt: attempt_id.clone(),
                app: app.clone(),
                decisions: decision_state.inner().clone(),
                disconnect_reason: Arc::clone(&disconnect_reason),
                user_waiting: Arc::clone(&user_waiting),
                hostkey_error: Arc::clone(&hostkey_error),
            },
        ),
        &cancel_flag,
        pausable_deadline(SSH_CONNECT_TIMEOUT, &user_waiting),
    )
    .await
    {
        EstablishOutcome::Done(Ok(handle)) => handle,
        EstablishOutcome::Done(Err(e)) => {
            if cancel_flag.load(std::sync::atomic::Ordering::Relaxed) {
                return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
            }
            // Phase tag: russh's bare Error::Disconnect ("Disconnected") is
            // indistinguishable between TCP drops, handshake failures and
            // auth rejections once wrapped; the phase narrows server-side
            // vs credential-side causes on the first report.
            let hostkey_reason = hostkey_error.lock().clone();
            let msg = format_ssh_connect_error(&addr, hostkey_reason.as_deref(), &e);
            let retryable = ssh_connect_error_is_retryable(hostkey_reason.as_deref(), &e);
            let _ = app.emit(
                "ssh-error",
                json!({ "tabId": tab_id, "rendererId": renderer_id, "attemptId": attempt_id, "error": msg, "retryable": retryable }),
            );
            return Err(msg);
        }
        EstablishOutcome::Cancelled => {
            reject_pending_hostkey_decision(decision_state.inner(), &tab_id);
            return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
        }
        EstablishOutcome::TimedOut => {
            reject_pending_hostkey_decision(decision_state.inner(), &tab_id);
            let msg = format!(
                "SSH connect (tcp/handshake {addr}): timed out after {}s (no response)",
                SSH_CONNECT_TIMEOUT.as_secs()
            );
            let _ = app.emit(
                "ssh-error",
                json!({ "tabId": tab_id, "rendererId": renderer_id, "attemptId": attempt_id, "error": msg }),
            );
            return Err(msg);
        }
    };
    cancelled!(handle);

    // Everything after the handshake shares one establishment budget (P3-08):
    // auth, the session channel, the PTY request, the SFTP channels and the
    // shell start. Both terminal paths disconnect the handle so the session
    // loop and socket die with this task instead of lingering on a stuck peer.
    let establish_deadline = tokio::time::Instant::now() + SSH_ESTABLISH_TIMEOUT;
    macro_rules! established {
        ($step:expr, $stage:expr) => {
            match establish_cancellable(
                $step,
                &cancel_flag,
                tokio::time::sleep_until(establish_deadline),
            )
            .await
            {
                EstablishOutcome::Done(v) => v,
                EstablishOutcome::Cancelled => {
                    disconnect_ssh_handle_bounded(&handle, "ZTerm cancelled").await;
                    return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
                }
                EstablishOutcome::TimedOut => {
                    let msg = format!(
                        "SSH {}: timed out (establishment budget of {}s exhausted)",
                        $stage,
                        SSH_ESTABLISH_TIMEOUT.as_secs()
                    );
                    disconnect_ssh_handle_bounded(&handle, "ZTerm establishment timeout").await;
                    let _ = app.emit(
                        "ssh-error",
                        json!({ "tabId": tab_id, "rendererId": renderer_id, "attemptId": attempt_id, "error": msg }),
                    );
                    return Err(msg);
                }
            }
        };
    }

    // Authenticate (needs &mut self) — password or public key
    let auth_result = if let Some(key_path_owned) = key_path {
        // Private-key auth: read an OpenSSH/PKCS8 key file off the async runtime
        // (passphrase-encrypted keys not supported yet)
        let key_read = match established!(
            tokio::task::spawn_blocking(move || std::fs::read_to_string(&key_path_owned)),
            "key read"
        ) {
            Ok(Ok(c)) => Ok(c),
            Ok(Err(e)) => Err(e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        let contents = match key_read {
            Ok(c) => c,
            Err(e) => {
                return finish_post_handshake_failure(
                    &app,
                    &handle,
                    &cancel_flag,
                    &tab_id,
                    &renderer_id,
                    &attempt_id,
                    "ZTerm key read failed",
                    format!("SSH key read: {e}"),
                )
                .await;
            }
        };
        let key = match russh::keys::PrivateKey::from_openssh(contents.as_bytes()) {
            Ok(k) => k,
            Err(e) => {
                return finish_post_handshake_failure(
                    &app,
                    &handle,
                    &cancel_flag,
                    &tab_id,
                    &renderer_id,
                    &attempt_id,
                    "ZTerm key parse failed",
                    format!("SSH key parse: {e}"),
                )
                .await;
            }
        };
        let kp = russh::keys::PrivateKeyWithHashAlg::new(Arc::new(key), None);
        match established!(handle.authenticate_publickey(&username, kp), "auth") {
            Ok(r) => r,
            Err(e) => {
                return finish_post_handshake_failure(
                    &app,
                    &handle,
                    &cancel_flag,
                    &tab_id,
                    &renderer_id,
                    &attempt_id,
                    "ZTerm auth failed",
                    format!("SSH auth: {e}"),
                )
                .await;
            }
        }
    } else {
        match established!(
            handle.authenticate_password(&username, &password.unwrap_or_default()),
            "auth"
        ) {
            Ok(r) => r,
            Err(e) => {
                return finish_post_handshake_failure(
                    &app,
                    &handle,
                    &cancel_flag,
                    &tab_id,
                    &renderer_id,
                    &attempt_id,
                    "ZTerm auth failed",
                    format!("SSH auth: {e}"),
                )
                .await;
            }
        }
    };
    cancelled!(handle);

    if !auth_result.success() {
        return finish_post_handshake_failure(
            &app,
            &handle,
            &cancel_flag,
            &tab_id,
            &renderer_id,
            &attempt_id,
            "ZTerm auth failed",
            "Authentication failed".to_string(),
        )
        .await;
    }

    // Open session channel
    let mut channel = match established!(handle.channel_open_session(), "channel") {
        Ok(ch) => ch,
        Err(e) => {
            return finish_post_handshake_failure(
                &app,
                &handle,
                &cancel_flag,
                &tab_id,
                &renderer_id,
                &attempt_id,
                "ZTerm channel failed",
                format!("SSH channel: {e}"),
            )
            .await;
        }
    };
    cancelled!(handle);

    // Request PTY at the size the renderer reported while the handshake was in
    // flight (cached on this attempt by pty_resize); default 80x24 when none arrived.
    let (pty_cols, pty_rows) =
        pending_size_for(&pending_state.lock(), &attempt_id).unwrap_or((80, 24));
    if let Err(e) = established!(
        channel.request_pty(
            false,
            "xterm-256color",
            pty_cols as u32,
            pty_rows as u32,
            0,
            0,
            &[]
        ),
        "PTY"
    ) {
        return finish_post_handshake_failure(
            &app,
            &handle,
            &cancel_flag,
            &tab_id,
            &renderer_id,
            &attempt_id,
            "ZTerm PTY failed",
            format!("SSH PTY: {e}"),
        )
        .await;
    }

    let channel_id = channel.id();

    // Advertise 24-bit color to the remote side. SSH set_env only lands when
    // the server's AcceptEnv lists COLORTERM (most don't) — fire-and-forget
    // here; the bash/zsh login wrappers below export it authoritatively, and
    // shells without a wrapper (fish & co.) rely on this alone.
    let _ = channel.set_env(false, "COLORTERM", "truecolor").await;

    // Open SFTP channels (panel + transfer, independent from terminal channel).
    // Best-effort under a per-step sub-deadline: a tarpitted SFTP subsystem
    // degrades to None (the panel lazily rebuilds its channel on demand,
    // issue #29) instead of failing a working terminal session, and cannot
    // eat the establishment budget the shell start still needs. Cancellation
    // stays terminal.
    macro_rules! established_sftp {
        ($step:expr, $stage:expr) => {{
            let sub_deadline = std::cmp::min(
                establish_deadline,
                tokio::time::Instant::now() + SSH_SFTP_STEP_TIMEOUT,
            );
            match establish_cancellable($step, &cancel_flag, tokio::time::sleep_until(sub_deadline))
                .await
            {
                EstablishOutcome::Done(v) => v,
                EstablishOutcome::Cancelled => {
                    disconnect_ssh_handle_bounded(&handle, "ZTerm cancelled").await;
                    return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
                }
                EstablishOutcome::TimedOut => {
                    eprintln!(
                        "[zterm] SSH {}: SFTP step timed out; continuing without it",
                        $stage
                    );
                    None
                }
            }
        }};
    }
    let sftp = established_sftp!(open_sftp_channel(&handle), "SFTP panel");
    let sftp_transfer = established_sftp!(open_sftp_channel(&handle), "SFTP transfer");

    // FollowCwd bootstrap: the SFTP-uploaded RC wrapper (started via the exec
    // channel) is the only supported path. When it cannot be prepared or is
    // explicitly rejected the session degrades to a plain shell and a
    // sftp-cwd-follow-unavailable event names the cause — follow failure
    // does not itself break the terminal. Unknown startup outcomes end the
    // attempt instead of risking a second shell or replayed login commands.
    let mut exec_cmd = None;
    // Kept until the shell startup outcome is known. Dropping the whole
    // connection future before that point (cancelled connect, app exit) drops
    // this guard too, and the guard removes the uploaded files on its way out.
    let mut wrapper: Option<CwdWrapper> = None;
    // Owned by this scope, not by the cancellable prepare future: a cancel
    // drops that future, and this slot is then all that still names the
    // remote directory.
    let wrapper_slot: WrapperSlot = Arc::new(Mutex::new(None));
    if follow_cwd {
        // A missing SFTP channel is itself an unavailable cause: route it
        // through the same Done arm instead of duplicating the emit.
        let prep = if let Some(ref s) = sftp {
            establish_cancellable(
                prepare_cwd_wrapper(
                    Arc::clone(s),
                    &username,
                    start_dir.as_deref(),
                    Arc::clone(&wrapper_slot),
                ),
                &cancel_flag,
                // Sub-deadline, not the whole budget: a tarpitted prep must
                // leave room for the shell start — an already-exhausted budget
                // would make the shell step time out instantly and kill the
                // connection anyway.
                tokio::time::sleep_until(std::cmp::min(
                    establish_deadline,
                    tokio::time::Instant::now() + SSH_SFTP_STEP_TIMEOUT,
                )),
            )
            .await
        } else {
            EstablishOutcome::Done(Err(CwdFollowUnavailable::NoSftpChannel))
        };
        match prep {
            EstablishOutcome::Done(result) => match result {
                Ok(deployed) => {
                    exec_cmd = Some(deployed.exec.clone());
                    wrapper = Some(deployed);
                }
                Err(cause) => {
                    // fish is exempt from the report: it reports the cwd
                    // natively via OSC 1337 at every prompt and cwd parsing
                    // stays active on the degraded plain shell, so follow
                    // keeps working without any wrapper.
                    let fish = matches!(&cause, CwdFollowUnavailable::ShellUnsupported(sh)
                        if sh == "fish" || sh.ends_with("/fish"));
                    if fish {
                        eprintln!("[zterm] followCwd: no RC wrapper for fish; relying on native OSC 1337 reporting");
                    } else {
                        eprintln!("[zterm] followCwd unavailable: {}", cause.reason());
                        emit_cwd_follow_unavailable(&app, &tab_id, &renderer_id, &cause);
                    }
                }
            },
            // SFTP prep is best-effort: a tarpitted prep degrades to a plain
            // shell with an explicit reason instead of failing the connection.
            EstablishOutcome::TimedOut => {
                eprintln!("[zterm] followCwd SFTP prep timed out; continuing with a plain shell");
                emit_cwd_follow_unavailable(
                    &app,
                    &tab_id,
                    &renderer_id,
                    &CwdFollowUnavailable::PrepTimedOut,
                );
            }
            EstablishOutcome::Cancelled => {
                // Dropping the cancelled prepare future already triggered
                // CwdWrapperCleanup::drop, which spawned one bounded cleanup
                // task and parked its handle in wrapper_slot. Await that same
                // task before closing the transport so cleanup finishes cleanly
                // without issuing duplicate SFTP removals.
                let pending = wrapper_slot.lock().take();
                if let Some(task) = pending {
                    let _ = task.await;
                }
                disconnect_ssh_handle_bounded(&handle, "ZTerm cancelled").await;
                return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
            }
        }
        // Any detached timeout cleanup owns itself from here on.
        let _ = wrapper_slot.lock().take();
    }

    let wrapper_rejected = std::sync::atomic::AtomicBool::new(false);
    let shell_start_result = start_ssh_shell_tracking_rejection(
        &mut channel,
        exec_cmd.as_deref(),
        &cancel_flag,
        establish_deadline,
        &wrapper_rejected,
    )
    .await;
    let confirmed_wrapper_rejection = wrapper_rejected.load(std::sync::atomic::Ordering::Relaxed)
        || shell_start_result
            .as_ref()
            .map_or(false, |started| started.wrapper_rejected);
    if confirmed_wrapper_rejection {
        // The refusal was confirmed even if the fallback later failed, timed
        // out, or was cancelled. This is the only emission site for that cause.
        emit_cwd_follow_unavailable(
            &app,
            &tab_id,
            &renderer_id,
            &CwdFollowUnavailable::WrapperStartFailed,
        );
    }
    let (shell_start, mut settled_wrapper) = match shell_start_result {
        Ok(started) => {
            // The login shell is running. Take the deployed paths for post-start
            // verification (disarming the prep drop guard); a confirmed rejection
            // while the fallback keeps running is discarded without blocking it.
            let settled = settle_cwd_wrapper(&mut wrapper, confirmed_wrapper_rejection, true).await;
            (started, settled)
        }
        Err(error) => {
            // No confirmed shell start: the wrapper was never sourced. Settle
            // awaits the bounded cleanup before the disconnect, while the SFTP
            // channel can still remove the files. A confirmed rejection takes
            // the same awaited path here because no shell survives to wait on a
            // detached removal.
            let _ = settle_cwd_wrapper(&mut wrapper, confirmed_wrapper_rejection, false).await;
            disconnect_ssh_handle_bounded(&handle, "ZTerm shell start ended").await;
            if matches!(error, ShellStartError::Cancelled)
                || cancel_flag.load(std::sync::atomic::Ordering::Relaxed)
            {
                return Ok(ssh_cancelled_payload(&tab_id, &renderer_id, &attempt_id));
            }
            let message = match error {
                ShellStartError::TimedOut => {
                    "SSH shell: no reply before the establishment deadline".to_string()
                }
                ShellStartError::Failed(reason) => format!("SSH shell: {reason}"),
                ShellStartError::Cancelled => unreachable!(),
            };
            let _ = app.emit(
                "ssh-error",
                json!({ "tabId": tab_id, "rendererId": renderer_id, "attemptId": attempt_id, "error": message }),
            );
            return Err(message);
        }
    };
    let mut startup_messages = shell_start.prefetched;
    let start_dir_applied = ssh_start_dir_applied(
        follow_cwd,
        start_dir.as_deref(),
        exec_cmd.is_some(),
        confirmed_wrapper_rejection,
    );
    cancelled!(handle, settled_wrapper);

    // Wrap handle in Arc for writer task & session store (Handle::data takes &self)
    let handle = Arc::new(handle);

    // Create writer channel early (needed by unconditional scripts and reader task)
    let (writer_tx, mut writer_rx) = mpsc::channel::<Vec<u8>>(64);
    let write_handle_spawn = Arc::clone(&handle);
    let cid_spawn = channel_id;
    tokio::spawn(async move {
        while let Some(data) = writer_rx.recv().await {
            let _ = write_handle_spawn.data(cid_spawn, data).await;
        }
    });

    // Execute unconditional login scripts (empty expect = send immediately)
    // Small delay to let shell initialise and show its first prompt
    let unconditional = execute_unconditional(&mut login_scripts_mut);
    if !unconditional.is_empty() {
        let wtx = writer_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            for send_text in unconditional {
                let _ = wtx.send(send_text.into_bytes()).await;
            }
        });
    }

    // OSC 7 / 1337 cwd parsing is active on every followCwd session, wrapper
    // or degraded plain shell alike: the wrapper's _zt_cwd, fish's native
    // 1337 reports, and any user-configured reporter feed the same window.
    let track_cwd = follow_cwd;

    // Spawn reader task (owns Channel — wait() needs &mut, handles resize via select!)
    let app2 = app.clone();
    let tid = tab_id.clone();
    let rid = renderer_id.clone();
    let (resize_tx, mut resize_rx) = mpsc::channel::<(u16, u16)>(8);
    let scripts = Arc::new(Mutex::new(login_scripts_mut));
    let scripts_reader = Arc::clone(&scripts);
    let reader_writer = writer_tx.clone();
    let cwd = Arc::new(Mutex::new(None::<String>));
    let cwd_reader = Arc::clone(&cwd);
    let wrapper_session_ended = Arc::new(AtomicBool::new(false));
    let wrapper_session_ended_reader = Arc::clone(&wrapper_session_ended);
    let reason_reader = Arc::clone(&disconnect_reason);
    let announced_reader = Arc::clone(&disconnected_announced);
    let state_reader = state.inner().clone();
    let handle_reader = Arc::clone(&handle);
    let (reader_start_tx, reader_start_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        // Registration and ssh-connected must precede buffered output or a
        // fast program exit. Cancellation drops the gate without reader events.
        if reader_start_rx.await.is_err() {
            return;
        }
        // Cross-chunk character carry: SSH channel data can split a UTF-8 multi-byte
        // sequence, and per-chunk from_utf8_lossy would turn the halves into U+FFFD (the � replacement char)
        let mut utf8_carry: Vec<u8> = Vec::new();
        let mut stderr_utf8_carry: Vec<u8> = Vec::new();
        // Cross-chunk OSC 7 window: join chunk tails so a sequence split across data chunks still matches
        let mut osc7_window = String::new();
        // Cross-chunk expect window: login-script prompts split across SSH
        // data chunks still match (see feed_login_scripts_windowed)
        let mut login_expect_window = String::new();
        // Login-script retirement: unmatched steps (optional or queued
        // required) stay armed for the whole session otherwise, and the same
        // text printed after login gets auto-answered. This one-shot deadline
        // retires whatever never matched: once the queue has been quiet past
        // the deadline the login is over — every step either matched, or its
        // prompt is gone. The fired latch matters because a pinned `Sleep`
        // stays Ready(()) forever once its deadline passes (the timer entry
        // settles in the fired/DEREGISTERED state and only reset() re-arms
        // it), and tokio's coop budget re-wakes the task instead of parking
        // it — without this guard the reader becomes a permanent hot loop,
        // burning a core per idle session (issue #15). See
        // examples/select_sleep_spin.rs.
        let login_retire_timeout = tokio::time::sleep(std::time::Duration::from_millis(
            LOGIN_SCRIPT_RETIRE_TIMEOUT_MS,
        ));
        tokio::pin!(login_retire_timeout);
        let mut login_retire_fired = false;
        let mut ssh_outbox = SshOutbox::new(ssh_flush_interval_ms(), SSH_OUTBOX_MAX_BYTES);
        // Same anti-spin latch discipline as login_retire_timeout above (issue #15):
        // keep flush_armed false when idle so the sleep is never polled once
        // fired, and reset it only when new output arms a coalescing window.
        // PreciseSleep uses Windows high-resolution waitable timers so the 4ms
        // window avoids Tokio IOCP's ~15.6ms system tick quantization without
        // raising timer resolution (issue #105).
        let mut flush_sleep = PreciseSleep::new_disarmed();
        let mut flush_armed = false;
        loop {
            tokio::select! {
                _ = &mut flush_sleep, if flush_armed => {
                    flush_ssh_outbox(&app2, &tid, &mut ssh_outbox, &mut flush_sleep, &mut flush_armed);
                }
                _ = &mut login_retire_timeout, if !login_retire_fired => {
                    login_retire_fired = true;
                    // Required steps that never matched mean the script did not
                    // run as configured: report them; optional misses are expected.
                    if let Some(missed_required) = retire_login_scripts(&mut scripts_reader.lock()) {
                        if !missed_required.is_empty() {
                            eprintln!(
                                "[zterm] login script steps never matched, auto-answer retired: {}",
                                missed_required.join(" | ")
                            );
                            let _ = app2.emit(
                                "ssh-login-script-timeout",
                                json!({ "tabId": tid, "rendererId": rid, "expects": missed_required }),
                            );
                        }
                    }
                }
                msg = next_shell_message(&mut startup_messages, &mut channel) => {
                    match msg {
                        Some(russh::ChannelMsg::Data { ref data }) |
                        Some(russh::ChannelMsg::ExtendedData { ext: 1, ref data }) => {
                            let carry = if matches!(msg.as_ref(), Some(russh::ChannelMsg::ExtendedData { .. })) {
                                &mut stderr_utf8_carry
                            } else { &mut utf8_carry };
                            let text = drain_utf8(carry, data);
                            // Feed to login script processor through the cross-chunk
                            // expect window (drop guard before await)
                            let send_texts = {
                                let mut s = scripts_reader.lock();
                                feed_login_scripts_windowed(&mut login_expect_window, &text, &mut s)
                            };
                            if !send_texts.is_empty() {
                                // Progress re-arms the retirement deadline: a
                                // login may be slow between prompts while it
                                // is still advancing.
                                login_retire_timeout.as_mut().reset(
                                    tokio::time::Instant::now()
                                        + std::time::Duration::from_millis(
                                            LOGIN_SCRIPT_RETIRE_TIMEOUT_MS,
                                        ),
                                );
                            }
                            for t in send_texts {
                                let _ = reader_writer.send(t.into_bytes()).await;
                            }
                            // Parse OSC 7 / 1337 for cwd tracking (the RC wrapper's
                            // _zt_cwd and fish's native per-prompt reports)
                            if track_cwd {
                                // An OSC 7 sequence can be split across SSH data chunks: the rolling
                                // window in window_cwd_after keeps the previous chunk's tail joined
                                let new_cwd = window_cwd_after(&mut osc7_window, &text);
                                if let Some(new_cwd) = new_cwd {
                                    let changed = {
                                        let mut c = cwd_reader.lock();
                                        if c.as_ref() != Some(&new_cwd) {
                                            *c = Some(new_cwd.clone());
                                            true
                                        } else { false }
                                    };
                                    if changed {
                                        let _ = app2.emit("sftp-cwd-changed", json!({ "tabId": tid, "cwd": new_cwd }));
                                    }
                                }
                            }
                            match ssh_outbox.push(&text, flush_armed) {
                                SshOutboxAction::None => {}
                                SshOutboxAction::ArmTimer(delay) => {
                                    flush_sleep.reset(std::time::Instant::now() + delay);
                                    flush_armed = true;
                                }
                                SshOutboxAction::FlushNow(data) => {
                                    flush_armed = false;
                                    flush_sleep.cancel();
                                    let _ = app2.emit("pty-output", json!({ "tabId": tid, "data": data }));
                                }
                            }
                        }
                        Some(russh::ChannelMsg::Eof) | Some(russh::ChannelMsg::Close) => {
                            flush_ssh_outbox(&app2, &tid, &mut ssh_outbox, &mut flush_sleep, &mut flush_armed);
                            let path = if matches!(msg, Some(russh::ChannelMsg::Eof)) {
                                "channel-eof"
                            } else {
                                "channel-closed"
                            };
                            wrapper_session_ended_reader
                                .store(true, std::sync::atomic::Ordering::SeqCst);
                            emit_ssh_disconnected(&app2, &tid, Some(&rid), Some(path), &reason_reader, &announced_reader);
                            break;
                        }
                        None => {
                            flush_ssh_outbox(&app2, &tid, &mut ssh_outbox, &mut flush_sleep, &mut flush_armed);
                            wrapper_session_ended_reader
                                .store(true, std::sync::atomic::Ordering::SeqCst);
                            emit_ssh_disconnected(&app2, &tid, Some(&rid), Some("session-ended"), &reason_reader, &announced_reader);
                            break;
                        }
                        _ => {}
                    }
                }
                resize = resize_rx.recv() => {
                    if let Some((cols, rows)) = resize {
                        let _ = channel.window_change(cols as u32, rows as u32, 0, 0).await;
                    } else {
                        flush_ssh_outbox(&app2, &tid, &mut ssh_outbox, &mut flush_sleep, &mut flush_armed);
                        break; // channel closed
                    }
                }
            }
        }
        // Mark session teardown immediately so any concurrent post-start
        // wrapper verification skips user notifications and cleans up silently.
        wrapper_session_ended_reader.store(true, std::sync::atomic::Ordering::SeqCst);
        // The session is over: drop its map entry so input for a dead tab is
        // rejected instead of queued into a closed channel, stop the writer
        // task, finish any pending wrapper cleanup while the transport is open,
        // cancel any in-flight SFTP transfers, and explicitly disconnect the
        // SSH transport so remote sshd does not linger behind a wedged SFTP
        // channel after the shell exited.
        let finished = reap_reader_session(&state_reader, &tid, &handle_reader);
        if let Some(SessionType::Ssh(mut session)) = finished {
            let handle = Arc::clone(&session.handle);
            let cancels = Arc::clone(&session.transfer_cancels);
            let verifier = session.wrapper_verifier.take();
            drop(session);
            finish_reaped_ssh_session(&handle, cancels, verifier).await;
        }
    });

    let cancels: TransferCancels = Arc::new(Mutex::new(HashMap::new()));

    // Final check before registering: if cancelled meanwhile (tab close/reconnect), clean up any settled wrapper and drop silently
    cancelled!(handle, settled_wrapper);
    // Remove only THIS attempt's registration (identity-checked by token +
    // backend id): a successor attempt of the same lineage registers under
    // its own token and must keep its cancel handle.
    complete_pending(&mut *pending_state.lock(), &attempt_id, &tab_id);

    // Spawn the post-start wrapper verifier only once the session is committed
    // to registration (no further cancellation exits remain).
    let wrapper_verifier = settled_wrapper.take().map(|paths| {
        let app_for_probe = app.clone();
        let tab_for_probe = tab_id.clone();
        let renderer_for_probe = renderer_id.clone();
        CwdWrapperVerifier::spawn(
            paths,
            Arc::clone(&cwd),
            Arc::clone(&wrapper_session_ended),
            Arc::clone(&disconnected_announced),
            SSH_CWD_WRAPPER_VERIFY_TIMING,
            move || {
                eprintln!(
                    "[zterm] followCwd unavailable: {}",
                    CwdFollowUnavailable::WrapperNotLoaded.reason()
                );
                emit_cwd_follow_unavailable(
                    &app_for_probe,
                    &tab_for_probe,
                    &renderer_for_probe,
                    &CwdFollowUnavailable::WrapperNotLoaded,
                );
            },
        )
    });

    // Store session. Session ids are minted uniquely per attempt (SSH_COUNTER),
    // so this insert should never replace a live entry; bind the return value
    // and drop it after the guard defensively, because teardown must never run
    // under the shared lock every session's input waits on.
    let replaced = {
        let mut map = state.lock();
        map.insert(
            tab_id.clone(),
            SessionType::Ssh(SshSession {
                writer_tx: writer_tx.clone(),
                resize_tx,
                handle,
                sftp,
                sftp_transfer,
                transfer_cancels: cancels.clone(),
                cwd,
                disconnect_reason,
                disconnected_announced,
                wrapper_verifier,
            }),
        )
    };
    debug_assert!(replaced.is_none(), "ssh session ids are unique per attempt");
    drop(replaced);

    let _ = app.emit(
        "ssh-connected",
        json!({
            "tabId": tab_id,
            "rendererId": renderer_id,
            "attemptId": attempt_id,
            "startDirApplied": start_dir_applied,
        }),
    );
    let _ = reader_start_tx.send(());
    Ok(json!({
        "tabId": tab_id,
        "attemptId": attempt_id,
        "startDirApplied": start_dir_applied,
    }))
}

// ── Command: ssh_disconnect ──

/// Label a user-initiated close (ssh_disconnect / tab close). The SshHandler's
/// disconnected() keeps a label that is already present and reports kind
/// "closed", so the pre-fill must happen before the session becomes unreachable.
const USER_CLOSE_REASON: &str = "closed by user";

/// Mark `slot` as a user-initiated close if no earlier disconnect cause has
/// already been recorded. Callers hold the session map guard so no reader can
/// observe a removed session without a shutdown cause; the slot itself is a
/// per-session lock, a leaf in the map -> per-session order.
fn mark_user_close(slot: &Mutex<Option<String>>) {
    let mut guard = slot.lock();
    guard.get_or_insert_with(|| USER_CLOSE_REASON.to_string());
}

/// Prepare an SSH session for a user-initiated close while the SessionMap lock
/// is still held: pre-fill the user-close reason and mark any post-start
/// wrapper verifier as ending so concurrent probes cannot emit a stale notice.
fn prepare_ssh_user_close(session: &SshSession) {
    mark_user_close(&session.disconnect_reason);
    if let Some(ref verifier) = session.wrapper_verifier {
        verifier.mark_ending();
    }
}

/// Take the SSH session for `tab_id` out of the map for an explicit
/// disconnect. Non-SSH entries sharing the id space (a local PTY) stay
/// registered: local teardown is pty_destroy's job, and dropping the entry
/// here would orphan the child process. The user-close reason is pre-filled
/// while the guard is still held, so nothing can observe the session as gone
/// without its shutdown cause; the caller drops/awaits it only after the guard
/// is released. Split from ssh_disconnect's IPC layer for unit testing.
fn take_ssh_for_disconnect(
    map: &mut HashMap<String, SessionType>,
    tab_id: &str,
) -> Option<SshSession> {
    match map.remove(tab_id) {
        Some(SessionType::Ssh(session)) => {
            // disconnected() keeps a label that is already present, and russh's
            // Error::Disconnect carries no information, so label the close
            // before the session can become unreachable.
            prepare_ssh_user_close(&session);
            Some(session)
        }
        other => {
            // Put a non-SSH entry back under the same lock: to everyone else
            // it was never gone.
            if let Some(session) = other {
                map.insert(tab_id.to_string(), session);
            }
            None
        }
    }
}

fn reject_pending_hostkey_decision(decision_state: &KeyDecisionMap, key: &str) {
    if key.is_empty() {
        return;
    }
    if let Some(tx) = decision_state.lock().remove(key) {
        let _ = tx.send(HostKeyDecision {
            accept: false,
            trust: false,
        });
    }
}

/// Cancel an in-flight SSH attempt (identity-scoped by `tab_id` or fallback
/// `attempt_id`) and reject any pending hostkey decision holding `check_server_key`
/// open so the attempt unblocks and exits promptly.
fn cancel_pending_and_reject_hostkey(
    pending_state: &PendingMap,
    decision_state: &KeyDecisionMap,
    tab_id: &str,
    attempt_id: &str,
) {
    if !tab_id.is_empty() || !attempt_id.is_empty() {
        let selector = if !tab_id.is_empty() {
            PendingSelector::Backend(tab_id)
        } else {
            PendingSelector::Attempt(attempt_id)
        };
        if let Some(cancelled_backend) = cancel_pending(&mut *pending_state.lock(), selector) {
            reject_pending_hostkey_decision(decision_state, &cancelled_backend);
            if cancelled_backend == tab_id {
                return;
            }
        }
    }
    reject_pending_hostkey_decision(decision_state, tab_id);
}

#[tauri::command]
pub async fn ssh_disconnect(
    app: AppHandle,
    state: State<'_, SessionMap>,
    decision_state: State<'_, KeyDecisionMap>,
    pending_state: State<'_, PendingMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let attempt_id = params
        .get("attemptId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Cancel the in-flight attempt (on a mid-connect reconnect the old task
    // exits here, so no duplicate session) and reject any suspended hostkey decision.
    cancel_pending_and_reject_hostkey(&pending_state, &decision_state, &tab_id, &attempt_id);
    // Take the session out under the lock, then tear it down after the guard is
    // gone: dropping it stops the writer task and must never run while every
    // other session's input waits on this map.
    let removed = {
        let mut map = state.lock();
        take_ssh_for_disconnect(&mut map, &tab_id)
    };
    let close_plan = removed.map(|session| close_plan_for_session(SessionType::Ssh(session)));
    if let Some(SessionClosePlan::Ssh {
        handle,
        cancels,
        wrapper_verifier,
        reason,
        announced,
    }) = close_plan
    {
        finish_user_closed_ssh_session(
            &app,
            &tab_id,
            &handle,
            cancels,
            wrapper_verifier,
            &reason,
            &announced,
        )
        .await;
    }
    Ok(json!({ "ok": true }))
}

// The user's decision on a host key change: accept (connect/refuse), trust (update known_hosts).
// Also used to force-reject on tab close / window exit, otherwise check_server_key hangs forever
#[tauri::command]
pub fn ssh_hostkey_decision(
    decision_state: State<'_, KeyDecisionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let accept = params
        .get("accept")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let trust = params
        .get("trust")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if let Some(tx) = decision_state.lock().remove(&tab_id) {
        let _ = tx.send(HostKeyDecision { accept, trust });
    }
    Ok(json!({ "ok": true }))
}

// ── Unified commands: pty_input, pty_resize, pty_destroy ──

#[tauri::command]
pub async fn pty_input(state: State<'_, SessionMap>, args: Vec<Value>) -> Result<(), String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let data = params
        .get("data")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    enum InputSender {
        Local(mpsc::Sender<LocalInput>),
        Ssh(mpsc::Sender<Vec<u8>>),
    }
    let writer_tx = {
        let map = state.lock();
        match map.get(&tab_id) {
            Some(SessionType::Local(s)) => InputSender::Local(s.writer_tx.clone()),
            Some(SessionType::Ssh(s)) => InputSender::Ssh(s.writer_tx.clone()),
            None => return Err(format!("no session for {}", tab_id)),
        }
    };
    match writer_tx {
        InputSender::Local(tx) => {
            let bytes = data.len();
            let requested_op = params
                .get("diagnosticInputId")
                .and_then(Value::as_u64)
                .filter(|v| *v > 0 && *v <= 9_007_199_254_740_991);
            let trace = native_trace::input(&tab_id, bytes, requested_op);
            native_trace::input_stage(&tab_id, "channel-wait", bytes, trace, None);
            let result = tx
                .send(LocalInput {
                    data: data.into_bytes(),
                    trace,
                })
                .await;
            native_trace::input_stage(
                &tab_id,
                "channel-accepted",
                bytes,
                trace,
                Some(result.is_ok()),
            );
            result.map_err(|_| "local input channel closed".to_string())?;
        }
        InputSender::Ssh(tx) => {
            tx.send(data.into_bytes())
                .await
                .map_err(|e| format!("channel closed: {e}"))?;
        }
    }
    Ok(())
}

/// What pty_resize acts on after leaving the session-map lock: a cloned local
/// master handle or an SSH resize channel. Split from the command's IPC layer
/// for unit testing.
enum ResizeTarget {
    Local(Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>),
    Ssh(mpsc::Sender<(u16, u16)>),
}

/// Resolve the resize target for `tab_id` while holding the session-map lock
/// only for the lookup/handle clone. ConPTY's resize is a synchronous
/// ResizePseudoConsole syscall whose cost grows with the console buffer, so
/// resizing under the map lock would stall pty_input (same lock) and block
/// key echo for every session during a resize burst. Split from pty_resize's
/// IPC layer for unit testing; returns None when the id belongs to an
/// in-flight SSH attempt whose size was cached on the pending entry instead.
fn session_resize_target(
    map: &SessionMap,
    pending: &PendingMap,
    tab_id: &str,
    size: (u16, u16),
) -> Option<ResizeTarget> {
    let map_guard = map.lock();
    match map_guard.get(tab_id) {
        Some(SessionType::Local(session)) => Some(ResizeTarget::Local(session.master.clone())),
        Some(SessionType::Ssh(session)) => Some(ResizeTarget::Ssh(session.resize_tx.clone())),
        None => {
            // SSH handshake still in flight (the renderer fits and reports the
            // size right after ssh-connecting, long before the session is
            // registered): cache it on the pending attempt so ssh_connect can
            // open the PTY at the real size instead of 80x24.
            drop(map_guard);
            cache_pending_size(&mut pending.lock(), tab_id, size);
            None
        }
    }
}

#[tauri::command]
pub async fn pty_resize(
    state: State<'_, SessionMap>,
    pending_state: State<'_, PendingMap>,
    args: Vec<Value>,
) -> Result<(), String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
    let rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
    // Async command + spawn_blocking keep the syscall off the window's UI
    // thread too: a resize burst (drag settle, maximize/restore, tab switches)
    // fires once per pane, and N synchronous ConPTY calls on the UI thread
    // would stall input delivery for their whole duration.
    match session_resize_target(&state, &pending_state, &tab_id, (cols, rows)) {
        Some(ResizeTarget::Local(master)) => {
            tokio::task::spawn_blocking(move || {
                master.lock().resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
            })
            .await
            .map_err(|e| format!("resize task failed: {e}"))?
            .map_err(|e| format!("resize failed: {e}"))?;
        }
        Some(ResizeTarget::Ssh(resize_tx)) => {
            let _ = resize_tx.try_send((cols, rows));
        }
        None => {}
    }
    Ok(())
}

/// What a removed session still needs after the map lock is released.
enum SessionClosePlan {
    Local(PtySession),
    Ssh {
        handle: Arc<russh::client::Handle<SshHandler>>,
        cancels: TransferCancels,
        wrapper_verifier: Option<CwdWrapperVerifier>,
        reason: Arc<Mutex<Option<String>>>,
        announced: Arc<AtomicBool>,
    },
}

/// Turn a session that is already out of the map into the work to run after the
/// lock is released. The local child kill is a quick TerminateProcess; the
/// blocking part is the ConPTY handle drop inside the returned plan, which the
/// caller performs on the blocking pool. The SSH branch stops the session's
/// writer task by dropping it; the caller awaits verifier/cancel/disconnect/emit.
fn close_plan_for_session(session: SessionType) -> SessionClosePlan {
    match session {
        SessionType::Local(mut session) => {
            // Release any high-water-parked reader thread before terminating
            // the child and dropping the ConPTY master handle.
            session.outbox.finish();
            let _ = session.child.kill();
            SessionClosePlan::Local(session)
        }
        SessionType::Ssh(mut session) => {
            let handle = session.handle.clone();
            let cancels = session.transfer_cancels.clone();
            let wrapper_verifier = session.wrapper_verifier.take();
            let reason = Arc::clone(&session.disconnect_reason);
            let announced = Arc::clone(&session.disconnected_announced);
            // Dropping the session drops the writer_tx, which stops the writer
            // task; the reader task may see EOF first, and the shared
            // announcement flag keeps the two emitters to a single event.
            drop(session);
            SessionClosePlan::Ssh {
                handle,
                cancels,
                wrapper_verifier,
                reason,
                announced,
            }
        }
    }
}

/// Remove `tab_id` from the session map, run `prepare` on the removed entry
/// while the guard is still held, then run `close` only after the guard is
/// released. `prepare` may take a per-session lock (map -> per-session lock is
/// the only nesting taken under the session map); it must be quick and must
/// never re-enter the map, since parking_lot locks are not reentrant. Teardown
/// must never run under the map lock:
/// dropping a local session closes ConPTY, and `ClosePseudoConsole` waits for
/// conhost to exit (without a bound on Windows builds before 11 24H2), while
/// every other session's pty_input / pty_resize / pty_create needs the same
/// lock — one slow close would freeze input in all tabs (issue #55). Generic so
/// the lock discipline can be unit-tested with a fake session whose drop
/// blocks.
fn take_session_for_close<V, T>(
    map: &Arc<Mutex<HashMap<String, V>>>,
    tab_id: &str,
    prepare: impl FnOnce(&V),
    close: impl FnOnce(V) -> T,
) -> Option<T> {
    let mut guard = map.lock();
    let removed = guard.remove(tab_id)?;
    prepare(&removed);
    // Release the guard before teardown, even when the removed value's Drop is
    // what blocks.
    drop(guard);
    Some(close(removed))
}

async fn teardown_ssh_session<H: russh::client::Handler + 'static>(
    handle: &russh::client::Handle<H>,
    cancels: TransferCancels,
    wrapper_verifier: Option<CwdWrapperVerifier>,
    close_reason: &str,
) {
    if let Some(verifier) = wrapper_verifier {
        verifier.finish().await;
    }
    // Cancel in-flight SFTP transfers first so their tasks drop temp files and
    // release the handle before the channel goes away; the helper waits briefly
    // for the registry to drain.
    cancel_sftp_transfers(&cancels).await;
    disconnect_ssh_handle_bounded(handle, close_reason).await;
}

/// Finish tearing down an SSH session closed by the user (`ssh_disconnect` or
/// `pty_destroy`): finish any pending followCwd wrapper cleanup while the
/// transport is still open, drain active SFTP transfers, send a bounded
/// transport disconnect, and emit the single ssh-disconnected event.
async fn finish_user_closed_ssh_session(
    app: &AppHandle,
    tab_id: &str,
    handle: &russh::client::Handle<SshHandler>,
    cancels: TransferCancels,
    wrapper_verifier: Option<CwdWrapperVerifier>,
    reason: &Arc<Mutex<Option<String>>>,
    announced: &AtomicBool,
) {
    teardown_ssh_session(handle, cancels, wrapper_verifier, "ZTerm closed").await;
    emit_ssh_disconnected(app, tab_id, None, None, reason, announced);
}

/// Finish tearing down an SSH session reaped by its channel reader: finish any
/// pending followCwd wrapper verification while SFTP is still reachable, drain
/// active SFTP transfers, and send a bounded transport disconnect so the remote
/// sshd exits even when an SFTP channel outlives the shell.
async fn finish_reaped_ssh_session<H: russh::client::Handler + 'static>(
    handle: &russh::client::Handle<H>,
    cancels: TransferCancels,
    wrapper_verifier: Option<CwdWrapperVerifier>,
) {
    teardown_ssh_session(handle, cancels, wrapper_verifier, "ZTerm shell ended").await;
}

/// Remove the map entry this reader served, if it is still the same SSH
/// session. Identity (not the tab id alone) decides: a successor attempt may
/// already have registered under the same tab id, and a local session must
/// never be reaped by a dead SSH reader.
fn reap_reader_session(
    state: &SessionMap,
    tab_id: &str,
    handle: &Arc<russh::client::Handle<SshHandler>>,
) -> Option<SessionType> {
    let mut map = state.lock();
    take_matching_session(
        &mut map,
        tab_id,
        |session| matches!(session, SessionType::Ssh(s) if Arc::ptr_eq(&s.handle, handle)),
    )
}

/// Remove `tab_id` from the session map when `matches` accepts the entry. The
/// caller drops the returned session only after releasing the map guard:
/// dropping stops the writer task and may close the connection.
fn take_matching_session<V, F>(map: &mut HashMap<String, V>, tab_id: &str, matches: F) -> Option<V>
where
    F: FnOnce(&V) -> bool,
{
    if map.get(tab_id).is_some_and(matches) {
        map.remove(tab_id)
    } else {
        None
    }
}

#[tauri::command]
pub async fn pty_destroy(
    app: AppHandle,
    state: State<'_, SessionMap>,
    decision_state: State<'_, KeyDecisionMap>,
    pending_state: State<'_, PendingMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let attempt_id = params
        .get("attemptId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Cancel any in-flight SSH attempt and reject its pending hostkey decision.
    cancel_pending_and_reject_hostkey(&pending_state, &decision_state, &tab_id, &attempt_id);
    // Take the session out under the lock, then close it after the guard is
    // gone: ClosePseudoConsole (Local) and the russh disconnect (Ssh) can block
    // or await, and must not stall every other session's input (issue #55).
    let close_plan = take_session_for_close(
        &state,
        &tab_id,
        |session| {
            // Label a user close before the session can leave the map, so the
            // handler's disconnected() cannot win with a generic error.
            if let SessionType::Ssh(session) = session {
                prepare_ssh_user_close(session);
            }
        },
        close_plan_for_session,
    );
    match close_plan {
        Some(SessionClosePlan::Local(session)) => {
            // The blocking part of a local tab close is the ConPTY handle drop:
            // ClosePseudoConsole waits for conhost to exit. Run it on the
            // blocking pool so it never occupies an async worker.
            let _ = tokio::task::spawn_blocking(move || drop(session)).await;
        }
        Some(SessionClosePlan::Ssh {
            handle,
            cancels,
            wrapper_verifier,
            reason,
            announced,
        }) => {
            finish_user_closed_ssh_session(
                &app,
                &tab_id,
                &handle,
                cancels,
                wrapper_verifier,
                &reason,
                &announced,
            )
            .await;
        }
        None => {}
    }
    Ok(json!({ "tabId": tab_id }))
}

// ── Config persistence commands ──

#[tauri::command]
pub async fn save_last_tabs(args: Vec<Value>) -> Result<(), String> {
    let tabs = args.into_iter().next().unwrap_or(json!([]));
    // Runs every 15s carrying full scrollback payloads: keep the config read +
    // rewrite off the window UI thread on the FIFO writer queue.
    enqueue_config_write(move || {
        let mut config = load_config();
        if let Value::Object(ref mut c) = config {
            c.insert("lastTabs".into(), tabs);
        }
        save_config(&config)
    })
    .await
}

fn apply_appearance(config: &mut Value, appearance: Value) {
    if let Value::Object(ref mut c) = config {
        c.insert("appearance".into(), appearance);
    }
}

#[tauri::command]
pub async fn save_appearance(args: Vec<Value>) -> Result<(), String> {
    let appearance = args.into_iter().next().unwrap_or(json!({}));
    enqueue_config_write(move || {
        let mut config = load_config();
        apply_appearance(&mut config, appearance);
        save_config(&config)
    })
    .await
}

// ── Window state persistence (Tabby-style: remember last position/size/maximized state) ──

#[derive(Clone)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

// Parse window state from a config value (pure function, split from file IO for unit tests; missing/wrong-typed fields → None)
fn window_state_from_config(config: &Value) -> Option<WindowState> {
    let w = config.get("window")?;
    Some(WindowState {
        x: w.get("x")?.as_i64()? as i32,
        y: w.get("y")?.as_i64()? as i32,
        width: w.get("width")?.as_i64()? as u32,
        height: w.get("height")?.as_i64()? as u32,
        maximized: w
            .get("maximized")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    })
}

fn window_state_to_config(state: &WindowState) -> Value {
    json!({
        "x": state.x,
        "y": state.y,
        "width": state.width,
        "height": state.height,
        "maximized": state.maximized,
    })
}

pub fn load_window_state() -> Option<WindowState> {
    window_state_from_config(&load_config_blocking())
}

pub fn save_window_state(state: &WindowState) {
    let state = state.clone();
    // Enqueue onto the FIFO config writer so CloseRequested never stalls the
    // UI thread on CONFIG_WRITE_LOCK; quit_ready drains with a bounded timeout.
    if let Err(e) = enqueue_config_write_detached("save-window-state", false, move || {
        let mut config = load_config();
        if let Value::Object(ref mut c) = config {
            c.insert("window".into(), window_state_to_config(&state));
        }
        save_config(&config)
    }) {
        eprintln!("[zterm] save-window-state enqueue failed: {e}");
    }
}

// Called once the renderer has loaded (window-shown listener registered): restore window
// state → show the window → tell it to play the startup animation. Renderer-initiated instead
// of the main process's on_page_load, so the listener is guaranteed ready when the event fires — a lost event would leave the splash stuck on screen
#[tauri::command]
pub async fn renderer_ready(app: AppHandle) -> Result<(), String> {
    if crate::background_e2e::renderer_ready() {
        return Ok(());
    }
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    let ws = window_state_from_config(&load_config_async().await);
    // If the main process's 5s fallback already showed the window (renderer-ready arrived late), only restore state; don't re-emit the fade-in
    let already_visible = window.is_visible().unwrap_or(false);
    apply_window_state(&window, ws);
    if already_visible {
        return Ok(());
    }
    // Show the window once state is applied (maximize/size already set, no flash)
    let _ = window.show();
    // Tell the renderer to play the startup animation (its listener is registered, so the event cannot be lost)
    let _ = app.emit("window-shown", json!({}));
    Ok(())
}

fn apply_window_state(window: &tauri::WebviewWindow, ws: Option<WindowState>) {
    if let Some(ws) = ws {
        if window_position_visible(ws.x, ws.y, ws.width, ws.height, window) {
            let _ = window.set_position(tauri::PhysicalPosition::new(ws.x, ws.y));
            let _ = window.set_size(tauri::PhysicalSize::new(ws.width, ws.height));
        }
        if ws.maximized {
            let _ = window.maximize();
        }
    }
}

pub(crate) fn restore_window_state(window: &tauri::WebviewWindow) {
    apply_window_state(window, load_window_state());
}

// Monitor rectangle (plain data, unit-testable)
struct MonitorRect {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}

// Whether the window center falls inside any monitor rectangle (pure function, split from window handles for unit tests)
fn center_on_any_monitor(cx: i32, cy: i32, monitors: &[MonitorRect]) -> bool {
    monitors
        .iter()
        .any(|m| cx >= m.x && cx < m.x + m.w as i32 && cy >= m.y && cy < m.y + m.h as i32)
}

// Whether the window position falls inside any monitor's visible area (checked before
// restoring a position, so a changed monitor layout cannot make the window "disappear"; conservatively visible when monitors cannot be enumerated)
pub fn window_position_visible(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    window: &tauri::WebviewWindow,
) -> bool {
    if let Ok(monitors) = window.available_monitors() {
        if monitors.is_empty() {
            return true;
        }
        let rects: Vec<MonitorRect> = monitors
            .iter()
            .map(|m| MonitorRect {
                x: m.position().x,
                y: m.position().y,
                w: m.size().width,
                h: m.size().height,
            })
            .collect();
        return center_on_any_monitor(x + (width as i32) / 2, y + (height as i32) / 2, &rects);
    }
    true
}

// ── Window control commands ──

#[tauri::command]
pub fn window_minimize(app: AppHandle) -> Result<(), String> {
    crate::background_e2e::require_released()?;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.minimize();
    }
    Ok(())
}

#[tauri::command]
pub fn window_maximize(app: AppHandle) -> Result<(), String> {
    crate::background_e2e::require_released()?;
    if let Some(w) = app.get_webview_window("main") {
        let maximized = w.is_maximized().unwrap_or(false);
        if maximized {
            let _ = w.unmaximize();
        } else {
            let _ = w.maximize();
        }
        // Tell the renderer to update the icon
        let _ = app.emit("window-state-changed", json!({ "maximized": !maximized }));
    }
    Ok(())
}

#[tauri::command]
pub fn window_close(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.close();
    }
}

/// Restore, show (if hidden), and focus the window before presenting a
/// quit-blocking modal prompt (such as active-transfer or save-failure
/// confirmation) so closing from the Windows taskbar while minimized never
/// leaves the prompt stranded off-screen.
///
/// Verified against tao 0.35.3 (`platform_impl/windows/{window,window_state,event_loop}.rs`):
/// - `unminimize()` (`set_minimized(false)`) syncs `WindowFlags::MINIMIZED`
///   in-place from Win32 `IsIconic(hwnd)` before diffing to `false`. When the
///   window is not iconic (including a currently maximized window), `old_flags
///   == new_flags` so `WindowFlags::apply_diff` returns early with zero
///   `ShowWindow` calls (never calling `SW_RESTORE` on a maximized window).
///   When iconic, `apply_diff` runs `ShowWindow(SW_RESTORE)` (restoring a
///   previously maximized window back to maximized via `WPF_RESTORETOMAXIMIZED`).
///   Calling `unminimize()` unconditionally also heals stale cached
///   `WindowFlags::MINIMIZED` flags left behind by OS restore paths (`Win+D`,
///   `Win+Shift+M`, `SetWindowPlacement`, or `WM_SYSCOMMAND` with low-4-bit
///   flags), which would otherwise make `set_focus()` silently skip
///   `force_window_active(hwnd)`.
/// - `is_visible()` queries Win32 `IsWindowVisible(hwnd)`. `show()` diffs
///   `WindowFlags::VISIBLE` and uses `ShowWindow(SW_SHOW)` (and `SW_MAXIMIZE`
///   when `MAXIMIZED` is set, never `SW_RESTORE`). Checking visibility strictly
///   after `unminimize()` also covers a hidden+minimized window, because tao's
///   `apply_diff` calls `ShowWindow(SW_HIDE)` whenever `VISIBLE` is false.
/// - `set_focus()` calls `force_window_active(hwnd)` only when tao observes
///   `VISIBLE && !MINIMIZED`, so it runs last.
fn reveal_window_for_prompt_with<Unmin, IsVis, Show, Focus>(
    unminimize: Unmin,
    is_visible: IsVis,
    show: Show,
    set_focus: Focus,
) where
    Unmin: FnOnce(),
    IsVis: FnOnce() -> bool,
    Show: FnOnce(),
    Focus: FnOnce(),
{
    unminimize();
    if !is_visible() {
        show();
    }
    set_focus();
}

#[tauri::command]
pub fn reveal_window_for_prompt(app: AppHandle) -> Result<(), String> {
    if crate::background_e2e::enabled() {
        return Ok(());
    }
    if let Some(w) = app.get_webview_window("main") {
        reveal_window_for_prompt_with(
            || {
                let _ = w.unminimize();
            },
            || w.is_visible().unwrap_or(false),
            || {
                let _ = w.show();
            },
            || {
                let _ = w.set_focus();
            },
        );
    }
    Ok(())
}

// ── Quick Commands ──

#[tauri::command]
pub async fn get_quick_commands(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    let config = load_config_async().await;
    // Emit null when the quickCommands key is absent (first run — the renderer
    // seeds defaults) and the stored value otherwise, so an explicitly cleared
    // list ([]) is distinguishable from a never-saved one.
    let cmds = config.get("quickCommands").cloned().unwrap_or(Value::Null);
    let _ = app.emit("quick-commands", cmds);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn save_quick_commands(args: Vec<Value>) -> Result<Value, String> {
    let commands = args.into_iter().next().unwrap_or(json!([]));
    enqueue_config_write_detached("save-quick-commands", true, move || {
        let mut config = load_config();
        if let Value::Object(ref mut c) = config {
            c.insert("quickCommands".into(), commands);
        }
        save_config(&config)
    })?;
    Ok(json!({ "ok": true }))
}

// ── Highlight Rules ──

#[tauri::command]
pub async fn get_highlight_rules(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    let config = load_config_async().await;
    let _ = app.emit("highlight-rules", highlight_rules_payload(&config));
    Ok(json!({ "ok": true }))
}

/// Build the `highlight-rules` event payload. Same absent-vs-empty contract
/// as get_quick_commands: `rules` is null when the highlightRules key was
/// never saved (first run — the renderer seeds defaults) and the stored value
/// otherwise, so an explicitly cleared list ([]) stays distinguishable from a
/// never-saved one. Split from get_highlight_rules for unit testing.
fn highlight_rules_payload(config: &Value) -> Value {
    let rules = config.get("highlightRules").cloned().unwrap_or(Value::Null);
    let enabled = config
        .get("highlightEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let alt_disable = config
        .get("highlightAlternateDisable")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    json!({ "rules": rules, "settings": { "highlightEnabled": enabled, "highlightAlternateDisable": alt_disable } })
}

#[tauri::command]
pub fn save_highlight_rules(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    enqueue_config_write_detached("save-highlight-rules", true, move || {
        let mut config = load_config();
        if let Value::Object(ref mut c) = config {
            if let Some(rules) = params.get("rules") {
                c.insert("highlightRules".into(), rules.clone());
            }
            if let Some(settings) = params.get("settings") {
                if let Some(enabled) = settings.get("highlightEnabled") {
                    c.insert("highlightEnabled".into(), enabled.clone());
                }
                if let Some(alt) = settings.get("highlightAlternateDisable") {
                    c.insert("highlightAlternateDisable".into(), alt.clone());
                }
            }
        }
        save_config(&config)
    })?;
    Ok(json!({ "ok": true }))
}

// ── Terminal Settings ──

#[tauri::command]
pub async fn save_terminal_settings(args: Vec<Value>) -> Result<Value, String> {
    let settings = args.into_iter().next().unwrap_or(json!({}));
    enqueue_config_write(move || {
        let mut config = load_config();
        if let Value::Object(ref mut c) = config {
            c.insert("terminal".into(), settings);
        }
        save_config(&config)?;
        Ok(json!({ "ok": true }))
    })
    .await
}

// ── SSH Profiles ──

#[tauri::command]
pub async fn save_ssh_profiles(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let profiles = params.get("sshProfiles").cloned().unwrap_or(json!([]));
    let dirs = account_dirs()?;
    save_ssh_profiles_with_dirs(dirs, profiles).await?;
    // The renderer listens for the ssh-profiles-saved event to refresh its UI
    let _ = app.emit("ssh-profiles-saved", json!({}));
    Ok(json!({ "ok": true }))
}

/// Replace the whole profile list under the config write lock. Async because
/// sync commands run on the window thread: this path reads and rewrites
/// config.json.
async fn save_ssh_profiles_with_dirs(dirs: AccountDirs, profiles: Value) -> Result<(), String> {
    enqueue_config_write(move || {
        // Resolve the paths under the lock: changing the data directory
        // updates the anchor config's `dataDir` pointer, so a path captured
        // earlier could target a directory that is no longer current.
        save_ssh_profiles_in(&dirs.config_path(), &dirs.anchor_config_path(), profiles)
    })
    .await
}

fn save_ssh_profiles_in(
    primary: &std::path::Path,
    anchor: &std::path::Path,
    profiles: Value,
) -> Result<(), String> {
    let mut config = load_config_from(primary, anchor);
    if let Value::Object(ref mut c) = config {
        c.insert("sshProfiles".into(), profiles);
    }
    save_config_to(primary, anchor, &config)
}

// ── Shortcuts ──

#[tauri::command]
pub fn save_shortcuts(args: Vec<Value>) -> Result<Value, String> {
    let shortcuts = args.into_iter().next().unwrap_or(json!({}));
    enqueue_config_write_detached("save-shortcuts", true, move || {
        let mut config = load_config();
        if let Value::Object(ref mut c) = config {
            c.insert("shortcuts".into(), shortcuts);
        }
        save_config(&config)
    })?;
    Ok(json!({ "ok": true }))
}

// ── Settings persistence (load at startup) ──

#[tauri::command]
pub async fn load_settings(args: Vec<Value>) -> Value {
    let _ = args;
    let config = load_config_async().await;
    json!({
        "terminal": config.get("terminal").cloned().unwrap_or(json!({})),
        "appearance": config.get("appearance").cloned().unwrap_or(json!({})),
        "shortcuts": config.get("shortcuts").cloned().unwrap_or(json!({})),
    })
}

// ── Shell / Font / Info ──

// Find an executable in PATH (returns all matches, used for git.exe-based derivation)
fn which_all(exe: &str) -> Vec<String> {
    let path = std::env::var("PATH").unwrap_or_default();
    let mut out = Vec::new();
    for dir in path.split(';') {
        let dir = dir.trim().trim_matches('"');
        if dir.is_empty() {
            continue;
        }
        let p = std::path::PathBuf::from(dir).join(exe);
        if p.exists() {
            out.push(p.to_string_lossy().to_string());
            continue;
        }
        if !exe.to_lowercase().ends_with(".exe") {
            let mut p2 = p.clone();
            p2.set_extension("exe");
            if p2.exists() {
                out.push(p2.to_string_lossy().to_string());
            }
        }
    }
    out
}

fn path_which(exe: &str) -> Option<String> {
    which_all(exe).into_iter().next()
}

// Read a registry string value (Win32 API, avoids spawning a reg.exe console subprocess that would slow startup)
fn reg_get_string(
    hive: winapi::shared::minwindef::HKEY,
    subkey: &str,
    value: &str,
) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::winreg::{RegGetValueW, RRF_RT_REG_SZ};
    let subkey_wide: Vec<u16> = std::ffi::OsStr::new(subkey)
        .encode_wide()
        .chain(Some(0))
        .collect();
    let value_wide: Vec<u16> = std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut buf = [0u16; 1024];
    let mut buf_size = (buf.len() * 2) as u32;
    let ret = unsafe {
        RegGetValueW(
            hive,
            subkey_wide.as_ptr(),
            value_wide.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut _,
            &mut buf_size,
        )
    };
    if ret != 0 || buf_size < 2 {
        return None;
    }
    let len = (buf_size as usize / 2).saturating_sub(1); // drop the trailing NUL
    Some(String::from_utf16_lossy(&buf[..len]))
}

// Local shell auto-detection (parity with the Electron version's detectLocalShells):
// - pwsh: PATH detection
// - Git Bash: registry GitForWindows InstallPath -> common install paths -> derive from git.exe in PATH
// - WSL: PATH detection
fn detect_local_shells() -> Value {
    let mut shells_arr = vec![
        json!({ "id": "powershell", "name": "Windows PowerShell", "type": "local", "command": "powershell.exe", "icon": "local" }),
        json!({ "id": "cmd", "name": "Command Prompt", "type": "local", "command": "cmd.exe", "icon": "local" }),
    ];

    // PowerShell 7 (installed separately; detect via PATH)
    if path_which("pwsh.exe").is_some() {
        shells_arr.push(json!({ "id": "pwsh", "name": "PowerShell", "type": "local", "command": "pwsh.exe", "icon": "local" }));
    }

    // Git Bash candidate paths (in priority order)
    let mut git_bash_candidates: Vec<String> = Vec::new();
    // 1) Registry GitForWindows InstallPath (the official installer always writes it, whatever drive it installs to)
    use winapi::um::winreg::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        if let Some(p) = reg_get_string(hive, "SOFTWARE\\GitForWindows", "InstallPath") {
            if !p.is_empty() {
                git_bash_candidates.push(format!("{p}\\bin\\bash.exe"));
            }
        }
    }
    // 2) Common install paths (ProgramFiles / ProgramFiles(x86) / winget -> LOCALAPPDATA)
    for base in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(dir) = std::env::var(base) {
            let p = if base == "LOCALAPPDATA" {
                format!("{dir}\\Programs\\Git\\bin\\bash.exe")
            } else {
                format!("{dir}\\Git\\bin\\bash.exe")
            };
            git_bash_candidates.push(p);
        }
    }
    // 3) Derive from git.exe in PATH: <root>\cmd\git.exe -> <root>\bin\bash.exe
    for git_path in which_all("git.exe") {
        if let Some(parent) = std::path::Path::new(&git_path).parent() {
            if let Some(grand) = parent.parent() {
                git_bash_candidates.push(
                    grand
                        .join("bin")
                        .join("bash.exe")
                        .to_string_lossy()
                        .to_string(),
                );
            }
        }
    }
    // Dedupe, then take the first that exists
    let mut seen = std::collections::HashSet::new();
    let git_bash = git_bash_candidates.into_iter().find(|p| {
        if seen.contains(p) {
            return false;
        }
        seen.insert(p.clone());
        std::path::PathBuf::from(p).exists()
    });
    if let Some(path) = git_bash {
        shells_arr.push(json!({
            "id": "gitbash", "name": "Git Bash", "type": "local",
            "command": path, "args": ["--login", "-i"], "icon": "term"
        }));
    }

    // WSL
    if path_which("wsl.exe").is_some() {
        shells_arr.push(json!({ "id": "wsl", "name": "WSL", "type": "local", "command": "wsl.exe", "icon": "term" }));
    }

    Value::Array(shells_arr)
}

#[tauri::command]
pub async fn get_local_shells(args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    tokio::task::spawn_blocking(detect_local_shells)
        .await
        .map_err(|e| format!("local shell detection task failed: {e}"))
}

#[tauri::command]
pub async fn get_data_dir_info(args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    // Serialize through the FIFO config queue so anchor pointer reads never
    // race a concurrent set_data_dir or atomic config rename.
    enqueue_config_write(|| {
        // Fails closed with a loud error when no account profile root resolves:
        // the renderer must never be handed a working-directory path.
        let dirs = account_dirs()?;
        let current = dirs.resolve_data_dir().to_string_lossy().to_string();
        let default_dir = dirs.default_data_dir().to_string_lossy().to_string();
        // Custom data dir = the anchor holds a dataDir pointer pointing elsewhere
        let is_custom = anchor_data_dir_pointer(&dirs.anchor_config_path())
            .is_some_and(|dir| dir != default_dir);
        Ok(json!({
            "current": current,
            "defaultDir": default_dir,
            "isCustom": is_custom
        }))
    })
    .await
}

#[tauri::command]
pub async fn set_data_dir(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let dir = params
        .get("dir")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // Explicit opt-in to overwriting a config.json that already lives in the
    // target dir; the renderer confirms with the user before setting it.
    let force = params
        .get("force")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    enqueue_config_write(move || {
        let dirs = match account_dirs() {
            Ok(dirs) => dirs,
            Err(error) => {
                return Ok(json!({ "error": error, "code": "account-unavailable" }));
            }
        };
        Ok(set_data_dir_from_anchor(
            &dirs.anchor_config_path(),
            &dirs.default_data_dir().join("config.json"),
            &dir,
            force,
        ))
    })
    .await
}

fn set_data_dir_from_anchor(
    anchor: &std::path::Path,
    default_config_path: &std::path::Path,
    dir: &str,
    force: bool,
) -> Value {
    // A migration cannot use startup's tolerant resolver: losing an unreadable
    // custom pointer would authorize copying an unrelated default configuration.
    let anchor_value = match std::fs::read_to_string(anchor) {
        Ok(content) => match serde_json::from_str::<Value>(&content) {
            Ok(value) if value.is_object() => value,
            _ => {
                return json!({
                    "error": "the data directory pointer could not be parsed; data directory unchanged",
                    "code": "config-unreadable"
                })
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(error) => {
            return json!({
                "error": format!("the data directory pointer could not be read; data directory unchanged: {error}"),
                "code": "config-unreadable"
            })
        }
    };
    let current_path = match anchor_value.get("dataDir") {
        None => default_config_path.to_path_buf(),
        Some(Value::String(path)) if path.is_empty() => default_config_path.to_path_buf(),
        Some(Value::String(path)) => PathBuf::from(path).join("config.json"),
        Some(_) => {
            return json!({
                "error": "the data directory pointer is not a path string; data directory unchanged",
                "code": "config-unreadable"
            })
        }
    };
    set_data_dir_from(&current_path, anchor, default_config_path, dir, force)
}

// Migration requires a current, readable snapshot. Unlike the normal startup
// loader, this path never backs up or resets corrupt files or mutates a pointer.
fn read_config_for_migration_from(
    path: &std::path::Path,
    anchor: &std::path::Path,
) -> Result<Value, String> {
    let parse = |content: String, source: &std::path::Path, mirror: bool| {
        let raw: Value = serde_json::from_str(&content)
            .map_err(|error| format!("parse {}: {error}", source.display()))?;
        if mirror
            && !raw
                .as_object()
                .is_some_and(|object| object.keys().any(|key| key != "dataDir"))
        {
            return Err(format!(
                "{} has no configuration snapshot to migrate",
                source.display()
            ));
        }
        let (mut config, corrupt) = sanitize_config(raw);
        if corrupt {
            return Err(format!(
                "{} does not contain a configuration object",
                source.display()
            ));
        }
        if let Some(object) = config.as_object_mut() {
            object.remove("dataDir");
        }
        Ok(config)
    };
    let primary_error = match std::fs::read_to_string(path) {
        Ok(content) => return parse(content, path, false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => Some(format!("read {}: {error}", path.display())),
    };
    if path != anchor {
        match std::fs::read_to_string(anchor) {
            Ok(content) => return parse(content, anchor, true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("read {}: {error}", anchor.display())),
        }
    }
    match primary_error {
        Some(error) => Err(error),
        None => Ok(default_config()),
    }
}

fn set_data_dir_from(
    current_path: &std::path::Path,
    anchor_config: &std::path::Path,
    default_dir_config: &std::path::Path,
    dir: &str,
    force: bool,
) -> Value {
    let current_config = match read_config_for_migration_from(current_path, anchor_config) {
        Ok(config) => config,
        Err(error) => {
            return json!({
                "error": format!("the current config could not be read; data directory unchanged: {error}"),
                "code": "config-unreadable"
            })
        }
    };
    if let Some(parent) = anchor_config.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            return json!({ "error": format!("create {}: {error}", parent.display()) });
        }
    }

    if dir.is_empty() {
        // Resetting overwrites whatever config still sits in the default dir
        // (e.g. left there from before the switch to a custom dir): refuse
        // without an explicit force, same as the custom-dir branch below.
        if !force {
            if let Some(err) = data_dir_conflict_error(default_dir_config) {
                return err;
            }
        }
        if let Err(e) = restore_default_data_dir(default_dir_config, anchor_config, &current_config)
        {
            return json!({ "error": e });
        }
    } else {
        // The target must not silently clobber a config that already lives in
        // it (SSH profiles / encrypted passwords would be lost for good).
        if !force {
            if let Some(err) = data_dir_conflict_error(&PathBuf::from(dir).join("config.json")) {
                return err;
            }
        }
        // The target must actually hold the config before the anchor is
        // repointed at it, or an unwritable directory is reported as a
        // successful migration (and the next launch reads factory defaults).
        if let Err(e) = write_config_to_dir(&PathBuf::from(dir), &current_config) {
            return json!({ "error": e });
        }
        let mut anchor: Value = if anchor_config.exists() {
            std::fs::read_to_string(anchor_config)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or(json!({}))
        } else {
            json!({})
        };
        if let Value::Object(ref mut m) = anchor {
            m.insert("dataDir".into(), json!(dir));
        }
        if let Err(e) = atomic_write_config(
            anchor_config,
            &serde_json::to_string_pretty(&anchor).unwrap_or_default(),
        ) {
            return json!({ "error": format!("write {}: {e}", anchor_config.display()) });
        }
    }
    json!({ "ok": true })
}

/// True when the file exists and holds at least one byte; a zero-length
/// remnant (e.g. left by a crash between create and write) counts as absent.
fn config_has_content(path: &std::path::Path) -> bool {
    matches!(std::fs::metadata(path), Ok(m) if m.len() > 0)
}

/// A data-dir switch whose target already holds a non-empty config.json must
/// not overwrite it by default: the SSH profiles and encrypted passwords
/// stored there would be lost. Returns the command's error payload (message
/// plus a stable code the renderer can offer a confirm-and-force retry on),
/// or None when the switch may proceed. Split from set_data_dir for unit
/// testing.
fn data_dir_conflict_error(target_config: &std::path::Path) -> Option<Value> {
    if config_has_content(target_config) {
        Some(json!({
            "error": format!(
                "{} already contains a config.json; retry with force to overwrite it",
                target_config.display()
            ),
            "code": "target-config-exists"
        }))
    } else {
        None
    }
}

/// Write `config` as <dir>/config.json, creating the directory first. Split
/// from set_data_dir for unit testing; any IO failure is reported so the
/// caller can abort before repointing the anchor at an unusable directory.
fn write_config_to_dir(dir: &std::path::Path, config: &Value) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let path = dir.join("config.json");
    atomic_write_config(
        &path,
        &serde_json::to_string_pretty(config).unwrap_or_default(),
    )
    .map_err(|e| format!("write {}: {e}", path.display()))
}

/// Reset-to-default data dir: carry the effective settings back, or everything
/// changed while on the custom dir is silently abandoned (the forward branch
/// copies the config into the new dir; the reset branch must be symmetric).
/// The primary copy goes to the default data dir; the anchor keeps a full copy
/// as the fallback mirror load_config reads when the default dir has no config
/// (covers a default dir that is not writable either). Both writes are
/// verified and reported, symmetric with the forward branch's
/// write_config_to_dir check: reporting an unwritable target as success would
/// resurrect the stale pre-switch config on the next launch and silently drop
/// the custom-dir era's settings. Split from set_data_dir's env path
/// resolution for unit testing.
fn restore_default_data_dir(
    default_config_path: &std::path::Path,
    anchor_config: &std::path::Path,
    current_config: &Value,
) -> Result<(), String> {
    let mut clean = current_config.clone();
    if let Value::Object(ref mut m) = clean {
        m.remove("dataDir");
    }
    if let Some(parent) = default_config_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // Failing here leaves the anchor's dataDir pointer untouched, so the app
    // keeps running on the (working) custom dir instead of a half-migrated one.
    atomic_write_config(
        default_config_path,
        &serde_json::to_string_pretty(&clean).unwrap_or_default(),
    )
    .map_err(|e| format!("write {}: {e}", default_config_path.display()))?;
    let existing = std::fs::read_to_string(anchor_config)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let mut anchor = anchor_fallback_content(existing, &clean);
    if let Value::Object(ref mut m) = anchor {
        m.remove("dataDir");
    }
    atomic_write_config(
        anchor_config,
        &serde_json::to_string_pretty(&anchor).unwrap_or_default(),
    )
    .map_err(|e| format!("write {}: {e}", anchor_config.display()))
}

#[tauri::command]
pub fn get_about_info(args: Vec<Value>) -> Value {
    let _ = args;
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "electron": "Tauri 2",
        "xterm": "xterm.js",
        "russh": "russh 0.60"
    })
}

// ── Update check (GitHub Releases, check-only) ──

#[tauri::command]
pub async fn check_update(args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    tokio::task::spawn_blocking(|| {
        let proxy = update_proxy_choice().map_err(|e| format!("update: {e}"))?;
        let http = WinHttpRelease { proxy };
        check_update_with(&http, env!("CARGO_PKG_VERSION"))
    })
    .await
    .map_err(|e| format!("update check task: {e}"))?
}

fn check_update_with(http: &dyn ReleaseHttp, current: &str) -> Result<Value, String> {
    let channel = UpdateChannel::for_version(current);
    let Some(resolved) = resolve_latest_update_for_channel(http, current, channel)? else {
        // The repo has no published release on this channel yet — a state, not a failure.
        return Ok(json!({
            "current": current,
            "latest": Value::Null,
            "none": true,
            "channel": channel.as_str(),
        }));
    };
    let tag = resolved.tag;
    if !is_valid_tag(&tag) {
        return Err(format!("update check failed: invalid release tag '{tag}'"));
    }
    if channel == UpdateChannel::Stable && !is_stable_tag(&tag) {
        return Err(format!(
            "update check failed: release '{tag}' is a pre-release; stable channel only"
        ));
    }
    let latest = tag.trim_start_matches(['v', 'V']).to_string();
    let is_prerelease = !is_stable_tag(&tag);
    let newer = resolved.newer;
    // Installer reuse across restarts: when a verified setup exe for this
    // release is already in the download dir, report ready so the UI can jump
    // straight to "restart & install". A release without a usable x64 asset
    // still reports newer (the manual release page remains reachable), while an
    // explicit channel-policy rejection (draft, or pre-release on stable) fails
    // closed.
    let mut rate_limited = false;
    let mut asset_error: Option<String> = None;
    let info = if newer {
        let resolution = resolved
            .asset
            .unwrap_or_else(|| resolve_release_asset_for_channel(http, &tag, channel));
        if resolution.rejected {
            let reason = resolution.error.unwrap_or_else(|| match channel {
                UpdateChannel::Stable => {
                    "release is a pre-release or draft; stable channel only".to_string()
                }
                UpdateChannel::Prerelease => "release is a draft".to_string(),
            });
            return Err(format!("update check failed: {reason}"));
        }
        rate_limited = resolution.limited.is_some();
        match resolution.asset {
            Some(asset) => asset_info(asset),
            None => {
                if !rate_limited {
                    asset_error = resolution.error;
                }
                NewerAssetInfo::default()
            }
        }
    } else {
        NewerAssetInfo::default()
    };
    // Seed the state machine from the on-disk installer, otherwise
    // apply_update (which requires the Ready phase) would refuse the very
    // installer this ready flag advertises — the card would deadlock.
    seed_ready_from_check(&tag, &info);
    Ok(json!({
        "current": current,
        "latest": latest,
        "tag": tag,
        "url": format!("https://github.com/ZouDongj/ZTerm/releases/tag/{tag}"),
        "newer": newer,
        "isPrerelease": is_prerelease,
        "channel": channel.as_str(),
        "asset_name": info.name,
        "asset_size": info.size,
        "ready": info.ready,
        "download_available": info.name.is_some(),
        "rate_limited": rate_limited,
        "asset_error": asset_error,
    }))
}

// ── In-app update download & apply ──
// Flow: check_update reports a newer release -> the user clicks download ->
// download_update streams the x64 NSIS setup exe to %TEMP%\zterm-update and
// verifies its sha256 against the GitHub asset digest -> apply_update launches
// it (passive /P /UPDATE /R /AllUsers|/CurrentUser) and exits so the installer can overwrite us.

/// Directory holding downloaded installers (survives an app restart, so a
/// previously verified installer can be reused without re-downloading).
fn update_download_dir() -> PathBuf {
    std::env::temp_dir().join("zterm-update")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdateDlPhase {
    Idle,
    Downloading,
    Ready,
    Failed,
}

#[derive(Debug, Clone)]
struct UpdateDlState {
    phase: UpdateDlPhase,
    attempt: u64,
    tag: String,
    file_name: String,
    sha256: String,
    downloaded: u64,
    total: u64,
    error: String,
}

impl UpdateDlState {
    const fn idle() -> Self {
        UpdateDlState {
            phase: UpdateDlPhase::Idle,
            attempt: 0,
            tag: String::new(),
            file_name: String::new(),
            sha256: String::new(),
            downloaded: 0,
            total: 0,
            error: String::new(),
        }
    }

    fn snapshot_json(&self) -> Value {
        let phase = match self.phase {
            UpdateDlPhase::Idle => "idle",
            UpdateDlPhase::Downloading => "downloading",
            UpdateDlPhase::Ready => "ready",
            UpdateDlPhase::Failed => "failed",
        };
        json!({
            "phase": phase,
            "tag": self.tag,
            "file_name": self.file_name,
            "downloaded": self.downloaded,
            "total": self.total,
            "error": self.error,
        })
    }

    fn begin_attempt(&mut self, want_tag: &str) -> u64 {
        let next_attempt = self.attempt.wrapping_add(1);
        *self = Self::idle();
        self.attempt = next_attempt;
        self.phase = UpdateDlPhase::Downloading;
        self.tag = want_tag.to_string();
        next_attempt
    }
}

static UPDATE_DL: parking_lot::Mutex<UpdateDlState> =
    parking_lot::Mutex::new(UpdateDlState::idle());

/// Streaming SHA-256 of a file, lowercase hex.
fn file_sha256_hex(path: &std::path::Path) -> std::io::Result<String> {
    file_sha256_hex_reader(&std::fs::File::open(path)?)
}

/// Streaming SHA-256 of an open reader, lowercase hex. Taking the reader
/// instead of a path lets the update launcher hash and then use the same
/// open file object.
fn file_sha256_hex_reader(mut reader: impl std::io::Read) -> std::io::Result<String> {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// Validate and strip the `\\?\` prefix from a normalized wide-char path
/// returned by `GetFinalPathNameByHandleW`. Rejects UNC shares, volume GUID
/// paths, and any non-local drive path without lossy UTF-8 round-tripping.
#[cfg(windows)]
fn parse_final_local_dos_path(wide: &[u16]) -> Result<PathBuf, String> {
    use std::os::windows::ffi::OsStringExt;

    const EXTENDED_PREFIX: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let rest = wide
        .strip_prefix(&EXTENDED_PREFIX)
        .ok_or_else(|| "apply-update: installer resolved to non-local path".to_string())?;
    let drive = rest.first().copied().unwrap_or(0);
    let is_ascii_letter = drive <= u8::MAX as u16 && (drive as u8).is_ascii_alphabetic();
    if rest.len() < 3 || !is_ascii_letter || rest[1] != b':' as u16 || rest[2] != b'\\' as u16 {
        return Err("apply-update: installer resolved to non-local path".to_string());
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(rest)))
}

/// Resolve the canonical local drive path for an already-opened handle via
/// `GetFinalPathNameByHandleW`. Launching the resolved path instead of the
/// original `%TEMP%\zterm-update\...` path prevents an unprivileged same-account
/// process from retargeting an NTFS directory junction between hash verification
/// and an elevated `ShellExecuteExW("runas")` launch.
#[cfg(windows)]
fn final_local_path_for_handle(file: &std::fs::File) -> Result<PathBuf, String> {
    use std::os::windows::io::AsRawHandle;
    use winapi::um::fileapi::GetFinalPathNameByHandleW;

    // VOLUME_NAME_DOS (0x0) | FILE_NAME_NORMALIZED (0x0).
    const FILE_NAME_NORMALIZED: u32 = 0x0;

    let raw = file.as_raw_handle() as winapi::um::winnt::HANDLE;
    let needed =
        unsafe { GetFinalPathNameByHandleW(raw, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED) };
    if needed == 0 {
        return Err(format!(
            "apply-update: resolve installer path: {}",
            std::io::Error::last_os_error()
        ));
    }
    let mut buf = vec![0u16; needed as usize + 1];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            raw,
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || (written as usize) >= buf.len() {
        return Err(format!(
            "apply-update: resolve installer path: {}",
            std::io::Error::last_os_error()
        ));
    }
    parse_final_local_dos_path(&buf[..written as usize])
}

/// Open the installer for the final verification pass and return both the
/// locked handle and its canonical local path. The handle keeps read access
/// only and denies other writers, deleters, and ancestor renames for as long
/// as it is held, so the bytes hashed are the exact bytes the launcher opens.
#[cfg(windows)]
fn open_verified_installer(
    path: &std::path::Path,
    expected_sha256: &str,
) -> Result<(std::fs::File, PathBuf), String> {
    use std::os::windows::fs::OpenOptionsExt;
    // FILE_SHARE_READ: allow readers (including the installer) but no writer
    // or deleter until this handle is closed.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x1)
        .open(path)
        .map_err(|e| format!("apply-update: open installer: {e}"))?;
    verify_installer_handle(&file, expected_sha256)?;
    let final_path = final_local_path_for_handle(&file)?;
    Ok((file, final_path))
}

#[cfg(not(windows))]
fn open_verified_installer(
    path: &std::path::Path,
    expected_sha256: &str,
) -> Result<(std::fs::File, PathBuf), String> {
    let file =
        std::fs::File::open(path).map_err(|e| format!("apply-update: open installer: {e}"))?;
    verify_installer_handle(&file, expected_sha256)?;
    let final_path = std::fs::canonicalize(path)
        .map_err(|e| format!("apply-update: resolve installer path: {e}"))?;
    Ok((file, final_path))
}

fn verify_installer_handle(file: &std::fs::File, expected_sha256: &str) -> Result<(), String> {
    let hex =
        file_sha256_hex_reader(file).map_err(|e| format!("apply-update: hash installer: {e}"))?;
    if !hex.eq_ignore_ascii_case(expected_sha256) {
        return Err("apply-update: installer sha256 changed, download again".to_string());
    }
    Ok(())
}

/// When the installer for `asset_name` already sits in the download dir with
/// a sha256 matching the release digest, return its path. Lets check_update
/// offer "restart & install" directly after an app restart.
fn ready_installer_path(asset_name: &str, expected_sha256: &str) -> Option<PathBuf> {
    let p = update_download_dir().join(asset_name);
    if !p.is_file() {
        return None;
    }
    match file_sha256_hex(&p) {
        Ok(h) if h.eq_ignore_ascii_case(expected_sha256) => Some(p),
        _ => None,
    }
}

/// Outcome of inspecting a newer release's assets (see newer_asset_info).
#[derive(Debug, Default)]
struct NewerAssetInfo {
    name: Option<String>,
    size: Option<u64>,
    sha256: Option<String>,
    ready: bool,
}

/// Inspect a newer release's assets: pick the x64 installer and check whether
/// a hash-matching copy already sits in the download dir (downloaded on a
/// previous run). A release without a usable asset yields a default (empty)
/// info — the caller still reports newer so the manual page stays reachable.
#[cfg(test)]
fn newer_asset_info(body: &Value) -> NewerAssetInfo {
    let assets = match body.get("assets").and_then(|a| a.as_array()) {
        Some(a) => a,
        None => return NewerAssetInfo::default(),
    };
    match select_setup_asset(assets) {
        Ok(asset) => asset_info(asset),
        Err(_) => NewerAssetInfo::default(),
    }
}

fn asset_info(asset: SetupAsset) -> NewerAssetInfo {
    let ready = ready_installer_path(&asset.name, &asset.sha256).is_some();
    NewerAssetInfo {
        name: Some(asset.name),
        size: Some(asset.size),
        sha256: Some(asset.sha256),
        ready,
    }
}

/// check_update found a verified installer already on disk: seed the download
/// state machine with Ready so apply_update can act on it directly (the
/// download step was completed on a previous run). Only seeds from Idle —
/// never clobbers an in-flight or finished download of this run.
fn seed_ready_from_check(tag: &str, info: &NewerAssetInfo) {
    if !info.ready {
        return;
    }
    let mut st = UPDATE_DL.lock();
    if st.phase != UpdateDlPhase::Idle {
        return;
    }
    st.phase = UpdateDlPhase::Ready;
    st.tag = tag.to_string();
    st.file_name = info.name.clone().unwrap_or_default();
    st.sha256 = info.sha256.clone().unwrap_or_default();
}

/// Proxy override for update traffic, from the terminal settings. Trimmed;
/// empty or absent means "no override" (fall through to env/registry).
fn configured_update_proxy(config: &Value) -> Option<String> {
    let raw = config.get("terminal")?.get("updateProxy")?.as_str()?.trim();
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_string())
    }
}

/// Build the proxy source for one update-channel call. The explicit
/// `updateProxy` setting wins (validated — an invalid value is a hard error,
/// a silent fallback would masquerade as the very network failure the user
/// is trying to fix); otherwise WinHTTP resolves env vars, the user's
/// WinINET config (static registry proxy or PAC) and falls back to direct.
fn update_proxy_choice() -> Result<crate::update_http::ProxyChoice, String> {
    match configured_update_proxy(&load_config_blocking()) {
        Some(url) => {
            crate::update_http::validate_proxy_url(&url)?;
            Ok(crate::update_http::ProxyChoice::Explicit(url))
        }
        None => Ok(crate::update_http::ProxyChoice::Auto),
    }
}

/// Render a WinHTTP failure with the stable `[tag]` prefix the frontend maps
/// to friendly guidance (timeout / resolve / connect / http / other).
fn update_http_fail(prefix: &str, e: crate::update_http::HttpFail) -> String {
    format!("{prefix} [{}]: {}", e.tag, e.detail)
}

/// Stream the installer to <name>.part, verify sha256, rename to final.
/// Progress is written into UPDATE_DL as (downloaded, total).
fn download_setup_exe(url: &str, name: &str, size_hint: u64, sha256: &str) -> Result<(), String> {
    let dir = update_download_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("update: create download dir: {e}"))?;
    // Keep the dir single-version: drop installers and partials of any
    // version, INCLUDING the current target — we are re-downloading it, and
    // a leftover final file would make fs::rename fail on Windows.
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            let is_setup = fname.starts_with("ZTerm_") && fname.contains("_x64-setup.exe");
            if is_setup {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let part = dir.join(format!("{name}.part"));
    let _ = std::fs::remove_file(&part);
    let final_path = dir.join(name);

    let proxy = update_proxy_choice().map_err(|e| format!("update: {e}"))?;
    let (status, content_length, mut stream) = crate::update_http::http_open_stream(
        url,
        &[("User-Agent", concat!("zterm/", env!("CARGO_PKG_VERSION")))],
        &proxy,
        crate::update_http::Preset::Download,
    )
    .map_err(|e| update_http_fail("update: download failed", e))?;
    if status != 200 {
        return Err(format!("update: download failed [http]: status {status}"));
    }
    let total = content_length.unwrap_or(size_hint);
    {
        let mut st = UPDATE_DL.lock();
        st.total = total;
        st.downloaded = 0;
    }
    let mut file =
        std::fs::File::create(&part).map_err(|e| format!("update: create temp file: {e}"))?;
    let mut buf = [0u8; 64 * 1024];
    let mut downloaded: u64 = 0;
    let dl_result: Result<(), String> = (|| {
        use std::io::Write;
        loop {
            let n = match stream.read_chunk(&mut buf) {
                Ok(n) => n,
                Err(e) => {
                    return Err(update_http_fail("update: download interrupted", e));
                }
            };
            if n == 0 {
                break;
            }
            if let Err(e) = file.write_all(&buf[..n]) {
                return Err(format!("update: download interrupted: {e}"));
            }
            downloaded += n as u64;
            UPDATE_DL.lock().downloaded = downloaded;
        }
        Ok(())
    })();
    if let Err(e) = dl_result {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    drop(file);

    let hex = file_sha256_hex(&part).map_err(|e| format!("update: hash temp file: {e}"))?;
    if !hex.eq_ignore_ascii_case(sha256) {
        let _ = std::fs::remove_file(&part);
        return Err("update: installer sha256 mismatch, file discarded".to_string());
    }
    std::fs::rename(&part, &final_path).map_err(|e| format!("update: finalize file: {e}"))?;
    Ok(())
}

/// Validate that `tag` is a syntactically clean release tag allowed by
/// `current`'s update channel and strictly newer than `current`. Enforcing
/// these invariants up front prevents an IPC caller from inducing a downgrade
/// or pulling a pre-release tag onto a stable build even when the GitHub API
/// is rate-limited and falls back to expanded-assets HTML.
fn validate_upgrade_tag(current: &str, tag: &str) -> Result<(), String> {
    if !is_valid_tag(tag) {
        return Err(format!("update: invalid release tag '{tag}'"));
    }
    let channel = UpdateChannel::for_version(current);
    if channel == UpdateChannel::Stable && !is_stable_tag(tag) {
        return Err(format!(
            "update: release '{tag}' is a pre-release; stable channel only"
        ));
    }
    if !version_newer_checked(current, tag)? {
        return Err(format!(
            "update: release '{tag}' is not newer than current version '{current}'"
        ));
    }
    Ok(())
}

/// Select the installer for `want_tag` without trusting renderer-supplied
/// URLs or digests. An empty tag resolves the latest eligible release for
/// `current`'s update channel; a non-empty tag is validated and looked up
/// directly. Both paths require the resolved tag to satisfy the channel policy
/// and be strictly newer than `current`.
fn resolve_update_asset_for(
    http: &dyn ReleaseHttp,
    current: &str,
    want_tag: &str,
) -> Result<(String, SetupAsset), String> {
    let channel = UpdateChannel::for_version(current);
    let (tag, pre_resolved) = if want_tag.is_empty() {
        let resolved = resolve_latest_update_for_channel(http, current, channel)?.ok_or_else(
            || match channel {
                UpdateChannel::Stable => "update: no stable release available".to_string(),
                UpdateChannel::Prerelease => "update: no release available".to_string(),
            },
        )?;
        (resolved.tag, resolved.asset)
    } else {
        (want_tag.to_string(), None)
    };
    validate_upgrade_tag(current, &tag)?;
    let resolution =
        pre_resolved.unwrap_or_else(|| resolve_release_asset_for_channel(http, &tag, channel));
    match resolution.asset {
        Some(asset) => Ok((tag, asset)),
        None => {
            if let Some(rate) = resolution.limited {
                Err(rate_limit_error("update: download failed", &rate))
            } else if resolution.not_found {
                Err(format!(
                    "update: release '{tag}' not found [http]: status 404"
                ))
            } else if let Some(err) = resolution.error {
                if err.starts_with('[') {
                    Err(format!("update: download failed {err}"))
                } else {
                    Err(format!("update: {err}"))
                }
            } else {
                Err("update: release has no usable x64 installer".to_string())
            }
        }
    }
}

/// Reset `state` from `Downloading` to `Failed` if the download task exits
/// abnormally (for example via panic) before committing its final phase.
/// Scoped to `attempt` so a late unwind or `JoinError` recovery from a prior
/// attempt can never clobber a newer retry that has already started.
struct DownloadStateGuard {
    state: &'static parking_lot::Mutex<UpdateDlState>,
    attempt: u64,
    committed: bool,
}

impl DownloadStateGuard {
    fn new(state: &'static parking_lot::Mutex<UpdateDlState>, attempt: u64) -> Self {
        Self {
            state,
            attempt,
            committed: false,
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for DownloadStateGuard {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let mut st = self.state.lock();
        if st.attempt == self.attempt && st.phase == UpdateDlPhase::Downloading {
            st.phase = UpdateDlPhase::Failed;
            st.error = "update download task aborted unexpectedly".to_string();
            st.downloaded = 0;
        }
    }
}

async fn run_download_update_task_on<F>(
    state: &'static parking_lot::Mutex<UpdateDlState>,
    attempt: u64,
    work: F,
) -> Result<Value, String>
where
    F: FnOnce() -> Result<(), String> + Send + 'static,
{
    let joined = tokio::task::spawn_blocking(move || {
        let mut guard = DownloadStateGuard::new(state, attempt);
        // Evaluate work() BEFORE taking the lock: work() acquires `state`
        // itself for progress updates — locking first would self-deadlock.
        let result = work();
        let mut st = state.lock();
        let out = if st.attempt != attempt {
            match result {
                Ok(()) => Ok(st.snapshot_json()),
                Err(e) => Err(e),
            }
        } else {
            match result {
                Ok(()) => {
                    st.phase = UpdateDlPhase::Ready;
                    Ok(st.snapshot_json())
                }
                // Any failure lands in Failed so the UI offers a retry button.
                Err(e) => {
                    st.phase = UpdateDlPhase::Failed;
                    st.error = e.clone();
                    st.downloaded = 0;
                    Err(e)
                }
            }
        };
        guard.commit();
        out
    })
    .await;

    match joined {
        Ok(result) => result,
        Err(e) => {
            let msg = format!("update download task: {e}");
            let mut st = state.lock();
            if st.attempt == attempt && st.phase == UpdateDlPhase::Downloading {
                st.phase = UpdateDlPhase::Failed;
                st.error = msg.clone();
                st.downloaded = 0;
            }
            Err(msg)
        }
    }
}

enum DownloadStart {
    AlreadyReady(Value),
    Started(u64),
}

/// Start or short-circuit an update download on `state`.
/// Verification of any on-disk `Ready` installer (`verify_ready`) runs while
/// `state` is unlocked so UI state polls never stall behind SHA-256 hashing;
/// state transitions happen atomically under the lock on entry and commit.
async fn begin_download_update_on<F, Fut>(
    state: &parking_lot::Mutex<UpdateDlState>,
    want_tag: &str,
    verify_ready: F,
) -> Result<DownloadStart, String>
where
    F: FnOnce(PathBuf, String) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let (ready_attempt, ready_file_name, ready_sha256, ready_path) = {
        let mut st = state.lock();
        match st.phase {
            UpdateDlPhase::Downloading => {
                return Err("update download already in progress".to_string());
            }
            UpdateDlPhase::Ready if st.tag == want_tag => {
                let path = update_download_dir().join(&st.file_name);
                (st.attempt, st.file_name.clone(), st.sha256.clone(), path)
            }
            _ => {
                return Ok(DownloadStart::Started(st.begin_attempt(want_tag)));
            }
        }
    };

    let verified = verify_ready(ready_path, ready_sha256.clone()).await;

    let mut st = state.lock();
    if st.phase == UpdateDlPhase::Downloading {
        return Err("update download already in progress".to_string());
    }
    if verified
        && st.phase == UpdateDlPhase::Ready
        && st.attempt == ready_attempt
        && st.tag == want_tag
        && st.file_name == ready_file_name
        && st.sha256 == ready_sha256
    {
        return Ok(DownloadStart::AlreadyReady(st.snapshot_json()));
    }
    Ok(DownloadStart::Started(st.begin_attempt(want_tag)))
}

#[tauri::command]
pub async fn download_update(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let want_tag = params
        .get("tag")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let current = env!("CARGO_PKG_VERSION");
    if !want_tag.is_empty() {
        validate_upgrade_tag(current, &want_tag)?;
    }
    let attempt = match begin_download_update_on(&UPDATE_DL, &want_tag, |path, sha| async move {
        tokio::task::spawn_blocking(move || {
            file_sha256_hex(&path)
                .map(|h| h.eq_ignore_ascii_case(&sha))
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false)
    })
    .await?
    {
        DownloadStart::AlreadyReady(snapshot) => return Ok(snapshot),
        DownloadStart::Started(attempt) => attempt,
    };
    run_download_update_task_on(&UPDATE_DL, attempt, move || {
        // Resolve the asset for the exact tag selected by the check instead of
        // trusting URLs or digests passed from the renderer. An empty tag is
        // only possible for direct command callers; resolve the latest eligible
        // release for the current channel in that case.
        let proxy = update_proxy_choice().map_err(|e| format!("update: {e}"))?;
        let http = WinHttpRelease { proxy };
        let (tag, asset) = resolve_update_asset_for(&http, current, &want_tag)?;
        {
            let mut st = UPDATE_DL.lock();
            if st.attempt == attempt {
                st.tag = tag.clone();
                st.file_name = asset.name.clone();
                st.sha256 = asset.sha256.clone();
            }
        }
        download_setup_exe(&asset.url, &asset.name, asset.size, &asset.sha256)
    })
    .await
}

#[tauri::command]
pub fn update_download_state(args: Vec<Value>) -> Value {
    let _ = args;
    UPDATE_DL.lock().snapshot_json()
}

#[tauri::command]
pub async fn apply_update(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let dry_run = params
        .get("dry_run")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let (path, sha, tag) = {
        let st = UPDATE_DL.lock();
        if st.phase != UpdateDlPhase::Ready {
            return Err("apply-update: no verified update ready".to_string());
        }
        (
            update_download_dir().join(&st.file_name),
            st.sha256.clone(),
            st.tag.clone(),
        )
    };
    // Re-verify, resolve the canonical local drive path, and inspect the
    // install scope off the async runtime / UI thread, keeping `_handle` open
    // through launch and exit so a same-account process cannot swap the file or
    // retarget an NTFS junction before an elevated launch.
    let (_handle, launch_path, plan) = tokio::task::spawn_blocking(move || {
        if !path.is_file() {
            return Err("apply-update: installer file missing, download again".to_string());
        }
        let (handle, launch_path) = open_verified_installer(&path, &sha)?;
        let plan = crate::update_install::detect_launch_plan();
        Ok((handle, launch_path, plan))
    })
    .await
    .map_err(|e| format!("apply-update: verification task: {e}"))??;
    let cmdline = crate::update_install::format_update_cmdline(&launch_path, plan.scope);
    if dry_run {
        drop(_handle);
        return Ok(json!({
            "ok": true,
            "dry_run": true,
            "tag": tag,
            "cmdline": cmdline,
            "elevated": plan.elevate,
            "install_mode": plan.scope.mode_name(),
        }));
    }
    // Drain queued off-UI-thread config saves (bounded timeout) BEFORE
    // launching the installer so we never hold the verified handle while
    // waiting on slow disk I/O after the installer has already started.
    let _ = tokio::task::spawn_blocking(drain_config_writes).await;
    // ShellExecuteExW with the "runas" verb blocks until the user answers the
    // UAC prompt — user-controlled and unbounded — so it must not run on the
    // webview's message thread.
    let spawn_path = launch_path.clone();
    let launched = tokio::task::spawn_blocking(move || {
        crate::update_install::launch_update_installer(&spawn_path, plan)
    })
    .await
    .map_err(|e| format!("apply-update: launch task: {e}"))?;
    launched.map_err(|e| format!("apply-update: {e}"))?;
    // Keep `_handle` open across the brief startup grace so the installer
    // reads the exact verified bytes before we exit (the OS closes it on exit).
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    drop(_handle);
    std::process::exit(0);
}

// Pure validation for URLs the renderer asks us to open with the OS shell.
// Every rejection carries a stable category prefix (invalidUrl /
// blockedProtocol) the UI can key on; OS-level failures are osOpenFailed.
fn validate_open_url(raw: &str) -> Result<tauri::Url, &'static str> {
    if raw.is_empty() {
        return Err("invalidUrl: empty");
    }
    if raw.chars().count() > 4096 {
        return Err("invalidUrl: too long");
    }
    if raw.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7F) {
        return Err("invalidUrl: control character");
    }
    let url = tauri::Url::parse(raw).map_err(|_| "invalidUrl: unparseable")?;
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("blockedProtocol"),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("invalidUrl: userinfo not allowed");
    }
    if url.host_str().map_or(true, |h| h.is_empty()) {
        return Err("invalidUrl: empty host");
    }
    // Percent-encoded C0/DEL anywhere would decode into raw control bytes
    // downstream. Scan every %XX triplet (case-insensitive via uppercase) and
    // reject values < 0x20 or == 0x7F; a literal "%2500" (double-encoded) is
    // %25 = '%' and passes as harmless text.
    fn hex_val(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }
    let upper = raw.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'%' {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                let v = h * 16 + l;
                if v < 0x20 || v == 0x7F {
                    return Err("invalidUrl: encoded control character");
                }
            }
        }
        i += 1;
    }
    Ok(url)
}

#[cfg(windows)]
pub(crate) struct ComStaGuard {
    should_uninit: bool,
}

#[cfg(windows)]
impl ComStaGuard {
    pub(crate) fn enter() -> Self {
        use windows::Win32::System::Com::{
            CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        };
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        Self {
            should_uninit: hr.is_ok(),
        }
    }
}

#[cfg(windows)]
impl Drop for ComStaGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                windows::Win32::System::Com::CoUninitialize();
            }
        }
    }
}

#[cfg(windows)]
fn shell_execute_open(target: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::shellapi::ShellExecuteW;
    use winapi::um::winuser::SW_SHOWNORMAL;
    let _com = ComStaGuard::enter();
    let wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(Some(0))
            .collect()
    };
    let verb = wide("open");
    let file = wide(target);
    // "open" verb with a NULL parameters field: the URL is the document
    // itself, no shell argument parsing is involved (unlike cmd /c start).
    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // MSDN: the HINSTANCE return is a success indicator when > 32, otherwise
    // it is one of the SE_ERR_* codes.
    if (ret as isize) > 32 {
        Ok(())
    } else {
        Err(format!("osOpenFailed: ShellExecuteW code {}", ret as isize))
    }
}

#[cfg(not(windows))]
fn shell_execute_open(_target: &str) -> Result<(), String> {
    Err("osOpenFailed: unsupported platform".to_string())
}

// Testable core of the open-url command: validation always precedes dispatch,
// so a rejected target never reaches the OS and an accepted one is dispatched
// exactly once, in its normalized form. Tests inject a counting dispatcher.
fn validate_then_dispatch(
    raw: &str,
    dispatch: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let url = validate_open_url(raw).map_err(|e| format!("open-url: {e}"))?;
    dispatch(url.as_str()).map_err(|e| format!("open-url: {e}"))
}

#[tauri::command]
pub async fn open_url(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let raw = params
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    tokio::task::spawn_blocking(move || validate_then_dispatch(&raw, shell_execute_open))
        .await
        .map_err(|e| format!("open-url: task failed: {e}"))??;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn get_system_fonts(args: Vec<Value>) -> Result<Value, String> {
    let _ = args;
    // Enumerate via Win32 EnumFontFamiliesExW instead of spawning a console
    // subprocess (a GUI process spawning powershell activates the default
    // terminal and pops open Windows Terminal). Enumeration walks every
    // installed font; run it off the UI thread so the window message loop
    // (and with it all input delivery) is not blocked.
    let fonts = tokio::task::spawn_blocking(|| filter_system_fonts(enumerate_system_fonts()))
        .await
        .map_err(|e| format!("font enumeration task: {e}"))?;
    if fonts.is_empty() {
        return Ok(json!([
            "JetBrains Mono",
            "Cascadia Code",
            "Consolas",
            "Courier New",
            "Fira Code",
            "Source Code Pro",
        ]));
    }
    Ok(Value::Array(fonts.into_iter().map(|s| json!(s)).collect()))
}

// Filter the system font list: drop "@" vertical variants (e.g. @宋体, Windows
// vertical-writing fonts) and reserved system fonts (System/Terminal/Fixedsys etc.) so the font dropdown stays clean
fn filter_system_fonts(fonts: Vec<String>) -> Vec<String> {
    fonts
        .into_iter()
        .filter(|f| !f.starts_with('@'))
        .filter(|f| {
            !matches!(
                f.as_str(),
                "System" | "Terminal" | "Fixedsys" | "MS Sans Serif" | "MS Serif"
            )
        })
        .collect()
}

fn enumerate_system_fonts() -> Vec<String> {
    unsafe {
        use winapi::shared::minwindef::{DWORD, LPARAM};
        use winapi::um::wingdi::{
            EnumFontFamiliesExW, FONTENUMPROCW, LF_FACESIZE, LOGFONTW, TEXTMETRICW,
        };
        use winapi::um::winuser::{GetDC, ReleaseDC};

        // Membership set alongside the output vec: the enum callback fires
        // once per (face, charset) pair, and a Vec::contains dedup there is
        // O(n^2) over every installed font.
        struct Collector {
            seen: std::collections::HashSet<String>,
            fonts: Vec<String>,
        }
        let mut collector = Collector {
            seen: std::collections::HashSet::new(),
            fonts: Vec::new(),
        };
        let hdc = GetDC(std::ptr::null_mut());
        if hdc.is_null() {
            return collector.fonts;
        }
        let mut lf: LOGFONTW = std::mem::zeroed();
        lf.lfCharSet = 1; // DEFAULT_CHARSET
        unsafe extern "system" fn enum_proc(
            lplf: *const LOGFONTW,
            _lptm: *const TEXTMETRICW,
            _font_type: DWORD,
            lparam: LPARAM,
        ) -> i32 {
            let collector = &mut *(lparam as *mut Collector);
            let face = (*lplf).lfFaceName;
            let mut len = 0usize;
            while len < LF_FACESIZE && face[len] != 0 {
                len += 1;
            }
            if len > 0 {
                let name = String::from_utf16_lossy(&face[..len]);
                if collector.seen.insert(name.clone()) {
                    collector.fonts.push(name);
                }
            }
            1
        }
        let proc: FONTENUMPROCW = Some(enum_proc);
        EnumFontFamiliesExW(
            hdc,
            &mut lf,
            proc,
            &mut collector as *mut Collector as LPARAM,
            0,
        );
        ReleaseDC(std::ptr::null_mut(), hdc);
        collector.fonts
    }
}

// ── Credential management ──

fn base64_decode_raw(s: &str) -> Vec<u8> {
    let mut result = Vec::new();
    let bytes = s.as_bytes();
    let mut buffer = 0u32;
    let mut bits = 0;
    for &b in bytes {
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        } as u32;
        buffer = (buffer << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    result
}

fn base64_encode_bytes(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        result.push(CHARS[((n >> 18) & 63) as usize] as char);
        result.push(CHARS[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            result.push(CHARS[((n >> 6) & 63) as usize] as char);
        } else {
            result.push('=');
        }
        if chunk.len() > 2 {
            result.push(CHARS[(n & 63) as usize] as char);
        } else {
            result.push('=');
        }
    }
    result
}

// ── DPAPI password encryption (parity with Electron safeStorage) ──

pub(crate) fn dpapi_encrypt(plaintext: &str) -> Result<Vec<u8>, String> {
    unsafe {
        use winapi::um::dpapi::{CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN};
        use winapi::um::wincrypt::DATA_BLOB;
        let bytes = plaintext.as_bytes();
        let mut in_blob = DATA_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let mut out_blob = DATA_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        if CryptProtectData(
            &mut in_blob,
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        ) == 0
        {
            return Err(format!(
                "CryptProtectData failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let out = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        winapi::um::winbase::LocalFree(out_blob.pbData as *mut _);
        Ok(out)
    }
}

pub(crate) fn dpapi_decrypt(data: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        use winapi::um::dpapi::{CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN};
        use winapi::um::wincrypt::DATA_BLOB;
        let mut in_blob = DATA_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut out_blob = DATA_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        if CryptUnprotectData(
            &mut in_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        ) == 0
        {
            return Err(format!(
                "CryptUnprotectData failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let out = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        winapi::um::winbase::LocalFree(out_blob.pbData as *mut _);
        Ok(out)
    }
}

// ── Electron safeStorage (OSCrypt) compatibility ──
// Electron's safeStorage uses Chromium OSCrypt on Windows:
// output = "v10"/"v11" 3-byte version header + nonce(12) + AES-256-GCM ciphertext;
// the AES key is DPAPI-encrypted and stored in Electron userData's Local State
// (os_crypt.encrypted_key = base64("DPAPI" + DPAPI ciphertext)).

// AES-256-GCM decrypt a payload (12-byte nonce + ciphertext, empty AAD)
fn aes_gcm_decrypt_payload(key: &[u8], payload: &[u8]) -> Option<Vec<u8>> {
    use aes_gcm::aead::{Aead, KeyInit};
    if key.len() != 32 || payload.len() < 12 + 16 {
        return None;
    }
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).ok()?;
    cipher
        .decrypt(aes_gcm::Nonce::from_slice(&payload[..12]), &payload[12..])
        .ok()
}

// Read the OSCrypt AES key from Electron's Local State (DPAPI-decrypt it)
fn load_oscrypt_key() -> Option<Vec<u8>> {
    let appdata = std::env::var("APPDATA").ok()?;
    let path = std::path::Path::new(&appdata)
        .join("ZTerm")
        .join("Local State");
    let content = std::fs::read_to_string(path).ok()?;
    let v: Value = serde_json::from_str(&content).ok()?;
    let enc = v.get("os_crypt")?.get("encrypted_key")?.as_str()?;
    let all = base64_decode_raw(enc);
    // The first 5 bytes are the "DPAPI" marker; the rest is the DPAPI-encrypted AES key
    if all.len() < 6 || &all[..5] != b"DPAPI" {
        return None;
    }
    dpapi_decrypt(&all[5..]).ok()
}

// Decrypt an Electron OSCrypt blob (v10/v11 header + nonce + AES-GCM)
fn electron_oscrypt_decrypt(blob: &[u8]) -> Option<String> {
    let key = load_oscrypt_key()?;
    let plain = aes_gcm_decrypt_payload(&key, &blob[3..])?;
    Some(String::from_utf8_lossy(&plain).to_string())
}

// Decrypt a stored password value, accepting three formats:
// 1) "dpapi:<b64>" — current Tauri format (DPAPI-encrypted)
// 2) Electron safeStorage (Windows = OSCrypt): "v10"/"v11" header + nonce + AES-GCM
//    — passwords saved in config by former Electron installs (plain base64, no prefix)
// 3) Early Tauri plaintext base64 ("tauri:" prefix or no prefix)
fn decrypt_password_value(value: &str) -> Option<String> {
    if let Some(rest) = value.strip_prefix("dpapi:") {
        return dpapi_decrypt(&base64_decode_raw(rest))
            .ok()
            .map(|plain| String::from_utf8_lossy(&plain).to_string());
    }
    let rest = value.strip_prefix("tauri:").unwrap_or(value);
    let bytes = base64_decode_raw(rest);
    // Electron OSCrypt format probe: 3-byte version header "v10"/"v11"
    if bytes.len() >= 3 && (&bytes[0..3] == b"v10" || &bytes[0..3] == b"v11") {
        // Try AES-GCM first (Local State key); fall back to header-stripped DPAPI (some implementations/early variants).
        // If both fail, do NOT degrade to plaintext — a version header means ciphertext; degrading would treat garbage as the password
        if let Some(plain) = electron_oscrypt_decrypt(&bytes) {
            return Some(plain);
        }
        return dpapi_decrypt(&bytes[3..])
            .ok()
            .map(|plain| String::from_utf8_lossy(&plain).to_string());
    }
    // No version header: try plain DPAPI first (early Electron safeStorage used DPAPI
    // directly); on failure fall back to plaintext (early Tauri plaintext base64)
    if let Ok(plain) = dpapi_decrypt(&bytes) {
        return Some(String::from_utf8_lossy(&plain).to_string());
    }
    Some(String::from_utf8_lossy(&bytes).to_string())
}

#[tauri::command]
pub async fn encrypt_password(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let plaintext = params
        .get("plaintext")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    // DPAPI-encrypt (parity with Electron safeStorage), output "dpapi:<base64>"
    let encrypted = tokio::task::spawn_blocking(move || {
        dpapi_encrypt(&plaintext).map(|cipher| format!("dpapi:{}", base64_encode_bytes(&cipher)))
    })
    .await
    .map_err(|e| format!("Password encryption failed: {e}"))?
    .map_err(|e| format!("Password encryption failed: {e}"))?;
    // Emit the event (ssh.js's saveSSHEdit listens for it with once)
    let _ = app.emit("encrypt-password-result", json!({ "encrypted": encrypted }));
    // Also return the value so the invoke caller can read it directly
    Ok(json!({ "encrypted": encrypted }))
}

/// What register_credential stores for the given encrypted fields. A stored
/// password that cannot be decrypted (DPAPI is bound to the Windows
/// user/machine that encrypted it — e.g. the config was copied to another
/// user) must NOT register an empty-password credential: authentication would
/// fail as if the password were wrong while the UI believed it was saved
/// (P3-02). Returns the error payload instead, with a stable kind the
/// renderer keys on to tell decrypt failure apart from no-credential (the
/// message also matches /decrypt/i for message-based callers).
/// Split from the command for unit testing.
fn credential_from_encrypted(encrypted_pwd: &str, key_path: &str) -> Result<Credential, Value> {
    // Key authentication owns the credential. A password left over from an
    // earlier password-auth configuration is irrelevant: decrypting it can
    // fail (the ciphertext is bound to the Windows user/machine that saved
    // it) and would block a connect that only needs the key. The key path
    // (and its base) is the whole identity.
    if !key_path.is_empty() {
        let key_base = if PathBuf::from(key_path).is_absolute() {
            String::new()
        } else {
            std::env::current_dir()
                .map_err(|_| json!({"error":"credential path base is unavailable"}))?
                .to_string_lossy()
                .to_string()
        };
        return Ok(Credential {
            password: None,
            private_key_path: Some(key_path.to_string()),
            authorization: crate::execution_trust::AuthSource {
                identity: json!({ "keyPath":key_path, "keyBase":key_base }),
            },
        });
    }
    let password = if !encrypted_pwd.is_empty() {
        match decrypt_password_value(encrypted_pwd) {
            Some(p) => Some(p),
            None => {
                return Err(json!({
                    "error": "the stored password could not be decrypted on this Windows user/machine; re-enter the password",
                    "kind": "credential-decrypt-failed",
                    "errorKind": "credential-decrypt-failed",
                    "code": "credential-decrypt-failed"
                }));
            }
        }
    } else {
        None
    };
    // Provenance identifies the encrypted source, never the decrypted password.
    let source = if encrypted_pwd.is_empty() || encrypted_pwd.starts_with("dpapi:") {
        json!({ "encryptedSource":encrypted_pwd, "keyPath":key_path, "keyBase":String::new() })
    } else {
        json!({ "ephemeral":crate::execution_trust::nonce().map_err(|_| json!({"error":"credential provenance could not be generated"}))?, "keyPath":key_path })
    };
    Ok(Credential {
        password,
        private_key_path: None,
        authorization: crate::execution_trust::AuthSource { identity: source },
    })
}

#[tauri::command]
pub async fn register_credential(
    cred_state: State<'_, CredentialStore>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let encrypted_pwd = params
        .get("encryptedPassword")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let key_path = params
        .get("privateKeyPath")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let cred_res =
        tokio::task::spawn_blocking(move || credential_from_encrypted(&encrypted_pwd, &key_path))
            .await
            .map_err(|e| format!("credential task failed: {e}"))?;

    let credential = match cred_res {
        Ok(c) => c,
        // Decrypt failure: nothing is registered (payload-level error, the
        // shape the existing { credId, error } callers already read).
        Err(payload) => return Ok(payload),
    };

    static CRED_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let cred_id = format!(
        "cred_{}",
        CRED_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    );

    {
        let mut store = cred_state.lock();
        store.insert(cred_id.clone(), credential);
    }

    Ok(json!({ "credId": cred_id }))
}

#[tauri::command]
pub fn revoke_credential(
    cred_state: State<'_, CredentialStore>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let cred_id = params.get("credId").and_then(|v| v.as_str()).unwrap_or("");
    let mut store = cred_state.lock();
    store.remove(cred_id);
    Ok(json!({ "ok": true }))
}

/// Rewrite one stored credential into the current at-rest format (batch C /
/// #48). Legacy encodings (bare base64, `tauri:`, Electron OSCrypt) still
/// authenticate and are upgraded in place to DPAPI after a successful
/// connect. The renderer passes the exact ciphertext the successful connect
/// used; the profile is rewritten only while it still holds that value, which
/// makes repeated and concurrent calls safe and lets a concurrent edit win. A
/// non-empty key path is what makes the connection use publickey auth, so a
/// password left beside it is dead weight and is dropped rather than decrypted.
///
/// Split from the command (explicit paths, no lock) for unit testing.
fn upgrade_ssh_profile_auth_in(
    primary: &std::path::Path,
    anchor: &std::path::Path,
    profile_id: &str,
    expected: &str,
) -> Result<Value, String> {
    if profile_id.is_empty() || expected.is_empty() {
        return Ok(json!({ "changed": false, "reason": "nothing-to-upgrade" }));
    }
    let snapshot = load_config_from_with_source(primary, anchor);
    if snapshot.from_anchor {
        // The primary is unreadable right now; rewriting from the recovery copy
        // would persist an older snapshot over it.
        return Ok(json!({ "changed": false, "reason": "loaded-from-anchor" }));
    }
    let mut config = snapshot.config;
    let profile = config
        .get_mut("sshProfiles")
        .and_then(|v| v.as_array_mut())
        .and_then(|profiles| {
            profiles
                .iter_mut()
                .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(profile_id))
        });
    let profile = match profile {
        Some(p) => p,
        None => return Ok(json!({ "changed": false, "reason": "profile-missing" })),
    };
    if profile
        .get("encryptedPassword")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        != expected
    {
        return Ok(json!({ "changed": false, "reason": "stale" }));
    }
    let key_path = profile
        .get("privateKeyPath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    // A non-empty key path is exactly what makes credential_from_encrypted pick
    // publickey auth; authType alone is not enough because a legacy profile may
    // still say "key" while authenticating with its password, or say "password"
    // while carrying a privateKeyPath. Normalize authType to "key" alongside
    // clearing the unused password so editing the profile afterwards never
    // opens in password mode and drops the key path.
    let (next, normalized_auth_type) = if !key_path.is_empty() {
        // Re-checked against the on-disk profile under the write lock: a reply
        // that arrives after the user switched to password auth must not clear
        // the ciphertext that auth now depends on.
        (String::new(), Some("key"))
    } else if expected.starts_with("dpapi:") {
        return Ok(json!({ "changed": false, "reason": "already-current" }));
    } else {
        let plaintext = match decrypt_password_value(expected) {
            Some(p) => p,
            None => return Ok(json!({ "changed": false, "reason": "decrypt-failed" })),
        };
        let sealed = dpapi_encrypt(&plaintext)?;
        (format!("dpapi:{}", base64_encode_bytes(&sealed)), None)
    };
    profile["encryptedPassword"] = json!(next);
    if let Some(auth_type) = normalized_auth_type {
        profile["authType"] = json!(auth_type);
    }
    save_config_to(primary, anchor, &config)?;
    let mut reply = json!({ "changed": true, "encryptedPassword": next });
    if let Some(auth_type) = normalized_auth_type {
        reply["authType"] = json!(auth_type);
    }
    Ok(reply)
}

#[tauri::command]
pub async fn upgrade_ssh_profile_auth(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let profile_id = params
        .get("profileId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let expected = params
        .get("expectedPassword")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if profile_id.is_empty() || expected.is_empty() {
        return Ok(json!({ "changed": false, "reason": "nothing-to-upgrade" }));
    }
    let dirs = account_dirs()?;
    // Disk IO and DPAPI off the async workers on the FIFO writer queue.
    enqueue_config_write(move || {
        upgrade_ssh_profile_auth_in(
            &dirs.config_path(),
            &dirs.anchor_config_path(),
            &profile_id,
            &expected,
        )
    })
    .await
}

// ── SFTP commands ──

/// The panel's directory listing rows (sftp_open / sftp_readdir share the shape).
fn sftp_dir_files_json(entries: russh_sftp::client::fs::ReadDir) -> Value {
    let mut files: Vec<Value> = Vec::new();
    for e in entries {
        let name = e.file_name();
        let meta = e.metadata();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        files.push(json!({
            "name": name,
            "isDir": e.file_type().is_dir(),
            "isLink": e.file_type().is_symlink(),
            "size": meta.len(),
            "mtime": mtime,
            "mode": 0,
        }));
    }
    Value::Array(files)
}

/// Emit the panel's channel-rebuilt notice after a mid-session recovery (4a).
fn emit_sftp_channel_rebuilt(app: &AppHandle, tab_id: &str, rebuilt: bool) {
    if rebuilt {
        let _ = app.emit("sftp-channel-rebuilt", json!({ "tabId": tab_id }));
    }
}

fn panel_dir_read_outcome_json(
    app: &AppHandle,
    tab_id: &str,
    outcome: SftpOpOutcome<(String, russh_sftp::client::fs::ReadDir)>,
) -> Result<Value, String> {
    let (emit_rebuilt, payload) = dir_read_outcome_payload(outcome, sftp_dir_files_json)?;
    emit_sftp_channel_rebuilt(app, tab_id, emit_rebuilt);
    Ok(payload)
}

async fn panel_readdir_op(
    sftp: Arc<russh_sftp::client::SftpSession>,
    path: String,
) -> Result<(String, russh_sftp::client::fs::ReadDir), SftpOpFailure> {
    let resolved_path = crate::sftp_path::resolve_sftp_readdir_path(&sftp, &path).await?;
    sftp.read_dir(&resolved_path)
        .await
        .map(|entries| (resolved_path, entries))
        .map_err(SftpOpFailure::sftp)
}

#[tauri::command]
pub async fn sftp_open(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    // Initial path: prefer the SSH session's tracked cwd (OSC 7), else the home directory
    let tracked_cwd = {
        let map = state.lock();
        match map.get(tab_id) {
            Some(SessionType::Ssh(s)) => s.cwd.lock().clone(),
            _ => None,
        }
    };
    let outcome = panel_sftp_read(&state, tab_id, "open", move |sftp| {
        let tracked_cwd = tracked_cwd.clone();
        async move {
            let path = match tracked_cwd {
                Some(c) if !c.is_empty() => c,
                // Initial panel open falls back to "/" when canonicalize(".") fails;
                // explicit user "~" navigation in sftp_readdir fails loudly instead of silently listing "/".
                _ => sftp.canonicalize(".").await.unwrap_or_else(|_| "/".into()),
            };
            sftp.read_dir(&path)
                .await
                .map(|entries| (path, entries))
                .map_err(SftpOpFailure::sftp)
        }
    })
    .await;
    panel_dir_read_outcome_json(&app, tab_id, outcome)
}

#[tauri::command]
pub async fn sftp_readdir(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let path = params
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or(".")
        .to_string();
    let outcome = panel_sftp_read(&state, tab_id, "readdir", move |sftp| {
        panel_readdir_op(sftp, path.clone())
    })
    .await;
    panel_dir_read_outcome_json(&app, tab_id, outcome)
}

#[tauri::command]
pub async fn sftp_mkdir(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    // base + name contract: the renderer sends the listed directory and the
    // RAW typed name; validation sees exactly the user's component and the
    // join happens only after it passes, so no name — absolute, nested or
    // parent-escaping — can target anything but a child of the base.
    let base = params.get("base").and_then(|v| v.as_str()).unwrap_or("");
    let name = match validate_panel_mkdir_name(
        params.get("name").and_then(|v| v.as_str()).unwrap_or(""),
    ) {
        Ok(v) => v,
        Err(m) => return Ok(json!({ "error": m })),
    };
    let path = sftp_child_path(base, &name);
    let outcome = panel_sftp_mutate(&state, tab_id, "mkdir", move |sftp| {
        let path = path.clone();
        async move { panel_mkdir_op(sftp, path).await }
    })
    .await;
    panel_mutation_outcome_json(&app, tab_id, outcome)
}

/// Parent directory of an absolute SFTP path ("/" for first-level entries).
/// Pure lexical split: mutation paths keep the server's own interpretation
/// of every component (symlinks, ".."), so this is only ever used as a
/// validation boundary, never to rewrite a path.
fn sftp_parent_dir(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".to_string(),
        Some(i) => path[..i].to_string(),
        None => String::new(),
    }
}

/// Root-equivalence predicate, used ONLY to refuse a mutation target: a
/// path is refused when its FINAL lexical target is the base directory
/// itself ("/", "//", "/.", "/..", "/a/.." and friends; depth 0 is the
/// filesystem root for absolute paths, the working base for relative
/// ones). An extra ".." at depth 0 clamps there (POSIX lexical resolution
/// at the root) and the segments after it still count, so climb-out-and-
/// return paths ("../f", "/a/../../f" → "/f") are ordinary entries, not
/// the base directory. Legal mutation paths are never rewritten by this
/// check — the server keeps the final interpretation of every component.
fn is_root_alias(path: &str) -> bool {
    if path.is_empty() || path == "/" {
        return true;
    }
    let mut depth: i64 = 0;
    for seg in path.split('/') {
        match seg {
            // Empty segments ("//") and "." do not move the depth.
            "" | "." => {}
            // ".." at depth 0 clamps there: the climb never dips below
            // zero, and the verdict is reserved for the FINAL depth below
            // so segments after a clamped ".." still count.
            ".." => depth = (depth - 1).max(0),
            _ => depth += 1,
        }
    }
    depth <= 0
}

/// Rename validation shared with the renderer's contract: both paths
/// non-empty, neither a root alias, and both inside ONE directory (a bare
/// SSH_FXP_RENAME crossing directories would let a crafted target escape
/// the listed directory). Paths travel VERBATIM — remote filenames may
/// legitimately begin or end with spaces, and `a` vs `a ` are different
/// files, so no trimming happens here.
fn validate_panel_rename(old_path: &str, new_path: &str) -> Result<(String, String), String> {
    if old_path.is_empty() || new_path.is_empty() {
        return Err("missing path".into());
    }
    if is_root_alias(old_path) || is_root_alias(new_path) {
        return Err("cannot rename the root directory".into());
    }
    if sftp_parent_dir(old_path) != sftp_parent_dir(new_path) {
        return Err("rename must stay in the same directory".into());
    }
    Ok((old_path.to_string(), new_path.to_string()))
}

/// Removal validation: the target must be a named entry (never a root
/// alias). The path travels verbatim (see validate_panel_rename).
fn validate_panel_remove(path: &str) -> Result<String, String> {
    if path.is_empty() {
        return Err("missing path".into());
    }
    if is_root_alias(path) {
        return Err("cannot remove the root directory".into());
    }
    Ok(path.to_string())
}

/// Mkdir validation — the backend twin of the renderer's single-entry name
/// rule, applied to the TYPED NAME (the command receives base and name
/// separately, so validation sees exactly the user's component and the
/// target is joined only after it passes: no name can smuggle an absolute,
/// nested or parent-escaping path past this check). A legal name is ONE
/// component: not blank (empty or whitespace-only — the renderer trims
/// before dispatching, so a blank here is a direct caller's mistake),
/// neither "." nor "..", and free of "/" and NUL. Everything else — inner,
/// leading and trailing spaces, Unicode — is a legal remote name and
/// travels byte-for-byte: the backend never trims or rewrites what it
/// accepts (the surrounding-whitespace trim is the renderer's product
/// decision; unlike rename/remove, whose paths list REAL entries under
/// their own verbatim contract, everything here is newly typed).
fn validate_panel_mkdir_name(name: &str) -> Result<String, String> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\0')
    {
        return Err("invalid directory name".into());
    }
    Ok(name.to_string())
}

/// Join a panel base and a validated entry name into the mutation target —
/// the same join the renderer uses for navigation (`base + "/" + name`,
/// with "/" itself and an absent base carrying no prefix). Purely textual:
/// the base travels verbatim and nothing is lexically folded.
fn sftp_child_path(base: &str, name: &str) -> String {
    match base {
        "" | "/" => format!("/{name}"),
        _ => format!("{base}/{name}"),
    }
}

/// The panel rename op: one bare SSH_FXP_RENAME, never a shell command.
/// Renaming onto an existing target fails server-side (OpenSSH semantics),
/// which is the no-overwrite behavior the renderer's confirmations rely on.
async fn panel_rename_op(
    sftp: Arc<russh_sftp::client::SftpSession>,
    old_path: String,
    new_path: String,
) -> Result<(), SftpOpFailure> {
    sftp.rename(old_path, new_path)
        .await
        .map_err(SftpOpFailure::sftp)
}

/// The panel mkdir op: one bare SSH_FXP_MKDIR of the already-validated and
/// joined child path, never a shell command; the server refuses a nested
/// target (MKDIR never recurses) and an existing one.
async fn panel_mkdir_op(
    sftp: Arc<russh_sftp::client::SftpSession>,
    path: String,
) -> Result<(), SftpOpFailure> {
    sftp.create_dir(path).await.map_err(SftpOpFailure::sftp)
}

/// The panel removal op: files remove via REMOVE, directories via RMDIR.
/// The server refuses a non-empty directory and nothing here ever recurses
/// (a symlink to a directory lists as a file and removes as the link).
async fn panel_remove_op(
    sftp: Arc<russh_sftp::client::SftpSession>,
    path: String,
    is_dir: bool,
) -> Result<(), SftpOpFailure> {
    let result = if is_dir {
        sftp.remove_dir(path).await
    } else {
        sftp.remove_file(path).await
    };
    result.map_err(SftpOpFailure::sftp)
}

#[tauri::command]
pub async fn sftp_rename(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let old_raw = params.get("oldPath").and_then(|v| v.as_str()).unwrap_or("");
    let new_raw = params.get("newPath").and_then(|v| v.as_str()).unwrap_or("");
    let (old_path, new_path) = match validate_panel_rename(old_raw, new_raw) {
        Ok(v) => v,
        Err(m) => return Ok(json!({ "error": m })),
    };
    let outcome = panel_sftp_mutate(&state, tab_id, "rename", move |sftp| {
        let (old_path, new_path) = (old_path.clone(), new_path.clone());
        async move { panel_rename_op(sftp, old_path, new_path).await }
    })
    .await;
    panel_mutation_outcome_json(&app, tab_id, outcome)
}

#[tauri::command]
pub async fn sftp_remove(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let is_dir = params
        .get("isDir")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let path =
        match validate_panel_remove(params.get("path").and_then(|v| v.as_str()).unwrap_or("")) {
            Ok(v) => v,
            Err(m) => return Ok(json!({ "error": m })),
        };
    let outcome = panel_sftp_mutate(&state, tab_id, "remove", move |sftp| {
        let path = path.clone();
        async move { panel_remove_op(sftp, path, is_dir).await }
    })
    .await;
    panel_mutation_outcome_json(&app, tab_id, outcome)
}

/// Grace window for cancelled SFTP transfers to remove their remote
/// `.zterm-tmp-<id>` temp files before the session is disconnected underneath
/// them (P3-07): a remove racing the disconnect would fail and leave the temp
/// behind. Bounded so tab close stays prompt when a transfer is wedged in an
/// uninterruptible syscall.
const SFTP_CANCEL_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Cancel every in-flight SFTP transfer of a closing session and wait
/// (bounded by `grace`) for the transfer tasks to run their temp-file
/// cleanup: each task removes its cancel-registry entry only AFTER the
/// cleanup ran, so an empty registry means every removal had its chance.
async fn cancel_sftp_transfers_within(cancels: &TransferCancels, grace: std::time::Duration) {
    {
        let map = cancels.lock();
        for c in map.values() {
            c.cancel();
        }
        if map.is_empty() {
            return;
        }
    }
    let deadline = std::time::Instant::now() + grace;
    while !cancels.lock().is_empty() && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

async fn cancel_sftp_transfers(cancels: &TransferCancels) {
    cancel_sftp_transfers_within(cancels, SFTP_CANCEL_GRACE).await;
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let remote_path = params
        .get("remotePath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let local_path = params
        .get("localPath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let transfer_id_num: u64 = params
        .get("transferId")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let transfer_id_key = transfer_id_num.to_string();

    let prepared = register_and_prepare_transfer(
        transfer_registry(&state, tab_id)?,
        transfer_id_key,
        ensure_sftp_transfer(&state, tab_id),
    )
    .await;
    let ((sftp, cancels), registration) = match prepared {
        Ok(value) => value,
        Err(error) => return Ok(json!({ "error": error })),
    };
    registration.check_registry(&cancels)?;
    let cancelled = registration.cancelled.clone();

    // Clean up the cancel registry when init (opening remote/local files) fails,
    // so dead entries don't accumulate over a long run
    let init = |s: Arc<russh_sftp::client::SftpSession>| {
        let cancelled = cancelled.clone();
        async move {
            use russh_sftp::protocol::OpenFlags;
            check_transfer_init_cancelled(&cancelled.flag)?;
            let file = s
                .open_with_flags(remote_path, OpenFlags::READ)
                .await
                .map_err(|e| SftpOpFailure::sftp_step("open", e))?;
            let metadata = file
                .metadata()
                .await
                .map_err(|e| SftpOpFailure::sftp_step("metadata", e))?;
            check_transfer_init_cancelled(&cancelled.flag)?;
            // Write to a local temp file first and rename on success; errors
            // remove the temp so partial data never masquerades as complete.
            let tmp_local = format!("{}.zterm-tmp-{}", local_path, transfer_id_num);
            let local = tokio::fs::File::create(&tmp_local)
                .await
                .map_err(|e| SftpOpFailure::other(format!("create: {e}")))?;
            Ok((file, metadata, tmp_local, local))
        }
    };
    let (_sftp, init_result) =
        transfer_init_with_rebuild(&app, &state, tab_id, &registration, sftp, init).await?;
    let (mut file, metadata, tmp_local, mut local) = match init_result {
        Ok(v) => v,
        Err(e) => {
            return Ok(json!({ "error": e.message }));
        }
    };
    let total = metadata.len();

    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let app2 = app.clone();
    let tid = tab_id.to_string();
    let tid_num = transfer_id_num; // number for JSON event
    let local_final = local_path.to_string(); // 'static, for the rename
    tokio::spawn(async move {
        let result = async {
            let mut buf = vec![0u8; 262144];
            let mut transferred: u64 = 0;
            let mut progress = ProgressThrottle::new(SFTP_PROGRESS_INTERVAL);
            loop {
                if cancelled.is_cancelled() {
                    return Err("Transfer cancelled".to_string());
                }
                // Race each blocking step against the cancel signal (P3-07): a
                // 256 KB chunk over a stalled link — or a server that stops
                // answering mid-request — otherwise postpones cancel/close
                // until the syscall returns. Dropping the in-flight SFTP
                // request is safe: russh-sftp multiplexes by request id and
                // discards the unclaimed reply.
                use tokio::io::AsyncReadExt;
                let n = tokio::select! {
                    _ = cancelled.cancelled() => return Err("Transfer cancelled".to_string()),
                    r = file.read(&mut buf) => r.map_err(|e| format!("read: {e}"))?,
                };
                if n == 0 {
                    break;
                }
                use tokio::io::AsyncWriteExt;
                tokio::select! {
                    _ = cancelled.cancelled() => return Err("Transfer cancelled".to_string()),
                    r = local.write_all(&buf[..n]) => r.map_err(|e| format!("write: {e}"))?,
                }
                transferred += n as u64;
                if progress.should_emit(transferred, total, std::time::Instant::now()) {
                    let _ = app2.emit(
                        "sftp-progress",
                        json!({
                            "tabId": tid, "transferId": tid_num,
                            "transferred": transferred, "total": total
                        }),
                    );
                }
            }
            if transferred > 0 && progress.needs_final_emit(transferred) {
                let _ = app2.emit(
                    "sftp-progress",
                    json!({
                        "tabId": tid, "transferId": tid_num,
                        "transferred": transferred, "total": total
                    }),
                );
            }
            // Atomically move into place on success
            local.sync_all().await.map_err(|e| format!("sync: {e}"))?;
            registration.check()?;
            drop(local);
            tokio::fs::rename(&tmp_local, &local_final)
                .await
                .map_err(|e| format!("rename: {e}"))?;
            Ok::<_, String>(total)
        }
        .await;
        // On failure/cancel: remove the temp file
        if result.is_err() {
            let _ = tokio::fs::remove_file(&tmp_local).await;
        }
        drop(registration);
        let _ = done_tx.send(result);
    });

    let result = done_rx.await.unwrap_or(Err("Transfer failed".to_string()));
    match result {
        Ok(total) => Ok(json!({ "ok": true, "total": total })),
        Err(e) => Ok(json!({ "error": e })),
    }
}

/// Move an uploaded temp file into place. russh-sftp 2.3's rename is a bare
/// SSH_FXP_RENAME (no posix-rename extension), which OpenSSH's sftp-server
/// rejects with SSH_FX_FAILURE when the destination exists — so an existing
/// destination is renamed aside to a temp backup first, the temp file takes
/// its place, and the backup is removed last. Deleting the destination before
/// the rename instead would lose both copies when the rename fails; this way
/// a failed swap-in restores the backup (best effort), so at least one
/// complete copy of the data always survives.
/// Split from sftp_upload's transfer loop for unit testing.
async fn finalize_upload_rename(
    sftp: &russh_sftp::client::SftpSession,
    tmp_remote: &str,
    remote_final: &str,
    remote_backup: &str,
) -> Result<(), String> {
    // lstat (not stat): a dangling symlink must count as existing too, or the
    // rename onto it fails just the same.
    if let Ok(md) = sftp.symlink_metadata(remote_final).await {
        // The backup-swap below is designed for FILES: renaming a DIRECTORY
        // aside succeeds, but the final remove_file on it fails (SSH_FXP_REMOVE
        // only takes files), leaving the user's directory moved away under a
        // backup name (B-P2-02). Refuse up front; the caller cleans up tmp.
        if md.is_dir() {
            return Err(format!("remote path is a directory: {remote_final}"));
        }
        // A stale backup from an earlier crashed run would block the rename
        // aside (rename cannot overwrite); clear it first.
        if sftp.symlink_metadata(remote_backup).await.is_ok() {
            sftp.remove_file(remote_backup)
                .await
                .map_err(|e| format!("stale backup remove: {e}"))?;
        }
        sftp.rename(remote_final, remote_backup)
            .await
            .map_err(|e| format!("backup rename: {e}"))?;
        if let Err(e) = sftp.rename(tmp_remote, remote_final).await {
            // Put the original back; if even that fails, the backup still
            // holds it, so the error says where it is.
            return Err(match sftp.rename(remote_backup, remote_final).await {
                Ok(()) => format!("rename: {e}"),
                Err(r) => {
                    format!("rename: {e}; original kept at {remote_backup} (restore failed: {r})")
                }
            });
        }
        sftp.remove_file(remote_backup).await.map_err(|e| {
            format!("backup remove: {e}; new file is in place, old copy left at {remote_backup}")
        })?;
    } else {
        sftp.rename(tmp_remote, remote_final)
            .await
            .map_err(|e| format!("rename: {e}"))?;
    }
    Ok(())
}

fn check_transfer_init_cancelled(
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<(), SftpOpFailure> {
    if cancelled.load(std::sync::atomic::Ordering::Acquire) {
        return Err(SftpOpFailure::other("Transfer cancelled".to_string()));
    }
    Ok(())
}

/// sftp_upload's init phase, split out for unit testing (same precedent as
/// finalize_upload_rename): validates the local source, then creates the
/// remote `.zterm-tmp-<id>` the transfer loop writes into. A failure AFTER
/// the temp was created — the local open erroring, or a dropped link losing
/// the open reply — removes it best-effort (the transfer loop's error path
/// does the same), so an init failure never orphans an empty temp file on
/// the server. Failures are classified for the mid-session rebuild (4a):
/// only a transport-level remote-open failure is channel_dead.
async fn prepare_upload(
    sftp: &russh_sftp::client::SftpSession,
    local_path: &str,
    remote_path: &str,
    transfer_id_num: u64,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<
    (
        std::fs::Metadata,
        String,
        russh_sftp::client::fs::File,
        tokio::fs::File,
    ),
    SftpOpFailure,
> {
    use russh_sftp::protocol::OpenFlags;
    check_transfer_init_cancelled(cancelled)?;
    // Reject local directories (drag-drop upload only checks synchronously in the frontend; this is the backstop, matching the Electron version's behavior)
    let local_meta = tokio::fs::metadata(local_path)
        .await
        .map_err(|e| SftpOpFailure::other(format!("stat: {e}")))?;
    if local_meta.is_dir() {
        return Err(SftpOpFailure::other("暂不支持上传文件夹".to_string()));
    }
    // Write to a remote temp file first and rename on success — on cancel/failure
    // the remote temp file is deleted, so no partial file remains (and TRUNCATE never clobbers an existing same-name file)
    let tmp_remote = format!("{}.zterm-tmp-{}", remote_path, transfer_id_num);
    let opened: Result<_, SftpOpFailure> = async {
        check_transfer_init_cancelled(cancelled)?;
        let file = sftp
            .open_with_flags(
                &tmp_remote,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| SftpOpFailure::sftp_step("open", e))?;
        check_transfer_init_cancelled(cancelled)?;
        let local = tokio::fs::File::open(local_path)
            .await
            .map_err(|e| SftpOpFailure::other(format!("open: {e}")))?;
        Ok((file, local))
    }
    .await;
    match opened {
        Ok((file, local)) => Ok((local_meta, tmp_remote, file, local)),
        Err(e) => {
            // The remote open may already have created the temp server-side
            // (a lost reply leaves the client no handle but the file exists):
            // remove it best-effort so a failed init never orphans it.
            let _ = sftp.remove_file(&tmp_remote).await;
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let local_path = params
        .get("localPath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let remote_path = params
        .get("remotePath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let transfer_id_num: u64 = params
        .get("transferId")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let transfer_id_key = transfer_id_num.to_string();

    let prepared = register_and_prepare_transfer(
        transfer_registry(&state, tab_id)?,
        transfer_id_key,
        ensure_sftp_transfer(&state, tab_id),
    )
    .await;
    let ((sftp, cancels), registration) = match prepared {
        Ok(value) => value,
        Err(error) => return Ok(json!({ "error": error })),
    };
    registration.check_registry(&cancels)?;
    let cancelled = registration.cancelled.clone();

    // Same-directory backup name finalize_upload_rename swaps the old file
    // aside to; carries the transfer id like the temp name so concurrent
    // uploads of one destination cannot collide on it.
    let remote_backup = format!("{}.zterm-bak-{}", remote_path, transfer_id_num);
    // Clean up the cancel registry when init fails
    let (sftp, init_result) =
        transfer_init_with_rebuild(&app, &state, tab_id, &registration, sftp, |s| {
            let cancelled = cancelled.clone();
            async move {
                prepare_upload(
                    &s,
                    local_path,
                    remote_path,
                    transfer_id_num,
                    &cancelled.flag,
                )
                .await
            }
        })
        .await?;
    let (local_meta, tmp_remote, mut file, mut local) = match init_result {
        Ok(v) => v,
        Err(e) => {
            return Ok(json!({ "error": e.message }));
        }
    };
    let total = local_meta.len();

    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let app2 = app.clone();
    let tid = tab_id.to_string();
    let tid_num = transfer_id_num;
    let sftp2 = sftp.clone();
    let remote_final = remote_path.to_string(); // 'static, for the rename
    tokio::spawn(async move {
        let result = async {
            let mut buf = vec![0u8; 262144];
            let mut transferred: u64 = 0;
            let mut progress = ProgressThrottle::new(SFTP_PROGRESS_INTERVAL);
            loop {
                if cancelled.is_cancelled() {
                    return Err("Transfer cancelled".to_string());
                }
                // Cancel-checked IO (P3-07): a stalled link or a wedged server
                // no longer postpones cancel/close until a 256 KB syscall
                // returns. Dropping an in-flight SFTP request is safe — the
                // session multiplexes by request id and discards the reply.
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let n = tokio::select! {
                    _ = cancelled.cancelled() => return Err("Transfer cancelled".to_string()),
                    r = local.read(&mut buf) => r.map_err(|e| format!("read: {e}"))?,
                };
                if n == 0 {
                    break;
                }
                tokio::select! {
                    _ = cancelled.cancelled() => return Err("Transfer cancelled".to_string()),
                    r = file.write_all(&buf[..n]) => r.map_err(|e| format!("write: {e}"))?,
                }
                transferred += n as u64;
                if progress.should_emit(transferred, total, std::time::Instant::now()) {
                    let _ = app2.emit(
                        "sftp-progress",
                        json!({
                            "tabId": tid, "transferId": tid_num,
                            "transferred": transferred, "total": total
                        }),
                    );
                }
            }
            if transferred > 0 && progress.needs_final_emit(transferred) {
                let _ = app2.emit(
                    "sftp-progress",
                    json!({
                        "tabId": tid, "transferId": tid_num,
                        "transferred": transferred, "total": total
                    }),
                );
            }
            file.sync_all().await.map_err(|e| format!("sync: {e}"))?;
            registration.check()?;
            drop(file);
            // Atomically move into place on success
            finalize_upload_rename(&sftp2, &tmp_remote, &remote_final, &remote_backup).await?;
            Ok::<_, String>(total)
        }
        .await;
        // On failure/cancel: remove the remote temp file
        if result.is_err() {
            let _ = sftp2.remove_file(&tmp_remote).await;
        }
        drop(registration);
        let _ = done_tx.send(result);
    });

    let result = done_rx.await.unwrap_or(Err("Transfer failed".to_string()));
    match result {
        Ok(total) => Ok(json!({ "ok": true, "total": total })),
        Err(e) => Ok(json!({ "error": e })),
    }
}

#[tauri::command]
pub fn sftp_cancel_transfer(
    state: State<'_, SessionMap>,
    args: Vec<Value>,
) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
    let transfer_id_num: u64 = params
        .get("transferId")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let transfer_id_str = transfer_id_num.to_string();
    let transfer_id = transfer_id_str; // for HashMap key
    let map = state.lock();
    if let Some(SessionType::Ssh(s)) = map.get(tab_id) {
        return Ok(json!({ "ok": cancel_registered_transfer(&s.transfer_cancels, &transfer_id) }));
    }
    Ok(json!({ "ok": false }))
}

#[tauri::command]
pub async fn open_in_explorer(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let path = params
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if path.is_empty() {
        return Ok(json!({ "error": "missing path" }));
    }
    // Windows: open explorer and select the file off the UI thread.
    let _ = tokio::task::spawn_blocking(move || {
        let _ = std::process::Command::new("explorer")
            .arg("/select,")
            .arg(path)
            .spawn();
    })
    .await;
    Ok(json!({ "ok": true }))
}

// Local filesystem probe for the drag-drop folder guard: the renderer's fs
// shim cannot stat, so the SFTP drop handler asks here before creating a
// transfer entry for a dropped path.
#[tauri::command]
pub async fn local_path_stat(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let path = params
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if path.is_empty() {
        return Ok(json!({ "error": "missing path" }));
    }
    match tokio::fs::metadata(&path).await {
        Ok(meta) => Ok(json!({ "isDir": meta.is_dir(), "isFile": meta.is_file() })),
        Err(e) => Ok(json!({ "error": format!("{e}") })),
    }
}

// ── Native file dialogs ──

/// The renderer passes Electron-style dialog `properties`; only openDirectory
/// changes the dialog kind (the folder picker sets FOS_PICKFOLDERS — plain
/// pick_files can never select a directory). Split from show_open_dialog's
/// dialog IO for unit testing.
fn open_dialog_wants_directory(args: &[Value]) -> bool {
    args.first()
        .and_then(|v| v.get("properties"))
        .and_then(|v| v.as_array())
        .map(|props| props.iter().any(|p| p.as_str() == Some("openDirectory")))
        .unwrap_or(false)
}

#[tauri::command]
pub async fn show_open_dialog(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    if open_dialog_wants_directory(&args) {
        app.dialog().file().pick_folders(move |paths| {
            let _ = tx.send(paths);
        });
    } else {
        app.dialog().file().pick_files(move |paths| {
            let _ = tx.send(paths);
        });
    }
    let paths = rx.await.unwrap_or(None);
    match paths {
        Some(p) => {
            let file_paths: Vec<Value> = p.iter().map(|p| json!(p.to_string())).collect();
            Ok(json!({ "filePaths": file_paths }))
        }
        None => Ok(json!({ "canceled": true, "filePaths": [] })),
    }
}

#[tauri::command]
pub async fn show_save_dialog(app: AppHandle, args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let default_path = params
        .get("defaultPath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(default_path)
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let path = rx.await.unwrap_or(None);
    match path {
        Some(p) => Ok(json!({ "filePath": p.to_string() })),
        None => Ok(json!({ "canceled": true })),
    }
}

// ── Quit ready ──

#[derive(Default)]
struct QuitFlowState {
    requested: bool,
    generation: u64,
}

static QUIT_FLOW_STATE: parking_lot::Mutex<QuitFlowState> =
    parking_lot::Mutex::new(QuitFlowState {
        requested: false,
        generation: 0,
    });

fn begin_quit_in(state: &mut QuitFlowState) -> Option<u64> {
    if state.requested {
        return None;
    }
    state.requested = true;
    state.generation = state.generation.wrapping_add(1);
    Some(state.generation)
}

fn cancel_quit_in(state: &mut QuitFlowState) {
    state.requested = false;
    state.generation = state.generation.wrapping_add(1);
}

fn quit_force_exit_pending_in(state: &QuitFlowState, generation: u64) -> bool {
    state.requested && state.generation == generation
}

/// Start one graceful-quit attempt, or return None when one is already active.
pub fn begin_quit() -> Option<u64> {
    begin_quit_in(&mut QUIT_FLOW_STATE.lock())
}

/// Abort the active attempt and invalidate every watchdog token issued so far.
#[tauri::command]
pub fn cancel_quit() {
    cancel_quit_in(&mut QUIT_FLOW_STATE.lock());
}

/// A watchdog may exit only for the still-active attempt that created it.
pub fn quit_force_exit_pending(generation: u64) -> bool {
    quit_force_exit_pending_in(&QUIT_FLOW_STATE.lock(), generation)
}

#[tauri::command]
pub async fn quit_ready() -> Value {
    // Drain queued off-UI-thread config saves with a bounded timeout before
    // terminating so a hung disk cannot wedge quit after cancel-quit.
    let _ = tokio::task::spawn_blocking(drain_config_writes).await;
    std::process::exit(0);
}

// ── Clipboard (OSC 52 copy/paste) ──
// OSC 52 is triggered by terminal output (vim/tmux yank), outside any WebView2 user
// gesture, so navigator.clipboard throws NotAllowedError — the system clipboard API is required

// Serialize clipboard access off the UI thread so concurrent OSC 52 / paste
// calls do not race OpenClipboard and arboard's Windows retry never blocks the
// WebView2 message loop. Creating and dropping `arboard::Clipboard` per call
// satisfies arboard's drop-before-exit contract, avoids doubling Windows
// ClipboardOccupied retry latency (ZST handle), and relies on arboard's own
// platform handle management (including X11's internal static clipboard).
static CLIPBOARD_LOCK: Mutex<()> = Mutex::new(());

fn with_system_clipboard<T>(
    op: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>,
) -> Result<T, String> {
    let _guard = CLIPBOARD_LOCK.lock();
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard: {e}"))?;
    op(&mut cb).map_err(|e| format!("clipboard: {e}"))
}

#[tauri::command]
pub async fn clipboard_write_text(args: Vec<Value>) -> Result<Value, String> {
    let params = args.into_iter().next().unwrap_or(json!({}));
    let text = params
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    tokio::task::spawn_blocking(move || with_system_clipboard(|cb| cb.set_text(text.as_str())))
        .await
        .map_err(|e| format!("clipboard task failed: {e}"))??;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn clipboard_read_text(args: Vec<Value>) -> Result<String, String> {
    let _ = args;
    tokio::task::spawn_blocking(|| with_system_clipboard(|cb| cb.get_text()))
        .await
        .map_err(|e| format!("clipboard task failed: {e}"))?
}

// ── Unit tests ──

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(backend: &str) -> PendingConnection {
        PendingConnection {
            cancel: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            backend: backend.to_string(),
            size: None,
        }
    }

    #[test]
    fn cancel_pending_by_backend_locates_the_generation_anywhere() {
        // The attempt lives under its token (a display address may have moved
        // or been reused); a backend-named cancellation must still find it.
        let mut pm = HashMap::new();
        pm.insert("att_1".to_string(), entry("ssh_2"));
        assert_eq!(
            cancel_pending(&mut pm, PendingSelector::Backend("ssh_2")),
            Some("ssh_2".to_string())
        );
        assert!(pm.is_empty());
        // An unknown backend cancels nothing and never falls through to
        // another attempt.
        let mut pm2 = HashMap::new();
        pm2.insert("att_1".to_string(), entry("ssh_5"));
        pm2.insert("att_2".to_string(), entry("ssh_6"));
        assert_eq!(
            cancel_pending(&mut pm2, PendingSelector::Backend("ssh_9")),
            None
        );
        assert_eq!(pm2.len(), 2);
        assert!(!pm2["att_1"]
            .cancel
            .load(std::sync::atomic::Ordering::Relaxed));
        assert!(!pm2["att_2"]
            .cancel
            .load(std::sync::atomic::Ordering::Relaxed));
    }

    #[test]
    fn cancel_pending_by_attempt_selects_exactly_that_attempt() {
        // Close before the backend id is known to the renderer: the token
        // alone selects the attempt; sibling attempts stay untouched.
        let mut pm = HashMap::new();
        pm.insert("att_a".to_string(), entry("ssh_5"));
        pm.insert("att_b".to_string(), entry("ssh_7"));
        assert_eq!(
            cancel_pending(&mut pm, PendingSelector::Attempt("att_a")),
            Some("ssh_5".to_string())
        );
        assert_eq!(pm.len(), 1);
        assert!(pm.contains_key("att_b"));
        assert!(!pm["att_b"]
            .cancel
            .load(std::sync::atomic::Ordering::Relaxed));
        // Unknown token is a no-op.
        assert_eq!(
            cancel_pending(&mut pm, PendingSelector::Attempt("att_ghost")),
            None
        );
        assert_eq!(pm.len(), 1);
    }

    #[test]
    fn complete_pending_never_removes_a_successor_entry() {
        let mut pm = HashMap::new();
        pm.insert("att_new".to_string(), entry("ssh_2"));
        // The old task finishing must not remove a successor's entry — not
        // via its own (now absent) token...
        assert!(!complete_pending(&mut pm, "att_old", "ssh_2"));
        assert_eq!(pm.len(), 1);
        // ...and not via a stale backend id under a live token.
        pm.insert("att_stale".to_string(), entry("ssh_1"));
        assert!(!complete_pending(&mut pm, "att_stale", "ssh_99"));
        assert_eq!(pm.len(), 2);
        // Completing its own attempt (token + backend match) removes it.
        assert!(complete_pending(&mut pm, "att_new", "ssh_2"));
        assert!(!pm.contains_key("att_new"));
        assert!(pm.contains_key("att_stale"));
        // Completing with no entry is a no-op.
        assert!(!complete_pending(&mut pm, "att_new", "ssh_2"));
    }

    #[test]
    fn pending_resize_is_cached_on_the_attempt_and_used_for_request_pty() {
        // The renderer fits and reports the real size right after
        // ssh-connecting — long before the handshake registers the session.
        // That resize must land on the pending attempt so request_pty opens
        // the PTY at the real size instead of the 80x24 default.
        let mut pm = HashMap::new();
        pm.insert("att_1".to_string(), entry("ssh_7"));
        assert!(cache_pending_size(&mut pm, "ssh_7", (132, 43)));
        assert_eq!(pending_size_for(&pm, "att_1"), Some((132, 43)));
        // Latest report wins (the user may keep resizing during the handshake).
        assert!(cache_pending_size(&mut pm, "ssh_7", (100, 30)));
        assert_eq!(pending_size_for(&pm, "att_1"), Some((100, 30)));
        // No cached size -> the caller falls back to its default.
        pm.insert("att_2".to_string(), entry("ssh_8"));
        assert_eq!(pending_size_for(&pm, "att_2"), None);
    }

    #[test]
    fn pending_resize_for_an_unknown_backend_caches_nothing() {
        // Stale resizes (destroyed session, already-registered tab) match no
        // pending attempt and must not grow or corrupt the registry.
        let mut pm = HashMap::new();
        pm.insert("att_1".to_string(), entry("ssh_7"));
        assert!(!cache_pending_size(&mut pm, "ssh_gone", (200, 50)));
        assert_eq!(pm.len(), 1);
        assert_eq!(pending_size_for(&pm, "att_1"), None);
        // Caching is scoped to the matching attempt: a sibling attempt's
        // cached size is untouched by another attempt's resize.
        pm.insert("att_2".to_string(), entry("ssh_9"));
        assert!(cache_pending_size(&mut pm, "ssh_7", (120, 40)));
        assert_eq!(pending_size_for(&pm, "att_1"), Some((120, 40)));
        assert_eq!(pending_size_for(&pm, "att_2"), None);
    }

    #[test]
    fn concurrent_lineage_attempts_do_not_supersede_each_other() {
        // Registration is keyed by attempt token: a reconnect's NEW attempt
        // registering while the OLD attempt is still pending leaves the old
        // entry in place (the renderer cancels it explicitly by identity).
        let mut pm = HashMap::new();
        pm.insert("att_old".to_string(), entry("ssh_1"));
        pm.insert("att_new".to_string(), entry("ssh_2"));
        assert_eq!(pm.len(), 2, "no implicit supersede at registration");
        // Explicit backend-named cancel of the old attempt leaves the new.
        assert_eq!(
            cancel_pending(&mut pm, PendingSelector::Backend("ssh_1")),
            Some("ssh_1".to_string())
        );
        assert!(pm.contains_key("att_new"));
    }

    #[test]
    fn pending_guard_registers_and_cleans_up_on_every_terminal_drop() {
        let pm: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        // Registration happens at guard construction (register-before-emit).
        {
            let _g = PendingGuard::new(Arc::clone(&pm), "att_a".to_string(), "ssh_1".to_string());
            assert!(pm.lock().contains_key("att_a"), "registered while in scope");
        }
        // Early error return shape: plain drop (any `?` bail) removes the own entry.
        assert!(pm.lock().is_empty(), "own entry removed on drop");

        // Success shape: explicit complete_pending first, then drop — no-op,
        // no panic, successor entries untouched.
        pm.lock().insert("att_other".to_string(), entry("ssh_9"));
        {
            let _g = PendingGuard::new(Arc::clone(&pm), "att_b".to_string(), "ssh_2".to_string());
            assert!(complete_pending(&mut *pm.lock(), "att_b", "ssh_2"));
        }
        let pm2 = pm.lock();
        assert!(!pm2.contains_key("att_b"));
        assert!(
            pm2.contains_key("att_other"),
            "successor entry survives the drop"
        );
        drop(pm2);

        // Cancellation shape: cancel_pending removed the entry before drop.
        {
            let _g = PendingGuard::new(Arc::clone(&pm), "att_c".to_string(), "ssh_3".to_string());
            assert_eq!(
                cancel_pending(&mut *pm.lock(), PendingSelector::Attempt("att_c")),
                Some("ssh_3".to_string())
            );
        }
        assert!(!pm.lock().contains_key("att_c"), "no re-insert by the drop");
        assert!(pm.lock().contains_key("att_other"));
    }

    #[test]
    fn pending_guard_error_path_between_registration_and_tail() {
        // The registration-site lifetime integration: once the guard exists,
        // EVERY path out of the scope — including an early `?` return modeled
        // here as a mid-scope drop — leaves no entry behind, while a sibling
        // attempt registered under its own key is isolated.
        let pm: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let sibling =
            PendingGuard::new(Arc::clone(&pm), "att_sib".to_string(), "ssh_5".to_string());
        let result: Result<(), String> = (|| {
            let _g = PendingGuard::new(Arc::clone(&pm), "att_err".to_string(), "ssh_4".to_string());
            Err("SSH auth: boom".to_string()) // early bail, like every map_err `?`
        })();
        assert!(result.is_err());
        let guard_map = pm.lock();
        assert!(
            !guard_map.contains_key("att_err"),
            "error return cleaned its own entry"
        );
        assert!(
            guard_map.contains_key("att_sib"),
            "sibling still registered while in scope"
        );
        drop(guard_map);
        drop(sibling);
        assert!(pm.lock().is_empty());
    }

    #[test]
    fn guard_retains_cancellation_flag_across_concurrent_remove() {
        // Test-integration regression for the insert -> cancel/remove ->
        // flag-use window (single-threaded here; in production the removal
        // comes from a concurrent Tauri command thread). The task MUST
        // observe its cancellation at subsequent checkpoints through the
        // SAME Arc the guard inserted.
        let pm: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let guard = PendingGuard::new(
            Arc::clone(&pm),
            "att_race".to_string(),
            "ssh_10".to_string(),
        );
        // "Renderer" cancels by token right after the insert, before the
        // task would have taken its flag: removes the entry AND sets the
        // flag on the inserted Arc.
        assert_eq!(
            cancel_pending(&mut *pm.lock(), PendingSelector::Attempt("att_race")),
            Some("ssh_10".to_string())
        );
        // Corrected behavior: the guard's own flag reads cancelled — this is
        // the acquisition ssh_connect now performs (_guard.cancel_flag()).
        let cancel_flag = guard.cancel_flag();
        assert!(
            cancel_flag.load(std::sync::atomic::Ordering::Relaxed),
            "task must observe the cancellation that landed after the insert"
        );
        // Old source-faithful ordering, reproduced with the same real
        // registry state: re-look the entry up AFTER the removal, with the
        // fresh-false fallback the old call site had. That acquisition — and
        // only that acquisition — discards the cancellation. (Test
        // integration of the ordering; the concurrent interleaving in
        // production is the same remove between insert and acquisition.)
        let old_ordering_flag = {
            let registry = pm.lock();
            match registry.get("att_race") {
                Some(entry) => Arc::clone(&entry.cancel),
                None => Arc::new(std::sync::atomic::AtomicBool::new(false)),
            }
        };
        assert!(
            !old_ordering_flag.load(std::sync::atomic::Ordering::Relaxed),
            "old relookup ordering loses the cancellation (this must stay false)"
        );
        let registry_flag_gone = !pm.lock().contains_key("att_race");
        assert!(registry_flag_gone, "entry already removed by the cancel");
        drop(guard);
        assert!(pm.lock().is_empty(), "drop after removal is a no-op");
    }

    #[test]
    fn guard_cancellation_of_a_sibling_never_leaks_into_this_attempt() {
        // Successor isolation on the same window: cancelling a DIFFERENT
        // attempt by its own token leaves this guard's flag untouched.
        let pm: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let guard = PendingGuard::new(
            Arc::clone(&pm),
            "att_keep".to_string(),
            "ssh_11".to_string(),
        );
        {
            let _victim = PendingGuard::new(
                Arc::clone(&pm),
                "att_victim".to_string(),
                "ssh_12".to_string(),
            );
            assert_eq!(
                cancel_pending(&mut *pm.lock(), PendingSelector::Attempt("att_victim")),
                Some("ssh_12".to_string())
            );
        }
        let cancel_flag = guard.cancel_flag();
        assert!(
            !cancel_flag.load(std::sync::atomic::Ordering::Relaxed),
            "sibling cancellation must not cancel this attempt"
        );
        assert!(pm.lock().contains_key("att_keep"));
        drop(guard);
        assert!(pm.lock().is_empty());
    }

    #[test]
    fn base64_roundtrip() {
        let long = "a".repeat(1000);
        let cases: Vec<String> = vec!["", "hello", "密码🔑", &long]
            .into_iter()
            .map(String::from)
            .collect();
        for c in cases {
            let enc = base64_encode_bytes(c.as_bytes());
            let dec = base64_decode_raw(&enc);
            assert_eq!(dec, c.as_bytes(), "base64 roundtrip failed");
        }
    }

    #[test]
    fn base64_padding() {
        // Padding correctness for 1-byte and 2-byte inputs
        assert_eq!(base64_encode_bytes(b"a"), "YQ==");
        assert_eq!(base64_encode_bytes(b"ab"), "YWI=");
        assert_eq!(base64_encode_bytes(b"abc"), "YWJj");
    }

    #[test]
    fn login_script_unescape() {
        assert_eq!(unescape(r"ls\n"), "ls\n");
        assert_eq!(unescape(r"a\tb\c"), "a\tb\\c");
        assert_eq!(unescape(r"no-escape"), "no-escape");
        assert_eq!(unescape("trailing\\"), "trailing\\");
    }

    #[test]
    fn login_script_ensure_newline() {
        assert_eq!(ensure_newline("cmd"), "cmd\n");
        assert_eq!(ensure_newline("cmd\n"), "cmd\n");
        assert_eq!(ensure_newline("cmd\r"), "cmd\r");
    }

    #[test]
    fn parse_login_scripts_filters_empty() {
        let val = json!([
            { "expect": "Password:", "send": "secret", "isRegex": false },
            { "expect": "", "send": "" }, // empty entries must be filtered out
            { "expect": "Are you sure?", "send": "y\n", "optional": true },
        ]);
        let scripts = parse_login_scripts(&val);
        assert_eq!(scripts.len(), 2);
        assert_eq!(scripts[0].expect, "Password:");
        assert_eq!(scripts[0].send, "secret");
        assert_eq!(scripts[1].expect, "Are you sure?");
        assert_eq!(scripts[1].send, "y\n");
        assert!(scripts[1].optional);
    }

    #[test]
    fn parse_login_scripts_non_array() {
        assert!(parse_login_scripts(&json!({"expect": "x"})).is_empty());
        assert!(parse_login_scripts(&json!(null)).is_empty());
    }

    #[test]
    fn decrypt_password_legacy_tauri_format() {
        // Legacy tauri:<base64> format compatibility
        let plain = "secret123";
        let enc = format!("tauri:{}", base64_encode_bytes(plain.as_bytes()));
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_plain_base64_no_prefix() {
        // Early Tauri plaintext base64 with no prefix
        let plain = "pw-明文-🔑";
        let enc = base64_encode_bytes(plain.as_bytes());
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_electron_v10_format() {
        // Electron OSCrypt: "v10" header + nonce(12) + AES-GCM ciphertext (AES key from Local State)
        // Verifies the full chain when an Electron Local State exists on this machine; skipped otherwise
        let Some(key) = load_oscrypt_key() else {
            eprintln!("skip: no Electron Local State on this machine");
            return;
        };
        let plain = "electron-secret-密码";
        let blob = build_oscrypt_blob(b"v10", &key, plain);
        let enc = base64_encode_bytes(&blob);
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_electron_v11_format() {
        let Some(key) = load_oscrypt_key() else {
            eprintln!("skip: no Electron Local State on this machine");
            return;
        };
        let plain = "electron-v11-secret";
        let blob = build_oscrypt_blob(b"v11", &key, plain);
        let enc = base64_encode_bytes(&blob);
        assert_eq!(decrypt_password_value(&enc).as_deref(), Some(plain));
    }

    #[test]
    fn decrypt_password_electron_format_corrupt_not_fallback() {
        // v10 header with corrupt ciphertext: must not degrade to plaintext (garbage must not become the password)
        let enc = base64_encode_bytes(b"v10garbage-not-valid-cipher");
        assert_eq!(decrypt_password_value(&enc), None);
    }

    #[test]
    fn aes_gcm_payload_roundtrip() {
        // Pure-function check: AES-256-GCM encrypt → decrypt roundtrip
        use aes_gcm::aead::{Aead, KeyInit};
        let key = [7u8; 32];
        let plain = b"roundtrip payload";
        let nonce = [1u8; 12];
        let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key).unwrap();
        let ct = cipher
            .encrypt(aes_gcm::Nonce::from_slice(&nonce), plain.as_slice())
            .expect("encrypt");
        let mut payload = nonce.to_vec();
        payload.extend_from_slice(&ct);
        let dec = aes_gcm_decrypt_payload(&key, &payload).expect("decrypt");
        assert_eq!(dec, plain);
        // A wrong key fails decryption
        let bad_key = [8u8; 32];
        assert!(aes_gcm_decrypt_payload(&bad_key, &payload).is_none());
        // Invalid inputs
        assert!(aes_gcm_decrypt_payload(&key, &[]).is_none());
        assert!(aes_gcm_decrypt_payload(&[1u8; 16], &payload).is_none());
    }

    #[test]
    fn filter_system_fonts_excludes_at_and_system_fonts() {
        let fonts = vec![
            "JetBrains Mono".into(),
            "@JetBrains Mono".into(),
            "System".into(),
            "@System".into(),
            "宋体".into(),
            "@宋体".into(),
            "Terminal".into(),
            "Cascadia Code".into(),
            "Consolas".into(),
        ];
        let filtered = filter_system_fonts(fonts);
        assert_eq!(
            filtered,
            vec!["JetBrains Mono", "宋体", "Cascadia Code", "Consolas"]
        );
        // Normal fonts are kept; @-prefixed and System-class fonts are all excluded
        assert!(!filtered.iter().any(|f| f.starts_with('@')));
        assert!(!filtered
            .iter()
            .any(|f| matches!(f.as_str(), "System" | "Terminal")));
    }

    #[test]
    fn filter_system_fonts_empty_input() {
        assert!(filter_system_fonts(vec![]).is_empty());
        // A normal Chinese font name must not be filtered out
        let filtered = filter_system_fonts(vec!["微软雅黑".into()]);
        assert_eq!(filtered, vec!["微软雅黑"]);
    }

    #[test]
    fn oscrypt_key_from_local_state() {
        // When an Electron Local State exists on this machine: the DPAPI-decrypted AES key must be 32 bytes
        let appdata = std::env::var("APPDATA").unwrap_or_default();
        let ls = std::path::Path::new(&appdata)
            .join("ZTerm")
            .join("Local State");
        if !ls.exists() {
            eprintln!("skip: no Electron Local State on this machine");
            return;
        }
        let key = load_oscrypt_key().expect("load oscrypt key");
        assert_eq!(key.len(), 32);
    }

    #[test]
    fn known_hosts_id_format() {
        // known_hosts key format: host:port
        let id = format!("{}:{}", "example.com", 2222);
        assert_eq!(id, "example.com:2222");
    }

    #[test]
    fn known_host_entry_unknown() {
        assert!(matches!(
            check_known_host_entry(None, "fp1"),
            HostKeyStatus::Unknown
        ));
    }

    #[test]
    fn known_host_entry_known_when_fingerprint_matches() {
        let entry = json!({ "algorithm": "ssh-ed25519", "fingerprint": "fp1" });
        assert!(matches!(
            check_known_host_entry(Some(&entry), "fp1"),
            HostKeyStatus::Known
        ));
    }

    #[test]
    fn known_host_entry_mismatch_reports_old_data() {
        let entry = json!({ "algorithm": "ssh-rsa", "fingerprint": "old-fp" });
        match check_known_host_entry(Some(&entry), "new-fp") {
            HostKeyStatus::Mismatch {
                old_algorithm,
                old_fingerprint,
            } => {
                assert_eq!(old_algorithm, "ssh-rsa");
                assert_eq!(old_fingerprint, "old-fp");
            }
            other => panic!("expected Mismatch, got {:?}", other),
        }
    }

    #[test]
    fn known_host_entry_missing_fields_handled() {
        // A record missing fingerprint/algorithm must not panic and counts as a mismatch
        let entry = json!({});
        match check_known_host_entry(Some(&entry), "fp") {
            HostKeyStatus::Mismatch {
                old_algorithm,
                old_fingerprint,
            } => {
                assert!(old_algorithm.is_empty());
                assert!(old_fingerprint.is_empty());
            }
            other => panic!("expected Mismatch, got {:?}", other),
        }
    }

    #[test]
    fn quit_watchdog_cancellation_invalidates_old_attempt_and_permits_retry() {
        let mut state = QuitFlowState::default();
        let first = begin_quit_in(&mut state).unwrap();
        assert!(quit_force_exit_pending_in(&state, first));
        assert!(begin_quit_in(&mut state).is_none());

        cancel_quit_in(&mut state);
        assert!(!quit_force_exit_pending_in(&state, first));

        let second = begin_quit_in(&mut state).unwrap();
        assert_ne!(first, second);
        assert!(!quit_force_exit_pending_in(&state, first));
        assert!(quit_force_exit_pending_in(&state, second));

        cancel_quit_in(&mut state);
        assert!(!quit_force_exit_pending_in(&state, second));
        assert!(begin_quit_in(&mut state).is_some());
    }

    #[test]
    fn default_config_shape() {
        let cfg = default_config();
        assert_eq!(cfg["version"], 1);
        assert!(cfg["profiles"].is_array());
        let names: Vec<&str> = cfg["profiles"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p["name"].as_str())
            .collect();
        assert!(names.contains(&"PowerShell"));
        assert!(names.contains(&"Command Prompt"));
        assert!(cfg["sshProfiles"].as_array().unwrap().is_empty());
        assert!(cfg["lastTabs"].as_array().unwrap().is_empty());
        assert_eq!(cfg["appearance"]["theme"], "dark");
        assert_eq!(cfg["appearance"]["adaptiveTabWidth"], false);
    }

    #[test]
    fn adaptive_tab_width_appearance_round_trip() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        // Legacy configs lacking adaptiveTabWidth default to false.
        let (legacy, corrupt) = sanitize_config(json!({
            "appearance": { "fontSize": 16 }
        }));
        assert!(!corrupt);
        assert_eq!(legacy["appearance"]["adaptiveTabWidth"], false);

        // Explicit adaptiveTabWidth survives save_appearance -> disk -> reload.
        let dir = config_test_dir("adaptive-tab-width");
        let primary = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(primary.parent().unwrap()).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();

        let mut cfg = load_config_from(&primary, &anchor);
        apply_appearance(
            &mut cfg,
            json!({
                "theme": "dark",
                "showStatusDot": true,
                "adaptiveTabWidth": true,
            }),
        );
        save_config_to(&primary, &anchor, &cfg).unwrap();

        let reloaded = load_config_from(&primary, &anchor);
        assert_eq!(reloaded["appearance"]["adaptiveTabWidth"], true);
        assert_eq!(reloaded["appearance"]["theme"], "dark");

        // Toggling back to false persists cleanly too.
        let mut cfg_off = reloaded;
        apply_appearance(
            &mut cfg_off,
            json!({
                "theme": "dark",
                "showStatusDot": true,
                "adaptiveTabWidth": false,
            }),
        );
        save_config_to(&primary, &anchor, &cfg_off).unwrap();

        let reloaded_off = load_config_from(&primary, &anchor);
        assert_eq!(reloaded_off["appearance"]["adaptiveTabWidth"], false);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_config_merges_user_values_over_defaults() {
        let raw = json!({
            "version": 1,
            "profiles": [{ "id": "git-bash", "name": "Git Bash", "type": "local" }],
            "appearance": { "fontSize": 16 },
            "customKey": { "nested": true },
        });
        let (cfg, corrupt) = sanitize_config(raw);
        assert!(!corrupt);
        // User fields override the defaults
        assert_eq!(cfg["profiles"].as_array().unwrap().len(), 1);
        assert_eq!(cfg["profiles"][0]["name"], "Git Bash");
        assert_eq!(cfg["appearance"]["fontSize"], 16);
        // Default fields are preserved
        assert_eq!(cfg["appearance"]["theme"], "dark");
        assert!(cfg["lastTabs"].is_array());
        // Custom fields are preserved
        assert_eq!(cfg["customKey"]["nested"], true);
    }

    #[test]
    fn sanitize_config_rejects_non_object_roots() {
        for raw in [
            json!(null),
            json!([]),
            json!("string"),
            json!(42),
            json!(true),
        ] {
            let raw_desc = format!("{:?}", raw);
            let (cfg, corrupt) = sanitize_config(raw);
            assert!(corrupt, "root {} should be marked corrupt", raw_desc);
            assert!(cfg.is_null(), "corrupt root must not yield a config value");
        }
    }

    #[test]
    fn sanitize_config_preserves_ssh_profiles() {
        let raw = json!({
            "sshProfiles": [{ "id": "s1", "name": "prod", "host": "example.com", "port": 22 }],
        });
        let (cfg, corrupt) = sanitize_config(raw);
        assert!(!corrupt);
        let ssh = cfg["sshProfiles"].as_array().unwrap();
        assert_eq!(ssh.len(), 1);
        assert_eq!(ssh[0]["host"], "example.com");
        assert_eq!(ssh[0]["port"], 22);
    }

    #[test]
    fn anchor_fallback_content_preserves_data_dir_pointer() {
        // The anchor is the only store of the custom dataDir pointer: the
        // fallback write must keep it while applying the new config.
        let existing = json!({ "dataDir": "D:/zterm-data", "lastTabs": ["stale"] });
        let new_config = json!({ "lastTabs": ["t1"], "appearance": { "fontSize": 16 } });
        let merged = anchor_fallback_content(Some(existing), &new_config);
        assert_eq!(merged["dataDir"], "D:/zterm-data");
        assert_eq!(merged["lastTabs"], json!(["t1"]));
        assert_eq!(merged["appearance"]["fontSize"], 16);
    }

    #[test]
    fn anchor_fallback_content_tolerates_missing_or_corrupt_anchor() {
        let new_config = json!({ "lastTabs": ["t1"] });
        // No anchor yet: the new config alone is written.
        let merged = anchor_fallback_content(None, &new_config);
        assert_eq!(merged["lastTabs"], json!(["t1"]));
        assert!(merged.get("dataDir").is_none());
        // A corrupt (non-object) anchor parses to nothing preservable.
        for corrupt in [json!(null), json!([]), json!("junk"), json!(42)] {
            let merged = anchor_fallback_content(Some(corrupt), &new_config);
            assert_eq!(merged["lastTabs"], json!(["t1"]));
            assert!(merged.get("dataDir").is_none());
        }
    }

    fn config_test_dir(name: &str) -> PathBuf {
        let checkout = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .canonicalize()
            .unwrap();
        let root = checkout.join("artifacts/e2e-tmp");
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        assert!(
            root.starts_with(&checkout),
            "config fixtures must stay in the checkout"
        );
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = root.join(format!(
            "zterm-cfgtest-{}-{name}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    // The corrupt-config backup is once-per-process (CONFIG_CORRUPT_HANDLED):
    // serialize tests that trip the flag so they cannot flip each other's
    // guard between the reset and the load call.
    static CORRUPT_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn load_config_from_reads_back_anchor_when_data_dir_config_missing() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        // The data dir staying unwritable must not reset settings to factory:
        // the anchor mirror (written by save_config's fallback) is read back.
        let dir = config_test_dir("anchor-readback");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({
                "dataDir": "D:/zterm-data",
                "appearance": { "fontSize": 18 },
                "quickCommands": [{ "name": "uptime" }],
            }))
            .unwrap(),
        )
        .unwrap();
        let cfg = load_config_from(&data_dir_config, &anchor);
        assert_eq!(cfg["appearance"]["fontSize"], 18);
        assert_eq!(cfg["quickCommands"][0]["name"], "uptime");
        // Defaults still fill the gaps, and the pointer does not leak into the
        // effective config.
        assert_eq!(cfg["appearance"]["theme"], "dark");
        assert!(cfg.get("dataDir").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_prefers_data_dir_config_over_anchor() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("data-dir-first");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(data_dir_config.parent().unwrap()).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &data_dir_config,
            serde_json::to_string(&json!({ "appearance": { "fontSize": 12 } })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({ "appearance": { "fontSize": 18 } })).unwrap(),
        )
        .unwrap();
        let cfg = load_config_from(&data_dir_config, &anchor);
        assert_eq!(cfg["appearance"]["fontSize"], 12);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_defaults_when_nothing_readable() {
        // The corrupt-anchor branch below trips the once-per-process backup
        // flag; hold the shared lock so flag-sensitive tests stay isolated.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("nothing");
        let missing = dir.join("missing").join("config.json");
        // Both missing → factory defaults.
        let cfg = load_config_from(&missing, &missing);
        assert_eq!(cfg, default_config());
        // Anchor present but not an object → defaults, no panic.
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "[1,2,3]").unwrap();
        let cfg = load_config_from(&missing, &anchor);
        assert_eq!(cfg, default_config());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn load_config_from_io_read_failure_is_not_corruption() {
        // A data-dir config that exists but cannot be READ (AV exclusive lock,
        // OneDrive placeholder, read-denying ACL) is an IO condition, not
        // corruption: no backup/toast may be promised (the same condition
        // defeats the backup copy), and the anchor mirror is consulted so a
        // later save does not overwrite the unreadable config with factory
        // defaults.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_CORRUPT_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("io-read-fail");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(data_dir_config.parent().unwrap()).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &data_dir_config,
            serde_json::to_string(&json!({ "appearance": { "fontSize": 12 } })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({
                "appearance": { "fontSize": 18 },
                "quickCommands": [{ "name": "uptime" }],
            }))
            .unwrap(),
        )
        .unwrap();
        // Hold the data-dir config open with no sharing allowed: read_to_string
        // fails with a sharing violation, like an AV/backup exclusive lock.
        let lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&data_dir_config)
                .unwrap()
        };
        let cfg = load_config_from(&data_dir_config, &anchor);
        drop(lock);
        // The anchor mirror is read back (dataDir stays out of the effective
        // config), not factory defaults.
        assert_eq!(cfg["appearance"]["fontSize"], 18);
        assert_eq!(cfg["quickCommands"][0]["name"], "uptime");
        assert!(cfg.get("dataDir").is_none());
        // No corrupt backup was taken and the corruption path never ran.
        let data_parent = data_dir_config.parent().unwrap();
        let backups: Vec<String> = std::fs::read_dir(data_parent)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("config.json.corrupt-"))
            .collect();
        assert!(
            backups.is_empty(),
            "no corrupt backup expected, got {backups:?}"
        );
        assert!(!CONFIG_CORRUPT_HANDLED.load(std::sync::atomic::Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn load_config_from_io_read_failure_on_anchor_leaves_mirror_intact() {
        // Same IO-not-corruption rule for the anchor: an unreadable anchor must
        // not be "rebuilt" with defaults — that would clobber the fallback
        // mirror under exactly the read-blocked-but-writable conditions (ACL,
        // released lock) the mirror exists for.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_CORRUPT_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("anchor-io-read-fail");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        let anchor_content = serde_json::to_string(
            &json!({ "dataDir": "D:/zterm-data", "appearance": { "fontSize": 18 } }),
        )
        .unwrap();
        std::fs::write(&anchor, &anchor_content).unwrap();
        let lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&anchor)
                .unwrap()
        };
        let cfg = load_config_from(&data_dir_config, &anchor);
        drop(lock);
        // Nothing readable → factory defaults, but the mirror survives
        // byte-identical: no backup copy, no rebuild, no notification flag.
        assert_eq!(cfg, default_config());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_content);
        let anchor_parent = anchor.parent().unwrap();
        let backups: Vec<String> = std::fs::read_dir(anchor_parent)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("config.json.corrupt-"))
            .collect();
        assert!(
            backups.is_empty(),
            "no corrupt backup expected, got {backups:?}"
        );
        assert!(!CONFIG_CORRUPT_HANDLED.load(std::sync::atomic::Ordering::SeqCst));
        // The unreadable anchor also sets the save-suppression flag now; reset
        // it so this test does not refuse writes in later save tests.
        assert!(CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn load_config_from_double_read_failure_suppresses_save_until_read_succeeds() {
        // Both config files exist but neither can be read (AV/backup exclusive
        // locks): load returns defaults AND marks persistence suppressed —
        // otherwise the next periodic save (15s save_last_tabs, settings
        // saves) would overwrite the still-unreadable files with factory
        // defaults the moment writability returns, losing SSH profiles and
        // encrypted passwords.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_CORRUPT_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("double-read-fail-suppress");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(data_dir_config.parent().unwrap()).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        let data_content =
            serde_json::to_string(&json!({ "appearance": { "fontSize": 12 } })).unwrap();
        let anchor_content = serde_json::to_string(&json!({
            "dataDir": "D:/zterm-data",
            "appearance": { "fontSize": 18 },
        }))
        .unwrap();
        std::fs::write(&data_dir_config, &data_content).unwrap();
        std::fs::write(&anchor, &anchor_content).unwrap();
        // Exclusive locks on both files: every read fails with a sharing violation.
        let data_lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&data_dir_config)
                .unwrap()
        };
        let anchor_lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&anchor)
                .unwrap()
        };
        let cfg = load_config_from(&data_dir_config, &anchor);
        // Double read failure → defaults, but flagged as unsafe to persist.
        assert_eq!(cfg, default_config());
        assert!(CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        // The suppressed save is refused outright, before any write attempt.
        let err = save_config_to(
            &data_dir_config,
            &anchor,
            &json!({ "appearance": { "fontSize": 99 } }),
        )
        .err()
        .expect("a suppressed save must be refused");
        assert!(err.contains("suppressed"), "unexpected error text: {err}");
        drop(anchor_lock);
        drop(data_lock);
        // Both files survived byte-identical: no defaults overwrite, no temp
        // leftovers from a rejected atomic write.
        assert_eq!(
            std::fs::read_to_string(&data_dir_config).unwrap(),
            data_content
        );
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_content);
        assert!(!data_dir_config.with_extension("json.tmp").exists());
        assert!(!anchor.with_extension("json.tmp").exists());
        // Recovery: with the locks gone, a successful read clears the
        // suppression and saving resumes — persisting the real config, not
        // the defaults that the failed load produced.
        let mut recovered = load_config_from(&data_dir_config, &anchor);
        assert_eq!(recovered["appearance"]["fontSize"], 12);
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        if let Value::Object(ref mut m) = recovered {
            m.insert("quickCommands".into(), json!([{ "name": "uptime" }]));
        }
        save_config_to(&data_dir_config, &anchor, &recovered).unwrap();
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(&data_dir_config).unwrap()).unwrap();
        assert_eq!(written["appearance"]["fontSize"], 12);
        assert_eq!(written["quickCommands"][0]["name"], "uptime");
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_corrupt_data_config_clears_stale_suppression() {
        // Corruption is a known state (remnants backed up, defaults safe to
        // save), so the corrupt branch must reconcile the suppression flag:
        // a stale suppression from an earlier unreadable load would otherwise
        // refuse every save until the process restarts.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_CORRUPT_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_PERSIST_SUPPRESSED.store(true, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("corrupt-clears-suppress");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(data_dir_config.parent().unwrap()).unwrap();
        std::fs::write(&data_dir_config, "{ not json").unwrap();
        let cfg = load_config_from(&data_dir_config, &anchor);
        assert_eq!(cfg, default_config());
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn load_config_from_single_read_failure_recovery_does_not_suppress_save() {
        // Control for the suppression fix: a data-dir read failure that
        // recovers through the anchor mirror is the long-standing path — the
        // flag must NOT be set and the recovered settings must keep saving
        // (old behavior, now guarded against regression).
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_CORRUPT_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("single-read-fail-recover");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(data_dir_config.parent().unwrap()).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &data_dir_config,
            serde_json::to_string(&json!({ "appearance": { "fontSize": 12 } })).unwrap(),
        )
        .unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({
                "appearance": { "fontSize": 18 },
                "quickCommands": [{ "name": "uptime" }],
            }))
            .unwrap(),
        )
        .unwrap();
        let data_lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&data_dir_config)
                .unwrap()
        };
        let cfg = load_config_from(&data_dir_config, &anchor);
        assert_eq!(cfg["appearance"]["fontSize"], 18);
        // Single read failure with a successful mirror recovery: not suppressed.
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        drop(data_lock);
        // Saving the recovered settings still works (writes them back to the
        // data dir now that it is writable again).
        save_config_to(&data_dir_config, &anchor, &cfg).unwrap();
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(&data_dir_config).unwrap()).unwrap();
        assert_eq!(written["appearance"]["fontSize"], 18);

        // Contrast: data-dir config absent and the anchor unreadable — nothing
        // is known about the stored settings, so persistence is suppressed.
        let dir2 = config_test_dir("anchor-only-read-fail");
        let data2 = dir2.join("data").join("config.json");
        let anchor2 = dir2.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor2.parent().unwrap()).unwrap();
        let anchor2_content =
            serde_json::to_string(&json!({ "appearance": { "fontSize": 18 } })).unwrap();
        std::fs::write(&anchor2, &anchor2_content).unwrap();
        let anchor2_lock = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&anchor2)
                .unwrap()
        };
        let cfg2 = load_config_from(&data2, &anchor2);
        assert_eq!(cfg2, default_config());
        assert!(CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        let err2 = save_config_to(&data2, &anchor2, &cfg2)
            .err()
            .expect("saving unreadable-mirror defaults must be refused");
        assert!(err2.contains("suppressed"), "unexpected error text: {err2}");
        drop(anchor2_lock);
        // Nothing was written: no defaults file created, mirror untouched.
        assert!(!data2.exists());
        assert_eq!(std::fs::read_to_string(&anchor2).unwrap(), anchor2_content);
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn load_config_from_missing_configs_keep_first_run_save_working() {
        // Fresh-install control: no config anywhere → defaults genuinely are
        // the state, suppression must stay off so the very first save lands.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("first-run-save");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        let cfg = load_config_from(&data_dir_config, &anchor);
        assert_eq!(cfg, default_config());
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        save_config_to(&data_dir_config, &anchor, &cfg).unwrap();
        assert!(data_dir_config.exists());
        let reloaded = load_config_from(&data_dir_config, &anchor);
        assert_eq!(reloaded, cfg);
        // With every file absent the on-disk state is known, so a stale
        // suppression (e.g. the user deleted the unreadable files while the
        // app ran) must clear instead of wedging saves forever.
        CONFIG_PERSIST_SUPPRESSED.store(true, std::sync::atomic::Ordering::SeqCst);
        let gone = dir.join("gone").join("config.json");
        let cfg2 = load_config_from(&gone, &gone);
        assert_eq!(cfg2, default_config());
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_default_data_dir_carries_settings_back() {
        // Resetting to the default data dir must not abandon the settings from
        // the custom-dir era: both the default config and the anchor mirror
        // receive them, with the dataDir pointer gone.
        let dir = config_test_dir("restore-default");
        let default_config = dir.join("default").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({ "dataDir": "D:/zterm-data", "legacyKey": 1 })).unwrap(),
        )
        .unwrap();
        let current = json!({
            "dataDir": "D:/zterm-data",
            "appearance": { "fontSize": 20 },
            "quickCommands": [{ "name": "uptime" }],
        });
        restore_default_data_dir(&default_config, &anchor, &current).unwrap();
        let written_default: Value =
            serde_json::from_str(&std::fs::read_to_string(&default_config).unwrap()).unwrap();
        assert_eq!(written_default["appearance"]["fontSize"], 20);
        assert_eq!(written_default["quickCommands"][0]["name"], "uptime");
        assert!(written_default.get("dataDir").is_none());
        let written_anchor: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(written_anchor["appearance"]["fontSize"], 20);
        assert_eq!(written_anchor["legacyKey"], 1);
        assert!(written_anchor.get("dataDir").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_default_data_dir_reports_unwritable_default_dir() {
        // An unwritable default dir must surface as an error (set_data_dir
        // turns it into the command's error payload) instead of a silent
        // success that resurrectes the stale pre-switch config on the next
        // launch and drops the custom-dir era's settings.
        let dir = config_test_dir("restore-default-unwritable");
        // A config path routed through a regular file can never be written.
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, "file").unwrap();
        let default_config = blocker.join("sub").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({ "dataDir": "D:/zterm-data" })).unwrap(),
        )
        .unwrap();
        let err = restore_default_data_dir(
            &default_config,
            &anchor,
            &json!({ "appearance": { "fontSize": 20 } }),
        )
        .err()
        .expect("an unwritable default dir must error");
        assert!(err.contains("write "), "unexpected error text: {err}");
        // The anchor was not touched: its dataDir pointer keeps the app on the
        // working custom dir rather than a half-migrated default one.
        let anchor_value: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(anchor_value["dataDir"], "D:/zterm-data");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_default_data_dir_reports_anchor_write_failure() {
        // The anchor mirror write is verified too: with the default-dir copy
        // in place but the anchor unwritable, reporting success would leave a
        // stale dataDir pointer that wins over the restored config.
        let dir = config_test_dir("restore-default-anchor-fail");
        let default_config = dir.join("default").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, r#"{ "dataDir": "D:/zterm-data" }"#).unwrap();
        // Block the anchor's temp slot with a directory so its atomic write fails.
        std::fs::create_dir_all(anchor.with_extension("json.tmp")).unwrap();
        let err = restore_default_data_dir(
            &default_config,
            &anchor,
            &json!({ "appearance": { "fontSize": 20 } }),
        )
        .err()
        .expect("an anchor write failure must error");
        assert!(err.contains("write "), "unexpected error text: {err}");
        // The default-dir copy did land, and the anchor kept its old content.
        let written_default: Value =
            serde_json::from_str(&std::fs::read_to_string(&default_config).unwrap()).unwrap();
        assert_eq!(written_default["appearance"]["fontSize"], 20);
        assert_eq!(
            std::fs::read_to_string(&anchor).unwrap(),
            r#"{ "dataDir": "D:/zterm-data" }"#
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_config_to_dir_reports_unwritable_targets() {
        // Success: a missing directory is created and the config lands in it.
        let dir = config_test_dir("write-config");
        let target = dir.join("new-dir");
        write_config_to_dir(&target, &json!({ "appearance": { "fontSize": 15 } })).unwrap();
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(target.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(written["appearance"]["fontSize"], 15);
        // Failure: a path through a regular file cannot become a directory —
        // the error must surface instead of being swallowed.
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, "file").unwrap();
        let bad = blocker.join("sub");
        assert!(write_config_to_dir(&bad, &json!({})).is_err());
        assert!(!bad.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn data_dir_conflict_error_flags_nonempty_target_config() {
        // Missing file (or whole missing dir): the switch may proceed, so the
        // empty-target migration behavior is unchanged.
        let dir = config_test_dir("conflict-guard");
        assert!(data_dir_conflict_error(&dir.join("none").join("config.json")).is_none());
        // A zero-length remnant (crash between create and write) counts as absent.
        let empty = dir.join("empty").join("config.json");
        std::fs::create_dir_all(empty.parent().unwrap()).unwrap();
        std::fs::write(&empty, "").unwrap();
        assert!(data_dir_conflict_error(&empty).is_none());
        // A real config is refused with a stable code the renderer can offer a
        // confirm-and-force retry on.
        let full = dir.join("full").join("config.json");
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, r#"{ "sshProfiles": [] }"#).unwrap();
        let err = data_dir_conflict_error(&full).expect("non-empty target must conflict");
        assert_eq!(err["code"], "target-config-exists");
        assert!(err["error"]
            .as_str()
            .unwrap()
            .contains("already contains a config.json"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_config_to_dir_replaces_existing_config_without_temp_remnants() {
        // After set_data_dir's conflict guard passes (empty target, or an
        // explicit force), the write itself must fully replace any prior
        // content and leave no temp file behind.
        let dir = config_test_dir("write-config-overwrite");
        let target = dir.join("target");
        write_config_to_dir(&target, &json!({ "appearance": { "fontSize": 15 } })).unwrap();
        write_config_to_dir(&target, &json!({ "appearance": { "fontSize": 99 } })).unwrap();
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(target.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(written["appearance"]["fontSize"], 99);
        assert!(!target.join("config.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_config_failure_keeps_existing_content() {
        // A failed write must leave the existing config byte-identical — the
        // temp-then-rename order is what keeps a full reset from happening on
        // a mid-write crash or a failed write.
        let dir = config_test_dir("atomic-fail");
        let target = dir.join("config.json");
        std::fs::write(&target, r#"{ "appearance": { "fontSize": 20 } }"#).unwrap();
        // Block the temp slot with a directory so the initial write fails.
        std::fs::create_dir_all(dir.join("config.json.tmp")).unwrap();
        assert!(atomic_write_config(&target, r#"{ "appearance": { "fontSize": 1 } }"#).is_err());
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            r#"{ "appearance": { "fontSize": 20 } }"#
        );
        // Once the blocker is gone the write succeeds and replaces the target,
        // leaving no temp file.
        std::fs::remove_dir_all(dir.join("config.json.tmp")).unwrap();
        atomic_write_config(&target, r#"{ "appearance": { "fontSize": 1 } }"#).unwrap();
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            r#"{ "appearance": { "fontSize": 1 } }"#
        );
        assert!(!dir.join("config.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_default_data_dir_writes_leave_no_temp_files() {
        // Both restore writes (default-dir config + anchor mirror) go through
        // the atomic helper: no .tmp sibling may survive the call.
        let dir = config_test_dir("restore-default-atomic");
        let default_config = dir.join("default").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({ "dataDir": "D:/zterm-data" })).unwrap(),
        )
        .unwrap();
        restore_default_data_dir(
            &default_config,
            &anchor,
            &json!({ "appearance": { "fontSize": 21 } }),
        )
        .unwrap();
        let written_default: Value =
            serde_json::from_str(&std::fs::read_to_string(&default_config).unwrap()).unwrap();
        assert_eq!(written_default["appearance"]["fontSize"], 21);
        assert!(!default_config.with_extension("json.tmp").exists());
        assert!(!anchor.with_extension("json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_backs_up_and_rebuilds_corrupt_anchor() {
        // A corrupt anchor must not be silently replaced by defaults: the
        // remnants survive as a timestamped copy, the renderer is notified
        // (once per process), and the anchor is rebuilt as valid JSON so the
        // next launch does not re-detect the same corruption.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_CORRUPT_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("anchor-corrupt");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "{ not json").unwrap();
        let cfg = load_config_from(&data_dir_config, &anchor);
        assert_eq!(cfg, default_config());
        let anchor_parent = anchor.parent().unwrap();
        let backups: Vec<String> = std::fs::read_dir(anchor_parent)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("config.json.corrupt-"))
            .collect();
        assert_eq!(
            backups.len(),
            1,
            "exactly one timestamped backup, got {backups:?}"
        );
        assert_eq!(
            std::fs::read_to_string(anchor_parent.join(&backups[0])).unwrap(),
            "{ not json"
        );
        let rebuilt: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert!(rebuilt.is_object(), "anchor must be rebuilt as valid JSON");
        assert!(!anchor.with_extension("json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Stand-in for the spawned shell process: the resize path never touches
    /// the child, so a no-op implementation lets tests build a real
    /// ConPTY-backed PtySession without spawning one.
    #[derive(Debug)]
    struct MockChild;

    impl portable_pty::ChildKiller for MockChild {
        fn kill(&mut self) -> std::io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(MockChild)
        }
    }

    impl portable_pty::Child for MockChild {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            Ok(Some(portable_pty::ExitStatus::with_exit_code(0)))
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            Ok(portable_pty::ExitStatus::with_exit_code(0))
        }
        fn process_id(&self) -> Option<u32> {
            None
        }
        #[cfg(windows)]
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
            None
        }
    }

    /// Child stand-in that records `kill`, so the close-plan test can assert
    /// the shell was killed before the ConPTY handle goes to the blocking pool.
    #[derive(Debug)]
    struct RecordingChild {
        killed: Arc<std::sync::atomic::AtomicBool>,
    }

    impl portable_pty::ChildKiller for RecordingChild {
        fn kill(&mut self) -> std::io::Result<()> {
            self.killed.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(RecordingChild {
                killed: self.killed.clone(),
            })
        }
    }

    impl portable_pty::Child for RecordingChild {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            Ok(Some(portable_pty::ExitStatus::with_exit_code(0)))
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            Ok(portable_pty::ExitStatus::with_exit_code(0))
        }
        fn process_id(&self) -> Option<u32> {
            None
        }
        #[cfg(windows)]
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
            None
        }
    }

    #[test]
    #[cfg(windows)]
    fn session_resize_target_resizes_without_the_session_map_lock() {
        // Regression guard for the resize-burst stall: pty_input takes the
        // session-map lock on every keystroke, so the ConPTY resize must not
        // run under it. The helper clones the master handle under a short
        // lock, and the resize below completes while the map is locked by
        // someone else — the pre-fix code resized while holding it.
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let (writer_tx, _writer_rx) = mpsc::channel(1);
        let map: SessionMap = Arc::new(Mutex::new(HashMap::new()));
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        map.lock().insert(
            "local_1".to_string(),
            SessionType::Local(PtySession {
                writer_tx,
                flush_ms: 0,
                master: Arc::new(Mutex::new(pair.master)),
                child: Box::new(MockChild),
                outbox: Arc::new(LocalPtyOutbox::new(
                    0,
                    PTY_OUTBOX_MAX_BYTES,
                    PTY_OUTBOX_HIGH_WATER_BYTES,
                )),
            }),
        );
        let target = session_resize_target(&map, &pending, "local_1", (30, 100))
            .expect("a registered local session must resolve");
        let master = match target {
            ResizeTarget::Local(master) => master,
            ResizeTarget::Ssh(_) => panic!("a local session must resolve to a master handle"),
        };
        // Hold the session-map lock across the whole resize: with the handle
        // cloned out under a short lock this must not block.
        let map_guard = map.lock();
        master
            .lock()
            .resize(PtySize {
                rows: 30,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        assert_eq!(master.lock().get_size().unwrap().cols, 100);
        assert_eq!(master.lock().get_size().unwrap().rows, 30);
        drop(map_guard);
        // An unknown id (SSH handshake still in flight) caches the size on the
        // pending attempt instead of erroring.
        pending.lock().insert("att_1".to_string(), entry("local_2"));
        assert!(session_resize_target(&map, &pending, "local_2", (44, 120)).is_none());
        assert_eq!(pending_size_for(&pending.lock(), "att_1"), Some((44, 120)));
    }

    struct BrokenPipeWriter;

    impl std::io::Write for BrokenPipeWriter {
        fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "the child closed its end",
            ))
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn local_writer_stops_when_the_child_pipe_is_gone() {
        let (tx, rx) = mpsc::channel(4);
        let writer = Arc::new(Mutex::new(Some(BrokenPipeWriter)));
        let task = tokio::spawn(run_local_writer(
            rx,
            Arc::clone(&writer),
            "t_local".to_string(),
        ));
        tx.send(LocalInput {
            data: b"x".to_vec(),
            trace: None,
        })
        .await
        .unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(2), task)
            .await
            .expect("a broken pipe must end the writer loop")
            .unwrap();
        assert!(writer.lock().is_none(), "the writer slot is cleared");
        drop(tx);
    }
    #[tokio::test]
    async fn known_hosts_check_at_reads_a_recorded_entry() {
        let dir = config_test_dir("known_hosts_check_at");
        let path = dir.join("known_hosts.json");
        std::fs::write(
            &path,
            serde_json::json!({
                "example.test:2222": { "algorithm": "ssh-ed25519", "fingerprint": "SHA256:zzz" }
            })
            .to_string(),
        )
        .unwrap();

        assert!(matches!(
            known_hosts_check_at(
                path.clone(),
                "example.test".to_string(),
                2222,
                "SHA256:zzz".to_string()
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));
        assert!(matches!(
            known_hosts_check_at(
                path,
                "example.test".to_string(),
                2222,
                "SHA256:other".to_string()
            )
            .await
            .unwrap(),
            HostKeyStatus::Mismatch { .. }
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_ssh_profiles_with_dirs_replaces_the_profile_list() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("save_ssh_profiles_with_dirs");
        let dirs = account_dirs_from(
            Some(dir.join("roaming").into_os_string()),
            Some(dir.join("local")),
        )
        .unwrap();
        let primary = dirs.config_path();
        let anchor = dirs.anchor_config_path();
        save_config_to(
            &primary,
            &anchor,
            &json!({ "sshProfiles": [{ "id": "old" }], "theme": "dark" }),
        )
        .unwrap();

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime
            .block_on(save_ssh_profiles_with_dirs(
                dirs,
                json!([{ "id": "new", "host": "h" }]),
            ))
            .unwrap();

        let stored = load_config_from(&primary, &anchor);
        assert_eq!(stored["sshProfiles"][0]["id"], "new");
        assert_eq!(stored["theme"], "dark", "unrelated keys survive");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_ssh_profiles_does_not_park_the_async_worker() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("save_ssh_profiles_off_worker");
        let dirs = account_dirs_from(
            Some(dir.join("roaming").into_os_string()),
            Some(dir.join("local")),
        )
        .unwrap();
        let primary = dirs.config_path();
        let anchor = dirs.anchor_config_path();
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _guard = CONFIG_WRITE_LOCK.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv_timeout(std::time::Duration::from_secs(10));
        });
        locked_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("the holder must take the lock before the probe runs");

        // Single-worker runtime: if save_ssh_profiles_with_dirs waited for
        // CONFIG_WRITE_LOCK inline on the worker, the concurrent probe task
        // below would be starved until the lock was released.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let write_task = runtime.spawn(async move {
            let _ = started_tx.send(());
            save_ssh_profiles_with_dirs(dirs, json!([{ "id": "off-worker" }])).await
        });
        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("write task started on worker");
        std::thread::sleep(std::time::Duration::from_millis(30));

        let probe = runtime.spawn(async { 42u8 });
        let probe_result = runtime
            .block_on(async {
                tokio::time::timeout(std::time::Duration::from_secs(2), probe).await
            })
            .expect("the config write must wait on the blocking pool, not park the single worker")
            .unwrap();
        assert_eq!(probe_result, 42);
        assert!(
            !write_task.is_finished(),
            "the write must still be blocked on CONFIG_WRITE_LOCK while the holder holds it"
        );

        let _ = release_tx.send(());
        holder.join().unwrap();
        // Await the original write_task to completion before inspecting disk or
        // cleaning up so no detached blocking task can race remove_dir_all.
        runtime.block_on(write_task).unwrap().unwrap();
        let stored = load_config_from(&primary, &anchor);
        assert_eq!(stored["sshProfiles"][0]["id"], "off-worker");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn known_hosts_trust_at_records_the_fingerprint() {
        let dir = config_test_dir("known_hosts_trust_at");
        let path = dir.join("known_hosts.json");

        known_hosts_trust_at(
            path.clone(),
            "example.test".to_string(),
            2222,
            "ssh-ed25519".to_string(),
            "SHA256:abc".to_string(),
        )
        .await
        .unwrap();

        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["example.test:2222"]["algorithm"], "ssh-ed25519");
        assert_eq!(stored["example.test:2222"]["fingerprint"], "SHA256:abc");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn known_hosts_trust_does_not_park_the_async_worker() {
        let dir = config_test_dir("known_hosts_off_worker");
        let path = dir.join("known_hosts.json");
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _guard = KNOWN_HOSTS_WRITE_LOCK.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv_timeout(std::time::Duration::from_secs(10));
        });
        locked_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("the holder must take the lock before the probe runs");

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let path_for_task = path.clone();
        let write_task = runtime.spawn(async move {
            let _ = started_tx.send(());
            known_hosts_trust_at(
                path_for_task,
                "blocked.test".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:blocked".to_string(),
            )
            .await
        });
        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("trust task started on worker");
        std::thread::sleep(std::time::Duration::from_millis(30));

        let probe = runtime.spawn(async { 99u8 });
        let probe_result = runtime
            .block_on(async {
                tokio::time::timeout(std::time::Duration::from_secs(2), probe).await
            })
            .expect("the lock wait must happen on the blocking pool, not park the single worker")
            .unwrap();
        assert_eq!(probe_result, 99);
        assert!(
            !write_task.is_finished(),
            "the trust write must still wait while the holder holds KNOWN_HOSTS_WRITE_LOCK"
        );

        let _ = release_tx.send(());
        holder.join().unwrap();
        runtime.block_on(write_task).unwrap().unwrap();
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["blocked.test:22"]["fingerprint"], "SHA256:blocked");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn known_hosts_path_from_uses_account_root_and_fails_closed_when_missing() {
        let missing = known_hosts_path_from(None, None).unwrap_err();
        assert!(
            missing.contains("known_hosts path unavailable"),
            "missing account root must explain why known_hosts is unavailable: {missing}"
        );
        assert!(known_hosts_path_from(Some(std::ffi::OsString::new()), None).is_err());
        assert!(known_hosts_path_from(
            Some(std::ffi::OsString::new()),
            Some(std::ffi::OsString::new())
        )
        .is_err());

        // Preserves %APPDATA%\ZTerm\known_hosts.json parity for existing users.
        let from_appdata = known_hosts_path_from(
            Some(std::ffi::OsString::from("P:/users/a/roaming")),
            Some(std::ffi::OsString::from("P:/users/a")),
        )
        .unwrap();
        assert_eq!(
            from_appdata,
            PathBuf::from("P:/users/a/roaming/ZTerm/known_hosts.json")
        );

        // Falls back to HOME only when APPDATA is absent or empty.
        let from_home =
            known_hosts_path_from(None, Some(std::ffi::OsString::from("P:/users/a"))).unwrap();
        assert_eq!(
            from_home,
            PathBuf::from("P:/users/a/ZTerm/known_hosts.json")
        );
        let from_home_empty_appdata = known_hosts_path_from(
            Some(std::ffi::OsString::new()),
            Some(std::ffi::OsString::from("P:/users/a")),
        )
        .unwrap();
        assert_eq!(
            from_home_empty_appdata,
            PathBuf::from("P:/users/a/ZTerm/known_hosts.json")
        );
    }

    #[tokio::test]
    async fn known_hosts_first_use_then_known_mismatch_and_multi_host_preserve() {
        let dir = config_test_dir("known_hosts_first_use");
        let path = dir.join("nested").join("known_hosts.json");

        // Genuine first use (missing parent dir + file): returns Unknown without creating file.
        let first = known_hosts_check_at(
            path.clone(),
            "alpha.test".to_string(),
            22,
            "SHA256:alpha1".to_string(),
        )
        .await
        .unwrap();
        assert!(matches!(first, HostKeyStatus::Unknown));
        assert!(!path.exists());

        // Trust creates parent dir and persists entry; subsequent check returns Known.
        known_hosts_trust_at(
            path.clone(),
            "alpha.test".to_string(),
            22,
            "ssh-ed25519".to_string(),
            "SHA256:alpha1".to_string(),
        )
        .await
        .unwrap();
        assert!(matches!(
            known_hosts_check_at(
                path.clone(),
                "alpha.test".to_string(),
                22,
                "SHA256:alpha1".to_string(),
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));

        // Changed key reports Mismatch with original algorithm and fingerprint.
        match known_hosts_check_at(
            path.clone(),
            "alpha.test".to_string(),
            22,
            "SHA256:alpha2".to_string(),
        )
        .await
        .unwrap()
        {
            HostKeyStatus::Mismatch {
                old_algorithm,
                old_fingerprint,
            } => {
                assert_eq!(old_algorithm, "ssh-ed25519");
                assert_eq!(old_fingerprint, "SHA256:alpha1");
            }
            other => panic!("expected Mismatch, got {:?}", other),
        }

        // Trusting a second host preserves existing entries.
        known_hosts_trust_at(
            path.clone(),
            "beta.test".to_string(),
            2222,
            "rsa-sha2-512".to_string(),
            "SHA256:beta1".to_string(),
        )
        .await
        .unwrap();
        assert!(matches!(
            known_hosts_check_at(
                path.clone(),
                "alpha.test".to_string(),
                22,
                "SHA256:alpha1".to_string(),
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));
        assert!(matches!(
            known_hosts_check_at(
                path,
                "beta.test".to_string(),
                2222,
                "SHA256:beta1".to_string(),
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn known_hosts_corrupt_json_fails_closed_and_preserves_original_bytes() {
        let dir = config_test_dir("known_hosts_corrupt");
        for (name, raw) in [
            ("syntax", b"{corrupt: [1, 2".as_slice()),
            ("truncated", b"{\"host:22\": ".as_slice()),
            ("empty", b"".as_slice()),
        ] {
            let path = dir.join(format!("known_hosts_{name}.json"));
            std::fs::write(&path, raw).unwrap();

            let check_err = known_hosts_check_at(
                path.clone(),
                "host".to_string(),
                22,
                "SHA256:new".to_string(),
            )
            .await
            .unwrap_err();
            let prefix = format!("parse known_hosts {}: ", path.display());
            let suffix = check_err.strip_prefix(&prefix).unwrap_or_else(|| {
                panic!("{name}: expected parse error with prefix '{prefix}', got '{check_err}'")
            });
            assert!(
                !suffix.to_ascii_lowercase().contains("eof"),
                "{name}: parse reason must avoid 'eof' regardless of checkout path: {suffix}"
            );
            assert_eq!(
                std::fs::read(&path).unwrap(),
                raw,
                "{name}: check must not alter corrupt known_hosts bytes"
            );

            let trust_err = known_hosts_trust_at(
                path.clone(),
                "host".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:new".to_string(),
            )
            .await
            .unwrap_err();
            assert!(
                trust_err.contains("parse known_hosts"),
                "{name}: trust must fail closed on corrupt file, got {trust_err}"
            );
            assert_eq!(
                std::fs::read(&path).unwrap(),
                raw,
                "{name}: trust must preserve corrupt known_hosts bytes untouched"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn known_hosts_non_object_json_fails_closed_and_preserves_original_bytes() {
        let dir = config_test_dir("known_hosts_non_object");
        for (name, raw) in [
            ("array", b"[\"a\"]".as_slice()),
            ("null", b"null".as_slice()),
            ("string", b"\"bad\"".as_slice()),
            ("number", b"123".as_slice()),
            ("bool", b"true".as_slice()),
        ] {
            let path = dir.join(format!("known_hosts_{name}.json"));
            std::fs::write(&path, raw).unwrap();

            let check_err = known_hosts_check_at(
                path.clone(),
                "host".to_string(),
                22,
                "SHA256:new".to_string(),
            )
            .await
            .unwrap_err();
            assert!(
                check_err.contains("expected JSON object"),
                "{name}: expected object-root error, got {check_err}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), raw);

            let trust_err = known_hosts_trust_at(
                path.clone(),
                "host".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:new".to_string(),
            )
            .await
            .unwrap_err();
            assert!(
                trust_err.contains("expected JSON object"),
                "{name}: trust must reject non-object root, got {trust_err}"
            );
            assert_eq!(
                std::fs::read(&path).unwrap(),
                raw,
                "{name}: original non-object bytes must stay untouched"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn known_hosts_unreadable_directory_path_fails_closed() {
        let dir = config_test_dir("known_hosts_unreadable_dir");
        let path = dir.join("known_hosts.json");
        std::fs::create_dir(&path).unwrap();

        let load_err = load_known_hosts_at(&path).unwrap_err();
        assert!(
            load_err.contains("read known_hosts"),
            "directory path must fail as read error, not Unknown: {load_err}"
        );
        let check_err = known_hosts_check_at(
            path.clone(),
            "host".to_string(),
            22,
            "SHA256:new".to_string(),
        )
        .await
        .unwrap_err();
        assert!(check_err.contains("read known_hosts"));
        let trust_err = known_hosts_trust_at(
            path.clone(),
            "host".to_string(),
            22,
            "ssh-ed25519".to_string(),
            "SHA256:new".to_string(),
        )
        .await
        .unwrap_err();
        assert!(trust_err.contains("read known_hosts"));
        assert!(path.is_dir());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn known_hosts_unwritable_target_propagates_save_error() {
        let dir = config_test_dir("known_hosts_unwritable");

        // Case 1: parent path is an existing regular file so create_dir_all fails.
        let blocking_parent = dir.join("not_a_dir");
        std::fs::write(&blocking_parent, b"keep-me").unwrap();
        let blocked_path = blocking_parent.join("known_hosts.json");
        let save_err = save_known_hosts_at(&blocked_path, &json!({})).unwrap_err();
        assert!(
            save_err.contains("create known_hosts directory"),
            "expected directory creation error, got {save_err}"
        );
        let trust_err = known_hosts_trust_at(
            blocked_path,
            "host".to_string(),
            22,
            "ssh-ed25519".to_string(),
            "SHA256:new".to_string(),
        )
        .await
        .unwrap_err();
        assert!(trust_err.contains("create known_hosts directory"));
        assert_eq!(std::fs::read(&blocking_parent).unwrap(), b"keep-me");

        // Case 2: target path is an existing directory so atomic rename fails.
        let dir_target = dir.join("target_is_dir.json");
        std::fs::create_dir(&dir_target).unwrap();
        let rename_err = save_known_hosts_at(&dir_target, &json!({})).unwrap_err();
        assert!(
            rename_err.contains("write known_hosts"),
            "expected atomic write error on directory target, got {rename_err}"
        );
        assert!(
            !dir_target.with_extension("json.tmp").exists(),
            "failed atomic write must not leave a .tmp file behind"
        );

        // Case 3: non-object value passed directly to save_known_hosts_at is refused.
        let valid_path = dir.join("valid_target.json");
        assert!(save_known_hosts_at(&valid_path, &json!([])).is_err());
        assert!(!valid_path.exists());

        // Case 4: read-only existing known_hosts.json fails write and keeps original bytes intact.
        #[cfg(windows)]
        {
            let ro_path = dir.join("readonly_known_hosts.json");
            let original = serde_json::to_string_pretty(&json!({
                "keep.test:22": { "algorithm": "ssh-ed25519", "fingerprint": "SHA256:keep" }
            }))
            .unwrap();
            std::fs::write(&ro_path, &original).unwrap();
            let mut perms = std::fs::metadata(&ro_path).unwrap().permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(&ro_path, perms).unwrap();

            let ro_res = known_hosts_trust_at(
                ro_path.clone(),
                "new.test".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:new".to_string(),
            )
            .await;

            // Clear read-only before assertions so cleanup always succeeds.
            let mut writable = std::fs::metadata(&ro_path).unwrap().permissions();
            writable.set_readonly(false);
            std::fs::set_permissions(&ro_path, writable).unwrap();

            let ro_err = ro_res.unwrap_err();
            assert!(
                ro_err.contains("write known_hosts"),
                "expected write error on read-only target, got {ro_err}"
            );
            assert_eq!(std::fs::read_to_string(&ro_path).unwrap(), original);
            assert!(!ro_path.with_extension("json.tmp").exists());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn verify_server_host_key_enforces_fail_closed_contract() {
        let dir = config_test_dir("verify_server_host_key");

        // 1. Missing account profile root fails closed and records actionable reason.
        let err_slot = Mutex::new(None::<String>);
        let prompted = Arc::new(AtomicBool::new(false));
        let prompted_ref = Arc::clone(&prompted);
        let ok = verify_server_host_key(
            known_hosts_path_from(None, None),
            "host.test",
            22,
            "ssh-ed25519",
            "SHA256:fp1",
            &err_slot,
            move |_, _| async move {
                prompted_ref.store(true, std::sync::atomic::Ordering::SeqCst);
                Some(HostKeyDecision {
                    accept: true,
                    trust: true,
                })
            },
        )
        .await;
        assert!(!ok);
        assert!(!prompted.load(std::sync::atomic::Ordering::SeqCst));
        assert!(err_slot
            .lock()
            .as_deref()
            .is_some_and(|m| m.contains("known_hosts path unavailable")));

        // 2. Corrupt file fails closed without prompting and preserves corrupt bytes.
        let corrupt_path = dir.join("corrupt.json");
        std::fs::write(&corrupt_path, b"{broken").unwrap();
        let err_slot = Mutex::new(None::<String>);
        let ok = verify_server_host_key(
            Ok(corrupt_path.clone()),
            "host.test",
            22,
            "ssh-ed25519",
            "SHA256:fp1",
            &err_slot,
            |_, _| async { panic!("corrupt known_hosts must not invoke mismatch prompt") },
        )
        .await;
        assert!(!ok);
        assert!(err_slot
            .lock()
            .as_deref()
            .is_some_and(|m| m.contains("parse known_hosts")));
        assert_eq!(std::fs::read(&corrupt_path).unwrap(), b"{broken");

        // 3. TOFU on unwritable path fails closed and records the save error.
        let file_parent = dir.join("blocker_file");
        std::fs::write(&file_parent, b"blocker").unwrap();
        let err_slot = Mutex::new(None::<String>);
        let ok = verify_server_host_key(
            Ok(file_parent.join("known_hosts.json")),
            "host.test",
            22,
            "ssh-ed25519",
            "SHA256:fp1",
            &err_slot,
            |_, _| async { panic!("TOFU must not invoke mismatch prompt") },
        )
        .await;
        assert!(!ok);
        assert!(err_slot
            .lock()
            .as_deref()
            .is_some_and(|m| m.contains("create known_hosts directory")));

        // 4. Genuine first use (TOFU) persists and succeeds, clearing any stale hostkey_error;
        // subsequent check is Known.
        let live_path = dir.join("live").join("known_hosts.json");
        let err_slot = Mutex::new(Some("stale error from earlier call".to_string()));
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "ssh-ed25519",
            "SHA256:fp1",
            &err_slot,
            |_, _| async { panic!("TOFU must not invoke mismatch prompt") },
        )
        .await;
        assert!(ok);
        assert!(
            err_slot.lock().is_none(),
            "verify_server_host_key must clear stale hostkey_error on entry"
        );
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "ssh-ed25519",
            "SHA256:fp1",
            &err_slot,
            |_, _| async { panic!("Known host must not invoke mismatch prompt") },
        )
        .await;
        assert!(ok);
        assert!(err_slot.lock().is_none());

        // 5. Mismatch rejected by user returns false with no hostkey_error and keeps old entry.
        let err_slot = Mutex::new(None::<String>);
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "rsa-sha2-512",
            "SHA256:fp2",
            &err_slot,
            |old_alg, old_fp| async move {
                assert_eq!(old_alg, "ssh-ed25519");
                assert_eq!(old_fp, "SHA256:fp1");
                Some(HostKeyDecision {
                    accept: false,
                    trust: false,
                })
            },
        )
        .await;
        assert!(!ok);
        assert!(err_slot.lock().is_none());
        assert!(matches!(
            known_hosts_check_at(
                live_path.clone(),
                "host.test".to_string(),
                22,
                "SHA256:fp1".to_string(),
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));

        // 5b. Mismatch with dropped decision channel (None) returns false without hostkey_error.
        let err_slot = Mutex::new(None::<String>);
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "rsa-sha2-512",
            "SHA256:fp2",
            &err_slot,
            |_, _| async { None },
        )
        .await;
        assert!(!ok);
        assert!(err_slot.lock().is_none());

        // 6. Mismatch accepted with trust=false connects without altering stored key.
        let err_slot = Mutex::new(None::<String>);
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "rsa-sha2-512",
            "SHA256:fp2",
            &err_slot,
            |_, _| async {
                Some(HostKeyDecision {
                    accept: true,
                    trust: false,
                })
            },
        )
        .await;
        assert!(ok);
        assert!(err_slot.lock().is_none());
        assert!(matches!(
            known_hosts_check_at(
                live_path.clone(),
                "host.test".to_string(),
                22,
                "SHA256:fp1".to_string(),
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));

        // 7. Mismatch accepted with trust=true updates stored key and succeeds.
        let err_slot = Mutex::new(None::<String>);
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "rsa-sha2-512",
            "SHA256:fp2",
            &err_slot,
            |_, _| async {
                Some(HostKeyDecision {
                    accept: true,
                    trust: true,
                })
            },
        )
        .await;
        assert!(ok);
        assert!(err_slot.lock().is_none());
        assert!(matches!(
            known_hosts_check_at(
                live_path.clone(),
                "host.test".to_string(),
                22,
                "SHA256:fp2".to_string(),
            )
            .await
            .unwrap(),
            HostKeyStatus::Known
        ));

        // 8. Mismatch accepted with trust=true fails closed if file becomes corrupt while dialog is open.
        let err_slot = Mutex::new(None::<String>);
        let path_to_corrupt = live_path.clone();
        let ok = verify_server_host_key(
            Ok(live_path.clone()),
            "host.test",
            22,
            "ssh-ed25519",
            "SHA256:fp3",
            &err_slot,
            move |_, _| async move {
                std::fs::write(&path_to_corrupt, b"{corrupted-mid-dialog").unwrap();
                Some(HostKeyDecision {
                    accept: true,
                    trust: true,
                })
            },
        )
        .await;
        assert!(!ok);
        assert!(err_slot
            .lock()
            .as_deref()
            .is_some_and(|m| m.contains("parse known_hosts")));
        assert_eq!(std::fs::read(&live_path).unwrap(), b"{corrupted-mid-dialog");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn known_hosts_concurrent_tofu_for_same_host_never_overwrites_winner() {
        let dir = config_test_dir("known_hosts_concurrent_tofu");
        let path = dir.join("known_hosts.json");

        let (res_a, res_b) = tokio::join!(
            known_hosts_check_or_tofu_at(
                path.clone(),
                "race.test".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:first".to_string(),
            ),
            known_hosts_check_or_tofu_at(
                path.clone(),
                "race.test".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:second".to_string(),
            ),
        );

        let (winner_fp, loser_outcome) = match (res_a.unwrap(), res_b.unwrap()) {
            (HostKeyTofuOutcome::Accepted, other @ HostKeyTofuOutcome::Mismatch { .. }) => {
                ("SHA256:first", other)
            }
            (other @ HostKeyTofuOutcome::Mismatch { .. }, HostKeyTofuOutcome::Accepted) => {
                ("SHA256:second", other)
            }
            other => panic!("expected exactly one TOFU winner and one Mismatch, got {other:?}"),
        };
        match loser_outcome {
            HostKeyTofuOutcome::Mismatch {
                old_algorithm,
                old_fingerprint,
            } => {
                assert_eq!(old_algorithm, "ssh-ed25519");
                assert_eq!(old_fingerprint, winner_fp);
            }
            HostKeyTofuOutcome::Accepted => unreachable!(),
        }
        assert!(matches!(
            known_hosts_check_at(path, "race.test".to_string(), 22, winner_fp.to_string(),)
                .await
                .unwrap(),
            HostKeyStatus::Known
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn format_ssh_connect_error_prefers_recorded_hostkey_error() {
        let generic = format_ssh_connect_error("example.test:22", None, &russh::Error::UnknownKey);
        assert!(generic.starts_with("SSH connect (tcp/handshake example.test:22): "));

        let detailed = format_ssh_connect_error(
            "example.test:22",
            Some("parse known_hosts C:/roaming/ZTerm/known_hosts.json: expected value"),
            &russh::Error::UnknownKey,
        );
        assert_eq!(
            detailed,
            "SSH host key verification (example.test:22): parse known_hosts C:/roaming/ZTerm/known_hosts.json: expected value"
        );

        assert!(!ssh_connect_error_is_retryable(
            Some("read known_hosts ..."),
            &russh::Error::Disconnect
        ));
        assert!(!ssh_connect_error_is_retryable(
            None,
            &russh::Error::UnknownKey
        ));
        assert!(ssh_connect_error_is_retryable(
            None,
            &russh::Error::Disconnect
        ));
    }

    #[tokio::test]
    async fn finish_reaped_ssh_session_cancels_transfers_and_disconnects_handle() {
        let fixture = shell_fixture(ShellServerMode::AcceptedExit).await;
        let cancels: TransferCancels = Arc::new(Mutex::new(HashMap::new()));
        let signal = Arc::new(CancelSignal::new());
        cancels.lock().insert("xfer_1".to_string(), signal.clone());
        let cancels_bg = Arc::clone(&cancels);
        let signal_bg = Arc::clone(&signal);
        tokio::spawn(async move {
            signal_bg.cancelled().await;
            cancels_bg.lock().remove("xfer_1");
        });

        finish_reaped_ssh_session(&fixture.handle, cancels, None).await;

        assert!(
            signal.is_cancelled(),
            "reap teardown must cancel active SFTP transfers"
        );
        let reopened = fixture.handle.channel_open_session().await;
        assert!(
            reopened.is_err(),
            "reap teardown must explicitly disconnect the SSH transport"
        );
    }

    #[tokio::test]
    async fn finish_reaped_ssh_session_cleans_unconsumed_wrapper_before_disconnect() {
        let root = wrapper_test_root("reap-cleans-wrapper");
        let fixture =
            shell_fixture_with_sftp(ShellServerMode::AcceptedExit, Some(root.clone())).await;
        let sftp_channel = fixture.handle.channel_open_session().await.unwrap();
        sftp_channel.request_subsystem(true, "sftp").await.unwrap();
        let sftp = Arc::new(
            russh_sftp::client::SftpSession::new(sftp_channel.into_stream())
                .await
                .unwrap(),
        );
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::clone(&sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let rc_file = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("started shell yields deployed paths");
        assert!(root_path(&root, &rc_file).exists());

        let cwd = Arc::new(Mutex::new(None::<String>));
        let ended = Arc::new(AtomicBool::new(false));
        let announced = Arc::new(AtomicBool::new(false));
        let bypassed_fired = Arc::new(AtomicBool::new(false));
        let bypassed_flag = Arc::clone(&bypassed_fired);
        // Long polling window ensures teardown (not the timer) triggers immediate cleanup.
        let verifier = CwdWrapperVerifier::spawn(
            paths,
            cwd,
            ended,
            announced,
            SSH_CWD_WRAPPER_VERIFY_TIMING,
            move || {
                bypassed_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );

        let cancels: TransferCancels = Arc::new(Mutex::new(HashMap::new()));
        finish_reaped_ssh_session(&fixture.handle, cancels, Some(verifier)).await;

        assert!(
            !root_path(&root, &rc_file).exists(),
            "reap teardown must remove unconsumed wrapper file before transport disconnect"
        );
        assert!(
            !root_path(&root, &inner_dir).exists(),
            "reap teardown must remove inner wrapper dir before transport disconnect"
        );
        assert!(
            !root_path(&root, &outer_dir).exists(),
            "reap teardown must remove outer wrapper dir before transport disconnect"
        );
        assert!(
            !bypassed_fired.load(std::sync::atomic::Ordering::SeqCst),
            "early teardown cleanup must not fire the unavailable callback"
        );
        assert!(
            fixture.handle.channel_open_session().await.is_err(),
            "reap teardown must disconnect the SSH transport after cleanup"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn mark_user_close_preserves_existing_disconnect_reason() {
        let slot = Mutex::new(Some(
            "server stopped replying (keepalive timeout)".to_string(),
        ));
        mark_user_close(&slot);
        assert_eq!(
            slot.lock().as_deref(),
            Some("server stopped replying (keepalive timeout)")
        );

        let empty = Mutex::new(None);
        mark_user_close(&empty);
        assert_eq!(empty.lock().as_deref(), Some(USER_CLOSE_REASON));
    }

    #[test]
    fn take_matching_session_removes_only_the_matching_entry() {
        let mut map: HashMap<String, u8> = HashMap::new();
        map.insert("t".to_string(), 1);
        assert!(take_matching_session(&mut map, "t", |v| *v == 2).is_none());
        assert_eq!(map.get("t"), Some(&1), "a non-matching entry stays");
        assert_eq!(take_matching_session(&mut map, "t", |v| *v == 1), Some(1));
        assert!(map.get("t").is_none(), "the matching entry is reaped");
        assert!(take_matching_session(&mut map, "missing", |_| true).is_none());
    }
    #[test]
    fn take_ssh_for_disconnect_leaves_local_sessions_registered() {
        // ssh-1 backstop: an ssh_disconnect carrying a local PTY id must not
        // unregister it — pty_destroy still has to kill the child, and the
        // pre-fix unconditional remove dropped the entry without killing.
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let (writer_tx, _writer_rx) = mpsc::channel(1);
        let mut map: HashMap<String, SessionType> = HashMap::new();
        map.insert(
            "local_1".to_string(),
            SessionType::Local(PtySession {
                writer_tx,
                flush_ms: 0,
                master: Arc::new(Mutex::new(pair.master)),
                child: Box::new(MockChild),
                outbox: Arc::new(LocalPtyOutbox::new(
                    0,
                    PTY_OUTBOX_MAX_BYTES,
                    PTY_OUTBOX_HIGH_WATER_BYTES,
                )),
            }),
        );
        assert!(take_ssh_for_disconnect(&mut map, "local_1").is_none());
        assert!(
            matches!(map.get("local_1"), Some(SessionType::Local(_))),
            "the local session must stay registered for pty_destroy"
        );
        // Unknown ids take nothing and register nothing.
        assert!(take_ssh_for_disconnect(&mut map, "missing").is_none());
        assert!(!map.contains_key("missing"));
    }

    /// Fake session whose Drop blocks until the test releases it, standing in
    /// for a local PTY whose ConPTY close waits for conhost.
    struct BlockingSession {
        entered: std::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
        dropped: Arc<std::sync::atomic::AtomicBool>,
    }

    impl Drop for BlockingSession {
        fn drop(&mut self) {
            let _ = self.entered.send(());
            let _ = self.release.recv_timeout(std::time::Duration::from_secs(5));
            self.dropped
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    #[test]
    fn session_teardown_runs_outside_the_session_map_lock() {
        // Issue #55: pty_destroy dropped the session inside the session-map
        // guard. A local ConPTY close can block indefinitely, and pty_input on
        // every other tab needs that same lock, so one slow close froze input
        // in all tabs. The close must run only after the guard is released.
        let map: Arc<Mutex<HashMap<String, BlockingSession>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let mut guard = map.lock();
            guard.insert(
                "victim".to_string(),
                BlockingSession {
                    entered: entered_tx,
                    release: release_rx,
                    dropped: dropped.clone(),
                },
            );
            // A second session must stay reachable while victim's close blocks.
            let (idle_tx, _idle_rx) = std::sync::mpsc::channel();
            let (_dead_tx, dead_rx) = std::sync::mpsc::channel::<()>();
            guard.insert(
                "neighbor".to_string(),
                BlockingSession {
                    entered: idle_tx,
                    release: dead_rx,
                    dropped: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                },
            );
        }

        let worker_map = map.clone();
        let worker = std::thread::spawn(move || {
            let _ = take_session_for_close(&worker_map, "victim", |_| {}, drop);
        });

        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("the fake session close must start");
        // While the close is blocked, the map must already be free: this is
        // the lookup pty_input / pty_resize / pty_create perform.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        loop {
            if let Some(guard) = map.try_lock() {
                assert!(
                    !guard.contains_key("victim"),
                    "the closing session must already be unregistered"
                );
                assert!(
                    guard.contains_key("neighbor"),
                    "another session must stay reachable during a close"
                );
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the session map stayed locked while a session was closing (issue #55 regressed)"
            );
            std::thread::yield_now();
        }

        release_tx
            .send(())
            .expect("the close must still be running");
        worker.join().expect("the close thread must finish");
        assert!(
            dropped.load(std::sync::atomic::Ordering::SeqCst),
            "the fake session must have been dropped"
        );
        // Unknown ids remove nothing and run no teardown.
        assert!(take_session_for_close(&map, "missing", |_| {}, drop).is_none());
    }

    #[test]
    fn close_preparation_runs_under_the_session_map_guard() {
        // Review of #55: the user-close reason must be written while the
        // session is still inside the guard. The prepare hook therefore runs
        // under the lock, while the handle-closing work runs after it.
        let map: Arc<Mutex<HashMap<String, u8>>> = Arc::new(Mutex::new(HashMap::new()));
        map.lock().insert("victim".to_string(), 7);
        let map_for_prepare = map.clone();
        let mut prepared = None;
        let result = take_session_for_close(
            &map,
            "victim",
            |value| {
                assert!(
                    map_for_prepare.try_lock().is_none(),
                    "prepare must run under the session map guard"
                );
                prepared = Some(*value);
            },
            |value| value,
        );
        assert_eq!(prepared, Some(7));
        assert_eq!(result, Some(7));
    }

    #[test]
    #[cfg(windows)]
    fn close_plan_kills_local_child_and_returns_the_session_for_blocking_drop() {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let (writer_tx, _writer_rx) = mpsc::channel(1);
        let killed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let map: SessionMap = Arc::new(Mutex::new(HashMap::new()));
        map.lock().insert(
            "local_1".to_string(),
            SessionType::Local(PtySession {
                writer_tx,
                flush_ms: 0,
                master: Arc::new(Mutex::new(pair.master)),
                child: Box::new(RecordingChild {
                    killed: killed.clone(),
                }),
                outbox: Arc::new(LocalPtyOutbox::new(
                    0,
                    PTY_OUTBOX_MAX_BYTES,
                    PTY_OUTBOX_HIGH_WATER_BYTES,
                )),
            }),
        );

        let plan = take_session_for_close(&map, "local_1", |_| {}, close_plan_for_session);

        assert!(
            killed.load(std::sync::atomic::Ordering::SeqCst),
            "the local child must be killed before the blocking ConPTY drop"
        );
        assert!(
            !map.lock().contains_key("local_1"),
            "the closed session must be unregistered"
        );
        match plan {
            Some(SessionClosePlan::Local(session)) => drop(session),
            Some(SessionClosePlan::Ssh { .. }) => panic!("a local session must plan a local close"),
            None => panic!("the registered session must be removed"),
        }
    }

    /// Fake PTY writer whose write blocks until the test releases it.
    struct BlockingWriter {
        entered: std::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    }

    impl std::io::Write for BlockingWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let _ = self.entered.send(());
            let _ = self
                .release
                .recv_timeout(std::time::Duration::from_secs(10));
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn local_writer_does_not_park_the_async_worker() {
        // Issue #55 follow-up: the ConPTY input pipe can block. The writer must
        // hand each write to the blocking pool; an inline write_all would park
        // the runtime's only worker, and every other command would queue behind
        // it. The probe task below can only run while the worker is free.
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let writer = Arc::new(Mutex::new(Some(BlockingWriter {
            entered: entered_tx,
            release: release_rx,
        })));
        let (tx, rx) = mpsc::channel::<LocalInput>(4);
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let writer_task = runtime.spawn(run_local_writer(rx, writer, "local_test".to_string()));
        tx.try_send(LocalInput {
            data: b"x".to_vec(),
            trace: None,
        })
        .expect("the writer channel must accept the first chunk");
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("the fake write must start");

        let (probe_tx, probe_rx) = std::sync::mpsc::channel();
        runtime.spawn(async move {
            let _ = probe_tx.send(());
        });
        let worker_free = probe_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .is_ok();

        release_tx
            .send(())
            .expect("the fake write must still be blocked");
        drop(tx);
        let _ = runtime.block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(5), writer_task).await
        });
        assert!(
            worker_free,
            "the async worker stayed parked on a PTY write (spawn_blocking regressed)"
        );
    }

    struct RecordingWriter {
        chunks: Arc<Mutex<Vec<Vec<u8>>>>,
        /// Per-write delays in milliseconds, consumed in call order.
        delays_ms: Arc<Mutex<std::collections::VecDeque<u64>>>,
    }

    impl std::io::Write for RecordingWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let delay_ms = self.delays_ms.lock().pop_front().unwrap_or(0);
            if delay_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            }
            self.chunks.lock().push(buf.to_vec());
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn local_writer_preserves_chunk_order() {
        let chunks = Arc::new(Mutex::new(Vec::new()));
        // The first write lingers: if the writer ever stops awaiting each
        // blocking write, the later chunks overtake it and this check fails.
        let delays_ms = Arc::new(Mutex::new(std::collections::VecDeque::from(vec![50])));
        let writer = Arc::new(Mutex::new(Some(RecordingWriter {
            chunks: chunks.clone(),
            delays_ms,
        })));
        let (tx, rx) = mpsc::channel::<LocalInput>(8);
        let handle = tokio::spawn(run_local_writer(rx, writer, "local_test".to_string()));
        for payload in [b"a".as_slice(), b"bb".as_slice(), b"ccc".as_slice()] {
            tx.send(LocalInput {
                data: payload.to_vec(),
                trace: None,
            })
            .await
            .unwrap();
        }
        drop(tx);
        handle.await.unwrap();
        assert_eq!(
            *chunks.lock(),
            vec![b"a".to_vec(), b"bb".to_vec(), b"ccc".to_vec()],
            "chunks must reach the PTY in arrival order"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn local_writer_clears_its_slot_when_the_channel_closes() {
        let writer = Arc::new(Mutex::new(Some(RecordingWriter {
            chunks: Arc::new(Mutex::new(Vec::new())),
            delays_ms: Arc::new(Mutex::new(std::collections::VecDeque::new())),
        })));
        let (tx, rx) = mpsc::channel::<LocalInput>(1);
        let handle = tokio::spawn(run_local_writer(
            rx,
            writer.clone(),
            "local_test".to_string(),
        ));
        drop(tx);
        handle.await.unwrap();
        assert!(
            writer.lock().is_none(),
            "the writer slot must be cleared after the channel closes"
        );
    }

    #[test]
    fn mark_user_close_labels_the_reason_slot() {
        let slot = Mutex::new(None);
        mark_user_close(&slot);
        assert_eq!(slot.lock().as_deref(), Some(USER_CLOSE_REASON));
    }

    #[test]
    fn open_dialog_properties_select_folder_mode() {
        // Data-dir picker: openDirectory (anywhere in properties) → folder dialog.
        assert!(open_dialog_wants_directory(&[
            json!({ "properties": ["openDirectory", "createDirectory"] })
        ]));
        assert!(open_dialog_wants_directory(&[
            json!({ "properties": ["openDirectory"] })
        ]));
        // SFTP upload / private-key pickers stay file pickers.
        assert!(!open_dialog_wants_directory(&[
            json!({ "properties": ["openFile", "multiSelections"] })
        ]));
        assert!(!open_dialog_wants_directory(&[
            json!({ "properties": ["openFile"] })
        ]));
        // Missing / malformed arguments default to files.
        assert!(!open_dialog_wants_directory(&[]));
        assert!(!open_dialog_wants_directory(&[json!({})]));
        assert!(!open_dialog_wants_directory(&[
            json!({ "properties": "openDirectory" })
        ]));
        assert!(!open_dialog_wants_directory(&[
            json!({ "properties": [42] })
        ]));
    }

    // ── In-process SFTP server for upload-finalize tests ──
    // Mimics OpenSSH sftp-server semantics: a rename onto an existing
    // destination fails (bare SSH_FXP_RENAME has no overwrite).

    // Failure injection shared with the handler task: arms specific rename
    // sources / remove targets to fail, so finalize's recovery paths can be
    // exercised deterministically. `opens` fails AFTER the file is created
    // server-side — the dropped-reply shape of an init dying mid-open.
    // `mkdirs` is not a failure arm: it records the exact MKDIR path strings
    // the handler received, the byte-exact protocol evidence mkdir binding
    // tests assert on (Windows FS normalization strips trailing spaces from
    // on-disk names, so the disk alone is not a faithful witness).
    #[derive(Clone, Default)]
    struct SftpFailures {
        renames: Arc<Mutex<Vec<String>>>,
        removes: Arc<Mutex<Vec<String>>>,
        opens: Arc<Mutex<Vec<String>>>,
        mkdirs: Arc<Mutex<Vec<String>>>,
        setstats: Arc<Mutex<Vec<(String, SftpSetstat)>>>,
        open_calls: Arc<Mutex<Vec<(String, russh_sftp::protocol::OpenFlags, Option<u32>)>>>,
        fail_all_setstats: Arc<Mutex<bool>>,
        fail_all_lstats: Arc<Mutex<bool>>,
        open_suffixes: Arc<Mutex<Vec<String>>>,
        // Holds an OPEN request before the file is created, so a test can drop
        // the client future with no server-side handle pinning the file.
        block_suffixes: Arc<Mutex<Vec<String>>>,
        open_blocked: Arc<tokio::sync::Notify>,
        open_block_reached: Arc<std::sync::atomic::AtomicBool>,
        lstat_count: Arc<std::sync::atomic::AtomicUsize>,
        lstat_notify: Arc<tokio::sync::Notify>,
        lstat_delays: Arc<Mutex<std::collections::VecDeque<std::time::Duration>>>,
        block_next_lstat: Arc<std::sync::atomic::AtomicBool>,
        lstat_block_reached: Arc<std::sync::atomic::AtomicBool>,
        lstat_blocked: Arc<tokio::sync::Notify>,
        cleanup_op_delay: Arc<Mutex<Option<std::time::Duration>>>,
        rename_calls: Arc<Mutex<Vec<(String, String)>>>,
        remove_calls: Arc<Mutex<Vec<String>>>,
        rmdir_calls: Arc<Mutex<Vec<String>>>,
        post_mutation_delay: Arc<Mutex<Option<std::time::Duration>>>,
        post_mutation_notify: Arc<tokio::sync::Notify>,
        post_mutation_reached: Arc<std::sync::atomic::AtomicBool>,
        realpath_calls: Arc<Mutex<Vec<String>>>,
        home_dir: Arc<Mutex<Option<String>>>,
        realpath_status: Arc<Mutex<Option<russh_sftp::protocol::StatusCode>>>,
        realpath_delay: Arc<Mutex<Option<std::time::Duration>>>,
    }

    /// Which attribute groups a SETSTAT carried. OpenSSH's sftp-server rejects
    /// a truncate of a directory and an uid/gid change from a non-root user, so
    /// the wrapper must send permissions only.
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    struct SftpSetstat {
        size: bool,
        uid: bool,
        gid: bool,
        permissions: Option<u32>,
    }

    impl SftpFailures {
        fn fail_renames_for(&self, oldpath: &str) {
            self.renames.lock().push(oldpath.to_string());
        }

        fn fail_removes_for(&self, filename: &str) {
            self.removes.lock().push(filename.to_string());
        }

        fn fail_opens_for(&self, filename: &str) {
            self.opens.lock().push(filename.to_string());
        }

        fn fail_every_setstat(&self) {
            *self.fail_all_setstats.lock() = true;
        }

        fn fail_every_lstat(&self) {
            *self.fail_all_lstats.lock() = true;
        }

        fn fail_opens_with_suffix(&self, suffix: &str) {
            self.open_suffixes.lock().push(suffix.to_string());
        }

        fn blocks_open(&self, filename: &str) -> bool {
            self.opens.lock().iter().any(|p| p == filename)
                || self
                    .open_suffixes
                    .lock()
                    .iter()
                    .any(|suffix| filename.ends_with(suffix))
        }

        fn block_before_open_with_suffix(&self, suffix: &str) {
            self.block_suffixes.lock().push(suffix.to_string());
        }

        fn blocks_before_open(&self, filename: &str) -> bool {
            self.block_suffixes
                .lock()
                .iter()
                .any(|suffix| filename.ends_with(suffix))
        }

        fn open_block_reached(&self) -> bool {
            self.open_block_reached
                .load(std::sync::atomic::Ordering::SeqCst)
        }

        fn release_blocked_open(&self) {
            self.open_blocked.notify_one();
        }

        fn blocks_rename(&self, oldpath: &str) -> bool {
            self.renames.lock().iter().any(|p| p == oldpath)
        }

        fn blocks_remove(&self, filename: &str) -> bool {
            self.removes.lock().iter().any(|p| p == filename)
        }

        fn blocks_setstat(&self, path: &str) -> bool {
            let _ = path;
            *self.fail_all_setstats.lock()
        }

        fn blocks_lstat(&self, path: &str) -> bool {
            let _ = path;
            *self.fail_all_lstats.lock()
        }

        fn delay_next_lstats(&self, count: usize, delay: std::time::Duration) {
            let mut delays = self.lstat_delays.lock();
            for _ in 0..count {
                delays.push_back(delay);
            }
        }

        fn take_lstat_delay(&self) -> Option<std::time::Duration> {
            self.lstat_delays.lock().pop_front()
        }

        fn block_next_lstat(&self) {
            self.lstat_block_reached
                .store(false, std::sync::atomic::Ordering::SeqCst);
            self.block_next_lstat
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }

        fn take_lstat_block(&self) -> bool {
            self.block_next_lstat
                .swap(false, std::sync::atomic::Ordering::SeqCst)
        }

        fn lstat_block_reached(&self) -> bool {
            self.lstat_block_reached
                .load(std::sync::atomic::Ordering::SeqCst)
        }

        fn release_blocked_lstat(&self) {
            self.lstat_blocked.notify_one();
        }

        fn delay_cleanup_ops(&self, delay: std::time::Duration) {
            *self.cleanup_op_delay.lock() = Some(delay);
        }

        fn cleanup_op_delay(&self) -> Option<std::time::Duration> {
            *self.cleanup_op_delay.lock()
        }

        fn record_lstat(&self) {
            self.lstat_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.lstat_notify.notify_waiters();
        }

        fn lstat_count(&self) -> usize {
            self.lstat_count.load(std::sync::atomic::Ordering::SeqCst)
        }

        async fn wait_for_lstat_count(&self, target: usize) {
            loop {
                let notified = self.lstat_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.lstat_count() >= target {
                    return;
                }
                notified.await;
            }
        }

        fn record_mkdir(&self, path: &str) {
            self.mkdirs.lock().push(path.to_string());
        }

        fn mkdir_calls(&self) -> Vec<String> {
            self.mkdirs.lock().clone()
        }

        fn record_setstat(&self, path: &str, attrs: SftpSetstat) {
            self.setstats.lock().push((path.to_string(), attrs));
        }

        fn setstat_calls(&self) -> Vec<(String, SftpSetstat)> {
            self.setstats.lock().clone()
        }

        fn record_open(
            &self,
            path: &str,
            pflags: russh_sftp::protocol::OpenFlags,
            permissions: Option<u32>,
        ) {
            self.open_calls
                .lock()
                .push((path.to_string(), pflags, permissions));
        }

        fn open_calls(&self) -> Vec<(String, russh_sftp::protocol::OpenFlags, Option<u32>)> {
            self.open_calls.lock().clone()
        }

        fn record_rename(&self, old: &str, new: &str) {
            self.rename_calls
                .lock()
                .push((old.to_string(), new.to_string()));
        }

        fn rename_calls(&self) -> Vec<(String, String)> {
            self.rename_calls.lock().clone()
        }

        fn record_remove(&self, path: &str) {
            self.remove_calls.lock().push(path.to_string());
        }

        fn remove_calls(&self) -> Vec<String> {
            self.remove_calls.lock().clone()
        }

        fn record_rmdir(&self, path: &str) {
            self.rmdir_calls.lock().push(path.to_string());
        }

        fn rmdir_calls(&self) -> Vec<String> {
            self.rmdir_calls.lock().clone()
        }

        fn arm_post_mutation_delay(&self, delay: std::time::Duration) {
            self.post_mutation_reached
                .store(false, std::sync::atomic::Ordering::SeqCst);
            *self.post_mutation_delay.lock() = Some(delay);
        }

        fn take_post_mutation_delay(&self) -> Option<std::time::Duration> {
            self.post_mutation_delay.lock().take()
        }

        fn mark_post_mutation_reached(&self) {
            self.post_mutation_reached
                .store(true, std::sync::atomic::Ordering::SeqCst);
            self.post_mutation_notify.notify_waiters();
        }

        async fn wait_for_post_mutation(&self) {
            loop {
                let notified = self.post_mutation_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self
                    .post_mutation_reached
                    .load(std::sync::atomic::Ordering::SeqCst)
                {
                    return;
                }
                notified.await;
            }
        }

        fn set_home_dir(&self, home: &str) {
            *self.home_dir.lock() = Some(home.to_string());
        }

        fn home_dir(&self) -> String {
            self.home_dir
                .lock()
                .clone()
                .unwrap_or_else(|| "/".to_string())
        }

        fn record_realpath(&self, path: &str) {
            self.realpath_calls.lock().push(path.to_string());
        }

        fn realpath_calls(&self) -> Vec<String> {
            self.realpath_calls.lock().clone()
        }

        fn fail_realpath(&self, code: russh_sftp::protocol::StatusCode) {
            *self.realpath_status.lock() = Some(code);
        }

        fn realpath_error(&self) -> Option<russh_sftp::protocol::StatusCode> {
            *self.realpath_status.lock()
        }

        fn delay_next_realpath(&self, delay: std::time::Duration) {
            *self.realpath_delay.lock() = Some(delay);
        }

        fn take_realpath_delay(&self) -> Option<std::time::Duration> {
            self.realpath_delay.lock().take()
        }
    }

    async fn maybe_delay_post_mutation(failures: &SftpFailures) {
        if let Some(delay) = failures.take_post_mutation_delay() {
            failures.mark_post_mutation_reached();
            tokio::time::sleep(delay).await;
        }
    }

    struct TestSftpHandler {
        root: PathBuf,
        handles: HashMap<String, std::fs::File>,
        dir_handles: HashMap<String, Option<Vec<russh_sftp::protocol::File>>>,
        next_handle: u32,
        failures: SftpFailures,
    }

    impl TestSftpHandler {
        fn new(root: PathBuf, failures: SftpFailures) -> Self {
            Self {
                root,
                handles: HashMap::new(),
                dir_handles: HashMap::new(),
                next_handle: 0,
                failures,
            }
        }

        fn path(&self, p: &str) -> PathBuf {
            // Remote paths are absolute ("/tmp/..."); a leading slash must not
            // replace the sandbox root on Windows.
            self.root.join(p.trim_start_matches('/'))
        }
    }

    fn sftp_ok_status(id: u32) -> russh_sftp::protocol::Status {
        russh_sftp::protocol::Status {
            id,
            status_code: russh_sftp::protocol::StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        }
    }

    fn io_error_to_sftp_status(err: std::io::Error) -> russh_sftp::protocol::StatusCode {
        match err.kind() {
            std::io::ErrorKind::NotFound => russh_sftp::protocol::StatusCode::NoSuchFile,
            std::io::ErrorKind::PermissionDenied => {
                russh_sftp::protocol::StatusCode::PermissionDenied
            }
            _ => russh_sftp::protocol::StatusCode::Failure,
        }
    }

    impl russh_sftp::server::Handler for TestSftpHandler {
        type Error = russh_sftp::protocol::StatusCode;

        fn unimplemented(&self) -> Self::Error {
            russh_sftp::protocol::StatusCode::OpUnsupported
        }

        async fn open(
            &mut self,
            id: u32,
            filename: String,
            pflags: russh_sftp::protocol::OpenFlags,
            attrs: russh_sftp::protocol::FileAttributes,
        ) -> Result<russh_sftp::protocol::Handle, Self::Error> {
            self.failures
                .record_open(&filename, pflags, attrs.permissions);
            if self.failures.blocks_before_open(&filename) {
                // The request never reaches the filesystem: a dropped client
                // future then leaves no open handle behind, and cleanup can
                // delete the directory on Windows.
                self.failures
                    .open_block_reached
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                self.failures.open_blocked.notified().await;
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            let file = std::fs::OpenOptions::from(pflags)
                .open(self.path(&filename))
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            if self.failures.blocks_open(&filename) {
                // The file now EXISTS server-side but the reply is a failure
                // (a dropped link mid-init loses the reply the same way) —
                // the client holds no handle for the created file.
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            self.next_handle += 1;
            let handle = format!("h{}", self.next_handle);
            self.handles.insert(handle.clone(), file);
            Ok(russh_sftp::protocol::Handle { id, handle })
        }

        async fn close(
            &mut self,
            id: u32,
            handle: String,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            if self.handles.remove(&handle).is_none() && self.dir_handles.remove(&handle).is_none()
            {
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            Ok(sftp_ok_status(id))
        }

        async fn opendir(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Handle, Self::Error> {
            let dir = std::fs::read_dir(self.path(&path)).map_err(io_error_to_sftp_status)?;
            let mut files = Vec::new();
            for entry in dir {
                let entry = entry.map_err(io_error_to_sftp_status)?;
                let meta =
                    std::fs::symlink_metadata(entry.path()).map_err(io_error_to_sftp_status)?;
                let name = entry.file_name().to_string_lossy().into_owned();
                files.push(russh_sftp::protocol::File::new(
                    name,
                    russh_sftp::protocol::FileAttributes::from(&meta),
                ));
            }
            self.next_handle += 1;
            let handle = format!("d{}", self.next_handle);
            self.dir_handles.insert(handle.clone(), Some(files));
            Ok(russh_sftp::protocol::Handle { id, handle })
        }

        async fn readdir(
            &mut self,
            id: u32,
            handle: String,
        ) -> Result<russh_sftp::protocol::Name, Self::Error> {
            let slot = self
                .dir_handles
                .get_mut(&handle)
                .ok_or(russh_sftp::protocol::StatusCode::Failure)?;
            match slot.take() {
                Some(files) if !files.is_empty() => Ok(russh_sftp::protocol::Name { id, files }),
                _ => Err(russh_sftp::protocol::StatusCode::Eof),
            }
        }

        async fn realpath(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Name, Self::Error> {
            self.failures.record_realpath(&path);
            if let Some(delay) = self.failures.take_realpath_delay() {
                tokio::time::sleep(delay).await;
            }
            if let Some(code) = self.failures.realpath_error() {
                return Err(code);
            }
            if path != "." {
                return Err(russh_sftp::protocol::StatusCode::OpUnsupported);
            }
            Ok(russh_sftp::protocol::Name {
                id,
                files: vec![russh_sftp::protocol::File::dummy(self.failures.home_dir())],
            })
        }

        async fn fstat(
            &mut self,
            id: u32,
            handle: String,
        ) -> Result<russh_sftp::protocol::Attrs, Self::Error> {
            let file = self
                .handles
                .get(&handle)
                .ok_or(russh_sftp::protocol::StatusCode::Failure)?;
            let meta = file
                .metadata()
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            Ok(russh_sftp::protocol::Attrs {
                id,
                attrs: russh_sftp::protocol::FileAttributes::from(&meta),
            })
        }

        async fn read(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            len: u32,
        ) -> Result<russh_sftp::protocol::Data, Self::Error> {
            use std::io::{Read, Seek, SeekFrom};
            let file = self
                .handles
                .get_mut(&handle)
                .ok_or(russh_sftp::protocol::StatusCode::Failure)?;
            let mut buffer = vec![0u8; len as usize];
            let read = file
                .seek(SeekFrom::Start(offset))
                .and_then(|_| file.read(&mut buffer))
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            if read == 0 {
                return Err(russh_sftp::protocol::StatusCode::Eof);
            }
            // read() may return fewer bytes than requested; the packet carries
            // only the bytes actually read.
            buffer.truncate(read);
            Ok(russh_sftp::protocol::Data { id, data: buffer })
        }

        async fn write(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            data: Vec<u8>,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            use std::io::{Seek, SeekFrom, Write};
            let file = self
                .handles
                .get_mut(&handle)
                .ok_or(russh_sftp::protocol::StatusCode::Failure)?;
            file.seek(SeekFrom::Start(offset))
                .and_then(|_| file.write_all(&data))
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            Ok(sftp_ok_status(id))
        }

        async fn lstat(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Attrs, Self::Error> {
            if self.failures.take_lstat_block() {
                let notified = self.failures.lstat_blocked.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                self.failures
                    .lstat_block_reached
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                notified.await;
            } else if let Some(delay) = self.failures.take_lstat_delay() {
                tokio::time::sleep(delay).await;
            }
            let result = if self.failures.blocks_lstat(&path) {
                Err(russh_sftp::protocol::StatusCode::PermissionDenied)
            } else {
                std::fs::symlink_metadata(self.path(&path))
                    .map_err(io_error_to_sftp_status)
                    .map(|meta| russh_sftp::protocol::Attrs {
                        id,
                        attrs: russh_sftp::protocol::FileAttributes::from(&meta),
                    })
            };
            self.failures.record_lstat();
            result
        }

        async fn remove(
            &mut self,
            id: u32,
            filename: String,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            self.failures.record_remove(&filename);
            if let Some(delay) = self.failures.cleanup_op_delay() {
                tokio::time::sleep(delay).await;
            }
            if self.failures.blocks_remove(&filename) {
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            std::fs::remove_file(self.path(&filename))
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            maybe_delay_post_mutation(&self.failures).await;
            Ok(sftp_ok_status(id))
        }

        async fn rmdir(
            &mut self,
            id: u32,
            path: String,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            self.failures.record_rmdir(&path);
            if let Some(delay) = self.failures.cleanup_op_delay() {
                tokio::time::sleep(delay).await;
            }
            // std::fs::remove_dir refuses a non-empty directory, mirroring
            // the server-side refusal (bare RMDIR never recurses) that the
            // panel's empty-directory contract surfaces to the user.
            std::fs::remove_dir(self.path(&path))
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            maybe_delay_post_mutation(&self.failures).await;
            Ok(sftp_ok_status(id))
        }

        async fn mkdir(
            &mut self,
            id: u32,
            path: String,
            _attrs: russh_sftp::protocol::FileAttributes,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            self.failures.record_mkdir(&path);
            std::fs::create_dir(self.path(&path))
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            maybe_delay_post_mutation(&self.failures).await;
            Ok(sftp_ok_status(id))
        }

        async fn setstat(
            &mut self,
            id: u32,
            path: String,
            attrs: russh_sftp::protocol::FileAttributes,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            // OpenSSH sftp-server: process_setstat truncates a regular file,
            // chowns, then chmods. A directory truncate and an uid/gid change
            // from a non-root user both fail, and the failure is sticky.
            self.failures.record_setstat(
                &path,
                SftpSetstat {
                    size: attrs.size.is_some(),
                    uid: attrs.uid.is_some(),
                    gid: attrs.gid.is_some(),
                    permissions: attrs.permissions,
                },
            );
            if self.failures.blocks_setstat(&path) {
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            let meta =
                std::fs::symlink_metadata(self.path(&path)).map_err(io_error_to_sftp_status)?;
            if meta.is_dir() && attrs.size.is_some() {
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            if attrs.uid.is_some() || attrs.gid.is_some() {
                return Err(russh_sftp::protocol::StatusCode::PermissionDenied);
            }
            Ok(sftp_ok_status(id))
        }

        async fn rename(
            &mut self,
            id: u32,
            oldpath: String,
            newpath: String,
        ) -> Result<russh_sftp::protocol::Status, Self::Error> {
            self.failures.record_rename(&oldpath, &newpath);
            if self.failures.blocks_rename(&oldpath) {
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            let new = self.path(&newpath);
            // OpenSSH sftp-server rejects SSH_FXP_RENAME onto an existing path.
            if std::fs::symlink_metadata(&new).is_ok() {
                return Err(russh_sftp::protocol::StatusCode::Failure);
            }
            std::fs::rename(self.path(&oldpath), &new)
                .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
            maybe_delay_post_mutation(&self.failures).await;
            Ok(sftp_ok_status(id))
        }
    }

    async fn test_sftp_session(root: PathBuf) -> (russh_sftp::client::SftpSession, SftpFailures) {
        let failures = SftpFailures::default();
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        tokio::spawn(russh_sftp::server::run(
            server_side,
            TestSftpHandler::new(root, failures.clone()),
        ));
        let session = russh_sftp::client::SftpSession::new(client_side)
            .await
            .unwrap();
        (session, failures)
    }

    async fn write_remote_file(sftp: &russh_sftp::client::SftpSession, path: &str, data: &[u8]) {
        use tokio::io::AsyncWriteExt;
        let mut file = sftp
            .open_with_flags(
                path,
                russh_sftp::protocol::OpenFlags::CREATE
                    | russh_sftp::protocol::OpenFlags::TRUNCATE
                    | russh_sftp::protocol::OpenFlags::WRITE,
            )
            .await
            .unwrap();
        file.write_all(data).await.unwrap();
        file.shutdown().await.unwrap();
    }

    // ── In-process SSH server: SFTP channel establishment tests (issue #29) ──
    // A full client↔server SSH session over a duplex stream: the client end
    // uses russh's real connect/auth, the server end runs russh's real session
    // loop with a handler that can (a) serve SFTP on request, (b) refuse the
    // subsystem (server without SFTP enabled), or (c) refuse the session
    // channel itself (channel limit, the B-P2-08 shape).

    struct NoCheckClient;

    impl russh::client::Handler for NoCheckClient {
        type Error = russh::Error;
        async fn check_server_key(
            &mut self,
            _key: &russh::keys::PublicKey,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    struct SftpTestServer {
        serve_sftp: Arc<std::sync::atomic::AtomicBool>,
        subsystem_requests: Arc<std::sync::atomic::AtomicUsize>,
        allow_channel: bool,
        root: PathBuf,
        channels: HashMap<russh::ChannelId, russh::Channel<russh::server::Msg>>,
    }

    struct SftpTestFixture {
        handle: russh::client::Handle<NoCheckClient>,
        serve_sftp: Arc<std::sync::atomic::AtomicBool>,
        subsystem_requests: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[derive(Clone, Copy)]
    enum ShellServerMode {
        RejectExec,
        RejectBoth,
        EarlyOutput,
        AcceptedExit,
        Stall,
        Close,
        Overflow,
        ManySmallMessages,
    }

    struct ShellTestServer {
        mode: ShellServerMode,
        events: Arc<Mutex<Vec<&'static str>>>,
        channels: HashMap<russh::ChannelId, russh::Channel<russh::server::Msg>>,
        // Some(root) serves the SFTP subsystem for wrapper-deployment tests.
        root: Option<PathBuf>,
    }

    impl russh::server::Handler for ShellTestServer {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            self.channels.insert(channel.id(), channel);
            Ok(true)
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            _command: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.events.lock().push("exec");
            match self.mode {
                ShellServerMode::RejectExec | ShellServerMode::RejectBoth => {
                    session.data(channel, b"banner".as_slice())?;
                    session.channel_failure(channel)?;
                }
                ShellServerMode::EarlyOutput => {
                    session.data(channel, b"first".as_slice())?;
                    session.extended_data(channel, 1, b"middle".as_slice())?;
                    session.data(channel, b"last".as_slice())?;
                    session.channel_success(channel)?;
                    session.data(channel, b"after".as_slice())?;
                }
                ShellServerMode::AcceptedExit => {
                    session.channel_success(channel)?;
                    session.exit_status_request(channel, 0)?;
                    session.eof(channel)?;
                    session.close(channel)?;
                }
                ShellServerMode::Stall => {}
                ShellServerMode::Close => session.close(channel)?,
                ShellServerMode::Overflow => {
                    session.data(channel, vec![b'x'; SSH_SHELL_PRELUDE_BYTES + 1])?;
                    session.channel_success(channel)?;
                }
                ShellServerMode::ManySmallMessages => {
                    for _ in 0..=SSH_SHELL_PRELUDE_MESSAGES {
                        session.data(channel, b"x".as_slice())?;
                    }
                    session.channel_success(channel)?;
                }
            }
            Ok(())
        }

        async fn shell_request(
            &mut self,
            channel: russh::ChannelId,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.events.lock().push("shell");
            if matches!(self.mode, ShellServerMode::RejectBoth) {
                session.channel_failure(channel)?;
            } else {
                session.channel_success(channel)?;
                session.data(channel, b"plain-ready".as_slice())?;
            }
            Ok(())
        }

        async fn subsystem_request(
            &mut self,
            channel_id: russh::ChannelId,
            name: &str,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if name == "sftp" {
                if let Some(root) = self.root.clone() {
                    match self.channels.remove(&channel_id) {
                        Some(ch) => {
                            tokio::spawn(async move {
                                let _ = russh_sftp::server::run(
                                    ch.into_stream(),
                                    TestSftpHandler::new(root, SftpFailures::default()),
                                )
                                .await;
                            });
                            let _ = session.channel_success(channel_id);
                        }
                        None => session.channel_failure(channel_id)?,
                    }
                    return Ok(());
                }
            }
            let _ = session.channel_failure(channel_id);
            Ok(())
        }

        async fn channel_close(
            &mut self,
            channel: russh::ChannelId,
            _session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.events.lock().push("closed");
            self.channels.remove(&channel);
            Ok(())
        }
    }

    struct ShellFixture {
        handle: russh::client::Handle<NoCheckClient>,
        server: tokio::task::JoinHandle<()>,
        events: Arc<Mutex<Vec<&'static str>>>,
    }

    impl Drop for ShellFixture {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    async fn shell_fixture(mode: ShellServerMode) -> ShellFixture {
        shell_fixture_with_sftp(mode, None).await
    }

    async fn shell_fixture_with_sftp(mode: ShellServerMode, root: Option<PathBuf>) -> ShellFixture {
        let host_key =
            russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                .unwrap();
        let config = Arc::new(russh::server::Config {
            keys: vec![host_key],
            methods: russh::MethodSet::from(&[russh::MethodKind::Password][..]),
            ..Default::default()
        });
        let events = Arc::new(Mutex::new(Vec::new()));
        let handler = ShellTestServer {
            mode,
            events: events.clone(),
            channels: HashMap::new(),
            root,
        };
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        let server = tokio::spawn(async move {
            if let Ok(session) = russh::server::run_stream(config, server_side, handler).await {
                let _ = session.await;
            }
        });
        let mut handle = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            russh::client::connect_stream(
                Arc::new(russh::client::Config::default()),
                client_side,
                NoCheckClient,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(tokio::time::timeout(
            std::time::Duration::from_secs(2),
            handle.authenticate_password("fixture", "fixture-password")
        )
        .await
        .unwrap()
        .unwrap()
        .success());
        ShellFixture {
            handle,
            server,
            events,
        }
    }

    async fn shell_event(fixture: &ShellFixture, event: &str) {
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !fixture.events.lock().contains(&event) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("fixture event deadline");
    }

    async fn shell_outputs(
        started: &mut ShellStartup,
        channel: &mut russh::Channel<russh::client::Msg>,
        count: usize,
    ) -> Vec<(u32, String)> {
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            let mut output = Vec::new();
            while output.len() < count {
                match next_shell_message(&mut started.prefetched, channel).await {
                    Some(russh::ChannelMsg::Data { data }) => {
                        output.push((0, String::from_utf8_lossy(&data).into_owned()))
                    }
                    Some(russh::ChannelMsg::ExtendedData { ext, data }) => {
                        output.push((ext, String::from_utf8_lossy(&data).into_owned()))
                    }
                    Some(_) => {}
                    None => break,
                }
            }
            output
        })
        .await
        .expect("fixture output deadline")
    }

    #[tokio::test]
    async fn ssh_shell_start_rejected_exec_falls_back_once() {
        let fixture = shell_fixture(ShellServerMode::RejectExec).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        channel
            .request_pty(false, "xterm-256color", 80, 24, 0, 0, &[])
            .await
            .unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut started = start_ssh_shell(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await
        .unwrap();
        shell_event(&fixture, "exec").await;
        assert!(
            started.wrapper_rejected,
            "remote rejection must trigger plain-shell fallback"
        );
        assert_eq!(
            shell_outputs(&mut started, &mut channel, 2).await,
            [(0, "banner".into()), (0, "plain-ready".into())]
        );
        assert_eq!(*fixture.events.lock(), ["exec", "shell"]);
        channel.close().await.unwrap();
        shell_event(&fixture, "closed").await;
    }

    #[tokio::test]
    async fn confirmed_rejection_removes_the_deployed_wrapper() {
        let root = wrapper_test_root("shell-reject-wrapper");
        let fixture =
            shell_fixture_with_sftp(ShellServerMode::RejectExec, Some(root.clone())).await;
        // Open SFTP the way the production connect does, then deploy a real
        // wrapper through it.
        let sftp_channel = fixture.handle.channel_open_session().await.unwrap();
        sftp_channel.request_subsystem(true, "sftp").await.unwrap();
        let sftp = Arc::new(
            russh_sftp::client::SftpSession::new(sftp_channel.into_stream())
                .await
                .unwrap(),
        );
        let deployed = prepare_cwd_wrapper(Arc::clone(&sftp), "tester", None, fresh_wrapper_slot())
            .await
            .expect("wrapper deployment");
        let wrapper_dir = deployed.cleanup.paths.dirs[1].clone();
        assert!(root_path(&root, &deployed.cleanup.paths.dirs[0]).exists());
        assert!(root_path(&root, &wrapper_dir).exists());

        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        channel
            .request_pty(false, "xterm-256color", 80, 24, 0, 0, &[])
            .await
            .unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let rejected = std::sync::atomic::AtomicBool::new(false);
        let started = start_ssh_shell_tracking_rejection(
            &mut channel,
            Some(&deployed.exec),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
            &rejected,
        )
        .await
        .expect("the fallback plain shell starts");
        assert!(
            started.wrapper_rejected || rejected.load(std::sync::atomic::Ordering::SeqCst),
            "the fixture must report the exec rejection"
        );

        // The connection path calls this exact helper after a rejection.
        let mut wrapper = Some(deployed);
        discard_cwd_wrapper(&mut wrapper);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while root_path(&root, &wrapper_dir).exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("a rejected wrapper must not stay on the host");

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn shell_start_failure_removes_the_wrapper_before_the_session_closes() {
        let root = wrapper_test_root("shell-failure-wrapper");
        let fixture = shell_fixture_with_sftp(ShellServerMode::Stall, Some(root.clone())).await;
        let sftp_channel = fixture.handle.channel_open_session().await.unwrap();
        sftp_channel.request_subsystem(true, "sftp").await.unwrap();
        let sftp = Arc::new(
            russh_sftp::client::SftpSession::new(sftp_channel.into_stream())
                .await
                .unwrap(),
        );
        let deployed = prepare_cwd_wrapper(Arc::clone(&sftp), "tester", None, fresh_wrapper_slot())
            .await
            .expect("wrapper deployment");
        let wrapper_dir = deployed.cleanup.paths.dirs[1].clone();
        assert!(root_path(&root, &deployed.cleanup.paths.dirs[0]).exists());
        assert!(root_path(&root, &wrapper_dir).exists());

        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        channel
            .request_pty(false, "xterm-256color", 80, 24, 0, 0, &[])
            .await
            .unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let rejected = std::sync::atomic::AtomicBool::new(false);
        let started = start_ssh_shell_tracking_rejection(
            &mut channel,
            Some(&deployed.exec),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_millis(200),
            &rejected,
        )
        .await;
        assert!(started.is_err(), "the stalled fixture must time out");

        // The connection path awaits this exact helper before disconnecting.
        let mut wrapper = Some(deployed);
        discard_cwd_wrapper_awaited(&mut wrapper).await;
        assert!(
            !root_path(&root, &wrapper_dir).exists(),
            "a wrapper whose shell never started must not stay on the host"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn settled_start_keeps_the_wrapper_until_the_login_shell_removes_it() {
        let root = wrapper_test_root("wrapper-settle-start");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let wrapper_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();

        let settled = settle_cwd_wrapper(&mut wrapper, false, true).await;
        assert!(
            wrapper.is_none(),
            "a started shell takes ownership of the wrapper"
        );
        let settled = settled.expect("started shell returns DeployedWrapperPaths for verification");
        assert_eq!(settled.dirs[1], wrapper_dir);
        assert_eq!(settled.files.len(), 1);
        // Dropping both the wrapper slot and DeployedWrapperPaths must NOT
        // trigger eager removal — the running shell owns deleting its rc.
        drop(wrapper);
        drop(settled);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(
            root_path(&root, &wrapper_dir).exists(),
            "only the rc cleanup or post-start verifier may remove a started shell's wrapper"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn settled_failure_removes_the_wrapper_before_returning() {
        let root = wrapper_test_root("wrapper-settle-failure");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let wrapper_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();

        let settled = settle_cwd_wrapper(&mut wrapper, false, false).await;
        assert!(settled.is_none());
        assert!(wrapper.is_none());
        assert!(
            !root_path(&root, &wrapper_dir).exists(),
            "the awaited cleanup must finish before the session closes"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn settled_rejection_removes_the_wrapper_while_the_fallback_runs() {
        let root = wrapper_test_root("wrapper-settle-rejected");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let wrapper_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();

        let settled = settle_cwd_wrapper(&mut wrapper, true, true).await;
        assert!(settled.is_none());
        assert!(wrapper.is_none());
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while root_path(&root, &wrapper_dir).exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("a rejected wrapper must not stay on the host");

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn ssh_shell_start_preserves_early_stdout_stderr_order_once() {
        let fixture = shell_fixture(ShellServerMode::EarlyOutput).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut started = start_ssh_shell(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert_eq!(
            shell_outputs(&mut started, &mut channel, 4).await,
            [
                (0, "first".into()),
                (1, "middle".into()),
                (0, "last".into()),
                (0, "after".into())
            ]
        );
        assert!(!started.wrapper_rejected);
        assert_eq!(*fixture.events.lock(), ["exec"]);
        channel.close().await.unwrap();
        shell_event(&fixture, "closed").await;
    }

    #[tokio::test]
    async fn ssh_shell_start_accepted_program_exit_never_replays_shell() {
        let fixture = shell_fixture(ShellServerMode::AcceptedExit).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut started = start_ssh_shell(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await
        .unwrap();
        let mut exited = false;
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                match next_shell_message(&mut started.prefetched, &mut channel).await {
                    Some(russh::ChannelMsg::ExitStatus { exit_status: 0 }) => exited = true,
                    Some(russh::ChannelMsg::Eof | russh::ChannelMsg::Close) | None => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert!(exited);
        assert!(!started.wrapper_rejected);
        assert_eq!(
            fixture
                .events
                .lock()
                .iter()
                .filter(|event| **event == "exec")
                .count(),
            1
        );
        assert!(!fixture.events.lock().contains(&"shell"));
    }

    #[tokio::test]
    async fn ssh_shell_start_unknown_timeout_closes_without_fallback() {
        let fixture = shell_fixture(ShellServerMode::Stall).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let wrapper_rejected = std::sync::atomic::AtomicBool::new(false);
        let result = start_ssh_shell_tracking_rejection(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_millis(80),
            &wrapper_rejected,
        )
        .await;
        assert!(matches!(result, Err(ShellStartError::TimedOut)));
        assert!(!wrapper_rejected.load(std::sync::atomic::Ordering::Relaxed));
        shell_event(&fixture, "closed").await;
        assert!(!fixture.events.lock().contains(&"shell"));
    }

    #[tokio::test]
    async fn ssh_shell_start_cancelled_wait_closes_without_fallback() {
        let fixture = shell_fixture(ShellServerMode::Stall).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let wrapper_rejected = std::sync::atomic::AtomicBool::new(false);
        let (result, ()) = tokio::join!(
            start_ssh_shell_tracking_rejection(
                &mut channel,
                Some("fixture-wrapper"),
                &cancel,
                tokio::time::Instant::now() + std::time::Duration::from_secs(1),
                &wrapper_rejected,
            ),
            async {
                shell_event(&fixture, "exec").await;
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            },
        );
        assert!(matches!(result, Err(ShellStartError::Cancelled)));
        assert!(!wrapper_rejected.load(std::sync::atomic::Ordering::Relaxed));
        shell_event(&fixture, "closed").await;
        assert!(!fixture.events.lock().contains(&"shell"));
    }

    #[tokio::test]
    async fn ssh_shell_start_rejected_plain_shell_is_not_connected() {
        let fixture = shell_fixture(ShellServerMode::RejectBoth).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let wrapper_rejected = std::sync::atomic::AtomicBool::new(false);
        let result = start_ssh_shell_tracking_rejection(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
            &wrapper_rejected,
        )
        .await;
        assert!(matches!(result, Err(ShellStartError::Failed(_))));
        assert!(wrapper_rejected.load(std::sync::atomic::Ordering::Relaxed));
        shell_event(&fixture, "closed").await;
        assert_eq!(*fixture.events.lock(), ["exec", "shell", "closed"]);
    }

    #[tokio::test]
    async fn ssh_shell_start_closed_before_reply_never_falls_back() {
        let fixture = shell_fixture(ShellServerMode::Close).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let result = start_ssh_shell(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await;
        assert!(matches!(result, Err(ShellStartError::Failed(_))));
        assert!(!fixture.events.lock().contains(&"shell"));
    }

    #[tokio::test]
    async fn ssh_shell_start_output_before_acceptance_is_bounded() {
        let fixture = shell_fixture(ShellServerMode::Overflow).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let result = start_ssh_shell(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await;
        assert!(matches!(result, Err(ShellStartError::Failed(_))));
        shell_event(&fixture, "closed").await;
        assert!(!fixture.events.lock().contains(&"shell"));
    }

    #[tokio::test]
    async fn ssh_shell_start_small_message_count_is_bounded() {
        let fixture = shell_fixture(ShellServerMode::ManySmallMessages).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let result = start_ssh_shell(
            &mut channel,
            Some("fixture-wrapper"),
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await;
        assert!(matches!(result, Err(ShellStartError::Failed(_))));
        shell_event(&fixture, "closed").await;
        assert!(!fixture.events.lock().contains(&"shell"));
    }

    #[tokio::test]
    async fn ssh_shell_start_cancelled_or_expired_attempt_sends_no_program_request() {
        for already_cancelled in [true, false] {
            let fixture = shell_fixture(ShellServerMode::Stall).await;
            let mut channel = fixture.handle.channel_open_session().await.unwrap();
            let cancel = std::sync::atomic::AtomicBool::new(already_cancelled);
            let result = start_ssh_shell(
                &mut channel,
                Some("fixture-wrapper"),
                &cancel,
                tokio::time::Instant::now(),
            )
            .await;
            if already_cancelled {
                assert!(matches!(result, Err(ShellStartError::Cancelled)));
            } else {
                assert!(matches!(result, Err(ShellStartError::TimedOut)));
            }
            shell_event(&fixture, "closed").await;
            assert_eq!(*fixture.events.lock(), ["closed"]);
        }
    }

    #[tokio::test]
    async fn ssh_shell_start_plain_shell_still_waits_for_acceptance() {
        let fixture = shell_fixture(ShellServerMode::EarlyOutput).await;
        let mut channel = fixture.handle.channel_open_session().await.unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut started = start_ssh_shell(
            &mut channel,
            None,
            &cancel,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert!(!started.wrapper_rejected);
        assert_eq!(
            shell_outputs(&mut started, &mut channel, 1).await,
            [(0, "plain-ready".into())]
        );
        assert_eq!(*fixture.events.lock(), ["shell"]);
        channel.close().await.unwrap();
        shell_event(&fixture, "closed").await;
    }

    impl russh::server::Handler for SftpTestServer {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: russh::Channel<russh::server::Msg>,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            if !self.allow_channel {
                return Ok(false);
            }
            self.channels.insert(channel.id(), channel);
            Ok(true)
        }

        async fn subsystem_request(
            &mut self,
            channel_id: russh::ChannelId,
            name: &str,
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            if name == "sftp" {
                self.subsystem_requests
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            if name == "sftp" && self.serve_sftp.load(std::sync::atomic::Ordering::Relaxed) {
                match self.channels.remove(&channel_id) {
                    Some(ch) => {
                        let root = self.root.clone();
                        tokio::spawn(async move {
                            let _ = russh_sftp::server::run(
                                ch.into_stream(),
                                TestSftpHandler::new(root, SftpFailures::default()),
                            )
                            .await;
                        });
                        let _ = session.channel_success(channel_id);
                    }
                    None => {
                        let _ = session.channel_failure(channel_id);
                    }
                }
            } else {
                let _ = session.channel_failure(channel_id);
            }
            Ok(())
        }
    }

    async fn ssh_test_fixture(
        serve_sftp: bool,
        allow_channel: bool,
        root: PathBuf,
    ) -> SftpTestFixture {
        let host_key =
            russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
                .unwrap();
        let server_config = Arc::new(russh::server::Config {
            keys: vec![host_key],
            methods: russh::MethodSet::from(&[russh::MethodKind::Password][..]),
            ..Default::default()
        });
        let serve_sftp = Arc::new(std::sync::atomic::AtomicBool::new(serve_sftp));
        let subsystem_requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let handler = SftpTestServer {
            serve_sftp: serve_sftp.clone(),
            subsystem_requests: subsystem_requests.clone(),
            allow_channel,
            root,
            channels: HashMap::new(),
        };
        let (client_side, server_side) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            if let Ok(session) =
                russh::server::run_stream(server_config, server_side, handler).await
            {
                let _ = session.await;
            }
        });
        let mut handle = russh::client::connect_stream(
            Arc::new(russh::client::Config::default()),
            client_side,
            NoCheckClient,
        )
        .await
        .unwrap();
        let auth = handle.authenticate_password("u", "p").await.unwrap();
        assert!(auth.success());
        SftpTestFixture {
            handle,
            serve_sftp,
            subsystem_requests,
        }
    }

    async fn ssh_test_handle(
        serve_sftp: bool,
        allow_channel: bool,
        root: PathBuf,
    ) -> russh::client::Handle<NoCheckClient> {
        ssh_test_fixture(serve_sftp, allow_channel, root)
            .await
            .handle
    }

    #[tokio::test]
    async fn sftp_channel_opens_against_an_sftp_enabled_server() {
        let dir = config_test_dir("sftp-ensure-ok");
        let handle = ssh_test_handle(true, true, dir.clone()).await;
        let sftp = open_sftp_channel_classified(&handle).await.unwrap();
        // A real operation over the established channel proves it end to end.
        let md = sftp.symlink_metadata(".").await.unwrap();
        assert!(md.is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_channel_reports_subsystem_stage_when_the_server_lacks_sftp() {
        // Issue #29's initial state: the server has no SFTP subsystem.
        let dir = config_test_dir("sftp-ensure-nosubsys");
        let handle = ssh_test_handle(false, true, dir.clone()).await;
        let err = open_sftp_channel_classified(&handle).await.err().unwrap();
        assert_eq!(err.0, SftpOpenStage::Subsystem);
        let msg = sftp_open_message(err.0, &err.1);
        assert!(
            msg.contains("subsystem not enabled"),
            "the toast names the cause: {msg}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_channel_recovers_when_the_subsystem_is_enabled_later() {
        let dir = config_test_dir("sftp-ensure-recovers");
        let fixture = ssh_test_fixture(false, true, dir.clone()).await;
        let first = open_sftp_channel_classified(&fixture.handle).await;
        assert_eq!(first.err().unwrap().0, SftpOpenStage::Subsystem);
        assert_eq!(
            fixture
                .subsystem_requests
                .load(std::sync::atomic::Ordering::Relaxed),
            1
        );

        fixture
            .serve_sftp
            .store(true, std::sync::atomic::Ordering::Relaxed);
        let recovered = open_sftp_channel_classified(&fixture.handle).await;
        let sftp = recovered.unwrap_or_else(|e| panic!("second channel must open: {}", e.1));
        let md = sftp.symlink_metadata(".").await.unwrap();
        assert!(md.is_dir());
        assert_eq!(
            fixture
                .subsystem_requests
                .load(std::sync::atomic::Ordering::Relaxed),
            2,
            "recovery opens a fresh channel on the same SSH connection"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_channel_reports_channel_stage_when_the_server_refuses_channels() {
        // B-P2-08's shape: a low MaxSessions refuses additional channels.
        let dir = config_test_dir("sftp-ensure-nochan");
        let handle = ssh_test_handle(true, false, dir.clone()).await;
        let err = open_sftp_channel_classified(&handle).await.err().unwrap();
        assert_eq!(err.0, SftpOpenStage::Channel);
        let msg = sftp_open_message(err.0, &err.1);
        assert!(
            msg.contains("channel refused"),
            "the toast names the cause: {msg}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transfer_fallback_only_applies_to_channel_refusals() {
        assert!(transfer_shares_panel_on(SftpOpenStage::Channel));
        assert!(!transfer_shares_panel_on(SftpOpenStage::Subsystem));
        assert!(!transfer_shares_panel_on(SftpOpenStage::Handshake));
    }

    #[tokio::test]
    async fn upload_finalize_overwrites_existing_destination() {
        let dir = config_test_dir("sftp-overwrite");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt", b"old").await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-7", b"new-content").await;
        // Bare SSH_FXP_RENAME cannot overwrite (OpenSSH semantics) — the
        // failure mode this helper works around; the temp file survives it.
        assert!(sftp
            .rename("dest.txt.zterm-tmp-7", "dest.txt")
            .await
            .is_err());
        assert!(dir.join("dest.txt.zterm-tmp-7").exists());
        finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-7",
            "dest.txt",
            "dest.txt.zterm-bak-7",
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(dir.join("dest.txt")).unwrap(), b"new-content");
        assert!(!dir.join("dest.txt.zterm-tmp-7").exists());
        assert!(!dir.join("dest.txt.zterm-bak-7").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_refuses_a_directory_destination() {
        // B-P2-02: the swap-aside is a file protocol — renaming a directory
        // aside succeeds but the final remove_file on it fails, leaving the
        // user's directory stranded under the backup name. Refuse up front.
        let dir = config_test_dir("sftp-dir-dest");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        // The mock maps lstat onto the real filesystem; create the directory
        // directly (the mock implements no SFTP mkdir).
        std::fs::create_dir(dir.join("destdir")).unwrap();
        write_remote_file(&sftp, "destdir/keep.txt", b"keep").await;
        write_remote_file(&sftp, "destdir.zterm-tmp-3", b"upload").await;
        let err = finalize_upload_rename(
            &sftp,
            "destdir.zterm-tmp-3",
            "destdir",
            "destdir.zterm-bak-3",
        )
        .await
        .unwrap_err();
        assert!(err.contains("directory"), "error names the cause: {err}");
        // The directory is untouched and nothing was renamed aside.
        assert_eq!(
            std::fs::read(dir.join("destdir/keep.txt")).unwrap(),
            b"keep"
        );
        assert!(!dir.join("destdir.zterm-bak-3").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_renames_cleanly_when_destination_absent() {
        let dir = config_test_dir("sftp-fresh");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-9", b"fresh").await;
        finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-9",
            "dest.txt",
            "dest.txt.zterm-bak-9",
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(dir.join("dest.txt")).unwrap(), b"fresh");
        assert!(!dir.join("dest.txt.zterm-tmp-9").exists());
        assert!(!dir.join("dest.txt.zterm-bak-9").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_keeps_original_when_swap_in_fails() {
        // Regression: with delete-then-rename, a rename failure after the
        // delete lost BOTH copies — the destination was gone and the caller's
        // error path removes the temp. The swap-aside restores the original.
        let dir = config_test_dir("sftp-keep-original");
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt", b"old").await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-7", b"new").await;
        failures.fail_renames_for("dest.txt.zterm-tmp-7");
        let err = finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-7",
            "dest.txt",
            "dest.txt.zterm-bak-7",
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("rename:"), "unexpected error: {err}");
        // The caller's error path deletes the temp file (sftp_upload cleanup).
        let _ = sftp.remove_file("dest.txt.zterm-tmp-7").await;
        assert!(
            dir.join("dest.txt").exists(),
            "the original must survive a failed swap-in"
        );
        assert_eq!(std::fs::read(dir.join("dest.txt")).unwrap(), b"old");
        // The restore consumed the backup — no leftovers on either side.
        assert!(!dir.join("dest.txt.zterm-bak-7").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_keeps_backup_when_restore_also_fails() {
        // Swap-in fails AND the restore fails: the original must survive at
        // the backup path, with the error pointing there.
        let dir = config_test_dir("sftp-keep-backup");
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt", b"old").await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-7", b"new").await;
        failures.fail_renames_for("dest.txt.zterm-tmp-7");
        failures.fail_renames_for("dest.txt.zterm-bak-7");
        let err = finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-7",
            "dest.txt",
            "dest.txt.zterm-bak-7",
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("rename:"), "unexpected error: {err}");
        assert!(err.contains("dest.txt.zterm-bak-7"), "error: {err}");
        assert!(!dir.join("dest.txt").exists());
        assert_eq!(
            std::fs::read(dir.join("dest.txt.zterm-bak-7")).unwrap(),
            b"old"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_backup_rename_failure_leaves_untouched() {
        // The aside itself fails: nothing has changed yet — the original
        // stays in place and the temp is left for the caller's cleanup.
        let dir = config_test_dir("sftp-aside-fails");
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt", b"old").await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-7", b"new").await;
        failures.fail_renames_for("dest.txt");
        let err = finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-7",
            "dest.txt",
            "dest.txt.zterm-bak-7",
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("backup rename:"), "unexpected error: {err}");
        assert_eq!(std::fs::read(dir.join("dest.txt")).unwrap(), b"old");
        assert!(dir.join("dest.txt.zterm-tmp-7").exists());
        assert!(!dir.join("dest.txt.zterm-bak-7").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_reports_leftover_backup_when_cleanup_fails() {
        // Backup removal fails: the new file is already in place, so nothing
        // is lost — the old copy stays at the backup path and the error says
        // so instead of silently leaking it.
        let dir = config_test_dir("sftp-cleanup-fails");
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt", b"old").await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-7", b"new").await;
        failures.fail_removes_for("dest.txt.zterm-bak-7");
        let err = finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-7",
            "dest.txt",
            "dest.txt.zterm-bak-7",
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("backup remove:"), "unexpected error: {err}");
        assert!(err.contains("dest.txt.zterm-bak-7"), "error: {err}");
        assert_eq!(std::fs::read(dir.join("dest.txt")).unwrap(), b"new");
        assert_eq!(
            std::fs::read(dir.join("dest.txt.zterm-bak-7")).unwrap(),
            b"old"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_finalize_clears_stale_backup_before_swap() {
        // A leftover backup from an earlier crashed run (transfer ids repeat
        // across app restarts) must not brick the swap — it is cleared first.
        let dir = config_test_dir("sftp-stale-backup");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "dest.txt", b"current").await;
        write_remote_file(&sftp, "dest.txt.zterm-bak-7", b"stale").await;
        write_remote_file(&sftp, "dest.txt.zterm-tmp-7", b"new").await;
        finalize_upload_rename(
            &sftp,
            "dest.txt.zterm-tmp-7",
            "dest.txt",
            "dest.txt.zterm-bak-7",
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(dir.join("dest.txt")).unwrap(), b"new");
        assert!(!dir.join("dest.txt.zterm-tmp-7").exists());
        assert!(!dir.join("dest.txt.zterm-bak-7").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Panel rename/remove (sftp_rename / sftp_remove) against the real
    // in-process SFTP protocol: success, existing target, non-empty
    // directory, missing target, and the channel-death classification. ──

    #[tokio::test]
    async fn panel_remove_dir_removes_an_empty_directory() {
        let dir = config_test_dir("sftp-panel-rmdir-empty");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        std::fs::create_dir(dir.join("emptydir")).unwrap();
        sftp.remove_dir("emptydir").await.unwrap();
        assert!(!dir.join("emptydir").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn panel_remove_dir_nonempty_is_refused_and_keeps_contents() {
        let dir = config_test_dir("sftp-panel-rmdir-nonempty");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        std::fs::create_dir(dir.join("full")).unwrap();
        write_remote_file(&sftp, "full/keep.txt", b"keep").await;
        // The server refuses (bare RMDIR never recurses); the refusal is a
        // Status answer, so the failure must not classify the channel dead.
        let err = sftp.remove_dir("full").await.unwrap_err();
        let failure = SftpOpFailure::sftp(err);
        assert!(
            !failure.channel_dead,
            "a server refusal never triggers a channel rebuild"
        );
        assert!(
            dir.join("full/keep.txt").exists(),
            "a refused rmdir must not delete anything"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn panel_remove_file_missing_is_a_server_refusal() {
        let dir = config_test_dir("sftp-panel-rm-missing");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        let err = sftp.remove_file("missing.txt").await.unwrap_err();
        let failure = SftpOpFailure::sftp(err);
        assert!(!failure.channel_dead, "missing target is a Status refusal");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn panel_rename_moves_within_one_directory_and_refuses_existing_target() {
        let dir = config_test_dir("sftp-panel-rename");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "a.txt", b"body").await;
        // Real success: the file moves, the old name is gone.
        sftp.rename("a.txt", "b.txt").await.unwrap();
        assert_eq!(std::fs::read(dir.join("b.txt")).unwrap(), b"body");
        assert!(!dir.join("a.txt").exists());
        // Rename onto an existing target: bare SSH_FXP_RENAME never
        // overwrites — a Status refusal, not a dead channel.
        write_remote_file(&sftp, "a.txt", b"again").await;
        let err = sftp.rename("a.txt", "b.txt").await.unwrap_err();
        let failure = SftpOpFailure::sftp(err);
        assert!(!failure.channel_dead, "existing target is a Status refusal");
        assert_eq!(std::fs::read(dir.join("b.txt")).unwrap(), b"body");
        assert!(
            dir.join("a.txt").exists(),
            "the source survives the refusal"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn panel_ops_run_through_the_command_helpers() {
        let dir = config_test_dir("sftp-panel-op-helpers");
        let (session, _failures) = test_sftp_session(dir.clone()).await;
        let sftp: Arc<russh_sftp::client::SftpSession> = Arc::new(session);
        std::fs::create_dir(dir.join("emptydir")).unwrap();
        write_remote_file(&sftp, "a.txt", b"v1").await;

        panel_rename_op(sftp.clone(), "a.txt".into(), "b.txt".into())
            .await
            .unwrap_or_else(|e| panic!("rename must succeed: {}", e.message));
        assert_eq!(std::fs::read(dir.join("b.txt")).unwrap(), b"v1");

        panel_remove_op(sftp.clone(), "emptydir".into(), true)
            .await
            .unwrap_or_else(|e| panic!("rmdir must succeed: {}", e.message));
        assert!(!dir.join("emptydir").exists());

        panel_remove_op(sftp.clone(), "b.txt".into(), false)
            .await
            .unwrap_or_else(|e| panic!("remove must succeed: {}", e.message));
        assert!(!dir.join("b.txt").exists());

        // A missing file routes to the same refusal the panel reports.
        let err = match panel_remove_op(sftp.clone(), "missing.txt".into(), false).await {
            Ok(()) => panic!("removing a missing file must fail"),
            Err(e) => e,
        };
        assert!(
            !err.channel_dead,
            "missing target never rebuilds the channel"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panel_rename_validation_keeps_targets_in_one_directory() {
        let (old, new) = validate_panel_rename("/srv/app/a.txt", "/srv/app/b.txt").unwrap();
        assert_eq!(
            (old.as_str(), new.as_str()),
            ("/srv/app/a.txt", "/srv/app/b.txt")
        );
        // Root-level entries share the "/" parent.
        validate_panel_rename("/a", "/b").unwrap();
        // Missing/empty paths, the root itself, and cross-directory targets
        // are refused up front (the renderer mirrors the same contract).
        assert!(validate_panel_rename("", "/a/c").is_err());
        assert!(validate_panel_rename("/a/b", "").is_err());
        assert!(validate_panel_rename("/a/b.txt", "/other/c.txt").is_err());
    }

    #[test]
    fn panel_rename_validation_passes_paths_verbatim_without_trimming() {
        // `a` and `a ` are DIFFERENT files: trimming would silently retarget
        // the rename at the wrong entry. Paths travel byte-for-byte.
        let (old, new) = validate_panel_rename("/a/b ", "/a/c ").unwrap();
        assert_eq!((old.as_str(), new.as_str()), ("/a/b ", "/a/c "));
        let (old, new) = validate_panel_rename(" /x/y", " /x/z").unwrap();
        assert_eq!((old.as_str(), new.as_str()), (" /x/y", " /x/z"));
        // Leading/trailing spaces still respect the same-directory rule.
        assert!(validate_panel_rename("/a/b ", "/other/c").is_err());
    }

    #[test]
    fn panel_rename_validation_rejects_every_root_alias() {
        // Only used to REFUSE: legal mutation paths are never rewritten.
        for alias in ["/", "//", "///", "/.", "/..", "/a/..", "/a/./.."] {
            assert!(validate_panel_rename(alias, "/a/b").is_err(), "old={alias}");
            assert!(validate_panel_rename("/a/b", alias).is_err(), "new={alias}");
        }
        // The same-directory rule compares parents TEXTUALLY (no folding of
        // legal paths): "/a/." is not the literal "/a", so the pair is
        // refused exactly like any other cross-directory target.
        assert!(validate_panel_rename("/a/./b.txt", "/a/c.txt").is_err());
    }

    #[test]
    fn panel_remove_validation_preserves_and_rejects_root_aliases() {
        assert_eq!(validate_panel_remove("/a/b.txt").unwrap(), "/a/b.txt");
        assert_eq!(validate_panel_remove("/a/ b.txt").unwrap(), "/a/ b.txt");
        assert_eq!(validate_panel_remove("/a/b ").unwrap(), "/a/b ");
        assert!(validate_panel_remove("").is_err());
        for alias in ["/", "//", "/.", "/..", "/a/.."] {
            assert!(validate_panel_remove(alias).is_err(), "path={alias}");
        }
    }

    #[test]
    fn panel_mkdir_name_validation_refuses_illegal_components() {
        // The command receives the TYPED NAME alone (base travels
        // separately), so these are exactly the shapes a crafted name can
        // take: a slash — nested "a/b" (MKDIR never recurses), an escape
        // "../x" or an absolute "/abs" — is refused before any join happens,
        // "." and ".." are not named entries, "" is no name at all, and NUL
        // is not a legal filename byte. A blank name (empty or whitespace
        // only) is refused too — the renderer trims before dispatching, so a
        // blank here is a direct caller's mistake, and refusing it beats
        // silently creating a whitespace-named directory.
        for bad in [
            "", "   ", " ", " \t ", ".", "..", "a/b", "../x", "/abs", "x/y/z", "a\0b", "\0",
        ] {
            assert!(
                validate_panel_mkdir_name(bad).is_err(),
                "name={bad:?} must be refused"
            );
        }
    }

    #[test]
    fn panel_mkdir_name_validation_passes_spaces_and_unicode_verbatim() {
        // The backend NEVER trims what it accepts: the surrounding-whitespace
        // trim is the renderer's product decision, applied before dispatch,
        // so a padded name that arrives anyway is someone else's deliberate
        // call and travels byte-for-byte. Inner spaces, Unicode and dotfile
        // names pass untouched as well.
        for legal in [
            "dir",
            "my dir",
            "数据 夹",
            ".hidden",
            "  padded  ",
            " dir",
            "dir ",
            "100%load",
        ] {
            assert_eq!(
                validate_panel_mkdir_name(legal).unwrap(),
                legal,
                "name={legal:?} must pass untouched"
            );
        }
    }

    #[test]
    fn panel_mkdir_join_composes_base_and_name_without_normalization() {
        // The join mirrors the renderer's `_childPath`: "/" (and an absent
        // base) carries no prefix, everything else is a verbatim
        // base + "/" + name. No lexical folding — a base already ending in
        // "/" keeps its double slash and the server reads it as-is.
        assert_eq!(sftp_child_path("/srv/app", "x"), "/srv/app/x");
        assert_eq!(sftp_child_path("/", "early"), "/early");
        assert_eq!(sftp_child_path("", "early"), "/early");
        assert_eq!(
            sftp_child_path("/srv/app", "  padded  "),
            "/srv/app/  padded  "
        );
        assert_eq!(
            sftp_child_path("/srv/my app", "数据 夹"),
            "/srv/my app/数据 夹"
        );
        assert_eq!(sftp_child_path("/srv/app/", "x"), "/srv/app//x");
    }

    #[tokio::test]
    async fn panel_mkdir_binds_validated_names_to_the_base_through_the_protocol() {
        // The full command seam minus the Tauri state: validate the typed
        // name, join the base, run the op — then assert the REAL protocol
        // path the server received. Spaces (leading, trailing) are asserted
        // at the protocol layer because Windows FS normalization strips
        // trailing spaces from on-disk names, so the disk alone cannot
        // witness byte-exactness. Blank names never reach this loop: the
        // renderer trims them away, and the backend refuses them outright.
        let dir = config_test_dir("sftp-panel-mkdir-bind");
        let (session, failures) = test_sftp_session(dir.clone()).await;
        let sftp: Arc<russh_sftp::client::SftpSession> = Arc::new(session);
        std::fs::create_dir_all(dir.join("srv/app")).unwrap();
        let base = "srv/app";
        for name in ["dir", "  padded  ", "数据 夹", ".hidden"] {
            let validated = validate_panel_mkdir_name(name)
                .unwrap_or_else(|_| panic!("legal name {name:?} refused"));
            assert_eq!(validated, name, "validation never rewrites the name");
            panel_mkdir_op(sftp.clone(), sftp_child_path(base, &validated))
                .await
                .unwrap_or_else(|e| panic!("mkdir {name:?} failed: {}", e.message));
            assert_eq!(
                failures.mkdir_calls().last(),
                Some(&format!("{base}/{name}")),
                "the protocol carried the composed path byte-for-byte"
            );
        }
        // Blank names are refused before any op — nothing more hits the wire
        // than the four validated targets above.
        let wire_calls = failures.mkdir_calls().len();
        for blank in ["", "   ", " ", " \t "] {
            assert!(
                validate_panel_mkdir_name(blank).is_err(),
                "blank name {blank:?} must be refused"
            );
        }
        assert_eq!(
            failures.mkdir_calls().len(),
            wire_calls,
            "a refused blank never reaches the protocol"
        );
        // The op really executes server-side (trailing-space-free witnesses).
        assert!(dir.join("srv/app/dir").is_dir());
        assert!(dir.join("srv/app/数据 夹").is_dir());
        assert!(dir.join("srv/app/.hidden").is_dir());
        // Nothing was created outside the base — an escape cannot even be
        // EXPRESSED through this contract (see the dotdot control below for
        // what a forwarded ".." would do at the protocol layer).
        assert!(!dir.join("srv/..anything").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn panel_mkdir_dotdot_would_escape_at_the_protocol_layer() {
        // Control documenting WHY the command refuses ".." components: a
        // server resolves them, and a forwarded "base/../x" lands OUTSIDE
        // the base the user is looking at (one bare MKDIR, no recursion).
        let dir = config_test_dir("sftp-panel-mkdir-escape");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        std::fs::create_dir(dir.join("base")).unwrap();
        sftp.create_dir("base/../escaped").await.unwrap();
        assert!(
            dir.join("escaped").exists(),
            "the forwarded path escapes the base"
        );
        assert!(
            !dir.join("base/escaped").exists(),
            "nothing was created inside the base"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panel_root_alias_judges_the_final_lexical_target() {
        // Climb-out-and-return paths resolve to ordinary entries: an extra
        // ".." at the root clamps there and the segments after it still
        // count, so these are NOT the root directory itself.
        for entry in [
            "../f",
            "../../f",
            "a/../../b",
            "/a/../../f",
            "/a/../../../f",
        ] {
            assert!(
                !is_root_alias(entry),
                "entry={entry} is a normal mutation target"
            );
        }
        // The root directory itself, in its many lexical spellings —
        // including climb-outs that never come back down.
        for alias in [
            "/", "//", "///", "/.", "/..", "/a/..", "/a/./..", "/../..", "/./..",
        ] {
            assert!(
                is_root_alias(alias),
                "alias={alias} resolves to the root itself"
            );
        }
        // The previously refused shapes stay usable end to end: they pass
        // the validators verbatim and the same-directory rule still holds.
        assert_eq!(validate_panel_remove("../f").unwrap(), "../f");
        assert_eq!(validate_panel_remove("/a/../../f").unwrap(), "/a/../../f");
        let (old, new) = validate_panel_rename("../f", "../g").unwrap();
        assert_eq!((old.as_str(), new.as_str()), ("../f", "../g"));
        let (old, new) = validate_panel_rename("/a/../../f", "/a/../../g").unwrap();
        assert_eq!((old.as_str(), new.as_str()), ("/a/../../f", "/a/../../g"));
        assert!(
            validate_panel_rename("../f", "/x/g").is_err(),
            "cross-directory pairs stay refused"
        );
    }

    #[tokio::test]
    async fn panel_rename_of_space_named_files_never_touches_the_neighbor() {
        // `a.txt` and ` a.txt` coexist; renaming one must leave the other
        // byte-identical (a trimming client would conflate them).
        let dir = config_test_dir("sftp-panel-space-names");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        write_remote_file(&sftp, "a.txt", b"plain").await;
        write_remote_file(&sftp, " a.txt", b"spaced").await;
        sftp.rename("a.txt", "a .txt").await.unwrap();
        assert_eq!(std::fs::read(dir.join("a .txt")).unwrap(), b"plain");
        assert_eq!(std::fs::read(dir.join(" a.txt")).unwrap(), b"spaced");
        assert!(!dir.join("a.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_init_cancelled_before_file_access_leaves_no_temp() {
        let dir = config_test_dir("sftp-init-cancelled");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        let cancelled = std::sync::atomic::AtomicBool::new(true);
        let result = prepare_upload(
            &sftp,
            dir.join("missing-source.txt").to_str().unwrap(),
            "dest.txt",
            31,
            &cancelled,
        )
        .await;
        let error = match result {
            Ok(_) => panic!("cancelled init must not access either file"),
            Err(error) => error,
        };
        assert_eq!(error.message, "Transfer cancelled");
        assert!(!dir.join("dest.txt.zterm-tmp-31").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_init_failure_removes_the_remote_temp() {
        // The open reply is lost after the server already created the temp
        // file (a link dropping mid-init): prepare_upload must run the same
        // best-effort temp removal as the transfer loop's error path, so the
        // server is never left with an orphaned empty `.zterm-tmp-<id>`.
        let dir = config_test_dir("sftp-init-cleanup");
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        let local = dir.join("local.bin");
        std::fs::write(&local, b"data").unwrap();
        failures.fail_opens_for("dest.txt.zterm-tmp-7");
        let err = match prepare_upload(
            &sftp,
            local.to_str().unwrap(),
            "dest.txt",
            7,
            &std::sync::atomic::AtomicBool::new(false),
        )
        .await
        {
            Ok(_) => panic!("the injected open failure must fail init"),
            Err(e) => e,
        };
        assert!(
            err.message.starts_with("open:"),
            "unexpected error: {}",
            err.message
        );
        assert!(
            !dir.join("dest.txt.zterm-tmp-7").exists(),
            "init failure must not orphan the remote temp file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_init_rejects_a_directory_without_touching_the_remote() {
        // The directory rejection happens before the temp name is even
        // computed: no remote temp is created and nothing is removed.
        let dir = config_test_dir("sftp-init-dir");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        let local_dir = dir.join("srcdir");
        std::fs::create_dir(&local_dir).unwrap();
        let err = match prepare_upload(
            &sftp,
            local_dir.to_str().unwrap(),
            "dest.txt",
            3,
            &std::sync::atomic::AtomicBool::new(false),
        )
        .await
        {
            Ok(_) => panic!("a directory source must fail init"),
            Err(e) => e,
        };
        assert!(
            err.message.contains("上传文件夹"),
            "unexpected error: {}",
            err.message
        );
        assert!(
            !err.channel_dead,
            "a local validation failure is not a dead channel"
        );
        assert!(!dir.join("dest.txt.zterm-tmp-3").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ── Mid-session SFTP channel death (4a) ──

    /// An SFTP session whose channel is already dead (closed here, which is
    /// how a server-killed channel surfaces to the client): every op fails
    /// at the transport level — the mid-session-death shape (a server
    /// restarting its SFTP subsystem kills the channel without closing the
    /// SSH session).
    async fn dead_sftp_session(root: PathBuf) -> russh_sftp::client::SftpSession {
        let (session, _failures) = test_sftp_session(root).await;
        session.close().await.unwrap();
        // Bound the dead-channel wait (the request timeout defaults to 10s).
        session.set_timeout(1);
        // Yield briefly before probing so the background writer exits and closes
        // `tx`, avoiding a 1s Error::Timeout on the first probe.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let mut closed = false;
        for _ in 0..50 {
            match session.symlink_metadata(".").await {
                Err(ref e) if crate::sftp_panel_ops::sftp_request_provably_unsent(e) => {
                    closed = true;
                    break;
                }
                _ => tokio::time::sleep(std::time::Duration::from_millis(2)).await,
            }
        }
        assert!(closed, "dead_sftp_session did not close cleanly");
        session
    }

    #[test]
    fn sftp_channel_death_classification() {
        use crate::sftp_panel_ops::sftp_channel_died;
        use russh_sftp::client::error::Error;
        // A Status or Limited reply proves the server answered on this
        // channel: alive, never rebuilt.
        let status = russh_sftp::protocol::Status {
            id: 0,
            status_code: russh_sftp::protocol::StatusCode::NoSuchFile,
            error_message: "no such file".to_string(),
            language_tag: String::new(),
        };
        assert!(!sftp_channel_died(&Error::Status(status)));
        assert!(!sftp_channel_died(&Error::Limited(
            "read limit reached".into()
        )));
        // An unexpected packet still proves a packet ARRIVED on this channel:
        // alive, never rebuilt.
        assert!(!sftp_channel_died(&Error::UnexpectedPacket));
        // Transport-level failures: the channel is dead.
        assert!(sftp_channel_died(&Error::Timeout));
        assert!(sftp_channel_died(&Error::IO("broken pipe".into())));
        assert!(sftp_channel_died(&Error::UnexpectedBehavior(
            "session closed".into()
        )));
    }

    #[test]
    fn transfer_registration_rejects_replacement_sessions_and_duplicate_ids() {
        let original = Arc::new(Mutex::new(HashMap::new()));
        let replacement = Arc::new(Mutex::new(HashMap::new()));
        let registration = TransferRegistration::new(original.clone(), "1".to_string()).unwrap();
        assert!(registration.check_registry(&original).is_ok());
        assert!(registration.check_registry(&replacement).is_err());
        assert!(TransferRegistration::new(original.clone(), "1".to_string()).is_err());
        assert!(!cancel_registered_transfer(&original, "missing"));
        assert!(cancel_registered_transfer(&original, "1"));
        assert_eq!(registration.check().unwrap_err(), "Transfer cancelled");
    }

    #[test]
    fn transfer_registration_cleanup_removes_only_its_owned_entry() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let registration = TransferRegistration::new(registry.clone(), "1".to_string()).unwrap();
        let successor = Arc::new(CancelSignal::new());
        registry.lock().insert("1".to_string(), successor.clone());
        drop(registration);
        assert!(registry
            .lock()
            .get("1")
            .is_some_and(|flag| Arc::ptr_eq(flag, &successor)));
        registry.lock().remove("1");
        drop(TransferRegistration::new(registry.clone(), "2".to_string()).unwrap());
        assert!(registry.lock().is_empty());
    }

    #[tokio::test]
    async fn transfer_registration_cancellation_during_channel_prepare_prevents_file_init() {
        for direction in ["upload", "download"] {
            let registry = Arc::new(Mutex::new(HashMap::new()));
            let (started_tx, started_rx) = oneshot::channel();
            let (resume_tx, resume_rx) = oneshot::channel();
            let file_init = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let registry2 = registry.clone();
            let file_init2 = file_init.clone();
            let task = tokio::spawn(async move {
                let (_, registration) =
                    register_and_prepare_transfer(registry2, direction.to_string(), async {
                        let _ = started_tx.send(());
                        let _ = resume_rx.await;
                        Ok(())
                    })
                    .await?;
                file_init2.store(true, std::sync::atomic::Ordering::Relaxed);
                drop(registration);
                Ok::<(), String>(())
            });
            started_rx.await.unwrap();
            assert!(cancel_registered_transfer(&registry, direction));
            let _ = resume_tx.send(());
            assert_eq!(task.await.unwrap().unwrap_err(), "Transfer cancelled");
            assert!(!file_init.load(std::sync::atomic::Ordering::Relaxed));
            assert!(registry.lock().is_empty());
        }
    }

    #[tokio::test]
    async fn transfer_registration_cancel_keeps_channel_preparation_alive_until_cleanup() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let (started_tx, started_rx) = oneshot::channel();
        let (resume_tx, resume_rx) = oneshot::channel();
        let cleanup_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cleanup2 = cleanup_finished.clone();
        let registry2 = registry.clone();
        let mut task = tokio::spawn(async move {
            register_and_prepare_transfer(registry2, "pending-channel".to_string(), async {
                let _ = started_tx.send(());
                let _ = resume_rx.await;
                // Models the bounded channel-setup path sending its explicit
                // close before returning. Dropping this future skips that close.
                cleanup2.store(true, std::sync::atomic::Ordering::Relaxed);
                Ok(())
            })
            .await
        });
        started_rx.await.unwrap();
        assert!(cancel_registered_transfer(&registry, "pending-channel"));
        assert!(
            tokio::time::timeout(CANCEL_POLL_INTERVAL * 2, &mut task)
                .await
                .is_err(),
            "cancellation must retain the channel preparation future until cleanup"
        );
        assert!(registry.lock().contains_key("pending-channel"));
        let _ = resume_tx.send(());
        assert_eq!(task.await.unwrap().unwrap_err(), "Transfer cancelled");
        assert!(cleanup_finished.load(std::sync::atomic::Ordering::Relaxed));
        assert!(registry.lock().is_empty());
    }

    #[tokio::test]
    async fn transfer_registration_failed_prepare_cleans_up_and_cancelled_rebuild_never_starts() {
        let registry = Arc::new(Mutex::new(HashMap::new()));
        let result = register_and_prepare_transfer(registry.clone(), "1".to_string(), async {
            Err::<(), _>("channel failed".to_string())
        })
        .await;
        assert_eq!(result.unwrap_err(), "channel failed");
        assert!(registry.lock().is_empty());

        let (_, registration) =
            register_and_prepare_transfer(registry.clone(), "2".to_string(), async { Ok(()) })
                .await
                .unwrap();
        assert!(cancel_registered_transfer(&registry, "2"));
        let mut polled = false;
        let result = registration
            .prepare(async {
                polled = true;
                Ok(())
            })
            .await;
        assert_eq!(result.unwrap_err(), "Transfer cancelled");
        assert!(!polled);
        drop(registration);
        assert!(registry.lock().is_empty());
    }

    #[tokio::test]
    async fn sftp_op_rebuilds_a_dead_channel_and_retries_once() {
        let dir = config_test_dir("sftp-mid-session-rebuild");
        std::fs::write(dir.join("f.txt"), b"x").unwrap();
        let dead = Arc::new(dead_sftp_session(dir.clone()).await);
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let evict = {
            let evicted = evicted.clone();
            move |_dead: &Arc<russh_sftp::client::SftpSession>| {
                evicted.store(true, std::sync::atomic::Ordering::Relaxed)
            }
        };
        let reopen = {
            let reopens = reopens.clone();
            let root = dir.clone();
            move || {
                let reopens = reopens.clone();
                let root = root.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let (s, _failures) = test_sftp_session(root).await;
                    Ok::<_, String>(Arc::new(s))
                }
            }
        };
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "lstat",
            dead,
            evict,
            reopen,
            |sftp| async move {
                sftp.symlink_metadata("f.txt")
                    .await
                    .map_err(SftpOpFailure::sftp)
            },
        )
        .await;
        match outcome {
            SftpOpOutcome::Done(md, rebuilt) => {
                assert!(rebuilt, "the dead channel must be rebuilt");
                assert!(!md.is_dir(), "the retried op read the real entry");
            }
            _ => panic!("the retried op must succeed on the rebuilt channel"),
        }
        assert!(
            evicted.load(std::sync::atomic::Ordering::Relaxed),
            "the dead channel is evicted"
        );
        assert_eq!(
            reopens.load(std::sync::atomic::Ordering::Relaxed),
            1,
            "exactly one rebuild"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_op_status_failure_never_rebuilds() {
        // A server-side refusal (here: lstat of a missing path) is a Status
        // reply — the channel demonstrably answered, so nothing is rebuilt.
        let dir = config_test_dir("sftp-status-no-rebuild");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let reopen = {
            let reopens = reopens.clone();
            move || {
                let reopens = reopens.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err("must not be called".to_string())
                }
            }
        };
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "lstat",
            Arc::new(sftp),
            |_dead| panic!("a Status failure must not evict the channel"),
            reopen,
            |s| async move {
                s.symlink_metadata("missing.txt")
                    .await
                    .map_err(SftpOpFailure::sftp)
            },
        )
        .await;
        match outcome {
            SftpOpOutcome::Failed(m) => assert!(!m.is_empty()),
            _ => panic!("a Status failure surfaces as the op error"),
        }
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_op_reports_no_channel_when_the_rebuild_fails() {
        let dir = config_test_dir("sftp-rebuild-fails");
        let dead = Arc::new(dead_sftp_session(dir.clone()).await);
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "lstat",
            dead,
            |_dead| {},
            || async { Err("SFTP subsystem not enabled on the server".to_string()) },
            |sftp| async move {
                sftp.symlink_metadata(".")
                    .await
                    .map_err(SftpOpFailure::sftp)
            },
        )
        .await;
        match outcome {
            SftpOpOutcome::NoChannel(m) => assert!(m.contains("subsystem")),
            _ => panic!("a failed rebuild surfaces as NoChannel"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // open_url validation matrix (pure; no OS side effects).
    #[test]
    fn validate_open_url_accepts_realistic_targets() {
        for raw in [
            "https://example.com",
            "https://example.com/path?q=1&r=2#frag",
            "http://192.168.1.1:8080/admin",
            "https://[2001:db8::1]:8443/x",
            "https://sub.domain.example:443/a%20b",
            "https://example.com/%2500", // double-encoded literal stays text
            "https://xn--nxasmq6b.example/", // punycode IDN
            "HTTP://EXAMPLE.COM",        // case-insensitive scheme
        ] {
            assert!(validate_open_url(raw).is_ok(), "should accept: {raw}");
        }
    }

    #[test]
    fn validate_open_url_rejects_bad_inputs() {
        let long = format!("https://example.com/{}", "a".repeat(4096));
        for (raw, prefix) in [
            ("", "invalidUrl"),
            ("   ", "invalidUrl"),
            ("not-a-url", "invalidUrl"),
            ("ftp://example.com/file", "blockedProtocol"),
            ("file:///C:/Windows/System32", "blockedProtocol"),
            ("javascript:alert(1)", "blockedProtocol"),
            ("mailto:a@example.com", "blockedProtocol"),
            ("https://user:pass@example.com/", "invalidUrl"), // userinfo
            ("https://user@example.com/", "invalidUrl"),
            ("https://", "invalidUrl"),                    // empty host
            ("https://exa\nmple.com/", "invalidUrl"),      // raw control
            ("https://example.com/%00", "invalidUrl"),     // encoded NUL
            ("https://example.com/a%0Ad", "invalidUrl"),   // encoded LF
            ("https://example.com/?q=%0d", "invalidUrl"),  // encoded CR (lowercase hex)
            ("https://example.com/#x%7Fy", "invalidUrl"),  // encoded DEL
            ("https://example.com/%1B[2J", "invalidUrl"),  // encoded ESC
            ("https://example.com/%08", "invalidUrl"),     // encoded BS
            ("https://example.com/\u{7f}", "invalidUrl"),  // raw DEL
            ("https://example.com:99999/x", "invalidUrl"), // bad port
            ("//example.com/x", "invalidUrl"),             // protocol-relative
            (long.as_str(), "invalidUrl"),                 // >4096 chars
        ] {
            let err = validate_open_url(raw).expect_err(&format!("should reject: {raw:?}"));
            assert!(
                err.starts_with(prefix),
                "{raw:?} → {err}, want prefix {prefix}"
            );
        }
    }

    #[test]
    fn validate_open_url_normalizes_for_shell() {
        // The value handed to ShellExecuteW is the normalized form.
        let url = validate_open_url("https://EXAMPLE.com:443/a b?x=1").unwrap();
        assert_eq!(url.as_str(), "https://example.com/a%20b?x=1");
    }

    // open_url seam: rejected targets must never reach the dispatcher, and an
    // accepted target is dispatched exactly once with the normalized URL.
    #[test]
    fn open_url_dispatch_seam() {
        use std::cell::RefCell;
        let calls: RefCell<Vec<String>> = RefCell::new(Vec::new());
        let recorder = |target: &str| -> Result<(), String> {
            calls.borrow_mut().push(target.to_string());
            Ok(())
        };
        assert!(validate_then_dispatch("https://EXAMPLE.com:443/a b?x=1", recorder).is_ok());
        assert!(validate_then_dispatch("javascript:alert(1)", recorder).is_err());
        assert!(validate_then_dispatch("https://example.com/%00", recorder).is_err());
        assert_eq!(calls.borrow().as_slice(), ["https://example.com/a%20b?x=1"]);
    }

    fn script(expect: &str, send: &str) -> LoginScript {
        LoginScript::new(expect.into(), send.into(), false, false)
    }

    // Test helper: build an Electron OSCrypt blob (version header + nonce(12) + AES-GCM ciphertext)
    fn build_oscrypt_blob(version: &[u8], key: &[u8], plaintext: &str) -> Vec<u8> {
        use aes_gcm::aead::{Aead, KeyInit};
        let nonce = [3u8; 12];
        let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).unwrap();
        let ct = cipher
            .encrypt(aes_gcm::Nonce::from_slice(&nonce), plaintext.as_bytes())
            .unwrap();
        let mut blob = version.to_vec();
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&ct);
        blob
    }

    #[test]
    fn feed_login_scripts_contains_match_consumes_script() {
        let mut scripts = vec![script("Password:", "secret")];
        let sends = feed_login_scripts("Password: ", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(scripts.is_empty(), "matched script must be consumed");
    }

    #[test]
    fn feed_login_scripts_regex_match() {
        let mut scripts = vec![LoginScript::new(
            r"(\[sudo\] )?password.*".into(),
            "pw".into(),
            true,
            false,
        )];
        let sends = feed_login_scripts("[sudo] password for user:", &mut scripts);
        assert_eq!(sends, vec!["pw\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn feed_login_scripts_invalid_regex_is_no_match() {
        let mut scripts = vec![LoginScript::new(
            "([unclosed".into(),
            "x".into(),
            true,
            false,
        )];
        // An invalid regex counts as no match: no panic; a non-optional script stays for later output
        let sends = feed_login_scripts("anything", &mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 1);
    }

    #[test]
    fn feed_login_scripts_optional_miss_is_kept() {
        // Optional = "answer only if the prompt appears": a single miss must
        // NOT discard the step — SSH banner/MOTD chunking is arbitrary, so the
        // prompt may arrive in any later chunk.
        let mut scripts = vec![LoginScript::new(
            "NotPresent".into(),
            "x".into(),
            false,
            true,
        )];
        let sends = feed_login_scripts("Hello world", &mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 1, "optional script must survive a miss");
        // When its prompt finally appears, the optional step answers it.
        let sends = feed_login_scripts("NotPresent", &mut scripts);
        assert_eq!(sends, vec!["x\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn feed_login_scripts_later_required_match_drops_earlier_optional() {
        // The scan looks past an unmatched optional; when a later required step
        // matches, the skipped optional is dropped with it (its prompt can no
        // longer appear once a later prompt was answered).
        let mut scripts = vec![
            LoginScript::new("yes/no".into(), "yes".into(), false, true),
            script("Password:", "secret"),
        ];
        let sends = feed_login_scripts("Password:", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(
            scripts.is_empty(),
            "matched step and skipped optional must both go"
        );
    }

    #[test]
    fn feed_login_scripts_required_miss_kept_for_later_output() {
        let mut scripts = vec![script("Password:", "secret")];
        let sends = feed_login_scripts("Hello", &mut scripts);
        assert!(sends.is_empty());
        // Non-optional miss: keep the script and retry on the next output
        assert_eq!(scripts.len(), 1);
        let sends = feed_login_scripts("Password:", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn feed_login_scripts_fires_unconditional_step_once_due() {
        // An empty-expect step behind a conditional one fires right after that
        // conditional matched (e.g. "Password: -> password" then "-> df -h"):
        // previously the feed stage skipped it and it was never sent at all.
        let mut scripts = vec![script("Password:", "secret"), script("", "df -h")];
        let sends = feed_login_scripts("Password:", &mut scripts);
        assert_eq!(sends, vec!["secret\n", "df -h\n"]);
        assert!(
            scripts.is_empty(),
            "due unconditional step must be consumed"
        );
    }

    #[test]
    fn feed_login_scripts_unconditional_waits_for_preceding_conditional() {
        // While a preceding conditional step has not matched, the unconditional
        // step behind it is not due yet and stays queued.
        let mut scripts = vec![script("Password:", "secret"), script("", "df -h")];
        let sends = feed_login_scripts("Hello", &mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 2);
    }

    #[test]
    fn execute_unconditional_consumes_leading_empty_expects() {
        let mut scripts = vec![script("", "a"), script("", "b"), script("Password:", "c")];
        let sends = execute_unconditional(&mut scripts);
        assert_eq!(sends, vec!["a\n", "b\n"]);
        assert_eq!(scripts.len(), 1);
        assert_eq!(scripts[0].expect, "Password:");
    }

    #[test]
    fn execute_unconditional_no_op_when_no_leading_empty() {
        let mut scripts = vec![script("Password:", "c")];
        let sends = execute_unconditional(&mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 1);
    }

    #[test]
    fn windowed_feed_matches_prompt_split_across_chunks() {
        // A prompt split across two SSH Data blocks never matches a per-chunk
        // scan; the joined tail window must still answer it.
        let mut scripts = vec![script("Password:", "secret")];
        let mut window = String::new();
        assert!(
            feed_login_scripts_windowed(&mut window, "Welcome!\r\nPass", &mut scripts).is_empty()
        );
        let sends = feed_login_scripts_windowed(&mut window, "word: ", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_matches_split_across_three_chunks_despite_filler() {
        // Long filler in between proves the window is trimmed yet retains
        // enough tail: the split pattern still matches across three chunks.
        let mut scripts = vec![script("END:", "ok")];
        let mut window = String::new();
        assert!(
            feed_login_scripts_windowed(&mut window, &"x".repeat(500), &mut scripts).is_empty()
        );
        assert!(feed_login_scripts_windowed(&mut window, "EN", &mut scripts).is_empty());
        let sends = feed_login_scripts_windowed(&mut window, "D:", &mut scripts);
        assert_eq!(sends, vec!["ok\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_consumes_matched_text_no_refire() {
        // After a match the buffer is consumed: the same text arriving later
        // must not fire again (the step is gone and the window was drained).
        let mut scripts = vec![script("abc", "x")];
        let mut window = String::new();
        let sends = feed_login_scripts_windowed(&mut window, "zzabc", &mut scripts);
        assert_eq!(sends, vec!["x\n"]);
        let sends = feed_login_scripts_windowed(&mut window, "abc", &mut scripts);
        assert!(sends.is_empty());
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_keeps_chunk_start_semantics_for_anchored_regex() {
        // The chunk alone is still fed first: a ^-anchored regex keeps
        // matching at the chunk start exactly as before windowing.
        let mut scripts = vec![LoginScript::new(
            "^Password:".into(),
            "pw".into(),
            true,
            false,
        )];
        let mut window = String::new();
        let sends = feed_login_scripts_windowed(&mut window, "Password: ", &mut scripts);
        assert_eq!(sends, vec!["pw\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_multibyte_expect_split_across_chunks() {
        // The window trim must never split a UTF-8 character: a multibyte
        // prompt split across chunks still matches.
        let mut scripts = vec![script("密码:", "x")];
        let mut window = String::new();
        assert!(feed_login_scripts_windowed(&mut window, "提示: 密", &mut scripts).is_empty());
        let sends = feed_login_scripts_windowed(&mut window, "码: ", &mut scripts);
        assert_eq!(sends, vec!["x\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn retire_login_scripts_reports_required_and_clears_all() {
        let mut scripts = vec![
            LoginScript::new("maybe".into(), "y".into(), false, true),
            script("Password:", "secret"),
        ];
        let missed = retire_login_scripts(&mut scripts).expect("queue was not empty");
        assert_eq!(
            missed,
            vec!["Password:"],
            "only required steps are reported"
        );
        assert!(scripts.is_empty(), "optional leftovers are retired too");
    }

    #[test]
    fn retire_login_scripts_optional_only_is_silent() {
        let mut scripts = vec![LoginScript::new("maybe".into(), "y".into(), false, true)];
        let missed = retire_login_scripts(&mut scripts).expect("queue was not empty");
        assert!(missed.is_empty(), "no required step: nothing to report");
        assert!(scripts.is_empty());
    }

    #[test]
    fn retire_login_scripts_empty_queue_is_noop() {
        let mut scripts: Vec<LoginScript> = vec![];
        assert!(retire_login_scripts(&mut scripts).is_none());
    }

    #[test]
    fn ssh_port_validation_rejects_out_of_range_values() {
        // Regression: `as u16` silently truncated 70000 to 4464, connecting to
        // the wrong port and reporting errors against it.
        assert_eq!(parse_ssh_port(&json!({ "port": 22 })).unwrap(), 22);
        assert_eq!(parse_ssh_port(&json!({ "port": 65535 })).unwrap(), 65535);
        // Missing / zero keeps the original message.
        assert_eq!(
            parse_ssh_port(&json!({})).unwrap_err(),
            "ssh-connect: missing or invalid port"
        );
        assert_eq!(
            parse_ssh_port(&json!({ "port": 0 })).unwrap_err(),
            "ssh-connect: missing or invalid port"
        );
        // Out of range: rejected, and the message names the user's own value.
        let err = parse_ssh_port(&json!({ "port": 70000 })).unwrap_err();
        assert!(
            err.contains("70000"),
            "error must name the input port: {err}"
        );
        let err = parse_ssh_port(&json!({ "port": 65536 })).unwrap_err();
        assert!(
            err.contains("65536"),
            "error must name the input port: {err}"
        );
    }

    #[test]
    fn passwd_login_shell_picks_last_field() {
        // Field layout of an /etc/passwd entry: name:passwd:uid:gid:gecos:home:shell.
        let passwd = "alice:x:1000:1000:Alice:/home/alice:/bin/zsh\n";
        assert_eq!(
            passwd_login_shell(passwd, "alice").as_deref(),
            Some("/bin/zsh")
        );
        assert_eq!(passwd_login_shell(passwd, "nobody"), None);
    }

    #[test]
    fn base64_decode_invalid_input_no_panic() {
        // Invalid characters are skipped and '=' truncates; must not panic
        assert!(base64_decode_raw("!!!").is_empty());
        assert!(base64_decode_raw("").is_empty());
        assert_eq!(base64_decode_raw("YWJj"), b"abc");
        assert_eq!(base64_decode_raw("YWJj=="), b"abc");
    }

    #[test]
    fn dpapi_encrypt_decrypt_roundtrip() {
        // DPAPI is bound to the local user session; encrypt/decrypt run in the same context, so the roundtrip is side-effect free
        let plain = "secret-密码-🔑";
        let enc = dpapi_encrypt(plain).expect("dpapi encrypt");
        let dec = dpapi_decrypt(&enc).expect("dpapi decrypt");
        assert_eq!(String::from_utf8(dec).unwrap(), plain);
    }

    #[test]
    fn window_state_roundtrip() {
        let state = WindowState {
            x: -50,
            y: 120,
            width: 900,
            height: 700,
            maximized: true,
        };
        let mut cfg = json!({});
        cfg["window"] = window_state_to_config(&state);
        let parsed = window_state_from_config(&cfg).expect("parse");
        assert_eq!(parsed.x, -50);
        assert_eq!(parsed.y, 120);
        assert_eq!(parsed.width, 900);
        assert_eq!(parsed.height, 700);
        assert!(parsed.maximized);
    }

    #[test]
    fn window_state_missing_field_returns_none() {
        assert!(window_state_from_config(&json!({})).is_none());
        // window exists but fields are missing
        assert!(window_state_from_config(&json!({"window": {"x": 1}})).is_none());
        // Wrong field types (strings instead of numbers)
        assert!(window_state_from_config(
            &json!({"window": {"x": "a", "y": 2, "width": 3, "height": 4}})
        )
        .is_none());
        // missing maximized → defaults to false
        let s =
            window_state_from_config(&json!({"window": {"x": 1, "y": 2, "width": 3, "height": 4}}))
                .unwrap();
        assert!(!s.maximized);
    }

    #[test]
    fn pty_flush_interval_pure_branches() {
        // Env parsing is isolated in pty_flush_interval_from so the matrix is
        // testable without mutating process-global env (cargo test is parallel).
        assert_eq!(pty_flush_interval_from(None, false), PTY_FLUSH_INTERVAL_MS);
        assert_eq!(
            pty_flush_interval_from(None, true),
            PTY_LOOSE_FLUSH_WINDOW_MS
        );
        // Explicit value always wins over the loose toggle, clamped at max.
        assert_eq!(pty_flush_interval_from(Some("56"), true), 56);
        assert_eq!(
            pty_flush_interval_from(Some("999999"), false),
            PTY_MAX_FLUSH_WINDOW_MS
        );
        // Unparsable explicit value falls through to the toggle-based default.
        assert_eq!(
            pty_flush_interval_from(Some("abc"), false),
            PTY_FLUSH_INTERVAL_MS
        );
        assert_eq!(pty_flush_interval_from(Some("  80  "), true), 80);
    }

    #[test]
    fn pty_outbox_equal_sized_bursts_drain_without_later_input() {
        for interval in [4, 40, 80, 200] {
            assert_eq!(
                pty_flush_interval_from(Some(&interval.to_string()), false),
                interval
            );
            let mut outbox = b"first!".to_vec();
            assert_eq!(drain_pty_outbox(&mut outbox), b"first!");
            outbox.extend_from_slice(b"second");
            assert_eq!(drain_pty_outbox(&mut outbox), b"second");
            assert!(drain_pty_outbox(&mut outbox).is_empty());
        }
    }

    #[test]
    fn ssh_flush_interval_pure_branches() {
        assert_eq!(ssh_flush_interval_from(None), SSH_FLUSH_INTERVAL_MS);
        assert_eq!(ssh_flush_interval_from(Some("0")), 0);
        assert_eq!(ssh_flush_interval_from(Some("12")), 12);
        assert_eq!(
            ssh_flush_interval_from(Some("999999")),
            PTY_MAX_FLUSH_WINDOW_MS
        );
        assert_eq!(ssh_flush_interval_from(Some("bad")), SSH_FLUSH_INTERVAL_MS);
        assert_eq!(ssh_flush_interval_from(Some("  16  ")), 16);
    }

    #[test]
    fn ssh_outbox_coalesces_bounds_and_skips_empty() {
        let mut box4 = SshOutbox::new(4, 16);
        // Empty chunk (e.g. split multi-byte UTF-8 lead byte) neither emits nor arms.
        assert_eq!(box4.push("", false), SshOutboxAction::None);
        assert_eq!(box4.take(), None);

        // First chunk arms timer; subsequent small chunks coalesce without re-arming.
        assert_eq!(
            box4.push("abc", false),
            SshOutboxAction::ArmTimer(std::time::Duration::from_millis(4))
        );
        assert_eq!(box4.push("def", true), SshOutboxAction::None);
        assert_eq!(box4.take(), Some("abcdef".to_string()));
        assert_eq!(box4.take(), None);

        // Exceeding max_bytes flushes immediately so sustained floods never starve.
        assert_eq!(
            box4.push("01234567", false),
            SshOutboxAction::ArmTimer(std::time::Duration::from_millis(4))
        );
        assert_eq!(
            box4.push("89abcdef", true),
            SshOutboxAction::FlushNow("0123456789abcdef".to_string())
        );
        assert_eq!(box4.take(), None);

        // Zero flush window emits every non-empty chunk immediately without arming.
        let mut box0 = SshOutbox::new(0, 16);
        assert_eq!(box0.push("", false), SshOutboxAction::None);
        assert_eq!(
            box0.push("instant", false),
            SshOutboxAction::FlushNow("instant".to_string())
        );
        assert_eq!(box0.take(), None);
    }

    #[tokio::test]
    async fn ssh_outbox_select_coalesces_flushes_on_eof_and_never_spins_idle() {
        let (tx, mut rx) = mpsc::channel::<Option<&'static str>>(16);
        let first_flushed = Arc::new(tokio::sync::Notify::new());
        let first_flushed_sender = Arc::clone(&first_flushed);
        let mut outbox = SshOutbox::new(4, 10);
        let mut flush_sleep = PreciseSleep::new_disarmed();
        let mut flush_armed = false;
        let mut events: Vec<String> = Vec::new();

        tx.send(Some("a")).await.unwrap();
        tx.send(Some("b")).await.unwrap();
        tx.send(Some("c")).await.unwrap();
        // Wait for the first coalesced timer flush, dwell idle to prove the
        // disarmed sleep never re-fires, trigger a max_bytes FlushNow that must
        // disarm and cancel an active timer, then send a trailing chunk + EOF.
        let sender = tokio::spawn(async move {
            first_flushed_sender.notified().await;
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            tx.send(Some("1234")).await.unwrap();
            tx.send(Some("567890")).await.unwrap(); // hits max_bytes=10 -> FlushNow cancels timer
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            tx.send(Some("tail")).await.unwrap();
            tx.send(None).await.unwrap();
        });

        let mut timer_fires = 0usize;
        loop {
            tokio::select! {
                _ = &mut flush_sleep, if flush_armed => {
                    flush_armed = false;
                    flush_sleep.cancel();
                    timer_fires += 1;
                    if let Some(data) = outbox.take() {
                        events.push(format!("out:{data}"));
                    }
                    if timer_fires == 1 {
                        first_flushed.notify_one();
                    }
                }
                msg = rx.recv() => {
                    match msg {
                        Some(Some(chunk)) => {
                            match outbox.push(chunk, flush_armed) {
                                SshOutboxAction::None => {}
                                SshOutboxAction::ArmTimer(delay) => {
                                    flush_sleep.reset(std::time::Instant::now() + delay);
                                    flush_armed = true;
                                }
                                SshOutboxAction::FlushNow(data) => {
                                    flush_armed = false;
                                    flush_sleep.cancel();
                                    events.push(format!("out:{data}"));
                                }
                            }
                        }
                        Some(None) | None => {
                            flush_sleep.cancel();
                            if let Some(data) = outbox.take() {
                                events.push(format!("out:{data}"));
                            }
                            events.push("eof".to_string());
                            break;
                        }
                    }
                }
            }
        }
        sender.await.unwrap();
        assert_eq!(
            timer_fires, 1,
            "idle periods and max_bytes FlushNow must not re-fire flush_sleep"
        );
        assert_eq!(
            events,
            vec![
                "out:abc".to_string(),
                "out:1234567890".to_string(),
                "out:tail".to_string(),
                "eof".to_string()
            ]
        );
    }

    #[test]
    fn drain_utf8_ascii_passthrough() {
        let mut carry = Vec::new();
        let mut out = String::new();
        out.push_str(&drain_utf8(&mut carry, b"hello\r\n"));
        out.push_str(&drain_utf8(&mut carry, b"world"));
        assert!(carry.is_empty());
        assert_eq!(out, "hello\r\nworld");
    }

    #[test]
    fn drain_utf8_multibyte_split_across_chunks() {
        // "你好" = E4 BD A0 E5 A5 BD: split mid 3-byte sequence; no U+FFFD may appear
        let mut carry = Vec::new();
        let mut out = String::new();
        out.push_str(&drain_utf8(&mut carry, &[0xE4])); // first byte of "你"
        assert_eq!(out, "");
        assert_eq!(carry, vec![0xE4], "不完整序列必须留在 carry");
        out.push_str(&drain_utf8(&mut carry, &[0xBD, 0xA0, 0xE5])); // completes "你" + first byte of "好"
        assert_eq!(out, "你");
        assert_eq!(carry, vec![0xE5]);
        out.push_str(&drain_utf8(&mut carry, &[0xA5, 0xBD]));
        assert_eq!(out, "你好");
        assert!(carry.is_empty());
        assert!(!out.contains('\u{FFFD}'));
    }

    #[test]
    fn drain_utf8_emoji_split_across_chunks() {
        // 😀 = F0 9F 98 80 (4 bytes): split 3+1
        let mut carry = Vec::new();
        let mut out = String::new();
        out.push_str(&drain_utf8(&mut carry, &[0xF0, 0x9F, 0x98]));
        assert_eq!(out, "");
        out.push_str(&drain_utf8(&mut carry, &[0x80, b'x']));
        assert_eq!(out, "😀x");
        assert!(carry.is_empty());
    }

    #[test]
    fn drain_utf8_invalid_byte_replaced_and_continue() {
        // A truly invalid byte (0xFF) becomes U+FFFD; decoding continues after it
        let mut carry = Vec::new();
        let mut out = String::new();
        out.push_str(&drain_utf8(&mut carry, &[b'a', 0xFF, b'b']));
        assert_eq!(out, "a\u{FFFD}b");
        assert!(carry.is_empty());
        // Invalid byte at a chunk tail: replacement must not block later chunks
        out.push_str(&drain_utf8(&mut carry, &[0xFF]));
        assert_eq!(out, "a\u{FFFD}b\u{FFFD}");
        out.push_str(&drain_utf8(&mut carry, b"c"));
        assert_eq!(out, "a\u{FFFD}b\u{FFFD}c");
        assert!(carry.is_empty());
    }

    #[test]
    fn drain_utf8_empty_input() {
        let mut carry = vec![0xE4];
        let out = drain_utf8(&mut carry, b"");
        assert_eq!(out, "");
        assert_eq!(carry, vec![0xE4], "空输入不得动 carry");
    }

    #[test]
    fn parse_osc7_bash_rc_wrapper_format() {
        // bash rc wrapper: _zt_cwd() { printf '\033]7;file://%s%s\033\\' "$HOSTNAME" "${PWD//\%/%25}"; }
        // output = ESC]7;file://myserver/home/userESC\
        let out = format!("\x1b]7;file://myserver/home/user\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/home/user"));
        // root directory
        let out = format!("\x1b]7;file://myserver/\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/"));
        // path with spaces/special characters
        let out = format!("\x1b]7;file://srv/opt/my app/logs\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/opt/my app/logs"));
        // wrapper escapes each literal % to %25; parsing decodes it back
        let out = format!("\x1b]7;file://srv/data/v2%2520final\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/data/v2%20final"));
        // standard-encoded emitter: %XX escapes (space) are decoded
        let out = format!("\x1b]7;file://host/home/my%20dir\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/home/my dir"));
    }

    #[test]
    fn parse_osc7_with_bel_terminator() {
        // Some terminal/OSC implementations terminate with BEL
        let out = format!("\x1b]7;file://host/var/log\x07");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/var/log"));
    }

    #[test]
    fn parse_osc7_split_across_chunks() {
        // Sequence split across SSH data chunks: single-chunk matching must fail, the joined window must succeed
        let head = "\x1b]7;file://myserver/home/use";
        let tail = "r/project\x1b\\";
        assert_eq!(parse_osc7_cwd(head), None, "半截序列单独匹配必须失败");
        assert_eq!(parse_osc7_cwd(tail), None, "半截序列尾部单独匹配必须失败");
        let combined = format!("{head}{tail}");
        assert_eq!(
            parse_osc7_cwd(&combined).as_deref(),
            Some("/home/user/project")
        );
        // Also matches with plenty of preceding output (large-text scenario)
        let noisy = format!("ls output line\nanother\n{combined}");
        assert_eq!(
            parse_osc7_cwd(&noisy).as_deref(),
            Some("/home/user/project")
        );
    }

    #[test]
    fn latest_cwd_report_decodes_percent_encoded_osc7() {
        // Standard OSC 7 emitters (VTE/kitty/WezTerm shell integrations) send
        // an RFC 8089 file URI: spaces become %20 and CJK paths become UTF-8
        // %XX sequences. The tracked cwd must decode them, or every follow-cwd
        // SFTP operation targets the encoded string and misses the directory.
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://host/home/my%20dir\u{7}").as_deref(),
            Some("/home/my dir")
        );
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://host/home/user/%E4%B8%AD%E6%96%87\u{7}").as_deref(),
            Some("/home/user/中文")
        );
        // Unencoded third-party paths keep working verbatim (no %, no decoding).
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://srv/opt/my app/logs\u{7}").as_deref(),
            Some("/opt/my app/logs")
        );
        // A % not followed by two hex digits is a literal %, never decoded.
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://h/data/100%load\u{7}").as_deref(),
            Some("/data/100%load")
        );
    }

    #[test]
    fn osc7_wrapper_percent_escape_round_trips() {
        // The built-in _zt_cwd wrapper emits $PWD with each literal % escaped
        // to %25 (see cwd_wrapper_files), so a directory whose name really
        // contains %XX survives the parser's decoding: emit %25, decode back
        // to %. A raw %XX emitter is indistinguishable from an encoded one —
        // the same tradeoff percent_decode_loose already makes for OSC 1337.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]7;file://h/data/v2%2520final\u{7}").as_deref(),
            Some("/data/v2%20final")
        );
        // Spaces/UTF-8 stay verbatim in the wrapper output; decoding is a no-op.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]7;file://h/opt/my app/中文\u{7}").as_deref(),
            Some("/opt/my app/中文")
        );
    }

    #[test]
    fn wrapper_escapes_literal_percent_in_osc7_pwd() {
        // _zt_cwd must not print $PWD verbatim: latest_cwd_report decodes %XX,
        // so every literal % has to be emitted as %25 to round-trip. The %
        // must be backslash-escaped in the pattern: zsh anchors a substitution
        // pattern that begins with % to the END of the string, so the bare
        // ${PWD//%/%25} form only rewrites a trailing % in zsh and leaves a
        // mid-path %XX raw (then mis-decoded). Verified against bash 5.2 and
        // zsh 5.9; both shells accept ${PWD//\%/%25}.
        let (files, _) = cwd_wrapper_files("/bin/bash", "t", None).expect("bash wrapper");
        let rc = String::from_utf8_lossy(&files[0].1);
        assert!(
            rc.contains("\"${PWD//\\%/%25}\""),
            "bash rc must escape %: {rc}"
        );

        let (files, _) = cwd_wrapper_files("/bin/zsh", "t", None).expect("zsh wrapper");
        assert_eq!(files.len(), 1);
        let zshenv = files.iter().find(|(p, _)| p.ends_with("/.zshenv")).unwrap();
        let text = String::from_utf8_lossy(&zshenv.1);
        assert!(
            text.contains("\"${PWD//\\%/%25}\""),
            "zsh .zshenv must escape %: {text}"
        );
    }

    #[test]
    fn sanitize_colorfgbg_accepts_only_the_exact_whitelist() {
        // The two values the renderer legitimately sends (rxvt convention:
        // "fg;bg" palette indices for dark resp. light backgrounds).
        assert_eq!(sanitize_colorfgbg("15;0"), Some("15;0"));
        assert_eq!(sanitize_colorfgbg("0;15"), Some("0;15"));
        // Everything else is rejected — the value lands in the child process
        // environment, so partial matches, extra segments, empties and
        // trailing newlines must never slip through.
        assert_eq!(
            sanitize_colorfgbg("15;1"),
            None,
            "non-standard palette index"
        );
        assert_eq!(sanitize_colorfgbg(""), None, "empty value");
        assert_eq!(sanitize_colorfgbg("15;0;2"), None, "three-segment variant");
        assert_eq!(
            sanitize_colorfgbg("15;0\nfoo"),
            None,
            "trailing newline + payload"
        );
    }

    #[test]
    fn parse_1337_currentdir_fish_native() {
        // fish ≥3.x emits this natively at every prompt
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/root\u{7}"),
            Some("/root".to_string())
        );
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/tmp\u{1b}\\"),
            Some("/tmp".to_string())
        );
        // Path with spaces: fish prints it verbatim, unescaped
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/opt/my app/logs\u{7}"),
            Some("/opt/my app/logs".to_string())
        );
        // iTerm2 file:// variant: strip scheme+host
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=file://box.local/var/log\u{7}"),
            Some("/var/log".to_string())
        );
        // %XX-encoded variant: decode it
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/home/my%20dir\u{7}"),
            Some("/home/my dir".to_string())
        );
        // A bare % is not decoded (common in real paths)
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/data/100%load\u{7}"),
            Some("/data/100%load".to_string())
        );
        // Match amid noise
        assert_eq!(
            parse_1337_currentdir(&format!(
                "prompt ❯ some output\n\u{1b}]1337;CurrentDir=/srv\u{7}\nmore"
            )),
            Some("/srv".to_string())
        );
    }

    #[test]
    fn parse_1337_currentdir_no_match() {
        // No terminator (a cross-chunk sequence only matches after the upstream window join; a lone chunk must return None)
        assert_eq!(parse_1337_currentdir("\u{1b}]1337;CurrentDir=/root"), None);
        // Relative/empty paths are not accepted
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=relative\u{7}"),
            None
        );
        assert_eq!(parse_1337_currentdir("\u{1b}]1337;CurrentDir=\u{7}"), None);
        assert_eq!(parse_1337_currentdir("plain text"), None);
        assert_eq!(parse_1337_currentdir(""), None);
    }

    #[test]
    fn mixed_cwd_sequences_prefer_latest_position() {
        // The login wrapper's OSC 7 (/root) plus fish's per-prompt 1337 (/tmp):
        // with both in the window, the later-positioned 1337 must win (or_else short-circuiting would stick on the old value forever)
        let window = "\u{1b}]7;file://host/root\u{1b}\\\u{1b}]0;title\u{7}prompt\u{1b}]1337;CurrentDir=/tmp\u{7}";
        let osc7 = parse_osc7_cwd(window);
        let c1337 = parse_1337_currentdir(window);
        assert_eq!(osc7.as_deref(), Some("/root"));
        assert_eq!(c1337.as_deref(), Some("/tmp"));
        let pa = window.find("\u{1b}]7;file://").unwrap_or(0);
        let pb = window.find("\u{1b}]1337;CurrentDir=").unwrap_or(0);
        assert!(pb > pa, "1337 必须出现在更靠后的位置");
    }

    #[test]
    fn cwd_window_retained_osc7_reports_latest() {
        // Two prompts coalesced into one read (or an earlier report retained
        // across chunks): the rolling window holds BOTH complete OSC 7 reports.
        // The tracked cwd must be the LATEST one — first-match parsing returned
        // /old and the per-session dedup then suppressed the real /new change.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]7;file://h/old\u{7}user@h $ ").as_deref(),
            Some("/old")
        );
        assert_eq!(
            window_cwd_after(&mut w, "cd new\r\n\u{1b}]7;file://h/new\u{7}user@h $ ").as_deref(),
            Some("/new")
        );
    }

    #[test]
    fn cwd_window_retained_1337_reports_latest() {
        // Same shape under fish: two per-prompt 1337 CurrentDir reports retained.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]1337;CurrentDir=/old\u{7}❯ ").as_deref(),
            Some("/old")
        );
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]1337;CurrentDir=/new\u{7}❯ ").as_deref(),
            Some("/new")
        );
    }

    #[test]
    fn cwd_window_retained_mixed_reports_latest() {
        // The login wrapper's OSC 7 plus fish's per-prompt 1337, several
        // reports retained: the NEWEST sequence by position must win no matter
        // which protocol it belongs to.
        let w1 =
            "\u{1b}]1337;CurrentDir=/a\u{7}\u{1b}]7;file://h/b\u{7}\u{1b}]1337;CurrentDir=/c\u{7}";
        assert_eq!(
            window_cwd_after(&mut String::new(), w1).as_deref(),
            Some("/c")
        );
        let w2 = "\u{1b}]7;file://h/a\u{7}\u{1b}]1337;CurrentDir=/b\u{7}\u{1b}]7;file://h/c\u{7}";
        assert_eq!(
            window_cwd_after(&mut String::new(), w2).as_deref(),
            Some("/c")
        );
    }

    #[test]
    fn cwd_window_large_trailing_output_keeps_report() {
        // A complete report followed by >512 chars of command output inside one
        // big chunk: the tail trim must not discard the newest report before
        // parsing (the cd would go untracked for that whole prompt cycle).
        let mut w = String::new();
        let mut chunk = String::from("\u{1b}]7;file://h/new\u{7}");
        chunk.push_str(&"x".repeat(1100));
        assert_eq!(window_cwd_after(&mut w, &chunk).as_deref(), Some("/new"));
    }

    #[test]
    fn cwd_window_split_sequence_joins_across_chunks() {
        // Cross-chunk join preserved through the rolling window: neither half
        // matches alone, the joined window does.
        let mut w = String::new();
        assert_eq!(window_cwd_after(&mut w, "noise\u{1b}]7;file://h/ho"), None);
        assert_eq!(
            window_cwd_after(&mut w, "me/user\u{7}$ ").as_deref(),
            Some("/home/user")
        );
    }

    #[test]
    fn parse_osc7_no_match_returns_none() {
        assert_eq!(parse_osc7_cwd("plain text"), None);
        assert_eq!(parse_osc7_cwd("\x1b]7;file://host"), None, "无终止符不匹配");
        assert_eq!(parse_osc7_cwd(""), None);
    }

    fn expected_zsh_wrapper_exec(dir: &str) -> String {
        format!(
            "if [ -n \"${{ZDOTDIR:-}}\" ]; then exec env _ZT_ORIG_ZDOTDIR=\"$ZDOTDIR\" ZDOTDIR={dir} zsh -il; else exec env ZDOTDIR={dir} zsh -il; fi"
        )
    }

    #[test]
    fn zsh_wrapper_uses_single_file_zshenv_bootstrap() {
        // Zsh deploys only a single .zshenv file. It immediately unsets
        // ZDOTDIR and removes the temporary wrapper before any user startup
        // file runs, then registers _zt_cwd and COLORTERM under an interactive
        // guard and forwards ~/.zshenv so zsh reads .zprofile/.zshrc/.zlogin/
        // .zlogout natively from $HOME or the user's own ZDOTDIR.
        let (files, exec) = cwd_wrapper_files("/bin/zsh", "t", None).expect("zsh wrapper");
        assert_eq!(exec, expected_zsh_wrapper_exec("/tmp/.zterm-t/w"));
        let names: Vec<&str> = files
            .iter()
            .map(|(p, _)| p.rsplit('/').next().unwrap())
            .collect();
        assert_eq!(names, [".zshenv"]);
        let text = String::from_utf8_lossy(&files[0].1);
        assert!(
            !text.contains("rm -rf"),
            "recursive delete must be gone: {text}"
        );
        assert!(
            !text.contains("typeset +x"),
            "must unset ZDOTDIR rather than only unexporting it: {text}"
        );
        for forbidden in [".zprofile", ".zshrc", ".zlogin"] {
            assert!(
                !text.contains(forbidden),
                "single-file bootstrap must not reference {forbidden}: {text}"
            );
        }

        let unset_pos = text
            .find("[ \"$ZDOTDIR\" = \"/tmp/.zterm-t/w\" ] && unset ZDOTDIR\n")
            .expect("unset ZDOTDIR line");
        let rm_pos = text
            .find("rm -f /tmp/.zterm-t/w/.zshenv\n")
            .expect("rm -f .zshenv line");
        let rmdir_pos = text
            .find("rmdir /tmp/.zterm-t/w /tmp/.zterm-t 2>/dev/null || :\n")
            .expect("rmdir line");
        let interactive_pos = text
            .find("if [[ -o interactive ]]; then\n")
            .expect("interactive guard");
        let def_pos = text.find("_zt_cwd() {").expect("_zt_cwd definition");
        let hook_pos = text
            .find("precmd_functions+=(_zt_cwd)\n")
            .expect("precmd_functions registration");
        let chpwd_pos = text
            .find("chpwd_functions+=(_zt_cwd)\n")
            .expect("chpwd_functions registration");
        let colorterm_pos = text
            .find("export COLORTERM=truecolor\n")
            .expect("COLORTERM export");
        let fi_pos = text.find("\nfi\n").expect("closing fi");
        let user_zshenv_pos = text
            .find("if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi\n")
            .expect("forward ~/.zshenv");

        assert_eq!(unset_pos, 0, "unset ZDOTDIR must be first: {text}");
        assert!(unset_pos < rm_pos, "unset before rm -f: {text}");
        assert!(rm_pos < rmdir_pos, "rm -f before rmdir: {text}");
        assert!(
            rmdir_pos < interactive_pos,
            "cleanup before interactive guard: {text}"
        );
        assert!(
            interactive_pos < def_pos,
            "_zt_cwd inside interactive guard: {text}"
        );
        assert!(
            def_pos < hook_pos,
            "_zt_cwd defined before precmd_functions+=: {text}"
        );
        assert!(
            hook_pos < chpwd_pos,
            "precmd_functions+= before chpwd_functions+=: {text}"
        );
        assert!(
            chpwd_pos < colorterm_pos,
            "chpwd_functions+= before COLORTERM: {text}"
        );
        assert!(
            colorterm_pos < fi_pos,
            "COLORTERM inside interactive guard: {text}"
        );
        assert!(
            fi_pos < user_zshenv_pos,
            "interactive setup must precede forwarding ~/.zshenv: {text}"
        );
    }

    #[test]
    fn zsh_wrapper_preserves_and_restores_conditional_zdotdir() {
        let dir = "/tmp/.zterm-t75/w";
        let (files, exec) = cwd_wrapper_files("/bin/zsh", "t75", None).expect("zsh wrapper");
        assert_eq!(exec, expected_zsh_wrapper_exec(dir));
        // Outer exec must be NO_UNSET-safe (${ZDOTDIR:-}) and quote "$ZDOTDIR"
        // so spaces or glob characters in an XDG ZDOTDIR survive SH_WORD_SPLIT.
        assert!(exec.contains("\"${ZDOTDIR:-}\""));
        assert!(exec.contains("_ZT_ORIG_ZDOTDIR=\"$ZDOTDIR\""));

        let text = String::from_utf8_lossy(&files[0].1);
        assert!(
            !text.contains("HISTFILE"),
            "wrapper must not rewrite HISTFILE: {text}"
        );
        assert!(
            !text.contains("rm -rf"),
            "wrapper must never use recursive delete: {text}"
        );

        let unset_zdotdir = text
            .find(&format!("[ \"$ZDOTDIR\" = \"{dir}\" ] && unset ZDOTDIR\n"))
            .expect("line 1 unset ZDOTDIR");
        let rm_self = text
            .find(&format!("rm -f {dir}/.zshenv\n"))
            .expect("self removal");
        let orig_guard = text
            .find(&format!(
                "if [ -n \"${{_ZT_ORIG_ZDOTDIR:-}}\" ] && [ \"$_ZT_ORIG_ZDOTDIR\" != \"{dir}\" ]; then\n"
            ))
            .expect("conditional _ZT_ORIG_ZDOTDIR guard");
        let save_orig = text
            .find("  _zt_orig=\"$_ZT_ORIG_ZDOTDIR\"\n")
            .expect("capture _zt_orig before unsetting");
        let unset_orig_env = text
            .find("  unset _ZT_ORIG_ZDOTDIR\n")
            .expect("unset _ZT_ORIG_ZDOTDIR before user ~/.zshenv");
        let forward_home_line = "  if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi\n";
        let forward_home = text
            .find(forward_home_line)
            .expect("ERR_EXIT-safe forward ~/.zshenv in if branch");
        let restore_guard = text
            .find("  if [ -z \"${ZDOTDIR:-}\" ]; then\n")
            .expect("restore only when ~/.zshenv left ZDOTDIR unset");
        let export_orig = text
            .find("    export ZDOTDIR=\"$_zt_orig\"\n")
            .expect("restore outer ZDOTDIR");
        let forward_zdotdir_zshenv = text
            .find("    if [ \"${ZDOTDIR%/}\" != \"${HOME%/}\" ] && [ -f \"$ZDOTDIR/.zshenv\" ]; then . \"$ZDOTDIR/.zshenv\" || :; fi\n")
            .expect("ERR_EXIT-safe and trailing-slash-normalized $ZDOTDIR/.zshenv forward");
        let unset_tmp = text
            .find("  unset _zt_orig\n")
            .expect("clean up _zt_orig temporary");
        let else_branch = text
            .find("else\n  unset _ZT_ORIG_ZDOTDIR\n  if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi\nfi\n")
            .expect("ERR_EXIT-safe else branch clearing _ZT_ORIG_ZDOTDIR and forwarding ~/.zshenv");

        assert_eq!(unset_zdotdir, 0, "unset ZDOTDIR must remain line 1: {text}");
        assert!(unset_zdotdir < rm_self && rm_self < orig_guard);
        assert!(orig_guard < save_orig && save_orig < unset_orig_env);
        assert!(
            unset_orig_env < forward_home,
            "_ZT_ORIG_ZDOTDIR must be cleared before ~/.zshenv runs: {text}"
        );
        assert!(
            forward_home < restore_guard
                && restore_guard < export_orig
                && export_orig < forward_zdotdir_zshenv
                && forward_zdotdir_zshenv < unset_tmp
                && unset_tmp < else_branch,
            "restoration sequence must follow ~/.zshenv, clean up _zt_orig, and precede else branch: {text}"
        );
        assert_eq!(
            text.matches(forward_home_line).count(),
            2,
            "both if and else branches must forward ~/.zshenv with ERR_EXIT guard: {text}"
        );
    }

    #[test]
    fn zsh_wrapper_unsets_zdotdir_without_histfile_rewrite_hack() {
        // Unsetting ZDOTDIR before user startup files lets macOS /etc/zshrc,
        // compinit (.zcompdump), and frameworks like prezto/zim
        // (HISTFILE="${ZDOTDIR:-$HOME}/.zhistory") resolve against $HOME or
        // the user's own ZDOTDIR natively, with no HISTFILE rewrite hack.
        let (files, _) = cwd_wrapper_files("/bin/zsh", "t123", None).expect("zsh wrapper");
        assert_eq!(files.len(), 1);
        let text = String::from_utf8_lossy(&files[0].1);
        assert!(
            !text.contains("HISTFILE"),
            "wrapper must not rewrite HISTFILE: {text}"
        );
        assert!(
            !text.contains(".zsh_history"),
            "wrapper must not force .zsh_history: {text}"
        );
        let unset_pos = text
            .find("[ \"$ZDOTDIR\" = \"/tmp/.zterm-t123/w\" ] && unset ZDOTDIR")
            .expect("unset ZDOTDIR");
        let user_zshenv_pos = text
            .find("if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi")
            .expect("forward ~/.zshenv");
        assert!(
            unset_pos < user_zshenv_pos,
            "ZDOTDIR must be unset before user startup files run: {text}"
        );
    }

    #[test]
    fn truecolor_is_advertised_on_every_remote_shell_path() {
        // xterm.js renders 24-bit color, so every way a remote shell can
        // start must see COLORTERM=truecolor: the bash rc wrapper and the zsh
        // .zshenv bootstrap. Shells with no wrapper (fish & co.) rely on the
        // SSH set_env instead (not covered here — needs a live channel).
        let (files, _) = cwd_wrapper_files("/bin/bash", "t", None).expect("bash wrapper");
        let rc = String::from_utf8_lossy(&files[0].1);
        assert!(rc.contains("export COLORTERM=truecolor"), "bash rc: {rc}");

        let (files, _) = cwd_wrapper_files("/bin/zsh", "t", None).expect("zsh wrapper");
        assert_eq!(files.len(), 1);
        let zshenv = files.iter().find(|(p, _)| p.ends_with("/.zshenv")).unwrap();
        let text = String::from_utf8_lossy(&zshenv.1);
        let guard_start = text
            .find("if [[ -o interactive ]]; then")
            .expect("interactive guard");
        let color_pos = text
            .find("export COLORTERM=truecolor")
            .expect("zsh COLORTERM export");
        let guard_end = text.find("\nfi\n").expect("closing fi");
        assert!(
            guard_start < color_pos && color_pos < guard_end,
            "zsh COLORTERM must be exported inside the interactive guard: {text}"
        );
    }

    #[test]
    fn cwd_follow_unavailable_reasons_are_pinned() {
        // The reason strings surface verbatim in the renderer toast; every
        // variant is pinned so a wording change is a deliberate, reviewed one.
        assert_eq!(
            CwdFollowUnavailable::NoSftpChannel.reason(),
            "SFTP 通道不可用"
        );
        assert_eq!(
            CwdFollowUnavailable::ShellUndetected.reason(),
            "无法识别远程 shell"
        );
        assert_eq!(
            CwdFollowUnavailable::ShellUnsupported("/usr/bin/fish".into()).reason(),
            "当前 Shell 暂不支持目录跟随"
        );
        assert_eq!(
            CwdFollowUnavailable::WrapperUploadFailed.reason(),
            "目录跟随组件部署失败"
        );
        assert_eq!(
            CwdFollowUnavailable::PrepTimedOut.reason(),
            "目录跟随组件准备超时"
        );
        assert_eq!(
            CwdFollowUnavailable::WrapperStartFailed.reason(),
            "目录跟随组件启动失败"
        );
        assert_eq!(
            CwdFollowUnavailable::WrapperNotLoaded.reason(),
            "目录跟随组件未被远程 Shell 加载"
        );
    }

    #[test]
    fn zsh_wrapper_zshenv_cleans_up_before_user_startup() {
        // .zshenv unsets ZDOTDIR, removes itself by exact path, and removes
        // both empty temporary directories BEFORE forwarding ~/.zshenv. Even
        // if ~/.zshenv overrides ZDOTDIR or execs another program, nothing
        // leaks in /tmp, and compinit never writes .zcompdump into /tmp.
        let (files, _) = cwd_wrapper_files("/bin/zsh", "t123", None).expect("zsh wrapper");
        assert_eq!(files.len(), 1);
        let zshenv = files.iter().find(|(p, _)| p.ends_with("/.zshenv")).unwrap();
        let text = String::from_utf8_lossy(&zshenv.1);
        assert!(
            !text.contains("rm -rf"),
            "recursive delete must be gone: {text}"
        );
        let unset_pos = text
            .find("[ \"$ZDOTDIR\" = \"/tmp/.zterm-t123/w\" ] && unset ZDOTDIR")
            .expect(".zshenv must unset ZDOTDIR");
        let rm_pos = text
            .find("rm -f /tmp/.zterm-t123/w/.zshenv\n")
            .expect(".zshenv must remove itself by exact path");
        let rmdir_pos = text
            .find("rmdir /tmp/.zterm-t123/w /tmp/.zterm-t123 2>/dev/null || :")
            .expect("dir removal must require inner and outer dirs to be empty and preserve exit status");
        let user_zshenv_pos = text
            .find("if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi")
            .expect(".zshenv must forward user ~/.zshenv");
        assert!(unset_pos < rm_pos, "unset before rm -f: {text}");
        assert!(rm_pos < rmdir_pos, "rm -f before rmdir: {text}");
        assert!(
            rmdir_pos < user_zshenv_pos,
            "temp dir cleanup must finish before forwarding user ~/.zshenv: {text}"
        );
    }

    #[test]
    fn zsh_wrapper_zshenv_unsets_zdotdir_before_user_startup() {
        // Line 1 of the wrapper .zshenv fully unsets ZDOTDIR (removing it from
        // both the shell parameter table and exported environment) before any
        // user startup file runs, so child processes (tmux, screen) never
        // inherit /tmp and custom ZDOTDIR overrides in ~/.zshenv work natively.
        let (files, _) = cwd_wrapper_files("/bin/zsh", "t123", None).expect("zsh wrapper");
        let zshenv = files.iter().find(|(p, _)| p.ends_with("/.zshenv")).unwrap();
        let text = String::from_utf8_lossy(&zshenv.1);
        let first_line = text.lines().next().expect("non-empty .zshenv");
        assert_eq!(
            first_line, "[ \"$ZDOTDIR\" = \"/tmp/.zterm-t123/w\" ] && unset ZDOTDIR",
            ".zshenv must unset ZDOTDIR on line 1: {text}"
        );
        assert!(
            !text.contains("typeset +x"),
            "unset supersedes typeset +x: {text}"
        );
        let unset_pos = text.find("unset ZDOTDIR").unwrap();
        let user_zshenv_pos = text.find("[ -f ~/.zshenv ]").unwrap();
        assert!(
            unset_pos < user_zshenv_pos,
            "ZDOTDIR must be unset before forwarding user ~/.zshenv: {text}"
        );
    }

    #[test]
    fn wrapper_files_live_in_one_private_directory() {
        // Both shells keep every file in one two-level unguessable directory
        // (/tmp/.zterm-<stamp>/w): locking the outer dir to 0700 before
        // creating `w` eliminates the umask 002/000 planting window.
        let stamp = "a".repeat(64);
        let outer = format!("/tmp/.zterm-{stamp}");
        let dir = format!("{outer}/w");

        // Invalid stamps (empty, spaces, shell metacharacters, slashes) are refused.
        for bad in ["", "a/b", "a b", "a;id", "a$(id)", "../x"] {
            assert!(
                cwd_wrapper_files("/bin/bash", bad, None).is_none(),
                "must reject unsafe stamp {bad:?}"
            );
            assert!(
                cwd_wrapper_files("/bin/zsh", bad, None).is_none(),
                "must reject unsafe stamp {bad:?}"
            );
        }

        let (files, exec) = cwd_wrapper_files("/bin/bash", &stamp, None).expect("bash wrapper");
        assert_eq!(files.len(), 1);
        let rc_path = format!("{dir}/rc");
        assert_eq!(files[0].0, rc_path);
        assert_eq!(exec, format!("exec bash --rcfile {rc_path} -i"));
        let rc = String::from_utf8_lossy(&files[0].1);
        assert!(
            rc.contains(&format!("rm -f {rc_path}\n")),
            "rc cleanup: {rc}"
        );
        assert!(
            rc.contains(&format!("rmdir {dir} {outer} 2>/dev/null || :")),
            "bash cleanup must drop inner and outer private dirs without polluting $?: {rc}"
        );

        let (files, exec) = cwd_wrapper_files("/bin/zsh", &stamp, None).expect("zsh wrapper");
        assert_eq!(files.len(), 1);
        let zshenv_path = format!("{dir}/.zshenv");
        assert_eq!(files[0].0, zshenv_path);
        assert_eq!(exec, expected_zsh_wrapper_exec(&dir));
        let zshenv = String::from_utf8_lossy(&files[0].1);
        assert!(
            zshenv.contains(&format!("rm -f {zshenv_path}\n")),
            "zshenv cleanup: {zshenv}"
        );
        assert!(
            zshenv.contains(&format!("rmdir {dir} {outer} 2>/dev/null || :")),
            "zsh cleanup must drop inner and outer private dirs without polluting $?: {zshenv}"
        );
    }

    #[test]
    fn wrapper_permissions_refuse_shared_access() {
        use russh_sftp::protocol::OpenFlags;
        assert_eq!(cwd_wrapper_dir_attributes().permissions, Some(0o700));
        assert_eq!(cwd_wrapper_file_attributes().permissions, Some(0o600));
        let flags = cwd_wrapper_write_flags();
        assert!(flags.contains(OpenFlags::WRITE));
        assert!(flags.contains(OpenFlags::CREATE));
        assert!(
            flags.contains(OpenFlags::EXCLUDE),
            "must refuse to reuse a planted path"
        );
        assert!(
            !flags.contains(OpenFlags::TRUNCATE),
            "truncate would follow a planted symlink"
        );
    }

    #[test]
    fn wrapper_attributes_carry_permissions_only() {
        // The SFTP Default impl is the reply placeholder: size/uid/gid/atime/
        // mtime all set to zero. Sending those makes OpenSSH truncate the
        // directory and re-own it, which fails for a non-root user, so the
        // wrapper deployment must send the permissions field alone.
        for attrs in [cwd_wrapper_dir_attributes(), cwd_wrapper_file_attributes()] {
            assert!(
                attrs.size.is_none(),
                "size makes setstat truncate a directory"
            );
            assert!(attrs.uid.is_none(), "uid makes setstat fail for non-root");
            assert!(attrs.gid.is_none(), "gid makes setstat fail for non-root");
            assert!(attrs.user.is_none());
            assert!(attrs.group.is_none());
            assert!(attrs.atime.is_none());
            assert!(attrs.mtime.is_none());
        }
    }

    fn wrapper_test_root(name: &str) -> PathBuf {
        let root = config_test_dir(name);
        std::fs::create_dir_all(root.join("tmp")).unwrap();
        std::fs::create_dir_all(root.join("etc")).unwrap();
        std::fs::write(
            root.join("etc").join("passwd"),
            "tester:x:1000:1000::/home/tester:/bin/bash\n",
        )
        .unwrap();
        root
    }

    fn root_path(root: &std::path::Path, remote: &str) -> PathBuf {
        root.join(remote.trim_start_matches('/'))
    }

    fn fresh_wrapper_slot() -> WrapperSlot {
        Arc::new(Mutex::new(None))
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_uploads_a_private_bash_wrapper() {
        use russh_sftp::protocol::OpenFlags;

        let root = wrapper_test_root("wrapper-prep-ok");
        let (sftp, failures) = test_sftp_session(root.clone()).await;

        let mut deployed =
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment");
        assert_eq!(deployed.cleanup.paths.dirs.len(), 2);
        let inner_dir = &deployed.cleanup.paths.dirs[0];
        let outer_dir = &deployed.cleanup.paths.dirs[1];
        assert!(outer_dir.starts_with("/tmp/.zterm-"));
        assert_eq!(inner_dir, &format!("{outer_dir}/w"));

        let mkdirs = failures.mkdir_calls();
        assert_eq!(mkdirs, vec![outer_dir.clone(), inner_dir.clone()]);
        assert_eq!(
            deployed.cleanup.paths.files,
            vec![format!("{inner_dir}/rc")]
        );
        assert_eq!(
            deployed.exec,
            format!("exec bash --rcfile {inner_dir}/rc -i")
        );

        let on_disk =
            std::fs::read_to_string(root_path(&root, &deployed.cleanup.paths.files[0])).unwrap();
        assert!(
            on_disk.contains("_zt_cwd"),
            "wrapper content ({} bytes): {:?}",
            on_disk.len(),
            &on_disk[..on_disk.len().min(120)]
        );

        let stat = failures.setstat_calls();
        assert_eq!(
            stat.len(),
            2,
            "setstat locks both outer and inner directories"
        );
        assert_eq!(stat[0].0, *outer_dir);
        assert_eq!(stat[1].0, *inner_dir);
        for (_, attrs) in &stat {
            assert_eq!(
                *attrs,
                SftpSetstat {
                    size: false,
                    uid: false,
                    gid: false,
                    permissions: Some(0o700),
                }
            );
        }

        // Verify wire-level OPEN flags and 0600 permissions for the wrapper file.
        let rc_opens: Vec<_> = failures
            .open_calls()
            .into_iter()
            .filter(|(p, _, _)| p == &deployed.cleanup.paths.files[0])
            .collect();
        assert_eq!(rc_opens.len(), 1);
        assert!(rc_opens[0].1.contains(OpenFlags::EXCLUDE));
        assert!(rc_opens[0].1.contains(OpenFlags::CREATE));
        assert!(rc_opens[0].1.contains(OpenFlags::WRITE));
        assert!(!rc_opens[0].1.contains(OpenFlags::TRUNCATE));
        assert_eq!(rc_opens[0].2, Some(0o600));

        deployed.disarm();
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_uploads_a_private_zsh_wrapper() {
        use russh_sftp::protocol::OpenFlags;

        let root = wrapper_test_root("wrapper-prep-zsh-ok");
        std::fs::write(
            root.join("etc").join("passwd"),
            "tester:x:1000:1000::/home/tester:/bin/zsh\n",
        )
        .unwrap();
        let (sftp, failures) = test_sftp_session(root.clone()).await;

        let mut deployed =
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("zsh wrapper deployment");
        assert_eq!(deployed.cleanup.paths.dirs.len(), 2);
        let inner_dir = &deployed.cleanup.paths.dirs[0];
        let outer_dir = &deployed.cleanup.paths.dirs[1];
        assert!(outer_dir.starts_with("/tmp/.zterm-"));
        assert_eq!(inner_dir, &format!("{outer_dir}/w"));

        let mkdirs = failures.mkdir_calls();
        assert_eq!(mkdirs, vec![outer_dir.clone(), inner_dir.clone()]);
        assert_eq!(
            deployed.cleanup.paths.files,
            vec![format!("{inner_dir}/.zshenv")],
            "zsh wrapper must deploy only .zshenv"
        );
        assert_eq!(deployed.exec, expected_zsh_wrapper_exec(inner_dir));

        let entries: Vec<_> = std::fs::read_dir(root_path(&root, inner_dir))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![".zshenv"]);

        let on_disk =
            std::fs::read_to_string(root_path(&root, &deployed.cleanup.paths.files[0])).unwrap();
        assert!(on_disk.contains("unset ZDOTDIR"), "zshenv: {on_disk}");
        assert!(on_disk.contains("_zt_cwd"), "zshenv: {on_disk}");

        let stat = failures.setstat_calls();
        assert_eq!(stat.len(), 2);
        assert_eq!(stat[0].0, *outer_dir);
        assert_eq!(stat[1].0, *inner_dir);
        for (_, attrs) in &stat {
            assert_eq!(
                *attrs,
                SftpSetstat {
                    size: false,
                    uid: false,
                    gid: false,
                    permissions: Some(0o700),
                }
            );
        }

        let zshenv_opens: Vec<_> = failures
            .open_calls()
            .into_iter()
            .filter(|(p, _, _)| p == &deployed.cleanup.paths.files[0])
            .collect();
        assert_eq!(zshenv_opens.len(), 1);
        assert!(zshenv_opens[0].1.contains(OpenFlags::EXCLUDE));
        assert!(zshenv_opens[0].1.contains(OpenFlags::CREATE));
        assert!(zshenv_opens[0].1.contains(OpenFlags::WRITE));
        assert!(!zshenv_opens[0].1.contains(OpenFlags::TRUNCATE));
        assert_eq!(zshenv_opens[0].2, Some(0o600));

        deployed.disarm();
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn sftp_write_private_file_refuses_preexisting_target() {
        let root = wrapper_test_root("wrapper-exclude-conflict");
        let existing = root.join("tmp").join("planted-rc");
        std::fs::write(&existing, b"attacker-owned").unwrap();
        let (sftp, _failures) = test_sftp_session(root.clone()).await;

        let res = sftp_write_private_file(&sftp, "/tmp/planted-rc", b"zterm-rc").await;
        assert!(
            res.is_err(),
            "OpenFlags::EXCLUDE must reject a pre-existing file"
        );
        assert_eq!(
            std::fs::read(&existing).unwrap(),
            b"attacker-owned",
            "planted file must not be overwritten"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_degrades_when_mkdir_fails() {
        let root = wrapper_test_root("wrapper-prep-exists");
        // A regular file where /tmp should be makes mkdir fail, and the
        // pre-existing entry must survive untouched.
        std::fs::remove_dir(root.join("tmp")).unwrap();
        std::fs::write(root.join("tmp"), b"occupied").unwrap();
        let (sftp, _failures) = test_sftp_session(root.clone()).await;

        let error = prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
            .await
            .expect_err("occupied path must abort deployment");
        assert!(matches!(error, CwdFollowUnavailable::WrapperUploadFailed));
        assert_eq!(std::fs::read(root.join("tmp")).unwrap(), b"occupied");

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_removes_the_directory_when_setstat_is_rejected() {
        let root = wrapper_test_root("wrapper-prep-setstat");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        failures.fail_every_setstat();

        let error = prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
            .await
            .expect_err("rejected setstat must abort deployment");
        assert!(matches!(error, CwdFollowUnavailable::WrapperUploadFailed));
        let mkdirs = failures.mkdir_calls();
        assert_eq!(
            mkdirs.len(),
            1,
            "outer setstat fails before inner mkdir runs"
        );
        assert!(
            !root_path(&root, &mkdirs[0]).exists(),
            "the private directory must not be left behind"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_removes_partial_uploads() {
        let root = wrapper_test_root("wrapper-prep-partial");
        std::fs::write(
            root.join("etc").join("passwd"),
            "tester:x:1000:1000::/home/tester:/bin/zsh\n",
        )
        .unwrap();
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        // The server creates .zshenv on disk before returning an SFTP failure,
        // simulating a lost reply after creation.
        failures.fail_opens_with_suffix("/.zshenv");

        let error = prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
            .await
            .expect_err("failed upload must abort deployment");
        assert!(matches!(error, CwdFollowUnavailable::WrapperUploadFailed));
        let mkdirs = failures.mkdir_calls();
        assert_eq!(
            mkdirs.len(),
            2,
            "outer and inner dirs were created before upload"
        );
        assert!(
            !root_path(&root, &mkdirs[0]).exists(),
            "both inner and outer dirs of a partially uploaded wrapper must be removed"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_cleans_up_when_the_future_is_dropped_mid_upload() {
        let root = wrapper_test_root("wrapper-prep-dropped");
        std::fs::write(
            root.join("etc").join("passwd"),
            "tester:x:1000:1000::/home/tester:/bin/zsh\n",
        )
        .unwrap();
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        // Block .zshenv before the server creates it, so both directories exist
        // while no open handle pins the file on Windows.
        failures.block_before_open_with_suffix("/.zshenv");

        let slot = fresh_wrapper_slot();
        let task = tokio::spawn(prepare_cwd_wrapper(
            Arc::new(sftp),
            "tester",
            None,
            Arc::clone(&slot),
        ));
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !failures.open_block_reached() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("upload reached the blocked file");

        // Dropping the connection future (app exit, cancelled connect) drops
        // the guard with it; the guard spawns one bounded cleanup task and
        // parks its handle in `slot` so cancellation can await it cleanly.
        task.abort();
        let _ = task.await;
        failures.release_blocked_open();

        let cleanup_task = slot
            .lock()
            .take()
            .expect("drop guard must publish the single cleanup task handle");
        cleanup_task.await.expect("cleanup task completed");

        let tmp = root.join("tmp");
        let clean = std::fs::read_dir(&tmp)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(true);
        assert!(
            clean,
            "the abandoned outer and inner wrapper directories must be removed"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn bash_wrapper_sources_system_profile_and_if_elif_login_chain() {
        // bash --rcfile is a non-login shell: /etc/profile (RHEL/CentOS
        // /etc/profile.d/*.sh) must be sourced explicitly, followed by an
        // if/elif chain that sources ONLY the first existing login profile
        // (matching bash login semantics so a non-zero exit status from
        // ~/.bash_profile never falls through to ~/.bash_login or ~/.profile),
        // with ~/.bashrc as the final fallback when no login profile exists.
        let (files, _) = cwd_wrapper_files("/bin/bash", "t", None).expect("bash wrapper");
        let rc = String::from_utf8_lossy(&files[0].1);
        let etc_pos = rc
            .find("[ -f /etc/profile ] && . /etc/profile\n")
            .expect("must source /etc/profile");
        let chain = concat!(
            "if [ -f ~/.bash_profile ]; then . ~/.bash_profile\n",
            "elif [ -f ~/.bash_login ]; then . ~/.bash_login\n",
            "elif [ -f ~/.profile ]; then . ~/.profile\n",
            "elif [ -f ~/.bashrc ]; then . ~/.bashrc\n",
            "fi\n",
        );
        let chain_pos = rc
            .find(chain)
            .expect("must use if/elif chain for login profiles and ~/.bashrc fallback");
        assert!(
            etc_pos < chain_pos,
            "/etc/profile must precede user profile chain: {rc}"
        );
        assert!(
            !rc.contains("|| { [ -f ~/.bash_login ]")
                && !rc.contains("|| { [ -f ~/.profile ]")
                && !rc.contains("|| { [ -f ~/.bashrc ]"),
            "must not use || fallthrough between login profiles: {rc}"
        );
        let cwd_pos = rc.find("_zt_cwd()").expect("_zt_cwd definition");
        assert!(
            chain_pos + chain.len() <= cwd_pos,
            "profile chain must finish before _zt_cwd setup: {rc}"
        );
    }

    #[test]
    fn sanitize_ssh_start_dir_enforces_absolute_control_free_length_bound() {
        assert_eq!(sanitize_ssh_start_dir(None), None);
        assert_eq!(sanitize_ssh_start_dir(Some("")), None);
        assert_eq!(sanitize_ssh_start_dir(Some("/")), Some("/"));
        assert_eq!(sanitize_ssh_start_dir(Some("/var/log")), Some("/var/log"));
        assert_eq!(
            sanitize_ssh_start_dir(Some("/opt/my app/中文/v2%20final")),
            Some("/opt/my app/中文/v2%20final")
        );
        assert_eq!(
            sanitize_ssh_start_dir(Some("/srv/项目/café")),
            Some("/srv/项目/café")
        );

        // Relative paths must be rejected.
        for relative in ["var/log", "./work", "../etc", "~", "~/proj"] {
            assert_eq!(
                sanitize_ssh_start_dir(Some(relative)),
                None,
                "must reject relative path {relative:?}"
            );
        }

        // Every C0/DEL control byte (0x00..=0x1f and 0x7f) and C1 control
        // character (U+0080..=U+009F, including NEL/CSI/OSC) must be rejected.
        for code in (0x00u32..=0x1f).chain(0x7fu32..=0x9f) {
            let ch = char::from_u32(code).unwrap();
            let candidate = format!("/tmp/a{ch}b");
            assert_eq!(
                sanitize_ssh_start_dir(Some(&candidate)),
                None,
                "must reject control character U+{code:04X}"
            );
        }
        for c1_path in [
            "/tmp/a\u{0085}b",
            "/tmp/a\u{009b}31m",
            "/tmp/a\u{009d}7;file://h/x",
        ] {
            assert_eq!(
                sanitize_ssh_start_dir(Some(c1_path)),
                None,
                "must reject C1 control path {c1_path:?}"
            );
        }

        // Exact length boundary (4096 bytes accepted, 4097 bytes rejected).
        let max_len_path = format!("/{}", "a".repeat(MAX_SSH_START_DIR_BYTES - 1));
        assert_eq!(max_len_path.len(), MAX_SSH_START_DIR_BYTES);
        assert_eq!(
            sanitize_ssh_start_dir(Some(&max_len_path)),
            Some(max_len_path.as_str())
        );
        let over_len_path = format!("/{}", "a".repeat(MAX_SSH_START_DIR_BYTES));
        assert_eq!(over_len_path.len(), MAX_SSH_START_DIR_BYTES + 1);
        assert_eq!(sanitize_ssh_start_dir(Some(&over_len_path)), None);
    }

    #[test]
    fn shell_single_quote_escapes_single_quotes_and_preserves_literals() {
        assert_eq!(shell_single_quote("/var/log"), "'/var/log'");
        assert_eq!(shell_single_quote("/tmp/x';id"), "'/tmp/x'\\'';id'");
        assert_eq!(shell_single_quote("/tmp/$(id)"), "'/tmp/$(id)'");
        assert_eq!(shell_single_quote("/tmp/`id`"), "'/tmp/`id`'");
        assert_eq!(shell_single_quote("/tmp/a;b|c&d"), "'/tmp/a;b|c&d'");
        assert_eq!(shell_single_quote("/a'b'c"), "'/a'\\''b'\\''c'");
    }

    #[test]
    fn cwd_wrapper_files_start_dir_rejects_unsafe_and_single_quotes_metacharacters() {
        // Malicious control/relative/oversized paths must produce zero `cd --` lines.
        let oversized = format!("/{}", "x".repeat(MAX_SSH_START_DIR_BYTES));
        let rejected_inputs = [
            "",
            "relative/dir",
            "../escape",
            "/tmp/a\nid",
            "/tmp/a\rid",
            "/tmp/a\0id",
            "/tmp/a\x1b[31m",
            "/tmp/a\x7fb",
            "/tmp/a\u{0085}id",
            "/tmp/a\u{009b}31m",
            "/tmp/a\u{009d}0;x",
            oversized.as_str(),
        ];
        for shell in ["/bin/bash", "/bin/zsh"] {
            let (baseline_files, _) =
                cwd_wrapper_files(shell, "t1", None).expect("baseline wrapper");
            let baseline = String::from_utf8_lossy(&baseline_files[0].1).into_owned();
            assert!(
                !baseline.contains("cd -- "),
                "baseline {shell} wrapper without startDir must not contain cd: {baseline}"
            );
            for bad in rejected_inputs {
                let (files, _) = cwd_wrapper_files(shell, "t1", Some(bad))
                    .expect("invalid startDir still builds followCwd wrapper");
                let text = String::from_utf8_lossy(&files[0].1);
                assert_eq!(
                    text, baseline,
                    "invalid startDir {bad:?} must be ignored for {shell}: {text}"
                );
                assert!(
                    !text.contains("cd -- "),
                    "invalid startDir {bad:?} must not emit cd for {shell}: {text}"
                );
            }
        }

        // Metacharacter paths (including the acceptance vector `/tmp/x';id`) must
        // emit ONLY a single literal single-quoted `builtin cd -- '<escaped>' 2>/dev/null` line.
        let metachar_cases = [
            ("/tmp/x';id", "'/tmp/x'\\'';id'"),
            ("/tmp/$(id)", "'/tmp/$(id)'"),
            ("/tmp/`id`", "'/tmp/`id`'"),
            ("/tmp/a;rm -rf /", "'/tmp/a;rm -rf /'"),
            ("/opt/my app/v2%20final", "'/opt/my app/v2%20final'"),
        ];
        for (shell, suffix) in [("/bin/bash", "|| :"), ("/bin/zsh", "|| _zt_cwd")] {
            for (input, expected_quoted) in metachar_cases {
                let (files, _) =
                    cwd_wrapper_files(shell, "t2", Some(input)).expect("wrapper with startDir");
                let text = String::from_utf8_lossy(&files[0].1);
                let expected_cmd = format!("builtin cd -- {expected_quoted} 2>/dev/null {suffix}");
                let cd_lines: Vec<&str> = text
                    .lines()
                    .map(str::trim)
                    .filter(|line| line.starts_with("builtin cd ") || line.starts_with("cd "))
                    .collect();
                assert_eq!(
                    cd_lines,
                    vec![expected_cmd.as_str()],
                    "{shell} must emit exactly one literal single-quoted builtin cd line for {input:?}: {text}"
                );
            }
        }
    }

    #[test]
    fn cwd_wrapper_files_bash_places_start_dir_cd_after_profile_load() {
        let (files, _) =
            cwd_wrapper_files("/bin/bash", "t3", Some("/srv/app/releases")).expect("bash wrapper");
        let rc = String::from_utf8_lossy(&files[0].1);
        let rm_pos = rc.find("rm -f /tmp/.zterm-t3/w/rc\n").expect("rc cleanup");
        let rmdir_pos = rc
            .find("rmdir /tmp/.zterm-t3/w /tmp/.zterm-t3 2>/dev/null || :\n")
            .expect("dir cleanup");
        let etc_profile_pos = rc
            .find("[ -f /etc/profile ] && . /etc/profile\n")
            .expect("/etc/profile source");
        let profile_end = rc.find("\nfi\n").expect("end of profile if/elif chain");
        let cwd_def = rc.find("_zt_cwd()").expect("_zt_cwd definition");
        let prompt_cmd = rc
            .find("PROMPT_COMMAND=\"_zt_cwd;${PROMPT_COMMAND}\"\n")
            .expect("PROMPT_COMMAND setup");
        let cd_line = "builtin cd -- '/srv/app/releases' 2>/dev/null || :\n";
        let cd_pos = rc.find(cd_line).expect("startDir builtin cd command");

        assert_eq!(
            rm_pos, 0,
            "bash self-cleanup must run on line 1 before profile load: {rc}"
        );
        assert!(
            rm_pos < rmdir_pos && rmdir_pos < etc_profile_pos,
            "bash temp-dir cleanup must finish before loading /etc/profile and user profiles: {rc}"
        );
        assert!(
            profile_end < cd_pos,
            "bash startDir cd must run AFTER loading user profiles/rc: {rc}"
        );
        assert!(
            cwd_def < prompt_cmd && prompt_cmd < cd_pos,
            "bash startDir cd must run after _zt_cwd/PROMPT_COMMAND setup: {rc}"
        );
        assert!(
            rc.ends_with(cd_line),
            "bash wrapper with startDir must end with status-0-preserving builtin cd: {rc}"
        );
    }

    #[test]
    fn cwd_wrapper_files_zsh_places_start_dir_cd_in_interactive_zshenv_after_zt_cwd_not_precmd() {
        let (files, _) =
            cwd_wrapper_files("/bin/zsh", "t4", Some("/srv/app/releases")).expect("zsh wrapper");
        assert_eq!(files.len(), 1);
        let text = String::from_utf8_lossy(&files[0].1);

        let interactive_pos = text
            .find("if [[ -o interactive ]]; then\n")
            .expect("interactive guard");
        let def_pos = text.find("_zt_cwd() {").expect("_zt_cwd definition");
        let precmd_pos = text
            .find("precmd_functions+=(_zt_cwd)\n")
            .expect("precmd_functions registration");
        let chpwd_pos = text
            .find("chpwd_functions+=(_zt_cwd)\n")
            .expect("chpwd_functions registration");
        let cd_line = "  builtin cd -- '/srv/app/releases' 2>/dev/null || _zt_cwd\n";
        let cd_pos = text
            .find(cd_line)
            .expect("startDir builtin cd inside interactive branch");
        let fi_pos = text.find("\nfi\n").expect("closing fi");
        let user_zshenv_pos = text
            .find("if [ -f ~/.zshenv ]; then . ~/.zshenv || :; fi\n")
            .expect("forward ~/.zshenv");

        assert!(
            interactive_pos < def_pos && def_pos < precmd_pos && precmd_pos < chpwd_pos,
            "_zt_cwd hooks must register inside interactive guard: {text}"
        );
        assert!(
            chpwd_pos < cd_pos && cd_pos < fi_pos,
            "zsh startDir cd must run in .zshenv interactive branch AFTER registering _zt_cwd: {text}"
        );
        assert!(
            fi_pos < user_zshenv_pos,
            "interactive block must finish before forwarding ~/.zshenv: {text}"
        );
        // Never register a precmd hook for cd (a user's ~/.zshrc overwriting
        // precmd_functions would drop it).
        let precmd_refs: Vec<&str> = text
            .lines()
            .filter(|line| line.contains("precmd"))
            .collect();
        assert_eq!(
            precmd_refs,
            vec!["  precmd_functions+=(_zt_cwd)"],
            "startDir cd must NOT be placed in precmd: {text}"
        );
    }

    #[test]
    fn ssh_start_dir_applied_reflects_wrapper_deployment_and_rejection() {
        // Applied only when followCwd is on, startDir is valid, wrapper deployed, and not rejected.
        assert!(ssh_start_dir_applied(true, Some("/var/log"), true, false));
        // Off when followCwd is disabled.
        assert!(!ssh_start_dir_applied(false, Some("/var/log"), true, false));
        // Off when startDir is absent or rejected by sanitizer.
        assert!(!ssh_start_dir_applied(true, None, true, false));
        assert!(!ssh_start_dir_applied(true, Some("relative"), true, false));
        assert!(!ssh_start_dir_applied(
            true,
            Some("/tmp/x\nid"),
            true,
            false
        ));
        // Off when wrapper did not deploy (fish, unsupported shell, SFTP failed, timeout).
        assert!(!ssh_start_dir_applied(true, Some("/var/log"), false, false));
        // Off when server rejected the wrapper exec and fell back to plain shell.
        assert!(!ssh_start_dir_applied(true, Some("/var/log"), true, true));
    }

    #[tokio::test]
    async fn prepare_cwd_wrapper_embeds_sanitized_start_dir_in_uploaded_wrapper() {
        let root = wrapper_test_root("wrapper-prep-start-dir");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;

        let mut deployed = prepare_cwd_wrapper(
            Arc::new(sftp),
            "tester",
            Some("/tmp/x';id"),
            fresh_wrapper_slot(),
        )
        .await
        .expect("wrapper deployment with startDir");
        let on_disk =
            std::fs::read_to_string(root_path(&root, &deployed.cleanup.paths.files[0])).unwrap();
        assert!(
            on_disk.contains("builtin cd -- '/tmp/x'\\'';id' 2>/dev/null || :\n"),
            "uploaded wrapper must contain single-quoted builtin cd: {on_disk}"
        );
        deployed.disarm();
        std::fs::remove_dir_all(&root).ok();
    }

    enum BashFixtureStartDir<'a> {
        None,
        ExistingSubdir(&'a str),
        LiteralMissing(&'a str),
    }

    fn run_bash_rc_wrapper_fixture(
        tag: &str,
        home_files: &[(&str, &str)],
    ) -> Option<(String, String)> {
        run_bash_rc_wrapper_fixture_with_start_dir(tag, home_files, BashFixtureStartDir::None)
    }

    fn run_bash_rc_wrapper_fixture_with_start_dir(
        tag: &str,
        home_files: &[(&str, &str)],
        start_dir_mode: BashFixtureStartDir<'_>,
    ) -> Option<(String, String)> {
        run_bash_rc_wrapper_fixture_inner(tag, home_files, start_dir_mode, false)
    }

    fn run_bash_rc_wrapper_fixture_inner(
        tag: &str,
        home_files: &[(&str, &str)],
        start_dir_mode: BashFixtureStartDir<'_>,
        profile_exits_early: bool,
    ) -> Option<(String, String)> {
        use std::io::Write;
        use std::path::{Path, PathBuf};
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        fn shell_path(path: &Path) -> String {
            let text = path.to_str().expect("UTF-8 fixture path");
            if cfg!(windows) {
                let text = text
                    .strip_prefix(r"\\?\")
                    .unwrap_or(text)
                    .replace('\\', "/");
                assert!(
                    text.len() > 2 && text.as_bytes()[1] == b':',
                    "drive path required"
                );
                format!("/{}{}", text[..1].to_ascii_lowercase(), &text[2..])
            } else {
                text.to_owned()
            }
        }

        fn quote(text: &str) -> String {
            format!("'{}'", text.replace('\'', "'\\''"))
        }

        struct Scratch {
            root: PathBuf,
            path: PathBuf,
        }
        impl Drop for Scratch {
            fn drop(&mut self) {
                // Never remove a parent or a path redirected outside this fixture.
                if let Ok(path) = self.path.canonicalize() {
                    if path.parent() == Some(self.root.as_path()) {
                        let _ = std::fs::remove_dir_all(path);
                    }
                }
            }
        }

        struct OwnedChild(std::process::Child);
        impl Drop for OwnedChild {
            fn drop(&mut self) {
                if !matches!(self.0.try_wait(), Ok(Some(_))) {
                    let _ = self.0.kill();
                    let _ = self.0.wait();
                }
            }
        }

        // Start the actual interpreter so timeout cleanup owns the Bash process.
        // Avoid PATH's WindowsApps/WSL launcher and all machine startup hooks.
        let candidates: &[&str] = if cfg!(windows) {
            &[
                "D:/Program Files/Git/usr/bin/bash.exe",
                "C:/Program Files/Git/usr/bin/bash.exe",
            ]
        } else {
            &["/bin/bash", "/usr/bin/bash"]
        };
        let bash = candidates.iter().map(Path::new).find(|path| path.is_file());
        let Some(bash) = bash else {
            eprintln!("skip: no supported native bash on this machine");
            return None;
        };

        let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .canonicalize()
            .expect("canonical checkout");
        let root = checkout.join("artifacts/e2e-tmp");
        std::fs::create_dir_all(&root).expect("create fixture root");
        let root = root.canonicalize().expect("canonical fixture root");
        assert!(
            root.starts_with(&checkout),
            "fixture root must stay in checkout"
        );
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = root.join(format!("bash-wrapper-{tag}-{}-{nonce}", std::process::id()));
        std::fs::create_dir(&dir).expect("create unique fixture directory");
        let scratch = Scratch {
            root,
            path: dir.canonicalize().unwrap(),
        };
        let dir = &scratch.path;
        let home = dir.join("home");
        std::fs::create_dir(&home).expect("create isolated home");
        let profile = dir.join("system profile");
        std::fs::write(&profile, b"printf '__ZT_PROFILE__\\n'\n").unwrap();
        for (name, content) in home_files {
            std::fs::write(home.join(name), content.as_bytes()).unwrap();
        }
        let wrapper_outer = dir.join("wrapper-outer");
        let wrapper_inner = wrapper_outer.join("w");
        std::fs::create_dir_all(&wrapper_inner).expect("create isolated wrapper dirs");
        let rcfile = wrapper_inner.join("rc");

        let expected_home = shell_path(&home);
        let (start_dir_arg, expected_cwd) = match start_dir_mode {
            BashFixtureStartDir::None => (None, expected_home.clone()),
            BashFixtureStartDir::ExistingSubdir(name) => {
                let target = dir.join(name);
                std::fs::create_dir_all(&target).expect("create startDir fixture subdir");
                let target_posix = shell_path(&target.canonicalize().unwrap());
                (Some(target_posix.clone()), target_posix)
            }
            BashFixtureStartDir::LiteralMissing(raw) => {
                (Some(raw.to_string()), expected_home.clone())
            }
        };

        // Relocate external paths into the isolated fixture so the generated
        // wrapper executes end-to-end without touching real /etc or /tmp.
        let (files, exec) = cwd_wrapper_files("/bin/bash", "e2e-test", start_dir_arg.as_deref())
            .expect("bash wrapper");
        assert_eq!(files.len(), 1);
        let (remote_path, rc_content) = &files[0];
        let remote_outer = "/tmp/.zterm-e2e-test";
        let remote_inner = "/tmp/.zterm-e2e-test/w";
        assert_eq!(exec, format!("exec bash --rcfile {remote_path} -i"));
        let rc = String::from_utf8(rc_content.clone()).expect("UTF-8 wrapper");
        let source_line = "[ -f /etc/profile ] && . /etc/profile\n";
        let cleanup_line = format!("rm -f {remote_path}\n");
        let rmdir_line = format!("rmdir {remote_inner} {remote_outer} 2>/dev/null || :\n");
        assert_eq!(
            rc.matches(source_line).count(),
            1,
            "profile template changed"
        );
        assert_eq!(
            rc.matches(&cleanup_line).count(),
            1,
            "cleanup template changed"
        );
        assert_eq!(rc.matches(&rmdir_line).count(), 1, "rmdir template changed");
        let quoted_profile = quote(&shell_path(&profile));
        let rc = rc
            .replace(
                source_line,
                &format!("[ -f {quoted_profile} ] && . {quoted_profile}\n"),
            )
            .replace(
                &cleanup_line,
                &format!("rm -f {}\n", quote(&shell_path(&rcfile))),
            )
            .replace(
                &rmdir_line,
                &format!(
                    "rmdir {} {} 2>/dev/null || :\n",
                    quote(&shell_path(&wrapper_inner)),
                    quote(&shell_path(&wrapper_outer))
                ),
            );
        assert!(
            !rc.contains("/etc/profile") && !rc.contains("/tmp/.zterm-"),
            "relocated wrapper must not reference host paths: {rc}"
        );
        std::fs::write(&rcfile, rc).expect("write isolated wrapper");

        let stdout = dir.join("stdout");
        let stderr = dir.join("stderr");
        let mut command = std::process::Command::new(bash);
        // Source after --norc startup so even a compiled-in system bashrc is bypassed.
        // Bash still dispatches PROMPT_COMMAND; this is a wrapper-behavior fixture,
        // not a remote exec/PTY startup-argv test.
        command
            .args(["--noprofile", "--norc", "-i"])
            .env_clear()
            .env("HOME", shell_path(&home))
            .env("HISTFILE", shell_path(&home.join("history")))
            .env("HISTSIZE", "0")
            .env("HISTFILESIZE", "0")
            .env("TEMP", dir)
            .env("TMP", dir)
            .env("TMPDIR", shell_path(dir))
            .env("_ZT_FIXTURE_RC", shell_path(&rcfile))
            .env("_ZT_FIXTURE_OUTER", shell_path(&wrapper_outer))
            .current_dir(&home)
            .stdin(std::process::Stdio::piped())
            .stdout(std::fs::File::create(&stdout).unwrap())
            .stderr(std::fs::File::create(&stderr).unwrap());
        if cfg!(windows) {
            let git_root = bash.ancestors().nth(3).expect("Git installation root");
            command.env(
                "PATH",
                std::env::join_paths([git_root.join("usr/bin"), git_root.join("bin")]).unwrap(),
            );
            if let Some(system_root) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", system_root);
            }
        } else {
            command.env("PATH", "/usr/bin:/bin");
        }
        let mut child = OwnedChild(command.spawn().expect("spawn isolated bash"));
        let input = format!(
            "cd -- \"$HOME\" || exit 1\n. {}\nprintf '__ZT_RC_STATUS__%s\\n' \"$?\"\nprintf '__ZT_HOME__%s\\n' \"$HOME\"\nprintf '__ZT_PWD__%s\\n' \"$PWD\"\nprintf '__ZT_COLOR__%s\\n' \"$COLORTERM\"\nexit\n",
            quote(&shell_path(&rcfile))
        );
        child
            .0
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .expect("feed stdin");
        let deadline = Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = child.0.try_wait().expect("poll bash") {
                break status;
            }
            assert!(Instant::now() < deadline, "isolated bash timed out");
            std::thread::sleep(Duration::from_millis(20));
        };
        let text = std::fs::read_to_string(stdout).expect("read bash output");
        let errors = std::fs::read_to_string(stderr).expect("read bash errors");
        assert!(status.success(), "bash failed: {status}: {errors}");
        assert!(
            text.contains("__ZT_PROFILE__"),
            "fixture system profile was not sourced"
        );
        if !profile_exits_early {
            assert!(
                text.contains("__ZT_RC_STATUS__0"),
                "wrapper sourcing must exit with status 0: {text}"
            );
            assert!(
                text.contains("__ZT_COLOR__truecolor"),
                "wrapper environment was not applied"
            );
            let cwd = parse_osc7_cwd(&text).expect("wrapper did not emit a parseable OSC 7 cwd");
            assert_eq!(
                cwd, expected_cwd,
                "wrapper must report the expected landed cwd; output={text}"
            );
            assert!(
                text.contains(&format!("__ZT_PWD__{expected_cwd}")),
                "bash PWD must match expected landed cwd; expected={expected_cwd}, output={text}"
            );
        }
        assert!(!rcfile.exists(), "wrapper must remove its own fixture file");
        assert!(
            !wrapper_inner.exists(),
            "wrapper must remove its inner fixture directory"
        );
        assert!(
            !wrapper_outer.exists(),
            "wrapper must remove its outer fixture directory"
        );
        Some((text, expected_cwd))
    }

    #[test]
    fn bash_rc_wrapper_end_to_end() {
        let Some((text, _)) = run_bash_rc_wrapper_fixture(
            "bashrc-fallback",
            &[(".bashrc", "printf '__ZT_BASHRC__\\n'\n")],
        ) else {
            return;
        };
        assert!(
            text.contains("__ZT_BASHRC__"),
            "fixture user bashrc was not sourced"
        );
    }

    #[test]
    fn bash_rc_wrapper_does_not_fall_through_on_nonzero_login_profile() {
        // When ~/.bash_profile exists and its last command exits non-zero
        // (e.g. `[ -f x ] && . x` with missing `x`), bash must NOT fall through
        // to ~/.bash_login, ~/.profile, or ~/.bashrc.
        let Some((text, _)) = run_bash_rc_wrapper_fixture(
            "bash-profile-nonzero",
            &[
                (
                    ".bash_profile",
                    "printf '__ZT_BASH_PROFILE__\\n'\n[ -f \"$HOME/.missing_helper\" ] && . \"$HOME/.missing_helper\"\n",
                ),
                (".bash_login", "printf '__ZT_BASH_LOGIN__\\n'\n"),
                (".profile", "printf '__ZT_USER_PROFILE__\\n'\n"),
                (".bashrc", "printf '__ZT_BASHRC__\\n'\n"),
            ],
        ) else {
            return;
        };
        assert!(
            text.contains("__ZT_BASH_PROFILE__"),
            "~/.bash_profile must be sourced: {text}"
        );
        assert!(
            !text.contains("__ZT_BASH_LOGIN__"),
            "non-zero ~/.bash_profile must not fall through to ~/.bash_login: {text}"
        );
        assert!(
            !text.contains("__ZT_USER_PROFILE__"),
            "non-zero ~/.bash_profile must not fall through to ~/.profile: {text}"
        );
        assert!(
            !text.contains("__ZT_BASHRC__"),
            "non-zero ~/.bash_profile must not fall through to ~/.bashrc: {text}"
        );

        let Some((text, _)) = run_bash_rc_wrapper_fixture(
            "bash-login-nonzero",
            &[
                (".bash_login", "printf '__ZT_BASH_LOGIN__\\n'\nfalse\n"),
                (".profile", "printf '__ZT_USER_PROFILE__\\n'\n"),
                (".bashrc", "printf '__ZT_BASHRC__\\n'\n"),
            ],
        ) else {
            return;
        };
        assert!(text.contains("__ZT_BASH_LOGIN__"));
        assert!(!text.contains("__ZT_USER_PROFILE__"));
        assert!(!text.contains("__ZT_BASHRC__"));

        let Some((text, _)) = run_bash_rc_wrapper_fixture(
            "profile-nonzero",
            &[
                (".profile", "printf '__ZT_USER_PROFILE__\\n'\nfalse\n"),
                (".bashrc", "printf '__ZT_BASHRC__\\n'\n"),
            ],
        ) else {
            return;
        };
        assert!(text.contains("__ZT_USER_PROFILE__"));
        assert!(!text.contains("__ZT_BASHRC__"));
    }

    #[test]
    fn bash_rc_wrapper_start_dir_end_to_end() {
        // 1. Existing directory (with space and apostrophe) lands there and reports it via OSC 7.
        let Some((text, expected)) = run_bash_rc_wrapper_fixture_with_start_dir(
            "start-dir-existing",
            &[(".bashrc", "printf '__ZT_BASHRC__\\n'\n")],
            BashFixtureStartDir::ExistingSubdir("work's dir"),
        ) else {
            return;
        };
        assert!(text.contains("__ZT_BASHRC__"));
        assert!(expected.ends_with("/work's dir"));

        // 2. Deleted/nonexistent directory fails silently and lands in $HOME.
        let Some((text, expected_home)) = run_bash_rc_wrapper_fixture_with_start_dir(
            "start-dir-missing",
            &[],
            BashFixtureStartDir::LiteralMissing("/nonexistent-zterm-issue47-dir"),
        ) else {
            return;
        };
        assert!(text.contains(&format!("__ZT_PWD__{expected_home}")));

        // 3. Injection payload `/tmp/x';printf __ZT_INJECTED__` must never execute
        // the injected command and must fall back cleanly to $HOME.
        let Some((text, expected_home)) = run_bash_rc_wrapper_fixture_with_start_dir(
            "start-dir-injection",
            &[],
            BashFixtureStartDir::LiteralMissing("/tmp/x';printf __ZT_INJECTED__"),
        ) else {
            return;
        };
        assert!(
            !text.contains("__ZT_INJECTED__"),
            "injection payload must never execute: {text}"
        );
        assert!(text.contains(&format!("__ZT_PWD__{expected_home}")));

        // 4. Hostile ~/.bashrc defining a cd() function, a cd alias, and `set -e`:
        // `builtin cd -- '...' 2>/dev/null || :` must bypass the custom cd
        // function/alias on an existing startDir, and must not abort cleanup
        // under `set -e` on a nonexistent startDir.
        let hostile_bashrc = concat!(
            "shopt -s expand_aliases\n",
            "cd() { printf '__ZT_HOSTILE_CD_FN__\\n'; }\n",
            "alias cd='printf __ZT_HOSTILE_CD_ALIAS__\\\\n'\n",
            "set -e\n",
        );
        let Some((text, expected)) = run_bash_rc_wrapper_fixture_with_start_dir(
            "start-dir-hostile-cd-existing",
            &[(".bashrc", hostile_bashrc)],
            BashFixtureStartDir::ExistingSubdir("safe-target"),
        ) else {
            return;
        };
        assert!(expected.ends_with("/safe-target"));
        assert!(
            !text.contains("__ZT_HOSTILE_CD_FN__"),
            "wrapper must bypass user cd() function: {text}"
        );
        assert!(
            !text.contains("__ZT_HOSTILE_CD_ALIAS__"),
            "wrapper must bypass user cd alias: {text}"
        );

        let Some((text, expected_home)) = run_bash_rc_wrapper_fixture_with_start_dir(
            "start-dir-hostile-cd-missing-errexit",
            &[(".bashrc", hostile_bashrc)],
            BashFixtureStartDir::LiteralMissing("/nonexistent-zterm-errexit-dir"),
        ) else {
            return;
        };
        assert!(
            !text.contains("__ZT_HOSTILE_CD_FN__"),
            "wrapper must bypass user cd() function on missing target: {text}"
        );
        assert!(
            !text.contains("__ZT_HOSTILE_CD_ALIAS__"),
            "wrapper must bypass user cd alias on missing target: {text}"
        );
        assert!(text.contains(&format!("__ZT_PWD__{expected_home}")));
    }

    #[test]
    fn bash_rc_wrapper_cleans_up_before_profile_runs_and_on_early_exit() {
        // 1. Lines 1-2 delete the temporary rcfile and both private directories
        // BEFORE ~/.bash_profile executes, so slow profiles never trigger a
        // false post-start residue alert.
        let profile_check = concat!(
            "if [ ! -e \"$_ZT_FIXTURE_RC\" ] && [ ! -e \"$_ZT_FIXTURE_OUTER\" ]; then\n",
            "  printf '__ZT_CLEANED_BEFORE_PROFILE__\\n'\n",
            "else\n",
            "  printf '__ZT_STILL_ON_DISK__\\n'\n",
            "fi\n",
        );
        let Some((text, _)) = run_bash_rc_wrapper_fixture(
            "early-cleanup-before-profile",
            &[(".bash_profile", profile_check)],
        ) else {
            return;
        };
        assert!(
            text.contains("__ZT_CLEANED_BEFORE_PROFILE__"),
            "wrapper must remove itself before ~/.bash_profile executes: {text}"
        );
        assert!(
            !text.contains("__ZT_STILL_ON_DISK__"),
            "wrapper file or directory must already be gone during ~/.bash_profile: {text}"
        );

        // 2. Even if ~/.bash_profile exits/execs early (never reaching the end
        // of the wrapper), the fixture asserts rcfile + both dirs are gone.
        let Some((text, _)) = run_bash_rc_wrapper_fixture_inner(
            "early-cleanup-profile-exit",
            &[(".bash_profile", "printf '__ZT_EARLY_EXIT__\\n'\nexit 0\n")],
            BashFixtureStartDir::None,
            true,
        ) else {
            return;
        };
        assert!(text.contains("__ZT_EARLY_EXIT__"));
        assert!(
            !text.contains("__ZT_COLOR__truecolor"),
            "profile exited before trailing wrapper lines ran"
        );
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_cleans_and_reports_when_bypassed() {
        let root = wrapper_test_root("verify-wrapper-bypassed");
        std::fs::write(
            root.join("etc").join("passwd"),
            "tester:x:1000:1000::/home/tester:/bin/zsh\n",
        )
        .unwrap();
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let cwd = Arc::new(Mutex::new(None::<String>));
        let disconnected = Arc::new(AtomicBool::new(false));
        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = verify_cwd_wrapper_consumed(
            paths,
            cwd,
            disconnected,
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(10),
            ),
            shutdown_rx,
        )
        .await;

        assert_eq!(outcome, WrapperVerifyOutcome::BypassedAndCleaned);
        assert!(
            !root_path(&root, &file_path).exists(),
            "bypassed wrapper file must be deleted"
        );
        assert!(
            !root_path(&root, &inner_dir).exists(),
            "bypassed inner dir must be deleted"
        );
        assert!(
            !root_path(&root, &outer_dir).exists(),
            "bypassed outer dir must be deleted"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_reports_consumed_when_shell_removed_file() {
        let root = wrapper_test_root("verify-wrapper-consumed");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        // Simulate normal shell startup deleting the wrapper before the probe fires.
        std::fs::remove_file(root_path(&root, &file_path)).unwrap();
        std::fs::remove_dir(root_path(&root, &inner_dir)).unwrap();
        std::fs::remove_dir(root_path(&root, &outer_dir)).unwrap();

        let cwd = Arc::new(Mutex::new(None::<String>));
        let disconnected = Arc::new(AtomicBool::new(false));
        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = verify_cwd_wrapper_consumed(
            paths,
            cwd,
            disconnected,
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(100),
            ),
            shutdown_rx,
        )
        .await;

        assert_eq!(outcome, WrapperVerifyOutcome::Consumed);
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_cleans_silently_when_cwd_already_reported() {
        let root = wrapper_test_root("verify-wrapper-cwd-present");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let cwd = Arc::new(Mutex::new(Some("/home/tester".to_string())));
        let disconnected = Arc::new(AtomicBool::new(false));
        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = verify_cwd_wrapper_consumed(
            paths,
            cwd,
            disconnected,
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(10),
            ),
            shutdown_rx,
        )
        .await;

        assert_eq!(
            outcome,
            WrapperVerifyOutcome::Inconclusive,
            "existing OSC 7/1337 CWD report must suppress unavailable notification"
        );
        assert!(
            !root_path(&root, &outer_dir).exists(),
            "leftover wrapper files and dirs must still be cleaned up silently"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_early_shutdown_wakes_and_cleans_silently() {
        let root = wrapper_test_root("verify-wrapper-early-shutdown");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let cwd = Arc::new(Mutex::new(None::<String>));
        let disconnected = Arc::new(AtomicBool::new(false));
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let _ = shutdown_tx.send(());

        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            verify_cwd_wrapper_consumed(
                paths,
                cwd,
                disconnected,
                SSH_CWD_WRAPPER_VERIFY_TIMING,
                shutdown_rx,
            ),
        )
        .await
        .expect("early shutdown must wake probe immediately without waiting for poll window");

        assert_eq!(outcome, WrapperVerifyOutcome::Inconclusive);
        assert!(
            !root_path(&root, &outer_dir).exists(),
            "early shutdown must still clean unconsumed wrapper files and dirs"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_cleans_silently_when_already_disconnected() {
        let root = wrapper_test_root("verify-wrapper-disconnected");
        let (sftp, _failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let cwd = Arc::new(Mutex::new(None::<String>));
        let disconnected = Arc::new(AtomicBool::new(true));
        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            verify_cwd_wrapper_consumed(
                paths,
                cwd,
                disconnected,
                WrapperVerifyTiming::for_test(
                    std::time::Duration::from_millis(10),
                    std::time::Duration::from_secs(60),
                ),
                shutdown_rx,
            ),
        )
        .await
        .expect(
            "already-disconnected session must clean on first poll without waiting for timeout",
        );

        assert_eq!(outcome, WrapperVerifyOutcome::Inconclusive);
        assert!(
            !root_path(&root, &outer_dir).exists(),
            "disconnected session must clean leftover wrapper silently"
        );
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_returns_inconclusive_on_sftp_errors() {
        // 1. Non-NoSuchFile SFTP Status error (PermissionDenied) must be inconclusive.
        let root_status = wrapper_test_root("verify-wrapper-lstat-denied");
        let (sftp, failures) = test_sftp_session(root_status.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let rc_file = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");
        failures.fail_every_lstat();

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            verify_cwd_wrapper_consumed(
                paths,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                WrapperVerifyTiming::for_test(
                    std::time::Duration::from_millis(10),
                    std::time::Duration::from_secs(60),
                ),
                shutdown_rx,
            ),
        )
        .await
        .expect("SFTP error must return inconclusive on first poll without waiting for timeout");
        assert_eq!(outcome, WrapperVerifyOutcome::Inconclusive);
        assert!(
            root_path(&root_status, &rc_file).exists(),
            "inconclusive PermissionDenied probe must leave wrapper file untouched"
        );
        assert!(
            root_path(&root_status, &outer_dir).exists(),
            "inconclusive PermissionDenied probe must leave wrapper dirs untouched"
        );
        std::fs::remove_dir_all(&root_status).ok();

        // 2. Dead/closed SFTP channel must be inconclusive.
        let root_dead = wrapper_test_root("verify-wrapper-dead-sftp");
        let dead = Arc::new(dead_sftp_session(root_dead.clone()).await);
        let paths = DeployedWrapperPaths::new(
            dead,
            vec!["/tmp/.zterm-dead/w".into(), "/tmp/.zterm-dead".into()],
            vec!["/tmp/.zterm-dead/w/.zshenv".into()],
        );
        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            verify_cwd_wrapper_consumed(
                paths,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                WrapperVerifyTiming::for_test(
                    std::time::Duration::from_millis(10),
                    std::time::Duration::from_secs(60),
                ),
                shutdown_rx,
            ),
        )
        .await
        .expect(
            "dead SFTP channel must return inconclusive on first poll without waiting for timeout",
        );
        assert_eq!(outcome, WrapperVerifyOutcome::Inconclusive);
        std::fs::remove_dir_all(&root_dead).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_polls_until_slow_shell_deletes_wrapper() {
        // 1. Direct verify_cwd_wrapper_consumed: leaves the wrapper intact past
        // the first polling interval and returns Consumed once the slow shell
        // removes its files before timeout.
        let root = wrapper_test_root("verify-wrapper-slow-shell-direct");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let timing = WrapperVerifyTiming::for_test(
            std::time::Duration::from_millis(40),
            SSH_CWD_WRAPPER_VERIFY_TIMEOUT,
        );
        let handle = tokio::spawn(verify_cwd_wrapper_consumed(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            timing,
            shutdown_rx,
        ));

        // Waiting for the second lstat proves tick 1 completed without deleting
        // the wrapper and the loop continued polling.
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures.wait_for_lstat_count(2),
        )
        .await
        .expect("verifier must poll past the first interval before timeout");
        assert!(
            root_path(&root, &file_path).exists(),
            "wrapper file must remain on disk past the first poll interval"
        );
        assert!(
            root_path(&root, &outer_dir).exists(),
            "wrapper dirs must remain on disk past the first poll interval"
        );

        // Simulate the slow remote shell finally starting and self-deleting its wrapper.
        std::fs::remove_file(root_path(&root, &file_path)).unwrap();
        std::fs::remove_dir(root_path(&root, &inner_dir)).unwrap();
        std::fs::remove_dir(root_path(&root, &outer_dir)).unwrap();

        let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), handle)
            .await
            .expect("verifier must observe Absent promptly after slow shell deletes wrapper")
            .expect("verify task must not panic");
        assert_eq!(outcome, WrapperVerifyOutcome::Consumed);
        drop(_shutdown_tx);
        std::fs::remove_dir_all(&root).ok();

        // 2. Through CwdWrapperVerifier::spawn: slow-shell consumption leaves
        // files untouched during interim polls and never fires on_bypassed.
        let root_v = wrapper_test_root("verify-wrapper-slow-shell-verifier");
        let (sftp_v, failures_v) = test_sftp_session(root_v.clone()).await;
        let mut wrapper_v = Some(
            prepare_cwd_wrapper(Arc::new(sftp_v), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_v = wrapper_v.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_v = settle_cwd_wrapper(&mut wrapper_v, false, true)
            .await
            .expect("settled wrapper paths");

        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = Arc::clone(&fired);
        let mut verifier = CwdWrapperVerifier::spawn(
            paths_v,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            timing,
            move || {
                fired_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures_v.wait_for_lstat_count(2),
        )
        .await
        .expect("spawned verifier must poll past the first interval");
        assert!(
            root_path(&root_v, &file_v).exists(),
            "spawned verifier must leave wrapper intact before timeout"
        );
        assert!(
            !fired.load(std::sync::atomic::Ordering::SeqCst),
            "on_bypassed must not fire during interim polls"
        );

        std::fs::remove_file(root_path(&root_v, &file_v)).unwrap();
        std::fs::remove_dir(root_path(&root_v, &inner_v)).unwrap();
        std::fs::remove_dir(root_path(&root_v, &outer_v)).unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(5), &mut verifier.task)
            .await
            .expect("verifier task must exit cleanly once slow shell removes wrapper")
            .expect("verifier task must not panic");
        drop(verifier);
        assert!(
            !fired.load(std::sync::atomic::Ordering::SeqCst),
            "slow-shell wrapper consumption must not fire on_bypassed"
        );
        std::fs::remove_dir_all(&root_v).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_cleans_and_notifies_after_full_timeout() {
        let timing = WrapperVerifyTiming::for_test(
            std::time::Duration::from_millis(25),
            std::time::Duration::from_millis(150),
        );

        // 1. Direct verify_cwd_wrapper_consumed: waits through the full timeout
        // window, then cleans file and dirs and returns BypassedAndCleaned.
        let root = wrapper_test_root("verify-wrapper-full-timeout-direct");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let started = tokio::time::Instant::now();
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            verify_cwd_wrapper_consumed(
                paths,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                timing,
                shutdown_rx,
            ),
        )
        .await
        .expect("full-timeout bypass must complete promptly after timeout expires");
        let elapsed = started.elapsed();

        assert_eq!(outcome, WrapperVerifyOutcome::BypassedAndCleaned);
        assert!(
            elapsed >= timing.timeout,
            "verifier must not declare bypass before full timeout ({elapsed:?} < {:?})",
            timing.timeout
        );
        assert!(failures.lstat_count() >= 1);
        assert!(!root_path(&root, &file_path).exists());
        assert!(!root_path(&root, &inner_dir).exists());
        assert!(!root_path(&root, &outer_dir).exists());
        std::fs::remove_dir_all(&root).ok();

        // 2. Through CwdWrapperVerifier::spawn: fires on_bypassed after timeout
        // and removes all wrapper files and directories.
        let root_v = wrapper_test_root("verify-wrapper-full-timeout-verifier");
        let (sftp_v, _failures_v) = test_sftp_session(root_v.clone()).await;
        let mut wrapper_v = Some(
            prepare_cwd_wrapper(Arc::new(sftp_v), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_v = wrapper_v.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_v = settle_cwd_wrapper(&mut wrapper_v, false, true)
            .await
            .expect("settled wrapper paths");

        let (notified_tx, notified_rx) = oneshot::channel::<()>();
        let started_v = tokio::time::Instant::now();
        let verifier = CwdWrapperVerifier::spawn(
            paths_v,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            timing,
            move || {
                let _ = notified_tx.send(());
            },
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), notified_rx)
            .await
            .expect("full-timeout bypass must fire on_bypassed")
            .expect("callback fired");
        assert!(
            started_v.elapsed() >= timing.timeout,
            "on_bypassed must not fire before full timeout expires"
        );
        verifier.finish().await;
        assert!(!root_path(&root_v, &file_v).exists());
        assert!(!root_path(&root_v, &inner_v).exists());
        assert!(!root_path(&root_v, &outer_v).exists());
        std::fs::remove_dir_all(&root_v).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_zero_interval_runs_single_shot() {
        let root = wrapper_test_root("verify-wrapper-zero-interval");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        let timing = WrapperVerifyTiming::for_test(
            std::time::Duration::ZERO,
            std::time::Duration::from_millis(20),
        );
        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let started = tokio::time::Instant::now();
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            verify_cwd_wrapper_consumed(
                paths,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                timing,
                shutdown_rx,
            ),
        )
        .await
        .expect("zero-interval timing must finish after a single timeout sleep");

        assert_eq!(outcome, WrapperVerifyOutcome::BypassedAndCleaned);
        assert!(started.elapsed() >= timing.timeout);
        assert_eq!(
            failures.lstat_count(),
            1,
            "zero interval must collapse to a single-shot probe without busy-looping"
        );
        assert!(!root_path(&root, &file_path).exists());
        assert!(!root_path(&root, &inner_dir).exists());
        assert!(!root_path(&root, &outer_dir).exists());
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn cwd_wrapper_verifier_finish_wakes_immediately_mid_poll() {
        // 1. Production 5s/60s polling window: finish() wakes immediately
        // without waiting for either the 5s tick or the 60s timeout.
        let root_prod = wrapper_test_root("verifier-finish-prod-window");
        let (sftp_prod, failures_prod) = test_sftp_session(root_prod.clone()).await;
        let mut wrapper_prod = Some(
            prepare_cwd_wrapper(Arc::new(sftp_prod), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_prod = wrapper_prod.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_prod = wrapper_prod.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_prod = wrapper_prod.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_prod = settle_cwd_wrapper(&mut wrapper_prod, false, true)
            .await
            .expect("settled wrapper paths");

        let fired_prod = Arc::new(AtomicBool::new(false));
        let fired_prod_cb = Arc::clone(&fired_prod);
        let verifier_prod = CwdWrapperVerifier::spawn(
            paths_prod,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            SSH_CWD_WRAPPER_VERIFY_TIMING,
            move || {
                fired_prod_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert_eq!(
            failures_prod.lstat_count(),
            0,
            "verifier must still be waiting on the first 5s interval"
        );
        tokio::time::timeout(std::time::Duration::from_secs(3), verifier_prod.finish())
            .await
            .expect("finish() must wake immediately during the 5s/60s polling window");
        assert!(!root_path(&root_prod, &file_prod).exists());
        assert!(!root_path(&root_prod, &inner_prod).exists());
        assert!(!root_path(&root_prod, &outer_prod).exists());
        assert!(
            !fired_prod.load(std::sync::atomic::Ordering::SeqCst),
            "early teardown must not fire on_bypassed"
        );
        std::fs::remove_dir_all(&root_prod).ok();

        // 2. Direct verify_cwd_wrapper_consumed with disconnected=false: once
        // multiple polling ticks have observed Present under a 60s timeout,
        // signalling shutdown_tx wakes the pinned &mut shutdown_rx branch on a
        // subsequent loop iteration (lstat_count >= 3), cleans residue, and
        // returns Inconclusive without waiting for the 60s timeout.
        let root_direct = wrapper_test_root("verify-wrapper-mid-poll-shutdown-rx");
        let (sftp_direct, failures_direct) = test_sftp_session(root_direct.clone()).await;
        let mut wrapper_direct = Some(
            prepare_cwd_wrapper(Arc::new(sftp_direct), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_direct = wrapper_direct.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_direct = wrapper_direct.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_direct = wrapper_direct.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_direct = settle_cwd_wrapper(&mut wrapper_direct, false, true)
            .await
            .expect("settled wrapper paths");

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let direct_handle = tokio::spawn(verify_cwd_wrapper_consumed(
            paths_direct,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(20),
                SSH_CWD_WRAPPER_VERIFY_TIMEOUT,
            ),
            shutdown_rx,
        ));
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures_direct.wait_for_lstat_count(2),
        )
        .await
        .expect("direct verifier must complete earlier polling ticks before shutdown");
        assert!(
            root_path(&root_direct, &file_direct).exists(),
            "wrapper must remain on disk while polling before shutdown_tx fires"
        );
        let _ = shutdown_tx.send(());

        let direct_outcome = tokio::time::timeout(std::time::Duration::from_secs(5), direct_handle)
            .await
            .expect("pinned shutdown_rx must wake mid-poll without waiting for 60s timeout")
            .expect("verify task must not panic");
        assert_eq!(direct_outcome, WrapperVerifyOutcome::Inconclusive);
        assert!(
            failures_direct.lstat_count() >= 3,
            "tick 2 must loop into iteration 3+ where pinned shutdown_rx triggers the final probe (got {})",
            failures_direct.lstat_count()
        );
        assert!(!root_path(&root_direct, &file_direct).exists());
        assert!(!root_path(&root_direct, &inner_direct).exists());
        assert!(!root_path(&root_direct, &outer_direct).exists());
        std::fs::remove_dir_all(&root_direct).ok();

        // 3. CwdWrapperVerifier::finish() mid-poll after earlier Present ticks:
        // finishes promptly under a 60s timeout, removes wrapper residue, and
        // suppresses on_bypassed.
        let root_mid = wrapper_test_root("verifier-finish-mid-poll");
        let (sftp_mid, failures_mid) = test_sftp_session(root_mid.clone()).await;
        let mut wrapper_mid = Some(
            prepare_cwd_wrapper(Arc::new(sftp_mid), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_mid = wrapper_mid.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_mid = wrapper_mid.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_mid = wrapper_mid.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_mid = settle_cwd_wrapper(&mut wrapper_mid, false, true)
            .await
            .expect("settled wrapper paths");

        let fired_mid = Arc::new(AtomicBool::new(false));
        let fired_mid_cb = Arc::clone(&fired_mid);
        let verifier_mid = CwdWrapperVerifier::spawn(
            paths_mid,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(20),
                SSH_CWD_WRAPPER_VERIFY_TIMEOUT,
            ),
            move || {
                fired_mid_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures_mid.wait_for_lstat_count(2),
        )
        .await
        .expect("verifier must complete earlier polling ticks before teardown");
        assert!(
            root_path(&root_mid, &file_mid).exists(),
            "wrapper must still exist on disk before mid-poll teardown"
        );
        assert!(!fired_mid.load(std::sync::atomic::Ordering::SeqCst));

        tokio::time::timeout(std::time::Duration::from_secs(3), verifier_mid.finish())
            .await
            .expect("finish() mid-poll must wake immediately without waiting for 60s timeout");
        assert!(!root_path(&root_mid, &file_mid).exists());
        assert!(!root_path(&root_mid, &inner_mid).exists());
        assert!(!root_path(&root_mid, &outer_mid).exists());
        assert!(
            !fired_mid.load(std::sync::atomic::Ordering::SeqCst),
            "mid-poll teardown must not fire on_bypassed"
        );
        std::fs::remove_dir_all(&root_mid).ok();
    }

    #[tokio::test]
    async fn cwd_wrapper_verifier_notifies_live_bypass_and_suppresses_when_ending() {
        // Live session with bypassed wrapper triggers the callback once and cleans disk.
        let root_live = wrapper_test_root("verifier-live-bypass");
        let (sftp, _failures) = test_sftp_session(root_live.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_live = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled paths");
        let (notified_tx, notified_rx) = oneshot::channel::<()>();
        let verifier = CwdWrapperVerifier::spawn(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(10),
            ),
            move || {
                let _ = notified_tx.send(());
            },
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), notified_rx)
            .await
            .expect("live bypass must invoke notification callback")
            .expect("callback fired");
        verifier.finish().await;
        assert!(!root_path(&root_live, &outer_live).exists());
        std::fs::remove_dir_all(&root_live).ok();

        // Session marked ending before probe fires cleans up silently without callback.
        let root_ending = wrapper_test_root("verifier-ending-suppress");
        let (sftp, _failures) = test_sftp_session(root_ending.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_ending = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled paths");
        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = Arc::clone(&fired);
        let verifier = CwdWrapperVerifier::spawn(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            SSH_CWD_WRAPPER_VERIFY_TIMING,
            move || {
                fired_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        verifier.mark_ending();
        verifier.finish().await;
        assert!(!fired.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!root_path(&root_ending, &outer_ending).exists());
        std::fs::remove_dir_all(&root_ending).ok();
    }

    #[tokio::test]
    async fn cwd_wrapper_verifier_suppresses_when_disconnected_announced_and_cleans_on_drop() {
        // 1. When disconnected_announced is already true, leftover wrapper is
        // cleaned up silently without invoking on_bypassed.
        let root_announced = wrapper_test_root("verifier-disconnected-announced");
        let (sftp, _failures) = test_sftp_session(root_announced.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_announced = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled paths");
        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = Arc::clone(&fired);
        let verifier = CwdWrapperVerifier::spawn(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(true)),
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(10),
                std::time::Duration::from_millis(10),
            ),
            move || {
                fired_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while root_path(&root_announced, &outer_announced).exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("verifier must clean up leftover wrapper even when disconnect was announced");
        verifier.finish().await;
        assert!(
            !fired.load(std::sync::atomic::Ordering::SeqCst),
            "disconnected_announced must suppress the unavailable callback"
        );
        std::fs::remove_dir_all(&root_announced).ok();

        // 2. Dropping CwdWrapperVerifier without calling finish() wakes the
        // long polling window immediately, cleans disk, and suppresses on_bypassed.
        let root_drop = wrapper_test_root("verifier-drop-cleanup");
        let (sftp, _failures) = test_sftp_session(root_drop.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let outer_drop = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled paths");
        let fired_drop = Arc::new(AtomicBool::new(false));
        let fired_drop_cb = Arc::clone(&fired_drop);
        let verifier = CwdWrapperVerifier::spawn(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            SSH_CWD_WRAPPER_VERIFY_TIMING,
            move || {
                fired_drop_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        drop(verifier);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while root_path(&root_drop, &outer_drop).exists() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("Drop must wake the verifier immediately and remove leftover wrapper");
        assert!(
            !fired_drop.load(std::sync::atomic::Ordering::SeqCst),
            "Drop teardown must suppress the unavailable callback"
        );
        std::fs::remove_dir_all(&root_drop).ok();
    }

    #[test]
    fn classify_wrapper_lstat_error_distinguishes_absent_timeout_and_fatal() {
        use russh_sftp::client::error::Error;
        let not_found = russh_sftp::protocol::Status {
            id: 0,
            status_code: russh_sftp::protocol::StatusCode::NoSuchFile,
            error_message: "no such file".to_string(),
            language_tag: String::new(),
        };
        let denied = russh_sftp::protocol::Status {
            id: 0,
            status_code: russh_sftp::protocol::StatusCode::PermissionDenied,
            error_message: "permission denied".to_string(),
            language_tag: String::new(),
        };
        assert_eq!(
            classify_wrapper_lstat_error(&Error::Status(not_found)),
            WrapperLstatErrorKind::Absent
        );
        assert_eq!(
            classify_wrapper_lstat_error(&Error::Timeout),
            WrapperLstatErrorKind::TimedOut
        );
        assert_eq!(
            classify_wrapper_lstat_error(&Error::Status(denied)),
            WrapperLstatErrorKind::Failed
        );
        assert_eq!(
            classify_wrapper_lstat_error(&Error::IO("broken pipe".into())),
            WrapperLstatErrorKind::Failed
        );
        assert_eq!(
            classify_wrapper_lstat_error(&Error::UnexpectedBehavior("session closed".into())),
            WrapperLstatErrorKind::Failed
        );
    }

    #[tokio::test]
    async fn probe_deployed_wrapper_files_returns_timed_out_while_lstat_is_held() {
        let root = wrapper_test_root("probe-wrapper-notify-timeout");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");

        failures.block_next_lstat();
        let state =
            probe_deployed_wrapper_files(&paths, std::time::Duration::from_millis(100)).await;
        assert_eq!(state, WrapperProbeState::TimedOut);
        assert!(
            failures.lstat_block_reached(),
            "lstat request must be actively held server-side when probe_timeout expires"
        );

        failures.release_blocked_lstat();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures.wait_for_lstat_count(1),
        )
        .await
        .expect("released lstat must finish cleanly");

        // Confirm dropping the timed-out future did not poison the SftpSession.
        let next_state = probe_deployed_wrapper_files(&paths, SSH_SHELL_CLEANUP_TIMEOUT).await;
        assert_eq!(next_state, WrapperProbeState::Present);
        std::fs::remove_dir_all(&root).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_retries_after_lstat_timeout_and_cleans_present_at_deadline(
    ) {
        let timing = WrapperVerifyTiming::for_test(
            std::time::Duration::from_millis(340),
            std::time::Duration::from_millis(1500),
        )
        .with_probe_timeout(std::time::Duration::from_millis(150));

        // 1. Direct verify_cwd_wrapper_consumed: first two lstat probes time
        // out, subsequent probe confirms Present, and deadline expiration
        // cleans up the leftover wrapper and reports BypassedAndCleaned.
        let root = wrapper_test_root("verify-wrapper-timeout-then-present-direct");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");
        failures.delay_next_lstats(2, std::time::Duration::from_millis(290));

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let handle = tokio::spawn(verify_cwd_wrapper_consumed(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            timing,
            shutdown_rx,
        ));

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures.wait_for_lstat_count(2),
        )
        .await
        .expect("both timed-out lstat probes must run before deadline");
        assert!(
            root_path(&root, &file_path).exists(),
            "wrapper file must remain untouched after transient lstat timeouts"
        );
        assert!(
            root_path(&root, &outer_dir).exists(),
            "wrapper dirs must remain untouched after transient lstat timeouts"
        );

        let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), handle)
            .await
            .expect("verifier must finish cleanly at deadline")
            .expect("verify task must not panic");
        assert_eq!(outcome, WrapperVerifyOutcome::BypassedAndCleaned);
        assert!(
            failures.lstat_count() >= 3,
            "verifier must continue polling after earlier probe timeouts (got {})",
            failures.lstat_count()
        );
        assert!(!root_path(&root, &file_path).exists());
        assert!(!root_path(&root, &inner_dir).exists());
        assert!(!root_path(&root, &outer_dir).exists());
        std::fs::remove_dir_all(&root).ok();

        // 2. Through CwdWrapperVerifier::spawn: recovers from early timeouts,
        // cleans at deadline when Present, and triggers on_bypassed.
        let root_v = wrapper_test_root("verify-wrapper-timeout-then-present-verifier");
        let (sftp_v, failures_v) = test_sftp_session(root_v.clone()).await;
        let mut wrapper_v = Some(
            prepare_cwd_wrapper(Arc::new(sftp_v), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_v = wrapper_v.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_v = settle_cwd_wrapper(&mut wrapper_v, false, true)
            .await
            .expect("settled wrapper paths");
        failures_v.delay_next_lstats(2, std::time::Duration::from_millis(290));

        let (notified_tx, notified_rx) = oneshot::channel::<()>();
        let verifier = CwdWrapperVerifier::spawn(
            paths_v,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            timing,
            move || {
                let _ = notified_tx.send(());
            },
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), notified_rx)
            .await
            .expect("verifier must recover from probe timeouts and emit on_bypassed")
            .expect("callback fired");
        verifier.finish().await;
        assert!(failures_v.lstat_count() >= 3);
        assert!(!root_path(&root_v, &file_v).exists());
        assert!(!root_path(&root_v, &inner_v).exists());
        assert!(!root_path(&root_v, &outer_v).exists());
        std::fs::remove_dir_all(&root_v).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_retries_after_lstat_timeout_until_consumed() {
        let timing = WrapperVerifyTiming::for_test(
            std::time::Duration::from_millis(340),
            SSH_CWD_WRAPPER_VERIFY_TIMEOUT,
        )
        .with_probe_timeout(std::time::Duration::from_millis(150));

        // 1. Direct verify_cwd_wrapper_consumed: first lstat times out, then
        // slow shell deletes wrapper and next poll returns Consumed quickly.
        let root = wrapper_test_root("verify-wrapper-timeout-then-consumed-direct");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");
        failures.delay_next_lstats(1, std::time::Duration::from_millis(290));

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let handle = tokio::spawn(verify_cwd_wrapper_consumed(
            paths,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            timing,
            shutdown_rx,
        ));

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures.wait_for_lstat_count(1),
        )
        .await
        .expect("first timed-out probe must complete server-side");
        assert!(root_path(&root, &file_path).exists());
        assert!(root_path(&root, &outer_dir).exists());

        std::fs::remove_file(root_path(&root, &file_path)).unwrap();
        std::fs::remove_dir(root_path(&root, &inner_dir)).unwrap();
        std::fs::remove_dir(root_path(&root, &outer_dir)).unwrap();

        let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), handle)
            .await
            .expect("verifier must observe Absent after recovering from lstat timeout")
            .expect("verify task must not panic");
        assert_eq!(outcome, WrapperVerifyOutcome::Consumed);
        assert!(failures.lstat_count() >= 2);
        std::fs::remove_dir_all(&root).ok();

        // 2. Through CwdWrapperVerifier::spawn: recovers from timeout, observes
        // slow-shell consumption, and suppresses on_bypassed.
        let root_v = wrapper_test_root("verify-wrapper-timeout-then-consumed-verifier");
        let (sftp_v, failures_v) = test_sftp_session(root_v.clone()).await;
        let mut wrapper_v = Some(
            prepare_cwd_wrapper(Arc::new(sftp_v), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_v = wrapper_v.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_v = settle_cwd_wrapper(&mut wrapper_v, false, true)
            .await
            .expect("settled wrapper paths");
        failures_v.delay_next_lstats(1, std::time::Duration::from_millis(290));

        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = Arc::clone(&fired);
        let mut verifier = CwdWrapperVerifier::spawn(
            paths_v,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            timing,
            move || {
                fired_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures_v.wait_for_lstat_count(1),
        )
        .await
        .expect("first timed-out probe must complete server-side");
        assert!(root_path(&root_v, &file_v).exists());

        std::fs::remove_file(root_path(&root_v, &file_v)).unwrap();
        std::fs::remove_dir(root_path(&root_v, &inner_v)).unwrap();
        std::fs::remove_dir(root_path(&root_v, &outer_v)).unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(5), &mut verifier.task)
            .await
            .expect("verifier must finish once slow shell consumes wrapper")
            .expect("verifier task must not panic");
        drop(verifier);
        assert!(!fired.load(std::sync::atomic::Ordering::SeqCst));
        std::fs::remove_dir_all(&root_v).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_persistent_timeout_cleans_silently_at_deadline_and_on_shutdown(
    ) {
        let deadline_timing = WrapperVerifyTiming::for_test(
            std::time::Duration::from_millis(340),
            std::time::Duration::from_millis(800),
        )
        .with_probe_timeout(std::time::Duration::from_millis(150));

        // 1. Direct verify_cwd_wrapper_consumed: when every probe times out up
        // to the deadline without ever confirming Present, perform bounded
        // cleanup and return Inconclusive silently (no false bypass notice).
        let root = wrapper_test_root("verify-wrapper-persistent-timeout-direct");
        let (sftp, failures) = test_sftp_session(root.clone()).await;
        let mut wrapper = Some(
            prepare_cwd_wrapper(Arc::new(sftp), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_dir = wrapper.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_path = wrapper.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths = settle_cwd_wrapper(&mut wrapper, false, true)
            .await
            .expect("settled wrapper paths");
        failures.delay_next_lstats(10, std::time::Duration::from_millis(320));

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            verify_cwd_wrapper_consumed(
                paths,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                deadline_timing,
                shutdown_rx,
            ),
        )
        .await
        .expect("persistent timeout must settle at deadline");

        assert_eq!(outcome, WrapperVerifyOutcome::Inconclusive);
        assert!(
            failures.lstat_count() >= 2,
            "must poll across the window before deadline cleanup (got {})",
            failures.lstat_count()
        );
        assert!(!root_path(&root, &file_path).exists());
        assert!(!root_path(&root, &inner_dir).exists());
        assert!(!root_path(&root, &outer_dir).exists());
        std::fs::remove_dir_all(&root).ok();

        // 2. Through CwdWrapperVerifier::spawn: persistent timeout cleans up
        // silently without invoking on_bypassed.
        let root_v = wrapper_test_root("verify-wrapper-persistent-timeout-verifier");
        let (sftp_v, failures_v) = test_sftp_session(root_v.clone()).await;
        let mut wrapper_v = Some(
            prepare_cwd_wrapper(Arc::new(sftp_v), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_v = wrapper_v.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_v = wrapper_v.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_v = settle_cwd_wrapper(&mut wrapper_v, false, true)
            .await
            .expect("settled wrapper paths");
        failures_v.delay_next_lstats(10, std::time::Duration::from_millis(320));

        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = Arc::clone(&fired);
        let mut verifier = CwdWrapperVerifier::spawn(
            paths_v,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            deadline_timing,
            move || {
                fired_cb.store(true, std::sync::atomic::Ordering::SeqCst);
            },
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), &mut verifier.task)
            .await
            .expect("persistent-timeout verifier must finish at deadline")
            .expect("verifier task must not panic");
        drop(verifier);
        assert!(
            !fired.load(std::sync::atomic::Ordering::SeqCst),
            "persistent probe timeouts must never emit false WrapperNotLoaded notice"
        );
        assert!(!root_path(&root_v, &file_v).exists());
        assert!(!root_path(&root_v, &inner_v).exists());
        assert!(!root_path(&root_v, &outer_v).exists());
        std::fs::remove_dir_all(&root_v).ok();

        // 3. Shutdown wake during/after probe timeout cleans up and returns
        // Inconclusive immediately without re-polling completed shutdown_rx.
        let root_sd = wrapper_test_root("verify-wrapper-timeout-shutdown");
        let (sftp_sd, failures_sd) = test_sftp_session(root_sd.clone()).await;
        let mut wrapper_sd = Some(
            prepare_cwd_wrapper(Arc::new(sftp_sd), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_sd = wrapper_sd.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_sd = wrapper_sd.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_sd = wrapper_sd.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_sd = settle_cwd_wrapper(&mut wrapper_sd, false, true)
            .await
            .expect("settled wrapper paths");
        failures_sd.delay_next_lstats(2, std::time::Duration::from_millis(290));

        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let handle_sd = tokio::spawn(verify_cwd_wrapper_consumed(
            paths_sd,
            Arc::new(Mutex::new(None)),
            Arc::new(AtomicBool::new(false)),
            WrapperVerifyTiming::for_test(
                std::time::Duration::from_millis(340),
                SSH_CWD_WRAPPER_VERIFY_TIMEOUT,
            )
            .with_probe_timeout(std::time::Duration::from_millis(150)),
            shutdown_rx,
        ));
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            failures_sd.wait_for_lstat_count(1),
        )
        .await
        .expect("first timed-out probe must complete before shutdown");
        let _ = shutdown_tx.send(());

        let outcome_sd = tokio::time::timeout(std::time::Duration::from_secs(5), handle_sd)
            .await
            .expect("shutdown after probe timeout must wake and clean promptly")
            .expect("verify task must not panic");
        assert_eq!(outcome_sd, WrapperVerifyOutcome::Inconclusive);
        assert!(failures_sd.lstat_count() >= 2);
        assert!(!root_path(&root_sd, &file_sd).exists());
        assert!(!root_path(&root_sd, &inner_sd).exists());
        assert!(!root_path(&root_sd, &outer_sd).exists());
        std::fs::remove_dir_all(&root_sd).ok();
    }

    #[tokio::test]
    async fn verify_cwd_wrapper_consumed_deadline_cleanup_allows_slow_remove_and_rmdir() {
        // Each cleanup op (remove_file + inner rmdir + outer rmdir) takes 450ms
        // (~1.35s total > 1s SSH_SHELL_CLEANUP_TIMEOUT), verifying both Present
        // and TimedOut deadline paths finish deleting nested directories under
        // SSH_CWD_WRAPPER_DEADLINE_CLEANUP_TIMEOUT (10s).
        let op_delay = std::time::Duration::from_millis(450);

        // 1. Present at deadline: BypassedAndCleaned and full directory removal.
        let root_p = wrapper_test_root("verify-wrapper-slow-deadline-cleanup-present");
        let (sftp_p, failures_p) = test_sftp_session(root_p.clone()).await;
        let mut wrapper_p = Some(
            prepare_cwd_wrapper(Arc::new(sftp_p), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_p = wrapper_p.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_p = wrapper_p.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_p = wrapper_p.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_p = settle_cwd_wrapper(&mut wrapper_p, false, true)
            .await
            .expect("settled wrapper paths");
        failures_p.delay_cleanup_ops(op_delay);

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome_p = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            verify_cwd_wrapper_consumed(
                paths_p,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                WrapperVerifyTiming::for_test(
                    std::time::Duration::from_millis(20),
                    std::time::Duration::from_millis(20),
                ),
                shutdown_rx,
            ),
        )
        .await
        .expect("slow Present deadline cleanup must fit inside 10s deadline budget");
        assert_eq!(outcome_p, WrapperVerifyOutcome::BypassedAndCleaned);
        assert!(!root_path(&root_p, &file_p).exists());
        assert!(!root_path(&root_p, &inner_p).exists());
        assert!(!root_path(&root_p, &outer_p).exists());
        std::fs::remove_dir_all(&root_p).ok();

        // 2. TimedOut at deadline: Inconclusive and full directory removal.
        let root_t = wrapper_test_root("verify-wrapper-slow-deadline-cleanup-timeout");
        let (sftp_t, failures_t) = test_sftp_session(root_t.clone()).await;
        let mut wrapper_t = Some(
            prepare_cwd_wrapper(Arc::new(sftp_t), "tester", None, fresh_wrapper_slot())
                .await
                .expect("wrapper deployment"),
        );
        let inner_t = wrapper_t.as_ref().unwrap().cleanup.paths.dirs[0].clone();
        let outer_t = wrapper_t.as_ref().unwrap().cleanup.paths.dirs[1].clone();
        let file_t = wrapper_t.as_ref().unwrap().cleanup.paths.files[0].clone();
        let paths_t = settle_cwd_wrapper(&mut wrapper_t, false, true)
            .await
            .expect("settled wrapper paths");
        failures_t.delay_next_lstats(1, std::time::Duration::from_millis(250));
        failures_t.delay_cleanup_ops(op_delay);

        let (_shutdown_tx, shutdown_rx) = oneshot::channel();
        let outcome_t = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            verify_cwd_wrapper_consumed(
                paths_t,
                Arc::new(Mutex::new(None)),
                Arc::new(AtomicBool::new(false)),
                WrapperVerifyTiming::for_test(
                    std::time::Duration::from_millis(180),
                    std::time::Duration::from_millis(200),
                )
                .with_probe_timeout(std::time::Duration::from_millis(100)),
                shutdown_rx,
            ),
        )
        .await
        .expect("slow TimedOut deadline cleanup must fit inside 10s deadline budget");
        assert_eq!(outcome_t, WrapperVerifyOutcome::Inconclusive);
        assert!(!root_path(&root_t, &file_t).exists());
        assert!(!root_path(&root_t, &inner_t).exists());
        assert!(!root_path(&root_t, &outer_t).exists());
        std::fs::remove_dir_all(&root_t).ok();
    }

    #[test]
    fn window_center_on_any_monitor() {
        let one = [MonitorRect {
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
        }];
        assert!(center_on_any_monitor(960, 540, &one));
        assert!(center_on_any_monitor(0, 0, &one));
        // Just outside: left/right/bottom edges
        assert!(!center_on_any_monitor(-1, 540, &one));
        assert!(!center_on_any_monitor(1920, 540, &one));
        assert!(!center_on_any_monitor(960, 1080, &one));
        // Dual monitors (secondary on the left, negative coordinates)
        let two = [
            MonitorRect {
                x: 0,
                y: 0,
                w: 1920,
                h: 1080,
            },
            MonitorRect {
                x: -1920,
                y: 0,
                w: 1920,
                h: 1080,
            },
        ];
        assert!(center_on_any_monitor(-960, 540, &two));
        assert!(center_on_any_monitor(-1920, 540, &two), "左屏左边缘在内");
        assert!(!center_on_any_monitor(-1921, 540, &two));
        assert!(!center_on_any_monitor(2000, 540, &two));
    }

    #[test]
    fn ssh_client_config_keepalive() {
        let c = ssh_client_config();
        // Keepalive on, inactivity timeout off: an idle-but-alive session is
        // exactly what a terminal must keep; silent death must surface fast.
        assert_eq!(
            c.keepalive_interval,
            Some(std::time::Duration::from_secs(30))
        );
        assert_eq!(c.inactivity_timeout, None);
        assert_eq!(c.keepalive_max, 3);
    }

    #[test]
    fn disconnect_announcement_is_claimed_once() {
        let announced = AtomicBool::new(false);
        assert!(
            claim_disconnect_announcement(&announced),
            "the first observer emits"
        );
        assert!(
            !claim_disconnect_announcement(&announced),
            "later observers stay silent"
        );
    }

    #[test]
    fn disconnect_report_keeps_the_reason_recorded_first() {
        use russh::client::DisconnectReason as R;
        let keepalive = R::Error(russh::Error::KeepaliveTimeout);
        let (k, t) = disconnect_report(None, &keepalive);
        assert_eq!(k, "keepalive");
        assert!(t.contains("keepalive"), "text names the cause: {t}");

        let (k, t) = disconnect_report(Some(USER_CLOSE_REASON.to_string()), &keepalive);
        assert_eq!((k, t.as_str()), ("closed", USER_CLOSE_REASON));

        // A reason another path recorded first must survive a later generic
        // callback. The kind is derived from that text, not from the reason
        // this callback happens to see, so kind and text cannot disagree.
        let (k, t) = disconnect_report(Some("server said bye".to_string()), &keepalive);
        assert_eq!(k, "error", "an unknown recorded text is a generic error");
        assert_eq!(t, "server said bye");

        let (k, _) = disconnect_report(
            Some("server stopped replying (keepalive timeout)".to_string()),
            &R::Error(russh::Error::Disconnect),
        );
        assert_eq!(k, "keepalive", "the recorded text decides the kind");

        let recorded_server = classify_disconnect(&R::ReceivedDisconnect(
            russh::client::RemoteDisconnectInfo {
                reason_code: russh::Disconnect::ByApplication,
                message: "maintenance".to_string(),
                lang_tag: String::new(),
            },
        ))
        .1;
        let (k, t) = disconnect_report(Some(recorded_server.clone()), &keepalive);
        assert_eq!(k, "server");
        assert_eq!(t, recorded_server);
    }

    #[test]
    fn disconnect_payload_is_produced_once_per_session() {
        let reason = Arc::new(Mutex::new(Some(USER_CLOSE_REASON.to_string())));
        let announced = AtomicBool::new(false);
        let first = disconnect_event_payload(
            "ssh_1",
            Some("r1"),
            Some("channel-eof"),
            &reason,
            &announced,
        )
        .expect("the first caller emits");
        assert_eq!(first["tabId"], "ssh_1");
        assert_eq!(first["rendererId"], "r1");
        assert_eq!(first["path"], "channel-eof");
        assert_eq!(first["reason"], USER_CLOSE_REASON);
        assert!(
            disconnect_event_payload("ssh_1", None, None, &reason, &announced).is_none(),
            "a second emitter of the same session must stay silent"
        );
    }

    #[test]
    fn disconnect_payload_carries_the_recorded_reason_text() {
        use russh::client::DisconnectReason as R;
        let keepalive = Arc::new(Mutex::new(Some(
            "server stopped replying (keepalive timeout)".to_string(),
        )));
        let payload =
            disconnect_event_payload("ssh_2", None, None, &keepalive, &AtomicBool::new(false))
                .unwrap();
        assert_eq!(
            payload["reason"],
            "server stopped replying (keepalive timeout)"
        );

        let server_text = classify_disconnect(&R::ReceivedDisconnect(
            russh::client::RemoteDisconnectInfo {
                reason_code: russh::Disconnect::ByApplication,
                message: "going down".to_string(),
                lang_tag: String::new(),
            },
        ))
        .1;
        let server = Arc::new(Mutex::new(Some(server_text.clone())));
        let payload = disconnect_event_payload(
            "ssh_3",
            None,
            Some("session-ended"),
            &server,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(payload["reason"], server_text);
        assert_eq!(payload["path"], "session-ended");
    }
    #[test]
    fn classify_disconnect_kinds() {
        use russh::client::DisconnectReason as R;
        let (k, t) = classify_disconnect(&R::Error(russh::Error::KeepaliveTimeout));
        assert_eq!(k, "keepalive");
        assert!(t.contains("keepalive"), "text should name the cause: {t}");
        // Bare Disconnect is the user-initiated / information-free path.
        let (k, _) = classify_disconnect(&R::Error(russh::Error::Disconnect));
        assert_eq!(k, "closed");
        let (k, t) = classify_disconnect(&R::ReceivedDisconnect(
            russh::client::RemoteDisconnectInfo {
                reason_code: russh::Disconnect::ByApplication,
                message: "session terminated".to_string(),
                lang_tag: String::new(),
            },
        ));
        assert_eq!(k, "server");
        assert!(t.contains("session terminated"), "server message kept: {t}");
        // Any other error maps to the generic error kind.
        let (k, _) = classify_disconnect(&R::Error(russh::Error::InactivityTimeout));
        assert_eq!(k, "error");
    }

    #[test]
    fn version_newer_semver_core() {
        assert!(version_newer("1.0.5", "1.1.0"));
        assert!(version_newer("1.0.5", "v1.0.6"));
        assert!(version_newer("1.0.5", "2.0"));
        assert!(!version_newer("1.0.5", "1.0.5"));
        assert!(!version_newer("1.0.5", "v1.0.5"));
        assert!(!version_newer("1.0.5", "1.0.4"));
        // SemVer precedence: a pre-release is below its stable core, so
        // 1.0.6-beta.1 is newer than 1.0.5 but 1.0.5-beta.1 is older than 1.0.5.
        assert!(version_newer("1.0.5", "v1.0.6-beta.1"));
        assert!(!version_newer("1.0.5", "1.0.5-beta.1"));
        assert!(version_newer("1.0.5-beta.1", "1.0.5"));
        assert!(version_newer("1.0.5-beta.1", "1.0.5-beta.2"));
        // Two-component tag pads with zeros.
        assert!(version_newer("1.0.5", "1.1"));
        assert!(!version_newer("1.0.5", "1.0"));
    }

    // ── In-app update download ──

    fn gh_asset_for_tag(tag: &str, name: &str, size: u64, digest: Option<&str>) -> Value {
        json!({
            "name": name,
            "browser_download_url": format!("https://github.com/ZouDongj/ZTerm/releases/download/{tag}/{name}"),
            "size": size,
            "digest": digest,
        })
    }

    fn gh_asset(name: &str, size: u64, digest: Option<&str>) -> Value {
        gh_asset_for_tag("v1.0.8", name, size, digest)
    }

    #[test]
    fn select_setup_asset_happy_path() {
        let sha = "a".repeat(64);
        let assets = vec![
            gh_asset(
                "ZTerm_1.0.8_x64-setup.exe",
                4_700_000,
                Some(&format!("sha256:{sha}")),
            ),
            gh_asset(
                "ZTerm_1.0.8_arm64-setup.exe",
                4_100_000,
                Some(&format!("sha256:{sha}")),
            ),
        ];
        let asset = select_setup_asset(&assets).unwrap();
        assert_eq!(asset.name, "ZTerm_1.0.8_x64-setup.exe");
        assert!(asset.url.ends_with("/ZTerm_1.0.8_x64-setup.exe"));
        assert_eq!(asset.size, 4_700_000);
        assert_eq!(asset.sha256, sha);
    }

    #[test]
    fn select_setup_asset_rejects_bad_sets() {
        let sha = format!("sha256:{}", "b".repeat(64));
        // No x64 setup asset at all.
        let none = vec![gh_asset("ZTerm_1.0.8_arm64-setup.exe", 1, Some(&sha))];
        assert!(select_setup_asset(&none).unwrap_err().contains("no ZTerm_"));
        // Two candidates: ambiguous, refuse to guess.
        let two = vec![
            gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, Some(&sha)),
            gh_asset("ZTerm_1.0.9_x64-setup.exe", 2, Some(&sha)),
        ];
        assert!(select_setup_asset(&two)
            .unwrap_err()
            .contains("expected exactly one"));
        // Missing digest field entirely.
        let no_digest = vec![gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, None)];
        assert!(select_setup_asset(&no_digest)
            .unwrap_err()
            .contains("sha256 digest"));
        // Digest with a wrong algorithm prefix.
        let wrong_alg = vec![gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, Some("md5:abc"))];
        assert!(select_setup_asset(&wrong_alg)
            .unwrap_err()
            .contains("sha256 digest"));
        // Truncated hash is not a valid sha256 digest.
        let short = format!("sha256:{}", "c".repeat(32));
        let bad_len = vec![gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, Some(&short))];
        assert!(select_setup_asset(&bad_len)
            .unwrap_err()
            .contains("sha256 digest"));
        // Right length but non-hex characters are not a valid sha256 digest.
        let non_hex = format!("sha256:{}", "zz".repeat(32));
        let bad_hex = vec![gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, Some(&non_hex))];
        assert!(select_setup_asset(&bad_hex)
            .unwrap_err()
            .contains("sha256 digest"));
        // Download URL missing.
        let no_url = vec![json!({
            "name": "ZTerm_1.0.8_x64-setup.exe",
            "size": 1,
            "digest": sha,
        })];
        assert!(select_setup_asset(&no_url)
            .unwrap_err()
            .contains("valid GitHub"));
        for invalid_url in [
            "http://example.com/ZTerm_1.0.8_x64-setup.exe",
            "//example.com/ZTerm_1.0.8_x64-setup.exe",
            "https://",
            "https://example.com/ZouDongj/ZTerm/releases/download/v1/ZTerm_1.0.8_x64-setup.exe",
            "https://github.com/Other/ZTerm/releases/download/v1/ZTerm_1.0.8_x64-setup.exe",
            "https://github.com/ZouDongj/ZTerm/releases/download/v1/../ZTerm_1.0.8_x64-setup.exe",
        ] {
            let mut asset = gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, Some(&sha));
            asset["browser_download_url"] = json!(invalid_url);
            let error = select_setup_asset(&[asset]).unwrap_err();
            assert!(error.contains("valid GitHub"), "{invalid_url}: {error}");
        }
        // Path separators / parent refs in the asset name are rejected (the
        // name is joined into the download dir and spawned as the installer).
        let sha2 = format!("sha256:{}", "e".repeat(64));
        for evil in [
            "ZTerm_a\\..\\x_x64-setup.exe",
            "ZTerm_a/b_x64-setup.exe",
            "ZTerm_.._x64-setup.exe",
        ] {
            let v = vec![gh_asset(evil, 1, Some(&sha2))];
            assert!(
                select_setup_asset(&v).is_err(),
                "traversal name must be rejected: {evil}"
            );
        }
    }

    #[test]
    fn check_update_wiring_uses_the_release_redirect_and_the_tag_api() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::RELEASES_LATEST_PAGE;
        let http = FakeHttp::new();
        http.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("/ZouDongj/ZTerm/releases/tag/v9.9.9"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        let sha = "a".repeat(64);
        let release = json!({
            "tag_name": "v9.9.9",
            "draft": false,
            "prerelease": false,
            "assets": [gh_asset_for_tag("v9.9.9", "ZTerm_9.9.9check_x64-setup.exe", 42, Some(&format!("sha256:{sha}")))],
        });
        http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::response(200, &release.to_string()),
        );
        let value = check_update_with(&http, "1.2.5").expect("check");
        assert_eq!(value["tag"], "v9.9.9");
        assert_eq!(value["latest"], "9.9.9");
        assert_eq!(value["newer"], true);
        assert_eq!(value["download_available"], true);
        assert_eq!(value["rate_limited"], false);
        assert_eq!(value["ready"], false);
        assert_eq!(
            value["url"],
            "https://github.com/ZouDongj/ZTerm/releases/tag/v9.9.9"
        );
        // The stable tag comes from the page redirect; the API latest endpoint
        // is not touched.
        assert_eq!(http.calls()[0].0, false);
        assert!(!http.calls().iter().any(|(_, url)| {
            url.contains("api.github.com") && url.ends_with("/releases/latest")
        }));
    }

    fn atom_feed_for_tags(tags: &[&str]) -> String {
        let mut out = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Release notes from ZTerm</title>
"#,
        );
        for tag in tags {
            out.push_str(&format!(
                r#"  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/ZouDongj/ZTerm/releases/tag/{tag}"/>
    <title>ZTerm {tag}</title>
    <content type="html">Release {tag}</content>
  </entry>
"#
            ));
        }
        out.push_str("</feed>");
        out
    }

    #[test]
    fn check_update_treats_a_prerelease_build_as_older_than_the_same_stable_core() {
        use crate::update_release::test_support::{FakeHttp, FakeReply};
        use crate::update_release::RELEASES_ATOM_FEED;
        let http = FakeHttp::new();
        http.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.5", "v1.2.5-dev.1"])),
        );
        let release = json!({
            "tag_name": "v1.2.5",
            "draft": false,
            "prerelease": false,
            "assets": [gh_asset_for_tag(
                "v1.2.5",
                "ZTerm_1.2.5_x64-setup.exe",
                7,
                Some(&format!("sha256:{}", "b".repeat(64))),
            )],
        });
        http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5",
            FakeReply::response(200, &release.to_string()),
        );
        let value = check_update_with(&http, "1.2.5-dev.1").expect("check");
        assert_eq!(value["newer"], true);
        assert_eq!(value["latest"], "1.2.5");
        assert_eq!(value["isPrerelease"], false);
        assert_eq!(value["channel"], "prerelease");
        assert_eq!(value["download_available"], true);
    }

    #[test]
    fn check_update_prerelease_channel_acceptance_matrix() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::{RELEASES_ATOM_FEED, RELEASES_LATEST_PAGE, RELEASES_LIST_API};
        let sha = "e".repeat(64);

        // 1. 1.2.5-dev.3 + v1.2.5-dev.4 -> offers 1.2.5-dev.4 (isPrerelease: true).
        let dev_upgrade = FakeHttp::new();
        dev_upgrade.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(
                200,
                &atom_feed_for_tags(&["v1.2.5-dev.4", "v1.2.5-dev.3", "v1.2.4"]),
            ),
        );
        let dev4_release = json!({
            "tag_name": "v1.2.5-dev.4",
            "draft": false,
            "prerelease": true,
            "assets": [gh_asset_for_tag(
                "v1.2.5-dev.4",
                "ZTerm_1.2.5-dev.4_x64-setup.exe",
                42,
                Some(&format!("sha256:{sha}")),
            )],
        });
        dev_upgrade.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5-dev.4",
            FakeReply::response(200, &dev4_release.to_string()),
        );
        let v = check_update_with(&dev_upgrade, "1.2.5-dev.3").expect("dev upgrade");
        assert_eq!(v["newer"], true);
        assert_eq!(v["latest"], "1.2.5-dev.4");
        assert_eq!(v["tag"], "v1.2.5-dev.4");
        assert_eq!(v["isPrerelease"], true);
        assert_eq!(v["channel"], "prerelease");
        assert_eq!(
            v["url"],
            "https://github.com/ZouDongj/ZTerm/releases/tag/v1.2.5-dev.4"
        );
        assert_eq!(v["download_available"], true);
        assert!(!dev_upgrade
            .calls()
            .iter()
            .any(|(_, url)| url == RELEASES_LATEST_PAGE));

        // 2. 1.2.5-dev.3 + v1.2.4 and dev.1..dev.3 -> up to date (no asset lookup).
        let up_to_date = FakeHttp::new();
        up_to_date.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(
                200,
                &atom_feed_for_tags(&["v1.2.5-dev.3", "v1.2.5-dev.2", "v1.2.5-dev.1", "v1.2.4"]),
            ),
        );
        let v = check_update_with(&up_to_date, "1.2.5-dev.3").expect("up to date");
        assert_eq!(v["newer"], false);
        assert_eq!(v["latest"], "1.2.5-dev.3");
        assert_eq!(v["isPrerelease"], true);
        assert_eq!(up_to_date.calls().len(), 1);

        // 3. 1.2.5-dev.3 + v1.2.5 -> offers 1.2.5 (isPrerelease: false, graduates to stable).
        let graduate = FakeHttp::new();
        graduate.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.5", "v1.2.5-dev.3"])),
        );
        let stable_125 = json!({
            "tag_name": "v1.2.5",
            "draft": false,
            "prerelease": false,
            "assets": [gh_asset_for_tag(
                "v1.2.5",
                "ZTerm_1.2.5_x64-setup.exe",
                42,
                Some(&format!("sha256:{sha}")),
            )],
        });
        graduate.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5",
            FakeReply::response(200, &stable_125.to_string()),
        );
        let v = check_update_with(&graduate, "1.2.5-dev.3").expect("graduate");
        assert_eq!(v["newer"], true);
        assert_eq!(v["latest"], "1.2.5");
        assert_eq!(v["isPrerelease"], false);
        assert_eq!(v["download_available"], true);

        // 4. 1.2.5-dev.3 + v1.2.5 and v1.2.6-dev.1 -> offers 1.2.6-dev.1 (SemVer max).
        let next_cycle = FakeHttp::new();
        next_cycle.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.5", "v1.2.6-dev.1"])),
        );
        let dev_126 = json!({
            "tag_name": "v1.2.6-dev.1",
            "draft": false,
            "prerelease": true,
            "assets": [gh_asset_for_tag(
                "v1.2.6-dev.1",
                "ZTerm_1.2.6-dev.1_x64-setup.exe",
                42,
                Some(&format!("sha256:{sha}")),
            )],
        });
        next_cycle.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.6-dev.1",
            FakeReply::response(200, &dev_126.to_string()),
        );
        let v = check_update_with(&next_cycle, "1.2.5-dev.3").expect("next cycle");
        assert_eq!(v["newer"], true);
        assert_eq!(v["latest"], "1.2.6-dev.1");
        assert_eq!(v["isPrerelease"], true);
        assert_eq!(v["download_available"], true);

        // 5. 1.2.4 (stable) stays on /releases/latest and never sees v1.2.5-dev.4.
        let stable_only = FakeHttp::new();
        stable_only.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("https://github.com/ZouDongj/ZTerm/releases/tag/v1.2.4"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        let v = check_update_with(&stable_only, "1.2.4").expect("stable stays stable");
        assert_eq!(v["newer"], false);
        assert_eq!(v["latest"], "1.2.4");
        assert_eq!(v["isPrerelease"], false);
        assert_eq!(v["channel"], "stable");
        assert_eq!(
            stable_only.calls(),
            vec![(false, RELEASES_LATEST_PAGE.to_string())]
        );

        // 6. Draft release on prerelease channel (200 draft:true) is skipped via
        // RELEASES_LIST_API and never offered.
        let draft_check = FakeHttp::new();
        draft_check.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.5-dev.4"])),
        );
        draft_check.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5-dev.4",
            FakeReply::response(
                200,
                &format!(
                    r#"{{"tag_name":"v1.2.5-dev.4","draft":true,"prerelease":true,"assets":[{{"name":"ZTerm_1.2.5-dev.4_x64-setup.exe","size":42,"digest":"sha256:{sha}","browser_download_url":"https://github.com/ZouDongj/ZTerm/releases/download/v1.2.5-dev.4/ZTerm_1.2.5-dev.4_x64-setup.exe"}}]}}"#
                ),
            ),
        );
        draft_check.on_get(
            RELEASES_LIST_API,
            FakeReply::response(
                200,
                r#"[{"tag_name":"v1.2.5-dev.4","draft":true,"prerelease":true,"assets":[]}]"#,
            ),
        );
        let v = check_update_with(&draft_check, "1.2.5-dev.3").expect("draft skipped");
        assert_eq!(v["none"], true);
        assert_eq!(v["channel"], "prerelease");

        // 7. Feed with only malformed tags falls back to RELEASES_LIST_API;
        // malformed tags are ignored there as well, reporting none:true cleanly.
        let bad_tags = FakeHttp::new();
        bad_tags.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.5-dev.04", "v1.2.5-"])),
        );
        bad_tags.on_get(
            RELEASES_LIST_API,
            FakeReply::response(
                200,
                r#"[{"tag_name":"v1.2.5-dev.04","draft":false},{"tag_name":"v1.2.5-","draft":false}]"#,
            ),
        );
        let v = check_update_with(&bad_tags, "1.2.5-dev.3").expect("malformed ignored");
        assert_eq!(v["none"], true);
        assert_eq!(v["channel"], "prerelease");

        // 8. Dead proxy on a 1.2.5-dev.3 build preserves [connect] for E2E proxy check.
        let dead_proxy = FakeHttp::new();
        dead_proxy.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::fail("connect", "WinHttpSendRequest: 0x80072EFD"),
        );
        dead_proxy.on_get(
            RELEASES_LIST_API,
            FakeReply::fail("connect", "WinHttpSendRequest: 0x80072EFD"),
        );
        let err = check_update_with(&dead_proxy, "1.2.5-dev.3").unwrap_err();
        assert!(err.contains("[connect]"), "{err}");

        // 9. Plain git tag / anonymous draft 404 masking: Atom [v1.2.6-dev.1, v1.2.5],
        // tags/v1.2.6-dev.1 -> 404 (must NOT call expanded_assets/v1.2.6-dev.1!),
        // RELEASES_LIST_API -> [v1.2.5 with asset, v1.2.5-dev.3] -> offers v1.2.5.
        let masked = FakeHttp::new();
        masked.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.6-dev.1", "v1.2.5"])),
        );
        masked.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.6-dev.1",
            FakeReply::response(404, r#"{"message":"Not Found"}"#),
        );
        let list_with_125 = json!([
            {
                "tag_name": "v1.2.5",
                "draft": false,
                "prerelease": false,
                "assets": [gh_asset_for_tag(
                    "v1.2.5",
                    "ZTerm_1.2.5_x64-setup.exe",
                    55,
                    Some(&format!("sha256:{sha}")),
                )],
            },
            {
                "tag_name": "v1.2.5-dev.3",
                "draft": false,
                "prerelease": true,
                "assets": [],
            }
        ]);
        masked.on_get(
            RELEASES_LIST_API,
            FakeReply::response(200, &list_with_125.to_string()),
        );
        let v = check_update_with(&masked, "1.2.5-dev.3").expect("unmasked v1.2.5");
        assert_eq!(v["newer"], true);
        assert_eq!(v["latest"], "1.2.5");
        assert_eq!(v["tag"], "v1.2.5");
        assert_eq!(v["isPrerelease"], false);
        assert_eq!(v["download_available"], true);
        assert!(
            !masked
                .calls()
                .iter()
                .any(|(_, url)| url.contains("expanded_assets/v1.2.6-dev.1")),
            "404 plain tag must never hit expanded_assets"
        );
        assert!(
            !masked
                .calls()
                .iter()
                .any(|(_, url)| url.ends_with("/releases/tags/v1.2.5")),
            "RELEASES_LIST_API asset should be reused without a redundant tags/v1.2.5 call"
        );

        // 10. Plain-tags-only repo (torvalds/linux shape): Atom [v1.2.6-dev.1],
        // tags/v1.2.6-dev.1 -> 404, RELEASES_LIST_API -> [] -> none:true.
        let plain_tags_only = FakeHttp::new();
        plain_tags_only.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.6-dev.1"])),
        );
        plain_tags_only.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.6-dev.1",
            FakeReply::response(404, r#"{"message":"Not Found"}"#),
        );
        plain_tags_only.on_get(RELEASES_LIST_API, FakeReply::response(200, "[]"));
        let v = check_update_with(&plain_tags_only, "1.2.5-dev.3").expect("plain tags only");
        assert_eq!(v["none"], true);
        assert_eq!(v["channel"], "prerelease");

        // 11. Plain tag above an up-to-date current version: Atom [v1.2.6-dev.1, v1.2.5-dev.3],
        // tags/v1.2.6-dev.1 -> 404, RELEASES_LIST_API -> [v1.2.5-dev.3, v1.2.4] -> newer:false.
        let plain_above_current = FakeHttp::new();
        plain_above_current.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.6-dev.1", "v1.2.5-dev.3"])),
        );
        plain_above_current.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.6-dev.1",
            FakeReply::response(404, r#"{"message":"Not Found"}"#),
        );
        plain_above_current.on_get(
            RELEASES_LIST_API,
            FakeReply::response(
                200,
                r#"[{"tag_name":"v1.2.5-dev.3","draft":false,"prerelease":true,"assets":[]},{"tag_name":"v1.2.4","draft":false,"prerelease":false,"assets":[]}]"#,
            ),
        );
        let v = check_update_with(&plain_above_current, "1.2.5-dev.3").expect("up to date");
        assert_eq!(v["newer"], false);
        assert_eq!(v["latest"], "1.2.5-dev.3");
    }

    #[test]
    fn download_asset_resolution_prerelease_channel_rules() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::{RELEASES_ATOM_FEED, RELEASES_LIST_API};
        let sha = "a".repeat(64);

        // Stable build 1.2.4 rejects direct download of v1.2.5-dev.4 before network.
        let stable_http = FakeHttp::new();
        let err = resolve_update_asset_for(&stable_http, "1.2.4", "v1.2.5-dev.4").unwrap_err();
        assert!(err.contains("pre-release"), "{err}");
        assert!(stable_http.calls().is_empty());

        // Prerelease build 1.2.5-dev.3 rejects downgrades, equal, and malformed tags before network.
        let bad_http = FakeHttp::new();
        for stale in ["v1.2.5-dev.3", "v1.2.5-dev.2", "v1.2.4"] {
            let err = resolve_update_asset_for(&bad_http, "1.2.5-dev.3", stale).unwrap_err();
            assert!(err.contains("not newer"), "{stale}: {err}");
        }
        for bad in ["v1.2.5-dev.04", "v1.2.5-"] {
            let err = resolve_update_asset_for(&bad_http, "1.2.5-dev.3", bad).unwrap_err();
            assert!(err.contains("invalid release tag"), "{bad}: {err}");
        }
        assert!(bad_http.calls().is_empty());

        // Prerelease build 1.2.5-dev.3 can download a strictly newer prerelease (including HTML fallback).
        let dl_http = FakeHttp::new();
        dl_http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5-dev.4",
            FakeReply::with_headers(
                403,
                r#"{"message":"API rate limit exceeded"}"#,
                headers(None, None, Some("1730000000"), Some("0")),
            ),
        );
        dl_http.on_get(
            "https://github.com/ZouDongj/ZTerm/releases/expanded_assets/v1.2.5-dev.4",
            FakeReply::response(
                200,
                &format!(
                    r#"<li><a href="/ZouDongj/ZTerm/releases/download/v1.2.5-dev.4/ZTerm_1.2.5-dev.4_x64-setup.exe">x</a>sha256:{sha}</li>"#
                ),
            ),
        );
        let (tag, asset) =
            resolve_update_asset_for(&dl_http, "1.2.5-dev.3", "v1.2.5-dev.4").expect("dev4");
        assert_eq!(tag, "v1.2.5-dev.4");
        assert_eq!(asset.name, "ZTerm_1.2.5-dev.4_x64-setup.exe");
        assert_eq!(asset.sha256, sha);

        // Explicit want_tag whose API returns 404 (plain git tag or anonymous draft)
        // fails immediately without touching expanded_assets.
        let explicit_404 = FakeHttp::new();
        explicit_404.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.6-dev.1",
            FakeReply::response(404, r#"{"message":"Not Found"}"#),
        );
        let err =
            resolve_update_asset_for(&explicit_404, "1.2.5-dev.3", "v1.2.6-dev.1").unwrap_err();
        assert!(err.contains("[http]: status 404"), "{err}");
        assert_eq!(explicit_404.calls().len(), 1);

        // Empty want_tag on 1.2.5-dev.3 resolves via Atom feed and reuses the confirmed asset.
        let empty_http = FakeHttp::new();
        empty_http.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.5-dev.4", "v1.2.5-dev.3"])),
        );
        let dev4_json = json!({
            "tag_name": "v1.2.5-dev.4",
            "draft": false,
            "prerelease": true,
            "assets": [gh_asset_for_tag(
                "v1.2.5-dev.4",
                "ZTerm_1.2.5-dev.4_x64-setup.exe",
                42,
                Some(&format!("sha256:{sha}")),
            )],
        });
        empty_http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5-dev.4",
            FakeReply::response(200, &dev4_json.to_string()),
        );
        let (tag, _) = resolve_update_asset_for(&empty_http, "1.2.5-dev.3", "").expect("empty tag");
        assert_eq!(tag, "v1.2.5-dev.4");
        assert_eq!(empty_http.calls().len(), 2);

        // Empty want_tag skips a plain git tag (404) via RELEASES_LIST_API and downloads v1.2.5.
        let empty_masked = FakeHttp::new();
        empty_masked.on_get(
            RELEASES_ATOM_FEED,
            FakeReply::response(200, &atom_feed_for_tags(&["v1.2.6-dev.1", "v1.2.5"])),
        );
        empty_masked.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.6-dev.1",
            FakeReply::response(404, r#"{"message":"Not Found"}"#),
        );
        let list_with_125 = json!([
            {
                "tag_name": "v1.2.5",
                "draft": false,
                "prerelease": false,
                "assets": [gh_asset_for_tag(
                    "v1.2.5",
                    "ZTerm_1.2.5_x64-setup.exe",
                    64,
                    Some(&format!("sha256:{sha}")),
                )],
            },
            { "tag_name": "v1.2.5-dev.3", "draft": false, "prerelease": true, "assets": [] }
        ]);
        empty_masked.on_get(
            RELEASES_LIST_API,
            FakeReply::response(200, &list_with_125.to_string()),
        );
        let (tag, asset) =
            resolve_update_asset_for(&empty_masked, "1.2.5-dev.3", "").expect("empty skips plain");
        assert_eq!(tag, "v1.2.5");
        assert_eq!(asset.name, "ZTerm_1.2.5_x64-setup.exe");
        assert!(!empty_masked
            .calls()
            .iter()
            .any(|(_, url)| url.contains("expanded_assets/v1.2.6-dev.1")));

        // Prerelease build 1.2.5-dev.3 still rejects authenticated draft:true during download.
        let draft_http = FakeHttp::new();
        draft_http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v1.2.5-dev.4",
            FakeReply::response(
                200,
                &format!(
                    r#"{{"tag_name":"v1.2.5-dev.4","draft":true,"prerelease":true,"assets":[{{"name":"ZTerm_1.2.5-dev.4_x64-setup.exe","size":42,"digest":"sha256:{sha}","browser_download_url":"https://github.com/ZouDongj/ZTerm/releases/download/v1.2.5-dev.4/ZTerm_1.2.5-dev.4_x64-setup.exe"}}]}}"#
                ),
            ),
        );
        let err = resolve_update_asset_for(&draft_http, "1.2.5-dev.3", "v1.2.5-dev.4").unwrap_err();
        assert!(err.contains("draft"), "{err}");
        assert_eq!(draft_http.calls().len(), 1);
    }

    #[test]
    fn check_update_reports_a_rate_limit_without_an_asset() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::RELEASES_LATEST_PAGE;
        let http = FakeHttp::new();
        http.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("/ZouDongj/ZTerm/releases/tag/v9.9.9"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        let limited = || {
            FakeReply::with_headers(
                403,
                "{\"message\":\"API rate limit exceeded\"}",
                headers(None, None, Some("2000000000"), Some("0")),
            )
        };
        http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            limited(),
        );
        http.on_get(
            "https://github.com/ZouDongj/ZTerm/releases/expanded_assets/v9.9.9",
            limited(),
        );
        let value = check_update_with(&http, "1.0.0").expect("check");
        assert_eq!(value["newer"], true);
        assert_eq!(value["download_available"], false);
        assert_eq!(value["rate_limited"], true);
    }

    #[test]
    fn check_update_reports_no_stable_release_without_an_api_lookup() {
        use crate::update_release::test_support::{FakeHttp, FakeReply};
        use crate::update_release::RELEASES_LATEST_PAGE;
        let http = FakeHttp::new();
        http.on_no_redirect(RELEASES_LATEST_PAGE, FakeReply::response(404, ""));
        let value = check_update_with(&http, "1.0.0").expect("check");
        assert_eq!(value["none"], true);
        assert!(value.get("latest").is_some_and(Value::is_null));
        assert_eq!(http.calls().len(), 1);
    }

    #[test]
    fn download_asset_resolution_uses_the_selected_tag() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::RELEASES_LATEST_PAGE;
        let http = FakeHttp::new();
        let sha = "c".repeat(64);
        let release = json!({
            "tag_name": "v9.9.9",
            "draft": false,
            "prerelease": false,
            "assets": [gh_asset_for_tag("v9.9.9", "ZTerm_9.9.9download_x64-setup.exe", 5, Some(&format!("sha256:{sha}")))],
        });
        http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::response(200, &release.to_string()),
        );
        let (tag, asset) =
            resolve_update_asset_for(&http, "1.2.5", "v9.9.9").expect("selected tag");
        assert_eq!(tag, "v9.9.9");
        assert_eq!(asset.name, "ZTerm_9.9.9download_x64-setup.exe");
        assert_eq!(asset.sha256, sha);
        assert_eq!(http.calls().len(), 1, "a selected tag never probes latest");

        let empty = FakeHttp::new();
        empty.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("/ZouDongj/ZTerm/releases/tag/v9.9.9"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        empty.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::response(200, &release.to_string()),
        );
        let (tag, _) = resolve_update_asset_for(&empty, "1.2.5", "").expect("latest tag");
        assert_eq!(tag, "v9.9.9");
    }

    #[test]
    fn download_asset_resolution_rejects_invalid_and_downgrade_tags() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::RELEASES_LATEST_PAGE;

        let http = FakeHttp::new();
        for bad in [" v9.9.9", "../v9.9.9", "v9.9.9?x=1", "not-a-tag"] {
            let err = resolve_update_asset_for(&http, "1.2.5", bad).unwrap_err();
            assert!(err.contains("invalid release tag"), "{bad}: {err}");
        }
        for pre in ["v1.3.0-rc.1", "v1.2.5-dev.2", "1.2.5-dev.1"] {
            let err = resolve_update_asset_for(&http, "1.2.5", pre).unwrap_err();
            assert!(err.contains("pre-release"), "{pre}: {err}");
        }
        for stale in ["v1.2.4", "v1.2.5"] {
            let err = resolve_update_asset_for(&http, "1.2.5", stale).unwrap_err();
            assert!(err.contains("not newer"), "{stale}: {err}");
        }
        assert!(
            http.calls().is_empty(),
            "invalid/pre-release/downgrade tags fail before network"
        );

        // Empty tag resolving to an older/equal latest release is also refused.
        let latest_older = FakeHttp::new();
        latest_older.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("/ZouDongj/ZTerm/releases/tag/v1.2.4"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        let err = resolve_update_asset_for(&latest_older, "1.2.5", "").unwrap_err();
        assert!(err.contains("not newer"), "{err}");
    }

    #[test]
    fn download_asset_resolution_reports_rate_limit_separately() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        let http = FakeHttp::new();
        let limited = || FakeReply::with_headers(429, "", headers(None, Some("120"), None, None));
        http.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            limited(),
        );
        http.on_get(
            "https://github.com/ZouDongj/ZTerm/releases/expanded_assets/v9.9.9",
            limited(),
        );
        let error = resolve_update_asset_for(&http, "1.2.5", "v9.9.9").unwrap_err();
        assert!(error.contains("rate-limit: retry_in=120"), "{error}");
        assert!(!error.contains("no usable x64 installer"), "{error}");
    }

    #[test]
    fn download_asset_resolution_preserves_transport_and_http_errors() {
        use crate::update_release::test_support::{FakeHttp, FakeReply};

        let offline = FakeHttp::new();
        offline.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::fail("connect", "connection refused"),
        );
        offline.on_get(
            "https://github.com/ZouDongj/ZTerm/releases/expanded_assets/v9.9.9",
            FakeReply::fail("connect", "connection refused"),
        );
        let err = resolve_update_asset_for(&offline, "1.2.5", "v9.9.9").unwrap_err();
        assert!(err.contains("[connect]: connection refused"), "{err}");
        assert!(!err.contains("no usable x64 installer"), "{err}");

        let gateway = FakeHttp::new();
        gateway.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::response(502, "bad gateway"),
        );
        gateway.on_get(
            "https://github.com/ZouDongj/ZTerm/releases/expanded_assets/v9.9.9",
            FakeReply::response(503, "unavailable"),
        );
        let err = resolve_update_asset_for(&gateway, "1.2.5", "v9.9.9").unwrap_err();
        assert!(err.contains("[http]: status 503"), "{err}");
        assert!(!err.contains("no usable x64 installer"), "{err}");
    }

    #[test]
    fn check_update_rejects_prerelease_and_surfaces_asset_lookup_errors() {
        use crate::update_release::test_support::{headers, FakeHttp, FakeReply};
        use crate::update_release::RELEASES_LATEST_PAGE;

        let sha = "a".repeat(64);
        let rejected = FakeHttp::new();
        rejected.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("/ZouDongj/ZTerm/releases/tag/v9.9.9"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        rejected.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::response(
                200,
                &format!(
                    r#"{{"tag_name":"v9.9.9","prerelease":true,"assets":[{{"name":"ZTerm_9.9.9_x64-setup.exe","size":42,"digest":"sha256:{sha}","browser_download_url":"https://github.com/ZouDongj/ZTerm/releases/download/v9.9.9/ZTerm_9.9.9_x64-setup.exe"}}]}}"#
                ),
            ),
        );
        let err = check_update_with(&rejected, "1.2.5").unwrap_err();
        assert!(err.contains("stable channel"), "{err}");

        let asset_offline = FakeHttp::new();
        asset_offline.on_no_redirect(
            RELEASES_LATEST_PAGE,
            FakeReply::with_headers(
                302,
                "",
                headers(
                    Some("/ZouDongj/ZTerm/releases/tag/v9.9.9"),
                    None,
                    None,
                    None,
                ),
            ),
        );
        asset_offline.on_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/tags/v9.9.9",
            FakeReply::fail("connect", "connection refused"),
        );
        asset_offline.on_get(
            "https://github.com/ZouDongj/ZTerm/releases/expanded_assets/v9.9.9",
            FakeReply::fail("connect", "connection refused"),
        );
        let val = check_update_with(&asset_offline, "1.2.5").expect("newer with asset error");
        assert_eq!(val["newer"], json!(true));
        assert_eq!(val["download_available"], json!(false));
        assert_eq!(val["rate_limited"], json!(false));
        assert!(
            val["asset_error"]
                .as_str()
                .unwrap_or("")
                .contains("[connect]: connection refused"),
            "{val}"
        );
    }

    #[test]
    fn download_task_panic_resets_state_from_downloading_to_failed() {
        static TEST_DL: parking_lot::Mutex<UpdateDlState> =
            parking_lot::Mutex::new(UpdateDlState::idle());
        {
            let mut st = TEST_DL.lock();
            *st = UpdateDlState::idle();
            st.attempt = 1;
            st.phase = UpdateDlPhase::Downloading;
            st.tag = "v9.9.9".to_string();
            st.downloaded = 1234;
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let err = rt
            .block_on(run_download_update_task_on(&TEST_DL, 1, || {
                panic!("simulated worker panic");
            }))
            .unwrap_err();
        assert!(err.contains("update download task"), "{err}");
        let st = TEST_DL.lock();
        assert_eq!(st.phase, UpdateDlPhase::Failed);
        assert_eq!(st.downloaded, 0);
        assert!(!st.error.is_empty());
    }

    #[test]
    fn download_task_stale_attempt_does_not_clobber_active_retry() {
        static TEST_DL_RACE: parking_lot::Mutex<UpdateDlState> =
            parking_lot::Mutex::new(UpdateDlState::idle());
        {
            let mut st = TEST_DL_RACE.lock();
            *st = UpdateDlState::idle();
            st.attempt = 1;
            st.phase = UpdateDlPhase::Downloading;
            st.tag = "v9.9.8".to_string();
        }
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let (started_tx, started_rx) = std::sync::mpsc::channel();
            let attempt1 = tokio::spawn(run_download_update_task_on(&TEST_DL_RACE, 1, move || {
                let _ = started_tx.send(());
                panic!("attempt 1 worker panic");
            }));
            // Drive attempt 1 once so spawn_blocking starts on the blocking pool.
            tokio::task::yield_now().await;
            started_rx.recv().unwrap();
            // While the single-threaded runtime stays parked here (so attempt 1's
            // JoinError continuation cannot run yet), wait for attempt 1's
            // DownloadStateGuard::drop to flip phase -> Failed.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                if TEST_DL_RACE.lock().phase == UpdateDlPhase::Failed {
                    break;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out waiting for DownloadStateGuard::drop"
                );
                std::thread::yield_now();
            }
            // Start attempt 2 before attempt 1's JoinError continuation runs.
            {
                let mut st = TEST_DL_RACE.lock();
                *st = UpdateDlState::idle();
                st.attempt = 2;
                st.phase = UpdateDlPhase::Downloading;
                st.tag = "v9.9.9".to_string();
                st.downloaded = 512;
            }
            // Now let attempt 1 finish its Err(JoinError) handling.
            let err = attempt1.await.unwrap().unwrap_err();
            assert!(err.contains("update download task"), "{err}");
            // Attempt 2 must remain intact in Downloading.
            let st = TEST_DL_RACE.lock();
            assert_eq!(st.attempt, 2);
            assert_eq!(st.phase, UpdateDlPhase::Downloading);
            assert_eq!(st.tag, "v9.9.9");
            assert_eq!(st.downloaded, 512);
        });
    }

    #[test]
    fn newer_asset_info_wiring() {
        let sha = "d".repeat(64);
        // Asset present but nothing on disk: name/size/sha surface, ready=false.
        let body = json!({ "assets": [gh_asset("ZTerm_0.0.0nonexistent_x64-setup.exe", 42, Some(&format!("sha256:{sha}")))] });
        let info = newer_asset_info(&body);
        assert_eq!(
            info.name.as_deref(),
            Some("ZTerm_0.0.0nonexistent_x64-setup.exe")
        );
        assert_eq!(info.size, Some(42));
        assert_eq!(info.sha256.as_deref(), Some(sha.as_str()));
        assert!(!info.ready);
        // Hash-matching file already on disk: ready=true.
        let dir = update_download_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let fname = "ZTerm_9.9.9wiring_x64-setup.exe";
        std::fs::write(dir.join(fname), b"abc").unwrap();
        let abc_sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let body = json!({ "assets": [gh_asset(fname, 3, Some(&format!("sha256:{abc_sha}")))] });
        let info = newer_asset_info(&body);
        assert!(info.ready, "matching on-disk installer must report ready");
        let _ = std::fs::remove_file(dir.join(fname));
        // No assets key at all: empty info, not ready.
        let info = newer_asset_info(&json!({}));
        assert!(info.name.is_none() && info.size.is_none() && !info.ready);
        // Asset unusable (no digest): empty info, not ready — caller still reports newer.
        let body = json!({ "assets": [gh_asset("ZTerm_1.0.8_x64-setup.exe", 1, None)] });
        let info = newer_asset_info(&body);
        assert!(info.name.is_none() && info.size.is_none() && !info.ready);
    }

    #[test]
    fn seed_ready_from_check_only_seeds_from_idle() {
        let info = NewerAssetInfo {
            name: Some("ZTerm_9.9.9seed_x64-setup.exe".to_string()),
            size: Some(7),
            sha256: Some("f".repeat(64)),
            ready: true,
        };
        // From Idle the state machine adopts the ready installer.
        {
            let mut st = UPDATE_DL.lock();
            *st = UpdateDlState::idle();
        }
        seed_ready_from_check("v9.9.9", &info);
        {
            let st = UPDATE_DL.lock();
            assert_eq!(st.phase, UpdateDlPhase::Ready);
            assert_eq!(st.tag, "v9.9.9");
            assert_eq!(st.file_name, "ZTerm_9.9.9seed_x64-setup.exe");
            assert_eq!(st.sha256, "f".repeat(64));
        }
        // A non-Idle phase (e.g. an in-flight download) is never clobbered.
        {
            let mut st = UPDATE_DL.lock();
            *st = UpdateDlState::idle();
            st.phase = UpdateDlPhase::Downloading;
            st.tag = "v1.1.1".to_string();
        }
        seed_ready_from_check("v9.9.9", &info);
        {
            let st = UPDATE_DL.lock();
            assert_eq!(st.phase, UpdateDlPhase::Downloading);
            assert_eq!(st.tag, "v1.1.1");
        }
        // Leave the global idle again for other tests.
        *UPDATE_DL.lock() = UpdateDlState::idle();
        // Not-ready info never seeds.
        seed_ready_from_check("v9.9.9", &NewerAssetInfo::default());
        assert_eq!(UPDATE_DL.lock().phase, UpdateDlPhase::Idle);
    }

    #[test]
    fn file_sha256_known_vector() {
        let dir = std::env::temp_dir().join(format!("zterm-sha2test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("abc.bin");
        std::fs::write(&p, b"abc").unwrap();
        // SHA-256("abc") from FIPS 180-4.
        assert_eq!(
            file_sha256_hex(&p).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    struct TestDirCleanup {
        dir: PathBuf,
        junction: Option<PathBuf>,
    }

    impl TestDirCleanup {
        fn new(dir: PathBuf) -> Self {
            Self {
                dir,
                junction: None,
            }
        }
    }

    impl Drop for TestDirCleanup {
        fn drop(&mut self) {
            if let Some(link) = &self.junction {
                let _ = std::fs::remove_dir(link);
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[cfg(windows)]
    #[test]
    fn parse_final_local_dos_path_accepts_local_drives_and_rejects_unc_and_volumes() {
        let wide = |s: &str| -> Vec<u16> { s.encode_utf16().collect() };
        assert_eq!(
            parse_final_local_dos_path(&wide(r"\\?\C:\Users\alice\Temp\ZTerm_x64-setup.exe"))
                .unwrap(),
            PathBuf::from(r"C:\Users\alice\Temp\ZTerm_x64-setup.exe")
        );
        assert_eq!(
            parse_final_local_dos_path(&wide(r"\\?\d:\setup.exe")).unwrap(),
            PathBuf::from(r"d:\setup.exe")
        );
        for bad in [
            r"\\?\UNC\server\share\ZTerm_x64-setup.exe",
            r"\\?\Volume{12345678-1234-1234-1234-1234567890ab}\ZTerm_x64-setup.exe",
            r"C:\Users\alice\ZTerm_x64-setup.exe",
            r"\\?\1:\bad-drive.exe",
            r"\\?\C:",
            "",
        ] {
            let err = parse_final_local_dos_path(&wide(bad)).unwrap_err();
            assert!(err.contains("non-local path"), "{bad}: {err}");
        }
    }

    #[test]
    fn verified_installer_handle_rejects_changed_bytes() {
        let dir = config_test_dir("verified-installer-mismatch");
        let _cleanup = TestDirCleanup::new(dir.clone());
        let path = dir.join("ZTerm_test_x64-setup.exe");
        std::fs::write(&path, b"verified installer bytes").unwrap();
        let sha = file_sha256_hex(&path).unwrap();
        let (handle, final_path) =
            open_verified_installer(&path, &sha).expect("matching hash opens");
        assert!(
            !final_path.to_string_lossy().starts_with(r"\\?\"),
            "launch path must not carry the extended-length prefix: {}",
            final_path.display()
        );
        assert!(final_path.is_file());
        drop(handle);
        let err = open_verified_installer(&path, &"0".repeat(64))
            .err()
            .expect("mismatching hash must be rejected");
        assert!(err.contains("sha256 changed"), "unexpected error: {err}");
    }

    #[cfg(windows)]
    #[test]
    fn verified_installer_handle_denies_write_until_dropped() {
        let dir = config_test_dir("verified-installer-share");
        let _cleanup = TestDirCleanup::new(dir.clone());
        let path = dir.join("ZTerm_test_x64-setup.exe");
        std::fs::write(&path, b"verified installer bytes").unwrap();
        let sha = file_sha256_hex(&path).unwrap();
        let (handle, final_path) =
            open_verified_installer(&path, &sha).expect("matching hash opens");
        assert!(
            std::fs::File::open(&final_path).is_ok(),
            "concurrent readers (including the launcher) must be allowed"
        );
        let denied = std::fs::OpenOptions::new().write(true).open(&path);
        assert!(
            denied.is_err(),
            "a writer must be denied while the verified handle is held"
        );
        let deleted = std::fs::remove_file(&path);
        assert!(
            deleted.is_err(),
            "deleting the installer must be denied while the verified handle is held"
        );
        drop(handle);
        let allowed = std::fs::OpenOptions::new().write(true).open(&path);
        assert!(
            allowed.is_ok(),
            "the file is writable again after the handle is released"
        );
        drop(allowed);
        drop(_cleanup);
        assert!(
            !dir.exists(),
            "test directory must be removed cleanly after handles drop"
        );
    }

    #[cfg(windows)]
    #[test]
    fn verified_installer_resolves_junction_to_canonical_target() {
        let dir = config_test_dir("verified-installer-junction");
        let mut cleanup = TestDirCleanup::new(dir.clone());
        let real_dir = dir.join("real");
        let link_dir = dir.join("link");
        std::fs::create_dir_all(&real_dir).unwrap();
        let real_exe = real_dir.join("ZTerm_test_x64-setup.exe");
        std::fs::write(&real_exe, b"junction target installer bytes").unwrap();
        let sha = file_sha256_hex(&real_exe).unwrap();

        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_dir.to_string_lossy(),
                &real_dir.to_string_lossy(),
            ])
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "mklink /J failed: {status}");
        cleanup.junction = Some(link_dir.clone());

        let via_junction = link_dir.join("ZTerm_test_x64-setup.exe");
        let (handle, final_path) =
            open_verified_installer(&via_junction, &sha).expect("junction open");
        let final_str = final_path.to_string_lossy().to_ascii_lowercase();
        let real_str = real_exe.to_string_lossy().to_ascii_lowercase();
        assert!(
            !final_str.starts_with(r"\\?\"),
            "canonical launch path must strip \\\\?\\ prefix: {final_str}"
        );
        assert!(
            final_str.ends_with(r"\real\zterm_test_x64-setup.exe"),
            "expected canonical real path ({real_str}), got {final_str}"
        );
        drop(handle);
        drop(cleanup);
        assert!(
            !dir.exists(),
            "junction test directory must be removed cleanly"
        );
    }

    #[test]
    fn update_proxy_setting_parsing() {
        assert_eq!(configured_update_proxy(&json!({})), None);
        assert_eq!(configured_update_proxy(&json!({ "terminal": {} })), None);
        assert_eq!(
            configured_update_proxy(&json!({ "terminal": { "updateProxy": "" } })),
            None
        );
        assert_eq!(
            configured_update_proxy(&json!({ "terminal": { "updateProxy": "   " } })),
            None
        );
        assert_eq!(
            configured_update_proxy(&json!({ "terminal": { "updateProxy": 42 } })),
            None
        );
        assert_eq!(
            configured_update_proxy(
                &json!({ "terminal": { "updateProxy": " http://127.0.0.1:7890 " } })
            ),
            Some("http://127.0.0.1:7890".to_string())
        );
    }

    /// End-to-end live probe of the production update path through WinHTTP:
    /// release query, asset selection, streaming download (redirects, proxy
    /// tunnel), sha256 verification. Manual only:
    /// `cargo test -- --ignored update_download_live_probe`.
    #[test]
    #[ignore = "live network probe (downloads the real installer)"]
    fn update_download_live_probe() {
        let proxy = update_proxy_choice().expect("proxy");
        let http = WinHttpRelease { proxy };
        let tag = resolve_latest_tag(&http)
            .expect("release query failed")
            .expect("no stable release");
        let asset = resolve_release_asset(&http, &tag)
            .asset
            .expect("no usable asset");
        println!("asset: {} size={}", asset.name, asset.size);
        download_setup_exe(&asset.url, &asset.name, asset.size, &asset.sha256)
            .expect("download failed");
        let p = update_download_dir().join(&asset.name);
        let got = file_sha256_hex(&p).expect("hash");
        assert_eq!(
            got.to_lowercase(),
            asset.sha256.to_lowercase(),
            "sha mismatch"
        );
        println!(
            "download live probe ok: {} bytes, sha256 verified",
            std::fs::metadata(&p).unwrap().len()
        );
    }

    #[test]
    fn update_proxy_validation() {
        let validate = crate::update_http::validate_proxy_url;
        assert!(validate("http://127.0.0.1:7890").is_ok());
        let err = validate("https://proxy.corp:8443").unwrap_err();
        assert!(
            err.contains("invalid update proxy") && err.contains("TLS-to-proxy"),
            "{err}"
        );
        assert!(validate("localhost:7890").is_ok()); // schemeless defaults to http
        let err = validate("socks5://127.0.0.1:1080").unwrap_err();
        assert!(err.contains("only HTTP proxies"), "{err}");
        let err = validate("not a url").unwrap_err();
        assert!(err.contains("invalid update proxy"), "{err}");
    }

    #[test]
    fn update_proxy_error_redacts_userinfo() {
        let validate = crate::update_http::validate_proxy_url;
        let err = validate("socks5://alice:s3cret@127.0.0.1:1080").unwrap_err();
        assert!(!err.contains("s3cret"), "{err}");
        assert!(err.contains("***@"), "{err}");
        let redact = crate::update_http::redact_proxy_userinfo;
        assert_eq!(redact("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(redact("http://u:p@h:1"), "http://***@h:1");
        assert_eq!(redact("u:p@h:1"), "***@h:1");
    }

    #[test]
    fn update_dl_state_snapshot_phases() {
        let mut st = UpdateDlState::idle();
        assert_eq!(st.snapshot_json()["phase"], "idle");
        st.phase = UpdateDlPhase::Downloading;
        st.tag = "v1.0.8".to_string();
        st.file_name = "ZTerm_1.0.8_x64-setup.exe".to_string();
        st.total = 100;
        st.downloaded = 42;
        let j = st.snapshot_json();
        assert_eq!(j["phase"], "downloading");
        assert_eq!(j["tag"], "v1.0.8");
        assert_eq!(j["downloaded"], 42);
        assert_eq!(j["total"], 100);
        st.phase = UpdateDlPhase::Ready;
        assert_eq!(st.snapshot_json()["phase"], "ready");
        st.phase = UpdateDlPhase::Failed;
        st.error = "boom".to_string();
        let j = st.snapshot_json();
        assert_eq!(j["phase"], "failed");
        assert_eq!(j["error"], "boom");
    }

    #[test]
    fn ready_installer_path_requires_matching_hash() {
        // No file on disk for this asset name -> not ready.
        assert!(
            ready_installer_path("ZTerm_0.0.0nonexistent_x64-setup.exe", &"0".repeat(64)).is_none()
        );
        // A file whose hash does not match the expected digest -> not ready.
        let dir = update_download_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let name = "ZTerm_9.9.9test_x64-setup.exe";
        std::fs::write(dir.join(name), b"abc").unwrap();
        assert!(ready_installer_path(name, &"0".repeat(64)).is_none());
        // Correct digest -> ready with the full path.
        let abc_sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        let p = ready_installer_path(name, abc_sha).expect("matching hash must be ready");
        assert!(p.ends_with(name));
        let _ = std::fs::remove_file(dir.join(name));
    }

    #[tokio::test]
    async fn local_path_stat_reports_directories_files_and_missing_paths() {
        // A directory reports isDir (the drop guard's folder signal).
        let r = local_path_stat(vec![json!({ "path": env!("CARGO_MANIFEST_DIR") })])
            .await
            .unwrap();
        assert_eq!(r["isDir"], json!(true));
        // A regular file reports isFile and not isDir.
        let file = format!("{}/Cargo.toml", env!("CARGO_MANIFEST_DIR"));
        let r = local_path_stat(vec![json!({ "path": file })])
            .await
            .unwrap();
        assert_eq!(r["isDir"], json!(false));
        assert_eq!(r["isFile"], json!(true));
        // A missing path reports a structured error (the frontend then falls
        // through to the upload init guard, the backstop).
        let missing = format!("{}/no-such-path-anywhere", env!("CARGO_MANIFEST_DIR"));
        let r = local_path_stat(vec![json!({ "path": missing })])
            .await
            .unwrap();
        assert!(r.get("error").is_some());
        // An empty path is rejected without touching the filesystem.
        let r = local_path_stat(vec![json!({ "path": "  " })])
            .await
            .unwrap();
        assert_eq!(r["error"], json!("missing path"));
    }

    #[tokio::test]
    async fn establish_cancellable_reports_done_cancelled_and_timed_out() {
        use std::sync::atomic::AtomicBool;
        // Ready future, unset flag: Done carries the value.
        let cancel = AtomicBool::new(false);
        let out = establish_cancellable(
            std::future::ready(42u8),
            &cancel,
            std::future::pending::<()>(),
        )
        .await;
        assert!(matches!(out, EstablishOutcome::Done(42)));
        // Pre-set flag with a never-ready step: Cancelled wins immediately.
        let cancel = AtomicBool::new(true);
        let out = establish_cancellable(
            std::future::pending::<u8>(),
            &cancel,
            std::future::pending::<()>(),
        )
        .await;
        assert!(matches!(out, EstablishOutcome::Cancelled));
        // Stuck step, unset flag: the deadline wins.
        let cancel = AtomicBool::new(false);
        let out = establish_cancellable(
            std::future::pending::<u8>(),
            &cancel,
            tokio::time::sleep(std::time::Duration::from_millis(50)),
        )
        .await;
        assert!(matches!(out, EstablishOutcome::TimedOut));
    }

    #[tokio::test]
    async fn pausable_deadline_pauses_while_set() {
        let pause = Arc::new(std::sync::atomic::AtomicBool::new(false));
        // Never paused: fires at the timeout.
        let start = std::time::Instant::now();
        pausable_deadline(std::time::Duration::from_millis(50), &pause).await;
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
        // Paused past the timeout: must not fire while paused; the unpause at
        // 300ms re-arms the full timeout (firing takes ~one more timeout plus
        // a poll interval).
        pause.store(true, std::sync::atomic::Ordering::Relaxed);
        let p2 = pause.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            p2.store(false, std::sync::atomic::Ordering::Relaxed);
        });
        let start = std::time::Instant::now();
        pausable_deadline(std::time::Duration::from_millis(80), &pause).await;
        let elapsed = start.elapsed();
        assert!(
            elapsed >= std::time::Duration::from_millis(300),
            "deadline fired while paused: {elapsed:?}"
        );
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "deadline never re-armed after the pause: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn cancel_sftp_transfers_within_sets_flags_and_drains_registry() {
        let cancels: TransferCancels = Arc::new(Mutex::new(HashMap::new()));
        let signal = Arc::new(CancelSignal::new());
        cancels.lock().insert("t1".to_string(), signal.clone());
        // Mirror the real transfer task: on cancel it runs cleanup and only
        // then removes its registry entry.
        let c2 = cancels.clone();
        let s2 = signal.clone();
        tokio::spawn(async move {
            s2.cancelled().await;
            c2.lock().remove("t1");
        });
        cancel_sftp_transfers_within(&cancels, std::time::Duration::from_millis(500)).await;
        assert!(signal.is_cancelled());
        assert!(
            cancels.lock().is_empty(),
            "registry must drain within the grace"
        );
    }

    #[tokio::test]
    async fn cancel_sftp_transfers_within_bails_after_grace_when_wedged() {
        let cancels: TransferCancels = Arc::new(Mutex::new(HashMap::new()));
        let signal = Arc::new(CancelSignal::new());
        cancels.lock().insert("stuck".to_string(), signal.clone());
        // Nothing ever removes the entry: the wait must bail at the grace, not hang.
        let start = std::time::Instant::now();
        cancel_sftp_transfers_within(&cancels, std::time::Duration::from_millis(200)).await;
        let elapsed = start.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "wedged transfer blocked the close path: {elapsed:?}"
        );
        assert!(
            signal.is_cancelled(),
            "the flag is set even when the entry never drains"
        );
        assert!(!cancels.lock().is_empty());
    }

    #[test]
    fn credential_from_encrypted_key_only_registers_without_password() {
        let cred = credential_from_encrypted("", "C:/keys/id_ed25519").expect("key-only");
        assert!(cred.password.is_none());
        assert_eq!(cred.private_key_path.as_deref(), Some("C:/keys/id_ed25519"));
        // Neither field: a credential with no secret at all (agent auth).
        let cred = credential_from_encrypted("", "").expect("empty");
        assert!(cred.password.is_none() && cred.private_key_path.is_none());
    }

    #[test]
    fn execution_credential_provenance_never_uses_decrypted_password_as_identity() {
        let plaintext = "synthetic-r03-secret";
        let legacy = base64_encode_bytes(plaintext.as_bytes());
        let first = credential_from_encrypted(&legacy, "").unwrap();
        let second = credential_from_encrypted(&legacy, "").unwrap();
        assert!(first.authorization.identity.get("ephemeral").is_some());
        assert_ne!(first.authorization.identity, second.authorization.identity);
        let identity = first.authorization.identity.to_string();
        assert!(!identity.contains(plaintext));
        assert!(!identity.contains(&legacy));
        let encrypted = format!(
            "dpapi:{}",
            base64_encode_bytes(&dpapi_encrypt(plaintext).unwrap())
        );
        let current = credential_from_encrypted(&encrypted, "").unwrap();
        assert!(current.authorization.identity.get("ephemeral").is_none());
        assert_eq!(current.authorization.identity["encryptedSource"], encrypted);
        assert!(!current
            .authorization
            .identity
            .to_string()
            .contains(plaintext));
    }

    #[test]
    fn credential_from_encrypted_decrypt_failure_returns_distinct_error() {
        let err = match credential_from_encrypted("dpapi:!!!invalid!!!", "") {
            Ok(_) => panic!("an undecryptable password must not become an empty one"),
            Err(e) => e,
        };
        assert_eq!(err["kind"], json!("credential-decrypt-failed"));
        assert_eq!(err["errorKind"], json!("credential-decrypt-failed"));
        assert_eq!(err["code"], json!("credential-decrypt-failed"));
        let msg = err["error"].as_str().unwrap().to_lowercase();
        assert!(
            msg.contains("decrypt"),
            "message must name the cause: {msg}"
        );
        assert!(err.get("credId").is_none(), "no credential id on failure");
    }

    #[test]
    fn credential_from_encrypted_decrypts_dpapi_and_legacy_plaintext() {
        // DPAPI roundtrip (same user/machine, so decrypt succeeds).
        let cipher = dpapi_encrypt("s3cret-密码").expect("dpapi encrypt");
        let enc = format!("dpapi:{}", base64_encode_bytes(&cipher));
        let cred = credential_from_encrypted(&enc, "").expect("dpapi decrypt");
        assert_eq!(cred.password.as_deref(), Some("s3cret-密码"));
        // Early-Tauri plaintext base64 still decrypts (migration path).
        let legacy = format!("tauri:{}", base64_encode_bytes("plainpw".as_bytes()));
        let cred = credential_from_encrypted(&legacy, "").expect("legacy plaintext");
        assert_eq!(cred.password.as_deref(), Some("plainpw"));
    }

    #[test]
    #[cfg(windows)]
    fn key_credential_ignores_an_undecryptable_stored_password() {
        // A DPAPI blob that only decrypts on another Windows user/machine.
        // Password auth must fail loudly on it; key auth must not even look.
        let foreign = format!("dpapi:{}", base64_encode_bytes(&[0x5a; 48]));
        let cred = credential_from_encrypted(&foreign, "C:/keys/id_ed25519")
            .expect("key authentication must not depend on the stored password");
        assert!(cred.password.is_none());
        assert_eq!(cred.private_key_path.as_deref(), Some("C:/keys/id_ed25519"));
        assert_eq!(
            cred.authorization.identity["keyPath"],
            json!("C:/keys/id_ed25519")
        );
        assert!(cred.authorization.identity.get("encryptedSource").is_none());
        assert!(cred.authorization.identity.get("ephemeral").is_none());

        // Guard: the same value is still a hard failure for password auth.
        assert!(credential_from_encrypted(&foreign, "").is_err());
    }

    #[test]
    fn key_credential_identity_is_stable_and_names_only_the_key() {
        let legacy_pwd = base64_encode_bytes(b"synthetic-legacy-secret");
        let first = credential_from_encrypted(&legacy_pwd, "C:/keys/id_ed25519").unwrap();
        let second = credential_from_encrypted(&legacy_pwd, "C:/keys/id_ed25519").unwrap();
        // Key identity stays stable regardless of any stale password blob.
        assert_eq!(first.authorization.identity, second.authorization.identity);
        let identity = first.authorization.identity.to_string();
        assert!(!identity.contains("synthetic-legacy-secret"));
        assert!(!identity.contains(&legacy_pwd));

        // A relative key path still carries the base it was resolved against.
        let relative = credential_from_encrypted(&legacy_pwd, "keys/id_ed25519").unwrap();
        assert_eq!(
            relative.authorization.identity["keyBase"],
            json!(std::env::current_dir().unwrap().to_string_lossy())
        );
    }

    fn seed_profile_config(dir: &std::path::Path, profile: Value) -> (PathBuf, PathBuf) {
        let primary = dir.join("config.json");
        let anchor = dir.join("anchor.json");
        std::fs::write(
            &primary,
            serde_json::to_string(&json!({ "sshProfiles": [profile] })).unwrap(),
        )
        .unwrap();
        (primary, anchor)
    }

    #[test]
    #[cfg(windows)]
    fn upgrade_profile_auth_rewrites_a_legacy_password_to_dpapi() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("upgrade-legacy");
        let legacy = base64_encode_bytes(b"legacy-secret");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "encryptedPassword": legacy, "privateKeyPath": "" }),
        );

        let result = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &legacy).unwrap();
        assert_eq!(result["changed"], json!(true));
        let stored = result["encryptedPassword"].as_str().unwrap();
        assert!(
            stored.starts_with("dpapi:"),
            "rewritten in the current format"
        );
        assert_ne!(stored, legacy);
        assert_eq!(
            decrypt_password_value(stored).as_deref(),
            Some("legacy-secret")
        );

        // The file itself holds the new value, not only the reply.
        let config = load_config_from(&primary, &anchor);
        assert_eq!(config["sshProfiles"][0]["encryptedPassword"], json!(stored));

        // Idempotent: repeating with the superseded value is a stale no-op.
        let again = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &legacy).unwrap();
        assert_eq!(again["changed"], json!(false));
        assert_eq!(again["reason"], json!("stale"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upgrade_profile_auth_ignores_a_stale_expectation() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("upgrade-stale");
        let legacy = base64_encode_bytes(b"legacy-secret");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "encryptedPassword": legacy, "privateKeyPath": "" }),
        );
        let before = std::fs::read_to_string(&primary).unwrap();

        let result =
            upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", "some-other-ciphertext").unwrap();
        assert_eq!(result["changed"], json!(false));
        assert_eq!(result["reason"], json!("stale"));
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), before);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upgrade_profile_auth_leaves_an_undecryptable_password_alone() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        // An Electron OSCrypt blob from another machine: versioned payloads
        // never fall back to plaintext, so the migration must not write.
        let undecryptable = base64_encode_bytes(b"v10\x00\x01not-a-real-gcm-blob");
        let dir = config_test_dir("upgrade-undecryptable");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "encryptedPassword": undecryptable, "privateKeyPath": "" }),
        );
        let before = std::fs::read_to_string(&primary).unwrap();

        let result = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &undecryptable).unwrap();
        assert_eq!(result["changed"], json!(false));
        assert_eq!(result["reason"], json!("decrypt-failed"));
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), before);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upgrade_profile_auth_clears_a_password_stored_for_key_auth() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        // Key profiles never use the password: clear it without decrypting,
        // even when the ciphertext would fail decryption on this machine.
        let undecryptable = base64_encode_bytes(b"v10\x00\x01not-a-real-gcm-blob");
        let dir = config_test_dir("upgrade-key-clear");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "encryptedPassword": undecryptable,
                "privateKeyPath": "C:/keys/id_ed25519" }),
        );

        let result = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &undecryptable).unwrap();
        assert_eq!(result["changed"], json!(true));
        assert_eq!(result["encryptedPassword"], json!(""));
        let config = load_config_from(&primary, &anchor);
        assert_eq!(config["sshProfiles"][0]["encryptedPassword"], json!(""));
        assert_eq!(
            config["sshProfiles"][0]["privateKeyPath"],
            json!("C:/keys/id_ed25519")
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upgrade_profile_auth_skips_an_anchor_fallback() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("upgrade-anchor");
        // A directory at the primary path makes the read fail without looking
        // corrupt, so the loader falls back to the anchor recovery copy.
        let primary = dir.join("config.json");
        std::fs::create_dir(&primary).unwrap();
        let anchor = dir.join("anchor.json");
        let legacy = base64_encode_bytes(b"legacy-secret");
        std::fs::write(
            &anchor,
            serde_json::to_string(&json!({
                "sshProfiles": [{ "id": "p1", "encryptedPassword": legacy, "privateKeyPath": "" }]
            }))
            .unwrap(),
        )
        .unwrap();
        let before = std::fs::read_to_string(&anchor).unwrap();

        let result = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &legacy).unwrap();
        assert_eq!(result["changed"], json!(false));
        assert_eq!(result["reason"], json!("loaded-from-anchor"));
        assert_eq!(
            std::fs::read_to_string(&anchor).unwrap(),
            before,
            "the recovery copy must not be rewritten"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[cfg(windows)]
    fn upgrade_profile_auth_never_writes_while_config_saves_are_suppressed() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("upgrade-suppressed");
        let legacy = base64_encode_bytes(b"legacy-secret");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "encryptedPassword": legacy, "privateKeyPath": "" }),
        );
        let before = std::fs::read_to_string(&primary).unwrap();

        // A pending account seed survives the load and refuses the rewrite.
        CONFIG_SEED_PENDING.store(true, std::sync::atomic::Ordering::SeqCst);
        let seeded = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &legacy);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(seeded.is_err(), "a suppressed save must fail loudly");
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), before);

        // The persistence flag is cleared by a successful load by design, so
        // it can only be exercised directly against the save path.
        CONFIG_PERSIST_SUPPRESSED.store(true, std::sync::atomic::Ordering::SeqCst);
        let direct = save_config_to(&primary, &anchor, &json!({ "sshProfiles": [] }));
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(
            direct.is_err(),
            "suppressed persistence refuses every write"
        );
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), before);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upgrade_profile_auth_clears_a_password_beside_a_key_path() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        // Older data can carry both fields. A key path makes the connection use
        // publickey auth regardless of authType, so the password is dead weight
        // and is dropped without decrypting it.
        let undecryptable = base64_encode_bytes(b"v10\x00\x01not-a-real-gcm-blob");
        let dir = config_test_dir("upgrade-password-key");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "authType": "password", "encryptedPassword": undecryptable,
                "privateKeyPath": "C:/keys/old_id_ed25519" }),
        );

        let result = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &undecryptable).unwrap();
        assert_eq!(result["changed"], json!(true));
        assert_eq!(result["encryptedPassword"], json!(""));
        assert_eq!(result["authType"], json!("key"));
        let config = load_config_from(&primary, &anchor);
        assert_eq!(config["sshProfiles"][0]["encryptedPassword"], json!(""));
        assert_eq!(
            config["sshProfiles"][0]["authType"],
            json!("key"),
            "authType must normalize to key alongside clearing the unused password"
        );
        assert_eq!(
            config["sshProfiles"][0]["privateKeyPath"],
            json!("C:/keys/old_id_ed25519"),
            "the key path that drives authentication is kept"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[cfg(windows)]
    fn upgrade_profile_auth_migrates_legacy_key_auth_without_a_key_path() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        // A legacy profile may say "key" and still authenticate by password
        // because it has no key path. It must migrate like any password
        // profile, not be reported stale forever.
        let dir = config_test_dir("upgrade-key-without-path");
        let legacy = base64_encode_bytes(b"legacy-secret");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "authType": "key", "encryptedPassword": legacy,
                "privateKeyPath": "" }),
        );

        let result = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", &legacy).unwrap();
        assert_eq!(result["changed"], json!(true));
        let stored = result["encryptedPassword"].as_str().unwrap();
        assert!(stored.starts_with("dpapi:"));
        assert_eq!(
            decrypt_password_value(stored).as_deref(),
            Some("legacy-secret")
        );
        let config = load_config_from(&primary, &anchor);
        assert_eq!(config["sshProfiles"][0]["encryptedPassword"], json!(stored));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upgrade_profile_auth_is_a_noop_when_current_or_missing() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("upgrade-noop");
        let (primary, anchor) = seed_profile_config(
            &dir,
            json!({ "id": "p1", "encryptedPassword": "dpapi:stored", "privateKeyPath": "" }),
        );
        let before = std::fs::read_to_string(&primary).unwrap();

        let current = upgrade_ssh_profile_auth_in(&primary, &anchor, "p1", "dpapi:stored").unwrap();
        assert_eq!(current["changed"], json!(false));
        assert_eq!(current["reason"], json!("already-current"));
        let missing = upgrade_ssh_profile_auth_in(&primary, &anchor, "p2", "dpapi:other").unwrap();
        assert_eq!(missing["reason"], json!("profile-missing"));
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), before);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_primary_write_failure_succeeds_through_authoritative_anchor() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("missing-primary-anchor-success");
        let primary = dir.join("data/config.json");
        let anchor = dir.join("anchor/config.json");
        std::fs::create_dir_all(primary.parent().unwrap()).unwrap();
        // A directory at the temp path makes the primary atomic write fail
        // without creating a primary config, matching an unwritable data dir.
        std::fs::create_dir(primary.with_extension("json.tmp")).unwrap();
        let mut config = load_config_from(&primary, &anchor);
        assert_eq!(config, default_config());
        config["appearance"]["fontSize"] = json!(20);

        save_config_to(&primary, &anchor, &config).unwrap();

        assert!(!primary.exists());
        let reloaded = load_config_from(&primary, &anchor);
        assert_eq!(reloaded["appearance"]["fontSize"], 20);
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn unreadable_primary_write_failure_stays_loud_when_stale_primary_can_return() {
        use std::os::windows::fs::OpenOptionsExt;
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("unreadable-primary-anchor-failure");
        let primary = dir.join("data/config.json");
        let anchor = dir.join("anchor/config.json");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        write_config_to_dir(
            anchor.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 18 } }),
        )
        .unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&primary)
            .unwrap();
        let mut config = load_config_from(&primary, &anchor);
        assert_eq!(config["appearance"]["fontSize"], 18);
        config["appearance"]["fontSize"] = json!(20);

        let error = save_config_to(&primary, &anchor, &config).unwrap_err();
        assert!(
            error.contains("active configuration was not saved"),
            "{error}"
        );
        let recovery: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(recovery["appearance"]["fontSize"], 20);

        drop(lock);
        assert_eq!(
            load_config_from(&primary, &anchor)["appearance"]["fontSize"],
            12
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn readable_primary_write_failure_never_reports_recovery_as_saved() {
        use std::os::windows::fs::OpenOptionsExt;
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("readable-write-failure");
        let primary = dir.join("data/config.json");
        let anchor = dir.join("anchor/config.json");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        write_config_to_dir(anchor.parent().unwrap(), &json!({ "dataDir": primary.parent().unwrap().to_string_lossy(), "appearance": { "fontSize": 12 } })).unwrap();
        // Read sharing remains available, but replacing the existing primary
        // is denied. This must not be confused with a failed configuration read.
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&primary)
            .unwrap();
        for size in [18, 20] {
            let mut config = load_config_from(&primary, &anchor);
            assert_eq!(config["appearance"]["fontSize"], 12);
            config["appearance"]["fontSize"] = json!(size);
            let error = save_config_to(&primary, &anchor, &config).unwrap_err();
            assert!(
                error.contains("active configuration was not saved"),
                "{error}"
            );
            let recovery: Value =
                serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
            assert_eq!(recovery["appearance"]["fontSize"], size);
            assert_eq!(
                recovery["dataDir"],
                primary.parent().unwrap().to_string_lossy().as_ref()
            );
            assert_eq!(
                load_config_from(&primary, &anchor)["appearance"]["fontSize"],
                12
            );
        }
        drop(lock);
        let mut recovered = load_config_from(&dir.join("missing.json"), &anchor);
        assert_eq!(recovered["appearance"]["fontSize"], 20);
        recovered["appearance"]["fontSize"] = json!(22);
        save_config_to(&primary, &anchor, &recovered).unwrap();
        assert_eq!(
            load_config_from(&primary, &anchor)["appearance"]["fontSize"],
            22
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn data_dir_switch_current_read_failure_preserves_targets_and_pointer() {
        use std::os::windows::fs::OpenOptionsExt;
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("migration-current-read-failure");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        let default = dir.join("default/config.json");
        let target = dir.join("target");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 27 } }),
        )
        .unwrap();
        write_config_to_dir(
            anchor.parent().unwrap(),
            &json!({ "dataDir": primary.parent().unwrap().to_string_lossy() }),
        )
        .unwrap();
        write_config_to_dir(default.parent().unwrap(), &json!({ "keep": "default" })).unwrap();
        let pointer_before = std::fs::read_to_string(&anchor).unwrap();
        let default_before = std::fs::read_to_string(&default).unwrap();
        assert_eq!(
            load_config_from(&primary, &anchor)["appearance"]["fontSize"],
            27
        );
        assert!(!CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst));
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&primary)
            .unwrap();
        let failed = set_data_dir_from(
            &primary,
            &anchor,
            &default,
            &target.to_string_lossy(),
            false,
        );
        assert_eq!(failed["code"], "config-unreadable");
        assert!(!target.exists(), "failed read must not create the target");
        write_config_to_dir(&target, &json!({ "keep": "custom" })).unwrap();
        let target_before = std::fs::read_to_string(target.join("config.json")).unwrap();
        for destination in [target.to_string_lossy().into_owned(), String::new()] {
            let failed = set_data_dir_from(&primary, &anchor, &default, &destination, true);
            assert_eq!(failed["code"], "config-unreadable");
        }
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), pointer_before);
        assert_eq!(std::fs::read_to_string(&default).unwrap(), default_before);
        assert_eq!(
            std::fs::read_to_string(target.join("config.json")).unwrap(),
            target_before
        );
        drop(lock);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_save_leaves_invalid_recovery_anchor_unchanged() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        let dir = config_test_dir("invalid-recovery-anchor");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        std::fs::create_dir(primary.with_extension("json.tmp")).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "{\"dataDir\":").unwrap();
        assert!(save_config_to(
            &primary,
            &anchor,
            &json!({ "appearance": { "fontSize": 20 } })
        )
        .is_err());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), "{\"dataDir\":");
        assert_eq!(
            load_config_from(&primary, &anchor)["appearance"]["fontSize"],
            12
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn data_dir_switch_uses_successful_current_read_over_stale_suppression() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("migration-current-success");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        let default = dir.join("default/config.json");
        let target = dir.join("target");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 27 } }),
        )
        .unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(true, std::sync::atomic::Ordering::SeqCst);
        let switched = set_data_dir_from(
            &primary,
            &anchor,
            &default,
            &target.to_string_lossy(),
            false,
        );
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(switched["ok"], true);
        let migrated: Value =
            serde_json::from_str(&std::fs::read_to_string(target.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(migrated["appearance"]["fontSize"], 27);
        let pointer: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(pointer["dataDir"], target.to_string_lossy().as_ref());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn data_dir_switch_corrupt_source_is_read_only() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        let dir = config_test_dir("migration-corrupt-source");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        let target = dir.join("target");
        write_config_to_dir(primary.parent().unwrap(), &json!({})).unwrap();
        std::fs::write(&primary, "{invalid").unwrap();
        write_config_to_dir(anchor.parent().unwrap(), &json!({ "dataDir": "original" })).unwrap();
        let pointer_before = std::fs::read_to_string(&anchor).unwrap();
        let failed = set_data_dir_from(
            &primary,
            &anchor,
            &dir.join("default/config.json"),
            &target.to_string_lossy(),
            false,
        );
        assert_eq!(failed["code"], "config-unreadable");
        assert!(!target.exists());
        assert_eq!(std::fs::read_to_string(&primary).unwrap(), "{invalid");
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), pointer_before);
        assert_eq!(
            std::fs::read_dir(primary.parent().unwrap())
                .unwrap()
                .count(),
            1,
            "migration must not create corruption backups or reset the source"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_read_accepts_full_mirror_and_known_first_run_only() {
        let dir = config_test_dir("migration-read-provenance");
        let primary = dir.join("primary/config.json");
        let anchor = dir.join("anchor/config.json");
        assert_eq!(
            read_config_for_migration_from(&primary, &anchor).unwrap(),
            default_config()
        );
        std::fs::create_dir_all(&primary).unwrap();
        write_config_to_dir(
            anchor.parent().unwrap(),
            &json!({ "dataDir": "unreadable-target" }),
        )
        .unwrap();
        assert!(read_config_for_migration_from(&primary, &anchor).is_err());
        write_config_to_dir(
            anchor.parent().unwrap(),
            &json!({ "dataDir": "unreadable-target", "appearance": { "fontSize": 31 } }),
        )
        .unwrap();
        let recovered = read_config_for_migration_from(&primary, &anchor).unwrap();
        assert_eq!(recovered["appearance"]["fontSize"], 31);
        assert!(recovered.get("dataDir").is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn data_dir_switch_target_write_failure_preserves_pointer_and_existing_data() {
        let dir = config_test_dir("migration-target-write-failure");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        let target = dir.join("target");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 27 } }),
        )
        .unwrap();
        write_config_to_dir(anchor.parent().unwrap(), &json!({ "dataDir": "original" })).unwrap();
        write_config_to_dir(&target, &json!({ "keep": "target" })).unwrap();
        std::fs::create_dir(target.join("config.json.tmp")).unwrap();
        let target_before = std::fs::read_to_string(target.join("config.json")).unwrap();
        let pointer_before = std::fs::read_to_string(&anchor).unwrap();
        let failed = set_data_dir_from(
            &primary,
            &anchor,
            &dir.join("default/config.json"),
            &target.to_string_lossy(),
            true,
        );
        assert!(failed.get("error").is_some());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), pointer_before);
        assert_eq!(
            std::fs::read_to_string(target.join("config.json")).unwrap(),
            target_before
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn data_dir_switch_initializes_only_when_both_sources_are_missing() {
        let dir = config_test_dir("migration-first-run");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        let target = dir.join("target");
        let switched = set_data_dir_from(
            &primary,
            &anchor,
            &dir.join("default/config.json"),
            &target.to_string_lossy(),
            false,
        );
        assert_eq!(switched["ok"], true);
        let migrated: Value =
            serde_json::from_str(&std::fs::read_to_string(target.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(migrated, default_config());
        let pointer: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(pointer["dataDir"], target.to_string_lossy().as_ref());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_anchor_corruption_never_selects_stale_default_config() {
        let dir = config_test_dir("migration-anchor-corrupt");
        let anchor = dir.join("anchor/config.json");
        let default = dir.join("default/config.json");
        let target = dir.join("target");
        write_config_to_dir(
            default.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "{\"dataDir\":\"missing-end").unwrap();
        let anchor_before = std::fs::read_to_string(&anchor).unwrap();
        let default_before = std::fs::read_to_string(&default).unwrap();
        let result = set_data_dir_from_anchor(&anchor, &default, &target.to_string_lossy(), false);
        assert_eq!(result["code"], "config-unreadable");
        assert!(!target.exists());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_before);
        assert_eq!(std::fs::read_to_string(&default).unwrap(), default_before);
        let reset = set_data_dir_from_anchor(&anchor, &default, "", true);
        assert_eq!(reset["code"], "config-unreadable");
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_before);
        assert_eq!(std::fs::read_to_string(&default).unwrap(), default_before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn migration_anchor_read_failure_never_selects_stale_default_config() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = config_test_dir("migration-anchor-unreadable");
        let anchor = dir.join("anchor/config.json");
        let current = dir.join("current/config.json");
        let default = dir.join("default/config.json");
        let target = dir.join("target");
        write_config_to_dir(
            current.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 27 } }),
        )
        .unwrap();
        write_config_to_dir(
            default.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        write_config_to_dir(
            anchor.parent().unwrap(),
            &json!({ "dataDir": current.parent().unwrap().to_string_lossy() }),
        )
        .unwrap();
        let anchor_before = std::fs::read_to_string(&anchor).unwrap();
        let default_before = std::fs::read_to_string(&default).unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&anchor)
            .unwrap();
        let result = set_data_dir_from_anchor(&anchor, &default, &target.to_string_lossy(), false);
        let reset = set_data_dir_from_anchor(&anchor, &default, "", true);
        drop(lock);
        assert_eq!(result["code"], "config-unreadable");
        assert_eq!(reset["code"], "config-unreadable");
        assert!(!target.exists());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_before);
        assert_eq!(std::fs::read_to_string(&default).unwrap(), default_before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn migration_anchor_valid_custom_pointer_selects_current_config() {
        let dir = config_test_dir("migration-anchor-valid-custom");
        let anchor = dir.join("anchor/config.json");
        let current = dir.join("current/config.json");
        let default = dir.join("default/config.json");
        let target = dir.join("target");
        write_config_to_dir(
            current.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 27 } }),
        )
        .unwrap();
        write_config_to_dir(
            default.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        write_config_to_dir(
            anchor.parent().unwrap(),
            &json!({ "dataDir": current.parent().unwrap().to_string_lossy() }),
        )
        .unwrap();
        let result = set_data_dir_from_anchor(&anchor, &default, &target.to_string_lossy(), false);
        assert_eq!(result["ok"], true);
        let migrated: Value =
            serde_json::from_str(&std::fs::read_to_string(target.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(migrated["appearance"]["fontSize"], 27);
        let stale: Value =
            serde_json::from_str(&std::fs::read_to_string(&default).unwrap()).unwrap();
        assert_eq!(stale["appearance"]["fontSize"], 12);
        let pointer: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(pointer["dataDir"], target.to_string_lossy().as_ref());
        std::fs::remove_dir_all(dir).unwrap();
    }

    // ── Per-machine data isolation: account-local default dir, one-time seed ──

    fn write_json(path: &std::path::Path, value: &Value) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            path,
            serde_json::to_string_pretty(value).unwrap_or_default(),
        )
        .unwrap();
    }

    fn read_json(path: &std::path::Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn release_default_data_dir_follows_the_account_not_the_install_dir() {
        // The release default must live in the account's Local App Data: on a
        // per-machine install (Program Files, shared by every account) the old
        // `<exe>/data` default made all accounts write one shared config. The
        // install directory is deliberately not an input to this function.
        let root = config_test_dir("release-default");
        let roaming = root.join("roaming");
        let account_a = root.join("users/a/AppData/Local");
        let account_b = root.join("users/b/AppData/Local");
        assert_eq!(
            release_default_data_dir(Some(&account_a), &roaming),
            account_a.join("ZTerm")
        );
        assert_eq!(
            release_default_data_dir(Some(&account_b), &roaming),
            account_b.join("ZTerm")
        );
        assert_ne!(
            release_default_data_dir(Some(&account_a), &roaming),
            release_default_data_dir(Some(&account_b), &roaming),
            "two accounts on one machine must never share a default data dir"
        );
        // A missing known folder falls back to the account's roaming profile,
        // never to a directory beside the executable.
        assert_eq!(
            release_default_data_dir(None, &roaming),
            roaming.join("ZTerm")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_release_config_is_the_executables_data_config() {
        let root = config_test_dir("legacy-path");
        let install = root.join("install");
        assert_eq!(
            legacy_release_data_config_from(Some(&install)),
            Some(install.join("data").join("config.json"))
        );
        assert_eq!(legacy_release_data_config_from(None), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_prefers_the_legacy_release_config_over_the_anchor_mirror() {
        let root = config_test_dir("seed-legacy-first");
        let anchor = root.join("anchor/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(
            &anchor,
            &json!({ "appearance": { "fontSize": 18 }, "lastTabs": ["anchor-tab"] }),
        );
        write_json(
            &legacy,
            &json!({ "appearance": { "fontSize": 21 }, "lastTabs": ["legacy-tab"] }),
        );
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        let seeded = read_json(&target_dir.join("config.json"));
        assert_eq!(seeded["appearance"]["fontSize"], 21);
        assert!(
            seeded.get("lastTabs").is_none(),
            "external legacy config must not carry lastTabs into the account"
        );
        // The external legacy file itself is untouched.
        assert_eq!(
            read_json(&legacy)["appearance"]["fontSize"],
            json!(21),
            "the legacy shared config must not be modified or removed"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_preserves_in_account_legacy_config_verbatim() {
        let root = config_test_dir("seed-in-account-legacy");
        let anchor = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = target_dir.join("data/config.json");
        write_json(
            &legacy,
            &json!({
                "appearance": { "fontSize": 22 },
                "lastTabs": [{ "type": "local", "command": "pwsh.exe" }],
                "profiles": [{ "id": "custom", "command": "pwsh.exe" }],
                "quickCommands": [{ "name": "uptime", "cmd": "uptime" }],
                "terminal": { "defaultShell": "custom", "updateProxy": "http://127.0.0.1:7890" },
                "sshProfiles": [{
                    "id": "s1",
                    "host": "10.0.0.1",
                    "encryptedPassword": "enc",
                    "privateKeyPath": "C:/keys/id_ed25519",
                    "loginScripts": [{ "expect": "$", "send": "ls" }]
                }]
            }),
        );
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        let seeded = read_json(&target_dir.join("config.json"));
        assert_eq!(seeded["lastTabs"][0]["command"], "pwsh.exe");
        assert_eq!(seeded["profiles"][0]["id"], "custom");
        assert_eq!(seeded["quickCommands"][0]["name"], "uptime");
        assert_eq!(seeded["terminal"]["defaultShell"], "custom");
        assert_eq!(seeded["terminal"]["updateProxy"], "http://127.0.0.1:7890");
        assert_eq!(seeded["sshProfiles"][0]["encryptedPassword"], "enc");
        assert_eq!(
            seeded["sshProfiles"][0]["privateKeyPath"],
            "C:/keys/id_ed25519"
        );
        assert_eq!(seeded["sshProfiles"][0]["loginScripts"][0]["send"], "ls");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_preserves_anchor_mirror_verbatim() {
        let root = config_test_dir("seed-anchor-verbatim");
        let anchor = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        write_json(
            &anchor,
            &json!({
                "appearance": { "fontSize": 19 },
                "lastTabs": [{ "type": "local", "command": "cmd.exe" }],
                "profiles": [{ "id": "custom", "command": "pwsh.exe" }],
                "quickCommands": [{ "name": "who", "cmd": "whoami" }],
                "terminal": { "defaultShell": "custom" },
                "sshProfiles": [{
                    "id": "s1",
                    "host": "10.0.0.2",
                    "encryptedPassword": "enc",
                    "privateKeyPath": "C:/keys/id_rsa",
                    "loginScripts": [{ "expect": "$", "send": "id" }]
                }]
            }),
        );
        assert_eq!(
            seed_account_config(&anchor, &target_dir, None),
            AccountSeed::Seeded
        );
        let seeded = read_json(&target_dir.join("config.json"));
        assert_eq!(seeded["lastTabs"][0]["command"], "cmd.exe");
        assert_eq!(seeded["profiles"][0]["id"], "custom");
        assert_eq!(seeded["quickCommands"][0]["name"], "who");
        assert_eq!(seeded["terminal"]["defaultShell"], "custom");
        assert_eq!(seeded["sshProfiles"][0]["encryptedPassword"], "enc");
        assert_eq!(seeded["sshProfiles"][0]["privateKeyPath"], "C:/keys/id_rsa");
        assert_eq!(seeded["sshProfiles"][0]["loginScripts"][0]["send"], "id");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_sanitizes_external_legacy_config_fields() {
        let root = config_test_dir("seed-external-sanitize");
        let anchor = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(
            &legacy,
            &json!({
                "version": 1,
                "appearance": { "fontSize": 21, "theme": "dark" },
                "shortcuts": { "newTab": "Ctrl+T" },
                "highlightRules": [{ "id": "h1", "text": "WARN", "enabled": true, "isRegExp": false, "foregroundColor": "#ffaa00" }],
                "highlightEnabled": true,
                "highlightAlternateDisable": false,
                "lastTabs": [{ "type": "ssh", "profileId": "s1" }],
                "profiles": [{ "id": "override", "command": "powershell.exe" }],
                "quickCommands": [{ "name": "q1", "cmd": "echo hi" }],
                "dataDir": "D:/other",
                "terminal": {
                    "cursor": "block",
                    "scrollback": 8000,
                    "defaultShell": "override",
                    "startupDir": "C:/temp",
                    "updateProxy": "http://127.0.0.1:8080",
                    "osc52": true
                },
                "sshProfiles": [{
                    "id": "s1",
                    "name": "Dev Box",
                    "group": "Team",
                    "host": "192.0.2.5",
                    "port": 2200,
                    "username": "alice",
                    "note": "jump",
                    "encryptedPassword": "v10:other-account",
                    "password": "plain",
                    "privateKeyPath": "C:/shared/key",
                    "loginScripts": [{ "expect": "$", "send": "env" }]
                }]
            }),
        );
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        let seeded_path = target_dir.join("config.json");
        let seeded = read_json(&seeded_path);
        assert_eq!(seeded["appearance"]["fontSize"], 21);
        assert_eq!(seeded["shortcuts"]["newTab"], "Ctrl+T");
        assert_eq!(seeded["highlightRules"][0]["id"], "h1");
        assert_eq!(seeded["terminal"]["cursor"], "block");
        assert_eq!(seeded["terminal"]["scrollback"], 8000);
        assert!(seeded["terminal"].get("defaultShell").is_none());
        assert!(seeded["terminal"].get("startupDir").is_none());
        assert!(seeded["terminal"].get("updateProxy").is_none());
        assert!(seeded["terminal"].get("osc52").is_none());
        assert!(seeded.get("lastTabs").is_none());
        assert!(seeded.get("profiles").is_none());
        assert!(seeded.get("quickCommands").is_none());
        assert!(seeded.get("dataDir").is_none());
        assert_eq!(seeded["sshProfiles"][0]["host"], "192.0.2.5");
        assert_eq!(seeded["sshProfiles"][0]["port"], 2200);
        assert_eq!(seeded["sshProfiles"][0]["username"], "alice");
        assert!(seeded["sshProfiles"][0].get("encryptedPassword").is_none());
        assert!(seeded["sshProfiles"][0].get("password").is_none());
        assert!(seeded["sshProfiles"][0].get("privateKeyPath").is_none());
        assert!(seeded["sshProfiles"][0].get("loginScripts").is_none());

        let loaded = load_config_from(&seeded_path, &anchor);
        assert_eq!(loaded["lastTabs"], json!([]));
        assert_eq!(loaded["profiles"][0]["id"], "powershell");
        assert_eq!(loaded["sshProfiles"][0]["host"], "192.0.2.5");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_filters_appearance_to_visual_keys_and_keeps_explicit_osc52_false() {
        let root = config_test_dir("seed-appearance-filter");
        let anchor = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(
            &legacy,
            &json!({
                "appearance": {
                    "fontSize": 17,
                    "startupDir": "D:/extra-startup",
                    "defaultShell": "extra-shell",
                    "updateProxy": "http://127.0.0.1:9999",
                    "osc52": true
                },
                "terminal": {
                    "osc52": false,
                    "cursor": "bar"
                }
            }),
        );
        assert_eq!(
            seed_account_config(&anchor, &target, Some(&legacy)),
            AccountSeed::Seeded
        );
        let seeded = read_json(&target.join("config.json"));
        assert_eq!(seeded["appearance"]["fontSize"], 17);
        assert!(seeded["appearance"].get("startupDir").is_none());
        assert!(seeded["appearance"].get("defaultShell").is_none());
        assert!(seeded["appearance"].get("updateProxy").is_none());
        assert!(seeded["appearance"].get("osc52").is_none());
        assert_eq!(seeded["terminal"]["osc52"], false);
        assert_eq!(seeded["terminal"]["cursor"], "bar");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_stripped_only_external_config_falls_back_to_anchor() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);

        let root = config_test_dir("seed-stripped-empty");
        let anchor_a = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_a = root.join("users/a/AppData/Local/ZTerm");
        let legacy_stripped = root.join("install/data/config.json");
        write_json(
            &legacy_stripped,
            &json!({
                "lastTabs": [{ "type": "local", "command": "cmd.exe" }],
                "profiles": [{ "id": "custom", "command": "pwsh.exe" }],
                "appearance": { "startupDir": "D:/bad" }
            }),
        );
        write_json(&anchor_a, &json!({ "appearance": { "fontSize": 19 } }));

        assert_eq!(
            seed_account_config(&anchor_a, &target_a, Some(&legacy_stripped)),
            AccountSeed::Seeded
        );
        assert!(!CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            19
        );

        let anchor_b = root.join("users/b/AppData/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&anchor_b, &target_b, Some(&legacy_stripped)),
            AccountSeed::Skipped
        );
        assert!(!CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));

        let mut cfg = default_config();
        cfg["appearance"]["fontSize"] = json!(24);
        save_config_to(&target_b.join("config.json"), &anchor_b, &cfg).unwrap();
        assert_eq!(
            read_json(&target_b.join("config.json"))["appearance"]["fontSize"],
            24
        );

        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn account_seed_unreadable_file_branches_by_origin() {
        use std::os::windows::fs::OpenOptionsExt;
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);

        // External non-empty file locked with share_mode(0): config_has_content is true,
        // read_and_classify_seed_file returns Err, and seed falls back to anchor without suppressing saves.
        let root = config_test_dir("seed-unreadable-origin");
        let external_legacy = root.join("install/data/config.json");
        write_json(
            &external_legacy,
            &json!({ "appearance": { "fontSize": 22 } }),
        );
        let ext_lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&external_legacy)
            .unwrap();

        let anchor_a = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_a = root.join("users/a/AppData/Local/ZTerm");
        write_json(&anchor_a, &json!({ "appearance": { "fontSize": 18 } }));
        assert_eq!(
            seed_account_config(&anchor_a, &target_a, Some(&external_legacy)),
            AccountSeed::Seeded
        );
        assert!(!CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            18
        );

        let anchor_b = root.join("users/b/AppData/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&anchor_b, &target_b, Some(&external_legacy)),
            AccountSeed::Skipped
        );
        assert!(!CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));
        drop(ext_lock);

        // Account-local non-empty file locked with share_mode(0): config_has_content is true,
        // read_and_classify_seed_file returns Err, and InAccount origin fails closed + suppresses saves.
        let anchor_c = root.join("users/c/AppData/Roaming/ZTerm/config.json");
        let target_c = root.join("users/c/AppData/Local/ZTerm");
        let in_account_legacy = target_c.join("data/config.json");
        write_json(
            &in_account_legacy,
            &json!({ "appearance": { "fontSize": 27 } }),
        );
        let local_lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&in_account_legacy)
            .unwrap();
        assert_eq!(
            seed_account_config(&anchor_c, &target_c, Some(&in_account_legacy)),
            AccountSeed::Failed
        );
        assert!(CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));
        let save_err = save_config_to(&target_c.join("config.json"), &anchor_c, &default_config())
            .unwrap_err();
        assert!(save_err.contains("seed"), "{save_err}");

        // Next launch after lock release: seed succeeds cleanly.
        drop(local_lock);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            seed_account_config(&anchor_c, &target_c, Some(&in_account_legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_c.join("config.json"))["appearance"]["fontSize"],
            27
        );

        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_invalid_external_json_falls_back_to_anchor_and_never_suppresses_saves() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);

        let root = config_test_dir("seed-invalid-external");
        let anchor_a = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_a = root.join("users/a/AppData/Local/ZTerm");
        let legacy_bad = root.join("install/data/config.json");
        std::fs::create_dir_all(legacy_bad.parent().unwrap()).unwrap();
        std::fs::write(&legacy_bad, b"{not valid json").unwrap();
        write_json(&anchor_a, &json!({ "appearance": { "fontSize": 18 } }));

        assert_eq!(
            seed_account_config(&anchor_a, &target_a, Some(&legacy_bad)),
            AccountSeed::Seeded
        );
        assert!(!CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            18
        );

        let anchor_b = root.join("users/b/AppData/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&anchor_b, &target_b, Some(&legacy_bad)),
            AccountSeed::Skipped
        );
        assert!(!CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst));

        let mut cfg = default_config();
        cfg["appearance"]["fontSize"] = json!(25);
        save_config_to(&target_b.join("config.json"), &anchor_b, &cfg).unwrap();
        assert_eq!(
            read_json(&target_b.join("config.json"))["appearance"]["fontSize"],
            25
        );

        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_falls_back_to_the_anchor_mirror_when_no_legacy_config_exists() {
        let root = config_test_dir("seed-anchor-fallback");
        let anchor = root.join("anchor/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(&anchor, &json!({ "appearance": { "fontSize": 18 } }));
        // The legacy path is absent on disk (fresh per-user install) and also
        // unavailable as a path (current_exe failed): both fall back to the
        // anchor mirror.
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            18
        );
        let target_dir_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&anchor, &target_dir_b, None),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir_b.join("config.json"))["appearance"]["fontSize"],
            18
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_respects_custom_pointer_and_existing_target_config() {
        let root = config_test_dir("seed-skip");
        let legacy = root.join("install/data/config.json");
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        // A valid custom dataDir pointer already routes this account to its
        // own directory: no seed, nothing created.
        let anchor = root.join("anchor-pointer/config.json");
        write_json(&anchor, &json!({ "dataDir": "D:/zterm-data" }));
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Skipped
        );
        assert!(!target_dir.exists());
        // An existing target config wins over any seed source.
        let anchor = root.join("anchor-plain/config.json");
        write_json(&anchor, &json!({ "appearance": { "fontSize": 18 } }));
        let target_dir = root.join("users/b/AppData/Local/ZTerm");
        write_json(
            &target_dir.join("config.json"),
            &json!({ "appearance": { "fontSize": 30 }, "marker": "account-b" }),
        );
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Skipped
        );
        let kept = read_json(&target_dir.join("config.json"));
        assert_eq!(kept["marker"], "account-b");
        assert_eq!(kept["appearance"]["fontSize"], 30);
        // A zero-length remnant counts as absent and is replaced by the seed.
        let target_dir = root.join("users/c/AppData/Local/ZTerm");
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::write(target_dir.join("config.json"), "").unwrap();
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            21
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_failure_suppresses_config_saves_and_retries_next_launch() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        let root = config_test_dir("seed-fail-suppress");
        let anchor = root.join("anchor/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(&anchor, &json!({ "appearance": { "fontSize": 18 } }));
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        // A file where the target directory belongs makes the publish fail.
        std::fs::create_dir_all(root.join("users/a/AppData")).unwrap();
        std::fs::write(root.join("users/a/AppData/Local"), b"").unwrap();
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Failed
        );
        assert!(
            CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst),
            "a failed seed must suppress saves: writing now could plant defaults over the seed source"
        );
        // Saves are refused while the seed is pending: neither the account
        // target nor the anchor may be written.
        let anchor_before = std::fs::read_to_string(&anchor).unwrap();
        let error = save_config_to(&target_dir.join("config.json"), &anchor, &default_config())
            .unwrap_err();
        assert!(error.contains("seed"), "{error}");
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_before);
        // Next launch (fresh process state): the blocker is gone and the seed
        // retry publishes the real legacy content — never masked by defaults.
        std::fs::remove_file(root.join("users/a/AppData/Local")).unwrap();
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            21
        );
        // With the seed landed, a normal save works again.
        let mut config = default_config();
        config["appearance"]["fontSize"] = json!(24);
        save_config_to(&target_dir.join("config.json"), &anchor, &config).unwrap();
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            24
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn one_legacy_config_seeds_two_accounts_independently() {
        // Calls save_config_to: hold the shared flag lock so a parallel test
        // latching the seed-pending suppression cannot refuse this save.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        // Per-machine upgrade: the legacy shared config is readable by every
        // account (installer leaves it read-only); each account seeds its own
        // copy once and later saves never cross account boundaries.
        let root = config_test_dir("seed-two-accounts");
        let legacy = root.join("install/data/config.json");
        write_json(
            &legacy,
            &json!({ "appearance": { "fontSize": 21 }, "sshProfiles": [{ "id": "s1" }] }),
        );
        let anchor_a = root.join("users/a/Roaming/ZTerm/config.json");
        let target_a = root.join("users/a/Local/ZTerm");
        let anchor_b = root.join("users/b/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/Local/ZTerm");
        assert_eq!(
            seed_account_config(&anchor_a, &target_a, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            seed_account_config(&anchor_b, &target_b, Some(&legacy)),
            AccountSeed::Seeded
        );
        // Account A edits and saves; account B and the shared copy stay intact.
        let mut config = read_json(&target_a.join("config.json"));
        config["appearance"]["fontSize"] = json!(32);
        save_config_to(&target_a.join("config.json"), &anchor_a, &config).unwrap();
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            32
        );
        assert_eq!(
            read_json(&target_b.join("config.json"))["appearance"]["fontSize"],
            21,
            "account B's copy is untouched by account A's save"
        );
        assert_eq!(
            read_json(&legacy)["appearance"]["fontSize"],
            21,
            "the legacy shared config is never written again"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_copies_only_config_json_and_leaves_no_temp_files() {
        let root = config_test_dir("seed-copy-scope");
        let anchor = root.join("anchor/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy_dir = root.join("install/data");
        write_json(
            &legacy_dir.join("config.json"),
            &json!({ "appearance": { "fontSize": 21 } }),
        );
        // Sensitive siblings must never travel with the seed: private key
        // files stay in the legacy location and DPAPI ciphertext inside
        // config.json stays bound to the account that encrypted it.
        std::fs::write(legacy_dir.join("id_ed25519"), "private key fixture").unwrap();
        std::fs::write(legacy_dir.join("known_hosts.json"), "{}").unwrap();
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy_dir.join("config.json"))),
            AccountSeed::Seeded
        );
        let entries: Vec<String> = std::fs::read_dir(&target_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["config.json".to_string()]);
        assert!(std::fs::read_to_string(legacy_dir.join("id_ed25519"))
            .is_ok_and(|content| content == "private key fixture"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_failed_publish_leaves_no_temp_files() {
        // Takes the shared flag lock: a Failed outcome latches the global
        // seed-pending suppression, which must not leak into parallel tests.
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        let root = config_test_dir("seed-fail-hygiene");
        let anchor = root.join("anchor/config.json");
        let legacy = root.join("install/data/config.json");
        write_json(&anchor, &json!({ "appearance": { "fontSize": 18 } }));
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        // A directory at the config.json name defeats the publish (the temp
        // file lands, the non-overwriting hard link cannot): the temp sibling
        // must be cleaned up and the failure must be reported.
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::create_dir(target_dir.join("config.json")).unwrap();
        let outcome = seed_account_config(&anchor, &target_dir, Some(&legacy));
        assert_eq!(outcome, AccountSeed::Failed);
        let leftovers: Vec<String> = std::fs::read_dir(&target_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name != "config.json")
            .collect();
        assert!(
            leftovers.is_empty(),
            "failed publish must clean its temp siblings: {leftovers:?}"
        );
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_dir_all(root).unwrap();
    }

    // ── Installer ACL contract (static: never run the installer in tests) ──

    fn installer_nsh_text() -> String {
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), r"\installer.nsh")).unwrap()
    }

    fn installer_nsi_text() -> String {
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), r"\nsis\installer.nsi"))
            .unwrap()
    }

    fn installer_uninstall_app_data_block(text: &str) -> &str {
        let start = text
            .find("; Delete app data if the checkbox is selected")
            .expect("uninstall app-data block present");
        let end = text[start..]
            .find("\n  ${EndIf}")
            .map(|offset| start + offset + "\n  ${EndIf}".len())
            .expect("uninstall app-data block terminated");
        &text[start..end]
    }

    fn installer_postinstall_macro(text: &str) -> &str {
        let start = text
            .find("!macro NSIS_HOOK_POSTINSTALL")
            .expect("POSTINSTALL hook present");
        let end = text[start..]
            .find("!macroend")
            .map(|offset| start + offset + "!macroend".len())
            .expect("POSTINSTALL hook terminated");
        &text[start..end]
    }

    #[test]
    fn installer_never_creates_or_grants_write_access_on_the_data_dir() {
        let text = installer_nsh_text();
        let postinstall = installer_postinstall_macro(&text);
        assert!(
            !postinstall.contains("CreateDirectory \"$INSTDIR\\data\""),
            "the installer must not pre-create a shared data directory"
        );
        for grant in ["(OI)(CI)(M)", "(M)\"", ":(M)"] {
            assert!(
                !postinstall.contains(grant),
                "no account may receive modify access: found {grant}"
            );
        }
    }

    #[test]
    fn installer_locks_legacy_shared_data_to_read_execute_or_aborts() {
        let text = installer_nsh_text();
        let expected_sddl =
            "D:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;0x1200a9;;;S-1-5-32-545)(A;;0x1200a9;;;S-1-3-4)";
        assert_eq!(
            installer_legacy_data_sddl(&text),
            expected_sddl,
            "ZTERM_LEGACY_DATA_SDDL must grant SYSTEM F, Administrators F, Users RX, Owner Rights RX with protected DACL"
        );
        assert!(
            !installer_nsi_text().contains("ZTERM_LEGACY_DATA_SDDL"),
            "installer.nsi must never override the shipped SDDL define"
        );

        let code_lines: String = text
            .lines()
            .filter(|line| !line.trim_start().starts_with(';'))
            .collect::<Vec<_>>()
            .join("\n");

        // All positive assertions run against active (non-comment) lines only.
        assert!(
            code_lines.contains("S-1-3-4"),
            "OWNER RIGHTS ACE must be defined"
        );
        assert!(
            code_lines.contains("i 0x00060000") && code_lines.contains("i 0x02200000"),
            "CreateFileW must open with READ_CONTROL|WRITE_DAC and BACKUP_SEMANTICS|OPEN_REPARSE_POINT"
        );
        assert!(
            code_lines.contains("0x00000400"),
            "must inspect FILE_ATTRIBUTE_REPARSE_POINT on the open handle"
        );
        assert!(
            code_lines.contains("GetFileInformationByHandle"),
            "must query attributes and hardlink count on the open handle"
        );
        assert!(
            code_lines.contains("+ 40") && code_lines.contains("$7 > 1"),
            "must inspect nNumberOfLinks and skip hardlinked files"
        );
        assert!(
            code_lines.contains("GetFinalPathNameByHandleW"),
            "must verify open handle containment under root"
        );
        assert!(
            code_lines.contains("SetKernelObjectSecurity(p r4, i 4, p $_ZTermAclSD) i .r6 ?e"),
            "must apply protected SD strictly on the single open handle"
        );
        assert!(
            code_lines.contains("GetFullPathNameW") && code_lines.contains(r"\\?\"),
            "must normalize root path to extended-length form"
        );
        assert!(
            code_lines.contains("FindFirstFileW")
                && code_lines.contains("FindNextFileW")
                && code_lines.contains("FindClose")
                && code_lines.contains("$8 = 18"),
            "must enumerate children via Win32 Find*W and fail closed unless ERROR_NO_MORE_FILES (18)"
        );
        assert!(
            code_lines.contains("$1 > 64"),
            "must enforce bounded recursion depth"
        );
        assert!(
            code_lines.contains("DetailPrint"),
            "skipped entries must emit DetailPrint diagnostic messages"
        );
        let depth_gt_zero = code_lines
            .find("${If} $1 = 0")
            .and_then(|start| code_lines[start..].find("${Else}").map(|rel| start + rel))
            .expect("depth > 0 branch present");
        let final_path_pos = code_lines[depth_gt_zero..]
            .find("GetFinalPathNameByHandleW")
            .expect("containment check present in depth > 0 branch")
            + depth_gt_zero;
        let reparse_check_pos = code_lines[depth_gt_zero..]
            .find("0x00000400")
            .expect("reparse check present in depth > 0 branch")
            + depth_gt_zero;
        assert!(
            final_path_pos < reparse_check_pos,
            "containment check must run before locking reparse points in depth > 0"
        );
        assert!(
            code_lines.contains("GetSecurityDescriptorDacl")
                && code_lines.contains("LocalFree")
                && code_lines.contains("System::Free")
                && code_lines.contains("CloseHandle"),
            "must validate non-null DACL and free all Win32 resources"
        );
        assert!(!code_lines.contains("icacls"), "must not invoke icacls");
        assert!(
            !code_lines.contains("/T"),
            "must not use recursive /T tools"
        );
        assert!(
            !code_lines.contains("/inheritance:e"),
            "inheritance must stay cut"
        );
        assert!(
            !code_lines.contains("*S-1-5-20:") && !code_lines.contains("S-1-5-20"),
            "NETWORK SERVICE SID must not appear"
        );

        let postinstall_code: String = installer_postinstall_macro(&text)
            .lines()
            .filter(|line| !line.trim_start().starts_with(';'))
            .collect::<Vec<_>>()
            .join("\n");
        let gate = postinstall_code
            .find("${If} $MultiUser.InstallMode == \"AllUsers\"")
            .expect("AllUsers mode gate");
        let exists_gate = postinstall_code
            .find("${If} ${FileExists} \"$INSTDIR\\data\"")
            .expect("the ACL restriction must be gated on an existing legacy data directory");
        let call_at = postinstall_code
            .find("Call ZTermRestrictLegacyDataTree")
            .expect("tree restriction call present");
        let pop_at = postinstall_code
            .find("Pop $0")
            .expect("exit code popped after Call");
        let abort_at = postinstall_code
            .find("Abort \"could not restrict the ACL of $INSTDIR\\data\"")
            .expect("non-zero exit must abort");
        assert!(
            gate < exists_gate && exists_gate < call_at && call_at < pop_at && pop_at < abort_at
        );
    }

    #[test]
    fn installer_keeps_per_user_installs_and_existing_data_alone() {
        let text = installer_nsh_text();
        assert!(
            !text.contains("RMDir /r \"$INSTDIR\\data\""),
            "legacy data is kept, never deleted"
        );
        assert!(
            !text.contains("Delete \"$INSTDIR\\data"),
            "legacy data files are never deleted by the installer"
        );
        // The ACL hardening lives only inside the per-machine mode gate.
        let postinstall = installer_postinstall_macro(&text);
        let gate = postinstall
            .find("$MultiUser.InstallMode == \"AllUsers\"")
            .expect("per-machine mode gate");
        assert!(
            postinstall
                .find("ZTermRestrictLegacyDataTree")
                .is_some_and(|at| at > gate),
            "ACL restriction runs only for per-machine installs"
        );
    }

    #[test]
    fn uninstaller_app_data_option_targets_the_real_account_dirs() {
        let text = installer_nsi_text();
        let block = installer_uninstall_app_data_block(&text);
        let gate = block
            .find("$DeleteAppDataCheckboxState = 1")
            .expect("checkbox gate");
        let update_gate = block.find("$UpdateMode <> 1").expect("update gate");
        let context = block
            .find("SetShellVarContext current")
            .expect("current-account context");
        let appdata = block
            .find(r#"RmDir /r "$APPDATA\ZTerm""#)
            .expect("roaming ZTerm data delete");
        let local = block
            .find(r#"RmDir /r "$LOCALAPPDATA\ZTerm""#)
            .expect("local ZTerm data delete");
        assert!(gate < update_gate && update_gate < context && context < appdata);
        assert!(appdata < local, "both account data trees are removed");
        // The bundle identifier cache is still cleared, and a custom dataDir
        // pointer is never parsed or followed by the uninstaller.
        assert!(block.contains(r#"RmDir /r "$APPDATA\${BUNDLEID}""#));
        assert!(block.contains(r#"RmDir /r "$LOCALAPPDATA\${BUNDLEID}""#));
        assert!(
            !text.contains("dataDir"),
            "custom dataDir must stay untouched"
        );
        // Safe default: the checkbox starts cleared.
        assert!(text.contains("${BM_SETCHECK} ${BST_UNCHECKED}"));
    }

    #[test]
    fn uninstaller_app_data_label_names_the_scope_and_exclusion() {
        let chinese = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            r"\installer-languages\SimpChinese.nsh"
        ))
        .unwrap();
        let english = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            r"\installer-languages\English.nsh"
        ))
        .unwrap();
        let chinese_line = chinese
            .lines()
            .find(|line| line.contains("LangString deleteAppData"))
            .expect("deleteAppData line in SimpChinese.nsh");
        let english_line = english
            .lines()
            .find(|line| line.contains("LangString deleteAppData"))
            .expect("deleteAppData line in English.nsh");
        assert!(chinese_line.contains("删除当前账户的应用数据（自定义数据目录除外）"));
        assert!(english_line.contains("current account"));
        assert!(english_line.contains("custom data directory"));
    }

    #[test]
    fn installer_hardens_legacy_data_by_install_mode_not_by_path() {
        let text = installer_nsh_text();
        let postinstall = installer_postinstall_macro(&text);
        // Per-machine scope is decided by the installer's mode, not by
        // guessing the default Program Files path: a per-machine install into
        // a custom directory is covered too.
        let mode_gate = postinstall
            .find("$MultiUser.InstallMode == \"AllUsers\"")
            .expect("the ACL hardening must be gated on the AllUsers install mode");
        assert!(
            postinstall
                .find("ZTermRestrictLegacyDataTree")
                .is_some_and(|at| at > mode_gate),
            "ACL restriction runs only for AllUsers installs"
        );
        assert!(
            !postinstall.contains("$INSTDIR == \"$PROGRAMFILES"),
            "the default Program Files path must not be the per-machine test"
        );
    }

    // ── Real-tree ACL policy proof (fixture under artifacts/e2e-tmp; no
    // Program Files, no installer run — parses ZTERM_LEGACY_DATA_SDDL verbatim
    // from installer.nsh and mirrors its handle-based Win32 traversal; the
    // real NSIS hook itself is verified via makensis compilation & probes) ──

    fn run_icacls(target: &std::path::Path, args: &[&str]) -> std::process::Output {
        let output = std::process::Command::new("icacls.exe")
            .arg(target)
            .args(args)
            .output()
            .expect("icacls.exe is a Windows system component");
        assert!(
            output.status.success(),
            "icacls {} {:?} failed: {}",
            target.display(),
            args,
            String::from_utf8_lossy(&output.stdout)
        );
        output
    }

    /// icacls /save writes UTF-16LE (with or without a BOM depending on how
    /// it was invoked): decode by shape rather than trusting the BOM.
    fn decode_icacls_dump(bytes: &[u8]) -> String {
        let body = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        let looks_utf16 = !body.is_empty()
            && body.len() % 2 == 0
            && body.chunks_exact(2).all(|pair| pair[1] == 0);
        if looks_utf16 {
            let units: Vec<u16> = body
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16(&units).unwrap()
        } else {
            String::from_utf8(body.to_vec()).unwrap()
        }
    }

    fn node_sddl_with(node: &std::path::Path, dump: &std::path::Path, link_only: bool) -> String {
        let _ = std::fs::remove_file(dump);
        let dump_str = dump.to_string_lossy().into_owned();
        if link_only {
            run_icacls(node, &["/save", &dump_str, "/L"]);
        } else {
            run_icacls(node, &["/save", &dump_str]);
        }
        let bytes = std::fs::read(dump).unwrap();
        let _ = std::fs::remove_file(dump);
        decode_icacls_dump(&bytes)
            .lines()
            .nth(1)
            .unwrap_or_default()
            .trim_end()
            .to_string()
    }

    /// icacls /save line 2 carries the SDDL DACL.
    fn node_sddl(node: &std::path::Path, dump: &std::path::Path) -> String {
        node_sddl_with(node, dump, false)
    }

    fn node_sddl_link(node: &std::path::Path, dump: &std::path::Path) -> String {
        node_sddl_with(node, dump, true)
    }

    /// True when the test process token is elevated; an elevated token cannot
    /// prove that a standard user is denied, so behavioral probes are skipped.
    fn process_is_elevated() -> bool {
        use winapi::um::handleapi::CloseHandle;
        use winapi::um::processthreadsapi::{GetCurrentProcess, OpenProcessToken};
        use winapi::um::securitybaseapi::GetTokenInformation;
        use winapi::um::winnt::{TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
        unsafe {
            let mut token = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return true;
            }
            let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
            let mut size = 0;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                (&mut elevation as *mut TOKEN_ELEVATION).cast(),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut size,
            );
            CloseHandle(token);
            ok != 0 && elevation.TokenIsElevated != 0
        }
    }

    fn installer_legacy_data_sddl(text: &str) -> String {
        let marker = "!define ZTERM_LEGACY_DATA_SDDL \"";
        let start = text
            .find(marker)
            .expect("ZTERM_LEGACY_DATA_SDDL define present")
            + marker.len();
        let end = text[start..]
            .find('"')
            .expect("ZTERM_LEGACY_DATA_SDDL closing quote");
        text[start..start + end].to_string()
    }

    #[cfg(windows)]
    fn parse_win32_acl_sddl(sddl: &str) -> Result<(), u32> {
        use std::os::windows::ffi::OsStrExt;
        use winapi::shared::minwindef::{BOOL, DWORD};
        use winapi::um::securitybaseapi::GetSecurityDescriptorDacl;
        use winapi::um::winbase::LocalFree;
        use winapi::um::winnt::{PACL, PSECURITY_DESCRIPTOR};

        #[link(name = "advapi32")]
        extern "system" {
            fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
                string_security_descriptor: *const u16,
                string_sd_revision: DWORD,
                security_descriptor: *mut PSECURITY_DESCRIPTOR,
                security_descriptor_size: *mut DWORD,
            ) -> BOOL;
        }

        let wide: Vec<u16> = std::ffi::OsStr::new(sddl)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(1) as u32);
        }
        let mut present: BOOL = 0;
        let mut dacl: PACL = std::ptr::null_mut();
        let mut defaulted: BOOL = 0;
        let dacl_ok =
            unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) };
        unsafe { LocalFree(sd.cast()) };
        if dacl_ok == 0 || present == 0 || dacl.is_null() {
            Err(1)
        } else {
            Ok(())
        }
    }

    #[cfg(windows)]
    fn extended_win32_path(path: &std::path::Path) -> PathBuf {
        let s = path.to_string_lossy();
        if s.starts_with(r"\\?\") {
            path.to_path_buf()
        } else if let Some(rest) = s.strip_prefix(r"\\") {
            PathBuf::from(format!(r"\\?\UNC\{rest}"))
        } else {
            PathBuf::from(format!(r"\\?\{s}"))
        }
    }

    #[cfg(windows)]
    fn restrict_legacy_data_tree_win32(root: &std::path::Path, sddl: &str) -> Result<(), u32> {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use winapi::shared::minwindef::{BOOL, DWORD};
        use winapi::um::fileapi::{
            CreateFileW, GetFileInformationByHandle, GetFinalPathNameByHandleW,
            BY_HANDLE_FILE_INFORMATION, OPEN_EXISTING,
        };
        use winapi::um::handleapi::{CloseHandle, INVALID_HANDLE_VALUE};
        use winapi::um::securitybaseapi::{GetSecurityDescriptorDacl, SetKernelObjectSecurity};
        use winapi::um::winbase::{
            LocalFree, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        use winapi::um::winnt::{
            DACL_SECURITY_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
            PACL, PSECURITY_DESCRIPTOR, READ_CONTROL, WRITE_DAC,
        };

        #[link(name = "advapi32")]
        extern "system" {
            fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
                string_security_descriptor: *const u16,
                string_sd_revision: DWORD,
                security_descriptor: *mut PSECURITY_DESCRIPTOR,
                security_descriptor_size: *mut DWORD,
            ) -> BOOL;
        }

        fn to_wide(s: &std::ffi::OsStr) -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        }

        fn handle_final_path(handle: winapi::um::winnt::HANDLE) -> Result<String, u32> {
            let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, 0) };
            if needed == 0 {
                return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32);
            }
            let mut buf = vec![0u16; needed as usize + 1];
            let written =
                unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0) };
            if written == 0 || (written as usize) >= buf.len() {
                return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32);
            }
            Ok(std::ffi::OsString::from_wide(&buf[..written as usize])
                .to_string_lossy()
                .into_owned())
        }

        fn restrict_node(
            path: &std::path::Path,
            sd: PSECURITY_DESCRIPTOR,
            root_prefix: &mut Option<String>,
            depth: usize,
        ) -> Result<(), u32> {
            if depth > 64 {
                return Ok(());
            }
            let wide = to_wide(path.as_os_str());
            let handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    READ_CONTROL | WRITE_DAC,
                    winapi::um::winnt::FILE_SHARE_READ
                        | winapi::um::winnt::FILE_SHARE_WRITE
                        | winapi::um::winnt::FILE_SHARE_DELETE,
                    std::ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                    std::ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE || handle.is_null() {
                let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32;
                if err == 2 {
                    return Ok(());
                }
                return Err(err);
            }
            let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
            let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
            if ok == 0 {
                let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(1) as u32;
                unsafe { CloseHandle(handle) };
                return Err(err);
            }
            let is_reparse = (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
            if depth == 0 {
                if is_reparse {
                    let sec_ok =
                        unsafe { SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, sd) };
                    let sec_err = if sec_ok == 0 {
                        Some(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32)
                    } else {
                        None
                    };
                    unsafe { CloseHandle(handle) };
                    return match sec_err {
                        Some(err) => Err(err),
                        None => Ok(()),
                    };
                }
                let final_path = match handle_final_path(handle) {
                    Ok(p) => p,
                    Err(err) => {
                        unsafe { CloseHandle(handle) };
                        return Err(err);
                    }
                };
                let prefix = if final_path.ends_with('\\') {
                    final_path
                } else {
                    format!("{final_path}\\")
                };
                *root_prefix = Some(prefix);
            } else {
                let final_path = match handle_final_path(handle) {
                    Ok(p) => p,
                    Err(err) => {
                        unsafe { CloseHandle(handle) };
                        return Err(err);
                    }
                };
                if let Some(prefix) = root_prefix.as_deref() {
                    if !final_path
                        .to_ascii_lowercase()
                        .starts_with(&prefix.to_ascii_lowercase())
                    {
                        unsafe { CloseHandle(handle) };
                        return Ok(());
                    }
                }
                if is_reparse {
                    let sec_ok =
                        unsafe { SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, sd) };
                    let sec_err = if sec_ok == 0 {
                        Some(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32)
                    } else {
                        None
                    };
                    unsafe { CloseHandle(handle) };
                    return match sec_err {
                        Some(err) => Err(err),
                        None => Ok(()),
                    };
                }
            }
            let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if !is_dir && info.nNumberOfLinks > 1 {
                unsafe { CloseHandle(handle) };
                return Ok(());
            }
            let sec_ok = unsafe { SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, sd) };
            let sec_err = if sec_ok == 0 {
                Some(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32)
            } else {
                None
            };
            unsafe { CloseHandle(handle) };
            if let Some(err) = sec_err {
                return Err(err);
            }
            if is_dir {
                let entries =
                    std::fs::read_dir(path).map_err(|e| e.raw_os_error().unwrap_or(5) as u32)?;
                for entry in entries {
                    let entry = entry.map_err(|e| e.raw_os_error().unwrap_or(5) as u32)?;
                    restrict_node(&entry.path(), sd, root_prefix, depth + 1)?;
                }
            }
            Ok(())
        }

        let wide_sddl = to_wide(std::ffi::OsStr::new(sddl));
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide_sddl.as_ptr(),
                1,
                &mut sd,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(1) as u32);
        }
        let mut dacl_present: BOOL = 0;
        let mut dacl: PACL = std::ptr::null_mut();
        let mut dacl_defaulted: BOOL = 0;
        let dacl_ok = unsafe {
            GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted)
        };
        let mut root_prefix = None;
        let res = if dacl_ok == 0 || dacl_present == 0 || dacl.is_null() {
            Err(1)
        } else {
            restrict_node(&extended_win32_path(root), sd, &mut root_prefix, 0)
        };
        unsafe { LocalFree(sd.cast()) };
        res
    }

    #[test]
    #[cfg(windows)]
    fn installer_acl_policy_restricts_legacy_data_tree() {
        let shipped_sddl = installer_legacy_data_sddl(&installer_nsh_text());
        parse_win32_acl_sddl(&shipped_sddl)
            .expect("shipped 4-ACE SDDL including OWNER RIGHTS must parse on Windows");

        // Elevated processes (CI) exercise the full 4-ACE SDDL including S-1-3-4;
        // non-elevated dev runs use the 3-ACE teardownable subset so test cleanup
        // can remove the temporary fixture without locking the file owner out.
        let elevated = process_is_elevated();
        let active_sddl = if elevated {
            shipped_sddl.clone()
        } else {
            "D:P(A;;FA;;;S-1-5-18)(A;;FA;;;S-1-5-32-544)(A;;0x1200a9;;;S-1-5-32-545)".to_string()
        };

        let root = config_test_dir("acl-tree");
        let parent = root.join("parent");
        let data = parent.join("data");
        let outside = root.join("outside_target");
        let ext_hardlink = root.join("external_hardlink.txt");
        let long_dir = data
            .join(&"a".repeat(70))
            .join(&"b".repeat(70))
            .join(&"c".repeat(70));
        let long_file = long_dir.join("deep_file.txt");

        std::fs::create_dir_all(data.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(extended_win32_path(&long_dir)).unwrap();
        std::fs::write(data.join("config.json"), b"cfg-sentinel").unwrap();
        std::fs::write(data.join("sub").join("nested.json"), b"nested-sentinel").unwrap();
        std::fs::write(outside.join("outside.txt"), b"outside-sentinel").unwrap();
        std::fs::write(&ext_hardlink, b"hardlink-sentinel").unwrap();
        std::fs::write(extended_win32_path(&long_file), b"long-sentinel").unwrap();
        std::fs::hard_link(&ext_hardlink, data.join("linked.txt")).unwrap();

        let sub_junc = data.join("sub_junc");
        let mk_status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&sub_junc)
            .arg(&outside)
            .output()
            .expect("mklink /J executes");
        assert!(mk_status.status.success(), "mklink failed: {mk_status:?}");

        // Reproduce legacy state: inherited BUILTIN\Users Modify on parent plus explicit junk grants.
        run_icacls(
            &parent,
            &[
                "/inheritance:r",
                "/grant:r",
                "*S-1-5-32-545:(OI)(CI)(M)",
                "/grant:r",
                "*S-1-5-18:(OI)(CI)(F)",
                "/grant:r",
                "*S-1-5-32-544:(OI)(CI)(F)",
            ],
        );
        run_icacls(
            &data,
            &["/grant", "*S-1-5-11:(OI)(CI)(M)", "/T", "/C", "/Q"],
        );
        run_icacls(&data.join("config.json"), &["/grant", "*S-1-5-32-545:(M)"]);
        let dump = root.join("acl-dump.sddl");
        let before = node_sddl(&data, &dump);
        assert!(
            before.contains("0x1301bf") && before.contains("ID"),
            "fixture must reproduce the inherited Modify state: {before}"
        );
        let outside_dir_before = node_sddl(&outside, &dump);
        let outside_file_before = node_sddl(&outside.join("outside.txt"), &dump);
        let ext_hardlink_before = node_sddl(&ext_hardlink, &dump);

        restrict_legacy_data_tree_win32(&data, &active_sddl).expect("ACL restriction succeeds");

        for node in [
            data.clone(),
            data.join("config.json"),
            data.join("sub"),
            data.join("sub").join("nested.json"),
            extended_win32_path(&long_dir),
            extended_win32_path(&long_file),
        ] {
            let sddl = node_sddl(&node, &dump);
            assert!(
                sddl.starts_with("D:P"),
                "node {} must have protected DACL: {sddl}",
                node.display()
            );
            assert!(
                sddl.contains("(A;;FA;;;SY)")
                    && sddl.contains("(A;;FA;;;BA)")
                    && sddl.contains("(A;;0x1200a9;;;BU)"),
                "node {} missing expected ACEs: {sddl}",
                node.display()
            );
            if elevated {
                assert!(
                    sddl.contains("(A;;0x1200a9;;;S-1-3-4)") || sddl.contains("(A;;0x1200a9;;;OW)"),
                    "elevated run must enforce OWNER RIGHTS ACE on {}: {sddl}",
                    node.display()
                );
            }
            assert!(!sddl.contains("0x1301bf"), "no Modify mask allowed: {sddl}");
            assert!(
                !sddl.contains("S-1-5-11"),
                "no Authenticated Users ACE allowed: {sddl}"
            );
            assert!(
                !sddl.contains("ID;") && !sddl.contains("(I;"),
                "no inherited ACEs: {sddl}"
            );
        }

        // Reparse point object itself is locked while target tree and hardlink external inode are untouched.
        let sub_junc_sddl = node_sddl_link(&sub_junc, &dump);
        assert!(
            sub_junc_sddl.starts_with("D:P") && sub_junc_sddl.contains("(A;;0x1200a9;;;BU)"),
            "junction object itself must be locked: {sub_junc_sddl}"
        );
        assert_eq!(node_sddl(&outside, &dump), outside_dir_before);
        assert_eq!(
            node_sddl(&outside.join("outside.txt"), &dump),
            outside_file_before
        );
        assert_eq!(node_sddl(&ext_hardlink, &dump), ext_hardlink_before);

        // Scenario 2: root itself is a junction — locks junction object itself without touching target.
        let outside_root = root.join("outside_root");
        std::fs::create_dir_all(&outside_root).unwrap();
        std::fs::write(outside_root.join("root_file.txt"), b"root-sentinel").unwrap();
        let junc_data = root.join("junc_data");
        let mk_root = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junc_data)
            .arg(&outside_root)
            .output()
            .expect("mklink /J executes");
        assert!(mk_root.status.success(), "mklink failed: {mk_root:?}");
        let outside_root_before = node_sddl(&outside_root, &dump);
        let root_file_before = node_sddl(&outside_root.join("root_file.txt"), &dump);
        restrict_legacy_data_tree_win32(&junc_data, &active_sddl)
            .expect("root junction restriction succeeds without descending");
        assert_eq!(node_sddl(&outside_root, &dump), outside_root_before);
        assert_eq!(
            node_sddl(&outside_root.join("root_file.txt"), &dump),
            root_file_before
        );

        assert_eq!(
            std::fs::read(data.join("config.json")).unwrap(),
            b"cfg-sentinel"
        );
        assert_eq!(
            std::fs::read(data.join("sub").join("nested.json")).unwrap(),
            b"nested-sentinel"
        );
        assert_eq!(
            std::fs::read(extended_win32_path(&long_file)).unwrap(),
            b"long-sentinel"
        );
        if !elevated {
            assert!(
                std::fs::File::create(data.join("should-fail.txt")).is_err(),
                "a standard token must no longer write into the locked tree"
            );
            assert!(
                std::fs::remove_file(data.join("config.json")).is_err(),
                "a standard token must no longer delete the legacy config"
            );
        } else {
            eprintln!(
                "[test] elevated token: write/delete denial probes skipped (ACL state asserted)"
            );
        }

        run_icacls(&sub_junc, &["/reset", "/L", "/Q"]);
        run_icacls(&junc_data, &["/reset", "/L", "/Q"]);
        run_icacls(&extended_win32_path(&root), &["/reset", "/T", "/C", "/Q"]);
        std::fs::remove_dir(&sub_junc).unwrap();
        std::fs::remove_dir(&junc_data).unwrap();
        std::fs::remove_dir_all(extended_win32_path(&root)).unwrap();
    }
    #[test]
    #[cfg(windows)]
    fn account_seed_zero_length_target_removal_failure_suppresses_saves() {
        use std::os::windows::fs::OpenOptionsExt;
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        let root = config_test_dir("seed-zerolen-remove-fail");
        let anchor = root.join("anchor/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(&anchor, &json!({ "appearance": { "fontSize": 18 } }));
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::write(target_dir.join("config.json"), "").unwrap();
        // Delete sharing denied: the zero-length remnant cannot be cleared.
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(target_dir.join("config.json"))
            .unwrap();
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Failed
        );
        assert!(
            CONFIG_SEED_PENDING.load(std::sync::atomic::Ordering::SeqCst),
            "a failed remnant removal must suppress saves exactly like a failed publish"
        );
        let error = save_config_to(&target_dir.join("config.json"), &anchor, &default_config())
            .unwrap_err();
        assert!(error.contains("seed"), "{error}");
        // Next launch (fresh process state): the lock is gone, the remnant is
        // still a zero-length placeholder (the suppressed save replaced
        // nothing), and the seed publishes the legacy content over it.
        drop(lock);
        assert_eq!(
            std::fs::read(target_dir.join("config.json")).unwrap(),
            b"",
            "nothing may replace the remnant while suppressed"
        );
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            seed_account_config(&anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            21
        );
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn publish_race_treats_only_a_non_empty_target_file_as_benign() {
        let root = config_test_dir("publish-race");
        let seed = root.join("install/config.json");
        let target_dir = root.join("account/ZTerm");
        write_json(&seed, &json!({ "appearance": { "fontSize": 21 } }));
        // A raced non-empty target file wins: a benign skip, source intact.
        write_json(
            &target_dir.join("config.json"),
            &json!({ "appearance": { "fontSize": 30 } }),
        );
        assert_eq!(
            publish_account_seed(&seed, &target_dir, &target_dir.join("config.json")),
            Ok(false)
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            30
        );
        // A raced zero-length target is NOT a win: treating it as one would
        // leave an empty target masking the seed source forever. It must
        // fail so the seed retries on the next launch.
        let empty_dir = root.join("account-empty/ZTerm");
        std::fs::create_dir_all(&empty_dir).unwrap();
        std::fs::write(empty_dir.join("config.json"), "").unwrap();
        assert_eq!(
            publish_account_seed(&seed, &empty_dir, &empty_dir.join("config.json")),
            Err(()),
            "an empty raced target must not become the account config"
        );
        assert_eq!(
            std::fs::read(empty_dir.join("config.json")).unwrap(),
            b"",
            "the losing race must not touch the target"
        );
        // A directory at the target name is a conflict, never a benign skip.
        let dir_target = root.join("account-dir/ZTerm");
        std::fs::create_dir_all(dir_target.join("config.json")).unwrap();
        assert_eq!(
            publish_account_seed(&seed, &dir_target, &dir_target.join("config.json")),
            Err(())
        );
        for target_dir in [&target_dir, &empty_dir, &dir_target] {
            let leftovers: Vec<String> = std::fs::read_dir(target_dir)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|name| name.ends_with(".tmp"))
                .collect();
            assert!(leftovers.is_empty(), "temp siblings cleaned: {leftovers:?}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_dirs_fail_closed_without_a_profile_root() {
        let error = account_dirs_from(None, None).unwrap_err();
        assert!(
            error.to_lowercase().contains("account"),
            "the failure must name the missing account root: {error}"
        );
        // An empty environment value is no root at all.
        assert!(account_dirs_from(Some(std::ffi::OsString::new()), None).is_err());
        // A roaming root alone (no known folder) keeps every config path in
        // the account profile — never the working directory.
        let dirs =
            account_dirs_from(Some(std::ffi::OsString::from("P:/users/a/roaming")), None).unwrap();
        assert_eq!(
            dirs.anchor_config_path(),
            PathBuf::from("P:/users/a/roaming/ZTerm/config.json")
        );
        assert_eq!(
            dirs.default_data_dir(),
            PathBuf::from("P:/users/a/roaming/ZTerm")
        );
        // A local root routes the default data dir there; the anchor stays
        // in the roaming profile.
        let dirs = account_dirs_from(
            Some(std::ffi::OsString::from("P:/users/a/roaming")),
            Some(PathBuf::from("P:/users/a/local")),
        )
        .unwrap();
        assert_eq!(
            dirs.default_data_dir(),
            PathBuf::from("P:/users/a/local/ZTerm")
        );
        assert_eq!(
            dirs.anchor_config_path(),
            PathBuf::from("P:/users/a/roaming/ZTerm/config.json")
        );
    }

    #[test]
    fn config_pipeline_fails_closed_without_account_dirs() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        let root = config_test_dir("no-account-dirs");
        let unavailable: Result<AccountDirs, String> =
            Err("no per-account profile directory is available".into());
        // Load: defaults, and saves suppressed — a later save must not plant
        // those defaults into some shared working directory.
        let config = load_config_with(unavailable.clone());
        assert_eq!(config, default_config());
        assert!(
            CONFIG_PERSIST_SUPPRESSED.load(std::sync::atomic::Ordering::SeqCst),
            "defaults without an account dir must suppress saves"
        );
        // Save: a loud error, nothing written.
        assert!(save_config_with(unavailable.clone(), &config).is_err());
        // Seed: no read or write of any location it cannot attribute to the
        // account — the shared legacy copy is left exactly as it was.
        let legacy = root.join("install/data/config.json");
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        migrate_legacy_config_with(unavailable, Some(legacy.clone()));
        assert_eq!(
            read_json(&legacy)["appearance"]["fontSize"],
            21,
            "the legacy shared config must stay untouched"
        );
        assert!(
            !root.join("ZTerm").exists(),
            "no config directory may appear beside the fixtures"
        );
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn highlight_rules_payload_distinguishes_absent_from_empty() {
        // Never saved: null (the renderer seeds its defaults on null).
        let p = highlight_rules_payload(&json!({}));
        assert!(p["rules"].is_null(), "absent key must emit null: {p}");
        assert_eq!(p["settings"]["highlightEnabled"], json!(true));
        assert_eq!(p["settings"]["highlightAlternateDisable"], json!(true));
        // Explicitly cleared: [] is a real value and survives.
        let p = highlight_rules_payload(&json!({
            "highlightRules": [],
            "highlightEnabled": false,
            "highlightAlternateDisable": false
        }));
        assert_eq!(p["rules"], json!([]));
        assert_eq!(p["settings"]["highlightEnabled"], json!(false));
        assert_eq!(p["settings"]["highlightAlternateDisable"], json!(false));
        // Saved rules pass through untouched.
        let p = highlight_rules_payload(&json!({ "highlightRules": [{ "regex": "error" }] }));
        assert_eq!(p["rules"], json!([{ "regex": "error" }]));
    }

    #[test]
    fn local_pty_outbox_flushes_at_threshold_and_drains_on_finish() {
        // Large flush_ms proves threshold and finish both wake immediately
        // instead of waiting out the coalescing timer. Use a rendezvous channel
        // so producer/consumer ordering is deterministic under CI load.
        let outbox = Arc::new(LocalPtyOutbox::new(500, 16, 64));
        let (first_done_tx, first_done_rx) = std::sync::mpsc::sync_channel::<()>(0);
        let producer = Arc::clone(&outbox);
        let handle = std::thread::spawn(move || {
            producer.push(b"0123456789abcdef"); // hits 16-byte threshold immediately
            first_done_rx.recv().unwrap();
            producer.push(b"tail");
            producer.finish();
        });

        let start = std::time::Instant::now();
        let first = outbox.next_batch().expect("first threshold batch");
        assert_eq!(first, b"0123456789abcdef");
        first_done_tx.send(()).unwrap();
        let second = outbox.next_batch().expect("finish tail batch");
        assert_eq!(second, b"tail");
        assert!(outbox.next_batch().is_none(), "EOF returns None after tail");
        assert!(
            start.elapsed() < std::time::Duration::from_millis(300),
            "threshold and finish must wake without waiting 500ms: {:?}",
            start.elapsed()
        );
        handle.join().unwrap();
    }

    #[test]
    fn local_pty_outbox_backpressures_without_dropping_bytes() {
        let outbox = Arc::new(LocalPtyOutbox::new(0, 8, 16));
        // Fill past high_water before starting the consumer so the producer
        // deterministically blocks on space_ready until the consumer drains.
        outbox.push(&[0u8; 8]);
        outbox.push(&[1u8; 8]);
        let (blocked_tx, blocked_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let producer = Arc::clone(&outbox);
        let handle = std::thread::spawn(move || {
            blocked_tx.send(()).unwrap();
            for i in 2u8..8 {
                producer.push(&[i; 8]);
            }
            producer.finish();
        });
        blocked_rx.recv().unwrap();
        let mut received = Vec::new();
        while let Some(chunk) = outbox.next_batch() {
            received.extend_from_slice(&chunk);
        }
        handle.join().unwrap();
        let expected: Vec<u8> = (0u8..8).flat_map(|i| [i; 8]).collect();
        assert_eq!(received, expected);
    }

    #[test]
    fn login_script_precompiled_regex_matches_and_rejects_invalid() {
        let mut scripts = parse_login_scripts(&json!([
            { "expect": r"^Login:\s*$", "send": "root", "isRegex": true, "optional": false },
            { "expect": "([broken", "send": "nope", "isRegex": true, "optional": true },
            { "expect": "Password:", "send": "pw", "isRegex": false, "optional": false },
        ]));
        assert_eq!(scripts.len(), 3);
        assert!(scripts[0].compiled_regex.is_some());
        assert!(scripts[1].compiled_regex.is_none());
        assert!(scripts[2].compiled_regex.is_none());
        assert_eq!(feed_login_scripts("Login: ", &mut scripts), vec!["root\n"]);
        // Invalid optional regex stays unmatched and is skipped once the required step matches.
        assert_eq!(feed_login_scripts("Password:", &mut scripts), vec!["pw\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn cwd_window_fast_path_skips_plain_text_and_preserves_split_esc() {
        let mut w = String::new();
        assert_eq!(window_cwd_after(&mut w, "ordinary log output\r\n"), None);
        assert!(
            w.is_empty(),
            "plain text without ESC should not grow window"
        );
        assert_eq!(
            window_cwd_after(&mut w, "\x1b[32mcolored output\x1b[0m\r\n"),
            None
        );
        // Split right between ESC and `]` across two chunks must still match.
        let mut split = String::new();
        assert_eq!(window_cwd_after(&mut split, "prompt\x1b"), None);
        assert_eq!(
            window_cwd_after(&mut split, "]7;file://host/var/log\x07$ ").as_deref(),
            Some("/var/log")
        );
    }

    #[test]
    fn sftp_progress_throttle_delivers_first_throttles_middle_and_guarantees_final() {
        let interval = std::time::Duration::from_millis(50);
        let mut t = ProgressThrottle::new(interval);
        let t0 = std::time::Instant::now();
        // First chunk always emits.
        assert!(t.should_emit(100, 1000, t0));
        // Rapid subsequent chunks within interval are suppressed.
        assert!(!t.should_emit(200, 1000, t0 + std::time::Duration::from_millis(10)));
        assert!(!t.should_emit(300, 1000, t0 + std::time::Duration::from_millis(49)));
        // Once interval elapses, progress emits again.
        assert!(t.should_emit(400, 1000, t0 + std::time::Duration::from_millis(50)));
        // Final byte count emits immediately even inside the throttle window.
        assert!(t.should_emit(1000, 1000, t0 + std::time::Duration::from_millis(60)));
        assert!(!t.needs_final_emit(1000));
        // If EOF arrives early before total, needs_final_emit catches the unreported tail.
        let mut t2 = ProgressThrottle::new(interval);
        assert!(t2.should_emit(100, 1000, t0));
        assert!(!t2.should_emit(250, 1000, t0 + std::time::Duration::from_millis(5)));
        assert!(t2.needs_final_emit(250));
    }

    #[tokio::test]
    async fn cancel_signal_wakes_immediately_without_polling() {
        let signal = Arc::new(CancelSignal::new());
        let s2 = Arc::clone(&signal);
        let start = std::time::Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            s2.cancel();
        });
        signal.cancelled().await;
        assert!(
            start.elapsed() < std::time::Duration::from_millis(150),
            "notify-based cancel must wake far faster than 200ms poll: {:?}",
            start.elapsed()
        );
        // Already-cancelled signal returns immediately without hanging.
        signal.cancelled().await;
    }

    #[tokio::test]
    async fn config_write_queue_preserves_strict_fifo_order() {
        let queue = ConfigWriteQueue::spawn("zterm-test-config-writer");
        let order = Arc::new(Mutex::new(Vec::new()));
        let mut futs = Vec::new();
        for idx in 1..=5u32 {
            let order = Arc::clone(&order);
            futs.push(queue.enqueue(move || {
                if idx == 1 {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                order.lock().push(idx);
                Ok(idx)
            }));
        }
        let mut results = Vec::new();
        for fut in futs {
            results.push(fut.await.unwrap());
        }
        assert_eq!(results, vec![1, 2, 3, 4, 5]);
        assert_eq!(*order.lock(), vec![1, 2, 3, 4, 5]);
    }

    #[test]
    fn config_write_queue_drain_flushes_detached_fifo_and_recovers_from_panic() {
        let queue = ConfigWriteQueue::spawn("zterm-test-config-drain");
        let order = Arc::new(Mutex::new(Vec::new()));
        let o1 = Arc::clone(&order);
        queue
            .enqueue_detached("step-1", move || {
                std::thread::sleep(std::time::Duration::from_millis(15));
                o1.lock().push(1);
                Ok(())
            })
            .unwrap();
        // A panic inside one task must not kill the writer thread for subsequent tasks.
        queue
            .enqueue_detached("step-panic", move || -> Result<(), String> {
                panic!("synthetic panic");
            })
            .unwrap();
        let o2 = Arc::clone(&order);
        queue
            .enqueue_detached("step-2", move || {
                o2.lock().push(2);
                Ok(())
            })
            .unwrap();
        queue.drain();
        assert_eq!(*order.lock(), vec![1, 2]);
    }

    #[test]
    fn config_write_queue_read_after_write_sees_committed_state() {
        let _corrupt_lock = CORRUPT_TEST_LOCK.lock().unwrap();
        CONFIG_PERSIST_SUPPRESSED.store(false, std::sync::atomic::Ordering::SeqCst);
        CONFIG_SEED_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        let queue = ConfigWriteQueue::spawn("zterm-test-config-raw");
        let dir = config_test_dir("config_queue_read_after_write");
        let primary = dir.join("config.json");
        let anchor = dir.join("anchor.json");
        let primary_w = primary.clone();
        let anchor_w = anchor.clone();
        queue
            .enqueue_detached("delayed-write", move || {
                std::thread::sleep(std::time::Duration::from_millis(25));
                let mut cfg = default_config();
                cfg["shortcuts"] = json!({ "newTab": "Ctrl+Shift+T" });
                save_config_to(&primary_w, &anchor_w, &cfg)
            })
            .unwrap();

        let primary_r = primary.clone();
        let anchor_r = anchor.clone();
        let loaded = queue
            .run_sync(move || Ok(load_config_from(&primary_r, &anchor_r)))
            .unwrap();
        assert_eq!(loaded["shortcuts"]["newTab"], json!("Ctrl+Shift+T"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_write_queue_drain_timeout_returns_false_when_blocked() {
        let queue = ConfigWriteQueue::spawn("zterm-test-config-drain-timeout");
        let (entered_tx, entered_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel::<()>(1);
        queue
            .enqueue_detached("blocked-write", move || {
                let _ = entered_tx.send(());
                let _ = release_rx.recv_timeout(std::time::Duration::from_secs(5));
                Ok(())
            })
            .unwrap();
        entered_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("blocked task started");

        let start = std::time::Instant::now();
        let drained = queue.drain_timeout(std::time::Duration::from_millis(50));
        assert!(
            !drained,
            "drain_timeout must return false when worker stays blocked"
        );
        assert!(
            start.elapsed() < std::time::Duration::from_millis(500),
            "drain_timeout must stay bounded: {:?}",
            start.elapsed()
        );

        let _ = release_tx.send(());
        assert!(
            queue.drain_timeout(std::time::Duration::from_secs(2)),
            "subsequent drain succeeds once worker unblocks"
        );
    }

    #[test]
    fn local_pty_outbox_flusher_drop_and_session_close_unblock_parked_producer() {
        // 1. Flusher thread unwinding/dropping its FinishOnDrop guard unblocks a
        // producer parked at high_water so reader threads cannot deadlock.
        let outbox = Arc::new(LocalPtyOutbox::new(500, 8, 16));
        outbox.push(&[1u8; 16]); // fills to high_water
        let (parked_tx, parked_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let producer_outbox = Arc::clone(&outbox);
        let producer = std::thread::spawn(move || {
            let _ = parked_tx.send(());
            producer_outbox.push(&[2u8; 8]);
        });
        parked_rx.recv().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));

        // Real panicking flusher thread unwinding FinishOnDrop must release the
        // parked producer without hanging.
        let start = std::time::Instant::now();
        let flusher_outbox = Arc::clone(&outbox);
        let flusher = std::thread::spawn(move || {
            let _flusher_finish_guard = FinishOnDrop(flusher_outbox);
            panic!("synthetic flusher unwind");
        });
        assert!(flusher.join().is_err(), "synthetic flusher thread panicked");
        producer.join().unwrap();
        assert!(
            start.elapsed() < std::time::Duration::from_millis(500),
            "producer must unblock promptly when flusher FinishOnDrop unwinds: {:?}",
            start.elapsed()
        );

        // 2. close_plan_for_session finishes the session's outbox before drop.
        let pty_system = portable_pty::native_pty_system();
        let pair = pty_system
            .openpty(portable_pty::PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let (writer_tx, _writer_rx) = mpsc::channel(1);
        let close_outbox = Arc::new(LocalPtyOutbox::new(500, 8, 16));
        close_outbox.push(&[3u8; 16]);
        let (p2_tx, p2_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let p2_outbox = Arc::clone(&close_outbox);
        let p2 = std::thread::spawn(move || {
            let _ = p2_tx.send(());
            p2_outbox.push(&[4u8; 8]);
        });
        p2_rx.recv().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let plan = close_plan_for_session(SessionType::Local(PtySession {
            writer_tx,
            flush_ms: 0,
            master: Arc::new(Mutex::new(pair.master)),
            child: Box::new(MockChild),
            outbox: close_outbox,
        }));
        p2.join().unwrap();
        drop(plan);

        // 3. Dropping PtySession directly (without close_plan_for_session) also
        // finishes its outbox strictly BEFORE `master` drops via `impl Drop for PtySession`.
        struct DropOrderMasterPty {
            inner: Box<dyn portable_pty::MasterPty + Send>,
            outbox: Arc<LocalPtyOutbox>,
            observed_finished_before_master_drop: Arc<AtomicBool>,
        }
        impl portable_pty::MasterPty for DropOrderMasterPty {
            fn resize(&self, size: portable_pty::PtySize) -> anyhow::Result<()> {
                self.inner.resize(size)
            }
            fn get_size(&self) -> anyhow::Result<portable_pty::PtySize> {
                self.inner.get_size()
            }
            fn try_clone_reader(&self) -> anyhow::Result<Box<dyn std::io::Read + Send>> {
                self.inner.try_clone_reader()
            }
            fn take_writer(&self) -> anyhow::Result<Box<dyn std::io::Write + Send>> {
                self.inner.take_writer()
            }
            #[cfg(unix)]
            fn process_group_leader(&self) -> Option<i32> {
                self.inner.process_group_leader()
            }
            #[cfg(unix)]
            fn as_raw_fd(&self) -> Option<std::os::unix::io::RawFd> {
                self.inner.as_raw_fd()
            }
        }
        impl Drop for DropOrderMasterPty {
            fn drop(&mut self) {
                let finished = self.outbox.state.lock().finished;
                self.observed_finished_before_master_drop
                    .store(finished, std::sync::atomic::Ordering::SeqCst);
            }
        }

        let pair_drop = pty_system
            .openpty(portable_pty::PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let (writer_tx_drop, _writer_rx_drop) = mpsc::channel(1);
        let drop_outbox = Arc::new(LocalPtyOutbox::new(500, 8, 16));
        drop_outbox.push(&[5u8; 16]);
        let (p3_tx, p3_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let p3_outbox = Arc::clone(&drop_outbox);
        let p3 = std::thread::spawn(move || {
            let _ = p3_tx.send(());
            p3_outbox.push(&[6u8; 8]);
        });
        p3_rx.recv().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let observed_finished = Arc::new(AtomicBool::new(false));
        let drop_start = std::time::Instant::now();
        let direct_session = PtySession {
            writer_tx: writer_tx_drop,
            flush_ms: 0,
            master: Arc::new(Mutex::new(Box::new(DropOrderMasterPty {
                inner: pair_drop.master,
                outbox: Arc::clone(&drop_outbox),
                observed_finished_before_master_drop: Arc::clone(&observed_finished),
            }))),
            child: Box::new(MockChild),
            outbox: drop_outbox,
        };
        drop(direct_session);
        p3.join().unwrap();
        assert!(
            observed_finished.load(std::sync::atomic::Ordering::SeqCst),
            "PtySession::drop must finish outbox before master drops"
        );
        assert!(
            drop_start.elapsed() < std::time::Duration::from_millis(500),
            "direct PtySession drop must unblock high-water producer promptly: {:?}",
            drop_start.elapsed()
        );
    }

    #[test]
    fn duration_to_relative_due_time_100ns_handles_boundaries() {
        assert_eq!(
            duration_to_relative_due_time_100ns(std::time::Duration::ZERO),
            -1
        );
        assert_eq!(
            duration_to_relative_due_time_100ns(std::time::Duration::from_nanos(1)),
            -1
        );
        assert_eq!(
            duration_to_relative_due_time_100ns(std::time::Duration::from_nanos(100)),
            -1
        );
        assert_eq!(
            duration_to_relative_due_time_100ns(std::time::Duration::from_nanos(101)),
            -2
        );
        assert_eq!(
            duration_to_relative_due_time_100ns(std::time::Duration::from_millis(4)),
            -40_000
        );
        assert_eq!(
            duration_to_relative_due_time_100ns(std::time::Duration::MAX),
            -i64::MAX
        );
    }

    #[test]
    fn local_pty_outbox_wakes_mid_coalesce_on_threshold_and_finish() {
        // Deterministically synchronizes that the consumer has entered
        // wait_coalesce_window (after reset_wake) before triggering each wake,
        // so this test cannot pass vacuously by skipping wait_coalesce_window.
        let outbox = Arc::new(LocalPtyOutbox::new(500, 16, 64));
        let producer = Arc::clone(&outbox);
        let (phase1_tx, phase1_rx) = std::sync::mpsc::sync_channel::<()>(0);
        let handle = std::thread::spawn(move || {
            // 1. Sub-threshold first chunk puts consumer into the 500ms wait.
            producer.push(b"head");
            producer.wait_for_coalesce_entry(1);
            std::thread::sleep(std::time::Duration::from_millis(5));
            // Crossing 16 bytes mid-wait must wake immediately.
            producer.push(b"0123456789ab");
            phase1_rx.recv().unwrap();

            // 2. Sub-threshold tail chunk enters the 500ms wait; finish() wakes immediately.
            producer.push(b"tail");
            producer.wait_for_coalesce_entry(2);
            std::thread::sleep(std::time::Duration::from_millis(5));
            producer.finish();
        });

        let t1 = std::time::Instant::now();
        let batch1 = outbox.next_batch().expect("mid-wait threshold batch");
        let elapsed1 = t1.elapsed();
        assert_eq!(batch1, b"head0123456789ab");
        assert!(
            elapsed1 < std::time::Duration::from_millis(200),
            "threshold crossing mid-wait must not wait out 500ms window: {elapsed1:?}"
        );
        phase1_tx.send(()).unwrap();

        let t2 = std::time::Instant::now();
        let batch2 = outbox.next_batch().expect("mid-wait finish tail batch");
        let elapsed2 = t2.elapsed();
        assert_eq!(batch2, b"tail");
        assert!(
            elapsed2 < std::time::Duration::from_millis(200),
            "finish() mid-wait must not wait out 500ms window: {elapsed2:?}"
        );
        assert!(outbox.next_batch().is_none(), "EOF returns None after tail");
        assert_eq!(
            outbox.state.lock().coalesce_wait_entries,
            2,
            "consumer must have entered wait_coalesce_window in both phases"
        );
        handle.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn local_pty_outbox_windows_coalesce_window_avoids_15ms_tick_quantization() {
        let outbox = LocalPtyOutbox::new(4, 64 * 1024, 512 * 1024);
        assert!(
            outbox.coalesce_waiter.is_some(),
            "Windows outbox with flush_ms > 0 must initialize WinCoalesceWaiter"
        );
        // Warm up one batch so first-touch thread/timer jitter is excluded.
        outbox.push(b"w");
        assert_eq!(outbox.next_batch().as_deref(), Some(b"w".as_slice()));

        let mut samples_ms = Vec::with_capacity(20);
        for _ in 0..20 {
            outbox.push(b"x");
            let t0 = std::time::Instant::now();
            let batch = outbox.next_batch().expect("coalesced keystroke batch");
            samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(batch, b"x");
        }
        samples_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p25_ms = samples_ms[samples_ms.len() / 4];
        let median_ms = samples_ms[samples_ms.len() / 2];
        assert!(
            median_ms >= 2.5,
            "4ms coalescing wait must not return instantaneously (got median={median_ms:.2}ms, samples={samples_ms:?})"
        );
        assert!(
            p25_ms < 10.0 && median_ms < 12.0,
            "4ms Windows coalescing must stay well below 15.6ms system tick (got p25={p25_ms:.2}ms, median={median_ms:.2}ms, samples={samples_ms:?})"
        );
    }

    #[test]
    fn sftp_progress_throttle_keeps_throttling_when_file_grows_past_initial_total() {
        let interval = std::time::Duration::from_millis(50);
        let mut t = ProgressThrottle::new(interval);
        let t0 = std::time::Instant::now();
        assert!(t.should_emit(256, 1000, t0));
        // Exact match on initial total emits immediately.
        assert!(t.should_emit(1000, 1000, t0 + std::time::Duration::from_millis(10)));
        // Growing file continues past initial total: 50ms throttle must still apply.
        assert!(!t.should_emit(1256, 1000, t0 + std::time::Duration::from_millis(20)));
        assert!(!t.should_emit(1512, 1000, t0 + std::time::Duration::from_millis(45)));
        assert!(t.should_emit(1768, 1000, t0 + std::time::Duration::from_millis(60)));
        assert!(!t.should_emit(2024, 1000, t0 + std::time::Duration::from_millis(75)));
        // Final EOF tail beyond total is still caught by needs_final_emit.
        assert!(t.needs_final_emit(2024));
    }

    #[test]
    fn reveal_window_for_prompt_visible_window_unminimizes_then_focuses_without_show() {
        // Always runs unminimize() before querying visibility and focusing so
        // tao heals any stale cached WindowFlags::MINIMIZED while returning
        // early with zero ShowWindow calls when the window is not iconic.
        let actions = std::cell::RefCell::new(Vec::new());
        reveal_window_for_prompt_with(
            || actions.borrow_mut().push("unminimize"),
            || {
                actions.borrow_mut().push("is_visible");
                true
            },
            || actions.borrow_mut().push("show"),
            || actions.borrow_mut().push("set_focus"),
        );
        assert_eq!(
            *actions.borrow(),
            vec!["unminimize", "is_visible", "set_focus"]
        );
    }

    #[test]
    fn reveal_window_for_prompt_hidden_window_unminimizes_then_shows_then_focuses() {
        // Confirms is_visible() is checked strictly after unminimize(), so a
        // hidden window (including hidden+minimized) runs show() before focus.
        let actions = std::cell::RefCell::new(Vec::new());
        reveal_window_for_prompt_with(
            || actions.borrow_mut().push("unminimize"),
            || {
                actions.borrow_mut().push("is_visible");
                false
            },
            || actions.borrow_mut().push("show"),
            || actions.borrow_mut().push("set_focus"),
        );
        assert_eq!(
            *actions.borrow(),
            vec!["unminimize", "is_visible", "show", "set_focus"]
        );
    }

    #[test]
    fn begin_download_update_unlocks_state_during_verification_and_prevents_concurrent_toctou() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let state = Arc::new(parking_lot::Mutex::new(UpdateDlState {
                attempt: 3,
                phase: UpdateDlPhase::Ready,
                tag: "v1.2.6".to_string(),
                file_name: "ZTerm_1.2.6_x64-setup.exe".to_string(),
                sha256: "abc123".to_string(),
                downloaded: 100,
                total: 100,
                error: String::new(),
            }));

            // 1. Lock is NOT held while verify_ready runs; valid file returns AlreadyReady.
            let state_during = Arc::clone(&state);
            let res = begin_download_update_on(&state, "v1.2.6", |path, sha| async move {
                assert!(
                    path.ends_with("ZTerm_1.2.6_x64-setup.exe") && sha == "abc123",
                    "verify closure receives snapshotted path and digest"
                );
                assert!(
                    state_during.try_lock().is_some(),
                    "UpdateDlState mutex must remain unlocked while hashing installer"
                );
                true
            })
            .await
            .unwrap();
            assert!(matches!(res, DownloadStart::AlreadyReady(v) if v["phase"] == "ready"));

            // 2. Failed verification re-enters Downloading with bumped attempt.
            let res2 = begin_download_update_on(&state, "v1.2.6", |_, _| async { false })
                .await
                .unwrap();
            assert!(matches!(res2, DownloadStart::Started(4)));
            {
                let mut st = state.lock();
                assert_eq!(st.phase, UpdateDlPhase::Downloading);
                assert_eq!(st.attempt, 4);
                // Reset back to Ready for concurrency check.
                st.phase = UpdateDlPhase::Ready;
                st.file_name = "ZTerm_1.2.6_x64-setup.exe".to_string();
                st.sha256 = "abc123".to_string();
            }

            // 3. Concurrent transition to Downloading while verify_ready runs rejects double-download.
            let state_race = Arc::clone(&state);
            let err = begin_download_update_on(&state, "v1.2.6", |_, _| async move {
                let mut st = state_race.lock();
                st.phase = UpdateDlPhase::Downloading;
                st.attempt = 5;
                true
            })
            .await
            .err()
            .expect("concurrent Downloading transition must be rejected");
            assert_eq!(err, "update download already in progress");

            // 4. Concurrent Ready state with bumped attempt during verification starts fresh download instead of returning stale Ready.
            {
                let mut st = state.lock();
                st.attempt = 6;
                st.phase = UpdateDlPhase::Ready;
                st.tag = "v1.2.6".to_string();
                st.file_name = "ZTerm_1.2.6_x64-setup.exe".to_string();
                st.sha256 = "abc123".to_string();
            }
            let state_bumped = Arc::clone(&state);
            let res4 = begin_download_update_on(&state, "v1.2.6", |_, _| async move {
                state_bumped.lock().attempt = 7;
                true
            })
            .await
            .unwrap();
            assert!(matches!(res4, DownloadStart::Started(8)));
        });
    }

    #[test]
    fn key_decision_guard_cleans_up_on_early_drop_and_preserves_newer_live_entries() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let decisions: KeyDecisionMap = Arc::new(Mutex::new(HashMap::new()));
            let waiting = Arc::new(AtomicBool::new(false));

            // 0. Dropping guard directly before wait() cleans up both decisions and user_waiting.
            let guard0 = KeyDecisionGuard::register(
                Arc::clone(&decisions),
                "ssh_0".to_string(),
                Arc::clone(&waiting),
            );
            assert!(waiting.load(std::sync::atomic::Ordering::Relaxed));
            assert!(decisions.lock().contains_key("ssh_0"));
            drop(guard0);
            assert!(!waiting.load(std::sync::atomic::Ordering::Relaxed));
            assert!(!decisions.lock().contains_key("ssh_0"));

            // 1. Dropping wait() mid-await removes our closed sender and clears user_waiting.
            let guard1 = KeyDecisionGuard::register(
                Arc::clone(&decisions),
                "ssh_1".to_string(),
                Arc::clone(&waiting),
            );
            assert!(decisions.lock().contains_key("ssh_1"));
            {
                let mut fut = std::pin::pin!(guard1.wait());
                tokio::select! {
                    biased;
                    _ = &mut fut => panic!("should still be waiting"),
                    _ = tokio::task::yield_now() => {}
                }
                assert!(waiting.load(std::sync::atomic::Ordering::Relaxed));
            }
            assert!(!waiting.load(std::sync::atomic::Ordering::Relaxed));
            assert!(!decisions.lock().contains_key("ssh_1"));

            // 2. Normal delivery clears user_waiting and returns decision.
            let guard2 = KeyDecisionGuard::register(
                Arc::clone(&decisions),
                "ssh_2".to_string(),
                Arc::clone(&waiting),
            );
            let decisions2 = Arc::clone(&decisions);
            tokio::spawn(async move {
                let tx = decisions2.lock().remove("ssh_2").unwrap();
                let _ = tx.send(HostKeyDecision {
                    accept: true,
                    trust: true,
                });
            });
            let dec = guard2.wait().await.expect("decision delivered");
            assert!(dec.accept && dec.trust);
            assert!(!waiting.load(std::sync::atomic::Ordering::Relaxed));

            // 3. Dropping guard after another live sender replaced the key leaves the newer entry intact.
            let guard3 = KeyDecisionGuard::register(
                Arc::clone(&decisions),
                "ssh_dup".to_string(),
                Arc::clone(&waiting),
            );
            let (tx_newer, _rx_newer) = oneshot::channel::<HostKeyDecision>();
            decisions.lock().insert("ssh_dup".to_string(), tx_newer);
            drop(guard3);
            assert!(
                decisions
                    .lock()
                    .get("ssh_dup")
                    .is_some_and(|tx| !tx.is_closed()),
                "stale guard drop must not evict a newer live sender"
            );
        });
    }

    #[test]
    fn cancel_pending_and_reject_hostkey_unblocks_by_attempt_or_backend() {
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let decisions: KeyDecisionMap = Arc::new(Mutex::new(HashMap::new()));
        let cancel = Arc::new(AtomicBool::new(false));
        pending.lock().insert(
            "att_1".to_string(),
            PendingConnection {
                cancel: Arc::clone(&cancel),
                backend: "ssh_10".to_string(),
                size: None,
            },
        );
        let (tx1, mut rx1) = oneshot::channel();
        decisions.lock().insert("ssh_10".to_string(), tx1);

        // Cancel by empty tabId + attemptId locates backend ssh_10 and rejects its decision.
        cancel_pending_and_reject_hostkey(&pending, &decisions, "", "att_1");
        assert!(cancel.load(std::sync::atomic::Ordering::Relaxed));
        assert!(pending.lock().is_empty());
        assert!(decisions.lock().is_empty());
        let dec1 = rx1.try_recv().unwrap();
        assert!(!dec1.accept && !dec1.trust);

        // Cancel by backend when pending entry was already completed still rejects decision.
        let (tx2, mut rx2) = oneshot::channel();
        decisions.lock().insert("ssh_11".to_string(), tx2);
        cancel_pending_and_reject_hostkey(&pending, &decisions, "ssh_11", "");
        assert!(decisions.lock().is_empty());
        let dec2 = rx2.try_recv().unwrap();
        assert!(!dec2.accept && !dec2.trust);

        // Simultaneous non-empty tab_id + attempt_id cancels via Backend once and clears decision cleanly.
        let cancel_both = Arc::new(AtomicBool::new(false));
        pending.lock().insert(
            "att_both".to_string(),
            PendingConnection {
                cancel: Arc::clone(&cancel_both),
                backend: "ssh_12".to_string(),
                size: None,
            },
        );
        let (tx3, mut rx3) = oneshot::channel();
        decisions.lock().insert("ssh_12".to_string(), tx3);
        cancel_pending_and_reject_hostkey(&pending, &decisions, "ssh_12", "att_both");
        assert!(cancel_both.load(std::sync::atomic::Ordering::Relaxed));
        assert!(pending.lock().is_empty());
        assert!(decisions.lock().is_empty());
        let dec3 = rx3.try_recv().unwrap();
        assert!(!dec3.accept && !dec3.trust);

        // Empty ids are a no-op.
        cancel_pending_and_reject_hostkey(&pending, &decisions, "", "");

        // Unified cancel payload includes attemptId alongside tabId & rendererId.
        let payload = ssh_cancelled_payload("ssh_10", "r_1", "att_1");
        assert_eq!(payload["cancelled"], true);
        assert_eq!(payload["tabId"], "ssh_10");
        assert_eq!(payload["rendererId"], "r_1");
        assert_eq!(payload["attemptId"], "att_1");
    }

    #[tokio::test]
    async fn sftp_panel_op_retries_mutations_once_on_rebuilt_channel() {
        let dir = config_test_dir("sftp-panel-op-retry");
        std::fs::write(dir.join("probe.txt"), b"ok").unwrap();
        let dead = Arc::new(dead_sftp_session(dir.clone()).await);
        let cached_slot: Arc<Mutex<Option<Arc<russh_sftp::client::SftpSession>>>> =
            Arc::new(Mutex::new(Some(Arc::clone(&dead))));
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "mkdir",
            Arc::clone(&dead),
            |_dead| {
                evicted.store(true, std::sync::atomic::Ordering::Relaxed);
                *cached_slot.lock() = None;
            },
            || {
                let reopens = reopens.clone();
                let root = dir.clone();
                let cached_slot = Arc::clone(&cached_slot);
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let (s, _failures) = test_sftp_session(root).await;
                    let s = Arc::new(s);
                    *cached_slot.lock() = Some(Arc::clone(&s));
                    Ok::<_, String>(s)
                }
            },
            |sftp| async move { panel_mkdir_op(sftp, "created_after_rebuild".to_string()).await },
        )
        .await;
        assert!(matches!(outcome, SftpOpOutcome::Done((), true)));
        assert!(evicted.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert!(dir.join("created_after_rebuild").is_dir());

        // Subsequent rename/remove reuse the rebuilt cached channel cleanly without another rebuild.
        let rebuilt = cached_slot.lock().clone().expect("rebuilt session cached");
        assert!(!Arc::ptr_eq(&rebuilt, &dead));
        let renamed = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "rename",
            Arc::clone(&rebuilt),
            |_dead| panic!("rebuilt channel must not be evicted"),
            || async { panic!("rebuilt channel must not reopen again") },
            |sftp| async move {
                panel_rename_op(
                    sftp,
                    "created_after_rebuild".to_string(),
                    "renamed_dir".to_string(),
                )
                .await
            },
        )
        .await;
        assert!(matches!(renamed, SftpOpOutcome::Done((), false)));
        assert!(dir.join("renamed_dir").is_dir());

        let removed = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            rebuilt,
            |_dead| panic!("rebuilt channel must not be evicted"),
            || async { panic!("rebuilt channel must not reopen again") },
            |sftp| async move { panel_remove_op(sftp, "renamed_dir".to_string(), true).await },
        )
        .await;
        assert!(matches!(removed, SftpOpOutcome::Done((), false)));
        assert!(!dir.join("renamed_dir").exists());
        assert!(dir.join("probe.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_panel_op_status_failure_never_evicts_or_rebuilds() {
        let dir = config_test_dir("sftp-panel-op-status-fail");
        let (sftp, _failures) = test_sftp_session(dir.clone()).await;
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            Arc::new(sftp),
            |_dead| evicted.store(true, std::sync::atomic::Ordering::Relaxed),
            || {
                let reopens = reopens.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err("must not be called".to_string())
                }
            },
            |s| async move { panel_remove_op(s, "missing.txt".to_string(), false).await },
        )
        .await;
        match outcome {
            SftpOpOutcome::Failed(msg) => assert!(!msg.is_empty()),
            _ => panic!("status refusal must surface as Failed"),
        }
        assert!(!evicted.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_panel_op_reports_no_channel_when_rebuild_fails() {
        let dir = config_test_dir("sftp-panel-op-rebuild-fail");
        let dead = Arc::new(dead_sftp_session(dir.clone()).await);
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            dead,
            |_dead| evicted.store(true, std::sync::atomic::Ordering::Relaxed),
            || async { Err("SFTP subsystem not enabled on the server".to_string()) },
            |sftp| async move { panel_remove_op(sftp, "any".to_string(), true).await },
        )
        .await;
        match outcome {
            SftpOpOutcome::NoChannel(msg) => assert!(msg.contains("subsystem")),
            _ => panic!("failed rebuild must surface as NoChannel"),
        }
        assert!(evicted.load(std::sync::atomic::Ordering::Relaxed));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_remove_timeout_never_replays_onto_recreated_file() {
        let dir = config_test_dir("sftp-remove-timeout-no-replay");
        std::fs::write(dir.join("target.txt"), b"original").unwrap();
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        sftp.set_timeout(1);
        failures.arm_post_mutation_delay(std::time::Duration::from_millis(2500));

        let cached_slot: Arc<Mutex<Option<Arc<russh_sftp::client::SftpSession>>>> =
            Arc::new(Mutex::new(Some(Arc::new(sftp))));
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let failures_wait = failures.clone();
        let dir_recreate = dir.clone();
        let recreate_task = tokio::spawn(async move {
            failures_wait.wait_for_post_mutation().await;
            std::fs::write(dir_recreate.join("target.txt"), b"recreated").unwrap();
        });

        let cached = cached_slot.lock().clone().unwrap();
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            cached,
            |_dead| {
                evicted.store(true, std::sync::atomic::Ordering::Relaxed);
                *cached_slot.lock() = None;
            },
            || {
                let reopens = reopens.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err::<Arc<russh_sftp::client::SftpSession>, _>(
                        "reopen must not block Uncertain return".into(),
                    )
                }
            },
            |s| async move { panel_remove_op(s, "target.txt".to_string(), false).await },
        )
        .await;
        tokio::time::timeout(std::time::Duration::from_secs(5), recreate_task)
            .await
            .expect("recreate task timed out")
            .unwrap();

        assert!(matches!(outcome, SftpOpOutcome::Uncertain(_)));
        assert!(evicted.load(std::sync::atomic::Ordering::Relaxed));
        assert!(cached_slot.lock().is_none());
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert_eq!(failures.remove_calls().len(), 1);
        assert_eq!(std::fs::read(dir.join("target.txt")).unwrap(), b"recreated");
        // Follow-up refresh opens a new channel lazily via ensure_sftp.
        let (lazy_reopened, _) = test_sftp_session(dir.clone()).await;
        let md = lazy_reopened.symlink_metadata("target.txt").await.unwrap();
        assert!(!md.is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_rename_timeout_never_replays_after_source_replaced() {
        let dir = config_test_dir("sftp-rename-timeout-no-replay");
        std::fs::write(dir.join("old.txt"), b"v1").unwrap();
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        sftp.set_timeout(1);
        failures.arm_post_mutation_delay(std::time::Duration::from_millis(2500));

        let cached_slot: Arc<Mutex<Option<Arc<russh_sftp::client::SftpSession>>>> =
            Arc::new(Mutex::new(Some(Arc::new(sftp))));
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let failures_wait = failures.clone();
        let dir_recreate = dir.clone();
        let recreate_task = tokio::spawn(async move {
            failures_wait.wait_for_post_mutation().await;
            std::fs::write(dir_recreate.join("old.txt"), b"v2").unwrap();
        });

        let cached = cached_slot.lock().clone().unwrap();
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "rename",
            cached,
            |_dead| {
                evicted.store(true, std::sync::atomic::Ordering::Relaxed);
                *cached_slot.lock() = None;
            },
            || {
                let reopens = reopens.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err::<Arc<russh_sftp::client::SftpSession>, _>("must not reopen".into())
                }
            },
            |s| async move { panel_rename_op(s, "old.txt".into(), "new.txt".into()).await },
        )
        .await;
        tokio::time::timeout(std::time::Duration::from_secs(5), recreate_task)
            .await
            .expect("recreate task timed out")
            .unwrap();

        assert!(matches!(outcome, SftpOpOutcome::Uncertain(_)));
        assert!(evicted.load(std::sync::atomic::Ordering::Relaxed));
        assert!(cached_slot.lock().is_none());
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert_eq!(failures.rename_calls().len(), 1);
        assert_eq!(std::fs::read(dir.join("new.txt")).unwrap(), b"v1");
        assert_eq!(std::fs::read(dir.join("old.txt")).unwrap(), b"v2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_mkdir_timeout_never_replays_without_blocking_on_reopen() {
        let dir = config_test_dir("sftp-mkdir-timeout-no-replay");
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        sftp.set_timeout(1);
        failures.arm_post_mutation_delay(std::time::Duration::from_millis(2500));

        let cached_slot: Arc<Mutex<Option<Arc<russh_sftp::client::SftpSession>>>> =
            Arc::new(Mutex::new(Some(Arc::new(sftp))));
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cached = cached_slot.lock().clone().unwrap();
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "mkdir",
            cached,
            |_dead| {
                evicted.store(true, std::sync::atomic::Ordering::Relaxed);
                *cached_slot.lock() = None;
            },
            || {
                let reopens = reopens.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err::<Arc<russh_sftp::client::SftpSession>, _>("must not reopen".into())
                }
            },
            |s| async move { panel_mkdir_op(s, "made_dir".into()).await },
        )
        .await;

        assert!(matches!(outcome, SftpOpOutcome::Uncertain(_)));
        assert!(evicted.load(std::sync::atomic::Ordering::Relaxed));
        assert!(cached_slot.lock().is_none());
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert_eq!(failures.mkdir_calls(), vec!["made_dir".to_string()]);
        assert!(dir.join("made_dir").is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_rmdir_timeout_never_replays_onto_recreated_dir() {
        let dir = config_test_dir("sftp-rmdir-timeout-no-replay");
        std::fs::create_dir(dir.join("victim_dir")).unwrap();
        let (sftp, failures) = test_sftp_session(dir.clone()).await;
        sftp.set_timeout(1);
        failures.arm_post_mutation_delay(std::time::Duration::from_millis(2500));

        let cached_slot: Arc<Mutex<Option<Arc<russh_sftp::client::SftpSession>>>> =
            Arc::new(Mutex::new(Some(Arc::new(sftp))));
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let failures_wait = failures.clone();
        let dir_recreate = dir.clone();
        let recreate_task = tokio::spawn(async move {
            failures_wait.wait_for_post_mutation().await;
            std::fs::create_dir(dir_recreate.join("victim_dir")).unwrap();
        });

        let cached = cached_slot.lock().clone().unwrap();
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            cached,
            |_dead| {
                evicted.store(true, std::sync::atomic::Ordering::Relaxed);
                *cached_slot.lock() = None;
            },
            || {
                let reopens = reopens.clone();
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Err::<Arc<russh_sftp::client::SftpSession>, _>("must not reopen".into())
                }
            },
            |s| async move { panel_remove_op(s, "victim_dir".into(), true).await },
        )
        .await;
        tokio::time::timeout(std::time::Duration::from_secs(5), recreate_task)
            .await
            .expect("recreate task timed out")
            .unwrap();

        assert!(matches!(outcome, SftpOpOutcome::Uncertain(_)));
        assert!(evicted.load(std::sync::atomic::Ordering::Relaxed));
        assert!(cached_slot.lock().is_none());
        assert_eq!(reopens.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert_eq!(failures.rmdir_calls(), vec!["victim_dir".to_string()]);
        assert!(dir.join("victim_dir").is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_readdir_resolves_tilde_paths_and_returns_entries() {
        let dir = config_test_dir("sftp-readdir-tilde");
        std::fs::create_dir_all(dir.join("home/alice/rpmbuild/SPECS")).unwrap();
        std::fs::write(dir.join("home/alice/bashrc"), b"export PATH").unwrap();
        std::fs::write(dir.join("home/alice/rpmbuild/app.spec"), b"Name: app").unwrap();
        std::fs::create_dir_all(dir.join("home/alice/a/b")).unwrap();
        std::fs::write(dir.join("home/alice/a/b/nested.txt"), b"ok").unwrap();

        let (session, failures) = test_sftp_session(dir.clone()).await;
        failures.set_home_dir("/home/alice");
        let sftp = Arc::new(session);

        for (raw, expected_path, expected_names) in [
            ("~", "/home/alice", vec!["bashrc", "rpmbuild", "a"]),
            ("~/", "/home/alice", vec!["bashrc", "rpmbuild", "a"]),
            (
                "~/rpmbuild/",
                "/home/alice/rpmbuild",
                vec!["SPECS", "app.spec"],
            ),
            ("~//a/b///", "/home/alice/a/b", vec!["nested.txt"]),
        ] {
            let outcome = run_sftp_op_with_rebuild(
                SftpOpKind::Read,
                "readdir",
                Arc::clone(&sftp),
                |_dead| panic!("live channel must not be evicted"),
                || async { Err("must not reopen".into()) },
                |s| panel_readdir_op(s, raw.to_string()),
            )
            .await;
            let (rebuilt, payload) =
                dir_read_outcome_payload(outcome, sftp_dir_files_json).unwrap();
            assert!(!rebuilt);
            assert_eq!(payload["path"], expected_path);
            let names: Vec<String> = payload["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["name"].as_str().unwrap().to_string())
                .collect();
            for name in expected_names {
                assert!(
                    names.iter().any(|n| n == name),
                    "raw={raw} missing {name} in {names:?}"
                );
            }
        }
        assert_eq!(failures.realpath_calls(), vec![".", ".", ".", "."]);

        // Chroot home "/" resolves "~" -> "/" and "~/rpmbuild/" -> "/rpmbuild".
        std::fs::create_dir_all(dir.join("rpmbuild")).unwrap();
        std::fs::write(dir.join("rpmbuild/chroot.spec"), b"chroot").unwrap();
        failures.set_home_dir("/");
        for (raw, expected_path) in [("~", "/"), ("~/", "/"), ("~/rpmbuild/", "/rpmbuild")] {
            let outcome = run_sftp_op_with_rebuild(
                SftpOpKind::Read,
                "readdir",
                Arc::clone(&sftp),
                |_dead| panic!("live channel must not be evicted"),
                || async { Err("must not reopen".into()) },
                |s| panel_readdir_op(s, raw.to_string()),
            )
            .await;
            let (_, payload) = dir_read_outcome_payload(outcome, sftp_dir_files_json).unwrap();
            assert_eq!(payload["path"], expected_path);
            if raw == "~/rpmbuild/" {
                assert_eq!(payload["files"][0]["name"], "chroot.spec");
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_readdir_rebuilds_once_when_channel_dies_during_canonicalize() {
        let dir = config_test_dir("sftp-readdir-canonicalize-rebuild");
        std::fs::create_dir_all(dir.join("home/alice/rpmbuild")).unwrap();
        std::fs::write(dir.join("home/alice/rpmbuild/app.spec"), b"spec").unwrap();

        // Case 1: channel times out mid-RPC during canonicalize(".").
        let (stale_sftp, stale_failures) = test_sftp_session(dir.clone()).await;
        stale_sftp.set_timeout(1);
        stale_failures.set_home_dir("/home/alice");
        stale_failures.delay_next_realpath(std::time::Duration::from_millis(1500));

        let cached_slot: Arc<Mutex<Option<Arc<russh_sftp::client::SftpSession>>>> =
            Arc::new(Mutex::new(Some(Arc::new(stale_sftp))));
        let evicted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reopens = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let cached = cached_slot.lock().clone().unwrap();
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "readdir",
            cached,
            |_dead| {
                evicted.store(true, std::sync::atomic::Ordering::SeqCst);
                *cached_slot.lock() = None;
            },
            || {
                let dir = dir.clone();
                let reopens = Arc::clone(&reopens);
                let cached_slot = Arc::clone(&cached_slot);
                async move {
                    reopens.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let (fresh, fresh_failures) = test_sftp_session(dir).await;
                    fresh_failures.set_home_dir("/home/alice");
                    let fresh = Arc::new(fresh);
                    *cached_slot.lock() = Some(Arc::clone(&fresh));
                    Ok::<_, String>(fresh)
                }
            },
            |s| panel_readdir_op(s, "~/rpmbuild/".to_string()),
        )
        .await;

        assert!(evicted.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(reopens.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(stale_failures.realpath_calls(), vec!["."]);
        let (rebuilt, payload) = dir_read_outcome_payload(outcome, sftp_dir_files_json).unwrap();
        assert!(rebuilt);
        assert_eq!(payload["path"], "/home/alice/rpmbuild");
        assert_eq!(payload["files"][0]["name"], "app.spec");

        // Case 2: server Status failure during canonicalize(".") fails explicitly
        // without rebuilding or falling back to "/".
        let (status_sftp, status_failures) = test_sftp_session(dir.clone()).await;
        status_failures.fail_realpath(russh_sftp::protocol::StatusCode::PermissionDenied);
        let status_outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "readdir",
            Arc::new(status_sftp),
            |_dead| panic!("status failure must not evict channel"),
            || async { Err("must not rebuild on status failure".into()) },
            |s| panel_readdir_op(s, "~/rpmbuild/".to_string()),
        )
        .await;
        let (rebuilt, payload) =
            dir_read_outcome_payload(status_outcome, sftp_dir_files_json).unwrap();
        assert!(!rebuilt);
        assert!(payload["error"]
            .as_str()
            .unwrap()
            .contains("resolve home directory"));

        // Case 3: canonicalize(".") succeeds, then read_dir("~/missing/") returns
        // Status(NoSuchFile) -> SftpOpOutcome::Failed on the live channel without
        // evicting or rebuilding, yielding an explicit { error } payload.
        let (missing_sftp, missing_failures) = test_sftp_session(dir.clone()).await;
        missing_failures.set_home_dir("/home/alice");
        let missing_outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "readdir",
            Arc::new(missing_sftp),
            |_dead| panic!("NoSuchFile status must not evict live channel"),
            || async { Err("must not rebuild on NoSuchFile".into()) },
            |s| panel_readdir_op(s, "~/missing/".to_string()),
        )
        .await;
        assert!(matches!(missing_outcome, SftpOpOutcome::Failed(_)));
        assert_eq!(missing_failures.realpath_calls(), vec!["."]);
        let (rebuilt, payload) =
            dir_read_outcome_payload(missing_outcome, sftp_dir_files_json).unwrap();
        assert!(!rebuilt);
        assert!(!payload["error"].as_str().unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sftp_readdir_skips_canonicalize_for_non_tilde_paths() {
        let dir = config_test_dir("sftp-readdir-non-tilde");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub/entry.txt"), b"ok").unwrap();

        let (session, failures) = test_sftp_session(dir.clone()).await;
        failures.set_home_dir("/home/alice");
        let sftp = Arc::new(session);

        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "readdir",
            Arc::clone(&sftp),
            |_dead| panic!("live channel must not be evicted"),
            || async { Err("must not reopen".into()) },
            |s| panel_readdir_op(s, "/sub".to_string()),
        )
        .await;
        let (rebuilt, payload) = dir_read_outcome_payload(outcome, sftp_dir_files_json).unwrap();
        assert!(!rebuilt);
        assert_eq!(payload["path"], "/sub");
        assert_eq!(payload["files"][0]["name"], "entry.txt");
        assert!(
            failures.realpath_calls().is_empty(),
            "non-tilde path must not trigger canonicalize('.')"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
