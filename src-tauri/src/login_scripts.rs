// SSH login expectation/auto-answer queue.
//
// Parses stored login scripts, unescapes control sequences, and matches prompt
// patterns across rolling SSH output chunks.

use serde_json::Value;

#[derive(Debug, Clone)]
pub(crate) struct LoginScript {
    expect: String,
    send: String,
    is_regex: bool,
    optional: bool,
    compiled_regex: Option<regex::Regex>,
}

impl LoginScript {
    fn new(expect: String, send: String, is_regex: bool, optional: bool) -> Self {
        let compiled_regex = if is_regex && !expect.is_empty() {
            regex::Regex::new(&expect).ok()
        } else {
            None
        };
        Self {
            expect,
            send,
            is_regex,
            optional,
            compiled_regex,
        }
    }

    fn matches(&self, data: &str) -> bool {
        if self.is_regex {
            self.compiled_regex
                .as_ref()
                .is_some_and(|re| re.is_match(data))
        } else {
            data.contains(&self.expect)
        }
    }
}

pub(crate) fn parse_login_scripts(scripts_val: &Value) -> Vec<LoginScript> {
    let arr = match scripts_val.as_array() {
        Some(a) => a,
        None => return vec![],
    };
    arr.iter()
        .filter_map(|s| {
            let expect = s
                .get("expect")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let send = s
                .get("send")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if expect.is_empty() && send.is_empty() {
                return None;
            }
            Some(LoginScript::new(
                unescape(&expect),
                unescape(&send),
                s.get("isRegex").and_then(|v| v.as_bool()).unwrap_or(false),
                s.get("optional").and_then(|v| v.as_bool()).unwrap_or(false),
            ))
        })
        .collect()
}

fn ensure_newline(s: &str) -> String {
    if s.ends_with('\n') || s.ends_with('\r') {
        s.to_string()
    } else {
        format!("{}\n", s)
    }
}

fn unescape(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => result.push('\n'),
                Some('r') => result.push('\r'),
                Some('t') => result.push('\t'),
                Some('\\') => result.push('\\'),
                Some(other) => {
                    result.push('\\');
                    result.push(other);
                }
                None => result.push('\\'),
            }
        } else {
            result.push(c);
        }
    }
    result
}

/// Process terminal output against login scripts. Returns the texts to send
/// (possibly several: a matched step may be followed by due unconditional steps).
///
/// Queue semantics:
/// - A leading unconditional step (empty expect) fires immediately and is
///   removed: every conditional step before it has already matched, so it is
///   due regardless of the current output. (Previously these were skipped here
///   and, unless leading at connect time, never sent at all.)
/// - The first matching conditional step fires and is removed; any optional
///   steps skipped before it are dropped with it — their prompt can no longer
///   appear once a later prompt was answered.
/// - An optional step that does not match STAYS queued: its prompt may still
///   appear in a later chunk. (Previously a single miss discarded it, so
///   banner/MOTD chunking decided whether an optional step ever answered.)
/// - A required (non-optional) miss stops the scan: later steps wait for it.
fn feed_login_scripts(data: &str, scripts: &mut Vec<LoginScript>) -> Vec<String> {
    let mut sends = Vec::new();
    loop {
        if scripts.is_empty() {
            break;
        }
        if scripts[0].expect.is_empty() {
            sends.push(ensure_newline(&scripts[0].send));
            scripts.remove(0);
            continue;
        }
        // First matching conditional step: scan past optional misses, stop at
        // a required miss or an unconditional step (that one only fires at the head).
        let mut matched = None;
        for (i, s) in scripts.iter().enumerate() {
            if s.expect.is_empty() {
                break;
            }
            let is_match = s.matches(data);
            if is_match {
                matched = Some(i);
                break;
            }
            if !s.optional {
                break;
            }
        }
        match matched {
            Some(i) => {
                sends.push(ensure_newline(&scripts[i].send));
                // Drop the matched step and the optionals skipped before it.
                scripts.drain(0..=i);
            }
            None => break,
        }
    }
    sends
}

/// Execute all unconditional scripts (empty expect field) and return their send texts.
pub(crate) fn execute_unconditional(scripts: &mut Vec<LoginScript>) -> Vec<String> {
    let mut result = Vec::new();
    while !scripts.is_empty() {
        if scripts[0].expect.is_empty() {
            result.push(ensure_newline(&scripts[0].send));
            scripts.remove(0);
        } else {
            break;
        }
    }
    result
}

/// Quiet deadline for login-script retirement: once this much time passes
/// without a consumed step, whatever is still queued never matched its prompt
/// and stops auto-answering. Generous enough for slow banners/PAM between
/// prompts of a live login; every consumed step re-arms it.
pub(crate) const LOGIN_SCRIPT_RETIRE_TIMEOUT_MS: u64 = 30_000;

/// Feed one output chunk to the login-script queue through a cross-chunk tail
/// window. A prompt split across two SSH Data blocks is invisible to a
/// per-chunk match — neither chunk contains the whole expect string — so the
/// window joins the trailing bytes of previous chunks with the new text and
/// refeeds the joined tail to whatever is still queued. The chunk alone is fed
/// first (unchanged single-chunk semantics, ^-anchored regexes included);
/// only unmatched steps see the joined window. Afterwards the window shrinks
/// to one byte less than the longest still-queued expect: no queued step can
/// need more tail, and matched text cannot linger to re-trigger later steps.
pub(crate) fn feed_login_scripts_windowed(
    window: &mut String,
    text: &str,
    scripts: &mut Vec<LoginScript>,
) -> Vec<String> {
    let mut sends = feed_login_scripts(text, scripts);
    window.push_str(text);
    if !scripts.is_empty() {
        sends.extend(feed_login_scripts(window, scripts));
    }
    let keep = scripts
        .iter()
        .map(|s| s.expect.len())
        .max()
        .unwrap_or(0)
        .saturating_sub(1);
    if window.len() > keep {
        let mut cut = window.len() - keep;
        while !window.is_char_boundary(cut) {
            cut += 1;
        }
        window.drain(..cut);
    }
    sends
}

/// Retire the login-script queue (login complete, unmatched steps stop
/// auto-answering). Returns the expect strings of the still-required steps
/// for the visible notice — empty when only optional steps were left (their
/// miss is expected, nothing to report) — or None when nothing was queued.
pub(crate) fn retire_login_scripts(scripts: &mut Vec<LoginScript>) -> Option<Vec<String>> {
    if scripts.is_empty() {
        return None;
    }
    let missed_required: Vec<String> = scripts
        .iter()
        .filter(|s| !s.optional)
        .map(|s| s.expect.clone())
        .collect();
    scripts.clear();
    Some(missed_required)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn login_script_unescape() {
        assert_eq!(unescape(r"ls\n"), "ls\n");
        assert_eq!(unescape(r"a\tb\c"), "a\tb\\c");
        assert_eq!(unescape(r"no-escape"), "no-escape");
        assert_eq!(unescape("trailing\\"), "trailing\\");
    }

    #[test]
    fn login_script_ensure_newline() {
        assert_eq!(ensure_newline("cmd"), "cmd\n");
        assert_eq!(ensure_newline("cmd\n"), "cmd\n");
        assert_eq!(ensure_newline("cmd\r"), "cmd\r");
    }

    #[test]
    fn parse_login_scripts_filters_empty() {
        let val = json!([
            { "expect": "Password:", "send": "secret", "isRegex": false },
            { "expect": "", "send": "" }, // empty entries must be filtered out
            { "expect": "Are you sure?", "send": "y\n", "optional": true },
        ]);
        let scripts = parse_login_scripts(&val);
        assert_eq!(scripts.len(), 2);
        assert_eq!(scripts[0].expect, "Password:");
        assert_eq!(scripts[0].send, "secret");
        assert_eq!(scripts[1].expect, "Are you sure?");
        assert_eq!(scripts[1].send, "y\n");
        assert!(scripts[1].optional);
    }

    #[test]
    fn parse_login_scripts_non_array() {
        assert!(parse_login_scripts(&json!({"expect": "x"})).is_empty());
        assert!(parse_login_scripts(&json!(null)).is_empty());
    }

    fn script(expect: &str, send: &str) -> LoginScript {
        LoginScript::new(expect.into(), send.into(), false, false)
    }

    #[test]
    fn feed_login_scripts_contains_match_consumes_script() {
        let mut scripts = vec![script("Password:", "secret")];
        let sends = feed_login_scripts("Password: ", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(scripts.is_empty(), "matched script must be consumed");
    }

    #[test]
    fn feed_login_scripts_regex_match() {
        let mut scripts = vec![LoginScript::new(
            r"(\[sudo\] )?password.*".into(),
            "pw".into(),
            true,
            false,
        )];
        let sends = feed_login_scripts("[sudo] password for user:", &mut scripts);
        assert_eq!(sends, vec!["pw\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn feed_login_scripts_invalid_regex_is_no_match() {
        let mut scripts = vec![LoginScript::new(
            "([unclosed".into(),
            "x".into(),
            true,
            false,
        )];
        // An invalid regex counts as no match: no panic; a non-optional script stays for later output
        let sends = feed_login_scripts("anything", &mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 1);
    }

    #[test]
    fn feed_login_scripts_optional_miss_is_kept() {
        // Optional = "answer only if the prompt appears": a single miss must
        // NOT discard the step — SSH banner/MOTD chunking is arbitrary, so the
        // prompt may arrive in any later chunk.
        let mut scripts = vec![LoginScript::new(
            "NotPresent".into(),
            "x".into(),
            false,
            true,
        )];
        let sends = feed_login_scripts("Hello world", &mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 1, "optional script must survive a miss");
        // When its prompt finally appears, the optional step answers it.
        let sends = feed_login_scripts("NotPresent", &mut scripts);
        assert_eq!(sends, vec!["x\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn feed_login_scripts_later_required_match_drops_earlier_optional() {
        // The scan looks past an unmatched optional; when a later required step
        // matches, the skipped optional is dropped with it (its prompt can no
        // longer appear once a later prompt was answered).
        let mut scripts = vec![
            LoginScript::new("yes/no".into(), "yes".into(), false, true),
            script("Password:", "secret"),
        ];
        let sends = feed_login_scripts("Password:", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(
            scripts.is_empty(),
            "matched step and skipped optional must both go"
        );
    }

    #[test]
    fn feed_login_scripts_required_miss_kept_for_later_output() {
        let mut scripts = vec![script("Password:", "secret")];
        let sends = feed_login_scripts("Hello", &mut scripts);
        assert!(sends.is_empty());
        // Non-optional miss: keep the script and retry on the next output
        assert_eq!(scripts.len(), 1);
        let sends = feed_login_scripts("Password:", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn feed_login_scripts_fires_unconditional_step_once_due() {
        // An empty-expect step behind a conditional one fires right after that
        // conditional matched (e.g. "Password: -> password" then "-> df -h"):
        // previously the feed stage skipped it and it was never sent at all.
        let mut scripts = vec![script("Password:", "secret"), script("", "df -h")];
        let sends = feed_login_scripts("Password:", &mut scripts);
        assert_eq!(sends, vec!["secret\n", "df -h\n"]);
        assert!(
            scripts.is_empty(),
            "due unconditional step must be consumed"
        );
    }

    #[test]
    fn feed_login_scripts_unconditional_waits_for_preceding_conditional() {
        // While a preceding conditional step has not matched, the unconditional
        // step behind it is not due yet and stays queued.
        let mut scripts = vec![script("Password:", "secret"), script("", "df -h")];
        let sends = feed_login_scripts("Hello", &mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 2);
    }

    #[test]
    fn execute_unconditional_consumes_leading_empty_expects() {
        let mut scripts = vec![script("", "a"), script("", "b"), script("Password:", "c")];
        let sends = execute_unconditional(&mut scripts);
        assert_eq!(sends, vec!["a\n", "b\n"]);
        assert_eq!(scripts.len(), 1);
        assert_eq!(scripts[0].expect, "Password:");
    }

    #[test]
    fn execute_unconditional_no_op_when_no_leading_empty() {
        let mut scripts = vec![script("Password:", "c")];
        let sends = execute_unconditional(&mut scripts);
        assert!(sends.is_empty());
        assert_eq!(scripts.len(), 1);
    }

    #[test]
    fn windowed_feed_matches_prompt_split_across_chunks() {
        // A prompt split across two SSH Data blocks never matches a per-chunk
        // scan; the joined tail window must still answer it.
        let mut scripts = vec![script("Password:", "secret")];
        let mut window = String::new();
        assert!(
            feed_login_scripts_windowed(&mut window, "Welcome!\r\nPass", &mut scripts).is_empty()
        );
        let sends = feed_login_scripts_windowed(&mut window, "word: ", &mut scripts);
        assert_eq!(sends, vec!["secret\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_matches_split_across_three_chunks_despite_filler() {
        // Long filler in between proves the window is trimmed yet retains
        // enough tail: the split pattern still matches across three chunks.
        let mut scripts = vec![script("END:", "ok")];
        let mut window = String::new();
        assert!(
            feed_login_scripts_windowed(&mut window, &"x".repeat(500), &mut scripts).is_empty()
        );
        assert!(feed_login_scripts_windowed(&mut window, "EN", &mut scripts).is_empty());
        let sends = feed_login_scripts_windowed(&mut window, "D:", &mut scripts);
        assert_eq!(sends, vec!["ok\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_consumes_matched_text_no_refire() {
        // After a match the buffer is consumed: the same text arriving later
        // must not fire again (the step is gone and the window was drained).
        let mut scripts = vec![script("abc", "x")];
        let mut window = String::new();
        let sends = feed_login_scripts_windowed(&mut window, "zzabc", &mut scripts);
        assert_eq!(sends, vec!["x\n"]);
        let sends = feed_login_scripts_windowed(&mut window, "abc", &mut scripts);
        assert!(sends.is_empty());
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_keeps_chunk_start_semantics_for_anchored_regex() {
        // The chunk alone is still fed first: a ^-anchored regex keeps
        // matching at the chunk start exactly as before windowing.
        let mut scripts = vec![LoginScript::new(
            "^Password:".into(),
            "pw".into(),
            true,
            false,
        )];
        let mut window = String::new();
        let sends = feed_login_scripts_windowed(&mut window, "Password: ", &mut scripts);
        assert_eq!(sends, vec!["pw\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn windowed_feed_multibyte_expect_split_across_chunks() {
        // The window trim must never split a UTF-8 character: a multibyte
        // prompt split across chunks still matches.
        let mut scripts = vec![script("密码:", "x")];
        let mut window = String::new();
        assert!(feed_login_scripts_windowed(&mut window, "提示: 密", &mut scripts).is_empty());
        let sends = feed_login_scripts_windowed(&mut window, "码: ", &mut scripts);
        assert_eq!(sends, vec!["x\n"]);
        assert!(scripts.is_empty());
    }

    #[test]
    fn retire_login_scripts_reports_required_and_clears_all() {
        let mut scripts = vec![
            LoginScript::new("maybe".into(), "y".into(), false, true),
            script("Password:", "secret"),
        ];
        let missed = retire_login_scripts(&mut scripts).expect("queue was not empty");
        assert_eq!(
            missed,
            vec!["Password:"],
            "only required steps are reported"
        );
        assert!(scripts.is_empty(), "optional leftovers are retired too");
    }

    #[test]
    fn retire_login_scripts_optional_only_is_silent() {
        let mut scripts = vec![LoginScript::new("maybe".into(), "y".into(), false, true)];
        let missed = retire_login_scripts(&mut scripts).expect("queue was not empty");
        assert!(missed.is_empty(), "no required step: nothing to report");
        assert!(scripts.is_empty());
    }

    #[test]
    fn retire_login_scripts_empty_queue_is_noop() {
        let mut scripts: Vec<LoginScript> = vec![];
        assert!(retire_login_scripts(&mut scripts).is_none());
    }

    #[test]
    fn login_script_precompiled_regex_matches_and_rejects_invalid() {
        let mut scripts = parse_login_scripts(&json!([
            { "expect": r"^Login:\s*$", "send": "root", "isRegex": true, "optional": false },
            { "expect": "([broken", "send": "nope", "isRegex": true, "optional": true },
            { "expect": "Password:", "send": "pw", "isRegex": false, "optional": false },
        ]));
        assert_eq!(scripts.len(), 3);
        assert!(scripts[0].compiled_regex.is_some());
        assert!(scripts[1].compiled_regex.is_none());
        assert!(scripts[2].compiled_regex.is_none());
        assert_eq!(feed_login_scripts("Login: ", &mut scripts), vec!["root\n"]);
        // Invalid optional regex stays unmatched and is skipped once the required step matches.
        assert_eq!(feed_login_scripts("Password:", &mut scripts), vec!["pw\n"]);
        assert!(scripts.is_empty());
    }
}
