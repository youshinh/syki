// Unit tests for PII localization, Ask Bar draft preservation, auto-mask category toast,
// settings scroll/highlight, unmasking warnings, and AI Activity Log category summaries.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const i18nSrc = fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
global.window = global;
const PiiMasker = require('./pii_masker.js');
const GoText = require('./go_text.js');

const i18nCtx = {};
vm.createContext(i18nCtx);
vm.runInContext(i18nSrc + '; this.I18N = I18N;', i18nCtx);
const I18N = i18nCtx.I18N;

const JA_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

function makeT(lang) {
  return (key, params) => {
    let s = I18N[lang][key] !== undefined ? I18N[lang][key] : key;
    if (params && typeof params === 'object') {
      for (const k of Object.keys(params)) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      }
    }
    return s;
  };
}

function extractFunctionSource(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start !== -1, 'Expected function not found in app.js: ' + signature);
  let braceDepth = 0;
  let inFunc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') { braceDepth++; inFunc = true; }
    else if (ch === '}') {
      braceDepth--;
      if (inFunc && braceDepth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('Could not find closing brace for ' + signature);
}

// 1. i18n checks: zero Japanese & zero "Layer 2" jargon in English PII keys
(function testEnglishI18nNoJargonOrJapanese() {
  const enKeys = [
    'piiFailClosedNotice',
    'piiLayer2Failed',
    'piiOpenPrivacyDetectorBtn',
    'piiSecretRemovedToken',
    'piiHashMismatch',
    'piiUnmaskMissingWarning',
    'piiUnmaskCorruptedWarning',
    'piiUnmaskMixedWarning',
    'piiAutoMaskedSummaryOne',
    'piiAutoMaskedSummaryMany',
    'piiSwitchToAskBtn',
    'piiOpenActivityLogBtn',
    'piiSwitchedToAskNotice',
    'piiLogModeAuto',
    'piiLogModeAsk',
    'piiLogMaskedSummary'
  ];
  for (const key of enKeys) {
    const val = I18N.en[key];
    assert.ok(typeof val === 'string' && val.length > 0, `Missing en key: ${key}`);
    assert.ok(!JA_RE.test(val), `English key ${key} contains Japanese characters: ${val}`);
    assert.ok(!/Layer\s*2/i.test(val), `English key ${key} exposes Layer 2 jargon: ${val}`);
    assert.ok(typeof I18N.ja[key] === 'string' && I18N.ja[key].length > 0, `Missing ja key: ${key}`);
    assert.ok(!/Layer\s*2/i.test(I18N.ja[key]), `Japanese key ${key} exposes Layer 2 jargon: ${I18N.ja[key]}`);
  }
  assert.equal(I18N.en.piiSecretRemovedToken, '[Secret removed]');
  assert.equal(I18N.ja.piiSecretRemovedToken, '[秘密除去]');
  assert.ok(I18N.en.piiFailClosedNotice.includes('On-device privacy detector'));
  assert.ok(I18N.en.piiLayer2Failed.includes('On-device privacy detector'));
})();

// 2. Auto-mask notification, hash mismatch localization, secret placeholder, unmask warning, and Activity Log
const fnBuildSummary = extractFunctionSource(appSrc, 'function buildPiiCategorySummary(');
const fnFormatCount = extractFunctionSource(appSrc, 'function formatPiiCategoryCountLabel(');
const fnFormatBreakdown = extractFunctionSource(appSrc, 'function formatPiiCategoryBreakdown(');
const fnSwitchToAsk = extractFunctionSource(appSrc, 'function switchPiiConfirmModeToAsk(');
const fnFormatUnmask = extractFunctionSource(appSrc, 'function formatPiiUnmaskWarning(');
const fnFormatStructured = extractFunctionSource(appSrc, 'function formatStructuredBackendError(');
const fnShowNotice = extractFunctionSource(appSrc, 'function showPiiFailClosedNotice(');
const fnPrepare = extractFunctionSource(appSrc, 'async function preparePromptWithPiiMaskAsync(');
const fnSanitizeSummary = extractFunctionSource(appSrc, 'function sanitizePiiSummaryForLog(');
const fnRecordActivity = extractFunctionSource(appSrc, 'function recordAiActivity(');
const fnOpenSettings = extractFunctionSource(appSrc, 'async function openSettings(');

function createPiiSandbox(lang, opts = {}) {
  const storageMap = Object.create(null);
  const localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(storageMap, k) ? storageMap[k] : null),
    setItem: (k, v) => { storageMap[k] = String(v); },
    _raw: storageMap
  };
  const shownMessages = [];
  const openSettingsCalls = [];
  let activityModalOpened = 0;
  let syncSettingsCalled = 0;
  const t = makeT(lang);

  const sandbox = {
    config: { general: { language: lang }, text: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' } },
    t,
    localStorage,
    AI_ACTIVITY_LOG_KEY: 'syki_ai_activity_log_v1',
    AI_ACTIVITY_LOG_MAX: 30,
    loadAiActivityLogs: () => {
      const raw = localStorage.getItem('syki_ai_activity_log_v1');
      return raw ? JSON.parse(raw) : [];
    },
    getLLMSecurityMeta: () => ({ modelName: 'gpt-4o', secLabel: 'PII Masked' }),
    isCloudEndpoint: () => true,
    getActivePiiMaskConfig: () => ({
      settings: { enabled: true, confirmMode: opts.confirmMode || 'auto', groups: { key: true, entities: true, contact: true, id: true, fin: false, tech: false } },
      enabledCategories: { key: true, org: true, person: true, email: true, phone: true, address: true, id: true, entity: true }
    }),
    extractLayer2PiiSpansAsync: async () => opts.l2Result || { spans: [], error: null, ran: true },
    computePayloadFnv1a64: opts.computeHash || ((s) => 'h_' + String(s).length),
    showMessage: (msg, duration, mOpts) => { shownMessages.push({ msg, duration, opts: mOpts }); },
    openSettings: (tab, o) => { openSettingsCalls.push({ tab, o }); },
    openAiActivityLogModal: () => { activityModalOpened += 1; },
    syncPiiMaskSettingsUi: () => { syncSettingsCalled += 1; },
    showPiiConfirmModalAsync: async () => ({ accepted: true }),
    formatPiiDestinationLabel: () => 'Cloud',
    console,
    Promise,
    JSON,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Math,
    Set,
    Date,
    Error
  };
  sandbox.window = {
    GoText,
    PiiMasker,
    localStorage
  };

  vm.createContext(sandbox);
  vm.runInContext(
    [
      fnBuildSummary,
      fnFormatCount,
      fnFormatBreakdown,
      fnSwitchToAsk,
      fnFormatUnmask,
      fnFormatStructured,
      fnShowNotice,
      fnPrepare,
      fnSanitizeSummary,
      fnRecordActivity
    ].join('\n\n') +
    '\nthis.preparePromptWithPiiMaskAsync = preparePromptWithPiiMaskAsync;' +
    '\nthis.formatPiiUnmaskWarning = formatPiiUnmaskWarning;' +
    '\nthis.recordAiActivity = recordAiActivity;',
    sandbox
  );

  return {
    sandbox,
    localStorage,
    shownMessages,
    openSettingsCalls,
    getActivityModalOpened: () => activityModalOpened,
    getSyncSettingsCalled: () => syncSettingsCalled
  };
}

(async () => {
  // 2a. Auto-mask mode in English: category summary toast, Switch to Ask, Activity Log, zero raw PII on disk
  {
    const text = 'Acme Corp and Beta Inc sent sarah.chen@acmecorp.com the secret token SECRET_XYZ_123.';
    const ctx = createPiiSandbox('en', {
      confirmMode: 'auto',
      l2Result: {
        spans: [
          { start: text.indexOf('Acme Corp'), end: text.indexOf('Acme Corp') + 9, category: 'ORG', layer: 2 },
          { start: text.indexOf('Beta Inc'), end: text.indexOf('Beta Inc') + 8, category: 'ORG', layer: 2 },
          { start: text.indexOf('SECRET_XYZ_123'), end: text.indexOf('SECRET_XYZ_123') + 14, category: 'key', layer: 0, irreversible: true }
        ],
        error: null,
        ran: true
      }
    });

    const res = await ctx.sandbox.preparePromptWithPiiMaskAsync(text, ctx.sandbox.config.text);
    assert.equal(res.cancelled, false);
    assert.ok(res.prompt.includes('[Secret removed]'), 'English irreversible secret uses [Secret removed]');
    assert.ok(!res.prompt.includes('[秘密除去]'), 'English prompt must not contain Japanese secret placeholder');
    assert.ok(!res.prompt.includes('Acme Corp'));
    assert.ok(!res.prompt.includes('sarah.chen@acmecorp.com'));

    assert.equal(ctx.shownMessages.length, 1);
    const toast = ctx.shownMessages[0];
    assert.ok(!JA_RE.test(toast.msg), 'English auto-mask toast must contain zero Japanese');
    assert.ok(toast.msg.includes('Masked 4 items'), 'Shows total masked count: ' + toast.msg);
    assert.ok(toast.msg.includes('2 Organizations'), 'Shows pluralized Organizations: ' + toast.msg);
    assert.ok(toast.msg.includes('1 Email'), 'Shows singular Email: ' + toast.msg);
    assert.ok(toast.msg.includes('1 Secret key'), 'Counts irreversible secret under Secret key: ' + toast.msg);
    assert.ok(toast.duration >= 5000, 'Toast stays visible longer than 3s');
    assert.ok(Array.isArray(toast.opts.actions) && toast.opts.actions.length === 2, 'Toast provides Switch to Ask and Activity Log actions');
    assert.equal(toast.opts.actions[0].label, 'Switch to Ask');
    assert.equal(toast.opts.actions[1].label, 'Activity Log');

    // Clicking "Switch to Ask" updates syki_pii_mask_settings_v1 confirmMode to 'ask'
    toast.opts.actions[0].onClick();
    const savedSettings = PiiMasker.loadMaskSettings(ctx.localStorage);
    assert.equal(savedSettings.confirmMode, 'ask', 'Switch to Ask persists confirmMode=ask');
    assert.equal(ctx.getSyncSettingsCalled(), 1);
    assert.equal(ctx.shownMessages[1].msg, I18N.en.piiSwitchedToAskNotice);

    // Clicking "Activity Log" opens modal
    toast.opts.actions[1].onClick();
    assert.equal(ctx.getActivityModalOpened(), 1);

    // recordAiActivity stores aggregate category counts & mode with ZERO raw PII
    ctx.sandbox.recordAiActivity('ask_1', { piiSummary: res.piiSummary }, 'Summary done.', '');
    const storedRaw = ctx.localStorage.getItem('syki_ai_activity_log_v1');
    assert.ok(!storedRaw.includes('Acme Corp'), 'Raw org must never be written to AI Activity Log');
    assert.ok(!storedRaw.includes('Beta Inc'), 'Raw org must never be written to AI Activity Log');
    assert.ok(!storedRaw.includes('sarah.chen@acmecorp.com'), 'Raw email must never be written to AI Activity Log');
    assert.ok(!storedRaw.includes('SECRET_XYZ_123'), 'Raw secret must never be written to AI Activity Log');
    const logs = JSON.parse(storedRaw);
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0].pii, {
      total: 4,
      categories: { org: 2, email: 1, key: 1 },
      mode: 'auto'
    });
  }

  // 2b. Auto-mode hash mismatch uses localized t('piiHashMismatch') (zero Japanese in EN)
  {
    let hashCalls = 0;
    const ctx = createPiiSandbox('en', {
      confirmMode: 'auto',
      computeHash: () => 'hash_' + (++hashCalls)
    });
    const res = await ctx.sandbox.preparePromptWithPiiMaskAsync('Contact sarah@acme.com', ctx.sandbox.config.text);
    assert.equal(res.cancelled, true);
    assert.equal(ctx.shownMessages.length, 1);
    assert.equal(ctx.shownMessages[0].msg, I18N.en.piiHashMismatch);
    assert.ok(!JA_RE.test(ctx.shownMessages[0].msg));
  }

  // 2c. Unmasking warnings use localized category labels and NEVER expose raw [[...]] tokens
  {
    const enCtx = createPiiSandbox('en');
    const mappings = [
      { token: '[[ORG_A]]', original: 'Acme Corp', category: 'org', count: 1 },
      { token: '[[MAIL_A]]', original: 'sarah@acme.com', category: 'email', count: 1 }
    ];
    const warnMissing = enCtx.sandbox.formatPiiUnmaskWarning({ missingTokens: ['[[ORG_A]]'], corruptedTokens: [] }, mappings);
    assert.ok(warnMissing.includes('Organization'));
    assert.ok(!warnMissing.includes('[[ORG_A]]'));
    assert.ok(!JA_RE.test(warnMissing));

    const warnCorrupted = enCtx.sandbox.formatPiiUnmaskWarning({ missingTokens: [], corruptedTokens: ['[[MAIL_9]]'] }, mappings);
    assert.ok(warnCorrupted.includes('Email'));
    assert.ok(!warnCorrupted.includes('[[MAIL_9]]'));
    assert.ok(!JA_RE.test(warnCorrupted));

    const warnMixed = enCtx.sandbox.formatPiiUnmaskWarning({ missingTokens: ['[[ORG_A]]'], corruptedTokens: ['[[MAIL_1]]'] }, mappings);
    assert.ok(warnMixed.includes('Organization') && warnMixed.includes('Email'));
    assert.ok(!warnMixed.includes('[['));

    const jaCtx = createPiiSandbox('ja');
    const warnJa = jaCtx.sandbox.formatPiiUnmaskWarning({ missingTokens: ['[[ORG_A]]'], corruptedTokens: ['[[MAIL_1]]'] }, mappings);
    assert.ok(warnJa.includes('組織') && warnJa.includes('メール'));
    assert.ok(!warnJa.includes('[['));
  }

  // 2d. openSettings('model', { scrollTo: 'pii-filter-status' }) expands collapsed <details>, scrolls target into view & applies highlight
  {
    let scrolledOpts = null;
    const classes = new Set();
    const detailsAncestor = { tagName: 'DETAILS', open: false, parentElement: null };
    const targetEl = {
      parentElement: detailsAncestor,
      scrollIntoView: (o) => { scrolledOpts = o; },
      offsetWidth: 100,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c)
      }
    };
    const switchedTabs = [];
    const sCtx = {
      ensureModalHydrated: async () => {},
      ensureFeature: async () => {},
      bindSettingsModalControlsOnce: () => {},
      bindSettingsSearchHooksOnce: () => {},
      ensureSettingsModal: () => ({ open: () => {} }),
      document: {
        getElementById: (id) => (id === 'pii-filter-status' ? targetEl : null)
      },
      config: {},
      setAiSetupIntentUi: () => {},
      switchSettingsTab: (tab) => { switchedTabs.push(tab); },
      refreshGhostLocalUi: () => {},
      refreshDecisionLocalUi: () => {},
      syncPiiMaskSettingsUi: () => {},
      window: {},
      Promise,
      setTimeout: () => {}
    };
    vm.createContext(sCtx);
    vm.runInContext(fnOpenSettings + '\nthis.openSettings = openSettings;', sCtx);
    await sCtx.openSettings('model', { scrollTo: 'pii-filter-status' });
    assert.deepEqual(switchedTabs, ['model']);
    assert.equal(detailsAncestor.open, true, 'collapsed ancestor <details> must be opened before scrolling');
    assert.equal(scrolledOpts && scrolledOpts.behavior, 'smooth');
    assert.equal(scrolledOpts && scrolledOpts.block, 'center');
    assert.ok(targetEl.classList.contains('settings-focus-highlight'), 'settings-focus-highlight applied to #pii-filter-status');
  }

  // 2e. Static verification: Ask Bar Rewrite & Ask flows defer closeInlinePromptBar until after PII check
  {
    const fnExec = extractFunctionSource(appSrc, 'async function executeInlinePromptQuery(');
    const rewriteIdx = fnExec.indexOf("if (ctx.mode === 'rewrite')");
    const askIdx = fnExec.indexOf('let finalPrompt = targetText;');
    assert.ok(rewriteIdx !== -1 && askIdx !== -1);

    const rewriteBlock = fnExec.slice(rewriteIdx, askIdx);
    const rewritePiiPos = rewriteBlock.indexOf('preparePromptWithPiiMaskAsync');
    const rewriteCloseAfterPiiPos = rewriteBlock.indexOf('closeInlinePromptBar()', rewritePiiPos);
    assert.ok(rewritePiiPos !== -1 && rewriteCloseAfterPiiPos > rewritePiiPos, 'Rewrite closes Ask Bar only after PII check succeeds');
    assert.ok(rewriteBlock.includes('isPiiFailClosed: true'), 'Rewrite renders inline fail-closed error in Ask Bar');

    const askBlock = fnExec.slice(askIdx);
    const askPiiPos = askBlock.indexOf('preparePromptWithPiiMaskAsync');
    const askClosePos = askBlock.indexOf('closeInlinePromptBar()');
    assert.ok(askPiiPos !== -1 && askClosePos > askPiiPos, 'Ask closes Ask Bar only after PII check succeeds');
    assert.ok(askBlock.includes('isPiiFailClosed: true'), 'Ask renders inline fail-closed error in Ask Bar');
  }

  console.log('All pii_ux_localization tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
