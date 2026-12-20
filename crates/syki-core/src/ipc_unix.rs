//! Unix Domain Socket IPC implementation for macOS/Linux (`#[cfg(unix)]`).

#[cfg(feature = "full")]
use std::fs::File;
#[cfg(feature = "full")]
use std::io::Read;
#[cfg(feature = "full")]
use std::os::unix::net::UnixListener;
use std::os::unix::net::UnixStream;
#[cfg(feature = "full")]
use std::path::PathBuf;
#[cfg(feature = "full")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(feature = "full")]
use std::sync::Arc;
use std::time::Duration;

use crate::rpc::RuntimeEnv;

#[cfg(feature = "full")]
use super::IpcSession;
use super::{IpcEnvelope, IpcReply};

/// Computes the instance-scoped Unix Domain Socket path.
pub fn pipe_name_for(env: &RuntimeEnv) -> String {
    let suffix = super::common::sanitize_instance_id(&env.instance_id);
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
    super::common::encode_token_hex(&buf)
}

pub fn is_pipe_available(pipe_name: &str) -> bool {
    UnixStream::connect(pipe_name).is_ok()
}

/// No-op on Unix (macOS does not require Win32 `AllowSetForegroundWindow`).
pub fn allow_set_foreground_for_pid(_pid: u32) {}

/// Sends a single [`IpcEnvelope`] over the Unix Domain Socket and waits for [`IpcReply`].
pub fn send_ipc_request(pipe_name: &str, env: &IpcEnvelope) -> Result<IpcReply, String> {
    let stream = UnixStream::connect(pipe_name)
        .map_err(|e| format!("failed to connect to socket {pipe_name}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    super::common::exchange_ipc_line(stream, env)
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
        if let Err(e) = super::save_ipc_session(&session_path, &session) {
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
                    super::common::handle_ipc_connection(&mut stream, &token_bg, |req| {
                        handler_bg(req)
                    });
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

    #[cfg(test)]
    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }
}

#[cfg(feature = "full")]
impl Drop for IpcPipeServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn pipe_name_uses_temp_dir_socket_path() {
        let env = RuntimeEnv {
            data_dir: PathBuf::from("."),
            instance_id: "my/inst:01".to_string(),
        };
        let expected = std::env::temp_dir()
            .join("syki-my_inst_01.sock")
            .to_string_lossy()
            .into_owned();
        assert_eq!(pipe_name_for(&env), expected);
    }
}
