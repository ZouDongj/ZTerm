use crate::sftp_panel_ops::SftpOpFailure;

fn strip_tilde_home_suffix(raw_path: &str) -> Option<&str> {
    raw_path
        .strip_prefix('~')
        .filter(|r| r.is_empty() || r.starts_with('/'))
}

/// Returns `true` only when `raw_path` addresses the remote user's own home
/// directory (`"~"` or `"~/..."`). Named-user paths (`"~otheruser"`), embedded
/// tildes (`"/tmp/~foo"`), and whitespace-padded inputs are never expanded.
pub fn needs_tilde_home_expansion(raw_path: &str) -> bool {
    strip_tilde_home_suffix(raw_path).is_some()
}

/// Expands `"~"` and `"~/..."` paths against `home_dir` without introducing
/// double slashes or trailing slashes, and leaves all other paths verbatim.
pub fn expand_tilde_path(raw_path: &str, home_dir: &str) -> String {
    let Some(suffix) = strip_tilde_home_suffix(raw_path) else {
        return raw_path.to_string();
    };
    let trimmed_home = home_dir.trim_end_matches('/');
    let base = if trimmed_home.is_empty() {
        "/"
    } else {
        trimmed_home
    };
    let remainder = suffix
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/");
    if remainder.is_empty() {
        return base.to_string();
    }
    if base == "/" {
        format!("/{remainder}")
    } else {
        format!("{base}/{remainder}")
    }
}

/// Resolves `raw_path` for `sftp_readdir`. Only `"~"` and `"~/..."` issue an
/// SFTP `REALPATH "."` request to look up the remote home directory; all other
/// paths return immediately with zero extra RPCs. Transport errors during
/// `canonicalize(".")` preserve `channel_dead` so `panel_sftp_read` can rebuild
/// once, while server `Status` replies fail explicitly without falling back.
pub async fn resolve_sftp_readdir_path(
    sftp: &russh_sftp::client::SftpSession,
    raw_path: &str,
) -> Result<String, SftpOpFailure> {
    if !needs_tilde_home_expansion(raw_path) {
        return Ok(raw_path.to_string());
    }
    let home = sftp
        .canonicalize(".")
        .await
        .map_err(|e| SftpOpFailure::sftp_step("resolve home directory", e))?;
    Ok(expand_tilde_path(raw_path, &home))
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::protocol::{File, Name, StatusCode};
    use std::sync::{Arc, Mutex};

    struct MockRealpathServer {
        home: Option<String>,
        status_err: Option<StatusCode>,
        calls: Arc<Mutex<Vec<String>>>,
    }

    impl russh_sftp::server::Handler for MockRealpathServer {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
            self.calls.lock().unwrap().push(path);
            if let Some(code) = self.status_err {
                return Err(code);
            }
            let home = self.home.clone().unwrap_or_else(|| "/".to_string());
            Ok(Name {
                id,
                files: vec![File::dummy(home)],
            })
        }
    }

    async fn mock_session(
        home: Option<&str>,
        status_err: Option<StatusCode>,
    ) -> (russh_sftp::client::SftpSession, Arc<Mutex<Vec<String>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let server = MockRealpathServer {
            home: home.map(str::to_string),
            status_err,
            calls: Arc::clone(&calls),
        };
        let (client_side, server_side) = tokio::io::duplex(8192);
        tokio::spawn(russh_sftp::server::run(server_side, server));
        let session = russh_sftp::client::SftpSession::new(client_side)
            .await
            .unwrap();
        (session, calls)
    }

    #[test]
    fn needs_tilde_home_expansion_matches_only_own_home_forms() {
        for expected_true in ["~", "~/", "~///", "~/rpmbuild", "~/rpmbuild/", "~//a/b///"] {
            assert!(
                needs_tilde_home_expansion(expected_true),
                "{expected_true:?} must expand"
            );
        }
        for expected_false in [
            "",
            ".",
            "/",
            "/sub",
            "~otheruser",
            "~otheruser/docs",
            "~backup",
            "/tmp/~foo",
            "/~/foo",
            " ~",
            " ~/",
            "~\\foo",
        ] {
            assert!(
                !needs_tilde_home_expansion(expected_false),
                "{expected_false:?} must not expand"
            );
        }
    }

    #[test]
    fn expand_tilde_path_handles_normal_and_chroot_homes() {
        for home in ["/home/alice", "/home/alice/", "/home/alice///"] {
            assert_eq!(expand_tilde_path("~", home), "/home/alice");
            assert_eq!(expand_tilde_path("~/", home), "/home/alice");
            assert_eq!(expand_tilde_path("~///", home), "/home/alice");
            assert_eq!(
                expand_tilde_path("~/rpmbuild", home),
                "/home/alice/rpmbuild"
            );
            assert_eq!(
                expand_tilde_path("~/rpmbuild/", home),
                "/home/alice/rpmbuild"
            );
            assert_eq!(expand_tilde_path("~//a/b///", home), "/home/alice/a/b");
            assert_eq!(expand_tilde_path("~//a//b///", home), "/home/alice/a/b");
            assert_eq!(expand_tilde_path("~/.", home), "/home/alice/.");
            assert_eq!(expand_tilde_path("~/..", home), "/home/alice/..");
        }

        for chroot_home in ["/", "///", ""] {
            assert_eq!(expand_tilde_path("~", chroot_home), "/");
            assert_eq!(expand_tilde_path("~/", chroot_home), "/");
            assert_eq!(expand_tilde_path("~///", chroot_home), "/");
            assert_eq!(expand_tilde_path("~/rpmbuild/", chroot_home), "/rpmbuild");
            assert_eq!(expand_tilde_path("~//a/b///", chroot_home), "/a/b");
            assert_eq!(expand_tilde_path("~//a//b///", chroot_home), "/a/b");
        }

        for passthrough in [
            "/sub",
            "/sub/",
            "~otheruser",
            "~backup/x",
            "/tmp/~foo",
            " ~/",
            ".",
        ] {
            assert_eq!(expand_tilde_path(passthrough, "/home/alice"), passthrough);
        }
    }

    #[tokio::test]
    async fn resolve_sftp_readdir_path_skips_rpc_for_non_tilde_paths() {
        let (sftp, calls) = mock_session(Some("/home/alice"), None).await;
        for raw in ["/sub", "/sub/", "~otheruser", "~backup", "/tmp/~foo", "."] {
            let resolved = resolve_sftp_readdir_path(&sftp, raw).await.unwrap();
            assert_eq!(resolved, raw);
        }
        assert!(
            calls.lock().unwrap().is_empty(),
            "non-tilde paths must not trigger canonicalize('.')"
        );
    }

    #[tokio::test]
    async fn resolve_sftp_readdir_path_expands_tilde_via_canonicalize() {
        let (sftp, calls) = mock_session(Some("/home/alice"), None).await;
        assert_eq!(
            resolve_sftp_readdir_path(&sftp, "~").await.unwrap(),
            "/home/alice"
        );
        assert_eq!(
            resolve_sftp_readdir_path(&sftp, "~/").await.unwrap(),
            "/home/alice"
        );
        assert_eq!(
            resolve_sftp_readdir_path(&sftp, "~/rpmbuild/")
                .await
                .unwrap(),
            "/home/alice/rpmbuild"
        );
        assert_eq!(
            resolve_sftp_readdir_path(&sftp, "~//a/b///").await.unwrap(),
            "/home/alice/a/b"
        );
        assert_eq!(*calls.lock().unwrap(), vec![".", ".", ".", "."]);

        let (chroot_sftp, _) = mock_session(Some("/"), None).await;
        assert_eq!(
            resolve_sftp_readdir_path(&chroot_sftp, "~").await.unwrap(),
            "/"
        );
        assert_eq!(
            resolve_sftp_readdir_path(&chroot_sftp, "~/rpmbuild/")
                .await
                .unwrap(),
            "/rpmbuild"
        );
    }

    #[tokio::test]
    async fn resolve_sftp_readdir_path_surfaces_status_and_channel_failures_explicitly() {
        let (status_sftp, _) = mock_session(None, Some(StatusCode::PermissionDenied)).await;
        let err = resolve_sftp_readdir_path(&status_sftp, "~/rpmbuild/")
            .await
            .unwrap_err();
        assert!(!err.channel_dead, "Status reply keeps channel alive");
        assert!(err.message.contains("resolve home directory"));

        let (closed_sftp, _) = mock_session(Some("/home/alice"), None).await;
        closed_sftp.close().await.unwrap();
        closed_sftp.set_timeout(1);
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let err = resolve_sftp_readdir_path(&closed_sftp, "~")
            .await
            .unwrap_err();
        assert!(err.channel_dead, "closed channel must trigger rebuild");
        assert!(err.message.contains("resolve home directory"));
    }
}
