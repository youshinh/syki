// Regression tests for Ask Bar bilingual preset resolution, localized prompt wrappers,
// and unknown /command or @command early return without calling the LLM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
const I18N = vm.runInNewContext(`${i18nSrc}\n;I18N;`, {});

function extractFunction(src, headerRe) {
  const m = headerRe.exec(src);
  assert.ok(m, `Could not find function matching ${headerRe}`);
  const openIdx = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`Unclosed function for ${headerRe}`);
}

const presetsMatch = appSrc.match(/const\s+INLINE_REWRITE_PRESETS\s*=\s*\[[\s\S]*?\];/);
assert.ok(presetsMatch, 'INLINE_REWRITE_PRESETS must exist in app.js');

const isJaFnSrc = extractFunction(appSrc, /function\s+isJapanesePromptContext\s*\(/);
const resolvePresetFnSrc = extractFunction(appSrc, /function\s+resolveInlineRewritePresetInstruction\s*\(/);
const execFnSrc = extractFunction(appSrc, /async\s+function\s+executeInlinePromptQuery\s*\(/);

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
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
