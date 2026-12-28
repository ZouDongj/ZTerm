//! Validated native Windows Shell dispatch for opening and selecting local files.

use std::path::{Component, Path, PathBuf, Prefix};

/// Validate and normalize a local filesystem target before handing it to
/// Windows Shell item selection APIs.
///
/// Only explicit local drive-letter rooted paths (`Disk` / `VerbatimDisk` with
/// `RootDir`) are accepted; relative paths, drive-relative paths (`C:foo`),
/// UNC/network shares, Win32 device namespaces (`\\.\...`), `..` traversals,
/// and ASCII control characters are rejected fail-closed.
pub(crate) fn normalize_explorer_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("missing path".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("explorer path contains control characters".to_string());
    }

    let mut components = Path::new(trimmed).components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err("explorer path must start with a local drive root".to_string());
    };
    let drive = match prefix.kind() {
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) if drive.is_ascii_alphabetic() => {
            (drive as char).to_ascii_uppercase()
        }
        _ => return Err("explorer path must use a local drive letter".to_string()),
    };

    if !matches!(components.next(), Some(Component::RootDir)) {
        return Err("explorer path must be rooted".to_string());
    }

    // Reconstruct without any `\\?\` verbatim prefix and using standard Win32
    // backslashes so Shell PIDL resolution (`ILCreateFromPathW`) behaves
    // identically for `/` and `\` callers while rejecting `.` / `..`.
    let mut normalized = PathBuf::from(format!("{drive}:\\"));
    for component in components {
        match component {
            Component::Normal(segment) => {
                // Verbatim (`\\?\C:\...`) disables Path's dot normalization and leaves `/`
                // intact inside a Normal segment; reject embedded separators too alongside `:`
                // (NTFS ADS) so stripping `\\?\` cannot re-enable `/` traversal.
                let lossy = segment.to_string_lossy();
                if lossy == "." || lossy == ".." || lossy.contains([':', '/', '\\']) {
                    return Err(
                        "explorer path cannot contain traversal, separator, or stream segments"
                            .to_string(),
                    );
                }
                normalized.push(segment);
            }
            Component::CurDir | Component::ParentDir => {
                return Err("explorer path cannot contain traversal segments".to_string());
            }
            Component::Prefix(_) | Component::RootDir => {
                return Err("explorer path contains unexpected root prefix".to_string());
            }
        }
    }
    Ok(normalized)
}

/// Validate both the syntax and local filesystem presence of an Explorer target.
pub(crate) fn validate_explorer_target(raw: &str) -> Result<PathBuf, String> {
    let normalized = normalize_explorer_path(raw)?;
    std::fs::symlink_metadata(&normalized).map_err(|err| {
        format!(
            "explorer target '{}' is unavailable: {err}",
            normalized.display()
        )
    })?;
    Ok(normalized)
}

#[cfg(windows)]
fn open_path_via_shell(target: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::UI::Shell::{
        Common::ITEMIDLIST, ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems,
    };
    use windows_core::PCWSTR;

    struct PidlGuard(*mut ITEMIDLIST);
    impl Drop for PidlGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { ILFree(Some(self.0.cast_const())) };
            }
        }
    }

    let wide: Vec<u16> = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    if wide.len() <= 1 {
        return Err("explorer target path cannot be empty".to_string());
    }

    let _com = crate::zterm::ComStaGuard::enter();
    let pidl = unsafe { ILCreateFromPathW(PCWSTR(wide.as_ptr())) };
    if pidl.is_null() {
        return Err(format!(
            "failed to resolve shell item for '{}'",
            target.display()
        ));
    }
    let _pidl_guard = PidlGuard(pidl);
    unsafe { SHOpenFolderAndSelectItems(pidl.cast_const(), None, 0) }
        .map_err(|err| format!("SHOpenFolderAndSelectItems failed: {err}"))
}

#[cfg(not(windows))]
fn open_path_via_shell(_target: &Path) -> Result<(), String> {
    Err("open_in_explorer is only supported on Windows".to_string())
}

/// Validate `raw` and ask Windows Shell to open its parent folder with the
/// target selected without spawning `explorer.exe` via `PATH` lookup.
pub(crate) fn open_path_in_explorer(raw: &str) -> Result<(), String> {
    let target = validate_explorer_target(raw)?;
    open_path_via_shell(&target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_dirs::config_test_dir;

    #[test]
    fn normalize_explorer_path_accepts_local_drive_and_normalizes_slashes() {
        assert_eq!(
            normalize_explorer_path("  c:/Users/dev/file.txt  ").unwrap(),
            PathBuf::from("C:\\Users\\dev\\file.txt")
        );
        assert_eq!(
            normalize_explorer_path(r"\\?\D:\downloads\archive.tar.gz").unwrap(),
            PathBuf::from(r"D:\downloads\archive.tar.gz")
        );
    }

    #[test]
    fn normalize_explorer_path_rejects_relative_unc_device_and_traversal() {
        for bad in [
            "",
            "   ",
            "relative/file.txt",
            r"C:drive-relative.txt",
            r"\\server\share\file.txt",
            r"\\?\UNC\server\share\file.txt",
            r"\\.\PhysicalDrive0",
            r"C:\Users\dev\..\secret.txt",
            r"\\?\C:\Users\dev\..\secret.txt",
            r"\\?\C:\Users\dev/../secret.txt",
            r"\\?\C:\Users\dev/..\secret.txt",
            r"\\?\C:\Users\dev/.\file.txt",
            r"\\?\C:\Users/dev/file.txt",
            r"\\?\C:\Users\dev\.\file.txt",
            r"C:\Users\dev\file.txt:stream",
            "C:\\Users\\dev\nfile.txt",
            "/select,calc.exe",
        ] {
            assert!(
                normalize_explorer_path(bad).is_err(),
                "expected invalid explorer target to fail: {bad:?}"
            );
        }
    }

    #[test]
    fn validate_explorer_target_requires_existing_local_item() {
        let dir = config_test_dir("explorer_policy");
        let existing = dir.join("sample.txt");
        std::fs::write(&existing, b"ok").unwrap();

        let resolved = validate_explorer_target(existing.to_str().unwrap()).unwrap();
        assert!(!resolved.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(std::fs::canonicalize(&resolved).unwrap(), existing);

        let missing = dir.join("missing.txt");
        assert!(validate_explorer_target(missing.to_str().unwrap()).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
