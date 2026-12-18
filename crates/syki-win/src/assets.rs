//! In-memory frontend asset registry bundled at compile time (LZMA-compressed when smaller).

/// Static asset resolved from the virtual origin `https://app.syki.local/`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EmbeddedAsset {
    pub mime: &'static str,
    pub is_compressed: bool,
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
    let (_, mime, is_compressed, bytes) = EMBEDDED_ASSETS[idx];
    Some(EmbeddedAsset {
        mime,
        is_compressed,
        bytes,
    })
}

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

const PREWARM_BOOT_PATHS: [&str; 2] = ["/index.html", "/__boot_bundle.js"];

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

fn decompress_asset_arc(asset: EmbeddedAsset) -> std::sync::Arc<Vec<u8>> {
    use std::io::Read;
    use std::sync::Arc;
    if !asset.is_compressed {
        return Arc::new(asset.bytes.to_vec());
    }
    let Ok(mut dec) = lzma_rust2::LzmaReader::new_mem_limit(asset.bytes, u32::MAX, None) else {
        return Arc::new(asset.bytes.to_vec());
    };
    let mut out = Vec::with_capacity(asset.bytes.len().saturating_mul(4));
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
        CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
        guard.clear();
        guard.shrink_to_fit();
    } else {
        CACHE_EPOCH.fetch_add(1, Ordering::AcqRel);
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
    if !asset.is_compressed {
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

#[cfg(test)]
pub(crate) fn prewarm_boot_assets_sync() {
    let cache = asset_cache();
    for path in PREWARM_BOOT_PATHS {
        if let Some(asset) = resolve_static_asset(path) {
            if !asset.is_compressed {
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
        let cache = asset_cache();
        for path in PREWARM_BOOT_PATHS {
            if CACHE_EPOCH.load(Ordering::Acquire) != epoch {
                return;
            }
            if let Some(asset) = resolve_static_asset(path) {
                if !asset.is_compressed || asset.bytes.len() <= 2 * 1024 {
                    continue;
                }
                let cache_key = asset.bytes.as_ptr() as usize;
                let decoded = decompress_asset_arc(asset);
                if let Ok(mut guard) = cache.write() {
                    if CACHE_EPOCH.load(Ordering::Acquire) == epoch {
                        guard.insert(cache_key, decoded);
                    }
                }
            }
        }
        if CACHE_EPOCH.load(Ordering::Acquire) == epoch {
            WARMED_EPOCH.store(epoch, Ordering::Release);
        }
    }))
}

/// Pre-decompresses `/index.html` and `/__boot_bundle.js` on a background thread
/// so they are already in memory when WebView2 finishes initializing.
pub fn prewarm_boot_assets() {
    let _ = start_prewarm_boot_assets();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn decode_asset(asset: EmbeddedAsset) -> String {
        if asset.is_compressed {
            let mut dec = lzma_rust2::LzmaReader::new_mem_limit(asset.bytes, u32::MAX, None)
                .expect("valid lzma header");
            let mut out = String::new();
            dec.read_to_string(&mut out).expect("valid lzma utf8");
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
        let bundle = resolve_static_asset("/__boot_bundle.js?v=1.0.0")
            .expect("/__boot_bundle.js must be bundled");
        assert_eq!(bundle.mime, "application/javascript; charset=utf-8");
        assert!(decode_asset(bundle).contains("createPostMessageBackendProxy"));

        assert!(
            resolve_static_asset("/js/backend_proxy.js").is_none(),
            "inlined backend_proxy.js must not be duplicated as a standalone embedded asset"
        );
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
            resolve_static_asset("/js/backend_proxy.js").is_none(),
            "/js/backend_proxy.js must not be duplicated standalone (folded into /__boot_bundle.js)"
        );

        let deferred_js = resolve_static_asset("/__boot_deferred.js")
            .expect("/__boot_deferred.js must be bundled");
        let deferred_src = decode_asset(deferred_js);
        assert!(deferred_src.contains("TaskManager"));
        assert!(deferred_src.contains("NerveRouter"));
        assert!(deferred_src.contains("MenuA11y"));
        assert!(deferred_src.contains("A11y"));
        assert!(
            resolve_static_asset("/__boot_deferred.css").is_some(),
            "/__boot_deferred.css must remain bundled"
        );
        let ja_locale = resolve_static_asset("/js/i18n_ja.js")
            .expect("/js/i18n_ja.js must be bundled as a lazy locale asset");
        assert!(decode_asset(ja_locale).contains("プレビュー"));
    }

    #[test]
    fn bundled_index_html_requests_only_single_deferred_boot_bundle_script() {
        let html = decode_asset(resolve_static_asset("/index.html").expect("index.html bundled"));
        assert!(
            !html.contains("/__boot_head.js"),
            "bundled index.html must not block HTML parsing on synchronous /__boot_head.js: {html}"
        );
        assert!(
            !html.contains("/js/boot_look.js"),
            "bundled index.html must not block HTML parsing on synchronous /js/boot_look.js: {html}"
        );
        let script_tags: Vec<&str> = html
            .match_indices("<script")
            .map(|(i, _)| &html[i..])
            .collect();
        assert_eq!(
            script_tags.len(),
            1,
            "bundled index.html must emit exactly one <script> tag (/__boot_bundle.js), got {}",
            script_tags.len()
        );
        assert!(
            script_tags[0].starts_with("<script defer ")
                && script_tags[0].contains("/__boot_bundle.js?v="),
            "single boot script tag must be deferred /__boot_bundle.js: {}",
            &script_tags[0][..script_tags[0].len().min(120)]
        );

        let bundle = decode_asset(
            resolve_static_asset("/__boot_bundle.js").expect("/__boot_bundle.js must be bundled"),
        );
        assert!(
            bundle.contains("window.__bootDeferredURL=\"/__boot_deferred.js?v="),
            "bundle must expose window.__bootDeferredURL for deferred boot scripts"
        );
        assert!(
            bundle.contains("js_exec_start"),
            "bundle must include app.js entrypoint"
        );
        assert!(
            !bundle.contains("initUserCss")
                && !bundle.contains("__earlyKeyHookInstalled")
                && !bundle.contains("__sykiBootLookApplied"),
            "pre-paint hooks must run via WebView2 preload rather than deferred /__boot_bundle.js"
        );
        assert!(
            !bundle.contains("プレビュー"),
            "inactive ja locale dictionary must be excluded from /__boot_bundle.js"
        );
        assert!(
            bundle.len() <= 868_963,
            "critical /__boot_bundle.js must drop by at least 40% from 1,448,272-byte baseline (<= 868,963 bytes), got {} bytes",
            bundle.len()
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
            .filter(|a| a.is_compressed)
            .count();
        assert!(
            prewarmed_count > 0,
            "at least one prewarmed boot asset must be compressed"
        );
        assert_eq!(asset_cache_len(), prewarmed_count);

        // First read of each prewarmed boot asset consumes and evicts its cache entry (one-shot).
        let mut remaining = prewarmed_count;
        for path in PREWARM_BOOT_PATHS {
            let asset = resolve_static_asset(path).expect("boot asset bundled");
            let first = decode_asset_arc(asset);
            assert!(!first.is_empty());
            if asset.is_compressed {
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
        let lazy_asset = resolve_static_asset("/vendor/mermaid.min.js")
            .or_else(|| {
                EMBEDDED_ASSETS
                    .iter()
                    .find(|(k, _, is_compressed, bytes)| {
                        *is_compressed && bytes.len() > 2 * 1024 && !PREWARM_BOOT_PATHS.contains(k)
                    })
                    .map(|(_, mime, is_compressed, bytes)| EmbeddedAsset {
                        mime,
                        is_compressed: *is_compressed,
                        bytes,
                    })
            })
            .expect("at least one lazy compressed asset > 2 KB must exist");
        assert!(lazy_asset.is_compressed && lazy_asset.bytes.len() > 2 * 1024);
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

        let worker = resolve_static_asset("/js/plugin_worker.js")
            .expect("/js/plugin_worker.js must be bundled");
        assert_eq!(worker.mime, "application/javascript; charset=utf-8");
        assert!(!decode_asset(worker).is_empty());

        let codec = resolve_static_asset("/js/plugin_rpc_codec.js")
            .expect("/js/plugin_rpc_codec.js must be bundled");
        assert_eq!(codec.mime, "application/javascript; charset=utf-8");
        assert!(!decode_asset(codec).is_empty());
    }

    #[test]
    fn embedded_assets_match_manifest_and_exclude_orphans_and_non_runtime_files() {
        use std::collections::BTreeSet;

        assert!(
            resolve_static_asset("/js/speech_stream.js").is_none(),
            "orphaned speech_stream.js must not be bundled"
        );
        assert!(
            resolve_static_asset("/js/speech_stream_worklet.js").is_none(),
            "orphaned speech_stream_worklet.js must not be bundled"
        );
        assert!(
            resolve_static_asset("/asset_manifest.json").is_none(),
            "asset_manifest.json itself must not be bundled"
        );
        assert!(
            resolve_static_asset("/resources/syki/SKILL.md").is_none(),
            "non-runtime skill docs must not be bundled"
        );
        assert!(
            resolve_static_asset("/vendor/xterm/LICENSE").is_none(),
            "vendor LICENSE text must not be bundled"
        );

        let manifest_src = include_str!("../../../frontend/asset_manifest.json");
        let manifest: serde_json::Value =
            serde_json::from_str(manifest_src).expect("valid asset_manifest.json");
        assert_eq!(manifest["version"].as_u64(), Some(1));
        let manifest_assets = manifest["assets"]
            .as_array()
            .expect("manifest assets must be an array");
        assert!(
            !manifest_assets.is_empty(),
            "manifest assets must not be empty"
        );

        let mut expected: BTreeSet<String> = [
            "/index.html",
            "/__boot_head.js",
            "/__boot_bundle.js",
            "/__boot_deferred.js",
            "/__boot_deferred.css",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        for item in manifest_assets {
            let rel = item.as_str().expect("manifest asset entry must be string");
            let url = format!("/{rel}");
            assert!(
                resolve_static_asset(&url).is_some(),
                "manifest asset {url} must resolve via resolve_static_asset"
            );
            expected.insert(url);
        }

        let actual: BTreeSet<String> = EMBEDDED_ASSETS
            .iter()
            .map(|(url, _, _, _)| (*url).to_string())
            .collect();
        assert_eq!(
            actual, expected,
            "EMBEDDED_ASSETS must contain exactly the boot bundles and manifest-declared assets"
        );
    }

    #[test]
    fn prewarm_boot_assets_repopulates_cache_after_clear_and_deduplicates_workers() {
        let _lock = asset_cache_test_lock();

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
            for path in PREWARM_BOOT_PATHS {
                let asset = resolve_static_asset(path).expect("boot asset must exist");
                if asset.is_compressed && asset.bytes.len() > 2 * 1024 {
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
            "at least one compressed boot asset > 2 KiB should be cached"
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
