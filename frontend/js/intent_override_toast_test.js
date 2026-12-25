// Regression tests for interactive intent override toasts, rollback, correction learning loop,
// staged CLI/Agent execution, plain-language EN/JA copy, and localized diagram instructions.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator, createMemoryStorage: makeMemoryStorage } = require('../../tests/helpers/vm_harness.js');

const appSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
const I18N = loadI18n(__dirname);
const IntentRouter = require('./intent_router.js');

const presetsMatch = appSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[[\s\S]*?\];/);
assert.ok(presetsMatch, 'INLINE_REWRITE_PRESETS must exist in app.js');

const isJaFnSrc = extractFunctionSource(appSrc, /function\s+isJapanesePromptContext\s*\(/);
const resolvePresetFnSrc = extractFunctionSource(appSrc, /function\s+resolveInlineRewritePresetInstruction\s*\(/);
const insertTransientFnSrc = extractFunctionSource(appSrc, /function\s+insertTransientLlmAnchor\s*\(/);
const execFnSrc = extractFunctionSource(appSrc, /async\s+function\s+executeInlinePromptQuery\s*\(/);

function makeHarness({
  lang = 'en',
  targetText = 'The launch timeline depends on API stability.',
  inputValue = '',
  semanticEnabled = true,
  hasActiveAgentSession = true,
  agentAlreadyOpen = false,
  routeResponse = null,
  onInfographic = null,
  storage = makeMemoryStorage(),
} = {}) {
  const shownMessages = [];
  const queryLLMCalls = [];
  const startLlmCalls = [];
  const searchOpenCalls = [];
  const agentSendCalls = [];
  const agentOpenOpts = [];
  const copiedTexts = [];
  const cancelledRewriteIds = [];
  const cancelledTaskIds = [];
  const cancelledImageIds = [];
  const pendingRequests = new Map();
  let searchCloseCalls = 0;
  let agentOpenCalls = 0;
  let agentClearPendingCalls = 0;
  let secondaryCloseCalls = 0;
  let cliOpenCalls = 0;
  let cliCloseCalls = 0;
  let cliGenerateCalls = 0;
  let infographicCalls = 0;
  let routerCalls = 0;
  let reqSeq = 0;

  const editor = {
    value: targetText,
    selectionStart: 0,
    selectionEnd: targetText.length,
    setSelectionRange(s, e) {
      this.selectionStart = s;
      this.selectionEnd = e;
    }
  };

  const inlinePromptInput = {
    value: inputValue,
    focus() {}
  };

  const cliFilterInput = {
    value: '',
    focused: false,
    focus() { this.focused = true; }
  };

  const curTab = {
    id: 1,
    title: 'notes.md',
    path: '/tmp/notes.md',
    content: targetText,
    isDirty: false,
    isAutoTitle: false,
    encoding: 'UTF-8'
  };

  const searchWb = {
    openForRpc(opts) { searchOpenCalls.push(opts); },
    close() { searchCloseCalls++; }
  };

  const agentCtrl = {
    getActiveSession() {
      return hasActiveAgentSession ? { id: 'sess_1', running: true } : null;
    },
    sendTextToActive(text) {
      agentSendCalls.push(text);
      return hasActiveAgentSession;
    },
    clearPendingPrompt() {
      agentClearPendingCalls++;
    }
  };

  const wrappedRouter = {
    routeIntent: async (opts) => {
      routerCalls++;
      if (typeof routeResponse === 'function') {
        return routeResponse(opts);
      }
      return IntentRouter.routeIntent(Object.assign({}, opts, { storage }));
    },
    recordCorrection: (historyId, correctedTo, opts) => {
      return IntentRouter.recordCorrection(historyId, correctedTo, Object.assign({}, opts, { storage }));
    }
  };

  const ctx = {
    config: {
      general: { language: lang, aiChoiceMade: true, sykiDiagramEnabled: false },
      action: { enabled: true, intentRouter: true },
      semantic: { enabled: semanticEnabled },
      text: { provider: 'openai', model: 'gpt-4o-mini' }
    },
    currentInlinePromptContext: {
      tabId: 1,
      mode: 'ask',
      target: {
        kind: targetText ? 'selection' : 'none',
        text: targetText,
        start: 0,
        end: targetText.length
      },
      insertPos: targetText.length
    },
    inlinePromptInput,
    inlinePromptBar: { classList: createMockClassList() },
    cliFilterInput,
    cliBarFade: { markTyped() {} },
    isSplitMode: agentAlreadyOpen,
    secondaryViewMode: agentAlreadyOpen ? 'agent' : 'closed',
    btnAgentSide: null,
    lastInlineBarVoiceAt: 0,
    diagramDownloading: false,
    liteDownloading: false,
    activeTabId: 1,
    isPreviewMode: false,
    secondaryTabId: null,
    editorSecondary: null,
    window: {
      backend: {
        getScrapDir: async () => '',
        queryLLMAsync: (reqId, prompt, cfgJson) => {
          queryLLMCalls.push({ reqId, prompt, cfgJson });
        }
      },
      IntentRouter: wrappedRouter,
      SykiDiagram: null,
      SecretStrip: null,
      NoteTitle: null
    },
    t: createTranslator(I18N, lang),
    ensureFeature: async () => {},
    getTab: (id) => (id === 1 ? curTab : null),
    closeInlinePromptBar: () => { ctx.currentInlinePromptContext = null; },
    showMessage: (msg, duration, opts) => { shownMessages.push({ msg, duration, opts }); },
    isLlmConfigured: () => true,
    refreshAskContext: () => true,
    markAiChoiceMade: () => {},
    needsCloudConsent: () => false,
    editorForTab: () => editor,
    ensureSearchWorkbench: () => searchWb,
    openAgentPane: async (opts) => {
      agentOpenCalls++;
      agentOpenOpts.push(opts || null);
      ctx.isSplitMode = true;
      ctx.secondaryViewMode = 'agent';
    },
    copyTextToClipboard: async (text) => {
      copiedTexts.push(text);
      return true;
    },
    closeSecondaryPane: () => {
      secondaryCloseCalls++;
      ctx.isSplitMode = false;
      ctx.secondaryViewMode = 'closed';
    },
    ensureAgentController: () => agentCtrl,
    openCommandBar: () => { cliOpenCalls++; },
    closeCliFilterBar: () => { cliCloseCalls++; },
    generateAiCliCommand: () => { cliGenerateCalls++; },
    generateImageFromMermaid: async () => {
      infographicCalls++;
      if (typeof onInfographic === 'function') {
        return onInfographic({ showMessage: ctx.showMessage, t: ctx.t });
      }
      return 'img_1';
    },
    cancelImageRead: (reqId, opts) => {
      cancelledImageIds.push({ reqId, opts });
      return true;
    },
    cancelRewriteRequest: (reqId, opts) => {
      cancelledRewriteIds.push({ reqId, opts });
      const info = pendingRequests.get(reqId);
      if (!info) return false;
      pendingRequests.delete(reqId);
      editor.value = editor.value.replace(info.anchorId, info.originalText);
      curTab.content = editor.value;
      curTab.isDirty = info.baseline ? info.baseline.dirty : false;
      return true;
    },
    cancelLlmTask: (reqId, opts) => {
      cancelledTaskIds.push({ reqId, opts });
      const info = pendingRequests.get(reqId);
      if (!info) return false;
      pendingRequests.delete(reqId);
      editor.value = editor.value.replace(info.anchorId, '');
      curTab.content = editor.value;
      return true;
    },
    applyAnchorReplacement: (tabId, anchor, replacement) => {
      if (tabId !== 1) return false;
      editor.value = editor.value.replace(anchor, replacement);
      curTab.content = editor.value;
      return true;
    },
    resolveRoutedTextModelAsync: async ({ promptPayload }) => ({
      prompt: promptPayload,
      cfg: { provider: 'openai', model: 'gpt-4o-mini' },
      by: 'default'
    }),
    resolveSlotForCfg: () => 'text',
    applyNerveRoutingToPrompt: async ({ promptPayload }) => ({
      promptPayload,
      injectedNerves: [],
      nerveVersion: null,
      slot: 'text'
    }),
    preparePromptWithPiiMaskAsync: async (prompt) => ({
      cancelled: false,
      prompt,
      mappings: [],
      piiSummary: null
    }),
    genReqId: (prefix) => `${prefix}${++reqSeq}`,
    uniqueAnchorLabel: (_tabId, label) => label,
    trimmedSpan: (_val, start, end) => ({ start, end }),
    holdsWaitingAnchor: () => false,
    insertTextWithUndo: (text, ed) => {
      const s = ed.selectionStart;
      const e = ed.selectionEnd;
      ed.value = ed.value.slice(0, s) + text + ed.value.slice(e);
      ed.selectionStart = s + text.length;
      ed.selectionEnd = s + text.length;
    },
    renderTabs: () => {},
    updateSecondaryLineNumbers: () => {},
    updateLineNumbers: () => {},
    updateStatusBar: () => {},
    registerPendingLLMRequest: (reqId, info) => { pendingRequests.set(reqId, info); },
    updateLLMIndicator: () => {},
    queryDecisionModel: async () => ({ choiceId: 'ask_ai', by: 'decision', ok: true }),
    startLlmTask: async (opts) => {
      const reqId = `llm_${++reqSeq}`;
      startLlmCalls.push(Object.assign({ reqId }, opts));
      pendingRequests.set(reqId, { tabId: opts.tabId, anchorId: opts.anchorText, isTask: true });
      return reqId;
    },
    console
  };

  ctx.S = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    `${presetsMatch[0]}\n${isJaFnSrc}\n${resolvePresetFnSrc}\n${insertTransientFnSrc}\n${execFnSrc}\nthis.executeInlinePromptQuery = executeInlinePromptQuery;`,
    ctx
  );

  return {
    run: () => ctx.executeInlinePromptQuery(),
    reopenAsk: (nextInput) => {
      ctx.currentInlinePromptContext = {
        tabId: 1,
        mode: 'ask',
        target: {
          kind: targetText ? 'selection' : 'none',
          text: targetText,
          start: 0,
          end: targetText.length
        },
        insertPos: targetText.length
      };
      inlinePromptInput.value = nextInput;
    },
    getState: () => ({
      shownMessages,
      queryLLMCalls,
      startLlmCalls,
      searchOpenCalls,
      searchCloseCalls,
      agentOpenCalls,
      agentOpenOpts,
      agentClearPendingCalls,
      agentSendCalls,
      copiedTexts,
      secondaryCloseCalls,
      cliOpenCalls,
      cliCloseCalls,
      cliGenerateCalls,
      infographicCalls,
      cancelledRewriteIds,
      cancelledTaskIds,
      cancelledImageIds,
      routerCalls,
      editorValue: editor.value,
      selectionStart: editor.selectionStart,
      selectionEnd: editor.selectionEnd,
      cliValue: cliFilterInput.value,
      cliFocused: cliFilterInput.focused,
      isDirty: curTab.isDirty,
      history: IntentRouter.loadHistory(storage)
    })
  };
}

function findAction(toast, label) {
  const opts = toast && toast.opts;
  if (!opts) return null;
  if (opts.action && opts.action.label === label) return opts.action;
  if (Array.isArray(opts.actions)) {
    return opts.actions.find((a) => a && a.label === label) || null;
  }
  return null;
}

test('i18n routing toast strings have zero Intent -> / 意図判定 -> jargon in EN and JA', () => {
  const keys = [
    'intentRoutedSearchSemantic',
    'intentRoutedSearchGrep',
    'intentRoutedDiagram',
    'intentRoutedEditNote',
    'intentRoutedSendAgent',
    'intentRoutedSendAgentNoSession',
    'intentRoutedRunCli',
    'intentRoutedInfographic',
    'intentOverrideAskAi',
    'intentSendToAgentConfirm',
    'intentCopyPrompt',
    'intentAgentReadyToSend',
    'agentLauncherPendingTitle',
    'agentLauncherPendingDismiss'
  ];
  for (const lang of ['en', 'ja']) {
    const tr = createTranslator(I18N, lang);
    for (const k of keys) {
      const val = tr(k);
      assert.notEqual(val, k, `${lang}.${k} must exist`);
      assert.equal(typeof val, 'string', `${lang}.${k} must exist`);
      assert.ok(val.trim().length > 0, `${lang}.${k} must be non-empty`);
      assert.doesNotMatch(val, /Intent\s*->/i, `${lang}.${k} must not contain Intent -> jargon`);
      assert.doesNotMatch(val, /意図判定\s*->/, `${lang}.${k} must not contain 意図判定 -> jargon`);
    }
  }
});

test('edit_note override cancels rewrite, restores original text/selection with no anchor, records correction, and runs Ask AI without re-routing', async () => {
  const storage = makeMemoryStorage();
  const original = 'The launch timeline depends on API stability.';
  const h = makeHarness({
    lang: 'en',
    targetText: original,
    inputValue: 'summarize the risks here',
    storage
  });

  await h.run();
  let st = h.getState();
  assert.equal(st.routerCalls, 1);
  assert.equal(st.queryLLMCalls.length, 1, 'Rewrite dispatched initially');
  assert.notEqual(st.editorValue, original, 'Waiting anchor temporarily replaced selection');

  const toast = st.shownMessages[st.shownMessages.length - 1];
  assert.equal(toast.msg, I18N.en.intentRoutedEditNote);
  assert.equal(toast.duration, 0, 'Interactive toast must not auto-dismiss');
  const overrideBtn = findAction(toast, I18N.en.intentOverrideAskAi);
  assert.ok(overrideBtn, 'Toast must offer Ask AI instead button');

  overrideBtn.onClick();
  await new Promise((r) => setTimeout(r, 20));

  st = h.getState();
  assert.equal(st.cancelledRewriteIds.length, 1, 'Pending rewrite must be cancelled');
  assert.equal(st.cancelledRewriteIds[0].opts.silent, true);
  assert.equal(st.routerCalls, 1, 'Override must bypass IntentRouter');
  assert.equal(st.startLlmCalls.length, 1, 'Original prompt must run as standard Ask AI');
  assert.ok(st.editorValue.startsWith(original), 'Original text must be restored cleanly');
  assert.ok(!st.editorValue.includes(I18N.en.aiCorrectingAnchor), 'No rewrite waiting anchor left behind');
  assert.equal(st.history.length, 1);
  assert.equal(st.history[0].route, 'edit_note');
  assert.equal(st.history[0].correctedTo, 'ask_ai');
});

test('run_cli stages prompt without auto-generating/executing command and supports Ask AI override', async () => {
  const storage = makeMemoryStorage();
  const h = makeHarness({
    lang: 'en',
    inputValue: 'ping 8.8.8.8 and check latency',
    storage
  });

  await h.run();
  let st = h.getState();
  assert.equal(st.cliOpenCalls, 1);
  assert.equal(st.cliGenerateCalls, 0, 'Must NOT auto-run generateAiCliCommand on routed prompt');
  assert.equal(st.cliValue, 'ping 8.8.8.8 and check latency');
  assert.equal(st.cliFocused, true);

  const toast = st.shownMessages[st.shownMessages.length - 1];
  assert.equal(toast.msg, I18N.en.intentRoutedRunCli);
  const overrideBtn = findAction(toast, I18N.en.intentOverrideAskAi);
  assert.ok(overrideBtn);

  overrideBtn.onClick();
  await new Promise((r) => setTimeout(r, 20));

  st = h.getState();
  assert.equal(st.cliCloseCalls, 1, 'Override closes staged CLI bar');
  assert.equal(st.routerCalls, 1, 'Override bypasses IntentRouter');
  assert.equal(st.startLlmCalls.length, 1, 'Runs as standard Ask AI');
  assert.equal(st.history[0].correctedTo, 'ask_ai');
});

test('send_agent stages prompt without auto-injecting into PTY, supports confirm and Ask AI override', async () => {
  const storage = makeMemoryStorage();
  const h = makeHarness({
    lang: 'en',
    inputValue: 'エージェントにテスト修正を依頼',
    hasActiveAgentSession: true,
    agentAlreadyOpen: false,
    storage
  });

  await h.run();
  let st = h.getState();
  assert.equal(st.agentOpenCalls, 1);
  assert.equal(st.agentSendCalls.length, 0, 'Must NOT auto-inject text into PTY without user confirmation');

  const toast = st.shownMessages[st.shownMessages.length - 1];
  assert.equal(toast.msg, I18N.en.intentRoutedSendAgent);
  const confirmBtn = findAction(toast, I18N.en.intentSendToAgentConfirm);
  const overrideBtn = findAction(toast, I18N.en.intentOverrideAskAi);
  assert.ok(confirmBtn, 'Must offer Send to Agent confirmation button');
  assert.ok(overrideBtn, 'Must offer Ask AI instead override button');

  // Confirming explicitly sends text to active session
  confirmBtn.onClick();
  assert.equal(h.getState().agentSendCalls.length, 1);
  assert.equal(h.getState().agentSendCalls[0], 'エージェントにテスト修正を依頼');

  // Overriding closes newly opened agent pane, records correction, and runs Ask AI
  overrideBtn.onClick();
  await new Promise((r) => setTimeout(r, 20));
  st = h.getState();
  assert.equal(st.secondaryCloseCalls, 1);
  assert.equal(st.routerCalls, 1);
  assert.equal(st.startLlmCalls.length, 1);
  assert.equal(st.history[0].correctedTo, 'ask_ai');
});

test('diagram route localizes Mermaid instruction for EN vs JA and supports Ask AI override', async () => {
  // English prompt under EN UI -> English Mermaid instruction
  {
    const storage = makeMemoryStorage();
    const h = makeHarness({
      lang: 'en',
      targetText: 'Login workflow steps',
      inputValue: 'draw a diagram of login sequence',
      storage
    });
    await h.run();
    let st = h.getState();
    assert.equal(st.startLlmCalls.length, 1);
    assert.match(st.startLlmCalls[0].prompt, /Create a concise Mermaid diagram/i);
    assert.doesNotMatch(st.startLlmCalls[0].prompt, /簡潔に図解してください/);

    const toast = st.shownMessages[st.shownMessages.length - 1];
    assert.equal(toast.msg, I18N.en.intentRoutedDiagram);
    const overrideBtn = findAction(toast, I18N.en.intentOverrideAskAi);
    assert.ok(overrideBtn);

    overrideBtn.onClick();
    await new Promise((r) => setTimeout(r, 20));
    st = h.getState();
    assert.equal(st.cancelledTaskIds.length, 1, 'Original diagram task must be cancelled');
    assert.equal(st.startLlmCalls.length, 2, 'Override runs standard Ask AI');
    assert.doesNotMatch(st.startLlmCalls[1].prompt, /Create a concise Mermaid diagram/i);
    assert.equal(st.history[0].correctedTo, 'ask_ai');
  }

  // Japanese prompt -> Japanese Mermaid instruction
  {
    const storage = makeMemoryStorage();
    const h = makeHarness({
      lang: 'en',
      targetText: 'Login workflow steps',
      inputValue: '認証フローを図にして',
      storage
    });
    await h.run();
    const st = h.getState();
    assert.equal(st.startLlmCalls.length, 1);
    assert.match(st.startLlmCalls[0].prompt, /Mermaid図.*簡潔に図解してください/);
  }
});

test('search_semantic, search_grep, and infographic routes show interactive override toasts and roll back cleanly', async () => {
  // search_semantic
  {
    const storage = makeMemoryStorage();
    const h = makeHarness({
      lang: 'en',
      inputValue: 'semantic search auth timeout',
      semanticEnabled: true,
      storage
    });
    await h.run();
    const assertSearchOverrideToAskAi = async (harness, expectedToastMsg) => {
      let st = harness.getState();
      assert.equal(st.searchOpenCalls.length, 1);
      const toast = st.shownMessages[st.shownMessages.length - 1];
      assert.equal(toast.msg, expectedToastMsg);
      assert.equal(toast.opts && toast.opts.tag, 'search-route-override', 'Search override toast must tag itself for modal-close cleanup');
      findAction(toast, I18N.en.intentOverrideAskAi).onClick();
      await new Promise((r) => setTimeout(r, 20));
      st = harness.getState();
      assert.equal(st.searchCloseCalls, 1);
      assert.equal(st.startLlmCalls.length, 1);
      assert.equal(st.history[0].correctedTo, 'ask_ai');
    };
    await assertSearchOverrideToAskAi(h, I18N.en.intentRoutedSearchSemantic);

    // search_grep
    const grepHarness = makeHarness({
      lang: 'en',
      inputValue: 'grep rpc_dispatch',
      storage: makeMemoryStorage()
    });
    await grepHarness.run();
    await assertSearchOverrideToAskAi(grepHarness, I18N.en.intentRoutedSearchGrep);
  }

  // infographic
  {
    const storage = makeMemoryStorage();
    const h = makeHarness({
      lang: 'en',
      inputValue: 'turn this into an infographic',
      storage
    });
    await h.run();
    let st = h.getState();
    assert.equal(st.infographicCalls, 1);
    const toast = st.shownMessages[st.shownMessages.length - 1];
    assert.equal(toast.msg, I18N.en.intentRoutedInfographic);
    findAction(toast, I18N.en.intentOverrideAskAi).onClick();
    await new Promise((r) => setTimeout(r, 20));
    st = h.getState();
    assert.equal(st.cancelledImageIds.length, 1);
    assert.equal(st.cancelledImageIds[0].reqId, 'img_1');
    assert.equal(st.startLlmCalls.length, 1);
    assert.equal(st.history[0].correctedTo, 'ask_ai');
  }
});

test('repeating a fast-rule prompt after Ask AI override routes directly to ask_ai via saved correction', async () => {
  const storage = makeMemoryStorage();
  const prompt = 'Explain what curl -I returns for redirects';
  const h = makeHarness({
    lang: 'en',
    inputValue: prompt,
    storage
  });

  // First submission hits fast rule -> run_cli
  await h.run();
  let st = h.getState();
  assert.equal(st.cliOpenCalls, 1);
  assert.equal(st.startLlmCalls.length, 0);

  // User clicks "Ask AI instead"
  const toast = st.shownMessages[st.shownMessages.length - 1];
  findAction(toast, I18N.en.intentOverrideAskAi).onClick();
  await new Promise((r) => setTimeout(r, 20));
  st = h.getState();
  assert.equal(st.startLlmCalls.length, 1);
  assert.equal(st.history[0].correctedTo, 'ask_ai');

  // Repeating the same prompt must honor saved correction and skip run_cli
  h.reopenAsk(prompt);
  await h.run();
  st = h.getState();
  assert.equal(st.cliOpenCalls, 1, 'Fast rule must not re-open CLI bar after saved correction');
  assert.equal(st.startLlmCalls.length, 2, 'Repeated prompt must route directly to Ask AI');
});

test('infographic route preserves diagnostic error toast when generateImageFromMermaid returns null', async () => {
  for (const errKey of ['noMermaidFound', 'geminiKeyRequired']) {
    const storage = makeMemoryStorage();
    const h = makeHarness({
      lang: 'en',
      inputValue: 'turn this into an infographic',
      storage,
      onInfographic: ({ showMessage, t }) => {
        showMessage(t(errKey), 4000);
        return null;
      }
    });

    await h.run();
    const st = h.getState();
    assert.equal(st.infographicCalls, 1);
    assert.equal(st.shownMessages.length, 1, `Only ${errKey} toast should be shown`);
    assert.equal(st.shownMessages[0].msg, I18N.en[errKey]);
    assert.equal(st.shownMessages[0].duration, 4000);
    assert.ok(
      st.shownMessages.every((m) => m.msg !== I18N.en.intentRoutedInfographic),
      'intentRoutedInfographic must never overwrite diagnostic error toast'
    );
  }
});

test('send_agent without active session preserves rawInstruction for staging/copy and still supports Ask AI override', async () => {
  const storage = makeMemoryStorage();
  const prompt = 'エージェントにテスト修正を依頼';
  const h = makeHarness({
    lang: 'en',
    inputValue: prompt,
    hasActiveAgentSession: false,
    agentAlreadyOpen: false,
    storage
  });

  await h.run();
  let st = h.getState();
  assert.equal(st.agentOpenCalls, 1);
  assert.deepEqual(Object.assign({}, st.agentOpenOpts[0]), { pendingPrompt: prompt });
  assert.equal(st.agentSendCalls.length, 0, 'Must not send text when no active session exists');

  const toast = st.shownMessages[st.shownMessages.length - 1];
  assert.equal(toast.msg, I18N.en.intentRoutedSendAgentNoSession);
  assert.equal(toast.duration, 0);

  const copyBtn = findAction(toast, I18N.en.intentCopyPrompt);
  const overrideBtn = findAction(toast, I18N.en.intentOverrideAskAi);
  assert.ok(copyBtn, 'Toast must offer Copy prompt button');
  assert.ok(overrideBtn, 'Toast must offer Ask AI instead button');

  copyBtn.onClick();
  assert.deepEqual(h.getState().copiedTexts, [prompt]);

  overrideBtn.onClick();
  await new Promise((r) => setTimeout(r, 20));
  st = h.getState();
  assert.equal(st.agentClearPendingCalls, 1, 'Override must clear staged pending prompt');
  assert.equal(st.secondaryCloseCalls, 1, 'Override must close newly opened Agent pane');
  assert.equal(st.startLlmCalls.length, 1, 'Override must run Ask AI');
  assert.equal(st.history[0].correctedTo, 'ask_ai');
});

test('executeInlinePromptQuery ignores double-submit during async routing and restores buttons', async () => {
  let releaseRoute;
  const btnSend = { disabled: false, focus() {} };
  const btnRetry = { disabled: false, focus() {} };
  const sandbox = {
    S: null,
    console,
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Number,
    JSON,
    RegExp,
    Error,
    window: { backend: null, IntentRouter: null },
    document: {},
    setTimeout,
    clearTimeout,
    INLINE_REWRITE_PRESETS: [],
    t: (k) => k,
    ensureFeature: async () => { await new Promise((resolve) => { releaseRoute = resolve; }); },
    getTab: () => ({ id: 1, title: 'notes.md', path: '/tmp/notes.md', content: 'hello', isDirty: false }),
    isLlmConfigured: () => true,
    refreshAskContext: () => true,
    needsCloudConsent: () => false,
    markAiChoiceMade: () => {},
    closeInlinePromptBar: () => { sandbox.S.currentInlinePromptContext = null; },
    showMessage: () => {},
    setInlinePromptSetupState: () => {},
    setInlinePromptChoiceState: () => {},
    setInlinePromptError: () => {},
    setInlinePromptConsent: () => {},
    syncInlinePromptDiagramState: () => {},
    checkDiagramModelInstalled: async () => false,
    isJapanesePromptContext: () => false,
    resolveInlineRewritePresetInstruction: () => '',
    editorForTab: () => ({ value: 'hello', selectionStart: 0, selectionEnd: 0, setSelectionRange() {} }),
    trimmedSpan: (_v, s, e) => ({ start: s, end: e }),
    holdsWaitingAnchor: () => false,
    insertTransientLlmAnchor: () => {},
    uniqueAnchorLabel: (_id, label) => label,
    genReqId: (p) => p + '1',
    resolveRoutedTextModelAsync: async (o) => ({ cfg: {}, prompt: o.promptPayload, by: 'default' }),
    resolveSlotForCfg: () => 'default',
    applyNerveRoutingToPrompt: async (o) => ({ promptPayload: o.promptPayload, injectedNerves: [], nerveVersion: null, slot: 'default' }),
    preparePromptWithPiiMaskAsync: async (p) => ({ cancelled: false, prompt: p, mappings: [] }),
    insertTextWithUndo: () => {},
    renderTabs: () => {},
    updateLineNumbers: () => {},
    updateSecondaryLineNumbers: () => {},
    updateStatusBar: () => {},
    tabUndoHistory: null,
    startLlmTaskCalls: 0,
    startLlmTask: async () => { sandbox.startLlmTaskCalls++; return 'llm_1'; }
  };
  sandbox.S = {
    currentInlinePromptContext: {
      tabId: 1,
      target: { kind: 'note', text: 'hello', start: 0, end: 5 },
      insertPos: 5,
      mode: 'ask',
      diagramMode: false
    },
    inlinePromptInput: { value: 'Summarize this note', focus() {} },
    btnInlinePromptSend: btnSend,
    btnInlinePromptRetry: btnRetry,
    config: { general: { language: 'en', aiChoiceMade: true }, text: {}, action: { enabled: false } }
  };
  vm.runInNewContext(`${execFnSrc}\nthis.executeInlinePromptQuery = executeInlinePromptQuery;`, sandbox);

  const p1 = sandbox.executeInlinePromptQuery();
  assert.equal(sandbox.S.isInlinePromptSubmitting, true, 'lock must engage synchronously before first await');
  assert.equal(btnSend.disabled, true, 'send button must be disabled while submitting');
  assert.equal(btnRetry.disabled, true, 'retry button must be disabled while submitting');
  const p2 = sandbox.executeInlinePromptQuery();

  releaseRoute();
  await Promise.all([p1, p2]);
  assert.equal(sandbox.startLlmTaskCalls, 1, 'double-submit must dispatch startLlmTask only once');
  assert.equal(sandbox.S.isInlinePromptSubmitting, false, 'lock must reset after completion');
  assert.equal(btnSend.disabled, false, 'send button must be re-enabled after completion');
  assert.equal(btnRetry.disabled, false, 'retry button must be re-enabled after completion');
});
