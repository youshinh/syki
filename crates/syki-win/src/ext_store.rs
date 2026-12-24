//! Safe extension storage and `/__ext/` virtual route resolver for syki.
//!
//! Uses only the Rust standard library (plus `serde_json` already in `syki-win`)
//! to resolve user CSS and plugin static assets with portable precedence,
//! strict path-traversal protection, and safe-mode gating.

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::assets_store::{hex_val, serve_canonical_file, ResourceResponse};

pub const EXT_ROUTE_PREFIX: &str = "/__ext/";

#[derive(Debug, Clone)]
pub struct ExtRoots {
    pub portable_dir: Option<PathBuf>,
    pub data_dir: PathBuf,
    pub safe_mode: bool,
    canon_portable_dir: Arc<Mutex<Option<PathBuf>>>,
    canon_data_dir: Arc<Mutex<Option<PathBuf>>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedFile {
    pub path: PathBuf,
    pub is_portable: bool,
}

/// Returns the executable's parent directory as the portable root, if available.
pub fn portable_dir_from_exe() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
}

/// Returns `true` when safe mode is enabled via `--safe-mode` CLI flag or `SYKI_SAFE_MODE=1|true`.
pub fn safe_mode_from_args() -> bool {
    if std::env::args().any(|arg| arg == "--safe-mode") {
        return true;
    }
    std::env::var("SYKI_SAFE_MODE").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

impl ExtRoots {
    pub fn new(portable_dir: Option<PathBuf>, data_dir: PathBuf, safe_mode: bool) -> Self {
        Self {
            portable_dir,
            data_dir,
            safe_mode,
            canon_portable_dir: Arc::new(Mutex::new(None)),
            canon_data_dir: Arc::new(Mutex::new(None)),
        }
    }

    fn canonical_portable_dir(&self) -> Option<PathBuf> {
        let raw = self.portable_dir.as_deref()?;
        let mut guard = self
            .canon_portable_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = std::fs::canonicalize(raw).ok();
        }
        guard.clone()
    }

    fn canonical_data_dir(&self) -> Option<PathBuf> {
        let mut guard = self
            .canon_data_dir
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            *guard = std::fs::canonicalize(&self.data_dir).ok();
        }
        guard.clone()
    }

    #[cfg(test)]
    pub fn has_user_css(&self) -> bool {
        self.resolve_user_css().is_some()
    }

    pub fn has_plugins_dir(&self) -> bool {
        if self.safe_mode {
            return false;
        }
        if let Some(ref portable) = self.portable_dir {
            if portable.join("plugins").is_dir() {
                return true;
            }
        }
        self.data_dir.join("plugins").is_dir()
    }

    /// Resolves the active `plugins/` directory, preferring an existing portable
    /// `<exe_dir>/plugins` directory and otherwise falling back to `<data_dir>/plugins`.
    pub fn active_plugins_dir(&self) -> PathBuf {
        if let Some(ref portable) = self.portable_dir {
            let p = portable.join("plugins");
            if p.is_dir() {
                return p;
            }
        }
        self.data_dir.join("plugins")
    }

    pub fn resolve_user_css(&self) -> Option<ResolvedFile> {
        if self.safe_mode {
            return None;
        }
        if let Some(ref portable) = self.portable_dir {
            let p = portable.join("user.css");
            if p.is_file() {
                return Some(ResolvedFile {
                    path: p,
                    is_portable: true,
                });
            }
        }
        let d = self.data_dir.join("user.css");
        if d.is_file() {
            return Some(ResolvedFile {
                path: d,
                is_portable: false,
            });
        }
        None
    }

    /// Resolves the installed `plugins/<id>/plugin.js` file on disk (portable_dir takes precedence).
    pub fn resolve_plugin_entry(&self, plugin_id: &str) -> Option<ResolvedFile> {
        if self.safe_mode {
            return None;
        }
        let id = plugin_id.trim();
        if id.is_empty()
            || id == "."
            || id == ".."
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return None;
        }
        if let Some(ref portable) = self.portable_dir {
            let p = portable.join("plugins").join(id).join("plugin.js");
            if p.is_file() {
                return Some(ResolvedFile {
                    path: p,
                    is_portable: true,
                });
            }
        }
        let d = self.data_dir.join("plugins").join(id).join("plugin.js");
        if d.is_file() {
            return Some(ResolvedFile {
                path: d,
                is_portable: false,
            });
        }
        None
    }

    /// Discovers installed plugins (`plugins/<id>/plugin.js`) in portable_dir (precedence)
    /// and data_dir, returning deterministic preload descriptors.
    pub fn list_plugins(&self) -> Vec<serde_json::Value> {
        if self.safe_mode {
            return Vec::new();
        }
        let mut seen = std::collections::BTreeMap::<String, (bool, PathBuf)>::new();
        let mut scan_root = |root: &Path, is_portable: bool| {
            let plugins_dir = root.join("plugins");
            let Ok(entries) = std::fs::read_dir(plugins_dir) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let Some(id) = entry.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                if id.is_empty()
                    || id == "."
                    || id == ".."
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                {
                    continue;
                }
                if path.join("plugin.js").is_file() {
                    seen.entry(id).or_insert((is_portable, path));
                }
            }
        };
        if let Some(ref portable) = self.portable_dir {
            scan_root(portable, true);
        }
        scan_root(&self.data_dir, false);
        let trust_registry: syki_core::policy::TrustRegistry =
            std::fs::read_to_string(self.data_dir.join("trust-registry.json"))
                .ok()
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default();
        seen.into_iter()
            .map(|(id, (is_portable, plugin_dir))| {
                let sha256 =
                    syki_core::policy::PolicyDecisionEngine::sha256_plugin_dir(&plugin_dir)
                        .unwrap_or_default();
                let granted = if sha256.is_empty() {
                    Vec::new()
                } else {
                    trust_registry.granted_permissions_for_hash(&id, &sha256)
                };
                let requested = syki_core::policy::extract_requested_permissions(&plugin_dir);
                serde_json::json!({
                    "id": id,
                    "name": id,
                    "url": format!("/__ext/r/1/plugins/{id}/plugin.js"),
                    "isPortable": is_portable,
                    "grantedPermissions": granted,
                    "requestedPermissions": requested
                })
            })
            .collect()
    }

    /// Lightweight preload metadata for `window.__sykiPreload.ext`.
    pub fn preload_ext_flags(&self) -> serde_json::Value {
        if self.safe_mode {
            return serde_json::json!({
                "hasUserCss": false,
                "hasPlugins": false,
                "safeMode": true,
                "isPortableCss": false,
                "plugins": []
            });
        }
        let resolved_css = self.resolve_user_css();
        let has_user_css = resolved_css.is_some();
        let is_portable_css = resolved_css.is_some_and(|f| f.is_portable);
        // Defer plugin directory traversal and SHA-256 trust hashing to the post-paint
        // `listPlugins` RPC so preload generation never blocks startup on plugin disk I/O.
        let has_plugins = self.has_plugins_dir();
        serde_json::json!({
            "hasUserCss": has_user_css,
            "hasPlugins": has_plugins,
            "safeMode": false,
            "isPortableCss": is_portable_css,
            "plugins": []
        })
    }

    /// Handles `/__ext/user.css`, `/__ext/r/<rev>/user.css`,
    /// `/__ext/plugins/<id>/<file>`, `/__ext/r/<rev>/plugins/<id>/<file>`.
    /// Supports `HEAD` requests and conditional `If-None-Match` (`304 Not Modified`).
    pub fn resolve_ext_request(
        &self,
        rel_path: &str,
        method: &str,
        if_none_match: Option<&str>,
    ) -> Option<ResourceResponse> {
        let stripped = rel_path.split(['?', '#']).next().unwrap_or(rel_path);
        let raw_rest = stripped.strip_prefix(EXT_ROUTE_PREFIX)?;

        if self.safe_mode {
            return Some(ResourceResponse::not_found());
        }

        let decoded = match percent_decode_strict(raw_rest) {
            Some(s) => s,
            None => return Some(ResourceResponse::forbidden()),
        };

        if has_forbidden_chars(&decoded) {
            return Some(ResourceResponse::forbidden());
        }

        let segments: Vec<&str> = decoded.split('/').collect();
        if segments.is_empty()
            || segments
                .iter()
                .any(|s| s.is_empty() || *s == "." || *s == "..")
        {
            return Some(ResourceResponse::forbidden());
        }

        let mut slice = segments.as_slice();
        if slice.len() >= 3 && slice[0] == "r" {
            let rev = slice[1];
            if rev.is_empty()
                || !rev
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Some(ResourceResponse::forbidden());
            }
            slice = &slice[2..];
        }

        let last_seg = match slice.last() {
            Some(s) => *s,
            None => return Some(ResourceResponse::forbidden()),
        };
        let mime = match mime_for_filename(last_seg) {
            Some(m) => m,
            None => return Some(ResourceResponse::forbidden()),
        };

        let (base_canonical, candidate) = match slice {
            ["user.css"] => {
                let use_portable = self.portable_dir.as_ref().is_some_and(|portable| {
                    std::fs::symlink_metadata(portable.join("user.css")).is_ok()
                });
                if use_portable {
                    let Some(canon_root) = self.canonical_portable_dir() else {
                        return Some(ResourceResponse::not_found());
                    };
                    let portable = self.portable_dir.as_ref().expect("portable_dir checked");
                    (canon_root, portable.join("user.css"))
                } else {
                    let Some(canon_root) = self.canonical_data_dir() else {
                        return Some(ResourceResponse::not_found());
                    };
                    (canon_root, self.data_dir.join("user.css"))
                }
            }
            ["plugins", plugin_id, rest @ ..] if !rest.is_empty() => {
                if !is_safe_segment(plugin_id) || rest.iter().any(|s| !is_safe_segment(s)) {
                    return Some(ResourceResponse::forbidden());
                }
                let (base, canon_root_opt) = self.resolve_plugin_base_dir_and_root(plugin_id);
                let Some(canon_root) = canon_root_opt else {
                    return Some(ResourceResponse::not_found());
                };
                let base_canon = canon_root.join("plugins").join(plugin_id);
                let mut candidate = base;
                for seg in rest {
                    candidate.push(seg);
                }
                (base_canon, candidate)
            }
            _ => return Some(ResourceResponse::not_found()),
        };

        if std::fs::symlink_metadata(&candidate).is_err() {
            return Some(ResourceResponse::not_found());
        }

        let Ok(canonical) = std::fs::canonicalize(&candidate) else {
            return Some(ResourceResponse::not_found());
        };

        if !canonical.starts_with(&base_canonical) {
            return Some(ResourceResponse::forbidden());
        }

        Some(serve_canonical_file(
            &canonical,
            mime,
            method,
            if_none_match,
            None,
        ))
    }

    fn resolve_plugin_base_dir_and_root(&self, plugin_id: &str) -> (PathBuf, Option<PathBuf>) {
        if let Some(ref portable) = self.portable_dir {
            let p = portable.join("plugins").join(plugin_id);
            if p.is_dir() {
                return (p, self.canonical_portable_dir());
            }
        }
        (
            self.data_dir.join("plugins").join(plugin_id),
            self.canonical_data_dir(),
        )
    }
}

const WINDOWS_APP_ORIGIN: &str = "https://app.syki.local";

pub fn content_security_policy() -> &'static str {
    static CSP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CSP.get_or_init(|| syki_core::webview_csp::content_security_policy(WINDOWS_APP_ORIGIN))
        .as_str()
}

pub fn worker_content_security_policy() -> &'static str {
    static WORKER_CSP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    WORKER_CSP
        .get_or_init(|| syki_core::webview_csp::worker_content_security_policy(WINDOWS_APP_ORIGIN))
        .as_str()
}

pub fn is_immutable_virtual_asset(status: u16, rel_path: &str) -> bool {
    let route = rel_path
        .split('?')
        .next()
        .unwrap_or("")
        .trim_start_matches('/');
    status == 200
        && !route.is_empty()
        && route != "index.html"
        && !route.starts_with("api/")
        && !route.starts_with("__ext/")
        && (route.ends_with(".js")
            || route.ends_with(".css")
            || route.ends_with(".png")
            || route.ends_with(".svg")
            || route.ends_with(".woff2")
            || route.ends_with(".ico"))
}

fn has_forbidden_chars(s: &str) -> bool {
    s.bytes()
        .any(|b| b < 0x20 || b == 0x7f || b == b'\\' || b == b':')
}

fn is_safe_segment(seg: &str) -> bool {
    if seg.is_empty() || seg == "." || seg == ".." || has_forbidden_chars(seg) {
        return false;
    }
    let mut comps = Path::new(seg).components();
    matches!(comps.next(), Some(Component::Normal(_))) && comps.next().is_none()
}

fn mime_for_filename(filename: &str) -> Option<&'static str> {
    syki_core::mime::extension_asset_mime(filename)
}

fn percent_decode_strict(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempRoots {
        root: PathBuf,
        portable: PathBuf,
        data: PathBuf,
    }

    impl TempRoots {
        fn new(name: &str) -> Self {
            let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "syki_ext_store_{}_{}_{}",
                name,
                std::process::id(),
                n
            ));
            let _ = std::fs::remove_dir_all(&root);
            let portable = root.join("portable");
            let data = root.join("data");
            std::fs::create_dir_all(&portable).unwrap();
            std::fs::create_dir_all(&data).unwrap();
            Self {
                root,
                portable,
                data,
            }
        }
    }

    impl Drop for TempRoots {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn portable_user_css_takes_precedence_over_data_dir() {
        let tmp = TempRoots::new("portable_css");
        std::fs::write(tmp.data.join("user.css"), b"body { color: red; }").unwrap();
        std::fs::write(tmp.portable.join("user.css"), b"body { color: green; }").unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);
        assert!(roots.has_user_css());
        let resolved = roots.resolve_user_css().expect("resolved user.css");
        assert!(resolved.is_portable);
        assert_eq!(resolved.path, tmp.portable.join("user.css"));

        let flags = roots.preload_ext_flags();
        assert_eq!(flags["hasUserCss"], true);
        assert_eq!(flags["isPortableCss"], true);
        assert_eq!(flags["safeMode"], false);

        let resp = roots
            .resolve_ext_request("/__ext/user.css", "GET", None)
            .expect("handled");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.mime, "text/css; charset=utf-8");
        assert_eq!(resp.body, b"body { color: green; }");
        assert!(resp.etag.is_some());
        assert!(resp.last_modified.is_some());
        assert_eq!(resp.content_length, Some(22));

        // Removing portable user.css falls back to data_dir.
        std::fs::remove_file(tmp.portable.join("user.css")).unwrap();
        let resolved2 = roots.resolve_user_css().expect("fallback user.css");
        assert!(!resolved2.is_portable);
        let resp2 = roots
            .resolve_ext_request("/__ext/user.css?v=2", "GET", None)
            .expect("handled");
        assert_eq!(resp2.status, 200);
        assert_eq!(resp2.body, b"body { color: red; }");
    }

    #[test]
    fn safe_mode_disables_all_extensions() {
        let tmp = TempRoots::new("safe_mode");
        std::fs::write(tmp.data.join("user.css"), b"body {}").unwrap();
        std::fs::create_dir_all(tmp.data.join("plugins").join("demo")).unwrap();
        std::fs::write(
            tmp.data.join("plugins").join("demo").join("main.js"),
            b"console.log(1);",
        )
        .unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), true);
        assert!(!roots.has_user_css());
        assert!(!roots.has_plugins_dir());
        assert!(roots.resolve_user_css().is_none());

        let flags = roots.preload_ext_flags();
        assert_eq!(flags["hasUserCss"], false);
        assert_eq!(flags["hasPlugins"], false);
        assert_eq!(flags["safeMode"], true);
        assert_eq!(flags["isPortableCss"], false);

        let st1 = roots
            .resolve_ext_request("/__ext/user.css", "GET", None)
            .unwrap()
            .status;
        assert_eq!(st1, 404);
        let st2 = roots
            .resolve_ext_request("/__ext/plugins/demo/main.js", "GET", None)
            .unwrap()
            .status;
        assert_eq!(st2, 404);
        assert!(roots
            .resolve_ext_request("/js/app.js", "GET", None)
            .is_none());
    }

    #[test]
    fn revision_prefix_and_plugin_files_resolve_with_correct_mime() {
        let tmp = TempRoots::new("rev_plugins");
        std::fs::write(tmp.data.join("user.css"), b"/* rev */").unwrap();
        let p_dir = tmp.portable.join("plugins").join("p1");
        let d_dir = tmp.data.join("plugins").join("p1");
        std::fs::create_dir_all(p_dir.join("assets")).unwrap();
        std::fs::create_dir_all(&d_dir).unwrap();
        std::fs::write(p_dir.join("main.js"), b"export const v = 'portable';").unwrap();
        std::fs::write(d_dir.join("main.js"), b"export const v = 'data';").unwrap();
        std::fs::write(d_dir.join("only_in_data.js"), b"// should not leak").unwrap();
        std::fs::write(p_dir.join("manifest.json"), b"{}").unwrap();
        std::fs::write(p_dir.join("assets").join("icon.svg"), b"<svg/>").unwrap();
        std::fs::write(p_dir.join("assets").join("pic.png"), b"\x89PNG").unwrap();
        std::fs::write(p_dir.join("assets").join("font.woff2"), b"wOF2").unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);
        assert!(roots.has_plugins_dir());

        let resp = roots
            .resolve_ext_request("/__ext/r/42/user.css#hash", "GET", None)
            .unwrap();
        assert_eq!(
            (resp.status, resp.mime, resp.body),
            (200, "text/css; charset=utf-8", b"/* rev */".to_vec())
        );

        let resp = roots
            .resolve_ext_request("/__ext/r/7/plugins/p1/main.js?t=1", "GET", None)
            .unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.mime, "application/javascript; charset=utf-8");
        assert_eq!(resp.body, b"export const v = 'portable';");

        // Single-source precedence: portable/plugins/p1 exists, so data/plugins/p1/only_in_data.js is NOT served.
        let st_leak = roots
            .resolve_ext_request("/__ext/plugins/p1/only_in_data.js", "GET", None)
            .unwrap()
            .status;
        assert_eq!(st_leak, 404);

        assert_eq!(
            roots
                .resolve_ext_request("/__ext/plugins/p1/manifest.json", "GET", None)
                .unwrap()
                .mime,
            "application/json; charset=utf-8"
        );
        assert_eq!(
            roots
                .resolve_ext_request("/__ext/plugins/p1/assets/icon.svg", "GET", None)
                .unwrap()
                .mime,
            "image/svg+xml"
        );
        assert_eq!(
            roots
                .resolve_ext_request("/__ext/plugins/p1/assets/pic.png", "GET", None)
                .unwrap()
                .mime,
            "image/png"
        );
        assert_eq!(
            roots
                .resolve_ext_request("/__ext/plugins/p1/assets/font.woff2", "GET", None)
                .unwrap()
                .mime,
            "font/woff2"
        );
    }

    #[test]
    fn traversal_and_unsafe_paths_return_403() {
        let tmp = TempRoots::new("traversal");
        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);

        let unsafe_paths = [
            "/__ext/../secret.css",
            "/__ext/plugins/demo/../../secret.css",
            "/__ext/plugins/demo/%2e%2e/secret.css",
            "/__ext/plugins/demo/%2E%2E/secret.css",
            "/__ext/plugins/demo/a\\b.js",
            "/__ext/plugins/demo/a%5cb.js",
            "/__ext/C:/Windows/win.ini",
            "/__ext/plugins/demo/C:/Windows/win.ini",
            "/__ext/plugins/demo/run.exe",
            "/__ext/evil.exe",
            "/__ext/plugins/demo/%ZZ.js",
            "/__ext/plugins/demo/null%00.js",
        ];

        for path in unsafe_paths {
            let resp = roots
                .resolve_ext_request(path, "GET", None)
                .unwrap_or_else(|| panic!("expected Some for {path}"));
            assert_eq!(
                resp.status, 403,
                "expected 403 for {path}, got {}",
                resp.status
            );
        }
    }

    #[test]
    fn ext_request_supports_head_conditional_etag_and_blocks_symlink_escape() {
        let tmp = TempRoots::new("ext_cond_cache");
        let css_path = tmp.data.join("user.css");
        std::fs::write(&css_path, b"body { color: blue; }").unwrap();
        let outside_css = tmp.root.join("outside.css");
        std::fs::write(&outside_css, b"body { color: red; }").unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);

        // HEAD returns metadata without reading body
        let head = roots
            .resolve_ext_request("/__ext/user.css", "HEAD", None)
            .expect("HEAD handled");
        assert_eq!(head.status, 200);
        assert_eq!(head.mime, "text/css; charset=utf-8");
        assert!(head.body.is_empty());
        assert_eq!(head.content_length, Some(21));
        let etag_v1 = head.etag.clone().expect("HEAD ETag");
        assert!(head.last_modified.is_some());

        // Matching If-None-Match returns 304 Not Modified
        let not_mod = roots
            .resolve_ext_request("/__ext/user.css", "GET", Some(&etag_v1))
            .expect("304 handled");
        assert_eq!(not_mod.status, 304);
        assert!(not_mod.body.is_empty());
        assert_eq!(not_mod.etag.as_deref(), Some(etag_v1.as_str()));

        // Modified file produces a new ETag and returns 200 OK
        std::fs::write(&css_path, b"body { color: green; font-size: 16px; }").unwrap();
        let updated = roots
            .resolve_ext_request("/__ext/user.css", "GET", Some(&etag_v1))
            .expect("updated handled");
        assert_eq!(updated.status, 200);
        assert_eq!(updated.body, b"body { color: green; font-size: 16px; }");
        let etag_v2 = updated.etag.clone().expect("updated ETag");
        assert_ne!(etag_v1, etag_v2);

        // Symlink inside plugin dir escaping outside root returns 403
        let plugin_dir = tmp.data.join("plugins").join("sym");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        let link_path = plugin_dir.join("escape.css");
        #[cfg(windows)]
        let link_created = std::os::windows::fs::symlink_file(&outside_css, &link_path).is_ok()
            && std::fs::canonicalize(&link_path).is_ok();
        #[cfg(unix)]
        let link_created = std::os::unix::fs::symlink(&outside_css, &link_path).is_ok();
        if link_created {
            let escaped = roots
                .resolve_ext_request("/__ext/plugins/sym/escape.css", "GET", None)
                .expect("symlink handled");
            assert_eq!(escaped.status, 403);
        }
    }

    #[test]
    fn immutable_asset_excludes_ext_and_api() {
        assert!(is_immutable_virtual_asset(200, "js/app.js"));
        assert!(is_immutable_virtual_asset(200, "css/style.css"));
        assert!(is_immutable_virtual_asset(200, "img/logo.png"));
        assert!(is_immutable_virtual_asset(200, "img/icon.svg"));
        assert!(is_immutable_virtual_asset(200, "fonts/f.woff2"));
        assert!(is_immutable_virtual_asset(200, "favicon.ico"));

        assert!(!is_immutable_virtual_asset(200, ""));
        assert!(!is_immutable_virtual_asset(200, "index.html"));
        assert!(!is_immutable_virtual_asset(200, "api/v1/test.js"));
        assert!(!is_immutable_virtual_asset(200, "/api/image?path=x.svg"));
        assert!(!is_immutable_virtual_asset(200, "__ext/user.css"));
        assert!(!is_immutable_virtual_asset(200, "__ext/r/1/user.css"));
        assert!(!is_immutable_virtual_asset(200, "__ext/plugins/p1/main.js"));
        assert!(!is_immutable_virtual_asset(404, "js/app.js"));
        assert!(!is_immutable_virtual_asset(200, "data/readme.txt"));
    }

    #[test]
    fn list_plugins_discovers_portable_first_and_respects_safe_mode() {
        let tmp = TempRoots::new("list_plugins");
        std::fs::create_dir_all(tmp.portable.join("plugins").join("alpha")).unwrap();
        std::fs::write(
            tmp.portable.join("plugins").join("alpha").join("plugin.js"),
            "export default { id: 'alpha', apiVersion: 1, init() {} };",
        )
        .unwrap();
        std::fs::create_dir_all(tmp.data.join("plugins").join("alpha")).unwrap();
        std::fs::write(
            tmp.data.join("plugins").join("alpha").join("plugin.js"),
            "// shadowed",
        )
        .unwrap();
        std::fs::create_dir_all(tmp.data.join("plugins").join("beta")).unwrap();
        std::fs::write(
            tmp.data.join("plugins").join("beta").join("plugin.js"),
            "export default { id: 'beta', apiVersion: 1, init() {} };",
        )
        .unwrap();
        // Folder without plugin.js is ignored
        std::fs::create_dir_all(tmp.data.join("plugins").join("empty-dir")).unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);
        let list = roots.list_plugins();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], "alpha");
        assert_eq!(list[0]["isPortable"], true);
        assert_eq!(list[1]["id"], "beta");
        assert_eq!(list[1]["isPortable"], false);

        let safe = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), true);
        assert!(safe.list_plugins().is_empty());
    }

    #[test]
    fn list_plugins_returns_hash_verified_granted_and_requested_permissions() {
        let tmp = TempRoots::new("list_plugins_perms");
        let alpha_dir = tmp.data.join("plugins").join("alpha");
        std::fs::create_dir_all(alpha_dir.join("sub")).unwrap();
        let alpha_src =
            b"export default { id: 'alpha', apiVersion: 1, permissions: ['llm', '*'], init() {} };";
        std::fs::write(alpha_dir.join("plugin.js"), alpha_src).unwrap();
        std::fs::write(alpha_dir.join("helper.js"), b"export const tag = 'v1';").unwrap();
        std::fs::write(
            alpha_dir.join("sub").join("util.js"),
            b"export const n = 1;",
        )
        .unwrap();
        std::fs::write(
            alpha_dir.join("manifest.json"),
            r#"{"permissions": ["llm", "shell:git", "*", "bad:cap"]}"#,
        )
        .unwrap();

        let alpha_hash =
            syki_core::policy::PolicyDecisionEngine::sha256_plugin_dir(&alpha_dir).unwrap();
        let mut engine = syki_core::policy::PolicyDecisionEngine::new(
            syki_core::policy::TrustRegistry::default(),
        );
        engine.approve_plugin_with_permissions("alpha", &alpha_hash, &["llm".into(), "*".into()]);
        std::fs::write(
            tmp.data.join("trust-registry.json"),
            serde_json::to_vec_pretty(engine.registry()).unwrap(),
        )
        .unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);
        let list = roots.list_plugins();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["grantedPermissions"], serde_json::json!(["llm"]));
        assert_eq!(
            list[0]["requestedPermissions"],
            serde_json::json!(["llm", "shell:git"])
        );

        // Mutating sibling helper.js without editing plugin.js clears grantedPermissions.
        std::fs::write(
            alpha_dir.join("helper.js"),
            b"export const tag = 'v2-modified-unverified';",
        )
        .unwrap();
        let list_sibling_tampered = roots.list_plugins();
        assert_eq!(
            list_sibling_tampered[0]["grantedPermissions"],
            serde_json::json!([])
        );

        // Restore helper.js -> grantedPermissions restored.
        std::fs::write(alpha_dir.join("helper.js"), b"export const tag = 'v1';").unwrap();
        assert_eq!(
            roots.list_plugins()[0]["grantedPermissions"],
            serde_json::json!(["llm"])
        );

        // Mutating nested module clears grantedPermissions.
        std::fs::write(
            alpha_dir.join("sub").join("util.js"),
            b"export const n = 2;",
        )
        .unwrap();
        assert_eq!(
            roots.list_plugins()[0]["grantedPermissions"],
            serde_json::json!([])
        );
        std::fs::write(
            alpha_dir.join("sub").join("util.js"),
            b"export const n = 1;",
        )
        .unwrap();

        // Mutating manifest.json clears grantedPermissions.
        std::fs::write(
            alpha_dir.join("manifest.json"),
            r#"{"permissions": ["llm", "pty"]}"#,
        )
        .unwrap();
        assert_eq!(
            roots.list_plugins()[0]["grantedPermissions"],
            serde_json::json!([])
        );

        // Mutating plugin.js invalidates hash-verified grantedPermissions immediately.
        std::fs::write(
            alpha_dir.join("manifest.json"),
            r#"{"permissions": ["llm", "shell:git", "*", "bad:cap"]}"#,
        )
        .unwrap();
        std::fs::write(
            alpha_dir.join("plugin.js"),
            b"export default { id: 'alpha', init() { /* tampered */ } };",
        )
        .unwrap();
        let list_tampered = roots.list_plugins();
        assert_eq!(
            list_tampered[0]["grantedPermissions"],
            serde_json::json!([])
        );
    }

    #[test]
    fn preload_ext_flags_defers_plugin_discovery_and_hashing() {
        let tmp = TempRoots::new("preload_defers_plugins");
        let plugin_dir = tmp.data.join("plugins").join("deferred-demo");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(
            plugin_dir.join("plugin.js"),
            b"export default { id: 'deferred-demo', init() {} };",
        )
        .unwrap();

        let roots = ExtRoots::new(None, tmp.data.clone(), false);
        let flags = roots.preload_ext_flags();
        assert_eq!(flags["safeMode"], false);
        assert_eq!(flags["hasPlugins"], true);
        assert_eq!(flags["plugins"], serde_json::json!([]));

        // Full discovery and SHA-256 verification still happen via list_plugins().
        let listed = roots.list_plugins();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["id"], "deferred-demo");
    }

    #[test]
    fn active_plugins_dir_prefers_portable_and_falls_back_to_data_dir() {
        let tmp = TempRoots::new("active_plugins_dir");
        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);
        assert_eq!(roots.active_plugins_dir(), tmp.data.join("plugins"));

        let portable_plugins = tmp.portable.join("plugins");
        std::fs::create_dir_all(&portable_plugins).unwrap();
        assert_eq!(roots.active_plugins_dir(), portable_plugins);

        let no_portable = ExtRoots::new(None, tmp.data.clone(), false);
        assert_eq!(no_portable.active_plugins_dir(), tmp.data.join("plugins"));
    }

    #[test]
    fn ext_roots_new_defers_canonicalization_until_first_resolution() {
        let tmp = TempRoots::new("lazy_canonicalize");
        std::fs::write(tmp.data.join("user.css"), b"body { color: red; }").unwrap();

        let roots = ExtRoots::new(Some(tmp.portable.clone()), tmp.data.clone(), false);
        assert!(
            roots.canon_portable_dir.lock().unwrap().is_none(),
            "ExtRoots::new must not eagerly canonicalize portable_dir"
        );
        assert!(
            roots.canon_data_dir.lock().unwrap().is_none(),
            "ExtRoots::new must not eagerly canonicalize data_dir"
        );

        let resp = roots
            .resolve_ext_request("/__ext/user.css", "GET", None)
            .expect("should resolve user.css lazily");
        assert_eq!(resp.status, 200);
        assert!(
            roots.canon_data_dir.lock().unwrap().is_some(),
            "data_dir should be canonicalized lazily on resolution"
        );
    }
}
