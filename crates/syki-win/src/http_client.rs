//! Thin Windows WinHTTP client wrapper replacing `ureq` inside `syki-win`.
//!
//! Uses the existing `windows` crate (`Win32_Networking_WinHttp`) to provide:
//! - Persistent `HINTERNET` session handles with HTTP/1.1 keep-alive pooling
//! - Automatic Windows system proxy rules for external hosts and `NO_PROXY` for loopback
//! - System Windows certificate store TLS validation for HTTPS (never weakened)
//! - Bounded manual HTTP/HTTPS redirect handling with cross-origin auth header stripping
//!   and HTTPS->HTTP downgrade protection
//! - Per-request connect, send, receive, and overall timeouts
//! - Streaming `std::io::Read` response bodies with immediate chunk delivery for SSE & SHA-256
//! - Deterministic RAII `Drop` guards for every `HINTERNET` handle

use std::ffi::c_void;
use std::fmt;
use std::io::{self, Read};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use windows::core::PCWSTR;
use windows::Win32::Foundation::GetLastError;
use windows::Win32::Networking::WinHttp::{
    WinHttpAddRequestHeaders, WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
    WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
    WinHttpSendRequest, WinHttpSetOption, WinHttpSetStatusCallback, WinHttpSetTimeouts,
    ERROR_WINHTTP_CANNOT_CONNECT, ERROR_WINHTTP_CONNECTION_ERROR, ERROR_WINHTTP_NAME_NOT_RESOLVED,
    ERROR_WINHTTP_SECURE_FAILURE, ERROR_WINHTTP_TIMEOUT, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_ADDREQ_FLAG_ADD,
    WINHTTP_ADDREQ_FLAG_REPLACE, WINHTTP_ASYNC_RESULT, WINHTTP_CALLBACK_FLAG_DATA_AVAILABLE,
    WINHTTP_CALLBACK_FLAG_HEADERS_AVAILABLE, WINHTTP_CALLBACK_FLAG_READ_COMPLETE,
    WINHTTP_CALLBACK_FLAG_REQUEST_ERROR, WINHTTP_CALLBACK_FLAG_SENDREQUEST_COMPLETE,
    WINHTTP_CALLBACK_STATUS_DATA_AVAILABLE, WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING,
    WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE, WINHTTP_CALLBACK_STATUS_READ_COMPLETE,
    WINHTTP_CALLBACK_STATUS_REQUEST_ERROR, WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE,
    WINHTTP_FLAG_ASYNC, WINHTTP_FLAG_SECURE, WINHTTP_OPEN_REQUEST_FLAGS,
    WINHTTP_OPTION_CONTEXT_VALUE, WINHTTP_OPTION_REDIRECT_POLICY,
    WINHTTP_OPTION_REDIRECT_POLICY_NEVER, WINHTTP_QUERY_FLAG_NUMBER,
    WINHTTP_QUERY_RAW_HEADERS_CRLF, WINHTTP_QUERY_STATUS_CODE, WINHTTP_QUERY_STATUS_TEXT,
    WINHTTP_STATUS_CALLBACK,
};

const DEFAULT_USER_AGENT: &str = "syki-app";
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECT_HOPS: usize = 10;
const MAX_RESPONSE_STRING_BYTES: usize = 64 * 1024 * 1024;
const BODY_READ_BUF_CAP: usize = 64 * 1024;
const ASYNC_CALLBACK_FLAGS: u32 = WINHTTP_CALLBACK_FLAG_SENDREQUEST_COMPLETE
    | WINHTTP_CALLBACK_FLAG_HEADERS_AVAILABLE
    | WINHTTP_CALLBACK_FLAG_DATA_AVAILABLE
    | WINHTTP_CALLBACK_FLAG_READ_COMPLETE
    | WINHTTP_CALLBACK_FLAG_REQUEST_ERROR
    | WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING;
const SENSITIVE_REDIRECT_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "x-api-key",
    "x-goog-api-key",
];
const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
const WSAETIMEDOUT: u32 = 10060;

/// RAII wrapper around a WinHTTP `HINTERNET` handle (`*mut c_void`).
///
/// WinHTTP handles are documented by Microsoft to be thread-safe.
struct WinHttpHandle(*mut c_void);

// SAFETY: WinHTTP `HINTERNET` handles are thread-safe and intended to be shared across threads.
unsafe impl Send for WinHttpHandle {}
// SAFETY: WinHTTP `HINTERNET` handles are thread-safe and intended to be shared across threads.
unsafe impl Sync for WinHttpHandle {}

impl WinHttpHandle {
    fn new(raw: *mut c_void) -> Option<Self> {
        if raw.is_null() {
            None
        } else {
            Some(Self(raw))
        }
    }

    fn raw(&self) -> *mut c_void {
        self.0
    }
}

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` is a valid non-null WinHTTP handle owned by this guard.
            let _ = unsafe { WinHttpCloseHandle(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}

/// Parsed HTTP/HTTPS URL components.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedUrl {
    pub(crate) is_https: bool,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) path_and_query: String,
}

impl ParsedUrl {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        let (is_https, rest) = if let Some(r) = strip_ascii_prefix_ignore_case(trimmed, "https://")
        {
            (true, r)
        } else if let Some(r) = strip_ascii_prefix_ignore_case(trimmed, "http://") {
            (false, r)
        } else {
            return Err(format!("unsupported or invalid URL scheme: {trimmed}"));
        };

        // Strip fragment (#...) — HTTP requests never send fragments.
        let without_frag = rest.split('#').next().unwrap_or(rest);

        // Split authority from path/query.
        let (authority, path_and_query) = match without_frag.find(['/', '?']) {
            Some(idx) => {
                let (auth, tail) = without_frag.split_at(idx);
                if tail.starts_with('?') {
                    (auth, format!("/{tail}"))
                } else {
                    (auth, tail.to_string())
                }
            }
            None => (without_frag, "/".to_string()),
        };

        if authority.is_empty() {
            return Err("URL missing host".to_string());
        }
        if authority.contains('@') {
            return Err("URL userinfo is not supported".to_string());
        }
        if authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("URL host contains invalid whitespace or control characters".to_string());
        }
        if path_and_query.chars().any(|c| c.is_control()) {
            return Err("URL path contains control characters".to_string());
        }

        let default_port = if is_https { 443 } else { 80 };
        let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
            let Some(close_idx) = after_open.find(']') else {
                return Err("URL has unclosed IPv6 host bracket".to_string());
            };
            let ipv6_host = &after_open[..close_idx];
            if ipv6_host.is_empty() {
                return Err("URL has empty IPv6 host".to_string());
            }
            let port_part = &after_open[close_idx + 1..];
            let port = if port_part.is_empty() {
                default_port
            } else if let Some(p_str) = port_part.strip_prefix(':') {
                parse_port(p_str)?
            } else {
                return Err("URL has invalid suffix after IPv6 host".to_string());
            };
            (ipv6_host.to_string(), port)
        } else if let Some((h, p_str)) = authority.rsplit_once(':') {
            if h.is_empty() {
                return Err("URL missing host before port".to_string());
            }
            if h.contains(':') {
                return Err("unbracketed IPv6 host in URL".to_string());
            }
            (h.to_string(), parse_port(p_str)?)
        } else {
            (authority.to_string(), default_port)
        };

        Ok(Self {
            is_https,
            host,
            port,
            path_and_query,
        })
    }

    pub(crate) fn is_loopback(&self) -> bool {
        self.host.eq_ignore_ascii_case("localhost")
            || self.host == "127.0.0.1"
            || self.host == "::1"
    }

    pub(crate) fn same_origin(&self, other: &Self) -> bool {
        self.is_https == other.is_https
            && self.port == other.port
            && self.host.eq_ignore_ascii_case(&other.host)
    }
}

fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301..=303 | 307 | 308)
}

fn is_sensitive_redirect_header(name: &str) -> bool {
    SENSITIVE_REDIRECT_HEADERS
        .iter()
        .any(|sensitive| name.eq_ignore_ascii_case(sensitive))
}

fn is_body_framing_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("content-length")
        || name.eq_ignore_ascii_case("content-type")
        || name.eq_ignore_ascii_case("transfer-encoding")
}

/// Returns `true` when `s` starts with an RFC 3986 scheme (`ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":"`)
/// before any path, query, or fragment delimiter.
fn has_url_scheme(s: &str) -> bool {
    let Some(delim_idx) = s.find([':', '/', '?', '#']) else {
        return false;
    };
    if s.as_bytes()[delim_idx] != b':' || delim_idx == 0 {
        return false;
    }
    let scheme = &s.as_bytes()[..delim_idx];
    scheme[0].is_ascii_alphabetic()
        && scheme[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

fn normalize_dot_segments(path: &str) -> String {
    let stripped = path.strip_prefix('/').unwrap_or(path);
    let mut segments: Vec<&str> = Vec::new();
    let mut last_was_dot = false;
    for seg in stripped.split('/') {
        match seg {
            "." => {
                last_was_dot = true;
            }
            ".." => {
                segments.pop();
                last_was_dot = true;
            }
            other => {
                segments.push(other);
                last_was_dot = false;
            }
        }
    }
    if last_was_dot && !segments.is_empty() && segments.last() != Some(&"") {
        segments.push("");
    }
    format!("/{}", segments.join("/"))
}

fn resolve_redirect_url(current: &ParsedUrl, location: &str) -> Result<ParsedUrl, String> {
    let loc = location.trim();
    if loc.is_empty() {
        return Err("redirect Location header is empty".to_string());
    }
    if loc.chars().any(|c| c.is_control()) {
        return Err("redirect Location contains control characters".to_string());
    }

    let next = if loc.starts_with("//") {
        let scheme = if current.is_https { "https:" } else { "http:" };
        ParsedUrl::parse(&format!("{scheme}{loc}"))?
    } else if has_url_scheme(loc) {
        ParsedUrl::parse(loc)?
    } else {
        let without_frag = loc.split('#').next().unwrap_or(loc);
        let path_and_query = if without_frag.is_empty() {
            current.path_and_query.clone()
        } else if without_frag.starts_with('/') {
            match without_frag.split_once('?') {
                Some((p, q)) => format!("{}?{q}", normalize_dot_segments(p)),
                None => normalize_dot_segments(without_frag),
            }
        } else if without_frag.starts_with('?') {
            let base_path = current
                .path_and_query
                .split('?')
                .next()
                .unwrap_or(&current.path_and_query);
            format!("{base_path}{without_frag}")
        } else {
            let base_path = current
                .path_and_query
                .split('?')
                .next()
                .unwrap_or(&current.path_and_query);
            let base_dir = match base_path.rfind('/') {
                Some(idx) => &base_path[..=idx],
                None => "/",
            };
            let merged = format!("{base_dir}{without_frag}");
            match merged.split_once('?') {
                Some((p, q)) => format!("{}?{q}", normalize_dot_segments(p)),
                None => normalize_dot_segments(&merged),
            }
        };
        ParsedUrl {
            is_https: current.is_https,
            host: current.host.clone(),
            port: current.port,
            path_and_query,
        }
    };

    if current.is_https && !next.is_https {
        return Err("refusing HTTPS-to-HTTP redirect downgrade".to_string());
    }

    Ok(next)
}

fn apply_redirect_transition<'b>(
    status: u16,
    current_url: &ParsedUrl,
    next_url: &ParsedUrl,
    method: &'static str,
    body: &'b [u8],
    headers: &mut Vec<(String, String)>,
) -> (&'static str, &'b [u8]) {
    if !current_url.same_origin(next_url) {
        headers.retain(|(name, _)| !is_sensitive_redirect_header(name));
    }

    match status {
        301..=303 => {
            if !method.eq_ignore_ascii_case("GET") && !method.eq_ignore_ascii_case("HEAD") {
                headers.retain(|(name, _)| !is_body_framing_header(name));
                ("GET", &[])
            } else {
                (method, body)
            }
        }
        307 | 308 => (method, body),
        _ => (method, body),
    }
}

fn strip_ascii_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len()
        && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

fn parse_port(s: &str) -> Result<u16, String> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid URL port: {s}"));
    }
    let port: u16 = s.parse().map_err(|_| format!("invalid URL port: {s}"))?;
    if port == 0 {
        return Err("URL port must be non-zero".to_string());
    }
    Ok(port)
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn duration_to_winhttp_ms(d: Duration) -> i32 {
    if d.is_zero() {
        return 0;
    }
    d.as_millis().clamp(1, i32::MAX as u128) as i32
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct EffectiveTimeouts {
    resolve_ms: i32,
    connect_ms: i32,
    send_ms: i32,
    receive_ms: i32,
    deadline: Option<Instant>,
}

fn compute_effective_timeouts(
    connect_timeout: Duration,
    read_timeout: Option<Duration>,
    write_timeout: Duration,
    overall_timeout: Option<Duration>,
    now: Instant,
) -> EffectiveTimeouts {
    let eff_connect = match overall_timeout {
        Some(ot) => connect_timeout.min(ot),
        None => connect_timeout,
    };
    let eff_send = match overall_timeout {
        Some(ot) => write_timeout.min(ot),
        None => write_timeout,
    };
    let eff_receive = match (read_timeout, overall_timeout) {
        (Some(rt), Some(ot)) => rt.min(ot),
        (Some(rt), None) => rt,
        (None, Some(ot)) => ot,
        (None, None) => DEFAULT_READ_TIMEOUT,
    };
    let eff_resolve = overall_timeout.unwrap_or(eff_connect);
    EffectiveTimeouts {
        resolve_ms: duration_to_winhttp_ms(eff_resolve),
        connect_ms: duration_to_winhttp_ms(eff_connect),
        send_ms: duration_to_winhttp_ms(eff_send),
        receive_ms: duration_to_winhttp_ms(eff_receive),
        deadline: overall_timeout.map(|ot| now + ot),
    }
}

fn parse_raw_headers_crlf(raw: &str) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    for line in raw.split("\r\n").skip(1) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let n = name.trim();
            let v = value.trim();
            if !n.is_empty() {
                headers.push((n.to_string(), v.to_string()));
            }
        }
    }
    headers
}

fn extract_media_type(content_type: &str) -> &str {
    content_type.split(';').next().map(str::trim).unwrap_or("")
}

fn is_winhttp_timeout_code(code: u32) -> bool {
    code == ERROR_WINHTTP_TIMEOUT || code == WSAETIMEDOUT
}

fn is_winhttp_tls_code(code: u32) -> bool {
    matches!(
        code,
        ERROR_WINHTTP_SECURE_FAILURE
            | 12037 // ERROR_WINHTTP_SECURE_CERT_DATE_INVALID
            | 12038 // ERROR_WINHTTP_SECURE_CERT_CN_INVALID
            | 12044 // ERROR_WINHTTP_CLIENT_AUTH_CERT_NEEDED
            | 12045 // ERROR_WINHTTP_SECURE_INVALID_CA
            | 12057 // ERROR_WINHTTP_SECURE_CERT_REV_FAILED
            | 12157 // ERROR_WINHTTP_SECURE_CHANNEL_ERROR
            | 12169 // ERROR_WINHTTP_SECURE_INVALID_CERT
            | 12170 // ERROR_WINHTTP_SECURE_CERT_REVOKED
            | 12179 // ERROR_WINHTTP_SECURE_CERT_WRONG_USAGE
    )
}

fn describe_winhttp_error(code: u32, context: &str) -> String {
    if is_winhttp_timeout_code(code) {
        format!("{context}: request timed out (winhttp error {code})")
    } else if code == ERROR_WINHTTP_CANNOT_CONNECT {
        format!("{context}: connection refused / cannot connect (winhttp error {code})")
    } else if code == ERROR_WINHTTP_NAME_NOT_RESOLVED {
        format!("{context}: DNS lookup failed (winhttp error {code})")
    } else if code == ERROR_WINHTTP_CONNECTION_ERROR {
        format!("{context}: connection reset (winhttp error {code})")
    } else if is_winhttp_tls_code(code) {
        format!("{context}: TLS certificate/handshake error (winhttp error {code})")
    } else {
        format!("{context}: transport error (winhttp error {code})")
    }
}

/// Transport-level error from WinHTTP or URL/header validation.
#[derive(Debug)]
pub(crate) struct TransportError {
    message: String,
    source: Option<io::Error>,
}

impl TransportError {
    fn from_winhttp(code: u32, context: &str) -> Self {
        let message = describe_winhttp_error(code, context);
        let source = if is_winhttp_timeout_code(code) {
            Some(io::Error::new(io::ErrorKind::TimedOut, message.clone()))
        } else {
            None
        };
        Self { message, source }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            source: None,
        }
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for TransportError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_ref()
            .map(|e| e as &(dyn std::error::Error + 'static))
    }
}

/// HTTP client error returned by [`HttpRequest`].
pub(crate) enum HttpError {
    /// Non-success HTTP status (`>= 400`) with the full [`HttpResponse`] so callers
    /// can inspect status text, headers, or read the response body snippet.
    Status(u16, HttpResponse),
    /// Network, DNS, TLS, timeout, or invalid URL/request error.
    Transport(TransportError),
}

impl fmt::Debug for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Status(code, resp) => f
                .debug_tuple("Status")
                .field(code)
                .field(&resp.status_text)
                .finish(),
            Self::Transport(err) => f.debug_tuple("Transport").field(err).finish(),
        }
    }
}

impl fmt::Display for HttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Status(code, resp) => {
                if resp.status_text.is_empty() {
                    write!(f, "HTTP {code}")
                } else {
                    write!(f, "HTTP {code} {}", resp.status_text)
                }
            }
            Self::Transport(err) => fmt::Display::fmt(err, f),
        }
    }
}

impl std::error::Error for HttpError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Status(_, _) => None,
            Self::Transport(err) => err.source(),
        }
    }
}

/// Builder for [`HttpClient`].
#[derive(Debug, Clone)]
pub(crate) struct HttpClientBuilder {
    connect_timeout: Duration,
    read_timeout: Option<Duration>,
    write_timeout: Duration,
    overall_timeout: Option<Duration>,
}

impl HttpClientBuilder {
    pub(crate) fn new() -> Self {
        Self {
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            read_timeout: None,
            write_timeout: DEFAULT_WRITE_TIMEOUT,
            overall_timeout: None,
        }
    }

    pub(crate) fn timeout_connect(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    pub(crate) fn timeout_read(mut self, timeout: Duration) -> Self {
        self.read_timeout = Some(timeout);
        self
    }

    pub(crate) fn timeout_write(mut self, timeout: Duration) -> Self {
        self.write_timeout = timeout;
        self
    }

    pub(crate) fn timeout(mut self, timeout: Duration) -> Self {
        self.overall_timeout = Some(timeout);
        self
    }

    pub(crate) fn build(self) -> HttpClient {
        HttpClient {
            default_session: SessionSlot::new(),
            loopback_session: SessionSlot::new(),
            connect_timeout: self.connect_timeout,
            read_timeout: self.read_timeout,
            write_timeout: self.write_timeout,
            overall_timeout: self.overall_timeout,
        }
    }
}

/// Retryable cache slot that stores only successfully initialized session handles.
///
/// Failed initialization attempts are never cached so subsequent requests recover
/// automatically after transient Windows network startup errors.
struct SessionSlot<T> {
    cached: Mutex<Option<Arc<T>>>,
}

impl<T> SessionSlot<T> {
    fn new() -> Self {
        Self {
            cached: Mutex::new(None),
        }
    }

    fn get_or_try_init<E, F>(&self, init: F) -> Result<Arc<T>, E>
    where
        F: FnOnce() -> Result<Arc<T>, E>,
    {
        let mut guard = self.cached.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = guard.as_ref() {
            return Ok(Arc::clone(existing));
        }
        let created = init()?;
        *guard = Some(Arc::clone(&created));
        Ok(created)
    }
}

/// Reusable WinHTTP client backed by persistent session handles for keep-alive pooling.
pub(crate) struct HttpClient {
    default_session: SessionSlot<WinHttpHandle>,
    loopback_session: SessionSlot<WinHttpHandle>,
    connect_timeout: Duration,
    read_timeout: Option<Duration>,
    write_timeout: Duration,
    overall_timeout: Option<Duration>,
}

impl HttpClient {
    pub(crate) fn builder() -> HttpClientBuilder {
        HttpClientBuilder::new()
    }

    pub(crate) fn get(&self, url: &str) -> HttpRequest<'_> {
        HttpRequest {
            client: self,
            method: "GET",
            url: url.to_string(),
            headers: Vec::new(),
            timeout: self.overall_timeout,
        }
    }

    pub(crate) fn post(&self, url: &str) -> HttpRequest<'_> {
        HttpRequest {
            client: self,
            method: "POST",
            url: url.to_string(),
            headers: Vec::new(),
            timeout: self.overall_timeout,
        }
    }

    fn session_for_host(&self, is_loopback: bool) -> Result<Arc<WinHttpHandle>, HttpError> {
        let slot = if is_loopback {
            &self.loopback_session
        } else {
            &self.default_session
        };
        slot.get_or_try_init(|| open_winhttp_session(is_loopback))
            .map_err(|code| HttpError::Transport(TransportError::from_winhttp(code, "WinHttpOpen")))
    }
}

fn open_winhttp_session(is_loopback: bool) -> Result<Arc<WinHttpHandle>, u32> {
    let ua = to_wide_null(DEFAULT_USER_AGENT);
    let access_type = if is_loopback {
        WINHTTP_ACCESS_TYPE_NO_PROXY
    } else {
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY
    };

    // SAFETY: `ua` is NUL-terminated UTF-16 and lives for the duration of the call.
    let mut raw = unsafe {
        WinHttpOpen(
            PCWSTR(ua.as_ptr()),
            access_type,
            PCWSTR::null(),
            PCWSTR::null(),
            WINHTTP_FLAG_ASYNC,
        )
    };
    if raw.is_null() && !is_loopback {
        // Fallback for older Windows environments where AUTOMATIC_PROXY is unavailable.
        // SAFETY: `ua` is NUL-terminated UTF-16 and lives for the duration of the call.
        raw = unsafe {
            WinHttpOpen(
                PCWSTR(ua.as_ptr()),
                WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                WINHTTP_FLAG_ASYNC,
            )
        };
    }

    match WinHttpHandle::new(raw) {
        Some(h) => Ok(Arc::new(h)),
        None => Err(last_win32_error()),
    }
}

fn last_win32_error() -> u32 {
    // SAFETY: `GetLastError` is always safe to call on Windows.
    unsafe { GetLastError().0 }
}

/// Configurable HTTP request created from an [`HttpClient`].
pub(crate) struct HttpRequest<'a> {
    client: &'a HttpClient,
    method: &'static str,
    url: String,
    headers: Vec<(String, String)>,
    timeout: Option<Duration>,
}

impl<'a> HttpRequest<'a> {
    pub(crate) fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    pub(crate) fn set(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }

    pub(crate) fn call(self) -> Result<HttpResponse, HttpError> {
        self.send_bytes(&[])
    }

    pub(crate) fn send_string(self, body: &str) -> Result<HttpResponse, HttpError> {
        self.send_bytes(body.as_bytes())
    }

    pub(crate) fn send_bytes(self, body: &[u8]) -> Result<HttpResponse, HttpError> {
        let mut current_url = ParsedUrl::parse(&self.url)
            .map_err(|e| HttpError::Transport(TransportError::invalid(e)))?;

        for (name, value) in &self.headers {
            if name.is_empty() || name.contains(['\r', '\n', ':']) || value.contains(['\r', '\n']) {
                return Err(HttpError::Transport(TransportError::invalid(format!(
                    "invalid HTTP header: {name}"
                ))));
            }
        }

        if u32::try_from(body.len()).is_err() {
            return Err(HttpError::Transport(TransportError::invalid(
                "request body exceeds 4 GiB limit",
            )));
        }

        let overall_deadline = self.timeout.map(|ot| Instant::now() + ot);
        let mut current_method = self.method;
        let mut current_body = body;
        let mut current_headers = self.headers;
        let mut hops: usize = 0;

        loop {
            let now = Instant::now();
            let remaining_overall = match overall_deadline {
                Some(dl) => {
                    if now >= dl {
                        return Err(HttpError::Transport(TransportError::from_winhttp(
                            ERROR_WINHTTP_TIMEOUT,
                            "WinHttpReceiveResponse",
                        )));
                    }
                    Some(dl.saturating_duration_since(now))
                }
                None => None,
            };

            let session = self.client.session_for_host(current_url.is_loopback())?;

            let host_w = to_wide_null(&current_url.host);
            // SAFETY: `session` is a valid session handle and `host_w` is NUL-terminated UTF-16.
            let connect_raw = unsafe {
                WinHttpConnect(session.raw(), PCWSTR(host_w.as_ptr()), current_url.port, 0)
            };
            let connect = WinHttpHandle::new(connect_raw).ok_or_else(|| {
                HttpError::Transport(TransportError::from_winhttp(
                    last_win32_error(),
                    "WinHttpConnect",
                ))
            })?;

            let verb_w = to_wide_null(current_method);
            let path_w = to_wide_null(&current_url.path_and_query);
            let flags = if current_url.is_https {
                WINHTTP_FLAG_SECURE
            } else {
                WINHTTP_OPEN_REQUEST_FLAGS(0)
            };
            // SAFETY: `connect` is a valid connection handle; `verb_w` and `path_w` are NUL-terminated UTF-16.
            let request_raw = unsafe {
                WinHttpOpenRequest(
                    connect.raw(),
                    PCWSTR(verb_w.as_ptr()),
                    PCWSTR(path_w.as_ptr()),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    std::ptr::null(),
                    flags,
                )
            };
            let request = WinHttpHandle::new(request_raw).ok_or_else(|| {
                HttpError::Transport(TransportError::from_winhttp(
                    last_win32_error(),
                    "WinHttpOpenRequest",
                ))
            })?;

            // Disable automatic WinHTTP redirects so cross-origin auth headers can be stripped
            // and HTTPS->HTTP downgrades / hop limits enforced manually.
            let redirect_policy: u32 = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            let policy_bytes = redirect_policy.to_ne_bytes();
            // SAFETY: `request` is a valid request handle and `policy_bytes` holds a valid `u32` option.
            if unsafe {
                WinHttpSetOption(
                    Some(request.raw()),
                    WINHTTP_OPTION_REDIRECT_POLICY,
                    Some(&policy_bytes),
                )
            }
            .is_err()
            {
                return Err(HttpError::Transport(TransportError::from_winhttp(
                    last_win32_error(),
                    "WinHttpSetOption(WINHTTP_OPTION_REDIRECT_POLICY)",
                )));
            }

            let eff = compute_effective_timeouts(
                self.client.connect_timeout,
                self.client.read_timeout,
                self.client.write_timeout,
                remaining_overall,
                now,
            );
            // When an overall deadline is set alongside a short streaming `read_timeout`
            // (e.g. 200 ms cancellation polling), let the header phase use the remaining
            // overall budget while `HttpBodyReader` enforces `read_timeout` non-destructively.
            let header_receive_ms = remaining_overall
                .map(duration_to_winhttp_ms)
                .unwrap_or(eff.receive_ms);
            // SAFETY: `request` is a valid request handle.
            if unsafe {
                WinHttpSetTimeouts(
                    request.raw(),
                    eff.resolve_ms,
                    eff.connect_ms,
                    eff.send_ms,
                    header_receive_ms,
                )
            }
            .is_err()
            {
                return Err(HttpError::Transport(TransportError::from_winhttp(
                    last_win32_error(),
                    "WinHttpSetTimeouts",
                )));
            }

            for (name, value) in &current_headers {
                let line = format!("{name}: {value}");
                let line_w: Vec<u16> = line.encode_utf16().collect();
                // SAFETY: `request` is a valid request handle and `line_w` is valid UTF-16.
                if unsafe {
                    WinHttpAddRequestHeaders(
                        request.raw(),
                        &line_w,
                        WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
                    )
                }
                .is_err()
                {
                    return Err(HttpError::Transport(TransportError::from_winhttp(
                        last_win32_error(),
                        "WinHttpAddRequestHeaders",
                    )));
                }
            }

            let mut request = AsyncRequestHandle::attach(request)?;
            let effective_read_timeout = if eff.receive_ms > 0 {
                Some(Duration::from_millis(eff.receive_ms as u64))
            } else {
                self.client.read_timeout
            };
            send_and_receive_async(
                &mut request,
                current_body,
                self.client.connect_timeout,
                self.client.write_timeout,
                effective_read_timeout,
                overall_deadline,
            )?;

            let status = query_status_code(request.raw())?;
            let status_text = query_header_string(request.raw(), WINHTTP_QUERY_STATUS_TEXT);
            let raw_headers = query_header_string(request.raw(), WINHTTP_QUERY_RAW_HEADERS_CRLF);
            let headers = parse_raw_headers_crlf(&raw_headers);

            if is_redirect_status(status) {
                if let Some((_, location)) = headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("Location"))
                {
                    drop(request);
                    drop(connect);
                    drop(session);

                    if hops >= MAX_REDIRECT_HOPS {
                        return Err(HttpError::Transport(TransportError::invalid(format!(
                            "too many redirects (exceeded {MAX_REDIRECT_HOPS} hops)"
                        ))));
                    }

                    let next_url = resolve_redirect_url(&current_url, location)
                        .map_err(|e| HttpError::Transport(TransportError::invalid(e)))?;

                    let (next_method, next_body) = apply_redirect_transition(
                        status,
                        &current_url,
                        &next_url,
                        current_method,
                        current_body,
                        &mut current_headers,
                    );
                    current_url = next_url;
                    current_method = next_method;
                    current_body = next_body;
                    hops += 1;
                    continue;
                }
            }

            // Disable WinHTTP's destructive internal receive timer for the body-read phase
            // so `HttpBodyReader` can surface non-destructive `read_timeout` polls (e.g. 200 ms)
            // via `Condvar::wait_timeout` without WinHTTP aborting the underlying connection.
            // SAFETY: `request` is a valid open request handle.
            let _ = unsafe {
                WinHttpSetTimeouts(
                    request.raw(),
                    eff.resolve_ms,
                    eff.connect_ms,
                    eff.send_ms,
                    0,
                )
            };

            let reader = HttpBodyReader(Box::new(HttpBodyReaderInner {
                request,
                read_buf: Vec::new(),
                buffered_start: 0,
                buffered_end: 0,
                phase: BodyReadPhase::Idle,
                _connect: connect,
                _session: session,
                read_timeout: self.client.read_timeout,
                deadline: overall_deadline,
            }));
            let response = HttpResponse {
                status,
                status_text,
                headers,
                reader,
            };

            if status >= 400 {
                return Err(HttpError::Status(status, response));
            } else {
                return Ok(response);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AsyncCompletion {
    SendRequestComplete,
    HeadersAvailable,
    DataAvailable(u32),
    ReadComplete(u32),
    RequestError { error: u32 },
}

#[derive(Default)]
struct AsyncInner {
    completion: Option<AsyncCompletion>,
    handle_closed: bool,
}

struct AsyncRequestState {
    inner: Mutex<AsyncInner>,
    cv: Condvar,
}

enum WaitOutcome {
    Completed(AsyncCompletion),
    TimedOut,
    Closed,
}

impl AsyncRequestState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(AsyncInner::default()),
            cv: Condvar::new(),
        }
    }

    fn clear_completion(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.completion = None;
    }

    fn wait_completion(&self, deadline: Option<Instant>) -> WaitOutcome {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(ev) = guard.completion.take() {
                return WaitOutcome::Completed(ev);
            }
            if guard.handle_closed {
                return WaitOutcome::Closed;
            }
            match deadline {
                Some(dl) => {
                    let now = Instant::now();
                    if now >= dl {
                        return WaitOutcome::TimedOut;
                    }
                    let remaining = dl.saturating_duration_since(now);
                    let (next_guard, wait_res) = self
                        .cv
                        .wait_timeout(guard, remaining)
                        .unwrap_or_else(|e| e.into_inner());
                    guard = next_guard;
                    if let Some(ev) = guard.completion.take() {
                        return WaitOutcome::Completed(ev);
                    }
                    if guard.handle_closed {
                        return WaitOutcome::Closed;
                    }
                    if wait_res.timed_out() || Instant::now() >= dl {
                        return WaitOutcome::TimedOut;
                    }
                }
                None => {
                    guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
            }
        }
    }

    fn wait_until_closed(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.handle_closed {
            guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }
}

fn is_invalid_status_callback(cb: WINHTTP_STATUS_CALLBACK) -> bool {
    cb.is_some_and(|f| (f as *const () as usize) == usize::MAX)
}

unsafe extern "system" fn winhttp_status_callback(
    _hinternet: *mut c_void,
    dw_context: usize,
    dw_internet_status: u32,
    lpv_status_information: *mut c_void,
    dw_status_information_length: u32,
) {
    if dw_context == 0 {
        return;
    }

    // SAFETY: `dw_context` was created with `Arc::into_raw` in `AsyncRequestHandle::attach`
    // and remains valid until `WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING` reclaims it below.
    let state = unsafe { &*(dw_context as *const AsyncRequestState) };

    if dw_internet_status == WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING {
        {
            let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.handle_closed = true;
            state.cv.notify_all();
        }
        // SAFETY: WinHTTP guarantees `HANDLE_CLOSING` is the final callback for this handle.
        let _ = unsafe { Arc::from_raw(dw_context as *const AsyncRequestState) };
        return;
    }

    let event = match dw_internet_status {
        WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE => Some(AsyncCompletion::SendRequestComplete),
        WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE => Some(AsyncCompletion::HeadersAvailable),
        WINHTTP_CALLBACK_STATUS_DATA_AVAILABLE => {
            let available = if !lpv_status_information.is_null()
                && (dw_status_information_length as usize) >= std::mem::size_of::<u32>()
            {
                // SAFETY: WinHTTP passes a pointer to a `u32` byte count for `DATA_AVAILABLE`.
                unsafe { *(lpv_status_information as *const u32) }
            } else {
                0
            };
            Some(AsyncCompletion::DataAvailable(available))
        }
        WINHTTP_CALLBACK_STATUS_READ_COMPLETE => {
            Some(AsyncCompletion::ReadComplete(dw_status_information_length))
        }
        WINHTTP_CALLBACK_STATUS_REQUEST_ERROR => {
            let error = if !lpv_status_information.is_null()
                && (dw_status_information_length as usize)
                    >= std::mem::size_of::<WINHTTP_ASYNC_RESULT>()
            {
                // SAFETY: WinHTTP passes a pointer to `WINHTTP_ASYNC_RESULT` for `REQUEST_ERROR`.
                let res = unsafe { &*(lpv_status_information as *const WINHTTP_ASYNC_RESULT) };
                res.dwError
            } else {
                ERROR_WINHTTP_CONNECTION_ERROR
            };
            Some(AsyncCompletion::RequestError { error })
        }
        _ => None,
    };

    if let Some(ev) = event {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.completion = Some(ev);
        state.cv.notify_all();
    }
}

/// RAII wrapper around an async WinHTTP request handle and its callback state.
///
/// Closing this handle calls `WinHttpCloseHandle` and waits for
/// `WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING`, guaranteeing immediate cancellation
/// of any in-flight operation and ensuring no WinHTTP callback still references
/// send or read buffers after teardown.
struct AsyncRequestHandle {
    handle: Option<WinHttpHandle>,
    state: Arc<AsyncRequestState>,
    ctx_ptr: usize,
}

impl AsyncRequestHandle {
    fn attach(request: WinHttpHandle) -> Result<Self, HttpError> {
        let state = Arc::new(AsyncRequestState::new());
        // SAFETY: `request` is a valid WinHTTP request handle; `winhttp_status_callback`
        // matches `WINHTTP_STATUS_CALLBACK`.
        let prev = unsafe {
            WinHttpSetStatusCallback(
                request.raw(),
                Some(winhttp_status_callback),
                ASYNC_CALLBACK_FLAGS,
                0,
            )
        };
        if is_invalid_status_callback(prev) {
            return Err(HttpError::Transport(TransportError::from_winhttp(
                last_win32_error(),
                "WinHttpSetStatusCallback",
            )));
        }

        let ctx_ptr = Arc::into_raw(Arc::clone(&state)) as usize;
        let ctx_bytes = ctx_ptr.to_ne_bytes();
        // SAFETY: `request` is valid and `ctx_bytes` holds a `DWORD_PTR` (`usize`).
        if unsafe {
            WinHttpSetOption(
                Some(request.raw()),
                WINHTTP_OPTION_CONTEXT_VALUE,
                Some(&ctx_bytes),
            )
        }
        .is_err()
        {
            let err = last_win32_error();
            // Detach callback before dropping `request` and reclaiming the raw `Arc`.
            // SAFETY: Clearing callback on a valid request handle with no active async I/O.
            let _ = unsafe { WinHttpSetStatusCallback(request.raw(), None, 0, 0) };
            // SAFETY: `ctx_ptr` was just created via `Arc::into_raw` and never attached.
            let _ = unsafe { Arc::from_raw(ctx_ptr as *const AsyncRequestState) };
            return Err(HttpError::Transport(TransportError::from_winhttp(
                err,
                "WinHttpSetOption(WINHTTP_OPTION_CONTEXT_VALUE)",
            )));
        }

        Ok(Self {
            handle: Some(request),
            state,
            ctx_ptr,
        })
    }

    fn raw(&self) -> *mut c_void {
        self.handle
            .as_ref()
            .map(WinHttpHandle::raw)
            .unwrap_or(std::ptr::null_mut())
    }

    fn ctx_ptr(&self) -> usize {
        self.ctx_ptr
    }

    fn close_and_wait(&mut self) {
        if let Some(handle) = self.handle.take() {
            drop(handle);
            self.state.wait_until_closed();
        }
    }
}

impl Drop for AsyncRequestHandle {
    fn drop(&mut self) {
        self.close_and_wait();
    }
}

fn min_deadline(a: Option<Instant>, b: Option<Instant>) -> Option<Instant> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn send_and_receive_async(
    request: &mut AsyncRequestHandle,
    body: &[u8],
    connect_timeout: Duration,
    write_timeout: Duration,
    read_timeout: Option<Duration>,
    overall_deadline: Option<Instant>,
) -> Result<(), HttpError> {
    let now = Instant::now();
    if let Some(dl) = overall_deadline {
        if now >= dl {
            request.close_and_wait();
            return Err(HttpError::Transport(TransportError::from_winhttp(
                ERROR_WINHTTP_TIMEOUT,
                "WinHttpReceiveResponse",
            )));
        }
    }

    let send_budget = if connect_timeout.is_zero() || write_timeout.is_zero() {
        None
    } else {
        Some(now + connect_timeout.saturating_add(write_timeout))
    };
    let send_deadline = min_deadline(overall_deadline, send_budget);

    let body_len = u32::try_from(body.len()).unwrap_or(u32::MAX);
    let optional_ptr = if body.is_empty() {
        None
    } else {
        Some(body.as_ptr() as *const c_void)
    };

    request.state.clear_completion();
    // SAFETY: `request` is valid and `body` remains alive until either
    // `SENDREQUEST_COMPLETE` arrives or `request.close_and_wait()` completes
    // `HANDLE_CLOSING` on timeout/error/drop.
    if unsafe {
        WinHttpSendRequest(
            request.raw(),
            None,
            optional_ptr,
            body_len,
            body_len,
            request.ctx_ptr(),
        )
    }
    .is_err()
    {
        let code = last_win32_error();
        request.close_and_wait();
        return Err(HttpError::Transport(TransportError::from_winhttp(
            code,
            "WinHttpSendRequest",
        )));
    }

    match request.state.wait_completion(send_deadline) {
        WaitOutcome::Completed(AsyncCompletion::SendRequestComplete) => {}
        WaitOutcome::Completed(AsyncCompletion::RequestError { error }) => {
            request.close_and_wait();
            return Err(HttpError::Transport(TransportError::from_winhttp(
                error,
                "WinHttpSendRequest",
            )));
        }
        WaitOutcome::TimedOut => {
            request.close_and_wait();
            return Err(HttpError::Transport(TransportError::from_winhttp(
                ERROR_WINHTTP_TIMEOUT,
                "WinHttpSendRequest",
            )));
        }
        WaitOutcome::Closed | WaitOutcome::Completed(_) => {
            request.close_and_wait();
            return Err(HttpError::Transport(TransportError::from_winhttp(
                ERROR_WINHTTP_CONNECTION_ERROR,
                "WinHttpSendRequest",
            )));
        }
    }

    let receive_deadline = match overall_deadline {
        Some(dl) => Some(dl),
        None => read_timeout.map(|rt| Instant::now() + rt),
    };

    request.state.clear_completion();
    // SAFETY: `request` is valid and `WinHttpSendRequest` completed.
    if unsafe { WinHttpReceiveResponse(request.raw(), std::ptr::null_mut()) }.is_err() {
        let code = last_win32_error();
        request.close_and_wait();
        return Err(HttpError::Transport(TransportError::from_winhttp(
            code,
            "WinHttpReceiveResponse",
        )));
    }

    match request.state.wait_completion(receive_deadline) {
        WaitOutcome::Completed(AsyncCompletion::HeadersAvailable) => Ok(()),
        WaitOutcome::Completed(AsyncCompletion::RequestError { error }) => {
            request.close_and_wait();
            Err(HttpError::Transport(TransportError::from_winhttp(
                error,
                "WinHttpReceiveResponse",
            )))
        }
        WaitOutcome::TimedOut => {
            request.close_and_wait();
            Err(HttpError::Transport(TransportError::from_winhttp(
                ERROR_WINHTTP_TIMEOUT,
                "WinHttpReceiveResponse",
            )))
        }
        WaitOutcome::Closed | WaitOutcome::Completed(_) => {
            request.close_and_wait();
            Err(HttpError::Transport(TransportError::from_winhttp(
                ERROR_WINHTTP_CONNECTION_ERROR,
                "WinHttpReceiveResponse",
            )))
        }
    }
}

fn query_status_code(request: *mut c_void) -> Result<u16, HttpError> {
    let mut code: u32 = 0;
    let mut len = std::mem::size_of::<u32>() as u32;
    // SAFETY: `request` is a valid request handle; `code` is properly aligned and sized.
    if unsafe {
        WinHttpQueryHeaders(
            request,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut code as *mut u32 as *mut c_void),
            &mut len,
            std::ptr::null_mut(),
        )
    }
    .is_err()
    {
        return Err(HttpError::Transport(TransportError::from_winhttp(
            last_win32_error(),
            "WinHttpQueryHeaders(status)",
        )));
    }
    Ok(code as u16)
}

fn query_header_string(request: *mut c_void, info_level: u32) -> String {
    let mut byte_len: u32 = 0;
    // SAFETY: Querying required buffer length with `None` buffer is the documented WinHTTP pattern.
    let first = unsafe {
        WinHttpQueryHeaders(
            request,
            info_level,
            PCWSTR::null(),
            None,
            &mut byte_len,
            std::ptr::null_mut(),
        )
    };
    if first.is_ok() || last_win32_error() != ERROR_INSUFFICIENT_BUFFER || byte_len == 0 {
        return String::new();
    }
    let u16_len = (byte_len as usize).div_ceil(2);
    let mut buf = vec![0u16; u16_len];
    let mut actual_bytes = (u16_len * 2) as u32;
    // SAFETY: `buf` has capacity `actual_bytes` bytes.
    if unsafe {
        WinHttpQueryHeaders(
            request,
            info_level,
            PCWSTR::null(),
            Some(buf.as_mut_ptr() as *mut c_void),
            &mut actual_bytes,
            std::ptr::null_mut(),
        )
    }
    .is_err()
    {
        return String::new();
    }
    let chars = (actual_bytes as usize) / 2;
    let slice = &buf[..chars.min(buf.len())];
    let trimmed = match slice.iter().position(|&c| c == 0) {
        Some(nul) => &slice[..nul],
        None => slice,
    };
    String::from_utf16_lossy(trimmed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyReadPhase {
    Idle,
    QueryingData,
    DataAvailable(u32),
    ReadingData,
    Eof,
}

/// Streaming response body reader backed by async WinHTTP.
///
/// Boxed to keep [`HttpResponse`] and [`HttpError::Status`] compact on the stack.
pub(crate) struct HttpBodyReader(Box<HttpBodyReaderInner>);

/// Inner state for [`HttpBodyReader`].
///
/// Field declaration order guarantees safe teardown on drop:
/// `request` (closes `HINTERNET` and awaits `HANDLE_CLOSING`) -> `read_buf` -> `_connect` -> `_session`.
struct HttpBodyReaderInner {
    request: AsyncRequestHandle,
    read_buf: Vec<u8>,
    buffered_start: usize,
    buffered_end: usize,
    phase: BodyReadPhase,
    _connect: WinHttpHandle,
    _session: Arc<WinHttpHandle>,
    read_timeout: Option<Duration>,
    deadline: Option<Instant>,
}

impl Read for HttpBodyReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let inner = &mut *self.0;
        if buf.is_empty() {
            return Ok(0);
        }

        if inner.buffered_start < inner.buffered_end {
            let avail = inner.buffered_end - inner.buffered_start;
            let n = avail.min(buf.len());
            buf[..n]
                .copy_from_slice(&inner.read_buf[inner.buffered_start..inner.buffered_start + n]);
            inner.buffered_start += n;
            if inner.buffered_start == inner.buffered_end {
                inner.buffered_start = 0;
                inner.buffered_end = 0;
            }
            return Ok(n);
        }

        if inner.phase == BodyReadPhase::Eof {
            return Ok(0);
        }

        let now = Instant::now();
        if let Some(deadline) = inner.deadline {
            if now >= deadline {
                inner.phase = BodyReadPhase::Eof;
                inner.request.close_and_wait();
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "HTTP response read timed out",
                ));
            }
        }

        let wait_deadline = min_deadline(inner.read_timeout.map(|rt| now + rt), inner.deadline);

        loop {
            match inner.phase {
                BodyReadPhase::Eof => return Ok(0),
                BodyReadPhase::Idle => {
                    inner.request.state.clear_completion();
                    // SAFETY: In async mode, `WinHttpQueryDataAvailable` requires NULL for
                    // `lpdwNumberOfBytesAvailable` and delivers the count via callback.
                    if unsafe {
                        WinHttpQueryDataAvailable(inner.request.raw(), std::ptr::null_mut())
                    }
                    .is_err()
                    {
                        let code = last_win32_error();
                        inner.phase = BodyReadPhase::Eof;
                        return Err(winhttp_read_io_error(code));
                    }
                    inner.phase = BodyReadPhase::QueryingData;
                }
                BodyReadPhase::QueryingData => {
                    match inner.request.state.wait_completion(wait_deadline) {
                        WaitOutcome::Completed(AsyncCompletion::DataAvailable(0)) => {
                            inner.phase = BodyReadPhase::Eof;
                            return Ok(0);
                        }
                        WaitOutcome::Completed(AsyncCompletion::DataAvailable(avail)) => {
                            inner.phase = BodyReadPhase::DataAvailable(avail);
                        }
                        WaitOutcome::Completed(AsyncCompletion::RequestError { error }) => {
                            inner.phase = BodyReadPhase::Eof;
                            return Err(winhttp_read_io_error(error));
                        }
                        WaitOutcome::Completed(_) => {}
                        WaitOutcome::TimedOut => {
                            if inner.deadline.is_some_and(|dl| Instant::now() >= dl) {
                                inner.phase = BodyReadPhase::Eof;
                                inner.request.close_and_wait();
                                return Err(io::Error::new(
                                    io::ErrorKind::TimedOut,
                                    "HTTP response read timed out",
                                ));
                            }
                            // Idle read timeout before overall deadline: keep the in-flight
                            // `WinHttpQueryDataAvailable` alive so callers can poll cancellation
                            // and resume reading when data arrives.
                            return Err(winhttp_read_io_error(ERROR_WINHTTP_TIMEOUT));
                        }
                        WaitOutcome::Closed => {
                            inner.phase = BodyReadPhase::Eof;
                            return Ok(0);
                        }
                    }
                }
                BodyReadPhase::DataAvailable(avail) => {
                    let to_read = (avail as usize).min(buf.len()).clamp(1, BODY_READ_BUF_CAP);
                    if inner.read_buf.len() < to_read {
                        inner.read_buf.resize(to_read, 0);
                    }
                    inner.request.state.clear_completion();
                    // SAFETY: `inner.read_buf` has length >= `to_read`, is not mutated or
                    // reallocated while `phase == ReadingData`, and `inner.request` closes
                    // and awaits `HANDLE_CLOSING` before `inner.read_buf` is dropped.
                    // In async mode `lpdwNumberOfBytesRead` must be NULL.
                    if unsafe {
                        WinHttpReadData(
                            inner.request.raw(),
                            inner.read_buf.as_mut_ptr() as *mut c_void,
                            to_read as u32,
                            std::ptr::null_mut(),
                        )
                    }
                    .is_err()
                    {
                        let code = last_win32_error();
                        inner.phase = BodyReadPhase::Eof;
                        return Err(winhttp_read_io_error(code));
                    }
                    inner.phase = BodyReadPhase::ReadingData;
                }
                BodyReadPhase::ReadingData => {
                    match inner.request.state.wait_completion(wait_deadline) {
                        WaitOutcome::Completed(AsyncCompletion::ReadComplete(0)) => {
                            inner.phase = BodyReadPhase::Eof;
                            return Ok(0);
                        }
                        WaitOutcome::Completed(AsyncCompletion::ReadComplete(bytes_read)) => {
                            inner.phase = BodyReadPhase::Idle;
                            let total = (bytes_read as usize).min(inner.read_buf.len());
                            let n = total.min(buf.len());
                            buf[..n].copy_from_slice(&inner.read_buf[..n]);
                            if n < total {
                                inner.buffered_start = n;
                                inner.buffered_end = total;
                            }
                            return Ok(n);
                        }
                        WaitOutcome::Completed(AsyncCompletion::RequestError { error }) => {
                            inner.phase = BodyReadPhase::Eof;
                            return Err(winhttp_read_io_error(error));
                        }
                        WaitOutcome::Completed(_) => {}
                        WaitOutcome::TimedOut => {
                            if inner.deadline.is_some_and(|dl| Instant::now() >= dl) {
                                inner.phase = BodyReadPhase::Eof;
                                inner.request.close_and_wait();
                                return Err(io::Error::new(
                                    io::ErrorKind::TimedOut,
                                    "HTTP response read timed out",
                                ));
                            }
                            return Err(winhttp_read_io_error(ERROR_WINHTTP_TIMEOUT));
                        }
                        WaitOutcome::Closed => {
                            inner.phase = BodyReadPhase::Eof;
                            return Ok(0);
                        }
                    }
                }
            }
        }
    }
}

fn read_to_string_limited<R: Read>(mut reader: R, max_bytes: usize) -> io::Result<String> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        let needed = bytes.len().saturating_add(n);
        if needed > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("HTTP response body exceeds {max_bytes} byte limit"),
            ));
        }
        if needed > bytes.capacity() {
            let target = bytes
                .capacity()
                .saturating_mul(2)
                .max(needed)
                .min(max_bytes);
            bytes.reserve_exact(target - bytes.len());
        }
        bytes.extend_from_slice(&chunk[..n]);
    }
    String::from_utf8(bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

fn winhttp_read_io_error(code: u32) -> io::Error {
    if is_winhttp_timeout_code(code) {
        io::Error::new(
            io::ErrorKind::TimedOut,
            format!("winhttp read timed out (error {code})"),
        )
    } else {
        io::Error::other(describe_winhttp_error(code, "WinHttpReadData"))
    }
}

/// HTTP response returned by [`HttpRequest`].
pub(crate) struct HttpResponse {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    reader: HttpBodyReader,
}

impl fmt::Debug for HttpResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpResponse")
            .field("status", &self.status)
            .field("status_text", &self.status_text)
            .finish()
    }
}

impl HttpResponse {
    pub(crate) fn status(&self) -> u16 {
        self.status
    }

    pub(crate) fn status_text(&self) -> &str {
        &self.status_text
    }

    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub(crate) fn content_type(&self) -> &str {
        self.header("Content-Type")
            .map(extract_media_type)
            .unwrap_or("")
    }

    pub(crate) fn into_reader(self) -> HttpBodyReader {
        self.reader
    }

    pub(crate) fn into_string(self) -> io::Result<String> {
        if let Some(content_length) = self
            .header("Content-Length")
            .and_then(|v| v.trim().parse::<u64>().ok())
        {
            if content_length > MAX_RESPONSE_STRING_BYTES as u64 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("HTTP response body exceeds {MAX_RESPONSE_STRING_BYTES} byte limit"),
                ));
            }
        }
        read_to_string_limited(self.reader, MAX_RESPONSE_STRING_BYTES)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_http::{
        spawn_keep_alive_json_server, spawn_one_shot_http_server, MockHttpResponse, MockHttpServer,
        StallingHttpServer,
    };

    #[test]
    fn parse_url_handles_http_https_ports_ipv6_queries_and_fragments() {
        let u1 = ParsedUrl::parse("https://api.openai.com/v1/chat/completions").unwrap();
        assert!(u1.is_https);
        assert_eq!(u1.host, "api.openai.com");
        assert_eq!(u1.port, 443);
        assert_eq!(u1.path_and_query, "/v1/chat/completions");
        assert!(!u1.is_loopback());

        let u2 = ParsedUrl::parse("http://127.0.0.1:11434/api/tags?foo=1#ignored").unwrap();
        assert!(!u2.is_https);
        assert_eq!(u2.host, "127.0.0.1");
        assert_eq!(u2.port, 11434);
        assert_eq!(u2.path_and_query, "/api/tags?foo=1");
        assert!(u2.is_loopback());

        let u3 = ParsedUrl::parse("http://localhost").unwrap();
        assert_eq!(u3.host, "localhost");
        assert_eq!(u3.port, 80);
        assert_eq!(u3.path_and_query, "/");
        assert!(u3.is_loopback());

        let u4 = ParsedUrl::parse("http://[::1]:8080/health").unwrap();
        assert_eq!(u4.host, "::1");
        assert_eq!(u4.port, 8080);
        assert_eq!(u4.path_and_query, "/health");
        assert!(u4.is_loopback());

        let u5 = ParsedUrl::parse("https://example.com?a=1").unwrap();
        assert_eq!(u5.path_and_query, "/?a=1");

        assert!(ParsedUrl::parse("ftp://example.com/file").is_err());
        assert!(ParsedUrl::parse("http://").is_err());
        assert!(ParsedUrl::parse("https://user:pass@example.com/v1").is_err());
        assert!(ParsedUrl::parse("http://example.com:notaport/v1").is_err());
        assert!(ParsedUrl::parse("http://example.com:0/v1").is_err());
        assert!(ParsedUrl::parse("http://bad host/v1").is_err());
    }

    #[test]
    fn parse_raw_headers_and_extract_media_type() {
        let raw = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nContent-Length: 42\r\n\r\n";
        let headers = parse_raw_headers_crlf(raw);
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[0].0, "Content-Type");
        assert_eq!(headers[0].1, "text/event-stream; charset=utf-8");
        assert_eq!(extract_media_type(&headers[0].1), "text/event-stream");
        assert_eq!(headers[1].0, "Content-Length");
        assert_eq!(headers[1].1, "42");
    }

    #[test]
    fn compute_effective_timeouts_preserves_short_read_timeout_for_streaming() {
        let now = Instant::now();
        let eff = compute_effective_timeouts(
            Duration::from_secs(5),
            Some(Duration::from_millis(200)),
            Duration::from_secs(5),
            Some(Duration::from_secs(30)),
            now,
        );
        assert_eq!(eff.connect_ms, 5_000);
        assert_eq!(eff.send_ms, 5_000);
        assert_eq!(eff.receive_ms, 200);
        assert!(eff.deadline.is_some());

        // Short per-request timeout overrides longer defaults.
        let short = compute_effective_timeouts(
            Duration::from_secs(30),
            None,
            Duration::from_secs(30),
            Some(Duration::from_millis(120)),
            now,
        );
        assert_eq!(short.connect_ms, 120);
        assert_eq!(short.send_ms, 120);
        assert_eq!(short.receive_ms, 120);

        // Sub-millisecond non-zero timeout clamps to 1ms (never 0/infinite).
        assert_eq!(duration_to_winhttp_ms(Duration::from_micros(250)), 1);

        // Omitting both read_timeout and overall_timeout must apply a non-zero default read timeout.
        let defaulted = compute_effective_timeouts(
            Duration::from_secs(20),
            None,
            Duration::from_secs(30),
            None,
            now,
        );
        assert_eq!(
            defaulted.receive_ms,
            duration_to_winhttp_ms(DEFAULT_READ_TIMEOUT)
        );
        assert!(
            defaulted.receive_ms > 0,
            "default receive timeout must be non-zero, got {}",
            defaulted.receive_ms
        );
        assert!(defaulted.deadline.is_none());
    }

    #[test]
    fn winhttp_client_enforces_read_timeout_without_overall_timeout_on_midstream_stall() {
        let server = StallingHttpServer::mid_stream(4096, b"partial-chunk-bytes");
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(Duration::from_millis(400))
            .build();
        let resp = client
            .get(&format!("{}/stalled.bin", server.base_url()))
            .call()
            .expect("headers should arrive before mid-stream stall");
        let mut reader = resp.into_reader();
        let mut buf = [0u8; 64];
        let first = reader
            .read(&mut buf)
            .expect("initial partial chunk should be readable");
        assert!(first > 0);

        let err = loop {
            match reader.read(&mut buf) {
                Ok(0) => panic!("expected read timeout error, got premature EOF"),
                Ok(_) => continue,
                Err(e) => break e,
            }
        };
        assert_eq!(
            err.kind(),
            io::ErrorKind::TimedOut,
            "expected TimedOut on mid-stream stall, got: {err:?}"
        );
    }

    #[test]
    fn winhttp_error_descriptions_classify_timeout_and_network_errors() {
        let timeout_err = HttpError::Transport(TransportError::from_winhttp(
            ERROR_WINHTTP_TIMEOUT,
            "WinHttpReceiveResponse",
        ));
        assert!(crate::llm::is_timeout_error(&timeout_err));
        assert!(timeout_err.to_string().contains("timed out"));

        let conn_err = describe_winhttp_error(ERROR_WINHTTP_CANNOT_CONNECT, "WinHttpSendRequest");
        assert!(conn_err.contains("connection refused"));

        let dns_err = describe_winhttp_error(ERROR_WINHTTP_NAME_NOT_RESOLVED, "WinHttpSendRequest");
        assert!(dns_err.contains("DNS"));

        let tls_err = describe_winhttp_error(ERROR_WINHTTP_SECURE_FAILURE, "WinHttpSendRequest");
        assert!(tls_err.contains("TLS"));
    }

    #[test]
    fn winhttp_client_handles_json_post_headers_status_errors_and_keep_alive() {
        let (base_url, handle) =
            spawn_one_shot_http_server(MockHttpResponse::json("200 OK", r#"{"ok":true}"#));
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();
        let resp = client
            .post(&format!("{base_url}/v1/test"))
            .timeout(Duration::from_secs(5))
            .set("Content-Type", "application/json")
            .set("Authorization", "Bearer test-secret")
            .send_string(r#"{"hello":"world"}"#)
            .expect("POST should succeed");
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.content_type(), "application/json");
        assert_eq!(resp.into_string().unwrap(), r#"{"ok":true}"#);

        let raw_req = handle.join().unwrap();
        assert!(raw_req.starts_with("POST /v1/test "));
        assert!(raw_req
            .to_ascii_lowercase()
            .contains("authorization: bearer test-secret"));
        assert!(raw_req.ends_with(r#"{"hello":"world"}"#));

        // Status >= 400 maps to HttpError::Status with readable error body.
        let server = MockHttpServer::one_shot(MockHttpResponse::json(
            "401 Unauthorized",
            r#"{"error":"bad key"}"#,
        ));
        let err = client
            .get(&format!("{}/v1/models", server.base_url()))
            .timeout(Duration::from_secs(5))
            .call()
            .expect_err("401 must return Err");
        match err {
            HttpError::Status(code, resp) => {
                assert_eq!(code, 401);
                assert_eq!(resp.status_text(), "Unauthorized");
                assert_eq!(resp.into_string().unwrap(), r#"{"error":"bad key"}"#);
            }
            HttpError::Transport(t) => panic!("expected Status(401), got Transport({t})"),
        }

        // Sequential requests reuse 1 keep-alive connection.
        let (ka_url, accepted, requests, done, ka_handle) =
            spawn_keep_alive_json_server(r#"{"ka":true}"#, Duration::ZERO);
        for _ in 0..3 {
            let r = client
                .post(&format!("{ka_url}/ping"))
                .timeout(Duration::from_secs(5))
                .set("Content-Type", "application/json")
                .send_string("{}")
                .expect("keep-alive request should succeed");
            assert_eq!(r.into_string().unwrap(), r#"{"ka":true}"#);
        }
        done.store(true, std::sync::atomic::Ordering::Release);
        ka_handle.join().unwrap();
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn winhttp_client_enforces_short_receive_timeout() {
        let (base_url, _accepted, _requests, done, handle) =
            spawn_keep_alive_json_server(r#"{"late":true}"#, Duration::from_millis(600));
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();
        let err = client
            .get(&format!("{base_url}/slow"))
            .timeout(Duration::from_millis(120))
            .call()
            .expect_err("short timeout should fail");
        done.store(true, std::sync::atomic::Ordering::Release);
        handle.join().unwrap();
        assert!(
            crate::llm::is_timeout_error(&err),
            "expected timeout error, got: {err}"
        );
    }

    #[test]
    fn parsed_url_same_origin_checks_scheme_case_insensitive_host_and_port() {
        let base =
            ParsedUrl::parse("https://HuggingFace.co/org/model/resolve/main/a.gguf").unwrap();
        let same_case = ParsedUrl::parse("https://huggingface.co:443/other").unwrap();
        assert!(base.same_origin(&same_case));

        let diff_scheme = ParsedUrl::parse("http://huggingface.co:443/other").unwrap();
        assert!(!base.same_origin(&diff_scheme));

        let diff_port = ParsedUrl::parse("https://huggingface.co:8443/other").unwrap();
        assert!(!base.same_origin(&diff_port));

        let diff_host = ParsedUrl::parse("https://cdn-lfs.hf.co/other").unwrap();
        assert!(!base.same_origin(&diff_host));

        let ipv6_a = ParsedUrl::parse("http://[::1]:8080/a").unwrap();
        let ipv6_b = ParsedUrl::parse("http://[::1]:8080/b").unwrap();
        let ipv6_c = ParsedUrl::parse("http://[::1]:8081/b").unwrap();
        assert!(ipv6_a.same_origin(&ipv6_b));
        assert!(!ipv6_a.same_origin(&ipv6_c));
    }

    #[test]
    fn resolve_redirect_url_handles_relative_absolute_and_rejects_downgrades_or_bad_schemes() {
        let base = ParsedUrl::parse("https://huggingface.co/org/repo/resolve/main/model.gguf?x=1")
            .unwrap();

        // Absolute HTTPS URL.
        let abs = resolve_redirect_url(&base, "https://cdn.example.com/blobs/abc?sig=1").unwrap();
        assert!(abs.is_https);
        assert_eq!(abs.host, "cdn.example.com");
        assert_eq!(abs.port, 443);
        assert_eq!(abs.path_and_query, "/blobs/abc?sig=1");
        assert!(!base.same_origin(&abs));

        // Scheme-relative URL inherits HTTPS.
        let scheme_rel = resolve_redirect_url(&base, "//cdn.example.com:8443/v1/file").unwrap();
        assert!(scheme_rel.is_https);
        assert_eq!(scheme_rel.host, "cdn.example.com");
        assert_eq!(scheme_rel.port, 8443);
        assert_eq!(scheme_rel.path_and_query, "/v1/file");

        // Origin-relative path with dot segments and query.
        let orig_rel = resolve_redirect_url(&base, "/v2/a/../b/file.gguf?dl=1#frag").unwrap();
        assert!(base.same_origin(&orig_rel));
        assert_eq!(orig_rel.path_and_query, "/v2/b/file.gguf?dl=1");

        // Relative path against current directory.
        let path_rel = resolve_redirect_url(&base, "../other/weights.gguf?v=2").unwrap();
        assert!(base.same_origin(&path_rel));
        assert_eq!(
            path_rel.path_and_query,
            "/org/repo/resolve/other/weights.gguf?v=2"
        );

        // Query-only and fragment-only references.
        let query_rel = resolve_redirect_url(&base, "?download=true").unwrap();
        assert_eq!(
            query_rel.path_and_query,
            "/org/repo/resolve/main/model.gguf?download=true"
        );
        let frag_rel = resolve_redirect_url(&base, "#top").unwrap();
        assert_eq!(frag_rel.path_and_query, base.path_and_query);

        // Path containing a colon after '/' is not misclassified as a scheme.
        let colon_path = resolve_redirect_url(&base, "/v1/models/foo:bar").unwrap();
        assert_eq!(colon_path.path_and_query, "/v1/models/foo:bar");

        // HTTP -> HTTPS upgrade is allowed.
        let http_base = ParsedUrl::parse("http://example.com/start").unwrap();
        let upgraded = resolve_redirect_url(&http_base, "https://example.com/secure").unwrap();
        assert!(upgraded.is_https);
        assert!(!http_base.same_origin(&upgraded));

        // HTTPS -> HTTP downgrade must be rejected.
        let downgrade = resolve_redirect_url(&base, "http://huggingface.co/insecure");
        assert!(downgrade.is_err());
        assert!(downgrade.unwrap_err().contains("downgrade"));

        let upper_downgrade = resolve_redirect_url(&base, "HTTP://cdn.example.com/file");
        assert!(upper_downgrade.is_err());

        // Non-HTTP(S) schemes and invalid Location values must be rejected.
        assert!(resolve_redirect_url(&base, "ftp://example.com/file").is_err());
        assert!(resolve_redirect_url(&base, "file:///C:/Windows/win.ini").is_err());
        assert!(resolve_redirect_url(&base, "javascript:alert(1)").is_err());
        assert!(resolve_redirect_url(&base, "data:text/plain,hello").is_err());
        assert!(resolve_redirect_url(&base, "").is_err());
        assert!(resolve_redirect_url(&base, "   ").is_err());
        assert!(resolve_redirect_url(&base, "/bad\r\nheader").is_err());
    }

    #[test]
    fn apply_redirect_transition_strips_sensitive_headers_cross_origin_and_follows_method_rules() {
        let origin_a = ParsedUrl::parse("https://api.example.com/v1/chat").unwrap();
        let same_origin = ParsedUrl::parse("https://API.EXAMPLE.COM:443/v2/chat").unwrap();
        let origin_b = ParsedUrl::parse("https://cdn.other.example/blob").unwrap();

        let sample_headers = || {
            vec![
                ("Authorization".to_string(), "Bearer secret-1".to_string()),
                (
                    "Proxy-Authorization".to_string(),
                    "Basic proxy-secret".to_string(),
                ),
                ("Cookie".to_string(), "session=secret-cookie".to_string()),
                ("X-API-KEY".to_string(), "anthropic-secret".to_string()),
                ("x-goog-api-key".to_string(), "gemini-secret".to_string()),
                ("Content-Type".to_string(), "application/json".to_string()),
                ("X-Trace-Id".to_string(), "trace-123".to_string()),
            ]
        };

        // Cross-origin 302 POST -> GET drops all 5 sensitive headers + body headers + body.
        let mut h = sample_headers();
        let (method, body) = apply_redirect_transition(
            302,
            &origin_a,
            &origin_b,
            "POST",
            br#"{"prompt":"hi"}"#,
            &mut h,
        );
        assert_eq!(method, "GET");
        assert!(body.is_empty());
        assert_eq!(h, vec![("X-Trace-Id".to_string(), "trace-123".to_string())]);

        // Cross-origin 307 POST preserves method, body, and Content-Type, but strips sensitive headers.
        let mut h307 = sample_headers();
        let (method307, body307) = apply_redirect_transition(
            307,
            &origin_a,
            &origin_b,
            "POST",
            br#"{"prompt":"hi"}"#,
            &mut h307,
        );
        assert_eq!(method307, "POST");
        assert_eq!(body307, br#"{"prompt":"hi"}"#);
        assert_eq!(
            h307,
            vec![
                ("Content-Type".to_string(), "application/json".to_string()),
                ("X-Trace-Id".to_string(), "trace-123".to_string()),
            ]
        );

        // Same-origin 308 POST preserves method, body, and all sensitive headers.
        let mut h308 = sample_headers();
        let (method308, body308) = apply_redirect_transition(
            308,
            &origin_a,
            &same_origin,
            "POST",
            br#"{"prompt":"hi"}"#,
            &mut h308,
        );
        assert_eq!(method308, "POST");
        assert_eq!(body308, br#"{"prompt":"hi"}"#);
        assert_eq!(h308.len(), 7);

        // Same-origin 301/303 POST switches to GET with empty body while keeping auth headers.
        for code in [301u16, 303u16] {
            let mut hs = sample_headers();
            let (m, b) = apply_redirect_transition(
                code,
                &origin_a,
                &same_origin,
                "POST",
                b"payload",
                &mut hs,
            );
            assert_eq!(m, "GET");
            assert!(b.is_empty());
            assert!(hs
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("authorization")));
            assert!(hs.iter().any(|(k, _)| k.eq_ignore_ascii_case("x-api-key")));
            assert!(hs
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("x-goog-api-key")));
            assert!(!hs
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-type")));
        }
    }

    #[test]
    fn winhttp_client_strips_sensitive_headers_on_cross_origin_redirect_and_preserves_same_origin()
    {
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();

        // Cross-origin redirect: port A -> port B (different ports = different origins).
        let server_b =
            MockHttpServer::one_shot(MockHttpResponse::json("200 OK", r#"{"from":"b"}"#));
        let target_b = format!("{}/blobs/model.gguf", server_b.base_url());
        let server_a = MockHttpServer::one_shot(MockHttpResponse::redirect("302 Found", target_b));

        let resp = client
            .get(&format!("{}/resolve/main/model.gguf", server_a.base_url()))
            .timeout(Duration::from_secs(5))
            .set("Authorization", "Bearer hf-secret-token")
            .set("Proxy-Authorization", "Basic proxy-secret-token")
            .set("Cookie", "sid=cookie-secret-token")
            .set("x-api-key", "anthropic-secret-key")
            .set("x-goog-api-key", "gemini-secret-key")
            .set("X-Trace-Id", "trace-cross-origin")
            .call()
            .expect("cross-origin 302 should succeed");
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.into_string().unwrap(), r#"{"from":"b"}"#);

        let reqs_a = server_a.finish();
        let reqs_b = server_b.finish();
        assert_eq!(reqs_a.len(), 1);
        assert_eq!(reqs_b.len(), 1);

        // Origin A received all credentials.
        assert_eq!(
            reqs_a[0].header("Authorization"),
            Some("Bearer hf-secret-token")
        );
        assert_eq!(
            reqs_a[0].header("Proxy-Authorization"),
            Some("Basic proxy-secret-token")
        );
        assert_eq!(reqs_a[0].header("Cookie"), Some("sid=cookie-secret-token"));
        assert_eq!(reqs_a[0].header("x-api-key"), Some("anthropic-secret-key"));
        assert_eq!(
            reqs_a[0].header("x-goog-api-key"),
            Some("gemini-secret-key")
        );

        // Origin B must NOT receive any sensitive headers or secret values.
        assert_eq!(reqs_b[0].request_line(), "GET /blobs/model.gguf HTTP/1.1");
        assert_eq!(reqs_b[0].header("Authorization"), None);
        assert_eq!(reqs_b[0].header("Proxy-Authorization"), None);
        assert_eq!(reqs_b[0].header("Cookie"), None);
        assert_eq!(reqs_b[0].header("x-api-key"), None);
        assert_eq!(reqs_b[0].header("x-goog-api-key"), None);
        assert_eq!(reqs_b[0].header("X-Trace-Id"), Some("trace-cross-origin"));
        for leaked in [
            "hf-secret-token",
            "proxy-secret-token",
            "cookie-secret-token",
            "anthropic-secret-key",
            "gemini-secret-key",
        ] {
            assert!(
                !reqs_b[0].raw().contains(leaked),
                "origin B unexpectedly received secret `{leaked}`"
            );
        }

        // Same-origin redirect (relative Location on same server/port) retains all credentials.
        let same_server = MockHttpServer::scripted(vec![
            MockHttpResponse::redirect("302 Found", "/final/path?ok=1"),
            MockHttpResponse::json("200 OK", r#"{"same_origin":true}"#),
        ]);
        let same_resp = client
            .get(&format!("{}/initial/path", same_server.base_url()))
            .timeout(Duration::from_secs(5))
            .set("Authorization", "Bearer same-origin-token")
            .set("Proxy-Authorization", "Basic same-proxy")
            .set("Cookie", "sid=same-cookie")
            .set("x-api-key", "same-api-key")
            .set("x-goog-api-key", "same-goog-key")
            .call()
            .expect("same-origin 302 should succeed");
        assert_eq!(same_resp.status(), 200);
        assert_eq!(same_resp.into_string().unwrap(), r#"{"same_origin":true}"#);

        let same_reqs = same_server.finish();
        assert_eq!(same_reqs.len(), 2);
        assert_eq!(same_reqs[1].request_line(), "GET /final/path?ok=1 HTTP/1.1");
        assert_eq!(
            same_reqs[1].header("Authorization"),
            Some("Bearer same-origin-token")
        );
        assert_eq!(
            same_reqs[1].header("Proxy-Authorization"),
            Some("Basic same-proxy")
        );
        assert_eq!(same_reqs[1].header("Cookie"), Some("sid=same-cookie"));
        assert_eq!(same_reqs[1].header("x-api-key"), Some("same-api-key"));
        assert_eq!(same_reqs[1].header("x-goog-api-key"), Some("same-goog-key"));
    }

    #[test]
    fn winhttp_client_redirect_method_semantics_302_and_307() {
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();

        // 302 POST -> GET with empty body and stripped Authorization across origins.
        let dest_302 = MockHttpServer::one_shot(MockHttpResponse::json("200 OK", r#"{"ok":302}"#));
        let src_302 = MockHttpServer::one_shot(MockHttpResponse::redirect(
            "302 Found",
            format!("{}/after-302", dest_302.base_url()),
        ));
        let resp_302 = client
            .post(&format!("{}/submit", src_302.base_url()))
            .timeout(Duration::from_secs(5))
            .set("Content-Type", "application/json")
            .set("Authorization", "Bearer post-secret")
            .send_string(r#"{"msg":"hello"}"#)
            .expect("302 redirect should succeed");
        assert_eq!(resp_302.into_string().unwrap(), r#"{"ok":302}"#);
        let _ = src_302.finish();
        let reqs_302 = dest_302.finish();
        assert_eq!(reqs_302[0].request_line(), "GET /after-302 HTTP/1.1");
        assert!(reqs_302[0].body().is_empty());
        assert_eq!(reqs_302[0].header("Authorization"), None);

        // 307 POST -> preserves POST and body while stripping Authorization across origins.
        let dest_307 = MockHttpServer::one_shot(MockHttpResponse::json("200 OK", r#"{"ok":307}"#));
        let src_307 = MockHttpServer::one_shot(MockHttpResponse::redirect(
            "307 Temporary Redirect",
            format!("{}/after-307", dest_307.base_url()),
        ));
        let resp_307 = client
            .post(&format!("{}/submit", src_307.base_url()))
            .timeout(Duration::from_secs(5))
            .set("Content-Type", "application/json")
            .set("Authorization", "Bearer post-secret-307")
            .send_string(r#"{"msg":"keep-me"}"#)
            .expect("307 redirect should succeed");
        assert_eq!(resp_307.into_string().unwrap(), r#"{"ok":307}"#);
        let _ = src_307.finish();
        let reqs_307 = dest_307.finish();
        assert_eq!(reqs_307[0].request_line(), "POST /after-307 HTTP/1.1");
        assert_eq!(reqs_307[0].body(), r#"{"msg":"keep-me"}"#);
        assert_eq!(reqs_307[0].header("Authorization"), None);
    }

    #[test]
    fn winhttp_client_enforces_redirect_hop_limit_and_rejects_bad_scheme() {
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();

        // 11 redirects (exceeds MAX_REDIRECT_HOPS = 10) must fail closed without leaking secrets.
        let loop_server = MockHttpServer::with_handler(MAX_REDIRECT_HOPS + 1, |idx, _req| {
            MockHttpResponse::redirect("302 Found", format!("/hop-{}", idx + 1))
        });
        let err = client
            .get(&format!("{}/hop-0", loop_server.base_url()))
            .timeout(Duration::from_secs(5))
            .set("Authorization", "Bearer do-not-log-this-secret")
            .call()
            .expect_err("redirect loop should fail");
        let _ = loop_server.finish();
        let msg = err.to_string();
        assert!(
            msg.contains("too many redirects"),
            "unexpected error: {msg}"
        );
        assert!(!msg.contains("do-not-log-this-secret"));

        // Non-HTTP(S) Location scheme must fail closed.
        let bad_scheme_server = MockHttpServer::one_shot(MockHttpResponse::redirect(
            "302 Found",
            "ftp://example.com/secret.bin",
        ));
        let err = client
            .get(&format!("{}/start", bad_scheme_server.base_url()))
            .timeout(Duration::from_secs(5))
            .set("x-api-key", "do-not-log-api-key")
            .call()
            .expect_err("ftp redirect should fail");
        let _ = bad_scheme_server.finish();
        let msg = err.to_string();
        assert!(
            msg.contains("unsupported or invalid URL scheme"),
            "unexpected error: {msg}"
        );
        assert!(!msg.contains("do-not-log-api-key"));
    }

    #[test]
    fn winhttp_client_enforces_overall_timeout_across_redirect_hops() {
        let server = MockHttpServer::scripted(vec![
            MockHttpResponse::redirect("302 Found", "/hop-2").with_delay(Duration::from_millis(80)),
            MockHttpResponse::json("200 OK", r#"{"late":true}"#)
                .with_delay(Duration::from_millis(400)),
        ]);
        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();
        let err = client
            .get(&format!("{}/hop-1", server.base_url()))
            .timeout(Duration::from_millis(160))
            .call()
            .expect_err("overall timeout across hops should fail");
        let _ = server.finish();
        assert!(
            crate::llm::is_timeout_error(&err),
            "expected timeout error, got: {err}"
        );
    }

    #[test]
    fn session_slot_retries_after_transient_failure_and_caches_success() {
        let slot: SessionSlot<usize> = SessionSlot::new();
        let attempts = std::sync::atomic::AtomicUsize::new(0);

        // Attempt 1 fails with a transient WinHTTP error code.
        let first = slot.get_or_try_init(|| {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err::<Arc<usize>, u32>(12002)
        });
        assert_eq!(first.unwrap_err(), 12002);
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Attempt 2 succeeds and caches the handle.
        let second = slot
            .get_or_try_init(|| {
                attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok::<Arc<usize>, u32>(Arc::new(42))
            })
            .expect("second attempt should succeed after transient failure");
        assert_eq!(*second, 42);
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);

        // Attempt 3 reuses the cached handle without invoking the initializer again.
        let third = slot
            .get_or_try_init(|| {
                attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok::<Arc<usize>, u32>(Arc::new(99))
            })
            .expect("cached session should be reused");
        assert!(Arc::ptr_eq(&second, &third));
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn read_to_string_limited_enforces_cap_and_allows_large_valid_payloads() {
        assert!(
            (32 * 1024 * 1024..=64 * 1024 * 1024).contains(&MAX_RESPONSE_STRING_BYTES),
            "text cap must be within 32..=64 MiB"
        );

        // Exact boundary succeeds.
        let exact = vec![b'a'; 16_384];
        let ok = read_to_string_limited(&exact[..], 16_384).expect("exact limit should succeed");
        assert_eq!(ok.len(), 16_384);

        // One byte over the limit fails cleanly.
        let over = vec![b'a'; 16_385];
        let err = read_to_string_limited(&over[..], 16_384).expect_err("limit + 1 must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(err.to_string().contains("exceeds"));

        // Infinite stream aborts promptly without exhausting memory.
        let err = read_to_string_limited(io::repeat(b'x'), 64 * 1024)
            .expect_err("unbounded stream must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        // Multi-megabyte payload (simulating base64 image generation JSON) succeeds.
        let multi_mb = vec![b'B'; 4 * 1024 * 1024];
        let ok_large = read_to_string_limited(&multi_mb[..], MAX_RESPONSE_STRING_BYTES)
            .expect("4 MiB payload must succeed under cap");
        assert_eq!(ok_large.len(), 4 * 1024 * 1024);
    }

    #[test]
    fn winhttp_client_repeated_short_timeouts_cancel_and_close_promptly() {
        use std::io::Read as _;
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local_addr").port();
        listener
            .set_nonblocking(true)
            .expect("set_nonblocking on listener");

        let stop = Arc::new(AtomicBool::new(false));
        let closed_by_client = Arc::new(AtomicUsize::new(0));
        let stop_bg = Arc::clone(&stop);
        let closed_bg = Arc::clone(&closed_by_client);

        let server_thread = std::thread::spawn(move || {
            let mut streams = Vec::new();
            let mut scratch = [0u8; 512];
            while !stop_bg.load(Ordering::Acquire) {
                while let Ok((stream, _)) = listener.accept() {
                    let _ = stream.set_nonblocking(true);
                    streams.push(stream);
                }
                streams.retain_mut(|stream| match stream.read(&mut scratch) {
                    Ok(0) => {
                        closed_bg.fetch_add(1, Ordering::SeqCst);
                        false
                    }
                    Ok(_) => true,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => true,
                    Err(_) => {
                        closed_bg.fetch_add(1, Ordering::SeqCst);
                        false
                    }
                });
                std::thread::sleep(Duration::from_millis(10));
            }
        });

        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();
        let url = format!("http://127.0.0.1:{port}/stalled");

        for _ in 0..4 {
            let started = Instant::now();
            let err = client
                .get(&url)
                .timeout(Duration::from_millis(150))
                .call()
                .expect_err("stalled request must time out");
            assert!(
                crate::llm::is_timeout_error(&err),
                "expected timeout error, got: {err}"
            );
            assert!(
                started.elapsed() < Duration::from_secs(2),
                "timeout cancellation took too long: {:?}",
                started.elapsed()
            );
        }

        // Wait briefly for the loopback server to observe EOF/reset on closed handles.
        let wait_deadline = Instant::now() + Duration::from_secs(2);
        while closed_by_client.load(Ordering::SeqCst) < 4 && Instant::now() < wait_deadline {
            std::thread::sleep(Duration::from_millis(15));
        }

        stop.store(true, Ordering::Release);
        server_thread.join().expect("server thread");

        assert!(
            closed_by_client.load(Ordering::SeqCst) >= 4,
            "expected all 4 timed-out handles to close promptly, observed {}",
            closed_by_client.load(Ordering::SeqCst)
        );
    }

    #[test]
    fn winhttp_client_streaming_read_timeout_surfaces_without_closing_stream() {
        use std::io::Write as _;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local_addr").port();

        let server_thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = crate::test_http::read_http_request(&mut stream);
            let headers = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Transfer-Encoding: chunked\r\n",
                "Connection: close\r\n\r\n"
            );
            stream.write_all(headers.as_bytes()).expect("write headers");
            stream.flush().expect("flush headers");

            // Pause longer than the 200 ms read timeout so the client observes an idle timeout.
            std::thread::sleep(Duration::from_millis(450));

            let payload = b"data: {\"ok\":true}\n\n";
            let chunk = format!("{:x}\r\n", payload.len());
            stream.write_all(chunk.as_bytes()).expect("write chunk len");
            stream.write_all(payload).expect("write chunk body");
            stream
                .write_all(b"\r\n0\r\n\r\n")
                .expect("write final chunk");
            stream.flush().expect("flush body");
        });

        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(Duration::from_millis(200))
            .timeout_write(Duration::from_secs(5))
            .build();
        let resp = client
            .post(&format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .timeout(Duration::from_secs(5))
            .set("Content-Type", "application/json")
            .send_string(r#"{"stream":true}"#)
            .expect("streaming headers should succeed");

        let mut reader = resp.into_reader();
        let mut buf = [0u8; 512];
        let mut idle_timeouts = 0usize;
        let mut received = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => received.extend_from_slice(&buf[..n]),
                Err(e) if e.kind() == io::ErrorKind::TimedOut => {
                    idle_timeouts += 1;
                    assert!(idle_timeouts < 25, "too many idle timeouts without data");
                }
                Err(e) => panic!("unexpected stream error: {e}"),
            }
        }

        server_thread.join().expect("server thread");
        assert!(
            idle_timeouts >= 1,
            "expected at least one 200 ms idle read timeout before data resumed"
        );
        assert_eq!(
            String::from_utf8(received).expect("utf8"),
            "data: {\"ok\":true}\n\n"
        );
    }

    #[test]
    fn winhttp_client_into_string_caps_oversized_response_while_into_reader_streams_past_cap() {
        use std::io::Write as _;
        use std::net::TcpListener;

        // 1. Oversized Content-Length fails fast in `into_string()`.
        let cl_listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let cl_port = cl_listener.local_addr().expect("local_addr").port();
        let cl_server = std::thread::spawn(move || {
            let (mut stream, _) = cl_listener.accept().expect("accept");
            let _ = crate::test_http::read_http_request(&mut stream);
            let declared = MAX_RESPONSE_STRING_BYTES as u64 + 1024;
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {declared}\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.flush();
        });

        let client = HttpClient::builder()
            .timeout_connect(Duration::from_secs(5))
            .build();
        let resp = client
            .get(&format!("http://127.0.0.1:{cl_port}/too-big"))
            .timeout(Duration::from_secs(5))
            .call()
            .expect("headers should succeed");
        let err = resp
            .into_string()
            .expect_err("oversized Content-Length must fail in into_string");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(err.to_string().contains("exceeds"));
        cl_server.join().expect("cl server");

        // 2. Streaming download > MAX_RESPONSE_STRING_BYTES via `into_reader()` bypasses the text cap.
        let total_bytes: usize = MAX_RESPONSE_STRING_BYTES + 128 * 1024;
        let dl_listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let dl_port = dl_listener.local_addr().expect("local_addr").port();
        let dl_server = std::thread::spawn(move || {
            let (mut stream, _) = dl_listener.accept().expect("accept");
            let _ = crate::test_http::read_http_request(&mut stream);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {total_bytes}\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(header.as_bytes()).expect("write header");
            let block = vec![0x5Au8; 64 * 1024];
            let mut remaining = total_bytes;
            while remaining > 0 {
                let n = remaining.min(block.len());
                if stream.write_all(&block[..n]).is_err() {
                    break;
                }
                remaining -= n;
            }
            let _ = stream.flush();
        });

        let dl_resp = client
            .get(&format!("http://127.0.0.1:{dl_port}/model.bin"))
            .timeout(Duration::from_secs(30))
            .call()
            .expect("download headers should succeed");
        assert_eq!(
            dl_resp.header("Content-Length"),
            Some(total_bytes.to_string().as_str())
        );
        let mut reader = dl_resp.into_reader();
        let mut buf = [0u8; 64 * 1024];
        let mut received = 0usize;
        loop {
            let n = reader.read(&mut buf).expect("stream read");
            if n == 0 {
                break;
            }
            received += n;
        }
        dl_server.join().expect("dl server");
        assert_eq!(received, total_bytes);
    }
}
