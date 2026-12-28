//! Per-account configuration and data directory resolution.

use std::path::PathBuf;

use serde_json::Value;

// ── Data directory resolution (per-account isolation, fail-closed) ──
// Anchor: %APPDATA%\ZTerm\config.json — holds the optional dataDir pointer
// (custom data dir) and acts as the fallback/mirror.
// Default data dir (no pointer): the current account's Local App Data
// (release builds) or the anchor dir (dev builds). The install directory is
// never the default: a per-machine install would make every account share
// one `<exe>/data` config. The legacy release copy beside the executable is
// only a one-time seed source for the account-local dir (see
// migrate_legacy_config).
// Every path is derived from AccountDirs, which fails closed when neither
// APPDATA nor HOME names an account profile: the current working directory
// or a shared temporary location must never become a configuration path.

/// The per-account directory roots every configuration path is derived from.
#[derive(Clone, Debug)]
pub(crate) struct AccountDirs {
    roaming_root: PathBuf,
    local_root: Option<PathBuf>,
}

impl AccountDirs {
    pub(crate) fn anchor_config_path(&self) -> PathBuf {
        self.roaming_root.join("ZTerm").join("config.json")
    }

    pub(crate) fn known_hosts_path(&self) -> PathBuf {
        self.roaming_root.join("ZTerm").join("known_hosts.json")
    }

    pub(crate) fn default_data_dir(&self) -> PathBuf {
        release_default_data_dir(self.local_root.as_deref(), &self.roaming_root)
    }

    // Resolve the effective data dir: anchor dataDir pointer first, else
    // default.
    pub(crate) fn resolve_data_dir(&self) -> PathBuf {
        let anchor = self.anchor_config_path();
        if anchor.exists() {
            if let Some(dir) = anchor_data_dir_pointer(&anchor) {
                return PathBuf::from(dir);
            }
        }
        self.default_data_dir()
    }

    pub(crate) fn config_path(&self) -> PathBuf {
        self.resolve_data_dir().join("config.json")
    }
}

pub(crate) fn account_dirs() -> Result<AccountDirs, String> {
    account_dirs_from(
        std::env::var_os("APPDATA").or_else(|| std::env::var_os("HOME")),
        account_local_app_data(),
    )
}

/// Split from the environment lookup for unit tests. An empty environment
/// value is no root at all: without a roaming root there is no anchor, no
/// pointer to read and no account-owned default dir, so the whole config
/// pipeline fails closed instead of touching a shared location.
pub(crate) fn account_dirs_from(
    roaming: Option<std::ffi::OsString>,
    local_root: Option<PathBuf>,
) -> Result<AccountDirs, String> {
    let roaming_root = roaming
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            "no per-account profile directory is available (APPDATA and HOME are unset)".to_string()
        })?;
    if !roaming_root.is_absolute() {
        return Err(
            "per-account profile directory must be an absolute path (APPDATA/HOME)".to_string(),
        );
    }
    if let Some(ref local) = local_root {
        if !local.is_absolute() {
            return Err("per-account local profile directory must be an absolute path".to_string());
        }
    }
    Ok(AccountDirs {
        roaming_root,
        local_root,
    })
}

#[cfg(all(windows, not(debug_assertions)))]
fn account_local_app_data() -> Option<PathBuf> {
    use winapi::um::knownfolders::FOLDERID_LocalAppData;
    crate::execution_trust::known_folder(&FOLDERID_LocalAppData)
        .map_err(|error| eprintln!("[zterm] account local app data unavailable: {error}"))
        .ok()
}

#[cfg(any(not(windows), debug_assertions))]
fn account_local_app_data() -> Option<PathBuf> {
    // Dev builds resolve no local-app-data root, so the account's roaming
    // anchor dir stays the default data dir — the historical dev behavior.
    None
}

/// The release default data dir follows the Windows account, not the install
/// location. Split from the known-folder lookup for unit tests; a missing
/// known folder falls back to the account's roaming profile dir — never to
/// the executable's directory.
fn release_default_data_dir(
    local_app_data: Option<&std::path::Path>,
    roaming_root: &std::path::Path,
) -> PathBuf {
    local_app_data.unwrap_or(roaming_root).join("ZTerm")
}

/// The anchor's custom dataDir pointer, when it parses to a non-empty string.
/// Tolerant by design (startup resolution), unlike set_data_dir's strict read.
pub(crate) fn anchor_data_dir_pointer(anchor: &std::path::Path) -> Option<String> {
    let content = std::fs::read_to_string(anchor).ok()?;
    let value = serde_json::from_str::<Value>(&content).ok()?;
    value
        .get("dataDir")?
        .as_str()
        .filter(|dir| !dir.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
pub(crate) fn config_test_dir(name: &str) -> PathBuf {
    let checkout = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .canonicalize()
        .unwrap();
    let root = checkout.join("artifacts/e2e-tmp");
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    assert!(
        root.starts_with(&checkout),
        "config fixtures must stay in the checkout"
    );
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = root.join(format!(
        "zterm-cfgtest-{}-{name}-{nonce}",
        std::process::id()
    ));
    std::fs::create_dir(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_default_data_dir_follows_the_account_not_the_install_dir() {
        // The release default must live in the account's Local App Data: on a
        // per-machine install (Program Files, shared by every account) the old
        // `<exe>/data` default made all accounts write one shared config. The
        // install directory is deliberately not an input to this function.
        let root = config_test_dir("release-default");
        let roaming = root.join("roaming");
        let account_a = root.join("users/a/AppData/Local");
        let account_b = root.join("users/b/AppData/Local");
        assert_eq!(
            release_default_data_dir(Some(&account_a), &roaming),
            account_a.join("ZTerm")
        );
        assert_eq!(
            release_default_data_dir(Some(&account_b), &roaming),
            account_b.join("ZTerm")
        );
        assert_ne!(
            release_default_data_dir(Some(&account_a), &roaming),
            release_default_data_dir(Some(&account_b), &roaming),
            "two accounts on one machine must never share a default data dir"
        );
        // A missing known folder falls back to the account's roaming profile,
        // never to a directory beside the executable.
        assert_eq!(
            release_default_data_dir(None, &roaming),
            roaming.join("ZTerm")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn account_dirs_fail_closed_without_a_profile_root() {
        let error = account_dirs_from(None, None).unwrap_err();
        assert!(
            error.to_lowercase().contains("account"),
            "the failure must name the missing account root: {error}"
        );
        // An empty environment value is no root at all.
        assert!(account_dirs_from(Some(std::ffi::OsString::new()), None).is_err());
        // A roaming root alone (no known folder) keeps every config path in
        // the account profile — never the working directory.
        let dirs =
            account_dirs_from(Some(std::ffi::OsString::from("P:/users/a/roaming")), None).unwrap();
        assert_eq!(
            dirs.anchor_config_path(),
            PathBuf::from("P:/users/a/roaming/ZTerm/config.json")
        );
        assert_eq!(
            dirs.default_data_dir(),
            PathBuf::from("P:/users/a/roaming/ZTerm")
        );
        // A local root routes the default data dir there; the anchor stays
        // in the roaming profile.
        let dirs = account_dirs_from(
            Some(std::ffi::OsString::from("P:/users/a/roaming")),
            Some(PathBuf::from("P:/users/a/local")),
        )
        .unwrap();
        assert_eq!(
            dirs.default_data_dir(),
            PathBuf::from("P:/users/a/local/ZTerm")
        );
        assert_eq!(
            dirs.anchor_config_path(),
            PathBuf::from("P:/users/a/roaming/ZTerm/config.json")
        );
    }

    #[test]
    fn account_dirs_reject_relative_profile_roots() {
        for bad in [
            ".",
            "./profile",
            "relative/roaming",
            "ZTerm",
            r"C:relative",
            r"\rooted",
        ] {
            let err = account_dirs_from(Some(std::ffi::OsString::from(bad)), None).unwrap_err();
            assert!(
                err.to_lowercase().contains("account"),
                "relative profile error must keep account context: {err}"
            );
        }
        let err = account_dirs_from(
            Some(std::ffi::OsString::from("P:/users/a/roaming")),
            Some(PathBuf::from("relative/local")),
        )
        .unwrap_err();
        assert!(err.to_lowercase().contains("account"));
    }
}
