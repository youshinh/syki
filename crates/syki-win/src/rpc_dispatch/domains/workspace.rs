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
use syki_core::rpc_router::{param_bool, param_json_str, param_str, param_str_ref, param_str_vec, param_u64, param_value, resolve_search_roots, PlatformRpcHost};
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

fn handle_append_edit_ledger(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                if !state.workspace.edit_ledger_enabled.load(AtomicOrdering::Acquire) {
                    return RpcResponse::ok(
                        &req.id,
                        json!({ "written": false, "reason": "disabled" }),
                    );
                }
                let line = match req.params.get(0) {
                    Some(Value::String(s)) => s.trim().to_string(),
                    Some(v) if v.is_object() => v.to_string(),
                    _ => return RpcResponse::err(&req.id, "appendEditLedger: missing JSON line"),
                };
                if line.is_empty() || serde_json::from_str::<Value>(&line).is_err() {
                    return RpcResponse::err(&req.id, "appendEditLedger: invalid JSON payload");
                }
                let ledger_path = state.workspace.env.data_dir.join("edit_ledger.jsonl");
                if !state.workspace.edit_ledger_dir_ready.load(AtomicOrdering::Acquire) {
                    if let Some(parent) = ledger_path.parent() {
                        if std::fs::create_dir_all(parent).is_ok() {
                            state.workspace.edit_ledger_dir_ready
                                .store(true, AtomicOrdering::Release);
                        }
                    }
                }
                let payload = format!("{line}\n");
                let append_once = |path: &Path| {
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(path)
                        .and_then(|mut f| std::io::Write::write_all(&mut f, payload.as_bytes()))
                };
                let write_res = match append_once(&ledger_path) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if let Some(parent) = ledger_path.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        append_once(&ledger_path)
                    }
                    other => other,
                };
                match write_res {
                    Ok(_) => RpcResponse::ok(
                        &req.id,
                        json!({ "written": true, "path": ledger_path.to_string_lossy() }),
                    ),
                    Err(e) => RpcResponse::err(&req.id, format!("appendEditLedger failed: {e}")),
                }
            }
}

fn handle_get_nerve_state(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let _nerve_guard = state.config_session.nerve_lock.read().unwrap_or_else(|e| e.into_inner());
                let tsv_path = state.workspace.env.data_dir.join("nerve.tsv");
                let meta_path = state.workspace.env.data_dir.join("nerve_meta.json");
                let tsv_exists = tsv_path.exists();
                let meta_exists = meta_path.exists();
                let tsv_str = if tsv_exists {
                    match std::fs::read_to_string(&tsv_path) {
                        Ok(s) => s,
                        Err(e) => {
                            return RpcResponse::err(&req.id, format!("getNerveState failed: {e}"))
                        }
                    }
                } else {
                    String::new()
                };
                let meta_str = if meta_exists {
                    match std::fs::read_to_string(&meta_path) {
                        Ok(s) => s,
                        Err(e) => {
                            return RpcResponse::err(&req.id, format!("getNerveState failed: {e}"))
                        }
                    }
                } else {
                    "{}".to_string()
                };
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "tsv": tsv_str,
                        "metaJson": meta_str,
                        "exists": tsv_exists || meta_exists
                    }),
                )
            }
}

fn handle_save_nerve_state(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let tsv = param_str(&req.params, 0, "tsv").unwrap_or_default();
                let meta_raw = param_str(&req.params, 1, "metaJson").unwrap_or_default();
                let meta_trimmed = meta_raw.trim();
                let meta_to_write = if meta_trimmed.is_empty() {
                    "{}"
                } else {
                    if serde_json::from_str::<Value>(meta_trimmed).is_err() {
                        return RpcResponse::err(&req.id, "saveNerveState: invalid metaJson");
                    }
                    meta_trimmed
                };

                let history_val = match &req.params {
                    Value::Array(arr) => arr.get(2),
                    Value::Object(map) => map.get("historyLine"),
                    _ => None,
                };
                let history_line = match history_val {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) => {
                        let t = s.trim();
                        if t.is_empty() {
                            None
                        } else {
                            if serde_json::from_str::<Value>(t).is_err() {
                                return RpcResponse::err(
                                    &req.id,
                                    "saveNerveState: invalid historyLine JSON",
                                );
                            }
                            Some(t.to_string())
                        }
                    }
                    Some(v) if v.is_object() => Some(v.to_string()),
                    Some(_) => {
                        return RpcResponse::err(&req.id, "saveNerveState: invalid historyLine")
                    }
                };

                let _nerve_guard = state.config_session.nerve_lock.write().unwrap_or_else(|e| e.into_inner());
                if let Err(e) = std::fs::create_dir_all(&state.workspace.env.data_dir) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &state.workspace.env.data_dir.join("nerve.tsv"),
                    tsv.as_bytes(),
                ) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &state.workspace.env.data_dir.join("nerve_meta.json"),
                    meta_to_write.as_bytes(),
                ) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Some(line) = history_line {
                    let history_path = state.workspace.env.data_dir.join("nerve_history.jsonl");
                    if let Err(e) = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&history_path)
                        .and_then(|mut f| {
                            std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
                        })
                    {
                        return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                    }
                }
                RpcResponse::ok(&req.id, json!({ "saved": true }))
            }
}

fn handle_save_file_as(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let content = param_str(&req.params, 0, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 1, "encoding").unwrap_or_else(|| "UTF-8".into());
                let suggested = param_str(&req.params, 2, "suggestedPath");
                match dialogs::pick_save_file_with_kind(
                    None,
                    suggested.as_deref(),
                    dialogs::SaveFileKind::Markdown,
                    state.ui_locale(),
                ) {
                    Ok(Some(path)) => {
                        let path_lock = state.workspace.note_path_locks.lock_for(&path);
                        let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
                        state.write_note_and_invalidate(
                            &req.id,
                            &path,
                            &content,
                            &encoding,
                            "saveFileAs write failed",
                            true,
                        )
                    }
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => RpcResponse::err_coded(&req.id, "FILE_DIALOG_FAILED", e),
                }
            }
}

fn handle_create_note_in_folder(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let content = param_str(&req.params, 0, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 1, "encoding").unwrap_or_else(|| "UTF-8".into());
                let suggested_name = param_str(&req.params, 2, "suggestedName").unwrap_or_default();
                let folder = param_str(&req.params, 3, "folder").unwrap_or_default();
                if !folder.trim().is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(folder.trim())) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                let target_dir = resolve_note_folder(&state.workspace.env, &folder);
                if let Err(e) = dialogs::validate_local_path(&target_dir) {
                    return RpcResponse::err(&req.id, e);
                }
                if let Err(e) = std::fs::create_dir_all(&target_dir) {
                    return RpcResponse::err(
                        &req.id,
                        format!("createNoteInFolder mkdir failed: {e}"),
                    );
                }
                loop {
                    let target_path = unique_note_path(&target_dir, &suggested_name);
                    let path_lock = state.workspace.note_path_locks.lock_for(&target_path);
                    let _path_guard = path_lock.lock().unwrap_or_else(|e| e.into_inner());
                    if !target_path.exists()
                        || unique_note_path(&target_dir, &suggested_name) == target_path
                    {
                        break state.write_note_and_invalidate(
                            &req.id,
                            &target_path,
                            &content,
                            &encoding,
                            "createNoteInFolder write failed",
                            false,
                        );
                    }
                }
            }
}

fn handle_export_plain_text_as(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let (content, encoding, suggested) = parse_export_plain_text_params(&req.params);
                match dialogs::pick_save_file_with_kind(
                    None,
                    suggested.as_deref(),
                    dialogs::SaveFileKind::PlainText,
                    state.ui_locale(),
                ) {
                    Ok(Some(path)) => {
                        write_exported_plain_text(&req.id, &path, &content, &encoding)
                    }
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => RpcResponse::err_coded(&req.id, "FILE_DIALOG_FAILED", e),
                }
            }
}

fn handle_resolve_dropped_file(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let name = param_str(&req.params, 0, "name").unwrap_or_default();
                let size = param_u64(&req.params, 1, "size").unwrap_or(0);
                let _last_modified = param_u64(&req.params, 2, "lastModified");
                let dirs_raw = param_str(&req.params, 3, "dirs").unwrap_or_default();
                for dir in dirs_raw.lines().map(str::trim).filter(|d| !d.is_empty()) {
                    if let Err(e) = dialogs::validate_local_path(Path::new(dir)) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                let resolved = resolve_dropped_file_in_dirs(&name, size, &dirs_raw);
                RpcResponse::ok(&req.id, json!(resolved))
            }
}

fn handle_resolve_dropped_file_paths(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let paths = req
                    .params
                    .get(0)
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|item| {
                                let p = item.as_str().map(str::trim).unwrap_or("");
                                if p.is_empty() {
                                    return String::new();
                                }
                                let path = Path::new(p);
                                if dialogs::validate_local_path(path).is_err() {
                                    return String::new();
                                }
                                if std::fs::metadata(path)
                                    .map(|m| m.is_file())
                                    .unwrap_or(false)
                                {
                                    p.to_string()
                                } else {
                                    String::new()
                                }
                            })
                            .collect::<Vec<String>>()
                    })
                    .unwrap_or_default();
                RpcResponse::ok(&req.id, json!(paths))
            }
}

fn handle_save_asset(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let base_dir = param_str(&req.params, 0, "baseDir").unwrap_or_default();
                let ext = param_str(&req.params, 1, "ext").unwrap_or_default();
                let data_b64 = param_str_ref(&req.params, 2, "dataBase64").unwrap_or_default();
                let allowed_roots = state.allowed_asset_roots();
                match assets_store::save_asset(
                    &state.workspace.env.data_dir,
                    &allowed_roots,
                    &base_dir,
                    &ext,
                    data_b64,
                ) {
                    Ok(res) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_import_asset_file(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let base_dir = param_str(&req.params, 0, "baseDir").unwrap_or_default();
                let file_name = param_str(&req.params, 1, "fileName").unwrap_or_default();
                let data_b64 = param_str_ref(&req.params, 2, "dataBase64").unwrap_or_default();
                let allowed_roots = state.allowed_asset_roots();
                match assets_store::import_asset_file(
                    &state.workspace.env.data_dir,
                    &allowed_roots,
                    &base_dir,
                    &file_name,
                    data_b64,
                ) {
                    Ok(res) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_copy_png_to_clipboard(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let data_url = param_str_ref(&req.params, 0, "dataUrl").unwrap_or_default();
                match clipboard::copy_png_to_clipboard(data_url) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_load_image_drawing(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let image_path = param_str(&req.params, 0, "imagePath").unwrap_or_default();
                let note_dir =
                    match state.resolve_drawing_note_dir(param_str(&req.params, 1, "noteDir")) {
                        Ok(dir) => dir,
                        Err(e) => return RpcResponse::err(&req.id, e),
                    };
                let extra_roots = state.authorized_drawing_roots();
                match assets_store::load_image_drawing(
                    &image_path,
                    note_dir.as_deref(),
                    &state.workspace.env.data_dir,
                    &extra_roots,
                ) {
                    Ok(opt) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(opt).unwrap_or(Value::Null))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_save_image_drawing(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let image_path = param_str(&req.params, 0, "imagePath").unwrap_or_default();
                let data_json = param_str(&req.params, 1, "dataJson").unwrap_or_default();
                let note_dir =
                    match state.resolve_drawing_note_dir(param_str(&req.params, 2, "noteDir")) {
                        Ok(dir) => dir,
                        Err(e) => return RpcResponse::err(&req.id, e),
                    };
                let extra_roots = state.authorized_drawing_roots();
                match assets_store::save_image_drawing(
                    &image_path,
                    &data_json,
                    note_dir.as_deref(),
                    &state.workspace.env.data_dir,
                    &extra_roots,
                ) {
                    Ok(ok) => RpcResponse::ok(&req.id, json!(ok)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_process_dropped_media(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let file_name = param_str(&req.params, 1, "fileName").unwrap_or_default();
                let mime = param_str(&req.params, 2, "mimeType").unwrap_or_default();
                let b64 = param_str(&req.params, 3, "data").unwrap_or_default();
                let vision_cfg = param_str(&req.params, 4, "visionConfig").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 5, "voiceConfig").unwrap_or_default();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                if speech::is_audio_media(&file_name, &mime) {
                    speech::transcribe_dropped_audio_async(
                        state.workspace.env.data_dir.clone(),
                        req_id,
                        file_name,
                        b64,
                        mime,
                        voice_cfg,
                        sender,
                        state.acquire_task_guard(),
                    );
                } else {
                    llm::process_dropped_media_async(
                        req_id,
                        file_name,
                        mime,
                        b64,
                        vision_cfg,
                        Some(state.workspace.env.data_dir.clone()),
                        sender,
                        state.acquire_task_guard(),
                    );
                }
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_pick_file_path(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match dialogs::pick_open_file(None, None, state.ui_locale()) {
                Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => RpcResponse::err_coded(&req.id, "FILE_DIALOG_FAILED", e),
            }
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("appendEditLedger", RpcLane::Io, handle_append_edit_ledger),
    RpcRoute::new("getNerveState", RpcLane::Fast, handle_get_nerve_state),
    RpcRoute::new("saveNerveState", RpcLane::Io, handle_save_nerve_state),
    RpcRoute::new("saveFileAs", RpcLane::Blocking, handle_save_file_as),
    RpcRoute::new("createNoteInFolder", RpcLane::Io, handle_create_note_in_folder),
    RpcRoute::new("exportPlainTextAs", RpcLane::Blocking, handle_export_plain_text_as),
    RpcRoute::new("resolveDroppedFile", RpcLane::Fast, handle_resolve_dropped_file),
    RpcRoute::new("resolveDroppedFilePaths", RpcLane::Fast, handle_resolve_dropped_file_paths),
    RpcRoute::new("saveAsset", RpcLane::Blocking, handle_save_asset),
    RpcRoute::new("importAssetFile", RpcLane::Blocking, handle_import_asset_file),
    RpcRoute::new("copyPNGToClipboard", RpcLane::Blocking, handle_copy_png_to_clipboard),
    RpcRoute::new("loadImageDrawing", RpcLane::Fast, handle_load_image_drawing),
    RpcRoute::new("saveImageDrawing", RpcLane::Blocking, handle_save_image_drawing),
    RpcRoute::new("processDroppedMedia", RpcLane::Fast, handle_process_dropped_media),
    RpcRoute::new("pickFilePath", RpcLane::Blocking, handle_pick_file_path),
];
