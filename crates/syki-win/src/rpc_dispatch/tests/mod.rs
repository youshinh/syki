use super::*;

mod config;
mod files;
mod files_save;
mod llm;
mod policy;
mod pty;
mod search;
mod speech;
mod window;

use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(super) fn temp_env(label: &str) -> (PathBuf, CoreState) {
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

pub(super) fn req(method: &str, params: Value) -> RpcRequest {
    RpcRequest {
        id: "1".to_string(),
        method: method.to_string(),
        params,
    }
}

static FRESHNESS_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());
