// Unit tests for syki_diagram.js and syki_dsl_compiler.js integration:
// - ON/OFF toggle behavior (OFF: normal text model, ON: forced syki-diagram routing)
// - Deterministic syki-dsl v1 -> Mermaid + Markdown table compilation
// - Full edge operator & chained transition parsing (no trailing hyphens, inline & trailing labels)
// - Instant flow direction detection and rewriting (TD <-> LR)
const assert = require('node:assert/strict');

global.window = global;
const Compiler = require('./syki_dsl_compiler.js');
global.SykiDslCompiler = Compiler;
const SD = require('./syki_diagram.js');

// 1. Toggle OFF uses normal text generation model unchanged
(() => {
  const textCfg = {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.1-sol',
    apiKey: 'sk-test',
    systemPrompt: 'normal prompt'
  };
  const plan = SD.buildExecutionPlan({
    enabled: false,
    targetText: '障害発生時は一次切り分け後に復旧手順を実行する。',
    instruction: '要約して',
    textConfig: textCfg,
    defaultPrompt: 'DEFAULT_TEXT_PROMPT'
  });
  assert.equal(plan.mode, 'text');
  assert.equal(plan.forced, false);
  assert.deepEqual(plan.cfg, textCfg);
  assert.equal(plan.prompt, 'DEFAULT_TEXT_PROMPT');
})();

// 2. Toggle ON forces local syki-diagram model with exact system prompt and temperature 0.0
(() => {
  const plan = SD.buildExecutionPlan({
    enabled: true,
    targetText: 'ユーザー認証フローと権限比較表',
    instruction: '',
    textConfig: { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-4-argon' },
    defaultPrompt: 'IGNORED_DEFAULT_PROMPT',
    flowDirection: 'LR'
  });
  assert.equal(plan.mode, 'syki-diagram');
  assert.equal(plan.forced, true);
  assert.equal(plan.cfg.provider, 'syki-diagram');
  assert.equal(plan.cfg.baseUrl, 'syki-diagram://local');
  assert.equal(plan.cfg.model, 'syki-diagram');
  assert.equal(plan.cfg.temperature, 0.0);
  assert.equal(plan.cfg.maxTokens, 600);
  assert.equal(plan.cfg.apiKey, '');
  assert.ok(plan.cfg.systemPrompt.includes('syki-dsl v1'));
  assert.equal(plan.prompt, 'ユーザー認証フローと権限比較表');
  assert.equal(plan.flowDirection, 'LR');
})();

// 3. isEnabled helper handles missing/false/true cleanly
(() => {
  assert.equal(SD.isEnabled(null), false);
  assert.equal(SD.isEnabled({}), false);
  assert.equal(SD.isEnabled({ general: { sykiDiagramEnabled: false } }), false);
  assert.equal(SD.isEnabled({ general: { sykiDiagramEnabled: true } }), true);
})();

// 4. Deterministic syki-dsl v1 compilation (chained flowchart + labeled branches + table)
(() => {
  const rawDsl = [
    '<think>internal reasoning</think>',
    '```syki-dsl',
    '@F 障害対応フロー',
    '  n1:検知 -> n2:切り分け -> n3{緊急?} ->|はい| n4:即時復旧',
    '  n3 ->|いいえ| n5:計画対応',
    '@B 対応方針比較',
    '  項目 | 緊急対応 | 計画対応',
    '  目標時間 | 15分以内 | 翌営業日',
    '```'
  ].join('\n');

  const compiledTD = SD.compileOutput(rawDsl, { flowDirection: 'TD' });
  assert.equal(compiledTD.ok, true);
  assert.equal(compiledTD.blocks.length, 2);
  const flowCode = compiledTD.blocks[0].content;
  assert.ok(compiledTD.markdown.includes('```mermaid'));
  assert.ok(flowCode.includes('flowchart TD'));
  // Exact nodes (no trailing hyphens, decision diamond preserved, alias n3 reused)
  assert.ok(flowCode.includes('n1["検知"]'), flowCode);
  assert.ok(flowCode.includes('n2["切り分け"]'), flowCode);
  assert.ok(flowCode.includes('n3{"緊急?"}'), flowCode);
  assert.ok(flowCode.includes('n4["即時復旧"]'), flowCode);
  assert.ok(flowCode.includes('n5["計画対応"]'), flowCode);
  assert.ok(!flowCode.includes('検知 -'), flowCode);
  // All 4 edges including both labeled branches
  assert.ok(flowCode.includes('n1 --> n2'), flowCode);
  assert.ok(flowCode.includes('n2 --> n3'), flowCode);
  assert.ok(flowCode.includes('n3 -->|"はい"| n4'), flowCode);
  assert.ok(flowCode.includes('n3 -->|"いいえ"| n5'), flowCode);
  assert.ok(compiledTD.markdown.includes('| 項目 | 緊急対応 | 計画対応 |'));

  const compiledLR = SD.compileOutput(rawDsl, { flowDirection: 'LR' });
  assert.equal(compiledLR.ok, true);
  assert.ok(compiledLR.markdown.includes('flowchart LR'));
})();

// 4b. Edge operator variants (single ->, -->, -.->, ~>, canonical > and .>) and trailing labels with '>'
(() => {
  const dsl = [
    '@F 演算子バリエーション',
    '  開始 -> 処理',
    '  処理 --> 確認',
    '  確認 -.-> ログ | 補助記録',
    '  確認 ~> 通知 | x > 0',
    '  ?判定 > 完了 | OK',
    '  ?判定 .> 再試行 | NG',
    '@S 通信シーケンス',
    '  Client -> Server | x > 0',
    '  Server .> Client | 200 OK'
  ].join('\n');

  const res = SD.compileOutput(dsl, { flowDirection: 'TD' });
  assert.equal(res.ok, true);
  assert.equal(res.blocks.length, 2);
  const f = res.blocks[0].content;
  assert.ok(f.includes('n1["開始"]'), f);
  assert.ok(f.includes('n2["処理"]'), f);
  assert.ok(!f.includes('開始 -'), f);
  assert.ok(!f.includes('処理 -'), f);
  assert.ok(!f.includes('確認 -'), f);
  assert.ok(f.includes('n1 --> n2'), f);
  assert.ok(f.includes('n2 --> n3'), f);
  assert.ok(f.includes('n3 -.->|"補助記録"| n4'), f);
  assert.ok(f.includes('n3 -.->|"x > 0"| n5'), f);
  assert.ok(f.includes('n6{"判定"}'), f);
  assert.ok(f.includes('n6 -->|"OK"| n7'), f);
  assert.ok(f.includes('n6 -.->|"NG"| n8'), f);

  const s = res.blocks[1].content;
  assert.ok(!s.includes('Client -'), s);
  assert.ok(s.includes('p1->>p2: x 0'), s);
  assert.ok(s.includes('p2-->>p1: 200 OK'), s);
})();

// 5. Passthrough fallback if output is already fenced Mermaid
(() => {
  const existing = '```mermaid\nsequenceDiagram\n  A->>B: ping\n```';
  const res = SD.compileOutput(existing);
  assert.equal(res.ok, true);
  assert.equal(res.markdown, existing);
})();

// 6. Instant flow direction detection (preserves frontmatter & init directives)
(() => {
  const srcWithInit = '%%{init: {"theme": "default"}}%%\nflowchart TD\n  A[Start] --> B[End]';
  assert.equal(SD.detectFlowDirection(srcWithInit), 'TD');

  const srcLr = '%%{init: {"theme": "default"}}%%\nflowchart LR\n  A[Start] --> B[End]';
  assert.equal(SD.detectFlowDirection(srcLr), 'LR');

  const seq = 'sequenceDiagram\n  Alice->>Bob: Hello';
  assert.equal(SD.detectFlowDirection(seq), null);
})();

// 7. Plain-language i18n: zero internal protocol jargon in EN and JA sykiDiagram* keys
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
  const sandbox = { window: {}, globalThis: {} };
  sandbox.self = sandbox.window;
  vm.runInNewContext(i18nSrc + '\n;window.I18N = typeof I18N !== "undefined" ? I18N : window.I18N;', sandbox);
  const dict = sandbox.window.I18N;
  assert.ok(dict && dict.en && dict.ja, 'I18N.en and I18N.ja must exist');

  const enKeys = Object.keys(dict.en).filter((k) => k.startsWith('sykiDiagram')).sort();
  const jaKeys = Object.keys(dict.ja).filter((k) => k.startsWith('sykiDiagram')).sort();
  assert.deepEqual(enKeys, jaKeys, 'EN and JA sykiDiagram* keys must match');
  assert.ok(enKeys.length >= 20, 'Expected full set of sykiDiagram* keys');

  const forbidden = [/syki-dsl\s*v1/i, /compiled\s+deterministically/i, /\bforced\b/i, /決定論的/, /強制/];
  for (const lang of ['en', 'ja']) {
    for (const k of enKeys) {
      const val = String(dict[lang][k] || '');
      for (const re of forbidden) {
        assert.ok(!re.test(val), `Forbidden jargon ${re} in I18N.${lang}.${k}: ${val}`);
      }
    }
  }
})();

// 8. Settings modal placement & Ask Bar inline setup markup contracts
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

  const paneMediaStart = settingsHtml.indexOf('id="pane-media"');
  const paneToolsStart = settingsHtml.indexOf('id="pane-tools"');
  const diagramsHeaderIdx = settingsHtml.indexOf('data-i18n="sectionDiagrams"');
  const imageGenHeaderIdx = settingsHtml.indexOf('data-i18n="sectionImageGen"');
  const mermaidToneIdx = settingsHtml.indexOf('id="cfg-mermaid-tone"');
  const diagramDetailIdx = settingsHtml.indexOf('id="cfg-diagram-detail"');
  const diagramStyleIdx = settingsHtml.indexOf('id="cfg-diagram-style"');
  const diagBoxIdx = settingsHtml.indexOf('id="syki-diagram-local-box"');
  assert.ok(paneMediaStart !== -1 && paneToolsStart !== -1, 'pane-media and pane-tools must exist');
  assert.ok(diagramsHeaderIdx > paneMediaStart && diagramsHeaderIdx < paneToolsStart, 'sectionDiagrams must live inside #pane-media');
  assert.ok(imageGenHeaderIdx > diagramsHeaderIdx, 'sectionImageGen must follow sectionDiagrams');
  assert.ok(mermaidToneIdx > diagramsHeaderIdx && mermaidToneIdx < imageGenHeaderIdx, '#cfg-mermaid-tone must live inside sectionDiagrams');
  assert.ok(diagramDetailIdx > diagramsHeaderIdx && diagramDetailIdx < imageGenHeaderIdx, '#cfg-diagram-detail must live inside sectionDiagrams');
  assert.ok(diagramStyleIdx > diagramsHeaderIdx && diagramStyleIdx < imageGenHeaderIdx, '#cfg-diagram-style must live inside sectionDiagrams');
  assert.ok(diagBoxIdx > diagramsHeaderIdx && diagBoxIdx < imageGenHeaderIdx, '#syki-diagram-local-box must live inside sectionDiagrams');
  const diagBoxSlice = settingsHtml.slice(diagBoxIdx, imageGenHeaderIdx);
  assert.ok(diagBoxSlice.includes('data-i18n="settingsAppliesImmediately"'), '#syki-diagram-local-box must include settingsAppliesImmediately cue');
  assert.ok(settingsHtml.includes('id="btn-diagram-install"'), 'Missing #btn-diagram-install');
  assert.ok(settingsHtml.includes('id="btn-diagram-cancel"'), 'Missing #btn-diagram-cancel');
  assert.ok(settingsHtml.includes('id="btn-diagram-remove"'), 'Missing #btn-diagram-remove');
  assert.match(settingsHtml, /id="diagram-local-status"[^>]*role="status"[^>]*aria-live="polite"/);

  const inlinePromptBarHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'inline-prompt-bar.html'), 'utf8');
  assert.ok(inlinePromptBarHtml.includes('id="inline-prompt-diagram-scope"'), 'Missing #inline-prompt-diagram-scope');
  assert.ok(inlinePromptBarHtml.includes('id="inline-prompt-diagram-setup"'), 'Missing #inline-prompt-diagram-setup');
  assert.ok(inlinePromptBarHtml.includes('id="btn-inline-diagram-install"'), 'Missing #btn-inline-diagram-install');
  assert.ok(inlinePromptBarHtml.includes('id="btn-inline-diagram-dismiss"'), 'Missing #btn-inline-diagram-dismiss');
  assert.ok(inlinePromptBarHtml.includes('id="btn-inline-diagram-cancel"'), 'Missing #btn-inline-diagram-cancel');
  assert.ok(inlinePromptBarHtml.includes('id="inline-prompt-diagram-bar"'), 'Missing #inline-prompt-diagram-bar');
})();

// 9. Per-request Diagram chip & independent diagramDownloading contracts in app.js
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const appJs = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');

  const clickStart = appJs.indexOf("if (S.btnInlineDiagramMode) {");
  const clickEnd = appJs.indexOf("function refreshDiagramLocalUi(", clickStart);
  assert.ok(clickStart !== -1 && clickEnd > clickStart, 'btnInlineDiagramMode handler must exist');
  const clickHandler = appJs.slice(clickStart, clickEnd);
  assert.ok(!clickHandler.includes('sykiDiagramEnabled'), 'Ask Bar Diagram chip must not mutate config.general.sykiDiagramEnabled');
  assert.ok(!clickHandler.includes('savePersistentConfig'), 'Ask Bar Diagram chip must not persist global config');

  const diagCtrlStart = appJs.indexOf("function ensureDiagramController()");
  const diagCtrlEnd = appJs.indexOf("window.__onLiteInstall = function", diagCtrlStart);
  assert.ok(diagCtrlStart !== -1 && diagCtrlEnd > diagCtrlStart, 'ensureDiagramController must exist');
  const diagCtrlSrc = appJs.slice(diagCtrlStart, diagCtrlEnd);
  assert.ok(diagCtrlSrc.includes('diagramDownloading'), 'diagram controller must track diagramDownloading');
  assert.ok(diagCtrlSrc.includes('liteDownloading'), 'diagram controller must disable diagram install while liteDownloading is active');

  const proxy = require('./backend_proxy.js');
  assert.ok(proxy.KEPT_METHODS.includes('removeDiagram'), 'backend_proxy KEPT_METHODS must include removeDiagram');
  assert.ok(proxy.KEPT_METHODS.includes('removeLite'), 'backend_proxy KEPT_METHODS must include removeLite');
})();

// 10. LlmError.isLocal recognizes syki-diagram://local
(() => {
  const LlmError = require('./llm_error.js');
  assert.equal(LlmError.isLocal('syki-diagram://local'), true);
})();

// 11. Compile gate, syki-diagram error attribution, anchor restoration, and showAskFailure retry state
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const LlmError = require('./llm_error.js');
  const appSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');

  const i18nBox = { window: {}, globalThis: {} };
  i18nBox.self = i18nBox.window;
  vm.runInNewContext(i18nSrc + '\n;window.I18N = typeof I18N !== "undefined" ? I18N : window.I18N;', i18nBox);
  const enDict = i18nBox.window.I18N.en;

  function extractFn(src, sig) {
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Expected function not found: ${sig}`);
    let paren = 0;
    let seenParen = false;
    let brace = 0;
    let inBody = false;
    for (let i = start; i < src.length; i++) {
      const ch = src[i];
      if (!inBody) {
        if (ch === '(') { paren++; seenParen = true; }
        else if (ch === ')') paren--;
        else if (ch === '{' && seenParen && paren === 0) { brace = 1; inBody = true; }
        continue;
      }
      if (ch === '{') brace++;
      else if (ch === '}') {
        brace--;
        if (brace === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed function: ${sig}`);
  }

  function extractAssignmentFn(src, sig) {
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Expected assignment not found: ${sig}`);
    const bodyStart = src.indexOf('{', start);
    let brace = 0;
    for (let i = bodyStart; i < src.length; i++) {
      if (src[i] === '{') brace++;
      else if (src[i] === '}') {
        brace--;
        if (brace === 0) return src.slice(start, i + 1) + ';';
      }
    }
    throw new Error(`Unclosed assignment: ${sig}`);
  }

  const pieces = [
    "const SYKI_DIAGRAM_COMPILE_ERROR_PREFIX = '__SYKI_DIAGRAM_COMPILE_ERROR__:';",
    extractFn(appSrc, 'function llmTaskReplacement('),
    extractFn(appSrc, 'function plainLlmError('),
    extractFn(appSrc, 'function isSykiDiagramConfig('),
    extractFn(appSrc, 'function llmConfigOf('),
    extractFn(appSrc, 'function describeLlmFailure('),
    extractFn(appSrc, 'function askFailureToast('),
    extractFn(appSrc, 'function showAskFailure('),
    extractAssignmentFn(appSrc, 'window.__onLLMResult = function (')
  ].join('\n\n');

  function makeHarness(configOverrides) {
    const pendingLLMRequests = new Map();
    const finishedTasks = [];
    const toasts = [];
    const replacements = [];
    const openedBars = [];
    let previewOpened = 0;
    let shownError = null;
    const tab = { id: 'tab-1', title: 'Release Pipeline.md', content: '# Release Pipeline\n\n- Step 1\n', isDirty: false };
    const editor = {
      value: tab.content,
      selectionStart: 0,
      selectionEnd: 0,
      setSelectionRange() {},
      focus() {}
    };
    const inlinePromptInput = {
      value: '',
      focus() {},
      setSelectionRange() {}
    };

    const sandbox = {
      window: null,
      console,
      setTimeout: (fn) => { fn(); return 1; },
      pendingLLMRequests,
      config: Object.assign({
        text: { provider: '', baseUrl: '', model: '' },
        vision: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
        image: { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'imagen' },
        general: { mermaidFlowDirection: 'auto', editLedger: false }
      }, configOverrides || {}),
      activeTabId: 'tab-1',
      secondaryTabId: null,
      isPreviewMode: false,
      isSplitMode: false,
      secondaryViewMode: 'editor',
      inlinePromptInput,
      t: (k, params) => {
        let s = enDict[k] || k;
        if (params) {
          for (const [pk, pv] of Object.entries(params)) {
            s = s.split(`{${pk}}`).join(String(pv));
          }
        }
        return s;
      },
      redactLlmSecrets: (s) => String(s || ''),
      clearPendingLLMTimer() {},
      updateLLMIndicator() {},
      recordAiActivity() {},
      getTab: (id) => (id === tab.id ? tab : null),
      getTabText: (id) => (id === tab.id ? editor.value : null),
      getActiveEditor: () => editor,
      getTabIdForEditor: () => tab.id,
      editorForTab: (id) => (id === tab.id ? editor : null),
      isAskBarOpen: () => openedBars.length > 0,
      openInlinePromptBar: (opts) => { openedBars.push(opts); },
      setInlinePromptError: (failure) => { shownError = failure; },
      nearestOccurrence: (text, sub) => text.indexOf(sub),
      stripMarkdownCodeFences: (s) => s,
      unwrapFencedHtmlDocument: () => null,
      openPreviewToSide: () => { previewOpened++; },
      updateSecondaryPane() {},
      renderPreview() {},
      applyAnchorReplacement: (tabId, landOn, replacement, baseline) => {
        replacements.push({ tabId, landOn, replacement, baseline });
        if (editor.value.includes(landOn)) {
          editor.value = editor.value.replace(landOn, replacement);
          tab.content = editor.value;
        }
        if (baseline && tab.content === baseline.content) {
          tab.isDirty = !!baseline.dirty;
        }
      },
      finishLlmTask: (reqId, info, status, err) => {
        finishedTasks.push({ reqId, status, err });
        if (info && typeof info.onFinish === 'function') info.onFinish(status);
      },
      showMessage: (msg, dur, opts) => { toasts.push({ msg, dur, opts }); }
    };
    sandbox.window = sandbox;
    sandbox.LlmError = LlmError;
    sandbox.SykiDiagram = SD;

    sandbox.S = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(pieces, sandbox);
    return {
      sandbox,
      tab,
      editor,
      inlinePromptInput,
      pendingLLMRequests,
      finishedTasks,
      toasts,
      replacements,
      openedBars,
      getPreviewOpened: () => previewOpened,
      getShownError: () => shownError
    };
  }

  // 11a. llmConfigOf resolves syki-diagram instead of config.text
  {
    const h = makeHarness({ text: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' } });
    const cfg = h.sandbox.llmConfigOf('mermaid_1', { isSykiDiagram: true });
    assert.equal(cfg.provider, 'syki-diagram');
    assert.equal(cfg.baseUrl, 'syki-diagram://local');
    assert.equal(cfg.model, 'syki-diagram');
  }

  // 11b. Ask Bar uncompilable output (compile_no_blocks & empty_output) restores note, skips Preview, preserves diagramMode + prompt
  for (const rawBad of ['not valid dsl at all', '   ']) {
    const h = makeHarness();
    const baseline = { content: h.tab.content, dirty: false };
    const anchor = '\n\n[Generating...]\n';
    h.editor.value += anchor;
    h.tab.content = h.editor.value;
    h.tab.isDirty = true;
    const diagramCfg = SD.buildForcedConfig();
    let previewFromOnFinish = 0;

  function makeDiagramPendingRequest(h, { anchor, baseline, diagramCfg, instruction, onFinish }) {
    const req = {
      tabId: 'tab-1',
      anchorId: anchor,
      baseline,
      isTask: true,
      isSykiDiagram: true,
      llmCfg: diagramCfg,
      restoreOnError: true,
      cancelReplacement: '',
      onFailure: (errorText) => h.sandbox.showAskFailure({
        tabId: 'tab-1',
        mode: 'ask',
        target: { kind: 'selection', text: '- Step 1', start: 20, end: 28 },
        instruction,
        errorText,
        diagramMode: true,
        llmCfg: diagramCfg
      })
    };
    if (onFinish) req.onFinish = onFinish;
    return req;
  }

    h.pendingLLMRequests.set('llm_bad', makeDiagramPendingRequest(h, {
      anchor,
      baseline,
      diagramCfg,
      instruction: 'Turn this into a sequence diagram',
      onFinish: (status) => { if (status === 'completed') previewFromOnFinish++; }
    }));

    h.sandbox.__onLLMResult('llm_bad', rawBad, '');

    assert.equal(h.tab.content, baseline.content, 'note content must match pre-request baseline');
    assert.equal(h.tab.isDirty, false, 'note dirty flag must be restored');
    assert.equal(h.getPreviewOpened(), 0, 'Preview must not open on compilation failure');
    assert.equal(previewFromOnFinish, 0, 'onFinish must not open Preview on failure');
    assert.equal(h.finishedTasks[0].status, 'failed');
    assert.equal(h.openedBars.length, 1);
    assert.equal(h.openedBars[0].diagramMode, true, 'Ask Bar must reopen with diagramMode: true');
    assert.equal(h.inlinePromptInput.value, 'Turn this into a sequence diagram', 'original raw prompt must be preserved');
    assert.equal(h.getShownError().summary, enDict.sykiDiagramErrCompile);
    assert.ok(!/localhost:11434|Ollama/i.test(h.getShownError().summary), 'alert must never mention localhost:11434 or Ollama');
    assert.ok(!h.getShownError().detail.includes('__SYKI_DIAGRAM_COMPILE_ERROR__'), 'internal prefix must be stripped from detail');
  }

  // 11c. Ask Bar runtime timeout with empty config.text attributes error to syki-diagram and preserves diagramMode
  {
    const h = makeHarness({ text: { provider: '', baseUrl: '', model: '' } });
    const baseline = { content: h.tab.content, dirty: false };
    const anchor = '\n\n[Generating...]\n';
    h.editor.value += anchor;
    h.tab.content = h.editor.value;
    h.tab.isDirty = true;
    const diagramCfg = SD.buildForcedConfig();

    h.pendingLLMRequests.set('llm_timeout', makeDiagramPendingRequest(h, {
      anchor,
      baseline,
      diagramCfg,
      instruction: 'Draw architecture'
    }));

    h.sandbox.__onLLMResult('llm_timeout', '', 'request timed out after 60s');

    assert.equal(h.tab.content, baseline.content);
    assert.equal(h.openedBars.length, 1);
    assert.equal(h.openedBars[0].diagramMode, true);
    assert.equal(h.inlinePromptInput.value, 'Draw architecture');
    assert.equal(h.getShownError().summary, enDict.sykiDiagramErrRuntime);
    assert.ok(!/localhost:11434|Ollama/i.test(h.getShownError().summary));
    assert.ok(/syki-diagram|Local diagram model/i.test(h.finishedTasks[0].err));
  }

  // 11d. Toolbar diagram conversion (mermaid_ prefix, non-task) restores note cleanly, skips Preview, and shows syki-diagram toast
  for (const [resultText, errText, expectedSummary] of [
    ['uncompilable junk', '', enDict.sykiDiagramErrCompile],
    ['', 'connection refused', enDict.sykiDiagramErrRuntime]
  ]) {
    const h = makeHarness({ text: { provider: '', baseUrl: '', model: '' } });
    const baseline = { content: h.tab.content, dirty: false };
    const anchorId = '[Generating Mermaid...]';
    const insertion = `\n\n${anchorId}\n\n`;
    h.editor.value += insertion;
    h.tab.content = h.editor.value;
    h.tab.isDirty = true;

    h.pendingLLMRequests.set('mermaid_99', {
      tabId: 'tab-1',
      anchorId,
      persistedText: insertion,
      persistRestore: '',
      baseline,
      isSykiDiagram: true,
      openPreviewOnComplete: true,
      restoreOnError: true,
      llmCfg: SD.buildForcedConfig(),
      listed: true
    });

    h.sandbox.__onLLMResult('mermaid_99', resultText, errText);

    assert.equal(h.tab.content, baseline.content, 'toolbar failure must restore exact pre-request note');
    assert.equal(h.tab.isDirty, false, 'toolbar failure must restore dirty flag');
    assert.equal(h.getPreviewOpened(), 0, 'toolbar failure must not open Preview');
    assert.equal(h.finishedTasks[0].status, 'failed');
    assert.equal(h.toasts.length, 1);
    assert.ok(h.toasts[0].msg.includes(expectedSummary), `toast must contain "${expectedSummary}", got: ${h.toasts[0].msg}`);
    assert.ok(!/localhost:11434|Ollama/i.test(h.toasts[0].msg));
  }

  // 11e. Toolbar diagram conversion succeeds and opens Preview when compiled.ok is true
  {
    const h = makeHarness();
    const baseline = { content: h.tab.content, dirty: false };
    const anchorId = '[Generating Mermaid...]';
    const insertion = `\n\n${anchorId}\n\n`;
    h.editor.value += insertion;
    h.tab.content = h.editor.value;
    h.tab.isDirty = true;

    h.pendingLLMRequests.set('mermaid_100', {
      tabId: 'tab-1',
      anchorId,
      persistedText: insertion,
      persistRestore: '',
      baseline,
      isSykiDiagram: true,
      openPreviewOnComplete: true,
      restoreOnError: true,
      llmCfg: SD.buildForcedConfig(),
      listed: true
    });

    h.sandbox.__onLLMResult('mermaid_100', '@F Deploy\n  Build -> Test -> Ship', '');

    assert.ok(h.tab.content.includes('```mermaid'), 'valid compiled diagram must be inserted');
    assert.equal(h.getPreviewOpened(), 1, 'Preview must open on valid compiled diagram');
    assert.equal(h.finishedTasks[0].status, 'completed');
  }
})();

// 12. syki-lite removal, plain status copy, diagram install guards, and busy cues
(async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const ModelLifecycle = require('./model_lifecycle.js');
  const LocalModelController = require('./local_model_controller.js');
  const appSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
  const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
  const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');

  assert.ok(settingsHtml.includes('id="btn-lite-remove"'), 'settings-modal.html must include #btn-lite-remove');
  assert.ok(settingsHtml.includes('id="diagram-local-busy-note"'), 'settings-modal.html must include #diagram-local-busy-note');
  assert.ok(settingsHtml.includes('id="diagram-enable-install-cue"'), 'settings-modal.html must include #diagram-enable-install-cue');

  const i18nBox = { window: {}, globalThis: {} };
  i18nBox.self = i18nBox.window;
  vm.runInNewContext(i18nSrc + '\n;window.I18N = typeof I18N !== "undefined" ? I18N : window.I18N;', i18nBox);
  const enDict = i18nBox.window.I18N.en;
  const t = (k, p) => {
    let s = enDict[k] || k;
    if (p) for (const key of Object.keys(p)) s = s.replace(new RegExp('\\{' + key + '\\}', 'g'), String(p[key]));
    return s;
  };

  const { createMockNode } = require('../../tests/helpers/mock_dom.js');
  const makeNode = (tag, id = '', initialClasses = []) => createMockNode(tag, null, { id, classes: initialClasses });
  const findByClass = (root, cls) => (root ? (root.classList && root.classList.contains(cls) ? root : root.querySelector(`.${cls}`)) : null);

  const startIdx = appSrc.indexOf('  async function checkDiagramModelInstalled() {');
  const endIdx = appSrc.indexOf('  async function openSettings(', startIdx);
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Could not slice lite/diagram lifecycle functions from app.js');
  const slice = appSrc.slice(startIdx, endIdx);

  const elements = new Map();
  const doc = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => { const n = makeNode(tag); n.ownerDocument = doc; return n; },
  };
  const add = (id, tag = 'div', cls = []) => {
    const n = makeNode(tag, id, cls);
    n.ownerDocument = doc;
    elements.set(id, n);
    return n;
  };

  add('syki-lite-local-box', 'div');
  const selProv = add('cfg-text-provider', 'select');
  selProv.value = 'syki-lite';
  add('cfg-base-url', 'input').value = 'syki-lite://local';
  add('cfg-model', 'input').value = 'syki-lite-v5';
  add('cfg-api-key', 'input');
  const liteStatus = add('lite-local-status', 'div');
  const liteProgress = add('lite-local-progress', 'progress', ['hidden']);
  const liteInstallBtn = add('btn-lite-install', 'button');
  add('btn-lite-cancel', 'button', ['hidden']);
  const liteRemoveBtn = add('btn-lite-remove', 'button', ['hidden']);
  const liteFeedback = add('lite-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']);

  const diagStatus = add('diagram-local-status', 'span');
  const diagProgress = add('diagram-local-progress', 'progress', ['hidden']);
  const diagInstallBtn = add('btn-diagram-install', 'button');
  add('btn-diagram-cancel', 'button', ['hidden']);
  const diagRemoveBtn = add('btn-diagram-remove', 'button', ['hidden']);
  const diagBusyNote = add('diagram-local-busy-note', 'span', ['hidden']);
  add('diagram-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']);
  const diagLabel = add('cfg-syki-diagram-enabled-label', 'label');
  const diagCb = add('cfg-syki-diagram-enabled', 'input');
  const diagCue = add('diagram-enable-install-cue', 'small', ['hidden']);

  const cascadeBox = add('cascade-models-box', 'div', ['hidden']);
  const cascadeToggle = add('cfg-cascade-enabled', 'input');
  cascadeToggle.checked = true;
  add('cascade-fast-status', 'span');
  add('cascade-strong-status', 'span');
  add('cascade-missing-guide', 'div', ['hidden']);
  add('cascade-dl-status', 'div', ['hidden']);
  add('cascade-dl-progress', 'progress', ['hidden']);
  add('cascade-dl-actions', 'div', ['hidden']);
  add('btn-cascade-install-missing', 'button', ['hidden']);
  add('btn-cascade-cancel', 'button', ['hidden']);
  add('cascade-local-feedback', 'div', ['model-lifecycle-feedback', 'hidden']);

  let statusState = {
    installed: true,
    anyModelInstalled: true,
    runtimeInstalled: true,
    v5Installed: false,
    v4Installed: false,
    v3Installed: false,
    v8MiniInstalled: false,
    v8_2Installed: true,
    smallInstalled: false,
    diagramInstalled: false,
  };
  let installLiteCalls = [];
  let removeLiteCalls = 0;
  let removeDiagramCalls = 0;
  let saveConfigCalls = 0;
  let inlineDiagramStatusText = '';

  const win = {
    ModelLifecycle,
    LocalModelController,
    confirm: () => { throw new Error('window.confirm must not be called'); },
    backend: {
      getLiteStatus: async () => ({ ...statusState }),
      installLiteAsync: async (reqId, model, hfToken) => {
        installLiteCalls.push({ reqId, model, hfToken });
      },
      cancelLiteInstall: async () => {},
      removeLite: async () => {
        removeLiteCalls++;
        statusState.installed = false;
        statusState.anyModelInstalled = false;
        statusState.v8_2Installed = false;
        statusState.smallInstalled = false;
        statusState.v5Installed = false;
        statusState.v4Installed = false;
        statusState.v3Installed = false;
      },
      removeDiagram: async () => {
        removeDiagramCalls++;
        statusState.diagramInstalled = false;
      },
    },
  };

  let inlineLiteCalls = [];
  const sandbox = {
    window: win,
    document: doc,
    Date,
    t,
    config: { general: { sykiDiagramEnabled: true } },
    liteDownloading: false,
    liteModelInstalled: false,
    liteDownloadPct: 0,
    liteInstallReqId: '',
    liteInstallFromAskBar: false,
    diagramDownloading: false,
    diagramDownloadPct: 0,
    diagramInstallReqId: '',
    diagramInstallFromAskBar: false,
    diagramModelInstalled: null,
    currentInlinePromptContext: null,
    btnAiChoiceLite: makeNode('button'),
    btnInlinePromptSend: makeNode('button'),
    inlinePromptInput: makeNode('input'),
    btnInlineDiagramMode: null,
    inlinePromptDiagramScope: null,
    inlinePromptDiagramSetup: null,
    inlinePromptDiagramActions: makeNode('div'),
    inlinePromptDiagramProgress: makeNode('div', '', ['hidden']),
    inlinePromptDiagramStatus: makeNode('span'),
    inlinePromptDiagramBar: makeNode('progress', '', ['hidden']),
    btnInlineDiagramInstall: null,
    btnInlineDiagramDismiss: null,
    btnInlineDiagramCancel: makeNode('button', '', ['hidden']),
    isAskBarOpen: () => false,
    isLlmConfigured: () => true,
    aiChoiceNeeded: () => false,
    setInlinePromptSetupState: () => {},
    setInlinePromptChoiceState: () => {},
    setInlineLiteInstallUi: (opts) => { inlineLiteCalls.push(opts); },
    commitSykiLiteConfig: () => {},
    updateAskDestination: () => {},
    refreshStatusAI: () => {},
    invalidateLocalAiCapabilitiesCache: () => {},
    showMessage: () => {},
    savePersistentConfig: async () => { saveConfigCalls++; return true; },
    clearLocalModelFeedback: (id) => { ModelLifecycle.clearContainer(doc.getElementById(id)); },
    renderLocalModelFeedbackError: () => ({ message: 'err', detail: '' }),
    formatStructuredBackendError: (err) => ({ message: String(err), detail: '' }),
    localModelDeps: () => ({
      getDocument: () => doc,
      getBackend: () => win.backend,
      getModelLifecycle: () => win.ModelLifecycle,
      t,
      formatError: sandbox.formatStructuredBackendError,
      renderFeedbackError: sandbox.renderLocalModelFeedbackError,
      clearFeedback: sandbox.clearLocalModelFeedback,
      invalidateCapabilities: sandbox.invalidateLocalAiCapabilitiesCache,
      showMessage: sandbox.showMessage,
    }),
  };

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${slice}\nthis.__api = { refreshLiteLocalUi, ensureLiteController, refreshCascadeModelsUi, ensureCascadeModelController, refreshDiagramLocalUi, startDiagramInstallFromAskBar, ensureDiagramController, bindLiteLocalButtons };`,
    sandbox
  );
  const api = sandbox.__api;
  api.bindLiteLocalButtons();

  // 12a. Plain #lite-local-status (no v5/v4/v3) & #btn-lite-remove two-step confirmation
  await api.refreshLiteLocalUi();
  assert.equal(liteStatus.textContent, enDict.liteStatusInstalled);
  assert.ok(!/\bv[345]\b/i.test(liteStatus.textContent), 'lite-local-status must not expose v5/v4/v3');
  assert.equal(liteRemoveBtn.classList.contains('hidden'), false, '#btn-lite-remove must be visible when installed');

  liteRemoveBtn.click();
  assert.equal(removeLiteCalls, 0, 'first click opens confirmation strip without deleting');
  assert.equal(liteFeedback.classList.contains('hidden'), false);
  const confirmBtn = findByClass(liteFeedback, 'model-confirm-remove-btn');
  assert.ok(confirmBtn, 'confirm button must exist in ModelLifecycle strip');
  await confirmBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(removeLiteCalls, 1, 'confirming calls backend.removeLite');
  assert.equal(liteStatus.textContent, enDict.liteStatusMissing);
  assert.equal(liteRemoveBtn.classList.contains('hidden'), true, '#btn-lite-remove hides after removal');

  // 12b. #cfg-syki-diagram-enabled disabled & unchecked when uninstalled, unlocks on install, resets on removal
  await api.refreshDiagramLocalUi();
  assert.equal(diagCb.disabled, true);
  assert.equal(diagCb.checked, false);
  assert.equal(diagCb.getAttribute('aria-describedby'), 'diagram-enable-install-cue');
  assert.equal(diagInstallBtn.getAttribute('aria-describedby'), null);
  assert.equal(diagLabel.classList.contains('is-disabled'), true);
  assert.equal(diagCue.classList.contains('hidden'), false);

  statusState.diagramInstalled = true;
  sandbox.config.general.sykiDiagramEnabled = true;
  await api.refreshDiagramLocalUi();
  assert.equal(diagCb.disabled, false);
  assert.equal(diagCb.checked, true);
  assert.equal(diagCb.getAttribute('aria-describedby'), null);
  assert.equal(diagCue.classList.contains('hidden'), true);

  await api.ensureDiagramController().remove();
  assert.equal(removeDiagramCalls, 1);
  assert.equal(sandbox.config.general.sykiDiagramEnabled, false, 'diagramController.remove must reset sykiDiagramEnabled');
  assert.ok(saveConfigCalls >= 1, 'diagramController.remove persists reset config');
  assert.equal(diagCb.disabled, true);
  assert.equal(diagCb.checked, false);
  assert.equal(diagCb.getAttribute('aria-describedby'), 'diagram-enable-install-cue');
  assert.equal(diagCue.classList.contains('hidden'), false);

  // 12c. #btn-diagram-install disabled with busy note while liteDownloading is true, and re-enables on cancel/finish
  await api.ensureLiteController().startInstall();
  assert.equal(sandbox.liteDownloading, true);
  assert.equal(liteProgress.classList.contains('hidden'), false, '#lite-local-progress must be visible while liteDownloading');
  assert.equal(liteProgress.value, 0);
  assert.equal(diagInstallBtn.disabled, true, '#btn-diagram-install must be disabled while liteDownloading');
  assert.equal(diagInstallBtn.getAttribute('aria-describedby'), 'diagram-local-busy-note');
  assert.equal(diagBusyNote.classList.contains('hidden'), false, 'busy note must be visible while liteDownloading');

  // Lite runtime and model progress update #lite-local-progress and Ask Bar with localized stage labels (no raw filenames)
  sandbox.liteInstallFromAskBar = true;
  inlineLiteCalls = [];
  win.__onLiteInstall(sandbox.liteInstallReqId, 'runtime', 'progress', 12 * 1024 * 1024, 24 * 1024 * 1024, 'llama-server.exe');
  assert.equal(liteProgress.value, 50);
  assert.equal(liteStatus.textContent, `${enDict.localStageRuntime} (50% — 12.0 MB / 24.0 MB)`);
  assert.ok(!liteStatus.textContent.includes('llama-server.exe'), 'lite progress must not expose raw runtime filename');
  assert.equal(inlineLiteCalls[inlineLiteCalls.length - 1].pct, 50);
  assert.equal(inlineLiteCalls[inlineLiteCalls.length - 1].statusText, liteStatus.textContent);

  win.__onLiteInstall(sandbox.liteInstallReqId, 'model', 'progress', 512 * 1024 * 1024, 1024 * 1024 * 1024, 'syki-lite-qwen35-2b-edama-Q4_K_M.gguf');
  assert.equal(liteProgress.value, 50);
  assert.equal(liteStatus.textContent, `${enDict.localStageModel} (50% — 512.0 MB / 1024.0 MB)`);
  assert.ok(!liteStatus.textContent.includes('.gguf'), 'lite progress must not expose raw .gguf filename');
  assert.equal(inlineLiteCalls[inlineLiteCalls.length - 1].statusText, liteStatus.textContent);
  sandbox.liteInstallFromAskBar = false;

  // Ask Bar diagram install also shows inline busy notice instead of returning silently
  await api.startDiagramInstallFromAskBar();
  assert.equal(sandbox.inlinePromptDiagramStatus.textContent, enDict.sykiDiagramBusyWaitLite);

  // Cancel lite download -> re-enables #btn-diagram-install, hides busy note, hides & resets #lite-local-progress
  win.__onLiteInstall(sandbox.liteInstallReqId, 'model', 'canceled', 0, 0, '');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sandbox.liteDownloading, false);
  assert.equal(liteProgress.classList.contains('hidden'), true, '#lite-local-progress must hide on cancel');
  assert.equal(liteProgress.value, 0, '#lite-local-progress must reset to 0 on cancel');
  assert.equal(diagInstallBtn.disabled, false, '#btn-diagram-install must re-enable after lite download cancels');
  assert.equal(diagInstallBtn.getAttribute('aria-describedby'), null);
  assert.equal(diagBusyNote.classList.contains('hidden'), true, 'busy note must hide after lite download cancels');

  // Lite completion hides #lite-local-progress and displays localized installed message without raw .gguf filename
  await api.ensureLiteController().startInstall();
  statusState.installed = true;
  statusState.anyModelInstalled = true;
  statusState.v8_2Installed = true;
  win.__onLiteInstall(sandbox.liteInstallReqId, 'done', 'completed', 100, 100, 'syki-lite-qwen35-2b-edama-Q4_K_M.gguf');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(liteProgress.classList.contains('hidden'), true, '#lite-local-progress must hide on completion');
  assert.equal(liteProgress.value, 0);
  assert.equal(liteStatus.textContent, enDict.liteStatusInstalled);
  assert.ok(!liteStatus.textContent.includes('.gguf'), 'lite completion status must not expose .gguf filename');

  // Diagram download updates #diagram-local-progress and Ask Bar with localized stage labels + bytes
  await api.startDiagramInstallFromAskBar();
  assert.equal(diagProgress.classList.contains('hidden'), false, '#diagram-local-progress must be visible while diagramDownloading');
  assert.equal(diagProgress.value, 0);
  win.__onLiteInstall(sandbox.diagramInstallReqId, 'model', 'progress', 255 * 1024 * 1024, 510 * 1024 * 1024, 'syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf');
  assert.equal(diagProgress.value, 50);
  assert.equal(diagStatus.textContent, `${enDict.localStageModel} (50% — 255.0 MB / 510.0 MB)`);
  assert.equal(sandbox.inlinePromptDiagramStatus.textContent, diagStatus.textContent);
  assert.equal(sandbox.inlinePromptDiagramBar.value, 50);
  win.__onLiteInstall(sandbox.diagramInstallReqId, 'done', 'completed', 510 * 1024 * 1024, 510 * 1024 * 1024, 'syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(diagProgress.classList.contains('hidden'), true, '#diagram-local-progress must hide on completion');
  assert.equal(diagProgress.value, 0);

  // 12c2. Active cascadeDownloading disables lite and diagram install buttons and blocks concurrent installs
  statusState.diagramInstalled = false;
  statusState.v8MiniInstalled = false;
  statusState.v8_2Installed = false;
  await api.refreshDiagramLocalUi();
  await api.refreshLiteLocalUi();
  await api.refreshCascadeModelsUi();
  assert.equal(cascadeBox.classList.contains('hidden'), false);
  const callsBeforeCascade = installLiteCalls.length;
  await api.ensureCascadeModelController().startInstallMissing();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(installLiteCalls.length, callsBeforeCascade + 1, 'cascade download starts');
  assert.equal(liteInstallBtn.disabled, true, '#btn-lite-install must be disabled while cascadeDownloading');
  assert.equal(sandbox.btnAiChoiceLite.disabled, true, 'btnAiChoiceLite must be disabled while cascadeDownloading');
  assert.equal(diagInstallBtn.disabled, true, '#btn-diagram-install must be disabled while cascadeDownloading');
  assert.equal(diagBusyNote.classList.contains('hidden'), false, 'diagram busy note must be visible while cascadeDownloading');

  await api.ensureLiteController().startInstall();
  await api.ensureDiagramController().startInstall();
  assert.equal(installLiteCalls.length, callsBeforeCascade + 1, 'lite and diagram installs must be blocked while cascadeDownloading');

  const activeCascadeReqId = api.ensureCascadeModelController().getState().activeReqId;
  win.__onLiteInstall(activeCascadeReqId, 'model', 'canceled', 0, 0, '');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(liteInstallBtn.disabled, false, '#btn-lite-install re-enables after cascade download stops');
  assert.equal(sandbox.btnAiChoiceLite.disabled, false, 'btnAiChoiceLite re-enables after cascade download stops');
  assert.equal(diagInstallBtn.disabled, false, '#btn-diagram-install re-enables after cascade download stops');
  assert.equal(diagBusyNote.classList.contains('hidden'), true, 'diagram busy note hides after cascade download stops');

  // 12c3. Canonical status contract in Settings applyStatus (clean v8.2, clean syki-small, partial install without runtime, uninstalled macOS)
  statusState = {
    installed: true,
    anyModelInstalled: true,
    runtimeInstalled: true,
    v8_2Installed: true,
    smallInstalled: false,
    v8MiniInstalled: false,
    diagramInstalled: false,
  };
  await api.refreshLiteLocalUi();
  assert.equal(liteStatus.textContent, enDict.liteStatusInstalled, 'clean v8.2 install shows installed status');
  assert.equal(liteStatus.classList.contains('is-installed'), true);
  assert.equal(liteRemoveBtn.classList.contains('hidden'), false, 'clean v8.2 install shows remove button');

  statusState = {
    installed: true,
    anyModelInstalled: true,
    runtimeInstalled: true,
    v8_2Installed: false,
    smallInstalled: true,
    v8MiniInstalled: false,
    diagramInstalled: false,
  };
  await api.refreshLiteLocalUi();
  assert.equal(liteStatus.textContent, enDict.liteStatusInstalled, 'clean syki-small install shows installed status');
  assert.equal(liteStatus.classList.contains('is-installed'), true);
  assert.equal(liteRemoveBtn.classList.contains('hidden'), false, 'clean syki-small install shows remove button');

  statusState = {
    installed: false,
    anyModelInstalled: true,
    runtimeInstalled: false,
    v8_2Installed: true,
    smallInstalled: false,
    v8MiniInstalled: false,
    diagramInstalled: false,
  };
  await api.refreshLiteLocalUi();
  assert.equal(liteStatus.textContent, enDict.liteStatusMissing, 'partial install without runtime shows missing status');
  assert.equal(liteStatus.classList.contains('is-installed'), false);
  assert.equal(liteRemoveBtn.classList.contains('hidden'), false, 'partial install without runtime still shows remove button');

  statusState = {
    installed: false,
    anyModelInstalled: false,
    runtimeInstalled: false,
    v8_2Installed: false,
    smallInstalled: false,
    v8MiniInstalled: false,
    diagramInstalled: false,
  };
  await api.refreshLiteLocalUi();
  assert.equal(liteStatus.textContent, enDict.liteStatusMissing, 'clean uninstalled macOS payload shows missing status');
  assert.equal(liteStatus.classList.contains('is-installed'), false);
  assert.equal(liteRemoveBtn.classList.contains('hidden'), true, 'clean uninstalled macOS payload hides remove button');

  // 12c4. Active diagramDownloading disables lite, Ask-bar lite choice, and cascade install buttons, blocks concurrent starts, and re-enables on terminal/start-error
  const cascadeInstallBtn = doc.getElementById('btn-cascade-install-missing');
  const callsBeforeDiagramLock = installLiteCalls.length;
  await api.ensureDiagramController().startInstall();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sandbox.diagramDownloading, true);
  assert.equal(installLiteCalls.length, callsBeforeDiagramLock + 1, 'diagram download starts');
  assert.equal(liteInstallBtn.disabled, true, '#btn-lite-install must be disabled while diagramDownloading');
  assert.equal(sandbox.btnAiChoiceLite.disabled, true, 'btnAiChoiceLite must be disabled while diagramDownloading');
  assert.equal(cascadeInstallBtn.disabled, true, '#btn-cascade-install-missing must be disabled while diagramDownloading');

  await api.ensureLiteController().startInstall();
  await api.ensureCascadeModelController().startInstallMissing();
  assert.equal(installLiteCalls.length, callsBeforeDiagramLock + 1, 'lite and cascade installs must be blocked while diagramDownloading');

  // Refresh error on liteController while diagramDownloading keeps buttons disabled
  const origGetLiteStatus = win.backend.getLiteStatus;
  win.backend.getLiteStatus = async () => { throw new Error('temporary status failure'); };
  await api.refreshLiteLocalUi();
  assert.equal(liteInstallBtn.disabled, true, '#btn-lite-install stays disabled on refresh error while diagramDownloading');
  assert.equal(sandbox.btnAiChoiceLite.disabled, true, 'btnAiChoiceLite stays disabled on refresh error while diagramDownloading');
  win.backend.getLiteStatus = origGetLiteStatus;

  // Terminal completion on diagram download re-enables sibling buttons via afterTerminal
  win.__onLiteInstall(sandbox.diagramInstallReqId, 'model', 'canceled', 0, 0, '');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sandbox.diagramDownloading, false);
  assert.equal(liteInstallBtn.disabled, false, '#btn-lite-install re-enables after diagram download cancels');
  assert.equal(sandbox.btnAiChoiceLite.disabled, false, 'btnAiChoiceLite re-enables after diagram download cancels');
  assert.equal(cascadeInstallBtn.disabled, false, '#btn-cascade-install-missing re-enables after diagram download cancels');

  // Start error on diagram download also refreshes and re-enables sibling buttons
  const origInstallLiteAsync = win.backend.installLiteAsync;
  win.backend.installLiteAsync = async () => { throw new Error('spawn failed'); };
  await api.ensureDiagramController().startInstall();
  await new Promise((r) => setTimeout(r, 0));
  win.backend.installLiteAsync = origInstallLiteAsync;
  assert.equal(sandbox.diagramDownloading, false);
  assert.equal(liteInstallBtn.disabled, false, '#btn-lite-install stays enabled after diagram start error');
  assert.equal(sandbox.btnAiChoiceLite.disabled, false, 'btnAiChoiceLite stays enabled after diagram start error');
  assert.equal(cascadeInstallBtn.disabled, false, '#btn-cascade-install-missing stays enabled after diagram start error');

  // 12d. Defensive routing check exists in Ask bar and convertSelectionToMermaid
  const llmSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');
  assert.match(llmSrc, /wantsSykiDiagram\s*&&\s*(?:S\.)?diagramModelInstalled\s*===\s*true/);
  assert.match(appSrc, /(?:S\.)?diagramModelInstalled\s*===\s*true\s*&&\s*saveSykiDiagramCb\.checked\s*&&\s*!saveSykiDiagramCb\.disabled/);
  assert.equal(typeof SD.DEGRAM_MERMAID_SYSTEM_PROMPT, 'string');
  assert.ok(SD.DEGRAM_MERMAID_SYSTEM_PROMPT.includes('Mermaid 11 diagram'), 'DEGRAM_MERMAID_SYSTEM_PROMPT must be exported from lazy syki_diagram.js');
  const mainAppSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(mainAppSrc, /window\.SykiDiagram\s*&&\s*window\.SykiDiagram\.DEGRAM_MERMAID_SYSTEM_PROMPT/);

  // 13. v3 pinned model constants, unified system prompt, and Rust catalog parity
  assert.equal(SD.SYKI_DIAGRAM_MODEL_FILE, 'syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf');
  assert.equal(
    SD.SYKI_DIAGRAM_MODEL_URL,
    'https://huggingface.co/youshinh/syki-diagram/resolve/main/syki-diagram-v3-qwen35-0.8b-Q4_K_M.gguf'
  );
  assert.equal(
    SD.SYKI_DIAGRAM_MODEL_SHA256,
    '43eb2e5df91e722ecc9bd6b82159aec9059dbad79a2005ce6fe6c6a8527ef6b7'
  );
  assert.equal(SD.SYKI_DIAGRAM_MODEL_SIZE, 534701728);
  assert.equal(
    SD.SYKI_DIAGRAM_SYSTEM_PROMPT,
    'あなたは文書構造化専用モデルです。入力文書の内容に応じた図・表、または指示に従って修正した図・表を、syki-dsl v1形式(@F/@S/@T/@C/@Q/@E/@M/@G/@B)のみで出力してください。説明文やコードフェンスは不要です。'
  );
  const rustCatalogSrc = fs.readFileSync(
    path.join(__dirname, '..', '..', 'crates', 'syki-core', 'src', 'local_models.rs'),
    'utf8'
  );
  assert.ok(rustCatalogSrc.includes(SD.SYKI_DIAGRAM_MODEL_FILE), 'Rust local_models.rs must pin v3 filename');
  assert.ok(rustCatalogSrc.includes(SD.SYKI_DIAGRAM_MODEL_SHA256), 'Rust local_models.rs must pin v3 SHA-256');

  // 14. ADR-001 Edit prompt assembly & execution plan
  const baseDsl = [
    '@F 認証フロー',
    '  入力 > 検証',
    '  検証 > 完了'
  ].join('\n');
  const editPromptWithSource = SD.buildEditInput({
    currentDsl: '```syki-dsl\n' + baseDsl + '\n```',
    instruction: '二段階認証ステップを追加して',
    sourceText: 'ユーザーはパスワード入力後に二段階認証を行う。'
  });
  assert.equal(
    editPromptWithSource,
    [
      '[EDIT]',
      '[CURRENT_DSL]',
      baseDsl,
      '[INSTRUCTION]',
      '二段階認証ステップを追加して',
      '[SOURCE]',
      'ユーザーはパスワード入力後に二段階認証を行う。'
    ].join('\n')
  );

  const editPromptNoSource = SD.buildEditInput({
    currentDsl: baseDsl,
    instruction: '完了をログイン成功にリネームして',
    sourceText: '   '
  });
  assert.equal(
    editPromptNoSource,
    [
      '[EDIT]',
      '[CURRENT_DSL]',
      baseDsl,
      '[INSTRUCTION]',
      '完了をログイン成功にリネームして'
    ].join('\n')
  );
  assert.ok(!editPromptNoSource.includes('[SOURCE]'), '[SOURCE] section must be omitted when empty');

  assert.equal(SD.buildEditExecutionPlan({ currentDsl: '', instruction: '修正' }).ok, false);
  assert.equal(SD.buildEditExecutionPlan({ currentDsl: baseDsl, instruction: '   ' }).ok, false);

  const editPlan = SD.buildEditExecutionPlan({
    currentDsl: baseDsl,
    instruction: 'エラー分岐を追加',
    sourceText: '認証失敗時はエラーを返す',
    flowDirection: 'LR'
  });
  assert.equal(editPlan.ok, true);
  assert.equal(editPlan.mode, 'syki-diagram-edit');
  assert.equal(editPlan.forced, true);
  assert.equal(editPlan.cfg.provider, 'syki-diagram');
  assert.equal(editPlan.cfg.baseUrl, 'syki-diagram://local');
  assert.equal(editPlan.cfg.model, 'syki-diagram');
  assert.equal(editPlan.cfg.temperature, 0.0);
  assert.equal(editPlan.cfg.systemPrompt, SD.SYKI_DIAGRAM_SYSTEM_PROMPT);
  assert.equal(editPlan.flowDirection, 'LR');
  assert.ok(editPlan.prompt.startsWith('[EDIT]\n[CURRENT_DSL]\n'));

  // 15. Fail-safe edit compilation, per-tab DSL store, and SykiDslStreamParser parity
  const updatedDsl = [
    '@F 認証フロー',
    '  入力 > 検証',
    '  検証 > ?有効か',
    '  ?有効か > 完了 | OK',
    '  ?有効か > エラー | NG'
  ].join('\n');
  const editOk = SD.compileEditOutput(updatedDsl, { previousDsl: baseDsl, flowDirection: 'TD' });
  assert.equal(editOk.ok, true);
  assert.equal(editOk.fallbackKept, false);
  assert.equal(editOk.dsl, updatedDsl);
  assert.equal(editOk.preservedDsl, updatedDsl);
  assert.ok(editOk.markdown.includes('```mermaid'));

  const editFail = SD.compileEditOutput('すみません、修正できませんでした。', { previousDsl: baseDsl });
  assert.equal(editFail.ok, false);
  assert.equal(editFail.fallbackKept, true);
  assert.equal(editFail.dsl, baseDsl, 'original DSL must be preserved on compile error');
  assert.equal(editFail.preservedDsl, baseDsl);
  assert.equal(editFail.markdown, '');

  SD.resetDiagramStore();
  const initialCompiled = SD.compileOutput(baseDsl, { flowDirection: 'TD' });
  assert.equal(initialCompiled.ok, true);
  const stored = SD.rememberDiagramEntry('tab-edit-1', {
    dsl: initialCompiled.dsl,
    markdown: initialCompiled.markdown,
    blocks: initialCompiled.blocks,
    sourceText: '元ドキュメント本文'
  });
  assert.ok(stored && stored.id);
  assert.equal(stored.title, '認証フロー');
  assert.equal(stored.sourceText, '元ドキュメント本文');
  const mermaidBlockSrc = initialCompiled.blocks[0].content;
  assert.equal(SD.findDiagramByMermaid('tab-edit-1', mermaidBlockSrc).id, stored.id);
  // Lookup still succeeds after preview direction rewrite (TD -> LR)
  const rewrittenLr = mermaidBlockSrc.replace('flowchart TD', 'flowchart LR');
  assert.equal(SD.findDiagramByMermaid('tab-edit-1', rewrittenLr).id, stored.id);
  assert.equal(SD.findDiagramByMarkdown('tab-edit-1', initialCompiled.markdown).id, stored.id);

  // In-place update preserves original sourceText when omitted
  const storedAfterEdit = SD.rememberDiagramEntry('tab-edit-1', {
    id: stored.id,
    dsl: editOk.dsl,
    markdown: editOk.markdown,
    blocks: editOk.blocks
  });
  assert.equal(storedAfterEdit.id, stored.id);
  assert.equal(storedAfterEdit.dsl, updatedDsl);
  assert.equal(storedAfterEdit.sourceText, '元ドキュメント本文');
  SD.clearDiagramEntries('tab-edit-1');
  assert.equal(SD.getDiagramEntry('tab-edit-1', stored.id), null);

  // SykiDslStreamParser parity with syki-diagram v3 ref
  assert.equal(typeof Compiler.SykiDslStreamParser, 'function');
  const streamedBlocks = [];
  const streamParser = new Compiler.SykiDslStreamParser((b) => streamedBlocks.push(b));
  streamParser.pushChunk('@F ストリーム図\n  A > B\n@B ');
  streamParser.pushChunk('比較表\n  項目 | 値\n  速度 | 高速');
  streamParser.flush();
  assert.equal(streamedBlocks.length, 2);
  assert.equal(streamedBlocks[0].kind, 'F');
  assert.equal(streamedBlocks[1].kind, 'B');

  // 16. Wiring contract: Edit mode hooks exist in deferred_llm_bars.js, app.js, deferred_preview.js, deferred_settings_help.js
  assert.match(llmSrc, /prepareDiagramTask\(/);
  assert.match(llmSrc, /finalizeDiagramResult\(/);
  assert.match(mainAppSrc, /attachEditAction/);
  assert.match(appSrc, /sykiDiagramEditPlaceholder/);
  assert.match(appSrc, /sykiDiagramEditScopeHint/);
  const previewSrc = fs.readFileSync(path.join(__dirname, 'deferred_preview.js'), 'utf8');
  assert.match(previewSrc, /buildMermaidCardActions\(container,\s*diagramCode,\s*tabObj\s*&&\s*tabObj\.id\)/);

  // Test prepareDiagramTask & finalizeDiagramResult directly (in-place update + fail-safe preservation)
  SD.resetDiagramStore();
  const genRes = SD.finalizeDiagramResult({
    tabId: 'tab-rt-1',
    rawOutput: baseDsl,
    isEdit: false,
    sourceText: '元テキスト',
    flowDirection: 'TD'
  });
  assert.equal(genRes.ok, true);
  const trackedRt = SD.findDiagramByMarkdown('tab-rt-1', genRes.markdown);
  assert.ok(trackedRt && trackedRt.id);
  const prepEdit = SD.prepareDiagramTask({
    tabId: 'tab-rt-1',
    ctx: { diagramEdit: trackedRt },
    rawInstruction: 'エラー分岐を追加',
    liveText: '前文\n\n' + genRes.markdown + '\n\n後文',
    flowDirection: 'TD'
  });
  assert.equal(prepEdit.ok, true);
  assert.equal(prepEdit.isEdit, true);
  assert.ok(prepEdit.replaceRange && prepEdit.cancelReplacement === genRes.markdown);
  const failEdit = SD.finalizeDiagramResult({
    tabId: 'tab-rt-1',
    rawOutput: 'invalid output without dsl',
    isEdit: true,
    entryId: trackedRt.id,
    previousDsl: trackedRt.dsl,
    sourceText: trackedRt.sourceText,
    flowDirection: 'TD'
  });
  assert.equal(failEdit.ok, false);
  assert.equal(SD.getDiagramEntry('tab-rt-1', trackedRt.id).dsl, baseDsl, 'stored DSL unchanged on edit error');
  const okEdit = SD.finalizeDiagramResult({
    tabId: 'tab-rt-1',
    rawOutput: updatedDsl,
    isEdit: true,
    entryId: trackedRt.id,
    previousDsl: trackedRt.dsl,
    sourceText: trackedRt.sourceText,
    flowDirection: 'TD'
  });
  assert.equal(okEdit.ok, true);
  assert.equal(SD.getDiagramEntry('tab-rt-1', trackedRt.id).dsl, updatedDsl);
  assert.equal(SD.getDiagramEntry('tab-rt-1', trackedRt.id).sourceText, '元テキスト');

  // 17. Edit regressions: the diagram on screen is the one replaced, and a cut-off answer never replaces it
  const mermaidOf = (md, n = 0) => [...md.matchAll(/```mermaid\r?\n([\s\S]*?)\r?\n```/g)][n][1];
  // Same call the preview card makes; returns the entry the Edit button would open, or null when no button is shown.
  const editButton = (tab, src) => {
    let opened = null;
    const actions = SD.attachEditAction({}, tab, src, (o) => { opened = o.diagramEdit; }, (k) => k);
    if (!actions.onEdit) return null;
    actions.onEdit();
    return opened;
  };
  const prepFor = (tab, entry, liveText) => SD.prepareDiagramTask({
    tabId: tab, ctx: { diagramEdit: entry }, rawInstruction: '分岐を追加', liveText, flowDirection: 'TD'
  });
  const editWith = (tab, entry, raw) => SD.finalizeDiagramResult({
    tabId: tab, rawOutput: raw, isEdit: true, entryId: entry.id, previousDsl: entry.dsl,
    previousMarkdown: entry.markdown, sourceText: entry.sourceText, flowDirection: 'TD'
  });

  // 17a. A heading renamed by hand: the Edit button still finds the diagram, and the edit replaces that block in place.
  SD.resetDiagramStore();
  const genA = SD.finalizeDiagramResult({ tabId: 'tab-renamed', rawOutput: baseDsl, isEdit: false, sourceText: '元', flowDirection: 'TD' });
  const renamedNote = '前文\n\n' + genA.markdown.replace('### 認証フロー', '### ログインの流れ') + '\n\n後文';
  const renamedBtn = editButton('tab-renamed', mermaidOf(renamedNote));
  assert.ok(renamedBtn, 'a renamed heading keeps the Edit button');
  const renamedPrep = prepFor('tab-renamed', renamedBtn, renamedNote);
  assert.ok(renamedPrep.replaceRange, 'a renamed heading still gives a replacement range');
  assert.equal(renamedNote.slice(renamedPrep.replaceRange.start, renamedPrep.replaceRange.end),
    genA.markdown.replace('### 認証フロー', '### ログインの流れ'));
  assert.equal(renamedPrep.cancelReplacement, renamedNote.slice(renamedPrep.replaceRange.start, renamedPrep.replaceRange.end));

  // 17b. One block of a two-block answer deleted: editing the remaining block replaces it, under its own title.
  SD.resetDiagramStore();
  const genB = SD.finalizeDiagramResult({
    tabId: 'tab-sibling', rawOutput: baseDsl + '\n@S 通信\n  客 > 店 | 注文\n  店 > 客 | 受領',
    isEdit: false, sourceText: '元', flowDirection: 'TD'
  });
  assert.equal(genB.blocks.length, 2);
  const siblingNote = genB.markdown.slice(genB.markdown.indexOf('### 通信'));
  const siblingBtn = editButton('tab-sibling', mermaidOf(siblingNote));
  assert.ok(siblingBtn, 'the remaining block keeps the Edit button');
  assert.equal(siblingBtn.title, '通信', 'the Edit target is the block that was clicked');
  const siblingPrep = prepFor('tab-sibling', siblingBtn, '前文\n\n' + siblingNote);
  assert.ok(siblingPrep.replaceRange, 'the remaining block still gives a replacement range');
  assert.equal(('前文\n\n' + siblingNote).slice(siblingPrep.replaceRange.start, siblingPrep.replaceRange.end), siblingNote);
  assert.ok(siblingPrep.prompt.includes('@S 通信'), 'the edit prompt carries the clicked diagram');
  assert.ok(!siblingPrep.prompt.includes('@F 認証フロー'), 'the edit prompt leaves out the diagram that was deleted');
  const bothBtn = editButton('tab-sibling', mermaidOf(genB.markdown, 1));
  const bothPrep = prepFor('tab-sibling', bothBtn, genB.markdown);
  assert.ok(bothPrep.prompt.includes('@F 認証フロー') && bothPrep.prompt.includes('@S 通信'), 'with both diagrams still in the note, the edit sees the whole answer');
  assert.equal(genB.markdown.slice(bothPrep.replaceRange.start, bothPrep.replaceRange.end), genB.markdown);

  // 17c. The diagram is gone from the note: the edit stops instead of inserting a second diagram.
  const gonePrep = prepFor('tab-sibling', siblingBtn, '図を消したノート');
  assert.equal(gonePrep.ok, false);
  assert.equal(gonePrep.reason, 'diagram_not_found');

  // 17d. CRLF notes: the range covers the block as it is stored, carriage returns included.
  SD.resetDiagramStore();
  const genD = SD.finalizeDiagramResult({ tabId: 'tab-crlf', rawOutput: baseDsl, isEdit: false, sourceText: '元', flowDirection: 'TD' });
  const crlfNote = ('前文\n\n' + genD.markdown + '\n\n後文').replace(/\n/g, '\r\n');
  const crlfPrep = prepFor('tab-crlf', editButton('tab-crlf', mermaidOf(genD.markdown)), crlfNote);
  assert.ok(crlfPrep.replaceRange, 'a CRLF note gives a replacement range');
  assert.equal(crlfNote.slice(crlfPrep.replaceRange.start, crlfPrep.replaceRange.end), genD.markdown.replace(/\n/g, '\r\n'));

  // 17e. After an edit, Ctrl+Z brings the old diagram back: its Edit button returns and edits the old version.
  SD.resetDiagramStore();
  const genE = SD.finalizeDiagramResult({ tabId: 'tab-undo', rawOutput: baseDsl, isEdit: false, sourceText: '元', flowDirection: 'TD' });
  const undoBtn = editButton('tab-undo', mermaidOf(genE.markdown));
  const undoEdit = editWith('tab-undo', undoBtn, updatedDsl);
  assert.equal(undoEdit.ok, true);
  assert.ok(editButton('tab-undo', mermaidOf(undoEdit.markdown)), 'the edited diagram keeps its Edit button');
  const restoredBtn = editButton('tab-undo', mermaidOf(genE.markdown));
  assert.ok(restoredBtn, 'the diagram restored by undo gets its Edit button back');
  assert.equal(restoredBtn.dsl, baseDsl, 'editing the restored diagram starts from the restored DSL');
  assert.equal(restoredBtn.markdown, genE.markdown);
  const restoredPrep = prepFor('tab-undo', restoredBtn, genE.markdown);
  assert.ok(restoredPrep.replaceRange && restoredPrep.prompt.includes(baseDsl));
  // Editing the restored diagram again replaces the current version in the history, not the undone one.
  assert.equal(editWith('tab-undo', restoredBtn, updatedDsl).ok, true);
  assert.equal(SD.getDiagramEntry('tab-undo', restoredBtn.id).dsl, updatedDsl);
  assert.ok(editButton('tab-undo', mermaidOf(genE.markdown)), 'the older version stays editable after the second edit');

  // 17f. An answer cut off at the token limit compiles to a smaller diagram; the edit must refuse it.
  SD.resetDiagramStore();
  const bigDsl = '@F 処理\n' + Array.from({ length: 10 }, (_, i) => `  手順${i + 1} > 手順${i + 2}`).join('\n');
  const genF = SD.finalizeDiagramResult({ tabId: 'tab-cut', rawOutput: bigDsl, isEdit: false, sourceText: '元', flowDirection: 'TD' });
  const cutBtn = editButton('tab-cut', mermaidOf(genF.markdown));
  const cutEdit = editWith('tab-cut', cutBtn, bigDsl.slice(0, Math.floor(bigDsl.length * 0.45)));
  assert.equal(cutEdit.ok, false, 'a cut-off edit answer is refused');
  assert.ok(cutEdit.warnings.includes('edit_output_incomplete'));
  assert.equal(SD.getDiagramEntry('tab-cut', cutBtn.id).dsl, bigDsl, 'the stored DSL is unchanged after a refused edit');
  // A line the compiler cannot read is refused as well, even when the rest compiles.
  const badLineEdit = editWith('tab-cut', cutBtn, bigDsl + '\n  これは辺ではない');
  assert.equal(badLineEdit.ok, false);
  assert.equal(SD.getDiagramEntry('tab-cut', cutBtn.id).dsl, bigDsl);

  // 17g. Wiring: a missing diagram stops the request with a message, and "Ask AI instead" puts an edited diagram back.
  assert.match(llmSrc, /diagram_not_found/);
  assert.match(llmSrc, /sykiDiagramErrCompile/);
  assert.match(llmSrc, /applyAnchorReplacement\(curTab\.id, landedDiagramText, diagEdit \? cancelReplacement : '', baseline\)/);

  console.log('syki_diagram tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
