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

function createHarness(initialValue = 'Hello world') {
  const events = [];
  const registered = [];
  const listed = [];
  let insertArgs = null;

  const editorEl = {
    value: initialValue,
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
      events.push(['setSelectionRange', start, end]);
    }
  };

  const sandbox = {
    Object,
    editorEl,
    insertTextWithUndo(text, targetEditor) {
      insertArgs = { text, targetEditor };
      events.push(['insertTextWithUndo', text, targetEditor]);
      const target = targetEditor || editorEl;
      const before = target.value.slice(0, target.selectionStart);
      const after = target.value.slice(target.selectionEnd);
      target.value = before + text + after;
      const caret = target.selectionStart + text.length;
      target.selectionStart = caret;
      target.selectionEnd = caret;
    },
    renderTabs() {
      events.push(['renderTabs', tabState.content, tabState.isDirty]);
    },
    updateLineNumbers() {
      events.push(['updateLineNumbers']);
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

  const tabState = {
    id: 'tab-1',
    content: initialValue,
    isDirty: false
  };

  vm.createContext(sandbox);
  vm.runInContext(`${HELPER_SRC}\nthis.insertCancellableLLMAnchor = insertCancellableLLMAnchor;`, sandbox);

  return {
    insertCancellableLLMAnchor: sandbox.insertCancellableLLMAnchor,
    editorEl,
    tab: tabState,
    events,
    registered,
    listed,
    getInsertArgs: () => insertArgs
  };
}

console.log('=== Cancellable LLM Anchor Helper Tests ===');

// 1. Default prefix, collapsed range, undefined targetEditor, exact step ordering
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
  assert.equal(h.getInsertArgs().targetEditor, undefined, 'targetEditor should forward as undefined when omitted');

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

// 5. summarizeTerminalOutputToLeftNote explicitly forwards targetEditor: editorEl and prefix
{
  const summarizeSrc = extractFunctionSource(APP_SRC, 'function summarizeTerminalOutputToLeftNote(');
  assert.ok(
    /targetEditor\s*:\s*editorEl/.test(summarizeSrc),
    'summarizeTerminalOutputToLeftNote must pass targetEditor: editorEl'
  );
  assert.ok(
    /selectionStart\s*:\s*start/.test(summarizeSrc) && /selectionEnd\s*:\s*end/.test(summarizeSrc),
    'summarizeTerminalOutputToLeftNote must preserve non-collapsed [start, end] selection range'
  );
}

console.log('All cancellable LLM anchor helper tests passed.');
