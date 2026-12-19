use super::*;
#[allow(unused_imports)]
use crate::{llm, pty, speech};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn temp_env(label: &str) -> (PathBuf, CoreState) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("syki-rpc-{label}-{nanos}"));
    std::fs::create_dir_all(&root).expect("mkdir temp");
    let env = RuntimeEnv {
        data_dir: root.clone(),
        instance_id: "test".to_string(),
    };
    let state = CoreState::new(env, None);
    (root, state)
}

fn req(method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        id: "1".to_string(),
        method: method.to_string(),
        params,
    }
}

mod config_window_pty_tests;
mod files_extra_tests;
mod files_tests;
mod llm_speech_tests;
mod policy_tests;
mod search_extra_tests;
mod search_tests;

const KNOWN_BLOCKING_RPC_METHODS: &[&str] = &[
    // Unbounded modal dialogs (7)
    "openFile",
    "openFolder",
    "saveFileAs",
    "exportPlainTextAs",
    "printPickPdfPath",
    "ptyPickFolder",
    "pickFilePath",
    // Blocking network, subprocess, compute, and long CDP calls (10)
    "detectLLMProvider",
    "fetchModels",
    "checkAppUpdate",
    "runCommandFilter",
    "extractPiiSpans",
    "semanticUpdate",
    "transcribeVoiceCache",
    "printPreview",
    "printSavePdf",
    "printSystem",
    // Blocking terminal startup, Git worktree, recursive folder scan, shell open/reveal, and asset writes (11)
    "ptyStart",
    "ptyStartWithOptions",
    "ptyLaunchElevated",
    "ptyPrepareWorktree",
    "scanFolderFiles",
    "saveAsset",
    "importAssetFile",
    "openPath",
    "openExternal",
    "revealPath",
    "showInFileExplorer",
    // Plugin directory hashing (1)
    "evaluatePluginLoad",
    // Heavy audio, clipboard, drawing sync, and cleanup calls (10)
    "startMeetingRecording",
    "abortMeetingRecording",
    "copyPNGToClipboard",
    "saveImageDrawing",
    "removePiiFilter",
    "removeGhost",
    "removeDecision",
    "removeDiagram",
    "removeSpeechPart",
    "discardAllVoiceCaches",
];

static FRESHNESS_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());
