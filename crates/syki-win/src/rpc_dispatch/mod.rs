//! Self-registering domain RPC dispatcher for `syki-win`.
//!
//! Domain modules under `rpc_dispatch/domains/*.rs` are auto-discovered at compile time
//! by `crates/syki-win/build.rs` into `$OUT_DIR/rpc_domains.rs`. Adding a new RPC domain
//! requires only creating a new file in `rpc_dispatch/domains/` exporting `ROUTES: &[RpcRoute]`.

use std::collections::HashMap;
use std::sync::OnceLock;

use syki_core::rpc::{RpcRequest, RpcResponse};

mod state;

#[cfg(test)]
pub(crate) use state::format_save_error;
#[allow(unused_imports)]
pub(crate) use state::{classify_storage_error, format_save_error_for_path};
pub use state::{CoreState, EventSender};

/// Worker pool lane for routing inbound WebView2 RPC calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RpcLane {
    /// Interactive editor RPCs that must stay responsive under blocking load.
    Fast,
    /// Single-worker FIFO lane for session delta persistence (`saveSessionDelta`,
    /// `saveSessionDeltaSync`) so overlapping saves execute strictly in order.
    Session,
    /// Persistence and disk-write RPCs (edit ledger, note saves)
    /// isolated from interactive fast RPCs so disk flushes cannot stall UI controls.
    Io,
    /// Interactive search, filter-option, and disk-signature RPCs isolated from
    /// both long-running blocking operations and ultra-fast UI control RPCs.
    Search,
    /// Unbounded modal dialogs, blocking network/subprocess calls, ONNX inference,
    /// semantic index rebuilds, voice transcription, and long print CDP calls.
    Blocking,
}

/// Function pointer type for domain-owned RPC handlers.
pub type RpcHandler = fn(&CoreState, &RpcRequest) -> RpcResponse;

/// Domain-owned RPC route descriptor binding method name, execution lane, and handler.
#[derive(Clone, Copy)]
pub struct RpcRoute {
    pub method: &'static str,
    pub lane: RpcLane,
    pub handler: RpcHandler,
}

impl RpcRoute {
    pub const fn new(method: &'static str, lane: RpcLane, handler: RpcHandler) -> Self {
        Self {
            method,
            lane,
            handler,
        }
    }
}

include!(concat!(env!("OUT_DIR"), "/rpc_domains.rs"));

fn rpc_route_table() -> &'static HashMap<&'static str, RpcRoute> {
    static TABLE: OnceLock<HashMap<&'static str, RpcRoute>> = OnceLock::new();
    TABLE.get_or_init(|| {
        let total: usize = DOMAIN_ROUTE_TABLES.iter().map(|t| t.len()).sum();
        let mut map = HashMap::with_capacity(total);
        for table in DOMAIN_ROUTE_TABLES {
            for &route in *table {
                let prev = map.insert(route.method, route);
                debug_assert!(
                    prev.is_none(),
                    "duplicate RPC route registration for method {:?}",
                    route.method
                );
            }
        }
        map
    })
}

/// Deterministically classifies an RPC method name into its domain-declared [`RpcLane`],
/// defaulting to [`RpcLane::Blocking`] for unknown or future unclassified methods.
pub fn classify_rpc_lane(method: &str) -> RpcLane {
    rpc_route_table()
        .get(method)
        .map(|route| route.lane)
        .unwrap_or(RpcLane::Blocking)
}

impl CoreState {
    pub fn dispatch(&self, req: &RpcRequest) -> RpcResponse {
        if let Some(route) = rpc_route_table().get(req.method.as_str()) {
            return (route.handler)(self, req);
        }
        RpcResponse::err(&req.id, format!("not_implemented_yet: {}", req.method))
    }
}

#[cfg(test)]
mod tests;
