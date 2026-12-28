use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use syki_core::rpc::{RpcRequest, RpcResponse};
use syki_core::rpc_router::{param_json_str, param_str, param_u64};
use syki_core::storage::ConfigStore;

use crate::host_lifecycle::TaskGuardToken;
use crate::llm;

use super::state::param_decision_choices;
use super::{CoreState, EventSender, RpcLane, RpcRoute};

fn dispatch_model_install_async(
    state: &CoreState,
    req: &RpcRequest,
    install_fn: fn(PathBuf, String, Option<EventSender>, Option<TaskGuardToken>),
) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    install_fn(
        state.workspace.env.data_dir.clone(),
        req_id,
        state.clone_event_sender(),
        state.acquire_task_guard(),
    );
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_get_pii_model_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let status = crate::pii::get_status(&state.workspace.env.data_dir);
    RpcResponse::ok(&req.id, serde_json::to_value(status).unwrap_or(Value::Null))
}

fn handle_install_pii_filter_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId")
        .unwrap_or_else(|| format!("pii_{}", chrono::Utc::now().timestamp_millis()));
    let sender = state.clone_event_sender();
    crate::pii::install_pii_filter_async(
        req_id,
        state.workspace.env.data_dir.clone(),
        sender,
        state.acquire_task_guard(),
    );
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_cancel_pii_filter_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let cancelled = crate::pii::cancel_install();
    RpcResponse::ok(&req.id, json!(cancelled))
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
    let text = param_str(&req.params, 0, "text").unwrap_or_default();
    match crate::pii::extract_pii_spans(&state.workspace.env.data_dir, &text) {
        Ok(spans) => RpcResponse::ok(&req.id, serde_json::to_value(spans).unwrap_or(Value::Null)),
        Err(e) => {
            let detail = crate::pii::error_detail(&e);
            RpcResponse::err_with_detail(&req.id, e, detail)
        }
    }
}

fn handle_detect_llm_provider(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(&req.id, llm::detect_llm_provider())
}

fn handle_fetch_models(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let base_url = param_str(&req.params, 0, "baseUrl").unwrap_or_default();
    let api_key = param_str(&req.params, 1, "apiKey").unwrap_or_default();
    match llm::fetch_models_sync(&base_url, &api_key) {
        Ok(val) => RpcResponse::ok(&req.id, val),
        Err(err) => RpcResponse::err(&req.id, err),
    }
}

fn cascade_value_endpoints_are_loopback(cascade_val: &Value) -> bool {
    for field in ["fastEndpoint", "strongEndpoint"] {
        if let Some(val) = cascade_val.get(field) {
            if val.is_null() {
                continue;
            }
            let Some(endpoint) = val.as_str() else {
                return false;
            };
            if llm::validate_cascade_endpoint_loopback(field, endpoint).is_err() {
                return false;
            }
        }
    }
    true
}

fn request_targets_syki_lite(cfg_val: &Value) -> bool {
    let Some(obj) = cfg_val.as_object() else {
        return false;
    };
    let provider = obj
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let base_url = obj
        .get("baseUrl")
        .or_else(|| obj.get("base_url"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let model = obj
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if crate::lite_sidecar::is_small_model_id(model) {
        return false;
    }
    provider == "syki-lite" || base_url.starts_with("syki-lite://")
}

fn inject_cascade_config_into_request(cascade_val: &Value, config_json: String) -> String {
    if cascade_val.get("enabled").and_then(Value::as_bool) != Some(true) {
        return config_json;
    }
    if !cascade_value_endpoints_are_loopback(cascade_val) {
        return config_json;
    }
    let Some(mut cfg_val) = serde_json::from_str::<Value>(&config_json)
        .ok()
        .filter(|v| v.is_object())
    else {
        return config_json;
    };
    if !request_targets_syki_lite(&cfg_val) {
        return config_json;
    }
    if let Some(obj) = cfg_val.as_object_mut() {
        obj.entry("cascade").or_insert_with(|| cascade_val.clone());
    }
    serde_json::to_string(&cfg_val).unwrap_or(config_json)
}

fn inject_cascade_config_if_enabled(state: &CoreState, config_json: String) -> String {
    let Ok(raw) = state.config_store().load_raw() else {
        return config_json;
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return config_json;
    };
    let Some(cascade_val) = root.get("cascade") else {
        return config_json;
    };
    inject_cascade_config_into_request(cascade_val, config_json)
}

fn handle_query_llm_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
    let config_json = inject_cascade_config_if_enabled(
        state,
        param_str(&req.params, 2, "config").unwrap_or_default(),
    );
    let sender = state.clone_event_sender();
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

fn handle_query_decision_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let mut action_cfg_json = param_json_str(&req.params, 1, "actionConfig").unwrap_or_default();
    let default_cfg_json = param_json_str(&req.params, 2, "defaultConfig").unwrap_or_default();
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

    let sender = state.clone_event_sender();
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

fn handle_cancel_llm_request(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    RpcResponse::ok(&req.id, json!(state.ai_llm.llm_cancel.cancel(&req_id)))
}

fn handle_autocomplete_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let prefix = param_str(&req.params, 1, "prefix").unwrap_or_default();
    let suffix = param_str(&req.params, 2, "suffix").unwrap_or_default();
    let config_json = param_str(&req.params, 3, "config").unwrap_or_default();
    let data_dir = state.workspace.env.data_dir.clone();
    let sender = state.clone_event_sender();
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

fn handle_get_ghost_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(
        &req.id,
        crate::ghost::get_ghost_status(&state.workspace.env.data_dir),
    )
}

fn handle_install_ghost_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    dispatch_model_install_async(state, req, crate::ghost::install_ghost_async)
}

fn handle_cancel_ghost_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    crate::ghost::cancel_ghost_install();
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_get_lite_status(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(
        &req.id,
        crate::lite_sidecar::get_lite_status(Some(&state.workspace.env.data_dir)),
    )
}

fn handle_install_lite_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let model = param_str(&req.params, 1, "model").unwrap_or_else(|| "syki-lite-v8.2".into());
    let hf_token = param_str(&req.params, 2, "hfToken").unwrap_or_default();
    let data_dir = state.workspace.env.data_dir.clone();
    let sender = state.clone_event_sender();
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

fn handle_cancel_lite_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    crate::lite_sidecar::cancel_lite_install();
    RpcResponse::ok(&req.id, json!(true))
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
    dispatch_model_install_async(state, req, crate::decision::install_decision_async)
}

fn handle_cancel_decision_install(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    crate::decision::cancel_decision_install();
    RpcResponse::ok(&req.id, json!(true))
}

fn handle_remove_decision(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match crate::decision::remove_decision(&state.workspace.env.data_dir) {
        Ok(()) => RpcResponse::ok(&req.id, json!(true)),
        Err(e) => RpcResponse::err_coded(&req.id, "MODEL_REMOVE_FAILED", e),
    }
}

fn handle_query_vision_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
    let b64 = param_str(&req.params, 2, "base64").unwrap_or_default();
    let mime = param_str(&req.params, 3, "mimeType").unwrap_or_else(|| "image/png".into());
    let config_json = param_str(&req.params, 4, "config").unwrap_or_default();
    let sender = state.clone_event_sender();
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

fn handle_generate_image_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
    let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
    let note_path = param_str(&req.params, 3, "notePath").unwrap_or_default();
    let data_dir = state.workspace.env.data_dir.clone();
    let allowed_roots = state.allowed_asset_roots();
    let sender = state.clone_event_sender();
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

fn handle_generate_cli_command_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
    let prompt_text = param_str(&req.params, 1, "promptText").unwrap_or_default();
    let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
    let ctx_json = param_str(&req.params, 3, "contextMeta").unwrap_or_default();
    let sender = state.clone_event_sender();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cascade_value_endpoints_are_loopback_rejects_remote_and_non_string_values() {
        assert!(cascade_value_endpoints_are_loopback(&json!({
            "enabled": true,
            "fastEndpoint": "",
            "strongEndpoint": ""
        })));
        assert!(cascade_value_endpoints_are_loopback(&json!({
            "enabled": true,
            "fastEndpoint": "http://127.0.0.1:8081/v1",
            "strongEndpoint": "http://[::1]:8082/v1"
        })));
        assert!(cascade_value_endpoints_are_loopback(&json!({
            "enabled": true,
            "fastEndpoint": "http://localhost:8081/v1",
            "strongEndpoint": null
        })));

        for bad in [
            json!({
                "enabled": true,
                "fastEndpoint": "https://192.0.2.1/v1",
                "strongEndpoint": "https://192.0.2.2/v1"
            }),
            json!({
                "enabled": true,
                "fastEndpoint": "http://127.0.0.1:8081/v1",
                "strongEndpoint": "https://192.0.2.2/v1"
            }),
            json!({
                "enabled": true,
                "fastEndpoint": "ftp://127.0.0.1:8081/v1",
                "strongEndpoint": "http://127.0.0.1:8082/v1"
            }),
            json!({
                "enabled": true,
                "fastEndpoint": 12345,
                "strongEndpoint": "http://127.0.0.1:8082/v1"
            }),
        ] {
            assert!(
                !cascade_value_endpoints_are_loopback(&bad),
                "expected cascade config {bad} to be rejected"
            );
        }
    }

    #[test]
    fn inject_cascade_config_only_targets_syki_lite_requests() {
        let cascade_val = json!({
            "enabled": true,
            "fastEndpoint": "",
            "strongEndpoint": ""
        });

        for non_lite in [
            json!({
                "provider": "openai",
                "baseUrl": "https://api.openai.com/v1",
                "model": "gpt-4o-mini"
            }),
            json!({
                "provider": "gemini",
                "baseUrl": "https://generativelanguage.googleapis.com",
                "model": "gemini-2.5-flash"
            }),
            json!({
                "provider": "anthropic",
                "baseUrl": "https://api.anthropic.com/v1",
                "model": "claude-sonnet-4"
            }),
            json!({
                "provider": "ollama",
                "baseUrl": "http://localhost:11434",
                "model": "qwen3:latest"
            }),
            json!({
                "baseUrl": "http://127.0.0.1:1234/v1",
                "model": "local-lmstudio"
            }),
            json!({
                "provider": "syki-lite",
                "baseUrl": "syki-lite://local",
                "model": "syki-small"
            }),
        ] {
            let input = non_lite.to_string();
            let out = inject_cascade_config_into_request(&cascade_val, input.clone());
            let parsed: Value = serde_json::from_str(&out).expect("valid JSON");
            assert!(
                parsed.get("cascade").is_none(),
                "must not inject cascade into non-lite request {non_lite}"
            );
        }

        for lite in [
            json!({
                "baseUrl": "syki-lite://local",
                "model": "syki-lite-v8.2"
            }),
            json!({
                "provider": "syki-lite",
                "model": "syki-lite-v8.2"
            }),
        ] {
            let out = inject_cascade_config_into_request(&cascade_val, lite.to_string());
            let parsed: Value = serde_json::from_str(&out).expect("valid JSON");
            assert_eq!(
                parsed.get("cascade"),
                Some(&cascade_val),
                "must inject cascade into syki-lite request {lite}"
            );
        }
    }
}
