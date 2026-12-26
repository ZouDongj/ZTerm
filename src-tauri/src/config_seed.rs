// Per-account config migration boundary helpers.
//
// Distinguishes account-local seed sources from external shared files and
// narrows external seed payloads to portable UI/bookmark preferences before
// atomic publication.

use serde_json::{Map, Value};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

/// Origin classification for a candidate startup seed configuration file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SeedOrigin {
    /// Source lives inside the current account's own directories.
    InAccount,
    /// Source lives outside the current account (or origin cannot be verified).
    External,
}

const EXTERNAL_SSH_PROFILE_STRING_KEYS: &[&str] =
    &["id", "name", "group", "host", "username", "user", "note"];

const EXTERNAL_APPEARANCE_STRING_KEYS: &[&str] = &[
    "fontFamily",
    "uiFont",
    "uiFallbackFont",
    "accentColor",
    "fallbackFont",
    "terminalScheme",
    "theme",
];

const EXTERNAL_APPEARANCE_FONT_WEIGHT_KEYS: &[&str] = &["fontWeight", "fontWeightBold"];

const EXTERNAL_APPEARANCE_NUMBER_KEYS: &[&str] =
    &["fontSize", "lineHeight", "minimumContrastRatio"];

const EXTERNAL_APPEARANCE_BOOL_KEYS: &[&str] = &[
    "uiFollowTerminal",
    "animations",
    "showStatusDot",
    "adaptiveTabWidth",
    "showStatusbar",
    "paneRing",
    "panelEdge",
    "sftpMaterial",
];

const EXTERNAL_TERMINAL_STRING_KEYS: &[&str] = &["cursor", "bell", "wordSeparators"];
const EXTERNAL_TERMINAL_NUMBER_KEYS: &[&str] = &["scrollback"];
const EXTERNAL_TERMINAL_BOOL_KEYS: &[&str] =
    &["cursorBlink", "autoCopy", "rightClickPaste", "smartCopy"];

const EXTERNAL_HIGHLIGHT_STRING_KEYS: &[&str] =
    &["id", "text", "foregroundColor", "backgroundColor"];

const EXTERNAL_HIGHLIGHT_BOOL_KEYS: &[&str] = &[
    "enabled",
    "isRegExp",
    "isCaseSensitive",
    "foreground",
    "background",
    "bold",
    "italic",
    "underline",
];

fn components_equal(a: Component<'_>, b: Component<'_>) -> bool {
    #[cfg(windows)]
    {
        match (a, b) {
            (Component::Prefix(pa), Component::Prefix(pb)) => {
                pa.as_os_str().to_string_lossy().to_lowercase()
                    == pb.as_os_str().to_string_lossy().to_lowercase()
            }
            (Component::RootDir, Component::RootDir) => true,
            (Component::CurDir, Component::CurDir) => true,
            (Component::ParentDir, Component::ParentDir) => true,
            (Component::Normal(na), Component::Normal(nb)) => {
                na.to_string_lossy().to_lowercase() == nb.to_string_lossy().to_lowercase()
            }
            _ => false,
        }
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn canonical_pair_is_within(child_canon: &Path, root_canon: &Path) -> bool {
    let child_comps: Vec<_> = child_canon.components().collect();
    let root_comps: Vec<_> = root_canon.components().collect();
    if child_comps.len() <= root_comps.len() {
        return false;
    }
    root_comps
        .iter()
        .zip(child_comps.iter())
        .all(|(a, b)| components_equal(*a, *b))
}

fn canonical_pairs_equal(a: &Path, b: &Path) -> bool {
    let a_comps: Vec<_> = a.components().collect();
    let b_comps: Vec<_> = b.components().collect();
    a_comps.len() == b_comps.len()
        && a_comps
            .iter()
            .zip(b_comps.iter())
            .all(|(ca, cb)| components_equal(*ca, *cb))
}

fn classify_canonical_origin(resolved_seed: &Path, anchor: &Path, target_dir: &Path) -> SeedOrigin {
    if let Ok(anchor_canon) = std::fs::canonicalize(anchor) {
        if canonical_pairs_equal(resolved_seed, &anchor_canon) {
            return SeedOrigin::InAccount;
        }
    }
    if let Ok(target_canon) = std::fs::canonicalize(target_dir) {
        if canonical_pair_is_within(resolved_seed, &target_canon) {
            return SeedOrigin::InAccount;
        }
    }
    if let Some(anchor_canon_dir) = anchor.parent().and_then(|d| std::fs::canonicalize(d).ok()) {
        if canonical_pair_is_within(resolved_seed, &anchor_canon_dir) {
            return SeedOrigin::InAccount;
        }
    }
    SeedOrigin::External
}

#[cfg(windows)]
fn final_path_for_open_file(file: &std::fs::File) -> std::io::Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use winapi::um::fileapi::GetFinalPathNameByHandleW;

    const FILE_NAME_NORMALIZED: u32 = 0x0;
    let raw = file.as_raw_handle() as winapi::um::winnt::HANDLE;
    let needed =
        unsafe { GetFinalPathNameByHandleW(raw, std::ptr::null_mut(), 0, FILE_NAME_NORMALIZED) };
    if needed == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut buf = vec![0u16; needed as usize + 1];
    let written = unsafe {
        GetFinalPathNameByHandleW(
            raw,
            buf.as_mut_ptr(),
            buf.len() as u32,
            FILE_NAME_NORMALIZED,
        )
    };
    if written == 0 || (written as usize) >= buf.len() {
        return Err(std::io::Error::last_os_error());
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(
        &buf[..written as usize],
    )))
}

/// Classify whether `seed` resolves inside the current account's anchor or
/// target directories. Fails closed (`External`) when resolution fails.
pub(crate) fn classify_seed_origin(seed: &Path, anchor: &Path, target_dir: &Path) -> SeedOrigin {
    if seed == anchor {
        return SeedOrigin::InAccount;
    }
    let Ok(resolved_seed) = std::fs::canonicalize(seed) else {
        return SeedOrigin::External;
    };
    classify_canonical_origin(&resolved_seed, anchor, target_dir)
}

/// Open `path` once, classify origin from the opened kernel handle (avoiding
/// open-vs-classify path rebinding), and read the file bytes from that same handle.
pub(crate) fn read_and_classify_seed_file(
    path: &Path,
    anchor: &Path,
    target_dir: &Path,
) -> std::io::Result<(SeedOrigin, Vec<u8>)> {
    let mut file = std::fs::File::open(path)?;
    #[cfg(windows)]
    let origin = match final_path_for_open_file(&file) {
        Ok(resolved) => classify_canonical_origin(&resolved, anchor, target_dir),
        Err(_) => SeedOrigin::External,
    };
    #[cfg(not(windows))]
    let origin = classify_seed_origin(path, anchor, target_dir);

    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok((origin, bytes))
}

fn is_finite_number(v: &Value) -> bool {
    v.as_f64().is_some_and(f64::is_finite)
}

fn insert_typed_keys(
    src: &Map<String, Value>,
    dst: &mut Map<String, Value>,
    keys: &[&str],
    pred: fn(&Value) -> bool,
) {
    for &key in keys {
        if let Some(value) = src.get(key).filter(|v| pred(v)) {
            dst.insert(key.to_string(), value.clone());
        }
    }
}

fn sanitize_appearance(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_APPEARANCE_STRING_KEYS,
        Value::is_string,
    );
    insert_typed_keys(raw, &mut out, EXTERNAL_APPEARANCE_FONT_WEIGHT_KEYS, |v| {
        v.is_string() || is_finite_number(v)
    });
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_APPEARANCE_NUMBER_KEYS,
        is_finite_number,
    );
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_APPEARANCE_BOOL_KEYS,
        Value::is_boolean,
    );
    out
}

fn sanitize_terminal(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_TERMINAL_STRING_KEYS,
        Value::is_string,
    );
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_TERMINAL_NUMBER_KEYS,
        is_finite_number,
    );
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_TERMINAL_BOOL_KEYS,
        Value::is_boolean,
    );
    // Preserve explicit opt-out because the renderer defaults `osc52 !== false` to enabled.
    if raw.get("osc52") == Some(&Value::Bool(false)) {
        out.insert("osc52".to_string(), Value::Bool(false));
    }
    out
}

fn sanitize_shortcuts(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in raw {
        if v.is_string() {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn sanitize_highlight_rule(raw: &Map<String, Value>) -> Option<Map<String, Value>> {
    if !raw
        .get("text")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    let mut out = Map::new();
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_HIGHLIGHT_STRING_KEYS,
        Value::is_string,
    );
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_HIGHLIGHT_BOOL_KEYS,
        Value::is_boolean,
    );
    if out.get("isRegExp") == Some(&Value::Bool(true)) {
        out.insert("enabled".to_string(), Value::Bool(false));
    }
    Some(out)
}

fn valid_ssh_port(v: &Value) -> bool {
    if let Some(n) = v.as_u64() {
        return (1..=65535).contains(&n);
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        return !trimmed.is_empty()
            && trimmed.bytes().all(|b| b.is_ascii_digit())
            && trimmed.parse::<u16>().is_ok_and(|p| p >= 1);
    }
    false
}

fn sanitize_ssh_profile_bookmark(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    insert_typed_keys(
        raw,
        &mut out,
        EXTERNAL_SSH_PROFILE_STRING_KEYS,
        Value::is_string,
    );
    if let Some(port) = raw.get("port").filter(|v| valid_ssh_port(v)) {
        out.insert("port".to_string(), port.clone());
    }
    out
}

/// Filter a parsed external configuration object to portable visual/shortcut/highlight
/// preferences and non-secret SSH bookmarks. Returns `None` for non-object roots.
pub(crate) fn sanitize_external_seed_value(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let mut out = Map::new();
    if let Some(version) = obj.get("version").filter(|v| is_finite_number(v)) {
        out.insert("version".to_string(), version.clone());
    }
    if let Some(appearance_obj) = obj.get("appearance").and_then(Value::as_object) {
        let filtered = sanitize_appearance(appearance_obj);
        if !filtered.is_empty() {
            out.insert("appearance".to_string(), Value::Object(filtered));
        }
    }
    if let Some(shortcuts_obj) = obj.get("shortcuts").and_then(Value::as_object) {
        let filtered = sanitize_shortcuts(shortcuts_obj);
        if !filtered.is_empty() {
            out.insert("shortcuts".to_string(), Value::Object(filtered));
        }
    }
    if let Some(rules_list) = obj.get("highlightRules").and_then(Value::as_array) {
        let filtered: Vec<Value> = rules_list
            .iter()
            .filter_map(Value::as_object)
            .filter_map(sanitize_highlight_rule)
            .map(Value::Object)
            .collect();
        if rules_list.is_empty() || !filtered.is_empty() {
            out.insert("highlightRules".to_string(), Value::Array(filtered));
        }
    }
    if let Some(enabled) = obj.get("highlightEnabled").filter(|v| v.is_boolean()) {
        out.insert("highlightEnabled".to_string(), enabled.clone());
    }
    if let Some(alt_disable) = obj
        .get("highlightAlternateDisable")
        .filter(|v| v.is_boolean())
    {
        out.insert("highlightAlternateDisable".to_string(), alt_disable.clone());
    }
    if let Some(terminal_obj) = obj.get("terminal").and_then(Value::as_object) {
        let filtered = sanitize_terminal(terminal_obj);
        if !filtered.is_empty() {
            out.insert("terminal".to_string(), Value::Object(filtered));
        }
    }
    if let Some(ssh_list) = obj.get("sshProfiles").and_then(Value::as_array) {
        let filtered: Vec<Value> = ssh_list
            .iter()
            .filter_map(Value::as_object)
            .map(sanitize_ssh_profile_bookmark)
            .filter(|entry| !entry.is_empty())
            .map(Value::Object)
            .collect();
        if ssh_list.is_empty() || !filtered.is_empty() {
            out.insert("sshProfiles".to_string(), Value::Array(filtered));
        }
    }
    Some(Value::Object(out))
}

/// Parse UTF-8 (stripping an optional BOM) and sanitize an external seed payload.
/// Returns `None` for invalid UTF-8, invalid JSON, non-objects, or payloads that
/// retain zero fields after filtering so callers can fall through to recovery mirrors.
pub(crate) fn prepare_external_seed_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(bytes).ok()?;
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw = serde_json::from_str::<Value>(trimmed).ok()?;
    let sanitized = sanitize_external_seed_value(&raw)?;
    if sanitized.as_object().is_none_or(Map::is_empty) {
        return None;
    }
    serde_json::to_vec_pretty(&sanitized).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    fn seed_test_dir(name: &str) -> PathBuf {
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .canonicalize()
            .unwrap();
        let root = checkout.join("artifacts/e2e-tmp");
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = root.join(format!("zterm-seed-{}-{name}-{seq}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_external_seed_keeps_portable_preferences_and_drops_execution_and_secret_fields() {
        let raw = json!({
            "version": 1,
            "appearance": {
                "fontFamily": "Consolas",
                "uiFont": "Segoe UI",
                "uiFallbackFont": "Microsoft YaHei UI",
                "uiFollowTerminal": false,
                "fontSize": 18,
                "lineHeight": 1.25,
                "fontWeight": "450",
                "fontWeightBold": 700,
                "accentColor": "#61afef",
                "fallbackFont": "Consolas",
                "terminalScheme": "obsidian",
                "theme": "dark",
                "animations": true,
                "showStatusDot": false,
                "adaptiveTabWidth": true,
                "showStatusbar": false,
                "paneRing": true,
                "panelEdge": false,
                "sftpMaterial": true,
                "minimumContrastRatio": 4.5,
                "startupDir": "D:/extra-startup",
                "defaultShell": "extra-shell",
                "updateProxy": "http://127.0.0.1:8888",
                "osc52": true,
                "extraAppearanceKey": "ignored"
            },
            "shortcuts": { "newTab": "Ctrl+T", "badShortcut": 123 },
            "highlightRules": [
                { "id": "h1", "text": "ERR", "enabled": true, "isRegExp": false, "foregroundColor": "#ff0000" },
                { "id": "h2", "text": "(ab)+", "enabled": true, "isRegExp": true, "bold": true }
            ],
            "highlightEnabled": false,
            "highlightAlternateDisable": true,
            "lastTabs": [{ "type": "local", "command": "cmd.exe" }],
            "profiles": [{ "id": "custom", "command": "pwsh.exe" }],
            "quickCommands": [{ "name": "whoami", "cmd": "whoami" }],
            "dataDir": "D:/shared-data",
            "window": { "width": 1200, "height": 800 },
            "extraTopLevel": "ignored",
            "terminal": {
                "cursor": "underline",
                "scrollback": 5000,
                "bell": "visual",
                "cursorBlink": false,
                "wordSeparators": " -",
                "autoCopy": true,
                "rightClickPaste": false,
                "smartCopy": true,
                "defaultShell": "custom-shell",
                "startupDir": "D:/work",
                "updateProxy": "http://127.0.0.1:9999",
                "osc52": false,
                "restoreLocalContent": true,
                "qcAutoEnter": true,
                "hiddenProfiles": ["cmd"],
                "unknownTerminalSetting": 42
            },
            "sshProfiles": [
                {
                    "id": "ssh_1",
                    "name": "Prod Bastion",
                    "group": "Prod",
                    "host": "10.0.0.5",
                    "port": 2222,
                    "username": "ops",
                    "user": "ops-alias",
                    "note": "main jumpbox",
                    "encryptedPassword": "v10:ciphertext",
                    "password": "plaintext-password",
                    "privateKeyPath": "C:/keys/id_ed25519",
                    "passphrase": "key-passphrase",
                    "encryptedPassphrase": "v10:key-ciphertext",
                    "loginScripts": [{ "expect": "Password:", "send": "secret" }],
                    "authType": "key",
                    "followCwd": true,
                    "clearOnConnect": false,
                    "extraProfileField": "ignored"
                }
            ]
        });

        let sanitized = sanitize_external_seed_value(&raw).expect("object config sanitizes");
        assert_eq!(sanitized["version"], 1);
        assert_eq!(sanitized["appearance"]["fontSize"], 18);
        assert_eq!(sanitized["appearance"]["fontWeightBold"], 700);
        assert_eq!(sanitized["appearance"]["minimumContrastRatio"], 4.5);
        assert!(sanitized["appearance"].get("startupDir").is_none());
        assert!(sanitized["appearance"].get("defaultShell").is_none());
        assert!(sanitized["appearance"].get("updateProxy").is_none());
        assert!(sanitized["appearance"].get("osc52").is_none());
        assert!(sanitized["appearance"].get("extraAppearanceKey").is_none());

        assert_eq!(sanitized["shortcuts"], json!({ "newTab": "Ctrl+T" }));
        assert_eq!(
            sanitized["highlightRules"],
            json!([
                { "id": "h1", "text": "ERR", "enabled": true, "isRegExp": false, "foregroundColor": "#ff0000" },
                { "id": "h2", "text": "(ab)+", "enabled": false, "isRegExp": true, "bold": true }
            ])
        );
        assert_eq!(sanitized["highlightEnabled"], false);
        assert_eq!(sanitized["highlightAlternateDisable"], true);

        assert!(sanitized.get("lastTabs").is_none());
        assert!(sanitized.get("profiles").is_none());
        assert!(sanitized.get("quickCommands").is_none());
        assert!(sanitized.get("dataDir").is_none());
        assert!(sanitized.get("window").is_none());
        assert!(sanitized.get("extraTopLevel").is_none());

        assert_eq!(
            sanitized["terminal"],
            json!({
                "cursor": "underline",
                "scrollback": 5000,
                "bell": "visual",
                "cursorBlink": false,
                "wordSeparators": " -",
                "autoCopy": true,
                "rightClickPaste": false,
                "smartCopy": true,
                "osc52": false
            })
        );

        assert_eq!(
            sanitized["sshProfiles"],
            json!([{
                "id": "ssh_1",
                "name": "Prod Bastion",
                "group": "Prod",
                "host": "10.0.0.5",
                "port": 2222,
                "username": "ops",
                "user": "ops-alias",
                "note": "main jumpbox"
            }])
        );
    }

    #[test]
    fn sanitize_external_seed_validates_types_and_osc52_truthiness() {
        let raw = json!({
            "version": "1",
            "appearance": { "fontSize": "large", "startupDir": "C:/bad", "animations": "yes" },
            "terminal": { "defaultShell": "cmd", "osc52": true, "scrollback": "not-num" },
            "shortcuts": { "open": 42 },
            "highlightEnabled": 1,
            "highlightAlternateDisable": "false",
            "highlightRules": [
                "not-an-object",
                { "id": "missing-text", "enabled": true },
                { "id": "empty-text", "text": "", "enabled": true }
            ],
            "sshProfiles": [
                "not-an-object",
                123,
                { "encryptedPassword": "v10:x", "loginScripts": [{ "send": "hi" }] },
                { "id": "ssh_2", "host": "192.0.2.10", "group": 999, "port": 70000, "password": "secret" },
                { "id": "ssh_3", "host": "192.0.2.11", "port": "2202", "group": "Lab" }
            ]
        });

        let sanitized = sanitize_external_seed_value(&raw).expect("sanitizes");
        assert!(sanitized.get("version").is_none());
        assert!(sanitized.get("appearance").is_none());
        assert!(sanitized.get("terminal").is_none());
        assert!(sanitized.get("shortcuts").is_none());
        assert!(sanitized.get("highlightEnabled").is_none());
        assert!(sanitized.get("highlightAlternateDisable").is_none());
        assert!(sanitized.get("highlightRules").is_none());
        assert_eq!(
            sanitized["sshProfiles"],
            json!([
                { "id": "ssh_2", "host": "192.0.2.10" },
                { "id": "ssh_3", "host": "192.0.2.11", "port": "2202", "group": "Lab" }
            ])
        );
    }

    #[test]
    fn prepare_external_seed_bytes_handles_bom_invalid_utf8_and_empty_sanitized_objects() {
        let with_bom = "\u{feff}{\"appearance\":{\"fontSize\":20},\"lastTabs\":[\"t1\"]}";
        let out_bytes = prepare_external_seed_bytes(with_bom.as_bytes()).expect("bom json parses");
        let parsed: Value = serde_json::from_slice(&out_bytes).unwrap();
        assert_eq!(parsed, json!({ "appearance": { "fontSize": 20 } }));

        assert!(prepare_external_seed_bytes(&[0xff, 0xfe, 0xfd]).is_none());
        assert!(prepare_external_seed_bytes(b"not-json").is_none());
        assert!(prepare_external_seed_bytes(b"[1, 2, 3]").is_none());
        assert!(prepare_external_seed_bytes(b"null").is_none());
        assert!(prepare_external_seed_bytes(b"42").is_none());
        assert!(prepare_external_seed_bytes(b"\"text\"").is_none());

        assert!(prepare_external_seed_bytes(
            br#"{"lastTabs":["a"],"profiles":[{"command":"cmd.exe"}],"appearance":{"startupDir":"D:/x"}}"#
        )
        .is_none());
    }

    #[test]
    fn classify_and_read_seed_file_distinguishes_in_account_external_and_missing_paths() {
        let root = seed_test_dir("origin");
        let anchor_dir = root.join("users/a/Roaming/ZTerm");
        let anchor = anchor_dir.join("config.json");
        let target_dir = root.join("users/a/Local/ZTerm");
        let in_target_legacy = target_dir.join("data/config.json");
        let in_anchor_legacy = anchor_dir.join("data/config.json");
        let external_legacy = root.join("install/data/config.json");
        let missing_dir = root.join("missing/Local/ZTerm");

        std::fs::create_dir_all(in_target_legacy.parent().unwrap()).unwrap();
        std::fs::create_dir_all(in_anchor_legacy.parent().unwrap()).unwrap();
        std::fs::create_dir_all(external_legacy.parent().unwrap()).unwrap();
        std::fs::write(&anchor, b"{\"anchor\":true}").unwrap();
        std::fs::write(&in_target_legacy, b"{\"target\":true}").unwrap();
        std::fs::write(&in_anchor_legacy, b"{\"anchor_dir\":true}").unwrap();
        std::fs::write(&external_legacy, b"{\"external\":true}").unwrap();

        assert_eq!(
            read_and_classify_seed_file(&anchor, &anchor, &target_dir).unwrap(),
            (SeedOrigin::InAccount, b"{\"anchor\":true}".to_vec())
        );
        assert_eq!(
            read_and_classify_seed_file(&in_target_legacy, &anchor, &target_dir).unwrap(),
            (SeedOrigin::InAccount, b"{\"target\":true}".to_vec())
        );
        assert_eq!(
            read_and_classify_seed_file(&in_anchor_legacy, &anchor, &target_dir).unwrap(),
            (SeedOrigin::InAccount, b"{\"anchor_dir\":true}".to_vec())
        );
        assert_eq!(
            read_and_classify_seed_file(&external_legacy, &anchor, &target_dir).unwrap(),
            (SeedOrigin::External, b"{\"external\":true}".to_vec())
        );
        assert_eq!(
            read_and_classify_seed_file(&external_legacy, &anchor, &missing_dir).unwrap(),
            (SeedOrigin::External, b"{\"external\":true}".to_vec())
        );
        assert_eq!(
            classify_seed_origin(&anchor, &anchor, &target_dir),
            SeedOrigin::InAccount
        );
        assert_eq!(
            classify_seed_origin(&external_legacy, &anchor, &target_dir),
            SeedOrigin::External
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn read_and_classify_seed_file_treats_junction_out_of_target_dir_as_external() {
        let root = seed_test_dir("junction-origin");
        let anchor = root.join("users/a/Roaming/ZTerm/config.json");
        let target_dir = root.join("users/a/Local/ZTerm");
        let outside_dir = root.join("shared/data");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::write(&outside_dir.join("config.json"), b"{}").unwrap();

        let junction = target_dir.join("data");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&outside_dir)
            .output()
            .expect("mklink executes");
        assert!(status.status.success(), "mklink /J failed: {status:?}");

        let via_junction = junction.join("config.json");
        assert_eq!(
            classify_seed_origin(&via_junction, &anchor, &target_dir),
            SeedOrigin::External
        );
        assert_eq!(
            read_and_classify_seed_file(&via_junction, &anchor, &target_dir).unwrap(),
            (SeedOrigin::External, b"{}".to_vec())
        );

        std::fs::remove_dir(&junction).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }
}
