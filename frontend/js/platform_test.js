// Unit tests for platform.js (SykiPlatform detection via userAgentData.platform,
// navigator.userAgent fallback, isWindows exposure, and missing navigator safety).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const platformSource = fs.readFileSync(path.join(__dirname, 'platform.js'), 'utf8');

function loadPlatform(env) {
  const win = {};
  const sandbox = { window: win };
  if (env && Object.prototype.hasOwnProperty.call(env, 'navigator')) {
    sandbox.navigator = env.navigator;
  }
  vm.runInNewContext(platformSource, sandbox, { filename: 'platform.js' });
  return win.SykiPlatform;
}

(function testUserAgentDataMacTakesPrecedence() {
  const p = loadPlatform({
    navigator: {
      userAgentData: { platform: 'macOS' },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'
    }
  });
  assert.strictEqual(p.isMac, true);
  assert.strictEqual(p.isWindows, false);
  assert.strictEqual(p.modLabel, 'Cmd');
  assert.strictEqual(p.altLabel, 'Option');
  assert.strictEqual(p.isModKey({ metaKey: true, ctrlKey: false }), true);
  assert.strictEqual(p.isModKey({ metaKey: false, ctrlKey: true }), false);
})();

(function testUserAgentDataWindowsTakesPrecedence() {
  const p = loadPlatform({
    navigator: {
      userAgentData: { platform: 'Windows' },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    }
  });
  assert.strictEqual(p.isMac, false);
  assert.strictEqual(p.isWindows, true);
  assert.strictEqual(p.modLabel, 'Ctrl');
  assert.strictEqual(p.altLabel, 'Alt');
  assert.strictEqual(p.isModKey({ metaKey: true, ctrlKey: false }), false);
  assert.strictEqual(p.isModKey({ metaKey: false, ctrlKey: true }), true);
})();

(function testUserAgentDataLinux() {
  const p = loadPlatform({
    navigator: {
      userAgentData: { platform: 'Linux' },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)'
    }
  });
  assert.strictEqual(p.isMac, false);
  assert.strictEqual(p.isWindows, false);
  assert.strictEqual(p.modLabel, 'Ctrl');
  assert.strictEqual(p.altLabel, 'Alt');
})();

(function testUserAgentFallbackWhenUserAgentDataAbsent() {
  const mac = loadPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'
    }
  });
  assert.strictEqual(mac.isMac, true);
  assert.strictEqual(mac.isWindows, false);
  assert.strictEqual(mac.modLabel, 'Cmd');
  assert.strictEqual(mac.altLabel, 'Option');

  const ipod = loadPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)'
    }
  });
  assert.strictEqual(ipod.isMac, true);
  assert.strictEqual(ipod.isWindows, false);

  const win = loadPlatform({
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    }
  });
  assert.strictEqual(win.isMac, false);
  assert.strictEqual(win.isWindows, true);
  assert.strictEqual(win.modLabel, 'Ctrl');
  assert.strictEqual(win.altLabel, 'Alt');
})();

(function testEmptyUserAgentDataPlatformFallsBackToUserAgent() {
  const mac = loadPlatform({
    navigator: {
      userAgentData: { platform: '' },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    }
  });
  assert.strictEqual(mac.isMac, true);
  assert.strictEqual(mac.isWindows, false);

  const win = loadPlatform({
    navigator: {
      userAgentData: { platform: '' },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    }
  });
  assert.strictEqual(win.isMac, false);
  assert.strictEqual(win.isWindows, true);
})();

(function testMissingNavigatorDoesNotThrow() {
  const p = loadPlatform({});
  assert.strictEqual(p.isMac, false);
  assert.strictEqual(p.isWindows, false);
  assert.strictEqual(p.modLabel, 'Ctrl');
  assert.strictEqual(p.altLabel, 'Alt');
  assert.strictEqual(p.isModKey(null), false);
  assert.strictEqual(p.codeLetter({ code: 'KeyT' }), 'T');
  assert.strictEqual(p.codeLetter({ code: 'Digit1' }), '');
  assert.strictEqual(p.codeDigit({ code: 'Digit3' }), '3');
  assert.strictEqual(p.codeDigit({ code: 'Numpad7' }), '7');
  assert.strictEqual(p.codeDigit({ code: 'KeyA' }), '');
})();

(function testGetMeasureCanvasCtx() {
  // Absent Canvas constructors returns null without probing document
  let createCalls = 0;
  const noCanvasGlobal = {
    document: {
      createElement() { createCalls++; return null; }
    }
  };
  const p = loadPlatform({});
  assert.strictEqual(p.getMeasureCanvasCtx(noCanvasGlobal), null);
  assert.strictEqual(createCalls, 0);

  // HTMLCanvasElement + document.createElement('canvas') creates 1x1 canvas and caches per document
  const fakeCtx = { measureText(s) { return { width: s.length * 8 }; } };
  let createdCanvas = null;
  let canvasCount = 0;
  const docA = {
    createElement(tag) {
      if (tag !== 'canvas') return null;
      canvasCount++;
      createdCanvas = {
        width: 0,
        height: 0,
        getContext(kind) { return kind === '2d' ? fakeCtx : null; }
      };
      return createdCanvas;
    }
  };
  const browserGlobal = {
    HTMLCanvasElement: function () {},
    document: docA
  };
  assert.strictEqual(p.getMeasureCanvasCtx(browserGlobal), fakeCtx);
  assert.strictEqual(createdCanvas.width, 1);
  assert.strictEqual(createdCanvas.height, 1);
  assert.strictEqual(canvasCount, 1);
  assert.strictEqual(browserGlobal.__sykiMeasureCanvas.doc, docA);
  assert.strictEqual(browserGlobal.__sykiMeasureCanvas.ctx, fakeCtx);
  // Second call on same document uses cache
  assert.strictEqual(p.getMeasureCanvasCtx(browserGlobal), fakeCtx);
  assert.strictEqual(canvasCount, 1);

  // Switching document invalidates cache
  const fakeCtxB = { measureText(s) { return { width: s.length * 9 }; } };
  browserGlobal.document = {
    createElement() {
      return { getContext() { return fakeCtxB; } };
    }
  };
  assert.strictEqual(p.getMeasureCanvasCtx(browserGlobal), fakeCtxB);

  // OffscreenCanvas fallback when document canvas is unavailable
  const offCtx = { measureText(s) { return { width: s.length * 7 }; } };
  const offGlobal = {
    OffscreenCanvas: function (w, h) {
      this.width = w;
      this.height = h;
      this.getContext = function (kind) { return kind === '2d' ? offCtx : null; };
    }
  };
  assert.strictEqual(p.getMeasureCanvasCtx(offGlobal), offCtx);
  assert.strictEqual(offGlobal.__sykiMeasureCanvas.ctx, offCtx);
})();

(function testDetectFlowDirection() {
  const p = loadPlatform('Windows');
  assert.strictEqual(p.detectFlowDirection('flowchart TD\n  A --> B'), 'TD');
  assert.strictEqual(p.detectFlowDirection('graph TB\n  A --> B'), 'TD');
  assert.strictEqual(p.detectFlowDirection('flowchart LR\n  A --> B'), 'LR');
  assert.strictEqual(p.detectFlowDirection('flowchart RL\n  A --> B'), 'RL');
  assert.strictEqual(p.detectFlowDirection('graph BT\n  A --> B'), 'BT');
  assert.strictEqual(p.detectFlowDirection('flowchart\n  A --> B'), 'TD');
  assert.strictEqual(p.detectFlowDirection('---\ntitle: Demo\n---\n%% comment\nflowchart LR\n  A --> B'), 'LR');
  assert.strictEqual(p.detectFlowDirection('sequenceDiagram\n  A->>B: hi'), null);
  assert.strictEqual(p.detectFlowDirection(''), null);
})();

(function testGetBottomLayout() {
  const p = loadPlatform('Windows');
  const fakeLayout = { register() {} };
  assert.strictEqual(p.getBottomLayout({ ChromeOverlay: { bottomLayout: fakeLayout } }), fakeLayout);
  assert.strictEqual(p.getBottomLayout({ window: { ChromeOverlay: { bottomLayout: fakeLayout } } }), fakeLayout);
  assert.strictEqual(p.getBottomLayout({}), null);
})();

(function testResolvePreflightReasonCodeKeys() {
  const p = loadPlatform('Windows');
  const customKeys = { custom_code: 'customKey' };
  assert.strictEqual(p.resolvePreflightReasonCodeKeys({ VoiceProfiles: { PREFLIGHT_REASON_CODE_KEYS: customKeys } }), customKeys);
  assert.strictEqual(Object.keys(p.resolvePreflightReasonCodeKeys({})).length, 0);
  const direct = require('./platform.js');
  const fallbackKeys = direct.resolvePreflightReasonCodeKeys({});
  assert.strictEqual(typeof fallbackKeys, 'object');
  assert.ok(Object.keys(fallbackKeys).length > 0, 'CommonJS fallback should load VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS');
})();

(function testDefaultTranslateAndFormatBytes() {
  const p = loadPlatform({});
  assert.strictEqual(p.defaultTranslate('plainKey'), 'plainKey');
  assert.strictEqual(p.defaultTranslate(null), '');
  assert.strictEqual(p.defaultTranslate('hello {name} ({count}) {name}', { name: 'syki', count: 2 }), 'hello syki (2) syki');

  // Default formatBytes (no GB, 1-decimal MB)
  assert.strictEqual(p.formatBytes(0), '0 B');
  assert.strictEqual(p.formatBytes(null), '0 B');
  assert.strictEqual(p.formatBytes(512), '512 B');
  assert.strictEqual(p.formatBytes(2048), '2 KB');
  assert.strictEqual(p.formatBytes(171840224), '163.9 MB');
  assert.strictEqual(p.formatBytes(2 * 1024 ** 3), '2048.0 MB');

  // Optional GB + 1-decimal MB (semantic_settings style)
  assert.strictEqual(p.formatBytes(3355443, { includeGb: true, mbDecimals: 1 }), '3.2 MB');
  assert.strictEqual(p.formatBytes(5 * 1024 ** 3, { includeGb: true, mbDecimals: 1 }), '5.0 GB');

  // Optional GB + integer MB (speech_settings style)
  assert.strictEqual(p.formatBytes(8573270, { includeGb: true, mbDecimals: 0 }), '8 MB');
  assert.strictEqual(p.formatBytes(537819875, { includeGb: true, mbDecimals: 0 }), '513 MB');
  assert.strictEqual(p.formatBytes(1519521155, { includeGb: true, mbDecimals: 0 }), '1.4 GB');
})();

(function testNoFirstPartyNavigatorPlatformReads() {
  const files = ['platform.js', 'file_anchor.js', 'search_workbench.js', 'app.js'];
  for (const name of files) {
    const src = fs.readFileSync(path.join(__dirname, name), 'utf8');
    assert.strictEqual(
      /\bnavigator\.platform\b/.test(src),
      false,
      `${name} must not read deprecated navigator.platform`
    );
  }
})();

(function testToBase26Label() {
  const p = loadPlatform('Windows');
  assert.strictEqual(p.toBase26Label(0), 'A');
  assert.strictEqual(p.toBase26Label(1), 'B');
  assert.strictEqual(p.toBase26Label(25), 'Z');
  assert.strictEqual(p.toBase26Label(26), 'AA');
  assert.strictEqual(p.toBase26Label(27), 'AB');
  assert.strictEqual(p.toBase26Label(701), 'ZZ');
  assert.strictEqual(p.toBase26Label(702), 'AAA');
  assert.strictEqual(p.toBase26Label(2.9), 'C');
  assert.strictEqual(p.toBase26Label(-1), '');
  assert.strictEqual(p.toBase26Label(NaN), '');
  assert.strictEqual(p.toBase26Label(Infinity), '');
  assert.strictEqual(p.toBase26Label(undefined), '');
  assert.strictEqual(p.toBase26Label('invalid'), '');
})();

console.log('platform_test.js: all assertions passed');
