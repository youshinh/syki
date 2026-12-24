// Unit tests for IME composition guards across #cfg-pii-dict-term (deferred_settings_help.js),
// findInput / replaceInput (app.js), and the global window Escape handler (app.js).
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const A11y = require('./a11y.js');
const PiiMasker = require('./pii_masker.js');
const { createMockDocument, createMockNode } = require('../../tests/helpers/mock_dom.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const DEFERRED_SETTINGS_SRC = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS: ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL: ' + name);
    console.log(e && e.stack ? e.stack : e);
  }
}

function makeKeyEvent(props) {
  return Object.assign({
    key: '',
    keyCode: 0,
    isComposing: false,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; }
  }, props);
}

// 1. #cfg-pii-dict-term in deferred_settings_help.js
check('#cfg-pii-dict-term ignores IME Enter (isComposing / keyCode 229) and submits on normal Enter', () => {
  const doc = createMockDocument();
  const ids = [
    'cfg-pii-enabled', 'cfg-pii-preset', 'cfg-pii-confirm-mode',
    'cfg-pii-key', 'cfg-pii-entities', 'cfg-pii-contact',
    'cfg-pii-id', 'cfg-pii-fin', 'cfg-pii-tech',
    'btn-cfg-pii-dict-add', 'cfg-pii-dict-term', 'cfg-pii-dict-label', 'cfg-pii-dict-list'
  ];
  const nodes = {};
  for (const id of ids) {
    const tag = id.startsWith('btn-') ? 'button' : (id.endsWith('-list') ? 'div' : 'input');
    const el = createMockNode(tag, doc, { props: { id, value: '', checked: false } });
    nodes[id] = el;
  }
  doc.getElementById = (id) => nodes[id] || null;

  let initSettingsHelp = null;
  const win = {
    PiiMasker,
    A11y,
    __sykiDeferredHost: {
      register(name, fn) {
        if (name === 'settings') initSettingsHelp = fn;
      }
    }
  };
  const ctx = {
    window: win,
    document: doc,
    console,
    setTimeout,
    clearTimeout
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(DEFERRED_SETTINGS_SRC, ctx);
  assert.strictEqual(typeof initSettingsHelp, 'function', 'deferred_settings_help registers settings initializer');

  const host = {
    state: { config: {} },
    t: (k) => k,
    isImeComposingKey: A11y.isImeComposingKey
  };
  const api = initSettingsHelp(host);
  assert.strictEqual(typeof api.syncPiiMaskSettingsUi, 'function', 'syncPiiMaskSettingsUi exported');

  api.syncPiiMaskSettingsUi();
  const termInput = nodes['cfg-pii-dict-term'];
  const dictList = nodes['cfg-pii-dict-list'];
  termInput.value = '田中';

  const imeEv1 = termInput.dispatch('keydown', makeKeyEvent({ key: 'Enter', isComposing: true }));
  assert.strictEqual(imeEv1.defaultPrevented, false, 'isComposing Enter must not preventDefault');
  assert.strictEqual(termInput.value, '田中', 'isComposing Enter must not submit term');

  const imeEv2 = termInput.dispatch('keydown', makeKeyEvent({ key: 'Enter', keyCode: 229 }));
  assert.strictEqual(imeEv2.defaultPrevented, false, 'keyCode 229 Enter must not preventDefault');
  assert.strictEqual(termInput.value, '田中', 'keyCode 229 Enter must not submit term');

  const normalEv = termInput.dispatch('keydown', makeKeyEvent({ key: 'Enter' }));
  assert.strictEqual(normalEv.defaultPrevented, true, 'normal Enter prevents default');
  assert.strictEqual(normalEv.propagationStopped, true, 'normal Enter stops propagation');
  assert.strictEqual(termInput.value, '', 'normal Enter submits and clears input');
  assert.ok(dictList.children.length >= 1, 'normal Enter renders new dictionary entry');
});

// 2. findInput and replaceInput in app.js
check('findInput and replaceInput ignore IME Enter/Escape and handle normal Enter/Escape', () => {
  const startMarker = '  function bindFindReplaceListeners() {';
  const endMarker = '  if (btnToggleReplace) btnToggleReplace.onclick = toggleReplaceRow;';
  const start = APP_SRC.indexOf(startMarker);
  const end = APP_SRC.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, 'Expected bindFindReplaceListeners in app.js');
  const slice = APP_SRC.slice(start, end) + '\n  }\n  bindFindReplaceListeners();';

  const doc = createMockDocument();
  const findInput = createMockNode('input', doc, { props: { id: 'find-input' } });
  const replaceInput = createMockNode('input', doc, { props: { id: 'replace-input' } });
  const calls = [];

  const ctx = {
    findInput,
    replaceInput,
    isImeComposingKey: A11y.isImeComposingKey,
    searchMatchesDebounced: () => calls.push('search'),
    findNext: () => calls.push('findNext'),
    findPrev: () => calls.push('findPrev'),
    replaceOne: () => calls.push('replaceOne'),
    closeFindBar: () => calls.push('closeFindBar')
  };
  vm.createContext(ctx);
  vm.runInContext(slice, ctx);

  for (const [label, el] of [['findInput', findInput], ['replaceInput', replaceInput]]) {
    for (const imeEv of [
      { key: 'Enter', isComposing: true },
      { key: 'Enter', keyCode: 229 },
      { key: 'Escape', isComposing: true },
      { key: 'Escape', keyCode: 229 }
    ]) {
      const ev = el.dispatch('keydown', makeKeyEvent(imeEv));
      assert.strictEqual(calls.length, 0, `${label}: IME ${imeEv.key} must not trigger handler`);
      assert.strictEqual(ev.defaultPrevented, false, `${label}: IME ${imeEv.key} must not preventDefault`);
      assert.strictEqual(ev.propagationStopped, false, `${label}: IME ${imeEv.key} must not stopPropagation`);
    }
  }

  const findEnter = findInput.dispatch('keydown', makeKeyEvent({ key: 'Enter' }));
  assert.deepStrictEqual(calls, ['findNext']);
  assert.strictEqual(findEnter.defaultPrevented, true);
  assert.strictEqual(findEnter.propagationStopped, true);

  calls.length = 0;
  const findShiftEnter = findInput.dispatch('keydown', makeKeyEvent({ key: 'Enter', shiftKey: true }));
  assert.deepStrictEqual(calls, ['findPrev']);
  assert.strictEqual(findShiftEnter.defaultPrevented, true);

  calls.length = 0;
  const findEsc = findInput.dispatch('keydown', makeKeyEvent({ key: 'Escape' }));
  assert.deepStrictEqual(calls, ['closeFindBar']);
  assert.strictEqual(findEsc.defaultPrevented, true);
  assert.strictEqual(findEsc.propagationStopped, true);

  calls.length = 0;
  const repEnter = replaceInput.dispatch('keydown', makeKeyEvent({ key: 'Enter' }));
  assert.deepStrictEqual(calls, ['replaceOne']);
  assert.strictEqual(repEnter.defaultPrevented, true);

  calls.length = 0;
  const repEsc = replaceInput.dispatch('keydown', makeKeyEvent({ key: 'Escape' }));
  assert.deepStrictEqual(calls, ['closeFindBar']);
  assert.strictEqual(repEsc.defaultPrevented, true);
  assert.strictEqual(repEsc.propagationStopped, true);
});

// 3. Global window Escape listener in app.js
check('global window Escape handler ignores IME Escape and preserves non-composing dismissal priority', () => {
  const startMarker = '    // Escape priority order:';
  const endMarker = '    // Toggle Zen Mode:';
  const start = APP_SRC.indexOf(startMarker);
  const end = APP_SRC.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, 'Expected global Escape handler in app.js');
  const slice = 'function handleGlobalEscape(e) {\n' + APP_SRC.slice(start, end) + '\n}\n';

  const doc = createMockDocument();
  const makeVisiblePanel = (id, hidden = true) =>
    createMockNode('div', doc, { classes: hidden ? ['hidden'] : [], props: { id } });

  const inlinePromptBar = makeVisiblePanel('inline-prompt-bar', false);
  const cliFilterBar = makeVisiblePanel('cli-filter-bar', true);
  const findReplaceBar = makeVisiblePanel('find-replace-bar', true);
  const gotoLineModal = makeVisiblePanel('goto-line-modal', true);
  const settingsModal = makeVisiblePanel('settings-modal', true);
  const quickPickModal = makeVisiblePanel('quick-pick-modal', true);

  const actions = [];
  let contextMenuOpen = false;
  let interactiveToastOpen = false;

  const ctx = {
    window: { A11y },
    document: doc,
    isImeComposingKey: A11y.isImeComposingKey,
    isAnyContextMenuOpen: () => contextMenuOpen,
    hideAllContextMenus: () => { contextMenuOpen = false; actions.push('hideAllContextMenus'); },
    activeImeSuggestion: null,
    ghostSuggestion: null,
    clearGhostText: () => { ctx.activeImeSuggestion = null; ctx.ghostSuggestion = null; actions.push('clearGhostText'); },
    inlinePromptBar,
    closeInlinePromptBar: () => { inlinePromptBar.classList.add('hidden'); actions.push('closeInlinePromptBar'); },
    cliFilterBar,
    closeCliFilterBar: () => { cliFilterBar.classList.add('hidden'); actions.push('closeCliFilterBar'); },
    findReplaceBar,
    closeFindBar: () => { findReplaceBar.classList.add('hidden'); actions.push('closeFindBar'); },
    getGotoLineModal: () => gotoLineModal,
    closeGotoLineModal: () => { gotoLineModal.classList.add('hidden'); actions.push('closeGotoLineModal'); },
    getSettingsModal: () => settingsModal,
    renderShortcutsTable: () => actions.push('renderShortcutsTable'),
    cancelSettings: () => { settingsModal.classList.add('hidden'); actions.push('cancelSettings'); },
    getQuickPickModal: () => quickPickModal,
    closeQuickPick: () => { quickPickModal.classList.add('hidden'); actions.push('closeQuickPick'); },
    secondaryAgentPane: null,
    closeAgentMermaidOverlay: () => actions.push('closeAgentMermaidOverlay'),
    isInteractiveToastOpen: () => interactiveToastOpen,
    dismissFloatingToast: () => { interactiveToastOpen = false; actions.push('dismissFloatingToast'); },
    chromeOverlay: null,
    initChromeOverlay: () => null,
    toggleZenMode: () => actions.push('toggleZenMode')
  };
  vm.createContext(ctx);
  vm.runInContext(slice, ctx);

  // Bubbled IME Escape must not close inlinePromptBar (or any other open bar/modal/toast)
  for (const imeEv of [
    makeKeyEvent({ key: 'Escape', isComposing: true }),
    makeKeyEvent({ key: 'Escape', keyCode: 229 })
  ]) {
    ctx.handleGlobalEscape(imeEv);
    assert.deepStrictEqual(actions, [], 'IME Escape must not invoke any global close handler');
    assert.strictEqual(inlinePromptBar.classList.contains('hidden'), false, 'inlinePromptBar stays open');
    assert.strictEqual(imeEv.defaultPrevented, false);
  }

  // Non-composing Escape closes open inlinePromptBar
  ctx.handleGlobalEscape(makeKeyEvent({ key: 'Escape', keyCode: 27 }));
  assert.deepStrictEqual(actions, ['closeInlinePromptBar']);

  // IME Guardian suggestion (appears after composition commits) is still dismissed by normal Escape
  actions.length = 0;
  ctx.activeImeSuggestion = { text: '変換候補' };
  ctx.handleGlobalEscape(makeKeyEvent({ key: 'Escape', keyCode: 27 }));
  assert.deepStrictEqual(actions, ['clearGhostText']);

  // Interactive toast is ignored on IME Escape and dismissed on normal Escape
  actions.length = 0;
  interactiveToastOpen = true;
  ctx.handleGlobalEscape(makeKeyEvent({ key: 'Escape', isComposing: true }));
  ctx.handleGlobalEscape(makeKeyEvent({ key: 'Escape', keyCode: 229 }));
  assert.deepStrictEqual(actions, [], 'IME Escape must not dismiss interactive toast');
  const toastEsc = makeKeyEvent({ key: 'Escape', keyCode: 27 });
  ctx.handleGlobalEscape(toastEsc);
  assert.deepStrictEqual(actions, ['dismissFloatingToast']);
  assert.strictEqual(toastEsc.defaultPrevented, true);
});

if (failed) {
  console.log(failed + ' ime_keydown_guards check(s) failed');
  process.exit(1);
}
console.log('All ime_keydown_guards tests passed.');
