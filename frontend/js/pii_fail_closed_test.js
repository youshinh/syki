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

const fnIsCloudEndpoint = extractFunctionSource(appSrc, 'function isCloudEndpoint(');
const fnGetActivePiiMaskConfig = extractFunctionSource(appSrc, 'function getActivePiiMaskConfig(');
const fnFormatStructured = extractFunctionSource(appSrc, 'function formatStructuredBackendError(');
const fnExtractL2 = extractFunctionSource(appSrc, 'async function extractLayer2PiiSpansAsync(');
const fnShowNotice = extractFunctionSource(appSrc, 'function showPiiFailClosedNotice(');
const fnPrepare = extractFunctionSource(appSrc, 'async function preparePromptWithPiiMaskAsync(');
const fnGetLocalCaps = extractFunctionSource(appSrc, 'async function getLocalAiCapabilitiesAsync(');
const fnResolveRouted = extractFunctionSource(appSrc, 'async function resolveRoutedTextModelAsync(');
const fnDispatch = extractFunctionSource(appSrc, 'function dispatchProtectedQueryLLM(');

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
