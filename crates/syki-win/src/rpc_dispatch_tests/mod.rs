use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) static FRESHNESS_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

mod core_and_config;
mod files_and_storage;
mod plugins_and_llm;
mod pty;
mod security_and_policy;
mod semantic_search;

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
