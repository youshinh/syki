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

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

const PREWARM_BOOT_PATHS: [&str; 2] = ["/index.html", "/__boot_bundle.js"];
const MAX_LZMA_PREALLOC_BYTES: usize = 32 * 1024 * 1024;

static CACHE_EPOCH: AtomicU64 = AtomicU64::new(1);
static WARMED_EPOCH: AtomicU64 = AtomicU64::new(0);
static PREWARM_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct PrewarmInFlightGuard;

impl Drop for PrewarmInFlightGuard {
    fn drop(&mut self) {
        PREWARM_IN_FLIGHT.store(false, Ordering::Release);
    }
}

struct InFlightDecode {
    waiters: usize,
    done: bool,
    result: Option<Arc<Vec<u8>>>,
}

struct AssetCacheState {
    epoch: u64,
    cache: HashMap<usize, Arc<Vec<u8>>>,
    in_flight: HashMap<(usize, u64), InFlightDecode>,
}

struct AssetCacheSync {
    state: Mutex<AssetCacheState>,
    cvar: Condvar,
}

fn asset_cache_sync() -> &'static AssetCacheSync {
    static SYNC: OnceLock<AssetCacheSync> = OnceLock::new();
    SYNC.get_or_init(|| AssetCacheSync {
        state: Mutex::new(AssetCacheState {
            epoch: CACHE_EPOCH.load(Ordering::Acquire),
            cache: HashMap::new(),
            in_flight: HashMap::new(),
        }),
        cvar: Condvar::new(),
    })
}

/// Serializes LZMA decompression across prewarm, preload hooks, and UI-thread requests
/// so concurrent decodes never allocate overlapping LZMA dictionaries at the same time.
fn lzma_decode_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[cfg(test)]
static DECOMPRESS_CALL_COUNT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[cfg(test)]
type PrewarmBeforeDecodeHook = Box<dyn Fn(usize) + Send + Sync>;

#[cfg(test)]
fn prewarm_before_decode_hook() -> &'static Mutex<Option<PrewarmBeforeDecodeHook>> {
    static HOOK: OnceLock<Mutex<Option<PrewarmBeforeDecodeHook>>> = OnceLock::new();
    HOOK.get_or_init(|| Mutex::new(None))
}

#[cfg(test)]
fn run_prewarm_before_decode_hook(cache_key: usize) {
    let hook = prewarm_before_decode_hook()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(f) = hook.as_ref() {
        f(cache_key);
    }
}

/// Reads the uncompressed size stored in bytes 5..13 of a 13-byte `.lzma` header.
/// Returns `None` if the header is truncated or uses the `u64::MAX` unknown-size sentinel.
fn lzma_header_uncompressed_len(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 13 {
        return None;
    }
    let raw: [u8; 8] = bytes[5..13].try_into().ok()?;
    let len = u64::from_le_bytes(raw);
    if len == u64::MAX {
        return None;
    }
    usize::try_from(len).ok()
}

#[cfg(test)]
fn lzma_header_dict_size(bytes: &[u8]) -> Option<u32> {
    if bytes.len() < 13 {
        return None;
    }
    let raw: [u8; 4] = bytes[1..5].try_into().ok()?;
    Some(u32::from_le_bytes(raw))
}

fn decompress_asset_arc(asset: EmbeddedAsset) -> Arc<Vec<u8>> {
    use std::io::Read;
    if !asset.is_compressed {
        return Arc::new(asset.bytes.to_vec());
    }
    #[cfg(test)]
    DECOMPRESS_CALL_COUNT.fetch_add(1, Ordering::Relaxed);

    let _decode_guard = lzma_decode_lock().lock().unwrap_or_else(|e| e.into_inner());

    let Ok(mut dec) = lzma_rust2::LzmaReader::new_mem_limit(asset.bytes, u32::MAX, None) else {
        return Arc::new(asset.bytes.to_vec());
    };

    if let Some(exact_len) =
        lzma_header_uncompressed_len(asset.bytes).filter(|&len| len <= MAX_LZMA_PREALLOC_BYTES)
    {
        let mut out = vec![0u8; exact_len];
        if dec.read_exact(&mut out).is_ok() {
            return Arc::new(out);
        }
        return Arc::new(asset.bytes.to_vec());
    }

    let capacity = asset
        .bytes
        .len()
        .saturating_mul(4)
        .min(MAX_LZMA_PREALLOC_BYTES);
    let mut out = Vec::with_capacity(capacity);
    if dec.read_to_end(&mut out).is_ok() {
        Arc::new(out)
    } else {
        Arc::new(asset.bytes.to_vec())
    }
}

struct InFlightDecodeGuard {
    cache_key: usize,
    epoch: u64,
    finished: bool,
}

impl InFlightDecodeGuard {
    fn complete(mut self, decoded: Arc<Vec<u8>>) {
        self.finished = true;
        let sync = asset_cache_sync();
        let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
        let same_epoch = state.epoch == self.epoch;
        let mut handed_to_waiters = false;
        let mut remove_entry = false;
        if let Some(entry) = state.in_flight.get_mut(&(self.cache_key, self.epoch)) {
            entry.done = true;
            if same_epoch && entry.waiters > 0 {
                entry.result = Some(Arc::clone(&decoded));
                handed_to_waiters = true;
            } else if entry.waiters == 0 {
                remove_entry = true;
            }
        }
        if remove_entry {
            state.in_flight.remove(&(self.cache_key, self.epoch));
            if state.in_flight.is_empty() {
                state.in_flight.shrink_to_fit();
            }
        }
        if same_epoch && !handed_to_waiters {
            state.cache.insert(self.cache_key, decoded);
        }
        sync.cvar.notify_all();
    }
}

impl Drop for InFlightDecodeGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let sync = asset_cache_sync();
        let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut remove_entry = false;
        if let Some(entry) = state.in_flight.get_mut(&(self.cache_key, self.epoch)) {
            entry.done = true;
            if entry.waiters == 0 {
                remove_entry = true;
            }
        }
        if remove_entry {
            state.in_flight.remove(&(self.cache_key, self.epoch));
            if state.in_flight.is_empty() {
                state.in_flight.shrink_to_fit();
            }
        }
        sync.cvar.notify_all();
    }
}

/// Clears any remaining prewarmed boot assets from memory (called on `uiReady` / `app_ready`
/// and when WebView2 detaches to reclaim working set).
pub fn clear_asset_cache() {
    let sync = asset_cache_sync();
    let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
    state.epoch = state.epoch.saturating_add(1);
    CACHE_EPOCH.store(state.epoch, Ordering::Release);
    state.cache.clear();
    state.cache.shrink_to_fit();
    sync.cvar.notify_all();
}

/// Attempts to consume a prewarmed decoded asset from `asset_cache` without blocking.
///
/// Returns `Some` only when `asset_cache` already holds the decoded entry, evicting it
/// in one shot. Returns `None` immediately for uncompressed assets, cache misses, or
/// entries whose prewarm decode is still in flight, without waiting on `sync.cvar` or
/// `lzma_decode_lock()`.
pub fn try_take_cached_asset(asset: EmbeddedAsset) -> Option<Arc<Vec<u8>>> {
    if !asset.is_compressed {
        return None;
    }

    let cache_key = asset.bytes.as_ptr() as usize;
    let sync = asset_cache_sync();
    let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
    let hit = state.cache.remove(&cache_key);
    if hit.is_some() && state.cache.is_empty() {
        state.cache.shrink_to_fit();
    }
    hit
}

/// Returns the uncompressed bytes of an [`EmbeddedAsset`].
///
/// Prewarmed boot assets are served once from `asset_cache` and immediately removed
/// (one-shot) so startup buffers are not pinned in heap. If a prewarm worker is
/// currently decoding the same asset for the active epoch, this waits for that
/// in-flight decode instead of launching a duplicate synchronous decode. Lazy assets
/// (such as `mermaid.min.js`) and reload/reattach cache misses are decompressed on
/// demand without being inserted into `asset_cache`.
pub fn decode_asset_arc(asset: EmbeddedAsset) -> Arc<Vec<u8>> {
    if !asset.is_compressed {
        return Arc::new(asset.bytes.to_vec());
    }

    let cache_key = asset.bytes.as_ptr() as usize;
    let sync = asset_cache_sync();
    {
        let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = state.cache.remove(&cache_key) {
            if state.cache.is_empty() {
                state.cache.shrink_to_fit();
            }
            return hit;
        }

        let wait_epoch = state.epoch;
        if let Some(entry) = state.in_flight.get_mut(&(cache_key, wait_epoch)) {
            if !entry.done {
                entry.waiters += 1;
                state = sync
                    .cvar
                    .wait_while(state, |st| {
                        st.epoch == wait_epoch
                            && st
                                .in_flight
                                .get(&(cache_key, wait_epoch))
                                .is_some_and(|e| !e.done)
                    })
                    .unwrap_or_else(|e| e.into_inner());

                let mut handed_off = None;
                let mut remove_entry = false;
                if let Some(entry) = state.in_flight.get_mut(&(cache_key, wait_epoch)) {
                    entry.waiters = entry.waiters.saturating_sub(1);
                    handed_off = entry.result.clone();
                    if entry.done && entry.waiters == 0 {
                        remove_entry = true;
                    }
                }
                if remove_entry {
                    state.in_flight.remove(&(cache_key, wait_epoch));
                    if state.in_flight.is_empty() {
                        state.in_flight.shrink_to_fit();
                    }
                }
                if let Some(bytes) = handed_off {
                    return bytes;
                }
            }
        }
    }

    decompress_asset_arc(asset)
}

/// Decodes and concatenates UTF-8 embedded scripts using the shared coordinated asset decoder
/// so preload hooks and boot prewarm never overlap LZMA dictionary allocations.
pub fn decode_coordinated_utf8_assets(paths: &[&str]) -> String {
    let mut out = String::with_capacity(4096);
    for path in paths {
        if let Some(asset) = resolve_static_asset(path) {
            let decoded_owned;
            let bytes: &[u8] = if !asset.is_compressed {
                asset.bytes
            } else {
                decoded_owned = decode_asset_arc(asset);
                &decoded_owned
            };
            if let Ok(src) = std::str::from_utf8(bytes) {
                let trimmed = src.trim();
                if !trimmed.is_empty() {
                    out.push_str(trimmed);
                    out.push_str(";\n");
                }
            }
        }
    }
    out
}

#[cfg(test)]
pub(crate) fn decode_asset_bytes(asset: EmbeddedAsset) -> Vec<u8> {
    (*decode_asset_arc(asset)).clone()
}

#[cfg(test)]
pub(crate) fn asset_cache_len() -> usize {
    asset_cache_sync()
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cache
        .len()
}

#[cfg(test)]
pub(crate) fn asset_cache_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
pub(crate) fn lock_lzma_decode_for_test() -> std::sync::MutexGuard<'static, ()> {
    lzma_decode_lock().lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
pub(crate) fn prewarm_boot_assets_sync() {
    let sync = asset_cache_sync();
    for path in PREWARM_BOOT_PATHS {
        if let Some(asset) = resolve_static_asset(path) {
            if !asset.is_compressed {
                continue;
            }
            let cache_key = asset.bytes.as_ptr() as usize;
            let decoded = decompress_asset_arc(asset);
            let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
            state.cache.insert(cache_key, decoded);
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
        let sync = asset_cache_sync();
        for path in PREWARM_BOOT_PATHS {
            if CACHE_EPOCH.load(Ordering::Acquire) != epoch {
                return;
            }
            if let Some(asset) = resolve_static_asset(path) {
                if !asset.is_compressed || asset.bytes.len() <= 2 * 1024 {
                    continue;
                }
                let cache_key = asset.bytes.as_ptr() as usize;
                let registered = {
                    let mut state = sync.state.lock().unwrap_or_else(|e| e.into_inner());
                    if state.epoch != epoch {
                        return;
                    }
                    if state.cache.contains_key(&cache_key)
                        || state.in_flight.contains_key(&(cache_key, epoch))
                    {
                        false
                    } else {
                        state.in_flight.insert(
                            (cache_key, epoch),
                            InFlightDecode {
                                waiters: 0,
                                done: false,
                                result: None,
                            },
                        );
                        true
                    }
                };
                if !registered {
                    continue;
                }
                let in_flight_guard = InFlightDecodeGuard {
                    cache_key,
                    epoch,
                    finished: false,
                };
                #[cfg(test)]
                run_prewarm_before_decode_hook(cache_key);
                let decoded = decompress_asset_arc(asset);
                in_flight_guard.complete(decoded);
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
        let deferred_css = resolve_static_asset("/__boot_deferred.css")
            .expect("/__boot_deferred.css must remain bundled");
        let deferred_css_src = decode_asset(deferred_css);
        for selector in [
            ".markdown-body",
            ".plugin-status-pill",
            ".find-replace-bar",
            ".inline-prompt-bar",
            ".quick-pick-modal",
            ".scraps-search-dialog",
            ".running-tasks-panel",
            ".cfg-consent-row",
            "body[data-view=\"agent\"]",
        ] {
            assert!(
                deferred_css_src.contains(selector),
                "/__boot_deferred.css must contain deferred feature selector {selector}"
            );
        }
        assert!(
            html.contains("<style id=\"syki-boot-css\">")
                && html.contains("<style id=\"syki-chrome-css\" media=\"screen\">"),
            "bundled index.html must separate #syki-boot-css and #syki-chrome-css for deferred CSS cascade order"
        );
        let inline_css_bytes: usize = html
            .split("<style")
            .skip(1)
            .filter_map(|chunk| {
                let start = chunk.find('>')? + 1;
                let end = chunk[start..].find("</style>")?;
                Some(end)
            })
            .sum();
        assert!(
            inline_css_bytes > 0 && inline_css_bytes < 100_000,
            "inline CSS inside bundled /index.html must stay under 100,000 bytes (193,339-byte baseline), got {inline_css_bytes} bytes"
        );
        assert!(
            html.len() < 120_000,
            "bundled /index.html must stay under 120,000 bytes (211,839-byte baseline), got {} bytes",
            html.len()
        );
        assert!(
            deferred_src.contains("NoteHash"),
            "/__boot_deferred.js must contain note_hash.js"
        );
        assert!(
            deferred_src.contains("SykiRpcBridge"),
            "/__boot_deferred.js must contain rpc_bridge.js"
        );
        assert!(
            deferred_src.contains("__sykiDeferredHost"),
            "/__boot_deferred.js must register extracted non-boot modules on __sykiDeferredHost"
        );
        assert!(
            resolve_static_asset("/js/note_hash.js").is_none()
                && resolve_static_asset("/js/rpc_bridge.js").is_none(),
            "/js/note_hash.js and /js/rpc_bridge.js must not be duplicated standalone (folded into /__boot_deferred.js)"
        );
        assert!(
            resolve_static_asset("/js/deferred_rpc.js").is_none()
                && resolve_static_asset("/js/deferred_llm_bars.js").is_none()
                && resolve_static_asset("/js/deferred_settings_help.js").is_none()
                && resolve_static_asset("/js/deferred_quick_pick.js").is_none()
                && resolve_static_asset("/js/deferred_preview.js").is_none(),
            "deferred non-boot scripts must be folded into /__boot_deferred.js, not duplicated standalone"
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
            bundle.len() <= 718_963,
            "critical /__boot_bundle.js must stay within the 718,963-byte budget (150 KB headroom below the 868,963-byte ADR-0004 target), got {} bytes",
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
        assert_eq!(asset_cache_len(), 0);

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
            let guard = asset_cache_sync()
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for path in PREWARM_BOOT_PATHS {
                let asset = resolve_static_asset(path).expect("boot asset must exist");
                if asset.is_compressed && asset.bytes.len() > 2 * 1024 {
                    cacheable_count += 1;
                    let key = asset.bytes.as_ptr() as usize;
                    assert!(
                        guard.cache.contains_key(&key),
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
        assert_eq!(asset_cache_len(), 0);
        let handle2 =
            start_prewarm_boot_assets().expect("prewarm should run again after clear_asset_cache");
        handle2.join().expect("second prewarm worker should finish");
        assert!(
            asset_cache_len() > 0,
            "asset_cache should be repopulated after second prewarm"
        );
    }

    #[test]
    fn embedded_assets_clamp_lzma_dict_size_to_next_power_of_two() {
        const MIN_DICT: u32 = 4 * 1024;
        const MAX_DICT: u32 = 8 * 1024 * 1024;

        let mut compressed_count = 0usize;
        for (url, _, is_compressed, bytes) in EMBEDDED_ASSETS {
            if !*is_compressed {
                continue;
            }
            compressed_count += 1;
            let dict_size = lzma_header_dict_size(bytes)
                .unwrap_or_else(|| panic!("{url}: missing 13-byte LZMA header"));
            let uncomp_len = lzma_header_uncompressed_len(bytes)
                .unwrap_or_else(|| panic!("{url}: missing exact uncompressed length in header"));
            let expected_dict = (uncomp_len.clamp(MIN_DICT as usize, MAX_DICT as usize) as u32)
                .next_power_of_two()
                .clamp(MIN_DICT, MAX_DICT);
            assert!(
                dict_size.is_power_of_two(),
                "{url}: dict_size {dict_size} must be a power of two"
            );
            assert!(
                (MIN_DICT..=MAX_DICT).contains(&dict_size),
                "{url}: dict_size {dict_size} out of [{MIN_DICT}, {MAX_DICT}]"
            );
            assert!(
                dict_size <= expected_dict,
                "{url}: dict_size {dict_size} exceeds clamped next power of two {expected_dict} for {uncomp_len} uncompressed bytes"
            );
            assert_eq!(
                dict_size, expected_dict,
                "{url}: dict_size should match exact clamped power-of-two dictionary"
            );
        }
        assert!(
            compressed_count > 0,
            "at least one embedded asset must be LZMA-compressed"
        );
    }

    #[test]
    fn decompress_asset_arc_preallocates_exact_uncompressed_capacity() {
        let mut checked = 0usize;
        for path in [
            "/index.html",
            "/__boot_bundle.js",
            "/__boot_head.js",
            "/vendor/mermaid.min.js",
        ] {
            let Some(asset) = resolve_static_asset(path) else {
                continue;
            };
            if !asset.is_compressed {
                continue;
            }
            let expected_len = lzma_header_uncompressed_len(asset.bytes)
                .unwrap_or_else(|| panic!("{path}: expected exact uncompressed length in header"));
            let decoded = decompress_asset_arc(asset);
            assert_eq!(
                decoded.len(),
                expected_len,
                "{path}: decoded length must match LZMA header"
            );
            assert_eq!(
                decoded.capacity(),
                expected_len,
                "{path}: output Vec must be pre-allocated to exact uncompressed size without resizing"
            );
            checked += 1;
        }
        assert!(checked >= 2, "expected multiple compressed assets checked");
    }

    struct HookResetGuard;
    impl Drop for HookResetGuard {
        fn drop(&mut self) {
            *prewarm_before_decode_hook()
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = None;
        }
    }

    struct PrewarmBarrier {
        entered: Arc<(Mutex<bool>, Condvar)>,
        release: Arc<(Mutex<bool>, Condvar)>,
    }

    impl PrewarmBarrier {
        fn install(target_key: usize, panic_on_release: bool) -> Self {
            let entered = Arc::new((Mutex::new(false), Condvar::new()));
            let release = Arc::new((Mutex::new(false), Condvar::new()));
            let entered_clone = Arc::clone(&entered);
            let release_clone = Arc::clone(&release);

            *prewarm_before_decode_hook()
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some(Box::new(move |key| {
                if key == target_key {
                    {
                        let mut flag = entered_clone.0.lock().unwrap();
                        *flag = true;
                        entered_clone.1.notify_all();
                    }
                    let mut rel = release_clone.0.lock().unwrap();
                    while !*rel {
                        rel = release_clone.1.wait(rel).unwrap();
                    }
                    if panic_on_release {
                        panic!("simulated prewarm worker panic");
                    }
                }
            }));

            Self { entered, release }
        }

        fn wait_entered(&self) {
            let mut flag = self.entered.0.lock().unwrap();
            while !*flag {
                flag = self.entered.1.wait(flag).unwrap();
            }
        }

        fn release(&self) {
            let mut rel = self.release.0.lock().unwrap();
            *rel = true;
            self.release.1.notify_all();
        }
    }

    fn wait_for_in_flight_waiter(target_key: usize) {
        loop {
            let waiters = {
                let st = asset_cache_sync()
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let epoch = st.epoch;
                st.in_flight
                    .get(&(target_key, epoch))
                    .map(|e| e.waiters)
                    .unwrap_or(0)
            };
            if waiters >= 1 {
                break;
            }
            std::thread::yield_now();
        }
    }

    #[test]
    fn decode_asset_arc_waits_for_in_flight_prewarm_without_duplicate_decode() {
        let _lock = asset_cache_test_lock();
        let _hook_reset = HookResetGuard;
        clear_asset_cache();

        let target = resolve_static_asset("/index.html").expect("/index.html must be bundled");
        assert!(
            target.is_compressed && target.bytes.len() > 2 * 1024,
            "/index.html must be a prewarmed compressed boot asset"
        );
        let target_key = target.bytes.as_ptr() as usize;
        let expected_bytes = decompress_asset_arc(target);
        let barrier = PrewarmBarrier::install(target_key, false);

        let before_calls = DECOMPRESS_CALL_COUNT.load(Ordering::Relaxed);
        let prewarm_handle = start_prewarm_boot_assets().expect("prewarm should start");

        // Wait until prewarm has registered `/index.html` as in-flight.
        barrier.wait_entered();

        // Start a UI-thread-like caller while prewarm is actively decoding `/index.html`.
        let caller = std::thread::spawn(move || decode_asset_arc(target));

        // Wait until the caller has registered itself as a waiter on the in-flight decode.
        wait_for_in_flight_waiter(target_key);

        // Release prewarm so it performs the single decode and hands off to the waiting caller.
        barrier.release();

        let got = caller.join().expect("caller should finish cleanly");
        prewarm_handle
            .join()
            .expect("prewarm worker should finish cleanly");

        assert_eq!(*got, *expected_bytes);

        let expected_prewarm_decodes = PREWARM_BOOT_PATHS
            .iter()
            .filter_map(|p| resolve_static_asset(p))
            .filter(|a| a.is_compressed && a.bytes.len() > 2 * 1024)
            .count();
        let after_calls = DECOMPRESS_CALL_COUNT.load(Ordering::Relaxed);
        assert_eq!(
            after_calls - before_calls,
            expected_prewarm_decodes,
            "decode_asset_arc must reuse in-flight prewarm decode without invoking decompress_asset_arc a second time"
        );

        // Consumed `/index.html` must not remain pinned in asset_cache (one-shot).
        {
            let st = asset_cache_sync()
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            assert!(
                !st.cache.contains_key(&target_key),
                "in-flight handoff must preserve one-shot eviction for /index.html"
            );
            assert!(
                st.in_flight.is_empty(),
                "in_flight map must be empty after prewarm and caller complete"
            );
        }

        // Consume any remaining prewarmed boot asset and confirm cache is empty.
        clear_asset_cache();
        assert_eq!(asset_cache_len(), 0);
    }

    #[test]
    fn clear_asset_cache_releases_waiting_callers_and_leaves_cache_empty() {
        let _lock = asset_cache_test_lock();
        let _hook_reset = HookResetGuard;
        clear_asset_cache();

        let target = resolve_static_asset("/index.html").expect("/index.html must be bundled");
        let target_key = target.bytes.as_ptr() as usize;
        let expected_bytes = decompress_asset_arc(target);
        let barrier = PrewarmBarrier::install(target_key, false);

        let prewarm_handle = start_prewarm_boot_assets().expect("prewarm should start");
        barrier.wait_entered();

        let caller = std::thread::spawn(move || decode_asset_arc(target));
        wait_for_in_flight_waiter(target_key);

        // Bumping epoch via clear_asset_cache must unblock the waiting caller immediately
        // even while the stale prewarm worker is still paused.
        clear_asset_cache();

        let got = caller
            .join()
            .expect("waiting caller must unblock cleanly after clear_asset_cache");
        assert_eq!(*got, *expected_bytes);

        // Now release the stale prewarm worker and verify it does not repopulate asset_cache.
        barrier.release();
        prewarm_handle
            .join()
            .expect("stale prewarm worker should exit cleanly");

        assert_eq!(
            asset_cache_len(),
            0,
            "stale prewarm must not repopulate asset_cache after clear_asset_cache"
        );
        let in_flight_len = asset_cache_sync()
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .in_flight
            .len();
        assert_eq!(
            in_flight_len, 0,
            "in_flight map must be empty after stale prewarm exits"
        );
    }

    #[test]
    fn prewarm_worker_panic_releases_waiting_callers_without_deadlock() {
        let _lock = asset_cache_test_lock();
        let _hook_reset = HookResetGuard;
        clear_asset_cache();

        let target = resolve_static_asset("/index.html").expect("/index.html must be bundled");
        let target_key = target.bytes.as_ptr() as usize;
        let expected_bytes = decompress_asset_arc(target);
        let barrier = PrewarmBarrier::install(target_key, true);

        let prewarm_handle = start_prewarm_boot_assets().expect("prewarm should start");
        barrier.wait_entered();

        let caller = std::thread::spawn(move || decode_asset_arc(target));
        wait_for_in_flight_waiter(target_key);

        barrier.release();

        assert!(
            prewarm_handle.join().is_err(),
            "simulated panic should unwind prewarm worker"
        );
        let got = caller
            .join()
            .expect("waiting caller must recover via synchronous fallback on worker panic");
        assert_eq!(*got, *expected_bytes);
        assert!(
            !PREWARM_IN_FLIGHT.load(Ordering::Acquire),
            "PREWARM_IN_FLIGHT must be cleared by guard on panic"
        );
        assert_eq!(asset_cache_len(), 0);
    }

    #[test]
    fn try_take_cached_asset_consumes_warm_entry_once_and_skips_uncompressed() {
        let _lock = asset_cache_test_lock();
        clear_asset_cache();

        let target = resolve_static_asset("/index.html").expect("/index.html must be bundled");
        assert!(target.is_compressed, "/index.html must be compressed");

        // Cold cache returns None immediately.
        assert!(try_take_cached_asset(target).is_none());

        // Warm cache returns Some once and evicts the entry one-shot.
        prewarm_boot_assets_sync();
        let before_len = asset_cache_len();
        assert!(before_len > 0);

        let expected = decompress_asset_arc(target);
        let first = try_take_cached_asset(target).expect("warm entry must be returned");
        assert_eq!(*first, *expected);
        assert_eq!(asset_cache_len(), before_len - 1);

        // Second call is a miss without re-decoding.
        assert!(try_take_cached_asset(target).is_none());

        // Uncompressed assets always return None without touching cache.
        let uncompressed = EmbeddedAsset {
            mime: "text/plain; charset=utf-8",
            is_compressed: false,
            bytes: b"plain",
        };
        assert!(try_take_cached_asset(uncompressed).is_none());

        clear_asset_cache();
        assert_eq!(asset_cache_len(), 0);
    }

    #[test]
    fn try_take_cached_asset_returns_none_without_blocking_during_in_flight_prewarm() {
        let _lock = asset_cache_test_lock();
        let _hook_reset = HookResetGuard;
        clear_asset_cache();

        let target = resolve_static_asset("/index.html").expect("/index.html must be bundled");
        assert!(
            target.is_compressed && target.bytes.len() > 2 * 1024,
            "/index.html must be a prewarmed compressed boot asset"
        );
        let target_key = target.bytes.as_ptr() as usize;
        let expected_bytes = decompress_asset_arc(target);
        let barrier = PrewarmBarrier::install(target_key, false);

        let before_calls = DECOMPRESS_CALL_COUNT.load(Ordering::Relaxed);
        let prewarm_handle = start_prewarm_boot_assets().expect("prewarm should start");
        barrier.wait_entered();

        // While prewarm is paused before decoding `/index.html`, try_take_cached_asset must
        // return None immediately without waiting on sync.cvar or lzma_decode_lock().
        let t0 = std::time::Instant::now();
        assert!(
            try_take_cached_asset(target).is_none(),
            "in-flight prewarm entry must return None from try_take_cached_asset"
        );
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(100),
            "try_take_cached_asset must not block on in-flight prewarm (took {:?})",
            t0.elapsed()
        );

        // A background worker calling decode_asset_arc can still join the in-flight decode
        // without causing duplicate LZMA decompression.
        let worker = std::thread::spawn(move || decode_asset_arc(target));
        wait_for_in_flight_waiter(target_key);

        barrier.release();
        let got = worker.join().expect("worker should finish cleanly");
        prewarm_handle
            .join()
            .expect("prewarm worker should finish cleanly");
        assert_eq!(*got, *expected_bytes);

        let expected_prewarm_decodes = PREWARM_BOOT_PATHS
            .iter()
            .filter_map(|p| resolve_static_asset(p))
            .filter(|a| a.is_compressed && a.bytes.len() > 2 * 1024)
            .count();
        let after_calls = DECOMPRESS_CALL_COUNT.load(Ordering::Relaxed);
        assert_eq!(
            after_calls - before_calls,
            expected_prewarm_decodes,
            "worker joining in-flight prewarm must not duplicate LZMA decompression"
        );

        clear_asset_cache();
        assert_eq!(asset_cache_len(), 0);
    }

    #[test]
    fn preload_hook_assets_are_stored_uncompressed_while_large_boot_assets_stay_compressed() {
        let head =
            resolve_static_asset("/__boot_head.js").expect("/__boot_head.js must be bundled");
        assert!(
            !head.is_compressed,
            "/__boot_head.js must be stored uncompressed to avoid lzma_decode_lock contention"
        );
        let head_src = std::str::from_utf8(head.bytes).expect("uncompressed utf8 /__boot_head.js");
        assert!(head_src.contains("initUserCss"));
        assert!(head_src.contains("__earlyKeys"));

        let look =
            resolve_static_asset("/js/boot_look.js").expect("/js/boot_look.js must be bundled");
        assert!(
            !look.is_compressed,
            "/js/boot_look.js must be stored uncompressed to avoid lzma_decode_lock contention"
        );
        let look_src = std::str::from_utf8(look.bytes).expect("uncompressed utf8 /js/boot_look.js");
        assert!(look_src.contains("syki_look"));

        let index = resolve_static_asset("/index.html").expect("/index.html must be bundled");
        assert!(
            index.is_compressed,
            "/index.html must remain LZMA-compressed"
        );
        let bundle =
            resolve_static_asset("/__boot_bundle.js").expect("/__boot_bundle.js must be bundled");
        assert!(
            bundle.is_compressed,
            "/__boot_bundle.js must remain LZMA-compressed"
        );
    }
}
