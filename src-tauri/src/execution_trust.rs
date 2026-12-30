//! Execution tickets bind each terminal launch to one cancellable frontend
//! owner without confirmation dialogs, matching Windows Terminal's launch
//! model while pinning System32 built-ins, searching PATH before CWD, and
//! failing loudly when startup executables or working directories are invalid.

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

const LIFETIME: Duration = Duration::from_secs(15 * 60);
const MAX_PENDING: usize = 128;
const MAX_CANCELLED: usize = 2048;

#[derive(Clone, Debug, PartialEq)]
pub struct AuthSource {
    pub identity: Value,
}

impl AuthSource {
    pub fn none() -> Self {
        Self {
            identity: json!({ "kind": "none" }),
        }
    }
}

#[derive(Clone)]
struct Context {
    default_cwd: PathBuf,
    system: PathBuf,
    current: PathBuf,
    search: Vec<PathBuf>,
}

#[derive(Clone)]
struct Record {
    owner: String,
    kind: String,
    original: Value,
    frozen: Value,
    auth: AuthSource,
    expires: Instant,
}

#[derive(Default)]
struct Gate {
    tickets: HashMap<String, Record>,
    in_flight: HashMap<String, InFlight>,
    cancelled: HashMap<String, Instant>,
    blocked_until: Option<Instant>,
}

struct InFlight {
    generation: String,
    cancel: Arc<AtomicBool>,
    expires: Instant,
    started: bool,
}

impl Gate {
    fn prune(&mut self) {
        let now = Instant::now();
        self.tickets.retain(|_, value| value.expires > now);
        self.in_flight.retain(|_, value| {
            if value.expires > now {
                return true;
            }
            value.cancel.store(true, Ordering::Release);
            false
        });
        self.cancelled.retain(|_, expiry| *expiry > now);
    }

    fn check_owner(&self, owner: &str) -> Result<(), String> {
        if self
            .blocked_until
            .is_some_and(|until| until > Instant::now())
        {
            return Err("startup launch capacity reached; retry later".into());
        }
        if self.cancelled.contains_key(owner) {
            return Err("execution cancelled".into());
        }
        Ok(())
    }

    fn insert(&mut self, record: Record) -> Result<Value, String> {
        self.prune();
        self.check_owner(&record.owner)?;
        if self.tickets.len() + self.in_flight.len() >= MAX_PENDING {
            return Err("too many pending startup launches".into());
        }
        let id = nonce()?;
        self.tickets.insert(id.clone(), record);
        Ok(json!({ "ticket": id }))
    }

    fn cancel(&mut self, owner: &str) -> Result<bool, String> {
        self.prune();
        if self.cancelled.len() >= MAX_CANCELLED && !self.cancelled.contains_key(owner) {
            self.tickets.clear();
            for (_, flight) in self.in_flight.drain() {
                flight.cancel.store(true, Ordering::Release);
            }
            let now = Instant::now();
            if self.blocked_until.is_none_or(|until| until <= now) {
                self.blocked_until = Some(now + LIFETIME);
            }
            return Ok(true);
        }
        let flight = self.in_flight.remove(owner);
        let existed = flight.is_some() || self.tickets.values().any(|record| record.owner == owner);
        if let Some(flight) = flight {
            flight.cancel.store(true, Ordering::Release);
        }
        self.cancelled
            .insert(owner.to_owned(), Instant::now() + LIFETIME);
        self.tickets.retain(|_, record| record.owner != owner);
        Ok(existed)
    }

    fn take(
        &mut self,
        kind: &str,
        owner: &str,
        ticket: &str,
        original: &Value,
        auth: &AuthSource,
    ) -> Result<Record, String> {
        self.prune();
        self.check_owner(owner)?;
        let record = self
            .tickets
            .remove(ticket)
            .ok_or("startup ticket is missing, expired or already used")?;
        if record.owner != owner
            || record.kind != kind
            || record.original != *original
            || record.auth != *auth
        {
            return Err("startup ticket does not match this request".into());
        }
        Ok(record)
    }
}

fn gate() -> &'static Arc<Mutex<Gate>> {
    static GATE: OnceLock<Arc<Mutex<Gate>>> = OnceLock::new();
    GATE.get_or_init(|| Arc::new(Mutex::new(Gate::default())))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(windows)]
fn random_bytes() -> Result<[u8; 32], String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| "secure startup token generation failed".to_string())?;
    Ok(bytes)
}

#[cfg(not(windows))]
fn random_bytes() -> Result<[u8; 32], String> {
    Err("execution launch requires Windows".into())
}

pub fn nonce() -> Result<String, String> {
    Ok(hex(&random_bytes()?))
}

#[cfg(windows)]
pub(crate) fn known_folder(id: &winapi::shared::guiddef::GUID) -> Result<PathBuf, String> {
    use std::os::windows::ffi::OsStringExt;
    const KF_FLAG_DONT_VERIFY: u32 = 0x4000;
    let mut ptr = std::ptr::null_mut();
    // DONT_VERIFY retrieves the account mapping without probing redirected storage.
    let result = unsafe {
        winapi::um::shlobj::SHGetKnownFolderPath(
            id,
            KF_FLAG_DONT_VERIFY,
            std::ptr::null_mut(),
            &mut ptr,
        )
    };
    if result < 0 || ptr.is_null() {
        return Err("Windows account folder is unavailable".into());
    }
    let path = unsafe {
        let mut len = 0;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let value = std::ffi::OsString::from_wide(std::slice::from_raw_parts(ptr, len));
        winapi::um::combaseapi::CoTaskMemFree(ptr.cast());
        PathBuf::from(value)
    };
    Ok(path)
}

#[cfg(windows)]
fn context() -> Result<Context, String> {
    use winapi::um::knownfolders::FOLDERID_Profile;
    let mut system = vec![0u16; 32768];
    let len = unsafe {
        winapi::um::sysinfoapi::GetSystemDirectoryW(system.as_mut_ptr(), system.len() as u32)
    } as usize;
    if len == 0 || len >= system.len() {
        return Err("Windows system directory is unavailable".into());
    }
    Ok(Context {
        default_cwd: known_folder(&FOLDERID_Profile)?,
        system: PathBuf::from(String::from_utf16_lossy(&system[..len])),
        current: std::env::current_dir().map_err(|_| "current directory is unavailable")?,
        search: std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect(),
    })
}

#[cfg(not(windows))]
fn context() -> Result<Context, String> {
    Err("execution launch requires Windows".into())
}

fn normalize_separators(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().replace('/', "\\"))
}

fn normalize_local_path(raw: &str, base: &Path) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("startup path is empty or invalid".into());
    }
    let normalized = raw.replace('/', "\\");
    let candidate = PathBuf::from(&normalized);
    let resolved = if candidate.is_absolute() {
        candidate
    } else {
        if candidate
            .components()
            .any(|component| matches!(component, std::path::Component::Prefix(_)))
        {
            return Err("drive-relative startup paths are not supported; use a full path".into());
        }
        normalize_separators(&base.join(candidate))
    };
    if !resolved.is_absolute() {
        return Err("startup path must resolve to an absolute path".into());
    }
    Ok(resolved)
}

fn is_launchable_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

fn probe_launchable_program(base: PathBuf, already_exe: bool) -> Option<PathBuf> {
    if is_launchable_file(&base) {
        return Some(base);
    }
    if !already_exe {
        let mut with_exe = base.into_os_string();
        with_exe.push(".exe");
        let candidate = PathBuf::from(with_exe);
        if is_launchable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn validate_local_program(path: &Path) -> Result<(), String> {
    if is_launchable_file(path) {
        Ok(())
    } else {
        Err(format!("startup executable not found: {}", path.display()))
    }
}

fn validate_local_cwd(path: &Path) -> Result<(), String> {
    // Validated at prepare, take, and immediately before spawn so portable-pty
    // 0.8.1's current_directory() never silently falls back to USERPROFILE.
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(()),
        Ok(_) => Err(format!(
            "startup directory is not a directory: {}",
            path.display()
        )),
        Err(error) => Err(format!(
            "startup directory does not exist or is inaccessible ({}): {error}",
            path.display()
        )),
    }
}

fn resolve_local_program(shell: &str, context: &Context) -> Result<PathBuf, String> {
    // Reject trailing ASCII spaces/dots so Win32 filename normalization cannot
    // bypass System32 pinning (for example "cmd.exe " or "cmd.exe.").
    if shell.is_empty() || shell.contains('\0') || shell.trim_end_matches([' ', '.']) != shell {
        return Err("startup executable is empty or invalid".into());
    }
    let lower = shell.to_ascii_lowercase();
    match lower.as_str() {
        "powershell" | "powershell.exe" => {
            let path = normalize_separators(
                &context
                    .system
                    .join(r"WindowsPowerShell\v1.0\powershell.exe"),
            );
            validate_local_program(&path)?;
            return Ok(path);
        }
        "cmd" | "cmd.exe" => {
            let path = normalize_separators(&context.system.join("cmd.exe"));
            validate_local_program(&path)?;
            return Ok(path);
        }
        _ => {}
    }
    let already_exe = lower.ends_with(".exe");
    if shell.contains(['/', '\\', ':']) {
        let path = normalize_local_path(shell, &context.current)?;
        return probe_launchable_program(path.clone(), already_exe)
            .ok_or_else(|| format!("startup executable not found: {}", path.display()));
    }
    // Search only explicit absolute PATH directories; never resolve bare names
    // from the working directory or relative PATH entries such as ".".
    for dir in &context.search {
        let dir = normalize_separators(dir);
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        if let Some(found) = probe_launchable_program(dir.join(shell), already_exe) {
            return Ok(found);
        }
    }
    Err(format!("startup executable not found in PATH: {shell}"))
}

fn normalize_bare_drive_cwd(raw: &str) -> std::borrow::Cow<'_, str> {
    let bytes = raw.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return std::borrow::Cow::Owned(format!("{raw}\\"));
    }
    std::borrow::Cow::Borrowed(raw)
}

fn resolve_local_cwd(raw_cwd: Option<&str>, context: &Context) -> Result<PathBuf, String> {
    let dir = match raw_cwd.filter(|value| !value.is_empty()) {
        Some(path) => {
            let expanded = normalize_bare_drive_cwd(path);
            normalize_local_path(&expanded, &context.current)?
        }
        None => normalize_separators(&context.default_cwd),
    };
    validate_local_cwd(&dir)?;
    Ok(dir)
}

/// Parse and validate the SSH port from a profile: must be within 1-65535.
/// Values above 65535 are rejected with the offending value in the message —
/// a bare `as u16` would silently truncate them (70000 becomes 4464), pointing
/// the connection and every error report at the wrong port.
pub(crate) fn parse_ssh_port(profile: &Value) -> Result<u16, String> {
    let raw = profile.get("port").and_then(|v| v.as_u64()).unwrap_or(0);
    if raw == 0 {
        return Err("ssh-connect: missing or invalid port".into());
    }
    if raw > u16::MAX as u64 {
        return Err(format!(
            "ssh-connect: invalid port {raw} (expected 1-65535)"
        ));
    }
    Ok(raw as u16)
}

fn clean_original(payload: &Value) -> Value {
    let mut value = payload.clone();
    if let Some(object) = value.as_object_mut() {
        object.remove("executionOwner");
        object.remove("executionTicket");
    }
    value
}

fn make_record(
    kind: &str,
    owner: &str,
    payload: &Value,
    auth: AuthSource,
    local_context: impl FnOnce() -> Result<Context, String>,
) -> Result<Record, String> {
    let prefix = format!("{kind}:");
    if !owner.starts_with(&prefix)
        || owner.len() <= prefix.len()
        || owner.len() > 256
        || !payload.is_object()
        || payload.to_string().len() > 262144
    {
        return Err("invalid startup request".into());
    }
    let original = clean_original(payload);
    let mut frozen = original.clone();
    match kind {
        "local" => {
            let context = local_context()?;
            let shell = match original.get("shell") {
                None | Some(Value::Null) => "powershell.exe",
                Some(Value::String(value)) => value.as_str(),
                Some(_) => return Err("startup executable must be a string".into()),
            };
            let shell_args = match original.get("args") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(args)) => args
                    .iter()
                    .map(|arg| {
                        arg.as_str()
                            .map(str::to_owned)
                            .ok_or("startup arguments must be strings")
                    })
                    .collect::<Result<Vec<_>, _>>()?,
                _ => return Err("startup arguments must be an array".into()),
            };
            if shell_args.iter().any(|arg| arg.contains('\0'))
                || shell_args.iter().map(String::len).sum::<usize>() > 32768
            {
                return Err("startup arguments are invalid or too long".into());
            }
            let raw_cwd = match original.get("cwd") {
                None | Some(Value::Null) => None,
                Some(Value::String(value)) => Some(value.as_str()),
                Some(_) => return Err("startup directory must be a string".into()),
            };
            let cwd = resolve_local_cwd(raw_cwd, &context)?;
            let program = resolve_local_program(shell, &context)?;
            frozen["shell"] = json!(program.to_string_lossy());
            frozen["args"] = json!(shell_args);
            frozen["cwd"] = json!(cwd.to_string_lossy());
        }
        "ssh" => {
            let host = original
                .get("host")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let username = original
                .get("username")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if host.is_empty()
                || username.is_empty()
                || host.contains('\0')
                || username.contains('\0')
            {
                return Err("SSH startup requires a host and username".into());
            }
            let port = parse_ssh_port(&original)?;
            if let Some(key) = auth
                .identity
                .get("keyPath")
                .and_then(Value::as_str)
                .filter(|key| !key.is_empty())
            {
                if key.contains('\0') {
                    return Err("invalid SSH private key path".into());
                }
            }
            let scripts = original.get("loginScripts").cloned().unwrap_or(json!([]));
            if !scripts.is_array() || scripts.as_array().unwrap().len() > 128 {
                return Err("invalid SSH startup scripts".into());
            }
            frozen["host"] = json!(host);
            frozen["username"] = json!(username);
            frozen["port"] = json!(port);
        }
        _ => return Err("unknown startup kind".into()),
    }
    Ok(Record {
        owner: owner.into(),
        kind: kind.into(),
        original,
        frozen,
        auth,
        expires: Instant::now() + LIFETIME,
    })
}

pub fn prepare(
    kind: &str,
    owner: &str,
    payload: &Value,
    auth: AuthSource,
) -> Result<Value, String> {
    prepare_record(make_record(kind, owner, payload, auth, context)?, gate())
}

fn prepare_record(record: Record, registry: &Mutex<Gate>) -> Result<Value, String> {
    registry.lock().insert(record)
}

pub fn cancel(owner: &str) -> Result<bool, String> {
    if owner.is_empty() || owner.len() > 256 {
        return Err("invalid startup owner".into());
    }
    gate().lock().cancel(owner)
}

struct ExecutionGuard {
    registry: Arc<Mutex<Gate>>,
    owner: String,
    generation: String,
    cancel: Arc<AtomicBool>,
}

impl ExecutionGuard {
    fn start<T>(&self, launch: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let mut registry = self.registry.lock();
        registry.prune();
        registry.check_owner(&self.owner)?;
        let flight = registry
            .in_flight
            .get_mut(&self.owner)
            .filter(|flight| flight.generation == self.generation)
            .ok_or("startup ticket is no longer active")?;
        if flight.started || flight.cancel.load(Ordering::Acquire) {
            return Err("startup launch was cancelled or already started".into());
        }
        flight.started = true;
        // Holding the mutex across the synchronous launch step makes its ordering
        // with cancel() final; no await may run inside this callback.
        launch()
    }
}

impl Drop for ExecutionGuard {
    fn drop(&mut self) {
        let mut registry = self.registry.lock();
        if registry
            .in_flight
            .get(&self.owner)
            .is_some_and(|flight| flight.generation == self.generation)
        {
            registry.in_flight.remove(&self.owner);
        }
    }
}

struct ConsumedExecution {
    record: Record,
    authorization: ExecutionGuard,
}

fn consume_from(
    registry: Arc<Mutex<Gate>>,
    kind: &str,
    owner: &str,
    ticket: &str,
    payload: &Value,
    auth: &AuthSource,
) -> Result<ConsumedExecution, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let record = {
        let mut state = registry.lock();
        let record = state.take(kind, owner, ticket, &clean_original(payload), auth)?;
        if let Some(previous) = state.in_flight.insert(
            owner.into(),
            InFlight {
                generation: ticket.into(),
                cancel: Arc::clone(&cancel),
                expires: record.expires,
                started: false,
            },
        ) {
            previous.cancel.store(true, Ordering::Release);
        }
        record
    };
    let authorization = ExecutionGuard {
        registry,
        owner: owner.into(),
        generation: ticket.into(),
        cancel,
    };
    Ok(ConsumedExecution {
        record,
        authorization,
    })
}

fn consume(
    kind: &str,
    owner: &str,
    ticket: &str,
    payload: &Value,
    auth: &AuthSource,
) -> Result<ConsumedExecution, String> {
    consume_from(Arc::clone(gate()), kind, owner, ticket, payload, auth)
}

pub struct LocalExecution {
    pub payload: Value,
    authorization: ExecutionGuard,
}

fn validate_frozen_local(frozen: &Value) -> Result<(), String> {
    let program = frozen["shell"]
        .as_str()
        .ok_or("invalid startup executable")?;
    let cwd = frozen["cwd"].as_str().ok_or("invalid startup directory")?;
    validate_local_cwd(Path::new(cwd))?;
    validate_local_program(Path::new(program))?;
    Ok(())
}

impl LocalExecution {
    #[cfg(test)]
    fn from_consumed(consumed: ConsumedExecution) -> Self {
        Self {
            payload: consumed.record.frozen,
            authorization: consumed.authorization,
        }
    }

    pub fn start<T>(&self, launch: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.authorization.start(|| {
            validate_frozen_local(&self.payload)?;
            launch()
        })
    }
}

pub fn take_local(payload: &Value) -> Result<LocalExecution, String> {
    let owner = payload
        .get("executionOwner")
        .and_then(Value::as_str)
        .unwrap_or("");
    let ticket = payload
        .get("executionTicket")
        .and_then(Value::as_str)
        .unwrap_or("");
    verify_local(consume(
        "local",
        owner,
        ticket,
        payload,
        &AuthSource::none(),
    )?)
}

fn verify_local(consumed: ConsumedExecution) -> Result<LocalExecution, String> {
    let ConsumedExecution {
        record,
        authorization,
    } = consumed;
    validate_frozen_local(&record.frozen)?;
    Ok(LocalExecution {
        payload: record.frozen,
        authorization,
    })
}

pub struct SshExecution {
    pub payload: Value,
    authorization: ExecutionGuard,
}

impl SshExecution {
    fn from_consumed(consumed: ConsumedExecution) -> Self {
        Self {
            payload: consumed.record.frozen,
            authorization: consumed.authorization,
        }
    }

    pub fn start<T>(&self, register: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.authorization.start(register)
    }

    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.authorization.cancel)
    }
}

pub fn take_ssh(
    profile: &Value,
    owner: &str,
    ticket: &str,
    auth: &AuthSource,
) -> Result<SshExecution, String> {
    Ok(SshExecution::from_consumed(consume(
        "ssh", owner, ticket, profile, auth,
    )?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct Fixture {
        root: PathBuf,
        context: Context,
        program: PathBuf,
        junctions: Vec<PathBuf>,
    }

    impl Fixture {
        fn new() -> Self {
            let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .canonicalize()
                .unwrap();
            let scratch = checkout.join("artifacts/e2e-tmp");
            std::fs::create_dir_all(&scratch).unwrap();
            let scratch = scratch.canonicalize().unwrap();
            assert!(scratch.starts_with(&checkout));
            let root = scratch.join(format!(
                "execution-trust-{}-{}",
                std::process::id(),
                nonce().unwrap()
            ));
            std::fs::create_dir(&root).unwrap();
            let home = root.join("home");
            let system = root.join("system");
            let current = root.join("current");
            let path_dir = root.join("path");
            std::fs::create_dir_all(system.join("WindowsPowerShell/v1.0")).unwrap();
            std::fs::create_dir_all(&home).unwrap();
            std::fs::create_dir_all(&current).unwrap();
            std::fs::create_dir_all(&path_dir).unwrap();
            std::fs::write(system.join("WindowsPowerShell/v1.0/powershell.exe"), b"ps").unwrap();
            std::fs::write(system.join("cmd.exe"), b"cmd").unwrap();
            let pwsh = path_dir.join("pwsh.exe");
            std::fs::write(&pwsh, b"pwsh").unwrap();
            let wsl = system.join("wsl.exe");
            std::fs::write(&wsl, b"wsl").unwrap();
            let program = root.join("custom-shell.exe");
            std::fs::write(&program, b"fixture").unwrap();
            Self {
                context: Context {
                    default_cwd: home,
                    system: system.clone(),
                    current,
                    search: vec![system, path_dir],
                },
                root,
                program,
                junctions: Vec::new(),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for junction in &self.junctions {
                let _ = std::fs::remove_dir(junction);
            }
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn record_with(
        kind: &str,
        owner: &str,
        payload: &Value,
        auth: AuthSource,
        context: &Context,
    ) -> Result<Record, String> {
        make_record(kind, owner, payload, auth, || Ok(context.clone()))
    }

    #[test]
    fn system_shells_and_bare_path_names_issue_tickets_directly() {
        let mut fixture = Fixture::new();
        let registry = Mutex::new(Gate::default());
        let attacker_dir = fixture.root.join("attacker");
        std::fs::create_dir(&attacker_dir).unwrap();
        std::fs::write(attacker_dir.join("cmd.exe"), b"evil-cmd").unwrap();
        std::fs::write(attacker_dir.join("powershell.exe"), b"evil-ps").unwrap();
        fixture.context.search.insert(0, attacker_dir);

        for (shell, expected_tail, extra) in [
            (
                "powershell",
                r"WindowsPowerShell\v1.0\powershell.exe",
                vec![],
            ),
            (
                "powershell.exe",
                r"WindowsPowerShell\v1.0\powershell.exe",
                vec!["-File", "script.ps1"],
            ),
            ("cmd", "cmd.exe", vec!["/K", "echo ok"]),
            ("cmd.exe", "cmd.exe", vec![]),
            ("pwsh", "pwsh.exe", vec!["-NoProfile"]),
            ("pwsh.exe", "pwsh.exe", vec!["-Command", "Get-Location"]),
            ("wsl", "wsl.exe", vec!["-d", "Ubuntu", "-e", "bash"]),
            ("wsl.exe", "wsl.exe", vec![]),
        ] {
            let payload = json!({ "shell": shell, "args": extra });
            let record = record_with(
                "local",
                "local:shell",
                &payload,
                AuthSource::none(),
                &fixture.context,
            )
            .unwrap();
            let resolved = record.frozen["shell"].as_str().unwrap();
            assert!(resolved.ends_with(expected_tail), "{shell} -> {resolved}");
            if ["powershell", "powershell.exe", "cmd", "cmd.exe"].contains(&shell) {
                assert!(
                    resolved.starts_with(&*fixture.context.system.to_string_lossy()),
                    "{shell} must resolve inside system dir: {resolved}"
                );
            }
            assert!(
                !resolved.contains('/'),
                "resolved uses Windows backslashes: {resolved}"
            );
            assert_eq!(
                record.frozen["cwd"].as_str().unwrap(),
                fixture.context.default_cwd.to_string_lossy()
            );
            let response = prepare_record(record, &registry).unwrap();
            assert!(response["ticket"].is_string());
            assert!(response.get("challengeId").is_none());
            assert!(response.get("canRemember").is_none());
        }

        // Trailing spaces/dots cannot bypass System32 pinning into attacker PATH.
        for tricked in ["cmd.exe ", "cmd.exe.", "powershell.exe ", "cmd."] {
            assert!(
                record_with(
                    "local",
                    "local:tricked",
                    &json!({ "shell": tricked }),
                    AuthSource::none(),
                    &fixture.context,
                )
                .is_err(),
                "trailing space/dot name must be rejected: {tricked:?}"
            );
        }
    }

    #[test]
    fn bare_short_names_ignore_cwd_and_relative_path_entries() {
        let mut fixture = Fixture::new();
        let cwd_decoy = fixture.context.current.join("decoy.exe");
        std::fs::write(&cwd_decoy, b"decoy").unwrap();
        let rel_dir = fixture.root.join("relative-entry");
        std::fs::create_dir(&rel_dir).unwrap();
        std::fs::write(rel_dir.join("reltool.exe"), b"rel").unwrap();
        fixture.context.search.push(PathBuf::from("."));
        fixture.context.search.push(PathBuf::from("relative-entry"));

        let err = record_with(
            "local",
            "local:cwd-decoy",
            &json!({ "shell": "decoy.exe" }),
            AuthSource::none(),
            &fixture.context,
        )
        .err()
        .unwrap();
        assert!(err.contains("PATH"), "{err}");

        let rel_err = record_with(
            "local",
            "local:rel-path",
            &json!({ "shell": "reltool.exe" }),
            AuthSource::none(),
            &fixture.context,
        )
        .err()
        .unwrap();
        assert!(rel_err.contains("PATH"), "{rel_err}");
    }

    #[test]
    fn explicit_paths_normalize_append_exe_reject_drive_relative_and_allow_custom_cwd() {
        let fixture = Fixture::new();
        let custom_dir = fixture.context.current.join("work\\sub");
        std::fs::create_dir_all(&custom_dir).unwrap();
        let no_ext_tool = fixture.root.join("tool.v1.exe");
        std::fs::write(&no_ext_tool, b"tool").unwrap();

        let payload = json!({
            "shell": format!("{}/custom-shell", fixture.root.to_string_lossy().replace('\\', "/")),
            "args": ["--custom"],
            "cwd": "work/sub",
        });
        let rec = record_with(
            "local",
            "local:explicit",
            &payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        assert_eq!(
            rec.frozen["shell"].as_str().unwrap(),
            fixture.program.to_string_lossy()
        );
        assert_eq!(
            rec.frozen["cwd"].as_str().unwrap(),
            custom_dir.to_string_lossy()
        );
        assert_eq!(
            normalize_local_path("//server/share/folder", &fixture.context.current).unwrap(),
            PathBuf::from(r"\\server\share\folder")
        );

        // Bare drive letter startup dirs ("D:", "d:") normalize to drive root ("D:\"),
        // whereas partial drive-relative paths ("C:sub") and bare-drive shells remain rejected.
        let drive_prefix = match fixture.root.components().next() {
            Some(std::path::Component::Prefix(prefix)) => match prefix.kind() {
                std::path::Prefix::Disk(letter) | std::path::Prefix::VerbatimDisk(letter) => {
                    format!("{}:", letter as char)
                }
                other => panic!("expected disk prefix in fixture.root, got {other:?}"),
            },
            other => panic!("expected path prefix in fixture.root, got {other:?}"),
        };
        for drive in [&drive_prefix, &drive_prefix.to_ascii_lowercase()] {
            let bare_rec = record_with(
                "local",
                &format!("local:bare-drive-{drive}"),
                &json!({ "shell": "powershell.exe", "cwd": drive }),
                AuthSource::none(),
                &fixture.context,
            )
            .unwrap();
            assert_eq!(
                bare_rec.frozen["cwd"].as_str().unwrap(),
                format!("{drive}\\")
            );
        }
        if let Some(unused_letter) = (b'A'..=b'Z')
            .rev()
            .map(char::from)
            .find(|letter| !Path::new(&format!("{letter}:\\")).exists())
        {
            let err = record_with(
                "local",
                "local:missing-bare-drive-cwd",
                &json!({ "shell": "powershell.exe", "cwd": format!("{unused_letter}:") }),
                AuthSource::none(),
                &fixture.context,
            )
            .err()
            .unwrap();
            assert!(err.contains(&format!("{unused_letter}:\\")), "{err}");
        }

        // Drive-relative paths ("C:foo.exe", "C:sub") and bare drive shells ("C:") must fail.
        for bad_shell in ["C:", "C:foo.exe"] {
            assert!(record_with(
                "local",
                "local:drive-rel-exe",
                &json!({ "shell": bad_shell }),
                AuthSource::none(),
                &fixture.context,
            )
            .is_err());
        }
        assert!(record_with(
            "local",
            "local:drive-rel-cwd",
            &json!({ "shell": "powershell.exe", "cwd": "C:sub" }),
            AuthSource::none(),
            &fixture.context,
        )
        .is_err());

        // Dotted stem without ".exe" must append ".exe" rather than replacing ".v1".
        let dotted_payload = json!({
            "shell": fixture.root.join("tool.v1").to_string_lossy(),
        });
        let dotted_rec = record_with(
            "local",
            "local:dotted",
            &dotted_payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        assert_eq!(
            dotted_rec.frozen["shell"].as_str().unwrap(),
            no_ext_tool.to_string_lossy()
        );
    }

    #[test]
    fn invalid_cwd_and_missing_executable_fail_loudly_at_prepare_take_and_start() {
        let fixture = Fixture::new();
        let missing_cwd = fixture.root.join("does-not-exist");
        let err = record_with(
            "local",
            "local:missing-cwd",
            &json!({ "shell": "powershell.exe", "cwd": missing_cwd }),
            AuthSource::none(),
            &fixture.context,
        )
        .err()
        .unwrap();
        assert!(err.contains("startup directory"), "{err}");
        assert!(err.contains("does-not-exist"), "{err}");

        let file_cwd = fixture.root.join("plain-file");
        std::fs::write(&file_cwd, b"not-a-dir").unwrap();
        let file_err = record_with(
            "local",
            "local:file-cwd",
            &json!({ "shell": "powershell.exe", "cwd": file_cwd }),
            AuthSource::none(),
            &fixture.context,
        )
        .err()
        .unwrap();
        assert!(file_err.contains("not a directory"), "{file_err}");

        let missing_exe = fixture.root.join("missing.exe");
        let exe_err = record_with(
            "local",
            "local:missing-exe",
            &json!({ "shell": missing_exe }),
            AuthSource::none(),
            &fixture.context,
        )
        .err()
        .unwrap();
        assert!(
            exe_err.contains("startup executable not found"),
            "{exe_err}"
        );

        // Directory deleted between prepare and take fails in verify_local.
        let registry = Arc::new(Mutex::new(Gate::default()));
        let vanishing_cwd = fixture.root.join("vanish-dir");
        std::fs::create_dir(&vanishing_cwd).unwrap();
        let payload = json!({ "shell": "powershell.exe", "cwd": vanishing_cwd });
        let rec = record_with(
            "local",
            "local:vanish",
            &payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let resp = prepare_record(rec, &registry).unwrap();
        let ticket = resp["ticket"].as_str().unwrap();
        std::fs::remove_dir(&vanishing_cwd).unwrap();
        let consumed = consume_from(
            Arc::clone(&registry),
            "local",
            "local:vanish",
            ticket,
            &payload,
            &AuthSource::none(),
        )
        .unwrap();
        let take_err = verify_local(consumed).err().unwrap();
        assert!(take_err.contains("vanish-dir"), "{take_err}");

        // Directory deleted after verify_local right before LocalExecution::start
        // also fails inside start() without invoking spawn.
        let late_cwd = fixture.root.join("vanish-before-start");
        std::fs::create_dir(&late_cwd).unwrap();
        let late_payload = json!({ "shell": "powershell.exe", "cwd": late_cwd });
        let late_rec = record_with(
            "local",
            "local:vanish-start",
            &late_payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let late_ticket = prepare_record(late_rec, &registry).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        let exec = verify_local(
            consume_from(
                Arc::clone(&registry),
                "local",
                "local:vanish-start",
                &late_ticket,
                &late_payload,
                &AuthSource::none(),
            )
            .unwrap(),
        )
        .unwrap();
        std::fs::remove_dir(&late_cwd).unwrap();
        let spawned = Cell::new(false);
        let start_err = exec
            .start(|| {
                spawned.set(true);
                Ok(())
            })
            .err()
            .unwrap();
        assert!(!spawned.get());
        assert!(start_err.contains("vanish-before-start"), "{start_err}");
    }

    #[cfg(windows)]
    #[test]
    fn junction_cwd_and_executable_are_allowed() {
        let mut fixture = Fixture::new();
        let real_dir = fixture.root.join("real-target");
        std::fs::create_dir(&real_dir).unwrap();
        let linked_exe_target = real_dir.join("junc-shell.exe");
        std::fs::write(&linked_exe_target, b"junction-exe").unwrap();
        let link_dir = fixture.root.join("link-target");
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_dir.to_string_lossy(),
                &real_dir.to_string_lossy(),
            ])
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "mklink /J failed: {status}");
        fixture.junctions.push(link_dir.clone());

        let linked_exe = link_dir.join("junc-shell.exe");
        let payload = json!({ "shell": linked_exe, "cwd": link_dir });
        let rec = record_with(
            "local",
            "local:junction",
            &payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        assert_eq!(
            rec.frozen["shell"].as_str().unwrap(),
            linked_exe.to_string_lossy()
        );
        assert_eq!(
            rec.frozen["cwd"].as_str().unwrap(),
            link_dir.to_string_lossy()
        );
    }

    #[test]
    fn ssh_and_non_object_payloads_validate_strictly_without_challenges() {
        let fixture = Fixture::new();
        let registry = Mutex::new(Gate::default());
        assert!(record_with(
            "local",
            "local:null-payload",
            &Value::Null,
            AuthSource::none(),
            &fixture.context,
        )
        .is_err());

        // SSH preparation must succeed without requiring local Windows context lookups.
        let ssh_rec = make_record(
            "ssh",
            "ssh:owned-1",
            &json!({ "host": "192.0.2.10", "port": 22, "username": "fixture", "loginScripts": [] }),
            AuthSource::none(),
            || Err("local context should stay lazy for SSH".into()),
        )
        .unwrap();
        let resp = prepare_record(ssh_rec, &registry).unwrap();
        assert!(resp["ticket"].is_string());
        assert!(resp.get("challengeId").is_none());
    }

    #[test]
    fn ticket_is_one_use_owner_bound_payload_bound_and_cancellable() {
        let fixture = Fixture::new();
        let registry = Arc::new(Mutex::new(Gate::default()));
        let payload = json!({ "shell": fixture.program.clone(), "args": ["--one"] });
        let mint = |owner: &str| {
            let rec = record_with(
                "local",
                owner,
                &payload,
                AuthSource::none(),
                &fixture.context,
            )
            .unwrap();
            prepare_record(rec, &registry).unwrap()["ticket"]
                .as_str()
                .unwrap()
                .to_owned()
        };

        // Owner or payload mismatch fails closed and consumes the attempted ticket.
        let wrong_owner_ticket = mint("local:use");
        assert!(consume_from(
            Arc::clone(&registry),
            "local",
            "local:other",
            &wrong_owner_ticket,
            &payload,
            &AuthSource::none(),
        )
        .is_err());
        assert!(consume_from(
            Arc::clone(&registry),
            "local",
            "local:use",
            &wrong_owner_ticket,
            &payload,
            &AuthSource::none(),
        )
        .is_err());

        let tampered_ticket = mint("local:use");
        assert!(consume_from(
            Arc::clone(&registry),
            "local",
            "local:use",
            &tampered_ticket,
            &json!({ "shell": fixture.program.clone(), "args": ["--tampered"] }),
            &AuthSource::none(),
        )
        .is_err());
        assert!(consume_from(
            Arc::clone(&registry),
            "local",
            "local:use",
            &tampered_ticket,
            &payload,
            &AuthSource::none(),
        )
        .is_err());

        let ticket = mint("local:use");
        let exec = LocalExecution::from_consumed(
            consume_from(
                Arc::clone(&registry),
                "local",
                "local:use",
                &ticket,
                &payload,
                &AuthSource::none(),
            )
            .unwrap(),
        );
        // Replay of the same ticket fails.
        assert!(consume_from(
            Arc::clone(&registry),
            "local",
            "local:use",
            &ticket,
            &payload,
            &AuthSource::none(),
        )
        .is_err());
        let launched = Cell::new(false);
        assert!(exec
            .start(|| {
                launched.set(true);
                Ok(())
            })
            .is_ok());
        assert!(launched.get());
        // Cannot start twice under the same guard.
        assert!(exec.start(|| Ok(())).is_err());

        // Cancellation before prepare, after prepare, and before start blocks launch.
        registry.lock().cancel("local:pre-cancel").unwrap();
        let pre = record_with(
            "local",
            "local:pre-cancel",
            &payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        assert!(prepare_record(pre, &registry).is_err());

        let post = record_with(
            "local",
            "local:post-cancel",
            &payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let post_ticket = prepare_record(post, &registry).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(registry.lock().cancel("local:post-cancel").unwrap());
        assert!(consume_from(
            Arc::clone(&registry),
            "local",
            "local:post-cancel",
            &post_ticket,
            &payload,
            &AuthSource::none(),
        )
        .is_err());

        let mid = record_with(
            "ssh",
            "ssh:mid-cancel",
            &json!({ "host": "192.0.2.10", "port": 22, "username": "u", "loginScripts": [] }),
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let mid_ticket = prepare_record(mid, &registry).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        let mid_exec = SshExecution::from_consumed(
            consume_from(
                Arc::clone(&registry),
                "ssh",
                "ssh:mid-cancel",
                &mid_ticket,
                &json!({ "host": "192.0.2.10", "port": 22, "username": "u", "loginScripts": [] }),
                &AuthSource::none(),
            )
            .unwrap(),
        );
        let cancel_flag = mid_exec.cancel_flag();
        assert!(!cancel_flag.load(Ordering::Acquire));
        assert!(registry.lock().cancel("ssh:mid-cancel").unwrap());
        assert!(cancel_flag.load(Ordering::Acquire));
        assert!(mid_exec.start(|| Ok(())).is_err());
    }

    #[test]
    fn guard_drop_and_capacity_behave_cleanly() {
        let fixture = Fixture::new();
        let registry = Arc::new(Mutex::new(Gate::default()));
        let ssh_payload =
            json!({ "host": "192.0.2.10", "port": 22, "username": "u", "loginScripts": [] });
        let first = record_with(
            "ssh",
            "ssh:gen",
            &ssh_payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let first_ticket = prepare_record(first, &registry).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        let guard1 = SshExecution::from_consumed(
            consume_from(
                Arc::clone(&registry),
                "ssh",
                "ssh:gen",
                &first_ticket,
                &ssh_payload,
                &AuthSource::none(),
            )
            .unwrap(),
        );
        let second = record_with(
            "ssh",
            "ssh:gen",
            &ssh_payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let second_ticket = prepare_record(second, &registry).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        let guard2 = SshExecution::from_consumed(
            consume_from(
                Arc::clone(&registry),
                "ssh",
                "ssh:gen",
                &second_ticket,
                &ssh_payload,
                &AuthSource::none(),
            )
            .unwrap(),
        );
        drop(guard1);
        assert!(guard2.start(|| Ok(())).is_ok());

        // Overflowing MAX_CANCELLED must also cancel active in-flight guards without
        // letting repeated overflow calls extend an active lockout window.
        let active_rec = record_with(
            "ssh",
            "ssh:active-before-overflow",
            &ssh_payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        let active_ticket = prepare_record(active_rec, &registry).unwrap()["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        let active_guard = SshExecution::from_consumed(
            consume_from(
                Arc::clone(&registry),
                "ssh",
                "ssh:active-before-overflow",
                &active_ticket,
                &ssh_payload,
                &AuthSource::none(),
            )
            .unwrap(),
        );
        let active_cancel_flag = active_guard.cancel_flag();

        for i in 0..MAX_CANCELLED {
            registry.lock().cancel(&format!("ssh:cap-{i}")).unwrap();
        }
        registry.lock().cancel("ssh:cap-overflow").unwrap();
        let first_blocked_until = registry.lock().blocked_until;
        assert!(active_cancel_flag.load(Ordering::Acquire));
        assert!(active_guard.start(|| Ok(())).is_err());

        registry.lock().cancel("ssh:cap-overflow-repeat").unwrap();
        assert_eq!(registry.lock().blocked_until, first_blocked_until);

        let overflow_rec = record_with(
            "ssh",
            "ssh:after-overflow",
            &ssh_payload,
            AuthSource::none(),
            &fixture.context,
        )
        .unwrap();
        assert!(prepare_record(overflow_rec, &registry).is_err());
    }

    #[test]
    fn ssh_port_validation_rejects_out_of_range_values() {
        // Regression: `as u16` silently truncated 70000 to 4464, connecting to
        // the wrong port and reporting errors against it.
        assert_eq!(parse_ssh_port(&json!({ "port": 22 })).unwrap(), 22);
        assert_eq!(parse_ssh_port(&json!({ "port": 65535 })).unwrap(), 65535);
        // Missing / zero keeps the original message.
        assert_eq!(
            parse_ssh_port(&json!({})).unwrap_err(),
            "ssh-connect: missing or invalid port"
        );
        assert_eq!(
            parse_ssh_port(&json!({ "port": 0 })).unwrap_err(),
            "ssh-connect: missing or invalid port"
        );
        // Out of range: rejected, and the message names the user's own value.
        let err = parse_ssh_port(&json!({ "port": 70000 })).unwrap_err();
        assert!(
            err.contains("70000"),
            "error must name the input port: {err}"
        );
        let err = parse_ssh_port(&json!({ "port": 65536 })).unwrap_err();
        assert!(
            err.contains("65536"),
            "error must name the input port: {err}"
        );
    }
}
