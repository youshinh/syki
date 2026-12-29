// Regression tests for Settings -> Shortcuts recorder accessibility:
// - <th scope="row"> action headers, data-shortcut-action, contextual aria-label, aria-pressed
// - Focus restoration across click/Enter toggle, Escape, Backspace/Delete, assignment, reserved, conflict confirm/cancel
// - Filter edge case (do not steal focus from #cfg-shortcuts-filter when focused action is hidden)
// - Polite A11y.announce() on recording start, cancel, clear, assign, and #btn-reset-shortcuts (no double announce on reserved)
// - Static HTML (#shortcuts-hint role="status" aria-live="polite") and CSS scoping (thead th vs th[scope="row"])
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, extractSlice } = require('../../tests/helpers/source_extract.js');
const { createMockDocument, createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

console.log('=== shortcuts_recorder_a11y (app.js / deferred_settings_help.js) ===');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const DEFERRED_SRC = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
const SETTINGS_HTML = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
const MODALS_CSS = fs.readFileSync(path.join(__dirname, '..', 'css', 'modals.css'), 'utf8');
const I18N = loadI18n(__dirname);

const RECORDER_SLICE = extractSlice(
  APP_SRC,
  '  let activeRecordingAction = null;',
  '  // Send To (Explorer right-click OCR):'
);
const FORMAT_SC_SRC = extractFunctionSource(APP_SRC, 'function formatShortcutForDisplay(');

function createRecorderHarness({ lang = 'en', confirmResult = true, shortcutOverrides = {}, isMac = false } = {}) {
  const focusCalls = [];
  const doc = createMockDocument({
    onCreateElement(el) {
      const origFocus = el.focus;
      el.focus = function (opts) {
        focusCalls.push({
          action: el.getAttribute('data-shortcut-action'),
          id: el.id || null,
          opts: opts || null,
        });
        if (typeof origFocus === 'function') origFocus.call(el, opts);
        doc.activeElement = el;
      };
    },
  });

  const settingsModal = createMockNode('div', doc, { id: 'settings-modal' });
  const shortcutsListBody = createMockNode('tbody', doc, { id: 'shortcuts-list-body' });
  const shortcutsHint = createMockNode('small', doc, { id: 'shortcuts-hint' });
  const filterInput = createMockNode('input', doc, { id: 'cfg-shortcuts-filter' });
  filterInput.value = '';
  const btnResetShortcuts = createMockNode('button', doc, { id: 'btn-reset-shortcuts' });

  const byId = new Map([
    ['settings-modal', settingsModal],
    ['shortcuts-list-body', shortcutsListBody],
    ['shortcuts-hint', shortcutsHint],
    ['cfg-shortcuts-filter', filterInput],
    ['btn-reset-shortcuts', btnResetShortcuts],
  ]);
  doc.getElementById = (id) => byId.get(id) || null;
  doc.body.appendChild(settingsModal);
  settingsModal.appendChild(shortcutsHint);
  settingsModal.appendChild(filterInput);
  settingsModal.appendChild(btnResetShortcuts);
  settingsModal.appendChild(shortcutsListBody);

  const announcements = [];
  const messages = [];
  const keydownListeners = [];
  let confirmCalls = [];
  let nextConfirmResult = confirmResult;
  let updateLabelsCalls = 0;

  const t = createTranslator(I18N, lang);
  const win = {
    A11y: {
      announce(msg, politeness) {
        announcements.push({ msg, politeness });
        return msg;
      },
    },
    backend: {
      updateGlobalShortcut: () => {},
      openQuickCapture: () => {},
      queryLLMAsync: () => {},
      generateImageAsync: () => {},
    },
    addEventListener(type, fn, capture) {
      if (type === 'keydown') keydownListeners.push({ fn, capture });
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    isMac,
    platformCapabilities: { globalHotkey: true },
    DEFAULT_SHORTCUTS: {
      newTab: 'Ctrl+N',
      openFile: 'Ctrl+O',
      saveFile: 'Ctrl+S',
      find: 'Ctrl+F',
      openSettings: 'Ctrl+,',
      toggleMaximize: '',
    },
    DEFAULT_SHORTCUTS_MAC: {},
    config: { shortcuts: Object.assign({}, shortcutOverrides), general: {} },
    shortcutsTableRendered: false,
    shortcutsTableDirty: false,
    getShortcutsListBody: () => shortcutsListBody,
    getSettingsModal: () => settingsModal,
    normalizeComboForCompare: (s) => String(s || '').trim().toLowerCase(),
    getReservedSystemShortcuts: () => ['Ctrl+C', 'Ctrl+V'],
    clearShortcutParseCache: () => {},
    updateShortcutLabels: () => { updateLabelsCalls++; },
    showMessage: (msg, ms) => { messages.push({ msg, ms }); },
    customConfirm: (msg) => {
      confirmCalls.push(msg);
      return Promise.resolve(nextConfirmResult);
    },
    t,
    console,
  };

  const script = [
    FORMAT_SC_SRC,
    RECORDER_SLICE,
    'this.__exports = {',
    '  renderShortcutsTable,',
    '  commitShortcutAssignment,',
    '  getActiveRecordingAction: () => activeRecordingAction,',
    '  setActiveRecordingAction: (v) => { activeRecordingAction = v; },',
    '};',
  ].join('\n');

  vm.runInNewContext(script, sandbox);

  function dispatchKeydown(ev) {
    let prevented = false;
    let stopped = false;
    const eventObj = Object.assign({
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      code: '',
      keyCode: 0,
      isComposing: false,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    }, ev);
    for (const l of keydownListeners) l.fn(eventObj);
    return { prevented, stopped };
  }

  return {
    doc,
    win,
    settingsModal,
    shortcutsListBody,
    shortcutsHint,
    filterInput,
    btnResetShortcuts,
    announcements,
    messages,
    focusCalls,
    confirmCalls,
    setConfirmResult: (v) => { nextConfirmResult = v; },
    getUpdateLabelsCalls: () => updateLabelsCalls,
    dispatchKeydown,
    t,
    config: sandbox.config,
    DEFAULT_SHORTCUTS: sandbox.DEFAULT_SHORTCUTS,
    ...sandbox.__exports,
  };
}

async function runTests() {
  // 1. Markup & CSS static assertions
  assert.match(
    SETTINGS_HTML,
    /<small\s+id="shortcuts-hint"[^>]*role="status"[^>]*aria-live="polite"/,
    '#shortcuts-hint must have role="status" and aria-live="polite"'
  );
  assert.match(
    MODALS_CSS,
    /#settings-modal\s+\.shortcuts-table\s+thead\s+th\s*\{[^}]*position:\s*sticky/s,
    'sticky header rule must be scoped to #settings-modal .shortcuts-table thead th'
  );
  assert.doesNotMatch(
    MODALS_CSS,
    /#settings-modal\s+\.shortcuts-table\s+th\s*\{/,
    'unscoped #settings-modal .shortcuts-table th must not remain in modals.css'
  );
  assert.match(
    MODALS_CSS,
    /#settings-modal\s+\.shortcut-action-row\s+th\[scope="row"\]/,
    'modals.css must style .shortcut-action-row th[scope="row"]'
  );
  console.log('PASS  HTML live-region attributes and CSS th[scope="row"] scoping verified');

  // 2. Semantic <th scope="row">, data-shortcut-action, aria-label, and aria-pressed (EN + JA)
  for (const lang of ['en', 'ja']) {
    const h = createRecorderHarness({ lang });
    h.renderShortcutsTable(true);
    const rows = h.shortcutsListBody.querySelectorAll('tr.shortcut-action-row');
    assert.ok(rows.length > 0, `${lang}: expected rendered shortcut rows`);
    for (const row of rows) {
      const th = row.querySelector('th[scope="row"]');
      assert.ok(th, `${lang}: action cell must be <th scope="row">`);
      const btn = row.querySelector('button.shortcut-key-btn');
      assert.ok(btn, `${lang}: row must contain .shortcut-key-btn`);
      assert.ok(btn.getAttribute('data-shortcut-action'), `${lang}: button must have data-shortcut-action`);
      assert.strictEqual(btn.getAttribute('aria-pressed'), 'false', `${lang}: idle button aria-pressed must be "false"`);
      assert.strictEqual(
        btn.getAttribute('aria-label'),
        `${th.textContent}: ${btn.textContent}`,
        `${lang}: aria-label must pair action label with current key/state`
      );
    }
    const newTabBtn = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(newTabBtn.getAttribute('aria-label'), `${h.t('shortcutActionNewTab')}: Ctrl+N`);
    const unassignedBtn = h.shortcutsListBody.querySelector('[data-shortcut-action="toggleMaximize"]');
    assert.strictEqual(
      unassignedBtn.getAttribute('aria-label'),
      `${h.t('shortcutActionToggleMaximize')}: ${h.t('shortcutUnassigned')}`
    );
  }
  console.log('PASS  <th scope="row">, data-shortcut-action, aria-label, and aria-pressed verified (EN + JA)');

  // 3. Click/Enter toggle -> recording state -> focus preserved + polite announcement, then Escape cancels cleanly
  {
    const h = createRecorderHarness({ lang: 'en' });
    h.renderShortcutsTable(true);
    const btnBefore = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    btnBefore.focus();
    h.focusCalls.length = 0;

    btnBefore.onclick({ stopPropagation() {} });
    assert.strictEqual(h.getActiveRecordingAction(), 'newTab');
    const btnRecording = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.notStrictEqual(btnRecording, btnBefore, 'table re-rendered fresh button');
    assert.strictEqual(btnRecording.getAttribute('aria-pressed'), 'true');
    assert.strictEqual(btnRecording.getAttribute('aria-label'), 'New Tab: Press key...');
    assert.strictEqual(h.doc.activeElement, btnRecording, 'focus restored to recording button');
    assert.strictEqual(h.focusCalls[h.focusCalls.length - 1].opts.preventScroll, true);
    assert.strictEqual(h.shortcutsHint.textContent, h.t('shortcutRecordingHint'));
    assert.strictEqual(h.announcements.length, 1);
    assert.strictEqual(h.announcements[0].politeness, 'polite');
    assert.ok(h.announcements[0].msg.includes('New Tab'));

    // Press Escape to cancel recording: must exit recording mode (force=true) and keep focus
    h.dispatchKeydown({ key: 'Escape' });
    assert.strictEqual(h.getActiveRecordingAction(), null);
    const btnAfterEsc = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(btnAfterEsc.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(btnAfterEsc.textContent, 'Ctrl+N');
    assert.strictEqual(btnAfterEsc.getAttribute('aria-label'), 'New Tab: Ctrl+N');
    assert.strictEqual(h.doc.activeElement, btnAfterEsc, 'focus restored after Escape');
    assert.strictEqual(h.shortcutsHint.textContent, h.t('shortcutsHint'));
    assert.strictEqual(h.announcements.length, 2);
    assert.strictEqual(h.announcements[1].politeness, 'polite');
    assert.strictEqual(h.announcements[1].msg, h.t('shortcutAnnounceCanceled', { action: 'New Tab' }));
  }
  console.log('PASS  Recording toggle and Escape cancel restore focus, ARIA state, and polite announcements');

  // 4. Backspace clears binding, restores focus, and announces cleared
  {
    const h = createRecorderHarness({ lang: 'en' });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.announcements.length = 0;

    h.dispatchKeydown({ key: 'Backspace' });
    assert.strictEqual(h.getActiveRecordingAction(), null);
    assert.strictEqual(h.config.shortcuts.newTab, '');
    const btnCleared = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(btnCleared.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(btnCleared.getAttribute('aria-label'), 'New Tab: Not Set');
    assert.strictEqual(h.doc.activeElement, btnCleared, 'focus restored after Backspace clear');
    assert.strictEqual(h.announcements.length, 1);
    assert.strictEqual(h.announcements[0].politeness, 'polite');
    assert.strictEqual(h.announcements[0].msg, h.t('shortcutAnnounceCleared', { action: 'New Tab' }));
  }
  console.log('PASS  Backspace clear restores focus and announces politely');

  // 5. Direct assignment updates binding, restores focus, and announces assigned
  {
    const h = createRecorderHarness({ lang: 'en' });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.announcements.length = 0;

    h.dispatchKeydown({ key: 'k', ctrlKey: true, shiftKey: true, code: 'KeyK' });
    assert.strictEqual(h.getActiveRecordingAction(), null);
    assert.strictEqual(h.config.shortcuts.newTab, 'Ctrl+Shift+K');
    const btnAssigned = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(btnAssigned.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(btnAssigned.getAttribute('aria-label'), 'New Tab: Ctrl+Shift+K');
    assert.strictEqual(h.doc.activeElement, btnAssigned, 'focus restored after assignment');
    assert.strictEqual(h.announcements.length, 1);
    assert.strictEqual(h.announcements[0].politeness, 'polite');
    assert.strictEqual(
      h.announcements[0].msg,
      h.t('shortcutAnnounceAssigned', { action: 'New Tab', combo: 'Ctrl+Shift+K' })
    );
  }
  console.log('PASS  Direct shortcut assignment restores focus and announces politely');

  // 6. Reserved shortcut exits recording mode, restores focus, shows message, and does NOT double-announce via A11y.announce
  {
    const h = createRecorderHarness({ lang: 'en' });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.announcements.length = 0;

    h.dispatchKeydown({ key: 'c', ctrlKey: true, code: 'KeyC' });
    assert.strictEqual(h.getActiveRecordingAction(), null);
    const btnAfter = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(btnAfter.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(btnAfter.textContent, 'Ctrl+N');
    assert.strictEqual(h.doc.activeElement, btnAfter, 'focus restored after reserved shortcut');
    assert.strictEqual(h.messages.length, 1, 'showMessage called for reserved shortcut');
    assert.strictEqual(h.announcements.length, 0, 'reserved shortcut must not double-announce via A11y.announce');
  }
  console.log('PASS  Reserved shortcut exits recording mode without duplicate A11y.announce');

  // 7. Conflict modal: cancel restores focus + announces canceled; confirm reassigns + restores focus + announces assigned
  {
    const h = createRecorderHarness({ lang: 'en', confirmResult: false });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.announcements.length = 0;

    h.dispatchKeydown({ key: 'o', ctrlKey: true, code: 'KeyO' });
    assert.strictEqual(h.getActiveRecordingAction(), null);
    assert.strictEqual(h.confirmCalls.length, 1);
    // Simulate confirm modal moving focus away before resolving false
    h.doc.activeElement = h.doc.body;
    await new Promise((r) => setImmediate(r));

    const btnCancel = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(btnCancel.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(h.doc.activeElement, btnCancel, 'focus restored after conflict cancel');
    assert.strictEqual(h.announcements.length, 1);
    assert.strictEqual(h.announcements[0].msg, h.t('shortcutAnnounceCanceled', { action: 'New Tab' }));

    // Now test confirm === true
    h.setConfirmResult(true);
    btnCancel.onclick({ stopPropagation() {} });
    h.announcements.length = 0;
    h.dispatchKeydown({ key: 'o', ctrlKey: true, code: 'KeyO' });
    h.doc.activeElement = h.doc.body;
    await new Promise((r) => setImmediate(r));

    const btnConfirm = h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]');
    assert.strictEqual(h.config.shortcuts.newTab, 'Ctrl+O');
    assert.strictEqual(h.config.shortcuts.openFile, '');
    assert.strictEqual(btnConfirm.getAttribute('aria-label'), 'New Tab: Ctrl+O');
    assert.strictEqual(h.doc.activeElement, btnConfirm, 'focus restored after conflict confirm');
    assert.strictEqual(h.announcements.length, 1);
    assert.strictEqual(
      h.announcements[0].msg,
      h.t('shortcutAnnounceAssigned', { action: 'New Tab', combo: 'Ctrl+O' })
    );
  }
  console.log('PASS  Conflict modal cancel and confirm restore focus and announce politely');

  // 8. Filter edge case: typing in #cfg-shortcuts-filter keeps focus in filter input even when previous action is hidden
  {
    const h = createRecorderHarness({ lang: 'en' });
    h.renderShortcutsTable(true);
    h.filterInput.focus();
    h.filterInput.value = 'open settings';
    h.renderShortcutsTable(true);
    assert.strictEqual(h.doc.activeElement, h.filterInput, 'filter input must keep focus when filtering');
    assert.strictEqual(h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]'), null);
    assert.ok(h.shortcutsListBody.querySelector('[data-shortcut-action="openSettings"]'));
  }
  console.log('PASS  Filtering shortcuts preserves focus in #cfg-shortcuts-filter');

  // 9. #btn-reset-shortcuts in deferred_settings_help.js announces politely via A11y.announce
  {
    const resetSlice = extractSlice(
      DEFERRED_SRC,
      '    const btnResetShortcuts = getBtnResetShortcuts();',
      '    const sendToSection = document.getElementById(\'sendto-section\');'
    );
    const announcements = [];
    const btn = { onclick: null };
    const t = createTranslator(I18N, 'en');
    const S = {
      config: { shortcuts: { newTab: 'Ctrl+Shift+K' } },
      activeRecordingAction: 'newTab',
      shortcutsTableDirty: false,
    };
    let rendered = 0;
    let labelsUpdated = 0;
    const sandbox = {
      window: {
        A11y: {
          announce(msg, politeness) { announcements.push({ msg, politeness }); },
        },
      },
      S,
      DEFAULT_SHORTCUTS: { newTab: 'Ctrl+N' },
      getBtnResetShortcuts: () => btn,
      clearShortcutParseCache: () => {},
      renderShortcutsTable: () => { rendered++; },
      updateShortcutLabels: () => { labelsUpdated++; },
      ensureSettingsModal: () => ({ updateDirtyUi: () => {} }),
      t,
    };
    vm.runInNewContext(resetSlice, sandbox);
    assert.strictEqual(typeof btn.onclick, 'function');
    btn.onclick();
    assert.strictEqual(S.config.shortcuts.newTab, 'Ctrl+N');
    assert.strictEqual(S.activeRecordingAction, null);
    assert.strictEqual(rendered, 1);
    assert.strictEqual(labelsUpdated, 1);
    assert.strictEqual(announcements.length, 1);
    assert.strictEqual(announcements[0].politeness, 'polite');
    assert.strictEqual(announcements[0].msg, t('shortcutAnnounceReset'));
  }
  console.log('PASS  #btn-reset-shortcuts announces reset politely via A11y.announce');

  // 10. IME guards: active composition, unmodified Process, and Japanese IME mode-switch keys pass through without exiting recording mode
  {
    const h = createRecorderHarness({ lang: 'ja' });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.announcements.length = 0;

    // Active composition
    const composingRes = h.dispatchKeydown({ key: 'a', isComposing: true, keyCode: 229, code: 'KeyA' });
    assert.strictEqual(composingRes.prevented, false, 'isComposing keydown must not preventDefault');
    assert.strictEqual(composingRes.stopped, false, 'isComposing keydown must not stopPropagation');
    assert.strictEqual(h.getActiveRecordingAction(), 'newTab', 'isComposing must keep recording active');
    assert.strictEqual(h.config.shortcuts.newTab, undefined, 'isComposing must not mutate config.shortcuts');

    // Unmodified Process (e.g. JIS Hankaku/Zenkaku on Backquote)
    const processRes = h.dispatchKeydown({ key: 'Process', keyCode: 229, code: 'Backquote' });
    assert.strictEqual(processRes.prevented, false, 'unmodified Process must not preventDefault');
    assert.strictEqual(processRes.stopped, false, 'unmodified Process must not stopPropagation');
    assert.strictEqual(h.getActiveRecordingAction(), 'newTab', 'unmodified Process must keep recording active');
    assert.strictEqual(h.config.shortcuts.newTab, undefined, 'unmodified Process must not mutate config.shortcuts');

    // Japanese IME mode-switch keys (by key name and by e.code)
    const imeModeEvents = [
      { key: 'Zenkaku', code: 'Backquote' },
      { key: 'Hankaku', code: 'Backquote' },
      { key: 'ZenkakuHankaku', code: 'Backquote' },
      { key: 'KanjiMode', code: 'Backquote', altKey: true },
      { key: 'Eisu', code: 'CapsLock' },
      { key: 'KanaMode', code: 'KanaMode' },
      { key: 'Hiragana', code: 'KanaMode' },
      { key: 'Katakana', code: 'KanaMode' },
      { key: 'Convert', code: 'Convert' },
      { key: 'NonConvert', code: 'NonConvert' },
      { key: 'Process', keyCode: 229, ctrlKey: true, code: 'Lang1' },
      { key: 'Process', keyCode: 229, ctrlKey: true, code: 'Convert' },
    ];
    for (const ev of imeModeEvents) {
      const res = h.dispatchKeydown(ev);
      assert.strictEqual(res.prevented, false, `${ev.key}/${ev.code} must not preventDefault`);
      assert.strictEqual(res.stopped, false, `${ev.key}/${ev.code} must not stopPropagation`);
      assert.strictEqual(h.getActiveRecordingAction(), 'newTab', `${ev.key}/${ev.code} must keep recording active`);
      assert.strictEqual(h.config.shortcuts.newTab, undefined, `${ev.key}/${ev.code} must not mutate config.shortcuts`);
    }
    assert.strictEqual(h.announcements.length, 0, 'ignored IME keys must not emit announcements');
  }
  console.log('PASS  IME composition, unmodified Process, and mode-switch keys pass through without exiting recording');

  // 11. Idle-IME modifier chords resolve physical keys (Ctrl+K, Ctrl+Space, Alt+Enter, Ctrl+ArrowUp, Ctrl+F5)
  {
    const cases = [
      { ev: { key: 'Process', keyCode: 229, ctrlKey: true, code: 'KeyK' }, expected: 'Ctrl+K' },
      { ev: { key: 'Process', keyCode: 229, ctrlKey: true, code: 'Space' }, expected: 'Ctrl+Space' },
      { ev: { key: 'Process', keyCode: 229, altKey: true, code: 'Enter' }, expected: 'Alt+Enter' },
      { ev: { key: 'Process', keyCode: 229, ctrlKey: true, code: 'ArrowUp' }, expected: 'Ctrl+ArrowUp', expectedDisplay: 'Ctrl+↑' },
      { ev: { key: 'Process', keyCode: 229, ctrlKey: true, code: 'F5' }, expected: 'Ctrl+F5' },
    ];
    for (const { ev, expected, expectedDisplay } of cases) {
      const h = createRecorderHarness({ lang: 'en' });
      h.renderShortcutsTable(true);
      h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
      h.announcements.length = 0;

      const res = h.dispatchKeydown(ev);
      assert.strictEqual(res.prevented, true, `${expected} must preventDefault`);
      assert.strictEqual(res.stopped, true, `${expected} must stopPropagation`);
      assert.strictEqual(h.getActiveRecordingAction(), null, `${expected} must exit recording mode`);
      assert.strictEqual(h.config.shortcuts.newTab, expected, `idle-IME ${ev.code} must record as ${expected}`);
      assert.strictEqual(h.announcements.length, 1);
      assert.strictEqual(
        h.announcements[0].msg,
        h.t('shortcutAnnounceAssigned', { action: 'New Tab', combo: expectedDisplay || expected })
      );
    }
  }
  console.log('PASS  Idle-IME modifier chords resolve physical character and special keys');

  // 12. Idle-IME reserved Ctrl+C triggers reserved-shortcut check; unmappable Ctrl+Process stays in recording mode
  {
    const h = createRecorderHarness({ lang: 'en' });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.announcements.length = 0;

    // Unmappable Ctrl+Process (missing/unknown e.code) must NOT exit recording or mutate config.shortcuts
    const unmappableRes = h.dispatchKeydown({ key: 'Process', keyCode: 229, ctrlKey: true, code: '' });
    assert.strictEqual(unmappableRes.prevented, true, 'Ctrl+Process with unknown code prevents default');
    assert.strictEqual(h.getActiveRecordingAction(), 'newTab', 'unmappable Ctrl+Process must keep recording active');
    assert.strictEqual(h.config.shortcuts.newTab, undefined, 'unmappable Ctrl+Process must not mutate config.shortcuts');
    assert.strictEqual(h.messages.length, 0);

    // Idle-IME reserved Ctrl+C must resolve to Ctrl+C and trigger reserved-shortcut check
    h.dispatchKeydown({ key: 'Process', keyCode: 229, ctrlKey: true, code: 'KeyC' });
    assert.strictEqual(h.getActiveRecordingAction(), null, 'idle-IME reserved Ctrl+C must exit recording mode');
    assert.strictEqual(h.config.shortcuts.newTab, undefined, 'idle-IME reserved Ctrl+C must not overwrite shortcut');
    assert.strictEqual(h.messages.length, 1, 'idle-IME reserved Ctrl+C must call showMessage');
    assert.strictEqual(h.announcements.length, 0, 'idle-IME reserved Ctrl+C must not double-announce');
  }
  console.log('PASS  Idle-IME reserved Ctrl+C rejected and unmappable Ctrl+Process stays in recording mode');

  // 13. macOS Option+E (Dead key with Alt/Option held) still resolves via physicalCharFromCode
  {
    const h = createRecorderHarness({ lang: 'en', isMac: true });
    h.renderShortcutsTable(true);
    h.shortcutsListBody.querySelector('[data-shortcut-action="newTab"]').onclick({ stopPropagation() {} });
    h.dispatchKeydown({ key: 'Dead', altKey: true, code: 'KeyE' });
    assert.strictEqual(h.getActiveRecordingAction(), null);
    assert.strictEqual(h.config.shortcuts.newTab, 'Option+E');
  }
  console.log('PASS  macOS Option+Dead physical-key fallback preserved');

  console.log('\nAll shortcuts_recorder_a11y tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
