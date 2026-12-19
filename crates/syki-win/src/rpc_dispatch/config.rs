#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use crate::{llm, pty, speech};

pub(super) fn parse_edit_ledger_from_json(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|cfg| cfg.pointer("/general/editLedger").and_then(Value::as_bool))
        .unwrap_or(false)
}

impl CoreState {
    pub(super) fn dispatch_config(&self, req: &RpcRequest) -> Option<RpcResponse> {
        let resp = match req.method.as_str() {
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
                    return Some(rpc_err_coded(
                        &req.id,
                        "INVALID_PARAMS",
                        "saveConfig: missing config payload",
                    ));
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
                    return Some(rpc_err_coded(
                        &req.id,
                        "INVALID_PARAMS",
                        "saveSessionDelta: missing delta payload",
                    ));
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

            "appendEditLedger" => {
                if !self.edit_ledger_enabled.load(AtomicOrdering::Acquire) {
                    return Some(RpcResponse::ok(
                        &req.id,
                        json!({ "written": false, "reason": "disabled" }),
                    ));
                }
                let line = match req.params.get(0) {
                    Some(Value::String(s)) => s.trim().to_string(),
                    Some(v) if v.is_object() => v.to_string(),
                    _ => {
                        return Some(RpcResponse::err(
                            &req.id,
                            "appendEditLedger: missing JSON line",
                        ))
                    }
                };
                if line.is_empty() || serde_json::from_str::<Value>(&line).is_err() {
                    return Some(RpcResponse::err(
                        &req.id,
                        "appendEditLedger: invalid JSON payload",
                    ));
                }
                let ledger_path = self.env.data_dir.join("edit_ledger.jsonl");
                if !self.edit_ledger_dir_ready.load(AtomicOrdering::Acquire) {
                    if let Some(parent) = ledger_path.parent() {
                        if std::fs::create_dir_all(parent).is_ok() {
                            self.edit_ledger_dir_ready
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

            "getNerveState" => {
                let tsv_path = self.env.data_dir.join("nerve.tsv");
                let meta_path = self.env.data_dir.join("nerve_meta.json");
                let tsv_exists = tsv_path.exists();
                let meta_exists = meta_path.exists();
                let tsv_str = if tsv_exists {
                    match std::fs::read_to_string(&tsv_path) {
                        Ok(s) => s,
                        Err(e) => {
                            return Some(RpcResponse::err(
                                &req.id,
                                format!("getNerveState failed: {e}"),
                            ));
                        }
                    }
                } else {
                    String::new()
                };
                let meta_str = if meta_exists {
                    match std::fs::read_to_string(&meta_path) {
                        Ok(s) => s,
                        Err(e) => {
                            return Some(RpcResponse::err(
                                &req.id,
                                format!("getNerveState failed: {e}"),
                            ));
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
                        return Some(RpcResponse::err(
                            &req.id,
                            "saveNerveState: invalid metaJson",
                        ));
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
                                return Some(RpcResponse::err(
                                    &req.id,
                                    "saveNerveState: invalid historyLine JSON",
                                ));
                            }
                            Some(t.to_string())
                        }
                    }
                    Some(v) if v.is_object() => Some(v.to_string()),
                    Some(_) => {
                        return Some(RpcResponse::err(
                            &req.id,
                            "saveNerveState: invalid historyLine",
                        ));
                    }
                };

                if let Err(e) = std::fs::create_dir_all(&self.env.data_dir) {
                    return Some(RpcResponse::err(
                        &req.id,
                        format!("saveNerveState failed: {e}"),
                    ));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &self.env.data_dir.join("nerve.tsv"),
                    tsv.as_bytes(),
                ) {
                    return Some(RpcResponse::err(
                        &req.id,
                        format!("saveNerveState failed: {e}"),
                    ));
                }
                if let Err(e) = syki_core::storage::atomic::write_atomic_bytes(
                    &self.env.data_dir.join("nerve_meta.json"),
                    meta_to_write.as_bytes(),
                ) {
                    return Some(RpcResponse::err(
                        &req.id,
                        format!("saveNerveState failed: {e}"),
                    ));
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
                        return Some(RpcResponse::err(
                            &req.id,
                            format!("saveNerveState failed: {e}"),
                        ));
                    }
                }
                RpcResponse::ok(&req.id, json!({ "saved": true }))
            }

            "saveFileChecked" | "saveFileCheckedAsync" => {
                let path = param_str(&req.params, 0, "path").unwrap_or_default();
                let content = param_str(&req.params, 1, "content").unwrap_or_default();
                let encoding =
                    param_str(&req.params, 2, "encoding").unwrap_or_else(|| "UTF-8".into());
                let expect_sig = param_str(&req.params, 3, "expectSig").unwrap_or_default();
                if path.trim().is_empty() {
                    return Some(rpc_err_coded(
                        &req.id,
                        "FILE_PATH_EMPTY",
                        "saveFileChecked: missing path",
                    ));
                }
                let p = Path::new(path.trim());
                if let Err(e) = dialogs::validate_local_path(p) {
                    return Some(RpcResponse::err(&req.id, e));
                }
                let expected = expect_sig.trim();
                if !expected.is_empty() {
                    match std::fs::metadata(p) {
                        Ok(meta) => {
                            let stamp = FileStamp {
                                len: meta.len(),
                                modified: meta.modified().ok(),
                            };
                            let path_key = normalize_path_key(p);
                            let cached_sig = if !meta.is_dir() && stamp.modified.is_some() {
                                let mut guard =
                                    self.disk_sig_cache.lock().expect("disk_sig_cache mutex");
                                guard.get_and_touch(&path_key, &stamp)
                            } else {
                                None
                            };
                            let (existing_cyrb, raw_bytes) = match cached_sig {
                                Some(sig) => (sig, None),
                                None => match std::fs::read(p) {
                                    Ok(raw) => {
                                        #[cfg(test)]
                                        self.disk_sig_reads
                                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                        let (decoded, _) = NoteFileStore::decode_bytes(&raw);
                                        let sig = cyrb53_utf16_sig(&decoded);
                                        if stamp.modified.is_some() {
                                            let mut guard = self
                                                .disk_sig_cache
                                                .lock()
                                                .expect("disk_sig_cache mutex");
                                            guard.insert(path_key, stamp, sig.clone());
                                        }
                                        (sig, Some(raw))
                                    }
                                    Err(e) => {
                                        let storage_err = StorageError::from(e);
                                        let raw_msg =
                                            format!("saveFileChecked read failed: {storage_err}");
                                        let msg = format_save_error_for_path(
                                            "saveFileChecked read failed",
                                            &storage_err,
                                            p,
                                        );
                                        return Some(rpc_err_coded(
                                            &req.id,
                                            classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                                            msg,
                                        ));
                                    }
                                },
                            };
                            let matches_cyrb = existing_cyrb.eq_ignore_ascii_case(expected);
                            let matches_sha = if !matches_cyrb && is_sha256_hex(expected) {
                                let raw_for_sha = match raw_bytes {
                                    Some(raw) => Ok(raw),
                                    None => std::fs::read(p).inspect(|_| {
                                        #[cfg(test)]
                                        self.disk_sig_reads
                                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                    }),
                                };
                                match raw_for_sha {
                                    Ok(raw) => TextSignature::from_bytes(&raw)
                                        .sha256_hex
                                        .eq_ignore_ascii_case(expected),
                                    Err(e) => {
                                        let storage_err = StorageError::from(e);
                                        let raw_msg =
                                            format!("saveFileChecked read failed: {storage_err}");
                                        let msg = format_save_error_for_path(
                                            "saveFileChecked read failed",
                                            &storage_err,
                                            p,
                                        );
                                        return Some(rpc_err_coded(
                                            &req.id,
                                            classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                                            msg,
                                        ));
                                    }
                                }
                            } else {
                                false
                            };
                            if !matches_cyrb && !matches_sha {
                                return Some(RpcResponse::ok(
                                    &req.id,
                                    json!({
                                        "path": p.to_string_lossy(),
                                        "title": file_title(p),
                                        "success": false,
                                        "conflict": true,
                                        "sig": existing_cyrb
                                    }),
                                ));
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => {
                            let storage_err = StorageError::from(e);
                            let raw_msg = format!("saveFileChecked read failed: {storage_err}");
                            let msg = format_save_error_for_path(
                                "saveFileChecked read failed",
                                &storage_err,
                                p,
                            );
                            return Some(rpc_err_coded(
                                &req.id,
                                classify_file_io_error(&raw_msg, "FILE_READ_FAILED"),
                                msg,
                            ));
                        }
                    }
                }
                self.write_note_and_invalidate(
                    &req.id,
                    p,
                    &content,
                    &encoding,
                    "saveFileChecked write failed",
                    true,
                )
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
                    return Some(RpcResponse::err(&req.id, "snapshot object is required"));
                };
                let bytes = match val {
                    Value::String(s) => s.into_bytes(),
                    other => match serde_json::to_vec_pretty(&other) {
                        Ok(b) => b,
                        Err(e) => {
                            return Some(RpcResponse::err(
                                &req.id,
                                format!("failed to serialize qc theme cache: {e}"),
                            ));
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

            "checkAppUpdate" => {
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

            "getAvailableSkillsJSON" => RpcResponse::ok(&req.id, json!("[]")),

            "getSkillInstruction" => RpcResponse::ok(&req.id, json!("")),

            _ => return None,
        };
        Some(resp)
    }
}
