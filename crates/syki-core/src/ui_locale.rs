//! Shared UI locale helper for native desktop surfaces (Quick Capture, file dialogs).

use std::path::Path;

/// UI locale resolved from `<data_dir>/config.json` (`general.language`).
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
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|v| {
                v.pointer("/general/language")
                    .and_then(|l| l.as_str())
                    .map(|s| s.trim().to_ascii_lowercase())
            });
        Self::from_language_tag(lang.as_deref())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_language_tag_maps_en_and_defaults_to_ja() {
        assert_eq!(UiLocale::from_language_tag(Some("en")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("EN-US")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("  en  ")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("ja")), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(Some("ja-JP")), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(None), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(Some("")), UiLocale::Ja);
    }

    #[test]
    fn load_from_data_dir_reads_general_language() {
        let dir = tempfile::tempdir().expect("tempdir");

        assert_eq!(UiLocale::load_from_data_dir(dir.path()), UiLocale::Ja);

        std::fs::write(
            dir.path().join("config.json"),
            r#"{"general":{"language":"en"}}"#,
        )
        .unwrap();
        assert_eq!(UiLocale::load_from_data_dir(dir.path()), UiLocale::En);

        std::fs::write(
            dir.path().join("config.json"),
            r#"{"general":{"language":"ja"}}"#,
        )
        .unwrap();
        assert_eq!(UiLocale::load_from_data_dir(dir.path()), UiLocale::Ja);

        std::fs::write(
            dir.path().join("config.json"),
            r#"{"general":{"language":"ja-JP"}}"#,
        )
        .unwrap();
        assert_eq!(UiLocale::load_from_data_dir(dir.path()), UiLocale::Ja);
    }
}
