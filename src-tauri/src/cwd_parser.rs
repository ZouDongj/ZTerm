// Terminal OSC 7 / OSC 1337 CurrentDir parser and rolling chunk window.
//
// Precompiles both regexes once per process so SSH data-chunk readers do not
// allocate or compile patterns on hot output paths.

/// OSC 7 cwd report pattern (`ESC]7;file://host/path` + BEL/ST terminator).
const OSC7_CWD_PATTERN: &str = r"\x1b\]7;file://[^/\x07\x1b\\]*(/[^\x07\x1b\\]*?)(?:\x07|\x1b\\)";

/// OSC 1337 CurrentDir report pattern (`ESC]1337;CurrentDir=<path>` with an
/// optional `file://host` prefix, BEL/ST terminator).
const CURRENTDIR_1337_PATTERN: &str =
    r"\x1b\]1337;CurrentDir=(?:file://[^/\x07\x1b\\]*)?(/[^\x07\x1b\\]*?)(?:\x07|\x1b\\)";

// Compiled once: latest_cwd_report runs on every SSH data chunk, so the two
// regexes must not be rebuilt per chunk.
static OSC7_CWD_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(OSC7_CWD_PATTERN).expect("OSC7_CWD_PATTERN is a valid regex")
});
static CURRENTDIR_1337_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(CURRENTDIR_1337_PATTERN).expect("CURRENTDIR_1337_PATTERN is a valid regex")
});

/// Parse an OSC 7 cwd (`ESC]7;file://host/pathESC\`, as printed by _zt_cwd's
/// printf). Valid %XX escapes are decoded leniently, matching
/// latest_cwd_report: standard emitters percent-encode the file URI path, and
/// the built-in wrapper escapes each literal % to %25 so decoding is lossless.
/// Pure function for unit tests; returns the path (with leading /) of the
/// LATEST complete report — the reader feeds a rolling window that can retain
/// earlier reports — or None when unmatched.
#[cfg(test)]
pub(crate) fn parse_osc7_cwd(text: &str) -> Option<String> {
    let caps = OSC7_CWD_RE.captures_iter(text).last()?;
    caps.get(1).map(|g| percent_decode_loose(g.as_str()))
}

/// Parse an iTerm2 OSC 1337 CurrentDir (`ESC]1337;CurrentDir=<path>BEL` or `ST`).
/// fish ≥3.x emits this natively at every prompt (no shell integration needed),
/// making it the primary follow-cwd source under fish; iTerm2-style toolchains
/// often send the `file://host/path` variant. Pure function for unit tests;
/// returns the absolute path (without scheme/host) of the LATEST complete
/// report — the reader feeds a rolling window that can retain earlier
/// reports — or None when unmatched.
#[cfg(test)]
fn parse_1337_currentdir(text: &str) -> Option<String> {
    // path segment: up to the terminator; an optional file://[host] prefix is allowed (take from the first /)
    let caps = CURRENTDIR_1337_RE.captures_iter(text).last()?;
    let raw = caps.get(1)?.as_str();
    // fish prints $PWD verbatim (spaces unescaped); iTerm2 variants may %XX-encode, so decode where possible
    let decoded = percent_decode_loose(raw);
    if decoded.starts_with('/') {
        Some(decoded)
    } else {
        None
    }
}

/// Rolling cwd-report window update from the SSH reader loop (pure function
/// for unit tests; the reader keeps the per-session dedup + emit). Appends the
/// chunk to the persistent window, selects the cwd the window proves, and only
/// then trims the history: selection happens before the trim so a complete
/// report followed by a long burst of output is never silently dropped.
pub(crate) fn window_cwd_after(window: &mut String, text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    // Fast path: when neither the rolling tail nor the incoming chunk holds an
    // ESC byte, no OSC 7 or OSC 1337 sequence can start or complete here.
    if !window.contains('\x1b') && !text.contains('\x1b') {
        window.clear();
        return None;
    }
    window.push_str(text);
    let selected = latest_cwd_report(window);
    // UTF-8 byte length is an upper bound on char count, so short windows skip
    // walking chars entirely; long windows count chars only once.
    if window.len() > 1024 {
        let char_count = window.chars().count();
        if char_count > 1024 {
            let keep = window
                .char_indices()
                .nth(char_count - 512)
                .map(|(i, _)| i)
                .unwrap_or(0);
            window.drain(..keep);
        }
    }
    selected
}

/// The LATEST complete cwd report in the window, across both protocols (the
/// login wrapper's OSC 7 and fish's per-prompt 1337 CurrentDir). Reports never
/// overlap, so sequence start order equals emission order: the report that
/// starts latest is the newest, and older reports retained in the rolling
/// window must not shadow it. Both protocols decode valid %XX escapes
/// leniently (percent_decode_loose): standard emitters percent-encode the
/// file URI path, while the built-in wrapper escapes each literal % to %25 so
/// its reports stay lossless. Reports whose path is not absolute are skipped.
fn latest_cwd_report(window: &str) -> Option<String> {
    if !window.contains("\x1b]") {
        return None;
    }
    let mut best: Option<(usize, String)> = None;
    if window.contains("\x1b]7;") {
        for caps in OSC7_CWD_RE.captures_iter(window) {
            if let (Some(all), Some(path)) = (caps.get(0), caps.get(1)) {
                let decoded = percent_decode_loose(path.as_str());
                if decoded.starts_with('/')
                    && best.as_ref().is_none_or(|(pos, _)| all.start() > *pos)
                {
                    best = Some((all.start(), decoded));
                }
            }
        }
    }
    if window.contains("\x1b]1337;CurrentDir=") {
        for caps in CURRENTDIR_1337_RE.captures_iter(window) {
            if let (Some(all), Some(path)) = (caps.get(0), caps.get(1)) {
                let decoded = percent_decode_loose(path.as_str());
                if decoded.starts_with('/')
                    && best.as_ref().is_none_or(|(pos, _)| all.start() > *pos)
                {
                    best = Some((all.start(), decoded));
                }
            }
        }
    }
    best.map(|(_, path)| path)
}

/// Lenient %XX decoding: only valid percent escapes are decoded; invalid sequences pass through unchanged (a bare % is common in real paths).
fn percent_decode_loose(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            if i + 2 < bytes.len() {
                if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    out.push(hi * 16 + lo);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_osc7_bash_rc_wrapper_format() {
        // bash rc wrapper: _zt_cwd() { printf '\033]7;file://%s%s\033\\' "$HOSTNAME" "${PWD//\%/%25}"; }
        // output = ESC]7;file://myserver/home/userESC\
        let out = format!("\x1b]7;file://myserver/home/user\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/home/user"));
        // root directory
        let out = format!("\x1b]7;file://myserver/\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/"));
        // path with spaces/special characters
        let out = format!("\x1b]7;file://srv/opt/my app/logs\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/opt/my app/logs"));
        // wrapper escapes each literal % to %25; parsing decodes it back
        let out = format!("\x1b]7;file://srv/data/v2%2520final\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/data/v2%20final"));
        // standard-encoded emitter: %XX escapes (space) are decoded
        let out = format!("\x1b]7;file://host/home/my%20dir\x1b\\");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/home/my dir"));
    }

    #[test]
    fn parse_osc7_with_bel_terminator() {
        // Some terminal/OSC implementations terminate with BEL
        let out = format!("\x1b]7;file://host/var/log\x07");
        assert_eq!(parse_osc7_cwd(&out).as_deref(), Some("/var/log"));
    }

    #[test]
    fn parse_osc7_split_across_chunks() {
        // Sequence split across SSH data chunks: single-chunk matching must fail, the joined window must succeed
        let head = "\x1b]7;file://myserver/home/use";
        let tail = "r/project\x1b\\";
        assert_eq!(parse_osc7_cwd(head), None, "半截序列单独匹配必须失败");
        assert_eq!(parse_osc7_cwd(tail), None, "半截序列尾部单独匹配必须失败");
        let combined = format!("{head}{tail}");
        assert_eq!(
            parse_osc7_cwd(&combined).as_deref(),
            Some("/home/user/project")
        );
        // Also matches with plenty of preceding output (large-text scenario)
        let noisy = format!("ls output line\nanother\n{combined}");
        assert_eq!(
            parse_osc7_cwd(&noisy).as_deref(),
            Some("/home/user/project")
        );
    }

    #[test]
    fn latest_cwd_report_decodes_percent_encoded_osc7() {
        // Standard OSC 7 emitters (VTE/kitty/WezTerm shell integrations) send
        // an RFC 8089 file URI: spaces become %20 and CJK paths become UTF-8
        // %XX sequences. The tracked cwd must decode them, or every follow-cwd
        // SFTP operation targets the encoded string and misses the directory.
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://host/home/my%20dir\u{7}").as_deref(),
            Some("/home/my dir")
        );
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://host/home/user/%E4%B8%AD%E6%96%87\u{7}").as_deref(),
            Some("/home/user/中文")
        );
        // Unencoded third-party paths keep working verbatim (no %, no decoding).
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://srv/opt/my app/logs\u{7}").as_deref(),
            Some("/opt/my app/logs")
        );
        // A % not followed by two hex digits is a literal %, never decoded.
        assert_eq!(
            latest_cwd_report("\u{1b}]7;file://h/data/100%load\u{7}").as_deref(),
            Some("/data/100%load")
        );
    }

    #[test]
    fn osc7_wrapper_percent_escape_round_trips() {
        // The built-in _zt_cwd wrapper emits $PWD with each literal % escaped
        // to %25 (see cwd_wrapper_files), so a directory whose name really
        // contains %XX survives the parser's decoding: emit %25, decode back
        // to %. A raw %XX emitter is indistinguishable from an encoded one —
        // the same tradeoff percent_decode_loose already makes for OSC 1337.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]7;file://h/data/v2%2520final\u{7}").as_deref(),
            Some("/data/v2%20final")
        );
        // Spaces/UTF-8 stay verbatim in the wrapper output; decoding is a no-op.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]7;file://h/opt/my app/中文\u{7}").as_deref(),
            Some("/opt/my app/中文")
        );
    }

    #[test]
    fn parse_1337_currentdir_fish_native() {
        // fish ≥3.x emits this natively at every prompt
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/root\u{7}"),
            Some("/root".to_string())
        );
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/tmp\u{1b}\\"),
            Some("/tmp".to_string())
        );
        // Path with spaces: fish prints it verbatim, unescaped
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/opt/my app/logs\u{7}"),
            Some("/opt/my app/logs".to_string())
        );
        // iTerm2 file:// variant: strip scheme+host
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=file://box.local/var/log\u{7}"),
            Some("/var/log".to_string())
        );
        // %XX-encoded variant: decode it
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/home/my%20dir\u{7}"),
            Some("/home/my dir".to_string())
        );
        // A bare % is not decoded (common in real paths)
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=/data/100%load\u{7}"),
            Some("/data/100%load".to_string())
        );
        // Match amid noise
        assert_eq!(
            parse_1337_currentdir(&format!(
                "prompt ❯ some output\n\u{1b}]1337;CurrentDir=/srv\u{7}\nmore"
            )),
            Some("/srv".to_string())
        );
    }

    #[test]
    fn parse_1337_currentdir_no_match() {
        // No terminator (a cross-chunk sequence only matches after the upstream window join; a lone chunk must return None)
        assert_eq!(parse_1337_currentdir("\u{1b}]1337;CurrentDir=/root"), None);
        // Relative/empty paths are not accepted
        assert_eq!(
            parse_1337_currentdir("\u{1b}]1337;CurrentDir=relative\u{7}"),
            None
        );
        assert_eq!(parse_1337_currentdir("\u{1b}]1337;CurrentDir=\u{7}"), None);
        assert_eq!(parse_1337_currentdir("plain text"), None);
        assert_eq!(parse_1337_currentdir(""), None);
    }

    #[test]
    fn mixed_cwd_sequences_prefer_latest_position() {
        // The login wrapper's OSC 7 (/root) plus fish's per-prompt 1337 (/tmp):
        // with both in the window, the later-positioned 1337 must win (or_else short-circuiting would stick on the old value forever)
        let window = "\u{1b}]7;file://host/root\u{1b}\\\u{1b}]0;title\u{7}prompt\u{1b}]1337;CurrentDir=/tmp\u{7}";
        let osc7 = parse_osc7_cwd(window);
        let c1337 = parse_1337_currentdir(window);
        assert_eq!(osc7.as_deref(), Some("/root"));
        assert_eq!(c1337.as_deref(), Some("/tmp"));
        let pa = window.find("\u{1b}]7;file://").unwrap_or(0);
        let pb = window.find("\u{1b}]1337;CurrentDir=").unwrap_or(0);
        assert!(pb > pa, "1337 必须出现在更靠后的位置");
    }

    #[test]
    fn cwd_window_retained_osc7_reports_latest() {
        // Two prompts coalesced into one read (or an earlier report retained
        // across chunks): the rolling window holds BOTH complete OSC 7 reports.
        // The tracked cwd must be the LATEST one — first-match parsing returned
        // /old and the per-session dedup then suppressed the real /new change.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]7;file://h/old\u{7}user@h $ ").as_deref(),
            Some("/old")
        );
        assert_eq!(
            window_cwd_after(&mut w, "cd new\r\n\u{1b}]7;file://h/new\u{7}user@h $ ").as_deref(),
            Some("/new")
        );
    }

    #[test]
    fn cwd_window_retained_1337_reports_latest() {
        // Same shape under fish: two per-prompt 1337 CurrentDir reports retained.
        let mut w = String::new();
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]1337;CurrentDir=/old\u{7}❯ ").as_deref(),
            Some("/old")
        );
        assert_eq!(
            window_cwd_after(&mut w, "\u{1b}]1337;CurrentDir=/new\u{7}❯ ").as_deref(),
            Some("/new")
        );
    }

    #[test]
    fn cwd_window_retained_mixed_reports_latest() {
        // The login wrapper's OSC 7 plus fish's per-prompt 1337, several
        // reports retained: the NEWEST sequence by position must win no matter
        // which protocol it belongs to.
        let w1 =
            "\u{1b}]1337;CurrentDir=/a\u{7}\u{1b}]7;file://h/b\u{7}\u{1b}]1337;CurrentDir=/c\u{7}";
        assert_eq!(
            window_cwd_after(&mut String::new(), w1).as_deref(),
            Some("/c")
        );
        let w2 = "\u{1b}]7;file://h/a\u{7}\u{1b}]1337;CurrentDir=/b\u{7}\u{1b}]7;file://h/c\u{7}";
        assert_eq!(
            window_cwd_after(&mut String::new(), w2).as_deref(),
            Some("/c")
        );
    }

    #[test]
    fn cwd_window_large_trailing_output_keeps_report() {
        // A complete report followed by >512 chars of command output inside one
        // big chunk: the tail trim must not discard the newest report before
        // parsing (the cd would go untracked for that whole prompt cycle).
        let mut w = String::new();
        let mut chunk = String::from("\u{1b}]7;file://h/new\u{7}");
        chunk.push_str(&"x".repeat(1100));
        assert_eq!(window_cwd_after(&mut w, &chunk).as_deref(), Some("/new"));
    }

    #[test]
    fn cwd_window_split_sequence_joins_across_chunks() {
        // Cross-chunk join preserved through the rolling window: neither half
        // matches alone, the joined window does.
        let mut w = String::new();
        assert_eq!(window_cwd_after(&mut w, "noise\u{1b}]7;file://h/ho"), None);
        assert_eq!(
            window_cwd_after(&mut w, "me/user\u{7}$ ").as_deref(),
            Some("/home/user")
        );
    }

    #[test]
    fn parse_osc7_no_match_returns_none() {
        assert_eq!(parse_osc7_cwd("plain text"), None);
        assert_eq!(parse_osc7_cwd("\x1b]7;file://host"), None, "无终止符不匹配");
        assert_eq!(parse_osc7_cwd(""), None);
    }

    #[test]
    fn cwd_window_fast_path_skips_plain_text_and_preserves_split_esc() {
        let mut w = String::new();
        assert_eq!(window_cwd_after(&mut w, "ordinary log output\r\n"), None);
        assert!(
            w.is_empty(),
            "plain text without ESC should not grow window"
        );
        assert_eq!(
            window_cwd_after(&mut w, "\x1b[32mcolored output\x1b[0m\r\n"),
            None
        );
        // Split right between ESC and `]` across two chunks must still match.
        let mut split = String::new();
        assert_eq!(window_cwd_after(&mut split, "prompt\x1b"), None);
        assert_eq!(
            window_cwd_after(&mut split, "]7;file://host/var/log\x07$ ").as_deref(),
            Some("/var/log")
        );
    }
}
