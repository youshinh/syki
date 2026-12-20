//! Input validation helpers for speech model filenames, SHA-256 digests, and custom URLs.

use std::path::{Component, Path};

/// Validates that `base` is a single normal filename with no path separators, drive prefixes,
/// traversal segments, or NUL bytes.
pub fn validate_safe_filename(base: &str) -> Result<(), String> {
    if base.is_empty()
        || base == "."
        || base == ".."
        || base.contains('/')
        || base.contains('\\')
        || base.contains(':')
        || base.contains('\0')
    {
        return Err(format!("unsafe filename: {base}"));
    }
    let mut components = Path::new(base).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(name)), None) if name == base => Ok(()),
        _ => Err(format!("unsafe filename: {base}")),
    }
}

/// Validates that `expected_sha256` is a non-empty 64-character hexadecimal SHA-256 digest.
pub fn validate_sha256_hex(expected_sha256: &str) -> Result<&str, String> {
    let trimmed = expected_sha256.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "Invalid expected SHA-256 digest: must be 64 hex characters (got {} chars)",
            trimmed.len()
        ));
    }
    Ok(trimmed)
}

/// Validates a custom model download URL, returning `(normalized_url, safe_filename)` or a
/// structured `(reason_code, localized_message)` error.
pub fn validate_custom_model_url_with_code(
    raw_url: &str,
) -> Result<(String, String), (&'static str, String)> {
    let url = raw_url.trim();
    if url.is_empty() {
        return Err((
            "custom_url_empty",
            "カスタムモデルの URL が空です".to_string(),
        ));
    }
    if url.chars().any(char::is_control) {
        return Err((
            "custom_url_invalid_chars",
            "カスタムモデルの URL に不正な文字が含まれています".to_string(),
        ));
    }
    if !url.starts_with("https://") {
        return Err((
            "custom_url_https_only",
            "カスタムモデルの URL は https:// のみ指定できます".to_string(),
        ));
    }
    let without_query_or_frag = url.split(['?', '#']).next().unwrap_or(url);
    let after_scheme = &without_query_or_frag["https://".len()..];
    let Some((host, path)) = after_scheme.split_once('/') else {
        return Err((
            "custom_url_missing_filename",
            "カスタムモデルの URL にファイル名が含まれていません".to_string(),
        ));
    };
    if host.is_empty() || host.contains(char::is_whitespace) || host.contains('\\') {
        return Err((
            "custom_url_invalid_host",
            "カスタムモデルの URL のホスト名が不正です".to_string(),
        ));
    }
    if path.is_empty()
        || path.contains('\\')
        || path.contains('\0')
        || path.split('/').any(|seg| seg == "..")
    {
        return Err((
            "custom_url_unsafe_path",
            "カスタムモデルの URL パスが安全ではありません".to_string(),
        ));
    }
    let base = path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                "custom_url_missing_filename",
                "カスタムモデルの URL にファイル名が含まれていません".to_string(),
            )
        })?;
    validate_safe_filename(base).map_err(|_| {
        (
            "custom_url_unsafe_filename",
            format!("カスタムモデルのファイル名が安全ではありません: {base}"),
        )
    })?;
    if base.to_ascii_lowercase().ends_with(".tar.bz2") {
        return Err((
            "custom_url_unsupported_archive",
            "カスタムモデル URL では .tar.bz2 アーカイブを使用できません".to_string(),
        ));
    }
    Ok((url.to_string(), base.to_string()))
}

/// Validates a custom model download URL, returning `(normalized_url, safe_filename)`.
pub fn validate_custom_model_url(raw_url: &str) -> Result<(String, String), String> {
    validate_custom_model_url_with_code(raw_url).map_err(|(_, msg)| msg)
}

/// Validates that `path` is a readable regular file of at least `min_bytes` and returns
/// the standard `{ valid, path, bytes }` JSON object.
pub fn validate_model_file_metadata(
    path: &std::path::Path,
    min_bytes: u64,
    too_small_msg: &str,
) -> Result<serde_json::Value, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("model file unreadable: {e}"))?;
    if !meta.is_file() {
        return Err("path is not a file".to_string());
    }
    if meta.len() < min_bytes {
        return Err(too_small_msg.to_string());
    }
    Ok(serde_json::json!({
        "valid": true,
        "path": path.to_string_lossy(),
        "bytes": meta.len()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_safe_filename_accepts_normal_and_rejects_traversal() {
        assert!(validate_safe_filename("Haas-629M-ja-v1.5-Q8_0.gguf").is_ok());
        assert!(validate_safe_filename("model.bin").is_ok());
        for bad in [
            "",
            ".",
            "..",
            "a/b.gguf",
            "a\\b.gguf",
            "C:model.gguf",
            "bad\0.gguf",
        ] {
            assert!(
                validate_safe_filename(bad).is_err(),
                "expected unsafe filename to fail: {bad:?}"
            );
        }
    }

    #[test]
    fn validate_sha256_hex_enforces_64_hex_chars() {
        let valid = "33e969d6609e7f511b2bdadbbe32630ce86ec68f179c9d8ee51639d07aea294b";
        assert_eq!(validate_sha256_hex(&format!("  {valid}  ")).unwrap(), valid);
        assert!(validate_sha256_hex(&valid.to_ascii_uppercase()).is_ok());

        for bad in ["", "   ", "abc123", &"g".repeat(64), &"a".repeat(63)] {
            let err = validate_sha256_hex(bad).unwrap_err();
            assert!(err.contains("Invalid expected SHA-256"), "got: {err}");
        }
    }

    #[test]
    fn validate_custom_model_url_checks_scheme_host_path_and_archive() {
        let (url, file) = validate_custom_model_url(
            "  https://huggingface.co/org/repo/resolve/main/model.gguf?download=true#top  ",
        )
        .unwrap();
        assert_eq!(
            url,
            "https://huggingface.co/org/repo/resolve/main/model.gguf?download=true#top"
        );
        assert_eq!(file, "model.gguf");

        assert_eq!(
            validate_custom_model_url_with_code("   ").unwrap_err().0,
            "custom_url_empty"
        );
        assert_eq!(
            validate_custom_model_url_with_code("https://example.com/a\nb.gguf")
                .unwrap_err()
                .0,
            "custom_url_invalid_chars"
        );
        assert_eq!(
            validate_custom_model_url_with_code("http://example.com/model.gguf")
                .unwrap_err()
                .0,
            "custom_url_https_only"
        );
        assert_eq!(
            validate_custom_model_url_with_code("https://example.com")
                .unwrap_err()
                .0,
            "custom_url_missing_filename"
        );
        assert_eq!(
            validate_custom_model_url_with_code("https://bad host/model.gguf")
                .unwrap_err()
                .0,
            "custom_url_invalid_host"
        );
        assert_eq!(
            validate_custom_model_url_with_code("https://example.com/../secret.gguf")
                .unwrap_err()
                .0,
            "custom_url_unsafe_path"
        );
        assert_eq!(
            validate_custom_model_url_with_code("https://example.com/runtime.tar.bz2")
                .unwrap_err()
                .0,
            "custom_url_unsupported_archive"
        );
    }
}
