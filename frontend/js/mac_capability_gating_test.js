'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource: extractFunction } = require('../../tests/helpers/source_extract.js');
const { createMockNode, createMockDocument } = require('../../tests/helpers/mock_dom.js');
const { createSandbox, loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const I18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));

async function run() {
  // 1. writeCanvasPngToClipboard falls back to navigator.clipboard.write when copyPNGToClipboard is absent
  {
    const fnSrc = extractFunction(appSrc, /async\s+function\s+writeCanvasPngToClipboard\s*\(/);
    const written = [];
    const ctx = createSandbox({
      window: { backend: {} },
      navigator: {
        clipboard: {
          async write(items) { written.push(items); }
        }
      },
      ClipboardItem: function (map) { this.map = map; }
    }, fnSrc);
    const fakeBlob = { size: 42, type: 'image/png' };
    const canvas = {
      toDataURL() { throw new Error('must not call toDataURL when copyPNGToClipboard is absent'); },
      toBlob(cb) { cb(fakeBlob); }
    };
    const ok = await ctx.writeCanvasPngToClipboard(canvas);
    assert.strictEqual(ok, true);
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0][0].map['image/png'], fakeBlob);
  }

  // 2. savePastedImageBlob shows plain-language notice when saveAsset is absent
  {
    const fnSrc = extractFunction(appSrc, /async\s+function\s+savePastedImageBlob\s*\(/);
    const messages = [];
    const ctx = createSandbox({
      window: { backend: {} },
      t: createTranslator(I18N, 'en'),
      getTabIdForEditor: () => 't1',
      getTab: () => ({ id: 't1', path: '' }),
      getNoteDir: async () => '/tmp',
      convertBlobToBase64: async () => ({ mimeType: 'image/png', base64: 'AA==' }),
      showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts })
    }, fnSrc);
    await ctx.savePastedImageBlob({}, {}, 'pasteImageSaved', 't1');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].msg, I18N.en.fanchorImportUnavailable);
    assert.ok(!messages[0].msg.includes('not implemented on macOS yet'));
  }

  // 3. syncPluginsHubToolbarState hides #btn-plugins-open-folder and openPluginsFolder returns plain-language notice when absent
  {
    const syncSrc = extractFunction(appSrc, /function\s+syncPluginsHubToolbarState\s*\(/);
    const openSrc = extractFunction(appSrc, /async\s+function\s+openPluginsFolder\s*\(/);
    const openBtn = createMockNode('button');
    const errors = [];
    const ctx = createSandbox({
      window: { backend: {} },
      document: {
        getElementById: (id) => (id === 'btn-plugins-open-folder' ? openBtn : null)
      },
      t: createTranslator(I18N, 'en'),
      isPluginsSafeMode: () => false,
      setPluginsHubError: (msg, opts) => errors.push({ msg, opts }),
      formatPluginErrorDetail: (err) => String((err && err.message) || err || ''),
      console: { warn: () => {} }
    }, `${syncSrc}\n${openSrc}`);
    ctx.syncPluginsHubToolbarState();
    assert.strictEqual(openBtn.classList.contains('hidden'), true);
    assert.strictEqual(openBtn.disabled, true);

    const ok = await ctx.openPluginsFolder();
    assert.strictEqual(ok, false);
    assert.strictEqual(errors[errors.length - 1].msg, I18N.en.pluginOpenFolderUnavailable);
  }

  // 4. openInlinePromptBar returns plain-language notice when backend exists without queryLLMAsync
  {
    const llmSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'deferred_llm_bars.js'), 'utf8');
    const openSrc = extractFunction(llmSrc, /function\s+openInlinePromptBar\s*\(/);
    const messages = [];
    let ensured = false;
    const globals = {
      window: { backend: { getAppInfo: async () => ({ os: 'darwin' }) } },
      t: createTranslator(I18N, 'en'),
      showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts }),
      ensureFeature: async () => { ensured = true; }
    };
    globals.S = globals;
    const ctx = createSandbox(globals, openSrc);
    ctx.openInlinePromptBar();
    assert.strictEqual(ensured, false, 'must not hydrate AI feature when queryLLMAsync is absent');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].msg, I18N.en.aiBackendUnavailable);
  }

  // 5. loadPlatformCapabilities consumes globalHotkey=false and hides global hotkey shortcuts & inline caption
  {
    const settingsModalHtml = fs.readFileSync(
      path.join(REPO_ROOT, 'frontend', 'partials', 'settings-modal.html'),
      'utf8'
    );
    assert.strictEqual(
      settingsModalHtml.includes('shortcutGlobalSummonDesc'),
      false,
      'settings-modal.html must not render a detached shortcutGlobalSummonDesc footer caption'
    );

    const loadSrc = extractFunction(appSrc, /async\s+function\s+loadPlatformCapabilities\s*\(/);
    const applyHotkeySrc = extractFunction(appSrc, /function\s+applyGlobalHotkeyCapabilityUI\s*\(/);
    const matchSrc = extractFunction(appSrc, /function\s+getMatchingShortcutsForGroup\s*\(/);
    const renderSrc = extractFunction(appSrc, /function\s+renderShortcutsTable\s*\(/);
    const groupsMatch = appSrc.match(/const\s+SHORTCUT_GROUPS\s*=\s*\[[\s\S]*?\n\s*\];/);
    assert.ok(groupsMatch, 'SHORTCUT_GROUPS definition must exist in app.js');

    const doc = createMockDocument();
    const shortcutsListBody = doc.createElement('tbody');
    doc.body.appendChild(shortcutsListBody);
    const filterInput = doc.createElement('input');
    filterInput.value = '';
    doc.registerElement('cfg-shortcuts-filter', filterInput);
    const shortcutsHintEl = doc.createElement('small');
    doc.registerElement('shortcuts-hint', shortcutsHintEl);

    let renderCalls = 0;
    const ctx = createSandbox({
      document: doc,
      window: {
        backend: {
          getPlatformCapabilities: async () => ({
            os: 'darwin',
            nativeImeSwitch: false,
            tray: false,
            globalHotkey: false
          }),
          updateGlobalShortcut: async () => true
        }
      },
      platformCapabilities: { os: 'darwin', nativeImeSwitch: true, tray: true, globalHotkey: true },
      activeRecordingAction: 'globalSummon',
      shortcutsTableDirty: true,
      shortcutsTableRendered: false,
      config: { shortcuts: {} },
      DEFAULT_SHORTCUTS: { globalSummon: 'Cmd+Alt+M', quickCapture: 'Cmd+Shift+Q', togglePreview: 'Cmd+Shift+P' },
      t: createTranslator(I18N, 'en'),
      getShortcutsListBody: () => shortcutsListBody,
      formatShortcutForDisplay: (s) => s,
      applyImeGuardianCapabilityDefault: () => {},
      applyTrayCapabilityUI: () => {},
      console: { warn: () => {} }
    }, `${groupsMatch[0]}\n${loadSrc}\n${applyHotkeySrc}\n${matchSrc}\n${renderSrc}`);
    ctx.S = ctx;

    // 5a. When globalHotkey=true and filter is empty, globalSummon renders its inline caption
    ctx.renderShortcutsTable(true);
    let descs = shortcutsListBody.querySelectorAll('small.shortcut-action-desc');
    assert.strictEqual(descs.length, 1, 'globalSummon row must render inline description when visible');
    assert.strictEqual(descs[0].textContent, I18N.en.shortcutGlobalSummonDesc);

    // 5b. Filtering by a term in shortcutGlobalSummonDesc keeps globalSummon and its caption visible
    filterInput.value = 'anywhere';
    ctx.renderShortcutsTable(true);
    descs = shortcutsListBody.querySelectorAll('small.shortcut-action-desc');
    assert.strictEqual(descs.length, 1, 'description terms must match globalSummon in filter');
    assert.strictEqual(descs[0].textContent, I18N.en.shortcutGlobalSummonDesc);

    // 5c. Filtering to exclude globalSummon hides the inline caption
    filterInput.value = 'togglePreview';
    ctx.renderShortcutsTable(true);
    descs = shortcutsListBody.querySelectorAll('small.shortcut-action-desc');
    assert.strictEqual(descs.length, 0, 'caption must not render when filter excludes globalSummon');

    // 5d. Zero-match filter renders only the empty row with no caption
    filterInput.value = 'zzz-no-match-shortcut';
    ctx.renderShortcutsTable(true);
    assert.strictEqual(shortcutsListBody.querySelectorAll('small.shortcut-action-desc').length, 0);
    assert.strictEqual(shortcutsListBody.querySelectorAll('tr.shortcut-empty-row').length, 1);

    // 5e. loadPlatformCapabilities sets globalHotkey=false, re-renders table, and hides globalSummon + caption
    filterInput.value = '';
    const origRender = ctx.renderShortcutsTable;
    ctx.renderShortcutsTable = (force) => {
      renderCalls += 1;
      return origRender(force);
    };
    await ctx.loadPlatformCapabilities();
    assert.strictEqual(ctx.platformCapabilities.globalHotkey, false);
    assert.strictEqual(ctx.activeRecordingAction, null);
    assert.strictEqual(renderCalls, 1);
    assert.strictEqual(
      shortcutsListBody.querySelectorAll('small.shortcut-action-desc').length,
      0,
      'caption must not render when globalHotkey capability is false'
    );

    const viewGroup = {
      titleKey: 'shortcutGroupView',
      actions: [
        { key: 'togglePreview', labelKey: 'shortcutActionTogglePreview' },
        { key: 'globalSummon', labelKey: 'shortcutActionGlobalSummon', descKey: 'shortcutGlobalSummonDesc', needsBackend: 'updateGlobalShortcut', needsCapability: 'globalHotkey' },
        { key: 'quickCapture', labelKey: 'shortcutActionQuickCapture', needsBackend: 'openQuickCapture', needsCapability: 'globalHotkey' }
      ]
    };
    const { visibleActions } = ctx.getMatchingShortcutsForGroup(viewGroup, []);
    assert.deepStrictEqual(visibleActions.map((a) => a.key), ['togglePreview']);
  }

  console.log('mac_capability_gating_test.js: all assertions passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
