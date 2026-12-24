// Regression tests for the preview link click handler in frontend/js/app.js.
// Verifies that UNC, mixed-slash UNC, Win32/NT device, NUL-byte, ADS, remote file://,
// and percent-encoded UNC targets never reach window.backend.readFileByPath or openExternal,
// while valid local paths and file:/// or file://localhost/ URLs continue to open in tabs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createMockNode } = require('../../tests/helpers/mock_dom.js');
const { createTranslator } = require('../../tests/helpers/vm_harness.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_JS_PATH = path.join(REPO_ROOT, 'frontend', 'js', 'app.js');
const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');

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
  createElement: (tag) => createMockNode(tag),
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

  // 5. External HTTP/HTTPS/mailto/VSCode links still open via openExternal
  {
    const h = buildHarness();
    for (const url of ['https://example.com', 'http://example.com/a', 'mailto:user@example.com', 'vscode://file/C:/notes/a.md:1']) {
      h.calls.length = 0;
      await h.clickLink(url, 'preview-pane');
      assert.deepStrictEqual(h.calls, [{ fn: 'openExternal', args: [url] }]);
    }
  }

  // 5b. Failed readFileByPath must NEVER fall back to openExternal for local paths,
  // must block macOS/Windows executables and leading-dash flags from openPath,
  // and may route safe local non-executable files through openPath.
  {
    const listeners = new Map();
    const calls = [];
    const previewPane = {
      id: 'preview-pane',
      addEventListener(type, fn) { listeners.set(type, fn); }
    };
    const secondaryPreviewPane = {
      id: 'secondary-preview-pane',
      addEventListener() {}
    };
    const ctx = vm.createContext({
      window: {
        FileAnchor: global.FileAnchor,
        backend: {
          readFileByPath: async (p) => {
            calls.push({ fn: 'readFileByPath', args: [p] });
            throw new Error('cannot read directory or binary');
          },
          openExternal: (url) => {
            calls.push({ fn: 'openExternal', args: [url] });
          },
          openPath: (p, dir) => {
            calls.push({ fn: 'openPath', args: [p, dir] });
          }
        },
        open: (url) => {
          calls.push({ fn: 'window.open', args: [url] });
        }
      },
      previewPane,
      secondaryPreviewPane,
      getActiveTab: () => ({ path: '/Users/alice/notes/index.md' }),
      createTab: () => {},
      console: { warn() {} }
    });
    vm.runInContext(handlerBlock, ctx, { filename: 'app.js (preview fallback safety)' });

    const handler = listeners.get('click');
    async function clickPreview(href) {
      calls.length = 0;
      const linkEl = { href, getAttribute: (n) => (n === 'href' ? href : null) };
      await handler({
        preventDefault() {},
        target: { closest: (sel) => (sel === 'a' ? linkEl : null) }
      });
    }

    for (const blockedHref of [
      '/System/Applications/Calculator.app',
      '/System/Applications/Calculator.app/',
      './inert-marker.command',
      './inert-marker.sh',
      './inert-marker.scpt',
      './inert-marker.pkg',
      './inert-marker.dmg',
      './auto.workflow',
      '-a',
      '--args'
    ]) {
      await clickPreview(blockedHref);
      assert.strictEqual(
        calls.some((c) => c.fn === 'openExternal'),
        false,
        `preview fallback must NEVER call openExternal for ${blockedHref}, got: ${JSON.stringify(calls)}`
      );
      assert.strictEqual(
        calls.some((c) => c.fn === 'openPath'),
        false,
        `preview fallback must NEVER call openPath for ${blockedHref}, got: ${JSON.stringify(calls)}`
      );
    }

    // Safe non-executable local file routes to openPath (not openExternal)
    await clickPreview('./report.pdf');
    assert.strictEqual(calls.some((c) => c.fn === 'openExternal'), false);
    assert.deepStrictEqual(
      calls.filter((c) => c.fn === 'openPath'),
      [{ fn: 'openPath', args: ['./report.pdf', '/Users/alice/notes'] }]
    );
  }

  // Helper to extract a top-level function declaration from app.js by brace matching
  function extractFunctionSource(src, signature) {
    const start = src.indexOf(signature);
    assert.ok(start !== -1, `failed to locate ${signature} in app.js`);
    const braceStart = src.indexOf('{', start);
    assert.ok(braceStart !== -1, `failed to locate opening brace for ${signature}`);
    let depth = 0;
    let inStr = null;
    let escaped = false;
    for (let i = braceStart; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === inStr) {
          inStr = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        inStr = ch;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        const nl = src.indexOf('\n', i);
        i = nl === -1 ? src.length : nl;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        i = end === -1 ? src.length : end + 1;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`unterminated function body for ${signature}`);
  }

  // 6. Lazy hydration: secondaryPreviewPane starts as null, then receives bindPreviewLinkInterceptor
  // via bindSecondaryPreviewListeners; covers #anchor, https://, unsafe UNC paths, and duplicate-bind guards.
  {
    const listenerLists = new Map();
    function makeTrackablePane(id) {
      return {
        id,
        addEventListener(type, fn) {
          const key = `${id}:${type}`;
          if (!listenerLists.has(key)) listenerLists.set(key, []);
          listenerLists.get(key).push(fn);
        }
      };
    }

    const previewPane = makeTrackablePane('preview-pane');
    const calls = [];
    const anchorCalls = [];
    const bindSecondarySrc = extractFunctionSource(appSrc, 'function bindSecondaryPreviewListeners(');

    const ctx = vm.createContext({
      window: {
        FileAnchor: global.FileAnchor,
        backend: {
          readFileByPath: async (p) => { calls.push({ fn: 'readFileByPath', args: [p] }); return { title: 'note.md', content: '# ok', path: p, encoding: 'UTF-8' }; },
          openExternal: (url) => calls.push({ fn: 'openExternal', args: [url] })
        },
        open: (url) => calls.push({ fn: 'window.open', args: [url] })
      },
      previewPane,
      secondaryPreviewPane: null,
      scrollPreviewToAnchor: (pane, targetId, opts) => {
        anchorCalls.push({ paneId: pane && pane.id, targetId, opts: opts ? { ...opts } : opts });
        return true;
      },
      getActiveTab: () => ({ path: 'C:\\notes\\index.md' }),
      createTab: () => {},
      markPreviewUser: () => {},
      shouldSyncScroll: () => false,
      isSyncingPreviewScroll: false,
      previewUserActive: false,
      previewScrollRaf: 0,
      console
    });

    vm.runInContext(handlerBlock + '\n' + bindSecondarySrc, ctx, { filename: 'app.js (lazy hydration)' });

    // Before hydration, secondaryPreviewPane is null so only preview-pane has a click listener
    assert.strictEqual((listenerLists.get('preview-pane:click') || []).length, 1);
    assert.strictEqual((listenerLists.get('secondary-preview-pane:click') || []).length, 0);

    // Simulate lazy hydration in bindSecondaryPaneOnce
    const hydratedSecondary = makeTrackablePane('secondary-preview-pane');
    ctx.secondaryPreviewPane = hydratedSecondary;
    ctx.bindSecondaryPreviewListeners();
    assert.strictEqual(
      (listenerLists.get('secondary-preview-pane:click') || []).length,
      1,
      'bindSecondaryPreviewListeners must attach click interceptor to hydrated secondaryPreviewPane'
    );

    // Duplicate-bind guard: repeated calls to bindPreviewLinkInterceptor or bindSecondaryPreviewListeners
    // must never attach a second click listener to the same pane.
    ctx.bindPreviewLinkInterceptor(hydratedSecondary);
    ctx.bindSecondaryPreviewListeners();
    assert.strictEqual(
      (listenerLists.get('secondary-preview-pane:click') || []).length,
      1,
      'WeakSet guard must prevent duplicate click listeners on secondaryPreviewPane'
    );

    async function dispatchClick(paneId, href) {
      const fns = listenerLists.get(`${paneId}:click`) || [];
      let prevented = 0;
      const linkEl = {
        href,
        getAttribute(name) { return name === 'href' ? href : null; }
      };
      for (const fn of fns) {
        await fn({
          preventDefault() { prevented++; },
          target: { closest(sel) { return sel === 'a' ? linkEl : null; } }
        });
      }
      return { prevented };
    }

    // #anchor click in lazily hydrated secondaryPreviewPane
    const anchorRes = await dispatchClick('secondary-preview-pane', '#sec-heading');
    assert.strictEqual(anchorRes.prevented, 1);
    assert.deepStrictEqual(anchorCalls, [
      { paneId: 'secondary-preview-pane', targetId: 'sec-heading', opts: { smooth: true, focusTarget: true } }
    ]);

    // https:// click in lazily hydrated secondaryPreviewPane
    calls.length = 0;
    const extRes = await dispatchClick('secondary-preview-pane', 'https://example.com/side');
    assert.strictEqual(extRes.prevented, 1);
    assert.deepStrictEqual(calls, [{ fn: 'openExternal', args: ['https://example.com/side'] }]);

    // Unsafe UNC path in lazily hydrated secondaryPreviewPane must remain blocked
    calls.length = 0;
    const uncRes = await dispatchClick('secondary-preview-pane', '//127.0.0.1/syki_unc_marker/doc.md');
    assert.strictEqual(uncRes.prevented, 1);
    assert.strictEqual(calls.length, 0, 'unsafe UNC path in secondaryPreviewPane must be blocked');
  }

  // 7. scrollPreviewToAnchor focus transfer, tabindex="-1", preventScroll: true,
  // preservation of existing tabindex, natively focusable elements, legacy focus fallback,
  // focusTarget: false, and jumpToHeading view behavior.
  {
    const anchorFnsSrc = [
      'function findAnchorElementInPane(',
      'function scrollPreviewToAnchor(',
      'function jumpToHeading('
    ].map((sig) => extractFunctionSource(appSrc, sig)).join('\n\n');

    function makeAnchorTarget({ id, tagName = 'H2', attrs = {}, top = 300, throwOnFocusOpts = false }) {
      const attrMap = new Map(Object.entries(attrs));
      const events = [];
      return {
        id,
        tagName,
        events,
        getBoundingClientRect: () => ({ top }),
        hasAttribute: (name) => attrMap.has(name),
        getAttribute: (name) => (attrMap.has(name) ? attrMap.get(name) : null),
        setAttribute: (name, val) => {
          events.push({ type: 'setAttribute', name, val: String(val) });
          attrMap.set(name, String(val));
        },
        focus: (opts) => {
          if (throwOnFocusOpts && opts !== undefined) {
            throw new TypeError('focus options not supported');
          }
          events.push({ type: 'focus', opts: opts ? { ...opts } : opts });
        }
      };
    }

    function makeScrollPane(id, targets) {
      const events = [];
      return {
        id,
        scrollTop: 0,
        events,
        getBoundingClientRect: () => ({ top: 0 }),
        querySelectorAll: (sel) => (sel === '[id]' ? targets : []),
        scrollTo: (opts) => {
          events.push({ type: 'scrollTo', opts });
          if (typeof opts.top === 'number') {
            this.scrollTop = opts.top;
          }
        }
      };
    }

    const headingTarget = makeAnchorTarget({ id: 'intro', tagName: 'H2', top: 400 });
    const footnoteTarget = makeAnchorTarget({ id: 'fn-1', tagName: 'LI', top: 900 });
    const existingTabIndexTarget = makeAnchorTarget({ id: 'tabbed', tagName: 'H3', attrs: { tabindex: '0' }, top: 500 });
    const nativeLinkTarget = makeAnchorTarget({ id: 'native-link', tagName: 'A', attrs: { href: '#fnref-1' }, top: 600 });
    const legacyFocusTarget = makeAnchorTarget({ id: 'legacy', tagName: 'H2', top: 700, throwOnFocusOpts: true });
    const noFocusTarget = makeAnchorTarget({ id: 'side-heading', tagName: 'H2', top: 800 });

    const allTargets = [
      headingTarget,
      footnoteTarget,
      existingTabIndexTarget,
      nativeLinkTarget,
      legacyFocusTarget,
      noFocusTarget
    ];

    const callOrder = [];
    for (const t of allTargets) {
      const origFocus = t.focus;
      t.focus = (opts) => {
        callOrder.push(`focus:${t.id}`);
        return origFocus(opts);
      };
    }

    const previewPane = makeScrollPane('preview-pane', allTargets);
    const secondaryPreviewPane = makeScrollPane('secondary-preview-pane', allTargets);
    const origScrollTo = previewPane.scrollTo;
    previewPane.scrollTo = (opts) => {
      callOrder.push(`scrollTo:preview-pane:${opts.top}`);
      return origScrollTo.call(previewPane, opts);
    };

    const gotoLines = [];
    let currentView = 'preview';
    const ctx = vm.createContext({
      window: {
        matchMedia: () => ({ matches: false }),
        ViewLayout: { viewOf: () => currentView }
      },
      previewPane,
      secondaryPreviewPane,
      isPreviewMode: true,
      isSplitMode: false,
      secondaryViewMode: 'preview',
      suppressPreviewScrollSync: () => {},
      gotoLineNumber: (line) => gotoLines.push(line),
      console
    });

    vm.runInContext(anchorFnsSrc, ctx, { filename: 'app.js (scrollPreviewToAnchor)' });

    // Default focusTarget (omitted) assigns tabindex="-1" and focuses with preventScroll: true AFTER scrollTo
    callOrder.length = 0;
    assert.strictEqual(ctx.scrollPreviewToAnchor(previewPane, 'intro'), true);
    assert.strictEqual(headingTarget.getAttribute('tabindex'), '-1');
    assert.deepStrictEqual(
      headingTarget.events.filter((e) => e.type === 'focus'),
      [{ type: 'focus', opts: { preventScroll: true } }]
    );
    assert.deepStrictEqual(callOrder, ['scrollTo:preview-pane:348', 'focus:intro']);

    // Footnote LI target with explicit focusTarget: true
    assert.strictEqual(ctx.scrollPreviewToAnchor(previewPane, 'fn-1', { smooth: true, focusTarget: true }), true);
    assert.strictEqual(footnoteTarget.getAttribute('tabindex'), '-1');
    assert.deepStrictEqual(
      footnoteTarget.events.filter((e) => e.type === 'focus'),
      [{ type: 'focus', opts: { preventScroll: true } }]
    );

    // Existing tabindex="0" is preserved without overwriting
    assert.strictEqual(ctx.scrollPreviewToAnchor(previewPane, 'tabbed', { smooth: true }), true);
    assert.strictEqual(existingTabIndexTarget.getAttribute('tabindex'), '0');
    assert.strictEqual(
      existingTabIndexTarget.events.some((e) => e.type === 'setAttribute'),
      false,
      'must not overwrite existing tabindex attribute'
    );
    assert.deepStrictEqual(
      existingTabIndexTarget.events.filter((e) => e.type === 'focus'),
      [{ type: 'focus', opts: { preventScroll: true } }]
    );

    // Natively focusable <a href="..."> does not get tabindex="-1"
    assert.strictEqual(ctx.scrollPreviewToAnchor(previewPane, 'native-link', { smooth: true }), true);
    assert.strictEqual(nativeLinkTarget.getAttribute('tabindex'), null);
    assert.deepStrictEqual(
      nativeLinkTarget.events.filter((e) => e.type === 'focus'),
      [{ type: 'focus', opts: { preventScroll: true } }]
    );

    // Older WebView fallback: if focus({ preventScroll: true }) throws, falls back to focus()
    assert.strictEqual(ctx.scrollPreviewToAnchor(previewPane, 'legacy', { smooth: true }), true);
    assert.strictEqual(legacyFocusTarget.getAttribute('tabindex'), '-1');
    assert.deepStrictEqual(
      legacyFocusTarget.events.filter((e) => e.type === 'focus'),
      [{ type: 'focus', opts: undefined }]
    );

    // focusTarget: false scrolls without setting tabindex or calling focus
    assert.strictEqual(ctx.scrollPreviewToAnchor(secondaryPreviewPane, 'side-heading', { smooth: true, focusTarget: false }), true);
    assert.strictEqual(noFocusTarget.getAttribute('tabindex'), null);
    assert.strictEqual(noFocusTarget.events.length, 0, 'focusTarget: false must not mutate tabindex or call focus');

    // jumpToHeading in side-by-side view keeps editor focus intact (focusTarget: false)
    currentView = 'side';
    gotoLines.length = 0;
    noFocusTarget.events.length = 0;
    ctx.jumpToHeading({ line: 42, slug: 'side-heading' });
    assert.deepStrictEqual(gotoLines, [42]);
    assert.strictEqual(noFocusTarget.getAttribute('tabindex'), null);
    assert.strictEqual(noFocusTarget.events.length, 0, 'side-by-side jumpToHeading must not steal focus from editor');

    // jumpToHeading in full-preview view moves focus to heading (focusTarget: true)
    currentView = 'preview';
    const previewJumpTarget = makeAnchorTarget({ id: 'preview-jump', tagName: 'H2', top: 320 });
    allTargets.push(previewJumpTarget);
    ctx.jumpToHeading({ line: 10, slug: 'preview-jump' });
    assert.strictEqual(previewJumpTarget.getAttribute('tabindex'), '-1');
    assert.deepStrictEqual(
      previewJumpTarget.events.filter((e) => e.type === 'focus'),
      [{ type: 'focus', opts: { preventScroll: true } }]
    );
  }

  // 8. Cross-note anchor navigation, already-open note focus, stale jump cancellation,
  // missing heading notice, missing file error toast (no openExternal), blocked executable toast,
  // and non-note local file routing via openPath.
  {
    function buildFullPreviewHarness(opts = {}) {
      const listeners = new Map();
      function makePane(id) {
        return {
          id,
          scrollTop: 250,
          scrollCalls: [],
          scrollTo(scrollOpts) {
            this.scrollCalls.push(scrollOpts);
            if (scrollOpts && typeof scrollOpts.top === 'number') this.scrollTop = scrollOpts.top;
          },
          addEventListener(type, fn) {
            listeners.set(id + ':' + type, fn);
          }
        };
      }
      const previewPane = makePane('preview-pane');
      const secondaryPreviewPane = makePane('secondary-preview-pane');

      const calls = [];
      const toasts = [];
      const anchorCalls = [];
      const tabs = (opts.tabs || [
        { id: 'tab-index', title: 'index.md', path: 'C:\\notes\\index.md', content: '# Index' }
      ]).map((t) => ({ ...t }));

      let activeTabId = opts.activeTabId || tabs[0].id;
      let secondaryTabId = opts.secondaryTabId || tabs[0].id;
      let isPreviewMode = opts.isPreviewMode !== undefined ? opts.isPreviewMode : true;
      let secondaryViewMode = opts.secondaryViewMode || 'preview';
      let primaryRenderDeferred = null;
      let secondaryRenderDeferred = null;

      function makeDeferred() {
        let resolve;
        const promise = new Promise((r) => { resolve = r; });
        return { promise, resolve };
      }

      const I18N = {
        fanchorOpenFailed: 'Could not open the file: {error}',
        errCodeFileNotFound: 'File not found.',
        previewAnchorNotFound: 'Heading #{anchor} was not found'
      };

      const ctx = vm.createContext({
        window: {
          FileAnchor: global.FileAnchor,
          backend: {
            readFileByPath: async (p) => {
              calls.push({ fn: 'readFileByPath', args: [p] });
              if (opts.onReadFile) return opts.onReadFile(p);
              return { title: p.split(/[\\/]/).pop(), content: '# Target\n\n## Section', path: p, encoding: 'UTF-8' };
            },
            openPath: async (p, dir) => {
              calls.push({ fn: 'openPath', args: [p, dir] });
              if (opts.onOpenPath) return opts.onOpenPath(p, dir);
            },
            openExternal: (url) => {
              calls.push({ fn: 'openExternal', args: [url] });
            }
          },
          open: (url) => {
            calls.push({ fn: 'window.open', args: [url] });
          }
        },
        previewPane,
        secondaryPreviewPane,
        activeTabId,
        secondaryTabId,
        isPreviewMode,
        secondaryViewMode,
        lastPrimaryPreviewRenderPromise: Promise.resolve(),
        lastSecondaryPreviewRenderPromise: Promise.resolve(),
        getTab: (id) => tabs.find((tab) => tab.id === id) || null,
        getActiveTab: () => tabs.find((tab) => tab.id === ctx.activeTabId) || null,
        createTab: (title, content, filePath, encoding) => {
          calls.push({ fn: 'createTab', args: [title, filePath] });
          let tab = tabs.find((existing) => existing.path === filePath);
          if (!tab) {
            tab = { id: 'tab_' + (tabs.length + 1), title, content, path: filePath, encoding };
            tabs.push(tab);
          }
          ctx.activeTabId = tab.id;
          ctx.secondaryTabId = tab.id;
          if (opts.deferRender) {
            primaryRenderDeferred = makeDeferred();
            secondaryRenderDeferred = makeDeferred();
            ctx.lastPrimaryPreviewRenderPromise = primaryRenderDeferred.promise;
            ctx.lastSecondaryPreviewRenderPromise = secondaryRenderDeferred.promise;
          } else {
            ctx.lastPrimaryPreviewRenderPromise = Promise.resolve();
            ctx.lastSecondaryPreviewRenderPromise = Promise.resolve();
          }
          return tab;
        },
        scrollPreviewToAnchor: (pane, targetId, scrollOpts) => {
          anchorCalls.push({ paneId: pane && pane.id, targetId, opts: scrollOpts ? { ...scrollOpts } : scrollOpts });
          if (opts.anchorFound === false) return false;
          return true;
        },
        t: createTranslator({ en: I18N }, 'en'),
        showMessage: (msg, duration, msgOpts) => {
          toasts.push({ msg, duration, opts: msgOpts ? { ...msgOpts } : msgOpts });
        },
        console
      });

      vm.runInContext(handlerBlock, ctx, { filename: 'app.js (full preview link handler)' });

      async function clickLink(href, paneId = 'preview-pane') {
        const handler = listeners.get(paneId + ':click');
        assert.strictEqual(typeof handler, 'function');
        const linkEl = { href, getAttribute: (name) => (name === 'href' ? href : null) };
        await handler({
          preventDefault() {},
          target: { closest: (sel) => (sel === 'a' ? linkEl : null) }
        });
      }

      return {
        ctx,
        calls,
        toasts,
        anchorCalls,
        previewPane,
        secondaryPreviewPane,
        clickLink,
        resolvePrimaryRender: () => primaryRenderDeferred && primaryRenderDeferred.resolve(),
        resolveSecondaryRender: () => secondaryRenderDeferred && secondaryRenderDeferred.resolve()
      };
    }

    // 8a. Cross-note links with #fragment and ?query#fragment in both preview panes
    for (const paneId of ['preview-pane', 'secondary-preview-pane']) {
      const h = buildFullPreviewHarness();
      const cases = [
        ['other.md#section', 'C:\\notes\\other.md', 'section'],
        ['./sub/note.md#section', 'C:\\notes\\.\\sub\\note.md', 'section'],
        ['other.md?view=1#section', 'C:\\notes\\other.md', 'section'],
        ['file:///Users/alice/notes/doc.md#details', '/Users/alice/notes/doc.md', 'details'],
        ['file:///C:/notes/my%20note.md#my%20heading', 'C:/notes/my note.md', 'my heading']
      ];
      for (const [href, expectedPath, expectedAnchor] of cases) {
        h.calls.length = 0;
        h.anchorCalls.length = 0;
        h.ctx.activeTabId = 'tab-index';
        h.ctx.secondaryTabId = 'tab-index';
        await h.clickLink(href, paneId);
        assert.deepStrictEqual(
          h.calls.filter((c) => c.fn === 'readFileByPath'),
          [{ fn: 'readFileByPath', args: [expectedPath] }],
          `${paneId}: ${href} must strip query/fragment before readFileByPath`
        );
        assert.deepStrictEqual(h.anchorCalls, [
          { paneId, targetId: expectedAnchor, opts: { smooth: false, focusTarget: true } }
        ]);
      }
    }

    // 8b. Already-open note with #section focuses that tab and scrolls to #section
    {
      const h = buildFullPreviewHarness({
        tabs: [
          { id: 'tab-index', title: 'index.md', path: 'C:\\notes\\index.md', content: '# Index' },
          { id: 'tab-other', title: 'other.md', path: 'C:\\notes\\other.md', content: '# Other\n\n## Section' }
        ]
      });
      await h.clickLink('other.md#section', 'preview-pane');
      assert.strictEqual(h.ctx.activeTabId, 'tab-other');
      assert.deepStrictEqual(h.anchorCalls, [
        { paneId: 'preview-pane', targetId: 'section', opts: { smooth: false, focusTarget: true } }
      ]);
    }

    // 8c. Waits for render promise and cancels stale anchor jump if user switches tabs first
    {
      const h = buildFullPreviewHarness({ deferRender: true });
      const pendingClick = h.clickLink('other.md#details', 'preview-pane');
      await new Promise((r) => setImmediate(r));
      assert.strictEqual(h.anchorCalls.length, 0, 'must wait for preview render before calling scrollPreviewToAnchor');
      // User switches back to index tab before render completes
      h.ctx.activeTabId = 'tab-index';
      h.resolvePrimaryRender();
      await pendingClick;
      assert.strictEqual(h.anchorCalls.length, 0, 'stale anchor jump must be cancelled after tab switch');
    }

    // 8d. Missing #fragment heading keeps note open at top and shows localized notice
    {
      const h = buildFullPreviewHarness({ anchorFound: false });
      h.previewPane.scrollTop = 400;
      await h.clickLink('other.md#missing-heading', 'preview-pane');
      assert.strictEqual(h.previewPane.scrollTop, 0, 'pane must scroll to top when target heading is missing');
      assert.strictEqual(h.toasts.length, 1);
      assert.strictEqual(h.toasts[0].msg, 'Heading #missing-heading was not found');
    }

    // 8e. Missing local .md file does NOT call openExternal and shows important localized toast
    for (const mode of ['reject', 'empty']) {
      const h = buildFullPreviewHarness({
        onReadFile: async () => {
          if (mode === 'reject') throw new Error('ENOENT: no such file');
          return null;
        }
      });
      await h.clickLink('missing.md#intro', 'preview-pane');
      assert.strictEqual(h.calls.some((c) => c.fn === 'openExternal'), false, 'openExternal must never be called for missing local files');
      assert.strictEqual(h.toasts.length, 1);
      assert.strictEqual(h.toasts[0].duration, 4000);
      assert.deepStrictEqual(h.toasts[0].opts, { important: true });
      assert.ok(h.toasts[0].msg.startsWith('Could not open the file: '), `unexpected toast: ${h.toasts[0].msg}`);
    }

    // 8f. Unsafe path and blocked executable extension in preview are blocked with important localized toast
    {
      const h = buildFullPreviewHarness();
      for (const badHref of ['//127.0.0.1/share/doc.md', './payload.exe', './script.ps1#sec']) {
        h.calls.length = 0;
        h.toasts.length = 0;
        await h.clickLink(badHref, 'preview-pane');
        assert.strictEqual(h.calls.length, 0, `no backend calls allowed for ${badHref}`);
        assert.strictEqual(h.toasts.length, 1);
        assert.strictEqual(h.toasts[0].duration, 4000);
        assert.deepStrictEqual(h.toasts[0].opts, { important: true });
        assert.ok(h.toasts[0].msg.startsWith('Could not open the file: '));
      }
    }

    // 8g. Safe non-note local file routes through openPath(cleanPath, noteDir) and reports OS errors
    {
      const h = buildFullPreviewHarness({
        tabs: [
          { id: 'tab-a', title: 'a.md', path: 'C:\\notes\\primary\\a.md' },
          { id: 'tab-b', title: 'b.md', path: 'C:\\notes\\secondary\\b.md' }
        ],
        activeTabId: 'tab-a',
        secondaryTabId: 'tab-b'
      });
      await h.clickLink('./report.pdf#page=2', 'secondary-preview-pane');
      assert.deepStrictEqual(h.calls, [{ fn: 'openPath', args: ['./report.pdf', 'C:\\notes\\secondary'] }]);
      assert.strictEqual(h.toasts.length, 0);

      const hErr = buildFullPreviewHarness({
        onOpenPath: async () => { throw new Error('OS open failed'); }
      });
      await hErr.clickLink('./photo.png', 'preview-pane');
      assert.strictEqual(hErr.calls.some((c) => c.fn === 'openExternal'), false);
      assert.strictEqual(hErr.toasts.length, 1);
      assert.strictEqual(hErr.toasts[0].duration, 4000);
      assert.deepStrictEqual(hErr.toasts[0].opts, { important: true });
      assert.strictEqual(hErr.toasts[0].msg, 'Could not open the file: OS open failed');
    }
  }

  // 9. Side-preview same-note and cross-note heading link clicks align editorEl while
  // suppressing scroll sync, preserving preview target focus, and clearing stale bottom scroll.
  {
    const listeners = new Map();
    const suppressCalls = [];
    const scrollGutterCalls = [];
    const focusEvents = [];
    const rafQueue = [];

    function makeHeadingNode(id, sourceLine) {
      const section = {
        getAttribute: (name) => (name === 'data-source-line' ? String(sourceLine) : null),
        parentElement: null
      };
      return {
        id,
        parentElement: section,
        getAttribute: () => null,
        focus: (opts) => { focusEvents.push({ id, opts }); }
      };
    }

    let currentTargets = new Map([
      ['wrapped-sec', makeHeadingNode('wrapped-sec', 4)]
    ]);

    const previewPane = {
      id: 'preview-pane',
      scrollTop: 0,
      addEventListener(type, fn) { listeners.set('preview-pane:' + type, fn); }
    };
    const secondaryPreviewPane = {
      id: 'secondary-preview-pane',
      scrollTop: 0,
      addEventListener(type, fn) { listeners.set('secondary-preview-pane:' + type, fn); }
    };

    const noteA = '# Intro\n' + 'wrap '.repeat(40) + '\n\n## Wrapped Sec\nbody';
    const noteB = '# Other\nline1\nline2\n## Target Section\n' + 'tail\n'.repeat(20);
    const tabs = [
      { id: 'tab-a', title: 'a.md', path: 'C:\\notes\\a.md', content: noteA, cursorPos: 0 }
    ];

    let editorFocused = 0;
    const editorEl = {
      value: noteA,
      scrollTop: 0,
      scrollHeight: 1600,
      clientHeight: 400,
      selectionStart: 0,
      selectionEnd: 0,
      focus() { editorFocused++; },
      setSelectionRange(s, e) {
        this.selectionStart = s;
        this.selectionEnd = e;
      },
      __sykiVirtualEditor: {
        getLineTopPx(line) {
          return line === 4 ? 320 : (line === 3 ? 210 : line * 20);
        },
        buffer: {
          getLineStart(line) {
            const parts = editorEl.value.split('\n');
            let off = 0;
            for (let i = 0; i < line && i < parts.length; i++) off += parts[i].length + 1;
            return off;
          }
        }
      }
    };

    const ctx = vm.createContext({
      window: {
        FileAnchor: global.FileAnchor,
        backend: {
          readFileByPath: async (p) => ({ title: 'b.md', content: noteB, path: p, encoding: 'UTF-8' })
        }
      },
      previewPane,
      secondaryPreviewPane,
      editorEl,
      isSplitMode: true,
      secondaryViewMode: 'preview',
      activeTabId: 'tab-a',
      secondaryTabId: 'tab-a',
      lastSecondaryPreviewRenderPromise: Promise.resolve(),
      getTab: (id) => tabs.find((t) => t.id === id) || null,
      getActiveTab: () => tabs.find((t) => t.id === ctx.activeTabId) || null,
      createTab: (title, content, filePath, encoding) => {
        const tab = { id: 'tab-b', title, content, path: filePath, encoding, cursorPos: content.length };
        tabs.push(tab);
        ctx.activeTabId = tab.id;
        ctx.secondaryTabId = tab.id;
        editorEl.value = content;
        editorEl.selectionStart = content.length;
        editorEl.selectionEnd = content.length;
        editorEl.scrollTop = 1200; // simulate stale bottom scroll on newly opened tab
        currentTargets = new Map([
          ['target-section', makeHeadingNode('target-section', 3)]
        ]);
        return tab;
      },
      findAnchorElementInPane: (pane, id) => (pane === secondaryPreviewPane ? (currentTargets.get(id) || null) : null),
      scrollPreviewToAnchor: (pane, id, opts) => {
        const target = currentTargets.get(id);
        if (!target) return false;
        if (opts && opts.focusTarget) target.focus({ preventScroll: true });
        return true;
      },
      suppressPreviewScrollSync: (ms) => { suppressCalls.push(ms); },
      scrollEditorAndSyncGutter: (ed, top) => {
        scrollGutterCalls.push(top);
        ed.scrollTop = top;
      },
      requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
      showMessage: () => {},
      console
    });

    vm.runInContext(handlerBlock, ctx, { filename: 'app.js (side preview heading editor sync)' });

    async function clickSecondary(href) {
      const handler = listeners.get('secondary-preview-pane:click');
      const linkEl = { href, getAttribute: (name) => (name === 'href' ? href : null) };
      await handler({ preventDefault() {}, target: { closest: (sel) => (sel === 'a' ? linkEl : null) } });
    }

    // 9a. Same-note #wrapped-sec aligns editorEl to wrapped line 4 (320px), suppresses scroll sync, and keeps preview focus
    await clickSecondary('#wrapped-sec');
    assert.strictEqual(editorEl.scrollTop, 320, 'same-note heading click must align editorEl to wrapped line top');
    assert.ok(suppressCalls.length >= 1, 'scroll sync must be suppressed during heading jump');
    assert.strictEqual(editorFocused, 0, 'editorEl.focus() must not steal focus from preview heading');
    assert.deepStrictEqual(focusEvents, [{ id: 'wrapped-sec', opts: { preventScroll: true } }]);

    // 9b. Cross-note b.md#target-section aligns editorEl & tab.cursorPos instead of leaving editorEl at bottom (1200px)
    focusEvents.length = 0;
    suppressCalls.length = 0;
    await clickSecondary('b.md#target-section');
    assert.strictEqual(editorEl.scrollTop, 210, 'cross-note heading click must align editorEl to target heading line');
    const tabB = tabs.find((t) => t.id === 'tab-b');
    assert.ok(tabB.cursorPos < noteB.length, 'cross-note heading click must clear stale end-of-file cursorPos');
    assert.strictEqual(editorEl.selectionStart, tabB.cursorPos);
    assert.strictEqual(editorFocused, 0, 'cross-note heading click must keep focus on preview target heading');
    assert.deepStrictEqual(focusEvents, [{ id: 'target-section', opts: { preventScroll: true } }]);

    // Flush rAF follow-up (e.g. if layout shifted after tab open)
    editorEl.scrollTop = 1200;
    while (rafQueue.length > 0) rafQueue.shift()();
    assert.strictEqual(editorEl.scrollTop, 210, 'rAF follow-up must keep editorEl aligned to target heading');

    // 9c. Missing cross-note heading resets editorEl to top (0) and cursorPos to 0
    await clickSecondary('b.md#does-not-exist');
    assert.strictEqual(editorEl.scrollTop, 0, 'missing cross-note heading must reset editorEl to top');
    assert.strictEqual(editorEl.selectionStart, 0);
  }

  console.log('preview_link_safety_test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
