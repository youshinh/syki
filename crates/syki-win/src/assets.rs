//! In-memory frontend asset registry bundled at compile time (gzip-compressed when smaller).

/// Static asset resolved from the virtual origin `https://app.syki.local/`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EmbeddedAsset {
    pub mime: &'static str,
    pub is_gzip: bool,
    pub bytes: &'static [u8],
}

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

/// Normalizes a virtual request path and looks it up via binary search.
pub fn resolve_static_asset(path: &str) -> Option<EmbeddedAsset> {
    let base = path.split(['?', '#']).next().unwrap_or("");
    if base.contains('\\') {
        return None;
    }

    let normalized = if base.is_empty() || base == "/" {
        "/index.html".to_string()
    } else if base.starts_with('/') {
        base.to_string()
    } else {
        format!("/{base}")
    };

    if normalized.split('/').any(|seg| seg == "..") {
        return None;
    }

    let idx = EMBEDDED_ASSETS
        .binary_search_by_key(&normalized.as_str(), |(k, _, _, _)| *k)
        .ok()?;
    let (_, mime, is_gzip, bytes) = EMBEDDED_ASSETS[idx];
    Some(EmbeddedAsset {
        mime,
        is_gzip,
        bytes,
    })
}

const PREWARM_BOOT_PATHS: [&str; 4] = [
    "/index.html",
    "/__boot_head.js",
    "/js/boot_look.js",
    "/__boot_bundle.js",
];

fn asset_cache(
) -> &'static std::sync::RwLock<std::collections::HashMap<usize, std::sync::Arc<Vec<u8>>>> {
    use std::collections::HashMap;
    use std::sync::{Arc, OnceLock, RwLock};
    static CACHE: OnceLock<RwLock<HashMap<usize, Arc<Vec<u8>>>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn decompress_asset_arc(asset: EmbeddedAsset) -> std::sync::Arc<Vec<u8>> {
    use std::io::Read;
    use std::sync::Arc;
    if !asset.is_gzip {
        return Arc::new(asset.bytes.to_vec());
    }
    let mut dec = flate2::read::GzDecoder::new(asset.bytes);
    let mut out = Vec::with_capacity(asset.bytes.len().saturating_mul(3));
    if dec.read_to_end(&mut out).is_ok() {
        Arc::new(out)
    } else {
        Arc::new(asset.bytes.to_vec())
    }
}

/// Clears any remaining prewarmed boot assets from memory (called on `uiReady` / `app_ready`
/// and when WebView2 detaches to reclaim working set).
pub fn clear_asset_cache() {
    if let Ok(mut guard) = asset_cache().write() {
        guard.clear();
        guard.shrink_to_fit();
    }
}

/// Returns the uncompressed bytes of an [`EmbeddedAsset`].
///
/// Prewarmed boot assets are served once from `asset_cache` and immediately removed
/// (one-shot) so startup buffers are not pinned in heap. Lazy assets (such as
/// `mermaid.min.js`) and reload/reattach cache misses are decompressed on demand
/// without being inserted into `asset_cache`.
pub fn decode_asset_arc(asset: EmbeddedAsset) -> std::sync::Arc<Vec<u8>> {
    use std::sync::Arc;
    if !asset.is_gzip {
        return Arc::new(asset.bytes.to_vec());
    }

    let cache_key = asset.bytes.as_ptr() as usize;
    let cache = asset_cache();
    let maybe_present = cache
        .read()
        .map(|guard| guard.contains_key(&cache_key))
        .unwrap_or(false);
    if maybe_present {
        if let Ok(mut guard) = cache.write() {
            if let Some(hit) = guard.remove(&cache_key) {
                if guard.is_empty() {
                    guard.shrink_to_fit();
                }
                return hit;
            }
        }
    }

    decompress_asset_arc(asset)
}

#[cfg(test)]
pub(crate) fn decode_asset_bytes(asset: EmbeddedAsset) -> Vec<u8> {
    (*decode_asset_arc(asset)).clone()
}

#[cfg(test)]
pub(crate) fn asset_cache_len() -> usize {
    asset_cache().read().map(|g| g.len()).unwrap_or(0)
}

#[cfg(test)]
pub(crate) fn asset_cache_test_lock() -> std::sync::MutexGuard<'static, ()> {
    use std::sync::{Mutex, OnceLock};
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn prewarm_boot_assets_sync() {
    let cache = asset_cache();
    for path in PREWARM_BOOT_PATHS {
        if let Some(asset) = resolve_static_asset(path) {
            if !asset.is_gzip {
                continue;
            }
            let cache_key = asset.bytes.as_ptr() as usize;
            let decoded = decompress_asset_arc(asset);
            if let Ok(mut guard) = cache.write() {
                guard.insert(cache_key, decoded);
            }
        }
    }
}

/// Pre-decompresses `/index.html`, `/__boot_head.js`, `/js/boot_look.js`,
/// and `/__boot_bundle.js` on a background thread so they are already in memory when WebView2
/// finishes initializing.
pub fn prewarm_boot_assets() {
    std::thread::spawn(prewarm_boot_assets_sync);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn decode_asset(asset: EmbeddedAsset) -> String {
        if asset.is_gzip {
            let mut dec = flate2::read::GzDecoder::new(asset.bytes);
            let mut out = String::new();
            dec.read_to_string(&mut out).expect("valid gzip utf8");
            out
        } else {
            std::str::from_utf8(asset.bytes).expect("utf8").to_string()
        }
    }

    #[test]
    fn root_resolves_to_index_html() {
        let root = resolve_static_asset("/").expect("root index.html exists");
        assert_eq!(root.mime, "text/html; charset=utf-8");
        assert!(!root.bytes.is_empty());

        let empty = resolve_static_asset("").expect("empty path maps to index.html");
        assert_eq!(empty.mime, root.mime);
        assert_eq!(empty.bytes.len(), root.bytes.len());
    }

    #[test]
    fn backend_proxy_with_query_resolves_and_tests_are_excluded() {
        let proxy =
            resolve_static_asset("/js/backend_proxy.js?v=1.0.0").expect("backend_proxy.js bundled");
        assert_eq!(proxy.mime, "application/javascript; charset=utf-8");
        assert!(decode_asset(proxy).contains("createPostMessageBackendProxy"));

        assert!(
            resolve_static_asset("/js/backend_proxy_test.js").is_none(),
            "*_test.js must not be bundled into release binary"
        );
    }

    #[test]
    fn path_traversal_and_backslashes_are_rejected() {
        assert!(resolve_static_asset("/../Cargo.toml").is_none());
        assert!(resolve_static_asset("/js/../../Cargo.toml").is_none());
        assert!(resolve_static_asset(r"\js\app.js").is_none());
    }

    #[test]
    fn bundled_index_html_has_no_inline_scripts_and_resolves_boot_assets() {
        let html = decode_asset(resolve_static_asset("/index.html").expect("index.html bundled"));
        assert!(
            !html.contains("<script>"),
            "bundled index.html must not contain inline <script> blocks under strict CSP"
        );
        let head_js =
            resolve_static_asset("/__boot_head.js").expect("/__boot_head.js must be bundled");
        let head_src = decode_asset(head_js);
        assert!(head_src.contains("initUserCss"));
        assert!(head_src.contains("__earlyKeys"));

        let look_js =
            resolve_static_asset("/js/boot_look.js").expect("/js/boot_look.js must be bundled");
        assert!(decode_asset(look_js).contains("syki_look"));

        assert!(
            resolve_static_asset("/__boot_deferred.js").is_none(),
            "/__boot_deferred.js must not be bundled"
        );
        assert!(
            resolve_static_asset("/__boot_deferred.css").is_some(),
            "/__boot_deferred.css must remain bundled"
        );
    }

    #[test]
    fn boot_assets_are_one_shot_and_lazy_assets_are_never_cached() {
        let _guard = asset_cache_test_lock();
        clear_asset_cache();
        assert_eq!(asset_cache_len(), 0);

        prewarm_boot_assets_sync();
        let prewarmed_count = PREWARM_BOOT_PATHS
            .iter()
            .filter_map(|p| resolve_static_asset(p))
            .filter(|a| a.is_gzip)
            .count();
        assert!(
            prewarmed_count > 0,
            "at least one prewarmed boot asset must be gzipped"
        );
        assert_eq!(asset_cache_len(), prewarmed_count);

        // First read of each prewarmed boot asset consumes and evicts its cache entry (one-shot).
        let mut remaining = prewarmed_count;
        for path in PREWARM_BOOT_PATHS {
            let asset = resolve_static_asset(path).expect("boot asset bundled");
            let first = decode_asset_arc(asset);
            assert!(!first.is_empty());
            if asset.is_gzip {
                remaining -= 1;
                assert_eq!(asset_cache_len(), remaining);
            }
            // Subsequent read (reload/reattach) transparently decompresses without re-caching.
            let second = decode_asset_arc(asset);
            assert_eq!(*first, *second);
            assert_eq!(asset_cache_len(), remaining);
        }
        assert_eq!(asset_cache_len(), 0);

        // Lazy assets > 2 KB (including mermaid.min.js) must never be inserted into asset_cache.
        let lazy_asset = resolve_static_asset("/js/vendor/mermaid.min.js")
            .or_else(|| {
                EMBEDDED_ASSETS
                    .iter()
                    .find(|(k, _, is_gzip, bytes)| {
                        *is_gzip && bytes.len() > 2 * 1024 && !PREWARM_BOOT_PATHS.contains(k)
                    })
                    .map(|(_, mime, is_gzip, bytes)| EmbeddedAsset {
                        mime,
                        is_gzip: *is_gzip,
                        bytes,
                    })
            })
            .expect("at least one lazy gzipped asset > 2 KB must exist");
        assert!(lazy_asset.is_gzip && lazy_asset.bytes.len() > 2 * 1024);
        let decoded_lazy = decode_asset_arc(lazy_asset);
        assert!(!decoded_lazy.is_empty());
        assert_eq!(
            asset_cache_len(),
            0,
            "lazy assets must never be inserted into asset_cache"
        );

        // clear_asset_cache() (e.g. on uiReady / app_ready) clears any unconsumed boot entries.
        prewarm_boot_assets_sync();
        assert_eq!(asset_cache_len(), prewarmed_count);
        clear_asset_cache();
        assert_eq!(asset_cache_len(), 0);
    }
}
