#[cfg(windows)]
use std::path::PathBuf;

#[cfg(windows)]
use crate::account_dirs::config_test_dir;

// ── Installer ACL contract (static: never run the installer in tests) ──

fn installer_nsh_text() -> String {
    std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), r"\installer.nsh")).unwrap()
}

fn installer_nsi_text() -> String {
    std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), r"\nsis\installer.nsi")).unwrap()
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
    assert!(gate < exists_gate && exists_gate < call_at && call_at < pop_at && pop_at < abort_at);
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
        && body.len().is_multiple_of(2)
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
    let dacl_ok = unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) };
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
        DACL_SECURITY_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, PACL,
        PSECURITY_DESCRIPTOR, READ_CONTROL, WRITE_DAC,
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
    let dacl_ok =
        unsafe { GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted) };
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
        .join("a".repeat(70))
        .join("b".repeat(70))
        .join("c".repeat(70));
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
        eprintln!("[test] elevated token: write/delete denial probes skipped (ACL state asserted)");
    }

    run_icacls(&sub_junc, &["/reset", "/L", "/Q"]);
    run_icacls(&junc_data, &["/reset", "/L", "/Q"]);
    run_icacls(&extended_win32_path(&root), &["/reset", "/T", "/C", "/Q"]);
    std::fs::remove_dir(&sub_junc).unwrap();
    std::fs::remove_dir(&junc_data).unwrap();
    std::fs::remove_dir_all(extended_win32_path(&root)).unwrap();
}
