// Unit tests for IME composition guards across #cfg-pii-dict-term and #cfg-shortcuts-filter
// (deferred_settings_help.js), findInput / replaceInput / global Escape / voice Escape (app.js),
// trapTab (a11y.js), #cfg-settings-search (settings_compact.js), secondary scrapsSearchModal
// (search_workbench.js), VoiceInput.handleKeydown (voice_input.js), and bar.input Enter (bar_voice.js).
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const A11y = require('./a11y.js');
const BarVoice = require('./bar_voice.js');
const GoText = require('./go_text.js');
const LlmError = require('./llm_error.js');
const PiiMasker = require('./pii_masker.js');
const SettingsCompact = require('./settings_compact.js');
const SykiSearchWorkbench = require('./search_workbench.js');
const { createMockDocument, createMockNode, createMockClassList } = require('../../tests/helpers/mock_dom.js');
const { createMockMediaRecorder } = require('../../tests/helpers/vm_harness.js');
require('./voice_profiles.js');
const VoiceInputMod = require('./voice_input.js');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const DEFERRED_SETTINGS_SRC = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');

let failed = 0;
const checks = [];
function check(name, fn) {
  checks.push({ name, fn });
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
    immediatePropagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    stopImmediatePropagation() { this.immediatePropagationStopped = true; }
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

// 4. trapTab in a11y.js
check('trapTab ignores IME Tab (isComposing / keyCode 229) and null events, and traps normal Tab', () => {
  const doc = createMockDocument();
  const dialog = createMockNode('div', doc, {
    classes: ['modal-backdrop'],
    attrs: { role: 'dialog', 'aria-modal': 'true' }
  });
  const firstInput = createMockNode('input', doc, {
    props: {
      id: 'dialog-input',
      getBoundingClientRect: () => ({ width: 120, height: 24 })
    },
    onFocus: (n) => { doc.activeElement = n; }
  });
  const secondBtn = createMockNode('button', doc, {
    props: {
      id: 'dialog-btn',
      getBoundingClientRect: () => ({ width: 80, height: 24 })
    },
    onFocus: (n) => { doc.activeElement = n; }
  });
  dialog.appendChild(firstInput);
  dialog.appendChild(secondBtn);
  dialog.querySelectorAll = () => [firstInput, secondBtn];
  doc.querySelectorAll = () => [dialog];
  // Focus on the last focusable item so normal Tab wraps back to firstInput
  doc.activeElement = secondBtn;

  // Null/undefined event must not throw or move focus
  A11y.trapTab(doc, null);
  assert.strictEqual(doc.activeElement, secondBtn);

  for (const imeEv of [
    makeKeyEvent({ key: 'Tab', isComposing: true }),
    makeKeyEvent({ key: 'Tab', isComposing: false, keyCode: 229 })
  ]) {
    A11y.trapTab(doc, imeEv);
    assert.strictEqual(imeEv.defaultPrevented, false, 'IME Tab must not preventDefault');
    assert.strictEqual(doc.activeElement, secondBtn, 'IME Tab must not steal focus');
  }

  const normalTab = makeKeyEvent({ key: 'Tab', keyCode: 9 });
  A11y.trapTab(doc, normalTab);
  assert.strictEqual(normalTab.defaultPrevented, true, 'normal Tab prevents default');
  assert.strictEqual(doc.activeElement, firstInput, 'normal Tab wraps focus to first focusable');
});

// 5. #cfg-settings-search in settings_compact.js
check('#cfg-settings-search ignores IME Escape (isComposing / keyCode 229) and clears on normal Escape', () => {
  const makeNode = (tagName, opts = {}) => createMockNode(tagName, null, {
    id: opts.id || '',
    classes: opts.classes || [],
    attrs: opts.attrs || {},
    type: opts.type || '',
    textContent: opts.text || '',
    aggregateTextContent: true,
    props: { value: opts.value || '' }
  });
  const root = makeNode('div', { classes: ['modal-card'] });
  const searchEl = makeNode('input', { id: 'cfg-settings-search', type: 'search' });
  const tabGeneral = makeNode('button', { id: 'tab-btn-general', classes: ['settings-tab-btn', 'active'] });
  const modalBody = makeNode('div', { classes: ['modal-body'] });
  const paneGeneral = makeNode('div', { id: 'pane-general', classes: ['settings-pane'] });
  const header = makeNode('div', { classes: ['settings-section-header'], attrs: { 'data-basic': '' } });
  header.appendChild(makeNode('h3', { text: 'Appearance' }));
  paneGeneral.appendChild(header);
  modalBody.appendChild(paneGeneral);
  root.appendChild(searchEl);
  root.appendChild(tabGeneral);
  root.appendChild(modalBody);

  const doc = {
    documentElement: { lang: 'en' },
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (root.id === id ? root : root.querySelector(`#${id}`)),
    querySelector: (sel) => (sel === '#settings-modal .modal-card' || sel === '.modal-card' ? root : root.querySelector(sel))
  };

  SettingsCompact.init(doc);
  searchEl.value = 'フォント';

  for (const imeProps of [
    { key: 'Escape', isComposing: true },
    { key: 'Escape', isComposing: false, keyCode: 229 }
  ]) {
    const imeEv = searchEl.dispatch('keydown', makeKeyEvent(imeProps));
    assert.strictEqual(imeEv.defaultPrevented, false, 'IME Escape must not preventDefault');
    assert.strictEqual(imeEv.propagationStopped, false, 'IME Escape must not stopPropagation');
    assert.strictEqual(searchEl.value, 'フォント', 'IME Escape must not clear search input');
  }

  const normalEsc = searchEl.dispatch('keydown', makeKeyEvent({ key: 'Escape', keyCode: 27 }));
  assert.strictEqual(normalEsc.defaultPrevented, true, 'normal Escape prevents default');
  assert.strictEqual(normalEsc.propagationStopped, true, 'normal Escape stops propagation');
  assert.strictEqual(searchEl.value, '', 'normal Escape clears search input');
});

// 6. #cfg-shortcuts-filter in deferred_settings_help.js
check('#cfg-shortcuts-filter ignores IME Escape (isComposing / keyCode 229) and clears on normal Escape', async () => {
  const doc = createMockDocument();
  const modal = createMockNode('div', doc, { props: { id: 'settings-modal' } });
  const shortcutsFilterEl = createMockNode('input', doc, { props: { id: 'cfg-shortcuts-filter', value: '' } });
  doc.getElementById = (id) => {
    if (id === 'cfg-shortcuts-filter') return shortcutsFilterEl;
    if (id === 'settings-modal') return modal;
    return null;
  };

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
  assert.strictEqual(typeof initSettingsHelp, 'function');

  let renderCount = 0;
  const stopAfterBind = new Error('stop-after-bind');
  const host = {
    state: { config: {} },
    ensureModalHydrated: () => Promise.resolve(),
    ensureFeature: () => Promise.resolve(),
    ensureSettingsModal: () => { throw stopAfterBind; },
    getSettingsModal: () => modal,
    getTabBtnGeneral: () => null,
    getTabBtnModel: () => null,
    getTabBtnMedia: () => null,
    getTabBtnTools: () => null,
    getTabBtnShortcuts: () => null,
    getBtnResetShortcuts: () => null,
    getBtnForgetCloudConsent: () => null,
    getLayoutToolbarHostEl: () => null,
    getLayoutContextHostEl: () => null,
    getBtnLayoutReset: () => null,
    renderShortcutsTable: () => { renderCount++; },
    t: (k) => k,
    isImeComposingKey: A11y.isImeComposingKey
  };
  const api = initSettingsHelp(host);
  try {
    await api.openSettings();
  } catch (err) {
    if (err !== stopAfterBind) throw err;
  }

  shortcutsFilterEl.value = '保存';
  for (const imeProps of [
    { key: 'Escape', isComposing: true },
    { key: 'Escape', isComposing: false, keyCode: 229 }
  ]) {
    const imeEv = shortcutsFilterEl.dispatch('keydown', makeKeyEvent(imeProps));
    assert.strictEqual(imeEv.defaultPrevented, false, 'IME Escape must not preventDefault');
    assert.strictEqual(imeEv.propagationStopped, false, 'IME Escape must not stopPropagation');
    assert.strictEqual(shortcutsFilterEl.value, '保存', 'IME Escape must not clear shortcuts filter');
    assert.strictEqual(renderCount, 0, 'IME Escape must not re-render shortcuts table');
  }

  const normalEsc = shortcutsFilterEl.dispatch('keydown', makeKeyEvent({ key: 'Escape', keyCode: 27 }));
  assert.strictEqual(normalEsc.defaultPrevented, true, 'normal Escape prevents default');
  assert.strictEqual(normalEsc.propagationStopped, true, 'normal Escape stops propagation');
  assert.strictEqual(shortcutsFilterEl.value, '', 'normal Escape clears shortcuts filter');
  assert.strictEqual(renderCount, 1, 'normal Escape re-renders shortcuts table');
});

// 7. Secondary scrapsSearchModal listener in search_workbench.js
check('secondary scrapsSearchModal Escape listener ignores IME Escape (isComposing / keyCode 229) and closes on normal Escape', () => {
  const modalListeners = [];
  const modal = {
    hidden: true,
    addEventListener(type, fn) {
      if (type === 'keydown') modalListeners.push(fn);
    }
  };
  modal.classList = createMockClassList(['hidden'], {
    onChange(set) { modal.hidden = set.has('hidden'); }
  });
  const input = {
    value: '',
    placeholder: '',
    addEventListener() {},
    focus() {},
    select() {}
  };
  const results = { innerHTML: '', insertAdjacentHTML() {}, querySelector() { return null; }, querySelectorAll() { return []; } };

  const prevDocument = global.document;
  const prevWindow = global.window;
  global.document = {
    getElementById: () => null,
    querySelectorAll: () => []
  };
  global.window = {};
  try {
    const wb = SykiSearchWorkbench.create({
      t: (k) => k,
      getConfig: () => ({ semantic: { enabled: true }, general: {} }),
      escapeHtml: (s) => String(s),
      showMessage: () => {},
      oneLineFailure: (e) => String(e),
      backendErrorCode: () => '',
      getActiveEditor: () => null,
      getActiveTab: () => null,
      getSearchSeed: () => '',
      insertTextWithUndo: () => {},
      onEditorInput: () => {},
      findTabByPath: () => null,
      createTab: (title, content, p) => ({ id: 't1', title, content, path: p }),
      selectTab: () => {},
      showTab: () => {},
      renderTabs: () => {},
      saveSessionDebounced: () => {},
      gotoLineNumber: () => {},
      flashEditorLine: () => {},
      openAiModelsSettings: () => {},
      rememberCloudConsent: () => {},
      dom: {
        scrapsSearchModal: modal,
        scrapsSearchInput: input,
        scrapsSearchResults: results
      }
    });

    wb.open();
    assert.strictEqual(modal.hidden, false, 'modal opens');
    assert.strictEqual(modalListeners.length, 2, 'primary and secondary keydown listeners registered on scrapsSearchModal');

    const secondaryListener = modalListeners[1];
    for (const imeEv of [
      makeKeyEvent({ key: 'Escape', isComposing: true }),
      makeKeyEvent({ key: 'Escape', isComposing: false, keyCode: 229 })
    ]) {
      secondaryListener(imeEv);
      assert.strictEqual(imeEv.defaultPrevented, false, 'secondary listener must not preventDefault on IME Escape');
      assert.strictEqual(imeEv.propagationStopped, false, 'secondary listener must not stopPropagation on IME Escape');
      assert.strictEqual(modal.hidden, false, 'secondary listener must not close modal on IME Escape');
    }

    const normalEsc = makeKeyEvent({ key: 'Escape', keyCode: 27 });
    secondaryListener(normalEsc);
    assert.strictEqual(normalEsc.defaultPrevented, true, 'normal Escape prevents default');
    assert.strictEqual(normalEsc.propagationStopped, true, 'normal Escape stops propagation');
    assert.strictEqual(modal.hidden, true, 'normal Escape closes modal');
  } finally {
    global.document = prevDocument;
    global.window = prevWindow;
  }
});

// 8. Voice Escape path in app.js and voice_input.js
check('voice Escape path in app.js and voice_input.js ignores IME Escape (isComposing / keyCode 229) and aborts on normal Escape', async () => {
  // 8a. app.js capture-phase window keydown listener
  const startMarker = "  window.addEventListener('keydown', (e) => {\n    if (isImeComposingKey(e)) return;";
  const endMarker = '  }, true);';
  const start = APP_SRC.indexOf(startMarker);
  const end = APP_SRC.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, 'Expected guarded voice Escape listener in app.js');
  const slice = APP_SRC.slice(start, end + endMarker.length);

  const listeners = [];
  let handleKeydownCalls = 0;
  const mockWindow = {
    addEventListener(type, fn, capture) {
      listeners.push({ type, fn, capture });
    },
    VoiceInput: {
      handleKeydown() {
        handleKeydownCalls++;
        return true;
      }
    }
  };
  const ctx = {
    window: mockWindow,
    isImeComposingKey: A11y.isImeComposingKey
  };
  vm.createContext(ctx);
  vm.runInContext(slice, ctx);
  assert.strictEqual(listeners.length, 1);
  assert.strictEqual(listeners[0].capture, true);

  const appVoiceListener = listeners[0].fn;
  for (const imeEv of [
    makeKeyEvent({ key: 'Escape', isComposing: true }),
    makeKeyEvent({ key: 'Escape', isComposing: false, keyCode: 229 })
  ]) {
    appVoiceListener(imeEv);
    assert.strictEqual(handleKeydownCalls, 0, 'app.js must not invoke VoiceInput.handleKeydown on IME Escape');
    assert.strictEqual(imeEv.defaultPrevented, false);
    assert.strictEqual(imeEv.propagationStopped, false);
  }

  const normalAppEsc = makeKeyEvent({ key: 'Escape', keyCode: 27 });
  appVoiceListener(normalAppEsc);
  assert.strictEqual(handleKeydownCalls, 1, 'app.js invokes VoiceInput.handleKeydown on normal Escape');
  assert.strictEqual(normalAppEsc.defaultPrevented, true);
  assert.strictEqual(normalAppEsc.propagationStopped, true);

  // 8b. VoiceInput.handleKeydown directly in voice_input.js
  const prevBridge = global.SykiBridge;
  const prevMediaRecorder = global.MediaRecorder;
  const prevDocument = global.document;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(global, 'navigator');
  const FakeMediaRecorder = createMockMediaRecorder({ mimeType: 'audio/webm', chunkSize: 16 });
  const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
  global.document = createMockDocument();
  global.SykiBridge = {
    t: (k) => k,
    showMessage: () => {},
    isEditorVisible: () => true,
    getActiveEditor: () => editor,
    getTabIdForEditor: () => 'tab-voice-ime',
    insertTextWithUndo: () => {},
    replaceAnchor: () => true,
    getConfig: () => ({ voice: { apiKey: 'AIzaSyVoiceTestKey12345678901234', engine: 'gemini', timeout: 30 } })
  };
  global.MediaRecorder = FakeMediaRecorder;
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] })
      }
    }
  });
  try {
    await VoiceInputMod.start();
    assert.strictEqual(global.VoiceInput.isRecording(), true, 'VoiceInput recording started');

    assert.strictEqual(global.VoiceInput.handleKeydown(null), false, 'null event must not abort');
    assert.strictEqual(global.VoiceInput.isRecording(), true);

    assert.strictEqual(
      global.VoiceInput.handleKeydown(makeKeyEvent({ key: 'Escape', isComposing: true })),
      false,
      'isComposing Escape must not abort recording'
    );
    assert.strictEqual(global.VoiceInput.isRecording(), true);

    assert.strictEqual(
      global.VoiceInput.handleKeydown(makeKeyEvent({ key: 'Escape', isComposing: false, keyCode: 229 })),
      false,
      'keyCode 229 Escape must not abort recording'
    );
    assert.strictEqual(global.VoiceInput.isRecording(), true);

    assert.strictEqual(
      global.VoiceInput.handleKeydown(makeKeyEvent({ key: 'Escape', keyCode: 27 })),
      true,
      'normal Escape aborts recording'
    );
    assert.strictEqual(global.VoiceInput.isRecording(), false, 'recording stopped after normal Escape');
  } finally {
    if (global.VoiceInput && global.VoiceInput.isRecording()) global.VoiceInput.abort();
    global.SykiBridge = prevBridge;
    global.MediaRecorder = prevMediaRecorder;
    global.document = prevDocument;
    if (prevNavigatorDesc) {
      Object.defineProperty(global, 'navigator', prevNavigatorDesc);
    } else {
      delete global.navigator;
    }
  }
});

// 9. bar.input Enter listener in bar_voice.js
check('bar.input Enter listener in bar_voice.js ignores IME Enter (isComposing / keyCode 229) and stops on normal Enter', async () => {
  const doc = {
    activeElement: null,
    createElement: (tag) => createMockNode(tag, doc),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt) })
  };
  const FakeMediaRecorder = createMockMediaRecorder({ mimeType: 'audio/webm', chunkSize: 16 });
  const bv = BarVoice.create({
    window: { Event: function (name) { this.type = name; } },
    document: doc,
    navigator: {
      mediaDevices: {
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] })
      }
    },
    MediaRecorder: FakeMediaRecorder,
    Blob: function (parts, blobOpts) { this.parts = parts; this.type = blobOpts && blobOpts.type; },
    VoiceInput: global.VoiceInput,
    t: (k) => k,
    getConfig: () => ({ general: { language: 'ja' }, voice: { apiKey: 'AIzaSyBarTestKey12345678901234', engine: 'gemini', timeout: 30 } }),
    getBackend: () => ({
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      transcribeAudioAsync: () => Promise.resolve()
    }),
    openVoiceSettings: () => {},
    blobToBase64: () => Promise.resolve('AAAA'),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    GoText,
    LlmError
  });

  const barWrap = doc.createElement('div');
  const row = doc.createElement('div');
  row.parentNode = barWrap;
  const input = doc.createElement('input');
  const send = doc.createElement('button');
  row.appendChild(input);
  row.appendChild(send);
  bv.attach('ask', { input, row, send, onText: () => {} });

  await bv.start('ask');
  assert.strictEqual(bv.phase('ask'), 'listening', 'bar voice is listening');

  for (const imeProps of [
    { key: 'Enter', isComposing: true },
    { key: 'Enter', isComposing: false, keyCode: 229 }
  ]) {
    const imeEv = input.dispatch('keydown', makeKeyEvent(imeProps));
    assert.strictEqual(imeEv.defaultPrevented, false, 'IME Enter must not preventDefault');
    assert.strictEqual(imeEv.immediatePropagationStopped, false, 'IME Enter must not stopImmediatePropagation');
    assert.strictEqual(bv.phase('ask'), 'listening', 'IME Enter must not stop listening');
  }

  const normalEnter = input.dispatch('keydown', makeKeyEvent({ key: 'Enter', keyCode: 13 }));
  assert.strictEqual(normalEnter.defaultPrevented, true, 'normal Enter prevents default');
  assert.strictEqual(normalEnter.immediatePropagationStopped, true, 'normal Enter stops immediate propagation');
  assert.notStrictEqual(bv.phase('ask'), 'listening', 'normal Enter stops listening');
  bv.cancel();
});

// 10. matchShortcut & matchFocusChromeShortcut standalone IME composition guards and Ctrl+F fix
check('matchShortcut and matchFocusChromeShortcut reject isComposing chords, fix Ctrl+F, and preserve idle-IME voiceInput', () => {
  const matchStart = APP_SRC.indexOf('  const shortcutParseCache = new Map();');
  const matchEnd = APP_SRC.indexOf('\n  function updateShortcutLabels()', matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, 'Expected matchShortcut helpers in app.js');
  const matchShortcutSrc = APP_SRC.slice(matchStart, matchEnd);

  const ctx = {
    isMac: false,
    config: { shortcuts: { focusChrome: 'F6' } },
    chromeOverlay: null,
    isDialogOpen: () => false
  };
  vm.createContext(ctx);
  vm.runInContext(matchShortcutSrc, ctx);

  const imeChords = [
    { name: 'Ctrl+H (replace)', shortcut: 'Ctrl+H', ev: { key: 'h', code: 'KeyH', ctrlKey: true } },
    { name: 'Ctrl+K (rewriteSelection)', shortcut: 'Ctrl+K', ev: { key: 'k', code: 'KeyK', ctrlKey: true } },
    { name: 'Ctrl+L (inlinePrompt)', shortcut: 'Ctrl+L', ev: { key: 'l', code: 'KeyL', ctrlKey: true } },
    { name: 'Ctrl+O (openFile)', shortcut: 'Ctrl+O', ev: { key: 'o', code: 'KeyO', ctrlKey: true } },
    { name: 'Ctrl+P (togglePreview)', shortcut: 'Ctrl+P', ev: { key: 'p', code: 'KeyP', ctrlKey: true } },
    { name: 'Ctrl+N (newTab)', shortcut: 'Ctrl+N', ev: { key: 'n', code: 'KeyN', ctrlKey: true } },
    { name: 'Ctrl+E (commandBar)', shortcut: 'Ctrl+E', ev: { key: 'e', code: 'KeyE', ctrlKey: true } },
    { name: 'Ctrl+G (gotoLine)', shortcut: 'Ctrl+G', ev: { key: 'g', code: 'KeyG', ctrlKey: true } },
    { name: 'Ctrl+Shift+K (deleteLine)', shortcut: 'Ctrl+Shift+K', ev: { key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true } },
    { name: 'Shift+Enter (insertLineBelow)', shortcut: 'Shift+Enter', ev: { key: 'Enter', code: 'Enter', shiftKey: true } },
    { name: 'F6 (focusChrome)', shortcut: 'F6', ev: { key: 'F6', code: 'F6' } },
    { name: 'Ctrl+F (find)', shortcut: 'Ctrl+F', ev: { key: 'f', code: 'KeyF', ctrlKey: true } }
  ];

  for (const chord of imeChords) {
    assert.strictEqual(
      ctx.matchShortcut(makeKeyEvent(Object.assign({}, chord.ev, { isComposing: true })), chord.shortcut),
      false,
      `${chord.name}: isComposing=true must not match`
    );
    assert.strictEqual(
      ctx.matchShortcut(makeKeyEvent(Object.assign({}, chord.ev, { key: 'Process', keyCode: 229, isComposing: true })), chord.shortcut),
      false,
      `${chord.name}: isComposing=true with Process/229 must not match`
    );
  }

  // Shift+F6 during active composition must not bypass matchFocusChromeShortcut
  assert.strictEqual(
    ctx.matchFocusChromeShortcut(makeKeyEvent({ key: 'F6', code: 'F6', shiftKey: true, isComposing: true })),
    null,
    'Shift+F6 with isComposing=true must return null'
  );
  assert.strictEqual(
    ctx.matchFocusChromeShortcut(makeKeyEvent({ key: 'F6', code: 'F6', shiftKey: true, keyCode: 229, isComposing: true })),
    null,
    'Shift+F6 with isComposing=true and keyCode=229 must return null'
  );
  assert.deepStrictEqual(
    { ...ctx.matchFocusChromeShortcut(makeKeyEvent({ key: 'F6', code: 'F6', shiftKey: true, isComposing: false })) },
    { backwards: true },
    'non-composing Shift+F6 still matches backwards'
  );

  // Ctrl+F must not be misclassified as a function key and must match via e.code when e.key is remapped
  assert.strictEqual(
    ctx.matchShortcut(makeKeyEvent({ key: 'ƒ', code: 'KeyF', ctrlKey: true, isComposing: false }), 'Ctrl+F'),
    true,
    'non-composing Ctrl+F with remapped e.key matches via e.code KeyF'
  );
  assert.strictEqual(
    ctx.matchShortcut(makeKeyEvent({ key: 'Process', code: 'KeyF', keyCode: 229, ctrlKey: true, isComposing: false }), 'Ctrl+F'),
    true,
    'idle-IME Ctrl+F with Process/229 matches via e.code KeyF'
  );
  assert.strictEqual(
    ctx.matchShortcut(makeKeyEvent({ key: 'F6', code: 'F6', isComposing: false }), 'F6'),
    true,
    'non-composing F6 function key still matches'
  );

  // Idle-IME voiceInput (Ctrl+Shift+R with isComposing: false, key: 'Process', keyCode: 229) still matches
  assert.strictEqual(
    ctx.matchShortcut(makeKeyEvent({ key: 'Process', code: 'KeyR', keyCode: 229, ctrlKey: true, shiftKey: true, isComposing: false }), 'Ctrl+Shift+R'),
    true,
    'idle-IME Ctrl+Shift+R must still match voiceInput'
  );
});

// 11. Global window keydown shortcut dispatcher in app.js
check('global window keydown dispatcher guards active IME composition while preserving idle-IME voiceInput and post-composition shortcuts', () => {
  const defaultsStart = APP_SRC.indexOf('  const DEFAULT_SHORTCUTS_WIN = {');
  const defaultsEnd = APP_SRC.indexOf('\n  const DEFAULT_SHORTCUTS_MAC = {', defaultsStart);
  assert.ok(defaultsStart > 0 && defaultsEnd > defaultsStart, 'Expected DEFAULT_SHORTCUTS_WIN in app.js');
  const defaultsSrc = APP_SRC.slice(defaultsStart, defaultsEnd);

  const isEditorComposingStart = APP_SRC.indexOf('  function isEditorComposing(editor) {');
  const isEditorComposingEnd = APP_SRC.indexOf('\n  function enqueueDeferredAnchorReplacement(', isEditorComposingStart);
  assert.ok(isEditorComposingStart > 0 && isEditorComposingEnd > isEditorComposingStart, 'Expected isEditorComposing in app.js');
  const isEditorComposingSrc = APP_SRC.slice(isEditorComposingStart, isEditorComposingEnd);

  const matchStart = APP_SRC.indexOf('  const shortcutParseCache = new Map();');
  const matchEnd = APP_SRC.indexOf('\n  function updateShortcutLabels()', matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, 'Expected matchShortcut helpers in app.js');
  const matchShortcutSrc = APP_SRC.slice(matchStart, matchEnd);

  const globalStart = APP_SRC.indexOf('  // Global Keyboard Shortcuts\n  window.addEventListener(\'keydown\', (e) => {');
  const globalEnd = APP_SRC.indexOf('\n  // Context Menu Handling', globalStart);
  assert.ok(globalStart > 0 && globalEnd > globalStart, 'Expected global keydown dispatcher in app.js');
  const globalKeydownSrc = APP_SRC.slice(globalStart, globalEnd);

  const doc = createMockDocument();
  const editorEl = createMockNode('textarea', doc, { props: { id: 'editor', isComposing: false } });
  doc.activeElement = editorEl;

  let keydownHandler = null;
  const actions = [];
  const win = {
    addEventListener(type, fn) {
      if (type === 'keydown') keydownHandler = fn;
    },
    A11y
  };

  const ctx = {
    window: win,
    document: doc,
    isMac: false,
    isComposing: false,
    editorEl,
    editorSecondary: null,
    resolveEditorHost: (node) => (node === editorEl ? editorEl : null),
    hasUnmodifiedCharShortcut: () => false,
    isImeComposingKey: A11y.isImeComposingKey,
    isDialogOpen: () => false,
    isAskBarOpen: () => false,
    cliFilterBar: null,
    isAiCliMode: false,
    RESULT_ACTIONS: [],
    MARKDOWN_FORMAT_ACTIONS: [],
    chromeOverlay: { focusBar(dir) { actions.push('focusChrome:' + dir); } },
    triggerVoiceToggle: (opts) => actions.push('voiceInput' + (opts && opts.raw ? ':raw' : '')),
    toggleVoiceRefine: () => actions.push('voiceRefineToggle'),
    openSettings: () => actions.push('openSettings'),
    triggerAICorrection: () => actions.push('aiCorrection'),
    executeMoveLine: () => actions.push('moveLine'),
    executeDuplicateLine: () => actions.push('duplicateLine'),
    executeDeleteLine: () => actions.push('deleteLine'),
    executeInsertLine: (_ed, dir) => actions.push('insertLine:' + dir),
    executeToggleComment: () => actions.push('commentToggle'),
    executeMarkdownFormat: () => actions.push('markdownFormat'),
    toggleZenMode: () => actions.push('zenMode'),
    toggleFullscreen: () => actions.push('toggleFullscreen'),
    openFindBar: (replaceMode) => actions.push(replaceMode ? 'replace' : 'find'),
    openGotoLineModal: () => actions.push('gotoLine'),
    openQuickPick: () => actions.push('quickPick'),
    togglePreview: () => actions.push('togglePreview'),
    toggleSplitMode: () => actions.push('toggleSplit'),
    openPreviewToSide: () => actions.push('previewToSide'),
    saveActiveFile: () => actions.push('saveFile'),
    openFile: () => actions.push('openFile'),
    createTab: () => actions.push('newTab'),
    reopenClosedTab: () => actions.push('reopenClosedTab'),
    openInlinePromptBar: (opts) => actions.push(opts && opts.mode === 'rewrite' ? 'rewriteSelection' : 'inlinePrompt'),
    openCommandBar: () => actions.push('commandBar'),
    insertDateAtCursor: () => actions.push('insertDate'),
    isSplitMode: false,
    secondaryViewMode: 'editor',
    secondaryAgentPane: null,
    agentBridge: null,
    tabs: [{ id: 't1', isDirty: false }],
    activeTabId: 't1',
    config: {}
  };

  vm.createContext(ctx);
  vm.runInContext(
    defaultsSrc + '\nconfig.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS_WIN);\n' +
    isEditorComposingSrc + '\n' +
    matchShortcutSrc + '\n' +
    globalKeydownSrc,
    ctx
  );
  assert.strictEqual(typeof keydownHandler, 'function', 'global keydown listener registered');

  const collidingChords = [
    { name: 'Ctrl+H', props: { key: 'h', code: 'KeyH', ctrlKey: true } },
    { name: 'Ctrl+K', props: { key: 'k', code: 'KeyK', ctrlKey: true } },
    { name: 'Ctrl+L', props: { key: 'l', code: 'KeyL', ctrlKey: true } },
    { name: 'Ctrl+O', props: { key: 'o', code: 'KeyO', ctrlKey: true } },
    { name: 'Ctrl+P', props: { key: 'p', code: 'KeyP', ctrlKey: true } },
    { name: 'Ctrl+N', props: { key: 'n', code: 'KeyN', ctrlKey: true } },
    { name: 'Ctrl+E', props: { key: 'e', code: 'KeyE', ctrlKey: true } },
    { name: 'Ctrl+G', props: { key: 'g', code: 'KeyG', ctrlKey: true } },
    { name: 'Ctrl+Shift+K', props: { key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true } },
    { name: 'Shift+Enter', props: { key: 'Enter', code: 'Enter', shiftKey: true } },
    { name: 'F6', props: { key: 'F6', code: 'F6' } },
    { name: 'Shift+F6', props: { key: 'F6', code: 'F6', shiftKey: true } },
    { name: 'Ctrl+F', props: { key: 'f', code: 'KeyF', ctrlKey: true } }
  ];

  // Active composition via e.isComposing (with and without keyCode: 229)
  for (const chord of collidingChords) {
    for (const variant of [
      { isComposing: true, keyCode: 0 },
      { isComposing: true, key: 'Process', keyCode: 229 }
    ]) {
      actions.length = 0;
      const ev = makeKeyEvent(Object.assign({ target: editorEl }, chord.props, variant));
      keydownHandler(ev);
      assert.deepStrictEqual(actions, [], `${chord.name} during isComposing=true must not trigger any shortcut`);
      assert.strictEqual(ev.defaultPrevented, false, `${chord.name} during isComposing=true must not call preventDefault`);
    }
  }

  // Active composition tracked on the editor host (isEditorComposing(targetEditor) === true)
  editorEl.isComposing = true;
  for (const chord of collidingChords) {
    actions.length = 0;
    const ev = makeKeyEvent(Object.assign({ target: editorEl, isComposing: false }, chord.props));
    keydownHandler(ev);
    assert.deepStrictEqual(actions, [], `${chord.name} while editorEl.isComposing=true must not trigger any shortcut`);
    assert.strictEqual(ev.defaultPrevented, false, `${chord.name} while editorEl.isComposing=true must not call preventDefault`);
  }
  editorEl.isComposing = false;

  // Idle-IME voiceInput (Ctrl+Shift+R with isComposing: false, key: 'Process', keyCode: 229, code: 'KeyR')
  actions.length = 0;
  const idleVoiceEv = makeKeyEvent({
    target: editorEl,
    key: 'Process',
    code: 'KeyR',
    keyCode: 229,
    ctrlKey: true,
    shiftKey: true,
    isComposing: false
  });
  keydownHandler(idleVoiceEv);
  assert.deepStrictEqual(actions, ['voiceInput'], 'idle-IME Ctrl+Shift+R triggers voiceInput');
  assert.strictEqual(idleVoiceEv.defaultPrevented, true, 'idle-IME Ctrl+Shift+R prevents default');

  // Post-composition shortcuts work immediately once composition ends
  actions.length = 0;
  const ctrlH = makeKeyEvent({ target: editorEl, key: 'h', code: 'KeyH', ctrlKey: true, isComposing: false });
  keydownHandler(ctrlH);
  assert.deepStrictEqual(actions, ['replace'], 'non-composing Ctrl+H triggers replace');
  assert.strictEqual(ctrlH.defaultPrevented, true);

  actions.length = 0;
  const ctrlFRemapped = makeKeyEvent({ target: editorEl, key: 'ƒ', code: 'KeyF', ctrlKey: true, isComposing: false });
  keydownHandler(ctrlFRemapped);
  assert.deepStrictEqual(actions, ['find'], 'non-composing Ctrl+F with remapped e.key triggers find via code KeyF');
  assert.strictEqual(ctrlFRemapped.defaultPrevented, true);

  actions.length = 0;
  const f6 = makeKeyEvent({ target: editorEl, key: 'F6', code: 'F6', isComposing: false });
  keydownHandler(f6);
  assert.deepStrictEqual(actions, ['focusChrome:1'], 'non-composing F6 triggers focusChrome forward');
  assert.strictEqual(f6.defaultPrevented, true);

  actions.length = 0;
  const shiftF6 = makeKeyEvent({ target: editorEl, key: 'F6', code: 'F6', shiftKey: true, isComposing: false });
  keydownHandler(shiftF6);
  assert.deepStrictEqual(actions, ['focusChrome:-1'], 'non-composing Shift+F6 triggers focusChrome backwards');
  assert.strictEqual(shiftF6.defaultPrevented, true);
});

(async () => {
  for (const { name, fn } of checks) {
    try {
      await fn();
      console.log('PASS: ' + name);
    } catch (e) {
      failed++;
      console.log('FAIL: ' + name);
      console.log(e && e.stack ? e.stack : e);
    }
  }
  if (failed) {
    console.log(failed + ' ime_keydown_guards check(s) failed');
    process.exit(1);
  }
  console.log('All ime_keydown_guards tests passed.');
})();
