#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::{llm, pty, speech};

impl CoreState {
    pub(super) fn dispatch_llm(&self, req: &RpcRequest) -> Option<RpcResponse> {
        let resp = match req.method.as_str() {
            "getPiiModelStatus" => {
                let status = crate::pii::get_status(&self.env.data_dir);
                RpcResponse::ok(&req.id, serde_json::to_value(status).unwrap_or(Value::Null))
            }

            "installPiiFilterAsync" => {
                let req_id = param_str(&req.params, 0, "reqId")
                    .unwrap_or_else(|| format!("pii_{}", chrono::Utc::now().timestamp_millis()));
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::pii::install_pii_filter_async(
                    req_id,
                    self.env.data_dir.clone(),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelPiiFilterInstall" => {
                let cancelled = crate::pii::cancel_install();
                RpcResponse::ok(&req.id, json!(cancelled))
            }

            "removePiiFilter" => match crate::pii::remove_pii_filter(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => {
                    let detail = crate::pii::error_detail(&e);
                    RpcResponse::err_with_detail(&req.id, e, detail)
                }
            },

            "extractPiiSpans" => {
                let text = param_str(&req.params, 0, "text").unwrap_or_default();
                match crate::pii::extract_pii_spans(&self.env.data_dir, &text) {
                    Ok(spans) => {
                        RpcResponse::ok(&req.id, serde_json::to_value(spans).unwrap_or(Value::Null))
                    }
                    Err(e) => {
                        let detail = crate::pii::error_detail(&e);
                        RpcResponse::err_with_detail(&req.id, e, detail)
                    }
                }
            }

            "detectLLMProvider" => RpcResponse::ok(&req.id, llm::detect_llm_provider()),

            "fetchModels" => {
                let base_url = param_str(&req.params, 0, "baseUrl").unwrap_or_default();
                let api_key = param_str(&req.params, 1, "apiKey").unwrap_or_default();
                match llm::fetch_models_sync(&base_url, &api_key) {
                    Ok(val) => RpcResponse::ok(&req.id, val),
                    Err(err) => RpcResponse::err(&req.id, err),
                }
            }

            "queryLLMAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_llm_async_cancellable_with_data_dir(
                    req_id,
                    prompt,
                    config_json,
                    Some(Arc::clone(&self.llm_cancel)),
                    Some(self.env.data_dir.clone()),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "queryDecisionAsync" => {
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

                let sender = self
                    .event_sender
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
                    Some(Arc::clone(&self.llm_cancel)),
                    sender,
                    Some(self.env.data_dir.clone()),
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelLLMRequest" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.llm_cancel.cancel(&req_id)))
            }

            "autocompleteAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prefix = param_str(&req.params, 1, "prefix").unwrap_or_default();
                let suffix = param_str(&req.params, 2, "suffix").unwrap_or_default();
                let config_json = param_str(&req.params, 3, "config").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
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
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "getGhostStatus" => {
                RpcResponse::ok(&req.id, crate::ghost::get_ghost_status(&self.env.data_dir))
            }

            "installGhostAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::ghost::install_ghost_async(
                    data_dir,
                    req_id,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelGhostInstall" => {
                crate::ghost::cancel_ghost_install();
                RpcResponse::ok(&req.id, json!(true))
            }

            "getLiteStatus" => RpcResponse::ok(
                &req.id,
                crate::lite_sidecar::get_lite_status(Some(&self.env.data_dir)),
            ),

            "installLiteAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let model =
                    param_str(&req.params, 1, "model").unwrap_or_else(|| "syki-lite-v5".into());
                let hf_token = param_str(&req.params, 2, "hfToken").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::lite_sidecar::install_lite_async(
                    data_dir,
                    model,
                    hf_token,
                    req_id,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelLiteInstall" => {
                crate::lite_sidecar::cancel_lite_install();
                RpcResponse::ok(&req.id, json!(true))
            }

            "removeDiagram" => match crate::lite_sidecar::remove_diagram(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "removeLite" => match crate::lite_sidecar::remove_lite(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "removeGhost" => match crate::ghost::remove_ghost(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => RpcResponse::err(&req.id, e),
            },

            "getDecisionStatus" => RpcResponse::ok(
                &req.id,
                crate::decision::get_decision_status(&self.env.data_dir),
            ),

            "installDecisionAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                crate::decision::install_decision_async(
                    data_dir,
                    req_id,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "cancelDecisionInstall" => {
                crate::decision::cancel_decision_install();
                RpcResponse::ok(&req.id, json!(true))
            }

            "removeDecision" => match crate::decision::remove_decision(&self.env.data_dir) {
                Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                Err(e) => rpc_err_coded(&req.id, "MODEL_REMOVE_FAILED", e),
            },

            "queryVisionAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let b64 = param_str(&req.params, 2, "base64").unwrap_or_default();
                let mime =
                    param_str(&req.params, 3, "mimeType").unwrap_or_else(|| "image/png".into());
                let config_json = param_str(&req.params, 4, "config").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::query_vision_async(
                    req_id,
                    prompt,
                    b64,
                    mime,
                    config_json,
                    Some(self.env.data_dir.clone()),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "generateImageAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(&req.params, 1, "prompt").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let note_path = param_str(&req.params, 3, "notePath").unwrap_or_default();
                let data_dir = self.env.data_dir.clone();
                let allowed_roots = self.allowed_asset_roots();
                let sender = self
                    .event_sender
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
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            "processDroppedMedia" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let file_name = param_str(&req.params, 1, "fileName").unwrap_or_default();
                let mime = param_str(&req.params, 2, "mimeType").unwrap_or_default();
                let b64 = param_str(&req.params, 3, "data").unwrap_or_default();
                let vision_cfg = param_str(&req.params, 4, "visionConfig").unwrap_or_default();
                let voice_cfg = param_str(&req.params, 5, "voiceConfig").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                if speech::is_audio_media(&file_name, &mime) {
                    speech::transcribe_dropped_audio_async(
                        self.env.data_dir.clone(),
                        req_id,
                        file_name,
                        b64,
                        mime,
                        voice_cfg,
                        sender,
                        self.acquire_task_guard(),
                    );
                } else {
                    llm::process_dropped_media_async(
                        req_id,
                        file_name,
                        mime,
                        b64,
                        vision_cfg,
                        Some(self.env.data_dir.clone()),
                        sender,
                        self.acquire_task_guard(),
                    );
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "generateCliCommandAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let prompt_text = param_str(&req.params, 1, "promptText").unwrap_or_default();
                let config_json = param_str(&req.params, 2, "config").unwrap_or_default();
                let ctx_json = param_str(&req.params, 3, "contextMeta").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                llm::generate_cli_command_async(
                    req_id,
                    prompt_text,
                    config_json,
                    ctx_json,
                    Arc::clone(&self.policy),
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!(true))
            }

            _ => return None,
        };
        Some(resp)
    }
}

pub(super) fn param_decision_choices(
    params: &Value,
    idx: usize,
    key: &str,
) -> Vec<llm::DecisionChoice> {
    let Some(val) = param_value(params, idx, key) else {
        return Vec::new();
    };
    match val {
        Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        Value::Array(_) => serde_json::from_value(val).unwrap_or_default(),
        _ => Vec::new(),
    }
}

pub(super) fn extract_host_port(base_url: &str) -> String {
    let s = base_url.trim();
    if s.is_empty() {
        return String::new();
    }
    let after_scheme = s.split("://").nth(1).unwrap_or(s);
    after_scheme.split('/').next().unwrap_or("").to_string()
}

pub(super) fn is_local_host(host_port: &str) -> bool {
    if host_port.is_empty() {
        return true;
    }
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1"
    )
}
