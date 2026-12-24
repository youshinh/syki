#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Single-window GUI launcher for syki (`syki.exe`) with single-instance Named Pipe IPC (#06).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

use serde_json::json;
use syki_core::ipc::{
    is_pipe_available, load_ipc_session, make_auth_envelope, pipe_name_for, send_ipc_request,
    session_file_path, take_ipc_payload_file, IpcEnvelope, IpcPipeServer, IpcReply,
    METHOD_PLUGIN_LIST, METHOD_PLUGIN_RELOAD, METHOD_PLUGIN_RUN, METHOD_PLUGIN_STATUS,
};
use syki_core::rpc::{RpcEvent, RuntimeEnv};
use syki_core::storage::config::get_config_value;
use syki_core::storage::note::cyrb53_utf16_sig;
use syki_core::storage::{normalize_fs_path, ConfigStore, NoteFileStore, ScrapStore};
use syki_core::APP_VERSION;
use syki_win::rpc_dispatch::{classify_rpc_lane, CoreState};
use syki_win::webview_host::{
    allow_set_foreground_any, run_webview_host_with_handle, DynamicRouteHandler, HostHandle,
    WebViewHostConfig, VIRTUAL_ORIGIN,
};

fn try_forward_to_running_instance(env: &RuntimeEnv, startup_file: Option<&Path>) -> bool {
    let pipe = pipe_name_for(env);
    if !is_pipe_available(&pipe) {
        return false;
    }
    let Ok(session) = load_ipc_session(&session_file_path(env)) else {
        return false;
    };
    let mut req = if let Some(p) = startup_file {
        let abs = normalize_fs_path(p);
        let mut r = make_auth_envelope(&session, "open", "", json!({}));
        r.path = abs.to_string_lossy().into_owned();
        r
    } else {
        make_auth_envelope(&session, "activate", "", json!({}))
    };
    req.id = "forward-1".to_string();
    allow_set_foreground_any();
    send_ipc_request(&session.pipe_name, &req).is_ok()
}

fn sanitize_js_error(err: &str) -> String {
    let first_line = err.lines().next().unwrap_or(err).trim();
    let cleaned = first_line
        .replace("https://app.syki.local", "")
        .trim()
        .to_string();
    if cleaned.is_empty() {
        "rpc error".to_string()
    } else {
        cleaned
    }
}

fn eval_syki_rpc(handle: &HostHandle, call_js: &str) -> Result<serde_json::Value, String> {
    let expr = format!(
        "(async function(){{ if (!window.__sykiRPC) throw new Error('__sykiRPC not ready'); return await ({call_js}); }})()"
    );
    handle.eval_js_rpc(&expr).map_err(|e| sanitize_js_error(&e))
}

fn eval_syki_plugins(handle: &HostHandle, call_js: &str) -> Result<serde_json::Value, String> {
    let expr = format!(
        "(async function(){{ if (!window.__sykiPlugins) throw new Error('plugin runtime not ready'); return await ({call_js}); }})()"
    );
    handle.eval_js_rpc(&expr).map_err(|e| sanitize_js_error(&e))
}

fn resolve_scrap_append_text(env: &RuntimeEnv, req: &IpcEnvelope) -> Result<String, String> {
    if !req.payload_path.is_empty() {
        return take_ipc_payload_file(env, &req.payload_path);
    }
    if !req.content.is_empty() {
        Ok(req.content.clone())
    } else {
        Ok(req
            .params
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string())
    }
}

fn resolve_buffer_write_text(
    env: &RuntimeEnv,
    req: &IpcEnvelope,
    inline_arg0: &str,
) -> Result<String, String> {
    if !req.payload_path.is_empty() {
        return take_ipc_payload_file(env, &req.payload_path);
    }
    Ok(inline_arg0.to_string())
}

fn handle_ipc_envelope(
    env: &RuntimeEnv,
    handle: &HostHandle,
    core: &Arc<CoreState>,
    req: IpcEnvelope,
) -> IpcReply {
    let action = req.action.as_str();
    let method = req.method.as_str();

    if action == "activate" || method == "ui.activate" {
        handle.activate_window();
        return IpcReply::ok(req.id, json!({ "activated": true }));
    }
    if action == "hide" || method == "ui.hide" {
        handle.hide_to_tray();
        return IpcReply::ok(req.id, json!({ "hidden": true }));
    }
    if action == "new-tab" || method == "ui.new_tab" {
        handle.activate_window();
        return match eval_syki_rpc(handle, "window.__sykiRPC.newTab('', '')") {
            Ok(mut v) => {
                if let Some(obj) = v.as_object_mut() {
                    obj.entry("newTab").or_insert(json!(true));
                }
                IpcReply::ok(req.id, v)
            }
            Err(_) => {
                (handle.event_sender)(RpcEvent {
                    topic: "host:openFile".to_string(),
                    payload: json!({ "newTab": true, "isScrap": false }),
                });
                IpcReply::ok(req.id, json!({ "newTab": true }))
            }
        };
    }
    if action == "open" || method == "ui.open" {
        let path_str = if !req.path.is_empty() {
            req.path.clone()
        } else {
            req.params
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        if path_str.trim().is_empty() {
            return IpcReply::err(req.id, "missing path");
        }
        let norm_path = normalize_fs_path(Path::new(path_str.trim()));
        let scrap_dir = normalize_fs_path(&core.config_store().scrap_dir());
        let norm_lower = norm_path.to_string_lossy().to_lowercase();
        let scrap_lower = scrap_dir.to_string_lossy().to_lowercase();
        let is_scrap = norm_lower == scrap_lower
            || norm_lower.starts_with(&format!("{scrap_lower}\\"))
            || norm_lower.starts_with(&format!("{scrap_lower}/"));
        match NoteFileStore::read_note(&norm_path) {
            Ok(loaded) => {
                let norm_str = norm_path.to_string_lossy().into_owned();
                handle.activate_window();
                (handle.event_sender)(RpcEvent {
                    topic: "host:openFile".to_string(),
                    payload: json!({
                        "path": norm_str,
                        "title": norm_path.file_name().and_then(|n| n.to_str()).unwrap_or("untitled.md"),
                        "content": loaded.content,
                        "encoding": loaded.encoding_name,
                        "sig": cyrb53_utf16_sig(&loaded.content),
                        "isScrap": is_scrap
                    }),
                });
                IpcReply::ok(req.id, json!({ "opened": norm_str }))
            }
            Err(e) => IpcReply::err(req.id, format!("failed to open file: {e}")),
        }
    } else if action == "pipe" || method == "scrap.append" {
        let text = match resolve_scrap_append_text(env, &req) {
            Ok(t) => t,
            Err(e) => return IpcReply::err(req.id, e),
        };
        let scrap_dir = core.config_store().scrap_dir();
        match ScrapStore::append_formatted(&scrap_dir, &text, "") {
            Ok(scrap_path) => {
                (handle.event_sender)(RpcEvent {
                    topic: "scrap:appended".to_string(),
                    payload: json!({ "path": scrap_path.to_string_lossy() }),
                });
                IpcReply::ok(req.id, json!({ "path": scrap_path.to_string_lossy() }))
            }
            Err(e) => IpcReply::err(req.id, format!("scrap append failed: {e}")),
        }
    } else if method == "info" {
        IpcReply::ok(
            req.id,
            json!({
                "version": APP_VERSION,
                "dataDir": env.data_dir,
                "instanceId": env.instance_id,
                "pid": std::process::id()
            }),
        )
    } else if method == "config.get" {
        match core.config_store().load_raw() {
            Ok(raw) => {
                let val: serde_json::Value =
                    serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                let key = req.params.get("key").and_then(|v| v.as_str()).or_else(|| {
                    req.params
                        .get("args")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.first())
                        .and_then(|v| v.as_str())
                });
                if let Some(k) = key.filter(|s| !s.trim().is_empty()) {
                    match get_config_value(&val, k) {
                        Ok(out) => IpcReply::ok(req.id, out),
                        Err(e) => IpcReply::err(req.id, e),
                    }
                } else {
                    IpcReply::ok(req.id, val)
                }
            }
            Err(e) => IpcReply::err(req.id, e.to_string()),
        }
    } else if method == "config.set" {
        if let (Some(key), Some(val)) = (
            req.params.get("key").and_then(|v| v.as_str()),
            req.params.get("value").cloned(),
        ) {
            match core.set_config_key(key, val, Some(handle), true) {
                Ok(_) => IpcReply::ok(req.id, json!({ "ok": true, "key": key })),
                Err(e) => IpcReply::err(req.id, e),
            }
        } else {
            match core.merge_config_from_cli(&req.params, Some(handle)) {
                Ok(_) => IpcReply::ok(req.id, json!(true)),
                Err(e) => IpcReply::err(req.id, e),
            }
        }
    } else if method == "config.live" {
        match eval_syki_rpc(handle, "window.__sykiRPC.getLiveConfig()") {
            Ok(v) => IpcReply::ok(req.id, v),
            Err(e) => IpcReply::err(req.id, e),
        }
    } else if method == "tab.open" {
        let arg0 = req
            .params
            .get("args")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
            .or_else(|| req.params.get("path").and_then(|v| v.as_str()))
            .unwrap_or("")
            .trim();
        if arg0.is_empty() {
            return IpcReply::err(req.id, "missing path");
        }
        let norm_path = normalize_fs_path(Path::new(arg0));
        match NoteFileStore::read_note(&norm_path) {
            Ok(loaded) => {
                let norm_str = norm_path.to_string_lossy().into_owned();
                let title = norm_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("untitled.md");
                let js_call = format!(
                    "window.__sykiRPC.openTab({{ path: {}, title: {}, content: {}, encoding: {} }})",
                    json!(norm_str),
                    json!(title),
                    json!(loaded.content),
                    json!(loaded.encoding_name)
                );
                match eval_syki_rpc(handle, &js_call) {
                    Ok(v) => IpcReply::ok(req.id, v),
                    Err(e) => IpcReply::err(req.id, e),
                }
            }
            Err(e) => IpcReply::err(req.id, format!("failed to open file: {e}")),
        }
    } else if method.starts_with("buffer.")
        || method.starts_with("tab.")
        || matches!(method, "ui.state" | "ui.set" | "ui.panel")
    {
        let args = req
            .params
            .get("args")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let arg0 = args.first().and_then(|v| v.as_str()).unwrap_or("");
        let arg1 = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
        let js_call = match method {
            "buffer.get" => format!(
                "window.__sykiRPC.getBuffer({})",
                json!(if arg0.is_empty() { None } else { Some(arg0) })
            ),
            "buffer.set" => {
                let text = match resolve_buffer_write_text(env, &req, arg0) {
                    Ok(t) => t,
                    Err(e) => return IpcReply::err(req.id, e),
                };
                format!(
                    "window.__sykiRPC.setBuffer({}, {})",
                    json!(text),
                    json!(if arg1.is_empty() { None } else { Some(arg1) })
                )
            }
            "buffer.append" => {
                let text = match resolve_buffer_write_text(env, &req, arg0) {
                    Ok(t) => t,
                    Err(e) => return IpcReply::err(req.id, e),
                };
                format!(
                    "window.__sykiRPC.appendBuffer({}, {})",
                    json!(text),
                    json!(if arg1.is_empty() { None } else { Some(arg1) })
                )
            }
            "tab.list" => "window.__sykiRPC.getTabs()".to_string(),
            "tab.switch" => format!("window.__sykiRPC.switchTab({})", json!(arg0)),
            "tab.new" => format!("window.__sykiRPC.newTab({}, {})", json!(arg0), json!(arg1)),
            "tab.open" => format!("window.__sykiRPC.openTab({{ path: {} }})", json!(arg0)),
            "tab.close" => {
                let force = args
                    .iter()
                    .any(|v| v.as_str() == Some("--force") || v.as_str() == Some("-f"));
                let tab_id = args
                    .iter()
                    .filter_map(|v| v.as_str())
                    .find(|s| !s.is_empty() && !s.starts_with('-'));
                format!(
                    "window.__sykiRPC.closeTab({}, {{ force: {} }})",
                    json!(tab_id),
                    force
                )
            }
            "tab.pdf" => format!("window.__sykiRPC.printPdf(null, {{}}, {})", json!(arg0)),
            "ui.state" => "window.__sykiRPC.getUiState()".to_string(),
            "ui.set" => {
                let parsed: serde_json::Value =
                    match serde_json::from_str::<serde_json::Value>(arg0) {
                        Ok(v) if v.is_object() => v,
                        Ok(_) => return IpcReply::err(req.id, "ui set requires a JSON object"),
                        Err(e) => {
                            return IpcReply::err(req.id, format!("invalid JSON for ui set: {e}"))
                        }
                    };
                format!("window.__sykiRPC.setUiState({parsed})")
            }
            "ui.panel" => format!("window.__sykiRPC.openPanel({})", json!(arg0)),
            _ => return IpcReply::err(req.id, format!("unsupported ipc method: {method}")),
        };
        match eval_syki_rpc(handle, &js_call) {
            Ok(v) => IpcReply::ok(req.id, v),
            Err(e) => IpcReply::err(req.id, e),
        }
    } else if method == "scrap.search" {
        let query = req
            .params
            .get("args")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let rpc_req = syki_core::rpc::RpcRequest {
            id: req.id.clone(),
            method: "searchScraps".to_string(),
            params: json!([query, 50, ""]),
        };
        let resp = core.dispatch(&rpc_req);
        if resp.ok {
            IpcReply::ok(req.id, resp.result.unwrap_or(json!([])))
        } else {
            IpcReply::err(
                req.id,
                resp.error.unwrap_or_else(|| "searchScraps failed".into()),
            )
        }
    } else if method == "pty.presets" {
        let resp = core.dispatch(&syki_core::rpc::RpcRequest {
            id: req.id.clone(),
            method: "ptyAvailablePresets".to_string(),
            params: json!([]),
        });
        let val = match resp.result {
            Some(serde_json::Value::String(s)) => {
                serde_json::from_str::<serde_json::Value>(&s).unwrap_or_else(|_| json!(s))
            }
            Some(other) => other,
            None => json!([]),
        };
        IpcReply::ok(req.id, val)
    } else if method == "pty.list" {
        let resp = core.dispatch(&syki_core::rpc::RpcRequest {
            id: req.id.clone(),
            method: "ptyList".to_string(),
            params: json!([]),
        });
        IpcReply::ok(req.id, resp.result.unwrap_or(json!([])))
    } else if method == "speech.status" {
        let resp = core.dispatch(&syki_core::rpc::RpcRequest {
            id: req.id.clone(),
            method: "getSpeechStatus".to_string(),
            params: json!(["{}"]),
        });
        IpcReply::ok(req.id, resp.result.unwrap_or(json!({})))
    } else if method == "ocr" || method == "ocr.run" {
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        let img_path = req
            .params
            .get("args")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if img_path.is_empty() {
            return IpcReply::err(req.id, "usage: syki-cli ocr run <image-path>");
        }
        let path_ref = Path::new(img_path);
        if !path_ref.is_file() {
            return IpcReply::err(req.id, format!("image file not found: {img_path}"));
        }
        let bytes = match fs::read(path_ref) {
            Ok(b) => b,
            Err(e) => return IpcReply::err(req.id, format!("failed to read image: {e}")),
        };
        let mime = match path_ref
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref()
        {
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            Some("gif") => "image/gif",
            _ => "image/png",
        };
        let resolved: serde_json::Value = core
            .config_store()
            .load_resolved_json()
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({}));
        let Some(ocr_cfg) = resolve_ocr_llm_config(&resolved) else {
            return IpcReply::err(
                req.id,
                "ocr failed: vision OCR is not configured (set a vision API key, official provider env var, loopback endpoint, or supported local vision model)",
            );
        };
        let b64 = STANDARD.encode(&bytes);
        match syki_win::llm::query_vision_sync_with_data_dir(
            &ocr_cfg.prompt,
            &b64,
            mime,
            &ocr_cfg.cfg,
            Some(&env.data_dir),
        ) {
            Ok(text) => IpcReply::ok(
                req.id,
                json!({ "ok": true, "path": img_path, "text": text }),
            ),
            Err(e) => IpcReply::err(req.id, format!("ocr failed: {e}")),
        }
    } else if method == METHOD_PLUGIN_LIST {
        let roots = syki_win::ext_store::ExtRoots::new(
            syki_win::ext_store::portable_dir_from_exe(),
            env.data_dir.clone(),
            syki_win::ext_store::safe_mode_from_args(),
        );
        let disk_ids: Vec<String> = roots
            .list_plugins()
            .into_iter()
            .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string))
            .collect();
        let _ = eval_syki_plugins(
            handle,
            &format!("window.__sykiPlugins.prune({})", json!(disk_ids)),
        );
        match eval_syki_plugins(handle, "window.__sykiPlugins.list()") {
            Ok(v) => IpcReply::ok(req.id, v),
            Err(e) => IpcReply::err(req.id, e),
        }
    } else if method == METHOD_PLUGIN_STATUS {
        let plugin_id = req.params.get("plugin_id").and_then(|v| v.as_str());
        let js_call = format!("window.__sykiPlugins.status({})", json!(plugin_id));
        match eval_syki_plugins(handle, &js_call) {
            Ok(v) => IpcReply::ok(req.id, v),
            Err(e) => IpcReply::err(req.id, e),
        }
    } else if method == METHOD_PLUGIN_RELOAD {
        let Some(plugin_id) = req
            .params
            .get("plugin_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        else {
            return IpcReply::err(req.id, "missing plugin_id");
        };
        let roots = syki_win::ext_store::ExtRoots::new(
            syki_win::ext_store::portable_dir_from_exe(),
            env.data_dir.clone(),
            syki_win::ext_store::safe_mode_from_args(),
        );
        let Some(resolved) = roots.resolve_plugin_entry(plugin_id) else {
            let _ = eval_syki_plugins(
                handle,
                &format!("window.__sykiPlugins.remove({})", json!(plugin_id)),
            );
            return IpcReply::err(req.id, format!("plugin not found: {plugin_id}"));
        };
        let Some(plugin_dir) = resolved.path.parent() else {
            return IpcReply::err(
                req.id,
                format!("failed to resolve plugin directory: {plugin_id}"),
            );
        };
        let decision = core.evaluate_plugin_reload_policy(plugin_id, plugin_dir);
        if decision.verdict != syki_core::policy::PolicyVerdict::Allow {
            return IpcReply::err(
                req.id,
                format!(
                    "plugin.reload denied by policy ({:?}): {}",
                    decision.verdict, decision.reason
                ),
            );
        }
        let js_call = format!("window.__sykiPlugins.reload({})", json!(plugin_id));
        match eval_syki_plugins(handle, &js_call) {
            Ok(v) => IpcReply::ok(req.id, v),
            Err(e) => IpcReply::err(req.id, e),
        }
    } else if method == METHOD_PLUGIN_RUN {
        let Some(command_id) = req
            .params
            .get("command_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        else {
            return IpcReply::err(req.id, "missing command_id");
        };
        let meta_call = format!("window.__sykiPlugins.getCommandMeta({})", json!(command_id));
        let meta = match eval_syki_plugins(handle, &meta_call) {
            Ok(v) if !v.is_null() => v,
            Ok(_) => return IpcReply::err(req.id, format!("unknown plugin command: {command_id}")),
            Err(e) => return IpcReply::err(req.id, e),
        };
        let plugin_id_resolved = meta
            .get("pluginId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let expose_rpc = meta
            .get("exposeRpc")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let decision =
            core.evaluate_rpc_plugin_run_policy(&plugin_id_resolved, command_id, expose_rpc);
        if decision.verdict != syki_core::policy::PolicyVerdict::Allow {
            return IpcReply::err(
                req.id,
                format!(
                    "plugin.run denied by policy ({:?}): {}",
                    decision.verdict, decision.reason
                ),
            );
        }
        if !req.headless {
            handle.activate_window();
        }
        let args = req.params.get("args").cloned().unwrap_or_else(|| json!({}));
        let js_call = format!("window.__sykiPlugins.run({}, {})", json!(command_id), args);
        match eval_syki_plugins(handle, &js_call) {
            Ok(v) => IpcReply::ok(req.id, v),
            Err(e) => IpcReply::err(req.id, e),
        }
    } else {
        IpcReply::err(req.id, format!("unsupported ipc method: {method}"))
    }
}

fn run_perf_probe() {
    use std::time::Instant;
    use syki_win::host_lifecycle::{
        current_working_set_bytes, trim_working_set_sync, CanvasHostState,
    };

    let mut host = CanvasHostState::new();
    host.suspend();
    host.detach();
    trim_working_set_sync();
    let detached_bytes = current_working_set_bytes();
    let detached_mb = (detached_bytes as f64) / (1024.0 * 1024.0);

    let t0 = Instant::now();
    let _prev = host.wake();
    let wake_ms = t0.elapsed().as_secs_f64() * 1000.0;

    println!(
        "{}",
        json!({
            "detachedRamMb": (detached_mb * 100.0).round() / 100.0,
            "hotkeyWakeMs": (wake_ms * 1000.0).round() / 1000.0,
            "zeroPsRuntime": true
        })
    );
}

struct AsyncCoreInner {
    core: Option<Result<Arc<CoreState>, String>>,
    pending_host_handle: Option<HostHandle>,
}

/// Lazily awaited handle to [`CoreState`] initialized on a background thread so
/// native window and WebView2 creation can overlap with startup disk I/O.
struct AsyncCoreState {
    inner: Mutex<AsyncCoreInner>,
    cvar: Condvar,
}

impl AsyncCoreState {
    fn spawn(env: RuntimeEnv, startup_file: Option<PathBuf>) -> Arc<Self> {
        let core_init_t0 = Instant::now();
        Self::spawn_with(move || {
            let core = CoreState::new(env, startup_file);
            syki_win::webview_host::write_perf_trace_event(
                "launcher_core_state_init_done",
                core_init_t0.elapsed().as_secs_f64() * 1000.0,
            );
            core
        })
    }

    fn spawn_with<F>(init: F) -> Arc<Self>
    where
        F: FnOnce() -> CoreState + Send + 'static,
    {
        let holder = Arc::new(Self {
            inner: Mutex::new(AsyncCoreInner {
                core: None,
                pending_host_handle: None,
            }),
            cvar: Condvar::new(),
        });
        let holder_bg = Arc::clone(&holder);
        std::thread::spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(init))
                .map(Arc::new)
                .map_err(|_| "failed to initialize syki core state".to_string());
            let mut guard = holder_bg.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let (Ok(ref core), Some(handle)) = (&result, guard.pending_host_handle.take()) {
                core.set_host_handle(handle);
            }
            guard.core = Some(result);
            holder_bg.cvar.notify_all();
        });
        holder
    }

    fn get(&self) -> Arc<CoreState> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(ref res) = guard.core {
                return match res {
                    Ok(core) => Arc::clone(core),
                    Err(msg) => {
                        eprintln!("{msg}");
                        std::process::exit(1);
                    }
                };
            }
            guard = self.cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn set_host_handle(&self, handle: HostHandle) {
        let ready_core = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(Ok(ref core)) = guard.core {
                Some(Arc::clone(core))
            } else {
                guard.pending_host_handle = Some(handle.clone());
                None
            }
        };
        if let Some(core) = ready_core {
            core.set_host_handle(handle);
        }
    }
}

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    if raw_args.iter().any(|a| a == "--elevated-pty-helper") {
        let code = syki_win::pty::run_elevated_pty_helper(&raw_args);
        std::process::exit(code);
    }
    if raw_args.get(1).map(String::as_str) == Some("--perf-probe") {
        run_perf_probe();
        return;
    }
    let env = RuntimeEnv::from_env();
    let startup_file = parse_startup_file_arg(&raw_args).map(|p| normalize_fs_path(&p));
    if try_forward_to_running_instance(&env, startup_file.as_deref()) {
        return;
    }

    let launcher_t0 = Instant::now();
    syki_win::webview_host::init_perf_event_instance(&env.instance_id);
    syki_win::webview_host::write_perf_trace_event("launcher_start", 0.0);

    // CoreState initialization reads the trust/session registries and canonicalizes
    // previously opened note directories. Run that disk work asynchronously in the
    // background so window creation and WebView2 initialization start immediately;
    // early RPCs, IPC requests, and dynamic routes transparently await completion.
    let core = AsyncCoreState::spawn(env.clone(), startup_file.clone());

    let user_data_dir = env.webview_user_data_dir();
    if let Err(err) = fs::create_dir_all(&user_data_dir) {
        eprintln!(
            "failed to prepare WebView2 directory {}: {err}",
            user_data_dir.display()
        );
        std::process::exit(1);
    }

    let ext_roots = syki_win::ext_store::ExtRoots::new(
        syki_win::ext_store::portable_dir_from_exe(),
        env.data_dir.clone(),
        syki_win::ext_store::safe_mode_from_args(),
    );
    let image_route = syki_win::assets_store::LocalImageRoute::new(env.data_dir.clone());

    syki_win::webview_host::write_perf_trace_event(
        "launcher_ready_for_webview",
        launcher_t0.elapsed().as_secs_f64() * 1000.0,
    );
    let core_for_rpc = Arc::clone(&core);
    let core_for_events = Arc::clone(&core);
    let core_for_ipc = Arc::clone(&core);
    let core_for_routes = Arc::clone(&core);
    let dyn_handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
        if req.rel_path.starts_with("/__ext/") {
            return ext_roots.resolve_ext_request(
                &req.rel_path,
                &req.method,
                req.if_none_match.as_deref(),
            );
        }
        if req.rel_path.starts_with("/api/print/") {
            let core = core_for_routes.get();
            return core
                .print_preview_store()
                .route_response(&req.rel_path)
                .map(syki_win::assets_store::ResourceResponse::from);
        }
        if req.rel_path.starts_with("/api/image") {
            let core = core_for_routes.get();
            let note_dir = core.active_note_dir();
            return image_route.serve_request(
                &req.rel_path,
                note_dir.as_deref(),
                &req.method,
                req.if_none_match.as_deref(),
            );
        }
        None
    }));
    let ipc_server_slot: Arc<Mutex<IpcServerSlot>> = Arc::new(Mutex::new(IpcServerSlot::default()));
    let ipc_slot_ready = Arc::clone(&ipc_server_slot);
    let ipc_start_join: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> =
        Arc::new(Mutex::new(None));
    let ipc_join_ready = Arc::clone(&ipc_start_join);
    let env_for_ipc = env.clone();

    let config = WebViewHostConfig {
        virtual_origin: VIRTUAL_ORIGIN,
        user_data_dir,
        title: "syki".to_string(),
        debug: cfg!(debug_assertions),
        startup_file,
    };

    if let Err(err) = run_webview_host_with_handle(
        config,
        Arc::new(move |req| core_for_rpc.get().dispatch(req)),
        Some(Arc::new(classify_rpc_lane)),
        Some(dyn_handler),
        Some(Box::new(move |handle| {
            core_for_events.set_host_handle(handle.clone());
            let core_for_detach = Arc::clone(&core_for_events);
            handle.set_on_detach(Arc::new(move || {
                core_for_detach.get().evict_on_detach();
            }));
            let env_start = env_for_ipc.clone();
            let env_cb = env_for_ipc.clone();
            let handle_cb = handle.clone();
            let core_cb = Arc::clone(&core_for_ipc);
            let ipc_slot_bg = Arc::clone(&ipc_slot_ready);
            let join = std::thread::spawn(move || {
                if let Ok(srv) = IpcPipeServer::start(&env_start, move |req| {
                    let core_ready = core_cb.get();
                    handle_ipc_envelope(&env_cb, &handle_cb, &core_ready, req)
                }) {
                    let stop_immediately = ipc_slot_bg
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .install_or_reject(srv);
                    if let Some(mut srv) = stop_immediately {
                        srv.stop();
                    }
                }
            });
            *ipc_join_ready.lock().unwrap_or_else(|e| e.into_inner()) = Some(join);
        })),
    ) {
        eprintln!("syki-gui fatal error: {err}");
        stop_ipc_server_slot(&ipc_server_slot, &ipc_start_join);
        syki_win::ghost::stop_ghost_server();
        syki_win::decision::stop_decision_server();
        syki_win::lite_sidecar::stop_lite_server();
        std::process::exit(1);
    }

    stop_ipc_server_slot(&ipc_server_slot, &ipc_start_join);
    syki_win::ghost::stop_ghost_server();
    syki_win::decision::stop_decision_server();
    syki_win::lite_sidecar::stop_lite_server();
}

struct IpcServerSlot<T = IpcPipeServer> {
    server: Option<T>,
    shutdown: bool,
}

impl<T> Default for IpcServerSlot<T> {
    fn default() -> Self {
        Self {
            server: None,
            shutdown: false,
        }
    }
}

impl<T> IpcServerSlot<T> {
    fn install_or_reject(&mut self, srv: T) -> Option<T> {
        if self.shutdown {
            Some(srv)
        } else {
            self.server = Some(srv);
            None
        }
    }

    fn begin_shutdown(&mut self) -> Option<T> {
        self.shutdown = true;
        self.server.take()
    }
}

fn stop_ipc_server_slot(
    ipc_server_slot: &Mutex<IpcServerSlot>,
    ipc_start_join: &Mutex<Option<std::thread::JoinHandle<()>>>,
) {
    let srv_opt = ipc_server_slot
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .begin_shutdown();
    if let Some(mut srv) = srv_opt {
        srv.stop();
    }
    let join_opt = ipc_start_join
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(join) = join_opt {
        let _ = join.join();
    }
}

fn resolve_ocr_llm_config(
    resolved: &serde_json::Value,
) -> Option<syki_win::llm::ResolvedVisionOcrConfig> {
    syki_win::llm::resolve_vision_ocr_config(resolved, syki_win::llm::VisionOcrConfigMode::Cli)
}

fn parse_startup_file_arg(args: &[String]) -> Option<PathBuf> {
    let mut after_double_dash = false;
    for raw in args.iter().skip(1) {
        let trimmed = raw.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            continue;
        }
        if !after_double_dash {
            if trimmed == "--" {
                after_double_dash = true;
                continue;
            }
            if trimmed.starts_with('-') {
                continue;
            }
        }
        return Some(PathBuf::from(trimmed));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    #[test]
    fn parse_startup_file_arg_skips_flags_and_handles_quotes() {
        let args = vec![
            "syki.exe".to_string(),
            "--safe-mode".to_string(),
            "\"C:\\notes\\hello world.txt\"".to_string(),
        ];
        assert_eq!(
            parse_startup_file_arg(&args),
            Some(PathBuf::from("C:\\notes\\hello world.txt"))
        );
    }

    #[test]
    fn parse_startup_file_arg_allows_dash_prefixed_file_after_double_dash() {
        let args = vec![
            "syki.exe".to_string(),
            "--".to_string(),
            "-note.txt".to_string(),
        ];
        assert_eq!(
            parse_startup_file_arg(&args),
            Some(PathBuf::from("-note.txt"))
        );
    }

    #[test]
    fn resolve_ocr_llm_config_blocks_cross_host_text_api_key_fallback() {
        // Different hosts: vision points to loopback endpoint, text holds OpenAI key.
        let cross_host = json!({
            "vision": {
                "baseUrl": "http://127.0.0.1:1234/v1",
                "model": "llava",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "model": "gpt-4o-mini",
                "apiKey": "sk-openai-secret"
            }
        });
        let resolved = resolve_ocr_llm_config(&cross_host).expect("loopback vision allowed");
        assert_eq!(resolved.cfg.base_url, "http://127.0.0.1:1234/v1");
        assert!(resolved.cfg.api_key.is_empty());

        // Spoofed URL containing text host must not borrow text.apiKey and must be rejected keyless.
        let spoofed = json!({
            "vision": {
                "baseUrl": "https://api.openai.com@evil.example/v1",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        assert!(resolve_ocr_llm_config(&spoofed).is_none());

        // Malformed URLs on both slots must fail closed.
        let malformed = json!({
            "vision": { "baseUrl": "://bad", "apiKey": "" },
            "text": { "baseUrl": "://bad", "apiKey": "sk-secret" }
        });
        assert!(resolve_ocr_llm_config(&malformed).is_none());

        // Different providers with blank baseUrl resolve to different official hosts -> no borrow.
        let diff_providers = json!({
            "vision": { "provider": "anthropic", "baseUrl": "", "apiKey": "" },
            "text": { "provider": "openai", "baseUrl": "", "apiKey": "sk-openai-secret" }
        });
        assert!(syki_win::llm::resolve_vision_ocr_config_with_env(
            &diff_providers,
            syki_win::llm::VisionOcrConfigMode::Cli,
            |_| None
        )
        .is_none());

        // Managed local vision model is allowed keyless and never borrows text.apiKey.
        let local_lite = json!({
            "vision": { "provider": "syki-lite", "baseUrl": "", "model": "syki-lite-v5", "apiKey": "" },
            "text": { "provider": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-openai-secret" }
        });
        let lite_cfg = resolve_ocr_llm_config(&local_lite).expect("syki-lite allowed keyless");
        assert!(lite_cfg.cfg.api_key.is_empty());

        // Unsupported managed local target (syki-decision) is rejected.
        let unsupported_local = json!({
            "vision": { "baseUrl": "syki-decision://local", "model": "syki-decision", "apiKey": "" }
        });
        assert!(resolve_ocr_llm_config(&unsupported_local).is_none());
    }

    #[test]
    fn resolve_ocr_llm_config_allows_same_host_and_inherited_base_url_fallback() {
        // Blank vision.baseUrl inherits text.baseUrl and borrows text.apiKey.
        let inherited = json!({
            "vision": { "baseUrl": "", "model": "gpt-4o", "apiKey": "" },
            "text": {
                "baseUrl": "https://openrouter.ai/api/v1",
                "model": "gpt-4o-mini",
                "apiKey": "sk-openrouter"
            }
        });
        let resolved = resolve_ocr_llm_config(&inherited).expect("inherited text config");
        assert_eq!(resolved.cfg.base_url, "https://openrouter.ai/api/v1");
        assert_eq!(resolved.cfg.api_key, "sk-openrouter");

        // Matching normalized host (case + default port) borrows text.apiKey.
        let same_host = json!({
            "vision": {
                "baseUrl": "https://API.OPENAI.COM:443/v1/",
                "model": "gpt-4o",
                "apiKey": ""
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        assert_eq!(
            resolve_ocr_llm_config(&same_host)
                .expect("same-host config")
                .cfg
                .api_key,
            "sk-openai-secret"
        );

        // Explicit vision.apiKey is always preserved.
        let explicit = json!({
            "vision": {
                "baseUrl": "http://127.0.0.1:1234/v1",
                "apiKey": "local-vision-key"
            },
            "text": {
                "baseUrl": "https://api.openai.com/v1",
                "apiKey": "sk-openai-secret"
            }
        });
        assert_eq!(
            resolve_ocr_llm_config(&explicit)
                .expect("explicit api key config")
                .cfg
                .api_key,
            "local-vision-key"
        );
    }

    #[test]
    fn async_core_state_awaits_background_init_without_blocking_spawn() {
        let dir = std::env::temp_dir().join(format!("syki_async_core_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");

        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let env = RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "async-core-test".to_string(),
        };
        let async_core = AsyncCoreState::spawn_with(move || {
            let _ = release_rx.recv();
            CoreState::new(env, None)
        });

        let waiter_core = Arc::clone(&async_core);
        let (done_tx, done_rx) = std::sync::mpsc::channel::<bool>();
        let waiter = std::thread::spawn(move || {
            let core = waiter_core.get();
            let resp = core.dispatch(&syki_core::rpc::RpcRequest {
                id: "async-1".to_string(),
                method: "getAppVersion".to_string(),
                params: json!({}),
            });
            let _ = done_tx.send(resp.ok);
        });

        // Waiter must stay blocked until CoreState initialization finishes.
        assert!(done_rx
            .recv_timeout(std::time::Duration::from_millis(30))
            .is_err());

        // Release CoreState initialization and verify early caller completes cleanly.
        release_tx.send(()).expect("release init");
        assert!(done_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("waiter should complete"));
        waiter.join().expect("waiter join");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ipc_server_slot_handles_normal_shutdown_and_late_install_race() {
        // Normal order: background install completes before shutdown.
        let mut slot: IpcServerSlot<&'static str> = IpcServerSlot::default();
        assert!(slot.install_or_reject("srv-1").is_none());
        assert_eq!(slot.begin_shutdown(), Some("srv-1"));
        assert_eq!(slot.begin_shutdown(), None);

        // Race order: shutdown begins before background install finishes -> late server is rejected
        // immediately so the worker stops it instead of leaking it in the slot.
        let mut race_slot: IpcServerSlot<&'static str> = IpcServerSlot::default();
        assert_eq!(race_slot.begin_shutdown(), None);
        assert_eq!(race_slot.install_or_reject("srv-late"), Some("srv-late"));
        assert_eq!(race_slot.begin_shutdown(), None);
    }

    #[test]
    fn resolve_scrap_append_and_buffer_write_text_handle_inline_and_payload_files() {
        let dir = std::env::temp_dir().join(format!(
            "syki_gui_payload_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        let env = RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "gui-payload-test".to_string(),
        };
        let session = syki_core::ipc::IpcSession {
            pid: 1,
            pipe_name: "pipe".to_string(),
            token: "tok".to_string(),
        };

        // 1. Inline scrap.append (deduplicated req.content and legacy params.content).
        let mut inline_req = make_auth_envelope(&session, "pipe", "scrap.append", json!({}));
        inline_req.content = "inline scrap".to_string();
        assert_eq!(
            resolve_scrap_append_text(&env, &inline_req).expect("inline scrap"),
            "inline scrap"
        );
        let legacy_req = make_auth_envelope(
            &session,
            "pipe",
            "scrap.append",
            json!({ "content": "legacy scrap" }),
        );
        assert_eq!(
            resolve_scrap_append_text(&env, &legacy_req).expect("legacy scrap"),
            "legacy scrap"
        );

        // 2. Payload file handoff for scrap.append and buffer.set (deletes file after read).
        let p1 = syki_core::ipc::write_ipc_payload_file(&env, "large scrap payload")
            .expect("write scrap payload");
        let mut file_scrap_req = make_auth_envelope(&session, "pipe", "scrap.append", json!({}));
        file_scrap_req.payload_path = p1.to_string_lossy().into_owned();
        assert_eq!(
            resolve_scrap_append_text(&env, &file_scrap_req).expect("file scrap"),
            "large scrap payload"
        );
        assert!(!p1.exists(), "scrap payload file must be deleted");

        let p2 = syki_core::ipc::write_ipc_payload_file(&env, "large buffer payload")
            .expect("write buffer payload");
        let mut file_buf_req =
            make_auth_envelope(&session, "", "buffer.set", json!({ "args": ["", "tab-1"] }));
        file_buf_req.payload_path = p2.to_string_lossy().into_owned();
        assert_eq!(
            resolve_buffer_write_text(&env, &file_buf_req, "").expect("file buffer"),
            "large buffer payload"
        );
        assert!(!p2.exists(), "buffer payload file must be deleted");

        // 3. Reject out-of-directory payload path without deleting the external file.
        let outside = dir.join("outside.txt");
        fs::write(&outside, "secret").expect("write outside");
        let mut bad_req = make_auth_envelope(&session, "", "buffer.append", json!({}));
        bad_req.payload_path = outside.to_string_lossy().into_owned();
        let err = resolve_buffer_write_text(&env, &bad_req, "")
            .expect_err("outside path must be rejected");
        assert!(err.contains("outside"), "unexpected error: {err}");
        assert!(outside.is_file(), "outside file must remain intact");

        let _ = fs::remove_dir_all(&dir);
    }
}
