'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const LlmError = require('./llm_error.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');
const llmBarsSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const I18N = loadI18n();

function extractFunctionSource(src, signature) {
  const start = src.indexOf(signature);
  assert.notStrictEqual(start, -1, `Could not find ${signature}`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
    if (inSingle || inDouble || inTemplate) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unterminated function body for ${signature}`);
}

const fnRedactLlmSecrets = extractFunctionSource(llmBarsSrc, 'function redactLlmSecrets(');
const fnPlainLlmError = extractFunctionSource(llmBarsSrc, 'function plainLlmError(');
const fnIsSykiDiagramConfig = extractFunctionSource(llmBarsSrc, 'function isSykiDiagramConfig(');
const fnDescribeLlmFailure = extractFunctionSource(llmBarsSrc, 'function describeLlmFailure(');
const fnAskDestination = extractFunctionSource(llmBarsSrc, 'function askDestination(');
const fnCloudConsentMap = extractFunctionSource(llmBarsSrc, 'function cloudConsentMap(');
const fnCloudConsentGiven = extractFunctionSource(llmBarsSrc, 'function cloudConsentGiven(');
const fnCloudConsentHosts = extractFunctionSource(llmBarsSrc, 'function cloudConsentHosts(');
const fnRememberCloudConsent = extractFunctionSource(llmBarsSrc, 'function rememberCloudConsent(');
const fnNeedsCloudConsent = extractFunctionSource(llmBarsSrc, 'function needsCloudConsent(');
const fnIsLlmConfigured = extractFunctionSource(appSrc, 'function isLlmConfigured(');
const fnOpenAiSetupFromNotice = extractFunctionSource(llmBarsSrc, 'function openAiSetupFromNotice(');
const fnShowAiSetupRequiredToast = extractFunctionSource(llmBarsSrc, 'function showAiSetupRequiredToast(');
const fnEnsureAiReadyAndConsented = extractFunctionSource(llmBarsSrc, 'async function ensureAiReadyAndConsented(');
const fnGenerateAiCliCommand = extractFunctionSource(llmBarsSrc, 'async function generateAiCliCommand(');
const fnExecuteCliFilter = extractFunctionSource(llmBarsSrc, 'async function executeCliFilter(');

function createCliSandbox(opts = {}) {
  const lang = opts.lang || 'en';
  const t = createTranslator(I18N, lang);
  const shownMessages = [];
  const confirmCalls = [];
  const piiCalls = [];
  const backendGenerateCalls = [];
  const approveProgramCalls = [];
  const reopenCalls = [];
  const openCliTabCalls = [];
  let saveConfigCalls = 0;
  let renderConsentRowCalls = 0;
  let focusCalls = 0;
  let reqSeq = 0;

  const cliFilterInput = {
    value: opts.inputValue !== undefined ? opts.inputValue : 'list markdown files',
    disabled: false,
    title: '',
    scrollLeft: 0,
    focus: () => { focusCalls++; },
    setSelectionRange: () => {},
  };

  const editor = {
    value: opts.editorValue !== undefined ? opts.editorValue : 'hello world',
    selectionStart: 0,
    selectionEnd: 0,
    focus: () => {},
    setSelectionRange: () => {},
  };

  const config = opts.config || {
    general: { language: lang, cloudConsent: {} },
    text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
    cli: { baseUrl: '', model: '', apiKey: '', openErrorInNewTab: Boolean(opts.openErrorInNewTab) },
  };

  const aiCliGenCallbacks = new Map();
  const cliCallbacks = new Map();

  const sandbox = {
    SYKI_DIAGRAM_COMPILE_ERROR_PREFIX: '__SYKI_DIAGRAM_COMPILE_ERROR__:',
    LLM_KEY_HOSTS: ['googleapis.com', 'openai.com', 'groq.com', 'together.xyz', 'openrouter.ai'],
    config,
    isAiCliMode: Boolean(opts.isAiCliMode),
    isAiCliGenerating: false,
    isCliFilterRunning: false,
    activeAiCliGenReqId: null,
    activeCliReqId: null,
    cliBadgeVerdict: '',
    cliFilterInput,
    cliFilterPreview: null,
    t,
    goErr: opts.goErr || ((e) => `LOC(${String(e == null ? '' : e)})`),
    genReqId: (prefix) => `${prefix}${++reqSeq}`,
    getActiveTab: () => ({ id: 'tab-1', path: 'C:/notes/work.md' }),
    getActiveEditor: () => editor,
    getTabIdForEditor: () => 'tab-1',
    getTab: () => ({ id: 'tab-1', path: 'C:/notes/work.md' }),
    editorForTab: () => editor,
    borrowedApiKey: () => '',
    closeCliFilterBar: () => {},
    updateCliFilterBarModeUI: () => {},
    updateCliFilterPreview: () => {},
    syncCliFilterPreviewExpanded: () => {},
    positionCliBar: () => {},
    setCliMode: (v) => { sandbox.isAiCliMode = !!v; },
    resetCliFilterUI: () => {
      sandbox.isAiCliGenerating = false;
      sandbox.isCliFilterRunning = false;
      cliFilterInput.disabled = false;
    },
    reopenCliFilterAfterError: (verdict, cmd) => {
      reopenCalls.push({ verdict, cmd });
      sandbox.isCliFilterRunning = false;
      cliFilterInput.disabled = false;
    },
    cliResultPlacement: () => 'below',
    isCliOutputSameAsInput: () => false,
    insertCliOutputBelow: () => true,
    replaceWithCliOutput: () => {},
    getFormattedDateTime: () => '2026-12-23 00:00:00',
    createTab: (title, content) => {
      const tab = { id: `tab-cli-${openCliTabCalls.length + 1}`, title, content };
      openCliTabCalls.push({ title, content });
      return tab;
    },
    selectTab: () => {},
    showMessage: (msg, duration, mOpts) => {
      shownMessages.push({ msg, duration, opts: mOpts });
    },
    savePersistentConfig: async () => {
      saveConfigCalls++;
      return true;
    },
    renderCloudConsentRow: () => {
      renderConsentRowCalls++;
    },
    customConfirm: async (msg, cOpts) => {
      confirmCalls.push({ msg, opts: cOpts ? { ...cOpts } : cOpts, inputDisabledAtPrompt: cliFilterInput.disabled });
      if (typeof opts.onConfirm === 'function') return opts.onConfirm(msg, cOpts);
      return opts.confirmResult !== undefined ? opts.confirmResult : false;
    },
    preparePromptWithPiiMaskAsync: async (promptText, cfg) => {
      piiCalls.push({ promptText, cfg: { ...cfg } });
      return { prompt: promptText, mappings: [], cancelled: false };
    },
    window: {
      LlmError,
      __aiCliGenCallbacks: aiCliGenCallbacks,
      __cliCallbacks: cliCallbacks,
      confirm: () => { throw new Error('window.confirm must never be called'); },
      backend: {
        generateCliCommandAsync: (reqID, prompt, cfgJson, metaJson) => {
          backendGenerateCalls.push({ reqID, prompt, cfg: JSON.parse(cfgJson), meta: JSON.parse(metaJson) });
          if (typeof opts.onGenerateCli === 'function') {
            opts.onGenerateCli(reqID, aiCliGenCallbacks);
          } else {
            const cb = aiCliGenCallbacks.get(reqID);
            if (cb) cb('ls *.md', '', { isSafe: true });
          }
        },
        runCommandFilterAsync: async (id, cmdStr, inputContent) => {
          if (typeof opts.onRunCommandFilter === 'function') {
            return opts.onRunCommandFilter(id, cmdStr, inputContent, cliCallbacks);
          }
          const cb = cliCallbacks.get(id);
          if (cb) cb({ exitCode: 0, output: 'ok', error: '' }, '');
          return { allowed: true };
        },
        approveProgram: async (subject) => {
          approveProgramCalls.push(subject);
          return true;
        },
      },
    },
    console: { warn: () => {}, log: () => {}, error: () => {} },
  };
  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext([
    fnRedactLlmSecrets,
    fnPlainLlmError,
    fnIsSykiDiagramConfig,
    fnDescribeLlmFailure,
    fnAskDestination,
    fnCloudConsentMap,
    fnCloudConsentGiven,
    fnCloudConsentHosts,
    fnRememberCloudConsent,
    fnNeedsCloudConsent,
    fnIsLlmConfigured,
    fnOpenAiSetupFromNotice,
    fnShowAiSetupRequiredToast,
    fnEnsureAiReadyAndConsented,
    fnGenerateAiCliCommand,
    fnExecuteCliFilter,
  ].join('\n'), sandbox);

  return {
    sandbox,
    t,
    shownMessages,
    confirmCalls,
    piiCalls,
    backendGenerateCalls,
    approveProgramCalls,
    reopenCalls,
    openCliTabCalls,
    getSaveConfigCalls: () => saveConfigCalls,
    getRenderConsentRowCalls: () => renderConsentRowCalls,
    getFocusCalls: () => focusCalls,
  };
}

async function run() {
  // 1. Static source contracts: no window.confirm in executeCliFilter, and deferredHost exposes customConfirm
  {
    assert.ok(!fnExecuteCliFilter.includes('window.confirm'), 'executeCliFilter must never call window.confirm');
    assert.ok(fnExecuteCliFilter.includes('customConfirm'), 'executeCliFilter must use customConfirm');
    assert.ok(/\bcustomConfirm\b/.test(appSrc.slice(appSrc.indexOf('const deferredHost =') >= 0 ? appSrc.indexOf('const deferredHost =') : 0)) && /copyTextToClipboard,[^\n]*\bcustomConfirm\b/.test(appSrc), 'app.js deferredHost must expose customConfirm');
    console.log('PASS: static source contract verified (no window.confirm in executeCliFilter; deferredHost exposes customConfirm)');
  }

  // 2. Config-aware askDestination & needsCloudConsent (default config.text, distinct config.cli.baseUrl, local skip, scheme isolation)
  {
    const h = createCliSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
        cli: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-1234567890abcdef' },
      },
    });

    // Default (no arg) evaluates config.text (local) -> no consent needed
    assert.strictEqual(h.sandbox.needsCloudConsent(), false, 'local config.text does not require cloud consent');
    assert.strictEqual(h.sandbox.askDestination().kind, 'local');

    // Explicit cloud CLI config -> requires consent
    const cliDest = h.sandbox.askDestination(h.sandbox.config.cli);
    assert.strictEqual(cliDest.kind, 'cloud');
    assert.strictEqual(cliDest.host, 'api.openai.com');
    assert.strictEqual(cliDest.consentKey, 'api.openai.com');
    assert.strictEqual(h.sandbox.needsCloudConsent(h.sandbox.config.cli), true, 'unapproved cloud config.cli requires consent');

    // Local CLI configs never require consent
    for (const localUrl of ['http://localhost:11434', 'http://127.0.0.1:8080/v1', 'syki-lite://local']) {
      assert.strictEqual(
        h.sandbox.needsCloudConsent({ baseUrl: localUrl, model: 'local-model' }),
        false,
        `local endpoint ${localUrl} must never require consent`
      );
    }

    // Scheme isolation: approving https://api.example.com does NOT approve http://api.example.com
    await h.sandbox.rememberCloudConsent('api.example.com');
    assert.strictEqual(
      h.sandbox.needsCloudConsent({ baseUrl: 'https://api.example.com/v1', model: 'm' }),
      false,
      'https host is approved after remembering api.example.com'
    );
    assert.strictEqual(
      h.sandbox.needsCloudConsent({ baseUrl: 'http://api.example.com/v1', model: 'm' }),
      true,
      'http host must remain unapproved when only https host was approved'
    );
    console.log('PASS: config-aware askDestination and needsCloudConsent verified (including local skip and scheme isolation)');
  }

  // 3. generateAiCliCommand cloud consent: cancel aborts before disabling input, PII masking, or network call
  {
    const h = createCliSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
        cli: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-secret-key-9999' },
      },
      confirmResult: false,
    });

    await h.sandbox.generateAiCliCommand();

    assert.strictEqual(h.confirmCalls.length, 1, 'cloud consent modal must be opened once');
    assert.strictEqual(h.confirmCalls[0].inputDisabledAtPrompt, false, 'input must not be disabled before consent');
    assert.strictEqual(h.confirmCalls[0].msg, I18N.en.askConsentText.replace('{host}', 'api.openai.com'));
    assert.deepStrictEqual(h.confirmCalls[0].opts, { okLabel: I18N.en.askConsentAllow, safeDefault: true });
    assert.strictEqual(h.piiCalls.length, 0, 'canceling consent must skip PII masking');
    assert.strictEqual(h.backendGenerateCalls.length, 0, 'canceling consent must not dispatch backend call');
    assert.strictEqual(h.getSaveConfigCalls(), 0, 'canceling consent must not save config');
    assert.deepStrictEqual({ ...h.sandbox.config.general.cloudConsent }, {}, 'cloudConsent map remains empty');
    assert.strictEqual(h.getFocusCalls(), 1, 'canceling consent must return focus to cliFilterInput');
    assert.strictEqual(h.sandbox.isAiCliGenerating, false);
    console.log('PASS: generateAiCliCommand cancel path aborts before PII masking/network and restores focus');
  }

  // 4. generateAiCliCommand cloud consent: fallback config.text.baseUrl prompts, approves, persists, and shares consent with Ask
  {
    const h = createCliSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-7-sonnet', apiKey: 'sk-ant-1234567890123456' },
        cli: { baseUrl: '', model: '', apiKey: '' },
      },
      confirmResult: true,
    });

    await h.sandbox.generateAiCliCommand();

    assert.strictEqual(h.confirmCalls.length, 1, 'fallback cloud text.baseUrl must prompt for consent');
    assert.strictEqual(h.confirmCalls[0].msg, I18N.en.askConsentText.replace('{host}', 'api.anthropic.com'));
    assert.strictEqual(h.getSaveConfigCalls(), 1, 'approving consent persists config before sending');
    assert.strictEqual(h.getRenderConsentRowCalls(), 1, 'approving consent updates Settings consent row');
    assert.ok(h.sandbox.config.general.cloudConsent['api.anthropic.com'], 'host saved to config.general.cloudConsent');
    assert.strictEqual(h.backendGenerateCalls.length, 1, 'backend call dispatched after approval');
    assert.strictEqual(h.sandbox.needsCloudConsent(), false, 'Ask (default config.text) now skips consent for same host');

    // Second AI-CLI call to same host skips consent modal
    h.sandbox.cliFilterInput.value = 'count lines';
    await h.sandbox.generateAiCliCommand();
    assert.strictEqual(h.confirmCalls.length, 1, 'subsequent AI-CLI request to approved host skips modal');
    assert.strictEqual(h.backendGenerateCalls.length, 2);
    console.log('PASS: generateAiCliCommand approval persists consent, skips subsequent prompts, and shares with Ask');
  }

  // 5. generateAiCliCommand skips consent for local CLI endpoints
  {
    const h = createCliSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: '' },
        cli: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
      },
      confirmResult: false,
    });

    await h.sandbox.generateAiCliCommand();
    assert.strictEqual(h.confirmCalls.length, 0, 'local config.cli.baseUrl must not prompt even when config.text is cloud');
    assert.strictEqual(h.backendGenerateCalls.length, 1);
    console.log('PASS: generateAiCliCommand skips cloud consent for local config.cli.baseUrl');
  }

  // 5b. generateAiCliCommand awaits ensureFeature('ai') when window.LlmError is not loaded yet
  {
    let ensuredFeatures = [];
    const h = createCliSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
        cli: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-cold-start-123456' },
      },
      confirmResult: false,
    });
    h.sandbox.window.LlmError = undefined;
    h.sandbox.ensureFeature = async (name) => {
      ensuredFeatures.push(name);
      if (name === 'ai') h.sandbox.window.LlmError = LlmError;
    };

    await h.sandbox.generateAiCliCommand();
    assert.deepStrictEqual(ensuredFeatures, ['ai'], 'generateAiCliCommand must hydrate ai feature bundle before checking cloud consent');
    assert.strictEqual(h.confirmCalls.length, 1, 'cloud consent modal must still prompt after hydrating LlmError');
    assert.strictEqual(h.backendGenerateCalls.length, 0, 'canceling after hydrating LlmError must abort request');
    console.log('PASS: generateAiCliCommand hydrates ai feature bundle before checking cloud consent on cold start');
  }

  // 6. generateAiCliCommand catch block redacts secrets and formats network/timeout/auth errors via plainLlmError
  {
    const secretKey = 'AIzaSyFakeSecretKeyForCliTest12345';
    const cases = [
      {
        name: 'auth error with leaked keys (EN)',
        lang: 'en',
        rawErr: `APIエラー (401): https://generativelanguage.googleapis.com/v1/models?key=${secretKey} Bearer tok_secret_1234567890 sk-proj-abcdef12345678901234`,
        expectedSub: I18N.en.llmErrAuth.replace('{status}', '401'),
      },
      {
        name: 'timeout error (EN)',
        lang: 'en',
        rawErr: `context deadline exceeded while calling https://api.openai.com/v1?api_key=${secretKey}`,
        expectedSub: I18N.en.llmErrTimeout,
      },
      {
        name: 'cloud network error (JA)',
        lang: 'ja',
        rawErr: `接続エラー (https://api.openai.com/v1): dial tcp connection refused token=${secretKey}`,
        expectedSub: I18N.ja.llmErrConnCloud.replace('{target}', 'api.openai.com'),
      },
      {
        name: 'other unknown error redacts secrets',
        lang: 'en',
        rawErr: `Unexpected failure with key=${secretKey} and Bearer mySecretBearerToken999`,
        expectedSub: 'Unexpected failure with key=*** and Bearer ***',
      },
    ];

    for (const tc of cases) {
      const h = createCliSandbox({
        lang: tc.lang,
        config: {
          general: { language: tc.lang, cloudConsent: { 'api.openai.com': '2026-12-23' } },
          text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
          cli: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: secretKey },
        },
        onGenerateCli: (reqID, callbacks) => {
          const cb = callbacks.get(reqID);
          if (cb) cb('', tc.rawErr, null);
        },
      });

      await h.sandbox.generateAiCliCommand();

      const errToasts = h.shownMessages.filter((m) => m.msg !== h.t('aiCliGenerating'));
      assert.strictEqual(errToasts.length, 1, `${tc.name}: expected 1 error toast`);
      const toastMsg = errToasts[0].msg;
      assert.ok(!toastMsg.includes(secretKey), `${tc.name}: must redact API key`);
      assert.ok(!toastMsg.includes('tok_secret_1234567890'), `${tc.name}: must redact Bearer token`);
      assert.ok(!toastMsg.includes('sk-proj-abcdef12345678901234'), `${tc.name}: must redact sk- key`);
      assert.ok(!toastMsg.includes('mySecretBearerToken999'), `${tc.name}: must redact custom Bearer token`);
      assert.strictEqual(toastMsg, h.t('cliError', { err: tc.expectedSub }), `${tc.name}: expected plainLlmError summary`);
      assert.strictEqual(h.getFocusCalls(), 1, `${tc.name}: focus returns to cliFilterInput`);
    }
    console.log('PASS: generateAiCliCommand redacts secrets and formats errors through plainLlmError (EN & JA)');
  }

  // 7. executeCliFilter verdict === 'ask': accept path uses customConfirm (EN & JA), formats reason with goErr, approves & retries
  {
    for (const lang of ['en', 'ja']) {
      let filterAttempt = 0;
      const h = createCliSandbox({
        lang,
        inputValue: 'mytool --flag',
        confirmResult: true,
        onRunCommandFilter: async (id, cmdStr, inputContent, callbacks) => {
          filterAttempt++;
          if (filterAttempt === 1) {
            return {
              allowed: false,
              decision: {
                verdict: 'ask',
                subject: 'mytool',
                reason: 'untrusted_binary',
              },
            };
          }
          const cb = callbacks.get(id);
          if (cb) cb({ exitCode: 0, output: 'sorted output', error: '' }, '');
          return { allowed: true };
        },
      });

      await h.sandbox.executeCliFilter();

      assert.strictEqual(h.confirmCalls.length, 1, `${lang}: customConfirm must be invoked once`);
      assert.deepStrictEqual(h.confirmCalls[0].opts, {
        okLabel: h.t('cliApproveProgramOk'),
        multiline: true,
        safeDefault: true,
      });
      const expectedPrompt = h.t('cliApproveProgramPrompt', {
        subject: 'mytool',
        reason: 'LOC(untrusted_binary)',
        cmd: 'mytool --flag',
      });
      assert.strictEqual(h.confirmCalls[0].msg, expectedPrompt, `${lang}: prompt must use localized i18n copy with goErr reason`);
      assert.deepStrictEqual(h.approveProgramCalls, ['mytool'], `${lang}: approveProgram called with subject`);
      assert.strictEqual(filterAttempt, 2, `${lang}: command retried after approval`);
    }
    console.log('PASS: executeCliFilter verdict=ask accept path uses customConfirm, goErr, and retries (EN & JA)');
  }

  // 8. executeCliFilter verdict === 'ask': cancel path keeps Command Bar in warn state without calling approveProgram
  {
    const h = createCliSandbox({
      lang: 'en',
      inputValue: 'mytool --danger',
      confirmResult: false,
      onRunCommandFilter: async () => ({
        allowed: false,
        decision: {
          verdict: 'ask',
          subject: 'mytool',
          reason: 'requires_trust',
        },
      }),
    });

    await h.sandbox.executeCliFilter();

    assert.strictEqual(h.confirmCalls.length, 1);
    assert.strictEqual(h.approveProgramCalls.length, 0, 'canceling must not call approveProgram');
    assert.deepStrictEqual(h.reopenCalls, [{ verdict: 'warn', cmd: 'mytool --danger' }], 'canceling reopens bar in warn state');
    const blockToasts = h.shownMessages.filter((m) => m.msg === h.t('cliBlockedError', { reason: 'LOC(requires_trust)' }));
    assert.strictEqual(blockToasts.length, 1, 'canceling shows formatted cliBlockedError');
    console.log('PASS: executeCliFilter verdict=ask cancel path does not approve and reopens bar in warn state');
  }

  // 8b. executeCliFilter verdict === 'deny': shows cliBlockedError, reopens bar in blocked state, and never opens an error tab
  {
    const h = createCliSandbox({
      lang: 'en',
      inputValue: 'rm -rf /tmp/demo',
      openErrorInNewTab: true,
      onRunCommandFilter: async () => ({
        allowed: false,
        decision: {
          verdict: 'deny',
          subject: 'rm',
          reason: 'command_denied',
        },
      }),
    });

    await h.sandbox.executeCliFilter();

    assert.strictEqual(h.confirmCalls.length, 0, 'deny must not prompt customConfirm');
    assert.strictEqual(h.approveProgramCalls.length, 0, 'deny must not call approveProgram');
    assert.strictEqual(h.openCliTabCalls.length, 0, 'deny must not open an exception or error tab');
    assert.deepStrictEqual(h.reopenCalls, [{ verdict: 'blocked', cmd: 'rm -rf /tmp/demo' }], 'deny reopens bar in blocked state');
    const blockToasts = h.shownMessages.filter((m) => m.msg === h.t('cliBlockedError', { reason: 'LOC(command_denied)' }));
    assert.strictEqual(blockToasts.length, 1, 'deny shows formatted cliBlockedError');
    assert.ok(!h.shownMessages.some((m) => m.msg === h.t('cliErrorTabOpened')), 'deny must not show cliErrorTabOpened');
    console.log('PASS: executeCliFilter verdict=deny shows cliBlockedError, reopens bar in blocked state, and avoids error tab');
  }

  // 8c. executeCliFilter verdict === 'ask' approved but retry is still blocked (deny -> blocked, ask -> warn)
  {
    const retryCases = [
      {
        name: 'retry denied',
        retryDecision: { verdict: 'deny', subject: 'mytool', reason: 'policy_denied_after_approval' },
        expectedReopenVerdict: 'blocked',
        expectedReason: 'LOC(policy_denied_after_approval)',
      },
      {
        name: 'retry still requires ask',
        retryDecision: { verdict: 'ask', subject: 'othertool', reason: 'second_program_untrusted' },
        expectedReopenVerdict: 'warn',
        expectedReason: 'LOC(second_program_untrusted)',
      },
    ];

    for (const tc of retryCases) {
      let filterAttempt = 0;
      const h = createCliSandbox({
        lang: 'en',
        inputValue: 'mytool | othertool',
        confirmResult: true,
        openErrorInNewTab: true,
        onRunCommandFilter: async () => {
          filterAttempt++;
          if (filterAttempt === 1) {
            return {
              allowed: false,
              decision: {
                verdict: 'ask',
                subject: 'mytool',
                reason: 'untrusted_binary',
              },
            };
          }
          return {
            allowed: false,
            decision: tc.retryDecision,
          };
        },
      });

      await h.sandbox.executeCliFilter();

      assert.strictEqual(h.confirmCalls.length, 1, `${tc.name}: customConfirm invoked once`);
      assert.deepStrictEqual(h.approveProgramCalls, ['mytool'], `${tc.name}: approveProgram called for initial subject`);
      assert.strictEqual(filterAttempt, 2, `${tc.name}: command retried once after approval`);
      assert.strictEqual(h.openCliTabCalls.length, 0, `${tc.name}: blocked retry must not open an error tab`);
      assert.deepStrictEqual(h.reopenCalls, [{ verdict: tc.expectedReopenVerdict, cmd: 'mytool | othertool' }], `${tc.name}: reopens bar with updated post-retry verdict`);
      const blockToasts = h.shownMessages.filter((m) => m.msg === h.t('cliBlockedError', { reason: tc.expectedReason }));
      assert.strictEqual(blockToasts.length, 1, `${tc.name}: shows cliBlockedError with updated post-retry reason`);
      assert.ok(!h.shownMessages.some((m) => m.msg === h.t('cliErrorTabOpened')), `${tc.name}: must not show cliErrorTabOpened`);
    }
    console.log('PASS: executeCliFilter blocked retry after ask approval uses updated decision and avoids error tab');
  }

  // 8d. executeCliFilter missing decision payload falls back to deny ('blocked') and res.error / default reason
  {
    const missingDecisionCases = [
      {
        name: 'missing decision with res.error',
        response: { allowed: false, error: 'policy_rejected' },
        expectedReason: 'LOC(policy_rejected)',
      },
      {
        name: 'missing decision without res.error',
        response: { allowed: false },
        expectedReason: 'LOC(Blocked by security policy)',
      },
    ];

    for (const tc of missingDecisionCases) {
      const h = createCliSandbox({
        lang: 'en',
        inputValue: 'unknowncmd --arg',
        openErrorInNewTab: true,
        onRunCommandFilter: async () => tc.response,
      });

      await h.sandbox.executeCliFilter();

      assert.strictEqual(h.openCliTabCalls.length, 0, `${tc.name}: must not open an error tab`);
      assert.deepStrictEqual(h.reopenCalls, [{ verdict: 'blocked', cmd: 'unknowncmd --arg' }], `${tc.name}: falls back to blocked state`);
      const blockToasts = h.shownMessages.filter((m) => m.msg === h.t('cliBlockedError', { reason: tc.expectedReason }));
      assert.strictEqual(blockToasts.length, 1, `${tc.name}: shows cliBlockedError with fallback reason`);
      assert.ok(!h.shownMessages.some((m) => m.msg === h.t('cliErrorTabOpened')), `${tc.name}: must not show cliErrorTabOpened`);
    }
    console.log('PASS: executeCliFilter missing decision payload falls back to blocked state and default reason without error tab');
  }

  // 9. generateAiCliCommand guards against double-submit during async ensureFeature/cloud consent
  {
    const h = createCliSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
        cli: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-secret-key-9999' },
      },
      confirmResult: false,
    });
    let releaseEnsure;
    let ensureCalls = 0;
    h.sandbox.window.LlmError = undefined;
    h.sandbox.ensureFeature = async (name) => {
      ensureCalls++;
      await new Promise((resolve) => { releaseEnsure = resolve; });
      if (name === 'ai') h.sandbox.window.LlmError = LlmError;
    };

    const p1 = h.sandbox.generateAiCliCommand();
    assert.strictEqual(h.sandbox.isAiCliGenerating, true, 'isAiCliGenerating must be set before awaiting ensureFeature');
    const p2 = h.sandbox.generateAiCliCommand();
    assert.strictEqual(ensureCalls, 1, 'double-submit during ensureFeature must not invoke ensureFeature twice');

    releaseEnsure();
    await Promise.all([p1, p2]);
    assert.strictEqual(h.confirmCalls.length, 1, 'double-submit must open cloud consent modal only once');
    assert.strictEqual(h.confirmCalls[0].inputDisabledAtPrompt, false, 'input remains enabled at consent prompt');
    assert.strictEqual(h.sandbox.isAiCliGenerating, false, 'isAiCliGenerating must reset after cancel');
    assert.strictEqual(h.backendGenerateCalls.length, 0, 'canceling must not dispatch backend call');
    console.log('PASS: generateAiCliCommand blocks double-submit during ensureFeature/consent and resets cleanly');
  }

  console.log('\nALL cli_bar_safeguards_test assertions PASSED.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
