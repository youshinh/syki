use super::state::*;
use super::*;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::webview_host::HostHandle;
use crate::{host_lifecycle, pty, speech};
use serde_json::{json, Value};
use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict, TrustRegistry};
use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse, RuntimeEnv};
use syki_core::search::normalize_path_key;
use syki_core::semindex::{
    invalidate_semantic_freshness_cache, resolve_active_index_info, root_index_dir,
};
use syki_core::storage::note::cyrb53_utf16_sig;
use syki_core::storage::{ConfigStore, NoteFileStore, StorageError, TextSignature};

fn lane_methods(lane: RpcLane) -> Vec<&'static str> {
    DOMAIN_ROUTE_TABLES
        .iter()
        .flat_map(|routes| routes.iter())
        .filter(|route| route.lane == lane)
        .map(|route| route.method)
        .collect()
}

fn temp_env(label: &str) -> (PathBuf, CoreState) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-{label}-{nanos}"));
    std::fs::create_dir_all(&root).expect("mkdir temp");
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, None);
    (root, state)
}

fn attach_event_collector(state: &CoreState) -> Arc<Mutex<Vec<RpcEvent>>> {
    let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_tx = Arc::clone(&events);
    state.set_event_sender(Arc::new(move |ev| {
        events_tx.lock().unwrap().push(ev);
    }));
    events
}

fn configure_semantic_scrap_dir(
    root: &Path,
    state: &CoreState,
    file_name: &str,
    content: &str,
) -> PathBuf {
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(scrap_dir.join(file_name), content).unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    scrap_dir
}

fn assert_disk_sig_cache_hit(state: &CoreState, path_str: &str, expected_sig: &str, msg: &str) {
    let check = state.dispatch(&req("checkFilesDiskSig", json!([[path_str]])));
    assert!(check.ok);
    assert_eq!(check.result.unwrap()[0]["sig"], json!(expected_sig));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "{msg}"
    );
}

fn assert_all_caches_evicted(
    state: &CoreState,
    scrap_dir: &Path,
    idx_dir: &Path,
    expect_watcher_alive: bool,
    watcher_msg: &str,
) {
    assert!(!syki_core::search::is_dir_cached_in_search_cache(scrap_dir));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(scrap_dir, idx_dir),
        0
    );
    assert!(state
        .search_semantic
        .semantic_index
        .lock()
        .unwrap()
        .is_none());
    assert_eq!(state.workspace.disk_sig_cache.lock().unwrap().len(), 0);
    assert!(state.print_preview_store().get_pdf().is_none());
    assert_eq!(crate::assets::asset_cache_len(), 0);
    assert_eq!(
        state.workspace.watcher.lock().unwrap().is_some(),
        expect_watcher_alive,
        "{watcher_msg}"
    );
}

fn req(method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        id: "1".to_string(),
        method: method.to_string(),
        params,
    }
}

#[test]
fn app_meta_config_and_session_roundtrip() {
    let (root, state) = temp_env("meta");
    assert!(state.dispatch(&req("getAppVersion", json!({}))).ok);
    assert!(state.dispatch(&req("uiReady", json!({}))).ok);
    let info = state.dispatch(&req("getAppInfo", json!({})));
    assert!(info.ok);
    assert_eq!(info.result.unwrap()["os"], "windows");

    let save_cfg = state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "language": "ja" } }]),
    ));
    assert!(save_cfg.ok);
    let got_cfg = state.dispatch(&req("getConfig", json!({})));
    let cfg_str = got_cfg.result.unwrap();
    let cfg_parsed: Value =
        serde_json::from_str(cfg_str.as_str().expect("getConfig returns JSON string")).unwrap();
    assert_eq!(cfg_parsed["general"]["language"], "ja");

    let save_sess = state.dispatch(&req(
        "saveSessionDeltaSync",
        json!([{
            "manifest": {
                "version": 2,
                "activeTabId": "tab-2",
                "tabs": [{ "id": "tab-2", "title": "note.md", "hasBuffer": false }]
            }
        }]),
    ));
    assert!(save_sess.ok);
    let got_sess = state.dispatch(&req("getSession", json!({})));
    let sess_str = got_sess.result.unwrap();
    let sess_parsed: Value =
        serde_json::from_str(sess_str.as_str().expect("getSession returns JSON string")).unwrap();
    assert_eq!(sess_parsed["activeTabId"], "tab-2");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_session_delta_and_sync_round_trip_through_get_session() {
    let (root, state) = temp_env("session_delta");

    let delta1 = json!({
        "manifest": {
            "version": 2,
            "activeTabId": "tab-1",
            "tabCounter": 3,
            "tabs": [
                {
                    "id": "tab-1",
                    "title": "draft.md",
                    "path": "",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 4,
                    "contentRev": 1,
                    "hasBuffer": true
                },
                {
                    "id": "tab-2",
                    "title": "clean.md",
                    "path": "C:\\notes\\clean.md",
                    "isDirty": false,
                    "encoding": "UTF-8",
                    "cursorPos": 0,
                    "contentRev": 0,
                    "hasBuffer": false
                }
            ]
        },
        "buffers": {
            "tab-1": "hello delta"
        },
        "removeBuffers": []
    });

    let save1 = state.dispatch(&req("saveSessionDelta", json!([delta1.to_string()])));
    assert!(save1.ok, "saveSessionDelta failed: {:?}", save1.error);

    let got1 = state.dispatch(&req("getSession", json!({})));
    assert!(got1.ok);
    let parsed1: Value =
        serde_json::from_str(got1.result.unwrap().as_str().expect("json string")).unwrap();
    assert_eq!(parsed1["activeTabId"], "tab-1");
    assert_eq!(parsed1["tabs"][0]["content"], "hello delta");
    assert!(parsed1["tabs"][1].get("content").is_none());

    // Update via saveSessionDeltaSync and verify buffer replacement + missing payload rejection.
    let delta2 = json!({
        "manifest": {
            "version": 2,
            "activeTabId": "tab-1",
            "tabCounter": 3,
            "tabs": [
                {
                    "id": "tab-1",
                    "title": "draft.md",
                    "path": "",
                    "isDirty": true,
                    "encoding": "UTF-8",
                    "cursorPos": 11,
                    "contentRev": 2,
                    "hasBuffer": true
                }
            ]
        },
        "buffers": {
            "tab-1": "updated sync"
        },
        "removeBuffers": ["tab-2"]
    });
    let save2 = state.dispatch(&req("saveSessionDeltaSync", json!([delta2])));
    assert!(save2.ok, "saveSessionDeltaSync failed: {:?}", save2.error);

    let got2 = state.dispatch(&req("getSession", json!({})));
    assert!(got2.ok);
    let parsed2: Value =
        serde_json::from_str(got2.result.unwrap().as_str().expect("json string")).unwrap();
    assert_eq!(parsed2["tabs"].as_array().unwrap().len(), 1);
    assert_eq!(parsed2["tabs"][0]["content"], "updated sync");

    let missing = state.dispatch(&req("saveSessionDelta", json!([])));
    assert!(!missing.ok);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn startup_file_is_consumed_once() {
    let (root, _) = temp_env("startup");
    let note = root.join("boot.md");
    std::fs::write(&note, "# Boot\n").expect("write");
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, Some(note));
    let first = state.dispatch(&req("getStartupFile", json!({})));
    assert!(first.ok);
    assert_eq!(first.result.unwrap()["content"], "# Boot\n");
    let second = state.dispatch(&req("getStartupFile", json!({})));
    assert!(second.ok);
    assert_eq!(second.result.unwrap(), Value::Null);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_detects_conflict_and_preserves_disk() {
    let (root, state) = temp_env("conflict");
    let note = root.join("note.md");
    let save1 = state.dispatch(&req(
        "saveFile",
        json!([note.to_string_lossy(), "v1\n", "UTF-8"]),
    ));
    assert!(save1.ok);
    let sig1 = save1.result.unwrap()["sig"].as_str().unwrap().to_string();

    std::fs::write(&note, "external v2\n").expect("external edit");
    let conflict = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([note.to_string_lossy(), "stale\n", "UTF-8", sig1]),
    ));
    assert!(conflict.ok);
    let res = conflict.result.unwrap();
    assert_eq!(res["conflict"], true);
    assert_eq!(std::fs::read_to_string(&note).unwrap(), "external v2\n");

    let sig2 = res["sig"].as_str().unwrap().to_string();
    let ok_save = state.dispatch(&req(
        "saveFileChecked",
        json!([note.to_string_lossy(), "merged v3\n", "UTF-8", sig2]),
    ));
    assert!(ok_save.ok);
    assert_eq!(ok_save.result.unwrap()["conflict"], false);
    assert_eq!(std::fs::read_to_string(&note).unwrap(), "merged v3\n");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn scan_create_and_resolve_dropped_file() {
    let (root, state) = temp_env("scan");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git/ignored.md"), "ignore").unwrap();

    let created1 = state.dispatch(&req(
        "createNoteInFolder",
        json!(["# Hello\nBody", "UTF-8", "daily.md", root.to_string_lossy()]),
    ));
    assert!(created1.ok);
    let created2 = state.dispatch(&req(
        "createNoteInFolder",
        json!(["# Hello 2", "UTF-8", "daily.md", root.to_string_lossy()]),
    ));
    assert!(created2.ok);
    assert_ne!(
        created1.result.as_ref().unwrap()["path"],
        created2.result.as_ref().unwrap()["path"]
    );

    let scanned = state.dispatch(&req("scanFolderFiles", json!([root.to_string_lossy()])));
    assert!(scanned.ok);
    let arr = scanned.result.unwrap().as_array().unwrap().clone();
    assert_eq!(arr.len(), 2);

    let size = std::fs::metadata(root.join("daily.md")).unwrap().len();
    let resolved = state.dispatch(&req(
        "resolveDroppedFile",
        json!(["daily.md", size, 0, root.to_string_lossy()]),
    ));
    assert!(resolved.ok);
    assert!(resolved
        .result
        .unwrap()
        .as_str()
        .unwrap()
        .ends_with("daily.md"));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn watch_active_file_emits_file_changed_event() {
    let (root, state) = temp_env("watch");
    let note = root.join("watched.md");
    std::fs::write(&note, "initial\n").unwrap();

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));

    let w = state.dispatch(&req("watchActiveFile", json!([note.to_string_lossy()])));
    assert!(w.ok);

    std::thread::sleep(Duration::from_millis(120));
    std::fs::write(&note, "updated\n").unwrap();

    let ev = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("file:changed event");
    assert_eq!(ev.topic, "file:changed");
    assert_eq!(ev.payload["content"], "updated\n");

    let uw = state.dispatch(&req("unwatchActiveFile", json!({})));
    assert!(uw.ok);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn open_external_rejects_unsafe_schemes_and_unknown_methods_report_status() {
    let (root, state) = temp_env("ext");
    let bad = state.dispatch(&req("openExternal", json!(["file:///C:/Windows/win.ini"])));
    assert!(!bad.ok);
    let unimpl = state.dispatch(&req("someUnknownMethodForTest", json!([])));
    assert!(!unimpl.ok);
    assert!(unimpl.error.unwrap().starts_with("not_implemented_yet:"));
    for removed in ["stopGhostServer", "stopDecisionServer", "ptyLaunchElevated"] {
        let resp = state.dispatch(&req(removed, json!([])));
        assert!(!resp.ok, "{removed} should not be dispatched");
        assert!(
            resp.error
                .as_deref()
                .unwrap_or_default()
                .starts_with("not_implemented_yet:"),
            "{removed} should return not_implemented_yet, got {:?}",
            resp.error
        );
    }
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn search_scraps_and_semantic_index_dispatch() {
    let (root, state) = temp_env("search-sem");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-11-21.md"),
        "## [09:00] #rust\nSIMD mmap vector search\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let found = state.dispatch(&req("searchScraps", json!(["mmap", 10, ""])));
    assert!(found.ok);
    assert_eq!(found.result.unwrap().as_array().unwrap().len(), 1);

    let opts = state.dispatch(&req("scrapFilterOptions", json!({})));
    assert!(opts.ok);
    assert_eq!(opts.result.unwrap()["files"], 1);

    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);
    let upd_val = upd.result.unwrap();
    assert_eq!(upd_val["state"], "ready");
    assert!(upd_val["embedded"].as_u64().unwrap() >= 1);

    let st = state.dispatch(&req(
            "semanticStatus",
            json!([{ "enabled": true, "model": { "baseUrl": "http://localhost:11434", "model": "bge-m3" } }]),
        ));
    assert!(st.ok);
    let st_val = st.result.unwrap();
    assert_eq!(st_val["enabled"], true);
    assert_eq!(st_val["model"], "bge-m3");
    assert_eq!(st_val["local"], true);
    assert_eq!(st_val["exists"], true);

    let sem_hits = state.dispatch(&req("searchScrapsSemantic", json!(["vector search", 5])));
    assert!(sem_hits.ok);
    let hits = sem_hits.result.unwrap();
    assert_eq!(hits["semantic"], true);

    let cloud_consent_status = state.dispatch(&req(
        "semanticStatus",
        json!([{
            "enabled": true,
            "model": { "baseUrl": "https://api.openai.com/v1", "model": "text-embedding-3-small" },
            "privacy": { "cloudConsent": { "api.openai.com": "2026-11-24" } }
        }]),
    ));
    assert!(cloud_consent_status.ok);
    assert_eq!(cloud_consent_status.result.unwrap()["consent_given"], true);
    let arr = hits["results"].as_array().unwrap();
    assert!(!arr.is_empty());
    assert!(arr[0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("vector search"));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_index_cache_reuses_invalidates_and_evicts_on_trim() {
    use std::sync::atomic::Ordering;

    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let (root, state) = temp_env("sem-cache");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-11-21.md"),
        "## [09:00] #rust\nZero copy AVX2 semantic index\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // 1. Build index and verify first two searchScrapsSemantic calls open the mmap only once.
    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        0
    );

    let hit1 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
    assert!(hit1.ok);
    assert_eq!(hit1.result.unwrap()["semantic"], true);
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        1
    );

    let first_ptr = state
        .search_semantic
        .semantic_index
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| Arc::as_ptr(&c.index) as usize)
        .expect("cache should be populated");

    let hit2 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
    assert!(hit2.ok);
    assert_eq!(hit2.result.unwrap()["semantic"], true);
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        1,
        "second search on unchanged index must reuse cached MmapVectorIndex"
    );
    let second_ptr = state
        .search_semantic
        .semantic_index
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| Arc::as_ptr(&c.index) as usize)
        .expect("cache should still be populated");
    assert_eq!(first_ptr, second_ptr);

    // 2. semanticStatus reads from live cache without triggering a reload.
    let st = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(st.ok);
    let st_val = st.result.unwrap();
    assert_eq!(st_val["exists"], true);
    assert_eq!(st_val["files"], 1);
    assert!(st_val["chunks"].as_u64().unwrap() >= 2);
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        1
    );

    // 3. semanticUpdate clears cache before rebuild and succeeds with live cache; next search reloads.
    std::fs::write(
        scrap_dir.join("2026-11-22.md"),
        "## [10:00] #perf\nQuantum espresso machine calibration\n",
    )
    .unwrap();
    let upd2 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, true, true]),
    ));
    assert!(upd2.ok);
    assert!(
        state
            .search_semantic
            .semantic_index
            .lock()
            .unwrap()
            .is_none(),
        "semanticUpdate must drop cached MmapVectorIndex"
    );

    let hit3 = state.dispatch(&req("searchScrapsSemantic", json!(["Quantum espresso", 5])));
    assert!(hit3.ok);
    let hit3_val = hit3.result.unwrap();
    assert_eq!(hit3_val["semantic"], true);
    assert!(hit3_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Quantum espresso"));
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        2
    );

    // 4. External generation swap invalidates cache and triggers reload on next search
    // without mutating the live memory-mapped chunks.jsonl in-place (which Windows forbids).
    let index_dir = state.workspace.env.data_dir.join("semindex");
    let active = resolve_active_index_info(&index_dir).expect("active generation");
    let prev_gen_dir = active.dir.clone();
    let ext_gen_id = "gen-external-refresh-test";
    let ext_gen_dir = index_dir.join(ext_gen_id);
    std::fs::create_dir_all(&ext_gen_dir).unwrap();
    std::fs::copy(&active.vectors_path, ext_gen_dir.join("vectors.bin")).unwrap();
    std::fs::copy(&active.manifest_path, ext_gen_dir.join("manifest.json")).unwrap();
    let mut raw_jsonl = std::fs::read_to_string(&active.chunks_path).unwrap();
    raw_jsonl = raw_jsonl.replace("Quantum espresso", "External refreshed espresso");
    std::fs::write(ext_gen_dir.join("chunks.jsonl"), raw_jsonl).unwrap();
    std::fs::write(
        index_dir.join("current.json"),
        format!("{{\"version\":1,\"generation\":\"{ext_gen_id}\"}}"),
    )
    .unwrap();

    let hit4 = state.dispatch(&req("searchScrapsSemantic", json!(["Quantum espresso", 5])));
    assert!(hit4.ok);
    let hit4_val = hit4.result.unwrap();
    assert_eq!(hit4_val["semantic"], true);
    assert!(hit4_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("External refreshed espresso"));
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        3,
        "external generation swap must invalidate cache"
    );

    // 5. trimMemory evicts the cached MmapVectorIndex; superseded generation can be pruned cleanly and next search reloads.
    let trim = state.dispatch(&req("trimMemory", json!([])));
    assert!(trim.ok);
    assert!(
        state
            .search_semantic
            .semantic_index
            .lock()
            .unwrap()
            .is_none(),
        "trimMemory must evict cached MmapVectorIndex"
    );
    syki_core::semindex::prune_all_semantic_index_generations(&state.workspace.env.data_dir);
    assert!(
        !prev_gen_dir.exists(),
        "evicted superseded generation directory must be pruned cleanly"
    );
    assert!(
        ext_gen_dir.exists(),
        "active generation directory must remain after prune"
    );

    let hit5 = state.dispatch(&req("searchScrapsSemantic", json!(["AVX2 semantic", 5])));
    assert!(hit5.ok);
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        4
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_update_rpc_honors_incremental_and_rebuild_flags() {
    let (root, state) = temp_env("sem-incremental-rpc");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let file1 = scrap_dir.join("2026-11-21.md");
    let file2 = scrap_dir.join("2026-11-22.md");
    std::fs::write(&file1, "Rust zero-copy mmap\nSIMD cosine search\n").unwrap();
    std::fs::write(&file2, "Matcha latte notes\n").unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // 1. Initial update with rebuild: false builds cold index (falls back to full rebuild).
    let upd1 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd1.ok);
    let v1 = upd1.result.unwrap();
    assert_eq!(v1["files"], 2);
    assert_eq!(v1["files_changed"], 2);
    assert_eq!(v1["files_removed"], 0);
    assert_eq!(v1["chunks"], 3);
    assert_eq!(v1["embedded"], 3);
    assert_eq!(v1["rebuilt"], true);
    assert_eq!(v1["state"], "ready");
    assert!(v1["seconds"].is_number());

    // Populate cache via search, then run no-op semanticUpdate (rebuild: false).
    let search1 = state.dispatch(&req("searchScrapsSemantic", json!(["SIMD cosine", 5])));
    assert!(search1.ok);
    assert!(state
        .search_semantic
        .semantic_index
        .lock()
        .unwrap()
        .is_some());

    let upd2 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd2.ok);
    assert!(
        state
            .search_semantic
            .semantic_index
            .lock()
            .unwrap()
            .is_none(),
        "semanticUpdate must keep cache invalidation intact"
    );
    let v2 = upd2.result.unwrap();
    assert_eq!(v2["files"], 2);
    assert_eq!(v2["files_changed"], 0);
    assert_eq!(v2["files_removed"], 0);
    assert_eq!(v2["chunks"], 3);
    assert_eq!(v2["embedded"], 0);
    assert_eq!(v2["rebuilt"], false);
    assert_eq!(v2["state"], "ready");

    // 2. Edit a single file and run incremental semanticUpdate (rebuild: false).
    std::fs::write(&file2, "Matcha latte updated recipe\nOat milk foam\n").unwrap();
    let upd3 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd3.ok);
    let v3 = upd3.result.unwrap();
    assert_eq!(v3["files"], 2);
    assert_eq!(v3["files_changed"], 1);
    assert_eq!(v3["files_removed"], 0);
    assert_eq!(v3["chunks"], 4);
    assert_eq!(v3["embedded"], 2);
    assert_eq!(v3["rebuilt"], false);
    assert_eq!(v3["state"], "ready");

    // 3. Delete a file and run incremental semanticUpdate (rebuild: false).
    std::fs::remove_file(&file2).unwrap();
    let upd4 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd4.ok);
    let v4 = upd4.result.unwrap();
    assert_eq!(v4["files"], 1);
    assert_eq!(v4["files_changed"], 0);
    assert_eq!(v4["files_removed"], 1);
    assert_eq!(v4["chunks"], 2);
    assert_eq!(v4["embedded"], 0);
    assert_eq!(v4["rebuilt"], false);

    // 4. Forced rebuild (rebuild: true) re-embeds all remaining files.
    let upd5 = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, true, true]),
    ));
    assert!(upd5.ok);
    let v5 = upd5.result.unwrap();
    assert_eq!(v5["files"], 1);
    assert_eq!(v5["files_changed"], 1);
    assert_eq!(v5["files_removed"], 0);
    assert_eq!(v5["chunks"], 2);
    assert_eq!(v5["embedded"], 2);
    assert_eq!(v5["rebuilt"], true);
    assert_eq!(v5["state"], "ready");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn search_scraps_semantic_honors_roots_filters_merging_fallback_and_cache_bounds() {
    use std::sync::atomic::Ordering;

    let (root, state) = temp_env("sem-roots-filter");
    let scrap_dir = root.join("scraps");
    let ws_dir = root.join("workspace");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::create_dir_all(&ws_dir).unwrap();

    std::fs::write(
        scrap_dir.join("2026-12-10.md"),
        "## [09:00] #daily\nRust distributed storage consensus protocol\n",
    )
    .unwrap();
    std::fs::write(
        scrap_dir.join("2026-11-01.md"),
        "## [09:00] #daily\nOld November storage consensus notes\n",
    )
    .unwrap();
    std::fs::write(
        ws_dir.join("2026-12-09.md"),
        "# Design #project\nRust distributed storage consensus architecture\n",
    )
    .unwrap();
    std::fs::write(
        ws_dir.join("notes.txt"),
        "#txt_only\nPlaintext keyword fallback entry\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // 1. Folder scope cold query falls back cleanly while triggering background index build;
    // once background refresh completes, subsequent query uses semindex/roots/<hash>/.
    let ws_cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(ws_cold.ok);
    state.search_semantic.semantic_refresh.wait_idle();

    let ws_only = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(ws_only.ok);
    let ws_val = ws_only.result.unwrap();
    assert_eq!(ws_val["semantic"], true);
    let ws_results = ws_val["results"].as_array().unwrap();
    assert!(!ws_results.is_empty());
    assert!(ws_results
        .iter()
        .all(|r| r["fileName"].as_str() == Some("2026-12-09.md")));
    let ws_idx_dir = root_index_dir(&state.workspace.env.data_dir, &scrap_dir, &ws_dir);
    assert!(ws_idx_dir.starts_with(state.workspace.env.data_dir.join("semindex").join("roots")));
    assert!(ws_idx_dir.join("current.json").exists());
    let ws_active = resolve_active_index_info(&ws_idx_dir).expect("active ws generation");
    assert!(ws_active.generation.is_some());
    assert!(ws_active.vectors_path.exists());

    // Repeat search on unchanged workspace folder reuses cached mmap (zero extra loads).
    let loads_after_first = state
        .search_semantic
        .semantic_index_loads
        .load(Ordering::SeqCst);
    let ws_repeat = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(ws_repeat.ok);
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        loads_after_first
    );

    // 2. Scraps scope (empty/omitted roots) returns only scrap_dir files.
    let scraps_cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null]),
    ));
    assert!(scraps_cold.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let scraps_only = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["storage consensus", 10, null]),
    ));
    assert!(scraps_only.ok);
    let scraps_results = scraps_only.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!scraps_results.is_empty());
    assert!(scraps_results.iter().all(|r| {
        matches!(
            r["fileName"].as_str(),
            Some("2026-12-10.md") | Some("2026-11-01.md")
        )
    }));

    // 3. All scope ([ws_dir, ""]) merges both roots ranked by similarity score.
    let all_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "storage consensus",
            10,
            null,
            [ws_dir.to_string_lossy(), ""]
        ]),
    ));
    assert!(all_res.ok);
    let all_arr = all_res.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    let all_names: std::collections::HashSet<&str> = all_arr
        .iter()
        .filter_map(|r| r["fileName"].as_str())
        .collect();
    assert!(all_names.contains("2026-12-09.md"));
    assert!(all_names.contains("2026-12-10.md"));
    for pair in all_arr.windows(2) {
        let s0 = pair[0]["matches"][0]["score"].as_f64().unwrap_or(0.0);
        let s1 = pair[1]["matches"][0]["score"].as_f64().unwrap_or(0.0);
        assert!(s0 >= s1, "merged hits must be sorted by score descending");
    }

    // 4. Tag + date filter excludes non-matching files before applying limit.
    let filtered_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "storage consensus",
            10,
            { "tags": ["project"], "from": "2026-12-01", "to": "2026-12-31" },
            [ws_dir.to_string_lossy(), ""]
        ]),
    ));
    assert!(filtered_res.ok);
    let filtered_arr = filtered_res.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!filtered_arr.is_empty());
    assert!(filtered_arr
        .iter()
        .all(|r| r["fileName"].as_str() == Some("2026-12-09.md")));

    // 5. Active filter matching zero files returns empty results with semantic=true (no unfiltered fallback).
    let zero_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "storage consensus",
            10,
            { "tags": ["no_such_tag"] },
            [ws_dir.to_string_lossy(), ""]
        ]),
    ));
    assert!(zero_res.ok);
    let zero_val = zero_res.result.unwrap();
    assert_eq!(zero_val["semantic"], true);
    assert!(zero_val["results"].as_array().unwrap().is_empty());

    // 6. Keyword fallback honors resolved roots and filter (matches .txt file in workspace).
    let fallback_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!([
            "Plaintext",
            10,
            { "tags": ["txt_only"] },
            [ws_dir.to_string_lossy()]
        ]),
    ));
    assert!(fallback_res.ok);
    let fallback_val = fallback_res.result.unwrap();
    assert_eq!(fallback_val["semantic"], false);
    let fallback_arr = fallback_val["results"].as_array().unwrap();
    assert_eq!(fallback_arr.len(), 1);
    assert_eq!(fallback_arr[0]["fileName"], "notes.txt");

    // 7. Editing a workspace file via saveFile invalidates freshness cache; query serves
    // immediately from existing index while background refresh updates incrementally.
    let save_ws = state.dispatch(&req(
        "saveFile",
        json!([
            ws_dir.join("2026-12-09.md").to_string_lossy(),
            "# Design #project\nQuantum lattice encryption handbook\n",
            "UTF-8"
        ]),
    ));
    assert!(save_ws.ok);
    let trigger_ws = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["Quantum lattice", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_ws.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let updated_ws = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["Quantum lattice", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(updated_ws.ok);
    let updated_arr = updated_ws.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!updated_arr.is_empty());
    assert!(updated_arr[0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Quantum lattice"));

    // 8. Bounded cache eviction caps simultaneously cached root indexes.
    for i in 0..(MAX_CACHED_SEMANTIC_INDEXES + 3) {
        let extra_root = root.join(format!("extra_ws_{i}"));
        std::fs::create_dir_all(&extra_root).unwrap();
        std::fs::write(
            extra_root.join("note.md"),
            format!("Workspace number {i} semantic note\n"),
        )
        .unwrap();
        let trigger = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                format!("Workspace number {i}"),
                5,
                null,
                [extra_root.to_string_lossy()]
            ]),
        ));
        assert!(trigger.ok);
        state.search_semantic.semantic_refresh.wait_idle();
        let resp = state.dispatch(&req(
            "searchScrapsSemantic",
            json!([
                format!("Workspace number {i}"),
                5,
                null,
                [extra_root.to_string_lossy()]
            ]),
        ));
        assert!(resp.ok);
        assert!(
            state.search_semantic.semantic_index.lock().unwrap().len()
                <= MAX_CACHED_SEMANTIC_INDEXES,
            "cached semantic index count must stay bounded"
        );
    }

    let _ = std::fs::remove_dir_all(root);
}

static FRESHNESS_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn search_scraps_semantic_uses_single_pass_scan_ttl_cache_and_save_invalidation() {
    use std::sync::atomic::Ordering;
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let (root, state) = temp_env("sem-ttl-single-pass");
    let scrap_dir = root.join("scraps");
    let ws_dir = root.join("workspace");
    let docs_dir = ws_dir.join("docs");
    let target_dir = ws_dir.join("target").join("debug");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::create_dir_all(&docs_dir).unwrap();
    std::fs::create_dir_all(&target_dir).unwrap();

    let note_path = docs_dir.join("guide.md");
    std::fs::write(
        &note_path,
        "# Architecture\nPruned semantic index single pass alpha\n",
    )
    .unwrap();
    // Should be ignored during pruned scan.
    std::fs::write(
        target_dir.join("generated.md"),
        "Pruned semantic index generated target artifact\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let idx_dir = root_index_dir(&state.workspace.env.data_dir, &scrap_dir, &ws_dir);
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        0
    );

    // 1. Cold/stale non-default root falls back cleanly and triggers ONE background walk.
    let cold_trigger = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(cold_trigger.ok);
    state.search_semantic.semantic_refresh.wait_idle();

    let cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(cold.ok);
    let cold_results = cold.result.unwrap()["results"].as_array().unwrap().clone();
    assert_eq!(cold_results.len(), 2);
    assert!(cold_results
        .iter()
        .all(|r| r["fileName"].as_str() == Some("guide.md")));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        1,
        "stale non-default root must perform only one pruned directory walk"
    );
    let loads_after_cold = state
        .search_semantic
        .semantic_index_loads
        .load(Ordering::SeqCst);
    assert_eq!(loads_after_cold, 1);

    // 2. Repeated semantic queries within 3 seconds reuse cached freshness state (0 extra walks, 0 extra mmap loads).
    for _ in 0..3 {
        let warm = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["single pass alpha", 10, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(warm.ok);
    }
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        1,
        "warm repeat queries within TTL must perform zero recursive directory walks"
    );
    assert_eq!(
        state
            .search_semantic
            .semantic_index_loads
            .load(Ordering::SeqCst),
        loads_after_cold
    );

    // 3. In-app saveFile immediately invalidates the freshness cache; next query triggers 1
    // coalesced background walk while serving immediately, and subsequent query sees the edit.
    let save_resp = state.dispatch(&req(
        "saveFile",
        json!([
            note_path.to_string_lossy(),
            "# Architecture\nFreshly saved nebula photon token\n",
            "UTF-8"
        ]),
    ));
    assert!(save_resp.ok);

    let trigger_save = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["nebula photon", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_save.ok);
    state.search_semantic.semantic_refresh.wait_idle();

    let after_save = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["nebula photon", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(after_save.ok);
    let after_save_results = after_save.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!after_save_results.is_empty());
    assert!(after_save_results[0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("nebula photon"));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        2,
        "stale update after saveFile must perform exactly one pruned directory walk"
    );

    // 4. saveFileCheckedAsync also invalidates the freshness cache immediately.
    let save_checked = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([
            note_path.to_string_lossy(),
            "# Architecture\nChecked async pulsar quasar token\n",
            "UTF-8",
            ""
        ]),
    ));
    assert!(save_checked.ok);
    let trigger_checked = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["pulsar quasar", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_checked.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let after_checked = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["pulsar quasar", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(after_checked.ok);
    assert!(
        after_checked.result.unwrap()["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("pulsar quasar")
    );
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        3
    );

    // 5. createNoteInFolder invalidates the freshness cache immediately.
    let created = state.dispatch(&req(
        "createNoteInFolder",
        json!([
            "# New Note\nCreated orbital telescope note\n",
            "UTF-8",
            "orbital.md",
            docs_dir.to_string_lossy()
        ]),
    ));
    assert!(created.ok);
    let trigger_create = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["orbital telescope", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(trigger_create.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let after_create = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["orbital telescope", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(after_create.ok);
    assert!(
        after_create.result.unwrap()["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("orbital telescope")
    );
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir),
        4
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn default_root_search_reflects_edits_adds_deletes_without_manual_rebuild_and_honors_ttl() {
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("sem-default-root-sync");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_a = scrap_dir.join("2026-12-10.md");
    std::fs::write(&note_a, "# Daily\nOriginal obsidian volcano note\n").unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = state.workspace.env.data_dir.join("semindex");

    // 1. Initial search on default root triggers background index build with 1 walk.
    let cold_trigger = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
    assert!(cold_trigger.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let initial = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
    assert!(initial.ok);
    let init_val = initial.result.unwrap();
    assert_eq!(init_val["semantic"], true);
    assert!(init_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("obsidian volcano"));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        1
    );

    // 2. Repeated searches within 3s TTL perform zero extra directory walks.
    for _ in 0..3 {
        let warm = state.dispatch(&req("searchScrapsSemantic", json!(["obsidian volcano", 5])));
        assert!(warm.ok);
    }
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        1,
        "repeated default-root queries within TTL must perform 0 extra directory walks"
    );

    // 3. Editing default-folder note via saveFile schedules coalesced background refresh
    // and reflects on subsequent searchScrapsSemantic after refresh completes.
    let save = state.dispatch(&req(
        "saveFile",
        json!([
            note_a.to_string_lossy(),
            "# Daily\nUpdated emerald aurora telescope note\n",
            "UTF-8"
        ]),
    ));
    assert!(save.ok);
    let trigger_edit = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(trigger_edit.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let after_edit = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(after_edit.ok);
    let edit_val = after_edit.result.unwrap();
    assert_eq!(edit_val["semantic"], true);
    assert!(edit_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("emerald aurora"));
    assert_eq!(
        syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir),
        2
    );

    // 4. Adding a new .md note in default folder reflects without calling semanticUpdate.
    let note_b = scrap_dir.join("2026-12-11.md");
    let created = state.dispatch(&req(
        "createNoteInFolder",
        json!([
            "# Second\nAdded sapphire glacier expedition\n",
            "UTF-8",
            "2026-12-11.md",
            scrap_dir.to_string_lossy()
        ]),
    ));
    assert!(created.ok);
    assert!(note_b.exists());
    let trigger_add = state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(trigger_add.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let after_add = state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(after_add.ok);
    assert!(
        after_add.result.unwrap()["results"][0]["matches"][0]["text"]
            .as_str()
            .unwrap()
            .contains("sapphire glacier")
    );

    // 5. Deleting a .md note from default folder removes it from search results.
    std::fs::remove_file(&note_b).unwrap();
    invalidate_semantic_freshness_cache(&scrap_dir);
    let trigger_delete =
        state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(trigger_delete.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let after_delete = state.dispatch(&req("searchScrapsSemantic", json!(["sapphire glacier", 5])));
    assert!(after_delete.ok);
    let del_results = after_delete.result.unwrap()["results"]
        .as_array()
        .unwrap()
        .clone();
    assert!(del_results
        .iter()
        .all(|r| r["fileName"].as_str() != Some("2026-12-11.md")));

    // 6. Deleting the last note clears current.json atomically and semanticStatus reports empty.
    std::fs::remove_file(&note_a).unwrap();
    invalidate_semantic_freshness_cache(&scrap_dir);
    let trigger_empty = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(trigger_empty.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    let after_empty = state.dispatch(&req("searchScrapsSemantic", json!(["emerald aurora", 5])));
    assert!(after_empty.ok);
    let status = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(status.ok);
    assert_eq!(status.result.unwrap()["state"], "empty");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn stale_non_default_root_search_returns_immediately_and_coalesces_background_refresh() {
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("sem-async-coalesce");
    let scrap_dir = root.join("scraps");
    let ws_dir = root.join("workspace");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::create_dir_all(&ws_dir).unwrap();
    let note_path = ws_dir.join("note.md");
    std::fs::write(&note_path, "# Initial\nLegacy baseline comet\n").unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = root_index_dir(&state.workspace.env.data_dir, &scrap_dir, &ws_dir);

    // Seed the non-default root index first.
    syki_core::semindex::update_local_semantic_index_with_progress(
        &ws_dir,
        &idx_dir,
        true,
        None,
        |_, _, _, _| {},
    )
    .unwrap();

    // Edit the note and invalidate freshness so the index is stale.
    let save = state.dispatch(&req(
        "saveFile",
        json!([
            note_path.to_string_lossy(),
            "# Updated\nFresh supernova pulsar beacon\n",
            "UTF-8"
        ]),
    ));
    assert!(save.ok);

    // Burst of 5 rapid queries on the stale root must return immediately from the existing
    // index and coalesce background refreshes without redundant walks.
    for _ in 0..5 {
        let resp = state.dispatch(&req(
            "searchScrapsSemantic",
            json!(["baseline comet", 5, null, [ws_dir.to_string_lossy()]]),
        ));
        assert!(resp.ok);
        assert_eq!(resp.result.unwrap()["semantic"], true);
    }

    state.search_semantic.semantic_refresh.wait_idle();
    let scan_count = syki_core::semindex::semantic_freshness_scan_count(&ws_dir, &idx_dir);
    assert!(
        scan_count <= 2,
        "5 rapid stale queries must coalesce into at most 1-2 background scans (got {scan_count})"
    );

    // Subsequent query sees the refreshed content from the new generation.
    let fresh = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["supernova pulsar", 5, null, [ws_dir.to_string_lossy()]]),
    ));
    assert!(fresh.ok);
    let fresh_val = fresh.result.unwrap();
    assert_eq!(fresh_val["semantic"], true);
    assert!(fresh_val["results"][0]["matches"][0]["text"]
        .as_str()
        .unwrap()
        .contains("supernova pulsar"));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn startup_sweeps_orphaned_semindex_generations() {
    let root = std::env::temp_dir().join(format!(
        "syki-win-startup-prune-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let data_dir = root.join("data");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(scrap_dir.join("note.md"), "Startup prune active note\n").unwrap();

    let idx_dir = data_dir.join("semindex");
    syki_core::semindex::update_local_semantic_index_with_progress(
        &scrap_dir,
        &idx_dir,
        true,
        None,
        |_, _, _, _| {},
    )
    .unwrap();
    let active = resolve_active_index_info(&idx_dir).expect("active generation");
    let orphan = idx_dir.join("gen-00000000000000000000000000000001-42-1");
    std::fs::create_dir_all(&orphan).unwrap();
    std::fs::write(orphan.join("vectors.bin"), b"stale").unwrap();

    let env = RuntimeEnv {
        data_dir: data_dir.clone(),
        instance_id: "startup-prune-test".to_string(),
    };
    let _state = CoreState::new(env, None);

    assert!(
        !orphan.exists(),
        "startup sweep must remove orphaned gen-* dir"
    );
    assert!(
        active.dir.exists(),
        "startup sweep must keep active gen-* dir"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_search_scraps_semantic_and_semantic_update_have_zero_errors() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let (root, state) = temp_env("sem-concurrent-rpc");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_a = scrap_dir.join("2026-12-12.md");
    let note_b = scrap_dir.join("2026-12-13.md");
    std::fs::write(&note_a, "v0 cobalt turbine blueprint\n").unwrap();
    std::fs::write(&note_b, "v0 amber solar observatory\n").unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let seed = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, true, true]),
    ));
    assert!(seed.ok);

    let done = Arc::new(AtomicBool::new(false));
    let errors = Arc::new(Mutex::new(Vec::<String>::new()));

    std::thread::scope(|s| {
        // Writer thread running repeated semanticUpdate rebuilds while mutating notes.
        {
            let state = Arc::clone(&state);
            let note_a = note_a.clone();
            let errors = Arc::clone(&errors);
            let done = Arc::clone(&done);
            s.spawn(move || {
                    for iter in 1..=12usize {
                        let save = state.dispatch(&req(
                            "saveFile",
                            json!([
                                note_a.to_string_lossy(),
                                format!("v{iter} cobalt turbine blueprint\nv{iter} amber solar observatory\n"),
                                "UTF-8"
                            ]),
                        ));
                        if !save.ok {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("saveFile failed: {:?}", save.error));
                            break;
                        }
                        let upd = state.dispatch(&req(
                            "semanticUpdate",
                            json!([{ "enabled": true }, iter % 3 == 0, true]),
                        ));
                        if !upd.ok {
                            errors
                                .lock()
                                .unwrap()
                                .push(format!("semanticUpdate failed: {:?}", upd.error));
                            break;
                        }
                    }
                    done.store(true, Ordering::Relaxed);
                });
        }

        // 3 concurrent reader threads calling searchScrapsSemantic continuously.
        for _ in 0..3usize {
            let state = Arc::clone(&state);
            let done = Arc::clone(&done);
            let errors = Arc::clone(&errors);
            s.spawn(move || {
                while !done.load(Ordering::Relaxed) {
                    let res =
                        state.dispatch(&req("searchScrapsSemantic", json!(["cobalt turbine", 5])));
                    if !res.ok {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("searchScrapsSemantic failed: {:?}", res.error));
                        break;
                    }
                    let val = res.result.unwrap();
                    if val["semantic"] != true {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("unexpected non-semantic fallback: {val}"));
                        break;
                    }
                    let results = val["results"].as_array().unwrap();
                    if results.is_empty() {
                        errors
                            .lock()
                            .unwrap()
                            .push("empty semantic results during update".to_string());
                        break;
                    }
                    let top_text = results[0]["matches"][0]["text"].as_str().unwrap_or("");
                    if !top_text.contains("cobalt turbine") && !top_text.contains("amber solar") {
                        errors
                            .lock()
                            .unwrap()
                            .push(format!("mismatched chunk text: {top_text:?}"));
                        break;
                    }
                }
            });
        }
    });

    let errs = errors.lock().unwrap();
    assert!(
        errs.is_empty(),
        "concurrent searchScrapsSemantic and semanticUpdate must have zero errors: {errs:?}"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_write_decodes_base64_and_streams_conpty_output() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    let (root, state) = temp_env("pty-b64");
    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));

    let denied = state.dispatch(&req(
        "ptyStartWithOptions",
        json!(["rpc-pty-1", "cmd", ".", "Test", "", false, 80, 24]),
    ));
    assert!(
        !denied.ok,
        "ptyStartWithOptions must be blocked when allow_pty is false"
    );

    let approved = state.dispatch(&req("approvePty", json!([])));
    assert!(approved.ok, "approvePty must succeed: {:?}", approved.error);
    let saved_trust =
        std::fs::read_to_string(state.workspace.env.data_dir.join("trust-registry.json")).unwrap();
    assert!(
        saved_trust.contains("\"allowPty\": true"),
        "allowPty must be persisted: {saved_trust}"
    );

    let started = state.dispatch(&req(
        "ptyStartWithOptions",
        json!(["rpc-pty-1", "cmd", ".", "Test", "", false, 80, 24]),
    ));
    assert!(started.ok);

    std::thread::sleep(Duration::from_millis(200));
    let cmd_b64 = STANDARD.encode(b"echo SYKI_B64_OK\r\n");
    let wrote = state.dispatch(&req("ptyWrite", json!(["rpc-pty-1", cmd_b64])));
    assert!(wrote.ok);

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut combined = String::new();
    while std::time::Instant::now() < deadline {
        if let Ok(ev) = rx.recv_timeout(Duration::from_millis(150)) {
            if ev.topic == "pty:data" {
                if let Some(b64) = ev.payload["b64"].as_str() {
                    if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                        combined.push_str(&String::from_utf8_lossy(&bytes));
                        if combined.contains("SYKI_B64_OK") {
                            break;
                        }
                    }
                }
            }
        }
    }
    assert!(combined.contains("SYKI_B64_OK"), "got: {combined}");
    assert!(state.dispatch(&req("ptyClose", json!(["rpc-pty-1"]))).ok);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_asset_import_asset_and_retype_ime_dispatch() {
    let (root, state) = temp_env("assets-ime");
    let saved = state.dispatch(&req(
        "saveAsset",
        json!([root.to_string_lossy(), "png", "aGVsbG8="]),
    ));
    assert!(saved.ok);
    let rel = saved.result.unwrap()["relPath"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(rel.starts_with("./assets/"));

    let imported = state.dispatch(&req(
        "importAssetFile",
        json!([root.to_string_lossy(), "pic.png", "aGVsbG8="]),
    ));
    assert!(imported.ok);
    assert_eq!(imported.result.unwrap()["relPath"], "./assets/pic.png");

    // Outside directory must be rejected by both saveAsset and importAssetFile.
    let outside = std::env::temp_dir().join(format!(
        "syki-rpc-outside-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    assert!(
        !state
            .dispatch(&req(
                "saveAsset",
                json!([outside.to_string_lossy(), "txt", "bWFya2Vy"])
            ))
            .ok
    );
    assert!(
        !state
            .dispatch(&req(
                "importAssetFile",
                json!([outside.to_string_lossy(), "marker.xml", "bWFya2Vy"])
            ))
            .ok
    );
    assert!(!outside.join("assets").exists());
    let _ = std::fs::remove_dir_all(&outside);

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let retype = state.dispatch(&req("retypeWithImeAsync", json!(["req-1", "INVALID!"])));
    assert!(retype.ok);
    let ev = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("ime:retype event");
    assert_eq!(ev.topic, "ime:retype");
    assert_eq!(ev.payload["reqId"], "req-1");
    assert!(!ev.payload["error"].as_str().unwrap().is_empty());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn run_program_policy_denies_shell_host_asks_unknown_and_allows_approved() {
    let (root, state) = temp_env("policy-program");

    // 1. Unapproved shell host interpreter must be Deny and not executed
    let denied_prog = concat!("power", "shell.exe");
    let denied = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-ps", denied_prog, ["-Command", "echo hi"], ""]),
    ));
    assert!(denied.ok);
    let denied_val = denied.result.unwrap();
    assert_eq!(denied_val["allowed"], false);
    assert_eq!(denied_val["decision"]["verdict"], "deny");

    // 2. Unapproved non-denied program must be Ask and not executed
    let asked = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-git", "git", ["--version"], ""]),
    ));
    assert!(asked.ok);
    let asked_val = asked.result.unwrap();
    assert_eq!(asked_val["allowed"], false);
    assert_eq!(asked_val["decision"]["verdict"], "ask");

    // 3. Approve program and verify execution is allowed and persists to trust-registry.json
    let approved = state.dispatch(&req("approveProgram", json!(["where.exe"])));
    assert!(approved.ok);
    assert!(root.join("trust-registry.json").exists());

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let allowed = state.dispatch(&req(
        "runProgramAsync",
        json!(["req-where", "where.exe", ["cmd.exe"], ""]),
    ));
    assert!(allowed.ok);
    let allowed_val = allowed.result.unwrap();
    assert_eq!(allowed_val["allowed"], true);
    assert_eq!(allowed_val["decision"]["verdict"], "allow");

    let ev = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("cli:result event");
    assert_eq!(ev.topic, "cli:result");
    assert_eq!(ev.payload["reqId"], "req-where");
    assert_eq!(ev.payload["result"]["exitCode"], 0);

    // 4. Policy audit log must record all 3 evaluations
    let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
    assert!(audit.ok);
    let entries = audit.result.unwrap();
    let arr = entries.as_array().expect("audit log array");
    assert!(arr.len() >= 3);
    assert_eq!(arr[0]["verdict"], "deny");
    assert_eq!(arr[1]["verdict"], "ask");
    assert_eq!(arr[2]["verdict"], "allow");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn cancel_llm_request_and_plugin_trust_and_theme_cache_rpc() {
    let (root, state) = temp_env("cancel-trust-theme");

    // cancelLLMRequest returns false for unknown id, true for active registered id
    let miss = state.dispatch(&req("cancelLLMRequest", json!(["nonexistent-req"])));
    assert!(miss.ok);
    assert_eq!(miss.result.unwrap(), false);

    let flag = state.ai_llm.llm_cancel.register("active-req-1");
    let hit = state.dispatch(&req("cancelLLMRequest", json!(["active-req-1"])));
    assert!(hit.ok);
    assert_eq!(hit.result.unwrap(), true);
    assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    state.ai_llm.llm_cancel.finish("active-req-1");

    // approvePlugin + setPluginDevMode
    let dev_before = state.dispatch(&req("setPluginDevMode", json!(["demo-plugin", true])));
    assert!(dev_before.ok);
    assert_eq!(dev_before.result.unwrap(), false);

    let approve = state.dispatch(&req("approvePlugin", json!(["demo-plugin", "deadbeef"])));
    assert!(approve.ok);
    let dev_after = state.dispatch(&req("setPluginDevMode", json!(["demo-plugin", true])));
    assert!(dev_after.ok);
    assert_eq!(dev_after.result.unwrap(), true);

    // approvePlugin with permissions + evaluatePluginLoad hash verification
    let perm_dir = root.join("plugins").join("perm-plugin");
    std::fs::create_dir_all(&perm_dir).unwrap();
    let v1_code = b"export default { id: 'perm-plugin', apiVersion: 1, permissions: ['llm', '*'], init() {} };";
    std::fs::write(perm_dir.join("plugin.js"), v1_code).unwrap();
    let eval_ask = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_ask.ok);
    let ask_val = eval_ask.result.unwrap();
    assert_eq!(ask_val["allowed"], false);
    assert_eq!(ask_val["verdict"], "ask");
    assert_eq!(ask_val["requestedPermissions"], json!(["llm"]));
    assert_eq!(ask_val["grantedPermissions"], json!([]));
    let sha1 = ask_val["sha256"].as_str().unwrap().to_string();

    let approve_perms = state.dispatch(&req(
        "approvePlugin",
        json!(["perm-plugin", sha1, ["llm", "*", "shell:git"]]),
    ));
    assert!(approve_perms.ok);

    let eval_ok = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_ok.ok);
    let ok_val = eval_ok.result.unwrap();
    assert_eq!(ok_val["allowed"], true);
    assert_eq!(ok_val["grantedPermissions"], json!(["llm", "shell:git"]));

    // revokePlugin removes trust and resets evaluatePluginLoad to ask
    let revoke_ok = state.dispatch(&req("revokePlugin", json!(["perm-plugin"])));
    assert!(revoke_ok.ok);
    assert_eq!(revoke_ok.result.unwrap(), true);
    let revoke_again = state.dispatch(&req("revokePlugin", json!(["perm-plugin"])));
    assert!(revoke_again.ok);
    assert_eq!(revoke_again.result.unwrap(), false);
    let eval_after_revoke = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_after_revoke.ok);
    let revoked_val = eval_after_revoke.result.unwrap();
    assert_eq!(revoked_val["allowed"], false);
    assert_eq!(revoked_val["verdict"], "ask");
    assert_eq!(revoked_val["grantedPermissions"], json!([]));
    // Re-approve so subsequent checks in this test keep working
    let reapprove_perms = state.dispatch(&req(
        "approvePlugin",
        json!(["perm-plugin", sha1, ["llm", "*", "shell:git"]]),
    ));
    assert!(reapprove_perms.ok);

    // Tampering plugin.js invalidates stored permissions and requires re-approval.
    std::fs::write(
        perm_dir.join("plugin.js"),
        b"export default { id: 'perm-plugin', init() { /* v2 */ } };",
    )
    .unwrap();
    let eval_tampered = state.dispatch(&req("evaluatePluginLoad", json!(["perm-plugin"])));
    assert!(eval_tampered.ok);
    let tampered_val = eval_tampered.result.unwrap();
    assert_eq!(tampered_val["allowed"], false);
    assert_eq!(tampered_val["verdict"], "ask");
    assert_eq!(tampered_val["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(tampered_val["grantedPermissions"], json!([]));

    // Multi-file plugin tampering: modifying sibling helper.js, nested module, or manifest.json
    // without editing plugin.js must invalidate trust across list_plugins, evaluatePluginLoad,
    // and evaluate_plugin_reload_policy.
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(demo_dir.join("nested")).unwrap();
    std::fs::write(
            demo_dir.join("plugin.js"),
            b"import { tag } from './helper.js'; export default { id: 'demo', apiVersion: 1, init() { return tag; } };",
        )
        .unwrap();
    std::fs::write(
        demo_dir.join("helper.js"),
        b"export const tag = 'v1-approved';",
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("nested").join("util.js"),
        b"export const v = 1;",
    )
    .unwrap();
    std::fs::write(
        demo_dir.join("manifest.json"),
        r#"{"permissions": ["llm"]}"#,
    )
    .unwrap();

    let demo_ask = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(demo_ask["verdict"], "ask");
    let demo_sha1 = demo_ask["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha1, ["llm"]])))
            .ok
    );

    let roots = crate::ext_store::ExtRoots::new(None, root.clone(), false);
    let demo_entry = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(demo_entry["grantedPermissions"], json!(["llm"]));
    assert_eq!(
        state
            .evaluate_plugin_reload_policy("demo", &demo_dir)
            .verdict,
        PolicyVerdict::Allow
    );

    // Overwrite helper.js without editing plugin.js
    std::fs::write(
        demo_dir.join("helper.js"),
        b"export const tag = 'v2-modified-unverified';",
    )
    .unwrap();
    let demo_entry_tampered = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(demo_entry_tampered["grantedPermissions"], json!([]));

    let demo_load_tampered = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(demo_load_tampered["allowed"], false);
    assert_eq!(demo_load_tampered["verdict"], "ask");
    assert_eq!(demo_load_tampered["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(demo_load_tampered["grantedPermissions"], json!([]));

    let demo_reload_tampered = state.evaluate_plugin_reload_policy("demo", &demo_dir);
    assert_eq!(demo_reload_tampered.verdict, PolicyVerdict::Ask);
    assert_eq!(demo_reload_tampered.rule_id, "plugin.reload.hash_changed");

    // Re-approve, then tamper nested/util.js and manifest.json
    let demo_sha2 = demo_load_tampered["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha2, ["llm"]])))
            .ok
    );
    std::fs::write(
        demo_dir.join("nested").join("util.js"),
        b"export const v = 2;",
    )
    .unwrap();
    let nested_tampered = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(nested_tampered["verdict"], "ask");
    assert_eq!(nested_tampered["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(nested_tampered["grantedPermissions"], json!([]));

    let demo_sha3 = nested_tampered["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha3, ["llm"]])))
            .ok
    );
    std::fs::write(
        demo_dir.join("manifest.json"),
        r#"{"permissions": ["llm", "pty"]}"#,
    )
    .unwrap();
    let manifest_tampered = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(manifest_tampered["verdict"], "ask");
    assert_eq!(manifest_tampered["ruleId"], "plugin.load.hash_mismatch");
    assert_eq!(manifest_tampered["grantedPermissions"], json!([]));

    // Dev-mode opt-in for an already-trusted plugin continues to allow edits without re-prompt.
    let demo_sha4 = manifest_tampered["sha256"].as_str().unwrap().to_string();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", demo_sha4, ["llm"]])))
            .ok
    );
    assert_eq!(
        state
            .dispatch(&req("setPluginDevMode", json!(["demo", true])))
            .result
            .unwrap(),
        true
    );
    std::fs::write(
        demo_dir.join("helper.js"),
        b"export const tag = 'v3-dev-mode';",
    )
    .unwrap();
    let dev_load = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(dev_load["allowed"], true);
    assert_eq!(dev_load["grantedPermissions"], json!(["llm"]));
    assert_eq!(
        state
            .evaluate_plugin_reload_policy("demo", &demo_dir)
            .verdict,
        PolicyVerdict::Allow
    );

    // saveQcThemeCache writes atomic JSON
    let saved = state.dispatch(&req(
        "saveQcThemeCache",
        json!([{ "theme": "dark", "bg": "#111111" }]),
    ));
    assert!(saved.ok);
    let raw = std::fs::read_to_string(root.join("qc-theme-cache.json")).unwrap();
    assert!(raw.contains("\"dark\""));

    // appendEditLedger respects opt-in general.editLedger (default false)
    let disabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"test-1","outcome":"accepted"}"#]),
    ));
    assert!(disabled.ok);
    assert_eq!(disabled.result.unwrap()["written"], false);
    assert!(!root.join("edit_ledger.jsonl").exists());

    let _ = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":true}}"#]),
    ));
    let enabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"test-2","outcome":"edited","edit_ratio":0.25}"#]),
    ));
    assert!(enabled.ok);
    assert_eq!(enabled.result.unwrap()["written"], true);
    let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
    assert!(ledger_raw.contains("\"test-2\""));

    // getNerveState empty default
    let nerve_empty = state.dispatch(&req("getNerveState", json!([])));
    assert!(nerve_empty.ok);
    let nerve_empty_res = nerve_empty.result.unwrap();
    assert_eq!(nerve_empty_res["tsv"], "");
    assert_eq!(nerve_empty_res["metaJson"], "{}");
    assert_eq!(nerve_empty_res["exists"], false);

    // saveNerveState invalid JSON errors
    let bad_meta = state.dispatch(&req("saveNerveState", json!(["a\tb", "{not-json"])));
    assert!(!bad_meta.ok);
    let bad_hist = state.dispatch(&req(
        "saveNerveState",
        json!(["a\tb", r#"{"v":1}"#, "{bad-hist"]),
    ));
    assert!(!bad_hist.ok);

    // saveNerveState -> getNerveState roundtrip + nerve_history.jsonl append
    let saved_nerve = state.dispatch(&req(
        "saveNerveState",
        json!([
            "id\tname\n1\talpha",
            r#"{"version":1,"count":1}"#,
            r#"{"ts":"2026-12-03T00:00:00Z","op":"save"}"#
        ]),
    ));
    assert!(saved_nerve.ok);
    assert_eq!(saved_nerve.result.unwrap()["saved"], true);

    let nerve_loaded = state.dispatch(&req("getNerveState", json!([])));
    assert!(nerve_loaded.ok);
    let nerve_loaded_res = nerve_loaded.result.unwrap();
    assert_eq!(nerve_loaded_res["tsv"], "id\tname\n1\talpha");
    assert_eq!(nerve_loaded_res["metaJson"], r#"{"version":1,"count":1}"#);
    assert_eq!(nerve_loaded_res["exists"], true);

    let history_raw = std::fs::read_to_string(root.join("nerve_history.jsonl")).unwrap();
    assert!(history_raw.contains(r#""op":"save""#));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn shell_pipe_rpc_enforces_policy_audit_and_evasion_blocks() {
    let (root, state) = temp_env("policy-shell-pipe");

    // 1. Unapproved shell syntax / cmd.exe built-in must be Deny on both sync and async.
    let sync_shell = state.dispatch(&req("runCommandFilter", json!(["echo hi", ""])));
    assert!(sync_shell.ok);
    let sync_shell_val = sync_shell.result.unwrap();
    assert_eq!(sync_shell_val["allowed"], false);
    assert_eq!(sync_shell_val["decision"]["verdict"], "deny");
    assert_eq!(sync_shell_val["decision"]["subject"], "cmd.exe");
    assert_eq!(sync_shell_val["exitCode"], 126);

    let async_shell = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["req-shell", "findstr a | sort", "a\nb\n"]),
    ));
    assert!(async_shell.ok);
    let async_shell_val = async_shell.result.unwrap();
    assert_eq!(async_shell_val["allowed"], false);
    assert_eq!(async_shell_val["decision"]["verdict"], "deny");
    assert_eq!(async_shell_val["decision"]["subject"], "cmd.exe");

    // 2. Unapproved direct program must be Ask and not executed.
    let ask_sync = state.dispatch(&req(
        "runCommandFilter",
        json!(["findstr /i world", "hello\nworld\n"]),
    ));
    assert!(ask_sync.ok);
    let ask_sync_val = ask_sync.result.unwrap();
    assert_eq!(ask_sync_val["allowed"], false);
    assert_eq!(ask_sync_val["decision"]["verdict"], "ask");
    assert_eq!(ask_sync_val["decision"]["subject"], "findstr");

    // 3. Blocklist-evasion inputs must be rejected even before or after approval.
    let evasion_caret = state.dispatch(&req("runCommandFilter", json!(["f^ormat C:", ""])));
    assert!(evasion_caret.ok);
    let evasion_caret_val = evasion_caret.result.unwrap();
    assert_eq!(evasion_caret_val["allowed"], false);
    assert_eq!(evasion_caret_val["decision"]["verdict"], "deny");

    let _ = state.dispatch(&req("approveProgram", json!(["format"])));
    let evasion_ws = state.dispatch(&req("runCommandFilter", json!(["format  C:", ""])));
    assert!(evasion_ws.ok);
    let evasion_ws_val = evasion_ws.result.unwrap();
    assert_eq!(evasion_ws_val["allowed"], false);
    assert_eq!(evasion_ws_val["exitCode"], 126);

    // 4. Explicitly approved direct program executes on both sync and async without cmd.exe.
    let approved = state.dispatch(&req("approveProgram", json!(["findstr"])));
    assert!(approved.ok);

    let ok_sync = state.dispatch(&req(
        "runCommandFilter",
        json!(["findstr /i world", "hello\nworld\nbye\n"]),
    ));
    assert!(ok_sync.ok);
    let ok_sync_val = ok_sync.result.unwrap();
    assert_eq!(ok_sync_val["exitCode"], 0);
    assert!(ok_sync_val["output"].as_str().unwrap().contains("world"));

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));
    let ok_async = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["req-findstr", "findstr /i world", "hello\nworld\nbye\n"]),
    ));
    assert!(ok_async.ok);
    let ok_async_val = ok_async.result.unwrap();
    assert_eq!(ok_async_val["allowed"], true);
    assert_eq!(ok_async_val["decision"]["verdict"], "allow");

    let ev = rx.recv_timeout(Duration::from_secs(5)).expect("cli:result");
    assert_eq!(ev.topic, "cli:result");
    assert_eq!(ev.payload["reqId"], "req-findstr");
    assert_eq!(ev.payload["result"]["exitCode"], 0);
    assert!(ev.payload["result"]["output"]
        .as_str()
        .unwrap()
        .contains("world"));

    // 5. Policy audit log must record all shell pipe evaluations.
    let audit = state.dispatch(&req("getPolicyAuditLog", json!([])));
    assert!(audit.ok);
    let entries = audit.result.unwrap();
    let arr = entries.as_array().expect("audit log array");
    assert!(
        arr.len() >= 6,
        "expected >= 6 audit entries, got {}",
        arr.len()
    );
    assert_eq!(arr[0]["verdict"], "deny");
    assert_eq!(arr[1]["verdict"], "deny");
    assert_eq!(arr[2]["verdict"], "ask");
    assert_eq!(arr[3]["verdict"], "deny");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_prepare_worktree_is_denied_when_allow_pty_is_false() {
    let (root, state) = temp_env("pty-prepare-worktree-pty-policy");
    let denied = state.dispatch(&req(
        "ptyPrepareWorktree",
        json!([root.to_string_lossy(), "wt-1"]),
    ));
    assert!(
        !denied.ok,
        "ptyPrepareWorktree must be blocked when allow_pty is false"
    );
    let err = denied.error.unwrap_or_default();
    assert!(
        err.contains("PTY denied by policy"),
        "unexpected error message: {err}"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_prepare_worktree_is_denied_when_git_is_unapproved() {
    let (root, state) = temp_env("pty-prepare-worktree-git-policy");
    let approved_pty = state.dispatch(&req("approvePty", json!([])));
    assert!(
        approved_pty.ok,
        "approvePty must succeed: {:?}",
        approved_pty.error
    );

    let denied = state.dispatch(&req(
        "ptyPrepareWorktree",
        json!([root.to_string_lossy(), "wt-1"]),
    ));
    assert!(
        !denied.ok,
        "ptyPrepareWorktree must be blocked when git is not approved"
    );
    let err = denied.error.unwrap_or_default();
    assert!(
        err.contains("command blocked by policy"),
        "unexpected error message: {err}"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_prepare_worktree_rejects_unc_and_device_paths() {
    let (root, state) = temp_env("pty-prepare-worktree-path-validation");
    assert!(state.dispatch(&req("approvePty", json!([]))).ok);
    assert!(state.dispatch(&req("approveProgram", json!(["git"]))).ok);

    for target in [
        r"\\127.0.0.1\share\repo",
        "//127.0.0.1/share/repo",
        r"/\127.0.0.1/share/repo",
        r"\\?\C:\Windows",
        r"\\.\pipe\test",
        r"\??\C:\Windows",
        r"C:\repo:stream",
    ] {
        let res = state.dispatch(&req("ptyPrepareWorktree", json!([target, "wt-1"])));
        assert!(!res.ok, "ptyPrepareWorktree must reject {target}");
    }

    let allowed = state.dispatch(&req(
        "ptyPrepareWorktree",
        json!([root.to_string_lossy(), "wt-1"]),
    ));
    assert!(
        allowed.ok,
        "ptyPrepareWorktree must allow approved local dir: {:?}",
        allowed.error
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn open_and_reveal_path_rpc_rejects_unc_device_and_executable_targets() {
    let (root, state) = temp_env("anchor-path-validation");

    for target in [
        r"\\127.0.0.1\share\marker.txt",
        "//127.0.0.1/share/marker.txt",
        r"\\?\C:\Windows\win.ini",
        r"C:\Windows\System32\notepad.exe",
        "./marker.cmd",
        "script.bat.",
        r"C:\notes\doc.txt:stream",
    ] {
        let res = state.dispatch(&req("openPath", json!([target, root.to_string_lossy()])));
        assert!(!res.ok, "openPath must reject {target}");
    }

    for target in [
        "./inert-marker.chm",
        "./inert-marker.msix",
        "./inert-marker.diagcab",
        "./inert-marker.settingcontent-ms",
        "./inert-marker.search-ms",
        "./inert-marker.library-ms",
        "./inert-marker.sct",
    ] {
        let res = state.dispatch(&req("openPath", json!([target, root.to_string_lossy()])));
        assert!(!res.ok, "openPath must reject {target}");
        assert!(
            res.error
                .as_deref()
                .is_some_and(|e| e.contains("refused to open executable or script")),
            "openPath must reject {target} with executable/script error, got: {:?}",
            res.error
        );
    }

    for target in [
        r"\\127.0.0.1\share\marker.txt",
        "//127.0.0.1/share/marker.txt",
        r"\\.\pipe\test",
    ] {
        let res = state.dispatch(&req("revealPath", json!([target, root.to_string_lossy()])));
        assert!(!res.ok, "revealPath must reject {target}");
    }

    // UNC noteDir combined with relative path must also be rejected
    let unc_base = state.dispatch(&req("openPath", json!(["./note.md", r"\\127.0.0.1\share"])));
    assert!(!unc_base.ok);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn read_file_by_path_rpc_rejects_unc_device_and_ads_paths() {
    let (root, state) = temp_env("read-file-by-path-validation");

    for target in [
        r"\\host\share\doc.md",
        "//host/share/doc.md",
        r"/\host/share/doc.md",
        r"\/host/share/doc.md",
        r"\\?\C:\doc.md",
        r"\\.\pipe\test",
        r"\??\C:\doc.md",
        r"C:\doc.md:stream",
        "C:\\notes\\doc\0.md",
    ] {
        let res = state.dispatch(&req("readFileByPath", json!([target])));
        assert!(!res.ok, "readFileByPath must reject {target}");
    }

    // Valid local file still succeeds
    let local_note = root.join("local.md");
    std::fs::write(&local_note, "# Local Note\n").expect("write local note");
    let ok_res = state.dispatch(&req(
        "readFileByPath",
        json!([local_note.to_string_lossy()]),
    ));
    assert!(
        ok_res.ok,
        "readFileByPath must allow valid local file: {:?}",
        ok_res.error
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn check_files_disk_sig_computes_sigs_isolates_errors_and_caches_by_stamp() {
    let (root, state) = temp_env("check-files-disk-sig");
    let notes_dir = root.join("notes");
    std::fs::create_dir_all(&notes_dir).expect("mkdir notes");

    let utf8_path = notes_dir.join("utf8.md");
    let crlf_path = notes_dir.join("crlf.md");
    let sjis_path = notes_dir.join("sjis.md");
    let missing_path = notes_dir.join("missing.md");

    let utf8_text = "# Hello\nWorld 日本語\n";
    let crlf_text = "line1\r\nline2\r\n";
    let sjis_text = "Shift_JIS メモ\n二行目";

    std::fs::write(&utf8_path, utf8_text.as_bytes()).expect("write utf8");
    std::fs::write(&crlf_path, crlf_text.as_bytes()).expect("write crlf");
    NoteFileStore::write_atomic_no_sig(&sjis_path, sjis_text, "Shift_JIS").expect("write sjis");

    let batch = vec![
        utf8_path.to_string_lossy().to_string(),
        crlf_path.to_string_lossy().to_string(),
        sjis_path.to_string_lossy().to_string(),
        missing_path.to_string_lossy().to_string(),
        r"\\host\share\evil.md".to_string(),
        String::new(),
    ];

    let active_dir_before = state
        .workspace
        .active_note_dir
        .lock()
        .expect("active_note_dir mutex")
        .clone();

    let res1 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
    assert!(res1.ok, "batch RPC must succeed: {:?}", res1.error);
    let items1 = res1
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items1.len(), 6);

    assert_eq!(items1[0]["ok"], json!(true));
    assert_eq!(items1[0]["sig"], json!(cyrb53_utf16_sig(utf8_text)));
    assert!(items1[0].get("content").is_none());

    assert_eq!(items1[1]["ok"], json!(true));
    assert_eq!(items1[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
    assert!(items1[1].get("content").is_none());

    assert_eq!(items1[2]["ok"], json!(true));
    assert_eq!(items1[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));

    assert_eq!(items1[3]["ok"], json!(false));
    assert_eq!(items1[4]["ok"], json!(false));
    assert_eq!(items1[5]["ok"], json!(false));

    // Background disk verification must not mutate active_note_dir.
    let active_dir_after = state
        .workspace
        .active_note_dir
        .lock()
        .expect("active_note_dir mutex")
        .clone();
    assert_eq!(active_dir_before, active_dir_after);

    // Exactly 3 valid files were read on the first call.
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        3
    );

    // Second call with unchanged files hits FileStamp cache (0 additional reads).
    let res2 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
    assert!(res2.ok);
    let items2 = res2
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items2[0]["sig"], json!(cyrb53_utf16_sig(utf8_text)));
    assert_eq!(items2[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
    assert_eq!(items2[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        3,
        "unchanged files must hit FileStamp cache without re-reading"
    );

    // Modify one file (changing length so FileStamp always changes) -> only that file re-reads.
    let updated_utf8 = "# Hello\nWorld 日本語 — modified!\n";
    std::fs::write(&utf8_path, updated_utf8.as_bytes()).expect("rewrite utf8");
    let res3 = state.dispatch(&req("checkFilesDiskSig", json!([&batch])));
    assert!(res3.ok);
    let items3 = res3
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items3[0]["sig"], json!(cyrb53_utf16_sig(updated_utf8)));
    assert_eq!(items3[1]["sig"], json!(cyrb53_utf16_sig(crlf_text)));
    assert_eq!(items3[2]["sig"], json!(cyrb53_utf16_sig(sjis_text)));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        4,
        "only the modified file should trigger a re-read"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn check_files_disk_sig_caps_batch_and_bounds_cache() {
    let (root, state) = temp_env("check-files-disk-sig-bounds");
    let notes_dir = root.join("notes");
    std::fs::create_dir_all(&notes_dir).expect("mkdir notes");

    let mut all_paths = Vec::with_capacity(140);
    for i in 0..140 {
        let p = notes_dir.join(format!("note_{i:03}.md"));
        std::fs::write(&p, format!("note body {i}\n")).expect("write note");
        all_paths.push(p.to_string_lossy().to_string());
    }

    // Single batch with >30 paths is capped at 30.
    let res_over = state.dispatch(&req("checkFilesDiskSig", json!([&all_paths[..35]])));
    assert!(res_over.ok);
    let items_over = res_over
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("result array");
    assert_eq!(items_over.len(), MAX_CHECK_FILES_DISK_SIG_BATCH);

    // Checking all 140 files across batches keeps cache bounded at MAX_CACHED_DISK_SIGS (128).
    for chunk in all_paths.chunks(MAX_CHECK_FILES_DISK_SIG_BATCH) {
        let res = state.dispatch(&req("checkFilesDiskSig", json!([chunk])));
        assert!(res.ok);
    }
    let cache_len = state
        .workspace
        .disk_sig_cache
        .lock()
        .expect("disk_sig_cache mutex")
        .len();
    assert_eq!(cache_len, MAX_CACHED_DISK_SIGS);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn scan_folder_entries_matches_read_note_and_is_faster_on_large_files() {
    let (root, _) = temp_env("scan-folder-large");
    let scan_dir = root.join("notes");
    std::fs::create_dir_all(&scan_dir).expect("mkdir notes");

    // Create 20 large (~1 MB) notes across UTF-8, Shift_JIS, and UTF-16LE.
    let filler_line = "lorem ipsum dolor sit amet consectetur adipiscing elit 0123456789\n";
    let filler = filler_line.repeat(16_000); // ~1 MB
    let mut paths = Vec::new();
    for i in 0..20 {
        let file_path = scan_dir.join(format!("note_{i:02}.md"));
        match i % 3 {
            0 => {
                let content = format!("\n  # Large UTF-8 Note {i} 日本語見出し  \n{filler}");
                std::fs::write(&file_path, content.as_bytes()).expect("write utf8");
            }
            1 => {
                let content = format!("\r\n  Shift_JIS Large Note {i} 見出し\r\n{filler}");
                NoteFileStore::write_atomic_no_sig(&file_path, &content, "Shift_JIS")
                    .expect("write sjis");
            }
            _ => {
                let content = format!("\n  UTF-16LE Large Note {i} 見出し\n{filler}");
                let mut raw = vec![0xFF, 0xFE];
                for u in content.encode_utf16() {
                    raw.extend_from_slice(&u.to_le_bytes());
                }
                std::fs::write(&file_path, raw).expect("write utf16le");
            }
        }
        paths.push(file_path);
    }

    // Baseline: full-file NoteFileStore::read_note + snippet extraction
    let baseline_start = std::time::Instant::now();
    let mut expected_snippets = Vec::with_capacity(paths.len());
    for p in &paths {
        let loaded = NoteFileStore::read_note(p).expect("read_note baseline");
        let snippet: String = loaded
            .content
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .chars()
            .take(120)
            .collect();
        expected_snippets.push(snippet);
    }
    let baseline_elapsed = baseline_start.elapsed();

    // Bounded prefix scan via scan_folder_entries
    let scan_start = std::time::Instant::now();
    let entries = scan_folder_entries(&scan_dir);
    let scan_elapsed = scan_start.elapsed();

    assert_eq!(entries.len(), paths.len());
    for (entry, expected) in entries.iter().zip(expected_snippets.iter()) {
        assert_eq!(&entry.snippet, expected);
    }
    assert!(
            scan_elapsed < baseline_elapsed,
            "expected bounded prefix scan ({scan_elapsed:?}) to be faster than full read_note ({baseline_elapsed:?})"
        );

    let _ = std::fs::remove_dir_all(root);
}

const KNOWN_BLOCKING_RPC_METHODS: &[&str] = &[
    // Unbounded modal dialogs (7)
    "openFile",
    "openFolder",
    "saveFileAs",
    "exportPlainTextAs",
    "printPickPdfPath",
    "ptyPickFolder",
    "pickFilePath",
    // Blocking network, subprocess, compute, and long CDP calls (10)
    "detectLLMProvider",
    "fetchModels",
    "checkAppUpdate",
    "runCommandFilter",
    "extractPiiSpans",
    "semanticUpdate",
    "transcribeVoiceCache",
    "printPreview",
    "printSavePdf",
    "printSystem",
    // Blocking terminal startup, Git worktree, recursive folder scan, shell open/reveal, and asset writes (11)
    "ptyStart",
    "ptyStartWithOptions",
    "ptyLaunchElevated",
    "ptyPrepareWorktree",
    "scanFolderFiles",
    "saveAsset",
    "importAssetFile",
    "openPath",
    "openExternal",
    "revealPath",
    "showInFileExplorer",
    // Plugin directory hashing (1)
    "evaluatePluginLoad",
    // Heavy audio, clipboard, drawing sync, and cleanup calls (10)
    "startMeetingRecording",
    "abortMeetingRecording",
    "copyPNGToClipboard",
    "saveImageDrawing",
    "removePiiFilter",
    "removeGhost",
    "removeDecision",
    "removeDiagram",
    "removeSpeechPart",
    "discardAllVoiceCaches",
];

#[test]
fn classify_rpc_lane_routes_blocking_and_fast_methods() {
    assert_eq!(KNOWN_BLOCKING_RPC_METHODS.len(), 39);
    for method in KNOWN_BLOCKING_RPC_METHODS {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Blocking,
            "expected {method} to classify as RpcLane::Blocking"
        );
    }
    assert_eq!(
        classify_rpc_lane("unknownFutureMethod"),
        RpcLane::Blocking,
        "expected unknownFutureMethod to default to RpcLane::Blocking"
    );
    assert_eq!(
        classify_rpc_lane(""),
        RpcLane::Blocking,
        "expected empty method name to default to RpcLane::Blocking"
    );

    for method in lane_methods(RpcLane::Session) {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Session,
            "expected {method} to classify as RpcLane::Session"
        );
    }

    for method in lane_methods(RpcLane::Io) {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Io,
            "expected {method} to classify as RpcLane::Io"
        );
    }

    for method in lane_methods(RpcLane::Search) {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Search,
            "expected {method} to classify as RpcLane::Search"
        );
    }

    let disk_probe_search_methods = [
        "ptyAvailablePresets",
        "ptyDetectGate",
        "ptySuggestDirs",
        "getPiiModelStatus",
        "getGhostStatus",
        "getLiteStatus",
        "getDecisionStatus",
        "getSpeechStatus",
        "validateWhisperModelFile",
        "listVoiceCaches",
    ];
    for method in disk_probe_search_methods {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Search,
            "expected disk/PATH probe method {method} to classify as RpcLane::Search"
        );
    }

    let disk_write_io_methods = [
        "saveConfig",
        "saveNerveState",
        "saveQcThemeCache",
        "approvePlugin",
        "setPluginDevMode",
        "approveProgram",
        "approvePty",
        "installSendToShortcut",
        "uninstallSendToShortcut",
        "keepVoiceCache",
        "discardVoiceCache",
    ];
    for method in disk_write_io_methods {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Io,
            "expected disk-writing method {method} to classify as RpcLane::Io"
        );
    }

    let fast_methods = [
        "readFileByPath",
        "ptyWrite",
        "ptyResize",
        "ptyClose",
        "setIMEMode",
        "getConfig",
        "getSession",
        "getAppVersion",
        "uiReady",
        "getScrapDir",
        "cancelCommandFilter",
        "cancelLLMRequest",
    ];
    for method in fast_methods {
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Fast,
            "expected {method} to classify as RpcLane::Fast"
        );
    }
}

#[test]
fn save_qc_theme_cache_writes_without_sync_all_while_save_config_syncs() {
    let (root, state) = temp_env("qc-theme-cache-nosync");

    syki_core::storage::atomic::reset_sync_all_count();
    let saved = state.dispatch(&req(
        "saveQcThemeCache",
        json!([{ "theme": "dark", "bg": "#111111" }]),
    ));
    assert!(
        saved.ok,
        "saveQcThemeCache should succeed: {:?}",
        saved.error
    );
    assert_eq!(
        syki_core::storage::atomic::sync_all_count(),
        0,
        "saveQcThemeCache must use write_atomic_bytes_nosync without calling file.sync_all()"
    );
    let raw = std::fs::read_to_string(root.join("qc-theme-cache.json"))
        .expect("qc-theme-cache.json should be written");
    assert!(raw.contains("\"dark\""));
    assert!(raw.contains("\"#111111\""));

    // Verify durable user-critical state writes still invoke file.sync_all().
    syki_core::storage::atomic::reset_sync_all_count();
    let cfg_saved = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":false}}"#]),
    ));
    assert!(
        cfg_saved.ok,
        "saveConfig should succeed: {:?}",
        cfg_saved.error
    );
    assert!(
        syki_core::storage::atomic::sync_all_count() > 0,
        "saveConfig must preserve file.sync_all() durability"
    );
}

#[test]
fn fast_rpc_allowlist_is_distinct_and_excludes_all_blocking_methods() {
    let fast_methods = lane_methods(RpcLane::Fast);
    let session_methods = lane_methods(RpcLane::Session);
    let io_methods = lane_methods(RpcLane::Io);
    let search_methods = lane_methods(RpcLane::Search);

    let mut seen = std::collections::HashSet::with_capacity(fast_methods.len());
    for method in fast_methods {
        assert!(
            seen.insert(method),
            "duplicate method in Fast lane routes: {method}"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Fast,
            "expected allowlisted method {method} to classify as RpcLane::Fast"
        );
    }

    let mut session_seen = std::collections::HashSet::with_capacity(session_methods.len());
    for method in session_methods {
        assert!(
            session_seen.insert(method),
            "duplicate method in Session lane routes: {method}"
        );
        assert!(
            !seen.contains(method),
            "session-lane method {method} must not appear in Fast lane routes"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Session,
            "expected session-lane method {method} to classify as RpcLane::Session"
        );
    }

    let mut io_seen = std::collections::HashSet::with_capacity(io_methods.len());
    for method in io_methods {
        assert!(
            io_seen.insert(method),
            "duplicate method in Io lane routes: {method}"
        );
        assert!(
            !seen.contains(method),
            "io-lane method {method} must not appear in Fast lane routes"
        );
        assert!(
            !session_seen.contains(method),
            "io-lane method {method} must not appear in Session lane routes"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Io,
            "expected io-lane method {method} to classify as RpcLane::Io"
        );
    }

    let mut search_seen = std::collections::HashSet::with_capacity(search_methods.len());
    for method in search_methods {
        assert!(
            search_seen.insert(method),
            "duplicate method in Search lane routes: {method}"
        );
        assert!(
            !seen.contains(method),
            "search-lane method {method} must not appear in Fast lane routes"
        );
        assert!(
            !session_seen.contains(method),
            "search-lane method {method} must not appear in Session lane routes"
        );
        assert!(
            !io_seen.contains(method),
            "search-lane method {method} must not appear in Io lane routes"
        );
        assert_eq!(
            classify_rpc_lane(method),
            RpcLane::Search,
            "expected search-lane method {method} to classify as RpcLane::Search"
        );
    }

    let disk_probe_search_methods = [
        "ptyAvailablePresets",
        "ptyDetectGate",
        "ptySuggestDirs",
        "getPiiModelStatus",
        "getGhostStatus",
        "getLiteStatus",
        "getDecisionStatus",
        "getSpeechStatus",
        "validateWhisperModelFile",
        "listVoiceCaches",
    ];
    for method in disk_probe_search_methods {
        assert!(
            search_seen.contains(method),
            "disk/PATH probe method {method} must appear in Search lane routes"
        );
        assert!(
            !seen.contains(method),
            "disk/PATH probe method {method} must not appear in Fast lane routes"
        );
    }

    assert_eq!(KNOWN_BLOCKING_RPC_METHODS.len(), 39);
    for &blocking in KNOWN_BLOCKING_RPC_METHODS {
        assert!(
            !seen.contains(blocking),
            "blocking method {blocking} must not appear in Fast lane routes"
        );
        assert!(
            !session_seen.contains(blocking),
            "blocking method {blocking} must not appear in Session lane routes"
        );
        assert!(
            !io_seen.contains(blocking),
            "blocking method {blocking} must not appear in Io lane routes"
        );
        assert!(
            !search_seen.contains(blocking),
            "blocking method {blocking} must not appear in Search lane routes"
        );
    }
}

#[test]
fn append_edit_ledger_uses_cached_flag_updated_by_save_config() {
    let (root, state) = temp_env("edit-ledger-cache");

    // Disabled by default without reading config.json.
    let disabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"disabled-1"}"#]),
    ));
    assert!(disabled.ok);
    assert_eq!(disabled.result.as_ref().unwrap()["written"], false);
    assert_eq!(disabled.result.as_ref().unwrap()["reason"], "disabled");

    // Toggling general.editLedger=true via saveConfig updates the in-memory cache immediately.
    let saved_on = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":true}}"#]),
    ));
    assert!(saved_on.ok);

    // Remove config.json on disk to prove appendEditLedger does not call load_resolved_json().
    let _ = std::fs::remove_file(root.join("config.json"));
    let enabled = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"cached-on-1"}"#]),
    ));
    assert!(enabled.ok);
    assert_eq!(enabled.result.as_ref().unwrap()["written"], true);

    // Second append reuses cached dir-ready flag and appends cleanly.
    let enabled2 = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"cached-on-2"}"#]),
    ));
    assert!(enabled2.ok);
    assert_eq!(enabled2.result.as_ref().unwrap()["written"], true);
    let ledger_raw = std::fs::read_to_string(root.join("edit_ledger.jsonl")).unwrap();
    assert!(ledger_raw.contains("cached-on-1"));
    assert!(ledger_raw.contains("cached-on-2"));

    // Toggling general.editLedger=false via saveConfig disables appends immediately.
    let saved_off = state.dispatch(&req(
        "saveConfig",
        json!([r#"{"general":{"editLedger":false}}"#]),
    ));
    assert!(saved_off.ok);
    let disabled_again = state.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"disabled-2"}"#]),
    ));
    assert!(disabled_again.ok);
    assert_eq!(disabled_again.result.as_ref().unwrap()["written"], false);

    // Initializing a fresh CoreState picks up persisted general.editLedger=true from config.json.
    std::fs::write(
        root.join("config.json"),
        r#"{"general":{"editLedger":true}}"#,
    )
    .unwrap();
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state2 = CoreState::new(env, None);
    let _ = std::fs::remove_file(root.join("config.json"));
    let from_init = state2.dispatch(&req(
        "appendEditLedger",
        json!([r#"{"v":1,"id":"init-on-1"}"#]),
    ));
    assert!(from_init.ok);
    assert_eq!(from_init.result.as_ref().unwrap()["written"], true);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn rpc_err_coded_attaches_structured_code_in_result() {
    let resp = RpcResponse::err_coded(
        "req-1",
        "FILE_READ_FAILED",
        "readFileByPath failed: not found",
    );
    assert!(!resp.ok);
    assert_eq!(
        resp.error.as_deref(),
        Some("readFileByPath failed: not found")
    );
    let result = resp.result.expect("structured detail must be present");
    assert_eq!(result["code"], "FILE_READ_FAILED");
    assert_eq!(
        classify_file_io_error(
            "readFileByPath failed: Access is denied",
            "FILE_READ_FAILED"
        ),
        "FILE_PERMISSION_DENIED"
    );
    assert_eq!(
        classify_file_io_error(
            "readFileByPath failed: The system cannot find the file",
            "FILE_READ_FAILED"
        ),
        "FILE_NOT_FOUND"
    );
}

#[test]
fn classify_storage_error_tags_io_variants() {
    let perm = StorageError::Io(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "access denied",
    ));
    assert_eq!(classify_storage_error(&perm), "permission_denied");
    assert!(format_save_error("saveFile failed", &perm)
        .starts_with("[permission_denied] saveFile failed:"));

    let not_found = StorageError::Io(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "missing dir",
    ));
    assert_eq!(classify_storage_error(&not_found), "not_found");

    let sharing_locked = StorageError::Io(std::io::Error::from_raw_os_error(32));
    assert_eq!(classify_storage_error(&sharing_locked), "locked");
    let lock_violation = StorageError::Io(std::io::Error::from_raw_os_error(33));
    assert_eq!(classify_storage_error(&lock_violation), "locked");
    let would_block = StorageError::Io(std::io::Error::new(std::io::ErrorKind::WouldBlock, "busy"));
    assert_eq!(classify_storage_error(&would_block), "locked");

    let win_disk_full = StorageError::Io(std::io::Error::from_raw_os_error(112));
    assert_eq!(classify_storage_error(&win_disk_full), "disk_full");
    let win_handle_disk_full = StorageError::Io(std::io::Error::from_raw_os_error(39));
    assert_eq!(classify_storage_error(&win_handle_disk_full), "disk_full");
    let unix_enospc = StorageError::Io(std::io::Error::from_raw_os_error(28));
    assert_eq!(classify_storage_error(&unix_enospc), "disk_full");

    let generic = StorageError::Io(std::io::Error::other("boom"));
    assert_eq!(classify_storage_error(&generic), "io");
    let watch = StorageError::Watch("watcher failed".to_string());
    assert_eq!(classify_storage_error(&watch), "io");
    let lossy = StorageError::EncodingLossy {
        encoding: "Shift_JIS".to_string(),
    };
    assert_eq!(classify_storage_error(&lossy), "encoding_lossy");
    assert!(format_save_error("saveFile failed", &lossy)
        .starts_with("[encoding_lossy] saveFile failed:"));
}

#[test]
fn save_rpc_handlers_return_tagged_errors_for_readonly_and_locked_files() {
    let (root, state) = temp_env("save-err-tags");

    // Read-only target file -> [permission_denied] on Windows
    let ro_path = root.join("readonly.md");
    std::fs::write(&ro_path, "initial").expect("seed readonly file");
    let mut perms = std::fs::metadata(&ro_path).expect("meta").permissions();
    perms.set_readonly(true);
    std::fs::set_permissions(&ro_path, perms).expect("set readonly");

    let res_ro_plain = state.dispatch(&req(
        "saveFile",
        json!([ro_path.to_string_lossy(), "updated", "UTF-8"]),
    ));
    let res_ro_checked = state.dispatch(&req(
        "saveFileChecked",
        json!([ro_path.to_string_lossy(), "updated", "UTF-8", ""]),
    ));
    // Restore writable bit before assertions so cleanup always succeeds
    if let Ok(meta) = std::fs::metadata(&ro_path) {
        let mut p = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        p.set_readonly(false);
        let _ = std::fs::set_permissions(&ro_path, p);
    }
    assert!(!res_ro_plain.ok, "saveFile to read-only file must fail");
    let ro_plain_err = res_ro_plain.error.unwrap_or_default();
    assert!(
        ro_plain_err.starts_with("[permission_denied] saveFile failed:"),
        "expected [permission_denied] tag on saveFile, got: {ro_plain_err}"
    );
    assert!(
        !res_ro_checked.ok,
        "saveFileChecked to read-only file must fail"
    );
    let ro_checked_err = res_ro_checked.error.unwrap_or_default();
    assert!(
        ro_checked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
        "expected [permission_denied] tag on saveFileChecked, got: {ro_checked_err}"
    );

    // Exclusively locked and read-shared locked files on Windows -> [locked]
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        for (name, share_mode) in [
            ("locked_exclusive.md", 0u32),
            ("locked_read_shared.md", 1u32),
        ] {
            let locked_path = root.join(name);
            std::fs::write(&locked_path, "initial").expect("seed locked file");
            let _guard = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(share_mode)
                .open(&locked_path)
                .expect("open locked file");
            let res_locked = state.dispatch(&req(
                "saveFileChecked",
                json!([locked_path.to_string_lossy(), "updated", "UTF-8", ""]),
            ));
            assert!(!res_locked.ok, "write to locked file ({name}) must fail");
            let locked_err = res_locked.error.unwrap_or_default();
            assert!(
                locked_err.starts_with("[locked] saveFileChecked write failed:")
                    || locked_err.starts_with("[permission_denied] saveFileChecked write failed:"),
                "expected [locked] or [permission_denied] tag for {name}, got: {locked_err}"
            );
        }
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn resolve_dropped_file_in_dirs_rejects_traversal_absolute_and_unc_dirs() {
    let (root, _) = temp_env("dropped-hardening");
    let allowed_dir = root.join("allowed");
    std::fs::create_dir_all(&allowed_dir).expect("mkdir allowed");
    let valid_file = allowed_dir.join("note.md");
    std::fs::write(&valid_file, "hello").expect("write valid file");
    let outside_file = root.join("outside-drop-canary.txt");
    std::fs::write(&outside_file, "outside").expect("write outside file");

    let allowed_str = allowed_dir.to_string_lossy().into_owned();
    assert_eq!(
        resolve_dropped_file_in_dirs("note.md", 0, &allowed_str),
        valid_file.to_string_lossy()
    );
    assert!(resolve_dropped_file_in_dirs("../outside.txt", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("../outside-drop-canary.txt", 0, &allowed_str).is_empty());
    assert!(
        resolve_dropped_file_in_dirs(r"..\outside-drop-canary.txt", 0, &allowed_str).is_empty()
    );
    assert!(
        resolve_dropped_file_in_dirs(&outside_file.to_string_lossy(), 0, &allowed_str,).is_empty()
    );
    assert!(resolve_dropped_file_in_dirs(r"C:\outside.txt", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("/etc/passwd", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("note.md:stream", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("..", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs(".", 0, &allowed_str).is_empty());
    assert!(resolve_dropped_file_in_dirs("note.md", 0, r"\\127.0.0.1\share\marker").is_empty());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn filesystem_rpc_handlers_reject_unc_device_and_ads_paths() {
    let (root, state) = temp_env("rpc-path-validation");
    let bad_paths = [
        r"\\127.0.0.1\share\marker",
        r"\\?\C:\note.md",
        r"C:\notes\doc.md:stream",
    ];

    for bad in bad_paths {
        let cases: [(&str, Value); 16] = [
            ("scanFolderFiles", json!([bad])),
            ("saveFile", json!([bad, "body", "UTF-8"])),
            ("saveFileChecked", json!([bad, "body", "UTF-8", ""])),
            ("saveFileCheckedAsync", json!([bad, "body", "UTF-8", ""])),
            (
                "createNoteInFolder",
                json!(["body", "UTF-8", "note.md", bad]),
            ),
            ("resolveDroppedFile", json!(["note.md", 0, 0, bad])),
            ("watchActiveFile", json!([bad])),
            ("searchScraps", json!(["query", 10, "", [bad]])),
            ("scrapFilterOptions", json!([[bad]])),
            ("printSavePdf", json!([{}, bad])),
            ("validateWhisperModelFile", json!([bad])),
            ("transcribeVoiceCache", json!([bad, "{}"])),
            ("retryVoiceCacheAsync", json!(["req-1", bad, "{}"])),
            ("keepVoiceCache", json!([bad])),
            ("discardVoiceCache", json!([bad])),
            ("ptyDetectGate", json!([bad])),
        ];
        for (method, params) in cases {
            let resp = state.dispatch(&req(method, params));
            assert!(
                !resp.ok,
                "expected {method} to reject invalid path {bad:?}, got ok: {:?}",
                resp.result
            );
        }
    }

    // Voice cache RPC handlers also reject valid local paths outside voice-cache.
    let outside = root.join("outside.wav");
    std::fs::write(&outside, b"outside").expect("write outside");
    let outside_str = outside.to_string_lossy().into_owned();
    for (method, params) in [
        ("transcribeVoiceCache", json!([&outside_str, "{}"])),
        ("retryVoiceCacheAsync", json!(["req-2", &outside_str, "{}"])),
        ("keepVoiceCache", json!([&outside_str])),
        ("discardVoiceCache", json!([&outside_str])),
    ] {
        let resp = state.dispatch(&req(method, params));
        assert!(
            !resp.ok,
            "expected {method} to reject out-of-cache path, got ok: {:?}",
            resp.result
        );
    }
    assert!(outside.exists());
    assert!(!outside.with_extension("kept").exists());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn keep_voice_cache_returns_rel_path_and_file_url_for_note_dir_and_cache_fallback() {
    use base64::Engine as _;
    let (root, state) = temp_env("keep-voice-cache-contract");
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).expect("create note dir");
    let note_file = note_dir.join("meeting.md");
    std::fs::write(&note_file, "hello").expect("write note");
    state.set_active_note_dir_from_file(&note_file);

    let wav = speech::encode_wav_pcm16(&[1, 2, 3, 4], 16_000, 1);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
    let cached = speech::save_audio_to_cache(&state.workspace.env.data_dir, &b64, "audio/wav")
        .expect("save");
    let cached_str = cached.to_string_lossy().into_owned();

    // 1. Without noteDir: marks .kept and returns { relPath: "", fileUrl: "file://..." }.
    let kept_resp = state.dispatch(&req("keepVoiceCache", json!([&cached_str, ""])));
    assert!(
        kept_resp.ok,
        "keepVoiceCache without noteDir failed: {:?}",
        kept_resp.error
    );
    let kept_val = kept_resp.result.expect("result");
    assert_eq!(kept_val["relPath"], json!(""));
    assert!(
        kept_val["fileUrl"]
            .as_str()
            .unwrap_or("")
            .starts_with("file://"),
        "expected fileUrl, got {kept_val:?}"
    );
    assert!(cached.with_extension("kept").is_file());

    // 2. With authorized noteDir: copies into noteDir/assets and returns { relPath, fileUrl }.
    let note_dir_str = note_dir.to_string_lossy().into_owned();
    let copy_resp = state.dispatch(&req("keepVoiceCache", json!([&cached_str, &note_dir_str])));
    assert!(
        copy_resp.ok,
        "keepVoiceCache with noteDir failed: {:?}",
        copy_resp.error
    );
    let copy_val = copy_resp.result.expect("result");
    let rel_path = copy_val["relPath"].as_str().unwrap_or("");
    assert!(rel_path.starts_with("./assets/"), "relPath={rel_path}");
    assert!(
        copy_val["fileUrl"]
            .as_str()
            .unwrap_or("")
            .starts_with("file://"),
        "copy_val={copy_val:?}"
    );
    assert!(note_dir.join(rel_path.trim_start_matches("./")).is_file());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_detect_gate_rejects_unc_and_device_paths_and_allows_local_and_empty_dirs() {
    let (root, state) = temp_env("pty-detect-gate-validation");
    for bad in [
        r"\\127.0.0.1\share",
        "//127.0.0.1/share",
        r"\\?\C:\test",
        r"C:\project:stream",
        "C:\\project\0bad",
    ] {
        let resp = state.dispatch(&req("ptyDetectGate", json!([bad])));
        assert!(
            !resp.ok,
            "expected ptyDetectGate to reject invalid path {bad:?}, got ok: {:?}",
            resp.result
        );
    }

    for empty in ["", "   "] {
        let resp = state.dispatch(&req("ptyDetectGate", json!([empty])));
        assert!(
            resp.ok,
            "expected ptyDetectGate to allow empty dir {empty:?}, got err: {:?}",
            resp.error
        );
        assert_eq!(resp.result, Some(json!("")));
    }

    let proj_dir = root.join("rust_proj");
    std::fs::create_dir_all(&proj_dir).expect("mkdir rust_proj");
    std::fs::write(proj_dir.join("Cargo.toml"), "[package]").expect("write Cargo.toml");
    let resp = state.dispatch(&req("ptyDetectGate", json!([proj_dir.to_string_lossy()])));
    assert!(
        resp.ok,
        "expected local project dir to succeed: {:?}",
        resp.error
    );
    assert_eq!(resp.result, Some(json!("cargo test")));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_image_drawing_uses_originating_note_dir_after_active_note_switch() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-origin-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir,
            instance_id: "test".to_string(),
        },
        None,
    );
    let note_a_dir = root.join("note_a");
    let note_b_dir = root.join("note_b");
    std::fs::create_dir_all(note_a_dir.join("assets")).expect("mkdir note_a/assets");
    std::fs::create_dir_all(&note_b_dir).expect("mkdir note_b");

    let note_a_file = note_a_dir.join("a.md");
    let note_b_file = note_b_dir.join("b.md");
    std::fs::write(&note_a_file, "![img](assets/diagram.png)").expect("write a.md");
    std::fs::write(&note_b_file, "# Note B").expect("write b.md");
    let img_a = note_a_dir.join("assets").join("diagram.png");
    std::fs::write(&img_a, b"PNGDATA").expect("write diagram.png");

    // Open note_a first, then switch active_note_dir to note_b before delayed save arrives.
    state.set_active_note_dir_from_file(&note_a_file);
    state.set_active_note_dir_from_file(&note_b_file);
    assert_eq!(
        state.active_note_dir().as_deref(),
        Some(note_b_dir.as_path())
    );

    let payload = r##"{"version":1,"width":200,"height":100,"shapes":[{"id":"s1","type":"rect","x":1,"y":2,"w":30,"h":20,"stroke":"#ef4444","fill":"transparent","strokeWidth":4}]}"##;
    let resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["assets/diagram.png", payload, note_a_dir.to_string_lossy()]),
    ));
    assert!(
        resp.ok,
        "expected saveImageDrawing with originating noteDir to succeed: {:?}",
        resp.error
    );
    assert_eq!(resp.result, Some(json!(true)));

    let sidecar = note_a_dir.join("assets").join("diagram.png.draw.json");
    assert!(sidecar.exists(), "sidecar must be written under note_a");
    assert_eq!(
        std::fs::read_to_string(&sidecar).expect("read sidecar"),
        payload
    );

    // Load with originating noteDir also succeeds while active_note_dir is note_b.
    let load_resp = state.dispatch(&req(
        "loadImageDrawing",
        json!(["assets/diagram.png", note_a_dir.to_string_lossy()]),
    ));
    assert!(
        load_resp.ok,
        "loadImageDrawing should succeed: {:?}",
        load_resp.error
    );
    assert_eq!(load_resp.result, Some(json!(payload)));

    // Clearing active_note_dir (e.g. switching to an untitled tab) still allows delayed flushes
    // for previously opened tabs in the current session.
    state.clear_active_note_dir();
    assert_eq!(state.active_note_dir(), None);
    let delayed_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["assets/diagram.png", payload, note_a_dir.to_string_lossy()]),
    ));
    assert!(
        delayed_resp.ok,
        "expected saveImageDrawing to succeed after clear_active_note_dir: {:?}",
        delayed_resp.error
    );

    // Unsafe noteDir values (UNC, device path, parent traversal) are rejected.
    for bad_dir in [r"\\127.0.0.1\share", r"\\?\C:\temp", "../outside"] {
        let bad_resp = state.dispatch(&req(
            "saveImageDrawing",
            json!(["assets/diagram.png", payload, bad_dir]),
        ));
        assert!(
            !bad_resp.ok,
            "expected unsafe noteDir {bad_dir:?} to be rejected"
        );
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn image_drawing_rejects_unopened_outside_note_dir_and_symlinks() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-confine-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir,
            instance_id: "test".to_string(),
        },
        None,
    );
    let active_dir = root.join("active_note");
    let outside_dir = root.join("outside_dir");
    std::fs::create_dir_all(&active_dir).expect("mkdir active_note");
    std::fs::create_dir_all(&outside_dir).expect("mkdir outside_dir");

    let active_note = active_dir.join("note.md");
    std::fs::write(&active_note, "# Active").expect("write active note");
    state.set_active_note_dir_from_file(&active_note);

    let canary_img = outside_dir.join("canary.png");
    std::fs::write(&canary_img, b"PNGDATA").expect("write canary.png");
    let canary_sidecar = outside_dir.join("canary.png.draw.json");
    let payload = r#"{"version":1,"shapes":[]}"#;

    // Unopened outside_dir must be rejected for saveImageDrawing (write).
    let write_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["canary.png", payload, outside_dir.to_string_lossy()]),
    ));
    assert!(
        !write_resp.ok,
        "untrusted noteDir must be rejected for saveImageDrawing"
    );
    assert!(
        !canary_sidecar.exists(),
        "sidecar must not be created in untrusted noteDir"
    );

    // Pre-existing sidecar in outside_dir must not be readable or deletable.
    let existing_payload = r#"{"version":1,"shapes":[{"id":"secret"}]}"#;
    std::fs::write(&canary_sidecar, existing_payload).expect("write existing sidecar");

    let load_resp = state.dispatch(&req(
        "loadImageDrawing",
        json!(["canary.png", outside_dir.to_string_lossy()]),
    ));
    assert!(
        !load_resp.ok,
        "untrusted noteDir must be rejected for loadImageDrawing"
    );

    let delete_resp = state.dispatch(&req(
        "saveImageDrawing",
        json!(["canary.png", "", outside_dir.to_string_lossy()]),
    ));
    assert!(
        !delete_resp.ok,
        "untrusted noteDir must be rejected for delete via saveImageDrawing"
    );
    assert_eq!(
        std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
        existing_payload,
        "sidecar in untrusted noteDir must remain untouched"
    );

    // Symlink inside authorized active_dir pointing to outside_dir must also be rejected.
    let escape_link = active_dir.join("escape_link");
    match crate::test_support::create_dir_symlink(&outside_dir, &escape_link) {
        Ok(()) => {
            let sym_write = state.dispatch(&req(
                "saveImageDrawing",
                json!(["canary.png", payload, escape_link.to_string_lossy()]),
            ));
            assert!(
                !sym_write.ok,
                "symlinked noteDir pointing outside allowed roots must be rejected"
            );
            let sym_load = state.dispatch(&req(
                "loadImageDrawing",
                json!(["canary.png", escape_link.to_string_lossy()]),
            ));
            assert!(
                !sym_load.ok,
                "symlinked noteDir pointing outside allowed roots must be rejected for load"
            );
            assert_eq!(
                std::fs::read_to_string(&canary_sidecar).expect("read canary sidecar"),
                existing_payload
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            // Skip on unprivileged Windows environments without Developer Mode.
        }
        Err(e) => panic!("failed to create dir symlink for test: {e}"),
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn restored_session_tabs_authorize_drawing_note_dirs() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-image-draw-session-{nanos}"));
    let data_dir = root.join("app_data");
    std::fs::create_dir_all(&data_dir).expect("mkdir app_data");
    let env = RuntimeEnv {
        data_dir: data_dir.clone(),
        instance_id: "test".to_string(),
    };
    let tab_a_dir = root.join("tab_a");
    std::fs::create_dir_all(&tab_a_dir).expect("mkdir tab_a");
    let tab_a_file = tab_a_dir.join("restored.md");
    std::fs::write(&tab_a_file, "![img](pic.png)").expect("write restored.md");
    let tab_a_img = tab_a_dir.join("pic.png");
    std::fs::write(&tab_a_img, b"PNGDATA").expect("write pic.png");

    let session_path = data_dir.join("session.json");
    std::fs::write(
        &session_path,
        json!({
            "version": 2,
            "tabs": [
                { "id": "t1", "path": tab_a_file.to_string_lossy() }
            ]
        })
        .to_string(),
    )
    .expect("write session.json");

    // Create a fresh CoreState as if restarting the app with session.json on disk.
    let restarted = CoreState::new(env, None);
    let payload = r#"{"version":1,"shapes":[]}"#;
    let save_resp = restarted.dispatch(&req(
        "saveImageDrawing",
        json!(["pic.png", payload, tab_a_dir.to_string_lossy()]),
    ));
    assert!(
        save_resp.ok,
        "expected restored session tab noteDir to be authorized: {:?}",
        save_resp.error
    );
    assert!(tab_a_dir.join("pic.png.draw.json").exists());

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn resolve_dropped_file_paths_validates_local_files_and_filters_unsafe_paths() {
    let root = std::env::temp_dir().join(format!(
        "syki-drop-paths-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos()
    ));
    let outside = root.join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    let file_path = outside.join("external.txt");
    std::fs::write(&file_path, "hello").expect("write external.txt");

    let state = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        },
        None,
    );
    let resp = state.dispatch(&req(
        "resolveDroppedFilePaths",
        json!([[
            file_path.to_string_lossy(),
            outside.join("missing.txt").to_string_lossy(),
            outside.to_string_lossy(),
            r"\\127.0.0.1\share\evil.txt",
            r"C:\outside.txt:stream",
            ""
        ]]),
    ));
    assert!(resp.ok, "resolveDroppedFilePaths failed: {:?}", resp.error);
    assert_eq!(
        resp.result,
        Some(json!([file_path.to_string_lossy(), "", "", "", "", ""]))
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn dev_mode_hash_change_strips_and_persists_high_risk_revocations() {
    let (root, state) = temp_env("dev-mode-revoke-persist");
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(&demo_dir).unwrap();
    let v1_src = b"export default { id: 'demo', apiVersion: 1, permissions: ['llm', 'pty', 'shell:git'], init() {} };";
    let v2_src = b"export default { id: 'demo', apiVersion: 1, permissions: ['llm', 'pty', 'shell:git'], init() { /* edited */ } };";
    std::fs::write(demo_dir.join("plugin.js"), v1_src).unwrap();

    let h1 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    assert!(
        state
            .dispatch(&req(
                "approvePlugin",
                json!(["demo", h1, ["llm", "pty", "shell:git"]])
            ))
            .ok
    );
    assert_eq!(
        state
            .dispatch(&req("setPluginDevMode", json!(["demo", true])))
            .result
            .unwrap(),
        true
    );

    let roots = crate::ext_store::ExtRoots::new(None, root.clone(), false);
    let unmodified = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(
        unmodified["grantedPermissions"],
        json!(["llm", "pty", "shell:git"])
    );

    // Modify plugin.js under dev mode: even before reload/load evaluation, list_plugins strips high-risk permissions.
    std::fs::write(demo_dir.join("plugin.js"), v2_src).unwrap();
    let h2 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    let modified_before_eval = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(modified_before_eval["grantedPermissions"], json!(["llm"]));

    // Reload evaluation allows dev mode and persists stripped permissions to trust-registry.json.
    let reload_decision = state.evaluate_plugin_reload_policy("demo", &demo_dir);
    assert_eq!(reload_decision.verdict, PolicyVerdict::Allow);
    assert_eq!(reload_decision.rule_id, "plugin.reload.dev_mode_allowed");

    let persisted_after_reload: TrustRegistry =
        serde_json::from_str(&std::fs::read_to_string(root.join("trust-registry.json")).unwrap())
            .unwrap();
    let reload_perms = persisted_after_reload.granted_permissions_for_hash("demo", &h2);
    assert!(!reload_perms
        .iter()
        .any(|p| p == "pty" || p.starts_with("shell:")));
    assert_eq!(reload_perms, vec!["llm".to_string()]);
    // Reverting to original hash still keeps high-risk permissions revoked until explicit re-approval.
    assert_eq!(
        persisted_after_reload.granted_permissions_for_hash("demo", &h1),
        vec!["llm".to_string()]
    );

    // Re-approve at h2 with high-risk permissions, edit again, and verify evaluatePluginLoad also persists revocation.
    assert!(
        state
            .dispatch(&req(
                "approvePlugin",
                json!(["demo", h2, ["llm", "pty", "shell:git"]])
            ))
            .ok
    );
    std::fs::write(demo_dir.join("plugin.js"), v1_src).unwrap();
    let load_resp = state
        .dispatch(&req("evaluatePluginLoad", json!(["demo"])))
        .result
        .unwrap();
    assert_eq!(load_resp["allowed"], true);
    assert_eq!(load_resp["ruleId"], "plugin.load.dev_mode_hash_changed");
    assert_eq!(load_resp["grantedPermissions"], json!(["llm"]));

    let persisted_after_load: TrustRegistry =
        serde_json::from_str(&std::fs::read_to_string(root.join("trust-registry.json")).unwrap())
            .unwrap();
    assert_eq!(
        persisted_after_load.granted_permissions_for_hash("demo", &h1),
        vec!["llm".to_string()]
    );
    assert_eq!(
        persisted_after_load.granted_permissions_for_hash("demo", &h2),
        vec!["llm".to_string()]
    );

    let listed_after_load = roots
        .list_plugins()
        .into_iter()
        .find(|p| p["id"] == "demo")
        .expect("demo plugin listed");
    assert_eq!(listed_after_load["grantedPermissions"], json!(["llm"]));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn get_speech_status_rpc_rejects_unsafe_custom_model_paths_and_allows_local_file() {
    let (root, state) = temp_env("rpc-speech-status-custom-path");
    let invalid_paths = [
        "",
        "   ",
        r"\\127.0.0.1\share\model.gguf",
        "//127.0.0.1/share/model.gguf",
        r"\\.\pipe\x",
        r"\\?\C:\model.gguf",
        r"\??\C:\x",
        "C:\\m.gguf\0bad",
        r"C:\m.gguf:stream",
    ];

    for bad in invalid_paths {
        let voice_cfg = json!({
            "whisper": {
                "model": "custom-path",
                "modelPath": bad,
            }
        })
        .to_string();
        let resp = state.dispatch(&req("getSpeechStatus", json!([voice_cfg])));
        assert!(
            resp.ok,
            "expected getSpeechStatus to succeed safely for {bad:?}, got err: {:?}",
            resp.error
        );
        let result = resp.result.expect("getSpeechStatus result");
        assert_eq!(
            result.pointer("/local/modelInstalled"),
            Some(&json!(false)),
            "expected modelInstalled=false for invalid path {bad:?}"
        );
        assert_eq!(
            result["available"],
            json!(false),
            "expected available=false for invalid path {bad:?}"
        );
    }

    let local_model = root.join("local-custom.gguf");
    std::fs::write(&local_model, [0u8; 2048]).expect("write local custom model");
    let valid_cfg = json!({
        "whisper": {
            "model": "custom-path",
            "modelPath": local_model.to_string_lossy(),
        }
    })
    .to_string();
    let resp = state.dispatch(&req("getSpeechStatus", json!([valid_cfg])));
    assert!(resp.ok, "getSpeechStatus failed: {:?}", resp.error);
    let result = resp.result.expect("getSpeechStatus result");
    assert_eq!(
        result.pointer("/local/modelInstalled"),
        Some(&json!(true)),
        "expected modelInstalled=true for existing local model file"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_reuses_and_refreshes_disk_sig_cache() {
    let (root, state) = temp_env("save-file-checked-cache-reuse");
    let note_path = root.join("cached_note.md");
    let path_str = note_path.to_string_lossy().to_string();

    // 1. Initial save of a new file refreshes disk_sig_cache with 0 disk_sig_reads.
    let res1 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 1\nbody", "UTF-8", ""]),
    ));
    assert!(res1.ok, "initial save failed: {:?}", res1.error);
    let r1 = res1.result.unwrap();
    assert_eq!(r1["success"], json!(true));
    let sig1 = r1["sig"].as_str().unwrap().to_string();
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 2. Follow-up checkFilesDiskSig hits the cache populated by saveFileChecked.
    assert_disk_sig_cache_hit(
        &state,
        &path_str,
        &sig1,
        "checkFilesDiskSig after saveFileChecked must hit disk_sig_cache",
    );

    // 3. Repeated checked saves (both sync and async) incur 0 disk_sig_reads.
    let res2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 2\nupdated body", "UTF-8", &sig1]),
    ));
    assert!(res2.ok, "rev2 save failed: {:?}", res2.error);
    let r2 = res2.result.unwrap();
    assert_eq!(r2["success"], json!(true));
    assert_eq!(r2["conflict"], json!(false));
    let sig2 = r2["sig"].as_str().unwrap().to_string();

    let res3 = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([&path_str, "# Rev 3\nmore text here", "UTF-8", &sig2]),
    ));
    assert!(res3.ok, "rev3 save failed: {:?}", res3.error);
    let r3 = res3.result.unwrap();
    assert_eq!(r3["success"], json!(true));
    assert_eq!(r3["conflict"], json!(false));
    let sig3 = r3["sig"].as_str().unwrap().to_string();

    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "repeated checked saves must hit disk_sig_cache with 0 disk reads"
    );

    // 4. External edit changes FileStamp -> conflict detected, 1 disk read, cache updated.
    let external_text = "# External edit\nwritten outside syki with different length!\n";
    std::fs::write(&note_path, external_text.as_bytes()).expect("external write");
    let conflict_res = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 4\nmy local edit", "UTF-8", &sig3]),
    ));
    assert!(conflict_res.ok);
    let cr = conflict_res.result.unwrap();
    assert_eq!(cr["success"], json!(false));
    assert_eq!(cr["conflict"], json!(true));
    let external_sig = cr["sig"].as_str().unwrap().to_string();
    assert_eq!(external_sig, cyrb53_utf16_sig(external_text));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );

    // 5. Retrying with the new external_sig hits cache populated during conflict check (0 extra reads).
    let res4 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "# Rev 4\nresolved", "UTF-8", &external_sig]),
    ));
    assert!(res4.ok);
    assert_eq!(res4.result.unwrap()["success"], json!(true));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_supports_legacy_sha256_expect_sig() {
    let (root, state) = temp_env("save-file-checked-legacy-sha256");
    let note_path = root.join("legacy.md");
    let initial = "# Legacy note\ninitial content\n";
    std::fs::write(&note_path, initial.as_bytes()).expect("write initial");
    let path_str = note_path.to_string_lossy().to_string();
    let sha1 = TextSignature::from_bytes(initial.as_bytes()).sha256_hex;
    assert_eq!(sha1.len(), 64);

    // 1. Cold cache + legacy 64-hex SHA-256 expectSig succeeds with 1 read.
    let next1 = "# Legacy note\nupdated via sha256 on cold cache\n";
    let res1 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, next1, "UTF-8", &sha1]),
    ));
    assert!(res1.ok, "cold legacy sha256 save failed: {:?}", res1.error);
    let r1 = res1.result.unwrap();
    assert_eq!(r1["success"], json!(true));
    assert_eq!(r1["conflict"], json!(false));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );

    // 2. Warm cache (already populated by save above) + legacy 64-hex SHA-256 still matches.
    let sha2 = TextSignature::from_bytes(next1.as_bytes()).sha256_hex;
    let next2 = "# Legacy note\nupdated via sha256 on warm cache\n";
    let res2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, next2, "UTF-8", &sha2]),
    ));
    assert!(res2.ok, "warm legacy sha256 save failed: {:?}", res2.error);
    let r2 = res2.result.unwrap();
    assert_eq!(r2["success"], json!(true));
    assert_eq!(r2["conflict"], json!(false));

    // 3. Mismatched 64-hex SHA-256 reports conflict with cyrb53 sig.
    let wrong_sha = "0".repeat(64);
    let res3 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, "should conflict", "UTF-8", &wrong_sha]),
    ));
    assert!(res3.ok);
    let r3 = res3.result.unwrap();
    assert_eq!(r3["success"], json!(false));
    assert_eq!(r3["conflict"], json!(true));
    assert_eq!(r3["sig"], json!(cyrb53_utf16_sig(next2)));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_file_checked_handles_shift_jis_lossless_and_lossy_writes() {
    let (root, state) = temp_env("save-file-checked-shift-jis");
    let note_path = root.join("sjis_note.md");
    let path_str = note_path.to_string_lossy().to_string();

    // 1. Lossless Shift_JIS write caches signature -> 0 reads on follow-up check & save.
    let sjis_ok = "日本語のメモ\r\n2行目";
    let res1 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_ok, "Shift_JIS", ""]),
    ));
    assert!(res1.ok, "lossless Shift_JIS save failed: {:?}", res1.error);
    let sig1 = res1.result.unwrap()["sig"].as_str().unwrap().to_string();
    assert_eq!(sig1, cyrb53_utf16_sig(sjis_ok));

    assert_disk_sig_cache_hit(
        &state,
        &path_str,
        &sig1,
        "lossless Shift_JIS write must populate disk_sig_cache",
    );

    let sjis_ok2 = "日本語のメモ更新\r\n3行目";
    let res2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_ok2, "Shift_JIS", &sig1]),
    ));
    assert!(res2.ok);
    let r2 = res2.result.unwrap();
    assert_eq!(r2["success"], json!(true));
    let sig2 = r2["sig"].as_str().unwrap().to_string();
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 2. Lossy Shift_JIS write (emoji unmappable in Shift_JIS) must be refused with
    // [encoding_lossy] and FILE_ENCODING_LOSSY without touching disk or disk_sig_cache.
    let bytes_before_lossy = std::fs::read(&note_path).expect("read prior sjis bytes");
    let sjis_lossy = "日本語 😀 テスト";
    let res3 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_lossy, "Shift_JIS", &sig2]),
    ));
    assert!(!res3.ok, "lossy Shift_JIS save must be rejected");
    let err_msg = res3.error.as_deref().unwrap_or("");
    assert!(
        err_msg.starts_with("[encoding_lossy] saveFileChecked write failed:"),
        "expected [encoding_lossy] tag, got: {err_msg}"
    );
    let detail = res3.result.expect("coded error detail must be present");
    assert_eq!(detail["code"], json!("FILE_ENCODING_LOSSY"));
    assert_eq!(
        std::fs::read(&note_path).expect("read after rejected lossy save"),
        bytes_before_lossy,
        "rejected lossy Shift_JIS save must leave prior file bytes intact"
    );
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    let check2 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
    assert!(check2.ok);
    assert_eq!(
        check2.result.unwrap()[0]["sig"],
        json!(&sig2),
        "checkFilesDiskSig must still match prior signature after refused lossy write"
    );
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "refused lossy write must leave valid disk_sig_cache entry intact"
    );

    // 3. Upgrading to UTF-8 succeeds losslessly and keeps disk_sig_cache in sync.
    let res4 = state.dispatch(&req(
        "saveFileChecked",
        json!([&path_str, sjis_lossy, "UTF-8", &sig2]),
    ));
    assert!(res4.ok, "UTF-8 upgrade save must succeed: {:?}", res4.error);
    let sig4 = res4.result.unwrap()["sig"].as_str().unwrap().to_string();
    assert_eq!(sig4, cyrb53_utf16_sig(sjis_lossy));

    let check3 = state.dispatch(&req("checkFilesDiskSig", json!([[&path_str]])));
    assert!(check3.ok);
    assert_eq!(check3.result.unwrap()[0]["sig"], json!(&sig4));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 4. UTF-16LE and UTF-16BE saves preserve BOM/encoding and match checkFilesDiskSig.
    for (enc, bom) in [
        ("UTF-16LE", [0xFFu8, 0xFEu8]),
        ("UTF-16BE", [0xFEu8, 0xFFu8]),
    ] {
        let u16_path = root.join(format!("{enc}.md"));
        let u16_str = u16_path.to_string_lossy().to_string();
        let body = "UTF-16 保存テスト 😀\r\n2行目";
        let saved = state.dispatch(&req("saveFileChecked", json!([&u16_str, body, enc, ""])));
        assert!(saved.ok, "{enc} save failed: {:?}", saved.error);
        let saved_sig = saved.result.unwrap()["sig"].as_str().unwrap().to_string();
        assert_eq!(saved_sig, cyrb53_utf16_sig(body));
        let raw = std::fs::read(&u16_path).expect("read saved utf16");
        assert!(raw.starts_with(&bom), "{enc} file must preserve BOM");

        let chk = state.dispatch(&req("checkFilesDiskSig", json!([[&u16_str]])));
        assert!(chk.ok);
        assert_eq!(chk.result.unwrap()[0]["sig"], json!(&saved_sig));
    }

    let _ = std::fs::remove_dir_all(root);
}

#[test]
#[ignore]
fn bench_save_file_checked_async_1mb_note() {
    let (root, state) = temp_env("bench-save-1mb");
    let note_path = root.join("large_note.md");
    let base_body = "0123456789abcdef日本語テスト行\n".repeat(32_000); // ~1 MB
    assert!(base_body.len() >= 1_000_000);
    let path_str = note_path.to_string_lossy().to_string();

    // Seed initial save
    let seed = state.dispatch(&req(
        "saveFileCheckedAsync",
        json!([&path_str, &base_body, "UTF-8", ""]),
    ));
    assert!(seed.ok, "seed save failed: {:?}", seed.error);
    let mut sig = seed.result.unwrap()["sig"].as_str().unwrap().to_string();

    let reads_before = state
        .workspace
        .disk_sig_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    let iters = 20usize;
    let start = std::time::Instant::now();
    for i in 0..iters {
        let content = format!("{base_body}\n<!-- rev {i} -->\n");
        let res = state.dispatch(&req(
            "saveFileCheckedAsync",
            json!([&path_str, &content, "UTF-8", &sig]),
        ));
        assert!(res.ok, "save {i} failed: {:?}", res.error);
        let result = res.result.unwrap();
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["conflict"], json!(false));
        sig = result["sig"].as_str().unwrap().to_string();
    }
    let elapsed = start.elapsed();
    let reads_after = state
        .workspace
        .disk_sig_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    eprintln!(
        "BENCH saveFileCheckedAsync 1MB x{iters}: total={:.2}ms avg={:.2}ms disk_sig_reads={}",
        elapsed.as_secs_f64() * 1000.0,
        elapsed.as_secs_f64() * 1000.0 / iters as f64,
        reads_after - reads_before,
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn fast_lane_concurrent_session_delta_saves_preserve_highest_rev() {
    use std::sync::{Arc, Barrier};
    use std::thread;

    let (root, state) = temp_env("concurrent-session-delta");
    let state = Arc::new(state);
    assert_eq!(classify_rpc_lane("saveSessionDelta"), RpcLane::Session);
    assert_eq!(classify_rpc_lane("saveSessionDeltaSync"), RpcLane::Session);

    let threads = 4usize;
    let max_rev = 30u64;
    let barrier = Arc::new(Barrier::new(threads));
    let mut handles = Vec::new();
    for tid in 0..threads {
        let state = Arc::clone(&state);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            for step in 1..=max_rev {
                let rev = if tid == 0 {
                    step
                } else {
                    ((step + tid as u64 * 5) % max_rev) + 1
                };
                let method = if (step + tid as u64).is_multiple_of(2) {
                    "saveSessionDeltaSync"
                } else {
                    "saveSessionDelta"
                };
                let delta = json!({
                    "manifest": {
                        "version": 2,
                        "activeTabId": "t-concurrent",
                        "tabs": [
                            {
                                "id": "t-concurrent",
                                "title": "concurrent.md",
                                "path": "",
                                "isDirty": true,
                                "hasBuffer": true,
                                "contentRev": rev
                            }
                        ]
                    },
                    "buffers": { "t-concurrent": format!("content-rev-{rev}") },
                    "bufferRevs": { "t-concurrent": rev },
                    "removeBuffers": []
                });
                let resp = state.dispatch(&req(method, json!([delta.to_string()])));
                assert!(resp.ok, "{method} failed: {:?}", resp.error);
            }
        }));
    }

    for h in handles {
        h.join().expect("rpc worker thread panicked");
    }

    let got = state.dispatch(&req("getSession", json!({})));
    assert!(got.ok, "getSession failed: {:?}", got.error);
    let raw = got.result.unwrap();
    let parsed: Value = serde_json::from_str(raw.as_str().unwrap()).expect("parse session");
    assert_eq!(
        parsed["tabs"][0]["content"],
        format!("content-rev-{max_rev}")
    );
    assert_eq!(parsed["tabs"][0]["contentRev"], max_rev);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_session_delta_updates_cached_preview_in_memory_and_ignores_stale_deltas() {
    let (root, state) = temp_env("session-preview-in-memory");
    let task_guard = host_lifecycle::ActiveTaskGuard::new();
    let handle = HostHandle::new_for_test(Arc::new(|_| {}), task_guard);
    state.set_host_handle(handle.clone());

    let fresh_delta = json!({
        "saveSeq": 2,
        "manifest": {
            "version": 2,
            "activeTabId": "tab-active",
            "tabs": [
                {
                    "id": "tab-active",
                    "title": "fresh.md",
                    "path": "",
                    "isDirty": true,
                    "hasBuffer": true,
                    "contentRev": 2
                }
            ]
        },
        "buffers": { "tab-active": "latest body" },
        "bufferRevs": { "tab-active": 2 },
        "removeBuffers": []
    });
    let fresh_resp = state.dispatch(&req("saveSessionDelta", json!([fresh_delta.to_string()])));
    assert!(
        fresh_resp.ok,
        "saveSessionDelta failed: {:?}",
        fresh_resp.error
    );
    assert_eq!(
        handle.cached_session_preview(),
        ("fresh.md".to_string(), "latest body".to_string())
    );

    let stale_delta = json!({
        "saveSeq": 1,
        "manifest": {
            "version": 2,
            "activeTabId": "tab-active",
            "tabs": [
                {
                    "id": "tab-active",
                    "title": "stale.md",
                    "path": "",
                    "isDirty": true,
                    "hasBuffer": true,
                    "contentRev": 1
                }
            ]
        },
        "buffers": { "tab-active": "stale body" },
        "bufferRevs": { "tab-active": 1 },
        "removeBuffers": []
    });
    let stale_resp = state.dispatch(&req(
        "saveSessionDeltaSync",
        json!([stale_delta.to_string()]),
    ));
    assert!(
        stale_resp.ok,
        "stale saveSessionDeltaSync failed: {:?}",
        stale_resp.error
    );
    // Stale delta must leave the cached boot-membrane preview untouched.
    assert_eq!(
        handle.cached_session_preview(),
        ("fresh.md".to_string(), "latest body".to_string())
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn core_state_set_host_handle_wires_task_guard_for_async_rpcs_and_policy_denials() {
    let (root, state) = temp_env("task-guard-wire");
    let task_guard = host_lifecycle::ActiveTaskGuard::new();
    let (ev_tx, ev_rx) = std::sync::mpsc::channel::<RpcEvent>();
    let sender: EventSender = Arc::new(move |ev| {
        let _ = ev_tx.send(ev);
    });
    let handle = HostHandle::new_for_test(sender, task_guard.clone());
    state.set_host_handle(handle);

    assert!(!task_guard.is_active());
    assert_eq!(task_guard.active_count(), 0);

    // Policy-denied runProgramAsync and runCommandFilterAsync must not leak active_count.
    let denied_prog = state.dispatch(&req(
        "runProgramAsync",
        json!(["prog-denied", "cmd.exe", ["/C", "echo hi"], ""]),
    ));
    assert!(denied_prog.ok);
    assert_eq!(denied_prog.result.unwrap()["allowed"], json!(false));
    assert_eq!(task_guard.active_count(), 0);

    let denied_filter = state.dispatch(&req(
        "runCommandFilterAsync",
        json!(["filter-denied", "format C:", ""]),
    ));
    assert!(denied_filter.ok);
    assert_eq!(denied_filter.result.unwrap()["allowed"], json!(false));
    assert_eq!(task_guard.active_count(), 0);

    // Policy-denied ptyStart must not leak active_count.
    let denied_pty = state.dispatch(&req("ptyStart", json!(["cmd", "", 80, 24])));
    assert!(!denied_pty.ok);
    assert_eq!(task_guard.active_count(), 0);

    // Guarded queryLLMAsync acquires a token and drops it to 0 when the worker finishes.
    let llm_res = state.dispatch(&req(
        "queryLLMAsync",
        json!([
            "llm-guard-1",
            "hello",
            r#"{"provider":"openai","baseUrl":"http://127.0.0.1:1","apiKey":"k"}"#
        ]),
    ));
    assert!(llm_res.ok);
    let ev = ev_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("llm:result event");
    assert_eq!(ev.topic, "llm:result");
    assert_eq!(ev.payload["reqId"], "llm-guard-1");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while task_guard.is_active() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(task_guard.active_count(), 0);
    assert!(!task_guard.is_active());

    // Guarded queryDecisionAsync acquires a token and drops it to 0 when finished.
    let dec_res = state.dispatch(&req(
        "queryDecisionAsync",
        json!([
            "dec-guard-1",
            r#"{"enabled":false}"#,
            "{}",
            "input",
            [{"id":"a","label":"A"}],
            "a",
            "",
            1000
        ]),
    ));
    assert!(dec_res.ok);
    let dec_ev = ev_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("llm:decisionResult event");
    assert_eq!(dec_ev.topic, "llm:decisionResult");
    assert_eq!(dec_ev.payload["reqId"], "dec-guard-1");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while task_guard.is_active() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(task_guard.active_count(), 0);

    // Guarded stopMeetingRecordingAsync (with no active recording) drops its token to 0.
    let stop_res = state.dispatch(&req(
        "stopMeetingRecordingAsync",
        json!(["meet-stop-guard-1", "{}"]),
    ));
    assert!(stop_res.ok);
    let stop_ev = ev_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("voice:result event");
    assert_eq!(stop_ev.topic, "voice:result");
    assert_eq!(stop_ev.payload["reqId"], "meet-stop-guard-1");

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while task_guard.is_active() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(task_guard.active_count(), 0);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn trim_memory_and_detach_callback_evict_all_caches_and_reload_cleanly() {
    let _asset_guard = crate::assets::asset_cache_test_lock();
    let _freshness_guard = FRESHNESS_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (root, state) = temp_env("unified-evict");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let note_path = scrap_dir.join("2026-12-02.md");
    std::fs::write(
        &note_path,
        "## [10:00] #evict\nUnified cache eviction test\n",
    )
    .unwrap();
    let note_path_b = scrap_dir.join("2026-12-03.md");
    std::fs::write(
        &note_path_b,
        "## [11:00] #evict\nSecond note to exercise parallel search workers\n",
    )
    .unwrap();

    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));
    let idx_dir = state.workspace.env.data_dir.join("semindex");
    let upd = state.dispatch(&req(
        "semanticUpdate",
        json!([{ "enabled": true }, false, true]),
    ));
    assert!(upd.ok);

    // Populate SEARCH_CACHE, search workers, SEMANTIC_FRESHNESS_CACHE,
    // semantic_index, disk_sig_cache, print_preview, asset_cache, and watcher.
    let sr = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr.ok);
    assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));

    let sem = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    assert!(state
        .search_semantic
        .semantic_index
        .lock()
        .unwrap()
        .is_some());
    assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);

    let sig = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig.ok);
    assert_eq!(state.workspace.disk_sig_cache.lock().unwrap().len(), 1);

    let watch_resp = state.dispatch(&req(
        "watchActiveFile",
        json!([note_path.to_string_lossy()]),
    ));
    assert!(watch_resp.ok);
    assert!(state.workspace.watcher.lock().unwrap().is_some());

    state
        .print_preview_store()
        .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
    assert!(state.print_preview_store().get_pdf().is_some());

    crate::assets::prewarm_boot_assets_sync();
    assert!(crate::assets::asset_cache_len() > 0);

    // 1. trimMemory must evict all caches (including SEMANTIC_FRESHNESS_CACHE)
    //    while keeping ActiveFileWatcher running for the open editor.
    let trim = state.dispatch(&req("trimMemory", json!([])));
    assert!(trim.ok);
    assert_all_caches_evicted(
        &state,
        &scrap_dir,
        &idx_dir,
        true,
        "attached trimMemory must keep ActiveFileWatcher alive",
    );

    // 2. Re-populate all caches, search workers, and watcher, then verify
    //    evict_on_detach() (used by TIMER_DETACH_COMMIT) evicts every cache,
    //    shuts down idle search workers, and drops ActiveFileWatcher.
    let sr2 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr2.ok);
    assert!(syki_core::search::is_dir_cached_in_search_cache(&scrap_dir));
    let sem2 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem2.ok);
    state.search_semantic.semantic_refresh.wait_idle();
    assert!(syki_core::semindex::semantic_freshness_scan_count(&scrap_dir, &idx_dir) > 0);
    let sig2 = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig2.ok);
    state
        .print_preview_store()
        .set_pdf(b"%PDF-1.4\n/Type /Page\n%%EOF".to_vec());
    crate::assets::prewarm_boot_assets_sync();

    state.evict_on_detach();

    assert!(!syki_core::search::has_active_search_worker_pool());
    assert_all_caches_evicted(
        &state,
        &scrap_dir,
        &idx_dir,
        false,
        "evict_on_detach must drop ActiveFileWatcher",
    );

    // 3. Reattach / post-eviction queries and watchActiveFile transparently reload.
    let sr3 = state.dispatch(&req("searchScraps", json!(["Unified cache", 10])));
    assert!(sr3.ok);
    assert_eq!(sr3.result.unwrap().as_array().unwrap().len(), 1);
    let sem3 = state.dispatch(&req("searchScrapsSemantic", json!(["Unified cache", 5])));
    assert!(sem3.ok);
    assert_eq!(sem3.result.unwrap()["semantic"], true);
    let sig3 = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig3.ok);
    assert_eq!(sig3.result.unwrap()[0]["ok"], true);
    let watch_reattach = state.dispatch(&req(
        "watchActiveFile",
        json!([note_path.to_string_lossy()]),
    ));
    assert!(watch_reattach.ok);
    assert!(state.workspace.watcher.lock().unwrap().is_some());

    state.search_semantic.semantic_refresh.wait_idle();
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn list_plugins_rpc_verifies_trust_and_uses_blocking_lane() {
    assert_eq!(classify_rpc_lane("listPlugins"), RpcLane::Blocking);
    assert_eq!(classify_rpc_lane("openPluginsFolder"), RpcLane::Blocking);
    let (root, state) = temp_env("list_plugins_rpc");

    let empty_resp = state.dispatch(&req("listPlugins", json!({})));
    assert!(empty_resp.ok);
    assert_eq!(empty_resp.result, Some(json!([])));

    let plugin_dir = root.join("plugins").join("post-paint-demo");
    std::fs::create_dir_all(&plugin_dir).unwrap();
    std::fs::write(
        plugin_dir.join("plugin.js"),
        b"export default { id: 'post-paint-demo', permissions: ['llm'], init() {} };",
    )
    .unwrap();

    // Untrusted plugin has no granted permissions.
    let resp_untrusted = state.dispatch(&req("listPlugins", json!({})));
    assert!(resp_untrusted.ok);
    let items = resp_untrusted
        .result
        .expect("listPlugins result")
        .as_array()
        .expect("array")
        .clone();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "post-paint-demo");
    assert_eq!(items[0]["grantedPermissions"], json!([]));

    // Approve exact directory hash -> listPlugins reflects granted permissions.
    let sha = PolicyDecisionEngine::sha256_plugin_dir(&plugin_dir).unwrap();
    let approve = state.dispatch(&req(
        "approvePlugin",
        json!(["post-paint-demo", sha, ["llm"]]),
    ));
    assert!(approve.ok);

    let resp_trusted = state.dispatch(&req("listPlugins", json!({})));
    assert!(resp_trusted.ok);
    let trusted_items = resp_trusted
        .result
        .expect("listPlugins trusted result")
        .as_array()
        .expect("array")
        .clone();
    assert_eq!(trusted_items[0]["grantedPermissions"], json!(["llm"]));

    // Tampering plugin.js invalidates grantedPermissions on subsequent listPlugins.
    std::fs::write(
            plugin_dir.join("plugin.js"),
            b"export default { id: 'post-paint-demo', permissions: ['llm'], init() { /* tampered */ } };",
        )
        .unwrap();
    let resp_tampered = state.dispatch(&req("listPlugins", json!({})));
    assert!(resp_tampered.ok);
    let tampered_items = resp_tampered
        .result
        .expect("listPlugins tampered result")
        .as_array()
        .expect("array")
        .clone();
    assert_eq!(tampered_items[0]["grantedPermissions"], json!([]));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn watch_active_file_suppresses_self_writes_and_emits_external_writes() {
    let (root, state) = temp_env("watch-suppress-self-writes");
    let note = root.join("watched_self.md");
    std::fs::write(&note, "initial\n").unwrap();
    let note_str = note.to_string_lossy().to_string();

    let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
    state.set_event_sender(Arc::new(move |ev| {
        let _ = tx.send(ev);
    }));

    let w = state.dispatch(&req("watchActiveFile", json!([&note_str])));
    assert!(w.ok, "watchActiveFile failed: {:?}", w.error);
    std::thread::sleep(Duration::from_millis(120));
    while rx.try_recv().is_ok() {}

    // 1. Self-write via saveFile updates disk_sig_cache and suppresses watcher file:changed.
    let save1 = state.dispatch(&req(
        "saveFile",
        json!([&note_str, "self save 1\n", "UTF-8"]),
    ));
    assert!(save1.ok, "saveFile failed: {:?}", save1.error);
    let sig1 = save1.result.unwrap()["sig"].as_str().unwrap().to_string();
    assert!(
        rx.recv_timeout(Duration::from_millis(250)).is_err(),
        "self-write via saveFile must suppress file:changed event"
    );

    // 2. Self-write via saveFileChecked also suppresses watcher file:changed.
    let save2 = state.dispatch(&req(
        "saveFileChecked",
        json!([&note_str, "self save 2 with more bytes\n", "UTF-8", &sig1]),
    ));
    assert!(save2.ok, "saveFileChecked failed: {:?}", save2.error);
    assert!(
        rx.recv_timeout(Duration::from_millis(250)).is_err(),
        "self-write via saveFileChecked must suppress file:changed event"
    );

    // 3. External write changing size/mtime still emits file:changed and refreshes disk_sig_cache.
    let external_body = "external edit with a distinct length and content!\n";
    std::fs::write(&note, external_body.as_bytes()).unwrap();
    let ev = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("external write must emit file:changed");
    assert_eq!(ev.topic, "file:changed");
    assert_eq!(ev.payload["content"], external_body);
    assert_eq!(ev.payload["sig"], cyrb53_utf16_sig(external_body));

    let reads_before = state
        .workspace
        .disk_sig_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    let check = state.dispatch(&req("checkFilesDiskSig", json!([[&note_str]])));
    assert!(check.ok);
    assert_eq!(
        check.result.unwrap()[0]["sig"],
        json!(cyrb53_utf16_sig(external_body))
    );
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        reads_before,
        "genuine external watcher reload must warm disk_sig_cache"
    );

    // 4. Lossy UTF-8 BOM self-write clears disk_sig_cache so watcher reconciles stripped content.
    let bom_save = state.dispatch(&req(
        "saveFile",
        json!([&note_str, "\u{FEFF}bom stripped body\n", "UTF-8"]),
    ));
    assert!(
        bom_save.ok,
        "lossy BOM saveFile failed: {:?}",
        bom_save.error
    );
    let bom_ev = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("lossy UTF-8 BOM self-write must still emit file:changed");
    assert_eq!(bom_ev.topic, "file:changed");
    assert_eq!(bom_ev.payload["content"], "bom stripped body\n");

    let uw = state.dispatch(&req("unwatchActiveFile", json!({})));
    assert!(uw.ok);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn read_note_handlers_warm_disk_sig_cache() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-warm-cache-{nanos}"));
    std::fs::create_dir_all(&root).expect("mkdir temp");

    let startup_note = root.join("startup.md");
    std::fs::write(&startup_note, "# Startup\nbody\n").unwrap();
    let read_note = root.join("opened_by_path.md");
    std::fs::write(&read_note, "# Opened by path\n日本語\n").unwrap();
    let open_file_note = root.join("opened_via_dialog_helper.md");
    std::fs::write(&open_file_note, "# OpenFile helper\r\nline 2\r\n").unwrap();

    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, Some(startup_note.clone()));

    // 1. getStartupFile warms disk_sig_cache.
    let startup_res = state.dispatch(&req("getStartupFile", json!({})));
    assert!(startup_res.ok);
    let startup_sig = startup_res.result.unwrap()["sig"]
        .as_str()
        .unwrap()
        .to_string();

    // 2. readFileByPath warms disk_sig_cache.
    let read_str = read_note.to_string_lossy().to_string();
    let read_res = state.dispatch(&req("readFileByPath", json!([&read_str])));
    assert!(read_res.ok);
    let read_sig = read_res.result.unwrap()["sig"]
        .as_str()
        .unwrap()
        .to_string();

    // 3. Shared openFile helper warms disk_sig_cache.
    let open_payload = state
        .read_note_fast_and_cache_sig(&open_file_note)
        .expect("read_note_fast_and_cache_sig");
    let open_sig = open_payload["sig"].as_str().unwrap().to_string();

    let startup_str = startup_note.to_string_lossy().to_string();
    let open_str = open_file_note.to_string_lossy().to_string();
    let check = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[&startup_str, &read_str, &open_str]]),
    ));
    assert!(check.ok);
    let items = check.result.unwrap();
    assert_eq!(items[0]["sig"], json!(startup_sig));
    assert_eq!(items[1]["sig"], json!(read_sig));
    assert_eq!(items[2]["sig"], json!(open_sig));
    assert_eq!(
        state
            .workspace
            .disk_sig_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "getStartupFile, readFileByPath, and openFile helper must warm disk_sig_cache"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_search_reports_pending_and_emits_idle_progress_and_complete() {
    let (root, state) = temp_env("sem-idle-events");
    let scrap_dir = configure_semantic_scrap_dir(
        &root,
        &state,
        "2026-12-10.md",
        "## [09:00]\nDistributed consensus and semantic indexing\n",
    );
    let _ = &scrap_dir;
    let events = attach_event_collector(&state);

    let cold = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["semantic indexing", 5]),
    ));
    assert!(cold.ok);
    let cold_val = cold.result.unwrap();
    assert!(
        cold_val["pending"].as_u64().unwrap_or(0) >= 1,
        "cold search must report non-zero pending count: {cold_val}"
    );

    state.search_semantic.semantic_refresh.wait_idle();

    let captured = events.lock().unwrap().clone();
    assert!(
        captured
            .iter()
            .any(|e| e.topic == "semantic:idleProgress" && e.payload["running"] == true),
        "worker_loop must emit semantic:idleProgress with running=true"
    );
    assert!(
        captured.iter().any(|e| {
            e.topic == "semantic:idleComplete"
                && e.payload["running"] == false
                && e.payload["updated"] == true
        }),
        "worker_loop must emit semantic:idleComplete after refresh completes"
    );

    let warm = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["semantic indexing", 5]),
    ));
    assert!(warm.ok);
    let warm_val = warm.result.unwrap();
    assert_eq!(warm_val["pending"], 0);
    assert_eq!(warm_val["semantic"], true);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_status_reports_real_deltas_corruption_and_cancel_sets_flag() {
    let (root, state) = temp_env("sem-status-cancel");
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    let f1 = scrap_dir.join("2026-12-01.md");
    let f2 = scrap_dir.join("2026-12-02.md");
    std::fs::write(&f1, "Initial note alpha\n").unwrap();
    std::fs::write(&f2, "Initial note beta\n").unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    let upd = state.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
    assert!(upd.ok);

    // Add one file, edit one file, remove one file.
    std::fs::write(scrap_dir.join("2026-12-03.md"), "Added note gamma\n").unwrap();
    std::fs::write(&f1, "Initial note alpha modified with more text\n").unwrap();
    std::fs::remove_file(&f2).unwrap();

    let st = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(st.ok);
    let st_val = st.result.unwrap();
    assert_eq!(st_val["corrupt"], false);
    assert_eq!(st_val["new_files"], 1);
    assert_eq!(st_val["changed_files"], 1);
    assert_eq!(st_val["removed_files"], 1);

    // Corrupt the active vectors.bin and verify corrupt: true.
    let idx_dir = state.workspace.env.data_dir.join("semindex");
    let active = resolve_active_index_info(&idx_dir).expect("active gen");
    std::fs::write(&active.vectors_path, b"CORRUPT").unwrap();
    let st_corrupt = state.dispatch(&req("semanticStatus", json!([{ "enabled": true }])));
    assert!(st_corrupt.ok);
    let corrupt_val = st_corrupt.result.unwrap();
    assert_eq!(corrupt_val["corrupt"], true);
    assert_eq!(corrupt_val["exists"], false);

    // cancelSemanticUpdate cancels active per-job tokens without leaving a sticky global flag.
    let active_job = state.search_semantic.semantic_cancel.register();
    assert!(!active_job.token().load(AtomicOrdering::SeqCst));
    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(active_job.token().load(AtomicOrdering::SeqCst));
    drop(active_job);
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 0);
    let next_job = state.search_semantic.semantic_cancel.register();
    assert!(!next_job.token().load(AtomicOrdering::SeqCst));
    drop(next_job);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn semantic_cancel_registry_isolates_tokens_and_unregisters_on_drop_and_panic() {
    let registry = Arc::new(SemanticCancelRegistry::new());
    let g1 = registry.register();
    let g2 = registry.register();
    assert_eq!(registry.active_count(), 2);
    assert!(!g1.token().load(AtomicOrdering::SeqCst));
    assert!(!g2.token().load(AtomicOrdering::SeqCst));

    // Dropping g1 unregisters only g1.
    drop(g1);
    assert_eq!(registry.active_count(), 1);

    // cancel_all sets active tokens to true without retaining a sticky flag.
    registry.cancel_all();
    assert!(g2.token().load(AtomicOrdering::SeqCst));

    let g3 = registry.register();
    assert!(!g3.token().load(AtomicOrdering::SeqCst));
    assert_eq!(registry.active_count(), 2);

    drop(g2);
    drop(g3);
    assert_eq!(registry.active_count(), 0);

    // Unwinding on panic still unregisters the guard.
    let reg_for_panic = Arc::clone(&registry);
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
        let _guard = reg_for_panic.register();
        assert_eq!(reg_for_panic.active_count(), 1);
        panic!("simulated semantic worker panic");
    }));
    assert!(panicked.is_err());
    assert_eq!(registry.active_count(), 0);
}

#[test]
fn search_scraps_semantic_does_not_uncancel_active_background_refresh() {
    let (root, state) = temp_env("sem-bg-no-uncancel");
    let _scrap_dir = configure_semantic_scrap_dir(
        &root,
        &state,
        "2026-12-14.md",
        "## [10:00]\nPer-job semantic cancellation token isolation\n",
    );
    let events = attach_event_collector(&state);

    // Simulate an active background refresh job that gets cancelled.
    let active_bg_guard = state.search_semantic.semantic_cancel.register();
    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(active_bg_guard.token().load(AtomicOrdering::SeqCst));

    // Concurrent searchScrapsSemantic must NOT un-cancel the already-cancelled job.
    let search_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["cancellation token", 5]),
    ));
    assert!(search_res.ok);
    assert!(
        active_bg_guard.token().load(AtomicOrdering::SeqCst),
        "searchScrapsSemantic must not reset cancellation on an active background refresh"
    );

    // The newly scheduled refresh still gets its own fresh token and completes cleanly.
    state.search_semantic.semantic_refresh.wait_idle();
    let captured = events.lock().unwrap().clone();
    assert!(
            captured.iter().any(|e| {
                e.topic == "semantic:idleComplete"
                    && e.payload["updated"] == true
                    && e.payload["cancelled"] == false
            }),
            "newly scheduled background refresh must complete without spurious cancellation: {captured:?}"
        );

    drop(active_bg_guard);
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 0);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn search_scraps_semantic_after_cancel_schedules_fresh_refresh_while_update_unwinds() {
    let (root, state) = temp_env("sem-post-cancel-refresh");
    let _scrap_dir = configure_semantic_scrap_dir(
        &root,
        &state,
        "2026-12-15.md",
        "## [11:00]\nPost-cancel refresh scheduling with fresh tokens\n",
    );
    let events = attach_event_collector(&state);

    // Simulate an explicit semanticUpdate that was cancelled and is still unwinding.
    let unwinding_update = state.search_semantic.semantic_cancel.register();
    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(unwinding_update.token().load(AtomicOrdering::SeqCst));

    // While the cancelled update is still unwinding, searchScrapsSemantic queues a refresh.
    let search_res = state.dispatch(&req("searchScrapsSemantic", json!(["fresh tokens", 5])));
    assert!(search_res.ok);
    assert!(search_res.result.unwrap()["pending"].as_u64().unwrap_or(0) >= 1);

    state.search_semantic.semantic_refresh.wait_idle();

    // The queued refresh must succeed with its own fresh token, while the unwinding update stays cancelled.
    assert!(unwinding_update.token().load(AtomicOrdering::SeqCst));
    let captured = events.lock().unwrap().clone();
    assert!(
        captured.iter().any(|e| {
            e.topic == "semantic:idleComplete"
                && e.payload["updated"] == true
                && e.payload["cancelled"] == false
        }),
        "post-cancel background refresh must not inherit stale cancel state: {captured:?}"
    );

    drop(unwinding_update);
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 0);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn overlapping_semantic_updates_preserve_cancellation_for_remaining_job() {
    let (root, state) = temp_env("sem-overlapping-updates");
    let state = Arc::new(state);
    let scrap_dir = root.join("scraps");
    std::fs::create_dir_all(&scrap_dir).unwrap();
    std::fs::write(
        scrap_dir.join("2026-12-16.md"),
        "## [12:00]\nOverlapping semantic updates keep independent tokens\n",
    )
    .unwrap();
    state.dispatch(&req(
        "saveConfig",
        json!([{ "general": { "scrapDir": scrap_dir.to_string_lossy() } }]),
    ));

    // Two overlapping semanticUpdate jobs register independent tokens.
    let job1 = state.search_semantic.semantic_cancel.register();
    let job2 = state.search_semantic.semantic_cancel.register();
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 2);

    // First job exits early; second job remains tracked and cancellable.
    drop(job1);
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 1);

    let cancel_res = state.dispatch(&req("cancelSemanticUpdate", json!({})));
    assert!(cancel_res.ok);
    assert!(job2.token().load(AtomicOrdering::SeqCst));

    // A concurrent searchScrapsSemantic after job1 exited cannot clear job2's cancellation.
    let search_res = state.dispatch(&req(
        "searchScrapsSemantic",
        json!(["independent tokens", 5]),
    ));
    assert!(search_res.ok);
    assert!(
            job2.token().load(AtomicOrdering::SeqCst),
            "second overlapping semanticUpdate must remain cancelled even after first exits and search runs"
        );
    state.search_semantic.semantic_refresh.wait_idle();
    drop(job2);
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 0);

    // Concurrent overlapping semanticUpdate calls + cancelSemanticUpdate + searchScrapsSemantic
    // leave zero leaked tokens and allow a subsequent semanticUpdate to succeed cleanly.
    std::thread::scope(|s| {
        let s1 = Arc::clone(&state);
        let s2 = Arc::clone(&state);
        let s3 = Arc::clone(&state);
        s.spawn(move || {
            let _ = s1.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
        });
        s.spawn(move || {
            let _ = s2.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, false])));
        });
        s.spawn(move || {
            let _ = s3.dispatch(&req("cancelSemanticUpdate", json!({})));
            let _ = s3.dispatch(&req(
                "searchScrapsSemantic",
                json!(["independent tokens", 5]),
            ));
        });
    });
    state.search_semantic.semantic_refresh.wait_idle();
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 0);

    let final_upd = state.dispatch(&req("semanticUpdate", json!([{ "enabled": true }, true])));
    assert!(
        final_upd.ok,
        "semanticUpdate after prior cancellation must start with a fresh token: {:?}",
        final_upd.error
    );
    assert_eq!(state.search_semantic.semantic_cancel.active_count(), 0);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn export_plain_text_params_support_positional_and_named_shapes() {
    let (content, encoding, suggested) =
        parse_export_plain_text_params(&json!(["# Title\n**Body**", "Shift_JIS", "note.txt"]));
    assert_eq!(content, "# Title\n**Body**");
    assert_eq!(encoding, "Shift_JIS");
    assert_eq!(suggested.as_deref(), Some("note.txt"));

    let (content_named, encoding_named, suggested_named) = parse_export_plain_text_params(&json!({
        "content": "hello",
        "encoding": "UTF-16LE",
        "suggestedName": "summary.txt"
    }));
    assert_eq!(content_named, "hello");
    assert_eq!(encoding_named, "UTF-16LE");
    assert_eq!(suggested_named.as_deref(), Some("summary.txt"));

    let (content_def, encoding_def, suggested_def) =
        parse_export_plain_text_params(&json!(["only content"]));
    assert_eq!(content_def, "only content");
    assert_eq!(encoding_def, "UTF-8");
    assert_eq!(suggested_def, None);

    let (_, encoding_blank, suggested_blank) =
        parse_export_plain_text_params(&json!(["body", "   ", "  "]));
    assert_eq!(encoding_blank, "UTF-8");
    assert_eq!(suggested_blank, None);
}

#[test]
fn write_exported_plain_text_strips_markdown_and_preserves_encoding() {
    let (root, _) = temp_env("export-plain-text");

    let md = "# 議事録\n\n- **重要**: [資料](https://example.com)を確認\n<!-- hidden -->\n[old](note_history_20260401_120000.md)\n";
    let expected = "議事録\n\n- 重要: 資料を確認";

    // 1. Shift_JIS export writes valid Shift_JIS bytes with stripped Markdown.
    let sjis_path = root.join("sjis_export.txt");
    let sjis_resp = write_exported_plain_text("req-1", &sjis_path, md, "Shift_JIS");
    assert!(
        sjis_resp.ok,
        "Shift_JIS export failed: {:?}",
        sjis_resp.error
    );
    let sjis_loaded = NoteFileStore::read_note(&sjis_path).expect("read Shift_JIS export");
    assert_eq!(sjis_loaded.encoding_name, "Shift_JIS");
    assert_eq!(sjis_loaded.content, expected);

    // 2. UTF-16LE export writes BOM + UTF-16LE bytes with stripped Markdown.
    let utf16_path = root.join("utf16_export.txt");
    let utf16_resp = write_exported_plain_text("req-2", &utf16_path, md, "UTF-16LE");
    assert!(
        utf16_resp.ok,
        "UTF-16LE export failed: {:?}",
        utf16_resp.error
    );
    let raw_utf16 = std::fs::read(&utf16_path).expect("read raw UTF-16LE bytes");
    assert!(raw_utf16.starts_with(&[0xFF, 0xFE]));
    let utf16_loaded = NoteFileStore::read_note(&utf16_path).expect("read UTF-16LE export");
    assert_eq!(utf16_loaded.encoding_name, "UTF-16LE");
    assert_eq!(utf16_loaded.content, expected);

    // 3. Lossy Shift_JIS export fails with FILE_ENCODING_LOSSY without creating a corrupt file.
    let lossy_path = root.join("lossy_export.txt");
    let lossy_resp =
        write_exported_plain_text("req-3", &lossy_path, "# Title\nEmoji 🎉", "Shift_JIS");
    assert!(!lossy_resp.ok);
    assert_eq!(
        lossy_resp
            .result
            .as_ref()
            .and_then(|v| v.get("code"))
            .and_then(Value::as_str),
        Some("FILE_ENCODING_LOSSY")
    );
    assert!(
        !lossy_path.exists(),
        "lossy Shift_JIS export must not create a corrupt file on disk"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn pty_suggest_dirs_and_recent_sessions_rpc_contracts() {
    let (root, state) = temp_env("pty-launcher-rpc");
    let note_dir = root.join("notes-proj");
    std::fs::create_dir_all(&note_dir).unwrap();
    let note_file = note_dir.join("todo.md");
    std::fs::write(&note_file, "# Todo").unwrap();

    // 1. ptySuggestDirs returns structured { path, label, reason } entries including active note dir
    let suggest_resp = state.dispatch(&req("ptySuggestDirs", json!([note_file.to_string_lossy()])));
    assert!(
        suggest_resp.ok,
        "ptySuggestDirs failed: {:?}",
        suggest_resp.error
    );
    let items = suggest_resp
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("ptySuggestDirs must return a JSON array");
    assert!(!items.is_empty());
    assert_eq!(
        items[0]["path"].as_str(),
        Some(note_dir.to_string_lossy().as_ref())
    );
    assert_eq!(items[0]["reason"].as_str(), Some("note"));
    assert_eq!(items[0]["label"].as_str(), Some("notes-proj"));

    // 2. ptyHistory(id) remains unchanged for scrollback lookup
    let hist_resp = state.dispatch(&req("ptyHistory", json!(["missing-session"])));
    assert!(hist_resp.ok);
    assert_eq!(hist_resp.result, Some(json!("")));

    // 3. ptyRecentSessions persists and returns structured recent session metadata across restarts
    state
        .media_pty
        .pty_mgr
        .record_recent_session(pty::RecentSessionEntry {
            id: "cc-1".into(),
            preset: "cc".into(),
            dir: note_dir.to_string_lossy().into_owned(),
            label: "auth-fix".into(),
            cli_session_id: "cli-42".into(),
            status: "dormant".into(),
            updated_at: 1_700_000_000_000,
        });
    drop(state);

    let restarted = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test".to_string(),
        },
        None,
    );
    let recent_resp = restarted.dispatch(&req("ptyRecentSessions", json!({})));
    assert!(
        recent_resp.ok,
        "ptyRecentSessions failed: {:?}",
        recent_resp.error
    );
    let recent = recent_resp
        .result
        .as_ref()
        .and_then(Value::as_array)
        .expect("ptyRecentSessions must return a JSON array");
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0]["id"], "cc-1");
    assert_eq!(recent[0]["preset"], "cc");
    assert_eq!(recent[0]["label"], "auth-fix");
    assert_eq!(recent[0]["cliSessionId"], "cli-42");
    assert_eq!(recent[0]["status"], "dormant");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn save_config_merges_unmanaged_sections_and_honors_deletions() {
    let dir = std::env::temp_dir().join(format!("syki_cfg_merge_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    let state = CoreState::new(
        RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "test-merge".to_string(),
        },
        None,
    );
    let initial = json!({
        "ocr": { "engine": "ai" },
        "gitSync": { "enabled": true },
        "cfBridge": { "token": "keep" },
        "whisper": { "threads": 4, "transcriptMode": "intended" },
        "hostView": { "zoom": 1.1 },
        "unknownCustom": { "x": 42 },
        "scrap_dir": "C:\\legacy",
        "text": { "apiKey": "sk-old", "model": "gpt-5" },
        "general": { "language": "en", "cloudConsent": { "api.openai.com": "2026-01-01" } },
        "shortcuts": { "inlinePrompt": "Ctrl+K", "llmModal": "Ctrl+L" }
    });
    state
        .config_session
        .config_store
        .save_raw(&serde_json::to_string(&initial).unwrap())
        .expect("seed");

    let patch = json!({
        "general": { "language": "ja", "cloudConsent": { "api.openai.com": null } },
        "text": { "apiKey": null },
        "shortcuts": { "inlinePrompt": "Ctrl+L", "llmModal": null },
        "scrap_dir": null
    });
    let resp = state.dispatch(&req(
        "saveConfig",
        json!([serde_json::to_string(&patch).unwrap()]),
    ));
    assert!(resp.ok, "saveConfig failed: {:?}", resp.error);

    let disk: Value = serde_json::from_str(&state.get_config_raw().expect("load")).expect("json");
    assert_eq!(disk["ocr"], initial["ocr"]);
    assert_eq!(disk["gitSync"], initial["gitSync"]);
    assert_eq!(disk["cfBridge"], initial["cfBridge"]);
    assert_eq!(disk["whisper"], initial["whisper"]);
    assert_eq!(disk["hostView"], initial["hostView"]);
    assert_eq!(disk["unknownCustom"], initial["unknownCustom"]);
    assert_eq!(disk["general"]["language"], "ja");
    assert!(disk["general"]["cloudConsent"]
        .get("api.openai.com")
        .is_none());
    assert!(disk["text"].get("apiKey").is_none());
    assert_eq!(disk["text"]["model"], "gpt-5");
    assert_eq!(disk["shortcuts"]["inlinePrompt"], "Ctrl+L");
    assert!(disk["shortcuts"].get("llmModal").is_none());
    assert!(disk.get("scrap_dir").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn concurrent_desktop_save_and_cli_set_preserve_both_and_sync_host_state() {
    let dir = std::env::temp_dir().join(format!("syki_cfg_concurrent_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    let state = Arc::new(CoreState::new(
        RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "test-concurrent".to_string(),
        },
        None,
    ));
    let events = attach_event_collector(&state);

    let s1 = Arc::clone(&state);
    let s2 = Arc::clone(&state);
    let t1 = std::thread::spawn(move || {
        for i in 0..10 {
            let patch = json!({
                "general": { "language": if i % 2 == 0 { "en" } else { "ja" } },
                "customDesktop": { "step": i }
            });
            let resp = s1.dispatch(&req(
                "saveConfig",
                json!([serde_json::to_string(&patch).unwrap()]),
            ));
            assert!(resp.ok, "desktop save failed: {:?}", resp.error);
        }
    });
    let t2 = std::thread::spawn(move || {
        s2.set_config_key_from_cli("general.editLedger", json!(true), None)
            .expect("cli set editLedger");
        s2.set_config_key_from_cli(
            "voice.realtime.whisper.transcriptMode",
            json!("intended"),
            None,
        )
        .expect("cli set transcriptMode");
        s2.set_config_key_from_cli(
            "voice.realtime.whisper.focusVoicePath",
            json!("C:\\voice\\focus.wav"),
            None,
        )
        .expect("cli set focusVoicePath");
    });
    t1.join().expect("desktop thread");
    t2.join().expect("cli thread");

    let disk: Value = serde_json::from_str(&state.get_config_raw().expect("load")).expect("json");
    assert_eq!(disk["customDesktop"]["step"], 9);
    assert_eq!(disk["general"]["editLedger"], true);
    assert_eq!(
        disk["voice"]["realtime"]["whisper"]["transcriptMode"],
        "intended"
    );
    assert_eq!(
        disk["voice"]["realtime"]["whisper"]["focusVoicePath"],
        "C:\\voice\\focus.wav"
    );
    assert!(
        state
            .workspace
            .edit_ledger_enabled
            .load(AtomicOrdering::Acquire),
        "edit_ledger_enabled must stay synchronized with CLI config.set"
    );
    let emitted = events.lock().unwrap();
    assert!(
        emitted.iter().any(|ev| ev.topic == "config:changed"
            && ev.payload["key"] == "voice.realtime.whisper.focusVoicePath"),
        "CLI config.set must emit config:changed notifications"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn concurrent_same_path_save_file_checked_serializes_conflict_detection_and_leaves_no_lock_files() {
    let (root, state) = temp_env("concurrent-note-same-path");
    let state = Arc::new(state);
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).unwrap();
    let note_path = note_dir.join("shared.md");

    let seed = state.dispatch(&req(
        "saveFile",
        json!([note_path.to_string_lossy(), "v0-initial", "UTF-8"]),
    ));
    assert!(seed.ok, "seed saveFile failed: {:?}", seed.error);
    let base_sig = seed.result.as_ref().unwrap()["sig"]
        .as_str()
        .unwrap()
        .to_string();

    let barrier = Arc::new(std::sync::Barrier::new(4));
    let results: Vec<(String, Value)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for i in 0..4 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            let p = note_path.clone();
            let sig = base_sig.clone();
            handles.push(s.spawn(move || {
                let body = format!("concurrent-edit-{i}");
                b.wait();
                let resp = st.dispatch(&req(
                    "saveFileChecked",
                    json!([p.to_string_lossy(), body, "UTF-8", sig]),
                ));
                assert!(resp.ok, "saveFileChecked errored: {:?}", resp.error);
                (body, resp.result.unwrap())
            }));
        }
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });

    let winners: Vec<&(String, Value)> = results
        .iter()
        .filter(|(_, r)| r["success"] == json!(true) && r["conflict"] == json!(false))
        .collect();
    let conflicts: Vec<&(String, Value)> = results
        .iter()
        .filter(|(_, r)| r["success"] == json!(false) && r["conflict"] == json!(true))
        .collect();
    assert_eq!(
        winners.len(),
        1,
        "exactly one concurrent saveFileChecked with the same expectSig must succeed"
    );
    assert_eq!(conflicts.len(), 3);

    let disk_body = std::fs::read_to_string(&note_path).unwrap();
    assert_eq!(disk_body, winners[0].0);

    let sig_resp = state.dispatch(&req(
        "checkFilesDiskSig",
        json!([[note_path.to_string_lossy()]]),
    ));
    assert!(sig_resp.ok);
    let reported_sig = sig_resp.result.as_ref().unwrap()[0]["sig"]
        .as_str()
        .unwrap();
    assert_eq!(reported_sig, cyrb53_utf16_sig(&disk_body));

    // Verify zero lock files were created inside the user note directory.
    let entries: Vec<String> = std::fs::read_dir(&note_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["shared.md".to_string()]);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_create_note_in_folder_assigns_unique_paths_without_overwriting() {
    let (root, state) = temp_env("concurrent-create-note");
    let state = Arc::new(state);
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(6));
    let created: Vec<(String, PathBuf)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for i in 0..6 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            let dir = note_dir.clone();
            handles.push(s.spawn(move || {
                let body = format!("unique-note-body-{i}");
                b.wait();
                let resp = st.dispatch(&req(
                    "createNoteInFolder",
                    json!([body, "UTF-8", "draft.md", dir.to_string_lossy()]),
                ));
                assert!(resp.ok, "createNoteInFolder failed: {:?}", resp.error);
                let p = PathBuf::from(resp.result.unwrap()["path"].as_str().unwrap());
                (body, p)
            }));
        }
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });

    let mut seen = HashSet::new();
    for (body, path) in &created {
        assert!(
            seen.insert(normalize_path_key(path)),
            "duplicate path assigned: {}",
            path.display()
        );
        assert_eq!(std::fs::read_to_string(path).unwrap(), *body);
    }

    // Only the 6 created .md notes exist (no lock files).
    let file_count = std::fs::read_dir(&note_dir).unwrap().count();
    assert_eq!(file_count, 6);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn different_note_paths_save_in_parallel_without_cross_file_blocking() {
    let (root, state) = temp_env("parallel-different-notes");
    let state = Arc::new(state);
    let note_dir = root.join("notes");
    std::fs::create_dir_all(&note_dir).unwrap();
    let path_a = note_dir.join("note_a.md");
    let path_b = note_dir.join("note_b.md");

    // Hold the per-path lock for note_a while saving note_b on another thread.
    let lock_a = state.workspace.note_path_locks.lock_for(&path_a);
    let _guard_a = lock_a.lock().unwrap();

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let st = Arc::clone(&state);
    let p_b = path_b.clone();
    let worker = std::thread::spawn(move || {
        let resp = st.dispatch(&req(
            "saveFile",
            json!([p_b.to_string_lossy(), "note-b-body", "UTF-8"]),
        ));
        let _ = done_tx.send(resp.ok);
    });

    assert!(
        done_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("saveFile to a different path must not block on note_a's lock"),
        "saveFile for note_b must succeed"
    );
    worker.join().unwrap();
    drop(_guard_a);
    assert_eq!(std::fs::read_to_string(&path_b).unwrap(), "note-b-body");

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_nerve_saves_and_reads_never_return_mismatched_pair() {
    let (root, state) = temp_env("concurrent-nerve-state");
    let state = Arc::new(state);
    let done = Arc::new(AtomicBool::new(false));
    let barrier = Arc::new(std::sync::Barrier::new(4));

    std::thread::scope(|s| {
        for writer in 0..2 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            s.spawn(move || {
                b.wait();
                for step in 0..20 {
                    let rev = writer * 100 + step;
                    let tsv = format!("rev\t{rev}\n");
                    let meta = format!(r#"{{"rev":{rev}}}"#);
                    let resp = st.dispatch(&req("saveNerveState", json!([tsv, meta])));
                    assert!(resp.ok, "saveNerveState failed: {:?}", resp.error);
                }
            });
        }

        let mut readers = Vec::new();
        for _ in 0..2 {
            let st = Arc::clone(&state);
            let b = Arc::clone(&barrier);
            let d = Arc::clone(&done);
            readers.push(s.spawn(move || {
                b.wait();
                while !d.load(AtomicOrdering::Acquire) {
                    let resp = st.dispatch(&req("getNerveState", json!([])));
                    assert!(resp.ok, "getNerveState failed: {:?}", resp.error);
                    let res = resp.result.unwrap();
                    if res["exists"] == json!(true) {
                        let tsv = res["tsv"].as_str().unwrap();
                        let meta: Value =
                            serde_json::from_str(res["metaJson"].as_str().unwrap()).unwrap();
                        let tsv_rev: usize = tsv
                            .trim()
                            .strip_prefix("rev\t")
                            .expect("valid tsv prefix")
                            .parse()
                            .expect("valid rev int");
                        let meta_rev = meta["rev"].as_u64().unwrap() as usize;
                        assert_eq!(
                            tsv_rev, meta_rev,
                            "nerve.tsv and nerve_meta.json must always match"
                        );
                    }
                }
            }));
        }

        // Let writers finish, then stop readers.
        std::thread::sleep(std::time::Duration::from_millis(50));
        done.store(true, AtomicOrdering::Release);
        for r in readers {
            r.join().unwrap();
        }
    });

    let final_resp = state.dispatch(&req("getNerveState", json!([])));
    assert!(final_resp.ok);
    let final_res = final_resp.result.unwrap();
    assert_eq!(final_res["exists"], json!(true));
    let tsv_rev: usize = final_res["tsv"]
        .as_str()
        .unwrap()
        .trim()
        .strip_prefix("rev\t")
        .unwrap()
        .parse()
        .unwrap();
    let meta: Value = serde_json::from_str(final_res["metaJson"].as_str().unwrap()).unwrap();
    assert_eq!(tsv_rev, meta["rev"].as_u64().unwrap() as usize);

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_save_config_and_set_config_key_stay_synchronized_and_fail_closed() {
    let (root, state) = temp_env("concurrent-config-sync");
    let state = Arc::new(state);
    assert!(
        state
            .dispatch(&req(
                "saveConfig",
                json!([{ "general": { "language": "ja", "editLedger": false } }]),
            ))
            .ok
    );

    let barrier = Arc::new(std::sync::Barrier::new(3));
    std::thread::scope(|s| {
        let st1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        s.spawn(move || {
            b1.wait();
            for i in 0..10 {
                let enabled = i % 2 == 0;
                st1.set_config_key("general.editLedger", json!(enabled), None, false)
                    .expect("set_config_key editLedger");
            }
        });

        let st2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        s.spawn(move || {
            b2.wait();
            for i in 0..10 {
                let resp = st2.dispatch(&req(
                    "saveConfig",
                    json!([{ "general": { "language": "ja", "editLedger": i % 2 == 1 } }]),
                ));
                assert!(resp.ok, "saveConfig failed: {:?}", resp.error);
            }
        });

        let st3 = Arc::clone(&state);
        let b3 = Arc::clone(&barrier);
        s.spawn(move || {
            b3.wait();
            for _ in 0..15 {
                let resp = st3.dispatch(&req("getConfig", json!([])));
                assert!(resp.ok);
            }
        });
    });

    let disk_raw = std::fs::read_to_string(state.config_store().path()).unwrap();
    let disk_edit_ledger = parse_edit_ledger_from_json(&disk_raw);
    assert_eq!(
        state
            .workspace
            .edit_ledger_enabled
            .load(AtomicOrdering::Acquire),
        disk_edit_ledger,
        "edit_ledger_enabled must match final config.json on disk"
    );

    // Malformed config.json fails closed on set_config_key without modifying disk.
    let malformed = "{broken-json";
    std::fs::write(state.config_store().path(), malformed).unwrap();
    assert!(state
        .set_config_key("general.autoSave", json!(true), None, false)
        .is_err());
    assert_eq!(
        std::fs::read_to_string(state.config_store().path()).unwrap(),
        malformed
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn concurrent_plugin_trust_updates_persist_latest_state_and_do_not_block_in_memory_checks() {
    let (root, state) = temp_env("concurrent-trust-registry");
    let state = Arc::new(state);
    assert_eq!(classify_rpc_lane("revokePlugin"), RpcLane::Io);

    // 1. Holding trust_persist_lock (simulating slow disk write) must NOT block in-memory policy checks.
    let persist_guard = state.policy_trust.trust_persist_lock.lock().unwrap();
    let (eval_tx, eval_rx) = std::sync::mpsc::channel();
    let st_eval = Arc::clone(&state);
    let eval_thread = std::thread::spawn(move || {
        let decision = st_eval.evaluate_rpc_plugin_run_policy("demo", "demo.cmd", true);
        let _ = eval_tx.send(decision.verdict);
    });
    assert!(
        eval_rx
            .recv_timeout(std::time::Duration::from_secs(2))
            .is_ok(),
        "in-memory policy check must not block while trust persistence lock is held"
    );
    eval_thread.join().unwrap();
    drop(persist_guard);

    // 2. Rapid concurrent alternating approvals, revocations, dev-mode, program, and PTY approvals.
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(&demo_dir).unwrap();
    std::fs::write(demo_dir.join("plugin.js"), "export default { id: 'demo' };").unwrap();
    let digest = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(4));
    std::thread::scope(|s| {
        let st1 = Arc::clone(&state);
        let b1 = Arc::clone(&barrier);
        let d1 = digest.clone();
        s.spawn(move || {
            b1.wait();
            for _ in 0..12 {
                let _ = st1.dispatch(&req("approvePlugin", json!(["demo", d1, ["llm"]])));
                let _ = st1.dispatch(&req("setPluginDevMode", json!(["demo", true])));
            }
        });
        let st2 = Arc::clone(&state);
        let b2 = Arc::clone(&barrier);
        s.spawn(move || {
            b2.wait();
            for _ in 0..12 {
                let _ = st2.dispatch(&req("revokePlugin", json!(["demo"])));
            }
        });
        let st3 = Arc::clone(&state);
        let b3 = Arc::clone(&barrier);
        s.spawn(move || {
            b3.wait();
            for i in 0..10 {
                let _ = st3.dispatch(&req("approveProgram", json!([format!("tool{i}")])));
            }
        });
        let st4 = Arc::clone(&state);
        let b4 = Arc::clone(&barrier);
        s.spawn(move || {
            b4.wait();
            let _ = st4.dispatch(&req("approvePty", json!([])));
        });
    });

    // Final explicit revoke after concurrent storm must survive restart.
    let _ = state.dispatch(&req("approvePlugin", json!(["demo", digest, ["llm"]])));
    let revoke_resp = state.dispatch(&req("revokePlugin", json!(["demo"])));
    assert!(revoke_resp.ok);

    let in_memory_json =
        serde_json::to_value(state.policy_trust.policy.lock().unwrap().registry()).unwrap();
    let disk_raw = std::fs::read_to_string(root.join("trust-registry.json")).unwrap();
    let disk_json: Value = serde_json::from_str(&disk_raw).unwrap();
    assert_eq!(
        disk_json, in_memory_json,
        "trust-registry.json on disk must match final in-memory policy state"
    );

    // Simulate restart: revoked plugin must remain revoked.
    let restarted = CoreState::new(
        RuntimeEnv {
            data_dir: root.clone(),
            instance_id: "test-restart".to_string(),
        },
        None,
    );
    let eval_after_restart = restarted.dispatch(&req("evaluatePluginLoad", json!(["demo"])));
    assert!(eval_after_restart.ok);
    assert_eq!(eval_after_restart.result.unwrap()["allowed"], json!(false));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn trust_persistence_failure_during_load_and_reload_is_surfaced_and_audited() {
    let (root, state) = temp_env("trust-persist-error");
    let demo_dir = root.join("plugins").join("demo");
    std::fs::create_dir_all(&demo_dir).unwrap();
    std::fs::write(demo_dir.join("plugin.js"), "export default { v: 1 };").unwrap();
    let h1 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    assert!(
        state
            .dispatch(&req("approvePlugin", json!(["demo", h1, ["llm"]])))
            .ok
    );

    // Tamper with plugin and make trust-registry.json unwritable by replacing it with a directory.
    std::fs::write(demo_dir.join("plugin.js"), "export default { v: 2 };").unwrap();
    let trust_path = root.join("trust-registry.json");
    let _ = std::fs::remove_file(&trust_path);
    std::fs::create_dir_all(&trust_path).unwrap();

    let load_resp = state.dispatch(&req("evaluatePluginLoad", json!(["demo"])));
    assert!(load_resp.ok);
    let load_res = load_resp.result.unwrap();
    assert_eq!(load_res["ruleId"], json!("plugin.load.hash_mismatch"));
    assert!(
        load_res["persistError"]
            .as_str()
            .map(|s| !s.is_empty())
            .unwrap_or(false),
        "evaluatePluginLoad must surface persistError on trust write failure: {load_res:?}"
    );
    let audit_after_load = state.policy_trust.policy.lock().unwrap().audit_log();
    assert!(
        audit_after_load
            .iter()
            .any(|d| d.rule_id == "trust.persist.failed"),
        "audit log must record trust.persist.failed on load"
    );

    // Re-approve in memory at h2, tamper to v3, and verify reload evaluation also records failure.
    let h2 = PolicyDecisionEngine::sha256_plugin_dir(&demo_dir).unwrap();
    {
        let mut engine = state.policy_trust.policy.lock().unwrap();
        engine.approve_plugin_with_permissions("demo", &h2, &["llm".to_string()]);
    }
    std::fs::write(demo_dir.join("plugin.js"), "export default { v: 3 };").unwrap();
    let before_count = state
        .policy_trust
        .policy
        .lock()
        .unwrap()
        .audit_log()
        .iter()
        .filter(|d| d.rule_id == "trust.persist.failed")
        .count();
    let reload_decision = state.evaluate_plugin_reload_policy("demo", &demo_dir);
    assert_eq!(reload_decision.rule_id, "plugin.reload.hash_changed");
    let after_count = state
        .policy_trust
        .policy
        .lock()
        .unwrap()
        .audit_log()
        .iter()
        .filter(|d| d.rule_id == "trust.persist.failed")
        .count();
    assert_eq!(
        after_count,
        before_count + 1,
        "evaluate_plugin_reload_policy must record trust.persist.failed when save fails"
    );

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn domain_route_tables_have_unique_methods_and_partitioned_state_handles() {
    let mut seen = std::collections::HashSet::new();
    let mut count = 0usize;
    for table in DOMAIN_ROUTE_TABLES {
        for route in *table {
            assert!(
                seen.insert(route.method),
                "duplicate RPC route method registered: {}",
                route.method
            );
            assert_eq!(classify_rpc_lane(route.method), route.lane);
            count += 1;
        }
    }
    assert!(
        count >= 140,
        "expected >= 140 registered RPC routes, got {count}"
    );
    assert_eq!(
        classify_rpc_lane("unknownFutureRpcMethod"),
        RpcLane::Blocking
    );
}

#[test]
fn transcribe_voice_cache_returns_structured_outcomes_and_preserves_wav_on_disk() {
    use base64::Engine as _;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn serve_one_http_response(status_line: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock gemini");
        let addr = listener.local_addr().expect("local addr");
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let mut expected_total: Option<usize> = None;
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if expected_total.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let hdr_end = pos + 4;
                            let hdr = String::from_utf8_lossy(&raw[..hdr_end]);
                            let content_len = hdr
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            expected_total = Some(hdr_end + content_len);
                        }
                    }
                    if let Some(total) = expected_total {
                        if raw.len() >= total {
                            break;
                        }
                    }
                }
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        format!("http://127.0.0.1:{}/v1beta", addr.port())
    }

    let (root, state) = temp_env("transcribe-voice-cache-structured");
    let wav = speech::encode_wav_pcm16(&[0, 1200, -1200, 600], 16_000, 1);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
    let cached = speech::save_audio_to_cache(&state.workspace.env.data_dir, &b64, "audio/wav")
        .expect("save cache");
    let cached_str = cached.to_string_lossy().into_owned();
    let expected_cache_path = syki_core::open_target::strip_local_verbatim_prefix(
        &std::fs::canonicalize(&cached).expect("canonicalize cached wav"),
    )
    .to_string_lossy()
    .into_owned();

    // 1. Full success returns structured JSON and does NOT delete the WAV file on disk.
    let ok_base = serve_one_http_response(
        "200 OK",
        r#"{"candidates":[{"content":{"parts":[{"text":"recovered meeting notes"}]}}]}"#,
    );
    let ok_cfg = json!({
        "engine": "gemini",
        "baseUrl": ok_base,
        "apiKey": "test-key",
        "model": "gemini-2.5-flash",
        "apiStyle": "generateContent",
        "timeout": 30
    })
    .to_string();
    let ok_resp = state.dispatch(&req("transcribeVoiceCache", json!([&cached_str, ok_cfg])));
    assert!(
        ok_resp.ok,
        "expected ok response, got err: {:?}",
        ok_resp.error
    );
    let ok_res = ok_resp.result.expect("ok result payload");
    assert_eq!(ok_res["text"], json!("recovered meeting notes"));
    assert_eq!(ok_res["partial"], json!(false));
    assert_eq!(ok_res["noSpeech"], json!(false));
    assert_eq!(ok_res["error"], json!(""));
    assert_eq!(ok_res["errorCode"], json!(""));
    assert_eq!(ok_res["failedChunks"], json!([]));
    assert_eq!(ok_res["cachePath"], json!(&expected_cache_path));
    assert!(
        !ok_res["cachePath"]
            .as_str()
            .unwrap_or("")
            .starts_with(r"\\?\"),
        "cachePath must not expose a Windows verbatim prefix"
    );
    assert!(
        cached.exists(),
        "transcribeVoiceCache must NOT delete WAV cache on backend success"
    );

    // 2. Silent recording returns structured noSpeech payload and preserves WAV until frontend discards it.
    let silent_base = serve_one_http_response(
        "200 OK",
        r#"{"candidates":[{"content":{"parts":[{"text":""}]}}]}"#,
    );
    let silent_cfg = json!({
        "engine": "gemini",
        "baseUrl": silent_base,
        "apiKey": "test-key",
        "model": "gemini-2.5-flash",
        "apiStyle": "generateContent",
        "timeout": 30
    })
    .to_string();
    let silent_resp = state.dispatch(&req(
        "transcribeVoiceCache",
        json!([&cached_str, silent_cfg]),
    ));
    assert!(
        silent_resp.ok,
        "expected structured ok response for noSpeech"
    );
    let silent_res = silent_resp.result.expect("noSpeech result payload");
    assert_eq!(silent_res["text"], json!(""));
    assert_eq!(silent_res["partial"], json!(false));
    assert_eq!(silent_res["noSpeech"], json!(true));
    assert_eq!(silent_res["errorCode"], json!("SPEECH_NO_SPEECH"));
    assert_eq!(silent_res["failedChunks"], json!([]));
    assert_eq!(silent_res["cachePath"], json!(&expected_cache_path));
    assert!(
        cached.exists(),
        "noSpeech must keep WAV until frontend discards it"
    );

    // 3. Hard failure returns structured error payload and preserves WAV cache on disk.
    let fail_base = serve_one_http_response(
        "500 Internal Server Error",
        r#"{"error":{"message":"backend failure"}}"#,
    );
    let fail_cfg = json!({
        "engine": "gemini",
        "baseUrl": fail_base,
        "apiKey": "test-key",
        "model": "gemini-2.5-flash",
        "apiStyle": "generateContent",
        "timeout": 30
    })
    .to_string();
    let fail_resp = state.dispatch(&req("transcribeVoiceCache", json!([&cached_str, fail_cfg])));
    assert!(fail_resp.ok, "expected structured ok response for failure");
    let fail_res = fail_resp.result.expect("failure result payload");
    assert_eq!(fail_res["text"], json!(""));
    assert_eq!(fail_res["partial"], json!(false));
    assert_eq!(fail_res["noSpeech"], json!(false));
    assert!(!fail_res["error"].as_str().unwrap_or("").is_empty());
    assert_eq!(fail_res["errorCode"], json!("SPEECH_CLOUD_API_ERROR"));
    assert_eq!(fail_res["failedChunks"], json!([]));
    assert_eq!(fail_res["cachePath"], json!(&expected_cache_path));
    assert!(cached.exists(), "failure must keep WAV on disk");

    // 4. Partial outcome helper preserves recovered text alongside failedChunks and cachePath.
    let partial_payload = speech::TranscriptionOutcome::partial(
        "chunk one recovered",
        "Gemini APIエラー (429): rate limit",
        vec![1],
    )
    .with_cache_path(&cached_str)
    .to_transcribe_cache_payload();
    assert_eq!(partial_payload["text"], json!("chunk one recovered"));
    assert_eq!(partial_payload["partial"], json!(true));
    assert_eq!(partial_payload["noSpeech"], json!(false));
    assert_eq!(
        partial_payload["errorCode"],
        json!("SPEECH_CLOUD_RATE_LIMIT")
    );
    assert_eq!(partial_payload["failedChunks"], json!([1]));
    assert_eq!(partial_payload["cachePath"], json!(&cached_str));

    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn evaluate_plugin_load_early_return_denials_include_stable_rule_ids() {
    let root = make_temp_dir("evaluate_plugin_load_rule_ids");
    let state = make_state(&root);

    // 1. Empty / whitespace pluginId -> plugin.load.invalid_id
    let empty_resp = state.dispatch(&req("evaluatePluginLoad", json!(["   "])));
    assert!(empty_resp.ok);
    let empty_val = empty_resp.result.expect("empty pluginId payload");
    assert_eq!(empty_val["allowed"], false);
    assert_eq!(empty_val["verdict"], "deny");
    assert_eq!(empty_val["ruleId"], "plugin.load.invalid_id");

    // 2. Nonexistent plugin -> plugin.load.not_found
    let missing_resp = state.dispatch(&req("evaluatePluginLoad", json!(["does-not-exist"])));
    assert!(missing_resp.ok);
    let missing_val = missing_resp.result.expect("missing plugin payload");
    assert_eq!(missing_val["allowed"], false);
    assert_eq!(missing_val["verdict"], "deny");
    assert_eq!(missing_val["ruleId"], "plugin.load.not_found");

    // 3. Directory exceeding MAX_PLUGIN_DIR_DEPTH -> plugin.load.hash_error
    let deep_root = root.join("plugins").join("deep-plug");
    std::fs::create_dir_all(&deep_root).unwrap();
    std::fs::write(
        deep_root.join("plugin.js"),
        b"export default { id: 'deep-plug', init() {} };",
    )
    .unwrap();
    let mut nested = deep_root.clone();
    for _ in 0..18 {
        nested = nested.join("a");
    }
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(nested.join("leaf.js"), b"export const x = 1;").unwrap();

    let hash_err_resp = state.dispatch(&req("evaluatePluginLoad", json!(["deep-plug"])));
    assert!(hash_err_resp.ok);
    let hash_err_val = hash_err_resp.result.expect("hash error payload");
    assert_eq!(hash_err_val["allowed"], false);
    assert_eq!(hash_err_val["verdict"], "deny");
    assert_eq!(hash_err_val["ruleId"], "plugin.load.hash_error");

    let _ = std::fs::remove_dir_all(root);
}
