//! Shared UI locale helper for native Win32 surfaces (Quick Capture, file dialogs).

use std::path::Path;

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
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn from_language_tag_maps_en_and_defaults_to_ja() {
        assert_eq!(UiLocale::from_language_tag(Some("en")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("EN-US")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("  en  ")), UiLocale::En);
        assert_eq!(UiLocale::from_language_tag(Some("ja")), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(Some("ja-JP")), UiLocale::Ja);
        assert_eq!(UiLocale::from_language_tag(None), UiLocale::Ja);
    }

    #[test]
    fn load_from_data_dir_reads_general_language() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("syki-ui-locale-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        assert_eq!(UiLocale::load_from_data_dir(&dir), UiLocale::Ja);

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"en"}}"#).unwrap();
        assert_eq!(UiLocale::load_from_data_dir(&dir), UiLocale::En);

        std::fs::write(dir.join("config.json"), r#"{"general":{"language":"ja"}}"#).unwrap();
        assert_eq!(UiLocale::load_from_data_dir(&dir), UiLocale::Ja);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
