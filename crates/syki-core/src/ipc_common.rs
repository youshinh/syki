//! Shared platform-agnostic IPC helpers used by both Windows (`ipc.rs`) and Unix (`ipc_unix.rs`).

use std::io::{BufRead, BufReader, Read, Write};
#[cfg(feature = "full")]
use std::path::Path;

#[cfg(feature = "full")]
use crate::storage::atomic::write_atomic_bytes_nosync;

use super::{IpcEnvelope, IpcReply};
#[cfg(feature = "full")]
use super::{IpcSession, MAX_IPC_LINE_BYTES};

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

/// Persists an [`IpcSession`] atomically as pretty JSON (with `0o600` permissions on Unix).
#[cfg(feature = "full")]
pub fn save_ipc_session(path: &Path, session: &IpcSession) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(session)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_atomic_bytes_nosync(path, &bytes).map_err(std::io::Error::other)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Writes a newline-delimited JSON [`IpcEnvelope`] to `stream` and reads back a single [`IpcReply`].
pub(super) fn exchange_ipc_line<S: Read + Write>(
    mut stream: S,
    env: &IpcEnvelope,
) -> Result<IpcReply, String> {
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

/// Handles a single accepted IPC connection: reads up to [`MAX_IPC_LINE_BYTES`], parses
/// [`IpcEnvelope`], validates `req.auth` against `expected_token`, invokes `handler`,
/// and writes back the newline-delimited [`IpcReply`].
#[cfg(feature = "full")]
pub(super) fn handle_ipc_connection<S, F>(stream: &mut S, expected_token: &str, handler: F)
where
    S: Read + Write,
    F: FnOnce(IpcEnvelope) -> IpcReply,
{
    let mut limited = (&mut *stream).take(MAX_IPC_LINE_BYTES as u64);
    let mut reader = BufReader::new(&mut limited);
    let mut line = String::new();
    let reply = match reader.read_line(&mut line) {
        Ok(0) => None,
        Ok(_) => match serde_json::from_str::<IpcEnvelope>(line.trim()) {
            Ok(req) => {
                if req.auth != expected_token {
                    Some(IpcReply::err(req.id, "unauthorized: invalid ipc token"))
                } else {
                    Some(handler(req))
                }
            }
            Err(e) => Some(IpcReply::err("", format!("invalid ipc json: {e}"))),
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
