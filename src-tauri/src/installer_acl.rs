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

#[cfg(windows)]
const SE_FILE_OBJECT: u32 = 1;

#[cfg(windows)]
#[link(name = "advapi32")]
extern "system" {
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string_security_descriptor: *const u16,
        string_sd_revision: winapi::shared::minwindef::DWORD,
        security_descriptor: *mut winapi::um::winnt::PSECURITY_DESCRIPTOR,
        security_descriptor_size: *mut winapi::shared::minwindef::DWORD,
    ) -> winapi::shared::minwindef::BOOL;

    fn ConvertSecurityDescriptorToStringSecurityDescriptorW(
        security_descriptor: winapi::um::winnt::PSECURITY_DESCRIPTOR,
        requested_string_sd_revision: winapi::shared::minwindef::DWORD,
        security_information: winapi::shared::minwindef::DWORD,
        string_security_descriptor: *mut *mut u16,
        string_security_descriptor_len: *mut winapi::shared::minwindef::DWORD,
    ) -> winapi::shared::minwindef::BOOL;

    fn GetSecurityInfo(
        handle: winapi::um::winnt::HANDLE,
        object_type: u32,
        security_info: winapi::shared::minwindef::DWORD,
        ppsid_owner: *mut *mut winapi::ctypes::c_void,
        ppsid_group: *mut *mut winapi::ctypes::c_void,
        pp_dacl: *mut winapi::um::winnt::PACL,
        pp_sacl: *mut winapi::um::winnt::PACL,
        pp_security_descriptor: *mut winapi::um::winnt::PSECURITY_DESCRIPTOR,
    ) -> winapi::shared::minwindef::DWORD;

    fn SetNamedSecurityInfoW(
        p_object_name: *mut u16,
        object_type: u32,
        security_info: winapi::shared::minwindef::DWORD,
        psid_owner: *mut winapi::ctypes::c_void,
        psid_group: *mut winapi::ctypes::c_void,
        p_dacl: winapi::um::winnt::PACL,
        p_sacl: winapi::um::winnt::PACL,
    ) -> winapi::shared::minwindef::DWORD;

    fn SetSecurityInfo(
        handle: winapi::um::winnt::HANDLE,
        object_type: u32,
        security_info: winapi::shared::minwindef::DWORD,
        psid_owner: *mut winapi::ctypes::c_void,
        psid_group: *mut winapi::ctypes::c_void,
        p_dacl: winapi::um::winnt::PACL,
        p_sacl: winapi::um::winnt::PACL,
    ) -> winapi::shared::minwindef::DWORD;
}

#[cfg(windows)]
struct LocalMemGuard(winapi::shared::minwindef::HLOCAL);

#[cfg(windows)]
impl Drop for LocalMemGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                winapi::um::winbase::LocalFree(self.0);
            }
        }
    }
}

#[cfg(windows)]
struct HandleGuard(winapi::um::winnt::HANDLE);

#[cfg(windows)]
impl HandleGuard {
    fn as_raw(&self) -> winapi::um::winnt::HANDLE {
        self.0
    }
}

#[cfg(windows)]
impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != winapi::um::handleapi::INVALID_HANDLE_VALUE {
            unsafe {
                winapi::um::handleapi::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn to_wide_os(s: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
struct OwnedSdWithDacl {
    _guard: LocalMemGuard,
    sd: winapi::um::winnt::PSECURITY_DESCRIPTOR,
    dacl: winapi::um::winnt::PACL,
}

#[cfg(windows)]
impl OwnedSdWithDacl {
    fn sd(&self) -> winapi::um::winnt::PSECURITY_DESCRIPTOR {
        self.sd
    }

    fn dacl(&self) -> winapi::um::winnt::PACL {
        self.dacl
    }
}

#[cfg(windows)]
fn parse_dacl_sddl(sddl: &str) -> Result<OwnedSdWithDacl, u32> {
    use winapi::shared::minwindef::BOOL;
    use winapi::um::securitybaseapi::GetSecurityDescriptorDacl;
    use winapi::um::winnt::{PACL, PSECURITY_DESCRIPTOR};

    let wide = to_wide_os(std::ffi::OsStr::new(sddl));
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
    let guard = LocalMemGuard(sd.cast());
    let mut present: BOOL = 0;
    let mut dacl: PACL = std::ptr::null_mut();
    let mut defaulted: BOOL = 0;
    let dacl_ok = unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) };
    if dacl_ok == 0 || present == 0 || dacl.is_null() {
        Err(1)
    } else {
        Ok(OwnedSdWithDacl {
            _guard: guard,
            sd,
            dacl,
        })
    }
}

#[cfg(windows)]
fn node_sddl_with(node: &std::path::Path, link_only: bool) -> String {
    use winapi::shared::minwindef::DWORD;
    use winapi::um::fileapi::{CreateFileW, OPEN_EXISTING};
    use winapi::um::handleapi::INVALID_HANDLE_VALUE;
    use winapi::um::winbase::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    use winapi::um::winnt::{
        DACL_SECURITY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        PSECURITY_DESCRIPTOR, READ_CONTROL,
    };

    let extended = extended_win32_path(node);
    let wide = to_wide_os(extended.as_os_str());
    let flags = FILE_FLAG_BACKUP_SEMANTICS
        | if link_only {
            FILE_FLAG_OPEN_REPARSE_POINT
        } else {
            0
        };
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            flags,
            std::ptr::null_mut(),
        )
    };
    assert!(
        handle != INVALID_HANDLE_VALUE && !handle.is_null(),
        "CreateFileW failed for {}: {}",
        node.display(),
        std::io::Error::last_os_error()
    );
    let handle = HandleGuard(handle);

    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let status: DWORD = unsafe {
        GetSecurityInfo(
            handle.as_raw(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut sd,
        )
    };
    assert_eq!(
        status,
        0,
        "GetSecurityInfo failed for {}: error {status}",
        node.display()
    );
    assert!(
        !sd.is_null(),
        "GetSecurityInfo returned null security descriptor for {}",
        node.display()
    );
    let _sd_guard = LocalMemGuard(sd.cast());

    let mut str_ptr: *mut u16 = std::ptr::null_mut();
    let ok = unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            sd,
            1,
            DACL_SECURITY_INFORMATION,
            &mut str_ptr,
            std::ptr::null_mut(),
        )
    };
    assert!(
        ok != 0 && !str_ptr.is_null(),
        "ConvertSecurityDescriptorToStringSecurityDescriptorW failed for {}: {}",
        node.display(),
        std::io::Error::last_os_error()
    );
    let _str_guard = LocalMemGuard(str_ptr.cast());

    let mut len = 0usize;
    unsafe {
        while *str_ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16(std::slice::from_raw_parts(str_ptr, len))
            .expect("SDDL string is valid UTF-16")
    }
}

/// Returns the object's DACL in SDDL form via Win32 advapi32.
#[cfg(windows)]
fn node_sddl(node: &std::path::Path) -> String {
    node_sddl_with(node, false)
}

#[cfg(windows)]
fn node_sddl_link(node: &std::path::Path) -> String {
    node_sddl_with(node, true)
}

#[cfg(windows)]
fn set_named_dacl(
    path: &std::path::Path,
    sd: &OwnedSdWithDacl,
    protected: bool,
) -> Result<(), u32> {
    use winapi::um::winnt::{
        DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        UNPROTECTED_DACL_SECURITY_INFORMATION,
    };

    let extended = extended_win32_path(path);
    let mut wide = to_wide_os(extended.as_os_str());
    let info = DACL_SECURITY_INFORMATION
        | if protected {
            PROTECTED_DACL_SECURITY_INFORMATION
        } else {
            UNPROTECTED_DACL_SECURITY_INFORMATION
        };
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide.as_mut_ptr(),
            SE_FILE_OBJECT,
            info,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            sd.dacl(),
            std::ptr::null_mut(),
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(status)
    }
}

#[cfg(windows)]
fn reset_link_dacl(path: &std::path::Path, empty_sd: &OwnedSdWithDacl) {
    use winapi::um::fileapi::{CreateFileW, OPEN_EXISTING};
    use winapi::um::handleapi::INVALID_HANDLE_VALUE;
    use winapi::um::winbase::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    use winapi::um::winnt::{
        DACL_SECURITY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        READ_CONTROL, UNPROTECTED_DACL_SECURITY_INFORMATION, WRITE_DAC,
    };

    let extended = extended_win32_path(path);
    let wide = to_wide_os(extended.as_os_str());
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    assert!(
        handle != INVALID_HANDLE_VALUE && !handle.is_null(),
        "CreateFileW failed for {}: {}",
        path.display(),
        std::io::Error::last_os_error()
    );
    let handle = HandleGuard(handle);
    let status = unsafe {
        SetSecurityInfo(
            handle.as_raw(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            empty_sd.dacl(),
            std::ptr::null_mut(),
        )
    };
    assert_eq!(
        status,
        0,
        "SetSecurityInfo failed for {}: error {status}",
        path.display()
    );
}

#[cfg(windows)]
fn reset_tree_dacl(path: &std::path::Path, empty_sd: &OwnedSdWithDacl) -> Result<(), String> {
    fn walk(
        node: &std::path::Path,
        empty_sd: &OwnedSdWithDacl,
        depth: usize,
    ) -> Result<(), String> {
        use winapi::um::fileapi::{GetFileAttributesW, INVALID_FILE_ATTRIBUTES};
        use winapi::um::winnt::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT};

        if depth > 64 {
            return Err(format!("depth limit exceeded at {}", node.display()));
        }
        let wide = to_wide_os(node.as_os_str());
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(5);
            return Err(format!(
                "GetFileAttributesW failed at {}: {err}",
                node.display()
            ));
        }
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Ok(());
        }
        let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;

        set_named_dacl(node, empty_sd, false)
            .map_err(|err| format!("SetNamedSecurityInfoW failed at {}: {err}", node.display()))?;
        if is_dir {
            let entries = std::fs::read_dir(node)
                .map_err(|e| format!("read_dir failed at {}: {e}", node.display()))?;
            for entry in entries {
                let entry =
                    entry.map_err(|e| format!("dir entry failed at {}: {e}", node.display()))?;
                walk(&entry.path(), empty_sd, depth + 1)?;
            }
        }
        Ok(())
    }

    walk(&extended_win32_path(path), empty_sd, 0)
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
    parse_dacl_sddl(sddl).map(|_| ())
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
    use std::os::windows::ffi::OsStringExt;
    use winapi::um::fileapi::{
        CreateFileW, GetFileInformationByHandle, GetFinalPathNameByHandleW,
        BY_HANDLE_FILE_INFORMATION, OPEN_EXISTING,
    };
    use winapi::um::handleapi::INVALID_HANDLE_VALUE;
    use winapi::um::securitybaseapi::SetKernelObjectSecurity;
    use winapi::um::winbase::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    use winapi::um::winnt::{
        DACL_SECURITY_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        PSECURITY_DESCRIPTOR, READ_CONTROL, WRITE_DAC,
    };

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
        let wide = to_wide_os(path.as_os_str());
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
        let handle = HandleGuard(handle);
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle.as_raw(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(1) as u32);
        }
        let is_reparse = (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        if depth == 0 {
            if is_reparse {
                let sec_ok = unsafe {
                    SetKernelObjectSecurity(handle.as_raw(), DACL_SECURITY_INFORMATION, sd)
                };
                return if sec_ok == 0 {
                    Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32)
                } else {
                    Ok(())
                };
            }
            let final_path = handle_final_path(handle.as_raw())?;
            let prefix = if final_path.ends_with('\\') {
                final_path
            } else {
                format!("{final_path}\\")
            };
            *root_prefix = Some(prefix);
        } else {
            let final_path = handle_final_path(handle.as_raw())?;
            if let Some(prefix) = root_prefix.as_deref() {
                if !final_path
                    .to_ascii_lowercase()
                    .starts_with(&prefix.to_ascii_lowercase())
                {
                    return Ok(());
                }
            }
            if is_reparse {
                let sec_ok = unsafe {
                    SetKernelObjectSecurity(handle.as_raw(), DACL_SECURITY_INFORMATION, sd)
                };
                return if sec_ok == 0 {
                    Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32)
                } else {
                    Ok(())
                };
            }
        }
        let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if !is_dir && info.nNumberOfLinks > 1 {
            return Ok(());
        }
        let sec_ok =
            unsafe { SetKernelObjectSecurity(handle.as_raw(), DACL_SECURITY_INFORMATION, sd) };
        if sec_ok == 0 {
            return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(5) as u32);
        }
        drop(handle);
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

    let parsed = parse_dacl_sddl(sddl)?;
    let mut root_prefix = None;
    restrict_node(&extended_win32_path(root), parsed.sd(), &mut root_prefix, 0)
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
    let parent_sd = parse_dacl_sddl("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;BU)")
        .expect("parent fixture SDDL parses");
    set_named_dacl(&parent, &parent_sd, true).expect("parent fixture ACL applies");
    let data_sd =
        parse_dacl_sddl("D:(A;OICI;0x1301bf;;;S-1-5-11)").expect("data fixture SDDL parses");
    set_named_dacl(&data, &data_sd, false).expect("data fixture ACL applies");
    let config_sd =
        parse_dacl_sddl("D:(A;;0x1301bf;;;S-1-5-32-545)").expect("config fixture SDDL parses");
    set_named_dacl(&data.join("config.json"), &config_sd, false)
        .expect("config fixture ACL applies");
    let nested_sd =
        parse_dacl_sddl("D:(A;;0x1301bf;;;S-1-5-11)").expect("nested fixture SDDL parses");
    set_named_dacl(&data.join("sub").join("nested.json"), &nested_sd, false)
        .expect("nested fixture ACL applies");
    let before = node_sddl(&data);
    assert!(
        before.contains("0x1301bf") && before.contains("ID"),
        "fixture must reproduce the inherited Modify state: {before}"
    );
    let outside_dir_before = node_sddl(&outside);
    let outside_file_before = node_sddl(&outside.join("outside.txt"));
    let ext_hardlink_before = node_sddl(&ext_hardlink);

    restrict_legacy_data_tree_win32(&data, &active_sddl).expect("ACL restriction succeeds");

    for node in [
        data.clone(),
        data.join("config.json"),
        data.join("sub"),
        data.join("sub").join("nested.json"),
        extended_win32_path(&long_dir),
        extended_win32_path(&long_file),
    ] {
        let sddl = node_sddl(&node);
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
            !sddl.contains("S-1-5-11") && !sddl.contains(";;;AU)"),
            "no Authenticated Users ACE allowed: {sddl}"
        );
        assert!(
            !sddl.contains("ID;") && !sddl.contains("(I;"),
            "no inherited ACEs: {sddl}"
        );
    }

    // Reparse point object itself is locked while target tree and hardlink external inode are untouched.
    let sub_junc_sddl = node_sddl_link(&sub_junc);
    assert!(
        sub_junc_sddl.starts_with("D:P") && sub_junc_sddl.contains("(A;;0x1200a9;;;BU)"),
        "junction object itself must be locked: {sub_junc_sddl}"
    );
    assert_eq!(node_sddl(&outside), outside_dir_before);
    assert_eq!(node_sddl(&outside.join("outside.txt")), outside_file_before);
    assert_eq!(node_sddl(&ext_hardlink), ext_hardlink_before);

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
    let outside_root_before = node_sddl(&outside_root);
    let root_file_before = node_sddl(&outside_root.join("root_file.txt"));
    restrict_legacy_data_tree_win32(&junc_data, &active_sddl)
        .expect("root junction restriction succeeds without descending");
    assert_eq!(node_sddl(&outside_root), outside_root_before);
    assert_eq!(
        node_sddl(&outside_root.join("root_file.txt")),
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

    let empty_sd = parse_dacl_sddl("D:").expect("empty unprotected DACL SDDL parses");
    reset_tree_dacl(&root, &empty_sd).expect("teardown ACL reset succeeds");
    reset_link_dacl(&sub_junc, &empty_sd);
    reset_link_dacl(&junc_data, &empty_sd);
    std::fs::remove_dir(&sub_junc).unwrap();
    std::fs::remove_dir(&junc_data).unwrap();
    std::fs::remove_dir_all(extended_win32_path(&root)).unwrap();
}
