//! Shared platform-agnostic IPC helpers used by both Windows (`ipc.rs`) and Unix (`ipc_unix.rs`).

#[cfg(any(unix, test, feature = "full"))]
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(feature = "full")]
use std::path::Path;

#[cfg(all(not(unix), feature = "full"))]
use crate::storage::atomic::write_atomic_bytes_nosync;
#[cfg(all(unix, feature = "full"))]
use crate::storage::atomic::write_atomic_bytes_nosync_mode;

#[cfg(feature = "full")]
use super::IpcSession;
#[cfg(any(unix, test, feature = "full"))]
use super::MAX_IPC_LINE_BYTES;
use super::{IpcEnvelope, IpcReply};

/// Constant-time byte-slice comparison to avoid timing leaks on IPC auth tokens.
#[cfg(feature = "full")]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

/// Sanitizes an instance identifier for use in a Windows Named Pipe or Unix socket name.
/// Retains ASCII alphanumeric characters, `-`, and `_`; replaces others with `_`;
/// falls back to `"primary"` if empty.
pub(super) fn sanitize_instance_id(instance_id: &str) -> String {
    let clean: String = instance_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "primary".to_string()
    } else {
        clean
    }
}

/// Encodes a 256-bit token buffer as 64 lowercase hexadecimal characters.
#[cfg(feature = "full")]
pub(super) fn encode_token_hex(bytes: &[u8; 32]) -> String {
    let mut hex = String::with_capacity(64);
    for b in bytes.iter() {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

/// Persists an [`IpcSession`] atomically as pretty JSON (with `0o600` permissions at open time on Unix).
#[cfg(feature = "full")]
pub fn save_ipc_session(path: &Path, session: &IpcSession) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(session)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    #[cfg(unix)]
    {
        write_atomic_bytes_nosync_mode(path, &bytes, 0o600).map_err(std::io::Error::other)
    }
    #[cfg(not(unix))]
    {
        write_atomic_bytes_nosync(path, &bytes).map_err(std::io::Error::other)
    }
}

/// Serializes an [`IpcEnvelope`] into a newline-delimited JSON payload.
pub(super) fn serialize_ipc_envelope(env: &IpcEnvelope) -> Result<String, String> {
    let mut payload = serde_json::to_string(env).map_err(|e| e.to_string())?;
    payload.push('\n');
    Ok(payload)
}

/// Parses a newline-delimited JSON [`IpcReply`] line.
pub(super) fn parse_ipc_reply(line: &str) -> Result<IpcReply, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err("ipc server closed connection without reply".to_string());
    }
    serde_json::from_str::<IpcReply>(trimmed).map_err(|e| format!("invalid ipc reply: {e}"))
}

/// Writes a newline-delimited JSON [`IpcEnvelope`] to `stream` and reads back a single [`IpcReply`].
#[cfg(any(unix, test))]
pub(super) fn exchange_ipc_line<S: Read + Write>(
    mut stream: S,
    env: &IpcEnvelope,
) -> Result<IpcReply, String> {
    let payload = serialize_ipc_envelope(env)?;
    let write_res = stream
        .write_all(payload.as_bytes())
        .and_then(|_| stream.flush());

    let limited = stream.take(MAX_IPC_LINE_BYTES as u64);
    let mut reader = BufReader::new(limited);
    let mut line = String::new();
    match write_res {
        Ok(()) => {
            reader.read_line(&mut line).map_err(|e| {
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) {
                    format!("ipc read timed out: {e}")
                } else {
                    format!("ipc read failed: {e}")
                }
            })?;
        }
        Err(write_err) => {
            // If the server rejected an oversized frame early and wrote an error reply before
            // closing the pipe/socket, surface that reply rather than masking it with BrokenPipe.
            if reader.read_line(&mut line).is_ok() && !line.trim().is_empty() {
                if let Ok(reply) = parse_ipc_reply(&line) {
                    return Ok(reply);
                }
            }
            if matches!(
                write_err.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) {
                return Err(format!("ipc write timed out: {write_err}"));
            }
            return Err(format!("ipc write failed: {write_err}"));
        }
    }
    parse_ipc_reply(&line)
}

/// Handles a single accepted IPC connection: reads up to [`MAX_IPC_LINE_BYTES`] + 1 bytes,
/// rejects oversized frames with an explicit error, parses [`IpcEnvelope`], validates `req.auth`
/// against `expected_token`, invokes `handler`, and writes back the newline-delimited [`IpcReply`].
#[cfg(feature = "full")]
pub(super) fn handle_ipc_connection<S, F>(stream: &mut S, expected_token: &str, handler: F)
where
    S: Read + Write,
    F: FnOnce(IpcEnvelope) -> IpcReply,
{
    let mut limited = (&mut *stream).take((MAX_IPC_LINE_BYTES + 1) as u64);
    let mut reader = BufReader::new(&mut limited);
    let mut raw_line = Vec::new();
    let reply = match reader.read_until(b'\n', &mut raw_line) {
        Ok(0) => None,
        Ok(_) if raw_line.len() > MAX_IPC_LINE_BYTES => Some(IpcReply::err(
            "",
            format!("ipc request frame too large: exceeds {MAX_IPC_LINE_BYTES} byte limit"),
        )),
        Ok(_) => match std::str::from_utf8(&raw_line) {
            Ok(line) => match serde_json::from_str::<IpcEnvelope>(line.trim()) {
                Ok(req) => {
                    if !constant_time_eq(req.auth.as_bytes(), expected_token.as_bytes()) {
                        Some(IpcReply::err(req.id, "unauthorized: invalid ipc token"))
                    } else {
                        Some(handler(req))
                    }
                }
                Err(e) => Some(IpcReply::err("", format!("invalid ipc json: {e}"))),
            },
            Err(e) => Some(IpcReply::err("", format!("ipc read error: {e}"))),
        },
        Err(e) => Some(IpcReply::err("", format!("ipc read error: {e}"))),
    };

    if let Some(resp) = reply {
        if let Ok(mut json_line) = serde_json::to_string(&resp) {
            json_line.push('\n');
            let _ = stream.write_all(json_line.as_bytes());
            let _ = stream.flush();
        }
    }
}
