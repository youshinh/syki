//! Win32 desktop shell, embedded asset registry and WebView2 host for syki.

pub mod assets;
pub mod assets_store;
pub mod cascade_router;
pub mod clipboard;
#[cfg(test)]
mod css_minify;
pub mod decision;
pub mod dialogs;
pub mod ext_store;
pub mod ghost;
pub mod host_lifecycle;
pub(crate) mod http_client;
pub mod ime;
pub mod imgcap;
pub mod lite_sidecar;
pub(crate) mod llama_sidecar;
pub mod llm;
pub mod meeting_audio;
pub(crate) mod model_installer;
pub mod pii;
pub(crate) mod pii_ort;
pub(crate) mod pii_tokenizer;
pub mod printing;
pub mod pty;
pub mod quick_capture;
pub mod rpc_dispatch;
pub mod shell_pipe;
pub mod speech;
#[cfg(test)]
pub(crate) mod test_http;
#[cfg(test)]
pub(crate) mod test_support;
pub mod ui_locale;
pub(crate) mod verified_download;
pub mod webview_host;
pub(crate) mod win_job;
