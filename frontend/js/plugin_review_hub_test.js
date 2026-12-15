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

console.log('PASS: plugin_review_hub_test (all 5 checks passed)');
