// Unit tests for Layer 2 PII fail-closed structured error propagation:
// - backend_proxy.js attaches err.code / err.detail from RpcResponse::err_with_detail
// - preparePromptWithPiiMaskAsync + dispatchProtectedQueryLLM preserve fail-closed security
// - A single localized notice with an "Open AI Models" recovery action is shown (no overwrite by __onLLMResult)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const i18nSrc = fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8');
const goTextSrc = fs.readFileSync(path.join(__dirname, 'go_text.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const i18nCtx = {};
vm.createContext(i18nCtx);
vm.runInContext(i18nSrc + '; this.I18N = I18N;', i18nCtx);
const I18N = i18nCtx.I18N;

const GoText = require('./go_text.js');
const ModelRouter = require('./model_router.js');
const PiiMasker = require('./pii_masker.js');

// Verify app.js contains the fail-closed structured error plumbing and does not drop error objects
assert.ok(appSrc.includes('function showPiiFailClosedNotice('), 'app.js defines showPiiFailClosedNotice');
assert.ok(appSrc.includes("openSettings('model')"), 'app.js wires Open AI Models recovery button to openSettings("model")');
assert.ok(appSrc.includes('suppressToast: Boolean(piiRes.alreadyNotified)'), 'dispatchProtectedQueryLLM suppresses duplicate LLM error toast');
assert.ok(appSrc.includes('window.__onLLMResult = function (reqId, resultText, errorText, meta)'), '__onLLMResult accepts meta option');

// Extract showPiiFailClosedNotice, extractLayer2PiiSpansAsync, preparePromptWithPiiMaskAsync,
// and dispatchProtectedQueryLLM from app.js and execute them in an isolated sandbox.
function extractFunctionSource(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start !== -1, 'Expected function not found in app.js: ' + signature);
  let parenDepth = 0;
  let seenParams = false;
  let braceDepth = 0;
  let inFunc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (!seenParams) {
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) seenParams = true;
      }
      continue;
    }
    if (ch === '{') { braceDepth++; inFunc = true; }
    else if (ch === '}') {
      braceDepth--;
      if (inFunc && braceDepth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('Could not find closing brace for ' + signature);
}

const fnFormatDestination = extractFunctionSource(appSrc, 'function formatPiiDestinationLabel(');
const fnRenderPiiStatus = extractFunctionSource(appSrc, 'function renderPiiStatus(');
const fnBuildCategorySummary = extractFunctionSource(appSrc, 'function buildPiiCategorySummary(');
const fnFormatCategoryCount = extractFunctionSource(appSrc, 'function formatPiiCategoryCountLabel(');
const fnFormatCategoryBreakdown = extractFunctionSource(appSrc, 'function formatPiiCategoryBreakdown(');
const fnFormatStructured = extractFunctionSource(appSrc, 'function formatStructuredBackendError(');
const fnIsCloudEndpoint = extractFunctionSource(appSrc, 'function isCloudEndpoint(');
const fnIsAutocompleteCloud = extractFunctionSource(appSrc, 'function isAutocompleteCloudEndpoint(');
const fnGetActivePii = extractFunctionSource(appSrc, 'function getActivePiiMaskConfig(');
const fnGetActivePiiMaskConfig = fnGetActivePii;
const fnExtractL2 = extractFunctionSource(appSrc, 'async function extractLayer2PiiSpansAsync(');
const fnShowNotice = extractFunctionSource(appSrc, 'function showPiiFailClosedNotice(');
const fnPrepare = extractFunctionSource(appSrc, 'async function preparePromptWithPiiMaskAsync(');
const fnGetLocalCaps = extractFunctionSource(appSrc, 'async function getLocalAiCapabilitiesAsync(');
const fnResolveRouted = extractFunctionSource(appSrc, 'async function resolveRoutedTextModelAsync(');
const fnDispatch = extractFunctionSource(appSrc, 'function dispatchProtectedQueryLLM(');
const fnTriggerAutocomplete = extractFunctionSource(appSrc, 'function triggerAutocompleteDebounced(');
const fnOnAutocompleteResult = extractFunctionSource(appSrc, 'window.__onAutocompleteResult = function (');

async function runFailClosedScenario(lang, rpcError) {
  const shownMessages = [];
  const openSettingsCalls = [];
  const queryLLMCalls = [];
  const llmResults = [];

  const t = (key, params) => {
    let s = I18N[lang][key] !== undefined ? I18N[lang][key] : key;
    if (params && typeof params === 'object') {
      for (const k of Object.keys(params)) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      }
    }
    return s;
  };

  const sandbox = {
    config: { general: { language: lang }, text: { apiBase: 'https://api.openai.com/v1', model: 'gpt-4o' } },
    pendingLLMRequests: new Map([['req-1', { kind: 'ask' }]]),
    t,
    goErr: (e) => GoText.localizeError(e, lang, t),
    isCloudEndpoint: () => true,
    getActivePiiMaskConfig: () => ({ settings: { enabled: true, layer2Enabled: true }, enabledCategories: ['PERSON'] }),
    showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
    openSettings: (tab) => { openSettingsCalls.push(tab); },
    computePayloadFnv1a64: () => 'hash',
    showPiiConfirmModalAsync: async () => ({ accepted: true }),
    formatPiiDestinationLabel: () => 'Cloud',
    console,
    Promise,
    JSON,
    String,
    Boolean,
    Array,
    Math,
    Error
  };
  sandbox.window = {
    GoText,
    PiiMasker: {
      needsLayer2Model: () => true,
      loadDictionary: () => [],
      maskText: (raw) => ({ maskedText: raw, hitCount: 0, mappings: [] })
    },
    backend: {
      extractPiiSpans: () => Promise.reject(rpcError),
      queryLLMAsync: (...args) => { queryLLMCalls.push(args); return Promise.resolve(); }
    },
    __onLLMResult: (reqId, result, error, meta) => {
      llmResults.push({ reqId, result, error, meta });
      // Mirror app.js __onLLMResult toast suppression behavior
      const suppressToast = Boolean(meta && meta.suppressToast);
      if (error && !suppressToast) {
        sandbox.showMessage('LLM Error: ' + error, 5000);
      }
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    [fnFormatStructured, fnExtractL2, fnShowNotice, fnPrepare, fnDispatch].join('\n\n') +
    '\nthis.dispatchProtectedQueryLLM = dispatchProtectedQueryLLM;',
    sandbox
  );

  sandbox.dispatchProtectedQueryLLM('req-1', 'My name is Alice Smith', sandbox.config.text);
  await new Promise((r) => setTimeout(r, 15));

  return { shownMessages, openSettingsCalls, queryLLMCalls, llmResults };
}

async function runRoutedScenario(opts) {
  const lang = (opts && opts.lang) || 'en';
  const shownMessages = [];
  const openSettingsCalls = [];
  const queryLLMCalls = [];
  const llmResults = [];
  let extractPiiSpansCalls = 0;

  const storageMap = new Map();
  if (opts && opts.piiSettings) {
    PiiMasker.saveMaskSettings({
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); }
    }, opts.piiSettings);
  }
  const mockLocalStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); }
  };

  const t = (key, params) => {
    let s = I18N[lang][key] !== undefined ? I18N[lang][key] : key;
    if (params && typeof params === 'object') {
      for (const k of Object.keys(params)) {
        s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      }
    }
    return s;
  };

  const textCfg = (opts && opts.textCfg) || {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    apiKey: 'sk-test'
  };

  const sandbox = {
    config: { general: { language: lang }, text: textCfg },
    pendingLLMRequests: new Map([['req-1', { kind: 'ask' }]]),
    localAiCapsCache: null,
    localAiCapsFetchedAt: 0,
    LOCAL_AI_CAPS_TTL_MS: 30000,
    t,
    goErr: (e) => GoText.localizeError(e, lang, t),
    showMessage: (msg, duration, mOpts) => { shownMessages.push({ msg, duration, opts: mOpts }); },
    openSettings: (tab) => { openSettingsCalls.push(tab); },
    computePayloadFnv1a64: () => 'hash',
    showPiiConfirmModalAsync: async () => ({ accepted: true }),
    formatPiiDestinationLabel: () => 'Cloud',
    console,
    URL,
    Date,
    Object,
    RegExp,
    Promise,
    JSON,
    String,
    Boolean,
    Array,
    Math,
    Error
  };
  sandbox.window = {
    GoText,
    ModelRouter,
    PiiMasker,
    localStorage: mockLocalStorage,
    backend: {
      getDecisionStatus: async () => ({ installed: false, available: false }),
      getLiteStatus: async () => ({ installed: false, available: false }),
      getPiiModelStatus: (opts && opts.getPiiModelStatus) || (async () => ({ installed: false, available: false })),
      extractPiiSpans: () => {
        extractPiiSpansCalls += 1;
        if (opts && opts.extractError) return Promise.reject(opts.extractError);
        return Promise.resolve([]);
      },
      queryLLMAsync: (...args) => { queryLLMCalls.push(args); return Promise.resolve(); }
    },
    __onLLMResult: (reqId, result, error, meta) => {
      llmResults.push({ reqId, result, error, meta });
      const suppressToast = Boolean(meta && meta.suppressToast);
      if (error && !suppressToast) {
        sandbox.showMessage('LLM Error: ' + error, 5000);
      }
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(
    [
      fnIsCloudEndpoint,
      fnGetActivePiiMaskConfig,
      fnFormatStructured,
      fnExtractL2,
      fnShowNotice,
      fnPrepare,
      fnGetLocalCaps,
      fnResolveRouted,
      fnDispatch
    ].join('\n\n') +
    '\nthis.resolveRoutedTextModelAsync = resolveRoutedTextModelAsync;' +
    '\nthis.dispatchProtectedQueryLLM = dispatchProtectedQueryLLM;',
    sandbox
  );

  const promptPayload = (opts && opts.promptPayload) || 'Please summarize the meeting notes with Jane Doe from Example Corp.';
  const routed = await sandbox.resolveRoutedTextModelAsync({
    inputText: promptPayload,
    instruction: 'summarize',
    opKind: 'ask',
    promptPayload
  });
  sandbox.dispatchProtectedQueryLLM('req-1', routed.prompt, routed.cfg);
  await new Promise((r) => setTimeout(r, 15));

  return { routed, extractPiiSpansCalls, shownMessages, openSettingsCalls, queryLLMCalls, llmResults };
}

(async () => {
  // 1. Missing Layer 2 PII model in English
  {
    const err = new Error('Layer 2 PII model not installed: C:\\Users\\alice\\AppData\\Local\\syki\\models\\pii-filter\\model.onnx');
    err.code = 'PII_MODEL_NOT_INSTALLED';
    const res = await runFailClosedScenario('en', err);

    assert.strictEqual(res.queryLLMCalls.length, 0, 'fail-closed: cloud LLM must NOT be called');
    assert.strictEqual(res.shownMessages.length, 1, 'exactly one localized fail-closed notice must be shown (not overwritten by __onLLMResult)');
    assert.ok(res.shownMessages[0].msg.includes(I18N.en.errCodePiiModelMissing), 'notice uses localized PII_MODEL_NOT_INSTALLED copy');
    assert.ok(!res.shownMessages[0].msg.includes('C:\\Users'), 'raw filesystem path must not leak into notice');
    assert.ok(res.shownMessages[0].opts && res.shownMessages[0].opts.action, 'notice includes recovery action button');
    assert.strictEqual(res.shownMessages[0].opts.action.label, I18N.en.piiOpenAiModelsBtn);
    res.shownMessages[0].opts.action.onClick();
    assert.deepStrictEqual(res.openSettingsCalls, ['model'], 'Open AI Models button opens Settings on the model tab');
    assert.strictEqual(res.llmResults.length, 1);
    assert.strictEqual(res.llmResults[0].meta.suppressToast, true);
    console.log('PASS: Layer 2 PII missing model fail-closed (en)');
  }

  // 2. SHA-256 mismatch in Japanese
  {
    const err = new Error('PII model SHA-256 mismatch: expected deadbeef got cafebabe');
    err.code = 'PII_MODEL_SHA256_MISMATCH';
    const res = await runFailClosedScenario('ja', err);

    assert.strictEqual(res.queryLLMCalls.length, 0, 'fail-closed: cloud LLM must NOT be called on checksum mismatch');
    assert.strictEqual(res.shownMessages.length, 1, 'exactly one localized notice in ja');
    assert.ok(res.shownMessages[0].msg.includes(I18N.ja.errCodePiiSha256Mismatch), 'notice uses localized Japanese SHA-256 copy');
    assert.ok(!res.shownMessages[0].msg.includes('deadbeef'), 'raw hash must not leak into notice');
    assert.strictEqual(res.shownMessages[0].opts.action.label, I18N.ja.piiOpenAiModelsBtn);
    console.log('PASS: Layer 2 PII SHA-256 mismatch fail-closed (ja)');
  }

  // 3. Empty baseUrl classification & default cloud host resolution (aligned with backend LlmConfig)
  {
    const t = (key, params) => {
      let s = I18N.en[key] !== undefined ? I18N.en[key] : key;
      if (params && typeof params === 'object') {
        for (const k of Object.keys(params)) {
          s = s.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
        }
      }
      return s;
    };

    const queryLLMCalls = [];
    const sandbox = {
      config: { general: { language: 'en' }, text: { provider: '', baseUrl: '', model: '' } },
      pendingLLMRequests: new Map(),
      t,
      goErr: (e) => GoText.localizeError(e, 'en', t),
      getActivePiiMaskConfig: () => ({
        settings: { enabled: true, confirmMode: 'auto', groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true } },
        enabledCategories: PiiMasker.resolveEnabledCategories({
          enabled: true,
          confirmMode: 'auto',
          groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
        })
      }),
      showMessage: () => {},
      openSettings: () => {},
      computePayloadFnv1a64: (txt) => 'hash:' + String(txt || '').length,
      showPiiConfirmModalAsync: async () => ({ accepted: true }),
      URL,
      console,
      Promise,
      JSON,
      String,
      Boolean,
      Array,
      Math,
      Number,
      Object,
      Error
    };
    sandbox.window = {
      GoText,
      PiiMasker,
      backend: {
        queryLLMAsync: (...args) => { queryLLMCalls.push(args); return Promise.resolve(); }
      },
      __onLLMResult: () => {}
    };

    vm.createContext(sandbox);
    vm.runInContext(
      [
        fnIsCloudEndpoint,
        fnFormatDestination,
        fnBuildCategorySummary,
        fnFormatCategoryCount,
        fnFormatCategoryBreakdown,
        fnFormatStructured,
        fnExtractL2,
        fnShowNotice,
        fnPrepare,
        fnDispatch
      ].join('\n\n') +
      '\nthis.isCloudEndpoint = isCloudEndpoint;\nthis.formatPiiDestinationLabel = formatPiiDestinationLabel;\nthis.preparePromptWithPiiMaskAsync = preparePromptWithPiiMaskAsync;\nthis.dispatchProtectedQueryLLM = dispatchProtectedQueryLLM;',
      sandbox
    );

    const inertPrompt = 'Contact alice@example.com with token sk-test12345678901234567890';
    const cloudCases = [
      { cfg: { provider: 'openai', baseUrl: '', model: 'gpt-4o-mini' }, expectedHost: 'api.openai.com' },
      { cfg: { provider: 'anthropic', baseUrl: '', model: 'claude-3-5-sonnet-latest' }, expectedHost: 'api.anthropic.com' },
      { cfg: { provider: 'gemini', baseUrl: '', model: 'gemini-2.5-flash' }, expectedHost: 'generativelanguage.googleapis.com' },
      { cfg: { provider: '', baseUrl: '', model: 'gpt-4o-mini' }, expectedHost: 'api.openai.com' }
    ];

    for (let i = 0; i < cloudCases.length; i++) {
      const { cfg, expectedHost } = cloudCases[i];
      assert.strictEqual(
        sandbox.isCloudEndpoint(cfg),
        true,
        `isCloudEndpoint must fail closed (true) for empty baseUrl with provider="${cfg.provider}"`
      );
      const destLabel = sandbox.formatPiiDestinationLabel(cfg);
      assert.ok(
        destLabel.includes(expectedHost),
        `formatPiiDestinationLabel must resolve default host ${expectedHost} for provider="${cfg.provider}", got: ${destLabel}`
      );

      const prep = await sandbox.preparePromptWithPiiMaskAsync(inertPrompt, cfg);
      assert.strictEqual(prep.cancelled, false);
      assert.ok(!prep.prompt.includes('alice@example.com'), `preparePromptWithPiiMaskAsync must mask email for provider="${cfg.provider}"`);
      assert.ok(!prep.prompt.includes('sk-test12345678901234567890'), `preparePromptWithPiiMaskAsync must mask secret token for provider="${cfg.provider}"`);

      const reqId = `req-cloud-${i}`;
      sandbox.pendingLLMRequests.set(reqId, { kind: 'ask' });
      const prevCount = queryLLMCalls.length;
      sandbox.dispatchProtectedQueryLLM(reqId, inertPrompt, cfg);
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(queryLLMCalls.length, prevCount + 1, `dispatchProtectedQueryLLM must invoke queryLLMAsync for provider="${cfg.provider}"`);
      const sentPrompt = queryLLMCalls[queryLLMCalls.length - 1][1];
      assert.ok(!sentPrompt.includes('alice@example.com'), `dispatched prompt must not contain raw email for provider="${cfg.provider}"`);
      assert.ok(!sentPrompt.includes('sk-test12345678901234567890'), `dispatched prompt must not contain raw secret for provider="${cfg.provider}"`);
    }

    // Explicitly local providers with empty baseUrl remain local and unmasked
    const localCases = [
      { provider: 'ollama', baseUrl: '', model: 'qwen2.5:7b' },
      { provider: 'syki-lite', baseUrl: '', model: 'gemma-3-1b' },
      { provider: 'syki-diagram', baseUrl: '', model: 'syki-diagram' },
      { provider: 'syki-ghost', baseUrl: '', model: 'syki-ghost' },
      { provider: 'syki-decision', baseUrl: '', model: 'syki-decision' },
      { provider: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', model: 'local-model' },
      { provider: 'openai', baseUrl: 'http://localhost:8080/v1', model: 'local-model' },
      { provider: 'openai', baseUrl: 'http://[::1]:8080/v1', model: 'local-model' },
      { provider: 'openai', baseUrl: 'http://llm.local/v1', model: 'local-model' },
      { provider: 'openai', baseUrl: 'http://llm.localhost/v1', model: 'local-model' }
    ];
    for (let i = 0; i < localCases.length; i++) {
      const cfg = localCases[i];
      assert.strictEqual(
        sandbox.isCloudEndpoint(cfg),
        false,
        `isCloudEndpoint must return false for local config provider="${cfg.provider}" baseUrl="${cfg.baseUrl}"`
      );
    }

    // Explicit remote baseUrl with ollama provider must still fail closed as cloud
    assert.strictEqual(
      sandbox.isCloudEndpoint({ provider: 'ollama', baseUrl: 'https://remote-ollama.example.com', model: 'qwen2.5:7b' }),
      true,
      'isCloudEndpoint must return true for remote baseUrl even when provider is ollama'
    );

    // Local ollama & syki-lite with empty baseUrl skip masking
    for (const localCfg of [
      { provider: 'ollama', baseUrl: '', model: 'qwen2.5:7b' },
      { provider: 'syki-lite', baseUrl: '', model: 'gemma-3-1b' }
    ]) {
      const prep = await sandbox.preparePromptWithPiiMaskAsync(inertPrompt, localCfg);
      assert.strictEqual(prep.prompt, inertPrompt, `local provider="${localCfg.provider}" must not mask prompt`);
    }

    console.log('PASS: empty baseUrl fails closed to cloud PII masking and resolves default cloud hosts');
  }

  // 4. renderPiiStatus handles unconfigured config.text cleanly without showing #stat-pii
  {
    const classes = new Set(['hidden']);
    const attrs = {};
    const statPii = {
      title: '',
      classList: {
        toggle: (name, force) => {
          if (force) classes.add(name);
          else classes.delete(name);
        }
      },
      setAttribute: (k, v) => { attrs[k] = String(v); }
    };
    const statusSandbox = {
      config: { text: { provider: '', baseUrl: '', model: '' } },
      statPii,
      isPiiMaskActive: () => true,
      t: (k) => k,
      URL,
      String,
      Boolean
    };
    vm.createContext(statusSandbox);
    vm.runInContext(
      [fnIsCloudEndpoint, fnRenderPiiStatus].join('\n\n') +
      '\nthis.renderPiiStatus = renderPiiStatus;\nthis.isCloudEndpoint = isCloudEndpoint;',
      statusSandbox
    );

    // Unconfigured: isCloudEndpoint fails closed (true), but #stat-pii stays hidden
    assert.strictEqual(statusSandbox.isCloudEndpoint(statusSandbox.config.text), true);
    statusSandbox.renderPiiStatus();
    assert.strictEqual(classes.has('hidden'), true, 'renderPiiStatus must hide #stat-pii when config.text is completely unconfigured');

    // Configured cloud provider with empty baseUrl: #stat-pii becomes visible
    statusSandbox.config.text = { provider: 'openai', baseUrl: '', model: 'gpt-4o-mini' };
    statusSandbox.renderPiiStatus();
    assert.strictEqual(classes.has('hidden'), false, 'renderPiiStatus must show #stat-pii for configured empty-baseUrl cloud provider');

    // Configured local ollama with empty baseUrl: #stat-pii stays hidden
    statusSandbox.config.text = { provider: 'ollama', baseUrl: '', model: 'qwen2.5:7b' };
    statusSandbox.renderPiiStatus();
    assert.strictEqual(classes.has('hidden'), true, 'renderPiiStatus must hide #stat-pii for local ollama provider');

    console.log('PASS: renderPiiStatus handles unconfigured, cloud-default, and local configs cleanly');
  }

  // --- Cloud autocomplete PII masking, fail-closed, local bypass, and unmasking ---
  function createAutocompleteSandbox(opts) {
    const autocompleteCalls = [];
    const extractCalls = [];
    const ghostRenders = [];
    const predictStatuses = [];
    let maskTextCalls = 0;
    let reqSeq = 0;

    const storageMap = new Map();
    const localStorage = {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(k, String(v)); }
    };
    if (opts.maskSettings) {
      PiiMasker.saveMaskSettings(localStorage, opts.maskSettings);
    }

    const wrappedPiiMasker = Object.assign({}, PiiMasker, {
      maskText: (...args) => {
        maskTextCalls += 1;
        return PiiMasker.maskText(...args);
      }
    });

    const pendingTimers = [];
    const editorEl = {
      value: opts.editorValue,
      selectionStart: opts.cursor,
      selectionEnd: opts.cursor
    };

    const sandbox = {
      URL,
      config: {
        general: { language: 'en' },
        autocomplete: Object.assign({ enabled: true, delayMs: 300 }, opts.autocompleteCfg || {})
      },
      editorEl,
      autocompleteTimer: null,
      isPreviewMode: false,
      isComposing: false,
      activeTabId: 'tab-1',
      activeImeSuggestion: null,
      currentAutocompleteReqId: null,
      pendingAutocomplete: null,
      checkImeSuggestion: () => false,
      clearGhostText: () => {},
      renderGhostText: (prefix, suggestion) => { ghostRenders.push({ prefix, suggestion }); },
      setPredictStatus: (state, detail) => { predictStatuses.push({ state, detail }); },
      describeLlmFailure: (err) => ({ summary: String(err) }),
      genReqId: (p) => `${p}${++reqSeq}`,
      t: (key) => (I18N.en[key] !== undefined ? I18N.en[key] : key),
      setTimeout: (fn) => {
        const id = pendingTimers.length + 1;
        pendingTimers.push({ id, fn, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const entry = pendingTimers.find((t) => t.id === id);
        if (entry) entry.cleared = true;
      },
      console,
      Promise,
      JSON,
      String,
      Boolean,
      Array,
      Math,
      Error
    };
    sandbox.window = {
      localStorage,
      PiiMasker: wrappedPiiMasker,
      backend: {
        extractPiiSpans: (raw) => {
          extractCalls.push(raw);
          if (opts.extractPiiSpans) return opts.extractPiiSpans(raw, sandbox);
          return Promise.resolve([]);
        },
        autocompleteAsync: (reqId, prefix, suffix, cfgJson) => {
          autocompleteCalls.push({ reqId, prefix, suffix, cfgJson });
          return Promise.resolve();
        }
      }
    };

    vm.createContext(sandbox);
    vm.runInContext(
      [
        fnIsCloudEndpoint,
        fnIsAutocompleteCloud,
        fnGetActivePii,
        fnExtractL2,
        fnTriggerAutocomplete,
        fnOnAutocompleteResult
      ].join('\n\n') +
      '\nthis.triggerAutocompleteDebounced = triggerAutocompleteDebounced;' +
      '\nthis.getPendingAutocomplete = () => pendingAutocomplete;' +
      '\nthis.setCurrentAutocompleteReqId = (v) => { currentAutocompleteReqId = v; };',
      sandbox
    );

    return {
      sandbox,
      autocompleteCalls,
      extractCalls,
      ghostRenders,
      predictStatuses,
      getMaskTextCalls: () => maskTextCalls,
      async flushTimers() {
        const active = pendingTimers.filter((t) => !t.cleared);
        pendingTimers.length = 0;
        for (const item of active) {
          await item.fn();
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };
  }

  // 3. Cloud autocomplete masks prefix & suffix (auto mode) and unmasks ghost suggestion
  {
    const line1 = 'Contact: alice@example.com, API_KEY=sk-test123456789012 ';
    const line2 = '\nBackup: bob@example.com';
    const ctx = createAutocompleteSandbox({
      editorValue: line1 + line2,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
      }
    });

    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.autocompleteCalls.length, 1, 'cloud autocomplete should dispatch once in auto mode');
    const call = ctx.autocompleteCalls[0];
    const leaked = [];
    if (call.prefix.includes('alice@example.com')) leaked.push('prefix_email');
    if (call.prefix.includes('sk-test123456789012')) leaked.push('prefix_api_key');
    if (call.suffix.includes('bob@example.com')) leaked.push('suffix_email');
    assert.deepStrictEqual(leaked, [], 'cloud autocomplete must not leak raw PII or secrets');

    const pending = ctx.sandbox.getPendingAutocomplete();
    assert.strictEqual(pending.prefix, line1, 'pendingAutocomplete.prefix keeps original unmasked prefix for cursor-drift checks');
    assert.ok(Array.isArray(pending.piiMappings) && pending.piiMappings.length >= 2, 'pendingAutocomplete stores piiMappings');

    const aliceMapping = pending.piiMappings.find((m) => m.original === 'alice@example.com');
    const bobMapping = pending.piiMappings.find((m) => m.original === 'bob@example.com');
    assert.ok(aliceMapping && bobMapping, 'both emails must have reversible mappings');

    ctx.sandbox.window.__onAutocompleteResult(call.reqId, `or reach ${aliceMapping.token} / ${bobMapping.token}`, '');
    assert.strictEqual(ctx.ghostRenders.length, 1, 'ghost suggestion should render after unmasking');
    assert.strictEqual(ctx.ghostRenders[0].prefix, line1);
    assert.strictEqual(ctx.ghostRenders[0].suggestion, 'or reach alice@example.com / bob@example.com', 'placeholder tokens must be restored in ghost suggestion');
    console.log('PASS: Cloud autocomplete masks prefix/suffix and restores tokens in __onAutocompleteResult');
  }

  // 4. Empty baseUrl with non-ghost model is treated as cloud and masked
  {
    const line1 = 'Email alice@example.com ';
    const ctx = createAutocompleteSandbox({
      editorValue: line1,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: '', model: 'gpt-4o-mini' },
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
      }
    });

    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.autocompleteCalls.length, 1);
    assert.ok(!ctx.autocompleteCalls[0].prefix.includes('alice@example.com'), 'empty baseUrl with non-ghost model must be masked as cloud');
    console.log('PASS: Empty baseUrl with non-ghost model treated as cloud');
  }

  // 5. Fail-closed abort when Layer 2 extractPiiSpans rejects
  {
    const line1 = 'Contact Alice Smith at alice@example.com ';
    const ctx = createAutocompleteSandbox({
      editorValue: line1,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, entities: true, contact: true, id: true, fin: false, tech: false }
      },
      extractPiiSpans: () => Promise.reject(new Error('ONNX model missing'))
    });

    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.extractCalls.length, 1, 'Layer 2 extractor should be invoked');
    assert.strictEqual(ctx.autocompleteCalls.length, 0, 'fail-closed: autocompleteAsync must NOT be called when Layer 2 rejects');
    console.log('PASS: Cloud autocomplete fails closed when Layer 2 extractPiiSpans rejects');
  }

  // 6. Abort when confirmMode requires interactive confirmation ('ask') and PII is detected
  {
    const line1 = 'Contact alice@example.com ';
    const ctx = createAutocompleteSandbox({
      editorValue: line1,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      maskSettings: {
        enabled: true,
        confirmMode: 'ask',
        groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
      }
    });

    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.autocompleteCalls.length, 0, 'cloud autocomplete must abort when confirmMode=ask and PII is found');
    console.log('PASS: Cloud autocomplete aborts when confirmMode requires interactive confirmation');
  }

  // 7. Stale request aborted if user types / reqId changes during async Layer 2 extraction
  {
    const line1 = 'Contact Alice Smith ';
    const ctx = createAutocompleteSandbox({
      editorValue: line1,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, entities: true, contact: true, id: true, fin: false, tech: false }
      },
      extractPiiSpans: async (_raw, sb) => {
        sb.setCurrentAutocompleteReqId('ac_newer');
        return [];
      }
    });

    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.autocompleteCalls.length, 0, 'stale autocomplete request must not dispatch after reqId changes');
    console.log('PASS: Stale cloud autocomplete request aborted after async Layer 2');
  }

  // 8. Local bypass for 127.0.0.1 and syki-ghost:// (zero-overhead path without masking)
  for (const localCfg of [
    { baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' },
    { baseUrl: 'syki-ghost://local', model: 'syki-ghost' },
    { baseUrl: '', model: 'syki-ghost' }
  ]) {
    const line1 = 'Contact: alice@example.com, API_KEY=sk-test123456789012 ';
    const line2 = '\nBackup: bob@example.com';
    const ctx = createAutocompleteSandbox({
      editorValue: line1 + line2,
      cursor: line1.length,
      autocompleteCfg: localCfg,
      maskSettings: {
        enabled: true,
        confirmMode: 'ask',
        groups: { key: true, entities: true, contact: true, id: true, fin: true, tech: true }
      }
    });

    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.getMaskTextCalls(), 0, 'local autocomplete must not invoke PiiMasker.maskText');
    assert.strictEqual(ctx.extractCalls.length, 0, 'local autocomplete must not invoke extractPiiSpans');
    assert.strictEqual(ctx.autocompleteCalls.length, 1, 'local autocomplete must dispatch directly');
    assert.strictEqual(ctx.autocompleteCalls[0].prefix, line1);
    assert.strictEqual(ctx.autocompleteCalls[0].suffix, line2);
  }
  console.log('PASS: Local autocomplete bypasses PII masking (127.0.0.1, syki-ghost://, empty+syki-ghost)');

  // 3. Routed cloud request must stay fail-closed when getPiiModelStatus reports uninstalled
  {
    const err = new Error('Layer 2 PII model not installed');
    err.code = 'PII_MODEL_NOT_INSTALLED';
    const res = await runRoutedScenario({
      lang: 'en',
      getPiiModelStatus: async () => ({ installed: false, available: false }),
      extractError: err
    });

    assert.strictEqual(res.routed.piiMode, 'layer2_filter', 'cloud route must keep layer2_filter piiMode even when filterInstalled is false');
    assert.strictEqual(res.extractPiiSpansCalls, 1, 'Layer 2 extractor must be invoked for standard PII settings');
    assert.strictEqual(res.queryLLMCalls.length, 0, 'fail-closed: routed cloud LLM must NOT be called when Layer 2 model is missing');
    assert.strictEqual(res.shownMessages.length, 1, 'exactly one fail-closed notice must be shown');
    assert.ok(res.shownMessages[0].msg.includes(I18N.en.errCodePiiModelMissing));
    console.log('PASS: Routed cloud request stays fail-closed when getPiiModelStatus reports uninstalled');
  }

  // 4. Routed cloud request with minimal preset skips Layer 2 without failing closed
  {
    const err = new Error('Layer 2 PII model not installed');
    err.code = 'PII_MODEL_NOT_INSTALLED';
    const res = await runRoutedScenario({
      lang: 'en',
      piiSettings: { enabled: true, preset: 'minimal', confirmMode: 'auto' },
      getPiiModelStatus: async () => ({ installed: false, available: false }),
      extractError: err
    });

    assert.strictEqual(res.routed.piiMode, 'layer2_filter');
    assert.strictEqual(res.extractPiiSpansCalls, 0, 'minimal preset does not require Layer 2 model');
    assert.strictEqual(res.queryLLMCalls.length, 1, 'cloud LLM is allowed when user chose minimal preset');
    console.log('PASS: Routed cloud request with minimal preset skips Layer 2 cleanly');
  }

  // 5. Routed local endpoint continues to receive skip_local and bypass PII masking
  {
    const err = new Error('Layer 2 PII model not installed');
    err.code = 'PII_MODEL_NOT_INSTALLED';
    const res = await runRoutedScenario({
      lang: 'en',
      textCfg: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3', apiKey: '' },
      getPiiModelStatus: async () => ({ installed: false, available: false }),
      extractError: err
    });

    assert.strictEqual(res.routed.piiMode, 'skip_local', 'local endpoint must receive skip_local');
    assert.strictEqual(res.extractPiiSpansCalls, 0, 'local endpoint must not invoke Layer 2 extractor');
    assert.strictEqual(res.queryLLMCalls.length, 1, 'local endpoint must dispatch directly');
    console.log('PASS: Routed local endpoint receives skip_local and bypasses PII masking');
  }

  console.log('All pii_fail_closed tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
