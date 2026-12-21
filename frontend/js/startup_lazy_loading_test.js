// Regression tests for on-demand script loading and lazy modal hydration.
// Fails if any of the 35 idle feature scripts or 8 hidden modal subtrees return
// to the initial frontend/index.html payload or crates/syki-win/build.rs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INDEX_PATH = path.join(REPO_ROOT, 'frontend', 'index.html');
const PARTIALS_DIR = path.join(REPO_ROOT, 'frontend', 'partials');
const BUILD_RS_PATH = path.join(REPO_ROOT, 'crates', 'syki-win', 'build.rs');

const CORE_SCRIPTS = [
  'js/ext_css.js',
  'js/ext_css_init.js',
  'js/early_key_hook.js',
  'js/boot_look.js',
  'js/backend_proxy.js',
  'js/platform.js',
  'js/i18n.js',
  'js/i18n_en.js',
  'js/ime_guardian.js',
  'js/task_manager.js',
  'js/bulk_insert.js',
  'js/disk_sync.js',
  'js/edit_ledger.js',
  'js/tab_undo_history.js',
  'js/nerve_router.js',
  'js/go_text.js',
  'js/panel_fade.js',
  'js/chrome_overlay.js',
  'js/chrome_layout.js',
  'js/tab_strip.js',
  'js/tab_overflow.js',
  'js/view_layout.js',
  'js/immersive_exit.js',
  'js/text_wrap.js',
  'js/line_gutter.js',
  'js/appearance.js',
  'js/note_title.js',
  'js/secret_strip.js',
  'js/note_hash.js',
  'js/menu_a11y.js',
  'js/combobox_a11y.js',
  'js/a11y.js',
  'js/rpc_bridge.js',
  'js/virtual_editor.js',
  'js/app.js',
];

const IDLE_FEATURE_SCRIPTS = [
  // Settings (6)
  'js/settings_modal.js',
  'js/settings_compact.js',
  'js/speech_settings.js',
  'js/semantic_settings.js',
  'js/about_dialog.js',
  'js/ext_theme_sync.js',
  // Terminal (1)
  'js/terminal_pane.js',
  // Voice (3)
  'js/voice_profiles.js',
  'js/voice_input.js',
  'js/bar_voice.js',
  // Search (4)
  'js/search_workbench.js',
  'js/scraps_filter.js',
  'js/scrap_quote.js',
  'js/find_replace_engine.js',
  // AI (10)
  'js/llm_error.js',
  'js/builtin_ai.js',
  'js/pii_masker.js',
  'js/model_router.js',
  'js/infographic_prompt.js',
  'js/intent_router.js',
  'js/ghost_diff.js',
  'js/status_ai.js',
  'js/result_blocks.js',
  'js/first_run.js',
  // Editor Tools (11)
  'js/goto_line.js',
  'js/html_to_md.js',
  'js/mermaid_tone.js',
  'js/preview_images.js',
  'js/drop_zones.js',
  'js/line_operations.js',
  'js/comment_toggle.js',
  'js/html_comments.js',
  'js/editor_zoom.js',
  'js/file_anchor.js',
  'js/markdown_editing.js',
];

const LAZY_MODAL_IDS = [
  'settings-modal',
  'pii-confirm-modal',
  'goto-line-modal',
  'about-modal',
  'confirm-modal',
  'quick-pick-modal',
  'scraps-search-modal',
  'print-modal',
];

const LAZY_APP_OVERLAY_IDS = [
  'running-tasks-panel',
  'zoom-popover',
  'encoding-popover',
  'context-menu',
  'ctx-format-submenu',
  'tab-context-menu',
  'agent-tab-context-menu',
  'status-context-menu',
  'help-menu',
];

const LAZY_WORKSPACE_PARTIAL_IDS = [
  'voice-inline-banner',
  'voice-recovery-bar',
  'find-replace-bar',
  'inline-prompt-bar',
  'cli-filter-bar',
  'secondary-pane',
];

const ALL_LAZY_PARTIAL_IDS = [
  ...LAZY_MODAL_IDS,
  ...LAZY_APP_OVERLAY_IDS,
  ...LAZY_WORKSPACE_PARTIAL_IDS,
];

function countDivBalance(html) {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  let depth = 0;
  let minDepth = 0;
  const re = /<\/?div\b[^>]*>/gi;
  let m;
  while ((m = re.exec(stripped))) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth < minDepth) minDepth = depth;
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  return { depth, minDepth };
}

const DEFERRED_BOOT_MODULE_SCRIPTS = [
  'js/deferred_llm_bars.js',
  'js/deferred_settings_help.js',
  'js/deferred_rpc.js',
];

const indexHtml = fs.readFileSync(INDEX_PATH, 'utf8');
const loadedScripts = [...indexHtml.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1].split('?')[0]);
const deferredModuleScripts = [...indexHtml.matchAll(/<script\s+defer\s+src="([^"]+)"/g)].map(m => m[1].split('?')[0]);

// 1. Only the startup-essential external scripts are in index.html, and zero inline <script> blocks exist
assert.equal(loadedScripts.length, CORE_SCRIPTS.length, `Expected ${CORE_SCRIPTS.length} startup scripts in index.html, got ${loadedScripts.length}`);
assert.deepEqual(loadedScripts, CORE_SCRIPTS, 'Core script list or load order drifted');
assert.deepEqual(deferredModuleScripts, DEFERRED_BOOT_MODULE_SCRIPTS, 'Deferred boot module script list or load order drifted');
assert.ok(loadedScripts.indexOf('js/backend_proxy.js') < loadedScripts.indexOf('js/platform.js'), 'backend_proxy.js must precede platform.js');
assert.ok(!/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/i.test(indexHtml.replace(/<script\s+(?:defer\s+)?src="[^"]+"><\/script>/gi, '')), 'index.html must not contain inline <script> blocks');

// 2. None of the 35 idle feature scripts or lazy ja locale are in index.html
assert.equal(IDLE_FEATURE_SCRIPTS.length, 35, 'Expected 35 idle feature scripts');
assert.ok(!loadedScripts.includes('js/i18n_ja.js'), 'Inactive locale js/i18n_ja.js must not be loaded eagerly in index.html');
for (const s of IDLE_FEATURE_SCRIPTS) {
  assert.ok(!loadedScripts.includes(s), `Idle feature script returned to index.html: ${s}`);
}

// 3. None of the 23 lazy modal/overlay/workspace subtrees or #editor-secondary are in index.html
assert.ok(!/\bid\s*=\s*["']deferred-menus-template["']/.test(indexHtml), 'deferred-menus-template must not remain in index.html');
assert.ok(!/\bid\s*=\s*["']editor-secondary["']/.test(indexHtml), '#editor-secondary must not be present in initial index.html');
for (const id of ALL_LAZY_PARTIAL_IDS) {
  const re = new RegExp(`\\bid\\s*=\\s*["']${id}["']`);
  assert.ok(!re.test(indexHtml), `Lazy partial #${id} markup returned to index.html`);
}

// 4. All 23 lazy partials exist, contain their root ID, and have balanced <div> tags
for (const id of ALL_LAZY_PARTIAL_IDS) {
  const partialPath = path.join(PARTIALS_DIR, `${id}.html`);
  assert.ok(fs.existsSync(partialPath), `Missing partial: ${partialPath}`);
  const partialHtml = fs.readFileSync(partialPath, 'utf8');
  assert.ok(new RegExp(`\\bid\\s*=\\s*["']${id}["']`).test(partialHtml), `Partial ${id}.html missing id="${id}"`);
  const bal = countDivBalance(partialHtml);
  assert.equal(bal.depth, 0, `Unbalanced <div> in ${id}.html (depth=${bal.depth})`);
  assert.ok(bal.minDepth >= 0, `Negative <div> depth in ${id}.html (minDepth=${bal.minDepth})`);
}

// 5. build.rs splits non-editor boot scripts into /__boot_deferred.js and omits all idle feature scripts
const buildRs = fs.readFileSync(BUILD_RS_PATH, 'utf8');
assert.ok(buildRs.includes('DEFERRED_BOOT_JS'), 'Expected DEFERRED_BOOT_JS split boot pipeline in crates/syki-win/build.rs');
assert.ok(buildRs.includes('/__boot_deferred.js'), 'Expected /__boot_deferred.js in crates/syki-win/build.rs');
for (const s of IDLE_FEATURE_SCRIPTS) {
  assert.ok(!buildRs.includes(`"${s}"`), `Idle feature script returned to crates/syki-win/build.rs: ${s}`);
}

// 6. #editor-secondary is not eagerly mounted at startup in app.js
const appJs = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
assert.ok(!/const\s+editorSecondary\s*=\s*VirtualEditor\.mount/.test(appJs), 'app.js must not eagerly mount VirtualEditor on #editor-secondary at startup');
assert.ok(/let\s+editorSecondary\s*=\s*null;/.test(appJs), 'app.js must initialize editorSecondary as null until secondary-pane hydrates');
assert.ok(!/setTimeout\(\(\)\s*=>\s*\{\s*ensureDeferredMenusHydrated\(\);/.test(appJs), 'app.js must not eagerly hydrate deferred menus on a boot timer');

// 7. VirtualEditor and LineGutter share a single lazily created 1x1 2D measurement canvas via SykiPlatform
const platformJs = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'platform.js'), 'utf8');
const textWrapJs = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'text_wrap.js'), 'utf8');
const veJs = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'virtual_editor.js'), 'utf8');
const lgJs = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'line_gutter.js'), 'utf8');
assert.ok(platformJs.includes('__sykiMeasureCanvas'), 'platform.js must manage shared __sykiMeasureCanvas');
assert.ok(veJs.includes('getMeasureCanvasCtx'), 'virtual_editor.js must delegate to SykiPlatform.getMeasureCanvasCtx');
assert.ok(lgJs.includes('getMeasureCanvasCtx'), 'line_gutter.js must delegate to SykiPlatform.getMeasureCanvasCtx');
{
  const vm = require('node:vm');
  let createdCanvases = [];
  class FakeCanvas {
    constructor() {
      this.width = 300;
      this.height = 150;
      this._ctx = {
        font: '',
        measureText(s) {
          return { width: String(s).length * (this.font.includes('20px') ? 10 : 8) };
        },
      };
      createdCanvases.push(this);
    }
    getContext(kind) {
      return kind === '2d' ? this._ctx : null;
    }
  }
  const fakeDoc = {
    body: { appendChild() {}, removeChild() {} },
    createElement(tag) {
      if (tag === 'canvas') return new FakeCanvas();
      return { style: {}, classList: { add() {}, remove() {}, contains() { return false; } }, appendChild() {}, remove() {}, setAttribute() {}, addEventListener() {} };
    },
  };
  const sandbox = {
    window: null,
    document: fakeDoc,
    HTMLCanvasElement: FakeCanvas,
    Float64Array,
    getComputedStyle() {
      return {
        fontStyle: 'normal',
        fontWeight: '400',
        fontSize: '16px',
        fontFamily: 'monospace',
        lineHeight: '24px',
        paddingLeft: '0px',
        paddingRight: '0px',
        letterSpacing: 'normal',
        whiteSpace: 'pre-wrap',
        wordBreak: 'normal',
        overflowWrap: 'break-word',
        tabSize: '4',
      };
    },
    performance: { now: () => 0 },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    RegExp,
    Error,
    TypeError,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(platformJs, sandbox);
  vm.runInContext(textWrapJs, sandbox);
  vm.runInContext(veJs, sandbox);
  vm.runInContext(lgJs, sandbox);
  assert.equal(createdCanvases.length, 0, 'Canvas must be created lazily, not at module load');
  const fakeEditor = { clientWidth: 160, value: 'a'.repeat(40) };
  const rows1 = sandbox.LineGutter.rowsFor(fakeEditor);
  assert.equal(createdCanvases.length, 1, 'Expected exactly 1 shared canvas after LineGutter measurement');
  assert.equal(createdCanvases[0].width, 1, 'Shared measurement canvas width must be 1');
  assert.equal(createdCanvases[0].height, 1, 'Shared measurement canvas height must be 1');
  assert.ok(rows1 && rows1[0] >= 2, 'LineGutter.rowsFor should wrap long line using shared 1x1 canvas');
  // Simulate VirtualEditor mutating ctx.font on the shared context
  const lgFont = sandbox.__sykiMeasureCanvas.ctx.font;
  sandbox.__sykiMeasureCanvas.ctx.font = '20px sans-serif';
  // Subsequent LineGutter call with same font spec must restore its own font on the shared ctx
  fakeEditor.value = 'b'.repeat(40);
  const rows2 = sandbox.LineGutter.rowsFor(fakeEditor);
  assert.equal(createdCanvases.length, 1, 'Shared canvas must be reused without creating a second canvas');
  assert.equal(sandbox.__sykiMeasureCanvas.ctx.font, lgFont, 'LineGutter must restore its font on the shared canvas context');
  assert.equal(rows2[0], rows1[0], 'LineGutter wrap row count must remain consistent after shared ctx.font change');
}

// 8. Runtime deferred-boot hydration for ChromeOverlay and bottomLayout
(async () => {
  const vm = require('node:vm');
  const chromeOverlaySrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'chrome_overlay.js'), 'utf8');

  const chromeStateStart = appJs.indexOf('  let chromeOverlay = null;');
  const chromeStateEnd = appJs.indexOf('\n  function applyAppearance(appearance)', chromeStateStart);
  assert.ok(chromeStateStart > 0 && chromeStateEnd > chromeStateStart, 'Must locate ChromeOverlay state declarations in app.js');
  const chromeStateSrc = appJs.slice(chromeStateStart, chromeStateEnd);

  const deferredStart = appJs.indexOf('  let deferredBootJsPromise = null;');
  const deferredEnd = appJs.indexOf('  // 35 on-demand idle feature scripts', deferredStart);
  assert.ok(deferredStart > 0 && deferredEnd > deferredStart, 'Must locate deferred boot loader in app.js');
  const deferredBootSrc = appJs.slice(deferredStart, deferredEnd);

  const matchStart = appJs.indexOf('  const shortcutParseCache = new Map();');
  const matchEnd = appJs.indexOf('\n  function updateShortcutLabels()', matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, 'Must locate matchShortcut helpers in app.js');
  const matchShortcutSrc = appJs.slice(matchStart, matchEnd);

  const chromeStart = appJs.indexOf('  // --- The header and the status bar fade away');
  const chromeEnd = appJs.indexOf('  // --- Pinned Index Tabs:', chromeStart);
  assert.ok(chromeStart > 0 && chromeEnd > chromeStart, 'Must locate ChromeOverlay/bottomLayout/toggleZenMode block in app.js');
  const chromeBlockSrc = appJs.slice(chromeStart, chromeEnd);

  const escStart = appJs.indexOf('      if (!e.isComposing && e.keyCode !== 229 && isInteractiveToastOpen()) {');
  const escEnd = appJs.indexOf('      return;\n    }\n\n    // Toggle Zen Mode:', escStart);
  assert.ok(escStart > 0 && escEnd > escStart, 'Must locate Esc handler in app.js');
  const escSrc = appJs.slice(escStart, escEnd);

  const f6Start = appJs.indexOf('    // F6 / Shift+F6 by default');
  const f6End = appJs.indexOf('    // Full screen (F11 by default).', f6Start);
  assert.ok(f6Start > 0 && f6End > f6Start, 'Must locate F6 handler in app.js');
  const f6Src = appJs.slice(f6Start, f6End);

  const overflowStart = appJs.indexOf('\n  let statusOverflowController = null;');
  const overflowEnd = appJs.indexOf('  // External Agent / Slot config management removed for syki.', overflowStart);
  assert.ok(overflowStart > 0 && overflowEnd > overflowStart, 'Must locate status-overflow-menu block in app.js');
  const overflowSrc = appJs.slice(overflowStart, overflowEnd);

  function createDeferredHarness(opts = {}) {
    const styleProps = new Map();
    const winListeners = new Map();
    const docListeners = new Map();
    const observedEls = [];
    let resizeObserverInstances = 0;
    let loadScriptCalls = 0;
    let resolveLoad = null;

    function makeClassList(initial = []) {
      const set = new Set(initial);
      return {
        add(...cs) { cs.forEach(c => set.add(c)); },
        remove(...cs) { cs.forEach(c => set.delete(c)); },
        contains(c) { return set.has(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (set.has(c)) { set.delete(c); return false; }
            set.add(c); return true;
          }
          if (force) { set.add(c); return true; }
          set.delete(c); return false;
        }
      };
    }

    function makeEl(id, { classes = [], rect = { top: 0, left: 0, right: 100, bottom: 28, width: 100, height: 28 }, focusable = false } = {}) {
      const attrs = {};
      const el = {
        id,
        hidden: false,
        style: {
          setProperty(k, v) { styleProps.set(`${id}:${k}`, v); },
          getPropertyValue(k) { return styleProps.get(`${id}:${k}`) || ''; },
          removeProperty(k) { styleProps.delete(`${id}:${k}`); }
        },
        classList: makeClassList(classes),
        children: [],
        getBoundingClientRect: () => rect,
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        hasAttribute: (k) => k in attrs,
        contains(node) { return node === el || el.children.includes(node); },
        querySelector(sel) {
          if (sel === '.tp-scroll') return null;
          return el.children.find(c => c._focusable) || null;
        },
        querySelectorAll() { return el.children.filter(c => c._focusable); },
        addEventListener() {},
        removeEventListener() {},
        focus() { fakeDoc.activeElement = el; },
        _focusable: focusable
      };
      return el;
    }

    const headerBtn = makeEl('btn-menu', { focusable: true });
    const headerEl = makeEl('header', { rect: { top: 0, left: 0, right: 800, bottom: 32, width: 800, height: 32 } });
    headerEl.children.push(headerBtn);

    const statusBtn = makeEl('stat-overflow-btn', { rect: { top: 572, left: 760, right: 792, bottom: 600, width: 32, height: 28 }, focusable: true });
    const statusBarEl = makeEl('status-bar', { rect: { top: 572, left: 0, right: 800, bottom: 600, width: 800, height: 28 } });
    statusBarEl.children.push(statusBtn);

    const editorEl = makeEl('editor', { rect: { top: 32, left: 0, right: 800, bottom: 572, width: 800, height: 540 }, focusable: true });
    const floatingToast = makeEl('floating-toast', { classes: ['hidden'], rect: { top: 520, left: 500, right: 780, bottom: 560, width: 280, height: 40 } });
    const statusOverflowMenu = makeEl('status-overflow-menu', { classes: ['hidden'], rect: { top: 440, left: 600, right: 792, bottom: 560, width: 192, height: 120 } });
    const inlinePromptBar = makeEl('inline-prompt-bar', { classes: ['hidden', 'panel-dock-bottom'], rect: { top: 500, left: 0, right: 800, bottom: 560, width: 800, height: 60 } });
    const cliFilterBar = makeEl('cli-filter-bar', { classes: ['hidden'], rect: { top: 510, left: 0, right: 800, bottom: 560, width: 800, height: 50 } });

    const byId = {
      header: headerEl,
      'status-bar': statusBarEl,
      editor: editorEl,
      'floating-toast': floatingToast,
      'stat-overflow-btn': statusBtn,
      'status-overflow-menu': statusOverflowMenu,
      'inline-prompt-bar': inlinePromptBar,
      'cli-filter-bar': cliFilterBar,
    };

    const fakeDoc = {
      activeElement: editorEl,
      body: { classList: makeClassList() },
      documentElement: {
        clientHeight: 600,
        style: {
          setProperty(k, v) { styleProps.set(k, v); },
          getPropertyValue(k) { return styleProps.get(k) || ''; },
          removeProperty(k) { styleProps.delete(k); }
        }
      },
      getElementById: (id) => byId[id] || null,
      querySelector: () => null,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (docListeners.has(type)) docListeners.get(type).delete(fn);
      }
    };

    class FakeResizeObserver {
      constructor(cb) { this.cb = cb; resizeObserverInstances++; }
      observe(el) { observedEls.push(el); }
      disconnect() {}
    }

    const sandbox = {
      window: null,
      document: fakeDoc,
      ResizeObserver: FakeResizeObserver,
      MutationObserver: class { observe() {} disconnect() {} },
      innerWidth: 500,
      innerHeight: 600,
      NARROW_CHROME_BREAKPOINT: 760,
      __bootDeferredURL: '/__boot_deferred.js?v=test',
      __bootDeferredJSLoaded: false,
      config: {
        appearance: { autoHide: opts.autoHide !== undefined ? opts.autoHide : true },
        shortcuts: { focusChrome: 'F6', zenMode: 'Shift+F11' }
      },
      isMac: false,
      editorEl,
      editorSecondary: null,
      previewPane: null,
      secondaryPreviewPane: null,
      floatingToast,
      inlinePromptBar,
      cliFilterBar,
      statOverflowBtn: statusBtn,
      statusOverflowMenu,
      deferredMenusHydrated: false,
      isInteractiveToastOpen: () => false,
      getActiveEditor: () => editorEl,
      isDialogOpen: () => false,
      invalidateCharPixelMirrors: () => {},
      formatShortcutForDisplay: (s) => s,
      getEffectiveShortcut: () => 'Shift+F11',
      t: (k) => k,
      showMessage: () => {},
      syncFloatingToastOffset: () => {},
      renderStatusOverflowMenu: () => {},
      initImmersiveExit: () => {},
      makeAskBarFade: () => {},
      makeCliBarFade: () => {},
      dismissFloatingToast: () => {},
      loadScript: () => {
        loadScriptCalls++;
        if (opts.manualResolve) {
          return new Promise((resolve) => {
            resolveLoad = () => {
              vm.runInContext(chromeOverlaySrc, sandbox);
              resolve();
            };
          });
        }
        return Promise.resolve().then(() => {
          vm.runInContext(chromeOverlaySrc, sandbox);
        });
      },
      getComputedStyle: (el) => ({
        display: el && el.classList && el.classList.contains('hidden') ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1'
      }),
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (winListeners.has(type)) winListeners.get(type).delete(fn);
      },
      console, Math, Number, String, Array, Object, Map, Set, Promise, RegExp, Error, parseInt, parseFloat, setTimeout, clearTimeout
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    const script = [
      chromeStateSrc,
      'chromeOverlayAutoHide = !config || !config.appearance || config.appearance.autoHide !== false;',
      deferredBootSrc,
      matchShortcutSrc,
      chromeBlockSrc,
      overflowSrc,
      `function __dispatchEsc(e) {\n${escSrc}\n}`,
      `function __dispatchF6(e) {\n${f6Src}\n}`,
      'this.__api = { onDeferredBootScriptsLoaded, ensureDeferredBootScripts, toggleZenMode, __dispatchEsc, __dispatchF6, initChromeOverlay: typeof initChromeOverlay === "function" ? initChromeOverlay : null, initBottomLayout: typeof initBottomLayout === "function" ? initBottomLayout : null, getBottomLayout: typeof getBottomLayout === "function" ? getBottomLayout : null };'
    ].join('\n');
    vm.runInContext(script, sandbox);

    return {
      sandbox,
      fakeDoc,
      styleProps,
      winListeners,
      observedEls,
      editorEl,
      headerBtn,
      statusBtn,
      statusOverflowMenu,
      getLoadScriptCalls: () => loadScriptCalls,
      getResizeObserverInstances: () => resizeObserverInstances,
      resolveDeferredLoad: () => { if (resolveLoad) resolveLoad(); }
    };
  }

  // 8a. Deferred load hydrates chromeOverlay (autoHide + Zen sync) and bottomLayout (start + 4 overlays + idempotency)
  {
    const h = createDeferredHarness({ autoHide: true, manualResolve: true });
    assert.strictEqual(h.sandbox.ChromeOverlay, undefined, 'ChromeOverlay must start undefined in deferred boot');
    assert.strictEqual(h.sandbox.__api.initChromeOverlay && h.sandbox.__api.initChromeOverlay(), null, 'initChromeOverlay() returns null before deferred load');

    // User toggles Zen Mode before /__boot_deferred.js finishes loading
    h.sandbox.__api.toggleZenMode();
    assert.ok(h.fakeDoc.body.classList.contains('zen-mode'), 'toggleZenMode sets body.zen-mode immediately');
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'toggleZenMode before deferred load must trigger ensureDeferredBootScripts()');

    // Complete deferred script load
    h.resolveDeferredLoad();
    await new Promise(r => setImmediate(r));

    assert.ok(h.sandbox.ChromeOverlay && h.sandbox.ChromeOverlay.current, 'Deferred load must create window.ChromeOverlay.current');
    const overlay = h.sandbox.ChromeOverlay.current;
    assert.strictEqual(overlay.isEnabled(), true, 'initChromeOverlay must replay autoHide=true from config.appearance');
    assert.strictEqual(overlay.isZen(), true, 'initChromeOverlay must sync active zen-mode state');

    // bottomLayout must have started, published --ov-live-bottom, attached ResizeObserver and resize listener
    assert.strictEqual(h.styleProps.get('--ov-live-bottom'), '28px', 'bottomLayout.start() must publish --ov-live-bottom');
    assert.strictEqual(h.observedEls.length, 1, 'bottomLayout.start() must attach ResizeObserver to #status-bar');
    assert.strictEqual(h.winListeners.get('resize').size, 1, 'bottomLayout.start() must attach single resize listener');

    // Verify idempotency: repeated init calls must not recreate controller or attach duplicate listeners
    const beforeListeners = overlay.listenerCount();
    h.sandbox.__api.onDeferredBootScriptsLoaded();
    if (h.sandbox.__api.initChromeOverlay) h.sandbox.__api.initChromeOverlay();
    if (h.sandbox.__api.initBottomLayout) h.sandbox.__api.initBottomLayout();
    assert.strictEqual(h.sandbox.ChromeOverlay.current, overlay, 'initChromeOverlay must be idempotent');
    assert.strictEqual(overlay.listenerCount(), beforeListeners, 'Repeated initChromeOverlay must not attach duplicate listeners');
    assert.strictEqual(h.winListeners.get('resize').size, 1, 'Repeated initBottomLayout must not attach duplicate resize listeners');

    // Verify F6 cycles focus into header and Esc returns focus to editor
    let f6Prevented = false;
    h.sandbox.__api.__dispatchF6({ key: 'F6', code: 'F6', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() { f6Prevented = true; } });
    assert.strictEqual(f6Prevented, true, 'F6 must preventDefault after deferred load');
    assert.strictEqual(h.fakeDoc.activeElement, h.headerBtn, 'F6 must move focus to #header');

    h.sandbox.__api.__dispatchEsc({ key: 'Escape', isComposing: false, keyCode: 27, preventDefault() {} });
    assert.strictEqual(h.fakeDoc.activeElement, h.editorEl, 'Esc must return focus from chrome bar to #editor');

    // Verify #status-overflow-menu registration: mutual exclusion with competing right-popover and live getBottomInset()
    let competingClosed = false;
    let competingOpen = true;
    h.sandbox.ChromeOverlay.bottomLayout.register('status-ai-pop', {
      priority: 20,
      group: 'right-popover',
      isOpen: () => competingOpen,
      close: () => { competingClosed = true; competingOpen = false; }
    });
    h.statusBtn.onclick({ stopPropagation() {} });
    assert.strictEqual(competingClosed, true, 'Opening #status-overflow-menu must close competing right-popover overlays');
    assert.strictEqual(h.statusOverflowMenu.style.bottom, '34px', 'positionStatusOverflow must read live bl.getBottomInset() (28 + 6 = 34px)');
  }

  // 8b. Early F6 keypress before deferred load triggers ensureDeferredBootScripts() and focuses chrome bar after load
  {
    const h = createDeferredHarness({ autoHide: false, manualResolve: true });
    let prevented = false;
    h.sandbox.__api.__dispatchF6({ key: 'F6', code: 'F6', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() { prevented = true; } });
    assert.strictEqual(prevented, true, 'Early F6 must preventDefault while triggering deferred load');
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'Early F6 must trigger ensureDeferredBootScripts()');
    h.resolveDeferredLoad();
    await new Promise(r => setImmediate(r));
    assert.strictEqual(h.fakeDoc.activeElement, h.headerBtn, 'Early F6 must focus #header once deferred scripts load');
    assert.strictEqual(h.sandbox.ChromeOverlay.current.isEnabled(), false, 'initChromeOverlay must respect config.appearance.autoHide === false');
  }

  // 8c. Early #status-overflow-menu click before deferred load triggers ensureDeferredBootScripts() and repositions after load
  {
    const h = createDeferredHarness({ autoHide: true, manualResolve: true });
    h.statusBtn.onclick({ stopPropagation() {} });
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'Early #status-overflow-menu open must trigger ensureDeferredBootScripts()');
    h.resolveDeferredLoad();
    await new Promise(r => setImmediate(r));
    assert.strictEqual(h.styleProps.get('--ov-live-bottom'), '28px', 'Deferred load from #status-overflow-menu must start bottomLayout');
    assert.strictEqual(h.statusOverflowMenu.style.bottom, '34px', 'Deferred load must reposition open #status-overflow-menu using live getBottomInset()');
  }

  console.log(`PASS: startup_lazy_loading_test (${CORE_SCRIPTS.length} core scripts, 0/${IDLE_FEATURE_SCRIPTS.length} idle scripts in index.html/build.rs, ${ALL_LAZY_PARTIAL_IDS.length}/${ALL_LAZY_PARTIAL_IDS.length} lazy partials extracted & valid, lazy #editor-secondary, shared 1x1 canvas, deferred ChromeOverlay/bottomLayout hydration)`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
