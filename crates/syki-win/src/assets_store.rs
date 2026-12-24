//! Asset persistence (`saveAsset` / `importAssetFile`) for pasted images & dropped files (#05).

use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use chrono::Local;
use serde::Serialize;

pub const MAX_ASSET_BYTES: usize = 25 * 1024 * 1024;

const ALLOWED_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "webm", "ogg", "m4a", "mp3", "wav", "pdf", "txt", "md",
];

/// Explicit allowlist of safe non-executable extensions permitted for drag-and-drop asset import.
/// Covers `ALLOWED_EXTS` plus safe image, media, document, data, and archive formats.
const ALLOWED_IMPORT_EXTS: &[&str] = &[
    // ALLOWED_EXTS
    "png", "jpg", "jpeg", "gif", "webp", "webm", "ogg", "m4a", "mp3", "wav", "pdf", "txt", "md",
    // Additional safe non-executable formats for drag-and-drop import
    "bmp", "ico", "mp4", "csv", "tsv", "json", "yaml", "yml", "toml", "log", "docx", "xlsx", "pptx",
    "rtf", "odt", "ods", "odp", "zip", "gz", "tar",
];

fn is_allowed_import_ext(ext: &str) -> bool {
    if ext.is_empty() {
        return false;
    }
    let lower = ext.to_ascii_lowercase();
    ALLOWED_IMPORT_EXTS.contains(&lower.as_str())
}

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetResult {
    pub abs_path: String,
    pub rel_path: String,
    pub file_url: String,
}

/// Strips an optional `data:...;base64,` prefix, validates encoded length, and decodes up to `cap_bytes`.
pub fn decode_capped_base64(input: &str, cap_bytes: usize) -> Result<Vec<u8>, String> {
    let mut s = input.trim();
    if s.starts_with("data:") {
        if let Some(idx) = s.find(',') {
            s = &s[idx + 1..];
        }
    }
    let max_encoded_len = cap_bytes.div_ceil(3).saturating_mul(4).saturating_add(8);
    let bytes = if s.bytes().any(|b| b.is_ascii_whitespace()) {
        let non_ws_len = s.bytes().filter(|b| !b.is_ascii_whitespace()).count();
        if non_ws_len > max_encoded_len {
            return Err("asset payload exceeds maximum size".to_string());
        }
        let mut cleaned = Vec::with_capacity(non_ws_len);
        cleaned.extend(s.bytes().filter(|b| !b.is_ascii_whitespace()));
        STANDARD
            .decode(&cleaned)
            .map_err(|e| format!("base64 decode failed: {e}"))?
    } else {
        if s.len() > max_encoded_len {
            return Err("asset payload exceeds maximum size".to_string());
        }
        STANDARD
            .decode(s.as_bytes())
            .map_err(|e| format!("base64 decode failed: {e}"))?
    };
    if bytes.len() > cap_bytes {
        return Err("asset payload exceeds maximum size".to_string());
    }
    Ok(bytes)
}

/// Sanitizes an arbitrary filename into a safe single-component Windows filename.
pub fn sanitize_asset_filename(name: &str) -> String {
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

fn resolve_asset_root(
    base_dir: &str,
    app_data_dir: &Path,
    allowed_roots: &[PathBuf],
) -> Result<(PathBuf, PathBuf, bool), String> {
    let trimmed = base_dir.trim();
    if trimmed.is_empty() {
        std::fs::create_dir_all(app_data_dir)
            .map_err(|e| format!("failed to create app_data_dir: {e}"))?;
        let canon_app = std::fs::canonicalize(app_data_dir)
            .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
        return Ok((app_data_dir.to_path_buf(), canon_app, false));
    }
    let p = Path::new(trimmed);
    crate::dialogs::validate_local_path(p)?;
    if p.components().any(|c| matches!(c, Component::ParentDir))
        || trimmed.split(['/', '\\']).any(|seg| seg == "..")
    {
        return Err(format!(
            "base_dir must not contain parent traversal: {trimmed}"
        ));
    }
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("current_dir failed: {e}"))?
            .join(p)
    };
    let canon_abs = std::fs::canonicalize(&abs).map_err(|_| {
        format!(
            "base_dir does not exist or is not a directory: {}",
            abs.display()
        )
    })?;
    if !canon_abs.is_dir() {
        return Err(format!(
            "base_dir does not exist or is not a directory: {}",
            abs.display()
        ));
    }

    let mut canon_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .collect();
    if let Ok(canon_app) = std::fs::canonicalize(app_data_dir) {
        if !canon_roots.iter().any(|r| r == &canon_app) {
            canon_roots.push(canon_app);
        }
    }
    if !canon_roots.iter().any(|root| canon_abs.starts_with(root)) {
        return Err(format!(
            "base_dir is outside allowed roots: {}",
            abs.display()
        ));
    }

    Ok((abs, canon_abs, true))
}

pub(crate) fn ensure_confined_assets_dir(
    root: &Path,
    canon_root: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let assets_dir = root.join("assets");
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
    if !canon_assets.starts_with(canon_root) {
        return Err(format!(
            "assets directory resolves outside allowed root: {}",
            assets_dir.display()
        ));
    }
    Ok((assets_dir, canon_assets))
}

/// Picks a non-colliding file path in `dir` for `base` and optional `ext` (without leading `.`),
/// checking both `exists()` and `symlink_metadata()` so broken symlinks are not overwritten.
/// Tries `base`, then `base-2` .. `base-9999`, and finally `base-<fallback_suffix()>`.
pub(crate) fn unique_path_in_dir(
    dir: &Path,
    base: &str,
    ext: &str,
    fallback_suffix: impl FnOnce() -> String,
) -> (PathBuf, String) {
    unique_path_in_dir_with_limit(dir, base, ext, 10_000, fallback_suffix)
}

fn unique_path_in_dir_with_limit(
    dir: &Path,
    base: &str,
    ext: &str,
    max_index_exclusive: usize,
    fallback_suffix: impl FnOnce() -> String,
) -> (PathBuf, String) {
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
    for i in 2..max_index_exclusive {
        let candidate = name_for(&format!("{base}-{i}"));
        let p = dir.join(&candidate);
        if is_free(&p) {
            return (p, candidate);
        }
    }
    let suffix = fallback_suffix();
    let fallback = name_for(&format!("{base}-{suffix}"));
    (dir.join(&fallback), fallback)
}

fn unique_asset_path(dir: &Path, base: &str, ext: &str) -> (PathBuf, String) {
    unique_path_in_dir(dir, base, ext, || "copy".to_string())
}

fn write_confined_asset(
    app_data_dir: &Path,
    allowed_roots: &[PathBuf],
    base_dir: &str,
    base_name: &str,
    ext: &str,
    data_base64: &str,
) -> Result<AssetResult, String> {
    let data = decode_capped_base64(data_base64, MAX_ASSET_BYTES)?;
    let (root, canon_root, has_base_dir) =
        resolve_asset_root(base_dir, app_data_dir, allowed_roots)?;
    let (assets_dir, _canon_assets) = ensure_confined_assets_dir(&root, &canon_root)?;

    let (abs_path, name) = unique_asset_path(&assets_dir, base_name, ext);
    std::fs::write(&abs_path, &data).map_err(|e| format!("failed to write asset: {e}"))?;

    Ok(AssetResult {
        abs_path: abs_path.to_string_lossy().into_owned(),
        rel_path: if has_base_dir {
            format!("./assets/{name}")
        } else {
            String::new()
        },
        file_url: file_url_from_path(&abs_path),
    })
}

/// Writes a whitelisted base64 payload to `<root>/assets/YYYY-MM-DD-HHmmss.<ext>`.
pub fn save_asset(
    app_data_dir: &Path,
    allowed_roots: &[PathBuf],
    base_dir: &str,
    ext: &str,
    data_base64: &str,
) -> Result<AssetResult, String> {
    let clean_ext = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if !ALLOWED_EXTS.contains(&clean_ext.as_str()) {
        return Err(format!("disallowed asset extension: {clean_ext}"));
    }
    let stamp = Local::now().format("%Y-%m-%d-%H%M%S").to_string();
    write_confined_asset(
        app_data_dir,
        allowed_roots,
        base_dir,
        &stamp,
        &clean_ext,
        data_base64,
    )
}

/// Writes an imported file payload to `<root>/assets/<sanitized-name>`, deduplicating collisions.
/// Any filename with an extension (including dotfiles) must match `ALLOWED_IMPORT_EXTS`;
/// extensionless filenames without a `.` are permitted as they have no executable association.
pub fn import_asset_file(
    app_data_dir: &Path,
    allowed_roots: &[PathBuf],
    base_dir: &str,
    file_name: &str,
    data_base64: &str,
) -> Result<AssetResult, String> {
    let sanitized = sanitize_asset_filename(file_name);
    if let Some((_, check_ext)) = sanitized.rsplit_once('.') {
        if !is_allowed_import_ext(check_ext) {
            return Err(format!(
                "disallowed asset extension: {}",
                check_ext.to_ascii_lowercase()
            ));
        }
    }
    let (base, ext) = match sanitized.rfind('.') {
        Some(idx) if idx > 0 => (&sanitized[..idx], &sanitized[idx + 1..]),
        _ => (sanitized.as_str(), ""),
    };
    write_confined_asset(
        app_data_dir,
        allowed_roots,
        base_dir,
        base,
        ext,
        data_base64,
    )
}

fn is_disallowed_image_path(path: &str) -> bool {
    if crate::dialogs::validate_local_path(Path::new(path)).is_err() {
        return true;
    }
    // Reject any parent-directory traversal component across both POSIX and Windows separators.
    path.trim().split(['/', '\\']).any(|seg| seg == "..")
}

fn canonical_ancestor_in_roots(path: &Path, allowed_roots: &[PathBuf]) -> bool {
    let mut cur = path.parent();
    while let Some(dir) = cur {
        if let Ok(canon) = std::fs::canonicalize(dir) {
            return allowed_roots.iter().any(|root| canon.starts_with(root));
        }
        cur = dir.parent();
    }
    false
}

const MIME_PLAIN: &str = "text/plain; charset=utf-8";

/// Structured HTTP response payload for dynamic virtual-origin routes (`/api/image`, `/__ext/`, etc.).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResourceResponse {
    pub status: u16,
    pub mime: &'static str,
    pub body: Vec<u8>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub content_length: Option<u64>,
}

impl ResourceResponse {
    pub fn simple(status: u16, mime: &'static str, body: Vec<u8>) -> Self {
        Self {
            status,
            mime,
            body,
            etag: None,
            last_modified: None,
            content_length: None,
        }
    }

    pub(crate) fn forbidden() -> Self {
        Self::simple(403, MIME_PLAIN, b"Forbidden".to_vec())
    }

    pub(crate) fn not_found() -> Self {
        Self::simple(404, MIME_PLAIN, b"Not Found".to_vec())
    }

    pub(crate) fn payload_too_large() -> Self {
        Self::simple(413, MIME_PLAIN, b"Payload Too Large".to_vec())
    }
}

impl From<(u16, &'static str, Vec<u8>)> for ResourceResponse {
    fn from((status, mime, body): (u16, &'static str, Vec<u8>)) -> Self {
        Self::simple(status, mime, body)
    }
}

/// Computes a weak `ETag` token from file length and modification timestamp.
pub fn etag_from_metadata(meta: &std::fs::Metadata) -> String {
    let len = meta.len();
    let (secs, nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));
    format!("W/\"{len:x}-{secs:x}-{nanos:x}\"")
}

/// Formats a file's modification timestamp as an HTTP IMF-fixdate `Last-Modified` header value.
pub fn last_modified_from_metadata(meta: &std::fs::Metadata) -> Option<String> {
    let modified = meta.modified().ok()?;
    let dt: chrono::DateTime<chrono::Utc> = modified.into();
    Some(dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string())
}

/// Returns `true` when an `If-None-Match` header value matches `current_etag` (RFC 9110 weak comparison).
pub fn if_none_match_matches(header_value: &str, current_etag: &str) -> bool {
    fn strip_weak(s: &str) -> &str {
        let t = s.trim();
        t.strip_prefix("W/")
            .or_else(|| t.strip_prefix("w/"))
            .unwrap_or(t)
            .trim()
    }
    let target = strip_weak(current_etag);
    if target.is_empty() {
        return false;
    }
    header_value.split(',').any(|candidate| {
        let c = candidate.trim();
        c == "*" || strip_weak(c) == target
    })
}

/// Serves a canonicalized regular file with optional size cap, `ETag`/`Last-Modified` headers,
/// conditional `If-None-Match` (`304 Not Modified`), and `HEAD` support.
pub(crate) fn serve_canonical_file(
    canonical_path: &Path,
    mime: &'static str,
    method: &str,
    if_none_match: Option<&str>,
    max_bytes: Option<usize>,
) -> ResourceResponse {
    let Ok(meta) = std::fs::metadata(canonical_path) else {
        return ResourceResponse::not_found();
    };
    if !meta.is_file() {
        return ResourceResponse::not_found();
    }
    if max_bytes.is_some_and(|limit| meta.len() > limit as u64) {
        return ResourceResponse::payload_too_large();
    }

    let etag = etag_from_metadata(&meta);
    let last_modified = last_modified_from_metadata(&meta);
    if if_none_match.is_some_and(|inm| if_none_match_matches(inm, &etag)) {
        return ResourceResponse {
            status: 304,
            mime,
            body: Vec::new(),
            etag: Some(etag),
            last_modified,
            content_length: None,
        };
    }
    if method.eq_ignore_ascii_case("HEAD") {
        return ResourceResponse {
            status: 200,
            mime,
            body: Vec::new(),
            etag: Some(etag),
            last_modified,
            content_length: Some(meta.len()),
        };
    }

    match std::fs::read(canonical_path) {
        Ok(bytes) => {
            if max_bytes.is_some_and(|limit| bytes.len() > limit) {
                return ResourceResponse::payload_too_large();
            }
            let len = bytes.len() as u64;
            ResourceResponse {
                status: 200,
                mime,
                body: bytes,
                etag: Some(etag),
                last_modified,
                content_length: Some(len),
            }
        }
        Err(_) => ResourceResponse::not_found(),
    }
}

/// Stateful `/api/image` route handler that caches canonicalized `active_note_dir`
/// and `<app_data_dir>/assets` roots to avoid redundant `canonicalize` syscalls
/// while still canonicalizing every target file path on each request.
pub struct LocalImageRoute {
    app_data_dir: PathBuf,
    canon_app_assets: Mutex<Option<PathBuf>>,
    canon_note_dir: Mutex<Option<(PathBuf, PathBuf)>>,
}

impl LocalImageRoute {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let canon_app_assets = std::fs::canonicalize(app_data_dir.join("assets")).ok();
        Self {
            app_data_dir,
            canon_app_assets: Mutex::new(canon_app_assets),
            canon_note_dir: Mutex::new(None),
        }
    }

    fn resolve_allowed_roots(&self, active_note_dir: Option<&Path>) -> Vec<PathBuf> {
        let mut allowed_roots = Vec::with_capacity(2);
        if let Some(note_dir) = active_note_dir {
            let mut guard = self
                .canon_note_dir
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let cached = match guard.as_ref() {
                Some((raw, canon)) if raw.as_path() == note_dir => Some(canon.clone()),
                _ => {
                    let resolved = std::fs::canonicalize(note_dir).ok();
                    *guard = resolved
                        .as_ref()
                        .map(|canon| (note_dir.to_path_buf(), canon.clone()));
                    resolved
                }
            };
            if let Some(canon) = cached {
                allowed_roots.push(canon);
            }
        }
        {
            let mut guard = self
                .canon_app_assets
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = std::fs::canonicalize(self.app_data_dir.join("assets")).ok();
            }
            if let Some(canon) = guard.as_ref() {
                allowed_roots.push(canon.clone());
            }
        }
        allowed_roots
    }

    pub fn serve_request(
        &self,
        rel_path: &str,
        active_note_dir: Option<&Path>,
        method: &str,
        if_none_match: Option<&str>,
    ) -> Option<ResourceResponse> {
        serve_local_image_with_roots(rel_path, active_note_dir, method, if_none_match, || {
            self.resolve_allowed_roots(active_note_dir)
        })
    }
}

fn serve_local_image_with_roots<F: FnOnce() -> Vec<PathBuf>>(
    rel_path: &str,
    active_note_dir: Option<&Path>,
    method: &str,
    if_none_match: Option<&str>,
    resolve_roots: F,
) -> Option<ResourceResponse> {
    let (route, query) = match rel_path.split_once('?') {
        Some((r, q)) => (r, q),
        None => (rel_path, ""),
    };
    if route != "/api/image" {
        return None;
    }
    let raw_path = query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, _)| *k == "path")
        .map(|(_, v)| percent_decode_utf8(v))
        .unwrap_or_default();
    let trimmed = raw_path.trim();
    if is_disallowed_image_path(trimmed) {
        return Some(ResourceResponse::forbidden());
    }
    let path = Path::new(trimmed);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => return Some(ResourceResponse::forbidden()),
    };

    let allowed_roots = resolve_roots();
    if allowed_roots.is_empty() {
        return Some(ResourceResponse::forbidden());
    }

    let candidate = if path.is_absolute() || trimmed.starts_with('/') || trimmed.starts_with('\\') {
        path.to_path_buf()
    } else if let Some(note_dir) = active_note_dir {
        note_dir.join(path)
    } else {
        return Some(ResourceResponse::forbidden());
    };

    let canonical_target = match std::fs::canonicalize(&candidate) {
        Ok(p) => p,
        Err(_) => {
            if canonical_ancestor_in_roots(&candidate, &allowed_roots) {
                return Some(ResourceResponse::not_found());
            }
            return Some(ResourceResponse::forbidden());
        }
    };

    if !allowed_roots
        .iter()
        .any(|root| canonical_target.starts_with(root))
    {
        return Some(ResourceResponse::forbidden());
    }

    Some(serve_canonical_file(
        &canonical_target,
        mime,
        method,
        if_none_match,
        Some(MAX_ASSET_BYTES),
    ))
}

const MAX_DRAW_JSON_BYTES: usize = 2 * 1024 * 1024;

static SIDECAR_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn ensure_sidecar_is_regular_or_missing(
    sidecar: &Path,
) -> Result<Option<std::fs::Metadata>, String> {
    let meta = match std::fs::symlink_metadata(sidecar) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed to stat drawing sidecar: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err(format!(
            "drawing sidecar must not be a symlink: {}",
            sidecar.display()
        ));
    }
    if !meta.file_type().is_file() {
        return Err(format!(
            "drawing sidecar must be a regular file: {}",
            sidecar.display()
        ));
    }
    Ok(Some(meta))
}

fn validate_confined_sidecar(sidecar: &Path, allowed_roots: &[PathBuf]) -> Result<(), String> {
    if ensure_sidecar_is_regular_or_missing(sidecar)?.is_none() {
        return Ok(());
    }
    let canon_sidecar = std::fs::canonicalize(sidecar)
        .map_err(|e| format!("failed to resolve drawing sidecar: {e}"))?;
    if !allowed_roots
        .iter()
        .any(|root| canon_sidecar.starts_with(root))
    {
        return Err(format!(
            "drawing sidecar resolves outside allowed roots: {}",
            sidecar.display()
        ));
    }
    Ok(())
}

fn write_sidecar_via_temp_file(sidecar: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = sidecar
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "invalid drawing sidecar path".to_string())?;
    let seq = SIDECAR_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".syki-draw-{}-{seq}.tmp", std::process::id()));
    let write_res: Result<(), String> = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("failed to create drawing sidecar temp file: {e}"))?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| format!("failed to write drawing sidecar: {e}"))?;
        drop(file);
        ensure_sidecar_is_regular_or_missing(sidecar)?;
        std::fs::rename(&tmp_path, sidecar)
            .map_err(|e| format!("failed to replace drawing sidecar: {e}"))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

fn is_allowed_draw_image_ext(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico"
    )
}

fn resolve_confined_image_sidecar(
    image_path: &str,
    active_note_dir: Option<&Path>,
    app_data_dir: &Path,
    extra_roots: &[PathBuf],
) -> Result<PathBuf, String> {
    let trimmed = image_path.trim();
    if trimmed.is_empty() || is_disallowed_image_path(trimmed) {
        return Err("invalid image path".to_string());
    }
    let path = Path::new(trimmed);
    if !is_allowed_draw_image_ext(path) {
        return Err("unsupported image extension".to_string());
    }

    let mut allowed_roots = Vec::new();
    if let Ok(canon) = std::fs::canonicalize(app_data_dir.join("assets")) {
        allowed_roots.push(canon);
    }
    for root in extra_roots {
        if let Ok(canon) = std::fs::canonicalize(root) {
            if !allowed_roots.iter().any(|r| r == &canon) {
                allowed_roots.push(canon);
            }
        }
    }
    if allowed_roots.is_empty() {
        return Err("no allowed image root".to_string());
    }

    let candidate = if path.is_absolute() || trimmed.starts_with('/') || trimmed.starts_with('\\') {
        path.to_path_buf()
    } else if let Some(note_dir) = active_note_dir {
        let mut joined = note_dir.to_path_buf();
        for comp in path.components() {
            match comp {
                std::path::Component::CurDir => {}
                std::path::Component::Normal(part) => joined.push(part),
                _ => return Err("invalid image path".to_string()),
            }
        }
        joined
    } else {
        return Err("relative image path requires active note directory".to_string());
    };

    let canonical_img =
        std::fs::canonicalize(&candidate).map_err(|_| "image file not found".to_string())?;
    if !allowed_roots
        .iter()
        .any(|root| canonical_img.starts_with(root))
    {
        return Err("image path outside allowed roots".to_string());
    }

    let mut sidecar_os = canonical_img.into_os_string();
    sidecar_os.push(".draw.json");
    let sidecar = PathBuf::from(sidecar_os);
    validate_confined_sidecar(&sidecar, &allowed_roots)?;
    Ok(sidecar)
}

/// Loads the `<image>.draw.json` sidecar if present and within `MAX_DRAW_JSON_BYTES`.
pub fn load_image_drawing(
    image_path: &str,
    active_note_dir: Option<&Path>,
    app_data_dir: &Path,
    extra_roots: &[PathBuf],
) -> Result<Option<String>, String> {
    let sidecar =
        resolve_confined_image_sidecar(image_path, active_note_dir, app_data_dir, extra_roots)?;
    let Some(meta) = ensure_sidecar_is_regular_or_missing(&sidecar)? else {
        return Ok(None);
    };
    if meta.len() > MAX_DRAW_JSON_BYTES as u64 {
        return Err("drawing sidecar exceeds size limit".to_string());
    }
    let text = std::fs::read_to_string(&sidecar)
        .map_err(|e| format!("failed to read drawing sidecar: {e}"))?;
    Ok(Some(text))
}

/// Saves or deletes `<image>.draw.json` sidecar. Empty `json_content` removes the sidecar.
pub fn save_image_drawing(
    image_path: &str,
    json_content: &str,
    active_note_dir: Option<&Path>,
    app_data_dir: &Path,
    extra_roots: &[PathBuf],
) -> Result<bool, String> {
    let sidecar =
        resolve_confined_image_sidecar(image_path, active_note_dir, app_data_dir, extra_roots)?;
    if json_content.trim().is_empty() {
        if ensure_sidecar_is_regular_or_missing(&sidecar)?.is_none() {
            return Ok(true);
        }
        match std::fs::remove_file(&sidecar) {
            Ok(()) => return Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
            Err(e) => return Err(format!("failed to remove drawing sidecar: {e}")),
        }
    }
    if json_content.len() > MAX_DRAW_JSON_BYTES {
        return Err("drawing JSON exceeds size limit".to_string());
    }
    serde_json::from_str::<serde_json::Value>(json_content)
        .map_err(|e| format!("invalid drawing JSON: {e}"))?;
    ensure_sidecar_is_regular_or_missing(&sidecar)?;
    write_sidecar_via_temp_file(&sidecar, json_content.as_bytes())?;
    Ok(true)
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(crate) fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-assets-{label}-{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn save_asset_writes_with_rel_path_and_rejects_bad_ext() {
        let app_dir = temp_dir("app");
        let note_dir = temp_dir("note");
        let allowed = [app_dir.clone(), note_dir.clone()];
        let b64 = STANDARD.encode(b"hello png");

        let res = save_asset(&app_dir, &allowed, note_dir.to_str().unwrap(), "png", &b64)
            .expect("saveAsset");
        assert!(res.rel_path.starts_with("./assets/"));
        assert!(res.rel_path.ends_with(".png"));
        assert!(Path::new(&res.abs_path).is_file());

        let fallback =
            save_asset(&app_dir, &allowed, "", "txt", &b64).expect("fallback to app_dir");
        assert_eq!(fallback.rel_path, "");
        assert!(Path::new(&fallback.abs_path).starts_with(&app_dir));

        assert!(save_asset(&app_dir, &allowed, "", "exe", &b64).is_err());

        let _ = std::fs::remove_dir_all(app_dir);
        let _ = std::fs::remove_dir_all(note_dir);
    }

    #[test]
    fn import_asset_file_sanitizes_traversal_reserved_names_and_collisions() {
        let app_dir = temp_dir("imp-app");
        let note_dir = temp_dir("imp-note");
        let allowed = [app_dir.clone(), note_dir.clone()];
        let b64 = STANDARD.encode(b"pdf-bytes");

        let r1 = import_asset_file(
            &app_dir,
            &allowed,
            note_dir.to_str().unwrap(),
            "../../etc/report.pdf",
            &b64,
        )
        .expect("import 1");
        assert_eq!(r1.rel_path, "./assets/report.pdf");

        let r2 = import_asset_file(
            &app_dir,
            &allowed,
            note_dir.to_str().unwrap(),
            "report.pdf",
            &b64,
        )
        .expect("import 2");
        assert_eq!(r2.rel_path, "./assets/report-2.pdf");

        assert_eq!(sanitize_asset_filename("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_asset_filename("../.."), "file");

        let _ = std::fs::remove_dir_all(app_dir);
        let _ = std::fs::remove_dir_all(note_dir);
    }

    #[test]
    fn import_asset_file_rejects_dangerous_extensions_and_unsafe_base_dirs() {
        let app_dir = temp_dir("imp-sec-app");
        let note_dir = temp_dir("imp-sec-note");
        let outside_dir = temp_dir("imp-sec-outside");
        let allowed = [app_dir.clone(), note_dir.clone()];
        let note_dir_str = note_dir.to_str().unwrap();
        let outside_dir_str = outside_dir.to_str().unwrap();
        let b64 = STANDARD.encode(b"payload");

        for blocked_name in [
            "dropper.exe",
            "DROPPER.EXE",
            "script.bat",
            "SCRIPT.BAT..  ",
            "payload.ps1",
            "vector.svg",
            "page.html",
            "page.HTM",
            "doc.xhtml",
            "run.cmd",
            "run.com",
            "setup.msi",
            "macro.vbs",
            "macro.vbe",
            "code.js",
            "code.jse",
            "job.wsf",
            "job.wsh",
            "app.hta",
            "shortcut.lnk",
            "screen.scr",
            "old.pif",
            "panel.cpl",
            "keys.reg",
            ".exe",
            "marker.xml",
            "payload.XML",
            "hook.dll",
            "help.chm",
            "macro.docm",
            "macro.xlsm",
            "archive.iso",
            ".bashrc",
        ] {
            let err = import_asset_file(&app_dir, &allowed, note_dir_str, blocked_name, &b64)
                .expect_err(&format!("expected {blocked_name} to be rejected"));
            assert!(
                err.contains("disallowed asset extension"),
                "unexpected error for {blocked_name}: {err}"
            );
        }
        assert!(
            !note_dir.join("assets").exists(),
            "assets dir must not be created when extension is rejected"
        );

        let traversal_dir = format!("{note_dir_str}/../outside");
        let missing_dir = note_dir.join("does-not-exist");
        let file_not_dir = note_dir.join("regular.txt");
        std::fs::write(&file_not_dir, b"hi").unwrap();
        for bad_base in [
            r"\\evil.example\share",
            "//evil.example/share",
            r"\/evil.example/share",
            r"\\?\C:\Windows",
            r"\??\C:\Windows",
            "../outside",
            r"..\outside",
            traversal_dir.as_str(),
            missing_dir.to_str().unwrap(),
            file_not_dir.to_str().unwrap(),
            outside_dir_str,
        ] {
            assert!(
                import_asset_file(&app_dir, &allowed, bad_base, "safe.pdf", &b64).is_err(),
                "expected import_asset_file to reject base_dir: {bad_base:?}"
            );
            assert!(
                save_asset(&app_dir, &allowed, bad_base, "png", &b64).is_err(),
                "expected save_asset to reject base_dir: {bad_base:?}"
            );
        }
        assert!(
            !outside_dir.join("assets").exists(),
            "outside_dir/assets must not be created"
        );

        // Verification check: inert marker payload against outside_dir must fail for both APIs.
        let payload_b64 = "bWFya2Vy";
        let import_res = import_asset_file(
            &app_dir,
            &allowed,
            outside_dir_str,
            "marker.xml",
            payload_b64,
        );
        let save_res = save_asset(&app_dir, &allowed, outside_dir_str, "txt", payload_b64);
        assert!(import_res.is_err());
        assert!(save_res.is_err());
        assert!(!outside_dir.join("assets").exists());

        // Safe extensions (including allowlisted document/data/archive formats), extensionless files,
        // and empty base_dir fallback continue to work.
        for safe_name in [
            "report.pdf",
            "photo.PNG",
            "notes.txt",
            "data.csv",
            "config.json",
            "spec.docx",
            "sheet.xlsx",
            "deck.pptx",
            "bundle.zip",
            "README",
        ] {
            let res = import_asset_file(&app_dir, &allowed, note_dir_str, safe_name, &b64)
                .unwrap_or_else(|e| panic!("expected {safe_name} to succeed, got: {e}"));
            assert_eq!(res.rel_path, format!("./assets/{safe_name}"));
            assert!(Path::new(&res.abs_path).is_file());
        }

        let fallback = import_asset_file(&app_dir, &allowed, "", "fallback.txt", &b64)
            .expect("empty base_dir");
        assert_eq!(fallback.rel_path, "");
        assert!(Path::new(&fallback.abs_path).starts_with(&app_dir));

        let _ = std::fs::remove_dir_all(app_dir);
        let _ = std::fs::remove_dir_all(note_dir);
        let _ = std::fs::remove_dir_all(outside_dir);
    }

    #[test]
    fn asset_store_rejects_symlinked_base_dir_and_symlinked_assets_dir() {
        let app_dir = temp_dir("sym-app");
        let note_dir = temp_dir("sym-note");
        let outside_dir = temp_dir("sym-outside");
        let allowed = [app_dir.clone(), note_dir.clone()];
        let b64 = STANDARD.encode(b"marker");

        // 1. Symlinked base_dir inside allowed note_dir pointing to outside_dir must be rejected.
        let escape_base = note_dir.join("escape-base");
        match crate::test_support::create_dir_symlink(&outside_dir, &escape_base) {
            Ok(()) => {
                let escape_base_str = escape_base.to_str().unwrap();
                assert!(
                    save_asset(&app_dir, &allowed, escape_base_str, "png", &b64).is_err(),
                    "save_asset must reject symlinked base_dir pointing outside allowed_roots"
                );
                assert!(
                    import_asset_file(&app_dir, &allowed, escape_base_str, "safe.pdf", &b64)
                        .is_err(),
                    "import_asset_file must reject symlinked base_dir pointing outside allowed_roots"
                );
                assert!(!outside_dir.join("assets").exists());

                // 2. Symlinked `<note_dir>/assets` pointing to outside_dir must also be rejected.
                let assets_link = note_dir.join("assets");
                crate::test_support::create_dir_symlink(&outside_dir, &assets_link)
                    .expect("create assets symlink");
                let note_dir_str = note_dir.to_str().unwrap();
                assert!(
                    save_asset(&app_dir, &allowed, note_dir_str, "png", &b64).is_err(),
                    "save_asset must reject symlinked assets directory"
                );
                assert!(
                    import_asset_file(&app_dir, &allowed, note_dir_str, "safe.pdf", &b64).is_err(),
                    "import_asset_file must reject symlinked assets directory"
                );
                assert_eq!(
                    std::fs::read_dir(&outside_dir).unwrap().count(),
                    0,
                    "no files may be written to symlink target outside allowed_roots"
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                // On unprivileged Windows environments without Developer Mode, symlink_dir fails
                // with ERROR_PRIVILEGE_NOT_HELD; skip only in that environment.
            }
            Err(e) => panic!("failed to create symlink for test: {e}"),
        }

        let _ = std::fs::remove_dir_all(app_dir);
        let _ = std::fs::remove_dir_all(note_dir);
        let _ = std::fs::remove_dir_all(outside_dir);
    }

    #[test]
    fn decode_capped_base64_enforces_cap_and_strips_data_url() {
        // Whitespace-free data URL and raw base64 fast path.
        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(b"abc"));
        assert_eq!(decode_capped_base64(&data_url, 1024).unwrap(), b"abc");
        assert_eq!(
            decode_capped_base64(&STANDARD.encode(b"hello world"), 1024).unwrap(),
            b"hello world"
        );

        // Embedded newlines, carriage returns, spaces, and tabs.
        let encoded = STANDARD.encode(b"hello world");
        let with_ws = format!(
            "data:image/png;base64, {}\r\n\t{} \n{}",
            &encoded[..4],
            &encoded[4..8],
            &encoded[8..]
        );
        assert_eq!(
            decode_capped_base64(&with_ws, 1024).unwrap(),
            b"hello world"
        );

        // Exact cap_bytes boundaries (both multiple-of-3 and non-multiple-of-3,
        // exercising the post-decode bytes.len() > cap_bytes check despite the 8-byte margin).
        let three_bytes = STANDARD.encode(b"abc");
        assert_eq!(decode_capped_base64(&three_bytes, 3).unwrap(), b"abc");
        let four_bytes = STANDARD.encode(b"abcd");
        assert_eq!(decode_capped_base64(&four_bytes, 4).unwrap(), b"abcd");
        assert_eq!(
            decode_capped_base64(&four_bytes, 3).unwrap_err(),
            "asset payload exceeds maximum size"
        );
        let five_bytes_ws = format!(
            "{} \n {}",
            &STANDARD.encode(b"abcde")[..4],
            &STANDARD.encode(b"abcde")[4..]
        );
        assert_eq!(decode_capped_base64(&five_bytes_ws, 5).unwrap(), b"abcde");
        assert_eq!(
            decode_capped_base64(&five_bytes_ws, 4).unwrap_err(),
            "asset payload exceeds maximum size"
        );

        // Oversized whitespace-free payload rejected before allocation.
        let oversized = "A".repeat(((MAX_ASSET_BYTES + 10) / 3) * 4 + 16);
        assert_eq!(
            decode_capped_base64(&oversized, MAX_ASSET_BYTES).unwrap_err(),
            "asset payload exceeds maximum size"
        );

        // Oversized whitespace-padded payload rejected before allocation.
        let oversized_ws = format!("AAAA\r\n{}", "A".repeat(128));
        assert_eq!(
            decode_capped_base64(&oversized_ws, 16).unwrap_err(),
            "asset payload exceeds maximum size"
        );
    }

    #[test]
    fn local_image_route_serves_png_and_blocks_unc_or_exe() {
        let note_dir = temp_dir("img-route-note");
        let app_dir = temp_dir("img-route-app");
        let outside_dir = temp_dir("img-route-outside");
        let note_assets = note_dir.join("assets");
        let app_assets = app_dir.join("assets");
        std::fs::create_dir_all(&note_assets).unwrap();
        std::fs::create_dir_all(&app_assets).unwrap();

        let img = note_dir.join("テスト.png");
        std::fs::write(&img, b"PNGDATA").unwrap();
        let rel_img = note_assets.join("diagram.png");
        std::fs::write(&rel_img, b"REL_PNG").unwrap();
        let app_img = app_assets.join("pasted.png");
        std::fs::write(&app_img, b"APP_PNG").unwrap();
        let outside_img = outside_dir.join("secret.png");
        std::fs::write(&outside_img, b"SECRET").unwrap();

        let route = LocalImageRoute::new(app_dir.clone());

        // Allowed: absolute path inside active note directory
        let query = format!(
            "/api/image?path={}",
            percent_encode_for_test(img.to_str().unwrap())
        );
        let resp = route
            .serve_request(&query, Some(&note_dir), "GET", None)
            .expect("route matched");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.mime, "image/png");
        assert_eq!(resp.body, b"PNGDATA");
        assert!(resp.etag.is_some());
        assert!(resp.last_modified.is_some());
        assert_eq!(resp.content_length, Some(7));

        // Allowed: relative ./assets/... path inside active note directory
        let rel_query = format!(
            "/api/image?path={}",
            percent_encode_for_test("./assets/diagram.png")
        );
        let resp = route
            .serve_request(&rel_query, Some(&note_dir), "GET", None)
            .expect("route matched");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.mime, "image/png");
        assert_eq!(resp.body, b"REL_PNG");

        // Allowed: pasted asset inside <app_data_dir>/assets (even with no active note dir)
        let app_query = format!(
            "/api/image?path={}",
            percent_encode_for_test(app_img.to_str().unwrap())
        );
        let resp = route
            .serve_request(&app_query, None, "GET", None)
            .expect("route matched");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.mime, "image/png");
        assert_eq!(resp.body, b"APP_PNG");

        // Blocked: paths outside active note directory and app asset root
        let outside_query = format!(
            "/api/image?path={}",
            percent_encode_for_test(outside_img.to_str().unwrap())
        );
        assert_eq!(
            route
                .serve_request(&outside_query, Some(&note_dir), "GET", None)
                .unwrap()
                .status,
            403
        );
        let outside_missing = outside_dir.join("missing.png");
        let outside_missing_query = format!(
            "/api/image?path={}",
            percent_encode_for_test(outside_missing.to_str().unwrap())
        );
        assert_eq!(
            route
                .serve_request(&outside_missing_query, Some(&note_dir), "GET", None)
                .unwrap()
                .status,
            403
        );

        // Blocked: UNC, mixed-slash, device-namespace, parent-traversal, ADS, and URI paths
        for blocked in [
            r"\\evil\share\a.png",
            "//evil/share/a.png",
            r"/\host\share\a.png",
            r"\/host/share/a.png",
            r"\??\UNC\host\share\a.png",
            r"\\?\UNC\host\share\a.png",
            r"\\.\pipe\a.png",
            "../img-route-outside/secret.png",
            r"assets\..\..\secret.png",
            "assets/diagram.png:Zone.Identifier",
            "assets/diagram.png:stream.png",
            r"C:\notes\pic.png:stream.png",
            "file:///C:/notes/pic.png",
            "http://evil.example/a.png",
        ] {
            let q = format!("/api/image?path={}", percent_encode_for_test(blocked));
            let res = route
                .serve_request(&q, Some(&note_dir), "GET", None)
                .unwrap();
            assert_eq!(res.status, 403, "expected 403 for {blocked}");
        }

        // Blocked: non-image extension
        let exe = route
            .serve_request(
                "/api/image?path=C%3A%5CWindows%5Cnotepad.exe",
                Some(&note_dir),
                "GET",
                None,
            )
            .unwrap();
        assert_eq!(exe.status, 403);

        // Missing file inside allowed note directory returns 404
        let inside_missing = note_dir.join("missing.png");
        let inside_missing_query = format!(
            "/api/image?path={}",
            percent_encode_for_test(inside_missing.to_str().unwrap())
        );
        assert_eq!(
            route
                .serve_request(&inside_missing_query, Some(&note_dir), "GET", None)
                .unwrap()
                .status,
            404
        );

        // Non-matching route returns None
        assert!(route
            .serve_request("/api/other", Some(&note_dir), "GET", None)
            .is_none());

        let _ = std::fs::remove_dir_all(note_dir);
        let _ = std::fs::remove_dir_all(app_dir);
        let _ = std::fs::remove_dir_all(outside_dir);
    }

    #[test]
    fn local_image_route_supports_head_conditional_etag_and_root_cache() {
        let note_dir1 = temp_dir("img-cache-note1");
        let note_dir2 = temp_dir("img-cache-note2");
        let app_dir = temp_dir("img-cache-app");
        let outside_dir = temp_dir("img-cache-outside");
        std::fs::create_dir_all(&note_dir1).unwrap();
        std::fs::create_dir_all(&note_dir2).unwrap();
        std::fs::create_dir_all(app_dir.join("assets")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let img1 = note_dir1.join("pic.png");
        std::fs::write(&img1, b"PNG_V1").unwrap();
        let img2 = note_dir2.join("other.png");
        std::fs::write(&img2, b"PNG_NOTE2").unwrap();
        let outside_img = outside_dir.join("secret.png");
        std::fs::write(&outside_img, b"SECRET").unwrap();

        let route = LocalImageRoute::new(app_dir.clone());
        let q1 = format!(
            "/api/image?path={}",
            percent_encode_for_test(img1.to_str().unwrap())
        );

        // HEAD returns metadata with empty body
        let head = route
            .serve_request(&q1, Some(&note_dir1), "HEAD", None)
            .expect("HEAD matched");
        assert_eq!(head.status, 200);
        assert_eq!(head.mime, "image/png");
        assert!(head.body.is_empty(), "HEAD must not read or return body");
        assert_eq!(head.content_length, Some(6));
        let etag_v1 = head.etag.clone().expect("HEAD must include ETag");
        assert!(head.last_modified.is_some());

        // GET with matching If-None-Match returns 304 Not Modified with empty body
        let not_mod = route
            .serve_request(&q1, Some(&note_dir1), "GET", Some(&etag_v1))
            .expect("304 matched");
        assert_eq!(not_mod.status, 304);
        assert!(not_mod.body.is_empty());
        assert_eq!(not_mod.etag.as_deref(), Some(etag_v1.as_str()));

        // Modify the file (different length guarantees a new ETag even on coarse mtime filesystems)
        std::fs::write(&img1, b"PNG_V2_LONGER").unwrap();
        let updated = route
            .serve_request(&q1, Some(&note_dir1), "GET", Some(&etag_v1))
            .expect("modified file matched");
        assert_eq!(updated.status, 200);
        assert_eq!(updated.body, b"PNG_V2_LONGER");
        assert_eq!(updated.content_length, Some(13));
        let etag_v2 = updated.etag.clone().expect("updated ETag");
        assert_ne!(etag_v1, etag_v2);

        // Switching active_note_dir refreshes cached canonical root
        let q2 = format!(
            "/api/image?path={}",
            percent_encode_for_test(img2.to_str().unwrap())
        );
        let resp2 = route
            .serve_request(&q2, Some(&note_dir2), "GET", None)
            .expect("note_dir2 matched");
        assert_eq!(resp2.status, 200);
        assert_eq!(resp2.body, b"PNG_NOTE2");

        // After switching to note_dir2, note_dir1 is no longer allowed
        let resp1_blocked = route
            .serve_request(&q1, Some(&note_dir2), "GET", None)
            .expect("note_dir1 rejected after switch");
        assert_eq!(resp1_blocked.status, 403);

        // Oversized image (> MAX_ASSET_BYTES) returns 413 before reading full buffer
        let huge_img = note_dir2.join("huge.png");
        let huge_file = std::fs::File::create(&huge_img).unwrap();
        huge_file.set_len((MAX_ASSET_BYTES + 1) as u64).unwrap();
        drop(huge_file);
        let q_huge = format!(
            "/api/image?path={}",
            percent_encode_for_test(huge_img.to_str().unwrap())
        );
        let huge_resp = route
            .serve_request(&q_huge, Some(&note_dir2), "GET", None)
            .expect("oversized image handled");
        assert_eq!(huge_resp.status, 413);

        // Symlink inside active_note_dir escaping outside root still returns 403
        let link_path = note_dir2.join("escape.png");
        #[cfg(windows)]
        let link_created = std::os::windows::fs::symlink_file(&outside_img, &link_path).is_ok()
            && std::fs::canonicalize(&link_path).is_ok();
        #[cfg(unix)]
        let link_created = std::os::unix::fs::symlink(&outside_img, &link_path).is_ok();
        if link_created {
            let q_link = format!(
                "/api/image?path={}",
                percent_encode_for_test(link_path.to_str().unwrap())
            );
            let link_resp = route
                .serve_request(&q_link, Some(&note_dir2), "GET", None)
                .expect("symlink handled");
            assert_eq!(link_resp.status, 403);
        }

        let _ = std::fs::remove_dir_all(note_dir1);
        let _ = std::fs::remove_dir_all(note_dir2);
        let _ = std::fs::remove_dir_all(app_dir);
        let _ = std::fs::remove_dir_all(outside_dir);
    }

    fn percent_encode_for_test(s: &str) -> String {
        s.bytes().map(|b| format!("%{b:02X}")).collect()
    }

    #[test]
    fn image_drawing_sidecar_roundtrip_and_security() {
        let base = std::env::temp_dir().join(format!("syki_draw_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let note_dir = base.join("note");
        let assets_dir = note_dir.join("assets");
        let app_dir = base.join("app");
        let outside_dir = base.join("outside");
        std::fs::create_dir_all(&assets_dir).unwrap();
        std::fs::create_dir_all(app_dir.join("assets")).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let img_path = assets_dir.join("shot.png");
        std::fs::write(&img_path, b"PNGDATA").unwrap();
        let outside_img = outside_dir.join("evil.png");
        std::fs::write(&outside_img, b"PNGDATA").unwrap();

        let extra_roots: Vec<PathBuf> = vec![note_dir.clone()];
        // Missing sidecar -> Ok(None)
        assert_eq!(
            load_image_drawing("assets/shot.png", Some(&note_dir), &app_dir, &extra_roots).unwrap(),
            None
        );

        // Save, update & load roundtrip
        let payload = r#"{"version":1,"width":100,"height":80,"shapes":[]}"#;
        assert!(save_image_drawing(
            "assets/shot.png",
            payload,
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .unwrap());
        assert_eq!(
            load_image_drawing("assets/shot.png", Some(&note_dir), &app_dir, &extra_roots).unwrap(),
            Some(payload.to_string())
        );
        let updated_payload = r#"{"version":1,"width":100,"height":80,"shapes":[{"type":"rect"}]}"#;
        assert!(save_image_drawing(
            "assets/shot.png",
            updated_payload,
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .unwrap());
        assert_eq!(
            load_image_drawing("assets/shot.png", Some(&note_dir), &app_dir, &extra_roots).unwrap(),
            Some(updated_payload.to_string())
        );

        // Empty string deletes sidecar (and deleting an already-missing sidecar succeeds)
        assert!(save_image_drawing(
            "assets/shot.png",
            "   ",
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .unwrap());
        assert_eq!(
            load_image_drawing("assets/shot.png", Some(&note_dir), &app_dir, &extra_roots).unwrap(),
            None
        );
        assert!(save_image_drawing(
            "assets/shot.png",
            "",
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .unwrap());

        // Rejects invalid JSON
        assert!(save_image_drawing(
            "assets/shot.png",
            "{not-json",
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .is_err());

        // Rejects traversal, UNC, ADS, URI, non-image ext, outside roots
        assert!(
            load_image_drawing("../shot.png", Some(&note_dir), &app_dir, &extra_roots).is_err()
        );
        assert!(load_image_drawing(
            "\\\\server\\share\\shot.png",
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .is_err());
        for blocked_colon_path in [
            "assets/shot.png:Zone.Identifier",
            "assets/shot.png:stream.png",
            r"C:\notes\shot.png:stream.png",
            "file:///C:/notes/shot.png",
            "https://evil.example/shot.png",
        ] {
            assert!(
                load_image_drawing(blocked_colon_path, Some(&note_dir), &app_dir, &extra_roots)
                    .is_err(),
                "expected load_image_drawing to reject {blocked_colon_path}"
            );
        }
        assert!(
            load_image_drawing("assets/shot.exe", Some(&note_dir), &app_dir, &extra_roots).is_err()
        );
        assert!(load_image_drawing(
            outside_img.to_str().unwrap(),
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .is_err());
        // Unvalidated active_note_dir outside extra_roots must not expand allowed_roots.
        assert!(
            load_image_drawing("evil.png", Some(&outside_dir), &app_dir, &extra_roots).is_err()
        );
        assert!(save_image_drawing(
            "evil.png",
            payload,
            Some(&outside_dir),
            &app_dir,
            &extra_roots
        )
        .is_err());
        assert!(!outside_dir.join("evil.png.draw.json").exists());

        // Rejects non-regular-file (directory) sidecar
        let dir_sidecar_img = note_dir.join("dir_case.png");
        std::fs::write(&dir_sidecar_img, b"PNGDATA").unwrap();
        let dir_sidecar = note_dir.join("dir_case.png.draw.json");
        std::fs::create_dir(&dir_sidecar).unwrap();
        assert!(
            load_image_drawing("dir_case.png", Some(&note_dir), &app_dir, &extra_roots).is_err()
        );
        assert!(save_image_drawing(
            "dir_case.png",
            payload,
            Some(&note_dir),
            &app_dir,
            &extra_roots
        )
        .is_err());
        assert!(
            save_image_drawing("dir_case.png", "", Some(&note_dir), &app_dir, &extra_roots)
                .is_err()
        );
        assert!(dir_sidecar.is_dir());

        // Rejects symlinked sidecars (outside target, dangling target, and in-root target)
        fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(target, link)
            }
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(target, link)
            }
        }

        let symlink_img = note_dir.join("pic.png");
        std::fs::write(&symlink_img, b"PNGDATA").unwrap();
        let canary_path = outside_dir.join("canary.json");
        let canary_original = r#"{"secret":"do_not_touch"}"#;
        std::fs::write(&canary_path, canary_original).unwrap();
        let sidecar_link = note_dir.join("pic.png.draw.json");

        match create_file_symlink(&canary_path, &sidecar_link) {
            Ok(()) => {
                assert!(
                    load_image_drawing("pic.png", Some(&note_dir), &app_dir, &extra_roots).is_err(),
                    "load_image_drawing must reject symlinked sidecar pointing outside allowed roots"
                );
                assert!(
                    save_image_drawing(
                        "pic.png",
                        r#"{"shapes":["overwritten_canary"]}"#,
                        Some(&note_dir),
                        &app_dir,
                        &extra_roots
                    )
                    .is_err(),
                    "save_image_drawing must reject symlinked sidecar pointing outside allowed roots"
                );
                assert!(
                    save_image_drawing("pic.png", "", Some(&note_dir), &app_dir, &extra_roots)
                        .is_err(),
                    "save_image_drawing delete must reject symlinked sidecar"
                );
                assert_eq!(
                    std::fs::read_to_string(&canary_path).unwrap(),
                    canary_original,
                    "outside canary file must remain untouched"
                );
                assert!(
                    std::fs::symlink_metadata(&sidecar_link)
                        .unwrap()
                        .file_type()
                        .is_symlink(),
                    "symlinked sidecar must not be modified or removed"
                );

                // Dangling symlink sidecar must also be rejected (not treated as missing)
                let dangling_img = note_dir.join("dangling.png");
                std::fs::write(&dangling_img, b"PNGDATA").unwrap();
                let outside_missing = outside_dir.join("should_not_be_created.json");
                let dangling_link = note_dir.join("dangling.png.draw.json");
                create_file_symlink(&outside_missing, &dangling_link)
                    .expect("create dangling sidecar symlink");
                assert!(
                    load_image_drawing("dangling.png", Some(&note_dir), &app_dir, &extra_roots)
                        .is_err(),
                    "load_image_drawing must reject dangling symlink sidecar"
                );
                assert!(
                    save_image_drawing(
                        "dangling.png",
                        payload,
                        Some(&note_dir),
                        &app_dir,
                        &extra_roots
                    )
                    .is_err(),
                    "save_image_drawing must reject dangling symlink sidecar"
                );
                assert!(
                    save_image_drawing("dangling.png", "", Some(&note_dir), &app_dir, &extra_roots)
                        .is_err(),
                    "save_image_drawing delete must reject dangling symlink sidecar"
                );
                assert!(
                    !outside_missing.exists(),
                    "dangling symlink target outside allowed roots must not be created"
                );

                // In-root symlink sidecar must also be rejected
                let inside_target = note_dir.join("other.json");
                let inside_original = r#"{"inside":true}"#;
                std::fs::write(&inside_target, inside_original).unwrap();
                let inside_img = note_dir.join("inside_sym.png");
                std::fs::write(&inside_img, b"PNGDATA").unwrap();
                let inside_link = note_dir.join("inside_sym.png.draw.json");
                create_file_symlink(&inside_target, &inside_link)
                    .expect("create in-root sidecar symlink");
                assert!(load_image_drawing(
                    "inside_sym.png",
                    Some(&note_dir),
                    &app_dir,
                    &extra_roots
                )
                .is_err());
                assert!(save_image_drawing(
                    "inside_sym.png",
                    payload,
                    Some(&note_dir),
                    &app_dir,
                    &extra_roots
                )
                .is_err());
                assert_eq!(
                    std::fs::read_to_string(&inside_target).unwrap(),
                    inside_original
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                // On unprivileged Windows environments without Developer Mode, symlink_file fails
                // with ERROR_PRIVILEGE_NOT_HELD; skip only in that environment.
            }
            Err(e) => panic!("failed to create file symlink for test: {e}"),
        }

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn serve_canonical_file_handles_limits_conditional_head_and_missing_paths() {
        let dir = temp_dir("serve-canonical");
        let file = dir.join("sample.txt");
        let payload = b"0123456789";
        std::fs::write(&file, payload).unwrap();

        // max_bytes: Some returns 413 when file exceeds limit, and 200 when within limit
        let too_large = serve_canonical_file(&file, "text/plain", "GET", None, Some(5));
        assert_eq!(too_large.status, 413);
        assert_eq!(too_large.mime, "text/plain; charset=utf-8");
        assert_eq!(too_large.body, b"Payload Too Large");

        let within_cap = serve_canonical_file(&file, "text/plain", "GET", None, Some(10));
        assert_eq!(within_cap.status, 200);
        assert_eq!(within_cap.mime, "text/plain");
        assert_eq!(within_cap.body, payload);
        assert_eq!(within_cap.content_length, Some(10));
        assert!(within_cap.etag.is_some());
        assert!(within_cap.last_modified.is_some());

        // max_bytes: None serves uncapped files
        let uncapped = serve_canonical_file(&file, "application/octet-stream", "GET", None, None);
        assert_eq!(uncapped.status, 200);
        assert_eq!(uncapped.mime, "application/octet-stream");
        assert_eq!(uncapped.body, payload);
        assert_eq!(uncapped.content_length, Some(10));
        let etag = uncapped.etag.clone().expect("ETag present");

        // Matching If-None-Match returns 304 with empty body and no content_length
        let not_mod = serve_canonical_file(&file, "text/plain", "GET", Some(&etag), None);
        assert_eq!(not_mod.status, 304);
        assert_eq!(not_mod.mime, "text/plain");
        assert!(not_mod.body.is_empty());
        assert_eq!(not_mod.etag.as_deref(), Some(etag.as_str()));
        assert!(not_mod.last_modified.is_some());
        assert_eq!(not_mod.content_length, None);

        // HEAD returns 200 with empty body and content_length
        let head = serve_canonical_file(&file, "text/plain", "HEAD", None, None);
        assert_eq!(head.status, 200);
        assert_eq!(head.mime, "text/plain");
        assert!(head.body.is_empty());
        assert_eq!(head.content_length, Some(10));
        assert_eq!(head.etag.as_deref(), Some(etag.as_str()));
        assert!(head.last_modified.is_some());

        // Missing path and directory path both return 404
        let missing =
            serve_canonical_file(&dir.join("missing.txt"), "text/plain", "GET", None, None);
        assert_eq!(missing.status, 404);
        assert_eq!(missing.mime, "text/plain; charset=utf-8");
        assert_eq!(missing.body, b"Not Found");

        let directory = serve_canonical_file(&dir, "text/plain", "GET", None, None);
        assert_eq!(directory.status, 404);
        assert_eq!(directory.mime, "text/plain; charset=utf-8");
        assert_eq!(directory.body, b"Not Found");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn write_confined_asset_enforces_root_confinement_and_rel_path() {
        let app_data = temp_dir("confined-write-app");
        let allowed = temp_dir("confined-write-allowed");
        let outside = temp_dir("confined-write-outside");
        let allowed_roots = vec![allowed.clone()];
        let payload = STANDARD.encode(b"hello asset");

        // Writing under an allowed base_dir populates rel_path and writes inside <base_dir>/assets/.
        let res = write_confined_asset(
            &app_data,
            &allowed_roots,
            &allowed.to_string_lossy(),
            "clip",
            "txt",
            &payload,
        )
        .expect("allowed root write should succeed");
        assert_eq!(res.rel_path, "./assets/clip.txt");
        assert_eq!(std::fs::read(&res.abs_path).unwrap(), b"hello asset");

        // Writing with empty base_dir falls back to app_data_dir with empty rel_path.
        let fallback = write_confined_asset(&app_data, &allowed_roots, "", "note", "txt", &payload)
            .expect("app_data_dir fallback should succeed");
        assert!(fallback.rel_path.is_empty());
        assert!(Path::new(&fallback.abs_path).starts_with(app_data.join("assets")));

        // Writing to an unapproved base_dir outside allowed_roots is rejected.
        let err = write_confined_asset(
            &app_data,
            &allowed_roots,
            &outside.to_string_lossy(),
            "escape",
            "txt",
            &payload,
        )
        .unwrap_err();
        assert!(
            err.contains("outside allowed roots"),
            "unexpected err: {err}"
        );

        let _ = std::fs::remove_dir_all(app_data);
        let _ = std::fs::remove_dir_all(allowed);
        let _ = std::fs::remove_dir_all(outside);
    }

    #[test]
    fn unique_path_in_dir_handles_collisions_and_custom_fallback_suffix() {
        let dir = temp_dir("unique-path-fallback");

        let (p1, n1) = unique_asset_path(&dir, "clip", "png");
        assert_eq!(n1, "clip.png");
        assert_eq!(p1, dir.join("clip.png"));
        std::fs::write(&p1, b"1").unwrap();

        let (p2, n2) = unique_asset_path(&dir, "clip", "png");
        assert_eq!(n2, "clip-2.png");
        assert_eq!(p2, dir.join("clip-2.png"));
        std::fs::write(&p2, b"2").unwrap();

        let (p_no_ext, n_no_ext) = unique_path_in_dir(&dir, "readme", "", || "copy".to_string());
        assert_eq!(n_no_ext, "readme");
        assert_eq!(p_no_ext, dir.join("readme"));

        // Exhausting the small collision window triggers the caller-supplied fallback suffix.
        let (p_fallback_copy, n_fallback_copy) =
            unique_path_in_dir_with_limit(&dir, "clip", "png", 3, || "copy".to_string());
        assert_eq!(n_fallback_copy, "clip-copy.png");
        assert_eq!(p_fallback_copy, dir.join("clip-copy.png"));

        let (p_fallback_stamp, n_fallback_stamp) =
            unique_path_in_dir_with_limit(&dir, "clip", "png", 3, || {
                "20260401-123456-000".to_string()
            });
        assert_eq!(n_fallback_stamp, "clip-20260401-123456-000.png");
        assert_eq!(p_fallback_stamp, dir.join("clip-20260401-123456-000.png"));

        let _ = std::fs::remove_dir_all(dir);
    }
}
