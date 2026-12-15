'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const i18nSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'i18n.js'), 'utf8');
const settingsHtml = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'partials', 'settings-modal.html'), 'utf8');
const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'index.html'), 'utf8');
const proxySrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'backend_proxy.js'), 'utf8');

const I18N = vm.runInNewContext(`${i18nSrc}\n;I18N;`, {});
const { createSykiCoreApi } = require('./syki_api_core.js');

function extractFunction(src, headerRe) {
  const m = headerRe.exec(src);
  assert.ok(m, `Could not find function matching ${headerRe}`);
  const openIdx = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`Unclosed function for ${headerRe}`);
}

function makeTranslator(lang) {
  return (key, vars) => {
    let s = (I18N[lang] && I18N[lang][key]) || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        s = s.split(`{${k}}`).join(String(v));
      }
    }
    return s;
  };
}

// 1. No window.confirm remains in plugin policyCheck in app.js
{
  const policyIdx = appSrc.indexOf('deps.pluginManager = {');
  assert.ok(policyIdx !== -1, 'deps.pluginManager must exist in app.js');
  const policyBlock = appSrc.slice(policyIdx, policyIdx + 2500);
  assert.ok(!policyBlock.includes('window.confirm'), 'policyCheck must never call window.confirm');
  assert.ok(policyBlock.includes("status: 'pending_approval'"), 'policyCheck must return pending_approval on ask');
}

// 2. Settings modal keeps 5 tabs and includes unified Plugins section inside #pane-tools
{
  const tabMatches = settingsHtml.match(/class="settings-tab-btn/g) || [];
  assert.equal(tabMatches.length, 5, 'settings modal must preserve the 5-tab layout');
  const toolsIdx = settingsHtml.indexOf('id="pane-tools"');
  const shortcutsIdx = settingsHtml.indexOf('id="pane-shortcuts"');
  const pluginsIdx = settingsHtml.indexOf('id="plugins-section"');
  assert.ok(toolsIdx !== -1 && shortcutsIdx !== -1 && pluginsIdx !== -1);
  assert.ok(pluginsIdx > toolsIdx && pluginsIdx < shortcutsIdx, '#plugins-section must be inside #pane-tools');
  assert.ok(indexHtml.includes('id="stat-plugin-pill"'), 'index.html must include #stat-plugin-pill');
  assert.ok(proxySrc.includes("'revokePlugin'"), 'backend_proxy.js must expose revokePlugin');
}

// 3. Plain-language permission descriptions in both EN and JA for all ALLOWED_EXACT_PERMISSIONS + shell:
{
  const permMapMatch = /const PLUGIN_PERM_I18N_KEYS = \{[\s\S]*?\};/.exec(appSrc);
  assert.ok(permMapMatch, 'PLUGIN_PERM_I18N_KEYS must exist in app.js');
  const formatFnSrc = extractFunction(appSrc, /function\s+formatPluginPermission\s*\(/);
  const exactPerms = ['llm', 'decision', 'voice', 'meeting', 'vision', 'image', 'semantic', 'pty'];

  for (const lang of ['en', 'ja']) {
    const ctx = { t: makeTranslator(lang) };
    vm.runInNewContext(`${permMapMatch[0]}\n${formatFnSrc}`, ctx);
    for (const perm of exactPerms) {
      const text = ctx.formatPluginPermission(perm);
      assert.ok(text && text !== perm && !text.startsWith('pluginPerm'), `${lang}: ${perm} must map to plain language`);
    }
    const shellText = ctx.formatPluginPermission('shell:git');
    assert.ok(shellText.includes('git') && !shellText.startsWith('pluginPerm'), `${lang}: shell:git must map cleanly`);
    const noneText = ctx.formatPluginPermission('');
    assert.ok(noneText && !noneText.startsWith('pluginPerm'), `${lang}: empty permission must map cleanly`);
  }
}

// 4. Status pill visibility & dismissal logic
{
  const updatePillSrc = extractFunction(appSrc, /function\s+updatePluginStatusPill\s*\(/);
  for (const lang of ['en', 'ja']) {
    const pillClasses = new Set(['plugin-status-pill', 'hidden']);
    const pillEl = {
      classList: {
        add: (c) => pillClasses.add(c),
        remove: (c) => pillClasses.delete(c),
        contains: (c) => pillClasses.has(c),
      },
    };
    const textEl = { textContent: '' };
    const dismissed = new Set();
    const ctx = {
      t: makeTranslator(lang),
      dismissedPluginNotices: dismissed,
      bindPluginStatusPillOnce: () => {},
      getCachedPluginStatuses: () => [],
      document: {
        getElementById: (id) => {
          if (id === 'stat-plugin-pill') return pillEl;
          if (id === 'stat-plugin-pill-text') return textEl;
          return null;
        },
      },
    };
    vm.runInNewContext(updatePillSrc, ctx);

    ctx.updatePluginStatusPill([{ id: 'a', status: 'active' }]);
    assert.equal(pillEl.classList.contains('hidden'), true, 'hidden when only active plugins');

    ctx.updatePluginStatusPill([{ id: 'rag', status: 'pending_approval' }]);
    assert.equal(pillEl.classList.contains('hidden'), false, 'shown when pending_approval');
    assert.equal(textEl.textContent, I18N[lang].pluginPillOne);

    ctx.updatePluginStatusPill([
      { id: 'rag', status: 'pending_approval' },
      { id: 'digest', status: 'isolated' },
    ]);
    assert.equal(pillEl.classList.contains('hidden'), false, 'shown for pending + isolated');
    assert.equal(textEl.textContent, I18N[lang].pluginPillMany.replace('{count}', '2'));

    dismissed.add('rag');
    dismissed.add('digest');
    ctx.updatePluginStatusPill([
      { id: 'rag', status: 'pending_approval' },
      { id: 'digest', status: 'isolated' },
    ]);
    assert.equal(pillEl.classList.contains('hidden'), true, 'hidden after dismissal');
  }
}

// 5. Translate Bar inline settings schema normalization + immediate persistence & settings:change emission
{
  const normSrc = extractFunction(appSrc, /function\s+normalizePluginSettingFields\s*\(/);
  const ctx = {};
  vm.runInNewContext(normSrc, ctx);

  const translateSchema = [
    {
      key: 'targetLang',
      label: '翻訳先言語',
      type: 'select',
      defaultValue: 'en',
      options: [
        { value: 'en', label: 'English (EN)' },
        { value: 'ja', label: '日本語 (JA)' },
      ],
    },
    {
      key: 'tone',
      label: '文体',
      type: 'select',
      defaultValue: 'natural',
      options: [
        { value: 'natural', label: '自然 (Natural)' },
        { value: 'formal', label: '丁寧 (Formal)' },
      ],
    },
  ];

  const store = new Map();
  const events = [];
  const api = createSykiCoreApi({
    storage: {
      get: (k) => store.get(k),
      set: (k, v) => store.set(k, v),
    },
  });
  api.sys.on('settings:change', (ev) => events.push(ev));
  api.ui.registerSettings('translate-bar', translateSchema);

  const regList = api.ui.listRegisteredSettings();
  assert.equal(regList.length, 1);
  const fields = ctx.normalizePluginSettingFields(regList[0].schema, regList[0].values);
  assert.equal(fields.length, 2);
  assert.equal(fields[0].key, 'targetLang');
  assert.equal(fields[0].value, 'en');
  assert.equal(fields[1].key, 'tone');
  assert.equal(fields[1].value, 'natural');

  api.ui.updateRegisteredSetting('translate-bar', 'targetLang', 'ja');
  api.ui.updateRegisteredSetting('translate-bar', 'tone', 'formal');
  assert.equal(events.length, 2);
  assert.equal(events[0].key, 'targetLang');
  assert.equal(events[0].value, 'ja');
  assert.equal(events[1].key, 'tone');
  assert.equal(events[1].value, 'formal');
  assert.equal(store.get('syki:plugin:translate-bar:targetLang'), 'ja');
  assert.equal(store.get('syki:plugin:translate-bar:tone'), 'formal');
}

// 6. Immediate-apply badge on #plugins-section & localized plugins/<id>/plugin.js empty-state guidance
{
  const pluginsSectionIdx = settingsHtml.indexOf('id="plugins-section"');
  const pluginsHubIdx = settingsHtml.indexOf('id="plugins-hub"');
  assert.ok(pluginsSectionIdx !== -1 && pluginsHubIdx !== -1 && pluginsSectionIdx < pluginsHubIdx);
  const pluginsHeaderHtml = settingsHtml.slice(pluginsSectionIdx, pluginsHubIdx);
  assert.ok(
    pluginsHeaderHtml.includes('class="settings-immediate-note"') &&
      pluginsHeaderHtml.includes('data-i18n="settingsAppliesImmediately"'),
    '#plugins-section must include .settings-immediate-note with data-i18n="settingsAppliesImmediately"'
  );
  assert.ok(
    settingsHtml.includes('id="plugins-hub-error"'),
    '#plugins-hub must include #plugins-hub-error'
  );
  assert.ok(
    settingsHtml.includes('plugins/&lt;id&gt;/plugin.js'),
    '#plugins-empty-state default markup must mention plugins/<id>/plugin.js'
  );
  for (const lang of ['en', 'ja']) {
    assert.ok(
      I18N[lang].pluginsEmptyState.includes('plugins/<id>/plugin.js'),
      `${lang}: pluginsEmptyState must reference plugins/<id>/plugin.js`
    );
    assert.ok(
      I18N[lang].settingsAppliesImmediately && I18N[lang].settingsAppliesImmediately.trim().length > 0,
      `${lang}: settingsAppliesImmediately must be non-empty`
    );
  }
}

// Minimal DOM helper for refreshPluginsHub() tests
function makeMockElement(tagName) {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    children: [],
    dataset: {},
    disabled: false,
    checked: false,
    selected: false,
    value: '',
    type: '',
    textContent: '',
    get innerHTML() {
      return '';
    },
    set innerHTML(v) {
      if (v === '') el.children.length = 0;
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(v) {
      classes.clear();
      String(v || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((c) => classes.add(c));
    },
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
    },
    getAttribute(k) {
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    removeAttribute(k) {
      attrs.delete(String(k));
    },
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    addEventListener(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    async trigger(evt) {
      const list = listeners.get(evt) || [];
      for (const fn of list) {
        await fn({ target: el });
      }
    },
    findAll(pred) {
      const out = [];
      const walk = (node) => {
        if (pred(node)) out.push(node);
        for (const ch of node.children || []) walk(ch);
      };
      walk(el);
      return out;
    },
    findOne(pred) {
      return el.findAll(pred)[0] || null;
    },
  };
  return el;
}

function buildPluginsHubHarness(lang, overrides) {
  const opts = overrides || {};
  const listEl = makeMockElement('div');
  const emptyEl = makeMockElement('div');
  const errorEl = makeMockElement('div');
  errorEl.className = 'plugins-hub-error hidden';
  const countEl = makeMockElement('span');
  const pillEl = makeMockElement('button');
  pillEl.className = 'plugin-status-pill hidden';
  const pillTextEl = makeMockElement('span');

  const elementsById = {
    'plugins-list': listEl,
    'plugins-empty-state': emptyEl,
    'plugins-hub-error': errorEl,
    'plugins-count-badge': countEl,
    'stat-plugin-pill': pillEl,
    'stat-plugin-pill-text': pillTextEl,
  };

  const dismissed = new Set();
  const statuses = opts.statuses || [];
  const registeredSettings = opts.registeredSettings || [];

  const permMapMatch = /const PLUGIN_PERM_I18N_KEYS = \{[\s\S]*?\};/.exec(appSrc);
  const formatPermSrc = extractFunction(appSrc, /function\s+formatPluginPermission\s*\(/);
  const badgeMetaSrc = extractFunction(appSrc, /function\s+pluginStatusBadgeMeta\s*\(/);
  const normSrc = extractFunction(appSrc, /function\s+normalizePluginSettingFields\s*\(/);
  const updatePillSrc = extractFunction(appSrc, /function\s+updatePluginStatusPill\s*\(/);
  const formatErrSrc = extractFunction(appSrc, /function\s+formatPluginErrorDetail\s*\(/);
  const setFeedbackSrc = extractFunction(appSrc, /function\s+setPluginCardFeedback\s*\(/);
  const refreshHubSrc = extractFunction(appSrc, /async\s+function\s+refreshPluginsHub\s*\(/);

  const platform = {
    pluginManager: {
      getStatus: () => statuses,
      reload: opts.reload || (async () => ({})),
    },
    syki: {
      ui: {
        listRegisteredSettings: () => registeredSettings,
        updateRegisteredSetting: opts.updateRegisteredSetting || (() => {}),
      },
    },
  };

  const ctx = {
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Date,
    Error,
    window: { __sykiPreload: { ext: { safeMode: false, plugins: [{ id: 'placeholder' }] } } },
    document: {
      getElementById: (id) => elementsById[id] || null,
      createElement: (tag) => makeMockElement(tag),
    },
    t: makeTranslator(lang),
    dismissedPluginNotices: dismissed,
    bindPluginStatusPillOnce: () => {},
    getCachedPluginStatuses: () => statuses,
    pluginPlatformState: { platform },
    ensurePluginPlatform: opts.ensurePluginPlatform || (async () => ({ platform })),
    approveAndReloadPlugin: opts.approveAndReloadPlugin || (async () => ({})),
    revokeAndUnloadPlugin: opts.revokeAndUnloadPlugin || (async () => ({})),
    resetAndReloadPlugin: opts.resetAndReloadPlugin || (async () => ({})),
    setPluginDevModeFlag: opts.setPluginDevModeFlag || (async () => true),
  };

  vm.runInNewContext(
    [
      permMapMatch[0],
      formatPermSrc,
      badgeMetaSrc,
      normSrc,
      updatePillSrc,
      formatErrSrc,
      setFeedbackSrc,
      refreshHubSrc,
    ].join('\n'),
    ctx
  );

  return { ctx, listEl, emptyEl, errorEl, countEl, pillEl, dismissed };
}

(async () => {
  // 7. Dismiss feedback, inline action errors, and hub load error in EN and JA
  for (const lang of ['en', 'ja']) {
    // 7a. Dismiss + Allow failure + Dev mode false/reject + Revoke failure + Reset failure + Reload failure
    let devModeBehavior = 'false';
    const harness = buildPluginsHubHarness(lang, {
      statuses: [
        {
          id: 'translate-bar',
          name: 'Translate Bar',
          status: 'pending_approval',
          sha256: 'abc123',
          requestedPermissions: ['llm'],
        },
        {
          id: 'active-plug',
          name: 'Active Plug',
          status: 'active',
          devMode: false,
        },
        {
          id: 'isolated-plug',
          name: 'Isolated Plug',
          status: 'isolated',
        },
        {
          id: 'errored-plug',
          name: 'Errored Plug',
          status: 'error',
          lastError: 'syntax boom',
        },
      ],
      approveAndReloadPlugin: async () => {
        throw new Error('trust store is read-only');
      },
      setPluginDevModeFlag: async () => {
        if (devModeBehavior === 'throw') throw new Error('disk full');
        return false;
      },
      revokeAndUnloadPlugin: async () => {
        throw new Error('revoke blocked');
      },
      resetAndReloadPlugin: async () => {
        throw new Error('breaker locked');
      },
      reload: async () => {
        throw new Error('reload failed');
      },
    });

    await harness.ctx.refreshPluginsHub();
    assert.equal(harness.emptyEl.classList.contains('hidden'), true);
    assert.equal(harness.errorEl.classList.contains('hidden'), true);
    assert.equal(harness.pillEl.classList.contains('hidden'), false);

    // Pending card: Dismiss updates card visibly & keeps Allow enabled
    const pendingCard = harness.listEl.findOne((el) => el.dataset.pluginId === 'translate-bar');
    assert.ok(pendingCard, `${lang}: pending card rendered`);
    const dismissBtn = pendingCard.findOne((el) => el.dataset.pluginAction === 'dismiss');
    const allowBtn = pendingCard.findOne((el) => el.dataset.pluginAction === 'allow');
    const pendingFeedback = pendingCard.findOne((el) => el.dataset.pluginFeedback === 'true');
    assert.ok(dismissBtn && allowBtn && pendingFeedback);

    await dismissBtn.trigger('click');
    assert.equal(harness.dismissed.has('translate-bar'), true);
    assert.equal(pendingCard.classList.contains('is-dismissed'), true);
    assert.equal(pendingCard.dataset.pluginDismissed, 'true');
    assert.equal(dismissBtn.disabled, true);
    assert.equal(dismissBtn.textContent, I18N[lang].pluginBtnDismissed);
    assert.equal(allowBtn.disabled, false, 'Allow must remain enabled after Dismiss');
    assert.equal(pendingFeedback.getAttribute('role'), 'status');
    assert.equal(pendingFeedback.textContent, I18N[lang].pluginNoticeDismissed);

    // Pending card: Allow failure renders inline role="alert" error and re-enables Allow
    await allowBtn.trigger('click');
    assert.equal(allowBtn.disabled, false);
    assert.equal(pendingFeedback.getAttribute('role'), 'alert');
    assert.ok(pendingFeedback.classList.contains('is-error'));
    assert.ok(pendingFeedback.textContent.includes('trust store is read-only'));

    // Active card: Dev mode returning false reverts checkbox, re-enables, shows role="alert"
    const activeCard = harness.listEl.findOne((el) => el.dataset.pluginId === 'active-plug');
    const devInput = activeCard.findOne((el) => el.dataset.pluginAction === 'dev-mode');
    const revokeBtn = activeCard.findOne((el) => el.dataset.pluginAction === 'revoke');
    const activeFeedback = activeCard.findOne((el) => el.dataset.pluginFeedback === 'true');

    devInput.checked = true;
    await devInput.trigger('change');
    assert.equal(devInput.checked, false, 'dev mode checkbox reverts when flag update returns false');
    assert.equal(devInput.disabled, false);
    assert.equal(activeFeedback.getAttribute('role'), 'alert');
    assert.ok(activeFeedback.textContent.includes(I18N[lang].pluginActionErrorGenericDetail));

    // Active card: Dev mode throwing error also reverts & surfaces detail
    devModeBehavior = 'throw';
    devInput.checked = true;
    await devInput.trigger('change');
    assert.equal(devInput.checked, false);
    assert.equal(devInput.disabled, false);
    assert.equal(activeFeedback.getAttribute('role'), 'alert');
    assert.ok(activeFeedback.textContent.includes('disk full'));

    // Active card: Revoke failure renders inline error and re-enables button
    await revokeBtn.trigger('click');
    assert.equal(revokeBtn.disabled, false);
    assert.equal(activeFeedback.getAttribute('role'), 'alert');
    assert.ok(activeFeedback.textContent.includes('revoke blocked'));

    // Isolated card: Reset & Reload failure renders inline error and re-enables button
    const isolatedCard = harness.listEl.findOne((el) => el.dataset.pluginId === 'isolated-plug');
    const resetBtn = isolatedCard.findOne((el) => el.dataset.pluginAction === 'reset-reload');
    const isolatedFeedback = isolatedCard.findOne((el) => el.dataset.pluginFeedback === 'true');
    await resetBtn.trigger('click');
    assert.equal(resetBtn.disabled, false);
    assert.equal(isolatedFeedback.getAttribute('role'), 'alert');
    assert.ok(isolatedFeedback.textContent.includes('breaker locked'));

    // Error card: Reload failure renders inline error and re-enables button
    const erroredCard = harness.listEl.findOne((el) => el.dataset.pluginId === 'errored-plug');
    const reloadBtn = erroredCard.findOne((el) => el.dataset.pluginAction === 'reload');
    const erroredFeedback = erroredCard.findOne((el) => el.dataset.pluginFeedback === 'true');
    await reloadBtn.trigger('click');
    assert.equal(reloadBtn.disabled, false);
    assert.equal(erroredFeedback.getAttribute('role'), 'alert');
    assert.ok(erroredFeedback.textContent.includes('reload failed'));

    // 7b. Platform load error renders #plugins-hub-error instead of #plugins-empty-state
    const errHarness = buildPluginsHubHarness(lang, {
      ensurePluginPlatform: async () => {
        throw new Error('bridge offline');
      },
    });
    await errHarness.ctx.refreshPluginsHub();
    assert.equal(errHarness.emptyEl.classList.contains('hidden'), true, 'empty state must stay hidden on load error');
    assert.equal(errHarness.errorEl.classList.contains('hidden'), false, 'hub error must be shown on load error');
    assert.equal(errHarness.errorEl.getAttribute('role'), 'alert');
    assert.ok(errHarness.errorEl.textContent.includes('bridge offline'));
  }

  // 8. Worker plugin calling syki.ui.registerSettings('my-plugin', schema) registers cleanly & renders controls
  {
    const os = require('node:os');
    const { pathToFileURL } = require('node:url');
    const { createPluginManager } = require('./plugin_runtime.js');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-worker-settings-'));
    const pluginFile = path.join(tmpDir, 'plugin.mjs');
    fs.writeFileSync(
      pluginFile,
      [
        'export function init(syki) {',
        "  syki.ui.registerSettings('my-plugin', [",
        "    { key: 'targetLang', label: 'Target Language', type: 'select', defaultValue: 'ja', options: ['en', 'ja'] },",
        "    { key: 'autoRun', label: 'Auto Run', type: 'boolean', defaultValue: true }",
        '  ]);',
        '}',
      ].join('\n'),
      'utf8'
    );

    const store = new Map();
    const sykiApi = createSykiCoreApi({
      storage: {
        get: (k) => store.get(k),
        set: (k, v) => store.set(k, v),
      },
    });
    const hostErrors = [];
    const manager = createPluginManager({
      policyCheck: () => true,
      hostApi: {
        registerSettings: (pluginId, schema) => sykiApi.ui.registerSettings(pluginId, schema),
      },
      onError: (info) => hostErrors.push(info),
      workerUrl: path.join(__dirname, 'plugin_worker.js'),
    });

    try {
      const results = await manager.loadAll([
        {
          id: 'my-plugin',
          name: 'My Worker Plugin',
          url: pathToFileURL(pluginFile).href,
        },
      ]);
      assert.equal(results[0].status, 'active', 'worker plugin must become active');

      // Wait briefly for async worker postMessage registerSettings to arrive on host
      const deadline = Date.now() + 2000;
      while (sykiApi.ui.listRegisteredSettings().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      const invalidSchemaErrors = hostErrors.filter(
        (e) => e && e.error && e.error.code === 'INVALID_SETTINGS_SCHEMA'
      );
      assert.equal(invalidSchemaErrors.length, 0, 'two-arg registerSettings must not throw INVALID_SETTINGS_SCHEMA');

      const regList = sykiApi.ui.listRegisteredSettings();
      assert.equal(regList.length, 1, 'worker plugin schema must be registered on host');
      assert.equal(regList[0].pluginId, 'my-plugin');

      // Render in Plugins hub and verify controls appear inside the active card
      const hub = buildPluginsHubHarness('en', {
        statuses: manager.getStatus(),
        registeredSettings: regList,
      });
      await hub.ctx.refreshPluginsHub();
      const card = hub.listEl.findOne((el) => el.dataset.pluginId === 'my-plugin');
      assert.ok(card, 'worker plugin card must render in hub');
      const selectEl = card.findOne((el) => el.dataset.pluginSettingKey === 'targetLang');
      const checkEl = card.findOne((el) => el.dataset.pluginSettingKey === 'autoRun');
      assert.ok(selectEl && selectEl.tagName === 'SELECT', 'select control must render for targetLang');
      assert.ok(checkEl && checkEl.tagName === 'INPUT' && checkEl.type === 'checkbox', 'checkbox must render for autoRun');
      assert.equal(checkEl.checked, true);
    } finally {
      manager.unload('my-plugin');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log('PASS: plugin_review_hub_test (all 8 checks passed)');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
