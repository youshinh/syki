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

(function testAppCurrentCommandOsDelegationAndFallbacks() {
  const appSource = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const match = appSource.match(/function currentCommandOs\(\) \{[\s\S]*?\n  \}/);
  assert.ok(match, 'currentCommandOs() must exist in app.js');

  function runCurrentCommandOs(env) {
    const sandbox = {
      platformCapabilities: env.platformCapabilities || {},
      isMac: !!env.isMac
    };
    if (Object.prototype.hasOwnProperty.call(env, 'window')) sandbox.window = env.window;
    if (Object.prototype.hasOwnProperty.call(env, 'navigator')) sandbox.navigator = env.navigator;
    return vm.runInNewContext(`${match[0]}; currentCommandOs();`, sandbox, { filename: 'app_currentCommandOs.js' });
  }

  // Delegates to window.SykiPlatform.isWindows when platformCapabilities.os is absent
  assert.strictEqual(
    runCurrentCommandOs({
      window: { SykiPlatform: { isWindows: true } },
      navigator: { userAgentData: { platform: 'Linux' }, userAgent: 'Linux' }
    }),
    'win'
  );
  assert.strictEqual(
    runCurrentCommandOs({
      window: { SykiPlatform: { isWindows: false } },
      navigator: { userAgentData: { platform: 'Windows' }, userAgent: 'Windows NT 10.0' }
    }),
    'unix'
  );

  // Falls back to navigator.userAgentData.platform when SykiPlatform is absent
  assert.strictEqual(
    runCurrentCommandOs({
      window: {},
      navigator: { userAgentData: { platform: 'Windows' }, userAgent: 'Linux' }
    }),
    'win'
  );
  assert.strictEqual(
    runCurrentCommandOs({
      window: {},
      navigator: { userAgentData: { platform: 'Linux' }, userAgent: 'Windows NT 10.0' }
    }),
    'unix'
  );

  // Falls back to navigator.userAgent when userAgentData is absent
  assert.strictEqual(
    runCurrentCommandOs({
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    }),
    'win'
  );

  // Safely defaults to unix when window and navigator are undefined
  assert.strictEqual(runCurrentCommandOs({}), 'unix');
})();

console.log('platform_test.js: all assertions passed');
