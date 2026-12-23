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

fn handle_run_command_filter(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let cmd_str = param_str(&req.params, 0, "cmdStr").unwrap_or_default();
                let input = param_str(&req.params, 1, "input").unwrap_or_default();
                match state.evaluate_shell_pipe_policy(&cmd_str) {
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
}

fn handle_run_command_filter_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cmd_str = param_str(&req.params, 1, "cmdStr").unwrap_or_default();
                let input = param_str(&req.params, 2, "input").unwrap_or_default();
                match state.evaluate_shell_pipe_policy(&cmd_str) {
                    Ok((parsed, decision)) => {
                        let sender = state
                            .host_ui.event_sender
                            .lock()
                            .expect("event_sender mutex")
                            .clone();
                        state.media_pty.shell_pipe.run_parsed_async_with_guard(
                            req_id,
                            parsed,
                            input,
                            sender,
                            state.acquire_task_guard(),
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
}

fn handle_cancel_command_filter(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let cancelled = state.media_pty.shell_pipe.cancel(&req_id);
                RpcResponse::ok(&req.id, json!(cancelled))
            }
}

fn handle_run_program_async(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let req_id = param_str(&req.params, 0, "reqId").unwrap_or_default();
                let program = param_str(&req.params, 1, "program").unwrap_or_default();
                let args = param_str_vec(&req.params, 2, "args");
                let stdin_data = param_str(&req.params, 3, "stdin").unwrap_or_default();

                let decision = state
                    .policy_trust.policy
                    .lock()
                    .expect("policy mutex")
                    .evaluate_program_exec(&program, &args);
                if decision.verdict != PolicyVerdict::Allow {
                    return RpcResponse::ok(
                        &req.id,
                        json!({ "allowed": false, "decision": decision }),
                    );
                }

                let sender = state
                    .host_ui.event_sender
                    .lock()
                    .expect("event_sender mutex")
                    .clone();
                run_program_direct_async(
                    req_id,
                    program,
                    args,
                    stdin_data,
                    sender,
                    state.acquire_task_guard(),
                );
                RpcResponse::ok(&req.id, json!({ "allowed": true, "decision": decision }))
            }
}

fn handle_pty_available_presets(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                RpcResponse::ok(&req.id, json!(pty::available_presets().to_string()))
            }
}

fn handle_pty_list(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(&req.id, state.media_pty.pty_mgr.list_sessions())
}

fn handle_pty_start(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let preset = param_str(&req.params, 0, "preset").unwrap_or_else(|| "cmd".into());
                let dir = param_str(&req.params, 1, "dir").unwrap_or_default();
                let cols = param_u64(&req.params, 2, "cols").unwrap_or(100) as u16;
                let rows = param_u64(&req.params, 3, "rows").unwrap_or(30) as u16;
                state.start_pty_session(&req.id, "", &preset, &dir, "", "", cols, rows)
            }
}

fn handle_pty_start_with_options(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let explicit_id = param_str(&req.params, 0, "explicitId").unwrap_or_default();
                let preset = param_str(&req.params, 1, "preset").unwrap_or_else(|| "cmd".into());
                let dir = param_str(&req.params, 2, "dir").unwrap_or_default();
                let label = param_str(&req.params, 3, "label").unwrap_or_default();
                let cli_session_id = param_str(&req.params, 4, "cliSessionId").unwrap_or_default();
                let cols = param_u64(&req.params, 6, "cols").unwrap_or(100) as u16;
                let rows = param_u64(&req.params, 7, "rows").unwrap_or(30) as u16;
                state.start_pty_session(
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
}

fn handle_pty_write(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                use base64::engine::general_purpose::STANDARD;
                use base64::Engine as _;
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let data_b64 = param_str(&req.params, 1, "data").unwrap_or_default();
                let bytes = match STANDARD.decode(data_b64.as_bytes()) {
                    Ok(b) => b,
                    Err(_) => data_b64.into_bytes(),
                };
                match state.media_pty.pty_mgr.write_bytes(&id, &bytes) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_pty_resize(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let cols = param_u64(&req.params, 1, "cols").unwrap_or(80) as u16;
                let rows = param_u64(&req.params, 2, "rows").unwrap_or(24) as u16;
                match state.media_pty.pty_mgr.resize(&id, cols, rows) {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_pty_rename(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                let label = param_str(&req.params, 1, "label").unwrap_or_default();
                match state.media_pty.pty_mgr.rename(&id, &label) {
                    Ok(lbl) => RpcResponse::ok(&req.id, json!(lbl)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_pty_sleep(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(state.media_pty.pty_mgr.sleep(&id)))
            }
}

fn handle_pty_close(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(state.media_pty.pty_mgr.close(&id)))
            }
}

fn handle_pty_history(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let id = param_str(&req.params, 0, "id").unwrap_or_default();
                RpcResponse::ok(&req.id, json!(state.media_pty.pty_mgr.history(&id)))
            }
}

fn handle_pty_recent_sessions(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    RpcResponse::ok(&req.id, json!(state.media_pty.pty_mgr.recent_sessions()))
}

fn handle_pty_detect_gate(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let dir = param_str(&req.params, 0, "dir").unwrap_or_default();
                let trimmed = dir.trim();
                if !trimmed.is_empty() {
                    if let Err(e) = dialogs::validate_local_path(Path::new(trimmed)) {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(pty::detect_project_gate(Path::new(trimmed))))
            }
}

fn handle_pty_pick_folder(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    match dialogs::pick_folder(None, None) {
                Ok(Some(p)) => RpcResponse::ok(&req.id, json!(p.to_string_lossy())),
                Ok(None) => RpcResponse::ok(&req.id, Value::Null),
                Err(e) => RpcResponse::err(&req.id, e),
            }
}

fn handle_pty_prepare_worktree(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                if let Err(e) = state.check_pty_open_policy() {
                    return RpcResponse::err(&req.id, e);
                }
                let git_decision = state
                    .policy_trust.policy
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
                RpcResponse::ok(&req.id, json!(pty::prepare_worktree(&dir, &id).to_string()))
            }
}

fn handle_pty_suggest_dirs(_state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let active_path = param_str(&req.params, 0, "activePath");
                RpcResponse::ok(&req.id, json!(pty::suggest_dirs(active_path.as_deref())))
            }
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("runCommandFilter", RpcLane::Blocking, handle_run_command_filter),
    RpcRoute::new("runCommandFilterAsync", RpcLane::Fast, handle_run_command_filter_async),
    RpcRoute::new("cancelCommandFilter", RpcLane::Fast, handle_cancel_command_filter),
    RpcRoute::new("runProgramAsync", RpcLane::Fast, handle_run_program_async),
    RpcRoute::new("ptyAvailablePresets", RpcLane::Search, handle_pty_available_presets),
    RpcRoute::new("ptyList", RpcLane::Fast, handle_pty_list),
    RpcRoute::new("ptyStart", RpcLane::Blocking, handle_pty_start),
    RpcRoute::new("ptyStartWithOptions", RpcLane::Blocking, handle_pty_start_with_options),
    RpcRoute::new("ptyWrite", RpcLane::Fast, handle_pty_write),
    RpcRoute::new("ptyResize", RpcLane::Fast, handle_pty_resize),
    RpcRoute::new("ptyRename", RpcLane::Fast, handle_pty_rename),
    RpcRoute::new("ptySleep", RpcLane::Fast, handle_pty_sleep),
    RpcRoute::new("ptyClose", RpcLane::Fast, handle_pty_close),
    RpcRoute::new("ptyHistory", RpcLane::Fast, handle_pty_history),
    RpcRoute::new("ptyRecentSessions", RpcLane::Fast, handle_pty_recent_sessions),
    RpcRoute::new("ptyDetectGate", RpcLane::Search, handle_pty_detect_gate),
    RpcRoute::new("ptyPickFolder", RpcLane::Blocking, handle_pty_pick_folder),
    RpcRoute::new("ptyPrepareWorktree", RpcLane::Blocking, handle_pty_prepare_worktree),
    RpcRoute::new("ptySuggestDirs", RpcLane::Search, handle_pty_suggest_dirs),
];
