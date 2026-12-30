// Persistent config storage, FIFO writer queue, account seeding, window state,
// and data-dir migration helpers.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::account_dirs::{account_dirs, anchor_data_dir_pointer, AccountDirs};
use crate::app_context::AppContext;
use crate::config_atomic::atomic_write_config;

/// Per-application config runtime state replacing the former module-level
/// globals (`APP_HANDLE`, `CONFIG_CORRUPT_HANDLED`, `CONFIG_PERSIST_SUPPRESSED`,
/// `CONFIG_SEED_PENDING`, `CONFIG_WRITE_LOCK`, and `CONFIG_WRITE_QUEUE`).
pub(crate) struct ConfigRuntime {
    /// A corrupt config is backed up / reported only once per application context.
    pub(crate) corrupt_handled: AtomicBool,
    /// Set while `load_config_from` returned defaults because an existing config
    /// file could not be read (IO failure): `save_config` refuses to write so
    /// factory defaults never overwrite the unreadable file.
    pub(crate) persist_suppressed: AtomicBool,
    /// Set when the one-time account seed could not publish its config
    /// (unwritable target dir): saves stay refused until the next launch
    /// retries the seed.
    pub(crate) seed_pending: AtomicBool,
    /// Serial write lock making each `save_*` load-modify-save cycle atomic.
    pub(crate) write_lock: parking_lot::Mutex<()>,
    /// Lazily spawned single-thread FIFO queue (zero threads for unit tests
    /// that never enqueue async config operations).
    write_queue: OnceLock<ConfigWriteQueue>,
}

impl ConfigRuntime {
    pub(crate) fn new() -> Self {
        Self {
            corrupt_handled: AtomicBool::new(false),
            persist_suppressed: AtomicBool::new(false),
            seed_pending: AtomicBool::new(false),
            write_lock: parking_lot::Mutex::new(()),
            write_queue: OnceLock::new(),
        }
    }

    fn queue(&self) -> &ConfigWriteQueue {
        self.write_queue
            .get_or_init(|| ConfigWriteQueue::spawn("zterm-config-writer"))
    }

    fn existing_queue(&self) -> Option<&ConfigWriteQueue> {
        self.write_queue.get()
    }
}

impl Default for ConfigRuntime {
    fn default() -> Self {
        Self::new()
    }
}

const CONFIG_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Dedicated single-thread FIFO queue for off-UI-thread config reads and
/// writes. Fire-and-forget `ipcRenderer.send` saves (`save_highlight_rules`,
/// `save_quick_commands`, `save_shortcuts`, `save_window_state`) enqueue
/// synchronously in IPC arrival order with zero UI-thread disk I/O, and all
/// config reads serialize through the same queue under `ctx.config.write_lock` so
/// Windows `read_to_string` / `rename` calls never collide and reads after
/// writes observe committed state. Process exit paths (`quit_ready`,
/// `apply_update`) drain with a bounded timeout before exiting.
struct ConfigWriteQueue {
    tx: Option<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for ConfigWriteQueue {
    fn drop(&mut self) {
        // Close the channel so the worker exits after finishing queued work.
        // Drop joins unconditionally (unlike bounded 3s drain()), so tests that
        // block the worker must unblock it before dropping `queue`/`ctx`.
        drop(self.tx.take());
        if let Some(worker) = self.worker.take() {
            // Avoid self-join deadlock if the last Arc<AppContext> drops from
            // inside a task executing on the worker thread itself.
            if worker.thread().id() != std::thread::current().id() {
                let _ = worker.join();
            }
        }
    }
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
            Ok(worker) => Self {
                tx: Some(tx),
                worker: Some(worker),
            },
            Err(e) => {
                eprintln!("[config-write] failed to spawn worker thread ({name}): {e}; falling back to inline writes");
                Self {
                    tx: None,
                    worker: None,
                }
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

fn emit_config_write_error(ctx: &AppContext, operation: &'static str, error: &str) {
    ctx.sink.emit(
        "config-write-error",
        json!({ "operation": operation, "error": error }),
    );
}

pub(crate) fn enqueue_config_write<T, F>(
    ctx: &Arc<AppContext>,
    job: F,
) -> impl std::future::Future<Output = Result<T, String>>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let task_ctx = Arc::clone(ctx);
    ctx.config.queue().enqueue(move || {
        let _config_guard = task_ctx.config.write_lock.lock();
        job()
    })
}

pub(crate) fn enqueue_config_write_detached<F>(
    ctx: &Arc<AppContext>,
    label: &'static str,
    notify_renderer: bool,
    job: F,
) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String> + Send + 'static,
{
    let task_ctx = Arc::clone(ctx);
    ctx.config.queue().enqueue_detached(label, move || {
        let res = {
            let _config_guard = task_ctx.config.write_lock.lock();
            job()
        };
        if let Err(ref e) = res {
            if notify_renderer {
                emit_config_write_error(&task_ctx, label, e);
            }
        }
        res
    })
}

/// Read config through the FIFO writer queue and `ctx.config.write_lock` so
/// concurrent Windows `read_to_string` / `rename` calls cannot race or trigger
/// false `persist_suppressed`, and reads after writes observe committed state.
pub(crate) async fn load_config_async(ctx: &Arc<AppContext>) -> Value {
    let job_ctx = Arc::clone(ctx);
    enqueue_config_write(ctx, move || Ok(load_config(&job_ctx)))
        .await
        .unwrap_or_else(|_| {
            let _config_guard = ctx.config.write_lock.lock();
            load_config(ctx)
        })
}

pub(crate) fn load_config_blocking(ctx: &Arc<AppContext>) -> Value {
    let job_ctx = Arc::clone(ctx);
    ctx.config
        .queue()
        .run_sync(move || {
            let _config_guard = job_ctx.config.write_lock.lock();
            Ok(load_config(&job_ctx))
        })
        .unwrap_or_else(|_| {
            let _config_guard = ctx.config.write_lock.lock();
            load_config(ctx)
        })
}

pub(crate) fn drain_config_writes(ctx: &AppContext) {
    if let Some(queue) = ctx.config.existing_queue() {
        let _ = queue.drain();
    }
}

// ── Config helpers ──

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
// context (seed_pending) so the next launch can retry instead of masking
// user settings with defaults.
// Dev builds resolve the anchor dir itself as the data dir, so the existing
// target check makes this a natural no-op there.
pub fn migrate_legacy_config(ctx: &AppContext) {
    migrate_legacy_config_with(ctx, account_dirs(), legacy_release_data_config())
}

fn migrate_legacy_config_with(
    ctx: &AppContext,
    dirs: Result<AccountDirs, String>,
    legacy: Option<PathBuf>,
) {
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
    match seed_account_config(ctx, &anchor, &target_dir, legacy.as_deref()) {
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
    ctx: &AppContext,
    anchor: &std::path::Path,
    target_dir: &std::path::Path,
    legacy: Option<&std::path::Path>,
) -> AccountSeed {
    let outcome = seed_account_config_inner(anchor, target_dir, legacy);
    if outcome == AccountSeed::Failed {
        // Every failure path funnels here — a remnant that cannot be cleared
        // or a publish that cannot land: nothing was published, and saves
        // stay suppressed until the next launch retries the seed.
        ctx.config.seed_pending.store(true, Ordering::SeqCst);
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
pub(crate) fn sanitize_config(raw: Value) -> (Value, bool) {
    // The root value must be an object (array/string/number/null all count as corrupt —
    // otherwise fields are silently ignored, no backup triggers, and a later save overwrites user data)
    if !raw.is_object() {
        return (Value::Null, true);
    }
    let mut merged = default_config();
    merge_value(&mut merged, &raw);
    (merged, false)
}

pub(crate) fn load_config(ctx: &AppContext) -> Value {
    load_config_with(ctx, account_dirs())
}

/// Split from the environment lookup for unit tests: without account roots
/// the load returns defaults with saves suppressed — a later save must not
/// plant those defaults into a shared working directory.
fn load_config_with(ctx: &AppContext, dirs: Result<AccountDirs, String>) -> Value {
    let dirs = match dirs {
        Ok(dirs) => dirs,
        Err(error) => {
            eprintln!("[zterm] config load failed closed: {error}");
            ctx.config.persist_suppressed.store(true, Ordering::SeqCst);
            return default_config();
        }
    };
    load_config_from(ctx, &dirs.config_path(), &dirs.anchor_config_path())
}

/// A loaded config plus where it came from. The anchor mirror is a recovery
/// copy: writing it back over the primary would replace newer data with an
/// older snapshot, so writers that only touch one field must skip that case.
pub(crate) struct ConfigSnapshot {
    pub(crate) config: Value,
    pub(crate) from_anchor: bool,
}

/// Data-dir config first; when it is missing entirely or cannot be READ (an
/// IO condition, not corruption), read the anchor's recovery copy back.
/// A readable primary still wins; save_config uses this same precedence to
/// decide whether an anchor-only write is authoritative. Split for unit tests.
pub(crate) fn load_config_from(
    ctx: &AppContext,
    path: &std::path::Path,
    anchor: &std::path::Path,
) -> Value {
    load_config_from_with_source(ctx, path, anchor).config
}

pub(crate) fn load_config_from_with_source(
    ctx: &AppContext,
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
                        ctx.config.persist_suppressed.store(false, Ordering::SeqCst);
                        return ConfigSnapshot {
                            config: merged,
                            from_anchor: false,
                        };
                    }
                }
                // Corrupt config: back up the original file and notify the renderer (once only),
                // so later saves don't silently overwrite user data (SSH profiles / encrypted passwords) with defaults
                if !ctx.config.corrupt_handled.swap(true, Ordering::SeqCst) {
                    backup_corrupt_config(ctx, path);
                }
                // Corruption is a known state (remnants backed up above), so
                // saving defaults is safe — clear any stale suppression from
                // an earlier unreadable load instead of refusing saves until
                // the process restarts.
                ctx.config.persist_suppressed.store(false, Ordering::SeqCst);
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
                        ctx.config.persist_suppressed.store(false, Ordering::SeqCst);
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
                if !ctx.config.corrupt_handled.swap(true, Ordering::SeqCst) {
                    backup_corrupt_config(ctx, anchor);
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
    ctx.config
        .persist_suppressed
        .store(read_failed, Ordering::SeqCst);
    ConfigSnapshot {
        config: default_config(),
        from_anchor: false,
    }
}

/// Copy a corrupt config file aside as a timestamped sibling and notify the
/// renderer, before any later save overwrites the remnants. The once-per-
/// context notification cadence is the caller's `corrupt_handled` check.
/// Split from load_config_from's file IO for unit testing.
fn backup_corrupt_config(ctx: &AppContext, path: &std::path::Path) {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let backup = path.with_file_name(format!("config.json.corrupt-{}", ts));
    let _ = std::fs::copy(path, &backup);
    ctx.sink.emit("config-corrupted", json!({}));
}

pub(crate) fn save_config(ctx: &AppContext, config: &Value) -> Result<(), String> {
    save_config_with(ctx, account_dirs(), config)
}

/// Split from the environment lookup for unit tests: without account roots
/// there is no account-owned path to write, so the save fails loudly rather
/// than touching a shared location.
fn save_config_with(
    ctx: &AppContext,
    dirs: Result<AccountDirs, String>,
    config: &Value,
) -> Result<(), String> {
    let dirs = dirs.map_err(|error| {
        eprintln!("[zterm] config save failed closed: {error}");
        error
    })?;
    save_config_to(ctx, &dirs.config_path(), &dirs.anchor_config_path(), config)
}

/// Save body split from save_config's path resolution for unit testing
/// (passes explicit paths). Refuses to write while `persist_suppressed`
/// is set: the last load returned defaults without reading an existing
/// (locked/unreadable) config, and writing now would replace its contents —
/// SSH profiles, encrypted passwords — with factory defaults once the IO
/// condition heals. The next successful load clears the flag and saving
/// resumes automatically (every save_* command re-loads before saving).
/// Also refuses while `seed_pending` is set: the account seed failed to
/// publish, and a save now could plant derived defaults over the seed
/// source's data; the next launch retries the seed instead.
pub(crate) fn save_config_to(
    ctx: &AppContext,
    path: &std::path::Path,
    anchor: &std::path::Path,
    config: &Value,
) -> Result<(), String> {
    if ctx.config.persist_suppressed.load(Ordering::SeqCst) {
        eprintln!(
            "[zterm] config save suppressed: the config was unreadable at load, refusing to overwrite it with defaults"
        );
        return Err(
            "config save suppressed: the on-disk config was unreadable, writing defaults would destroy it"
                .to_string(),
        );
    }
    if ctx.config.seed_pending.load(Ordering::SeqCst) {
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
pub(crate) fn window_state_from_config(config: &Value) -> Option<WindowState> {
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

pub fn load_window_state(ctx: &Arc<AppContext>) -> Option<WindowState> {
    window_state_from_config(&load_config_blocking(ctx))
}

pub fn save_window_state(ctx: &Arc<AppContext>, state: &WindowState) {
    let state = state.clone();
    let job_ctx = Arc::clone(ctx);
    // Enqueue onto the FIFO config writer so CloseRequested never stalls the
    // UI thread on write_lock; quit_ready drains with a bounded timeout.
    if let Err(e) = enqueue_config_write_detached(ctx, "save-window-state", false, move || {
        let mut config = load_config(&job_ctx);
        if let Value::Object(ref mut c) = config {
            c.insert("window".into(), window_state_to_config(&state));
        }
        save_config(&job_ctx, &config)
    }) {
        eprintln!("[zterm] save-window-state enqueue failed: {e}");
    }
}

pub(crate) fn set_data_dir_from_anchor(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_dirs::config_test_dir;
    use crate::event_sink::RecordingEventSink;
    use parking_lot::Mutex;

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
        assert_eq!(
            cfg["appearance"]["fontFamily"],
            "\"JetBrains Mono\",\"Cascadia Code\",Consolas,monospace"
        );
        assert_eq!(cfg["appearance"]["theme"], "dark");
        assert_eq!(cfg["appearance"]["adaptiveTabWidth"], false);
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

    #[test]
    fn load_config_from_reads_back_anchor_when_data_dir_config_missing() {
        let ctx = AppContext::for_test();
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
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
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
        let ctx = AppContext::for_test();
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
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(cfg["appearance"]["fontSize"], 12);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_defaults_when_nothing_readable() {
        let ctx = AppContext::for_test();
        let dir = config_test_dir("nothing");
        let missing = dir.join("missing").join("config.json");
        // Both missing → factory defaults.
        let cfg = load_config_from(&ctx, &missing, &missing);
        assert_eq!(cfg, default_config());
        // Anchor present but not an object → defaults, no panic.
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "[1,2,3]").unwrap();
        let cfg = load_config_from(&ctx, &missing, &anchor);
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
        let ctx = AppContext::for_test();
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
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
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
        assert!(!ctx.config.corrupt_handled.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn load_config_from_io_read_failure_on_anchor_leaves_mirror_intact() {
        // Same IO-not-corruption rule for the anchor: an unreadable anchor must
        // not be "rebuilt" with defaults — that would clobber the fallback
        // mirror under exactly the read-blocked-but-writable conditions (ACL,
        // released lock) the mirror exists for.
        let ctx = AppContext::for_test();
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
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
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
        assert!(!ctx.config.corrupt_handled.load(Ordering::SeqCst));
        assert!(ctx.config.persist_suppressed.load(Ordering::SeqCst));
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
        let ctx = AppContext::for_test();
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
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
        // Double read failure → defaults, but flagged as unsafe to persist.
        assert_eq!(cfg, default_config());
        assert!(ctx.config.persist_suppressed.load(Ordering::SeqCst));
        // The suppressed save is refused outright, before any write attempt.
        let err = save_config_to(
            &ctx,
            &data_dir_config,
            &anchor,
            &json!({ "appearance": { "fontSize": 99 } }),
        )
        .expect_err("a suppressed save must be refused");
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
        assert!(crate::config_atomic::temp_siblings(data_dir_config.parent().unwrap()).is_empty());
        assert!(crate::config_atomic::temp_siblings(anchor.parent().unwrap()).is_empty());
        // Recovery: with the locks gone, a successful read clears the
        // suppression and saving resumes — persisting the real config, not
        // the defaults that the failed load produced.
        let mut recovered = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(recovered["appearance"]["fontSize"], 12);
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
        if let Value::Object(ref mut m) = recovered {
            m.insert("quickCommands".into(), json!([{ "name": "uptime" }]));
        }
        save_config_to(&ctx, &data_dir_config, &anchor, &recovered).unwrap();
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(&data_dir_config).unwrap()).unwrap();
        assert_eq!(written["appearance"]["fontSize"], 12);
        assert_eq!(written["quickCommands"][0]["name"], "uptime");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_corrupt_data_config_clears_stale_suppression() {
        // Corruption is a known state (remnants backed up, defaults safe to
        // save), so the corrupt branch must reconcile the suppression flag:
        // a stale suppression from an earlier unreadable load would otherwise
        // refuse every save until the process restarts.
        let ctx = AppContext::for_test();
        ctx.config.persist_suppressed.store(true, Ordering::SeqCst);
        let dir = config_test_dir("corrupt-clears-suppress");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(data_dir_config.parent().unwrap()).unwrap();
        std::fs::write(&data_dir_config, "{ not json").unwrap();
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(cfg, default_config());
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn load_config_from_single_read_failure_recovery_does_not_suppress_save() {
        // Control for the suppression fix: a data-dir read failure that
        // recovers through the anchor mirror is the long-standing path — the
        // flag must NOT be set and the recovered settings must keep saving
        // (old behavior, now guarded against regression).
        let ctx = AppContext::for_test();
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
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(cfg["appearance"]["fontSize"], 18);
        // Single read failure with a successful mirror recovery: not suppressed.
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
        drop(data_lock);
        // Saving the recovered settings still works (writes them back to the
        // data dir now that it is writable again).
        save_config_to(&ctx, &data_dir_config, &anchor, &cfg).unwrap();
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
        let cfg2 = load_config_from(&ctx, &data2, &anchor2);
        assert_eq!(cfg2, default_config());
        assert!(ctx.config.persist_suppressed.load(Ordering::SeqCst));
        let err2 = save_config_to(&ctx, &data2, &anchor2, &cfg2)
            .expect_err("saving unreadable-mirror defaults must be refused");
        assert!(err2.contains("suppressed"), "unexpected error text: {err2}");
        drop(anchor2_lock);
        // Nothing was written: no defaults file created, mirror untouched.
        assert!(!data2.exists());
        assert_eq!(std::fs::read_to_string(&anchor2).unwrap(), anchor2_content);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn load_config_from_missing_configs_keep_first_run_save_working() {
        // Fresh-install control: no config anywhere → defaults genuinely are
        // the state, suppression must stay off so the very first save lands.
        let ctx = AppContext::for_test();
        let dir = config_test_dir("first-run-save");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(cfg, default_config());
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
        save_config_to(&ctx, &data_dir_config, &anchor, &cfg).unwrap();
        assert!(data_dir_config.exists());
        let reloaded = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(reloaded, cfg);
        // With every file absent the on-disk state is known, so a stale
        // suppression (e.g. the user deleted the unreadable files while the
        // app ran) must clear instead of wedging saves forever.
        ctx.config.persist_suppressed.store(true, Ordering::SeqCst);
        let gone = dir.join("gone").join("config.json");
        let cfg2 = load_config_from(&ctx, &gone, &gone);
        assert_eq!(cfg2, default_config());
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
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
        .expect_err("an unwritable default dir must error");
        assert!(err.contains("write "), "unexpected error text: {err}");
        // The anchor was not touched: its dataDir pointer keeps the app on the
        // working custom dir rather than a half-migrated default one.
        let anchor_value: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(anchor_value["dataDir"], "D:/zterm-data");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(windows)]
    fn restore_default_data_dir_reports_anchor_write_failure() {
        // The anchor mirror write is verified too: with the default-dir copy
        // in place but the anchor unwritable, reporting success would leave a
        // stale dataDir pointer that wins over the restored config.
        let dir = config_test_dir("restore-default-anchor-fail");
        let default_config = dir.join("default").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, r#"{ "dataDir": "D:/zterm-data" }"#).unwrap();
        // Mark the anchor read-only so its atomic rename fails on Windows.
        let orig_perms = std::fs::metadata(&anchor).unwrap().permissions();
        let mut perms = orig_perms.clone();
        perms.set_readonly(true);
        std::fs::set_permissions(&anchor, perms).unwrap();
        let err = restore_default_data_dir(
            &default_config,
            &anchor,
            &json!({ "appearance": { "fontSize": 20 } }),
        )
        .expect_err("an anchor write failure must error");
        std::fs::set_permissions(&anchor, orig_perms).unwrap();
        assert!(err.contains("write "), "unexpected error text: {err}");
        // The default-dir copy did land, and the anchor kept its old content.
        let written_default: Value =
            serde_json::from_str(&std::fs::read_to_string(&default_config).unwrap()).unwrap();
        assert_eq!(written_default["appearance"]["fontSize"], 20);
        assert_eq!(
            std::fs::read_to_string(&anchor).unwrap(),
            r#"{ "dataDir": "D:/zterm-data" }"#
        );
        assert!(crate::config_atomic::temp_siblings(anchor.parent().unwrap()).is_empty());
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
        assert!(crate::config_atomic::temp_siblings(&target).is_empty());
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
        assert!(crate::config_atomic::temp_siblings(default_config.parent().unwrap()).is_empty());
        assert!(crate::config_atomic::temp_siblings(anchor.parent().unwrap()).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_config_from_backs_up_and_rebuilds_corrupt_anchor() {
        // A corrupt anchor must not be silently replaced by defaults: the
        // remnants survive as a timestamped copy, the renderer is notified
        // (once per context), and the anchor is rebuilt as valid JSON so the
        // next launch does not re-detect the same corruption.
        let sink = Arc::new(RecordingEventSink::new());
        let ctx = AppContext::new(Arc::clone(&sink) as Arc<dyn crate::event_sink::EventSink>);
        let dir = config_test_dir("anchor-corrupt");
        let data_dir_config = dir.join("data").join("config.json");
        let anchor = dir.join("anchor").join("config.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "{ not json").unwrap();
        let cfg = load_config_from(&ctx, &data_dir_config, &anchor);
        assert_eq!(cfg, default_config());
        assert_eq!(
            sink.events(),
            vec![("config-corrupted".to_string(), json!({}))]
        );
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
        assert!(crate::config_atomic::temp_siblings(anchor_parent).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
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
    fn missing_primary_write_failure_succeeds_through_authoritative_anchor() {
        let ctx = AppContext::for_test();
        let dir = config_test_dir("missing-primary-anchor-success");
        let primary = dir.join("data/config.json");
        let anchor = dir.join("anchor/config.json");
        // Make the parent path a regular file so the primary atomic write fails
        // without creating a primary config, matching an unwritable data dir.
        std::fs::write(primary.parent().unwrap(), "blocker").unwrap();
        let mut config = load_config_from(&ctx, &primary, &anchor);
        assert_eq!(config, default_config());
        config["appearance"]["fontSize"] = json!(20);

        save_config_to(&ctx, &primary, &anchor, &config).unwrap();

        assert!(!primary.exists());
        let reloaded = load_config_from(&ctx, &primary, &anchor);
        assert_eq!(reloaded["appearance"]["fontSize"], 20);
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn unreadable_primary_write_failure_stays_loud_when_stale_primary_can_return() {
        use std::os::windows::fs::OpenOptionsExt;
        let ctx = AppContext::for_test();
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
        let mut config = load_config_from(&ctx, &primary, &anchor);
        assert_eq!(config["appearance"]["fontSize"], 18);
        config["appearance"]["fontSize"] = json!(20);

        let error = save_config_to(&ctx, &primary, &anchor, &config).unwrap_err();
        assert!(
            error.contains("active configuration was not saved"),
            "{error}"
        );
        let recovery: Value =
            serde_json::from_str(&std::fs::read_to_string(&anchor).unwrap()).unwrap();
        assert_eq!(recovery["appearance"]["fontSize"], 20);

        drop(lock);
        assert_eq!(
            load_config_from(&ctx, &primary, &anchor)["appearance"]["fontSize"],
            12
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn readable_primary_write_failure_never_reports_recovery_as_saved() {
        use std::os::windows::fs::OpenOptionsExt;
        let ctx = AppContext::for_test();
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
            let mut config = load_config_from(&ctx, &primary, &anchor);
            assert_eq!(config["appearance"]["fontSize"], 12);
            config["appearance"]["fontSize"] = json!(size);
            let error = save_config_to(&ctx, &primary, &anchor, &config).unwrap_err();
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
                load_config_from(&ctx, &primary, &anchor)["appearance"]["fontSize"],
                12
            );
        }
        drop(lock);
        let mut recovered = load_config_from(&ctx, &dir.join("missing.json"), &anchor);
        assert_eq!(recovered["appearance"]["fontSize"], 20);
        recovered["appearance"]["fontSize"] = json!(22);
        save_config_to(&ctx, &primary, &anchor, &recovered).unwrap();
        assert_eq!(
            load_config_from(&ctx, &primary, &anchor)["appearance"]["fontSize"],
            22
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn data_dir_switch_current_read_failure_preserves_targets_and_pointer() {
        use std::os::windows::fs::OpenOptionsExt;
        let ctx = AppContext::for_test();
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
            load_config_from(&ctx, &primary, &anchor)["appearance"]["fontSize"],
            27
        );
        assert!(!ctx.config.persist_suppressed.load(Ordering::SeqCst));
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
    #[cfg(windows)]
    fn failed_save_leaves_invalid_recovery_anchor_unchanged() {
        let ctx = AppContext::for_test();
        let dir = config_test_dir("invalid-recovery-anchor");
        let primary = dir.join("current/config.json");
        let anchor = dir.join("anchor/config.json");
        write_config_to_dir(
            primary.parent().unwrap(),
            &json!({ "appearance": { "fontSize": 12 } }),
        )
        .unwrap();
        let orig_perms = std::fs::metadata(&primary).unwrap().permissions();
        let mut perms = orig_perms.clone();
        perms.set_readonly(true);
        std::fs::set_permissions(&primary, perms).unwrap();
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, "{\"dataDir\":").unwrap();
        let save_res = save_config_to(
            &ctx,
            &primary,
            &anchor,
            &json!({ "appearance": { "fontSize": 20 } }),
        );
        std::fs::set_permissions(&primary, orig_perms).unwrap();
        assert!(save_res.is_err());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), "{\"dataDir\":");
        assert_eq!(
            load_config_from(&ctx, &primary, &anchor)["appearance"]["fontSize"],
            12
        );
        assert!(crate::config_atomic::temp_siblings(primary.parent().unwrap()).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn data_dir_switch_uses_successful_current_read_over_stale_suppression() {
        // set_data_dir_from no longer takes &AppContext, making suppression-flag
        // interference impossible at compile time.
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
        let switched = set_data_dir_from(
            &primary,
            &anchor,
            &default,
            &target.to_string_lossy(),
            false,
        );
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
    #[cfg(windows)]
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
        let target_config = target.join("config.json");
        let orig_perms = std::fs::metadata(&target_config).unwrap().permissions();
        let mut perms = orig_perms.clone();
        perms.set_readonly(true);
        std::fs::set_permissions(&target_config, perms).unwrap();
        let target_before = std::fs::read_to_string(&target_config).unwrap();
        let pointer_before = std::fs::read_to_string(&anchor).unwrap();
        let failed = set_data_dir_from(
            &primary,
            &anchor,
            &dir.join("default/config.json"),
            &target.to_string_lossy(),
            true,
        );
        std::fs::set_permissions(&target_config, orig_perms).unwrap();
        assert!(failed.get("error").is_some());
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), pointer_before);
        assert_eq!(
            std::fs::read_to_string(&target_config).unwrap(),
            target_before
        );
        assert!(crate::config_atomic::temp_siblings(&target).is_empty());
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
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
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
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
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
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target_dir, None),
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
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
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

        let loaded = load_config_from(&ctx, &seeded_path, &anchor);
        assert_eq!(loaded["lastTabs"], json!([]));
        assert_eq!(loaded["profiles"][0]["id"], "powershell");
        assert_eq!(loaded["sshProfiles"][0]["host"], "192.0.2.5");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_filters_appearance_to_visual_keys_and_keeps_explicit_osc52_false() {
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target, Some(&legacy)),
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
        let ctx = AppContext::for_test();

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
            seed_account_config(&ctx, &anchor_a, &target_a, Some(&legacy_stripped)),
            AccountSeed::Seeded
        );
        assert!(!ctx.config.seed_pending.load(Ordering::SeqCst));
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            19
        );

        let anchor_b = root.join("users/b/AppData/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&ctx, &anchor_b, &target_b, Some(&legacy_stripped)),
            AccountSeed::Skipped
        );
        assert!(!ctx.config.seed_pending.load(Ordering::SeqCst));

        let mut cfg = default_config();
        cfg["appearance"]["fontSize"] = json!(24);
        save_config_to(&ctx, &target_b.join("config.json"), &anchor_b, &cfg).unwrap();
        assert_eq!(
            read_json(&target_b.join("config.json"))["appearance"]["fontSize"],
            24
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn account_seed_unreadable_file_branches_by_origin() {
        use std::os::windows::fs::OpenOptionsExt;
        let ctx = AppContext::for_test();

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
            seed_account_config(&ctx, &anchor_a, &target_a, Some(&external_legacy)),
            AccountSeed::Seeded
        );
        assert!(!ctx.config.seed_pending.load(Ordering::SeqCst));
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            18
        );

        let anchor_b = root.join("users/b/AppData/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&ctx, &anchor_b, &target_b, Some(&external_legacy)),
            AccountSeed::Skipped
        );
        assert!(!ctx.config.seed_pending.load(Ordering::SeqCst));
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
            seed_account_config(&ctx, &anchor_c, &target_c, Some(&in_account_legacy)),
            AccountSeed::Failed
        );
        assert!(ctx.config.seed_pending.load(Ordering::SeqCst));
        let save_err = save_config_to(
            &ctx,
            &target_c.join("config.json"),
            &anchor_c,
            &default_config(),
        )
        .unwrap_err();
        assert!(save_err.contains("seed"), "{save_err}");

        // Next launch after lock release: fresh context, seed succeeds cleanly.
        drop(local_lock);
        let retry_ctx = AppContext::for_test();
        assert_eq!(
            seed_account_config(&retry_ctx, &anchor_c, &target_c, Some(&in_account_legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_c.join("config.json"))["appearance"]["fontSize"],
            27
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_invalid_external_json_falls_back_to_anchor_and_never_suppresses_saves() {
        let ctx = AppContext::for_test();

        let root = config_test_dir("seed-invalid-external");
        let anchor_a = root.join("users/a/AppData/Roaming/ZTerm/config.json");
        let target_a = root.join("users/a/AppData/Local/ZTerm");
        let legacy_bad = root.join("install/data/config.json");
        std::fs::create_dir_all(legacy_bad.parent().unwrap()).unwrap();
        std::fs::write(&legacy_bad, b"{not valid json").unwrap();
        write_json(&anchor_a, &json!({ "appearance": { "fontSize": 18 } }));

        assert_eq!(
            seed_account_config(&ctx, &anchor_a, &target_a, Some(&legacy_bad)),
            AccountSeed::Seeded
        );
        assert!(!ctx.config.seed_pending.load(Ordering::SeqCst));
        assert_eq!(
            read_json(&target_a.join("config.json"))["appearance"]["fontSize"],
            18
        );

        let anchor_b = root.join("users/b/AppData/Roaming/ZTerm/config.json");
        let target_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&ctx, &anchor_b, &target_b, Some(&legacy_bad)),
            AccountSeed::Skipped
        );
        assert!(!ctx.config.seed_pending.load(Ordering::SeqCst));

        let mut cfg = default_config();
        cfg["appearance"]["fontSize"] = json!(25);
        save_config_to(&ctx, &target_b.join("config.json"), &anchor_b, &cfg).unwrap();
        assert_eq!(
            read_json(&target_b.join("config.json"))["appearance"]["fontSize"],
            25
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_seed_falls_back_to_the_anchor_mirror_when_no_legacy_config_exists() {
        let ctx = AppContext::for_test();
        let root = config_test_dir("seed-anchor-fallback");
        let anchor = root.join("anchor/config.json");
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        let legacy = root.join("install/data/config.json");
        write_json(&anchor, &json!({ "appearance": { "fontSize": 18 } }));
        // The legacy path is absent on disk (fresh per-user install) and also
        // unavailable as a path (current_exe failed): both fall back to the
        // anchor mirror.
        assert_eq!(
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            18
        );
        let target_dir_b = root.join("users/b/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&ctx, &anchor, &target_dir_b, None),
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
        let ctx = AppContext::for_test();
        let root = config_test_dir("seed-skip");
        let legacy = root.join("install/data/config.json");
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        // A valid custom dataDir pointer already routes this account to its
        // own directory: no seed, nothing created.
        let anchor = root.join("anchor-pointer/config.json");
        write_json(&anchor, &json!({ "dataDir": "D:/zterm-data" }));
        let target_dir = root.join("users/a/AppData/Local/ZTerm");
        assert_eq!(
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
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
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
            AccountSeed::Failed
        );
        assert!(
            ctx.config.seed_pending.load(Ordering::SeqCst),
            "a failed seed must suppress saves: writing now could plant defaults over the seed source"
        );
        // Saves are refused while the seed is pending: neither the account
        // target nor the anchor may be written.
        let anchor_before = std::fs::read_to_string(&anchor).unwrap();
        let error = save_config_to(
            &ctx,
            &target_dir.join("config.json"),
            &anchor,
            &default_config(),
        )
        .unwrap_err();
        assert!(error.contains("seed"), "{error}");
        assert_eq!(std::fs::read_to_string(&anchor).unwrap(), anchor_before);
        // Next launch (fresh context): the blocker is gone and the seed
        // retry publishes the real legacy content — never masked by defaults.
        std::fs::remove_file(root.join("users/a/AppData/Local")).unwrap();
        let retry_ctx = AppContext::for_test();
        assert_eq!(
            seed_account_config(&retry_ctx, &anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            21
        );
        // With the seed landed, a normal save works again.
        let mut config = default_config();
        config["appearance"]["fontSize"] = json!(24);
        save_config_to(
            &retry_ctx,
            &target_dir.join("config.json"),
            &anchor,
            &config,
        )
        .unwrap();
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            24
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn one_legacy_config_seeds_two_accounts_independently() {
        let ctx_a = AppContext::for_test();
        let ctx_b = AppContext::for_test();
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
            seed_account_config(&ctx_a, &anchor_a, &target_a, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            seed_account_config(&ctx_b, &anchor_b, &target_b, Some(&legacy)),
            AccountSeed::Seeded
        );
        // Account A edits and saves; account B and the shared copy stay intact.
        let mut config = read_json(&target_a.join("config.json"));
        config["appearance"]["fontSize"] = json!(32);
        save_config_to(&ctx_a, &target_a.join("config.json"), &anchor_a, &config).unwrap();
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
        let ctx = AppContext::for_test();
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
            seed_account_config(
                &ctx,
                &anchor,
                &target_dir,
                Some(&legacy_dir.join("config.json"))
            ),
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
        let ctx = AppContext::for_test();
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
        let outcome = seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy));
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
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn account_seed_zero_length_target_removal_failure_suppresses_saves() {
        use std::os::windows::fs::OpenOptionsExt;
        let ctx = AppContext::for_test();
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
            seed_account_config(&ctx, &anchor, &target_dir, Some(&legacy)),
            AccountSeed::Failed
        );
        assert!(
            ctx.config.seed_pending.load(Ordering::SeqCst),
            "a failed remnant removal must suppress saves exactly like a failed publish"
        );
        let error = save_config_to(
            &ctx,
            &target_dir.join("config.json"),
            &anchor,
            &default_config(),
        )
        .unwrap_err();
        assert!(error.contains("seed"), "{error}");
        // Next launch (fresh context): the lock is gone, the remnant is
        // still a zero-length placeholder (the suppressed save replaced
        // nothing), and the seed publishes the legacy content over it.
        drop(lock);
        assert_eq!(
            std::fs::read(target_dir.join("config.json")).unwrap(),
            b"",
            "nothing may replace the remnant while suppressed"
        );
        let retry_ctx = AppContext::for_test();
        assert_eq!(
            seed_account_config(&retry_ctx, &anchor, &target_dir, Some(&legacy)),
            AccountSeed::Seeded
        );
        assert_eq!(
            read_json(&target_dir.join("config.json"))["appearance"]["fontSize"],
            21
        );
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
    fn config_pipeline_fails_closed_without_account_dirs() {
        let ctx = AppContext::for_test();
        let root = config_test_dir("no-account-dirs");
        let unavailable: Result<AccountDirs, String> =
            Err("no per-account profile directory is available".into());
        // Load: defaults, and saves suppressed — a later save must not plant
        // those defaults into some shared working directory.
        let config = load_config_with(&ctx, unavailable.clone());
        assert_eq!(config, default_config());
        assert!(
            ctx.config.persist_suppressed.load(Ordering::SeqCst),
            "defaults without an account dir must suppress saves"
        );
        // Save: a loud error, nothing written.
        assert!(save_config_with(&ctx, unavailable.clone(), &config).is_err());
        // Seed: no read or write of any location it cannot attribute to the
        // account — the shared legacy copy is left exactly as it was.
        let legacy = root.join("install/data/config.json");
        write_json(&legacy, &json!({ "appearance": { "fontSize": 21 } }));
        migrate_legacy_config_with(&ctx, unavailable, Some(legacy.clone()));
        assert_eq!(
            read_json(&legacy)["appearance"]["fontSize"],
            21,
            "the legacy shared config must stay untouched"
        );
        assert!(
            !root.join("ZTerm").exists(),
            "no config directory may appear beside the fixtures"
        );
        std::fs::remove_dir_all(root).unwrap();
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
        let ctx = AppContext::for_test();
        let queue = ConfigWriteQueue::spawn("zterm-test-config-raw");
        let dir = config_test_dir("config_queue_read_after_write");
        let primary = dir.join("config.json");
        let anchor = dir.join("anchor.json");
        let primary_w = primary.clone();
        let anchor_w = anchor.clone();
        let ctx_w = Arc::clone(&ctx);
        queue
            .enqueue_detached("delayed-write", move || {
                std::thread::sleep(std::time::Duration::from_millis(25));
                let mut cfg = default_config();
                cfg["shortcuts"] = json!({ "newTab": "Ctrl+Shift+T" });
                save_config_to(&ctx_w, &primary_w, &anchor_w, &cfg)
            })
            .unwrap();

        let primary_r = primary.clone();
        let anchor_r = anchor.clone();
        let ctx_r = Arc::clone(&ctx);
        let loaded = queue
            .run_sync(move || Ok(load_config_from(&ctx_r, &primary_r, &anchor_r)))
            .unwrap();
        assert_eq!(loaded["shortcuts"]["newTab"], json!("Ctrl+Shift+T"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_corrupted_emits_once_per_context_and_isolates_contexts() {
        let sink_a = Arc::new(RecordingEventSink::new());
        let ctx_a = AppContext::new(Arc::clone(&sink_a) as Arc<dyn crate::event_sink::EventSink>);
        let sink_b = Arc::new(RecordingEventSink::new());
        let ctx_b = AppContext::new(Arc::clone(&sink_b) as Arc<dyn crate::event_sink::EventSink>);

        let dir_a = config_test_dir("corrupt-event-a");
        let primary_a = dir_a.join("config.json");
        let anchor_a = dir_a.join("anchor.json");
        std::fs::write(&primary_a, "{broken").unwrap();

        let dir_b = config_test_dir("corrupt-event-b");
        let primary_b = dir_b.join("config.json");
        let anchor_b = dir_b.join("anchor.json");
        std::fs::write(&primary_b, "[1, 2, 3]").unwrap();

        assert_eq!(
            load_config_from(&ctx_a, &primary_a, &anchor_a),
            default_config()
        );
        assert_eq!(
            load_config_from(&ctx_a, &primary_a, &anchor_a),
            default_config()
        );
        assert_eq!(
            sink_a.events(),
            vec![("config-corrupted".to_string(), json!({}))]
        );
        assert!(sink_b.events().is_empty());

        assert_eq!(
            load_config_from(&ctx_b, &primary_b, &anchor_b),
            default_config()
        );
        assert_eq!(
            sink_b.events(),
            vec![("config-corrupted".to_string(), json!({}))]
        );
        assert_eq!(sink_a.events().len(), 1);

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[test]
    fn config_write_error_emits_to_context_sink_on_detached_failure() {
        let sink = Arc::new(RecordingEventSink::new());
        let ctx = AppContext::new(Arc::clone(&sink) as Arc<dyn crate::event_sink::EventSink>);
        let other_sink = Arc::new(RecordingEventSink::new());
        let _other_ctx =
            AppContext::new(Arc::clone(&other_sink) as Arc<dyn crate::event_sink::EventSink>);

        enqueue_config_write_detached(
            &ctx,
            "save-shortcuts",
            true,
            || Err("disk full".to_string()),
        )
        .unwrap();
        enqueue_config_write_detached(&ctx, "save-window-state", false, || {
            Err("ignored".to_string())
        })
        .unwrap();
        drain_config_writes(&ctx);

        assert_eq!(
            sink.events(),
            vec![(
                "config-write-error".to_string(),
                json!({ "operation": "save-shortcuts", "error": "disk full" }),
            )]
        );
        assert!(other_sink.events().is_empty());
    }

    #[test]
    fn config_write_queue_drop_handles_drop_from_worker_without_deadlock() {
        let ctx = AppContext::for_test();
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let (done_tx, done_rx) = std::sync::mpsc::sync_channel::<()>(1);

        let worker_ctx = Arc::clone(&ctx);
        ctx.config
            .queue()
            .enqueue_detached("self-drop", move || {
                let _ = started_tx.send(());
                let _ = release_rx.recv_timeout(std::time::Duration::from_secs(2));
                drop(worker_ctx);
                let _ = done_tx.send(());
                Ok(())
            })
            .unwrap();
        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("worker started");
        // Drop the caller's Arc while the worker holds the last strong ref so
        // ConfigWriteQueue::drop executes on the worker thread itself.
        drop(ctx);
        release_tx.send(()).unwrap();
        done_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("worker dropped final AppContext without self-join deadlock");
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
}
