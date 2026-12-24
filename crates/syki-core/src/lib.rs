//! syki-core: shared contracts used by every syki crate.
//!
//! This crate owns the JSON-RPC message shapes exchanged between the CLI,
//! the GUI shell and the native runtime, plus the runtime environment
//! resolution (instance-scoped data directory, mutex name and WebView2
//! user-data folder). It intentionally has no UI or OS-binding code.

#[cfg(feature = "full")]
pub mod api_host;
#[cfg(feature = "full")]
pub(crate) mod fs_walk;
pub mod ipc;
pub mod mime;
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
