const { readAppSources } = require('../../tests/helpers/source_extract');
// Regression tests for plain text export argument contract and filename sanitization in frontend/js/app.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const APP_SRC = readAppSources(__dirname);
const NoteTitle = require('./note_title.js');

const PANE_TARGET_SRC = [
  'function getTab(',
  'function getActiveEditor(',
  'function getActiveTab(',
  'function getActivePaneTarget(',
].map((sig) => extractFunctionSource(APP_SRC, sig)).join('\n\n');

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, `Could not find start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, `Could not find end marker: ${endMarker}`);
  return src.slice(start, end);
}

const EXPORT_PLAIN_TEXT_SRC = extractSlice(
  APP_SRC,
  '// Explicit Plain Text Export (.txt with stripped markdown formatting)',
  'let htmlExportLoadingPromise = null;'
);

function createHarness(opts = {}) {
  const calls = [];
  const messages = [];
  let rendererLoaded = false;
  const tab = opts.tab || {
    id: 'tab-1',
    title: 'Meeting Notes.md',
    content: '# Original',
    encoding: 'Shift_JIS',
    dirty: false,
    path: 'C:\\notes\\Meeting Notes.md',
  };
  const editor = opts.editor !== undefined ? opts.editor : { value: '# Live Editor Content\n**Bold**' };

  const sandbox = {
    window: {
      NoteTitle: opts.noNoteTitle ? null : NoteTitle,
      backend: opts.noBackend ? null : {
        exportPlainTextAs: async (...args) => {
          calls.push(args);
          if (opts.rejectWith) throw new Error(opts.rejectWith);
          return opts.result !== undefined ? opts.result : { path: 'C:\\export\\Meeting Notes.txt', title: 'Meeting Notes.txt' };
        },
      },
    },
    getActiveTab: () => tab,
    getActiveEditor: () => editor,
    getActivePaneTarget: () => ({ pane: 'primary', editor, tab, previewPane: null }),
    withNativeDialog: async (fn) => fn(),
    ensureRendererLibraries: async () => { rendererLoaded = true; },
    t: (key) => ({
      untitled: opts.untitledLabel || 'Untitled',
      exportPlainTextSuccess: 'Exported plain text: ',
      exportPlainTextError: 'Export error: ',
    }[key] || key),
    goErr: (e) => String(e),
    showMessage: (msg, ms, extra) => messages.push({ msg, ms, extra }),
  };

  vm.runInNewContext(`${EXPORT_PLAIN_TEXT_SRC}\nthis.__exports = { buildPlainTextExportName, exportPlainText };`, sandbox);
  return {
    ...sandbox.__exports,
    tab,
    calls,
    messages,
    wasRendererLoaded: () => rendererLoaded,
  };
}

function createSplitExportHarness(opts = {}) {
  const calls = [];
  const messages = [];
  const tabA = Object.assign({
    id: 'tab-a',
    title: 'Note A.md',
    content: '# Stored A',
    encoding: 'UTF-8',
    isDirty: false,
    path: 'C:\\notes\\Note A.md',
  }, opts.tabA || {});
  const tabB = Object.assign({
    id: 'tab-b',
    title: 'Note B.md',
    content: '# Stored B',
    encoding: 'Shift_JIS',
    isDirty: false,
    path: 'C:\\notes\\Note B.md',
  }, opts.tabB || {});
  const editorEl = { value: opts.primaryValue !== undefined ? opts.primaryValue : '# Live A' };
  const editorSecondary = { value: opts.secondaryValue !== undefined ? opts.secondaryValue : '# Live B' };

  const sandbox = {
    window: {
      NoteTitle,
      backend: {
        exportPlainTextAs: async (...args) => {
          calls.push(args);
          return { path: `C:\\export\\${args[2]}`, title: args[2] };
        },
      },
    },
    tabs: [tabA, tabB],
    isSplitMode: opts.isSplitMode !== undefined ? opts.isSplitMode : true,
    activePane: opts.activePane || 'secondary',
    secondaryViewMode: opts.secondaryViewMode || 'preview',
    activeTabId: tabA.id,
    secondaryTabId: tabB.id,
    editorEl,
    editorSecondary,
    previewPane: null,
    secondaryPreviewPane: null,
    withNativeDialog: async (fn) => fn(),
    ensureRendererLibraries: async () => {},
    t: (key) => ({
      untitled: 'Untitled',
      exportPlainTextSuccess: 'Exported plain text: ',
      exportPlainTextError: 'Export error: ',
    }[key] || key),
    goErr: (e) => String(e),
    showMessage: (msg, ms, extra) => messages.push({ msg, ms, extra }),
  };

  vm.runInNewContext(
    `${PANE_TARGET_SRC}\n${EXPORT_PLAIN_TEXT_SRC}\nthis.__exports = { exportPlainText, getActiveTab, getActivePaneTarget };`,
    sandbox
  );
  return { ...sandbox.__exports, sandbox, tabA, tabB, editorEl, editorSecondary, calls, messages };
}

async function run() {
  // 1. Filename sanitization & fallback cases
  {
    const h = createHarness();
    assert.equal(h.buildPlainTextExportName('Meeting Notes.md', 'Untitled'), 'Meeting Notes.txt');
    assert.equal(h.buildPlainTextExportName('already.txt', 'Untitled'), 'already.txt');
    assert.equal(h.buildPlainTextExportName('Report: Q1/Q2?.md', 'Untitled'), 'Report Q1 Q2.txt');
    assert.equal(h.buildPlainTextExportName('CON.md', 'Untitled'), '_CON.txt');
    assert.equal(h.buildPlainTextExportName('', 'Untitled'), 'Untitled.txt');
    assert.equal(h.buildPlainTextExportName('   ...   ', '無題'), '無題.txt');
    assert.equal(h.buildPlainTextExportName('.md', '   '), 'untitled.txt');
  }

  // 2. Passes (content, encoding, defaultTxtName) without mutating tab or loading renderer
  {
    const h = createHarness();
    await h.exportPlainText();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0], ['# Live Editor Content\n**Bold**', 'Shift_JIS', 'Meeting Notes.txt']);
    assert.equal(h.tab.content, '# Original', 'must not mutate tab.content');
    assert.equal(h.tab.dirty, false, 'must not mutate tab.dirty');
    assert.equal(h.tab.path, 'C:\\notes\\Meeting Notes.md', 'must not mutate tab.path');
    assert.equal(h.wasRendererLoaded(), false, 'must not trigger lazy renderer loading');
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].msg, 'Exported plain text: Meeting Notes.txt');
  }

  // 3. Defaults missing encoding to UTF-8 and falls back to untitled name when title is empty
  {
    const h = createHarness({
      tab: { id: 'tab-2', title: '   ', content: 'body', encoding: '', dirty: true, path: '' },
      editor: null,
      result: null, // User cancels save dialog
    });
    await h.exportPlainText();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0], ['body', 'UTF-8', 'Untitled.txt']);
    assert.equal(h.messages.length, 0, 'canceling save dialog must not show an error or success toast');
  }

  // 4. Surfaces backend encoding/dialog errors clearly
  {
    const h = createHarness({ rejectWith: '[encoding_lossy] exportPlainTextAs write failed: cannot encode in Shift_JIS' });
    await h.exportPlainText();
    assert.equal(h.messages.length, 1);
    assert.ok(h.messages[0].msg.includes('Export error: '));
    assert.equal(h.messages[0].extra && h.messages[0].extra.important, true);
  }

  // 5. Split preview and agent focus export Note A's body, encoding, and filename without touching Note B
  for (const mode of ['preview', 'agent']) {
    const h = createSplitExportHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: mode,
      primaryValue: '# Primary Body A',
      secondaryValue: '# Secondary Body B',
    });
    await h.exportPlainText();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(
      h.calls[0],
      ['# Primary Body A', 'UTF-8', 'Note A.txt'],
      `exportPlainText in secondary ${mode} focus must export Note A content, encoding, and filename`
    );
    assert.equal(h.tabA.content, '# Stored A', 'must not mutate primary tab');
    assert.equal(h.tabB.content, '# Stored B', 'must not mutate secondary tab');
    assert.equal(h.tabB.isDirty, false);
  }

  // 6. Dual-editor secondary focus exports Note B's body, encoding, and filename
  {
    const h = createSplitExportHarness({
      isSplitMode: true,
      activePane: 'secondary',
      secondaryViewMode: 'editor',
      primaryValue: '# Primary Body A',
      secondaryValue: '# Secondary Body B',
    });
    await h.exportPlainText();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(
      h.calls[0],
      ['# Secondary Body B', 'Shift_JIS', 'Note B.txt'],
      'exportPlainText in dual-editor secondary focus must export Note B content, encoding, and filename'
    );
    assert.equal(h.tabA.content, '# Stored A');
    assert.equal(h.tabB.content, '# Stored B');
  }

  console.log('export_plain_text_test.js: all assertions passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
