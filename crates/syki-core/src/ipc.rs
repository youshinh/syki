//! Single-instance Windows Named Pipe IPC server & client (`#06`).
//!
//! Uses `\\.\pipe\syki-<instance_id>` with a per-session random auth token
//! stored atomically in `<data_dir>/ipc-session.json`.

#[cfg(all(windows, feature = "full"))]
use std::collections::VecDeque;
#[cfg(windows)]
use std::fs::OpenOptions;
#[cfg(all(windows, feature = "full"))]
use std::io::Read;
#[cfg(windows)]
use std::io::{BufRead, BufReader, Write};
#[cfg(all(windows, feature = "full"))]
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};
#[cfg(all(windows, feature = "full"))]
use std::sync::atomic::AtomicBool;
#[cfg(windows)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(all(windows, feature = "full"))]
use std::sync::Arc;
#[cfg(any(windows, test))]
use std::time::Duration;
#[cfg(windows)]
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(windows)]
use windows::core::HSTRING;
#[cfg(all(windows, feature = "full"))]
use windows::core::PWSTR;
#[cfg(all(windows, feature = "full"))]
use windows::Win32::Foundation::{
    CloseHandle, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
};
#[cfg(windows)]
use windows::Win32::Foundation::{
    GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, ERROR_SEM_TIMEOUT,
};
#[cfg(all(windows, feature = "full"))]
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
#[cfg(all(windows, feature = "full"))]
use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
#[cfg(all(windows, feature = "full"))]
use windows::Win32::Security::{
    GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
#[cfg(all(windows, feature = "full"))]
use windows::Win32::Storage::FileSystem::{
    FlushFileBuffers, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
};
#[cfg(windows)]
use windows::Win32::System::Pipes::WaitNamedPipeW;
#[cfg(all(windows, feature = "full"))]
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
    PIPE_WAIT,
};
#[cfg(all(windows, feature = "full"))]
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};

use crate::rpc::RuntimeEnv;
#[cfg(all(windows, feature = "full"))]
use crate::storage::atomic::write_atomic_bytes_nosync;

#[cfg(unix)]
#[path = "ipc_unix.rs"]
mod unix;

#[cfg(unix)]
pub use unix::{allow_set_foreground_for_pid, is_pipe_available, pipe_name_for, send_ipc_request};
#[cfg(all(unix, feature = "full"))]
pub use unix::{generate_token, save_ipc_session, IpcPipeServer};

/// Non-blocking `WaitNamedPipeW` timeout (`NMPWAIT_NOWAIT = 1`).
/// Do NOT pass `0` (`NMPWAIT_USE_DEFAULT_WAIT`), which waits up to the pipe's default timeout (50 ms).
#[cfg(windows)]
const NMPWAIT_NOWAIT: u32 = 1;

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
#[cfg(windows)]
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
#[cfg(all(windows, feature = "full"))]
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

#[cfg(all(windows, feature = "full"))]
pub struct CurrentUserPipeSecurity {
    sd: PSECURITY_DESCRIPTOR,
}

#[cfg(all(windows, feature = "full"))]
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

#[cfg(all(windows, feature = "full"))]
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

#[cfg(all(windows, feature = "full"))]
unsafe impl Send for CurrentUserPipeSecurity {}

#[cfg(all(windows, feature = "full"))]
pub fn save_ipc_session(path: &Path, session: &IpcSession) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(session)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_atomic_bytes_nosync(path, &bytes).map_err(std::io::Error::other)
}

pub fn load_ipc_session(path: &Path) -> std::io::Result<IpcSession> {
    let raw = std::fs::read(path)?;
    serde_json::from_slice(&raw)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

#[cfg(windows)]
pub fn is_pipe_available(pipe_name: &str) -> bool {
    let pipe_h = HSTRING::from(pipe_name);
    unsafe {
        if WaitNamedPipeW(&pipe_h, NMPWAIT_NOWAIT).as_bool() {
            true
        } else {
            // Under NMPWAIT_NOWAIT, a busy pipe returns FALSE with ERROR_SEM_TIMEOUT,
            // which still indicates an active listening instance.
            GetLastError() == ERROR_SEM_TIMEOUT
        }
    }
}

/// Grants foreground activation permission to the target GUI process (`pid`),
/// falling back to `ASFW_ANY` if `pid == 0` or the PID-scoped grant fails.
#[cfg(windows)]
pub fn allow_set_foreground_for_pid(pid: u32) {
    allow_set_foreground_with(pid, |target| unsafe {
        AllowSetForegroundWindow(target).is_ok()
    });
}

#[cfg(windows)]
fn allow_set_foreground_with(pid: u32, mut grant: impl FnMut(u32) -> bool) {
    if pid != 0 && grant(pid) {
        return;
    }
    let _ = grant(ASFW_ANY);
}

/// Computes the retry delay after an `ERROR_PIPE_BUSY` collision on `send_ipc_request`.
///
/// - On the first `WaitNamedPipeW` wake (`attempt == 0 && wait_ready`), returns `None` so the
///   single-waiter path retries immediately with zero added sleep.
/// - On repeated `ERROR_PIPE_BUSY` collisions (`attempt >= 1`) or `WaitNamedPipeW` timeouts,
///   returns a short bounded backoff with deterministic-free jitter to break thundering-herd
///   races across concurrent clients.
#[cfg(any(windows, test))]
fn busy_retry_backoff(attempt: usize, wait_ready: bool, jitter_seed: u64) -> Option<Duration> {
    if wait_ready && attempt == 0 {
        return None;
    }
    let jitter_ms = jitter_seed % 4;
    let delay_ms = if wait_ready {
        let base_ms = 1u64 << (attempt - 1).min(3);
        (base_ms + jitter_ms).min(12)
    } else {
        let base_ms = 2u64 + attempt.min(4) as u64;
        (base_ms + jitter_ms).min(10)
    };
    Some(Duration::from_millis(delay_ms))
}

#[cfg(windows)]
fn next_retry_jitter_seed(attempt: usize) -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut x = seq.wrapping_mul(0x9e37_79b9_7f4a_7c15)
        ^ (std::process::id() as u64).wrapping_mul(0xbf58_476d_1ce4_e5b9)
        ^ (attempt as u64).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 30;
    x = x.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x ^= x >> 27;
    x
}

/// Sends a single [`IpcEnvelope`] over the Windows Named Pipe and waits for [`IpcReply`].
#[cfg(windows)]
pub fn send_ipc_request(pipe_name: &str, env: &IpcEnvelope) -> Result<IpcReply, String> {
    const MAX_CONNECT_ATTEMPTS: usize = 32;
    const MAX_CONNECT_WAIT: Duration = Duration::from_secs(2);
    const MAX_WAIT_SLICE_MS: u128 = 150;

    let pipe_h = HSTRING::from(pipe_name);
    let connect_start = Instant::now();
    let mut file = None;
    for attempt in 0..MAX_CONNECT_ATTEMPTS {
        match OpenOptions::new().read(true).write(true).open(pipe_name) {
            Ok(f) => {
                file = Some(f);
                break;
            }
            Err(e) => {
                let raw_err = e.raw_os_error().map(|code| code as u32);
                if raw_err != Some(ERROR_PIPE_BUSY.0) {
                    // Fail fast on ERROR_FILE_NOT_FOUND (no server listening) and any other
                    // non-transient Win32 error without calling WaitNamedPipeW or sleeping.
                    return Err(format!("failed to connect to pipe {pipe_name}: {e}"));
                }
                if attempt == MAX_CONNECT_ATTEMPTS - 1 {
                    return Err(format!("failed to connect to pipe {pipe_name}: {e}"));
                }
                let Some(remaining) = MAX_CONNECT_WAIT.checked_sub(connect_start.elapsed()) else {
                    return Err(format!("failed to connect to pipe {pipe_name}: {e}"));
                };
                if remaining.is_zero() {
                    return Err(format!("failed to connect to pipe {pipe_name}: {e}"));
                }
                let wait_ms = remaining.as_millis().clamp(1, MAX_WAIT_SLICE_MS) as u32;
                let ready = unsafe { WaitNamedPipeW(&pipe_h, wait_ms).as_bool() };
                if !ready {
                    let wait_err = unsafe { GetLastError() };
                    if wait_err == ERROR_FILE_NOT_FOUND {
                        return Err(format!("failed to connect to pipe {pipe_name}: {e}"));
                    }
                }
                if let Some(backoff) =
                    busy_retry_backoff(attempt, ready, next_retry_jitter_seed(attempt))
                {
                    if let Some(rem_after_wait) =
                        MAX_CONNECT_WAIT.checked_sub(connect_start.elapsed())
                    {
                        let sleep_for = backoff.min(rem_after_wait);
                        if !sleep_for.is_zero() {
                            std::thread::sleep(sleep_for);
                        }
                    }
                }
                // When WaitNamedPipeW returns TRUE on attempt 0, retry OpenOptions::open immediately (zero sleep).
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

#[cfg(all(windows, feature = "full"))]
const MAX_PIPE_INSTANCES: u32 = 32;

/// Number of pre-created spare listening pipe instances kept ready in the kernel
/// alongside the active `ConnectNamedPipe` handle (well within `MAX_PIPE_INSTANCES`).
#[cfg(all(windows, feature = "full"))]
const SPARE_PIPE_POOL_SIZE: usize = 8;

#[cfg(all(windows, feature = "full"))]
fn create_pipe_instance(pipe_h: &HSTRING, pipe_sec: &CurrentUserPipeSecurity) -> Option<HANDLE> {
    let sa = pipe_sec.as_security_attributes();
    let h = unsafe {
        CreateNamedPipeW(
            pipe_h,
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            MAX_PIPE_INSTANCES,
            64 * 1024,
            64 * 1024,
            0,
            Some(&sa),
        )
    };
    if h == INVALID_HANDLE_VALUE || h.is_invalid() {
        None
    } else {
        Some(h)
    }
}

#[cfg(all(windows, feature = "full"))]
fn refill_spare_pipes(
    spare_handles: &mut VecDeque<HANDLE>,
    pipe_h: &HSTRING,
    pipe_sec: &CurrentUserPipeSecurity,
    stop_bg: &AtomicBool,
) {
    while spare_handles.len() < SPARE_PIPE_POOL_SIZE && !stop_bg.load(Ordering::Acquire) {
        let Some(h) = create_pipe_instance(pipe_h, pipe_sec) else {
            break;
        };
        spare_handles.push_back(h);
    }
}

/// Background Windows Named Pipe listener for single-instance & CLI RPC.
#[cfg(all(windows, feature = "full"))]
pub struct IpcPipeServer {
    pipe_name: String,
    session_path: PathBuf,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

#[cfg(all(windows, feature = "full"))]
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
            let mut spare_handles: VecDeque<HANDLE> =
                VecDeque::with_capacity(SPARE_PIPE_POOL_SIZE + 1);
            if let Some(raw) = pending_first_handle.take() {
                spare_handles.push_back(HANDLE(raw as *mut _));
            }

            while !stop_bg.load(Ordering::Acquire) {
                let Some(raw_handle) = spare_handles
                    .pop_front()
                    .or_else(|| create_pipe_instance(&pipe_h, &pipe_sec))
                else {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                };
                if stop_bg.load(Ordering::Acquire) {
                    unsafe {
                        let _ = CloseHandle(raw_handle);
                    }
                    break;
                }

                // Keep a small pool of spare listening pipe instances pre-created in the kernel so
                // back-to-back and concurrent CLI bursts connect without hitting ERROR_PIPE_BUSY.
                refill_spare_pipes(&mut spare_handles, &pipe_h, &pipe_sec, &stop_bg);

                let connected = unsafe {
                    let res = ConnectNamedPipe(raw_handle, None);
                    res.is_ok() || GetLastError() == ERROR_PIPE_CONNECTED
                };
                if !connected || stop_bg.load(Ordering::Acquire) {
                    unsafe {
                        let _ = DisconnectNamedPipe(raw_handle);
                        let _ = CloseHandle(raw_handle);
                    }
                    if stop_bg.load(Ordering::Acquire) {
                        break;
                    }
                    continue;
                }

                // Replenish spare listening instances before spawning the worker thread in case
                // an earlier pre-creation hit the instance cap transiently.
                refill_spare_pipes(&mut spare_handles, &pipe_h, &pipe_sec, &stop_bg);

                // Offload request handling to a worker thread so the accept loop immediately
                // moves on to the next pre-created listening pipe instance.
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
            while let Some(spare) = spare_handles.pop_front() {
                unsafe {
                    let _ = DisconnectNamedPipe(spare);
                    let _ = CloseHandle(spare);
                }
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

    #[cfg(test)]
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

#[cfg(all(windows, feature = "full"))]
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

#[cfg(test)]
mod retry_backoff_tests {
    use super::*;

    #[test]
    fn busy_retry_backoff_zero_sleeps_on_first_wake_and_bounds_repeated_collisions() {
        // First WaitNamedPipeW wake must retry immediately with zero sleep.
        assert_eq!(busy_retry_backoff(0, true, 0), None);
        assert_eq!(busy_retry_backoff(0, true, 3), None);

        // Repeated collisions after WaitNamedPipeW wake apply short bounded backoff with jitter.
        let mut seen = std::collections::BTreeSet::new();
        for seed in 0..4u64 {
            let d = busy_retry_backoff(1, true, seed).expect("backoff after repeated busy");
            assert!(d >= Duration::from_millis(1) && d <= Duration::from_millis(12));
            seen.insert(d);
        }
        assert!(seen.len() > 1, "jitter should vary retry delays");

        // Higher attempts remain bounded.
        let capped = busy_retry_backoff(20, true, 3).expect("capped backoff");
        assert!(capped <= Duration::from_millis(12));

        // WaitNamedPipeW timeout / transient failure also applies short bounded backoff.
        let on_timeout = busy_retry_backoff(0, false, 2).expect("timeout backoff");
        assert!(on_timeout >= Duration::from_millis(2) && on_timeout <= Duration::from_millis(10));
        let capped_timeout = busy_retry_backoff(20, false, 3).expect("capped timeout backoff");
        assert!(capped_timeout <= Duration::from_millis(10));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[cfg(feature = "full")]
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

    #[cfg(feature = "full")]
    #[test]
    fn save_ipc_session_roundtrips_cleanly_through_load_ipc_session() {
        let (dir, _env) = temp_env("save-roundtrip");
        let path = dir.join("nested").join("ipc-session.json");
        let first = IpcSession {
            pid: 4242,
            pipe_name: r"\\.\pipe\syki-roundtrip-1".to_string(),
            token: "0123456789abcdef0123456789abcdef".to_string(),
        };
        save_ipc_session(&path, &first).expect("save first session");
        assert_eq!(load_ipc_session(&path).expect("load first session"), first);

        let second = IpcSession {
            pid: 9001,
            pipe_name: r"\\.\pipe\syki-roundtrip-2".to_string(),
            token: "fedcba9876543210fedcba9876543210".to_string(),
        };
        save_ipc_session(&path, &second).expect("overwrite session");
        assert_eq!(
            load_ipc_session(&path).expect("load second session"),
            second
        );

        let parent = path.parent().expect("parent dir");
        let leftovers: Vec<PathBuf> = std::fs::read_dir(parent)
            .expect("read dir")
            .flatten()
            .map(|entry| entry.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with(".syki-tmp-"))
                    .unwrap_or(false)
            })
            .collect();
        assert!(leftovers.is_empty(), "temp files must not survive");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "full")]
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
    fn send_ipc_request_fails_fast_on_missing_pipe() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let missing_pipe = format!(r"\\.\pipe\syki-nonexistent-{nanos}");
        let req = build_plugin_rpc_envelope("tok", METHOD_PLUGIN_LIST, json!({}), true);

        let start = std::time::Instant::now();
        let err = send_ipc_request(&missing_pipe, &req).expect_err("expected missing pipe error");
        let elapsed = start.elapsed();

        assert!(
            err.contains("failed to connect to pipe"),
            "unexpected error message: {err}"
        );
        assert!(
            elapsed < Duration::from_millis(150),
            "expected fail-fast on missing pipe without retry sleep, took {:?}",
            elapsed
        );
    }

    #[test]
    fn is_pipe_available_returns_false_fast_on_missing_pipe() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let missing_pipe = format!(r"\\.\pipe\syki-missing-avail-{nanos}");

        let start = std::time::Instant::now();
        let available = is_pipe_available(&missing_pipe);
        let elapsed = start.elapsed();

        assert!(!available);
        assert!(
            elapsed < Duration::from_millis(150),
            "expected non-blocking check on missing pipe, took {:?}",
            elapsed
        );
    }

    #[cfg(feature = "full")]
    #[test]
    fn is_pipe_available_returns_true_non_blocking_on_busy_pipe() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let pipe_name = format!(r"\\.\pipe\syki-busy-avail-{nanos}");
        let pipe_h = HSTRING::from(pipe_name.as_str());
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
        let sa = pipe_sec.as_security_attributes();

        // Single-instance pipe occupied by a holder client so WaitNamedPipeW sees a busy pipe.
        let server_h = unsafe {
            CreateNamedPipeW(
                &pipe_h,
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        assert!(server_h != INVALID_HANDLE_VALUE && !server_h.is_invalid());

        let holder = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
            .expect("holder connect");

        let start = std::time::Instant::now();
        let available = is_pipe_available(&pipe_name);
        let elapsed = start.elapsed();

        drop(holder);
        unsafe {
            let _ = DisconnectNamedPipe(server_h);
            let _ = CloseHandle(server_h);
        }

        assert!(
            available,
            "busy pipe must still report available under NMPWAIT_NOWAIT"
        );
        assert!(
            elapsed < Duration::from_millis(150),
            "is_pipe_available must remain non-blocking on a busy pipe, took {:?}",
            elapsed
        );
    }

    #[cfg(feature = "full")]
    #[test]
    fn named_pipe_server_handles_rapid_back_to_back_and_concurrent_requests() {
        let (dir, env) = temp_env("rapid-concurrent");
        let mut server = IpcPipeServer::start(&env, |req| {
            IpcReply::ok(req.id, json!({ "seq": req.params["seq"] }))
        })
        .expect("start pipe server");

        let session = load_ipc_session(&session_file_path(&env)).expect("load session");

        // Rapid back-to-back sequential requests should succeed without hitting 25ms retry sleeps.
        let seq_start = std::time::Instant::now();
        for seq in 0..16u64 {
            let req = make_auth_envelope(&session, "", "ping", json!({ "seq": seq }));
            let reply = send_ipc_request(&session.pipe_name, &req)
                .unwrap_or_else(|e| panic!("sequential request {seq} failed: {e}"));
            assert!(reply.ok);
            assert_eq!(reply.result.unwrap()["seq"], seq);
        }
        let seq_elapsed = seq_start.elapsed();
        assert!(
            seq_elapsed < Duration::from_millis(500),
            "16 back-to-back requests took too long: {:?}",
            seq_elapsed
        );

        // Concurrent requests across multiple threads should all succeed cleanly.
        let mut handles = Vec::new();
        for worker in 0..8u64 {
            let pipe_name = session.pipe_name.clone();
            let token = session.token.clone();
            handles.push(std::thread::spawn(move || {
                let req = IpcEnvelope {
                    id: format!("w-{worker}"),
                    auth: token,
                    action: String::new(),
                    method: "ping".to_string(),
                    params: json!({ "seq": worker }),
                    content: String::new(),
                    path: String::new(),
                    cwd: String::new(),
                    headless: true,
                };
                let reply = send_ipc_request(&pipe_name, &req)
                    .unwrap_or_else(|e| panic!("concurrent request {worker} failed: {e}"));
                assert!(reply.ok);
                assert_eq!(reply.result.unwrap()["seq"], worker);
            }));
        }
        for h in handles {
            h.join().expect("worker thread panicked");
        }

        server.stop();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "full")]
    #[test]
    fn named_pipe_server_restart_after_stop_releases_all_handles() {
        let (dir, env) = temp_env("restart");
        let mut first = IpcPipeServer::start(&env, |req| IpcReply::ok(req.id, json!({ "gen": 1 })))
            .expect("start first pipe server");
        let session1 = load_ipc_session(&session_file_path(&env)).expect("load session 1");
        let req1 = make_auth_envelope(&session1, "", "ping", json!({}));
        let reply1 = send_ipc_request(&session1.pipe_name, &req1).expect("send gen 1");
        assert_eq!(reply1.result.unwrap()["gen"], 1);
        first.stop();

        // Starting a second server on the exact same pipe name requires
        // FILE_FLAG_FIRST_PIPE_INSTANCE, which fails if any spare pipe handle leaked.
        let mut second =
            IpcPipeServer::start(&env, |req| IpcReply::ok(req.id, json!({ "gen": 2 })))
                .expect("start second pipe server after stop");
        let session2 = load_ipc_session(&session_file_path(&env)).expect("load session 2");
        let req2 = make_auth_envelope(&session2, "", "ping", json!({}));
        let reply2 = send_ipc_request(&session2.pipe_name, &req2).expect("send gen 2");
        assert_eq!(reply2.result.unwrap()["gen"], 2);
        second.stop();

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "full")]
    #[test]
    fn send_ipc_request_retries_busy_pipe_without_sleep_and_fails_fast_on_shutdown() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let pipe_name = format!(r"\\.\pipe\syki-busy-test-{nanos}");
        let pipe_h = HSTRING::from(pipe_name.as_str());
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
        let sa = pipe_sec.as_security_attributes();

        // Create a single-instance pipe so a second concurrent client receives ERROR_PIPE_BUSY.
        let server_h = unsafe {
            CreateNamedPipeW(
                &pipe_h,
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        assert!(server_h != INVALID_HANDLE_VALUE && !server_h.is_invalid());

        // Occupy the sole pipe instance with a holder client.
        let holder = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
            .expect("holder connect");
        let server_raw = server_h.0 as usize;

        // Release the holder after 10ms, then serve the waiting client's request.
        let server_thread = std::thread::spawn(move || {
            let h = HANDLE(server_raw as *mut _);
            std::thread::sleep(Duration::from_millis(10));
            drop(holder);
            unsafe {
                let _ = DisconnectNamedPipe(h);
                let res = ConnectNamedPipe(h, None);
                assert!(res.is_ok() || GetLastError() == ERROR_PIPE_CONNECTED);
            }
            let mut file = unsafe { std::fs::File::from_raw_handle(h.0 as *mut _) };
            let mut reader = BufReader::new(&mut file);
            let mut line = String::new();
            reader.read_line(&mut line).expect("read req");
            let reply = serde_json::to_string(&IpcReply::ok("1", json!({ "busy_ok": true })))
                .expect("serialize reply")
                + "\n";
            file.write_all(reply.as_bytes()).expect("write reply");
            file.flush().expect("flush reply");
            unsafe {
                let _ = FlushFileBuffers(h);
                let _ = DisconnectNamedPipe(h);
            }
            // `file` closes `h` on drop.
        });

        let req = build_plugin_rpc_envelope("tok", METHOD_PLUGIN_LIST, json!({}), true);
        let start = std::time::Instant::now();
        let reply = send_ipc_request(&pipe_name, &req).expect("busy pipe retry should succeed");
        let elapsed = start.elapsed();
        server_thread.join().expect("server thread panicked");

        assert!(reply.ok);
        assert_eq!(reply.result.unwrap()["busy_ok"], true);
        assert!(
            elapsed < Duration::from_millis(100),
            "busy pipe retry should wake via WaitNamedPipeW without 25ms sleeps, took {:?}",
            elapsed
        );

        // Now verify mid-shutdown: pipe is busy, then server closes all handles while client waits.
        let shutdown_pipe = format!(r"\\.\pipe\syki-shutdown-test-{nanos}");
        let shutdown_h = HSTRING::from(shutdown_pipe.as_str());
        let shutdown_sa = pipe_sec.as_security_attributes();
        let srv2 = unsafe {
            CreateNamedPipeW(
                &shutdown_h,
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                Some(&shutdown_sa),
            )
        };
        assert!(srv2 != INVALID_HANDLE_VALUE && !srv2.is_invalid());
        let holder2 = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&shutdown_pipe)
            .expect("holder2 connect");
        let srv2_raw = srv2.0 as usize;

        let closer = std::thread::spawn(move || {
            let h = HANDLE(srv2_raw as *mut _);
            std::thread::sleep(Duration::from_millis(10));
            drop(holder2);
            unsafe {
                let _ = DisconnectNamedPipe(h);
                let _ = CloseHandle(h);
            }
        });

        let start2 = std::time::Instant::now();
        let err = send_ipc_request(&shutdown_pipe, &req)
            .expect_err("expected error when server closes during WaitNamedPipeW");
        let elapsed2 = start2.elapsed();
        closer.join().expect("closer thread panicked");

        assert!(
            err.contains("failed to connect to pipe"),
            "unexpected error: {err}"
        );
        assert!(
            elapsed2 < Duration::from_millis(100),
            "expected fail-fast after server shutdown mid-wait, took {:?}",
            elapsed2
        );
    }

    #[test]
    fn allow_set_foreground_prefers_pid_and_falls_back_to_asfw_any() {
        // 1. Non-zero PID succeeds -> single PID-scoped grant without ASFW_ANY fallback.
        let mut calls_ok = Vec::new();
        allow_set_foreground_with(4242, |target| {
            calls_ok.push(target);
            true
        });
        assert_eq!(calls_ok, vec![4242]);

        // 2. Non-zero PID fails -> falls back to ASFW_ANY.
        let mut calls_fallback = Vec::new();
        allow_set_foreground_with(4242, |target| {
            calls_fallback.push(target);
            false
        });
        assert_eq!(calls_fallback, vec![4242, ASFW_ANY]);

        // 3. Zero PID -> goes directly to ASFW_ANY.
        let mut calls_zero = Vec::new();
        allow_set_foreground_with(0, |target| {
            calls_zero.push(target);
            true
        });
        assert_eq!(calls_zero, vec![ASFW_ANY]);
    }
}
