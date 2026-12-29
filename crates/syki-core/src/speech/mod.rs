//! Platform-neutral speech pipeline primitives shared by `syki-mac` and `syki-win`.
//!
//! Gated behind `#[cfg(feature = "full")]` so `syki-cli` (`default-features = false`)
//! compiles zero speech code.

pub mod catalog;
pub mod chunking;
pub mod gemini;
pub mod refine;
pub mod runner;
pub mod temp_file;
pub mod validation;
pub mod vocabulary;
pub mod voice_cache;
