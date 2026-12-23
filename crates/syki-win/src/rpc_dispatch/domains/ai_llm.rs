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

fn handle_get_pii_model_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let status = crate::pii::get_status(&state.workspace.env.data_dir);
                RpcResponse::ok(&req.id, serde_json::to_value(status).unwrap_or(Value::Null))
            }
}

fn handle_install_pii_filter_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId")
                    .unwrap_or_else(|| format!("pii_{}", chrono::Utc::now().timestamp_millis()));
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::pii::install_pii_filter_async(
                    req_id,
                    state.workspace.env.data_dir.clone(),
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_cancel_pii_filter_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let cancelled = crate::pii::cancel_install();
                RpcResponse::ok(&req.id, json!(cancelled))
            }
}

fn handle_remove_pii_filter(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match crate::pii::remove_pii_filter(&state.workspace.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => {
                    let detail = crate::pii::error_detail(&e);
                    RpcResponse::err_with_detail(&req.id, e, detail)
                }
            }
}

fn handle_extract_pii_spans(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let text = param_str(&req.params, 0, "text").unwrap_or_default();
                match crate::pii::extract_pii_spans(&state.workspace.env.data_dir, &text) {
                    Ok(spans) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(spans).unwrap_or(Value::Null))
                    }
                    Err(e) => {
                        let detail = crate::pii::error_detail(&e);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }
}

fn handle_detect_llm_provider(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(&req.id, llm::detect_llm_provider())
}

fn handle_fetch_models(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let base_url = param_str(&req.params, 0, "baseUrl").unwrap_or_default();
                let api_key = param_str(&req.params, 1, "apiKey").unwrap_or_default();
                match llm::fetch_models_sync(&base_url, &api_key) {
                    Ok(val) => RpcResponse::ok(&req.id, val),
                    Err(err) => RpcResponse::err(&req.id, err),
                }
            }
}

fn handle_query_llm_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_llm_async_cancellable_with_data_dir(
                    req_id,
                    prompt,
                    config_json,
                    Some(Arc::clone(&state.ai_llm.llm_cancel)),
                    Some(state.workspace.env.data_dir.clone()),
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_query_decision_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let mut action_cfg_json =
                    param_json_str(&req.params, 1, "actionConfig").unwrap_or_default();
                let default_cfg_json =
                    param_json_str(&req.params, 2, "defaultConfig").unwrap_or_default();
                let input = param_str(&req.params, 3, "input").unwrap_or_default();
                let choices = param_decision_choices(&req.params, 4, "choices");
                let fallback = param_str(&req.params, 5, "fallback").unwrap_or_default();
                let prompt_raw = param_str(&req.params, 6, "prompt").unwrap_or_default();
                let timeout_ms = param_u64(&req.params, 7, "timeoutMs");

                let mut cfg = llm::DecisionConfig::from_json_str(&action_cfg_json);
                cfg.strip_untrusted_overrides();
                if let Some(ms) = timeout_ms.filter(|&v| v > 0) {
                    if cfg.timeout_ms.is_none() {
                        cfg.timeout_ms = Some(ms);
                    }
                }
                if let Ok(serialized) = serde_json::to_string(&cfg) {
                    action_cfg_json = serialized;
                }

                let combined_prompt = if prompt_raw.is_empty() {
                    input
                } else if input.is_empty() {
                    prompt_raw
                } else if prompt_raw.contains("{{input}}") {
                    prompt_raw.replace("{{input}}", &input)
                } else {
                    format!("{prompt_raw}\n\n{input}")
                };

                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_decision_async_with_data_dir_and_guard(
                    req_id,
                    combined_prompt,
                    choices,
                    fallback,
                    action_cfg_json,
                    default_cfg_json,
                    Some(Arc::clone(&state.ai_llm.llm_cancel)),
                    sender,
                    Some(state.workspace.env.data_dir.clone()),
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_cancel_llm_request(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(state.ai_llm.llm_cancel.cancel(&req_id)))
            }
}

fn handle_autocomplete_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prefix = param_str(&req.params, 1, "prefix").unwrap_or_default();
                let suffix = param_str(&req.params, 2, "suffix").unwrap_or_default();
                let config_json = param_str(&req.params, 3, "config").unwrap_or_default();
                let data_dir = state.workspace.env.data_dir.clone();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::autocomplete_async(
                    req_id,
                    prefix,
                    suffix,
                    config_json,
                    data_dir,
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_get_ghost_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                RpcResponse::ok(&req.id, crate::ghost::get_ghost_status(&state.workspace.env.data_dir))
            }
}

fn handle_install_ghost_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let data_dir = state.workspace.env.data_dir.clone();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::ghost::install_ghost_async(
                    data_dir,
                    req_id,
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_cancel_ghost_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                crate::ghost::cancel_ghost_install();
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_get_lite_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(
                &req.id,
                crate::lite_sidecar::get_lite_status(Some(&state.workspace.env.data_dir)),
            )
}

fn handle_install_lite_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let model =
                    param_str(&req.params, 1, "model").unwrap_or_else(|| "syki-lite-v7".into());
                let hf_token = param_str(&req.params, 2, "hfToken").unwrap_or_default();
                let data_dir = state.workspace.env.data_dir.clone();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::lite_sidecar::install_lite_async(
                    data_dir,
                    model,
                    hf_token,
                    req_id,
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_cancel_lite_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                crate::lite_sidecar::cancel_lite_install();
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_remove_diagram(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match crate::lite_sidecar::remove_diagram(&state.workspace.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            }
}

fn handle_remove_lite(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match crate::lite_sidecar::remove_lite(&state.workspace.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            }
}

fn handle_remove_ghost(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match crate::ghost::remove_ghost(&state.workspace.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            }
}

fn handle_get_decision_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(
                &req.id,
                crate::decision::get_decision_status(&state.workspace.env.data_dir),
            )
}

fn handle_install_decision_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let data_dir = state.workspace.env.data_dir.clone();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::decision::install_decision_async(
                    data_dir,
                    req_id,
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_cancel_decision_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                crate::decision::cancel_decision_install();
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_remove_decision(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match crate::decision::remove_decision(&state.workspace.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err_coded(&req.id, "MODEL_REMOVE_FAILED", e),
            }
}

fn handle_query_vision_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let b64 = param_str(&req.params, 2, "base64").unwrap_or_default();
                let mime =
                    param_str(&req.params, 3, "mimeType").unwrap_or_else(|| "image/png".into());
                let config_json = param_str(&req.params, 4, "config").unwrap_or_default();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_vision_async(
                    req_id,
                    prompt,
                    b64,
                    mime,
                    config_json,
                    Some(state.workspace.env.data_dir.clone()),
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_generate_image_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let note_path = param_str(&req.params, 3, "notePath").unwrap_or_default();
                let data_dir = state.workspace.env.data_dir.clone();
                let allowed_roots = state.allowed_asset_roots();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::generate_image_async(
                    req_id,
                    prompt,
                    config_json,
                    note_path,
                    data_dir,
                    allowed_roots,
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

fn handle_generate_cli_command_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt_text = param_str(&req.params, 1, "promptText").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let ctx_json = param_str(&req.params, 3, "contextMeta").unwrap_or_default();
                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::generate_cli_command_async(
                    req_id,
                    prompt_text,
                    config_json,
                    ctx_json,
                    Some(state.workspace.env.data_dir.clone()),
                    Arc::clone(&state.policy_trust.policy),
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("getPiiModelStatus", RpcLane::Search, handle_get_pii_model_status),
    RpcRoute::new("installPiiFilterAsync", RpcLane::Fast, handle_install_pii_filter_async),
    RpcRoute::new("cancelPiiFilterInstall", RpcLane::Fast, handle_cancel_pii_filter_install),
    RpcRoute::new("removePiiFilter", RpcLane::Blocking, handle_remove_pii_filter),
    RpcRoute::new("extractPiiSpans", RpcLane::Blocking, handle_extract_pii_spans),
    RpcRoute::new("detectLLMProvider", RpcLane::Blocking, handle_detect_llm_provider),
    RpcRoute::new("fetchModels", RpcLane::Blocking, handle_fetch_models),
    RpcRoute::new("queryLLMAsync", RpcLane::Fast, handle_query_llm_async),
    RpcRoute::new("queryDecisionAsync", RpcLane::Fast, handle_query_decision_async),
    RpcRoute::new("cancelLLMRequest", RpcLane::Fast, handle_cancel_llm_request),
    RpcRoute::new("autocompleteAsync", RpcLane::Fast, handle_autocomplete_async),
    RpcRoute::new("getGhostStatus", RpcLane::Search, handle_get_ghost_status),
    RpcRoute::new("installGhostAsync", RpcLane::Fast, handle_install_ghost_async),
    RpcRoute::new("cancelGhostInstall", RpcLane::Fast, handle_cancel_ghost_install),
    RpcRoute::new("getLiteStatus", RpcLane::Search, handle_get_lite_status),
    RpcRoute::new("installLiteAsync", RpcLane::Fast, handle_install_lite_async),
    RpcRoute::new("cancelLiteInstall", RpcLane::Fast, handle_cancel_lite_install),
    RpcRoute::new("removeDiagram", RpcLane::Blocking, handle_remove_diagram),
    RpcRoute::new("removeLite", RpcLane::Blocking, handle_remove_lite),
    RpcRoute::new("removeGhost", RpcLane::Blocking, handle_remove_ghost),
    RpcRoute::new("getDecisionStatus", RpcLane::Search, handle_get_decision_status),
    RpcRoute::new("installDecisionAsync", RpcLane::Fast, handle_install_decision_async),
    RpcRoute::new("cancelDecisionInstall", RpcLane::Fast, handle_cancel_decision_install),
    RpcRoute::new("removeDecision", RpcLane::Blocking, handle_remove_decision),
    RpcRoute::new("queryVisionAsync", RpcLane::Fast, handle_query_vision_async),
    RpcRoute::new("generateImageAsync", RpcLane::Fast, handle_generate_image_async),
    RpcRoute::new("generateCliCommandAsync", RpcLane::Fast, handle_generate_cli_command_async),
];
