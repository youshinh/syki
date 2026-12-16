#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Single-window GUI launcher for syki (`syki.exe`) with single-instance Named Pipe IPC (#06).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

use serde_json::json;
use syki_core::ipc::{
    is_pipe_available, load_ipc_session, make_auth_envelope, pipe_name_for, send_ipc_request,
    session_file_path, IpcEnvelope, IpcPipeServer, IpcReply, METHOD_PLUGIN_LIST,
    METHOD_PLUGIN_RELOAD, METHOD_PLUGIN_RUN, METHOD_PLUGIN_STATUS,
};
use syki_core::rpc::{RpcEvent, RpcResponse, RuntimeEnv};
use syki_core::storage::config::{get_config_value, set_config_value};
use syki_core::storage::note::cyrb53_utf16_sig;
use syki_core::storage::{
    normalize_fs_path, ConfigStore, JsonConfigStore, NoteFileStore, ScrapStore,
};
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
        let scrap_dir =
            normalize_fs_path(&JsonConfigStore::new(env.data_dir.join("config.json")).scrap_dir());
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
        let text = if !req.content.is_empty() {
            req.content.clone()
        } else {
            req.params
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        let cfg = JsonConfigStore::new(env.data_dir.join("config.json"));
        let scrap_dir = cfg.scrap_dir();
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
        let store = JsonConfigStore::new(env.data_dir.join("config.json"));
        match store.load_raw() {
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
        static CONFIG_SET_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _cfg_guard = CONFIG_SET_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
        let store = JsonConfigStore::new(env.data_dir.join("config.json"));
        if let (Some(key), Some(val)) = (
            req.params.get("key").and_then(|v| v.as_str()),
            req.params.get("value").cloned(),
        ) {
            let raw = store.load_raw().unwrap_or_else(|_| "{}".to_string());
            let mut obj: serde_json::Value =
                serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
            if let Err(e) = set_config_value(&mut obj, key, val) {
                return IpcReply::err(req.id, e);
            }
            let next = serde_json::to_string_pretty(&obj).unwrap_or_else(|_| "{}".to_string());
            match store.save_raw(&next) {
                Ok(()) => {
                    let resolved_val = store
                        .load_resolved_json()
                        .ok()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                        .unwrap_or(obj);
                    (handle.event_sender)(RpcEvent {
                        topic: "config:changed".to_string(),
                        payload: json!({ "key": key, "config": resolved_val }),
                    });
                    IpcReply::ok(req.id, json!({ "ok": true, "key": key }))
                }
                Err(e) => IpcReply::err(req.id, e.to_string()),
            }
        } else {
            let raw = serde_json::to_string(&req.params).unwrap_or_else(|_| "{}".to_string());
            match store.save_raw(&raw) {
                Ok(()) => {
                    let resolved_val = store
                        .load_resolved_json()
                        .ok()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                        .unwrap_or_else(|| req.params.clone());
                    (handle.event_sender)(RpcEvent {
                        topic: "config:changed".to_string(),
                        payload: json!({ "config": resolved_val }),
                    });
                    IpcReply::ok(req.id, json!(true))
                }
                Err(e) => IpcReply::err(req.id, e.to_string()),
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
            "buffer.set" => format!(
                "window.__sykiRPC.setBuffer({}, {})",
                json!(arg0),
                json!(if arg1.is_empty() { None } else { Some(arg1) })
            ),
            "buffer.append" => format!(
                "window.__sykiRPC.appendBuffer({}, {})",
                json!(arg0),
                json!(if arg1.is_empty() { None } else { Some(arg1) })
            ),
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
        let store = JsonConfigStore::new(env.data_dir.join("config.json"));
        let resolved: serde_json::Value = store
            .load_resolved_json()
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({}));
        let vision_obj = resolved.get("vision").and_then(|v| v.as_object());
        let prompt = vision_obj
            .and_then(|m| m.get("prompt"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(
                "Extract all visible text accurately from this image. Preserve layout as Markdown.",
            );
        let cfg = resolve_ocr_llm_config(&resolved);
        let b64 = STANDARD.encode(&bytes);
        match syki_win::llm::query_vision_sync(prompt, &b64, mime, &cfg) {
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

#[derive(Default)]
struct DeferredCoreInner {
    state: Option<Arc<CoreState>>,
    pending_handle: Option<HostHandle>,
    failed: bool,
}

/// Synchronizes background `CoreState::new` initialization with early RPC, IPC,
/// and core-dependent dynamic route callers without blocking native window or
/// WebView2 environment creation.
struct DeferredCoreState {
    inner: Mutex<DeferredCoreInner>,
    ready: Condvar,
}

impl DeferredCoreState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(DeferredCoreInner::default()),
            ready: Condvar::new(),
        }
    }

    fn finish(&self, core: Arc<CoreState>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = inner.pending_handle.take() {
            core.set_host_handle(handle);
        }
        inner.state = Some(core);
        self.ready.notify_all();
    }

    fn fail(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.state.is_none() {
            inner.failed = true;
            self.ready.notify_all();
        }
    }

    fn set_host_handle(&self, handle: HostHandle) {
        let existing = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(core) = inner.state.as_ref() {
                Some(Arc::clone(core))
            } else {
                inner.pending_handle = Some(handle);
                return;
            }
        };
        if let Some(core) = existing {
            core.set_host_handle(handle);
        }
    }

    fn wait(&self) -> Result<Arc<CoreState>, &'static str> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while inner.state.is_none() && !inner.failed {
            inner = self.ready.wait(inner).unwrap_or_else(|e| e.into_inner());
        }
        inner
            .state
            .as_ref()
            .map(Arc::clone)
            .ok_or("core state initialization failed")
    }
}

struct DeferredCoreInitGuard {
    slot: Arc<DeferredCoreState>,
    completed: bool,
}

impl Drop for DeferredCoreInitGuard {
    fn drop(&mut self) {
        if !self.completed {
            self.slot.fail();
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
    syki_win::webview_host::write_perf_trace_event("launcher_start", 0.0);

    // CoreState initialization reads the trust/session registries and canonicalizes
    // previously opened note directories. Run that disk work asynchronously in parallel
    // with native window creation and WebView2 startup; early RPC/IPC/core-route callers
    // transparently wait on `deferred_core` until initialization completes.
    let deferred_core = Arc::new(DeferredCoreState::new());
    let core_init_slot = Arc::clone(&deferred_core);
    let core_init_env = env.clone();
    let core_init_file = startup_file.clone();
    let core_init_t0 = Instant::now();
    std::thread::spawn(move || {
        let mut guard = DeferredCoreInitGuard {
            slot: Arc::clone(&core_init_slot),
            completed: false,
        };
        let core = Arc::new(CoreState::new(core_init_env, core_init_file));
        core_init_slot.finish(core);
        guard.completed = true;
        syki_win::webview_host::write_perf_trace_event(
            "launcher_core_state_init_done",
            core_init_t0.elapsed().as_secs_f64() * 1000.0,
        );
    });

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
    let core_for_rpc = Arc::clone(&deferred_core);
    let core_for_events = Arc::clone(&deferred_core);
    let core_for_ipc = Arc::clone(&deferred_core);
    let core_for_routes = Arc::clone(&deferred_core);
    let dyn_handler: Arc<DynamicRouteHandler> = Arc::new(Box::new(move |req| {
        let clean = req.rel_path.split('?').next().unwrap_or(&req.rel_path);
        if clean == "/api/print/preview.pdf" {
            core_for_routes
                .wait()
                .ok()
                .and_then(|core| core.print_preview_store().route_response(&req.rel_path))
                .map(syki_win::assets_store::ResourceResponse::from)
        } else if clean == "/api/image" {
            let note_dir = core_for_routes
                .wait()
                .ok()
                .and_then(|core| core.active_note_dir());
            image_route.serve_request(
                &req.rel_path,
                note_dir.as_deref(),
                &req.method,
                req.if_none_match.as_deref(),
            )
        } else {
            ext_roots.resolve_ext_request(&req.rel_path, &req.method, req.if_none_match.as_deref())
        }
    }));
    let ipc_server_slot: Arc<Mutex<Option<IpcPipeServer>>> = Arc::new(Mutex::new(None));
    let ipc_slot_ready = Arc::clone(&ipc_server_slot);
    let env_for_ipc = env.clone();

    let config = WebViewHostConfig {
        virtual_origin: VIRTUAL_ORIGIN,
        user_data_dir,
        title: "syki".to_string(),
        debug: cfg!(debug_assertions),
    };

    if let Err(err) = run_webview_host_with_handle(
        config,
        Arc::new(move |req| match core_for_rpc.wait() {
            Ok(core) => core.dispatch(req),
            Err(msg) => RpcResponse::err(&req.id, msg),
        }),
        Some(Arc::new(classify_rpc_lane)),
        Some(dyn_handler),
        Some(Box::new(move |handle| {
            core_for_events.set_host_handle(handle.clone());
            let env_cb = env_for_ipc.clone();
            let handle_cb = handle.clone();
            let core_cb = Arc::clone(&core_for_ipc);
            if let Ok(srv) = IpcPipeServer::start(&env_for_ipc, move |req| match core_cb.wait() {
                Ok(core) => handle_ipc_envelope(&env_cb, &handle_cb, &core, req),
                Err(msg) => IpcReply::err(req.id, msg),
            }) {
                *ipc_slot_ready.lock().expect("ipc slot mutex") = Some(srv);
            }
        })),
    ) {
        eprintln!("syki-gui fatal error: {err}");
        syki_win::ghost::stop_ghost_server();
        syki_win::decision::stop_decision_server();
        syki_win::lite_sidecar::stop_lite_server();
        std::process::exit(1);
    }

    let srv_opt = ipc_server_slot.lock().expect("ipc slot mutex").take();
    if let Some(mut srv) = srv_opt {
        srv.stop();
    }
    syki_win::ghost::stop_ghost_server();
    syki_win::decision::stop_decision_server();
    syki_win::lite_sidecar::stop_lite_server();
}

fn json_str_field(obj: Option<&serde_json::Map<String, serde_json::Value>>, key: &str) -> String {
    obj.and_then(|m| m.get(key))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string()
}

fn resolve_ocr_llm_config(resolved: &serde_json::Value) -> syki_win::llm::LlmConfig {
    let vision_obj = resolved.get("vision").and_then(|v| v.as_object());
    let text_obj = resolved.get("text").and_then(|v| v.as_object());

    let vision_provider = json_str_field(vision_obj, "provider");
    let vision_base_url = json_str_field(vision_obj, "baseUrl");
    let vision_model = json_str_field(vision_obj, "model");
    let vision_api_key = json_str_field(vision_obj, "apiKey");

    let text_provider = json_str_field(text_obj, "provider");
    let text_base_url = json_str_field(text_obj, "baseUrl");
    let text_model = json_str_field(text_obj, "model");
    let text_api_key = json_str_field(text_obj, "apiKey");

    let text_cfg = syki_win::llm::LlmConfig {
        provider: text_provider.clone(),
        base_url: text_base_url.clone(),
        ..Default::default()
    };

    let mut cfg = syki_win::llm::LlmConfig {
        provider: if !vision_provider.is_empty() {
            vision_provider
        } else {
            text_provider
        },
        base_url: if !vision_base_url.is_empty() {
            vision_base_url
        } else {
            text_base_url
        },
        model: if !vision_model.is_empty() {
            vision_model
        } else {
            text_model
        },
        api_key: vision_api_key,
        system_prompt: String::new(),
        temperature: None,
        max_tokens: None,
        two_stage_json: None,
        json_schema: None,
    };

    if cfg.api_key.is_empty() && !text_api_key.is_empty() {
        let vision_host = syki_win::llm::normalize_api_host(&cfg.resolved_base_url());
        let text_host = syki_win::llm::normalize_api_host(&text_cfg.resolved_base_url());
        if vision_host.is_some() && vision_host == text_host {
            cfg.api_key = text_api_key;
        }
    }

    cfg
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
    use super::{
        parse_startup_file_arg, resolve_ocr_llm_config, CoreState, DeferredCoreInitGuard,
        DeferredCoreState, RuntimeEnv, APP_VERSION,
    };
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::Arc;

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
        // Different hosts: vision points to local/custom endpoint, text holds OpenAI key.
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
        let cfg = resolve_ocr_llm_config(&cross_host);
        assert_eq!(cfg.base_url, "http://127.0.0.1:1234/v1");
        assert!(cfg.api_key.is_empty());

        // Spoofed URL containing text host must not borrow text.apiKey.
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
        assert!(resolve_ocr_llm_config(&spoofed).api_key.is_empty());

        // Malformed URLs on both slots must fail closed.
        let malformed = json!({
            "vision": { "baseUrl": "://bad", "apiKey": "" },
            "text": { "baseUrl": "://bad", "apiKey": "sk-secret" }
        });
        assert!(resolve_ocr_llm_config(&malformed).api_key.is_empty());

        // Different providers with blank baseUrl resolve to different official hosts -> no borrow.
        let diff_providers = json!({
            "vision": { "provider": "anthropic", "baseUrl": "", "apiKey": "" },
            "text": { "provider": "openai", "baseUrl": "", "apiKey": "sk-openai-secret" }
        });
        assert!(resolve_ocr_llm_config(&diff_providers).api_key.is_empty());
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
        let cfg = resolve_ocr_llm_config(&inherited);
        assert_eq!(cfg.base_url, "https://openrouter.ai/api/v1");
        assert_eq!(cfg.api_key, "sk-openrouter");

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
            resolve_ocr_llm_config(&same_host).api_key,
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
            resolve_ocr_llm_config(&explicit).api_key,
            "local-vision-key"
        );
    }

    #[test]
    fn deferred_core_state_unblocks_early_waiters_and_handles_failure() {
        let dir = std::env::temp_dir().join(format!("syki_deferred_core_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let slot = Arc::new(DeferredCoreState::new());
        let waiter_slot = Arc::clone(&slot);
        let waiter = std::thread::spawn(move || {
            let core = waiter_slot.wait().expect("core should become ready");
            let resp = core.dispatch(&syki_core::rpc::RpcRequest {
                id: "init-1".to_string(),
                method: "getAppVersion".to_string(),
                params: json!({}),
            });
            assert!(resp.ok);
            assert_eq!(resp.result, Some(json!(APP_VERSION)));
        });

        let env = RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: "deferred-core-test".to_string(),
        };
        slot.finish(Arc::new(CoreState::new(env, None)));
        waiter.join().expect("waiter should complete cleanly");

        // Init failure unblocks waiters with an error instead of deadlocking.
        let failing_slot = Arc::new(DeferredCoreState::new());
        let fail_waiter_slot = Arc::clone(&failing_slot);
        let fail_waiter = std::thread::spawn(move || fail_waiter_slot.wait().is_err());
        {
            let _guard = DeferredCoreInitGuard {
                slot: Arc::clone(&failing_slot),
                completed: false,
            };
        }
        assert!(fail_waiter.join().expect("fail waiter should join"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
