use syki_core::rpc::{RpcRequest, RpcResponse};
use syki_core::rpc_router::dispatch_core_rpc;

use super::{CoreState, RpcLane, RpcRoute};

fn handle_core_rpc(state: &CoreState, req: &RpcRequest) -> RpcResponse {
    dispatch_core_rpc(state, req).unwrap_or_else(|| {
        RpcResponse::err(&req.id, format!("unknown core RPC method: {}", req.method))
    })
}

pub(super) const ROUTES: &[RpcRoute] = &[
    RpcRoute::new("getAppVersion", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("getAppInfo", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("getPlatformCapabilities", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("uiReady", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("trimMemory", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("getConfig", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("saveConfig", RpcLane::Io, handle_core_rpc),
    RpcRoute::new("getSession", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("saveSessionDelta", RpcLane::Session, handle_core_rpc),
    RpcRoute::new("saveSessionDeltaSync", RpcLane::Session, handle_core_rpc),
    RpcRoute::new("getStartupFile", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("openFile", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("openFolder", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("scanFolderFiles", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("readFileByPath", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("checkFilesDiskSig", RpcLane::Search, handle_core_rpc),
    RpcRoute::new("saveFile", RpcLane::Io, handle_core_rpc),
    RpcRoute::new("saveFileChecked", RpcLane::Io, handle_core_rpc),
    RpcRoute::new("saveFileCheckedAsync", RpcLane::Io, handle_core_rpc),
    RpcRoute::new("watchActiveFile", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("unwatchActiveFile", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("getScrapDir", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("searchScraps", RpcLane::Search, handle_core_rpc),
    RpcRoute::new("scrapFilterOptions", RpcLane::Search, handle_core_rpc),
    RpcRoute::new("openExternal", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("openPath", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("revealPath", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("showInFileExplorer", RpcLane::Blocking, handle_core_rpc),
    RpcRoute::new("minimizeWindow", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("toggleMaximize", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("toggleFullscreen", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("closeWindow", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("forceQuit", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("getAvailableSkillsJSON", RpcLane::Fast, handle_core_rpc),
    RpcRoute::new("getSkillInstruction", RpcLane::Fast, handle_core_rpc),
];
