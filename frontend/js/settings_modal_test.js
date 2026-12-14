const assert = require('assert');
const fs = require('fs');
const path = require('path');
const SykiSettingsModal = require('./settings_modal.js');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...c) => c.forEach((k) => set.add(k)),
    remove: (...c) => c.forEach((k) => set.delete(k)),
    toggle: (k, force) => {
      if (force === undefined) {
        if (set.has(k)) { set.delete(k); return false; }
        set.add(k); return true;
      }
      if (force) set.add(k); else set.delete(k);
      return !!force;
    },
    contains: (k) => set.has(k),
  };
}

function makeEl(initialClasses = []) {
  return {
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    dataset: {},
    focused: false,
    classList: makeClassList(initialClasses),
    addEventListener: () => {},
    focus() { this.focused = true; },
    querySelector: () => null,
    contains: () => false,
    closest: () => null,
  };
}

// 1. Tab switching normalizes legacy names, clears recording action, and defers per-tab IPC init
{
  let recording = 'save';
  const els = {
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
    const docEls = { 'settings-modal': makeEl(['hidden']) };
    const getOrCreateEl = (id) => {
      if (!docEls[id]) docEls[id] = makeEl();
      return docEls[id];
    };
    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => getOrCreateEl(id),
        activeElement: null,
      },
      window: {},
      getConfig: () => ({
        general: {},
        text: { model: 'gemini-4-argon', baseUrl: '' },
        vision: { model: 'qwen3-vl:latest', baseUrl: '' },
      }),
      getElements: () => ({ settingsModal: getOrCreateEl('settings-modal') }),
    });
    modal.open();
    assert.strictEqual(docEls['cfg-base-url'].value, 'https://generativelanguage.googleapis.com');
    assert.strictEqual(docEls['cfg-vision-base-url'].value, 'http://localhost:11434');
  }

  // 6. open() restores textFast and textThinking provider/model/url
  {
    const docEls = { 'settings-modal': makeEl(['hidden']) };
    const getOrCreateEl = (id) => {
      if (!docEls[id]) docEls[id] = makeEl();
      return docEls[id];
    };
    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => getOrCreateEl(id),
        activeElement: null,
      },
      window: {},
      getConfig: () => ({
        general: {},
        text: { model: 'gemini-4-argon', baseUrl: 'https://generativelanguage.googleapis.com' },
        textFast: { baseUrl: 'syki-lite://local', model: 'syki-lite-v5', apiKey: '', maxOutputChars: 300 },
        textThinking: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', apiKey: 'sk-test', maxOutputChars: 0 },
        vision: { model: 'qwen3-vl:latest', baseUrl: '' },
      }),
      getElements: () => ({ settingsModal: getOrCreateEl('settings-modal') }),
    });
    modal.open();
    assert.strictEqual(docEls['cfg-fast-provider'].value, 'syki-lite');
    assert.strictEqual(docEls['cfg-fast-model'].value, 'syki-lite-v5');
    assert.strictEqual(docEls['cfg-fast-url'].value, 'syki-lite://local');
    assert.strictEqual(docEls['cfg-thinking-provider'].value, 'deepseek');
    assert.strictEqual(docEls['cfg-thinking-model'].value, 'deepseek-reasoner');
    assert.strictEqual(docEls['cfg-thinking-key'].value, 'sk-test');
  }

  // 7. open() captures invoking trigger and close() restores focus to it when visible
  {
    const docEls = { 'settings-modal': makeEl(['hidden']) };
    const getOrCreateEl = (id) => {
      if (!docEls[id]) docEls[id] = makeEl();
      return docEls[id];
    };
    const triggerBtn = makeEl();
    triggerBtn.isConnected = true;
    triggerBtn.getBoundingClientRect = () => ({ width: 28, height: 28 });
    const editor = makeEl();
    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => getOrCreateEl(id),
        activeElement: triggerBtn,
        body: makeEl(),
      },
      window: {},
      getConfig: () => ({ general: {}, text: {}, vision: {} }),
      getElements: () => ({ settingsModal: getOrCreateEl('settings-modal') }),
      getActiveEditor: () => editor,
    });
    modal.open();
    modal.close();
    assert.strictEqual(triggerBtn.focused, true, 'close() restores focus to invoking trigger');
    assert.strictEqual(editor.focused, false, 'close() does not steal focus to editor when trigger is restorable');
  }

  // 8. Deferred per-tab IPC init: AI only refreshes PII filter; SpeechSettings waits for media; SemanticSettings waits for tools
  {
    const events = [];
    const els = {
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
    const modal = SykiSettingsModal.create({
      document: { getElementById: () => null, activeElement: null },
      window: {
        SpeechSettings: {
          init: () => events.push('speech:init'),
          load: () => events.push('speech:load'),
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
    const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
    assert.ok(!appSrc.includes('legacyScrapSettings'), 'legacyScrapSettings shim is removed from app.js');
    assert.ok(!appSrc.includes('config.scrap_dir ='), 'Settings save does not dual-write config.scrap_dir');
    assert.ok(!appSrc.includes('|| config.scrap_dir'), 'openSettings does not fall back to config.scrap_dir');

    const start = appSrc.indexOf('async function savePersistentConfig()');
    assert.ok(start > 0, 'savePersistentConfig found in app.js');
    const fnSrc = appSrc.slice(start, appSrc.indexOf('\n  }\n', start) + 4);
    const runSave = new Function(
      'config', 'localStorage', 'window', 'backendConfigLoadFailed', 'showMessage', 't',
      `${fnSrc}\nreturn savePersistentConfig();`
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

  console.log('settings_modal_test: 10 passed');
})();
