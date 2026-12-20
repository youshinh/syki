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

fn handle_set_ime_mode(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let enable = param_bool(&req.params, 0, "enableJapanese").unwrap_or(false);
                ime::set_ime_mode(enable);
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_retype_with_ime_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let romaji = param_str(&req.params, 1, "romaji").unwrap_or_default();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                ime::retype_with_ime_async(req_id, romaji, sender, state.acquire_task_guard());
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_open_quick_capture(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                if let Some(h) = state.host_ui.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.open_quick_capture();
                }
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_update_global_shortcut(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let spec = param_str(&req.params, 0, "shortcut").unwrap_or_default();
                let guard = state.host_ui.host_handle.lock().expect("host_handle mutex");
                if let Some(h) = guard.as_ref() {
                    match h.update_main_hotkey(&spec) {
                        Ok(ok) => RpcResponse::ok(&req.id, json!(ok)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else {
                    match host_lifecycle::parse_shortcut(&spec) {
                        Some(_) => RpcResponse::ok(&req.id, json!(true)),
                        None => RpcResponse::err(&req.id, format!("invalid shortcut: {spec}")),
                    }
                }
            }
}

fn handle_update_quick_capture_shortcut(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let spec = param_str(&req.params, 0, "shortcut").unwrap_or_default();
                let guard = state.host_ui.host_handle.lock().expect("host_handle mutex");
                if let Some(h) = guard.as_ref() {
                    match h.update_qc_hotkey(&spec) {
                        Ok(ok) => RpcResponse::ok(&req.id, json!(ok)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else if spec.trim().is_empty() || host_lifecycle::parse_shortcut(&spec).is_some()
                {
                    RpcResponse::ok(&req.id, json!(true))
                } else {
                    RpcResponse::err(&req.id, format!("invalid shortcut: {spec}"))
                }
            }
}

fn handle_is_send_to_shortcut_installed(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let installed = sendto_cmd_path().map(|p| p.is_file()).unwrap_or(false);
                RpcResponse::ok(&req.id, json!(installed))
            }
}

fn handle_install_send_to_shortcut(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match sendto_cmd_path() {
                Some(p) => {
                    let exe = std::env::current_exe()
                        .map(|e| e.to_string_lossy().into_owned())
                        .unwrap_or_else(|_| "syki.exe".to_string());
                    let body = format!("@echo off\r\nstart \"\" \"{exe}\" \"%~1\"\r\n");
                    if let Some(parent) = p.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::write(&p, body) {
                        Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                        Err(e) => {
                            RpcResponse::err(&req.id, format!("installSendToShortcut failed: {e}"))
                        }
                    }
                }
                None => RpcResponse::err(&req.id, "APPDATA not set"),
            }
}

fn handle_uninstall_send_to_shortcut(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match sendto_cmd_path() {
                Some(p) => {
                    if p.exists() {
                        if let Err(e) = std::fs::remove_file(&p) {
                            return RpcResponse::err(
                                &req.id,
                                format!("uninstallSendToShortcut failed: {e}"),
                            );
                        }
                    }
                    RpcResponse::ok(&req.id, json!(true))
                }
                None => RpcResponse::err(&req.id, "APPDATA not set"),
            }
}

fn handle_print_preview(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let opts_val = param_value(&req.params, 0, "options").unwrap_or_else(|| json!({}));
                match state.render_pdf_via_cdp(opts_val, "printPreview") {
                    Ok(pdf) => {
                        let (url, pages) = state.host_ui.print_preview.set_pdf(pdf);
                        RpcResponse::ok(&req.id, json!({ "url": url, "pages": pages }))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_print_pick_pdf_path(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let suggested = param_str(&req.params, 0, "suggestedName");
                match printing::pick_pdf_save_path(suggested.as_deref(), state.ui_locale()) {
                    Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_print_save_pdf(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let opts_val = param_value(&req.params, 0, "options").unwrap_or_else(|| json!({}));
                let out_path = param_str(&req.params, 1, "outPath").unwrap_or_default();
                if out_path.trim().is_empty() {
                    return RpcResponse::err(&req.id, "printSavePdf: missing output path");
                }
                if let Err(e) = dialogs::validate_local_path(Path::new(out_path.trim())) {
                    return RpcResponse::err(&req.id, e);
                }
                match state.render_pdf_via_cdp(opts_val, "printSavePdf") {
                    Ok(pdf) => {
                        match syki_core::storage::atomic::write_atomic_bytes(
                            Path::new(out_path.trim()),
                            &pdf,
                        ) {
                            Ok(()) => RpcResponse::ok(&req.id, json!(out_path.trim())),
                            Err(e) => RpcResponse::err(&req.id, format!("write PDF failed: {e}")),
                        }
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_print_preview_close(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                state.host_ui.print_preview.clear();
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_print_system(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let handle = state.host_ui.host_handle.lock().expect("host_handle mutex").clone();
                if let Some(h) = handle {
                    match h.eval_js_rpc("window.print(); true") {
                        Ok(_) => RpcResponse::ok(&req.id, json!(true)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else {
                    RpcResponse::err(&req.id, "printSystem requires active WebView2 host")
                }
            }
}

fn handle_save_qc_theme_cache(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let snapshot_val = match &req.params {
                    Value::Array(arr) => arr.first().cloned(),
                    Value::Object(map) => map
                        .get("snapshot")
                        .cloned()
                        .or_else(|| Some(req.params.clone())),
                    _ => None,
                };
                let Some(val) = snapshot_val else {
                    return RpcResponse::err(&req.id, "snapshot object is required");
                };
                let bytes = match val {
                    Value::String(s) => s.into_bytes(),
                    other => match serde_json::to_vec_pretty(&other) {
                        Ok(b) => b,
                        Err(e) => {
                            return RpcResponse::err(
                                &req.id,
                                format!("failed to serialize qc theme cache: {e}"),
                            );
                        }
                    },
                };
                let path = state.workspace.env.data_dir.join("qc-theme-cache.json");
                match syki_core::storage::atomic::write_atomic_bytes_nosync(&path, &bytes) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => {
                        RpcResponse::err(&req.id, format!("failed to save qc theme cache: {e}"))
                    }
                }
            }
}

fn handle_check_app_update(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                match crate::llm::shared_http_agent()
                    .get("https://api.github.com/repos/youshinh/syki/releases/latest")
                    .timeout(std::time::Duration::from_secs(12))
                    .set("User-Agent", "syki-app")
                    .set("Accept", "application/vnd.github.v3+json")
                    .call()
                {
                    Ok(resp) => match resp.into_string() {
                        Ok(body) => match serde_json::from_str::<serde_json::Value>(&body) {
                            Ok(val) => RpcResponse::ok(&req.id, val),
                            Err(e) => RpcResponse::err(&req.id, format!("invalid JSON: {e}")),
                        },
                        Err(e) => RpcResponse::err(&req.id, format!("read response error: {e}")),
                    },
                    Err(crate::http_client::HttpError::Status(404, _)) => RpcResponse::ok(
                        &req.id,
                        json!({
                            "tag_name": syki_core::APP_VERSION,
                            "html_url": "https://github.com/youshinh/syki/releases",
                            "no_release": true
                        }),
                    ),
                    Err(crate::http_client::HttpError::Status(code, _)) => {
                        RpcResponse::err(&req.id, format!("GitHub HTTP {code}"))
                    }
                    Err(e) => RpcResponse::err(
                        &req.id,
                        format!(
                            "GitHub check failed: {}",
                            crate::llm::redact_url_secrets(&e.to_string())
                        ),
                    ),
                }
            }
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("setIMEMode", RpcLane::Fast, handle_set_ime_mode),
    RpcRoute::new("retypeWithImeAsync", RpcLane::Fast, handle_retype_with_ime_async),
    RpcRoute::new("openQuickCapture", RpcLane::Fast, handle_open_quick_capture),
    RpcRoute::new("updateGlobalShortcut", RpcLane::Fast, handle_update_global_shortcut),
    RpcRoute::new("updateQuickCaptureShortcut", RpcLane::Fast, handle_update_quick_capture_shortcut),
    RpcRoute::new("isSendToShortcutInstalled", RpcLane::Fast, handle_is_send_to_shortcut_installed),
    RpcRoute::new("installSendToShortcut", RpcLane::Fast, handle_install_send_to_shortcut),
    RpcRoute::new("uninstallSendToShortcut", RpcLane::Fast, handle_uninstall_send_to_shortcut),
    RpcRoute::new("printPreview", RpcLane::Blocking, handle_print_preview),
    RpcRoute::new("printPickPdfPath", RpcLane::Blocking, handle_print_pick_pdf_path),
    RpcRoute::new("printSavePdf", RpcLane::Blocking, handle_print_save_pdf),
    RpcRoute::new("printPreviewClose", RpcLane::Fast, handle_print_preview_close),
    RpcRoute::new("printSystem", RpcLane::Blocking, handle_print_system),
    RpcRoute::new("saveQcThemeCache", RpcLane::Io, handle_save_qc_theme_cache),
    RpcRoute::new("checkAppUpdate", RpcLane::Blocking, handle_check_app_update),
];
