// Regression tests for Ask Bar first-run Later fallback and atomic syki-lite commit in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractSlice } = require('../../tests/helpers/source_extract.js');
const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const LLM_SRC = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
const SETTINGS_SRC = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
const FirstRun = require('./first_run.js');
const LocalModelController = require('./local_model_controller.js');

const IS_LLM_CONFIGURED_SRC = extractSlice(
  LLM_SRC,
  'const LLM_KEY_HOSTS =',
  'function finishLlmTask('
);

const REFRESH_STATUS_AI_SRC = extractSlice(
  APP_SRC,
  'function refreshStatusAI() {',
  '// The last text prediction'
);

const SETUP_AND_CHOICE_HELPERS_SRC = extractSlice(
  LLM_SRC,
  'function setInlinePromptSetupState(needed) {',
  'function syncCloudQuickPickChips('
);

const SETUP_BUTTON_HANDLER_SRC = extractSlice(
  LLM_SRC,
  'if (S.btnInlinePromptSetup) {',
  'if (S.btnInlinePromptRetry)'
);

const CHOICE_HANDLERS_SRC = extractSlice(
  LLM_SRC,
  'function setInlineLiteInstallUi(opts) {',
  'const CLI_PRESET_SNIPPETS ='
);

const ON_LITE_INSTALL_SRC = extractSlice(
  SETTINGS_SRC,
  '  let liteController = null;',
  'function syncInlineDiagramToggleUi() {'
);

const { createMockClassList: makeClassList } = require('../../tests/helpers/mock_dom.js');

function createHarness(opts = {}) {
  const byId = new Map();
  let activeElement = null;

  function makeEl(id, hidden = false) {
    const attrs = {};
    const el = {
      id,
      disabled: false,
      textContent: '',
      title: '',
      value: 0,
      onclick: null,
      classList: makeClassList(hidden ? ['hidden'] : []),
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      removeAttribute(k) { delete attrs[k]; },
      focus() { activeElement = el; }
    };
    byId.set(id, el);
    return el;
  }

  const inlinePromptBar = makeEl('inline-prompt-bar', false);
  const inlinePromptInput = makeEl('inline-prompt-input', false);
  const inlinePromptSetup = makeEl('inline-prompt-setup', true);
  const btnInlinePromptSetup = makeEl('btn-inline-prompt-setup', false);
  const inlinePromptChoice = makeEl('inline-prompt-choice', false);
  const inlinePromptChoiceActions = makeEl('inline-prompt-choice-actions', false);
  const inlinePromptLiteProgress = makeEl('inline-prompt-lite-progress', true);
  const inlinePromptLiteStatus = makeEl('inline-prompt-lite-status', false);
  const inlinePromptLiteBar = makeEl('inline-prompt-lite-bar', true);
  const btnAiChoiceLite = makeEl('btn-ai-choice-lite', false);
  const btnAiChoiceLocal = makeEl('btn-ai-choice-local', false);
  const btnAiChoiceCloud = makeEl('btn-ai-choice-cloud', false);
  const btnAiChoiceLater = makeEl('btn-ai-choice-later', false);
  const btnAiChoiceLiteCancel = makeEl('btn-ai-choice-lite-cancel', true);
  const btnInlinePromptSend = makeEl('btn-inline-prompt-send', false);
  btnInlinePromptSend.disabled = true;
  const statAi = makeEl('stat-ai', false);
  const liteLocalStatus = makeEl('lite-local-status', false);
  const diagramLocalStatus = makeEl('diagram-local-status', false);

  const config = opts.config || {
    general: {},
    text: { baseUrl: '', model: '', apiKey: '' }
  };

  let saveCount = 0;
  let savedSnapshots = [];
  let refreshStatusCount = 0;
  let destinationUpdates = [];
  const openSettingsCalls = [];
  const messages = [];
  const installCalls = [];
  let cancelCalls = 0;

  const backend = {
    installLiteAsync: opts.installLiteAsync !== undefined
      ? opts.installLiteAsync
      : async (reqId, model, token) => {
          installCalls.push({ reqId, model, token });
        },
    cancelLiteInstall: async () => { cancelCalls++; }
  };

  const sandbox = {
    config,
    Date,
    Math,
    String,
    Boolean,
    document: {
      getElementById: (id) => byId.get(id) || null,
      get activeElement() { return activeElement; }
    },
    window: {
      FirstRun,
      LocalModelController,
      backend,
      StatusAI: null
    },
    TEXT_PROVIDER_PRESETS: {
      'syki-lite': {
        baseUrl: 'syki-lite://local',
        defaultModel: 'syki-lite-v5'
      }
    },
    inlinePromptBar,
    inlinePromptInput,
    inlinePromptSetup,
    btnInlinePromptSetup,
    inlinePromptChoice,
    inlinePromptChoiceActions,
    inlinePromptLiteProgress,
    inlinePromptLiteStatus,
    inlinePromptLiteBar,
    btnAiChoiceLite,
    btnAiChoiceLocal,
    btnAiChoiceCloud,
    btnAiChoiceLater,
    btnAiChoiceLiteCancel,
    btnInlinePromptSend,
    liteDownloading: false,
    liteDownloadPct: 0,
    liteInstallReqId: '',
    liteInstallFromAskBar: false,
    diagramDownloading: false,
    diagramDownloadPct: 0,
    diagramInstallReqId: '',
    diagramInstallFromAskBar: false,
    diagramModelInstalled: null,
    currentInlinePromptContext: null,
    setInlineDiagramInstallUi: () => {},
    syncInlinePromptDiagramState: () => {},
    syncDiagramEnabledToggleUi: () => {},
    syncDiagramDescribedBy: () => {},
    isAskBarOpen: () => !inlinePromptBar.classList.contains('hidden'),
    isCloudEndpoint: (cfg) => {
      const u = String((cfg && cfg.baseUrl) || '').toLowerCase();
      return u.startsWith('https://');
    },
    t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
    showMessage: (msg, ms) => messages.push({ msg, ms }),
    savePersistentConfig: () => {
      saveCount++;
      savedSnapshots.push(JSON.parse(JSON.stringify(config)));
    },
    updateAskDestination: (show) => destinationUpdates.push(show),
    invalidateLocalAiCapabilitiesCache: () => {},
    clearLocalModelFeedback: () => {},
    renderLocalModelFeedbackError: (_id, err) => ({ message: String(err && err.message ? err.message : err) }),
    formatStructuredBackendError: (err) => ({ message: String(err && err.message ? err.message : err) }),
    refreshLiteLocalUi: () => {},
    refreshDiagramLocalUi: () => {},
    openAiModelsSettings: (part) => { openSettingsCalls.push(part); },
    startLiteInstallFromSettings: () => {},
    startDiagramInstallFromSettings: () => {},
    localModelDeps: () => ({
      getDocument: () => sandbox.document,
      getBackend: () => sandbox.window.backend,
      getModelLifecycle: () => null,
      t: sandbox.t,
      formatError: sandbox.formatStructuredBackendError,
      renderFeedbackError: sandbox.renderLocalModelFeedbackError,
      clearFeedback: sandbox.clearLocalModelFeedback,
      invalidateCapabilities: sandbox.invalidateLocalAiCapabilitiesCache,
      showMessage: sandbox.showMessage,
    })
  };

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(IS_LLM_CONFIGURED_SRC, sandbox);
  vm.runInContext(REFRESH_STATUS_AI_SRC, sandbox);
  const origRefreshStatusAI = sandbox.refreshStatusAI;
  sandbox.refreshStatusAI = function () {
    refreshStatusCount++;
    return origRefreshStatusAI();
  };
  vm.runInContext(SETUP_AND_CHOICE_HELPERS_SRC, sandbox);
  vm.runInContext(SETUP_BUTTON_HANDLER_SRC, sandbox);
  vm.runInContext(CHOICE_HANDLERS_SRC, sandbox);
  vm.runInContext(ON_LITE_INSTALL_SRC, sandbox);

  return {
    sandbox,
    config,
    els: {
      inlinePromptBar,
      inlinePromptInput,
      inlinePromptSetup,
      btnInlinePromptSetup,
      inlinePromptChoice,
      inlinePromptChoiceActions,
      inlinePromptLiteProgress,
      inlinePromptLiteStatus,
      inlinePromptLiteBar,
      btnAiChoiceLite,
      btnAiChoiceLater,
      btnAiChoiceLiteCancel,
      btnInlinePromptSend,
      statAi,
      liteLocalStatus,
      diagramLocalStatus
    },
    get activeElement() { return activeElement; },
    get saveCount() { return saveCount; },
    get savedSnapshots() { return savedSnapshots; },
    get refreshStatusCount() { return refreshStatusCount; },
    get destinationUpdates() { return destinationUpdates; },
    get openSettingsCalls() { return openSettingsCalls; },
    get installCalls() { return installCalls; },
    get cancelCalls() { return cancelCalls; },
    get messages() { return messages; }
  };
}

(async () => {
  // 1. Clicking Later hides #inline-prompt-choice, reveals #inline-prompt-setup, disables Run, and focuses #btn-inline-prompt-setup
  {
    const h = createHarness();
    h.els.btnAiChoiceLater.onclick();

    assert.equal(h.els.inlinePromptChoice.classList.contains('hidden'), true, 'choice banner hidden after Later');
    assert.equal(h.els.inlinePromptSetup.classList.contains('hidden'), false, 'setup banner shown after Later');
    assert.equal(h.els.btnInlinePromptSend.disabled, true, 'Run remains disabled after Later');
    assert.equal(h.activeElement, h.els.btnInlinePromptSetup, 'Set up button receives focus after Later');
    assert.equal(h.saveCount, 0, 'Later does not persist config');
    assert.equal(h.config.general.aiChoiceMade, undefined, 'Later does not set aiChoiceMade');
    console.log('PASS: Later reveals setup banner and focuses Set up button');
  }

  // 2. Starting syki-lite install does NOT persist config.text or aiChoiceMade; cancel leaves them unset and restores choice actions
  {
    const h = createHarness();
    h.sandbox.refreshStatusAI();
    assert.equal(h.els.statAi.textContent, 'statAiNotSet');

    await h.els.btnAiChoiceLite.onclick();
    assert.equal(h.installCalls.length, 1, 'installLiteAsync was called');
    assert.equal(h.saveCount, 0, 'config is NOT saved when starting installLiteAsync');
    assert.equal(h.config.text.baseUrl, '', 'config.text.baseUrl remains empty during download');
    assert.equal(h.config.text.model, '', 'config.text.model remains empty during download');
    assert.equal(h.config.general.aiChoiceMade, undefined, 'aiChoiceMade remains unset during download');
    assert.equal(h.els.btnInlinePromptSend.disabled, true, 'Run disabled during download');
    assert.equal(h.els.inlinePromptChoiceActions.classList.contains('hidden'), true, 'choice actions hidden while downloading');
    assert.equal(h.els.inlinePromptLiteProgress.classList.contains('hidden'), false, 'progress shown while downloading');

    // Progress event
    const reqId = h.installCalls[0].reqId;
    h.sandbox.window.__onLiteInstall(reqId, 'model', 'progress', 50 * 1024 * 1024, 100 * 1024 * 1024, 'syki-lite-v5');
    assert.equal(h.saveCount, 0, 'config still not saved during progress');

    // Cancel event
    const statusCallsBefore = h.refreshStatusCount;
    h.sandbox.window.__onLiteInstall(reqId, 'model', 'canceled', 0, 0, '');
    assert.equal(h.saveCount, 0, 'config still not saved on cancel');
    assert.equal(h.config.text.baseUrl, '', 'config.text.baseUrl empty after cancel');
    assert.equal(h.config.text.model, '', 'config.text.model empty after cancel');
    assert.equal(Boolean(h.config.general.aiChoiceMade), false, 'aiChoiceMade false after cancel');
    assert.equal(h.els.btnInlinePromptSend.disabled, true, 'Run stays disabled after cancel');
    assert.equal(h.els.statAi.textContent, 'statAiNotSet', 'status bar stays on AI: not set up');
    assert.ok(h.refreshStatusCount > statusCallsBefore, 'refreshStatusAI called on cancel');
    assert.equal(h.els.inlinePromptChoice.classList.contains('hidden'), false, 'choice banner stays visible');
    assert.equal(h.els.inlinePromptChoiceActions.classList.contains('hidden'), false, 'choice actions restored on cancel');
    assert.equal(h.els.inlinePromptLiteProgress.classList.contains('hidden'), false, 'status message visible on cancel');
    assert.equal(h.els.inlinePromptLiteStatus.textContent, 'aiChoiceLiteCanceled');
    assert.equal(FirstRun.shouldOfferAiChoice(h.config.general, h.config.text), true, 'reopening Ask Bar still offers first-run choice');
    console.log('PASS: Canceled syki-lite install leaves config unset and restores choice actions');
  }

  // 3. Failed syki-lite install (via __onLiteInstall error and via rejected installLiteAsync) leaves config unset and restores choice actions
  {
    const h = createHarness();
    await h.els.btnAiChoiceLite.onclick();
    const reqId = h.installCalls[0].reqId;
    const statusCallsBefore = h.refreshStatusCount;

    h.sandbox.window.__onLiteInstall(reqId, 'model', 'error', 0, 0, 'network timeout');
    assert.equal(h.saveCount, 0, 'config not saved on error');
    assert.equal(h.config.text.baseUrl, '', 'config.text.baseUrl empty on error');
    assert.equal(Boolean(h.config.general.aiChoiceMade), false, 'aiChoiceMade false on error');
    assert.equal(h.els.btnInlinePromptSend.disabled, true, 'Run stays disabled on error');
    assert.equal(h.els.statAi.textContent, 'statAiNotSet', 'status bar stays on AI: not set up');
    assert.ok(h.refreshStatusCount > statusCallsBefore, 'refreshStatusAI called on error');
    assert.equal(h.els.inlinePromptChoiceActions.classList.contains('hidden'), false, 'choice actions restored on error');
    assert.ok(h.els.inlinePromptLiteStatus.textContent.includes('network timeout'), 'error message shown');
    assert.equal(FirstRun.shouldOfferAiChoice(h.config.general, h.config.text), true, 'first-run choice still offered on reopen');
    console.log('PASS: Failed syki-lite install (__onLiteInstall error) leaves config unset and restores choice actions');
  }

  {
    const h = createHarness({
      installLiteAsync: async () => { throw new Error('spawn failed'); }
    });
    const statusCallsBefore = h.refreshStatusCount;
    await h.els.btnAiChoiceLite.onclick();
    assert.equal(h.saveCount, 0, 'config not saved when installLiteAsync throws');
    assert.equal(h.config.text.baseUrl, '', 'config.text.baseUrl empty when installLiteAsync throws');
    assert.equal(Boolean(h.config.general.aiChoiceMade), false, 'aiChoiceMade false when installLiteAsync throws');
    assert.equal(h.els.btnInlinePromptSend.disabled, true, 'Run stays disabled when installLiteAsync throws');
    assert.equal(h.els.statAi.textContent, 'statAiNotSet', 'status bar stays on AI: not set up');
    assert.ok(h.refreshStatusCount > statusCallsBefore, 'refreshStatusAI called when installLiteAsync throws');
    assert.equal(h.els.inlinePromptChoiceActions.classList.contains('hidden'), false, 'choice actions restored when installLiteAsync throws');
    assert.ok(h.els.inlinePromptLiteStatus.textContent.includes('spawn failed'), 'error message shown');
    console.log('PASS: Rejected installLiteAsync leaves config unset and restores choice actions');
  }

  // 4. Completed syki-lite install atomically commits config.text, aiChoiceMade, enables Run, updates status bar to local, and focuses input
  {
    const h = createHarness();
    await h.els.btnAiChoiceLite.onclick();
    const reqId = h.installCalls[0].reqId;

    h.sandbox.window.__onLiteInstall(reqId, 'done', 'completed', 100, 100, 'syki-lite-v5');
    assert.equal(h.saveCount, 1, 'savePersistentConfig called once on completion');
    assert.equal(h.config.text.baseUrl, 'syki-lite://local');
    assert.equal(h.config.text.model, 'syki-lite-v5');
    assert.equal(h.config.text.apiKey, '');
    assert.equal(h.config.general.aiChoiceMade, true);
    assert.equal(h.els.btnInlinePromptSend.disabled, false, 'Run enabled after completion');
    assert.equal(h.els.inlinePromptChoice.classList.contains('hidden'), true, 'choice banner hidden after completion');
    assert.equal(h.els.inlinePromptSetup.classList.contains('hidden'), true, 'setup banner hidden after completion');
    assert.equal(h.els.statAi.textContent, 'statAiLocal', 'status bar updated to AI: local');
    assert.equal(h.activeElement, h.els.inlinePromptInput, 'Ask Bar input focused after completion');
    console.log('PASS: Completed syki-lite install commits config and enables Ask Bar');
  }

  // 5. Settings downloads (syki-lite from Settings and syki-diagram) preserve existing config.text
  {
    const h = createHarness({
      config: {
        general: { aiChoiceMade: true },
        text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' }
      }
    });
    h.sandbox.liteDownloading = true;
    h.sandbox.liteInstallReqId = 'lite_settings_1';
    h.sandbox.liteInstallFromAskBar = false;
    h.sandbox.window.__onLiteInstall('lite_settings_1', 'done', 'completed', 100, 100, 'syki-lite-v5');
    assert.equal(h.saveCount, 0, 'Settings syki-lite install does not overwrite existing config.text');
    assert.equal(h.config.text.baseUrl, 'http://localhost:11434');
    assert.equal(h.config.text.model, 'qwen2.5:latest');

    h.sandbox.liteDownloading = true;
    h.sandbox.liteInstallReqId = 'diagram_settings_1';
    h.sandbox.liteInstallFromAskBar = false;
    h.sandbox.window.__onLiteInstall('diagram_settings_1', 'done', 'completed', 100, 100, 'syki-diagram');
    assert.equal(h.saveCount, 0, 'Settings syki-diagram install does not overwrite existing config.text');
    assert.equal(h.config.text.baseUrl, 'http://localhost:11434');
    console.log('PASS: Settings syki-lite and syki-diagram flows preserved');
  }

  // 6. Source contract check for executeInlinePromptQuery revealing #inline-prompt-setup before focusing #btn-inline-prompt-setup
  {
    const execGuard = extractSlice(
      LLM_SRC,
      'if (!ctx.onSubmit && !forceSykiDiagram && !isLlmConfigured(false)) {',
      'if (!ctx.onSubmit && !refreshAskContext(ctx, curTab)) {'
    );
    const setupIdx = execGuard.indexOf('setInlinePromptSetupState(true)');
    const focusIdx = execGuard.indexOf('btnInlinePromptSetup.focus()');
    assert.ok(setupIdx !== -1, 'executeInlinePromptQuery calls setInlinePromptSetupState(true)');
    assert.ok(focusIdx !== -1, 'executeInlinePromptQuery calls btnInlinePromptSetup.focus()');
    assert.ok(setupIdx < focusIdx, 'setInlinePromptSetupState(true) runs before btnInlinePromptSetup.focus()');
    console.log('PASS: executeInlinePromptQuery reveals setup banner before focusing Set up button');
  }

  // 7. Clicking Later then Set up restores #inline-prompt-choice inline and focuses #btn-ai-choice-lite
  {
    const h = createHarness();
    h.els.btnAiChoiceLater.onclick();
    assert.equal(h.els.inlinePromptChoice.classList.contains('hidden'), true);
    assert.equal(h.els.inlinePromptSetup.classList.contains('hidden'), false);

    h.els.btnInlinePromptSetup.onclick();
    assert.equal(h.openSettingsCalls.length, 0, 'Set up does not jump to Settings when model is unset');
    assert.equal(h.els.inlinePromptSetup.classList.contains('hidden'), true, 'setup banner hidden after Set up');
    assert.equal(h.els.inlinePromptChoice.classList.contains('hidden'), false, '3-choice picker restored after Set up');
    assert.equal(h.els.btnInlinePromptSend.disabled, true, 'Run stays disabled while picking model');
    assert.equal(h.activeElement, h.els.btnAiChoiceLite, 'focus moves to #btn-ai-choice-lite');
    console.log('PASS: Later -> Set up restores 3-choice Ask Bar picker and focuses #btn-ai-choice-lite');
  }

  // 8. Partially configured cloud model without API key still routes Set up to Settings > AI Models
  {
    const h = createHarness({
      config: {
        general: {},
        text: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-flash-lite-latest', apiKey: '' }
      }
    });
    h.els.btnInlinePromptSetup.onclick();
    assert.deepEqual(h.openSettingsCalls, ['text'], 'partially configured cloud model opens Settings > AI Models');
    console.log('PASS: Partially configured cloud model still routes Set up to Settings');
  }

  // 9. Active download updates #stat-ai with live percentage even when Ask Bar is closed, disables install CTA, and clears on cancel/complete
  {
    const h = createHarness();
    await h.els.btnAiChoiceLite.onclick();
    const reqId = h.installCalls[0].reqId;
    assert.equal(h.els.btnAiChoiceLite.disabled, true, '#btn-ai-choice-lite disabled during download');
    assert.equal(h.els.statAi.textContent, 'statAiInstalling:{"pct":0}', '#stat-ai shows 0% immediately on download start');
    assert.equal(h.els.statAi.classList.contains('status-ai-downloading'), true);
    assert.equal(h.els.statAi.classList.contains('status-ai-unset'), false);

    // Simulate closing Ask Bar via Esc
    h.els.inlinePromptBar.classList.add('hidden');
    h.sandbox.window.__onLiteInstall(reqId, 'model', 'progress', 42 * 1024 * 1024, 100 * 1024 * 1024, 'syki-lite-v5');
    assert.equal(h.els.statAi.textContent, 'statAiInstalling:{"pct":42}', '#stat-ai tracks 42% while Ask Bar is closed');
    assert.equal(h.els.statAi.classList.contains('status-ai-downloading'), true);

    // Cancel restores unset state and re-enables CTA
    h.sandbox.window.__onLiteInstall(reqId, 'model', 'canceled', 0, 0, '');
    assert.equal(h.els.btnAiChoiceLite.disabled, false, '#btn-ai-choice-lite re-enabled after cancel');
    assert.equal(h.els.statAi.classList.contains('status-ai-downloading'), false);
    assert.equal(h.els.statAi.classList.contains('status-ai-unset'), true);
    assert.equal(h.els.statAi.textContent, 'statAiNotSet');

    // Diagram download progress also updates #stat-ai and clears on completion
    h.sandbox.diagramDownloading = true;
    h.sandbox.diagramInstallReqId = 'diagram_test_1';
    h.sandbox.window.__onLiteInstall('diagram_test_1', 'model', 'progress', 65, 100, 'syki-diagram');
    assert.equal(h.els.statAi.textContent, 'statAiInstalling:{"pct":65}', '#stat-ai tracks diagram download progress');
    h.sandbox.window.__onLiteInstall('diagram_test_1', 'done', 'completed', 100, 100, 'syki-diagram');
    assert.equal(h.els.statAi.classList.contains('status-ai-downloading'), false);
    assert.equal(h.els.statAi.textContent, 'statAiNotSet');
    console.log('PASS: Active lite and diagram downloads update #stat-ai live and clear on terminal states');
  }

  // 10. Download size disclosure contract (~2.5 GB / 約2.5 GB) in inline-prompt-bar.html, settings-modal.html, and i18n.js
  {
    const inlinePromptHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'inline-prompt-bar.html'), 'utf8');
    const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
    const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    assert.match(inlinePromptHtml, /id="btn-ai-choice-lite"[^>]*>Install syki-lite \(~2\.5 GB\)<\/button>/);
    assert.match(settingsHtml, /id="btn-lite-install"[^>]*>モデルをダウンロード \(約2\.5 GB\)<\/button>/);
    assert.match(i18nSrc, /aiChoiceLite:\s*"Install syki-lite \(~2\.5 GB\)"/);
    assert.match(i18nSrc, /aiChoiceLite:\s*"syki-lite を導入（約2\.5 GB）"/);
    assert.match(i18nSrc, /liteInstallBtn:\s*"Download model \(~2\.5 GB\)"/);
    assert.match(i18nSrc, /liteInstallBtn:\s*"モデルをダウンロード \(約2\.5 GB\)"/);
    console.log('PASS: Download size (~2.5 GB / 約2.5 GB) disclosed consistently across Ask Bar, Settings, and i18n');
  }

  console.log('All ask_first_run_recovery tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
