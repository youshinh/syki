'use strict';

// Unit tests for centralized AI setup and cloud consent preflight across:
// - isLlmConfigured(showToast, modelCfg)
// - ensureAiReadyAndConsented(opts)
// - generateAiCliCommand (Command Bar AI)
// - triggerAICorrection (Alt+C / Context Menu / Command Palette)
// - convertSelectionToMermaid (non-diagram fallback vs syki-diagram local)
// - generateImagePromptFromMermaid
// - summarizeTerminalOutputToLeftNote
// - dispatchProtectedQueryLLM fail-closed safety net
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LlmError = require('./llm_error.js');
const { extractFunctionSource, extractSlice } = require('../../tests/helpers/source_extract.js');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const LLM_SRC = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
const I18N = loadI18n();

const IS_LLM_CONFIGURED_SLICE = extractSlice(APP_SRC, 'const LLM_KEY_HOSTS =', 'function isCloudEndpoint(');
const FN_CONVERT_MERMAID = extractFunctionSource(APP_SRC, 'async function convertSelectionToMermaid(');
const FN_GEN_IMG_PROMPT = extractFunctionSource(APP_SRC, 'async function generateImagePromptFromMermaid(');
const FN_SUMMARIZE_TERMINAL = extractFunctionSource(APP_SRC, 'function summarizeTerminalOutputToLeftNote(');

const FN_ASK_DESTINATION = extractFunctionSource(LLM_SRC, 'function askDestination(');
const FN_CLOUD_CONSENT_MAP = extractFunctionSource(LLM_SRC, 'function cloudConsentMap(');
const FN_CLOUD_CONSENT_GIVEN = extractFunctionSource(LLM_SRC, 'function cloudConsentGiven(');
const FN_REMEMBER_CLOUD_CONSENT = extractFunctionSource(LLM_SRC, 'function rememberCloudConsent(');
const FN_NEEDS_CLOUD_CONSENT = extractFunctionSource(LLM_SRC, 'function needsCloudConsent(');
const FN_OPEN_AI_SETUP = extractFunctionSource(LLM_SRC, 'function openAiSetupFromNotice(');
const FN_SHOW_SETUP_TOAST = extractFunctionSource(LLM_SRC, 'function showAiSetupRequiredToast(');
const FN_PREFLIGHT = extractFunctionSource(LLM_SRC, 'async function ensureAiReadyAndConsented(');
const FN_DISPATCH = extractFunctionSource(LLM_SRC, 'function dispatchProtectedQueryLLM(');
const FN_TRIGGER_CORRECTION = extractFunctionSource(LLM_SRC, 'async function triggerAICorrection(');
const FN_BORROWED_KEY = extractFunctionSource(LLM_SRC, 'function borrowedApiKey(');
const FN_GEN_CLI = extractFunctionSource(LLM_SRC, 'async function generateAiCliCommand(');

function createPreflightSandbox(opts = {}) {
  const lang = opts.lang || 'en';
  const t = createTranslator(I18N, lang);
  const shownMessages = [];
  const confirmCalls = [];
  const piiCalls = [];
  const queryLLMCalls = [];
  const cliGenCalls = [];
  const onLlmResults = [];
  const openInlinePromptCalls = [];
  const openSettingsCalls = [];
  const insertedAnchors = [];
  const transientAnchors = [];
  let closeCliCalls = 0;
  let saveConfigCalls = 0;
  let renderConsentRowCalls = 0;
  let modeUiUpdates = 0;
  let cliFocusCalls = 0;
  let reqSeq = 0;

  const initialEditorText = opts.editorValue !== undefined
    ? opts.editorValue
    : 'Teh quick brown fox\n```mermaid\nflowchart TD\n  A --> B\n```';

  const tab = {
    id: 'tab-1',
    title: 'Note 1',
    path: 'C:/notes/test.md',
    content: initialEditorText,
    isDirty: false,
  };

  const editor = {
    value: initialEditorText,
    selectionStart: opts.selectionStart !== undefined ? opts.selectionStart : 0,
    selectionEnd: opts.selectionEnd !== undefined ? opts.selectionEnd : 19,
    focus() {},
    setSelectionRange(s, e) {
      this.selectionStart = s;
      this.selectionEnd = e;
    },
  };

  const cliFilterInput = {
    value: opts.cliInput !== undefined ? opts.cliInput : 'find large files',
    disabled: false,
    title: '',
    scrollLeft: 0,
    focus() { cliFocusCalls++; },
    setSelectionRange() {},
  };

  const config = opts.config || {
    general: { language: lang, cloudConsent: {} },
    text: { baseUrl: '', model: '', apiKey: '' },
    cli: { baseUrl: '', model: '', apiKey: '' },
  };

  const pendingLLMRequests = new Map();
  const aiCliGenCallbacks = new Map();

  const sandbox = {
    config,
    activeTabId: tab.id,
    editorEl: editor,
    cliFilterBar: {
      classList: createMockClassList(),
    },
    cliFilterInput,
    cliFilterPreview: null,
    isAiCliMode: true,
    isAiCliGenerating: false,
    isCliFilterRunning: false,
    activeAiCliGenReqId: null,
    cliBadgeVerdict: '',
    diagramModelInstalled: opts.diagramModelInstalled !== undefined ? opts.diagramModelInstalled : false,
    pendingLLMRequests,
    t,
    goErr: (e) => String(e || ''),
    genReqId: (prefix) => `${prefix}${++reqSeq}`,
    getTab: (id) => (id === tab.id ? tab : null),
    getActiveTab: () => tab,
    getActiveEditor: () => editor,
    getActivePaneTarget: () => ({ editor, tab, previewPane: null }),
    ensureFeature: async () => {},
    clearGhostText: () => {},
    trimmedSpan: (_val, s, e) => ({ start: s, end: e }),
    uniqueAnchorLabel: (_tabId, label) => label,
    holdsWaitingAnchor: () => false,
    updateLLMIndicator: () => {},
    extractMermaidAtCursor: () => 'flowchart TD\n  A --> B',
    checkDiagramModelInstalled: async () => Boolean(sandbox.diagramModelInstalled),
    insertTransientLlmAnchor: (ed, tb, start, end, anchorId) => {
      transientAnchors.push({ start, end, anchorId });
      ed.value = ed.value.slice(0, start) + anchorId + ed.value.slice(end);
      tb.content = ed.value;
      tb.isDirty = true;
    },
    insertCancellableLLMAnchor: (anchorOpts) => {
      insertedAnchors.push(anchorOpts);
      const ed = anchorOpts.targetEditor || editor;
      const prefix = anchorOpts.prefix || '';
      ed.value = ed.value.slice(0, anchorOpts.selectionStart) + prefix + anchorOpts.anchorId + ed.value.slice(anchorOpts.selectionEnd);
      anchorOpts.tab.content = ed.value;
      anchorOpts.tab.isDirty = true;
      pendingLLMRequests.set(anchorOpts.reqId, Object.assign({ tabId: anchorOpts.tab.id, anchorId: anchorOpts.anchorId }, anchorOpts.extraRequestInfo || {}));
    },
    registerPendingLLMRequest: (reqId, info) => {
      pendingLLMRequests.set(reqId, info);
    },
    resolveRoutedTextModelAsync: async ({ promptPayload, baseCfgOverride }) => {
      const cfg = Object.assign({}, config.text || {}, baseCfgOverride || {});
      return { prompt: promptPayload, cfg };
    },
    preparePromptWithPiiMaskAsync: async (promptText, cfg) => {
      piiCalls.push({ promptText, cfg: { ...cfg } });
      return { prompt: promptText, mappings: [], cancelled: false };
    },
    showPiiFailClosedNotice: (err) => ({ reason: String(err || 'pii fail') }),
    showMessage: (msg, duration, mOpts) => {
      shownMessages.push({ msg, duration, opts: mOpts });
    },
    aiChoiceNeeded: () => Boolean(opts.aiChoiceNeeded),
    openInlinePromptBar: (...args) => {
      openInlinePromptCalls.push(args);
    },
    openAiModelsSettings: (part) => {
      openSettingsCalls.push(part);
    },
    customConfirm: async (msg, cOpts) => {
      confirmCalls.push({ msg, opts: cOpts ? { ...cOpts } : cOpts });
      return opts.confirmResult !== undefined ? opts.confirmResult : false;
    },
    savePersistentConfig: async () => {
      saveConfigCalls++;
      return true;
    },
    renderCloudConsentRow: () => {
      renderConsentRowCalls++;
    },
    closeCliFilterBar: () => {
      closeCliCalls++;
      sandbox.cliFilterBar.classList.add('hidden');
    },
    updateCliFilterBarModeUI: () => { modeUiUpdates++; },
    updateCliFilterPreview: () => {},
    syncCliFilterPreviewExpanded: () => {},
    positionCliBar: () => {},
    setCliMode: (v) => { sandbox.isAiCliMode = !!v; },
    resetCliFilterUI: () => {
      sandbox.isAiCliGenerating = false;
      cliFilterInput.disabled = false;
    },
    isCloudEndpoint: (cfg) => {
      const base = String((cfg && cfg.baseUrl) || '').toLowerCase();
      return base.startsWith('https://');
    },
    window: {
      LlmError,
      InfographicPrompt: {
        buildInfographicImagePrompt: () => 'base infographic prompt',
      },
      SykiDiagram: {
        DEGRAM_MERMAID_SYSTEM_PROMPT: 'mermaid system',
        buildExecutionPlan: ({ targetText }) => ({
          prompt: `diagram:${targetText}`,
          cfg: { provider: 'syki-diagram', baseUrl: 'syki-diagram://local', model: 'syki-diagram' },
        }),
      },
      __aiCliGenCallbacks: aiCliGenCallbacks,
      __onLLMResult: (reqId, result, errStr, meta) => {
        onLlmResults.push({ reqId, result, errStr, meta });
      },
      backend: {
        queryLLMAsync: (reqId, prompt, cfgJson) => {
          queryLLMCalls.push({ reqId, prompt, cfg: JSON.parse(cfgJson) });
          return Promise.resolve();
        },
        generateCliCommandAsync: (reqID, prompt, cfgJson, metaJson) => {
          cliGenCalls.push({ reqID, prompt, cfg: JSON.parse(cfgJson), meta: JSON.parse(metaJson) });
          const cb = aiCliGenCallbacks.get(reqID);
          if (cb) cb('ls -la', '', { isSafe: true });
        },
      },
    },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    Promise,
    JSON,
    String,
    Boolean,
    Array,
    Math,
    Date,
    Object,
    Error,
    setTimeout,
  };
  sandbox.S = sandbox;

  vm.createContext(sandbox);
  vm.runInContext([
    IS_LLM_CONFIGURED_SLICE,
    FN_ASK_DESTINATION,
    FN_CLOUD_CONSENT_MAP,
    FN_CLOUD_CONSENT_GIVEN,
    FN_REMEMBER_CLOUD_CONSENT,
    FN_NEEDS_CLOUD_CONSENT,
    FN_OPEN_AI_SETUP,
    FN_SHOW_SETUP_TOAST,
    FN_PREFLIGHT,
    FN_DISPATCH,
    FN_TRIGGER_CORRECTION,
    FN_BORROWED_KEY,
    FN_GEN_CLI,
    FN_CONVERT_MERMAID,
    FN_GEN_IMG_PROMPT,
    FN_SUMMARIZE_TERMINAL,
  ].join('\n\n'), sandbox);

  return {
    sandbox,
    t,
    tab,
    editor,
    cliFilterInput,
    shownMessages,
    confirmCalls,
    piiCalls,
    queryLLMCalls,
    cliGenCalls,
    onLlmResults,
    openInlinePromptCalls,
    openSettingsCalls,
    insertedAnchors,
    transientAnchors,
    getCloseCliCalls: () => closeCliCalls,
    getSaveConfigCalls: () => saveConfigCalls,
    getRenderConsentRowCalls: () => renderConsentRowCalls,
    getModeUiUpdates: () => modeUiUpdates,
    getCliFocusCalls: () => cliFocusCalls,
  };
}

async function flushMicrotasks() {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

async function run() {
  // 1. Generalized isLlmConfigured validates text, cli, and local built-in providers
  {
    const h = createPreflightSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: '', model: '', apiKey: '' },
        cli: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
      },
    });
    assert.strictEqual(h.sandbox.isLlmConfigured(false), false, 'unset config.text is not configured');
    assert.strictEqual(h.sandbox.isLlmConfigured(false, h.sandbox.config.cli), true, 'dedicated local config.cli is configured');
    assert.strictEqual(h.sandbox.isLlmConfigured(false, { provider: 'syki-lite', baseUrl: 'syki-lite://local', model: 'syki-lite-v5' }), true, 'syki-lite is configured');
    assert.strictEqual(h.sandbox.isLlmConfigured(false, { provider: 'syki-diagram', baseUrl: 'syki-diagram://local', model: 'syki-diagram' }), true, 'syki-diagram is configured');
    assert.strictEqual(h.sandbox.isLlmConfigured(false, { provider: 'syki-diagram', baseUrl: '', model: 'syki-diagram' }), true, 'syki-diagram without baseUrl is configured');
    assert.strictEqual(h.sandbox.isLlmConfigured(false, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: '' }), false, 'cloud provider without apiKey is not configured');
    assert.strictEqual(h.sandbox.isLlmConfigured(false, { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-123456' }), true, 'cloud provider with apiKey is configured');
    console.log('PASS: isLlmConfigured validates text, cli, cloud, and local built-in providers');
  }

  // 2. Command Bar AI on fresh install: no localhost:11434 fallback, no loading state, actionable setup toast
  {
    assert.ok(!FN_GEN_CLI.includes('localhost:11434'), 'generateAiCliCommand must not hardcode localhost:11434');
    assert.ok(!FN_GEN_CLI.includes('qwen2.5:latest'), 'generateAiCliCommand must not hardcode qwen2.5:latest');

    // 2a. When aiChoiceNeeded() is true, clicking toast action opens Ask Bar setup chooser
    const hChoice = createPreflightSandbox({ aiChoiceNeeded: true });
    await hChoice.sandbox.generateAiCliCommand();
    assert.strictEqual(hChoice.cliGenCalls.length, 0, 'fresh install must not call generateCliCommandAsync');
    assert.strictEqual(hChoice.sandbox.isAiCliGenerating, false, 'loading flag must stay false on unconfigured install');
    assert.strictEqual(hChoice.getModeUiUpdates(), 0, 'loading UI must not be toggled on unconfigured install');
    assert.strictEqual(hChoice.cliFilterInput.disabled, false, 'CLI input must not be disabled');
    assert.strictEqual(hChoice.shownMessages.length, 1, 'actionable setup toast shown once');
    assert.strictEqual(hChoice.shownMessages[0].msg, I18N.en.askLlmNotConfigured);
    assert.strictEqual(hChoice.shownMessages[0].opts.important, true);
    assert.strictEqual(hChoice.shownMessages[0].opts.action.label, I18N.en.askSetupButton);
    hChoice.shownMessages[0].opts.action.onClick();
    assert.strictEqual(hChoice.getCloseCliCalls(), 1, 'clicking Set up closes idle Command Bar before opening Ask Bar chooser');
    assert.strictEqual(hChoice.openInlinePromptCalls.length, 1, 'clicking Set up opens Ask Bar chooser when aiChoiceNeeded() is true');
    assert.strictEqual(hChoice.openSettingsCalls.length, 0);

    // 2b. When aiChoiceNeeded() is false, clicking toast action opens AI Models Settings
    const hSettings = createPreflightSandbox({ aiChoiceNeeded: false });
    await hSettings.sandbox.generateAiCliCommand();
    assert.strictEqual(hSettings.shownMessages.length, 1);
    hSettings.shownMessages[0].opts.action.onClick();
    assert.strictEqual(hSettings.openSettingsCalls.length, 1, 'clicking Set up opens Settings > AI Models when aiChoiceNeeded() is false');
    assert.strictEqual(hSettings.openSettingsCalls[0], 'text');
    assert.strictEqual(hSettings.openInlinePromptCalls.length, 0);
    console.log('PASS: Command Bar AI on fresh install skips localhost fallback and offers one-click setup');
  }

  // 3. Dedicated config.cli works when config.text is unset
  {
    const h = createPreflightSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: '', model: '', apiKey: '' },
        cli: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
      },
    });
    await h.sandbox.generateAiCliCommand();
    assert.strictEqual(h.confirmCalls.length, 0, 'local config.cli must not prompt for cloud consent');
    assert.strictEqual(h.cliGenCalls.length, 1, 'dedicated local config.cli dispatches without setup blocker');
    assert.strictEqual(h.cliGenCalls[0].cfg.baseUrl, 'http://localhost:11434');
    console.log('PASS: dedicated config.cli succeeds when config.text is unset');
  }

  // 4. triggerAICorrection on fresh install leaves note untouched and offers one-click setup
  {
    const original = 'Teh quick brown fox';
    const h = createPreflightSandbox({
      editorValue: original,
      selectionStart: 0,
      selectionEnd: original.length,
      aiChoiceNeeded: true,
    });
    await h.sandbox.triggerAICorrection();
    await flushMicrotasks();

    assert.strictEqual(h.editor.value, original, 'editor content must remain untouched on unconfigured install');
    assert.strictEqual(h.tab.content, original, 'tab content must remain untouched');
    assert.strictEqual(h.tab.isDirty, false, 'tab dirty flag must remain false');
    assert.strictEqual(h.transientAnchors.length, 0, 'no loading anchor inserted');
    assert.strictEqual(h.queryLLMCalls.length, 0, 'no backend queryLLMAsync call made');
    assert.strictEqual(h.shownMessages.length, 1);
    assert.strictEqual(h.shownMessages[0].msg, I18N.en.askLlmNotConfigured);
    assert.strictEqual(h.shownMessages[0].opts.action.label, I18N.en.askSetupButton);
    console.log('PASS: triggerAICorrection on fresh install leaves note untouched and shows setup action');
  }

  // 5. All four non-bar AI actions prompt for cloud consent before mutating note or calling queryLLMAsync
  {
    const cloudConfig = () => ({
      general: { language: 'en', cloudConsent: {} },
      text: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-key-1234567890' },
      cli: { baseUrl: '', model: '', apiKey: '' },
    });

    const entryPoints = [
      {
        name: 'triggerAICorrection',
        invoke: (h) => h.sandbox.triggerAICorrection(),
      },
      {
        name: 'convertSelectionToMermaid (non-diagram fallback)',
        invoke: (h) => h.sandbox.convertSelectionToMermaid(),
      },
      {
        name: 'generateImagePromptFromMermaid',
        invoke: (h) => h.sandbox.generateImagePromptFromMermaid(),
      },
      {
        name: 'summarizeTerminalOutputToLeftNote',
        invoke: (h) => h.sandbox.summarizeTerminalOutputToLeftNote('PASS 12 tests'),
      },
    ];

    for (const ep of entryPoints) {
      // 5a. Cancel cloud consent -> no note mutation, no backend call, consent not saved
      const hCancel = createPreflightSandbox({ config: cloudConfig(), confirmResult: false });
      const before = hCancel.editor.value;
      await ep.invoke(hCancel);
      await flushMicrotasks();

      assert.strictEqual(hCancel.confirmCalls.length, 1, `${ep.name}: must prompt customConfirm once`);
      assert.strictEqual(hCancel.confirmCalls[0].msg, I18N.en.askConsentText.replace('{host}', 'api.openai.com'));
      assert.deepStrictEqual(hCancel.confirmCalls[0].opts, { okLabel: I18N.en.askConsentAllow, safeDefault: true });
      assert.strictEqual(hCancel.editor.value, before, `${ep.name}: canceling consent must leave editor text unchanged`);
      assert.strictEqual(hCancel.tab.isDirty, false, `${ep.name}: canceling consent must leave dirty state unchanged`);
      assert.strictEqual(hCancel.insertedAnchors.length + hCancel.transientAnchors.length, 0, `${ep.name}: canceling consent must not insert loading anchor`);
      assert.strictEqual(hCancel.queryLLMCalls.length, 0, `${ep.name}: canceling consent must not call queryLLMAsync`);
      assert.strictEqual(hCancel.getSaveConfigCalls(), 0, `${ep.name}: canceling consent must not persist config`);

      // 5b. Approve cloud consent -> persists host, dispatches once, and subsequent action skips repeat prompt
      const hApprove = createPreflightSandbox({ config: cloudConfig(), confirmResult: true });
      await ep.invoke(hApprove);
      await flushMicrotasks();

      assert.strictEqual(hApprove.confirmCalls.length, 1, `${ep.name}: prompts once before first send`);
      assert.strictEqual(hApprove.getSaveConfigCalls(), 1, `${ep.name}: persists cloud consent`);
      assert.strictEqual(hApprove.getRenderConsentRowCalls(), 1, `${ep.name}: refreshes consent settings row`);
      assert.ok(hApprove.sandbox.config.general.cloudConsent['api.openai.com'], `${ep.name}: remembers approved host`);
      assert.strictEqual(hApprove.queryLLMCalls.length, 1, `${ep.name}: dispatches queryLLMAsync after approval`);

      // Cross-entry-point check: Command Bar AI to same host skips repeat prompt
      await hApprove.sandbox.generateAiCliCommand();
      assert.strictEqual(hApprove.confirmCalls.length, 1, `${ep.name}: approved host shared with Command Bar AI without repeat prompt`);
      assert.strictEqual(hApprove.cliGenCalls.length, 1);
    }
    console.log('PASS: all four non-bar AI entry points gate on cloud consent before mutating note and share persisted consent');
  }

  // 6. convertSelectionToMermaid with syki-diagram installed skips text-model setup and cloud consent
  {
    const h = createPreflightSandbox({
      config: {
        general: { language: 'en', cloudConsent: {}, sykiDiagramEnabled: true },
        text: { baseUrl: '', model: '', apiKey: '' },
        cli: { baseUrl: '', model: '', apiKey: '' },
      },
      diagramModelInstalled: true,
    });
    await h.sandbox.convertSelectionToMermaid();
    await flushMicrotasks();

    assert.strictEqual(h.confirmCalls.length, 0, 'syki-diagram local model must never prompt cloud consent');
    assert.strictEqual(h.shownMessages.length, 0, 'syki-diagram local model must not require config.text');
    assert.strictEqual(h.queryLLMCalls.length, 1, 'syki-diagram dispatches locally');
    assert.strictEqual(h.queryLLMCalls[0].cfg.provider, 'syki-diagram');
    console.log('PASS: convertSelectionToMermaid preserves local syki-diagram without text-model setup or cloud consent');
  }

  // 7. dispatchProtectedQueryLLM fail-closed safety net blocks unconfigured and unconsented calls directly
  {
    // 7a. Unconfigured direct call
    const hUnconf = createPreflightSandbox();
    hUnconf.sandbox.pendingLLMRequests.set('direct-1', { tabId: 'tab-1' });
    hUnconf.sandbox.dispatchProtectedQueryLLM('direct-1', 'hello', { baseUrl: '', model: '', apiKey: '' });
    await flushMicrotasks();

    assert.strictEqual(hUnconf.piiCalls.length, 0, 'fail-closed dispatch must skip PII masking when unconfigured');
    assert.strictEqual(hUnconf.queryLLMCalls.length, 0, 'fail-closed dispatch must not call queryLLMAsync when unconfigured');
    assert.strictEqual(hUnconf.shownMessages.length, 1, 'fail-closed dispatch shows actionable setup toast');
    assert.strictEqual(hUnconf.onLlmResults.length, 1, 'fail-closed dispatch cleans up via __onLLMResult');
    assert.strictEqual(hUnconf.onLlmResults[0].meta.suppressToast, true, 'suppresses duplicate rollback toast');

    // 7b. Unconsented cloud direct call (declined)
    const hDecline = createPreflightSandbox({
      config: {
        general: { language: 'en', cloudConsent: {} },
        text: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-7-sonnet', apiKey: 'sk-ant-1234567890' },
        cli: { baseUrl: '', model: '', apiKey: '' },
      },
      confirmResult: false,
    });
    hDecline.sandbox.pendingLLMRequests.set('direct-2', { tabId: 'tab-1' });
    hDecline.sandbox.dispatchProtectedQueryLLM('direct-2', 'hello', hDecline.sandbox.config.text);
    await flushMicrotasks();

    assert.strictEqual(hDecline.confirmCalls.length, 1, 'fail-closed dispatch prompts cloud consent');
    assert.strictEqual(hDecline.piiCalls.length, 0, 'declining skips PII masking');
    assert.strictEqual(hDecline.queryLLMCalls.length, 0, 'declining skips queryLLMAsync');
    assert.strictEqual(hDecline.onLlmResults.length, 1);
    assert.strictEqual(hDecline.onLlmResults[0].meta.suppressToast, true);
    console.log('PASS: dispatchProtectedQueryLLM enforces fail-closed setup and cloud consent safety net');
  }

  console.log('\nALL ai_preflight_guard_test assertions PASSED.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
