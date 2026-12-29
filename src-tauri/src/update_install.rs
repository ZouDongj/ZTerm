//! Install scope detection, command-line construction, and Windows installer
//! launch helpers for in-app updates.

/// Installation scope of the currently running ZTerm binary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallScope {
    AllUsers,
    CurrentUser,
}

impl InstallScope {
    /// Explicit NSIS MultiUser command-line switch matching this scope.
    pub const fn nsis_mode_flag(self) -> &'static str {
        match self {
            Self::AllUsers => "/AllUsers",
            Self::CurrentUser => "/CurrentUser",
        }
    }

    /// Human-readable install mode identifier exposed in IPC diagnostics.
    pub const fn mode_name(self) -> &'static str {
        match self {
            Self::AllUsers => "AllUsers",
            Self::CurrentUser => "CurrentUser",
        }
    }
}

/// Resolved installer mode and elevation policy for an in-app update.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UpdateLaunchPlan {
    pub scope: InstallScope,
    pub elevate: bool,
}

/// True when `exe` lives under any of the given Program Files roots. Any
/// install located under Program Files (including per-user installs placed
/// there) requires UAC elevation to update; installs under user-writable
/// directories (e.g. %LOCALAPPDATA%\Programs) and dev builds stay non-elevated.
pub(crate) fn exe_under_any_root(exe: &str, roots: &[String]) -> bool {
    let exe = exe.replace('/', "\\").to_lowercase();
    roots.iter().any(|root| {
        let root = root.replace('/', "\\").to_lowercase();
        let root = root.trim_end_matches('\\');
        !root.is_empty() && exe.starts_with(root) && exe.as_bytes().get(root.len()) == Some(&b'\\')
    })
}

/// Normalize a directory path for comparison: trim whitespace, strip ONE pair
/// of surrounding double quotes (NSIS records InstallLocation with embedded
/// quotes), unify slashes, drop trailing backslashes, and lowercase.
pub(crate) fn normalize_install_dir(dir: &str) -> String {
    let d = dir.trim();
    let d = d
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(d);
    d.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// True when a registry-recorded install location and the running exe's
/// parent directory denote the same directory. Exact directory equality after
/// normalization — a sibling like `ZTerm2` must not match `ZTerm`.
/// Accepted residual risk: an exe launched via an 8.3 short-name or junction
/// spelling won't string-match the NSIS-recorded path (without canonicalizing
/// the path), so a custom-root AllUsers install degrades to the env-roots
/// fallback (causing a non-elevated CurrentUser launch when outside Program
/// Files) and an HKCU install inside Program Files falls back to AllUsers.
pub(crate) fn install_dir_matches(recorded: &str, exe_dir: &str) -> bool {
    let recorded = normalize_install_dir(recorded);
    !recorded.is_empty() && recorded == normalize_install_dir(exe_dir)
}

/// Uninstall subkey written by the NSIS installer under HKLM (per-machine) or
/// HKCU (per-user). The final component must match productName in
/// tauri.conf.json ("ZTerm").
#[cfg(windows)]
pub(crate) const UNINSTALL_SUBKEY: &str =
    "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZTerm";

/// Read the `InstallLocation` value from `root\UNINSTALL_SUBKEY`. Used for both
/// HKLM (per-machine installs, including custom roots like `D:\Program Files`)
/// and HKCU (per-user installs). Returns `None` when the key or value is
/// absent or unreadable.
#[cfg(windows)]
pub(crate) fn read_uninstall_install_location(
    root: winapi::shared::minwindef::HKEY,
) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use winapi::shared::minwindef::{DWORD, HKEY};
    use winapi::um::winnt::{KEY_READ, KEY_WOW64_64KEY, REG_SZ};
    use winapi::um::winreg::{RegCloseKey, RegOpenKeyExW, RegQueryValueExW};
    let wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(Some(0))
            .collect()
    };
    let subkey = wide(UNINSTALL_SUBKEY);
    let value = wide("InstallLocation");
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        // Prefer the explicit 64-bit view so a 32-bit build still sees the
        // real uninstall entry; fall back to the default view if rejected.
        let mut status = RegOpenKeyExW(
            root,
            subkey.as_ptr(),
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &mut key,
        );
        if status != 0 {
            status = RegOpenKeyExW(root, subkey.as_ptr(), 0, KEY_READ, &mut key);
        }
        if status != 0 {
            return None;
        }
        // Two-call sizing: the first query reports the byte count, the second
        // reads into a buffer of exactly that size.
        let mut data_type: DWORD = 0;
        let mut byte_len: DWORD = 0;
        let status = RegQueryValueExW(
            key,
            value.as_ptr(),
            std::ptr::null_mut(),
            &mut data_type,
            std::ptr::null_mut(),
            &mut byte_len,
        );
        if status != 0 || data_type != REG_SZ || byte_len == 0 {
            RegCloseKey(key);
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
        let status = RegQueryValueExW(
            key,
            value.as_ptr(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut u8,
            &mut byte_len,
        );
        RegCloseKey(key);
        if status != 0 {
            return None;
        }
        let s = String::from_utf16_lossy(&buf)
            .trim_end_matches('\0')
            .to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

#[cfg(windows)]
fn read_both_install_locations() -> (Option<String>, Option<String>) {
    use winapi::um::winreg::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    (
        read_uninstall_install_location(HKEY_LOCAL_MACHINE),
        read_uninstall_install_location(HKEY_CURRENT_USER),
    )
}

#[cfg(not(windows))]
fn read_both_install_locations() -> (Option<String>, Option<String>) {
    (None, None)
}

/// Extract the parent directory portion from a Windows or POSIX exe path
/// without relying on host-OS path separator rules in cross-platform tests.
fn exe_parent_dir(exe_path: &str) -> &str {
    match exe_path.rsplit_once(['\\', '/']) {
        Some((dir, _)) => dir,
        None => "",
    }
}

/// Pure classifier deciding whether an executable runs as `AllUsers` or
/// `CurrentUser`:
/// 1. Exact directory match against `hklm_location` -> `AllUsers`.
/// 2. Exact directory match against `hkcu_location` -> `CurrentUser`.
/// 3. Fallback `exe_under_any_root` against Program Files -> `AllUsers`.
/// 4. Otherwise -> `CurrentUser`.
pub fn resolve_install_scope(
    exe_path: &str,
    hklm_location: Option<&str>,
    hkcu_location: Option<&str>,
    program_files_roots: &[String],
) -> InstallScope {
    let exe_dir = exe_parent_dir(exe_path);
    if let Some(recorded) = hklm_location {
        if install_dir_matches(recorded, exe_dir) {
            return InstallScope::AllUsers;
        }
    }
    if let Some(recorded) = hkcu_location {
        if install_dir_matches(recorded, exe_dir) {
            return InstallScope::CurrentUser;
        }
    }
    if exe_under_any_root(exe_path, program_files_roots) {
        InstallScope::AllUsers
    } else {
        InstallScope::CurrentUser
    }
}

/// Pure classifier deciding both the NSIS install scope (`/AllUsers` vs
/// `/CurrentUser`) and whether launching the installer requires UAC
/// elevation. Keeping `elevate` independent ensures a per-user (`HKCU`)
/// installation placed under Program Files still elevates while passing
/// `/CurrentUser`.
pub fn resolve_launch_plan(
    exe_path: &str,
    hklm_location: Option<&str>,
    hkcu_location: Option<&str>,
    program_files_roots: &[String],
) -> UpdateLaunchPlan {
    let scope = resolve_install_scope(exe_path, hklm_location, hkcu_location, program_files_roots);
    let elevate =
        scope == InstallScope::AllUsers || exe_under_any_root(exe_path, program_files_roots);
    UpdateLaunchPlan { scope, elevate }
}

/// Inspect the running process path, HKLM/HKCU uninstall entries, and Program
/// Files roots to determine the active install scope and elevation plan.
pub(crate) fn detect_launch_plan() -> UpdateLaunchPlan {
    let exe = match std::env::current_exe() {
        Ok(p) => p.to_string_lossy().into_owned(),
        Err(_) => {
            return UpdateLaunchPlan {
                scope: InstallScope::CurrentUser,
                elevate: false,
            };
        }
    };
    let (hklm, hkcu) = read_both_install_locations();
    let roots: Vec<String> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .collect();
    resolve_launch_plan(&exe, hklm.as_deref(), hkcu.as_deref(), &roots)
}

/// Build the NSIS installer arguments for a passive self-updating relaunch
/// pinned to `scope`.
pub fn update_installer_args(scope: InstallScope) -> [&'static str; 4] {
    ["/P", "/UPDATE", "/R", scope.nsis_mode_flag()]
}

/// Format the full installer command line displayed in `apply_update` dry-run
/// diagnostics.
pub fn format_update_cmdline(path: &std::path::Path, scope: InstallScope) -> String {
    format!(
        "\"{}\" {}",
        path.display(),
        update_installer_args(scope).join(" ")
    )
}

/// Strip conflicting elevation shims (`RunAsAdmin` / `RunAsHighest`,
/// case-insensitive) and append `RunAsInvoker` to `__COMPAT_LAYER` if not
/// already present (case-insensitive token match). This allows a non-elevated
/// split-token administrator to spawn an NSIS installer built with
/// `RequestExecutionLevel highest` without Win32 error 740 or a UAC prompt.
pub fn with_run_as_invoker_compat(existing: Option<&str>) -> String {
    let mut tokens: Vec<&str> = existing
        .map(|s| {
            s.split_whitespace()
                .filter(|token| {
                    !token.eq_ignore_ascii_case("RunAsAdmin")
                        && !token.eq_ignore_ascii_case("RunAsHighest")
                })
                .collect()
        })
        .unwrap_or_default();
    if !tokens
        .iter()
        .any(|token| token.eq_ignore_ascii_case("RunAsInvoker"))
    {
        tokens.push("RunAsInvoker");
    }
    tokens.join(" ")
}

/// Launch the NSIS installer for a verified update. Launches requiring
/// elevation go through `ShellExecuteExW` with `"runas"` so UAC belongs to the
/// installer, while unprivileged per-user installs spawn non-elevated with
/// `RunAsInvoker` compat and `/CurrentUser`.
pub(crate) fn launch_update_installer(
    path: &std::path::Path,
    plan: UpdateLaunchPlan,
) -> Result<(), String> {
    let args = update_installer_args(plan.scope);
    if plan.elevate {
        launch_elevated(path, &args.join(" "))
    } else {
        let existing_compat = std::env::var("__COMPAT_LAYER").ok();
        let compat = with_run_as_invoker_compat(existing_compat.as_deref());
        std::process::Command::new(path)
            .args(args)
            .env("__COMPAT_LAYER", compat)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("failed to launch installer: {e}"))
    }
}

#[cfg(windows)]
fn launch_elevated(path: &std::path::Path, args: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use winapi::um::shellapi::{ShellExecuteExW, SHELLEXECUTEINFOW};
    use winapi::um::winuser::SW_SHOWNORMAL;
    let _com = crate::zterm::ComStaGuard::enter();
    let wide = |s: &std::ffi::OsStr| -> Vec<u16> { s.encode_wide().chain(Some(0)).collect() };
    let verb = wide(std::ffi::OsStr::new("runas"));
    let file = wide(path.as_os_str());
    let params = wide(std::ffi::OsStr::new(args));
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = params.as_ptr();
    info.nShow = SW_SHOWNORMAL;
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        if code == 1223 {
            // ERROR_CANCELLED: the user declined the UAC prompt. The app keeps
            // running so the update can be retried later.
            return Err("elevation prompt declined".to_string());
        }
        return Err(format!(
            "elevated installer launch failed (win32 error {code})"
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn launch_elevated(_path: &std::path::Path, _args: &str) -> Result<(), String> {
    Err("elevated launch is only supported on Windows".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_scope_properties() {
        assert_eq!(InstallScope::AllUsers.nsis_mode_flag(), "/AllUsers");
        assert_eq!(InstallScope::AllUsers.mode_name(), "AllUsers");

        assert_eq!(InstallScope::CurrentUser.nsis_mode_flag(), "/CurrentUser");
        assert_eq!(InstallScope::CurrentUser.mode_name(), "CurrentUser");
    }

    #[test]
    fn exe_root_match_decides_elevation() {
        let roots = vec![
            "C:\\Program Files".to_string(),
            "C:\\Program Files (x86)".to_string(),
        ];
        // Per-machine install locations (case- and slash-style-insensitive).
        assert!(exe_under_any_root(
            "C:\\Program Files\\ZTerm\\zterm.exe",
            &roots
        ));
        assert!(exe_under_any_root(
            "c:/program files (x86)/zterm/zterm.exe",
            &roots
        ));
        // Sibling prefix must NOT match ("Program Filesish" is a different dir).
        assert!(!exe_under_any_root(
            "C:\\Program Filesish\\zterm.exe",
            &roots
        ));
        // Per-user install and dev-build locations stay on the plain path.
        assert!(!exe_under_any_root(
            "C:\\Users\\me\\AppData\\Local\\Programs\\ZTerm\\zterm.exe",
            &roots
        ));
        assert!(!exe_under_any_root(
            "D:\\Code\\MyTerm\\ZTerm\\target\\release\\zterm.exe",
            &roots
        ));
        // No roots known (env missing) -> never elevate.
        assert!(!exe_under_any_root(
            "C:\\Program Files\\ZTerm\\zterm.exe",
            &[]
        ));
        assert!(!exe_under_any_root(
            "C:\\Program Files\\ZTerm\\zterm.exe",
            &["".to_string()]
        ));
    }

    #[test]
    fn install_dir_match_normalizes_registry_values() {
        // Exact match, and the custom per-machine root from the field report.
        assert!(install_dir_matches(
            "D:\\Program Files\\ZTerm",
            "D:\\Program Files\\ZTerm"
        ));
        // NSIS records InstallLocation with embedded surrounding quotes.
        assert!(install_dir_matches(
            "\"D:\\Program Files\\ZTerm\"",
            "D:\\Program Files\\ZTerm"
        ));
        // Case, slash style, trailing backslash, and surrounding whitespace
        // are all normalized away.
        assert!(install_dir_matches(
            "d:\\PROGRAM FILES\\zterm",
            "D:\\Program Files\\ZTerm"
        ));
        assert!(install_dir_matches(
            "D:/Program Files/ZTerm",
            "D:\\Program Files\\ZTerm"
        ));
        assert!(install_dir_matches(
            "D:\\Program Files\\ZTerm\\",
            "D:\\Program Files\\ZTerm"
        ));
        assert!(install_dir_matches(
            "D:\\Program Files\\ZTerm",
            "\"D:\\Program Files\\ZTerm\\\""
        ));
        assert!(install_dir_matches(
            "  D:\\Program Files\\ZTerm  ",
            "D:\\Program Files\\ZTerm"
        ));
        // Genuine mismatch and the sibling-prefix trap must NOT match.
        assert!(!install_dir_matches(
            "D:\\Program Files\\ZTerm",
            "D:\\Tools\\ZTerm"
        ));
        assert!(!install_dir_matches(
            "D:\\Program Files\\ZTerm2",
            "D:\\Program Files\\ZTerm"
        ));
        assert!(!install_dir_matches(
            "D:\\Program Files\\ZTerm",
            "D:\\Program Files\\ZTerm2"
        ));
        // An empty recorded location carries no information.
        assert!(!install_dir_matches("", "D:\\Program Files\\ZTerm"));
        // Only ONE surrounding quote pair is stripped — a double pair does not
        // match (the failure direction is safe: false negative only).
        assert!(!install_dir_matches(
            "\"\"D:\\Program Files\\ZTerm\"\"",
            "D:\\Program Files\\ZTerm"
        ));
    }

    #[test]
    fn resolve_install_scope_all_permutations() {
        let pf_roots = vec![
            "C:\\Program Files".to_string(),
            "C:\\Program Files (x86)".to_string(),
        ];

        // 1. HKLM-only install running from its recorded directory.
        assert_eq!(
            resolve_install_scope(
                "C:\\Program Files\\ZTerm\\zterm.exe",
                Some("\"C:\\Program Files\\ZTerm\""),
                None,
                &pf_roots
            ),
            InstallScope::AllUsers
        );

        // 2. HKCU-only install running from its recorded directory.
        assert_eq!(
            resolve_install_scope(
                "C:\\Users\\alice\\AppData\\Local\\ZTerm\\zterm.exe",
                None,
                Some("\"C:\\Users\\alice\\AppData\\Local\\ZTerm\""),
                &pf_roots
            ),
            InstallScope::CurrentUser
        );

        // 3. Dual HKLM + HKCU installs: running from HKLM picks AllUsers,
        //    running from HKCU picks CurrentUser.
        let hklm = Some("\"C:\\Program Files\\ZTerm\"");
        let hkcu = Some("\"C:\\Users\\alice\\AppData\\Local\\ZTerm\"");
        assert_eq!(
            resolve_install_scope("C:\\Program Files\\ZTerm\\zterm.exe", hklm, hkcu, &pf_roots),
            InstallScope::AllUsers
        );
        assert_eq!(
            resolve_install_scope(
                "C:\\Users\\alice\\AppData\\Local\\ZTerm\\zterm.exe",
                hklm,
                hkcu,
                &pf_roots
            ),
            InstallScope::CurrentUser
        );

        // 4. Both entries pointing at the same directory: HKLM takes precedence.
        assert_eq!(
            resolve_install_scope(
                "D:\\Shared\\ZTerm\\zterm.exe",
                Some("D:\\Shared\\ZTerm"),
                Some("D:\\Shared\\ZTerm"),
                &pf_roots
            ),
            InstallScope::AllUsers
        );

        // 5. Custom HKLM root outside %ProgramFiles% (e.g. D:\Program Files\ZTerm).
        assert_eq!(
            resolve_install_scope(
                "d:/program files/zterm/zterm.exe",
                Some("\"D:\\Program Files\\ZTerm\\\""),
                hkcu,
                &pf_roots
            ),
            InstallScope::AllUsers
        );

        // 6. Sibling prefix trap: HKLM is D:\Apps\ZTerm, exe is D:\Apps\ZTerm2.
        assert_eq!(
            resolve_install_scope(
                "D:\\Apps\\ZTerm2\\zterm.exe",
                Some("D:\\Apps\\ZTerm"),
                None,
                &pf_roots
            ),
            InstallScope::CurrentUser
        );

        // 7. HKCU wins over Program Files env fallback if HKCU explicitly owns
        //    a directory inside Program Files (HKLM does not match).
        assert_eq!(
            resolve_install_scope(
                "C:\\Program Files\\UserZTerm\\zterm.exe",
                None,
                Some("C:\\Program Files\\UserZTerm"),
                &pf_roots
            ),
            InstallScope::CurrentUser
        );

        // 8. Env-root fallback when no registry entry matches (hand-copied into PF).
        assert_eq!(
            resolve_install_scope("C:\\Program Files\\ZTerm\\zterm.exe", None, None, &pf_roots),
            InstallScope::AllUsers
        );

        // 9. Dev or portable build never matches HKLM/HKCU/PF -> CurrentUser.
        assert_eq!(
            resolve_install_scope(
                "D:\\Code\\MyTerm\\ZTerm\\target\\release\\zterm.exe",
                hklm,
                hkcu,
                &pf_roots
            ),
            InstallScope::CurrentUser
        );
        assert_eq!(
            resolve_install_scope("E:\\Portable\\ZTerm\\zterm.exe", hklm, hkcu, &pf_roots),
            InstallScope::CurrentUser
        );
    }

    #[test]
    fn resolve_launch_plan_decouples_elevation_from_scope() {
        let pf_roots = vec![
            "C:\\Program Files".to_string(),
            "C:\\Program Files (x86)".to_string(),
        ];
        let hklm = Some("\"C:\\Program Files\\ZTerm\"");
        let hkcu = Some("\"C:\\Users\\alice\\AppData\\Local\\ZTerm\"");

        // HKLM-only or dual HKLM match -> AllUsers + elevate.
        assert_eq!(
            resolve_launch_plan("C:\\Program Files\\ZTerm\\zterm.exe", hklm, hkcu, &pf_roots),
            UpdateLaunchPlan {
                scope: InstallScope::AllUsers,
                elevate: true,
            }
        );

        // Custom-root HKLM outside Program Files -> AllUsers + elevate.
        assert_eq!(
            resolve_launch_plan(
                "D:\\Program Files\\ZTerm\\zterm.exe",
                Some("\"D:\\Program Files\\ZTerm\""),
                hkcu,
                &pf_roots
            ),
            UpdateLaunchPlan {
                scope: InstallScope::AllUsers,
                elevate: true,
            }
        );

        // HKCU in per-user AppData -> CurrentUser + non-elevated.
        assert_eq!(
            resolve_launch_plan(
                "C:\\Users\\alice\\AppData\\Local\\ZTerm\\zterm.exe",
                hklm,
                hkcu,
                &pf_roots
            ),
            UpdateLaunchPlan {
                scope: InstallScope::CurrentUser,
                elevate: false,
            }
        );

        // Case 7: HKCU "Just for me" install placed inside Program Files ->
        // preserves CurrentUser mode (/CurrentUser) while still elevating!
        assert_eq!(
            resolve_launch_plan(
                "C:\\Program Files\\UserZTerm\\zterm.exe",
                None,
                Some("C:\\Program Files\\UserZTerm"),
                &pf_roots
            ),
            UpdateLaunchPlan {
                scope: InstallScope::CurrentUser,
                elevate: true,
            }
        );

        // Env-root fallback without registry entries -> AllUsers + elevate.
        assert_eq!(
            resolve_launch_plan("C:\\Program Files\\ZTerm\\zterm.exe", None, None, &pf_roots),
            UpdateLaunchPlan {
                scope: InstallScope::AllUsers,
                elevate: true,
            }
        );

        // Dev/portable build outside PF -> CurrentUser + non-elevated.
        assert_eq!(
            resolve_launch_plan("E:\\Portable\\ZTerm\\zterm.exe", hklm, hkcu, &pf_roots),
            UpdateLaunchPlan {
                scope: InstallScope::CurrentUser,
                elevate: false,
            }
        );
    }

    #[test]
    fn compat_layer_appends_run_as_invoker_cleanly() {
        assert_eq!(with_run_as_invoker_compat(None), "RunAsInvoker");
        assert_eq!(with_run_as_invoker_compat(Some("")), "RunAsInvoker");
        assert_eq!(with_run_as_invoker_compat(Some("   \t ")), "RunAsInvoker");
        assert_eq!(
            with_run_as_invoker_compat(Some("Win8RTM")),
            "Win8RTM RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("  Win8RTM   HighDpiAware  ")),
            "Win8RTM HighDpiAware RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("RunAsInvoker")),
            "RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("Win8RTM RunAsInvoker")),
            "Win8RTM RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("runasinvoker")),
            "runasinvoker"
        );
        // Substring trap: unrelated token containing RunAsInvoker is not a match.
        assert_eq!(
            with_run_as_invoker_compat(Some("CustomRunAsInvoker")),
            "CustomRunAsInvoker RunAsInvoker"
        );
        // Inherited RunAsAdmin / RunAsHighest shims must be stripped (case-insensitive).
        assert_eq!(
            with_run_as_invoker_compat(Some("RunAsAdmin")),
            "RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("RunAsHighest")),
            "RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("Win8RTM runasadmin HighDpiAware RUNASHIGHEST")),
            "Win8RTM HighDpiAware RunAsInvoker"
        );
        assert_eq!(
            with_run_as_invoker_compat(Some("RunAsHighest RunAsInvoker")),
            "RunAsInvoker"
        );
    }

    #[test]
    fn update_installer_args_and_cmdline_include_explicit_scope() {
        assert_eq!(
            update_installer_args(InstallScope::AllUsers),
            ["/P", "/UPDATE", "/R", "/AllUsers"]
        );
        assert_eq!(
            update_installer_args(InstallScope::CurrentUser),
            ["/P", "/UPDATE", "/R", "/CurrentUser"]
        );

        let setup = std::path::Path::new(r"C:\Temp\zterm-update\ZTerm_1.2.6_x64-setup.exe");
        assert_eq!(
            format_update_cmdline(setup, InstallScope::AllUsers),
            "\"C:\\Temp\\zterm-update\\ZTerm_1.2.6_x64-setup.exe\" /P /UPDATE /R /AllUsers"
        );
        assert_eq!(
            format_update_cmdline(setup, InstallScope::CurrentUser),
            "\"C:\\Temp\\zterm-update\\ZTerm_1.2.6_x64-setup.exe\" /P /UPDATE /R /CurrentUser"
        );
    }

    #[test]
    fn lock_probe_sleep_helper() {
        if std::env::var_os("ZTERM_FILE_LOCK_CHILD_HOLD").is_none() {
            return;
        }
        use std::io::{Read, Write};
        let mut out = std::io::stdout();
        let _ = out.write_all(b"READY\n");
        let _ = out.flush();
        let mut buf = [0u8; 16];
        // Block until parent closes stdin write end.
        let _ = std::io::stdin().read(&mut buf);
    }

    #[cfg(windows)]
    fn try_open_for_target_lock_check(path: &std::path::Path) -> Result<(), u32> {
        use std::os::windows::ffi::OsStrExt;
        use winapi::um::fileapi::{CreateFileW, OPEN_EXISTING};
        use winapi::um::handleapi::{CloseHandle, INVALID_HANDLE_VALUE};
        use winapi::um::winnt::{FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, GENERIC_WRITE};

        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
            return Err(err);
        }
        unsafe {
            CloseHandle(handle);
        }
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_lock_sharing_violation_isolated_per_directory() {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        struct ProbeCleanup {
            root: std::path::PathBuf,
            child: Option<std::process::Child>,
        }

        impl Drop for ProbeCleanup {
            fn drop(&mut self) {
                if let Some(mut child) = self.child.take() {
                    drop(child.stdin.take());
                    let _ = child.kill();
                    let _ = child.wait();
                }
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }

        let checkout = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .canonicalize()
            .unwrap();
        let e2e_tmp = checkout.join("artifacts/e2e-tmp");
        std::fs::create_dir_all(&e2e_tmp).unwrap();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = e2e_tmp.join(format!("update-lock-{}-{nonce}", std::process::id()));
        let dir_a = root.join("dir_a");
        let dir_b = root.join("dir_b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let mut guard = ProbeCleanup {
            root: root.clone(),
            child: None,
        };

        let self_exe = std::env::current_exe().unwrap();
        let exe_a = dir_a.join("zterm.exe");
        let exe_b = dir_b.join("zterm.exe");
        std::fs::copy(&self_exe, &exe_a).unwrap();
        std::fs::copy(&self_exe, &exe_b).unwrap();

        guard.child = Some(
            Command::new(&exe_a)
                .args([
                    "--exact",
                    "update_install::tests::lock_probe_sleep_helper",
                    "--nocapture",
                ])
                .env("ZTERM_FILE_LOCK_CHILD_HOLD", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .expect("spawn copied test binary in dir_a"),
        );

        let stdout = guard.child.as_mut().unwrap().stdout.take().unwrap();
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let mut ready = false;
        while reader.read_line(&mut line).expect("read child stdout") > 0 {
            if line.trim().ends_with("READY") {
                ready = true;
                break;
            }
            line.clear();
        }
        assert!(ready, "child exited before reporting READY");

        // While child runs from dir_a, CreateFileW on dir_a hits ERROR_SHARING_VIOLATION (32).
        const ERROR_SHARING_VIOLATION: u32 = 32;
        assert_eq!(
            try_open_for_target_lock_check(&exe_a),
            Err(ERROR_SHARING_VIOLATION)
        );
        // Independent installation in dir_b opens cleanly without lock interference.
        assert_eq!(try_open_for_target_lock_check(&exe_b), Ok(()));

        // Release child by closing stdin write handle and wait for process exit.
        let mut child = guard.child.take().unwrap();
        drop(child.stdin.take());
        let status = child.wait().expect("wait child exit");
        assert!(status.success(), "child exited abnormally: {status}");

        // Once child has exited, dir_a opens cleanly too.
        assert_eq!(try_open_for_target_lock_check(&exe_a), Ok(()));
    }
}
