//! Native macOS file and folder dialog helpers (`rfd`) with localized (En/Ja)
//! titles, file type filters, RPC parameter parsing, and structured error mapping.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use syki_core::rpc::RpcResponse;

/// Error code returned when a native file/folder dialog fails to dispatch or open.
pub const FILE_DIALOG_FAILED_CODE: &str = "FILE_DIALOG_FAILED";

/// UI locale resolved from `<data_dir>/config.json` (`general.language`),
/// matching `crates/syki-win/src/ui_locale.rs`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiLocale {
    Ja,
    En,
}

impl UiLocale {
    /// Resolves a configured language tag (`general.language`) into a native UI locale.
    pub fn from_language_tag(tag: Option<&str>) -> Self {
        match tag.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some(s) if s.starts_with("en") => Self::En,
            _ => Self::Ja,
        }
    }

    /// Loads `general.language` from `<data_dir>/config.json`, falling back to `UiLocale::Ja`.
    pub fn load_from_data_dir(data_dir: &Path) -> Self {
        let lang = std::fs::read_to_string(data_dir.join("config.json"))
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|v| {
                v.pointer("/general/language")
                    .and_then(|l| l.as_str())
                    .map(|s| s.trim().to_ascii_lowercase())
            });
        Self::from_language_tag(lang.as_deref())
    }
}

/// Supported save dialog file kinds, matching `crates/syki-win/src/dialogs.rs`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaveFileKind {
    Markdown,
    PlainText,
    #[allow(dead_code)]
    Pdf,
}

/// Filter specification passed to `rfd::FileDialog::add_filter`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileFilterSpec {
    pub name: &'static str,
    pub extensions: &'static [&'static str],
}

/// Returns localized file filters for the native File Open dialog (`openFile`),
/// aligned with `crates/syki-win/src/dialogs.rs::open_file_filter_specs`.
///
/// Note: On macOS `NSOpenPanel`, `rfd` merges all filter extensions into
/// `setAllowedFileTypes`, so only explicit extensions (without `*`) are listed.
pub fn open_file_filter_specs(locale: UiLocale) -> [FileFilterSpec; 1] {
    match locale {
        UiLocale::En => [FileFilterSpec {
            name: "Markdown / Text (*.md;*.markdown;*.txt;*.csv;*.tsv)",
            extensions: &["md", "markdown", "txt", "csv", "tsv"],
        }],
        UiLocale::Ja => [FileFilterSpec {
            name: "Markdown / テキスト (*.md;*.markdown;*.txt;*.csv;*.tsv)",
            extensions: &["md", "markdown", "txt", "csv", "tsv"],
        }],
    }
}

/// Returns localized `(filters, default_extension)` for the native File Save dialog,
/// aligned with `crates/syki-win/src/dialogs.rs::save_file_filter_spec`.
///
/// On macOS `NSSavePanel`, registering 2+ filters in `rfd` renders a native format
/// selector dropdown; an empty extension slice (`&[]`) maps to an empty `UTType` list,
/// allowing any extension when "All Files" is selected.
pub fn save_file_filter_specs(
    kind: SaveFileKind,
    locale: UiLocale,
) -> (Vec<FileFilterSpec>, &'static str) {
    match (kind, locale) {
        (SaveFileKind::PlainText, UiLocale::En) => (
            vec![
                FileFilterSpec {
                    name: "Plain Text (*.txt)",
                    extensions: &["txt"],
                },
                FileFilterSpec {
                    name: "All Files (*.*)",
                    extensions: &[],
                },
            ],
            "txt",
        ),
        (SaveFileKind::PlainText, UiLocale::Ja) => (
            vec![
                FileFilterSpec {
                    name: "テキスト (*.txt)",
                    extensions: &["txt"],
                },
                FileFilterSpec {
                    name: "すべてのファイル (*.*)",
                    extensions: &[],
                },
            ],
            "txt",
        ),
        (SaveFileKind::Pdf, UiLocale::En) => (
            vec![
                FileFilterSpec {
                    name: "PDF (*.pdf)",
                    extensions: &["pdf"],
                },
                FileFilterSpec {
                    name: "All Files (*.*)",
                    extensions: &[],
                },
            ],
            "pdf",
        ),
        (SaveFileKind::Pdf, UiLocale::Ja) => (
            vec![
                FileFilterSpec {
                    name: "PDF (*.pdf)",
                    extensions: &["pdf"],
                },
                FileFilterSpec {
                    name: "すべてのファイル (*.*)",
                    extensions: &[],
                },
            ],
            "pdf",
        ),
        (SaveFileKind::Markdown, UiLocale::En) => (
            vec![
                FileFilterSpec {
                    name: "Markdown (*.md)",
                    extensions: &["md", "markdown"],
                },
                FileFilterSpec {
                    name: "Plain Text (*.txt)",
                    extensions: &["txt"],
                },
                FileFilterSpec {
                    name: "All Files (*.*)",
                    extensions: &[],
                },
            ],
            "md",
        ),
        (SaveFileKind::Markdown, UiLocale::Ja) => (
            vec![
                FileFilterSpec {
                    name: "Markdown (*.md)",
                    extensions: &["md", "markdown"],
                },
                FileFilterSpec {
                    name: "テキスト (*.txt)",
                    extensions: &["txt"],
                },
                FileFilterSpec {
                    name: "すべてのファイル (*.*)",
                    extensions: &[],
                },
            ],
            "md",
        ),
    }
}

/// Localized label for the macOS `NSSavePanel` format dropdown accessory view.
pub fn save_format_label(locale: UiLocale) -> &'static str {
    match locale {
        UiLocale::En => "Format:",
        UiLocale::Ja => "形式:",
    }
}

/// Native dialog request dispatched from a background IPC worker thread
/// to the main `tao` event loop thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialogRequest {
    OpenFile {
        locale: UiLocale,
    },
    OpenFolder {
        locale: UiLocale,
        start_dir: Option<PathBuf>,
    },
    PickFilePath {
        locale: UiLocale,
        prompt: Option<String>,
    },
    SaveFileAs {
        locale: UiLocale,
        suggested_path: Option<String>,
    },
    ExportPlainTextAs {
        locale: UiLocale,
        suggested_path: Option<String>,
    },
    PtyPickFolder {
        locale: UiLocale,
    },
}

/// Returns the localized dialog title/prompt for a [`DialogRequest`].
pub fn dialog_title(request: &DialogRequest) -> String {
    match request {
        DialogRequest::OpenFile { locale } => match locale {
            UiLocale::En => "Open Note File".to_string(),
            UiLocale::Ja => "ノートファイルを開く".to_string(),
        },
        DialogRequest::OpenFolder { locale, .. } => match locale {
            UiLocale::En => "Open Folder".to_string(),
            UiLocale::Ja => "フォルダを開く".to_string(),
        },
        DialogRequest::PickFilePath { locale, prompt } => {
            if let Some(custom) = prompt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                custom.to_string()
            } else {
                match locale {
                    UiLocale::En => "Choose File".to_string(),
                    UiLocale::Ja => "ファイルを選択".to_string(),
                }
            }
        }
        DialogRequest::SaveFileAs { locale, .. } => match locale {
            UiLocale::En => "Save As".to_string(),
            UiLocale::Ja => "名前を付けて保存".to_string(),
        },
        DialogRequest::ExportPlainTextAs { locale, .. } => match locale {
            UiLocale::En => "Export Plain Text".to_string(),
            UiLocale::Ja => "プレーンテキストとして書き出し".to_string(),
        },
        DialogRequest::PtyPickFolder { locale } => match locale {
            UiLocale::En => "Choose Working Folder".to_string(),
            UiLocale::Ja => "作業フォルダを選択".to_string(),
        },
    }
}

/// Parsed parameters for `saveFileAs` and `exportPlainTextAs`, aligned with
/// the frontend and Windows RPC contract `(content, encoding, suggestedPath)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveDialogParams {
    pub content: String,
    pub encoding: String,
    pub suggested_path: Option<String>,
}

fn param_str_by_index_or_keys(params: &Value, index: usize, keys: &[&str]) -> Option<String> {
    match params {
        Value::Array(arr) => arr.get(index).and_then(Value::as_str).map(str::to_string),
        Value::Object(map) => keys
            .iter()
            .find_map(|k| map.get(*k).and_then(Value::as_str))
            .map(str::to_string),
        _ => None,
    }
}

/// Parses `saveFileAs(content, encoding, suggestedPath)` RPC parameters.
pub fn parse_save_file_as_params(params: &Value) -> SaveDialogParams {
    let content = param_str_by_index_or_keys(params, 0, &["content"]).unwrap_or_default();
    let encoding = param_str_by_index_or_keys(params, 1, &["encoding"])
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "UTF-8".to_string());
    let suggested_path = param_str_by_index_or_keys(params, 2, &["suggestedPath", "suggestedName"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    SaveDialogParams {
        content,
        encoding,
        suggested_path,
    }
}

/// Parses `exportPlainTextAs(content, encoding, suggestedPath)` RPC parameters.
pub fn parse_export_plain_text_params(params: &Value) -> SaveDialogParams {
    parse_save_file_as_params(params)
}

/// Parses optional `startDir` parameter for `openFolder`.
pub fn parse_open_folder_start_dir(params: &Value) -> Option<PathBuf> {
    param_str_by_index_or_keys(params, 0, &["startDir"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
}

/// Splits a suggested save path into an optional existing parent directory
/// and a non-empty file name (falling back to `default_name`).
pub fn split_suggested_path(
    suggested: Option<&str>,
    default_name: &str,
) -> (Option<PathBuf>, String) {
    let Some(raw) = suggested.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, default_name.to_string());
    };
    let path = Path::new(raw);
    let dir = path
        .parent()
        .filter(|d| !d.as_os_str().is_empty() && d.is_dir())
        .map(Path::to_path_buf);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or(default_name)
        .to_string();
    (dir, file_name)
}

/// Builds a coded RPC error response matching `crates/syki-win/src/rpc_dispatch.rs::rpc_err_coded`.
pub fn rpc_err_coded(id: impl Into<String>, code: &str, message: impl Into<String>) -> RpcResponse {
    let msg = message.into();
    let compact: String = msg.split_whitespace().collect::<Vec<_>>().join(" ");
    let detail: String = compact.chars().take(240).collect();
    RpcResponse::err_with_detail(
        id,
        msg,
        json!({
            "code": code,
            "detail": detail,
        }),
    )
}

/// Maps a native dialog result (`Result<Option<PathBuf>, String>`) to an [`RpcResponse`]:
/// - `Ok(Some(path))` -> invokes `on_selected(path)` (returning `RpcResponse::ok` or `RpcResponse::err`)
/// - `Ok(None)` -> user cancelled -> `RpcResponse::ok(id, Value::Null)`
/// - `Err(err)` -> dialog failure -> coded `FILE_DIALOG_FAILED` error (`ok: false`)
pub fn map_dialog_result<F>(
    id: impl Into<String>,
    outcome: Result<Option<PathBuf>, String>,
    on_selected: F,
) -> RpcResponse
where
    F: FnOnce(PathBuf) -> Result<Value, String>,
{
    let id = id.into();
    match outcome {
        Ok(Some(path)) => match on_selected(path) {
            Ok(val) => RpcResponse::ok(id, val),
            Err(err) => RpcResponse::err(id, err),
        },
        Ok(None) => RpcResponse::ok(id, Value::Null),
        Err(err) => rpc_err_coded(id, FILE_DIALOG_FAILED_CODE, err),
    }
}

/// Runs a native macOS `rfd::FileDialog` attached to `window` on the main AppKit thread.
#[cfg(target_os = "macos")]
pub fn run_dialog(
    window: &tao::window::Window,
    request: DialogRequest,
) -> Result<Option<PathBuf>, String> {
    let title = dialog_title(&request);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || match request {
        DialogRequest::OpenFile { locale } => {
            let mut dialog = rfd::FileDialog::new().set_parent(window).set_title(&title);
            for filter in open_file_filter_specs(locale) {
                dialog = dialog.add_filter(filter.name, filter.extensions);
            }
            dialog.pick_file()
        }
        DialogRequest::OpenFolder { start_dir, .. } => {
            let mut dialog = rfd::FileDialog::new().set_parent(window).set_title(&title);
            if let Some(dir) = start_dir.filter(|p| p.is_dir()) {
                dialog = dialog.set_directory(dir);
            }
            dialog.pick_folder()
        }
        DialogRequest::PickFilePath { .. } => rfd::FileDialog::new()
            .set_parent(window)
            .set_title(&title)
            .pick_file(),
        DialogRequest::SaveFileAs {
            locale,
            suggested_path,
        } => {
            let (dir, file_name) = split_suggested_path(suggested_path.as_deref(), "Untitled.md");
            let (filters, _default_ext) = save_file_filter_specs(SaveFileKind::Markdown, locale);
            let mut dialog = rfd::FileDialog::new()
                .set_parent(window)
                .set_title(&title)
                .set_format_label(save_format_label(locale))
                .set_file_name(&file_name);
            if let Some(dir) = dir {
                dialog = dialog.set_directory(dir);
            }
            for filter in filters {
                dialog = dialog.add_filter(filter.name, filter.extensions);
            }
            dialog.save_file()
        }
        DialogRequest::ExportPlainTextAs {
            locale,
            suggested_path,
        } => {
            let (dir, file_name) = split_suggested_path(suggested_path.as_deref(), "export.txt");
            let (filters, _default_ext) = save_file_filter_specs(SaveFileKind::PlainText, locale);
            let mut dialog = rfd::FileDialog::new()
                .set_parent(window)
                .set_title(&title)
                .set_format_label(save_format_label(locale))
                .set_file_name(&file_name);
            if let Some(dir) = dir {
                dialog = dialog.set_directory(dir);
            }
            for filter in filters {
                dialog = dialog.add_filter(filter.name, filter.extensions);
            }
            dialog.save_file()
        }
        DialogRequest::PtyPickFolder { .. } => rfd::FileDialog::new()
            .set_parent(window)
            .set_title(&title)
            .pick_folder(),
    }));

    match result {
        Ok(picked) => Ok(picked),
        Err(payload) => {
            let detail = payload
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                .unwrap_or("unknown panic");
            Err(format!("native file dialog panicked: {detail}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn locale_resolution_maps_en_and_defaults_to_ja() {
        assert_eq!(UiLocale::from_language_tag(Some("en")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("EN-US")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("  en  ")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("ja")), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(Some("ja-JP")), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(None), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(Some("")), UiLocale::Ja);
    }

    #[test]
    fn locale_load_from_data_dir_reads_config_json() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-mac-locale-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        assert_eq!(UiLocale::load_from_data_dir(&dir), UiLocale::Ja);

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"en"}}"#).unwrap();
        assert_eq!(UiLocale::load_from_data_dir(&dir), UiLocale::En);

        std::fs::write(
            dir.join("config.json"),
            r#"{"general":{"language":"ja-JP"}}"#,
        )
        .unwrap();
        assert_eq!(UiLocale::load_from_data_dir(&dir), UiLocale::Ja);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_and_save_filter_specs_match_en_and_ja_locales() {
        let open_en = open_file_filter_specs(UiLocale::En);
        assert_eq!(
            open_en[0].name,
            "Markdown / Text (*.md;*.markdown;*.txt;*.csv;*.tsv)"
        );
        assert_eq!(
            open_en[0].extensions,
            &["md", "markdown", "txt", "csv", "tsv"]
        );

        let open_ja = open_file_filter_specs(UiLocale::Ja);
        assert_eq!(
            open_ja[0].name,
            "Markdown / テキスト (*.md;*.markdown;*.txt;*.csv;*.tsv)"
        );
        assert_eq!(
            open_ja[0].extensions,
            &["md", "markdown", "txt", "csv", "tsv"]
        );

        let (md_en, md_en_ext) = save_file_filter_specs(SaveFileKind::Markdown, UiLocale::En);
        assert_eq!(md_en_ext, "md");
        assert_eq!(md_en.len(), 3);
        assert_eq!(md_en[0].name, "Markdown (*.md)");
        assert_eq!(md_en[0].extensions, &["md", "markdown"]);
        assert_eq!(md_en[1].name, "Plain Text (*.txt)");
        assert_eq!(md_en[1].extensions, &["txt"]);
        assert_eq!(md_en[2].name, "All Files (*.*)");
        assert!(md_en[2].extensions.is_empty());

        let (md_ja, md_ja_ext) = save_file_filter_specs(SaveFileKind::Markdown, UiLocale::Ja);
        assert_eq!(md_ja_ext, "md");
        assert_eq!(md_ja[1].name, "テキスト (*.txt)");
        assert_eq!(md_ja[2].name, "すべてのファイル (*.*)");

        let (txt_en, txt_en_ext) = save_file_filter_specs(SaveFileKind::PlainText, UiLocale::En);
        assert_eq!(txt_en_ext, "txt");
        assert_eq!(txt_en.len(), 2);
        assert_eq!(txt_en[0].name, "Plain Text (*.txt)");
        assert_eq!(txt_en[0].extensions, &["txt"]);
        assert_eq!(txt_en[1].name, "All Files (*.*)");

        let (txt_ja, txt_ja_ext) = save_file_filter_specs(SaveFileKind::PlainText, UiLocale::Ja);
        assert_eq!(txt_ja_ext, "txt");
        assert_eq!(txt_ja[0].name, "テキスト (*.txt)");
        assert_eq!(txt_ja[1].name, "すべてのファイル (*.*)");
    }

    #[test]
    fn dialog_titles_are_localized_and_respect_custom_prompt() {
        assert_eq!(
            dialog_title(&DialogRequest::OpenFile {
                locale: UiLocale::En
            }),
            "Open Note File"
        );
        assert_eq!(
            dialog_title(&DialogRequest::OpenFile {
                locale: UiLocale::Ja
            }),
            "ノートファイルを開く"
        );
        assert_eq!(
            dialog_title(&DialogRequest::PickFilePath {
                locale: UiLocale::En,
                prompt: Some("Select Whisper Model".to_string()),
            }),
            "Select Whisper Model"
        );
        assert_eq!(
            dialog_title(&DialogRequest::PickFilePath {
                locale: UiLocale::Ja,
                prompt: Some("   ".to_string()),
            }),
            "ファイルを選択"
        );
        assert_eq!(
            dialog_title(&DialogRequest::PtyPickFolder {
                locale: UiLocale::En
            }),
            "Choose Working Folder"
        );
        assert_eq!(
            dialog_title(&DialogRequest::PtyPickFolder {
                locale: UiLocale::Ja
            }),
            "作業フォルダを選択"
        );
    }

    #[test]
    fn parse_save_and_export_params_align_with_windows_contract() {
        let arr = json!(["# Hello", "Shift_JIS", "/tmp/notes/draft.md"]);
        let parsed = parse_save_file_as_params(&arr);
        assert_eq!(parsed.content, "# Hello");
        assert_eq!(parsed.encoding, "Shift_JIS");
        assert_eq!(
            parsed.suggested_path.as_deref(),
            Some("/tmp/notes/draft.md")
        );

        let obj = json!({
            "content": "plain body",
            "encoding": "",
            "suggestedPath": "export.txt"
        });
        let parsed_export = parse_export_plain_text_params(&obj);
        assert_eq!(parsed_export.content, "plain body");
        assert_eq!(parsed_export.encoding, "UTF-8");
        assert_eq!(parsed_export.suggested_path.as_deref(), Some("export.txt"));

        let minimal = json!(["body only"]);
        let parsed_min = parse_save_file_as_params(&minimal);
        assert_eq!(parsed_min.content, "body only");
        assert_eq!(parsed_min.encoding, "UTF-8");
        assert_eq!(parsed_min.suggested_path, None);
    }

    #[test]
    fn split_suggested_path_extracts_existing_dir_and_filename() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-mac-suggested-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let full = dir.join("memo.md");
        let (parent, name) = split_suggested_path(full.to_str(), "Untitled.md");
        assert_eq!(parent.as_deref(), Some(dir.as_path()));
        assert_eq!(name, "memo.md");

        let (parent_name_only, name_only) = split_suggested_path(Some("draft.txt"), "export.txt");
        assert_eq!(parent_name_only, None);
        assert_eq!(name_only, "draft.txt");

        let (parent_empty, name_default) = split_suggested_path(Some("   "), "Untitled.md");
        assert_eq!(parent_empty, None);
        assert_eq!(name_default, "Untitled.md");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn map_dialog_result_distinguishes_cancel_from_dialog_error() {
        let cancelled = map_dialog_result("req-cancel", Ok(None), |_| {
            unreachable!("callback must not run on cancel")
        });
        assert!(cancelled.ok);
        assert_eq!(cancelled.result, Some(Value::Null));
        assert_eq!(cancelled.error, None);

        let failed = map_dialog_result(
            "req-err",
            Err("dialog dispatch failed: event loop unavailable".to_string()),
            |_| unreachable!("callback must not run on error"),
        );
        assert!(!failed.ok);
        assert_eq!(
            failed.error.as_deref(),
            Some("dialog dispatch failed: event loop unavailable")
        );
        let detail = failed.result.expect("structured error detail");
        assert_eq!(detail["code"], FILE_DIALOG_FAILED_CODE);
        assert!(detail["detail"]
            .as_str()
            .unwrap()
            .contains("event loop unavailable"));

        let selected =
            map_dialog_result("req-ok", Ok(Some(PathBuf::from("/tmp/example.md"))), |p| {
                Ok(json!(p.to_string_lossy()))
            });
        assert!(selected.ok);
        assert_eq!(selected.result, Some(json!("/tmp/example.md")));
    }
}
