//! Shared note-asset filename sanitization, `file://` URL conversion,
//! confined `assets/` directory creation, and collision-safe path picking.
//!
//! Gated behind `#[cfg(feature = "full")]` so `syki-cli` (`default-features = false`)
//! compiles zero asset-storage code.

use std::path::{Path, PathBuf};

const RESERVED_WINDOWS_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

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

/// Creates `<root>/assets` if needed, rejects symlinked `assets` directories,
/// and verifies that the canonicalized `assets` directory stays within `canon_root`.
///
/// Returns `(assets_dir, canon_assets)` so callers can preserve non-canonical
/// display paths while still relying on canonical confinement checks.
pub fn ensure_confined_assets_dir(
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
pub fn unique_path_in_dir(
    dir: &Path,
    base: &str,
    ext: &str,
    fallback_suffix: impl FnOnce() -> String,
) -> (PathBuf, String) {
    unique_path_in_dir_with_limit(dir, base, ext, 10_000, fallback_suffix)
}

/// Like [`unique_path_in_dir`], but allows callers and tests to specify the exclusive upper
/// bound for numbered suffixes before falling back to `fallback_suffix`.
pub fn unique_path_in_dir_with_limit(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_asset_filename_handles_reserved_windows_names_and_unsafe_chars() {
        assert_eq!(sanitize_asset_filename("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_asset_filename("con"), "_con");
        assert_eq!(sanitize_asset_filename("lpt9.wav"), "_lpt9.wav");
        assert_eq!(sanitize_asset_filename("NuL.png"), "_NuL.png");
        assert_eq!(sanitize_asset_filename("CONSOLE.txt"), "CONSOLE.txt");
        assert_eq!(sanitize_asset_filename("../.."), "file");
        assert_eq!(sanitize_asset_filename("   ...  "), "file");
        assert_eq!(
            sanitize_asset_filename(r"C:\dir\sub\a<b>c:d?e*f.png"),
            "a_b_c_d_e_f.png"
        );
        assert_eq!(sanitize_asset_filename("clip\x00\x1f\x7f.wav"), "clip.wav");
    }

    #[test]
    fn file_url_from_path_encodes_unix_windows_unc_and_utf8_paths() {
        assert_eq!(
            file_url_from_path(Path::new("/Users/alice/my notes/音声.wav")),
            "file:///Users/alice/my%20notes/%E9%9F%B3%E5%A3%B0.wav"
        );
        assert_eq!(
            file_url_from_path(Path::new(r"C:\Users\alice\note #1\clip.png")),
            "file:///C:/Users/alice/note%20%231/clip.png"
        );
        assert_eq!(
            file_url_from_path(Path::new(r"\\server\share\file.txt")),
            "file://server/share/file.txt"
        );
    }

    #[test]
    fn ensure_confined_assets_dir_creates_and_confines_directory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("notes");
        std::fs::create_dir_all(&root).unwrap();
        let canon_root = std::fs::canonicalize(&root).unwrap();

        let (assets_dir, canon_assets) = ensure_confined_assets_dir(&root, &canon_root).unwrap();
        assert_eq!(assets_dir, root.join("assets"));
        assert!(canon_assets.is_dir());
        assert!(canon_assets.starts_with(&canon_root));

        let other = dir.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        let canon_other = std::fs::canonicalize(&other).unwrap();
        let err = ensure_confined_assets_dir(&root, &canon_other).unwrap_err();
        assert!(err.contains("outside allowed root"), "err={err}");
    }

    #[cfg(unix)]
    #[test]
    fn ensure_confined_assets_dir_rejects_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("notes");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("assets")).unwrap();
        let canon_root = std::fs::canonicalize(&root).unwrap();

        let err = ensure_confined_assets_dir(&root, &canon_root).unwrap_err();
        assert!(err.contains("symlink"), "err={err}");
    }

    #[test]
    fn unique_path_in_dir_handles_collisions_and_fallback_suffix() {
        let dir = tempfile::tempdir().unwrap();

        let (p1, n1) = unique_path_in_dir(dir.path(), "voice", "wav", || "fallback".to_string());
        assert_eq!(n1, "voice.wav");
        assert_eq!(p1, dir.path().join("voice.wav"));
        std::fs::write(&p1, b"1").unwrap();

        let (p2, n2) = unique_path_in_dir(dir.path(), "voice", "wav", || "fallback".to_string());
        assert_eq!(n2, "voice-2.wav");
        assert_eq!(p2, dir.path().join("voice-2.wav"));
        std::fs::write(&p2, b"2").unwrap();

        let (p_no_ext, n_no_ext) =
            unique_path_in_dir(dir.path(), "readme", "", || "copy".to_string());
        assert_eq!(n_no_ext, "readme");
        assert_eq!(p_no_ext, dir.path().join("readme"));

        let (p_fallback, n_fallback) =
            unique_path_in_dir_with_limit(dir.path(), "voice", "wav", 3, || {
                "20260401-123456-000".to_string()
            });
        assert_eq!(n_fallback, "voice-20260401-123456-000.wav");
        assert_eq!(p_fallback, dir.path().join("voice-20260401-123456-000.wav"));
    }

    #[cfg(unix)]
    #[test]
    fn unique_path_in_dir_avoids_broken_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let broken = dir.path().join("clip.png");
        std::os::unix::fs::symlink(dir.path().join("does-not-exist"), &broken).unwrap();

        let (p, n) = unique_path_in_dir(dir.path(), "clip", "png", || "copy".to_string());
        assert_eq!(n, "clip-2.png");
        assert_eq!(p, dir.path().join("clip-2.png"));
    }
}
