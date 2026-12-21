// Regression tests for Ask Bar bilingual preset resolution, localized prompt wrappers,
// and unknown /command or @command early return without calling the LLM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const { loadI18n } = require('../../tests/helpers/vm_harness.js');

const appSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
const I18N = loadI18n(__dirname);

const presetsMatch = appSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[[\s\S]*?\];/);
assert.ok(presetsMatch, 'INLINE_REWRITE_PRESETS must exist in app.js');

const isJaFnSrc = extractFunctionSource(appSrc, /function\s+isJapanesePromptContext\s*\(/);
const resolvePresetFnSrc = extractFunctionSource(appSrc, /function\s+resolveInlineRewritePresetInstruction\s*\(/);
const execFnSrc = extractFunctionSource(appSrc, /async\s+function\s+executeInlinePromptQuery\s*\(/);

const JP_RE = /[一-龠ぁ-んァ-ヶ]/;

function makeHarness({
  lang = 'en',
  mode = 'ask',
  targetText = 'Please review this draft before the meeting.',
  inputValue = '',
  skills = {},
  intentRouter = null,
} = {}) {
  const shownMessages = [];
  const queryLLMCalls = [];
  const startLlmCalls = [];
  let closeCalls = 0;
  let focusCalls = 0;

  const editor = {
    value: targetText,
    setSelectionRange: () => {},
  };

  const inlinePromptInput = {
    value: inputValue,
    focus: () => { focusCalls++; },
  };

  const curTab = {
    id: 1,
    title: 'note.md',
    path: '/tmp/note.md',
    content: targetText,
    isDirty: false,
    isAutoTitle: false,
    encoding: 'UTF-8',
  };

  const ctx = {
    config: {
      general: { language: lang, aiChoiceMade: true, sykiDiagramEnabled: false },
      action: { enabled: !!intentRouter, intentRouter: !!intentRouter },
      semantic: { enabled: false },
      text: { provider: 'openai', model: 'gpt-4o-mini' },
    },
    currentInlinePromptContext: {
      tabId: 1,
      mode,
      target: {
        kind: targetText ? 'selection' : 'none',
        text: targetText,
        start: 0,
        end: targetText.length,
      },
      insertPos: targetText.length,
    },
    inlinePromptInput,
    isSplitMode: false,
    secondaryViewMode: 'closed',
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
        getSkillInstruction: async (_tabPath, skillName) => skills[skillName] || '',
        getScrapDir: async () => '',
        queryLLMAsync: (reqId, prompt, cfgJson) => {
          queryLLMCalls.push({ reqId, prompt, cfgJson });
        },
      },
      IntentRouter: intentRouter,
      SykiDiagram: null,
      SecretStrip: null,
      NoteTitle: null,
    },
    t: (key, params) => {
      let s = (I18N[lang] && I18N[lang][key]) || key;
      if (params && typeof params === 'object') {
        for (const [k, v] of Object.entries(params)) {
          s = s.replace(`{${k}}`, String(v));
        }
      }
      return s;
    },
    ensureFeature: async () => {},
    getTab: (id) => (id === 1 ? curTab : null),
    closeInlinePromptBar: () => { closeCalls++; },
    showMessage: (msg, duration) => { shownMessages.push({ msg, duration }); },
    isLlmConfigured: () => true,
    refreshAskContext: () => true,
    markAiChoiceMade: () => {},
    needsCloudConsent: () => false,
    editorForTab: () => editor,
    resolveRoutedTextModelAsync: async ({ promptPayload }) => ({
      prompt: promptPayload,
      cfg: { provider: 'openai', model: 'gpt-4o-mini' },
      by: 'default',
    }),
    resolveSlotForCfg: () => 'text',
    applyNerveRoutingToPrompt: async ({ promptPayload }) => ({
      promptPayload,
      injectedNerves: [],
      nerveVersion: null,
      slot: 'text',
    }),
    preparePromptWithPiiMaskAsync: async (prompt) => ({
      cancelled: false,
      prompt,
      mappings: [],
      piiSummary: null,
    }),
    genReqId: (prefix) => `${prefix}1`,
    uniqueAnchorLabel: (_tabId, label) => label,
    trimmedSpan: (_val, start, end) => ({ start, end }),
    holdsWaitingAnchor: () => false,
    insertTextWithUndo: () => {},
    renderTabs: () => {},
    updateSecondaryLineNumbers: () => {},
    updateLineNumbers: () => {},
    updateStatusBar: () => {},
    registerPendingLLMRequest: () => {},
    updateLLMIndicator: () => {},
    queryDecisionModel: async () => '',
    startLlmTask: (opts) => {
      startLlmCalls.push(opts);
      return 'ask_1';
    },
    console,
  };

  ctx.S = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    `${presetsMatch[0]}\n${isJaFnSrc}\n${resolvePresetFnSrc}\n${execFnSrc}\nthis.executeInlinePromptQuery = executeInlinePromptQuery;`,
    ctx
  );

  return {
    run: () => ctx.executeInlinePromptQuery(),
    getState: () => ({
      shownMessages,
      queryLLMCalls,
      startLlmCalls,
      closeCalls,
      focusCalls,
      inputValue: inlinePromptInput.value,
    }),
  };
}

(async () => {
  const nonTranslationPresets = ['/chat', '/email', '/summary', '/proofread', '/polite', '/casual', '/markdown'];

  // 1. All 7 non-translation built-in presets produce English instructions & English headers for English text under EN UI
  for (const cmd of nonTranslationPresets) {
    // 1a. Ask mode with extra instruction
    {
      const h = makeHarness({
        lang: 'en',
        mode: 'ask',
        targetText: 'We need to postpone the launch by two days.',
        inputValue: `${cmd} keep it under 2 sentences`,
      });
      await h.run();
      const st = h.getState();
      assert.equal(st.startLlmCalls.length, 1, `EN Ask ${cmd} should invoke startLlmTask`);
      const prompt = st.startLlmCalls[0].prompt;
      assert.ok(!JP_RE.test(prompt), `EN Ask ${cmd} prompt must not contain Japanese: ${prompt}`);
      assert.ok(prompt.includes('[Additional Instruction]: keep it under 2 sentences'), `EN Ask ${cmd} should use English additional instruction header`);
      assert.ok(prompt.includes('[Instruction]:'), `EN Ask ${cmd} should use [Instruction]: header`);
      assert.ok(prompt.includes('[Text]:'), `EN Ask ${cmd} should use [Text]: header`);
      assert.ok(!prompt.includes('【追加指示】') && !prompt.includes('【指示】') && !prompt.includes('【対象テキスト】'));
    }

    // 1b. Rewrite mode
    {
      const h = makeHarness({
        lang: 'en',
        mode: 'rewrite',
        targetText: 'We need to postpone the launch by two days.',
        inputValue: cmd,
      });
      await h.run();
      const st = h.getState();
      assert.equal(st.queryLLMCalls.length, 1, `EN Rewrite ${cmd} should invoke queryLLMAsync`);
      const prompt = st.queryLLMCalls[0].prompt;
      assert.ok(!JP_RE.test(prompt), `EN Rewrite ${cmd} prompt must not contain Japanese: ${prompt}`);
      assert.ok(prompt.includes('[Instruction]:'), `EN Rewrite ${cmd} should use [Instruction]: header`);
      assert.ok(prompt.includes('[Text]:'), `EN Rewrite ${cmd} should use [Text]: header`);
    }
  }
  console.log('PASS: all 7 non-translation presets build English instructions and headers for EN text under EN UI');

  // 2. Japanese text under EN UI and English text under JA UI produce Japanese preset instructions & headers
  for (const scenario of [
    { name: 'JA text under EN UI', lang: 'en', targetText: '明日の会議について共有します。' },
    { name: 'EN text under JA UI', lang: 'ja', targetText: 'Let us review the Q3 roadmap.' },
  ]) {
    for (const cmd of [...nonTranslationPresets, '/translate-en', '/translate-ja']) {
      const h = makeHarness({
        lang: scenario.lang,
        mode: 'ask',
        targetText: scenario.targetText,
        inputValue: `${cmd} 簡潔に`,
      });
      await h.run();
      const st = h.getState();
      assert.equal(st.startLlmCalls.length, 1, `${scenario.name} ${cmd} should invoke startLlmTask`);
      const prompt = st.startLlmCalls[0].prompt;
      assert.ok(JP_RE.test(prompt), `${scenario.name} ${cmd} should contain Japanese instruction`);
      assert.ok(prompt.includes('【追加指示】:'), `${scenario.name} ${cmd} should use Japanese extra-instruction header`);
      assert.ok(prompt.includes('【指示】:'), `${scenario.name} ${cmd} should use Japanese instruction header`);
      assert.ok(prompt.includes('【対象テキスト】:'), `${scenario.name} ${cmd} should use Japanese target-text header`);
    }
  }
  console.log('PASS: Japanese text or Japanese UI builds Japanese preset instructions and headers');

  // 3. /translate-en and /translate-ja preserve target languages with localized instruction phrasing
  {
    const hEn = makeHarness({
      lang: 'en',
      mode: 'ask',
      targetText: 'Hello world',
      inputValue: '/translate-en',
    });
    await hEn.run();
    const pEn = hEn.getState().startLlmCalls[0].prompt;
    assert.ok(!JP_RE.test(pEn), '/translate-en on EN text under EN UI uses English phrasing');
    assert.match(pEn, /Translate into.*English/i);

    const hJa = makeHarness({
      lang: 'en',
      mode: 'ask',
      targetText: 'Hello world',
      inputValue: '/translate-ja',
    });
    await hJa.run();
    const pJa = hJa.getState().startLlmCalls[0].prompt;
    assert.ok(!JP_RE.test(pJa), '/translate-ja on EN text under EN UI uses English phrasing');
    assert.match(pJa, /Translate into.*Japanese/i);

    const hJaText = makeHarness({
      lang: 'en',
      mode: 'ask',
      targetText: 'こんにちは世界',
      inputValue: '/translate-en',
    });
    await hJaText.run();
    const pJaText = hJaText.getState().startLlmCalls[0].prompt;
    assert.ok(pJaText.includes('英語'), '/translate-en on JA text uses Japanese phrasing targeting English');
  }
  console.log('PASS: /translate-en and /translate-ja localize phrasing while preserving target languages');

  // 4. Installed skill wrappers localize cleanly in EN and JA
  {
    const hEn = makeHarness({
      lang: 'en',
      mode: 'ask',
      targetText: 'Draft release notes',
      inputValue: '/release-helper focus on breaking changes',
      skills: { 'release-helper': 'Format release notes cleanly.' },
    });
    await hEn.run();
    const pEn = hEn.getState().startLlmCalls[0].prompt;
    assert.ok(pEn.includes('[Skill: release-helper]'), 'EN skill wrapper uses [Skill: ...]');
    assert.ok(pEn.includes('[Instruction]:\nfocus on breaking changes'), 'EN skill wrapper uses [Instruction]:');
    assert.ok(!JP_RE.test(pEn), 'EN skill prompt must not contain Japanese headers');

    const hJa = makeHarness({
      lang: 'ja',
      mode: 'ask',
      targetText: 'リリースノート案',
      inputValue: '/release-helper 破壊的変更を強調',
      skills: { 'release-helper': 'リリースノートを整形してください。' },
    });
    await hJa.run();
    const pJa = hJa.getState().startLlmCalls[0].prompt;
    assert.ok(pJa.includes('【スキル: release-helper】'), 'JA skill wrapper uses 【スキル: ...】');
    assert.ok(pJa.includes('【指示】:\n破壊的変更を強調'), 'JA skill wrapper uses 【指示】: for userPrompt');
  }
  console.log('PASS: installed skill wrappers localize in EN and JA');

  // 5. Unknown /command and @command return early, show localized plain-language toast without SKILL.md, keep bar open & draft intact
  for (const lang of ['en', 'ja']) {
    for (const draft of ['/unknown-cmd', '/sumary please', '@missing-skill']) {
      for (const mode of ['ask', 'rewrite']) {
        const h = makeHarness({
          lang,
          mode,
          targetText: 'Some note text',
          inputValue: draft,
        });
        await h.run();
        const st = h.getState();
        assert.equal(st.queryLLMCalls.length, 0, `${lang} ${mode} ${draft}: must not call queryLLMAsync`);
        assert.equal(st.startLlmCalls.length, 0, `${lang} ${mode} ${draft}: must not call startLlmTask`);
        assert.equal(st.closeCalls, 0, `${lang} ${mode} ${draft}: must leave Ask Bar open`);
        assert.equal(st.inputValue, draft, `${lang} ${mode} ${draft}: must preserve user draft`);
        assert.equal(st.focusCalls, 1, `${lang} ${mode} ${draft}: must keep focus on input`);
        assert.equal(st.shownMessages.length, 1, `${lang} ${mode} ${draft}: must show one toast`);
        const toast = st.shownMessages[0].msg;
        assert.ok(!toast.includes('SKILL.md'), `toast must not leak SKILL.md: ${toast}`);
        assert.ok(!toast.includes('skills/'), `toast must not leak skills/ path: ${toast}`);
        const expectedCmd = draft.split(/\s+/)[0];
        assert.ok(toast.includes(expectedCmd), `toast should mention ${expectedCmd}: ${toast}`);
        if (lang === 'en') {
          assert.ok(!JP_RE.test(toast), `EN unknown-command toast must be English: ${toast}`);
        } else {
          assert.ok(JP_RE.test(toast), `JA unknown-command toast must be Japanese: ${toast}`);
        }
      }
    }
  }
  console.log('PASS: unknown /command and @command block early with localized toast and preserve draft');

  // 6. Plain natural-language prompts are NOT blocked and still reach IntentRouter & LLM
  {
    let routerCalls = 0;
    const h = makeHarness({
      lang: 'en',
      mode: 'ask',
      targetText: 'Quarterly metrics look strong.',
      inputValue: 'Explain what risks we should watch for',
      intentRouter: {
        routeIntent: async () => {
          routerCalls++;
          return { route: 'ask' };
        },
      },
    });
    await h.run();
    const st = h.getState();
    assert.equal(routerCalls, 1, 'Natural-language prompt must reach IntentRouter');
    assert.equal(st.startLlmCalls.length, 1, 'Natural-language prompt must reach LLM');
    assert.equal(st.shownMessages.length, 0, 'Natural-language prompt must not show unknown-command toast');
  }
  console.log('PASS: plain natural-language prompts continue to IntentRouter and LLM');

  // 7. Ask bar and Command bar cold vs warm hydration opens (no microtask race on warm opens; cold opens wait before checking state)
  {
    const openAskSrc = extractFunctionSource(appSrc, /function\s+openInlinePromptBar\s*\(/);
    const openAskSyncSrc = extractFunctionSource(appSrc, /function\s+openInlinePromptBarSync\s*\(/);
    const followAskSrc = extractFunctionSource(appSrc, /function\s+followAskBarToActiveTab\s*\(/);
    const presetAskSrc = extractFunctionSource(appSrc, /function\s+openAskBarWithPreset\s*\(/);
    const showFailureSrc = extractFunctionSource(appSrc, /function\s+showAskFailure\s*\(/);
    const openCmdSrc = extractFunctionSource(appSrc, /function\s+openCommandBar\s*\(/);
    const openCmdSyncSrc = extractFunctionSource(appSrc, /function\s+openCommandBarSync\s*\(/);

    function makeClassList(initial = []) {
      const set = new Set(initial);
      return {
        add: (...cls) => cls.forEach((c) => set.add(c)),
        remove: (...cls) => cls.forEach((c) => set.delete(c)),
        toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (force ? set.add(c) : set.delete(c))),
        contains: (c) => set.has(c),
      };
    }

    function makeBarHarness({ hydrated = false, tabs = [{ id: 1, title: 'a.md', content: 'Hello world' }], activeTabId = 1 } = {}) {
      let hydrateAskCalls = 0;
      let hydrateCliCalls = 0;
      let markTypedCalls = 0;
      let closeAskCalls = 0;
      let closeFindCalls = 0;
      let errorCalls = [];
      let shownToasts = [];
      let pendingAskHydrate = null;
      let pendingCliHydrate = null;

      const makeInput = () => ({
        value: '',
        placeholder: '',
        focus: () => {},
        select: () => {},
        setSelectionRange: () => {},
        removeAttribute: () => {},
        setAttribute: () => {},
      });

      const makeEl = (hidden = true) => ({
        classList: makeClassList(hidden ? ['hidden'] : []),
        textContent: '',
        style: {},
        setAttribute: () => {},
        removeAttribute: () => {},
        querySelector: () => null,
        querySelectorAll: () => [],
      });

      const askBarEl = makeEl(true);
      const askInputEl = makeInput();
      const cliBarEl = makeEl(true);
      const cliInputEl = makeInput();
      const cliPreviewEl = makeEl(true);
      const findBarEl = makeEl(true);

      const tabMap = new Map(tabs.map((t) => [t.id, t]));
      const editorMap = new Map(tabs.map((t) => [t.id, {
        value: t.content,
        selectionStart: 0,
        selectionEnd: t.content.length,
        focus: () => {},
      }]));

      const sandbox = {
        inlinePromptBarBound: hydrated,
        inlinePromptBar: hydrated ? askBarEl : null,
        inlinePromptInput: hydrated ? askInputEl : null,
        inlinePromptTarget: makeEl(false),
        inlinePromptHint: makeEl(false),
        inlinePromptContext: makeEl(false),
        inlinePromptTargetLabel: makeEl(false),
        inlinePromptModeLabel: makeEl(false),
        inlinePromptSendBtn: makeEl(false),
        inlinePromptSetup: makeEl(true),
        inlinePromptDiagramSetup: makeEl(true),
        inlinePromptDiagramScope: makeEl(true),
        inlinePromptError: makeEl(true),
        inlinePromptConsent: makeEl(true),
        currentInlinePromptContext: null,
        liteDownloading: false,
        diagramModelInstalled: true,
        askDraft: null,
        ASK_DRAFT_MS: 600000,
        askBarFade: { reset: () => {}, markTyped: () => { markTypedCalls++; }, cancel: () => {} },
        inlinePromptBarA11y: { rememberOpener: () => {}, restoreFocus: () => {} },
        barVoice: { refresh: () => {}, cancel: () => {} },
        cliFilterBarBound: hydrated,
        cliFilterBar: hydrated ? cliBarEl : null,
        cliFilterInput: hydrated ? cliInputEl : null,
        cliFilterPreview: hydrated ? cliPreviewEl : null,
        cliBadgeVerdict: '',
        isAiCliMode: false,
        isCliFilterRunning: false,
        isAiCliGenerating: false,
        cliBarFade: { reset: () => {}, cancel: () => {} },
        cliFilterBarA11y: { rememberOpener: () => {}, restoreFocus: () => {} },
        findReplaceBar: findBarEl,
        activeTabId,
        config: { general: { language: 'en', sykiDiagramEnabled: false }, text: { provider: 'openai', model: 'gpt-4o-mini' } },
        ensureFeature: () => Promise.resolve(),
        clearGhostText: () => {},
        syncInlineDiagramToggleUi: () => {},
        ensureInlinePromptBarHydrated: () => {
          hydrateAskCalls++;
          return new Promise((resolve) => {
            pendingAskHydrate = () => {
              sandbox.inlinePromptBarBound = true;
              sandbox.inlinePromptBar = askBarEl;
              sandbox.inlinePromptInput = askInputEl;
              resolve(askBarEl);
            };
          });
        },
        ensureCliFilterBarHydrated: () => {
          hydrateCliCalls++;
          return new Promise((resolve) => {
            pendingCliHydrate = () => {
              sandbox.cliFilterBarBound = true;
              sandbox.cliFilterBar = cliBarEl;
              sandbox.cliFilterInput = cliInputEl;
              sandbox.cliFilterPreview = cliPreviewEl;
              resolve(cliBarEl);
            };
          });
        },
        isAskBarOpen: () => !!(sandbox.inlinePromptBar && !sandbox.inlinePromptBar.classList.contains('hidden')),
        askBarOutdated: () => true,
        askBarHoldsText: () => false,
        cliBarHoldsText: () => false,
        isLlmConfigured: () => true,
        getTab: (id) => tabMap.get(id) || null,
        getActiveTab: () => tabMap.get(sandbox.activeTabId) || null,
        getActiveEditor: () => editorMap.get(sandbox.activeTabId) || null,
        getTabIdForEditor: (ed) => {
          for (const [id, e] of editorMap.entries()) {
            if (e === ed) return id;
          }
          return null;
        },
        editorForTab: (id) => editorMap.get(id) || null,
        lineBoundsAt: (text, pos) => ({ start: 0, end: text.length, text }),
        trimmedSpan: (text, s, e) => ({ start: s, end: e }),
        nearestOccurrence: (text, piece) => text.indexOf(piece),
        closeCliFilterBar: () => { if (sandbox.cliFilterBar) sandbox.cliFilterBar.classList.add('hidden'); },
        closeFindBar: () => {
          closeFindCalls++;
          if (sandbox.findReplaceBar) sandbox.findReplaceBar.classList.add('hidden');
        },
        closeInlinePromptBar: () => {
          closeAskCalls++;
          if (sandbox.inlinePromptBar) sandbox.inlinePromptBar.classList.add('hidden');
          sandbox.currentInlinePromptContext = null;
        },
        setInlinePromptError: (err) => { if (err) errorCalls.push(err); },
        setInlinePromptConsent: () => {},
        setInlinePromptSetup: () => {},
        setInlineLiteInstallUi: () => {},
        resolveAskTarget: (text, start, end) => ({ kind: text ? 'selection' : 'none', text, start, end }),
        askInsertPos: (_text, target, end) => (target ? target.end : end),
        askTargetLabel: (target) => (target ? target.text : ''),
        syncInlinePromptBadgeA11y: () => {},
        syncInlinePromptDiagramState: () => {},
        dockPanelBar: () => {},
        refreshInlinePromptSuggestions: () => {},
        describeLlmFailure: (errText) => ({ summary: String(errText || 'failed'), detail: '' }),
        askFailureToast: (_f, failure) => failure.summary,
        positionInlinePromptBar: () => {},
        positionCliBar: () => {},
        readCommandBarMode: () => 'cli',
        setCliMode: (wantAi) => { sandbox.isAiCliMode = !!wantAi; },
        refreshCommandPresets: () => {},
        syncCliFilterPreviewExpanded: () => {},
        showMessage: (msg) => { shownToasts.push(msg); },
        t: (k) => k,
        Date,
        Math,
        Promise,
      };

      sandbox.S = sandbox;
      vm.runInNewContext(
        [
          openAskSrc,
          openAskSyncSrc,
          followAskSrc,
          presetAskSrc,
          showFailureSrc,
          openCmdSrc,
          openCmdSyncSrc,
          'this.openInlinePromptBar = openInlinePromptBar;',
          'this.followAskBarToActiveTab = followAskBarToActiveTab;',
          'this.openAskBarWithPreset = openAskBarWithPreset;',
          'this.showAskFailure = showAskFailure;',
          'this.openCommandBar = openCommandBar;',
        ].join('\n'),
        sandbox
      );

      return {
        sandbox,
        askBarEl,
        askInputEl,
        cliBarEl,
        findBarEl,
        resolveAskHydrate: () => { if (pendingAskHydrate) { const fn = pendingAskHydrate; pendingAskHydrate = null; fn(); } },
        resolveCliHydrate: () => { if (pendingCliHydrate) { const fn = pendingCliHydrate; pendingCliHydrate = null; fn(); } },
        getMetrics: () => ({ hydrateAskCalls, hydrateCliCalls, markTypedCalls, closeAskCalls, closeFindCalls, errorCalls, shownToasts }),
      };
    }

    // 7a. Cold openInlinePromptBar awaits hydration; warm openInlinePromptBar runs synchronously
    {
      const h = makeBarHarness({ hydrated: false });
      const p = h.sandbox.openInlinePromptBar();
      assert.ok(p && typeof p.then === 'function', 'cold openInlinePromptBar must return a Promise');
      assert.equal(h.getMetrics().hydrateAskCalls, 1, 'cold openInlinePromptBar must hydrate once');
      assert.equal(h.sandbox.isAskBarOpen(), false, 'bar stays closed until hydration resolves');
      h.resolveAskHydrate();
      await p;
      assert.equal(h.sandbox.isAskBarOpen(), true, 'bar opens once hydration resolves');
      assert.ok(h.sandbox.currentInlinePromptContext, 'context populated after cold open');

      // Close and reopen warm -> must be synchronous and skip ensureInlinePromptBarHydrated
      h.sandbox.closeInlinePromptBar();
      const warmRes = h.sandbox.openInlinePromptBar();
      assert.equal(warmRes, undefined, 'warm openInlinePromptBar must execute synchronously');
      assert.equal(h.getMetrics().hydrateAskCalls, 1, 'warm openInlinePromptBar must not re-hydrate');
      assert.equal(h.sandbox.isAskBarOpen(), true, 'warm openInlinePromptBar opens bar synchronously');
    }

    // 7b. showAskFailure waits for cold hydration and works synchronously when warm
    {
      const cold = makeBarHarness({ hydrated: false });
      cold.sandbox.showAskFailure({ tabId: 1, instruction: 'summarize this', errorText: 'timeout', llmCfg: {} });
      assert.equal(cold.getMetrics().hydrateAskCalls, 1, 'cold showAskFailure triggers hydration');
      assert.equal(cold.getMetrics().shownToasts.length, 0, 'cold showAskFailure must not drop to toast before hydration completes');
      cold.resolveAskHydrate();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(cold.sandbox.isAskBarOpen(), true, 'cold showAskFailure opens Ask bar');
      assert.equal(cold.askInputEl.value, 'summarize this', 'cold showAskFailure restores instruction');
      assert.equal(cold.getMetrics().errorCalls.length, 1, 'cold showAskFailure shows inline error banner');

      const warm = makeBarHarness({ hydrated: true });
      warm.sandbox.showAskFailure({ tabId: 1, instruction: 'fix grammar', errorText: 'network error', llmCfg: {} });
      assert.equal(warm.getMetrics().hydrateAskCalls, 0, 'warm showAskFailure does not re-hydrate');
      assert.equal(warm.sandbox.isAskBarOpen(), true, 'warm showAskFailure opens synchronously');
      assert.equal(warm.askInputEl.value, 'fix grammar', 'warm showAskFailure restores instruction synchronously');
      assert.equal(warm.getMetrics().errorCalls.length, 1, 'warm showAskFailure shows inline error synchronously');
    }

    // 7c. openAskBarWithPreset waits for cold hydration and runs synchronously when warm
    {
      const cold = makeBarHarness({ hydrated: false });
      cold.sandbox.openAskBarWithPreset('/summarize');
      assert.equal(cold.getMetrics().hydrateAskCalls, 1);
      cold.resolveAskHydrate();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(cold.askInputEl.value, '/summarize', 'cold openAskBarWithPreset populates input after hydration');
      assert.equal(cold.getMetrics().markTypedCalls, 1, 'cold openAskBarWithPreset marks input typed');

      const warm = makeBarHarness({ hydrated: true });
      warm.sandbox.openAskBarWithPreset('/polish');
      assert.equal(warm.getMetrics().hydrateAskCalls, 0);
      assert.equal(warm.askInputEl.value, '/polish', 'warm openAskBarWithPreset populates input synchronously');
      assert.equal(warm.getMetrics().markTypedCalls, 1, 'warm openAskBarWithPreset marks input typed synchronously');
    }

    // 7d. followAskBarToActiveTab updates context synchronously when warm and waits on thenable when cold
    {
      const tabs = [
        { id: 1, title: 'first.md', content: 'First note' },
        { id: 2, title: 'second.md', content: 'Second note' },
      ];
      const h = makeBarHarness({ hydrated: true, tabs, activeTabId: 1 });
      h.sandbox.openInlinePromptBar();
      assert.equal(h.sandbox.currentInlinePromptContext.tabId, 1);
      h.sandbox.activeTabId = 2;
      h.sandbox.followAskBarToActiveTab();
      assert.equal(h.sandbox.currentInlinePromptContext.tabId, 2, 'warm followAskBarToActiveTab retargets immediately');
      assert.equal(h.getMetrics().closeAskCalls, 0, 'warm followAskBarToActiveTab keeps bar open');

      // If openInlinePromptBar yields a thenable (e.g. cold hydration), followAskBarToActiveTab waits before checking held context
      const h2 = makeBarHarness({ hydrated: true, tabs, activeTabId: 1 });
      h2.sandbox.openInlinePromptBar();
      h2.sandbox.inlinePromptBarBound = false;
      h2.sandbox.activeTabId = 2;
      h2.sandbox.followAskBarToActiveTab();
      assert.equal(h2.getMetrics().closeAskCalls, 0, 'cold followAskBarToActiveTab must not close bar before hydration resolves');
      h2.resolveAskHydrate();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(h2.sandbox.currentInlinePromptContext.tabId, 2, 'cold followAskBarToActiveTab retargets after hydration');
      assert.equal(h2.getMetrics().closeAskCalls, 0, 'cold followAskBarToActiveTab keeps bar open once retargeted');
    }

    // 7e. openCommandBar cold vs warm hydration fast path
    {
      const h = makeBarHarness({ hydrated: false });
      const p = h.sandbox.openCommandBar('cli');
      assert.ok(p && typeof p.then === 'function', 'cold openCommandBar must return a Promise');
      assert.equal(h.getMetrics().hydrateCliCalls, 1, 'cold openCommandBar hydrates once');
      assert.equal(h.cliBarEl.classList.contains('hidden'), true, 'command bar hidden until hydration resolves');
      h.resolveCliHydrate();
      await p;
      assert.equal(h.cliBarEl.classList.contains('hidden'), false, 'command bar opens after hydration');

      h.cliBarEl.classList.add('hidden');
      const warmRes = h.sandbox.openCommandBar('cli');
      assert.equal(warmRes, undefined, 'warm openCommandBar must execute synchronously');
      assert.equal(h.getMetrics().hydrateCliCalls, 1, 'warm openCommandBar must not re-hydrate');
      assert.equal(h.cliBarEl.classList.contains('hidden'), false, 'warm openCommandBar opens synchronously');
    }

    // 7f. openInlinePromptBar dismisses visible Find bar (warm and cold) and skips when Find bar is already hidden
    {
      const h = makeBarHarness({ hydrated: true });
      h.findBarEl.classList.remove('hidden');
      h.sandbox.openInlinePromptBar();
      assert.equal(h.getMetrics().closeFindCalls, 1, 'openInlinePromptBar calls closeFindBar when Find bar is visible');
      assert.equal(h.findBarEl.classList.contains('hidden'), true, 'Find bar is hidden after openInlinePromptBar');
      assert.equal(h.sandbox.isAskBarOpen(), true, 'Ask bar opens after dismissing Find bar');

      // Reopening Ask bar while Find bar is hidden must not call closeFindBar again
      h.sandbox.closeInlinePromptBar();
      h.sandbox.openInlinePromptBar();
      assert.equal(h.getMetrics().closeFindCalls, 1, 'openInlinePromptBar skips closeFindBar when Find bar is hidden');

      // Cold hydration path also dismisses visible Find bar once hydrated
      const cold = makeBarHarness({ hydrated: false });
      cold.findBarEl.classList.remove('hidden');
      const p = cold.sandbox.openInlinePromptBar();
      assert.equal(cold.getMetrics().closeFindCalls, 0, 'cold openInlinePromptBar waits for hydration before closing Find bar');
      cold.resolveAskHydrate();
      await p;
      assert.equal(cold.getMetrics().closeFindCalls, 1, 'cold openInlinePromptBar calls closeFindBar after hydration');
      assert.equal(cold.findBarEl.classList.contains('hidden'), true, 'cold openInlinePromptBar hides Find bar');
    }
  }
  console.log('PASS: Ask bar and Command bar cold/warm hydration paths behave without microtask races');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
