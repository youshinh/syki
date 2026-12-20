//! Unix Domain Socket IPC implementation for macOS/Linux (`#[cfg(unix)]`).

#[cfg(feature = "full")]
use std::fs::File;
#[cfg(feature = "full")]
use std::io::Read;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::ffi::OsStrExt;
#[cfg(feature = "full")]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
#[cfg(feature = "full")]
use std::os::unix::net::UnixListener;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
#[cfg(feature = "full")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(feature = "full")]
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::rpc::RuntimeEnv;
#[cfg(feature = "full")]
use crate::storage::atomic::write_atomic_bytes_nosync_mode;

use super::{IpcEnvelope, IpcReply};
#[cfg(feature = "full")]
use super::{IpcSession, MAX_IPC_LINE_BYTES};

/// Safe upper bound for `sockaddr_un.sun_path` across macOS (104 bytes) and Linux (108 bytes).
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 100;

fn current_euid() -> libc::uid_t {
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

fn short_hash_hex(data_dir: &Path, suffix: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let prime: u64 = 0x0100_0000_01b3;
    for &b in data_dir.as_os_str().as_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(prime);
    }
    hash ^= 0xff;
    hash = hash.wrapping_mul(prime);
    for &b in suffix.as_bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(prime);
    }
    format!("{hash:016x}")
}

fn is_safe_parent_dir(dir: &Path) -> bool {
    if dir.as_os_str().is_empty() {
        return false;
    }
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            !meta.file_type().is_symlink()
                && meta.file_type().is_dir()
                && meta.uid() == current_euid()
                && (meta.mode() & 0o002) == 0
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn verify_private_socket_dir(dir: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(dir)
        .map_err(|e| format!("failed to stat socket directory {}: {e}", dir.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "socket directory must not be a symlink: {}",
            dir.display()
        ));
    }
    if !meta.file_type().is_dir() {
        return Err(format!(
            "socket directory is not a directory: {}",
            dir.display()
        ));
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "socket directory {} owner mismatch: expected uid {expected_uid}, got {}",
            dir.display(),
            meta.uid()
        ));
    }
    let mode = meta.mode() & 0o777;
    if mode != 0o700 {
        return Err(format!(
            "socket directory {} must have mode 0700, got {:04o}",
            dir.display(),
            mode
        ));
    }
    Ok(())
}

#[cfg(feature = "full")]
fn ensure_private_socket_dir(dir: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(dir) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        format!(
                            "failed to create socket parent directory {}: {e}",
                            parent.display()
                        )
                    })?;
                }
            }
            match std::fs::DirBuilder::new().mode(0o700).create(dir) {
                Ok(()) => {
                    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(
                        |e| {
                            format!(
                                "failed to set 0700 permissions on socket directory {}: {e}",
                                dir.display()
                            )
                        },
                    )?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => {
                    return Err(format!(
                        "failed to create private socket directory {}: {e}",
                        dir.display()
                    ));
                }
            }
        }
        Err(err) => {
            return Err(format!(
                "failed to inspect socket directory {}: {err}",
                dir.display()
            ));
        }
    }
    verify_private_socket_dir(dir)
}

fn verify_socket_path_for_client(socket_path: &Path) -> Result<(), String> {
    let parent = socket_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            format!(
                "unix socket path has no parent directory: {}",
                socket_path.display()
            )
        })?;
    verify_private_socket_dir(parent)?;

    let meta = std::fs::symlink_metadata(socket_path)
        .map_err(|e| format!("failed to stat unix socket {}: {e}", socket_path.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "unix socket path must not be a symlink: {}",
            socket_path.display()
        ));
    }
    if !meta.file_type().is_socket() {
        return Err(format!(
            "unix socket path is not a socket: {}",
            socket_path.display()
        ));
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "unix socket {} owner mismatch: expected uid {expected_uid}, got {}",
            socket_path.display(),
            meta.uid()
        ));
    }
    let mode = meta.mode() & 0o777;
    if (mode & 0o077) != 0 {
        return Err(format!(
            "unix socket {} must not grant group or world permissions, got {:04o}",
            socket_path.display(),
            mode
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn peer_uid(stream: &UnixStream) -> Result<libc::uid_t, String> {
    use std::os::unix::io::AsRawFd;

    // SAFETY: `libc::ucred` is a plain C struct safe to zero-initialize and populate via getsockopt.
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(format!(
            "getsockopt(SO_PEERCRED) failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    if len as usize != std::mem::size_of::<libc::ucred>() {
        return Err(format!("unexpected SO_PEERCRED length: {len}"));
    }
    Ok(cred.uid)
}

#[cfg(any(
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
fn peer_uid(stream: &UnixStream) -> Result<libc::uid_t, String> {
    use std::os::unix::io::AsRawFd;

    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    // SAFETY: `getpeereid` writes to the two valid out-pointers for the open socket fd.
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
    if rc != 0 {
        return Err(format!(
            "getpeereid failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(euid)
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
)))]
fn peer_uid(_stream: &UnixStream) -> Result<libc::uid_t, String> {
    Err("peer UID verification is not supported on this Unix platform".to_string())
}

fn verify_peer_uid(stream: &UnixStream, expected_uid: libc::uid_t) -> Result<(), String> {
    let actual_uid = peer_uid(stream)?;
    if actual_uid != expected_uid {
        return Err(format!(
            "ipc peer uid mismatch: expected {expected_uid}, got {actual_uid}"
        ));
    }
    Ok(())
}

#[cfg(feature = "full")]
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn pipe_name_for_with_runtime_dir(env: &RuntimeEnv, xdg_runtime_dir: Option<&Path>) -> String {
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

    let readable_name = format!("syki-{suffix}.sock");
    let hashed_name = format!("s-{}.sock", short_hash_hex(&env.data_dir, suffix));

    if is_safe_parent_dir(&env.data_dir) {
        let data_ipc_dir = env.data_dir.join("ipc");
        let readable_path = data_ipc_dir.join(&readable_name);
        if readable_path.as_os_str().as_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES {
            return readable_path.to_string_lossy().into_owned();
        }
        let hashed_path = data_ipc_dir.join(&hashed_name);
        if hashed_path.as_os_str().as_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES {
            return hashed_path.to_string_lossy().into_owned();
        }
    }

    if let Some(rt_dir) = xdg_runtime_dir {
        if rt_dir.is_absolute() && is_safe_parent_dir(rt_dir) {
            let rt_path = rt_dir.join("syki").join(&hashed_name);
            if rt_path.as_os_str().as_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES {
                return rt_path.to_string_lossy().into_owned();
            }
        }
    }

    std::env::temp_dir()
        .join(format!("syki-{}", current_euid()))
        .join(hashed_name)
        .to_string_lossy()
        .into_owned()
}

/// Computes the instance-scoped Unix Domain Socket path inside a user-private `0700` directory.
pub fn pipe_name_for(env: &RuntimeEnv) -> String {
    let xdg_runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    pipe_name_for_with_runtime_dir(env, xdg_runtime_dir.as_deref())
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
    write_atomic_bytes_nosync_mode(path, &bytes, 0o600).map_err(std::io::Error::other)
}

pub fn is_pipe_available(pipe_name: &str) -> bool {
    let socket_path = Path::new(pipe_name);
    if verify_socket_path_for_client(socket_path).is_err() {
        return false;
    }
    match UnixStream::connect(socket_path) {
        Ok(stream) => verify_peer_uid(&stream, current_euid()).is_ok(),
        Err(_) => false,
    }
}

/// No-op on Unix (macOS does not require Win32 `AllowSetForegroundWindow`).
pub fn allow_set_foreground_for_pid(_pid: u32) {}

/// Sends a single [`IpcEnvelope`] over the Unix Domain Socket and waits for [`IpcReply`].
pub fn send_ipc_request(pipe_name: &str, env: &IpcEnvelope) -> Result<IpcReply, String> {
    let socket_path = Path::new(pipe_name);
    verify_socket_path_for_client(socket_path)?;

    let mut stream = UnixStream::connect(socket_path)
        .map_err(|e| format!("failed to connect to socket {pipe_name}: {e}"))?;
    verify_peer_uid(&stream, current_euid())?;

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
        let pipe_name = pipe_name_for(env);
        let socket_path = PathBuf::from(&pipe_name);
        let socket_dir = socket_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| format!("unix socket path has no parent directory: {pipe_name}"))?;
        ensure_private_socket_dir(socket_dir)?;

        match std::fs::symlink_metadata(&socket_path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing to bind over symlink at unix socket path: {pipe_name}"
                    ));
                }
                if is_pipe_available(&pipe_name) {
                    return Err(format!("socket already active: {pipe_name}"));
                }
                std::fs::remove_file(&socket_path)
                    .map_err(|e| format!("failed to remove stale socket {pipe_name}: {e}"))?;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!("failed to stat unix socket {pipe_name}: {err}"));
            }
        }

        let listener = UnixListener::bind(&socket_path)
            .map_err(|e| format!("failed to bind unix socket {pipe_name}: {e}"))?;
        if let Err(e) =
            std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))
        {
            let _ = std::fs::remove_file(&socket_path);
            return Err(format!(
                "failed to set 0600 permissions on unix socket {pipe_name}: {e}"
            ));
        }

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
        let expected_uid = current_euid();

        let join = std::thread::spawn(move || {
            for incoming in listener.incoming() {
                if stop_bg.load(Ordering::Acquire) {
                    break;
                }
                let Ok(mut stream) = incoming else {
                    continue;
                };
                if verify_peer_uid(&stream, expected_uid).is_err() {
                    continue;
                }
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
                                if !constant_time_eq(req.auth.as_bytes(), token_bg.as_bytes()) {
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
    #[cfg(feature = "full")]
    use crate::ipc::{load_ipc_session, make_auth_envelope, session_file_path};
    #[cfg(feature = "full")]
    use serde_json::json;
    #[cfg(feature = "full")]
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

    #[test]
    fn pipe_name_for_never_places_socket_directly_in_temp_dir_and_bounds_length() {
        let dir = tempfile::tempdir().expect("temp dir");
        let env = RuntimeEnv {
            data_dir: dir.path().to_path_buf(),
            instance_id: "verify-ipc".to_string(),
        };
        let pipe = pipe_name_for(&env);
        let pipe_path = Path::new(&pipe);
        assert_ne!(pipe_path.parent(), Some(std::env::temp_dir().as_path()));
        assert_eq!(pipe_path.parent(), Some(dir.path().join("ipc").as_path()));
        assert!(pipe.len() <= MAX_UNIX_SOCKET_PATH_BYTES);

        // Long data_dir + instance_id must stay within the Unix sun_path limit.
        let deep_data_dir = dir.path().join("a".repeat(90));
        let rt_dir = tempfile::tempdir().expect("rt dir");
        let long_env = RuntimeEnv {
            data_dir: deep_data_dir,
            instance_id: "very-long-instance-identifier-exceeding-limit".to_string(),
        };
        let fallback_pipe = pipe_name_for_with_runtime_dir(&long_env, Some(rt_dir.path()));
        let fallback_path = Path::new(&fallback_pipe);
        assert!(fallback_pipe.len() <= MAX_UNIX_SOCKET_PATH_BYTES);
        assert_eq!(
            fallback_path.parent(),
            Some(rt_dir.path().join("syki").as_path())
        );
    }

    #[test]
    fn peer_uid_verification_accepts_current_user_and_rejects_mismatch() {
        let (a, _b) = UnixStream::pair().expect("unix stream pair");
        let me = current_euid();
        verify_peer_uid(&a, me).expect("current euid must be accepted");
        let err =
            verify_peer_uid(&a, me.wrapping_add(1)).expect_err("mismatched euid must be rejected");
        assert!(err.contains("peer uid mismatch"), "unexpected error: {err}");
    }

    #[cfg(feature = "full")]
    #[test]
    fn constant_time_eq_compares_all_bytes_accurately() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abcdef", b"bbcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
    }

    #[cfg(feature = "full")]
    #[test]
    fn unix_socket_server_enforces_private_permissions_and_auth() {
        let (dir, env) = temp_env("rt");
        let mut server = IpcPipeServer::start(&env, |req| {
            if req.action == "activate" {
                IpcReply::ok(req.id, json!({ "activated": true }))
            } else {
                IpcReply::ok(req.id, json!({ "method": req.method }))
            }
        })
        .expect("start unix socket server");

        let session_path = session_file_path(&env);
        let session = load_ipc_session(&session_path).expect("load session");
        assert!(is_pipe_available(&session.pipe_name));

        // Verify socket directory mode (0700), socket mode (0600), and session file mode (0600).
        let sock_path = Path::new(&session.pipe_name);
        let sock_dir = sock_path.parent().expect("socket parent dir");
        assert_eq!(
            std::fs::symlink_metadata(sock_dir)
                .expect("stat socket dir")
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::symlink_metadata(sock_path)
                .expect("stat socket")
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::symlink_metadata(&session_path)
                .expect("stat session file")
                .mode()
                & 0o777,
            0o600
        );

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
        assert!(!session_path.exists());
        assert!(!sock_path.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "full")]
    #[test]
    fn client_and_server_reject_sockets_in_world_writable_or_permissive_directories() {
        let shared = tempfile::tempdir().expect("shared dir");
        std::fs::set_permissions(shared.path(), std::fs::Permissions::from_mode(0o1777))
            .expect("chmod 1777");
        let rogue_sock = shared.path().join("rogue.sock");
        let listener = UnixListener::bind(&rogue_sock).expect("bind rogue listener");
        std::fs::set_permissions(&rogue_sock, std::fs::Permissions::from_mode(0o777))
            .expect("chmod 0777");
        listener
            .set_nonblocking(true)
            .expect("set nonblocking on rogue listener");

        let req = IpcEnvelope {
            id: "1".to_string(),
            auth: "canary-secret-token".to_string(),
            action: String::new(),
            method: "ui.state".to_string(),
            params: json!({}),
            content: String::new(),
            path: String::new(),
            cwd: String::new(),
            headless: false,
        };
        let rogue_str = rogue_sock.to_string_lossy().into_owned();
        assert!(!is_pipe_available(&rogue_str));
        let err = send_ipc_request(&rogue_str, &req)
            .expect_err("client must refuse world-writable socket dir");
        assert!(
            err.contains("mode 0700"),
            "expected mode 0700 rejection, got: {err}"
        );
        // Ensure no connection was ever attempted against the rogue listener.
        assert!(
            matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "client must not connect to rogue listener"
        );

        // Server must also refuse to start when the pre-existing `ipc` directory is not 0700.
        let (dir, env) = temp_env("bad-dir");
        let ipc_dir = dir.join("ipc");
        std::fs::create_dir_all(&ipc_dir).expect("mkdir ipc");
        std::fs::set_permissions(&ipc_dir, std::fs::Permissions::from_mode(0o755))
            .expect("chmod 0755");
        let err = IpcPipeServer::start(&env, |r| IpcReply::ok(r.id, json!({})))
            .err()
            .expect("server must refuse non-0700 socket directory");
        assert!(
            err.contains("mode 0700"),
            "expected mode 0700 rejection, got: {err}"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(feature = "full")]
    #[test]
    fn client_rejects_world_accessible_socket_inside_0700_directory() {
        let priv_dir = tempfile::tempdir().expect("priv dir");
        std::fs::set_permissions(priv_dir.path(), std::fs::Permissions::from_mode(0o700))
            .expect("chmod 0700");
        let sock = priv_dir.path().join("loose.sock");
        let _listener = UnixListener::bind(&sock).expect("bind listener");
        std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o666))
            .expect("chmod 0666");

        let req = IpcEnvelope {
            id: "1".to_string(),
            auth: "canary-secret-token".to_string(),
            action: String::new(),
            method: "ui.state".to_string(),
            params: json!({}),
            content: String::new(),
            path: String::new(),
            cwd: String::new(),
            headless: false,
        };
        let sock_str = sock.to_string_lossy().into_owned();
        assert!(!is_pipe_available(&sock_str));
        let err = send_ipc_request(&sock_str, &req)
            .expect_err("client must refuse group/world-accessible socket");
        assert!(
            err.contains("group or world permissions"),
            "unexpected error: {err}"
        );
    }
}
