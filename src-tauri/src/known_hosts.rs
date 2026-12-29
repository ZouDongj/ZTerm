//! SSH host-key verification and TOFU persistence (fail-closed per account).

use std::path::PathBuf;

use parking_lot::Mutex;
use serde_json::{json, Value};

use crate::account_dirs::account_dirs_from;
use crate::config_atomic::atomic_write_config;

static KNOWN_HOSTS_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// The user's decision on a host key change (parity with the Electron version's pendingHostKeyDecisions)
pub struct HostKeyDecision {
    pub accept: bool,
    pub trust: bool,
}

// ── Known hosts (TOFU: Trust On First Use) ──
// Parity with the Electron version's known-hosts.js: %APPDATA%/ZTerm/known_hosts.json
// Format: { "host:port": { "algorithm": "ssh-ed25519", "fingerprint": "SHA256:..." } }

pub(crate) fn known_hosts_path() -> Result<PathBuf, String> {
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

fn ensure_known_hosts_dir(path: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("create known_hosts directory {}: {e}", parent.display()))?;
        }
    }
    Ok(())
}

fn save_known_hosts_at(path: &std::path::Path, hosts: &Value) -> Result<(), String> {
    if !hosts.is_object() {
        return Err(format!(
            "refusing to save non-object known_hosts {}",
            path.display()
        ));
    }
    ensure_known_hosts_dir(path)?;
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

/// Sibling lock file path used to serialize `known_hosts.json` updates across
/// multiple ZTerm processes without blocking atomic temp-file replacement.
fn known_hosts_lock_path(path: &std::path::Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

struct KnownHostsFileLock(std::fs::File);

impl Drop for KnownHostsFileLock {
    fn drop(&mut self) {
        // Release LockFileEx before closing the handle to shrink brief
        // WouldBlock overlap across processes.
        let _ = self.0.unlock();
    }
}

const KNOWN_HOSTS_LOCK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const KNOWN_HOSTS_LOCK_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(20);

fn lock_known_hosts_file_until(
    file: &std::fs::File,
    lock_path: &std::path::Path,
    deadline: std::time::Instant,
) -> Result<(), String> {
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(()),
            Err(std::fs::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    // Avoid "timeout"/"timed out" phrasing so host-key checks do
                    // not match transient SSH handshake auto-retry patterns.
                    return Err(format!(
                        "known_hosts lock {} busy (held by another process)",
                        lock_path.display()
                    ));
                }
                std::thread::sleep(KNOWN_HOSTS_LOCK_POLL_INTERVAL);
            }
            Err(std::fs::TryLockError::Error(e)) => {
                return Err(format!(
                    "lock known_hosts lock {}: {e}",
                    lock_path.display()
                ));
            }
        }
    }
}

/// Acquire the OS exclusive lock on the sibling `.lock` file up to `deadline`.
/// Callers must hold `KNOWN_HOSTS_WRITE_LOCK` first so in-process and
/// cross-process locking share a single acquisition order. The 0-byte `.lock`
/// file is intentionally left on disk and never unlinked so concurrent
/// processes cannot lock different inodes.
fn acquire_known_hosts_file_lock_until(
    path: &std::path::Path,
    deadline: std::time::Instant,
) -> Result<KnownHostsFileLock, String> {
    ensure_known_hosts_dir(path)?;
    let lock_path = known_hosts_lock_path(path);
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("open known_hosts lock {}: {e}", lock_path.display()))?;
    lock_known_hosts_file_until(&file, &lock_path, deadline)?;
    Ok(KnownHostsFileLock(file))
}

#[cfg(test)]
fn acquire_known_hosts_file_lock(path: &std::path::Path) -> Result<KnownHostsFileLock, String> {
    acquire_known_hosts_file_lock_until(path, std::time::Instant::now() + KNOWN_HOSTS_LOCK_TIMEOUT)
}

fn with_known_hosts_locked_until<T, F>(
    path: &std::path::Path,
    deadline: std::time::Instant,
    op: F,
) -> Result<T, String>
where
    F: FnOnce(&mut Value) -> Result<T, String>,
{
    let Some(_guard) = KNOWN_HOSTS_WRITE_LOCK.try_lock_until(deadline) else {
        let lock_path = known_hosts_lock_path(path);
        return Err(format!(
            "known_hosts lock {} busy (held in-process)",
            lock_path.display()
        ));
    };
    let _file_lock = acquire_known_hosts_file_lock_until(path, deadline)?;
    let mut hosts = load_known_hosts_at(path)?;
    op(&mut hosts)
}

fn with_known_hosts_locked<T, F>(path: &std::path::Path, op: F) -> Result<T, String>
where
    F: FnOnce(&mut Value) -> Result<T, String>,
{
    let deadline = std::time::Instant::now() + KNOWN_HOSTS_LOCK_TIMEOUT;
    with_known_hosts_locked_until(path, deadline, op)
}

/// Atomically check a host key and persist it on genuine first use (TOFU)
/// under a single `KNOWN_HOSTS_WRITE_LOCK` + sibling OS file lock critical
/// section on the blocking pool. Eliminates the check-then-act window where
/// concurrent first-use connects to the same `host:port` (within one process
/// or across processes) could overwrite each other's fingerprint without
/// triggering a mismatch prompt, and avoids reading the file twice on first
/// connect. Existing differing keys are never overwritten; any IO,
/// parse, non-object-root, or save failure fails closed without wiping disk.
async fn known_hosts_check_or_tofu_at(
    path: PathBuf,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> Result<HostKeyTofuOutcome, String> {
    tokio::task::spawn_blocking(move || {
        with_known_hosts_locked(&path, |hosts| {
            let id = format!("{}:{}", host, port);
            match check_known_host_entry(hosts.get(&id), &fingerprint) {
                HostKeyStatus::Known => Ok(HostKeyTofuOutcome::Accepted),
                HostKeyStatus::Unknown => {
                    insert_and_save_known_host(&path, hosts, id, algorithm, fingerprint)?;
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
    })
    .await
    .map_err(|e| format!("known_hosts check task failed: {e}"))?
}

/// Serialize load-modify-save so concurrent trusts (in-process or across
/// processes) cannot overwrite each other's records, and run it on the blocking
/// pool: both this write and the check read touch APPDATA from an async task,
/// and a slow or AV-scanned read must not park a runtime worker (and every
/// other session's I/O behind it). Reloads fail-closed via
/// `load_known_hosts_at` so an unreadable or corrupt file is never wiped, and
/// propagates all save errors.
async fn known_hosts_trust_at(
    path: PathBuf,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        with_known_hosts_locked(&path, |hosts| {
            let id = format!("{}:{}", host, port);
            insert_and_save_known_host(&path, hosts, id, algorithm, fingerprint)
        })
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
pub(crate) async fn verify_server_host_key<F, Fut>(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_dirs::config_test_dir;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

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
            crate::config_atomic::temp_siblings(&dir).is_empty(),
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
            // Windows-only: clears the read-only attribute; no Unix mode bits exist.
            #[allow(clippy::permissions_set_readonly_false)]
            writable.set_readonly(false);
            std::fs::set_permissions(&ro_path, writable).unwrap();

            let ro_err = ro_res.unwrap_err();
            assert!(
                ro_err.contains("write known_hosts"),
                "expected write error on read-only target, got {ro_err}"
            );
            assert_eq!(std::fs::read_to_string(&ro_path).unwrap(), original);
            assert!(crate::config_atomic::temp_siblings(&dir).is_empty());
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
    fn known_hosts_file_lock_blocks_concurrent_handle_until_dropped() {
        let dir = config_test_dir("known_hosts_os_file_lock");
        let path = dir.join("known_hosts.json");
        let lock_path = known_hosts_lock_path(&path);

        // Hold only the OS sibling file lock (without KNOWN_HOSTS_WRITE_LOCK)
        // to simulate another ZTerm process updating known_hosts.json.
        let external_lock = acquire_known_hosts_file_lock(&path).unwrap();
        let contender = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        assert!(matches!(
            contender.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        drop(contender);

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let path_for_task = path.clone();
        let tofu_task = runtime.spawn(async move {
            let _ = started_tx.send(());
            known_hosts_check_or_tofu_at(
                path_for_task,
                "crossproc.test".to_string(),
                22,
                "ssh-ed25519".to_string(),
                "SHA256:locked".to_string(),
            )
            .await
        });
        started_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("TOFU task started");
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            !tofu_task.is_finished(),
            "TOFU write must wait while an external OS file lock is held"
        );
        assert!(
            !path.exists(),
            "known_hosts.json must not be created while external lock is held"
        );

        drop(external_lock);
        let outcome = runtime.block_on(tofu_task).unwrap().unwrap();
        assert!(matches!(outcome, HostKeyTofuOutcome::Accepted));
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["crossproc.test:22"]["fingerprint"], "SHA256:locked");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn known_hosts_file_lock_returns_non_retryable_busy_error_when_held() {
        let dir = config_test_dir("known_hosts_lock_busy");
        let path = dir.join("known_hosts.json");
        let lock_path = known_hosts_lock_path(&path);
        let holder = acquire_known_hosts_file_lock(&path).unwrap();

        let contender = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        let err = lock_known_hosts_file_until(
            &contender,
            &lock_path,
            std::time::Instant::now() + std::time::Duration::from_millis(120),
        )
        .unwrap_err();
        let lower = err.to_ascii_lowercase();
        assert!(
            lower.contains("busy"),
            "busy error should identify contention: {err}"
        );
        assert!(
            !lower.contains("timeout") && !lower.contains("timed out"),
            "lock contention error must not match transient handshake retry text: {err}"
        );

        drop(contender);
        drop(holder);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn known_hosts_in_process_lock_respects_shared_deadline_and_returns_busy() {
        let dir = config_test_dir("known_hosts_inproc_busy");
        let path = dir.join("known_hosts.json");
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || {
            let _guard = KNOWN_HOSTS_WRITE_LOCK.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv_timeout(std::time::Duration::from_secs(5));
        });
        locked_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("holder thread acquired KNOWN_HOSTS_WRITE_LOCK");

        let start = std::time::Instant::now();
        let err = with_known_hosts_locked_until(
            &path,
            start + std::time::Duration::from_millis(80),
            |_| Ok(()),
        )
        .unwrap_err();
        let lower = err.to_ascii_lowercase();
        assert!(
            lower.contains("busy"),
            "in-process contention should report busy: {err}"
        );
        assert!(
            !lower.contains("timeout") && !lower.contains("timed out"),
            "in-process contention error must not match retry patterns: {err}"
        );
        assert!(
            start.elapsed() < std::time::Duration::from_secs(2),
            "bounded wait should fail quickly"
        );

        let _ = release_tx.send(());
        holder.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
