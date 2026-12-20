//! Minimal POSIX PTY manager for macOS (`syki-mac`).
//!
//! Uses `libc::openpty` + `fork` + `execvp` directly so zero new external
//! crates are needed beyond `libc` (already in `Cargo.lock`).

use std::collections::HashMap;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Value};
use syki_core::pty_helpers;

#[derive(Clone)]
struct PtySession {
    label: String,
    master_fd: i32,
    child_pid: i32,
    writer: Arc<Mutex<()>>,
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    next_id: AtomicU64,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
        }
    }

    pub fn available_presets_json() -> String {
        let mut out: Vec<Value> = pty_helpers::ai_preset_entries(
            resolve_executable("claude").is_some(),
            resolve_executable("codex").is_some(),
            resolve_executable("agy").is_some(),
        )
        .into_iter()
        .filter(|entry| entry.available)
        .map(|entry| json!({ "id": entry.id, "available": true }))
        .collect();
        // shell (zsh) is always available on macOS
        out.push(json!({ "id": "shell", "available": true }));
        serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_string())
    }

    pub fn suggest_dirs_json(active_file_path: &str) -> String {
        let active = active_file_path.trim();
        let active_opt = if active.is_empty() {
            None
        } else {
            Some(active)
        };
        let cwd = std::env::current_dir().ok();
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let dirs = pty_helpers::suggest_dirs(active_opt, cwd.as_deref(), home.as_deref(), |_| true);
        serde_json::to_string(&dirs).unwrap_or_else(|_| "[]".to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start<F>(
        &self,
        explicit_id: &str,
        preset: &str,
        dir: &str,
        label: &str,
        cli_session_id: &str,
        cols: u16,
        rows: u16,
        emit_js: F,
    ) -> Result<Value, String>
    where
        F: Fn(String) + Send + Sync + 'static,
    {
        let clean_preset = preset
            .trim()
            .trim_start_matches("admin:")
            .to_ascii_lowercase();
        let preset_id = if clean_preset.is_empty() {
            "shell"
        } else {
            clean_preset.as_str()
        };

        let (prog_path, args, title) = resolve_preset_command(preset_id)?;
        let work_dir = resolve_work_dir(dir);
        let work_dir_str = work_dir.to_string_lossy().to_string();

        let id = if !explicit_id.trim().is_empty() {
            explicit_id.trim().to_string()
        } else {
            let n = self.next_id.fetch_add(1, Ordering::Relaxed);
            format!("pty-{n}")
        };

        let cols = if cols == 0 { 80 } else { cols };
        let rows = if rows == 0 { 24 } else { rows };

        let mut master_fd: libc::c_int = -1;
        let mut slave_fd: libc::c_int = -1;
        let mut ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };

        let open_rc = unsafe {
            libc::openpty(
                &mut master_fd,
                &mut slave_fd,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut ws,
            )
        };
        if open_rc != 0 {
            return Err(format!(
                "openpty failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let prog_c = CString::new(prog_path.to_string_lossy().as_bytes())
            .map_err(|_| "invalid program path".to_string())?;
        let mut arg_cs: Vec<CString> = Vec::with_capacity(args.len() + 1);
        arg_cs.push(prog_c.clone());
        for a in &args {
            arg_cs.push(CString::new(a.as_str()).map_err(|_| "invalid arg".to_string())?);
        }
        let mut argv_ptrs: Vec<*const libc::c_char> = arg_cs.iter().map(|c| c.as_ptr()).collect();
        argv_ptrs.push(std::ptr::null());

        let work_dir_c = CString::new(work_dir_str.as_bytes()).ok();
        let path_env = build_path_env();
        let path_c = CString::new(format!("PATH={path_env}")).ok();

        let pid = unsafe { libc::fork() };
        if pid < 0 {
            unsafe {
                libc::close(master_fd);
                libc::close(slave_fd);
            }
            return Err(format!("fork failed: {}", std::io::Error::last_os_error()));
        }

        if pid == 0 {
            // Child process
            unsafe {
                libc::close(master_fd);
                libc::setsid();
                libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0);
                libc::dup2(slave_fd, libc::STDIN_FILENO);
                libc::dup2(slave_fd, libc::STDOUT_FILENO);
                libc::dup2(slave_fd, libc::STDERR_FILENO);
                if slave_fd > 2 {
                    libc::close(slave_fd);
                }
                if let Some(ref wd) = work_dir_c {
                    libc::chdir(wd.as_ptr());
                }
                libc::putenv(c"TERM=xterm-256color".as_ptr() as *mut libc::c_char);
                libc::putenv(c"COLORTERM=truecolor".as_ptr() as *mut libc::c_char);
                if let Some(ref pe) = path_c {
                    libc::putenv(pe.as_ptr() as *mut libc::c_char);
                }
                if std::env::var_os("LANG").is_none() {
                    libc::putenv(c"LANG=ja_JP.UTF-8".as_ptr() as *mut libc::c_char);
                }
                libc::execvp(prog_c.as_ptr(), argv_ptrs.as_ptr());
                libc::_exit(127);
            }
        }

        // Parent process
        unsafe {
            libc::close(slave_fd);
        }

        let session = PtySession {
            label: label.trim().to_string(),
            master_fd,
            child_pid: pid,
            writer: Arc::new(Mutex::new(())),
        };

        if let Ok(mut map) = self.sessions.lock() {
            map.insert(id.clone(), session);
        }

        let sessions_ref = Arc::clone(&self.sessions);
        let id_for_reader = id.clone();
        let emit_js = Arc::new(emit_js);
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                let n = unsafe {
                    libc::read(master_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
                };
                if n > 0 {
                    let b64 = b64_encode(&buf[..n as usize]);
                    let id_json = serde_json::to_string(&id_for_reader).unwrap_or_default();
                    let b64_json = serde_json::to_string(&b64).unwrap_or_default();
                    emit_js(format!(
                        "window.__onPtyData && window.__onPtyData({id_json}, {b64_json});"
                    ));
                } else {
                    break;
                }
            }

            let mut status: libc::c_int = 0;
            let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
            let exit_code = if waited == pid {
                if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else if libc::WIFSIGNALED(status) {
                    128 + libc::WTERMSIG(status)
                } else {
                    -1
                }
            } else {
                0
            };

            if let Ok(mut map) = sessions_ref.lock() {
                if let Some(s) = map.get(&id_for_reader) {
                    if s.master_fd == master_fd {
                        map.remove(&id_for_reader);
                    }
                }
            }

            unsafe {
                libc::close(master_fd);
            }

            let id_json = serde_json::to_string(&id_for_reader).unwrap_or_default();
            emit_js(format!(
                "window.__onPtyExit && window.__onPtyExit({id_json}, {exit_code}, \"\");"
            ));
        });

        Ok(json!({
            "id": id,
            "title": title,
            "label": label.trim(),
            "preset": preset_id,
            "dir": work_dir_str,
            "cliSessionId": cli_session_id,
        }))
    }

    pub fn write_b64(&self, id: &str, b64: &str) -> Result<(), String> {
        let (fd, lock) = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| "pty lock poisoned".to_string())?;
            let s = map
                .get(id)
                .ok_or_else(|| format!("unknown pty session: {id}"))?;
            (s.master_fd, Arc::clone(&s.writer))
        };
        let bytes = b64_decode(b64)?;
        if bytes.is_empty() {
            return Ok(());
        }
        let _guard = lock
            .lock()
            .map_err(|_| "pty write lock poisoned".to_string())?;
        let mut written = 0usize;
        while written < bytes.len() {
            let n = unsafe {
                libc::write(
                    fd,
                    bytes[written..].as_ptr() as *const libc::c_void,
                    bytes.len() - written,
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(format!("pty write failed: {err}"));
            }
            written += n as usize;
        }
        Ok(())
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let fd = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| "pty lock poisoned".to_string())?;
            let s = map
                .get(id)
                .ok_or_else(|| format!("unknown pty session: {id}"))?;
            s.master_fd
        };
        let ws = libc::winsize {
            ws_row: rows.max(1),
            ws_col: cols.max(1),
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
        if rc != 0 {
            return Err(format!(
                "pty resize failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    pub fn rename(&self, id: &str, label: &str) {
        if let Ok(mut map) = self.sessions.lock() {
            if let Some(s) = map.get_mut(id) {
                s.label = label.trim().to_string();
            }
        }
    }

    pub fn close(&self, id: &str) {
        let removed = self.sessions.lock().ok().and_then(|mut map| map.remove(id));
        if let Some(s) = removed {
            unsafe {
                libc::kill(s.child_pid, libc::SIGHUP);
                libc::kill(s.child_pid, libc::SIGTERM);
            }
        }
    }
}

fn build_path_env() -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Ok(p) = std::env::var("PATH") {
        for item in p.split(':') {
            if !item.is_empty() && !parts.iter().any(|x| x == item) {
                parts.push(item.to_string());
            }
        }
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let extras = [
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
        "/usr/sbin".to_string(),
        "/sbin".to_string(),
        if home.is_empty() {
            String::new()
        } else {
            format!("{home}/.local/bin")
        },
        if home.is_empty() {
            String::new()
        } else {
            format!("{home}/.npm-global/bin")
        },
    ];
    for e in extras {
        if !e.is_empty() && !parts.iter().any(|x| x == &e) {
            parts.push(e);
        }
    }
    parts.join(":")
}

fn resolve_executable(name: &str) -> Option<PathBuf> {
    let path_env = build_path_env();
    for dir in path_env.split(':') {
        if dir.is_empty() {
            continue;
        }
        let candidate = Path::new(dir).join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_work_dir(dir: &str) -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    pty_helpers::resolve_work_dir(dir, home.as_deref(), |_| true)
}

fn resolve_preset_command(preset: &str) -> Result<(PathBuf, Vec<String>, String), String> {
    match preset {
        "shell" | "zsh" | "cmd" => {
            let shell = std::env::var("SHELL")
                .ok()
                .map(PathBuf::from)
                .filter(|p| p.is_file())
                .unwrap_or_else(|| PathBuf::from("/bin/zsh"));
            let title = shell
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("zsh")
                .to_string();
            Ok((shell, vec!["-l".to_string()], title))
        }
        "cc" | "claude" | "claude-code" => {
            let path = resolve_executable("claude")
                .ok_or_else(|| "claude command not found on PATH".to_string())?;
            Ok((path, vec![], "Claude Code".to_string()))
        }
        "codex" => {
            let path = resolve_executable("codex")
                .ok_or_else(|| "codex command not found on PATH".to_string())?;
            Ok((path, vec![], "Codex".to_string()))
        }
        "agy" | "antigravity" | "gemini" => {
            let path = resolve_executable("agy")
                .ok_or_else(|| "agy command not found on PATH".to_string())?;
            Ok((path, vec![], "Agy".to_string()))
        }
        other => Err(format!("unknown terminal preset: {other}")),
    }
}

fn b64_encode(input: &[u8]) -> String {
    STANDARD.encode(input)
}

fn b64_decode(input: &str) -> Result<Vec<u8>, String> {
    if input.bytes().any(|b| b.is_ascii_whitespace()) {
        let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        STANDARD.decode(cleaned).map_err(|e| e.to_string())
    } else {
        STANDARD.decode(input.as_bytes()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn b64_roundtrip_and_whitespace_stripping() {
        for sample in [b"".as_slice(), b"a", b"ab", b"abc", b"hello pty!\r\n"] {
            let encoded = b64_encode(sample);
            let decoded = b64_decode(&encoded).unwrap();
            assert_eq!(decoded, sample);
        }
        assert_eq!(b64_decode("  aGVs\n bG8=\t").unwrap(), b"hello");
        assert_eq!(b64_decode("   \r\n\t ").unwrap(), b"");
        assert!(b64_decode("!!!invalid!!!").is_err());
    }
}
