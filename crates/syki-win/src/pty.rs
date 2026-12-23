//! Embedded Windows ConPTY terminal manager, gate detection, and Git worktree helper (#13).

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{FromRawHandle, IntoRawHandle};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use syki_core::ipc::{generate_token, CurrentUserPipeSecurity};
use syki_core::rpc::RpcEvent;
use windows::core::{w, HSTRING, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_BROKEN_PIPE, ERROR_HANDLE_EOF, ERROR_IO_PENDING,
    ERROR_PIPE_CONNECTED, ERROR_PIPE_NOT_CONNECTED, HANDLE, INVALID_HANDLE_VALUE, WAIT_EVENT,
    WAIT_OBJECT_0, WIN32_ERROR,
};
use windows::Win32::Storage::FileSystem::{
    ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_INBOUND,
    PIPE_ACCESS_OUTBOUND,
};
use windows::Win32::System::Console::{
    ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, CreatePipe, GetNamedPipeClientProcessId,
    PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{
    CreateEventW, CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, SetEvent, TerminateProcess,
    UpdateProcThreadAttribute, WaitForMultipleObjects, WaitForSingleObject, CREATE_SUSPENDED,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use crate::rpc_dispatch::EventSender;
use crate::win_job::ProcessJobGuard;

const MAX_HISTORY_BYTES: usize = 256 * 1024;
pub const MAX_RECENT_SESSIONS: usize = 20;
const RECENT_SESSIONS_FILE: &str = "pty-recent-sessions.json";
const STILL_ACTIVE_CODE: u32 = 259;
const ELEVATED_PIPE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

const PTY_READ_BUF_SIZE: usize = 16 * 1024;
const PTY_COALESCE_MAX_BYTES: usize = 64 * 1024;
const PTY_COALESCE_WINDOW: Duration = Duration::from_millis(16);
const PTY_IDLE_GAP: Duration = Duration::from_millis(16);
const PTY_COALESCE_CHANNEL_BOUND: usize = 32;

const CTRL_TAG_STDIN: u8 = 0;
const CTRL_TAG_RESIZE: u8 = 1;
const CTRL_TAG_CLOSE: u8 = 2;
const CTRL_TAG_AUTH: u8 = 3;

const OUT_TAG_DATA: u8 = 0;
const OUT_TAG_EXIT: u8 = 1;

#[cfg(test)]
pub(crate) const TEST_PTY_COALESCE_MAX_BYTES: usize = PTY_COALESCE_MAX_BYTES;
#[cfg(test)]
pub(crate) const TEST_PTY_COALESCE_WINDOW: Duration = PTY_COALESCE_WINDOW;
#[cfg(test)]
pub(crate) const TEST_PTY_IDLE_GAP: Duration = PTY_IDLE_GAP;
#[cfg(test)]
pub(crate) const TEST_PTY_COALESCE_CHANNEL_BOUND: usize = PTY_COALESCE_CHANNEL_BOUND;

fn emit_pty_data(sender: &EventSender, id: &str, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    sender(RpcEvent {
        topic: "pty:data".to_string(),
        payload: json!({
            "id": id,
            "b64": STANDARD.encode(bytes)
        }),
    });
}

pub(crate) fn run_pty_output_coalescer(
    rx: mpsc::Receiver<Vec<u8>>,
    id: &str,
    max_bytes: usize,
    coalesce_window: Duration,
    idle_gap: Duration,
    sender: &EventSender,
) {
    let mut pending = Vec::with_capacity(max_bytes);
    let mut batch_start: Option<Instant> = None;
    let mut last_flush: Option<Instant> = None;

    let flush_pending = |pending: &mut Vec<u8>,
                         batch_start: &mut Option<Instant>,
                         last_flush: &mut Option<Instant>| {
        if !pending.is_empty() {
            emit_pty_data(sender, id, pending);
            pending.clear();
        }
        *batch_start = None;
        *last_flush = Some(Instant::now());
    };

    loop {
        if pending.is_empty() {
            match rx.recv() {
                Ok(chunk) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    let is_idle = last_flush.map(|t| t.elapsed() >= idle_gap).unwrap_or(true);
                    if is_idle {
                        emit_pty_data(sender, id, &chunk);
                        last_flush = Some(Instant::now());
                    } else {
                        pending.extend_from_slice(&chunk);
                        batch_start = Some(Instant::now());
                        if pending.len() >= max_bytes {
                            flush_pending(&mut pending, &mut batch_start, &mut last_flush);
                        }
                    }
                }
                Err(_) => break,
            }
        } else {
            let start = batch_start.expect("batch_start set when pending is non-empty");
            let elapsed = start.elapsed();
            if elapsed >= coalesce_window {
                flush_pending(&mut pending, &mut batch_start, &mut last_flush);
                continue;
            }
            let remaining = coalesce_window.saturating_sub(elapsed);
            match rx.recv_timeout(remaining) {
                Ok(chunk) => {
                    if !chunk.is_empty() {
                        pending.extend_from_slice(&chunk);
                    }
                    if pending.len() >= max_bytes || start.elapsed() >= coalesce_window {
                        flush_pending(&mut pending, &mut batch_start, &mut last_flush);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    flush_pending(&mut pending, &mut batch_start, &mut last_flush);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    flush_pending(&mut pending, &mut batch_start, &mut last_flush);
                    break;
                }
            }
        }
    }
}

fn append_history_chunk(history: &mut VecDeque<u8>, chunk: &[u8]) {
    if chunk.len() >= MAX_HISTORY_BYTES {
        history.clear();
        history.extend(&chunk[chunk.len() - MAX_HISTORY_BYTES..]);
        return;
    }
    let total = history.len() + chunk.len();
    if total > MAX_HISTORY_BYTES {
        let excess = total - MAX_HISTORY_BYTES;
        history.drain(..excess);
    }
    history.extend(chunk);
}

fn decode_history(history: &Mutex<VecDeque<u8>>) -> String {
    let bytes = {
        let h = history.lock().expect("pty history mutex");
        let (front, back) = h.as_slices();
        let mut out = Vec::with_capacity(front.len() + back.len());
        out.extend_from_slice(front);
        out.extend_from_slice(back);
        out
    };
    String::from_utf8_lossy(&bytes).into_owned()
}

fn forward_pty_output<R: Read>(
    mut reader: R,
    id: String,
    hist_bg: Arc<Mutex<VecDeque<u8>>>,
    sender: Option<EventSender>,
) {
    let mut coalescer = sender.map(|tx| {
        let (chunk_tx, chunk_rx) = mpsc::sync_channel::<Vec<u8>>(PTY_COALESCE_CHANNEL_BOUND);
        let handle = std::thread::spawn(move || {
            run_pty_output_coalescer(
                chunk_rx,
                &id,
                PTY_COALESCE_MAX_BYTES,
                PTY_COALESCE_WINDOW,
                PTY_IDLE_GAP,
                &tx,
            );
        });
        (chunk_tx, handle)
    });

    let mut buf = [0u8; PTY_READ_BUF_SIZE];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let chunk = &buf[..n];
                {
                    let mut h = hist_bg.lock().unwrap_or_else(|e| e.into_inner());
                    append_history_chunk(&mut h, chunk);
                }
                if let Some((chunk_tx, _)) = coalescer.as_ref() {
                    if chunk_tx.send(chunk.to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    }

    if let Some((chunk_tx, handle)) = coalescer.take() {
        drop(chunk_tx);
        let _ = handle.join();
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn write_auth_handshake<W: Write>(writer: &mut W, token: &str) -> std::io::Result<()> {
    let payload = token.as_bytes();
    let mut hdr = [0u8; 5];
    hdr[0] = CTRL_TAG_AUTH;
    hdr[1..5].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    writer.write_all(&hdr)?;
    writer.write_all(payload)?;
    writer.flush()
}

fn verify_auth_handshake<R: Read>(reader: &mut R, expected_token: &str) -> std::io::Result<()> {
    let expected = expected_token.as_bytes();
    if expected.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "empty auth token",
        ));
    }
    let mut hdr = [0u8; 5];
    reader.read_exact(&mut hdr)?;
    let tag = hdr[0];
    let len = u32::from_le_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if tag != CTRL_TAG_AUTH || len != expected.len() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid auth handshake frame",
        ));
    }
    let mut received = vec![0u8; len];
    reader.read_exact(&mut received)?;
    if !constant_time_eq(&received, expected) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "auth token mismatch",
        ));
    }
    Ok(())
}

fn validate_elevated_preset(preset: &str) -> Result<&'static str, String> {
    match preset.trim().to_ascii_lowercase().as_str() {
        "cc" => Ok("cc"),
        "claude" => Ok("claude"),
        "claude-code" => Ok("claude-code"),
        "codex" => Ok("codex"),
        "agy" => Ok("agy"),
        "antigravity" => Ok("antigravity"),
        "gemini" => Ok("gemini"),
        "cmd" => Ok("cmd"),
        "shell" => Ok("shell"),
        "ps" => Ok("ps"),
        _ => Err(format!("invalid elevated PTY preset: {}", preset.trim())),
    }
}

/// Quotes a single argument for Windows `CommandLineToArgvW`, doubling
/// backslashes immediately preceding a quote and trailing backslashes.
fn quote_windows_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

fn build_elevated_helper_args(
    pipe_base: &str,
    preset: &str,
    work_dir: &Path,
    cols: u16,
    rows: u16,
    auth_token: &str,
) -> String {
    let cols_s = cols.max(10).to_string();
    let rows_s = rows.max(4).to_string();
    let dir_s = work_dir.to_string_lossy();
    let argv: [&str; 13] = [
        "--elevated-pty-helper",
        "--pipe",
        pipe_base,
        "--preset",
        preset,
        "--dir",
        dir_s.as_ref(),
        "--cols",
        &cols_s,
        "--rows",
        &rows_s,
        "--auth",
        auth_token,
    ];
    argv.iter()
        .map(|arg| quote_windows_arg(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

fn verify_elevated_pipe_client_pids(in_h: HANDLE, out_h: HANDLE) -> Result<(), String> {
    let mut in_pid: u32 = 0;
    let mut out_pid: u32 = 0;
    let in_res = unsafe { GetNamedPipeClientProcessId(in_h, &mut in_pid) };
    let out_res = unsafe { GetNamedPipeClientProcessId(out_h, &mut out_pid) };
    let self_pid = std::process::id();
    if in_res.is_ok() && (in_pid == 0 || in_pid == self_pid) {
        return Err(format!(
            "invalid elevated PTY client PID on control pipe: {in_pid}"
        ));
    }
    if out_res.is_ok() && (out_pid == 0 || out_pid == self_pid) {
        return Err(format!(
            "invalid elevated PTY client PID on output pipe: {out_pid}"
        ));
    }
    if in_res.is_ok() && out_res.is_ok() && in_pid != out_pid {
        return Err(format!(
            "elevated PTY pipe client PID mismatch (in={in_pid}, out={out_pid})"
        ));
    }
    Ok(())
}

struct OwnedEvent {
    handle: isize,
}

impl OwnedEvent {
    fn new_manual_reset() -> std::io::Result<Self> {
        let handle = unsafe { CreateEventW(None, true, false, None) }
            .map_err(|e| std::io::Error::from_raw_os_error(e.code().0))?;
        Ok(Self {
            handle: handle.0 as isize,
        })
    }

    fn handle(&self) -> HANDLE {
        HANDLE(self.handle as *mut _)
    }

    fn signal(&self) {
        let _ = unsafe { SetEvent(self.handle()) };
    }

    fn is_signaled(&self) -> bool {
        unsafe { WaitForSingleObject(self.handle(), 0) == WAIT_OBJECT_0 }
    }
}

impl Drop for OwnedEvent {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.handle());
        }
    }
}

/// Connects an overlapped named pipe server handle, failing if `deadline` elapses.
fn connect_named_pipe_with_deadline(pipe: HANDLE, deadline: Instant) -> Result<(), String> {
    let event = OwnedEvent::new_manual_reset().map_err(|e| format!("CreateEventW failed: {e}"))?;
    let mut overlapped = OVERLAPPED {
        hEvent: event.handle(),
        ..Default::default()
    };

    if unsafe { ConnectNamedPipe(pipe, Some(&mut overlapped)) }.is_ok() {
        return Ok(());
    }

    let err = unsafe { GetLastError() };
    if err == ERROR_PIPE_CONNECTED {
        return Ok(());
    }
    if err != ERROR_IO_PENDING {
        return Err(format!("ConnectNamedPipe failed (err={})", err.0));
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    let timeout_ms = remaining.as_millis().min(u32::MAX as u128) as u32;
    let wait_status = unsafe { WaitForSingleObject(event.handle(), timeout_ms) };
    if wait_status == WAIT_OBJECT_0 {
        let mut transferred = 0u32;
        unsafe { GetOverlappedResult(pipe, &overlapped, &mut transferred, false) }
            .map_err(|e| format!("GetOverlappedResult(connect) failed: {e}"))?;
        return Ok(());
    }

    // Cancel pending I/O and drain completion before `overlapped` leaves scope.
    let cancel_res = unsafe { CancelIoEx(pipe, Some(&overlapped)) };
    if cancel_res.is_ok() {
        let mut transferred = 0u32;
        let _ = unsafe { GetOverlappedResult(pipe, &overlapped, &mut transferred, true) };
    }
    Err(format!(
        "ConnectNamedPipe timed out or failed (wait={})",
        wait_status.0
    ))
}

/// Synchronous `Read`/`Write` wrapper for a named pipe opened with `FILE_FLAG_OVERLAPPED`.
struct OverlappedPipeHandle {
    handle: isize,
}

fn is_pipe_eof(err: WIN32_ERROR) -> bool {
    err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED || err == ERROR_HANDLE_EOF
}

impl OverlappedPipeHandle {
    fn from_raw(handle: HANDLE) -> Self {
        Self {
            handle: handle.0 as isize,
        }
    }

    fn raw(&self) -> HANDLE {
        HANDLE(self.handle as *mut _)
    }

    fn perform_overlapped_io<F>(
        &self,
        buf_len: usize,
        treat_eof_as_zero: bool,
        io_op: F,
    ) -> std::io::Result<usize>
    where
        F: FnOnce(HANDLE, usize, &mut OVERLAPPED) -> windows::core::Result<()>,
    {
        if buf_len == 0 {
            return Ok(0);
        }
        let event = OwnedEvent::new_manual_reset()?;
        let mut overlapped = OVERLAPPED {
            hEvent: event.handle(),
            ..Default::default()
        };
        let to_transfer = buf_len.min(u32::MAX as usize);
        let res = io_op(self.raw(), to_transfer, &mut overlapped);
        let mut transferred = 0u32;
        match res {
            Ok(()) => {
                unsafe { GetOverlappedResult(self.raw(), &overlapped, &mut transferred, true) }
                    .map_err(|_| std::io::Error::last_os_error())?;
                Ok(transferred as usize)
            }
            Err(_) => {
                let err = unsafe { GetLastError() };
                let final_err = if err == ERROR_IO_PENDING {
                    if unsafe {
                        GetOverlappedResult(self.raw(), &overlapped, &mut transferred, true)
                    }
                    .is_ok()
                    {
                        return Ok(transferred as usize);
                    }
                    unsafe { GetLastError() }
                } else {
                    err
                };
                if treat_eof_as_zero && is_pipe_eof(final_err) {
                    return Ok(0);
                }
                Err(std::io::Error::from_raw_os_error(final_err.0 as i32))
            }
        }
    }

    fn read_cancellable(&self, buf: &mut [u8], stop_event: &OwnedEvent) -> std::io::Result<usize> {
        if buf.is_empty() || stop_event.is_signaled() {
            return Ok(0);
        }
        let io_event = OwnedEvent::new_manual_reset()?;
        let mut overlapped = OVERLAPPED {
            hEvent: io_event.handle(),
            ..Default::default()
        };
        let to_read = buf.len().min(u32::MAX as usize);
        let mut transferred = 0u32;
        let res = unsafe {
            ReadFile(
                self.raw(),
                Some(&mut buf[..to_read]),
                None,
                Some(&mut overlapped),
            )
        };
        match res {
            Ok(()) => {
                unsafe { GetOverlappedResult(self.raw(), &overlapped, &mut transferred, true) }
                    .map_err(|_| std::io::Error::last_os_error())?;
                Ok(transferred as usize)
            }
            Err(_) => {
                let err = unsafe { GetLastError() };
                if err == ERROR_IO_PENDING {
                    let wait_handles = [stop_event.handle(), io_event.handle()];
                    let wait_status =
                        unsafe { WaitForMultipleObjects(&wait_handles, false, INFINITE) };
                    let io_ready = WAIT_EVENT(WAIT_OBJECT_0.0 + 1);
                    if wait_status == io_ready {
                        if unsafe {
                            GetOverlappedResult(self.raw(), &overlapped, &mut transferred, true)
                        }
                        .is_ok()
                        {
                            return Ok(transferred as usize);
                        }
                        let final_err = unsafe { GetLastError() };
                        if is_pipe_eof(final_err) {
                            return Ok(0);
                        }
                        return Err(std::io::Error::from_raw_os_error(final_err.0 as i32));
                    }
                    // Cancel pending overlapped read and drain completion before `overlapped`
                    // and `buf` leave scope.
                    let _ = unsafe { CancelIoEx(self.raw(), Some(&overlapped)) };
                    let _ = unsafe {
                        GetOverlappedResult(self.raw(), &overlapped, &mut transferred, true)
                    };
                    return Ok(0);
                }
                if is_pipe_eof(err) {
                    return Ok(0);
                }
                Err(std::io::Error::from_raw_os_error(err.0 as i32))
            }
        }
    }
}

struct CancellablePipeReader<'a> {
    pipe: &'a OverlappedPipeHandle,
    stop_event: &'a OwnedEvent,
}

impl<'a> CancellablePipeReader<'a> {
    fn new(pipe: &'a OverlappedPipeHandle, stop_event: &'a OwnedEvent) -> Self {
        Self { pipe, stop_event }
    }
}

impl Read for CancellablePipeReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.pipe.read_cancellable(buf, self.stop_event)
    }
}

impl Drop for OverlappedPipeHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.raw());
        }
    }
}

impl Read for OverlappedPipeHandle {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.perform_overlapped_io(buf.len(), true, |handle, to_read, overlapped| unsafe {
            ReadFile(handle, Some(&mut buf[..to_read]), None, Some(overlapped))
        })
    }
}

impl Write for OverlappedPipeHandle {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.perform_overlapped_io(buf.len(), false, |handle, to_write, overlapped| unsafe {
            WriteFile(handle, Some(&buf[..to_write]), None, Some(overlapped))
        })
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn write_ctrl_frame<W: Write>(writer: &mut W, tag: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut hdr = [0u8; 5];
    hdr[0] = tag;
    hdr[1..5].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    writer.write_all(&hdr)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    writer.flush()
}

fn read_ctrl_frame<R: Read>(reader: &mut R) -> std::io::Result<Option<(u8, Vec<u8>)>> {
    let mut hdr = [0u8; 5];
    match reader.read_exact(&mut hdr) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let tag = hdr[0];
    let len = u32::from_le_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
    if len > 16 * 1024 * 1024 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "control frame too large",
        ));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut payload)?;
    }
    Ok(Some((tag, payload)))
}

struct FramedElevatedOutputReader<R: Read> {
    inner: R,
    buf: Vec<u8>,
    pos: usize,
    exit_code: Option<u32>,
    eof: bool,
}

impl<R: Read> FramedElevatedOutputReader<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            buf: Vec::new(),
            pos: 0,
            exit_code: None,
            eof: false,
        }
    }

    fn exit_code(&self) -> Option<u32> {
        self.exit_code
    }
}

impl<R: Read> Read for FramedElevatedOutputReader<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            if self.pos < self.buf.len() {
                let n = (self.buf.len() - self.pos).min(out.len());
                out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
                self.pos += n;
                if self.pos == self.buf.len() {
                    self.buf.clear();
                    self.pos = 0;
                }
                return Ok(n);
            }
            if self.eof {
                return Ok(0);
            }
            match read_ctrl_frame(&mut self.inner)? {
                None => {
                    self.eof = true;
                    return Ok(0);
                }
                Some((OUT_TAG_DATA, payload)) => {
                    if payload.is_empty() {
                        continue;
                    }
                    self.buf = payload;
                    self.pos = 0;
                }
                Some((OUT_TAG_EXIT, payload)) => {
                    if payload.len() >= 4 {
                        self.exit_code = Some(u32::from_le_bytes([
                            payload[0], payload[1], payload[2], payload[3],
                        ]));
                    }
                    self.eof = true;
                    return Ok(0);
                }
                Some(_) => {}
            }
        }
    }
}

fn finalize_session_exit(
    id: &str,
    exit_code: u32,
    sessions: &Mutex<HashMap<String, Arc<PtySession>>>,
    recent_sessions: &Mutex<Vec<RecentSessionEntry>>,
    recent_sessions_path: Option<&Path>,
    session: &Arc<PtySession>,
    sender: Option<EventSender>,
) {
    if remove_session_if_current(sessions, id, session) {
        upsert_recent_session_in_store(
            recent_sessions,
            recent_sessions_path,
            session.to_recent_entry("closed"),
        );
    }

    if let Some(tx) = sender {
        tx(RpcEvent {
            topic: "pty:exit".to_string(),
            payload: json!({ "id": id, "code": exit_code, "error": "" }),
        });
    }
}

fn run_elevated_session_lifecycle<R: Read>(
    reader: R,
    id: String,
    sessions: Arc<Mutex<HashMap<String, Arc<PtySession>>>>,
    recent_sessions: Arc<Mutex<Vec<RecentSessionEntry>>>,
    recent_sessions_path: Option<PathBuf>,
    session: Arc<PtySession>,
    sender: Option<EventSender>,
) {
    let mut framed = FramedElevatedOutputReader::new(reader);
    forward_pty_output(
        &mut framed,
        id.clone(),
        Arc::clone(&session.history),
        sender.clone(),
    );
    let exit_code = framed.exit_code().unwrap_or(0);
    session.close_handles();
    finalize_session_exit(
        &id,
        exit_code,
        &sessions,
        &recent_sessions,
        recent_sessions_path.as_deref(),
        &session,
        sender,
    );
}

struct LocalConPtyHandles {
    hpcon: Option<isize>,
    process_handle: Option<isize>,
    job: Option<ProcessJobGuard>,
}

impl LocalConPtyHandles {
    fn close_all(&mut self) {
        if let Some(job) = self.job.take() {
            job.terminate(1);
        }
        if let Some(hpcon) = self.hpcon.take() {
            unsafe {
                ClosePseudoConsole(HPCON(hpcon));
            }
        }
        if let Some(hproc) = self.process_handle.take() {
            unsafe {
                let _ = CloseHandle(HANDLE(hproc as *mut _));
            }
        }
    }
}

impl Drop for LocalConPtyHandles {
    fn drop(&mut self) {
        self.close_all();
    }
}

/// Waits for a ConPTY child process to exit, normalizes `STILL_ACTIVE_CODE`,
/// runs `before_cleanup` (for caller-specific notification ordering), and closes
/// the ConPTY pseudo-console and process handles under `handles`.
fn wait_and_cleanup_conpty_process(
    proc_raw: isize,
    handles: Option<&Mutex<LocalConPtyHandles>>,
    before_cleanup: impl FnOnce(),
) -> u32 {
    let hproc = HANDLE(proc_raw as *mut _);
    let mut exit_code = 0u32;
    unsafe {
        let _ = WaitForSingleObject(hproc, INFINITE);
        let _ = GetExitCodeProcess(hproc, &mut exit_code);
        if exit_code == STILL_ACTIVE_CODE {
            exit_code = 0;
        }
    }

    before_cleanup();

    if let Some(handles) = handles {
        let mut guard = handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.close_all();
    }

    exit_code
}

enum PtyBackend {
    Local {
        handles: Mutex<LocalConPtyHandles>,
        writer: Mutex<File>,
    },
    ElevatedBridge {
        ctrl_writer: Mutex<Option<OverlappedPipeHandle>>,
    },
}

pub use syki_core::pty_helpers::SuggestedDir;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentSessionEntry {
    pub id: String,
    pub preset: String,
    pub dir: String,
    pub label: String,
    #[serde(default)]
    pub cli_session_id: String,
    pub status: String,
    #[serde(default)]
    pub updated_at: u64,
}

fn now_epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn load_recent_sessions_file(path: &Path) -> Vec<RecentSessionEntry> {
    let raw = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let mut list: Vec<RecentSessionEntry> = serde_json::from_str(&raw).unwrap_or_default();
    list.retain(|e| !e.id.trim().is_empty());
    list.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    list.truncate(MAX_RECENT_SESSIONS);
    list
}

fn persist_recent_sessions_file(path: &Path, entries: &[RecentSessionEntry]) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(entries) {
        let _ = std::fs::write(path, serialized);
    }
}

fn upsert_recent_session_in_store(
    store: &Mutex<Vec<RecentSessionEntry>>,
    persist_path: Option<&Path>,
    entry: RecentSessionEntry,
) {
    if entry.id.trim().is_empty() {
        return;
    }
    let snapshot = {
        let mut guard = store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|item| item.id != entry.id);
        guard.insert(0, entry);
        guard.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        guard.truncate(MAX_RECENT_SESSIONS);
        persist_path.map(|_| guard.clone())
    };
    if let (Some(path), Some(entries)) = (persist_path, snapshot) {
        persist_recent_sessions_file(path, &entries);
    }
}

struct PtySession {
    id: String,
    preset: String,
    dir: String,
    label: Mutex<String>,
    cli_session_id: String,
    backend: PtyBackend,
    history: Arc<Mutex<VecDeque<u8>>>,
    closed: Arc<AtomicBool>,
    task_guard: Mutex<Option<crate::host_lifecycle::TaskGuardToken>>,
}

impl PtySession {
    fn to_recent_entry(&self, status: &str) -> RecentSessionEntry {
        let label = self
            .label
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        RecentSessionEntry {
            id: self.id.clone(),
            preset: self.preset.clone(),
            dir: self.dir.clone(),
            label,
            cli_session_id: self.cli_session_id.clone(),
            status: status.to_string(),
            updated_at: now_epoch_millis(),
        }
    }

    fn close_handles(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            match &self.backend {
                PtyBackend::Local { handles, .. } => {
                    let mut guard = handles
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(job) = guard.job.take() {
                        job.terminate(1);
                    }
                    if let Some(hproc) = guard.process_handle {
                        unsafe {
                            let _ = TerminateProcess(HANDLE(hproc as *mut _), 1);
                        }
                    }
                    if let Some(hpcon) = guard.hpcon.take() {
                        unsafe {
                            ClosePseudoConsole(HPCON(hpcon));
                        }
                    }
                }
                PtyBackend::ElevatedBridge { ctrl_writer } => {
                    let mut guard = ctrl_writer
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(mut w) = guard.take() {
                        let _ = write_ctrl_frame(&mut w, CTRL_TAG_CLOSE, &[]);
                        drop(w);
                    }
                }
            }
        }
        drop(
            self.task_guard
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take(),
        );
    }
}

fn remove_session_if_current(
    sessions: &Mutex<HashMap<String, Arc<PtySession>>>,
    id: &str,
    session: &Arc<PtySession>,
) -> bool {
    let mut guard = sessions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard
        .get(id)
        .is_some_and(|current| Arc::ptr_eq(current, session))
    {
        guard.remove(id);
        return true;
    }
    false
}

/// Manages active Windows ConPTY sessions.
#[derive(Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, Arc<PtySession>>>>,
    recent_sessions: Arc<Mutex<Vec<RecentSessionEntry>>>,
    recent_sessions_path: Option<PathBuf>,
    seq: AtomicU64,
}

impl Drop for PtyManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_data_dir(data_dir: &Path) -> Self {
        let path = data_dir.join(RECENT_SESSIONS_FILE);
        let loaded = load_recent_sessions_file(&path);
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            recent_sessions: Arc::new(Mutex::new(loaded)),
            recent_sessions_path: Some(path),
            seq: AtomicU64::new(0),
        }
    }

    pub fn recent_sessions(&self) -> Vec<RecentSessionEntry> {
        let live_ids: HashSet<String> = {
            let guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .iter()
                .filter(|(_, s)| !s.closed.load(Ordering::Acquire))
                .map(|(id, _)| id.clone())
                .collect()
        };
        let guard = self
            .recent_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .iter()
            .filter(|entry| !live_ids.contains(&entry.id))
            .cloned()
            .collect()
    }

    pub fn record_recent_session(&self, entry: RecentSessionEntry) {
        upsert_recent_session_in_store(
            &self.recent_sessions,
            self.recent_sessions_path.as_deref(),
            entry,
        );
    }

    pub fn close_all(&self) {
        let sessions: Vec<Arc<PtySession>> = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, session)| session).collect()
        };
        for session in sessions {
            self.record_recent_session(session.to_recent_entry("dormant"));
            session.close_handles();
        }
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn start_session_with_size_and_guard(
        &self,
        explicit_id: &str,
        preset: &str,
        dir: &str,
        label: &str,
        cols: u16,
        rows: u16,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) -> Result<Value, String> {
        self.start_session_with_options(
            explicit_id,
            preset,
            dir,
            label,
            "",
            cols,
            rows,
            sender,
            task_guard,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_session_with_options(
        &self,
        explicit_id: &str,
        preset: &str,
        dir: &str,
        label: &str,
        cli_session_id: &str,
        cols: u16,
        rows: u16,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) -> Result<Value, String> {
        let id = if explicit_id.trim().is_empty() {
            let n = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
            format!("pty-{n}")
        } else {
            explicit_id.trim().to_string()
        };

        let work_dir = resolve_work_dir(dir);
        if let Some(inner_preset) = preset
            .trim()
            .strip_prefix("admin:")
            .or_else(|| preset.trim().strip_prefix("ADMIN:"))
        {
            return self.start_elevated_session_with_size(
                &id,
                inner_preset,
                &work_dir,
                label,
                cli_session_id,
                cols,
                rows,
                sender,
                task_guard,
            );
        }

        let spawned = spawn_conpty_process(preset, &work_dir, cols, rows)?;
        let proc_raw = spawned.process_handle.0 as isize;
        let reader = spawned.reader;
        let history = Arc::new(Mutex::new(VecDeque::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let lbl = if label.trim().is_empty() {
            preset.to_string()
        } else {
            label.trim().to_string()
        };
        let work_dir_str = work_dir.to_string_lossy().into_owned();

        let session = Arc::new(PtySession {
            id: id.clone(),
            preset: preset.to_string(),
            dir: work_dir_str.clone(),
            label: Mutex::new(lbl.clone()),
            cli_session_id: cli_session_id.trim().to_string(),
            backend: PtyBackend::Local {
                handles: Mutex::new(LocalConPtyHandles {
                    hpcon: Some(spawned.hpcon.0),
                    process_handle: Some(proc_raw),
                    job: spawned.job,
                }),
                writer: Mutex::new(spawned.writer),
            },
            history: Arc::clone(&history),
            closed: Arc::clone(&closed),
            task_guard: Mutex::new(task_guard),
        });
        let replaced = self
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .insert(id.clone(), Arc::clone(&session));
        if let Some(old_session) = replaced {
            old_session.close_handles();
        }
        self.record_recent_session(session.to_recent_entry("dormant"));

        let id_bg = id.clone();
        let sessions_bg = Arc::clone(&self.sessions);
        let recent_bg = Arc::clone(&self.recent_sessions);
        let recent_path_bg = self.recent_sessions_path.clone();
        let session_bg = Arc::clone(&session);
        let session_waiter = Arc::clone(&session);

        // Wait on the child process in a dedicated thread so that when the shell
        // exits naturally, we close HPCON (which flushes and closes ConPTY's
        // output pipe so `forward_pty_output` receives EOF instead of blocking
        // indefinitely) and close the process handle once waiting is complete.
        let waiter = std::thread::spawn(move || {
            let handles = match &session_waiter.backend {
                PtyBackend::Local { handles, .. } => Some(handles),
                PtyBackend::ElevatedBridge { .. } => None,
            };
            wait_and_cleanup_conpty_process(proc_raw, handles, || {
                session_waiter.closed.store(true, Ordering::Release);
            })
        });

        std::thread::spawn(move || {
            forward_pty_output(
                reader,
                id_bg.clone(),
                Arc::clone(&session_bg.history),
                sender.clone(),
            );

            // If output hit EOF before the child exited, ensure handles are
            // closed and the child is terminated so joining `waiter` cannot hang.
            session_bg.close_handles();
            let exit_code = waiter.join().unwrap_or(0);

            finalize_session_exit(
                &id_bg,
                exit_code,
                &sessions_bg,
                &recent_bg,
                recent_path_bg.as_deref(),
                &session_bg,
                sender,
            );
        });

        Ok(json!({
            "id": id,
            "preset": preset,
            "dir": work_dir_str,
            "label": lbl
        }))
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        self.write_bytes(id, data.as_bytes())
    }

    pub fn write_bytes(&self, id: &str, data: &[u8]) -> Result<(), String> {
        let session = self
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown pty session: {id}"))?;
        match &session.backend {
            PtyBackend::Local { writer, .. } => {
                let mut w = writer.lock().expect("pty writer mutex");
                w.write_all(data)
                    .and_then(|_| w.flush())
                    .map_err(|e| format!("ptyWrite failed: {e}"))
            }
            PtyBackend::ElevatedBridge { ctrl_writer } => {
                let mut guard = ctrl_writer.lock().expect("pty ctrl writer mutex");
                let Some(w) = guard.as_mut() else {
                    return Err(format!("pty session is closed: {id}"));
                };
                write_ctrl_frame(w, CTRL_TAG_STDIN, data)
                    .map_err(|e| format!("ptyWrite(elevated) failed: {e}"))
            }
        }
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let session = self
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown pty session: {id}"))?;
        let c = cols.max(10);
        let r = rows.max(4);
        match &session.backend {
            PtyBackend::Local { handles, .. } => {
                let guard = handles.lock().expect("pty handles mutex");
                let Some(hpcon) = guard.hpcon else {
                    return Err(format!("pty session is closed: {id}"));
                };
                let coord = COORD {
                    X: c as i16,
                    Y: r as i16,
                };
                unsafe {
                    ResizePseudoConsole(HPCON(hpcon), coord)
                        .map_err(|e| format!("ResizePseudoConsole failed: {e}"))
                }
            }
            PtyBackend::ElevatedBridge { ctrl_writer } => {
                let mut payload = [0u8; 4];
                payload[0..2].copy_from_slice(&c.to_le_bytes());
                payload[2..4].copy_from_slice(&r.to_le_bytes());
                let mut guard = ctrl_writer.lock().expect("pty ctrl writer mutex");
                let Some(w) = guard.as_mut() else {
                    return Err(format!("pty session is closed: {id}"));
                };
                write_ctrl_frame(w, CTRL_TAG_RESIZE, &payload)
                    .map_err(|e| format!("ptyResize(elevated) failed: {e}"))
            }
        }
    }

    pub fn rename(&self, id: &str, new_label: &str) -> Result<String, String> {
        let trimmed = new_label.trim().to_string();
        let session = {
            let guard = self.sessions.lock().expect("pty sessions mutex");
            guard
                .get(id)
                .cloned()
                .ok_or_else(|| format!("unknown pty session: {id}"))?
        };
        *session
            .label
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = trimmed.clone();
        self.record_recent_session(session.to_recent_entry("dormant"));
        Ok(trimmed)
    }

    pub fn list_sessions(&self) -> Value {
        let guard = self.sessions.lock().expect("pty sessions mutex");
        let mut items: Vec<Value> = guard
            .values()
            .filter(|s| !s.closed.load(Ordering::Acquire))
            .map(|s| {
                let lbl = s
                    .label
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                json!({
                    "id": s.id,
                    "label": lbl,
                    "active": true
                })
            })
            .collect();
        items.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        Value::Array(items)
    }

    pub fn history(&self, id: &str) -> String {
        let session = self
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get(id)
            .cloned();
        match session {
            Some(s) => decode_history(&s.history),
            None => String::new(),
        }
    }

    pub fn sleep(&self, id: &str) -> bool {
        let session = self.sessions.lock().expect("pty sessions mutex").remove(id);
        let Some(s) = session else {
            return false;
        };
        self.record_recent_session(s.to_recent_entry("dormant"));
        s.close_handles();
        true
    }

    pub fn close(&self, id: &str) -> bool {
        let session = self.sessions.lock().expect("pty sessions mutex").remove(id);
        let Some(s) = session else {
            return false;
        };
        self.record_recent_session(s.to_recent_entry("closed"));
        s.close_handles();
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn start_elevated_session_with_size(
        &self,
        id: &str,
        preset: &str,
        work_dir: &Path,
        label: &str,
        cli_session_id: &str,
        cols: u16,
        rows: u16,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) -> Result<Value, String> {
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

        let preset = validate_elevated_preset(preset)?;
        let pipe_nonce = generate_token();
        let auth_token = generate_token();
        let pid = std::process::id();
        let pipe_base = format!(r"\\.\pipe\syki-elev-pty-{pid}-{pipe_nonce}");
        let (mut ctrl_writer, mut reader) = create_elevated_pipe_pair(&pipe_base)?;

        let exe_path = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
        let args =
            build_elevated_helper_args(&pipe_base, preset, work_dir, cols, rows, &auth_token);

        let exe_h = HSTRING::from(exe_path.as_os_str());
        let args_h = HSTRING::from(args);
        let dir_h = HSTRING::from(work_dir.as_os_str());
        let res = unsafe { ShellExecuteW(None, w!("runas"), &exe_h, &args_h, &dir_h, SW_HIDE) };
        let code = res.0 as isize;
        if code <= 32 {
            if code == 5 || code == 1223 {
                return Err("管理者権限での起動がキャンセルされました".to_string());
            }
            return Err(format!("管理者起動に失敗しました (code {code})"));
        }

        // Wait for the elevated helper to connect to both pipes within a shared 15-second deadline.
        let deadline = Instant::now() + ELEVATED_PIPE_CONNECT_TIMEOUT;
        connect_named_pipe_with_deadline(ctrl_writer.raw(), deadline)
            .and_then(|()| connect_named_pipe_with_deadline(reader.raw(), deadline))
            .map_err(|_| "管理者ターミナルヘルパーとの接続に失敗しました".to_string())?;

        verify_elevated_pipe_client_pids(ctrl_writer.raw(), reader.raw())?;

        if verify_auth_handshake(&mut reader, &auth_token).is_err() {
            return Err("管理者ターミナルヘルパーの認証に失敗しました".to_string());
        }
        if write_auth_handshake(&mut ctrl_writer, &auth_token).is_err() {
            return Err("管理者ターミナルヘルパーへの認証応答に失敗しました".to_string());
        }
        let history = Arc::new(Mutex::new(VecDeque::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let lbl = if label.trim().is_empty() {
            format!("Admin {preset}")
        } else {
            label.trim().to_string()
        };

        let full_preset = format!("admin:{preset}");
        let work_dir_str = work_dir.to_string_lossy().into_owned();
        let session = Arc::new(PtySession {
            id: id.to_string(),
            preset: full_preset.clone(),
            dir: work_dir_str.clone(),
            label: Mutex::new(lbl.clone()),
            cli_session_id: cli_session_id.trim().to_string(),
            backend: PtyBackend::ElevatedBridge {
                ctrl_writer: Mutex::new(Some(ctrl_writer)),
            },
            history: Arc::clone(&history),
            closed: Arc::clone(&closed),
            task_guard: Mutex::new(task_guard),
        });
        let replaced = self
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .insert(id.to_string(), Arc::clone(&session));
        if let Some(old_session) = replaced {
            old_session.close_handles();
        }
        self.record_recent_session(session.to_recent_entry("dormant"));

        let id_bg = id.to_string();
        let sessions_bg = Arc::clone(&self.sessions);
        let recent_bg = Arc::clone(&self.recent_sessions);
        let recent_path_bg = self.recent_sessions_path.clone();
        let session_bg = Arc::clone(&session);

        std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                reader,
                id_bg,
                sessions_bg,
                recent_bg,
                recent_path_bg,
                session_bg,
                sender,
            );
        });

        Ok(json!({
            "id": id,
            "preset": full_preset,
            "dir": work_dir_str,
            "label": lbl
        }))
    }
}

fn create_elevated_pipe_pair(
    pipe_base: &str,
) -> Result<(OverlappedPipeHandle, OverlappedPipeHandle), String> {
    let in_pipe_name = format!("{pipe_base}-in");
    let out_pipe_name = format!("{pipe_base}-out");

    let pipe_sec = CurrentUserPipeSecurity::new()?;
    let in_sa = pipe_sec.as_security_attributes();
    let in_h = unsafe {
        CreateNamedPipeW(
            &HSTRING::from(in_pipe_name.as_str()),
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            65536,
            65536,
            0,
            Some(&in_sa),
        )
    };
    if in_h == INVALID_HANDLE_VALUE {
        return Err("CreateNamedPipeW(in) failed".to_string());
    }
    let ctrl_writer = OverlappedPipeHandle::from_raw(in_h);

    let out_sa = pipe_sec.as_security_attributes();
    let out_h = unsafe {
        CreateNamedPipeW(
            &HSTRING::from(out_pipe_name.as_str()),
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            65536,
            65536,
            0,
            Some(&out_sa),
        )
    };
    if out_h == INVALID_HANDLE_VALUE {
        return Err("CreateNamedPipeW(out) failed".to_string());
    }
    let reader = OverlappedPipeHandle::from_raw(out_h);
    Ok((ctrl_writer, reader))
}

struct OwnedHandle(Option<HANDLE>);

impl OwnedHandle {
    fn from_raw(handle: HANDLE) -> Self {
        Self(Some(handle))
    }

    fn raw(&self) -> HANDLE {
        self.0.expect("OwnedHandle already taken")
    }

    fn into_raw(mut self) -> HANDLE {
        self.0.take().expect("OwnedHandle already taken")
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            unsafe {
                let _ = CloseHandle(handle);
            }
        }
    }
}

struct OwnedPseudoConsole(Option<HPCON>);

impl OwnedPseudoConsole {
    fn from_raw(hpcon: HPCON) -> Self {
        Self(Some(hpcon))
    }

    fn raw(&self) -> HPCON {
        self.0.expect("OwnedPseudoConsole already taken")
    }

    fn into_raw(mut self) -> HPCON {
        self.0.take().expect("OwnedPseudoConsole already taken")
    }
}

impl Drop for OwnedPseudoConsole {
    fn drop(&mut self) {
        if let Some(hpcon) = self.0.take() {
            unsafe {
                ClosePseudoConsole(hpcon);
            }
        }
    }
}

struct OwnedProcessGuard(Option<HANDLE>);

impl OwnedProcessGuard {
    fn from_raw(handle: HANDLE) -> Self {
        Self(Some(handle))
    }

    fn raw(&self) -> HANDLE {
        self.0.expect("OwnedProcessGuard already taken")
    }

    fn into_raw(mut self) -> HANDLE {
        self.0.take().expect("OwnedProcessGuard already taken")
    }
}

impl Drop for OwnedProcessGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            unsafe {
                let _ = TerminateProcess(handle, 1);
                let _ = CloseHandle(handle);
            }
        }
    }
}

struct ProcThreadAttrList {
    buf: Vec<u64>,
}

impl ProcThreadAttrList {
    fn initialize(attribute_count: u32) -> Result<Self, String> {
        let mut attr_size: usize = 0;
        unsafe {
            let _ =
                InitializeProcThreadAttributeList(None, attribute_count, Some(0), &mut attr_size);
        }
        let mut buf = vec![0u64; attr_size.max(64).div_ceil(8)];
        let attr_list = LPPROC_THREAD_ATTRIBUTE_LIST(buf.as_mut_ptr().cast());
        unsafe {
            InitializeProcThreadAttributeList(
                Some(attr_list),
                attribute_count,
                Some(0),
                &mut attr_size,
            )
            .map_err(|e| format!("InitializeProcThreadAttributeList failed: {e}"))?;
        }
        Ok(Self { buf })
    }

    fn as_raw(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        LPPROC_THREAD_ATTRIBUTE_LIST(self.buf.as_mut_ptr().cast())
    }

    fn update_attribute(
        &mut self,
        attribute: usize,
        value: *const std::ffi::c_void,
        size: usize,
    ) -> Result<(), String> {
        let attr_list = self.as_raw();
        unsafe {
            UpdateProcThreadAttribute(attr_list, 0, attribute, Some(value), size, None, None)
                .map_err(|e| format!("UpdateProcThreadAttribute failed: {e}"))
        }
    }
}

impl Drop for ProcThreadAttrList {
    fn drop(&mut self) {
        let attr_list = self.as_raw();
        unsafe {
            DeleteProcThreadAttributeList(attr_list);
        }
    }
}

struct SpawnedConPty {
    hpcon: HPCON,
    process_handle: HANDLE,
    job: Option<ProcessJobGuard>,
    writer: File,
    reader: File,
}

fn spawn_conpty_process(
    preset: &str,
    work_dir: &Path,
    cols: u16,
    rows: u16,
) -> Result<SpawnedConPty, String> {
    let cmd_line = command_for_preset(preset);
    spawn_conpty_process_with_command(&cmd_line, work_dir, cols, rows)
}

fn spawn_conpty_process_with_command(
    cmd_line: &str,
    work_dir: &Path,
    cols: u16,
    rows: u16,
) -> Result<SpawnedConPty, String> {
    let mut in_read_raw = HANDLE::default();
    let mut in_write_raw = HANDLE::default();
    unsafe {
        CreatePipe(&mut in_read_raw, &mut in_write_raw, None, 0)
            .map_err(|e| format!("CreatePipe(in) failed: {e}"))?;
    }
    let in_read = OwnedHandle::from_raw(in_read_raw);
    let in_write = OwnedHandle::from_raw(in_write_raw);

    let mut out_read_raw = HANDLE::default();
    let mut out_write_raw = HANDLE::default();
    unsafe {
        CreatePipe(&mut out_read_raw, &mut out_write_raw, None, 0)
            .map_err(|e| format!("CreatePipe(out) failed: {e}"))?;
    }
    let out_read = OwnedHandle::from_raw(out_read_raw);
    let out_write = OwnedHandle::from_raw(out_write_raw);

    let size = COORD {
        X: cols.max(10) as i16,
        Y: rows.max(4) as i16,
    };
    let hpcon_raw = unsafe { CreatePseudoConsole(size, in_read.raw(), out_write.raw(), 0) }
        .map_err(|e| format!("CreatePseudoConsole failed: {e}"))?;
    let hpcon = OwnedPseudoConsole::from_raw(hpcon_raw);

    // ConPTY duplicated its pipe ends; release the local duplicates immediately.
    drop(in_read);
    drop(out_write);

    let mut attr_list = ProcThreadAttrList::initialize(1)?;
    attr_list.update_attribute(
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
        hpcon.raw().0 as *const _,
        std::mem::size_of::<HPCON>(),
    )?;

    let mut si = STARTUPINFOEXW::default();
    si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.lpAttributeList = attr_list.as_raw();

    let job_candidate = ProcessJobGuard::new().ok();

    let mut cmd_utf16: Vec<u16> = cmd_line.encode_utf16().chain(std::iter::once(0)).collect();
    let cwd_h = HSTRING::from(work_dir.as_os_str());
    let mut pi = PROCESS_INFORMATION::default();

    unsafe {
        CreateProcessW(
            None,
            Some(PWSTR(cmd_utf16.as_mut_ptr())),
            None,
            None,
            false,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
            None,
            &cwd_h,
            &si.StartupInfo,
            &mut pi,
        )
        .map_err(|e| format!("CreateProcessW failed: {e}"))?;
    }
    drop(attr_list);

    let proc_guard = OwnedProcessGuard::from_raw(pi.hProcess);
    let thread_handle = OwnedHandle::from_raw(pi.hThread);

    // Bind the suspended child to its dedicated Job Object before its first instruction
    // runs so fast-spawning grandchildren cannot escape containment.
    let job = job_candidate.and_then(|guard| {
        guard
            .assign_raw_handle(proc_guard.raw().0)
            .ok()
            .map(|()| guard)
    });

    let prev_suspend_count = unsafe { ResumeThread(thread_handle.raw()) };
    if prev_suspend_count == u32::MAX {
        let err = std::io::Error::last_os_error();
        return Err(format!("ResumeThread failed: {err}"));
    }
    drop(thread_handle);

    let writer = unsafe { File::from_raw_handle(in_write.into_raw().0 as *mut _) };
    let reader = unsafe { File::from_raw_handle(out_read.into_raw().0 as *mut _) };
    Ok(SpawnedConPty {
        hpcon: hpcon.into_raw(),
        process_handle: proc_guard.into_raw(),
        job,
        writer,
        reader,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ElevatedHelperConfig {
    pipe_base: String,
    preset: &'static str,
    dir: String,
    cols: u16,
    rows: u16,
    auth_token: String,
}

fn parse_elevated_helper_args(args: &[String]) -> Result<ElevatedHelperConfig, String> {
    let mut pipe_base: Option<String> = None;
    let mut preset: Option<String> = None;
    let mut dir: Option<String> = None;
    let mut cols: Option<u16> = None;
    let mut rows: Option<u16> = None;
    let mut auth_token: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--elevated-pty-helper" => {
                i += 1;
            }
            "--pipe" => {
                if pipe_base.is_some() {
                    return Err("duplicate --pipe flag".to_string());
                }
                if i + 1 >= args.len() {
                    return Err("missing value for --pipe".to_string());
                }
                pipe_base = Some(args[i + 1].clone());
                i += 2;
            }
            "--preset" => {
                if preset.is_some() {
                    return Err("duplicate --preset flag".to_string());
                }
                if i + 1 >= args.len() {
                    return Err("missing value for --preset".to_string());
                }
                preset = Some(args[i + 1].clone());
                i += 2;
            }
            "--dir" => {
                if dir.is_some() {
                    return Err("duplicate --dir flag".to_string());
                }
                if i + 1 >= args.len() {
                    return Err("missing value for --dir".to_string());
                }
                dir = Some(args[i + 1].clone());
                i += 2;
            }
            "--cols" => {
                if cols.is_some() {
                    return Err("duplicate --cols flag".to_string());
                }
                if i + 1 >= args.len() {
                    return Err("missing value for --cols".to_string());
                }
                let parsed = args[i + 1]
                    .parse::<u16>()
                    .map_err(|_| "invalid --cols value".to_string())?;
                cols = Some(parsed);
                i += 2;
            }
            "--rows" => {
                if rows.is_some() {
                    return Err("duplicate --rows flag".to_string());
                }
                if i + 1 >= args.len() {
                    return Err("missing value for --rows".to_string());
                }
                let parsed = args[i + 1]
                    .parse::<u16>()
                    .map_err(|_| "invalid --rows value".to_string())?;
                rows = Some(parsed);
                i += 2;
            }
            "--auth" => {
                if auth_token.is_some() {
                    return Err("duplicate --auth flag".to_string());
                }
                if i + 1 >= args.len() {
                    return Err("missing value for --auth".to_string());
                }
                auth_token = Some(args[i + 1].clone());
                i += 2;
            }
            other if i == 0 && !other.starts_with("--") => {
                // Skip argv[0] executable path when std::env::args() is passed directly.
                i += 1;
            }
            other => {
                return Err(format!("unexpected argument: {other}"));
            }
        }
    }
    let pipe_base = pipe_base.ok_or_else(|| "missing --pipe".to_string())?;
    if !pipe_base.starts_with(r"\\.\pipe\") || pipe_base.len() <= r"\\.\pipe\".len() {
        return Err("invalid --pipe path".to_string());
    }
    let auth_token = auth_token.ok_or_else(|| "missing --auth".to_string())?;
    if auth_token.is_empty() {
        return Err("empty --auth token".to_string());
    }
    let preset = validate_elevated_preset(preset.as_deref().unwrap_or("shell"))?;
    Ok(ElevatedHelperConfig {
        pipe_base,
        preset,
        dir: dir.unwrap_or_default(),
        cols: cols.unwrap_or(100),
        rows: rows.unwrap_or(30),
        auth_token,
    })
}

/// Entrypoint for the hidden elevated ConPTY helper (`syki.exe --elevated-pty-helper ...`).
pub fn run_elevated_pty_helper(args: &[String]) -> i32 {
    let Ok(cfg) = parse_elevated_helper_args(args) else {
        return 1;
    };
    run_elevated_pty_helper_inner(
        &cfg.pipe_base,
        cfg.preset,
        &cfg.dir,
        cfg.cols,
        cfg.rows,
        &cfg.auth_token,
    )
}

fn run_elevated_pty_helper_inner(
    pipe_base: &str,
    preset: &str,
    dir: &str,
    cols: u16,
    rows: u16,
    auth_token: &str,
) -> i32 {
    let Ok(ctrl_file) = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OVERLAPPED.0)
        .open(format!("{pipe_base}-in"))
    else {
        return 2;
    };
    let mut ctrl_reader =
        OverlappedPipeHandle::from_raw(HANDLE(ctrl_file.into_raw_handle() as *mut _));
    let Ok(mut data_writer) = OpenOptions::new()
        .write(true)
        .open(format!("{pipe_base}-out"))
    else {
        return 3;
    };
    if write_auth_handshake(&mut data_writer, auth_token).is_err() {
        return 5;
    }
    if verify_auth_handshake(&mut ctrl_reader, auth_token).is_err() {
        return 6;
    }

    let work_dir = resolve_work_dir(dir);
    let Ok(spawned) = spawn_conpty_process(preset, &work_dir, cols, rows) else {
        return 4;
    };
    let proc_raw = spawned.process_handle.0 as isize;
    let mut pty_writer = spawned.writer;
    let mut pty_reader = spawned.reader;

    let Ok(stop_event) = OwnedEvent::new_manual_reset() else {
        let mut cleanup = LocalConPtyHandles {
            hpcon: Some(spawned.hpcon.0),
            process_handle: Some(proc_raw),
            job: spawned.job,
        };
        cleanup.close_all();
        return 7;
    };
    let stop_event = Arc::new(stop_event);

    let handles = Arc::new(Mutex::new(LocalConPtyHandles {
        hpcon: Some(spawned.hpcon.0),
        process_handle: Some(proc_raw),
        job: spawned.job,
    }));

    let handles_waiter = Arc::clone(&handles);
    let stop_event_waiter = Arc::clone(&stop_event);
    let waiter = std::thread::spawn(move || {
        let exit_code = wait_and_cleanup_conpty_process(proc_raw, Some(&handles_waiter), || {});
        stop_event_waiter.signal();
        exit_code
    });

    let stop_event_pump = Arc::clone(&stop_event);
    let pump = std::thread::spawn(move || -> Option<File> {
        let mut buf = [0u8; 4096];
        loop {
            match pty_reader.read(&mut buf) {
                Ok(0) | Err(_) => return Some(data_writer),
                Ok(n) => {
                    if write_ctrl_frame(&mut data_writer, OUT_TAG_DATA, &buf[..n]).is_err() {
                        stop_event_pump.signal();
                        return None;
                    }
                }
            }
        }
    });

    let mut cancellable_ctrl = CancellablePipeReader::new(&ctrl_reader, &stop_event);
    while !stop_event.is_signaled() {
        let Ok(Some((tag, payload))) = read_ctrl_frame(&mut cancellable_ctrl) else {
            break;
        };
        match tag {
            CTRL_TAG_STDIN => {
                if pty_writer.write_all(&payload).is_err() || pty_writer.flush().is_err() {
                    break;
                }
            }
            CTRL_TAG_RESIZE if payload.len() >= 4 => {
                let c = u16::from_le_bytes([payload[0], payload[1]]).max(10) as i16;
                let r = u16::from_le_bytes([payload[2], payload[3]]).max(4) as i16;
                let guard = handles
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(hpcon_raw) = guard.hpcon {
                    let _ = unsafe { ResizePseudoConsole(HPCON(hpcon_raw), COORD { X: c, Y: r }) };
                }
            }
            CTRL_TAG_CLOSE => break,
            _ => {}
        }
    }

    drop(pty_writer);
    {
        let mut guard = handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(job) = guard.job.take() {
            job.terminate(1);
        }
        if let Some(hproc_raw) = guard.process_handle {
            unsafe {
                let _ = TerminateProcess(HANDLE(hproc_raw as *mut _), 1);
            }
        }
        if let Some(hpcon_raw) = guard.hpcon.take() {
            unsafe {
                ClosePseudoConsole(HPCON(hpcon_raw));
            }
        }
    }

    let exit_code = waiter.join().unwrap_or(0);
    if let Ok(Some(mut data_writer)) = pump.join() {
        let _ = write_ctrl_frame(&mut data_writer, OUT_TAG_EXIT, &exit_code.to_le_bytes());
    }
    0
}

fn resolve_work_dir(dir: &str) -> PathBuf {
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    syki_core::pty_helpers::resolve_work_dir(dir, home.as_deref(), |p| {
        crate::dialogs::validate_local_path(p).is_ok()
    })
}

fn path_env_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default()
}

fn find_exact_exe_in_dirs(exe_name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn format_exe_arg(exe: &Path) -> String {
    let raw = exe.to_string_lossy();
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || c == '"') {
        quote_windows_arg(&raw)
    } else {
        raw.into_owned()
    }
}

fn resolve_ps_exe_in_env(
    program_files: Option<&Path>,
    system_root: Option<&Path>,
    path_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(pf) = program_files {
        let pwsh = pf
            .join(concat!("Power", "Shell"))
            .join("7")
            .join("pwsh.exe");
        if pwsh.is_file() {
            return Some(pwsh);
        }
    }
    if let Some(pwsh) = find_exact_exe_in_dirs("pwsh.exe", path_dirs) {
        return Some(pwsh);
    }
    if let Some(ps) = find_exact_exe_in_dirs(concat!("power", "shell.exe"), path_dirs) {
        return Some(ps);
    }
    if let Some(sr) = system_root {
        let ps = sr
            .join("System32")
            .join(concat!("WindowsPower", "Shell"))
            .join("v1.0")
            .join(concat!("power", "shell.exe"));
        if ps.is_file() {
            return Some(ps);
        }
    }
    None
}

fn resolve_ps_exe_path() -> Option<PathBuf> {
    let pf = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let sr = std::env::var_os("SystemRoot").map(PathBuf::from);
    let dirs = path_env_dirs();
    resolve_ps_exe_in_env(pf.as_deref(), sr.as_deref(), &dirs)
}

fn resolve_ps_exe() -> PathBuf {
    resolve_ps_exe_path().unwrap_or_else(|| PathBuf::from(concat!("power", "shell.exe")))
}

fn resolve_cmd_exe_in_env(
    comspec: Option<&Path>,
    system_root: Option<&Path>,
    path_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if find_exact_exe_in_dirs("cmd.exe", path_dirs).is_some() {
        return Some(PathBuf::from("cmd.exe"));
    }
    if let Some(cs) = comspec {
        if cs.is_file() {
            return Some(cs.to_path_buf());
        }
    }
    if let Some(sr) = system_root {
        let cmd = sr.join("System32").join("cmd.exe");
        if cmd.is_file() {
            return Some(cmd);
        }
    }
    None
}

fn resolve_cmd_exe_path() -> Option<PathBuf> {
    let comspec = std::env::var_os("ComSpec").map(PathBuf::from);
    let sr = std::env::var_os("SystemRoot").map(PathBuf::from);
    let dirs = path_env_dirs();
    resolve_cmd_exe_in_env(comspec.as_deref(), sr.as_deref(), &dirs)
}

fn resolve_cmd_exe() -> PathBuf {
    resolve_cmd_exe_path().unwrap_or_else(|| PathBuf::from("cmd.exe"))
}

fn command_for_preset_with_shells(preset: &str, cmd_exe: &Path, ps_exe: &Path) -> String {
    let cmd = format_exe_arg(cmd_exe);
    match preset.trim().to_ascii_lowercase().as_str() {
        "cc" | "claude" | "claude-code" => format!("{cmd} /k claude"),
        "codex" => format!("{cmd} /k codex"),
        "agy" | "antigravity" => format!("{cmd} /k agy"),
        "gemini" => format!("{cmd} /k gemini"),
        "cmd" => cmd,
        _ => format!("{} -NoLogo", format_exe_arg(ps_exe)),
    }
}

fn command_for_preset(preset: &str) -> String {
    command_for_preset_with_shells(preset, &resolve_cmd_exe(), &resolve_ps_exe())
}

fn has_command_in_dirs(cmd: &str, dirs: &[PathBuf], pathext: &[String]) -> bool {
    let has_ext = Path::new(cmd).extension().is_some();
    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if has_ext {
            if dir.join(cmd).is_file() {
                return true;
            }
            continue;
        }
        if dir.join(cmd).is_file() {
            return true;
        }
        for ext in pathext {
            if ext.is_empty() {
                continue;
            }
            let candidate = if ext.starts_with('.') {
                format!("{cmd}{ext}")
            } else {
                format!("{cmd}.{ext}")
            };
            if dir.join(candidate).is_file() {
                return true;
            }
        }
    }
    false
}

const AVAILABLE_PRESETS_CACHE_TTL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
struct AvailablePresetsCacheKey {
    path: Option<OsString>,
    pathext: Option<OsString>,
}

struct CachedAvailablePresets {
    key: AvailablePresetsCacheKey,
    computed_at: Instant,
    value: Value,
}

fn available_presets_cache() -> &'static Mutex<Option<CachedAvailablePresets>> {
    static CACHE: OnceLock<Mutex<Option<CachedAvailablePresets>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn parse_pathext_env(pathext_raw: Option<&OsString>) -> Vec<String> {
    let raw = pathext_raw
        .and_then(|v| v.to_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD;.PS1".to_string());
    raw.split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn compute_available_presets(key: &AvailablePresetsCacheKey) -> Value {
    let dirs: Vec<PathBuf> = key
        .path
        .as_deref()
        .map(|p| std::env::split_paths(p).collect())
        .unwrap_or_default();
    let pathext = parse_pathext_env(key.pathext.as_ref());
    let pf = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let sr = std::env::var_os("SystemRoot").map(PathBuf::from);
    let comspec = std::env::var_os("ComSpec").map(PathBuf::from);

    let mut presets: Vec<syki_core::pty_helpers::PtyPresetInfo> =
        syki_core::pty_helpers::ai_preset_entries(
            has_command_in_dirs("claude", &dirs, &pathext),
            has_command_in_dirs("codex", &dirs, &pathext),
            has_command_in_dirs("agy", &dirs, &pathext),
        )
        .into_iter()
        .collect();
    presets.push(syki_core::pty_helpers::PtyPresetInfo {
        id: "shell",
        label: "PS",
        short: "ps",
        available: resolve_ps_exe_in_env(pf.as_deref(), sr.as_deref(), &dirs).is_some(),
    });
    presets.push(syki_core::pty_helpers::PtyPresetInfo {
        id: "cmd",
        label: "CMD",
        short: "cmd",
        available: resolve_cmd_exe_in_env(comspec.as_deref(), sr.as_deref(), &dirs).is_some(),
    });
    serde_json::to_value(presets).unwrap_or_else(|_| json!([]))
}

fn available_presets_cached_with<F>(
    cache: &Mutex<Option<CachedAvailablePresets>>,
    key: AvailablePresetsCacheKey,
    now: Instant,
    ttl: Duration,
    compute: F,
) -> Value
where
    F: FnOnce() -> Value,
{
    if let Ok(guard) = cache.lock() {
        if let Some(entry) = guard.as_ref() {
            if entry.key == key && now.saturating_duration_since(entry.computed_at) < ttl {
                return entry.value.clone();
            }
        }
    }
    let value = compute();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(CachedAvailablePresets {
            key,
            computed_at: now,
            value: value.clone(),
        });
    }
    value
}

pub fn available_presets() -> Value {
    let key = AvailablePresetsCacheKey {
        path: std::env::var_os("PATH"),
        pathext: std::env::var_os("PATHEXT"),
    };
    available_presets_cached_with(
        available_presets_cache(),
        key.clone(),
        Instant::now(),
        AVAILABLE_PRESETS_CACHE_TTL,
        || compute_available_presets(&key),
    )
}

/// Detects the primary verification/test command for `dir`.
pub fn detect_project_gate(dir: &Path) -> &'static str {
    syki_core::pty_helpers::detect_project_gate(dir, |p| {
        crate::dialogs::validate_local_path(p).is_ok()
    })
}

/// Creates an isolated Git worktree if `dir` is a Git repository; otherwise returns `dir`.
pub fn prepare_worktree(dir: &str, id: &str) -> Value {
    let base = resolve_work_dir(dir);
    let safe_id: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let wt_name = if safe_id.is_empty() { "wt" } else { &safe_id };
    let wt_path = base.join(".worktrees").join(wt_name);

    let out = Command::new("git")
        .args([
            "-C",
            &base.to_string_lossy(),
            "rev-parse",
            "--is-inside-work-tree",
        ])
        .output();
    let is_git = out
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true")
        .unwrap_or(false);
    if !is_git {
        return json!({ "ok": true, "worktreePath": base.to_string_lossy(), "isWorktree": false });
    }

    if !wt_path.exists() {
        let _ = std::fs::create_dir_all(wt_path.parent().unwrap_or(&base));
        let branch = format!("syki/{wt_name}");
        let add = Command::new("git")
            .args([
                "-C",
                &base.to_string_lossy(),
                "worktree",
                "add",
                "-B",
                &branch,
                &wt_path.to_string_lossy(),
            ])
            .output();
        if add.map(|o| o.status.success()).unwrap_or(false) {
            return json!({ "ok": true, "worktreePath": wt_path.to_string_lossy(), "isWorktree": true });
        }
    } else {
        return json!({ "ok": true, "worktreePath": wt_path.to_string_lossy(), "isWorktree": true });
    }

    json!({ "ok": true, "worktreePath": base.to_string_lossy(), "isWorktree": false })
}

pub fn suggest_dirs(active_path: Option<&str>) -> Vec<SuggestedDir> {
    let cwd = std::env::current_dir().ok();
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    syki_core::pty_helpers::suggest_dirs(active_path, cwd.as_deref(), home.as_deref(), |p| {
        crate::dialogs::validate_local_path(p).is_ok()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[test]
    fn detect_project_gate_identifies_cargo_npm_go_python() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-gate-{nanos}"));
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(detect_project_gate(&root), "");

        std::fs::write(root.join("Cargo.toml"), "[package]").unwrap();
        assert_eq!(detect_project_gate(&root), "cargo test");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn detect_project_gate_rejects_unc_and_device_paths() {
        for bad in [
            "",
            "   ",
            r"\\127.0.0.1\share",
            "//127.0.0.1/share",
            r"\\?\C:\test",
            r"\\.\pipe\syki",
            r"\??\C:\test",
            r"C:\project:stream",
            "C:\\project\0bad",
        ] {
            assert_eq!(
                detect_project_gate(Path::new(bad)),
                "",
                "expected detect_project_gate to reject invalid path {bad:?}"
            );
        }
    }

    #[test]
    fn conpty_starts_writes_echos_and_closes() {
        let mgr = PtyManager::new();
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let started = mgr
            .start_session_with_size_and_guard(
                "test-pty",
                "cmd",
                ".",
                "Test Shell",
                100,
                30,
                Some(Arc::new(move |ev| {
                    let _ = tx.send(ev);
                })),
                None,
            )
            .expect("start ConPTY");
        assert_eq!(started["id"], "test-pty");

        std::thread::sleep(Duration::from_millis(500));
        mgr.write("test-pty", "echo SYKI_PTY_OK\r\n")
            .expect("ptyWrite");
        mgr.resize("test-pty", 80, 24).expect("ptyResize");

        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        let mut combined = String::new();
        while std::time::Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
                if ev.topic == "pty:data" {
                    if let Some(b64) = ev.payload["b64"].as_str() {
                        if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                            combined.push_str(&String::from_utf8_lossy(&bytes));
                            if combined.contains("SYKI_PTY_OK") {
                                break;
                            }
                        }
                    }
                }
            }
        }
        assert!(combined.contains("SYKI_PTY_OK"), "got output: {combined}");
        assert!(mgr.close("test-pty"));
    }

    fn wait_for_pty_exit(rx: &mpsc::Receiver<RpcEvent>, expected_id: &str, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(100)) {
                if ev.topic == "pty:exit" && ev.payload["id"].as_str() == Some(expected_id) {
                    return;
                }
            }
        }
        panic!("timed out waiting for pty:exit for session {expected_id}");
    }

    fn assert_local_handles_cleared(session: &PtySession) {
        assert!(
            session.closed.load(Ordering::Acquire),
            "expected session to be marked closed"
        );
        match &session.backend {
            PtyBackend::Local { handles, .. } => {
                let guard = handles.lock().expect("pty handles mutex");
                assert!(
                    guard.hpcon.is_none(),
                    "expected hpcon to be cleared after teardown"
                );
                assert!(
                    guard.process_handle.is_none(),
                    "expected process_handle to be cleared after teardown"
                );
                assert!(
                    guard.job.is_none(),
                    "expected Job Object guard to be cleared after teardown"
                );
            }
            PtyBackend::ElevatedBridge { .. } => panic!("expected Local backend"),
        }
    }

    #[test]
    fn conpty_natural_exit_clears_handles_and_removes_session() {
        let mgr = PtyManager::new();
        let (tx, rx) = mpsc::channel::<RpcEvent>();
        mgr.start_session_with_size_and_guard(
            "exit-pty",
            "cmd",
            ".",
            "Exit Test",
            80,
            24,
            Some(Arc::new(move |ev| {
                let _ = tx.send(ev);
            })),
            None,
        )
        .expect("start ConPTY");

        let session = mgr
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get("exit-pty")
            .cloned()
            .expect("session present");

        std::thread::sleep(Duration::from_millis(300));
        if let Err(err) = mgr.write("exit-pty", "exit\r\n") {
            assert!(
                session.closed.load(Ordering::Acquire),
                "write exit failed while session still open: {err}"
            );
        }

        wait_for_pty_exit(&rx, "exit-pty", Duration::from_secs(10));
        assert_local_handles_cleared(&session);
        assert!(!mgr.close("exit-pty"));
        assert!(mgr.list_sessions().as_array().unwrap().is_empty());
    }

    #[test]
    fn conpty_concurrent_resize_and_close_is_race_free() {
        let mgr = Arc::new(PtyManager::new());
        let (tx, rx) = mpsc::channel::<RpcEvent>();
        mgr.start_session_with_size_and_guard(
            "race-pty",
            "cmd",
            ".",
            "Race Test",
            80,
            24,
            Some(Arc::new(move |ev| {
                let _ = tx.send(ev);
            })),
            None,
        )
        .expect("start ConPTY");

        let session = mgr
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get("race-pty")
            .cloned()
            .expect("session present");

        let barrier = Arc::new(std::sync::Barrier::new(5));
        let mut resize_threads = Vec::new();
        for t in 0..3u16 {
            let mgr_c = Arc::clone(&mgr);
            let bar_c = Arc::clone(&barrier);
            resize_threads.push(std::thread::spawn(move || {
                bar_c.wait();
                for i in 0..40u16 {
                    let _ = mgr_c.resize("race-pty", 80 + ((i + t) % 20), 24 + (i % 8));
                }
            }));
        }

        let mut close_threads = Vec::new();
        for _ in 0..2 {
            let mgr_c = Arc::clone(&mgr);
            let bar_c = Arc::clone(&barrier);
            close_threads.push(std::thread::spawn(move || {
                bar_c.wait();
                mgr_c.close("race-pty")
            }));
        }

        for h in resize_threads {
            h.join().expect("resize thread panicked");
        }
        let closed_count: usize = close_threads
            .into_iter()
            .map(|h| h.join().expect("close thread panicked"))
            .filter(|&closed| closed)
            .count();
        assert_eq!(closed_count, 1, "exactly one close call should succeed");

        wait_for_pty_exit(&rx, "race-pty", Duration::from_secs(10));
        assert_local_handles_cleared(&session);
        assert!(mgr.resize("race-pty", 80, 24).is_err());
    }

    #[test]
    fn conpty_explicit_id_reuse_closes_previous_and_preserves_new_session() {
        let mgr = PtyManager::new();
        let (tx1, rx1) = mpsc::channel::<RpcEvent>();
        mgr.start_session_with_size_and_guard(
            "reuse-pty",
            "cmd",
            ".",
            "First",
            80,
            24,
            Some(Arc::new(move |ev| {
                let _ = tx1.send(ev);
            })),
            None,
        )
        .expect("start first ConPTY");

        let first = mgr
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get("reuse-pty")
            .cloned()
            .expect("first session present");

        let (tx2, rx2) = mpsc::channel::<RpcEvent>();
        mgr.start_session_with_size_and_guard(
            "reuse-pty",
            "cmd",
            ".",
            "Second",
            80,
            24,
            Some(Arc::new(move |ev| {
                let _ = tx2.send(ev);
            })),
            None,
        )
        .expect("start second ConPTY");

        let second = mgr
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get("reuse-pty")
            .cloned()
            .expect("second session present");
        assert!(!Arc::ptr_eq(&first, &second));

        // First session's reader thread exits and must NOT remove the second session.
        wait_for_pty_exit(&rx1, "reuse-pty", Duration::from_secs(10));
        assert_local_handles_cleared(&first);

        let current = mgr
            .sessions
            .lock()
            .expect("pty sessions mutex")
            .get("reuse-pty")
            .cloned()
            .expect("second session must remain registered");
        assert!(Arc::ptr_eq(&current, &second));

        std::thread::sleep(Duration::from_millis(300));
        mgr.resize("reuse-pty", 90, 26)
            .expect("second session should still resize");
        mgr.write("reuse-pty", "echo SYKI_REUSE_ALIVE\r\n")
            .expect("second session should still accept writes");

        let deadline = Instant::now() + Duration::from_secs(6);
        let mut combined = String::new();
        while Instant::now() < deadline {
            if let Ok(ev) = rx2.recv_timeout(Duration::from_millis(200)) {
                if ev.topic == "pty:data" {
                    if let Some(b64) = ev.payload["b64"].as_str() {
                        if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                            combined.push_str(&String::from_utf8_lossy(&bytes));
                            if combined.contains("SYKI_REUSE_ALIVE") {
                                break;
                            }
                        }
                    }
                }
            }
        }
        assert!(
            combined.contains("SYKI_REUSE_ALIVE"),
            "second session output missing marker: {combined}"
        );

        assert!(mgr.close("reuse-pty"));
        wait_for_pty_exit(&rx2, "reuse-pty", Duration::from_secs(10));
        assert_local_handles_cleared(&second);
    }

    #[test]
    fn conpty_manager_drop_closes_active_sessions() {
        let (tx, rx) = mpsc::channel::<RpcEvent>();
        let session = {
            let mgr = PtyManager::new();
            mgr.start_session_with_size_and_guard(
                "drop-pty",
                "cmd",
                ".",
                "Drop Test",
                80,
                24,
                Some(Arc::new(move |ev| {
                    let _ = tx.send(ev);
                })),
                None,
            )
            .expect("start ConPTY");

            let session = mgr
                .sessions
                .lock()
                .expect("pty sessions mutex")
                .get("drop-pty")
                .cloned()
                .expect("session present");
            session
        };

        wait_for_pty_exit(&rx, "drop-pty", Duration::from_secs(10));
        assert_local_handles_cleared(&session);
    }

    fn make_mock_closed_local_session(id: &str) -> Arc<PtySession> {
        let file = OpenOptions::new()
            .write(true)
            .open("NUL")
            .expect("open NUL mock writer");
        Arc::new(PtySession {
            id: id.to_string(),
            preset: "shell".to_string(),
            dir: String::new(),
            label: Mutex::new(id.to_string()),
            cli_session_id: String::new(),
            backend: PtyBackend::Local {
                handles: Mutex::new(LocalConPtyHandles {
                    hpcon: None,
                    process_handle: None,
                    job: None,
                }),
                writer: Mutex::new(file),
            },
            history: Arc::new(Mutex::new(VecDeque::new())),
            closed: Arc::new(AtomicBool::new(false)),
            task_guard: Mutex::new(None),
        })
    }

    #[test]
    fn local_handles_resize_returns_closed_session_error_when_hpcon_missing() {
        let mgr = PtyManager::new();
        let session = make_mock_closed_local_session("closed-resize");
        mgr.sessions
            .lock()
            .expect("pty sessions mutex")
            .insert("closed-resize".to_string(), session);

        let err = mgr
            .resize("closed-resize", 80, 24)
            .expect_err("resize must fail when hpcon is None");
        assert!(
            err.contains("closed"),
            "expected closed-session error message, got: {err}"
        );
    }

    #[test]
    fn session_map_remove_if_current_preserves_replaced_session() {
        let sessions: Mutex<HashMap<String, Arc<PtySession>>> = Mutex::new(HashMap::new());
        let first = make_mock_closed_local_session("shared");
        let second = make_mock_closed_local_session("shared");
        sessions
            .lock()
            .unwrap()
            .insert("shared".to_string(), Arc::clone(&second));

        remove_session_if_current(&sessions, "shared", &first);
        let kept = sessions
            .lock()
            .unwrap()
            .get("shared")
            .cloned()
            .expect("newer session must not be removed by stale Arc");
        assert!(Arc::ptr_eq(&kept, &second));

        remove_session_if_current(&sessions, "shared", &second);
        assert!(sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn session_manager_drop_closes_and_drains_all_sessions() {
        let s1 = make_mock_closed_local_session("s1");
        let s2 = make_mock_closed_local_session("s2");
        {
            let mgr = PtyManager::new();
            let mut guard = mgr.sessions.lock().unwrap();
            guard.insert("s1".to_string(), Arc::clone(&s1));
            guard.insert("s2".to_string(), Arc::clone(&s2));
        }
        assert!(s1.closed.load(Ordering::Acquire));
        assert!(s2.closed.load(Ordering::Acquire));
    }

    #[test]
    fn command_for_preset_maps_agent_presets() {
        assert_eq!(command_for_preset("agy"), "cmd.exe /k agy");
        assert_eq!(command_for_preset("cc"), "cmd.exe /k claude");
        assert_eq!(command_for_preset("claude-code"), "cmd.exe /k claude");
        assert_eq!(command_for_preset("codex"), "cmd.exe /k codex");
        assert_eq!(command_for_preset("gemini"), "cmd.exe /k gemini");
        assert_eq!(command_for_preset("cmd"), "cmd.exe");
        assert!(command_for_preset("shell").ends_with("-NoLogo"));
        assert!(command_for_preset("ps").ends_with("-NoLogo"));
    }

    #[test]
    fn has_command_in_dirs_resolves_pathext_and_available_presets_shape() {
        let dir = std::env::temp_dir().join(format!("syki-pty-cmd-test-{}", generate_token()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("claude.cmd"), b"@echo off\r\n").unwrap();
        let exts = vec![".EXE".to_string(), ".CMD".to_string()];
        assert!(has_command_in_dirs(
            "claude",
            std::slice::from_ref(&dir),
            &exts
        ));
        assert!(has_command_in_dirs(
            "claude.cmd",
            std::slice::from_ref(&dir),
            &exts
        ));
        assert!(!has_command_in_dirs(
            "codex",
            std::slice::from_ref(&dir),
            &exts
        ));
        let _ = std::fs::remove_dir_all(&dir);

        let presets = available_presets();
        let arr = presets.as_array().expect("presets array");
        assert_eq!(arr.len(), 5);
        assert!(arr
            .iter()
            .any(|p| p["id"] == "shell" && p["available"] == true));
        assert!(arr
            .iter()
            .any(|p| p["id"] == "cmd" && p["available"] == true));
    }

    #[test]
    fn available_presets_cache_hits_and_invalidates_on_path_pathext_or_ttl() {
        let dir_with_claude =
            std::env::temp_dir().join(format!("syki-pty-cache-a-{}", generate_token()));
        let dir_empty = std::env::temp_dir().join(format!("syki-pty-cache-b-{}", generate_token()));
        std::fs::create_dir_all(&dir_with_claude).unwrap();
        std::fs::create_dir_all(&dir_empty).unwrap();
        std::fs::write(dir_with_claude.join("claude.cmd"), b"@echo off\r\n").unwrap();

        let cache = Mutex::new(None);
        let t0 = Instant::now();
        let ttl = Duration::from_secs(5);
        let mut scans = 0usize;

        let key_with_claude = AvailablePresetsCacheKey {
            path: Some(dir_with_claude.as_os_str().to_os_string()),
            pathext: Some(OsString::from(".EXE;.CMD")),
        };

        // 1. Cold scan populates cache
        let v1 = available_presets_cached_with(&cache, key_with_claude.clone(), t0, ttl, || {
            scans += 1;
            compute_available_presets(&key_with_claude)
        });
        assert_eq!(scans, 1);
        assert!(v1
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "cc" && p["available"] == true));

        // 2. Second call within TTL with same PATH/PATHEXT hits cache without rescanning
        let v2 = available_presets_cached_with(
            &cache,
            key_with_claude.clone(),
            t0 + Duration::from_secs(2),
            ttl,
            || {
                scans += 1;
                compute_available_presets(&key_with_claude)
            },
        );
        assert_eq!(scans, 1);
        assert_eq!(v1, v2);

        // 3. Changing PATH invalidates cache immediately even within TTL
        let key_empty = AvailablePresetsCacheKey {
            path: Some(dir_empty.as_os_str().to_os_string()),
            pathext: Some(OsString::from(".EXE;.CMD")),
        };
        let v3 = available_presets_cached_with(
            &cache,
            key_empty.clone(),
            t0 + Duration::from_secs(3),
            ttl,
            || {
                scans += 1;
                compute_available_presets(&key_empty)
            },
        );
        assert_eq!(scans, 2);
        assert!(v3
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "cc" && p["available"] == false));

        // 4. Changing PATHEXT invalidates cache immediately
        let key_pathext_changed = AvailablePresetsCacheKey {
            path: Some(dir_with_claude.as_os_str().to_os_string()),
            pathext: Some(OsString::from(".EXE")),
        };
        let v4 = available_presets_cached_with(
            &cache,
            key_pathext_changed.clone(),
            t0 + Duration::from_secs(3),
            ttl,
            || {
                scans += 1;
                compute_available_presets(&key_pathext_changed)
            },
        );
        assert_eq!(scans, 3);
        assert!(v4
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == "cc" && p["available"] == false));

        // 5. Advancing past TTL invalidates cache and triggers rescan
        let _v5 = available_presets_cached_with(
            &cache,
            key_pathext_changed.clone(),
            t0 + Duration::from_secs(3) + ttl,
            ttl,
            || {
                scans += 1;
                compute_available_presets(&key_pathext_changed)
            },
        );
        assert_eq!(scans, 4);

        let _ = std::fs::remove_dir_all(&dir_with_claude);
        let _ = std::fs::remove_dir_all(&dir_empty);
    }

    fn create_test_named_pipe(
        pipe_name: &str,
        open_mode: windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES,
        buf_size: u32,
        pipe_sec: &CurrentUserPipeSecurity,
    ) -> HANDLE {
        let sa = pipe_sec.as_security_attributes();
        let h = unsafe {
            CreateNamedPipeW(
                &HSTRING::from(pipe_name),
                open_mode,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                buf_size,
                buf_size,
                0,
                Some(&sa),
            )
        };
        assert_ne!(h, INVALID_HANDLE_VALUE);
        h
    }

    fn spawn_test_elevated_bridge_in_dir(
        prefix: &str,
        overlapped: bool,
        dir: &str,
    ) -> (String, HANDLE, HANDLE, std::thread::JoinHandle<i32>) {
        let pipe_nonce = generate_token();
        let auth_token = generate_token();
        let pipe_base = format!(r"\\.\pipe\{prefix}-{pipe_nonce}");
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
        let extra = if overlapped {
            FILE_FLAG_OVERLAPPED
        } else {
            windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(0)
        };
        let in_h = create_test_named_pipe(
            &format!("{pipe_base}-in"),
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | extra,
            65536,
            &pipe_sec,
        );
        let out_h = create_test_named_pipe(
            &format!("{pipe_base}-out"),
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | extra,
            65536,
            &pipe_sec,
        );
        let base_clone = pipe_base.clone();
        let auth_clone = auth_token.clone();
        let dir_owned = dir.to_string();
        let helper = std::thread::spawn(move || {
            run_elevated_pty_helper_inner(&base_clone, "cmd", &dir_owned, 80, 24, &auth_clone)
        });
        (auth_token, in_h, out_h, helper)
    }

    fn spawn_test_elevated_bridge(
        prefix: &str,
        overlapped: bool,
    ) -> (String, HANDLE, HANDLE, std::thread::JoinHandle<i32>) {
        spawn_test_elevated_bridge_in_dir(prefix, overlapped, ".")
    }

    fn create_test_elevated_session(
        id: &str,
        ctrl_w: OverlappedPipeHandle,
        guard: &crate::host_lifecycle::ActiveTaskGuard,
    ) -> Arc<PtySession> {
        Arc::new(PtySession {
            id: id.to_string(),
            preset: "cmd".to_string(),
            dir: String::new(),
            label: Mutex::new("Admin cmd".to_string()),
            cli_session_id: String::new(),
            backend: PtyBackend::ElevatedBridge {
                ctrl_writer: Mutex::new(Some(ctrl_w)),
            },
            history: Arc::new(Mutex::new(VecDeque::new())),
            closed: Arc::new(AtomicBool::new(false)),
            task_guard: Mutex::new(Some(guard.acquire())),
        })
    }

    fn assert_mock_elevated_output_loop_exit(
        pipe_prefix: &str,
        session_id: &str,
        wire: Vec<u8>,
        expected_code: u64,
    ) {
        let pipe_nonce = generate_token();
        let pipe_name = format!(r"\\.\pipe\{pipe_prefix}-{pipe_nonce}");
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
        let in_h = create_test_named_pipe(
            &pipe_name,
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            4096,
            &pipe_sec,
        );
        let pipe_name_client = pipe_name.clone();
        let client = std::thread::spawn(move || {
            let _ = OpenOptions::new().read(true).open(&pipe_name_client);
        });
        connect_named_pipe_with_deadline(in_h, Instant::now() + Duration::from_secs(5))
            .expect("connect mock ctrl pipe");
        let _ = client.join();

        let mgr = PtyManager::new();
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let session =
            create_test_elevated_session(session_id, OverlappedPipeHandle::from_raw(in_h), &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert(session_id.to_string(), Arc::clone(&session));
        assert_eq!(guard.active_count(), 1);

        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_tx = Arc::clone(&events);
        let sender: EventSender = Arc::new(move |ev| {
            events_tx.lock().unwrap().push(ev);
        });

        run_elevated_session_lifecycle(
            std::io::Cursor::new(wire),
            session_id.to_string(),
            Arc::clone(&mgr.sessions),
            Arc::clone(&mgr.recent_sessions),
            mgr.recent_sessions_path.clone(),
            Arc::clone(&session),
            Some(sender),
        );

        assert!(session.closed.load(Ordering::Acquire));
        assert!(!guard.is_active());
        assert_eq!(guard.active_count(), 0);
        assert!(mgr.list_sessions().as_array().unwrap().is_empty());

        let evs = events.lock().unwrap();
        let exit_ev = evs
            .iter()
            .find(|ev| ev.topic == "pty:exit")
            .expect("expected pty:exit event");
        assert_eq!(exit_ev.payload["id"], session_id);
        assert_eq!(exit_ev.payload["code"], expected_code);
    }

    #[test]
    fn elevated_bridge_streams_conpty_output_and_resize_over_named_pipes() {
        let (auth_token, in_h, out_h, helper) = spawn_test_elevated_bridge("syki-test-elev", false);

        unsafe {
            let _ = ConnectNamedPipe(in_h, None);
            let _ = ConnectNamedPipe(out_h, None);
        }

        let mut ctrl_w = unsafe { File::from_raw_handle(in_h.0 as *mut _) };
        let mut data_r = unsafe { File::from_raw_handle(out_h.0 as *mut _) };

        verify_auth_handshake(&mut data_r, &auth_token).expect("helper auth handshake");
        write_auth_handshake(&mut ctrl_w, &auth_token).expect("host auth ack");

        std::thread::sleep(Duration::from_millis(400));
        write_ctrl_frame(&mut ctrl_w, CTRL_TAG_STDIN, b"echo SYKI_ELEV_OK\r\n").unwrap();
        write_ctrl_frame(&mut ctrl_w, CTRL_TAG_RESIZE, &[90, 0, 30, 0]).unwrap();

        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let reader_thread = std::thread::spawn(move || {
            let mut framed = FramedElevatedOutputReader::new(data_r);
            let mut buf = [0u8; 4096];
            let mut acc = String::new();
            while let Ok(n) = framed.read(&mut buf) {
                if n == 0 {
                    break;
                }
                acc.push_str(&String::from_utf8_lossy(&buf[..n]));
                if acc.contains("SYKI_ELEV_OK") {
                    let _ = tx.send(acc);
                    break;
                }
            }
        });

        let got = rx
            .recv_timeout(Duration::from_secs(6))
            .expect("SYKI_ELEV_OK from bridge");
        assert!(got.contains("SYKI_ELEV_OK"));
        let _ = write_ctrl_frame(&mut ctrl_w, CTRL_TAG_CLOSE, &[]);
        drop(ctrl_w);
        let _ = reader_thread.join();
        assert_eq!(helper.join().unwrap(), 0);
    }

    #[test]
    fn elevated_bridge_natural_exit_reports_exit_code_and_releases_task_guard() {
        let (auth_token, in_h, out_h, helper) =
            spawn_test_elevated_bridge("syki-test-elev-exit", true);

        let deadline = Instant::now() + Duration::from_secs(10);
        connect_named_pipe_with_deadline(in_h, deadline).expect("connect in pipe");
        connect_named_pipe_with_deadline(out_h, deadline).expect("connect out pipe");

        let mut ctrl_w = OverlappedPipeHandle::from_raw(in_h);
        let mut data_r = OverlappedPipeHandle::from_raw(out_h);

        verify_auth_handshake(&mut data_r, &auth_token).expect("helper auth handshake");
        write_auth_handshake(&mut ctrl_w, &auth_token).expect("host auth ack");

        let mgr = PtyManager::new();
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let session = create_test_elevated_session("elev-exit", ctrl_w, &guard);
        assert!(guard.is_active());
        assert_eq!(guard.active_count(), 1);

        mgr.sessions
            .lock()
            .expect("pty sessions mutex")
            .insert("elev-exit".to_string(), Arc::clone(&session));

        let (ev_tx, ev_rx) = mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = ev_tx.send(ev);
        });
        let sessions_bg = Arc::clone(&mgr.sessions);
        let recent_bg = Arc::clone(&mgr.recent_sessions);
        let recent_path_bg = mgr.recent_sessions_path.clone();
        let session_bg = Arc::clone(&session);
        let bg = std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                data_r,
                "elev-exit".to_string(),
                sessions_bg,
                recent_bg,
                recent_path_bg,
                session_bg,
                Some(sender),
            );
        });

        std::thread::sleep(Duration::from_millis(400));
        mgr.write("elev-exit", "exit 7\r\n")
            .expect("write exit 7 to elevated shell");

        let wait_deadline = Instant::now() + Duration::from_secs(10);
        let mut exit_code: Option<u64> = None;
        while Instant::now() < wait_deadline {
            if let Ok(ev) = ev_rx.recv_timeout(Duration::from_millis(100)) {
                if ev.topic == "pty:exit" && ev.payload["id"].as_str() == Some("elev-exit") {
                    exit_code = ev.payload["code"].as_u64();
                    break;
                }
            }
        }
        assert_eq!(exit_code, Some(7), "expected elevated pty:exit code 7");

        bg.join().expect("host output thread panicked");
        assert_eq!(helper.join().expect("helper thread panicked"), 0);
        assert!(session.closed.load(Ordering::Acquire));
        assert!(!guard.is_active());
        assert_eq!(guard.active_count(), 0);
        assert!(mgr.list_sessions().as_array().unwrap().is_empty());
    }

    #[test]
    fn framed_elevated_output_reader_decodes_data_and_captures_exit_code() {
        let mut wire = Vec::new();
        write_ctrl_frame(&mut wire, OUT_TAG_DATA, b"").unwrap();
        write_ctrl_frame(&mut wire, OUT_TAG_DATA, b"hello ").unwrap();
        write_ctrl_frame(&mut wire, 99, b"ignored").unwrap();
        write_ctrl_frame(&mut wire, OUT_TAG_DATA, b"world").unwrap();
        write_ctrl_frame(&mut wire, OUT_TAG_EXIT, &7u32.to_le_bytes()).unwrap();
        write_ctrl_frame(&mut wire, OUT_TAG_DATA, b"trailing").unwrap();

        let mut reader = FramedElevatedOutputReader::new(std::io::Cursor::new(wire));
        let mut out = Vec::new();
        let mut small = [0u8; 3];
        loop {
            let n = reader.read(&mut small).unwrap();
            if n == 0 {
                break;
            }
            out.extend_from_slice(&small[..n]);
        }
        assert_eq!(out, b"hello world");
        assert_eq!(reader.exit_code(), Some(7));
        assert_eq!(reader.read(&mut small).unwrap(), 0);
    }

    #[test]
    fn elevated_output_loop_reports_exit_code_and_releases_task_guard() {
        let mut wire = Vec::new();
        write_ctrl_frame(&mut wire, OUT_TAG_DATA, b"hi").unwrap();
        write_ctrl_frame(&mut wire, OUT_TAG_EXIT, &7u32.to_le_bytes()).unwrap();
        assert_mock_elevated_output_loop_exit("syki-test-loop-ctrl", "elev-unit", wire, 7);
    }

    #[test]
    fn elevated_output_loop_unframed_eof_defaults_to_zero_and_releases_task_guard() {
        let mut wire = Vec::new();
        write_ctrl_frame(&mut wire, OUT_TAG_DATA, b"partial").unwrap();
        assert_mock_elevated_output_loop_exit("syki-test-loop-eof", "elev-eof", wire, 0);
    }

    fn connect_test_elevated_bridge(
        prefix: &str,
    ) -> (
        OverlappedPipeHandle,
        OverlappedPipeHandle,
        std::thread::JoinHandle<i32>,
    ) {
        let (auth_token, in_h, out_h, helper) = spawn_test_elevated_bridge(prefix, true);
        let deadline = Instant::now() + Duration::from_secs(10);
        connect_named_pipe_with_deadline(in_h, deadline).expect("connect in pipe");
        connect_named_pipe_with_deadline(out_h, deadline).expect("connect out pipe");

        let mut ctrl_w = OverlappedPipeHandle::from_raw(in_h);
        let mut data_r = OverlappedPipeHandle::from_raw(out_h);
        verify_auth_handshake(&mut data_r, &auth_token).expect("helper auth handshake");
        write_auth_handshake(&mut ctrl_w, &auth_token).expect("host auth ack");
        (ctrl_w, data_r, helper)
    }

    fn assert_elevated_ctrl_writer_severed(session: &PtySession) {
        match &session.backend {
            PtyBackend::ElevatedBridge { ctrl_writer } => {
                assert!(
                    ctrl_writer.lock().unwrap().is_none(),
                    "expected elevated ctrl_writer to be severed immediately"
                );
            }
            PtyBackend::Local { .. } => panic!("expected ElevatedBridge backend"),
        }
    }

    #[test]
    fn cancellable_overlapped_pipe_read_unblocks_on_pre_signaled_and_in_flight_stop_event() {
        let pipe_nonce = generate_token();
        let pipe_name = format!(r"\\.\pipe\syki-test-cancel-{pipe_nonce}");
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
        let server_h = create_test_named_pipe(
            &pipe_name,
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            4096,
            &pipe_sec,
        );

        let client_name = pipe_name.clone();
        let connector = std::thread::spawn(move || {
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_OVERLAPPED.0)
                .open(&client_name)
                .expect("open overlapped client pipe");
            OverlappedPipeHandle::from_raw(HANDLE(file.into_raw_handle() as *mut _))
        });

        connect_named_pipe_with_deadline(server_h, Instant::now() + Duration::from_secs(5))
            .expect("connect cancel test pipe");
        let _server = OverlappedPipeHandle::from_raw(server_h);
        let client = connector.join().expect("client open thread");

        // Pre-signaled stop event must return immediately without blocking.
        let pre_stop = OwnedEvent::new_manual_reset().expect("create pre_stop event");
        pre_stop.signal();
        let mut pre_reader = CancellablePipeReader::new(&client, &pre_stop);
        let t0 = Instant::now();
        assert_eq!(read_ctrl_frame(&mut pre_reader).unwrap(), None);
        assert!(
            t0.elapsed() < Duration::from_secs(1),
            "pre-signaled stop event blocked for {:?}",
            t0.elapsed()
        );

        // In-flight stop event must cancel pending ReadFile immediately via WaitForMultipleObjects.
        let inflight_stop =
            Arc::new(OwnedEvent::new_manual_reset().expect("create inflight_stop event"));
        let stop_bg = Arc::clone(&inflight_stop);
        let signaler = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            stop_bg.signal();
        });
        let mut inflight_reader = CancellablePipeReader::new(&client, &inflight_stop);
        let t1 = Instant::now();
        assert_eq!(read_ctrl_frame(&mut inflight_reader).unwrap(), None);
        assert!(
            t1.elapsed() < Duration::from_secs(2),
            "in-flight stop cancellation took {:?}",
            t1.elapsed()
        );
        signaler.join().expect("signaler thread");
    }

    #[test]
    fn elevated_bridge_immediate_exit_flushes_output_and_never_hangs() {
        for expected_code in [3u32, 4u32, 5u32] {
            let (ctrl_w, data_r, helper) = connect_test_elevated_bridge("syki-test-elev-imm");
            let mgr = PtyManager::new();
            let guard = crate::host_lifecycle::ActiveTaskGuard::new();
            let session_id = format!("elev-imm-{expected_code}");
            let session = create_test_elevated_session(&session_id, ctrl_w, &guard);
            mgr.sessions
                .lock()
                .unwrap()
                .insert(session_id.clone(), Arc::clone(&session));
            mgr.record_recent_session(session.to_recent_entry("dormant"));

            let (ev_tx, ev_rx) = mpsc::channel::<RpcEvent>();
            let sender: EventSender = Arc::new(move |ev| {
                let _ = ev_tx.send(ev);
            });
            let sessions_bg = Arc::clone(&mgr.sessions);
            let recent_bg = Arc::clone(&mgr.recent_sessions);
            let recent_path_bg = mgr.recent_sessions_path.clone();
            let session_bg = Arc::clone(&session);
            let id_bg = session_id.clone();
            let bg = std::thread::spawn(move || {
                run_elevated_session_lifecycle(
                    data_r,
                    id_bg,
                    sessions_bg,
                    recent_bg,
                    recent_path_bg,
                    session_bg,
                    Some(sender),
                );
            });

            let marker = format!("SYKI_IMM_OUT_{expected_code}");
            mgr.write(
                &session_id,
                &format!("echo {marker} && exit {expected_code}\r\n"),
            )
            .expect("write immediate exit command");

            let deadline = Instant::now() + Duration::from_secs(10);
            let mut combined = String::new();
            let mut exit_code: Option<u64> = None;
            while Instant::now() < deadline {
                if let Ok(ev) = ev_rx.recv_timeout(Duration::from_millis(100)) {
                    if ev.topic == "pty:data" {
                        if let Some(b64) = ev.payload["b64"].as_str() {
                            if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                                combined.push_str(&String::from_utf8_lossy(&bytes));
                            }
                        }
                    } else if ev.topic == "pty:exit"
                        && ev.payload["id"].as_str() == Some(session_id.as_str())
                    {
                        exit_code = ev.payload["code"].as_u64();
                        break;
                    }
                }
            }

            assert!(
                combined.contains(&marker),
                "expected buffered output marker {marker} before pty:exit, got: {combined}"
            );
            assert_eq!(exit_code, Some(expected_code as u64));
            bg.join().expect("output loop thread panicked");
            assert_eq!(helper.join().expect("helper thread panicked"), 0);
            assert!(!guard.is_active());
        }
    }

    #[test]
    fn elevated_session_natural_exit_persists_closed_before_exit_event() {
        let data_dir = std::env::temp_dir().join(format!("syki-elev-nat-{}", generate_token()));
        std::fs::create_dir_all(&data_dir).unwrap();

        let (ctrl_w, data_r, helper) = connect_test_elevated_bridge("syki-test-elev-nat");
        let mgr = Arc::new(PtyManager::with_data_dir(&data_dir));
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let session = create_test_elevated_session("elev-nat", ctrl_w, &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-nat".to_string(), Arc::clone(&session));
        mgr.record_recent_session(session.to_recent_entry("dormant"));

        let observed_status_on_exit: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let observed_disk_on_exit: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let mgr_cb = Arc::clone(&mgr);
        let dir_cb = data_dir.clone();
        let status_cb = Arc::clone(&observed_status_on_exit);
        let disk_cb = Arc::clone(&observed_disk_on_exit);
        let (ev_tx, ev_rx) = mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            if ev.topic == "pty:exit" && ev.payload["id"].as_str() == Some("elev-nat") {
                let mem_status = mgr_cb
                    .recent_sessions()
                    .into_iter()
                    .find(|e| e.id == "elev-nat")
                    .map(|e| e.status);
                *status_cb.lock().unwrap() = mem_status;
                let disk_status = load_recent_sessions_file(&dir_cb.join(RECENT_SESSIONS_FILE))
                    .into_iter()
                    .find(|e| e.id == "elev-nat")
                    .map(|e| e.status);
                *disk_cb.lock().unwrap() = disk_status;
            }
            let _ = ev_tx.send(ev);
        });

        let sessions_bg = Arc::clone(&mgr.sessions);
        let recent_bg = Arc::clone(&mgr.recent_sessions);
        let recent_path_bg = mgr.recent_sessions_path.clone();
        let session_bg = Arc::clone(&session);
        let bg = std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                data_r,
                "elev-nat".to_string(),
                sessions_bg,
                recent_bg,
                recent_path_bg,
                session_bg,
                Some(sender),
            );
        });

        mgr.write("elev-nat", "exit 9\r\n")
            .expect("write exit 9 to elevated shell");
        wait_for_pty_exit(&ev_rx, "elev-nat", Duration::from_secs(10));

        assert_eq!(
            observed_status_on_exit.lock().unwrap().as_deref(),
            Some("closed"),
            "recent_sessions() must already reflect closed when pty:exit is delivered"
        );
        assert_eq!(
            observed_disk_on_exit.lock().unwrap().as_deref(),
            Some("closed"),
            "persisted recent sessions file must already reflect closed when pty:exit is delivered"
        );

        bg.join().expect("output loop thread");
        assert_eq!(helper.join().expect("helper thread"), 0);
        assert!(!guard.is_active());
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn elevated_session_sleep_severs_control_pipe_and_preserves_dormant_status() {
        let data_dir = std::env::temp_dir().join(format!("syki-elev-sleep-{}", generate_token()));
        std::fs::create_dir_all(&data_dir).unwrap();

        let (ctrl_w, data_r, helper) = connect_test_elevated_bridge("syki-test-elev-sleep");
        let mgr = PtyManager::with_data_dir(&data_dir);
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let session = create_test_elevated_session("elev-sleep", ctrl_w, &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-sleep".to_string(), Arc::clone(&session));
        mgr.record_recent_session(session.to_recent_entry("dormant"));
        assert!(guard.is_active());

        let sessions_bg = Arc::clone(&mgr.sessions);
        let recent_bg = Arc::clone(&mgr.recent_sessions);
        let recent_path_bg = mgr.recent_sessions_path.clone();
        let session_bg = Arc::clone(&session);
        let bg = std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                data_r,
                "elev-sleep".to_string(),
                sessions_bg,
                recent_bg,
                recent_path_bg,
                session_bg,
                None,
            );
        });

        assert!(mgr.sleep("elev-sleep"));
        assert!(
            !guard.is_active(),
            "ActiveTaskGuard must release immediately on sleep()"
        );
        assert_elevated_ctrl_writer_severed(&session);
        assert!(mgr.write("elev-sleep", "echo nope\r\n").is_err());

        bg.join().expect("output loop thread panicked");
        assert_eq!(helper.join().expect("helper thread panicked"), 0);

        let mem_entry = mgr
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-sleep")
            .expect("slept session must remain in recent_sessions");
        assert_eq!(mem_entry.status, "dormant");

        let reloaded = PtyManager::with_data_dir(&data_dir);
        let disk_entry = reloaded
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-sleep")
            .expect("slept session must persist on disk");
        assert_eq!(disk_entry.status, "dormant");

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn elevated_session_close_all_preserves_dormant_status_and_releases_task_guard() {
        let data_dir = std::env::temp_dir().join(format!("syki-elev-shut-{}", generate_token()));
        std::fs::create_dir_all(&data_dir).unwrap();

        let (ctrl_w, data_r, helper) = connect_test_elevated_bridge("syki-test-elev-shut");
        let mgr = PtyManager::with_data_dir(&data_dir);
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let session = create_test_elevated_session("elev-shut", ctrl_w, &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-shut".to_string(), Arc::clone(&session));
        mgr.record_recent_session(session.to_recent_entry("dormant"));
        assert!(guard.is_active());

        let sessions_bg = Arc::clone(&mgr.sessions);
        let recent_bg = Arc::clone(&mgr.recent_sessions);
        let recent_path_bg = mgr.recent_sessions_path.clone();
        let session_bg = Arc::clone(&session);
        let bg = std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                data_r,
                "elev-shut".to_string(),
                sessions_bg,
                recent_bg,
                recent_path_bg,
                session_bg,
                None,
            );
        });

        mgr.close_all();
        assert!(
            !guard.is_active(),
            "ActiveTaskGuard must release immediately on close_all()"
        );
        assert_elevated_ctrl_writer_severed(&session);

        bg.join().expect("output loop thread panicked");
        assert_eq!(helper.join().expect("helper thread panicked"), 0);

        let mem_entry = mgr
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-shut")
            .expect("shutdown session must remain in recent_sessions");
        assert_eq!(mem_entry.status, "dormant");

        let reloaded = PtyManager::with_data_dir(&data_dir);
        let disk_entry = reloaded
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-shut")
            .expect("shutdown session must persist on disk");
        assert_eq!(disk_entry.status, "dormant");

        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn elevated_session_replacement_preserves_new_session_and_status() {
        let data_dir = std::env::temp_dir().join(format!("syki-elev-repl-{}", generate_token()));
        std::fs::create_dir_all(&data_dir).unwrap();

        let (ctrl_w1, data_r1, helper1) = connect_test_elevated_bridge("syki-test-elev-repl1");
        let (ctrl_w2, data_r2, helper2) = connect_test_elevated_bridge("syki-test-elev-repl2");

        let mgr = PtyManager::with_data_dir(&data_dir);
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();

        let first = create_test_elevated_session("elev-shared", ctrl_w1, &guard);
        *first.label.lock().unwrap() = "First Admin".to_string();
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-shared".to_string(), Arc::clone(&first));
        mgr.record_recent_session(first.to_recent_entry("dormant"));

        let sessions_bg1 = Arc::clone(&mgr.sessions);
        let recent_bg1 = Arc::clone(&mgr.recent_sessions);
        let recent_path_bg1 = mgr.recent_sessions_path.clone();
        let first_bg = Arc::clone(&first);
        let bg1 = std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                data_r1,
                "elev-shared".to_string(),
                sessions_bg1,
                recent_bg1,
                recent_path_bg1,
                first_bg,
                None,
            );
        });

        // Replace with a resumed elevated session under the same ID while first is still closing.
        let second = create_test_elevated_session("elev-shared", ctrl_w2, &guard);
        *second.label.lock().unwrap() = "Resumed Admin".to_string();
        let replaced = mgr
            .sessions
            .lock()
            .unwrap()
            .insert("elev-shared".to_string(), Arc::clone(&second));
        if let Some(old_session) = replaced {
            old_session.close_handles();
        }
        mgr.record_recent_session(second.to_recent_entry("dormant"));

        let sessions_bg2 = Arc::clone(&mgr.sessions);
        let recent_bg2 = Arc::clone(&mgr.recent_sessions);
        let recent_path_bg2 = mgr.recent_sessions_path.clone();
        let second_bg = Arc::clone(&second);
        let bg2 = std::thread::spawn(move || {
            run_elevated_session_lifecycle(
                data_r2,
                "elev-shared".to_string(),
                sessions_bg2,
                recent_bg2,
                recent_path_bg2,
                second_bg,
                None,
            );
        });

        // Wait for the older session to finish teardown completely.
        bg1.join().expect("first output loop thread");
        assert_eq!(helper1.join().expect("first helper thread"), 0);
        assert_elevated_ctrl_writer_severed(&first);

        // Replacement session must still be active, registered, and its stored status untouched.
        assert_eq!(guard.active_count(), 1);
        let current = mgr
            .sessions
            .lock()
            .unwrap()
            .get("elev-shared")
            .cloned()
            .expect("replacement session must remain registered");
        assert!(Arc::ptr_eq(&current, &second));

        let stored = mgr
            .recent_sessions
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.id == "elev-shared")
            .cloned()
            .expect("stored recent session entry must exist");
        assert_eq!(stored.status, "dormant");
        assert_eq!(stored.label, "Resumed Admin");

        // Cleanly close replacement session and verify full teardown.
        assert!(mgr.close("elev-shared"));
        bg2.join().expect("second output loop thread");
        assert_eq!(helper2.join().expect("second helper thread"), 0);
        assert!(!guard.is_active());
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn quote_windows_arg_escapes_trailing_backslashes_and_injected_flags() {
        assert_eq!(quote_windows_arg(r"C:\"), r#""C:\\""#);
        assert_eq!(quote_windows_arg(r"C:\foo\bar\\"), r#""C:\foo\bar\\\\""#);
        assert_eq!(quote_windows_arg(r#"a\"b"#), r#""a\\\"b""#);
        assert_eq!(
            quote_windows_arg(r#"C:\ --pipe \\.\pipe\evil"#),
            r#""C:\ --pipe \\.\pipe\evil""#
        );
        assert_eq!(
            quote_windows_arg(r#"C:\" --pipe \\.\pipe\evil"#),
            r#""C:\\\" --pipe \\.\pipe\evil""#
        );
        assert_eq!(quote_windows_arg(""), r#""""#);

        let cmdline = build_elevated_helper_args(
            r"\\.\pipe\syki-elev-pty-1-abc",
            "cmd",
            Path::new(r"C:\"),
            100,
            30,
            "tok123",
        );
        assert!(cmdline.contains(r#""--dir" "C:\\""#), "got: {cmdline}");
        assert!(cmdline.contains(r#""--auth" "tok123""#), "got: {cmdline}");
    }

    #[test]
    fn validate_elevated_preset_enforces_strict_allowlist() {
        for ok in [
            "cc",
            "claude",
            "claude-code",
            "codex",
            "agy",
            "antigravity",
            "gemini",
            "cmd",
            "shell",
            "ps",
            " CMD ",
        ] {
            assert!(validate_elevated_preset(ok).is_ok(), "expected ok for {ok}");
        }
        for bad in [
            "",
            "custom",
            "cmd --pipe \\\\.\\pipe\\evil",
            "shell\" --pipe foo",
            "admin:cmd",
        ] {
            assert!(
                validate_elevated_preset(bad).is_err(),
                "expected err for {bad}"
            );
        }
    }

    #[test]
    fn parse_elevated_helper_args_rejects_duplicate_flags_and_invalid_inputs() {
        let to_vec = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();

        let valid = to_vec(&[
            "syki.exe",
            "--elevated-pty-helper",
            "--pipe",
            r"\\.\pipe\syki-elev-pty-1-abc",
            "--preset",
            "cmd",
            "--dir",
            r"C:\",
            "--cols",
            "120",
            "--rows",
            "40",
            "--auth",
            "secret-token",
        ]);
        let cfg = parse_elevated_helper_args(&valid).expect("valid args");
        assert_eq!(cfg.pipe_base, r"\\.\pipe\syki-elev-pty-1-abc");
        assert_eq!(cfg.preset, "cmd");
        assert_eq!(cfg.dir, r"C:\");
        assert_eq!(cfg.cols, 120);
        assert_eq!(cfg.rows, 40);
        assert_eq!(cfg.auth_token, "secret-token");

        let dup_pipe = to_vec(&[
            "--elevated-pty-helper",
            "--pipe",
            r"\\.\pipe\syki-elev-pty-1-a",
            "--pipe",
            r"\\.\pipe\syki-elev-pty-1-b",
            "--auth",
            "tok",
        ]);
        assert!(parse_elevated_helper_args(&dup_pipe).is_err());
        assert_eq!(run_elevated_pty_helper(&dup_pipe), 1);

        let dup_preset = to_vec(&[
            "--elevated-pty-helper",
            "--pipe",
            r"\\.\pipe\syki-elev-pty-1-a",
            "--preset",
            "cmd",
            "--preset",
            "shell",
            "--auth",
            "tok",
        ]);
        assert!(parse_elevated_helper_args(&dup_preset).is_err());
        assert_eq!(run_elevated_pty_helper(&dup_preset), 1);

        let dup_dir = to_vec(&[
            "--elevated-pty-helper",
            "--pipe",
            r"\\.\pipe\syki-elev-pty-1-a",
            "--dir",
            r"C:\",
            "--dir",
            r"D:\",
            "--auth",
            "tok",
        ]);
        assert!(parse_elevated_helper_args(&dup_dir).is_err());
        assert_eq!(run_elevated_pty_helper(&dup_dir), 1);

        let missing_auth = to_vec(&[
            "--elevated-pty-helper",
            "--pipe",
            r"\\.\pipe\syki-elev-pty-1-a",
            "--preset",
            "cmd",
        ]);
        assert!(parse_elevated_helper_args(&missing_auth).is_err());
        assert_eq!(run_elevated_pty_helper(&missing_auth), 1);

        let bad_pipe = to_vec(&[
            "--elevated-pty-helper",
            "--pipe",
            r"\\evil\share\pipe",
            "--auth",
            "tok",
        ]);
        assert!(parse_elevated_helper_args(&bad_pipe).is_err());
    }

    #[test]
    fn auth_handshake_accepts_matching_token_and_rejects_mismatch() {
        let mut buf = Vec::new();
        write_auth_handshake(&mut buf, "expected-token").expect("write handshake");
        let mut cursor = std::io::Cursor::new(buf.clone());
        assert!(verify_auth_handshake(&mut cursor, "expected-token").is_ok());

        let mut bad_cursor = std::io::Cursor::new(buf);
        assert!(verify_auth_handshake(&mut bad_cursor, "wrong-token").is_err());

        let mut wrong_tag =
            std::io::Cursor::new(vec![CTRL_TAG_STDIN, 3, 0, 0, 0, b'a', b'b', b'c']);
        assert!(verify_auth_handshake(&mut wrong_tag, "abc").is_err());
    }

    #[test]
    fn resolve_work_dir_ignores_unc_and_device_paths() {
        let tmp = std::env::temp_dir();
        assert_eq!(resolve_work_dir(&tmp.to_string_lossy()), tmp);

        for bad in [
            r"\\127.0.0.1\share",
            "//127.0.0.1/share",
            r"\\?\C:\Windows",
            r"\\.\pipe\test",
            r"\??\C:\Windows",
            r"C:\repo:stream",
        ] {
            let resolved = resolve_work_dir(bad);
            assert_ne!(
                resolved,
                PathBuf::from(bad),
                "resolve_work_dir must not accept {bad}"
            );
            assert!(
                crate::dialogs::validate_local_path(&resolved).is_ok(),
                "fallback path must be a valid local path"
            );
        }

        let empty_fallback = resolve_work_dir("");
        assert!(empty_fallback.is_dir());
    }

    #[test]
    fn connect_named_pipe_with_deadline_times_out_for_unconnected_pipe() {
        let pipe_nonce = generate_token();
        let pipe_name = format!(r"\\.\pipe\syki-test-timeout-{pipe_nonce}");
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
        let sa = pipe_sec.as_security_attributes();
        let pipe_h = unsafe {
            CreateNamedPipeW(
                &HSTRING::from(pipe_name.as_str()),
                PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                Some(&sa),
            )
        };
        assert_ne!(pipe_h, INVALID_HANDLE_VALUE);

        let timeout = Duration::from_millis(150);
        let start = Instant::now();
        let res = connect_named_pipe_with_deadline(pipe_h, start + timeout);
        let elapsed = start.elapsed();

        unsafe {
            let _ = CloseHandle(pipe_h);
        }

        assert!(
            res.is_err(),
            "expected unconnected overlapped pipe to time out with Err"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "expected bounded pipe wait to return promptly after timeout, took {elapsed:?}"
        );
        assert_eq!(ELEVATED_PIPE_CONNECT_TIMEOUT, Duration::from_secs(15));
    }

    #[test]
    fn connect_named_pipe_with_deadline_connects_and_transfers_overlapped_io() {
        let pipe_nonce = generate_token();
        let auth_token = generate_token();
        let pipe_base = format!(r"\\.\pipe\syki-test-ovl-io-{pipe_nonce}");
        let in_pipe_name = format!("{pipe_base}-in");
        let out_pipe_name = format!("{pipe_base}-out");
        let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");

        let in_sa = pipe_sec.as_security_attributes();
        let in_h = unsafe {
            CreateNamedPipeW(
                &HSTRING::from(in_pipe_name.as_str()),
                PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                Some(&in_sa),
            )
        };
        assert_ne!(in_h, INVALID_HANDLE_VALUE);

        let out_sa = pipe_sec.as_security_attributes();
        let out_h = unsafe {
            CreateNamedPipeW(
                &HSTRING::from(out_pipe_name.as_str()),
                PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                Some(&out_sa),
            )
        };
        assert_ne!(out_h, INVALID_HANDLE_VALUE);

        let in_name_client = in_pipe_name.clone();
        let out_name_client = out_pipe_name.clone();
        let token_client = auth_token.clone();
        let client = std::thread::spawn(move || {
            let mut ctrl_r = OpenOptions::new()
                .read(true)
                .open(&in_name_client)
                .expect("client open in pipe");
            let mut data_w = OpenOptions::new()
                .write(true)
                .open(&out_name_client)
                .expect("client open out pipe");
            write_auth_handshake(&mut data_w, &token_client).expect("client send auth");
            verify_auth_handshake(&mut ctrl_r, &token_client).expect("client verify auth");
            data_w.write_all(b"OVERLAPPED_OK").expect("client write");
            data_w.flush().expect("client flush");
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        connect_named_pipe_with_deadline(in_h, deadline).expect("connect in pipe");
        connect_named_pipe_with_deadline(out_h, deadline).expect("connect out pipe");

        let mut ctrl_w = OverlappedPipeHandle::from_raw(in_h);
        let mut data_r = OverlappedPipeHandle::from_raw(out_h);

        verify_auth_handshake(&mut data_r, &auth_token).expect("server verify auth");
        write_auth_handshake(&mut ctrl_w, &auth_token).expect("server send auth");

        let mut received = Vec::new();
        data_r
            .read_to_end(&mut received)
            .expect("server read until EOF");
        assert_eq!(received, b"OVERLAPPED_OK");
        client.join().expect("client thread joined");
    }

    #[test]
    fn coalescer_batches_10mb_stream_in_fifo_order_with_under_170_events() {
        const CHUNK_SIZE: usize = 4096;
        const CHUNK_COUNT: usize = 2560; // 10 MiB total
        let mut expected = Vec::with_capacity(CHUNK_SIZE * CHUNK_COUNT);
        for i in 0..(CHUNK_SIZE * CHUNK_COUNT) {
            expected.push(((i * 31 + 17) & 0xff) as u8);
        }

        let (chunk_tx, chunk_rx) = mpsc::sync_channel::<Vec<u8>>(PTY_COALESCE_CHANNEL_BOUND);
        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_for_tx = Arc::clone(&events);
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            events_for_tx.lock().unwrap().push(ev);
        });

        let coalescer = std::thread::spawn(move || {
            run_pty_output_coalescer(
                chunk_rx,
                "pty-burst",
                PTY_COALESCE_MAX_BYTES,
                PTY_COALESCE_WINDOW,
                PTY_IDLE_GAP,
                &sender,
            );
        });

        for chunk in expected.chunks(CHUNK_SIZE) {
            chunk_tx.send(chunk.to_vec()).expect("send chunk");
        }
        drop(chunk_tx);
        coalescer.join().expect("coalescer thread");

        let emitted = events.lock().unwrap();
        assert!(
            emitted.len() < 170,
            "expected < 170 coalesced pty:data events for 10 MiB burst, got {}",
            emitted.len()
        );
        let mut reconstructed = Vec::with_capacity(expected.len());
        for ev in emitted.iter() {
            assert_eq!(ev.topic, "pty:data");
            assert_eq!(ev.payload["id"], "pty-burst");
            let b64 = ev.payload["b64"].as_str().expect("b64 string");
            let decoded = STANDARD.decode(b64.as_bytes()).expect("valid base64");
            reconstructed.extend_from_slice(&decoded);
        }
        assert_eq!(
            reconstructed, expected,
            "coalesced output must preserve exact FIFO byte order"
        );
    }

    #[test]
    fn coalescer_flushes_immediately_after_idle_and_before_pty_exit_on_eof() {
        let (chunk_tx, chunk_rx) = mpsc::sync_channel::<Vec<u8>>(PTY_COALESCE_CHANNEL_BOUND);
        let (ev_tx, ev_rx) = mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            let _ = ev_tx.send(ev);
        });

        let sender_for_coalescer = Arc::clone(&sender);
        let coalescer = std::thread::spawn(move || {
            run_pty_output_coalescer(
                chunk_rx,
                "pty-idle",
                PTY_COALESCE_MAX_BYTES,
                Duration::from_millis(600),
                Duration::from_millis(25),
                &sender_for_coalescer,
            );
        });

        // First chunk after initial idle must flush immediately (well below 600ms coalesce window).
        let t0 = Instant::now();
        chunk_tx.send(b"echo-1".to_vec()).unwrap();
        let first = ev_rx
            .recv_timeout(Duration::from_millis(250))
            .expect("first chunk must flush immediately");
        assert!(
            t0.elapsed() < Duration::from_millis(250),
            "first chunk flush took {:?}",
            t0.elapsed()
        );
        assert_eq!(
            STANDARD
                .decode(first.payload["b64"].as_str().unwrap().as_bytes())
                .unwrap(),
            b"echo-1"
        );

        // Wait past idle_gap (25ms), then send another interactive keystroke and verify immediate flush.
        std::thread::sleep(Duration::from_millis(60));
        let t1 = Instant::now();
        chunk_tx.send(b"k".to_vec()).unwrap();
        let second = ev_rx
            .recv_timeout(Duration::from_millis(250))
            .expect("post-idle keystroke must flush immediately");
        assert!(
            t1.elapsed() < Duration::from_millis(250),
            "post-idle flush took {:?}",
            t1.elapsed()
        );
        assert_eq!(
            STANDARD
                .decode(second.payload["b64"].as_str().unwrap().as_bytes())
                .unwrap(),
            b"k"
        );

        // Immediately send two small chunks (active burst -> buffered), then EOF -> must flush before pty:exit.
        chunk_tx.send(b"tail-a".to_vec()).unwrap();
        chunk_tx.send(b"tail-b".to_vec()).unwrap();
        drop(chunk_tx);
        coalescer.join().expect("coalescer join");

        sender(RpcEvent {
            topic: "pty:exit".to_string(),
            payload: json!({ "id": "pty-idle", "code": 0, "error": "" }),
        });

        let mut remaining_topics = Vec::new();
        let mut tail_bytes = Vec::new();
        while let Ok(ev) = ev_rx.try_recv() {
            if ev.topic == "pty:data" {
                tail_bytes.extend_from_slice(
                    &STANDARD
                        .decode(ev.payload["b64"].as_str().unwrap().as_bytes())
                        .unwrap(),
                );
            }
            remaining_topics.push(ev.topic);
        }
        assert_eq!(tail_bytes, b"tail-atail-b");
        assert_eq!(
            remaining_topics.last().map(String::as_str),
            Some("pty:exit"),
            "pty:exit must arrive strictly after all buffered pty:data events: {remaining_topics:?}"
        );
        assert!(
            remaining_topics.len() >= 2 && remaining_topics[0] == "pty:data",
            "buffered pty:data must precede pty:exit: {remaining_topics:?}"
        );
    }

    #[test]
    fn forward_pty_output_updates_history_and_drains_before_exit() {
        let payload =
            b"hello \xE3\x81\x93\xE3\x82\x93\xE3\x81\xAB\xE3\x81\xA1\xE3\x81\xAF world".to_vec();
        let hist = Arc::new(Mutex::new(VecDeque::new()));
        let events: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let events_for_tx = Arc::clone(&events);
        let sender: EventSender = Arc::new(move |ev: RpcEvent| {
            events_for_tx.lock().unwrap().push(ev);
        });

        forward_pty_output(
            std::io::Cursor::new(payload.clone()),
            "pty-fwd".to_string(),
            Arc::clone(&hist),
            Some(Arc::clone(&sender)),
        );
        sender(RpcEvent {
            topic: "pty:exit".to_string(),
            payload: json!({ "id": "pty-fwd", "code": 0, "error": "" }),
        });

        let hist_bytes: Vec<u8> = {
            let h = hist.lock().unwrap();
            let (front, back) = h.as_slices();
            [front, back].concat()
        };
        assert_eq!(hist_bytes, payload);
        assert_eq!(decode_history(&hist), String::from_utf8_lossy(&payload));
        let evs = events.lock().unwrap();
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].topic, "pty:data");
        assert_eq!(
            STANDARD
                .decode(evs[0].payload["b64"].as_str().unwrap().as_bytes())
                .unwrap(),
            payload
        );
        assert_eq!(evs[1].topic, "pty:exit");
    }

    #[test]
    fn history_ring_buffer_exact_fill() {
        let hist = Mutex::new(VecDeque::new());
        let data: Vec<u8> = (0..MAX_HISTORY_BYTES)
            .map(|i| b'a' + (i % 26) as u8)
            .collect();
        {
            let mut h = hist.lock().unwrap();
            append_history_chunk(&mut h, &data[..MAX_HISTORY_BYTES / 2]);
            append_history_chunk(&mut h, &data[MAX_HISTORY_BYTES / 2..]);
            assert_eq!(h.len(), MAX_HISTORY_BYTES);
            let (front, back) = h.as_slices();
            assert_eq!([front, back].concat(), data);
        }
        assert_eq!(decode_history(&hist), String::from_utf8(data).unwrap());
    }

    #[test]
    fn history_ring_buffer_wraparound_and_split_utf8_decoding() {
        let hist = Mutex::new(VecDeque::new());
        let mut expected = Vec::new();

        // Fill buffer to MAX_HISTORY_BYTES with a 3-byte UTF-8 sequence ("あ" = E3 81 82)
        // placed so trimming will slice through its leading byte.
        let prefix = vec![b'A'; MAX_HISTORY_BYTES - 10];
        let utf8_tail = "あいう".as_bytes(); // 9 bytes
        let mut first = prefix;
        first.extend_from_slice(utf8_tail);
        first.push(b'Z');
        assert_eq!(first.len(), MAX_HISTORY_BYTES);

        // Append 10 bytes more than the prefix length + 1 byte into "あ" to force wraparound
        // and split UTF-8 at the trimmed head.
        let overflow_len = MAX_HISTORY_BYTES - 10 + 1;
        let second: Vec<u8> = (0..overflow_len).map(|i| b'0' + (i % 10) as u8).collect();

        expected.extend_from_slice(&first);
        expected.extend_from_slice(&second);
        let expected_tail = expected[expected.len() - MAX_HISTORY_BYTES..].to_vec();

        {
            let mut h = hist.lock().unwrap();
            append_history_chunk(&mut h, &first);
            append_history_chunk(&mut h, &second);
            assert_eq!(h.len(), MAX_HISTORY_BYTES);
            let (front, back) = h.as_slices();
            assert!(
                !front.is_empty() && !back.is_empty(),
                "expected ring buffer to wrap around across both slices"
            );
            assert_eq!([front, back].concat(), expected_tail);
        }

        let decoded = decode_history(&hist);
        assert_eq!(decoded, String::from_utf8_lossy(&expected_tail));
        assert!(decoded.starts_with('\u{FFFD}'));
    }

    #[test]
    fn history_ring_buffer_multi_chunk_overflow_via_forward_pty_output() {
        let total_len = MAX_HISTORY_BYTES + 3 * PTY_READ_BUF_SIZE + 123;
        let payload: Vec<u8> = (0..total_len).map(|i| (i % 251) as u8).collect();
        let hist = Arc::new(Mutex::new(VecDeque::new()));

        forward_pty_output(
            std::io::Cursor::new(payload.clone()),
            "pty-overflow".to_string(),
            Arc::clone(&hist),
            None,
        );

        let h = hist.lock().unwrap();
        assert_eq!(h.len(), MAX_HISTORY_BYTES);
        let (front, back) = h.as_slices();
        assert_eq!(
            [front, back].concat(),
            payload[payload.len() - MAX_HISTORY_BYTES..]
        );
    }

    #[test]
    fn history_ring_buffer_single_chunk_larger_than_max() {
        let mut h = VecDeque::new();
        append_history_chunk(&mut h, b"stale-prefix");

        let huge: Vec<u8> = (0..(MAX_HISTORY_BYTES + 4096))
            .map(|i| (i % 256) as u8)
            .collect();
        append_history_chunk(&mut h, &huge);

        assert_eq!(h.len(), MAX_HISTORY_BYTES);
        assert!(
            h.capacity() <= MAX_HISTORY_BYTES * 2,
            "capacity grew excessively: {}",
            h.capacity()
        );
        let (front, back) = h.as_slices();
        assert_eq!(
            [front, back].concat(),
            huge[huge.len() - MAX_HISTORY_BYTES..]
        );
    }

    #[test]
    fn history_ring_buffer_16mib_trimming_regression_benchmark() {
        const TOTAL_BYTES: usize = 16 * 1024 * 1024;
        const CHUNK_SIZE: usize = 1024;
        const ITERATIONS: usize = TOTAL_BYTES / CHUNK_SIZE;

        let mut h = VecDeque::new();
        let mut chunk = [0u8; CHUNK_SIZE];
        let start = Instant::now();
        for i in 0..ITERATIONS {
            chunk.fill((i & 0xFF) as u8);
            append_history_chunk(&mut h, &chunk);
        }
        let elapsed = start.elapsed();

        assert_eq!(h.len(), MAX_HISTORY_BYTES);
        let (front, back) = h.as_slices();
        let actual = [front, back].concat();
        let tail_chunks = MAX_HISTORY_BYTES / CHUNK_SIZE;
        let first_kept = ITERATIONS - tail_chunks;
        for offset in 0..tail_chunks {
            let expected_byte = ((first_kept + offset) & 0xFF) as u8;
            let slice = &actual[offset * CHUNK_SIZE..(offset + 1) * CHUNK_SIZE];
            assert!(slice.iter().all(|&b| b == expected_byte));
        }

        // O(N) ring-buffer trimming completes in a few milliseconds in release and well
        // under 1 second even in unoptimized debug builds (vs. multi-second Vec::drain).
        assert!(
            elapsed < Duration::from_secs(2),
            "16 MiB ring-buffer trimming regressed: took {elapsed:?}"
        );
    }

    #[test]
    fn pty_session_holds_task_guard_until_closed() {
        let mgr = PtyManager::new();
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        assert!(!guard.is_active());

        let info = mgr
            .start_session_with_size_and_guard(
                "pty-guard-test",
                "cmd",
                "",
                "guard-test",
                80,
                24,
                None,
                Some(guard.acquire()),
            )
            .expect("start cmd pty session");
        assert_eq!(info["id"], "pty-guard-test");
        assert!(guard.is_active());
        assert_eq!(guard.active_count(), 1);

        assert!(mgr.close("pty-guard-test"));
        assert!(!guard.is_active());
        assert_eq!(guard.active_count(), 0);
    }

    #[test]
    fn suggest_dirs_returns_structured_note_cwd_home_and_rejects_unsafe_paths() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("syki-suggest-{nanos}"));
        std::fs::create_dir_all(&root).unwrap();
        let note_file = root.join("plan.md");
        std::fs::write(&note_file, "# Plan").unwrap();

        let from_file = suggest_dirs(Some(&note_file.to_string_lossy()));
        assert!(!from_file.is_empty());
        assert_eq!(from_file[0].path, root.to_string_lossy());
        assert_eq!(from_file[0].reason, "note");
        assert!(!from_file[0].label.is_empty());
        assert!(from_file
            .iter()
            .any(|d| d.reason == "cwd" || d.reason == "home"));

        let from_dir = suggest_dirs(Some(&root.to_string_lossy()));
        assert_eq!(from_dir[0].path, root.to_string_lossy());
        assert_eq!(from_dir[0].reason, "note");

        for unsafe_path in [
            r"\\127.0.0.1\share\note.md",
            r"\\.\pipe\syki",
            r"C:\project\note.md:ads",
            "C:\\project\\note\0.md",
        ] {
            let fallback = suggest_dirs(Some(unsafe_path));
            assert!(
                fallback.iter().all(|d| d.reason != "note"),
                "unsafe active path must not be suggested: {unsafe_path:?}"
            );
            assert!(
                !fallback.is_empty(),
                "fallback to cwd/home must remain available for {unsafe_path:?}"
            );
        }

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn recent_sessions_persist_across_restarts_and_cap_at_limit() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data_dir = std::env::temp_dir().join(format!("syki-recent-{nanos}"));
        std::fs::create_dir_all(&data_dir).unwrap();

        {
            let mgr = PtyManager::with_data_dir(&data_dir);
            for i in 0..(MAX_RECENT_SESSIONS + 5) {
                mgr.record_recent_session(RecentSessionEntry {
                    id: format!("sess-{i}"),
                    preset: "cc".to_string(),
                    dir: format!(r"C:\repo\p{i}"),
                    label: format!("task-{i}"),
                    cli_session_id: format!("cli-{i}"),
                    status: if i % 2 == 0 {
                        "closed".to_string()
                    } else {
                        "dormant".to_string()
                    },
                    updated_at: 1000 + i as u64,
                });
            }
            let list = mgr.recent_sessions();
            assert_eq!(list.len(), MAX_RECENT_SESSIONS);
            assert_eq!(list[0].id, format!("sess-{}", MAX_RECENT_SESSIONS + 4));
            assert_eq!(
                list[0].cli_session_id,
                format!("cli-{}", MAX_RECENT_SESSIONS + 4)
            );
        }

        // Reload in a fresh manager (simulating app restart)
        let reloaded = PtyManager::with_data_dir(&data_dir);
        let entries = reloaded.recent_sessions();
        assert_eq!(entries.len(), MAX_RECENT_SESSIONS);
        assert_eq!(entries[0].id, format!("sess-{}", MAX_RECENT_SESSIONS + 4));
        assert_eq!(entries[0].preset, "cc");
        assert_eq!(
            entries[0].dir,
            format!(r"C:\repo\p{}", MAX_RECENT_SESSIONS + 4)
        );

        let _ = std::fs::remove_dir_all(data_dir);
    }

    fn open_waitable_handles_for_pids(pids: &[u32]) -> Vec<OwnedHandle> {
        use windows::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        };
        pids.iter()
            .filter_map(|&pid| {
                unsafe {
                    OpenProcess(
                        PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                        false,
                        pid,
                    )
                }
                .ok()
                .map(OwnedHandle::from_raw)
            })
            .collect()
    }

    fn wait_for_job_pids(session: &PtySession, min_count: usize, timeout: Duration) -> Vec<u32> {
        let deadline = Instant::now() + timeout;
        let mut last = Vec::new();
        while Instant::now() < deadline {
            if let PtyBackend::Local { handles, .. } = &session.backend {
                let guard = handles.lock().expect("pty handles mutex");
                if let Some(job) = guard.job.as_ref() {
                    if let Ok(pids) = job.process_ids() {
                        if pids.len() >= min_count {
                            return pids;
                        }
                        last = pids;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!(
            "timed out waiting for at least {min_count} processes in Job Object; last pids={last:?}"
        );
    }

    fn wait_for_file_locked(path: &Path, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if path.exists() && std::fs::remove_file(path).is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("timed out waiting for grandchild to hold lock on {path:?}");
    }

    fn wait_for_file_removable(path: &Path, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !path.exists() || std::fs::remove_file(path).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("grandchild still holding lock on {path:?} after teardown");
    }

    #[test]
    fn conpty_close_and_sleep_terminate_nested_grandchild_processes() {
        for (session_id, use_sleep, expected_status) in [
            ("job-close-pty", false, "closed"),
            ("job-sleep-pty", true, "dormant"),
        ] {
            let mgr = PtyManager::new();
            let (tx, rx) = mpsc::channel::<RpcEvent>();
            mgr.start_session_with_size_and_guard(
                session_id,
                "cmd",
                ".",
                "Job Containment Test",
                80,
                24,
                Some(Arc::new(move |ev| {
                    let _ = tx.send(ev);
                })),
                None,
            )
            .expect("start ConPTY");

            let session = mgr
                .sessions
                .lock()
                .expect("pty sessions mutex")
                .get(session_id)
                .cloned()
                .expect("session present");

            std::thread::sleep(Duration::from_millis(300));
            mgr.write(
                session_id,
                "start /b cmd /c \"ping -n 60 127.0.0.1 >nul\"\r\n",
            )
            .expect("spawn nested grandchild");

            let pids = wait_for_job_pids(&session, 2, Duration::from_secs(6));
            let proc_handles = open_waitable_handles_for_pids(&pids);
            assert!(
                proc_handles.len() >= 2,
                "expected handles for shell and nested grandchild, got {}",
                proc_handles.len()
            );

            if use_sleep {
                assert!(mgr.sleep(session_id));
            } else {
                assert!(mgr.close(session_id));
            }

            for h in &proc_handles {
                let status = unsafe { WaitForSingleObject(h.raw(), 5_000) };
                assert_eq!(
                    status, WAIT_OBJECT_0,
                    "expected all contained processes to terminate promptly"
                );
            }

            wait_for_pty_exit(&rx, session_id, Duration::from_secs(10));
            assert_local_handles_cleared(&session);

            let recent = mgr.recent_sessions();
            let entry = recent
                .iter()
                .find(|e| e.id == session_id)
                .expect("recent session recorded");
            assert_eq!(entry.status, expected_status);
        }
    }

    #[test]
    fn conpty_suspended_spawn_captures_immediate_startup_grandchild() {
        let tmp_dir = std::env::temp_dir();
        let lock_name = format!("syki-startup-grandchild-{}.tmp", generate_token());
        let lock_file = tmp_dir.join(&lock_name);
        let cmd_line = format!(
            "cmd.exe /c \"start /b ping -n 60 127.0.0.1 > {lock_name} & ping -n 60 127.0.0.1 >nul\""
        );
        let spawned = spawn_conpty_process_with_command(&cmd_line, &tmp_dir, 80, 24)
            .expect("spawn immediate-grandchild ConPTY");
        let job = spawned
            .job
            .expect("expected per-session ProcessJobGuard to be attached");

        wait_for_file_locked(&lock_file, Duration::from_secs(6));
        let pids = job.process_ids().expect("query job pids");
        assert!(
            pids.len() >= 2,
            "expected shell and immediate grandchild in Job Object, got {pids:?}"
        );
        let proc_handles = open_waitable_handles_for_pids(&pids);

        job.terminate(1);
        drop(job);
        unsafe {
            ClosePseudoConsole(spawned.hpcon);
            let _ = CloseHandle(spawned.process_handle);
        }
        drop(spawned.writer);
        drop(spawned.reader);

        for h in &proc_handles {
            let status = unsafe { WaitForSingleObject(h.raw(), 5_000) };
            assert_eq!(status, WAIT_OBJECT_0);
        }
        wait_for_file_removable(&lock_file, Duration::from_secs(5));
    }

    #[test]
    fn elevated_helper_disconnect_and_close_terminate_nested_grandchildren() {
        let tmp_dir = std::env::temp_dir();
        let tmp_dir_str = tmp_dir.to_string_lossy().into_owned();
        for send_close_frame in [false, true] {
            let prefix = if send_close_frame {
                "syki-test-elev-close-tree"
            } else {
                "syki-test-elev-drop-tree"
            };
            let lock_name = format!("{prefix}-{}.tmp", generate_token());
            let lock_file = tmp_dir.join(&lock_name);
            let (auth_token, in_h, out_h, helper) =
                spawn_test_elevated_bridge_in_dir(prefix, true, &tmp_dir_str);

            let deadline = Instant::now() + Duration::from_secs(10);
            connect_named_pipe_with_deadline(in_h, deadline).expect("connect in pipe");
            connect_named_pipe_with_deadline(out_h, deadline).expect("connect out pipe");

            let mut ctrl_w = OverlappedPipeHandle::from_raw(in_h);
            let mut data_r = OverlappedPipeHandle::from_raw(out_h);

            verify_auth_handshake(&mut data_r, &auth_token).expect("helper auth handshake");
            write_auth_handshake(&mut ctrl_w, &auth_token).expect("host auth ack");

            std::thread::sleep(Duration::from_millis(300));
            let cmd = format!("start \"\" /b cmd /c \"ping -n 60 127.0.0.1 > {lock_name}\"\r\n");
            write_ctrl_frame(&mut ctrl_w, CTRL_TAG_STDIN, cmd.as_bytes()).expect("send stdin");

            wait_for_file_locked(&lock_file, Duration::from_secs(6));

            if send_close_frame {
                let _ = write_ctrl_frame(&mut ctrl_w, CTRL_TAG_CLOSE, &[]);
            }
            drop(ctrl_w);
            drop(data_r);

            assert_eq!(helper.join().expect("helper thread panicked"), 0);
            wait_for_file_removable(&lock_file, Duration::from_secs(5));
        }
    }

    #[test]
    fn startup_failure_paths_release_conpty_and_elevated_resources() {
        // 1. ProcThreadAttrList must return Err on invalid attribute update and still clean up on Drop.
        let mut attr_list = ProcThreadAttrList::initialize(1).expect("init attr list");
        let attr_err = attr_list.update_attribute(0, std::ptr::null(), 0);
        assert!(
            attr_err.is_err(),
            "expected invalid attribute update to fail"
        );
        drop(attr_list);

        // 2. spawn_conpty_process_with_command failure at CreateProcessW must release all RAII guards.
        let missing_cmd = format!(
            r"C:\nonexistent-syki-dir-{}\missing-shell.exe",
            generate_token()
        );
        let spawn_err = spawn_conpty_process_with_command(&missing_cmd, Path::new("."), 80, 24);
        assert!(
            spawn_err.is_err(),
            "expected missing executable to fail CreateProcessW"
        );

        // 3. Administrator pipe pair dropped on connect timeout must release both handles so
        //    FILE_FLAG_FIRST_PIPE_INSTANCE succeeds immediately on the same pipe names.
        let pipe_base = format!(r"\\.\pipe\syki-test-pipe-cleanup-{}", generate_token());
        {
            let (ctrl_writer, _reader) =
                create_elevated_pipe_pair(&pipe_base).expect("create initial pipe pair");
            let err = connect_named_pipe_with_deadline(
                ctrl_writer.raw(),
                Instant::now() + Duration::from_millis(50),
            );
            assert!(err.is_err(), "expected unconnected pipe to time out");
        }
        let recreated = create_elevated_pipe_pair(&pipe_base);
        assert!(
            recreated.is_ok(),
            "expected pipe handles to be released on startup failure so FIRST_PIPE_INSTANCE succeeds: {:?}",
            recreated.err()
        );

        // 4. Elevated startup validation failure releases ActiveTaskGuard immediately.
        let mgr = PtyManager::new();
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();
        let res = mgr.start_session_with_size_and_guard(
            "bad-admin",
            "admin:not-a-valid-preset",
            ".",
            "Bad Admin",
            80,
            24,
            None,
            Some(guard.acquire()),
        );
        assert!(res.is_err());
        assert_eq!(guard.active_count(), 0);
    }

    #[test]
    fn elevated_session_sleep_and_close_all_preserve_dormant_status() {
        let data_dir = std::env::temp_dir().join(format!("syki-elev-dormant-{}", generate_token()));
        std::fs::create_dir_all(&data_dir).unwrap();

        let make_connected_pipe = |suffix: &str| -> OverlappedPipeHandle {
            let pipe_name = format!(r"\\.\pipe\syki-test-dormant-{suffix}-{}", generate_token());
            let pipe_sec = CurrentUserPipeSecurity::new().expect("pipe security");
            let h = create_test_named_pipe(
                &pipe_name,
                PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                4096,
                &pipe_sec,
            );
            OverlappedPipeHandle::from_raw(h)
        };

        let mgr = PtyManager::with_data_dir(&data_dir);
        let guard = crate::host_lifecycle::ActiveTaskGuard::new();

        // Case 1: sleep() preserves "dormant" even after output loop finishes.
        let s_sleep = create_test_elevated_session("elev-sleep", make_connected_pipe("s"), &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-sleep".to_string(), Arc::clone(&s_sleep));
        mgr.record_recent_session(s_sleep.to_recent_entry("dormant"));
        assert!(mgr.sleep("elev-sleep"));
        run_elevated_session_lifecycle(
            std::io::Cursor::new(Vec::<u8>::new()),
            "elev-sleep".to_string(),
            Arc::clone(&mgr.sessions),
            Arc::clone(&mgr.recent_sessions),
            mgr.recent_sessions_path.clone(),
            Arc::clone(&s_sleep),
            None,
        );
        let sleep_entry = mgr
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-sleep")
            .expect("sleep entry present");
        assert_eq!(sleep_entry.status, "dormant");

        // Case 2: close_all() (app shutdown) preserves "dormant" even after output loop finishes.
        let s_exit =
            create_test_elevated_session("elev-exit-all", make_connected_pipe("a"), &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-exit-all".to_string(), Arc::clone(&s_exit));
        mgr.record_recent_session(s_exit.to_recent_entry("dormant"));
        mgr.close_all();
        run_elevated_session_lifecycle(
            std::io::Cursor::new(Vec::<u8>::new()),
            "elev-exit-all".to_string(),
            Arc::clone(&mgr.sessions),
            Arc::clone(&mgr.recent_sessions),
            mgr.recent_sessions_path.clone(),
            Arc::clone(&s_exit),
            None,
        );
        let close_all_entry = mgr
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-exit-all")
            .expect("close_all entry present");
        assert_eq!(close_all_entry.status, "dormant");

        // Case 3: natural exit (still active in sessions map) records "closed".
        let s_nat = create_test_elevated_session("elev-natural", make_connected_pipe("n"), &guard);
        mgr.sessions
            .lock()
            .unwrap()
            .insert("elev-natural".to_string(), Arc::clone(&s_nat));
        mgr.record_recent_session(s_nat.to_recent_entry("dormant"));
        run_elevated_session_lifecycle(
            std::io::Cursor::new(Vec::<u8>::new()),
            "elev-natural".to_string(),
            Arc::clone(&mgr.sessions),
            Arc::clone(&mgr.recent_sessions),
            mgr.recent_sessions_path.clone(),
            Arc::clone(&s_nat),
            None,
        );
        let nat_entry = mgr
            .recent_sessions()
            .into_iter()
            .find(|e| e.id == "elev-natural")
            .expect("natural exit entry present");
        assert_eq!(nat_entry.status, "closed");

        let _ = std::fs::remove_dir_all(data_dir);
    }

    #[test]
    fn unified_shell_resolution_finds_pwsh7_and_builtin_shells_outside_path() {
        let root = std::env::temp_dir().join(format!("syki-shell-res-{}", generate_token()));
        let pf = root.join("Program Files");
        let pwsh_dir = pf.join(concat!("Power", "Shell")).join("7");
        let pwsh_path = pwsh_dir.join("pwsh.exe");
        let sr = root.join("Windows");
        let win_ps_dir = sr
            .join("System32")
            .join(concat!("WindowsPower", "Shell"))
            .join("v1.0");
        let win_ps_path = win_ps_dir.join(concat!("power", "shell.exe"));
        let sys32_cmd = sr.join("System32").join("cmd.exe");
        let path_dir = root.join("PathBin");
        let custom_comspec = root.join("Custom Shell").join("cmd.exe");

        std::fs::create_dir_all(&pwsh_dir).unwrap();
        std::fs::create_dir_all(&win_ps_dir).unwrap();
        std::fs::create_dir_all(&path_dir).unwrap();
        std::fs::create_dir_all(custom_comspec.parent().unwrap()).unwrap();
        std::fs::write(&pwsh_path, b"").unwrap();
        std::fs::write(&win_ps_path, b"").unwrap();
        std::fs::write(&sys32_cmd, b"").unwrap();
        std::fs::write(&custom_comspec, b"").unwrap();

        // 1. Program Files pwsh.exe is returned as full path even when PATH is empty.
        assert_eq!(
            resolve_ps_exe_in_env(Some(&pf), Some(&sr), &[]),
            Some(pwsh_path.clone())
        );
        let shell_cmd = command_for_preset_with_shells("shell", Path::new("cmd.exe"), &pwsh_path);
        assert_eq!(shell_cmd, format!("\"{}\" -NoLogo", pwsh_path.display()));

        // 2. Without Program Files pwsh, falls back to PATH pwsh.exe, then SystemRoot ps.
        let path_pwsh = path_dir.join("pwsh.exe");
        std::fs::write(&path_pwsh, b"").unwrap();
        assert_eq!(
            resolve_ps_exe_in_env(None, Some(&sr), std::slice::from_ref(&path_dir)),
            Some(path_pwsh)
        );
        assert_eq!(
            resolve_ps_exe_in_env(None, Some(&sr), &[]),
            Some(win_ps_path)
        );
        assert_eq!(resolve_ps_exe_in_env(None, None, &[]), None);

        // 3. cmd.exe resolution outside PATH uses ComSpec or SystemRoot\System32\cmd.exe.
        assert_eq!(
            resolve_cmd_exe_in_env(Some(&custom_comspec), Some(&sr), &[]),
            Some(custom_comspec.clone())
        );
        assert_eq!(
            command_for_preset_with_shells("cc", &custom_comspec, &pwsh_path),
            format!("\"{}\" /k claude", custom_comspec.display())
        );
        assert_eq!(
            resolve_cmd_exe_in_env(None, Some(&sr), &[]),
            Some(sys32_cmd)
        );
        assert_eq!(resolve_cmd_exe_in_env(None, None, &[]), None);

        // 4. When cmd.exe is on PATH, preserves bare "cmd.exe".
        std::fs::write(path_dir.join("cmd.exe"), b"").unwrap();
        assert_eq!(
            resolve_cmd_exe_in_env(Some(&custom_comspec), Some(&sr), &[path_dir]),
            Some(PathBuf::from("cmd.exe"))
        );

        let _ = std::fs::remove_dir_all(root);
    }
}
