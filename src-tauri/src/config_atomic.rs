//! Crash-safe atomic configuration writes (write unique sibling temp file, fsync, rename).
//!
//! Cross-process guarantees and known limitations:
//! - Each write creates a unique same-directory sibling temp file using
//!   `OpenOptions::create_new(true)` with a sanitized base name (capped to
//!   `MAX_TEMP_BASE_LEN`) plus compact hex PID, nanosecond timestamp, and
//!   process-local monotonic counter. If a candidate name already exists
//!   (for example, a stale leftover after PID reuse), allocation retries up
//!   to `MAX_TEMP_CREATE_ATTEMPTS`.
//! - Concurrent writers in the same or different processes never open, truncate,
//!   or interleave bytes in the same temp file.
//! - Bytes are flushed via `sync_all()` and the file handle is closed before
//!   renaming the temp file over `path`, so readers observe either the complete
//!   previous file or a complete new file.
//! - A `Drop` guard removes the temp file on any error or unwind before the
//!   rename commits.
//! - On the first save per `(directory, base)` per process, a bounded sweep
//!   checks up to `MAX_STALE_SWEEP_ENTRIES` (256) matching temp entries and
//!   removes stale regular-file temp siblings older than `STALE_TEMP_MAX_AGE`
//!   (24 hours) matching generated temp names or the legacy
//!   `with_extension("json.tmp")` name, so leftovers from hard-killed writers
//!   or AV interference do not accumulate configs/secrets on disk.
//! - Known limitation (read-modify-write): while `atomic_write_config` itself
//!   performs a whole-file replacement that prevents truncation and tearing,
//!   higher-level `save_*` callers perform read-modify-write outside this
//!   helper. Two ZTerm processes editing config concurrently resolve as
//!   last-writer-wins and can lose one writer's update. Unlike
//!   `known_hosts.rs` (which coordinates via its own `.lock`), no advisory lock
//!   file is introduced here to avoid extra lock artifacts in config dirs.
//! - Known limitation (rename contention): transient Windows sharing
//!   violations during `rename` are not retried in this helper; they surface
//!   as errors and `Drop` cleans up the uncommitted temp file. Concurrent
//!   readers opening `path` on Windows during an in-flight `rename` can also
//!   briefly observe `ERROR_ACCESS_DENIED` (5, from NTFS delete-pending) or
//!   `ERROR_SHARING_VIOLATION` (32) rather than torn bytes.

use std::collections::HashSet;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_TEMP_BASE_LEN: usize = 64;
const MAX_TEMP_CREATE_ATTEMPTS: u64 = 16;
const STALE_TEMP_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_STALE_SWEEP_ENTRIES: usize = 256;

static NEXT_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
static SWEPT_TARGETS: OnceLock<Mutex<HashSet<(PathBuf, String)>>> = OnceLock::new();

#[derive(Debug)]
struct TempFileGuard {
    path: PathBuf,
    active: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, active: true }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn commit(&mut self) {
        self.active = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn sanitized_temp_base(path: &Path) -> io::Result<String> {
    let raw = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "config path has no file name"))?
        .to_string_lossy();
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = sanitized.trim_matches('.');
    let mut base = if trimmed.is_empty() {
        "config".to_string()
    } else {
        trimmed.to_string()
    };
    let stem = base.split('.').next().unwrap_or("");
    if is_windows_reserved_stem(stem) {
        base.insert(0, '_');
    }
    if base.len() > MAX_TEMP_BASE_LEN {
        base.truncate(MAX_TEMP_BASE_LEN);
        let trimmed_len = base.trim_end_matches('.').len();
        base.truncate(trimmed_len);
    }
    if base.is_empty() {
        base.push_str("config");
    }
    Ok(base)
}

fn format_temp_file_name(base: &str, pid: u32, nanos: u128, seq: u64) -> String {
    format!("{base}.{pid:x}-{nanos:x}-{seq:x}.tmp")
}

fn is_generated_temp_name(name: &str, base: &str) -> bool {
    let Some(rest) = name.strip_prefix(base) else {
        return false;
    };
    let Some(rest) = rest.strip_prefix('.') else {
        return false;
    };
    let Some(stamp) = rest.strip_suffix(".tmp") else {
        return false;
    };
    let mut parts = stamp.split('-');
    let Some(pid) = parts.next() else {
        return false;
    };
    let Some(nanos) = parts.next() else {
        return false;
    };
    let Some(seq) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    [pid, nanos, seq]
        .iter()
        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn sweep_stale_temp_siblings(dir: &Path, base: &str, legacy_path: &Path, max_age: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let legacy_name = legacy_path.file_name();
    let now = SystemTime::now();
    let mut matched_seen = 0usize;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let matches_legacy = legacy_name.is_some_and(|legacy| file_name == legacy);
        let matches_generated = file_name
            .to_str()
            .is_some_and(|name| is_generated_temp_name(name, base));
        if !matches_legacy && !matches_generated {
            continue;
        }
        matched_seen += 1;
        if matched_seen > MAX_STALE_SWEEP_ENTRIES {
            break;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age >= max_age) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn sweep_stale_once_for_target(target: &Path, base: &str) {
    let dir = target
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let key = (dir.to_path_buf(), base.to_string());
    let swept = SWEPT_TARGETS.get_or_init(|| Mutex::new(HashSet::new()));
    let should_sweep = swept
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .insert(key);
    if should_sweep {
        sweep_stale_temp_siblings(
            dir,
            base,
            &target.with_extension("json.tmp"),
            STALE_TEMP_MAX_AGE,
        );
    }
}

fn create_unique_temp_sibling_with<F>(
    target: &Path,
    base: &str,
    pid: u32,
    mut next_stamp: F,
) -> io::Result<(std::fs::File, TempFileGuard)>
where
    F: FnMut() -> (u128, u64),
{
    for _ in 0..MAX_TEMP_CREATE_ATTEMPTS {
        let (nanos, seq) = next_stamp();
        let candidate = target.with_file_name(format_temp_file_name(base, pid, nanos, seq));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((file, TempFileGuard::new(candidate))),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "failed to allocate a unique temporary config file",
    ))
}

fn create_unique_temp_sibling(
    target: &Path,
    base: &str,
) -> io::Result<(std::fs::File, TempFileGuard)> {
    create_unique_temp_sibling_with(target, base, std::process::id(), || {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        (nanos, seq)
    })
}

/// Atomic config write: write to a unique temp sibling, fsync, close, then
/// rename it over the target, so a crash mid-write or a concurrent writer
/// cannot truncate or corrupt an existing config (rename replaces an existing
/// destination). Any leftover temp file is removed when a step fails or unwinds.
/// Concurrent read-modify-write callers remain last-writer-wins.
/// Split from save_config for unit testing.
pub(crate) fn atomic_write_config(path: &Path, content: &str) -> io::Result<()> {
    let base = sanitized_temp_base(path)?;
    sweep_stale_once_for_target(path, &base);
    let (file, mut guard) = create_unique_temp_sibling(path, &base)?;
    // Consume and close `file` inside write_and_sync_temp before either
    // rename or Drop cleanup runs on Windows.
    write_and_sync_temp(file, content)?;
    std::fs::rename(guard.path(), path)?;
    guard.commit();
    Ok(())
}

fn write_and_sync_temp(mut file: std::fs::File, content: &str) -> io::Result<()> {
    file.write_all(content.as_bytes())?;
    // Flush the data pages before the rename: NTFS journals the rename itself
    // but not cached file data, so without sync_all a sudden power loss can
    // resurrect the target at full length with zeroed content.
    file.sync_all()
}

#[cfg(test)]
pub(crate) fn temp_siblings(dir: &Path) -> Vec<String> {
    match std::fs::read_dir(dir) {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect(),
        Err(_) => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_dirs::config_test_dir;
    use std::collections::HashSet;
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::Instant;

    const ENV_TARGET: &str = "ZTERM_ATOMIC_TEST_TARGET";
    const ENV_WRITER_ID: &str = "ZTERM_ATOMIC_TEST_WRITER_ID";
    const ENV_ITERATIONS: &str = "ZTERM_ATOMIC_TEST_ITERATIONS";
    const INITIAL_SENTINEL_WRITER: usize = 999;

    struct ProcessCleanup {
        dir: PathBuf,
        children: Vec<Option<std::process::Child>>,
    }

    impl Drop for ProcessCleanup {
        fn drop(&mut self) {
            for slot in &mut self.children {
                if let Some(mut child) = slot.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn build_payload(writer_id: usize, seq: usize, large: bool) -> String {
        let pad_len = if large { 64 * 1024 } else { 16 };
        let pad_char = char::from(b'a' + (writer_id % 26) as u8);
        let pad: String = std::iter::repeat_n(pad_char, pad_len).collect();
        format!(
            r#"{{"writer":{writer_id},"seq":{seq},"large":{large},"pad":"{pad}","len":{pad_len}}}"#
        )
    }

    fn verify_payload(raw: &str) -> usize {
        let value: serde_json::Value =
            serde_json::from_str(raw).unwrap_or_else(|e| panic!("corrupt JSON ({e}): {raw:.200}"));
        let writer_id = value["writer"].as_u64().expect("writer field") as usize;
        let _seq = value["seq"].as_u64().expect("seq field");
        let large = value["large"].as_bool().expect("large field");
        let pad = value["pad"].as_str().expect("pad field");
        let expected_len = value["len"].as_u64().expect("len field") as usize;
        assert_eq!(expected_len, if large { 64 * 1024 } else { 16 });
        assert_eq!(pad.len(), expected_len, "truncated/mixed pad length");
        let expected_char = char::from(b'a' + (writer_id % 26) as u8);
        assert!(
            pad.chars().all(|c| c == expected_char),
            "mixed writer bytes detected for writer {writer_id}"
        );
        writer_id
    }

    fn is_transient_windows_read_error(err: &io::Error) -> bool {
        // Observed on Windows CI during concurrent rename replacement: opening
        // a path undergoing NTFS replace/delete-pending briefly returns
        // ERROR_ACCESS_DENIED (5) or ERROR_SHARING_VIOLATION (32).
        cfg!(windows) && matches!(err.raw_os_error(), Some(5 | 32))
    }

    fn write_with_mtime(path: &Path, content: &str, mtime: SystemTime) {
        let mut file = std::fs::File::create(path).unwrap();
        file.write_all(content.as_bytes()).unwrap();
        file.set_modified(mtime).unwrap();
    }

    #[cfg(windows)]
    fn set_dir_mtime(path: &Path, mtime: SystemTime) {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0000_0100;
        let dir = std::fs::OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .unwrap();
        dir.set_modified(mtime).unwrap();
    }

    #[cfg(not(windows))]
    fn set_dir_mtime(path: &Path, mtime: SystemTime) {
        std::fs::File::open(path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
    }

    #[test]
    fn sanitized_temp_base_handles_normal_reserved_long_and_invalid_paths() {
        assert_eq!(
            sanitized_temp_base(Path::new("config.json")).unwrap(),
            "config.json"
        );
        assert_eq!(
            sanitized_temp_base(Path::new("dir/known_hosts.json")).unwrap(),
            "known_hosts.json"
        );
        assert_eq!(
            sanitized_temp_base(Path::new("CON.json")).unwrap(),
            "_CON.json"
        );
        assert_eq!(sanitized_temp_base(Path::new("nul")).unwrap(), "_nul");
        assert_eq!(sanitized_temp_base(Path::new("...")).unwrap(), "config");
        let long_name = format!("{}.json", "x".repeat(220));
        let base = sanitized_temp_base(Path::new(&long_name)).unwrap();
        assert_eq!(base.len(), MAX_TEMP_BASE_LEN);
        let long_reserved = format!("CON.{}", "y".repeat(220));
        let reserved_base = sanitized_temp_base(Path::new(&long_reserved)).unwrap();
        assert!(reserved_base.starts_with("_CON."));
        assert_eq!(reserved_base.len(), MAX_TEMP_BASE_LEN);
        assert!(sanitized_temp_base(Path::new("..")).is_err());

        let formatted = format_temp_file_name("config.json", 0x1a2b, 0xdead_beef, 0xf);
        assert_eq!(formatted, "config.json.1a2b-deadbeef-f.tmp");
        assert!(is_generated_temp_name(&formatted, "config.json"));
        assert!(is_generated_temp_name(
            "config.json.1234-1735456789000000000-0.tmp",
            "config.json"
        ));
        assert!(!is_generated_temp_name(
            "config.json.user-note.tmp",
            "config.json"
        ));
        assert!(!is_generated_temp_name("other.tmp", "config.json"));
    }

    #[test]
    fn sweep_stale_temp_siblings_removes_only_old_matching_files() {
        let dir = config_test_dir("atomic-stale-sweep");
        let target = dir.join("config.json");
        let base = sanitized_temp_base(&target).unwrap();
        let legacy = target.with_extension("json.tmp");
        let stale_time = SystemTime::now() - Duration::from_secs(25 * 60 * 60);

        let old_generated = dir.join(format_temp_file_name(&base, 0x123, 0x456, 0x0));
        let old_decimal = dir.join("config.json.1234-56789-2.tmp");
        let fresh_generated = dir.join(format_temp_file_name(&base, 0x123, 0x456, 0x1));
        let old_unrelated = dir.join("unrelated.tmp");
        let old_unrelated_prefixed = dir.join("config.json.backup.tmp");
        let old_dir = dir.join(format_temp_file_name(&base, 0x123, 0x456, 0x2));

        write_with_mtime(&old_generated, "stale-hex", stale_time);
        write_with_mtime(&old_decimal, "stale-dec", stale_time);
        write_with_mtime(&legacy, "stale-legacy", stale_time);
        std::fs::write(&fresh_generated, "in-flight").unwrap();
        write_with_mtime(&old_unrelated, "keep-unrelated", stale_time);
        write_with_mtime(&old_unrelated_prefixed, "keep-backup", stale_time);
        std::fs::create_dir(&old_dir).unwrap();
        set_dir_mtime(&old_dir, stale_time);
        // Add more unrelated files than MAX_STALE_SWEEP_ENTRIES to prove they
        // cannot crowd matching temp files out of the bounded sweep.
        for i in 0..(MAX_STALE_SWEEP_ENTRIES + 4) {
            std::fs::write(dir.join(format!("unrelated-{i:03}.txt")), "").unwrap();
        }

        sweep_stale_temp_siblings(&dir, &base, &legacy, STALE_TEMP_MAX_AGE);

        assert!(!old_generated.exists());
        assert!(!old_decimal.exists());
        assert!(!legacy.exists());
        assert!(fresh_generated.exists());
        assert!(old_unrelated.exists());
        assert!(old_unrelated_prefixed.exists());
        assert!(old_dir.is_dir());
        assert!(
            old_dir.metadata().unwrap().modified().unwrap() <= stale_time + Duration::from_secs(2)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_config_sweeps_stale_siblings_on_first_save() {
        let dir = config_test_dir("atomic-write-triggers-sweep");
        let target = dir.join("config.json");
        let base = sanitized_temp_base(&target).unwrap();
        let legacy = target.with_extension("json.tmp");
        let stale_time = SystemTime::now() - Duration::from_secs(25 * 60 * 60);

        let stale_generated = dir.join(format_temp_file_name(&base, 0xaaa, 0xbbb, 0x0));
        let fresh_generated = dir.join(format_temp_file_name(&base, 0xaaa, 0xbbb, 0x1));
        write_with_mtime(&stale_generated, "stale-gen", stale_time);
        write_with_mtime(&legacy, "stale-legacy", stale_time);
        std::fs::write(&fresh_generated, "in-flight").unwrap();

        atomic_write_config(&target, r#"{ "ok": true }"#).unwrap();

        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            r#"{ "ok": true }"#
        );
        assert!(!stale_generated.exists());
        assert!(!legacy.exists());
        assert!(fresh_generated.exists());

        // Subsequent saves for the same (dir, base) do not re-sweep in-process.
        let later_stale = dir.join(format_temp_file_name(&base, 0xaaa, 0xbbb, 0x2));
        write_with_mtime(&later_stale, "stale-after-first", stale_time);
        atomic_write_config(&target, r#"{ "ok": 2 }"#).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), r#"{ "ok": 2 }"#);
        assert!(later_stale.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_temp_siblings_are_distinct_same_dir_and_cleaned_on_drop() {
        let dir = config_test_dir("atomic-unique-names");
        let target = dir.join("config.json");
        let base = sanitized_temp_base(&target).unwrap();

        let mut seen = HashSet::new();
        {
            let mut guards = Vec::new();
            for _ in 0..8 {
                let (_file, guard) = create_unique_temp_sibling(&target, &base).unwrap();
                assert_eq!(guard.path().parent(), target.parent());
                let name = guard
                    .path()
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                assert!(is_generated_temp_name(&name, &base));
                assert!(
                    seen.insert(guard.path().to_path_buf()),
                    "duplicate temp path"
                );
                guards.push(guard);
            }
            assert_eq!(temp_siblings(&dir).len(), 8);
        }
        assert!(
            temp_siblings(&dir).is_empty(),
            "dropping guards must remove all temp siblings"
        );

        let barrier = Arc::new(Barrier::new(4));
        let shared_names = Arc::new(Mutex::new(HashSet::new()));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let barrier = Arc::clone(&barrier);
            let shared_names = Arc::clone(&shared_names);
            let target = target.clone();
            let base = base.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..25 {
                    let (_file, guard) = create_unique_temp_sibling(&target, &base).unwrap();
                    assert!(
                        shared_names
                            .lock()
                            .unwrap()
                            .insert(guard.path().to_path_buf()),
                        "concurrent temp path collision"
                    );
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(shared_names.lock().unwrap().len(), 100);
        assert!(temp_siblings(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_temp_allocation_retries_past_existing_collision() {
        let dir = config_test_dir("atomic-collision-retry");
        let target = dir.join("config.json");
        let base = sanitized_temp_base(&target).unwrap();
        let pid = std::process::id();
        let colliding = target.with_file_name(format_temp_file_name(&base, pid, 100, 0));
        std::fs::write(&colliding, "stale-leftover").unwrap();

        let stamps = [(100u128, 0u64), (100u128, 1u64)];
        let mut idx = 0;
        let (_file, guard) = create_unique_temp_sibling_with(&target, &base, pid, || {
            let stamp = stamps[idx];
            idx += 1;
            stamp
        })
        .unwrap();
        assert_ne!(guard.path(), colliding.as_path());
        assert_eq!(idx, 2);
        drop(guard);

        assert_eq!(
            std::fs::read_to_string(&colliding).unwrap(),
            "stale-leftover",
            "retry must not delete or overwrite the pre-existing file"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_temp_allocation_fails_after_retry_exhaustion() {
        let dir = config_test_dir("atomic-retry-exhaustion");
        let target = dir.join("config.json");
        let base = sanitized_temp_base(&target).unwrap();
        let pid = std::process::id();
        let colliding = target.with_file_name(format_temp_file_name(&base, pid, 100, 0));
        std::fs::write(&colliding, "occupied").unwrap();

        let mut attempts = 0u64;
        let err = create_unique_temp_sibling_with(&target, &base, pid, || {
            attempts += 1;
            (100, 0)
        })
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(attempts, MAX_TEMP_CREATE_ATTEMPTS);
        assert_eq!(std::fs::read_to_string(&colliding).unwrap(), "occupied");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_config_error_paths_preserve_target_and_leave_no_temp_files() {
        let dir = config_test_dir("atomic-error-paths");

        // Pre-existing legacy config.json.tmp directory must no longer block writes.
        let legacy_blocker = dir.join("config.json.tmp");
        std::fs::create_dir_all(&legacy_blocker).unwrap();
        let target = dir.join("config.json");
        atomic_write_config(&target, r#"{ "appearance": { "fontSize": 14 } }"#).unwrap();
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            r#"{ "appearance": { "fontSize": 14 } }"#
        );
        std::fs::remove_dir_all(&legacy_blocker).unwrap();
        assert!(temp_siblings(&dir).is_empty());

        // Rename failure when target is a directory leaves no temp sibling behind.
        let dir_target = dir.join("dir_target.json");
        std::fs::create_dir(&dir_target).unwrap();
        assert!(atomic_write_config(&dir_target, r#"{ "ok": false }"#).is_err());
        assert!(dir_target.is_dir());
        assert!(temp_siblings(&dir).is_empty());

        // Missing/non-directory parent fails cleanly with no temp sibling.
        let file_parent = dir.join("not_a_dir");
        std::fs::write(&file_parent, "blocker").unwrap();
        assert!(atomic_write_config(&file_parent.join("config.json"), r#"{}"#).is_err());
        assert_eq!(std::fs::read_to_string(&file_parent).unwrap(), "blocker");
        assert!(temp_siblings(&dir).is_empty());

        // Read-only destination on Windows keeps original bytes and leaves no temp file.
        #[cfg(windows)]
        {
            let ro_target = dir.join("readonly.json");
            let original = r#"{ "appearance": { "fontSize": 20 } }"#;
            std::fs::write(&ro_target, original).unwrap();
            let mut perms = std::fs::metadata(&ro_target).unwrap().permissions();
            perms.set_readonly(true);
            std::fs::set_permissions(&ro_target, perms).unwrap();

            let err = atomic_write_config(&ro_target, r#"{ "appearance": { "fontSize": 1 } }"#);

            let mut writable = std::fs::metadata(&ro_target).unwrap().permissions();
            writable.set_readonly(false);
            std::fs::set_permissions(&ro_target, writable).unwrap();

            assert!(err.is_err());
            assert_eq!(std::fs::read_to_string(&ro_target).unwrap(), original);
            assert!(temp_siblings(&dir).is_empty());

            // Once writable again, saves succeed cleanly.
            atomic_write_config(&ro_target, r#"{ "appearance": { "fontSize": 1 } }"#).unwrap();
            assert_eq!(
                std::fs::read_to_string(&ro_target).unwrap(),
                r#"{ "appearance": { "fontSize": 1 } }"#
            );
            assert!(temp_siblings(&dir).is_empty());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_config_concurrent_threads_never_corrupt_target() {
        let dir = config_test_dir("atomic-concurrent-threads");
        let target = dir.join("config.json");
        atomic_write_config(&target, &build_payload(INITIAL_SENTINEL_WRITER, 0, false)).unwrap();

        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let barrier = Arc::new(Barrier::new(6));
        let mut readers = Vec::new();
        for _ in 0..2 {
            let target = target.clone();
            let done = Arc::clone(&done);
            let barrier = Arc::clone(&barrier);
            readers.push(std::thread::spawn(move || {
                barrier.wait();
                let mut reads = 0usize;
                let mut saw_writer = false;
                let mut unexpected_errors = Vec::new();
                let mut transient_errors = 0usize;
                while !done.load(Ordering::Acquire) || reads < 5 {
                    match std::fs::read_to_string(&target) {
                        Ok(raw) => {
                            if verify_payload(&raw) != INITIAL_SENTINEL_WRITER {
                                saw_writer = true;
                            }
                            reads += 1;
                        }
                        Err(err) if is_transient_windows_read_error(&err) => {
                            transient_errors += 1;
                            if transient_errors >= 64 {
                                unexpected_errors.push(format!(
                                    "excessive transient read errors ({transient_errors}): {err:?}"
                                ));
                                break;
                            }
                        }
                        Err(err) => {
                            unexpected_errors.push(format!("{err:?}"));
                            if unexpected_errors.len() >= 5 {
                                break;
                            }
                        }
                    }
                }
                (reads, saw_writer, unexpected_errors)
            }));
        }

        let mut writers = Vec::new();
        for writer_id in 0..4 {
            let target = target.clone();
            let barrier = Arc::clone(&barrier);
            writers.push(std::thread::spawn(move || {
                barrier.wait();
                for seq in 0..40 {
                    let payload = build_payload(writer_id, seq, seq % 2 == 0);
                    atomic_write_config(&target, &payload).unwrap();
                }
            }));
        }

        for writer in writers {
            writer.join().unwrap();
        }
        done.store(true, Ordering::Release);
        for reader in readers {
            let (reads, saw_writer, unexpected_errors) = reader.join().unwrap();
            assert!(
                unexpected_errors.is_empty(),
                "unexpected read errors during concurrent writes: {unexpected_errors:?}"
            );
            assert!(reads > 0);
            assert!(saw_writer, "expected reader to observe a writer payload");
        }

        assert!(verify_payload(&std::fs::read_to_string(&target).unwrap()) < 4);
        assert!(temp_siblings(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_config_cross_process_worker() {
        let Ok(target) = std::env::var(ENV_TARGET) else {
            return;
        };
        let writer_id: usize = std::env::var(ENV_WRITER_ID).unwrap().parse().unwrap();
        let iterations: usize = std::env::var(ENV_ITERATIONS).unwrap().parse().unwrap();
        let target = PathBuf::from(target);
        for seq in 0..iterations {
            let payload = build_payload(writer_id, seq, seq % 2 == 0);
            atomic_write_config(&target, &payload).unwrap();
        }
    }

    #[test]
    fn atomic_write_config_concurrent_processes_never_corrupt_target() {
        let dir = config_test_dir("atomic-concurrent-processes");
        let target = dir.join("config.json");
        atomic_write_config(&target, &build_payload(INITIAL_SENTINEL_WRITER, 0, false)).unwrap();

        let exe = std::env::current_exe().unwrap();
        let mut cleanup = ProcessCleanup {
            dir: dir.clone(),
            children: Vec::new(),
        };
        for writer_id in 0..3 {
            let child = std::process::Command::new(&exe)
                .arg("--exact")
                .arg("config_atomic::tests::atomic_write_config_cross_process_worker")
                .stdout(std::process::Stdio::null())
                .env(ENV_TARGET, &target)
                .env(ENV_WRITER_ID, writer_id.to_string())
                .env(ENV_ITERATIONS, "40")
                .spawn()
                .unwrap();
            cleanup.children.push(Some(child));
        }

        let deadline = Instant::now() + Duration::from_secs(60);
        let mut reads = 0usize;
        let mut unexpected_errors = Vec::new();
        let mut transient_errors = 0usize;
        loop {
            match std::fs::read_to_string(&target) {
                Ok(raw) => {
                    verify_payload(&raw);
                    reads += 1;
                }
                Err(err) if is_transient_windows_read_error(&err) => {
                    transient_errors += 1;
                    assert!(
                        transient_errors < 64,
                        "excessive transient read errors ({transient_errors}): {err:?}"
                    );
                }
                Err(err) => {
                    unexpected_errors.push(format!("{err:?}"));
                }
            }
            let mut all_done = true;
            for child in cleanup.children.iter_mut().flatten() {
                if child.try_wait().unwrap().is_none() {
                    all_done = false;
                }
            }
            if all_done {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "cross-process writers exceeded 60s deadline"
            );
        }
        for slot in &mut cleanup.children {
            let mut child = slot.take().unwrap();
            assert!(
                child.wait().unwrap().success(),
                "cross-process writer exited with failure"
            );
        }
        assert!(
            unexpected_errors.is_empty(),
            "unexpected read errors during cross-process writes: {unexpected_errors:?}"
        );
        assert!(reads > 0);
        let final_writer = verify_payload(&std::fs::read_to_string(&target).unwrap());
        assert!(
            final_writer < 3,
            "final target still holds sentinel payload (worker test may not have run)"
        );
        assert!(temp_siblings(&dir).is_empty());
    }
}
