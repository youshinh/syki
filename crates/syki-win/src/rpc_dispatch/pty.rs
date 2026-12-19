use super::*;

impl CoreState {
    pub(super) fn check_pty_open_policy(&self) -> Result<(), String> {
        let decision = self
            .policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_pty_open();
        if decision.verdict != PolicyVerdict::Allow {
            return Err(format!(
                "PTY denied by policy ({:?}): {}",
                decision.verdict, decision.reason
            ));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn start_pty_session(
        &self,
        req_id: &str,
        explicit_id: &str,
        preset: &str,
        dir: &str,
        label: &str,
        cli_session_id: &str,
        cols: u16,
        rows: u16,
    ) -> RpcResponse {
        if let Err(e) = self.check_pty_open_policy() {
            return RpcResponse::err(req_id, e);
        }
        let sender = self
            .event_sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let task_guard = self.acquire_task_guard();
        match self.pty_mgr.start_session_with_options(
            explicit_id,
            preset,
            dir,
            label,
            cli_session_id,
            cols,
            rows,
            sender,
            task_guard,
        ) {
            Ok(info) => RpcResponse::ok(req_id, json!(info.to_string())),
            Err(e) => RpcResponse::err(req_id, e),
        }
    }

    pub(super) fn dispatch_pty(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "ptyAvailablePresets"
                | "ptyList"
                | "ptyStart"
                | "ptyStartWithOptions"
                | "ptyWrite"
                | "ptyResize"
                | "ptyRename"
                | "ptySleep"
                | "ptyClose"
                | "ptyHistory"
                | "ptyRecentSessions"
                | "ptyDetectGate"
                | "ptyPickFolder"
                | "ptyPrepareWorktree"
                | "ptySuggestDirs"
        ) {
            return None;
        }
        Some(self.handle_pty(req))
    }

    fn handle_pty(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
            "ptyAvailablePresets" => {
                RpcResponse::ok(&req.id, json!(crate::pty::available_presets().to_string()))
            }
            "ptyList" => RpcResponse::ok(&req.id, self.pty_mgr.list_sessions()),
            "ptyStart" => {
                let preset = param_str(&req.params, 0, "preset").unwrap_or_else(|| "cmd".into());
                let dir = param_str(&req.params, 1, "dir").unwrap_or_default();
                let cols = param_u64(&req.params, 2, "cols").unwrap_or(100) as u16;
                let rows = param_u64(&req.params, 3, "rows").unwrap_or(30) as u16;
                self.start_pty_session(&req.id, "", &preset, &dir, "", "", cols, rows)
            }
            "ptyStartWithOptions" => {
                let explicit_id = param_str(&req.params, 0, "explicitId").unwrap_or_default();
                let preset = param_str(&req.params, 1, "preset").unwrap_or_else(|| "cmd".into());
                let dir = param_str(&req.params, 2, "dir").unwrap_or_default();
                let label = param_str(&req.params, 3, "label").unwrap_or_default();
                let cli_session_id = param_str(&req.params, 4, "cliSessionId").unwrap_or_default();
                let cols = param_u64(&req.params, 6, "cols").unwrap_or(100) as u16;
                let rows = param_u64(&req.params, 7, "rows").unwrap_or(30) as u16;
                self.start_pty_session(
                    &req.id,
                    &explicit_id,
                    &preset,
                    &dir,
                    &label,
                    &cli_session_id,
                    cols,
                    rows,
                )
            }
            "ptyWrite" => {
                use base64::engine::general_purpose::STANDARD;
                use base64::Engine as _;
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let data_b64 = param_str(&req.params, 1, "data").unwrap_or_default();
                let bytes = match STANDARD.decode(data_b64.as_bytes()) {
                    Ok(b) => b,
                    Err(_) => data_b64.into_bytes(),
                };
                match self.pty_mgr.write_bytes(&id, &bytes) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "ptyResize" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let cols = param_u64(&req.params, 1, "cols").unwrap_or(80) as u16;
                let rows = param_u64(&req.params, 2, "rows").unwrap_or(24) as u16;
                match self.pty_mgr.resize(&id, cols, rows) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "ptyRename" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let label = param_str(&req.params, 1, "label").unwrap_or_default();
                match self.pty_mgr.rename(&id, &label) {
                    Ok(lbl) => RpcResponse::ok(&req.id, json!(lbl)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
            "ptySleep" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.pty_mgr.sleep(&id)))
            }
            "ptyClose" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.pty_mgr.close(&id)))
            }
            "ptyHistory" => {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(self.pty_mgr.history(&id)))
            }
            "ptyRecentSessions" => RpcResponse::ok(&req.id, json!(self.pty_mgr.recent_sessions())),
            "ptyDetectGate" => {
                let dir = param_str(&req.params, 0, "dir").unwrap_or_default();
                let trimmed = dir.trim();
                if !trimmed.is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(trimmed)) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(
                    &req.id,
                    json!(crate::pty::detect_project_gate(Path::new(trimmed))),
                )
            }
            "ptyPickFolder" => match dialogs::pick_folder(None, None) {
                Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => RpcResponse::err(&req.id, e),
            },
            "ptyPrepareWorktree" => {
                if let Err(e) = self.check_pty_open_policy() {
                    return RpcResponse::err(&req.id, e);
                }
                let git_decision = self
                    .policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .evaluate_program_exec("git", &[]);
                if git_decision.verdict != PolicyVerdict::Allow {
                    return RpcResponse::err(
                        &req.id,
                        format!(
                            "command blocked by policy ({:?}): {}",
                            git_decision.verdict, git_decision.reason
                        ),
                    );
                }
                let dir = param_str(&req.params, 0, "dir").unwrap_or_default();
                let id = param_str(&req.params, 1, "id").unwrap_or_default();
                if !dir.trim().is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(dir.trim())) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(
                    &req.id,
                    json!(crate::pty::prepare_worktree(&dir, &id).to_string()),
                )
            }
            "ptySuggestDirs" => {
                let active_path = param_str(&req.params, 0, "activePath");
                RpcResponse::ok(
                    &req.id,
                    json!(crate::pty::suggest_dirs(active_path.as_deref())),
                )
            }

            _ => unreachable!(),
        }
    }
}
