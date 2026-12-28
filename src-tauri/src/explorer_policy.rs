//! Validated native Windows Shell dispatch for opening and selecting local files.

use std::path::{Component, Path, PathBuf, Prefix};

fn is_invalid_explorer_segment(segment: &str) -> bool {
    segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.chars().any(char::is_control)
        || segment.contains([':', '/', '\\', '?'])
}

/// Validate and normalize a local drive or standard UNC target before handing
/// it to Windows Shell item selection APIs.
///
/// Accepted forms:
/// - Explicit local drive-letter rooted paths (`C:\...`, `C:/...`, `\\?\C:\...`)
/// - Standard UNC network/WSL shares (`\\server\share\...`, `//server/share/...`,
///   `\\?\UNC\server\share\...`)
///
/// Non-verbatim `.` segments are collapsed by `Path::components()`, whereas
/// verbatim `\\?\` `.` segments, all `..` traversal segments, relative and
/// drive-relative paths (`C:foo`), Win32 device namespaces (`\\.\...`), raw
/// `\\?\` prefixes, embedded separators, control characters, and NTFS ADS `:`
/// segments are rejected fail-closed.
pub(crate) fn normalize_explorer_path(raw: &str) -> Result<PathBuf, String> {
    if raw.chars().any(char::is_control) {
        return Err("explorer path contains control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("missing path".to_string());
    }

    let mut components = Path::new(trimmed).components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err("explorer path must start with a local drive or UNC root".to_string());
    };
    let mut normalized = match prefix.kind() {
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) if drive.is_ascii_alphabetic() => {
            if !matches!(components.next(), Some(Component::RootDir)) {
                return Err("explorer path must be rooted".to_string());
            }
            let drive = (drive as char).to_ascii_uppercase();
            PathBuf::from(format!("{drive}:\\"))
        }
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
            let server_str = server.to_string_lossy();
            let share_str = share.to_string_lossy();
            if is_invalid_explorer_segment(&server_str) || is_invalid_explorer_segment(&share_str) {
                return Err("explorer UNC root contains invalid server or share".to_string());
            }
            if !matches!(components.next(), Some(Component::RootDir)) {
                return Err("explorer UNC path must be rooted".to_string());
            }
            // Strip any `\\?\UNC\` verbatim prefix so `ILCreateFromPathW` sees a
            // standard UNC path (`\\server\share\...`).
            PathBuf::from(format!(r"\\{server_str}\{share_str}\"))
        }
        _ => {
            return Err(
                "explorer path must use a local drive letter or standard UNC share".to_string(),
            );
        }
    };

    for component in components {
        match component {
            Component::Normal(segment) => {
                let lossy = segment.to_string_lossy();
                if is_invalid_explorer_segment(&lossy) {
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
fn run_on_sta_thread<T, F>(op: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    match crate::zterm::ComStaGuard::try_enter() {
        Ok(_com) => op(),
        Err(hr) if hr == windows::Win32::Foundation::RPC_E_CHANGED_MODE => {
            // Tokio's blocking pool reuses worker threads; if another component
            // already bound this thread to MTA, dispatch Shell COM work on a
            // short-lived dedicated STA thread instead of calling into MTA.
            std::thread::spawn(move || {
                let _com = crate::zterm::ComStaGuard::try_enter()
                    .map_err(|err| format!("COM STA fallback initialization failed: {err}"))?;
                op()
            })
            .join()
            .map_err(|_| "COM STA fallback thread panicked".to_string())?
        }
        Err(hr) => Err(format!("COM STA initialization failed: {hr}")),
    }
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
    let display_path = target.display().to_string();

    run_on_sta_thread(move || {
        let pidl = unsafe { ILCreateFromPathW(PCWSTR(wide.as_ptr())) };
        if pidl.is_null() {
            return Err(format!("failed to resolve shell item for '{display_path}'"));
        }
        let _pidl_guard = PidlGuard(pidl);
        unsafe { SHOpenFolderAndSelectItems(pidl.cast_const(), None, 0) }
            .map_err(|err| format!("SHOpenFolderAndSelectItems failed: {err}"))
    })
}

#[cfg(not(windows))]
fn open_path_via_shell(_target: &Path) -> Result<(), String> {
    Err("open_in_explorer is only supported on Windows".to_string())
}

/// Testable dispatch core: validation and existence checks always precede
/// Shell dispatch so rejected or missing targets never invoke `dispatch`.
pub(crate) fn open_path_in_explorer_with(
    raw: &str,
    dispatch: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let target = validate_explorer_target(raw)?;
    dispatch(&target)
}

/// Validate `raw` and ask Windows Shell to open its parent folder with the
/// target selected without spawning `explorer.exe` via `PATH` lookup.
pub(crate) fn open_path_in_explorer(raw: &str) -> Result<(), String> {
    open_path_in_explorer_with(raw, open_path_via_shell)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_dirs::config_test_dir;

    #[test]
    fn normalize_explorer_path_accepts_local_drive_and_unc_targets() {
        assert_eq!(
            normalize_explorer_path("  c:/Users/dev/file.txt  ").unwrap(),
            PathBuf::from("C:\\Users\\dev\\file.txt")
        );
        assert_eq!(
            normalize_explorer_path(r"\\?\D:\downloads\archive.tar.gz").unwrap(),
            PathBuf::from(r"D:\downloads\archive.tar.gz")
        );
        assert_eq!(
            normalize_explorer_path(r"\\wsl.localhost\Ubuntu\home\dev\file.txt").unwrap(),
            PathBuf::from(r"\\wsl.localhost\Ubuntu\home\dev\file.txt")
        );
        assert_eq!(
            normalize_explorer_path("//nas/share/dir/a.log").unwrap(),
            PathBuf::from(r"\\nas\share\dir\a.log")
        );
        assert_eq!(
            normalize_explorer_path(r"\\?\UNC\nas\share\a.txt").unwrap(),
            PathBuf::from(r"\\nas\share\a.txt")
        );
    }

    #[test]
    fn normalize_explorer_path_rejects_relative_device_bad_unc_and_traversal() {
        for bad in [
            "",
            "   ",
            "relative/file.txt",
            r"C:drive-relative.txt",
            r"\\.\PhysicalDrive0",
            r"\\.\C:\Users\dev\file.txt",
            r"\\?\Volume{1234}\file.txt",
            r"//?/Volume{1234}/file.txt",
            r"\\?\UNC\?\Volume{1234}\file.txt",
            r"//?/GLOBALROOT/Device/HarddiskVolume1/file.txt",
            r"\\server\..\a.txt",
            r"\\server\.\a.txt",
            r"\\server\share:ads\a.txt",
            r"\\?\UNC\server\share\a/..\b.txt",
            r"\\?\UNC\server\share\a\..\b.txt",
            r"C:\Users\dev\..\secret.txt",
            r"\\?\C:\Users\dev\..\secret.txt",
            r"\\?\C:\Users\dev/../secret.txt",
            r"\\?\C:\Users\dev/..\secret.txt",
            r"\\?\C:\Users\dev/.\file.txt",
            r"\\?\C:\Users/dev/file.txt",
            r"\\?\C:\Users\dev\.\file.txt",
            r"C:\Users\dev\file.txt:stream",
            "C:\\Users\\dev\nfile.txt",
            "C:\\Users\\dev\\file.txt\n",
            "\r\nC:\\Users\\dev\\file.txt",
            "/select,calc.exe",
        ] {
            assert!(
                normalize_explorer_path(bad).is_err(),
                "expected invalid explorer target to fail: {bad:?}"
            );
        }
    }

    #[test]
    fn validate_explorer_target_and_dispatch_gate_never_run_on_invalid_or_missing() {
        let dir = config_test_dir("explorer_policy");
        let existing = dir.join("sample.txt");
        std::fs::write(&existing, b"ok").unwrap();

        let resolved = validate_explorer_target(existing.to_str().unwrap()).unwrap();
        assert!(!resolved.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(std::fs::canonicalize(&resolved).unwrap(), existing);

        let mut dispatch_calls = 0usize;
        let mut dispatched_target = None;
        open_path_in_explorer_with(existing.to_str().unwrap(), |target| {
            dispatch_calls += 1;
            dispatched_target = Some(target.to_path_buf());
            Ok(())
        })
        .unwrap();
        assert_eq!(dispatch_calls, 1);
        assert_eq!(dispatched_target.as_ref(), Some(&resolved));

        let missing = dir.join("missing.txt");
        for rejected in [
            missing.to_str().unwrap(),
            r"\\.\PhysicalDrive0",
            r"C:\Users\dev\..\secret.txt",
            "",
        ] {
            let mut blocked_calls = 0usize;
            let err = open_path_in_explorer_with(rejected, |_| {
                blocked_calls += 1;
                Ok(())
            })
            .unwrap_err();
            assert!(!err.is_empty());
            assert_eq!(
                blocked_calls, 0,
                "rejected target must never invoke dispatcher: {rejected:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn run_on_sta_thread_falls_back_from_mta_thread() {
        use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

        struct ComMtaGuard {
            should_uninit: bool,
        }
        impl Drop for ComMtaGuard {
            fn drop(&mut self) {
                if self.should_uninit {
                    unsafe { CoUninitialize() };
                }
            }
        }

        // Fresh uninitialized thread runs inline without spawning.
        std::thread::spawn(|| {
            let caller = std::thread::current().id();
            let executed_on = run_on_sta_thread(|| Ok(std::thread::current().id())).unwrap();
            assert_eq!(executed_on, caller);
        })
        .join()
        .unwrap();

        // Thread bound to MTA encounters RPC_E_CHANGED_MODE and falls back to a dedicated STA thread.
        std::thread::spawn(|| {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            assert!(hr.is_ok(), "expected MTA init on fresh thread, got {hr}");
            let _mta = ComMtaGuard {
                should_uninit: true,
            };
            let mta_thread = std::thread::current().id();
            let sta_thread = run_on_sta_thread(|| Ok(std::thread::current().id())).unwrap();
            assert_ne!(sta_thread, mta_thread);
        })
        .join()
        .unwrap();
    }
}
