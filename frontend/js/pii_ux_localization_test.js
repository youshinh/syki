// Unit tests for PII localization, Ask Bar draft preservation, auto-mask category toast,
// settings scroll/highlight, unmasking warnings, and AI Activity Log category summaries.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
const appSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
global.window = global;
const PiiMasker = require('./pii_masker.js');
const GoText = require('./go_text.js');

const i18nCtx = {};
i18nCtx.S = i18nCtx;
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

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');

// 1. i18n checks: zero Japanese & zero "Layer 2" jargon in English PII keys
(function testEnglishI18nNoJargonOrJapanese() {
  const enKeys = [
    'piiFailClosedNotice',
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
    'piiLogMaskedSummary',
    'piiDictSaveNote',
    'piiConfirmRemember',
    'piiConfirmRememberDisabledNote'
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

  sandbox.S = sandbox;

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
    sCtx.S = sCtx;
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

  // 2f. Full preview toggle in #pii-confirm-modal keeps FNV-1a hash over full payload
  {
    const fnHash = extractFunctionSource(appSrc, 'function computePayloadFnv1a64(');
    const fnConfirm = extractFunctionSource(appSrc, 'async function showPiiConfirmModalAsync(');

    function makeMockEl(id) {
      const attrs = {};
      const listeners = {};
      const classes = new Set();
      return {
        id,
        textContent: '',
        innerHTML: '',
        value: '',
        checked: false,
        disabled: false,
        style: {},
        dataset: {},
        children: [],
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (x) => classes.has(x),
          toggle: (x, force) => {
            const want = force === undefined ? !classes.has(x) : !!force;
            if (want) classes.add(x); else classes.delete(x);
            return want;
          }
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        appendChild: (c) => { return c; },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        removeEventListener: (ev, fn) => {
          if (!listeners[ev]) return;
          listeners[ev] = listeners[ev].filter((f) => f !== fn);
        },
        click: () => { (listeners.click || []).slice().forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} })); },
        focus: () => {}
      };
    }

    const els = {
      'pii-confirm-modal': makeMockEl('pii-confirm-modal'),
      'pii-confirm-destination': makeMockEl('pii-confirm-destination'),
      'pii-confirm-summary': makeMockEl('pii-confirm-summary'),
      'pii-confirm-list': makeMockEl('pii-confirm-list'),
      'pii-confirm-preview': makeMockEl('pii-confirm-preview'),
      'pii-confirm-preview-controls': makeMockEl('pii-confirm-preview-controls'),
      'pii-confirm-preview-meta': makeMockEl('pii-confirm-preview-meta'),
      'btn-pii-confirm-preview-toggle': makeMockEl('btn-pii-confirm-preview-toggle'),
      'btn-pii-confirm-send': makeMockEl('btn-pii-confirm-send'),
      'btn-pii-confirm-cancel': makeMockEl('btn-pii-confirm-cancel'),
      'pii-confirm-remember': makeMockEl('pii-confirm-remember')
    };
    const docListeners = {};
    const doc = {
      getElementById: (id) => els[id] || null,
      createElement: () => makeMockEl(''),
      addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
      removeEventListener: (ev, fn) => {
        if (!docListeners[ev]) return;
        docListeners[ev] = docListeners[ev].filter((f) => f !== fn);
      }
    };
    const ctx = {
      document: doc,
      window: { PiiMasker },
      t: makeT('en'),
      ensureModalHydrated: async () => {},
      ensureFeature: async () => {},
      formatPiiDestinationLabel: () => 'Destination model: gpt-4o',
      setPredictStatus: () => {},
      syncPiiMaskSettingsUi: () => {},
      Promise,
      Array,
      String,
      BigInt
    };
    ctx.S = ctx;
    vm.createContext(ctx);
    vm.runInContext(fnHash + '\n' + fnConfirm + '\nthis.computePayloadFnv1a64 = computePayloadFnv1a64; this.showPiiConfirmModalAsync = showPiiConfirmModalAsync;', ctx);

    const longMasked = '[[MAIL_A]] ' + 'x'.repeat(2500) + ' END_MARKER';
    const expectedHash = ctx.computePayloadFnv1a64(longMasked);
    const modalPromise = ctx.showPiiConfirmModalAsync({
      maskedText: longMasked,
      hitCount: 1,
      mappings: [{ token: '[[MAIL_A]]', original: 'alice@example.com', category: 'email', count: 1 }]
    });
    await new Promise((r) => setImmediate(r));

    // Initially truncated to 1000 chars + '\n...'
    assert.equal(els['pii-confirm-preview-controls'].classList.contains('hidden'), false, 'controls visible for >1000 char payload');
    assert.equal(els['btn-pii-confirm-preview-toggle'].getAttribute('aria-expanded'), 'false');
    assert.ok(els['pii-confirm-preview-meta'].textContent.includes(String(longMasked.length)), 'meta shows total character count');
    assert.equal(els['pii-confirm-preview'].textContent, longMasked.slice(0, 1000) + '\n...');

    // Click toggle -> expands to full payload
    els['btn-pii-confirm-preview-toggle'].click();
    assert.equal(els['btn-pii-confirm-preview-toggle'].getAttribute('aria-expanded'), 'true');
    assert.equal(els['pii-confirm-preview'].textContent, longMasked, 'expanded preview shows 100% of masked payload');
    assert.ok(els['pii-confirm-preview'].textContent.endsWith('END_MARKER'));

    // Click toggle again -> collapses back to excerpt
    els['btn-pii-confirm-preview-toggle'].click();
    assert.equal(els['btn-pii-confirm-preview-toggle'].getAttribute('aria-expanded'), 'false');
    assert.equal(els['pii-confirm-preview'].textContent, longMasked.slice(0, 1000) + '\n...');

    // Send while collapsed -> previewHash and sendHash both equal full payload hash
    els['btn-pii-confirm-send'].click();
    const res1 = await modalPromise;
    assert.equal(res1.accepted, true);
    assert.equal(res1.maskedText, longMasked);
    assert.equal(res1.previewHash, expectedHash);
    assert.equal(res1.sendHash, expectedHash);

    // Cancel via footer Cancel button resolves { accepted: false }
    const cancelBtnPromise = ctx.showPiiConfirmModalAsync({
      maskedText: longMasked,
      hitCount: 1,
      mappings: [{ token: '[[MAIL_A]]', original: 'alice@example.com', category: 'email', count: 1 }]
    });
    await new Promise((r) => setImmediate(r));
    els['btn-pii-confirm-cancel'].click();
    const resCancel = await cancelBtnPromise;
    assert.equal(resCancel.accepted, false, 'footer Cancel button cancels PII confirm modal');

    // Cancel via Escape key resolves { accepted: false }
    const escPromise = ctx.showPiiConfirmModalAsync({
      maskedText: longMasked,
      hitCount: 1,
      mappings: [{ token: '[[MAIL_A]]', original: 'alice@example.com', category: 'email', count: 1 }]
    });
    await new Promise((r) => setImmediate(r));
    (docListeners.keydown || []).slice().forEach((fn) => fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
    const resEsc = await escPromise;
    assert.equal(resEsc.accepted, false, 'Escape key cancels PII confirm modal');
  }

  // 2g. Settings custom dictionary UI: add, remove, and persist via PiiMasker.saveDictionary
  {
    const fnRenderDict = extractFunctionSource(appSrc, 'function renderPiiDictionaryList(');
    const fnAddDict = extractFunctionSource(appSrc, 'function addPendingPiiDictionaryEntry(');
    const fnApplyDetails = extractFunctionSource(appSrc, 'function applyPiiMaskDetailsState(');
    const fnSync = extractFunctionSource(appSrc, 'function syncPiiMaskSettingsUi(');

    const store = Object.create(null);
    const localStorage = {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); }
    };

    let activeElement = null;
    function makeNode(tag, id = '') {
      const listeners = {};
      const attrs = {};
      const node = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        textContent: '',
        value: '',
        checked: false,
        disabled: false,
        inert: false,
        style: {},
        children: [],
        set innerHTML(v) { if (v === '') node.children = []; },
        get innerHTML() { return ''; },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        removeAttribute: (k) => { delete attrs[k]; },
        appendChild: (c) => { node.children.push(c); return c; },
        querySelectorAll: (sel) => {
          const out = [];
          const walk = (n) => {
            for (const c of n.children || []) {
              const clsList = String(c.className || '').split(/\s+/).filter(Boolean);
              if (
                (sel.startsWith('.') && clsList.includes(sel.slice(1))) ||
                (!sel.startsWith('.') && c.tagName === sel.toUpperCase())
              ) {
                out.push(c);
              }
              walk(c);
            }
          };
          walk(node);
          return out;
        },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        dispatch: (ev) => { (listeners[ev] || []).slice().forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} })); },
        click: () => { (listeners.click || []).slice().forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} })); },
        focus: () => { activeElement = node; }
      };
      return node;
    }

    const els = {
      'cfg-pii-enabled': makeNode('input', 'cfg-pii-enabled'),
      'cfg-pii-preset': makeNode('select', 'cfg-pii-preset'),
      'cfg-pii-confirm-mode': makeNode('select', 'cfg-pii-confirm-mode'),
      'cfg-pii-details': makeNode('div', 'cfg-pii-details'),
      'cfg-pii-key': makeNode('input', 'cfg-pii-key'),
      'cfg-pii-entities': makeNode('input', 'cfg-pii-entities'),
      'cfg-pii-contact': makeNode('input', 'cfg-pii-contact'),
      'cfg-pii-id': makeNode('input', 'cfg-pii-id'),
      'cfg-pii-fin': makeNode('input', 'cfg-pii-fin'),
      'cfg-pii-tech': makeNode('input', 'cfg-pii-tech'),
      'cfg-pii-dict-term': makeNode('input', 'cfg-pii-dict-term'),
      'cfg-pii-dict-category': makeNode('select', 'cfg-pii-dict-category'),
      'btn-cfg-pii-dict-add': makeNode('button', 'btn-cfg-pii-dict-add'),
      'cfg-pii-dict-list': makeNode('div', 'cfg-pii-dict-list'),
      'pii-filter-local-box': makeNode('div', 'pii-filter-local-box'),
      'btn-pii-filter-install': makeNode('button', 'btn-pii-filter-install'),
      'btn-pii-filter-cancel': makeNode('button', 'btn-pii-filter-cancel'),
      'btn-pii-filter-remove': makeNode('button', 'btn-pii-filter-remove')
    };
    els['pii-filter-local-box'].appendChild(els['btn-pii-filter-install']);
    els['pii-filter-local-box'].appendChild(els['btn-pii-filter-cancel']);
    els['pii-filter-local-box'].appendChild(els['btn-pii-filter-remove']);
    els['cfg-pii-dict-category'].value = 'project';

    const ctx = {
      document: {
        getElementById: (id) => els[id] || null,
        createElement: (tag) => makeNode(tag)
      },
      window: { PiiMasker, localStorage },
      t: makeT('en'),
      Array,
      String,
      Math,
      Boolean
    };
    ctx.S = ctx;
    vm.createContext(ctx);
    vm.runInContext(
      'let piiMaskUiBound = false; let pendingPiiDictionary = []; let piiFilterDownloading = false; let piiFilterRemoving = false;\n' +
      fnRenderDict + '\n' + fnAddDict + '\n' + fnApplyDetails + '\n' + fnSync +
      '\nthis.syncPiiMaskSettingsUi = syncPiiMaskSettingsUi; this.renderPiiDictionaryList = renderPiiDictionaryList; this.applyPiiMaskDetailsState = applyPiiMaskDetailsState; this.getPending = () => pendingPiiDictionary; this.setFilterState = (dl, rm) => { piiFilterDownloading = dl; piiFilterRemoving = rm; };',
      ctx
    );

    ctx.syncPiiMaskSettingsUi();
    assert.equal(els['cfg-pii-dict-list'].children.length, 1);
    assert.equal(els['cfg-pii-dict-list'].children[0].className, 'pii-dict-empty');
    assert.equal(els['cfg-pii-dict-list'].getAttribute('role'), null, 'empty dictionary omits role="list"');

    // Add three terms
    els['cfg-pii-dict-term'].value = 'Project Apollo';
    els['cfg-pii-dict-category'].value = 'project';
    els['btn-cfg-pii-dict-add'].click();

    els['cfg-pii-dict-term'].value = 'InternalWidget';
    els['cfg-pii-dict-category'].value = 'custom';
    els['btn-cfg-pii-dict-add'].click();

    els['cfg-pii-dict-term'].value = 'SecretCode';
    els['cfg-pii-dict-category'].value = 'id';
    els['btn-cfg-pii-dict-add'].click();

    assert.equal(els['cfg-pii-dict-list'].getAttribute('role'), 'list', 'populated dictionary sets role="list"');
    assert.equal(els['cfg-pii-dict-list'].children.length, 3);
    assert.deepEqual(ctx.getPending(), [
      { term: 'Project Apollo', category: 'project' },
      { term: 'InternalWidget', category: 'custom' },
      { term: 'SecretCode', category: 'id' }
    ]);

    // Remove the middle term (idx=1) -> focus moves to the next remaining remove button (idx=1: SecretCode)
    const middleRemoveBtn = els['cfg-pii-dict-list'].children[1].children[2];
    middleRemoveBtn.click();
    assert.deepEqual(ctx.getPending(), [
      { term: 'Project Apollo', category: 'project' },
      { term: 'SecretCode', category: 'id' }
    ]);
    assert.equal(activeElement, els['cfg-pii-dict-list'].children[1].children[2], 'deleting middle entry focuses next remove button');

    // Remove the last term (idx=1) -> focus moves to the previous remaining remove button (idx=0: Project Apollo)
    const lastRemoveBtn = els['cfg-pii-dict-list'].children[1].children[2];
    lastRemoveBtn.click();
    assert.deepEqual(ctx.getPending(), [{ term: 'Project Apollo', category: 'project' }]);
    assert.equal(activeElement, els['cfg-pii-dict-list'].children[0].children[2], 'deleting last entry focuses previous remove button');

    // Verify inert and full disabled state when PII masking is turned off
    els['cfg-pii-enabled'].checked = false;
    els['cfg-pii-enabled'].dispatch('change');
    assert.equal(els['cfg-pii-details'].inert, true, '#cfg-pii-details becomes inert when PII masking is off');
    assert.equal(els['cfg-pii-details'].getAttribute('inert'), '', '#cfg-pii-details sets inert attribute when off');
    for (const id of [
      'cfg-pii-preset', 'cfg-pii-confirm-mode',
      'cfg-pii-key', 'cfg-pii-entities', 'cfg-pii-contact', 'cfg-pii-id', 'cfg-pii-fin', 'cfg-pii-tech',
      'cfg-pii-dict-term', 'cfg-pii-dict-category', 'btn-cfg-pii-dict-add',
      'btn-pii-filter-install', 'btn-pii-filter-cancel', 'btn-pii-filter-remove'
    ]) {
      assert.equal(els[id].disabled, true, `#${id} is disabled when PII masking is off`);
    }
    assert.equal(els['cfg-pii-dict-list'].children[0].children[2].disabled, true, 'existing remove button is disabled when PII masking is off');

    // Re-rendering dictionary while PII masking is off keeps newly rendered remove buttons disabled
    ctx.renderPiiDictionaryList();
    assert.equal(els['cfg-pii-dict-list'].children[0].children[2].disabled, true, 're-rendered remove button stays disabled while PII masking is off');

    // Re-enabling while filter install/remove is active preserves disabled state on those buttons
    ctx.setFilterState(true, true);
    els['cfg-pii-enabled'].checked = true;
    els['cfg-pii-enabled'].dispatch('change');
    assert.equal(els['cfg-pii-details'].inert, false, '#cfg-pii-details clears inert when PII masking is on');
    assert.equal(els['cfg-pii-details'].getAttribute('inert'), null, '#cfg-pii-details removes inert attribute when on');
    assert.equal(els['cfg-pii-key'].disabled, false, 'checkboxes re-enable when PII masking is on');
    assert.equal(els['cfg-pii-dict-list'].children[0].children[2].disabled, false, 'remove buttons re-enable when PII masking is on');
    assert.equal(els['btn-pii-filter-cancel'].disabled, false, 'cancel button re-enables when PII masking is on');
    assert.equal(els['btn-pii-filter-install'].disabled, true, 'install button stays disabled while piiFilterDownloading is true');
    assert.equal(els['btn-pii-filter-remove'].disabled, true, 'remove button stays disabled while piiFilterRemoving is true');

    // Clearing active filter states allows install/remove buttons to re-enable
    ctx.setFilterState(false, false);
    ctx.applyPiiMaskDetailsState(true);
    assert.equal(els['btn-pii-filter-install'].disabled, false);
    assert.equal(els['btn-pii-filter-remove'].disabled, false);

    // Persist and verify loadDictionary + maskText under standard preset
    PiiMasker.saveDictionary(localStorage, ctx.getPending());
    const loaded = PiiMasker.loadDictionary(localStorage);
    assert.deepEqual(loaded, [{ term: 'Project Apollo', category: 'project' }]);
    const masked = PiiMasker.maskText('Status update for Project Apollo.', {
      customEntries: loaded,
      enabledCategories: PiiMasker.resolveEnabledCategories(PiiMasker.normalizeMaskSettings(null))
    });
    assert.equal(masked.hitCount, 1);
    assert.equal(masked.maskedText, 'Status update for [[PRJ_A]].');

    // Remove the final remaining term -> role="list" removed and focus moves to #cfg-pii-dict-term
    els['cfg-pii-dict-list'].children[0].children[2].click();
    assert.deepEqual(ctx.getPending(), []);
    assert.equal(els['cfg-pii-dict-list'].getAttribute('role'), null, 'emptied dictionary removes role="list"');
    assert.equal(activeElement, els['cfg-pii-dict-term'], 'deleting final entry focuses #cfg-pii-dict-term');
  }

  // 2h. #pii-confirm-remember is unchecked & disabled when any item is unchecked, re-enabled when all re-checked,
  // and only persists confirmMode='auto' when all items remain checked.
  {
    const fnHash = extractFunctionSource(appSrc, 'function computePayloadFnv1a64(');
    const fnConfirm = extractFunctionSource(appSrc, 'async function showPiiConfirmModalAsync(');

    const storageMap = Object.create(null);
    const localStorage = {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(storageMap, k) ? storageMap[k] : null),
      setItem: (k, v) => { storageMap[k] = String(v); }
    };
    PiiMasker.saveMaskSettings(localStorage, {
      enabled: true,
      confirmMode: 'ask',
      groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
    });

    const createdInputs = [];
    function makeMockEl(tag, id = '') {
      const attrs = {};
      const listeners = {};
      const classes = new Set();
      const el = {
        tagName: String(tag || 'div').toUpperCase(),
        id,
        type: '',
        textContent: '',
        innerHTML: '',
        value: '',
        checked: false,
        disabled: false,
        style: {},
        dataset: {},
        children: [],
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          contains: (x) => classes.has(x),
          toggle: (x, force) => {
            const want = force === undefined ? !classes.has(x) : !!force;
            if (want) classes.add(x); else classes.delete(x);
            return want;
          }
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => (k in attrs ? attrs[k] : null),
        removeAttribute: (k) => { delete attrs[k]; },
        appendChild: (c) => { el.children.push(c); return c; },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        removeEventListener: (ev, fn) => {
          if (!listeners[ev]) return;
          listeners[ev] = listeners[ev].filter((f) => f !== fn);
        },
        dispatch: (ev) => { (listeners[ev] || []).slice().forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} })); },
        click: () => { (listeners.click || []).slice().forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} })); },
        focus: () => {}
      };
      if (el.tagName === 'INPUT') createdInputs.push(el);
      return el;
    }

    const els = {
      'pii-confirm-modal': makeMockEl('div', 'pii-confirm-modal'),
      'pii-confirm-destination': makeMockEl('div', 'pii-confirm-destination'),
      'pii-confirm-summary': makeMockEl('div', 'pii-confirm-summary'),
      'pii-confirm-list': makeMockEl('div', 'pii-confirm-list'),
      'pii-confirm-preview': makeMockEl('pre', 'pii-confirm-preview'),
      'pii-confirm-preview-controls': makeMockEl('div', 'pii-confirm-preview-controls'),
      'pii-confirm-preview-meta': makeMockEl('span', 'pii-confirm-preview-meta'),
      'btn-pii-confirm-preview-toggle': makeMockEl('button', 'btn-pii-confirm-preview-toggle'),
      'btn-pii-confirm-send': makeMockEl('button', 'btn-pii-confirm-send'),
      'btn-pii-confirm-cancel': makeMockEl('button', 'btn-pii-confirm-cancel'),
      'pii-confirm-remember': makeMockEl('input', 'pii-confirm-remember'),
      'pii-confirm-remember-label': makeMockEl('label', 'pii-confirm-remember-label'),
      'pii-confirm-remember-note': makeMockEl('div', 'pii-confirm-remember-note')
    };
    const docListeners = {};
    const ctx = {
      document: {
        getElementById: (id) => els[id] || null,
        createElement: (tag) => makeMockEl(tag),
        addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
        removeEventListener: (ev, fn) => {
          if (!docListeners[ev]) return;
          docListeners[ev] = docListeners[ev].filter((f) => f !== fn);
        }
      },
      window: { PiiMasker, localStorage },
      t: makeT('en'),
      ensureModalHydrated: async () => {},
      ensureFeature: async () => {},
      formatPiiDestinationLabel: () => 'Destination model: gpt-4o',
      setPredictStatus: () => {},
      syncPiiMaskSettingsUi: () => {},
      Promise,
      Array,
      String,
      BigInt
    };
    ctx.S = ctx;
    vm.createContext(ctx);
    vm.runInContext(fnHash + '\n' + fnConfirm + '\nthis.showPiiConfirmModalAsync = showPiiConfirmModalAsync;', ctx);

    const payload = {
      maskedText: 'Contact [[MAIL_A]] and [[ORG_A]]',
      hitCount: 2,
      mappings: [
        { token: '[[MAIL_A]]', original: 'alice@example.com', category: 'email', count: 1 },
        { token: '[[ORG_A]]', original: 'Acme Corp', category: 'org', count: 1 }
      ]
    };

    // Case 1: unchecking an item unchecks & disables #pii-confirm-remember, shows note, keeps confirmMode='ask'
    createdInputs.length = 0;
    const p1 = ctx.showPiiConfirmModalAsync(payload);
    await new Promise((r) => setImmediate(r));
    assert.equal(els['pii-confirm-remember'].disabled, false);
    assert.equal(els['pii-confirm-remember-note'].classList.contains('hidden'), true);
    assert.equal(els['pii-confirm-remember'].getAttribute('aria-describedby'), null);

    // User checks remember first, then unchecks a false positive
    els['pii-confirm-remember'].checked = true;
    createdInputs[1].checked = false;
    createdInputs[1].dispatch('change');
    assert.equal(els['pii-confirm-remember'].checked, false, 'unchecking an item unchecks #pii-confirm-remember');
    assert.equal(els['pii-confirm-remember'].disabled, true, 'unchecking an item disables #pii-confirm-remember');
    assert.equal(els['pii-confirm-remember'].getAttribute('aria-describedby'), 'pii-confirm-remember-note');
    assert.equal(els['pii-confirm-remember-label'].classList.contains('is-disabled'), true);
    assert.equal(els['pii-confirm-remember-note'].classList.contains('hidden'), false);

    // Re-checking all items re-enables #pii-confirm-remember and hides the note
    createdInputs[1].checked = true;
    createdInputs[1].dispatch('change');
    assert.equal(els['pii-confirm-remember'].disabled, false, 're-checking all items re-enables #pii-confirm-remember');
    assert.equal(els['pii-confirm-remember'].getAttribute('aria-describedby'), null);
    assert.equal(els['pii-confirm-remember-label'].classList.contains('is-disabled'), false);
    assert.equal(els['pii-confirm-remember-note'].classList.contains('hidden'), true);

    // Uncheck again and send -> confirmMode stays 'ask'
    createdInputs[1].checked = false;
    createdInputs[1].dispatch('change');
    els['btn-pii-confirm-send'].click();
    const res1 = await p1;
    assert.equal(res1.accepted, true);
    assert.equal(PiiMasker.loadMaskSettings(localStorage).confirmMode, 'ask', 'confirmMode stays ask when an item is unchecked');

    // Case 2: sending with all items checked and #pii-confirm-remember checked saves confirmMode='auto'
    createdInputs.length = 0;
    const p2 = ctx.showPiiConfirmModalAsync(payload);
    await new Promise((r) => setImmediate(r));
    assert.equal(els['pii-confirm-remember'].disabled, false);
    els['pii-confirm-remember'].checked = true;
    els['btn-pii-confirm-send'].click();
    const res2 = await p2;
    assert.equal(res2.accepted, true);
    assert.equal(PiiMasker.loadMaskSettings(localStorage).confirmMode, 'auto', 'confirmMode saves auto when all items remain checked');
  }

  // 2i. Dictionary add/remove invokes settingsModalController.updateDirtyUi() and isPiiDictionaryDirty() tracks diffs
  {
    const fnIsDirty = extractFunctionSource(appSrc, 'function isPiiDictionaryDirty(');
    const fnRenderDict = extractFunctionSource(appSrc, 'function renderPiiDictionaryList(');
    const fnAddDict = extractFunctionSource(appSrc, 'function addPendingPiiDictionaryEntry(');

    const store = Object.create(null);
    const localStorage = {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); }
    };
    let dirtyUpdateCalls = 0;
    function makeNode(tag, id = '') {
      const listeners = {};
      const node = {
        tagName: tag.toUpperCase(),
        id,
        className: '',
        textContent: '',
        value: '',
        children: [],
        set innerHTML(v) { if (v === '') node.children = []; },
        get innerHTML() { return ''; },
        setAttribute: () => {},
        appendChild: (c) => { node.children.push(c); return c; },
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
        click: () => { (listeners.click || []).slice().forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} })); },
        focus: () => {}
      };
      return node;
    }
    const els = {
      'cfg-pii-dict-term': makeNode('input', 'cfg-pii-dict-term'),
      'cfg-pii-dict-category': makeNode('select', 'cfg-pii-dict-category'),
      'cfg-pii-dict-list': makeNode('div', 'cfg-pii-dict-list')
    };
    els['cfg-pii-dict-category'].value = 'project';
    const ctx = {
      document: {
        getElementById: (id) => els[id] || null,
        createElement: (tag) => makeNode(tag)
      },
      window: { PiiMasker, localStorage },
      settingsModalController: { updateDirtyUi: () => { dirtyUpdateCalls += 1; } },
      t: makeT('en'),
      Array,
      String,
      JSON
    };
    ctx.S = ctx;
    vm.createContext(ctx);
    vm.runInContext(
      'let pendingPiiDictionary = [];\n' +
      fnIsDirty + '\n' + fnRenderDict + '\n' + fnAddDict +
      '\nthis.isPiiDictionaryDirty = isPiiDictionaryDirty; this.addPendingPiiDictionaryEntry = addPendingPiiDictionaryEntry;',
      ctx
    );

    assert.equal(ctx.isPiiDictionaryDirty(), false);
    els['cfg-pii-dict-term'].value = 'Project Apollo';
    ctx.addPendingPiiDictionaryEntry();
    assert.equal(dirtyUpdateCalls, 1, 'adding entry calls updateDirtyUi()');
    assert.equal(ctx.isPiiDictionaryDirty(), true, 'added entry marks dictionary dirty');

    const removeBtn = els['cfg-pii-dict-list'].children[0].children[2];
    removeBtn.click();
    assert.equal(dirtyUpdateCalls, 2, 'removing entry calls updateDirtyUi()');
    assert.equal(ctx.isPiiDictionaryDirty(), false, 'removing unsaved entry returns to clean state');
  }

  console.log('All pii_ux_localization tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
