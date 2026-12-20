//! Shared external URL and local path validation for opening and revealing links.
//!
//! Enforces the trust boundary between untrusted Markdown notes and OS shell
//! launchers (`ShellExecuteW` / `explorer.exe` on Windows, `/usr/bin/open` on
//! macOS). Kept free of OS-specific UI bindings so every platform crate shares
//! the exact same scheme allowlist, path checks, and executable/bundle
//! blocklists.

use std::path::{Path, PathBuf};

/// macOS bundle directory extensions that launch executables or installers when
/// opened via Finder / LaunchServices, even though they are directories on disk.
const BLOCKED_BUNDLE_EXTENSIONS: &[&str] = &[
    "app",
    "workflow",
    "action",
    "scptd",
    "mpkg",
    "bundle",
    "prefpane",
    "qlgenerator",
    "mdimporter",
    "osax",
];

/// Combined Windows and macOS executable, script, shortcut, bundle, and
/// installer extensions that must never be launched directly from a note link.
const BLOCKED_OPEN_EXTENSIONS: &[&str] = &[
    // Windows executables, scripts, shortcuts, packages, and disk images
    "exe",
    "bat",
    "cmd",
    "com",
    "ps1",
    "ps2",
    "psc1",
    "psc2",
    "psm1",
    "psd1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "ws",
    "wsc",
    "wsf",
    "wsh",
    "hta",
    "lnk",
    "url",
    "scr",
    "msi",
    "msp",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "pif",
    "cpl",
    "msc",
    "jar",
    "jnlp",
    "reg",
    "scf",
    "sct",
    "inf",
    "chm",
    "diagcab",
    "settingcontent-ms",
    "search-ms",
    "library-ms",
    "searchconnector-ms",
    "appref-ms",
    "application",
    "xbap",
    "gadget",
    "msu",
    "iso",
    "img",
    "vhd",
    "vhdx",
    "py",
    "pyw",
    // macOS executable bundle directories
    "app",
    "workflow",
    "action",
    "scptd",
    "mpkg",
    "bundle",
    "prefpane",
    "qlgenerator",
    "mdimporter",
    "osax",
    // macOS scripts, installers, internet/file locations, and shared libraries
    "command",
    "sh",
    "zsh",
    "bash",
    "csh",
    "ksh",
    "scpt",
    "applescript",
    "pkg",
    "dmg",
    "terminal",
    "inetloc",
    "webloc",
    "fileloc",
    "tool",
    "dylib",
];

/// Validates that an external URL uses an allowed scheme (`http://`, `https://`,
/// `mailto:`, or `vscode://`) and contains no NUL bytes, control characters, or
/// leading option-flag dashes.
pub fn validate_external_url(url: &str) -> Result<&str, String> {
    if url.contains('\0') {
        return Err("external url contains NUL byte".to_string());
    }
    if url.chars().any(|c| c.is_control()) {
        return Err("external url contains control characters".to_string());
    }
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("external url is empty".to_string());
    }
    if trimmed.starts_with('-') {
        return Err(format!("external url must not start with '-': {trimmed}"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("vscode://")
    {
        Ok(trimmed)
    } else {
        Err(format!("disallowed external url scheme: {trimmed}"))
    }
}

/// Validates that a path is a safe local filesystem path before any filesystem
/// I/O. Rejects empty paths, NUL bytes, unanchored leading-dash strings, UNC
/// network paths (`\\host\share`, `//host/share`, mixed slashes), Win32/NT
/// device prefixes (`\\?\`, `\\.\`, `\??\`), and NTFS alternate data streams /
/// unparsed URI schemes.
pub fn validate_local_path(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    if raw.contains('\0') {
        return Err("path contains NUL byte".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path is empty".to_string());
    }
    if trimmed.starts_with('-') {
        return Err(format!("path must not start with '-': {trimmed}"));
    }

    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2
        && (bytes[0] == b'\\' || bytes[0] == b'/')
        && (bytes[1] == b'\\' || bytes[1] == b'/')
    {
        return Err(format!("network or device path is not allowed: {trimmed}"));
    }
    if bytes.len() >= 4
        && (bytes[0] == b'\\' || bytes[0] == b'/')
        && bytes[1] == b'?'
        && bytes[2] == b'?'
        && (bytes[3] == b'\\' || bytes[3] == b'/')
    {
        return Err(format!("device path is not allowed: {trimmed}"));
    }

    // Reject NTFS alternate data streams and unparsed URI schemes: a colon is only valid
    // as a Windows drive-letter separator at index 1 (e.g. `C:\...`).
    let rest_after_drive = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
    {
        &trimmed[2..]
    } else {
        trimmed
    };
    if rest_after_drive.contains(':') {
        return Err(format!(
            "alternate data stream or URI path is not allowed: {trimmed}"
        ));
    }

    Ok(())
}

fn normalized_extension(raw: &str, strip_trailing_seps: bool) -> Option<String> {
    let trimmed = raw.trim();
    let effective = if strip_trailing_seps {
        trimmed.trim_end_matches(['/', '\\'])
    } else {
        trimmed
    };
    let file_name = effective.rsplit(['/', '\\']).next().unwrap_or("");
    let before_stream = file_name.split(':').next().unwrap_or(file_name);
    let normalized = before_stream.trim_end_matches(|c: char| c == '.' || c.is_ascii_whitespace());
    let (stem, ext) = normalized.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

/// Returns `true` if `path` has a macOS executable bundle extension (such as
/// `.app`, `.workflow`, `.action`, `.scptd`, `.mpkg`, `.bundle`, `.prefpane`,
/// `.qlgenerator`, `.mdimporter`, `.osax`), even when it has a trailing slash.
pub fn is_blocked_bundle_extension(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    normalized_extension(&raw, true)
        .is_some_and(|ext| BLOCKED_BUNDLE_EXTENSIONS.contains(&ext.as_str()))
}

/// Returns `true` if `path` has a blocked Windows or macOS executable, script,
/// shortcut, bundle, or installer extension (case-insensitive, stripping
/// trailing dots and whitespace).
pub fn is_blocked_executable_extension(path: &Path) -> bool {
    if is_blocked_bundle_extension(path) {
        return true;
    }
    let raw = path.to_string_lossy();
    normalized_extension(&raw, false)
        .is_some_and(|ext| BLOCKED_OPEN_EXTENSIONS.contains(&ext.as_str()))
}

/// Returns `true` if a canonicalized Windows path refers to a UNC network share.
pub fn is_unc_canonical_path(canon_str: &str) -> bool {
    canon_str
        .as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\UNC\"))
}

/// Strips a local Windows verbatim prefix (`\\?\C:\...`) while leaving UNC and
/// volume GUID paths intact.
pub fn strip_local_verbatim_prefix(canon: &Path) -> PathBuf {
    if let Some(rest) = canon.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes.len() == 2 || bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return PathBuf::from(rest);
        }
    }
    canon.to_path_buf()
}

fn validate_canonical_local_path(canon: &Path, original: &Path) -> Result<PathBuf, String> {
    let canon_str = canon.to_string_lossy().replace('/', "\\");
    if is_unc_canonical_path(&canon_str) {
        return Err(format!(
            "refused to open network path target: {}",
            original.display()
        ));
    }
    Ok(strip_local_verbatim_prefix(canon))
}

fn canonicalize_local_path_with<F>(
    target: &Path,
    original: &Path,
    canonicalize: F,
) -> Result<PathBuf, String>
where
    F: FnOnce(&Path) -> std::io::Result<PathBuf>,
{
    let canon = canonicalize(target)
        .map_err(|e| format!("failed to canonicalize path {}: {e}", original.display()))?;
    validate_canonical_local_path(&canon, original)
}

/// Expands a leading `~` to the current user's home directory (`USERPROFILE` or
/// `HOME`).
pub fn expand_home_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        if let Some(home) = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
        {
            if trimmed.len() <= 2 {
                return home;
            }
            return home.join(&trimmed[2..]);
        }
    }
    PathBuf::from(trimmed)
}

/// Validates and resolves a note-relative or absolute local path against an
/// optional `note_dir`.
pub fn resolve_anchor_path(raw: &str, note_dir: &str) -> Result<PathBuf, String> {
    validate_local_path(Path::new(raw))?;
    let path = expand_home_tilde(raw);
    let resolved = if path.is_relative() {
        let base_trimmed = note_dir.trim();
        if !base_trimmed.is_empty() {
            validate_local_path(Path::new(base_trimmed))?;
            expand_home_tilde(base_trimmed).join(path)
        } else {
            path
        }
    } else {
        path
    };
    validate_local_path(&resolved)?;
    Ok(resolved)
}

/// Validates and canonicalizes an already-resolved local path for opening,
/// using a custom canonicalizer (useful for deterministic unit tests).
pub fn resolve_open_target_with<F>(path: &Path, canonicalize: F) -> Result<PathBuf, String>
where
    F: FnOnce(&Path) -> std::io::Result<PathBuf>,
{
    validate_local_path(path)?;
    if is_blocked_bundle_extension(path)
        || (!path.is_dir() && is_blocked_executable_extension(path))
    {
        return Err(format!(
            "refused to open executable or script file: {}",
            path.display()
        ));
    }
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }
    let canon = canonicalize_local_path_with(path, path, canonicalize)?;
    if is_blocked_bundle_extension(&canon)
        || (!canon.is_dir() && is_blocked_executable_extension(&canon))
    {
        return Err(format!(
            "refused to open executable or script target: {}",
            path.display()
        ));
    }
    Ok(canon)
}

/// Validates and canonicalizes an already-resolved local path for opening.
pub fn resolve_open_target(path: &Path) -> Result<PathBuf, String> {
    resolve_open_target_with(path, |p| std::fs::canonicalize(p))
}

/// Resolves `path` against `note_dir`, validates it as a safe local path,
/// canonicalizes symlinks, and rejects Windows/macOS executable files and
/// macOS executable bundle directories.
pub fn validate_local_open_path(path: &str, note_dir: &str) -> Result<PathBuf, String> {
    let resolved = resolve_anchor_path(path, note_dir)?;
    resolve_open_target(&resolved)
}

/// Result of resolving a local path for reveal-in-file-manager operations.
#[derive(Debug, PartialEq, Eq)]
pub enum RevealTarget {
    /// Target exists on disk and should be selected in Finder / Explorer.
    Select(PathBuf),
    /// Target does not exist, so its existing canonical parent directory should be opened.
    OpenDir(PathBuf),
}

impl RevealTarget {
    /// Returns the canonical filesystem path for this reveal target.
    pub fn path(&self) -> &Path {
        match self {
            RevealTarget::Select(p) | RevealTarget::OpenDir(p) => p.as_path(),
        }
    }
}

/// Validates and canonicalizes an already-resolved path for revealing in a file
/// manager, using a custom canonicalizer.
pub fn resolve_reveal_target_with<F>(path: &Path, canonicalize: F) -> Result<RevealTarget, String>
where
    F: FnOnce(&Path) -> std::io::Result<PathBuf>,
{
    validate_local_path(path)?;
    if path.exists() {
        let canon = canonicalize_local_path_with(path, path, canonicalize)?;
        return Ok(RevealTarget::Select(canon));
    }
    if let Some(parent) = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && p.exists())
    {
        let canon_parent = canonicalize_local_path_with(parent, path, canonicalize)?;
        return Ok(RevealTarget::OpenDir(canon_parent));
    }
    Err(format!("path does not exist: {}", path.display()))
}

/// Validates and canonicalizes an already-resolved path for revealing in a file
/// manager.
pub fn resolve_reveal_target(path: &Path) -> Result<RevealTarget, String> {
    resolve_reveal_target_with(path, |p| std::fs::canonicalize(p))
}

/// Resolves `path` against `note_dir`, validates it as a safe local path, and
/// canonicalizes the target (or its existing parent directory) without
/// executing it.
pub fn validate_reveal_path(path: &str, note_dir: &str) -> Result<RevealTarget, String> {
    let resolved = resolve_anchor_path(path, note_dir)?;
    resolve_reveal_target(&resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_external_url_allows_only_safe_schemes_and_rejects_flags_and_controls() {
        assert_eq!(
            validate_external_url("  https://example.com/docs ").unwrap(),
            "https://example.com/docs"
        );
        assert_eq!(
            validate_external_url("http://localhost:3000/").unwrap(),
            "http://localhost:3000/"
        );
        assert_eq!(
            validate_external_url("mailto:user@example.com").unwrap(),
            "mailto:user@example.com"
        );
        assert_eq!(
            validate_external_url("vscode://file/C:/notes/a.md").unwrap(),
            "vscode://file/C:/notes/a.md"
        );
        assert_eq!(
            validate_external_url("HTTPS://EXAMPLE.COM/A").unwrap(),
            "HTTPS://EXAMPLE.COM/A"
        );

        for rejected in [
            "",
            "   ",
            "-a",
            "--args",
            "  -R",
            "file:///C:/Windows/win.ini",
            "file:///System/Applications/Calculator.app",
            "ssh://example.com",
            "smb://127.0.0.1/share/a.txt",
            "javascript:alert(1)",
            "data:text/html,hi",
            "https://example.com/\0evil",
            "https://example.com/\nevil",
            "https://example.com/\revil",
            "https://example.com/\tfoo",
            "https://example.com/\x07bell",
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "expected validate_external_url to reject {rejected:?}"
            );
        }
    }

    #[test]
    fn validate_local_path_rejects_leading_dash_network_device_nul_and_schemes() {
        for blocked in [
            "",
            "   ",
            "-a",
            "--args",
            "  -R",
            "C:\\notes\\a\0b.txt",
            r"\\127.0.0.1\share\marker.txt",
            "//127.0.0.1/share/marker.txt",
            r"\/127.0.0.1/share/marker.txt",
            r"/\127.0.0.1\share\marker.txt",
            r"\\?\C:\Windows\System32\notepad.exe",
            r"\\.\pipe\syki",
            r"\??\C:\Windows\win.ini",
            r"C:\notes\report.txt:stream",
            "relative.txt:evil.exe",
            "file:///C:/notes/a.txt",
            "ssh://host/path",
            "smb://host/share/file.md",
        ] {
            assert!(
                validate_local_path(Path::new(blocked)).is_err(),
                "expected validate_local_path to reject: {blocked:?}"
            );
        }

        for allowed in [
            r"C:\Users\alice\notes\readme.md",
            "C:/Users/alice/notes/report.pdf",
            "./assets/photo.png",
            "./-leading-dash-note.md",
            "/tmp/-leading-dash-note.md",
            r"notes\2026\doc.docx",
            r"C:\Users\alice\Documents",
        ] {
            assert!(
                validate_local_path(Path::new(allowed)).is_ok(),
                "expected validate_local_path to allow: {allowed:?}"
            );
        }
    }

    #[test]
    fn is_blocked_executable_extension_covers_windows_and_macos_types() {
        for blocked in [
            // Windows
            r"C:\Windows\System32\notepad.exe",
            "./marker.cmd",
            "run.bat.",
            "script.ps1",
            "launcher.lnk",
            "./inert-marker.msix",
            "./inert-marker.diagcab",
            // macOS bundles
            "/System/Applications/Calculator.app",
            "/System/Applications/Calculator.app/",
            "./MyApp.APP",
            "./automator.workflow",
            "./automator.workflow/",
            "./custom.action",
            "./script.scptd",
            "./installer.mpkg",
            "./plugin.bundle",
            "./settings.prefpane",
            "./preview.qlgenerator",
            "./index.mdimporter",
            "./addition.osax",
            // macOS scripts, installers, and libraries
            "./inert-marker.command",
            "./inert-marker.sh",
            "./inert-marker.zsh",
            "./inert-marker.bash",
            "./inert-marker.csh",
            "./inert-marker.ksh",
            "./inert-marker.scpt",
            "./inert-marker.applescript",
            "./inert-marker.pkg",
            "./inert-marker.dmg",
            "./profile.terminal",
            "./link.inetloc",
            "./bookmark.webloc",
            "./alias.fileloc",
            "./runner.tool",
            "./libevil.dylib",
            "./INERT.COMMAND.. ",
        ] {
            assert!(
                is_blocked_executable_extension(Path::new(blocked)),
                "expected executable extension to be blocked: {blocked:?}"
            );
        }

        for allowed in [
            r"C:\notes\readme.md",
            "./notes/report.txt",
            "C:/docs/spec.pdf",
            "assets/screenshot.png",
            "docs/proposal.docx",
            "data/export.csv",
            "notes/Makefile",
            "notes/folder.with.dots/readme.md",
            "notes/archive.msix/",
        ] {
            assert!(
                !is_blocked_executable_extension(Path::new(allowed)),
                "expected document path to be allowed: {allowed:?}"
            );
        }
    }

    #[test]
    fn validate_local_open_path_blocks_macos_bundle_dirs_and_allows_normal_folders() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let note_dir = tmp.path();

        // Normal folder and normal document should open
        let normal_dir = note_dir.join("docs");
        std::fs::create_dir_all(&normal_dir).expect("create normal dir");
        let doc_file = normal_dir.join("readme.md");
        std::fs::write(&doc_file, "# hello").expect("write readme");

        assert!(validate_local_open_path("./docs", &note_dir.to_string_lossy()).is_ok());
        assert!(validate_local_open_path("./docs/readme.md", &note_dir.to_string_lossy()).is_ok());

        // Normal directory ending in a non-bundle Windows extension remains allowed
        let msix_dir = note_dir.join("archive.msix");
        std::fs::create_dir_all(&msix_dir).expect("create archive.msix dir");
        assert!(validate_local_open_path("./archive.msix", &note_dir.to_string_lossy()).is_ok());

        // macOS bundle directories MUST be blocked even though they are directories on disk
        for bundle_name in [
            "Calculator.app",
            "Automate.workflow",
            "Task.action",
            "Script.scptd",
            "Installer.mpkg",
            "Plugin.bundle",
            "Prefs.prefpane",
            "Quick.qlgenerator",
            "Spot.mdimporter",
            "Ext.osax",
        ] {
            let bundle_dir = note_dir.join(bundle_name);
            std::fs::create_dir_all(&bundle_dir).expect("create bundle dir");
            let err =
                validate_local_open_path(&format!("./{bundle_name}"), &note_dir.to_string_lossy());
            assert!(
                err.as_ref()
                    .is_err_and(|e| e.contains("refused to open executable or script")),
                "expected bundle directory {bundle_name} to be blocked, got: {err:?}"
            );
        }

        // macOS script/installer files MUST be blocked
        for script_name in [
            "inert-marker.command",
            "inert-marker.sh",
            "inert-marker.scpt",
            "inert-marker.pkg",
            "inert-marker.dmg",
        ] {
            let script_file = note_dir.join(script_name);
            std::fs::write(&script_file, "inert").expect("write script");
            let err =
                validate_local_open_path(&format!("./{script_name}"), &note_dir.to_string_lossy());
            assert!(
                err.as_ref()
                    .is_err_and(|e| e.contains("refused to open executable or script")),
                "expected script/installer {script_name} to be blocked, got: {err:?}"
            );
        }

        // Leading-dash flag inputs MUST be rejected
        for flag in ["-a", "--args", "-R"] {
            assert!(
                validate_local_open_path(flag, &note_dir.to_string_lossy()).is_err(),
                "expected leading-dash flag {flag} to be rejected by open"
            );
            assert!(
                validate_reveal_path(flag, &note_dir.to_string_lossy()).is_err(),
                "expected leading-dash flag {flag} to be rejected by reveal"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn validate_local_open_path_blocks_symlinks_to_executables_and_app_bundles() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().expect("create tempdir");
        let note_dir = tmp.path();

        let real_script = note_dir.join("payload.sh");
        std::fs::write(&real_script, "#!/bin/sh\necho inert\n").expect("write script");
        let link_to_script = note_dir.join("innocent.md");
        symlink(&real_script, &link_to_script).expect("symlink to script");

        let err_script = validate_local_open_path("./innocent.md", &note_dir.to_string_lossy());
        assert!(
            err_script
                .as_ref()
                .is_err_and(|e| e.contains("refused to open executable or script target")),
            "expected symlink to .sh to be blocked after canonicalization, got: {err_script:?}"
        );

        let real_app = note_dir.join("Calculator.app");
        std::fs::create_dir_all(&real_app).expect("create .app dir");
        let link_to_app = note_dir.join("notes-folder");
        symlink(&real_app, &link_to_app).expect("symlink to .app");

        let err_app = validate_local_open_path("./notes-folder", &note_dir.to_string_lossy());
        assert!(
            err_app
                .as_ref()
                .is_err_and(|e| e.contains("refused to open executable or script target")),
            "expected symlink to .app bundle to be blocked after canonicalization, got: {err_app:?}"
        );

        // Reveal on the same files/bundles is allowed (reveals without executing)
        let reveal_script =
            validate_reveal_path("./payload.sh", &note_dir.to_string_lossy()).unwrap();
        assert_eq!(
            reveal_script,
            RevealTarget::Select(std::fs::canonicalize(&real_script).unwrap())
        );

        let reveal_missing =
            validate_reveal_path("./missing.md", &note_dir.to_string_lossy()).unwrap();
        assert_eq!(
            reveal_missing,
            RevealTarget::OpenDir(std::fs::canonicalize(note_dir).unwrap())
        );
    }
}
