//! Crash-safe atomic configuration writes (write sibling temp file, fsync, rename).

/// Atomic config write: write to a temp sibling, then rename it over the
/// target, so a crash mid-write cannot truncate an existing config (rename
/// replaces an existing destination). Any leftover temp file is removed when
/// a step fails. Split from save_config for unit testing.
pub(crate) fn atomic_write_config(path: &std::path::Path, content: &str) -> std::io::Result<()> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_dirs::config_test_dir;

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
}
