// Split-pane targeting regression tests for frontend/js/app.js.
// Verifies paired { editor, tab, previewPane } resolution across Mermaid, AI image/prompt,
// PNG export, ambient context, terminal summary, and side-preview relative link handlers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFunctionSource(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start !== -1, `Expected function not found in app.js: ${signature}`);
  let parenDepth = 0;
  let seenParams = false;
  let braceDepth = 0;
  let inFunc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (!inFunc) {
      if (ch === '(') {
        parenDepth++;
        seenParams = true;
      } else if (ch === ')') {
        parenDepth--;
      } else if (ch === '{' && seenParams && parenDepth === 0) {
        braceDepth = 1;
        inFunc = true;
      }
      continue;
    }
    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Could not find closing brace for ${signature}`);
}

const FN_SOURCES = [
  'function getTab(',
  'function getActiveEditor(',
  'function getActiveTab(',
  'function getActivePaneTarget(',
  'function insertCancellableLLMAnchor(',
  'async function convertSelectionToMermaid(',
  'function extractMermaidAtCursor(',
  'async function generateImageFromMermaid(',
  'async function generateImagePromptFromMermaid(',
  'async function renderMermaidToImage(',
  'function triggerAmbientContextImmediate(',
  'function summarizeTerminalOutputToLeftNote('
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

  const statAmbientContainer = {
    hidden: true,
    innerHTML: '',
    classList: {
      add(cls) { if (cls === 'hidden') statAmbientContainer.hidden = true; },
      remove(cls) { if (cls === 'hidden') statAmbientContainer.hidden = false; }
    },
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
      async saveAsset(noteDir, ext, base64Data) {
        calls.push(['saveAsset', noteDir, ext]);
        return { RelPath: 'assets/diagram.png' };
      }
    }
  };

  const sandboxDocument = {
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
    workspaceNotes: opts.workspaceNotes || [],
    config: {
      general: { diagramDetail: 'balanced', diagramStyle: 'material', language: 'en' },
      text: { baseUrl: 'http://localhost:11434', apiKey: '' },
      image: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'test-key', model: 'gemini-test' },
      vision: {}
    },
    DEGRAM_MERMAID_SYSTEM_PROMPT: 'sys',
    async ensureFeature() {},
    clearGhostText() {},
    showMessage(msg) { calls.push(['showMessage', msg]); },
    t: (k) => k,
    genReqId: (prefix) => `${prefix}1`,
    uniqueAnchorLabel: (_tabId, label) => label,
    escapeHtml: (s) => String(s),
    borrowedApiKey: () => '',
    async ensureMermaidLibraries() {},
    applyMermaidTone: () => 'dark',
    removeMermaidLeftovers() {},
    async rasterizeMermaidSvgToCanvas() {
      return { toDataURL: () => 'data:image/png;base64,AAAA' };
    },
    async writeCanvasPngToClipboard() { return true; },
    downloadCanvasAsPng() {},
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

  vm.createContext(sandbox);
  vm.runInContext(
    `${FN_SOURCES}\nObject.assign(this, { getActivePaneTarget, extractMermaidAtCursor, convertSelectionToMermaid, generateImageFromMermaid, generateImagePromptFromMermaid, renderMermaidToImage, triggerAmbientContextImmediate, summarizeTerminalOutputToLeftNote });`,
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
    statAmbientContainer,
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

    // When secondaryTabId does not exist, fall back to primary pair
    h.sandbox.secondaryViewMode = 'editor';
    h.sandbox.secondaryTabId = 'missing-tab';
    const priMissing = h.sandbox.getActivePaneTarget();
    assert.equal(priMissing.pane, 'primary');
    assert.strictEqual(priMissing.editor, h.editorEl);
    assert.strictEqual(priMissing.tab, h.tabA);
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

  // 5. generateImagePromptFromMermaid in secondary pane reads/writes secondary only
  {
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
    assert.ok(h.ambientChildren[0].innerHTML.includes('Rust Guide'), 'should match secondary editor keywords');
    assert.ok(!h.ambientChildren[0].innerHTML.includes('Note B Self'), 'must exclude secondary tab path');
    assert.ok(!h.ambientChildren[0].innerHTML.includes('Note A'), 'must not match primary editor keywords');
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
    const bridgeEnd = APP_SRC.indexOf('\n  // Expose test and screenshot automation helpers safely', bridgeStart);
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

  console.log('All split-pane targeting regression tests passed.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
