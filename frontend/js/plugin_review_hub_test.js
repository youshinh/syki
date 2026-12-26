'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource: extractFunction } = require('../../tests/helpers/source_extract.js');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'app.js'), 'utf8');
const settingsHtml = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'partials', 'settings-modal.html'), 'utf8');
const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'index.html'), 'utf8');
const proxySrc = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'js', 'backend_proxy.js'), 'utf8');

const I18N = loadI18n(path.join(REPO_ROOT, 'frontend', 'js'));
const { createSykiCoreApi } = require('./syki_api_core.js');

const makeTranslator = (lang) => createTranslator(I18N, lang);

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
  assert.ok(proxySrc.includes("'openPluginsFolder'"), 'backend_proxy.js must expose openPluginsFolder');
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
    const tr = makeTranslator(lang);
    const pillEl = {
      classList: createMockClassList(['plugin-status-pill', 'hidden']),
    };
    const textEl = { textContent: '' };
    const dismissed = new Set();
    const ctx = {
      t: tr,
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
    assert.equal(textEl.textContent, tr('pluginPillOne'));

    ctx.updatePluginStatusPill([
      { id: 'rag', status: 'pending_approval' },
      { id: 'digest', status: 'isolated' },
    ]);
    assert.equal(pillEl.classList.contains('hidden'), false, 'shown for pending + isolated');
    assert.equal(textEl.textContent, tr('pluginPillMany', { count: 2 }));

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
    pluginsHeaderHtml.includes('id="btn-plugins-open-folder"') &&
      pluginsHeaderHtml.includes('id="btn-plugins-rescan"'),
    '#plugins-section header must include #btn-plugins-open-folder and #btn-plugins-rescan'
  );
  assert.ok(
    settingsHtml.includes('id="plugins-hub-status"'),
    '#plugins-hub must include #plugins-hub-status'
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
    const tr = makeTranslator(lang);
    assert.ok(
      tr('pluginsEmptyState').includes('plugins/<id>/plugin.js'),
      `${lang}: pluginsEmptyState must reference plugins/<id>/plugin.js`
    );
    assert.ok(
      tr('settingsAppliesImmediately') && tr('settingsAppliesImmediately').trim().length > 0,
      `${lang}: settingsAppliesImmediately must be non-empty`
    );
  }
}

// Minimal DOM helper for refreshPluginsHub() tests
function makeMockElement(tagName, ownerDoc) {
  const classList = createMockClassList();
  const classes = classList._set;
  const attrs = new Map();
  const listeners = new Map();
  let disabledState = false;
  const el = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    id: '',
    parentNode: null,
    children: [],
    dataset: {},
    get disabled() {
      return disabledState;
    },
    set disabled(v) {
      disabledState = Boolean(v);
      if (disabledState && ownerDoc && ownerDoc.activeElement === el) {
        ownerDoc.activeElement = ownerDoc.body;
      }
    },
    checked: false,
    selected: false,
    value: '',
    type: '',
    textContent: '',
    get innerHTML() {
      return '';
    },
    set innerHTML(v) {
      if (v === '') {
        if (ownerDoc && ownerDoc.activeElement && el.contains(ownerDoc.activeElement)) {
          ownerDoc.activeElement = ownerDoc.body;
        }
        for (const ch of el.children) ch.parentNode = null;
        el.children.length = 0;
      }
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
    classList,
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
      if (String(k) === 'id') el.id = String(v);
    },
    getAttribute(k) {
      if (String(k) === 'id' && el.id) return el.id;
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    hasAttribute(k) {
      return attrs.has(String(k));
    },
    removeAttribute(k) {
      attrs.delete(String(k));
      if (String(k) === 'id') el.id = '';
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode || null;
      }
      return false;
    },
    focus() {
      if (!disabledState && ownerDoc) {
        ownerDoc.activeElement = el;
      }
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
  const doc = {
    body: null,
    documentElement: null,
    activeElement: null,
    getElementById: null,
    createElement: null,
  };
  doc.body = makeMockElement('body', doc);
  doc.documentElement = makeMockElement('html', doc);
  doc.activeElement = doc.body;
  doc.createElement = (tag) => makeMockElement(tag, doc);

  const hubEl = makeMockElement('div', doc);
  hubEl.id = 'plugins-hub';
  const sectionEl = makeMockElement('div', doc);
  sectionEl.id = 'plugins-section';
  const listEl = makeMockElement('div', doc);
  listEl.id = 'plugins-list';
  const emptyEl = makeMockElement('div', doc);
  emptyEl.id = 'plugins-empty-state';
  const statusEl = makeMockElement('div', doc);
  statusEl.id = 'plugins-hub-status';
  statusEl.className = 'plugins-hub-status hidden';
  const errorEl = makeMockElement('div', doc);
  errorEl.id = 'plugins-hub-error';
  errorEl.className = 'plugins-hub-error hidden';
  const openFolderBtn = makeMockElement('button', doc);
  openFolderBtn.id = 'btn-plugins-open-folder';
  const rescanBtn = makeMockElement('button', doc);
  rescanBtn.id = 'btn-plugins-rescan';
  const countEl = makeMockElement('span', doc);
  countEl.id = 'plugins-count-badge';
  const pillEl = makeMockElement('button', doc);
  pillEl.id = 'stat-plugin-pill';
  pillEl.className = 'plugin-status-pill hidden';
  const pillTextEl = makeMockElement('span', doc);
  pillTextEl.id = 'stat-plugin-pill-text';
  sectionEl.appendChild(openFolderBtn);
  sectionEl.appendChild(rescanBtn);
  hubEl.appendChild(statusEl);
  hubEl.appendChild(errorEl);
  hubEl.appendChild(emptyEl);
  hubEl.appendChild(listEl);

  const elementsById = {
    'plugins-hub': hubEl,
    'plugins-section': sectionEl,
    'plugins-list': listEl,
    'plugins-empty-state': emptyEl,
    'plugins-hub-status': statusEl,
    'plugins-hub-error': errorEl,
    'btn-plugins-open-folder': openFolderBtn,
    'btn-plugins-rescan': rescanBtn,
    'plugins-count-badge': countEl,
    'stat-plugin-pill': pillEl,
    'stat-plugin-pill-text': pillTextEl,
  };
  doc.getElementById = (id) => elementsById[id] || null;

  const dismissed = new Set();
  let statuses = opts.statuses || [];
  const registeredSettings = opts.registeredSettings || [];
  const announcements = [];

  const permMapMatch = /const PLUGIN_PERM_I18N_KEYS = \{[\s\S]*?\};/.exec(appSrc);
  const policyRuleMapMatch = /const PLUGIN_POLICY_RULE_I18N_KEYS = \{[\s\S]*?\};/.exec(appSrc);
  const filePolicyRulesMatch = /const PLUGIN_FILE_POLICY_RULES = new Set\(\[[\s\S]*?\]\);/.exec(appSrc);
  const transientPolicyRulesMatch = /const PLUGIN_TRANSIENT_POLICY_RULES = new Set\(\[[\s\S]*?\]\);/.exec(appSrc);
  const formatPolicyReasonSrc = extractFunction(appSrc, /function\s+formatPluginPolicyReason\s*\(/);
  const formatKnownRuntimeErrSrc = extractFunction(appSrc, /function\s+formatPluginKnownRuntimeError\s*\(/);
  const formatRuntimeErrSrc = extractFunction(appSrc, /function\s+formatPluginRuntimeError\s*\(/);
  const formatErrorToastSrc = extractFunction(appSrc, /function\s+formatPluginErrorToastMessage\s*\(/);
  const formatPermSrc = extractFunction(appSrc, /function\s+formatPluginPermission\s*\(/);
  const badgeMetaSrc = extractFunction(appSrc, /function\s+pluginStatusBadgeMeta\s*\(/);
  const normSrc = extractFunction(appSrc, /function\s+normalizePluginSettingFields\s*\(/);
  const hasA11ySrc = extractFunction(appSrc, /function\s+hasA11yAnnounce\s*\(/);
  const announceHubSrc = extractFunction(appSrc, /function\s+announcePluginsHub\s*\(/);
  const announceStatusSrc = extractFunction(appSrc, /function\s+announcePluginStatusUpdate\s*\(/);
  const focusLostSrc = extractFunction(appSrc, /function\s+isPluginsHubFocusLost\s*\(/);
  const focusControlsSrc = extractFunction(appSrc, /function\s+getPluginsHubFocusableControls\s*\(/);
  const captureFocusSrc = extractFunction(appSrc, /function\s+capturePluginsHubFocus\s*\(/);
  const restoreFocusSrc = extractFunction(appSrc, /function\s+restorePluginsHubFocus\s*\(/);
  const reloadAndRefreshSrc = extractFunction(appSrc, /async\s+function\s+reloadPluginAndRefreshHub\s*\(/);
  const approveSrc = extractFunction(appSrc, /async\s+function\s+approveAndReloadPlugin\s*\(/);
  const resetSrc = extractFunction(appSrc, /async\s+function\s+resetAndReloadPlugin\s*\(/);
  const revokeSrc = extractFunction(appSrc, /async\s+function\s+revokeAndUnloadPlugin\s*\(/);
  const updatePillSrc = extractFunction(appSrc, /function\s+updatePluginStatusPill\s*\(/);
  const formatErrSrc = extractFunction(appSrc, /function\s+formatPluginErrorDetail\s*\(/);
  const setFeedbackSrc = extractFunction(appSrc, /function\s+setPluginCardFeedback\s*\(/);
  const setHubStatusSrc = extractFunction(appSrc, /function\s+setPluginsHubStatus\s*\(/);
  const setHubErrorSrc = extractFunction(appSrc, /function\s+setPluginsHubError\s*\(/);
  const isSafeModeSrc = extractFunction(appSrc, /function\s+isPluginsSafeMode\s*\(/);
  const syncToolbarSrc = extractFunction(appSrc, /function\s+syncPluginsHubToolbarState\s*\(/);
  const openFolderSrc = extractFunction(appSrc, /async\s+function\s+openPluginsFolder\s*\(/);
  const rescanSrc = extractFunction(appSrc, /async\s+function\s+rescanPlugins\s*\(/);
  const bindToolbarSrc = extractFunction(appSrc, /function\s+bindPluginsHubToolbarOnce\s*\(/);
  const refreshHubSrc = extractFunction(appSrc, /async\s+function\s+refreshPluginsHub\s*\(/);

  const platform = {
    pluginManager: {
      getStatus: () => statuses,
      reload: opts.reload || (async () => ({})),
      resetBreaker: opts.resetBreaker || (() => {}),
      setDevMode: opts.setDevMode || (() => {}),
      unload: opts.unload || (() => {}),
      prune: opts.prune || ((validIds) => {
        const keep = new Set(Array.isArray(validIds) ? validIds.map(String) : []);
        statuses = statuses.filter((s) => keep.has(String(s.id)));
      }),
      loadAll: opts.loadAll || (async (entries) => {
        for (const e of entries || []) {
          const idx = statuses.findIndex((s) => s.id === e.id);
          const rec = {
            id: e.id,
            name: e.name || e.id,
            status: e.status || 'pending_approval',
            sha256: e.sha256 || 'discovered-sha',
            requestedPermissions: e.requestedPermissions || [],
            grantedPermissions: e.grantedPermissions || [],
          };
          if (idx >= 0) statuses[idx] = rec;
          else statuses.push(rec);
        }
        return statuses;
      }),
    },
    syki: {
      ui: {
        listRegisteredSettings: () => registeredSettings,
        updateRegisteredSetting: opts.updateRegisteredSetting || (() => {}),
      },
    },
  };

  const win = {
    __sykiPreload: {
      ext: opts.preloadExt || { safeMode: false, plugins: [{ id: 'placeholder' }] },
    },
    backend: opts.backend || {},
  };
  if (!opts.disableA11y) {
    win.A11y = {
      announce(message, politeness) {
        announcements.push({ message: String(message), politeness: String(politeness || 'polite') });
        return String(message);
      },
    };
  }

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
    window: win,
    document: doc,
    t: makeTranslator(lang),
    dismissedPluginNotices: dismissed,
    bindPluginStatusPillOnce: () => {},
    getCachedPluginStatuses: () => statuses,
    pluginPlatformState: Object.prototype.hasOwnProperty.call(opts, 'initialPlatformState')
      ? opts.initialPlatformState
      : { platform },
    ensurePluginPlatform: opts.ensurePluginPlatform || (async () => {
      ctx.pluginPlatformState = { platform };
      return ctx.pluginPlatformState;
    }),
    setPluginDevModeFlag: opts.setPluginDevModeFlag || (async () => true),
  };

  const sources = [
    permMapMatch[0],
    policyRuleMapMatch[0],
    filePolicyRulesMatch[0],
    transientPolicyRulesMatch[0],
    formatPolicyReasonSrc,
    formatKnownRuntimeErrSrc,
    formatRuntimeErrSrc,
    formatErrorToastSrc,
    formatPermSrc,
    badgeMetaSrc,
    normSrc,
    hasA11ySrc,
    announceHubSrc,
    announceStatusSrc,
    focusLostSrc,
    focusControlsSrc,
    captureFocusSrc,
    restoreFocusSrc,
    updatePillSrc,
    formatErrSrc,
    setFeedbackSrc,
    setHubStatusSrc,
    setHubErrorSrc,
    isSafeModeSrc,
    syncToolbarSrc,
    openFolderSrc,
    rescanSrc,
    bindToolbarSrc,
    refreshHubSrc,
    reloadAndRefreshSrc,
  ];
  if (!opts.approveAndReloadPlugin) sources.push(approveSrc);
  else ctx.approveAndReloadPlugin = opts.approveAndReloadPlugin;
  if (!opts.resetAndReloadPlugin) sources.push(resetSrc);
  else ctx.resetAndReloadPlugin = opts.resetAndReloadPlugin;
  if (!opts.revokeAndUnloadPlugin) sources.push(revokeSrc);
  else ctx.revokeAndUnloadPlugin = opts.revokeAndUnloadPlugin;

  vm.runInNewContext(sources.join('\n'), ctx);

  return {
    ctx,
    doc,
    hubEl,
    listEl,
    emptyEl,
    statusEl,
    errorEl,
    openFolderBtn,
    rescanBtn,
    countEl,
    pillEl,
    dismissed,
    announcements,
    setStatuses(next) {
      statuses = next;
    },
  };
}

function makeSamplePluginStatuses(erroredExtra = {}) {
  return [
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
    Object.assign({
      id: 'errored-plug',
      name: 'Errored Plug',
      status: 'error',
      lastError: 'syntax boom',
    }, erroredExtra),
  ];
}

(async () => {
  // 7. Dismiss feedback, inline action errors, and hub load error in EN and JA
  for (const lang of ['en', 'ja']) {
    // 7a. Dismiss + Allow failure + Dev mode false/reject + Revoke failure + Reset failure + Reload failure
    let devModeBehavior = 'false';
    const harness = buildPluginsHubHarness(lang, {
      statuses: makeSamplePluginStatuses(),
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
    assert.equal(dismissBtn.textContent, makeTranslator(lang)('pluginBtnDismissed'));
    assert.equal(allowBtn.disabled, false, 'Allow must remain enabled after Dismiss');
    assert.equal(pendingFeedback.getAttribute('role'), 'status');
    assert.equal(pendingFeedback.textContent, makeTranslator(lang)('pluginNoticeDismissed'));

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
    assert.ok(activeFeedback.textContent.includes(makeTranslator(lang)('pluginActionErrorGenericDetail')));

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

  // 9. Accessibility: focus preservation, A11y.announce live regions, semantic article/h4 cards, and per-plugin labels (EN + JA)
  {
    const modalsCss = fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'css', 'modals.css'), 'utf8');
    assert.ok(
      settingsHtml.includes('id="plugins-hub-error"') &&
        settingsHtml.includes('role="alert" aria-live="off"'),
      '#plugins-hub-error must declare role="alert" aria-live="off" in settings-modal.html'
    );
    const nameCssMatch = /\.plugin-card-name\s*\{[\s\S]*?\}/.exec(modalsCss);
    assert.ok(nameCssMatch && nameCssMatch[0].includes('margin: 0;'), '.plugin-card-name must reset h4 margin: 0');

    for (const lang of ['en', 'ja']) {
      let currentStatuses = makeSamplePluginStatuses({ sha256: 'deadbeef' });

      let devModeShouldFail = false;
      const hub = buildPluginsHubHarness(lang, {
        statuses: currentStatuses,
        setPluginDevModeFlag: async () => !devModeShouldFail,
        reload: async (id) => {
          currentStatuses = currentStatuses.map((rec) => {
            if (rec.id !== id) return rec;
            if (rec.status === 'pending_approval') return { ...rec, status: 'active', devMode: false };
            if (rec.status === 'active') return { ...rec, status: 'pending_approval', devMode: false };
            if (rec.status === 'isolated') return { ...rec, status: 'active' };
            if (rec.status === 'error') return { ...rec, status: 'active', lastError: '' };
            return rec;
          });
          hub.setStatuses(currentStatuses);
          return currentStatuses.find((r) => r.id === id) || {};
        },
      });

      // Focus on an external element outside #plugins-list must NOT be stolen by refreshPluginsHub
      const outsideBtn = makeMockElement('button', hub.doc);
      outsideBtn.focus();
      await hub.ctx.refreshPluginsHub();
      assert.equal(hub.doc.activeElement, outsideBtn, `${lang}: background refresh must not steal focus from outside #plugins-list`);

      // Semantic structure: <article aria-labelledby="..."> with matching <h4 class="plugin-card-name">
      const cards = hub.listEl.children;
      assert.equal(cards.length, 4, `${lang}: 4 plugin cards rendered`);
      const seenHeadingIds = new Set();
      for (const card of cards) {
        assert.equal(card.tagName, 'ARTICLE', `${lang}: plugin card must be <article>`);
        const labelledBy = card.getAttribute('aria-labelledby');
        assert.ok(labelledBy && !seenHeadingIds.has(labelledBy), `${lang}: card must have unique aria-labelledby`);
        seenHeadingIds.add(labelledBy);
        const h4 = card.findOne((el) => el.tagName === 'H4');
        assert.ok(h4, `${lang}: card must contain an <h4> heading`);
        assert.equal(h4.id, labelledBy, `${lang}: <h4> id must match card aria-labelledby`);
        assert.ok(h4.classList.contains('plugin-card-name'), `${lang}: <h4> must carry .plugin-card-name`);
      }

      // Per-plugin accessible names (visible label text first + plugin display name)
      const pendingCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'translate-bar');
      const pendingSummary = pendingCard.findOne((el) => el.tagName === 'SUMMARY');
      const dismissBtn = pendingCard.findOne((el) => el.dataset.pluginAction === 'dismiss');
      const allowBtn = pendingCard.findOne((el) => el.dataset.pluginAction === 'allow');
      const pendingFeedback = pendingCard.findOne((el) => el.dataset.pluginFeedback === 'true');

      const tr = makeTranslator(lang);
      assert.equal(pendingSummary.getAttribute('aria-label'), `${tr('pluginTechDetails')}: Translate Bar`);
      assert.equal(dismissBtn.getAttribute('aria-label'), `${tr('pluginBtnDismiss')}: Translate Bar`);
      assert.equal(allowBtn.getAttribute('aria-label'), `${tr('pluginBtnAllow')}: Translate Bar`);

      const activeCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'active-plug');
      const devInput = activeCard.findOne((el) => el.dataset.pluginAction === 'dev-mode');
      const revokeBtn = activeCard.findOne((el) => el.dataset.pluginAction === 'revoke');
      assert.equal(devInput.getAttribute('aria-label'), `${tr('pluginDevMode')}: Active Plug`);
      assert.equal(revokeBtn.getAttribute('aria-label'), `${tr('pluginBtnRevoke')}: Active Plug`);

      const isolatedCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'isolated-plug');
      const resetBtn = isolatedCard.findOne((el) => el.dataset.pluginAction === 'reset-reload');
      assert.equal(resetBtn.getAttribute('aria-label'), `${tr('pluginBtnResetReload')}: Isolated Plug`);

      const erroredCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'errored-plug');
      const erroredSummary = erroredCard.findOne((el) => el.tagName === 'SUMMARY');
      const reloadBtn = erroredCard.findOne((el) => el.dataset.pluginAction === 'reload');
      assert.equal(erroredSummary.getAttribute('aria-label'), `${tr('pluginTechDetails')}: Errored Plug`);
      assert.equal(reloadBtn.getAttribute('aria-label'), `${tr('pluginBtnReload')}: Errored Plug`);

      // Dismiss while focused: moves focus to allowBtn, updates aria-label, announces politely, sets aria-live="off"
      hub.announcements.length = 0;
      dismissBtn.focus();
      await dismissBtn.trigger('click');
      assert.equal(hub.doc.activeElement, allowBtn, `${lang}: Dismiss must move focus to Allow button`);
      assert.equal(dismissBtn.getAttribute('aria-label'), `${tr('pluginBtnDismissed')}: Translate Bar`);
      assert.equal(pendingFeedback.getAttribute('aria-live'), 'off', `${lang}: feedback must use aria-live="off" when A11y.announce exists`);
      assert.ok(
        hub.announcements.some((a) => a.politeness === 'polite' && a.message === tr('pluginNoticeDismissed')),
        `${lang}: Dismiss must announce politely via A11y.announce`
      );

      // Re-rendering an already-dismissed card must NOT steal focus or re-announce
      hub.announcements.length = 0;
      outsideBtn.focus();
      await hub.ctx.refreshPluginsHub();
      assert.equal(hub.doc.activeElement, outsideBtn, `${lang}: re-rendering dismissed card must not steal focus`);
      assert.equal(hub.announcements.length, 0, `${lang}: re-rendering dismissed card must not re-announce`);

      // Allow while focused: refreshes list, restores focus onto same plugin card's first enabled control, announces politely
      hub.announcements.length = 0;
      const allowBtn2 = hub.listEl.findOne((el) => el.dataset.pluginId === 'translate-bar').findOne((el) => el.dataset.pluginAction === 'allow');
      allowBtn2.focus();
      await allowBtn2.trigger('click');
      assert.notEqual(hub.doc.activeElement, hub.doc.body, `${lang}: Allow must not drop focus to body`);
      assert.equal(hub.doc.activeElement.dataset.pluginAction, 'dev-mode', `${lang}: Allow must restore focus to first control on Translate Bar card`);
      assert.ok(
        hub.announcements.some((a) => a.politeness === 'polite' && a.message === `Translate Bar: ${tr('pluginStatusActive')}`),
        `${lang}: Allow must announce status update politely via A11y.announce`
      );

      // Dev mode toggle while focused: restores focus to devInput in finally on both success and failure
      const devInput2 = hub.listEl.findOne((el) => el.dataset.pluginId === 'active-plug').findOne((el) => el.dataset.pluginAction === 'dev-mode');
      devInput2.focus();
      devInput2.checked = true;
      await devInput2.trigger('change');
      assert.equal(hub.doc.activeElement, devInput2, `${lang}: Dev mode success must restore focus to devInput`);

      hub.announcements.length = 0;
      devModeShouldFail = true;
      devInput2.focus();
      devInput2.checked = false;
      await devInput2.trigger('change');
      assert.equal(hub.doc.activeElement, devInput2, `${lang}: Dev mode failure must restore focus to devInput`);
      assert.ok(
        hub.announcements.some((a) => a.politeness === 'assertive'),
        `${lang}: Dev mode error must announce assertively via A11y.announce`
      );
      devModeShouldFail = false;

      // Revoke while focused: refreshes list, restores focus onto Active Plug card, announces politely
      hub.announcements.length = 0;
      const revokeBtn2 = hub.listEl.findOne((el) => el.dataset.pluginId === 'active-plug').findOne((el) => el.dataset.pluginAction === 'revoke');
      revokeBtn2.focus();
      await revokeBtn2.trigger('click');
      assert.notEqual(hub.doc.activeElement, hub.doc.body, `${lang}: Revoke must not drop focus to body`);
      const activePlugCardAfterRevoke = hub.listEl.findOne((el) => el.dataset.pluginId === 'active-plug');
      assert.equal(activePlugCardAfterRevoke.contains(hub.doc.activeElement), true, `${lang}: Revoke must restore focus inside Active Plug card`);
      assert.ok(
        hub.announcements.some((a) => a.politeness === 'polite' && a.message === `Active Plug: ${tr('pluginStatusPending')}`),
        `${lang}: Revoke must announce status update politely via A11y.announce`
      );

      // Reset & Reload while focused: refreshes list, restores focus onto Isolated Plug card, announces politely
      hub.announcements.length = 0;
      const resetBtn2 = hub.listEl.findOne((el) => el.dataset.pluginId === 'isolated-plug').findOne((el) => el.dataset.pluginAction === 'reset-reload');
      resetBtn2.focus();
      await resetBtn2.trigger('click');
      const isolatedAfterReset = hub.listEl.findOne((el) => el.dataset.pluginId === 'isolated-plug');
      assert.equal(isolatedAfterReset.contains(hub.doc.activeElement), true, `${lang}: Reset & Reload must restore focus inside Isolated Plug card`);
      assert.ok(
        hub.announcements.some((a) => a.politeness === 'polite' && a.message === `Isolated Plug: ${tr('pluginStatusActive')}`),
        `${lang}: Reset & Reload must announce status update politely via A11y.announce`
      );

      // Reload while focused: refreshes list, restores focus onto Errored Plug card, announces politely
      hub.announcements.length = 0;
      const reloadBtn2 = hub.listEl.findOne((el) => el.dataset.pluginId === 'errored-plug').findOne((el) => el.dataset.pluginAction === 'reload');
      reloadBtn2.focus();
      await reloadBtn2.trigger('click');
      const erroredAfterReload = hub.listEl.findOne((el) => el.dataset.pluginId === 'errored-plug');
      assert.equal(erroredAfterReload.contains(hub.doc.activeElement), true, `${lang}: Reload must restore focus inside Errored Plug card`);
      assert.ok(
        hub.announcements.some((a) => a.politeness === 'polite' && a.message === `Errored Plug: ${tr('pluginStatusActive')}`),
        `${lang}: Reload must announce status update politely via A11y.announce`
      );

      // Empty-list refresh while focus was inside #plugins-list falls back to #plugins-hub (tabindex="-1")
      hub.setStatuses([]);
      await hub.ctx.refreshPluginsHub();
      assert.equal(hub.doc.activeElement, hub.hubEl, `${lang}: empty refresh must focus #plugins-hub fallback`);
      assert.equal(hub.hubEl.getAttribute('tabindex'), '-1', `${lang}: #plugins-hub fallback must have tabindex="-1"`);

      // loadError refresh while focus was inside #plugins-list announces assertively, sets aria-live="off", focuses #plugins-hub
      let shouldThrow = false;
      const errHub = buildPluginsHubHarness(lang, {
        statuses: [{ id: 'p1', name: 'P1', status: 'error' }],
        ensurePluginPlatform: async () => {
          if (shouldThrow) throw new Error('bridge offline');
          return {
            platform: {
              pluginManager: { getStatus: () => [{ id: 'p1', name: 'P1', status: 'error' }] },
              syki: { ui: { listRegisteredSettings: () => [] } },
            },
          };
        },
      });
      await errHub.ctx.refreshPluginsHub();
      const errReloadBtn = errHub.listEl.findOne((el) => el.dataset.pluginAction === 'reload');
      errReloadBtn.focus();
      shouldThrow = true;
      await errHub.ctx.refreshPluginsHub();
      assert.equal(errHub.errorEl.getAttribute('aria-live'), 'off', `${lang}: #plugins-hub-error must have aria-live="off" when A11y.announce exists`);
      assert.ok(
        errHub.announcements.some((a) => a.politeness === 'assertive' && a.message.includes('bridge offline')),
        `${lang}: loadError must announce assertively via A11y.announce`
      );
      assert.equal(errHub.doc.activeElement, errHub.hubEl, `${lang}: loadError must move focus to #plugins-hub fallback`);
    }
  }

  // 10. Active cards render granted permission badges (or pluginPermNone), SHA-256 details, and Dev mode tooltip + aria-describedby help (EN + JA)
  for (const lang of ['en', 'ja']) {
    const hub = buildPluginsHubHarness(lang, {
      statuses: [
        {
          id: 'perm-plug',
          name: 'Perm Plug',
          status: 'active',
          sha256: 'feedface1234',
          devMode: false,
          grantedPermissions: ['llm', 'shell:git'],
        },
        {
          id: 'noperm-plug',
          name: 'No Perm Plug',
          status: 'active',
          sha256: 'cafebabe5678',
          devMode: true,
          grantedPermissions: [],
        },
      ],
    });
    await hub.ctx.refreshPluginsHub();

    const tr = makeTranslator(lang);
    const permCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'perm-plug');
    const permBadges = permCard.findAll((el) => el.classList.contains('plugin-perm-badge'));
    assert.equal(permBadges.length, 2, `${lang}: active card must render 2 granted permission badges`);
    assert.equal(permBadges[0].textContent, tr('pluginPermLlm'));
    assert.equal(permBadges[1].textContent, tr('pluginPermShell', { program: 'git' }));

    const permDetails = permCard.findOne((el) => el.tagName === 'DETAILS');
    assert.ok(permDetails, `${lang}: active card with sha256 must render collapsible <details>`);
    const permSummary = permDetails.findOne((el) => el.tagName === 'SUMMARY');
    assert.equal(permSummary.textContent, tr('pluginTechDetails'));
    assert.equal(permSummary.getAttribute('aria-label'), `${tr('pluginTechDetails')}: Perm Plug`);
    const permTechBody = permDetails.findOne((el) => el.classList.contains('plugin-tech-body'));
    assert.equal(permTechBody.textContent, 'sha256:feedface1234');

    const devInput = permCard.findOne((el) => el.dataset.pluginAction === 'dev-mode');
    assert.equal(devInput.getAttribute('title'), tr('pluginDevModeTooltip'), `${lang}: dev mode input must have tooltip`);
    const describedBy = devInput.getAttribute('aria-describedby');
    assert.ok(describedBy, `${lang}: dev mode input must reference aria-describedby helper`);
    const devHelpEl = permCard.findOne((el) => el.id === describedBy);
    assert.ok(devHelpEl, `${lang}: aria-describedby target must exist inside active card`);
    assert.equal(devHelpEl.textContent, tr('pluginDevModeHelp'));

    const noPermCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'noperm-plug');
    const noPermBadges = noPermCard.findAll((el) => el.classList.contains('plugin-perm-badge'));
    assert.equal(noPermBadges.length, 0, `${lang}: empty grantedPermissions must not render badges`);
    const noPermDesc = noPermCard.findOne((el) => el.classList.contains('plugin-card-desc'));
    assert.ok(noPermDesc && noPermDesc.textContent === tr('pluginPermNone'), `${lang}: empty grantedPermissions must show pluginPermNone`);
  }

  // 11. Isolated cards render lastError, collapsible SHA-256 details, Reset & Reload, and Revoke trust wired to revokeAndUnloadPlugin (EN + JA)
  for (const lang of ['en', 'ja']) {
    const revokedIds = [];
    let shouldFailRevoke = false;
    const hub = buildPluginsHubHarness(lang, {
      statuses: [
        {
          id: 'crashed-plug',
          name: 'Crashed Plug',
          status: 'isolated',
          sha256: 'deadbeef0001',
          lastError: 'ReferenceError: boom is not defined',
        },
      ],
      revokeAndUnloadPlugin: async (id) => {
        if (shouldFailRevoke) throw new Error('revoke failed');
        revokedIds.push(id);
        hub.setStatuses([{ id, name: 'Crashed Plug', status: 'pending_approval', sha256: 'deadbeef0001', requestedPermissions: [] }]);
        await hub.ctx.refreshPluginsHub();
      },
    });
    await hub.ctx.refreshPluginsHub();

    const isoCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'crashed-plug');
    const isoErr = isoCard.findOne((el) => el.classList.contains('plugin-isolated-error'));
    assert.ok(isoErr && isoErr.textContent.includes('ReferenceError: boom is not defined'), `${lang}: isolated card must show rec.lastError`);

    const tr = makeTranslator(lang);
    const isoDetails = isoCard.findOne((el) => el.tagName === 'DETAILS');
    assert.ok(isoDetails, `${lang}: isolated card with sha256 must render collapsible <details>`);
    const isoSummary = isoDetails.findOne((el) => el.tagName === 'SUMMARY');
    assert.equal(isoSummary.getAttribute('aria-label'), `${tr('pluginTechDetails')}: Crashed Plug`);
    assert.equal(isoDetails.findOne((el) => el.classList.contains('plugin-tech-body')).textContent, 'sha256:deadbeef0001');

    const resetBtn = isoCard.findOne((el) => el.dataset.pluginAction === 'reset-reload');
    const revokeBtn = isoCard.findOne((el) => el.dataset.pluginAction === 'revoke');
    assert.ok(resetBtn && revokeBtn, `${lang}: isolated card must render both Reset & Reload and Revoke trust`);
    assert.equal(revokeBtn.getAttribute('aria-label'), `${tr('pluginBtnRevoke')}: Crashed Plug`);

    // Failure path surfaces inline alert and re-enables Revoke button
    shouldFailRevoke = true;
    await revokeBtn.trigger('click');
    assert.equal(revokeBtn.disabled, false);
    const isoFeedback = isoCard.findOne((el) => el.dataset.pluginFeedback === 'true');
    assert.equal(isoFeedback.getAttribute('role'), 'alert');
    assert.ok(isoFeedback.textContent.includes('revoke failed'));

    // Success path revokes trust and restores focus inside card
    shouldFailRevoke = false;
    revokeBtn.focus();
    await revokeBtn.trigger('click');
    assert.deepEqual(revokedIds, ['crashed-plug']);
    const updatedCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'crashed-plug');
    assert.equal(updatedCard.dataset.pluginStatus, 'pending_approval');
    assert.equal(updatedCard.contains(hub.doc.activeElement), true);
  }

  // 12. Open plugins folder & Rescan (discovery from empty boot state, pruning deleted plugins, preserving active plugins, safe mode gating)
  for (const lang of ['en', 'ja']) {
    // 12a. Cold start with hasPlugins=false -> Rescan discovers new plugin live, then prunes deleted plugin without reloading healthy active plugin
    let diskPlugins = [
      { id: 'brand-new', name: 'Brand New', status: 'pending_approval', sha256: 'newsha1', requestedPermissions: ['llm'] },
    ];
    let listCalls = 0;
    let openCalls = 0;
    let openShouldFail = false;
    const loadedBatches = [];
    const prunedBatches = [];

    const hub = buildPluginsHubHarness(lang, {
      preloadExt: { safeMode: false, hasPlugins: false, plugins: [] },
      initialPlatformState: null,
      statuses: [],
      backend: {
        listPlugins: async () => {
          listCalls += 1;
          return diskPlugins.slice();
        },
        openPluginsFolder: async () => {
          openCalls += 1;
          if (openShouldFail) throw new Error('shell unavailable');
          return true;
        },
      },
      prune: (validIds) => {
        prunedBatches.push(validIds.slice());
        const keep = new Set(validIds.map(String));
        const next = hub.ctx.pluginPlatformState.platform.pluginManager.getStatus().filter((s) => keep.has(String(s.id)));
        hub.setStatuses(next);
      },
      loadAll: async (entries) => {
        loadedBatches.push(entries.map((e) => e.id));
        const cur = hub.ctx.pluginPlatformState.platform.pluginManager.getStatus().slice();
        for (const e of entries) {
          const idx = cur.findIndex((s) => s.id === e.id);
          const rec = {
            id: e.id,
            name: e.name || e.id,
            status: e.status || 'pending_approval',
            sha256: e.sha256 || 'sha',
            requestedPermissions: e.requestedPermissions || [],
            grantedPermissions: e.grantedPermissions || [],
          };
          if (idx >= 0) cur[idx] = rec;
          else cur.push(rec);
        }
        hub.setStatuses(cur);
        return cur;
      },
    });

    // Initial refresh with hasPlugins=false must NOT call listPlugins()
    await hub.ctx.refreshPluginsHub();
    assert.equal(listCalls, 0, `${lang}: cold start refreshPluginsHub must not call listPlugins when hasPlugins=false`);
    assert.equal(hub.emptyEl.classList.contains('hidden'), false);

    // Open plugins folder button invokes backend.openPluginsFolder()
    await hub.openFolderBtn.trigger('click');
    assert.equal(openCalls, 1, `${lang}: clicking Open plugins folder must invoke backend.openPluginsFolder`);
    assert.equal(hub.errorEl.classList.contains('hidden'), true);

    // Open plugins folder failure surfaces assertive error
    openShouldFail = true;
    hub.announcements.length = 0;
    await hub.openFolderBtn.trigger('click');
    assert.equal(hub.errorEl.classList.contains('hidden'), false);
    assert.ok(hub.errorEl.textContent.includes('shell unavailable'));
    assert.ok(hub.announcements.some((a) => a.politeness === 'assertive' && a.message.includes('shell unavailable')));
    openShouldFail = false;

    // Rescan discovers brand-new plugin even though hasPlugins was false at boot
    hub.announcements.length = 0;
    await hub.rescanBtn.trigger('click');
    assert.equal(listCalls, 1, `${lang}: Rescan must call listPlugins even when hasPlugins=false at boot`);
    assert.deepEqual(Array.from(loadedBatches[0]), ['brand-new']);
    assert.ok(hub.listEl.findOne((el) => el.dataset.pluginId === 'brand-new'), `${lang}: discovered plugin card must render`);
    assert.equal(hub.pillEl.classList.contains('hidden'), false, `${lang}: status pill must update for newly discovered pending plugin`);
    assert.equal(hub.statusEl.classList.contains('hidden'), false);
    const tr = makeTranslator(lang);
    assert.ok(hub.announcements.some((a) => a.politeness === 'polite' && a.message === tr('pluginRescanFound', { count: 1 })));

    // Simulate brand-new becoming active, plus a deleted plugin and a second newly added plugin
    hub.setStatuses([
      { id: 'brand-new', name: 'Brand New', status: 'active', sha256: 'newsha1', grantedPermissions: ['llm'] },
      { id: 'removed-plug', name: 'Removed', status: 'active', sha256: 'oldsha', grantedPermissions: [] },
    ]);
    diskPlugins = [
      { id: 'brand-new', name: 'Brand New', sha256: 'newsha1' },
      { id: 'second-plug', name: 'Second Plug', status: 'pending_approval', sha256: 'newsha2', requestedPermissions: [] },
    ];
    await hub.rescanBtn.trigger('click');
    assert.deepEqual(Array.from(prunedBatches[prunedBatches.length - 1]), ['brand-new', 'second-plug']);
    assert.deepEqual(Array.from(loadedBatches[loadedBatches.length - 1]), ['second-plug'], `${lang}: Rescan must NOT reload already-active healthy plugin`);
    assert.equal(hub.listEl.findOne((el) => el.dataset.pluginId === 'removed-plug'), null, `${lang}: deleted plugin must be pruned`);
    assert.ok(hub.listEl.findOne((el) => el.dataset.pluginId === 'brand-new'));
    assert.ok(hub.listEl.findOne((el) => el.dataset.pluginId === 'second-plug'));

    // 12b. Safe mode disables Rescan button and blocks rescanPlugins() with zero listPlugins calls
    let safeListCalls = 0;
    const safeHub = buildPluginsHubHarness(lang, {
      preloadExt: { safeMode: true, hasPlugins: true, plugins: [] },
      initialPlatformState: null,
      statuses: [],
      backend: {
        listPlugins: async () => {
          safeListCalls += 1;
          return [{ id: 'should-not-load' }];
        },
      },
    });
    await safeHub.ctx.refreshPluginsHub();
    assert.equal(safeHub.rescanBtn.disabled, true, `${lang}: Rescan button must be disabled in Safe Mode`);
    assert.equal(safeHub.rescanBtn.getAttribute('title'), tr('pluginRescanSafeMode'));
    safeHub.announcements.length = 0;
    const safeRes = await safeHub.ctx.rescanPlugins();
    assert.deepEqual(Array.from(safeRes), []);
    assert.equal(safeListCalls, 0, `${lang}: rescanPlugins must never call listPlugins in Safe Mode`);
    assert.equal(safeHub.statusEl.textContent, tr('pluginRescanSafeMode'));
    assert.ok(safeHub.announcements.some((a) => a.politeness === 'polite' && a.message === tr('pluginRescanSafeMode')));
  }

  // 13. Localized policy rules, runtime error codes, unknown fallbacks, and context-aware blocked recovery actions (EN + JA)
  for (const lang of ['en', 'ja']) {
    const tr = makeTranslator(lang);
    let openFolderCalls = 0;
    const reloadedIds = [];

    const policyCases = [
      { id: 'blk-invalid-id', ruleId: 'plugin.load.invalid_id', key: 'pluginPolicyInvalidId', raw: 'pluginId is required', expectedAction: null },
      { id: 'blk-not-found', ruleId: 'plugin.load.not_found', key: 'pluginPolicyNotFound', raw: 'plugin file not found: blk-not-found', expectedAction: 'open-folder' },
      { id: 'blk-dir-err', ruleId: 'plugin.load.dir_error', key: 'pluginPolicyDirError', raw: 'failed to resolve plugin directory: blk-dir-err', expectedAction: 'open-folder' },
      { id: 'blk-hash-err', ruleId: 'plugin.load.hash_error', key: 'pluginPolicyHashError', raw: 'failed to hash plugin directory: blk-hash-err', expectedAction: 'open-folder' },
      { id: 'blk-invalid-hash', ruleId: 'plugin.load.invalid_hash', key: 'pluginPolicyInvalidHash', raw: 'plugin SHA-256 digest must not be empty', expectedAction: 'open-folder' },
      { id: 'blk-backend-off', ruleId: 'plugin.policy.backend_unavailable', key: 'pluginPolicyBackendUnavailable', raw: 'Plugin trust policy backend unavailable', expectedAction: 'retry' },
      { id: 'blk-invalid-resp', ruleId: 'plugin.policy.invalid_response', key: 'pluginPolicyInvalidResponse', raw: 'Invalid policy response', expectedAction: 'retry' },
      { id: 'blk-static-deny', ruleId: 'plugin.policy.denied', key: 'pluginPolicyDeniedGeneric', raw: 'Blocked by plugin trust policy', expectedAction: null },
      { id: 'blk-unknown-rule', ruleId: 'plugin.policy.custom_unknown', key: 'pluginPolicyDeniedGeneric', raw: 'Raw mysterious policy reason', expectedAction: null },
    ];

    const runtimeCases = [
      { id: 'err-worker', code: 'PLUGIN_WORKER_ERROR', meta: null, expectedText: tr('pluginErrWorkerError'), raw: 'Plugin worker error' },
      { id: 'err-premature', code: 'PLUGIN_WORKER_EXITED_PREMATURELY', meta: { exitCode: 2 }, expectedText: tr('pluginErrWorkerExitedPrematurely', { code: '2' }), raw: 'Plugin worker exited prematurely (code 2)' },
      { id: 'err-unexpected', code: 'PLUGIN_WORKER_EXITED_UNEXPECTEDLY', meta: { exitCode: 137 }, expectedText: tr('pluginErrWorkerExitedUnexpectedly', { code: '137' }), raw: 'Plugin worker exited unexpectedly (code 137)' },
      { id: 'err-missing-init', code: 'PLUGIN_MISSING_INIT', meta: null, expectedText: tr('pluginErrMissingInit'), raw: 'Plugin module does not export an init(api) function' },
      { id: 'err-timeout', code: 'INIT_TIMEOUT', meta: { timeoutMs: 15000 }, expectedText: tr('pluginErrInitTimeout'), raw: 'Plugin "err-timeout" initialization timed out after 15000ms' },
      { id: 'err-load-generic', code: 'PLUGIN_LOAD_ERROR', meta: null, expectedText: tr('pluginErrLoadGeneric'), raw: 'SyntaxError: Unexpected token' },
      { id: 'err-unknown', code: null, meta: null, expectedText: tr('pluginErrUnknown'), raw: 'Raw uncoded runtime failure' },
    ];

    const statuses = [
      ...policyCases.map((c) => ({
        id: c.id,
        name: c.id,
        status: 'blocked',
        policyRuleId: c.ruleId,
        policyReason: c.raw,
        lastError: c.raw,
      })),
      ...runtimeCases.map((c) => ({
        id: c.id,
        name: c.id,
        status: 'error',
        lastErrorCode: c.code,
        lastErrorMeta: c.meta,
        lastError: c.raw,
      })),
    ];

    const hub = buildPluginsHubHarness(lang, {
      statuses,
      backend: {
        openPluginsFolder: async () => {
          openFolderCalls += 1;
          return true;
        },
      },
      reload: async (id) => {
        reloadedIds.push(id);
        return { id, status: 'active' };
      },
    });
    await hub.ctx.refreshPluginsHub();

    for (const c of policyCases) {
      const card = hub.listEl.findOne((el) => el.dataset.pluginId === c.id);
      assert.ok(card, `${lang}: blocked card ${c.id} must render`);
      const desc = card.findOne((el) => el.classList.contains('plugin-card-desc'));
      assert.equal(desc.textContent, tr(c.key), `${lang}: ${c.id} must render localized policy description`);
      assert.equal(card.findOne((el) => el.dataset.pluginAction === 'reload'), null, `${lang}: blocked card ${c.id} must never render a futile Reload button`);

      const techBody = card.findOne((el) => el.classList.contains('plugin-tech-body'));
      assert.ok(techBody, `${lang}: ${c.id} must preserve raw diagnostic in <details>`);
      const techText = techBody.children.map((ch) => ch.textContent).join('\n') || techBody.textContent;
      assert.ok(techText.includes(c.raw), `${lang}: ${c.id} technical details must preserve raw policy reason`);

      if (c.expectedAction === 'open-folder') {
        const folderBtn = card.findOne((el) => el.dataset.pluginAction === 'open-folder');
        assert.ok(folderBtn, `${lang}: ${c.id} must render Open plugins folder button`);
        assert.equal(folderBtn.textContent, tr('pluginBtnOpenFolder'));
        assert.equal(folderBtn.getAttribute('aria-label'), `${tr('pluginBtnOpenFolder')}: ${c.id}`);
      } else if (c.expectedAction === 'retry') {
        const retryBtn = card.findOne((el) => el.dataset.pluginAction === 'retry');
        assert.ok(retryBtn, `${lang}: ${c.id} must render localized Retry button`);
        assert.equal(retryBtn.textContent, tr('pluginBtnRetry'));
        assert.equal(retryBtn.getAttribute('aria-label'), `${tr('pluginBtnRetry')}: ${c.id}`);
      } else {
        assert.equal(card.findOne((el) => el.dataset.pluginAction === 'open-folder'), null, `${lang}: ${c.id} must not render open-folder`);
        assert.equal(card.findOne((el) => el.dataset.pluginAction === 'retry'), null, `${lang}: ${c.id} must not render retry`);
      }
    }

    // Clicking "Open plugins folder" on a file-blocked card invokes backend.openPluginsFolder()
    const notFoundCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'blk-not-found');
    await notFoundCard.findOne((el) => el.dataset.pluginAction === 'open-folder').trigger('click');
    assert.equal(openFolderCalls, 1, `${lang}: clicking blocked card Open plugins folder must call openPluginsFolder`);

    // Clicking "Retry" on a transient backend-unavailable card invokes platform.pluginManager.reload()
    const transientCard = hub.listEl.findOne((el) => el.dataset.pluginId === 'blk-backend-off');
    await transientCard.findOne((el) => el.dataset.pluginAction === 'retry').trigger('click');
    assert.deepEqual(reloadedIds, ['blk-backend-off'], `${lang}: clicking Retry on transient block must reload plugin`);

    // Runtime error cards render localized descriptions, preserve raw details in <details>, and keep Reload
    for (const c of runtimeCases) {
      const card = hub.listEl.findOne((el) => el.dataset.pluginId === c.id);
      assert.ok(card, `${lang}: error card ${c.id} must render`);
      const desc = card.findOne((el) => el.classList.contains('plugin-card-desc'));
      assert.equal(desc.textContent, c.expectedText, `${lang}: ${c.id} must render localized runtime error`);
      assert.ok(card.findOne((el) => el.dataset.pluginAction === 'reload'), `${lang}: error card ${c.id} must keep Reload button`);
      const techBody = card.findOne((el) => el.classList.contains('plugin-tech-body'));
      assert.ok(techBody, `${lang}: ${c.id} must render <details> with raw diagnostic`);
      const techText = techBody.children.map((ch) => ch.textContent).join('\n') || techBody.textContent;
      assert.ok(techText.includes(c.raw), `${lang}: ${c.id} technical details must preserve raw error`);
    }

    // When platform does not support openPluginsFolder, file-blocked cards omit the folder button and still do not render Reload
    const noFolderHub = buildPluginsHubHarness(lang, {
      statuses: [{ id: 'blk-no-folder', name: 'No Folder', status: 'blocked', policyRuleId: 'plugin.load.not_found', policyReason: 'plugin file not found: blk-no-folder' }],
      backend: {},
    });
    await noFolderHub.ctx.refreshPluginsHub();
    const noFolderCard = noFolderHub.listEl.findOne((el) => el.dataset.pluginId === 'blk-no-folder');
    assert.equal(noFolderCard.findOne((el) => el.dataset.pluginAction === 'open-folder'), null);
    assert.equal(noFolderCard.findOne((el) => el.dataset.pluginAction === 'reload'), null);
  }

  // 14. pluginToastBridge formats error toasts in EN/JA with plugin name and attaches "Open Plugins" CTA -> openSettings('tools', { scrollTo: 'plugins-section' })
  for (const lang of ['en', 'ja']) {
    const tr = makeTranslator(lang);
    const bridgeStart = appSrc.indexOf('      function createPluginToastBridge(');
    const bridgeEnd = appSrc.indexOf('\n      const pluginToastBridge =', bridgeStart);
    assert.ok(bridgeStart > 0 && bridgeEnd > bridgeStart, 'should locate createPluginToastBridge in app.js');
    const formatKnownSrc = extractFunction(appSrc, /function\s+formatPluginKnownRuntimeError\s*\(/);
    const formatToastSrc = extractFunction(appSrc, /function\s+formatPluginErrorToastMessage\s*\(/);

    const emitted = [];
    const openedSettings = [];
    let fakeNow = 20000;
    const ctx = { t: tr };
    vm.runInNewContext(
      `${formatKnownSrc}\n${formatToastSrc}\n${appSrc.slice(bridgeStart, bridgeEnd)}\nthis.createPluginToastBridge = createPluginToastBridge;`,
      ctx
    );
    const bridge = ctx.createPluginToastBridge(
      (text, duration, opts) => emitted.push({ text, duration, opts }),
      () => fakeNow,
      {
        formatErrorToast: (rawText, meta) => ctx.formatPluginErrorToastMessage(rawText, meta),
        getErrorAction: () => ({
          label: tr('pluginToastOpenPlugins'),
          onClick: () => openedSettings.push({ tab: 'tools', scrollTo: 'plugins-section' }),
        }),
      }
    );

    bridge('[demo-plug] Plugin worker exited unexpectedly (code 9)', 'error', {
      pluginId: 'demo-plug',
      pluginName: 'Demo Plugin',
      errorCode: 'PLUGIN_WORKER_EXITED_UNEXPECTEDLY',
      exitCode: 9,
      detail: 'Plugin worker exited unexpectedly (code 9)',
    });
    assert.equal(emitted.length, 1);
    assert.equal(
      emitted[0].text,
      tr('pluginToastError', {
        name: 'Demo Plugin',
        summary: tr('pluginErrWorkerExitedUnexpectedly', { code: '9' }),
      }),
      `${lang}: toast must render localized summary with plugin name`
    );
    assert.equal(emitted[0].opts.important, true);
    assert.equal(emitted[0].opts.action.label, tr('pluginToastOpenPlugins'));
    emitted[0].opts.action.onClick();
    assert.deepEqual(openedSettings, [{ tab: 'tools', scrollTo: 'plugins-section' }]);

    // Unknown error message falls back to localized framing without raw English leakage
    fakeNow += 2000;
    bridge('[raw-plug] Unhandled TypeError: cannot read x', 'error', {
      pluginId: 'raw-plug',
      pluginName: 'Raw Plug',
      errorCode: null,
      detail: 'Unhandled TypeError: cannot read x',
    });
    assert.equal(emitted.length, 2);
    assert.equal(
      emitted[1].text,
      tr('pluginToastError', { name: 'Raw Plug', summary: tr('pluginErrUnknown') }),
      `${lang}: unknown error toast must use localized fallback framing`
    );
    assert.ok(!emitted[1].text.includes('TypeError'), `${lang}: raw technical error must not leak into primary toast copy`);
  }

  console.log('PASS: plugin_review_hub_test (all 14 checks passed)');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
