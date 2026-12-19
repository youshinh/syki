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
  'js/i18n/core.en.js',
  'js/i18n/menus_shortcuts.en.js',
  'js/i18n/ai_models.en.js',
  'js/i18n/voice_general.en.js',
  'js/i18n/search_files.en.js',
  'js/i18n/tasks_plugins.en.js',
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
  'js/features/tabs.js',
  'js/features/split_panes.js',
  'js/features/terminal.js',
  'js/features/ai.js',
  'js/features/files.js',
  'js/features/cli_and_diagrams.js',
  'js/features/voice.js',
  'js/features/navigation.js',
  'js/features/settings.js',
  'js/features/rpc_surface.js',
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

const indexHtml = fs.readFileSync(INDEX_PATH, 'utf8');
const loadedScripts = [...indexHtml.matchAll(/<script\s+src="([^"]+)"/g)].map(m => m[1].split('?')[0]);

// 1. Only the startup-essential external scripts are in index.html, and zero inline <script> blocks exist
assert.equal(loadedScripts.length, CORE_SCRIPTS.length, `Expected ${CORE_SCRIPTS.length} startup scripts in index.html, got ${loadedScripts.length}`);
assert.deepEqual(loadedScripts, CORE_SCRIPTS, 'Core script list or load order drifted');
assert.ok(loadedScripts.indexOf('js/backend_proxy.js') < loadedScripts.indexOf('js/platform.js'), 'backend_proxy.js must precede platform.js');
assert.ok(!/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/i.test(indexHtml.replace(/<script\s+src="[^"]+"><\/script>/gi, '')), 'index.html must not contain inline <script> blocks');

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

console.log(`PASS: startup_lazy_loading_test (${CORE_SCRIPTS.length} core scripts, 0/${IDLE_FEATURE_SCRIPTS.length} idle scripts in index.html/build.rs, ${ALL_LAZY_PARTIAL_IDS.length}/${ALL_LAZY_PARTIAL_IDS.length} lazy partials extracted & valid, lazy #editor-secondary, shared 1x1 canvas)`);
