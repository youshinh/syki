//! Native Win32 file/folder dialogs (`IFileOpenDialog` / `IFileSaveDialog`),
//! URL validation, and shell open/reveal helpers (#04).

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::ui_locale::UiLocale;
use windows::core::{w, HRESULT, HSTRING, PCWSTR};
use windows::Win32::Foundation::{HWND, RPC_E_CHANGED_MODE};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    FileOpenDialog, FileSaveDialog, IFileDialog, IFileOpenDialog, IFileSaveDialog, IShellItem,
    SHCreateItemFromParsingName, ShellExecuteW, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
    FOS_OVERWRITEPROMPT, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const HRESULT_ERROR_CANCELLED: HRESULT = HRESULT(0x800704C7u32 as i32);

/// Validates that an external URL uses an allowed scheme (`http://`, `https://`, or `vscode://`).
pub fn validate_external_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("external url is empty".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("vscode://")
    {
        Ok(trimmed)
    } else {
        Err(format!("disallowed external url scheme: {trimmed}"))
    }
}

/// Runs `f` on a thread initialized for Single-Threaded Apartment (STA) COM, as required by
/// `ShellExecuteW` and Windows shell handlers. If the current thread is already initialized in an
/// incompatible COM mode (`RPC_E_CHANGED_MODE`), falls back to a dedicated STA worker thread.
fn run_with_sta_com<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    if hr.is_ok() {
        struct ComGuard;
        impl Drop for ComGuard {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }
        let _guard = ComGuard;
        return f();
    }
    if hr == RPC_E_CHANGED_MODE {
        return std::thread::spawn(move || {
            let sub_hr =
                unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
            struct SubGuard(bool);
            impl Drop for SubGuard {
                fn drop(&mut self) {
                    if self.0 {
                        unsafe { CoUninitialize() };
                    }
                }
            }
            let _guard = SubGuard(sub_hr.is_ok());
            f()
        })
        .join()
        .map_err(|_| "STA shell helper thread panicked".to_string())?;
    }
    Err(format!("CoInitializeEx failed: {hr:?}"))
}

fn is_unc_canonical_path(canon_str: &str) -> bool {
    canon_str
        .as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\UNC\"))
}

/// Opens a validated external URL via Win32 `ShellExecuteW`.
pub fn open_external_url(url: &str) -> Result<(), String> {
    let valid = validate_external_url(url)?.to_string();
    run_with_sta_com(move || {
        let url_h = HSTRING::from(valid);
        let res = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                &url_h,
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (res.0 as isize) <= 32 {
            return Err(format!("ShellExecuteW failed with code {}", res.0 as isize));
        }
        Ok(())
    })
}

const BLOCKED_OPEN_EXTENSIONS: &[&str] = &[
    "exe",
    "bat",
    "cmd",
    "com",
    "ps1",
    "psm1",
    "psd1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "hta",
    "lnk",
    "url",
    "scr",
    "msi",
    "msp",
    "pif",
    "cpl",
    "msc",
    "jar",
    "reg",
    "scf",
    "inf",
    "appref-ms",
    "application",
    "msu",
];

/// Validates that a path is a safe local filesystem path before any filesystem I/O.
/// Rejects empty paths, NUL bytes, UNC network paths (`\\host\share`, `//host/share`, mixed
/// slashes), Win32/NT device prefixes (`\\?\`, `\\.\`, `\??\`), and NTFS alternate data streams.
pub fn validate_local_path(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    if raw.contains('\0') {
        return Err("path contains NUL byte".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path is empty".to_string());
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

/// Returns `true` if `path` has a Windows executable, script, shortcut, or installer extension
/// (case-insensitive, stripping trailing dots and whitespace).
pub fn is_blocked_executable_extension(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim();
    let file_name = trimmed.rsplit(['/', '\\']).next().unwrap_or("");
    let before_stream = file_name.split(':').next().unwrap_or(file_name);
    let normalized = before_stream.trim_end_matches(|c: char| c == '.' || c.is_ascii_whitespace());
    let Some((_, ext)) = normalized.rsplit_once('.') else {
        return false;
    };
    if ext.is_empty() {
        return false;
    }
    let lower = ext.to_ascii_lowercase();
    BLOCKED_OPEN_EXTENSIONS.contains(&lower.as_str())
}

/// Opens an existing local file or folder in the default Windows shell handler.
pub fn open_path_in_shell(path: &Path) -> Result<(), String> {
    validate_local_path(path)?;
    if !path.is_dir() && is_blocked_executable_extension(path) {
        return Err(format!(
            "refused to open executable or script file: {}",
            path.display()
        ));
    }
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }
    if !path.is_dir() {
        if let Ok(canon) = std::fs::canonicalize(path) {
            let canon_str = canon.to_string_lossy().replace('/', "\\");
            if is_unc_canonical_path(&canon_str) {
                return Err(format!(
                    "refused to open network path target: {}",
                    path.display()
                ));
            }
            if !canon.is_dir() && is_blocked_executable_extension(&canon) {
                return Err(format!(
                    "refused to open executable or script target: {}",
                    path.display()
                ));
            }
        }
    }
    let path_owned = path.to_path_buf();
    run_with_sta_com(move || {
        let path_h = HSTRING::from(path_owned.as_os_str());
        let res = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                &path_h,
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (res.0 as isize) <= 32 {
            return Err(format!("ShellExecuteW failed with code {}", res.0 as isize));
        }
        Ok(())
    })
}

/// Reveals a file in Windows Explorer (`/select,<path>`), or opens its parent folder if missing.
pub fn reveal_in_explorer(path: &Path) -> Result<(), String> {
    validate_local_path(path)?;
    if path.exists() {
        let arg = format!("/select,{}", path.display());
        Command::new("explorer.exe")
            .arg(arg)
            .spawn()
            .map_err(|e| format!("failed to launch explorer.exe: {e}"))?;
        return Ok(());
    }
    if let Some(parent) = path.parent().filter(|p| p.exists()) {
        Command::new("explorer.exe")
            .arg(parent)
            .spawn()
            .map_err(|e| format!("failed to launch explorer.exe: {e}"))?;
        return Ok(());
    }
    Err(format!("path does not exist: {}", path.display()))
}

/// Strips path separators and Windows-invalid filename characters, falling back to `untitled.md`.
pub fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        "untitled.md".to_string()
    } else {
        trimmed.to_string()
    }
}

fn ensure_com_initialized() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
}

fn set_initial_folder(dialog: &IFileDialog, dir: &Path) {
    if !dir.is_dir() {
        return;
    }
    let dir_h = HSTRING::from(dir.as_os_str());
    let item: windows::core::Result<IShellItem> =
        unsafe { SHCreateItemFromParsingName(&dir_h, None) };
    if let Ok(folder) = item {
        unsafe {
            let _ = dialog.SetFolder(&folder);
        }
    }
}

fn read_shell_item_path(item: &IShellItem) -> Result<PathBuf, String> {
    unsafe {
        let pwstr = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|e| format!("GetDisplayName failed: {e}"))?;
        let text = pwstr.to_string().unwrap_or_default();
        CoTaskMemFree(Some(pwstr.0 as *const _));
        if text.is_empty() {
            Err("dialog returned empty path".to_string())
        } else {
            Ok(PathBuf::from(text))
        }
    }
}

fn show_dialog_and_get_path(
    dialog: &IFileDialog,
    owner: Option<HWND>,
) -> Result<Option<PathBuf>, String> {
    let show_res = unsafe { dialog.Show(owner) };
    match show_res {
        Ok(()) => {
            let item = unsafe {
                dialog
                    .GetResult()
                    .map_err(|e| format!("GetResult failed: {e}"))?
            };
            read_shell_item_path(&item).map(Some)
        }
        Err(err) if err.code() == HRESULT_ERROR_CANCELLED => Ok(None),
        Err(err) => Err(format!("dialog Show failed: {err}")),
    }
}

/// Target file format for the native Win32 File Save dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaveFileKind {
    Markdown,
    PlainText,
    Pdf,
}

/// Returns localized `(label, pattern)` filter pairs for the native Win32 File Open dialog.
pub fn open_file_filter_specs(locale: UiLocale) -> [(&'static str, &'static str); 2] {
    match locale {
        UiLocale::En => [
            (
                "Markdown / Text (*.md;*.markdown;*.txt)",
                "*.md;*.markdown;*.txt",
            ),
            ("All Files (*.*)", "*.*"),
        ],
        UiLocale::Ja => [
            (
                "Markdown / テキスト (*.md;*.markdown;*.txt)",
                "*.md;*.markdown;*.txt",
            ),
            ("すべてのファイル (*.*)", "*.*"),
        ],
    }
}

/// Returns localized `(filters, default_extension)` for the native Win32 File Save dialog.
pub fn save_file_filter_spec(
    kind: SaveFileKind,
    locale: UiLocale,
) -> (Vec<(&'static str, &'static str)>, &'static str) {
    match (kind, locale) {
        (SaveFileKind::PlainText, UiLocale::En) => (
            vec![("Plain Text (*.txt)", "*.txt"), ("All Files (*.*)", "*.*")],
            "txt",
        ),
        (SaveFileKind::PlainText, UiLocale::Ja) => (
            vec![
                ("テキスト (*.txt)", "*.txt"),
                ("すべてのファイル (*.*)", "*.*"),
            ],
            "txt",
        ),
        (SaveFileKind::Pdf, UiLocale::En) => (
            vec![("PDF (*.pdf)", "*.pdf"), ("All Files (*.*)", "*.*")],
            "pdf",
        ),
        (SaveFileKind::Pdf, UiLocale::Ja) => (
            vec![("PDF (*.pdf)", "*.pdf"), ("すべてのファイル (*.*)", "*.*")],
            "pdf",
        ),
        (SaveFileKind::Markdown, UiLocale::En) => (
            vec![
                ("Markdown (*.md)", "*.md;*.markdown"),
                ("Plain Text (*.txt)", "*.txt"),
                ("All Files (*.*)", "*.*"),
            ],
            "md",
        ),
        (SaveFileKind::Markdown, UiLocale::Ja) => (
            vec![
                ("Markdown (*.md)", "*.md;*.markdown"),
                ("テキスト (*.txt)", "*.txt"),
                ("すべてのファイル (*.*)", "*.*"),
            ],
            "md",
        ),
    }
}

/// Opens a native Win32 File Open dialog for Markdown/text notes.
pub fn pick_open_file(
    owner: Option<HWND>,
    start_dir: Option<&Path>,
    locale: UiLocale,
) -> Result<Option<PathBuf>, String> {
    ensure_com_initialized();
    let dialog: IFileOpenDialog = unsafe {
        CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("CoCreateInstance(FileOpenDialog) failed: {e}"))?
    };
    let file_dialog: IFileDialog = windows::core::Interface::cast(&dialog)
        .map_err(|e| format!("cast IFileDialog failed: {e}"))?;

    let specs = open_file_filter_specs(locale);
    let filter_hstrings: Vec<(HSTRING, HSTRING)> = specs
        .iter()
        .map(|(name, spec)| (HSTRING::from(*name), HSTRING::from(*spec)))
        .collect();
    let filters: Vec<COMDLG_FILTERSPEC> = filter_hstrings
        .iter()
        .map(|(name, spec)| COMDLG_FILTERSPEC {
            pszName: PCWSTR(name.as_ptr()),
            pszSpec: PCWSTR(spec.as_ptr()),
        })
        .collect();

    unsafe {
        let opts = file_dialog.GetOptions().unwrap_or_default();
        let _ = file_dialog.SetOptions(opts | FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST);
        let _ = file_dialog.SetFileTypes(&filters);
        let _ = file_dialog.SetFileTypeIndex(1);
    }

    if let Some(dir) = start_dir {
        set_initial_folder(&file_dialog, dir);
    }

    show_dialog_and_get_path(&file_dialog, owner)
}

/// Opens a native Win32 File Save dialog for Markdown or plain-text export.
pub fn pick_save_file(
    owner: Option<HWND>,
    suggested_path: Option<&str>,
    plain_text: bool,
    locale: UiLocale,
) -> Result<Option<PathBuf>, String> {
    let kind = if plain_text {
        SaveFileKind::PlainText
    } else {
        SaveFileKind::Markdown
    };
    pick_save_file_with_kind(owner, suggested_path, kind, locale)
}

/// Opens a native Win32 File Save dialog with localized filters for the requested file kind.
pub fn pick_save_file_with_kind(
    owner: Option<HWND>,
    suggested_path: Option<&str>,
    kind: SaveFileKind,
    locale: UiLocale,
) -> Result<Option<PathBuf>, String> {
    ensure_com_initialized();
    let dialog: IFileSaveDialog = unsafe {
        CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("CoCreateInstance(FileSaveDialog) failed: {e}"))?
    };
    let file_dialog: IFileDialog = windows::core::Interface::cast(&dialog)
        .map_err(|e| format!("cast IFileDialog failed: {e}"))?;

    let (specs, default_ext) = save_file_filter_spec(kind, locale);
    let filter_hstrings: Vec<(HSTRING, HSTRING)> = specs
        .iter()
        .map(|(name, spec)| (HSTRING::from(*name), HSTRING::from(*spec)))
        .collect();
    let filters: Vec<COMDLG_FILTERSPEC> = filter_hstrings
        .iter()
        .map(|(name, spec)| COMDLG_FILTERSPEC {
            pszName: PCWSTR(name.as_ptr()),
            pszSpec: PCWSTR(spec.as_ptr()),
        })
        .collect();
    let default_ext_h = HSTRING::from(default_ext);

    unsafe {
        let opts = file_dialog.GetOptions().unwrap_or_default();
        let _ = file_dialog.SetOptions(opts | FOS_FORCEFILESYSTEM | FOS_OVERWRITEPROMPT);
        let _ = file_dialog.SetFileTypes(&filters);
        let _ = file_dialog.SetDefaultExtension(&default_ext_h);
    }

    if let Some(suggested) = suggested_path.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(suggested);
        if let Some(parent) = p
            .parent()
            .filter(|d| !d.as_os_str().is_empty() && d.is_dir())
        {
            set_initial_folder(&file_dialog, parent);
        }
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            let clean = sanitize_filename(name);
            let name_h = HSTRING::from(clean);
            unsafe {
                let _ = file_dialog.SetFileName(&name_h);
            }
        }
    }

    show_dialog_and_get_path(&file_dialog, owner)
}

/// Opens a native Win32 Folder Picker dialog (`FOS_PICKFOLDERS`).
pub fn pick_folder(
    owner: Option<HWND>,
    start_dir: Option<&Path>,
) -> Result<Option<PathBuf>, String> {
    ensure_com_initialized();
    let dialog: IFileOpenDialog = unsafe {
        CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("CoCreateInstance(FileOpenDialog) failed: {e}"))?
    };
    let file_dialog: IFileDialog = windows::core::Interface::cast(&dialog)
        .map_err(|e| format!("cast IFileDialog failed: {e}"))?;

    unsafe {
        let opts = file_dialog.GetOptions().unwrap_or_default();
        let _ = file_dialog.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
    }

    if let Some(dir) = start_dir {
        set_initial_folder(&file_dialog, dir);
    }

    show_dialog_and_get_path(&file_dialog, owner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_external_url_allows_only_safe_schemes() {
        assert_eq!(
            validate_external_url("  https://example.com/docs ").unwrap(),
            "https://example.com/docs"
        );
        assert_eq!(
            validate_external_url("http://localhost:3000/").unwrap(),
            "http://localhost:3000/"
        );
        assert_eq!(
            validate_external_url("vscode://file/C:/notes/a.md").unwrap(),
            "vscode://file/C:/notes/a.md"
        );

        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("   ").is_err());
        assert!(validate_external_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,hi").is_err());
    }

    #[test]
    fn sanitize_filename_strips_invalid_chars_and_paths() {
        assert_eq!(
            sanitize_filename("2026-11-21_note.md"),
            "2026-11-21_note.md"
        );
        assert_eq!(sanitize_filename("a/b\\c:d*e?f.md"), "c_d_e_f.md");
        assert_eq!(sanitize_filename("   "), "untitled.md");
        assert_eq!(sanitize_filename("..."), "untitled.md");
    }

    #[test]
    fn validate_local_path_rejects_unc_device_nul_empty_and_ads() {
        for blocked in [
            "",
            "   ",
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
    fn is_blocked_executable_extension_rejects_dangerous_types_and_trailing_dots() {
        for blocked in [
            r"C:\Windows\System32\notepad.exe",
            r"C:\Windows\System32\NOTEPAD.EXE",
            "./marker.cmd",
            "run.bat.",
            "run.bat..   ",
            "script.ps1",
            "script.VBS",
            "payload.js",
            "payload.jse",
            "launcher.lnk",
            "link.url",
            "app.hta",
            "setup.msi",
            "patch.msp",
            "tool.jar",
            "settings.reg",
            "screen.scr",
            "legacy.pif",
            "panel.cpl",
            "console.msc",
            "host.wsf",
            "host.wsh",
            "old.com",
            "enc.vbe",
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
            "notes/Makefile",
            "notes/folder.with.dots/readme.md",
        ] {
            assert!(
                !is_blocked_executable_extension(Path::new(allowed)),
                "expected document path to be allowed: {allowed:?}"
            );
        }
    }

    #[test]
    fn open_and_reveal_reject_unc_device_and_executables_before_shell() {
        assert!(open_path_in_shell(Path::new(r"\\127.0.0.1\share\marker.txt")).is_err());
        assert!(open_path_in_shell(Path::new(r"\\?\C:\Windows\win.ini")).is_err());
        assert!(open_path_in_shell(Path::new(r"C:\Windows\System32\notepad.exe")).is_err());
        assert!(open_path_in_shell(Path::new("marker.cmd.")).is_err());

        assert!(reveal_in_explorer(Path::new(r"\\127.0.0.1\share\marker.txt")).is_err());
        assert!(reveal_in_explorer(Path::new("//127.0.0.1/share/marker.txt")).is_err());
        assert!(reveal_in_explorer(Path::new(r"\\.\pipe\test")).is_err());
    }

    #[test]
    fn is_unc_canonical_path_handles_non_ascii_drive_root_without_panic() {
        assert!(!is_unc_canonical_path(r"\\?\C:\履歴\history\test.md"));
        assert!(!is_unc_canonical_path(r"\\?\D:\あ"));
        assert!(is_unc_canonical_path(r"\\?\UNC\server\share\note.md"));
        assert!(is_unc_canonical_path(r"\\?\unc\server\share\note.md"));
    }

    #[test]
    fn open_and_save_filter_specs_localize_for_en_and_ja() {
        let open_en = open_file_filter_specs(UiLocale::En);
        assert_eq!(open_en[0].0, "Markdown / Text (*.md;*.markdown;*.txt)");
        assert_eq!(open_en[1].0, "All Files (*.*)");

        let open_ja = open_file_filter_specs(UiLocale::Ja);
        assert_eq!(open_ja[0].0, "Markdown / テキスト (*.md;*.markdown;*.txt)");
        assert_eq!(open_ja[1].0, "すべてのファイル (*.*)");

        let (md_en, md_ext_en) = save_file_filter_spec(SaveFileKind::Markdown, UiLocale::En);
        assert_eq!(md_ext_en, "md");
        assert_eq!(md_en[0].0, "Markdown (*.md)");
        assert_eq!(md_en[1].0, "Plain Text (*.txt)");
        assert_eq!(md_en[2].0, "All Files (*.*)");

        let (md_ja, md_ext_ja) = save_file_filter_spec(SaveFileKind::Markdown, UiLocale::Ja);
        assert_eq!(md_ext_ja, "md");
        assert_eq!(md_ja[0].0, "Markdown (*.md)");
        assert_eq!(md_ja[1].0, "テキスト (*.txt)");
        assert_eq!(md_ja[2].0, "すべてのファイル (*.*)");

        let (txt_en, txt_ext_en) = save_file_filter_spec(SaveFileKind::PlainText, UiLocale::En);
        assert_eq!(txt_ext_en, "txt");
        assert_eq!(txt_en[0].0, "Plain Text (*.txt)");
        assert_eq!(txt_en[1].0, "All Files (*.*)");

        let (txt_ja, txt_ext_ja) = save_file_filter_spec(SaveFileKind::PlainText, UiLocale::Ja);
        assert_eq!(txt_ext_ja, "txt");
        assert_eq!(txt_ja[0].0, "テキスト (*.txt)");
        assert_eq!(txt_ja[1].0, "すべてのファイル (*.*)");

        let (pdf_en, pdf_ext_en) = save_file_filter_spec(SaveFileKind::Pdf, UiLocale::En);
        assert_eq!(pdf_ext_en, "pdf");
        assert_eq!(pdf_en[0].0, "PDF (*.pdf)");
        assert_eq!(pdf_en[1].0, "All Files (*.*)");

        let (pdf_ja, pdf_ext_ja) = save_file_filter_spec(SaveFileKind::Pdf, UiLocale::Ja);
        assert_eq!(pdf_ext_ja, "pdf");
        assert_eq!(pdf_ja[0].0, "PDF (*.pdf)");
        assert_eq!(pdf_ja[1].0, "すべてのファイル (*.*)");
    }
}
