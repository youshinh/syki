use super::*;

pub(crate) fn run_program_direct_async(
    req_id: String,
    program: String,
    args: Vec<String>,
    stdin_data: String,
    sender: Option<EventSender>,
    task_guard: Option<host_lifecycle::TaskGuardToken>,
) {
    std::thread::spawn(move || {
        let _task_guard = task_guard;
        use std::io::Write;
        use std::process::{Command, Stdio};

        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let res = match cmd.spawn() {
            Ok(mut child) => {
                if let Some(mut child_stdin) = child.stdin.take() {
                    if !stdin_data.is_empty() {
                        let _ = child_stdin.write_all(stdin_data.as_bytes());
                    }
                }
                match child.wait_with_output() {
                    Ok(out) => {
                        let stdout_clean =
                            shell_pipe::strip_ansi(&String::from_utf8_lossy(&out.stdout));
                        let stderr_clean =
                            shell_pipe::strip_ansi(&String::from_utf8_lossy(&out.stderr));
                        let exit_code = out.status.code().unwrap_or(-1);
                        shell_pipe::CommandResult {
                            output: stdout_clean,
                            error: stderr_clean,
                            exit_code,
                        }
                    }
                    Err(err) => shell_pipe::CommandResult {
                        output: String::new(),
                        error: format!("program wait error: {err}"),
                        exit_code: -1,
                    },
                }
            }
            Err(err) => shell_pipe::CommandResult {
                output: String::new(),
                error: format!("failed to spawn program: {err}"),
                exit_code: -1,
            },
        };

        shell_pipe::emit_cli_result(sender, req_id, res);
    });
}

pub(crate) fn extract_host_port(base_url: &str) -> String {
    let s = base_url.trim();
    if s.is_empty() {
        return String::new();
    }
    let after_scheme = s.split("://").nth(1).unwrap_or(s);
    after_scheme.split('/').next().unwrap_or("").to_string()
}

pub(crate) fn is_local_host(host_port: &str) -> bool {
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

impl CoreState {
    pub(super) fn save_trust_registry(&self, registry: &TrustRegistry) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(registry)
            .map_err(|e| format!("failed to serialize trust registry: {e}"))?;
        let path = self.env.data_dir.join("trust-registry.json");
        syki_core::storage::atomic::write_atomic_bytes(&path, &bytes)
            .map_err(|e| format!("failed to save trust registry: {e}"))
    }

    pub fn evaluate_plugin_reload_policy(
        &self,
        plugin_id: &str,
        plugin_dir: &Path,
    ) -> syki_core::policy::PolicyDecision {
        let sha256 = PolicyDecisionEngine::sha256_plugin_dir(plugin_dir).unwrap_or_default();
        let id = plugin_id.trim();
        let (decision, invalidated_snapshot) = {
            let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
            let prev_perms = engine.registry().plugin_permissions.get(id).cloned();
            let decision = engine.evaluate_plugin_reload_digest(plugin_id, &sha256);
            let perms_changed = engine.registry().plugin_permissions.get(id) != prev_perms.as_ref();
            let snapshot = if decision.rule_id == "plugin.reload.hash_changed"
                || (decision.rule_id == "plugin.reload.dev_mode_allowed" && perms_changed)
            {
                Some(engine.registry().clone())
            } else {
                None
            };
            (decision, snapshot)
        };
        if let Some(snapshot) = invalidated_snapshot {
            let _ = self.save_trust_registry(&snapshot);
        }
        decision
    }

    pub(super) fn evaluate_shell_pipe_policy(
        &self,
        cmd_str: &str,
    ) -> Result<
        (shell_pipe::ParsedCommand, syki_core::policy::PolicyDecision),
        (Option<syki_core::policy::PolicyDecision>, String),
    > {
        let parsed = match shell_pipe::parse_cli_command(cmd_str) {
            Ok(p) => p,
            Err(reason) => {
                let decision = self
                    .policy
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .evaluate_program_exec("", &[]);
                return Err((Some(decision), reason));
            }
        };

        let (program, args) = parsed.policy_target();
        let decision = self
            .policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_program_exec(program, &args);
        if decision.verdict != PolicyVerdict::Allow {
            let err_msg = format!(
                "command blocked by policy ({:?}): {}",
                decision.verdict, decision.reason
            );
            return Err((Some(decision), err_msg));
        }

        if let Err(reason) = shell_pipe::validate_cli_command(cmd_str) {
            return Err((None, reason));
        }

        Ok((parsed, decision))
    }

    pub fn evaluate_rpc_plugin_run_policy(
        &self,
        plugin_id: &str,
        command_id: &str,
        expose_rpc: bool,
    ) -> syki_core::policy::PolicyDecision {
        self.policy
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .evaluate_rpc_plugin_run(plugin_id, command_id, expose_rpc)
    }

    pub(super) fn dispatch_policy(&self, req: &RpcRequest) -> Option<RpcResponse> {
        if !matches!(
            req.method.as_str(),
            "runCommandFilter"
                | "runCommandFilterAsync"
                | "cancelCommandFilter"
                | "getPiiModelStatus"
                | "installPiiFilterAsync"
                | "cancelPiiFilterInstall"
                | "removePiiFilter"
                | "extractPiiSpans"
                | "runProgramAsync"
                | "getPolicyAuditLog"
                | "listPlugins"
                | "openPluginsFolder"
                | "evaluatePluginLoad"
                | "approvePlugin"
                | "revokePlugin"
                | "setPluginDevMode"
                | "approveProgram"
                | "approvePty"
        ) {
            return None;
        }
        Some(self.handle_policy(req))
    }

    fn handle_policy(&self, req: &RpcRequest) -> RpcResponse {
        match req.method.as_str() {
            "runCommandFilter" => {
                let cmd_str = param_str(&req.params, 0, "cmdStr").unwrap_or_default();
                let input = param_str(&req.params, 1, "input").unwrap_or_default();
                match self.evaluate_shell_pipe_policy(&cmd_str) {
                    Ok((parsed, _decision)) => {
                        let res = shell_pipe::run_parsed_command(&parsed, &input, None);
                        RpcResponse::ok(&req.id, serde_json::to_value(res).unwrap_or(Value::Null))
                    }
                    Err((decision, err_msg)) => {
                        let mut payload = json!({
                            "allowed": false,
                            "output": "",
                            "error": err_msg,
                            "exitCode": 126
                        });
                        if let Some(d) = decision {
                            payload["decision"] = json!(d);
                        }
                        RpcResponse::ok(&req.id, payload)
                    }
                }
            }

            "runCommandFilterAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cmd_str = param_str(&req.params, 1, "cmdStr").unwrap_or_default();
                let input = param_str(&req.params, 2, "input").unwrap_or_default();
                match self.evaluate_shell_pipe_policy(&cmd_str) {
                    Ok((parsed, decision)) => {
                        let sender = self
                            .event_sender
                            .lock()
                            .expect("event_sender mutex")
                            .clone();
                        self.shell_pipe.run_parsed_async_with_guard(
                            req_id,
                            parsed,
                            input,
                            sender,
                            self.acquire_task_guard(),
                        );
                        RpcResponse::ok(&req.id, json!({ "allowed": true, "decision": decision }))
                    }
                    Err((decision, err_msg)) => {
                        let mut payload = json!({
                            "allowed": false,
                            "error": err_msg
                        });
                        if let Some(d) = decision {
                            payload["decision"] = json!(d);
                        }
                        RpcResponse::ok(&req.id, payload)
                    }
                }
            }

            "cancelCommandFilter" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cancelled = self.shell_pipe.cancel(&req_id);
                RpcResponse::ok(&req.id, json!(cancelled))
            }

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

            "runProgramAsync" => {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let program = param_str(&req.params, 1, "program").unwrap_or_default();
                let args = param_str_vec(&req.params, 2, "args");
                let stdin_data = param_str(&req.params, 3, "stdin").unwrap_or_default();

                let decision = self
                    .policy
                    .lock()
                    .expect("policy mutex")
                    .evaluate_program_exec(&program, &args);
                if decision.verdict != PolicyVerdict::Allow {
                    return RpcResponse::ok(
                        &req.id,
                        json!({ "allowed": false, "decision": decision }),
                    );
                }

                let sender = self
                    .event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                run_program_direct_async(
                    req_id,
                    program,
                    args,
                    stdin_data,
                    sender,
                    self.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!({ "allowed": true, "decision": decision }))
            }

            "getPolicyAuditLog" => {
                let log = self.policy.lock().expect("policy mutex").audit_log();
                RpcResponse::ok(&req.id, json!(log))
            }

            "listPlugins" => {
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    self.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                RpcResponse::ok(&req.id, json!(roots.list_plugins()))
            }

            "openPluginsFolder" => {
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    self.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                let plugins_dir = roots.active_plugins_dir();
                match std::fs::create_dir_all(&plugins_dir)
                    .map_err(|e| format!("failed to create plugins directory: {e}"))
                    .and_then(|()| dialogs::open_path_in_shell(&plugins_dir))
                {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "evaluatePluginLoad" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let id = plugin_id.trim();
                if id.is_empty() {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": "pluginId is required",
                            "sha256": ""
                        }),
                    );
                }
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    self.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                let Some(resolved) = roots.resolve_plugin_entry(id) else {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": format!("plugin file not found: {id}"),
                            "sha256": ""
                        }),
                    );
                };
                let Some(plugin_dir) = resolved.path.parent() else {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": format!("failed to resolve plugin directory: {id}"),
                            "sha256": ""
                        }),
                    );
                };
                let Ok(sha256) = PolicyDecisionEngine::sha256_plugin_dir(plugin_dir) else {
                    return RpcResponse::ok(
                        &req.id,
                        json!({
                            "allowed": false,
                            "verdict": PolicyVerdict::Deny,
                            "reason": format!("failed to hash plugin directory: {id}"),
                            "sha256": ""
                        }),
                    );
                };
                let requested_permissions =
                    syki_core::policy::extract_requested_permissions(plugin_dir);
                let (decision, granted_permissions, invalidated_snapshot) = {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let prev_perms = engine.registry().plugin_permissions.get(id).cloned();
                    let decision = engine.evaluate_plugin_load_digest(id, &sha256);
                    let granted = if decision.verdict == PolicyVerdict::Allow {
                        engine.granted_permissions_for_hash(id, &sha256)
                    } else {
                        Vec::new()
                    };
                    let perms_changed =
                        engine.registry().plugin_permissions.get(id) != prev_perms.as_ref();
                    let snapshot = if decision.rule_id == "plugin.load.hash_mismatch"
                        || (decision.rule_id == "plugin.load.dev_mode_hash_changed"
                            && perms_changed)
                    {
                        Some(engine.registry().clone())
                    } else {
                        None
                    };
                    (decision, granted, snapshot)
                };
                if let Some(snapshot) = invalidated_snapshot {
                    let _ = self.save_trust_registry(&snapshot);
                }
                RpcResponse::ok(
                    &req.id,
                    json!({
                        "allowed": decision.verdict == PolicyVerdict::Allow,
                        "verdict": decision.verdict,
                        "ruleId": decision.rule_id,
                        "reason": decision.reason,
                        "sha256": sha256,
                        "grantedPermissions": granted_permissions,
                        "requestedPermissions": requested_permissions
                    }),
                )
            }

            "approvePlugin" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let sha256_hex = param_str(&req.params, 1, "sha256")
                    .or_else(|| param_str(&req.params, 1, "sha256Hex"))
                    .unwrap_or_default();
                let permissions: Vec<String> = match &req.params {
                    Value::Array(arr) => arr
                        .get(2)
                        .and_then(|v| v.as_array())
                        .map(|list| {
                            list.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    Value::Object(map) => map
                        .get("permissions")
                        .and_then(|v| v.as_array())
                        .map(|list| {
                            list.iter()
                                .filter_map(|v| v.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    _ => Vec::new(),
                };
                if plugin_id.trim().is_empty() || sha256_hex.trim().is_empty() {
                    return RpcResponse::err(&req.id, "pluginId and sha256 are required");
                }
                let snapshot = {
                    let mut engine = self.policy.lock().expect("policy mutex");
                    engine.approve_plugin_with_permissions(&plugin_id, &sha256_hex, &permissions);
                    engine.registry().clone()
                };
                match self.save_trust_registry(&snapshot) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "revokePlugin" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let id = plugin_id.trim();
                if id.is_empty() {
                    return RpcResponse::err(&req.id, "pluginId is required");
                }
                let (changed, snapshot) = {
                    let mut engine = self.policy.lock().expect("policy mutex");
                    let ok = engine.revoke_plugin(id);
                    (ok, engine.registry().clone())
                };
                if changed {
                    if let Err(e) = self.save_trust_registry(&snapshot) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(changed))
            }

            "setPluginDevMode" => {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let enabled = param_bool(&req.params, 1, "enabled").unwrap_or(false);
                let (changed, snapshot) = {
                    let mut engine = self.policy.lock().expect("policy mutex");
                    let ok = engine.set_dev_mode(&plugin_id, enabled);
                    (ok, engine.registry().clone())
                };
                if changed {
                    if let Err(e) = self.save_trust_registry(&snapshot) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(changed))
            }

            "approveProgram" => {
                let program = param_str(&req.params, 0, "program").unwrap_or_default();
                if program.trim().is_empty() {
                    return RpcResponse::err(&req.id, "program is required");
                }
                let snapshot = {
                    let mut engine = self.policy.lock().expect("policy mutex");
                    engine.approve_program(&program);
                    engine.registry().clone()
                };
                match self.save_trust_registry(&snapshot) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            "approvePty" => {
                let snapshot = {
                    let mut engine = self.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_pty();
                    engine.registry().clone()
                };
                match self.save_trust_registry(&snapshot) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }

            _ => unreachable!(),
        }
    }
}
