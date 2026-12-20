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

fn handle_get_policy_audit_log(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let log = state.policy_trust.policy.lock().expect("policy mutex").audit_log();
                RpcResponse::ok(&req.id, json!(log))
            }
}

fn handle_list_plugins(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    state.workspace.env.data_dir.clone(),
                    crate::ext_store::safe_mode_from_args(),
                );
                RpcResponse::ok(&req.id, json!(roots.list_plugins()))
            }
}

fn handle_open_plugins_folder(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let roots = crate::ext_store::ExtRoots::new(
                    crate::ext_store::portable_dir_from_exe(),
                    state.workspace.env.data_dir.clone(),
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
}

fn handle_evaluate_plugin_load(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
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
                    state.workspace.env.data_dir.clone(),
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
                let (decision, granted_permissions, invalidated) = {
                    let mut engine = state.policy_trust.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let prev_perms = engine.registry().plugin_permissions.get(id).cloned();
                    let decision = engine.evaluate_plugin_load_digest(id, &sha256);
                    let granted = if decision.verdict == PolicyVerdict::Allow {
                        engine.granted_permissions_for_hash(id, &sha256)
                    } else {
                        Vec::new()
                    };
                    let perms_changed =
                        engine.registry().plugin_permissions.get(id) != prev_perms.as_ref();
                    let changed = decision.rule_id == "plugin.load.hash_mismatch"
                        || (decision.rule_id == "plugin.load.dev_mode_hash_changed"
                            && perms_changed);
                    if changed {
                        state.bump_trust_revision();
                    }
                    (decision, granted, changed)
                };
                let mut persist_error: Option<String> = None;
                if invalidated {
                    if let Err(err) = state.persist_latest_trust_registry() {
                        eprintln!(
                            "[syki][policy] failed to persist trust registry during evaluatePluginLoad ({id}): {err}"
                        );
                        state.policy_trust.policy
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .record_trust_persist_error(id, &err);
                        persist_error = Some(err);
                    }
                }
                let mut payload = json!({
                    "allowed": decision.verdict == PolicyVerdict::Allow,
                    "verdict": decision.verdict,
                    "ruleId": decision.rule_id,
                    "reason": decision.reason,
                    "sha256": sha256,
                    "grantedPermissions": granted_permissions,
                    "requestedPermissions": requested_permissions
                });
                if let (Some(err), Some(obj)) = (persist_error, payload.as_object_mut()) {
                    obj.insert("persistError".to_string(), Value::String(err));
                }
                RpcResponse::ok(&req.id, payload)
            }
}

fn handle_approve_plugin(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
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
                {
                    let mut engine = state.policy_trust.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_plugin_with_permissions(&plugin_id, &sha256_hex, &permissions);
                    state.bump_trust_revision();
                }
                match state.persist_latest_trust_registry() {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_revoke_plugin(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let id = plugin_id.trim();
                if id.is_empty() {
                    return RpcResponse::err(&req.id, "pluginId is required");
                }
                let changed = {
                    let mut engine = state.policy_trust.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let ok = engine.revoke_plugin(id);
                    if ok {
                        state.bump_trust_revision();
                    }
                    ok
                };
                if changed {
                    if let Err(e) = state.persist_latest_trust_registry() {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(changed))
            }
}

fn handle_set_plugin_dev_mode(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let plugin_id = param_str(&req.params, 0, "pluginId").unwrap_or_default();
                let enabled = param_bool(&req.params, 1, "enabled").unwrap_or(false);
                let changed = {
                    let mut engine = state.policy_trust.policy.lock().unwrap_or_else(|e| e.into_inner());
                    let ok = engine.set_dev_mode(&plugin_id, enabled);
                    if ok {
                        state.bump_trust_revision();
                    }
                    ok
                };
                if changed {
                    if let Err(e) = state.persist_latest_trust_registry() {
                        return RpcResponse::err(&req.id, e);
                    }
                }
                RpcResponse::ok(&req.id, json!(changed))
            }
}

fn handle_approve_program(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                let program = param_str(&req.params, 0, "program").unwrap_or_default();
                if program.trim().is_empty() {
                    return RpcResponse::err(&req.id, "program is required");
                }
                {
                    let mut engine = state.policy_trust.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_program(&program);
                    state.bump_trust_revision();
                }
                match state.persist_latest_trust_registry() {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

fn handle_approve_pty(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    {
                {
                    let mut engine = state.policy_trust.policy.lock().unwrap_or_else(|e| e.into_inner());
                    engine.approve_pty();
                    state.bump_trust_revision();
                }
                match state.persist_latest_trust_registry() {
                    Ok(()) => RpcResponse::ok(&req.id, json!(true)),
                    Err(e) => RpcResponse::err(&req.id, e),
                }
            }
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("getPolicyAuditLog", RpcLane::Fast, handle_get_policy_audit_log),
    RpcRoute::new("listPlugins", RpcLane::Blocking, handle_list_plugins),
    RpcRoute::new("openPluginsFolder", RpcLane::Blocking, handle_open_plugins_folder),
    RpcRoute::new("evaluatePluginLoad", RpcLane::Blocking, handle_evaluate_plugin_load),
    RpcRoute::new("approvePlugin", RpcLane::Io, handle_approve_plugin),
    RpcRoute::new("revokePlugin", RpcLane::Io, handle_revoke_plugin),
    RpcRoute::new("setPluginDevMode", RpcLane::Io, handle_set_plugin_dev_mode),
    RpcRoute::new("approveProgram", RpcLane::Io, handle_approve_program),
    RpcRoute::new("approvePty", RpcLane::Io, handle_approve_pty),
];
