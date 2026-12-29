//! Crash-safe atomic configuration writes (write unique sibling temp file, fsync, rename).
//!
//! Cross-process guarantees:
//! - Each write creates a unique same-directory sibling temp file using
//!   `OpenOptions::create_new(true)` with a sanitized base name, process ID,
//!   nanosecond timestamp, and process-local monotonic counter. If a candidate
//!   name already exists (for example, a stale leftover from an earlier crashed
//!   run after PID reuse), allocation retries up to a small bound so stale
//!   files never block future saves.
//! - Concurrent writers in the same or different processes never open, truncate,
//!   or interleave bytes in the same temp file.
//! - Bytes are flushed via `sync_all()` and the file handle is closed before
//!   renaming the temp file over `path`, so readers observe either the complete
//!   previous file or a complete new file. Concurrent writes resolve as
//!   last-writer-wins.
//! - An advisory lock file is intentionally not used: `atomic_write_config` is
//!   a whole-file replacement rather than read-modify-write, NTFS serializes
//!   directory-entry replacement, and avoiding a lock file avoids leaving
//!   extra lock artifacts in user configuration directories.
//! - A `Drop` guard removes the temp file on any error or unwind before the
//!   rename commits.

use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_TEMP_BASE_LEN: usize = 128;
const MAX_TEMP_CREATE_ATTEMPTS: u64 = 16;

static NEXT_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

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
    let mut sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.len() > MAX_TEMP_BASE_LEN {
        sanitized.truncate(MAX_TEMP_BASE_LEN);
    }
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
    Ok(base)
}

fn format_temp_file_name(base: &str, pid: u32, nanos: u128, seq: u64) -> String {
    format!("{base}.{pid}-{nanos}-{seq}.tmp")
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
/// Split from save_config for unit testing.
pub(crate) fn atomic_write_config(path: &Path, content: &str) -> io::Result<()> {
    let base = sanitized_temp_base(path)?;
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

    const ENV_TARGET: &str = "ZTERM_ATOMIC_TEST_TARGET";
    const ENV_WRITER_ID: &str = "ZTERM_ATOMIC_TEST_WRITER_ID";
    const ENV_ITERATIONS: &str = "ZTERM_ATOMIC_TEST_ITERATIONS";

    fn build_payload(writer_id: usize, seq: usize, large: bool) -> String {
        let pad_len = if large { 64 * 1024 } else { 16 };
        let pad_char = char::from(b'a' + (writer_id % 26) as u8);
        let pad: String = std::iter::repeat_n(pad_char, pad_len).collect();
        format!(
            r#"{{"writer":{writer_id},"seq":{seq},"large":{large},"pad":"{pad}","len":{pad_len}}}"#
        )
    }

    fn verify_payload(raw: &str) {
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
        assert!(base.len() <= MAX_TEMP_BASE_LEN);
        assert!(sanitized_temp_base(Path::new("..")).is_err());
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
                assert!(name.starts_with("config.json."));
                assert!(name.ends_with(".tmp"));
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
        atomic_write_config(&target, &build_payload(0, 0, false)).unwrap();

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
                while !done.load(Ordering::Relaxed) || reads < 5 {
                    if let Ok(raw) = std::fs::read_to_string(&target) {
                        verify_payload(&raw);
                        reads += 1;
                    }
                }
                reads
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
        done.store(true, Ordering::Relaxed);
        for reader in readers {
            assert!(reader.join().unwrap() > 0);
        }

        verify_payload(&std::fs::read_to_string(&target).unwrap());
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
        atomic_write_config(&target, &build_payload(0, 0, false)).unwrap();

        let exe = std::env::current_exe().unwrap();
        let mut children = Vec::new();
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
            children.push(child);
        }

        let mut reads = 0usize;
        loop {
            if let Ok(raw) = std::fs::read_to_string(&target) {
                verify_payload(&raw);
                reads += 1;
            }
            let mut all_done = true;
            for child in &mut children {
                if child.try_wait().unwrap().is_none() {
                    all_done = false;
                }
            }
            if all_done {
                break;
            }
        }
        for mut child in children {
            assert!(
                child.wait().unwrap().success(),
                "cross-process writer exited with failure"
            );
        }
        assert!(reads > 0);
        verify_payload(&std::fs::read_to_string(&target).unwrap());
        assert!(temp_siblings(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
