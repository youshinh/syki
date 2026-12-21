//! Shared WebView Content-Security-Policy builders and script classifiers
//! used by desktop hosts (`syki-win` and `syki-mac`).

/// Sandbox CSP applied to untrusted SVG and image responses.
pub const SVG_CONTENT_SECURITY_POLICY: &str = "default-src 'none'; sandbox";

/// Builds the main application document CSP for the given trusted host `origin`
/// (e.g. `https://app.syki.local` on Windows or `syki://localhost` on macOS).
pub fn content_security_policy(origin: &str) -> String {
    format!(
        "default-src 'self' {origin}; script-src 'self' {origin}; worker-src 'self' {origin}; style-src 'self' {origin} 'unsafe-inline'; img-src 'self' {origin} data: blob:; font-src 'self' {origin} data:; connect-src 'self' {origin}; object-src 'none'; frame-src 'self' {origin}; base-uri 'self';"
    )
}

/// Builds the restricted plugin worker CSP for the given trusted host `origin`.
pub fn worker_content_security_policy(origin: &str) -> String {
    format!(
        "default-src 'none'; script-src 'self' {origin}; connect-src 'none'; worker-src 'none'; object-src 'none';"
    )
}

/// Returns `true` when `route` (normalized without leading `/` or query/fragment)
/// should be served with the restricted plugin worker CSP.
pub fn is_worker_csp_script(route: &str, mime: &str) -> bool {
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
mod tests {
    use super::*;

    #[test]
    fn content_security_policy_matches_windows_and_macos_origins_verbatim() {
        assert_eq!(
            content_security_policy("https://app.syki.local"),
            "default-src 'self' https://app.syki.local; script-src 'self' https://app.syki.local; worker-src 'self' https://app.syki.local; style-src 'self' https://app.syki.local 'unsafe-inline'; img-src 'self' https://app.syki.local data: blob:; font-src 'self' https://app.syki.local data:; connect-src 'self' https://app.syki.local; object-src 'none'; frame-src 'self' https://app.syki.local; base-uri 'self';"
        );
        assert_eq!(
            content_security_policy("syki://localhost"),
            "default-src 'self' syki://localhost; script-src 'self' syki://localhost; worker-src 'self' syki://localhost; style-src 'self' syki://localhost 'unsafe-inline'; img-src 'self' syki://localhost data: blob:; font-src 'self' syki://localhost data:; connect-src 'self' syki://localhost; object-src 'none'; frame-src 'self' syki://localhost; base-uri 'self';"
        );
    }

    #[test]
    fn worker_content_security_policy_matches_windows_and_macos_origins_verbatim() {
        assert_eq!(
            worker_content_security_policy("https://app.syki.local"),
            "default-src 'none'; script-src 'self' https://app.syki.local; connect-src 'none'; worker-src 'none'; object-src 'none';"
        );
        assert_eq!(
            worker_content_security_policy("syki://localhost"),
            "default-src 'none'; script-src 'self' syki://localhost; connect-src 'none'; worker-src 'none'; object-src 'none';"
        );
    }

    #[test]
    fn svg_csp_constant_is_sandboxed() {
        assert_eq!(SVG_CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox");
    }

    #[test]
    fn is_worker_csp_script_classifies_plugin_workers_and_ext_scripts() {
        assert!(is_worker_csp_script(
            "js/plugin_worker.js",
            "text/javascript; charset=utf-8"
        ));
        assert!(is_worker_csp_script(
            "js/plugin_rpc_codec.js",
            "application/octet-stream"
        ));
        assert!(is_worker_csp_script(
            "__ext/r/1/plugins/p1/plugin.js",
            "application/octet-stream"
        ));
        assert!(is_worker_csp_script(
            "__ext/r/1/plugins/p1/plugin.mjs",
            "application/octet-stream"
        ));
        assert!(is_worker_csp_script(
            "__ext/r/1/plugins/p1/entry",
            "text/javascript; charset=utf-8"
        ));
        assert!(is_worker_csp_script(
            "__ext/r/1/plugins/p1/entry",
            "APPLICATION/JAVASCRIPT"
        ));
        assert!(!is_worker_csp_script(
            "__ext/r/1/plugins/p1/icon.svg",
            "image/svg+xml"
        ));
        assert!(!is_worker_csp_script(
            "js/backend_proxy.js",
            "text/javascript; charset=utf-8"
        ));
    }
}
