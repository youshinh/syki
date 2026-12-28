// Split-pane targeting regression tests for frontend/js/app.js.
// Verifies paired { editor, tab, previewPane } resolution across Mermaid, AI image/prompt,
// PNG export, ambient context, terminal summary, and side-preview relative link handlers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

const FN_SOURCES = [
  'function getTab(',
  'function getActiveEditor(',
  'function getActiveTab(',
  'function getActivePaneTarget(',
  'function getTabIdForEditor(',
  'function insertCancellableLLMAnchor(',
  'async function convertSelectionToMermaid(',
  'function extractMermaidAtCursor(',
  'async function generateImageFromMermaid(',
  'async function generateImagePromptFromMermaid(',
  'async function renderMermaidToImage(',
  'function triggerAmbientContextImmediate(',
  'function summarizeTerminalOutputToLeftNote(',
  'async function copyAsRichText(',
  'function insertTransientLlmAnchor(',
  'async function triggerAICorrection(',
  'async function triggerClipboardImageOCR(',
  'function updateStatusBar(',
  'function exitPrimaryPreviewForSplit(',
  'function activateSecondarySplitPane(',
  'async function prepareSecondaryPane(',
  'async function openAgentPane('
].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

function makeEditor(value, selStart = 0, selEnd = 0) {
  return {
    value,
    selectionStart: selStart,
    selectionEnd: selEnd,
    setSelectionRange(s, e) {
      this.selectionStart = s;
      this.selectionEnd = e;
    }
  };
}

function makePreviewPane(mermaidSrc) {
  return {
    classList: createMockClassList(),
    querySelector(sel) {
      if (sel === '[data-mermaid-src]' && mermaidSrc) {
        return { dataset: { mermaidSrc } };
      }
      return null;
    }
  };
}

function createSplitHarness(opts = {}) {
  const tabA = Object.assign({
    id: 'tab-a',
    title: 'Note A',
    path: 'C:\\notes\\alpha\\note-a.md',
    content: 'Primary Note A content\n```mermaid\nflowchart TD\n  A1 --> A2\n```',
    isDirty: false
  }, opts.tabA || {});

  const tabB = Object.assign({
    id: 'tab-b',
    title: 'Note B',
    path: 'C:\\notes\\beta\\note-b.md',
    content: 'Secondary Note B content\n```mermaid\nflowchart LR\n  B1 --> B2\n```',
    isDirty: false
  }, opts.tabB || {});

  const editorEl = makeEditor(
    opts.primaryValue !== undefined ? opts.primaryValue : tabA.content,
    opts.primarySelStart || 0,
    opts.primarySelEnd || 0
  );
  const editorSecondary = makeEditor(
    opts.secondaryValue !== undefined ? opts.secondaryValue : tabB.content,
    opts.secondarySelStart || 0,
    opts.secondarySelEnd || 0
  );
  const previewPane = makePreviewPane(opts.primaryPreviewMermaid || null);
  const secondaryPreviewPane = makePreviewPane(opts.secondaryPreviewMermaid || null);

  const calls = [];
  const pendingRequests = [];
  const dispatchedQueries = [];
  const generatedImages = [];
  const ambientChildren = [];
  const copiedRichText = [];
  const visionQueries = [];
  const statCursor = { textContent: '' };
  const statChars = { textContent: '' };
  const statSelection = {
    textContent: '',
    hidden: true,
    classList: createMockClassList(['hidden'], {
      onChange(set) { statSelection.hidden = set.has('hidden'); },
    }),
  };
  const statEncoding = { textContent: '' };

  const statAmbientContainer = {
    hidden: true,
    innerHTML: '',
    classList: createMockClassList(['hidden'], {
      onChange(set) { statAmbientContainer.hidden = set.has('hidden'); },
    }),
    contains(el) { return ambientChildren.includes(el); },
    appendChild(child) { ambientChildren.push(child); }
  };

  const sandboxWindow = {
    InfographicPrompt: {
      buildImagePrompt(src, content) {
        return { prompt: `IMG_PROMPT(${src}) | CONTENT(${content})` };
      },
      buildInfographicImagePrompt(src, content) {
        return `INFO_PROMPT(${src}) | CONTENT(${content})`;
      },
      buildMarkdownInfographicPrompt(src) {
        return `MD_PROMPT(${src})`;
      }
    },
    mermaid: {
      async render(id, code) {
        calls.push(['mermaid.render', code]);
        return { svg: `<svg>${code}</svg>` };
      }
    },
    FileAnchor: {
      encodeLinkTarget: (p) => p
    },
    backend: {
      queryLLMAsync: true,
      generateImageAsync(reqId, prompt, cfgJson, tabPath) {
        generatedImages.push({ reqId, prompt, tabPath });
      },
      queryVisionAsync(reqId, prompt, base64, mimeType, cfgJson) {
        visionQueries.push({ reqId, prompt, base64, mimeType, cfgJson });
      },
      async saveAsset(noteDir, ext, base64Data) {
        calls.push(['saveAsset', noteDir, ext]);
        return { RelPath: 'assets/diagram.png' };
      }
    }
  };

  const sandboxDocument = {
    activeElement: null,
    querySelector(sel) {
      if (sel === '[data-mermaid-src]') {
        return previewPane.querySelector(sel) || secondaryPreviewPane.querySelector(sel);
      }
      return null;
    },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        className: '',
        style: {},
        dataset: {},
        title: '',
        innerHTML: '',
        parentNode: null
      };
    },
    body: {
      appendChild(el) { el.parentNode = this; },
      removeChild(el) { el.parentNode = null; }
    }
  };

  const sandbox = {
    Object,
    Set,
    Math,
    Date,
    String,
    Boolean,
    JSON,
    console,
    setTimeout,
    window: sandboxWindow,
    document: sandboxDocument,
    tabs: opts.tabs || [tabA, tabB],
    isSplitMode: opts.isSplitMode !== undefined ? opts.isSplitMode : true,
    activePane: opts.activePane || 'secondary',
    secondaryViewMode: opts.secondaryViewMode || 'editor',
    activeTabId: opts.activeTabId !== undefined ? opts.activeTabId : tabA.id,
    secondaryTabId: opts.secondaryTabId !== undefined ? opts.secondaryTabId : tabB.id,
    isPreviewMode: Boolean(opts.isPreviewMode),
    cachedLineCount: 10,
    editorEl,
    editorSecondary,
    previewPane,
    secondaryPreviewPane,
    statAmbientContainer,
    statCursor,
    statChars,
    statSelection,
    statEncoding,
    lastLineCountText: null,
    lastLineCountStart: 0,
    lastLineCountVal: 0,
    lastStatCursorStr: '',
    lastStatusText: null,
    lastStatusCharCount: 0,
    lastStatCharsStr: '',
    lastStatSelStr: '',
    lastStatSelHidden: true,
    lastStatEncStr: '',
    workspaceNotes: opts.workspaceNotes || [],
    config: {
      general: { diagramDetail: 'balanced', diagramStyle: 'material', language: 'en' },
      text: { baseUrl: 'http://localhost:11434', apiKey: '' },
      image: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'test-key', model: 'gemini-test' },
      vision: { prompt: 'ocr' }
    },
    DEGRAM_MERMAID_SYSTEM_PROMPT: 'sys',
    async ensureFeature() {},
    clearGhostText() {},
    showMessage(msg) { calls.push(['showMessage', msg]); },
    t: (k, params) => (params ? `${k}:${JSON.stringify(params)}` : k),
    genReqId: (prefix) => `${prefix}1`,
    uniqueAnchorLabel: (_tabId, label) => label,
    escapeHtml: (s) => String(s),
    borrowedApiKey: () => '',
    async ensureSecondaryPaneHydrated() { return true; },
    async ensureMermaidLibraries() {},
    applyMermaidTone: () => 'dark',
    removeMermaidLeftovers() {},
    async rasterizeMermaidSvgToCanvas() {
      return { toDataURL: () => 'data:image/png;base64,AAAA' };
    },
    async writeCanvasPngToClipboard() { return true; },
    downloadCanvasAsPng() {},
    async ensureHtmlExport() {
      return {
        async copyRichTextToClipboard(html, text) {
          copiedRichText.push({ html, text });
          return true;
        }
      };
    },
    async renderMarkdownForExport(raw) {
      return `<p>${raw}</p>`;
    },
    trimmedSpan(text, start, end) {
      let s = start;
      let e = end;
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      return { start: s, end: e };
    },
    holdsWaitingAnchor: () => false,
    visionTargetLabel: () => 'Vision',
    visionPromptWithNoText: (p) => p || 'ocr',
    async convertBlobToBase64() {
      return { base64: 'QUFB', mimeType: 'image/png' };
    },
    async getClipboardImage() {
      return { base64: 'QUFB', mimeType: 'image/png' };
    },
    countNewlines(text, upTo) {
      const slice = upTo !== undefined ? text.slice(0, upTo) : text;
      let n = 0;
      for (let i = 0; i < slice.length; i++) if (slice[i] === '\n') n++;
      return n;
    },
    countNewlinesRange(text, from, to) {
      let n = 0;
      for (let i = from; i < to; i++) if (text[i] === '\n') n++;
      return n;
    },
    countChars(text) {
      return Array.from(text).length;
    },
    secondaryPaneSeq: 0,
    workspaceEl: { classList: createMockClassList() },
    secondaryPane: { classList: createMockClassList() },
    paneResizer: { classList: createMockClassList() },
    btnToggleSplit: { classList: createMockClassList() },
    btnTogglePreview: { classList: createMockClassList() },
    editorPane: { classList: createMockClassList() },
    secondaryEditorPane: { classList: createMockClassList() },
    secondaryAgentPane: { classList: createMockClassList() },
    applyViewMode() { calls.push(['applyViewMode']); },
    updateSecondaryPane() { calls.push(['updateSecondaryPane']); },
    updatePaneFocusClasses() { calls.push(['updatePaneFocusClasses']); },
    ensureAgentBridge() {},
    ensureAgentController: () => ({ async openPane() { calls.push(['agent.openPane']); } }),
    async getNoteDir(tab) {
      return tab && tab.path ? tab.path.replace(/[\\/][^\\/]+$/, '') : '';
    },
    insertTextWithUndo(text, targetEditor) {
      const target = targetEditor || sandbox.getActiveEditor();
      calls.push(['insertTextWithUndo', target === editorSecondary ? 'secondary' : 'primary', text]);
      const before = target.value.slice(0, target.selectionStart);
      const after = target.value.slice(target.selectionEnd);
      target.value = before + text + after;
      const caret = target.selectionStart + text.length;
      target.selectionStart = caret;
      target.selectionEnd = caret;
    },
    mirrorEditorText(dst, src) {
      dst.value = src.value;
      calls.push(['mirrorEditorText', dst === editorSecondary ? 'secondary' : 'primary', src === editorSecondary ? 'secondary' : 'primary']);
    },
    renderTabs() { calls.push(['renderTabs']); },
    updateLineNumbers() { calls.push(['updateLineNumbers']); },
    updateSecondaryLineNumbers() { calls.push(['updateSecondaryLineNumbers']); },
    renderPreview() { calls.push(['renderPreview']); },
    renderSecondaryPreview() { calls.push(['renderSecondaryPreview']); },
    updateStatusBar() { calls.push(['updateStatusBar']); },
    registerPendingLLMRequest(reqId, info) {
      pendingRequests.push({ reqId, info: Object.assign({}, info) });
    },
    listCancellableRequest() {},
    updateLLMIndicator() {},
    async resolveRoutedTextModelAsync(optsArg) {
      return { prompt: optsArg.promptPayload, cfg: {} };
    },
    dispatchProtectedQueryLLM(reqId, prompt) {
      dispatchedQueries.push({ reqId, prompt });
    },
    async preparePromptWithPiiMaskAsync(prompt) {
      return { prompt, mappings: [] };
    },
    showPiiFailClosedNotice: (err) => ({ reason: String(err) })
  };

  sandbox.S = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${FN_SOURCES}\nObject.assign(this, { getActiveTab, getActiveEditor, getActivePaneTarget, extractMermaidAtCursor, convertSelectionToMermaid, generateImageFromMermaid, generateImagePromptFromMermaid, renderMermaidToImage, triggerAmbientContextImmediate, summarizeTerminalOutputToLeftNote, copyAsRichText, triggerAICorrection, triggerClipboardImageOCR, updateStatusBar, openAgentPane });`,
    sandbox
  );

  return {
    sandbox,
    tabA,
    tabB,
    editorEl,
    editorSecondary,
    calls,
    pendingRequests,
    dispatchedQueries,
    generatedImages,
    copiedRichText,
    visionQueries,
    statAmbientContainer,
    statCursor,
    statChars,
    statSelection,
    statEncoding,
    ambientChildren
  };
}

(async () => {
  console.log('=== Split-Pane Targeting Regression Tests ===');

  // 1. getActivePaneTarget pairs editor, tab, and previewPane consistently
  {
    const h = createSplitHarness({ isSplitMode: true, activePane: 'secondary', secondaryViewMode: 'editor' });
    const sec = h.sandbox.getActivePaneTarget();
    assert.equal(sec.pane, 'secondary');
    assert.strictEqual(sec.editor, h.editorSecondary);
    assert.strictEqual(sec.tab, h.tabB);
    assert.strictEqual(sec.previewPane, h.sandbox.secondaryPreviewPane);

    // When secondary pane is in preview mode (not editor), fall back to primary pair
    h.sandbox.secondaryViewMode = 'preview';
    const priFromPreview = h.sandbox.getActivePaneTarget();
    assert.equal(priFromPreview.pane, 'primary');
    assert.strictEqual(priFromPreview.editor, h.editorEl);
    assert.strictEqual(priFromPreview.tab, h.tabA);
    assert.strictEqual(priFromPreview.previewPane, h.sandbox.previewPane);
    assert.strictEqual(h.sandbox.getActiveTab(), h.tabA, 'getActiveTab must return primary tab during secondary preview focus');

    // When secondary pane is in agent mode, fall back to primary pair even with stale secondaryTabId
    h.sandbox.secondaryViewMode = 'agent';
    const priFromAgent = h.sandbox.getActivePaneTarget();
    assert.equal(priFromAgent.pane, 'primary');
    assert.strictEqual(priFromAgent.editor, h.editorEl);
    assert.strictEqual(priFromAgent.tab, h.tabA);
    assert.strictEqual(h.sandbox.getActiveTab(), h.tabA, 'getActiveTab must return primary tab during secondary agent focus');

    // When secondaryTabId does not exist, fall back to primary pair
    h.sandbox.secondaryViewMode = 'editor';
    h.sandbox.secondaryTabId = 'missing-tab';
    const priMissing = h.sandbox.getActivePaneTarget();
    assert.equal(priMissing.pane, 'primary');
    assert.strictEqual(priMissing.editor, h.editorEl);
    assert.strictEqual(priMissing.tab, h.tabA);
    assert.strictEqual(h.sandbox.getActiveTab(), h.tabA);
  }

  // 2. extractMermaidAtCursor(targetEditor) reads secondary editor without touching primary
  {
    const h = createSplitHarness();
    const code = h.sandbox.extractMermaidAtCursor(h.editorSecondary);
    assert.equal(code, 'flowchart LR\n  B1 --> B2');
    const codeDefault = h.sandbox.extractMermaidAtCursor();
    assert.equal(codeDefault, 'flowchart LR\n  B1 --> B2');
  }

  // 3. convertSelectionToMermaid in secondary pane reads/writes secondary only and preserves primary
  {
    const primaryBefore = 'Primary Note A untouched';
    const secondaryBefore = 'Alpha step -> Beta step -> Gamma step';
    const h = createSplitHarness({
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      secondarySelStart: 0,
      secondarySelEnd: secondaryBefore.length
    });

    await h.sandbox.convertSelectionToMermaid();
    await new Promise((r) => setImmediate(r));

    assert.equal(h.editorEl.value, primaryBefore, 'primary editor must remain untouched');
    assert.equal(h.tabA.content, primaryBefore, 'primary tab content must remain untouched');
    assert.equal(h.tabA.isDirty, false, 'primary tab must remain clean');

    assert.ok(h.editorSecondary.value.includes('[generatingMermaidAnchor]'), 'anchor must be inserted into secondary editor');
    assert.equal(h.tabB.content, h.editorSecondary.value, 'secondary tab must match secondary editor');
    assert.equal(h.tabB.isDirty, true);
    assert.equal(h.pendingRequests[0].info.tabId, 'tab-b');
    assert.equal(h.pendingRequests[0].info.baseline.content, secondaryBefore);
    assert.ok(h.dispatchedQueries[0].prompt.includes(secondaryBefore));
    assert.ok(!h.dispatchedQueries[0].prompt.includes(primaryBefore));
    assert.ok(h.calls.some((c) => c[0] === 'updateSecondaryLineNumbers'));
    assert.ok(!h.calls.some((c) => c[0] === 'updateLineNumbers'));
  }

  // 4. generateImageFromMermaid in secondary pane scopes [data-mermaid-src] fallback to secondaryPreviewPane
  {
    const primaryBefore = 'Note A text';
    const secondaryBefore = 'Note B without inline fence';
    const h = createSplitHarness({
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      primaryPreviewMermaid: 'flowchart TD\n  PRIMARY_ONLY --> P2',
      secondaryPreviewMermaid: 'flowchart LR\n  SECONDARY_ONLY --> S2'
    });

    await h.sandbox.generateImageFromMermaid();
    await new Promise((r) => setImmediate(r));

    assert.equal(h.editorEl.value, primaryBefore, 'primary editor must remain untouched');
    assert.equal(h.tabA.content, primaryBefore, 'primary tab must remain untouched');
    assert.ok(h.editorSecondary.value.includes('[generatingImageAnchor]'), 'anchor inserted in secondary editor');
    assert.equal(h.tabB.content, h.editorSecondary.value);
    assert.equal(h.generatedImages.length, 1);
    assert.ok(h.generatedImages[0].prompt.includes('SECONDARY_ONLY'), 'must prefer secondaryPreviewPane mermaid source');
    assert.ok(!h.generatedImages[0].prompt.includes('PRIMARY_ONLY'), 'must not read primary preview mermaid source');
    assert.equal(h.generatedImages[0].tabPath, h.tabB.path);
  }

  function createMermaidSecondaryHarness() {
    const primaryBefore = 'Primary Note A\n```mermaid\nflowchart TD\n  A1 --> A2\n```';
    const secondaryBefore = 'Secondary Note B\n```mermaid\nflowchart LR\n  B1 --> B2\n```';
    const h = createSplitHarness({
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      secondarySelStart: secondaryBefore.length,
      secondarySelEnd: secondaryBefore.length
    });
    return { h, primaryBefore, secondaryBefore };
  }

  // 5. generateImagePromptFromMermaid in secondary pane reads/writes secondary only
  {
    const { h, primaryBefore } = createMermaidSecondaryHarness();

    await h.sandbox.generateImagePromptFromMermaid();
    await new Promise((r) => setImmediate(r));

    assert.equal(h.editorEl.value, primaryBefore, 'primary editor must remain untouched');
    assert.equal(h.tabA.content, primaryBefore, 'primary tab must remain untouched');
    assert.ok(h.editorSecondary.value.includes('[extractingPromptAnchor]'));
    assert.equal(h.tabB.content, h.editorSecondary.value);
    assert.equal(h.pendingRequests[0].info.tabId, 'tab-b');
    assert.ok(h.dispatchedQueries[0].prompt.includes('B1 --> B2'));
    assert.ok(!h.dispatchedQueries[0].prompt.includes('A1 --> A2'));
  }

  // 6. renderMermaidToImage in secondary pane writes PNG markdown to secondary only (and scopes preview fallback)
  {
    const { h, primaryBefore } = createMermaidSecondaryHarness();

    await h.sandbox.renderMermaidToImage();

    assert.equal(h.editorEl.value, primaryBefore, 'primary editor must remain untouched after PNG export');
    assert.equal(h.tabA.content, primaryBefore, 'primary tab must remain untouched after PNG export');
    assert.equal(h.tabA.isDirty, false);
    assert.ok(h.editorSecondary.value.includes('![Diagram](assets/diagram.png)'));
    assert.equal(h.tabB.content, h.editorSecondary.value);
    assert.equal(h.tabB.isDirty, true);
    assert.deepEqual(
      h.calls.find((c) => c[0] === 'saveAsset'),
      ['saveAsset', 'C:\\notes\\beta', 'png']
    );
    assert.deepEqual(
      h.calls.find((c) => c[0] === 'mermaid.render'),
      ['mermaid.render', 'flowchart LR\n  B1 --> B2']
    );
    assert.ok(h.calls.some((c) => c[0] === 'updateSecondaryLineNumbers'));
    assert.ok(!h.calls.some((c) => c[0] === 'updateLineNumbers'));
  }

  // 6b. renderMermaidToImage mirrors to primary editor when the same tab is open in both panes
  {
    const sharedText = 'Shared Note\n```mermaid\nflowchart LR\n  S1 --> S2\n```';
    const sharedTab = {
      id: 'tab-shared',
      title: 'Shared',
      path: 'C:\\notes\\shared\\doc.md',
      content: sharedText,
      isDirty: false
    };
    const h = createSplitHarness({
      tabs: [sharedTab],
      activeTabId: 'tab-shared',
      secondaryTabId: 'tab-shared',
      primaryValue: sharedText,
      secondaryValue: sharedText,
      secondarySelStart: sharedText.length,
      secondarySelEnd: sharedText.length
    });

    await h.sandbox.renderMermaidToImage();

    assert.ok(h.editorSecondary.value.includes('![Diagram](assets/diagram.png)'));
    assert.equal(h.editorEl.value, h.editorSecondary.value, 'same-tab primary editor must mirror secondary PNG insertion');
    assert.equal(sharedTab.content, h.editorSecondary.value);
    assert.ok(h.calls.some((c) => c[0] === 'mirrorEditorText' && c[1] === 'primary' && c[2] === 'secondary'));
  }

  // 7. triggerAmbientContextImmediate in secondary pane reads secondary editor and excludes secondary tab path
  {
    const h = createSplitHarness({
      primaryValue: 'quantum entanglement physics',
      secondaryValue: 'rust compiler borrowchecker lifetimes',
      secondarySelStart: 37,
      secondarySelEnd: 37,
      workspaceNotes: [
        { title: 'Note A', path: 'C:\\notes\\alpha\\note-a.md', relPath: 'alpha/note-a.md', snippet: 'quantum physics notes' },
        { title: 'Note B Self', path: 'C:\\notes\\beta\\note-b.md', relPath: 'beta/note-b.md', snippet: 'rust compiler borrowchecker lifetimes' },
        { title: 'Rust Guide', path: 'C:\\notes\\docs\\rust.md', relPath: 'docs/rust.md', snippet: 'borrowchecker and lifetimes reference' }
      ]
    });

    h.sandbox.triggerAmbientContextImmediate();

    assert.equal(h.statAmbientContainer.hidden, false);
    assert.equal(h.ambientChildren.length, 1);
    assert.equal(h.ambientChildren[0].tagName, 'BUTTON', 'ambient pill must be a native <button>');
    assert.equal(h.ambientChildren[0].type, 'button', 'ambient pill button must set type="button"');
    assert.ok(
      h.ambientChildren[0].innerHTML.includes('<span class="ambient-pill-icon" aria-hidden="true">✦</span>'),
      'decorative ambient pill icon must set aria-hidden="true"'
    );
    assert.ok(h.ambientChildren[0].innerHTML.includes('Rust Guide'), 'should match secondary editor keywords');
    assert.ok(!h.ambientChildren[0].innerHTML.includes('Note B Self'), 'must exclude secondary tab path');
    assert.ok(!h.ambientChildren[0].innerHTML.includes('Note A'), 'must not match primary editor keywords');

    // Focusing an ambient pill prevents a pending ambient rebuild from destroying the focused button
    const focusedPill = h.ambientChildren[0];
    h.sandbox.document.activeElement = focusedPill;
    h.editorSecondary.value = 'unrelated text without matches';
    h.editorSecondary.selectionStart = 10;
    h.sandbox.triggerAmbientContextImmediate();
    assert.equal(h.statAmbientContainer.hidden, false, 'focused ambient container must remain visible');
    assert.equal(h.ambientChildren.length, 1, 'focused ambient container must not be rebuilt');
    assert.equal(h.ambientChildren[0], focusedPill, 'focused ambient pill node must remain intact');
  }

  // 8. summarizeTerminalOutputToLeftNote always targets editorEl and getTab(activeTabId) even when activePane === 'secondary'
  {
    const primaryBefore = 'Left note';
    const secondaryBefore = 'Right note';
    const h = createSplitHarness({
      activePane: 'secondary',
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      primarySelStart: primaryBefore.length,
      primarySelEnd: primaryBefore.length
    });

    h.sandbox.summarizeTerminalOutputToLeftNote('PASS 12 tests');

    assert.ok(h.editorEl.value.includes('[summarizingTerminalAnchor]'), 'summary anchor must land in primary editorEl');
    assert.equal(h.tabA.content, h.editorEl.value, 'primary tab must be updated');
    assert.equal(h.tabA.isDirty, true);
    assert.equal(h.editorSecondary.value, secondaryBefore, 'secondary editor must remain untouched');
    assert.equal(h.tabB.content, secondaryBefore, 'secondary tab must remain untouched');
    assert.equal(h.tabB.isDirty, false);
    assert.equal(h.pendingRequests[0].info.tabId, 'tab-a');
  }

  // 9. Side preview click handler resolves relative links against secondaryTabId even when activePane === 'primary'
  {
    const startMarker = '  function isUnsafePreviewLocalPath(p) {';
    const endMarker = '\n  // The printer button of the preview.';
    const startIdx = APP_SRC.indexOf(startMarker);
    const endIdx = APP_SRC.indexOf(endMarker, startIdx);
    assert.ok(startIdx !== -1 && endIdx !== -1, 'failed to locate preview click handler block');
    const handlerBlock = APP_SRC.slice(startIdx, endIdx);

    const listeners = new Map();
    const makePane = (id) => ({
      id,
      addEventListener(type, fn) { listeners.set(`${id}:${type}`, fn); }
    });
    const previewPane = makePane('preview-pane');
    const secondaryPreviewPane = makePane('secondary-preview-pane');
    const readPaths = [];

    const tabs = [
      { id: 'tab-a', path: 'C:\\notes\\primary-dir\\a.md' },
      { id: 'tab-b', path: 'C:\\notes\\secondary-dir\\b.md' }
    ];
    const ctx = vm.createContext({
      window: {
        backend: {
          readFileByPath: async (p) => {
            readPaths.push(p);
            return { title: 'child.md', content: '# child', path: p, encoding: 'UTF-8' };
          },
          openExternal() {}
        }
      },
      previewPane,
      secondaryPreviewPane,
      activeTabId: 'tab-a',
      secondaryTabId: 'tab-b',
      getTab: (id) => tabs.find((t) => t.id === id),
      getActiveTab: () => tabs[0], // simulates activePane === 'primary'
      createTab() {},
      console
    });
    vm.runInContext(handlerBlock, ctx);

    async function clickRelative(paneId, href) {
      const handler = listeners.get(`${paneId}:click`);
      const linkEl = { href, getAttribute: (name) => (name === 'href' ? href : null) };
      await handler({
        preventDefault() {},
        target: { closest: (sel) => (sel === 'a' ? linkEl : null) }
      });
    }

    await clickRelative('secondary-preview-pane', './child.md');
    await clickRelative('preview-pane', './child.md');

    assert.deepEqual(readPaths, [
      'C:\\notes\\secondary-dir\\.\\child.md',
      'C:\\notes\\primary-dir\\.\\child.md'
    ]);
  }

  // 10. SykiBridge.notifyEdited and SykiBridge.getNoteDirForEditor target the editor's tab/folder, not activePane
  {
    const bridgeStart = APP_SRC.indexOf('  window.SykiBridge = {');
    const bridgeEnd = APP_SRC.indexOf('\n  function scheduleDeferredBootScripts()', bridgeStart);
    assert.ok(bridgeStart !== -1 && bridgeEnd !== -1, 'failed to locate window.SykiBridge block in app.js');
    const bridgeBlock = APP_SRC.slice(bridgeStart, bridgeEnd);

    const bridgeSources = [
      'function getTab(',
      'function getActiveEditor(',
      'function getActiveTab(',
      'function dirOfPath(',
      'function getTabIdForEditor(',
      'async function getNoteDir(',
      'function onEditorInput('
    ].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

    const tabA = {
      id: 'tab-a',
      title: 'Note A',
      path: 'C:\\notes\\alpha\\note-a.md',
      content: 'Primary Note A',
      isDirty: false
    };
    const tabB = {
      id: 'tab-b',
      title: 'Note B',
      path: 'C:\\notes\\beta\\note-b.md',
      content: 'Secondary Note B',
      isDirty: false
    };
    const editorEl = makeEditor(tabA.content);
    const editorSecondary = makeEditor(tabB.content);
    const autoSavedTabs = [];
    const patchedTabs = [];
    const lineNumUpdates = [];

    const ctx = vm.createContext({
      window: {},
      tabs: [tabA, tabB],
      isSplitMode: true,
      activePane: 'primary',
      secondaryViewMode: 'editor',
      activeTabId: tabA.id,
      secondaryTabId: tabB.id,
      isPreviewMode: false,
      workspaceRootPath: 'C:\\workspace',
      editorEl,
      editorSecondary,
      config: {},
      insertTextWithUndo() {},
      applyAnchorReplacement() {},
      t: (k) => k,
      showMessage() {},
      openInlinePromptBar() {},
      startLlmTask() {},
      cancelLlmTask() {},
      isLlmConfigured: () => false,
      getTabText: () => '',
      editorForTab: () => null,
      openSettings() {},
      showVoiceBanner() {},
      hideVoiceBanner() {},
      recordAutoHistory() {},
      patchTabItem(id) { patchedTabs.push(id); },
      deriveTitleFromContent: () => '',
      syncSecondaryTitle() {},
      updateHeaderTitle() {},
      mirrorEditorText(dst, src) { dst.value = src.value; },
      scheduleUpdateLineNumbers() { lineNumUpdates.push('primary'); },
      scheduleUpdateSecondaryLineNumbers() { lineNumUpdates.push('secondary'); },
      scheduleUpdateStatusBar() {},
      triggerAmbientContextDebounced() {},
      armAutoSave(tab) { autoSavedTabs.push(tab ? tab.id : null); },
      saveSessionDebounced() {},
      debouncedLivePreview() {},
      syncCodeBlockIMEMode() {},
      scheduleMemoryTrim() {},
      console
    });
    vm.runInContext(`${bridgeSources}\n\n${bridgeBlock}`, ctx);

    const bridge = ctx.window.SykiBridge;
    assert.equal(typeof bridge.getNoteDirForEditor, 'function', 'SykiBridge must expose getNoteDirForEditor');

    // Primary pane is focused, but drop/edit lands in unfocused secondary pane
    editorSecondary.value = 'Secondary Note B\n![pic](./assets/b.png)\n';
    bridge.notifyEdited(editorSecondary);

    assert.equal(tabA.content, 'Primary Note A', 'active primary tab content must not be overwritten');
    assert.equal(tabA.isDirty, false, 'active primary tab must remain clean');
    assert.equal(tabB.content, editorSecondary.value, 'unfocused secondary tab must receive dropped edit');
    assert.equal(tabB.isDirty, true, 'unfocused secondary tab must be marked dirty');
    assert.deepEqual(patchedTabs, ['tab-b']);
    assert.deepEqual(autoSavedTabs, ['tab-b']);
    assert.deepEqual(lineNumUpdates, ['secondary']);

    // getNoteDirForEditor resolves secondary folder even while primary pane is active
    assert.equal(await bridge.getNoteDir(), 'C:\\notes\\alpha');
    assert.equal(await bridge.getNoteDirForEditor(editorSecondary), 'C:\\notes\\beta');
    assert.equal(await bridge.getNoteDirForEditor(editorEl), 'C:\\notes\\alpha');

    // Reverse direction: secondary pane is focused, edit lands in unfocused primary pane
    ctx.activePane = 'secondary';
    editorEl.value = 'Primary Note A\n[doc](./assets/a.pdf)\n';
    bridge.notifyEdited(editorEl);

    assert.equal(tabA.content, editorEl.value, 'unfocused primary tab must receive dropped edit');
    assert.equal(tabA.isDirty, true);
    assert.equal(tabB.content, editorSecondary.value, 'active secondary tab must remain unchanged');
    assert.deepEqual(autoSavedTabs, ['tab-b', 'tab-a']);
    assert.equal(await bridge.getNoteDir(), 'C:\\notes\\beta');
    assert.equal(await bridge.getNoteDirForEditor(editorEl), 'C:\\notes\\alpha');

    // Missing/closed tab edge cases: notifyEdited exits safely; getNoteDirForEditor falls back to getNoteDir()
    ctx.activePane = 'primary';
    ctx.secondaryTabId = 'closed-tab-id';
    const prevPrimaryContent = tabA.content;
    const prevAutoSaveCount = autoSavedTabs.length;
    editorSecondary.value = 'Stale secondary text';
    bridge.notifyEdited(editorSecondary);
    bridge.notifyEdited(null);

    assert.equal(tabA.content, prevPrimaryContent, 'missing secondary tab must not overwrite active primary tab');
    assert.equal(autoSavedTabs.length, prevAutoSaveCount, 'missing tab must not arm auto-save');
    assert.equal(
      await bridge.getNoteDirForEditor(editorSecondary),
      'C:\\notes\\alpha',
      'missing tab in getNoteDirForEditor must fall back to getNoteDir()'
    );
  }

  // 11. copyAsRichText under secondary preview/agent focus copies Note A and never overwrites Note B
  for (const mode of ['preview', 'agent']) {
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: mode,
      tabA: { content: 'Stored A', isDirty: false },
      tabB: { content: 'Stored B', isDirty: false },
      primaryValue: 'Live Primary A',
      secondaryValue: 'Live Secondary B'
    });

    await h.sandbox.copyAsRichText();

    assert.equal(h.copiedRichText.length, 1);
    assert.equal(h.copiedRichText[0].text, 'Live Primary A', `copyAsRichText in ${mode} mode must copy Note A`);
    assert.equal(h.tabA.content, 'Live Primary A');
    assert.equal(h.tabB.content, 'Stored B', `copyAsRichText in ${mode} mode must not overwrite Note B`);
    assert.equal(h.tabB.isDirty, false, `copyAsRichText in ${mode} mode must leave Note B clean`);
  }

  // 11b. copyAsRichText in dual-editor secondary focus copies Note B and leaves Note A untouched
  {
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'editor',
      tabA: { content: 'Stored A', isDirty: false },
      tabB: { content: 'Stored B', isDirty: false },
      primaryValue: 'Live Primary A',
      secondaryValue: 'Live Secondary B'
    });

    await h.sandbox.copyAsRichText();

    assert.equal(h.copiedRichText.length, 1);
    assert.equal(h.copiedRichText[0].text, 'Live Secondary B');
    assert.equal(h.tabB.content, 'Live Secondary B');
    assert.equal(h.tabA.content, 'Stored A');
  }

  // 12. triggerAICorrection under secondary preview/agent focus mutates Note A only and registers on tabA
  for (const mode of ['preview', 'agent']) {
    const primaryBefore = 'Primary typo sentence';
    const secondaryBefore = 'Secondary untouched note';
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: mode,
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      primarySelStart: 0,
      primarySelEnd: primaryBefore.length
    });

    await h.sandbox.triggerAICorrection();
    await new Promise((r) => setImmediate(r));

    assert.ok(h.editorEl.value.includes('[aiCorrectingAnchor]'), `AI correction in ${mode} mode must insert anchor in primary editor`);
    assert.equal(h.tabA.content, h.editorEl.value);
    assert.equal(h.tabA.isDirty, true);
    assert.equal(h.pendingRequests[0].info.tabId, 'tab-a');
    assert.equal(h.editorSecondary.value, secondaryBefore);
    assert.equal(h.tabB.content, secondaryBefore, `AI correction in ${mode} mode must not overwrite Note B`);
    assert.equal(h.tabB.isDirty, false);
    assert.ok(h.calls.some((c) => c[0] === 'updateLineNumbers'));
    assert.ok(!h.calls.some((c) => c[0] === 'updateSecondaryLineNumbers'));
  }

  // 12b. triggerAICorrection in dual-editor secondary focus mutates Note B only
  {
    const primaryBefore = 'Primary untouched';
    const secondaryBefore = 'Secondary typo sentence';
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'editor',
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      secondarySelStart: 0,
      secondarySelEnd: secondaryBefore.length
    });

    await h.sandbox.triggerAICorrection();
    await new Promise((r) => setImmediate(r));

    assertSecondaryAnchorInserted(h, '[aiCorrectingAnchor]', primaryBefore);
  }

  function assertSecondaryAnchorInserted(harness, anchorToken, origPrimary) {
    assert.ok(harness.editorSecondary.value.includes(anchorToken));
    assert.equal(harness.tabB.content, harness.editorSecondary.value);
    assert.equal(harness.tabB.isDirty, true);
    assert.equal(harness.pendingRequests[0].info.tabId, 'tab-b');
    assert.equal(harness.editorEl.value, origPrimary);
    assert.equal(harness.tabA.content, origPrimary);
    assert.equal(harness.tabA.isDirty, false);
    assert.ok(harness.calls.some((c) => c[0] === 'updateSecondaryLineNumbers'));
    assert.ok(!harness.calls.some((c) => c[0] === 'updateLineNumbers'));
  }

  // 13. triggerClipboardImageOCR under secondary preview/agent focus targets Note A only
  for (const mode of ['preview', 'agent']) {
    const primaryBefore = 'Primary note';
    const secondaryBefore = 'Secondary note';
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: mode,
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      primarySelStart: primaryBefore.length,
      primarySelEnd: primaryBefore.length
    });

    await h.sandbox.triggerClipboardImageOCR();

    assert.ok(h.editorEl.value.includes('ocrTranscribingAnchor'), `OCR in ${mode} mode must insert anchor in primary editor`);
    assert.equal(h.tabA.content, h.editorEl.value);
    assert.equal(h.tabA.isDirty, true);
    assert.equal(h.pendingRequests[0].info.tabId, 'tab-a');
    assert.equal(h.editorSecondary.value, secondaryBefore);
    assert.equal(h.tabB.content, secondaryBefore, `OCR in ${mode} mode must not overwrite Note B`);
    assert.equal(h.tabB.isDirty, false);
    assert.ok(h.calls.some((c) => c[0] === 'updateLineNumbers'));
    assert.ok(!h.calls.some((c) => c[0] === 'updateSecondaryLineNumbers'));
  }

  // 13b. triggerClipboardImageOCR in dual-editor secondary focus and with explicit targetEditor
  {
    const primaryBefore = 'Primary note';
    const secondaryBefore = 'Secondary note';
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'primary',
      secondaryViewMode: 'editor',
      tabA: { content: primaryBefore, isDirty: false },
      tabB: { content: secondaryBefore, isDirty: false },
      primaryValue: primaryBefore,
      secondaryValue: secondaryBefore,
      secondarySelStart: secondaryBefore.length,
      secondarySelEnd: secondaryBefore.length
    });

    // Explicit targetEditor = editorSecondary while activePane === 'primary'
    await h.sandbox.triggerClipboardImageOCR(null, h.editorSecondary);

    assertSecondaryAnchorInserted(h, 'ocrTranscribingAnchor', primaryBefore);
  }

  // 14. updateStatusBar displays cursor, char count, and encoding from the same active pane
  for (const mode of ['preview', 'agent']) {
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: mode,
      tabA: { content: 'abc\ndef', encoding: 'UTF-8' },
      tabB: { content: '0123456789', encoding: 'Shift_JIS' },
      primaryValue: 'abc\ndef',
      primarySelStart: 5,
      primarySelEnd: 5,
      secondaryValue: '0123456789',
      secondarySelStart: 2,
      secondarySelEnd: 2
    });

    h.sandbox.updateStatusBar();

    assert.equal(h.statCursor.textContent, 'lineCol:{"line":2,"col":2}');
    assert.equal(h.statChars.textContent, 'charCount:{"count":7}');
    assert.equal(h.statEncoding.textContent, 'UTF-8', `updateStatusBar in ${mode} mode must show Note A encoding`);
  }
  {
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'editor',
      tabA: { content: 'abc\ndef', encoding: 'UTF-8' },
      tabB: { content: '0123456789', encoding: 'Shift_JIS' },
      primaryValue: 'abc\ndef',
      primarySelStart: 5,
      primarySelEnd: 5,
      secondaryValue: '0123456789',
      secondarySelStart: 2,
      secondarySelEnd: 2
    });

    h.sandbox.updateStatusBar();

    assert.equal(h.statCursor.textContent, 'lineCol:{"line":1,"col":3}');
    assert.equal(h.statChars.textContent, 'charCount:{"count":10}');
    assert.equal(h.statEncoding.textContent, 'Shift_JIS', 'updateStatusBar in dual-editor secondary focus must show Note B encoding');
  }

  // 15. openAgentPane transitioning from dual-editor split leaves getActiveTab/getActivePaneTarget on primary Note A
  {
    const h = createSplitHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'editor',
      tabA: { content: 'Primary A', encoding: 'UTF-8' },
      tabB: { content: 'Secondary B', encoding: 'Shift_JIS' },
      primaryValue: 'Primary A',
      secondaryValue: 'Secondary B edited'
    });

    await h.sandbox.openAgentPane();

    assert.equal(h.sandbox.secondaryViewMode, 'agent');
    assert.equal(h.sandbox.activePane, 'secondary');
    assert.equal(h.tabB.content, 'Secondary B edited', 'openAgentPane must flush secondary editor before switching to agent');
    assert.strictEqual(h.sandbox.getActiveTab(), h.tabA, 'getActiveTab must resolve to primary tab in agent mode');
    const target = h.sandbox.getActivePaneTarget();
    assert.equal(target.pane, 'primary');
    assert.strictEqual(target.editor, h.editorEl);
    assert.strictEqual(target.tab, h.tabA);
    assert.equal(h.statEncoding.textContent, 'UTF-8', 'openAgentPane must refresh status bar to primary tab');
  }

  // 16. #context-menu edit actions target the right-clicked pane even when the opposite pane holds focus
  {
    const ctxSources = [
      'function getTab(',
      'function getActiveEditor(',
      'function getActiveTab(',
      'function getActivePaneTarget(',
      'function getTabIdForEditor(',
      'function insertDateAtCursor(',
      'function resolveContextMenuEditor(',
      'async function openContextMenuForTarget(',
      'function bindDeferredContextMenuActions('
    ].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

    function createContextMenuHarness(opts = {}) {
      const tabA = { id: 'tab-a', title: 'Note A', content: 'Primary AAA', isDirty: false };
      const tabB = { id: 'tab-b', title: 'Note B', content: 'Secondary BBB', isDirty: false };

      const focusLog = [];
      const selectLog = [];
      const makeCtxEditor = (name, value, selStart, selEnd) => ({
        name,
        value,
        selectionStart: selStart,
        selectionEnd: selEnd,
        focus() { focusLog.push(name); },
        select() {
          selectLog.push(name);
          this.selectionStart = 0;
          this.selectionEnd = this.value.length;
        },
        setSelectionRange(s, e) {
          this.selectionStart = s;
          this.selectionEnd = e;
        }
      });

      const editorEl = makeCtxEditor('primary', opts.primaryValue ?? tabA.content, opts.primarySelStart ?? 0, opts.primarySelEnd ?? 7);
      const editorSecondary = makeCtxEditor('secondary', opts.secondaryValue ?? tabB.content, opts.secondarySelStart ?? 0, opts.secondarySelEnd ?? 9);

      const elements = new Map();
      const makeBtn = (id) => {
        const el = { id, onclick: null, classList: createMockClassList() };
        elements.set(id, el);
        return el;
      };
      [
        'ctx-undo', 'ctx-redo', 'ctx-find', 'ctx-replace', 'ctx-goto-line', 'ctx-quick-pick',
        'ctx-open-folder', 'ctx-llm-query', 'ctx-ai-correct', 'ctx-command-bar',
        'ctx-convert-mermaid', 'ctx-mermaid-to-image', 'ctx-save-txt', 'ctx-copy-rich-text',
        'ctx-cut', 'ctx-copy', 'ctx-paste', 'ctx-select-all', 'ctx-insert-date',
        'ctx-toggle-preview', 'ctx-settings', 'ctx-zen', 'ctx-fullscreen', 'ctx-voice-input'
      ].forEach(makeBtn);

      const contextMenu = {
        __sykiCtxBound: false,
        classList: createMockClassList()
      };

      const copiedTexts = [];
      const undoRedoCalls = [];
      const inputCalls = [];
      const insertCalls = [];
      let clipboardText = opts.clipboardText ?? 'CLIP_TEXT';

      const ctx = vm.createContext({
        tabs: [tabA, tabB],
        isSplitMode: true,
        activePane: opts.activePane || 'primary',
        secondaryViewMode: 'editor',
        activeTabId: 'tab-a',
        secondaryTabId: 'tab-b',
        editorEl,
        editorSecondary,
        previewPane: null,
        secondaryPreviewPane: null,
        contextMenu,
        tabContextMenu: null,
        statusContextMenu: null,
        ctxPreviewSide: null,
        ctxOpenToSide: null,
        ctxSaveAs: null,
        contextMenuOpenSeq: 0,
        contextMenuTargetEditor: null,
        contextMenuTargetDrawWrap: null,
        contextMenuTargetTabId: null,
        agentBridge: null,
        tabUndoHistory: {},
        window: { getSelection: () => '' },
        document: {
          activeElement: opts.activePane === 'secondary' ? editorSecondary : editorEl,
          getElementById: (id) => elements.get(id) || null,
          execCommand() {}
        },
        navigator: {
          clipboard: {
            readText: async () => clipboardText
          }
        },
        ensureAgentBridge: () => null,
        ensureContextMenuHydrated: async () => contextMenu,
        hideAllContextMenus() {},
        forgetContextTabUnlessOnTab() {},
        syncTabsSubmenu() {},
        positionContextMenu() {},
        applyTabUndoRedo(ed, dir) {
          undoRedoCalls.push([ed === editorSecondary ? 'secondary' : 'primary', dir]);
        },
        copyTextToClipboard: async (text) => {
          copiedTexts.push(text);
          return true;
        },
        replaceRangeWithUndo(ed, start, end, replacement) {
          ed.value = ed.value.slice(0, start) + replacement + ed.value.slice(end);
          ed.selectionStart = start + replacement.length;
          ed.selectionEnd = start + replacement.length;
        },
        insertTextWithUndo(text, targetEd) {
          const ed = targetEd || ctx.getActiveEditor();
          insertCalls.push([ed === editorSecondary ? 'secondary' : 'primary', text]);
          const start = ed.selectionStart;
          const end = ed.selectionEnd;
          ed.value = ed.value.slice(0, start) + text + ed.value.slice(end);
          ed.selectionStart = start + text.length;
          ed.selectionEnd = start + text.length;
        },
        getFormattedDateTime: () => '2026-12-18 12:00',
        onEditorInput(ed) {
          inputCalls.push(ed === editorSecondary ? 'secondary' : (ed === editorEl ? 'primary' : 'default'));
        },
        openFindBar() {},
        openGotoLineModal() {},
        openQuickPick() {},
        openFolder() {},
        openInlinePromptBar() {},
        triggerAICorrection() {},
        openCommandBar() {},
        convertSelectionToMermaid() {},
        generateImageFromMermaid() {},
        exportPlainText() {},
        copyAsRichText() {},
        togglePreview() {},
        openSettings() {},
        toggleZenMode() {},
        toggleFullscreen() {},
        refocusEditor() {},
        triggerVoiceToggle() {}
      });

      vm.runInContext(
        `${ctxSources}\nbindDeferredContextMenuActions();\nObject.assign(this, { openContextMenuForTarget, resolveContextMenuEditor, insertDateAtCursor });`,
        ctx
      );

      return { ctx, editorEl, editorSecondary, elements, focusLog, selectLog, copiedTexts, undoRedoCalls, inputCalls, insertCalls };
    }

    // 16a. Primary holds focus; right-click on unfocused #editor-secondary routes all edit actions to secondary only
    {
      const h = createContextMenuHarness({
        activePane: 'primary',
        primaryValue: 'Primary AAA',
        primarySelStart: 0,
        primarySelEnd: 7,
        secondaryValue: 'Secondary BBB',
        secondarySelStart: 0,
        secondarySelEnd: 9,
        clipboardText: 'PASTED'
      });

      // ctx-select-all
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      assert.strictEqual(h.ctx.contextMenuTargetEditor, h.editorSecondary);
      h.elements.get('ctx-select-all').onclick();
      assert.deepEqual(h.focusLog, ['secondary'], 'ctx-select-all must focus secondary editor');
      assert.deepEqual(h.selectLog, ['secondary'], 'ctx-select-all must select secondary editor only');
      assert.strictEqual(h.ctx.contextMenuTargetEditor, null, 'contextMenuTargetEditor must be cleared after action');
      assert.equal(h.editorEl.selectionEnd, 7, 'primary selection must remain untouched');

      // ctx-undo & ctx-redo
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      h.elements.get('ctx-undo').onclick();
      assert.strictEqual(h.ctx.contextMenuTargetEditor, null);
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      h.elements.get('ctx-redo').onclick();
      assert.deepEqual(h.undoRedoCalls, [['secondary', 'undo'], ['secondary', 'redo']]);

      // ctx-copy reads secondary selection even when primary also has a selection
      h.editorSecondary.setSelectionRange(0, 9);
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      h.elements.get('ctx-copy').onclick();
      assert.deepEqual(h.copiedTexts, ['Secondary']);
      assert.strictEqual(h.ctx.contextMenuTargetEditor, null);

      // ctx-cut mutates secondary only and calls onEditorInput(editorSecondary)
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      await h.elements.get('ctx-cut').onclick();
      assert.equal(h.editorSecondary.value, ' BBB');
      assert.equal(h.editorEl.value, 'Primary AAA', 'primary editor must remain untouched by secondary cut');
      assert.deepEqual(h.inputCalls, ['secondary']);

      // ctx-paste inserts into secondary only and calls onEditorInput(editorSecondary)
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      h.elements.get('ctx-paste').onclick();
      await new Promise((r) => setImmediate(r));
      assert.equal(h.editorSecondary.value, 'PASTED BBB');
      assert.equal(h.editorEl.value, 'Primary AAA', 'primary editor must remain untouched by secondary paste');
      assert.deepEqual(h.insertCalls[0], ['secondary', 'PASTED']);
      assert.deepEqual(h.inputCalls, ['secondary', 'secondary']);

      // ctx-insert-date inserts into secondary only and calls onEditorInput(editorSecondary)
      await h.ctx.openContextMenuForTarget(h.editorSecondary, 100, 100, h.editorEl);
      h.elements.get('ctx-insert-date').onclick();
      assert.equal(h.editorSecondary.value, 'PASTED2026-12-18 12:00 BBB');
      assert.equal(h.editorEl.value, 'Primary AAA', 'primary editor must remain untouched by secondary insert-date');
      assert.deepEqual(h.insertCalls[1], ['secondary', '2026-12-18 12:00']);
      assert.deepEqual(h.inputCalls, ['secondary', 'secondary', 'secondary']);

      // Subsequent action without right-click falls back to activePane (primary)
      h.elements.get('ctx-undo').onclick();
      assert.deepEqual(h.undoRedoCalls[2], ['primary', 'undo']);
    }

    // 16b. Reverse direction: secondary holds focus; right-click on primary targets primary only
    {
      const h = createContextMenuHarness({
        activePane: 'secondary',
        primaryValue: 'Primary AAA',
        primarySelStart: 0,
        primarySelEnd: 7,
        secondaryValue: 'Secondary BBB',
        secondarySelStart: 0,
        secondarySelEnd: 9
      });

      await h.ctx.openContextMenuForTarget(h.editorEl, 50, 50, h.editorSecondary);
      h.elements.get('ctx-select-all').onclick();
      assert.deepEqual(h.focusLog, ['primary']);
      assert.deepEqual(h.selectLog, ['primary']);
      assert.equal(h.editorSecondary.selectionEnd, 9);
    }

    // 16c. Image-drawing context-menu shortcuts remain intact and clear contextMenuTargetEditor
    {
      const h = createContextMenuHarness({ activePane: 'primary' });
      const drawCalls = [];
      const drawWrap = {
        _imgDrawCut() { drawCalls.push('cut'); },
        _imgDrawCopy() { drawCalls.push('copy'); },
        _imgDrawPaste() { drawCalls.push('paste'); }
      };

      h.ctx.contextMenuTargetEditor = h.editorSecondary;
      h.ctx.contextMenuTargetDrawWrap = drawWrap;
      await h.elements.get('ctx-cut').onclick();
      assert.strictEqual(h.ctx.contextMenuTargetEditor, null);

      h.ctx.contextMenuTargetEditor = h.editorSecondary;
      h.ctx.contextMenuTargetDrawWrap = drawWrap;
      h.elements.get('ctx-copy').onclick();
      assert.strictEqual(h.ctx.contextMenuTargetEditor, null);

      h.ctx.contextMenuTargetEditor = h.editorSecondary;
      h.ctx.contextMenuTargetDrawWrap = drawWrap;
      h.elements.get('ctx-paste').onclick();
      assert.strictEqual(h.ctx.contextMenuTargetEditor, null);

      assert.deepEqual(drawCalls, ['cut', 'copy', 'paste']);
    }
  }

  // 17. #editor-secondary input/click/keyup listeners wire IME Guardian and delegate to onEditorInput
  {
    const secSources = [
      'function getTab(',
      'function getActiveEditor(',
      'function onEditorInput(',
      'function updateImeGuardianFenceCacheOnInput(',
      'function bindEditorFocusPane(',
      'function bindSecondaryEditorListeners('
    ].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

    function createSecondaryImeHarness(opts = {}) {
      const tabA = Object.assign({ id: 'tab-a', title: 'Note A', path: 'C:\\a.md', content: 'Primary', isDirty: false }, opts.tabA || {});
      const tabB = Object.assign({ id: 'tab-b', title: 'Note B', path: 'C:\\b.md', content: '```js\nconst x = 1;\n```', isDirty: false }, opts.tabB || {});

      const listeners = new Map();
      const editorEl = makeEditor(opts.primaryValue ?? tabA.content, 0, 0);
      const editorSecondary = Object.assign(
        makeEditor(opts.secondaryValue ?? tabB.content, opts.secondarySelStart ?? 10, opts.secondarySelEnd ?? 10),
        {
          addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
          }
        }
      );

      const fenceEdits = [];
      const imeSyncCalls = [];
      let ambientCalls = 0;
      let cursorAuraCalls = 0;
      const liveLoopSyncTabs = [];
      let mirrorCount = 0;

      const ctx = vm.createContext({
        tabs: opts.tabs || [tabA, tabB],
        isSplitMode: true,
        activePane: 'secondary',
        secondaryViewMode: 'editor',
        activeTabId: opts.activeTabId || tabA.id,
        secondaryTabId: opts.secondaryTabId || tabB.id,
        isPreviewMode: false,
        isComposing: false,
        isApplyingUndoRedo: false,
        isMirroringEditor: false,
        lastLineCountText: null,
        cachedSecondaryScrollTop: 0,
        lastSyncedSecondaryGutterScrollTop: 0,
        pendingBeforeInput: new WeakMap(),
        pendingCompositionSnap: new WeakMap(),
        suppressAutoHistoryDepth: 0,
        editorEl,
        editorSecondary,
        secondaryLineNumbers: null,
        findReplaceBar: null,
        tabUndoHistory: null,
        window: {},
        imeGuardianInstance: {
          _fenceText: '```js\nconst x = 1\n```',
          applySimpleEdit(newText, pos, delLen, inserted) {
            fenceEdits.push({ newText, pos, delLen, inserted });
          },
          invalidateFenceCache() {
            fenceEdits.push({ invalidated: true });
          }
        },
        agentBridge: {
          scheduleLiveLoopInstructionSync(tab) { liveLoopSyncTabs.push(tab ? tab.id : null); },
          flushPendingLoopNoteSyncs() {},
          handleEditorClick: () => false
        },
        captureBeforeInputHint() {},
        handleZenkakuGuardOnCompositionEnd: () => false,
        recordAutoHistory() {},
        patchTabItem() {},
        syncAutoTitleFromHead() {},
        mirrorEditorText(dst, src) {
          mirrorCount++;
          ctx.isMirroringEditor = true;
          try {
            dst.value = src.value;
            // Simulate a synthetic re-entrant input event during mirroring to verify loop guard
            for (const fn of (listeners.get('input') || [])) {
              fn({ inputType: 'insertText', data: '!' });
            }
          } finally {
            ctx.isMirroringEditor = false;
          }
        },
        scheduleUpdateLineNumbers() {},
        scheduleUpdateSecondaryLineNumbers() {},
        scheduleUpdateStatusBar() {},
        triggerAmbientContextDebounced() { ambientCalls++; },
        armAutoSave() {},
        saveSessionDebounced() {},
        debouncedLivePreview() {},
        triggerAutocompleteDebounced() {},
        syncCodeBlockIMEMode(ed) {
          imeSyncCalls.push(ed === editorSecondary ? 'secondary' : (ed === editorEl ? 'primary' : 'other'));
        },
        scheduleMemoryTrim() {},
        triggerCursorAuraDebounced() { cursorAuraCalls++; },
        hideCursorAura() {},
        updatePaneFocusClasses() {},
        searchMatches() {},
        warmEditorToolsLazily() {},
        handleUndoRedoKeydown: () => false,
        handleEditorSmartKeydown: () => false,
        applyTabIndent() {},
        handleEditorPaste() {}
      });

      vm.runInContext(`${secSources}\nbindSecondaryEditorListeners();`, ctx);

      const dispatch = (type, event) => {
        for (const fn of (listeners.get(type) || [])) {
          fn(event);
        }
      };

      return { ctx, tabA, tabB, editorEl, editorSecondary, dispatch, fenceEdits, imeSyncCalls, liveLoopSyncTabs, getAmbientCalls: () => ambientCalls, getCursorAuraCalls: () => cursorAuraCalls, getMirrorCount: () => mirrorCount };
    }

    // 17a. input on #editor-secondary updates fence cache, delegates to onEditorInput, syncs IME, triggers ambient context & aura
    {
      const h = createSecondaryImeHarness({
        secondaryValue: '```js\nconst x = 1;\n```',
        secondarySelStart: 18,
        secondarySelEnd: 18
      });

      h.dispatch('input', { inputType: 'insertText', data: ';' });

      assert.equal(h.fenceEdits.length, 1, 'updateImeGuardianFenceCacheOnInput must run on secondary input');
      assert.equal(h.fenceEdits[0].inserted, ';');
      assert.equal(h.tabB.content, '```js\nconst x = 1;\n```');
      assert.equal(h.tabB.isDirty, true);
      assert.deepEqual(h.imeSyncCalls, ['secondary'], 'onEditorInput must invoke syncCodeBlockIMEMode(editorSecondary)');
      assert.equal(h.getAmbientCalls(), 1, 'onEditorInput must invoke triggerAmbientContextDebounced()');
      assert.deepEqual(h.liveLoopSyncTabs, ['tab-b']);
      assert.equal(h.getCursorAuraCalls(), 1);
    }

    // 17b. Same-tab mirroring in #editor-secondary mirrors to #editor without recursive input loops
    {
      const sharedTab = { id: 'tab-shared', title: 'Shared', path: 'C:\\s.md', content: 'old', isDirty: false };
      const h = createSecondaryImeHarness({
        tabs: [sharedTab],
        activeTabId: 'tab-shared',
        secondaryTabId: 'tab-shared',
        primaryValue: 'old',
        secondaryValue: 'new!',
        secondarySelStart: 4,
        secondarySelEnd: 4
      });

      h.dispatch('input', { inputType: 'insertText', data: '!' });

      assert.equal(h.editorEl.value, 'new!', 'same-tab edit in secondary must mirror to primary');
      assert.equal(h.getMirrorCount(), 1, 'mirroring must not cause recursive input loops');
      assert.deepEqual(h.imeSyncCalls, ['secondary']);
    }

    // 17c. click and navigation-key keyup on #editor-secondary call syncCodeBlockIMEMode(editorSecondary)
    {
      const h = createSecondaryImeHarness();

      h.dispatch('click', {});
      assert.deepEqual(h.imeSyncCalls, ['secondary'], 'click on secondary editor must call syncCodeBlockIMEMode(editorSecondary)');

      for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
        h.dispatch('keyup', { key });
      }
      assert.equal(h.imeSyncCalls.length, 9, 'each navigation keyup must call syncCodeBlockIMEMode(editorSecondary)');
      assert.ok(h.imeSyncCalls.every((x) => x === 'secondary'));

      // Non-navigation keyup must not redundantly call syncCodeBlockIMEMode
      h.dispatch('keyup', { key: 'a' });
      assert.equal(h.imeSyncCalls.length, 9, 'non-navigation keyup must not call syncCodeBlockIMEMode');

      // Composing keyup must bail out
      h.ctx.isComposing = true;
      h.dispatch('keyup', { key: 'ArrowRight' });
      assert.equal(h.imeSyncCalls.length, 9, 'composing keyup must not call syncCodeBlockIMEMode');
    }
  }

  // 18. Layout container scroll guards: bind passive scroll listeners per container, never touch ancestor scrolls on editor scroll/select/keyup
  {
    const makeTrackedContainer = (id) => {
      let _scrollTop = 0;
      let _scrollLeft = 0;
      const listeners = [];
      const container = {
        id,
        reads: 0,
        writes: 0,
        listeners,
        addEventListener(type, fn, opts) {
          listeners.push({ type, fn, opts });
        },
        setRawScroll(top, left) {
          _scrollTop = top;
          _scrollLeft = left;
        },
        getRawScroll() {
          return { top: _scrollTop, left: _scrollLeft };
        },
        dispatchScroll() {
          for (const entry of listeners) {
            if (entry.type === 'scroll') entry.fn({});
          }
        }
      };
      Object.defineProperty(container, 'scrollTop', {
        get() {
          container.reads++;
          return _scrollTop;
        },
        set(v) {
          container.writes++;
          _scrollTop = v;
        }
      });
      Object.defineProperty(container, 'scrollLeft', {
        get() {
          container.reads++;
          return _scrollLeft;
        },
        set(v) {
          container.writes++;
          _scrollLeft = v;
        }
      });
      return container;
    };

    const guardSources = [
      'function getLayoutScrollContainers(',
      'function bindLayoutContainerScrollGuards(',
      'function bindSecondaryPaneOnce(',
      'function bindEditorFocusPane(',
      'function bindSecondaryEditorListeners('
    ].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

    // Extract primary editor select & scroll listener registration block directly from app.js
    const primarySelectIdx = APP_SRC.indexOf("editorEl.addEventListener('select', () => {");
    const primaryFocusIdx = APP_SRC.indexOf("function bindEditorFocusPane(", primarySelectIdx);
    assert.ok(primarySelectIdx > 0 && primaryFocusIdx > primarySelectIdx, 'primary select/scroll listeners must exist in app.js');
    const primarySelectScrollSrc = APP_SRC.slice(primarySelectIdx, primaryFocusIdx);

    const appRoot = makeTrackedContainer('app');
    const workspaceEl = makeTrackedContainer('workspace');
    const editorPane = makeTrackedContainer('editor-pane');
    const editorWrapper = makeTrackedContainer('editor-wrapper');
    const secondaryPaneEl = makeTrackedContainer('secondary-pane');
    const secondaryEditorPaneEl = makeTrackedContainer('secondary-editor-pane');
    const secondaryWrapper = makeTrackedContainer('secondary-editor-wrapper');

    const primaryListeners = new Map();
    const editorEl = Object.assign(makeEditor('line1\nline2', 0, 0), {
      parentElement: editorWrapper,
      scrollTop: 120,
      __sykiVirtualEditor: true,
      addEventListener(type, fn, opts) {
        if (!primaryListeners.has(type)) primaryListeners.set(type, []);
        primaryListeners.get(type).push({ fn, opts });
      }
    });

    const secondaryListeners = new Map();
    const rawSecondaryEditor = Object.assign(makeEditor('sec1\nsec2', 0, 0), {
      parentElement: secondaryWrapper,
      scrollTop: 240,
      __sykiVirtualEditor: true,
      addEventListener(type, fn, opts) {
        if (!secondaryListeners.has(type)) secondaryListeners.set(type, []);
        secondaryListeners.get(type).push({ fn, opts });
      }
    });

    const domMap = new Map([
      ['app', appRoot],
      ['secondary-pane', null],
      ['secondary-editor-pane', null],
      ['editor-secondary', null]
    ]);

    const ctx = vm.createContext({
      document: {
        getElementById(id) {
          return domMap.get(id) || null;
        }
      },
      window: {},
      workspaceEl,
      editorPane,
      editorEl,
      lineNumbersEl: { scrollTop: 0 },
      secondaryPane: null,
      secondaryPaneHeader: null,
      secondaryPaneTitle: null,
      btnSecondarySync: null,
      btnSecondaryMode: null,
      btnSecondaryAgent: null,
      btnSecondaryPrint: null,
      btnSecondaryOverflow: null,
      btnSecondaryClose: null,
      secondaryEditorPane: null,
      secondaryLineNumbers: null,
      editorSecondary: null,
      secondaryPreviewPane: null,
      secondaryAgentPane: null,
      secondaryPaneBound: false,
      gutterResizeObserver: null,
      isComposing: false,
      isApplyingUndoRedo: false,
      isMirroringEditor: false,
      isPreviewMode: false,
      activePane: 'primary',
      activeTabId: 't1',
      secondaryTabId: 't2',
      cachedPrimaryScrollTop: 0,
      cachedSecondaryScrollTop: 0,
      lastSyncedPrimaryGutterScrollTop: 0,
      lastSyncedSecondaryGutterScrollTop: 0,
      ghostSuggestion: null,
      findReplaceBar: null,
      tabUndoHistory: null,
      agentBridge: null,
      pendingCompositionSnap: new WeakMap(),
      suppressAutoHistoryDepth: 0,
      layoutScrollContainers: null,
      boundLayoutScrollContainers: new WeakSet(),
      scheduleUpdateStatusBar() {},
      triggerCursorAuraDebounced() {},
      hideCursorAura() {},
      syncGhostScroll() {},
      syncCodeBlockIMEMode() {},
      updatePaneFocusClasses() {},
      searchMatches() {},
      warmEditorToolsLazily() {},
      captureBeforeInputHint() {},
      handleZenkakuGuardOnCompositionEnd: () => false,
      onEditorInput() {},
      updateImeGuardianFenceCacheOnInput() {},
      getTab: () => null,
      handleUndoRedoKeydown: () => false,
      handleEditorSmartKeydown: () => false,
      applyTabIndent() {},
      handleEditorPaste() {}
    });

    vm.runInContext(`${guardSources}\nbindLayoutContainerScrollGuards();\n${primarySelectScrollSrc}`, ctx);

    const primaryContainers = [appRoot, workspaceEl, editorPane, editorWrapper];
    const secondaryContainers = [secondaryPaneEl, secondaryEditorPaneEl, secondaryWrapper];
    const allContainers = [...primaryContainers, ...secondaryContainers];

    // 18a. Initial boot binds passive scroll guards once on primary containers only
    for (const c of primaryContainers) {
      assert.equal(c.listeners.length, 1, `${c.id} must have 1 scroll listener bound at boot`);
      assert.equal(c.listeners[0].type, 'scroll');
      assert.equal(c.listeners[0].opts && c.listeners[0].opts.passive, true);
      assert.equal(c.reads, 0, `${c.id} scroll offsets must not be read during bind`);
    }
    for (const c of secondaryContainers) {
      assert.equal(c.listeners.length, 0, `${c.id} must not be bound before secondary pane mounts`);
    }

    // 18b. Primary editor scroll and select do not read or write any ancestor container scrollTop/scrollLeft
    for (const entry of (primaryListeners.get('scroll') || [])) entry.fn({});
    for (const entry of (primaryListeners.get('select') || [])) entry.fn({});
    assert.equal(ctx.cachedPrimaryScrollTop, 120, 'primary scroll must still update cachedPrimaryScrollTop');
    for (const c of allContainers) {
      assert.equal(c.reads, 0, `primary editor scroll/select must not read ${c.id} scroll offsets`);
      assert.equal(c.writes, 0, `primary editor scroll/select must not write ${c.id} scroll offsets`);
    }

    // 18c. Lazily mounting secondary pane via bindSecondaryPaneOnce refreshes and binds secondary containers without re-binding primary
    domMap.set('secondary-pane', secondaryPaneEl);
    domMap.set('secondary-editor-pane', secondaryEditorPaneEl);
    domMap.set('editor-secondary', rawSecondaryEditor);
    vm.runInContext('bindSecondaryPaneOnce();', ctx);

    for (const c of allContainers) {
      assert.equal(c.listeners.length, 1, `${c.id} must have exactly 1 passive scroll guard after bindSecondaryPaneOnce`);
      assert.equal(c.listeners[0].type, 'scroll');
      assert.equal(c.listeners[0].opts && c.listeners[0].opts.passive, true);
      assert.equal(c.reads, 0, `${c.id} scroll offsets must not be read during secondary bind`);
    }

    // 18d. Secondary editor scroll, keyup, and select do not read or write any ancestor container scrollTop/scrollLeft
    for (const entry of (secondaryListeners.get('scroll') || [])) entry.fn({});
    for (const entry of (secondaryListeners.get('keyup') || [])) entry.fn({ key: 'ArrowDown' });
    for (const entry of (secondaryListeners.get('select') || [])) entry.fn({});
    assert.equal(ctx.cachedSecondaryScrollTop, 240, 'secondary scroll must still update cachedSecondaryScrollTop');
    for (const c of allContainers) {
      assert.equal(c.reads, 0, `secondary editor scroll/keyup/select must not read ${c.id} scroll offsets`);
      assert.equal(c.writes, 0, `secondary editor scroll/keyup/select must not write ${c.id} scroll offsets`);
    }

    // 18e. A scroll event on an outer layout container resets only that container's scrollTop/scrollLeft to 0
    editorWrapper.setRawScroll(48, 12);
    secondaryPaneEl.setRawScroll(30, 5);
    editorWrapper.dispatchScroll();

    assert.deepEqual(editorWrapper.getRawScroll(), { top: 0, left: 0 }, 'scrolled layout container must reset to 0,0');
    assert.deepEqual(secondaryPaneEl.getRawScroll(), { top: 30, left: 5 }, 'other layout containers must not be touched');
    for (const c of allContainers) {
      if (c === editorWrapper) continue;
      assert.equal(c.reads, 0, `scrolling editor-wrapper must not read ${c.id} scroll offsets`);
      assert.equal(c.writes, 0, `scrolling editor-wrapper must not write ${c.id} scroll offsets`);
    }

    secondaryPaneEl.dispatchScroll();
    assert.deepEqual(secondaryPaneEl.getRawScroll(), { top: 0, left: 0 }, 'secondary layout container must reset on its own scroll event');

    // 18f. Repeated refresh binds do not duplicate listeners
    vm.runInContext('bindLayoutContainerScrollGuards(true);', ctx);
    for (const c of allContainers) {
      assert.equal(c.listeners.length, 1, `${c.id} must remain bound once via WeakSet`);
    }

    // 18g. Legacy rAF reset hooks are completely removed from app.js
    assert.ok(!APP_SRC.includes('scheduleResetLayoutContainerScrolls'), 'scheduleResetLayoutContainerScrolls must be removed from app.js');
    assert.ok(!APP_SRC.includes('resetLayoutContainerScrolls'), 'resetLayoutContainerScrolls must be removed from app.js');
  }

  console.log('All split-pane targeting regression tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
