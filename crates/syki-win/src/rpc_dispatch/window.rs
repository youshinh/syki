use super::*;

pub(crate) fn sendto_cmd_path() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(
        PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("SendTo")
            .join("syki.cmd"),
    )
}

impl CoreState {
    pub fn print_preview_store(&self) -> printing::PrintPreviewStore {
        self.print_preview.clone()
    }

    pub(super) fn render_pdf_via_cdp(
        &self,
        opts_val: Value,
        method_name: &str,
    ) -> Result<Vec<u8>, String> {
        let settings: printing::PrintSettings = match opts_val {
            Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
            other => serde_json::from_value(other).unwrap_or_default(),
        };
        let cdp_params = settings.cdp_params()?;
        let handle = self.host_handle.lock().expect("host_handle mutex").clone();
        let Some(h) = handle else {
            return Err(format!("{method_name} requires active WebView2 host"));
        };
        h.call_devtools_protocol("Page.printToPDF", &cdp_params.to_string())
            .and_then(|raw| printing::decode_pdf_result(&raw))
    }

    pub(super) fn dispatch_window(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "setIMEMode"
                | "retypeWithImeAsync"
                | "trimMemory"
                | "minimizeWindow"
                | "toggleMaximize"
                | "toggleFullscreen"
                | "closeWindow"
                | "forceQuit"
                | "openQuickCapture"
                | "updateGlobalShortcut"
                | "updateQuickCaptureShortcut"
                | "isSendToShortcutInstalled"
                | "installSendToShortcut"
                | "uninstallSendToShortcut"
                | "fileTypesStatus"
                | "printPreview"
                | "printPickPdfPath"
                | "printSavePdf"
                | "printPreviewClose"
                | "printSystem"
                | "checkAppUpdate"
                | "pickFilePath"
        ) {
            return None;
        }
        Some(self.handle_window(req))
    }

    fn handle_window(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
            "setIMEMode" => {
                let enable = param_bool(&req.params, 0, "enableJapanese").unwrap_or(false);
                ime::set_ime_mode(enable);
                RpcResponse::ok(&req.id, json!(true))
            }

            "retypeWithImeAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let romaji = param_str(&req.params, 1, "romaji").unwrap_or_default();
                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                ime::retype_with_ime_async(req_id, romaji, sender, self.acquire_task_guard());
                RpcResponse::ok(&req.id, json!(true))
            }

            "trimMemory" => {
                self.evict_caches();
                host_lifecycle::trim_working_set_async();
                RpcResponse::ok(&req.id, json!(true))
            }

            "minimizeWindow" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.minimize();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "toggleMaximize" | "toggleFullscreen" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.toggle_maximize();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "closeWindow" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.hide_to_tray();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "forceQuit" => {
                self.pty_mgr.close_all();
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.force_quit();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "openQuickCapture" => {
                if let Some(h) = self.host_handle.lock().expect("host_handle mutex").as_ref() {
                    h.open_quick_capture();
                }
                RpcResponse::ok(&req.id, json!(true))
            }

            "updateGlobalShortcut" => {
                let spec = param_str(&req.params, 0, "shortcut").unwrap_or_default();
                let guard = self.host_handle.lock().expect("host_handle mutex");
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

            "updateQuickCaptureShortcut" => {
                let spec = param_str(&req.params, 0, "shortcut").unwrap_or_default();
                let guard = self.host_handle.lock().expect("host_handle mutex");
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

            "isSendToShortcutInstalled" => {
                let installed = sendto_cmd_path().map(|p| p.is_file()).unwrap_or(false);
                RpcResponse::ok(&req.id, json!(installed))
            }
            "installSendToShortcut" => match sendto_cmd_path() {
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
            },
            "uninstallSendToShortcut" => match sendto_cmd_path() {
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
            },
            "fileTypesStatus" => RpcResponse::ok(&req.id, json!({ "registered": false })),

            "printPreview" => {
                let opts_val = param_value(&req.params, 0, "options").unwrap_or_else(|| json!({}));
                match self.render_pdf_via_cdp(opts_val, "printPreview") {
                    Ok(pdf) => {
                        let (url, pages) = self.print_preview.set_pdf(pdf);
                        RpcResponse::ok(&req.id, json!({ "url": url, "pages": pages }))
                    }
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "printPickPdfPath" => {
                let suggested = param_str(&req.params, 0, "suggestedName");
                match printing::pick_pdf_save_path(suggested.as_deref(), self.ui_locale()) {
                    Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                    Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "printSavePdf" => {
                let opts_val = param_value(&req.params, 0, "options").unwrap_or_else(|| json!({}));
                let out_path = param_str(&req.params, 1, "outPath").unwrap_or_default();
                if out_path.trim().is_empty() {
                    return RpcResponse::err(&req.id, "printSavePdf: missing output path");
                }
                if let Err(e) = dialogs::validate_local_path(Path::new(out_path.trim())) {
                    return RpcResponse::err(&req.id, e);
                }
                match self.render_pdf_via_cdp(opts_val, "printSavePdf") {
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

            "printPreviewClose" => {
                self.print_preview.clear();
                RpcResponse::ok(&req.id, json!(true))
            }

            "printSystem" => {
                let handle = self.host_handle.lock().expect("host_handle mutex").clone();
                if let Some(h) = handle {
                    match h.eval_js_rpc("window.print(); true") {
                        Ok(_) => RpcResponse::ok(&req.id, json!(true)),
                        Err(e) => RpcResponse::err(&req.id, e),
                    }
                } else {
                    RpcResponse::err(&req.id, "printSystem requires active WebView2 host")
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

            "pickFilePath" => match dialogs::pick_open_file(None, None, self.ui_locale()) {
                Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => rpc_err_coded(&req.id, "FILE_DIALOG_FAILED", e),
            },
            _ => unreachable!(),
        }
    }
}
