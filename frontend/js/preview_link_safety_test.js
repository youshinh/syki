const { readAppSources } = require('../../tests/helpers/source_extract');
// Regression tests for the preview link click handler in frontend/js/app.js.
// Verifies that UNC, mixed-slash UNC, Win32/NT device, NUL-byte, ADS, remote file://,
// and percent-encoded UNC targets never reach window.backend.readFileByPath or openExternal,
// while valid local paths and file:/// or file://localhost/ URLs continue to open in tabs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_JS_PATH = path.join(REPO_ROOT, 'frontend', 'js', 'app.js');
const appSrc = readAppSources(path.dirname(APP_JS_PATH));

// Extract isUnsafePreviewLocalPath and the [previewPane, secondaryPreviewPane] click listener from app.js
const startMarker = '  function isUnsafePreviewLocalPath(p) {';
const endMarker = '\n  // The printer button of the preview.';
const startIdx = appSrc.indexOf(startMarker);
const endIdx = appSrc.indexOf(endMarker, startIdx);
assert.ok(startIdx !== -1 && endIdx !== -1, 'failed to locate preview click handler block in app.js');
const handlerBlock = appSrc.slice(startIdx, endIdx);

// Load file_anchor.js to provide global.FileAnchor.isUnsafeLocalPath
global.window = global;
global.document = {
  documentElement: { lang: 'en' },
  getElementById: () => null,
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, querySelector: () => null }),
  head: { appendChild() {} },
  body: { appendChild() {} },
  addEventListener: () => {}
};
global.backend = {};
require('./file_anchor.js');
assert.strictEqual(typeof global.FileAnchor.isUnsafeLocalPath, 'function');

function buildHarness(options = {}) {
  const listeners = new Map();
  function makePane(id) {
    return {
      id,
      addEventListener(type, fn) {
        listeners.set(id + ':' + type, fn);
      }
    };
  }
  const previewPane = makePane('preview-pane');
  const secondaryPreviewPane = makePane('secondary-preview-pane');

  const calls = [];
  const createdTabs = [];
  let activeTab = options.activeTab || null;

  const sandboxWindow = {
    FileAnchor: options.withFileAnchor === false ? undefined : global.FileAnchor,
    backend: {
      readFileByPath: async (p) => {
        calls.push({ fn: 'readFileByPath', args: [p] });
        return { title: 'note.md', content: '# ok', path: p, encoding: 'UTF-8' };
      },
      openExternal: (url) => {
        calls.push({ fn: 'openExternal', args: [url] });
      }
    },
    open: (url) => {
      calls.push({ fn: 'window.open', args: [url] });
    }
  };

  const ctx = vm.createContext({
    window: sandboxWindow,
    previewPane,
    secondaryPreviewPane,
    getActiveTab: () => activeTab,
    createTab: (title, content, filePath, encoding) => {
      createdTabs.push({ title, content, filePath, encoding });
    },
    console
  });

  vm.runInContext(handlerBlock, ctx, { filename: 'app.js (preview click handler)' });

  async function clickLink(href, paneId = 'preview-pane') {
    const handler = listeners.get(paneId + ':click');
    assert.strictEqual(typeof handler, 'function', `click listener missing for ${paneId}`);
    let prevented = false;
    const linkEl = {
      href,
      getAttribute(name) {
        return name === 'href' ? href : null;
      }
    };
    const evt = {
      preventDefault() { prevented = true; },
      target: {
        closest(sel) {
          return sel === 'a' ? linkEl : null;
        }
      }
    };
    await handler(evt);
    return { prevented };
  }

  return {
    calls,
    createdTabs,
    clickLink,
    setActiveTab(tab) { activeTab = tab; }
  };
}

(async () => {
  // 1. Primary regression: clicking [Open Doc](//127.0.0.1/syki_unc_marker/doc.md) in #preview-pane
  // must NEVER call window.backend.readFileByPath or openExternal.
  for (const withFileAnchor of [true, false]) {
    const h = buildHarness({ withFileAnchor });
    const MARKER_PATH = '//127.0.0.1/syki_unc_marker/doc.md';
    const { prevented } = await h.clickLink(MARKER_PATH, 'preview-pane');
    assert.strictEqual(prevented, true);
    assert.strictEqual(
      h.calls.some((c) => c.fn === 'readFileByPath'),
      false,
      `readFileByPath must not be called for ${MARKER_PATH} (withFileAnchor=${withFileAnchor})`
    );
    assert.strictEqual(
      h.calls.length,
      0,
      `no backend call (including openExternal) allowed for ${MARKER_PATH}, got: ${JSON.stringify(h.calls)}`
    );
  }

  // 2. All unsafe local/UNC/device/ADS/file:// variants must be blocked in both panes
  const unsafeTargets = [
    '//127.0.0.1/syki_unc_marker/doc.md',
    '\\\\host\\share\\doc.md',
    '/\\host/share/doc.md',
    '\\/host/share/doc.md',
    '\\\\?\\C:\\doc.md',
    '\\\\.\\pipe\\test',
    '\\??\\C:\\doc.md',
    'C:\\doc.md:stream',
    'C:\\notes\\doc\0.md',
    'file://127.0.0.1/share/a.md',
    'file://host/share/a.md',
    'file://///host/share/a.md',
    'file://\\\\host\\share\\a.md',
    '%5c%5chost/share/a.md',
    '%2f%2f127.0.0.1/share/a.md',
    'file:///%5c%5chost/share/a.md',
    'file://localhost///host/share/a.md',
    'javascript:alert(1)'
  ];

  for (const paneId of ['preview-pane', 'secondary-preview-pane']) {
    const h = buildHarness({ activeTab: { path: 'C:\\notes\\index.md' } });
    for (const target of unsafeTargets) {
      h.calls.length = 0;
      await h.clickLink(target, paneId);
      assert.strictEqual(
        h.calls.length,
        0,
        `${paneId} must reject ${JSON.stringify(target)} without calling readFileByPath or openExternal, got: ${JSON.stringify(h.calls)}`
      );
    }
  }

  // 3. Relative link inside a tab with an unsafe UNC curTab.path must also be rejected
  {
    const h = buildHarness({ activeTab: { path: '\\\\127.0.0.1\\share\\index.md' } });
    await h.clickLink('./sub/b.md', 'preview-pane');
    assert.strictEqual(h.calls.length, 0, 'relative link resolved against UNC tab path must be rejected');
  }

  // 4. Valid local paths, relative note links, and local file:// URLs must still open in tabs
  {
    const h = buildHarness({ activeTab: { path: 'C:\\notes\\index.md' } });

    const validCases = [
      ['C:\\notes\\a.md', 'C:\\notes\\a.md'],
      ['./sub/b.md', 'C:\\notes\\.\\sub\\b.md'],
      ['file:///C:/notes/a.md', 'C:/notes/a.md'],
      ['file://localhost/C:/notes/a.md', 'C:/notes/a.md'],
      ['file:///C:/notes/my%20note.md', 'C:/notes/my note.md']
    ];

    for (const [href, expectedPath] of validCases) {
      h.calls.length = 0;
      h.createdTabs.length = 0;
      await h.clickLink(href, 'preview-pane');
      assert.deepStrictEqual(
        h.calls,
        [{ fn: 'readFileByPath', args: [expectedPath] }],
        `expected ${href} to call readFileByPath(${expectedPath})`
      );
      assert.strictEqual(h.createdTabs.length, 1, `expected tab to open for ${href}`);
    }
  }

  // 5. External HTTP/HTTPS/VSCode links still open via openExternal
  {
    const h = buildHarness();
    for (const url of ['https://example.com', 'http://example.com/a', 'vscode://file/C:/notes/a.md:1']) {
      h.calls.length = 0;
      await h.clickLink(url, 'preview-pane');
      assert.deepStrictEqual(h.calls, [{ fn: 'openExternal', args: [url] }]);
    }
  }

  console.log('preview_link_safety_test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
