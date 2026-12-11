const assert = require('assert');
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
    paneText: makeEl(),
    paneImage: makeEl(),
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

  // 9. Settings tabs & AI tier tabs keep roving tabindex, aria-selected, aria-controls, and arrow-key navigation in sync
  {
    const TabStrip = require('./tab_strip.js');
    function makeAriaEl(id, initialClasses = [], dataset = {}) {
      const el = makeEl(initialClasses);
      const attrs = {};
      const listeners = {};
      el.id = id;
      el.dataset = dataset;
      el.parentElement = null;
      el.getAttribute = (k) => (k in attrs ? attrs[k] : null);
      el.setAttribute = (k, v) => { attrs[k] = String(v); };
      el.addEventListener = (ev, fn) => { listeners[ev] = listeners[ev] || []; listeners[ev].push(fn); };
      el.dispatch = (ev, payload) => (listeners[ev] || []).forEach((fn) => fn(payload));
      return el;
    }

    const settingsModal = makeAriaEl('settings-modal', ['hidden']);
    const settingsTablist = makeAriaEl('settings-tabs', ['settings-tabs']);
    const tabBtnGeneral = makeAriaEl('tab-btn-general', ['settings-tab-btn', 'active']);
    const tabBtnModel = makeAriaEl('tab-btn-model', ['settings-tab-btn']);
    const tabBtnMedia = makeAriaEl('tab-btn-media', ['settings-tab-btn']);
    const tabBtnTools = makeAriaEl('tab-btn-tools', ['settings-tab-btn']);
    const tabBtnShortcuts = makeAriaEl('tab-btn-shortcuts', ['settings-tab-btn']);
    [tabBtnGeneral, tabBtnModel, tabBtnMedia, tabBtnTools, tabBtnShortcuts].forEach((b) => {
      b.parentElement = settingsTablist;
    });
    const paneGeneral = makeAriaEl('pane-general', ['settings-pane']);
    const paneModel = makeAriaEl('pane-model', ['settings-pane', 'hidden']);
    const paneMedia = makeAriaEl('pane-media', ['settings-pane', 'hidden']);
    const paneTools = makeAriaEl('pane-tools', ['settings-pane', 'hidden']);
    const paneShortcuts = makeAriaEl('pane-shortcuts', ['settings-pane', 'hidden']);

    settingsModal.querySelector = (sel) => {
      if (sel === '.settings-tabs') return settingsTablist;
      if (sel === '.modal-body') return makeAriaEl('modal-body');
      return null;
    };

    const tierSelect = makeAriaEl('cfg-text-tier-select');
    const tierTabs = makeAriaEl('ai-tier-tabs');
    const tierStd = makeAriaEl('ai-tier-tab-standard', ['ai-tier-tab', 'active'], { tier: 'standard' });
    const tierFast = makeAriaEl('ai-tier-tab-fast', ['ai-tier-tab'], { tier: 'fast' });
    const tierThink = makeAriaEl('ai-tier-tab-thinking', ['ai-tier-tab'], { tier: 'thinking' });
    [tierStd, tierFast, tierThink].forEach((b) => { b.parentElement = tierTabs; });
    tierTabs.querySelectorAll = (sel) => (sel === '.ai-tier-tab' ? [tierStd, tierFast, tierThink] : []);
    const tierPanelStd = makeAriaEl('text-tier-panel-standard');
    const tierPanelFast = makeAriaEl('text-tier-panel-fast', ['hidden']);
    const tierPanelThink = makeAriaEl('text-tier-panel-thinking', ['hidden']);

    const byId = {
      'settings-modal': settingsModal,
      'cfg-text-tier-select': tierSelect,
      'ai-tier-tabs': tierTabs,
      'text-tier-panel-standard': tierPanelStd,
      'text-tier-panel-fast': tierPanelFast,
      'text-tier-panel-thinking': tierPanelThink,
    };

    const modal = SykiSettingsModal.create({
      document: {
        getElementById: (id) => byId[id] || makeAriaEl(id),
        activeElement: null,
        body: makeAriaEl('body'),
      },
      window: { TabStrip },
      getConfig: () => ({ general: {}, text: {}, vision: {} }),
      getElements: () => ({
        settingsModal,
        tabBtnGeneral,
        tabBtnModel,
        tabBtnMedia,
        tabBtnTools,
        tabBtnShortcuts,
        paneGeneral,
        paneModel,
        paneMedia,
        paneTools,
        paneShortcuts,
      }),
    });

    modal.open();
    assert.strictEqual(settingsTablist.getAttribute('role'), 'tablist');
    assert.strictEqual(tabBtnGeneral.getAttribute('aria-selected'), 'true');
    assert.strictEqual(tabBtnGeneral.getAttribute('tabindex'), '0');
    assert.strictEqual(tabBtnGeneral.getAttribute('aria-controls'), 'pane-general');
    assert.strictEqual(tabBtnModel.getAttribute('aria-selected'), 'false');
    assert.strictEqual(tabBtnModel.getAttribute('tabindex'), '-1');
    assert.strictEqual(paneGeneral.getAttribute('role'), 'tabpanel');
    assert.strictEqual(paneGeneral.getAttribute('aria-labelledby'), 'tab-btn-general');

    // ArrowRight on General switches to Model and focuses it
    settingsTablist.dispatch('keydown', { key: 'ArrowRight', target: tabBtnGeneral, preventDefault: () => {} });
    assert.strictEqual(tabBtnModel.focused, true);
    assert.strictEqual(tabBtnModel.getAttribute('aria-selected'), 'true');
    assert.strictEqual(tabBtnModel.getAttribute('tabindex'), '0');
    assert.strictEqual(tabBtnGeneral.getAttribute('tabindex'), '-1');
    assert.strictEqual(paneModel.classList.contains('hidden'), false);
    assert.strictEqual(paneGeneral.classList.contains('hidden'), true);

    // End jumps to Shortcuts
    settingsTablist.dispatch('keydown', { key: 'End', target: tabBtnModel, preventDefault: () => {} });
    assert.strictEqual(tabBtnShortcuts.focused, true);
    assert.strictEqual(tabBtnShortcuts.getAttribute('aria-selected'), 'true');
    assert.strictEqual(tabBtnShortcuts.getAttribute('tabindex'), '0');
    assert.strictEqual(paneShortcuts.classList.contains('hidden'), false);

    // AI tier tabs: initial state + ArrowRight -> Fast + End -> Thinking
    assert.strictEqual(tierTabs.getAttribute('role'), 'tablist');
    assert.strictEqual(tierStd.getAttribute('aria-selected'), 'true');
    assert.strictEqual(tierStd.getAttribute('tabindex'), '0');
    assert.strictEqual(tierStd.getAttribute('aria-controls'), 'text-tier-panel-standard');
    assert.strictEqual(tierFast.getAttribute('tabindex'), '-1');
    assert.strictEqual(tierPanelStd.getAttribute('role'), 'tabpanel');
    assert.strictEqual(tierPanelStd.getAttribute('aria-labelledby'), 'ai-tier-tab-standard');

    tierTabs.dispatch('keydown', { key: 'ArrowRight', target: tierStd, preventDefault: () => {} });
    assert.strictEqual(tierSelect.value, 'fast');
    assert.strictEqual(tierFast.focused, true);
    assert.strictEqual(tierFast.getAttribute('aria-selected'), 'true');
    assert.strictEqual(tierFast.getAttribute('tabindex'), '0');
    assert.strictEqual(tierStd.getAttribute('tabindex'), '-1');
    assert.strictEqual(tierPanelFast.classList.contains('hidden'), false);
    assert.strictEqual(tierPanelStd.classList.contains('hidden'), true);

    tierTabs.dispatch('keydown', { key: 'End', target: tierFast, preventDefault: () => {} });
    assert.strictEqual(tierSelect.value, 'thinking');
    assert.strictEqual(tierThink.focused, true);
    assert.strictEqual(tierThink.getAttribute('aria-selected'), 'true');
    assert.strictEqual(tierPanelThink.classList.contains('hidden'), false);
  }

  console.log('settings_modal_test: 9 passed');
})();
