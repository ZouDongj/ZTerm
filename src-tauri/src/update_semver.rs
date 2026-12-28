//! Strict SemVer 2.0.0 parsing and precedence comparisons for updater tags.

use std::cmp::Ordering;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SemVer {
    core: [u64; 3],
    pre: Vec<PreId>,
}

impl SemVer {
    pub(crate) fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PreId {
    Numeric(u64),
    Text(String),
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| compare_prerelease(&self.pre, &other.pre))
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn compare_prerelease(left: &[PreId], right: &[PreId]) -> Ordering {
    // SemVer 2.0.0 §11.3: a release without a pre-release suffix has higher
    // precedence than the same core with one.
    match (left.is_empty(), right.is_empty()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }
    for (a, b) in left.iter().zip(right) {
        let ordering = match (a, b) {
            (PreId::Numeric(a), PreId::Numeric(b)) => a.cmp(b),
            (PreId::Numeric(_), PreId::Text(_)) => Ordering::Less,
            (PreId::Text(_), PreId::Numeric(_)) => Ordering::Greater,
            (PreId::Text(a), PreId::Text(b)) => a.cmp(b),
        };
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    left.len().cmp(&right.len())
}

pub(crate) fn parse_semver(raw: &str) -> Result<SemVer, String> {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix('v')
        .or_else(|| raw.strip_prefix('V'))
        .unwrap_or(raw);
    if raw.is_empty() {
        return Err("empty version".to_string());
    }
    let (without_build, build) = match raw.split_once('+') {
        Some((version, build)) => (version, Some(build)),
        None => (raw, None),
    };
    if let Some(build) = build {
        if build.is_empty()
            || build.split('.').any(|identifier| {
                identifier.is_empty()
                    || !identifier
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-')
            })
        {
            return Err("invalid build metadata".to_string());
        }
    }
    let (core, prerelease) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return Err("version core must have one to three dot-separated numbers".to_string());
    }
    let mut numbers = [0u64; 3];
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            return Err("version core is not numeric".to_string());
        }
        if part.len() > 1 && part.starts_with('0') {
            return Err("version core numbers cannot have leading zeroes".to_string());
        }
        numbers[index] = part
            .parse::<u64>()
            .map_err(|_| "version number is too large".to_string())?;
    }
    let pre = match prerelease {
        None => Vec::new(),
        Some(value) => {
            if value.is_empty() {
                return Err("empty pre-release suffix".to_string());
            }
            let mut identifiers = Vec::new();
            for identifier in value.split('.') {
                if identifier.is_empty()
                    || !identifier
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-')
                {
                    return Err(format!("invalid pre-release identifier '{identifier}'"));
                }
                if identifier.chars().all(|c| c.is_ascii_digit()) {
                    if identifier.len() > 1 && identifier.starts_with('0') {
                        return Err("numeric pre-release identifiers cannot have leading zeroes"
                            .to_string());
                    }
                    identifiers.push(PreId::Numeric(
                        identifier
                            .parse::<u64>()
                            .map_err(|_| "pre-release number is too large".to_string())?,
                    ));
                } else {
                    identifiers.push(PreId::Text(identifier.to_string()));
                }
            }
            identifiers
        }
    };
    Ok(SemVer { core: numbers, pre })
}

/// Lenient comparison used by tests: an unparsable version on either side is
/// simply "not newer" (production checks use `version_newer_checked`).
#[cfg(test)]
fn version_newer(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Ok(current), Ok(latest)) => latest > current,
        _ => false,
    }
}

/// Strict comparison for the update check: a malformed release tag is a
/// visible error instead of a silent "already up to date".
pub fn version_newer_checked(current: &str, latest: &str) -> Result<bool, String> {
    let current =
        parse_semver(current).map_err(|e| format!("invalid current version '{current}': {e}"))?;
    let latest =
        parse_semver(latest).map_err(|e| format!("invalid release tag '{latest}': {e}"))?;
    Ok(latest > current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_orders_prereleases_before_the_release() {
        assert!(version_newer("1.2.5-dev.1", "1.2.5"));
        assert!(!version_newer("1.2.5", "1.2.5-dev.1"));
        assert!(version_newer("1.2.5-dev.1", "1.2.5-dev.2"));
        assert!(version_newer("1.2.5-alpha.2", "1.2.5-alpha.10"));
        assert!(version_newer("1.2.5-alpha", "1.2.5-alpha.1"));
        assert!(!version_newer("1.2.5+build.2", "1.2.5+build.1"));
        assert!(!version_newer("1.2.5", "1.2.5"));
        assert!(version_newer("1.0.5", "v1.0.6-beta.1"));
        assert!(!version_newer("1.0.5", "1.0.5-beta.1"));
    }

    #[test]
    fn semver_numeric_prerelease_identifiers_compare_numerically() {
        assert!(version_newer("1.0.0-rc.2", "1.0.0-rc.10"));
        assert!(!version_newer("1.0.0-rc.10", "1.0.0-rc.2"));
        assert!(version_newer("1.0.0-rc.1", "1.0.0"));
    }

    #[test]
    fn semver_rejects_malformed_tags_in_the_strict_path() {
        for tag in [
            "v",
            "1.2.x",
            "1.2.3.4",
            "1.2.3-",
            "1.2.3-?",
            "",
            "1..2",
            "1.2.3+",
            "1.2.3+abc..def",
            "1.2.3+abc+def",
            "01.2.3",
            "1.02.3",
            "1.2.03",
            "v01.0.0",
            "1.2.3-01",
            "1.2.3-alpha.01",
        ] {
            assert!(version_newer_checked("1.0.0", tag).is_err(), "{tag}");
        }
        // Single-digit zeroes remain valid core numbers.
        assert_eq!(version_newer_checked("0.1.0", "1.0.0").unwrap(), true);
        assert_eq!(version_newer_checked("1.0.0", "v1.0.1").unwrap(), true);
        // Build metadata is ignored for precedence but must still be valid.
        assert_eq!(
            version_newer_checked("1.0.0", "1.0.0+build.7").unwrap(),
            false
        );
    }

    #[test]
    fn version_newer_semver_core() {
        assert!(version_newer("1.0.5", "1.1.0"));
        assert!(version_newer("1.0.5", "v1.0.6"));
        assert!(version_newer("1.0.5", "2.0"));
        assert!(!version_newer("1.0.5", "1.0.5"));
        assert!(!version_newer("1.0.5", "v1.0.5"));
        assert!(!version_newer("1.0.5", "1.0.4"));
        // SemVer precedence: a pre-release is below its stable core, so
        // 1.0.6-beta.1 is newer than 1.0.5 but 1.0.5-beta.1 is older than 1.0.5.
        assert!(version_newer("1.0.5", "v1.0.6-beta.1"));
        assert!(!version_newer("1.0.5", "1.0.5-beta.1"));
        assert!(version_newer("1.0.5-beta.1", "1.0.5"));
        assert!(version_newer("1.0.5-beta.1", "1.0.5-beta.2"));
        // Two-component tag pads with zeros.
        assert!(version_newer("1.0.5", "1.1"));
        assert!(!version_newer("1.0.5", "1.0"));
    }
}
