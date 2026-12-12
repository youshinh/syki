//! Win32 desktop shell, embedded asset registry and WebView2 host for syki.

pub mod assets;
pub mod assets_store;
pub mod clipboard;
pub mod decision;
pub mod dialogs;
pub mod ext_store;
pub mod ghost;
pub mod host_lifecycle;
pub mod ime;
pub mod imgcap;
pub mod lite_sidecar;
pub(crate) mod llama_sidecar;
pub mod llm;
pub mod meeting_audio;
pub(crate) mod model_installer;
pub mod pii;
pub mod printing;
pub mod pty;
pub mod quick_capture;
pub mod rpc_dispatch;
pub mod shell_pipe;
pub mod speech;
pub mod verified_download;
pub mod webview_host;

/// Installs the `rustls` `ring` crypto provider once per process and returns
/// a fresh `ureq` agent config builder.
///
/// `ureq` v3 is built with `rustls-no-provider` + `rustls-webpki-roots` instead
/// of its default `aws-lc-rs` backend so `syki.exe` stays within the 8.3 MB
/// binary size budget while keeping the same `ring` TLS stack as `ureq` v2.
pub(crate) fn http_agent_config() -> ureq::config::ConfigBuilder<ureq::typestate::AgentScope> {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    ureq::Agent::config_builder()
}
