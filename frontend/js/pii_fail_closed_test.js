// Unit tests for Layer 2 PII fail-closed structured error propagation:
// - backend_proxy.js attaches err.code / err.detail from RpcResponse::err_with_detail
// - preparePromptWithPiiMaskAsync + dispatchProtectedQueryLLM preserve fail-closed security
// - A single localized notice with an "Open AI Models" recovery action is shown (no overwrite by __onLLMResult)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const { loadI18n, createTranslator, createMemoryStorage } = require('../../tests/helpers/vm_harness.js');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');

const appSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const I18N = loadI18n();

function makeOnLlmResult(llmResults, sandbox) {
  return (reqId, result, error, meta) => {
    llmResults.push({ reqId, result, error, meta });
    const suppressToast = Boolean(meta && meta.suppressToast);
    if (error && !suppressToast) {
      sandbox.showMessage('LLM Error: ' + error, 5000);
    }
  };
}

const GoText = require('./go_text.js');
const IntentRouter = require('./intent_router.js');
const ModelRouter = require('./model_router.js');
const PiiMasker = require('./pii_masker.js');
const SecretStrip = require('./secret_strip.js');

// Verify app.js contains the fail-closed structured error plumbing and does not drop error objects
assert.ok(appSrc.includes('function showPiiFailClosedNotice('), 'app.js defines showPiiFailClosedNotice');
assert.ok(appSrc.includes("openSettings('model')"), 'app.js wires Open AI Models recovery button to openSettings("model")');
assert.ok(appSrc.includes('suppressToast: Boolean(piiRes.alreadyNotified)'), 'dispatchProtectedQueryLLM suppresses duplicate LLM error toast');
assert.ok(appSrc.includes('window.__onLLMResult = function (reqId, resultText, errorText, meta)'), '__onLLMResult accepts meta option');

// Extract showPiiFailClosedNotice, extractLayer2PiiSpansAsync, preparePromptWithPiiMaskAsync,
// and dispatchProtectedQueryLLM from app.js and execute them in an isolated sandbox.

const fnFormatDestination = extractFunctionSource(appSrc, 'function formatPiiDestinationLabel(');
const fnRefreshStatusAI = extractFunctionSource(appSrc, 'function refreshStatusAI(');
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
const fnResolveEffectiveDecision = extractFunctionSource(appSrc, 'function resolveEffectiveDecisionConfig(');
const fnQueryDecisionModel = extractFunctionSource(appSrc, 'async function queryDecisionModel(');
const fnDispatch = extractFunctionSource(appSrc, 'function dispatchProtectedQueryLLM(');
const fnTriggerAutocomplete = extractFunctionSource(appSrc, 'function triggerAutocompleteDebounced(');
const fnOnAutocompleteResult = extractFunctionSource(appSrc, 'window.__onAutocompleteResult = function (');

async function runFailClosedScenario(lang, rpcError) {
  const shownMessages = [];
  const openSettingsCalls = [];
  const queryLLMCalls = [];
  const llmResults = [];

  const t = createTranslator(I18N, lang);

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
    __onLLMResult: makeOnLlmResult(llmResults, sandbox),
  };

  sandbox.S = sandbox;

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

  const mockLocalStorage = createMemoryStorage();
  if (opts && opts.piiSettings) {
    PiiMasker.saveMaskSettings(mockLocalStorage, opts.piiSettings);
  }

  const t = createTranslator(I18N, lang);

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
      getDecisionStatus: async () => ({ installed: false, runtimeInstalled: false, modelInstalled: false }),
      getLiteStatus: async () => ({ installed: false, anyModelInstalled: false, runtimeInstalled: false }),
      getPiiModelStatus: (opts && opts.getPiiModelStatus) || (async () => ({ installed: false, available: false })),
      extractPiiSpans: () => {
        extractPiiSpansCalls += 1;
        if (opts && opts.extractError) return Promise.reject(opts.extractError);
        return Promise.resolve([]);
      },
      queryLLMAsync: (...args) => { queryLLMCalls.push(args); return Promise.resolve(); }
    },
    __onLLMResult: makeOnLlmResult(llmResults, sandbox),
  };

  sandbox.S = sandbox;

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
    const t = createTranslator(I18N, 'en');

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

    sandbox.S = sandbox;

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

  // 4. refreshStatusAI handles unconfigured, cloud-default, and local configs cleanly on #stat-ai
  {
    const attrs = {};
    const statAi = {
      title: '',
      textContent: '',
      style: { setProperty() {}, removeProperty() {} },
      classList: createMockClassList(),
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; }
    };
    let configured = false;
    let piiActive = true;
    const statusSandbox = {
      window: {},
      document: { getElementById: (id) => (id === 'stat-ai' ? statAi : null) },
      config: { text: { provider: '', baseUrl: '', model: '' } },
      getActiveModelDownload: () => null,
      isLlmConfigured: () => configured,
      isPiiMaskActive: () => piiActive,
      t: (k) => k,
      URL,
      String,
      Boolean
    };
    statusSandbox.S = statusSandbox;
    vm.createContext(statusSandbox);
    vm.runInContext(
      [fnIsCloudEndpoint, fnRefreshStatusAI].join('\n\n') +
      '\nthis.refreshStatusAI = refreshStatusAI;\nthis.isCloudEndpoint = isCloudEndpoint;',
      statusSandbox
    );

    // Unconfigured: isCloudEndpoint fails closed (true), but #stat-ai omits data-pii
    assert.strictEqual(statusSandbox.isCloudEndpoint(statusSandbox.config.text), true);
    configured = false;
    statusSandbox.refreshStatusAI();
    assert.strictEqual(statAi.getAttribute('data-pii'), null, 'refreshStatusAI must omit data-pii when config.text is unconfigured');

    // Configured cloud provider with empty baseUrl: #stat-ai exposes data-pii="on" / "off"
    configured = true;
    statusSandbox.config.text = { provider: 'openai', baseUrl: '', model: 'gpt-4o-mini' };
    statusSandbox.refreshStatusAI();
    assert.strictEqual(statAi.getAttribute('data-pii'), 'on', 'refreshStatusAI must set data-pii="on" for configured empty-baseUrl cloud provider');
    assert.strictEqual(statAi.title, 'statAiTitleCloudPiiOn');
    assert.strictEqual(statAi.getAttribute('aria-label'), 'statAiAriaCloudPiiOn');

    piiActive = false;
    statusSandbox.refreshStatusAI();
    assert.strictEqual(statAi.getAttribute('data-pii'), 'off', 'refreshStatusAI must set data-pii="off" when cloud masking is disabled');
    assert.strictEqual(statAi.title, 'statAiTitleCloudPiiOff');
    assert.strictEqual(statAi.getAttribute('aria-label'), 'statAiAriaCloudPiiOff');

    // Configured local ollama with empty baseUrl: #stat-ai omits data-pii
    piiActive = true;
    statusSandbox.config.text = { provider: 'ollama', baseUrl: '', model: 'qwen2.5:7b' };
    statusSandbox.refreshStatusAI();
    assert.strictEqual(statAi.getAttribute('data-pii'), null, 'refreshStatusAI must omit data-pii for local ollama provider');
    assert.strictEqual(statAi.getAttribute('aria-label'), null, 'refreshStatusAI must clear cloud aria-label for local ollama provider');

    console.log('PASS: refreshStatusAI handles unconfigured, cloud-default, and local configs cleanly');
  }

  // --- Cloud autocomplete PII masking, fail-closed, local bypass, and unmasking ---
  function createAutocompleteSandbox(opts) {
    const autocompleteCalls = [];
    const extractCalls = [];
    const ghostRenders = [];
    const predictStatuses = [];
    let maskTextCalls = 0;
    let reqSeq = 0;

    const localStorage = createMemoryStorage();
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

    sandbox.S = sandbox;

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
  const autoMaskNoEntities = {
    enabled: true,
    confirmMode: 'auto',
    groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
  };
  const autoMaskWithEntities = {
    enabled: true,
    confirmMode: 'auto',
    groups: { key: true, entities: true, contact: true, id: true, fin: false, tech: false }
  };

  {
    const line1 = 'Contact: alice@example.com, API_KEY=sk-test123456789012 ';
    const line2 = '\nBackup: bob@example.com';
    const ctx = createAutocompleteSandbox({
      editorValue: line1 + line2,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      maskSettings: autoMaskNoEntities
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
      maskSettings: autoMaskNoEntities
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
      maskSettings: autoMaskWithEntities,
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
    assert.ok(
      ctx.predictStatuses.some((s) => s.state === 'paused'),
      'cloud autocomplete must set paused status when confirmMode=ask detects PII'
    );

    // Moving to clean text with no PII hits proceeds and clears paused status ('busy' -> 'ok')
    const cleanText = 'Hello world today ';
    ctx.sandbox.editorEl.value = cleanText;
    ctx.sandbox.editorEl.selectionStart = cleanText.length;
    ctx.sandbox.editorEl.selectionEnd = cleanText.length;
    ctx.sandbox.triggerAutocompleteDebounced();
    await ctx.flushTimers();

    assert.strictEqual(ctx.autocompleteCalls.length, 1, 'clean text must dispatch autocompleteAsync');
    assert.strictEqual(ctx.predictStatuses[ctx.predictStatuses.length - 1].state, 'busy', 'clean request must leave paused state');
    ctx.sandbox.window.__onAutocompleteResult(ctx.autocompleteCalls[0].reqId, 'and tomorrow', '');
    assert.strictEqual(ctx.predictStatuses[ctx.predictStatuses.length - 1].state, 'ok', 'completed clean request must reset status to ok');
    console.log('PASS: Cloud autocomplete aborts with paused status in ask mode and clears on clean text');
  }

  // 7. Stale request aborted if user types / reqId changes during async Layer 2 extraction
  {
    const line1 = 'Contact Alice Smith ';
    const ctx = createAutocompleteSandbox({
      editorValue: line1,
      cursor: line1.length,
      autocompleteCfg: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      maskSettings: autoMaskWithEntities,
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

  // --- Cloud decision model PII masking, fail-closed, confirmMode=ask, and local syki-decision routing ---
  function createDecisionSandbox(opts) {
    const o = opts || {};
    const decisionCalls = [];
    const extractCalls = [];
    let maskTextCalls = 0;
    let confirmModalCalls = 0;
    let reqSeq = 0;

    const localStorage = createMemoryStorage();
    if (o.maskSettings) {
      PiiMasker.saveMaskSettings(localStorage, o.maskSettings);
    }

    const wrappedPiiMasker = Object.assign({}, PiiMasker, {
      maskText: (...args) => {
        maskTextCalls += 1;
        return PiiMasker.maskText(...args);
      }
    });

    const t = createTranslator(I18N, 'en');

    const pendingDecisionRequests = new Map();
    const loadScriptCalls = [];
    const shownMessages = [];
    const sandbox = {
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
      Number,
      Error,
      setTimeout,
      clearTimeout,
      console,
      config: {
        general: { language: 'en' },
        action: o.actionCfg !== undefined ? o.actionCfg : {
          enabled: true,
          intentRouter: true,
          baseUrl: 'https://openrouter.ai/api/v1',
          model: 'gemini-decision-1',
          apiKey: 'sk-or-test'
        },
        text: o.textCfg !== undefined ? o.textCfg : {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          apiKey: 'sk-openai-test'
        }
      },
      localAiCapsCache: null,
      localAiCapsFetchedAt: 0,
      LOCAL_AI_CAPS_TTL_MS: 30000,
      pendingDecisionRequests,
      genReqId: (p) => `${p}${++reqSeq}`,
      t,
      goErr: (e) => GoText.localizeError(e, 'en', t),
      showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
      openSettings: () => {},
      computePayloadFnv1a64: (txt) => 'hash:' + String(txt || '').length,
      showPiiConfirmModalAsync: async () => {
        confirmModalCalls += 1;
        return { accepted: true };
      }
    };
    if (typeof o.loadScript === 'function') {
      sandbox.loadScript = (src) => {
        loadScriptCalls.push(src);
        return o.loadScript(src, sandbox, wrappedPiiMasker);
      };
    }

    sandbox.window = {
      GoText,
      ModelRouter,
      PiiMasker: o.piiMaskerUnloaded ? undefined : wrappedPiiMasker,
      localStorage,
      backend: {
        getDecisionStatus: async () => (
          o.decisionStatusPayload
            ? Object.assign({}, o.decisionStatusPayload)
            : { installed: Boolean(o.decisionInstalled), runtimeInstalled: Boolean(o.decisionInstalled), modelInstalled: Boolean(o.decisionInstalled) }
        ),
        getLiteStatus: async () => (
          o.liteStatusPayload
            ? Object.assign({}, o.liteStatusPayload)
            : { installed: Boolean(o.liteInstalled), anyModelInstalled: Boolean(o.liteInstalled), runtimeInstalled: Boolean(o.liteInstalled) }
        ),
        getPiiModelStatus: async () => ({ installed: Boolean(o.filterInstalled), available: Boolean(o.filterInstalled) }),
        extractPiiSpans: (raw) => {
          extractCalls.push(raw);
          if (o.extractError) return Promise.reject(o.extractError);
          return Promise.resolve([]);
        },
        queryDecisionAsync: (reqId, actionCfg, defaultCfg, input, choices, fallback, prompt, timeoutMs) => {
          decisionCalls.push({ reqId, actionCfg, defaultCfg, input, choices, fallback, prompt, timeoutMs });
          const settle = pendingDecisionRequests.get(reqId);
          if (settle) {
            pendingDecisionRequests.delete(reqId);
            settle({
              choiceId: o.mockChoiceId || String(fallback || ''),
              reason: 'mock',
              by: 'decision',
              ok: true
            });
          }
          return Promise.resolve();
        }
      }
    };

    sandbox.S = sandbox;

    vm.createContext(sandbox);
    vm.runInContext(
      [
        fnIsCloudEndpoint,
        fnFormatDestination,
        fnBuildCategorySummary,
        fnFormatCategoryCount,
        fnFormatCategoryBreakdown,
        fnGetActivePiiMaskConfig,
        fnFormatStructured,
        fnExtractL2,
        fnShowNotice,
        fnPrepare,
        fnGetLocalCaps,
        fnResolveEffectiveDecision,
        fnQueryDecisionModel,
        fnResolveRouted
      ].join('\n\n') +
      '\nthis.isCloudEndpoint = isCloudEndpoint;' +
      '\nthis.preparePromptWithPiiMaskAsync = preparePromptWithPiiMaskAsync;' +
      '\nthis.resolveEffectiveDecisionConfig = resolveEffectiveDecisionConfig;' +
      '\nthis.queryDecisionModel = queryDecisionModel;' +
      '\nthis.getLocalAiCapabilitiesAsync = getLocalAiCapabilitiesAsync;' +
      '\nthis.resolveRoutedTextModelAsync = resolveRoutedTextModelAsync;',
      sandbox
    );

    return {
      sandbox,
      decisionCalls,
      extractCalls,
      loadScriptCalls,
      shownMessages,
      getMaskTextCalls: () => maskTextCalls,
      getConfirmModalCalls: () => confirmModalCalls
    };
  }

  const EMAIL_MARKER = 'alice.example@example.test';
  const KEY_MARKER = 'sk-inerttest1234567890abcdef';
  const INPUT_TEXT = `Contact ${EMAIL_MARKER} with key ${KEY_MARKER}`;
  const INSTRUCTION = `Check account notes for ${EMAIL_MARKER} using ${KEY_MARKER}`;

  // 6. resolveEffectiveDecisionConfig mirrors backend resolution & respects enabled: false
  {
    const ctx = createDecisionSandbox();
    const { resolveEffectiveDecisionConfig, isCloudEndpoint } = ctx.sandbox;

    // Cloud action config
    const cloudAction = resolveEffectiveDecisionConfig(
      { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1' },
      { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' }
    );
    assert.strictEqual(isCloudEndpoint(cloudAction), true, 'enabled cloud action must classify as cloud');

    // Disabled cloud action falls back to cloud text
    const disabledFallbackCloud = resolveEffectiveDecisionConfig(
      { enabled: false, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1' },
      { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' }
    );
    assert.strictEqual(disabledFallbackCloud.baseUrl, 'https://api.openai.com/v1');
    assert.strictEqual(isCloudEndpoint(disabledFallbackCloud), true, 'disabled cloud action falling back to cloud text must classify as cloud');

    // Disabled cloud action falls back to local text
    const disabledFallbackLocal = resolveEffectiveDecisionConfig(
      { enabled: false, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1' },
      { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' }
    );
    assert.strictEqual(disabledFallbackLocal.provider, 'ollama');
    assert.strictEqual(isCloudEndpoint(disabledFallbackLocal), false, 'disabled cloud action falling back to local ollama must classify as local');

    // Empty action falls back to cloud text
    const emptyFallbackCloud = resolveEffectiveDecisionConfig(
      {},
      { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' }
    );
    assert.strictEqual(isCloudEndpoint(emptyFallbackCloud), true, 'empty action falling back to cloud text must classify as cloud');

    // Both empty -> null
    assert.strictEqual(resolveEffectiveDecisionConfig({}, {}), null, 'unconfigured action and text must resolve to null');
    assert.strictEqual(
      resolveEffectiveDecisionConfig({ enabled: false, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1' }, {}),
      null,
      'disabled action with empty text must resolve to null'
    );
    console.log('PASS: resolveEffectiveDecisionConfig handles cloud, fallback, disabled, and local configs');
  }

  const decisionAutoMask = {
    enabled: true,
    confirmMode: 'auto',
    groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
  };
  const runDecisionIntent = (ctx) => IntentRouter.routeIntent({
    input: INSTRUCTION,
    uiState: { hasSelection: true, selectionPreview: INPUT_TEXT.slice(0, 60) },
    enabled: true,
    queryDecision: ctx.sandbox.queryDecisionModel,
    stripSecrets: SecretStrip.stripURLSecrets
  });

  // 7. IntentRouter.routeIntent masks email and API key markers before cloud queryDecisionAsync (auto mode)
  {
    const ctx = createDecisionSandbox({
      actionCfg: { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1', apiKey: 'sk-or-test' },
      maskSettings: decisionAutoMask
    });
    await runDecisionIntent(ctx);
    assert.strictEqual(ctx.decisionCalls.length, 1, 'auto mode should dispatch masked cloud decision request');
    assert.ok(!ctx.decisionCalls[0].input.includes(EMAIL_MARKER), 'cloud decision input must mask email marker');
    assert.ok(!ctx.decisionCalls[0].input.includes(KEY_MARKER), 'cloud decision input must mask API key marker');
    console.log('PASS: Cloud config.action masks email & API key before queryDecisionAsync (auto mode)');
  }

  // 8. Empty/disabled config.action falling back to cloud config.text masks PII and fails closed on Layer 2 error
  {
    for (const actionCfg of [
      {},
      { enabled: false, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1' }
    ]) {
      // Auto mode masks before fallback cloud config.text
      const autoCtx = createDecisionSandbox({
        actionCfg,
        textCfg: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-test' },
        maskSettings: decisionAutoMask
      });
      await runDecisionIntent(autoCtx);
      assert.strictEqual(autoCtx.decisionCalls.length, 1, 'fallback cloud config.text should dispatch masked request in auto mode');
      assert.ok(!autoCtx.decisionCalls[0].input.includes(EMAIL_MARKER), 'fallback cloud text must mask email marker');
      assert.ok(!autoCtx.decisionCalls[0].input.includes(KEY_MARKER), 'fallback cloud text must mask API key marker');

      // Layer 2 extractPiiSpans error fails closed without calling queryDecisionAsync
      const failCtx = createDecisionSandbox({
        actionCfg,
        textCfg: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-test' },
        maskSettings: {
          enabled: true,
          confirmMode: 'auto',
          groups: { key: true, contact: true, entities: true, id: true, fin: true, tech: true }
        },
        extractError: new Error('Layer 2 PII model missing')
      });
      const res = await failCtx.sandbox.queryDecisionModel({
        input: INSTRUCTION,
        choices: [{ id: 'ask_ai', description: 'ask' }],
        fallback: 'ask_ai',
        prompt: 'route',
        timeoutMs: 2500
      });
      assert.strictEqual(failCtx.decisionCalls.length, 0, 'fail-closed: fallback cloud text must NOT call queryDecisionAsync when Layer 2 rejects');
      assert.deepStrictEqual(Object.assign({}, res), { choiceId: 'ask_ai', reason: 'pii_blocked', by: 'fallback', ok: false });
    }
    console.log('PASS: Empty/disabled config.action falling back to cloud config.text masks PII and fails closed');
  }

  // 9. confirmMode === 'ask' aborts cloud decision cleanly without showing modal or calling queryDecisionAsync
  {
    const ctx = createDecisionSandbox({
      actionCfg: { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1' },
      maskSettings: {
        enabled: true,
        confirmMode: 'ask',
        groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
      }
    });
    const res = await ctx.sandbox.queryDecisionModel({
      input: INSTRUCTION,
      choices: [{ id: 'ask_ai', description: 'ask' }],
      fallback: 'ask_ai',
      prompt: 'route',
      timeoutMs: 2500
    });
    assert.strictEqual(ctx.decisionCalls.length, 0, 'confirmMode=ask must not call queryDecisionAsync when PII is present');
    assert.strictEqual(ctx.getConfirmModalCalls(), 0, 'background decision routing must not interrupt with confirm modal');
    assert.deepStrictEqual(Object.assign({}, res), { choiceId: 'ask_ai', reason: 'pii_blocked', by: 'fallback', ok: false });
    console.log('PASS: Cloud decision aborts cleanly when confirmMode=ask requires interactive confirmation');
  }

  // 10. Verification harness: resolveRoutedTextModelAsync stays on local syki-decision and IntentRouter fails closed on Layer 2 error
  {
    const ctx = createDecisionSandbox({
      actionCfg: { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1', apiKey: '' },
      textCfg: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-test' },
      decisionInstalled: true,
      liteInstalled: true,
      filterInstalled: true,
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, contact: true, entities: true, id: true, fin: true, tech: true }
      },
      extractError: new Error('Layer 2 PII extractor failed')
    });

    await ctx.sandbox.resolveRoutedTextModelAsync({
      inputText: INPUT_TEXT,
      instruction: INSTRUCTION,
      opKind: 'ask',
      promptPayload: INPUT_TEXT
    });
    // When decisionInstalled is true, resolveRoutedTextModelAsync must target local syki-decision://local, never OpenRouter cloud
    assert.strictEqual(ctx.decisionCalls.length, 1, 'resolveRoutedTextModelAsync should invoke local syki-decision');
    const routedActionCfg = JSON.parse(ctx.decisionCalls[0].actionCfg);
    assert.strictEqual(routedActionCfg.provider, 'syki-decision', 'resolveRoutedTextModelAsync must pass explicit local syki-decision provider');
    assert.strictEqual(routedActionCfg.baseUrl, 'syki-decision://local', 'resolveRoutedTextModelAsync must pass explicit syki-decision://local baseUrl');
    assert.strictEqual(ctx.extractCalls.length, 0, 'local syki-decision routing must bypass Layer 2 PII extraction');

    // Now run IntentRouter.routeIntent against cloud config.action with Layer 2 rejecting
    await IntentRouter.routeIntent({
      input: INSTRUCTION,
      uiState: { hasSelection: true, selectionPreview: INPUT_TEXT.slice(0, 60) },
      enabled: true,
      queryDecision: ctx.sandbox.queryDecisionModel,
      stripSecrets: SecretStrip.stripURLSecrets
    });

    // Zero cloud queryDecisionAsync calls may contain EMAIL_MARKER or KEY_MARKER
    const cloudLeakCalls = ctx.decisionCalls.filter((c) => {
      const eff = ctx.sandbox.resolveEffectiveDecisionConfig(JSON.parse(c.actionCfg), JSON.parse(c.defaultCfg));
      return eff && ctx.sandbox.isCloudEndpoint(eff) &&
        (c.input.includes(EMAIL_MARKER) || c.input.includes(KEY_MARKER));
    });
    assert.strictEqual(cloudLeakCalls.length, 0, 'zero cloud queryDecisionAsync calls may contain raw EMAIL_MARKER or KEY_MARKER');
    assert.strictEqual(ctx.decisionCalls.length, 1, 'IntentRouter cloud decision must fail closed without dispatching queryDecisionAsync');
    console.log('PASS: resolveRoutedTextModelAsync stays local on syki-decision and IntentRouter fails closed on Layer 2 error');
  }

  // 11. Local syki-decision and localhost Ollama decision configs bypass PII masking with zero overhead
  for (const localActionCfg of [
    { enabled: true, provider: 'syki-decision', baseUrl: 'syki-decision://local', model: 'syki-decision-v2' },
    { enabled: true, baseUrl: 'http://127.0.0.1:11434', model: 'qwen2.5:1.5b' }
  ]) {
    const ctx = createDecisionSandbox({
      actionCfg: localActionCfg,
      maskSettings: {
        enabled: true,
        confirmMode: 'ask',
        groups: { key: true, contact: true, entities: true, id: true, fin: true, tech: true }
      },
      extractError: new Error('should not be called for local decision endpoint')
    });
    const res = await ctx.sandbox.queryDecisionModel({
      input: INSTRUCTION,
      choices: [{ id: 'ask_ai', description: 'ask' }],
      fallback: 'ask_ai',
      prompt: 'route',
      timeoutMs: 2500
    });
    assert.strictEqual(res.ok, true, 'local decision endpoint should succeed without PII blocking');
    assert.strictEqual(ctx.decisionCalls.length, 1, 'local decision endpoint should dispatch directly');
    assert.strictEqual(ctx.extractCalls.length, 0, 'local decision endpoint must not invoke extractPiiSpans');
    assert.strictEqual(ctx.getMaskTextCalls(), 0, 'local decision endpoint must not invoke PiiMasker.maskText');
    assert.strictEqual(ctx.decisionCalls[0].input, INSTRUCTION, 'local decision input must remain unmasked');
  }
  console.log('PASS: Local syki-decision and localhost Ollama decision endpoints bypass PII masking');

  // 12. preparePromptWithPiiMaskAsync lazy-loads PiiMasker on demand and fails closed when unavailable
  {
    const cloudCfg = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-test' };

    // 12a. Unloaded PiiMasker + working loadScript loads js/pii_masker.js?v=1.0.0 and masks PII
    const loadOkCtx = createDecisionSandbox({
      piiMaskerUnloaded: true,
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
      },
      loadScript: async (_src, sb, masker) => {
        sb.window.PiiMasker = masker;
      }
    });
    const okRes = await loadOkCtx.sandbox.preparePromptWithPiiMaskAsync(INPUT_TEXT, cloudCfg);
    assert.deepStrictEqual(loadOkCtx.loadScriptCalls, ['js/pii_masker.js?v=1.0.0'], 'must lazy-load js/pii_masker.js?v=1.0.0');
    assert.strictEqual(okRes.cancelled, false, 'should proceed after PiiMasker loads');
    assert.ok(!okRes.prompt.includes(EMAIL_MARKER), 'email marker must be masked after lazy load');
    assert.ok(!okRes.prompt.includes(KEY_MARKER), 'key marker must be masked after lazy load');

    // 12b. loadScript throws -> fail closed with notice toast, no raw PII in notice/error
    const loadErrCtx = createDecisionSandbox({
      piiMaskerUnloaded: true,
      loadScript: async () => {
        throw new Error('script network error');
      }
    });
    const errRes = await loadErrCtx.sandbox.preparePromptWithPiiMaskAsync(INPUT_TEXT, cloudCfg);
    assert.deepStrictEqual(loadErrCtx.loadScriptCalls, ['js/pii_masker.js?v=1.0.0']);
    assert.strictEqual(errRes.cancelled, true, 'must cancel when loadScript throws');
    assert.strictEqual(errRes.failClosed, true, 'must set failClosed=true when loadScript throws');
    assert.strictEqual(errRes.alreadyNotified, true, 'must notify when suppressFailClosedToast is not set');
    assert.strictEqual(loadErrCtx.shownMessages.length, 1, 'must show fail-closed toast');
    assert.ok(!loadErrCtx.shownMessages[0].msg.includes(EMAIL_MARKER), 'fail-closed toast must not leak email');
    assert.ok(!loadErrCtx.shownMessages[0].msg.includes(KEY_MARKER), 'fail-closed toast must not leak key');
    assert.ok(!String(errRes.error || '').includes(EMAIL_MARKER), 'error must not leak email');
    assert.ok(!String(errRes.detail || '').includes(KEY_MARKER), 'detail must not leak key');

    // 12c. loadScript resolves without defining window.PiiMasker + suppressFailClosedToast -> fail closed silently
    const missingCtx = createDecisionSandbox({
      piiMaskerUnloaded: true,
      loadScript: async () => {}
    });
    const missingRes = await missingCtx.sandbox.preparePromptWithPiiMaskAsync(INPUT_TEXT, cloudCfg, { suppressFailClosedToast: true });
    assert.strictEqual(missingRes.cancelled, true, 'must cancel when window.PiiMasker remains undefined');
    assert.strictEqual(missingRes.failClosed, true, 'must set failClosed=true when window.PiiMasker remains undefined');
    assert.strictEqual(missingRes.alreadyNotified, false, 'must respect suppressFailClosedToast');
    assert.strictEqual(missingCtx.shownMessages.length, 0, 'must not show toast when suppressFailClosedToast is set');

    // 12d. loadScript unavailable -> fail closed
    const noLoaderCtx = createDecisionSandbox({
      piiMaskerUnloaded: true
    });
    const noLoaderRes = await noLoaderCtx.sandbox.preparePromptWithPiiMaskAsync(INPUT_TEXT, cloudCfg);
    assert.strictEqual(noLoaderRes.cancelled, true, 'must cancel when loadScript is unavailable and PiiMasker is unloaded');
    assert.strictEqual(noLoaderRes.failClosed, true, 'must set failClosed=true when loadScript is unavailable');
    assert.strictEqual(noLoaderCtx.shownMessages.length, 1, 'must show fail-closed toast when loadScript is unavailable');

    // 12e. Local endpoints and empty payloads do not trigger loadScript or fail closed when PiiMasker is unloaded
    for (const localCfg of [
      { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3' },
      { provider: 'syki-lite', baseUrl: 'syki-lite://local', model: 'syki-lite' },
      { provider: 'syki-decision', baseUrl: 'syki-decision://local', model: 'syki-decision-v2' }
    ]) {
      const localCtx = createDecisionSandbox({
        piiMaskerUnloaded: true,
        loadScript: async () => {
          throw new Error('should not load PiiMasker for local endpoint');
        }
      });
      const localRes = await localCtx.sandbox.preparePromptWithPiiMaskAsync(INPUT_TEXT, localCfg);
      assert.strictEqual(localRes.cancelled, false, 'local endpoint must not fail closed');
      assert.strictEqual(localRes.prompt, INPUT_TEXT, 'local endpoint prompt must pass through unchanged');
      assert.strictEqual(localCtx.loadScriptCalls.length, 0, 'local endpoint must not call loadScript');
    }
    const emptyCtx = createDecisionSandbox({
      piiMaskerUnloaded: true,
      loadScript: async () => {
        throw new Error('should not load PiiMasker for empty prompt');
      }
    });
    const emptyRes = await emptyCtx.sandbox.preparePromptWithPiiMaskAsync('', cloudCfg);
    assert.strictEqual(emptyRes.cancelled, false, 'empty prompt must not fail closed');
    assert.strictEqual(emptyCtx.loadScriptCalls.length, 0, 'empty prompt must not call loadScript');
    console.log('PASS: preparePromptWithPiiMaskAsync lazy-loads PiiMasker and fails closed when unavailable');
  }

  // 13. queryDecisionModel fails closed when PiiMasker is unloaded and masks both input and prompt
  {
    const cloudActionCfg = { enabled: true, baseUrl: 'https://openrouter.ai/api/v1', model: 'gemini-decision-1', apiKey: 'sk-or-test' };

    // 13a. Unloaded PiiMasker + failing loadScript -> blocks cloud decision with reason='pii_blocked'
    const failLoadCtx = createDecisionSandbox({
      actionCfg: cloudActionCfg,
      piiMaskerUnloaded: true,
      loadScript: async () => {
        throw new Error('offline');
      }
    });
    const failRes = await failLoadCtx.sandbox.queryDecisionModel({
      input: `Contact ${EMAIL_MARKER}`,
      prompt: 'Classify',
      choices: [{ id: 'a' }],
      fallback: 'a',
      timeoutMs: 2500
    });
    assert.strictEqual(failLoadCtx.decisionCalls.length, 0, 'must NOT call queryDecisionAsync when PiiMasker fails to load');
    assert.deepStrictEqual(Object.assign({}, failRes), { choiceId: 'a', reason: 'pii_blocked', by: 'fallback', ok: false });
    assert.strictEqual(failLoadCtx.shownMessages.length, 0, 'decision fail-closed must suppress toast');

    // 13b. Unloaded PiiMasker + working loadScript -> lazy-loads PiiMasker and masks both input and prompt
    const lazyOkCtx = createDecisionSandbox({
      actionCfg: cloudActionCfg,
      piiMaskerUnloaded: true,
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
      },
      loadScript: async (_src, sb, masker) => {
        sb.window.PiiMasker = masker;
      }
    });
    const lazyRes = await lazyOkCtx.sandbox.queryDecisionModel({
      input: `Contact ${EMAIL_MARKER}`,
      prompt: `Route request for ${EMAIL_MARKER} with ${KEY_MARKER}`,
      choices: [{ id: 'a' }],
      fallback: 'a',
      timeoutMs: 2500
    });
    assert.strictEqual(lazyRes.ok, true, 'cloud decision should succeed after lazy-loading PiiMasker in auto mode');
    assert.deepStrictEqual(lazyOkCtx.loadScriptCalls, ['js/pii_masker.js?v=1.0.0']);
    assert.strictEqual(lazyOkCtx.decisionCalls.length, 1);
    assert.ok(!lazyOkCtx.decisionCalls[0].input.includes(EMAIL_MARKER), 'decision input must mask email marker');
    assert.ok(!lazyOkCtx.decisionCalls[0].prompt.includes(EMAIL_MARKER), 'decision prompt must mask email marker');
    assert.ok(!lazyOkCtx.decisionCalls[0].prompt.includes(KEY_MARKER), 'decision prompt must mask API key marker');

    // 13c. Loaded PiiMasker with PII ONLY in prompt (clean input) -> masks prompt in auto mode
    const promptOnlyAutoCtx = createDecisionSandbox({
      actionCfg: cloudActionCfg,
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
      }
    });
    const promptAutoRes = await promptOnlyAutoCtx.sandbox.queryDecisionModel({
      input: 'Routine ticket',
      prompt: `Route request for ${EMAIL_MARKER} using ${KEY_MARKER}`,
      choices: [{ id: 'a' }],
      fallback: 'a',
      timeoutMs: 2500
    });
    assert.strictEqual(promptAutoRes.ok, true, 'auto mode should dispatch with masked prompt');
    assert.strictEqual(promptOnlyAutoCtx.decisionCalls.length, 1);
    assert.strictEqual(promptOnlyAutoCtx.decisionCalls[0].input, 'Routine ticket');
    assert.ok(!promptOnlyAutoCtx.decisionCalls[0].prompt.includes(EMAIL_MARKER), 'decision prompt must not leak raw email marker');
    assert.ok(!promptOnlyAutoCtx.decisionCalls[0].prompt.includes(KEY_MARKER), 'decision prompt must not leak raw key marker');

    // 13d. Loaded PiiMasker with PII ONLY in prompt in confirmMode='ask' -> blocks with reason='pii_blocked'
    const promptOnlyAskCtx = createDecisionSandbox({
      actionCfg: cloudActionCfg,
      maskSettings: {
        enabled: true,
        confirmMode: 'ask',
        groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
      }
    });
    const promptAskRes = await promptOnlyAskCtx.sandbox.queryDecisionModel({
      input: 'Routine ticket',
      prompt: `Route request for ${EMAIL_MARKER}`,
      choices: [{ id: 'a' }],
      fallback: 'a',
      timeoutMs: 2500
    });
    assert.strictEqual(promptOnlyAskCtx.decisionCalls.length, 0, 'confirmMode=ask must block when PII is in decision prompt');
    assert.strictEqual(promptOnlyAskCtx.getConfirmModalCalls(), 0, 'decision routing must not show confirm modal');
    assert.deepStrictEqual(Object.assign({}, promptAskRes), { choiceId: 'a', reason: 'pii_blocked', by: 'fallback', ok: false });

    // 13e. Loaded PiiMasker with PII ONLY in prompt when Layer 2 rejects -> fails closed
    const promptL2ErrCtx = createDecisionSandbox({
      actionCfg: cloudActionCfg,
      maskSettings: {
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, contact: true, entities: true, id: true, fin: true, tech: true }
      },
      extractError: new Error('Layer 2 PII extractor failed')
    });
    const promptL2Res = await promptL2ErrCtx.sandbox.queryDecisionModel({
      input: '',
      prompt: `Route request for ${EMAIL_MARKER}`,
      choices: [{ id: 'a' }],
      fallback: 'a',
      timeoutMs: 2500
    });
    assert.strictEqual(promptL2ErrCtx.decisionCalls.length, 0, 'Layer 2 error on decision prompt must fail closed');
    assert.deepStrictEqual(Object.assign({}, promptL2Res), { choiceId: 'a', reason: 'pii_blocked', by: 'fallback', ok: false });

    console.log('PASS: queryDecisionModel fails closed when PiiMasker is unloaded and masks decision prompt');
  }

  // 14. Notification ownership: piiHashMismatch sets alreadyNotified=true and suppresses duplicate toasts across LLM, Image, and AI CLI callers,
  //     and AI CLI fail-closed preserves the interactive AI Models recovery toast.
  {
    const fnGenerateAiCli = extractFunctionSource(appSrc, 'async function generateAiCliCommand(');
    const fnGenerateImage = extractFunctionSource(appSrc, 'async function generateImageFromMermaid(');
    const fnQuickCaptureOf = extractFunctionSource(appSrc, 'function quickCaptureShortcutOf(');
    const fnSyncGlobalShortcuts = extractFunctionSource(appSrc, 'function syncGlobalShortcutsOnSave(');

    const cloudCfg = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-test' };

    // 14a. Auto-mode & modal piiHashMismatch set alreadyNotified=true; dispatchProtectedQueryLLM suppresses piiSendCancelled
    for (const confirmMode of ['auto', 'ask']) {
      const shownMessages = [];
      const llmResults = [];
      let hashCallCount = 0;
      const t = createTranslator(I18N, 'en');
      const sandbox = {
        config: { general: { language: 'en' }, text: cloudCfg },
        pendingLLMRequests: new Map([['req-hm', { kind: 'ask' }]]),
        t,
        goErr: (e) => String(e || ''),
        showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
        openSettings: () => {},
        computePayloadFnv1a64: () => {
          hashCallCount++;
          return confirmMode === 'auto' ? (hashCallCount === 1 ? 'hash-a' : 'hash-b') : 'hash-verified';
        },
        showPiiConfirmModalAsync: async () => ({
          accepted: true,
          maskedText: 'Contact [[EMAIL_1]]',
          mappings: [{ token: '[[EMAIL_1]]', original: 'alice@example.com', count: 1 }],
          previewHash: 'hash-preview',
          sendHash: 'hash-tampered'
        }),
        formatStructuredBackendError: (err) => ({ code: 'PII', message: String(err), detail: '' }),
        window: {
          PiiMasker,
          localStorage: createMemoryStorage({
            syki_pii_mask_settings_v1: JSON.stringify({
              enabled: true,
              confirmMode,
              groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
            })
          }),
          backend: { queryLLMAsync: () => { throw new Error('must not dispatch on hash mismatch'); } }
        },
        console: { warn: () => {}, log: () => {}, error: () => {} }
      };
      const bootPiiSandbox = (sandbox, llmResults, extraFn) => {
        sandbox.window.__onLLMResult = makeOnLlmResult(llmResults, sandbox);
        sandbox.S = sandbox;
        vm.createContext(sandbox);
        vm.runInContext([
          fnIsCloudEndpoint,
          fnGetActivePii,
          fnExtractL2,
          fnShowNotice,
          fnPrepare,
          extraFn
        ].join('\n'), sandbox);
      };
      bootPiiSandbox(sandbox, llmResults, fnDispatch);

      const directRes = await sandbox.preparePromptWithPiiMaskAsync('Email alice@example.com', cloudCfg);
      assert.strictEqual(directRes.cancelled, true, `${confirmMode}: hash mismatch cancels`);
      assert.strictEqual(directRes.alreadyNotified, true, `${confirmMode}: hash mismatch sets alreadyNotified=true`);
      assert.strictEqual(shownMessages.length, 1);
      assert.strictEqual(shownMessages[0].msg, I18N.en.piiHashMismatch);
      assert.strictEqual(Boolean(shownMessages[0].opts && shownMessages[0].opts.important), true, `${confirmMode}: piiHashMismatch must pass { important: true }`);

      if (confirmMode === 'auto') {
        shownMessages.length = 0;
        hashCallCount = 0;
        const quietRes = await sandbox.preparePromptWithPiiMaskAsync('Email alice@example.com', cloudCfg, { nonInteractive: true });
        assert.strictEqual(quietRes.cancelled, true, 'auto nonInteractive: hash mismatch still cancels');
        assert.strictEqual(quietRes.alreadyNotified, false, 'auto nonInteractive: hash mismatch returns alreadyNotified=false');
        assert.strictEqual(shownMessages.length, 0, 'auto nonInteractive: hash mismatch suppresses toast');
      }

      // Now test through dispatchProtectedQueryLLM
      shownMessages.length = 0;
      llmResults.length = 0;
      hashCallCount = 0;
      sandbox.dispatchProtectedQueryLLM('req-hm', 'Email alice@example.com', cloudCfg);
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(llmResults.length, 1, `${confirmMode}: __onLLMResult invoked once`);
      assert.strictEqual(llmResults[0].meta && llmResults[0].meta.suppressToast, true, `${confirmMode}: dispatchProtectedQueryLLM passes suppressToast=true on hash mismatch`);
      assert.strictEqual(shownMessages.length, 1, `${confirmMode}: only piiHashMismatch toast is emitted`);
      assert.strictEqual(shownMessages[0].msg, I18N.en.piiHashMismatch);
      assert.strictEqual(Boolean(shownMessages[0].opts && shownMessages[0].opts.important), true, `${confirmMode}: dispatchProtectedQueryLLM piiHashMismatch toast must be important`);
    }

    // 14b. generateImageFromMermaid passes suppressToast=true on piiHashMismatch and never emits piiSendCancelled
    {
      const shownMessages = [];
      const llmResults = [];
      let hashCallCount = 0;
      const t = createTranslator(I18N, 'en');
      const sandbox = {
        config: {
          general: { language: 'en', diagramStyle: 'material' },
          text: cloudCfg,
          vision: {},
          image: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'AIza-key', model: 'gemini-3.1-flash-lite-image' }
        },
        t,
        clearGhostText: () => {},
        getActivePaneTarget: () => ({
          editor: { value: 'Email alice@example.com', selectionStart: 0, selectionEnd: 23 },
          tab: { id: 't1', content: 'Email alice@example.com', path: '' },
          previewPane: null
        }),
        extractMermaidAtCursor: () => null,
        borrowedApiKey: () => '',
        genReqId: () => 'img_1',
        insertCancellableLLMAnchor: () => {},
        showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
        openSettings: () => {},
        computePayloadFnv1a64: () => (++hashCallCount === 1 ? 'hash-1' : 'hash-2'),
        showPiiConfirmModalAsync: async () => ({ accepted: true }),
        formatStructuredBackendError: (err) => ({ code: 'PII', message: String(err), detail: '' }),
        window: {
          PiiMasker,
          InfographicPrompt: { buildImagePrompt: (src) => ({ prompt: src }) },
          localStorage: createMemoryStorage({
            syki_pii_mask_settings_v1: JSON.stringify({
              enabled: true,
              confirmMode: 'auto',
              groups: { key: true, contact: true, entities: false, id: true, fin: true, tech: true }
            })
          }),
          backend: { generateImageAsync: () => { throw new Error('must not generate image on hash mismatch'); } }
        },
        console: { warn: () => {}, log: () => {}, error: () => {} }
      };
      sandbox.window.__onLLMResult = makeOnLlmResult(llmResults, sandbox);
      sandbox.S = sandbox;
      vm.createContext(sandbox);
      vm.runInContext([fnIsCloudEndpoint, fnGetActivePii, fnExtractL2, fnShowNotice, fnPrepare, fnGenerateImage].join('\n'), sandbox);

      await sandbox.generateImageFromMermaid();
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(llmResults.length, 1, 'generateImageFromMermaid notifies __onLLMResult on hash mismatch');
      assert.strictEqual(llmResults[0].meta && llmResults[0].meta.suppressToast, true, 'generateImageFromMermaid passes suppressToast=true on hash mismatch');
      assert.strictEqual(shownMessages.length, 1, 'generateImageFromMermaid emits only piiHashMismatch toast');
      assert.strictEqual(shownMessages[0].msg, I18N.en.piiHashMismatch);
      assert.strictEqual(Boolean(shownMessages[0].opts && shownMessages[0].opts.important), true, 'generateImageFromMermaid piiHashMismatch toast must be important');
    }

    // 14c. generateAiCliCommand preserves showPiiFailClosedNotice (with AI Models button) and piiHashMismatch without clobbering with cliError
    {
      const runAiCliCase = async ({ mode }) => {
        const shownMessages = [];
        let resetCalls = 0;
        let focused = 0;
        let openSettingsTarget = null;
        let hashCallCount = 0;
        const t = createTranslator(I18N, 'en');
        const sandbox = {
          isAiCliGenerating: false,
          activeAiCliGenReqId: null,
          cliFilterInput: { value: 'find emails for alice@example.com', disabled: false, focus: () => { focused++; } },
          config: { general: { language: 'en' }, text: cloudCfg, cli: {} },
          t,
          goErr: (e) => String(e || ''),
          genReqId: () => 'aicli_1',
          getActiveTab: () => ({ path: '' }),
          borrowedApiKey: () => 'sk-test',
          updateCliFilterBarModeUI: () => {},
          resetCliFilterUI: () => {
            resetCalls++;
            sandbox.isAiCliGenerating = false;
            sandbox.cliFilterInput.disabled = false;
          },
          showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
          openSettings: (tab, opts) => { openSettingsTarget = { tab, opts }; },
          computePayloadFnv1a64: () => (mode === 'hashMismatch' ? (++hashCallCount === 1 ? 'h1' : 'h2') : 'h-same'),
          showPiiConfirmModalAsync: async () => ({ accepted: false }),
          window: {
            PiiMasker,
            __aiCliGenCallbacks: new Map(),
            localStorage: createMemoryStorage({
              syki_pii_mask_settings_v1: JSON.stringify({
                enabled: true,
                confirmMode: mode === 'userCancel' ? 'ask' : 'auto',
                groups: { key: true, contact: true, entities: mode === 'failClosed', id: true, fin: true, tech: true }
              })
            }),
            backend: {
              extractPiiSpans: async () => {
                if (mode === 'failClosed') {
                  const err = new Error('Layer 2 PII model missing');
                  err.code = 'PII_MODEL_MISSING';
                  throw err;
                }
                return [];
              },
              generateCliCommandAsync: () => { throw new Error('must not dispatch CLI command when cancelled'); }
            }
          },
          console: { warn: () => {}, log: () => {}, error: () => {} }
        };
        sandbox.S = sandbox;
        vm.createContext(sandbox);
        vm.runInContext([
          fnFormatStructured,
          fnIsCloudEndpoint,
          fnGetActivePii,
          fnExtractL2,
          fnShowNotice,
          fnPrepare,
          fnGenerateAiCli
        ].join('\n'), sandbox);

        await sandbox.generateAiCliCommand();
        return { shownMessages, resetCalls, focused, openSettingsTarget, isAiCliGenerating: sandbox.isAiCliGenerating };
      };

      const failClosedRes = await runAiCliCase({ mode: 'failClosed' });
      assert.strictEqual(failClosedRes.resetCalls, 1, 'AI CLI fail-closed resets CLI UI');
      assert.strictEqual(failClosedRes.isAiCliGenerating, false);
      const nonGeneratingFailClosed = failClosedRes.shownMessages.filter((m) => m.msg !== I18N.en.aiCliGenerating);
      assert.strictEqual(nonGeneratingFailClosed.length, 1, 'AI CLI fail-closed emits only the fail-closed notice (no cliError overwrite)');
      assert.ok(nonGeneratingFailClosed[0].opts && nonGeneratingFailClosed[0].opts.action, 'AI CLI fail-closed preserves AI Models action button');
      assert.strictEqual(nonGeneratingFailClosed[0].opts.action.label, I18N.en.piiOpenAiModelsBtn);

      const hashMismatchRes = await runAiCliCase({ mode: 'hashMismatch' });
      assert.strictEqual(hashMismatchRes.resetCalls, 1, 'AI CLI hash mismatch resets CLI UI');
      const nonGeneratingHash = hashMismatchRes.shownMessages.filter((m) => m.msg !== I18N.en.aiCliGenerating);
      assert.strictEqual(nonGeneratingHash.length, 1, 'AI CLI hash mismatch emits only piiHashMismatch (no cliError)');
      assert.strictEqual(nonGeneratingHash[0].msg, I18N.en.piiHashMismatch);
      assert.strictEqual(Boolean(nonGeneratingHash[0].opts && nonGeneratingHash[0].opts.important), true, 'AI CLI piiHashMismatch toast must be important');

      const userCancelRes = await runAiCliCase({ mode: 'userCancel' });
      assert.strictEqual(userCancelRes.resetCalls, 1, 'AI CLI user cancel resets CLI UI');
      const nonGeneratingCancel = userCancelRes.shownMessages.filter((m) => m.msg !== I18N.en.aiCliGenerating);
      assert.strictEqual(nonGeneratingCancel.length, 1, 'AI CLI user cancel without prior toast still reports cliError');
    }

    // 14c2. generateAiCliCommand masks/redacts contextMeta before cloud dispatch and enforces confirmMode="ask" + fail-closed
    {
      const runAiCliContextCase = async ({
        endpointCfg = cloudCfg,
        promptValue = 'sort lines alphabetically',
        tabPath = 'C:\\Users\\alice@example.invalid\\notes\\client-acme-090-1234-5678.md',
        confirmMode = 'ask',
        acceptModal = true,
        entitiesEnabled = false,
        failLayer2 = false,
        returnedCmd = 'sort'
      }) => {
        const shownMessages = [];
        const dispatchCalls = [];
        let confirmModalCalls = 0;
        let lastModalRes = null;
        let resetCalls = 0;
        const t = createTranslator(I18N, 'en');
        const cliInput = {
          value: promptValue,
          title: '',
          disabled: false,
          scrollLeft: 0,
          focus: () => {},
          setSelectionRange: () => {}
        };
        const sandbox = {
          URL,
          isAiCliGenerating: false,
          activeAiCliGenReqId: null,
          cliBadgeVerdict: '',
          cliFilterInput: cliInput,
          cliFilterPreview: null,
          config: { general: { language: 'en' }, text: endpointCfg, cli: {} },
          t,
          goErr: (e) => String(e || ''),
          genReqId: () => 'aicli_ctx_1',
          getActiveTab: () => ({ path: tabPath }),
          getActiveEditor: () => null,
          borrowedApiKey: () => 'sk-test',
          updateCliFilterBarModeUI: () => {},
          updateCliFilterPreview: () => {},
          setCliMode: () => {},
          positionCliBar: () => {},
          resetCliFilterUI: () => {
            resetCalls++;
            sandbox.isAiCliGenerating = false;
            sandbox.cliFilterInput.disabled = false;
          },
          showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
          openSettings: () => {},
          computePayloadFnv1a64: (text) => 'fnv:' + String(text || '').length + ':' + String(text || '').slice(0, 24),
          showPiiConfirmModalAsync: async (res) => {
            confirmModalCalls++;
            lastModalRes = res;
            if (!acceptModal) return { accepted: false };
            const h = sandbox.computePayloadFnv1a64(res.maskedText);
            return {
              accepted: true,
              maskedText: res.maskedText,
              mappings: res.mappings,
              previewHash: h,
              sendHash: h
            };
          },
          window: {
            PiiMasker,
            __aiCliGenCallbacks: new Map(),
            localStorage: createMemoryStorage({
              syki_pii_mask_settings_v1: JSON.stringify({
                enabled: true,
                confirmMode,
                groups: { key: true, contact: true, entities: entitiesEnabled, id: true, fin: true, tech: true }
              })
            }),
            backend: {
              extractPiiSpans: async () => {
                if (failLayer2) {
                  const err = new Error('Layer 2 PII model missing');
                  err.code = 'PII_MODEL_MISSING';
                  throw err;
                }
                return [];
              },
              generateCliCommandAsync: (reqId, prompt, cfgJson, contextMetaJson) => {
                dispatchCalls.push({ reqId, prompt, cfgJson, contextMetaJson });
                const cb = sandbox.window.__aiCliGenCallbacks.get(reqId);
                if (cb) {
                  sandbox.window.__aiCliGenCallbacks.delete(reqId);
                  cb(returnedCmd, '', { isSafe: true });
                }
              }
            }
          },
          console: { warn: () => {}, log: () => {}, error: () => {} }
        };
        sandbox.S = sandbox;
        vm.createContext(sandbox);
        vm.runInContext([
          fnFormatStructured,
          fnBuildCategorySummary,
          fnFormatCategoryCount,
          fnFormatCategoryBreakdown,
          fnIsCloudEndpoint,
          fnGetActivePii,
          fnExtractL2,
          fnShowNotice,
          fnPrepare,
          fnGenerateAiCli
        ].join('\n'), sandbox);

        await sandbox.generateAiCliCommand();
        return {
          dispatchCalls,
          confirmModalCalls,
          lastModalRes,
          shownMessages,
          resetCalls,
          finalCmd: cliInput.value
        };
      };

      // Cloud endpoint + confirmMode="ask" + PII in path (email in dir, phone in basename) + benign prompt
      const cloudAsk = await runAiCliContextCase({
        returnedCmd: 'findstr [[TEL_A]]'
      });
      assert.strictEqual(cloudAsk.confirmModalCalls, 1, 'showPiiConfirmModalAsync runs for PII in CLI contextMeta');
      assert.strictEqual(cloudAsk.dispatchCalls.length, 1, 'dispatches once after modal approval');
      const call = cloudAsk.dispatchCalls[0];
      assert.strictEqual(call.prompt, 'sort lines alphabetically', 'promptText is cleanly separated from contextMeta');
      assert.strictEqual(String(call.contextMetaJson || '').includes('alice@example.invalid'), false, 'contextMeta must not leak email from fileDir/filePath');
      assert.strictEqual(String(call.contextMetaJson || '').includes('090-1234-5678'), false, 'contextMeta must not leak phone from fileName');
      const parsedCtx = JSON.parse(call.contextMetaJson);
      assert.strictEqual(parsedCtx.filePath, '', 'cloud contextMeta redacts full filePath');
      assert.strictEqual(parsedCtx.fileDir, '', 'cloud contextMeta redacts fileDir');
      assert.ok(parsedCtx.fileName.includes('[[TEL_A]]'), 'cloud contextMeta masks phone in fileName');
      assert.strictEqual(cloudAsk.finalCmd, 'findstr [[TEL_A]]', 'context-only placeholder is not unmasked back into generated command');

      // Cloud endpoint + confirmMode="ask" + user cancels -> must not dispatch
      const cloudCancel = await runAiCliContextCase({ acceptModal: false });
      assert.strictEqual(cloudCancel.confirmModalCalls, 1);
      assert.strictEqual(cloudCancel.dispatchCalls.length, 0, 'cancelling modal aborts CLI dispatch');
      assert.strictEqual(cloudCancel.resetCalls, 1);

      // Cloud endpoint + Layer 2 fail-closed -> must not dispatch
      const cloudFailClosed = await runAiCliContextCase({ entitiesEnabled: true, failLayer2: true, confirmMode: 'auto' });
      assert.strictEqual(cloudFailClosed.dispatchCalls.length, 0, 'Layer 2 fail-closed aborts CLI dispatch before backend call');
      assert.strictEqual(cloudFailClosed.resetCalls, 1);

      // Cloud endpoint + PII in BOTH prompt and path -> prompt PII restored, context-only PII not restored
      const cloudBoth = await runAiCliContextCase({
        promptValue: 'grep for bob@example.invalid',
        confirmMode: 'auto',
        returnedCmd: 'findstr [[MAIL_A]] [[TEL_A]]'
      });
      assert.strictEqual(cloudBoth.dispatchCalls.length, 1);
      assert.strictEqual(cloudBoth.dispatchCalls[0].prompt, 'grep for [[MAIL_A]]');
      assert.strictEqual(cloudBoth.dispatchCalls[0].contextMetaJson.includes('alice@example.invalid'), false);
      assert.strictEqual(cloudBoth.dispatchCalls[0].contextMetaJson.includes('090-1234-5678'), false);
      assert.strictEqual(cloudBoth.finalCmd, 'findstr bob@example.invalid [[TEL_A]]', 'restores prompt PII while keeping context-only placeholders unexpanded');

      // Cloud endpoint + empty activeTab.path + benign prompt -> no confirm modal
      const cloudEmptyPath = await runAiCliContextCase({ tabPath: '' });
      assert.strictEqual(cloudEmptyPath.confirmModalCalls, 0, 'empty activeTab.path does not trigger confirm modal');
      assert.strictEqual(cloudEmptyPath.dispatchCalls.length, 1);
      assert.deepStrictEqual(JSON.parse(cloudEmptyPath.dispatchCalls[0].contextMetaJson), {
        filePath: '',
        fileDir: '',
        fileName: ''
      });

      // Local non-cloud endpoint -> keeps unmasked contextMeta without extra prompts
      const localRes = await runAiCliContextCase({
        endpointCfg: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' }
      });
      assert.strictEqual(localRes.confirmModalCalls, 0, 'local endpoint bypasses PII confirm modal');
      assert.strictEqual(localRes.dispatchCalls.length, 1);
      assert.deepStrictEqual(JSON.parse(localRes.dispatchCalls[0].contextMetaJson), {
        filePath: 'C:\\Users\\alice@example.invalid\\notes\\client-acme-090-1234-5678.md',
        fileDir: 'C:\\Users\\alice@example.invalid\\notes',
        fileName: 'client-acme-090-1234-5678.md'
      });
    }

    // 14d. syncGlobalShortcutsOnSave coalesces rollback savePersistentConfig and toast for 1 or 2 failed OS registrations
    {
      const runShortcutRollback = async ({ summonOk, quickOk, saveResult, afterSavePromise }) => {
        const shownMessages = [];
        let saveCalls = 0;
        let cacheClears = 0;
        let tableRenders = 0;
        let labelUpdates = 0;
        const t = createTranslator(I18N, 'en');
        const sandbox = {
          DEFAULT_SHORTCUTS: { globalSummon: 'Ctrl+Alt+S', quickCapture: 'Ctrl+Alt+Q' },
          config: { shortcuts: { globalSummon: 'Ctrl+Shift+S', quickCapture: 'Ctrl+Shift+Q' } },
          t,
          localStorage: createMemoryStorage(),
          clearShortcutParseCache: () => { cacheClears++; },
          renderShortcutsTable: () => { tableRenders++; },
          updateShortcutLabels: () => { labelUpdates++; },
          showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
          savePersistentConfig: async () => {
            saveCalls++;
            if (saveResult === false) {
              sandbox.showMessage(t('configSaveFailed', { err: 'Access denied' }), 9000, { important: true });
              return false;
            }
            return true;
          },
          window: {
            backend: {
              updateGlobalShortcut: async () => summonOk,
              updateQuickCaptureShortcut: async () => quickOk
            }
          },
          console: { warn: () => {}, log: () => {}, error: () => {} }
        };
        sandbox.S = sandbox;
        vm.createContext(sandbox);
        vm.runInContext([fnQuickCaptureOf, fnSyncGlobalShortcuts].join('\n'), sandbox);

        const res = await sandbox.syncGlobalShortcutsOnSave('Ctrl+Alt+S', 'Ctrl+Alt+Q', afterSavePromise);
        return { res, shortcuts: sandbox.config.shortcuts, shownMessages, saveCalls, cacheClears, tableRenders, labelUpdates };
      };

      // Both shortcuts fail -> both reverted, 1 savePersistentConfig, 1 globalShortcutRegisterFailed toast
      const bothFailed = await runShortcutRollback({ summonOk: false, quickOk: false, saveResult: true });
      assert.strictEqual(bothFailed.shortcuts.globalSummon, 'Ctrl+Alt+S');
      assert.strictEqual(bothFailed.shortcuts.quickCapture, 'Ctrl+Alt+Q');
      assert.strictEqual(bothFailed.saveCalls, 1, 'both failed shortcuts share one savePersistentConfig call');
      assert.strictEqual(bothFailed.cacheClears, 1);
      assert.strictEqual(bothFailed.tableRenders, 1);
      assert.strictEqual(bothFailed.labelUpdates, 1);
      assert.strictEqual(bothFailed.shownMessages.length, 1, 'both failed shortcuts emit one error toast');
      assert.strictEqual(bothFailed.shownMessages[0].msg, I18N.en.globalShortcutRegisterFailed);
      assert.strictEqual(bothFailed.shownMessages[0].opts && bothFailed.shownMessages[0].opts.important, true);

      // One shortcut fails -> only failed one reverted, 1 savePersistentConfig, 1 toast
      const oneFailed = await runShortcutRollback({ summonOk: true, quickOk: false, saveResult: true });
      assert.strictEqual(oneFailed.shortcuts.globalSummon, 'Ctrl+Shift+S');
      assert.strictEqual(oneFailed.shortcuts.quickCapture, 'Ctrl+Alt+Q');
      assert.strictEqual(oneFailed.saveCalls, 1);
      assert.strictEqual(oneFailed.shownMessages.length, 1);
      assert.strictEqual(oneFailed.shownMessages[0].msg, I18N.en.globalShortcutRegisterFailed);

      // Rollback savePersistentConfig fails -> does not emit a second globalShortcutRegisterFailed toast
      const saveFailed = await runShortcutRollback({ summonOk: false, quickOk: false, saveResult: false });
      assert.strictEqual(saveFailed.saveCalls, 1);
      assert.strictEqual(saveFailed.shownMessages.length, 1, 'does not emit separate globalShortcutRegisterFailed toast when savePersistentConfig already showed configSaveFailed');
      assert.ok(!saveFailed.shownMessages.some((m) => m.msg === I18N.en.globalShortcutRegisterFailed));

      // Initial settings save already failed -> reverts shortcuts without redundant savePersistentConfig or duplicate toast
      const initialSaveFailed = await runShortcutRollback({
        summonOk: false,
        quickOk: false,
        saveResult: false,
        afterSavePromise: Promise.resolve(false)
      });
      assert.strictEqual(initialSaveFailed.shortcuts.globalSummon, 'Ctrl+Alt+S');
      assert.strictEqual(initialSaveFailed.shortcuts.quickCapture, 'Ctrl+Alt+Q');
      assert.strictEqual(initialSaveFailed.saveCalls, 0, 'skips redundant savePersistentConfig when initial save already failed');
      assert.strictEqual(initialSaveFailed.shownMessages.length, 0, 'no duplicate toast when initial save already failed');
    }

    console.log('PASS: explicit notification ownership across PII hash mismatch, AI CLI fail-closed, and global shortcut rollback');
  }

  // 15. Pre-load regression tests: evaluate frontend/js/app.js ALONE (without prepending deferred_llm_bars.js)
  {
    const rawAppSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
    const fnAppIsCloudEndpoint = extractFunctionSource(rawAppSrc, 'function isCloudEndpoint(');
    const fnAppIsAutocompleteCloud = extractFunctionSource(rawAppSrc, 'function isAutocompleteCloudEndpoint(');
    const fnAppGetActivePii = extractFunctionSource(rawAppSrc, 'function getActivePiiMaskConfig(');
    const fnAppTriggerAutocomplete = extractFunctionSource(rawAppSrc, 'function triggerAutocompleteDebounced(');
    const fnAppOnAutocompleteResult = extractFunctionSource(rawAppSrc, 'window.__onAutocompleteResult = function (');
    const fnAppResolveDecision = extractFunctionSource(rawAppSrc, 'function resolveEffectiveDecisionConfig(');
    const fnAppQueryDecision = extractFunctionSource(rawAppSrc, 'async function queryDecisionModel(');
    const fnAppLlmMod = extractFunctionSource(rawAppSrc, 'function _llmMod(');
    const fnAppCallLlmAsync = extractFunctionSource(rawAppSrc, 'function _callLlmAsync(');
    const fnAppExtractL2Stub = extractFunctionSource(rawAppSrc, 'async function extractLayer2PiiSpansAsync(');
    const fnAppPrepareStub = extractFunctionSource(rawAppSrc, 'async function preparePromptWithPiiMaskAsync(');
    const fnAppDescribeFailure = extractFunctionSource(rawAppSrc, 'function describeLlmFailure(');

    // 15a. getActivePiiMaskConfig() before window.PiiMasker loads returns { settings: null, enabledCategories: null }
    {
      const sb = { window: {}, Object, String, Boolean };
      vm.createContext(sb);
      vm.runInContext(fnAppGetActivePii + '\nthis.getActivePiiMaskConfig = getActivePiiMaskConfig;', sb);
      const preLoadCfg = sb.getActivePiiMaskConfig();
      assert.deepStrictEqual(
        Object.assign({}, preLoadCfg),
        { settings: null, enabledCategories: null },
        'pre-load getActivePiiMaskConfig() without window.PiiMasker must return { settings: null, enabledCategories: null }'
      );
    }

    // 15b. Pre-load cloud triggerAutocompleteDebounced() loads js/pii_masker.js and masks PII (auto) or pauses (ask) instead of local short-circuit
    {
      const runPreLoadAutocomplete = async (maskSettings) => {
        const autocompleteCalls = [];
        const loadedScripts = [];
        const predictStatuses = [];
        const pendingTimers = [];
        let deferredLoadCalls = 0;
        let reqSeq = 0;

        const storage = createMemoryStorage();
        if (maskSettings) {
          PiiMasker.saveMaskSettings(storage, maskSettings);
        }

        const line1 = 'Reach alice@example.com with token sk-test123456789012 ';
        const editorEl = { value: line1, selectionStart: line1.length, selectionEnd: line1.length };
        const host = { m: Object.create(null) };

        const sb = {
          URL,
          deferredHost: host,
          config: {
            general: { language: 'en' },
            autocomplete: { enabled: true, delayMs: 300, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }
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
          renderGhostText: () => {},
          setPredictStatus: (state, detail) => { predictStatuses.push({ state, detail }); },
          genReqId: (p) => `${p}${++reqSeq}`,
          t: (key) => (I18N.en[key] !== undefined ? I18N.en[key] : key),
          loadScript: async (src) => {
            loadedScripts.push(src);
            if (src.startsWith('js/pii_masker.js')) {
              sb.window.PiiMasker = PiiMasker;
            }
          },
          ensureDeferredBootScripts: async () => {
            deferredLoadCalls++;
            host.m.llm = {
              extractLayer2PiiSpansAsync: async () => ({ spans: [], error: null, ran: false })
            };
          },
          setTimeout: (fn) => {
            const id = pendingTimers.length + 1;
            pendingTimers.push({ id, fn, cleared: false });
            return id;
          },
          clearTimeout: (id) => {
            const entry = pendingTimers.find((item) => item.id === id);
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
        sb.window = {
          localStorage: storage,
          PiiMasker: undefined,
          backend: {
            autocompleteAsync: (reqId, prefix, suffix, cfgJson) => {
              autocompleteCalls.push({ reqId, prefix, suffix, cfgJson });
              return Promise.resolve();
            }
          }
        };

        vm.createContext(sb);
        vm.runInContext(
          [
            fnAppIsCloudEndpoint,
            fnAppIsAutocompleteCloud,
            fnAppGetActivePii,
            fnAppLlmMod,
            fnAppCallLlmAsync,
            fnAppExtractL2Stub,
            fnAppDescribeFailure,
            fnAppTriggerAutocomplete,
            fnAppOnAutocompleteResult
          ].join('\n\n') +
          '\nthis.triggerAutocompleteDebounced = triggerAutocompleteDebounced;',
          sb
        );

        sb.triggerAutocompleteDebounced();
        const active = pendingTimers.filter((item) => !item.cleared);
        pendingTimers.length = 0;
        for (const item of active) {
          await item.fn();
        }
        await new Promise((r) => setTimeout(r, 10));

        // Verify early autocomplete error uses non-undefined summary before deferred load
        if (autocompleteCalls.length === 1) {
          sb.deferredHost.m.llm = undefined;
          sb.window.__onAutocompleteResult(autocompleteCalls[0].reqId, '', 'network timeout');
        }

        return { autocompleteCalls, loadedScripts, predictStatuses, deferredLoadCalls };
      };

      const autoRes = await runPreLoadAutocomplete({
        enabled: true,
        confirmMode: 'auto',
        groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
      });
      assert.ok(autoRes.loadedScripts.some((s) => s.startsWith('js/pii_masker.js')), 'pre-load cloud autocomplete must load js/pii_masker.js');
      assert.strictEqual(autoRes.autocompleteCalls.length, 1, 'pre-load cloud autocomplete dispatches masked request in auto mode');
      assert.ok(!autoRes.autocompleteCalls[0].prefix.includes('alice@example.com'), 'pre-load cloud autocomplete must mask email');
      assert.ok(!autoRes.autocompleteCalls[0].prefix.includes('sk-test123456789012'), 'pre-load cloud autocomplete must mask secret');
      const errStatus = autoRes.predictStatuses.find((s) => s.state === 'error');
      assert.ok(errStatus && errStatus.detail === 'network timeout', 'pre-load autocomplete error must pass string summary to setPredictStatus');

      const askRes = await runPreLoadAutocomplete({
        enabled: true,
        confirmMode: 'ask',
        groups: { key: true, entities: false, contact: true, id: true, fin: false, tech: false }
      });
      assert.ok(askRes.loadedScripts.some((s) => s.startsWith('js/pii_masker.js')), 'pre-load cloud autocomplete in ask mode must load js/pii_masker.js');
      assert.strictEqual(askRes.autocompleteCalls.length, 0, 'pre-load cloud autocomplete in ask mode must block unmasked send when PII is detected');
      assert.ok(askRes.predictStatuses.some((s) => s.state === 'paused'), 'pre-load cloud autocomplete in ask mode must report paused status');
    }

    // 15c. Pre-load cloud queryDecisionModel() runs preparePromptWithPiiMaskAsync() and blocks on PII failure
    {
      const runPreLoadDecision = async ({ piiResult, piiThrows }) => {
        const decisionCalls = [];
        const prepareCalls = [];
        let deferredLoads = 0;
        let reqSeq = 0;
        const host = { m: Object.create(null) };
        const pendingDecisionRequests = new Map();

        const sb = {
          URL,
          Map,
          Promise,
          JSON,
          String,
          Number,
          Boolean,
          Array,
          Object,
          Error,
          setTimeout,
          clearTimeout,
          console,
          deferredHost: host,
          pendingDecisionRequests,
          config: {
            action: { enabled: true, provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test' },
            text: {}
          },
          genReqId: (p) => `${p}${++reqSeq}`,
          ensureDeferredBootScripts: async () => {
            deferredLoads++;
            host.m.llm = {
              preparePromptWithPiiMaskAsync: async (text, cfg, opts) => {
                prepareCalls.push({ text, cfg, opts });
                if (piiThrows) throw new Error('pii engine unavailable');
                if (piiResult) return piiResult;
                return { cancelled: false, failClosed: false, prompt: text.replace(/alice@example\.com/g, '[EMAIL_1]') };
              }
            };
          },
          window: {
            backend: {
              queryDecisionAsync: (reqId, actionCfg, defaultCfg, input, choices, fallback, prompt, timeoutMs) => {
                decisionCalls.push({ reqId, input, prompt });
                const settle = pendingDecisionRequests.get(reqId);
                if (settle) {
                  pendingDecisionRequests.delete(reqId);
                  settle({ choiceId: 'c1', reason: 'ok', by: 'decision', ok: true });
                }
                return Promise.resolve();
              }
            }
          }
        };

        vm.createContext(sb);
        vm.runInContext(
          [
            fnAppIsCloudEndpoint,
            fnAppLlmMod,
            fnAppCallLlmAsync,
            fnAppPrepareStub,
            fnAppResolveDecision,
            fnAppQueryDecision
          ].join('\n\n') +
          '\nthis.queryDecisionModel = queryDecisionModel;',
          sb
        );

        const res = await sb.queryDecisionModel({
          input: 'Email alice@example.com',
          choices: [{ id: 'c1', label: 'Yes' }],
          fallback: 'c1',
          prompt: 'Decide for alice@example.com',
          timeoutMs: 2000
        });
        return { res, decisionCalls, prepareCalls, deferredLoads };
      };

      const masked = await runPreLoadDecision({});
      assert.strictEqual(masked.deferredLoads, 1, 'pre-load cloud queryDecisionModel must trigger deferred boot to run preparePromptWithPiiMaskAsync');
      assert.strictEqual(masked.prepareCalls.length, 2, 'pre-load cloud queryDecisionModel must mask both input and prompt');
      assert.strictEqual(masked.decisionCalls.length, 1);
      assert.strictEqual(masked.decisionCalls[0].input, 'Email [EMAIL_1]');
      assert.strictEqual(masked.decisionCalls[0].prompt, 'Decide for [EMAIL_1]');

      const failClosed = await runPreLoadDecision({ piiResult: { cancelled: false, failClosed: true } });
      assert.strictEqual(failClosed.decisionCalls.length, 0, 'pre-load cloud queryDecisionModel must NOT call queryDecisionAsync when PII fails closed');
      assert.strictEqual(failClosed.res.reason, 'pii_blocked');
      assert.strictEqual(failClosed.res.ok, false);

      const thrown = await runPreLoadDecision({ piiThrows: true });
      assert.strictEqual(thrown.decisionCalls.length, 0, 'pre-load cloud queryDecisionModel must NOT call queryDecisionAsync when PII throws');
      assert.strictEqual(thrown.res.reason, 'pii_blocked');
      assert.strictEqual(thrown.res.ok, false);
    }

    console.log('PASS: pre-load app.js alone enforces cloud autocomplete and queryDecisionModel PII masking before deferred boot');
  }

  // Cascade endpoint cloud classification & PII masking fail-closed tests
  {
    const t = createTranslator(I18N, 'en');
    const queryLLMCalls = [];
    const attrs = {};
    const statAi = {
      title: '',
      textContent: '',
      style: { setProperty() {}, removeProperty() {} },
      classList: createMockClassList(),
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; }
    };

    const cascadeSandbox = {
      config: {
        general: { language: 'en' },
        text: { provider: 'syki-lite', baseUrl: 'syki-lite://local', model: 'syki-lite-v8.2' },
        cascade: {
          enabled: true,
          fastEndpoint: 'https://192.0.2.1/v1',
          strongEndpoint: 'https://192.0.2.2/v1'
        }
      },
      document: { getElementById: (id) => (id === 'stat-ai' ? statAi : null) },
      pendingLLMRequests: new Map(),
      getActiveModelDownload: () => null,
      isLlmConfigured: () => true,
      isPiiMaskActive: () => true,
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
    cascadeSandbox.window = {
      GoText,
      PiiMasker,
      backend: {
        queryLLMAsync: (...args) => { queryLLMCalls.push(args); return Promise.resolve(); }
      },
      __onLLMResult: () => {}
    };
    cascadeSandbox.S = cascadeSandbox;

    vm.createContext(cascadeSandbox);
    vm.runInContext(
      [
        fnIsCloudEndpoint,
        fnRefreshStatusAI,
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
      '\nthis.isCloudEndpoint = isCloudEndpoint;\nthis.refreshStatusAI = refreshStatusAI;\nthis.preparePromptWithPiiMaskAsync = preparePromptWithPiiMaskAsync;\nthis.dispatchProtectedQueryLLM = dispatchProtectedQueryLLM;',
      cascadeSandbox
    );

    const sensitivePrompt = 'Contact alice@example.com with token sk-test12345678901234567890';

    // Non-loopback cascade endpoints force cloud classification even when config.text is syki-lite://local
    assert.strictEqual(
      cascadeSandbox.isCloudEndpoint(cascadeSandbox.config.text),
      true,
      'isCloudEndpoint must return true when enabled cascade has non-loopback endpoints'
    );
    cascadeSandbox.refreshStatusAI();
    assert.strictEqual(statAi.getAttribute('data-pii'), 'on', 'refreshStatusAI must surface cloud PII state for non-loopback cascade');

    const prep = await cascadeSandbox.preparePromptWithPiiMaskAsync(sensitivePrompt, cascadeSandbox.config.text);
    assert.strictEqual(prep.cancelled, false);
    assert.ok(!prep.prompt.includes('alice@example.com'), 'preparePromptWithPiiMaskAsync must mask email when non-loopback cascade is enabled');
    assert.ok(!prep.prompt.includes('sk-test12345678901234567890'), 'preparePromptWithPiiMaskAsync must mask secret when non-loopback cascade is enabled');

    cascadeSandbox.pendingLLMRequests.set('req-cascade-1', { kind: 'ask' });
    cascadeSandbox.dispatchProtectedQueryLLM('req-cascade-1', sensitivePrompt, cascadeSandbox.config.text);
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(queryLLMCalls.length, 1);
    assert.ok(!queryLLMCalls[0][1].includes('alice@example.com'), 'dispatchProtectedQueryLLM must not send raw email when non-loopback cascade is enabled');

    // Single non-loopback or unparseable cascade endpoint also fails closed to cloud
    for (const badCascade of [
      { enabled: true, fastEndpoint: 'http://127.0.0.1:8081/v1', strongEndpoint: 'https://192.0.2.2/v1' },
      { enabled: true, fastEndpoint: 'https://192.0.2.1/v1', strongEndpoint: '' },
      { enabled: true, fastEndpoint: 'not-a-url', strongEndpoint: 'http://127.0.0.1:8082/v1' },
      { enabled: true, fastEndpoint: 'ftp://127.0.0.1:8081/v1', strongEndpoint: 'http://127.0.0.1:8082/v1' },
      { enabled: true, fastEndpoint: 'http://localhost.evil.example/v1', strongEndpoint: 'http://127.0.0.1:8082/v1' }
    ]) {
      cascadeSandbox.config.cascade = badCascade;
      assert.strictEqual(
        cascadeSandbox.isCloudEndpoint(cascadeSandbox.config.text),
        true,
        `isCloudEndpoint must fail closed (true) for cascade=${JSON.stringify(badCascade)}`
      );
    }

    // Valid loopback cascade endpoints, empty endpoints, or disabled cascade remain local for syki-lite
    for (const localCascade of [
      { enabled: true, fastEndpoint: '', strongEndpoint: '' },
      { enabled: true, fastEndpoint: '   ', strongEndpoint: '  ' },
      { enabled: true, fastEndpoint: 'http://127.0.0.1:8081/v1', strongEndpoint: 'http://localhost:8082/v1' },
      { enabled: true, fastEndpoint: 'http://[::1]:8081/v1', strongEndpoint: 'https://127.0.0.1:8443/v1' },
      { enabled: false, fastEndpoint: 'https://192.0.2.1/v1', strongEndpoint: 'https://192.0.2.2/v1' }
    ]) {
      cascadeSandbox.config.cascade = localCascade;
      assert.strictEqual(
        cascadeSandbox.isCloudEndpoint(cascadeSandbox.config.text),
        false,
        `isCloudEndpoint must remain local (false) for cascade=${JSON.stringify(localCascade)}`
      );
    }

    const localPrep = await cascadeSandbox.preparePromptWithPiiMaskAsync(sensitivePrompt, cascadeSandbox.config.text);
    assert.strictEqual(localPrep.prompt, sensitivePrompt, 'local loopback/disabled cascade must not alter local prompt');

    console.log('PASS: cascade-aware isCloudEndpoint fails closed for non-loopback endpoints and preserves local loopback endpoints');
  }

  // 16. Canonical installed status contract across clean Windows v8.2, clean Windows syki-small, partial install, and uninstalled macOS payloads
  {
    const baseLiteFlags = {
      v3Installed: false,
      v4Installed: false,
      v5Installed: false,
      v6Installed: false,
      v7MiniInstalled: false,
      v7Installed: false,
      v8MiniInstalled: false,
      v8Installed: false,
      v8_2Installed: false,
      smallInstalled: false,
      diagramInstalled: false,
    };

    // 16a. Clean Windows syki-lite-v8.2 install enables local_lite routing
    const v8_2Harness = createDecisionSandbox({
      decisionStatusPayload: { installed: true, runtimeInstalled: true, modelInstalled: true },
      liteStatusPayload: {
        ...baseLiteFlags,
        installed: true,
        anyModelInstalled: true,
        runtimeInstalled: true,
        v8_2Installed: true,
      },
      filterInstalled: true,
      mockChoiceId: 'local_lite',
    });
    const v8_2Caps = await v8_2Harness.sandbox.getLocalAiCapabilitiesAsync(true);
    assert.strictEqual(v8_2Caps.liteInstalled, true, 'clean v8.2 install must resolve liteInstalled=true');
    assert.strictEqual(v8_2Caps.smallInstalled, false, 'clean v8.2 install must resolve smallInstalled=false');
    assert.strictEqual(v8_2Caps.decisionInstalled, true);
    const v8_2Route = await v8_2Harness.sandbox.resolveRoutedTextModelAsync({
      inputText: 'Please polish this private note.',
      instruction: '',
      opKind: 'ask',
      promptPayload: 'Please polish this private note.',
    });
    assert.strictEqual(v8_2Route.tier, 'local_lite', 'clean v8.2 install must route to local_lite');
    assert.strictEqual(v8_2Harness.decisionCalls.length, 1);
    assert.ok(v8_2Harness.decisionCalls[0].choices.some((c) => c.id === 'local_lite'), 'local_lite choice must be offered for clean v8.2 install');

    // 16b. Clean Windows syki-small install enables local_lite (and local_small) routing
    const smallHarness = createDecisionSandbox({
      decisionStatusPayload: { installed: true, runtimeInstalled: true, modelInstalled: true },
      liteStatusPayload: {
        ...baseLiteFlags,
        installed: true,
        anyModelInstalled: true,
        runtimeInstalled: true,
        smallInstalled: true,
      },
      filterInstalled: true,
      mockChoiceId: 'local_lite',
    });
    const smallCaps = await smallHarness.sandbox.getLocalAiCapabilitiesAsync(true);
    assert.strictEqual(smallCaps.liteInstalled, true, 'clean syki-small install must resolve liteInstalled=true');
    assert.strictEqual(smallCaps.smallInstalled, true, 'clean syki-small install must resolve smallInstalled=true');
    const smallRoute = await smallHarness.sandbox.resolveRoutedTextModelAsync({
      inputText: 'Please polish this private note.',
      instruction: '',
      opKind: 'ask',
      promptPayload: 'Please polish this private note.',
    });
    assert.strictEqual(smallRoute.tier, 'local_lite', 'clean syki-small install must allow local_lite routing');
    assert.ok(smallHarness.decisionCalls[0].choices.some((c) => c.id === 'local_lite'), 'local_lite choice must be offered for clean syki-small install');
    assert.ok(smallHarness.decisionCalls[0].choices.some((c) => c.id === 'local_small'), 'local_small choice must be offered for clean syki-small install');

    // 16c. Clean uninstalled macOS payload (and defensive legacy available:true) must resolve false and skip decision queries
    for (const payload of [
      {
        label: 'clean macOS payload',
        decisionStatusPayload: { installed: false, runtimeInstalled: false, modelInstalled: false },
        liteStatusPayload: { ...baseLiteFlags, installed: false, anyModelInstalled: false, runtimeInstalled: false },
      },
      {
        label: 'defensive available:true without installed',
        decisionStatusPayload: { available: true, installed: false, runtimeInstalled: false, modelInstalled: false },
        liteStatusPayload: { ...baseLiteFlags, available: true, installed: false, anyModelInstalled: false, runtimeInstalled: false },
      },
      {
        label: 'partial install without runtime',
        decisionStatusPayload: { installed: false, runtimeInstalled: false, modelInstalled: true },
        liteStatusPayload: { ...baseLiteFlags, installed: false, anyModelInstalled: true, runtimeInstalled: false, v8_2Installed: true, smallInstalled: true },
      },
    ]) {
      const h = createDecisionSandbox({
        decisionStatusPayload: payload.decisionStatusPayload,
        liteStatusPayload: payload.liteStatusPayload,
        filterInstalled: false,
      });
      const caps = await h.sandbox.getLocalAiCapabilitiesAsync(true);
      assert.strictEqual(caps.liteInstalled, false, `${payload.label}: liteInstalled must be false`);
      assert.strictEqual(caps.smallInstalled, false, `${payload.label}: smallInstalled must be false`);
      assert.strictEqual(caps.decisionInstalled, false, `${payload.label}: decisionInstalled must be false`);
      const route = await h.sandbox.resolveRoutedTextModelAsync({
        inputText: 'Short note',
        instruction: '',
        opKind: 'ask',
        promptPayload: 'Short note',
      });
      assert.notStrictEqual(route.tier, 'local_lite', `${payload.label}: must not route to local_lite`);
      assert.strictEqual(h.decisionCalls.length, 0, `${payload.label}: must skip queryDecisionAsync when decisionInstalled is false`);
    }

    console.log('PASS: canonical installed status contract for clean v8.2, clean syki-small, partial install, and uninstalled macOS payloads');
  }

  console.log('All pii_fail_closed tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
