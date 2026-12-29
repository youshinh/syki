//! syki-core: shared contracts used by every syki crate.
//!
//! This crate owns the JSON-RPC message shapes exchanged between the CLI,
//! the GUI shell and the native runtime, plus the runtime environment
//! resolution (instance-scoped data directory, mutex name and WebView2
//! user-data folder). It intentionally has no UI or OS-binding code.

pub mod api_host;
pub mod constraint_verify;
#[cfg(feature = "full")]
pub(crate) mod fs_walk;
pub mod ipc;
pub mod llm_protocol;
pub mod local_models;
pub mod mime;
#[cfg(feature = "full")]
pub mod note_assets;
pub mod notes;
pub mod open_target;
#[cfg(feature = "full")]
pub mod plain_text;
pub mod policy;
pub mod pty_helpers;
pub mod rpc;
#[cfg(feature = "full")]
pub mod rpc_router;
#[cfg(feature = "full")]
pub mod search;
#[cfg(feature = "full")]
pub mod semindex;
pub mod shutdown;
#[cfg(feature = "full")]
pub mod speech;
pub mod storage;
#[cfg(feature = "full")]
pub mod ui_locale;
pub mod voice_error;
#[cfg(feature = "full")]
pub mod webview_csp;

/// Version reported by the CLI, the GUI banner and the `info` RPC.
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Strips an ASCII prefix from `s` case-insensitively, returning the remaining suffix.
pub fn strip_ascii_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::strip_ascii_prefix_ignore_case;

    #[test]
    fn strip_ascii_prefix_ignore_case_handles_case_mismatch_and_utf8() {
        assert_eq!(
            strip_ascii_prefix_ignore_case("HTTPS://example.com/path", "https://"),
            Some("example.com/path")
        );
        assert_eq!(
            strip_ascii_prefix_ignore_case("VOICE-20260401-123456.wav", "voice-"),
            Some("20260401-123456.wav")
        );
        assert_eq!(
            strip_ascii_prefix_ignore_case("Prefix日本語", "prefix"),
            Some("日本語")
        );
        assert_eq!(strip_ascii_prefix_ignore_case("abc", ""), Some("abc"));
        assert_eq!(strip_ascii_prefix_ignore_case("http://x", "https://"), None);
        assert_eq!(strip_ascii_prefix_ignore_case("hi", "hello"), None);
        assert_eq!(strip_ascii_prefix_ignore_case("", "a"), None);
    }
}
