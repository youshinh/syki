// Unit and delegation tests for insertCancellableLLMAnchor in frontend/js/app.js.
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

const HELPER_SRC = extractFunctionSource(APP_SRC, 'function insertCancellableLLMAnchor(');

function createHarness(initialValue = 'Hello world', opts = {}) {
  const events = [];
  const registered = [];
  const listed = [];
  let insertArgs = null;

  function makeEditor(val, name) {
    return {
      _name: name,
      value: val,
      selectionStart: 0,
      selectionEnd: 0,
      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
        events.push([name === 'secondary' ? 'secondarySetSelectionRange' : 'setSelectionRange', start, end]);
      }
    };
  }

  const editorEl = makeEditor(initialValue, 'primary');
  const editorSecondary = makeEditor(
    opts.secondaryValue !== undefined ? opts.secondaryValue : 'Secondary note',
    'secondary'
  );
  let activeEditor = opts.activeEditor === 'secondary' ? editorSecondary : editorEl;

  const tabState = {
    id: opts.tabId || 'tab-1',
    content: opts.tabContent !== undefined ? opts.tabContent : initialValue,
    isDirty: false
  };

  const sandbox = {
    Object,
    editorEl,
    editorSecondary,
    isSplitMode: Boolean(opts.isSplitMode),
    secondaryViewMode: opts.secondaryViewMode || 'editor',
    activeTabId: opts.activeTabId !== undefined ? opts.activeTabId : 'tab-1',
    secondaryTabId: opts.secondaryTabId !== undefined ? opts.secondaryTabId : null,
    isPreviewMode: Boolean(opts.isPreviewMode),
    cachedLineCount: 42,
    getActiveEditor() {
      return activeEditor;
    },
    insertTextWithUndo(text, targetEditor) {
      insertArgs = { text, targetEditor };
      events.push(['insertTextWithUndo', text, targetEditor]);
      const target = targetEditor || activeEditor;
      const before = target.value.slice(0, target.selectionStart);
      const after = target.value.slice(target.selectionEnd);
      target.value = before + text + after;
      const caret = target.selectionStart + text.length;
      target.selectionStart = caret;
      target.selectionEnd = caret;
    },
    mirrorEditorText(dst, src) {
      dst.value = src.value;
      events.push(['mirrorEditorText', dst._name, src._name]);
    },
    renderTabs() {
      events.push(['renderTabs', tabState.content, tabState.isDirty]);
    },
    updateLineNumbers() {
      events.push(['updateLineNumbers']);
    },
    updateSecondaryLineNumbers() {
      events.push(['updateSecondaryLineNumbers']);
    },
    renderPreview() {
      events.push(['renderPreview']);
    },
    renderSecondaryPreview() {
      events.push(['renderSecondaryPreview']);
    },
    updateStatusBar() {
      events.push(['updateStatusBar']);
    },
    registerPendingLLMRequest(reqId, info) {
      const normalized = Object.assign({}, info);
      registered.push({ reqId, info: normalized });
      events.push(['registerPendingLLMRequest', reqId, normalized]);
    },
    listCancellableRequest(reqId, anchorId) {
      listed.push({ reqId, anchorId });
      events.push(['listCancellableRequest', reqId, anchorId]);
    },
    updateLLMIndicator() {
      events.push(['updateLLMIndicator']);
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(`${HELPER_SRC}\nthis.insertCancellableLLMAnchor = insertCancellableLLMAnchor;`, sandbox);

  return {
    insertCancellableLLMAnchor: sandbox.insertCancellableLLMAnchor,
    editorEl,
    editorSecondary,
    tab: tabState,
    events,
    registered,
    listed,
    sandbox,
    getInsertArgs: () => insertArgs
  };
}

console.log('=== Cancellable LLM Anchor Helper Tests ===');

// 1. Default prefix, collapsed range, undefined targetEditor resolves via getActiveEditor(), exact step ordering
{
  const h = createHarness('alpha beta');
  h.insertCancellableLLMAnchor({
    reqId: 'img_1',
    anchorId: '[Generating image...]',
    tab: h.tab,
    selectionStart: 5,
    selectionEnd: 5
  });

  const expectedInsertion = '\n\n[Generating image...]\n\n';
  assert.equal(h.editorEl.value, `alpha${expectedInsertion} beta`);
  assert.equal(h.tab.content, h.editorEl.value);
  assert.equal(h.tab.isDirty, true);
  assert.strictEqual(h.getInsertArgs().targetEditor, h.editorEl, 'omitted targetEditor should resolve via getActiveEditor()');

  assert.deepEqual(
    h.events.map((e) => e[0]),
    [
      'setSelectionRange',
      'insertTextWithUndo',
      'renderTabs',
      'updateLineNumbers',
      'updateStatusBar',
      'registerPendingLLMRequest',
      'listCancellableRequest',
      'updateLLMIndicator'
    ],
    'helper must execute all steps in the exact expected order'
  );
  // renderTabs must observe the synced tab.content and tab.isDirty
  assert.deepEqual(h.events[2], ['renderTabs', h.editorEl.value, true]);

  assert.equal(h.registered.length, 1);
  assert.deepEqual(h.registered[0], {
    reqId: 'img_1',
    info: {
      tabId: 'tab-1',
      anchorId: '[Generating image...]',
      persistedText: expectedInsertion,
      persistRestore: '',
      listed: true
    }
  });
  assert.deepEqual(h.listed, [{ reqId: 'img_1', anchorId: '[Generating image...]' }]);
}

// 2. Non-collapsed range replacement, empty prefix, explicit targetEditor
{
  const h = createHarness('line1\nreplace-me\nline3');
  h.insertCancellableLLMAnchor({
    reqId: 'pty_sum_2',
    anchorId: '[Summarizing terminal output...]',
    tab: h.tab,
    selectionStart: 6,
    selectionEnd: 16,
    prefix: '',
    targetEditor: h.editorEl
  });

  const expectedInsertion = '[Summarizing terminal output...]\n\n';
  assert.equal(h.editorEl.value, `line1\n${expectedInsertion}\nline3`);
  assert.equal(h.tab.content, h.editorEl.value);
  assert.equal(h.tab.isDirty, true);
  assert.strictEqual(h.getInsertArgs().targetEditor, h.editorEl, 'explicit targetEditor must be forwarded');
  assert.deepEqual(h.events[0], ['setSelectionRange', 6, 16]);
  assert.equal(h.registered[0].info.persistedText, expectedInsertion);
}

// 3. Optional extraRequestInfo is merged into registerPendingLLMRequest while preserving listed: true
{
  const h = createHarness('diagram notes');
  h.insertCancellableLLMAnchor({
    reqId: 'mermaid_3',
    anchorId: '[Generating Mermaid...]',
    tab: h.tab,
    selectionStart: 13,
    selectionEnd: 13,
    extraRequestInfo: {
      isSykiDiagram: true,
      openPreviewOnComplete: true
    }
  });

  assert.deepEqual(h.registered[0].info, {
    tabId: 'tab-1',
    anchorId: '[Generating Mermaid...]',
    persistedText: '\n\n[Generating Mermaid...]\n\n',
    persistRestore: '',
    isSykiDiagram: true,
    openPreviewOnComplete: true,
    listed: true
  });
}

// 4. All four workflows delegate to insertCancellableLLMAnchor and do not duplicate listCancellableRequest inline
const EXPECTED_DELEGATORS = [
  'async function convertSelectionToMermaid(',
  'async function generateImageFromMermaid(',
  'async function generateImagePromptFromMermaid(',
  'function summarizeTerminalOutputToLeftNote('
];

for (const sig of EXPECTED_DELEGATORS) {
  const fnSrc = extractFunctionSource(APP_SRC, sig);
  assert.ok(
    fnSrc.includes('insertCancellableLLMAnchor('),
    `${sig} must delegate to insertCancellableLLMAnchor`
  );
  assert.ok(
    !fnSrc.includes('listCancellableRequest('),
    `${sig} must not call listCancellableRequest directly after delegation`
  );
  assert.ok(
    !fnSrc.includes('registerPendingLLMRequest('),
    `${sig} must not call registerPendingLLMRequest directly after delegation`
  );
}

// 5. summarizeTerminalOutputToLeftNote explicitly forwards targetEditor: editorEl, getTab(activeTabId), and prefix
{
  const summarizeSrc = extractFunctionSource(APP_SRC, 'function summarizeTerminalOutputToLeftNote(');
  assert.ok(
    /getTab\(\s*activeTabId\s*\)/.test(summarizeSrc),
    'summarizeTerminalOutputToLeftNote must resolve getTab(activeTabId) to match targetEditor: editorEl'
  );
  assert.ok(
    /targetEditor\s*:\s*editorEl/.test(summarizeSrc),
    'summarizeTerminalOutputToLeftNote must pass targetEditor: editorEl'
  );
  assert.ok(
    /selectionStart\s*:\s*start/.test(summarizeSrc) && /selectionEnd\s*:\s*end/.test(summarizeSrc),
    'summarizeTerminalOutputToLeftNote must preserve non-collapsed [start, end] selection range'
  );
}

// 6. Explicit targetEditor: editorSecondary updates tab.content from editorSecondary, refreshes secondary gutter, leaves editorEl untouched
{
  const h = createHarness('Primary note A', {
    secondaryValue: 'Secondary note B',
    tabId: 'tab-b',
    tabContent: 'Secondary note B',
    activeTabId: 'tab-a',
    secondaryTabId: 'tab-b',
    isSplitMode: true,
    activeEditor: 'secondary'
  });

  h.insertCancellableLLMAnchor({
    reqId: 'mermaid_sec_1',
    anchorId: '[Generating Mermaid...]',
    tab: h.tab,
    selectionStart: 16,
    selectionEnd: 16,
    targetEditor: h.editorSecondary
  });

  const expectedInsertion = '\n\n[Generating Mermaid...]\n\n';
  assert.equal(h.editorEl.value, 'Primary note A', 'primary editor must remain untouched');
  assert.equal(h.editorSecondary.value, `Secondary note B${expectedInsertion}`);
  assert.equal(h.tab.content, h.editorSecondary.value, 'tab.content must sync from editorSecondary.value');
  assert.equal(h.tab.isDirty, true);
  assert.strictEqual(h.getInsertArgs().targetEditor, h.editorSecondary);
  assert.deepEqual(
    h.events.map((e) => e[0]),
    [
      'secondarySetSelectionRange',
      'insertTextWithUndo',
      'renderTabs',
      'updateSecondaryLineNumbers',
      'updateStatusBar',
      'registerPendingLLMRequest',
      'listCancellableRequest',
      'updateLLMIndicator'
    ]
  );
}

// 7. Same tab open in both panes mirrors content from editorSecondary to editorEl and refreshes primary gutter/preview
{
  const h = createHarness('Shared note', {
    secondaryValue: 'Shared note',
    tabId: 'tab-1',
    tabContent: 'Shared note',
    activeTabId: 'tab-1',
    secondaryTabId: 'tab-1',
    isSplitMode: true,
    isPreviewMode: true,
    activeEditor: 'secondary'
  });

  h.insertCancellableLLMAnchor({
    reqId: 'img_mirror_1',
    anchorId: '[Generating image...]',
    tab: h.tab,
    selectionStart: 11,
    selectionEnd: 11,
    targetEditor: h.editorSecondary
  });

  assert.equal(h.editorEl.value, h.editorSecondary.value, 'primary editor must mirror secondary editor when same tab is open in both panes');
  assert.equal(h.tab.content, h.editorSecondary.value);
  assert.ok(h.events.some((e) => e[0] === 'mirrorEditorText' && e[1] === 'primary' && e[2] === 'secondary'));
  assert.ok(h.events.some((e) => e[0] === 'updateLineNumbers'));
  assert.ok(h.events.some((e) => e[0] === 'renderPreview'));
}

// 8. Primary edit mirrors to secondary editor when same tab is open in both panes
{
  const h = createHarness('Shared note', {
    secondaryValue: 'Shared note',
    tabId: 'tab-1',
    tabContent: 'Shared note',
    activeTabId: 'tab-1',
    secondaryTabId: 'tab-1',
    isSplitMode: true,
    secondaryViewMode: 'editor',
    activeEditor: 'primary'
  });

  h.insertCancellableLLMAnchor({
    reqId: 'img_mirror_2',
    anchorId: '[Generating image...]',
    tab: h.tab,
    selectionStart: 11,
    selectionEnd: 11,
    targetEditor: h.editorEl
  });

  assert.equal(h.editorSecondary.value, h.editorEl.value, 'secondary editor must mirror primary editor when same tab is open in both panes');
  assert.ok(h.events.some((e) => e[0] === 'mirrorEditorText' && e[1] === 'secondary' && e[2] === 'primary'));
  assert.ok(h.events.some((e) => e[0] === 'updateSecondaryLineNumbers'));
}

// 9. applyAnchorReplacement schedules gutter/status bar updates and avoids redundant/double renderTabs calls
{
  const APPLY_SRC = extractFunctionSource(APP_SRC, 'function applyAnchorReplacement(');
  const GAP_SRC = extractFunctionSource(APP_SRC, 'function anchorGap(');
  const EON_SRC = extractFunctionSource(APP_SRC, 'function endOfNoteInsertion(');

  function createApplyHarness(opts = {}) {
    const calls = [];
    const tab = {
      id: opts.tabId || 'tab-1',
      content: opts.initialContent !== undefined ? opts.initialContent : 'Hello [WAIT] world',
      isDirty: Boolean(opts.initialDirty),
    };
    const editorEl = { value: tab.content };
    const editorSecondary = { value: opts.secondaryValue !== undefined ? opts.secondaryValue : tab.content };
    const sandbox = {
      editorEl,
      editorSecondary,
      isSplitMode: Boolean(opts.isSplitMode),
      secondaryViewMode: opts.secondaryViewMode || 'editor',
      activeTabId: opts.activeTabId !== undefined ? opts.activeTabId : tab.id,
      secondaryTabId: opts.secondaryTabId !== undefined ? opts.secondaryTabId : null,
      isPreviewMode: Boolean(opts.isPreviewMode),
      cachedLineCount: 10,
      getTab: (id) => (id === tab.id ? tab : null),
      getActiveEditor: () => (opts.activeEditor === 'secondary' ? editorSecondary : editorEl),
      replaceAnchorWithUndo(anchorId, replacement, targetEd) {
        calls.push(['replaceAnchorWithUndo', targetEd === editorSecondary ? 'secondary' : 'primary']);
        const at = targetEd.value.indexOf(anchorId);
        if (at !== -1) {
          targetEd.value = targetEd.value.slice(0, at) + replacement + targetEd.value.slice(at + anchorId.length);
        } else {
          targetEd.value += replacement;
        }
        // Simulate onEditorInput marking tab dirty when input event fires
        if (opts.simulateInputDirty !== false) tab.isDirty = true;
      },
      renderTabs() { calls.push(['renderTabs', tab.isDirty]); },
      updateLineNumbers() { calls.push(['updateLineNumbers']); },
      scheduleUpdateLineNumbers() { calls.push(['scheduleUpdateLineNumbers']); },
      updateSecondaryLineNumbers() { calls.push(['updateSecondaryLineNumbers']); },
      scheduleUpdateSecondaryLineNumbers() { calls.push(['scheduleUpdateSecondaryLineNumbers']); },
      updateStatusBar() { calls.push(['updateStatusBar']); },
      scheduleUpdateStatusBar() { calls.push(['scheduleUpdateStatusBar']); },
      mirrorEditorText(dst, src) { dst.value = src.value; calls.push(['mirrorEditorText']); },
      renderPreview() { calls.push(['renderPreview']); },
      renderSecondaryPreview() { calls.push(['renderSecondaryPreview']); },
    };
    vm.createContext(sandbox);
    vm.runInContext(`${GAP_SRC}\n${EON_SRC}\n${APPLY_SRC}\nthis.applyAnchorReplacement = applyAnchorReplacement;`, sandbox);
    return { applyAnchorReplacement: sandbox.applyAnchorReplacement, tab, editorEl, editorSecondary, calls };
  }

  // 9a. Primary pane: uses scheduled updates and skips redundant renderTabs when onEditorInput already marked dirty
  {
    const h = createApplyHarness({ initialContent: 'Hello [WAIT] world', initialDirty: false });
    assert.strictEqual(h.applyAnchorReplacement('tab-1', '[WAIT]', 'DONE'), true);
    assert.strictEqual(h.tab.content, 'Hello DONE world');
    assert.strictEqual(h.tab.isDirty, true);
    assert.ok(h.calls.some((c) => c[0] === 'scheduleUpdateLineNumbers'));
    assert.ok(h.calls.some((c) => c[0] === 'scheduleUpdateStatusBar'));
    assert.ok(!h.calls.some((c) => c[0] === 'updateLineNumbers'), 'must not call synchronous updateLineNumbers');
    assert.ok(!h.calls.some((c) => c[0] === 'updateStatusBar'), 'must not call synchronous updateStatusBar');
    assert.strictEqual(h.calls.filter((c) => c[0] === 'renderTabs').length, 0, 'no redundant renderTabs when already dirty');
  }

  // 9b. Primary pane baseline restoration: calls renderTabs at most once when reverting dirty -> clean
  {
    const h = createApplyHarness({ initialContent: 'Hello [WAIT] world', initialDirty: false });
    assert.strictEqual(
      h.applyAnchorReplacement('tab-1', '[WAIT]', '', { content: 'Hello  world', dirty: false }),
      true
    );
    assert.strictEqual(h.tab.content, 'Hello  world');
    assert.strictEqual(h.tab.isDirty, false);
    const renderCalls = h.calls.filter((c) => c[0] === 'renderTabs');
    assert.strictEqual(renderCalls.length, 1, 'baseline restoration must call renderTabs once, not twice');
    assert.strictEqual(renderCalls[0][1], false);
  }

  // 9c. Background tab baseline restoration on clean tab: 0 renderTabs calls
  {
    const h = createApplyHarness({
      initialContent: 'Hello [WAIT] world',
      initialDirty: false,
      activeTabId: 'other-tab',
    });
    assert.strictEqual(
      h.applyAnchorReplacement('tab-1', '[WAIT]', '', { content: 'Hello  world', dirty: false }),
      true
    );
    assert.strictEqual(h.tab.content, 'Hello  world');
    assert.strictEqual(h.tab.isDirty, false);
    assert.strictEqual(h.calls.filter((c) => c[0] === 'renderTabs').length, 0);
  }

  // 9d. Background tab normal replacement on clean tab: marks dirty and calls renderTabs once
  {
    const h = createApplyHarness({
      initialContent: 'Hello [WAIT] world',
      initialDirty: false,
      activeTabId: 'other-tab',
    });
    assert.strictEqual(h.applyAnchorReplacement('tab-1', '[WAIT]', 'DONE'), true);
    assert.strictEqual(h.tab.content, 'Hello DONE world');
    assert.strictEqual(h.tab.isDirty, true);
    assert.strictEqual(h.calls.filter((c) => c[0] === 'renderTabs').length, 1);
  }
}

console.log('All cancellable LLM anchor helper tests passed.');
