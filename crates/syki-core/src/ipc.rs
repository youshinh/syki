//! Single-instance Windows Named Pipe IPC server & client (`#06`).
//!
//! Uses `\\.\pipe\syki-<instance_id>` with a per-session random auth token
//! stored atomically in `<data_dir>/ipc-session.json`.

use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL,
    INVALID_HANDLE_VALUE,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
use windows::Win32::Security::{
    GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
use windows::Win32::Storage::FileSystem::{
    FlushFileBuffers, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, WaitNamedPipeW, PIPE_READMODE_BYTE,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use crate::rpc::RuntimeEnv;
use crate::storage::atomic::write_atomic_bytes;

pub const MAX_IPC_LINE_BYTES: usize = 12 * 1024 * 1024;

pub const METHOD_PLUGIN_LIST: &str = "plugin.list";
pub const METHOD_PLUGIN_STATUS: &str = "plugin.status";
pub const METHOD_PLUGIN_RELOAD: &str = "plugin.reload";
pub const METHOD_PLUGIN_RUN: &str = "plugin.run";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IpcSession {
    pub pid: u32,
    pub pipe_name: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcEnvelope {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub auth: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub headless: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcReply {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl IpcReply {
    pub fn ok(id: impl Into<String>, result: Value) -> Self {
        Self {
            id: id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ok: false,
            result: None,
            error: Some(error.into()),
        }
    }
}

/// Computes the instance-scoped Windows Named Pipe path.
pub fn pipe_name_for(env: &RuntimeEnv) -> String {
    let clean: String = env
        .instance_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let suffix = if clean.is_empty() {
        "primary"
    } else {
        clean.as_str()
    };
    format!(r"\\.\pipe\syki-{suffix}")
}

pub fn session_file_path(env: &RuntimeEnv) -> PathBuf {
    env.data_dir.join("ipc-session.json")
}

/// Generates a per-process 256-bit cryptographically random hex token via `BCryptGenRandom`.
pub fn generate_token() -> String {
    let mut buf = [0u8; 32];
    let status = unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    if status.is_err() {
        panic!("BCryptGenRandom failed: {:?}", status);
    }
    let mut hex = String::with_capacity(64);
    for b in buf.iter() {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

pub struct CurrentUserPipeSecurity {
    sd: PSECURITY_DESCRIPTOR,
}

impl CurrentUserPipeSecurity {
    pub fn new() -> Result<Self, String> {
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
                .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
            let mut needed: u32 = 0;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            let mut buf = vec![0u8; needed.max(64) as usize];
            let res = GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut _),
                buf.len() as u32,
                &mut needed,
            );
            let _ = CloseHandle(token);
            res.map_err(|e| format!("GetTokenInformation(TokenUser) failed: {e}"))?;

            let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut sid_str = PWSTR::null();
            ConvertSidToStringSidW(token_user.User.Sid, &mut sid_str)
                .map_err(|e| format!("ConvertSidToStringSidW failed: {e}"))?;
            let sid = sid_str.to_string().unwrap_or_default();
            let _ = LocalFree(Some(HLOCAL(sid_str.0 as *mut _)));
            if sid.is_empty() {
                return Err("empty current user SID".to_string());
            }

            let sddl = HSTRING::from(format!("D:(A;;GA;;;{sid})"));
            let mut sd = PSECURITY_DESCRIPTOR::default();
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &sddl,
                SDDL_REVISION_1,
                &mut sd,
                None,
            )
            .map_err(|e| {
                format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {e}")
            })?;
            Ok(Self { sd })
        }
    }

    pub fn as_security_attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.sd.0,
            bInheritHandle: false.into(),
        }
    }
}

impl Drop for CurrentUserPipeSecurity {
    fn drop(&mut self) {
        if !self.sd.0.is_null() {
            unsafe {
                let _ = LocalFree(Some(HLOCAL(self.sd.0)));
            }
            self.sd = PSECURITY_DESCRIPTOR::default();
        }
    }
}

unsafe impl Send for CurrentUserPipeSecurity {}

pub fn save_ipc_session(path: &Path, session: &IpcSession) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(session)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_atomic_bytes(path, &bytes).map_err(std::io::Error::other)
}

pub fn load_ipc_session(path: &Path) -> std::io::Result<IpcSession> {
    let raw = std::fs::read(path)?;
    serde_json::from_slice(&raw)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

pub fn is_pipe_available(pipe_name: &str) -> bool {
    let pipe_h = HSTRING::from(pipe_name);
    unsafe { WaitNamedPipeW(&pipe_h, 50).as_bool() }
}

/// Sends a single [`IpcEnvelope`] over the Windows Named Pipe and waits for [`IpcReply`].
pub fn send_ipc_request(pipe_name: &str, env: &IpcEnvelope) -> Result<IpcReply, String> {
    let pipe_h = HSTRING::from(pipe_name);
    let mut file = None;
    for attempt in 0..5 {
        match OpenOptions::new().read(true).write(true).open(pipe_name) {
            Ok(f) => {
                file = Some(f);
                break;
            }
            Err(e) => {
                if attempt == 4 {
                    return Err(format!("failed to connect to pipe {pipe_name}: {e}"));
                }
                unsafe {
                    let _ = WaitNamedPipeW(&pipe_h, 150);
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
    let mut stream = file.ok_or_else(|| format!("pipe unavailable: {pipe_name}"))?;
    let mut payload = serde_json::to_string(env).map_err(|e| e.to_string())?;
    payload.push('\n');
    stream
        .write_all(payload.as_bytes())
        .and_then(|_| stream.flush())
        .map_err(|e| format!("ipc write failed: {e}"))?;

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|e| format!("ipc read failed: {e}"))?;
    if line.trim().is_empty() {
        return Err("ipc server closed connection without reply".to_string());
    }
    serde_json::from_str::<IpcReply>(line.trim()).map_err(|e| format!("invalid ipc reply: {e}"))
}

/// Background Windows Named Pipe listener for single-instance & CLI RPC.
pub struct IpcPipeServer {
    pipe_name: String,
    session_path: PathBuf,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl IpcPipeServer {
    pub fn start<F>(env: &RuntimeEnv, handler: F) -> Result<Self, String>
    where
        F: Fn(IpcEnvelope) -> IpcReply + Send + Sync + 'static,
    {
        let pipe_name = pipe_name_for(env);
        let session_path = session_file_path(env);
        let token = generate_token();
        let session = IpcSession {
            pid: std::process::id(),
            pipe_name: pipe_name.clone(),
            token: token.clone(),
        };
        let pipe_sec = CurrentUserPipeSecurity::new()?;
        let initial_pipe_h = HSTRING::from(pipe_name.as_str());
        let initial_sa = pipe_sec.as_security_attributes();
        let initial_handle: HANDLE = unsafe {
            CreateNamedPipeW(
                &initial_pipe_h,
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                32,
                64 * 1024,
                64 * 1024,
                0,
                Some(&initial_sa),
            )
        };
        if initial_handle == INVALID_HANDLE_VALUE || initial_handle.is_invalid() {
            let err = unsafe { GetLastError() };
            return Err(format!(
                "failed to create first pipe instance {pipe_name}: win32 error {}",
                err.0
            ));
        }

        if let Err(e) = save_ipc_session(&session_path, &session) {
            unsafe {
                let _ = CloseHandle(initial_handle);
            }
            return Err(format!("failed to write ipc-session.json: {e}"));
        }

        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let finished = Arc::new(AtomicBool::new(false));
        let finished_bg = Arc::clone(&finished);
        let pipe_bg = pipe_name.clone();
        let handler = Arc::new(handler);
        let mut pending_first_handle = Some(initial_handle.0 as usize);

        let join = std::thread::spawn(move || {
            let pipe_h = HSTRING::from(pipe_bg.as_str());
            let token_arc = Arc::new(token);
            while !stop_bg.load(Ordering::Acquire) {
                let raw_handle: HANDLE = if let Some(first_raw) = pending_first_handle.take() {
                    HANDLE(first_raw as *mut _)
                } else {
                    let sa = pipe_sec.as_security_attributes();
                    unsafe {
                        CreateNamedPipeW(
                            &pipe_h,
                            PIPE_ACCESS_DUPLEX,
                            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                            32,
                            64 * 1024,
                            64 * 1024,
                            0,
                            Some(&sa),
                        )
                    }
                };
                if raw_handle == INVALID_HANDLE_VALUE || raw_handle.is_invalid() {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
                if stop_bg.load(Ordering::Acquire) {
                    unsafe {
                        let _ = CloseHandle(raw_handle);
                    }
                    break;
                }

                let connected = unsafe {
                    let res = ConnectNamedPipe(raw_handle, None);
                    res.is_ok() || GetLastError() == ERROR_PIPE_CONNECTED
                };
                if !connected || stop_bg.load(Ordering::Acquire) {
                    unsafe {
                        let _ = DisconnectNamedPipe(raw_handle);
                        let _ = CloseHandle(raw_handle);
                    }
                    continue;
                }

                // Offload request handling to a worker thread so the accept loop immediately
                // creates the next pipe instance, eliminating ENOENT gaps under concurrent load.
                let raw_usize = raw_handle.0 as usize;
                let handler_bg = Arc::clone(&handler);
                let token_bg = Arc::clone(&token_arc);
                std::thread::spawn(move || {
                    let h = HANDLE(raw_usize as *mut _);
                    let mut file = unsafe { std::fs::File::from_raw_handle(h.0 as *mut _) };
                    let mut limited = (&mut file).take(MAX_IPC_LINE_BYTES as u64);
                    let mut reader = BufReader::new(&mut limited);
                    let mut line = String::new();
                    let reply = match reader.read_line(&mut line) {
                        Ok(0) => None,
                        Ok(_) => match serde_json::from_str::<IpcEnvelope>(line.trim()) {
                            Ok(req) => {
                                if req.auth != *token_bg {
                                    Some(IpcReply::err(req.id, "unauthorized: invalid ipc token"))
                                } else {
                                    Some(handler_bg(req))
                                }
                            }
                            Err(e) => Some(IpcReply::err("", format!("invalid ipc json: {e}"))),
                        },
                        Err(e) => Some(IpcReply::err("", format!("ipc read error: {e}"))),
                    };

                    if let Some(resp) = reply {
                        if let Ok(mut json_line) = serde_json::to_string(&resp) {
                            json_line.push('\n');
                            let _ = file.write_all(json_line.as_bytes());
                            let _ = file.flush();
                        }
                    }
                    unsafe {
                        let _ = FlushFileBuffers(h);
                        let _ = DisconnectNamedPipe(h);
                    }
                    // `file` owns `h` and closes it on drop.
                });
            }
            finished_bg.store(true, Ordering::Release);
        });

        Ok(Self {
            pipe_name,
            session_path,
            stop,
            finished,
            join: Some(join),
        })
    }

    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    pub fn stop(&mut self) {
        if self.stop.swap(true, Ordering::AcqRel) {
            return;
        }
        // Unblock ConnectNamedPipe by briefly connecting if waiting (retry if the thread
        // was between the `stop` check and `ConnectNamedPipe`).
        for _ in 0..40 {
            if self.finished.load(Ordering::Acquire) {
                break;
            }
            let _ = OpenOptions::new()
                .read(true)
                .write(true)
                .open(&self.pipe_name);
            if self.finished.load(Ordering::Acquire) {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
        let _ = std::fs::remove_file(&self.session_path);
    }
}

impl Drop for IpcPipeServer {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Helper to build an authenticated [`IpcEnvelope`] from a saved [`IpcSession`].
pub fn make_auth_envelope(
    session: &IpcSession,
    action: &str,
    method: &str,
    params: Value,
) -> IpcEnvelope {
    IpcEnvelope {
        id: "1".to_string(),
        auth: session.token.clone(),
        action: action.to_string(),
        method: method.to_string(),
        params,
        content: String::new(),
        path: String::new(),
        cwd: std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        headless: false,
    }
}

/// Builds an authenticated plugin JSON-RPC [`IpcEnvelope`].
pub fn build_plugin_rpc_envelope(
    auth: &str,
    method: &str,
    params: Value,
    headless: bool,
) -> IpcEnvelope {
    IpcEnvelope {
        id: "1".to_string(),
        auth: auth.to_string(),
        action: String::new(),
        method: method.to_string(),
        params,
        content: String::new(),
        path: String::new(),
        cwd: std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
        headless,
    }
}

/// Returns true if `method` is one of the plugin JSON-RPC methods.
pub fn is_plugin_rpc_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_PLUGIN_LIST | METHOD_PLUGIN_STATUS | METHOD_PLUGIN_RELOAD | METHOD_PLUGIN_RUN
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_env(label: &str) -> (PathBuf, RuntimeEnv) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-ipc-{label}-{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let env = RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: format!("test-{label}-{nanos}"),
        };
        (dir, env)
    }

    #[test]
    fn pipe_name_sanitizes_instance_id() {
        let env = RuntimeEnv {
            data_dir: PathBuf::from("."),
            instance_id: "my/inst:01".to_string(),
        };
        assert_eq!(pipe_name_for(&env), r"\\.\pipe\syki-my_inst_01");
    }

    #[test]
    fn named_pipe_server_handles_authenticated_requests_and_rejects_bad_tokens() {
        let (dir, env) = temp_env("roundtrip");
        let mut server = IpcPipeServer::start(&env, |req| {
            if req.action == "activate" {
                IpcReply::ok(req.id, json!({ "activated": true }))
            } else {
                IpcReply::ok(req.id, json!({ "method": req.method, "echo": req.params }))
            }
        })
        .expect("start pipe server");

        // Give the background thread a moment to create the pipe instance.
        std::thread::sleep(Duration::from_millis(40));

        let session = load_ipc_session(&session_file_path(&env)).expect("load session");
        assert_eq!(session.pipe_name, server.pipe_name());

        let ok_req = make_auth_envelope(&session, "activate", "", json!({}));
        let ok_reply = send_ipc_request(&session.pipe_name, &ok_req).expect("send ok");
        assert!(ok_reply.ok);
        assert_eq!(ok_reply.result.unwrap()["activated"], true);

        let mut bad_req = make_auth_envelope(&session, "", "config.get", json!({}));
        bad_req.auth = "wrong-token".to_string();
        let bad_reply = send_ipc_request(&session.pipe_name, &bad_req).expect("send bad");
        assert!(!bad_reply.ok);
        assert!(bad_reply.error.unwrap().contains("unauthorized"));

        server.stop();
        assert!(!session_file_path(&env).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ipc_envelope_headless_defaults_to_false_for_backwards_compatibility() {
        let legacy_json =
            r#"{"id":"1","auth":"tok","action":"activate","method":"ui.activate","params":{}}"#;
        let parsed: IpcEnvelope = serde_json::from_str(legacy_json).expect("deserialize legacy");
        assert!(!parsed.headless);
        assert_eq!(parsed.method, "ui.activate");
    }

    #[test]
    fn build_plugin_rpc_envelope_roundtrips_json() {
        let env = build_plugin_rpc_envelope(
            "secret-token",
            METHOD_PLUGIN_RUN,
            json!({ "command_id": "demo.echo", "args": { "msg": "hi" } }),
            true,
        );
        assert_eq!(env.auth, "secret-token");
        assert_eq!(env.method, METHOD_PLUGIN_RUN);
        assert!(env.headless);

        let serialized = serde_json::to_string(&env).expect("serialize");
        let deserialized: IpcEnvelope = serde_json::from_str(&serialized).expect("deserialize");
        assert_eq!(deserialized.auth, "secret-token");
        assert_eq!(deserialized.method, METHOD_PLUGIN_RUN);
        assert_eq!(deserialized.params["command_id"], "demo.echo");
        assert_eq!(deserialized.params["args"]["msg"], "hi");
        assert!(deserialized.headless);

        let visible_env = build_plugin_rpc_envelope("tok", METHOD_PLUGIN_RUN, json!({}), false);
        assert!(!visible_env.headless);
    }

    #[test]
    fn is_plugin_rpc_method_matches_only_plugin_methods() {
        assert!(is_plugin_rpc_method(METHOD_PLUGIN_LIST));
        assert!(is_plugin_rpc_method(METHOD_PLUGIN_STATUS));
        assert!(is_plugin_rpc_method(METHOD_PLUGIN_RELOAD));
        assert!(is_plugin_rpc_method(METHOD_PLUGIN_RUN));
        assert!(!is_plugin_rpc_method("ui.activate"));
        assert!(!is_plugin_rpc_method("plugin.unknown"));
        assert!(!is_plugin_rpc_method(""));
    }
}
