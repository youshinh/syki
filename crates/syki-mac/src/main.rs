//! Minimal macOS WKWebView shell for syki.
//!
//! Serves the existing `frontend/` assets over a custom `syki://` protocol and
//! bridges `window.chrome.webview` / `window.backend` RPC messages directly to
//! `syki-core` storage and search APIs. Kept isolated from `syki-win` so
//! Windows builds and CI remain untouched.

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("syki-mac is only supported on macOS.");
}

#[cfg(target_os = "macos")]
mod curl_mac;
#[cfg(target_os = "macos")]
mod dialogs_mac;

#[cfg(any(target_os = "macos", test))]
mod security {
    use std::sync::OnceLock;

    pub(crate) const SYKI_ORIGIN: &str = "syki://localhost";
    pub(crate) use syki_core::webview_csp::SVG_CONTENT_SECURITY_POLICY;

    /// Returns `true` only for URIs within the trusted `syki://localhost` origin.
    pub(crate) fn is_allowed_syki_uri(uri: &str) -> bool {
        let Some(rest) = uri.strip_prefix(SYKI_ORIGIN) else {
            return false;
        };
        rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#')
    }

    pub(crate) fn content_security_policy() -> &'static str {
        static CSP: OnceLock<String> = OnceLock::new();
        CSP.get_or_init(|| syki_core::webview_csp::content_security_policy(SYKI_ORIGIN))
            .as_str()
    }

    pub(crate) fn worker_content_security_policy() -> &'static str {
        static WORKER_CSP: OnceLock<String> = OnceLock::new();
        WORKER_CSP
            .get_or_init(|| syki_core::webview_csp::worker_content_security_policy(SYKI_ORIGIN))
            .as_str()
    }

    pub(crate) fn csp_for_frontend_asset(rel_path: &str, mime: &str) -> Option<&'static str> {
        let route = rel_path
            .split(['?', '#'])
            .next()
            .unwrap_or(rel_path)
            .trim_start_matches('/');
        if route.is_empty() || route == "index.html" {
            Some(content_security_policy())
        } else if mime == "image/svg+xml"
            || route
                .rsplit_once('.')
                .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("svg"))
        {
            Some(SVG_CONTENT_SECURITY_POLICY)
        } else if syki_core::webview_csp::is_worker_csp_script(route, mime) {
            Some(worker_content_security_policy())
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
mod lite_mac;
#[cfg(target_os = "macos")]
mod llm_mac;
#[cfg(target_os = "macos")]
mod pty_mac;
#[cfg(target_os = "macos")]
mod shutdown;
#[cfg(target_os = "macos")]
mod speech_mac;

#[cfg(target_os = "macos")]
mod mac {
    use crate::dialogs_mac;
    use crate::lite_mac;
    use crate::llm_mac;
    use crate::pty_mac;
    use crate::security;
    use crate::shutdown::{
        is_close_ack_value, is_session_rpc_method, CloseDecision, CloseHandshake, SessionLane,
        CLOSE_HANDSHAKE_TIMEOUT_MS, FLUSH_SESSION_CLOSE_JS, SESSION_DRAIN_TIMEOUT_MS,
    };
    use crate::speech_mac;
    use std::borrow::Cow;
    use std::collections::HashSet;
    use std::path::{Component, Path, PathBuf};
    use std::process::Command;
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    use muda::accelerator::{Accelerator, Code, Modifiers};
    use muda::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};

    use serde_json::{json, Value};
    use syki_core::mime::mime_type_for_path;
    use syki_core::notes::save_note_checked;
    use syki_core::rpc::{RpcRequest, RpcResponse, RuntimeEnv};
    use syki_core::rpc_router::{dispatch_core_rpc, param_str, param_u64, PlatformRpcHost};
    use syki_core::storage::{
        ConfigStore, JsonConfigStore, ScrapStore, SessionStore, StorageError,
    };
    use syki_core::APP_VERSION;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
    use tao::window::{Fullscreen, WindowBuilder};
    use wry::http::{header, Response};
    use wry::WebViewBuilder;

    macro_rules! define_mac_rpc_methods {
        ($( $variant:ident => $name:literal ),* $(,)?) => {
            #[derive(Debug, Clone, Copy, PartialEq, Eq)]
            enum MacRpcMethod {
                $( $variant, )*
            }

            impl MacRpcMethod {
                const ALL_NAMES: &'static [&'static str] = &[
                    $( $name, )*
                ];

                fn from_name(name: &str) -> Option<Self> {
                    match name {
                        $( $name => Some(Self::$variant), )*
                        _ => None,
                    }
                }
            }
        };
    }

    // Single source of truth shared between `handle_rpc` and the WebView init script.
    // Deliberately omits silent stubs representing missing macOS features (such as
    // `openQuickCapture`, `updateGlobalShortcut`, and `updateQuickCaptureShortcut`)
    // as well as unimplemented methods so `backend_proxy.js` exposes only supported RPCs.
    define_mac_rpc_methods! {
        GetAppVersion => "getAppVersion",
        GetAppInfo => "getAppInfo",
        GetPlatformCapabilities => "getPlatformCapabilities",
        UiReady => "uiReady",
        TrimMemory => "trimMemory",
        GetConfig => "getConfig",
        SaveConfig => "saveConfig",
        GetSession => "getSession",
        SaveSessionDelta => "saveSessionDelta",
        SaveSessionDeltaSync => "saveSessionDeltaSync",
        GetStartupFile => "getStartupFile",
        OpenFile => "openFile",
        OpenFolder => "openFolder",
        PickFilePath => "pickFilePath",
        ScanFolderFiles => "scanFolderFiles",
        ReadFileByPath => "readFileByPath",
        CheckFilesDiskSig => "checkFilesDiskSig",
        SaveFile => "saveFile",
        SaveFileChecked => "saveFileChecked",
        SaveFileCheckedAsync => "saveFileCheckedAsync",
        SaveFileAs => "saveFileAs",
        CreateNoteInFolder => "createNoteInFolder",
        ExportPlainTextAs => "exportPlainTextAs",
        WatchActiveFile => "watchActiveFile",
        UnwatchActiveFile => "unwatchActiveFile",
        GetScrapDir => "getScrapDir",
        SearchScraps => "searchScraps",
        ScrapFilterOptions => "scrapFilterOptions",
        SemanticStatus => "semanticStatus",
        SemanticUpdate => "semanticUpdate",
        CancelSemanticUpdate => "cancelSemanticUpdate",
        SearchScrapsSemantic => "searchScrapsSemantic",
        OpenExternal => "openExternal",
        OpenPath => "openPath",
        RevealPath => "revealPath",
        ShowInFileExplorer => "showInFileExplorer",
        MinimizeWindow => "minimizeWindow",
        ToggleMaximize => "toggleMaximize",
        ToggleFullscreen => "toggleFullscreen",
        CloseWindow => "closeWindow",
        ForceQuit => "forceQuit",
        MeetingRecordingSupported => "meetingRecordingSupported",
        IsSendToShortcutInstalled => "isSendToShortcutInstalled",
        GetGhostStatus => "getGhostStatus",
        InstallGhostAsync => "installGhostAsync",
        CancelGhostInstall => "cancelGhostInstall",
        RemoveGhost => "removeGhost",
        GetDecisionStatus => "getDecisionStatus",
        InstallDecisionAsync => "installDecisionAsync",
        CancelDecisionInstall => "cancelDecisionInstall",
        RemoveDecision => "removeDecision",
        QueryLlmAsync => "queryLLMAsync",
        CancelLlmRequest => "cancelLLMRequest",
        GetLiteStatus => "getLiteStatus",
        InstallLiteAsync => "installLiteAsync",
        CancelLiteInstall => "cancelLiteInstall",
        RemoveLite => "removeLite",
        EnsureLiteServer => "ensureLiteServer",
        GetPiiModelStatus => "getPiiModelStatus",
        InstallPiiFilterAsync => "installPiiFilterAsync",
        CancelPiiFilterInstall => "cancelPiiFilterInstall",
        RemovePiiFilter => "removePiiFilter",
        GetSpeechStatus => "getSpeechStatus",
        PrefetchSpeechModel => "prefetchSpeechModel",
        InstallSpeechPartAsync => "installSpeechPartAsync",
        CancelSpeechInstall => "cancelSpeechInstall",
        RemoveSpeechPart => "removeSpeechPart",
        ValidateWhisperModelFile => "validateWhisperModelFile",
        TranscribeAudioAsync => "transcribeAudioAsync",
        TranscribeVoiceCache => "transcribeVoiceCache",
        RetryVoiceCacheAsync => "retryVoiceCacheAsync",
        ListVoiceCaches => "listVoiceCaches",
        KeepVoiceCache => "keepVoiceCache",
        DiscardVoiceCache => "discardVoiceCache",
        DiscardAllVoiceCaches => "discardAllVoiceCaches",
        PtyAvailablePresets => "ptyAvailablePresets",
        PtySuggestDirs => "ptySuggestDirs",
        PtyPickFolder => "ptyPickFolder",
        PtyStart => "ptyStart",
        PtyStartWithOptions => "ptyStartWithOptions",
        PtyWrite => "ptyWrite",
        PtyResize => "ptyResize",
        PtyRename => "ptyRename",
        PtyClose => "ptyClose",
        PtySleep => "ptySleep",
        GetAvailableSkillsJson => "getAvailableSkillsJSON",
        GetSkillInstruction => "getSkillInstruction",
        ListPlugins => "listPlugins",
        PtyRecentSessions => "ptyRecentSessions",
        GetPolicyAuditLog => "getPolicyAuditLog",
        ResolveDroppedFilePaths => "resolveDroppedFilePaths",
        AppendEditLedger => "appendEditLedger",
        GetNerveState => "getNerveState",
        SaveNerveState => "saveNerveState",
    }

    const INIT_SCRIPT_BODY: &str = r#"
(function () {
  if (!Object.prototype.hasOwnProperty.call(window, '__sykiSupportedRpcMethods')) {
    Object.defineProperty(window, '__sykiSupportedRpcMethods', {
      value: Object.freeze(__SYKI_SUPPORTED_RPC_METHODS__),
      writable: false,
      configurable: false
    });
  }
  if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
    return;
  }
  const listeners = new Set();
  window.__sykiMacReceive = function (msg) {
    const ev = { data: msg };
    for (const fn of Array.from(listeners)) {
      try { fn(ev); } catch (e) { console.error('[syki-mac] listener error:', e); }
    }
  };
  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: function (msg) {
      try {
        window.ipc.postMessage(typeof msg === 'string' ? msg : JSON.stringify(msg));
      } catch (e) {
        console.error('[syki-mac] postMessage error:', e);
      }
    },
    addEventListener: function (type, fn) {
      if (type === 'message' && typeof fn === 'function') listeners.add(fn);
    },
    removeEventListener: function (type, fn) {
      if (type === 'message') listeners.delete(fn);
    }
  };

  const applyMacUiPolish = function () {
    const lang = String(document.documentElement.lang || '').toLowerCase();
    const isJa = lang.indexOf('en') !== 0;

    const tabReveal = document.querySelector('#tab-ctx-reveal-explorer .menu-label');
    if (tabReveal) {
      const next = isJa ? 'Finder で表示' : 'Reveal in Finder';
      if (tabReveal.textContent !== next) tabReveal.textContent = next;
    }

    const agentReveal = document.querySelector('#agent-ctx-reveal-explorer .menu-label');
    if (agentReveal) {
      const next = isJa ? '作業フォルダを Finder で表示' : 'Reveal Folder in Finder';
      if (agentReveal.textContent !== next) agentReveal.textContent = next;
    }

    for (const id of ['sendto-section', 'sendto-card']) {
      const el = document.getElementById(id);
      if (el && !el.classList.contains('hidden')) {
        el.classList.add('hidden');
      }
    }
  };

  const schedulePolish = function () {
    applyMacUiPolish();
    if (typeof MutationObserver === 'function' && document.documentElement) {
      let pending = false;
      const obs = new MutationObserver(function () {
        if (pending) return;
        pending = true;
        requestAnimationFrame(function () {
          pending = false;
          applyMacUiPolish();
        });
      });
      obs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['lang'],
        childList: true,
        subtree: true
      });
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', schedulePolish, { once: true });
  } else {
    schedulePolish();
  }
})();
"#;

    fn build_init_script() -> String {
        let methods_json =
            serde_json::to_string(MacRpcMethod::ALL_NAMES).expect("serialize mac RPC manifest");
        INIT_SCRIPT_BODY.replace("__SYKI_SUPPORTED_RPC_METHODS__", &methods_json)
    }

    const E2E_INIT_SCRIPT: &str = r#"
(function () {
  const errors = [];
  const metrics = {};
  const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const round2 = (v) => Math.round(v * 100) / 100;
  const tScriptStart = now();

  window.addEventListener('error', (e) => errors.push(String(e.message || e.error || e)));
  window.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + String(e.reason)));

  const waitForBackend = (timeoutMs) => new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (window.backend && typeof window.backend.getAppInfo === 'function') {
        resolve(window.backend);
      } else if (Date.now() - start > timeoutMs) {
        reject(new Error('window.backend did not attach within ' + timeoutMs + 'ms'));
      } else {
        setTimeout(tick, 50);
      }
    };
    tick();
  });

  const assert = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };

  const run = async () => {
    const steps = [];
    const tRunStart = now();
    try {
      let t0 = now();
      const backend = await waitForBackend(10000);
      metrics.backendAttachMs = round2(now() - t0);
      steps.push('backend_attached');

      t0 = now();
      const info = await backend.getAppInfo();
      metrics.getAppInfoMs = round2(now() - t0);
      assert(info && info.os === 'darwin' && info.runtime === 'rust-wkwebview', 'unexpected getAppInfo: ' + JSON.stringify(info));
      steps.push('getAppInfo');

      t0 = now();
      const caps = await backend.getPlatformCapabilities();
      metrics.getPlatformCapabilitiesMs = round2(now() - t0);
      assert(caps && caps.os === 'darwin' && caps.nativeImeSwitch === false, 'unexpected caps: ' + JSON.stringify(caps));
      steps.push('getPlatformCapabilities');

      t0 = now();
      const rawCfg = await backend.getConfig();
      assert(typeof rawCfg === 'string' && JSON.parse(rawCfg).general, 'getConfig must return JSON string');
      await backend.saveConfig(JSON.stringify({ general: { language: 'ja' }, scraps: { scrapDir: info.dataDir + '/scraps' } }));
      const savedCfg = JSON.parse(await backend.getConfig());
      metrics.configRoundtripMs = round2(now() - t0);
      assert(savedCfg.general && savedCfg.general.language === 'ja', 'saveConfig did not persist');
      steps.push('config_roundtrip');

      t0 = now();
      const delta = {
        manifest: {
          version: 2,
          activeTabId: 'e2e-1',
          tabs: [{ id: 'e2e-1', title: 'e2e.md', path: '', isDirty: true, hasBuffer: true, contentRev: 1 }]
        },
        buffers: { 'e2e-1': '# E2E日本語テスト\n本文OK' },
        bufferRevs: { 'e2e-1': 1 },
        removeBuffers: []
      };
      await backend.saveSessionDelta(JSON.stringify(delta));
      const reloaded = JSON.parse(await backend.getSession());
      metrics.sessionRoundtripMs = round2(now() - t0);
      assert(reloaded.tabs && reloaded.tabs[0] && reloaded.tabs[0].content.includes('E2E日本語テスト'), 'session roundtrip failed');
      steps.push('session_roundtrip');

      t0 = now();
      const scrapDir = await backend.getScrapDir();
      const created = await backend.createNoteInFolder(scrapDir, 'e2e_note', '# テスト\nユニーク検索語_xyz987\n');
      assert(created && created.success === true && created.sig, 'createNoteInFolder failed');
      const readBack = await backend.readFileByPath(created.path);
      assert(readBack && readBack.content.includes('ユニーク検索語_xyz987'), 'readFileByPath failed');
      const conflict = await backend.saveFileChecked(created.path, 'stale', 'UTF-8', 'wrong-sig');
      assert(conflict && conflict.conflict === true && conflict.success === false, 'conflict detection failed');
      const updated = await backend.saveFileChecked(created.path, '# 更新済\nユニーク検索語_xyz987\n', 'UTF-8', created.sig);
      assert(updated && updated.success === true && updated.conflict === false, 'saveFileChecked failed');
      const hits = await backend.searchScraps('ユニーク検索語_xyz987', 10, '');
      metrics.fileCrudAndSearchMs = round2(now() - t0);
      assert(Array.isArray(hits) && hits.length >= 1, 'searchScraps did not find created note');
      steps.push('file_crud_and_search');

      t0 = now();
      const editorEl = document.querySelector('textarea, [contenteditable="true"], #editor, .editor-container');
      assert(!!editorEl, 'editor DOM element not found');
      metrics.editorDomCheckMs = round2(now() - t0);
      steps.push('editor_dom_mounted');

      const tabReveal = document.querySelector('#tab-ctx-reveal-explorer .menu-label');
      if (tabReveal) assert(tabReveal.textContent.includes('Finder'), 'tab reveal label should mention Finder, got: ' + tabReveal.textContent);
      const agentReveal = document.querySelector('#agent-ctx-reveal-explorer .menu-label');
      if (agentReveal) assert(agentReveal.textContent.includes('Finder'), 'agent reveal label should mention Finder, got: ' + agentReveal.textContent);
      for (const id of ['sendto-section', 'sendto-card']) {
        const el = document.getElementById(id);
        if (el) assert(el.classList.contains('hidden'), id + ' should be hidden on macOS');
      }
      steps.push('mac_ui_polish');

      metrics.totalRunMs = round2(now() - tRunStart);
      metrics.sinceInitScriptMs = round2(now() - tScriptStart);
      window.ipc.postMessage(JSON.stringify({
        __sykiE2eReport: { ok: true, steps, metrics, consoleErrors: errors }
      }));
    } catch (err) {
      metrics.totalRunMs = round2(now() - tRunStart);
      metrics.sinceInitScriptMs = round2(now() - tScriptStart);
      window.ipc.postMessage(JSON.stringify({
        __sykiE2eReport: { ok: false, error: String(err && err.message ? err.message : err), steps, metrics, consoleErrors: errors }
      }));
    }
  };

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(run, 300);
  } else {
    window.addEventListener('DOMContentLoaded', () => setTimeout(run, 300));
  }
})();
"#;

    enum UserEvent {
        EvalJs(String),
        WindowAction(WindowAction),
        FinalizeClose,
        UpdateMenuLocale(dialogs_mac::UiLocale),
        RunDialog {
            request: dialogs_mac::DialogRequest,
            reply: mpsc::SyncSender<Result<Option<PathBuf>, String>>,
        },
    }

    enum WindowAction {
        Minimize,
        ToggleMaximize,
        ToggleFullscreen,
        Close,
    }

    struct MacCoreState {
        env: RuntimeEnv,
        config: JsonConfigStore,
        session: SessionStore,
        session_lane: SessionLane,
        authorized_note_dirs: Mutex<HashSet<PathBuf>>,
        pty: pty_mac::PtyManager,
        proxy: Option<EventLoopProxy<UserEvent>>,
    }

    impl MacCoreState {
        fn new(env: RuntimeEnv, proxy: Option<EventLoopProxy<UserEvent>>) -> Self {
            #[cfg(unix)]
            {
                use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
                let _ = std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&env.data_dir);
                let _ =
                    std::fs::set_permissions(&env.data_dir, std::fs::Permissions::from_mode(0o700));
            }
            #[cfg(not(unix))]
            {
                let _ = std::fs::create_dir_all(&env.data_dir);
            }
            let config = JsonConfigStore::new(env.data_dir.join("config.json"));
            let session = SessionStore::new(env.data_dir.join("session.json"));
            let state = Self {
                env,
                config,
                session,
                session_lane: SessionLane::new(),
                authorized_note_dirs: Mutex::new(HashSet::new()),
                pty: pty_mac::PtyManager::new(),
                proxy,
            };
            if let Ok(raw_session) = state.session.load_raw() {
                state.record_authorized_note_dirs_from_session_json(&raw_session);
            }
            state
        }

        fn authorize_note_dir(&self, dir: &Path) {
            if dir.as_os_str().is_empty() {
                return;
            }
            if let Ok(canon) = std::fs::canonicalize(dir) {
                if canon.is_dir() {
                    self.authorized_note_dirs
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(canon);
                }
            }
        }

        fn authorize_note_dir_from_file(&self, path: &Path) {
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                self.authorize_note_dir(parent);
            }
        }

        fn record_authorized_note_dirs_from_session_json(&self, raw: &str) {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return;
            }
            let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
                return;
            };
            let Some(tabs) = parsed.get("tabs").and_then(Value::as_array) else {
                return;
            };
            for tab in tabs {
                let Some(raw_path) = tab.get("path").and_then(Value::as_str) else {
                    continue;
                };
                let path_str = raw_path.trim();
                if path_str.is_empty() {
                    continue;
                }
                self.authorize_note_dir_from_file(Path::new(path_str));
            }
        }

        fn authorized_note_roots(&self) -> Vec<PathBuf> {
            let mut roots = Vec::new();
            let base_candidates = [
                self.env.data_dir.clone(),
                ScrapStore::resolve_scrap_dir(&self.config.scrap_dir()),
            ];
            for root in base_candidates {
                if let Ok(canon) = std::fs::canonicalize(&root) {
                    if !roots.contains(&canon) {
                        roots.push(canon);
                    }
                }
            }
            let guard = self
                .authorized_note_dirs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for dir in guard.iter() {
                if !roots.contains(dir) {
                    roots.push(dir.clone());
                }
            }
            roots
        }

        fn send_response(&self, resp: RpcResponse) {
            let Some(proxy) = &self.proxy else {
                return;
            };
            if let Ok(json_str) = serde_json::to_string(&resp) {
                let js = format!("window.__sykiMacReceive && window.__sykiMacReceive({json_str});");
                let _ = proxy.send_event(UserEvent::EvalJs(js));
            }
        }

        fn send_window_action(&self, action: WindowAction) {
            if let Some(proxy) = &self.proxy {
                let _ = proxy.send_event(UserEvent::WindowAction(action));
            }
        }

        fn ui_locale(&self) -> dialogs_mac::UiLocale {
            dialogs_mac::UiLocale::load_from_data_dir(&self.env.data_dir)
        }

        fn run_dialog(
            &self,
            request: dialogs_mac::DialogRequest,
        ) -> Result<Option<PathBuf>, String> {
            let Some(proxy) = &self.proxy else {
                return Err("dialog dispatch failed: event loop proxy unavailable".to_string());
            };
            let (tx, rx) = mpsc::sync_channel(1);
            proxy
                .send_event(UserEvent::RunDialog { request, reply: tx })
                .map_err(|_| "dialog dispatch failed: event loop closed".to_string())?;
            rx.recv()
                .map_err(|_| "dialog dispatch failed: reply channel closed".to_string())?
        }

        fn speech_emit(&self) -> Option<speech_mac::EmitJs> {
            self.proxy.clone().map(|p| {
                Arc::new(move |js: String| {
                    let _ = p.send_event(UserEvent::EvalJs(js));
                }) as speech_mac::EmitJs
            })
        }
    }

    impl PlatformRpcHost for MacCoreState {
        fn config_store(&self) -> &JsonConfigStore {
            &self.config
        }

        fn session_store(&self) -> &SessionStore {
            &self.session
        }

        fn app_info(&self) -> Value {
            json!({
                "version": APP_VERSION,
                "os": "darwin",
                "arch": std::env::consts::ARCH,
                "dataDir": self.env.data_dir.to_string_lossy(),
                "instanceId": self.env.instance_id,
                "runtime": "rust-wkwebview",
            })
        }

        fn platform_capabilities(&self) -> Value {
            json!({
                "os": "darwin",
                "nativeImeSwitch": false,
                "tray": false,
                "globalHotkey": false,
                "aiOcr": false,
            })
        }

        fn save_config(&self, raw: &str) -> Result<(), StorageError> {
            self.config.merge_save_raw(raw)?;
            if let Some(proxy) = &self.proxy {
                let _ = proxy.send_event(UserEvent::UpdateMenuLocale(self.ui_locale()));
            }
            Ok(())
        }

        fn on_session_loaded(&self, raw: &str) {
            self.record_authorized_note_dirs_from_session_json(raw);
        }

        fn on_note_opened(&self, path: &Path) {
            self.authorize_note_dir_from_file(path);
        }

        fn save_note(
            &self,
            id: &str,
            path: &Path,
            content: &str,
            encoding: &str,
            expected_sig: Option<&str>,
            err_prefix: &str,
        ) -> RpcResponse {
            match save_note_checked(path, content, encoding, expected_sig.unwrap_or("")) {
                Ok(val) => {
                    self.authorize_note_dir_from_file(path);
                    RpcResponse::ok(id, val)
                }
                Err(e) => RpcResponse::err(id, format!("{err_prefix}: {e}")),
            }
        }

        fn take_startup_file(&self) -> Option<PathBuf> {
            std::env::args().nth(1).map(PathBuf::from)
        }

        fn pick_open_file(&self) -> Result<Option<PathBuf>, String> {
            self.run_dialog(dialogs_mac::DialogRequest::OpenFile {
                locale: self.ui_locale(),
            })
        }

        fn pick_folder(&self, start_dir: Option<&str>) -> Result<Option<PathBuf>, String> {
            let start_dir =
                start_dir.and_then(|s| dialogs_mac::parse_open_folder_start_dir(&json!([s])));
            let picked = self.run_dialog(dialogs_mac::DialogRequest::OpenFolder {
                locale: self.ui_locale(),
                start_dir,
            })?;
            if let Some(ref dir) = picked {
                self.authorize_note_dir(dir);
            }
            Ok(picked)
        }

        fn allow_empty_scan_dir(&self) -> bool {
            true
        }

        fn open_external(&self, id: &str, url: &str) -> RpcResponse {
            match syki_core::open_target::validate_external_url(url).and_then(|valid| {
                Command::new("/usr/bin/open")
                    .arg("--")
                    .arg(valid)
                    .spawn()
                    .map_err(|e| format!("failed to launch /usr/bin/open: {e}"))?;
                Ok(json!(true))
            }) {
                Ok(val) => RpcResponse::ok(id, val),
                Err(err) => RpcResponse::err(id, err),
            }
        }

        fn open_path(&self, id: &str, path: &str, note_dir: &str) -> RpcResponse {
            match syki_core::open_target::validate_local_open_path(path, note_dir).and_then(
                |target| {
                    Command::new("/usr/bin/open")
                        .arg("--")
                        .arg(&target)
                        .spawn()
                        .map_err(|e| format!("failed to launch /usr/bin/open: {e}"))?;
                    Ok(json!(true))
                },
            ) {
                Ok(val) => RpcResponse::ok(id, val),
                Err(err) => RpcResponse::err(id, err),
            }
        }

        fn reveal_path(&self, id: &str, path: &str, note_dir: &str) -> RpcResponse {
            match syki_core::open_target::validate_reveal_path(path, note_dir).and_then(|target| {
                Command::new("/usr/bin/open")
                    .arg("-R")
                    .arg("--")
                    .arg(target.path())
                    .spawn()
                    .map_err(|e| format!("failed to launch /usr/bin/open: {e}"))?;
                Ok(json!(true))
            }) {
                Ok(val) => RpcResponse::ok(id, val),
                Err(err) => RpcResponse::err(id, err),
            }
        }

        fn minimize_window(&self, id: &str) -> RpcResponse {
            self.send_window_action(WindowAction::Minimize);
            RpcResponse::ok(id, json!(true))
        }

        fn toggle_maximize(&self, id: &str) -> RpcResponse {
            self.send_window_action(WindowAction::ToggleMaximize);
            RpcResponse::ok(id, json!(true))
        }

        fn toggle_fullscreen(&self, id: &str) -> RpcResponse {
            self.send_window_action(WindowAction::ToggleFullscreen);
            RpcResponse::ok(id, json!(true))
        }

        fn close_window(&self, id: &str) -> RpcResponse {
            self.send_window_action(WindowAction::Close);
            RpcResponse::ok(id, json!(true))
        }

        fn force_quit(&self, id: &str) -> RpcResponse {
            self.send_window_action(WindowAction::Close);
            RpcResponse::ok(id, json!(true))
        }

        fn format_coded_error(&self, id: &str, code: &str, message: String) -> RpcResponse {
            RpcResponse::err_coded(id, code, message)
        }
    }

    fn resolve_mac_runtime_env() -> RuntimeEnv {
        if let Ok(custom) = std::env::var("SYKI_DATA_DIR") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return RuntimeEnv::from_env();
            }
        }
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        let data_dir = PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("syki-sok");
        let instance_id = std::env::var("SYKI_INSTANCE_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "syki-sok-main".to_string());
        RuntimeEnv {
            data_dir,
            instance_id,
        }
    }

    fn find_frontend_dir() -> PathBuf {
        let mut candidates = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("frontend"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("frontend"));
                candidates.push(dir.join("../Resources/frontend"));
                candidates.push(dir.join("../../../frontend"));
            }
        }
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../frontend"));

        for c in candidates {
            if c.join("index.html").is_file() {
                return c.canonicalize().unwrap_or(c);
            }
        }
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../frontend")
    }

    fn text_response(status: u16, body: &'static [u8]) -> Response<Cow<'static, [u8]>> {
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Cow::Borrowed(body))
            .unwrap()
    }

    fn resolve_confined_asset_path(
        frontend_root: &Path,
        uri_path: &str,
    ) -> Result<(PathBuf, PathBuf), u16> {
        let trimmed = uri_path.trim_start_matches('/');
        let rel = if trimmed.is_empty() {
            "index.html"
        } else {
            trimmed
        };
        if rel.contains('\0') {
            return Err(403);
        }

        let mut clean = PathBuf::new();
        for comp in Path::new(rel).components() {
            match comp {
                Component::Normal(part) => clean.push(part),
                Component::CurDir => {}
                _ => return Err(403),
            }
        }

        let frontend_root_canon = std::fs::canonicalize(frontend_root).map_err(|_| 404u16)?;
        let target = frontend_root_canon.join(&clean);
        let target_canon = std::fs::canonicalize(&target).map_err(|_| 404u16)?;
        if !target_canon.starts_with(&frontend_root_canon) {
            return Err(403);
        }
        let meta = std::fs::metadata(&target_canon).map_err(|_| 404u16)?;
        if !meta.is_file() {
            return Err(403);
        }
        Ok((clean, target_canon))
    }

    fn serve_frontend_asset(frontend_root: &Path, uri_path: &str) -> Response<Cow<'static, [u8]>> {
        let (clean, target_canon) = match resolve_confined_asset_path(frontend_root, uri_path) {
            Ok(resolved) => resolved,
            Err(403) => return text_response(403, b"Forbidden"),
            Err(_) => return text_response(404, b"Not Found"),
        };

        match std::fs::read(&target_canon) {
            Ok(bytes) => {
                let mime = mime_type_for_path(&target_canon);
                let mut builder = Response::builder()
                    .status(200)
                    .header(header::CONTENT_TYPE, mime)
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
                if let Some(csp) = security::csp_for_frontend_asset(&clean.to_string_lossy(), mime)
                {
                    builder = builder.header(header::CONTENT_SECURITY_POLICY, csp);
                }
                builder.body(Cow::Owned(bytes)).unwrap()
            }
            Err(_) => text_response(404, b"Not Found"),
        }
    }

    fn is_single_normal_filename(name: &str) -> bool {
        if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains('\0') {
            return false;
        }
        let mut comps = Path::new(name).components();
        matches!(comps.next(), Some(Component::Normal(_))) && comps.next().is_none()
    }

    fn resolve_confined_note_path(folder: &str, name: &str) -> Result<PathBuf, String> {
        let folder_trimmed = folder.trim();
        if folder_trimmed.is_empty() || folder.contains('\0') {
            return Err("invalid folder path".to_string());
        }
        let folder_path = Path::new(folder_trimmed);
        match std::fs::metadata(folder_path) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err(format!(
                        "folder is not a directory: {}",
                        folder_path.display()
                    ));
                }
            }
            Err(_) => {
                if std::fs::symlink_metadata(folder_path).is_ok() {
                    return Err(format!(
                        "folder is not a directory: {}",
                        folder_path.display()
                    ));
                }
                std::fs::create_dir_all(folder_path)
                    .map_err(|e| format!("failed to create folder: {e}"))?;
            }
        }
        let canon_folder =
            std::fs::canonicalize(folder_path).map_err(|e| format!("invalid folder: {e}"))?;
        if !canon_folder.is_dir() {
            return Err(format!(
                "folder is not a directory: {}",
                canon_folder.display()
            ));
        }

        let file_name = if name.trim().is_empty() {
            if name.contains('\0') {
                return Err("invalid note name".to_string());
            }
            format!("{}.md", chrono::Local::now().format("%Y-%m-%d_%H%M%S"))
        } else {
            let trimmed_name = name.trim();
            if !is_single_normal_filename(trimmed_name) {
                return Err(format!("invalid note name: {name}"));
            }
            let resolved = if trimmed_name.ends_with(".md") || trimmed_name.ends_with(".txt") {
                trimmed_name.to_string()
            } else {
                format!("{trimmed_name}.md")
            };
            if !is_single_normal_filename(&resolved) {
                return Err(format!("invalid note name: {name}"));
            }
            resolved
        };

        let target = canon_folder.join(&file_name);
        if target.parent() != Some(canon_folder.as_path()) {
            return Err("invalid target note path".to_string());
        }
        match std::fs::symlink_metadata(&target) {
            Ok(meta) if meta.file_type().is_symlink() => Err(format!(
                "refusing to write through symlink: {}",
                target.display()
            )),
            Ok(_) => Err(format!("file already exists: {}", target.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(target),
            Err(e) => Err(format!("failed to inspect target path: {e}")),
        }
    }

    enum DispatchOutcome {
        Standard(Result<Value, String>),
        Raw(RpcResponse),
    }

    fn dispatch_mac_specific_rpc(
        state: &MacCoreState,
        id: &str,
        method: MacRpcMethod,
        params: &Value,
    ) -> DispatchOutcome {
        let res: Result<Value, String> = match method {
            MacRpcMethod::PickFilePath => {
                let prompt = param_str(params, 0, "prompt").unwrap_or_default();
                let prompt = if prompt.trim().is_empty() {
                    None
                } else {
                    Some(prompt)
                };
                let outcome = state.run_dialog(dialogs_mac::DialogRequest::PickFilePath {
                    locale: state.ui_locale(),
                    prompt,
                });
                return DispatchOutcome::Raw(dialogs_mac::map_dialog_result(id, outcome, |path| {
                    Ok(Value::String(path.to_string_lossy().into_owned()))
                }));
            }
            MacRpcMethod::SaveFileAs => {
                let parsed = dialogs_mac::parse_save_file_as_params(params);
                let outcome = state.run_dialog(dialogs_mac::DialogRequest::SaveFileAs {
                    locale: state.ui_locale(),
                    suggested_path: parsed.suggested_path,
                });
                return DispatchOutcome::Raw(dialogs_mac::map_dialog_result(id, outcome, |path| {
                    let saved = save_note_checked(&path, &parsed.content, &parsed.encoding, "")
                        .map_err(|e| e.to_string())?;
                    state.authorize_note_dir_from_file(&path);
                    Ok(saved)
                }));
            }
            MacRpcMethod::CreateNoteInFolder => {
                let folder = param_str(params, 0, "folder").unwrap_or_default();
                let name = param_str(params, 1, "name").unwrap_or_default();
                let content = param_str(params, 2, "content").unwrap_or_default();
                match resolve_confined_note_path(&folder, &name) {
                    Ok(target) => save_note_checked(&target, &content, "UTF-8", "")
                        .inspect(|_| {
                            state.authorize_note_dir_from_file(&target);
                        })
                        .map_err(|e| e.to_string()),
                    Err(err) => Err(err),
                }
            }
            MacRpcMethod::ExportPlainTextAs => {
                let parsed = dialogs_mac::parse_export_plain_text_params(params);
                let outcome = state.run_dialog(dialogs_mac::DialogRequest::ExportPlainTextAs {
                    locale: state.ui_locale(),
                    suggested_path: parsed.suggested_path,
                });
                return DispatchOutcome::Raw(dialogs_mac::map_dialog_result(id, outcome, |path| {
                    let plain_text = syki_core::plain_text::strip_markdown(&parsed.content);
                    save_note_checked(&path, &plain_text, &parsed.encoding, "")
                        .map_err(|e| e.to_string())
                }));
            }

            MacRpcMethod::SemanticStatus => Ok(json!({
                "available": false,
                "ready": false,
                "indexing": false,
                "files": 0,
                "chunks": 0,
            })),
            MacRpcMethod::SemanticUpdate | MacRpcMethod::CancelSemanticUpdate => Ok(json!(false)),
            MacRpcMethod::SearchScrapsSemantic => Ok(json!([])),

            MacRpcMethod::MeetingRecordingSupported => Ok(json!(false)),
            MacRpcMethod::IsSendToShortcutInstalled => Ok(json!(false)),
            MacRpcMethod::GetGhostStatus => Ok(lite_mac::get_ghost_status(&state.env.data_dir)),
            MacRpcMethod::InstallGhostAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                lite_mac::install_ghost_async(
                    state.env.data_dir.clone(),
                    req_id,
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::CancelGhostInstall => {
                lite_mac::cancel_ghost_install();
                Ok(json!(true))
            }
            MacRpcMethod::RemoveGhost => {
                lite_mac::remove_ghost(&state.env.data_dir).map(|_| json!(true))
            }
            MacRpcMethod::GetPiiModelStatus => {
                Ok(lite_mac::get_pii_model_status(&state.env.data_dir))
            }
            MacRpcMethod::InstallPiiFilterAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                lite_mac::install_pii_filter_async(
                    state.env.data_dir.clone(),
                    req_id,
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::CancelPiiFilterInstall => {
                lite_mac::cancel_pii_filter_install();
                Ok(json!(true))
            }
            MacRpcMethod::RemovePiiFilter => {
                lite_mac::remove_pii_filter(&state.env.data_dir).map(|_| json!(true))
            }
            MacRpcMethod::GetDecisionStatus => {
                Ok(lite_mac::get_decision_status(&state.env.data_dir))
            }
            MacRpcMethod::InstallDecisionAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                lite_mac::install_decision_async(
                    state.env.data_dir.clone(),
                    req_id,
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::CancelDecisionInstall => {
                lite_mac::cancel_decision_install();
                Ok(json!(true))
            }
            MacRpcMethod::RemoveDecision => {
                lite_mac::remove_decision(&state.env.data_dir).map(|_| json!(true))
            }
            MacRpcMethod::QueryLlmAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                let prompt = param_str(params, 1, "prompt").unwrap_or_default();
                let cfg_json = param_str(params, 2, "cfgJson")
                    .or_else(|| param_str(params, 2, "config"))
                    .unwrap_or_else(|| "{}".to_string());
                llm_mac::query_llm_async(
                    req_id,
                    prompt,
                    cfg_json,
                    state.env.data_dir.clone(),
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::CancelLlmRequest => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                Ok(json!(llm_mac::cancel_llm_request(&req_id)))
            }
            MacRpcMethod::GetLiteStatus => Ok(lite_mac::get_lite_status(&state.env.data_dir)),
            MacRpcMethod::InstallLiteAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                let model = param_str(params, 1, "model")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "syki-lite-v8.2".to_string());
                let hf_token = param_str(params, 2, "hfToken").unwrap_or_default();
                lite_mac::install_lite_async(
                    state.env.data_dir.clone(),
                    model,
                    hf_token,
                    req_id,
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::CancelLiteInstall => {
                lite_mac::cancel_lite_install();
                Ok(json!(true))
            }
            MacRpcMethod::RemoveLite => {
                lite_mac::remove_lite(&state.env.data_dir).map(|_| json!(true))
            }
            MacRpcMethod::EnsureLiteServer => {
                let model = param_str(params, 0, "model")
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "syki-lite-v8.2".to_string());
                lite_mac::ensure_lite_server(&model, &state.env.data_dir).map(|url| json!(url))
            }

            MacRpcMethod::GetSpeechStatus => {
                let raw_cfg = param_str(params, 0, "voiceCfg").unwrap_or_default();
                let voice_cfg = if raw_cfg.is_empty() { "{}" } else { &raw_cfg };
                Ok(speech_mac::get_speech_status(
                    &state.env.data_dir,
                    voice_cfg,
                ))
            }
            MacRpcMethod::PrefetchSpeechModel => {
                speech_mac::prefetch_model_async(state.env.data_dir.clone());
                Ok(json!(true))
            }
            MacRpcMethod::InstallSpeechPartAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                let part = {
                    let p = param_str(params, 1, "part").unwrap_or_default();
                    if p.is_empty() {
                        "model".to_string()
                    } else {
                        p
                    }
                };
                let voice_cfg = {
                    let c = param_str(params, 2, "voiceCfg").unwrap_or_default();
                    if c.is_empty() {
                        "{}".to_string()
                    } else {
                        c
                    }
                };
                speech_mac::install_speech_part_async(
                    state.env.data_dir.clone(),
                    req_id,
                    part,
                    voice_cfg,
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::CancelSpeechInstall => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                let req_opt = if req_id.is_empty() {
                    None
                } else {
                    Some(req_id.as_str())
                };
                speech_mac::cancel_speech_install(req_opt);
                Ok(json!(true))
            }
            MacRpcMethod::RemoveSpeechPart => {
                let part = param_str(params, 0, "part").unwrap_or_default();
                let voice_cfg = {
                    let c = param_str(params, 1, "voiceCfg").unwrap_or_default();
                    if c.is_empty() {
                        "{}".to_string()
                    } else {
                        c
                    }
                };
                speech_mac::remove_speech_part(&state.env.data_dir, &part, &voice_cfg)
                    .map(|_| json!(""))
            }
            MacRpcMethod::ValidateWhisperModelFile => {
                let path = param_str(params, 0, "path").unwrap_or_default();
                speech_mac::validate_whisper_model_file(Path::new(path.trim()))
            }
            MacRpcMethod::TranscribeAudioAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                let audio_b64 = param_str(params, 1, "audioBase64").unwrap_or_default();
                let mime = {
                    let m = param_str(params, 2, "mime").unwrap_or_default();
                    if m.is_empty() {
                        "audio/webm".to_string()
                    } else {
                        m
                    }
                };
                let voice_cfg = {
                    let c = param_str(params, 3, "voiceCfg").unwrap_or_default();
                    if c.is_empty() {
                        "{}".to_string()
                    } else {
                        c
                    }
                };
                speech_mac::transcribe_audio_async(
                    state.env.data_dir.clone(),
                    req_id,
                    audio_b64,
                    mime,
                    voice_cfg,
                    state.speech_emit(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::TranscribeVoiceCache => {
                let cache_path = param_str(params, 0, "cachePath").unwrap_or_default();
                let voice_cfg = {
                    let c = param_str(params, 1, "voiceCfg").unwrap_or_default();
                    if c.is_empty() {
                        "{}".to_string()
                    } else {
                        c
                    }
                };
                speech_mac::transcribe_cached_file_outcome_json(
                    &state.env.data_dir,
                    Path::new(cache_path.trim()),
                    &voice_cfg,
                )
            }
            MacRpcMethod::RetryVoiceCacheAsync => {
                let req_id = param_str(params, 0, "reqId").unwrap_or_default();
                let cache_path = param_str(params, 1, "cachePath").unwrap_or_default();
                let voice_cfg = {
                    let c = param_str(params, 2, "voiceCfg").unwrap_or_default();
                    if c.is_empty() {
                        "{}".to_string()
                    } else {
                        c
                    }
                };
                let p = Path::new(cache_path.trim());
                if let Err(e) =
                    speech_mac::resolve_confined_voice_cache_path(&state.env.data_dir, p)
                {
                    Err(e)
                } else {
                    let data_dir = state.env.data_dir.clone();
                    let emit = state.speech_emit();
                    std::thread::spawn(move || {
                        let (text, error, refine_err, refine_applied) =
                            match speech_mac::transcribe_cached_file_with_config(
                                &data_dir,
                                Path::new(cache_path.trim()),
                                &voice_cfg,
                                true,
                            ) {
                                Ok(t) => {
                                    let refined = speech_mac::apply_cloud_refinement_json(
                                        &data_dir, &voice_cfg, t,
                                    );
                                    (
                                        refined.text,
                                        String::new(),
                                        refined.refine_err,
                                        refined.refine_applied,
                                    )
                                }
                                Err(e) => (String::new(), e, String::new(), false),
                            };
                        if let Some(send) = emit {
                            let payload = json!({
                                "topic": "voice:result",
                                "payload": speech_mac::build_voice_result_payload(
                                    &req_id,
                                    &text,
                                    &error,
                                    &cache_path,
                                    &refine_err,
                                    refine_applied,
                                )
                            });
                            if let Ok(js_payload) = serde_json::to_string(&payload) {
                                send(format!("window.__sykiMacReceive && window.__sykiMacReceive({js_payload});"));
                            }
                        }
                    });
                    Ok(json!(true))
                }
            }
            MacRpcMethod::ListVoiceCaches => {
                let list = speech_mac::list_voice_caches(&state.env.data_dir);
                serde_json::to_value(list).map_err(|e| e.to_string())
            }
            MacRpcMethod::KeepVoiceCache => {
                let cache_path = param_str(params, 0, "cachePath").unwrap_or_default();
                let note_dir = param_str(params, 1, "noteDir").unwrap_or_default();
                let note_dir_trimmed = note_dir.trim();
                let note_dir_opt =
                    (!note_dir_trimmed.is_empty()).then(|| Path::new(note_dir_trimmed));
                let allowed_roots = state.authorized_note_roots();
                speech_mac::keep_voice_cache_to_note_dir(
                    &state.env.data_dir,
                    Path::new(cache_path.trim()),
                    note_dir_opt,
                    &allowed_roots,
                )
                .and_then(|res| serde_json::to_value(res).map_err(|e| e.to_string()))
            }
            MacRpcMethod::DiscardVoiceCache => {
                let cache_path = param_str(params, 0, "cachePath").unwrap_or_default();
                speech_mac::discard_voice_cache(&state.env.data_dir, Path::new(cache_path.trim()))
                    .map(|_| json!(true))
            }
            MacRpcMethod::DiscardAllVoiceCaches => {
                speech_mac::discard_all_voice_caches(&state.env.data_dir).map(|_| json!(true))
            }
            MacRpcMethod::PtyAvailablePresets => {
                Ok(json!(pty_mac::PtyManager::available_presets_json()))
            }
            MacRpcMethod::PtySuggestDirs => Ok(json!(pty_mac::PtyManager::suggest_dirs_json(
                &param_str(params, 0, "prefix").unwrap_or_default()
            ))),
            MacRpcMethod::PtyPickFolder => {
                let outcome = state.run_dialog(dialogs_mac::DialogRequest::PtyPickFolder {
                    locale: state.ui_locale(),
                });
                return DispatchOutcome::Raw(dialogs_mac::map_dialog_result(id, outcome, |path| {
                    Ok(Value::String(path.to_string_lossy().into_owned()))
                }));
            }
            MacRpcMethod::PtyStart => {
                let preset = param_str(params, 0, "preset").unwrap_or_default();
                let dir = param_str(params, 1, "dir").unwrap_or_default();
                let cols = param_u64(params, 2, "cols").unwrap_or(80) as u16;
                let rows = param_u64(params, 3, "rows").unwrap_or(24) as u16;
                let proxy = state.proxy.clone();
                state
                    .pty
                    .start("", &preset, &dir, "", "", cols, rows, move |js| {
                        if let Some(p) = &proxy {
                            let _ = p.send_event(UserEvent::EvalJs(js));
                        }
                    })
            }
            MacRpcMethod::PtyStartWithOptions => {
                let explicit_id = param_str(params, 0, "id").unwrap_or_default();
                let preset = param_str(params, 1, "preset").unwrap_or_default();
                let dir = param_str(params, 2, "dir").unwrap_or_default();
                let label = param_str(params, 3, "label").unwrap_or_default();
                let cli_session_id = param_str(params, 4, "cliSessionId").unwrap_or_default();
                let cols = param_u64(params, 6, "cols").unwrap_or(80) as u16;
                let rows = param_u64(params, 7, "rows").unwrap_or(24) as u16;
                let proxy = state.proxy.clone();
                state.pty.start(
                    &explicit_id,
                    &preset,
                    &dir,
                    &label,
                    &cli_session_id,
                    cols,
                    rows,
                    move |js| {
                        if let Some(p) = &proxy {
                            let _ = p.send_event(UserEvent::EvalJs(js));
                        }
                    },
                )
            }
            MacRpcMethod::PtyWrite => {
                let id = param_str(params, 0, "id").unwrap_or_default();
                let b64 = param_str(params, 1, "data").unwrap_or_default();
                state.pty.write_b64(&id, &b64).map(|_| json!(true))
            }
            MacRpcMethod::PtyResize => {
                let id = param_str(params, 0, "id").unwrap_or_default();
                let cols = param_u64(params, 1, "cols").unwrap_or(80) as u16;
                let rows = param_u64(params, 2, "rows").unwrap_or(24) as u16;
                state.pty.resize(&id, cols, rows).map(|_| json!(true))
            }
            MacRpcMethod::PtyRename => {
                state.pty.rename(
                    &param_str(params, 0, "id").unwrap_or_default(),
                    &param_str(params, 1, "label").unwrap_or_default(),
                );
                Ok(json!(true))
            }
            MacRpcMethod::PtyClose | MacRpcMethod::PtySleep => {
                state
                    .pty
                    .close(&param_str(params, 0, "id").unwrap_or_default());
                Ok(json!(true))
            }
            MacRpcMethod::ListPlugins
            | MacRpcMethod::PtyRecentSessions
            | MacRpcMethod::GetPolicyAuditLog => Ok(json!([])),
            MacRpcMethod::ResolveDroppedFilePaths => Ok(json!([])),
            MacRpcMethod::AppendEditLedger => Ok(json!(true)),
            MacRpcMethod::GetNerveState => Ok(json!("")),
            MacRpcMethod::SaveNerveState => Ok(json!(true)),
            other => Err(format!("not implemented on macOS yet: {other:?}")),
        };
        DispatchOutcome::Standard(res)
    }

    fn handle_rpc(state: &MacCoreState, req: RpcRequest) -> RpcResponse {
        if let Some(method) = MacRpcMethod::from_name(req.method.as_str()) {
            if let Some(resp) = dispatch_core_rpc(state, &req) {
                return resp;
            }
            return match dispatch_mac_specific_rpc(state, &req.id, method, &req.params) {
                DispatchOutcome::Standard(Ok(val)) => RpcResponse::ok(req.id, val),
                DispatchOutcome::Standard(Err(err)) => RpcResponse::err(req.id, err),
                DispatchOutcome::Raw(resp) => resp,
            };
        }

        let res: Result<Value, String> = match req.method.as_str() {
            // Legacy silent stubs for Windows-specific / heavy features.
            // Intentionally excluded from `MacRpcMethod::ALL_NAMES` so `backend_proxy.js`
            // does not expose them on `window.backend`.
            "openQuickCapture"
            | "updateGlobalShortcut"
            | "updateQuickCaptureShortcut"
            | "setIMEMode"
            | "cancelCommandFilter"
            | "cancelGhostInstall"
            | "cancelPiiFilterInstall"
            | "printPreviewClose"
            | "abortMeetingRecording"
            | "saveQcThemeCache" => Ok(json!(true)),
            other => Err(format!("not implemented on macOS yet: {other}")),
        };

        match res {
            Ok(val) => RpcResponse::ok(req.id, val),
            Err(err) => RpcResponse::err(req.id, err),
        }
    }

    fn current_rss_kb() -> Option<u64> {
        let pid = std::process::id().to_string();
        let out = Command::new("ps")
            .args(["-o", "rss=", "-p", &pid])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<u64>()
            .ok()
    }

    fn finalize_shutdown(state: &MacCoreState, control_flow: &mut ControlFlow) {
        let _ = state
            .session_lane
            .drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS));
        state.pty.close_all();
        lite_mac::stop_all_sidecars();
        *control_flow = ControlFlow::Exit;
    }

    fn begin_graceful_close(
        handshake: &CloseHandshake,
        webview: &wry::WebView,
        state: &MacCoreState,
        control_flow: &mut ControlFlow,
    ) {
        match handshake.begin(true) {
            CloseDecision::AlreadyClosing => {}
            CloseDecision::CompleteNow => finalize_shutdown(state, control_flow),
            CloseDecision::StartFlush => {
                if webview.evaluate_script(FLUSH_SESSION_CLOSE_JS).is_err() {
                    if handshake.complete() {
                        finalize_shutdown(state, control_flow);
                    }
                    return;
                }
                if let Some(proxy) = state.proxy.clone() {
                    let timeout = handshake.timeout();
                    std::thread::spawn(move || {
                        std::thread::sleep(timeout);
                        let _ = proxy.send_event(UserEvent::FinalizeClose);
                    });
                } else if handshake.complete() {
                    finalize_shutdown(state, control_flow);
                }
            }
        }
    }

    struct MacMenuBar {
        _menu: Menu,
        quit_item: MenuItem,
        edit_menu: Submenu,
    }

    impl MacMenuBar {
        fn apply_locale(&self, locale: dialogs_mac::UiLocale) {
            let labels = dialogs_mac::macos_menu_labels(locale);
            self.quit_item.set_text(labels.quit);
            self.edit_menu.set_text(labels.edit_menu);
        }
    }

    fn init_macos_menu_bar(locale: dialogs_mac::UiLocale) -> Result<MacMenuBar, muda::Error> {
        let labels = dialogs_mac::macos_menu_labels(locale);
        let quit_item = MenuItem::with_id(
            dialogs_mac::MENU_ID_QUIT,
            labels.quit,
            true,
            Some(Accelerator::new(Modifiers::META, Code::KeyQ)),
        );
        let app_menu = Submenu::with_items(
            "syki",
            true,
            &[
                &PredefinedMenuItem::about(None, None),
                &PredefinedMenuItem::separator(),
                &PredefinedMenuItem::hide(None),
                &PredefinedMenuItem::hide_others(None),
                &PredefinedMenuItem::show_all(None),
                &PredefinedMenuItem::separator(),
                &quit_item,
            ],
        )?;

        let edit_menu = Submenu::with_items(
            labels.edit_menu,
            true,
            &[
                &PredefinedMenuItem::undo(None),
                &PredefinedMenuItem::redo(None),
                &PredefinedMenuItem::separator(),
                &PredefinedMenuItem::cut(None),
                &PredefinedMenuItem::copy(None),
                &PredefinedMenuItem::paste(None),
                &PredefinedMenuItem::select_all(None),
            ],
        )?;

        let menu_bar = Menu::new();
        menu_bar.append_items(&[&app_menu, &edit_menu])?;
        menu_bar.init_for_nsapp();
        Ok(MacMenuBar {
            _menu: menu_bar,
            quit_item,
            edit_menu,
        })
    }

    pub fn run() {
        let start_instant = std::time::Instant::now();
        let e2e_mode = std::env::var("SYKI_E2E_TEST").as_deref() == Ok("1");
        let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
        let proxy = event_loop.create_proxy();

        let window = WindowBuilder::new()
            .with_title(if e2e_mode { "syki (E2E)" } else { "syki" })
            .with_inner_size(tao::dpi::LogicalSize::new(1280.0, 820.0))
            .build(&event_loop)
            .expect("failed to create macOS window");

        let env = resolve_mac_runtime_env();
        let initial_locale = dialogs_mac::UiLocale::load_from_data_dir(&env.data_dir);
        let menu_bar = match init_macos_menu_bar(initial_locale) {
            Ok(menu) => Some(menu),
            Err(err) => {
                eprintln!("[syki-mac] failed to initialize macOS menu bar: {err}");
                None
            }
        };
        let menu_proxy = proxy.clone();
        MenuEvent::set_event_handler(Some(Arc::new(move |event: MenuEvent| {
            if event.id() == dialogs_mac::MENU_ID_QUIT {
                let _ = menu_proxy.send_event(UserEvent::WindowAction(WindowAction::Close));
            }
        })));

        let frontend_dir = find_frontend_dir();
        eprintln!(
            "[syki-mac] v{} starting (dataDir={}, frontend={}, e2e={})",
            APP_VERSION,
            env.data_dir.display(),
            frontend_dir.display(),
            e2e_mode
        );

        let state = Arc::new(MacCoreState::new(env, Some(proxy)));
        let state_for_ipc = Arc::clone(&state);
        let frontend_for_proto = frontend_dir.clone();
        let e2e_exit_code = Arc::new(Mutex::new(None::<i32>));
        let e2e_exit_for_ipc = Arc::clone(&e2e_exit_code);
        let proxy_for_ipc = state.proxy.clone();
        let close_handshake = Arc::new(CloseHandshake::new(CLOSE_HANDSHAKE_TIMEOUT_MS));
        let close_handshake_for_ipc = Arc::clone(&close_handshake);

        let init_script = build_init_script();
        let mut builder = WebViewBuilder::new()
            .with_custom_protocol("syki".to_string(), move |_webview_id, request| {
                serve_frontend_asset(&frontend_for_proto, request.uri().path())
            })
            .with_navigation_handler(|url| security::is_allowed_syki_uri(&url))
            .with_new_window_req_handler(|_| false)
            .with_initialization_script(&init_script);

        if e2e_mode {
            builder = builder.with_initialization_script(E2E_INIT_SCRIPT);
        }

        let webview = builder
            .with_ipc_handler(move |request| {
                if !security::is_allowed_syki_uri(&request.uri().to_string()) {
                    return;
                }
                let body = request.body();
                let Ok(val) = serde_json::from_str::<Value>(body) else {
                    return;
                };
                if let Some(report) = val.get("__sykiE2eReport") {
                    let mut enriched = report.clone();
                    if let Some(obj) = enriched.as_object_mut() {
                        let wall_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
                        obj.insert(
                            "wallStartupToReportMs".to_string(),
                            json!((wall_ms * 100.0).round() / 100.0),
                        );
                        if let Some(rss_kb) = current_rss_kb() {
                            obj.insert("rssKb".to_string(), json!(rss_kb));
                            obj.insert(
                                "rssMb".to_string(),
                                json!(((rss_kb as f64 / 1024.0) * 10.0).round() / 10.0),
                            );
                        }
                    }
                    println!(
                        "SYKI_E2E_REPORT={}",
                        serde_json::to_string(&enriched).unwrap_or_default()
                    );
                    let ok = enriched.get("ok").and_then(Value::as_bool).unwrap_or(false);
                    if let Ok(mut code) = e2e_exit_for_ipc.lock() {
                        *code = Some(if ok { 0 } else { 1 });
                    }
                    if let Some(p) = &proxy_for_ipc {
                        let _ = p.send_event(UserEvent::WindowAction(WindowAction::Close));
                    }
                    return;
                }
                if val.get("__host_close_ack").is_some() {
                    if is_close_ack_value(&val) && close_handshake_for_ipc.is_closing() {
                        if let Some(p) = &proxy_for_ipc {
                            let _ = p.send_event(UserEvent::FinalizeClose);
                        }
                    }
                    return;
                }
                let Ok(rpc_req) = serde_json::from_value::<RpcRequest>(val) else {
                    return;
                };
                let state = Arc::clone(&state_for_ipc);
                if is_session_rpc_method(&rpc_req.method) {
                    let _ = state_for_ipc.session_lane.enqueue(move || {
                        let resp = handle_rpc(&state, rpc_req);
                        state.send_response(resp);
                    });
                } else {
                    std::thread::spawn(move || {
                        let resp = handle_rpc(&state, rpc_req);
                        state.send_response(resp);
                    });
                }
            })
            .with_devtools(cfg!(debug_assertions))
            .with_url("syki://localhost/index.html")
            .build(&window)
            .expect("failed to create WKWebView");

        let _keep_alive = Mutex::new(());

        let e2e_exit_for_loop = Arc::clone(&e2e_exit_code);
        event_loop.run(move |event, _, control_flow| {
            let _keep_menu_bar = &menu_bar;
            *control_flow = ControlFlow::Wait;
            match event {
                Event::UserEvent(UserEvent::EvalJs(js)) => {
                    let _ = webview.evaluate_script(&js);
                }
                Event::UserEvent(UserEvent::FinalizeClose) => {
                    if close_handshake.complete() {
                        finalize_shutdown(&state, control_flow);
                    }
                }
                Event::UserEvent(UserEvent::UpdateMenuLocale(locale)) => {
                    if let Some(menu) = &menu_bar {
                        menu.apply_locale(locale);
                    }
                }
                Event::UserEvent(UserEvent::RunDialog { request, reply }) => {
                    let result = dialogs_mac::run_dialog(&window, request);
                    let _ = reply.send(result);
                }
                Event::UserEvent(UserEvent::WindowAction(action)) => match action {
                    WindowAction::Minimize => window.set_minimized(true),
                    WindowAction::ToggleMaximize => window.set_maximized(!window.is_maximized()),
                    WindowAction::ToggleFullscreen => {
                        if window.fullscreen().is_some() {
                            window.set_fullscreen(None);
                        } else {
                            window.set_fullscreen(Some(Fullscreen::Borderless(None)));
                        }
                    }
                    WindowAction::Close => {
                        if let Ok(code) = e2e_exit_for_loop.lock() {
                            if let Some(exit_code) = *code {
                                std::process::exit(exit_code);
                            }
                        }
                        begin_graceful_close(&close_handshake, &webview, &state, control_flow);
                    }
                },
                Event::WindowEvent {
                    event: WindowEvent::CloseRequested,
                    ..
                } => {
                    begin_graceful_close(&close_handshake, &webview, &state, control_flow);
                }
                Event::LoopDestroyed if close_handshake.force_complete() => {
                    finalize_shutdown(&state, control_flow);
                }
                _ => {}
            }
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::time::{SystemTime, UNIX_EPOCH};

        struct TempDirGuard(PathBuf);

        impl TempDirGuard {
            fn new(prefix: &str) -> Self {
                let nanos = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos();
                let dir = std::env::temp_dir().join(format!("syki-mac-test-{prefix}-{nanos}"));
                std::fs::create_dir_all(&dir).unwrap();
                Self(dir)
            }

            fn path(&self) -> &Path {
                &self.0
            }
        }

        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        fn make_state(data_dir: &Path) -> MacCoreState {
            MacCoreState::new(
                RuntimeEnv {
                    data_dir: data_dir.to_path_buf(),
                    instance_id: "test-instance".to_string(),
                },
                None,
            )
        }

        fn call(state: &MacCoreState, method: &str, params: Value) -> RpcResponse {
            handle_rpc(
                state,
                RpcRequest {
                    id: "1".to_string(),
                    method: method.to_string(),
                    params,
                },
            )
        }

        #[test]
        fn serve_frontend_asset_handles_mime_404_and_path_traversal() {
            let frontend = find_frontend_dir();
            let index = serve_frontend_asset(&frontend, "/");
            assert_eq!(index.status(), 200);
            assert_eq!(
                index.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/html; charset=utf-8"
            );
            assert_eq!(
                index
                    .headers()
                    .get(header::CONTENT_SECURITY_POLICY)
                    .unwrap(),
                security::content_security_policy()
            );
            assert_eq!(
                index.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
                "nosniff"
            );
            assert!(!index.body().is_empty());

            let worker = serve_frontend_asset(&frontend, "/js/plugin_worker.js");
            assert_eq!(worker.status(), 200);
            assert_eq!(
                worker
                    .headers()
                    .get(header::CONTENT_SECURITY_POLICY)
                    .unwrap(),
                security::worker_content_security_policy()
            );
            assert_eq!(
                worker
                    .headers()
                    .get(header::X_CONTENT_TYPE_OPTIONS)
                    .unwrap(),
                "nosniff"
            );

            let js = serve_frontend_asset(&frontend, "/js/backend_proxy.js");
            assert_eq!(js.status(), 200);
            assert_eq!(
                js.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/javascript; charset=utf-8"
            );
            assert!(js.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
            assert_eq!(
                js.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
                "nosniff"
            );

            let tmp = TempDirGuard::new("svg-asset");
            std::fs::write(tmp.path().join("icon.svg"), "<svg></svg>").unwrap();
            let svg = serve_frontend_asset(tmp.path(), "/icon.svg");
            assert_eq!(svg.status(), 200);
            assert_eq!(
                svg.headers().get(header::CONTENT_TYPE).unwrap(),
                "image/svg+xml"
            );
            assert_eq!(
                svg.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
                security::SVG_CONTENT_SECURITY_POLICY
            );
            assert_eq!(
                svg.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
                "nosniff"
            );

            let missing = serve_frontend_asset(&frontend, "/does-not-exist.js");
            assert_eq!(missing.status(), 404);
            assert_eq!(
                missing
                    .headers()
                    .get(header::X_CONTENT_TYPE_OPTIONS)
                    .unwrap(),
                "nosniff"
            );

            let traversal = serve_frontend_asset(&frontend, "/../Cargo.toml");
            assert_eq!(traversal.status(), 403);
            assert_eq!(
                traversal
                    .headers()
                    .get(header::X_CONTENT_TYPE_OPTIONS)
                    .unwrap(),
                "nosniff"
            );
        }

        #[test]
        fn serve_frontend_asset_blocks_symlink_escape_and_allows_symlinked_root() {
            let tmp = TempDirGuard::new("asset-confinement");
            let root = tmp.path().join("frontend");
            let outside = tmp.path().join("outside");
            std::fs::create_dir_all(&root).unwrap();
            std::fs::create_dir_all(&outside).unwrap();

            let secret = outside.join("secret.txt");
            std::fs::write(&secret, "top-secret").unwrap();
            let index = root.join("index.html");
            std::fs::write(&index, "<h1>ok</h1>").unwrap();
            std::fs::create_dir_all(root.join("subdir")).unwrap();

            let escape_link = root.join("escape.txt");
            std::os::unix::fs::symlink(&secret, &escape_link).unwrap();
            let broken_link = root.join("broken.txt");
            std::os::unix::fs::symlink(outside.join("missing.txt"), &broken_link).unwrap();
            let root_link = tmp.path().join("frontend-link");
            std::os::unix::fs::symlink(&root, &root_link).unwrap();

            assert_eq!(serve_frontend_asset(&root, "/escape.txt").status(), 403);
            assert_eq!(serve_frontend_asset(&root, "/subdir").status(), 403);
            assert_eq!(serve_frontend_asset(&root, "/broken.txt").status(), 404);

            let via_symlinked_root = serve_frontend_asset(&root_link, "/index.html");
            assert_eq!(via_symlinked_root.status(), 200);
            assert_eq!(via_symlinked_root.body().as_ref(), b"<h1>ok</h1>");
        }

        #[test]
        fn create_note_in_folder_rejects_traversal_invalid_folders_and_symlinks() {
            let tmp = TempDirGuard::new("create-note-confinement");
            let state = make_state(tmp.path());
            let folder = tmp.path().join("notes");
            std::fs::create_dir_all(&folder).unwrap();

            for bad_name in [
                "../outside.md",
                "/tmp/outside.md",
                "sub/nested.md",
                "sub\\nested.md",
                "..",
                ".",
                "bad\0name.md",
            ] {
                let resp = call(
                    &state,
                    "createNoteInFolder",
                    json!([folder.to_string_lossy(), bad_name, "blocked"]),
                );
                assert!(
                    !resp.ok,
                    "expected createNoteInFolder to reject name {bad_name:?}"
                );
            }
            assert!(!tmp.path().join("outside.md").exists());

            // Reject empty, NUL-containing, or non-directory folder values.
            assert!(!call(&state, "createNoteInFolder", json!(["", "ok", "body"])).ok);
            assert!(
                !call(
                    &state,
                    "createNoteInFolder",
                    json!(["/tmp/a\0b", "ok", "body"])
                )
                .ok
            );
            let regular_file = tmp.path().join("not-a-dir.txt");
            std::fs::write(&regular_file, "file").unwrap();
            assert!(
                !call(
                    &state,
                    "createNoteInFolder",
                    json!([regular_file.to_string_lossy(), "ok", "body"])
                )
                .ok
            );

            // Reject pre-existing symlinks (including dangling symlinks) at target path.
            let outside_target = tmp.path().join("outside-target.md");
            std::os::unix::fs::symlink(&outside_target, folder.join("dangling.md")).unwrap();
            let symlink_resp = call(
                &state,
                "createNoteInFolder",
                json!([folder.to_string_lossy(), "dangling.md", "blocked"]),
            );
            assert!(!symlink_resp.ok);
            assert!(!outside_target.exists());

            // Allow newly created and symlinked folders with a valid flat filename.
            let new_folder = tmp.path().join("new-notes");
            let created_new = call(
                &state,
                "createNoteInFolder",
                json!([new_folder.to_string_lossy(), "fresh", "hello"]),
            );
            assert!(created_new.ok);

            let folder_link = tmp.path().join("notes-link");
            std::os::unix::fs::symlink(&folder, &folder_link).unwrap();
            let created_link = call(
                &state,
                "createNoteInFolder",
                json!([folder_link.to_string_lossy(), "via-link.md", "hello"]),
            );
            assert!(created_link.ok);
            assert!(folder.join("via-link.md").is_file());
        }

        #[test]
        fn rpc_metadata_config_and_session_roundtrip() {
            let tmp = TempDirGuard::new("config-session");
            let state = make_state(tmp.path());

            let info = call(&state, "getAppInfo", json!([]));
            assert!(info.ok);
            let info_val = info.result.unwrap();
            assert_eq!(info_val["os"], "darwin");
            assert_eq!(info_val["runtime"], "rust-wkwebview");

            let caps = call(&state, "getPlatformCapabilities", json!([]));
            assert!(caps.ok);
            assert_eq!(caps.result.unwrap()["nativeImeSwitch"], false);

            let cfg_raw = call(&state, "getConfig", json!([]));
            assert!(cfg_raw.ok);
            assert!(cfg_raw.result.unwrap().is_string());

            let saved = call(
                &state,
                "saveConfig",
                json!([serde_json::to_string(&json!({
                    "general": { "language": "ja" },
                    "scraps": { "scrapDir": tmp.path().join("scraps").to_string_lossy() }
                }))
                .unwrap()]),
            );
            assert!(saved.ok);

            let cfg_reloaded: Value = serde_json::from_str(
                call(&state, "getConfig", json!([]))
                    .result
                    .unwrap()
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(cfg_reloaded["general"]["language"], "ja");

            let delta = json!({
                "manifest": {
                    "version": 2,
                    "activeTabId": "tab-1",
                    "tabs": [{ "id": "tab-1", "title": "note.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }]
                },
                "buffers": { "tab-1": "こんにちは syki" },
                "bufferRevs": { "tab-1": 1 },
                "removeBuffers": []
            });
            assert!(call(&state, "saveSessionDelta", json!([delta.to_string()])).ok);
            let session_raw = call(&state, "getSession", json!([])).result.unwrap();
            let session_val: Value = serde_json::from_str(session_raw.as_str().unwrap()).unwrap();
            assert_eq!(session_val["tabs"][0]["content"], "こんにちは syki");
        }

        #[test]
        fn rpc_file_crud_conflict_scan_and_search() {
            let tmp = TempDirGuard::new("files-search");
            let state = make_state(tmp.path());
            let scraps = tmp.path().join("scraps");
            std::fs::create_dir_all(&scraps).unwrap();
            let _ = call(
                &state,
                "saveConfig",
                json!([json!({ "scraps": { "scrapDir": scraps.to_string_lossy() } }).to_string()]),
            );

            let created = call(
                &state,
                "createNoteInFolder",
                json!([
                    scraps.to_string_lossy(),
                    "memo",
                    "# 見出し\nテスト語_abc123\n"
                ]),
            );
            assert!(created.ok);
            let created_val = created.result.unwrap();
            let note_path = created_val["path"].as_str().unwrap().to_string();
            let initial_sig = created_val["sig"].as_str().unwrap().to_string();

            // Read back & disk sig check
            let read = call(&state, "readFileByPath", json!([note_path]));
            assert!(read.ok);
            assert_eq!(read.result.unwrap()["sig"], initial_sig);

            let sigs = call(&state, "checkFilesDiskSig", json!([[note_path]]));
            assert!(sigs.ok);
            assert_eq!(sigs.result.unwrap()[0]["ok"], true);

            // Conflict check with stale sig
            let conflict = call(
                &state,
                "saveFileChecked",
                json!([note_path, "old", "UTF-8", "stale-sig"]),
            );
            assert!(conflict.ok);
            let c_val = conflict.result.unwrap();
            assert_eq!(c_val["conflict"], true);
            assert_eq!(c_val["success"], false);

            // Successful checked save (verifies trimmed, case-insensitive expected_sig matching)
            let updated = call(
                &state,
                "saveFileChecked",
                json!([
                    note_path,
                    "# 更新\nテスト語_abc123\n",
                    "UTF-8",
                    format!("  {}  ", initial_sig.to_ascii_uppercase())
                ]),
            );
            assert!(updated.ok);
            assert_eq!(updated.result.unwrap()["conflict"], false);

            // Scan folder enforces max_depth and returns [] for empty dir
            let empty_scan = call(&state, "scanFolderFiles", json!([""]));
            assert!(empty_scan.ok);
            assert_eq!(empty_scan.result.unwrap(), json!([]));

            let deep_dir = scraps.join("d1/d2/d3/d4/d5/d6/d7");
            std::fs::create_dir_all(&deep_dir).unwrap();
            std::fs::write(deep_dir.join("too_deep.md"), "beyond max_depth").unwrap();
            let scanned = call(&state, "scanFolderFiles", json!([scraps.to_string_lossy()]));
            assert!(scanned.ok);
            let scanned_arr = scanned.result.unwrap();
            let scanned_list = scanned_arr.as_array().unwrap();
            assert_eq!(scanned_list.len(), 1);
            assert!(
                !scanned_list
                    .iter()
                    .any(|e| e["relPath"].as_str() == Some("d1/d2/d3/d4/d5/d6/d7/too_deep.md")),
                "scanFolderFiles must stop at FolderScanOptions::max_depth"
            );

            let hits = call(&state, "searchScraps", json!(["テスト語_abc123", 10, ""]));
            assert!(hits.ok);
            assert_eq!(hits.result.unwrap().as_array().unwrap().len(), 1);

            // Stubs & unknown method
            assert!(call(&state, "openQuickCapture", json!([])).ok);
            assert_eq!(
                call(&state, "meetingRecordingSupported", json!([])).result,
                Some(json!(false))
            );
            let unknown = call(&state, "totallyUnknownMethod", json!([]));
            assert!(!unknown.ok);
        }

        #[test]
        fn session_lane_commits_ordered_session_deltas_before_shutdown() {
            let tmp = TempDirGuard::new("session-lane-drain");
            let state = Arc::new(make_state(tmp.path()));

            let delta_1 = json!({
                "manifest": {
                    "version": 2,
                    "activeTabId": "tab-1",
                    "tabs": [{ "id": "tab-1", "title": "draft.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 1 }]
                },
                "buffers": { "tab-1": "first draft" },
                "bufferRevs": { "tab-1": 1 },
                "removeBuffers": []
            });
            let delta_2 = json!({
                "manifest": {
                    "version": 2,
                    "activeTabId": "tab-1",
                    "tabs": [{ "id": "tab-1", "title": "draft.md", "path": "", "isDirty": true, "hasBuffer": true, "contentRev": 2 }]
                },
                "buffers": { "tab-1": "final edit before close" },
                "bufferRevs": { "tab-1": 2 },
                "removeBuffers": []
            });

            let s1 = Arc::clone(&state);
            assert!(state.session_lane.enqueue(move || {
                let resp = call(&s1, "saveSessionDelta", json!([delta_1.to_string()]));
                assert!(resp.ok);
            }));

            let s2 = Arc::clone(&state);
            assert!(state.session_lane.enqueue(move || {
                let resp = call(&s2, "saveSessionDeltaSync", json!([delta_2.to_string()]));
                assert!(resp.ok);
            }));

            assert!(state
                .session_lane
                .drain_and_shutdown(Duration::from_millis(SESSION_DRAIN_TIMEOUT_MS)));

            let session_raw = call(&state, "getSession", json!([])).result.unwrap();
            let session_val: Value = serde_json::from_str(session_raw.as_str().unwrap()).unwrap();
            assert_eq!(session_val["tabs"][0]["content"], "final edit before close");
        }

        #[test]
        fn rpc_file_dialogs_return_coded_error_when_proxy_unavailable() {
            let tmp = TempDirGuard::new("dialog-err");
            let state = make_state(tmp.path());

            for (method, params) in [
                ("openFile", json!([])),
                ("openFolder", json!([])),
                ("pickFilePath", json!(["Select file"])),
                ("saveFileAs", json!(["# body", "UTF-8", "draft.md"])),
                ("exportPlainTextAs", json!(["# body", "UTF-8", "draft.txt"])),
                ("ptyPickFolder", json!([])),
            ] {
                let resp = call(&state, method, params);
                assert!(!resp.ok, "{method} should fail without event loop proxy");
                let detail = resp
                    .result
                    .unwrap_or_else(|| panic!("{method} should include structured error detail"));
                assert_eq!(
                    detail["code"],
                    dialogs_mac::FILE_DIALOG_FAILED_CODE,
                    "{method} should return FILE_DIALOG_FAILED"
                );
            }
        }

        #[test]
        fn supported_rpc_manifest_matches_handle_rpc_and_excludes_stubs() {
            let tmp = TempDirGuard::new("rpc-manifest");
            let state = make_state(tmp.path());

            let mut seen = std::collections::HashSet::new();
            for &name in MacRpcMethod::ALL_NAMES {
                assert!(
                    seen.insert(name),
                    "duplicate method in MacRpcMethod::ALL_NAMES: {name}"
                );
                assert!(
                    MacRpcMethod::from_name(name).is_some(),
                    "manifest method missing from MacRpcMethod::from_name: {name}"
                );
            }

            // Verify silent stubs representing missing user features are omitted from the manifest.
            for omitted in [
                "openQuickCapture",
                "updateGlobalShortcut",
                "updateQuickCaptureShortcut",
                "setIMEMode",
                "cancelCommandFilter",
                "cancelGhostInstall",
                "cancelPiiFilterInstall",
                "printPreviewClose",
                "abortMeetingRecording",
                "saveQcThemeCache",
                "printSystem",
                "copyPNGToClipboard",
                "checkAppUpdate",
                "saveAsset",
                "openPluginsFolder",
            ] {
                assert!(
                    !seen.contains(omitted),
                    "unsupported or stub method must not be in manifest: {omitted}"
                );
                assert!(
                    MacRpcMethod::from_name(omitted).is_none(),
                    "unsupported or stub method must not resolve via MacRpcMethod::from_name: {omitted}"
                );
            }

            // Verify non-interactive supported methods never hit the unimplemented fallback arm.
            let skip_interactive: std::collections::HashSet<&str> = [
                "openFile",
                "openFolder",
                "pickFilePath",
                "saveFileAs",
                "exportPlainTextAs",
                "ptyPickFolder",
                "openExternal",
                "openPath",
                "revealPath",
                "showInFileExplorer",
                "installDecisionAsync",
                "queryLLMAsync",
                "prefetchSpeechModel",
                "installSpeechPartAsync",
                "transcribeAudioAsync",
                "ptyStart",
                "ptyStartWithOptions",
            ]
            .into_iter()
            .collect();

            for &name in MacRpcMethod::ALL_NAMES {
                if skip_interactive.contains(name) {
                    continue;
                }
                let resp = call(&state, name, json!([]));
                let err_msg = resp.error.unwrap_or_default();
                assert!(
                    !err_msg.contains("not implemented on macOS yet"),
                    "manifest method {name} hit fallback arm: {err_msg}"
                );
            }

            // Verify init script embeds the exact manifest synchronously before backend_proxy.js.
            let script = build_init_script();
            assert!(!script.contains("__SYKI_SUPPORTED_RPC_METHODS__"));
            assert!(script.contains("__sykiSupportedRpcMethods"));
            let expected_json = serde_json::to_string(MacRpcMethod::ALL_NAMES).unwrap();
            assert!(
                script.contains(&format!("Object.freeze({expected_json})")),
                "init script must embed frozen manifest JSON"
            );
        }

        #[test]
        fn keep_voice_cache_rpc_returns_rel_path_and_file_url_and_enforces_roots() {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!("syki_mac_keep_voice_{nanos}"));
            let data_dir = root.join("data");
            let note_dir = root.join("notes");
            let untrusted_dir = root.join("untrusted");
            std::fs::create_dir_all(&data_dir).unwrap();
            std::fs::create_dir_all(&note_dir).unwrap();
            std::fs::create_dir_all(&untrusted_dir).unwrap();

            let state = MacCoreState::new(
                RuntimeEnv {
                    data_dir: data_dir.clone(),
                    instance_id: "mac-keep-voice-test".to_string(),
                },
                None,
            );
            state.authorize_note_dir(&note_dir);

            let cached = syki_core::speech::voice_cache::save_audio_bytes_to_cache(
                &data_dir,
                b"RIFF1234WAVE",
                "audio/wav",
            )
            .unwrap();
            let cached_str = cached.to_string_lossy().into_owned();

            // 1. Unsaved note (empty noteDir): writes .kept sidecar and returns { relPath: "", fileUrl }.
            let kept_resp = call(&state, "keepVoiceCache", json!([&cached_str, ""]));
            assert!(kept_resp.ok, "unsaved keep failed: {:?}", kept_resp.error);
            let kept_val = kept_resp.result.expect("result");
            assert_eq!(kept_val["relPath"], json!(""));
            assert!(kept_val["fileUrl"]
                .as_str()
                .unwrap_or("")
                .starts_with("file://"));
            assert!(cached.with_extension("kept").is_file());

            // 2. Untrusted noteDir is rejected and source cache remains intact.
            let untrusted_resp = call(
                &state,
                "keepVoiceCache",
                json!([&cached_str, untrusted_dir.to_string_lossy()]),
            );
            assert!(!untrusted_resp.ok, "expected untrusted noteDir to fail");
            assert!(cached.is_file());

            // 3. Authorized noteDir copies to <noteDir>/assets/ and removes source cache + .kept.
            let copy_resp = call(
                &state,
                "keepVoiceCache",
                json!([&cached_str, note_dir.to_string_lossy()]),
            );
            assert!(copy_resp.ok, "saved keep failed: {:?}", copy_resp.error);
            let copy_val = copy_resp.result.expect("result");
            let rel_path = copy_val["relPath"].as_str().unwrap_or("");
            assert!(rel_path.starts_with("./assets/"), "relPath={rel_path}");
            assert!(copy_val["fileUrl"]
                .as_str()
                .unwrap_or("")
                .starts_with("file://"));
            assert!(note_dir.join(rel_path.trim_start_matches("./")).is_file());
            assert!(!cached.exists());
            assert!(!cached.with_extension("kept").exists());

            let _ = std::fs::remove_dir_all(&root);
        }
    }
}

#[cfg(target_os = "macos")]
fn main() {
    mac::run();
}

#[cfg(test)]
mod security_tests {
    use super::security;

    #[test]
    fn is_allowed_syki_uri_accepts_only_syki_localhost_origin() {
        for allowed in [
            "syki://localhost",
            "syki://localhost/",
            "syki://localhost/index.html",
            "syki://localhost/index.html?v=1",
            "syki://localhost/index.html#editor",
            "syki://localhost?v=1",
            "syki://localhost#editor",
            "syki://localhost/js/app.js?v=1.6.9",
        ] {
            assert!(
                security::is_allowed_syki_uri(allowed),
                "expected URI to be allowed: {allowed}"
            );
        }

        for rejected in [
            "",
            "syki://localhost.evil.com/",
            "syki://localhost@evil.com/",
            "syki://localhost:8080/",
            "syki://localhost\\evil.com",
            "syki://evil.com/",
            "https://example.com",
            "https://localhost/",
            "http://localhost/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "about:blank",
            "ws://localhost/",
            "wss://localhost/",
        ] {
            assert!(
                !security::is_allowed_syki_uri(rejected),
                "expected URI to be rejected: {rejected}"
            );
        }
    }

    #[test]
    fn csp_for_frontend_asset_enforces_index_worker_and_svg_policies() {
        let app_csp = security::content_security_policy();
        let script_src = app_csp
            .split(';')
            .map(str::trim)
            .find(|d| d.starts_with("script-src "))
            .expect("app CSP must include script-src");
        assert!(
            !script_src.contains("'unsafe-inline'"),
            "script-src must not allow unsafe-inline: {script_src}"
        );
        assert!(app_csp.contains("style-src 'self' syki://localhost 'unsafe-inline'"));
        assert!(app_csp.contains("img-src 'self' syki://localhost data: blob:"));
        assert!(app_csp.contains("font-src 'self' syki://localhost data:"));
        assert!(app_csp.contains("object-src 'none'"));

        assert_eq!(
            security::csp_for_frontend_asset("", "text/html; charset=utf-8"),
            Some(app_csp)
        );
        assert_eq!(
            security::csp_for_frontend_asset("/index.html", "text/html; charset=utf-8"),
            Some(app_csp)
        );

        let worker_csp = security::worker_content_security_policy();
        assert!(worker_csp.contains("default-src 'none'"));
        assert!(worker_csp.contains("script-src 'self' syki://localhost"));
        assert!(worker_csp.contains("connect-src 'none'"));
        assert!(worker_csp.contains("worker-src 'none'"));
        assert!(worker_csp.contains("object-src 'none'"));

        for worker_path in [
            "js/plugin_worker.js",
            "/js/plugin_worker.js",
            "js/plugin_rpc_codec.js",
            "__ext/r/1/plugins/p1/plugin.js",
            "__ext/r/1/plugins/p1/plugin.mjs?v=1",
        ] {
            assert_eq!(
                security::csp_for_frontend_asset(worker_path, "text/javascript; charset=utf-8"),
                Some(worker_csp),
                "expected worker CSP for {worker_path}"
            );
        }

        assert_eq!(
            security::csp_for_frontend_asset("assets/icon.svg", "image/svg+xml"),
            Some(security::SVG_CONTENT_SECURITY_POLICY)
        );
        assert_eq!(
            security::csp_for_frontend_asset("assets/ICON.SVG", "application/octet-stream"),
            Some(security::SVG_CONTENT_SECURITY_POLICY)
        );
        assert_eq!(
            security::csp_for_frontend_asset(
                "js/backend_proxy.js",
                "text/javascript; charset=utf-8"
            ),
            None
        );
    }
}
