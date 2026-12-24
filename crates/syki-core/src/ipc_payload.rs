//! Private temporary payload handoff files for large CLI-to-GUI IPC transfers.
//!
//! Payloads larger than [`IPC_INLINE_PAYLOAD_LIMIT_BYTES`] are written atomically
//! to `<data_dir>/ipc-payloads/` with owner-only permissions, referenced via
//! `IpcEnvelope::payload_path`, validated and removed by the GUI IPC handler, and
//! cleaned up on CLI send failure or GUI startup.

use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::rpc::RuntimeEnv;
#[cfg(not(unix))]
use crate::storage::atomic::write_atomic_bytes_nosync;
#[cfg(unix)]
use crate::storage::atomic::write_atomic_bytes_nosync_mode;

/// Payloads larger than this threshold (1 MiB) are spooled through a private
/// temporary file under `<data_dir>/ipc-payloads` instead of inline IPC JSON.
pub const IPC_INLINE_PAYLOAD_LIMIT_BYTES: usize = 1024 * 1024;

static PAYLOAD_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Returns the instance-scoped private payload handoff directory (`<data_dir>/ipc-payloads`).
pub fn payload_dir_path(env: &RuntimeEnv) -> PathBuf {
    env.data_dir.join("ipc-payloads")
}

#[cfg(unix)]
fn current_euid() -> libc::uid_t {
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

#[cfg(unix)]
fn verify_private_payload_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    let meta = std::fs::symlink_metadata(dir).map_err(|e| {
        format!(
            "failed to stat ipc payload directory {}: {e}",
            dir.display()
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "ipc payload directory must not be a symlink: {}",
            dir.display()
        ));
    }
    if !meta.file_type().is_dir() {
        return Err(format!(
            "ipc payload directory is not a directory: {}",
            dir.display()
        ));
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "ipc payload directory {} owner mismatch: expected uid {expected_uid}, got {}",
            dir.display(),
            meta.uid()
        ));
    }
    let mode = meta.mode() & 0o777;
    if mode != 0o700 {
        return Err(format!(
            "ipc payload directory {} must have mode 0700, got {:04o}",
            dir.display(),
            mode
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn ensure_private_payload_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    match std::fs::symlink_metadata(dir) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        format!(
                            "failed to create ipc payload parent directory {}: {e}",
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
                                "failed to set 0700 permissions on ipc payload directory {}: {e}",
                                dir.display()
                            )
                        },
                    )?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => {
                    return Err(format!(
                        "failed to create private ipc payload directory {}: {e}",
                        dir.display()
                    ));
                }
            }
        }
        Err(err) => {
            return Err(format!(
                "failed to inspect ipc payload directory {}: {err}",
                dir.display()
            ));
        }
    }
    verify_private_payload_dir(dir)
}

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[cfg(windows)]
fn verify_private_payload_dir(dir: &Path) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;

    let meta = std::fs::symlink_metadata(dir).map_err(|e| {
        format!(
            "failed to stat ipc payload directory {}: {e}",
            dir.display()
        )
    })?;
    if meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return Err(format!(
            "ipc payload directory must not be a symlink: {}",
            dir.display()
        ));
    }
    if !meta.file_type().is_dir() {
        return Err(format!(
            "ipc payload directory is not a directory: {}",
            dir.display()
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn ensure_private_payload_dir(dir: &Path) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::Storage::FileSystem::CreateDirectoryW;

    match std::fs::symlink_metadata(dir) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        format!(
                            "failed to create ipc payload parent directory {}: {e}",
                            parent.display()
                        )
                    })?;
                }
            }
            let sec = super::CurrentUserPipeSecurity::new_private_dir()?;
            let sa = sec.as_security_attributes();
            let dir_h = HSTRING::from(dir.as_os_str());
            let res = unsafe { CreateDirectoryW(&dir_h, Some(&sa)) };
            if let Err(e) = res {
                let last = unsafe { GetLastError() };
                if last != ERROR_ALREADY_EXISTS {
                    return Err(format!(
                        "failed to create private ipc payload directory {}: {e}",
                        dir.display()
                    ));
                }
            }
        }
        Err(err) => {
            return Err(format!(
                "failed to inspect ipc payload directory {}: {err}",
                dir.display()
            ));
        }
    }
    verify_private_payload_dir(dir)
}

#[cfg(not(any(unix, windows)))]
fn verify_private_payload_dir(dir: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(dir).map_err(|e| {
        format!(
            "failed to stat ipc payload directory {}: {e}",
            dir.display()
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "ipc payload directory must not be a symlink: {}",
            dir.display()
        ));
    }
    if !meta.file_type().is_dir() {
        return Err(format!(
            "ipc payload directory is not a directory: {}",
            dir.display()
        ));
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn ensure_private_payload_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| {
        format!(
            "failed to create ipc payload directory {}: {e}",
            dir.display()
        )
    })?;
    verify_private_payload_dir(dir)
}

/// Atomically writes `payload` into a uniquely named private file under `<data_dir>/ipc-payloads`.
pub fn write_ipc_payload_file(env: &RuntimeEnv, payload: &str) -> Result<PathBuf, String> {
    let dir = payload_dir_path(env);
    ensure_private_payload_dir(&dir)?;

    let seq = PAYLOAD_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file_name = format!("payload-{}-{seq}-{nanos}.txt", std::process::id());
    let file_path = dir.join(file_name);

    #[cfg(unix)]
    {
        write_atomic_bytes_nosync_mode(&file_path, payload.as_bytes(), 0o600)
            .map_err(|e| format!("failed to write ipc payload file: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        write_atomic_bytes_nosync(&file_path, payload.as_bytes())
            .map_err(|e| format!("failed to write ipc payload file: {e}"))?;
    }
    Ok(file_path)
}

/// RAII guard for a CLI-created IPC payload handoff file.
///
/// Removes the temporary file best-effort on drop so failed sends or panics
/// never leak payload files under `<data_dir>/ipc-payloads`.
pub struct IpcPayloadFileGuard {
    path: PathBuf,
}

impl IpcPayloadFileGuard {
    pub fn write(env: &RuntimeEnv, payload: &str) -> Result<Self, String> {
        let path = write_ipc_payload_file(env, payload)?;
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn path_string(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for IpcPayloadFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Validates that `raw_path` refers to a non-symlink regular file directly inside
/// `<data_dir>/ipc-payloads`, reads its UTF-8 content, and deletes the file.
///
/// Paths that fail validation are never deleted.
pub fn take_ipc_payload_file(env: &RuntimeEnv, raw_path: &str) -> Result<String, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("missing ipc payload path".to_string());
    }

    let candidate = Path::new(trimmed);
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "ipc payload path must not contain parent traversal: {trimmed}"
        ));
    }

    let payload_dir = payload_dir_path(env);
    verify_private_payload_dir(&payload_dir)?;
    let canonical_dir = std::fs::canonicalize(&payload_dir).map_err(|e| {
        format!(
            "failed to canonicalize ipc payload directory {}: {e}",
            payload_dir.display()
        )
    })?;

    let meta = std::fs::symlink_metadata(candidate)
        .map_err(|e| format!("failed to stat ipc payload file {trimmed}: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err(format!("ipc payload path must not be a symlink: {trimmed}"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!("ipc payload path must not be a symlink: {trimmed}"));
        }
    }
    if !meta.file_type().is_file() {
        return Err(format!(
            "ipc payload path must be a regular file: {trimmed}"
        ));
    }

    let canonical_file = std::fs::canonicalize(candidate)
        .map_err(|e| format!("failed to canonicalize ipc payload file {trimmed}: {e}"))?;
    if canonical_file.parent() != Some(canonical_dir.as_path()) {
        return Err(format!(
            "ipc payload path is outside instance payload directory: {trimmed}"
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let expected_uid = current_euid();
        if meta.uid() != expected_uid {
            return Err(format!(
                "ipc payload file {trimmed} owner mismatch: expected uid {expected_uid}, got {}",
                meta.uid()
            ));
        }
        let mode = meta.mode() & 0o777;
        if (mode & 0o077) != 0 {
            return Err(format!(
                "ipc payload file {trimmed} must not grant group or world permissions, got {:04o}",
                mode
            ));
        }
    }

    // Open the validated file (with O_NOFOLLOW on Unix to prevent TOCTOU symlink swaps),
    // read its bytes, and always remove the verified file afterwards.
    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = open_opts
        .open(&canonical_file)
        .map_err(|e| format!("failed to open ipc payload file {trimmed}: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let fd_meta = file
            .metadata()
            .map_err(|e| format!("failed to fstat ipc payload file {trimmed}: {e}"))?;
        if !fd_meta.file_type().is_file() {
            return Err(format!(
                "ipc payload path must be a regular file: {trimmed}"
            ));
        }
        let expected_uid = current_euid();
        if fd_meta.uid() != expected_uid {
            return Err(format!(
                "ipc payload file {trimmed} owner mismatch: expected uid {expected_uid}, got {}",
                fd_meta.uid()
            ));
        }
        let mode = fd_meta.mode() & 0o777;
        if (mode & 0o077) != 0 {
            return Err(format!(
                "ipc payload file {trimmed} must not grant group or world permissions, got {:04o}",
                mode
            ));
        }
    }

    let mut bytes = Vec::with_capacity(meta.len() as usize);
    let read_res = file.read_to_end(&mut bytes);
    drop(file);
    let _ = std::fs::remove_file(&canonical_file);

    read_res.map_err(|e| format!("failed to read ipc payload file {trimmed}: {e}"))?;
    String::from_utf8(bytes)
        .map_err(|e| format!("ipc payload file {trimmed} is not valid UTF-8: {e}"))
}

/// Removes stale payload files left in `<data_dir>/ipc-payloads` by crashed CLI processes.
///
/// Called on GUI IPC server startup before accepting connections. Returns `Ok(0)` if
/// the directory does not exist yet.
pub fn cleanup_stale_ipc_payloads(env: &RuntimeEnv) -> Result<usize, String> {
    let dir = payload_dir_path(env);
    match std::fs::symlink_metadata(&dir) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => {
            return Err(format!(
                "failed to stat ipc payload directory {}: {err}",
                dir.display()
            ));
        }
        Ok(_) => {}
    }

    verify_private_payload_dir(&dir)?;

    let mut removed = 0usize;
    let entries = std::fs::read_dir(&dir).map_err(|e| {
        format!(
            "failed to read ipc payload directory {}: {e}",
            dir.display()
        )
    })?;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if (ft.is_file() || ft.is_symlink()) && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_env(label: &str) -> (tempfile::TempDir, RuntimeEnv) {
        let dir = tempfile::tempdir().expect("temp dir");
        let env = RuntimeEnv {
            data_dir: dir.path().to_path_buf(),
            instance_id: format!("payload-{label}"),
        };
        (dir, env)
    }

    #[test]
    fn write_and_take_ipc_payload_file_roundtrips_and_deletes() {
        let (_dir, env) = test_env("roundtrip");
        let payload = "line1\n\"quoted\"\\\t日本語";
        let path = write_ipc_payload_file(&env, payload).expect("write payload");
        assert!(path.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let dir_meta =
                std::fs::symlink_metadata(payload_dir_path(&env)).expect("stat payload dir");
            assert_eq!(dir_meta.mode() & 0o777, 0o700);
            let file_meta = std::fs::symlink_metadata(&path).expect("stat payload file");
            assert_eq!(file_meta.mode() & 0o777, 0o600);
        }

        let path_str = path.to_string_lossy().into_owned();
        let loaded = take_ipc_payload_file(&env, &path_str).expect("take payload");
        assert_eq!(loaded, payload);
        assert!(
            !path.exists(),
            "payload file must be removed after take_ipc_payload_file"
        );
    }

    #[test]
    fn payload_file_guard_removes_file_on_drop() {
        let (_dir, env) = test_env("guard");
        let path = {
            let guard = IpcPayloadFileGuard::write(&env, "ephemeral").expect("write guard");
            let p = guard.path().to_path_buf();
            assert!(p.is_file());
            p
        };
        assert!(
            !path.exists(),
            "IpcPayloadFileGuard must remove file on drop"
        );
    }

    #[test]
    fn take_ipc_payload_file_rejects_outside_paths_traversal_and_non_files() {
        let (_dir, env) = test_env("reject-outside");
        // Ensure ipc-payloads dir exists so validation reaches path checks.
        let valid = write_ipc_payload_file(&env, "seed").expect("seed");
        let _ = std::fs::remove_file(&valid);

        let outside = env.data_dir.join("secret.txt");
        std::fs::write(&outside, "do-not-read").expect("write outside");

        let err = take_ipc_payload_file(&env, &outside.to_string_lossy())
            .expect_err("outside path must be rejected");
        assert!(err.contains("outside"), "unexpected error: {err}");
        assert!(
            outside.is_file(),
            "rejected outside file must not be deleted"
        );

        let traversal = payload_dir_path(&env).join("..").join("secret.txt");
        let err_trav = take_ipc_payload_file(&env, &traversal.to_string_lossy())
            .expect_err("parent traversal must be rejected");
        assert!(
            err_trav.contains("parent traversal"),
            "unexpected error: {err_trav}"
        );
        assert!(outside.is_file());

        let subdir = payload_dir_path(&env).join("nested-dir");
        std::fs::create_dir(&subdir).expect("mkdir nested");
        let err_dir = take_ipc_payload_file(&env, &subdir.to_string_lossy())
            .expect_err("directory must be rejected");
        assert!(err_dir.contains("regular file"), "unexpected: {err_dir}");
        assert!(subdir.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn take_ipc_payload_file_rejects_symlinks_and_permissive_files_on_unix() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let (_dir, env) = test_env("reject-unix");
        let valid = write_ipc_payload_file(&env, "seed").expect("seed");
        let _ = std::fs::remove_file(&valid);

        let outside = env.data_dir.join("target.txt");
        std::fs::write(&outside, "secret").expect("write target");

        // 1. Symlink inside ipc-payloads pointing outside.
        let link = payload_dir_path(&env).join("evil-link.txt");
        symlink(&outside, &link).expect("create symlink");
        let err = take_ipc_payload_file(&env, &link.to_string_lossy())
            .expect_err("symlink payload must be rejected");
        assert!(err.contains("symlink"), "unexpected error: {err}");
        assert!(outside.is_file(), "symlink target must remain intact");
        let _ = std::fs::remove_file(&link);

        // 2. Group/world-readable file inside ipc-payloads.
        let loose = payload_dir_path(&env).join("loose.txt");
        std::fs::write(&loose, "loose").expect("write loose");
        std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o644))
            .expect("chmod 0644");
        let err_mode = take_ipc_payload_file(&env, &loose.to_string_lossy())
            .expect_err("permissive payload file must be rejected");
        assert!(
            err_mode.contains("group or world permissions"),
            "unexpected error: {err_mode}"
        );
        let _ = std::fs::remove_file(&loose);

        // 3. Symlinked ipc-payloads directory itself.
        let (_dir2, env2) = test_env("reject-dir-symlink");
        let real_dir = env2.data_dir.join("real-dir");
        std::fs::create_dir(&real_dir).expect("mkdir real");
        std::fs::set_permissions(&real_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 0700");
        symlink(&real_dir, payload_dir_path(&env2)).expect("symlink dir");
        let err_dir_link = write_ipc_payload_file(&env2, "hello")
            .expect_err("symlinked payload dir must be rejected");
        assert!(
            err_dir_link.contains("symlink"),
            "unexpected error: {err_dir_link}"
        );
    }

    #[test]
    fn cleanup_stale_ipc_payloads_skips_missing_dir_and_removes_stale_files() {
        let (_dir, env) = test_env("cleanup");
        assert_eq!(cleanup_stale_ipc_payloads(&env).expect("missing dir"), 0);
        assert!(
            !payload_dir_path(&env).exists(),
            "cleanup must not create missing ipc-payloads dir"
        );

        let p1 = write_ipc_payload_file(&env, "stale-1").expect("write 1");
        let p2 = write_ipc_payload_file(&env, "stale-2").expect("write 2");
        assert!(p1.is_file() && p2.is_file());

        let removed = cleanup_stale_ipc_payloads(&env).expect("cleanup stale");
        assert_eq!(removed, 2);
        assert!(!p1.exists() && !p2.exists());
    }
}
