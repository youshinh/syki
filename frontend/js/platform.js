// syki::sok Shared Platform Info
// -----------------------------------------------------------------------------
// app.js keeps its own `isMac` as a private const inside its IIFE, so files that
// live outside that closure (task_manager.js, etc.)
// previously had no reliable way to branch on platform and ended up hardcoding
// Windows-flavored hints (e.g. "Alt+1..3", "Alt+T"). This file is loaded FIRST
// in index.html and exposes a small, read-only platform surface on
// `window.SykiPlatform` that every other frontend file can consult.
//
// Every consumer must degrade gracefully when `window.SykiPlatform` is
// undefined: the Node unit tests load modules standalone (no index.html, no script load
// order), so `window.SykiPlatform` simply won't exist there.
(function (global) {
  'use strict';

  // Read navigator.userAgentData.platform when available (Chromium/WebView2),
  // falling back to navigator.userAgent for WebKit/WKWebView/WebKitGTK or
  // standalone test harnesses where userAgentData is absent.
  function detectPlatformString() {
    if (typeof navigator === 'undefined' || !navigator) return '';
    var uaDataPlatform = navigator.userAgentData && typeof navigator.userAgentData.platform === 'string'
      ? navigator.userAgentData.platform
      : '';
    if (uaDataPlatform) return uaDataPlatform;
    return typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  }

  var platformString = detectPlatformString();
  var isMac = /Mac|iPhone|iPod|iPad/i.test(platformString);
  var isWindows = /win/i.test(platformString);

  // True when the platform's own "primary" modifier is held: Cmd on macOS,
  // Ctrl everywhere else. Deliberately does NOT fold Ctrl->Cmd on macOS (unlike
  // some of app.js's legacy shortcut-matching helpers) — this is for new call
  // sites that want an unambiguous, platform-correct single check.
  function isModKey(e) {
    if (!e) return false;
    return isMac ? !!e.metaKey : !!e.ctrlKey;
  }

  // Extracts the physical letter from a KeyboardEvent's `.code`, e.g.
  // 'KeyT' -> 'T'. Unlike `.key`, `.code` is unaffected by Option/Alt
  // composing a different character on macOS (Option+T -> key '†', code
  // still 'KeyT'). Returns '' when `code` isn't a letter key.
  function codeLetter(e) {
    var code = e && e.code;
    if (typeof code !== 'string' || code.slice(0, 3) !== 'Key' || code.length !== 4) return '';
    return code.slice(3);
  }

  // Extracts the physical digit from a KeyboardEvent's `.code`, e.g.
  // 'Digit1' -> '1', 'Numpad1' -> '1'. Same rationale as codeLetter(): on
  // macOS, Option+1/2/3 compose '¡'/'™'/'£' into `.key`, but `.code` still
  // reports the physical digit key. Returns '' when `code` isn't a digit key.
  function codeDigit(e) {
    var code = e && e.code;
    if (typeof code !== 'string') return '';
    if (code.slice(0, 5) === 'Digit' && code.length === 6) return code.slice(5);
    if (code.slice(0, 6) === 'Numpad' && code.length === 7 && code[6] >= '0' && code[6] <= '9') return code.slice(6);
    return '';
  }

  // Strict HTML escaper shared across boot and lazy modules.
  function escapeHtml(str) {
    if (str == null) return '';
    var s = String(str);
    if (!s) return '';
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Convert 0-based index to Excel-style base-26 label (0 -> 'A', 25 -> 'Z', 26 -> 'AA').
  // Returns '' for invalid or negative inputs.
  function toBase26Label(index) {
    var n = Number(index);
    if (!Number.isFinite(n) || n < 0) return '';
    n = Math.floor(n);
    var label = '';
    while (n >= 0) {
      label = String.fromCharCode(65 + (n % 26)) + label;
      n = Math.floor(n / 26) - 1;
    }
    return label;
  }

  // `//host/share/x.png`, `\\host\share\x.png`, mixed-slash UNC (`/\`, `\/`), and Windows
  // device-namespace prefixes (`\??\`, `\\?\`, `\\.\`) name a remote SMB share or Win32 device path.
  function isNetworkPath(p) {
    var trimmed = String(p || '').trim();
    return /^[\\/]{2}|^[\\/]\?\?[\\/]/.test(trimmed);
  }

  function hasParentTraversal(p) {
    return String(p || '').split(/[\\/]/).indexOf('..') !== -1;
  }

  // Normalized path key for deduplication and tab lookup: forward slashes, stripped Win32
  // extended-length prefixes, no trailing slash, and case-folded Windows drive/UNC paths.
  function normalizePathKey(p) {
    var key = String(p || '').replace(/\\/g, '/');
    if (/^\/\/\?\/UNC\//i.test(key)) key = '//' + key.slice(8);
    else if (key.slice(0, 4) === '//?/') key = key.slice(4);
    key = key.replace(/\/+$/, '');
    if (/^[A-Za-z]:\//.test(key) || key.indexOf('//') === 0) key = key.toLowerCase();
    return key;
  }

  // Resolves a relative or absolute file path + line number into a VS Code file URI.
  function resolveVscodeFileLink(cleanPath, line, normalizedBase) {
    var absPath = cleanPath;
    var isWindowsAbs = /^[a-zA-Z]:[\\\/]/.test(cleanPath);
    var isUnixAbs = cleanPath.charAt(0) === '/';
    if (!isWindowsAbs && !isUnixAbs && normalizedBase) {
      absPath = normalizedBase + '/' + cleanPath.replace(/\\/g, '/');
    }
    return {
      absPath: absPath,
      vscodeUri: 'vscode://file/' + absPath.replace(/\\/g, '/') + ':' + line
    };
  }

  // Normalizes Mermaid / syki-diagram flowchart direction ('auto' | 'TD' | 'LR').
  function normalizeFlowDirection(value) {
    var v = String(value || '').trim().toUpperCase();
    if (v === 'TD' || v === 'TB') return 'TD';
    if (v === 'LR') return 'LR';
    return 'auto';
  }

  // Detects Mermaid flowchart/graph direction ('TD' | 'LR' | 'RL' | 'BT' | null),
  // skipping YAML frontmatter and %% comment lines.
  function detectFlowDirection(src) {
    var lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    var inFm = false;
    for (var i = 0; i < lines.length; i++) {
      var tr = lines[i].trim();
      if (!tr) continue;
      if (i === 0 && tr === '---') { inFm = true; continue; }
      if (inFm) { if (tr === '---') inFm = false; continue; }
      if (tr.indexOf('%%') === 0) continue;
      var m = /^(?:flowchart|graph)\s+(TB|TD|BT|RL|LR)\b/i.exec(tr);
      if (m) {
        var d = m[1].toUpperCase();
        return (d === 'TB' || d === 'TD') ? 'TD' : d;
      }
      if (/^(?:flowchart|graph)\s*$/i.test(tr)) return 'TD';
      return null;
    }
    return null;
  }

  // Looks up ChromeOverlay.bottomLayout on the given window/global (returns null when unavailable).
  function getBottomLayout(targetGlobal) {
    var g = targetGlobal || global;
    var ov = (g && g.ChromeOverlay) || (g && g.window && g.window.ChromeOverlay) || (global && global.ChromeOverlay);
    return ov && ov.bottomLayout ? ov.bottomLayout : null;
  }

  // Looks up VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS (with CommonJS fallback for standalone Node tests).
  function resolvePreflightReasonCodeKeys(targetGlobal) {
    var g = targetGlobal || global;
    var vp = (g && g.VoiceProfiles) || (global && global.VoiceProfiles) || null;
    if (!vp && typeof require === 'function') {
      try { vp = require('./voice_profiles.js'); } catch (_) { vp = null; }
    }
    return (vp && vp.PREFLIGHT_REASON_CODE_KEYS) ? vp.PREFLIGHT_REASON_CODE_KEYS : {};
  }

  // Shared 1x1 Canvas 2D context for text width measurement (line_gutter.js, virtual_editor.js).
  // Only probes canvas when a browser Canvas constructor is present so Node DOM mocks that
  // ignore createElement tag names keep using their synchronous fallback.
  function getMeasureCanvasCtx(targetGlobal) {
    var g = targetGlobal || global;
    if (!g || (typeof g.HTMLCanvasElement !== 'function' && typeof g.OffscreenCanvas !== 'function')) {
      return null;
    }
    var shared = g.__sykiMeasureCanvas;
    if (shared && shared.doc === g.document && shared.ctx) {
      return shared.ctx;
    }
    var ctx = null;
    try {
      if (g.document && typeof g.document.createElement === 'function') {
        var c = g.document.createElement('canvas');
        if (c && typeof c.getContext === 'function') {
          c.width = 1;
          c.height = 1;
          var candidate = c.getContext('2d');
          if (candidate && typeof candidate.measureText === 'function') {
            ctx = candidate;
          }
        }
      }
      if (!ctx && typeof g.OffscreenCanvas === 'function') {
        var oc = new g.OffscreenCanvas(1, 1);
        var offscreenCandidate = oc && typeof oc.getContext === 'function' ? oc.getContext('2d') : null;
        if (offscreenCandidate && typeof offscreenCandidate.measureText === 'function') {
          ctx = offscreenCandidate;
        }
      }
    } catch (_) {
      ctx = null;
    }
    g.__sykiMeasureCanvas = { doc: g.document, ctx: ctx };
    return ctx;
  }

  function createFeatureRegistry() {
    var ls = [], by = Object.create(null), ic = null, lc = null, ps = Object.create(null);
    function run(fn, c) { if (typeof fn === 'function') try { fn(c); } catch (_) {} }
    function all(h, c) { for (var i = 0; i < ls.length; i++) run(ls[i][h], c); }
    return {
      register: function (f) {
        if (!f || typeof f !== 'object' || !f.id) return false;
        var id = String(f.id), i = by[id] ? ls.indexOf(by[id]) : -1;
        if (i >= 0) ls[i] = f; else ls.push(f);
        by[id] = f;
        if (ic) run(f.onInit, ic);
        if (lc) run(f.onLanguageChange, lc);
        for (var k = Object.keys(ps), j = 0; j < k.length; j++) run(f.onPaneMount, ps[k[j]]);
        return true;
      },
      unregister: function (id) {
        var k = String(id || ''), f = by[k];
        if (!f) return false;
        delete by[k];
        var i = ls.indexOf(f);
        if (i >= 0) ls.splice(i, 1);
        run(f.onDestroy, { id: k });
        return true;
      },
      emitInit: function (c) { all('onInit', ic = c || {}); },
      emitLanguageChange: function (c) { all('onLanguageChange', lc = c || {}); },
      emitPaneMount: function (c) { var x = c || {}; ps[String(x.paneId || 'default')] = x; all('onPaneMount', x); },
      emitDestroy: function (c) {
        for (var i = ls.length - 1, x = c || {}; i >= 0; i--) run(ls[i].onDestroy, x);
        ic = lc = null; ps = Object.create(null);
      },
      list: function () { return ls.map(function (f) { return f.id; }); },
      reset: function () { ls = []; by = Object.create(null); ic = lc = null; ps = Object.create(null); }
    };
  }

  var featureRegistry = global.SykiFeatureRegistry || createFeatureRegistry();

  // Fallback translator that substitutes `{key}` placeholders when no i18n function is supplied.
  function defaultTranslate(key, params) {
    var s = String(key || '');
    if (params && typeof params === 'object') {
      Object.keys(params).forEach(function (k) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      });
    }
    return s;
  }

  // 1024-based byte-size formatter shared across model lifecycle and settings views.
  // Options: { includeGb?: boolean (default false), mbDecimals?: number (default 1) }.
  function formatBytes(bytes, opts) {
    var n = Number(bytes) || 0;
    var o = opts && typeof opts === 'object' ? opts : {};
    var includeGb = !!o.includeGb;
    var mbDecimals = typeof o.mbDecimals === 'number' && o.mbDecimals >= 0 ? o.mbDecimals : 1;
    var kb = 1024;
    var mb = kb * 1024;
    var gb = mb * 1024;
    if (includeGb && n >= gb) return (n / gb).toFixed(1) + ' GB';
    if (n >= mb) {
      return (mbDecimals === 0 ? Math.round(n / mb) : (n / mb).toFixed(mbDecimals)) + ' MB';
    }
    if (n >= kb) return Math.round(n / kb) + ' KB';
    return n + ' B';
  }

  var api = {
    isMac: isMac,
    isWindows: isWindows,
    modLabel: isMac ? 'Cmd' : 'Ctrl',
    altLabel: isMac ? 'Option' : 'Alt',
    isModKey: isModKey,
    codeLetter: codeLetter,
    codeDigit: codeDigit,
    escapeHtml: escapeHtml,
    toBase26Label: toBase26Label,
    isNetworkPath: isNetworkPath,
    hasParentTraversal: hasParentTraversal,
    normalizePathKey: normalizePathKey,
    resolveVscodeFileLink: resolveVscodeFileLink,
    normalizeFlowDirection: normalizeFlowDirection,
    detectFlowDirection: detectFlowDirection,
    getBottomLayout: getBottomLayout,
    resolvePreflightReasonCodeKeys: resolvePreflightReasonCodeKeys,
    getMeasureCanvasCtx: getMeasureCanvasCtx,
    defaultTranslate: defaultTranslate,
    formatBytes: formatBytes,
    FeatureRegistry: featureRegistry
  };

  global.SykiPlatform = api;
  global.SykiFeatureRegistry = featureRegistry;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
