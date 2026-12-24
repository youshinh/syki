'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource: extractFunction } = require('../../tests/helpers/source_extract.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const I18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));

function makeClassList(initial) {
  const set = new Set(initial || []);
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return !!force;
    }
  };
}

async function run() {
  // 1. writeCanvasPngToClipboard falls back to navigator.clipboard.write when copyPNGToClipboard is absent
  {
    const fnSrc = extractFunction(appSrc, /async\s+function\s+writeCanvasPngToClipboard\s*\(/);
    const written = [];
    const ctx = {
      window: { backend: {} },
      navigator: {
        clipboard: {
          async write(items) { written.push(items); }
        }
      },
      ClipboardItem: function (map) { this.map = map; }
    };
    vm.runInNewContext(fnSrc, ctx);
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
    const ctx = {
      window: { backend: {} },
      t: createTranslator(I18N, 'en'),
      getTabIdForEditor: () => 't1',
      getTab: () => ({ id: 't1', path: '' }),
      getNoteDir: async () => '/tmp',
      convertBlobToBase64: async () => ({ mimeType: 'image/png', base64: 'AA==' }),
      showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts })
    };
    vm.runInNewContext(fnSrc, ctx);
    await ctx.savePastedImageBlob({}, {}, 'pasteImageSaved', 't1');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].msg, I18N.en.fanchorImportUnavailable);
    assert.ok(!messages[0].msg.includes('not implemented on macOS yet'));
  }

  // 3. syncPluginsHubToolbarState hides #btn-plugins-open-folder and openPluginsFolder returns plain-language notice when absent
  {
    const syncSrc = extractFunction(appSrc, /function\s+syncPluginsHubToolbarState\s*\(/);
    const openSrc = extractFunction(appSrc, /async\s+function\s+openPluginsFolder\s*\(/);
    const openBtn = {
      disabled: false,
      classList: makeClassList(),
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; }
    };
    const errors = [];
    const ctx = {
      window: { backend: {} },
      document: {
        getElementById: (id) => (id === 'btn-plugins-open-folder' ? openBtn : null)
      },
      t: createTranslator(I18N, 'en'),
      isPluginsSafeMode: () => false,
      setPluginsHubError: (msg, opts) => errors.push({ msg, opts }),
      formatPluginErrorDetail: (err) => String((err && err.message) || err || ''),
      console: { warn: () => {} }
    };
    vm.runInNewContext(`${syncSrc}\n${openSrc}`, ctx);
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
    const ctx = {
      window: { backend: { getAppInfo: async () => ({ os: 'darwin' }) } },
      t: createTranslator(I18N, 'en'),
      showMessage: (msg, ms, opts) => messages.push({ msg, ms, opts }),
      ensureFeature: async () => { ensured = true; }
    };
    ctx.S = ctx;
    vm.runInNewContext(openSrc, ctx);
    ctx.openInlinePromptBar();
    assert.strictEqual(ensured, false, 'must not hydrate AI feature when queryLLMAsync is absent');
    assert.strictEqual(messages.length, 1);
    assert.strictEqual(messages[0].msg, I18N.en.aiBackendUnavailable);
  }

  // 5. loadPlatformCapabilities consumes globalHotkey=false and hides global hotkey shortcuts
  {
    const settingsSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'deferred_settings_help.js'), 'utf8');
    const loadSrc = extractFunction(appSrc, /async\s+function\s+loadPlatformCapabilities\s*\(/);
    const applyHotkeySrc = extractFunction(appSrc, /function\s+applyGlobalHotkeyCapabilityUI\s*\(/);
    const matchSrc = extractFunction(settingsSrc, /function\s+getMatchingShortcutsForGroup\s*\(/);
    let renderCalls = 0;
    const ctx = {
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
      shortcutsTableDirty: false,
      shortcutsTableRendered: true,
      config: { shortcuts: {} },
      DEFAULT_SHORTCUTS: { globalSummon: 'Cmd+Alt+M', quickCapture: 'Cmd+Shift+Q', togglePreview: 'Cmd+Shift+P' },
      t: (k) => k,
      applyImeGuardianCapabilityDefault: () => {},
      applyTrayCapabilityUI: () => {},
      renderShortcutsTable: () => { renderCalls += 1; },
      console: { warn: () => {} }
    };
    ctx.S = ctx;
    vm.runInNewContext(`${loadSrc}\n${applyHotkeySrc}\n${matchSrc}`, ctx);
    await ctx.loadPlatformCapabilities();
    assert.strictEqual(ctx.platformCapabilities.globalHotkey, false);
    assert.strictEqual(ctx.activeRecordingAction, null);
    assert.strictEqual(ctx.shortcutsTableDirty, true);
    assert.strictEqual(renderCalls, 1);

    const viewGroup = {
      titleKey: 'shortcutGroupView',
      actions: [
        { key: 'togglePreview', labelKey: 'shortcutActionTogglePreview' },
        { key: 'globalSummon', labelKey: 'shortcutActionGlobalSummon', needsBackend: 'updateGlobalShortcut', needsCapability: 'globalHotkey' },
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
