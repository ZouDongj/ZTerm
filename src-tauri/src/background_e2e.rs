//! Explicit, fail-closed background mode for the owned E2E executable only.
//! Normal launches do not install a guard or change their window behavior.

use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    OnceLock,
};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const STARTUP_LIMIT: Duration = Duration::from_secs(25);
const LEASE_LIMIT: Duration = Duration::from_secs(5);
const RUN_LIMIT: Duration = Duration::from_secs(3600);
const FAILURE_EXIT_LIMIT: Duration = Duration::from_secs(2);
const STATUS_RENAME_RETRY_LIMIT: Duration = Duration::from_millis(100);
#[cfg(windows)]
const HIDDEN_DESKTOP_MONITOR_CADENCE: Duration = Duration::from_millis(200);
const CLOCK_DOMAIN: &str = "windows-boot-ms";
const PROTOCOL_MARKER: &str = "ZTERM_E2E_BACKGROUND_PROTOCOL_V1_WINDOWS_BOOT_MS";
const HIDDEN_DESKTOP_PROTOCOL_MARKER: &str = "ZTERM_E2E_HIDDEN_DESKTOP_PROTOCOL_V1_WIN32";
const HIDDEN_DESKTOP_PREFIX: &str = "ZTermE2E_";

fn background_now() -> u64 {
    #[cfg(windows)]
    unsafe {
        windows::Win32::System::SystemInformation::GetTickCount64()
    }
    #[cfg(not(windows))]
    {
        0
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPolicy {
    token: String,
    mode: Option<String>,
    target_desktop_id: Option<String>,
    desktop_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum PolicyMode {
    HiddenDesktop { desktop_name: String },
    VirtualDesktop { target_desktop_id: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Policy {
    token: String,
    mode: PolicyMode,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Hidden,
    Registered,
    Placed,
    Showing,
    Shown,
    Failed,
}

struct Runtime {
    policy: Policy,
    root: PathBuf,
    phase: parking_lot::Mutex<Phase>,
    status_write: parking_lot::Mutex<()>,
    ready: AtomicBool,
    terminating: AtomicBool,
    hwnd: AtomicUsize,
    started: Instant,
}

static RUNTIME: OnceLock<Option<Runtime>> = OnceLock::new();

fn runtime() -> Option<&'static Runtime> {
    RUNTIME.get().and_then(Option::as_ref)
}
pub fn enabled() -> bool {
    runtime().is_some()
}

fn allows_window_focus_for(rt: Option<&Runtime>) -> bool {
    match rt {
        None => true,
        Some(rt) => matches!(rt.policy.mode, PolicyMode::HiddenDesktop { .. }),
    }
}

pub fn allows_window_focus() -> bool {
    allows_window_focus_for(runtime())
}

pub fn execution_grant_store() -> Result<Option<PathBuf>, String> {
    execution_grant_store_from(RUNTIME.get(), lease_valid)
}

fn valid_policy(policy: &Policy) -> bool {
    if !valid_guid(&policy.token) {
        return false;
    }
    match &policy.mode {
        PolicyMode::HiddenDesktop { desktop_name } => valid_hidden_desktop_name(desktop_name),
        PolicyMode::VirtualDesktop { target_desktop_id } => valid_guid(target_desktop_id),
    }
}

fn execution_grant_store_from(
    state: Option<&Option<Runtime>>,
    valid_lease: impl FnOnce(&Runtime) -> bool,
) -> Result<Option<PathBuf>, String> {
    let configured = state.ok_or("background policy has not been initialized")?;
    let Some(rt) = configured else {
        return Ok(None);
    };
    let phase = *rt.phase.lock();
    let elapsed = rt.started.elapsed();
    if rt.terminating.load(Ordering::SeqCst)
        || phase == Phase::Failed
        || elapsed > RUN_LIMIT
        || (phase != Phase::Shown && elapsed > STARTUP_LIMIT)
        || !rt.root.is_absolute()
        || !valid_policy(&rt.policy)
        || (matches!(phase, Phase::Showing | Phase::Shown) && !valid_lease(rt))
    {
        return Err("background execution storage requires a valid owned runtime".into());
    }
    // configure binds this canonical root to the owned executable and policy.
    // Select storage before restore can prepare a launch; this grants no trust.
    Ok(Some(rt.root.join("execution-trust.v1.bin")))
}

fn valid_guid(text: &str) -> bool {
    text != "00000000-0000-0000-0000-000000000000"
        && text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn is_reserved_system_desktop(name: &str) -> bool {
    name.eq_ignore_ascii_case("Default")
        || name.eq_ignore_ascii_case("Winlogon")
        || name.eq_ignore_ascii_case("Disconnect")
}

fn valid_hidden_desktop_name(name: &str) -> bool {
    if is_reserved_system_desktop(name) {
        return false;
    }
    let Some(suffix) = name.strip_prefix(HIDDEN_DESKTOP_PREFIX) else {
        return false;
    };
    (12..=48).contains(&suffix.len())
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

#[cfg(any(windows, test))]
fn verify_hidden_desktop_match(expected: &str, actual: &str) -> Result<(), String> {
    if !valid_hidden_desktop_name(expected) {
        return Err("invalid expected hidden desktop name".into());
    }
    if actual.is_empty() {
        return Err("current thread desktop name is empty".into());
    }
    if is_reserved_system_desktop(actual) {
        return Err(format!(
            "refusing to run hidden-desktop E2E on system desktop '{actual}'"
        ));
    }
    if !actual.eq_ignore_ascii_case(expected) {
        return Err(format!(
            "current thread desktop '{actual}' does not match expected hidden desktop '{expected}'"
        ));
    }
    Ok(())
}

fn parse_policy(raw: RawPolicy) -> Result<Policy, String> {
    if !valid_guid(&raw.token) {
        return Err("invalid background policy identity".into());
    }
    let mode = match raw.mode.as_deref() {
        Some("hidden-desktop") => {
            if raw.target_desktop_id.is_some() {
                return Err("hidden-desktop policy must not specify targetDesktopId".into());
            }
            let desktop_name = raw
                .desktop_name
                .ok_or_else(|| "hidden-desktop policy requires desktopName".to_string())?;
            if !valid_hidden_desktop_name(&desktop_name) {
                return Err("invalid hidden desktop name".into());
            }
            PolicyMode::HiddenDesktop { desktop_name }
        }
        None | Some("virtual-desktop") => {
            if raw.desktop_name.is_some() {
                return Err("virtual-desktop policy must not specify desktopName".into());
            }
            let target_desktop_id = raw
                .target_desktop_id
                .ok_or_else(|| "virtual-desktop policy requires targetDesktopId".to_string())?;
            if !valid_guid(&target_desktop_id) {
                return Err("invalid background policy identity".into());
            }
            PolicyMode::VirtualDesktop { target_desktop_id }
        }
        Some(_) => return Err("unsupported background policy mode".into()),
    };
    Ok(Policy {
        token: raw.token,
        mode,
    })
}

pub fn configure() -> Result<(), String> {
    let Some(path) = std::env::var_os("ZTERM_E2E_BACKGROUND_POLICY") else {
        RUNTIME
            .set(None)
            .map_err(|_| "background policy already initialized")?;
        return Ok(());
    };
    if !cfg!(windows) {
        return Err("background E2E is supported only on Windows".into());
    }
    let path = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| format!("background policy: {e}"))?;
    let exe = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let root = exe.parent().ok_or("background executable has no parent")?;
    if path.parent() != Some(root) {
        return Err("background policy must belong to the executable sandbox".into());
    }
    let raw_policy: RawPolicy =
        serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
            .map_err(|e| format!("invalid background policy: {e}"))?;
    let policy = parse_policy(raw_policy)?;
    if path.file_name().and_then(|n| n.to_str())
        != Some(format!("background-{}.json", policy.token).as_str())
    {
        return Err("invalid background policy identity".into());
    }
    if let PolicyMode::HiddenDesktop { ref desktop_name } = policy.mode {
        #[cfg(windows)]
        {
            let actual = native::current_thread_desktop_name()?;
            verify_hidden_desktop_match(desktop_name, &actual)?;
        }
        #[cfg(not(windows))]
        {
            let _ = desktop_name;
        }
    }
    RUNTIME
        .set(Some(Runtime {
            policy,
            root: root.to_path_buf(),
            phase: parking_lot::Mutex::new(Phase::Hidden),
            status_write: parking_lot::Mutex::new(()),
            ready: AtomicBool::new(false),
            terminating: AtomicBool::new(false),
            hwnd: AtomicUsize::new(0),
            started: Instant::now(),
        }))
        .map_err(|_| "background policy already initialized")?;
    Ok(())
}

fn marker(rt: &Runtime, kind: &str) -> PathBuf {
    rt.root
        .join(format!("background-{}.{}.json", rt.policy.token, kind))
}

fn read_marker(rt: &Runtime, kind: &str) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(marker(rt, kind)).ok()?).ok()
}

#[cfg(windows)]
fn release_requested(rt: &Runtime) -> bool {
    rt.ready.load(Ordering::SeqCst)
        && read_marker(rt, "release").is_some_and(|value| {
            identity_matches(
                &value,
                &rt.policy.token,
                std::process::id(),
                rt.hwnd.load(Ordering::SeqCst),
            )
        })
}

#[cfg(windows)]
fn hidden_desktop_status(phase: &str, visible: bool, minimized: bool) -> Value {
    json!({
        "phase": phase,
        "visible": visible,
        "minimized": minimized,
        "checkedAt": background_now(),
    })
}

fn identity_matches(value: &Value, token: &str, pid: u32, hwnd: usize) -> bool {
    value.get("token").and_then(Value::as_str) == Some(token)
        && value.get("pid").and_then(Value::as_u64) == Some(pid as u64)
        && value.get("hwnd").and_then(Value::as_str) == Some(format!("0x{hwnd:x}").as_str())
}

fn lease_valid(rt: &Runtime) -> bool {
    read_marker(rt, "lease").is_some_and(|value| {
        lease_proven(
            &value,
            &rt.policy.token,
            std::process::id(),
            rt.hwnd.load(Ordering::SeqCst),
            background_now(),
        )
    })
}

fn lease_proven(value: &Value, token: &str, pid: u32, hwnd: usize, now: u64) -> bool {
    if value["clockDomain"].as_str() != Some(CLOCK_DOMAIN)
        || !identity_matches(value, token, pid, hwnd)
    {
        return false;
    }
    value["renewedAt"].as_u64().is_some_and(|renewed| {
        renewed > 0 && renewed <= now && now - renewed < LEASE_LIMIT.as_millis() as u64
    })
}

fn write_status(rt: &Runtime, mut status: Value) -> Result<(), String> {
    let _writer = rt.status_write.lock();
    let is_failed = status["phase"] == "failed";
    if rt.terminating.load(Ordering::SeqCst) && !is_failed {
        return Err("background host is terminating".into());
    }
    status["token"] = json!(rt.policy.token);
    status["pid"] = json!(std::process::id());
    status["hwnd"] = json!(format!("0x{:x}", rt.hwnd.load(Ordering::SeqCst)));
    status["clockDomain"] = json!(CLOCK_DOMAIN);
    match &rt.policy.mode {
        PolicyMode::HiddenDesktop { desktop_name } => {
            status["mode"] = json!("hidden-desktop");
            status["desktopName"] = json!(desktop_name);
            status["backgroundProtocol"] = json!(HIDDEN_DESKTOP_PROTOCOL_MARKER);
        }
        PolicyMode::VirtualDesktop { target_desktop_id } => {
            status["targetDesktopId"] = json!(target_desktop_id.to_ascii_lowercase());
            status["backgroundProtocol"] = json!(PROTOCOL_MARKER);
        }
    }
    let path = marker(rt, "status");
    let tmp = path.with_extension("tmp");
    let payload = serde_json::to_vec(&status).map_err(|e| e.to_string())?;
    if let Err(error) = std::fs::write(&tmp, payload) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error.to_string());
    }
    let deadline = Instant::now() + STATUS_RENAME_RETRY_LIMIT;
    loop {
        if rt.terminating.load(Ordering::SeqCst) && !is_failed {
            let _ = std::fs::remove_file(&tmp);
            return Err("background host is terminating".into());
        }
        match std::fs::rename(&tmp, &path) {
            Ok(()) => return Ok(()),
            Err(error)
                if cfg!(windows)
                    && error.kind() == std::io::ErrorKind::PermissionDenied
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => {
                let _ = std::fs::remove_file(&tmp);
                return Err(error.to_string());
            }
        }
    }
}

pub fn renderer_ready() -> bool {
    if let Some(rt) = runtime() {
        rt.ready.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

pub fn require_released() -> Result<(), String> {
    if let Some(rt) = runtime() {
        if *rt.phase.lock() != Phase::Shown || !lease_valid(rt) {
            return Err("background window has not been released by the verified harness".into());
        }
    }
    Ok(())
}

pub fn install(window: &tauri::WebviewWindow, app: &tauri::AppHandle) -> Result<(), String> {
    let Some(rt) = runtime() else { return Ok(()) };
    match &rt.policy.mode {
        PolicyMode::HiddenDesktop { desktop_name } => {
            #[cfg(windows)]
            {
                native::install_hidden_desktop(window, rt, desktop_name)?;
                let _ = window.set_skip_taskbar(true);
                *rt.phase.lock() = Phase::Placed;
                let (visible, minimized) = native::window_visibility_state(rt);
                write_status(rt, hidden_desktop_status("placed", visible, minimized))?;
                let monitor_app = app.clone();
                let expected_desktop = desktop_name.clone();
                std::thread::spawn(move || {
                    hidden_desktop_monitor_loop(monitor_app, rt, expected_desktop);
                });
                Ok(())
            }
            #[cfg(not(windows))]
            {
                let _ = (window, app, desktop_name);
                Err("background E2E is supported only on Windows".into())
            }
        }
        PolicyMode::VirtualDesktop { .. } => {
            #[cfg(windows)]
            native::install(window, rt)?;
            *rt.phase.lock() = Phase::Registered;
            let app = app.clone();
            std::thread::spawn(move || loop {
                if *rt.phase.lock() == Phase::Failed {
                    break;
                }
                let dispatch_app = app.clone();
                let (tx, rx) = std::sync::mpsc::sync_channel(1);
                if app
                    .run_on_main_thread(move || {
                        let _ = tx.send(tick(&dispatch_app));
                    })
                    .is_err()
                {
                    fail(&app, "background GUI dispatcher stopped");
                    break;
                }
                match rx.recv_timeout(Duration::from_secs(3)) {
                    Ok(true) => {}
                    _ => {
                        fail(&app, "background isolation watchdog stopped or timed out");
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
            });
            Ok(())
        }
    }
}

#[cfg(windows)]
fn hidden_desktop_monitor_loop(app: tauri::AppHandle, rt: &'static Runtime, desktop_name: String) {
    loop {
        if rt.terminating.load(Ordering::SeqCst) || *rt.phase.lock() == Phase::Failed {
            break;
        }
        let phase = *rt.phase.lock();
        if rt.started.elapsed() > RUN_LIMIT {
            fail(&app, "background E2E lifetime exceeded");
            break;
        }
        if phase != Phase::Shown && rt.started.elapsed() > STARTUP_LIMIT {
            fail(
                &app,
                "background placement/renderer/release barrier timed out",
            );
            break;
        }
        if app.get_webview_window("main").is_none() {
            fail(&app, "background main window closed unexpectedly");
            break;
        }
        if let Err(error) = native::verify_hwnd_owned(rt) {
            fail(&app, &error);
            break;
        }
        match phase {
            Phase::Placed => {
                if release_requested(rt) {
                    if !lease_valid(rt) {
                        fail(&app, "background observer lease missing or expired");
                        break;
                    }
                    {
                        let mut guard = rt.phase.lock();
                        if rt.terminating.load(Ordering::SeqCst) || *guard == Phase::Failed {
                            break;
                        }
                        *guard = Phase::Showing;
                    }
                    let dispatch_app = app.clone();
                    let expected_desktop = desktop_name.clone();
                    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(bool, bool), String>>(1);
                    if app
                        .run_on_main_thread(move || {
                            let outcome = (|| -> Result<(bool, bool), String> {
                                if rt.terminating.load(Ordering::SeqCst)
                                    || *rt.phase.lock() == Phase::Failed
                                {
                                    return Err("background host is terminating".into());
                                }
                                let actual = native::current_thread_desktop_name()?;
                                verify_hidden_desktop_match(&expected_desktop, &actual)?;
                                let window = dispatch_app
                                    .get_webview_window("main")
                                    .ok_or_else(|| "background main window missing".to_string())?;
                                crate::zterm::restore_window_state(&window);
                                let _ = window.show();
                                Ok(native::window_visibility_state(rt))
                            })();
                            let _ = tx.send(outcome);
                        })
                        .is_err()
                    {
                        fail(&app, "background GUI dispatcher stopped");
                        break;
                    }
                    let (visible, minimized) = match rx.recv_timeout(Duration::from_secs(3)) {
                        Ok(Ok(state)) => state,
                        Ok(Err(error)) => {
                            fail(&app, &error);
                            break;
                        }
                        Err(_) => {
                            fail(&app, "hidden-desktop show dispatch timed out");
                            break;
                        }
                    };
                    if !visible || minimized {
                        fail(
                            &app,
                            "hidden-desktop window did not become visible and restored",
                        );
                        break;
                    }
                    if !lease_valid(rt) {
                        fail(&app, "background observer lease expired");
                        break;
                    }
                    if write_status(rt, hidden_desktop_status("shown", visible, minimized)).is_err()
                    {
                        fail(&app, "could not publish background release");
                        break;
                    }
                    {
                        let mut guard = rt.phase.lock();
                        if rt.terminating.load(Ordering::SeqCst) || *guard != Phase::Showing {
                            break;
                        }
                        *guard = Phase::Shown;
                    }
                    let _ = app.emit("window-shown", json!({}));
                } else {
                    let (visible, minimized) = native::window_visibility_state(rt);
                    if write_status(rt, hidden_desktop_status("placed", visible, minimized))
                        .is_err()
                    {
                        fail(&app, "could not refresh background placement proof");
                        break;
                    }
                }
            }
            Phase::Shown => {
                if !lease_valid(rt) {
                    fail(&app, "background observer lease expired");
                    break;
                }
                let (visible, minimized) = native::window_visibility_state(rt);
                if write_status(rt, hidden_desktop_status("shown", visible, minimized)).is_err() {
                    fail(&app, "could not refresh background native guard proof");
                    break;
                }
            }
            Phase::Failed => break,
            Phase::Hidden | Phase::Registered | Phase::Showing => {
                fail(&app, "unexpected hidden-desktop phase state");
                break;
            }
        }
        std::thread::sleep(HIDDEN_DESKTOP_MONITOR_CADENCE);
    }
}

fn fail(app: &tauri::AppHandle, reason: &str) {
    if let Some(rt) = runtime() {
        // Arm the bound before locks, file I/O, or GUI dispatch can block.
        // This opt-in E2E host must exit even when its GUI loop is hung.
        if !rt.terminating.swap(true, Ordering::SeqCst) {
            std::thread::spawn(|| {
                std::thread::sleep(FAILURE_EXIT_LIMIT);
                std::process::exit(1);
            });
        }
        *rt.phase.lock() = Phase::Failed;
        let _ = write_status(rt, json!({ "phase": "failed", "error": reason }));
        #[cfg(windows)]
        native::hide_owned(rt);
        app.exit(1);
    }
}

fn tick(app: &tauri::AppHandle) -> bool {
    let Some(rt) = runtime() else { return false };
    let phase = *rt.phase.lock();
    if phase == Phase::Failed {
        return false;
    }
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    #[cfg(windows)]
    {
        if let Err(error) = native::verify_guard(rt) {
            fail(app, &error);
            return false;
        }
        if rt.started.elapsed() > RUN_LIMIT {
            fail(app, "background E2E lifetime exceeded");
            return false;
        }
        if phase != Phase::Shown && rt.started.elapsed() > STARTUP_LIMIT {
            fail(
                app,
                "background placement/renderer/release barrier timed out",
            );
            return false;
        }
        if phase == Phase::Registered {
            match native::place(rt) {
                Ok(()) => {
                    *rt.phase.lock() = Phase::Placed;
                    if native::snapshot(rt, "placed")
                        .and_then(|status| write_status(rt, status))
                        .is_err()
                    {
                        fail(app, "could not publish background placement");
                        return false;
                    }
                }
                Err(_) => return true,
            }
        }
        let phase = *rt.phase.lock();
        if matches!(phase, Phase::Placed | Phase::Showing | Phase::Shown) {
            if let Err(error) = native::verify_desktop(rt) {
                fail(app, &error);
                return false;
            }
        }
        if phase == Phase::Placed && release_requested(rt) {
            if !lease_valid(rt) {
                fail(app, "background observer lease missing or expired");
                return false;
            }
            *rt.phase.lock() = Phase::Showing;
            let _ = window.unminimize();
            crate::zterm::restore_window_state(&window);
            let _ = window.show();
        }
        let phase = *rt.phase.lock();
        if matches!(phase, Phase::Showing | Phase::Shown) && !lease_valid(rt) {
            fail(app, "background observer lease expired");
            return false;
        }
        if phase == Phase::Showing && native::visible_and_restored(rt) {
            *rt.phase.lock() = Phase::Shown;
            if native::snapshot(rt, "shown")
                .and_then(|status| write_status(rt, status))
                .is_err()
            {
                fail(app, "could not publish background release");
                return false;
            }
            let _ = app.emit("window-shown", json!({}));
        } else if phase == Phase::Placed {
            if native::snapshot(rt, "placed")
                .and_then(|status| write_status(rt, status))
                .is_err()
            {
                fail(app, "could not refresh background placement proof");
                return false;
            }
        } else if phase == Phase::Shown {
            if native::health_snapshot(rt)
                .and_then(|status| write_status(rt, status))
                .is_err()
            {
                fail(app, "could not refresh background native guard proof");
                return false;
            }
        }
    }
    true
}

// WS_DISABLED and WS_EX_NOACTIVATE share this bit in their respective style
// words. Retain it after other subclass callbacks, including tao's style rebuild.
fn retained_guard_style(proposed: u32) -> u32 {
    proposed | 0x0800_0000
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum GuardAction {
    Disable,
    RetainStyle,
    Remove,
    None,
}

fn dispatch_guard<T>(
    action: GuardAction,
    enforce: impl FnOnce(),
    delegate: impl FnOnce() -> T,
) -> T {
    if action == GuardAction::RetainStyle {
        let result = delegate();
        enforce();
        result
    } else {
        enforce();
        delegate()
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use windows::Win32::Foundation::{
        ERROR_INSUFFICIENT_BUFFER, HANDLE, HWND, LPARAM, LRESULT, WPARAM,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::StationsAndDesktops::{
        GetThreadDesktop, GetUserObjectInformationW, UOI_NAME,
    };
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, IVirtualDesktopManager, RemoveWindowSubclass, SetWindowSubclass,
        VirtualDesktopManager,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, ShowWindow, ShowWindowAsync, GWL_EXSTYLE, GWL_STYLE, STYLESTRUCT, SW_HIDE,
        SW_SHOWMINNOACTIVE, WM_ENABLE, WM_NCDESTROY, WM_STYLECHANGING, WS_DISABLED,
        WS_EX_NOACTIVATE,
    };

    const SUBCLASS_ID: usize = 0x5a54_4247;

    fn hwnd(rt: &Runtime) -> HWND {
        HWND(rt.hwnd.load(Ordering::SeqCst) as *mut std::ffi::c_void)
    }

    pub(super) fn current_thread_desktop_name() -> Result<String, String> {
        unsafe {
            let hdesk = GetThreadDesktop(GetCurrentThreadId())
                .map_err(|e| format!("GetThreadDesktop failed: {e}"))?;
            let mut needed: u32 = 0;
            match GetUserObjectInformationW(HANDLE(hdesk.0), UOI_NAME, None, 0, Some(&mut needed)) {
                Ok(()) => {}
                Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {}
                Err(e) => {
                    return Err(format!(
                        "GetUserObjectInformationW(UOI_NAME) size query failed: {e}"
                    ));
                }
            }
            if needed == 0 || needed > 4096 || needed % 2 != 0 {
                return Err(format!("invalid desktop name buffer size: {needed}"));
            }
            let mut buf: Vec<u16> = vec![0; (needed as usize) / 2];
            let mut actual_bytes: u32 = 0;
            GetUserObjectInformationW(
                HANDLE(hdesk.0),
                UOI_NAME,
                Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
                needed,
                Some(&mut actual_bytes),
            )
            .map_err(|e| format!("GetUserObjectInformationW(UOI_NAME) failed: {e}"))?;
            if actual_bytes == 0 || actual_bytes > needed || actual_bytes % 2 != 0 {
                return Err(format!(
                    "invalid desktop name byte length: {actual_bytes} (buffer {needed})"
                ));
            }
            let slice = &buf[..(actual_bytes as usize) / 2];
            let trimmed = match slice.iter().position(|&c| c == 0) {
                Some(nul) => &slice[..nul],
                None => slice,
            };
            String::from_utf16(trimmed)
                .map_err(|e| format!("desktop name is not valid UTF-16: {e}"))
        }
    }

    pub(super) fn install_hidden_desktop(
        window: &tauri::WebviewWindow,
        rt: &Runtime,
        expected_desktop: &str,
    ) -> Result<(), String> {
        let raw = window.hwnd().map_err(|e| e.to_string())?;
        let hwnd = HWND(raw.0 as *mut std::ffi::c_void);
        let mut pid = 0;
        unsafe {
            let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if hwnd.0.is_null()
                || !IsWindow(Some(hwnd)).as_bool()
                || pid != std::process::id()
                || thread != GetCurrentThreadId()
            {
                return Err("background guard must be installed on its owning GUI thread".into());
            }
            let actual_desktop = current_thread_desktop_name()?;
            verify_hidden_desktop_match(expected_desktop, &actual_desktop)?;
            if IsWindowVisible(hwnd).as_bool() {
                return Err("background host became visible before guard installation".into());
            }
            rt.hwnd.store(hwnd.0 as usize, Ordering::SeqCst);
        }
        Ok(())
    }

    pub(super) fn verify_hwnd_owned(rt: &Runtime) -> Result<(), String> {
        let own = hwnd(rt);
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(own, Some(&mut pid));
            if own.0.is_null() || !IsWindow(Some(own)).as_bool() || pid != std::process::id() {
                return Err("background HWND ownership lost".into());
            }
        }
        Ok(())
    }

    pub(super) fn window_visibility_state(rt: &Runtime) -> (bool, bool) {
        let own = hwnd(rt);
        unsafe { (IsWindowVisible(own).as_bool(), IsIconic(own).as_bool()) }
    }

    unsafe extern "system" fn guard(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        let action = if message == WM_STYLECHANGING
            && (wparam.0 as i32 == GWL_STYLE.0 || wparam.0 as i32 == GWL_EXSTYLE.0)
            && lparam.0 != 0
        {
            GuardAction::RetainStyle
        } else if message == WM_ENABLE && wparam.0 != 0 {
            GuardAction::Disable
        } else if message == WM_NCDESTROY {
            GuardAction::Remove
        } else {
            GuardAction::None
        };
        dispatch_guard(
            action,
            || match action {
                GuardAction::Disable => {
                    // Re-disable before any downstream callback observes the HWND.
                    let _ = EnableWindow(hwnd, false);
                }
                GuardAction::RetainStyle => {
                    let styles = &mut *(lparam.0 as *mut STYLESTRUCT);
                    styles.styleNew = retained_guard_style(styles.styleNew);
                }
                GuardAction::Remove => {
                    let _ = RemoveWindowSubclass(hwnd, Some(guard), SUBCLASS_ID);
                }
                GuardAction::None => {}
            },
            || DefSubclassProc(hwnd, message, wparam, lparam),
        )
    }

    pub(super) fn install(window: &tauri::WebviewWindow, rt: &Runtime) -> Result<(), String> {
        let raw = window.hwnd().map_err(|e| e.to_string())?;
        let hwnd = HWND(raw.0 as *mut std::ffi::c_void);
        let mut pid = 0;
        unsafe {
            let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid != std::process::id() || thread != GetCurrentThreadId() {
                return Err("background guard must be installed on its owning GUI thread".into());
            }
            if IsWindowVisible(hwnd).as_bool() {
                return Err("background host became visible before guard installation".into());
            }
            rt.hwnd.store(hwnd.0 as usize, Ordering::SeqCst);
            if !SetWindowSubclass(hwnd, Some(guard), SUBCLASS_ID, 0).as_bool() {
                return Err("background window subclass installation failed".into());
            }
            let _ = EnableWindow(hwnd, false);
            verify_guard(rt)?;
            // The first ShowWindow can honor launcher STARTUPINFO instead.
            // Both attempts are non-activating and the host is already disabled.
            let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            if !IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            }
            if !IsIconic(hwnd).as_bool() {
                return Err("background host did not register minimized".into());
            }
        }
        Ok(())
    }

    pub(super) fn verify_guard(rt: &Runtime) -> Result<(), String> {
        let hwnd = hwnd(rt);
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if !IsWindow(Some(hwnd)).as_bool() || pid != std::process::id() {
                return Err("background HWND ownership lost".into());
            }
            if IsWindowEnabled(hwnd).as_bool()
                || GetWindowLongPtrW(hwnd, GWL_STYLE) as u32 & WS_DISABLED.0 == 0
                || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_NOACTIVATE.0 == 0
            {
                return Err("background non-activation guard lost".into());
            }
            if GetForegroundWindow() == hwnd {
                return Err("background host acquired foreground".into());
            }
        }
        Ok(())
    }

    fn manager<T>(
        operation: impl FnOnce(&IVirtualDesktopManager) -> Result<T, String>,
    ) -> Result<T, String> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED)
                .ok()
                .map_err(|e| e.to_string())?;
            let result = (|| {
                let manager: IVirtualDesktopManager =
                    CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_INPROC_SERVER)
                        .map_err(|e| e.to_string())?;
                operation(&manager)
            })();
            CoUninitialize();
            result
        }
    }

    fn target(rt: &Runtime) -> Result<windows_core::GUID, String> {
        let PolicyMode::VirtualDesktop { target_desktop_id } = &rt.policy.mode else {
            return Err("virtual desktop target requested outside virtual-desktop mode".into());
        };
        let raw = u128::from_str_radix(&target_desktop_id.replace('-', ""), 16)
            .map_err(|e| format!("invalid target desktop GUID: {e}"))?;
        Ok(windows_core::GUID::from_u128(raw))
    }

    pub(super) fn place(rt: &Runtime) -> Result<(), String> {
        let target = target(rt)?;
        manager(|manager| unsafe {
            let own = hwnd(rt);
            if manager.GetWindowDesktopId(own).map_err(|e| e.to_string())? != target {
                manager
                    .MoveWindowToDesktop(own, &target)
                    .map_err(|e| e.to_string())?;
            }
            if manager.GetWindowDesktopId(own).map_err(|e| e.to_string())? != target
                || manager
                    .IsWindowOnCurrentVirtualDesktop(own)
                    .map_err(|e| e.to_string())?
                    .as_bool()
            {
                return Err(
                    "background placement is unverified or the target desktop is active".into(),
                );
            }
            Ok(())
        })
    }

    pub(super) fn verify_desktop(rt: &Runtime) -> Result<(), String> {
        let target = target(rt)?;
        manager(|manager| unsafe {
            if manager
                .GetWindowDesktopId(hwnd(rt))
                .map_err(|e| e.to_string())?
                != target
                || manager
                    .IsWindowOnCurrentVirtualDesktop(hwnd(rt))
                    .map_err(|e| e.to_string())?
                    .as_bool()
            {
                return Err("background desktop isolation was lost".into());
            }
            Ok(())
        })
    }

    pub(super) fn visible_and_restored(rt: &Runtime) -> bool {
        unsafe { IsWindowVisible(hwnd(rt)).as_bool() && !IsIconic(hwnd(rt)).as_bool() }
    }

    fn current_status(rt: &Runtime, phase: &str) -> Result<Value, String> {
        verify_guard(rt)?;
        let target = target(rt)?;
        manager(|manager| unsafe {
            let own = hwnd(rt);
            let status = json!({
                "phase": phase,
                "disabled": !IsWindowEnabled(own).as_bool() && GetWindowLongPtrW(own, GWL_STYLE) as u32 & WS_DISABLED.0 != 0,
                "noActivate": GetWindowLongPtrW(own, GWL_EXSTYLE) as u32 & WS_EX_NOACTIVATE.0 != 0,
                "visible": IsWindowVisible(own).as_bool(),
                "minimized": IsIconic(own).as_bool(),
                "onTargetDesktop": manager.GetWindowDesktopId(own).map_err(|e| e.to_string())? == target,
                "onCurrentDesktop": manager.IsWindowOnCurrentVirtualDesktop(own).map_err(|e| e.to_string())?.as_bool(),
                "checkedAt": background_now()
            });
            if !guard_proven(&status) {
                return Err("background native guard proof is incomplete".into());
            }
            Ok(status)
        })
    }

    pub(super) fn snapshot(rt: &Runtime, phase: &str) -> Result<Value, String> {
        let status = current_status(rt, phase)?;
        if !barrier_proven(&status) {
            return Err("background native window barrier is incomplete".into());
        }
        Ok(status)
    }

    pub(super) fn health_snapshot(rt: &Runtime) -> Result<Value, String> {
        current_status(rt, "shown")
    }

    pub(super) fn hide_owned(rt: &Runtime) {
        let own = hwnd(rt);
        let mut pid = 0;
        unsafe {
            let owner_thread = GetWindowThreadProcessId(own, Some(&mut pid));
            if pid == std::process::id() && IsWindow(Some(own)).as_bool() {
                if owner_thread == GetCurrentThreadId() {
                    let _ = EnableWindow(own, false);
                    let _ = ShowWindow(own, SW_HIDE);
                } else {
                    let _ = ShowWindowAsync(own, SW_HIDE);
                }
            }
        }
    }
}

fn guard_proven(status: &Value) -> bool {
    status["disabled"] == true
        && status["noActivate"] == true
        && status["visible"].is_boolean()
        && status["minimized"].is_boolean()
        && status["onTargetDesktop"] == true
        && status["onCurrentDesktop"] == false
}

fn barrier_proven(status: &Value) -> bool {
    let minimized = match status["phase"].as_str() {
        Some("placed") => true,
        Some("shown") => false,
        _ => return false,
    };
    guard_proven(status) && status["visible"] == true && status["minimized"] == minimized
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_guard_preserves_disabled_when_tao_rebuilds_style() {
        let maximized = 0x0100_0000;
        assert_eq!(retained_guard_style(maximized), maximized | 0x0800_0000);
        assert_eq!(retained_guard_style(0x0800_0000), 0x0800_0000);
    }

    #[test]
    fn background_guard_enforces_critical_state_before_downstream_callbacks() {
        use std::cell::Cell;
        let enabled = Cell::new(true);
        let result = dispatch_guard(
            GuardAction::Disable,
            || enabled.set(false),
            || {
                assert!(
                    !enabled.get(),
                    "downstream callbacks must observe a disabled HWND"
                );
                7
            },
        );
        assert_eq!(result, 7);
        let installed = Cell::new(true);
        dispatch_guard(
            GuardAction::Remove,
            || installed.set(false),
            || {
                assert!(
                    !installed.get(),
                    "remove the subclass before forwarding destruction"
                );
            },
        );
        let styles = Cell::new(0);
        dispatch_guard(
            GuardAction::RetainStyle,
            || styles.set(retained_guard_style(styles.get())),
            || {
                styles.set(0x0100_0000);
            },
        );
        assert_eq!(
            styles.get(),
            0x0900_0000,
            "retain guard bits after downstream style changes"
        );
    }

    #[test]
    fn background_release_identity_cannot_be_reused_for_another_host() {
        let valid = json!({ "token": "fixture", "pid": 10, "hwnd": "0x20" });
        assert!(identity_matches(&valid, "fixture", 10, 32));
        assert!(!identity_matches(&valid, "old", 10, 32));
        assert!(!identity_matches(&valid, "fixture", 11, 32));
        assert!(!identity_matches(&valid, "fixture", 10, 33));
    }

    #[test]
    fn background_lease_uses_matching_boot_clock_and_exact_expiry() {
        let lease = json!({ "clockDomain": CLOCK_DOMAIN, "token": "fixture", "pid": 10,
            "hwnd": "0x20", "renewedAt": 10000 });
        assert!(lease_proven(&lease, "fixture", 10, 32, 10000));
        assert!(lease_proven(&lease, "fixture", 10, 32, 14999));
        assert!(!lease_proven(&lease, "fixture", 10, 32, 15000));
        assert!(!lease_proven(&lease, "fixture", 10, 32, 9999));
        for replacement in [
            json!({ "clockDomain": "wall-ms" }),
            json!({ "clockDomain": null }),
            json!({ "renewedAt": null }),
            json!({ "renewedAt": 0 }),
            json!({ "renewedAt": "10000" }),
            json!({ "token": "old" }),
            json!({ "pid": 11 }),
            json!({ "hwnd": "0x21" }),
        ] {
            let mut invalid = lease.clone();
            for (field, value) in replacement.as_object().unwrap() {
                invalid[field] = value.clone();
            }
            assert!(!lease_proven(&invalid, "fixture", 10, 32, 10000));
        }
    }

    #[test]
    fn background_policy_rejects_ambiguous_or_path_like_tokens() {
        assert!(valid_guid("11111111-1111-1111-1111-111111111111"));
        for value in [
            "",
            "../release",
            "11111111111111111111111111111111",
            "zzzzzzzz-1111-1111-1111-111111111111",
        ] {
            assert!(!valid_guid(value));
        }
    }

    #[test]
    fn background_execution_store_uses_only_its_initialized_owned_root() {
        assert!(execution_grant_store_from(None, |_| true).is_err());
        assert_eq!(
            execution_grant_store_from(Some(&None), |_| true).unwrap(),
            None
        );
        let configured = Some(Runtime {
            policy: Policy {
                token: "11111111-1111-1111-1111-111111111111".into(),
                mode: PolicyMode::VirtualDesktop {
                    target_desktop_id: "22222222-2222-2222-2222-222222222222".into(),
                },
            },
            root: PathBuf::from(r"D:\inert-owned-sandbox"),
            phase: parking_lot::Mutex::new(Phase::Hidden),
            status_write: parking_lot::Mutex::new(()),
            ready: AtomicBool::new(false),
            terminating: AtomicBool::new(false),
            hwnd: AtomicUsize::new(0),
            started: Instant::now(),
        });
        assert_eq!(
            execution_grant_store_from(Some(&configured), |_| false).unwrap(),
            Some(PathBuf::from(
                r"D:\inert-owned-sandbox\execution-trust.v1.bin"
            ))
        );
        let rt = configured.as_ref().unwrap();
        *rt.phase.lock() = Phase::Shown;
        assert!(execution_grant_store_from(Some(&configured), |_| false).is_err());
        assert!(execution_grant_store_from(Some(&configured), |_| true)
            .unwrap()
            .is_some());
        rt.terminating.store(true, Ordering::SeqCst);
        assert!(execution_grant_store_from(Some(&configured), |_| true).is_err());
    }

    #[test]
    fn background_execution_store_deadlines_match_the_native_guard() {
        let configured = |phase, age| {
            Some(Runtime {
                policy: Policy {
                    token: "11111111-1111-1111-1111-111111111111".into(),
                    mode: PolicyMode::VirtualDesktop {
                        target_desktop_id: "22222222-2222-2222-2222-222222222222".into(),
                    },
                },
                root: PathBuf::from(r"D:\inert-owned-sandbox"),
                phase: parking_lot::Mutex::new(phase),
                status_write: parking_lot::Mutex::new(()),
                ready: AtomicBool::new(false),
                terminating: AtomicBool::new(false),
                hwnd: AtomicUsize::new(0),
                started: Instant::now() - age,
            })
        };
        for phase in [Phase::Hidden, Phase::Registered, Phase::Placed] {
            let fresh = configured(phase, STARTUP_LIMIT - Duration::from_secs(1));
            assert!(execution_grant_store_from(Some(&fresh), |_| panic!(
                "pre-show bootstrap must not query a lease"
            ))
            .unwrap()
            .is_some());
        }
        for phase in [
            Phase::Hidden,
            Phase::Registered,
            Phase::Placed,
            Phase::Showing,
        ] {
            let expired = configured(phase, STARTUP_LIMIT + Duration::from_secs(1));
            assert!(
                execution_grant_store_from(Some(&expired), |_| true).is_err(),
                "expired pre-show runtime must be rejected"
            );
        }
        let shown = configured(Phase::Shown, STARTUP_LIMIT + Duration::from_secs(1));
        assert!(execution_grant_store_from(Some(&shown), |_| true)
            .unwrap()
            .is_some());
        assert!(execution_grant_store_from(Some(&shown), |_| false).is_err());
        let expired = configured(Phase::Shown, RUN_LIMIT + Duration::from_secs(1));
        assert!(execution_grant_store_from(Some(&expired), |_| true).is_err());
    }

    #[test]
    fn background_barrier_requires_native_guard_and_exact_window_state() {
        let placed = json!({ "phase": "placed", "disabled": true, "noActivate": true,
            "visible": true, "minimized": true, "onTargetDesktop": true, "onCurrentDesktop": false });
        assert!(barrier_proven(&placed));
        for field in [
            "disabled",
            "noActivate",
            "visible",
            "minimized",
            "onTargetDesktop",
            "onCurrentDesktop",
        ] {
            let mut missing = placed.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(!barrier_proven(&missing), "missing {field}");
            let mut flipped = placed.clone();
            flipped[field] = json!(!placed[field].as_bool().unwrap());
            assert!(!barrier_proven(&flipped), "incorrect {field}");
        }
        let mut shown = placed.clone();
        shown["phase"] = json!("shown");
        assert!(!barrier_proven(&shown));
        shown["minimized"] = json!(false);
        assert!(barrier_proven(&shown));
        shown["phase"] = json!("showing");
        assert!(!barrier_proven(&shown));
    }

    #[test]
    fn background_health_proof_allows_product_minimize_after_release() {
        let mut status = json!({ "phase": "shown", "disabled": true, "noActivate": true,
            "visible": true, "minimized": true, "onTargetDesktop": true, "onCurrentDesktop": false });
        assert!(guard_proven(&status));
        assert!(!barrier_proven(&status));
        status["disabled"] = json!(false);
        assert!(!guard_proven(&status));
        status["disabled"] = json!(true);
        status["minimized"] = Value::Null;
        assert!(!guard_proven(&status));
    }

    #[test]
    fn hidden_desktop_name_validation_rejects_default_and_unsafe_names() {
        assert!(valid_hidden_desktop_name(
            "ZTermE2E_11112222333344445555666677778888"
        ));
        assert!(valid_hidden_desktop_name("ZTermE2E_abcdef012345"));
        assert!(valid_hidden_desktop_name(
            "ZTermE2E_0123456789abcdef_0123456789-ABCDEF0123456789"
        ));
        for invalid in [
            "",
            "Default",
            "default",
            "DEFAULT",
            "Winlogon",
            "winlogon",
            "Disconnect",
            "disconnect",
            "ZTermE2E_",
            "ZTermE2E_short12345",
            "ztermE2E_1111222233334444",
            "WinSta0\\ZTermE2E_1111222233334444",
            "ZTermE2E_111122223333\\evil",
            "ZTermE2E_11112222 3333",
            "ZTermE2E_11112222\"3333",
            "ZTermE2E_../111122223333",
            "ZTermE2E_11112222\n3333",
            "ZTermE2E_11112222\03333",
            "ZTermE2E_0123456789012345678901234567890123456789012345678",
        ] {
            assert!(
                !valid_hidden_desktop_name(invalid),
                "must reject unsafe desktop name: {invalid:?}"
            );
        }
    }

    #[test]
    fn hidden_desktop_match_fails_closed_on_default_or_mismatch() {
        let expected = "ZTermE2E_11112222333344445555666677778888";
        assert!(verify_hidden_desktop_match(expected, expected).is_ok());
        assert!(verify_hidden_desktop_match(expected, &expected.to_ascii_lowercase()).is_ok());
        assert!(verify_hidden_desktop_match(expected, &expected.to_ascii_uppercase()).is_ok());

        for actual in [
            "",
            "Default",
            "default",
            "Winlogon",
            "Disconnect",
            "ZTermE2E_99999999999999999999999999999999",
            "WinSta0\\ZTermE2E_11112222333344445555666677778888",
        ] {
            assert!(
                verify_hidden_desktop_match(expected, actual).is_err(),
                "must fail closed for actual desktop: {actual:?}"
            );
        }
        assert!(verify_hidden_desktop_match("Default", "Default").is_err());
        assert!(verify_hidden_desktop_match("ZTermE2E_short", "ZTermE2E_short").is_err());
    }

    #[test]
    fn hidden_desktop_policy_allows_focus_while_virtual_desktop_forbids_it() {
        assert!(allows_window_focus_for(None));

        let hidden_raw: RawPolicy = serde_json::from_value(json!({
            "token": "11111111-1111-1111-1111-111111111111",
            "mode": "hidden-desktop",
            "desktopName": "ZTermE2E_11111111111111111111111111111111",
        }))
        .unwrap();
        let hidden_policy = parse_policy(hidden_raw).unwrap();
        let hidden_rt = Runtime {
            policy: hidden_policy,
            root: PathBuf::from(r"D:\inert-owned-sandbox"),
            phase: parking_lot::Mutex::new(Phase::Placed),
            status_write: parking_lot::Mutex::new(()),
            ready: AtomicBool::new(false),
            terminating: AtomicBool::new(false),
            hwnd: AtomicUsize::new(0),
            started: Instant::now(),
        };
        assert!(allows_window_focus_for(Some(&hidden_rt)));

        for legacy_json in [
            json!({
                "token": "11111111-1111-1111-1111-111111111111",
                "targetDesktopId": "22222222-2222-2222-2222-222222222222",
            }),
            json!({
                "token": "11111111-1111-1111-1111-111111111111",
                "mode": "virtual-desktop",
                "targetDesktopId": "22222222-2222-2222-2222-222222222222",
            }),
        ] {
            let vd_raw: RawPolicy = serde_json::from_value(legacy_json).unwrap();
            let vd_policy = parse_policy(vd_raw).unwrap();
            let vd_rt = Runtime {
                policy: vd_policy,
                root: PathBuf::from(r"D:\inert-owned-sandbox"),
                phase: parking_lot::Mutex::new(Phase::Registered),
                status_write: parking_lot::Mutex::new(()),
                ready: AtomicBool::new(false),
                terminating: AtomicBool::new(false),
                hwnd: AtomicUsize::new(0),
                started: Instant::now(),
            };
            assert!(!allows_window_focus_for(Some(&vd_rt)));
        }

        for invalid_json in [
            json!({
                "token": "11111111-1111-1111-1111-111111111111",
                "mode": "hidden-desktop",
                "desktopName": "Default",
            }),
            json!({
                "token": "11111111-1111-1111-1111-111111111111",
                "mode": "hidden-desktop",
                "desktopName": "ZTermE2E_11111111111111111111111111111111",
                "targetDesktopId": "22222222-2222-2222-2222-222222222222",
            }),
            json!({
                "token": "11111111-1111-1111-1111-111111111111",
                "mode": "unknown-mode",
            }),
        ] {
            let raw: RawPolicy = serde_json::from_value(invalid_json).unwrap();
            assert!(parse_policy(raw).is_err());
        }
    }

    #[test]
    fn hidden_desktop_execution_store_enforces_lease_and_deadlines() {
        let make_rt = |phase, age, desktop_name: &str| {
            Some(Runtime {
                policy: Policy {
                    token: "11111111-1111-1111-1111-111111111111".into(),
                    mode: PolicyMode::HiddenDesktop {
                        desktop_name: desktop_name.into(),
                    },
                },
                root: PathBuf::from(r"D:\inert-owned-sandbox"),
                phase: parking_lot::Mutex::new(phase),
                status_write: parking_lot::Mutex::new(()),
                ready: AtomicBool::new(false),
                terminating: AtomicBool::new(false),
                hwnd: AtomicUsize::new(0x1234),
                started: Instant::now() - age,
            })
        };
        let valid_name = "ZTermE2E_11111111111111111111111111111111";

        let placed = make_rt(
            Phase::Placed,
            STARTUP_LIMIT - Duration::from_secs(1),
            valid_name,
        );
        assert_eq!(
            execution_grant_store_from(Some(&placed), |_| panic!(
                "pre-show hidden-desktop bootstrap must not query a lease"
            ))
            .unwrap(),
            Some(PathBuf::from(
                r"D:\inert-owned-sandbox\execution-trust.v1.bin"
            ))
        );

        let expired_placed = make_rt(
            Phase::Placed,
            STARTUP_LIMIT + Duration::from_secs(1),
            valid_name,
        );
        assert!(execution_grant_store_from(Some(&expired_placed), |_| true).is_err());

        let showing = make_rt(Phase::Showing, Duration::from_secs(1), valid_name);
        assert!(execution_grant_store_from(Some(&showing), |_| false).is_err());
        assert!(execution_grant_store_from(Some(&showing), |_| true)
            .unwrap()
            .is_some());

        let shown = make_rt(
            Phase::Shown,
            STARTUP_LIMIT + Duration::from_secs(1),
            valid_name,
        );
        assert!(execution_grant_store_from(Some(&shown), |_| false).is_err());
        assert!(execution_grant_store_from(Some(&shown), |_| true)
            .unwrap()
            .is_some());

        let expired_shown = make_rt(Phase::Shown, RUN_LIMIT + Duration::from_secs(1), valid_name);
        assert!(execution_grant_store_from(Some(&expired_shown), |_| true).is_err());

        let bad_desktop = make_rt(Phase::Shown, Duration::from_secs(1), "Default");
        assert!(execution_grant_store_from(Some(&bad_desktop), |_| true).is_err());

        let terminating = make_rt(Phase::Shown, Duration::from_secs(1), valid_name);
        terminating
            .as_ref()
            .unwrap()
            .terminating
            .store(true, Ordering::SeqCst);
        assert!(execution_grant_store_from(Some(&terminating), |_| true).is_err());
    }
}
