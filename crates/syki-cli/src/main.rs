//! syki-cli: the lean command-line front-end for syki (#01, #06).
//!
//! Parsing is hand-rolled and the binary pulls in no argument-parsing crate,
//! so a cold start stays well under the 5 ms budget. Only the subcommands
//! listed in [`KEPT_SUBCOMMANDS`] are recognised; everything that was pruned
//! during the 2.0 slim-down is reported as unknown.

use std::io::{IsTerminal, Read};
use std::process::exit;

use serde_json::{json, Value};
use syki_core::ipc::{
    allow_set_foreground_for_pid, build_plugin_rpc_envelope, is_pipe_available, load_ipc_session,
    make_auth_envelope, pipe_name_for, send_ipc_request, session_file_path, IpcEnvelope,
    IpcPayloadFileGuard, IpcReply, IpcSession, IPC_INLINE_PAYLOAD_LIMIT_BYTES, METHOD_PLUGIN_LIST,
    METHOD_PLUGIN_RELOAD, METHOD_PLUGIN_RUN, METHOD_PLUGIN_STATUS,
};
use syki_core::rpc::RuntimeEnv;
use syki_core::storage::{ConfigStore, JsonConfigStore, ScrapStore};
use syki_core::APP_VERSION;

mod plugin_check;

/// The only subcommands retained in the slim 2.0 command surface.
const KEPT_SUBCOMMANDS: &[&str] = &[
    "buffer", "tab", "ui", "pty", "ocr", "speech", "info", "scrap", "config", "plugin",
];

/// Every pruned subcommand, kept for the help text and for regression tests.
const PRUNED_SUBCOMMANDS: &[&str] = &["jev", "slot", "lesson", "pack", "drop", "git"];

/// Outcome of parsing the command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliAction {
    /// Print the package version and exit successfully.
    Version,
    /// Print the top-level usage and exit successfully.
    Help,
    /// Print the usage of one kept subcommand and exit successfully.
    SubcommandHelp(&'static str),
    /// Print the instance report as JSON and exit successfully.
    Info,
    /// Dispatch a kept subcommand with trailing arguments.
    Dispatch(&'static str, Vec<String>),
    /// Kept subcommand invoked with no sub-arguments yet.
    Unimplemented(&'static str),
    /// Token that is not part of the kept command surface.
    Unknown(String),
}

/// Maps raw argv tokens (excluding the program name) to a [`CliAction`].
pub fn parse_cli_action<I, S>(args: I) -> CliAction
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let argv: Vec<String> = args.into_iter().map(Into::into).collect();
    let Some(first) = argv.first().map(String::as_str) else {
        return CliAction::Help;
    };

    if matches!(first, "--version" | "-V") {
        return CliAction::Version;
    }
    if matches!(first, "--help" | "-h") {
        return CliAction::Help;
    }

    if let Some(kept) = KEPT_SUBCOMMANDS.iter().copied().find(|name| *name == first) {
        if second_requests_help(&argv) {
            return CliAction::SubcommandHelp(kept);
        }
        if kept == "info" {
            return CliAction::Info;
        }
        if argv.len() > 1 {
            return CliAction::Dispatch(kept, argv[1..].to_vec());
        }
        return CliAction::Unimplemented(kept);
    }

    // Pruned subcommands (even with `--help`) and any other token.
    CliAction::Unknown(first.to_string())
}

fn second_requests_help(argv: &[String]) -> bool {
    let first = argv.first().map(String::as_str).unwrap_or("");
    if argv.get(1).map(String::as_str) == Some("--help")
        || argv.get(1).map(String::as_str) == Some("-h")
    {
        return true;
    }
    if !matches!(first, "scrap" | "buffer") {
        return argv.iter().skip(1).any(|a| a == "--help" || a == "-h");
    }
    false
}

fn print_top_level_help() {
    println!("syki-cli {} - lean syki front-end", APP_VERSION);
    println!();
    println!("USAGE:");
    println!("    syki-cli [COMMAND] [ARGUMENTS...]");
    println!("    <stdin> | syki-cli");
    println!();
    println!("FLAGS:");
    println!("    -V, --version   Print the package version");
    println!("    -h, --help      Print this usage");
    println!();
    println!("COMMANDS:");
    for name in KEPT_SUBCOMMANDS {
        println!("    {:<8} {}", name, subcommand_summary(name));
    }
    println!();
    println!(
        "PRUNED (no longer available): {}",
        PRUNED_SUBCOMMANDS.join(", ")
    );
}

fn subcommand_summary(name: &str) -> &'static str {
    match name {
        "buffer" => "Inspect and drive text buffers",
        "tab" => "Manage workspace tabs",
        "ui" => "Control the shell window",
        "pty" => "Run and observe pseudo-terminals",
        "ocr" => "Extract text from images",
        "speech" => "Speak and transcribe audio",
        "info" => "Print the instance report as JSON",
        "scrap" => "Append to or inspect daily scraps",
        "config" => "Read or write configuration",
        "plugin" => "Manage and run plugins",
        _ => "General-purpose command",
    }
}

fn subcommand_usage(name: &str) -> &'static str {
    match name {
        "buffer" => "    syki-cli buffer get [tabId]\n    syki-cli buffer set <text|-> [tabId]\n    syki-cli buffer append <text|-> [tabId]",
        "tab" => "    syki-cli tab list\n    syki-cli tab new <title> [content]\n    syki-cli tab open <path>\n    syki-cli tab switch <tabId>\n    syki-cli tab close [tabId] [--force]\n    syki-cli tab pdf <outputPath>",
        "ui" => "    syki-cli ui activate\n    syki-cli ui hide\n    syki-cli ui new-tab\n    syki-cli ui open <path>\n    syki-cli ui state\n    syki-cli ui set <json>\n    syki-cli ui panel <name>",
        "scrap" => "    syki-cli scrap dir\n    syki-cli scrap append <text|->\n    syki-cli scrap search <query>",
        "config" => "    syki-cli config get [key]\n    syki-cli config set <key> <value>",
        "plugin" => "    syki-cli plugin check <path>\n    syki-cli plugin list\n    syki-cli plugin status [plugin_id]\n    syki-cli plugin reload <plugin_id>\n    syki-cli plugin run <command_id> [--args <json>] [--show]",
        "pty" => "    syki-cli pty list\n    syki-cli pty presets",
        "ocr" => "    syki-cli ocr run <image>\n    syki-cli ocr <image>",
        "speech" => "    syki-cli speech status",
        "info" => "    syki-cli info",
        _ => "    syki-cli <SUBCOMMAND> [ARGUMENTS...]",
    }
}

fn print_subcommand_help(name: &str) {
    println!("syki-cli {} {}", APP_VERSION, name);
    println!("    {}", subcommand_summary(name));
    println!();
    println!("USAGE:");
    println!("{}", subcommand_usage(name));
    println!();
    println!("FLAGS:");
    println!("    -h, --help   Print this usage");
}

fn print_info_report() {
    let env = RuntimeEnv::from_env();
    let pipe = pipe_name_for(&env);
    let ipc_active = is_pipe_available(&pipe);
    let report = json!({
        "version": APP_VERSION,
        "dataDir": env.data_dir.to_string_lossy(),
        "instanceId": env.instance_id,
        "pipeName": pipe,
        "ipcActive": ipc_active,
    });
    println!(
        "{}",
        serde_json::to_string_pretty(&report).expect("report serialises")
    );
}

struct PipeInput {
    text: String,
    truncated: bool,
}

fn decode_pipe_bytes(raw: &[u8], limit_bytes: usize) -> Result<PipeInput, String> {
    let truncated = raw.len() > limit_bytes;
    let slice = if truncated { &raw[..limit_bytes] } else { raw };

    let decoded = syki_core::storage::NoteFileStore::decode_prefix_bytes_strict(slice, truncated)
        .map(|(s, _)| s)?;

    let mut text = decoded;
    if truncated {
        let mb = (limit_bytes / (1024 * 1024)).max(1);
        eprintln!("warning: stdin exceeded maxPipeSizeMB ({mb} MB) limit and was truncated");
        text.push_str(&format!(
            "\n\n[truncated: input exceeded maxPipeSizeMB ({mb} MB) limit]"
        ));
    }

    Ok(PipeInput { text, truncated })
}

fn read_capped_stdin(limit_bytes: usize) -> Result<PipeInput, String> {
    let mut buf = Vec::new();
    let mut limited = std::io::stdin().take((limit_bytes + 1) as u64);
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed to read stdin: {e}"))?;
    decode_pipe_bytes(&buf, limit_bytes)
}

fn should_grant_foreground_for_ipc(action: &str, method: &str) -> bool {
    matches!(action, "activate" | "new-tab" | "open")
        || matches!(method, "ui.activate" | "ui.new_tab" | "ui.open")
}

fn send_ipc_with_foreground_grant<T>(
    action: &str,
    method: &str,
    pid: u32,
    on_grant_foreground: impl FnOnce(u32),
    on_send: impl FnOnce() -> T,
) -> T {
    if should_grant_foreground_for_ipc(action, method) {
        on_grant_foreground(pid);
    }
    on_send()
}

fn try_send_ipc(
    env: &RuntimeEnv,
    action: &str,
    method: &str,
    params: Value,
    content: String,
    path: String,
) -> Result<Value, String> {
    let pipe = pipe_name_for(env);
    let session = load_ipc_session(&session_file_path(env))
        .map_err(|_| format!("syki GUI instance is not running on {pipe}"))?;
    let mut req = make_auth_envelope(&session, action, method, params);
    req.content = content;
    req.path = path;
    let reply = send_ipc_with_foreground_grant(
        action,
        method,
        session.pid,
        allow_set_foreground_for_pid,
        || send_ipc_request(&session.pipe_name, &req),
    )?;
    if reply.ok {
        Ok(reply.result.unwrap_or(Value::Null))
    } else {
        Err(reply.error.unwrap_or_else(|| "ipc error".to_string()))
    }
}

fn is_pipe_unreachable_error(err: &str) -> bool {
    err.starts_with("failed to connect to pipe")
        || err.starts_with("failed to connect to socket")
        || err.starts_with("pipe unavailable:")
        || err.starts_with("failed to stat unix socket")
}

fn build_scrap_append_envelope(
    session: &IpcSession,
    text: &str,
    payload_path: Option<&str>,
) -> IpcEnvelope {
    let mut req = make_auth_envelope(session, "pipe", "scrap.append", json!({}));
    if let Some(path) = payload_path {
        req.payload_path = path.to_string();
    } else {
        req.content = text.to_string();
    }
    req
}

fn build_buffer_write_envelope(
    session: &IpcSession,
    method: &str,
    mut args: Vec<String>,
    payload_path: Option<&str>,
) -> IpcEnvelope {
    if payload_path.is_some() {
        if let Some(first) = args.first_mut() {
            first.clear();
        }
    }
    let mut req = make_auth_envelope(session, "", method, json!({ "args": args }));
    if let Some(path) = payload_path {
        req.payload_path = path.to_string();
    }
    req
}

fn append_scrap_and_notify_with(
    env: &RuntimeEnv,
    text: &str,
    cached_store: Option<&JsonConfigStore>,
    pipe_available: impl Fn(&str) -> bool,
    send_req: impl Fn(&str, &IpcEnvelope) -> Result<IpcReply, String>,
) -> Result<String, String> {
    let active_session = load_ipc_session(&session_file_path(env))
        .ok()
        .filter(|session| pipe_available(&session.pipe_name));

    if let Some(session) = active_session {
        let payload_guard = if text.len() > IPC_INLINE_PAYLOAD_LIMIT_BYTES {
            Some(IpcPayloadFileGuard::write(env, text)?)
        } else {
            None
        };
        let payload_path = payload_guard.as_ref().map(IpcPayloadFileGuard::path_string);
        let req = build_scrap_append_envelope(&session, text, payload_path.as_deref());
        let send_res = send_req(&session.pipe_name, &req);
        drop(payload_guard);

        match send_res {
            Ok(reply) => {
                if reply.ok {
                    let res = reply.result.unwrap_or(Value::Null);
                    if let Some(p) = res.get("path").and_then(|v| v.as_str()) {
                        return Ok(p.to_string());
                    }
                    return Err("gui scrap.append reply missing path".to_string());
                }
                return Err(reply.error.unwrap_or_else(|| "ipc error".to_string()));
            }
            Err(err) => {
                if !(is_pipe_unreachable_error(&err) && !pipe_available(&session.pipe_name)) {
                    return Err(err);
                }
            }
        }
    }

    let scrap_dir = if let Some(cfg) = cached_store {
        cfg.scrap_dir()
    } else {
        JsonConfigStore::new(env.data_dir.join("config.json")).scrap_dir()
    };
    let path = ScrapStore::append_formatted(&scrap_dir, text, "").map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn append_scrap_and_notify(
    env: &RuntimeEnv,
    text: &str,
    cached_store: Option<&JsonConfigStore>,
) -> Result<String, String> {
    append_scrap_and_notify_with(env, text, cached_store, is_pipe_available, send_ipc_request)
}

fn build_plugin_cli_envelope(auth: &str, args: &[String]) -> Result<IpcEnvelope, String> {
    let usage = "usage: syki-cli plugin <list | status [plugin_id] | reload <plugin_id> | run <command_id> [--args <json>] [--show]>";
    match args.first().map(String::as_str) {
        Some("list") => {
            if args.len() > 1 {
                return Err("usage: syki-cli plugin list".to_string());
            }
            Ok(build_plugin_rpc_envelope(
                auth,
                METHOD_PLUGIN_LIST,
                json!({}),
                true,
            ))
        }
        Some("status") => match args.len() {
            1 => Ok(build_plugin_rpc_envelope(
                auth,
                METHOD_PLUGIN_STATUS,
                json!({}),
                true,
            )),
            2 => Ok(build_plugin_rpc_envelope(
                auth,
                METHOD_PLUGIN_STATUS,
                json!({ "plugin_id": args[1] }),
                true,
            )),
            _ => Err("usage: syki-cli plugin status [plugin_id]".to_string()),
        },
        Some("reload") => {
            if args.len() != 2 {
                return Err("usage: syki-cli plugin reload <plugin_id>".to_string());
            }
            Ok(build_plugin_rpc_envelope(
                auth,
                METHOD_PLUGIN_RELOAD,
                json!({ "plugin_id": args[1] }),
                true,
            ))
        }
        Some("run") => {
            let Some(command_id) = args.get(1) else {
                return Err(
                    "usage: syki-cli plugin run <command_id> [--args <json>] [--show]".to_string(),
                );
            };
            if command_id.starts_with('-') {
                return Err(
                    "usage: syki-cli plugin run <command_id> [--args <json>] [--show]".to_string(),
                );
            }
            let mut parsed_args = json!({});
            let mut headless = true;
            let mut i = 2;
            while i < args.len() {
                let token = args[i].as_str();
                if token == "--show" {
                    headless = false;
                    i += 1;
                } else if token == "--args" {
                    let raw = args
                        .get(i + 1)
                        .ok_or_else(|| "missing JSON value for --args".to_string())?;
                    parsed_args = serde_json::from_str::<Value>(raw)
                        .map_err(|e| format!("invalid JSON for --args: {e}"))?;
                    i += 2;
                } else if let Some(raw) = token.strip_prefix("--args=") {
                    parsed_args = serde_json::from_str::<Value>(raw)
                        .map_err(|e| format!("invalid JSON for --args: {e}"))?;
                    i += 1;
                } else {
                    return Err(format!("unknown argument for `plugin run`: {token}"));
                }
            }
            Ok(build_plugin_rpc_envelope(
                auth,
                METHOD_PLUGIN_RUN,
                json!({ "command_id": command_id, "args": parsed_args }),
                headless,
            ))
        }
        _ => Err(usage.to_string()),
    }
}

fn try_send_plugin_ipc(env: &RuntimeEnv, args: &[String]) -> Result<Value, String> {
    // Validate CLI arguments and JSON payload before touching the Named Pipe.
    let mut req = build_plugin_cli_envelope("", args)?;
    let pipe = pipe_name_for(env);
    let session = load_ipc_session(&session_file_path(env))
        .map_err(|_| format!("syki GUI instance is not running on {pipe}"))?;
    req.auth = session.token;
    if !req.headless {
        allow_set_foreground_for_pid(session.pid);
    }
    let reply = send_ipc_request(&session.pipe_name, &req)?;
    if reply.ok {
        Ok(reply.result.unwrap_or(Value::Null))
    } else {
        Err(reply.error.unwrap_or_else(|| "ipc error".to_string()))
    }
}

fn send_buffer_write_with(
    env: &RuntimeEnv,
    method: &str,
    rest: Vec<String>,
    pipe_available: impl Fn(&str) -> bool,
    send_req: impl Fn(&str, &IpcEnvelope) -> Result<IpcReply, String>,
) -> Result<Value, String> {
    let pipe = pipe_name_for(env);
    let session = load_ipc_session(&session_file_path(env))
        .map_err(|_| format!("syki GUI instance is not running on {pipe}"))?;
    if !pipe_available(&session.pipe_name) {
        return Err(format!("syki GUI instance is not running on {pipe}"));
    }
    let payload_guard = if rest
        .first()
        .map(|s| s.len() > IPC_INLINE_PAYLOAD_LIMIT_BYTES)
        .unwrap_or(false)
    {
        Some(IpcPayloadFileGuard::write(env, &rest[0])?)
    } else {
        None
    };
    let payload_path = payload_guard.as_ref().map(IpcPayloadFileGuard::path_string);
    let req = build_buffer_write_envelope(&session, method, rest, payload_path.as_deref());
    let send_res = send_req(&session.pipe_name, &req);
    drop(payload_guard);
    let reply = send_res?;
    if reply.ok {
        Ok(reply.result.unwrap_or(Value::Null))
    } else {
        Err(reply.error.unwrap_or_else(|| "ipc error".to_string()))
    }
}

fn run_buffer_write(
    env: &RuntimeEnv,
    args: &[String],
    subcmd: &str,
    method: &str,
) -> Result<(), String> {
    let mut rest: Vec<String> = args.iter().skip(1).cloned().collect();
    if rest.is_empty() {
        return Err(format!("usage: syki-cli buffer {subcmd} <text|-> [tabId]"));
    }
    if rest.first().map(String::as_str) == Some("-") {
        let limit = JsonConfigStore::new(env.data_dir.join("config.json")).max_pipe_size_bytes();
        let input = read_capped_stdin(limit)?;
        if input.text.trim().is_empty() {
            return Err("empty stdin input; buffer was not modified".to_string());
        }
        rest[0] = input.text;
    }
    let res = send_buffer_write_with(env, method, rest, is_pipe_available, send_ipc_request)?;
    println!("{res}");
    Ok(())
}

fn dispatch_subcommand(cmd: &str, args: &[String]) -> Result<(), String> {
    let env = RuntimeEnv::from_env();
    match cmd {
        "config" => match args.first().map(String::as_str) {
            Some("get") => {
                let store = JsonConfigStore::new(env.data_dir.join("config.json"));
                let raw = store.load_raw().map_err(|e| e.to_string())?;
                let val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                if let Some(key) = args.get(1) {
                    let out = syki_core::storage::config::get_config_value(&val, key)?;
                    println!("{}", serde_json::to_string_pretty(&out).unwrap());
                } else {
                    println!("{}", serde_json::to_string_pretty(&val).unwrap());
                }
                Ok(())
            }
            Some("set") => {
                let key = args
                    .get(1)
                    .ok_or("usage: syki-cli config set <key> <value>")?;
                let raw_val = args
                    .get(2)
                    .ok_or("usage: syki-cli config set <key> <value>")?;
                let parsed_val = serde_json::from_str::<Value>(raw_val)
                    .unwrap_or_else(|_| Value::String(raw_val.clone()));
                // Validate against schema before IPC or disk I/O.
                syki_core::storage::config::validate_config_value(key, &parsed_val)?;
                // Prefer routing through the running GUI instance so WebView2 receives live `config:changed`.
                if let Ok(res) = try_send_ipc(
                    &env,
                    "",
                    "config.set",
                    json!({ "key": key, "value": parsed_val }),
                    String::new(),
                    String::new(),
                ) {
                    println!(
                        "{}",
                        serde_json::to_string(&res).unwrap_or_else(|_| res.to_string())
                    );
                    return Ok(());
                }
                let store = JsonConfigStore::new(env.data_dir.join("config.json"));
                store.update_key(key, parsed_val)?;
                println!("{}", json!({ "ok": true, "key": key }));
                Ok(())
            }
            _ => Err("usage: syki-cli config <get [key] | set <key> <value>>".to_string()),
        },
        "scrap" => match args.first().map(String::as_str) {
            Some("dir") => {
                let cfg = JsonConfigStore::new(env.data_dir.join("config.json"));
                let dir = cfg.scrap_dir();
                println!("{}", ScrapStore::resolve_scrap_dir(&dir).to_string_lossy());
                Ok(())
            }
            Some("append") => {
                if args.len() == 1 && std::io::stdin().is_terminal() {
                    return Err("usage: syki-cli scrap append <text|->".to_string());
                }
                let mut cached_store: Option<JsonConfigStore> = None;
                let (text, truncated) = if args.get(1).map(String::as_str) == Some("-")
                    || args.len() == 1
                {
                    let store = JsonConfigStore::new(env.data_dir.join("config.json"));
                    let limit = store.max_pipe_size_bytes();
                    cached_store = Some(store);
                    let input = read_capped_stdin(limit)?;
                    (input.text, input.truncated)
                } else {
                    (args[1..].join(" "), false)
                };
                if text.trim().is_empty() {
                    println!("{}", json!({ "ok": true, "skipped": true, "reason": "empty input" }));
                    return Ok(());
                }
                let saved = append_scrap_and_notify(&env, &text, cached_store.as_ref())?;
                println!("{}", json!({ "ok": true, "path": saved, "truncated": truncated }));
                Ok(())
            }
            Some("search") => {
                let query = args.get(1).ok_or("usage: syki-cli scrap search <query>")?;
                let res = try_send_ipc(&env, "", "scrap.search", json!({ "args": [query] }), String::new(), String::new())?;
                println!("{}", serde_json::to_string_pretty(&res).unwrap_or_else(|_| res.to_string()));
                Ok(())
            }
            _ => Err("usage: syki-cli scrap <dir | append <text|-> | search <query>>".to_string()),
        },
        "ui" => match args.first().map(String::as_str) {
            Some("activate") => {
                let res = try_send_ipc(&env, "activate", "ui.activate", json!({}), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            Some("hide") => {
                let res = try_send_ipc(&env, "hide", "ui.hide", json!({}), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            Some("new-tab") => {
                let res = try_send_ipc(&env, "new-tab", "ui.new_tab", json!({}), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            Some("open") => {
                let p = args.get(1).ok_or("usage: syki-cli ui open <path>")?;
                let abs = syki_core::storage::normalize_fs_path(std::path::Path::new(p));
                let res = try_send_ipc(
                    &env,
                    "open",
                    "ui.open",
                    json!({ "path": abs.to_string_lossy() }),
                    String::new(),
                    abs.to_string_lossy().into_owned(),
                )?;
                println!("{res}");
                Ok(())
            }
            Some("state") => {
                let res = try_send_ipc(&env, "", "ui.state", json!({ "args": [] }), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            Some("set") => {
                let rest: Vec<String> = args.iter().skip(1).cloned().collect();
                let res = try_send_ipc(&env, "", "ui.set", json!({ "args": rest }), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            Some("panel") => {
                let rest: Vec<String> = args.iter().skip(1).cloned().collect();
                let res = try_send_ipc(&env, "", "ui.panel", json!({ "args": rest }), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            _ => Err("usage: syki-cli ui <activate | hide | new-tab | open <path> | state | set <json> | panel <name>>".to_string()),
        },
        "plugin" => {
            if args.first().map(String::as_str) == Some("check") {
                if args.len() != 2 {
                    return Err("usage: syki-cli plugin check <path>".to_string());
                }
                let report = plugin_check::check_plugin_file(std::path::Path::new(&args[1]));
                println!(
                    "{}",
                    serde_json::to_string_pretty(&report.to_json())
                        .expect("check report serialises")
                );
                if !report.ok {
                    exit(1);
                }
                return Ok(());
            }
            let res = try_send_plugin_ipc(&env, args)?;
            println!("{res}");
            Ok(())
        }
        "buffer" => match args.first().map(String::as_str) {
            Some("get") => {
                let rest: Vec<String> = args.iter().skip(1).cloned().collect();
                let res = try_send_ipc(&env, "", "buffer.get", json!({ "args": rest }), String::new(), String::new())?;
                println!("{res}");
                Ok(())
            }
            Some("set") => run_buffer_write(&env, args, "set", "buffer.set"),
            Some("append") => run_buffer_write(&env, args, "append", "buffer.append"),
            _ => Err("usage: syki-cli buffer <get [tabId] | set <text> [tabId] | append <text|-> [tabId]>".to_string()),
        },
        "ocr" => {
            let img_arg = if args.first().map(String::as_str) == Some("run") {
                args.get(1)
            } else {
                args.first()
            };
            let p = img_arg.ok_or("usage: syki-cli ocr run <image>")?;
            let norm = syki_core::storage::normalize_fs_path(std::path::Path::new(p));
            let res = try_send_ipc(
                &env,
                "",
                "ocr.run",
                json!({ "args": [norm.to_string_lossy()] }),
                String::new(),
                String::new(),
            )?;
            println!("{res}");
            Ok(())
        }
        other => {
            let sub = args.first().map(String::as_str).unwrap_or("");
            let method = if sub.is_empty() {
                other.to_string()
            } else {
                format!("{other}.{sub}")
            };
            let rest: Vec<String> = args.iter().skip(1).cloned().collect();
            if other == "tab" && sub == "pdf" {
                let out_path = rest.first().map(String::as_str).unwrap_or("").trim();
                if out_path.is_empty() || out_path.starts_with('-') {
                    return Err("usage: syki-cli tab pdf <outputPath> (output path cannot start with '-')".to_string());
                }
            }
            let res = try_send_ipc(&env, "", &method, json!({ "args": rest }), String::new(), String::new())?;
            println!("{res}");
            Ok(())
        }
    }
}

fn report_failure(message: &str) -> ! {
    eprint!("error: {}", message);
    eprintln!(" (run `syki-cli --help` for the command surface)");
    exit(2);
}

fn is_cli_bench_timing_enabled<F>(lookup: F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    matches!(
        lookup("SYKI_CLI_BENCH_TIMING").as_deref().map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

fn format_cli_startup_timing(elapsed_ms: f64) -> String {
    format!("SYKI_CLI_STARTUP_MS={elapsed_ms:.4}")
}

fn maybe_report_cli_startup_timing(startup_t0: std::time::Instant) {
    if is_cli_bench_timing_enabled(|k| std::env::var(k).ok()) {
        let elapsed_ms = startup_t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!("{}", format_cli_startup_timing(elapsed_ms));
    }
}

fn main() {
    let startup_t0 = std::time::Instant::now();
    if let Some(first) = std::env::args().nth(1) {
        if matches!(first.as_str(), "--version" | "-V") {
            println!("syki-cli {}", APP_VERSION);
            maybe_report_cli_startup_timing(startup_t0);
            return;
        }
        if matches!(first.as_str(), "--help" | "-h") {
            print_top_level_help();
            return;
        }
    }

    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if raw_args.is_empty() && !std::io::stdin().is_terminal() {
        let env = RuntimeEnv::from_env();
        let store = JsonConfigStore::new(env.data_dir.join("config.json"));
        let limit = store.max_pipe_size_bytes();
        match read_capped_stdin(limit).and_then(|input| {
            if input.text.trim().is_empty() {
                return Ok((String::new(), false, true));
            }
            append_scrap_and_notify(&env, &input.text, Some(&store))
                .map(|path| (path, input.truncated, false))
        }) {
            Ok((_path, _truncated, true)) => {
                println!(
                    "{}",
                    json!({ "ok": true, "skipped": true, "reason": "empty input" })
                );
                exit(0);
            }
            Ok((path, truncated, false)) => {
                println!(
                    "{}",
                    json!({ "ok": true, "path": path, "truncated": truncated })
                );
                exit(0);
            }
            Err(e) => report_failure(&e),
        }
    }

    let action = parse_cli_action(raw_args);
    match action {
        CliAction::Version => {
            println!("syki-cli {}", APP_VERSION);
            maybe_report_cli_startup_timing(startup_t0);
            exit(0);
        }
        CliAction::Help => {
            print_top_level_help();
            exit(0);
        }
        CliAction::SubcommandHelp(name) => {
            print_subcommand_help(name);
            exit(0);
        }
        CliAction::Info => {
            print_info_report();
            exit(0);
        }
        CliAction::Dispatch(cmd, args) => {
            if let Err(err) = dispatch_subcommand(cmd, &args) {
                report_failure(&err);
            }
            exit(0);
        }
        CliAction::Unimplemented(name) => report_failure(&format!(
            "`{}` requires a subcommand or is not implemented yet",
            name
        )),
        CliAction::Unknown(token) => report_failure(&format!("`{}` is not a syki command", token)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(tokens: &[&str]) -> Vec<String> {
        tokens.iter().map(|t| (*t).to_string()).collect()
    }

    #[test]
    fn empty_arguments_show_top_level_help() {
        assert_eq!(parse_cli_action(argv(&[])), CliAction::Help);
    }

    #[test]
    fn version_and_help_flags_are_recognised() {
        assert_eq!(parse_cli_action(argv(&["--version"])), CliAction::Version);
        assert_eq!(parse_cli_action(argv(&["-V"])), CliAction::Version);
        assert_eq!(parse_cli_action(argv(&["--help"])), CliAction::Help);
        assert_eq!(parse_cli_action(argv(&["-h"])), CliAction::Help);
    }

    #[test]
    fn every_kept_subcommand_accepts_help() {
        for name in KEPT_SUBCOMMANDS {
            assert_eq!(
                parse_cli_action(argv(&[name, "--help"])),
                CliAction::SubcommandHelp(name),
                "`{}` should accept --help",
                name
            );
            assert_eq!(
                parse_cli_action(argv(&[name, "-h"])),
                CliAction::SubcommandHelp(name),
                "`{}` should accept -h",
                name
            );
        }
    }

    #[test]
    fn kept_subcommands_without_arguments_resolve_expected_actions() {
        assert_eq!(parse_cli_action(argv(&["info"])), CliAction::Info);
        assert_eq!(parse_cli_action(argv(&["info", "--json"])), CliAction::Info);
        for name in [
            "buffer", "tab", "ui", "pty", "ocr", "speech", "scrap", "config", "plugin",
        ] {
            assert_eq!(
                parse_cli_action(argv(&[name])),
                CliAction::Unimplemented(name),
                "`{}` should be reported as unimplemented",
                name
            );
        }
    }

    #[test]
    fn kept_subcommands_with_arguments_dispatch() {
        assert_eq!(
            parse_cli_action(argv(&["config", "get"])),
            CliAction::Dispatch("config", argv(&["get"]))
        );
        assert_eq!(
            parse_cli_action(argv(&["scrap", "append", "hello"])),
            CliAction::Dispatch("scrap", argv(&["append", "hello"]))
        );
        assert_eq!(
            parse_cli_action(argv(&["ui", "activate"])),
            CliAction::Dispatch("ui", argv(&["activate"]))
        );
        assert_eq!(
            parse_cli_action(argv(&["plugin", "list"])),
            CliAction::Dispatch("plugin", argv(&["list"]))
        );
    }

    #[test]
    fn plugin_cli_builds_expected_envelopes() {
        let list_env = build_plugin_cli_envelope("tok", &argv(&["list"])).expect("plugin list");
        assert_eq!(list_env.auth, "tok");
        assert_eq!(list_env.method, METHOD_PLUGIN_LIST);
        assert_eq!(list_env.params, json!({}));
        assert!(list_env.headless);

        let status_all =
            build_plugin_cli_envelope("tok", &argv(&["status"])).expect("plugin status");
        assert_eq!(status_all.method, METHOD_PLUGIN_STATUS);
        assert_eq!(status_all.params, json!({}));
        assert!(status_all.headless);

        let status_one = build_plugin_cli_envelope("tok", &argv(&["status", "my.plugin"]))
            .expect("plugin status id");
        assert_eq!(status_one.method, METHOD_PLUGIN_STATUS);
        assert_eq!(status_one.params, json!({ "plugin_id": "my.plugin" }));
        assert!(status_one.headless);

        let reload_env = build_plugin_cli_envelope("tok", &argv(&["reload", "my.plugin"]))
            .expect("plugin reload");
        assert_eq!(reload_env.method, METHOD_PLUGIN_RELOAD);
        assert_eq!(reload_env.params, json!({ "plugin_id": "my.plugin" }));
        assert!(reload_env.headless);

        let run_default = build_plugin_cli_envelope("tok", &argv(&["run", "demo.echo"]))
            .expect("plugin run default");
        assert_eq!(run_default.method, METHOD_PLUGIN_RUN);
        assert_eq!(
            run_default.params,
            json!({ "command_id": "demo.echo", "args": {} })
        );
        assert!(run_default.headless);

        let run_with_args_and_show = build_plugin_cli_envelope(
            "tok",
            &argv(&["run", "demo.echo", "--args", r#"{"text":"hi"}"#, "--show"]),
        )
        .expect("plugin run --args --show");
        assert_eq!(run_with_args_and_show.method, METHOD_PLUGIN_RUN);
        assert_eq!(
            run_with_args_and_show.params,
            json!({ "command_id": "demo.echo", "args": { "text": "hi" } })
        );
        assert!(!run_with_args_and_show.headless);

        let run_eq_args =
            build_plugin_cli_envelope("tok", &argv(&["run", "demo.echo", "--args=[1,2]"]))
                .expect("plugin run --args=");
        assert_eq!(
            run_eq_args.params,
            json!({ "command_id": "demo.echo", "args": [1, 2] })
        );
        assert!(run_eq_args.headless);
    }

    #[test]
    fn plugin_cli_rejects_invalid_json_and_missing_args() {
        let bad_json =
            build_plugin_cli_envelope("tok", &argv(&["run", "demo.echo", "--args", "{not-json"]))
                .expect_err("invalid json should error");
        assert!(bad_json.contains("invalid JSON for --args"));

        let missing_json = build_plugin_cli_envelope("tok", &argv(&["run", "demo.echo", "--args"]))
            .expect_err("missing json value should error");
        assert!(missing_json.contains("missing JSON value"));

        assert!(build_plugin_cli_envelope("tok", &argv(&["reload"])).is_err());
        assert!(build_plugin_cli_envelope("tok", &argv(&["run"])).is_err());
        assert!(build_plugin_cli_envelope("tok", &argv(&["unknown"])).is_err());
    }

    #[test]
    fn pruned_subcommands_are_rejected_even_with_help() {
        for name in PRUNED_SUBCOMMANDS {
            let expected = CliAction::Unknown((*name).to_string());
            assert_eq!(parse_cli_action(argv(&[name])), expected.clone());
            assert_eq!(
                parse_cli_action(argv(&[name, "--help"])),
                expected,
                "`{}` must not resurrect its help text",
                name
            );
        }
    }

    #[test]
    fn unrelated_tokens_are_unknown() {
        assert_eq!(
            parse_cli_action(argv(&["launch"])),
            CliAction::Unknown("launch".to_string())
        );
        assert_eq!(
            parse_cli_action(argv(&["--bogus", "--help"])),
            CliAction::Unknown("--bogus".to_string())
        );
    }

    #[test]
    fn decode_pipe_bytes_handles_bom_cp932_utf16_and_truncation() {
        // UTF-8 BOM stripped
        let utf8_bom = [b"\xEF\xBB\xBF".as_slice(), "hello".as_bytes()].concat();
        let res = decode_pipe_bytes(&utf8_bom, 1024).unwrap();
        assert_eq!(res.text, "hello");
        assert!(!res.truncated);

        // Shift_JIS (CP932) for "日本語テスト"
        let sjis: &[u8] = &[
            0x93, 0xFA, 0x96, 0x7B, 0x8C, 0xEA, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67,
        ];
        let res = decode_pipe_bytes(sjis, 1024).unwrap();
        assert_eq!(res.text, "日本語テスト");
        assert!(!res.truncated);

        // Invalid binary rejected
        assert!(decode_pipe_bytes(&[0x80, 0xFE, 0xFF, 0xFF], 1024).is_err());

        // Oversized multi-byte UTF-8 truncated cleanly without splitting char
        let s = "あ".repeat(10); // 30 bytes
        let res = decode_pipe_bytes(s.as_bytes(), 10).unwrap();
        assert!(res.truncated);
        assert!(res.text.starts_with("あああ"));
        assert!(res
            .text
            .contains("[truncated: input exceeded maxPipeSizeMB"));

        // Truncated UTF-8 with BOM (including a split multi-byte character)
        let utf8_bom_long = [b"\xEF\xBB\xBF".as_slice(), "あいうえお".as_bytes()].concat();
        // 3-byte BOM + "あ"(3) + "い"(3) + first byte of "う"(1) = 10 bytes
        let res = decode_pipe_bytes(&utf8_bom_long, 10).unwrap();
        assert!(res.truncated);
        assert!(!res.text.starts_with('\u{FEFF}'));
        assert!(res.text.starts_with("あい\n\n[truncated:"));

        // Truncated BOM-less UTF-16LE at even and odd byte caps
        let mut bomless_utf16le = Vec::new();
        for u in "hello world".encode_utf16() {
            bomless_utf16le.extend_from_slice(&u.to_le_bytes());
        }
        let res_even = decode_pipe_bytes(&bomless_utf16le, 10).unwrap();
        assert!(res_even.truncated);
        assert!(!res_even.text.contains('\0'));
        assert!(res_even.text.starts_with("hello\n\n[truncated:"));

        let res_odd = decode_pipe_bytes(&bomless_utf16le, 11).unwrap();
        assert!(res_odd.truncated);
        assert!(!res_odd.text.contains('\0'));
        assert!(res_odd.text.starts_with("hello\n\n[truncated:"));

        // Truncated UTF-16LE with BOM (odd byte cap and split surrogate pair)
        let mut utf16le_bom = vec![0xFF, 0xFE];
        for u in "hello😀world".encode_utf16() {
            utf16le_bom.extend_from_slice(&u.to_le_bytes());
        }
        // BOM (2) + "hel" (6) + 1 stray byte = 9 bytes
        let res_le_odd = decode_pipe_bytes(&utf16le_bom, 9).unwrap();
        assert!(res_le_odd.truncated);
        assert!(res_le_odd.text.starts_with("hel\n\n[truncated:"));
        // BOM (2) + "hello" (10) + high surrogate (2) = 14 bytes
        let res_le_surrogate = decode_pipe_bytes(&utf16le_bom, 14).unwrap();
        assert!(res_le_surrogate.truncated);
        assert!(res_le_surrogate.text.starts_with("hello\n\n[truncated:"));

        // Truncated UTF-16BE with BOM (odd byte cap and split surrogate pair)
        let mut utf16be_bom = vec![0xFE, 0xFF];
        for u in "hello😀world".encode_utf16() {
            utf16be_bom.extend_from_slice(&u.to_be_bytes());
        }
        let res_be_odd = decode_pipe_bytes(&utf16be_bom, 9).unwrap();
        assert!(res_be_odd.truncated);
        assert!(res_be_odd.text.starts_with("hel\n\n[truncated:"));
        let res_be_surrogate = decode_pipe_bytes(&utf16be_bom, 14).unwrap();
        assert!(res_be_surrogate.truncated);
        assert!(res_be_surrogate.text.starts_with("hello\n\n[truncated:"));

        // Truncated BOM-less UTF-16LE with split surrogate pair
        let mut bomless_surrogate = Vec::new();
        for u in "hello😀world".encode_utf16() {
            bomless_surrogate.extend_from_slice(&u.to_le_bytes());
        }
        // "hello" (10) + high surrogate (2) = 12 bytes
        let res_bomless_surrogate = decode_pipe_bytes(&bomless_surrogate, 12).unwrap();
        assert!(res_bomless_surrogate.truncated);
        assert!(!res_bomless_surrogate.text.contains('\0'));
        assert!(res_bomless_surrogate
            .text
            .starts_with("hello\n\n[truncated:"));

        // Truncated invalid binary bytes (short 1..=3 byte caps and longer cap) must fail
        let bad_binary = [0xFDu8, 0xFE, 0xFF, 0xFF, 0xFD, 0xFE];
        assert!(decode_pipe_bytes(&bad_binary, 1).is_err());
        assert!(decode_pipe_bytes(&bad_binary, 2).is_err());
        assert!(decode_pipe_bytes(&bad_binary, 3).is_err());
        assert!(decode_pipe_bytes(&bad_binary, 4).is_err());
    }

    #[test]
    fn tab_pdf_help_shows_usage_and_dash_path_is_rejected() {
        assert_eq!(
            parse_cli_action(["tab", "pdf", "--help"]),
            CliAction::SubcommandHelp("tab")
        );
        assert_eq!(
            parse_cli_action(["tab", "pdf", "-h"]),
            CliAction::SubcommandHelp("tab")
        );
        let err =
            dispatch_subcommand("tab", &["pdf".to_string(), "--out".to_string()]).unwrap_err();
        assert!(err.contains("cannot start with '-'"));
    }

    #[test]
    fn config_set_rejects_invalid_key_and_type_without_disk_io() {
        let err_unknown = dispatch_subcommand("config", &argv(&["set", "nosuch.key", "1"]))
            .expect_err("unknown config key must fail");
        assert!(err_unknown.contains("unknown config key"));

        let err_type =
            dispatch_subcommand("config", &argv(&["set", "scraps.maxPipeSizeMB", "not-int"]))
                .expect_err("wrong value type must fail");
        assert!(err_type.contains("invalid value type"));
    }

    #[test]
    fn append_scrap_and_notify_reuses_cached_store_on_offline_fallback() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-cli-scrap-cache-{nanos}"));
        let custom_scraps = root.join("custom-scraps");
        std::fs::create_dir_all(&root).expect("mkdir");
        let cfg_path = root.join("config.json");
        let cfg_json = json!({
            "scraps": {
                "scrapDir": custom_scraps.to_string_lossy(),
                "maxPipeSizeMB": 8
            }
        });
        std::fs::write(&cfg_path, serde_json::to_string(&cfg_json).unwrap()).expect("write cfg");

        let store = JsonConfigStore::new(&cfg_path);
        assert_eq!(store.max_pipe_size_bytes(), 8 * 1024 * 1024);

        let env = RuntimeEnv {
            data_dir: root.clone(),
            instance_id: format!("offline-test-{nanos}"),
        };
        let saved_path =
            append_scrap_and_notify(&env, "cached fallback line", Some(&store)).expect("append");
        assert!(
            std::path::Path::new(&saved_path).starts_with(&custom_scraps),
            "expected scrap under {}, got {}",
            custom_scraps.display(),
            saved_path
        );
        let body = std::fs::read_to_string(&saved_path).expect("read scrap");
        assert!(body.contains("cached fallback line"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn foreground_grant_runs_before_ipc_for_window_activating_ui_commands() {
        for (action, method) in [
            ("activate", "ui.activate"),
            ("new-tab", "ui.new_tab"),
            ("open", "ui.open"),
        ] {
            assert!(should_grant_foreground_for_ipc(action, method));
            let events = std::cell::RefCell::new(Vec::<String>::new());
            let out = send_ipc_with_foreground_grant(
                action,
                method,
                4242,
                |pid| events.borrow_mut().push(format!("grant:{pid}")),
                || {
                    events.borrow_mut().push("send".to_string());
                    "ok"
                },
            );
            assert_eq!(out, "ok");
            assert_eq!(*events.borrow(), vec!["grant:4242", "send"]);
        }

        for (action, method) in [
            ("", "ui.state"),
            ("hide", "ui.hide"),
            ("", "ui.set"),
            ("", "ui.panel"),
            ("pipe", "scrap.append"),
            ("", "config.set"),
            ("", "buffer.get"),
        ] {
            assert!(!should_grant_foreground_for_ipc(action, method));
            let events = std::cell::RefCell::new(Vec::<String>::new());
            let out = send_ipc_with_foreground_grant(
                action,
                method,
                4242,
                |pid| events.borrow_mut().push(format!("grant:{pid}")),
                || {
                    events.borrow_mut().push("send".to_string());
                    "ok"
                },
            );
            assert_eq!(out, "ok");
            assert_eq!(*events.borrow(), vec!["send"]);
        }
    }

    #[test]
    fn cli_bench_timing_stays_inactive_when_env_unset_or_blank() {
        assert!(!is_cli_bench_timing_enabled(|_| None));
        assert!(!is_cli_bench_timing_enabled(|_| Some(String::new())));
        assert!(!is_cli_bench_timing_enabled(|_| Some("   ".to_string())));
        assert!(!is_cli_bench_timing_enabled(|_| Some("0".to_string())));
        assert!(!is_cli_bench_timing_enabled(|_| Some("false".to_string())));
    }

    #[test]
    fn cli_bench_timing_activates_and_formats_when_enabled() {
        for truthy in ["1", "true", "TRUE", "yes", "YES", " 1 "] {
            assert!(
                is_cli_bench_timing_enabled(|k| {
                    (k == "SYKI_CLI_BENCH_TIMING").then(|| truthy.to_string())
                }),
                "expected `{truthy}` to enable CLI bench timing"
            );
        }
        assert_eq!(
            format_cli_startup_timing(0.12345),
            "SYKI_CLI_STARTUP_MS=0.1235"
        );
        assert_eq!(format_cli_startup_timing(4.5), "SYKI_CLI_STARTUP_MS=4.5000");
    }

    #[test]
    fn offline_config_set_fails_closed_on_malformed_config_json() {
        let root = std::env::temp_dir().join(format!(
            "syki_cli_malformed_cfg_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("create temp dir");
        let cfg_path = root.join("config.json");
        let original = "{malformed-json";
        std::fs::write(&cfg_path, original).expect("write malformed config");

        let store = JsonConfigStore::new(&cfg_path);
        let err = store
            .update_key("general.language", json!("en"))
            .expect_err("offline config set must fail closed on malformed config.json");
        assert!(err.contains("parse"), "unexpected error: {err}");
        assert_eq!(
            std::fs::read_to_string(&cfg_path).expect("read original"),
            original
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    fn temp_cli_env(label: &str) -> (std::path::PathBuf, RuntimeEnv, JsonConfigStore) {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("syki-cli-{label}-{}-{nanos}", std::process::id()));
        let custom_scraps = root.join("scraps");
        std::fs::create_dir_all(&root).expect("mkdir");
        let cfg_path = root.join("config.json");
        let cfg_json = json!({
            "scraps": {
                "scrapDir": custom_scraps.to_string_lossy(),
                "maxPipeSizeMB": 100
            }
        });
        std::fs::write(&cfg_path, serde_json::to_string(&cfg_json).unwrap()).expect("write cfg");
        let store = JsonConfigStore::new(&cfg_path);
        let env = RuntimeEnv {
            data_dir: root.clone(),
            instance_id: format!("cli-{label}-{nanos}"),
        };
        (root, env, store)
    }

    fn write_test_session(env: &RuntimeEnv, pipe_name: &str) -> IpcSession {
        let session = IpcSession {
            pid: std::process::id(),
            pipe_name: pipe_name.to_string(),
            token: "test-token-123".to_string(),
        };
        std::fs::write(
            session_file_path(env),
            serde_json::to_vec(&session).expect("serialize session"),
        )
        .expect("write session");
        session
    }

    #[test]
    fn inline_scrap_append_envelope_serializes_payload_only_once() {
        let session = IpcSession {
            pid: 1,
            pipe_name: "pipe".to_string(),
            token: "tok".to_string(),
        };
        let marker = "UNIQUE_INLINE_SCRAP_MARKER_98765";
        let env = build_scrap_append_envelope(&session, marker, None);
        assert_eq!(env.action, "pipe");
        assert_eq!(env.method, "scrap.append");
        assert_eq!(env.content, marker);
        assert_eq!(env.params, json!({}));
        assert!(env.payload_path.is_empty());

        let wire = serde_json::to_string(&env).expect("serialize");
        assert_eq!(
            wire.matches(marker).count(),
            1,
            "inline scrap.append must serialize payload text once, got: {wire}"
        );
        assert!(
            !wire.contains("payload_path"),
            "inline envelope should omit empty payload_path"
        );
    }

    #[test]
    fn large_scrap_and_buffer_envelopes_use_payload_path_and_preserve_tab_id() {
        let session = IpcSession {
            pid: 1,
            pipe_name: "pipe".to_string(),
            token: "tok".to_string(),
        };
        let scrap_env =
            build_scrap_append_envelope(&session, "huge", Some("/tmp/ipc-payloads/p1.txt"));
        assert!(scrap_env.content.is_empty());
        assert_eq!(scrap_env.params, json!({}));
        assert_eq!(scrap_env.payload_path, "/tmp/ipc-payloads/p1.txt");

        let buf_env = build_buffer_write_envelope(
            &session,
            "buffer.set",
            vec!["huge".to_string(), "tab-42".to_string()],
            Some("/tmp/ipc-payloads/p2.txt"),
        );
        assert_eq!(buf_env.method, "buffer.set");
        assert_eq!(buf_env.params, json!({ "args": ["", "tab-42"] }));
        assert_eq!(buf_env.payload_path, "/tmp/ipc-payloads/p2.txt");
    }

    #[test]
    fn append_scrap_does_not_fallback_when_gui_running_returns_error_and_cleans_payload() {
        let (root, env, store) = temp_cli_env("gui-error");
        let _session = write_test_session(&env, "mock-active-pipe");

        // 1. Inline request rejected by running GUI -> must error and NOT write to disk.
        let err_inline = append_scrap_and_notify_with(
            &env,
            "small text",
            Some(&store),
            |_| true,
            |_, req| {
                assert_eq!(req.content, "small text");
                assert_eq!(req.params, json!({}));
                assert!(req.payload_path.is_empty());
                Ok(IpcReply::err(&req.id, "gui rejected scrap"))
            },
        )
        .expect_err("running GUI rejection must not fall back to disk");
        assert!(err_inline.contains("gui rejected scrap"));
        assert!(
            !root.join("scraps").exists(),
            "CLI must not write scrap directly to disk when GUI is running"
        );

        // 2. Large (>1 MiB) request rejected by running GUI -> must error, clean up payload file,
        //    and NOT write to disk.
        let large = "a".repeat(IPC_INLINE_PAYLOAD_LIMIT_BYTES + 128);
        let captured_path = std::cell::RefCell::new(String::new());
        let err_large = append_scrap_and_notify_with(
            &env,
            &large,
            Some(&store),
            |_| true,
            |_, req| {
                assert!(req.content.is_empty());
                assert!(!req.payload_path.is_empty());
                assert!(std::path::Path::new(&req.payload_path).is_file());
                *captured_path.borrow_mut() = req.payload_path.clone();
                Err("ipc write failed: broken pipe".to_string())
            },
        )
        .expect_err("running GUI send failure must not fall back to disk");
        assert!(err_large.contains("broken pipe"));
        assert!(
            !std::path::Path::new(&*captured_path.borrow()).exists(),
            "temporary payload file must be removed after failed send"
        );
        assert!(
            !root.join("scraps").exists(),
            "CLI must not write scrap directly to disk when GUI is still running"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn append_scrap_skips_payload_file_and_falls_back_when_gui_is_stopped() {
        let (root, env, store) = temp_cli_env("gui-stopped");
        // Write a stale session file pointing to an unavailable pipe.
        let _session = write_test_session(&env, "mock-stale-pipe");

        let large = "z".repeat(IPC_INLINE_PAYLOAD_LIMIT_BYTES + 64);
        let saved = append_scrap_and_notify_with(
            &env,
            &large,
            Some(&store),
            |_| false,
            |_, _| panic!("must not attempt IPC send when pipe is unavailable"),
        )
        .expect("offline fallback must succeed");

        assert!(std::path::Path::new(&saved).is_file());
        assert!(
            !syki_core::ipc::payload_dir_path(&env).exists(),
            "offline fallback must skip creating ipc-payloads directory/files"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn send_buffer_write_spools_large_payload_and_cleans_up_on_failure() {
        let (root, env, _store) = temp_cli_env("buffer-write");
        let _session = write_test_session(&env, "mock-buffer-pipe");

        let chunk = "\"\\\n\t";
        let large_10m = chunk.repeat((10 * 1024 * 1024) / chunk.len());
        let env_clone = env.clone();
        let res = send_buffer_write_with(
            &env,
            "buffer.set",
            vec![large_10m.clone(), "tab-7".to_string()],
            |_| true,
            |_, req| {
                assert_eq!(req.method, "buffer.set");
                assert_eq!(req.params, json!({ "args": ["", "tab-7"] }));
                assert!(!req.payload_path.is_empty());
                let text = syki_core::ipc::take_ipc_payload_file(&env_clone, &req.payload_path)
                    .expect("take payload");
                assert_eq!(text.len(), large_10m.len());
                assert!(!std::path::Path::new(&req.payload_path).exists());
                Ok(IpcReply::ok(&req.id, json!({ "ok": true })))
            },
        )
        .expect("10 MiB buffer.set should succeed");
        assert_eq!(res["ok"], true);

        // Send failure must still remove the temporary payload file.
        let failed_path = std::cell::RefCell::new(String::new());
        let err = send_buffer_write_with(
            &env,
            "buffer.append",
            vec!["b".repeat(IPC_INLINE_PAYLOAD_LIMIT_BYTES + 1)],
            |_| true,
            |_, req| {
                *failed_path.borrow_mut() = req.payload_path.clone();
                assert!(std::path::Path::new(&req.payload_path).is_file());
                Err("ipc read failed: timeout".to_string())
            },
        )
        .expect_err("send failure must return Err");
        assert!(err.contains("timeout"));
        assert!(
            !std::path::Path::new(&*failed_path.borrow()).exists(),
            "buffer write send failure must remove temp payload file"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
