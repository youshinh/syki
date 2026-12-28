//! Voice cache directory management, audio MIME sniffing, and path confinement.

use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::Local;
use serde::{Deserialize, Serialize};

use crate::speech::temp_file::TempFileGuard;
#[cfg(unix)]
use crate::storage::atomic::write_atomic_bytes_mode;
use crate::storage::atomic::{copy_file_atomic, write_atomic_bytes};
use crate::strip_ascii_prefix_ignore_case;

static TEMP_AUDIO_SEQ: AtomicU64 = AtomicU64::new(0);

/// Metadata for a cached audio recording in `voice-cache/`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCacheEntry {
    pub path: String,
    pub filename: String,
    pub timestamp: String,
    pub size_str: String,
    pub size_bytes: u64,
    pub kind: String,
    pub kept: bool,
}

/// Result returned when keeping a cached voice recording.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeepVoiceCacheResult {
    pub rel_path: String,
    pub file_url: String,
}

pub fn speech_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("speech")
}

pub fn voice_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("voice-cache")
}

pub fn audio_ext_for_mime(mime_type: &str) -> &'static str {
    if mime_type.contains("wav") {
        "wav"
    } else if mime_type.contains("ogg") {
        "ogg"
    } else if mime_type.contains("m4a") || mime_type.contains("mp4") {
        "m4a"
    } else {
        "webm"
    }
}

pub fn sniff_audio_mime(bytes: &[u8], path: Option<&Path>) -> &'static str {
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        return "audio/mp4";
    }
    if bytes.len() >= 4 && &bytes[0..4] == b"OggS" {
        return "audio/ogg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return "audio/wav";
    }
    if let Some(ext) = path.and_then(|p| p.extension()).and_then(|e| e.to_str()) {
        match ext.to_ascii_lowercase().as_str() {
            "wav" => return "audio/wav",
            "ogg" => return "audio/ogg",
            "m4a" | "mp4" => return "audio/mp4",
            _ => {}
        }
    }
    "audio/webm"
}

pub fn format_byte_size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MB", (bytes as f64) / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{} KB", bytes / 1024)
    } else {
        format!("{bytes} B")
    }
}

/// Formats a cache entry timestamp from its filename (`voice-YYYYMMDD-HHMMSS...`,
/// `meeting-YYYYMMDD-HHMMSS...`, `meeting-seg-YYYYMMDD-HHMMSS...`, or `YYYY-MM-DD-HHMMSS...`),
/// falling back to file modification time or current local time.
pub fn format_cache_timestamp(name: &str, meta: Option<&std::fs::Metadata>) -> String {
    for prefix in ["voice-", "meeting-seg-", "meeting-"] {
        if let Some(rest) = strip_ascii_prefix_ignore_case(name, prefix) {
            let bytes = rest.as_bytes();
            if bytes.len() >= 15
                && bytes[8] == b'-'
                && bytes[0..8].iter().all(|b| b.is_ascii_digit())
                && bytes[9..15].iter().all(|b| b.is_ascii_digit())
            {
                let d = &rest[0..8];
                let t = &rest[9..15];
                return format!(
                    "{}/{}/{} {}:{}:{}",
                    &d[0..4],
                    &d[4..6],
                    &d[6..8],
                    &t[0..2],
                    &t[2..4],
                    &t[4..6]
                );
            }
        }
    }
    let bytes = name.as_bytes();
    if bytes.len() >= 17
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'-'
        && bytes[0..4].iter().all(|b| b.is_ascii_digit())
        && bytes[5..7].iter().all(|b| b.is_ascii_digit())
        && bytes[8..10].iter().all(|b| b.is_ascii_digit())
        && bytes[11..17].iter().all(|b| b.is_ascii_digit())
    {
        let y = &name[0..4];
        let m = &name[5..7];
        let d = &name[8..10];
        let t = &name[11..17];
        return format!("{y}/{m}/{d} {}:{}:{}", &t[0..2], &t[2..4], &t[4..6]);
    }
    if let Some(m) = meta {
        if let Ok(modified) = m.modified() {
            let dt: chrono::DateTime<Local> = modified.into();
            return dt.format("%Y/%m/%d %H:%M:%S").to_string();
        }
    }
    Local::now().format("%Y/%m/%d %H:%M:%S").to_string()
}

const MAX_TEMP_CREATE_ATTEMPTS: usize = 32;

fn validate_private_dir_metadata(dir: &Path, meta: &std::fs::Metadata) -> Result<(), String> {
    if meta.file_type().is_symlink() {
        return Err(format!(
            "refusing to use symlinked speech temp directory: {}",
            dir.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "speech temp path is not a directory: {}",
            dir.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let current_uid = unsafe { libc::geteuid() };
        if meta.uid() != current_uid {
            return Err(format!(
                "refusing to use speech temp directory owned by another user: {}",
                dir.display()
            ));
        }
    }
    Ok(())
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            validate_private_dir_metadata(dir, &meta)?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let create_res = {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    std::fs::DirBuilder::new().mode(0o700).create(dir)
                }
                #[cfg(not(unix))]
                {
                    std::fs::create_dir(dir)
                }
            };
            match create_res {
                Ok(()) => {}
                Err(create_err) if create_err.kind() == std::io::ErrorKind::AlreadyExists => {
                    let meta = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
                    validate_private_dir_metadata(dir, &meta)?;
                }
                Err(create_err) => return Err(create_err.to_string()),
            }
        }
        Err(err) => return Err(err.to_string()),
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        let meta = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        validate_private_dir_metadata(dir, &meta)?;
        if (meta.permissions().mode() & 0o077) != 0 {
            return Err(format!(
                "speech temp directory permissions are not owner-only: {}",
                dir.display()
            ));
        }
    }

    Ok(())
}

/// Ensures `speech_dir(data_dir).join("tmp")` exists as a real owner-only (`0o700` on Unix)
/// directory and rejects symlinks.
pub fn ensure_private_speech_tmp_dir(data_dir: &Path) -> Result<PathBuf, String> {
    let speech_root = speech_dir(data_dir);
    if let Ok(meta) = std::fs::symlink_metadata(&speech_root) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "refusing to use symlinked speech directory: {}",
                speech_root.display()
            ));
        }
    }
    std::fs::create_dir_all(&speech_root).map_err(|e| e.to_string())?;
    let tmp_dir = speech_root.join("tmp");
    ensure_private_dir(&tmp_dir)?;
    Ok(tmp_dir)
}

/// Exclusively creates a new owner-only (`0o600` on Unix) temporary file inside `dir`,
/// writes `bytes`, and returns an armed `TempFileGuard`.
pub fn write_private_temp_file(
    dir: &Path,
    prefix: &str,
    ext: &str,
    bytes: &[u8],
) -> Result<TempFileGuard, String> {
    ensure_private_dir(dir)?;
    let pid = std::process::id();
    for _ in 0..MAX_TEMP_CREATE_ATTEMPTS {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = TEMP_AUDIO_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!("{prefix}-{pid}-{nanos}-{seq}.{ext}"));

        let mut open_opts = std::fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }

        let mut file = match open_opts.open(&path) {
            Ok(f) => f,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.to_string()),
        };

        let guard = TempFileGuard::new(path);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
        file.write_all(bytes).map_err(|e| e.to_string())?;
        return Ok(guard);
    }

    Err("failed to allocate unique private temporary audio file".to_string())
}

/// Writes decoded audio bytes to a process-unique owner-only temporary file inside
/// `speech_dir(data_dir).join("tmp")`, guarded by `TempFileGuard`.
pub fn save_audio_bytes_to_temp(
    data_dir: &Path,
    bytes: &[u8],
    mime_type: &str,
) -> Result<TempFileGuard, String> {
    let ext = audio_ext_for_mime(mime_type);
    let tmp_dir = ensure_private_speech_tmp_dir(data_dir)?;
    write_private_temp_file(&tmp_dir, "syki-voice-tmp", ext, bytes)
}

/// Writes decoded audio bytes into `voice_cache_dir(data_dir)` atomically.
pub fn save_audio_bytes_to_cache(
    data_dir: &Path,
    bytes: &[u8],
    mime_type: &str,
) -> Result<PathBuf, String> {
    let ext = audio_ext_for_mime(mime_type);
    let dir = voice_cache_dir(data_dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(|e| e.to_string())?;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let path = dir.join(format!("voice-{stamp}.{ext}"));
    #[cfg(unix)]
    write_atomic_bytes_mode(&path, bytes, 0o600).map_err(|e| e.to_string())?;
    #[cfg(not(unix))]
    write_atomic_bytes(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Lists cached audio files in `voice_cache_dir(data_dir)` plus any optional `(subdir, kind)`
/// pairs (e.g. `&[("meetings", "meeting")]` on Windows), sorted newest-first.
pub fn list_voice_caches(data_dir: &Path, extra_subdirs: &[(&str, &str)]) -> Vec<VoiceCacheEntry> {
    let dir = voice_cache_dir(data_dir);
    let mut out = Vec::new();
    let scan = |target_dir: &Path, kind: &str, out: &mut Vec<VoiceCacheEntry>| {
        let Ok(rd) = std::fs::read_dir(target_dir) else {
            return;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
            if !matches!(
                ext.to_ascii_lowercase().as_str(),
                "wav" | "webm" | "ogg" | "m4a" | "mp4"
            ) {
                continue;
            }
            let meta = entry.metadata().ok();
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            if size_bytes == 0 {
                continue;
            }
            let filename = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            let timestamp = format_cache_timestamp(&filename, meta.as_ref());
            let size_str = format_byte_size(size_bytes);
            let kept = p.with_extension("kept").exists();
            let entry_kind = if kind == "voice"
                && strip_ascii_prefix_ignore_case(&filename, "meeting-").is_some()
            {
                "meeting"
            } else {
                kind
            };
            out.push(VoiceCacheEntry {
                path: p.to_string_lossy().into_owned(),
                filename,
                timestamp,
                size_str,
                size_bytes,
                kind: entry_kind.to_string(),
                kept,
            });
        }
    };
    scan(&dir, "voice", &mut out);
    for &(subdir, kind) in extra_subdirs {
        let sub_path = dir.join(subdir);
        if sub_path.is_dir() {
            scan(&sub_path, kind, &mut out);
        }
    }
    out.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    out
}

/// Optional platform-specific path validator (e.g. Win32 UNC/device path check).
pub type PathValidator<'a> = &'a dyn Fn(&Path) -> Result<(), String>;

/// Validates that `cache_path` is confined inside canonical `voice_cache_dir(data_dir)`
/// (including subdirectories such as `meetings`).
///
/// Accepts an optional platform-specific `path_validator` (e.g. Win32 UNC/device path check).
/// For missing files, resolves the parent directory canonically and requires a single
/// `Component::Normal` filename inside the canonical cache directory so callers such as
/// `discard_voice_cache` can safely handle already-removed files while rejecting escapes.
pub fn resolve_confined_voice_cache_path(
    data_dir: &Path,
    cache_path: &Path,
    path_validator: Option<PathValidator<'_>>,
) -> Result<PathBuf, String> {
    if let Some(validate) = path_validator {
        validate(cache_path)?;
    }
    let cache_dir = voice_cache_dir(data_dir);
    let canon_cache_dir = std::fs::canonicalize(&cache_dir)
        .map_err(|_| "voice cache path is outside the voice cache directory".to_string())?;

    match std::fs::canonicalize(cache_path) {
        Ok(canon_path) => {
            if canon_path.starts_with(&canon_cache_dir) && canon_path != canon_cache_dir {
                Ok(canon_path)
            } else {
                Err("voice cache path is outside the voice cache directory".to_string())
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let Some(Component::Normal(file_name)) = cache_path.components().next_back() else {
                return Err("voice cache path is outside the voice cache directory".to_string());
            };
            let Some(parent) = cache_path.parent() else {
                return Err("voice cache path is outside the voice cache directory".to_string());
            };
            let canon_parent = std::fs::canonicalize(parent)
                .map_err(|_| "voice cache path is outside the voice cache directory".to_string())?;
            if canon_parent.starts_with(&canon_cache_dir) {
                Ok(canon_parent.join(file_name))
            } else {
                Err("voice cache path is outside the voice cache directory".to_string())
            }
        }
        Err(_) => Err("voice cache path is outside the voice cache directory".to_string()),
    }
}

pub fn keep_voice_cache(
    data_dir: &Path,
    cache_path: &Path,
    path_validator: Option<PathValidator<'_>>,
) -> Result<(), String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path, path_validator)?;
    if !confined.is_file() {
        return Err("cache file not found".to_string());
    }
    write_atomic_bytes(&confined.with_extension("kept"), b"1").map_err(|e| e.to_string())
}

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Converts an absolute filesystem path into a `file://` URL.
pub fn file_url_from_path(abs: &Path) -> String {
    let slashed = abs.to_string_lossy().replace('\\', "/");
    let encoded: String = slashed
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect();
    if encoded.starts_with("//") {
        format!("file:{encoded}")
    } else if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

fn sanitize_saved_audio_filename(name: &str) -> String {
    let normalized = name.replace('\\', "/");
    let base_raw = normalized.rsplit('/').next().unwrap_or("");
    let mut out = String::with_capacity(base_raw.len());
    for ch in base_raw.chars() {
        if (ch as u32) < 0x20 || ch as u32 == 0x7f {
            continue;
        }
        match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => out.push('_'),
            _ => out.push(ch),
        }
    }
    let trimmed = out.trim_end_matches([' ', '.']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "file".to_string();
    }
    let (stem, ext) = match trimmed.rfind('.') {
        Some(idx) if idx > 0 => (&trimmed[..idx], Some(&trimmed[idx + 1..])),
        _ => (trimmed, None),
    };
    let safe_stem = if RESERVED_WINDOWS_NAMES
        .iter()
        .any(|r| r.eq_ignore_ascii_case(stem))
    {
        format!("_{stem}")
    } else {
        stem.to_string()
    };
    match ext {
        Some(e) => format!("{safe_stem}.{e}"),
        None => safe_stem,
    }
}

fn unique_saved_audio_path(dir: &Path, file_name: &str) -> (PathBuf, String) {
    let safe_name = sanitize_saved_audio_filename(file_name);
    let (base, ext) = match safe_name.rfind('.') {
        Some(idx) if idx > 0 => (&safe_name[..idx], &safe_name[idx + 1..]),
        _ => (safe_name.as_str(), ""),
    };
    let name_for = |b: &str| -> String {
        if ext.is_empty() {
            b.to_string()
        } else {
            format!("{b}.{ext}")
        }
    };
    let is_free = |p: &Path| !p.exists() && std::fs::symlink_metadata(p).is_err();
    let first = name_for(base);
    let first_path = dir.join(&first);
    if is_free(&first_path) {
        return (first_path, first);
    }
    for i in 2..10_000 {
        let candidate = name_for(&format!("{base}-{i}"));
        let p = dir.join(&candidate);
        if is_free(&p) {
            return (p, candidate);
        }
    }
    let suffix = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let fallback = name_for(&format!("{base}-{suffix}"));
    (dir.join(&fallback), fallback)
}

fn ensure_confined_assets_dir(canon_note_dir: &Path) -> Result<PathBuf, String> {
    let assets_dir = canon_note_dir.join("assets");
    if let Ok(meta) = std::fs::symlink_metadata(&assets_dir) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "assets directory must not be a symlink: {}",
                assets_dir.display()
            ));
        }
    }
    std::fs::create_dir_all(&assets_dir)
        .map_err(|e| format!("failed to create assets dir: {e}"))?;
    let canon_assets = std::fs::canonicalize(&assets_dir)
        .map_err(|e| format!("failed to resolve assets dir: {e}"))?;
    if !canon_assets.starts_with(canon_note_dir) {
        return Err("assets directory resolves outside noteDir".to_string());
    }
    Ok(canon_assets)
}

/// Keeps a cached voice recording either by copying it atomically into
/// `<note_dir>/assets/<dest_name>` (removing the source cache file and any
/// `.kept` sidecar only after the copy succeeds) or, when `note_dir` is empty,
/// by writing a `.kept` sidecar in `voice-cache/`.
pub fn keep_voice_cache_to_note_dir(
    data_dir: &Path,
    cache_path: &Path,
    note_dir: Option<&Path>,
    allowed_roots: &[PathBuf],
    path_validator: Option<PathValidator<'_>>,
) -> Result<KeepVoiceCacheResult, String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path, path_validator)?;
    if !confined.is_file() {
        return Err("cache file not found".to_string());
    }
    let Some(raw_note_dir) = note_dir.filter(|p| !p.as_os_str().is_empty()) else {
        write_atomic_bytes(&confined.with_extension("kept"), b"1").map_err(|e| e.to_string())?;
        return Ok(KeepVoiceCacheResult {
            rel_path: String::new(),
            file_url: file_url_from_path(&confined),
        });
    };

    if let Some(validate) = path_validator {
        validate(raw_note_dir)?;
    }
    if raw_note_dir
        .components()
        .any(|c| matches!(c, Component::ParentDir))
        || raw_note_dir
            .to_string_lossy()
            .split(['/', '\\'])
            .any(|seg| seg == "..")
    {
        return Err("parent directory traversal is not allowed in noteDir".to_string());
    }
    let canon_note_dir =
        std::fs::canonicalize(raw_note_dir).map_err(|_| "noteDir not found".to_string())?;
    if !canon_note_dir.is_dir() {
        return Err("noteDir is not a directory".to_string());
    }
    let mut canon_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .collect();
    if let Ok(canon_data) = std::fs::canonicalize(data_dir) {
        if !canon_roots.iter().any(|r| r == &canon_data) {
            canon_roots.push(canon_data);
        }
    }
    if !canon_roots
        .iter()
        .any(|root| canon_note_dir.starts_with(root))
    {
        return Err("noteDir outside allowed roots".to_string());
    }

    let canon_assets = ensure_confined_assets_dir(&canon_note_dir)?;

    let orig_name = confined
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("voice.wav");
    let (dest_path, dest_name) = unique_saved_audio_path(&canon_assets, orig_name);
    copy_file_atomic(&confined, &dest_path).map_err(|e| e.to_string())?;

    let _ = std::fs::remove_file(&confined);
    let kept_marker = confined.with_extension("kept");
    if kept_marker.exists() {
        let _ = std::fs::remove_file(kept_marker);
    }

    Ok(KeepVoiceCacheResult {
        rel_path: format!("./assets/{dest_name}"),
        file_url: file_url_from_path(&dest_path),
    })
}

pub fn discard_voice_cache(
    data_dir: &Path,
    cache_path: &Path,
    path_validator: Option<PathValidator<'_>>,
) -> Result<(), String> {
    let confined = resolve_confined_voice_cache_path(data_dir, cache_path, path_validator)?;
    if confined.is_dir() {
        return Err("voice cache path is a directory".to_string());
    }
    if confined.exists() {
        std::fs::remove_file(&confined).map_err(|e| e.to_string())?;
    }
    let kept = confined.with_extension("kept");
    if kept.exists() {
        let _ = std::fs::remove_file(kept);
    }
    Ok(())
}

fn is_kept_sidecar(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("kept"))
}

/// Recursively deletes unkept files in `dir`, preserving audio files paired
/// with a `.kept` sidecar (along with their `.kept` sidecars). Returns `true`
/// if `dir` is now empty.
fn discard_unkept_in_dir(dir: &Path) -> Result<bool, String> {
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut kept_stems: std::collections::HashSet<std::ffi::OsString> =
        std::collections::HashSet::new();
    let mut non_kept_stems: std::collections::HashSet<std::ffi::OsString> =
        std::collections::HashSet::new();

    for entry in &entries {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let path = entry.path();
        if let Some(stem) = path.file_stem() {
            if is_kept_sidecar(&path) {
                kept_stems.insert(stem.to_os_string());
            } else {
                non_kept_stems.insert(stem.to_os_string());
            }
        }
    }

    let mut remaining = false;
    for entry in entries {
        let path = entry.path();
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() && !ft.is_symlink() {
            let sub_empty = discard_unkept_in_dir(&path)?;
            if sub_empty {
                std::fs::remove_dir(&path).map_err(|e| e.to_string())?;
            } else {
                remaining = true;
            }
        } else if ft.is_file() {
            let stem = path.file_stem().map(|s| s.to_os_string());
            let preserve = if is_kept_sidecar(&path) {
                stem.as_ref().is_some_and(|s| non_kept_stems.contains(s))
            } else {
                stem.as_ref().is_some_and(|s| kept_stems.contains(s))
            };
            if preserve {
                remaining = true;
            } else {
                std::fs::remove_file(&path).map_err(|e| e.to_string())?;
            }
        } else {
            // Unkept symlink or other non-directory entry: remove link without following.
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
    }

    Ok(!remaining)
}

pub fn discard_all_voice_caches(data_dir: &Path) -> Result<(), String> {
    let dir = voice_cache_dir(data_dir);
    if !dir.exists() {
        return Ok(());
    }
    let meta = std::fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("voice cache root is not a directory".to_string());
    }
    let empty = discard_unkept_in_dir(&dir)?;
    if empty {
        std::fs::remove_dir(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_ext_and_sniff_mime_cover_magic_bytes_and_extensions() {
        assert_eq!(audio_ext_for_mime("audio/wav"), "wav");
        assert_eq!(audio_ext_for_mime("audio/ogg; codecs=opus"), "ogg");
        assert_eq!(audio_ext_for_mime("audio/mp4"), "m4a");
        assert_eq!(audio_ext_for_mime("audio/m4a"), "m4a");
        assert_eq!(audio_ext_for_mime("audio/webm"), "webm");

        assert_eq!(
            sniff_audio_mime(b"\x00\x00\x00\x20ftypisom", None),
            "audio/mp4"
        );
        assert_eq!(sniff_audio_mime(b"OggS\x00\x02", None), "audio/ogg");
        assert_eq!(
            sniff_audio_mime(b"RIFF\x24\x00\x00\x00WAVE", None),
            "audio/wav"
        );
        assert_eq!(
            sniff_audio_mime(b"unknown", Some(Path::new("clip.m4a"))),
            "audio/mp4"
        );
        assert_eq!(sniff_audio_mime(b"unknown", None), "audio/webm");
    }

    #[test]
    fn format_byte_size_formats_b_kb_mb() {
        assert_eq!(format_byte_size(512), "512 B");
        assert_eq!(format_byte_size(2048), "2 KB");
        assert_eq!(format_byte_size(3 * 1024 * 1024 / 2), "1.5 MB");
    }

    #[test]
    fn list_keep_discard_and_confinement_enforce_cache_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save_audio_bytes_to_cache(dir.path(), b"RIFF1234WAVE", "audio/wav").unwrap();
        assert!(saved.is_file());

        let meeting_dir = voice_cache_dir(dir.path()).join("meetings");
        std::fs::create_dir_all(&meeting_dir).unwrap();
        let meeting_file = meeting_dir.join("2026-12-20-101500.wav");
        std::fs::write(&meeting_file, b"RIFF1234WAVE").unwrap();

        keep_voice_cache(dir.path(), &saved, None).unwrap();

        let mac_list = list_voice_caches(dir.path(), &[]);
        assert_eq!(mac_list.len(), 1);
        assert_eq!(mac_list[0].kind, "voice");
        assert!(mac_list[0].kept);

        let win_list = list_voice_caches(dir.path(), &[("meetings", "meeting")]);
        assert_eq!(win_list.len(), 2);
        assert!(win_list.iter().any(|e| e.kind == "meeting"));

        // Outside path must be rejected.
        let outside = dir.path().join("outside.wav");
        std::fs::write(&outside, b"no").unwrap();
        assert!(resolve_confined_voice_cache_path(dir.path(), &outside, None).is_err());
        assert!(discard_voice_cache(dir.path(), &outside, None).is_err());
        assert!(outside.is_file());

        // Custom platform validator error propagates.
        let reject_all = |_p: &Path| Err("platform rejected".to_string());
        let err =
            resolve_confined_voice_cache_path(dir.path(), &saved, Some(&reject_all)).unwrap_err();
        assert_eq!(err, "platform rejected");

        // Discard removes both audio file and .kept sidecar.
        discard_voice_cache(dir.path(), &saved, None).unwrap();
        assert!(!saved.exists());
        assert!(!saved.with_extension("kept").exists());

        // Already-deleted path inside cache dir is allowed to resolve and discard idempotently.
        assert!(discard_voice_cache(dir.path(), &saved, None).is_ok());

        discard_all_voice_caches(dir.path()).unwrap();
        assert!(!voice_cache_dir(dir.path()).exists());
    }

    #[cfg(unix)]
    #[test]
    fn voice_cache_and_temp_audio_enforce_owner_only_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");

        // 1. Fresh voice-cache/ directory is created 0700 and cached audio is 0600.
        let saved = save_audio_bytes_to_cache(dir.path(), b"OggS_DUMMY_MARKER", "audio/ogg")
            .expect("save cached audio");
        let cache_dir = voice_cache_dir(dir.path());
        assert_eq!(
            std::fs::symlink_metadata(&cache_dir)
                .expect("stat voice-cache dir")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::symlink_metadata(&saved)
                .expect("stat cached audio")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        // 2. Pre-existing permissive voice-cache/ (0755) is tightened to 0700 on next write.
        std::fs::set_permissions(&cache_dir, std::fs::Permissions::from_mode(0o755))
            .expect("loosen voice-cache dir");
        let saved_again = save_audio_bytes_to_cache(dir.path(), b"RIFF1234WAVE", "audio/wav")
            .expect("save cached audio into existing dir");
        assert_eq!(
            std::fs::symlink_metadata(&cache_dir)
                .expect("stat tightened voice-cache dir")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::symlink_metadata(&saved_again)
                .expect("stat second cached audio")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        // 3. Temporary audio file in private speech tmp dir is created 0600.
        let temp_guard = save_audio_bytes_to_temp(dir.path(), b"OggS_DUMMY_MARKER", "audio/ogg")
            .expect("save temp audio");
        assert_eq!(
            std::fs::symlink_metadata(temp_guard.path())
                .expect("stat temp audio")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[test]
    fn save_audio_bytes_to_temp_uses_private_speech_tmp_dir_and_cleans_up_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let payload = b"OggS_MARKER_AUDIO_BYTES";
        let expected_tmp_dir = speech_dir(dir.path()).join("tmp");

        let saved_path = {
            let guard = save_audio_bytes_to_temp(dir.path(), payload, "audio/ogg").unwrap();
            let path = guard.path().to_path_buf();
            assert_eq!(path.parent(), Some(expected_tmp_dir.as_path()));
            assert_eq!(path.extension().and_then(|e| e.to_str()), Some("ogg"));
            assert_eq!(std::fs::read(&path).unwrap(), payload);

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir_mode = std::fs::symlink_metadata(&expected_tmp_dir)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                let file_mode = std::fs::symlink_metadata(&path)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777;
                assert_eq!(dir_mode, 0o700, "speech tmp dir must be owner-only 0700");
                assert_eq!(
                    file_mode & 0o077,
                    0,
                    "temp audio file must not be group/world readable"
                );
                assert_eq!(file_mode, 0o600, "temp audio file must be 0600");
            }

            path
        };

        assert!(
            !saved_path.exists(),
            "TempFileGuard must remove temp audio file on drop"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_speech_tmp_dir_rejects_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("outside");
        std::fs::create_dir_all(&target).unwrap();

        let speech_root = speech_dir(dir.path());
        std::fs::create_dir_all(&speech_root).unwrap();
        std::os::unix::fs::symlink(&target, speech_root.join("tmp")).unwrap();

        let err = save_audio_bytes_to_temp(dir.path(), b"OggS", "audio/ogg").unwrap_err();
        assert!(
            err.contains("symlink"),
            "expected symlink rejection error, got: {err}"
        );
    }

    #[test]
    fn format_cache_timestamp_parses_voice_meeting_legacy_and_fallbacks() {
        assert_eq!(
            format_cache_timestamp("voice-20261215-093045-123.wav", None),
            "2026/12/15 09:30:45"
        );
        assert_eq!(
            format_cache_timestamp("meeting-20261215-093045.wav", None),
            "2026/12/15 09:30:45"
        );
        assert_eq!(
            format_cache_timestamp("meeting-seg-20261215-093045-123.wav", None),
            "2026/12/15 09:30:45"
        );
        assert_eq!(
            format_cache_timestamp("MEETING-20261215-093045.wav", None),
            "2026/12/15 09:30:45"
        );
        assert_eq!(
            format_cache_timestamp("Meeting-Seg-20261215-093045-999.wav", None),
            "2026/12/15 09:30:45"
        );
        assert_eq!(
            format_cache_timestamp("2026-12-20-101500.wav", None),
            "2026/12/20 10:15:00"
        );
        assert_eq!(
            format_cache_timestamp("2026-12-27-101500会議.wav", None),
            "2026/12/27 10:15:00"
        );

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fallback.wav");
        std::fs::write(&file, b"RIFF1234WAVE").unwrap();
        let meta = std::fs::metadata(&file).unwrap();
        let expected_mtime: chrono::DateTime<Local> = meta.modified().unwrap().into();
        let expected_mtime_str = expected_mtime.format("%Y/%m/%d %H:%M:%S").to_string();

        // Prefixed non-meeting name, malformed meeting timestamps, and legacy-like names
        // with multi-byte UTF-8 or non-digit bytes must fall back to mtime without panicking.
        for name in [
            "my-meeting-20261215-093045.wav",
            "meeting-bad.wav",
            "meeting-seg-20261215-bad.wav",
            "meeting-20261215_093045.wav",
            "meeting-あいうえお-123456.wav",
            "2026-12-27-1会議.wav",
            "2026-12-27-あいう.wav",
            "2026-12-27-12会議.wav",
            "あ1-12-27-123456.wav",
            "2026-é-27-123456.wav",
            "2026-12-é-123456.wav",
            "2026-12-27-12345a",
        ] {
            assert_eq!(
                format_cache_timestamp(name, Some(&meta)),
                expected_mtime_str,
                "expected mtime fallback for {name}"
            );
        }

        // Without metadata, malformed timestamps (including CJK legacy names) fall back to Local::now() format.
        for name in ["meeting-bad.wav", "2026-12-27-1会議.wav"] {
            let now_fallback = format_cache_timestamp(name, None);
            assert_eq!(now_fallback.len(), 19, "unexpected format for {name}");
            assert_eq!(&now_fallback[4..5], "/");
            assert_eq!(&now_fallback[7..8], "/");
            assert_eq!(&now_fallback[10..11], " ");
            assert_eq!(&now_fallback[13..14], ":");
            assert_eq!(&now_fallback[16..17], ":");
        }
    }

    #[test]
    fn list_voice_caches_classifies_flat_meeting_files_and_preserves_other_kinds() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = voice_cache_dir(dir.path());
        std::fs::create_dir_all(&cache_dir).unwrap();

        let files = [
            (
                "meeting-20261215-093045.wav",
                "meeting",
                Some("2026/12/15 09:30:45"),
            ),
            (
                "meeting-seg-20261215-093500-123.wav",
                "meeting",
                Some("2026/12/15 09:35:00"),
            ),
            (
                "MEETING-20261215-094000.wav",
                "meeting",
                Some("2026/12/15 09:40:00"),
            ),
            (
                "voice-20261215-092000-456.wav",
                "voice",
                Some("2026/12/15 09:20:00"),
            ),
            ("my-meeting-20261215-091000.wav", "voice", None),
        ];
        for (name, _, _) in &files {
            std::fs::write(cache_dir.join(name), b"RIFF1234WAVE").unwrap();
        }

        let legacy_dir = cache_dir.join("meetings");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::write(legacy_dir.join("2026-12-15-090500.wav"), b"RIFF1234WAVE").unwrap();

        // Without extra_subdirs (macOS style), flat meeting-* files are still classified as meeting.
        let flat_only = list_voice_caches(dir.path(), &[]);
        assert_eq!(flat_only.len(), files.len());
        for (name, expected_kind, expected_ts) in &files {
            let entry = flat_only
                .iter()
                .find(|e| e.filename == *name)
                .unwrap_or_else(|| panic!("missing entry {name}"));
            assert_eq!(entry.kind, *expected_kind, "wrong kind for {name}");
            if let Some(ts) = expected_ts {
                assert_eq!(entry.timestamp, *ts, "wrong timestamp for {name}");
            }
        }

        // With Windows extra_subdirs, legacy meetings/ files are also included as meeting.
        let with_legacy = list_voice_caches(dir.path(), &[("meetings", "meeting")]);
        assert_eq!(with_legacy.len(), files.len() + 1);
        let legacy = with_legacy
            .iter()
            .find(|e| e.filename == "2026-12-15-090500.wav")
            .expect("missing legacy meeting entry");
        assert_eq!(legacy.kind, "meeting");
        assert_eq!(legacy.timestamp, "2026/12/15 09:05:00");

        // Entries are sorted newest-first by timestamp.
        assert!(with_legacy
            .windows(2)
            .all(|w| w[0].timestamp >= w[1].timestamp));
    }

    #[test]
    fn list_voice_caches_handles_cjk_legacy_filenames_without_panicking() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = voice_cache_dir(dir.path());
        let meetings_dir = cache_dir.join("meetings");
        std::fs::create_dir_all(&meetings_dir).unwrap();

        let root_cjk = cache_dir.join("2026-12-27-1会議.wav");
        let sub_cjk = meetings_dir.join("2026-12-27-12会議.wav");
        let valid_with_cjk_suffix = meetings_dir.join("2026-12-27-101500会議.wav");
        for path in [&root_cjk, &sub_cjk, &valid_with_cjk_suffix] {
            std::fs::write(path, b"RIFF1234WAVE").unwrap();
        }

        let expected_root_ts: chrono::DateTime<Local> = std::fs::metadata(&root_cjk)
            .unwrap()
            .modified()
            .unwrap()
            .into();
        let expected_sub_ts: chrono::DateTime<Local> = std::fs::metadata(&sub_cjk)
            .unwrap()
            .modified()
            .unwrap()
            .into();

        let entries = list_voice_caches(dir.path(), &[("meetings", "meeting")]);
        assert_eq!(entries.len(), 3);

        let root_entry = entries
            .iter()
            .find(|e| e.filename == "2026-12-27-1会議.wav")
            .expect("missing root CJK legacy entry");
        assert_eq!(root_entry.kind, "voice");
        assert_eq!(
            root_entry.timestamp,
            expected_root_ts.format("%Y/%m/%d %H:%M:%S").to_string()
        );

        let sub_entry = entries
            .iter()
            .find(|e| e.filename == "2026-12-27-12会議.wav")
            .expect("missing meetings CJK legacy entry");
        assert_eq!(sub_entry.kind, "meeting");
        assert_eq!(
            sub_entry.timestamp,
            expected_sub_ts.format("%Y/%m/%d %H:%M:%S").to_string()
        );

        let valid_entry = entries
            .iter()
            .find(|e| e.filename == "2026-12-27-101500会議.wav")
            .expect("missing valid legacy entry with CJK suffix");
        assert_eq!(valid_entry.kind, "meeting");
        assert_eq!(valid_entry.timestamp, "2026/12/27 10:15:00");
    }

    #[test]
    fn keep_voice_cache_to_note_dir_copies_cleans_source_and_enforces_confinement() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let note_dir = dir.path().join("notes");
        let untrusted_dir = dir.path().join("untrusted");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::create_dir_all(&untrusted_dir).unwrap();

        let payload = b"RIFF\x24\x00\x00\x00WAVEfmt ";
        let cached = save_audio_bytes_to_cache(&data_dir, payload, "audio/wav").unwrap();

        // 1. Empty note_dir writes .kept sidecar and returns { relPath: "", fileUrl }.
        let kept = keep_voice_cache_to_note_dir(&data_dir, &cached, Some(Path::new("")), &[], None)
            .unwrap();
        assert_eq!(kept.rel_path, "");
        assert!(kept.file_url.starts_with("file://"));
        assert!(cached.is_file());
        assert!(cached.with_extension("kept").is_file());

        // 2. Untrusted note_dir is rejected and leaves source cache intact.
        let err = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&untrusted_dir),
            std::slice::from_ref(&note_dir),
            None,
        )
        .unwrap_err();
        assert!(err.contains("outside allowed roots"), "err={err}");
        assert!(cached.is_file());

        // 3. Parent directory traversal in note_dir is rejected.
        let traversal = note_dir.join("..").join("untrusted");
        let err = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&traversal),
            std::slice::from_ref(&note_dir),
            None,
        )
        .unwrap_err();
        assert!(err.contains("parent directory traversal"), "err={err}");
        assert!(cached.is_file());

        // 4. Custom path validator rejection leaves source cache intact.
        let reject_note = |p: &Path| {
            if p == note_dir {
                Err("validator rejected noteDir".to_string())
            } else {
                Ok(())
            }
        };
        let err = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&note_dir),
            std::slice::from_ref(&note_dir),
            Some(&reject_note),
        )
        .unwrap_err();
        assert_eq!(err, "validator rejected noteDir");
        assert!(cached.is_file());

        // 5. Authorized note_dir copies atomically to <noteDir>/assets/ and removes source + .kept.
        let copied = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&note_dir),
            std::slice::from_ref(&note_dir),
            None,
        )
        .unwrap();
        assert!(copied.rel_path.starts_with("./assets/"));
        assert!(copied.file_url.starts_with("file://"));
        let dest = note_dir.join(copied.rel_path.trim_start_matches("./"));
        assert!(dest.is_file());
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        assert!(
            !cached.exists(),
            "source cache file must be removed after atomic copy"
        );
        assert!(
            !cached.with_extension("kept").exists(),
            "source .kept sidecar must be removed after atomic copy"
        );
    }

    #[cfg(unix)]
    #[test]
    fn keep_voice_cache_to_note_dir_rejects_symlinked_assets_dir() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let note_dir = dir.path().join("notes");
        let outside_dir = dir.path().join("outside");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&note_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::os::unix::fs::symlink(&outside_dir, note_dir.join("assets")).unwrap();

        let cached = save_audio_bytes_to_cache(&data_dir, b"RIFF1234WAVE", "audio/wav").unwrap();
        let err = keep_voice_cache_to_note_dir(
            &data_dir,
            &cached,
            Some(&note_dir),
            std::slice::from_ref(&note_dir),
            None,
        )
        .unwrap_err();
        assert!(err.contains("symlink"), "err={err}");
        assert!(
            cached.is_file(),
            "source cache must remain intact on symlink rejection"
        );
    }

    #[test]
    fn discard_all_voice_caches_preserves_kept_files_and_deletes_unkept() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let cache_dir = voice_cache_dir(&data_dir);
        let meetings_dir = cache_dir.join("meetings");
        let empty_sub = cache_dir.join("ephemeral");
        std::fs::create_dir_all(&meetings_dir).unwrap();
        std::fs::create_dir_all(&empty_sub).unwrap();

        let kept_voice = cache_dir.join("voice-20261215-090000-001.wav");
        let unkept_voice = cache_dir.join("voice-20261215-090500-002.wav");
        let kept_meeting = meetings_dir.join("2026-12-15-091000.wav");
        let unkept_meeting = meetings_dir.join("2026-12-15-091500.wav");
        let unkept_ephemeral = empty_sub.join("voice-20261215-092000-003.wav");

        for p in [
            &kept_voice,
            &unkept_voice,
            &kept_meeting,
            &unkept_meeting,
            &unkept_ephemeral,
        ] {
            std::fs::write(p, b"RIFF1234WAVE").unwrap();
        }
        keep_voice_cache(&data_dir, &kept_voice, None).unwrap();
        keep_voice_cache(&data_dir, &kept_meeting, None).unwrap();

        discard_all_voice_caches(&data_dir).unwrap();

        assert!(kept_voice.is_file(), "kept voice audio must be preserved");
        assert!(
            kept_voice.with_extension("kept").is_file(),
            "kept voice sidecar must be preserved"
        );
        assert!(!unkept_voice.exists(), "unkept voice audio must be deleted");
        assert!(
            kept_meeting.is_file(),
            "kept meeting audio must be preserved"
        );
        assert!(
            kept_meeting.with_extension("kept").is_file(),
            "kept meeting sidecar must be preserved"
        );
        assert!(
            !unkept_meeting.exists(),
            "unkept meeting audio must be deleted"
        );
        assert!(
            !empty_sub.exists(),
            "subdirectory with only unkept files must be removed"
        );

        // Removing the remaining kept files explicitly and running discard_all cleans up voice-cache/.
        discard_voice_cache(&data_dir, &kept_voice, None).unwrap();
        discard_voice_cache(&data_dir, &kept_meeting, None).unwrap();
        discard_all_voice_caches(&data_dir).unwrap();
        assert!(!cache_dir.exists());
    }
}
