// Single WebView2 PostWebMessageAsJson bridge shim for syki (#04).
// Exposes Promise-based window.backend.<method>(...) over window.chrome.webview.postMessage
// and routes incoming RpcEvent topics to registered listeners and global host callbacks.
(function (global) {
  'use strict';

  // Kept syki backend methods across F01/F02/F04/F05/F06/F07/F08/F10a/F10b/F11/F12/F13/F18/F21/F22/F23(AI-OCR).
  // Deliberately omits all 13 pruned features (MobileDrop, CFBridge, Inbox, GitSync, ConfigPack, TagEdit,
  // DeepSearch, JEV/AutoSelector, SlotAgent, Lessons, OllamaOps, WinRT OCR, NewWindow).
  const KEPT_METHODS = Object.freeze([
    // Lifecycle, config, session & Win32 window/shell integration
    'uiReady',
    'getAppVersion',
    'getAppInfo',
    'getPlatformCapabilities',
    'getConfig',
    'saveConfig',
    'getSession',
    'saveSessionDelta',
    'saveSessionDeltaSync',
    'getStartupFile',
    'trimMemory',
    'closeWindow',
    'minimizeWindow',
    'toggleMaximize',
    'toggleFullscreen',
    'forceQuit',
    'openQuickCapture',
    'updateGlobalShortcut',
    'updateQuickCaptureShortcut',
    'isSendToShortcutInstalled',
    'installSendToShortcut',
    'uninstallSendToShortcut',

    // F01 Editor files, watch & dialogs
    'openFile',
    'openFolder',
    'scanFolderFiles',
    'readFileByPath',
    'checkFilesDiskSig',
    'saveFile',
    'saveFileAs',
    'saveFileChecked',
    'saveFileCheckedAsync',
    'appendEditLedger',
    'getNerveState',
    'saveNerveState',
    'createNoteInFolder',
    'exportPlainTextAs',
    'resolveDroppedFile',
    'resolveDroppedFilePaths',
    'watchActiveFile',
    'unwatchActiveFile',
    'openExternal',
    'openPath',
    'revealPath',
    'showInFileExplorer',

    // F02 & F13 Daily scraps, full-text search & semantic index
    'getScrapDir',
    'searchScraps',
    'searchScrapsSemantic',
    'scrapFilterOptions',
    'semanticStatus',
    'semanticUpdate',
    'cancelSemanticUpdate',

    // F04/F05/F11/F12/F23(AI-OCR) Inference, assets & CLI shell pipe
    'detectLLMProvider',
    'fetchModels',
    'queryLLMAsync',
    'queryDecisionAsync',
    'cancelLLMRequest',
    'autocompleteAsync',
    'getGhostStatus',
    'installGhostAsync',
    'cancelGhostInstall',
    'removeGhost',
    'getDecisionStatus',
    'installDecisionAsync',
    'cancelDecisionInstall',
    'removeDecision',
    'getLiteStatus',
    'installLiteAsync',
    'cancelLiteInstall',
    'removeLite',
    'removeDiagram',
    'queryVisionAsync',
    'generateImageAsync',
    'processDroppedMedia',
    'checkAppUpdate',
    'saveAsset',
    'importAssetFile',
    'copyPNGToClipboard',
    'loadImageDrawing',
    'saveImageDrawing',
    'runCommandFilter',
    'runCommandFilterAsync',
    'cancelCommandFilter',
    'generateCliCommandAsync',
    'getAvailableSkillsJSON',
    'getSkillInstruction',
    'getPiiModelStatus',
    'installPiiFilterAsync',
    'cancelPiiFilterInstall',
    'removePiiFilter',
    'extractPiiSpans',

    // F07 IME & F08 Printing
    'setIMEMode',
    'retypeWithImeAsync',
    'printPreview',
    'printPickPdfPath',
    'printSavePdf',
    'printPreviewClose',
    'printSystem',

    // F18 Embedded PTY
    'approvePty',
    'ptyAvailablePresets',
    'ptyClose',
    'ptyDetectGate',
    'ptyHistory',
    'ptyPickFolder',
    'ptyPrepareWorktree',
    'ptyRecentSessions',
    'ptyRename',
    'ptyResize',
    'ptySleep',
    'ptyStart',
    'ptyStartWithOptions',
    'ptySuggestDirs',
    'ptyWrite',

    // F21 Local STT (Haas-ja / speech.cpp) & F22 WASAPI Meeting audio
    'getSpeechStatus',
    'prefetchSpeechModel',
    'installSpeechPartAsync',
    'cancelSpeechInstall',
    'removeSpeechPart',
    'pickFilePath',
    'validateWhisperModelFile',
    'transcribeAudioAsync',
    'transcribeVoiceCache',
    'retryVoiceCacheAsync',
    'listVoiceCaches',
    'keepVoiceCache',
    'discardVoiceCache',
    'discardAllVoiceCaches',
    'meetingRecordingSupported',
    'checkMeetingAudioAsync',
    'startMeetingRecording',
    'stopMeetingRecordingAsync',
    'splitMeetingRecordingAsync',
    'abortMeetingRecording',

    // Extension platform: PolicyDecisionEngine, Program Allowlist, QcTheme cache
    'runProgramAsync',
    'getPolicyAuditLog',
    'listPlugins',
    'openPluginsFolder',
    'evaluatePluginLoad',
    'approvePlugin',
    'revokePlugin',
    'setPluginDevMode',
    'approveProgram',
    'saveQcThemeCache'
  ]);

  const DEFAULT_TIMEOUT_MS = 30000;
  const EXTENDED_BLOCKING_TIMEOUT_MS = 300000;

  // Per-method RPC timeout policy (ms).
  // 0 disables the timeout for user-paced native OS dialogs so slow user
  // interaction never triggers false RPC timeouts or desynchronizes dialog state.
  // Extended finite budgets cover long-running blocking backend operations.
  const DEFAULT_METHOD_TIMEOUTS = Object.freeze({
    // User-paced native OS dialogs (untimed)
    saveFileAs: 0,
    exportPlainTextAs: 0,
    openFile: 0,
    openFolder: 0,
    pickFilePath: 0,
    ptyPickFolder: 0,
    printPickPdfPath: 0,
    printSystem: 0,

    // Long-running blocking backend operations (extended finite timeout)
    printPreview: EXTENDED_BLOCKING_TIMEOUT_MS,
    printSavePdf: EXTENDED_BLOCKING_TIMEOUT_MS,
    semanticUpdate: EXTENDED_BLOCKING_TIMEOUT_MS,
    transcribeVoiceCache: EXTENDED_BLOCKING_TIMEOUT_MS
  });

  function parseIncomingMessage(raw) {
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }
    return raw && typeof raw === 'object' ? raw : null;
  }

  function dispatchBuiltinTopic(win, topic, payload, webview) {
    if (!win) return;
    const p = payload && typeof payload === 'object' ? payload : {};
    switch (topic) {
      case 'file:changed':
        if (typeof win.__onDiskTextSeen === 'function') win.__onDiskTextSeen(p.path, p);
        break;
      case 'file:written':
        if (typeof win.__onDiskTextWritten === 'function') win.__onDiskTextWritten(p.path, p.text);
        break;
      case 'host:openFile':
        if (typeof win.__onHostOpenFile === 'function') win.__onHostOpenFile(p);
        else if (typeof win.onScrapAppended === 'function') {
          win.onScrapAppended({
            filePath: p.filePath || p.path || '',
            fileName: p.fileName || p.title || '',
            ...p,
          });
        }
        break;
      case 'host:flushSession':
      case 'host:flush': {
        const isClose = !!(p && p.close === true);
        const hideToken =
          !isClose && p && p.hide === true && Number.isSafeInteger(p.token) && p.token > 0
            ? p.token
            : 0;
        const isHide = hideToken > 0;
        const sendAck = () => {
          if (!isClose && !isHide) return;
          const wv = webview || (win && win.chrome && win.chrome.webview);
          if (wv && typeof wv.postMessage === 'function') {
            try {
              if (isClose) {
                wv.postMessage({ __host_close_ack: true });
              } else if (isHide) {
                wv.postMessage({ __host_hide_ack: true, token: hideToken });
              }
            } catch (_) {}
          }
        };
        if (typeof win.__sykiBeforeQuit === 'function') {
          let res;
          try {
            res = win.__sykiBeforeQuit(p);
          } catch (_) {
            sendAck();
            break;
          }
          if (isClose || isHide) {
            Promise.resolve(res).then(sendAck, sendAck);
          }
        } else {
          sendAck();
        }
        break;
      }
      case 'host:trimMemory': {
        const tok = Number.isSafeInteger(p.token) && p.token > 0 ? p.token : 0;
        const ack = () => {
          try { (webview || win.chrome?.webview)?.postMessage(tok ? { __host_trim_ack: true, token: tok } : { __host_trim_ack: true }); } catch (_) {}
        };
        const trimBackend = () => {
          if (typeof win.backend?.trimMemory === 'function') {
            try { return Promise.resolve(win.backend.trimMemory()).then(ack, ack); } catch (_) {}
          }
          ack();
        };
        if (typeof win.__sykiTrimMemory === 'function') {
          let r;
          try { r = win.__sykiTrimMemory(p); } catch (_) { trimBackend(); break; }
          r?.then ? r.then(trimBackend, trimBackend) : trimBackend();
        } else trimBackend();
        break;
      }
      case 'llm:result':
        if (typeof win.__onLLMResult === 'function') win.__onLLMResult(p.reqId, p.result, p.error);
        break;
      case 'llm:decisionResult':
        if (typeof win.__onLLMDecisionResult === 'function') {
          win.__onLLMDecisionResult(p.reqId, p.choiceId, p.reason, p.by, p.ok);
        }
        break;
      case 'autocomplete:result':
        if (typeof win.__onAutocompleteResult === 'function') win.__onAutocompleteResult(p.reqId, p.suggestion, p.error);
        break;
      case 'ghost:install':
        if (typeof win.__onGhostInstall === 'function') {
          win.__onGhostInstall(p.reqId, p.stage, p.state, p.done, p.total, p.message);
        }
        break;
      case 'decision:install':
        if (typeof win.__onDecisionInstall === 'function') {
          win.__onDecisionInstall(p.reqId, p.stage, p.state, p.done, p.total, p.message);
        }
        break;
      case 'lite:install':
        if (typeof win.__onLiteInstall === 'function') {
          win.__onLiteInstall(p.reqId, p.stage, p.state, p.done, p.total, p.message);
        }
        break;
      case 'cli:result':
        if (typeof win.__onCliFilterResult === 'function') win.__onCliFilterResult(p.reqId, p.result, p.error);
        break;
      case 'cli:command':
        if (typeof win.__onCliCommandGenerated === 'function') win.__onCliCommandGenerated(p.reqId, p.command, p.error, p.validation);
        break;
      case 'semantic:progress':
        if (typeof win.__semanticProgress === 'function') win.__semanticProgress(p.filesDone, p.filesTotal, p.chunksDone, p.chunksTotal);
        break;
      case 'semantic:idleProgress':
        if (typeof win.__onSemanticIdleProgress === 'function') {
          win.__onSemanticIdleProgress({
            running: !!p.running,
            filesDone: p.filesDone || 0,
            filesTotal: p.filesTotal || 0,
            updated: p.updated === true,
            cancelled: !!p.cancelled,
            completed: p.completed === true || p.running === false
          });
        }
        break;
      case 'semantic:idleComplete':
        if (typeof win.__onSemanticIdleProgress === 'function') {
          win.__onSemanticIdleProgress({
            running: false,
            filesDone: p.filesDone || p.files || 0,
            filesTotal: p.filesTotal || p.files || 0,
            updated: p.updated !== false,
            cancelled: !!p.cancelled,
            completed: true
          });
        }
        break;
      case 'ime:retype':
        if (typeof win.__onImeRetypeResult === 'function') win.__onImeRetypeResult(p.reqId, p.error);
        break;
      case 'meeting:check':
        if (typeof win.__onMeetingAudioCheck === 'function') win.__onMeetingAudioCheck(p.reqId, p.json);
        break;
      case 'meeting:fault':
        if (typeof win.__onMeetingFault === 'function') win.__onMeetingFault(p);
        break;
      case 'media:dropped':
        if (typeof win.__onDroppedMedia === 'function') win.__onDroppedMedia(p.reqId, p.text, p.error);
        break;
      case 'voice:result':
        if (typeof win.__onVoiceResult === 'function') {
          win.__onVoiceResult(p.reqId, p.text, p.error, p.cachePath, p.refineErr, {
            noSpeech: !!p.noSpeech,
            errorCode: p.errorCode || '',
            refineErrorCode: p.refineErrorCode || ''
          });
        }
        break;
      case 'speech:install':
        if (typeof win.__onSpeechInstall === 'function') win.__onSpeechInstall(p.reqId, p.state, p.done, p.total, p.message, p.code);
        break;
      case 'pii:install':
        if (typeof win.__onPiiInstall === 'function') win.__onPiiInstall(p.reqId, p.stage, p.state, p.done, p.total, p.message);
        break;
      case 'scrap:appended':
        if (typeof win.onScrapAppended === 'function') win.onScrapAppended(p);
        break;
      case 'config:changed':
        if (typeof win.__onConfigChanged === 'function') win.__onConfigChanged(p);
        break;
      case 'window:restored':
        if (typeof win.__onWindowRestored === 'function') win.__onWindowRestored();
        break;
      case 'window:newTab':
        if (typeof win.__onNewTabRequested === 'function') win.__onNewTabRequested();
        break;
      case 'window:requestClose':
        if (typeof win.__sykiRequestCloseWindow === 'function') win.__sykiRequestCloseWindow();
        break;
      case 'pty:data':
        if (typeof win.__onPtyData === 'function') win.__onPtyData(p.id, p.b64);
        break;
      case 'pty:exit':
        if (typeof win.__onPtyExit === 'function') win.__onPtyExit(p.id, p.code, p.error);
        break;
      default:
        break;
    }
  }

  function createPostMessageBackendProxy(options) {
    const opts = options || {};
    const targetWindow = opts.targetWindow !== undefined
      ? opts.targetWindow
      : (typeof global !== 'undefined' && global.window ? global.window : global);
    const webview = opts.webview !== undefined
      ? opts.webview
      : (targetWindow && targetWindow.chrome ? targetWindow.chrome.webview : null);
    const rawDefaultTimeout = Number(opts.timeoutMs);
    const defaultTimeoutMs = Number.isFinite(rawDefaultTimeout) && rawDefaultTimeout > 0
      ? rawDefaultTimeout
      : DEFAULT_TIMEOUT_MS;
    const customMethodTimeouts = opts.methodTimeouts && typeof opts.methodTimeouts === 'object'
      ? opts.methodTimeouts
      : null;

    function resolveMethodTimeoutMs(method) {
      const hasCustom =
        customMethodTimeouts &&
        Object.prototype.hasOwnProperty.call(customMethodTimeouts, method) &&
        customMethodTimeouts[method] !== undefined;
      const raw = hasCustom
        ? customMethodTimeouts[method]
        : (Object.prototype.hasOwnProperty.call(DEFAULT_METHOD_TIMEOUTS, method)
          ? DEFAULT_METHOD_TIMEOUTS[method]
          : defaultTimeoutMs);
      if (raw === null) return 0;
      const num = Number(raw);
      if (!Number.isFinite(num)) return defaultTimeoutMs;
      return num > 0 ? num : 0;
    }

    let nextSeq = 1;
    let disposed = false;
    const pending = new Map();
    const listeners = new Map();

    function settlePending(id, msg) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.ok === false) {
        const err = new Error(msg.error || 'RPC error');
        if (msg.result && typeof msg.result === 'object') {
          err.detail = msg.result;
          if (msg.result.code !== undefined) err.code = msg.result.code;
        }
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }

    function handleEvent(topic, payload) {
      dispatchBuiltinTopic(targetWindow, topic, payload, webview);
      const set = listeners.get(topic);
      if (!set || set.size === 0) return;
      for (const fn of Array.from(set)) {
        try {
          fn(payload);
        } catch (err) {
          if (typeof console !== 'undefined' && console.error) {
            console.error('[backend_proxy] event listener failed for ' + topic + ':', err);
          }
        }
      }
    }

    function onMessage(ev) {
      if (disposed) return;
      const msg = parseIncomingMessage(ev && ev.data);
      if (!msg) return;
      if (msg.id !== undefined && msg.id !== null) {
        settlePending(String(msg.id), msg);
        return;
      }
      if (typeof msg.topic === 'string') {
        handleEvent(msg.topic, msg.payload);
      }
    }

    if (webview && typeof webview.addEventListener === 'function') {
      webview.addEventListener('message', onMessage);
    }

    function callMethod(method, args) {
      if (disposed) return Promise.reject(new Error('backend proxy disposed'));
      const preload = targetWindow && targetWindow.__sykiPreload;
      if (preload && args.length === 0) {
        if (method === 'getConfig' && typeof preload.config === 'string') {
          const v = preload.config;
          preload.config = null;
          return Promise.resolve(v);
        }
        if (method === 'getSession' && typeof preload.session === 'string') {
          const v = preload.session;
          preload.session = null;
          return Promise.resolve(v);
        }
        if (method === 'getPlatformCapabilities' && preload.caps && typeof preload.caps === 'object') {
          const v = preload.caps;
          preload.caps = null;
          return Promise.resolve(v);
        }
      }
      if (!webview || typeof webview.postMessage !== 'function') {
        return Promise.reject(new Error('WebView2 postMessage bridge unavailable'));
      }
      const params = args.length === 0 ? {} : Array.prototype.slice.call(args);
      return sendRpc(method, (id) => webview.postMessage({ id, method, params }));
    }

    function sendRpc(method, dispatchFn) {
      const id = String(nextSeq++);
      const methodTimeoutMs = resolveMethodTimeoutMs(method);
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null };
        if (methodTimeoutMs > 0) {
          entry.timer = setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            reject(new Error(`RPC timeout after ${methodTimeoutMs}ms: ${method}`));
          }, methodTimeoutMs);
        }
        pending.set(id, entry);
        try {
          dispatchFn(id);
        } catch (err) {
          pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          reject(err);
        }
      });
    }

    const proxy = {
      onEvent: function (topic, fn) {
        if (typeof topic !== 'string' || typeof fn !== 'function') return function () {};
        let set = listeners.get(topic);
        if (!set) {
          set = new Set();
          listeners.set(topic, set);
        }
        set.add(fn);
        return function () {
          set.delete(fn);
          if (set.size === 0) listeners.delete(topic);
        };
      },
      __dispose: function () {
        if (disposed) return;
        disposed = true;
        if (webview && typeof webview.removeEventListener === 'function') {
          webview.removeEventListener('message', onMessage);
        }
        for (const entry of pending.values()) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(new Error('backend proxy disposed'));
        }
        pending.clear();
        listeners.clear();
      }
    };

    const declaredMethods = opts.supportedMethods !== undefined
      ? opts.supportedMethods
      : (targetWindow && targetWindow.__sykiSupportedRpcMethods);
    const supportedSet = Array.isArray(declaredMethods)
      ? new Set(declaredMethods.filter((m) => typeof m === 'string'))
      : null;

    for (let i = 0; i < KEPT_METHODS.length; i++) {
      const method = KEPT_METHODS[i];
      if (supportedSet && !supportedSet.has(method)) continue;
      proxy[method] = function () {
        return callMethod(method, arguments);
      };
    }

    if (!supportedSet || supportedSet.has('resolveDroppedFilePaths')) {
      proxy.resolveDroppedFilePaths = function (files) {
        if (disposed) return Promise.reject(new Error('backend proxy disposed'));
        const list = files ? Array.from(files) : [];
        if (list.length === 0) return Promise.resolve([]);
        if (!webview || typeof webview.postMessageWithAdditionalObjects !== 'function') {
          return Promise.resolve([]);
        }
        return sendRpc('resolveDroppedFilePaths', (id) => {
          webview.postMessageWithAdditionalObjects(
            { id, method: 'resolveDroppedFilePaths', params: [] },
            list
          );
        });
      };
    }

    return proxy;
  }

  const api = { createPostMessageBackendProxy, KEPT_METHODS, DEFAULT_METHOD_TIMEOUTS };
  if (global) global.SykiBackendProxy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  // Auto-attach only inside live WebView2 (never overwrite eval_server's mock_backend.js).
  if (
    global &&
    !global.backend &&
    global.chrome &&
    global.chrome.webview &&
    typeof global.chrome.webview.postMessage === 'function'
  ) {
    global.backend = createPostMessageBackendProxy({
      targetWindow: global,
      webview: global.chrome.webview
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
