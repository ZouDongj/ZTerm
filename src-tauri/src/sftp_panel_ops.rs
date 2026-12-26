use std::future::Future;
use std::sync::Arc;

/// Distinguishes transport-level failures (channel closed/dropped/timed out)
/// from server replies (Status, Limited, UnexpectedPacket), which prove the
/// SFTP channel itself is still alive and responsive.
pub fn sftp_channel_died(e: &russh_sftp::client::error::Error) -> bool {
    !matches!(
        e,
        russh_sftp::client::error::Error::Status(_)
            | russh_sftp::client::error::Error::Limited(_)
            | russh_sftp::client::error::Error::UnexpectedPacket
    )
}

/// Returns `true` only when `russh-sftp` proves the request bytes never left
/// `RawSftpSession::tx` (the client stream was already closed before `tx.send`,
/// or `tx.send` failed before enqueueing). Timeouts, I/O errors, and
/// post-send drops ("sender dropped", EOF, etc.) are NOT provably unsent.
pub fn sftp_request_provably_unsent(e: &russh_sftp::client::error::Error) -> bool {
    match e {
        russh_sftp::client::error::Error::UnexpectedBehavior(msg) => {
            msg == "session closed" || msg.starts_with("SendError:")
        }
        _ => false,
    }
}

/// Operation replay class for panel SFTP commands: reads are idempotent and may
/// replay once on a rebuilt channel; mutations must never replay once transmitted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SftpOpKind {
    Read,
    Mutate,
}

/// Error returned by an SFTP operation closure together with channel health and
/// transmit certainty flags used to decide rebuild vs replay policy.
#[derive(Debug, Clone)]
pub struct SftpOpFailure {
    pub channel_dead: bool,
    pub provably_unsent: bool,
    pub message: String,
}

impl SftpOpFailure {
    pub fn sftp(e: russh_sftp::client::error::Error) -> Self {
        Self {
            channel_dead: sftp_channel_died(&e),
            provably_unsent: sftp_request_provably_unsent(&e),
            message: format!("{e}"),
        }
    }

    pub fn sftp_step(step: &str, e: russh_sftp::client::error::Error) -> Self {
        Self {
            channel_dead: sftp_channel_died(&e),
            provably_unsent: sftp_request_provably_unsent(&e),
            message: format!("{step}: {e}"),
        }
    }

    pub fn other(message: String) -> Self {
        Self {
            channel_dead: false,
            provably_unsent: false,
            message,
        }
    }
}

/// Map a panel directory read outcome `(resolved_path, entries)` to
/// `(emit_rebuilt_event, json_payload)` or an invoke error.
pub fn dir_read_outcome_payload<F>(
    outcome: SftpOpOutcome<(String, F)>,
    format_files: impl FnOnce(F) -> serde_json::Value,
) -> Result<(bool, serde_json::Value), String> {
    match outcome {
        SftpOpOutcome::Done((resolved_path, entries), rebuilt) => Ok((
            rebuilt,
            serde_json::json!({ "path": resolved_path, "files": format_files(entries) }),
        )),
        SftpOpOutcome::Failed(m) => Ok((false, serde_json::json!({ "error": m }))),
        SftpOpOutcome::Uncertain(message) => Ok((false, serde_json::json!({ "error": message }))),
        SftpOpOutcome::NoChannel(m) => Err(m),
    }
}

/// Map a panel mutation outcome to `(emit_rebuilt_event, json_payload)` or an
/// invoke error. `Uncertain` suppresses `sftp-channel-rebuilt` so its frontend
/// toast listener cannot asynchronously overwrite the uncertain warning toast.
pub fn mutation_outcome_payload(
    outcome: SftpOpOutcome<()>,
) -> Result<(bool, serde_json::Value), String> {
    match outcome {
        SftpOpOutcome::Done(_, rebuilt) => Ok((rebuilt, serde_json::json!({ "ok": true }))),
        SftpOpOutcome::Uncertain(message) => Ok((
            false,
            serde_json::json!({ "error": message, "uncertain": true }),
        )),
        SftpOpOutcome::Failed(m) => Ok((false, serde_json::json!({ "error": m }))),
        SftpOpOutcome::NoChannel(m) => Err(m),
    }
}

/// Outcome of executing a panel SFTP operation with channel-death recovery.
#[derive(Debug)]
pub enum SftpOpOutcome<T> {
    Done(T, bool),
    Failed(String),
    Uncertain(String),
    NoChannel(String),
}

/// Format an explicit uncertainty error when a mutation fails after leaving the
/// client (`Timeout`, I/O error, or dropped channel mid-flight).
pub fn format_uncertain_mutation_error(op_name: &str, first_err: &str) -> String {
    format!(
        "{op_name} outcome uncertain (request may already have reached the remote server): {first_err}"
    )
}

/// Run an SFTP operation against `cached`, rebuilding the channel once when it
/// fails at the transport level. Reads always retry once on the rebuilt channel;
/// mutations retry ONLY when `provably_unsent` holds, otherwise immediately
/// evicting `cached` and returning `SftpOpOutcome::Uncertain` without waiting
/// on an extra `reopen` round-trip (the next operation reopens lazily). Any
/// dead `cached` or `fresh` channel observed at transport failure is passed to
/// `evict` so callers never leave a dead channel cached.
pub async fn run_sftp_op_with_rebuild<T, F, Fut, R, RFut>(
    kind: SftpOpKind,
    op_name: &str,
    cached: Arc<russh_sftp::client::SftpSession>,
    evict: impl Fn(&Arc<russh_sftp::client::SftpSession>),
    reopen: R,
    op: F,
) -> SftpOpOutcome<T>
where
    F: Fn(Arc<russh_sftp::client::SftpSession>) -> Fut,
    Fut: Future<Output = Result<T, SftpOpFailure>>,
    R: FnOnce() -> RFut,
    RFut: Future<Output = Result<Arc<russh_sftp::client::SftpSession>, String>>,
{
    let first = match op(cached.clone()).await {
        Ok(v) => return SftpOpOutcome::Done(v, false),
        Err(e) => e,
    };
    if !first.channel_dead {
        return SftpOpOutcome::Failed(first.message);
    }

    evict(&cached);

    if kind == SftpOpKind::Mutate && !first.provably_unsent {
        return SftpOpOutcome::Uncertain(format_uncertain_mutation_error(op_name, &first.message));
    }

    let fresh = match reopen().await {
        Ok(s) => s,
        Err(m) => return SftpOpOutcome::NoChannel(m),
    };
    match op(fresh.clone()).await {
        Ok(v) => SftpOpOutcome::Done(v, true),
        Err(e) => {
            if e.channel_dead {
                evict(&fresh);
            }
            if kind == SftpOpKind::Mutate && e.channel_dead && !e.provably_unsent {
                SftpOpOutcome::Uncertain(format_uncertain_mutation_error(op_name, &e.message))
            } else {
                SftpOpOutcome::Failed(e.message)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::client::error::Error as SftpError;
    use russh_sftp::protocol::{Status, StatusCode};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[derive(Default)]
    struct DummySftpServer;

    impl russh_sftp::server::Handler for DummySftpServer {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }
    }

    async fn dummy_session() -> Arc<russh_sftp::client::SftpSession> {
        let (client_side, server_side) = tokio::io::duplex(4096);
        tokio::spawn(russh_sftp::server::run(server_side, DummySftpServer));
        Arc::new(
            russh_sftp::client::SftpSession::new(client_side)
                .await
                .unwrap(),
        )
    }

    #[test]
    fn classifies_channel_death_and_provably_unsent_precisely() {
        let status = Status {
            id: 1,
            status_code: StatusCode::NoSuchFile,
            error_message: "no such file".into(),
            language_tag: String::new(),
        };
        for live in [
            SftpError::Status(status),
            SftpError::Limited("packet exceeds server limit".into()),
            SftpError::UnexpectedPacket,
        ] {
            assert!(!sftp_channel_died(&live));
            assert!(!sftp_request_provably_unsent(&live));
        }

        for pre_send in [
            SftpError::UnexpectedBehavior("session closed".into()),
            SftpError::UnexpectedBehavior("SendError: channel closed".into()),
        ] {
            assert!(sftp_channel_died(&pre_send));
            assert!(sftp_request_provably_unsent(&pre_send));
        }

        for ambiguous in [
            SftpError::Timeout,
            SftpError::IO("broken pipe".into()),
            SftpError::UnexpectedBehavior("sender dropped".into()),
            SftpError::UnexpectedBehavior("RecvError: closed".into()),
            SftpError::UnexpectedBehavior("Packet 7 for unknown recipient".into()),
        ] {
            assert!(sftp_channel_died(&ambiguous));
            assert!(!sftp_request_provably_unsent(&ambiguous));
        }
    }

    #[tokio::test]
    async fn mutate_timeout_evicts_and_returns_uncertain_without_reopen_or_replay() {
        let cached = dummy_session().await;
        let fresh = dummy_session().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let evicted = Arc::new(AtomicBool::new(false));
        let reopens = Arc::new(AtomicUsize::new(0));

        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            cached,
            |_| {
                evicted.store(true, Ordering::SeqCst);
            },
            {
                let fresh = fresh.clone();
                let reopens = reopens.clone();
                move || async move {
                    reopens.fetch_add(1, Ordering::SeqCst);
                    Ok::<_, String>(fresh)
                }
            },
            {
                let calls = calls.clone();
                move |_| {
                    let calls = calls.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Err::<(), _>(SftpOpFailure::sftp(SftpError::Timeout))
                    }
                }
            },
        )
        .await;

        assert!(evicted.load(Ordering::SeqCst));
        assert_eq!(
            reopens.load(Ordering::SeqCst),
            0,
            "must return Uncertain without blocking on reopen"
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "mutation must never replay after Timeout"
        );
        match outcome {
            SftpOpOutcome::Uncertain(message) => {
                assert!(message.contains("remove"));
                assert!(message.contains("Timeout"));
            }
            other => panic!("expected Uncertain, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn mutate_ambiguous_post_send_errors_return_uncertain_without_reopen_or_replay() {
        for err in [
            SftpError::IO("unexpected eof".into()),
            SftpError::UnexpectedBehavior("sender dropped".into()),
        ] {
            let cached = dummy_session().await;
            let fresh = dummy_session().await;
            let calls = Arc::new(AtomicUsize::new(0));
            let evicted = Arc::new(AtomicBool::new(false));
            let reopens = Arc::new(AtomicUsize::new(0));
            let outcome = run_sftp_op_with_rebuild(
                SftpOpKind::Mutate,
                "rename",
                cached,
                |_| {
                    evicted.store(true, Ordering::SeqCst);
                },
                {
                    let reopens = reopens.clone();
                    let fresh = fresh.clone();
                    move || async move {
                        reopens.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, String>(fresh)
                    }
                },
                {
                    let calls = calls.clone();
                    move |_| {
                        let calls = calls.clone();
                        let failure = SftpOpFailure::sftp(err.clone());
                        async move {
                            calls.fetch_add(1, Ordering::SeqCst);
                            Err::<(), _>(failure)
                        }
                    }
                },
            )
            .await;
            assert!(evicted.load(Ordering::SeqCst));
            assert_eq!(reopens.load(Ordering::SeqCst), 0);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert!(matches!(outcome, SftpOpOutcome::Uncertain(_)));
        }
    }

    #[tokio::test]
    async fn mutate_provably_unsent_rebuilds_and_runs_once_and_flags_retry_timeout() {
        let cached = dummy_session().await;
        let fresh = dummy_session().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "mkdir",
            cached.clone(),
            |_| {},
            || {
                let fresh = fresh.clone();
                async move { Ok::<_, String>(fresh) }
            },
            {
                let calls = calls.clone();
                let fresh_ptr = Arc::as_ptr(&fresh);
                move |sftp| {
                    let calls = calls.clone();
                    let is_fresh = Arc::as_ptr(&sftp) == fresh_ptr;
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        if !is_fresh {
                            Err(SftpOpFailure::sftp(SftpError::UnexpectedBehavior(
                                "session closed".into(),
                            )))
                        } else {
                            Ok(())
                        }
                    }
                }
            },
        )
        .await;
        assert!(matches!(outcome, SftpOpOutcome::Done((), true)));
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // If the first transmission on the rebuilt channel then times out,
        // evict the fresh dead channel too and return Uncertain.
        let fresh_retry = dummy_session().await;
        let retry_calls = Arc::new(AtomicUsize::new(0));
        let evicted_ptrs = std::sync::Mutex::new(Vec::<usize>::new());
        let outcome_retry_timeout = run_sftp_op_with_rebuild(
            SftpOpKind::Mutate,
            "remove",
            cached.clone(),
            |dead| {
                evicted_ptrs
                    .lock()
                    .unwrap()
                    .push(Arc::as_ptr(dead) as usize);
            },
            || {
                let fresh_retry = fresh_retry.clone();
                async move { Ok::<_, String>(fresh_retry) }
            },
            {
                let fresh_ptr = Arc::as_ptr(&fresh_retry);
                let retry_calls = retry_calls.clone();
                move |sftp| {
                    let retry_calls = retry_calls.clone();
                    let is_fresh = Arc::as_ptr(&sftp) == fresh_ptr;
                    async move {
                        retry_calls.fetch_add(1, Ordering::SeqCst);
                        if !is_fresh {
                            Err::<(), _>(SftpOpFailure::sftp(SftpError::UnexpectedBehavior(
                                "SendError: closed".into(),
                            )))
                        } else {
                            Err::<(), _>(SftpOpFailure::sftp(SftpError::Timeout))
                        }
                    }
                }
            },
        )
        .await;
        assert_eq!(retry_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            *evicted_ptrs.lock().unwrap(),
            vec![
                Arc::as_ptr(&cached) as usize,
                Arc::as_ptr(&fresh_retry) as usize
            ]
        );
        match outcome_retry_timeout {
            SftpOpOutcome::Uncertain(message) => {
                assert!(message.contains("remove"));
                assert!(message.contains("Timeout"));
            }
            other => panic!("expected Uncertain, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn read_timeout_still_rebuilds_and_retries_once() {
        let cached = dummy_session().await;
        let fresh = dummy_session().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let fresh_ptr = Arc::as_ptr(&fresh);
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "readdir",
            cached,
            |_| {},
            || {
                let fresh = fresh.clone();
                async move { Ok::<_, String>(fresh) }
            },
            {
                let calls = calls.clone();
                move |sftp| {
                    let calls = calls.clone();
                    let is_fresh = Arc::as_ptr(&sftp) == fresh_ptr;
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        if !is_fresh {
                            Err(SftpOpFailure::sftp(SftpError::Timeout))
                        } else {
                            Ok("ok")
                        }
                    }
                }
            },
        )
        .await;
        assert!(matches!(outcome, SftpOpOutcome::Done("ok", true)));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn read_retry_channel_dead_evicts_fresh_channel_and_returns_failed() {
        let cached = dummy_session().await;
        let fresh = dummy_session().await;
        let calls = Arc::new(AtomicUsize::new(0));
        let evicted_ptrs = std::sync::Mutex::new(Vec::<usize>::new());
        let outcome = run_sftp_op_with_rebuild(
            SftpOpKind::Read,
            "readdir",
            cached.clone(),
            |dead| {
                evicted_ptrs
                    .lock()
                    .unwrap()
                    .push(Arc::as_ptr(dead) as usize);
            },
            {
                let fresh = fresh.clone();
                move || async move { Ok::<_, String>(fresh) }
            },
            {
                let calls = calls.clone();
                move |_| {
                    let calls = calls.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Err::<(), _>(SftpOpFailure::sftp(SftpError::Timeout))
                    }
                }
            },
        )
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            *evicted_ptrs.lock().unwrap(),
            vec![Arc::as_ptr(&cached) as usize, Arc::as_ptr(&fresh) as usize]
        );
        assert!(matches!(outcome, SftpOpOutcome::Failed(ref m) if m.contains("Timeout")));
    }

    #[test]
    fn mutation_outcome_payload_formats_all_variants_and_suppresses_rebuilt_toast_on_uncertain() {
        let (emit_done, payload_done) =
            mutation_outcome_payload(SftpOpOutcome::Done((), true)).unwrap();
        assert!(emit_done);
        assert_eq!(payload_done, serde_json::json!({ "ok": true }));

        let (emit_uncertain, payload_uncertain) =
            mutation_outcome_payload(SftpOpOutcome::Uncertain("remove uncertain".into())).unwrap();
        assert!(!emit_uncertain);
        assert_eq!(
            payload_uncertain,
            serde_json::json!({ "error": "remove uncertain", "uncertain": true })
        );

        let (emit_failed, payload_failed) =
            mutation_outcome_payload(SftpOpOutcome::Failed("Permission denied".into())).unwrap();
        assert!(!emit_failed);
        assert_eq!(
            payload_failed,
            serde_json::json!({ "error": "Permission denied" })
        );

        assert_eq!(
            mutation_outcome_payload(SftpOpOutcome::NoChannel("no sftp".into())).unwrap_err(),
            "no sftp"
        );
    }

    #[test]
    fn dir_read_outcome_payload_formats_all_variants() {
        let (emit_done, payload_done) = dir_read_outcome_payload(
            SftpOpOutcome::Done(("/home/alice".to_string(), vec!["a.txt"]), true),
            |files| serde_json::json!(files),
        )
        .unwrap();
        assert!(emit_done);
        assert_eq!(
            payload_done,
            serde_json::json!({ "path": "/home/alice", "files": ["a.txt"] })
        );

        let (emit_uncertain, payload_uncertain) = dir_read_outcome_payload(
            SftpOpOutcome::<(String, Vec<&str>)>::Uncertain("readdir uncertain".into()),
            |files| serde_json::json!(files),
        )
        .unwrap();
        assert!(!emit_uncertain);
        assert_eq!(
            payload_uncertain,
            serde_json::json!({ "error": "readdir uncertain" })
        );

        let (emit_failed, payload_failed) = dir_read_outcome_payload(
            SftpOpOutcome::<(String, Vec<&str>)>::Failed("Permission denied".into()),
            |files| serde_json::json!(files),
        )
        .unwrap();
        assert!(!emit_failed);
        assert_eq!(
            payload_failed,
            serde_json::json!({ "error": "Permission denied" })
        );

        assert_eq!(
            dir_read_outcome_payload(
                SftpOpOutcome::<(String, Vec<&str>)>::NoChannel("no sftp".into()),
                |files| serde_json::json!(files),
            )
            .unwrap_err(),
            "no sftp"
        );
    }
}
