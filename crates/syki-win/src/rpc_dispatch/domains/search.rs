#[allow(unused_imports)]
use std::path::{Path, PathBuf};
#[allow(unused_imports)]
use std::sync::atomic::Ordering as AtomicOrdering;
#[allow(unused_imports)]
use std::sync::Arc;

#[allow(unused_imports)]
use serde_json::{json, Value};
#[allow(unused_imports)]
use syki_core::policy::{PolicyDecisionEngine, PolicyVerdict};
#[allow(unused_imports)]
use syki_core::rpc::{RpcEvent, RpcRequest, RpcResponse};
#[allow(unused_imports)]
use syki_core::rpc_router::{param_bool, param_json_str, param_str, param_str_vec, param_u64, param_value, resolve_search_roots, PlatformRpcHost};
#[allow(unused_imports)]
use syki_core::search::{filtered_file_paths_for_roots, normalize_path_key_str, search_roots_parallel, ScrapFilter, SearchResult};
#[allow(unused_imports)]
use syki_core::semindex::{embed_local_hash, inspect_local_semantic_index_status, invalidate_semantic_freshness_cache, is_semantic_index_fresh_cached, resolve_active_index_info, root_index_dir, semantic_status, sync_local_semantic_index_if_stale_with_progress, update_local_semantic_index_with_progress, MmapVectorIndex, SEMANTIC_CANCELLED_ERR};
#[allow(unused_imports)]
use syki_core::storage::{normalize_fs_path, ConfigStore, NoteFileStore, ScrapStore, StorageError};

#[allow(unused_imports)]
use crate::{assets_store, clipboard, dialogs, host_lifecycle, ime, llm, meeting_audio, printing, pty, shell_pipe, speech};
#[allow(unused_imports)]
use super::state::*;
use super::{CoreState, RpcLane, RpcRoute};

fn handle_semantic_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let index_dir = state.workspace.env.data_dir.join("semindex");
                let sec = param_value(&req.params, 0, "section").unwrap_or_else(|| {
                    state.config_session.config_store
                        .load_raw()
                        .ok()
                        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                        .and_then(|v| v.get("semantic").cloned())
                        .unwrap_or_else(|| json!({}))
                });
                let enabled = sec
                    .get("enabled")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false);
                let base_url = sec
                    .pointer("/model/baseUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let model = sec
                    .pointer("/model/model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let destination = extract_host_port(base_url);
                let local = is_local_host(&destination);
                let consent_given = local
                    || sec
                        .pointer("/privacy/cloudConsent")
                        .and_then(|c| c.get(&destination))
                        .or_else(|| sec.get("consent").and_then(|c| c.get(&destination)))
                        .map(|v| {
                            v.as_bool() == Some(true)
                                || v.as_str().map(|s| !s.is_empty()).unwrap_or(false)
                        })
                        .unwrap_or(false);
                let scrap_dir = ScrapStore::resolve_scrap_dir(&state.config_session.config_store.scrap_dir());
                let folder_missing = !scrap_dir.is_dir();
                let (report, updated_time) =
                    if let Some((idx, stamp)) = state.cached_semantic_index_if_fresh(&index_dir) {
                        (
                            idx.status_report(enabled, stamp.vec_file.len),
                            stamp.vec_file.modified,
                        )
                    } else {
                        let updated_time = resolve_active_index_info(&index_dir)
                            .and_then(|info| std::fs::metadata(&info.vectors_path).ok())
                            .and_then(|m| m.modified().ok());
                        (semantic_status(&index_dir, enabled), updated_time)
                    };
                let diff = inspect_local_semantic_index_status(&scrap_dir, &index_dir);
                let exists = !diff.corrupt && report.state == "ready";
                let updated = updated_time
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                    .unwrap_or_default();
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "enabled": enabled,
                        "model": model,
                        "destination": destination,
                        "local": local,
                        "consent_given": consent_given,
                        "folder_missing": folder_missing,
                        "scrap_dir": scrap_dir.to_string_lossy(),
                        "exists": exists,
                        "corrupt": diff.corrupt,
                        "files": report.files_indexed,
                        "chunks": report.chunks_indexed,
                        "size_bytes": report.index_bytes,
                        "updated": updated,
                        "rebuild_needed": diff.rebuild_needed,
                        "new_files": diff.new_files,
                        "changed_files": diff.changed_files,
                        "removed_files": diff.removed_files,
                        "state": report.state,
                        "filesIndexed": report.files_indexed,
                        "chunksIndexed": report.chunks_indexed,
                        "indexBytes": report.index_bytes,
                        "simdBackend": report.simd_backend
                    }),
                )
            }
}

fn handle_semantic_update(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let sec = param_value(&req.params, 0, "section").unwrap_or_else(|| json!({}));
                if sec.get("enabled").and_then(|b| b.as_bool()) == Some(false) {
                    return RpcResponse::err(&req.id, "not_enabled");
                }
                let rebuild = param_bool(&req.params, 1, "rebuild").unwrap_or(false);
                let scrap_dir = ScrapStore::resolve_scrap_dir(&state.config_session.config_store.scrap_dir());
                let index_dir = state.workspace.env.data_dir.join("semindex");
                let cancel_guard = state.search_semantic.semantic_cancel.register();
                invalidate_semantic_freshness_cache(&scrap_dir);
                let sender_for_progress = Arc::clone(&state.host_ui.event_sender);
                let t0 = std::time::Instant::now();
                match update_local_semantic_index_with_progress(
                    &scrap_dir,
                    &index_dir,
                    rebuild,
                    Some(cancel_guard.token()),
                    move |files_done, files_total, chunks_done, chunks_total| {
                        SemanticRefreshCoordinator::emit_event(
                            &sender_for_progress,
                            "semantic:progress",
                            json!({
                                "filesDone": files_done,
                                "filesTotal": files_total,
                                "chunksDone": chunks_done,
                                "chunksTotal": chunks_total
                            }),
                        );
                    },
                ) {
                    Ok(stats) => {
                        // Drop cached entry after publishing the new generation so in-flight
                        // readers stay non-blocking during the rebuild and new reads switch cleanly.
                        state.clear_semantic_index_cache();
                        let secs = (t0.elapsed().as_secs_f64() * 10.0).round() / 10.0;
                        SemanticRefreshCoordinator::emit_event(
                            &state.host_ui.event_sender,
                            "semantic:progress",
                            json!({
                                "filesDone": stats.files,
                                "filesTotal": stats.files,
                                "chunksDone": stats.chunks,
                                "chunksTotal": stats.chunks
                            }),
                        );
                        RpcResponse::ok(
                            &req.id,
                            json!({
                                "files": stats.files,
                                "files_changed": stats.files_changed,
                                "files_removed": stats.files_removed,
                                "chunks": stats.chunks,
                                "embedded": stats.embedded,
                                "seconds": secs,
                                "rebuilt": stats.rebuilt,
                                "state": "ready"
                            }),
                        )
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_cancel_semantic_update(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                state.search_semantic.semantic_refresh.cancel_pending();
                state.search_semantic.semantic_cancel.cancel_all();
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_search_scraps_semantic(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let query = param_str(&req.params, 0, "query").unwrap_or_default();
                let limit = param_u64(&req.params, 1, "limit").unwrap_or(20) as usize;
                let filter_raw = param_str(&req.params, 2, "filter")
                    .or_else(|| param_value(&req.params, 2, "filter").map(|v| v.to_string()))
                    .unwrap_or_default();
                let filter = ScrapFilter::parse(&filter_raw).unwrap_or_default();
                let default_dir = state.config_session.config_store.scrap_dir();
                let roots = match resolve_search_roots_param(&req.params, 3, &default_dir) {
                    Ok(roots) => roots,
                    Err(e) => return RpcResponse::err(&req.id, e),
                };

                let allowed_files = if !filter.is_empty() {
                    let allowed = filtered_file_paths_for_roots(&roots, &filter);
                    if allowed.is_empty() {
                        return RpcResponse::ok(
                            &req.id,
                            json!({
                                "results": [],
                                "notes": [],
                                "truncated": false,
                                "semantic": true,
                                "pending": 0,
                                "leftOut": 0
                            }),
                        );
                    }
                    Some(allowed)
                } else {
                    None
                };

                let mut merged_hits: Vec<SearchResult> = Vec::new();
                let mut query_vecs: std::collections::HashMap<usize, Vec<f32>> =
                    std::collections::HashMap::new();
                let mut pending_roots: usize = 0;

                for root in &roots {
                    let resolved_root = ScrapStore::resolve_scrap_dir(root);
                    let index_dir =
                        root_index_dir(&state.workspace.env.data_dir, &default_dir, &resolved_root);

                    if !is_semantic_index_fresh_cached(&resolved_root, &index_dir) {
                        state.search_semantic.semantic_refresh
                            .schedule(resolved_root, index_dir.clone());
                        pending_roots += 1;
                    }
                    let idx_opt = state.load_or_cache_semantic_index(&index_dir);

                    if let Some(idx) = idx_opt {
                        let dim = idx.dim();
                        let q_vec = query_vecs
                            .entry(dim)
                            .or_insert_with(|| embed_local_hash(&query, dim));
                        let hits = match allowed_files.as_ref() {
                            Some(allowed) => idx.search_filtered_normalized(q_vec, limit, allowed),
                            None => idx.search(q_vec, limit),
                        };
                        merged_hits.extend(hits);
                    }
                }

                if !merged_hits.is_empty() {
                    let mut best_by_key: std::collections::HashMap<(String, usize), SearchResult> =
                        std::collections::HashMap::with_capacity(merged_hits.len());
                    for hit in merged_hits {
                        let line = hit.matches.first().map(|m| m.line).unwrap_or(0);
                        let score = hit
                            .matches
                            .first()
                            .and_then(|m| m.score)
                            .unwrap_or(f64::NEG_INFINITY);
                        let key = (normalize_path_key_str(&hit.file_path), line);
                        match best_by_key.get(&key) {
                            Some(existing)
                                if existing
                                    .matches
                                    .first()
                                    .and_then(|m| m.score)
                                    .unwrap_or(f64::NEG_INFINITY)
                                    >= score => {}
                            _ => {
                                best_by_key.insert(key, hit);
                            }
                        }
                    }
                    let mut ranked: Vec<SearchResult> = best_by_key.into_values().collect();
                    ranked.sort_by(|a, b| {
                        let sa = a.matches.first().and_then(|m| m.score).unwrap_or(0.0);
                        let sb = b.matches.first().and_then(|m| m.score).unwrap_or(0.0);
                        sb.total_cmp(&sa)
                            .then_with(|| a.file_path.cmp(&b.file_path))
                            .then_with(|| {
                                let la = a.matches.first().map(|m| m.line).unwrap_or(0);
                                let lb = b.matches.first().map(|m| m.line).unwrap_or(0);
                                la.cmp(&lb)
                            })
                    });
                    ranked.truncate(limit.max(1));
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "results": ranked,
                            "notes": [],
                            "truncated": false,
                            "semantic": true,
                            "pending": pending_roots,
                            "leftOut": 0
                        }),
                    );
                }

                let fallback = search_roots_parallel(&roots, &query, limit, &filter);
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "results": fallback,
                        "notes": [],
                        "truncated": false,
                        "semantic": false,
                        "pending": pending_roots,
                        "leftOut": 0
                    }),
                )
            }
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("semanticStatus", RpcLane::Search, handle_semantic_status),
    RpcRoute::new("semanticUpdate", RpcLane::Blocking, handle_semantic_update),
    RpcRoute::new("cancelSemanticUpdate", RpcLane::Fast, handle_cancel_semantic_update),
    RpcRoute::new("searchScrapsSemantic", RpcLane::Search, handle_search_scraps_semantic),
];
