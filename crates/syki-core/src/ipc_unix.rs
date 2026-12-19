//! Unix Domain Socket IPC implementation for macOS/Linux (`#[cfg(unix)]`).

#[cfg(feature = "full")]
use std::fs::File;
#[cfg(feature = "full")]
use std::io::Read;
use std::io::{BufRead, BufReader, Write};
#[cfg(feature = "full")]
use std::os::unix::net::UnixListener;
use std::os::unix::net::UnixStream;
#[cfg(feature = "full")]
use std::path::{Path, PathBuf};
#[cfg(feature = "full")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(feature = "full")]
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::rpc::RuntimeEnv;
#[cfg(feature = "full")]
use crate::storage::atomic::write_atomic_bytes_nosync;

#[cfg(feature = "full")]
use super::{IpcSession, MAX_IPC_LINE_BYTES};
use super::{IpcEnvelope, IpcReply};

/// Computes the instance-scoped Unix Domain Socket path.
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
    std::env::temp_dir()
        .join(format!("syki-{suffix}.sock"))
        .to_string_lossy()
        .into_owned()
}

/// Generates a per-process 256-bit cryptographically random hex token from `/dev/urandom`.
#[cfg(feature = "full")]
pub fn generate_token() -> String {
    let mut buf = [0u8; 32];
    let mut f = File::open("/dev/urandom").expect("failed to open /dev/urandom");
    f.read_exact(&mut buf)
        .expect("failed to read random bytes from /dev/urandom");
    let mut hex = String::with_capacity(64);
    for b in buf.iter() {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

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

pub fn is_pipe_available(pipe_name: &str) -> bool {
    UnixStream::connect(pipe_name).is_ok()
}

/// No-op on Unix (macOS does not require Win32 `AllowSetForegroundWindow`).
pub fn allow_set_foreground_for_pid(_pid: u32) {}

/// Sends a single [`IpcEnvelope`] over the Unix Domain Socket and waits for [`IpcReply`].
pub fn send_ipc_request(pipe_name: &str, env: &IpcEnvelope) -> Result<IpcReply, String> {
    let mut stream = UnixStream::connect(pipe_name)
        .map_err(|e| format!("failed to connect to socket {pipe_name}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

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

/// Background Unix Domain Socket listener for single-instance & CLI RPC.
#[cfg(feature = "full")]
pub struct IpcPipeServer {
    pipe_name: String,
    session_path: PathBuf,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

#[cfg(feature = "full")]
impl IpcPipeServer {
    pub fn start<F>(env: &RuntimeEnv, handler: F) -> Result<Self, String>
    where
        F: Fn(IpcEnvelope) -> IpcReply + Send + Sync + 'static,
    {
        use std::os::unix::fs::PermissionsExt;

        let pipe_name = pipe_name_for(env);
        let socket_path = PathBuf::from(&pipe_name);
        if socket_path.exists() {
            if is_pipe_available(&pipe_name) {
                return Err(format!("socket already active: {pipe_name}"));
            }
            let _ = std::fs::remove_file(&socket_path);
        }

        let listener = UnixListener::bind(&socket_path)
            .map_err(|e| format!("failed to bind unix socket {pipe_name}: {e}"))?;
        let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));

        let session_path = super::session_file_path(env);
        let token = generate_token();
        let session = IpcSession {
            pid: std::process::id(),
            pipe_name: pipe_name.clone(),
            token: token.clone(),
        };
        if let Err(e) = save_ipc_session(&session_path, &session) {
            let _ = std::fs::remove_file(&socket_path);
            return Err(format!("failed to write ipc-session.json: {e}"));
        }

        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let handler = Arc::new(handler);
        let token_arc = Arc::new(token);

        let join = std::thread::spawn(move || {
            for incoming in listener.incoming() {
                if stop_bg.load(Ordering::Acquire) {
                    break;
                }
                let Ok(mut stream) = incoming else {
                    continue;
                };
                let handler_bg = Arc::clone(&handler);
                let token_bg = Arc::clone(&token_arc);
                std::thread::spawn(move || {
                    let mut limited = (&mut stream).take(MAX_IPC_LINE_BYTES as u64);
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
                            let _ = stream.write_all(json_line.as_bytes());
                            let _ = stream.flush();
                        }
                    }
                });
            }
        });

        Ok(Self {
            pipe_name,
            session_path,
            stop,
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
        // Wake blocking `listener.incoming()`.
        let _ = UnixStream::connect(&self.pipe_name);
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
        let _ = std::fs::remove_file(&self.pipe_name);
        let _ = std::fs::remove_file(&self.session_path);
    }
}

#[cfg(feature = "full")]
impl Drop for IpcPipeServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[allow(dead_code)]
fn _keep_value_import_used(_: Value) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{load_ipc_session, make_auth_envelope, session_file_path};
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[cfg(feature = "full")]
    fn temp_env(label: &str) -> (PathBuf, RuntimeEnv) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-uipc-{label}-{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let env = RuntimeEnv {
            data_dir: dir.clone(),
            instance_id: format!("t-{label}-{}", nanos % 1_000_000_000),
        };
        (dir, env)
    }

    #[cfg(feature = "full")]
    #[test]
    fn unix_socket_server_handles_auth_and_rejects_bad_tokens() {
        let (dir, env) = temp_env("rt");
        let mut server = IpcPipeServer::start(&env, |req| {
            if req.action == "activate" {
                IpcReply::ok(req.id, json!({ "activated": true }))
            } else {
                IpcReply::ok(req.id, json!({ "method": req.method }))
            }
        })
        .expect("start unix socket server");

        let session = load_ipc_session(&session_file_path(&env)).expect("load session");
        assert!(is_pipe_available(&session.pipe_name));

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
        assert!(!Path::new(&session.pipe_name).exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
