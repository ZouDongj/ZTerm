//! WinHTTP client for the in-app update channel (release check + installer
//! download).
//!
//! Why WinHTTP instead of a plain Rust HTTP client: corporate networks
//! publish their GitHub path through a domain proxy that authenticates with
//! Windows SSO (Negotiate/NTLM), usually handed out via PAC or per-protocol
//! registry entries. WinHTTP is the same OS stack browsers use: it reads the
//! current user's WinINET proxy configuration (static proxy + bypass list,
//! per-protocol entries, or PAC via WinHttpGetProxyForUrl) and answers a
//! proxy 407 challenge with the interactive logon session's default
//! credentials — the account password never passes through this process.
//! The explicit `terminal.updateProxy` setting stays the highest-priority
//! override, and Basic credentials parsed from its URL userinfo are applied
//! only to that explicit proxy.
//!
//! Proxy resolution order (mirrors the previous ureq-based stack):
//!   1. explicit `terminal.updateProxy` (HTTP proxy endpoints; TLS-to-proxy unsupported)
//!   2. HTTPS_PROXY / HTTP_PROXY / ALL_PROXY env vars (NO_PROXY respected)
//!   3. WinINET current-user config: PAC (per-URL resolution) or static
//!      registry proxy (per-protocol entries collapsed to the https= entry)
//!   4. direct

use std::ffi::c_void;
use std::time::{Duration, Instant};

use windows::core::{Error as WinError, PCWSTR, PWSTR};
use windows::Win32::Foundation::{GlobalFree, HGLOBAL};
use windows::Win32::Networking::WinHttp::WinHttpAddRequestHeaders;
use windows::Win32::Networking::WinHttp::WinHttpCloseHandle;
use windows::Win32::Networking::WinHttp::WinHttpConnect;
use windows::Win32::Networking::WinHttp::WinHttpCrackUrl;
use windows::Win32::Networking::WinHttp::WinHttpGetIEProxyConfigForCurrentUser;
use windows::Win32::Networking::WinHttp::WinHttpGetProxyForUrl;
use windows::Win32::Networking::WinHttp::WinHttpOpen;
use windows::Win32::Networking::WinHttp::WinHttpOpenRequest;
use windows::Win32::Networking::WinHttp::WinHttpQueryAuthSchemes;
use windows::Win32::Networking::WinHttp::WinHttpQueryDataAvailable;
use windows::Win32::Networking::WinHttp::WinHttpQueryHeaders;
use windows::Win32::Networking::WinHttp::WinHttpReadData;
use windows::Win32::Networking::WinHttp::WinHttpReceiveResponse;
use windows::Win32::Networking::WinHttp::WinHttpSendRequest;
use windows::Win32::Networking::WinHttp::WinHttpSetCredentials;
use windows::Win32::Networking::WinHttp::WinHttpSetOption;
use windows::Win32::Networking::WinHttp::WinHttpSetTimeouts;
use windows::Win32::Networking::WinHttp::URL_COMPONENTS;
use windows::Win32::Networking::WinHttp::WINHTTP_ACCESS_TYPE_NAMED_PROXY;
use windows::Win32::Networking::WinHttp::WINHTTP_ACCESS_TYPE_NO_PROXY;
use windows::Win32::Networking::WinHttp::WINHTTP_ADDREQ_FLAG_ADD;
use windows::Win32::Networking::WinHttp::WINHTTP_ADDREQ_FLAG_REPLACE;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTH_SCHEME_BASIC;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTH_SCHEME_NEGOTIATE;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTH_SCHEME_NTLM;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTH_TARGET_PROXY;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTOPROXY_AUTO_DETECT;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTOPROXY_CONFIG_URL;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTOPROXY_OPTIONS;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTO_DETECT_TYPE_DHCP;
use windows::Win32::Networking::WinHttp::WINHTTP_AUTO_DETECT_TYPE_DNS_A;
use windows::Win32::Networking::WinHttp::WINHTTP_CURRENT_USER_IE_PROXY_CONFIG;
use windows::Win32::Networking::WinHttp::WINHTTP_FLAG_SECURE;
use windows::Win32::Networking::WinHttp::WINHTTP_INTERNET_SCHEME_HTTPS;
use windows::Win32::Networking::WinHttp::WINHTTP_OPEN_REQUEST_FLAGS;
use windows::Win32::Networking::WinHttp::WINHTTP_OPTION_PROXY;
use windows::Win32::Networking::WinHttp::WINHTTP_OPTION_REDIRECT_POLICY;
use windows::Win32::Networking::WinHttp::WINHTTP_OPTION_REDIRECT_POLICY_DEFAULT;
use windows::Win32::Networking::WinHttp::WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
use windows::Win32::Networking::WinHttp::WINHTTP_PROXY_INFO;
use windows::Win32::Networking::WinHttp::WINHTTP_QUERY_CONTENT_LENGTH;
use windows::Win32::Networking::WinHttp::WINHTTP_QUERY_CUSTOM;
use windows::Win32::Networking::WinHttp::WINHTTP_QUERY_FLAG_NUMBER;
use windows::Win32::Networking::WinHttp::WINHTTP_QUERY_LOCATION;
use windows::Win32::Networking::WinHttp::WINHTTP_QUERY_STATUS_CODE;

/// WinHTTP handles are opaque pointers; null means the call failed.
type Handle = *mut c_void;

/// Which proxy source to use for a request. `Auto` runs the env → WinINET
/// (PAC/static) → direct chain; `Explicit` is the validated user setting
/// (Basic userinfo, when present, is used for the proxy challenge only).
pub enum ProxyChoice {
    Auto,
    Explicit(String),
}

/// Timeout profile for a call. WinHTTP bounds each phase separately
/// (resolve/connect/send/receive); the overall deadline additionally aborts
/// stalled body reads (a trickling stream can outlive every phase timeout).
/// `Check` uses ~10s phases with a 30s body budget; `Download` keeps
/// single-read stalls at 30s with a 300s body budget, matching the old
/// stack's global cap for the transfer phase.
#[derive(Clone, Copy)]
pub enum Preset {
    Check,
    Download,
}

impl Preset {
    fn timeouts(self) -> (i32, i32, i32, i32) {
        match self {
            Preset::Check => (10_000, 10_000, 10_000, 10_000),
            Preset::Download => (10_000, 10_000, 30_000, 30_000),
        }
    }
    fn overall_deadline(self) -> Duration {
        match self {
            Preset::Check => Duration::from_secs(30),
            Preset::Download => Duration::from_secs(300),
        }
    }
}

/// A failed exchange. `tag` is the stable classification the frontend maps
/// to friendly guidance (timeout / resolve / connect / http / other); the
/// previous ureq-based tag semantics are preserved.
pub struct HttpFail {
    pub tag: &'static str,
    pub detail: String,
}

impl std::fmt::Debug for HttpFail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "HttpFail[{}]: {}", self.tag, self.detail)
    }
}

impl HttpFail {
    fn from_win32(context: &str, err: &WinError) -> Self {
        HttpFail {
            tag: winhttp_error_tag(win32_code(err.code().0)),
            detail: format!("{context}: {err}"),
        }
    }
}

/// windows::core::Error carries an HRESULT; WinHTTP failures raised through
/// HRESULT_FROM_WIN32 (0x8007xxxx) hide the real code in the low 16 bits.
/// Map either shape to the bare Win32 code the tag table expects.
fn win32_code(hresult: i32) -> u32 {
    let raw = hresult as u32;
    if raw & 0xFFFF_0000 == 0x8007_0000 {
        raw & 0xFFFF
    } else {
        raw
    }
}

/// Wrap the last Win32 error into an HttpFail (for handle-returning calls
/// that signal failure with null instead of a Result).
fn last_error(context: &str) -> HttpFail {
    HttpFail::from_win32(context, &WinError::from_win32())
}

/// Classify a Win32/WinHTTP error code into the update channel's stable tag
/// set. Values are the documented winhttp.h constants.
fn winhttp_error_tag(code: u32) -> &'static str {
    match code {
        12_002 => "timeout", // ERROR_WINHTTP_TIMEOUT
        12_007 => "resolve", // ERROR_WINHTTP_NAME_NOT_RESOLVED
        12_029 => "connect", // ERROR_WINHTTP_CANNOT_CONNECT
        12_030 => "connect", // ERROR_WINHTTP_CONNECTION_ERROR
        _ => "other",
    }
}

/// NUL-terminated UTF-16 for PCWSTR parameters.
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide(pw: PWSTR) -> String {
    if pw.is_null() {
        return String::new();
    }
    unsafe {
        let mut len = 0usize;
        while *pw.0.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(pw.0, len))
    }
}

/// Free a string the WinHTTP API allocated with GlobalAlloc; a null pointer
/// frees nothing.
fn free_winhttp_string(pw: PWSTR) {
    if !pw.is_null() {
        unsafe {
            let _ = GlobalFree(Some(HGLOBAL(pw.0 as *mut _)));
        }
    }
}

struct UrlParts {
    https: bool,
    host: String,
    port: u16,
    path_and_query: String,
}

fn crack_url(url: &str) -> Result<UrlParts, HttpFail> {
    let wide = to_wide(url);
    let mut scheme = vec![0u16; 32];
    let mut host = vec![0u16; 256];
    let mut path = vec![0u16; 4096];
    let mut extra = vec![0u16; 1024];
    let mut uc = URL_COMPONENTS {
        dwStructSize: std::mem::size_of::<URL_COMPONENTS>() as u32,
        dwSchemeLength: scheme.len() as u32,
        lpszScheme: PWSTR(scheme.as_mut_ptr()),
        dwHostNameLength: host.len() as u32,
        lpszHostName: PWSTR(host.as_mut_ptr()),
        dwUrlPathLength: path.len() as u32,
        lpszUrlPath: PWSTR(path.as_mut_ptr()),
        dwExtraInfoLength: extra.len() as u32,
        lpszExtraInfo: PWSTR(extra.as_mut_ptr()),
        ..Default::default()
    };
    unsafe {
        WinHttpCrackUrl(&wide, 0, &mut uc)
            .map_err(|e| HttpFail::from_win32("WinHttpCrackUrl", &e))?;
    }
    Ok(UrlParts {
        https: uc.nScheme == WINHTTP_INTERNET_SCHEME_HTTPS,
        host: String::from_utf16_lossy(&host[..uc.dwHostNameLength as usize]),
        port: uc.nPort,
        path_and_query: format!(
            "{}{}",
            String::from_utf16_lossy(&path[..uc.dwUrlPathLength as usize]),
            String::from_utf16_lossy(&extra[..uc.dwExtraInfoLength as usize])
        ),
    })
}

/// A fully parsed explicit proxy URL. `server` is always plain `host:port`.
#[derive(Debug)]
pub struct ParsedProxy {
    pub server: String,
    pub user: Option<String>,
    pub pass: Option<String>,
}

/// Redact any userinfo (user:pass@) before echoing a proxy URL in an error
/// message — the config stores it plaintext, but error text travels further
/// (UI, logs, bug reports).
pub fn redact_proxy_userinfo(url: &str) -> String {
    match url.rfind('@') {
        Some(at) => {
            let scheme_end = url.find("://").map(|i| i + 3).unwrap_or(0);
            format!("{}***@{}", &url[..scheme_end], &url[at + 1..])
        }
        None => url.to_string(),
    }
}

/// Validate and parse an explicit HTTP proxy URL with optional user:pass@
/// userinfo. HTTPS target requests can still use HTTP CONNECT; connecting
/// to the proxy itself over TLS is a separate, unsupported capability.
/// Userinfo is used for Basic auth. Error strings are part of the contract:
/// the "invalid update proxy" prefix is composed by the caller and the
/// message text is pinned by E2E.
pub fn parse_explicit_proxy(url: &str) -> Result<ParsedProxy, String> {
    let (scheme, rest) = match url.split_once("://") {
        Some(("", _)) => return Err("missing proxy scheme".into()),
        Some((s, r)) => (s.to_ascii_lowercase(), r.to_string()),
        None => (String::new(), url.to_string()),
    };
    validate_proxy_scheme(&scheme)?;
    let (creds, hostport) = match rest.rfind('@') {
        Some(at) => (Some(rest[..at].to_string()), rest[at + 1..].to_string()),
        None => (None, rest),
    };
    let (user, pass) = match creds {
        Some(c) => match c.split_once(':') {
            Some((u, p)) => (Some(u.to_string()), Some(p.to_string())),
            None => (Some(c), Some(String::new())),
        },
        None => (None, None),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) if !h.is_empty() && !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) => {
            let n: u16 = p.parse().map_err(|_| format!("bad port '{p}'"))?;
            (h.to_string(), n)
        }
        _ => {
            if hostport.is_empty() {
                return Err("missing host".to_string());
            }
            // A colon here means an empty host or a non-numeric port
            // (":8080", "host:http") — neither is a usable proxy address.
            if hostport.contains(':') {
                return Err(format!("invalid proxy address '{hostport}'"));
            }
            (hostport.clone(), 8080)
        }
    };
    // Host sanity: DNS names, IPv4 and bracketed IPv6 only. Free text like
    // "not a url" must fail validation instead of silently becoming a proxy
    // host (the E2E-pinned "invalid update proxy" contract).
    let valid_host_char =
        |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']');
    if host.is_empty() || !host.chars().all(valid_host_char) {
        return Err(format!("invalid host '{host}'"));
    }
    Ok(ParsedProxy {
        server: format!("{host}:{port}"),
        user,
        pass,
    })
}

fn validate_proxy_scheme(scheme: &str) -> Result<(), String> {
    match scheme {
        "" | "http" => Ok(()),
        "https" => Err("HTTPS proxies require TLS-to-proxy, which is not supported; configure an HTTP proxy endpoint".into()),
        _ => Err(format!("only HTTP proxies are supported (got '{scheme}://')")),
    }
}

/// Full validation of a configured proxy URL with the contract error prefix
/// (message text is pinned by E2E) and userinfo redaction.
pub fn validate_proxy_url(url: &str) -> Result<(), String> {
    parse_explicit_proxy(url)
        .map(|_| ())
        .map_err(|e| format!("invalid update proxy '{}': {e}", redact_proxy_userinfo(url)))
}

/// A proxy server picked by the resolution chain.
struct ResolvedProxy {
    server: Option<String>,
    bypass: Option<String>,
}

/// Pick the first nonblank proxy in the existing HTTPS / HTTP / ALL priority
/// (uppercase before lowercase), then honor NO_PROXY. Blank values are unset;
/// a nonblank invalid value is an error rather than a lower-priority fallback.
fn resolve_env_proxy(
    lookup: impl Fn(&str) -> Option<String>,
    target_host: &str,
) -> Result<Option<String>, String> {
    let Some((name, raw)) = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ]
    .into_iter()
    .filter_map(|name| lookup(name).map(|value| (name, value)))
    .find(|(_, value)| !value.trim().is_empty()) else {
        return Ok(None);
    };
    if no_proxy_matches(
        lookup("NO_PROXY").or_else(|| lookup("no_proxy")),
        target_host,
    ) {
        return Ok(None);
    }
    parse_explicit_proxy(raw.trim())
        .map(|proxy| Some(proxy.server))
        .map_err(|error| {
            format!(
                "invalid update proxy environment {name} '{}': {error}",
                redact_proxy_userinfo(raw.trim())
            )
        })
}

/// True when the NO_PROXY list (comma-separated hosts/domains, `*` for all)
/// covers the target host.
fn no_proxy_matches(no_proxy: Option<String>, host: &str) -> bool {
    let Some(list) = no_proxy else { return false };
    let host = host.to_ascii_lowercase();
    for entry in list.split(',') {
        let entry = entry.trim().to_ascii_lowercase();
        if entry.is_empty() {
            continue;
        }
        if entry == "*" || entry == host || (entry.starts_with('.') && host.ends_with(&entry)) {
            return true;
        }
    }
    false
}

/// Collapse a WinINET static ProxyServer value to a single `host:port`.
/// Registry per-protocol form ("http=a:80;https=b:443") uses the https=
/// entry (falling back to http=); a bare value passes through.
fn collapse_wininet_static(raw: &str) -> Result<Option<String>, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    // Recognize a leading URL before scanning per-target selectors: userinfo
    // can contain '=', which must not turn an unsupported URL into direct access.
    if let Some((scheme, address)) = raw.split_once("://") {
        if !scheme.contains(['=', ';']) {
            if scheme.is_empty() {
                return Err("invalid update proxy: missing proxy scheme".into());
            }
            validate_proxy_scheme(&scheme.to_ascii_lowercase()).map_err(|error| {
                format!(
                    "invalid update proxy '{}': {error}",
                    redact_proxy_userinfo(raw)
                )
            })?;
            return Ok(Some(address.to_string()));
        }
    }
    if raw.contains('=') {
        let mut https = None;
        let mut http = None;
        for part in raw.split(';') {
            if let Some((k, v)) = part.split_once('=') {
                let v = v.trim();
                match k.trim().to_ascii_lowercase().as_str() {
                    "https" => https = Some(v.to_string()),
                    "http" => http = Some(v.to_string()),
                    _ => {}
                }
            }
        }
        return match https.or(http) {
            Some(value) => collapse_wininet_static(&value),
            None => Ok(None),
        };
    }
    // Native WinINET/PAC server lists are not proxy URL schemes. In particular
    // https= selects an HTTP proxy for HTTPS targets, not a TLS-to-proxy link.
    Ok(Some(raw.to_string()))
}

/// Resolve the effective proxy under ProxyChoice::Auto: env vars, then the
/// user's WinINET configuration (PAC per-URL, else static registry proxy),
/// else direct. A PAC/WPAD failure degrades to direct — the same behavior a
/// browser shows when the script is unreachable.
fn resolve_auto_proxy(session: Handle, url: &str, host: &str) -> Result<ResolvedProxy, String> {
    if let Some(server) = resolve_env_proxy(|name| std::env::var(name).ok(), host)? {
        return Ok(ResolvedProxy {
            server: Some(server),
            bypass: None,
        });
    }
    unsafe {
        let mut cfg = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
        if WinHttpGetIEProxyConfigForCurrentUser(&mut cfg).is_err() {
            return Ok(ResolvedProxy {
                server: None,
                bypass: None,
            });
        }
        let auto_config_url = from_wide(cfg.lpszAutoConfigUrl);
        let static_proxy = from_wide(cfg.lpszProxy);
        let bypass = from_wide(cfg.lpszProxyBypass);
        free_winhttp_string(cfg.lpszAutoConfigUrl);
        free_winhttp_string(cfg.lpszProxy);
        free_winhttp_string(cfg.lpszProxyBypass);

        if !auto_config_url.is_empty() || cfg.fAutoDetect.as_bool() {
            let mut opts = WINHTTP_AUTOPROXY_OPTIONS {
                fAutoLogonIfChallenged: windows::core::BOOL::default(),
                ..Default::default()
            };
            let ac_url_w;
            if auto_config_url.is_empty() {
                opts.dwFlags = WINHTTP_AUTOPROXY_AUTO_DETECT;
                opts.dwAutoDetectFlags =
                    WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A;
            } else {
                ac_url_w = to_wide(&auto_config_url);
                opts.dwFlags = WINHTTP_AUTOPROXY_CONFIG_URL;
                opts.lpszAutoConfigUrl = PCWSTR(ac_url_w.as_ptr());
            }
            let mut info = WINHTTP_PROXY_INFO::default();
            let url_w = to_wide(url);
            if WinHttpGetProxyForUrl(session, PCWSTR(url_w.as_ptr()), &mut opts, &mut info).is_ok()
            {
                let server = from_wide(info.lpszProxy);
                let bypass = from_wide(info.lpszProxyBypass);
                free_winhttp_string(info.lpszProxy);
                free_winhttp_string(info.lpszProxyBypass);
                return Ok(ResolvedProxy {
                    server: collapse_wininet_static(&server)?,
                    bypass: if bypass.is_empty() {
                        None
                    } else {
                        Some(bypass)
                    },
                });
            }
            return Ok(ResolvedProxy {
                server: None,
                bypass: None,
            });
        }
        Ok(ResolvedProxy {
            server: collapse_wininet_static(&static_proxy)?,
            bypass: if bypass.is_empty() {
                None
            } else {
                Some(bypass)
            },
        })
    }
}

/// Response headers the update resolver needs, queried from the completed
/// WinHTTP response before the body is read so redirects and rate limits can
/// be classified cleanly.
#[derive(Debug, Clone, Default)]
pub struct ResponseHeaders {
    pub location: Option<String>,
    pub retry_after: Option<String>,
    pub rate_limit_reset: Option<String>,
    pub rate_limit_remaining: Option<String>,
}

/// Full response of a completed exchange (any status — the caller decides
/// what counts as an error, e.g. 404 "no releases yet").
#[derive(Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub headers: ResponseHeaders,
}

/// Streaming body for downloads: headers (and proxy authentication) are
/// complete when this returns; chunks are read on demand so the caller can
/// update progress state between reads. Handles close on drop.
pub struct HttpStream {
    session: Handle,
    connect: Handle,
    request: Handle,
    deadline: Instant,
}

impl Drop for HttpStream {
    fn drop(&mut self) {
        close_handle(self.request);
        close_handle(self.connect);
        close_handle(self.session);
    }
}

fn close_handle(h: Handle) {
    if !h.is_null() {
        unsafe {
            let _ = WinHttpCloseHandle(h);
        }
    }
}

impl HttpStream {
    /// Read the next chunk into `buf`; Ok(0) means end of body. The overall
    /// deadline aborts a stalled-but-trickling transfer, which the per-read
    /// receive timeout alone cannot bound.
    pub fn read_chunk(&mut self, buf: &mut [u8]) -> Result<usize, HttpFail> {
        if Instant::now() >= self.deadline {
            return Err(HttpFail {
                tag: "timeout",
                detail: "overall transfer deadline exceeded".to_string(),
            });
        }
        let mut available: u32 = 0;
        unsafe {
            WinHttpQueryDataAvailable(self.request, &mut available)
                .map_err(|e| HttpFail::from_win32("WinHttpQueryDataAvailable", &e))?;
        }
        if available == 0 {
            return Ok(0);
        }
        let to_read = (available as usize).min(buf.len());
        let mut read: u32 = 0;
        unsafe {
            WinHttpReadData(
                self.request,
                buf.as_mut_ptr() as *mut c_void,
                to_read as u32,
                &mut read,
            )
            .map_err(|e| HttpFail::from_win32("WinHttpReadData", &e))?;
        }
        Ok(read as usize)
    }
}

type OpenedGet = (Handle, Handle, Handle, u16, Option<u64>, ResponseHeaders);

/// Open a GET exchange and carry it through proxy authentication and header
/// completion. Returns the handles, status, content length, and the headers
/// the update resolver needs.
fn send_get(
    url: &str,
    extra_headers: &[(&str, &str)],
    proxy: &ProxyChoice,
    preset: Preset,
    follow_redirects: bool,
) -> Result<OpenedGet, HttpFail> {
    let parts = crack_url(url)?;

    // Validate/crack the explicit override before opening any handle, so a
    // bad value cannot leak a session on its error path. Only HTTP proxy
    // endpoints are supported; HTTPS targets use CONNECT through them.
    let mut explicit_basic: Option<(String, String)> = None;
    let mut proxy_server_w: Vec<u16> = Vec::new();
    let mut proxy_bypass_w: Vec<u16> = Vec::new();
    if let ProxyChoice::Explicit(raw) = proxy {
        let parsed = parse_explicit_proxy(raw).map_err(|e| HttpFail {
            tag: "other",
            detail: format!("invalid update proxy '{}': {e}", redact_proxy_userinfo(raw)),
        })?;
        explicit_basic = parsed.user.map(|u| (u, parsed.pass.unwrap_or_default()));
        proxy_server_w = to_wide(&parsed.server);
    }
    let ua = to_wide(concat!("zterm/", env!("CARGO_PKG_VERSION")));
    let (resolve, connect_t, send_t, recv_t) = preset.timeouts();
    let session = unsafe {
        let h = WinHttpOpen(
            PCWSTR(ua.as_ptr()),
            WINHTTP_ACCESS_TYPE_NO_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        );
        if h.is_null() {
            return Err(last_error("WinHttpOpen"));
        }
        let _ = WinHttpSetTimeouts(h, resolve, connect_t, send_t, recv_t);
        h
    };

    if proxy_server_w.is_empty() {
        if let ProxyChoice::Auto = proxy {
            // NO_PROXY only suppresses the env-var layer; the WinINET
            // (PAC/static) chain is independent and still applies.
            let resolved = match resolve_auto_proxy(session, url, &parts.host) {
                Ok(resolved) => resolved,
                Err(detail) => {
                    close_handle(session);
                    return Err(HttpFail {
                        tag: "other",
                        detail,
                    });
                }
            };
            if let Some(server) = resolved.server {
                proxy_server_w = to_wide(&server);
                if let Some(b) = resolved.bypass {
                    proxy_bypass_w = to_wide(&b);
                }
            }
        }
    }

    let mut proxy_info = WINHTTP_PROXY_INFO {
        dwAccessType: WINHTTP_ACCESS_TYPE_NO_PROXY,
        lpszProxy: PWSTR::null(),
        lpszProxyBypass: PWSTR::null(),
    };
    // Buffers backing proxy_info pointers; must outlive the SetOption call.

    if !proxy_server_w.is_empty() {
        proxy_info.dwAccessType = WINHTTP_ACCESS_TYPE_NAMED_PROXY;
        proxy_info.lpszProxy = PWSTR(proxy_server_w.as_mut_ptr());
        if !proxy_bypass_w.is_empty() {
            proxy_info.lpszProxyBypass = PWSTR(proxy_bypass_w.as_mut_ptr());
        }
    }

    unsafe {
        let host_w = to_wide(&parts.host);
        let connect = WinHttpConnect(session, PCWSTR(host_w.as_ptr()), parts.port, 0);
        if connect.is_null() {
            close_handle(session);
            return Err(last_error("WinHttpConnect"));
        }
        let verb_w = to_wide("GET");
        let path_w = to_wide(&parts.path_and_query);
        let request = WinHttpOpenRequest(
            connect,
            PCWSTR(verb_w.as_ptr()),
            PCWSTR(path_w.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            if parts.https {
                WINHTTP_FLAG_SECURE
            } else {
                WINHTTP_OPEN_REQUEST_FLAGS(0)
            },
        );
        if request.is_null() {
            close_handle(connect);
            close_handle(session);
            return Err(last_error("WinHttpOpenRequest"));
        }
        let proxy_bytes = std::slice::from_raw_parts(
            &proxy_info as *const WINHTTP_PROXY_INFO as *const u8,
            std::mem::size_of::<WINHTTP_PROXY_INFO>(),
        );
        if WinHttpSetOption(Some(request), WINHTTP_OPTION_PROXY, Some(proxy_bytes)).is_err() {
            let _ = WinHttpCloseHandle(request);
            close_handle(connect);
            close_handle(session);
            return Err(HttpFail {
                tag: "other",
                detail: "WinHttpSetOption(PROXY) failed".to_string(),
            });
        }
        // The release page is probed with redirects disabled so its 302
        // Location is observable; ordinary API and installer-download calls
        // keep WinHTTP's default redirect handling (GitHub redirects release
        // assets to a CDN).
        let redirect_policy = if follow_redirects {
            WINHTTP_OPTION_REDIRECT_POLICY_DEFAULT
        } else {
            WINHTTP_OPTION_REDIRECT_POLICY_NEVER
        };
        let redirect_bytes = redirect_policy.to_le_bytes();
        if WinHttpSetOption(
            Some(request),
            WINHTTP_OPTION_REDIRECT_POLICY,
            Some(&redirect_bytes),
        )
        .is_err()
        {
            let _ = WinHttpCloseHandle(request);
            close_handle(connect);
            close_handle(session);
            return Err(HttpFail {
                tag: "other",
                detail: "WinHttpSetOption(REDIRECT_POLICY) failed".to_string(),
            });
        }
        for (name, value) in extra_headers {
            let line = to_wide(&format!("{name}: {value}\r\n"));
            let _ = WinHttpAddRequestHeaders(
                request,
                &line,
                WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
            );
        }

        if let Err(e) = run_auth_rounds(request, &explicit_basic) {
            let _ = WinHttpCloseHandle(request);
            close_handle(connect);
            close_handle(session);
            return Err(e);
        }

        let status = match status_of(request) {
            Ok(s) => s,
            Err(e) => {
                let _ = WinHttpCloseHandle(request);
                close_handle(connect);
                close_handle(session);
                return Err(e);
            }
        };
        let content_length = query_content_length(request);
        let headers = ResponseHeaders {
            location: query_header(request, WINHTTP_QUERY_LOCATION, None),
            retry_after: query_header(request, WINHTTP_QUERY_CUSTOM, Some("Retry-After")),
            rate_limit_reset: query_header(
                request,
                WINHTTP_QUERY_CUSTOM,
                Some("X-RateLimit-Reset"),
            ),
            rate_limit_remaining: query_header(
                request,
                WINHTTP_QUERY_CUSTOM,
                Some("X-RateLimit-Remaining"),
            ),
        };
        Ok((session, connect, request, status, content_length, headers))
    }
}

/// Send + receive, and while the response is 407, retry with credentials:
/// Negotiate or NTLM (preferred, with the interactive logon session's
/// default credentials — SSO), or Basic when the explicit proxy URL carried
/// userinfo. Bounded to three rounds.
fn run_auth_rounds(
    request: Handle,
    explicit_basic: &Option<(String, String)>,
) -> Result<(), HttpFail> {
    unsafe {
        for _round in 0..3 {
            WinHttpSendRequest(request, None, None, 0, 0, 0)
                .map_err(|e| HttpFail::from_win32("WinHttpSendRequest", &e))?;
            WinHttpReceiveResponse(request, std::ptr::null_mut())
                .map_err(|e| HttpFail::from_win32("WinHttpReceiveResponse", &e))?;
            if status_of(request)? != 407 {
                return Ok(());
            }
            let mut supported: u32 = 0;
            let mut first: u32 = 0;
            let mut target: u32 = 0;
            if WinHttpQueryAuthSchemes(request, &mut supported, &mut first, &mut target).is_err() {
                return Ok(()); // no scheme info — surface the 407 as-is
            }
            let _ = target;
            if supported & WINHTTP_AUTH_SCHEME_NEGOTIATE.0 != 0 {
                let _ = WinHttpSetCredentials(
                    request,
                    WINHTTP_AUTH_TARGET_PROXY,
                    WINHTTP_AUTH_SCHEME_NEGOTIATE.0,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    std::ptr::null_mut(),
                );
            } else if supported & WINHTTP_AUTH_SCHEME_NTLM.0 != 0 {
                let _ = WinHttpSetCredentials(
                    request,
                    WINHTTP_AUTH_TARGET_PROXY,
                    WINHTTP_AUTH_SCHEME_NTLM.0,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    std::ptr::null_mut(),
                );
            } else if supported & WINHTTP_AUTH_SCHEME_BASIC.0 != 0 {
                let Some((user, pass)) = explicit_basic else {
                    return Ok(()); // Basic offered but no credentials — 407 as-is
                };
                let u = to_wide(user);
                let p = to_wide(pass);
                let _ = WinHttpSetCredentials(
                    request,
                    WINHTTP_AUTH_TARGET_PROXY,
                    WINHTTP_AUTH_SCHEME_BASIC.0,
                    PCWSTR(u.as_ptr()),
                    PCWSTR(p.as_ptr()),
                    std::ptr::null_mut(),
                );
            } else {
                return Ok(());
            }
        }
        Ok(())
    }
}

fn status_of(request: Handle) -> Result<u16, HttpFail> {
    let mut status: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    unsafe {
        WinHttpQueryHeaders(
            request,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status as *mut u32 as *mut c_void),
            &mut size,
            std::ptr::null_mut(),
        )
        .map_err(|e| HttpFail::from_win32("WinHttpQueryHeaders(STATUS)", &e))?;
    }
    Ok(status as u16)
}

fn query_content_length(request: Handle) -> Option<u64> {
    let mut len = [0u16; 32];
    let mut size = (len.len() * 2) as u32;
    let ok = unsafe {
        WinHttpQueryHeaders(
            request,
            WINHTTP_QUERY_CONTENT_LENGTH,
            PCWSTR::null(),
            Some(len.as_mut_ptr() as *mut c_void),
            &mut size,
            std::ptr::null_mut(),
        )
    };
    if ok.is_err() {
        return None;
    }
    let end = (size as usize / 2).min(len.len());
    String::from_utf16_lossy(&len[..end])
        .trim()
        .parse::<u64>()
        .ok()
}

/// Query one response header. A missing header is not an error: the update
/// resolver treats every field as optional. The first call sizes the buffer,
/// the second fills it; WinHTTP returns UTF-16.
fn query_header(request: Handle, query: u32, name: Option<&str>) -> Option<String> {
    let name_w = name.map(to_wide);
    let name_ptr = name_w
        .as_ref()
        .map_or(PCWSTR::null(), |w| PCWSTR(w.as_ptr()));
    let mut size: u32 = 0;
    // The sizing call normally fails with ERROR_INSUFFICIENT_BUFFER and fills
    // `size`; that is the success path for a present header. A missing header
    // leaves `size` at zero.
    let _ = unsafe {
        WinHttpQueryHeaders(
            request,
            query,
            name_ptr,
            None,
            &mut size,
            std::ptr::null_mut(),
        )
    };
    if size == 0 {
        return None;
    }
    let mut buf = vec![0u16; (size as usize / 2) + 1];
    let mut filled = (buf.len() * 2) as u32;
    let ok = unsafe {
        WinHttpQueryHeaders(
            request,
            query,
            name_ptr,
            Some(buf.as_mut_ptr() as *mut c_void),
            &mut filled,
            std::ptr::null_mut(),
        )
    };
    if ok.is_err() {
        return None;
    }
    let end = (filled as usize / 2).min(buf.len());
    let value = String::from_utf16_lossy(&buf[..end]);
    let value = value.trim_matches('\0').trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

fn http_get_with(
    url: &str,
    extra_headers: &[(&str, &str)],
    proxy: &ProxyChoice,
    preset: Preset,
    follow_redirects: bool,
) -> Result<HttpResponse, HttpFail> {
    let (session, connect, request, status, content_length, headers) =
        send_get(url, extra_headers, proxy, preset, follow_redirects)?;
    let mut stream = HttpStream {
        session,
        connect,
        request,
        deadline: Instant::now() + preset.overall_deadline(),
    };
    let mut body = Vec::new();
    if let Some(cap) = content_length {
        body.reserve(cap.min(64 * 1024 * 1024) as usize);
    }
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = stream.read_chunk(&mut buf)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&buf[..n]);
    }
    Ok(HttpResponse {
        status,
        body,
        headers,
    })
}

/// GET returning the whole body and following redirects.
pub fn http_get(
    url: &str,
    extra_headers: &[(&str, &str)],
    proxy: &ProxyChoice,
    preset: Preset,
) -> Result<HttpResponse, HttpFail> {
    http_get_with(url, extra_headers, proxy, preset, true)
}

/// GET that stops at the first response, exposing 3xx status and Location.
/// Used to resolve the latest stable release from GitHub's release-page
/// redirect without spending the API rate-limit budget.
pub fn http_get_no_redirect(
    url: &str,
    extra_headers: &[(&str, &str)],
    proxy: &ProxyChoice,
    preset: Preset,
) -> Result<HttpResponse, HttpFail> {
    http_get_with(url, extra_headers, proxy, preset, false)
}

/// GET returning a streaming body for large downloads.
pub fn http_open_stream(
    url: &str,
    extra_headers: &[(&str, &str)],
    proxy: &ProxyChoice,
    preset: Preset,
) -> Result<(u16, Option<u64>, HttpStream), HttpFail> {
    let (session, connect, request, status, content_length, _headers) =
        send_get(url, extra_headers, proxy, preset, true)?;
    let deadline = Instant::now() + preset.overall_deadline();
    Ok((
        status,
        content_length,
        HttpStream {
            session,
            connect,
            request,
            deadline,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_proxy_parses_scheme_userinfo_and_port() {
        let p = parse_explicit_proxy("http://u:p@proxy.corp:8080").unwrap();
        assert_eq!(p.server, "proxy.corp:8080");
        assert_eq!(p.user.as_deref(), Some("u"));
        assert_eq!(p.pass.as_deref(), Some("p"));
    }

    #[test]
    fn explicit_proxy_rejects_socks() {
        let e = parse_explicit_proxy("socks5://127.0.0.1:1080").unwrap_err();
        assert!(e.contains("only HTTP proxies are supported"), "{e}");
    }

    #[test]
    fn explicit_proxy_rejects_https_transport_without_exposing_userinfo() {
        for raw in [
            "https://proxy.corp:443",
            "HTTPS://proxy.corp",
            "https://fixture-user:fixture-secret@proxy.corp:8443",
        ] {
            let error = validate_proxy_url(raw).expect_err("TLS-to-proxy is not implemented");
            assert!(error.contains("invalid update proxy"));
            assert!(error.contains("TLS-to-proxy"));
            assert!(!error.contains("fixture-secret"));
        }
    }

    #[test]
    fn explicit_http_proxy_without_port_keeps_existing_default() {
        let p = parse_explicit_proxy("proxy.corp").unwrap();
        assert_eq!(p.server, "proxy.corp:8080");
        let p = parse_explicit_proxy("http://proxy.corp").unwrap();
        assert_eq!(p.server, "proxy.corp:8080");
    }

    #[test]
    fn explicit_proxy_rejects_empty_host() {
        assert!(parse_explicit_proxy(":8080").is_err());
        assert!(parse_explicit_proxy("http://").is_err());
        assert!(parse_explicit_proxy("://proxy.corp").is_err());
    }

    #[test]
    fn userinfo_without_password_yields_empty_password() {
        let p = parse_explicit_proxy("http://user@proxy:80").unwrap();
        assert_eq!(p.user.as_deref(), Some("user"));
        assert_eq!(p.pass.as_deref(), Some(""));
    }

    #[test]
    fn redact_keeps_scheme_and_host() {
        let r = redact_proxy_userinfo("http://emp001:s3cret@proxy.corp:8080");
        assert_eq!(r, "http://***@proxy.corp:8080");
        assert!(!r.contains("s3cret"));
        assert_eq!(redact_proxy_userinfo("proxy.corp:8080"), "proxy.corp:8080");
        assert_eq!(
            redact_proxy_userinfo("https://fixture-user:fixture-@-secret@proxy.corp:443"),
            "https://***@proxy.corp:443"
        );
    }

    #[test]
    fn explicit_proxy_rejects_free_text_host() {
        // E2E pins "not a url" to the validation error, so free text must
        // not silently parse as a schemeless host.
        assert!(parse_explicit_proxy("not a url").is_err());
        assert!(parse_explicit_proxy("proxy.corp").is_ok());
        assert!(parse_explicit_proxy("[::1]:8080").is_ok());
    }

    #[test]
    fn validate_proxy_url_composes_contract_prefix() {
        let err = validate_proxy_url("not a url").unwrap_err();
        assert!(err.contains("invalid update proxy"), "{err}");
        let err = validate_proxy_url("socks5://alice:s3cret@127.0.0.1:1080").unwrap_err();
        assert!(err.contains("invalid update proxy"), "{err}");
        assert!(!err.contains("s3cret"), "{err}");
        assert!(err.contains("***@"), "{err}");
        assert!(validate_proxy_url("http://127.0.0.1:7890").is_ok());
    }

    #[test]
    fn wininet_per_protocol_collapses_to_https_entry() {
        let raw = "http=10.0.0.1:80;https=10.0.0.2:443;socks=10.0.0.3:1080";
        assert_eq!(
            collapse_wininet_static(raw).unwrap().as_deref(),
            Some("10.0.0.2:443")
        );
        // https= missing falls back to http=
        assert_eq!(
            collapse_wininet_static("http=10.0.0.1:80;ftp=1.2.3.4:21")
                .unwrap()
                .as_deref(),
            Some("10.0.0.1:80")
        );
        // bare value passes through, scheme stripped
        assert_eq!(
            collapse_wininet_static("http://proxy.corp:8080")
                .unwrap()
                .as_deref(),
            Some("proxy.corp:8080")
        );
        assert_eq!(collapse_wininet_static("  ").unwrap(), None);
    }

    #[test]
    fn no_proxy_matching_covers_exact_suffix_and_wildcard() {
        let np = Some("localhost,.corp.example.com,api.internal".to_string());
        assert!(no_proxy_matches(np.clone(), "localhost"));
        assert!(no_proxy_matches(np.clone(), "host.corp.example.com"));
        assert!(no_proxy_matches(np.clone(), "api.internal"));
        assert!(!no_proxy_matches(np.clone(), "api.github.com"));
        assert!(!no_proxy_matches(None, "api.github.com"));
        assert!(no_proxy_matches(Some("*".to_string()), "anything.host"));
    }

    #[test]
    fn env_proxy_priority_https_first_and_no_proxy_wins() {
        let vars = |name: &str| match name {
            "HTTPS_PROXY" => Some("https-proxy.corp:8443".to_string()),
            "HTTP_PROXY" => Some("http-proxy.corp:8080".to_string()),
            _ => None,
        };
        assert_eq!(
            resolve_env_proxy(vars, "api.github.com")
                .unwrap()
                .as_deref(),
            Some("https-proxy.corp:8443")
        );
        let vars2 = |name: &str| match name {
            "HTTPS_PROXY" => Some("https-proxy.corp:8443".to_string()),
            "NO_PROXY" => Some(".github.com".to_string()),
            _ => None,
        };
        assert!(resolve_env_proxy(vars2, "api.github.com")
            .unwrap()
            .is_none());
    }

    #[test]
    fn env_proxy_blank_values_are_unconfigured() {
        for variable in [
            "HTTPS_PROXY",
            "https_proxy",
            "HTTP_PROXY",
            "http_proxy",
            "ALL_PROXY",
            "all_proxy",
        ] {
            for value in ["", " \t\r\n "] {
                let selected = resolve_env_proxy(
                    |name| (name == variable).then(|| value.to_string()),
                    "updates.fixture.invalid",
                );
                assert_eq!(
                    selected,
                    Ok(None),
                    "blank {variable} must permit system/direct fallback"
                );
            }
        }
    }

    #[test]
    fn env_proxy_blank_high_priority_keeps_valid_lower_priority() {
        let lower_case_https = resolve_env_proxy(
            |name| match name {
                "HTTPS_PROXY" => Some("   ".into()),
                "https_proxy" => Some(" http://lower-case.fixture:8081 ".into()),
                "HTTP_PROXY" => Some("http://http.fixture:8082".into()),
                _ => None,
            },
            "updates.fixture.invalid",
        )
        .unwrap();
        assert_eq!(lower_case_https.as_deref(), Some("lower-case.fixture:8081"));
        let http = resolve_env_proxy(
            |name| match name {
                "HTTPS_PROXY" | "https_proxy" => Some(String::new()),
                "HTTP_PROXY" => Some("http://http.fixture:8082".into()),
                "ALL_PROXY" => Some("http://all.fixture:8083".into()),
                _ => None,
            },
            "updates.fixture.invalid",
        )
        .unwrap();
        assert_eq!(http.as_deref(), Some("http.fixture:8082"));
        let all = resolve_env_proxy(
            |name| match name {
                "HTTPS_PROXY" | "https_proxy" | "HTTP_PROXY" | "http_proxy" => Some(" \t ".into()),
                "ALL_PROXY" => Some("http://all.fixture:8083".into()),
                _ => None,
            },
            "updates.fixture.invalid",
        )
        .unwrap();
        assert_eq!(all.as_deref(), Some("all.fixture:8083"));
    }

    #[test]
    fn env_proxy_parse_error_names_source_and_redacts_userinfo() {
        let error = resolve_env_proxy(
            |name| match name {
                "HTTP_PROXY" => Some("socks5://alice:fixture-secret@proxy.corp:1080".into()),
                _ => None,
            },
            "updates.fixture.invalid",
        )
        .unwrap_err();
        assert!(
            error.contains("invalid update proxy environment HTTP_PROXY"),
            "{error}"
        );
        assert!(error.contains("only HTTP proxies"), "{error}");
        assert!(!error.contains("fixture-secret"), "{error}");
    }

    #[test]
    fn env_proxy_https_url_is_an_error_not_a_silent_direct_fallback() {
        let error = resolve_env_proxy(
            |name| match name {
                "HTTPS_PROXY" => Some("https://fixture-user:fixture-secret@proxy.corp:443".into()),
                "HTTP_PROXY" => Some("http://different-proxy:8080".into()),
                _ => None,
            },
            "updates.fixture.invalid",
        )
        .unwrap_err();
        assert!(error.contains("invalid update proxy environment HTTPS_PROXY"));
        assert!(error.contains("TLS-to-proxy"));
        assert!(!error.contains("fixture-secret"));
        assert!(resolve_env_proxy(
            |name| match name {
                "HTTPS_PROXY" => Some("https://proxy.corp:443".into()),
                "NO_PROXY" => Some("updates.fixture.invalid".into()),
                _ => None,
            },
            "updates.fixture.invalid"
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn wininet_https_urls_are_not_stripped_but_target_selectors_remain_supported() {
        for value in [
            "https://proxy.corp:443",
            "https://fixture-user:fixture=secret@proxy.corp:443",
            "http=ordinary:80;https=https://proxy.corp:443",
        ] {
            assert!(collapse_wininet_static(value)
                .unwrap_err()
                .contains("TLS-to-proxy"));
        }
        assert_eq!(
            collapse_wininet_static("http=ordinary:80;https=secure-target-proxy:443")
                .unwrap()
                .as_deref(),
            Some("secure-target-proxy:443")
        );
        assert_eq!(
            collapse_wininet_static("proxy-one:80;proxy-two:81")
                .unwrap()
                .as_deref(),
            Some("proxy-one:80;proxy-two:81")
        );
    }

    #[test]
    fn http_proxy_keeps_https_target_support() {
        assert!(
            crack_url("https://updates.fixture.invalid/release")
                .unwrap()
                .https
        );
        assert_eq!(
            parse_explicit_proxy("http://proxy.corp:8080")
                .unwrap()
                .server,
            "proxy.corp:8080"
        );
    }

    #[test]
    fn winhttp_error_tags_match_documented_codes() {
        assert_eq!(winhttp_error_tag(12_002), "timeout");
        assert_eq!(winhttp_error_tag(12_007), "resolve");
        assert_eq!(winhttp_error_tag(12_029), "connect");
        assert_eq!(winhttp_error_tag(12_030), "connect");
        assert_eq!(winhttp_error_tag(12_001), "other");
    }

    #[test]
    fn hresult_wrapped_winhttp_codes_map_to_the_same_tag() {
        // The live shapes observed from windows::core::Error: HRESULT_FROM_WIN32
        // wrapping (0x8007xxxx) must classify identically to the bare code —
        // the dead-proxy E2E pins [connect] for a refused 127.0.0.1:1.
        assert_eq!(win32_code(0x8007_2EFD_u32 as i32), 12_029);
        assert_eq!(
            winhttp_error_tag(win32_code(0x8007_2EFD_u32 as i32)),
            "connect"
        );
        assert_eq!(
            winhttp_error_tag(win32_code(0x8007_2EE2_u32 as i32)),
            "timeout"
        );
        assert_eq!(
            winhttp_error_tag(win32_code(0x8007_2EE7_u32 as i32)),
            "resolve"
        );
        assert_eq!(winhttp_error_tag(win32_code(12_002_i32)), "timeout");
    }

    #[test]
    fn presets_bound_check_tighter_than_download() {
        assert_eq!(Preset::Check.timeouts(), (10_000, 10_000, 10_000, 10_000));
        assert_eq!(
            Preset::Download.timeouts(),
            (10_000, 10_000, 30_000, 30_000)
        );
        assert_eq!(Preset::Check.overall_deadline(), Duration::from_secs(30));
        assert_eq!(
            Preset::Download.overall_deadline(),
            Duration::from_secs(300)
        );
    }

    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    struct ProxyServer {
        addr: std::net::SocketAddr,
        join: Option<thread::JoinHandle<Vec<String>>>,
    }

    impl ProxyServer {
        fn start(responses: Vec<String>) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback proxy");
            let addr = listener.local_addr().expect("loopback addr");
            listener
                .set_nonblocking(true)
                .expect("nonblocking listener");
            let join = thread::spawn(move || {
                let mut requests = Vec::new();
                let deadline = Instant::now() + Duration::from_secs(10);
                for response in responses {
                    loop {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                // Windows inherits non-blocking mode from the
                                // listening socket; restore blocking mode so
                                // read() actually waits up to the read timeout.
                                stream.set_nonblocking(false).expect("blocking stream");
                                stream
                                    .set_read_timeout(Some(Duration::from_secs(5)))
                                    .expect("read timeout");
                                let mut buf = [0u8; 16 * 1024];
                                let mut request = Vec::new();
                                loop {
                                    match stream.read(&mut buf) {
                                        Ok(0) => break,
                                        Ok(n) => {
                                            request.extend_from_slice(&buf[..n]);
                                            if request.windows(4).any(|w| w == b"\r\n\r\n") {
                                                break;
                                            }
                                        }
                                        Err(e)
                                            if e.kind() == std::io::ErrorKind::WouldBlock
                                                || e.kind() == std::io::ErrorKind::TimedOut =>
                                        {
                                            break
                                        }
                                        Err(e) => panic!("proxy read failed: {e}"),
                                    }
                                }
                                requests.push(String::from_utf8_lossy(&request).into_owned());
                                stream.write_all(response.as_bytes()).expect("proxy write");
                                stream.flush().expect("proxy flush");
                                break;
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                if Instant::now() >= deadline {
                                    panic!("loopback proxy timed out waiting for a request");
                                }
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(e) => panic!("proxy accept failed: {e}"),
                        }
                    }
                }
                requests
            });
            Self {
                addr,
                join: Some(join),
            }
        }

        fn url(&self) -> String {
            format!("http://{}", self.addr)
        }

        fn finish(mut self) -> Vec<String> {
            self.join
                .take()
                .expect("proxy thread")
                .join()
                .expect("proxy")
        }
    }

    fn proxy_response(status: &str, headers: &[(&str, &str)], body: &str) -> String {
        let mut response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (name, value) in headers {
            response.push_str(&format!("{name}: {value}\r\n"));
        }
        response.push_str("\r\n");
        response.push_str(body);
        response
    }

    #[test]
    fn no_redirect_exposes_location_without_following() {
        let server = ProxyServer::start(vec![proxy_response(
            "302 Found",
            &[(
                "Location",
                "http://updates.fixture.invalid/releases/tag/v1.2.4",
            )],
            "",
        )]);
        let response = http_get_no_redirect(
            "http://updates.fixture.invalid/releases/latest",
            &[],
            &ProxyChoice::Explicit(server.url()),
            Preset::Check,
        )
        .expect("302 response");
        assert_eq!(response.status, 302);
        assert_eq!(
            response.headers.location.as_deref(),
            Some("http://updates.fixture.invalid/releases/tag/v1.2.4")
        );
        let requests = server.finish();
        assert_eq!(requests.len(), 1, "no-redirect must not issue a second GET");
        assert!(requests[0].contains("releases/latest"));
    }

    #[test]
    fn default_redirect_policy_follows_302() {
        let server = ProxyServer::start(vec![
            proxy_response(
                "302 Found",
                &[("Location", "http://updates.fixture.invalid/final")],
                "",
            ),
            proxy_response("200 OK", &[], "ok"),
        ]);
        let response = http_get(
            "http://updates.fixture.invalid/releases/latest",
            &[],
            &ProxyChoice::Explicit(server.url()),
            Preset::Check,
        )
        .expect("followed response");
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"ok");
        let requests = server.finish();
        assert_eq!(requests.len(), 2, "redirect target must be requested");
        assert!(requests[1].contains("updates.fixture.invalid/final"));
    }

    #[test]
    fn rate_limit_headers_are_exposed() {
        let server = ProxyServer::start(vec![proxy_response(
            "403 Forbidden",
            &[
                ("X-RateLimit-Remaining", "0"),
                ("X-RateLimit-Reset", "1730000000"),
            ],
            r#"{"message":"API rate limit exceeded"}"#,
        )]);
        let response = http_get_no_redirect(
            "http://updates.fixture.invalid/releases/latest",
            &[],
            &ProxyChoice::Explicit(server.url()),
            Preset::Check,
        )
        .expect("403 response");
        assert_eq!(response.status, 403);
        assert_eq!(response.headers.rate_limit_remaining.as_deref(), Some("0"));
        assert_eq!(
            response.headers.rate_limit_reset.as_deref(),
            Some("1730000000")
        );
        let _ = server.finish();
    }

    #[test]
    fn retry_after_header_is_exposed() {
        let server = ProxyServer::start(vec![proxy_response(
            "429 Too Many Requests",
            &[("Retry-After", "120")],
            "",
        )]);
        let response = http_get_no_redirect(
            "http://updates.fixture.invalid/releases/latest",
            &[],
            &ProxyChoice::Explicit(server.url()),
            Preset::Check,
        )
        .expect("429 response");
        assert_eq!(response.status, 429);
        assert_eq!(response.headers.retry_after.as_deref(), Some("120"));
        let _ = server.finish();
    }

    /// Live-network smoke probe for the WinHTTP stack (direct or whatever
    /// proxy the machine resolves). Not part of the regular suite:
    /// `cargo test -- --ignored update_live_probe` runs it on demand.
    #[test]
    #[ignore = "live network probe"]
    fn update_live_probe() {
        let resp = http_get(
            "https://api.github.com/repos/ZouDongj/ZTerm/releases/latest",
            &[
                ("User-Agent", concat!("zterm/", env!("CARGO_PKG_VERSION"))),
                ("Accept", "application/vnd.github+json"),
            ],
            &ProxyChoice::Auto,
            Preset::Check,
        )
        .expect("live probe failed");
        let ascii = String::from_utf8_lossy(&resp.body[..resp.body.len().min(400)]);
        println!(
            "live probe: status={} bytes={} body_head={:?}",
            resp.status,
            resp.body.len(),
            ascii
        );
        assert_eq!(resp.status, 200, "unexpected status");
    }
}
