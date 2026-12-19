#[allow(unused_imports)]
use super::*;

pub const VIRTUAL_ORIGIN: &str = "https://app.syki.local/";

/// Returns `true` only for URIs within the trusted virtual origin `https://app.syki.local/`.
pub fn is_allowed_virtual_uri(uri: &str) -> bool {
    uri.starts_with(VIRTUAL_ORIGIN)
}

/// Returns `true` for dynamic disk-backed routes that must run on the resource worker pool
/// via WebView2 `GetDeferral()` instead of blocking the Win32 UI thread.
pub fn is_deferred_resource_route(rel: &str) -> bool {
    let route = rel.split(['?', '#']).next().unwrap_or(rel);
    route == "/api/image" || route.starts_with("/__ext/")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DynamicRouteRequest {
    pub rel_path: String,
    pub method: String,
    pub if_none_match: Option<String>,
}

impl DynamicRouteRequest {
    pub fn get(rel_path: impl Into<String>) -> Self {
        Self {
            rel_path: rel_path.into(),
            method: "GET".to_string(),
            if_none_match: None,
        }
    }
}

pub type DynamicRouteHandler =
    Box<dyn Fn(&DynamicRouteRequest) -> Option<ResourceResponse> + Send + Sync>;

#[cfg(test)]
pub(super) fn resolve_virtual_request(
    uri: &str,
    dynamic_handler: Option<&DynamicRouteHandler>,
) -> Option<(u16, &'static str, Vec<u8>)> {
    if !is_allowed_virtual_uri(uri) {
        return None;
    }
    let rel = &uri[VIRTUAL_ORIGIN.len() - 1..];
    if let Some(handler) = dynamic_handler {
        let req = DynamicRouteRequest::get(rel);
        if let Some(resp) = handler(&req) {
            return Some((resp.status, resp.mime, resp.body));
        }
    }
    crate::assets::resolve_static_asset(rel)
        .map(|a| (200, a.mime, crate::assets::decode_asset_bytes(a)))
}

pub type DetachGuard = Arc<dyn Fn() -> bool + Send + Sync>;

pub(super) fn reason_phrase_for(status: u16) -> &'static str {
    match status {
        200 => "OK",
        304 => "Not Modified",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        _ => "Status",
    }
}

pub(super) const WEB_RESOURCE_FILTER_PATTERNS: [&str; 4] =
    ["https://*", "http://*", "ws://*", "wss://*"];

pub(super) fn is_worker_csp_script(route: &str, mime: &str) -> bool {
    if route == "js/plugin_worker.js" || route == "js/plugin_rpc_codec.js" {
        return true;
    }
    if route.starts_with("__ext/") {
        let media_type = mime.split(';').next().unwrap_or("").trim();
        return media_type.eq_ignore_ascii_case("application/javascript")
            || media_type.eq_ignore_ascii_case("text/javascript")
            || route.ends_with(".js")
            || route.ends_with(".mjs");
    }
    false
}

#[cfg(test)]
pub(super) fn build_response_headers(status: u16, mime: &str, rel_path: &str) -> String {
    build_response_headers_with_meta(status, mime, rel_path, None, None, None)
}

pub(super) fn build_response_headers_with_meta(
    status: u16,
    mime: &str,
    rel_path: &str,
    etag: Option<&str>,
    last_modified: Option<&str>,
    content_length: Option<u64>,
) -> String {
    let route = rel_path
        .split('?')
        .next()
        .unwrap_or("")
        .trim_start_matches('/');
    let is_revalidatable =
        (status == 200 || status == 304) && (route == "api/image" || route.starts_with("__ext/"));
    let mut headers = if route == "api/image" {
        let cache_hdr = if is_revalidatable {
            "private, max-age=0, must-revalidate"
        } else {
            "no-store"
        };
        format!(
            "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: default-src 'none'; sandbox\r\nX-Content-Type-Options: nosniff"
        )
    } else {
        let is_immutable_asset = crate::ext_store::is_immutable_virtual_asset(status, route);
        let cache_hdr = if is_immutable_asset {
            "public, max-age=31536000, immutable"
        } else if is_revalidatable {
            "private, max-age=0, must-revalidate"
        } else {
            "no-store"
        };
        if status == 200 && (route.is_empty() || route == "index.html") {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: {}\r\nX-Content-Type-Options: nosniff",
                crate::ext_store::content_security_policy()
            )
        } else if route.starts_with("__ext/") && mime == "image/svg+xml" {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: default-src 'none'; sandbox\r\nX-Content-Type-Options: nosniff"
            )
        } else if is_worker_csp_script(route, mime) {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nContent-Security-Policy: {}\r\nX-Content-Type-Options: nosniff",
                crate::ext_store::worker_content_security_policy()
            )
        } else {
            format!(
                "Content-Type: {mime}\r\nCache-Control: {cache_hdr}\r\nX-Content-Type-Options: nosniff"
            )
        }
    };
    if let Some(tag) = etag {
        headers.push_str("\r\nETag: ");
        headers.push_str(tag);
    }
    if let Some(lm) = last_modified {
        headers.push_str("\r\nLast-Modified: ");
        headers.push_str(lm);
    }
    if status != 304 {
        if let Some(len) = content_length {
            headers.push_str("\r\nContent-Length: ");
            headers.push_str(&len.to_string());
        }
    }
    headers
}
