// Single WebView2 PostWebMessageAsJson bridge shim for syki (#04).
(function (global) {
  'use strict';

  const KEPT_METHODS = Object.freeze([
    'getAppVersion','getAppInfo','getPlatformCapabilities','getConfig','saveConfig','getSession',
    'saveSessionDelta','saveSessionDeltaSync','getStartupFile','trimMemory','closeWindow',
    'minimizeWindow','toggleMaximize','toggleFullscreen','forceQuit','openQuickCapture',
    'updateGlobalShortcut','updateQuickCaptureShortcut','isSendToShortcutInstalled',
    'installSendToShortcut','uninstallSendToShortcut',
    'openFile','openFolder','scanFolderFiles','readFileByPath','checkFilesDiskSig','saveFile',
    'saveFileAs','saveFileChecked','saveFileCheckedAsync','appendEditLedger','getNerveState',
    'saveNerveState','createNoteInFolder','exportPlainTextAs','resolveDroppedFile',
    'resolveDroppedFilePaths','watchActiveFile','unwatchActiveFile','openExternal','openPath',
    'revealPath','showInFileExplorer',
    'getScrapDir','searchScraps','searchScrapsSemantic','scrapFilterOptions','semanticStatus',
    'semanticUpdate','cancelSemanticUpdate',
    'detectLLMProvider','fetchModels','queryLLMAsync','queryDecisionAsync','cancelLLMRequest',
    'autocompleteAsync','getGhostStatus','installGhostAsync','cancelGhostInstall','removeGhost',
    'getDecisionStatus','installDecisionAsync','cancelDecisionInstall','removeDecision',
    'getLiteStatus','installLiteAsync','cancelLiteInstall','removeLite','removeDiagram',
    'queryVisionAsync','generateImageAsync','processDroppedMedia','checkAppUpdate','saveAsset',
    'importAssetFile','copyPNGToClipboard','loadImageDrawing','saveImageDrawing',
    'runCommandFilter','runCommandFilterAsync','cancelCommandFilter','generateCliCommandAsync',
    'getAvailableSkillsJSON','getSkillInstruction','getPiiModelStatus','installPiiFilterAsync',
    'cancelPiiFilterInstall','removePiiFilter','extractPiiSpans',
    'setIMEMode','retypeWithImeAsync','printPreview','printPickPdfPath','printSavePdf',
    'printPreviewClose','printSystem',
    'approvePty','ptyAvailablePresets','ptyClose','ptyDetectGate','ptyPickFolder',
    'ptyPrepareWorktree','ptyRecentSessions','ptyRename','ptyResize','ptySleep','ptyStart',
    'ptyStartWithOptions','ptySuggestDirs','ptyWrite',
    'getSpeechStatus','prefetchSpeechModel','installSpeechPartAsync','cancelSpeechInstall',
    'removeSpeechPart','pickFilePath','validateWhisperModelFile','transcribeAudioAsync',
    'transcribeVoiceCache','retryVoiceCacheAsync','listVoiceCaches','keepVoiceCache',
    'discardVoiceCache','discardAllVoiceCaches','meetingRecordingSupported',
    'checkMeetingAudioAsync','startMeetingRecording','stopMeetingRecordingAsync',
    'splitMeetingRecordingAsync','abortMeetingRecording',
    'listPlugins','openPluginsFolder','evaluatePluginLoad','approvePlugin','revokePlugin',
    'setPluginDevMode','approveProgram','saveQcThemeCache',
    'uiReady','ptyHistory','runProgramAsync','getPolicyAuditLog'
  ]);

  const DEFAULT_TIMEOUT_MS = 30000, EXT = 300000;
  const DEFAULT_METHOD_TIMEOUTS = Object.freeze({
    saveFileAs: 0, exportPlainTextAs: 0, openFile: 0, openFolder: 0,
    pickFilePath: 0, ptyPickFolder: 0, printPickPdfPath: 0, printSystem: 0,
    printPreview: EXT, printSavePdf: EXT, semanticUpdate: EXT, transcribeVoiceCache: EXT
  });

  const hasOwn = Object.prototype.hasOwnProperty;
  const isFn = (v) => typeof v === 'function';
  const isObj = (v) => !!(v && typeof v === 'object');
  const INSTALL_FIELDS = ' reqId stage state done total message';
  const TOPIC_ARGS = {
    'llm:result': '__onLLMResult reqId result error',
    'llm:decisionResult': '__onLLMDecisionResult reqId choiceId reason by ok',
    'autocomplete:result': '__onAutocompleteResult reqId suggestion error',
    'ghost:install': '__onGhostInstall' + INSTALL_FIELDS,
    'decision:install': '__onDecisionInstall' + INSTALL_FIELDS,
    'lite:install': '__onLiteInstall' + INSTALL_FIELDS,
    'pii:install': '__onPiiInstall' + INSTALL_FIELDS,
    'cli:result': '__onCliFilterResult reqId result error',
    'cli:command': '__onCliCommandGenerated reqId command error validation',
    'semantic:progress': '__semanticProgress filesDone filesTotal chunksDone chunksTotal',
    'ime:retype': '__onImeRetypeResult reqId error',
    'meeting:check': '__onMeetingAudioCheck reqId json',
    'media:dropped': '__onDroppedMedia reqId text error',
    'speech:install': '__onSpeechInstall reqId state done total message code',
    'window:restored': '__onWindowRestored',
    'pty:data': '__onPtyData id b64',
    'pty:exit': '__onPtyExit id code error'
  };
  const TOPIC_PAYLOAD = {
    'meeting:fault': '__onMeetingFault',
    'scrap:appended': 'onScrapAppended',
    'config:changed': '__onConfigChanged'
  };

  function parseIncomingMessage(raw) {
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (_) { return null; }
    }
    return isObj(raw) ? raw : null;
  }

  function dispatchBuiltinTopic(win, topic, payload, webview) {
    if (!win) return;
    const p = isObj(payload) ? payload : {};
    if (hasOwn.call(TOPIC_ARGS, topic)) {
      const [fnName, ...fields] = TOPIC_ARGS[topic].split(' ');
      if (isFn(win[fnName])) win[fnName].apply(win, fields.map((k) => p[k]));
      return;
    }
    if (hasOwn.call(TOPIC_PAYLOAD, topic)) {
      const fn = win[TOPIC_PAYLOAD[topic]];
      if (isFn(fn)) fn.call(win, p);
      return;
    }
    const post = (m) => { try { (webview || win.chrome?.webview)?.postMessage(m); } catch (_) {} };
    switch (topic) {
      case 'file:changed':
        if (isFn(win.__onDiskTextSeen)) win.__onDiskTextSeen(p.path, p);
        break;
      case 'host:openFile':
        if (isFn(win.__onHostOpenFile)) win.__onHostOpenFile(p);
        else if (isFn(win.onScrapAppended)) {
          win.onScrapAppended({ filePath: p.filePath || p.path || '', fileName: p.fileName || p.title || '', ...p });
        }
        break;
      case 'host:flushSession': {
        const isClose = p.close === true;
        const hideToken = !isClose && p.hide === true && Number.isSafeInteger(p.token) && p.token > 0 ? p.token : 0;
        const sendAck = () => { if (isClose || hideToken) post(isClose ? { __host_close_ack: true } : { __host_hide_ack: true, token: hideToken }); };
        if (isFn(win.__sykiBeforeQuit)) {
          let res;
          try { res = win.__sykiBeforeQuit(p); } catch (_) { sendAck(); break; }
          if (isClose || hideToken) Promise.resolve(res).then(sendAck, sendAck);
        } else sendAck();
        break;
      }
      case 'host:trimMemory': {
        const tok = Number.isSafeInteger(p.token) && p.token > 0 ? p.token : 0;
        const ack = () => post(tok ? { __host_trim_ack: true, token: tok } : { __host_trim_ack: true });
        const trimBackend = () => {
          if (isFn(win.backend?.trimMemory)) {
            try { return Promise.resolve(win.backend.trimMemory()).then(ack, ack); } catch (_) {}
          }
          ack();
        };
        if (isFn(win.__sykiTrimMemory)) {
          let r;
          try { r = win.__sykiTrimMemory(p); } catch (_) { trimBackend(); break; }
          r?.then ? r.then(trimBackend, trimBackend) : trimBackend();
        } else trimBackend();
        break;
      }
      case 'semantic:idleProgress':
      case 'semantic:idleComplete':
        if (isFn(win.__onSemanticIdleProgress)) {
          const done = topic === 'semantic:idleComplete';
          win.__onSemanticIdleProgress({
            running: done ? false : !!p.running,
            filesDone: p.filesDone || (done ? p.files : 0) || 0,
            filesTotal: p.filesTotal || (done ? p.files : 0) || 0,
            updated: done ? p.updated !== false : p.updated === true,
            cancelled: !!p.cancelled,
            completed: done || p.completed === true || p.running === false
          });
        }
        break;
      case 'voice:result':
        if (isFn(win.__onVoiceResult)) {
          win.__onVoiceResult(p.reqId, p.text, p.error, p.cachePath, p.refineErr, {
            noSpeech: !!p.noSpeech,
            errorCode: p.errorCode || '',
            refineErrorCode: p.refineErrorCode || '',
            refineApplied: p.refineApplied === true
          });
        }
        break;
    }
  }

  function resolveCallTimeoutMs(method, args, defaultTimeoutMs, customResolver) {
    if (typeof customResolver === 'function') {
      const custom = Number(customResolver(method, args, defaultTimeoutMs));
      if (Number.isFinite(custom) && custom > 0) return custom;
    }
    if (method !== 'transcribeVoiceCache') return defaultTimeoutMs;
    let cfg = args && args.length > 1 ? args[1] : null;
    if (typeof cfg === 'string') {
      try { cfg = JSON.parse(cfg); } catch (_) { cfg = null; }
    }
    const n = cfg && typeof cfg === 'object' ? Number(cfg.timeout) : 0;
    const baseSec = Number.isFinite(n) && n > 0 ? n : 300;
    return Math.max(defaultTimeoutMs, Math.ceil(baseSec * 1000) + 30000);
  }

  function createPostMessageBackendProxy(options) {
    const opts = options || {};
    const targetWindow = opts.targetWindow !== undefined
      ? opts.targetWindow
      : (typeof global !== 'undefined' && global.window ? global.window : global);
    const webview = opts.webview !== undefined ? opts.webview : (targetWindow?.chrome?.webview || null);
    const rawDefault = Number(opts.timeoutMs);
    const defaultTimeoutMs = Number.isFinite(rawDefault) && rawDefault > 0 ? rawDefault : DEFAULT_TIMEOUT_MS;
    const customTimeouts = isObj(opts.methodTimeouts) ? opts.methodTimeouts : null;

    function resolveMethodTimeoutMs(method) {
      const raw = customTimeouts && hasOwn.call(customTimeouts, method) && customTimeouts[method] !== undefined
        ? customTimeouts[method]
        : (hasOwn.call(DEFAULT_METHOD_TIMEOUTS, method) ? DEFAULT_METHOD_TIMEOUTS[method] : defaultTimeoutMs);
      if (raw === null) return 0;
      const num = Number(raw);
      return Number.isFinite(num) ? (num > 0 ? num : 0) : defaultTimeoutMs;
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
        if (isObj(msg.result)) {
          err.detail = msg.result;
          if (msg.result.code !== undefined) err.code = msg.result.code;
        }
        entry.reject(err);
      } else entry.resolve(msg.result);
    }

    function handleEvent(topic, payload) {
      dispatchBuiltinTopic(targetWindow, topic, payload, webview);
      const set = listeners.get(topic);
      if (!set || set.size === 0) return;
      for (const fn of Array.from(set)) {
        try { fn(payload); } catch (err) {
          if (typeof console !== 'undefined' && console.error) console.error('[backend_proxy] event listener failed for ' + topic + ':', err);
        }
      }
    }

    function onMessage(ev) {
      if (disposed) return;
      const msg = parseIncomingMessage(ev && ev.data);
      if (!msg) return;
      if (msg.id !== undefined && msg.id !== null) return settlePending(String(msg.id), msg);
      if (typeof msg.topic === 'string') handleEvent(msg.topic, msg.payload);
    }

    if (isFn(webview?.addEventListener)) webview.addEventListener('message', onMessage);

    function callMethod(method, args) {
      if (disposed) return Promise.reject(new Error('backend proxy disposed'));
      const preload = targetWindow?.__sykiPreload;
      if (preload && args.length === 0) {
        if (method === 'getConfig' && typeof preload.config === 'string') {
          const v = preload.config; preload.config = null; return Promise.resolve(v);
        }
        if (method === 'getSession' && (typeof preload.session === 'string' || isObj(preload.session))) {
          const v = preload.session; preload.session = null; return Promise.resolve(v);
        }
        if (method === 'getPlatformCapabilities' && isObj(preload.caps)) {
          const v = preload.caps; preload.caps = null; return Promise.resolve(v);
        }
      }
      if (!isFn(webview?.postMessage)) {
        return Promise.reject(new Error('WebView2 postMessage bridge unavailable'));
      }
      const params = args.length ? Array.prototype.slice.call(args) : {};
      const baseTimeoutMs = resolveMethodTimeoutMs(method);
      const callTimeoutMs = resolveCallTimeoutMs(method, args, baseTimeoutMs, opts.resolveTimeoutMs);
      return sendRpc(method, (id) => webview.postMessage({ id, method, params }), callTimeoutMs);
    }

    function sendRpc(method, dispatchFn, callTimeoutMs) {
      const id = String(nextSeq++);
      const effectiveTimeoutMs = (typeof callTimeoutMs === 'number' && callTimeoutMs >= 0) ? callTimeoutMs : resolveMethodTimeoutMs(method);
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null };
        if (effectiveTimeoutMs > 0) {
          entry.timer = setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            reject(new Error(`RPC timeout after ${effectiveTimeoutMs}ms: ${method}`));
          }, effectiveTimeoutMs);
        }
        pending.set(id, entry);
        try { dispatchFn(id); } catch (err) {
          pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          reject(err);
        }
      });
    }

    const proxy = {
      onEvent(topic, fn) {
        if (typeof topic !== 'string' || !isFn(fn)) return () => {};
        let set = listeners.get(topic);
        if (!set) { set = new Set(); listeners.set(topic, set); }
        set.add(fn);
        return () => { set.delete(fn); if (set.size === 0) listeners.delete(topic); };
      },
      __dispose() {
        if (disposed) return;
        disposed = true;
        if (isFn(webview?.removeEventListener)) webview.removeEventListener('message', onMessage);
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
      : targetWindow?.__sykiSupportedRpcMethods;
    const supportedSet = Array.isArray(declaredMethods)
      ? new Set(declaredMethods.filter((m) => typeof m === 'string'))
      : null;

    for (const method of KEPT_METHODS) {
      if (supportedSet && !supportedSet.has(method)) continue;
      proxy[method] = function () { return callMethod(method, arguments); };
    }

    if (!supportedSet || supportedSet.has('resolveDroppedFilePaths')) {
      proxy.resolveDroppedFilePaths = function (files) {
        if (disposed) return Promise.reject(new Error('backend proxy disposed'));
        const list = files ? Array.from(files) : [];
        if (list.length === 0 || !isFn(webview?.postMessageWithAdditionalObjects)) {
          return Promise.resolve([]);
        }
        return sendRpc('resolveDroppedFilePaths', (id) => {
          webview.postMessageWithAdditionalObjects({ id, method: 'resolveDroppedFilePaths', params: [] }, list);
        });
      };
    }

    return proxy;
  }

  const api = { createPostMessageBackendProxy, KEPT_METHODS, DEFAULT_METHOD_TIMEOUTS, resolveCallTimeoutMs };
  if (global) global.SykiBackendProxy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (global && !global.backend && isFn(global.chrome?.webview?.postMessage)) {
    global.backend = createPostMessageBackendProxy({ targetWindow: global, webview: global.chrome.webview });
  }
})(typeof window !== 'undefined' ? window : globalThis);
