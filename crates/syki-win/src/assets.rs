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

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

const BOOT_PREWARM_PATHS: [&str; 4] = [
    "/index.html",
    "/__boot_head.js",
    "/js/boot_look.js",
    "/__boot_bundle.js",
];

static CACHE_EPOCH: AtomicU64 = AtomicU64::new(1);
static WARMED_EPOCH: AtomicU64 = AtomicU64::new(0);
static PREWARM_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct PrewarmInFlightGuard;

impl Drop for PrewarmInFlightGuard {
    fn drop(&mut self) {
        PREWARM_IN_FLIGHT.store(false, Ordering::Release);
    }
}

fn asset_cache(
) -> &'static std::sync::RwLock<std::collections::HashMap<usize, std::sync::Arc<Vec<u8>>>> {
    use std::collections::HashMap;
    use std::sync::{Arc, OnceLock, RwLock};
    static CACHE: OnceLock<RwLock<HashMap<usize, Arc<Vec<u8>>>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Clears cached decompressed boot assets when WebView2 detaches to reclaim working set.
pub fn clear_asset_cache() {
    if let Ok(mut guard) = asset_cache().write() {
        CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
        guard.clear();
        guard.shrink_to_fit();
    } else {
        CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
    }
}

/// Returns the uncompressed bytes of an [`EmbeddedAsset`] (decompressing gzip on the fly
/// and caching large boot assets in memory as `Arc<Vec<u8>>`).
pub fn decode_asset_arc(asset: EmbeddedAsset) -> std::sync::Arc<Vec<u8>> {
    use std::io::Read;
    use std::sync::Arc;
    if !asset.is_gzip {
        return Arc::new(asset.bytes.to_vec());
    }

    let cache_key = asset.bytes.as_ptr() as usize;
    let cache = asset_cache();
    if let Ok(guard) = cache.read() {
        if let Some(hit) = guard.get(&cache_key) {
            return Arc::clone(hit);
        }
    }

    let epoch = CACHE_EPOCH.load(Ordering::Acquire);
    let mut dec = flate2::read::GzDecoder::new(asset.bytes);
    let mut out = Vec::with_capacity(asset.bytes.len().saturating_mul(3));
    if dec.read_to_end(&mut out).is_ok() {
        let arc = Arc::new(out);
        if asset.bytes.len() > 2 * 1024 {
            if let Ok(mut guard) = cache.write() {
                if CACHE_EPOCH.load(Ordering::Acquire) == epoch {
                    guard.insert(cache_key, Arc::clone(&arc));
                }
            }
        }
        arc
    } else {
        Arc::new(asset.bytes.to_vec())
    }
}

#[cfg(test)]
pub(crate) fn decode_asset_bytes(asset: EmbeddedAsset) -> Vec<u8> {
    (*decode_asset_arc(asset)).clone()
}

fn start_prewarm_boot_assets() -> Option<std::thread::JoinHandle<()>> {
    let epoch = CACHE_EPOCH.load(Ordering::Acquire);
    if WARMED_EPOCH.load(Ordering::Acquire) == epoch {
        return None;
    }
    if PREWARM_IN_FLIGHT
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return None;
    }
    let epoch = CACHE_EPOCH.load(Ordering::Acquire);
    if WARMED_EPOCH.load(Ordering::Acquire) == epoch {
        PREWARM_IN_FLIGHT.store(false, Ordering::Release);
        return None;
    }
    Some(std::thread::spawn(move || {
        let _guard = PrewarmInFlightGuard;
        for path in BOOT_PREWARM_PATHS {
            if CACHE_EPOCH.load(Ordering::Acquire) != epoch {
                return;
            }
            if let Some(asset) = resolve_static_asset(path) {
                let _ = decode_asset_arc(asset);
            }
        }
        if CACHE_EPOCH.load(Ordering::Acquire) == epoch {
            WARMED_EPOCH.store(epoch, Ordering::Release);
        }
    }))
}

/// Pre-decompresses `/index.html`, `/__boot_head.js`, `/js/boot_look.js`,
/// and `/__boot_bundle.js` on a background thread so they are already in memory when WebView2
/// finishes initializing.
pub fn prewarm_boot_assets() {
    let _ = start_prewarm_boot_assets();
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
    fn app_png_is_compact_88x88_png() {
        let asset = resolve_static_asset("/app.png").expect("/app.png must be bundled");
        assert_eq!(asset.mime, "image/png");
        let bytes = decode_asset_bytes(asset);
        assert!(
            bytes.len() < 10 * 1024,
            "/app.png should be compact (< 10 KB), got {} bytes",
            bytes.len()
        );
        assert!(
            bytes.len() >= 24 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" && &bytes[12..16] == b"IHDR",
            "/app.png must be a valid PNG with IHDR chunk"
        );
        let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        assert_eq!(
            (width, height),
            (88, 88),
            "/app.png must be 88x88 (2x HiDPI)"
        );
    }

    #[test]
    fn standalone_js_assets_are_minified_and_vendor_bundles_preserved() {
        let about = resolve_static_asset("/js/about_dialog.js")
            .expect("/js/about_dialog.js must be bundled");
        assert_eq!(about.mime, "application/javascript; charset=utf-8");
        let about_src = decode_asset(about);
        assert!(about_src.contains("about-hero"));
        assert!(
            !about_src.lines().any(|line| line.starts_with("//")),
            "standalone JS assets should have comment lines stripped by minify_js_safe"
        );

        let katex = resolve_static_asset("/vendor/katex.min.js")
            .expect("/vendor/katex.min.js must be bundled");
        assert_eq!(katex.mime, "application/javascript; charset=utf-8");
        assert!(!decode_asset(katex).is_empty());

        let xterm = resolve_static_asset("/vendor/xterm/xterm.js")
            .expect("/vendor/xterm/xterm.js must be bundled");
        assert_eq!(xterm.mime, "application/javascript; charset=utf-8");
        assert!(!decode_asset(xterm).is_empty());
    }

    #[test]
    fn prewarm_boot_assets_repopulates_cache_after_clear_and_deduplicates_workers() {
        use std::sync::Mutex;
        static TEST_LOCK: Mutex<()> = Mutex::new(());
        let _lock = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        clear_asset_cache();
        assert!(asset_cache().read().expect("cache read").is_empty());

        // While a prewarm worker is already marked in-flight, a concurrent call must not spawn another.
        {
            assert!(!PREWARM_IN_FLIGHT.swap(true, Ordering::AcqRel));
            let _in_flight = PrewarmInFlightGuard;
            assert!(
                start_prewarm_boot_assets().is_none(),
                "in-flight guard must block duplicate concurrent prewarm workers"
            );
        }

        // First prewarm after clear spawns a worker and repopulates cacheable boot assets.
        let handle = start_prewarm_boot_assets().expect("prewarm should spawn after clear");
        assert!(
            start_prewarm_boot_assets().is_none(),
            "back-to-back prewarm must not spawn a duplicate worker for the same epoch"
        );
        handle.join().expect("prewarm worker should finish cleanly");

        let mut cacheable_count = 0usize;
        {
            let guard = asset_cache().read().expect("cache read");
            for path in BOOT_PREWARM_PATHS {
                let asset = resolve_static_asset(path).expect("boot asset must exist");
                if asset.is_gzip && asset.bytes.len() > 2 * 1024 {
                    cacheable_count += 1;
                    let key = asset.bytes.as_ptr() as usize;
                    assert!(
                        guard.contains_key(&key),
                        "expected {path} to be populated in asset_cache after prewarm"
                    );
                }
            }
        }
        assert!(
            cacheable_count > 0,
            "at least one gzipped boot asset > 2 KiB should be cached"
        );

        // Already-warm epoch must not spawn redundant work.
        assert!(
            start_prewarm_boot_assets().is_none(),
            "warm epoch must not spawn a redundant prewarm worker"
        );

        // Clearing the cache on detach bumps the epoch and allows the next reattach to prewarm again.
        clear_asset_cache();
        assert!(asset_cache().read().expect("cache read").is_empty());
        let handle2 =
            start_prewarm_boot_assets().expect("prewarm should run again after clear_asset_cache");
        handle2.join().expect("second prewarm worker should finish");
        assert!(
            !asset_cache().read().expect("cache read").is_empty(),
            "asset_cache should be repopulated after second prewarm"
        );
    }
}
