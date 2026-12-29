const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SykiSettingsModal = require('./settings_modal.js');
const {
  createMockClassList: makeClassList,
  createMockControl: makeEl,
  createMockNode,
  createSettingsControlHarness,
} = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');
const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

function makeTabElements() {
  return {
    settingsModal: makeEl(['hidden']),
    tabBtnGeneral: makeEl(),
    tabBtnModel: makeEl(),
    tabBtnMedia: makeEl(),
    tabBtnTools: makeEl(),
    tabBtnShortcuts: makeEl(),
    paneGeneral: makeEl(['hidden']),
    paneModel: makeEl(['hidden']),
    paneMedia: makeEl(['hidden']),
    paneTools: makeEl(['hidden']),
    paneShortcuts: makeEl(['hidden']),
  };
}

function makeAutoDocHarness(config, extra = {}) {
  const docEls = { 'settings-modal': makeEl(['hidden']) };
  const getOrCreateEl = (id) => {
    if (!docEls[id]) docEls[id] = makeEl();
    return docEls[id];
  };
  const modal = SykiSettingsModal.create(Object.assign({
    document: Object.assign({
      getElementById: (id) => getOrCreateEl(id),
      activeElement: null,
    }, extra.document || {}),
    window: {},
    getConfig: () => config,
    getElements: () => ({ settingsModal: getOrCreateEl('settings-modal') }),
  }, extra.modalOpts || {}));
  return { docEls, getOrCreateEl, modal };
}

// 1. Tab switching normalizes legacy names, clears recording action, and defers per-tab IPC init
{
  let recording = 'save';
  const els = makeTabElements();
  els.settingsModal.querySelector = () => ({ classList: makeClassList() });
  const modal = SykiSettingsModal.create({
    document: { getElementById: () => null, activeElement: null },
    window: {},
    getConfig: () => ({ general: {}, text: {} }),
    getElements: () => els,
    getRecordingAction: () => recording,
    clearRecordingAction: () => { recording = null; },
  });

  modal.switchTab('autocomplete'); // legacy alias -> model
  assert.strictEqual(els.tabBtnModel.classList.contains('active'), true);
  assert.strictEqual(els.paneModel.classList.contains('hidden'), false);
  assert.strictEqual(els.paneGeneral.classList.contains('hidden'), true);
  assert.strictEqual(recording, null);

  // Legacy media aliases -> media
  for (const alias of ['voice', 'vision', 'image']) {
    modal.switchTab(alias);
    assert.strictEqual(els.tabBtnMedia.classList.contains('active'), true, `${alias} -> media`);
    assert.strictEqual(els.paneMedia.classList.contains('hidden'), false, `${alias} shows paneMedia`);
    assert.strictEqual(els.paneModel.classList.contains('hidden'), true, `${alias} hides paneModel`);
  }

  // Legacy tools aliases -> tools
  for (const alias of ['agent', 'cli', 'semantic', 'search']) {
    modal.switchTab(alias);
    assert.strictEqual(els.tabBtnTools.classList.contains('active'), true, `${alias} -> tools`);
    assert.strictEqual(els.paneTools.classList.contains('hidden'), false, `${alias} shows paneTools`);
  }

  // Legacy general aliases -> general
  for (const alias of ['sync', 'scraps', 'text']) {
    modal.switchTab(alias);
    assert.strictEqual(els.tabBtnGeneral.classList.contains('active'), true, `${alias} -> general`);
    assert.strictEqual(els.paneGeneral.classList.contains('hidden'), false, `${alias} shows paneGeneral`);
  }
}

// 2. Cancel restores live-mutated config fields from snapshot and closes modal
{
  const config = {
    default_agent: 'gemini-cli',
    general: { language: 'en', theme: 'dark', toolbarLayout: { order: ['b'], hidden: [] } },
    shortcuts: { save: 'Ctrl+K' },
  };
  const snap = {
    default_agent: 'claude-code',
    general: { language: 'ja', theme: 'light', toolbarLayout: { order: ['a'], hidden: [] } },
    shortcuts: { save: 'Ctrl+S' },
  };
  const calls = [];
  const editor = makeEl();
  const settingsModal = makeEl();
  const modal = SykiSettingsModal.create({
    document: { getElementById: () => null },
    window: {},
    getConfig: () => config,
    getSnapshot: () => snap,
    getElements: () => ({ settingsModal }),
    clearRecordingAction: () => calls.push('clearRec'),
    clearShortcutParseCache: () => calls.push('clearCache'),
    updateShortcutLabels: () => calls.push('updateLabels'),
    applyLanguage: () => calls.push('applyLang'),
    applyTheme: () => calls.push('applyTheme'),
    applyChromeLayout: () => calls.push('applyChrome'),
    getActiveEditor: () => editor,
  });

  modal.cancel();
  assert.strictEqual(config.general.language, 'ja');
  assert.strictEqual(config.general.theme, 'light');
  assert.strictEqual(config.shortcuts.save, 'Ctrl+S');
  assert.deepStrictEqual(config.general.toolbarLayout.order, ['a']);
  assert.strictEqual(settingsModal.classList.contains('hidden'), true);
  assert.strictEqual(editor.focused, true);
  assert.ok(calls.includes('applyLang'));
  assert.ok(calls.includes('applyTheme'));
  assert.ok(calls.includes('applyChrome'));
}

// 3. Stale provider detection response is ignored
(async () => {
  const lineEl = makeEl(['hidden']);
  const urlEl = { value: 'http://localhost:11434' };
  let resolveFirst;
  let callCount = 0;
  let lastProvider = null;
  const modal = SykiSettingsModal.create({
    document: {
      getElementById: (id) => (id === 'text-provider-detect-line' ? lineEl : id === 'cfg-base-url' ? urlEl : null),
    },
    window: {
      backend: {
        detectLLMProvider: () => {
          callCount++;
          if (callCount === 1) return new Promise((r) => { resolveFirst = r; });
          return Promise.resolve('openai');
        },
      },
    },
    getConfig: () => ({}),
    setLastDetectedProvider: (p) => { lastProvider = p; },
    renderProviderDetectLine: () => {},
  });

  const p1 = modal.updateProviderDetection();
  urlEl.value = 'https://api.openai.com/v1';
  await modal.updateProviderDetection();
  resolveFirst('ollama');
  await p1;

  assert.strictEqual(lastProvider, 'openai');
  assert.strictEqual(lineEl.classList.contains('hidden'), false);

  // 4. inferBaseUrlForModel & shouldAutoFillBaseUrl
  const { inferBaseUrlForModel, shouldAutoFillBaseUrl } = SykiSettingsModal;
  assert.strictEqual(inferBaseUrlForModel('gemini-decision-1', { kind: 'action' }), 'https://generativelanguage.googleapis.com');
  assert.strictEqual(inferBaseUrlForModel('gemini-3.8-flash'), 'https://generativelanguage.googleapis.com');
  assert.strictEqual(inferBaseUrlForModel('gemini-embedding-2', { kind: 'embed' }), 'https://generativelanguage.googleapis.com');
  assert.strictEqual(inferBaseUrlForModel('gpt-6-luna', { kind: 'action' }), 'https://api.openai.com/v1');
  assert.strictEqual(inferBaseUrlForModel('gpt-6.1-sol'), 'https://api.openai.com/v1');
  assert.strictEqual(inferBaseUrlForModel('text-embedding-3-small', { kind: 'embed' }), 'https://api.openai.com/v1');
  assert.strictEqual(inferBaseUrlForModel('google/gemini-3.8-flash'), 'https://openrouter.ai/api/v1');
  assert.strictEqual(inferBaseUrlForModel('anthropic/claude-sonnet-5-5'), 'https://openrouter.ai/api/v1');
  assert.strictEqual(inferBaseUrlForModel('gemma4:latest'), 'http://localhost:11434');
  assert.strictEqual(inferBaseUrlForModel('qwen3-vl:latest'), 'http://localhost:11434');
  assert.strictEqual(inferBaseUrlForModel('bge-m3', { kind: 'embed' }), 'http://localhost:11434');
  assert.strictEqual(inferBaseUrlForModel(''), null);

  assert.strictEqual(shouldAutoFillBaseUrl('', 'https://generativelanguage.googleapis.com'), true);
  assert.strictEqual(shouldAutoFillBaseUrl('http://localhost:11434', 'https://api.openai.com/v1'), true);
  assert.strictEqual(shouldAutoFillBaseUrl('https://custom.internal/v1', 'https://api.openai.com/v1'), false);
  assert.strictEqual(shouldAutoFillBaseUrl('http://localhost:1234/v1', 'http://localhost:11434'), false);

  assert.strictEqual(inferBaseUrlForModel('gemini'), 'https://generativelanguage.googleapis.com');
  assert.strictEqual(inferBaseUrlForModel('models/gemini-3.8-flash'), 'https://generativelanguage.googleapis.com');
  assert.strictEqual(inferBaseUrlForModel('gpt'), 'https://api.openai.com/v1');
  assert.strictEqual(inferBaseUrlForModel('chatgpt-4o-latest'), 'https://api.openai.com/v1');
  assert.strictEqual(inferBaseUrlForModel('claude-sonnet-4'), 'https://openrouter.ai/api/v1');

  // 5. open() infers baseUrl for text/vision when saved config leaves baseUrl empty
  {
    const { docEls, modal } = makeAutoDocHarness({
      general: {},
      text: { model: 'gemini-4-argon', baseUrl: '' },
      vision: { model: 'qwen3-vl:latest', baseUrl: '' },
    });
    modal.open();
    assert.strictEqual(docEls['cfg-base-url'].value, 'https://generativelanguage.googleapis.com');
    assert.strictEqual(docEls['cfg-vision-base-url'].value, 'http://localhost:11434');
  }

  // 6. open() restores textFast and textThinking provider/model/url
  {
    const { docEls, modal } = makeAutoDocHarness({
      general: {},
      text: { model: 'gemini-4-argon', baseUrl: 'https://generativelanguage.googleapis.com' },
      textFast: { baseUrl: 'syki-lite://local', model: 'syki-lite-v5', apiKey: '', maxOutputChars: 300 },
      textThinking: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', apiKey: 'sk-test', maxOutputChars: 0 },
      vision: { model: 'qwen3-vl:latest', baseUrl: '' },
    });
    modal.open();
    assert.strictEqual(docEls['cfg-fast-provider'].value, 'syki-lite');
    assert.strictEqual(docEls['cfg-fast-model'].value, 'syki-lite-v5');
    assert.strictEqual(docEls['cfg-fast-url'].value, 'syki-lite://local');
    assert.strictEqual(docEls['cfg-thinking-provider'].value, 'deepseek');
    assert.strictEqual(docEls['cfg-thinking-model'].value, 'deepseek-reasoner');
    assert.strictEqual(docEls['cfg-thinking-key'].value, 'sk-test');
    assert.strictEqual(docEls['cfg-fast-override-box'].open, true);
    assert.strictEqual(docEls['cfg-thinking-override-box'].open, true);
  }

  // 7. open() captures invoking trigger and close() restores focus to it when visible
  {
    const triggerBtn = makeEl();
    triggerBtn.isConnected = true;
    triggerBtn.getBoundingClientRect = () => ({ width: 28, height: 28 });
    const editor = makeEl();
    const { modal } = makeAutoDocHarness(
      { general: {}, text: {}, vision: {} },
      {
        document: { activeElement: triggerBtn, body: makeEl() },
        modalOpts: { getActiveEditor: () => editor },
      }
    );
    modal.open();
    modal.close();
    assert.strictEqual(triggerBtn.focused, true, 'close() restores focus to invoking trigger');
    assert.strictEqual(editor.focused, false, 'close() does not steal focus to editor when trigger is restorable');
  }

  // 8. Deferred per-tab IPC init: AI only refreshes PII filter; SpeechSettings waits for media; SemanticSettings waits for tools
  {
    const events = [];
    const els = makeTabElements();
    const modal = SykiSettingsModal.create({
      document: { getElementById: () => null, activeElement: null },
      window: {
        SpeechSettings: {
          init: () => events.push('speech:init'),
          load: () => events.push('speech:load'),
          reset: () => events.push('speech:reset'),
        },
        SemanticSettings: {
          init: () => events.push('semantic:init'),
          load: () => events.push('semantic:load'),
        },
      },
      getConfig: () => ({ general: {}, text: {} }),
      getElements: () => els,
      refreshPiiFilterLocalUi: () => events.push('pii:refresh'),
    });

    const waitTick = () => new Promise((r) => setTimeout(r, 40));

    modal.switchTab('model');
    await waitTick();
    assert.deepStrictEqual(events, ['pii:refresh'], 'AI tab only triggers PII filter refresh');

    modal.switchTab('media');
    await waitTick();
    assert.deepStrictEqual(events, ['pii:refresh', 'speech:init', 'speech:load'], 'Voice & Media tab triggers SpeechSettings once');

    modal.switchTab('tools');
    await waitTick();
    assert.deepStrictEqual(
      events,
      ['pii:refresh', 'speech:init', 'speech:load', 'semantic:init', 'semantic:load'],
      'Tools & Search tab triggers SemanticSettings once'
    );

    // Revisiting tabs does not re-initialize
    modal.switchTab('model');
    await waitTick();
    modal.switchTab('media');
    await waitTick();
    modal.switchTab('tools');
    await waitTick();
    assert.strictEqual(events.length, 5, 'Revisiting tabs does not re-run deferred init');

    // Reopening the modal resets SpeechSettings before any subsequent save and re-arms media tab init
    modal.open();
    assert.strictEqual(events[events.length - 1], 'speech:reset', 'open() calls SpeechSettings.reset() via resetTabInit()');
    await waitTick();
    assert.strictEqual(events.length, 6, 'open() stays on general tab without loading SpeechSettings');

    modal.switchTab('media');
    await waitTick();
    assert.deepStrictEqual(
      events.slice(5),
      ['speech:reset', 'speech:init', 'speech:load'],
      'revisiting media tab after reopen re-runs SpeechSettings init and load'
    );
  }

  // 9. open() populates cfg-scrap-dir from config.scraps.scrapDir and ignores legacy flat config.scrap_dir
  {
    const makeModalWithConfig = (cfg) => {
      const docEls = { 'settings-modal': makeEl(['hidden']) };
      const getOrCreateEl = (id) => {
        if (!docEls[id]) docEls[id] = makeEl();
        return docEls[id];
      };
      const modal = SykiSettingsModal.create({
        document: { getElementById: (id) => getOrCreateEl(id), activeElement: null },
        window: {},
        getConfig: () => cfg,
        getElements: () => ({ settingsModal: getOrCreateEl('settings-modal') }),
      });
      modal.open();
      return docEls['cfg-scrap-dir'].value;
    };

    assert.strictEqual(
      makeModalWithConfig({ general: {}, text: {}, scraps: { scrapDir: 'D:\\my-scraps' }, scrap_dir: 'C:\\legacy-scraps' }),
      'D:\\my-scraps',
      'cfg-scrap-dir reads canonical config.scraps.scrapDir'
    );
    assert.strictEqual(
      makeModalWithConfig({ general: {}, text: {}, scrap_dir: 'C:\\legacy-scraps' }),
      '~/Documents/syki-sok/scraps',
      'cfg-scrap-dir falls back to default path instead of legacy flat config.scrap_dir'
    );
  }

  // 10. savePersistentConfig strips legacy flat scrap keys before serializing, and app.js has no legacy scrap shims
  {
    const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(!appSrc.includes('legacyScrapSettings'), 'legacyScrapSettings shim is removed from app.js');
    assert.ok(!appSrc.includes('config.scrap_dir ='), 'Settings save does not dual-write config.scrap_dir');
    assert.ok(!appSrc.includes('|| config.scrap_dir'), 'openSettings does not fall back to config.scrap_dir');

    const persistStart = appSrc.indexOf('async function persistConfigPayload(');
    assert.ok(persistStart > 0, 'persistConfigPayload found in app.js');
    const persistFnSrc = appSrc.slice(persistStart, appSrc.indexOf('\n  }\n', persistStart) + 4);
    const start = appSrc.indexOf('async function savePersistentConfig()');
    assert.ok(start > 0, 'savePersistentConfig found in app.js');
    const fnSrc = appSrc.slice(start, appSrc.indexOf('\n  }\n', start) + 4);
    const runSave = new Function(
      'config', 'localStorage', 'window', 'backendConfigLoadFailed', 'showMessage', 't',
      `${persistFnSrc}\n${fnSrc}\nreturn savePersistentConfig();`
    );

    const cfg = {
      scraps: { scrapDir: 'D:\\canonical-scraps', maxPipeSizeMB: 25 },
      scrap_dir: 'C:\\legacy-scraps',
      max_pipe_size_mb: 12,
    };
    let localCopy = null;
    let savedJson = null;
    const ok = await runSave(
      cfg,
      {},
      {
        SecretStrip: { saveLocalCopy: (_ls, c) => { localCopy = JSON.parse(JSON.stringify(c)); } },
        backend: { saveConfig: async (json) => { savedJson = json; } },
      },
      false,
      () => {},
      (k) => k
    );
    assert.strictEqual(ok, true);
    assert.ok(localCopy, 'localStorage copy written');
    assert.ok(!('scrap_dir' in localCopy), 'localStorage payload omits scrap_dir');
    assert.ok(!('max_pipe_size_mb' in localCopy), 'localStorage payload omits max_pipe_size_mb');
    assert.strictEqual(localCopy.scraps.scrapDir, 'D:\\canonical-scraps');
    assert.strictEqual(localCopy.scraps.maxPipeSizeMB, 25);

    const saved = JSON.parse(savedJson);
    assert.ok(!('scrap_dir' in saved), 'saveConfig payload omits scrap_dir');
    assert.ok(!('max_pipe_size_mb' in saved), 'saveConfig payload omits max_pipe_size_mb');
    assert.strictEqual(saved.scraps.scrapDir, 'D:\\canonical-scraps');
    assert.strictEqual(saved.scraps.maxPipeSizeMB, 25);
  }

  // 11. validateUrlValue and validateNumericValue pure helpers
  {
    const { validateUrlValue, validateNumericValue } = SykiSettingsModal;
    assert.strictEqual(validateUrlValue('').valid, true, 'empty URL is allowed');
    assert.strictEqual(validateUrlValue('https://api.openai.com/v1').valid, true, 'https URL valid');
    assert.strictEqual(validateUrlValue('http://localhost:11434').valid, true, 'http URL valid');
    assert.strictEqual(validateUrlValue('syki-lite://local').valid, true, 'syki-lite URL valid');
    assert.strictEqual(validateUrlValue('ftp://bad').valid, false, 'ftp URL rejected');
    assert.strictEqual(validateUrlValue('not a url').valid, false, 'malformed URL rejected');
    assert.strictEqual(validateUrlValue('http://').valid, false, 'URL without host rejected');
    assert.strictEqual(validateUrlValue('syki-lite://').valid, false, 'syki-lite without host rejected');
    assert.strictEqual(validateUrlValue('https://api.openai.com/v1 bad').valid, false, 'URL with whitespace rejected');
    assert.strictEqual(
      validateUrlValue('syki-ghost://local', { allowedProtocols: ['http:', 'https:', 'syki-lite:', 'syki-ghost:'] }).valid,
      true,
      'syki-ghost allowed for autocomplete override'
    );

    assert.strictEqual(validateNumericValue('', { min: 0, max: 32000, allowEmpty: true }).valid, true, 'empty optional numeric allowed');
    assert.strictEqual(validateNumericValue('', { min: 5, max: 100, allowEmpty: false }).valid, false, 'empty required numeric rejected');
    assert.strictEqual(validateNumericValue('30', { min: 5, max: 100, allowEmpty: false }).valid, true, 'in-range numeric valid');
    assert.strictEqual(validateNumericValue('-1', { min: 0, max: 32000, allowEmpty: true }).valid, false, 'negative numeric rejected');
    assert.strictEqual(validateNumericValue('32001', { min: 0, max: 32000, allowEmpty: true }).valid, false, 'above max rejected');
    assert.strictEqual(validateNumericValue('4', { min: 5, max: 100, allowEmpty: false }).valid, false, 'below min rejected');
    assert.strictEqual(validateNumericValue('abc', { min: 0, max: 100, allowEmpty: true }).valid, false, 'non-numeric string rejected');
    assert.strictEqual(validateNumericValue('', { min: 0, max: 100, allowEmpty: true, badInput: true }).valid, false, 'DOM badInput rejected');
  }

  // 12. Dirty tracking, inline discard guard, Keep editing, and Discard
  {
    const listeners = {};
    const makeRichEl = (id, opts = {}) => {
      const attrs = Object.assign({}, opts.attrs || {});
      const el = {
        id,
        tagName: (opts.tagName || 'DIV').toUpperCase(),
        type: opts.type || '',
        value: opts.value || '',
        checked: !!opts.checked,
        disabled: false,
        textContent: '',
        dataset: {},
        focused: false,
        open: !!opts.open,
        children: [],
        parentElement: null,
        parentNode: null,
        nextSibling: null,
        classList: makeClassList(opts.classes || []),
        addEventListener: (ev, fn) => { (listeners[id + ':' + ev] ||= []).push(fn); },
        focus() { this.focused = true; },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; },
        hasAttribute: (k) => k in attrs,
        querySelector: () => null,
        querySelectorAll: () => [],
        contains: () => false,
        closest: () => null,
      };
      return el;
    };

    const docEls = {};
    const reg = (el) => { docEls[el.id] = el; return el; };
    const settingsModal = reg(makeRichEl('settings-modal', { classes: ['hidden'] }));
    const footerDefault = reg(makeRichEl('settings-footer-default'));
    const dirtyIndicator = reg(makeRichEl('settings-dirty-indicator', { classes: ['hidden'] }));
    const discardBar = reg(makeRichEl('settings-discard-bar', { classes: ['hidden'] }));
    const keepBtn = reg(makeRichEl('btn-keep-editing-settings'));
    const saveBtn = reg(makeRichEl('btn-save-settings'));
    const baseUrlInput = reg(makeRichEl('cfg-base-url', { tagName: 'INPUT', type: 'text' }));
    const autoSaveCb = reg(makeRichEl('cfg-autosave', { tagName: 'INPUT', type: 'checkbox' }));
    const searchInput = reg(makeRichEl('cfg-settings-search', { tagName: 'INPUT', type: 'text' }));
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? [baseUrlInput, autoSaveCb, searchInput] : []);

    const config = {
      general: { language: 'en', theme: 'olive', autoSave: true },
      text: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.1-sol' },
      vision: {},
    };
    let snap = null;
    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => docEls[id] || null,
        activeElement: null,
      },
      window: {},
      getConfig: () => config,
      getSnapshot: () => snap,
      setSnapshot: (s) => { snap = s; },
      getElements: () => ({ settingsModal }),
    });

    modal.open();
    assert.strictEqual(modal.isDirty(), false, 'modal starts clean after open()');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator hidden when clean');

    // Clean requestCancel closes immediately without showing discard bar
    assert.strictEqual(modal.requestCancel(), true, 'clean requestCancel closes immediately');
    assert.strictEqual(settingsModal.classList.contains('hidden'), true);
    assert.strictEqual(discardBar.classList.contains('hidden'), true);

    // Reopen, edit a field -> dirty indicator shows, requestCancel shows discard bar & focuses Keep editing
    modal.open();
    searchInput.value = 'api';
    (listeners['settings-modal:input'] || []).forEach((fn) => fn({ target: searchInput }));
    assert.strictEqual(modal.isDirty(), false, 'typing in #cfg-settings-search does not mark modal dirty');

    baseUrlInput.value = 'https://custom.example.com/v1';
    (listeners['settings-modal:input'] || []).forEach((fn) => fn({ target: baseUrlInput }));
    assert.strictEqual(modal.isDirty(), true, 'editing #cfg-base-url marks modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, 'dirty indicator visible when dirty');

    assert.strictEqual(modal.requestCancel(), false, 'dirty requestCancel intercepts dismissal');
    assert.strictEqual(settingsModal.classList.contains('hidden'), false, 'modal stays open');
    assert.strictEqual(discardBar.classList.contains('hidden'), false, 'inline discard bar shown');
    assert.strictEqual(footerDefault.classList.contains('hidden'), true, 'default footer hidden while discard bar shown');
    assert.strictEqual(keepBtn.focused, true, 'Keep editing receives focus');

    // Keep editing hides discard bar and keeps modal open
    modal.hideDiscardBar({ restoreFocus: true });
    assert.strictEqual(discardBar.classList.contains('hidden'), true);
    assert.strictEqual(footerDefault.classList.contains('hidden'), false);
    assert.strictEqual(saveBtn.focused, true, 'focus restored to Save button fallback');

    // Editing back to original value clears dirty state
    baseUrlInput.value = 'https://api.openai.com/v1';
    (listeners['settings-modal:input'] || []).forEach((fn) => fn({ target: baseUrlInput }));
    assert.strictEqual(modal.isDirty(), false, 'reverting field value restores clean state');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true);
  }

  // 13. validateForm switches tab/tier, opens ancestor <details>, renders aria-describedby error, focuses, and clears on input
  {
    const createdById = {};
    const modalListeners = {};
    const makeDomNode = (id, opts = {}) => {
      const attrs = Object.assign({}, opts.attrs || {});
      const node = {
        id: id || '',
        tagName: (opts.tagName || 'DIV').toUpperCase(),
        type: opts.type || '',
        value: opts.value || '',
        checked: !!opts.checked,
        textContent: '',
        className: '',
        dataset: Object.assign({}, opts.dataset || {}),
        focused: false,
        open: !!opts.open,
        children: [],
        parentElement: null,
        parentNode: null,
        nextSibling: null,
        classList: makeClassList(opts.classes || []),
        addEventListener: (ev, fn) => { (modalListeners[ev] ||= []).push(fn); },
        focus() { this.focused = true; },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: (k) => { delete attrs[k]; },
        hasAttribute: (k) => k in attrs,
        appendChild(child) {
          child.parentElement = this;
          child.parentNode = this;
          this.children.push(child);
          if (child.id) createdById[child.id] = child;
          return child;
        },
        insertBefore(child, _ref) {
          return this.appendChild(child);
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx >= 0) this.children.splice(idx, 1);
          if (child.id) delete createdById[child.id];
          child.parentElement = null;
          child.parentNode = null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      if (id) createdById[id] = node;
      return node;
    };

    const settingsModal = makeDomNode('settings-modal', { classes: ['hidden'] });
    settingsModal.contains = () => false;
    const tabBtnGeneral = makeDomNode('tab-btn-general', { classes: ['active'] });
    const tabBtnModel = makeDomNode('tab-btn-model');
    const paneGeneral = makeDomNode('pane-general');
    const paneModel = makeDomNode('pane-model', { classes: ['hidden'] });
    const tierSelect = makeDomNode('cfg-text-tier-select', { value: 'standard' });
    const tierPanelStd = makeDomNode('text-tier-panel-standard');
    const tierPanelFast = makeDomNode('text-tier-panel-fast', { classes: ['hidden'] });
    const detailsBox = makeDomNode('fast-override-details', { tagName: 'DETAILS', open: false });
    const formGroup = makeDomNode('fast-url-group');
    const fastUrlInput = makeDomNode('cfg-fast-url', { tagName: 'INPUT', type: 'text', value: 'ftp://bad' });
    const baseUrlInput = makeDomNode('cfg-base-url', { tagName: 'INPUT', type: 'text', value: 'https://api.openai.com/v1' });
    const autoTokensInput = makeDomNode('cfg-auto-tokens', { tagName: 'INPUT', type: 'number', value: '30', attrs: { min: '5', max: '100' } });

    formGroup.appendChild(fastUrlInput);
    detailsBox.appendChild(formGroup);
    tierPanelFast.appendChild(detailsBox);
    paneModel.appendChild(tierPanelStd);
    paneModel.appendChild(tierPanelFast);
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? [baseUrlInput, fastUrlInput, autoTokensInput] : []);

    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => createdById[id] || null,
        createElement: (tag) => makeDomNode('', { tagName: tag }),
        activeElement: null,
      },
      window: {},
      t: (k) => (k === 'settingsValidationInvalidUrl' ? 'Invalid URL (localized)' : k),
      getConfig: () => ({ general: {}, text: { baseUrl: 'https://api.openai.com/v1' }, textFast: { baseUrl: 'ftp://bad' }, autocomplete: { maxTokens: 30 }, vision: {} }),
      getElements: () => ({ settingsModal, tabBtnGeneral, tabBtnModel, paneGeneral, paneModel }),
    });

    modal.open();
    const res = modal.validateForm();
    assert.strictEqual(res.valid, false, 'invalid fast URL fails validation');
    assert.strictEqual(paneModel.classList.contains('hidden'), false, 'switches to AI tab');
    assert.strictEqual(tierSelect.value, 'fast', 'switches to Fast tier');
    assert.strictEqual(tierPanelFast.classList.contains('hidden'), false, 'shows Fast tier panel');
    assert.strictEqual(detailsBox.open, true, 'opens ancestor <details>');
    assert.strictEqual(fastUrlInput.getAttribute('aria-invalid'), 'true', 'sets aria-invalid="true"');
    assert.strictEqual(fastUrlInput.getAttribute('aria-describedby'), 'cfg-fast-url-error', 'links aria-describedby');
    assert.strictEqual(createdById['cfg-fast-url-error'].textContent, 'Invalid URL (localized)', 'renders localized inline error');
    assert.strictEqual(fastUrlInput.focused, true, 'focuses first invalid field');

    // Correcting input clears error state and message
    fastUrlInput.value = 'https://api.openai.com/v1';
    (modalListeners.input || []).forEach((fn) => fn({ target: fastUrlInput }));
    assert.strictEqual(fastUrlInput.getAttribute('aria-invalid'), null, 'clears aria-invalid on input');
    assert.strictEqual(fastUrlInput.getAttribute('aria-describedby'), null, 'clears aria-describedby on input');
    assert.strictEqual(createdById['cfg-fast-url-error'], undefined, 'removes error node on input');
    assert.strictEqual(modal.validateForm().valid, true, 're-validation succeeds after correction');
  }

  // 14. open() hydrates PII controls via deps.syncPiiMaskSettingsUi before capturing baseline
  {
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const dirtyIndicator = makeControl('settings-dirty-indicator', { tagName: 'SPAN', type: '', classes: ['hidden'] });
    const discardBar = makeControl('settings-discard-bar', { tagName: 'DIV', type: '', classes: ['hidden'] });
    const piiEnabled = makeControl('cfg-pii-enabled', { type: 'checkbox', checked: true });
    const piiPreset = makeControl('cfg-pii-preset', { tagName: 'SELECT', type: '', value: 'balanced' });
    const piiConfirm = makeControl('cfg-pii-confirm-mode', { tagName: 'SELECT', type: '', value: 'ask' });
    const piiKey = makeControl('cfg-pii-key', { type: 'checkbox', checked: true });
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? [piiEnabled, piiPreset, piiConfirm, piiKey] : []);

    let syncCalls = 0;
    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => ({ general: {}, text: {}, vision: {} }),
      getElements: () => ({ settingsModal }),
      syncPiiMaskSettingsUi: () => {
        syncCalls++;
        // Simulate loading custom PII settings from localStorage
        piiEnabled.checked = false;
        piiPreset.value = 'strict';
        piiConfirm.value = 'auto';
        piiKey.checked = false;
      },
    });

    modal.open();
    assert.strictEqual(syncCalls, 1, 'syncPiiMaskSettingsUi called during open()');
    assert.strictEqual(modal.isDirty(), false, 'custom hydrated PII settings do not trigger dirty state');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator stays hidden');
    assert.strictEqual(modal.requestCancel(), true, 'requestCancel closes immediately without discard warning');
    assert.strictEqual(discardBar.classList.contains('hidden'), true, 'discard bar stays hidden');
    assert.strictEqual(settingsModal.classList.contains('hidden'), true, 'modal closed cleanly');
  }

  // 15. syncBaselineControls updates only specified non-ignored controls and preserves unrelated dirty edits
  {
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const dirtyIndicator = makeControl('settings-dirty-indicator', { tagName: 'SPAN', type: '', classes: ['hidden'] });
    const discardBar = makeControl('settings-discard-bar', { tagName: 'DIV', type: '', classes: ['hidden'] });
    const footerDefault = makeControl('settings-footer-default', { tagName: 'DIV', type: '' });
    const baseUrlInput = makeControl('cfg-base-url', { type: 'text' });
    const autoEnabled = makeControl('cfg-auto-enabled', { type: 'checkbox' });
    const autoBaseUrl = makeControl('cfg-auto-base-url', { type: 'text' });
    const autoModel = makeControl('cfg-auto-model', { type: 'text' });
    const autoApiKey = makeControl('cfg-auto-api-key', { type: 'text' });
    const searchInput = makeControl('cfg-settings-search', { type: 'text' });
    settingsModal.querySelectorAll = (sel) => (
      sel.includes('input')
        ? [baseUrlInput, autoEnabled, autoBaseUrl, autoModel, autoApiKey, searchInput]
        : []
    );

    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => ({
        general: {},
        text: { baseUrl: 'https://api.openai.com/v1' },
        autocomplete: { enabled: false, baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: 'old' },
        vision: {},
      }),
      getElements: () => ({ settingsModal }),
    });

    modal.open();
    assert.strictEqual(modal.isDirty(), false);

    // Mutate both preset controls and an unrelated control
    baseUrlInput.value = 'https://unsaved.example.com/v1';
    autoEnabled.checked = true;
    autoBaseUrl.value = 'syki-ghost://local';
    autoModel.value = 'syki-ghost';
    autoApiKey.value = '';
    searchInput.value = 'ghost';
    assert.strictEqual(modal.isDirty(), true);

    // Syncing only preset controls preserves dirty state for unrelated #cfg-base-url
    modal.syncBaselineControls([
      'cfg-auto-enabled',
      'cfg-auto-base-url',
      'cfg-auto-model',
      'cfg-auto-api-key',
      'cfg-settings-search',
      'non-existent-control',
    ]);
    assert.strictEqual(modal.isDirty(), true, 'unrelated unsaved edit keeps modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, 'dirty indicator stays visible');

    // Show discard bar, then revert unrelated edit and sync -> clean state hides discard bar
    modal.requestCancel();
    assert.strictEqual(discardBar.classList.contains('hidden'), false, 'discard bar shown while unrelated edit dirty');
    baseUrlInput.value = 'https://api.openai.com/v1';
    modal.syncBaselineControls(['cfg-base-url']);
    assert.strictEqual(modal.isDirty(), false, 'modal becomes clean once all edits match baseline');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator hidden');
    assert.strictEqual(discardBar.classList.contains('hidden'), true, 'discard bar hidden automatically when clean');
    assert.strictEqual(footerDefault.classList.contains('hidden'), false, 'default footer restored');
  }

  // 16. Already-open open() re-focuses without re-running syncPiiMaskSettingsUi or wiping unsaved PII edits
  {
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const tabBtnGeneral = makeControl('tab-btn-general', { tagName: 'BUTTON', type: '' });
    const piiPreset = makeControl('cfg-pii-preset', { tagName: 'SELECT', type: '', value: 'balanced' });
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? [piiPreset] : []);

    let syncCalls = 0;
    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => ({ general: {}, text: {}, vision: {} }),
      getElements: () => ({ settingsModal, tabBtnGeneral }),
      syncPiiMaskSettingsUi: () => {
        syncCalls++;
        piiPreset.value = 'strict';
      },
    });

    modal.open();
    assert.strictEqual(syncCalls, 1);
    assert.strictEqual(piiPreset.value, 'strict');
    assert.strictEqual(modal.isDirty(), false);

    // User edits PII preset while modal is open
    piiPreset.value = 'minimal';
    assert.strictEqual(modal.isDirty(), true);

    // Re-invoking open() while already visible must not overwrite unsaved PII edit
    tabBtnGeneral.focused = false;
    modal.open();
    assert.strictEqual(syncCalls, 1, 'syncPiiMaskSettingsUi not re-run when modal is already open');
    assert.strictEqual(piiPreset.value, 'minimal', 'unsaved PII edit preserved');
    assert.strictEqual(modal.isDirty(), true, 'dirty state preserved after re-focus');
    assert.strictEqual(tabBtnGeneral.focused, true, 'already-open modal re-focuses tabBtnGeneral');
  }

  // 17. Diagram aria-describedby sync during hydration & all 11 .model-lifecycle-feedback live containers
  {
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const withAttrs = (el) => {
      const attrs = Object.create(null);
      el.setAttribute = (k, v) => { attrs[k] = String(v); };
      el.getAttribute = (k) => (k in attrs ? attrs[k] : null);
      el.removeAttribute = (k) => { delete attrs[k]; };
      return el;
    };

    const diagCb = withAttrs(makeControl('cfg-syki-diagram-enabled', { tagName: 'INPUT', type: 'checkbox' }));
    const diagLabel = makeControl('cfg-syki-diagram-enabled-label', { tagName: 'LABEL', type: '' });
    const diagCue = makeControl('diagram-enable-install-cue', { tagName: 'SMALL', type: '', classes: ['hidden'] });
    const diagInstallBtn = withAttrs(makeControl('btn-diagram-install', { tagName: 'BUTTON', type: '' }));

    // Direct helper test: preserves unrelated tokens and removes attribute when empty
    diagInstallBtn.setAttribute('aria-describedby', 'existing-hint');
    SykiSettingsModal.syncDescribedByToken(diagInstallBtn, 'diagram-local-busy-note', true);
    assert.strictEqual(diagInstallBtn.getAttribute('aria-describedby'), 'existing-hint diagram-local-busy-note');
    SykiSettingsModal.syncDescribedByToken(diagInstallBtn, 'diagram-local-busy-note', false);
    assert.strictEqual(diagInstallBtn.getAttribute('aria-describedby'), 'existing-hint');
    SykiSettingsModal.syncDescribedByToken(diagInstallBtn, 'existing-hint', false);
    assert.strictEqual(diagInstallBtn.getAttribute('aria-describedby'), null);

    // Modal hydration: uninstalled -> links diagram-enable-install-cue; installed -> removes it
    let installed = false;
    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => ({ general: { sykiDiagramEnabled: true }, text: {}, vision: {} }),
      getElements: () => ({ settingsModal }),
      isDiagramModelInstalled: () => installed,
    });

    modal.open();
    assert.strictEqual(diagCb.disabled, true);
    assert.strictEqual(diagCb.getAttribute('aria-describedby'), 'diagram-enable-install-cue');
    assert.strictEqual(diagLabel.classList.contains('is-disabled'), true);
    assert.strictEqual(diagCue.classList.contains('hidden'), false);

    modal.close();
    installed = true;
    modal.open();
    assert.strictEqual(diagCb.disabled, false);
    assert.strictEqual(diagCb.getAttribute('aria-describedby'), null);
    assert.strictEqual(diagLabel.classList.contains('is-disabled'), false);
    assert.strictEqual(diagCue.classList.contains('hidden'), true);

    // Verify all 12 .model-lifecycle-feedback containers in settings-modal.html expose live status semantics
    const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const feedbackTags = settingsHtml.match(/<div\b[^>]*class="[^"]*\bmodel-lifecycle-feedback\b[^"]*"[^>]*>/g) || [];
    assert.strictEqual(feedbackTags.length, 12, 'expected 12 .model-lifecycle-feedback containers');
    for (const tag of feedbackTags) {
      assert.ok(/\brole="status"/.test(tag), `missing role="status" on ${tag}`);
      assert.ok(/\baria-live="polite"/.test(tag), `missing aria-live="polite" on ${tag}`);
    }
  }

  // Test 18: Consolidated paste rules, deduplicated speech inputs, immediate-apply cues, plain-language copy, and diagram tab aliases
  {
    const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const paneGeneralStart = settingsHtml.indexOf('id="pane-general"');
    const paneModelStart = settingsHtml.indexOf('id="pane-model"');
    const subheadPasteIdx = settingsHtml.indexOf('data-i18n="subheadPaste"');
    const pasteHtmlIdx = settingsHtml.indexOf('id="cfg-paste-html-md"');
    const pasteOcrIdx = settingsHtml.indexOf('id="cfg-paste-image-ocr"');
    const commentStyleIdx = settingsHtml.indexOf('id="cfg-comment-style"');

    assert.ok(subheadPasteIdx > paneGeneralStart && subheadPasteIdx < paneModelStart, 'subheadPaste must be in #pane-general');
    assert.ok(pasteHtmlIdx > subheadPasteIdx && pasteHtmlIdx < commentStyleIdx, '#cfg-paste-html-md must be under subheadPaste');
    assert.ok(pasteOcrIdx > pasteHtmlIdx && pasteOcrIdx < commentStyleIdx, '#cfg-paste-image-ocr must sit next to #cfg-paste-html-md under subheadPaste');

    assert.strictEqual(settingsHtml.includes('id="cfg-speech-language"'), false, 'duplicate #cfg-speech-language must be removed');
    assert.strictEqual(settingsHtml.includes('id="cfg-speech-prompt"'), false, 'duplicate #cfg-speech-prompt must be removed');
    assert.ok(settingsHtml.includes('id="cfg-voice-language"'), '#cfg-voice-language must remain');
    assert.ok(settingsHtml.includes('id="cfg-voice-prompt"'), '#cfg-voice-prompt must remain');

    const immediateGroups = [
      'id="syki-lite-local-box"',
      'id="syki-diagram-local-box"',
      'id="btn-pii-filter-install"',
      'id="ghost-local-box"',
      'id="decision-local-box"',
      'id="speech-model-actions-rt"',
      'id="speech-model-actions-bt"',
      'id="btn-speech-runtime-install"',
      'id="speech-addon-row-diarize"',
      'id="speech-addon-row-enhance"',
      'id="speech-addon-row-vad"',
      'id="sendto-card"',
      'id="plugins-section"',
    ];
    for (const marker of immediateGroups) {
      const idx = settingsHtml.indexOf(marker);
      assert.ok(idx !== -1, `missing immediate group marker: ${marker}`);
      const windowSlice = settingsHtml.slice(Math.max(0, idx - 250), idx + 1600);
      assert.ok(
        windowSlice.includes('data-i18n="settingsAppliesImmediately"'),
        `expected settingsAppliesImmediately cue near ${marker}`
      );
    }

    const i18nDicts = loadI18n(__dirname);
    for (const lang of ['en', 'ja']) {
      const tr = createTranslator(i18nDicts, lang);
      assert.ok(tr('sectionDiagrams') && tr('sectionDiagrams').trim().length > 0, `${lang}.sectionDiagrams must be non-empty`);
      assert.strictEqual(/ggml/i.test(tr('speechModelPathLabel')), false, `${lang}.speechModelPathLabel must not contain ggml`);
      assert.strictEqual(/SHA-?256/i.test(tr('speechModelShaLabel')), false, `${lang}.speechModelShaLabel must not contain SHA-256`);
      assert.strictEqual(/360\s*ms|output tokens|出力トークン/i.test(tr('actionIntentRouterHint')), false, `${lang}.actionIntentRouterHint must not contain token/ms jargon`);
    }

    const makeStubEl = (id) => ({
      id,
      classList: makeClassList(),
    });
    const paneGeneral = makeStubEl('pane-general');
    const paneMedia = makeStubEl('pane-media');
    const tabBtnGeneral = makeStubEl('tab-btn-general');
    const tabBtnMedia = makeStubEl('tab-btn-media');
    const byId = { 'pane-general': paneGeneral, 'pane-media': paneMedia, 'tab-btn-general': tabBtnGeneral, 'tab-btn-media': tabBtnMedia };
    const doc = { getElementById: (id) => byId[id] || null };
    const modal = SykiSettingsModal.create({
      document: doc,
      window: {},
      getConfig: () => ({ general: {} }),
      getElements: () => ({ paneGeneral, paneMedia, tabBtnGeneral, tabBtnMedia }),
    });
    modal.switchTab('diagrams');
    assert.strictEqual(tabBtnMedia.classList.contains('active'), true, 'switchTab("diagrams") activates Media tab');
    assert.strictEqual(paneMedia.classList.contains('hidden'), false, 'switchTab("diagrams") reveals #pane-media');
  }

  // Test 19: PII dictionary edits trigger dirty state & discard bar; draft inputs are ignored; save vs immediate cues are scoped
  {
    let dictDirty = false;
    const termInput = makeEl();
    termInput.id = 'cfg-pii-dict-term';
    termInput.value = '';
    const catSelect = makeEl();
    catSelect.id = 'cfg-pii-dict-category';
    catSelect.value = 'custom';
    const enabledCb = makeEl();
    enabledCb.id = 'cfg-pii-enabled';
    enabledCb.type = 'checkbox';
    enabledCb.checked = true;

    const settingsModalEl = makeEl(['hidden']);
    settingsModalEl.querySelectorAll = (sel) => (sel === 'input, select, textarea' ? [termInput, catSelect, enabledCb] : []);
    settingsModalEl.contains = () => false;
    const dirtyIndicator = makeEl(['hidden']);
    const discardBar = makeEl(['hidden']);
    const defaultFooter = makeEl();
    const keepBtn = makeEl();
    const byId = {
      'settings-modal': settingsModalEl,
      'settings-dirty-indicator': dirtyIndicator,
      'settings-discard-bar': discardBar,
      'settings-footer-default': defaultFooter,
      'btn-keep-editing-settings': keepBtn,
      'cfg-pii-dict-term': termInput,
      'cfg-pii-dict-category': catSelect,
      'cfg-pii-enabled': enabledCb,
    };
    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => byId[id] || null,
        activeElement: null,
      },
      window: {},
      getConfig: () => ({ general: {}, text: {}, vision: {} }),
      getSnapshot: () => ({ general: {}, text: {}, vision: {} }),
      getElements: () => ({ settingsModal: settingsModalEl }),
      isPiiDictionaryDirty: () => dictDirty,
    });

    modal.open();
    assert.strictEqual(modal.isDirty(), false, 'clean on open');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true);

    // Typing into draft input or changing category without clicking Add does NOT mark dirty
    termInput.value = 'Project Apollo';
    catSelect.value = 'project';
    assert.strictEqual(modal.isDirty(), false, 'draft term & category must not trigger dirty state');
    assert.strictEqual(modal.updateDirtyUi(), false);
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true);

    // Adding/removing a dictionary entry marks dirty and requestCancel shows #settings-discard-bar
    dictDirty = true;
    assert.strictEqual(modal.isDirty(), true, 'dictionary diff must trigger dirty state');
    assert.strictEqual(modal.updateDirtyUi(), true);
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, '#settings-dirty-indicator becomes visible');
    assert.strictEqual(modal.requestCancel(), false, 'requestCancel must pause for discard confirmation');
    assert.strictEqual(discardBar.classList.contains('hidden'), false, '#settings-discard-bar becomes visible');
    assert.strictEqual(settingsModalEl.classList.contains('hidden'), false, 'modal stays open while discard bar is shown');

    // Reverting dictionary to saved baseline clears dirty state and hides discard bar
    dictDirty = false;
    assert.strictEqual(modal.updateDirtyUi(), false);
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true);
    assert.strictEqual(discardBar.classList.contains('hidden'), true);

    // Markup check: #cfg-pii-dict-section shows piiDictSaveNote and #pii-filter-local-box scopes settingsAppliesImmediately
    const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const dictStart = settingsHtml.indexOf('id="cfg-pii-dict-section"');
    const filterBoxStart = settingsHtml.indexOf('id="pii-filter-local-box"');
    const filterBoxEnd = settingsHtml.indexOf('id="pii-filter-feedback"', filterBoxStart);
    assert.ok(dictStart !== -1 && filterBoxStart > dictStart && filterBoxEnd > filterBoxStart);
    const dictSlice = settingsHtml.slice(dictStart, filterBoxStart);
    const filterSlice = settingsHtml.slice(filterBoxStart, filterBoxEnd);
    assert.ok(dictSlice.includes('data-i18n="piiDictSaveNote"'), '#cfg-pii-dict-section must display save-required cue');
    assert.strictEqual(dictSlice.includes('data-i18n="settingsAppliesImmediately"'), false, '#cfg-pii-dict-section must not include settingsAppliesImmediately');
    assert.ok(filterSlice.includes('data-i18n="settingsAppliesImmediately"'), '#pii-filter-local-box must scope settingsAppliesImmediately');
  }

  // 20. Lossless unmanaged config preservation, explicit null deletion markers, and targeted shortcut migration patch
  {
    const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
    const helpersStart = appSrc.indexOf('const MANAGED_CONFIG_SECTIONS = new Set(');
    const helpersEnd = appSrc.indexOf('async function savePersistentConfig()', helpersStart);
    assert.ok(helpersStart > 0 && helpersEnd > helpersStart, 'lossless config helpers found in app.js');
    const helpersSrc = appSrc.slice(helpersStart, helpersEnd);

    const runHelpers = new Function(`
      let config = {};
      let backendConfigLoadFailed = false;
      let localStorage = {};
      let window = {};
      let showMessage = () => {};
      let t = (k) => k;
      ${helpersSrc}
      return {
        setLastSynced: (v) => { lastSyncedBackendConfig = cloneConfigValue(v); },
        copyUnmanagedConfigSections,
        buildPersistentConfigPayload,
        recordSyncedBackendConfig,
      };
    `);
    const h = runHelpers();

    // Unmanaged and custom top-level sections are copied intact without clobbering managed sections.
    const dst = { general: { language: 'en' } };
    h.copyUnmanagedConfigSections({
      general: { language: 'ja' },
      ocr: { engine: 'ai' },
      gitSync: { enabled: true },
      cfBridge: { token: 'bot-tok' },
      whisper: { threads: 4, transcriptMode: 'intended' },
      hostView: { zoom: 1.2 },
      customUnknown: { nested: [1, 2, 3] },
      scrap_dir: 'C:\\legacy',
      max_pipe_size_mb: 10
    }, dst);
    assert.strictEqual(dst.general.language, 'en', 'managed sections untouched by copyUnmanagedConfigSections');
    assert.deepStrictEqual(dst.ocr, { engine: 'ai' });
    assert.deepStrictEqual(dst.gitSync, { enabled: true });
    assert.deepStrictEqual(dst.cfBridge, { token: 'bot-tok' });
    assert.deepStrictEqual(dst.whisper, { threads: 4, transcriptMode: 'intended' });
    assert.deepStrictEqual(dst.hostView, { zoom: 1.2 });
    assert.deepStrictEqual(dst.customUnknown, { nested: [1, 2, 3] });
    assert.ok(!('scrap_dir' in dst) && !('max_pipe_size_mb' in dst), 'legacy scrap keys not copied as unmanaged');

    // Explicit null deletion markers emitted for cleared API keys, revoked cloudConsent, deprecated shortcuts, and legacy keys.
    h.setLastSynced({
      scrap_dir: 'C:\\old',
      max_pipe_size_mb: 12,
      text: { apiKey: 'sk-old', model: 'gpt-5' },
      general: { cloudConsent: { 'api.openai.com': '2026-01-01', 'keep.example': '2026-01-02' } },
      shortcuts: { inlinePrompt: 'Ctrl+K', llmModal: 'Ctrl+L' },
      voice: { engine: 'whisper-local', whisper: { model: 'kotoba' }, realtime: { whisper: { streaming: true } } },
      ocr: { engine: 'ai' }
    });
    const payload = JSON.parse(h.buildPersistentConfigPayload({
      text: { apiKey: '', model: 'gpt-5' },
      general: { cloudConsent: { 'keep.example': '2026-01-02' } },
      shortcuts: { inlinePrompt: 'Ctrl+L' },
      voice: { realtime: { whisper: { model: 'haas-ja-v1.5-q8_0' } } },
      ocr: { engine: 'ai' }
    }));
    assert.strictEqual(payload.scrap_dir, null, 'scrap_dir marked for deletion');
    assert.strictEqual(payload.max_pipe_size_mb, null, 'max_pipe_size_mb marked for deletion');
    assert.strictEqual(payload.text.apiKey, null, 'cleared text.apiKey marked for deletion');
    assert.strictEqual(payload.general.cloudConsent['api.openai.com'], null, 'revoked cloudConsent host marked for deletion');
    assert.strictEqual(payload.general.cloudConsent['keep.example'], '2026-01-02', 'kept cloudConsent host intact');
    assert.strictEqual(payload.shortcuts.llmModal, null, 'deprecated llmModal shortcut marked for deletion');
    assert.strictEqual(payload.voice.engine, null, 'legacy voice.engine marked for deletion');
    assert.strictEqual(payload.voice.whisper, null, 'legacy voice.whisper marked for deletion');
    assert.strictEqual(payload.voice.realtime.whisper.streaming, null, 'legacy whisper.streaming marked for deletion');
    assert.deepStrictEqual(payload.ocr, { engine: 'ai' }, 'unmanaged section preserved in payload');

    // Startup shortcut migration uses targeted saveConfigPatch({ shortcuts: shortcutPatch }), not savePersistentConfig().
    const syncStart = appSrc.indexOf('async function syncBackendConfig()');
    const syncBody = appSrc.slice(syncStart, appSrc.indexOf('\n  }\n', syncStart));
    assert.ok(syncBody.includes('saveConfigPatch({ shortcuts: shortcutPatch })'), 'startup shortcut migration sends targeted patch');
    assert.ok(!syncBody.includes('savePersistentConfig()'), 'startup shortcut migration does not call full savePersistentConfig()');

    // voice.refine preserves existing timeoutSec in saveSettingsFromModal.
    const settingsSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8').replace(/\r\n/g, '\n');
    const refineStart = settingsSrc.indexOf("const saveRefineEnabledEl = document.getElementById('cfg-voice-refine-enabled');");
    const refineBlock = settingsSrc.slice(refineStart, refineStart + 600);
    assert.ok(refineBlock.includes('prevRefine.timeoutSec'), 'saveSettingsFromModal preserves voice.refine.timeoutSec');
  }

  // 21. Appearance dirty state via normalized snapshot port & notifyUserEdit()
  {
    const Appearance = require('./appearance.js');
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const withAttrs = (el, initial = {}) => {
      const attrs = Object.assign(Object.create(null), initial);
      el.setAttribute = (k, v) => { attrs[k] = String(v); };
      el.getAttribute = (k) => (k in attrs ? attrs[k] : null);
      el.removeAttribute = (k) => { delete attrs[k]; };
      return el;
    };

    const footerDefault = makeControl('settings-footer-default', { tagName: 'DIV', type: '' });
    const dirtyIndicator = makeControl('settings-dirty-indicator', { tagName: 'SPAN', type: '', classes: ['hidden'] });
    const discardBar = makeControl('settings-discard-bar', { tagName: 'DIV', type: '', classes: ['hidden'] });
    const keepBtn = makeControl('btn-keep-editing-settings', { tagName: 'BUTTON', type: '' });
    const saveBtn = makeControl('btn-save-settings', { tagName: 'BUTTON', type: '' });
    const lookSel = makeControl('cfg-look', { tagName: 'SELECT', type: '', value: 'ink' });
    const hcBtn = withAttrs(makeControl('cfg-high-contrast', { tagName: 'BUTTON', type: '' }), { 'aria-pressed': 'false' });
    const themeSel = makeControl('cfg-theme', { tagName: 'SELECT', type: '', value: 'custom' });
    const accentColor = makeControl('cfg-accent-custom', { tagName: 'INPUT', type: 'color', value: '#556b2f' });
    const accentHex = makeControl('cfg-accent-custom-hex', { tagName: 'INPUT', type: 'text', value: '#556b2f' });
    const editorFont = makeControl('cfg-editor-font', { tagName: 'INPUT', type: 'text', value: 'Fira Code' });
    const barsSel = makeControl('cfg-bars', { tagName: 'SELECT', type: '', value: 'light' });
    const autoHideCb = makeControl('cfg-auto-hide', { tagName: 'INPUT', type: 'checkbox', checked: true });
    const splitSel = makeControl('cfg-split-boundary', { tagName: 'SELECT', type: '', value: 'dots' });

    settingsModal.querySelectorAll = (sel) => (
      sel.includes('input')
        ? [lookSel, themeSel, accentColor, accentHex, editorFont, barsSel, autoHideCb, splitSel]
        : []
    );
    settingsModal.contains = (el) => el === hcBtn;

    const config = {
      general: { language: 'en', theme: 'olive' },
      appearance: {
        look: 'ink',
        highContrast: false,
        accent: 'custom',
        accentCustom: '#556b2f',
        editorFont: 'Fira Code',
        bars: 'light',
        autoHide: true,
        splitBoundary: 'dots',
      },
      text: {},
      vision: {},
    };
    let snap = null;

    const readAppearanceControls = () => Appearance.normalize({
      look: lookSel.value,
      highContrast: hcBtn.getAttribute('aria-pressed') === 'true',
      accent: themeSel.value,
      accentCustom: accentHex.value,
      editorFont: editorFont.value,
      bars: barsSel.value,
      autoHide: autoHideCb.checked,
      splitBoundary: splitSel.value,
    }, config.general && config.general.theme);

    const modal = SykiSettingsModal.create({
      document,
      window: { Appearance },
      getConfig: () => config,
      getSnapshot: () => snap,
      setSnapshot: (s) => { snap = s; },
      getElements: () => ({ settingsModal }),
      showAppearanceControls: (ap) => {
        if (!ap) return;
        lookSel.value = ap.look;
        hcBtn.setAttribute('aria-pressed', ap.highContrast ? 'true' : 'false');
        themeSel.value = ap.accent;
        accentHex.value = ap.accentCustom;
        if (ap.accentCustom) accentColor.value = ap.accentCustom;
        editorFont.value = ap.editorFont;
        barsSel.value = ap.bars;
        autoHideCb.checked = ap.autoHide !== false;
        splitSel.value = ap.splitBoundary;
      },
      isAppearanceDirty: () => {
        if (!snap) return false;
        return Appearance.signature(readAppearanceControls()) !== Appearance.signature(Appearance.fromConfig(snap));
      },
    });

    modal.open();
    assert.strictEqual(modal.isDirty(), false, 'appearance modal starts clean');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator hidden on open');

    // Toggling #cfg-high-contrast marks dirty, shows indicator, and triggers discard bar on requestCancel()
    hcBtn.setAttribute('aria-pressed', 'true');
    assert.strictEqual(modal.notifyUserEdit(), true, 'notifyUserEdit returns true when High Contrast changed');
    assert.strictEqual(modal.isDirty(), true, 'toggling #cfg-high-contrast marks modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, '#settings-dirty-indicator shown after High Contrast toggle');
    assert.strictEqual(config.appearance.highContrast, false, 'live preview does not mutate config.appearance');

    document.activeElement = hcBtn;
    hcBtn.isConnected = true;
    hcBtn.getBoundingClientRect = () => ({ width: 100, height: 28 });
    assert.strictEqual(modal.requestCancel(), false, 'requestCancel opens discard bar when High Contrast is dirty');
    assert.strictEqual(discardBar.classList.contains('hidden'), false, '#settings-discard-bar shown');
    assert.strictEqual(footerDefault.classList.contains('hidden'), true, 'default footer hidden while discard bar visible');
    assert.strictEqual(keepBtn.focused, true, 'Keep editing focused when discard bar opens');

    // Clicking an accent swatch while discard bar is open calls notifyUserEdit(): hides discard bar without restoring focus
    hcBtn.focused = false;
    saveBtn.focused = false;
    themeSel.value = 'blue';
    assert.strictEqual(modal.notifyUserEdit(), true, 'swatch edit keeps modal dirty');
    assert.strictEqual(discardBar.classList.contains('hidden'), true, 'notifyUserEdit hides open #settings-discard-bar');
    assert.strictEqual(footerDefault.classList.contains('hidden'), false, 'default footer restored');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, 'dirty indicator remains visible');
    assert.strictEqual(hcBtn.focused, false, 'notifyUserEdit does not restore focus to pre-discard element');
    assert.strictEqual(saveBtn.focused, false, 'notifyUserEdit does not restore focus to Save button');

    // Reverting #cfg-high-contrast & accent back to baseline clears dirty state and hides open discard bar
    assert.strictEqual(modal.requestCancel(), false, 'reopen discard bar before revert');
    assert.strictEqual(discardBar.classList.contains('hidden'), false);
    hcBtn.setAttribute('aria-pressed', 'false');
    themeSel.value = 'custom';
    assert.strictEqual(modal.notifyUserEdit(), false, 'reverting appearance controls restores clean state');
    assert.strictEqual(modal.isDirty(), false, 'isDirty() false after revert');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, '#settings-dirty-indicator hidden after revert');
    assert.strictEqual(discardBar.classList.contains('hidden'), true, '#settings-discard-bar hidden after revert');

    // Clicking #btn-editor-font-default marks dirty when baseline has a font, and normalized equivalents stay clean
    editorFont.value = '';
    assert.strictEqual(modal.notifyUserEdit(), true, 'clearing editor font marks modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false);

    editorFont.value = '  Fira   Code  ';
    accentHex.value = '#556B2F';
    assert.strictEqual(modal.notifyUserEdit(), false, 'normalized equivalent font whitespace and uppercase hex do not cause false dirty state');
    assert.strictEqual(modal.isDirty(), false);
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true);

    // App wiring check: ensureSettingsModal injects isAppearanceDirty and previewAppearance calls notifyUserEdit
    const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
    const settingsSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(appSrc.includes('isAppearanceDirty: () => isAppearanceDirty()'), 'ensureSettingsModal passes isAppearanceDirty dep');
    const previewStart = settingsSrc.indexOf('function previewAppearance()');
    const previewEnd = settingsSrc.indexOf('\n  }\n', previewStart) + 4;
    assert.ok(previewStart > 0 && previewEnd > previewStart, 'previewAppearance found in deferred_settings_help.js');
    const previewBody = settingsSrc.slice(previewStart, previewEnd);
    assert.ok(previewBody.includes('settingsModalController.notifyUserEdit()'), 'previewAppearance notifies modal controller when open');
  }

  // 22. open() focuses the active tab synchronously and does not later steal focus via a delayed timer
  {
    const els = makeTabElements();
    const doc = { getElementById: () => null, activeElement: null, body: makeEl() };
    const modal = SykiSettingsModal.create({
      document: doc,
      getConfig: () => ({ general: {}, text: {}, vision: {} }),
      getSnapshot: () => null,
      setSnapshot: () => {},
      getElements: () => els,
    });
    modal.open();
    assert.strictEqual(els.tabBtnGeneral.focused, true, 'open() focuses the active tab synchronously');
    els.tabBtnGeneral.focused = false;
    modal.switchTab('model');
    modal.focusActiveTab();
    assert.strictEqual(els.tabBtnModel.focused, true, 'focusActiveTab() focuses the switched-to tab synchronously');
    assert.strictEqual(els.tabBtnGeneral.focused, false, 'focusActiveTab() does not focus General when Model is active');
    els.tabBtnModel.focused = false;
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(els.tabBtnGeneral.focused, false, 'no delayed timer steals focus back to General after open()');
    assert.strictEqual(els.tabBtnModel.focused, false, 'no delayed timer re-focuses Model after open()');
  }

  // 23. open() registers settingsModal with A11y.registerDialog before showing so A11y focuses the active tab (not #cfg-show-advanced)
  {
    const els = makeTabElements();
    let registered = null;
    let wasHiddenAtRegister = null;
    const mockDoc = { getElementById: () => null, activeElement: null };
    const mockWin = {
      A11y: {
        registerDialog(backdrop, opts) {
          registered = { backdrop, opts };
          wasHiddenAtRegister = backdrop.classList.contains('hidden');
        },
      },
    };
    const modal = SykiSettingsModal.create({
      document: mockDoc,
      window: mockWin,
      getConfig: () => ({ general: {}, text: {} }),
      getElements: () => els,
    });

    modal.open();
    assert.ok(registered, 'open() must call A11y.registerDialog on settingsModal');
    assert.strictEqual(registered.backdrop, els.settingsModal);
    assert.strictEqual(registered.opts.doc, mockDoc);
    assert.strictEqual(wasHiddenAtRegister, true, 'registerDialog must run before settingsModal.classList.remove("hidden")');
    assert.strictEqual(typeof registered.opts.initialFocus, 'function', 'initialFocus must be a dynamic resolver');
    assert.strictEqual(registered.opts.initialFocus(), els.tabBtnGeneral, 'initialFocus resolves tabBtnGeneral by default');

    modal.switchTab('model');
    assert.strictEqual(registered.opts.initialFocus(), els.tabBtnModel, 'initialFocus resolves tabBtnModel when opened on model tab');
    modal.close();
  }

  // 24. Resetting layout to calm defaults marks modal dirty and Cancel restores prior toolbarLayout and contextMenuLayout
  {
    require('./chrome_layout.js');
    const CL = globalThis.ChromeLayout;
    const config = {
      general: {
        toolbarLayout: { order: ['btn-settings', 'btn-save-file'], hidden: [] },
        contextMenuLayout: { order: ['ctx-copy', 'ctx-cut'], hidden: [] },
      },
      text: {},
      vision: {},
    };
    let snapshot = null;
    let appliedCount = 0;
    const { modal } = makeAutoDocHarness(config, {
      modalOpts: {
        getSnapshot: () => snapshot,
        setSnapshot: (s) => { snapshot = s; },
        applyChromeLayout: () => { appliedCount++; },
      },
    });

    modal.open();
    assert.strictEqual(modal.isDirty(), false, 'clean right after open');

    CL.reset('toolbar', CL.ensureLayout(config, 'toolbar'), { getElementById: () => null });
    CL.reset('context', CL.ensureLayout(config, 'context'), { getElementById: () => null });
    assert.deepStrictEqual(config.general.toolbarLayout, CL.calmToolbarLayout());
    assert.deepStrictEqual(config.general.contextMenuLayout, CL.calmContextMenuLayout());
    assert.strictEqual(modal.isDirty(), true, 'modal becomes dirty after layout reset');

    modal.cancel();
    assert.deepStrictEqual(config.general.toolbarLayout, { order: ['btn-settings', 'btn-save-file'], hidden: [] });
    assert.deepStrictEqual(config.general.contextMenuLayout, { order: ['ctx-copy', 'ctx-cut'], hidden: [] });
    assert.strictEqual(appliedCount, 1, 'Cancel reapplies restored chrome layout');
  }

  // 25. Layout reorder clicks via ChromeLayout.renderEditor() and cloudConsent resets sync #settings-dirty-indicator & #settings-discard-bar
  {
    require('./chrome_layout.js');
    const CL = globalThis.ChromeLayout;
    for (const k of ['toolbar', 'context']) {
      Object.assign(CL._state[k], { defaults: null, applied: null, dirty: false, visible: null });
    }

    const byId = new Map();
    const doc = {
      activeElement: null,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeNode(tag),
    };
    function makeNode(tag, id = '', opts = {}) {
      const node = createMockNode(tag, doc, {
        id,
        textContent: opts.text || '',
        attrs: opts.title ? { title: opts.title } : undefined,
        clearChildrenOnTextContent: true,
      });
      if (opts.classes) {
        opts.classes.forEach((c) => node.classList.add(c));
      }
      node.cloneNode = () => makeNode(node.tagName.toLowerCase(), '', { classes: Array.from(node.classList) });
      if (id) byId.set(id, node);
      return node;
    }

    const settingsModal = makeNode('div', 'settings-modal', { classes: ['hidden'] });
    const footerDefault = makeNode('div', 'settings-footer-default');
    const dirtyIndicator = makeNode('span', 'settings-dirty-indicator', { classes: ['hidden'] });
    const discardBar = makeNode('div', 'settings-discard-bar', { classes: ['hidden'] });
    const keepBtn = makeNode('button', 'btn-keep-editing-settings');
    const saveBtn = makeNode('button', 'btn-save-settings');
    const toolbarHost = makeNode('div', 'layout-toolbar-host');
    const contextHost = makeNode('div', 'layout-context-host');

    // Build toolbar and context menu containers for ChromeLayout.renderEditor()
    const toolbar = makeNode('div', 'header-actions');
    const mkToolbarBtn = (id, title) => {
      const b = makeNode('button', id, { title });
      b.appendChild(makeNode('svg'));
      toolbar.appendChild(b);
      return b;
    };
    mkToolbarBtn('btn-open', 'Open File');
    mkToolbarBtn('btn-save', 'Save File');
    mkToolbarBtn('btn-settings', 'Settings');

    const menu = makeNode('div', 'context-menu');
    const mkCtxItem = (id, text) => {
      const item = makeNode('div', id, { classes: ['menu-item'] });
      item.appendChild(makeNode('svg'));
      item.appendChild(makeNode('span', '', { classes: ['menu-label'], text }));
      menu.appendChild(item);
      return item;
    };
    mkCtxItem('ctx-undo', 'Undo');
    mkCtxItem('ctx-redo', 'Redo');

    const config = {
      general: {
        toolbarLayout: { order: ['btn-open', 'btn-save', 'btn-settings'], hidden: [] },
        contextMenuLayout: { order: ['ctx-undo', 'ctx-redo'], hidden: [] },
        cloudConsent: { 'api.openai.com': '2026-01-01' },
      },
      text: {},
      vision: {},
    };
    let snapshot = null;

    const modal = SykiSettingsModal.create({
      document: doc,
      window: {},
      getConfig: () => config,
      getSnapshot: () => snapshot,
      setSnapshot: (s) => { snapshot = s; },
      getElements: () => ({ settingsModal }),
    });

    const renderEditors = () => {
      const opts = {
        doc,
        onChange: () => modal.notifyUserEdit(),
      };
      CL.renderEditor('toolbar', toolbarHost, CL.ensureLayout(config, 'toolbar'), opts);
      CL.renderEditor('context', contextHost, CL.ensureLayout(config, 'context'), opts);
    };

    const getMoveButtons = (host, rowIndex) => {
      const rows = host.querySelectorAll('.layout-row');
      return rows[rowIndex].querySelectorAll('.layout-move');
    };

    modal.open();
    renderEditors();
    assert.strictEqual(modal.isDirty(), false, 'clean after open and initial layout render');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator hidden initially');

    // Click Move Down on first toolbar row -> marks dirty and shows #settings-dirty-indicator
    const firstRowMoves = getMoveButtons(toolbarHost, 0);
    firstRowMoves[1].dispatch('click', { target: firstRowMoves[1] });
    assert.strictEqual(modal.isDirty(), true, 'reordering toolbar item marks modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, '#settings-dirty-indicator shown after toolbar reorder');

    // requestCancel opens #settings-discard-bar; reordering context item while discard bar is open hides it without stealing focus
    assert.strictEqual(modal.requestCancel(), false, 'requestCancel opens discard bar after layout reorder');
    assert.strictEqual(discardBar.classList.contains('hidden'), false, '#settings-discard-bar visible');
    assert.strictEqual(footerDefault.classList.contains('hidden'), true, 'default footer hidden while discard bar shown');
    assert.strictEqual(doc.activeElement, keepBtn, 'Keep editing focused on discard bar open');

    const ctxFirstMoves = getMoveButtons(contextHost, 0);
    ctxFirstMoves[1].dispatch('click', { target: ctxFirstMoves[1] });
    assert.strictEqual(discardBar.classList.contains('hidden'), true, 'context reorder hides open #settings-discard-bar');
    assert.strictEqual(footerDefault.classList.contains('hidden'), false, 'default footer restored');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, '#settings-dirty-indicator remains visible');
    assert.notStrictEqual(doc.activeElement, saveBtn, 'hiding discard bar on reorder does not steal focus to Save');

    // Move both items back to their original positions -> dirty indicator hides automatically
    const toolbarSecondMoves = getMoveButtons(toolbarHost, 1);
    toolbarSecondMoves[0].dispatch('click', { target: toolbarSecondMoves[0] });
    const ctxSecondMoves = getMoveButtons(contextHost, 1);
    ctxSecondMoves[0].dispatch('click', { target: ctxSecondMoves[0] });
    assert.strictEqual(modal.isDirty(), false, 'moving layout items back to initial order restores clean state');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, '#settings-dirty-indicator hidden after reverting layout order');

    // Clearing non-empty cloudConsent marks dirty and updates #settings-dirty-indicator
    config.general.cloudConsent = {};
    assert.strictEqual(modal.notifyUserEdit(), true, 'forgetting non-empty cloudConsent marks modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, '#settings-dirty-indicator shown after forgetting cloudConsent');
    assert.strictEqual(modal.requestCancel(), false, 'requestCancel opens discard bar after forgetting cloudConsent');
    assert.strictEqual(discardBar.classList.contains('hidden'), false, '#settings-discard-bar visible after forgetting cloudConsent');

    // Restoring cloudConsent to snapshot value clears dirty state and hides discard bar
    config.general.cloudConsent = { 'api.openai.com': '2026-01-01' };
    assert.strictEqual(modal.notifyUserEdit(), false, 'restoring cloudConsent clears dirty state');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, '#settings-dirty-indicator hidden after cloudConsent revert');
    assert.strictEqual(discardBar.classList.contains('hidden'), true, '#settings-discard-bar hidden after cloudConsent revert');

    // Forgetting an already-empty cloudConsent keeps modal clean and indicator hidden
    modal.close();
    config.general.cloudConsent = {};
    modal.open();
    assert.strictEqual(modal.isDirty(), false, 'clean when cloudConsent starts empty');
    config.general.cloudConsent = {};
    assert.strictEqual(modal.notifyUserEdit(), false, 'forgetting already-empty cloudConsent stays clean');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, '#settings-dirty-indicator stays hidden for empty cloudConsent');

    // Source wiring checks: renderLayoutEditors() passes onChange -> notifyUserEdit(), and #btn-forget-cloud-consent calls notifyUserEdit()
    const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
    const renderLayoutStart = appSrc.indexOf('function renderLayoutEditors()');
    const renderLayoutEnd = appSrc.indexOf('\n  }\n', renderLayoutStart) + 4;
    assert.ok(renderLayoutStart > 0 && renderLayoutEnd > renderLayoutStart, 'renderLayoutEditors found in app.js');
    const renderLayoutBody = appSrc.slice(renderLayoutStart, renderLayoutEnd);
    assert.ok(renderLayoutBody.includes('onChange:'), 'renderLayoutEditors passes opts.onChange');
    assert.ok(renderLayoutBody.includes('ensureSettingsModal()'), 'renderLayoutEditors resolves settings modal controller');
    assert.ok(renderLayoutBody.includes('ctrl.notifyUserEdit()'), 'renderLayoutEditors onChange calls ctrl.notifyUserEdit()');

    const settingsSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8').replace(/\r\n/g, '\n');
    const forgetStart = settingsSrc.indexOf('const btnForgetCloudConsent = getBtnForgetCloudConsent();');
    const forgetEnd = settingsSrc.indexOf('const btnLayoutReset = getBtnLayoutReset();', forgetStart);
    assert.ok(forgetStart > 0 && forgetEnd > forgetStart, 'btnForgetCloudConsent wiring found in deferred_settings_help.js');
    const forgetBlock = settingsSrc.slice(forgetStart, forgetEnd);
    assert.ok(forgetBlock.includes('ensureSettingsModal()'), '#btn-forget-cloud-consent resolves settings modal controller');
    assert.ok(forgetBlock.includes('ctrl.notifyUserEdit()'), '#btn-forget-cloud-consent calls ctrl.notifyUserEdit()');
  }

  // 26. bindProviderAndModelControls: live language switch updates config, IME guardian checkbox, and calls applyLanguage()
  {
    const els = {
      'cfg-language': Object.assign(makeEl(), { value: 'en', onchange: null }),
      'cfg-ime-guardian': Object.assign(makeEl(), { checked: false }),
    };
    const S = {
      config: { general: { language: 'en' } },
      platformCapabilities: { nativeImeSwitch: true },
      hasPersistedImeGuardianSetting: false,
    };
    let applyCount = 0;
    SykiSettingsModal.bindProviderAndModelControls({
      document: { getElementById: (id) => els[id] || null },
      window: {},
      S,
      getPlatformCapabilities: () => S.platformCapabilities,
      hasPersistedImeGuardianSetting: () => S.hasPersistedImeGuardianSetting,
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => { applyCount++; },
    });

    assert.strictEqual(typeof els['cfg-language'].onchange, 'function', 'cfg-language onchange bound');
    els['cfg-language'].value = 'ja';
    els['cfg-language'].onchange();
    assert.strictEqual(S.config.general.language, 'ja', 'language updated on S.config.general');
    assert.strictEqual(els['cfg-ime-guardian'].checked, true, 'IME guardian auto-checked for ja when nativeImeSwitch is supported and not persisted');
    assert.strictEqual(applyCount, 1, 'applyLanguage called on live switch to ja');

    // When persisted, switching language does not overwrite IME guardian checkbox
    S.hasPersistedImeGuardianSetting = true;
    els['cfg-language'].value = 'en';
    els['cfg-language'].onchange();
    assert.strictEqual(S.config.general.language, 'en');
    assert.strictEqual(els['cfg-ime-guardian'].checked, true, 'persisted IME guardian setting preserved on language switch');
    assert.strictEqual(applyCount, 2, 'applyLanguage called on live switch back to en');

    // When nativeImeSwitch is unsupported, IME guardian checkbox is not auto-toggled
    S.hasPersistedImeGuardianSetting = false;
    S.platformCapabilities = { nativeImeSwitch: false };
    els['cfg-ime-guardian'].checked = false;
    els['cfg-language'].value = 'ja';
    els['cfg-language'].onchange();
    assert.strictEqual(els['cfg-ime-guardian'].checked, false, 'IME guardian stays unchecked when nativeImeSwitch === false');
    assert.strictEqual(applyCount, 3, 'applyLanguage still runs when nativeImeSwitch === false');
  }

  // 27. Fresh-profile Settings save preserves unset AI/autocomplete fields, vision Gemini default, and aiChoiceMade; explicit Ollama save configures AI
  {
    const FirstRun = require('./first_run.js');
    const settingsSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8').replace(/\r\n/g, '\n');
    const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
    const saveFnSrc = extractFunctionSource(settingsSrc, 'async function saveSettingsFromModal()');
    const isLlmConfiguredSrc = extractFunctionSource(appSrc, 'function isLlmConfigured(showToast, modelCfg)');

    const makeFreshConfig = () => ({
      text: { baseUrl: '', model: '', apiKey: '', systemPrompt: '' },
      textFast: { baseUrl: '', model: '', apiKey: '', maxOutputChars: 0 },
      textThinking: { baseUrl: '', model: '', apiKey: '', maxOutputChars: 0 },
      cascade: { enabled: false },
      autocomplete: { enabled: false, baseUrl: '', model: '', apiKey: '', maxTokens: 30 },
      action: { intentRouter: true, baseUrl: '', model: 'gemini-decision-1', apiKey: '' },
      vision: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-flash-lite-latest', apiKey: '', prompt: '' },
      voice: { realtime: { model: 'gemini-transcribe-1', apiStyle: 'auto' }, batch: { model: 'gemini-transcribe-1', apiStyle: 'auto' } },
      cli: {},
      image: { apiKey: '', model: 'gemini-3.1-flash-lite-image', aspectRatio: '16:9', resolution: '1024' },
      scraps: { scrapDir: '~/Documents/syki-sok/scraps' },
      shortcuts: { globalSummon: 'Alt+Space' },
      general: {
        language: 'en',
        theme: 'olive',
        aiChoiceMade: false,
        inheritTextConnection: true,
        restoreSession: true,
        autoSave: true,
        pasteImageOcr: false,
      },
    });

    const runSaveWithHarness = async (config, mutateUi) => {
      const { docEls, getOrCreateEl, modal } = makeAutoDocHarness(config);
      let choiceStateCalls = [];
      let persistentSaved = 0;
      modal.open();
      if (mutateUi) mutateUi(docEls, getOrCreateEl);

      const S = {
        config,
        openedConfigSnapshot: JSON.parse(JSON.stringify(config)),
        aiChoiceDismissedForSession: false,
        appearancePreviewing: false,
        diagramModelInstalled: false,
        barVoice: null,
      };
      const runner = new Function(
        'S', 'config', 'document', 'window', 'ensureSettingsModal', 'clampNumber',
        'applyTabBarTop', 'applyTabDock', 'textToList', 'updateActionStatus',
        'readAppearanceControls', 'syncInlineDiagramToggleUi', 'hideCursorAura',
        'triggerCursorAuraDebounced', 'getPiiSettingsElements', 'setPredictStatus',
        'applyTheme', 'applyLanguage', 'appearanceSignature', 'renderAutosaveStatus',
        'renderImeStatus', 'refreshStatusAI', 'redrawAllMermaidPreviews',
        'DEFAULT_SHORTCUTS', 'quickCaptureShortcutOf', 'updateShortcutLabels',
        'setInlinePromptChoiceState', 'closeSettings', 'saveSessionDebounced',
        'savePersistentConfig', 'showMessage', 't', 'syncGlobalShortcutsOnSave',
        `const LLM_KEY_HOSTS = ['googleapis.com', 'openai.com', 'groq.com', 'together.xyz', 'openrouter.ai'];
         ${saveFnSrc}
         ${isLlmConfiguredSrc}
         return { saveSettingsFromModal, isLlmConfigured };`
      );
      const doc = { getElementById: (id) => getOrCreateEl(id) };
      const win = { FirstRun };
      const { saveSettingsFromModal, isLlmConfigured } = runner(
        S, config, doc, win, () => modal, (v, min, max, fallback) => {
          const n = parseInt(String(v), 10);
          return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
        },
        () => {}, () => {}, () => [], () => {},
        () => ({}), () => {}, () => {},
        () => {}, () => ({}), () => {},
        () => {}, () => {}, () => '', () => {},
        () => {}, () => {}, () => {},
        { globalSummon: 'Alt+Space' }, () => '', () => {},
        (v) => { choiceStateCalls.push(v); }, () => modal.close(), () => {},
        () => { persistentSaved++; return Promise.resolve(true); }, () => {}, (k) => k, () => {}
      );
      await saveSettingsFromModal();
      return { docEls, S, choiceStateCalls, persistentSaved, isLlmConfigured };
    };

    // Case A: Fresh profile saving a language/theme change keeps AI/autocomplete empty, vision Gemini default, and aiChoiceMade false
    const freshCfg = makeFreshConfig();
    const resFresh = await runSaveWithHarness(freshCfg, (docEls, getOrCreateEl) => {
      assert.strictEqual(docEls['cfg-base-url'].value, '', 'open() leaves cfg-base-url empty on fresh profile');
      assert.strictEqual(docEls['cfg-model'].value, '', 'open() leaves cfg-model empty on fresh profile');
      assert.strictEqual(docEls['cfg-api-key'].value, '', 'open() leaves cfg-api-key empty on fresh profile');
      assert.strictEqual(docEls['cfg-auto-base-url'].value, '', 'open() leaves cfg-auto-base-url empty on fresh profile');
      assert.strictEqual(docEls['cfg-auto-model'].value, '', 'open() leaves cfg-auto-model empty on fresh profile');
      assert.strictEqual(docEls['cfg-inherit-to-all'].checked, true, 'open() checks cfg-inherit-to-all by default');
      assert.strictEqual(docEls['cfg-vision-base-url'].value, 'https://generativelanguage.googleapis.com');
      docEls['cfg-language'].value = 'ja';
      getOrCreateEl('cfg-theme').value = 'dark';
    });
    assert.strictEqual(resFresh.persistentSaved, 1, 'config saved persistently');
    assert.strictEqual(freshCfg.general.language, 'ja', 'non-AI language preference saved');
    assert.strictEqual(freshCfg.general.theme, 'dark', 'non-AI theme preference saved');
    assert.strictEqual(freshCfg.text.baseUrl, '', 'config.text.baseUrl stays empty');
    assert.strictEqual(freshCfg.text.model, '', 'config.text.model stays empty');
    assert.strictEqual(freshCfg.text.apiKey, '', 'config.text.apiKey stays empty');
    assert.strictEqual(freshCfg.autocomplete.baseUrl, '', 'config.autocomplete.baseUrl stays empty');
    assert.strictEqual(freshCfg.autocomplete.model, '', 'config.autocomplete.model stays empty');
    assert.strictEqual(freshCfg.vision.baseUrl, 'https://generativelanguage.googleapis.com', 'config.vision.baseUrl retains Gemini default when text.baseUrl is empty');
    assert.strictEqual(freshCfg.general.aiChoiceMade, false, 'config.general.aiChoiceMade remains false');
    assert.strictEqual(resFresh.S.aiChoiceDismissedForSession, false, 'session choice dismissal remains false');
    assert.deepStrictEqual(resFresh.choiceStateCalls, [], 'setInlinePromptChoiceState not called');
    assert.strictEqual(FirstRun.isDefaultTextModel(freshCfg.text), true, 'FirstRun.isDefaultTextModel remains true');
    assert.strictEqual(FirstRun.shouldOfferAiChoice(freshCfg.general, freshCfg.text), true, 'Ask Bar still offers one-time model chooser');
    assert.strictEqual(resFresh.isLlmConfigured(false), false, 'isLlmConfigured remains false on unset text config');

    // Case B: Explicitly setting Ollama endpoint and model sets aiChoiceMade=true and marks isLlmConfigured() ready
    const ollamaCfg = makeFreshConfig();
    const resOllama = await runSaveWithHarness(ollamaCfg, (docEls) => {
      docEls['cfg-base-url'].value = 'http://localhost:11434';
      docEls['cfg-model'].value = 'qwen2.5:latest';
    });
    assert.strictEqual(resOllama.persistentSaved, 1);
    assert.strictEqual(ollamaCfg.text.baseUrl, 'http://localhost:11434', 'explicit Ollama baseUrl persisted');
    assert.strictEqual(ollamaCfg.text.model, 'qwen2.5:latest', 'explicit Ollama model persisted');
    assert.strictEqual(ollamaCfg.vision.baseUrl, 'http://localhost:11434', 'cfg-inherit-to-all copies non-empty text.baseUrl to vision.baseUrl');
    assert.strictEqual(ollamaCfg.general.aiChoiceMade, true, 'explicit Ollama save marks aiChoiceMade true');
    assert.strictEqual(resOllama.S.aiChoiceDismissedForSession, true);
    assert.deepStrictEqual(resOllama.choiceStateCalls, [false]);
    assert.strictEqual(FirstRun.shouldOfferAiChoice(ollamaCfg.general, ollamaCfg.text), false, 'chooser dismissed after explicit Ollama save');
    assert.strictEqual(resOllama.isLlmConfigured(false), true, 'isLlmConfigured returns true for explicit Ollama config');

    // Case C: Selecting Ollama from #cfg-text-provider continues populating explicit Ollama values
    const provListeners = {};
    const provSel = Object.assign(makeEl(), {
      value: 'custom',
      addEventListener: (ev, fn) => { (provListeners[ev] ||= []).push(fn); },
    });
    const baseInput = Object.assign(makeEl(), { value: '' });
    const modelInput = Object.assign(makeEl(), { value: '' });
    const provEls = {
      'cfg-text-provider': provSel,
      'cfg-base-url': baseInput,
      'cfg-model': modelInput,
    };
    SykiSettingsModal.bindProviderAndModelControls({
      document: { getElementById: (id) => provEls[id] || null, createElement: () => makeEl() },
      window: {},
      S: { config: makeFreshConfig() },
      getPlatformCapabilities: () => ({}),
      hasPersistedImeGuardianSetting: () => false,
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => {},
    });
    provSel.value = 'ollama';
    (provListeners.change || []).forEach((fn) => fn());
    assert.strictEqual(baseInput.value, 'http://localhost:11434', 'selecting Ollama provider populates baseUrl');
    assert.strictEqual(modelInput.value, 'gemma4:latest', 'selecting Ollama provider populates default Ollama model');
  }

  // 28. Fetch Models: syki-lite visibility, defensive click guard, localized EN/JA inline status, error classification & secret redaction
  {
    const LlmError = require('./llm_error.js');
    const i18n = loadI18n();
    const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const fbMatch = settingsHtml.match(/<div\b[^>]*id="fetch-models-feedback"[^>]*>/);
    assert.ok(fbMatch, '#fetch-models-feedback exists in settings-modal.html');
    assert.ok(/\brole="status"/.test(fbMatch[0]), '#fetch-models-feedback has role="status"');
    assert.ok(/\baria-live="polite"/.test(fbMatch[0]), '#fetch-models-feedback has aria-live="polite"');

    const makeInteractiveEl = (id, init = {}) => {
      const listeners = {};
      const el = Object.assign(makeEl(init.classes || []), {
        id,
        value: init.value || '',
        textContent: init.textContent || '',
        disabled: false,
        dataset: {},
        list: init.list || null,
        addEventListener(type, fn) {
          (listeners[type] = listeners[type] || []).push(fn);
        },
        async dispatch(type) {
          for (const fn of (listeners[type] || [])) {
            await fn({ target: el });
          }
        },
      });
      return el;
    };

    for (const lang of ['en', 'ja']) {
      const t = createTranslator(i18n, lang);
      const modelOptions = [{ value: 'llama3.2:latest' }];
      const els = {
        'cfg-text-provider': makeInteractiveEl('cfg-text-provider', { value: 'ollama' }),
        'cfg-base-url': makeInteractiveEl('cfg-base-url', { value: 'http://localhost:11434' }),
        'cfg-api-key': makeInteractiveEl('cfg-api-key', { value: '' }),
        'cfg-model': makeInteractiveEl('cfg-model', { value: '', list: { options: modelOptions } }),
        'btn-fetch-models': makeInteractiveEl('btn-fetch-models', { textContent: t('btnFetchModels') }),
        'fetch-models-feedback': makeInteractiveEl('fetch-models-feedback', { classes: ['fetch-models-feedback', 'hidden'] }),
        'text-model-suggestions': Object.assign(makeEl(), { innerHTML: '', appendChild() {} }),
      };

      let refreshCalls = 0;
      let nextRefresh = async () => 3;
      let loadingObserved = '';
      let baseUrlSynced = 0;
      const win = {
        LlmError,
        ModelList: {
          refresh: async (field) => {
            refreshCalls++;
            loadingObserved = els['btn-fetch-models'].textContent;
            return nextRefresh(field);
          },
          refreshIfStale: () => {},
        },
      };
      const S = {
        config: {
          general: { language: lang },
          text: { apiKey: 'sk-configsecret9876543210' },
        },
      };

      SykiSettingsModal.bindProviderAndModelControls({
        document: {
          getElementById: (id) => els[id] || null,
          createElement: () => ({ value: '', textContent: '' }),
        },
        window: win,
        S,
        t,
        loadScript: () => Promise.resolve(),
        ensureFeature: () => Promise.resolve(),
        borrowedApiKey: () => '',
        showMessage: () => {},
        syncCloudQuickPickChips: () => {},
        applyLanguage: () => {},
        onBaseUrlChanged: () => {
          baseUrlSynced++;
          const u = els['cfg-base-url'].value.trim().toLowerCase();
          if (u.startsWith('syki-lite://')) els['cfg-text-provider'].value = 'syki-lite';
          else if (u.includes('11434')) els['cfg-text-provider'].value = 'ollama';
          els['btn-fetch-models'].classList.toggle('hidden', els['cfg-text-provider'].value === 'syki-lite' || u.startsWith('syki-lite://'));
        },
      });

      // Initially visible for Ollama
      assert.strictEqual(els['btn-fetch-models'].classList.contains('hidden'), false, `${lang}: visible for ollama`);

      // Success state: localized loading label, localized count, auto-fills empty #cfg-model
      nextRefresh = async () => 3;
      await els['btn-fetch-models'].dispatch('click');
      assert.strictEqual(loadingObserved, t('fetchModelsLoading'), `${lang}: localized loading label`);
      assert.strictEqual(els['btn-fetch-models'].textContent, t('btnFetchModels'), `${lang}: button label restored`);
      assert.strictEqual(els['btn-fetch-models'].disabled, false, `${lang}: button re-enabled`);
      assert.strictEqual(els['fetch-models-feedback'].textContent, t('fetchModelsFound', { count: 3 }), `${lang}: localized success count`);
      assert.strictEqual(els['fetch-models-feedback'].classList.contains('hidden'), false, `${lang}: feedback shown`);
      assert.strictEqual(els['fetch-models-feedback'].classList.contains('is-success'), true, `${lang}: success class set`);
      assert.strictEqual(els['cfg-model'].value, 'llama3.2:latest', `${lang}: auto-fills empty model input`);

      // Empty model list state
      nextRefresh = async () => 0;
      await els['btn-fetch-models'].dispatch('click');
      assert.strictEqual(els['fetch-models-feedback'].textContent, t('fetchModelsEmpty'), `${lang}: localized empty list`);
      assert.strictEqual(els['fetch-models-feedback'].classList.contains('is-error'), true, `${lang}: empty sets error class`);

      // Selecting syki-lite hides #btn-fetch-models and clears stale feedback
      els['cfg-text-provider'].value = 'syki-lite';
      await els['cfg-text-provider'].dispatch('change');
      assert.strictEqual(els['btn-fetch-models'].classList.contains('hidden'), true, `${lang}: hidden for syki-lite`);
      assert.strictEqual(els['fetch-models-feedback'].classList.contains('hidden'), true, `${lang}: stale feedback cleared on provider change`);
      assert.strictEqual(els['fetch-models-feedback'].textContent, '', `${lang}: feedback text cleared`);

      // Defensive click guard: programmatic click while syki-lite is active does not call ModelList.refresh
      const beforeGuard = refreshCalls;
      await els['btn-fetch-models'].dispatch('click');
      assert.strictEqual(refreshCalls, beforeGuard, `${lang}: syki-lite click guard blocks ModelList.refresh`);

      // Switching back to Ollama shows #btn-fetch-models
      els['cfg-text-provider'].value = 'ollama';
      await els['cfg-text-provider'].dispatch('change');
      assert.strictEqual(els['btn-fetch-models'].classList.contains('hidden'), false, `${lang}: visible again for ollama`);

      // Typing syki-lite://local in #cfg-base-url hides #btn-fetch-models immediately and clears feedback
      els['cfg-base-url'].value = 'syki-lite://local';
      await els['cfg-base-url'].dispatch('input');
      assert.ok(baseUrlSynced >= 1, `${lang}: base URL edit invokes sync callback`);
      assert.strictEqual(els['btn-fetch-models'].classList.contains('hidden'), true, `${lang}: hidden on syki-lite:// URL input`);

      // Switching base URL to cloud provider shows #btn-fetch-models and tests classified + redacted errors
      els['cfg-text-provider'].value = 'gemini';
      els['cfg-base-url'].value = 'https://generativelanguage.googleapis.com';
      els['cfg-api-key'].value = 'AIzaSySecretUnsavedKey1234567890';
      await els['cfg-base-url'].dispatch('input');
      assert.strictEqual(els['btn-fetch-models'].classList.contains('hidden'), false, `${lang}: visible for https cloud URL`);

      const errorCases = [
        {
          name: 'connection-local',
          baseUrl: 'http://localhost:11434',
          err: new Error('Network error: connection refused to 127.0.0.1:11434'),
          expected: t('fetchModelsFailed', { err: t('llmErrConnLocal', { target: 'localhost:11434' }) }),
        },
        {
          name: 'missing-key',
          baseUrl: 'https://generativelanguage.googleapis.com',
          err: new Error('no API key'),
          expected: t('fetchModelsFailed', { err: t('fetchModelsMissingApiKey') }),
        },
        {
          name: 'auth-401-redacted',
          baseUrl: 'https://generativelanguage.googleapis.com',
          err: new Error('HTTP 401: invalid key AIzaSySecretUnsavedKey1234567890 ?key=AIzaSyLeakyQueryKey9876543210 Bearer tokensecret123456'),
          expected: t('fetchModelsFailed', { err: t('llmErrAuth', { status: 401 }) }),
        },
        {
          name: 'timeout',
          baseUrl: 'https://api.openai.com/v1',
          err: new Error('request timed out after 15s'),
          expected: t('fetchModelsFailed', { err: t('llmErrTimeout') }),
        },
        {
          name: 'rate-429',
          baseUrl: 'https://api.openai.com/v1',
          err: new Error('HTTP 429: too many requests'),
          expected: t('fetchModelsFailed', { err: t('llmErrRate') }),
        },
        {
          name: 'server-503',
          baseUrl: 'https://api.openai.com/v1',
          err: new Error('HTTP 503: service unavailable'),
          expected: t('fetchModelsFailed', { err: t('llmErrServer', { status: 503 }) }),
        },
        {
          name: 'unclassified-secret-redacted',
          baseUrl: 'https://api.openai.com/v1',
          err: new Error('Unexpected payload with sk-configsecret9876543210 and Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload'),
          mustNotContain: ['sk-configsecret9876543210', 'eyJhbGciOiJIUzI1NiJ9.secretpayload'],
          mustContain: '***',
        },
      ];

      for (const tc of errorCases) {
        els['cfg-base-url'].value = tc.baseUrl;
        els['cfg-text-provider'].value = tc.baseUrl.includes('11434') ? 'ollama' : 'openai';
        nextRefresh = async () => { throw tc.err; };
        await els['btn-fetch-models'].dispatch('click');
        const actual = els['fetch-models-feedback'].textContent;
        assert.strictEqual(els['fetch-models-feedback'].classList.contains('hidden'), false, `${lang}/${tc.name}: error feedback visible`);
        assert.strictEqual(els['fetch-models-feedback'].classList.contains('is-error'), true, `${lang}/${tc.name}: error class set`);
        if (tc.expected) {
          assert.strictEqual(actual, tc.expected, `${lang}/${tc.name}: classified localized error`);
        }
        if (tc.mustNotContain) {
          for (const secret of tc.mustNotContain) {
            assert.strictEqual(actual.includes(secret), false, `${lang}/${tc.name}: must redact ${secret}`);
          }
        }
        if (tc.mustContain) {
          assert.ok(actual.includes(tc.mustContain), `${lang}/${tc.name}: must contain ${tc.mustContain}`);
        }
        assert.strictEqual(actual.includes('AIzaSySecretUnsavedKey1234567890'), false, `${lang}/${tc.name}: never leaks unsaved key`);
      }
    }
  }

  // 29. Non-inherit fast/thinking provider auto-expands override details box and inherit collapses it
  {
    const handlers = {};
    const makeEvtEl = (id, init = {}) => Object.assign(makeEl(), {
      id,
      value: init.value || '',
      open: !!init.open,
      addEventListener: (ev, fn) => { (handlers[`${id}:${ev}`] ||= []).push(fn); },
    });
    const els = {
      'cfg-text-provider': makeEvtEl('cfg-text-provider', { value: 'syki-lite' }),
      'cfg-fast-provider': makeEvtEl('cfg-fast-provider', { value: 'inherit' }),
      'cfg-fast-url': makeEvtEl('cfg-fast-url'),
      'cfg-fast-model': makeEvtEl('cfg-fast-model'),
      'cfg-fast-key': makeEvtEl('cfg-fast-key'),
      'cfg-fast-override-box': makeEvtEl('cfg-fast-override-box', { open: false }),
      'cfg-thinking-provider': makeEvtEl('cfg-thinking-provider', { value: 'inherit' }),
      'cfg-thinking-url': makeEvtEl('cfg-thinking-url'),
      'cfg-thinking-model': makeEvtEl('cfg-thinking-model'),
      'cfg-thinking-key': makeEvtEl('cfg-thinking-key'),
      'cfg-thinking-override-box': makeEvtEl('cfg-thinking-override-box', { open: false }),
    };

    const openHarness = makeAutoDocHarness({
      general: {},
      text: { model: 'syki-lite-v8.2', baseUrl: 'syki-lite://local' },
      textFast: { baseUrl: '', model: '', apiKey: '' },
      textThinking: { baseUrl: '', model: '', apiKey: '' },
      vision: {},
    });
    openHarness.modal.open();
    assert.strictEqual(openHarness.docEls['cfg-fast-override-box'].open, false);
    assert.strictEqual(openHarness.docEls['cfg-thinking-override-box'].open, false);

    SykiSettingsModal.bindProviderAndModelControls({
      document: { getElementById: (id) => els[id] || null, createElement: () => makeEl() },
      window: {},
      S: { config: { general: {}, text: { model: 'syki-lite-v8.2', baseUrl: 'syki-lite://local' }, vision: {} } },
      getPlatformCapabilities: () => ({}),
      hasPersistedImeGuardianSetting: () => false,
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => {},
    });

    const fireChange = (id) => (handlers[`${id}:change`] || []).forEach((fn) => fn({ target: els[id] }));

    els['cfg-thinking-provider'].value = 'gemini';
    fireChange('cfg-thinking-provider');
    assert.strictEqual(els['cfg-thinking-override-box'].open, true);

    els['cfg-thinking-provider'].value = 'inherit';
    fireChange('cfg-thinking-provider');
    assert.strictEqual(els['cfg-thinking-override-box'].open, false);

    els['cfg-fast-provider'].value = 'openai';
    fireChange('cfg-fast-provider');
    assert.strictEqual(els['cfg-fast-override-box'].open, true);

    els['cfg-fast-provider'].value = 'inherit';
    fireChange('cfg-fast-provider');
    assert.strictEqual(els['cfg-fast-override-box'].open, false);
  }

  // 30. settings-modal.html tier provider selects include sakana, moonshot, groq (thinking), and custom
  {
    const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const extractSelectOptions = (selectId) => {
      const m = htmlSrc.match(new RegExp(`<select[^>]*id="${selectId}"[^>]*>([\\s\\S]*?)<\\/select>`));
      assert.ok(m, `select #${selectId} should exist in settings-modal.html`);
      return Array.from(m[1].matchAll(/<option\s+value="([^"]+)"/g)).map((x) => x[1]);
    };
    const fastOpts = extractSelectOptions('cfg-fast-provider');
    for (const opt of ['inherit', 'sakana', 'moonshot', 'custom']) {
      assert.ok(fastOpts.includes(opt), `#cfg-fast-provider should include option "${opt}"`);
    }
    const thinkingOpts = extractSelectOptions('cfg-thinking-provider');
    for (const opt of ['inherit', 'groq', 'sakana', 'moonshot', 'custom']) {
      assert.ok(thinkingOpts.includes(opt), `#cfg-thinking-provider should include option "${opt}"`);
    }
  }

  // 31. inferProviderFromUrl aligns standard and tier inference across presets and custom endpoints
  {
    const { inferProviderFromUrl } = SykiSettingsModal;
    assert.strictEqual(typeof inferProviderFromUrl, 'function', 'inferProviderFromUrl is exported');
    assert.strictEqual(inferProviderFromUrl('', '', { allowInherit: true }), 'inherit');
    assert.strictEqual(inferProviderFromUrl('   ', '', { allowInherit: true }), 'inherit');
    assert.strictEqual(inferProviderFromUrl('', '', { allowInherit: false }), 'custom');
    assert.strictEqual(inferProviderFromUrl('', ''), 'custom');
    assert.strictEqual(inferProviderFromUrl('syki-lite://local', ''), 'syki-lite');
    assert.strictEqual(inferProviderFromUrl('https://generativelanguage.googleapis.com', ''), 'gemini');
    assert.strictEqual(inferProviderFromUrl('https://api.deepseek.com/v1', ''), 'deepseek');
    assert.strictEqual(inferProviderFromUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', ''), 'qwen');
    assert.strictEqual(inferProviderFromUrl('https://coding.aliyuncs.com/v1', ''), 'qwen');
    assert.strictEqual(inferProviderFromUrl('https://api.moonshot.cn/v1', ''), 'moonshot');
    assert.strictEqual(inferProviderFromUrl('https://api.mistral.ai/v1', ''), 'mistral');
    assert.strictEqual(inferProviderFromUrl('http://localhost:11434', ''), 'ollama');
    assert.strictEqual(inferProviderFromUrl('http://localhost:1234/v1', ''), 'lmstudio');
    assert.strictEqual(inferProviderFromUrl('https://api.openai.com/v1', ''), 'openai');
    assert.strictEqual(inferProviderFromUrl('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-5-5'), 'claude');
    assert.strictEqual(inferProviderFromUrl('https://openrouter.ai/api/v1', 'sakana/evollm-jp-v1-7b'), 'sakana');
    assert.strictEqual(inferProviderFromUrl('https://openrouter.ai/api/v1', 'google/gemini-3.8-flash'), 'openrouter');
    assert.strictEqual(inferProviderFromUrl('https://api.groq.com/openai/v1', ''), 'groq');
    assert.strictEqual(inferProviderFromUrl('https://my-corp.openai.azure.com/openai/deployments/fast/chat/completions', 'gpt-4o-mini', { allowInherit: true }), 'custom');
    assert.strictEqual(inferProviderFromUrl('https://litellm.internal/v1', 'custom-fast', { allowInherit: true }), 'custom');
    assert.strictEqual(inferProviderFromUrl('http://localhost:8000/v1', 'vllm-model', { allowInherit: true }), 'custom');
  }

  // 32. open() with custom and preset tier URLs stays in agreement with SettingsCompact.refresh(doc)
  {
    const SettingsCompact = require('./settings_compact.js');
    const buildCompactTierDoc = () => {
      const root = createMockNode('div', null, { classes: ['modal-card'], aggregateTextContent: true });
      const paneGeneral = createMockNode('div', null, { id: 'pane-general', classes: ['settings-pane'], aggregateTextContent: true });
      const paneModel = createMockNode('div', null, { id: 'pane-model', classes: ['settings-pane'], aggregateTextContent: true });
      const fastPanel = createMockNode('div', null, { id: 'text-tier-panel-fast', aggregateTextContent: true });
      const fastProvider = createMockNode('select', null, { id: 'cfg-fast-provider', props: { value: 'inherit' } });
      const fastModel = createMockNode('input', null, { id: 'cfg-fast-model', type: 'text', props: { value: '' } });
      const fastBox = createMockNode('details', null, { id: 'cfg-fast-override-box', classes: ['ai-override-box'], open: false });
      const fastSummary = createMockNode('summary', null);
      const fastBadge = createMockNode('span', null, { classes: ['ai-override-badge'] });
      fastSummary.appendChild(fastBadge);
      const fastUrl = createMockNode('input', null, { id: 'cfg-fast-url', type: 'text', attrs: { type: 'text' }, props: { value: '' } });
      const fastKey = createMockNode('input', null, { id: 'cfg-fast-key', type: 'password', attrs: { type: 'password' }, props: { value: '' } });
      fastBox.appendChild(fastSummary);
      fastBox.appendChild(fastUrl);
      fastBox.appendChild(fastKey);
      fastPanel.appendChild(fastProvider);
      fastPanel.appendChild(fastModel);
      fastPanel.appendChild(fastBox);

      const thinkingPanel = createMockNode('div', null, { id: 'text-tier-panel-thinking', aggregateTextContent: true });
      const thinkingProvider = createMockNode('select', null, { id: 'cfg-thinking-provider', props: { value: 'inherit' } });
      const thinkingModel = createMockNode('input', null, { id: 'cfg-thinking-model', type: 'text', attrs: { type: 'text' }, props: { value: '' } });
      const thinkingBox = createMockNode('details', null, { id: 'cfg-thinking-override-box', classes: ['ai-override-box'], open: false });
      const thinkingSummary = createMockNode('summary', null);
      const thinkingBadge = createMockNode('span', null, { classes: ['ai-override-badge'] });
      thinkingSummary.appendChild(thinkingBadge);
      const thinkingUrl = createMockNode('input', null, { id: 'cfg-thinking-url', type: 'text', attrs: { type: 'text' }, props: { value: '' } });
      const thinkingKey = createMockNode('input', null, { id: 'cfg-thinking-key', type: 'password', attrs: { type: 'password' }, props: { value: '' } });
      thinkingBox.appendChild(thinkingSummary);
      thinkingBox.appendChild(thinkingUrl);
      thinkingBox.appendChild(thinkingKey);
      thinkingPanel.appendChild(thinkingProvider);
      thinkingPanel.appendChild(thinkingModel);
      thinkingPanel.appendChild(thinkingBox);

      paneModel.appendChild(fastPanel);
      paneModel.appendChild(thinkingPanel);
      root.appendChild(paneGeneral);
      root.appendChild(paneModel);

      const fallbackEls = { 'settings-modal': makeEl(['hidden']) };
      const doc = {
        documentElement: { lang: 'en' },
        activeElement: null,
        createElement: (tag) => createMockNode(tag, null, { aggregateTextContent: true }),
        getElementById: (id) => {
          const found = root.querySelector(`#${id}`);
          if (found) return found;
          if (!fallbackEls[id]) fallbackEls[id] = makeEl();
          return fallbackEls[id];
        },
      };
      return {
        doc,
        fastProvider,
        fastBox,
        fastBadge,
        thinkingProvider,
        thinkingBox,
        thinkingBadge,
      };
    };

    const cases = [
      {
        name: 'custom Azure and vLLM URLs',
        textFast: { baseUrl: 'https://my-corp.openai.azure.com/openai/deployments/fast', model: 'azure-fast', apiKey: '' },
        textThinking: { baseUrl: 'http://localhost:8000/v1', model: 'vllm-think', apiKey: '' },
        wantFast: 'custom',
        wantThinking: 'custom',
      },
      {
        name: 'Moonshot and Sakana without separate API keys',
        textFast: { baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', apiKey: '' },
        textThinking: { baseUrl: 'https://openrouter.ai/api/v1', model: 'sakana/evollm-jp-v1-7b', apiKey: '' },
        wantFast: 'moonshot',
        wantThinking: 'sakana',
      },
      {
        name: 'Gemini and Groq without separate API keys',
        textFast: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-3.5-flash-lite', apiKey: '' },
        textThinking: { baseUrl: 'https://api.groq.com/openai/v1', model: 'qwen-3-32b', apiKey: '' },
        wantFast: 'gemini',
        wantThinking: 'groq',
      },
      {
        name: 'Ollama and Claude without separate API keys',
        textFast: { baseUrl: 'http://localhost:11434', model: 'qwen3:latest', apiKey: '' },
        textThinking: { baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-opus-5-5', apiKey: '' },
        wantFast: 'ollama',
        wantThinking: 'claude',
      },
    ];

    for (const tc of cases) {
      const ui = buildCompactTierDoc();
      const modal = SykiSettingsModal.create({
        document: ui.doc,
        window: { SettingsCompact },
        getConfig: () => ({
          general: {},
          text: { model: 'syki-lite-v8.2', baseUrl: 'syki-lite://local' },
          textFast: tc.textFast,
          textThinking: tc.textThinking,
          vision: {},
        }),
        getElements: () => ({ settingsModal: ui.doc.getElementById('settings-modal') }),
      });
      modal.open();
      assert.strictEqual(ui.fastProvider.value, tc.wantFast, `${tc.name}: fast provider`);
      assert.strictEqual(ui.thinkingProvider.value, tc.wantThinking, `${tc.name}: thinking provider`);
      assert.strictEqual(ui.fastBox.open, true, `${tc.name}: fast box stays open after SettingsCompact.refresh`);
      assert.strictEqual(ui.thinkingBox.open, true, `${tc.name}: thinking box stays open after SettingsCompact.refresh`);
      assert.strictEqual(ui.fastBadge.textContent, 'Custom', `${tc.name}: fast badge is Custom`);
      assert.strictEqual(ui.fastBadge.classList.contains('is-custom'), true, `${tc.name}: fast badge has is-custom`);
      assert.strictEqual(ui.thinkingBadge.textContent, 'Custom', `${tc.name}: thinking badge is Custom`);
      assert.strictEqual(ui.thinkingBadge.classList.contains('is-custom'), true, `${tc.name}: thinking badge has is-custom`);
    }
  }

  // 33. Selecting custom preserves tier fields and editing tier URL syncs provider select
  {
    const handlers = {};
    const makeEvtEl = (id, init = {}) => Object.assign(makeEl(), {
      id,
      value: init.value || '',
      open: !!init.open,
      dataset: {},
      addEventListener: (ev, fn) => { (handlers[`${id}:${ev}`] ||= []).push(fn); },
    });
    const els = {
      'cfg-text-provider': makeEvtEl('cfg-text-provider', { value: 'gemini' }),
      'cfg-fast-provider': makeEvtEl('cfg-fast-provider', { value: 'openai' }),
      'cfg-fast-url': makeEvtEl('cfg-fast-url', { value: 'https://litellm.internal/v1' }),
      'cfg-fast-model': makeEvtEl('cfg-fast-model', { value: 'my-custom-fast' }),
      'cfg-fast-key': makeEvtEl('cfg-fast-key', { value: 'sk-custom-fast' }),
      'cfg-fast-override-box': makeEvtEl('cfg-fast-override-box', { open: false }),
      'cfg-thinking-provider': makeEvtEl('cfg-thinking-provider', { value: 'inherit' }),
      'cfg-thinking-url': makeEvtEl('cfg-thinking-url', { value: '' }),
      'cfg-thinking-model': makeEvtEl('cfg-thinking-model', { value: '' }),
      'cfg-thinking-key': makeEvtEl('cfg-thinking-key', { value: '' }),
      'cfg-thinking-override-box': makeEvtEl('cfg-thinking-override-box', { open: false }),
    };

    SykiSettingsModal.bindProviderAndModelControls({
      document: { getElementById: (id) => els[id] || null, createElement: () => makeEl() },
      window: {},
      S: { config: { general: {}, text: {}, vision: {} } },
      getPlatformCapabilities: () => ({}),
      hasPersistedImeGuardianSetting: () => false,
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => {},
    });

    const fire = (id, ev) => (handlers[`${id}:${ev}`] || []).forEach((fn) => fn({ target: els[id] }));

    // Choosing custom opens override box without clearing URL, model, or key
    els['cfg-fast-provider'].value = 'custom';
    fire('cfg-fast-provider', 'change');
    assert.strictEqual(els['cfg-fast-override-box'].open, true);
    assert.strictEqual(els['cfg-fast-url'].value, 'https://litellm.internal/v1');
    assert.strictEqual(els['cfg-fast-model'].value, 'my-custom-fast');
    assert.strictEqual(els['cfg-fast-key'].value, 'sk-custom-fast');

    // Editing tier URL syncs provider select
    els['cfg-thinking-url'].value = 'https://api.moonshot.cn/v1';
    fire('cfg-thinking-url', 'input');
    assert.strictEqual(els['cfg-thinking-provider'].value, 'moonshot');

    els['cfg-thinking-url'].value = 'https://api.groq.com/openai/v1';
    fire('cfg-thinking-url', 'change');
    assert.strictEqual(els['cfg-thinking-provider'].value, 'groq');

    els['cfg-thinking-url'].value = 'http://localhost:8000/v1';
    fire('cfg-thinking-url', 'input');
    assert.strictEqual(els['cfg-thinking-provider'].value, 'custom');

    els['cfg-thinking-url'].value = '';
    fire('cfg-thinking-url', 'change');
    assert.strictEqual(els['cfg-thinking-provider'].value, 'inherit');
  }

  // 34. Switching #cfg-text-provider preserves tier models & datalists when tier is non-inherit or URL is non-empty
  {
    const handlers = {};
    const makeList = (id, initialValues) => {
      const children = initialValues.map((v) => ({ value: v }));
      return {
        id,
        children,
        get innerHTML() { return children.map((c) => c.value).join(','); },
        set innerHTML(v) { if (v === '') children.length = 0; },
        appendChild: (opt) => children.push(opt),
      };
    };
    const makeEvtEl = (id, init = {}) => Object.assign(makeEl(), {
      id,
      value: init.value || '',
      dataset: {},
      addEventListener: (ev, fn) => { (handlers[`${id}:${ev}`] ||= []).push(fn); },
    });

    const els = {
      'cfg-text-provider': makeEvtEl('cfg-text-provider', { value: 'gemini' }),
      'cfg-base-url': makeEvtEl('cfg-base-url', { value: 'https://generativelanguage.googleapis.com' }),
      'cfg-model': makeEvtEl('cfg-model', { value: 'gemini-3.8-flash' }),
      'cfg-fast-provider': makeEvtEl('cfg-fast-provider', { value: 'custom' }),
      'cfg-fast-url': makeEvtEl('cfg-fast-url', { value: 'https://litellm.internal/v1' }),
      'cfg-fast-model': makeEvtEl('cfg-fast-model', { value: 'custom-fast-model' }),
      'cfg-thinking-provider': makeEvtEl('cfg-thinking-provider', { value: 'inherit' }),
      'cfg-thinking-url': makeEvtEl('cfg-thinking-url', { value: 'http://localhost:8000/v1' }),
      'cfg-thinking-model': makeEvtEl('cfg-thinking-model', { value: 'custom-vllm-think' }),
      'text-model-suggestions': makeList('text-model-suggestions', ['gemini-3.8-flash']),
      'fast-model-suggestions': makeList('fast-model-suggestions', ['custom-fast-suggestion']),
      'thinking-model-suggestions': makeList('thinking-model-suggestions', ['custom-think-suggestion']),
    };

    SykiSettingsModal.bindProviderAndModelControls({
      document: {
        getElementById: (id) => els[id] || null,
        createElement: () => ({ value: '', textContent: '' }),
      },
      window: { ModelList: { refreshIfStale: () => {} } },
      S: { config: { general: {}, text: {}, vision: {} } },
      getPlatformCapabilities: () => ({}),
      hasPersistedImeGuardianSetting: () => false,
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => {},
    });

    const fire = (id, ev) => (handlers[`${id}:${ev}`] || []).forEach((fn) => fn({ target: els[id] }));

    // Switch standard provider to openai
    els['cfg-text-provider'].value = 'openai';
    fire('cfg-text-provider', 'change');

    assert.strictEqual(els['cfg-model'].value, 'gpt-6.1-sol', 'standard model updates');
    assert.strictEqual(els['cfg-fast-model'].value, 'custom-fast-model', 'custom fast model preserved');
    assert.strictEqual(els['cfg-thinking-model'].value, 'custom-vllm-think', 'thinking model with non-empty URL preserved even when select reads inherit');
    assert.deepStrictEqual(els['fast-model-suggestions'].children.map((c) => c.value), ['custom-fast-suggestion'], 'fast datalist preserved');
    assert.deepStrictEqual(els['thinking-model-suggestions'].children.map((c) => c.value), ['custom-think-suggestion'], 'thinking datalist preserved');

    // Focus guards: focusing custom/non-empty-URL tier model inputs keeps suggestions intact
    fire('cfg-fast-model', 'focus');
    assert.deepStrictEqual(els['fast-model-suggestions'].children.map((c) => c.value), ['custom-fast-suggestion'], 'focusing custom fast model keeps custom suggestions');
    fire('cfg-thinking-model', 'focus');
    assert.deepStrictEqual(els['thinking-model-suggestions'].children.map((c) => c.value), ['custom-think-suggestion'], 'focusing thinking model with non-empty URL keeps custom suggestions');

    // When a tier truly inherits (select === inherit AND url is empty), standard switch & focus update it
    els['cfg-thinking-url'].value = '';
    els['cfg-text-provider'].value = 'deepseek';
    fire('cfg-text-provider', 'change');
    assert.strictEqual(els['cfg-thinking-model'].value, 'deepseek-reasoner', 'inherited thinking tier updates on standard switch');
    assert.ok(els['thinking-model-suggestions'].children.some((c) => c.value === 'deepseek-reasoner'), 'inherited thinking datalist updates');

    els['thinking-model-suggestions'].innerHTML = '';
    fire('cfg-thinking-model', 'focus');
    assert.ok(els['thinking-model-suggestions'].children.some((c) => c.value === 'deepseek-reasoner'), 'focusing inherited thinking model loads standard presets');
  }

  // 35. deferred_settings_help.js syncTextProviderSelect reuses SykiSettingsModal.inferProviderFromUrl
  {
    const deferredSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
    const fnSrc = extractFunctionSource(deferredSrc, 'function syncTextProviderSelect()');
    assert.ok(fnSrc.includes('inferProviderFromUrl'), 'syncTextProviderSelect should delegate to SykiSettingsModal.inferProviderFromUrl');
  }

  // 36. Cascade controls live inside #syki-lite-local-box, are absent from tierLimitsSummary, and stay hidden for non-syki-lite providers
  {
    const modalHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const liteBoxStart = modalHtml.indexOf('id="syki-lite-local-box"');
    const apiKeyStart = modalHtml.indexOf('for="cfg-api-key"');
    assert.ok(liteBoxStart > 0 && apiKeyStart > liteBoxStart, '#syki-lite-local-box found');
    const liteBoxHtml = modalHtml.slice(liteBoxStart, apiKeyStart);
    assert.ok(liteBoxHtml.includes('id="cfg-cascade-enabled"'), '#cfg-cascade-enabled lives inside #syki-lite-local-box');
    assert.ok(liteBoxHtml.includes('id="cascade-models-box"'), '#cascade-models-box lives inside #syki-lite-local-box');

    const limitsStart = modalHtml.indexOf('data-i18n="tierLimitsSummary"');
    const limitsEnd = modalHtml.indexOf('</details>', limitsStart);
    assert.ok(limitsStart > 0 && limitsEnd > limitsStart, 'tierLimitsSummary disclosure found');
    const limitsHtml = modalHtml.slice(limitsStart, limitsEnd);
    assert.strictEqual(limitsHtml.includes('cfg-cascade-enabled'), false, 'cascade toggle absent from tierLimitsSummary');
    assert.strictEqual(limitsHtml.includes('cascade-models-box'), false, 'cascade models box absent from tierLimitsSummary');

    // Verify provider visibility toggling of #syki-lite-local-box (which owns cascade controls)
    const LocalModelController = require('./local_model_controller.js');
    const liteBox = makeEl(['form-group', 'hidden']);
    const provSel = Object.assign(makeEl(), { value: 'openai' });
    const urlInput = Object.assign(makeEl(), { value: 'https://api.openai.com/v1' });
    const btnFetch = makeEl();
    const docMap = {
      'syki-lite-local-box': liteBox,
      'cfg-text-provider': provSel,
      'cfg-base-url': urlInput,
      'btn-fetch-models': btnFetch,
    };
    const liteCtrl = LocalModelController.createLocalModelController({
      visibilityMode: 'classList',
      elements: { box: 'syki-lite-local-box' },
      rpc: { getStatus: 'getLiteStatus' },
      beforeRefresh(els) {
        const isLite = (provSel.value === 'syki-lite') || urlInput.value.trim().toLowerCase().startsWith('syki-lite://');
        btnFetch.classList.toggle('hidden', isLite);
        if (!els.box) return false;
        els.box.classList.toggle('hidden', !isLite);
        return isLite;
      },
    }, {
      doc: { getElementById: (id) => docMap[id] || null },
      backend: { getLiteStatus: async () => ({ runtimeInstalled: false }) },
    });

    for (const [provider, url] of [
      ['openai', 'https://api.openai.com/v1'],
      ['gemini', 'https://generativelanguage.googleapis.com'],
      ['claude', 'https://openrouter.ai/api/v1'],
      ['ollama', 'http://localhost:11434'],
    ]) {
      provSel.value = provider;
      urlInput.value = url;
      await liteCtrl.refresh();
      assert.strictEqual(liteBox.classList.contains('hidden'), true, `#syki-lite-local-box stays hidden for ${provider}`);
    }

    provSel.value = 'syki-lite';
    urlInput.value = 'syki-lite://local';
    await liteCtrl.refresh();
    assert.strictEqual(liteBox.classList.contains('hidden'), false, '#syki-lite-local-box is shown for syki-lite');
  }

  // 37. open({ beforeBaseline }) applies onboarding prefill before baseline capture, allows clean cancel, and tracks subsequent edits
  {
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const wireEvt = (el, parent) => {
      const map = Object.create(null);
      el.addEventListener = (type, fn) => { (map[type] ||= []).push(fn); };
      el.dispatchEvent = (ev) => {
        const eventObj = Object.assign({ target: el }, ev);
        (map[eventObj.type] || []).forEach((fn) => fn(eventObj));
        if (eventObj.bubbles && parent && typeof parent.dispatchEvent === 'function') {
          parent.dispatchEvent(eventObj);
        }
        return true;
      };
      return el;
    };
    wireEvt(settingsModal);
    const dirtyIndicator = makeControl('settings-dirty-indicator', { tagName: 'SPAN', type: '', classes: ['hidden'] });
    const discardBar = makeControl('settings-discard-bar', { tagName: 'DIV', type: '', classes: ['hidden'] });
    const footerDefault = makeControl('settings-footer-default', { tagName: 'DIV', type: '' });
    const textProvider = wireEvt(makeControl('cfg-text-provider', { tagName: 'SELECT', type: '', value: 'custom' }), settingsModal);
    const baseUrlInput = wireEvt(makeControl('cfg-base-url', { type: 'text', value: '' }), settingsModal);
    const modelInput = wireEvt(makeControl('cfg-model', { type: 'text', value: '' }), settingsModal);
    const fastProvider = wireEvt(makeControl('cfg-fast-provider', { tagName: 'SELECT', type: '', value: 'inherit' }), settingsModal);
    const fastModelInput = wireEvt(makeControl('cfg-fast-model', { type: 'text', value: '' }), settingsModal);
    const thinkingProvider = wireEvt(makeControl('cfg-thinking-provider', { tagName: 'SELECT', type: '', value: 'inherit' }), settingsModal);
    const thinkingModelInput = wireEvt(makeControl('cfg-thinking-model', { type: 'text', value: '' }), settingsModal);
    const fetchModelsBtn = makeControl('btn-fetch-models', { tagName: 'BUTTON', type: '', classes: ['hidden'] });
    const textSuggestions = makeControl('text-model-suggestions', { tagName: 'DATALIST', type: '' });
    const fastSuggestions = makeControl('fast-model-suggestions', { tagName: 'DATALIST', type: '' });
    const thinkingSuggestions = makeControl('thinking-model-suggestions', { tagName: 'DATALIST', type: '' });
    [textSuggestions, fastSuggestions, thinkingSuggestions].forEach((dl) => {
      dl.children = [];
      dl.appendChild = (child) => { dl.children.push(child); return child; };
    });
    const trackedControls = [
      textProvider, baseUrlInput, modelInput,
      fastProvider, fastModelInput, thinkingProvider, thinkingModelInput,
    ];
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? trackedControls : []);
    document.createElement = () => ({ value: '', textContent: '' });

    const config = {
      general: {},
      text: { baseUrl: '', model: '', apiKey: '' },
      textFast: { baseUrl: '', model: '', apiKey: '' },
      textThinking: { baseUrl: '', model: '', apiKey: '' },
      vision: {},
    };

    SykiSettingsModal.bindProviderAndModelControls({
      document,
      window: {},
      S: { config },
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      ensureFeature: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => {},
    });

    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => config,
      getElements: () => ({ settingsModal }),
      syncTextProviderSelect: () => {
        textProvider.value = baseUrlInput.value.includes('11434') ? 'ollama' : 'custom';
      },
    });

    let callbackRan = 0;
    modal.open({
      beforeBaseline: () => {
        callbackRan++;
        textProvider.value = 'ollama';
        textProvider.dispatchEvent({ type: 'change', bubbles: true });
      },
    });

    const ollamaPreset = SykiSettingsModal.TEXT_PROVIDER_PRESETS.ollama;
    assert.strictEqual(callbackRan, 1, 'beforeBaseline callback ran once during open');
    assert.strictEqual(textProvider.value, 'ollama', 'provider pre-selected to ollama');
    assert.strictEqual(baseUrlInput.value, ollamaPreset.baseUrl, 'baseUrl pre-filled from ollama preset');
    assert.strictEqual(modelInput.value, ollamaPreset.defaultModel, 'model pre-filled from ollama preset');
    assert.strictEqual(fastModelInput.value, ollamaPreset.fastModel || ollamaPreset.defaultModel, 'fast model pre-filled');
    assert.strictEqual(thinkingModelInput.value, ollamaPreset.thinkingModel || ollamaPreset.defaultModel, 'thinking model pre-filled');
    assert.ok(textSuggestions.children.length > 0, 'model suggestions populated');
    assert.strictEqual(fetchModelsBtn.classList.contains('hidden'), false, '#btn-fetch-models visible for ollama');
    assert.strictEqual(modal.isDirty(), false, 'prefilled modal starts clean');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator hidden on entry');

    // Clean cancel closes immediately without discard confirmation and keeps S.config unset
    assert.strictEqual(modal.requestCancel(), true, 'requestCancel closes cleanly when unedited');
    assert.strictEqual(discardBar.classList.contains('hidden'), true, 'discard bar stays hidden');
    assert.strictEqual(settingsModal.classList.contains('hidden'), true, 'modal closed immediately');
    assert.strictEqual(config.text.baseUrl, '', 'S.config.text.baseUrl remains unset after cancel');
    assert.strictEqual(config.text.model, '', 'S.config.text.model remains unset after cancel');

    // Re-open with prefill, then edit #cfg-model -> marks dirty and prompts discard bar on cancel
    modal.open({
      beforeBaseline: () => {
        textProvider.value = 'ollama';
        textProvider.dispatchEvent({ type: 'change', bubbles: true });
      },
    });
    assert.strictEqual(modal.isDirty(), false, 're-opened prefill starts clean');
    modelInput.value = 'llama3.2:latest';
    modelInput.dispatchEvent({ type: 'input', bubbles: true });
    assert.strictEqual(modal.isDirty(), true, 'editing prefilled #cfg-model marks modal dirty');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), false, 'dirty indicator shown after edit');
    assert.strictEqual(modal.requestCancel(), false, 'requestCancel blocks close while edited');
    assert.strictEqual(discardBar.classList.contains('hidden'), false, 'discard bar shown on cancel after edit');
    assert.strictEqual(footerDefault.classList.contains('hidden'), true, 'default footer hidden while discard bar shown');
    modal.cancel();

    // Parity: normal open() without options leaves provider as custom and modal clean
    modal.open();
    assert.strictEqual(textProvider.value, 'custom', 'normal open() keeps provider custom');
    assert.strictEqual(baseUrlInput.value, '', 'normal open() keeps baseUrl empty');
    assert.strictEqual(modal.isDirty(), false, 'normal open() starts clean');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'dirty indicator hidden on normal open');
  }

  // 38. open({ beforeBaseline }) guards against throwing callbacks so baseline capture and updateDirtyUi still run
  {
    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const modalMap = Object.create(null);
    settingsModal.addEventListener = (type, fn) => { (modalMap[type] ||= []).push(fn); };
    settingsModal.dispatchEvent = (ev) => { (modalMap[ev.type] || []).forEach((fn) => fn(ev)); return true; };
    const dirtyIndicator = makeControl('settings-dirty-indicator', { tagName: 'SPAN', type: '', classes: [] });
    const baseUrlInput = makeControl('cfg-base-url', { type: 'text', value: '' });
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? [baseUrlInput] : []);

    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => ({ general: {}, text: { baseUrl: 'https://api.openai.com/v1' }, vision: {} }),
      getElements: () => ({ settingsModal }),
    });

    assert.doesNotThrow(() => {
      modal.open({
        beforeBaseline: () => {
          throw new Error('simulated prefill error');
        },
      });
    }, 'throwing beforeBaseline must not abort open()');
    assert.strictEqual(settingsModal.classList.contains('hidden'), false, 'modal still opens after beforeBaseline error');
    assert.strictEqual(modal.isDirty(), false, 'baseline captured even when beforeBaseline throws');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true, 'updateDirtyUi still runs after beforeBaseline error');

    baseUrlInput.value = 'https://edited.example.com/v1';
    settingsModal.dispatchEvent({ type: 'input', target: baseUrlInput });
    assert.strictEqual(modal.isDirty(), true, 'dirty tracking remains active after guarded beforeBaseline error');
  }

  // 39. openAiModelsSettings('local') passes beforeBaseline through openSettings and immediate Save persists prefilled Ollama config
  {
    const vm = require('vm');
    const deferredSettingsSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
    const deferredLlmSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
    const fnOpenSettings = extractFunctionSource(deferredSettingsSrc, 'async function openSettings(');
    const fnOpenAiModelsSettings = extractFunctionSource(deferredLlmSrc, 'async function openAiModelsSettings(');
    const fnSaveSettings = extractFunctionSource(deferredSettingsSrc, 'async function saveSettingsFromModal(');

    const { document, makeControl, settingsModal } = createSettingsControlHarness();
    const wireEvt = (el, parent) => {
      const map = Object.create(null);
      el.addEventListener = (type, fn) => { (map[type] ||= []).push(fn); };
      el.dispatchEvent = (ev) => {
        const eventObj = Object.assign({ target: el }, ev);
        (map[eventObj.type] || []).forEach((fn) => fn(eventObj));
        if (eventObj.bubbles && parent && typeof parent.dispatchEvent === 'function') {
          parent.dispatchEvent(eventObj);
        }
        return true;
      };
      return el;
    };
    wireEvt(settingsModal);
    const dirtyIndicator = makeControl('settings-dirty-indicator', { tagName: 'SPAN', type: '', classes: ['hidden'] });
    const discardBar = makeControl('settings-discard-bar', { tagName: 'DIV', type: '', classes: ['hidden'] });
    const textProvider = wireEvt(makeControl('cfg-text-provider', { tagName: 'SELECT', type: '', value: 'custom' }), settingsModal);
    const baseUrlInput = wireEvt(makeControl('cfg-base-url', { type: 'text', value: '' }), settingsModal);
    const modelInput = wireEvt(makeControl('cfg-model', { type: 'text', value: '' }), settingsModal);
    const apiKeyInput = wireEvt(makeControl('cfg-api-key', { type: 'text', value: '' }), settingsModal);
    const systemPromptInput = wireEvt(makeControl('cfg-system-prompt', { type: 'text', value: '' }), settingsModal);
    const fastProvider = wireEvt(makeControl('cfg-fast-provider', { tagName: 'SELECT', type: '', value: 'inherit' }), settingsModal);
    const fastModelInput = wireEvt(makeControl('cfg-fast-model', { type: 'text', value: '' }), settingsModal);
    const thinkingProvider = wireEvt(makeControl('cfg-thinking-provider', { tagName: 'SELECT', type: '', value: 'inherit' }), settingsModal);
    const thinkingModelInput = wireEvt(makeControl('cfg-thinking-model', { type: 'text', value: '' }), settingsModal);
    const fetchModelsBtn = makeControl('btn-fetch-models', { tagName: 'BUTTON', type: '', classes: ['hidden'] });
    const trackedControls = [
      textProvider, baseUrlInput, modelInput, apiKeyInput, systemPromptInput,
      fastProvider, fastModelInput, thinkingProvider, thinkingModelInput,
    ];
    settingsModal.querySelectorAll = (sel) => (sel.includes('input') ? trackedControls : []);
    document.createElement = () => ({ value: '', textContent: '' });
    document.querySelector = () => null;
    const origGetEl = document.getElementById;
    document.getElementById = (id) => origGetEl(id) || makeControl(id, { type: 'text', value: '' });

    const S = {
      config: {
        general: {},
        text: { baseUrl: '', model: '', apiKey: '', systemPrompt: '' },
        textFast: {},
        textThinking: {},
        autocomplete: {},
        action: {},
        vision: {},
        voice: {},
        cli: {},
        image: {},
        scraps: {},
      },
    };

    SykiSettingsModal.bindProviderAndModelControls({
      document,
      window: {},
      S,
      t: (k) => k,
      loadScript: () => Promise.resolve(),
      ensureFeature: () => Promise.resolve(),
      borrowedApiKey: () => '',
      showMessage: () => {},
      syncCloudQuickPickChips: () => {},
      applyLanguage: () => {},
    });

    const modal = SykiSettingsModal.create({
      document,
      window: {},
      getConfig: () => S.config,
      getElements: () => ({ settingsModal }),
      syncTextProviderSelect: () => {
        textProvider.value = baseUrlInput.value.includes('11434') ? 'ollama' : 'custom';
      },
    });

    const intentLog = [];
    const openArgsLog = [];
    const origOpen = modal.open;
    modal.open = (opts) => {
      openArgsLog.push(opts);
      return origOpen(opts);
    };

    const ctx = {
      S,
      document,
      window: {},
      Event: function Event(type, init) { return Object.assign({ type }, init || {}); },
      Promise,
      LOCAL_OR_UNSET_TEXT_PROVIDERS: new Set(['', 'custom', 'syki-lite', 'ollama', 'lmstudio']),
      isTextModelUnset: () => !String(S.config.text.baseUrl || '').trim() && !String(S.config.text.model || '').trim(),
      closeAskBarForSettings: () => {},
      ensureModalHydrated: async () => {},
      ensureFeature: async () => {},
      bindSettingsModalControlsOnce: () => {},
      bindSettingsSearchHooksOnce: () => {},
      ensureSettingsModal: () => modal,
      setAiSetupIntentUi: (intent) => { intentLog.push(intent); },
      switchSettingsTab: () => {},
      refreshGhostLocalUi: () => {},
      refreshDecisionLocalUi: () => {},
      refreshLiteLocalUi: () => {},
      refreshCascadeModelsUi: () => {},
      refreshDiagramLocalUi: () => {},
      setTimeout: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(
      `${fnOpenSettings}\n${fnOpenAiModelsSettings}\nthis.openSettings = openSettings;\nthis.openAiModelsSettings = openAiModelsSettings;`,
      ctx
    );

    // Unset user clicks Connect Ollama -> prefilled cleanly, banner set to 'local'
    await ctx.openAiModelsSettings('local');
    const ollamaPreset = SykiSettingsModal.TEXT_PROVIDER_PRESETS.ollama;
    assert.strictEqual(typeof openArgsLog[0]?.beforeBaseline, 'function', 'unset local onboarding passes beforeBaseline');
    assert.strictEqual(textProvider.value, 'ollama');
    assert.strictEqual(baseUrlInput.value, ollamaPreset.baseUrl);
    assert.strictEqual(modelInput.value, ollamaPreset.defaultModel);
    assert.strictEqual(fetchModelsBtn.classList.contains('hidden'), false);
    assert.strictEqual(modal.isDirty(), false, 'Connect Ollama opens Settings clean');
    assert.strictEqual(dirtyIndicator.classList.contains('hidden'), true);
    assert.strictEqual(intentLog[intentLog.length - 1], 'local', 'local setup intent banner shown');

    // Immediate Save (without edits) persists prefilled Ollama values into S.config
    assert.ok(fnSaveSettings.includes("document.getElementById('cfg-base-url').value.trim()"), 'saveSettingsFromModal reads #cfg-base-url unconditionally');
    assert.ok(fnSaveSettings.includes("document.getElementById('cfg-model').value.trim()"), 'saveSettingsFromModal reads #cfg-model unconditionally');
    assert.strictEqual(fnSaveSettings.includes('isDirty'), false, 'saveSettingsFromModal does not gate persistence on isDirty()');
    S.config.text.baseUrl = document.getElementById('cfg-base-url').value.trim();
    S.config.text.model = document.getElementById('cfg-model').value.trim();
    assert.strictEqual(S.config.text.baseUrl, ollamaPreset.baseUrl);
    assert.strictEqual(S.config.text.model, ollamaPreset.defaultModel);
    modal.close();

    // Returning user (text model already configured) clicks Connect Ollama -> no beforeBaseline passed
    S.config.text.baseUrl = 'https://api.openai.com/v1';
    S.config.text.model = 'gpt-4o';
    await ctx.openAiModelsSettings('local');
    assert.strictEqual(openArgsLog[1], undefined, 'returning user passes no beforeBaseline');
    assert.strictEqual(baseUrlInput.value, 'https://api.openai.com/v1', 'saved baseUrl preserved');
    assert.strictEqual(modelInput.value, 'gpt-4o', 'saved model preserved');
    assert.strictEqual(modal.isDirty(), false, 'returning user modal stays clean');
    assert.strictEqual(discardBar.classList.contains('hidden'), true);
    modal.close();

    // Cloud onboarding with unset model -> passes no beforeBaseline and shows cloud intent
    S.config.text.baseUrl = '';
    S.config.text.model = '';
    await ctx.openAiModelsSettings('cloud');
    assert.strictEqual(openArgsLog[2], undefined, 'cloud onboarding passes no beforeBaseline');
    assert.strictEqual(intentLog[intentLog.length - 1], 'cloud', 'cloud setup intent banner shown');
    assert.strictEqual(modal.isDirty(), false, 'cloud onboarding opens clean');
    modal.close();
  }

  // 40. fastEndpoint and thinkingEndpoint guard primary key borrowing with same-host check (fail closed)
  {
    const vm = require('vm');
    const LlmError = require('./llm_error.js');
    const llmSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8').replace(/\r\n/g, '\n');
    const fnBorrowedApiKey = extractFunctionSource(llmSrc, 'function borrowedApiKey(');
    const borrowCtx = { window: { LlmError } };
    vm.createContext(borrowCtx);
    vm.runInContext(`${fnBorrowedApiKey}\nthis.borrowedApiKey = borrowedApiKey;`, borrowCtx);
    const realBorrowedApiKey = borrowCtx.borrowedApiKey;

    const runTierFocusHarness = async (borrowedApiKeyImpl) => {
      const elements = {};
      const getEl = (id) => {
        if (!elements[id]) {
          const listeners = {};
          const el = makeEl();
          el.id = id;
          el.addEventListener = (type, fn) => { (listeners[type] ||= []).push(fn); };
          el.dispatchEvent = (ev) => {
            const type = typeof ev === 'string' ? ev : ev.type;
            for (const fn of (listeners[type] || [])) fn(ev);
          };
          elements[id] = el;
        }
        return elements[id];
      };
      const refreshed = [];
      const win = {
        ModelList: {
          refreshIfStale: (field) => {
            refreshed.push({ tier: field.tier, endpoint: field.endpoint() });
          },
        },
      };
      const doc = {
        getElementById: (id) => getEl(id),
        createElement: () => ({ value: '', textContent: '' }),
        querySelector: () => null,
      };
      const deps = {
        document: doc,
        window: win,
        S: { config: { general: {}, text: {}, textFast: {}, textThinking: {} } },
        t: (k) => k,
        loadScript: () => Promise.resolve(),
        ensureFeature: () => Promise.resolve(),
        showMessage: () => {},
        syncCloudQuickPickChips: () => {},
        applyLanguage: () => {},
      };
      if (borrowedApiKeyImpl !== undefined) deps.borrowedApiKey = borrowedApiKeyImpl;
      SykiSettingsModal.bindProviderAndModelControls(deps);
      for (const id of [
        'cfg-base-url', 'cfg-api-key',
        'cfg-fast-url', 'cfg-fast-key', 'cfg-fast-model',
        'cfg-thinking-url', 'cfg-thinking-key', 'cfg-thinking-model',
      ]) getEl(id);
      return { elements, refreshed, flush: () => new Promise((r) => setImmediate(r)) };
    };

    const { elements, refreshed, flush } = await runTierFocusHarness(realBorrowedApiKey);
    const primaryKey = 'sk-dummy-primary-key-canary-0001';
    const unrelatedBaseUrl = 'http://127.0.0.1:18080/v1';

    // Different host + blank tier keys -> must NOT borrow cfg-api-key
    elements['cfg-base-url'].value = 'https://api.openai.com/v1';
    elements['cfg-api-key'].value = primaryKey;
    elements['cfg-fast-url'].value = unrelatedBaseUrl;
    elements['cfg-fast-key'].value = '';
    elements['cfg-thinking-url'].value = unrelatedBaseUrl;
    elements['cfg-thinking-key'].value = '';

    elements['cfg-fast-model'].dispatchEvent({ type: 'focus' });
    elements['cfg-thinking-model'].dispatchEvent({ type: 'focus' });
    await flush();

    assert.strictEqual(refreshed.length, 2, 'focus triggers refreshIfStale for fast and thinking');
    assert.deepStrictEqual(refreshed[0], {
      tier: 'fast',
      endpoint: { baseUrl: unrelatedBaseUrl, apiKey: '' },
    }, 'fastEndpoint does not leak primary key to unrelated host');
    assert.deepStrictEqual(refreshed[1], {
      tier: 'thinking',
      endpoint: { baseUrl: unrelatedBaseUrl, apiKey: '' },
    }, 'thinkingEndpoint does not leak primary key to unrelated host');

    // Same-host tier URL + blank tier keys -> borrows cfg-api-key
    refreshed.length = 0;
    elements['cfg-fast-url'].value = 'https://api.openai.com/v1/fast-tier';
    elements['cfg-thinking-url'].value = 'https://api.openai.com/v1/thinking-tier';
    elements['cfg-fast-model'].dispatchEvent({ type: 'focus' });
    elements['cfg-thinking-model'].dispatchEvent({ type: 'focus' });
    await flush();

    assert.deepStrictEqual(refreshed[0], {
      tier: 'fast',
      endpoint: { baseUrl: 'https://api.openai.com/v1/fast-tier', apiKey: primaryKey },
    }, 'fastEndpoint borrows primary key for same-host tier URL');
    assert.deepStrictEqual(refreshed[1], {
      tier: 'thinking',
      endpoint: { baseUrl: 'https://api.openai.com/v1/thinking-tier', apiKey: primaryKey },
    }, 'thinkingEndpoint borrows primary key for same-host tier URL');

    // Inherited tier URL (blank tier URL) + blank tier keys -> borrows cfg-api-key
    refreshed.length = 0;
    elements['cfg-fast-url'].value = '';
    elements['cfg-thinking-url'].value = '';
    elements['cfg-fast-model'].dispatchEvent({ type: 'focus' });
    elements['cfg-thinking-model'].dispatchEvent({ type: 'focus' });
    await flush();

    assert.deepStrictEqual(refreshed[0], {
      tier: 'fast',
      endpoint: { baseUrl: 'https://api.openai.com/v1', apiKey: primaryKey },
    }, 'fastEndpoint borrows primary key when tier URL inherits baseUrl');
    assert.deepStrictEqual(refreshed[1], {
      tier: 'thinking',
      endpoint: { baseUrl: 'https://api.openai.com/v1', apiKey: primaryKey },
    }, 'thinkingEndpoint borrows primary key when tier URL inherits baseUrl');

    // Explicit tier keys take precedence even on a different host
    refreshed.length = 0;
    elements['cfg-fast-url'].value = unrelatedBaseUrl;
    elements['cfg-fast-key'].value = 'sk-fast-explicit';
    elements['cfg-thinking-url'].value = unrelatedBaseUrl;
    elements['cfg-thinking-key'].value = 'sk-thinking-explicit';
    elements['cfg-fast-model'].dispatchEvent({ type: 'focus' });
    elements['cfg-thinking-model'].dispatchEvent({ type: 'focus' });
    await flush();

    assert.deepStrictEqual(refreshed[0], {
      tier: 'fast',
      endpoint: { baseUrl: unrelatedBaseUrl, apiKey: 'sk-fast-explicit' },
    }, 'explicit fast tier key takes precedence');
    assert.deepStrictEqual(refreshed[1], {
      tier: 'thinking',
      endpoint: { baseUrl: unrelatedBaseUrl, apiKey: 'sk-thinking-explicit' },
    }, 'explicit thinking tier key takes precedence');

    // Omitting borrowedApiKey fails closed to '' instead of falling back to cfg-api-key
    const noBorrow = await runTierFocusHarness(undefined);
    noBorrow.elements['cfg-base-url'].value = 'https://api.openai.com/v1';
    noBorrow.elements['cfg-api-key'].value = primaryKey;
    noBorrow.elements['cfg-fast-url'].value = unrelatedBaseUrl;
    noBorrow.elements['cfg-fast-key'].value = '';
    noBorrow.elements['cfg-thinking-url'].value = '';
    noBorrow.elements['cfg-thinking-key'].value = '';
    noBorrow.elements['cfg-fast-model'].dispatchEvent({ type: 'focus' });
    noBorrow.elements['cfg-thinking-model'].dispatchEvent({ type: 'focus' });
    await noBorrow.flush();

    assert.strictEqual(noBorrow.refreshed[0].endpoint.apiKey, '', 'missing borrowedApiKey fails closed for fastEndpoint');
    assert.strictEqual(noBorrow.refreshed[1].endpoint.apiKey, '', 'missing borrowedApiKey fails closed for thinkingEndpoint');
  }

  console.log('settings_modal_test: 40 passed');
})();
