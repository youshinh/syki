use super::*;

pub(crate) fn parse_edit_ledger_from_json(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|cfg| cfg.pointer("/general/editLedger").and_then(Value::as_bool))
        .unwrap_or(false)
}

impl CoreState {
    pub(super) fn dispatch_config(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "getAppVersion"
                | "getAppInfo"
                | "getPlatformCapabilities"
                | "uiReady"
                | "getConfig"
                | "saveConfig"
                | "getSession"
                | "saveSessionDelta"
                | "saveSessionDeltaSync"
                | "getStartupFile"
                | "getNerveState"
                | "saveNerveState"
                | "saveQcThemeCache"
        ) {
            return None;
        }
        Some(self.handle_config(req))
    }

    fn handle_config(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
            "getAppVersion" => RpcResponse::ok(&req.id, json!(syki_core::APP_VERSION)),
            "getAppInfo" => RpcResponse::ok(
                &req.id,
                json!({
                    "version": syki_core::APP_VERSION,
                    "os": "windows",
                    "arch": std::env::consts::ARCH,
                    "dataDir": self.env.data_dir,
                    "instanceId": self.env.instance_id,
                    "runtime": "rust-webview2"
                }),
            ),
            "getPlatformCapabilities" => RpcResponse::ok(
                &req.id,
                json!({
                    "os": "win32",
                    "nativeImeSwitch": true,
                    "tray": true,
                    "globalHotkey": true,
                    "aiOcr": true,
                    "winrtOcr": false
                }),
            ),
            "uiReady" => {
                crate::assets::clear_asset_cache();
                RpcResponse::ok(&req.id, json!(true))
            }

            "getConfig" => match self.config_store.load_resolved_json() {
                Ok(raw) => RpcResponse::ok(&req.id, Value::String(raw)),
                Err(e) => rpc_err_coded(
                    &req.id,
                    "CONFIG_LOAD_FAILED",
                    format!("getConfig failed: {e}"),
                ),
            },
            "saveConfig" => {
                let Some(cfg) = param_value(&req.params, 0, "config") else {
                    return rpc_err_coded(
                        &req.id,
                        "INVALID_PARAMS",
                        "saveConfig: missing config payload",
                    );
                };
                let raw = match cfg {
                    Value::String(s) => s,
                    other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_string()),
                };
                match self.config_store.save_raw(&raw) {
                    Ok(()) => {
                        self.edit_ledger_enabled
                            .store(parse_edit_ledger_from_json(&raw), AtomicOrdering::Release);
                        let tray_resident =
                            crate::webview_host::parse_tray_resident_from_json(&raw);
                        let handle_opt = self
                            .host_handle
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone();
                        if let Some(h) = handle_opt {
                            h.set_tray_resident(tray_resident);
                            h.update_cached_config(&raw, self.config_store.path());
                        }
                        RpcResponse::ok(&req.id, json!(true))
                    }
                    Err(e) => rpc_err_coded(
                        &req.id,
                        "CONFIG_SAVE_FAILED",
                        format!("saveConfig failed: {e}"),
                    ),
                }
            }

            "getSession" => match self.session_store.load_raw() {
                Ok(raw) => {
                    self.record_authorized_note_dirs_from_session_json(&raw);
                    RpcResponse::ok(&req.id, Value::String(raw))
                }
                Err(e) => rpc_err_coded(
                    &req.id,
                    "SESSION_LOAD_FAILED",
                    format!("getSession failed: {e}"),
                ),
            },
            "saveSessionDelta" | "saveSessionDeltaSync" => {
                let Some(delta) = param_value(&req.params, 0, "delta") else {
                    return rpc_err_coded(
                        &req.id,
                        "INVALID_PARAMS",
                        "saveSessionDelta: missing delta payload",
                    );
                };
                let raw = match delta {
                    Value::String(s) => s,
                    other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_string()),
                };
                let durability = if req.method == "saveSessionDeltaSync" {
                    syki_core::storage::SessionSaveDurability::FullSync
                } else {
                    syki_core::storage::SessionSaveDurability::Autosave
                };
                match self
                    .session_store
                    .save_delta_raw_with_durability(&raw, durability)
                {
                    Ok(()) => {
                        let handle_opt = self
                            .host_handle
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone();
                        if let Some(h) = handle_opt {
                            let preview = self.session_store.load_active_tab_preview(
                                crate::webview_host::BOOT_MEMBRANE_MAX_PREVIEW_BYTES,
                            );
                            h.update_cached_session_preview(preview, self.session_store.path());
                        }
                        RpcResponse::ok(&req.id, json!(true))
                    }
                    Err(e) => rpc_err_coded(
                        &req.id,
                        "SESSION_SAVE_FAILED",
                        format!("saveSessionDelta failed: {e}"),
                    ),
                }
            }

            "getStartupFile" => {
                let path_opt = self.startup_file.lock().expect("startup_file mutex").take();
                match path_opt {
                    Some(p) if p.is_file() => match self.read_note_fast_and_cache_sig(&p) {
                        Ok(payload) => {
                            self.set_active_note_dir_from_file(&p);
                            RpcResponse::ok(&req.id, payload)
                        }
                        Err(e) => {
                            let msg = format!("getStartupFile failed: {e}");
                            rpc_err_coded(
                                &req.id,
                                classify_file_io_error(&msg, "FILE_READ_FAILED"),
                                msg,
                            )
                        }
                    },
                    _ => RpcResponse::ok(&req.id, Value::Null),
                }
            }

            "getNerveState" => {
                let tsv_path = self.env.data_dir.join("nerve.tsv");
                let meta_path = self.env.data_dir.join("nerve_meta.json");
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

            "saveNerveState" => {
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

                if let Err(e) = std::fs::create_dir_all(&self.env.data_dir) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &self.env.data_dir.join("nerve.tsv"),
                    tsv.as_bytes(),
                ) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &self.env.data_dir.join("nerve_meta.json"),
                    meta_to_write.as_bytes(),
                ) {
                    return RpcResponse::err(&req.id, format!("saveNerveState failed: {e}"));
                }
                if let Some(line) = history_line {
                    let history_path = self.env.data_dir.join("nerve_history.jsonl");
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

            "saveQcThemeCache" => {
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
                let path = self.env.data_dir.join("qc-theme-cache.json");
                match syki_core::storage::atomic::write_atomic_bytes_nosync(&path, &bytes) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => {
                        RpcResponse::err(&req.id, format!("failed to save qc theme cache: {e}"))
                    }
                }
            }

            _ => unreachable!(),
        }
    }
}
