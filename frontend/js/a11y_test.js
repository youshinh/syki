// Tests for a11y.js: button label preservation (WCAG 2.2 SC 2.5.3), persistent form labels,
// editor exit hint ARIA wiring, localized text updates, focus visibility toggling,
// and F6 / Shift+F6 fallback when config.shortcuts.focusChrome is cleared.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const A11y = require('./a11y.js');
const { createMockClassList, createMockNode, createToastDomFixture } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

console.log('=== a11y.js ===');

const FRONTEND_DIR = path.resolve(__dirname, '..');

function readAllFrontendHtml() {
  const partialsDir = path.join(FRONTEND_DIR, 'partials');
  return [
    fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8'),
    ...fs.readdirSync(partialsDir)
      .filter((name) => name.endsWith('.html'))
      .sort()
      .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8')),
  ].join('\n');
}

const I18N = loadI18n();
const tFor = (lang) => createTranslator(I18N, lang);

// 1. needsLabel & buildButtonLabel preserve visible alphanumeric text (WCAG 2.2 SC 2.5.3 / G208)
assert.strictEqual(A11y.needsLabel('Aa', true), true);
assert.strictEqual(A11y.needsLabel('\\b', true), true);
assert.strictEqual(A11y.needsLabel('.*', true), true);
assert.strictEqual(A11y.needsLabel('✕', true), true);
assert.strictEqual(A11y.needsLabel('Replace', true), false);

assert.strictEqual(
  A11y.buildButtonLabel('Aa', 'Match case (Alt+C)'),
  'Aa, Match case (Alt+C)'
);
assert.strictEqual(
  A11y.buildButtonLabel('Aa', '大文字小文字を区別 (Alt+C)'),
  'Aa, 大文字小文字を区別 (Alt+C)'
);
assert.strictEqual(
  A11y.buildButtonLabel('\\b', 'Match whole word (Alt+W)'),
  '\\b, Match whole word (Alt+W)'
);
assert.strictEqual(
  A11y.buildButtonLabel('\\b', '単語全体に一致 (Alt+W)'),
  '\\b, 単語全体に一致 (Alt+W)'
);

// Pure symbol buttons use localized title directly
assert.strictEqual(
  A11y.buildButtonLabel('.*', 'Use regular expression (Alt+R)'),
  'Use regular expression (Alt+R)'
);
assert.strictEqual(
  A11y.buildButtonLabel('.*', '正規表現を使う (Alt+R)'),
  '正規表現を使う (Alt+R)'
);
assert.strictEqual(
  A11y.buildButtonLabel('✕', 'Close (Esc)'),
  'Close (Esc)'
);

// Avoid duplicating visible text when title already begins with it (e.g. JA 2-char buttons)
assert.strictEqual(
  A11y.buildButtonLabel('実行', '実行 (Enter)'),
  '実行 (Enter)'
);
assert.strictEqual(
  A11y.buildButtonLabel('置換', '置換'),
  '置換'
);
assert.strictEqual(
  A11y.buildButtonLabel('Replace', 'Replace'),
  ''
);
console.log('PASS: needsLabel and buildButtonLabel preserve visible alphanumeric button text.');

// 2. A11y.refresh() updates aria-label across language switches without stale strings
function makeButton(text, title) {
  const attrs = {};
  if (title) attrs.title = title;
  return {
    textContent: text,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    removeAttribute: (k) => { delete attrs[k]; },
  };
}

{
  const btnCase = makeButton('Aa', I18N.en.tipMatchCase);
  const btnWord = makeButton('\\b', I18N.en.tipMatchWord);
  const btnRegex = makeButton('.*', I18N.en.tipRegex);
  const btnReplace = makeButton('Replace', I18N.en.tipReplaceOne);
  const fakeDoc = {
    documentElement: { lang: 'en' },
    getElementById: () => null,
    querySelectorAll: (sel) => (sel && sel.includes('button') ? [btnCase, btnWord, btnRegex, btnReplace] : []),
  };

  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.en.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.en.tipMatchWord);
  assert.strictEqual(btnRegex.getAttribute('aria-label'), I18N.en.tipRegex);
  assert.strictEqual(btnReplace.getAttribute('aria-label'), null);

  // Switch to Japanese
  fakeDoc.documentElement.lang = 'ja';
  btnCase.setAttribute('title', I18N.ja.tipMatchCase);
  btnWord.setAttribute('title', I18N.ja.tipMatchWord);
  btnRegex.setAttribute('title', I18N.ja.tipRegex);
  btnReplace.textContent = I18N.ja.btnReplace;
  btnReplace.setAttribute('title', I18N.ja.tipReplaceOne);
  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.ja.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.ja.tipMatchWord);
  assert.strictEqual(btnRegex.getAttribute('aria-label'), I18N.ja.tipRegex);

  // Switch back to English
  fakeDoc.documentElement.lang = 'en';
  btnCase.setAttribute('title', I18N.en.tipMatchCase);
  btnWord.setAttribute('title', I18N.en.tipMatchWord);
  btnRegex.setAttribute('title', I18N.en.tipRegex);
  btnReplace.textContent = I18N.en.btnReplace;
  btnReplace.setAttribute('title', I18N.en.tipReplaceOne);
  A11y.refresh(fakeDoc);
  assert.strictEqual(btnCase.getAttribute('aria-label'), 'Aa, ' + I18N.en.tipMatchCase);
  assert.strictEqual(btnWord.getAttribute('aria-label'), '\\b, ' + I18N.en.tipMatchWord);
  assert.strictEqual(btnReplace.getAttribute('aria-label'), null);
  console.log('PASS: A11y.refresh updates button aria-labels across EN/JA language switches.');
}

// 3. Verify all 13 targeted controls across index.html and lazy modal partials have localized <label for="..."> elements
{
  const partialsDir = path.join(FRONTEND_DIR, 'partials');
  const htmlSources = [
    fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8'),
    ...fs.readdirSync(partialsDir)
      .filter((name) => name.endsWith('.html'))
      .map((name) => fs.readFileSync(path.join(partialsDir, name), 'utf8')),
  ];
  const html = htmlSources.join('\n');
  const expectedControls = [
    'cfg-pii-preset',
    'cfg-pii-confirm-mode',
    'cfg-settings-search',
    'cfg-accent-custom',
    'cfg-accent-custom-hex',
    'cfg-shortcuts-filter',
    'find-input',
    'replace-input',
    'inline-prompt-input',
    'cli-filter-input',
    'quick-pick-input',
    'scraps-search-input',
    'editor',
    'editor-secondary',
  ];

  for (const id of expectedControls) {
    const labelRe = new RegExp('<label\\b[^>]*\\bfor="' + id + '"[^>]*>([\\s\\S]*?)<\\/label>');
    const match = html.match(labelRe);
    assert.ok(match, 'Expected <label for="' + id + '"> in frontend/index.html or frontend/partials/*.html');
    const tag = match[0];
    const i18nMatch = tag.match(/\bdata-i18n="([^"]+)"/);
    assert.ok(i18nMatch, 'Expected data-i18n on <label for="' + id + '">');
    const key = i18nMatch[1];
    assert.ok(I18N.en[key], 'Missing EN i18n key "' + key + '" for ' + id);
    assert.ok(I18N.ja[key], 'Missing JA i18n key "' + key + '" for ' + id);
  }
  console.log('PASS: index.html and modal partials associate localized <label for="..."> elements with all 14 targeted controls.');

  // 3b. Verify distinct SVG glyphs across #header-actions and #secondary-pane-header
  const indexHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  const secondaryPaneHtml = fs.readFileSync(path.join(partialsDir, 'secondary-pane.html'), 'utf8');

  const headerSection = indexHtml.slice(indexHtml.indexOf('id="header-actions"'), indexHtml.indexOf('</header>'));
  const secondaryHeaderStart = secondaryPaneHtml.indexOf('id="secondary-pane-header"');
  const secondaryHeaderEnd = secondaryPaneHtml.indexOf('id="secondary-editor-pane"', secondaryHeaderStart);
  const secondarySection = secondaryPaneHtml.slice(secondaryHeaderStart, secondaryHeaderEnd);
  for (const [label, section] of [['#header-actions', headerSection], ['#secondary-pane-header', secondarySection]]) {
    const seenSvgs = new Map();
    const btnRe = /<button\b[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g;
    let bm;
    while ((bm = btnRe.exec(section)) !== null) {
      const btnId = bm[1];
      const svgM = bm[2].match(/<svg\b[^>]*>([\s\S]*?)<\/svg>/);
      if (!svgM) continue;
      const norm = svgM[1].replace(/\s+/g, ' ').trim();
      assert.ok(!seenSvgs.has(norm), 'Duplicate SVG glyph in ' + label + ' between #' + seenSvgs.get(norm) + ' and #' + btnId);
      seenSvgs.set(norm, btnId);
    }
  }
  console.log('PASS: all icon-only buttons in #header-actions and #secondary-pane-header use distinct SVG glyphs.');

  // 3c. Verify banned engineering jargon does not appear in primary user-facing copy
  const bannedTerms = ['Layer 2', 'syki-filter', 'Interactions API', 'generateContent', 'speech.cpp', 'Harness', 'PTY'];
  const settingsHtml = fs.readFileSync(path.join(partialsDir, 'settings-modal.html'), 'utf8');
  const strippedSettings = settingsHtml.replace(/<!--[\s\S]*?-->/g, '');
  for (const term of bannedTerms) {
    assert.ok(!strippedSettings.includes(term), 'Banned jargon "' + term + '" found in settings-modal.html');
  }
  const checkedKeys = [
    'agentLoopStopTitle', 'ctxHarnessTemplate', 'ctxHarnessStart', 'ctxHarnessStop',
    'piiLayer2Hint', 'piiFilterInstallBtn', 'piiFilterStatusChecking', 'piiFilterStatusInstalled',
    'piiFilterStatusNotInstalled', 'piiFilterStatusNoBackend', 'piiFilterStatusDownloading',
    'piiFilterStatusCanceled', 'piiFilterStatusError',
    'voiceModelHint', 'voicePromptHint',
    'sectionSpeechEngine', 'speechEngineWhisper', 'speechRuntimeLabel', 'terminalApprovePrompt'
  ];
  for (const lang of ['en', 'ja']) {
    const tr = tFor(lang);
    for (const key of checkedKeys) {
      const val = tr(key);
      assert.ok(typeof val === 'string' && val.length > 0 && val !== key, 'Missing i18n key ' + lang + '.' + key);
      for (const term of bannedTerms) {
        assert.ok(!val.includes(term), 'Banned jargon "' + term + '" found in I18N.' + lang + '.' + key + ': ' + val);
      }
    }
  }
  console.log('PASS: primary user-facing copy in settings-modal.html and i18n.js is free of engineering jargon.');
}

function makeFakeDom(lang) {
  const listeners = {};
  const byId = {};

  function el(id, tagName, initialClasses) {
    const node = Object.assign(createMockNode(tagName || 'DIV', null, { id, classes: initialClasses || [] }), {
      lang: '',
      querySelectorAll: () => [],
      querySelector: () => null,
      closest: () => null
    });
    if (id) byId[id] = node;
    return node;
  }

  const html = el('', 'HTML');
  html.lang = lang || 'en';
  const body = el('', 'BODY');
  const editor = el('editor', 'TEXTAREA');
  const editorSecondary = el('editor-secondary', 'TEXTAREA');
  const hint = el('stat-editor-exit-hint', 'SPAN', ['editor-exit-hint', 'visually-hidden']);
  const termHint = el('stat-terminal-exit-hint', 'SPAN', ['editor-exit-hint', 'visually-hidden']);
  const agentPane = el('secondary-agent-pane', 'DIV');
  const xtermInput = el('', 'TEXTAREA', ['xterm-helper-textarea']);
  xtermInput.closest = (sel) => (sel === '#secondary-agent-pane' ? agentPane : null);
  agentPane.querySelectorAll = (sel) => (sel === 'textarea.xterm-helper-textarea' ? [xtermInput] : []);
  const helpBtn = el('btn-help', 'BUTTON');

  const doc = {
    documentElement: html,
    body: body,
    activeElement: body,
    getElementById: (id) => byId[id] || null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    fire(type, event) {
      (listeners[type] || []).slice().forEach((fn) => fn(event || {}));
    }
  };

  return { doc, html, body, editor, editorSecondary, hint, termHint, agentPane, xtermInput, helpBtn };
}

// 4. Markup wiring in frontend/index.html + partials for editor exit hint
{
  const html = readAllFrontendHtml();
  assert.match(
    html,
    /<textarea\b[^>]*id="editor"[^>]*aria-describedby="stat-editor-exit-hint"/,
    '#editor should reference #stat-editor-exit-hint via aria-describedby'
  );
  assert.match(
    html,
    /<textarea\b[^>]*id="editor-secondary"[^>]*aria-describedby="stat-editor-exit-hint"/,
    '#editor-secondary should reference #stat-editor-exit-hint via aria-describedby'
  );
  assert.match(
    html,
    /<div class="status-left">[\s\S]*?<span id="stat-selection"[^>]*>[^<]*<\/span>\s*<span id="stat-editor-exit-hint" class="editor-exit-hint visually-hidden">/,
    '#stat-editor-exit-hint should sit inside #status-bar .status-left after #stat-selection and start visually hidden'
  );
  assert.match(
    html,
    /<span id="stat-editor-exit-hint" class="editor-exit-hint visually-hidden">[^<]*<\/span>\s*<span id="stat-terminal-exit-hint" class="editor-exit-hint visually-hidden">/,
    '#stat-terminal-exit-hint should sit right after #stat-editor-exit-hint and start visually hidden'
  );
  console.log('PASS: index.html wires aria-describedby on both editors and places #stat-editor-exit-hint and #stat-terminal-exit-hint in .status-left.');
}

// 5. Localized hint text updates (en & ja), custom shortcut, and F6 fallback
{
  const prevI18n = globalThis.I18N;
  try {
    globalThis.I18N = I18N;
    const { doc, html, editor, editorSecondary, hint } = makeFakeDom('en');

    A11y.syncEditorExitHint(doc, '');
    assert.strictEqual(hint.textContent, 'Tab: indent · F6: exit editor', 'empty shortcut falls back to F6 in English');
    assert.strictEqual(editor.getAttribute('aria-describedby'), 'stat-editor-exit-hint');
    assert.strictEqual(editorSecondary.getAttribute('aria-describedby'), 'stat-editor-exit-hint');

    A11y.syncEditorExitHint(doc, 'Alt+F6');
    assert.strictEqual(hint.textContent, 'Tab: indent · Alt+F6: exit editor', 'custom shortcut updates English hint');

    html.lang = 'ja';
    A11y.refresh(doc);
    assert.strictEqual(hint.textContent, 'Tab: インデント · Alt+F6: エディタから移動', 'refresh keeps custom shortcut after switching to Japanese');

    A11y.syncEditorExitHint(doc, '   ');
    assert.strictEqual(hint.textContent, 'Tab: インデント · F6: エディタから移動', 'whitespace shortcut falls back to F6 in Japanese');
    assert.strictEqual(A11y.resolveEditorExitShortcut(''), 'F6');
    assert.strictEqual(A11y.resolveEditorExitShortcut('Ctrl+Shift+B'), 'Ctrl+Shift+B');
  } finally {
    if (prevI18n === undefined) delete globalThis.I18N;
    else globalThis.I18N = prevI18n;
  }
  console.log('PASS: syncEditorExitHint and refresh localize en/ja text and fall back to F6.');
}

// 6. Focus visibility toggling on focusin / focusout for both editors
{
  const prevI18n = globalThis.I18N;
  try {
    globalThis.I18N = I18N;
    const { doc, editor, editorSecondary, hint, helpBtn } = makeFakeDom('en');

    A11y.init(doc);
    assert.ok(hint.classList.contains('visually-hidden'), 'hint starts visually hidden when neither editor has focus');

    doc.activeElement = editor;
    doc.fire('focusin', { target: editor });
    assert.ok(!hint.classList.contains('visually-hidden'), 'focusing #editor reveals the hint');

    // Moving focus directly from #editor to #editor-secondary keeps the hint visible
    doc.activeElement = editorSecondary;
    doc.fire('focusout', { target: editor, relatedTarget: editorSecondary });
    assert.ok(!hint.classList.contains('visually-hidden'), 'moving directly to #editor-secondary keeps hint visible');
    doc.fire('focusin', { target: editorSecondary });
    assert.ok(!hint.classList.contains('visually-hidden'), 'focusing #editor-secondary keeps hint visible');

    // Moving focus to a non-editor control hides the hint visually while preserving text for aria-describedby
    doc.activeElement = helpBtn;
    doc.fire('focusout', { target: editorSecondary, relatedTarget: helpBtn });
    assert.ok(hint.classList.contains('visually-hidden'), 'leaving editor hides the hint visually');
    assert.strictEqual(hint.textContent, 'Tab: indent · F6: exit editor', 'hint text stays populated while visually hidden');

    // Focusing #editor again and blurring the window (relatedTarget: null) hides it again
    doc.activeElement = editor;
    doc.fire('focusin', { target: editor });
    assert.ok(!hint.classList.contains('visually-hidden'), 're-focusing #editor reveals the hint');
    doc.activeElement = doc.body;
    doc.fire('focusout', { target: editor, relatedTarget: null });
    assert.ok(hint.classList.contains('visually-hidden'), 'blurring editor hides the hint visually');
  } finally {
    if (prevI18n === undefined) delete globalThis.I18N;
    else globalThis.I18N = prevI18n;
  }
  console.log('PASS: focusin/focusout toggles hint visibility cleanly across #editor and #editor-secondary.');
}

// 7. Global F6 / Shift+F6 fallback in app.js when config.shortcuts.focusChrome is cleared
{
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');

  // Extract the exact focusChrome handler block and matchShortcut helpers from app.js
  const matchStart = appSrc.indexOf('  const shortcutParseCache = new Map();');
  const matchEnd = appSrc.indexOf('\n  function updateShortcutLabels()', matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, 'should locate matchShortcut in app.js');
  const matchShortcutSrc = appSrc.slice(matchStart, matchEnd);

  const handlerStart = appSrc.indexOf('    // F6 / Shift+F6 by default');
  const handlerEnd = appSrc.indexOf('    // Full screen (F11 by default).', handlerStart);
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, 'should locate focusChrome handler in app.js');
  const handlerSrc = appSrc.slice(handlerStart, handlerEnd);

  function runFocusChromeKey(event, focusChromeValue, dialogOpen) {
    const calls = [];
    let prevented = false;
    const e = Object.assign({
      key: 'F6',
      code: 'F6',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented = true; }
    }, event);

    const ctx = {
      isMac: false,
      config: { shortcuts: { focusChrome: focusChromeValue } },
      chromeOverlay: { focusBar(dir) { calls.push(dir); } },
      isDialogOpen: () => !!dialogOpen,
      e: e
    };

    vm.runInNewContext(
      matchShortcutSrc + '\n(function () {\n' + handlerSrc + '\n})();',
      ctx
    );
    return { calls, prevented };
  }

  // Cleared focusChrome still falls back to F6 and Shift+F6
  const f6Cleared = runFocusChromeKey({ key: 'F6', code: 'F6', shiftKey: false }, '', false);
  assert.deepStrictEqual(f6Cleared.calls, [1], 'F6 moves focus to chrome bar when focusChrome is cleared');
  assert.strictEqual(f6Cleared.prevented, true);

  const shiftF6Cleared = runFocusChromeKey({ key: 'F6', code: 'F6', shiftKey: true }, '', false);
  assert.deepStrictEqual(shiftF6Cleared.calls, [-1], 'Shift+F6 moves focus backwards when focusChrome is cleared');
  assert.strictEqual(shiftF6Cleared.prevented, true);

  // Open dialog suppresses focusChrome
  const inDialog = runFocusChromeKey({ key: 'F6', code: 'F6', shiftKey: false }, '', true);
  assert.deepStrictEqual(inDialog.calls, [], 'F6 does not steal focus while a dialog is open');
  assert.strictEqual(inDialog.prevented, false);

  // Custom focusChrome shortcut still works
  const custom = runFocusChromeKey({ key: 'F6', code: 'F6', altKey: true, shiftKey: false }, 'Alt+F6', false);
  assert.deepStrictEqual(custom.calls, [1], 'custom Alt+F6 shortcut calls chromeOverlay.focusBar(1)');
  assert.strictEqual(custom.prevented, true);

  console.log('PASS: app.js focusChrome handler keeps F6 / Shift+F6 working when focusChrome is cleared.');
}

// 7b. Terminal exit hint wiring (aria-describedby, en/ja localization, focusin/focusout visibility)
{
  const prevI18n = globalThis.I18N;
  try {
    globalThis.I18N = I18N;
    const { doc, html, editor, hint, termHint, xtermInput, helpBtn } = makeFakeDom('en');

    A11y.init(doc);
    assert.strictEqual(xtermInput.getAttribute('aria-describedby'), 'stat-terminal-exit-hint', 'xterm helper textarea gets aria-describedby="stat-terminal-exit-hint"');
    assert.strictEqual(termHint.textContent, 'Tab: terminal input · F6: exit terminal', 'English terminal exit hint defaults to F6');
    assert.ok(termHint.classList.contains('visually-hidden'), 'terminal exit hint starts visually hidden');

    // Focusing terminal textarea reveals #stat-terminal-exit-hint and keeps #stat-editor-exit-hint hidden
    doc.activeElement = xtermInput;
    doc.fire('focusin', { target: xtermInput });
    assert.ok(!termHint.classList.contains('visually-hidden'), 'focusing xterm helper textarea reveals #stat-terminal-exit-hint');
    assert.ok(hint.classList.contains('visually-hidden'), '#stat-editor-exit-hint stays hidden while terminal is focused');

    // Switching language to ja and customizing shortcut updates #stat-terminal-exit-hint
    A11y.syncEditorExitHint(doc, 'Alt+F6');
    assert.strictEqual(termHint.textContent, 'Tab: terminal input · Alt+F6: exit terminal', 'custom shortcut updates English terminal exit hint');
    html.lang = 'ja';
    A11y.refresh(doc);
    assert.strictEqual(termHint.textContent, 'Tab: ターミナル入力 · Alt+F6: ターミナルから移動', 'refresh localizes Japanese terminal exit hint with custom shortcut');
    A11y.syncEditorExitHint(doc, '');
    assert.strictEqual(termHint.textContent, 'Tab: ターミナル入力 · F6: ターミナルから移動', 'empty shortcut falls back to F6 in Japanese terminal exit hint');

    // Moving focus from terminal to #editor swaps hints cleanly
    doc.activeElement = editor;
    doc.fire('focusout', { target: xtermInput, relatedTarget: editor });
    assert.ok(termHint.classList.contains('visually-hidden'), 'leaving terminal for editor hides #stat-terminal-exit-hint');
    assert.ok(!hint.classList.contains('visually-hidden'), 'moving to editor reveals #stat-editor-exit-hint');

    // Moving focus back to terminal and then blurring hides #stat-terminal-exit-hint
    doc.activeElement = xtermInput;
    doc.fire('focusin', { target: xtermInput });
    assert.ok(!termHint.classList.contains('visually-hidden'), 're-focusing terminal reveals #stat-terminal-exit-hint');
    doc.activeElement = helpBtn;
    doc.fire('focusout', { target: xtermInput, relatedTarget: helpBtn });
    assert.ok(termHint.classList.contains('visually-hidden'), 'focusout to non-terminal control hides #stat-terminal-exit-hint');
  } finally {
    if (prevI18n === undefined) delete globalThis.I18N;
    else globalThis.I18N = prevI18n;
  }
  console.log('PASS: terminal exit hint wires aria-describedby, en/ja text, and focusin/focusout visibility.');
}

// 7c. Terminal focus-isolation guard in app.js honors focusChrome / Shift+focusChrome and Ctrl+1
{
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
  const matchStart = appSrc.indexOf('  const shortcutParseCache = new Map();');
  const matchEnd = appSrc.indexOf('\n  function updateShortcutLabels()', matchStart);
  assert.ok(matchStart > 0 && matchEnd > matchStart, 'should locate matchShortcut and matchFocusChromeShortcut in app.js');
  const matchShortcutSrc = appSrc.slice(matchStart, matchEnd);

  const guardStart = appSrc.indexOf('    // Focus isolation: when the embedded terminal has keyboard focus');
  const guardEnd = appSrc.indexOf('    // Voice input start/stop', guardStart);
  assert.ok(guardStart > 0 && guardEnd > guardStart, 'should locate terminal focus-isolation guard in app.js');
  const guardSrc = appSrc.slice(guardStart, guardEnd);

  function runTerminalGuardKey(event, focusChromeValue, dialogOpen) {
    const focusBarCalls = [];
    let editorFocused = false;
    let prevented = false;
    const e = Object.assign({
      key: 'F6',
      code: 'F6',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() { prevented = true; }
    }, event);
    const isCtrl = !!(e.ctrlKey || e.metaKey);

    const ctx = {
      isMac: false,
      isCtrl,
      config: { shortcuts: { focusChrome: focusChromeValue } },
      window: { TerminalPane: { isTerminalElement: () => true } },
      document: { activeElement: {} },
      editorEl: { focus() { editorFocused = true; } },
      activePane: 'secondary',
      updatePaneFocusClasses() {},
      renderTabs() {},
      chromeOverlay: { focusBar(dir) { focusBarCalls.push(dir); } },
      isDialogOpen: () => !!dialogOpen,
      e
    };

    vm.runInNewContext(
      matchShortcutSrc + '\n(function () {\n' + guardSrc + '\n})();',
      ctx
    );
    return { focusBarCalls, editorFocused, prevented };
  }

  const f6 = runTerminalGuardKey({ key: 'F6', code: 'F6' }, '', false);
  assert.deepStrictEqual(f6.focusBarCalls, [1], 'F6 exits terminal to chrome bar');
  assert.strictEqual(f6.prevented, true);

  const shiftF6 = runTerminalGuardKey({ key: 'F6', code: 'F6', shiftKey: true }, '', false);
  assert.deepStrictEqual(shiftF6.focusBarCalls, [-1], 'Shift+F6 exits terminal backwards to chrome bar');
  assert.strictEqual(shiftF6.prevented, true);

  const shiftChord = runTerminalGuardKey({ key: 'F6', code: 'F6', ctrlKey: true, shiftKey: true }, 'Ctrl+Shift+F6', false);
  assert.deepStrictEqual(shiftChord.focusBarCalls, [1], 'focusChrome chord already containing Shift moves forward');
  assert.strictEqual(shiftChord.prevented, true);

  const blockedByDialog = runTerminalGuardKey({ key: 'F6', code: 'F6' }, 'F6', true);
  assert.deepStrictEqual(blockedByDialog.focusBarCalls, [], 'focusChrome stays disabled in terminal guard while dialog is open');
  assert.strictEqual(blockedByDialog.prevented, false);

  const ctrl1 = runTerminalGuardKey({ key: '1', code: 'Digit1', ctrlKey: true }, 'F6', false);
  assert.strictEqual(ctrl1.editorFocused, true, 'Ctrl+1 focuses #editor from terminal');
  assert.strictEqual(ctrl1.prevented, true);

  console.log('PASS: app.js terminal guard honors focusChrome, Shift+focusChrome, dialog guard, and Ctrl+1.');
}

// 8. Markup assertions for #stat-zoom, #zoom-popover, and partials/pii-confirm-modal.html
{
  const indexHtml = readAllFrontendHtml();
  assert.match(
    indexHtml,
    /<button\b[^>]*id="stat-zoom"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"[^>]*aria-controls="zoom-popover"/,
    '#stat-zoom should declare aria-haspopup="dialog", aria-expanded="false", and aria-controls="zoom-popover"'
  );
  const zoomPopoverTag = indexHtml.match(/<div\b[^>]*id="zoom-popover"[^>]*>/);
  assert.ok(zoomPopoverTag, 'should find #zoom-popover opening tag in frontend/index.html');
  assert.match(
    zoomPopoverTag[0],
    /<div\b[^>]*id="zoom-popover"[^>]*role="dialog"[^>]*aria-modal="false"[^>]*aria-label="Zoom"/,
    '#zoom-popover should declare role="dialog", aria-modal="false", and aria-label="Zoom"'
  );
  assert.ok(
    !/\bstyle\s*=\s*["'][^"']*background\s*:/i.test(zoomPopoverTag[0]),
    '#zoom-popover must not define an inline background style'
  );

  const piiHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'pii-confirm-modal.html'), 'utf8');
  const piiBackdropTag = piiHtml.match(/<div\b[^>]*id="pii-confirm-modal"[^>]*>/);
  assert.ok(piiBackdropTag, 'should find #pii-confirm-modal backdrop in partials/pii-confirm-modal.html');
  assert.ok(!/\brole="dialog"/.test(piiBackdropTag[0]), '#pii-confirm-modal backdrop must not declare role="dialog"');
  assert.ok(!/\baria-modal=/.test(piiBackdropTag[0]), '#pii-confirm-modal backdrop must not declare aria-modal');
  assert.match(
    piiHtml,
    /<div\b[^>]*class="modal-card"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="pii-confirm-title"/,
    '#pii-confirm-modal .modal-card should declare role="dialog", aria-modal="true", and aria-labelledby="pii-confirm-title"'
  );

  // Disclosure ARIA on #btn-toggle-replace and #btn-cli-filter-expand
  const toggleReplaceTag = indexHtml.match(/<button\b[^>]*id="btn-toggle-replace"[^>]*>/);
  assert.ok(toggleReplaceTag, 'should find #btn-toggle-replace opening tag in frontend/index.html');
  assert.match(toggleReplaceTag[0], /\baria-expanded="false"/, '#btn-toggle-replace should start with aria-expanded="false"');
  assert.match(toggleReplaceTag[0], /\baria-controls="replace-row"/, '#btn-toggle-replace should declare aria-controls="replace-row"');

  const cliExpandTag = indexHtml.match(/<button\b[^>]*id="btn-cli-filter-expand"[^>]*>/);
  assert.ok(cliExpandTag, 'should find #btn-cli-filter-expand opening tag in frontend/index.html');
  assert.match(cliExpandTag[0], /\baria-expanded="false"/, '#btn-cli-filter-expand should start with aria-expanded="false"');
  assert.match(cliExpandTag[0], /\baria-controls="cli-filter-preview"/, '#btn-cli-filter-expand should declare aria-controls="cli-filter-preview"');

  // Focusable labeled scrollable previews: #cli-filter-preview and #pii-confirm-preview
  const cliPreviewTag = indexHtml.match(/<div\b[^>]*id="cli-filter-preview"[^>]*>/);
  assert.ok(cliPreviewTag, 'should find #cli-filter-preview opening tag in frontend/index.html');
  assert.match(cliPreviewTag[0], /\btabindex="0"/, '#cli-filter-preview should be keyboard focusable with tabindex="0"');
  assert.match(cliPreviewTag[0], /\brole="region"/, '#cli-filter-preview should declare role="region"');
  assert.match(cliPreviewTag[0], /\baria-label="Command preview"/, '#cli-filter-preview should declare aria-label="Command preview"');
  assert.match(cliPreviewTag[0], /\bdata-i18n-aria-label="cliPreviewLabel"/, '#cli-filter-preview should declare data-i18n-aria-label="cliPreviewLabel"');

  assert.match(
    piiHtml,
    /<div\b[^>]*id="pii-confirm-preview-label"[^>]*data-i18n="piiConfirmPreviewLabel"/,
    'partials/pii-confirm-modal.html should define #pii-confirm-preview-label'
  );
  const piiPreviewTag = piiHtml.match(/<pre\b[^>]*id="pii-confirm-preview"[^>]*>/);
  assert.ok(piiPreviewTag, 'should find #pii-confirm-preview opening tag in partials/pii-confirm-modal.html');
  assert.match(piiPreviewTag[0], /\btabindex="0"/, '#pii-confirm-preview should be keyboard focusable with tabindex="0"');
  assert.match(piiPreviewTag[0], /\brole="region"/, '#pii-confirm-preview should declare role="region"');
  assert.match(piiPreviewTag[0], /\baria-labelledby="pii-confirm-preview-label"/, '#pii-confirm-preview should declare aria-labelledby="pii-confirm-preview-label"');

  const panelsCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'panels.css'), 'utf8');
  assert.match(
    panelsCss,
    /\.cli-filter-preview:focus-visible[\s\S]*?#pii-confirm-preview:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/,
    'panels.css should define :focus-visible outline styles for .cli-filter-preview and #pii-confirm-preview'
  );

  console.log('PASS: markup attributes verified for #stat-zoom, #zoom-popover, #pii-confirm-modal, disclosure toggles, and focusable previews.');
}

// 9. Single dialog role normalization, dynamic modal observation, registerDialog, and bindPopover
{
  // Lightweight DOM + MutationObserver harness for Node unit tests
  function createInteractiveDom() {
    const observers = [];
    class FakeMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.targets = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(target, opts) {
        this.targets.push({ target, opts });
      }
      disconnect() {
        this.disconnected = true;
      }
      notify(target, records) {
        if (this.disconnected) return;
        for (const t of this.targets) {
          if (t.target === target) {
            this.cb(records, this);
            break;
          }
        }
      }
    }

    function emitMutation(target, record) {
      for (const obs of observers.slice()) {
        obs.notify(target, [record]);
      }
    }

    const docListeners = {};
    const winListeners = {};
    const byId = {};

    function makeNode(tagName, id, classes) {
      const attrs = new Map();
      const classSet = new Set(classes || []);
      const listeners = {};
      const node = {
        nodeType: 1,
        tagName: (tagName || 'DIV').toUpperCase(),
        id: id || '',
        disabled: false,
        isConnected: true,
        parentNode: null,
        children: [],
        _visible: true,
        classList: createMockClassList(Array.from(classSet), {
          onChange(set) {
            if (set.size !== classSet.size) {
              classSet.clear();
              set.forEach((c) => classSet.add(c));
              emitMutation(node, { type: 'attributes', attributeName: 'class', target: node });
            }
          }
        }),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        hasAttribute: (k) => attrs.has(k),
        removeAttribute: (k) => attrs.delete(k),
        getBoundingClientRect: () => (node._visible && !classSet.has('hidden') ? { width: 100, height: 30 } : { width: 0, height: 0 }),
        checkVisibility: () => node._visible && !classSet.has('hidden') && node.isConnected,
        focus() {
          if (this.disabled) return;
          doc.activeElement = this;
          doc.dispatch('focusin', { target: this });
        },
        appendChild(child) {
          child.parentNode = this;
          child.isConnected = true;
          this.children.push(child);
          if (child.id) byId[child.id] = child;
          emitMutation(this, { type: 'childList', addedNodes: [child], removedNodes: [] });
          return child;
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx >= 0) this.children.splice(idx, 1);
          child.parentNode = null;
          child.isConnected = false;
          emitMutation(this, { type: 'childList', addedNodes: [], removedNodes: [child] });
          return child;
        },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
        contains(other) {
          let cur = other;
          while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        closest(sel) {
          let cur = this;
          while (cur) {
            if (sel === '.modal-backdrop' && cur.classList.contains('modal-backdrop')) return cur;
            cur = cur.parentNode;
          }
          return null;
        },
        get firstElementChild() {
          return this.children[0] || null;
        },
        querySelector(sel) {
          return this.querySelectorAll(sel)[0] || null;
        },
        querySelectorAll(sel) {
          const out = [];
          const walk = (n) => {
            for (const c of n.children) {
              if (matchesSelector(c, sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        addEventListener(type, fn) {
          (listeners[type] = listeners[type] || []).push(fn);
        },
        removeEventListener(type, fn) {
          if (!listeners[type]) return;
          listeners[type] = listeners[type].filter((f) => f !== fn);
        },
        dispatch(type, ev) {
          const event = Object.assign({
            target: this,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; }
          }, ev || {});
          (listeners[type] || []).slice().forEach((fn) => fn(event));
          return event;
        }
      };
      if (id) byId[id] = node;
      return node;
    }

    function matchesSelector(el, sel) {
      if (!sel) return false;
      const parts = sel.split(',').map((s) => s.trim());
      return parts.some((p) => {
        if (p === '.modal-backdrop') return el.classList.contains('modal-backdrop');
        if (p === '.modal-card') return el.classList.contains('modal-card');
        if (p === 'h1' || p === 'h2' || p === 'h3' || p === 'h4') return el.tagName === p.toUpperCase();
        if (p === '[id$="-title"]') return !!(el.id && el.id.endsWith('-title'));
        if (p.startsWith('button')) return el.tagName === 'BUTTON' && (!p.includes(':not([disabled])') || !el.disabled);
        if (p.startsWith('select')) return el.tagName === 'SELECT' && (!p.includes(':not([disabled])') || !el.disabled);
        if (p.startsWith('input')) return el.tagName === 'INPUT' && (!p.includes(':not([disabled])') || !el.disabled);
        if (p.startsWith('textarea')) return el.tagName === 'TEXTAREA' && (!p.includes(':not([disabled])') || !el.disabled);
        if (p.startsWith('#')) return el.id === p.slice(1);
        return false;
      });
    }

    const html = makeNode('HTML', '', []);
    html.lang = 'en';
    const body = makeNode('BODY', '', []);
    const editor = makeNode('TEXTAREA', 'editor', []);
    body.appendChild(editor);

    const doc = {
      documentElement: html,
      body: body,
      activeElement: body,
      getElementById: (id) => byId[id] || null,
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      addEventListener(type, fn) {
        (docListeners[type] = docListeners[type] || []).push(fn);
      },
      removeEventListener(type, fn) {
        if (!docListeners[type]) return;
        docListeners[type] = docListeners[type].filter((f) => f !== fn);
      },
      dispatch(type, ev) {
        const event = Object.assign({
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; }
        }, ev || {});
        (docListeners[type] || []).slice().forEach((fn) => fn(event));
        return event;
      }
    };

    const win = {
      addEventListener(type, fn) {
        (winListeners[type] = winListeners[type] || []).push(fn);
      },
      removeEventListener(type, fn) {
        if (!winListeners[type]) return;
        winListeners[type] = winListeners[type].filter((f) => f !== fn);
      }
    };

    return { doc, win, body, editor, makeNode, FakeMutationObserver };
  }

  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  try {
    const env = createInteractiveDom();
    globalThis.MutationObserver = env.FakeMutationObserver;
    globalThis.requestAnimationFrame = (fn) => fn();

    // Pre-existing modal with duplicate role="dialog" on backdrop should normalize onto .modal-card
    const piiBackdrop = env.makeNode('DIV', 'pii-confirm-modal', ['modal-backdrop', 'hidden']);
    piiBackdrop.setAttribute('role', 'dialog');
    piiBackdrop.setAttribute('aria-modal', 'true');
    piiBackdrop.setAttribute('aria-labelledby', 'pii-confirm-title');
    const piiCard = env.makeNode('DIV', '', ['modal-card']);
    const piiTitle = env.makeNode('H3', 'pii-confirm-title', []);
    const piiSend = env.makeNode('BUTTON', 'btn-pii-confirm-send', []);
    piiCard.appendChild(piiTitle);
    piiCard.appendChild(piiSend);
    piiBackdrop.appendChild(piiCard);
    env.body.appendChild(piiBackdrop);

    A11y.init(env.doc);
    assert.strictEqual(piiBackdrop.getAttribute('role'), null, 'markDialogs removes role="dialog" from .modal-backdrop');
    assert.strictEqual(piiBackdrop.getAttribute('aria-modal'), null, 'markDialogs removes aria-modal from .modal-backdrop');
    assert.strictEqual(piiCard.getAttribute('role'), 'dialog', 'markDialogs sets role="dialog" on .modal-card');
    assert.strictEqual(piiCard.getAttribute('aria-modal'), 'true', 'markDialogs sets aria-modal="true" on .modal-card');
    assert.strictEqual(piiCard.getAttribute('aria-labelledby'), 'pii-confirm-title', 'markDialogs preserves aria-labelledby on .modal-card');

    // Alertdialog modal preserves role="alertdialog" and explicit aria-describedby while filling missing attributes
    const alertBackdrop = env.makeNode('DIV', 'confirm-modal', ['modal-backdrop', 'hidden']);
    const alertCard = env.makeNode('DIV', '', ['modal-card', 'modal-small']);
    alertCard.setAttribute('role', 'alertdialog');
    alertCard.setAttribute('aria-describedby', 'confirm-modal-message');
    const alertTitle = env.makeNode('H2', 'confirm-modal-title', []);
    alertCard.appendChild(alertTitle);
    alertBackdrop.appendChild(alertCard);
    env.body.appendChild(alertBackdrop);
    A11y.init(env.doc);
    assert.strictEqual(alertCard.getAttribute('role'), 'alertdialog', 'markDialogs preserves role="alertdialog" on .modal-card');
    assert.strictEqual(alertCard.getAttribute('aria-modal'), 'true', 'markDialogs sets aria-modal="true" on alertdialog');
    assert.strictEqual(alertCard.getAttribute('aria-labelledby'), 'confirm-modal-title', 'markDialogs sets aria-labelledby on alertdialog');
    assert.strictEqual(alertCard.getAttribute('aria-describedby'), 'confirm-modal-message', 'markDialogs preserves explicit aria-describedby on alertdialog');

    // Dynamic modal inserted into document.body (like #ai-activity-log-modal)
    const triggerBtn = env.makeNode('BUTTON', 'btn-open-log', []);
    env.body.appendChild(triggerBtn);
    triggerBtn.focus();
    assert.strictEqual(env.doc.activeElement, triggerBtn);

    const dynBackdrop = env.makeNode('DIV', 'ai-activity-log-modal', ['modal-backdrop']);
    const dynCard = env.makeNode('DIV', '', ['modal-card']);
    const dynTitle = env.makeNode('H3', '', []);
    const dynDisabled = env.makeNode('BUTTON', 'dyn-disabled', []);
    dynDisabled.disabled = true;
    const dynClear = env.makeNode('BUTTON', 'dyn-clear', []);
    const dynClose = env.makeNode('BUTTON', 'dyn-close', []);
    dynCard.appendChild(dynTitle);
    dynCard.appendChild(dynDisabled);
    dynCard.appendChild(dynClear);
    dynCard.appendChild(dynClose);
    dynBackdrop.appendChild(dynCard);

    env.body.appendChild(dynBackdrop);
    assert.strictEqual(dynCard.getAttribute('role'), 'dialog', 'dynamic modal gets role="dialog"');
    assert.strictEqual(dynCard.getAttribute('aria-modal'), 'true', 'dynamic modal gets aria-modal="true"');
    assert.ok(dynCard.getAttribute('aria-labelledby'), 'dynamic modal gets aria-labelledby');
    assert.strictEqual(env.doc.activeElement, dynClear, 'dynamic modal skips disabled button and focuses first enabled control');

    // Tab wraps inside dynamic modal
    dynClose.focus();
    const tabEv = env.doc.dispatch('keydown', { key: 'Tab', shiftKey: false });
    assert.strictEqual(tabEv.defaultPrevented, true, 'Tab at last control wraps to first');
    assert.strictEqual(env.doc.activeElement, dynClear);

    // Removing dynamic modal from DOM restores focus to triggerBtn
    dynBackdrop.remove();
    assert.strictEqual(env.doc.activeElement, triggerBtn, 'removing dynamic modal restores focus to opener');

    // registerDialog with custom initialFocus on class-based modal
    const customTrigger = env.makeNode('BUTTON', 'btn-custom', []);
    env.body.appendChild(customTrigger);
    const customBackdrop = env.makeNode('DIV', 'custom-modal', ['modal-backdrop', 'hidden']);
    const customCard = env.makeNode('DIV', '', ['modal-card']);
    const firstBtn = env.makeNode('BUTTON', 'custom-first', []);
    const preferredBtn = env.makeNode('BUTTON', 'custom-preferred', []);
    customCard.appendChild(firstBtn);
    customCard.appendChild(preferredBtn);
    customBackdrop.appendChild(customCard);
    env.body.appendChild(customBackdrop);

    A11y.registerDialog(customBackdrop, { doc: env.doc, initialFocus: preferredBtn });
    customTrigger.focus();
    customBackdrop.classList.remove('hidden');
    assert.strictEqual(env.doc.activeElement, preferredBtn, 'registerDialog uses custom initialFocus');
    customBackdrop.classList.add('hidden');
    assert.strictEqual(env.doc.activeElement, customTrigger, 'hiding class-based modal restores focus to opener');

    // bindPopover lifecycle
    const popTrigger = env.makeNode('BUTTON', 'stat-zoom', []);
    const popEl = env.makeNode('DIV', 'zoom-popover', ['hidden']);
    const popOut = env.makeNode('BUTTON', 'zoom-pop-out', []);
    const popIn = env.makeNode('BUTTON', 'zoom-pop-in', []);
    const popReset = env.makeNode('BUTTON', 'zoom-pop-reset', []);
    popEl.appendChild(popOut);
    popEl.appendChild(popIn);
    popEl.appendChild(popReset);
    env.body.appendChild(popTrigger);
    env.body.appendChild(popEl);

    let positioned = 0;
    const popCtrl = A11y.bindPopover({
      trigger: popTrigger,
      popover: popEl,
      doc: env.doc,
      win: env.win,
      initialFocus: popOut,
      position: () => { positioned++; }
    });
    assert.strictEqual(popTrigger.getAttribute('aria-haspopup'), 'dialog');
    assert.strictEqual(popTrigger.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(popTrigger.getAttribute('aria-controls'), 'zoom-popover');
    assert.strictEqual(popEl.getAttribute('aria-modal'), 'false');

    // Click trigger opens popover and focuses popOut
    popTrigger.focus();
    popTrigger.dispatch('click');
    assert.strictEqual(popCtrl.isOpen(), true);
    assert.strictEqual(popTrigger.getAttribute('aria-expanded'), 'true');
    assert.strictEqual(env.doc.activeElement, popOut);
    assert.strictEqual(positioned, 1);

    // Tab wraps from last button back to first button inside popover
    popReset.focus();
    const popTab = popEl.dispatch('keydown', { key: 'Tab', shiftKey: false });
    assert.strictEqual(popTab.defaultPrevented, true);
    assert.strictEqual(env.doc.activeElement, popOut);

    // Escape closes popover and restores focus to trigger
    const popEsc = popEl.dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(popEsc.defaultPrevented, true);
    assert.strictEqual(popCtrl.isOpen(), false);
    assert.strictEqual(popTrigger.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(env.doc.activeElement, popTrigger);

    // Outside click closes popover without stealing focus
    popCtrl.open();
    assert.strictEqual(popCtrl.isOpen(), true);
    env.editor.focus();
    env.doc.dispatch('pointerdown', { target: env.editor });
    assert.strictEqual(popCtrl.isOpen(), false);
    assert.strictEqual(popTrigger.getAttribute('aria-expanded'), 'false');
    assert.strictEqual(env.doc.activeElement, env.editor, 'outside click does not steal focus back to trigger');

    // Exported focus/IME primitives
    assert.strictEqual(A11y.isImeComposingKey({ isComposing: true }), true);
    assert.strictEqual(A11y.isImeComposingKey({ keyCode: 229 }), true);
    assert.strictEqual(A11y.isImeComposingKey({ key: 'Enter', isComposing: false, keyCode: 13 }), false);
    assert.strictEqual(A11y.isImeComposingKey(null), false);

    const primParent = env.makeNode('DIV', 'prim-parent', []);
    const primChild = env.makeNode('BUTTON', 'prim-child', []);
    const primHidden = env.makeNode('BUTTON', 'prim-hidden', ['hidden']);
    const primDisabled = env.makeNode('BUTTON', 'prim-disabled', []);
    primDisabled.disabled = true;
    const primSibling = env.makeNode('BUTTON', 'prim-sibling', []);
    primParent.appendChild(primChild);
    primParent.appendChild(primHidden);
    primParent.appendChild(primDisabled);
    env.body.appendChild(primParent);
    env.body.appendChild(primSibling);

    assert.strictEqual(A11y.containsNode(primParent, primChild), true);
    assert.strictEqual(A11y.containsNode(primParent, primSibling), false);
    assert.strictEqual(A11y.isVisible(primChild), true);
    assert.strictEqual(A11y.canFocusNode(primChild, env.doc), true);
    assert.strictEqual(A11y.canFocusNode(primHidden, env.doc), false);
    assert.strictEqual(A11y.canFocusNode(primDisabled, env.doc), false);
    assert.strictEqual(A11y.canFocusNode(env.body, env.doc), false);

    primChild.focus();
    assert.strictEqual(A11y.captureOpener(env.doc, null, primParent), null);
    primSibling.focus();
    assert.strictEqual(A11y.captureOpener(env.doc, null, primParent), primSibling);
    assert.strictEqual(A11y.captureOpener(env.doc, [primHidden, primSibling], primParent), primHidden);

    primChild.focus();
    const restored = A11y.restoreFocus(env.doc, [primChild, primHidden, primSibling], primParent);
    assert.strictEqual(restored, primSibling);
    assert.strictEqual(env.doc.activeElement, primSibling);

    // bindPopover arrowKeys, bindTriggerClick: false, and canOpen
    const arrowTrig = env.makeNode('BUTTON', 'arrow-trig', []);
    const arrowPop = env.makeNode('DIV', 'arrow-pop', ['hidden']);
    const arrowB1 = env.makeNode('BUTTON', 'arrow-b1', []);
    const arrowB2 = env.makeNode('BUTTON', 'arrow-b2', []);
    arrowPop.appendChild(arrowB1);
    arrowPop.appendChild(arrowB2);
    env.body.appendChild(arrowTrig);
    env.body.appendChild(arrowPop);

    let allowOpen = false;
    const arrowCtrl = A11y.bindPopover({
      trigger: arrowTrig,
      popover: arrowPop,
      doc: env.doc,
      win: env.win,
      arrowKeys: true,
      bindTriggerClick: false,
      canOpen: () => allowOpen
    });

    arrowTrig.dispatch('click');
    assert.strictEqual(arrowCtrl.isOpen(), false, 'bindTriggerClick: false must not attach trigger click handler');
    arrowCtrl.open();
    assert.strictEqual(arrowCtrl.isOpen(), false, 'canOpen returning false must block open()');

    allowOpen = true;
    arrowCtrl.open();
    assert.strictEqual(arrowCtrl.isOpen(), true);
    assert.strictEqual(env.doc.activeElement, arrowB1);

    const downEv = arrowPop.dispatch('keydown', { key: 'ArrowDown' });
    assert.strictEqual(downEv.defaultPrevented, true);
    assert.strictEqual(env.doc.activeElement, arrowB2);

    const upEv = arrowPop.dispatch('keydown', { key: 'ArrowUp' });
    assert.strictEqual(upEv.defaultPrevented, true);
    assert.strictEqual(env.doc.activeElement, arrowB1);

    const imeEsc = arrowPop.dispatch('keydown', { key: 'Escape', isComposing: true });
    assert.strictEqual(Boolean(imeEsc.defaultPrevented), false);
    assert.strictEqual(arrowCtrl.isOpen(), true);

    arrowCtrl.destroy();
    assert.strictEqual(arrowCtrl.isOpen(), false);

    console.log('PASS: dynamic modal observation, role normalization, registerDialog, and bindPopover work as expected.');
  } finally {
    if (prevMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = prevMO;
    if (prevRAF === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRAF;
  }
}

// 10. A11y.announce() polite and assertive live regions
{
  const created = {};
  const bodyChildren = [];
  function makeNode(tag) {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    };
    return node;
  }
  const fakeDoc = {
    body: {
      appendChild(n) {
        bodyChildren.push(n);
        if (n.id) created[n.id] = n;
        return n;
      }
    },
    getElementById: (id) => created[id] || null,
    createElement: (tag) => makeNode(tag),
  };

  assert.strictEqual(A11y.announce('   ', 'polite', fakeDoc), '');
  assert.strictEqual(bodyChildren.length, 0, 'empty message does not create live regions');

  assert.strictEqual(A11y.announce('Voice recording started', 'polite', fakeDoc), 'Voice recording started');
  const polite = created['a11y-live-polite'];
  assert.ok(polite, 'polite live region created');
  assert.strictEqual(polite.className, 'visually-hidden');
  assert.strictEqual(polite.getAttribute('role'), 'status');
  assert.strictEqual(polite.getAttribute('aria-live'), 'polite');
  assert.strictEqual(polite.getAttribute('aria-atomic'), 'true');
  assert.strictEqual(polite.textContent, 'Voice recording started');

  assert.strictEqual(A11y.announce('Critical alert', 'assertive', fakeDoc), 'Critical alert');
  const assertive = created['a11y-live-assertive'];
  assert.ok(assertive, 'assertive live region created');
  assert.strictEqual(assertive.className, 'visually-hidden');
  assert.strictEqual(assertive.getAttribute('role'), 'alert');
  assert.strictEqual(assertive.getAttribute('aria-live'), 'assertive');
  assert.strictEqual(assertive.getAttribute('aria-atomic'), 'true');
  assert.strictEqual(assertive.textContent, 'Critical alert');
  console.log('PASS: A11y.announce creates and updates polite/assertive live regions.');
}

// 9. Skip link activation targets #editor (or #preview-pane when preview mode is active)
{
  const focused = [];
  function mkEl(id, hidden) {
    const classes = new Set(hidden ? ['hidden'] : []);
    const attrs = {};
    return {
      id,
      classList: createMockClassList(hidden ? ['hidden'] : []),
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      focus: () => focused.push(id),
    };
  }
  const editor = mkEl('editor', false);
  const editorPane = mkEl('editor-pane', false);
  const previewPane = mkEl('preview-pane', true);
  const byId = { editor, 'editor-pane': editorPane, 'preview-pane': previewPane };
  const fakeDoc = { getElementById: (id) => byId[id] || null };

  let prevented = false;
  const target1 = A11y.activateSkipLink(fakeDoc, { preventDefault: () => { prevented = true; } });
  assert.strictEqual(prevented, true);
  assert.strictEqual(target1, editor);
  assert.deepStrictEqual(focused, ['editor']);

  // Switch to preview mode: #editor-pane hidden, #preview-pane visible
  editorPane.classList.add('hidden');
  previewPane.classList.remove('hidden');
  const target2 = A11y.activateSkipLink(fakeDoc, { preventDefault: () => {} });
  assert.strictEqual(target2, previewPane);
  assert.strictEqual(previewPane.getAttribute('tabindex'), '-1', 'preview pane receives tabindex=-1 when focused via skip link');
  assert.deepStrictEqual(focused, ['editor', 'preview-pane']);
  console.log('PASS: activateSkipLink focuses #editor or #preview-pane depending on preview mode.');
}

// 10. Static live regions, skip link, heading hierarchy, and localized voice recovery markup
{
  const indexHtml = readAllFrontendHtml();
  const settingsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'settings-modal.html'), 'utf8');
  const combinedHtml = indexHtml + '\n' + settingsHtml;

  // Skip link is the first child inside #app before <header id="header">
  assert.match(
    indexHtml,
    /<div id="app">\s*<a\b[^>]*href="#editor"[^>]*class="skip-link"[^>]*data-i18n="skipToEditor"[^>]*>Skip to editor<\/a>\s*(?:<!--[\s\S]*?-->\s*)?<header id="header"/,
    '.skip-link must be the first child inside #app before <header id="header">'
  );

  // Visually hidden h1 inside <main id="workspace">
  assert.match(
    indexHtml,
    /<main id="workspace">\s*<h1\b[^>]*id="workspace-heading"[^>]*class="visually-hidden"[^>]*data-i18n="workspaceHeading"/,
    '<h1 id="workspace-heading" class="visually-hidden"> must appear inside <main id="workspace">'
  );

  // All 11 async status containers expose role="status" and aria-live="polite"
  const liveRegionIds = [
    'inline-prompt-setup',
    'pii-filter-status',
    'lite-local-status',
    'ghost-local-status',
    'decision-local-status',
    'speech-model-status-rt',
    'speech-model-status-bt',
    'meeting-audio-check-result',
    'speech-runtime-status',
    'sendto-status-badge',
    'sendto-result-hint',
  ];
  for (const id of liveRegionIds) {
    const tagRe = new RegExp('<[a-z]+\\b[^>]*\\bid="' + id + '"[^>]*>', 'i');
    const m = combinedHtml.match(tagRe);
    assert.ok(m, 'Missing status container #' + id);
    assert.match(m[0], /\brole="status"/, '#' + id + ' must have role="status"');
    assert.match(m[0], /\baria-live="polite"/, '#' + id + ' must have aria-live="polite"');
  }

  // Short status badges also expose aria-atomic="true"
  for (const badgeId of ['pii-filter-status', 'speech-model-status-rt', 'speech-model-status-bt', 'speech-runtime-status', 'sendto-status-badge']) {
    const tagRe = new RegExp('<[a-z]+\\b[^>]*\\bid="' + badgeId + '"[^>]*>', 'i');
    const m = combinedHtml.match(tagRe);
    assert.ok(m, 'Missing status badge #' + badgeId);
    assert.match(m[0], /\baria-atomic="true"/, '#' + badgeId + ' must have aria-atomic="true"');
  }

  // #stat-recording stays role="group" and must NOT carry aria-live
  const recMatch = indexHtml.match(/<div\b[^>]*\bid="stat-recording"[^>]*>/);
  assert.ok(recMatch, 'Missing #stat-recording');
  assert.match(recMatch[0], /\brole="group"/, '#stat-recording must stay role="group"');
  assert.ok(!/\baria-live=/.test(recMatch[0]), '#stat-recording must NOT have aria-live');

  // All 6 modal partials use <h2> titles and settings-modal.html uses <h3> for section headers (zero <h4>)
  for (const modalFile of ['settings-modal.html', 'pii-confirm-modal.html', 'goto-line-modal.html', 'confirm-modal.html', 'print-modal.html', 'about-modal.html']) {
    const src = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', modalFile), 'utf8');
    assert.match(src, /<div class="modal-header">\s*<h2\b/, modalFile + ' modal title must be <h2>');
    assert.ok(!/<div class="modal-header">\s*<h3\b/.test(src), modalFile + ' must not use <h3> for modal title');
  }
  const confirmHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'confirm-modal.html'), 'utf8');
  const confirmCardMatch = confirmHtml.match(/<div\b[^>]*class="modal-card modal-small"[^>]*>/);
  assert.ok(confirmCardMatch, 'confirm-modal.html must contain .modal-card.modal-small');
  assert.match(confirmCardMatch[0], /\brole="alertdialog"/, 'confirm-modal .modal-card must declare role="alertdialog"');
  assert.match(confirmCardMatch[0], /\baria-modal="true"/, 'confirm-modal .modal-card must declare aria-modal="true"');
  assert.match(confirmCardMatch[0], /\baria-labelledby="confirm-modal-title"/, 'confirm-modal .modal-card must declare aria-labelledby="confirm-modal-title"');
  assert.match(confirmCardMatch[0], /\baria-describedby="confirm-modal-message"/, 'confirm-modal .modal-card must declare aria-describedby="confirm-modal-message"');
  assert.ok(!/<h4\b/.test(settingsHtml), 'settings-modal.html must not contain any <h4> headings');
  assert.ok((settingsHtml.match(/<h3\b/g) || []).length >= 17, 'settings-modal.html must promote all 17 section headings to <h3>');

  // #voice-recovery-bar uses English defaults and data-i18n-aria-label / data-i18n
  assert.match(indexHtml, /id="voice-recovery-bar"[^>]*role="region"[^>]*aria-label="Unprocessed recording recovery"[^>]*data-i18n-aria-label="voiceRecoveryRegion"/);
  assert.match(indexHtml, /id="btn-voice-recovery-close"[^>]*title="Close"[^>]*aria-label="Close"[^>]*data-i18n-title="dialogClose"[^>]*data-i18n-aria-label="dialogClose"/);

  // #tab-index-resizer declares static accessible name, i18n binding, and ARIA range values
  const tabResizerMatch = indexHtml.match(/<div\b[^>]*\bid="tab-index-resizer"[^>]*>/);
  assert.ok(tabResizerMatch, 'Missing #tab-index-resizer');
  assert.match(tabResizerMatch[0], /\brole="separator"/, '#tab-index-resizer must have role="separator"');
  assert.match(tabResizerMatch[0], /\baria-orientation="vertical"/, '#tab-index-resizer must have aria-orientation="vertical"');
  assert.match(tabResizerMatch[0], /\btabindex="0"/, '#tab-index-resizer must be focusable');
  assert.match(tabResizerMatch[0], /\baria-label="Resize pinned tab strip"/, '#tab-index-resizer must declare static aria-label');
  assert.match(tabResizerMatch[0], /\bdata-i18n-aria-label="tabResizerLabel"/, '#tab-index-resizer must bind data-i18n-aria-label="tabResizerLabel"');
  assert.match(tabResizerMatch[0], /\baria-valuemin="96"/, '#tab-index-resizer must declare aria-valuemin="96"');
  assert.match(tabResizerMatch[0], /\baria-valuemax="480"/, '#tab-index-resizer must declare aria-valuemax="480"');
  assert.match(tabResizerMatch[0], /\baria-valuenow="200"/, '#tab-index-resizer must declare aria-valuenow="200"');
  console.log('PASS: Static live regions, skip link, heading hierarchy, voice recovery, and tab resizer markup verified.');
}

// 11. translateDomSubtree in app.js translates data-i18n-aria-label across EN/JA switches
{
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
  const start = appSrc.indexOf('  function translateDomSubtree(root, skipTitles) {');
  const end = appSrc.indexOf('\n  let deferredModalI18nPending', start);
  assert.ok(start > 0 && end > start, 'should locate translateDomSubtree in app.js');
  const fnSrc = appSrc.slice(start, end);

  let lang = 'en';
  const ctx = {
    t: (k) => tFor(lang)(k),
  };
  vm.runInNewContext(fnSrc + '\nthis.translateDomSubtree = translateDomSubtree;', ctx);

  function mkI18nEl(attrs) {
    const map = Object.assign({}, attrs);
    return {
      textContent: '',
      title: map.title || '',
      placeholder: map.placeholder || '',
      getAttribute: (k) => (k in map ? map[k] : null),
      setAttribute: (k, v) => { map[k] = String(v); },
      querySelectorAll: () => [],
    };
  }
  const recoveryBar = mkI18nEl({ 'data-i18n-aria-label': 'voiceRecoveryRegion', 'aria-label': 'Unprocessed recording recovery' });
  const closeBtn = mkI18nEl({ 'data-i18n-title': 'dialogClose', 'data-i18n-aria-label': 'dialogClose', title: 'Close', 'aria-label': 'Close' });
  const tabResizer = mkI18nEl({ 'data-i18n-aria-label': 'tabResizerLabel', 'aria-label': 'Resize pinned tab strip' });
  const skipLink = mkI18nEl({ 'data-i18n': 'skipToEditor' });
  const fakeRoot = {
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n]') return [skipLink];
      if (sel === '[data-i18n-title]') return [closeBtn];
      if (sel === '[data-i18n-placeholder]') return [];
      if (sel === '[data-i18n-aria-label]') return [recoveryBar, closeBtn, tabResizer];
      return [];
    }
  };

  lang = 'ja';
  ctx.translateDomSubtree(fakeRoot, false);
  assert.strictEqual(recoveryBar.getAttribute('aria-label'), I18N.ja.voiceRecoveryRegion);
  assert.strictEqual(closeBtn.getAttribute('aria-label'), I18N.ja.dialogClose);
  assert.strictEqual(tabResizer.getAttribute('aria-label'), I18N.ja.tabResizerLabel);
  assert.strictEqual(closeBtn.title, I18N.ja.dialogClose);
  assert.strictEqual(skipLink.textContent, I18N.ja.skipToEditor);

  lang = 'en';
  ctx.translateDomSubtree(fakeRoot, false);
  assert.strictEqual(recoveryBar.getAttribute('aria-label'), I18N.en.voiceRecoveryRegion);
  assert.strictEqual(closeBtn.getAttribute('aria-label'), I18N.en.dialogClose);
  assert.strictEqual(tabResizer.getAttribute('aria-label'), I18N.en.tabResizerLabel);
  assert.strictEqual(closeBtn.title, I18N.en.dialogClose);
  assert.strictEqual(skipLink.textContent, I18N.en.skipToEditor);
  console.log('PASS: translateDomSubtree updates data-i18n-aria-label, title, and text across EN/JA switches.');
}

// 12. Shared floating-bar helper: Alt+M toggle, Escape dismissal, Tab passthrough, IME guard, focus restoration
{
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm' }), true);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'µ' }), true, 'macOS Option+M produces µ but code is KeyM');
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, code: 'Tab', key: 'Tab' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: false, code: 'KeyM', key: 'm' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, code: 'KeyM', key: 'M' }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm', isComposing: true }), false);
  assert.strictEqual(A11y.isFloatingBarModeToggleKey({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: 'KeyM', key: 'm', keyCode: 229 }), false);

  const listeners = [];
  let focusedEl = null;
  const openerBtn = {
    id: 'btn-open-bar',
    isConnected: true,
    getBoundingClientRect: () => ({ width: 24, height: 24 }),
    focus() { focusedEl = openerBtn; }
  };
  const editorFallback = {
    id: 'editor',
    isConnected: true,
    focus() { focusedEl = editorFallback; }
  };
  const insideInput = { id: 'inline-prompt-input' };
  const fakeBar = {
    contains: (node) => node === insideInput,
    addEventListener: (type, fn) => { if (type === 'keydown') listeners.push(fn); },
    removeEventListener: (type, fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    }
  };
  const fakeDoc = { body: {}, activeElement: openerBtn };
  let toggled = 0;
  let closed = 0;
  let open = true;

  const ctrl = A11y.bindFloatingBar(fakeBar, {
    doc: fakeDoc,
    isOpen: () => open,
    onToggleMode: () => { toggled++; },
    onClose: () => { closed++; }
  });

  function fireKey(props) {
    let prevented = false;
    let stopped = false;
    const ev = Object.assign({
      key: '',
      code: '',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; }
    }, props);
    listeners.slice().forEach((fn) => fn(ev));
    return { prevented, stopped };
  }

  // Tab and Shift+Tab pass through untouched
  const tabRes = fireKey({ key: 'Tab', code: 'Tab' });
  assert.strictEqual(tabRes.prevented, false, 'Tab must not be intercepted');
  assert.strictEqual(tabRes.stopped, false);
  assert.strictEqual(toggled, 0);

  const shiftTabRes = fireKey({ key: 'Tab', code: 'Tab', shiftKey: true });
  assert.strictEqual(shiftTabRes.prevented, false, 'Shift+Tab must not be intercepted');
  assert.strictEqual(toggled, 0);

  // Alt+M toggles mode and prevents default (macOS Option character insertion)
  const altMRes = fireKey({ altKey: true, code: 'KeyM', key: 'µ' });
  assert.strictEqual(altMRes.prevented, true);
  assert.strictEqual(altMRes.stopped, true);
  assert.strictEqual(toggled, 1);

  // IME composing suppresses Alt+M and Escape
  const imeAltM = fireKey({ altKey: true, code: 'KeyM', key: 'm', isComposing: true });
  assert.strictEqual(imeAltM.prevented, false);
  assert.strictEqual(toggled, 1);

  const imeEsc = fireKey({ key: 'Escape', code: 'Escape', keyCode: 229 });
  assert.strictEqual(imeEsc.prevented, false);
  assert.strictEqual(closed, 0);

  // Escape dismisses bar
  const escRes = fireKey({ key: 'Escape', code: 'Escape' });
  assert.strictEqual(escRes.prevented, true);
  assert.strictEqual(escRes.stopped, true);
  assert.strictEqual(closed, 1);

  // Opener focus restoration prefers remembered opener outside bar, falls back when hidden/disconnected
  ctrl.rememberOpener(openerBtn);
  ctrl.rememberOpener(insideInput); // inside bar is ignored
  assert.strictEqual(ctrl.restoreFocus(editorFallback), openerBtn);
  assert.strictEqual(focusedEl, openerBtn);

  openerBtn.isConnected = false;
  ctrl.rememberOpener(openerBtn);
  assert.strictEqual(ctrl.restoreFocus(editorFallback), editorFallback);
  assert.strictEqual(focusedEl, editorFallback);

  ctrl.destroy();
  assert.strictEqual(listeners.length, 0);
  console.log('PASS: A11y.bindFloatingBar handles Alt+M, Escape, IME guards, Tab passthrough, and focus restoration.');
}

// 13. Native button markup for floating-bar badges, native Tab order for scraps filter, and updated EN/JA hints
{
  const indexHtml = readAllFrontendHtml();
  const scrapsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'scraps-search-modal.html'), 'utf8');

  assert.match(indexHtml, /<button\b[^>]*type="button"[^>]*id="inline-prompt-badge"[^>]*aria-pressed="false"/, '#inline-prompt-badge must be a native button with aria-pressed');
  assert.match(indexHtml, /<button\b[^>]*type="button"[^>]*id="cli-filter-badge"[^>]*aria-pressed="false"/, '#cli-filter-badge must be a native button with aria-pressed');
  assert.ok(!/<button\b[^>]*id="btn-scraps-filter"[^>]*tabindex="-1"/.test(scrapsHtml), '#btn-scraps-filter must not have tabindex="-1"');

  for (const lang of ['en', 'ja']) {
    const tr = tFor(lang);
    assert.ok(tr('commandBarBadgeHint').includes('Alt+M'), `${lang}.commandBarBadgeHint should mention Alt+M`);
    assert.ok(tr('inlinePromptBadgeHint').includes('Alt+M'), `${lang}.inlinePromptBadgeHint should mention Alt+M`);
    assert.ok(tr('askKeysHint').includes('Alt+M'), `${lang}.askKeysHint should mention Alt+M`);
    assert.ok(tr('rewriteKeysHint').includes('Alt+M'), `${lang}.rewriteKeysHint should mention Alt+M`);
    assert.ok(tr('scrapsSearchHint').includes('Shift+Enter') && !tr('scrapsSearchHint').includes('Tab:'), `${lang}.scrapsSearchHint should mention Shift+Enter instead of Tab`);
    assert.ok(tr('scrapsSearchHintMeaning').includes('Shift+Enter') && !tr('scrapsSearchHintMeaning').includes('Tab:'), `${lang}.scrapsSearchHintMeaning should mention Shift+Enter instead of Tab`);
  }
  console.log('PASS: Floating-bar badges use native buttons, scraps filter has native Tab order, and EN/JA hints reflect Alt+M / Shift+Enter.');
}

// 14. initTabResizer in app.js always syncs ARIA range values at startup
{
  const TabStrip = require('./tab_strip.js');
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
  const start = appSrc.indexOf("  const TAB_WIDTH_KEY = 'syki-tabs-pinned-w';");
  const end = appSrc.indexOf('\n  // --- Full screen:', start);
  assert.ok(start > 0 && end > start, 'should locate TAB_WIDTH_KEY / initTabResizer in app.js');
  const fnSrc = appSrc.slice(start, end);

  function runInitTabResizer(storageImpl) {
    const attrs = {};
    const cssProps = {};
    const handle = {
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      addEventListener: () => {},
      classList: createMockClassList(),
    };
    const strip = { getBoundingClientRect: () => ({ left: 0 }) };
    const ctx = {
      window: { TabStrip },
      document: {
        documentElement: {
          style: { setProperty: (k, v) => { cssProps[k] = v; } }
        },
        body: { classList: createMockClassList() },
        getElementById: (id) => (id === 'tab-index-resizer' ? handle : null),
      },
      tabIndexLeft: strip,
      isTabsPinned: true,
      setPinTabs: () => {},
      localStorage: storageImpl,
    };
    vm.runInNewContext(fnSrc + '\ninitTabResizer();', ctx);
    return { attrs, cssProps };
  }

  // No saved width in localStorage -> syncs default ARIA range values without writing --tab-pinned-w
  const noSaved = runInitTabResizer({ getItem: () => null, setItem: () => {} });
  assert.strictEqual(noSaved.attrs['aria-valuenow'], String(TabStrip.PINNED_DEFAULT));
  assert.strictEqual(noSaved.attrs['aria-valuemin'], String(TabStrip.PINNED_MIN));
  assert.strictEqual(noSaved.attrs['aria-valuemax'], String(TabStrip.PINNED_MAX));
  assert.strictEqual('--tab-pinned-w' in noSaved.cssProps, false, 'default width must not write --tab-pinned-w at startup');

  // Saved width equals PINNED_DEFAULT (200) -> syncs ARIA range values without writing --tab-pinned-w
  const defaultSaved = runInitTabResizer({ getItem: () => '200', setItem: () => {} });
  assert.strictEqual(defaultSaved.attrs['aria-valuenow'], '200');
  assert.strictEqual(defaultSaved.attrs['aria-valuemin'], String(TabStrip.PINNED_MIN));
  assert.strictEqual(defaultSaved.attrs['aria-valuemax'], String(TabStrip.PINNED_MAX));
  assert.strictEqual('--tab-pinned-w' in defaultSaved.cssProps, false, 'saved default width must not write --tab-pinned-w at startup');

  // Custom saved width (320) -> writes both --tab-pinned-w and ARIA range values
  const customSaved = runInitTabResizer({ getItem: () => '320', setItem: () => {} });
  assert.strictEqual(customSaved.attrs['aria-valuenow'], '320');
  assert.strictEqual(customSaved.attrs['aria-valuemin'], String(TabStrip.PINNED_MIN));
  assert.strictEqual(customSaved.attrs['aria-valuemax'], String(TabStrip.PINNED_MAX));
  assert.strictEqual(customSaved.cssProps['--tab-pinned-w'], '320px');

  // Out-of-range saved width (999) -> clamps via TabStrip.pinnedWidth before syncing ARIA and CSS
  const clampedSaved = runInitTabResizer({ getItem: () => '999', setItem: () => {} });
  assert.strictEqual(clampedSaved.attrs['aria-valuenow'], String(TabStrip.PINNED_MAX));
  assert.strictEqual(clampedSaved.cssProps['--tab-pinned-w'], TabStrip.PINNED_MAX + 'px');

  // Unavailable localStorage -> falls back to default and still syncs ARIA range values
  const brokenStorage = runInitTabResizer({
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('SecurityError'); }
  });
  assert.strictEqual(brokenStorage.attrs['aria-valuenow'], String(TabStrip.PINNED_DEFAULT));
  assert.strictEqual(brokenStorage.attrs['aria-valuemin'], String(TabStrip.PINNED_MIN));
  assert.strictEqual(brokenStorage.attrs['aria-valuemax'], String(TabStrip.PINNED_MAX));
  assert.strictEqual('--tab-pinned-w' in brokenStorage.cssProps, false);

  // Viewport clamping on startup and window resize preserves localStorage value
  {
    const attrs = {};
    const cssProps = {};
    const store = { 'syki-tabs-pinned-w': '480' };
    let setCalls = 0;
    const resizeListeners = [];
    const handle = {
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      addEventListener: () => {},
      classList: createMockClassList(),
    };
    const win = {
      TabStrip,
      innerWidth: 600,
      addEventListener: (ev, fn) => { if (ev === 'resize') resizeListeners.push(fn); },
    };
    const ctx = {
      window: win,
      document: {
        documentElement: { style: { setProperty: (k, v) => { cssProps[k] = v; } } },
        body: { classList: createMockClassList() },
        getElementById: (id) => (id === 'tab-index-resizer' ? handle : null),
      },
      tabIndexLeft: { getBoundingClientRect: () => ({ left: 0 }) },
      isTabsPinned: true,
      setPinTabs: () => {},
      localStorage: {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { setCalls++; store[k] = String(v); },
      },
    };
    vm.runInNewContext(fnSrc + '\ninitTabResizer();', ctx);
    assert.strictEqual(cssProps['--tab-pinned-w'], '480px', 'persisted --tab-pinned-w stays 480px so CSS can restore on widen');
    assert.strictEqual(attrs['aria-valuemax'], '280', 'aria-valuemax clamps to 280 at 600px viewport');
    assert.strictEqual(attrs['aria-valuenow'], '280', 'aria-valuenow clamps to 280 at 600px viewport');
    assert.strictEqual(store['syki-tabs-pinned-w'], '480', 'localStorage retains 480');
    assert.strictEqual(setCalls, 0, 'startup must not overwrite localStorage');
    assert.strictEqual(resizeListeners.length, 1, 'initTabResizer must register a resize listener');

    win.innerWidth = 1280;
    resizeListeners[0]();
    assert.strictEqual(attrs['aria-valuemax'], '480', 'aria-valuemax restores to 480 at 1280px viewport');
    assert.strictEqual(attrs['aria-valuenow'], '480', 'aria-valuenow restores to 480 at 1280px viewport');
    assert.strictEqual(store['syki-tabs-pinned-w'], '480', 'resize must not overwrite localStorage');
    assert.strictEqual(setCalls, 0, 'resize must not call localStorage.setItem');
  }

  console.log('PASS: initTabResizer syncs ARIA range values for default, custom, clamped, and unavailable storage.');
}

console.log('a11y_test: all assertions passed');
// 14. Semantic list tab strips (#tabs-list, #tabs-list-right) and sibling scraps search containers
{
  const indexHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  const scrapsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'scraps-search-modal.html'), 'utf8');

  assert.match(indexHtml, /<div\b[^>]*id="tabs-list"[^>]*role="list"/, '#tabs-list must use role="list"');
  assert.match(indexHtml, /<div\b[^>]*id="tabs-list-right"[^>]*role="list"/, '#tabs-list-right must use role="list"');
  assert.ok(!/<div\b[^>]*id="tabs-list(?:-right)?"[^>]*role="tablist"/.test(indexHtml), 'workspace tab strips must not use role="tablist"');
  assert.ok(!/<div\b[^>]*id="tabs-list(?:-right)?"[^>]*aria-orientation=/.test(indexHtml), 'workspace tab strips must not carry aria-orientation');
  assert.match(scrapsHtml, /<div\b[^>]*id="scraps-search-notes"[^>]*role="status"/, '#scraps-search-notes must exist outside #scraps-search-results with role="status"');
  assert.match(scrapsHtml, /<div\b[^>]*id="scraps-search-more-wrap"/, '#scraps-search-more-wrap must exist outside #scraps-search-results');

  // Verify A11y.init() + markTabs() applies role="list", role="listitem", aria-current="page", and removes role="tab" / aria-selected
  function mkNode(id, tag, classes, initAttrs) {
    return createMockNode(tag || 'DIV', null, { id: id || '', classes: classes || [], attrs: initAttrs || {} });
  }

  const tabsList = mkNode('tabs-list', 'DIV', [], { role: 'tablist', 'aria-orientation': 'vertical' });
  const tabItem1 = mkNode('', 'DIV', ['tab-item', 'active'], { role: 'none' });
  const select1 = mkNode('', 'BUTTON', ['tab-select'], { role: 'tab', 'aria-selected': 'true' });
  const title1 = mkNode('', 'SPAN', ['tab-title']); title1.textContent = 'Note A';
  select1.appendChild(title1);
  const close1 = mkNode('', 'BUTTON', ['tab-close']); close1.textContent = '×';
  tabItem1.appendChild(select1);
  tabItem1.appendChild(close1);

  const tabItem2 = mkNode('', 'DIV', ['tab-item'], { role: 'none' });
  const select2 = mkNode('', 'BUTTON', ['tab-select'], { role: 'tab', 'aria-selected': 'false', 'aria-current': 'page' });
  const title2 = mkNode('', 'SPAN', ['tab-title']); title2.textContent = 'Note B';
  select2.appendChild(title2);
  const close2 = mkNode('', 'BUTTON', ['tab-close']); close2.textContent = '×';
  tabItem2.appendChild(select2);
  tabItem2.appendChild(close2);

  tabsList.appendChild(tabItem1);
  tabsList.appendChild(tabItem2);

  const htmlEl = mkNode('', 'HTML'); htmlEl.lang = 'en';
  const bodyEl = mkNode('', 'BODY');
  const fakeDoc = {
    documentElement: htmlEl,
    body: bodyEl,
    activeElement: bodyEl,
    getElementById: (id) => (id === 'tabs-list' ? tabsList : null),
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  A11y.init(fakeDoc);
  assert.strictEqual(tabsList.getAttribute('role'), 'list');
  assert.strictEqual(tabsList.getAttribute('aria-orientation'), null);
  assert.strictEqual(tabsList.getAttribute('aria-label'), 'Tabs');
  assert.strictEqual(tabItem1.getAttribute('role'), 'listitem');
  assert.strictEqual(select1.getAttribute('role'), null);
  assert.strictEqual(select1.getAttribute('aria-selected'), null);
  assert.strictEqual(select1.getAttribute('aria-current'), 'page');
  assert.strictEqual(close1.getAttribute('aria-label'), 'Close Note A');
  assert.strictEqual(tabItem2.getAttribute('role'), 'listitem');
  assert.strictEqual(select2.getAttribute('role'), null);
  assert.strictEqual(select2.getAttribute('aria-selected'), null);
  assert.strictEqual(select2.getAttribute('aria-current'), null);
  assert.strictEqual(close2.getAttribute('aria-label'), 'Close Note B');
  console.log('PASS: Semantic list tab strips and sibling scraps search containers verified.');
}

// 15. Status overflow popover role alignment, bindPopover dialog normalization, and toggle/group labels
{
  const indexHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  assert.match(
    indexHtml,
    /<button\b[^>]*id="stat-overflow-btn"[^>]*aria-haspopup="dialog"[^>]*aria-controls="status-overflow-menu"/,
    '#stat-overflow-btn must declare aria-haspopup="dialog" and aria-controls="status-overflow-menu"'
  );
  assert.ok(
    !/<button\b[^>]*id="stat-overflow-btn"[^>]*aria-haspopup="menu"/.test(indexHtml),
    '#stat-overflow-btn must not declare aria-haspopup="menu"'
  );
  assert.match(
    indexHtml,
    /<div\b[^>]*id="status-overflow-menu"[^>]*role="dialog"/,
    '#status-overflow-menu must declare role="dialog"'
  );

  // bindPopover normalizes stale aria-haspopup="menu" on dialog popover triggers
  {
    const createPopEl = (tag, id, initAttrs, initClasses) => createMockNode(tag, null, {
      id: id || '',
      attrs: initAttrs || {},
      classes: initClasses || [],
    });
    const stubDoc = {
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };
    const stubWin = {
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const staleTrigger = createPopEl('BUTTON', 'stat-overflow-btn', { 'aria-haspopup': 'menu' });
    const dialogPop = createPopEl('DIV', 'status-overflow-menu', { role: 'dialog' }, ['hidden']);
    A11y.bindPopover({ trigger: staleTrigger, popover: dialogPop, doc: stubDoc, win: stubWin });
    assert.strictEqual(dialogPop.getAttribute('role'), 'dialog');
    assert.strictEqual(staleTrigger.getAttribute('aria-haspopup'), 'dialog', 'bindPopover must normalize stale aria-haspopup="menu" to "dialog" for dialog popovers');

    const defaultRoleTrigger = createPopEl('BUTTON', 'stat-default-pop-btn', { 'aria-haspopup': 'menu' });
    const defaultRolePop = createPopEl('DIV', 'default-pop', {}, ['hidden']);
    A11y.bindPopover({ trigger: defaultRoleTrigger, popover: defaultRolePop, doc: stubDoc, win: stubWin });
    assert.strictEqual(defaultRolePop.getAttribute('role'), 'dialog');
    assert.strictEqual(defaultRoleTrigger.getAttribute('aria-haspopup'), 'dialog', 'bindPopover must normalize trigger aria-haspopup when popover defaults to role="dialog"');
  }

  // renderStatusOverflowMenu sets aria-labelledby on toggle buttons, role="group" on Zoom/Encoding, and descriptive aria-label on zoom reset
  {
    const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
    const start = appSrc.indexOf('  function renderStatusOverflowMenu() {');
    const end = appSrc.indexOf('\n  let statusOverflowController = null;', start);
    assert.ok(start > 0 && end > start, 'should locate renderStatusOverflowMenu in app.js');
    const fnSrc = appSrc.slice(start, end);

    function createDomNode(tag, id, classes, initAttrs) {
      return createMockNode(tag || 'DIV', null, {
        id: id || '',
        classes: classes || [],
        attrs: initAttrs || {},
      });
    }

    const statusOverflowMenu = createDomNode('DIV', 'status-overflow-menu', ['hidden'], { role: 'dialog' });
    const statHighContrast = createDomNode('BUTTON', 'stat-high-contrast', [], { 'aria-pressed': 'true' });
    const statZoom = createDomNode('BUTTON', 'stat-zoom', [], {});
    statZoom.textContent = '100%';
    const statIme = createDomNode('BUTTON', 'stat-ime', [], { 'aria-pressed': 'true' });
    statIme.style.display = '';
    const statAutosave = createDomNode('BUTTON', '', [], { 'aria-pressed': 'true' });
    const statEncoding = createDomNode('BUTTON', 'stat-encoding', [], {});
    statEncoding.textContent = 'UTF-8';

    const i18nSrc = ['i18n.js', 'i18n_en.js', 'i18n_ja.js'].map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
    const I18N = vm.runInNewContext(`${i18nSrc}\n;I18N;`, {});
    const t = (key, vars) => {
      let s = (I18N.en && I18N.en[key]) || key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
      }
      return s;
    };

    const ctx = {
      document: { createElement: (tag) => createDomNode(tag) },
      t,
      tabs: [],
      statusOverflowMenu,
      statHighContrast,
      statZoom,
      statIme,
      statAutosave,
      statEncoding,
      config: { text: { provider: 'openai' } },
      isCloudEndpoint: () => true,
      toggleHighContrast: () => {
        const next = statHighContrast.getAttribute('aria-pressed') === 'true' ? 'false' : 'true';
        statHighContrast.setAttribute('aria-pressed', next);
      },
      zoomOut: () => { statZoom.textContent = '90%'; },
      zoomReset: () => { statZoom.textContent = '100%'; },
      zoomIn: () => { statZoom.textContent = '110%'; },
      toggleIME: () => {
        const next = statIme.getAttribute('aria-pressed') === 'true' ? 'false' : 'true';
        statIme.setAttribute('aria-pressed', next);
      },
      toggleAutoSave: () => {
        const next = statAutosave.getAttribute('aria-pressed') === 'true' ? 'false' : 'true';
        statAutosave.setAttribute('aria-pressed', next);
      },
      setEncoding: (enc) => { statEncoding.textContent = enc; }
    };

    vm.runInNewContext(fnSrc + '\nrenderStatusOverflowMenu();', ctx);

    const rows = statusOverflowMenu.children;
    assert.strictEqual(rows.length, 5, 'expected High Contrast, Zoom, IME, Autosave, and Encoding rows (no duplicate PII row)');

    const byLabel = new Map();
    for (const row of rows) {
      const label = row.children[0];
      byLabel.set(label.textContent, { row, label, control: row.children[1] });
    }

    const resolveAccessibleName = (el, root) => {
      const ids = String(el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
      const findById = (node, targetId) => {
        if (node.id === targetId) return node;
        for (const c of node.children) {
          const found = findById(c, targetId);
          if (found) return found;
        }
        return null;
      };
      return ids.map((id) => {
        const ref = findById(root, id);
        assert.ok(ref, `aria-labelledby target #${id} must exist in statusOverflowMenu`);
        return ref.textContent;
      }).join(' ');
    };

    // Toggle rows: High Contrast, IME (with sourceBtn.id) and Autosave (fallback slug when id is empty)
    const expectedToggles = [
      ['High Contrast', 'stat-high-contrast', 'true', 'ON'],
      ['IME', 'stat-ime', 'true', 'ON'],
      ['Autosave', 'autosave', 'true', 'ON']
    ];
    for (const [text, labelKey, expectedPressed, expectedBtnText] of expectedToggles) {
      const entry = byLabel.get(text);
      const expectedLabelId = `status-overflow-label-${labelKey}`;
      const expectedBtnId = `status-overflow-action-${labelKey}`;
      assert.ok(entry, `expected toggle row for ${text}`);
      assert.strictEqual(entry.label.id, expectedLabelId, `${text} label must have deterministic id`);
      assert.strictEqual(entry.control.id, expectedBtnId, `${text} button must have deterministic id`);
      assert.strictEqual(
        entry.control.getAttribute('aria-labelledby'),
        `${expectedLabelId} ${expectedBtnId}`,
        `${text} button must reference both its label and itself via aria-labelledby`
      );
      assert.strictEqual(entry.control.getAttribute('aria-pressed'), expectedPressed);
      assert.strictEqual(entry.control.textContent, expectedBtnText);
      const computedName = resolveAccessibleName(entry.control, statusOverflowMenu);
      assert.ok(computedName.includes(entry.label.textContent), `${text} accessible name must include row label`);
      assert.ok(computedName.includes(entry.control.textContent), `${text} accessible name must include visible button text`);
    }

    // Toggling ON -> OFF updates visible text and keeps accessible name in sync
    const hcEntry = byLabel.get('High Contrast');
    hcEntry.control.onclick({ stopPropagation: () => {} });
    assert.strictEqual(hcEntry.control.getAttribute('aria-pressed'), 'false');
    assert.strictEqual(hcEntry.control.textContent, 'OFF');
    const toggledHcName = resolveAccessibleName(hcEntry.control, statusOverflowMenu);
    assert.ok(toggledHcName.includes(hcEntry.label.textContent), 'toggled High Contrast accessible name must include row label');
    assert.ok(toggledHcName.includes('OFF'), 'toggled High Contrast accessible name must include updated OFF button text');
    // Restore High Contrast state
    hcEntry.control.onclick({ stopPropagation: () => {} });
    assert.strictEqual(hcEntry.control.textContent, 'ON');

    // Autosave failure state (EN and JA): computed accessible name includes both label and failure text
    ctx.tabs = [{ saveFailed: true, isDirty: true }];
    ctx.renderStatusOverflowMenu();
    const failedEnRow = statusOverflowMenu.children.find((r) => r.children[0].textContent === I18N.en.statOverflowAutosave);
    assert.ok(failedEnRow, 'expected Autosave row in failed EN state');
    const failedEnLabel = failedEnRow.children[0];
    const failedEnBtn = failedEnRow.children[1];
    assert.strictEqual(failedEnBtn.id, 'status-overflow-action-autosave');
    assert.strictEqual(failedEnBtn.getAttribute('aria-labelledby'), 'status-overflow-label-autosave status-overflow-action-autosave');
    assert.strictEqual(failedEnBtn.textContent, I18N.en.statAutosaveFailed);
    const failedEnName = resolveAccessibleName(failedEnBtn, statusOverflowMenu);
    assert.ok(failedEnName.includes(failedEnLabel.textContent), 'EN failed Autosave accessible name must include label');
    assert.ok(failedEnName.includes(I18N.en.statAutosaveFailed), 'EN failed Autosave accessible name must include Autosave: FAILED');

    ctx.t = (key, vars) => {
      let s = (I18N.ja && I18N.ja[key]) || key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, String(v));
      }
      return s;
    };
    ctx.renderStatusOverflowMenu();
    const failedJaRow = statusOverflowMenu.children.find((r) => r.children[0].textContent === I18N.ja.statOverflowAutosave);
    assert.ok(failedJaRow, 'expected Autosave row in failed JA state');
    const failedJaLabel = failedJaRow.children[0];
    const failedJaBtn = failedJaRow.children[1];
    assert.strictEqual(failedJaBtn.id, 'status-overflow-action-autosave');
    assert.strictEqual(failedJaBtn.getAttribute('aria-labelledby'), 'status-overflow-label-autosave status-overflow-action-autosave');
    assert.strictEqual(failedJaBtn.textContent, I18N.ja.statAutosaveFailed);
    const failedJaName = resolveAccessibleName(failedJaBtn, statusOverflowMenu);
    assert.ok(failedJaName.includes(failedJaLabel.textContent), 'JA failed Autosave accessible name must include label');
    assert.ok(failedJaName.includes(I18N.ja.statAutosaveFailed), 'JA failed Autosave accessible name must include 自動保存: 失敗');

    // Restore EN locale and non-failed tabs for subsequent assertions
    ctx.t = t;
    ctx.tabs = [];
    ctx.renderStatusOverflowMenu();

    // Zoom group and reset button aria-label updates
    const zoomEntry = byLabel.get('Zoom');
    assert.ok(zoomEntry, 'expected Zoom row');
    assert.strictEqual(zoomEntry.label.id, 'status-overflow-label-zoom');
    assert.strictEqual(zoomEntry.control.getAttribute('role'), 'group');
    assert.strictEqual(zoomEntry.control.getAttribute('aria-labelledby'), 'status-overflow-label-zoom');
    const [btnOut, btnReset, btnIn] = zoomEntry.control.children;
    assert.strictEqual(btnOut.getAttribute('aria-label'), 'Zoom out');
    assert.strictEqual(btnIn.getAttribute('aria-label'), 'Zoom in');
    assert.strictEqual(btnReset.textContent, '100%');
    assert.strictEqual(btnReset.getAttribute('aria-label'), '100%, Reset zoom to 100%');

    btnIn.onclick({ stopPropagation: () => {} });
    assert.strictEqual(btnReset.textContent, '110%');
    assert.strictEqual(btnReset.getAttribute('aria-label'), '110%, Reset zoom to 100%');

    btnReset.onclick({ stopPropagation: () => {} });
    assert.strictEqual(btnReset.textContent, '100%');
    assert.strictEqual(btnReset.getAttribute('aria-label'), '100%, Reset zoom to 100%');

    // Encoding group
    const encEntry = byLabel.get('Encoding');
    assert.ok(encEntry, 'expected Encoding row');
    assert.strictEqual(encEntry.label.id, 'status-overflow-label-encoding');
    assert.strictEqual(encEntry.control.getAttribute('role'), 'group');
    assert.strictEqual(encEntry.control.getAttribute('aria-labelledby'), 'status-overflow-label-encoding');
    const encButtons = encEntry.control.children;
    const expectedEncodings = ['UTF-8', 'Shift_JIS', 'EUC-JP', 'UTF-16LE', 'UTF-16BE'];
    assert.deepStrictEqual(
      encButtons.map((b) => b.textContent),
      expectedEncodings,
      'overflow Encoding group must render all five supported encodings'
    );
    assert.deepStrictEqual(
      encButtons.map((b) => b.getAttribute('aria-pressed')),
      ['true', 'false', 'false', 'false', 'false'],
      'only active encoding button must have aria-pressed="true" initially'
    );
    // Clicking EUC-JP and UTF-16BE updates statEncoding and syncs aria-pressed across all five buttons
    encButtons[2].onclick({ stopPropagation: () => {} });
    assert.strictEqual(statEncoding.textContent, 'EUC-JP');
    assert.deepStrictEqual(
      encButtons.map((b) => b.getAttribute('aria-pressed')),
      ['false', 'false', 'true', 'false', 'false'],
      'aria-pressed must sync across all five buttons when EUC-JP is selected'
    );
    encButtons[4].onclick({ stopPropagation: () => {} });
    assert.strictEqual(statEncoding.textContent, 'UTF-16BE');
    assert.deepStrictEqual(
      encButtons.map((b) => b.getAttribute('aria-pressed')),
      ['false', 'false', 'false', 'false', 'true'],
      'aria-pressed must sync across all five buttons when UTF-16BE is selected'
    );
    encButtons[0].onclick({ stopPropagation: () => {} });
    assert.strictEqual(statEncoding.textContent, 'UTF-8');
    assert.deepStrictEqual(
      encButtons.map((b) => b.getAttribute('aria-pressed')),
      ['true', 'false', 'false', 'false', 'false'],
      'aria-pressed must sync back to UTF-8'
    );
  }

  // positionStatusOverflow clamps #status-overflow-menu within [8, innerWidth - 8] on narrow wrapped viewports,
  // right-aligns when room permits, closes above NARROW_CHROME_BREAKPOINT, and handles fallback click + resize
  {
    const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
    const start = appSrc.indexOf('  let statusOverflowController = null;');
    const end = appSrc.indexOf('\n  // External Agent / Slot config management', start);
    assert.ok(start > 0 && end > start, 'should locate statusOverflowController block in app.js');
    const blockSrc = appSrc.slice(start, end);

    function createOverflowHarness({ withA11y = true, initialWidth = 520, initialHeight = 600, liveBottom = 52 } = {}) {
      const listeners = new Map();
      const docListeners = new Map();
      const addListener = (map, type, fn) => {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      };
      const removeListener = (map, type, fn) => {
        if (map.has(type)) map.get(type).delete(fn);
      };
      const fire = (map, type, ev) => {
        for (const fn of Array.from(map.get(type) || [])) fn(ev || {});
      };

      const makeMockEl = (id, initClasses = []) => {
        const attrs = new Map();
        const elListeners = new Map();
        const el = {
          id,
          style: {},
          offsetWidth: 0,
          onclick: null,
          _rect: { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
          classList: createMockClassList(initClasses),
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          setAttribute: (k, v) => attrs.set(k, String(v)),
          hasAttribute: (k) => attrs.has(k),
          addEventListener: (t, fn) => addListener(elListeners, t, fn),
          removeEventListener: (t, fn) => removeListener(elListeners, t, fn),
          querySelectorAll: () => [],
          contains: (n) => n === el,
          focus: () => { doc.activeElement = el; },
          getBoundingClientRect: () => (el.classList.contains('hidden')
            ? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
            : el._rect),
          triggerClick: () => {
            const ev = { stopPropagation() {}, preventDefault() {}, target: el };
            if (typeof el.onclick === 'function') el.onclick(ev);
            fire(elListeners, 'click', ev);
          }
        };
        return el;
      };

      const statOverflowBtn = makeMockEl('stat-overflow-btn', []);
      statOverflowBtn._rect = { left: 8, right: 56, top: initialHeight - 28, bottom: initialHeight - 4, width: 48, height: 24 };
      const statusOverflowMenu = makeMockEl('status-overflow-menu', ['hidden']);
      statusOverflowMenu._rect = { left: 0, right: 260, top: 0, bottom: 160, width: 260, height: 160 };

      const doc = {
        activeElement: null,
        body: { contains: () => true },
        documentElement: { clientWidth: initialWidth },
        addEventListener: (t, fn) => addListener(docListeners, t, fn),
        removeEventListener: (t, fn) => removeListener(docListeners, t, fn)
      };
      statOverflowBtn.ownerDocument = doc;
      statusOverflowMenu.ownerDocument = doc;

      let syncToastCalls = 0;
      let notifyOpenCalls = 0;
      let notifyCloseCalls = 0;
      let renderCalls = 0;
      let registeredEntry = null;

      const win = {
        innerWidth: initialWidth,
        innerHeight: initialHeight,
        addEventListener: (t, fn) => addListener(listeners, t, fn),
        removeEventListener: (t, fn) => removeListener(listeners, t, fn),
        ChromeOverlay: {
          bottomLayout: {
            register: (id, entry) => { registeredEntry = { id, entry }; },
            getBottomInset: () => liveBottom,
            notifyOpen: () => { notifyOpenCalls += 1; },
            notifyClose: () => { notifyCloseCalls += 1; }
          }
        }
      };
      if (withA11y) {
        win.A11y = {
          bindPopover: (opts) => A11y.bindPopover(Object.assign({}, opts, { win }))
        };
      }

      const ctx = {
        window: win,
        document: doc,
        NARROW_CHROME_BREAKPOINT: 900,
        statOverflowBtn,
        statusOverflowMenu,
        renderStatusOverflowMenu: () => { renderCalls += 1; },
        syncFloatingToastOffset: () => { syncToastCalls += 1; },
        getBottomLayout: () => win.ChromeOverlay.bottomLayout
      };
      vm.runInNewContext(`${blockSrc}\n;this.__controller = statusOverflowController;`, ctx);
      return {
        win,
        doc,
        statOverflowBtn,
        statusOverflowMenu,
        controller: ctx.__controller,
        registeredEntry,
        fireResize: () => fire(listeners, 'resize'),
        resizeListenerCount: () => (listeners.get('resize') ? listeners.get('resize').size : 0),
        getStats: () => ({ syncToastCalls, notifyOpenCalls, notifyCloseCalls, renderCalls })
      };
    }

    // 1. Narrow viewports (520px, 400px, 320px) with left-aligned trigger clamp to left: 8px, right: auto
    for (const vw of [520, 400, 320]) {
      const h = createOverflowHarness({ withA11y: true, initialWidth: vw, initialHeight: 600, liveBottom: 52 });
      h.statOverflowBtn._rect = { left: 8, right: 56, top: 572, bottom: 596, width: 48, height: 24 };
      h.statusOverflowMenu._rect = { left: 0, right: 260, top: 0, bottom: 160, width: 260, height: 160 };
      h.statOverflowBtn.triggerClick();
      assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), false, `menu should open at ${vw}px`);
      assert.strictEqual(h.statusOverflowMenu.style.left, '8px', `menu must clamp to left: 8px at ${vw}px`);
      assert.strictEqual(h.statusOverflowMenu.style.right, 'auto', `menu must clear right when clamped at ${vw}px`);
      assert.strictEqual(h.statusOverflowMenu.style.bottom, '58px', `menu bottom must stay above liveBottom + 6 at ${vw}px`);
      assert.ok(h.getStats().syncToastCalls >= 1, `syncFloatingToastOffset must be called at ${vw}px`);
      h.controller.close({ focus: false });
    }

    // 2. Wider narrow-chrome viewport (700px) right-aligns to trigger, and resizing across 520px / >900px updates & closes
    {
      const h = createOverflowHarness({ withA11y: true, initialWidth: 700, initialHeight: 600, liveBottom: 24 });
      h.statOverflowBtn._rect = { left: 644, right: 692, top: 572, bottom: 596, width: 48, height: 24 };
      h.statusOverflowMenu._rect = { left: 0, right: 260, top: 0, bottom: 160, width: 260, height: 160 };
      h.statOverflowBtn.triggerClick();
      assert.strictEqual(h.statusOverflowMenu.style.left, 'auto', 'right-aligned menu should set left: auto');
      assert.strictEqual(h.statusOverflowMenu.style.right, '8px', 'right-aligned menu should anchor to trigger right');
      assert.strictEqual(h.statusOverflowMenu.style.bottom, '34px', 'bottom should use Math.max(liveBottom + 6, innerHeight - r.top + 6)');

      // Resize down across 520px wrap breakpoint
      h.win.innerWidth = 400;
      h.statOverflowBtn._rect = { left: 8, right: 56, top: 572, bottom: 596, width: 48, height: 24 };
      h.fireResize();
      assert.strictEqual(h.statusOverflowMenu.style.left, '8px', 'resizing below 520px must clamp to left: 8px');
      assert.strictEqual(h.statusOverflowMenu.style.right, 'auto', 'resizing below 520px must clear inline right');

      // Resize back above 520px (still <= 900px)
      h.win.innerWidth = 640;
      h.statOverflowBtn._rect = { left: 584, right: 632, top: 572, bottom: 596, width: 48, height: 24 };
      h.fireResize();
      assert.strictEqual(h.statusOverflowMenu.style.left, 'auto', 'resizing above 520px must clear inline left');
      assert.strictEqual(h.statusOverflowMenu.style.right, '8px', 'resizing above 520px must restore right-alignment');

      // Resize above NARROW_CHROME_BREAKPOINT (900px) closes popover
      h.win.innerWidth = 960;
      h.fireResize();
      assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), true, 'resizing above 900px must close menu');
      assert.strictEqual(h.statOverflowBtn.getAttribute('aria-expanded'), 'false');
    }

    // 3. Unmeasured width fallback (0 width -> 240px safe default) and offsetWidth fallback still clamp properly
    {
      const h = createOverflowHarness({ withA11y: true, initialWidth: 400, initialHeight: 600, liveBottom: 48 });
      h.statOverflowBtn._rect = { left: 8, right: 120, top: 572, bottom: 596, width: 112, height: 24 };
      h.statusOverflowMenu._rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      h.statusOverflowMenu.offsetWidth = 0;
      h.statOverflowBtn.triggerClick();
      assert.strictEqual(h.statusOverflowMenu.style.left, '8px', 'unmeasured menu must fall back to 240px and clamp left');
      assert.strictEqual(h.statusOverflowMenu.style.right, 'auto');
      h.controller.close({ focus: false });

      // offsetWidth fallback when rect width is 0
      h.statOverflowBtn._rect = { left: 200, right: 260, top: 572, bottom: 596, width: 60, height: 24 };
      h.statusOverflowMenu.offsetWidth = 280;
      h.statOverflowBtn.triggerClick();
      assert.strictEqual(h.statusOverflowMenu.style.left, '8px', 'offsetWidth=280 with r.right=260 must clamp left');
      assert.strictEqual(h.statusOverflowMenu.style.right, 'auto');
      h.controller.close({ focus: false });
    }

    // 4. Fallback click path (no A11y.bindPopover) removes hidden before measuring, repositions on resize, and cleans up
    {
      const h = createOverflowHarness({ withA11y: false, initialWidth: 400, initialHeight: 600, liveBottom: 48 });
      let measuredWhileHidden = null;
      const origRect = h.statusOverflowMenu.getBoundingClientRect;
      h.statusOverflowMenu.getBoundingClientRect = () => {
        measuredWhileHidden = h.statusOverflowMenu.classList.contains('hidden');
        return origRect();
      };
      h.statOverflowBtn._rect = { left: 8, right: 56, top: 572, bottom: 596, width: 48, height: 24 };
      h.statusOverflowMenu._rect = { left: 0, right: 260, top: 0, bottom: 160, width: 260, height: 160 };

      h.statOverflowBtn.triggerClick();
      assert.strictEqual(measuredWhileHidden, false, 'fallback path must remove hidden before measuring width in positionStatusOverflow');
      assert.strictEqual(h.statusOverflowMenu.style.left, '8px');
      assert.strictEqual(h.statusOverflowMenu.style.right, 'auto');
      assert.strictEqual(h.resizeListenerCount(), 1, 'fallback path must attach resize listener while open');

      // Resize across 520px repositions
      h.win.innerWidth = 700;
      h.statOverflowBtn._rect = { left: 644, right: 692, top: 572, bottom: 596, width: 48, height: 24 };
      h.fireResize();
      assert.strictEqual(h.statusOverflowMenu.style.left, 'auto');
      assert.strictEqual(h.statusOverflowMenu.style.right, '8px');

      // Resize above 900px closes and detaches resize listener
      h.win.innerWidth = 960;
      h.fireResize();
      assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), true, 'fallback path must close above 900px');
      assert.strictEqual(h.resizeListenerCount(), 0, 'fallback path must detach resize listener on close');
    }
  }

  console.log('PASS: Status overflow popover role, bindPopover dialog normalization, and toggle/group labels verified.');
}

// 19. Deferred zoom popover buttons declare ARIA labels, localize with skipTitles=true, and hydration refreshes A11y once
{
  const indexHtml = readAllFrontendHtml();
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');

  // 19a. Static markup in #deferred-menus-template
  const zoomOutMatch = indexHtml.match(/<button\b[^>]*\bid="zoom-pop-out"[^>]*>/);
  const zoomInMatch = indexHtml.match(/<button\b[^>]*\bid="zoom-pop-in"[^>]*>/);
  assert.ok(zoomOutMatch, 'Missing #zoom-pop-out button in index.html');
  assert.ok(zoomInMatch, 'Missing #zoom-pop-in button in index.html');
  assert.match(zoomOutMatch[0], /\baria-label="Zoom out"/, '#zoom-pop-out must declare static aria-label="Zoom out"');
  assert.match(zoomOutMatch[0], /\bdata-i18n-aria-label="zoomOutTitle"/, '#zoom-pop-out must bind data-i18n-aria-label="zoomOutTitle"');
  assert.match(zoomOutMatch[0], /\btitle="Zoom out"/, '#zoom-pop-out must keep title="Zoom out"');
  assert.match(zoomInMatch[0], /\baria-label="Zoom in"/, '#zoom-pop-in must declare static aria-label="Zoom in"');
  assert.match(zoomInMatch[0], /\bdata-i18n-aria-label="zoomInTitle"/, '#zoom-pop-in must bind data-i18n-aria-label="zoomInTitle"');
  assert.match(zoomInMatch[0], /\btitle="Zoom in"/, '#zoom-pop-in must keep title="Zoom in"');

  // 19b. translateDomSubtree(el, true) updates data-i18n-aria-label across EN and JA switches
  const tStart = appSrc.indexOf('  function translateDomSubtree(root, skipTitles) {');
  const tEnd = appSrc.indexOf('\n  let deferredModalI18nPending', tStart);
  assert.ok(tStart > 0 && tEnd > tStart, 'should locate translateDomSubtree in app.js');
  let lang = 'en';
  const tCtx = { t: (k) => tFor(lang)(k) };
  vm.runInNewContext(appSrc.slice(tStart, tEnd) + '\nthis.translateDomSubtree = translateDomSubtree;', tCtx);

  function mkZoomEl(attrs) {
    const map = Object.assign({}, attrs);
    return {
      textContent: map.textContent || '',
      title: map.title || '',
      placeholder: '',
      getAttribute: (k) => (k in map ? map[k] : null),
      setAttribute: (k, v) => { map[k] = String(v); },
      querySelectorAll: () => [],
    };
  }
  const zoomPopOut = mkZoomEl({
    textContent: '−',
    title: 'Zoom out',
    'aria-label': 'Zoom out',
    'data-i18n-title': 'zoomOutTitle',
    'data-i18n-aria-label': 'zoomOutTitle',
  });
  const zoomPopIn = mkZoomEl({
    textContent: '＋',
    title: 'Zoom in',
    'aria-label': 'Zoom in',
    'data-i18n-title': 'zoomInTitle',
    'data-i18n-aria-label': 'zoomInTitle',
  });
  const zoomPopover = {
    getAttribute: (k) => (k === 'data-i18n-aria-label' ? 'zoomPopoverLabel' : (k === 'aria-label' ? zoomPopover._ariaLabel : null)),
    setAttribute: (k, v) => { if (k === 'aria-label') zoomPopover._ariaLabel = String(v); },
    _ariaLabel: 'Zoom',
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n-aria-label]') return [zoomPopOut, zoomPopIn];
      if (sel === '[data-i18n-title]') return [zoomPopOut, zoomPopIn];
      return [];
    },
  };

  lang = 'ja';
  tCtx.translateDomSubtree(zoomPopover, true);
  assert.strictEqual(zoomPopover._ariaLabel, I18N.ja.zoomPopoverLabel);
  assert.strictEqual(zoomPopOut.getAttribute('aria-label'), I18N.ja.zoomOutTitle, 'JA hydration must translate #zoom-pop-out aria-label even with skipTitles=true');
  assert.strictEqual(zoomPopIn.getAttribute('aria-label'), I18N.ja.zoomInTitle, 'JA hydration must translate #zoom-pop-in aria-label even with skipTitles=true');
  assert.strictEqual(zoomPopOut.title, 'Zoom out', 'skipTitles=true must leave title untouched');

  lang = 'en';
  tCtx.translateDomSubtree(zoomPopover, true);
  assert.strictEqual(zoomPopover._ariaLabel, I18N.en.zoomPopoverLabel);
  assert.strictEqual(zoomPopOut.getAttribute('aria-label'), I18N.en.zoomOutTitle, 'EN switch must restore #zoom-pop-out aria-label');
  assert.strictEqual(zoomPopIn.getAttribute('aria-label'), I18N.en.zoomInTitle, 'EN switch must restore #zoom-pop-in aria-label');

  // 19c. ensureModalHydrated() calls window.A11y.refresh(document) without duplicating MenuA11y.refresh(document),
  //      and falls back to window.MenuA11y.refresh(document) only when window.A11y.refresh is unavailable.
  const hStart = appSrc.indexOf('  function ensureModalHydrated(');
  const hEnd = appSrc.indexOf('\n  if (window.TaskManager &&', hStart);
  assert.ok(hStart > 0 && hEnd > hStart, 'should locate ensureModalHydrated in app.js');
  const hydrateSrc = appSrc.slice(hStart, hEnd);

  async function runHydrateCase({ hasA11yRefresh, lang: caseLang }) {
    const calls = { a11y: [], menuA11y: [], translated: [] };
    let hydratedEl = null;
    const fakeDoc = {
      getElementById: (id) => {
        if (id === 'zoom-popover') return hydratedEl;
        if (id === 'app') {
          return {
            appendChild: () => { hydratedEl = { id: 'zoom-popover' }; },
          };
        }
        return null;
      },
      createElement: () => ({ innerHTML: '', content: {} }),
    };
    const fakeWindow = {
      MenuA11y: { refresh: (d) => calls.menuA11y.push(d) },
      A11y: hasA11yRefresh ? { refresh: (d) => calls.a11y.push(d) } : {},
    };
    const hCtx = {
      Promise,
      Map,
      modalHydrationPromises: new Map(),
      ensureDeferredBootCss: async () => {},
      ensureDeferredBootScripts: async () => {},
      fetch: async () => ({ ok: true, status: 200, text: async () => '<div id="zoom-popover"></div>' }),
      document: fakeDoc,
      window: fakeWindow,
      config: { general: { language: caseLang } },
      updateShortcutLabels: () => {},
      translateDomSubtree: (el, skipTitles) => calls.translated.push({ id: el.id, skipTitles }),
    };
    vm.runInNewContext(hydrateSrc, hCtx);
    await hCtx.ensureModalHydrated('zoom-popover', 'partials/zoom-popover.html', () => {}, { skipTitles: true });
    await hCtx.ensureModalHydrated('zoom-popover', 'partials/zoom-popover.html', () => {}, { skipTitles: true });
    return { calls, fakeDoc };
  }

  (async () => {
    const withA11y = await runHydrateCase({ hasA11yRefresh: true, lang: 'ja' });
    assert.strictEqual(withA11y.calls.a11y.length, 1, 'ensureModalHydrated must call window.A11y.refresh(document) once');
    assert.strictEqual(withA11y.calls.a11y[0], withA11y.fakeDoc, 'window.A11y.refresh must receive document');
    assert.strictEqual(withA11y.calls.menuA11y.length, 0, 'ensureModalHydrated must not directly duplicate MenuA11y.refresh when A11y.refresh is available');
    assert.ok(
      withA11y.calls.translated.some((t) => t.id === 'zoom-popover' && t.skipTitles === true),
      'JA hydration must call translateDomSubtree on zoom-popover with skipTitles=true'
    );

    const withoutA11y = await runHydrateCase({ hasA11yRefresh: false, lang: 'en' });
    assert.strictEqual(withoutA11y.calls.a11y.length, 0);
    assert.strictEqual(withoutA11y.calls.menuA11y.length, 1, 'ensureModalHydrated must fall back to window.MenuA11y.refresh(document) when A11y.refresh is unavailable');
    assert.strictEqual(withoutA11y.calls.menuA11y[0], withoutA11y.fakeDoc);

    console.log('PASS: Deferred zoom button ARIA labels, EN/JA translation, and A11y.refresh hydration verified.');
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

// 20. Ask Bar progress bar accessible names and Diagram mode missing-model status announcements
{
  const indexHtml = readAllFrontendHtml();

  const diagramBarMatch = indexHtml.match(/<progress\b[^>]*\bid="inline-prompt-diagram-bar"[^>]*>/);
  assert.ok(diagramBarMatch, 'Missing #inline-prompt-diagram-bar in frontend/index.html');
  assert.match(diagramBarMatch[0], /\baria-label="Diagram model download progress"/, '#inline-prompt-diagram-bar must declare static aria-label');
  assert.match(diagramBarMatch[0], /\bdata-i18n-aria-label="sykiDiagramInstallProgressLabel"/, '#inline-prompt-diagram-bar must declare data-i18n-aria-label');
  assert.match(diagramBarMatch[0], /\baria-describedby="inline-prompt-diagram-status"/, '#inline-prompt-diagram-bar must declare aria-describedby="inline-prompt-diagram-status"');

  const liteBarMatch = indexHtml.match(/<progress\b[^>]*\bid="inline-prompt-lite-bar"[^>]*>/);
  assert.ok(liteBarMatch, 'Missing #inline-prompt-lite-bar in frontend/index.html');
  assert.match(liteBarMatch[0], /\baria-label="syki-lite download progress"/, '#inline-prompt-lite-bar must declare static aria-label');
  assert.match(liteBarMatch[0], /\bdata-i18n-aria-label="aiChoiceLiteProgressLabel"/, '#inline-prompt-lite-bar must declare data-i18n-aria-label');
  assert.match(liteBarMatch[0], /\baria-describedby="inline-prompt-lite-status"/, '#inline-prompt-lite-bar must declare aria-describedby="inline-prompt-lite-status"');

  // Both i18n keys exist in EN and JA
  for (const key of ['sykiDiagramInstallProgressLabel', 'aiChoiceLiteProgressLabel']) {
    assert.ok(typeof I18N.en[key] === 'string' && I18N.en[key].length > 0, `Missing EN key ${key}`);
    assert.ok(typeof I18N.ja[key] === 'string' && I18N.ja[key].length > 0, `Missing JA key ${key}`);
  }

  // #inline-prompt-diagram-setup keeps role="group" without aria-live
  const diagramSetupMatch = indexHtml.match(/<div\b[^>]*\bid="inline-prompt-diagram-setup"[^>]*>/);
  assert.ok(diagramSetupMatch, 'Missing #inline-prompt-diagram-setup in frontend/index.html');
  assert.match(diagramSetupMatch[0], /\brole="group"/, '#inline-prompt-diagram-setup must keep role="group"');
  assert.match(diagramSetupMatch[0], /\baria-labelledby="inline-prompt-diagram-setup-text"/, '#inline-prompt-diagram-setup must keep aria-labelledby');
  assert.ok(!/\baria-live=/.test(diagramSetupMatch[0]), '#inline-prompt-diagram-setup must not set aria-live on the group container');

  // Verify translateDomSubtree localizes both progress bar aria-labels across EN/JA switches
  const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
  const transStart = appSrc.indexOf('  function translateDomSubtree(root, skipTitles) {');
  const transEnd = appSrc.indexOf('\n  let deferredModalI18nPending', transStart);
  assert.ok(transStart > 0 && transEnd > transStart, 'should locate translateDomSubtree in app.js');
  let lang = 'en';
  const transCtx = { t: (k) => tFor(lang)(k) };
  vm.runInNewContext(appSrc.slice(transStart, transEnd) + '\nthis.translateDomSubtree = translateDomSubtree;', transCtx);

  const mkProgress = (key, initial) => {
    const map = { 'data-i18n-aria-label': key, 'aria-label': initial };
    return {
      getAttribute: (k) => (k in map ? map[k] : null),
      setAttribute: (k, v) => { map[k] = String(v); },
      querySelectorAll: () => [],
    };
  };
  const diagBarEl = mkProgress('sykiDiagramInstallProgressLabel', I18N.en.sykiDiagramInstallProgressLabel);
  const liteBarEl = mkProgress('aiChoiceLiteProgressLabel', I18N.en.aiChoiceLiteProgressLabel);
  const fakeRoot = {
    querySelectorAll: (sel) => (sel === '[data-i18n-aria-label]' ? [diagBarEl, liteBarEl] : []),
  };
  lang = 'ja';
  transCtx.translateDomSubtree(fakeRoot, false);
  assert.strictEqual(diagBarEl.getAttribute('aria-label'), I18N.ja.sykiDiagramInstallProgressLabel);
  assert.strictEqual(liteBarEl.getAttribute('aria-label'), I18N.ja.aiChoiceLiteProgressLabel);
  lang = 'en';
  transCtx.translateDomSubtree(fakeRoot, false);
  assert.strictEqual(diagBarEl.getAttribute('aria-label'), I18N.en.sykiDiagramInstallProgressLabel);
  assert.strictEqual(liteBarEl.getAttribute('aria-label'), I18N.en.aiChoiceLiteProgressLabel);

  // Extract and exercise the #btn-inline-diagram-mode click handler from deferred_settings_help.js
  const settingsHelpSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_settings_help.js'), 'utf8');
  const clickStart = settingsHelpSrc.indexOf('  if (S.btnInlineDiagramMode) {');
  const clickEnd = settingsHelpSrc.indexOf('\n  if (S.btnInlineDiagramInstall) {', clickStart);
  assert.ok(clickStart > 0 && clickEnd > clickStart, 'should locate #btn-inline-diagram-mode click handler in deferred_settings_help.js');
  const clickHandlerSrc = settingsHelpSrc.slice(clickStart, clickEnd);

  function createDiagramToggleHarness(opts) {
    let clickFn = null;
    const announcements = [];
    const messages = [];
    let syncCalls = 0;
    const promptCtx = Object.assign({ mode: 'ask', diagramMode: false, onSubmit: null }, opts.ctx || {});
    const sandbox = {
      btnInlineDiagramMode: {
        addEventListener(type, fn) {
          if (type === 'click') clickFn = fn;
        }
      },
      currentInlinePromptContext: promptCtx,
      diagramModelInstalled: opts.initialInstalled !== undefined ? opts.initialInstalled : null,
      diagramDownloading: !!opts.diagramDownloading,
      t: (k) => (I18N.en[k] || k),
      setInlineDiagramInstallUi: () => {},
      syncInlinePromptDiagramState: () => { syncCalls++; },
      showMessage: (msg) => { messages.push(msg); },
      checkDiagramModelInstalled: async () => {
        if (typeof opts.onCheck === 'function') {
          await opts.onCheck(sandbox);
        } else {
          sandbox.diagramModelInstalled = opts.resolvedInstalled;
        }
      },
      window: opts.omitA11y ? {} : {
        A11y: {
          announce(msg, politeness) {
            announcements.push({ msg, politeness });
          }
        }
      }
    };
    sandbox.S = sandbox;
    vm.runInNewContext(clickHandlerSrc, sandbox);
    assert.strictEqual(typeof clickFn, 'function', 'click listener must be registered on #btn-inline-diagram-mode');
    return { clickFn, announcements, messages, sandbox, getSyncCalls: () => syncCalls };
  }

  (async () => {
    // Missing model -> announces setup text once with polite priority
    const missing = createDiagramToggleHarness({ initialInstalled: null, resolvedInstalled: false, diagramDownloading: false });
    await missing.clickFn();
    assert.deepStrictEqual(missing.announcements, [
      { msg: I18N.en.sykiDiagramInlineSetupText, politeness: 'polite' }
    ], 'toggling Diagram mode without a model must announce setup text once with polite priority');
    assert.strictEqual(missing.getSyncCalls(), 2);

    // Installed model -> no missing-model announcement
    const installed = createDiagramToggleHarness({ initialInstalled: null, resolvedInstalled: true, diagramDownloading: false });
    await installed.clickFn();
    assert.deepStrictEqual(installed.announcements, [], 'installed model must not trigger missing-model announcement');

    // Downloading in progress -> no missing-model announcement
    const downloading = createDiagramToggleHarness({ initialInstalled: false, resolvedInstalled: false, diagramDownloading: true });
    await downloading.clickFn();
    assert.deepStrictEqual(downloading.announcements, [], 'active download must not trigger missing-model announcement');

    // Unchecked / null after check -> no false announcement
    const unchecked = createDiagramToggleHarness({ initialInstalled: null, resolvedInstalled: null, diagramDownloading: false });
    await unchecked.clickFn();
    assert.deepStrictEqual(unchecked.announcements, [], 'null model status must not trigger missing-model announcement');

    // Context closed while checkDiagramModelInstalled is awaiting -> no announcement
    const closedMidCheck = createDiagramToggleHarness({
      initialInstalled: null,
      onCheck: async (sb) => {
        sb.diagramModelInstalled = false;
        sb.currentInlinePromptContext = null;
      }
    });
    await closedMidCheck.clickFn();
    assert.deepStrictEqual(closedMidCheck.announcements, [], 'closing Ask Bar mid-check must suppress announcement');

    // Missing window.A11y -> does not throw
    const noA11y = createDiagramToggleHarness({ initialInstalled: null, resolvedInstalled: false, omitA11y: true });
    await noA11y.clickFn();

    console.log('PASS: Ask Bar progress bar ARIA labels and Diagram mode missing-model announcements verified.');

    // 21. Interactive toasts: region semantics, persistent dismissal, focus restoration, and live announcements
    {
      const toastMatch = indexHtml.match(/<div\b[^>]*\bid="floating-toast"[^>]*>/);
      assert.ok(toastMatch, 'Missing #floating-toast in frontend/index.html');
      assert.match(toastMatch[0], /\brole="region"/, '#floating-toast must declare role="region"');
      assert.match(toastMatch[0], /\baria-label="Notification"/, '#floating-toast must declare static aria-label');
      assert.match(toastMatch[0], /\bdata-i18n-aria-label="floatingToastRegion"/, '#floating-toast must declare data-i18n-aria-label="floatingToastRegion"');
      assert.ok(typeof I18N.en.floatingToastRegion === 'string' && I18N.en.floatingToastRegion.length > 0, 'Missing EN key floatingToastRegion');
      assert.ok(typeof I18N.ja.floatingToastRegion === 'string' && I18N.ja.floatingToastRegion.length > 0, 'Missing JA key floatingToastRegion');

      // A11y.refresh updates #floating-toast region label across EN/JA switches without un-pausing #stat-message
      const makeAttrEl = (id, initialAttrs) => {
        const attrs = Object.assign({}, initialAttrs || {});
        return {
          id,
          getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
          setAttribute: (k, v) => { attrs[k] = String(v); },
          removeAttribute: (k) => { delete attrs[k]; },
          hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
        };
      };
      const fakeToastEl = makeAttrEl('floating-toast', {});
      const fakeStatEl = makeAttrEl('stat-message', { 'aria-live': 'off' });
      const fakeDoc = {
        documentElement: { lang: 'en' },
        getElementById: (id) => (id === 'floating-toast' ? fakeToastEl : (id === 'stat-message' ? fakeStatEl : null)),
        querySelectorAll: () => [],
      };
      A11y.refresh(fakeDoc);
      assert.strictEqual(fakeToastEl.getAttribute('role'), 'region');
      assert.strictEqual(fakeToastEl.getAttribute('aria-label'), I18N.en.floatingToastRegion);
      assert.strictEqual(fakeStatEl.getAttribute('aria-live'), 'off', 'A11y.refresh must not override paused aria-live="off" on #stat-message');

      fakeDoc.documentElement.lang = 'ja';
      A11y.refresh(fakeDoc);
      assert.strictEqual(fakeToastEl.getAttribute('aria-label'), I18N.ja.floatingToastRegion);

      // CSS styles for .floating-toast-close and :focus-visible outlines
      const styleCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'style.css'), 'utf8');
      assert.match(styleCss, /\.floating-toast-close\s*\{[^}]*min-width:\s*var\(--target-min/s, 'style.css must style .floating-toast-close with --target-min');
      assert.match(styleCss, /\.floating-toast-action:focus-visible[\s\S]*\.floating-toast-close:focus-visible\s*\{[^}]*outline:/s, 'style.css must define :focus-visible outlines for toast buttons');

      // Extract showMessage and its interactive toast helpers from app.js
      const toastBlockStart = appSrc.indexOf('  const NARROW_CHROME_BREAKPOINT = 900;');
      const toastBlockEnd = appSrc.indexOf('\n  window.showMessage = showMessage;', toastBlockStart);
      assert.ok(toastBlockStart > 0 && toastBlockEnd > toastBlockStart, 'should locate showMessage block in app.js');
      const toastBlockSrc = appSrc.slice(toastBlockStart, toastBlockEnd);

      function createToastHarness(initialLang) {
        let curLang = initialLang || 'en';
        const timers = [];
        const announcements = [];
        const focusLog = [];
        let openModalEl = null;

        const fixture = createToastDomFixture({
          extraElements: { 'trigger-btn': 'button' },
          initialActiveElementId: 'trigger-btn',
          onFocus: (el) => focusLog.push(el.id || el.className || el.tagName),
        });
        const { doc, body, documentElement, editorEl, statMessage, floatingToast } = fixture;
        const triggerBtn = fixture.extras['trigger-btn'];
        doc.querySelector = (sel) => (sel === '.modal-backdrop:not(.hidden)' ? openModalEl : null);

        let statLiveWhenTextSet = null;
        statMessage._onTextSet = (val) => {
          if (val) statLiveWhenTextSet = statMessage.getAttribute('aria-live');
        };

        const sandbox = {
          document: doc,
          window: {
            innerWidth: 1280,
            innerHeight: 800,
            A11y: {
              announce(msg, politeness) { announcements.push({ msg, politeness }); }
            }
          },
          floatingToast,
          statMessage,
          statusOverflowMenu: null,
          getActiveEditor: () => editorEl,
          t: (k) => tFor(curLang)(k),
          setTimeout: (fn, ms) => {
            const entry = { fn, ms, ran: false };
            timers.push(entry);
            return timers.length;
          },
        };

        vm.runInNewContext(
          toastBlockSrc + '\nthis.showMessage = showMessage;\nthis.dismissFloatingToast = dismissFloatingToast;\nthis.dismissFloatingToastByTag = dismissFloatingToastByTag;\nthis.isInteractiveToastOpen = isInteractiveToastOpen;',
          sandbox
        );

        return {
          sandbox,
          doc,
          editorEl,
          triggerBtn,
          statMessage,
          floatingToast,
          timers,
          announcements,
          focusLog,
          setLang: (l) => { curLang = l; },
          setOpenModal: (m) => { openModalEl = m; },
          getStatLiveWhenTextSet: () => statLiveWhenTextSet,
        };
      }

      // 21a. Important interactive toast persists (no timer), pauses #stat-message, announces assertive, and dismisses via close button with focus restoration
      {
        const h = createToastHarness('en');
        h.doc.activeElement = h.triggerBtn;
        h.sandbox.showMessage('Cloud send blocked', 9000, {
          important: true,
          action: { label: 'Open AI Models', onClick: () => {} }
        });

        assert.strictEqual(h.timers.length, 0, 'interactive toast must not schedule auto-dismiss setTimeout');
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'interactive toast must be visible');
        assert.strictEqual(h.floatingToast.classList.contains('floating-toast-interactive'), true);
        assert.strictEqual(h.floatingToast.getAttribute('aria-hidden'), 'false');
        assert.strictEqual(h.getStatLiveWhenTextSet(), 'off', '#stat-message aria-live must be paused before updating text');
        assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'off');
        assert.deepStrictEqual(h.announcements, [{ msg: 'Cloud send blocked', politeness: 'assertive' }]);

        const closeBtn = h.floatingToast.querySelector('.floating-toast-close');
        assert.ok(closeBtn, 'interactive toast must render .floating-toast-close');
        assert.strictEqual(closeBtn.getAttribute('aria-label'), I18N.en.dialogClose);
        assert.strictEqual(closeBtn.getAttribute('title'), I18N.en.dialogClose);

        // Dismiss via close button -> restores #stat-message aria-live and focus to triggerBtn
        closeBtn.click();
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
        assert.strictEqual(h.floatingToast.getAttribute('aria-hidden'), 'true');
        assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'polite');
        assert.strictEqual(h.statMessage.textContent, '');
        assert.strictEqual(h.doc.activeElement, h.triggerBtn, 'closing interactive toast must restore focus to opener');
      }

      // 21b. Non-important interactive toast announces polite, ignores Escape during IME composition, dismisses on Escape, and falls back to #editor when opener is disconnected
      {
        const h = createToastHarness('ja');
        h.doc.activeElement = h.triggerBtn;
        h.sandbox.showMessage('送信前にマスクしました', 7000, {
          actions: [
            { label: '確認に切替', onClick: () => {} },
            { label: 'ログを見る', secondary: true, onClick: () => {} }
          ]
        });

        assert.strictEqual(h.timers.length, 0);
        assert.deepStrictEqual(h.announcements, [{ msg: '送信前にマスクしました', politeness: 'polite' }]);
        const closeBtn = h.floatingToast.querySelector('.floating-toast-close');
        assert.strictEqual(closeBtn.getAttribute('aria-label'), I18N.ja.dialogClose);

        // Focus moves into toast
        const actionBtn = h.floatingToast.querySelector('.floating-toast-action');
        h.doc.activeElement = actionBtn;
        h.floatingToast.dispatchEvent('focusin', { relatedTarget: h.triggerBtn });

        // Escape during IME composition must be ignored
        h.floatingToast.dispatchEvent('keydown', { key: 'Escape', isComposing: true, keyCode: 27, preventDefault() {}, stopPropagation() {} });
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'IME composing Escape must not dismiss toast');
        h.floatingToast.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 229, preventDefault() {}, stopPropagation() {} });
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'keyCode 229 Escape must not dismiss toast');

        // Plain or quiet showMessage while focus is inside #floating-toast must not clear it
        h.sandbox.showMessage('Saved', 1500, { quiet: true });
        h.sandbox.showMessage('Plain status', 2500);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'plain/quiet showMessage must not hide focused interactive toast');
        assert.strictEqual(h.sandbox.isInteractiveToastOpen(), true);
        // Running plain message timers must also leave interactive toast open
        h.timers.forEach((tEntry) => tEntry.fn());
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'plain timer expiry must not hide interactive toast');

        // Disconnect opener -> Escape falls back to #editor
        h.triggerBtn.isConnected = false;
        let prevented = false;
        h.floatingToast.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27, preventDefault() { prevented = true; }, stopPropagation() {} });
        assert.strictEqual(prevented, true);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
        assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'polite');
        assert.strictEqual(h.doc.activeElement, h.editorEl, 'disconnected opener must fall back to #editor');
      }

      // 21c. Action callback opening a modal skips focus restoration; non-modal action restores focus
      {
        const h = createToastHarness('en');
        h.doc.activeElement = h.triggerBtn;
        const modalEl = { id: 'settings-modal', focus() { h.doc.activeElement = modalEl; } };
        h.sandbox.showMessage('Blocked', 9000, {
          important: true,
          action: {
            label: 'Open Settings',
            onClick: () => {
              h.setOpenModal(modalEl);
              modalEl.focus();
            }
          }
        });
        const btn = h.floatingToast.querySelector('.floating-toast-action');
        btn.click();
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
        assert.strictEqual(h.doc.activeElement, modalEl, 'modal opened by toast action must keep focus');

        // Non-modal action restores focus to opener
        h.setOpenModal(null);
        h.doc.activeElement = h.triggerBtn;
        let actionRan = false;
        h.sandbox.showMessage('Masked', 7000, {
          action: {
            label: 'Switch to Ask',
            onClick: () => {
              actionRan = true;
              h.doc.activeElement = h.doc.body;
            }
          }
        });
        const btn2 = h.floatingToast.querySelector('.floating-toast-action');
        btn2.click();
        assert.strictEqual(actionRan, true);
        assert.strictEqual(h.doc.activeElement, h.triggerBtn, 'non-modal toast action must restore focus to opener');
      }

      // 21d. Plain non-interactive status messages keep existing duration || 2500 auto-dismiss and #stat-message semantics
      {
        const h = createToastHarness('en');
        h.sandbox.showMessage('Saved', 1800, { quiet: true });
        assert.strictEqual(h.statMessage.textContent, 'Saved');
        assert.strictEqual(h.statMessage.hasAttribute('data-quiet'), true);
        assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'polite');
        assert.strictEqual(h.timers.length, 1);
        assert.strictEqual(h.timers[0].ms, 1800);
        assert.deepStrictEqual(h.announcements, []);
        h.timers[0].fn();
        assert.strictEqual(h.statMessage.textContent, '');
        assert.strictEqual(h.statMessage.hasAttribute('data-quiet'), false);

        h.sandbox.showMessage('Default duration notice');
        assert.strictEqual(h.timers.length, 2);
        assert.strictEqual(h.timers[1].ms, 2500);
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false, 'plain desktop message must not set data-toast-active');
      }

      // 21e. Single-surface routing (data-toast-active), unfocused interactive toast protection, CLI offset sync, and plugin toast throttling
      {
        assert.match(styleCss, /#stat-message\[data-toast-active\]\s*\{[^}]*clip:\s*rect\(0 0 0 0\)/s, 'style.css must visually clip #stat-message[data-toast-active]');

        // Important desktop toast sets data-toast-active before textContent and clears it on expiry
        const h = createToastHarness('en');
        let hadToastActiveWhenTextSet = null;
        h.statMessage._onTextSet = (val) => {
          if (val) hadToastActiveWhenTextSet = h.statMessage.hasAttribute('data-toast-active');
        };
        h.sandbox.showMessage('Error', 5000, { important: true });
        assert.strictEqual(hadToastActiveWhenTextSet, true, 'data-toast-active must be set before textContent');
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
        assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
        h.timers[0].fn();
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false, 'expiry must clear data-toast-active');
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);

        // Unfocused interactive toast stays open when non-quiet, non-important messages arrive while editor keeps focus
        h.doc.activeElement = h.editorEl;
        let undoRan = false;
        h.sandbox.showMessage('Tab closed', 9000, {
          action: { label: 'Undo', onClick: () => { undoRan = true; } }
        });
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);
        assert.strictEqual(h.doc.activeElement, h.editorEl);
        h.sandbox.showMessage('Copied to clipboard', 2500);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'non-quiet plain message must not drop unfocused interactive toast');
        assert.strictEqual(h.sandbox.isInteractiveToastOpen(), true);
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);
        assert.ok(h.floatingToast.querySelector('.floating-toast-action'), 'action button must stay intact');
        h.timers[h.timers.length - 1].fn();
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'plain timer expiry must not clear active interactive toast');
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);
        h.floatingToast.querySelector('.floating-toast-action').click();
        assert.strictEqual(undoRan, true);
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false, 'dismissing interactive toast must clear data-toast-active');

        // Important alert can preempt an unfocused interactive toast
        h.sandbox.showMessage('Tab closed', 9000, {
          action: { label: 'Undo', onClick: () => {} }
        });
        h.sandbox.showMessage('Save failed', 5000, { important: true });
        assert.strictEqual(h.sandbox.isInteractiveToastOpen(), false, 'important alert replaces interactive toast');
        assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
        assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);

        // reopenCliFilterAfterError re-runs syncFloatingToastOffset after unhiding and positioning cliFilterBar
        const reopenStart = appSrc.indexOf('  function reopenCliFilterAfterError(');
        const reopenEnd = appSrc.indexOf('\n  function scrollEditorAndSyncGutter(', reopenStart);
        assert.ok(reopenStart > 0 && reopenEnd > reopenStart, 'should locate reopenCliFilterAfterError in app.js');
        const chromeOverlaySrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'chrome_overlay.js'), 'utf8');
        const coBox = { window: {}, document: {} };
        coBox.window = coBox;
        vm.runInNewContext(chromeOverlaySrc, coBox);
        const cliBarEl = {
          id: 'cli-filter-bar',
          isConnected: true,
          style: {},
          classList: createMockClassList(['hidden']),
          getBoundingClientRect: () => ({ left: 360, right: 920, top: 640, bottom: 690, width: 560, height: 50 }),
        };
        const statusBarEl = {
          id: 'status-bar',
          isConnected: true,
          style: {},
          classList: createMockClassList(),
          getBoundingClientRect: () => ({ left: 0, right: 1280, top: 696, bottom: 720, width: 1280, height: 24 }),
        };
        const headerEl = {
          id: 'header',
          isConnected: true,
          style: {},
          classList: createMockClassList(),
          getBoundingClientRect: () => ({ left: 0, right: 1280, top: 0, bottom: 38, width: 1280, height: 38 }),
        };
        h.floatingToast.getBoundingClientRect = () => ({ left: 540, right: 740, top: 650, bottom: 684, width: 200, height: 34 });
        const cliDoc = Object.assign({}, h.doc, {
          documentElement: { style: { setProperty() {} } },
          getElementById: (id) => {
            if (id === 'cli-filter-bar') return cliBarEl;
            if (id === 'floating-toast') return h.floatingToast;
            if (id === 'status-bar') return statusBarEl;
            if (id === 'header') return headerEl;
            return h.doc.getElementById(id);
          },
        });
        const cliWin = { innerWidth: 1280, innerHeight: 720, A11y: { announce() {} } };
        const bottomLayout = coBox.ChromeOverlay.createBottomLayout({ doc: cliDoc, win: cliWin, ResizeObserver: null });
        bottomLayout.register('floating-toast', {
          priority: 40,
          getEl: () => h.floatingToast,
          isOpen: () => !h.floatingToast.classList.contains('hidden'),
        });
        bottomLayout.register('cli-filter-bar', {
          priority: 10,
          getEl: () => cliBarEl,
          isOpen: () => !cliBarEl.classList.contains('hidden'),
        });
        cliWin.ChromeOverlay = { bottomLayout };
        const cliSandbox = {
          document: cliDoc,
          window: cliWin,
          floatingToast: h.floatingToast,
          statMessage: h.statMessage,
          statusOverflowMenu: null,
          cliFilterBar: cliBarEl,
          cliFilterInput: { disabled: true, value: '', focus() {}, select() {} },
          cliBadgeVerdict: '',
          resetCliFilterUI() {},
          getActiveEditor: () => h.editorEl,
          positionCliBar() {},
          t: (k) => k,
          setTimeout: () => 1,
        };
        vm.runInNewContext(
          toastBlockSrc + '\n' + appSrc.slice(reopenStart, reopenEnd) + '\nthis.showMessage = showMessage;\nthis.reopenCliFilterAfterError = reopenCliFilterAfterError;',
          cliSandbox
        );
        cliSandbox.showMessage('CLI error', 6000, { important: true });
        assert.strictEqual(h.floatingToast.style.bottom, '', 'before CLI bar opens, no extra bottom offset');
        cliSandbox.reopenCliFilterAfterError('error', 'sort -u');
        assert.strictEqual(h.floatingToast.style.bottom, '90px', 'reopenCliFilterAfterError must offset floating toast at least 10px above reopened cliFilterBar (720 - 640 + 10 = 90px)');

        // Plugin toast bridge: deduplication, sliding-window rate limit, per-plugin isolation, and error -> important
        const bridgeStart = appSrc.indexOf('      function createPluginToastBridge(');
        const bridgeEnd = appSrc.indexOf('\n      const pluginToastBridge =', bridgeStart);
        assert.ok(bridgeStart > 0 && bridgeEnd > bridgeStart, 'should locate createPluginToastBridge in app.js');
        const bridgeBox = {};
        vm.runInNewContext(appSrc.slice(bridgeStart, bridgeEnd) + '\nthis.createPluginToastBridge = createPluginToastBridge;', bridgeBox);
        let fakeNow = 10000;
        const emitted = [];
        const pToast = bridgeBox.createPluginToastBridge((msg, dur, opts) => emitted.push({ msg, dur, opts }), () => fakeNow);

        // Single-argument backwards compatibility & duplicate coalescing
        pToast('[alpha] hello');
        pToast('[alpha] hello');
        fakeNow += 500;
        pToast('[alpha] hello');
        assert.strictEqual(emitted.length, 1, 'rapid identical plugin toasts must coalesce');
        assert.strictEqual(emitted[0].msg, '[alpha] hello');
        assert.strictEqual(emitted[0].opts, undefined);

        // Sliding-window cap (max 3 per 5000ms per plugin)
        fakeNow += 100;
        pToast('[alpha] two');
        fakeNow += 100;
        pToast('[alpha] three');
        fakeNow += 100;
        pToast('[alpha] four');
        assert.strictEqual(emitted.length, 3, 'burst beyond sliding window cap must be throttled');

        // Different plugin is isolated; error level maps to { important: true } even after info burst
        pToast('[beta] hi');
        assert.strictEqual(emitted.length, 4, 'other plugin bucket must not be throttled by alpha');
        pToast('[alpha] crash', 'error');
        assert.strictEqual(emitted.length, 5, 'plugin error must surface even after info burst');
        assert.deepStrictEqual(Object.assign({}, emitted[4].opts), { important: true });

        // Window expiry allows new messages again
        fakeNow += 5100;
        pToast('[alpha] recovered');
        assert.strictEqual(emitted.length, 6, 'toasts resume after sliding window elapses');
      }

      // 21e. Dismissing an interactive toast over an open modal returns focus to the active modal, not the background editor,
      // and dismissFloatingToastByTag clears only matching tagged toasts.
      {
        const h = createToastHarness('en');
        const modalBackdrop = h.doc.createElement('div');
        modalBackdrop.id = 'scraps-search-modal';
        modalBackdrop.classList.add('modal-backdrop');
        const modalInput = h.doc.createElement('input');
        modalInput.id = 'scraps-search-input';
        const modalBtn = h.doc.createElement('button');
        modalBtn.id = 'scraps-mode-exact';
        modalBackdrop.appendChild(modalInput);
        modalBackdrop.appendChild(modalBtn);
        modalBackdrop.querySelectorAll = () => [modalInput, modalBtn];
        h.setOpenModal(modalBackdrop);

        // Opener was background triggerBtn outside the open modal -> Escape inside toast must focus the modal, not triggerBtn or #editor
        h.doc.activeElement = h.triggerBtn;
        h.sandbox.showMessage('Searched your notes', 0, {
          tag: 'search-route-override',
          action: { label: 'Ask AI instead', onClick: () => {} }
        });
        const actionBtn = h.floatingToast.querySelector('.floating-toast-action');
        h.doc.activeElement = actionBtn;
        let prevented = false;
        h.floatingToast.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27, preventDefault() { prevented = true; }, stopPropagation() {} });
        assert.strictEqual(prevented, true);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
        assert.strictEqual(h.doc.activeElement, modalInput, 'dismissing toast over open modal must focus active modal instead of background opener/editor');

        // When opener was a specific control inside the open modal, focus returns to that modal control
        h.doc.activeElement = modalBtn;
        h.sandbox.showMessage('Searched your notes', 0, {
          tag: 'search-route-override',
          action: { label: 'Ask AI instead', onClick: () => {} }
        });
        const closeBtn = h.floatingToast.querySelector('.floating-toast-close');
        closeBtn.click();
        assert.strictEqual(h.doc.activeElement, modalBtn, 'dismissing toast over open modal must preserve opener inside that modal');

        // dismissFloatingToastByTag dismisses only matching tag
        h.sandbox.showMessage('Searched your notes', 0, {
          tag: 'search-route-override',
          action: { label: 'Ask AI instead', onClick: () => {} }
        });
        assert.strictEqual(h.sandbox.dismissFloatingToastByTag('other-tag'), false);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
        assert.strictEqual(h.sandbox.dismissFloatingToastByTag('search-route-override'), true);
        assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
      }

      // 21f. A11y.trapTab includes active interactive #floating-toast controls in the topmost modal Tab / Shift+Tab cycle
      {
        const makeTrapEl = (id, classes) => {
          const set = new Set(classes || []);
          const children = [];
          const attrs = {};
          const el = {
            id: id || '',
            children,
            classList: createMockClassList(Array.from(set)),
            getAttribute: (k) => (k in attrs ? attrs[k] : null),
            setAttribute: (k, v) => { attrs[k] = String(v); },
            getBoundingClientRect: () => ({ width: 80, height: 24 }),
            closest: () => null,
            appendChild(c) { children.push(c); return c; },
            contains(t) { return t === el || children.some((c) => c === t || (c.contains && c.contains(t))); },
            querySelectorAll() { return children; },
            focus() { trapDoc.activeElement = el; }
          };
          return el;
        };
        const modal = makeTrapEl('scraps-search-modal', ['modal-backdrop']);
        const mInput = makeTrapEl('scraps-search-input');
        const mFilter = makeTrapEl('btn-scraps-filter');
        modal.appendChild(mInput);
        modal.appendChild(mFilter);

        const toast = makeTrapEl('floating-toast', ['floating-toast', 'floating-toast-interactive']);
        toast.setAttribute('aria-hidden', 'false');
        const tAction = makeTrapEl('toast-action');
        const tClose = makeTrapEl('toast-close');
        toast.appendChild(tAction);
        toast.appendChild(tClose);

        const trapDoc = {
          activeElement: mFilter,
          querySelectorAll: () => [modal],
          getElementById: (id) => (id === 'floating-toast' ? toast : null)
        };

        const fireTab = (shiftKey) => {
          const ev = { key: 'Tab', shiftKey: !!shiftKey, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
          A11y.trapTab(trapDoc, ev);
          return ev;
        };

        // Last modal control -> Tab jumps explicitly to first toast control (never escaping to background DOM)
        trapDoc.activeElement = mFilter;
        let ev = fireTab(false);
        assert.strictEqual(ev.defaultPrevented, true);
        assert.strictEqual(trapDoc.activeElement, tAction, 'Tab from last modal control must enter interactive toast');

        // Last toast control -> Tab wraps back to first modal control
        trapDoc.activeElement = tClose;
        ev = fireTab(false);
        assert.strictEqual(ev.defaultPrevented, true);
        assert.strictEqual(trapDoc.activeElement, mInput, 'Tab from last toast control must wrap to first modal control');

        // First modal control -> Shift+Tab wraps to last toast control
        ev = fireTab(true);
        assert.strictEqual(ev.defaultPrevented, true);
        assert.strictEqual(trapDoc.activeElement, tClose, 'Shift+Tab from first modal control must wrap to last toast control');

        // First toast control -> Shift+Tab returns explicitly to last modal control
        trapDoc.activeElement = tAction;
        ev = fireTab(true);
        assert.strictEqual(ev.defaultPrevented, true);
        assert.strictEqual(trapDoc.activeElement, mFilter, 'Shift+Tab from first toast control must return to last modal control');

        // Hidden or non-interactive toast is excluded from modal trap
        toast.classList.add('hidden');
        trapDoc.activeElement = mFilter;
        ev = fireTab(false);
        assert.strictEqual(ev.defaultPrevented, true);
        assert.strictEqual(trapDoc.activeElement, mInput, 'Hidden toast must be skipped by modal trapTab');

        toast.classList.remove('hidden');
        toast.classList.remove('floating-toast-interactive');
        trapDoc.activeElement = mFilter;
        ev = fireTab(false);
        assert.strictEqual(ev.defaultPrevented, true);
        assert.strictEqual(trapDoc.activeElement, mInput, 'Non-interactive toast must be skipped by modal trapTab');
      }

      console.log('PASS: Interactive toasts persist with accessible close/Escape dismissal, focus restoration, and live announcements.');
    }

    // ---- Running Tasks Panel dialog semantics & .btn-task-cancel target size (WCAG 4.1.2 / 2.5.8) ----
    const indexHtmlSrc = readAllFrontendHtml();
    const panelsCssSrc = fs.readFileSync(path.join(__dirname, '..', 'css', 'panels.css'), 'utf8');

    const statTasksMatch = indexHtmlSrc.match(/<button\b[^>]*id="stat-tasks"[^>]*>/);
    assert.ok(statTasksMatch, '#stat-tasks button must exist in frontend/index.html');
    assert.ok(statTasksMatch[0].includes('aria-haspopup="dialog"'), '#stat-tasks must declare aria-haspopup="dialog"');
    assert.ok(statTasksMatch[0].includes('aria-expanded="false"'), '#stat-tasks must declare aria-expanded="false"');
    assert.ok(statTasksMatch[0].includes('aria-controls="running-tasks-panel"'), '#stat-tasks must declare aria-controls="running-tasks-panel"');

    const tasksPanelMatch = indexHtmlSrc.match(/<div\b[^>]*id="running-tasks-panel"[^>]*>/);
    assert.ok(tasksPanelMatch, '#running-tasks-panel must exist in frontend/index.html');
    assert.ok(tasksPanelMatch[0].includes('role="dialog"'), '#running-tasks-panel must declare role="dialog"');
    assert.ok(tasksPanelMatch[0].includes('aria-modal="false"'), '#running-tasks-panel must declare aria-modal="false"');
    assert.ok(tasksPanelMatch[0].includes('aria-labelledby="tasks-panel-title-text"'), '#running-tasks-panel must declare aria-labelledby="tasks-panel-title-text"');
    assert.ok(
      /<span\b[^>]*id="tasks-panel-title-text"[^>]*class="tasks-title-text"[^>]*>/.test(indexHtmlSrc)
        || /<span\b[^>]*class="tasks-title-text"[^>]*id="tasks-panel-title-text"[^>]*>/.test(indexHtmlSrc),
      '.tasks-title-text must carry id="tasks-panel-title-text"'
    );

    const cancelRuleMatch = panelsCssSrc.match(/\.btn-task-cancel\s*\{[^}]*\}/);
    assert.ok(cancelRuleMatch, '.btn-task-cancel rule must exist in frontend/css/panels.css');
    assert.ok(/display:\s*inline-flex\s*;/.test(cancelRuleMatch[0]), '.btn-task-cancel must use display: inline-flex');
    assert.ok(/align-items:\s*center\s*;/.test(cancelRuleMatch[0]), '.btn-task-cancel must use align-items: center');
    assert.ok(/justify-content:\s*center\s*;/.test(cancelRuleMatch[0]), '.btn-task-cancel must use justify-content: center');
    assert.ok(/min-width:\s*var\(--target-min\)\s*;/.test(cancelRuleMatch[0]), '.btn-task-cancel must set min-width: var(--target-min)');
    assert.ok(/min-height:\s*var\(--target-min\)\s*;/.test(cancelRuleMatch[0]), '.btn-task-cancel must set min-height: var(--target-min)');
    console.log('PASS: Running Tasks Panel dialog ARIA semantics and .btn-task-cancel minimum target size verified.');

    // 22. Shared bindRecoverySurface controller, #voice-inline-banner landmark & live announcements, and #voice-recovery-bar focus handoff
    {
      // 21a. Markup contract: #voice-inline-banner uses role="region" without aria-live
      const voiceBannerTag = indexHtmlSrc.match(/<div\b[^>]*\bid="voice-inline-banner"[^>]*>/);
      assert.ok(voiceBannerTag, 'Missing #voice-inline-banner in frontend/index.html');
      assert.match(voiceBannerTag[0], /\brole="region"/, '#voice-inline-banner must declare role="region"');
      assert.ok(!/\baria-live=/.test(voiceBannerTag[0]), '#voice-inline-banner must not declare aria-live');
      assert.match(voiceBannerTag[0], /\bdata-i18n-aria-label="voiceInlineBannerRegion"/, '#voice-inline-banner must keep data-i18n-aria-label');

      // 21b. Direct unit tests for A11y.bindRecoverySurface
      function makeSurfaceDom() {
        const byId = {};
        const createSurfaceNode = (id, tag, classes) => {
          const node = createMockNode(tag || 'DIV', null, { id: id || '', classes: classes || [] });
          node.getBoundingClientRect = () => (node.isConnected && !node.classList.contains('hidden') ? { width: 80, height: 24 } : { width: 0, height: 0 });
          const origAppend = node.appendChild;
          node.appendChild = (child) => {
            origAppend(child);
            if (child && child.id) byId[child.id] = child;
            return child;
          };
          node.querySelectorAll = (sel) => {
            const out = [];
            const walk = (n) => {
              for (const c of n.children) {
                if (sel.includes('button') && c.tagName === 'BUTTON' && !c.disabled) out.push(c);
                walk(c);
              }
            };
            walk(node);
            return out;
          };
          const origDispatch = node.dispatch;
          node.dispatch = (type, ev) => origDispatch(type, Object.assign({ key: '', code: '', isComposing: false, keyCode: 0 }, ev || {}));
          node.listenerCount = (type) => (node.listeners[type] || []).length;
          node.focus = () => {
            if (node.disabled) return;
            const prev = doc.activeElement;
            doc.activeElement = node;
            if (prev && prev !== node) {
              let p = prev;
              while (p) {
                p.dispatch('focusout', { target: prev, relatedTarget: node });
                p = p.parentNode;
              }
            }
            let cur = node;
            while (cur) {
              cur.dispatch('focusin', { target: node });
              cur = cur.parentNode;
            }
          };
          if (id) byId[id] = node;
          return node;
        };

        const body = createSurfaceNode('', 'BODY', []);
        const editor = createSurfaceNode('editor', 'TEXTAREA', []);
        const openerBtn = createSurfaceNode('btn-opener', 'BUTTON', []);
        const settingsInput = createSurfaceNode('cfg-voice-model', 'INPUT', []);
        body.appendChild(editor);
        body.appendChild(openerBtn);
        body.appendChild(settingsInput);

        const doc = {
          body,
          activeElement: body,
          getElementById: (id) => byId[id] || null
        };
        return { doc, body, editor, openerBtn, settingsInput, createNode: createSurfaceNode };
      }

      {
        const { doc, body, editor, openerBtn, settingsInput, createNode } = makeSurfaceDom();
        const surface = createNode('test-recovery-surface', 'DIV', []);
        const btnA = createNode('btn-a', 'BUTTON', []);
        const btnB = createNode('btn-b', 'BUTTON', ['hidden']);
        surface.appendChild(btnA);
        surface.appendChild(btnB);
        body.appendChild(surface);

        let closed = 0;
        let open = true;
        const ctrl = A11y.bindRecoverySurface(surface, {
          doc,
          isOpen: () => open,
          onClose: () => { closed++; open = false; surface.classList.add('hidden'); ctrl.restoreFocus(); }
        });

        // Captures opener outside surface; ignores inside controls
        openerBtn.focus();
        ctrl.rememberOpener();
        btnA.focus();
        ctrl.rememberOpener(); // inside surface -> ignored

        // Tab passes through untouched
        const tabEv = surface.dispatch('keydown', { key: 'Tab', code: 'Tab' });
        assert.strictEqual(tabEv.defaultPrevented, false, 'Tab must not be trapped in recovery surface');

        // IME composing suppresses Escape
        const imeEsc1 = surface.dispatch('keydown', { key: 'Escape', isComposing: true });
        const imeEsc2 = surface.dispatch('keydown', { key: 'Escape', keyCode: 229 });
        assert.strictEqual(imeEsc1.defaultPrevented, false);
        assert.strictEqual(imeEsc2.defaultPrevented, false);
        assert.strictEqual(closed, 0);

        // handoffFocus moves focus from hidden btnA to visible btnB
        btnA.classList.add('hidden');
        btnB.classList.remove('hidden');
        assert.strictEqual(ctrl.handoffFocus([btnB]), btnB, 'handoffFocus moves focus to preferred visible control');
        assert.strictEqual(doc.activeElement, btnB);

        // handoffFocus recovers when focused button is disabled and browser drops focus to body
        btnB.disabled = true;
        doc.activeElement = body;
        btnA.classList.remove('hidden');
        assert.strictEqual(ctrl.handoffFocus([btnA]), btnA, 'handoffFocus recovers when focused button drops to body');
        assert.strictEqual(doc.activeElement, btnA);

        // Escape dismisses and restores focus to openerBtn
        const escEv = surface.dispatch('keydown', { key: 'Escape', code: 'Escape' });
        assert.strictEqual(escEv.defaultPrevented, true);
        assert.strictEqual(escEv.propagationStopped, true);
        assert.strictEqual(closed, 1);
        assert.strictEqual(doc.activeElement, openerBtn, 'Escape restores focus to opener');

        // When opener is hidden/disconnected, falls back to #editor
        open = true;
        surface.classList.remove('hidden');
        openerBtn.focus();
        ctrl.rememberOpener();
        openerBtn.isConnected = false;
        btnA.focus();
        assert.strictEqual(ctrl.restoreFocus(), editor, 'disconnected opener falls back to #editor');
        assert.strictEqual(doc.activeElement, editor);

        // Does NOT pull focus back if focus already moved into Settings dialog
        ctrl.rememberOpener(editor);
        settingsInput.focus();
        assert.strictEqual(ctrl.restoreFocus(), null, 'restoreFocus must not pull focus out of Settings');
        assert.strictEqual(doc.activeElement, settingsInput);

        // handoffFocus does NOT steal focus when user is typing in #editor
        editor.focus();
        btnA.classList.add('hidden');
        assert.strictEqual(ctrl.handoffFocus([btnB]), null, 'handoffFocus must not steal focus from #editor');
        assert.strictEqual(doc.activeElement, editor);

        ctrl.destroy();
        assert.strictEqual(surface.listenerCount('keydown'), 0);
        assert.strictEqual(surface.listenerCount('focusin'), 0);
        assert.strictEqual(surface.listenerCount('focusout'), 0);
      }

      // 21c. Extracted #voice-inline-banner (app.js) and #voice-recovery-bar (deferred_settings_help.js)
      const deferredSettingsSrc = fs.readFileSync(path.join(__dirname, 'deferred_settings_help.js'), 'utf8');
      const voiceStart = appSrc.indexOf('  // Non-modal Inline Voice Setup / Warning Banner');
      const voiceEnd = appSrc.indexOf('\n  // Pending Voice Recovery Banner (AAA)', voiceStart);
      assert.ok(voiceStart > 0 && voiceEnd > voiceStart, 'should locate voice banner in app.js');
      const recStart = deferredSettingsSrc.indexOf('  // Pending Voice Recovery Banner (AAA)');
      const recEnd = deferredSettingsSrc.indexOf('\n\n    return {', recStart);
      assert.ok(recStart > 0 && recEnd > recStart, 'should locate checkPendingVoiceCaches in deferred_settings_help.js');
      const voiceRecoverySrc = appSrc.slice(voiceStart, voiceEnd) + '\n' + deferredSettingsSrc.slice(recStart, recEnd);

      function createRecoveryHarness(opts) {
        const o = opts || {};
        const dom = makeSurfaceDom();
        const banner = dom.createNode('voice-inline-banner', 'DIV', ['voice-inline-banner', 'hidden']);
        banner.setAttribute('role', 'region');
        const bannerText = dom.createNode('voice-inline-banner-text', 'SPAN', []);
        const bannerMeta = dom.createNode('voice-inline-banner-meta', 'SPAN', ['hidden']);
        const btnCheckAudio = dom.createNode('btn-voice-banner-check-audio', 'BUTTON', ['hidden']);
        const btnInstallLocal = dom.createNode('btn-voice-banner-install-local', 'BUTTON', ['hidden']);
        const btnBannerSettings = dom.createNode('btn-voice-banner-settings', 'BUTTON', []);
        const btnBannerClose = dom.createNode('btn-voice-banner-close', 'BUTTON', []);
        [bannerText, bannerMeta, btnCheckAudio, btnInstallLocal, btnBannerSettings, btnBannerClose].forEach((n) => banner.appendChild(n));
        dom.body.appendChild(banner);

        const bar = dom.createNode('voice-recovery-bar', 'DIV', ['voice-recovery-bar', 'hidden']);
        const barText = dom.createNode('voice-recovery-text', 'SPAN', []);
        const progressWrap = dom.createNode('voice-recovery-progress-wrap', 'DIV', ['hidden']);
        const progressEl = dom.createNode('voice-recovery-progress', 'PROGRESS', []);
        const btnTranscribe = dom.createNode('btn-voice-recovery-transcribe', 'BUTTON', []);
        const btnRetry = dom.createNode('btn-voice-recovery-retry', 'BUTTON', ['hidden']);
        const btnBarSettings = dom.createNode('btn-voice-recovery-settings', 'BUTTON', ['hidden']);
        const btnCancel = dom.createNode('btn-voice-recovery-cancel', 'BUTTON', ['hidden']);
        const btnDiscard = dom.createNode('btn-voice-recovery-discard', 'BUTTON', []);
        const btnBarClose = dom.createNode('btn-voice-recovery-close', 'BUTTON', []);
        [barText, progressWrap, progressEl, btnTranscribe, btnRetry, btnBarSettings, btnCancel, btnDiscard, btnBarClose].forEach((n) => bar.appendChild(n));
        dom.body.appendChild(bar);

        const announcements = [];
        const settingsCalls = [];
        const rootVars = {};
        let topLayout = null;
        let syncCalls = 0;
        let hydrateCount = 0;
        const fakeWindow = {
          A11y: o.omitA11y ? undefined : {
            bindRecoverySurface: (el, cfg) => A11y.bindRecoverySurface(el, Object.assign({ doc: dom.doc }, cfg)),
            announce: (msg, politeness) => announcements.push({ msg, politeness })
          },
          backend: o.backend || {}
        };
        if (o.withTopLayout) {
          dom.doc.documentElement = {
            style: {
              setProperty: (k, v) => { rootVars[k] = v; },
              getPropertyValue: (k) => rootVars[k] || ''
            }
          };
          const bannerH = typeof o.bannerHeight === 'function' ? o.bannerHeight : () => (o.bannerHeight || 40);
          const barH = typeof o.barHeight === 'function' ? o.barHeight : () => (o.barHeight || 46);
          banner.getBoundingClientRect = () => (banner.isConnected && !banner.classList.contains('hidden') ? { width: 480, height: bannerH() } : { width: 0, height: 0 });
          bar.getBoundingClientRect = () => (bar.isConnected && !bar.classList.contains('hidden') ? { width: 480, height: barH() } : { width: 0, height: 0 });
          const chromeOverlaySrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'chrome_overlay.js'), 'utf8');
          const coBox = { window: {}, document: {} };
          coBox.window = coBox;
          vm.runInNewContext(chromeOverlaySrc, coBox);
          topLayout = coBox.ChromeOverlay.createTopLayout({ doc: dom.doc, win: fakeWindow, ResizeObserver: null });
          fakeWindow.ChromeOverlay = { topLayout };
          topLayout.start();
        }
        const sandbox = {
          document: dom.doc,
          window: fakeWindow,
          S: { config: {} },
          config: {},
          t: (k) => k,
          setTimeout: o.setTimeout || setTimeout,
          showMessage: () => {},
          customConfirm: async () => true,
          createTab: o.createTab || (() => ({})),
          armAutoSave: o.armAutoSave || (() => {}),
          renderTabs: o.renderTabs || (() => {}),
          openSettings: async (tab) => {
            settingsCalls.push(tab);
            dom.settingsInput.focus();
          },
          ensureModalHydrated: async (id, _p, cb) => {
            hydrateCount++;
            const el = dom.doc.getElementById(id);
            if (typeof cb === 'function') cb(el);
            return el;
          },
          console
        };
        if (topLayout) {
          sandbox.syncTopOverlayLayout = () => {
            syncCalls += 1;
            topLayout.recalculate();
          };
        }
        vm.runInNewContext(
          voiceRecoverySrc + '\nthis.showVoiceBanner = showVoiceBanner;\nthis.hideVoiceBanner = hideVoiceBanner;\nthis.checkPendingVoiceCaches = checkPendingVoiceCaches;',
          sandbox
        );
        return {
          dom, sandbox, announcements, settingsCalls, rootVars, topLayout,
          getSyncCalls: () => syncCalls,
          getHydrateCount: () => hydrateCount,
          banner, btnInstallLocal, btnBannerSettings, btnBannerClose,
          bar, btnTranscribe, btnRetry, btnBarSettings, btnCancel, btnDiscard, btnBarClose
        };
      }

      // Voice inline banner: polite vs assertive announce, no role/aria-live toggle, close & Escape restore, Settings preserves focus
      {
        const h = createRecoveryHarness();
        h.dom.openerBtn.focus();
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Configure speech engine', showInstallLocal: true });
        assert.strictEqual(h.banner.getAttribute('role'), 'region', 'showVoiceBanner must keep role="region"');
        assert.strictEqual(h.banner.getAttribute('aria-live'), null, 'showVoiceBanner must not add aria-live');
        assert.deepStrictEqual(h.announcements, [{ msg: 'Configure speech engine', politeness: 'polite' }]);
        assert.strictEqual(h.dom.doc.activeElement, h.dom.openerBtn, 'opening banner must not steal focus');

        h.btnBannerClose.focus();
        h.btnBannerClose.onclick();
        assert.ok(h.banner.classList.contains('hidden'));
        assert.strictEqual(h.dom.doc.activeElement, h.dom.openerBtn, 'closing banner via close button restores focus to opener');

        // meeting-error announces assertively; Escape restores focus to #editor when opener was hidden
        h.dom.editor.focus();
        h.sandbox.showVoiceBanner({ kind: 'meeting-error', text: 'WASAPI failed', showCheckAudio: true });
        assert.strictEqual(h.banner.getAttribute('role'), 'region', 'meeting-error must not overwrite role="region"');
        assert.strictEqual(h.banner.getAttribute('aria-live'), null, 'meeting-error must not add aria-live');
        assert.deepStrictEqual(h.announcements.at(-1), { msg: 'WASAPI failed', politeness: 'assertive' });
        h.btnBannerClose.focus();
        h.banner.dispatch('keydown', { key: 'Escape' });
        assert.ok(h.banner.classList.contains('hidden'));
        assert.strictEqual(h.dom.doc.activeElement, h.dom.editor, 'Escape closes banner and restores focus to #editor');

        // Opening Settings from banner leaves focus inside Settings dialog
        h.dom.openerBtn.focus();
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Setup needed' });
        h.btnBannerSettings.focus();
        h.btnBannerSettings.onclick();
        assert.deepStrictEqual(h.settingsCalls, ['media']);
        assert.strictEqual(h.dom.doc.activeElement, h.dom.settingsInput, 'opening Settings from banner leaves focus inside Settings');

        // Missing window.A11y does not throw
        const noA11y = createRecoveryHarness({ omitA11y: true });
        noA11y.sandbox.showVoiceBanner({ kind: 'setup', text: 'No A11y' });
        noA11y.sandbox.hideVoiceBanner();
      }

      // Voice inline banner "Install Local Model" clicks active visible speech model install button and skips hidden/disabled panels
      {
        const timers = [];
        const h = createRecoveryHarness({ setTimeout: (fn) => { timers.push(fn); } });
        const rtPanel = h.dom.createNode('speech-whisper-rt', 'DIV', []);
        const rtInstall = h.dom.createNode('btn-speech-model-install-rt', 'BUTTON', []);
        const btPanel = h.dom.createNode('speech-whisper-bt', 'DIV', []);
        const btInstall = h.dom.createNode('btn-speech-model-install-bt', 'BUTTON', []);
        let rtClicks = 0;
        let btClicks = 0;
        rtInstall.click = () => { rtClicks += 1; };
        btInstall.click = () => { btClicks += 1; };
        rtPanel.appendChild(rtInstall);
        btPanel.appendChild(btInstall);
        h.dom.body.appendChild(rtPanel);
        h.dom.body.appendChild(btPanel);

        // 1. Realtime panel visible -> clicks btn-speech-model-install-rt
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Install local', showInstallLocal: true });
        await h.btnInstallLocal.onclick();
        while (timers.length) timers.shift()();
        assert.strictEqual(rtClicks, 1, 'visible realtime whisper install button should be clicked');
        assert.strictEqual(btClicks, 0, 'batch install button should not be clicked when realtime is available');

        // 2. Realtime panel hidden (cloud engine) + batch panel visible -> clicks btn-speech-model-install-bt
        rtPanel.classList.add('hidden');
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Install local', showInstallLocal: true });
        await h.btnInstallLocal.onclick();
        while (timers.length) timers.shift()();
        assert.strictEqual(rtClicks, 1, 'hidden realtime whisper panel must not be clicked');
        assert.strictEqual(btClicks, 1, 'visible batch whisper install button should be clicked when realtime panel is hidden');

        // 3. Both whisper panels hidden (cloud engine for both) -> clicks neither
        btPanel.classList.add('hidden');
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Install local', showInstallLocal: true });
        await h.btnInstallLocal.onclick();
        while (timers.length) timers.shift()();
        assert.strictEqual(rtClicks, 1);
        assert.strictEqual(btClicks, 1, 'hidden batch whisper panel must not be clicked');

        // 4. Visible but disabled -> clicks neither
        rtPanel.classList.remove('hidden');
        rtInstall.disabled = true;
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Install local', showInstallLocal: true });
        await h.btnInstallLocal.onclick();
        while (timers.length) timers.shift()();
        assert.strictEqual(rtClicks, 1, 'disabled realtime whisper install button must not be clicked');
        assert.strictEqual(btClicks, 1);
      }

      // Voice recovery bar: idle -> running -> failed focus handoff, Escape/close restore, Settings focus preservation
      {
        const rejectJobs = [];
        const h = createRecoveryHarness({
          backend: {
            listVoiceCaches: async () => [
              { path: 'a.wav', timestamp: '10:00', sizeStr: '1MB' },
              { path: 'b.wav', timestamp: '10:05', sizeStr: '2MB' }
            ],
            transcribeVoiceCache: () => new Promise((_, reject) => { rejectJobs.push(() => reject(new Error('network'))); })
          }
        });
        h.dom.openerBtn.focus();
        await h.sandbox.checkPendingVoiceCaches();
        assert.ok(!h.bar.classList.contains('hidden'), 'recovery bar opens when pending caches exist');
        assert.strictEqual(h.dom.doc.activeElement, h.dom.openerBtn, 'opening recovery bar does not steal focus');

        // idle -> running moves focus from Transcribe to Cancel
        h.btnTranscribe.focus();
        const runPromise = h.btnTranscribe.onclick();
        assert.ok(h.btnTranscribe.classList.contains('hidden'));
        assert.ok(!h.btnCancel.classList.contains('hidden'));
        assert.strictEqual(h.dom.doc.activeElement, h.btnCancel, 'idle -> running moves focus to #btn-voice-recovery-cancel');

        // Cancel disables btnCancel (simulate browser dropping focus to body), then running -> failed moves focus to Retry
        h.btnCancel.onclick();
        assert.strictEqual(h.btnCancel.disabled, true);
        h.dom.doc.activeElement = h.dom.body;
        rejectJobs.splice(0).forEach((fn) => fn());
        await runPromise;
        assert.ok(!h.btnRetry.classList.contains('hidden'));
        assert.strictEqual(h.dom.doc.activeElement, h.btnRetry, 'running -> failed moves focus to #btn-voice-recovery-retry');

        // Opening Settings from recovery bar leaves focus inside Settings
        h.btnBarSettings.focus();
        h.btnBarSettings.onclick();
        assert.strictEqual(h.dom.doc.activeElement, h.dom.settingsInput, 'opening Settings from recovery bar focuses Settings');

        // Closing recovery bar via Escape restores focus to opener
        h.btnBarClose.focus();
        h.bar.dispatch('keydown', { key: 'Escape' });
        assert.ok(h.bar.classList.contains('hidden'));
        assert.strictEqual(h.dom.doc.activeElement, h.dom.openerBtn, 'Escape on recovery bar restores focus to opener');
      }

      // Voice recovery bar top overlay layout sync: renderIdle -> setBarMode -> interleaved voice-inline-banner -> hideBar
      {
        const rejectJobs = [];
        let currentBarHeight = 46;
        const h = createRecoveryHarness({
          withTopLayout: true,
          bannerHeight: 40,
          barHeight: () => currentBarHeight,
          backend: {
            listVoiceCaches: async () => [
              { path: 'a.wav', timestamp: '10:00', sizeStr: '1MB' }
            ],
            transcribeVoiceCache: () => new Promise((_, reject) => { rejectJobs.push(() => reject(new Error('network'))); })
          }
        });
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '0px', 'initial --ov-top-banner-h starts at 0px');

        // 1. renderIdle() opens #voice-recovery-bar -> --ov-top-banner-h updates to 54px (8px gap + 46px bar)
        await h.sandbox.checkPendingVoiceCaches();
        assert.ok(!h.bar.classList.contains('hidden'), 'recovery bar opens on pending caches');
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '54px', 'renderIdle() must sync --ov-top-banner-h to 54px');

        // 2. setBarMode('running') recalculates --ov-top-banner-h when progress wrap changes bar height
        currentBarHeight = 60;
        const runPromise = h.btnTranscribe.onclick();
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '68px', 'setBarMode("running") must recalculate --ov-top-banner-h');

        // 3. runBatch() unhides bar before setBarMode('failed') so layout measures the visible bar even if hidden mid-batch
        h.bar.classList.add('hidden');
        currentBarHeight = 52;
        rejectJobs.splice(0).forEach((fn) => fn());
        await runPromise;
        assert.ok(!h.bar.classList.contains('hidden'), 'failed recovery re-shows #voice-recovery-bar');
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '60px', 'setBarMode("failed") must measure visible bar height after unhiding');

        // 4. Interleaved #voice-inline-banner open and close, then hideBar() resets --ov-top-banner-h to 0px
        currentBarHeight = 46;
        h.sandbox.showVoiceBanner({ kind: 'setup', text: 'Configure speech engine' });
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '94px', 'stacked voice banner + recovery bar sets --ov-top-banner-h to 94px');
        h.sandbox.hideVoiceBanner();
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '54px', 'closing voice banner leaves recovery bar height at 54px');

        h.btnBarClose.onclick();
        assert.ok(h.bar.classList.contains('hidden'), 'hideBar() hides #voice-recovery-bar');
        assert.strictEqual(h.rootVars['--ov-top-banner-h'], '0px', 'hideBar() must reset --ov-top-banner-h to 0px after interleaved voice banner');
      }

      // Voice recovery bar: structured outcomes (full success, partial, noSpeech, hard failure) + legacy string compatibility
      {
        const events = [];
        const createdTabs = [];
        const discardedPaths = [];
        const h = createRecoveryHarness({
          createTab: (title, body) => {
            events.push('createTab');
            const tab = { title, body };
            createdTabs.push(tab);
            return tab;
          },
          armAutoSave: () => {
            events.push('armAutoSave');
          },
          renderTabs: () => {
            events.push('renderTabs');
          },
          backend: {
            listVoiceCaches: async () => [
              { path: 'full.wav', timestamp: '10:00', sizeStr: '1MB', kind: 'meeting' },
              { path: 'partial.wav', timestamp: '10:05', sizeStr: '2MB', kind: 'meeting' },
              { path: 'silent.wav', timestamp: '10:10', sizeStr: '100KB', kind: 'voice' },
              { path: 'fail.wav', timestamp: '10:15', sizeStr: '500KB', kind: 'voice' },
              { path: 'legacy.wav', timestamp: '10:20', sizeStr: '300KB', kind: 'voice' }
            ],
            transcribeVoiceCache: async (cachePath) => {
              if (cachePath === 'full.wav') {
                return {
                  text: 'Full meeting transcript',
                  partial: false,
                  noSpeech: false,
                  error: '',
                  errorCode: '',
                  failedChunks: [],
                  cachePath
                };
              }
              if (cachePath === 'partial.wav') {
                return {
                  text: 'Recovered chunk one',
                  partial: true,
                  noSpeech: false,
                  error: 'chunk 2 timed out',
                  errorCode: 'SPEECH_CLOUD_TRANSPORT',
                  failedChunks: [1],
                  cachePath
                };
              }
              if (cachePath === 'silent.wav') {
                return {
                  text: '',
                  partial: false,
                  noSpeech: true,
                  error: 'no speech detected',
                  errorCode: 'SPEECH_NO_SPEECH',
                  failedChunks: [],
                  cachePath
                };
              }
              if (cachePath === 'fail.wav') {
                return {
                  text: '',
                  partial: false,
                  noSpeech: false,
                  error: 'API error',
                  errorCode: 'SPEECH_CLOUD_API_ERROR',
                  failedChunks: [],
                  cachePath
                };
              }
              // Legacy string response compatibility
              return 'Legacy string transcript';
            },
            discardVoiceCache: async (cachePath) => {
              events.push(`discard:${cachePath}`);
              discardedPaths.push(cachePath);
            }
          }
        });

        await h.sandbox.checkPendingVoiceCaches();
        await h.btnTranscribe.onclick();

        assert.strictEqual(createdTabs.length, 1, 'recovery tab should be created for recovered items');
        const body = createdTabs[0].body;
        assert.ok(body.includes('Full meeting transcript'), 'full success text must be in recovery tab');
        assert.ok(body.includes('Recovered chunk one'), 'partial transcript text must be preserved in recovery tab');
        assert.ok(body.includes('> voiceRecoveryEmpty'), 'noSpeech item must render voiceRecoveryEmpty note');
        assert.ok(body.includes('Legacy string transcript'), 'legacy string response must still be supported');

        // Only full success, noSpeech, and legacy success caches are discarded; partial and hard-failure caches stay on disk.
        assert.deepStrictEqual(
          discardedPaths.slice().sort(),
          ['full.wav', 'legacy.wav', 'silent.wav'],
          'only full-success and noSpeech caches should be discarded'
        );

        // discardVoiceCache must happen strictly after createTab and armAutoSave.
        const tabIdx = events.indexOf('createTab');
        const autoSaveIdx = events.indexOf('armAutoSave');
        const firstDiscardIdx = events.findIndex((e) => e.startsWith('discard:'));
        assert.ok(tabIdx >= 0 && autoSaveIdx > tabIdx && firstDiscardIdx > autoSaveIdx,
          `expected createTab -> armAutoSave -> discard ordering, got: ${JSON.stringify(events)}`);

        // Partial and hard-failure items remain for retry, keeping the bar in failed mode.
        assert.ok(!h.bar.classList.contains('hidden'), 'bar should stay visible for partial/failed retry');
        assert.ok(!h.btnRetry.classList.contains('hidden'), 'Retry button should be visible for partial/failed items');
      }

      // Voice recovery bar: only kept: true items must NOT hydrate or open the recovery bar
      {
        const h = createRecoveryHarness({
          backend: {
            listVoiceCaches: async () => [
              { path: 'kept-only.wav', timestamp: '2026/12/20 10:00:00', sizeStr: '12 KB', kind: 'voice', kept: true }
            ]
          }
        });
        await h.sandbox.checkPendingVoiceCaches();
        assert.strictEqual(h.getHydrateCount(), 0, 'kept-only caches must not hydrate #voice-recovery-bar');
        assert.ok(h.bar.classList.contains('hidden'), 'kept-only caches must not open #voice-recovery-bar');
      }

      // Voice recovery bar: mixed kept: true and kept: false items show only unkept; Discard & Transcribe preserve kept items
      {
        const discardedPaths = [];
        let discardAllCalls = 0;
        const hDiscard = createRecoveryHarness({
          backend: {
            listVoiceCaches: async () => [
              { path: 'kept-unsaved.wav', timestamp: '2026/12/20 10:05:00', sizeStr: '12 KB', kind: 'voice', kept: true },
              { path: 'pending-1.wav', timestamp: '2026/12/20 10:00:00', sizeStr: '8 KB', kind: 'voice', kept: false }
            ],
            discardAllVoiceCaches: async () => { discardAllCalls++; },
            discardVoiceCache: async (p) => { discardedPaths.push(p); }
          }
        });
        await hDiscard.sandbox.checkPendingVoiceCaches();
        assert.strictEqual(hDiscard.getHydrateCount(), 1, 'mixed caches should hydrate #voice-recovery-bar');
        assert.ok(!hDiscard.bar.classList.contains('hidden'), 'mixed caches should open #voice-recovery-bar');
        assert.strictEqual(hDiscard.dom.doc.getElementById('voice-recovery-text').textContent, 'voiceRecoverySingle', 'only the single unkept item should be counted');
        await hDiscard.btnDiscard.onclick();
        assert.strictEqual(discardAllCalls, 0, 'Discard with mixed kept/unkept items must not call discardAllVoiceCaches');
        assert.deepStrictEqual(discardedPaths, ['pending-1.wav'], 'Discard must delete only unkept items and preserve kept: true files');

        const transcribedPaths = [];
        const transcribedDiscarded = [];
        const hTranscribe = createRecoveryHarness({
          backend: {
            listVoiceCaches: async () => [
              { path: 'kept-unsaved.wav', timestamp: '2026/12/20 10:05:00', sizeStr: '12 KB', kind: 'voice', kept: true },
              { path: 'pending-2.wav', timestamp: '2026/12/20 10:00:00', sizeStr: '8 KB', kind: 'voice', kept: false }
            ],
            transcribeVoiceCache: async (p) => {
              transcribedPaths.push(p);
              return { text: 'Recovered unkept audio' };
            },
            discardVoiceCache: async (p) => { transcribedDiscarded.push(p); }
          }
        });
        await hTranscribe.sandbox.checkPendingVoiceCaches();
        await hTranscribe.btnTranscribe.onclick();
        assert.deepStrictEqual(transcribedPaths, ['pending-2.wav'], 'Transcribe must only process unkept items');
        assert.deepStrictEqual(transcribedDiscarded, ['pending-2.wav'], 'Transcribe must only discard unkept items and preserve kept: true files');
      }

      console.log('PASS: bindRecoverySurface, #voice-inline-banner announcements, and #voice-recovery-bar focus handoff verified.');
    }

    // 25. Disclosure aria-expanded behavior for #btn-toggle-replace and #btn-cli-filter-expand
    {
      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');

      function makeSimpleEl(id, initialClasses = [], initialAttrs = {}) {
        const classes = new Set(initialClasses);
        const attrs = new Map(Object.entries(initialAttrs));
        return {
          id,
          value: '',
          textContent: '',
          title: '',
          disabled: false,
          scrollLeft: 0,
          selectionStart: 0,
          selectionEnd: 0,
          focused: false,
          selected: false,
          classList: createMockClassList(Array.from(classes)),
          setAttribute: (k, v) => attrs.set(k, String(v)),
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          removeAttribute: (k) => attrs.delete(k),
          focus() { this.focused = true; },
          select() { this.selected = true; },
          setSelectionRange() {}
        };
      }

      // 25a. Find & Replace bar: openFindBar() and toggleReplaceRow()
      {
        const syncFindStart = appSrc.indexOf('  function syncReplaceRowExpanded() {');
        const syncFindEnd = appSrc.indexOf('  function clearFindCountError() {', syncFindStart);
        assert.ok(syncFindStart !== -1 && syncFindEnd !== -1, 'should locate syncReplaceRowExpanded and openFindBar in app.js');

        const toggleReplaceStart = appSrc.indexOf('  async function toggleReplaceRow() {');
        const toggleReplaceEnd = appSrc.indexOf('  // searchMatches() scans', toggleReplaceStart);
        assert.ok(toggleReplaceStart !== -1 && toggleReplaceEnd !== -1, 'should locate toggleReplaceRow in app.js');

        const findReplaceBar = makeSimpleEl('find-replace-bar', ['hidden']);
        const replaceRow = makeSimpleEl('replace-row', ['hidden']);
        const btnToggleReplace = makeSimpleEl('btn-toggle-replace', [], { 'aria-expanded': 'false', 'aria-controls': 'replace-row' });
        btnToggleReplace.textContent = '▶';
        const findInput = makeSimpleEl('find-input');
        const replaceInput = makeSimpleEl('replace-input');
        const previewPane = makeSimpleEl('preview-pane', ['hidden']);

        let isPreviewModeState = false;
        let togglePreviewCalls = 0;

        const findSandbox = {
          window: { FindReplaceEngine: {}, ScrapQuote: {} },
          findBarEpoch: 0,
          findReplaceBar,
          replaceRow,
          btnToggleReplace,
          findInput,
          replaceInput,
          previewPane,
          get isPreviewMode() { return isPreviewModeState; },
          set isPreviewMode(v) { isPreviewModeState = v; },
          ensureFeature: async () => {},
          ensureModalHydrated: async () => findReplaceBar,
          bindFindReplaceBarOnce: () => {},
          getSearchSeed: () => '',
          togglePreview: async () => { togglePreviewCalls++; isPreviewModeState = !isPreviewModeState; },
          syncFindScopeIndicator: () => {},
          searchMatches: () => {}
        };
        vm.runInNewContext(
          appSrc.slice(syncFindStart, syncFindEnd) + '\n' +
          appSrc.slice(toggleReplaceStart, toggleReplaceEnd) + '\n' +
          'this.openFindBar = openFindBar;\nthis.toggleReplaceRow = toggleReplaceRow;\nthis.syncReplaceRowExpanded = syncReplaceRowExpanded;',
          findSandbox
        );

        await findSandbox.openFindBar(false);
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'false', 'openFindBar(false) keeps aria-expanded="false" when replace row is hidden');
        assert.strictEqual(btnToggleReplace.textContent, '▶');

        await findSandbox.openFindBar(true);
        assert.strictEqual(replaceRow.classList.contains('hidden'), false, 'openFindBar(true) reveals #replace-row');
        assert.strictEqual(btnToggleReplace.textContent, '▼');
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'true', 'openFindBar(true) sets aria-expanded="true"');

        // Edge case: calling openFindBar(false) while #replace-row is already visible must keep aria-expanded="true"
        await findSandbox.openFindBar(false);
        assert.strictEqual(replaceRow.classList.contains('hidden'), false, 'openFindBar(false) leaves already-visible #replace-row open');
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'true', 'openFindBar(false) keeps aria-expanded aligned with visible #replace-row');

        // toggleReplaceRow() hides then shows
        await findSandbox.toggleReplaceRow();
        assert.strictEqual(replaceRow.classList.contains('hidden'), true);
        assert.strictEqual(btnToggleReplace.textContent, '▶');
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'false', 'toggleReplaceRow() sets aria-expanded="false" when hiding');

        await findSandbox.toggleReplaceRow();
        assert.strictEqual(replaceRow.classList.contains('hidden'), false);
        assert.strictEqual(btnToggleReplace.textContent, '▼');
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'true', 'toggleReplaceRow() sets aria-expanded="true" when showing');

        // Preview mode: openFindBar(false) hides replace row and resets aria-expanded="false"
        isPreviewModeState = true;
        await findSandbox.openFindBar(false);
        assert.strictEqual(replaceRow.classList.contains('hidden'), true, 'openFindBar(false) in preview mode hides #replace-row');
        assert.strictEqual(btnToggleReplace.textContent, '▶');
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'false', 'openFindBar(false) in preview mode sets aria-expanded="false"');

        // Preview mode: toggleReplaceRow() exits preview, shows replace row, and sets aria-expanded="true"
        await findSandbox.toggleReplaceRow();
        assert.strictEqual(togglePreviewCalls, 1, 'toggleReplaceRow() exits preview mode when opening replace');
        assert.strictEqual(replaceRow.classList.contains('hidden'), false);
        assert.strictEqual(btnToggleReplace.textContent, '▼');
        assert.strictEqual(btnToggleReplace.getAttribute('aria-expanded'), 'true', 'toggleReplaceRow() from preview mode sets aria-expanded="true"');

        // Mutual dismissal: openFindBar() closes visible Ask and Command bars before focusing Find,
        // and safely ignores hidden or unhydrated (null) sibling bars.
        {
          const mFindBar = makeSimpleEl('find-replace-bar', ['hidden']);
          const mReplaceRow = makeSimpleEl('replace-row', ['hidden']);
          const mBtnToggle = makeSimpleEl('btn-toggle-replace', [], { 'aria-expanded': 'false', 'aria-controls': 'replace-row' });
          const mFindInput = makeSimpleEl('find-input');
          const mReplaceInput = makeSimpleEl('replace-input');
          const mPreviewPane = makeSimpleEl('preview-pane', ['hidden']);
          const mAskBar = makeSimpleEl('inline-prompt-bar', []);
          const mCliBar = makeSimpleEl('cli-filter-bar', []);

          const focusOrder = [];
          mFindInput.focus = function () { this.focused = true; focusOrder.push('findInput'); };
          mReplaceInput.focus = function () { this.focused = true; focusOrder.push('replaceInput'); };

          let closeAskCalls = 0;
          let closeCliCalls = 0;

          const mutualSandbox = {
            window: { FindReplaceEngine: {}, ScrapQuote: {} },
            findBarEpoch: 0,
            findReplaceBar: mFindBar,
            replaceRow: mReplaceRow,
            btnToggleReplace: mBtnToggle,
            findInput: mFindInput,
            replaceInput: mReplaceInput,
            previewPane: mPreviewPane,
            inlinePromptBar: mAskBar,
            cliFilterBar: mCliBar,
            isPreviewMode: false,
            ensureFeature: async () => {},
            ensureModalHydrated: async () => mFindBar,
            bindFindReplaceBarOnce: () => {},
            getSearchSeed: () => '',
            togglePreview: async () => {},
            syncFindScopeIndicator: () => {},
            searchMatches: () => {},
            closeInlinePromptBar: () => {
              closeAskCalls++;
              mAskBar.classList.add('hidden');
              focusOrder.push('editor');
            },
            closeCliFilterBar: () => {
              closeCliCalls++;
              mCliBar.classList.add('hidden');
              focusOrder.push('editor');
            }
          };
          vm.runInNewContext(
            appSrc.slice(syncFindStart, syncFindEnd) + '\nthis.openFindBar = openFindBar;',
            mutualSandbox
          );

          await mutualSandbox.openFindBar(false);
          assert.strictEqual(closeAskCalls, 1, 'openFindBar closes visible Ask bar');
          assert.strictEqual(closeCliCalls, 1, 'openFindBar closes visible Command bar');
          assert.strictEqual(mAskBar.classList.contains('hidden'), true, 'Ask bar is hidden when Find opens');
          assert.strictEqual(mCliBar.classList.contains('hidden'), true, 'Command bar is hidden when Find opens');
          assert.strictEqual(mFindBar.classList.contains('hidden'), false, 'Find bar is visible');
          assert.strictEqual(focusOrder[focusOrder.length - 1], 'findInput', 'Find input receives focus after sibling bars restore editor focus');

          // Hidden sibling bars must not trigger close wrappers
          mFindInput.value = 'needle';
          focusOrder.length = 0;
          await mutualSandbox.openFindBar(true);
          assert.strictEqual(closeAskCalls, 1, 'openFindBar skips closeInlinePromptBar when Ask bar is hidden');
          assert.strictEqual(closeCliCalls, 1, 'openFindBar skips closeCliFilterBar when Command bar is hidden');
          assert.strictEqual(focusOrder[focusOrder.length - 1], 'replaceInput', 'Replace input receives focus when showReplace=true and findInput has value');

          // Unhydrated (null) sibling bars must be ignored without throwing
          mutualSandbox.inlinePromptBar = null;
          mutualSandbox.cliFilterBar = null;
          await mutualSandbox.openFindBar(false);
          assert.strictEqual(closeAskCalls, 1, 'openFindBar ignores null inlinePromptBar');
          assert.strictEqual(closeCliCalls, 1, 'openFindBar ignores null cliFilterBar');

          // Typed Ask bar: openFindBar suspends (hides) it without closing or losing text,
          // and closeFindBar restores it and focuses inlinePromptInput.
          const closeFindStart = appSrc.indexOf('  function closeFindBar() {');
          const closeFindEnd = appSrc.indexOf('  async function toggleReplaceRow() {', closeFindStart);
          assert.ok(closeFindStart !== -1 && closeFindEnd !== -1, 'should locate closeFindBar in app.js');

          const tAskBar = makeSimpleEl('inline-prompt-bar', []);
          const tAskInput = makeSimpleEl('inline-prompt-input');
          tAskInput.value = 'explain this';
          const tFindBar = makeSimpleEl('find-replace-bar', ['hidden']);
          const tReplaceRow = makeSimpleEl('replace-row', ['hidden']);
          const tBtnToggle = makeSimpleEl('btn-toggle-replace', [], { 'aria-expanded': 'false', 'aria-controls': 'replace-row' });
          const tFindInput = makeSimpleEl('find-input');
          const tReplaceInput = makeSimpleEl('replace-input');
          const tFocusOrder = [];
          tFindInput.focus = function () { this.focused = true; tFocusOrder.push('findInput'); };
          tAskInput.focus = function () { this.focused = true; tFocusOrder.push('askInput'); };
          let tCloseAskCalls = 0;
          let tFadeCancelCalls = 0;
          let tFollowCalls = 0;
          const typedSandbox = {
            window: { FindReplaceEngine: {}, ScrapQuote: {} },
            findBarEpoch: 0,
            suspendedAskBarForFind: false,
            findReplaceBar: tFindBar,
            replaceRow: tReplaceRow,
            btnToggleReplace: tBtnToggle,
            findInput: tFindInput,
            replaceInput: tReplaceInput,
            previewPane: makeSimpleEl('preview-pane', ['hidden']),
            inlinePromptBar: tAskBar,
            inlinePromptInput: tAskInput,
            currentInlinePromptContext: { tabId: 'tab-1', mode: 'ask' },
            askBarFade: { isTyped: () => true, cancel: () => { tFadeCancelCalls++; } },
            cliFilterBar: makeSimpleEl('cli-filter-bar', ['hidden']),
            isPreviewMode: false,
            findMatches: [],
            findSearchedText: null,
            currentMatchIndex: -1,
            ensureFeature: async () => {},
            ensureModalHydrated: async () => tFindBar,
            bindFindReplaceBarOnce: () => {},
            getSearchSeed: () => '',
            togglePreview: async () => {},
            syncFindScopeIndicator: () => {},
            searchMatches: () => {},
            cancelPendingSearch: () => {},
            hideFindMark: () => {},
            clearEditorFindHighlights: () => {},
            clearPreviewFindHighlights: () => {},
            clearFindCountError: () => {},
            isPreviewFindActive: () => false,
            getActiveEditor: () => ({ focus: () => { tFocusOrder.push('editor'); } }),
            followAskBarToActiveTab: () => { tFollowCalls++; },
            closeInlinePromptBar: () => { tCloseAskCalls++; tAskBar.classList.add('hidden'); },
            closeCliFilterBar: () => {}
          };
          vm.runInNewContext(
            appSrc.slice(syncFindStart, syncFindEnd) + '\n' +
            appSrc.slice(closeFindStart, closeFindEnd) + '\n' +
            'this.openFindBar = openFindBar;\nthis.closeFindBar = closeFindBar;',
            typedSandbox
          );

          await typedSandbox.openFindBar(false);
          assert.strictEqual(tCloseAskCalls, 0, 'openFindBar suspends typed Ask bar without calling closeInlinePromptBar');
          assert.strictEqual(tFadeCancelCalls, 1, 'openFindBar cancels askBarFade while suspended');
          assert.strictEqual(tAskBar.classList.contains('hidden'), true, 'typed Ask bar is hidden while Find is open (0 overlap)');
          assert.strictEqual(tAskInput.value, 'explain this', 'typed Ask input text is preserved');
          assert.strictEqual(typedSandbox.suspendedAskBarForFind, true, 'suspendedAskBarForFind is set');
          assert.strictEqual(tFocusOrder[tFocusOrder.length - 1], 'findInput', 'Find input receives focus');

          typedSandbox.closeFindBar();
          assert.strictEqual(tFindBar.classList.contains('hidden'), true, 'Find bar is hidden after closeFindBar');
          assert.strictEqual(tAskBar.classList.contains('hidden'), false, 'typed Ask bar is restored after closeFindBar');
          assert.strictEqual(tAskInput.value, 'explain this', 'restored Ask bar retains typed text');
          assert.strictEqual(typedSandbox.suspendedAskBarForFind, false, 'suspendedAskBarForFind is cleared after restore');
          assert.strictEqual(tFollowCalls, 1, 'followAskBarToActiveTab runs on restore');
          assert.strictEqual(tFocusOrder[tFocusOrder.length - 1], 'askInput', 'Ask input receives focus on restore');
        }
      }

      // 25b. CLI Command Bar: toggleCliFilterPreview(), openCommandBar(), closeCliFilterBar(), and AI auto-expand
      {
        const llmBarsSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_llm_bars.js'), 'utf8');
        const cliSyncStart = llmBarsSrc.indexOf('  function syncCliFilterPreviewExpanded() {');
        const cliSyncEnd = llmBarsSrc.indexOf('  function positionCliBar(editor) {', cliSyncStart);
        assert.ok(cliSyncStart !== -1 && cliSyncEnd !== -1, 'should locate syncCliFilterPreviewExpanded and toggleCliFilterPreview in deferred_llm_bars.js');

        const openCmdStart = llmBarsSrc.indexOf('  function openCommandBar(mode) {');
        const openCmdEnd = llmBarsSrc.indexOf('  let activeCliReqId = null;', openCmdStart);
        assert.ok(openCmdStart !== -1 && openCmdEnd !== -1, 'should locate openCommandBar in deferred_llm_bars.js');

        const closeCliStart = llmBarsSrc.indexOf('  function closeCliFilterBar() {');
        const closeCliEnd = llmBarsSrc.indexOf('  // An API key belongs to the provider', closeCliStart);
        assert.ok(closeCliStart !== -1 && closeCliEnd !== -1, 'should locate closeCliFilterBar in deferred_llm_bars.js');

        const genAiStart = llmBarsSrc.indexOf('  async function generateAiCliCommand() {');
        const genAiEnd = llmBarsSrc.indexOf('  async function executeCliFilter(', genAiStart);
        assert.ok(genAiStart !== -1 && genAiEnd !== -1, 'should locate generateAiCliCommand in deferred_llm_bars.js');

        const cliFilterBar = makeSimpleEl('cli-filter-bar', ['hidden']);
        const cliFilterPreview = makeSimpleEl('cli-filter-preview', ['hidden']);
        const btnCliFilterExpand = makeSimpleEl('btn-cli-filter-expand', [], { 'aria-expanded': 'false', 'aria-controls': 'cli-filter-preview' });
        const cliFilterInput = makeSimpleEl('cli-filter-input');
        const findReplaceBar = makeSimpleEl('find-replace-bar', ['hidden']);
        const editor = makeSimpleEl('editor');

        const aiCliCallbacks = new Map();
        const fakeWin = {
          __aiCliGenCallbacks: aiCliCallbacks,
          backend: {
            generateCliCommandAsync: (reqId) => {
              const cb = aiCliCallbacks.get(reqId);
              if (cb) {
                cb('awk "{print $1}" | sort | uniq -c | sort -rn | head -n 20 | sed "s/^ *//" | tr "a-z" "A-Z"', '', { isSafe: true });
              }
            }
          }
        };

        const cliSandbox = {
          window: fakeWin,
          config: { text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' }, cli: {} },
          cliFilterBar,
          cliFilterBarBound: true,
          cliFilterPreview,
          btnCliFilterExpand,
          cliFilterInput,
          findReplaceBar,
          ensureCliFilterBarHydrated: async () => true,
          cliBadgeVerdict: '',
          isAiCliMode: false,
          isCliFilterRunning: false,
          isAiCliGenerating: false,
          activeAiCliGenReqId: null,
          cliBarFade: { reset: () => {}, cancel: () => {} },
          cliFilterBarA11y: { rememberOpener: () => {}, restoreFocus: () => {} },
          barVoice: { refresh: () => {}, cancel: () => {} },
          clearGhostText: () => {},
          getActiveEditor: () => editor,
          getActiveTab: () => ({ path: 'notes/demo.md' }),
          readCommandBarMode: () => 'cli',
          setCliMode: (wantAi) => { cliSandbox.isAiCliMode = !!wantAi; },
          refreshCommandPresets: () => {},
          isAskBarOpen: () => false,
          askBarHoldsText: () => false,
          closeInlinePromptBar: () => {},
          closeFindBar: () => {},
          positionCliBar: () => {},
          updateCliFilterPreview: (overrideText) => {
            cliFilterPreview.textContent = overrideText !== undefined ? overrideText : cliFilterInput.value;
          },
          updateCliFilterBarModeUI: () => {},
          cancelActiveCliFilter: () => {},
          resetCliFilterUI: () => { cliSandbox.isAiCliGenerating = false; },
          genReqId: () => 'aicli_test_1',
          borrowedApiKey: () => '',
          preparePromptWithPiiMaskAsync: async (p) => ({ prompt: p, mappings: [], cancelled: false }),
          showMessage: () => {},
          t: (k) => k,
          goErr: (e) => String(e || '')
        };
        cliSandbox.S = cliSandbox;

        vm.runInNewContext(
          llmBarsSrc.slice(cliSyncStart, cliSyncEnd) + '\n' +
          llmBarsSrc.slice(openCmdStart, openCmdEnd) + '\n' +
          llmBarsSrc.slice(closeCliStart, closeCliEnd) + '\n' +
          llmBarsSrc.slice(genAiStart, genAiEnd) + '\n' +
          'this.toggleCliFilterPreview = toggleCliFilterPreview;\n' +
          'this.openCommandBar = openCommandBar;\n' +
          'this.closeCliFilterBar = closeCliFilterBar;\n' +
          'this.generateAiCliCommand = generateAiCliCommand;',
          cliSandbox
        );

        // openCommandBar() resets preview hidden & aria-expanded="false"
        cliFilterPreview.classList.remove('hidden');
        btnCliFilterExpand.setAttribute('aria-expanded', 'true');
        await cliSandbox.openCommandBar('cli');
        assert.strictEqual(cliFilterPreview.classList.contains('hidden'), true, 'openCommandBar() hides #cli-filter-preview');
        assert.strictEqual(btnCliFilterExpand.getAttribute('aria-expanded'), 'false', 'openCommandBar() sets aria-expanded="false"');

        // toggleCliFilterPreview() expands and collapses
        cliFilterInput.value = 'sort -u';
        cliSandbox.toggleCliFilterPreview();
        assert.strictEqual(cliFilterPreview.classList.contains('hidden'), false, 'toggleCliFilterPreview() expands #cli-filter-preview');
        assert.strictEqual(btnCliFilterExpand.getAttribute('aria-expanded'), 'true', 'toggleCliFilterPreview() sets aria-expanded="true" on expand');

        cliSandbox.toggleCliFilterPreview();
        assert.strictEqual(cliFilterPreview.classList.contains('hidden'), true, 'toggleCliFilterPreview() collapses #cli-filter-preview');
        assert.strictEqual(btnCliFilterExpand.getAttribute('aria-expanded'), 'false', 'toggleCliFilterPreview() sets aria-expanded="false" on collapse');

        // AI command auto-expand for long command sets aria-expanded="true"
        cliFilterInput.value = 'count unique words';
        await cliSandbox.generateAiCliCommand();
        assert.strictEqual(cliFilterPreview.classList.contains('hidden'), false, 'AI long command auto-expands #cli-filter-preview');
        assert.strictEqual(btnCliFilterExpand.getAttribute('aria-expanded'), 'true', 'AI auto-expand sets aria-expanded="true"');

        // closeCliFilterBar() collapses preview and resets aria-expanded="false"
        cliSandbox.closeCliFilterBar();
        assert.strictEqual(cliFilterPreview.classList.contains('hidden'), true, 'closeCliFilterBar() hides #cli-filter-preview');
        assert.strictEqual(btnCliFilterExpand.getAttribute('aria-expanded'), 'false', 'closeCliFilterBar() sets aria-expanded="false"');
      }

      // 25c. Shared floatingBarCoordinator: Find/Ask/Command suspension, restoration, mutual exclusion, and background completion
      {
        const llmBarsSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_llm_bars.js'), 'utf8');

        const reopenErrStart = appSrc.indexOf('  function reopenCliFilterAfterError(verdict, cmdStr) {');
        const reopenErrEnd = appSrc.indexOf('  function scrollEditorAndSyncGutter(', reopenErrStart);
        assert.ok(reopenErrStart !== -1 && reopenErrEnd !== -1, 'should locate reopenCliFilterAfterError in app.js');

        const openFindStart = appSrc.indexOf('  function syncReplaceRowExpanded() {');
        const openFindEnd = appSrc.indexOf('  function clearFindCountError() {', openFindStart);
        const closeFindStart = appSrc.indexOf('  function closeFindBar() {');
        const closeFindEnd = appSrc.indexOf('  async function toggleReplaceRow() {', closeFindStart);

        const isAskOpenStart = llmBarsSrc.indexOf('  function isAskBarOpen() {');
        const isAskOpenEnd = llmBarsSrc.indexOf('  function makeAskBarFade() {', isAskOpenStart);
        const openAskStart = llmBarsSrc.indexOf('  function openInlinePromptBarSync(opts) {');
        const openAskEnd = llmBarsSrc.indexOf('  function syncInlinePromptBadgeA11y() {', openAskStart);
        const activeWorkStart = llmBarsSrc.indexOf('  function cliBarHasActiveWork() {');
        const activeWorkEnd = llmBarsSrc.indexOf('  function askDestination(', activeWorkStart);
        const closeAskStart = llmBarsSrc.indexOf('  function closeInlinePromptBar() {');
        const closeAskEnd = llmBarsSrc.indexOf('  async function executeInlinePromptQuery(', closeAskStart);
        const cliSyncStart = llmBarsSrc.indexOf('  function syncCliFilterPreviewExpanded() {');
        const cliSyncEnd = llmBarsSrc.indexOf('  function positionCliBar(editor) {', cliSyncStart);
        const openCmdStart = llmBarsSrc.indexOf('  function openCommandBar(mode) {');
        const openCmdEnd = llmBarsSrc.indexOf('  let activeCliReqId = null;', openCmdStart);
        const resetCliStart = llmBarsSrc.indexOf('  function resetCliFilterUI() {');
        const resetCliEnd = llmBarsSrc.indexOf('  makeCliBarFade();', resetCliStart);
        const closeCliStart = llmBarsSrc.indexOf('  function closeCliFilterBar() {');
        const closeCliEnd = llmBarsSrc.indexOf('  // An API key belongs to the provider', closeCliStart);
        const genAiStart = llmBarsSrc.indexOf('  async function generateAiCliCommand() {');
        const genAiEnd = llmBarsSrc.indexOf('  function bindCliFilterInputListeners() {', genAiStart);
        const regHooksStart = llmBarsSrc.indexOf('  function createFloatingBarCoordinator() {');
        const regHooksEnd = llmBarsSrc.indexOf('\n  return {\n      finishLlmTask', regHooksStart);

        assert.ok(
          isAskOpenStart !== -1 && openAskStart !== -1 && activeWorkStart !== -1 &&
          closeAskStart !== -1 && resetCliStart !== -1 && genAiStart !== -1 && regHooksStart !== -1 && regHooksEnd !== -1,
          'should locate all floating-bar coordinator slices in deferred_llm_bars.js'
        );

        function makeCoordinatorHarness() {
          const findBar = makeSimpleEl('find-replace-bar', ['hidden']);
          const replaceRow = makeSimpleEl('replace-row', ['hidden']);
          const btnToggleReplace = makeSimpleEl('btn-toggle-replace', [], { 'aria-expanded': 'false', 'aria-controls': 'replace-row' });
          const findInput = makeSimpleEl('find-input');
          const replaceInput = makeSimpleEl('replace-input');
          const askBar = makeSimpleEl('inline-prompt-bar', ['hidden']);
          const askInput = makeSimpleEl('inline-prompt-input');
          const cliBar = makeSimpleEl('cli-filter-bar', ['hidden']);
          const cliInput = makeSimpleEl('cli-filter-input');
          const cliPreview = makeSimpleEl('cli-filter-preview', ['hidden']);
          const btnCliExpand = makeSimpleEl('btn-cli-filter-expand', [], { 'aria-expanded': 'false', 'aria-controls': 'cli-filter-preview' });
          const editor = makeSimpleEl('editor');
          editor.value = 'hello world';
          editor.selectionStart = 0;
          editor.selectionEnd = 5;
          editor.setSelectionRange = (s, e) => { editor.selectionStart = s; editor.selectionEnd = e; };
          findBar.contains = (el) => el === findInput || el === replaceInput || el === findBar;

          const focusLog = [];
          const doc = { activeElement: editor };
          const trackFocus = (el, name) => {
            el.focus = function () {
              this.focused = true;
              doc.activeElement = el;
              focusLog.push(name);
            };
          };
          trackFocus(findInput, 'findInput');
          trackFocus(replaceInput, 'replaceInput');
          trackFocus(askInput, 'askInput');
          trackFocus(cliInput, 'cliInput');
          trackFocus(editor, 'editor');

          const bottomLayoutEvents = [];
          const messages = [];
          const cancelCalls = [];
          const cliCallbacks = new Map();
          const aiCliCallbacks = new Map();
          let followAskCalls = 0;
          let positionCliCalls = 0;
          let voiceBusyAsk = false;
          let voiceBusyCmd = false;
          let voiceCancelCalls = [];
          let cliFadeCancelCalls = 0;
          let askFadeCancelCalls = 0;
          let pendingCliResolve = null;
          let pendingAiCliResolve = null;

          const win = {
            FindReplaceEngine: {},
            ScrapQuote: {},
            ChromeOverlay: {
              bottomLayout: {
                notifyClose: (id) => bottomLayoutEvents.push(['notifyClose', id]),
                recalculate: () => bottomLayoutEvents.push(['recalculate'])
              }
            },
            __cliCallbacks: cliCallbacks,
            __aiCliGenCallbacks: aiCliCallbacks,
            backend: {
              cancelCommandFilter: (id) => cancelCalls.push(id),
              runCommandFilterAsync: (id) => {
                pendingCliResolve = (res, err) => {
                  const cb = cliCallbacks.get(id);
                  cliCallbacks.delete(id);
                  if (cb) cb(res, err);
                };
                return Promise.resolve({ allowed: true });
              },
              generateCliCommandAsync: (id) => {
                pendingAiCliResolve = (cmd, err, val) => {
                  const cb = aiCliCallbacks.get(id);
                  aiCliCallbacks.delete(id);
                  if (cb) cb(cmd, err, val);
                };
              }
            }
          };

          const sandbox = {
            window: win,
            document: doc,
            localStorage: { getItem: () => null, setItem: () => {} },
            Date,
            findBarEpoch: 0,
            suspendedAskBarForFind: false,
            findReplaceBar: findBar,
            replaceRow,
            btnToggleReplace,
            findInput,
            replaceInput,
            previewPane: makeSimpleEl('preview-pane', ['hidden']),
            inlinePromptBar: askBar,
            inlinePromptInput: askInput,
            inlinePromptTarget: makeSimpleEl('inline-prompt-target'),
            inlinePromptHint: makeSimpleEl('inline-prompt-hint'),
            inlinePromptDiagramSetup: makeSimpleEl('inline-prompt-diagram-setup', ['hidden']),
            inlinePromptDiagramScope: makeSimpleEl('inline-prompt-diagram-scope', ['hidden']),
            inlinePromptBarBound: true,
            inlinePromptBarA11y: null,
            currentInlinePromptContext: null,
            askErrorShown: false,
            askConsentShown: false,
            askDraft: null,
            ASK_DRAFT_MS: 600000,
            askBarFade: {
              isTyped: () => String(askInput.value || '').trim() !== '',
              reset: () => {},
              cancel: () => { askFadeCancelCalls++; },
              markTyped: () => {}
            },
            cliFilterBar: cliBar,
            cliFilterInput: cliInput,
            cliFilterPreview: cliPreview,
            btnCliFilterExpand: btnCliExpand,
            cliFilterBarBound: true,
            cliFilterBarA11y: null,
            cliBadgeVerdict: '',
            isAiCliMode: false,
            isCliFilterRunning: false,
            isAiCliGenerating: false,
            activeCliReqId: null,
            activeAiCliGenReqId: null,
            cliBarFade: {
              isTyped: () => String(cliInput.value || '').trim() !== '',
              reset: () => {},
              cancel: () => { cliFadeCancelCalls++; },
              markTyped: () => {}
            },
            barVoice: {
              busy: (kind) => (kind === 'ask' ? voiceBusyAsk : voiceBusyCmd),
              refresh: () => {},
              cancel: (kind) => { voiceCancelCalls.push(kind); }
            },
            config: {
              general: { language: 'en' },
              text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
              cli: { openResultInNewTab: false, resultPlacement: 'replace', openErrorInNewTab: false }
            },
            liteDownloading: false,
            diagramModelInstalled: true,
            isPreviewMode: false,
            findMatches: [],
            findSearchedText: null,
            currentMatchIndex: -1,
            ensureFeature: async () => {},
            ensureModalHydrated: async () => findBar,
            bindFindReplaceBarOnce: () => {},
            ensureCliFilterBarHydrated: async () => cliBar,
            getSearchSeed: () => '',
            togglePreview: async () => {},
            syncFindScopeIndicator: () => {},
            searchMatches: () => {},
            cancelPendingSearch: () => {},
            hideFindMark: () => {},
            clearEditorFindHighlights: () => {},
            clearPreviewFindHighlights: () => {},
            clearFindCountError: () => {},
            isPreviewFindActive: () => false,
            getActiveEditor: () => editor,
            getActiveTab: () => ({ id: 'tab-1', path: 'notes/demo.md', content: editor.value }),
            getTab: () => ({ id: 'tab-1', path: 'notes/demo.md', content: editor.value }),
            getTabIdForEditor: () => 'tab-1',
            editorForTab: () => editor,
            followAskBarToActiveTab: () => { followAskCalls++; },
            positionCliBar: () => { positionCliCalls++; win.ChromeOverlay.bottomLayout.recalculate(); },
            dockPanelBar: () => { win.ChromeOverlay.bottomLayout.recalculate(); },
            clearGhostText: () => {},
            syncInlineDiagramToggleUi: () => {},
            syncInlinePromptBadgeA11y: () => {},
            syncInlinePromptDiagramState: () => {},
            setInlineLiteInstallUi: () => {},
            setInlinePromptError: () => {},
            setInlinePromptConsent: () => {},
            refreshInlinePromptSuggestions: () => {},
            isLlmConfigured: () => true,
            resolveAskTarget: (text, s, e) => ({ kind: 'selection', text: text.slice(s, e), start: s, end: e }),
            askInsertPos: (_t, _target, e) => e,
            askTargetLabel: () => 'selection',
            askBarOutdated: () => false,
            readCommandBarMode: () => 'cli',
            setCliMode: (wantAi) => { sandbox.isAiCliMode = !!wantAi; },
            refreshCommandPresets: () => {},
            updateCliFilterBarModeUI: () => {},
            updateCliFilterPreview: (overrideText) => {
              cliPreview.textContent = overrideText !== undefined ? overrideText : cliInput.value;
            },
            genReqId: (p) => p + '1',
            borrowedApiKey: () => '',
            preparePromptWithPiiMaskAsync: async (p) => ({ prompt: p, mappings: [], cancelled: false }),
            insertTextWithUndo: (text, targetEd) => {
              const ed = targetEd || editor;
              // Mirror app.js insertTextWithUndo focusing editor during execCommand
              ed.focus();
              ed.value = ed.value.slice(0, ed.selectionStart) + text + ed.value.slice(ed.selectionEnd);
            },
            flashGhostDiff: () => {},
            onEditorInput: () => {},
            getFormattedDateTime: () => '2026-12-23',
            createTab: (title, content) => ({ id: 'tab-new', title, content }),
            selectTab: () => {},
            showMessage: (msg) => messages.push(msg),
            t: (k) => k,
            goErr: (e) => String(e || '')
          };
          sandbox.S = sandbox;

          const code = [
            appSrc.slice(reopenErrStart, reopenErrEnd),
            appSrc.slice(openFindStart, openFindEnd),
            appSrc.slice(closeFindStart, closeFindEnd),
            llmBarsSrc.slice(isAskOpenStart, isAskOpenEnd),
            llmBarsSrc.slice(openAskStart, openAskEnd),
            llmBarsSrc.slice(activeWorkStart, activeWorkEnd),
            llmBarsSrc.slice(closeAskStart, closeAskEnd),
            llmBarsSrc.slice(cliSyncStart, cliSyncEnd),
            llmBarsSrc.slice(openCmdStart, openCmdEnd),
            llmBarsSrc.slice(resetCliStart, resetCliEnd),
            llmBarsSrc.slice(closeCliStart, closeCliEnd),
            llmBarsSrc.slice(genAiStart, genAiEnd),
            llmBarsSrc.slice(regHooksStart, regHooksEnd),
            'this.floatingBarCoordinator = floatingBarCoordinator;',
            'this.openFindBar = openFindBar;',
            'this.closeFindBar = closeFindBar;',
            'this.openInlinePromptBarSync = openInlinePromptBarSync;',
            'this.closeInlinePromptBar = closeInlinePromptBar;',
            'this.openCommandBar = openCommandBar;',
            'this.closeCliFilterBar = closeCliFilterBar;',
            'this.generateAiCliCommand = generateAiCliCommand;',
            'this.executeCliFilter = executeCliFilter;',
            'this.reopenCliFilterAfterError = reopenCliFilterAfterError;',
            'this.setCliRunning = (v, id) => { isCliFilterRunning = !!v; activeCliReqId = id || null; };',
            'this.setAiGenerating = (v, id) => { isAiCliGenerating = !!v; activeAiCliGenReqId = id || null; };',
            'this.getCliRunning = () => isCliFilterRunning;',
            'this.getAiGenerating = () => isAiCliGenerating;',
            'this.setAskErrorShown = (v) => { askErrorShown = !!v; };',
            'this.setAskConsentShown = (v) => { askConsentShown = !!v; };'
          ].join('\n');
          vm.runInNewContext(code, sandbox);

          return {
            sandbox, findBar, findInput, askBar, askInput, cliBar, cliInput, cliPreview, editor,
            doc, focusLog, bottomLayoutEvents, messages, cancelCalls, voiceCancelCalls,
            cliCallbacks, aiCliCallbacks,
            getFollowAskCalls: () => followAskCalls,
            getPositionCliCalls: () => positionCliCalls,
            getCliFadeCancelCalls: () => cliFadeCancelCalls,
            getAskFadeCancelCalls: () => askFadeCancelCalls,
            setVoiceBusyAsk: (v) => { voiceBusyAsk = !!v; },
            setVoiceBusyCmd: (v) => { voiceBusyCmd = !!v; },
            resolveCli: (res, err) => pendingCliResolve && pendingCliResolve(res, err),
            resolveAiCli: (cmd, err, val) => pendingAiCliResolve && pendingAiCliResolve(cmd, err, val)
          };
        }

        // 1. Opening Find while Command Bar has typed text suspends it and closing Find restores text, preview, bottomLayout, and focus
        {
          const h = makeCoordinatorHarness();
          await h.sandbox.openCommandBar('cli');
          h.cliInput.value = 'sort -u';
          h.cliPreview.textContent = 'sort -u';
          h.cliPreview.classList.remove('hidden');
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Find hides drafted Command Bar');
          assert.strictEqual(h.findBar.classList.contains('hidden'), false, 'Find is visible');
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), true, 'Command Bar is marked suspended');
          assert.strictEqual(h.cliInput.value, 'sort -u', 'Drafted Command Bar input preserved while suspended');
          assert.strictEqual(h.cliPreview.textContent, 'sort -u', 'Command Bar preview preserved while suspended');
          assert.strictEqual(h.cancelCalls.length, 0, 'Suspending Command Bar never calls cancelCommandFilter');
          assert.ok(h.bottomLayoutEvents.some(([ev, id]) => ev === 'notifyClose' && id === 'cli-filter-bar'), 'Suspending Command Bar notifies bottomLayout');

          h.sandbox.closeFindBar();
          assert.strictEqual(h.findBar.classList.contains('hidden'), true, 'Find is hidden on close');
          assert.strictEqual(h.cliBar.classList.contains('hidden'), false, 'Suspended Command Bar restored on closeFindBar');
          assert.strictEqual(h.cliInput.value, 'sort -u', 'Restored Command Bar retains text');
          assert.strictEqual(h.cliPreview.classList.contains('hidden'), false, 'Restored Command Bar retains preview visibility');
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), false, 'Suspended slot cleared after restore');
          assert.ok(h.getPositionCliCalls() >= 2, 'Restored Command Bar repositions and syncs bottomLayout');
          assert.strictEqual(h.focusLog[h.focusLog.length - 1], 'cliInput', 'Restored Command Bar focuses input');
        }

        // 2. Opening Find while Command Bar has active voice dictation suspends without cancelling barVoice
        {
          const h = makeCoordinatorHarness();
          await h.sandbox.openCommandBar('ai');
          h.setVoiceBusyCmd(true);
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), true, 'Voice-active Command Bar is suspended on Find');
          assert.strictEqual(h.voiceCancelCalls.length, 0, 'Suspending voice-active Command Bar does not cancel barVoice');
          h.sandbox.closeFindBar();
          assert.strictEqual(h.cliBar.classList.contains('hidden'), false, 'Voice-active Command Bar restores on closeFindBar');
        }

        // 3. Opening Ask while Command Bar is running or generating blocks Ask (zero overlap)
        {
          const h = makeCoordinatorHarness();
          await h.sandbox.openCommandBar('cli');
          h.cliInput.value = 'sleep 5';
          h.cliInput.disabled = true;
          h.sandbox.setCliRunning(true, 'cli_run_1');
          h.sandbox.openInlinePromptBarSync();
          assert.strictEqual(h.askBar.classList.contains('hidden'), true, 'Ask bar does not open over running Command Bar');
          assert.strictEqual(h.cliBar.classList.contains('hidden'), false, 'Running Command Bar stays visible');
          assert.strictEqual(h.messages[h.messages.length - 1], 'commandBarHasText', 'Running Command Bar shows commandBarHasText notice');

          h.sandbox.setCliRunning(false, null);
          h.sandbox.setAiGenerating(true, 'aicli_1');
          h.sandbox.openInlinePromptBarSync();
          assert.strictEqual(h.askBar.classList.contains('hidden'), true, 'Ask bar does not open over AI-generating Command Bar');
        }

        // 4. Opening Command Bar while Ask draft is suspended behind Find preserves Ask draft and context
        {
          const h = makeCoordinatorHarness();
          h.sandbox.openInlinePromptBarSync();
          h.askInput.value = 'summarize this section';
          const origCtx = h.sandbox.currentInlinePromptContext;
          assert.ok(origCtx, 'Ask context created');
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('ask'), true, 'Ask draft suspended behind Find');
          assert.strictEqual(h.sandbox.suspendedAskBarForFind, true, 'Legacy suspendedAskBarForFind kept in sync');

          await h.sandbox.openCommandBar('cli');
          assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Command Bar blocked while Ask draft is suspended behind Find');
          assert.strictEqual(h.messages[h.messages.length - 1], 'askBarHasText', 'Blocked Command Bar shows askBarHasText notice');
          assert.strictEqual(h.sandbox.currentInlinePromptContext, origCtx, 'currentInlinePromptContext preserved');
          assert.strictEqual(h.askInput.value, 'summarize this section', 'Suspended Ask draft text preserved');
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('ask'), true, 'Ask remains suspended behind Find');

          h.sandbox.closeFindBar();
          assert.strictEqual(h.askBar.classList.contains('hidden'), false, 'Ask draft restores when Find closes');
          assert.strictEqual(h.askInput.value, 'summarize this section', 'Restored Ask draft retains text');
          assert.ok(h.getFollowAskCalls() >= 1, 'followAskBarToActiveTab runs on Ask restore');
        }

        // 5. Reopening Command Bar while it is suspended behind Find closes Find and preserves input and running state
        {
          const h = makeCoordinatorHarness();
          await h.sandbox.openCommandBar('cli');
          h.cliInput.value = 'jq .items';
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.findBar.classList.contains('hidden'), false, 'Find open over suspended Command Bar');
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), true);

          await h.sandbox.openCommandBar('cli');
          assert.strictEqual(h.findBar.classList.contains('hidden'), true, 'Reopening Command Bar closes Find');
          assert.strictEqual(h.cliBar.classList.contains('hidden'), false, 'Reopening Command Bar restores suspended Command Bar');
          assert.strictEqual(h.cliInput.value, 'jq .items', 'Reopening suspended Command Bar preserves existing input');
          assert.strictEqual(h.focusLog[h.focusLog.length - 1], 'cliInput', 'Reopened Command Bar receives focus');
        }

        // 6. Background CLI run finishing while Find is open applies output, keeps focus in Find, and clears suspended slot
        {
          const h = makeCoordinatorHarness();
          await h.sandbox.openCommandBar('cli');
          h.cliInput.value = 'tr a-z A-Z';
          const execPromise = h.sandbox.executeCliFilter();
          await Promise.resolve();
          assert.strictEqual(h.sandbox.getCliRunning(), true, 'CLI filter is running');

          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.cancelCalls.length, 0, 'Opening Find does not cancel running CLI filter');
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), true, 'Running Command Bar suspended behind Find');
          assert.strictEqual(h.doc.activeElement, h.findInput, 'Focus is in Find input');

          h.resolveCli({ exitCode: 0, output: 'HELLO' }, '');
          await execPromise;
          assert.strictEqual(h.editor.value, 'HELLO world', 'Background CLI filter applied result to editor');
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), false, 'Completed background CLI run clears suspended slot');
          assert.strictEqual(h.doc.activeElement, h.findInput, 'Background CLI completion keeps focus in Find');
          assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Completed Command Bar stays hidden');

          h.sandbox.closeFindBar();
          assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Closing Find does not reopen already-completed Command Bar');
          assert.strictEqual(h.doc.activeElement, h.editor, 'Closing Find focuses editor when suspended Command Bar already finished');
        }

        // 7. Background AI-CLI generation finishing while Find is open updates suspended bar without stealing focus, then appears ready on closeFindBar
        {
          const h = makeCoordinatorHarness();
          await h.sandbox.openCommandBar('ai');
          h.cliInput.value = 'sort unique lines';
          const genPromise = h.sandbox.generateAiCliCommand();
          for (let i = 0; i < 6; i++) await Promise.resolve();
          assert.strictEqual(h.sandbox.getAiGenerating(), true, 'AI CLI generation is in flight');

          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('cmd'), true, 'AI-generating Command Bar suspended behind Find');
          assert.strictEqual(h.aiCliCallbacks.size, 1, 'Suspending Command Bar does not delete __aiCliGenCallbacks');
          assert.strictEqual(h.doc.activeElement, h.findInput, 'Focus is in Find input');

          h.resolveAiCli('sort -u', '', { isSafe: true });
          await genPromise;
          assert.strictEqual(h.sandbox.getAiGenerating(), false, 'AI generation completed');
          assert.strictEqual(h.cliInput.value, 'sort -u', 'Generated command populated into suspended Command Bar');
          assert.strictEqual(h.sandbox.isAiCliMode, false, 'Mode switched to CLI after generation');
          assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Suspended Command Bar stays hidden while Find is open');
          assert.strictEqual(h.doc.activeElement, h.findInput, 'Background AI generation does not steal focus from Find');

          h.sandbox.closeFindBar();
          assert.strictEqual(h.cliBar.classList.contains('hidden'), false, 'Command Bar appears ready when Find closes');
          assert.strictEqual(h.cliInput.value, 'sort -u', 'Restored Command Bar shows generated command');
          assert.strictEqual(h.doc.activeElement, h.cliInput, 'Restored Command Bar focuses input');
        }

        // 8. Ask active work includes askErrorShown, askConsentShown, and barVoice.busy('ask')
        {
          const h = makeCoordinatorHarness();
          h.sandbox.openInlinePromptBarSync();
          h.sandbox.setAskErrorShown(true);
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('ask'), true, 'Ask bar with askErrorShown suspends on Find');
          h.sandbox.closeFindBar();
          assert.strictEqual(h.askBar.classList.contains('hidden'), false, 'Ask bar with askErrorShown restores on closeFindBar');

          h.sandbox.setAskErrorShown(false);
          h.sandbox.setAskConsentShown(true);
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('ask'), true, 'Ask bar with askConsentShown suspends on Find');
          h.sandbox.closeFindBar();
          assert.strictEqual(h.askBar.classList.contains('hidden'), false, 'Ask bar with askConsentShown restores on closeFindBar');

          h.sandbox.setAskConsentShown(false);
          h.setVoiceBusyAsk(true);
          await h.sandbox.openFindBar(false);
          assert.strictEqual(h.sandbox.floatingBarCoordinator.isSuspended('ask'), true, 'Ask bar with active voice suspends on Find');
          assert.strictEqual(h.voiceCancelCalls.length, 0, 'Suspending Ask bar with active voice does not cancel barVoice');
          h.sandbox.closeFindBar();
          assert.strictEqual(h.askBar.classList.contains('hidden'), false, 'Ask bar with active voice restores on closeFindBar');
        }

        console.log('PASS: shared floatingBarCoordinator lifecycle verified for Find, Ask, and Command bars.');

        // 25d. deferredHostState bridge integration: wire app.js and deferred_llm_bars.js through real deferredHostState descriptors (no direct floatingBarCoordinator injection)
        {
          const gsStart = appSrc.indexOf('  const _gs = ');
          const hostStateStart = appSrc.indexOf('  const deferredHostState = Object.defineProperties({}, {', gsStart);
          const hostStateEnd = appSrc.indexOf('\n  });', hostStateStart);
          assert.ok(gsStart !== -1 && hostStateStart !== -1 && hostStateEnd !== -1, 'should locate deferredHostState in app.js');
          const hostStateSrc = appSrc.slice(gsStart, hostStateEnd + '\n  });'.length);

          function makeBridgedCoordinatorHarness() {
            const findBar = makeSimpleEl('find-replace-bar', ['hidden']);
            const replaceRow = makeSimpleEl('replace-row', ['hidden']);
            const btnToggleReplace = makeSimpleEl('btn-toggle-replace', [], { 'aria-expanded': 'false', 'aria-controls': 'replace-row' });
            const findInput = makeSimpleEl('find-input');
            const replaceInput = makeSimpleEl('replace-input');
            const askBar = makeSimpleEl('inline-prompt-bar', ['hidden']);
            const askInput = makeSimpleEl('inline-prompt-input');
            const cliBar = makeSimpleEl('cli-filter-bar', ['hidden']);
            const cliInput = makeSimpleEl('cli-filter-input');
            const cliPreview = makeSimpleEl('cli-filter-preview', ['hidden']);
            const btnCliExpand = makeSimpleEl('btn-cli-filter-expand', [], { 'aria-expanded': 'false', 'aria-controls': 'cli-filter-preview' });
            const editor = makeSimpleEl('editor');
            editor.value = 'hello world';
            editor.selectionStart = 0;
            editor.selectionEnd = 5;
            editor.setSelectionRange = (s, e) => { editor.selectionStart = s; editor.selectionEnd = e; };
            findBar.contains = (el) => el === findInput || el === replaceInput || el === findBar;

            const focusLog = [];
            const doc = { activeElement: editor };
            const trackFocus = (el, name) => {
              el.focus = function () {
                this.focused = true;
                doc.activeElement = el;
                focusLog.push(name);
              };
            };
            trackFocus(findInput, 'findInput');
            trackFocus(replaceInput, 'replaceInput');
            trackFocus(askInput, 'askInput');
            trackFocus(cliInput, 'cliInput');
            trackFocus(editor, 'editor');

            const messages = [];
            const cliCallbacks = new Map();
            let pendingCliResolve = null;

            const win = {
              FindReplaceEngine: {},
              ScrapQuote: {},
              ChromeOverlay: { bottomLayout: { notifyClose: () => {}, recalculate: () => {} } },
              __cliCallbacks: cliCallbacks,
              __aiCliGenCallbacks: new Map(),
              backend: {
                cancelCommandFilter: () => {},
                runCommandFilterAsync: (id) => {
                  pendingCliResolve = (res, err) => {
                    const cb = cliCallbacks.get(id);
                    cliCallbacks.delete(id);
                    if (cb) cb(res, err);
                  };
                  return Promise.resolve({ allowed: true });
                },
                generateCliCommandAsync: () => {}
              }
            };

            const sandbox = {
              window: win,
              document: doc,
              localStorage: { getItem: () => null, setItem: () => {} },
              Date,
              Object,
              Map,
              findBarEpoch: 0,
              replaceRow,
              btnToggleReplace,
              replaceInput,
              previewPane: makeSimpleEl('preview-pane', ['hidden']),
              inlinePromptTarget: makeSimpleEl('inline-prompt-target'),
              inlinePromptHint: makeSimpleEl('inline-prompt-hint'),
              inlinePromptDiagramSetup: makeSimpleEl('inline-prompt-diagram-setup', ['hidden']),
              inlinePromptDiagramScope: makeSimpleEl('inline-prompt-diagram-scope', ['hidden']),
              inlinePromptBarBound: true,
              inlinePromptBarA11y: null,
              askErrorShown: false,
              askConsentShown: false,
              askDraft: null,
              ASK_DRAFT_MS: 600000,
              btnCliFilterExpand: btnCliExpand,
              cliFilterBarBound: true,
              cliFilterBarA11y: null,
              isCliFilterRunning: false,
              isAiCliGenerating: false,
              activeCliReqId: null,
              activeAiCliGenReqId: null,
              barVoice: { busy: () => false, refresh: () => {}, cancel: () => {} },
              config: {
                general: { language: 'en' },
                text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest', apiKey: '' },
                cli: { openResultInNewTab: false, resultPlacement: 'replace', openErrorInNewTab: false }
              },
              liteDownloading: false,
              diagramModelInstalled: true,
              isPreviewMode: false,
              findMatches: [],
              findSearchedText: null,
              currentMatchIndex: -1,
              ensureFeature: async () => {},
              ensureModalHydrated: async () => findBar,
              bindFindReplaceBarOnce: () => {},
              ensureCliFilterBarHydrated: async () => cliBar,
              getSearchSeed: () => '',
              togglePreview: async () => {},
              syncFindScopeIndicator: () => {},
              searchMatches: () => {},
              cancelPendingSearch: () => {},
              hideFindMark: () => {},
              clearEditorFindHighlights: () => {},
              clearPreviewFindHighlights: () => {},
              clearFindCountError: () => {},
              isPreviewFindActive: () => false,
              getActiveEditor: () => editor,
              getActiveTab: () => ({ id: 'tab-1', path: 'notes/demo.md', content: editor.value }),
              getTab: () => ({ id: 'tab-1', path: 'notes/demo.md', content: editor.value }),
              getTabIdForEditor: () => 'tab-1',
              editorForTab: () => editor,
              followAskBarToActiveTab: () => {},
              positionCliBar: () => { win.ChromeOverlay.bottomLayout.recalculate(); },
              dockPanelBar: () => { win.ChromeOverlay.bottomLayout.recalculate(); },
              clearGhostText: () => {},
              syncInlineDiagramToggleUi: () => {},
              syncInlinePromptBadgeA11y: () => {},
              syncInlinePromptDiagramState: () => {},
              setInlineLiteInstallUi: () => {},
              setInlinePromptError: () => {},
              setInlinePromptConsent: () => {},
              refreshInlinePromptSuggestions: () => {},
              isLlmConfigured: () => true,
              resolveAskTarget: (text, s, e) => ({ kind: 'selection', text: text.slice(s, e), start: s, end: e }),
              askInsertPos: (_t, _target, e) => e,
              askTargetLabel: () => 'selection',
              askBarOutdated: () => false,
              readCommandBarMode: () => 'cli',
              refreshCommandPresets: () => {},
              updateCliFilterBarModeUI: () => {},
              updateCliFilterPreview: (overrideText) => {
                cliPreview.textContent = overrideText !== undefined ? overrideText : cliInput.value;
              },
              genReqId: (p) => p + '1',
              borrowedApiKey: () => '',
              preparePromptWithPiiMaskAsync: async (p) => ({ prompt: p, mappings: [], cancelled: false }),
              insertTextWithUndo: (text, targetEd) => {
                const ed = targetEd || editor;
                ed.focus();
                ed.value = ed.value.slice(0, ed.selectionStart) + text + ed.value.slice(ed.selectionEnd);
              },
              flashGhostDiff: () => {},
              onEditorInput: () => {},
              getFormattedDateTime: () => '2026-12-23',
              createTab: (title, content) => ({ id: 'tab-new', title, content }),
              selectTab: () => {},
              showMessage: (msg) => messages.push(msg),
              t: (k) => k,
              goErr: (e) => String(e || ''),
              __initRefs: {
                findBar, findInput, askBar, askInput, cliBar, cliInput, cliPreview,
                askBarFade: {
                  isTyped: () => String(askInput.value || '').trim() !== '',
                  reset: () => {}, cancel: () => {}, markTyped: () => {}
                },
                cliBarFade: {
                  isTyped: () => String(cliInput.value || '').trim() !== '',
                  reset: () => {}, cancel: () => {}, markTyped: () => {}
                }
              }
            };

            // Outer app.js lexical bindings bridged via real deferredHostState descriptors,
            // and inner deferred_llm_bars.js closure reading/writing only through H.state (S).
            const bridgedCode = [
              'let floatingBarCoordinator = null;',
              'let findReplaceBar = __initRefs.findBar;',
              'let findInput = __initRefs.findInput;',
              'let inlinePromptBar = __initRefs.askBar;',
              'let inlinePromptInput = __initRefs.askInput;',
              'let currentInlinePromptContext = null;',
              'let suspendedAskBarForFind = false;',
              'let askBarFade = __initRefs.askBarFade;',
              'let cliFilterBar = __initRefs.cliBar;',
              'let cliFilterInput = __initRefs.cliInput;',
              'let cliFilterPreview = __initRefs.cliPreview;',
              'let cliBadgeVerdict = "";',
              'let isAiCliMode = false;',
              'let cliBarFade = __initRefs.cliBarFade;',
              'function setCliMode(wantAi) { isAiCliMode = !!wantAi; }',
              'let resetCliFilterUI = () => {};',
              'let closeInlinePromptBar = () => {};',
              'let closeCliFilterBar = () => {};',
              hostStateSrc,
              appSrc.slice(reopenErrStart, reopenErrEnd),
              appSrc.slice(openFindStart, openFindEnd),
              appSrc.slice(closeFindStart, closeFindEnd),
              'const deferredMod = (function(H) {',
              '  const S = H.state;',
              llmBarsSrc.slice(isAskOpenStart, isAskOpenEnd),
              llmBarsSrc.slice(openAskStart, openAskEnd),
              llmBarsSrc.slice(activeWorkStart, activeWorkEnd),
              llmBarsSrc.slice(closeAskStart, closeAskEnd),
              llmBarsSrc.slice(cliSyncStart, cliSyncEnd),
              llmBarsSrc.slice(openCmdStart, openCmdEnd),
              llmBarsSrc.slice(resetCliStart, resetCliEnd),
              llmBarsSrc.slice(closeCliStart, closeCliEnd),
              llmBarsSrc.slice(genAiStart, genAiEnd),
              llmBarsSrc.slice(regHooksStart, regHooksEnd),
              '  return { openInlinePromptBarSync, closeInlinePromptBar, openCommandBar, closeCliFilterBar, resetCliFilterUI, executeCliFilter };',
              '})({ state: deferredHostState });',
              'resetCliFilterUI = deferredMod.resetCliFilterUI;',
              'closeInlinePromptBar = deferredMod.closeInlinePromptBar;',
              'closeCliFilterBar = deferredMod.closeCliFilterBar;',
              'this.getHostCoordinator = () => floatingBarCoordinator;',
              'this.deferredHostState = deferredHostState;',
              'this.openFindBar = openFindBar;',
              'this.closeFindBar = closeFindBar;',
              'this.reopenCliFilterAfterError = reopenCliFilterAfterError;',
              'this.openInlinePromptBar = deferredMod.openInlinePromptBarSync;',
              'this.openCommandBar = deferredMod.openCommandBar;',
              'this.executeCliFilter = deferredMod.executeCliFilter;'
            ].join('\n');

            vm.runInNewContext(bridgedCode, sandbox);
            return {
              sandbox, findBar, findInput, askBar, askInput, cliBar, cliInput, editor, doc, focusLog, messages,
              resolveCli: (res, err) => pendingCliResolve && pendingCliResolve(res, err)
            };
          }

          // 25d-1. deferredHostState bridges S.floatingBarCoordinator into app.js lexical binding and exposes S.findInput
          {
            const h = makeBridgedCoordinatorHarness();
            const hostCoord = h.sandbox.getHostCoordinator();
            assert.ok(hostCoord && typeof hostCoord.prepareOpenFind === 'function', 'app.js lexical floatingBarCoordinator must be populated via deferredHostState setter');
            assert.strictEqual(h.sandbox.deferredHostState.floatingBarCoordinator, hostCoord, 'deferredHostState.floatingBarCoordinator getter must return live coordinator');
            assert.strictEqual(h.sandbox.deferredHostState.findInput, h.findInput, 'deferredHostState.findInput getter must return live #find-input');

            // Ask draft -> Find -> Command must stay mutually exclusive (#inline-prompt-bar and #cli-filter-bar never overlap)
            h.sandbox.openInlinePromptBar();
            h.askInput.value = 'summarize this note';
            await h.sandbox.openFindBar(false);
            assert.strictEqual(hostCoord.isSuspended('ask'), true, 'openFindBar must suspend Ask via bridged coordinator');
            assert.strictEqual(h.askBar.classList.contains('hidden'), true, 'Ask bar hidden while Find is open');
            assert.strictEqual(h.findBar.classList.contains('hidden'), false, 'Find bar visible');

            await h.sandbox.openCommandBar('cli');
            assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Command bar must stay hidden when Ask draft is suspended');
            assert.strictEqual(h.askBar.classList.contains('hidden'), true, 'Ask bar stays hidden while Find is open');
            assert.strictEqual(h.messages[h.messages.length - 1], 'askBarHasText', 'Blocked Command bar shows askBarHasText');

            h.sandbox.closeFindBar();
            assert.strictEqual(h.findBar.classList.contains('hidden'), true, 'Find closes cleanly');
            assert.strictEqual(h.askBar.classList.contains('hidden'), false, 'Ask restores when Find closes');
            assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Command bar remains hidden after Ask restores');
            assert.strictEqual(h.askInput.value, 'summarize this note', 'Ask draft preserved across bridged suspend/restore');
          }

          // 25d-2. Command draft -> Find -> reopenCliFilterAfterError stays hidden behind Find -> closeFindBar restores Command
          {
            const h = makeBridgedCoordinatorHarness();
            const hostCoord = h.sandbox.getHostCoordinator();
            await h.sandbox.openCommandBar('cli');
            h.cliInput.value = 'sort -u';
            await h.sandbox.openFindBar(false);
            assert.strictEqual(hostCoord.isSuspended('cmd'), true, 'openFindBar must suspend Command via bridged coordinator');
            assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Command bar hidden while Find is open');

            h.sandbox.reopenCliFilterAfterError('safe', 'sort -u');
            assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'reopenCliFilterAfterError must see bridged isSuspended("cmd") === true and keep Command hidden behind Find');
            assert.strictEqual(h.cliInput.value, 'sort -u', 'reopenCliFilterAfterError preserves command text while suspended');

            h.sandbox.closeFindBar();
            assert.strictEqual(h.cliBar.classList.contains('hidden'), false, 'closeFindBar restores suspended Command bar via bridged coordinator');
            assert.strictEqual(h.cliInput.value, 'sort -u', 'Restored Command bar keeps draft intact');
          }

          // 25d-3. Suspended Command finishing while Find is open refocuses #find-input through deferredHostState.findInput
          {
            const h = makeBridgedCoordinatorHarness();
            const hostCoord = h.sandbox.getHostCoordinator();
            await h.sandbox.openCommandBar('cli');
            h.cliInput.value = 'tr a-z A-Z';
            const execPromise = h.sandbox.executeCliFilter();
            await Promise.resolve();
            await h.sandbox.openFindBar(false);
            assert.strictEqual(hostCoord.isSuspended('cmd'), true, 'Running Command bar suspended behind Find');
            assert.strictEqual(h.doc.activeElement, h.findInput, 'Focus starts in #find-input');

            h.resolveCli({ exitCode: 0, output: 'HELLO' }, '');
            await execPromise;
            assert.strictEqual(hostCoord.isSuspended('cmd'), false, 'Completed Command clears suspended slot');
            assert.strictEqual(h.cliBar.classList.contains('hidden'), true, 'Completed Command stays hidden');
            assert.strictEqual(h.doc.activeElement, h.findInput, 'floatingBarCoordinator.focus("find") must refocus #find-input through deferredHostState.findInput');
          }

          console.log('PASS: deferredHostState bridge integration verified for floatingBarCoordinator and findInput.');
        }
      }

      console.log('PASS: disclosure aria-expanded behavior verified for #btn-toggle-replace and #btn-cli-filter-expand.');
    }

    // Speech settings accessibility: progress bar names/descriptions, EN/JA translation,
    // polite live regions, runtime group label, and quick-install button sizing class.
    {
      const settingsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'settings-modal.html'), 'utf8');
      const styleCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'style.css'), 'utf8')
        + '\n' + fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'modals.css'), 'utf8');

      const progressSpecs = [
        {
          id: 'lite-local-progress',
          i18nKey: 'aiChoiceLiteProgressLabel',
          describedBy: 'lite-local-status',
        },
        {
          id: 'pii-filter-progress',
          i18nKey: 'piiFilterProgressLabel',
          describedBy: 'pii-filter-status',
        },
        {
          id: 'ghost-local-progress',
          i18nKey: 'ghostLocalProgressLabel',
          describedBy: 'ghost-local-status',
        },
        {
          id: 'decision-local-progress',
          i18nKey: 'decisionLocalProgressLabel',
          describedBy: 'decision-local-status',
        },
        {
          id: 'diagram-local-progress',
          i18nKey: 'sykiDiagramInstallProgressLabel',
          describedBy: 'diagram-local-status',
        },
        {
          id: 'speech-model-progress-rt',
          i18nKey: 'speechModelProgressRealtimeLabel',
          describedBy: 'speech-model-status-rt',
        },
        {
          id: 'speech-model-progress-bt',
          i18nKey: 'speechModelProgressBatchLabel',
          describedBy: 'speech-model-status-bt',
        },
        {
          id: 'speech-runtime-progress',
          i18nKey: 'speechRuntimeProgressLabel',
          describedBy: 'speech-runtime-status',
        },
        {
          id: 'speech-addon-progress-diarize',
          i18nKey: 'speechAddonProgressDiarizeLabel',
          describedBy: 'speech-addon-status-diarize',
        },
        {
          id: 'speech-addon-progress-enhance',
          i18nKey: 'speechAddonProgressEnhanceLabel',
          describedBy: 'speech-addon-status-enhance',
        },
        {
          id: 'speech-addon-progress-vad',
          i18nKey: 'speechAddonProgressVadLabel',
          describedBy: 'speech-addon-status-vad',
        },
      ];

      for (const spec of progressSpecs) {
        assert.ok(typeof I18N.en[spec.i18nKey] === 'string' && I18N.en[spec.i18nKey].length > 0, `Missing EN key ${spec.i18nKey}`);
        assert.ok(typeof I18N.ja[spec.i18nKey] === 'string' && I18N.ja[spec.i18nKey].length > 0, `Missing JA key ${spec.i18nKey}`);
        const tagMatch = settingsHtml.match(new RegExp(`<progress\\b[^>]*\\bid="${spec.id}"[^>]*>`));
        assert.ok(tagMatch, `Missing #${spec.id} in frontend/partials/settings-modal.html`);
        const tag = tagMatch[0];
        assert.ok(tag.includes(`aria-label="${I18N.en[spec.i18nKey]}"`), `#${spec.id} must declare static English aria-label`);
        assert.ok(tag.includes(`data-i18n-aria-label="${spec.i18nKey}"`), `#${spec.id} must declare data-i18n-aria-label="${spec.i18nKey}"`);
        assert.ok(tag.includes(`aria-describedby="${spec.describedBy}"`), `#${spec.id} must declare aria-describedby="${spec.describedBy}"`);
      }

      // Generalized scan: every <progress> in frontend/index.html and frontend/partials/*.html
      // must declare a valid accessible name, matching EN/JA I18N keys, and resolvable ARIA ID refs.
      {
        const partialsDir = path.join(FRONTEND_DIR, 'partials');
        const htmlFiles = [
          path.join(FRONTEND_DIR, 'index.html'),
          ...fs.readdirSync(partialsDir)
            .filter((f) => f.endsWith('.html'))
            .sort()
            .map((f) => path.join(partialsDir, f)),
        ];
        let totalProgressCount = 0;
        for (const filePath of htmlFiles) {
          const relPath = path.relative(FRONTEND_DIR, filePath).replace(/\\/g, '/');
          const html = fs.readFileSync(filePath, 'utf8');
          const tags = html.match(/<progress\b[^>]*>/g) || [];
          for (const tag of tags) {
            totalProgressCount += 1;
            const idMatch = tag.match(/\bid="([^"]+)"/);
            const labelId = idMatch ? `#${idMatch[1]}` : '<progress>';
            const ariaLabelMatch = tag.match(/\baria-label="([^"]+)"/);
            const ariaLabelledByMatch = tag.match(/\baria-labelledby="([^"]+)"/);
            const i18nAriaLabelMatch = tag.match(/\bdata-i18n-aria-label="([^"]+)"/);
            const ariaDescribedByMatch = tag.match(/\baria-describedby="([^"]+)"/);

            const hasAriaLabel = Boolean(ariaLabelMatch && ariaLabelMatch[1].trim().length > 0);
            const hasAriaLabelledBy = Boolean(ariaLabelledByMatch && ariaLabelledByMatch[1].trim().length > 0);
            assert.ok(
              hasAriaLabel || hasAriaLabelledBy,
              `${relPath} ${labelId} must declare a non-empty aria-label or aria-labelledby (WCAG 2.2 SC 4.1.2 / F68)`
            );

            if (hasAriaLabelledBy) {
              for (const refId of ariaLabelledByMatch[1].trim().split(/\s+/)) {
                assert.ok(
                  html.includes(`id="${refId}"`),
                  `${relPath} ${labelId} aria-labelledby target #${refId} not found in ${relPath}`
                );
              }
            } else {
              assert.ok(
                i18nAriaLabelMatch && i18nAriaLabelMatch[1].trim().length > 0,
                `${relPath} ${labelId} with aria-label must also declare data-i18n-aria-label`
              );
              const i18nKey = i18nAriaLabelMatch[1].trim();
              assert.ok(
                typeof I18N.en[i18nKey] === 'string' && I18N.en[i18nKey].length > 0,
                `${relPath} ${labelId} missing EN key ${i18nKey}`
              );
              assert.ok(
                typeof I18N.ja[i18nKey] === 'string' && I18N.ja[i18nKey].length > 0,
                `${relPath} ${labelId} missing JA key ${i18nKey}`
              );
              assert.strictEqual(
                ariaLabelMatch[1],
                I18N.en[i18nKey],
                `${relPath} ${labelId} static aria-label must match I18N.en.${i18nKey}`
              );
            }

            if (ariaDescribedByMatch) {
              for (const refId of ariaDescribedByMatch[1].trim().split(/\s+/)) {
                assert.ok(
                  html.includes(`id="${refId}"`),
                  `${relPath} ${labelId} aria-describedby target #${refId} not found in ${relPath}`
                );
              }
            }
          }
        }
        assert.ok(totalProgressCount >= 11, `Expected at least 11 <progress> elements across frontend HTML, found ${totalProgressCount}`);
      }

      // Verify translateDomSubtree localizes all Settings progress bars across EN/JA switches
      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
      const transStart = appSrc.indexOf('  function translateDomSubtree(root, skipTitles) {');
      const transEnd = appSrc.indexOf('\n  let deferredModalI18nPending', transStart);
      assert.ok(transStart > 0 && transEnd > transStart, 'should locate translateDomSubtree in app.js');
      let lang = 'en';
      const transCtx = { t: (k) => tFor(lang)(k) };
      vm.runInNewContext(appSrc.slice(transStart, transEnd) + '\nthis.translateDomSubtree = translateDomSubtree;', transCtx);

      const barEls = progressSpecs.map((spec) => {
        const map = { 'data-i18n-aria-label': spec.i18nKey, 'aria-label': I18N.en[spec.i18nKey] };
        return {
          spec,
          getAttribute: (k) => (k in map ? map[k] : null),
          setAttribute: (k, v) => { map[k] = String(v); },
          querySelectorAll: () => [],
        };
      });
      const fakeRoot = {
        getAttribute: () => null,
        querySelectorAll: (sel) => (sel === '[data-i18n-aria-label]' ? barEls : []),
      };
      lang = 'ja';
      transCtx.translateDomSubtree(fakeRoot, false);
      for (const el of barEls) {
        assert.strictEqual(el.getAttribute('aria-label'), I18N.ja[el.spec.i18nKey], `#${el.spec.id} JA aria-label mismatch`);
      }
      lang = 'en';
      transCtx.translateDomSubtree(fakeRoot, false);
      for (const el of barEls) {
        assert.strictEqual(el.getAttribute('aria-label'), I18N.en[el.spec.i18nKey], `#${el.spec.id} EN aria-label mismatch`);
      }

      // All seven dynamic status/hint/path-validation regions declare polite live-region attributes
      const liveIds = [
        'speech-model-path-result-rt',
        'speech-ready-hint-rt',
        'speech-model-path-result-bt',
        'speech-ready-hint-bt',
        'speech-addon-status-diarize',
        'speech-addon-status-enhance',
        'speech-addon-status-vad',
      ];
      for (const id of liveIds) {
        const match = settingsHtml.match(new RegExp(`<[a-z]+\\b[^>]*\\bid="${id}"[^>]*>`));
        assert.ok(match, `Missing #${id} in frontend/partials/settings-modal.html`);
        const tag = match[0];
        assert.match(tag, /\brole="status"/, `#${id} must declare role="status"`);
        assert.match(tag, /\baria-live="polite"/, `#${id} must declare aria-live="polite"`);
        assert.match(tag, /\baria-atomic="true"/, `#${id} must declare aria-atomic="true"`);
      }

      // Runtime section uses role="group" + aria-labelledby instead of an orphan <label>
      assert.ok(
        !/<label\b[^>]*\bdata-i18n="speechRuntimeLabel"/.test(settingsHtml),
        'speechRuntimeLabel must not use an unassociated <label>'
      );
      assert.match(
        settingsHtml,
        /<div\b[^>]*\bclass="form-group"[^>]*\brole="group"[^>]*\baria-labelledby="speech-runtime-label"[^>]*>\s*<span\b[^>]*\bid="speech-runtime-label"[^>]*\bclass="form-group-label"[^>]*\bdata-i18n="speechRuntimeLabel"[^>]*>/,
        'speech runtime container must use role="group" aria-labelledby="speech-runtime-label" with span.form-group-label'
      );
      assert.match(
        styleCss,
        /\.form-group label,\s*\.form-group \.form-group-label\s*\{/,
        'style.css must share .form-group label styles with .form-group .form-group-label'
      );

      // Quick-install runtime buttons use .btn-secondary.btn-sm without inline sizing overrides
      for (const btnId of ['btn-speech-quick-runtime-rt', 'btn-speech-quick-runtime-bt']) {
        const btnMatch = settingsHtml.match(new RegExp(`<button\\b[^>]*\\bid="${btnId}"[^>]*>`));
        assert.ok(btnMatch, `Missing #${btnId} in frontend/partials/settings-modal.html`);
        const tag = btnMatch[0];
        assert.match(tag, /\bclass="[^"]*\bbtn-secondary\b[^"]*\bbtn-sm\b[^"]*"/, `#${btnId} must include btn-secondary and btn-sm classes`);
        assert.ok(!/\bstyle=/.test(tag), `#${btnId} must not apply inline style overrides`);
      }

      console.log('PASS: speech settings progress names, live regions, runtime group label, and btn-sm classes verified.');
    }

    // Agent loop status badge & stop button ARIA semantics (WCAG 2.2 SC 4.1.3 / SC 4.1.2)
    {
      const indexHtml = readAllFrontendHtml();

      // 1. Markup contract for #pty-loop-badge
      const badgeMatch = indexHtml.match(/<span\b[^>]*\bid="pty-loop-badge"[^>]*>/);
      assert.ok(badgeMatch, 'Missing #pty-loop-badge in frontend/index.html');
      assert.match(badgeMatch[0], /\brole="status"/, '#pty-loop-badge must declare role="status"');
      assert.match(badgeMatch[0], /\baria-live="off"/, '#pty-loop-badge must declare aria-live="off" to avoid duplicate announcements');
      assert.match(badgeMatch[0], /\baria-atomic="true"/, '#pty-loop-badge must declare aria-atomic="true"');

      // 2. Markup contract for #btn-pty-loop-stop and its inner <svg>
      const stopBtnMatch = indexHtml.match(/<button\b[^>]*\bid="btn-pty-loop-stop"[^>]*>([\s\S]*?)<\/button>/);
      assert.ok(stopBtnMatch, 'Missing #btn-pty-loop-stop in frontend/index.html');
      const stopBtnOpen = stopBtnMatch[0].slice(0, stopBtnMatch[0].indexOf('>') + 1);
      assert.match(stopBtnOpen, /\bdata-i18n-title="agentLoopStopTitle"/, '#btn-pty-loop-stop must declare data-i18n-title="agentLoopStopTitle"');
      assert.match(stopBtnOpen, /\bdata-i18n-aria-label="agentLoopStopTitle"/, '#btn-pty-loop-stop must declare data-i18n-aria-label="agentLoopStopTitle"');
      assert.ok(
        stopBtnOpen.includes(`aria-label="${I18N.ja.agentLoopStopTitle}"`) || stopBtnOpen.includes(`aria-label="${I18N.en.agentLoopStopTitle}"`),
        '#btn-pty-loop-stop must declare a matching initial aria-label'
      );
      const stopSvgMatch = stopBtnMatch[1].match(/<svg\b[^>]*>/);
      assert.ok(stopSvgMatch, '#btn-pty-loop-stop must contain an <svg>');
      assert.match(stopSvgMatch[0], /\baria-hidden="true"/, '#btn-pty-loop-stop <svg> must declare aria-hidden="true"');

      // 3. markLiveRegions preserves aria-live="off" on #pty-loop-badge and sets role="status" + aria-atomic="true"
      {
        const makeBadge = (initialLive) => {
          const attrs = {};
          if (initialLive !== undefined) attrs['aria-live'] = initialLive;
          return {
            getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
            setAttribute: (k, v) => { attrs[k] = String(v); },
            hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
          };
        };
        const badgeWithOff = makeBadge('off');
        const docWithOff = {
          documentElement: { lang: 'en' },
          getElementById: (id) => (id === 'pty-loop-badge' ? badgeWithOff : null),
          querySelectorAll: () => [],
        };
        A11y.refresh(docWithOff);
        assert.strictEqual(badgeWithOff.getAttribute('role'), 'status');
        assert.strictEqual(badgeWithOff.getAttribute('aria-atomic'), 'true');
        assert.strictEqual(badgeWithOff.getAttribute('aria-live'), 'off', 'A11y.refresh must preserve aria-live="off" on #pty-loop-badge');

        const badgeBare = makeBadge(undefined);
        const docBare = {
          documentElement: { lang: 'en' },
          getElementById: (id) => (id === 'pty-loop-badge' ? badgeBare : null),
          querySelectorAll: () => [],
        };
        A11y.refresh(docBare);
        assert.strictEqual(badgeBare.getAttribute('role'), 'status');
        assert.strictEqual(badgeBare.getAttribute('aria-atomic'), 'true');
        assert.strictEqual(badgeBare.getAttribute('aria-live'), 'polite', 'A11y.refresh should default #pty-loop-badge aria-live to polite when omitted');
      }

      // 4. translateDomSubtree keeps #btn-pty-loop-stop title and aria-label synced across EN/JA switches
      {
        const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
        const transStart = appSrc.indexOf('  function translateDomSubtree(root, skipTitles) {');
        const transEnd = appSrc.indexOf('\n  let deferredModalI18nPending', transStart);
        let lang = 'en';
        const transCtx = { t: (k) => tFor(lang)(k) };
        vm.runInNewContext(appSrc.slice(transStart, transEnd) + '\nthis.translateDomSubtree = translateDomSubtree;', transCtx);

        const attrs = {
          'data-i18n-title': 'agentLoopStopImmediateTitle',
          'data-i18n-aria-label': 'agentLoopStopImmediateTitle',
          'aria-label': I18N.ja.agentLoopStopImmediateTitle,
        };
        const stopEl = {
          title: I18N.ja.agentLoopStopImmediateTitle,
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
          setAttribute: (k, v) => { attrs[k] = String(v); },
        };
        const fakeRoot = {
          getAttribute: () => null,
          querySelectorAll: (sel) => (sel === '[data-i18n-title]' || sel === '[data-i18n-aria-label]' ? [stopEl] : []),
        };
        lang = 'en';
        transCtx.translateDomSubtree(fakeRoot, false);
        assert.strictEqual(stopEl.title, I18N.en.agentLoopStopImmediateTitle);
        assert.strictEqual(stopEl.getAttribute('aria-label'), I18N.en.agentLoopStopImmediateTitle);

        lang = 'ja';
        transCtx.translateDomSubtree(fakeRoot, false);
        assert.strictEqual(stopEl.title, I18N.ja.agentLoopStopImmediateTitle);
        assert.strictEqual(stopEl.getAttribute('aria-label'), I18N.ja.agentLoopStopImmediateTitle);
      }

      console.log('PASS: #pty-loop-badge live region semantics and #btn-pty-loop-stop ARIA label contracts verified.');
    }

    // Mermaid preview overlay dialog semantics, Tab trap, Escape dismissal, localization, and focus lifecycle
    // (WCAG 2.2 SC 4.1.2, SC 2.1.1, SC 2.4.3)
    {
      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');

      // 1. Verify EN/JA localized i18n strings exist and are distinct
      for (const key of ['agentMermaidOverlayTitle', 'agentMermaidOverlayTitleMulti', 'agentMermaidCloseBtn']) {
        assert.ok(I18N.en[key] && typeof I18N.en[key] === 'string', `Missing EN i18n key ${key}`);
        assert.ok(I18N.ja[key] && typeof I18N.ja[key] === 'string', `Missing JA i18n key ${key}`);
      }
      assert.ok(I18N.en.agentMermaidOverlayTitleMulti.includes('{count}'), 'EN multi title must include {count}');
      assert.ok(I18N.ja.agentMermaidOverlayTitleMulti.includes('{count}'), 'JA multi title must include {count}');
      assert.notStrictEqual(I18N.en.agentMermaidCloseBtn, '×', 'EN close label must be descriptive, not raw glyph');
      assert.notStrictEqual(I18N.ja.agentMermaidCloseBtn, '×', 'JA close label must be descriptive, not raw glyph');

      // 2. Build a lightweight DOM environment supporting data-a11y-dialog="true"
      function createMermaidDom() {
        const byId = Object.create(null);
        const docListeners = Object.create(null);
        let doc = null;

        function matchesPart(el, p) {
          if (p === '.modal-backdrop') return el.classList.contains('modal-backdrop');
          if (p === '[data-a11y-dialog="true"]') return el.getAttribute('data-a11y-dialog') === 'true';
          if (p === '.modal-card') return el.classList.contains('modal-card');
          if (p === '.agent-mermaid-overlay') return el.classList.contains('agent-mermaid-overlay');
          if (p === '.mermaid-card') return el.classList.contains('mermaid-card');
          if (p === '.mermaid-style-btn') return el.classList.contains('mermaid-style-btn');
          if (p === '.hidden') return el.classList.contains('hidden');
          if (p === 'h1' || p === 'h2' || p === 'h3' || p === 'h4') return el.tagName === p.toUpperCase();
          if (p === '[id$="-title"]') return !!(el.id && el.id.endsWith('-title'));
          if (p.startsWith('button')) return el.tagName === 'BUTTON' && (!p.includes(':not([disabled])') || !el.disabled);
          if (p.startsWith('textarea')) return el.tagName === 'TEXTAREA' && (!p.includes(':not([disabled])') || !el.disabled);
          if (p.startsWith('input')) return el.tagName === 'INPUT' && (!p.includes(':not([disabled])') || !el.disabled);
          if (p.startsWith('select')) return el.tagName === 'SELECT' && (!p.includes(':not([disabled])') || !el.disabled);
          if (p.startsWith('a[href]')) return el.tagName === 'A' && el.hasAttribute('href');
          if (p.startsWith('[tabindex]')) return el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1';
          if (p.startsWith('#')) return el.id === p.slice(1);
          return false;
        }

        function matchesSel(el, sel) {
          if (!sel) return false;
          return sel.split(',').map((s) => s.trim()).some((p) => matchesPart(el, p));
        }

        function createOverlayNode(tag, id = '', classes = []) {
          const node = createMockNode(tag, null, { id, classes });
          let nodeId = id;
          node.nodeType = 1;
          node.visible = true;
          Object.defineProperty(node, 'id', {
            get() { return nodeId; },
            set(v) {
              if (nodeId && byId[nodeId] === node) delete byId[nodeId];
              nodeId = String(v || '');
              if (nodeId) byId[nodeId] = node;
            },
            enumerable: true,
            configurable: true,
          });
          Object.defineProperty(node, 'isConnected', {
            get() {
              let cur = node;
              while (cur) {
                if (cur === body) return true;
                cur = cur.parentNode;
              }
              return false;
            },
            enumerable: true,
            configurable: true,
          });
          Object.defineProperty(node, 'firstElementChild', {
            get() { return node.children[0] || null; },
            enumerable: true,
            configurable: true,
          });
          node.getBoundingClientRect = () => (
            node.visible && !node.classList.contains('hidden') && !node.closest('.hidden')
              ? { width: 100, height: 32 }
              : { width: 0, height: 0 }
          );
          node.checkVisibility = () => node.visible && !node.classList.contains('hidden') && !node.closest('.hidden');
          node.focus = () => {
            doc.activeElement = node;
            doc.dispatch('focusin', { target: node });
          };
          const origAppend = node.appendChild;
          node.appendChild = (child) => {
            origAppend(child);
            if (child && typeof child === 'object') child.ownerDocument = doc;
            return child;
          };
          const origRemove = node.removeChild;
          node.removeChild = (child) => {
            const had = node.children.indexOf(child) >= 0;
            origRemove(child);
            if (had && doc.activeElement && (doc.activeElement === child || child.contains(doc.activeElement))) {
              doc.activeElement = body;
            }
            return child;
          };
          node.closest = (sel) => {
            let cur = node;
            while (cur) {
              if (matchesSel(cur, sel)) return cur;
              cur = cur.parentNode;
            }
            return null;
          };
          node.querySelectorAll = (sel) => {
            const out = [];
            const walk = (n) => {
              for (const c of n.children) {
                if (matchesSel(c, sel)) out.push(c);
                walk(c);
              }
            };
            walk(node);
            return out;
          };
          node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
          if (nodeId) byId[nodeId] = node;
          return node;
        }

        const html = createOverlayNode('HTML');
        html.lang = 'en';
        const body = createOverlayNode('BODY');
        const editor = createOverlayNode('TEXTAREA', 'editor');
        const previewBtn = createOverlayNode('BUTTON', 'btn-pty-mermaid-preview');
        const secondaryAgentPane = createOverlayNode('DIV', 'secondary-agent-pane');
        body.appendChild(editor);
        body.appendChild(previewBtn);
        body.appendChild(secondaryAgentPane);

        doc = {
          documentElement: html,
          body,
          activeElement: body,
          createElement: (tag) => createOverlayNode(tag),
          getElementById: (id) => byId[id] || null,
          querySelectorAll: (sel) => body.querySelectorAll(sel),
          querySelector: (sel) => body.querySelector(sel),
          addEventListener(type, fn) {
            (docListeners[type] = docListeners[type] || []).push(fn);
          },
          dispatch(type, ev) {
            const event = Object.assign({
              preventDefault() { this.defaultPrevented = true; },
              stopPropagation() { this.propagationStopped = true; },
            }, ev || {});
            (docListeners[type] || []).slice().forEach((fn) => fn(event));
            return event;
          },
        };
        body.ownerDocument = doc;
        editor.ownerDocument = doc;
        previewBtn.ownerDocument = doc;
        secondaryAgentPane.ownerDocument = doc;
        return { doc, body, editor, previewBtn, secondaryAgentPane, createNode: createOverlayNode };
      }

      // 3. Unit-test A11y non-backdrop data-a11y-dialog="true" role wiring, Tab trap, and unregisterDialog
      {
        const prevRAF = globalThis.requestAnimationFrame;
        try {
          globalThis.requestAnimationFrame = (fn) => fn();
          const env = createMermaidDom();
          const overlay = env.createNode('DIV', '', ['agent-mermaid-overlay']);
          overlay.setAttribute('data-a11y-dialog', 'true');
          const bar = env.createNode('DIV', '', ['agent-mermaid-bar']);
          const title = env.createNode('SPAN', 'mermaid-overlay-title');
          title.textContent = 'Mermaid Preview';
          const btnInsert = env.createNode('BUTTON');
          btnInsert.textContent = 'Insert to Note';
          const btnClose = env.createNode('BUTTON');
          btnClose.textContent = '×';
          bar.appendChild(title);
          bar.appendChild(btnInsert);
          bar.appendChild(btnClose);
          overlay.appendChild(bar);
          env.secondaryAgentPane.appendChild(overlay);

          env.previewBtn.focus();
          A11y.registerDialog(overlay, {
            doc: env.doc,
            opener: env.previewBtn,
            fallbackFocus: () => env.doc.getElementById('btn-pty-mermaid-preview'),
            initialFocus: btnInsert,
          });

          // Overlay itself is the dialog container, not .agent-mermaid-bar
          assert.strictEqual(overlay.getAttribute('role'), 'dialog');
          assert.strictEqual(overlay.getAttribute('aria-modal'), 'true');
          assert.strictEqual(overlay.getAttribute('aria-labelledby'), 'mermaid-overlay-title');
          assert.strictEqual(bar.getAttribute('role'), null, '.agent-mermaid-bar must not receive role="dialog"');
          assert.strictEqual(env.doc.activeElement, btnInsert, 'registerDialog focuses initialFocus inside non-backdrop dialog');

          // Tab and Shift+Tab wrap inside the overlay
          btnClose.focus();
          const tabEv = { key: 'Tab', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, preventDefault() { this.defaultPrevented = true; } };
          A11y.trapTab(env.doc, tabEv);
          assert.strictEqual(tabEv.defaultPrevented, true);
          assert.strictEqual(env.doc.activeElement, btnInsert, 'Tab from last control wraps to first');

          const shiftTabEv = { key: 'Tab', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, preventDefault() { this.defaultPrevented = true; } };
          A11y.trapTab(env.doc, shiftTabEv);
          assert.strictEqual(shiftTabEv.defaultPrevented, true);
          assert.strictEqual(env.doc.activeElement, btnClose, 'Shift+Tab from first control wraps to last');

          // unregisterDialog restores focus to opener
          env.secondaryAgentPane.removeChild(overlay);
          A11y.unregisterDialog(overlay, { doc: env.doc, restoreFocus: true });
          assert.strictEqual(env.doc.activeElement, env.previewBtn, 'unregisterDialog restores focus to opener');

          // Fallback to #btn-pty-mermaid-preview when original opener is removed
          const tempOpener = env.createNode('BUTTON', 'temp-opener');
          env.body.appendChild(tempOpener);
          tempOpener.focus();
          env.secondaryAgentPane.appendChild(overlay);
          A11y.registerDialog(overlay, {
            doc: env.doc,
            opener: tempOpener,
            fallbackFocus: () => env.doc.getElementById('btn-pty-mermaid-preview'),
            initialFocus: btnInsert,
          });
          env.body.removeChild(tempOpener);
          env.secondaryAgentPane.removeChild(overlay);
          A11y.unregisterDialog(overlay, { doc: env.doc, restoreFocus: true });
          assert.strictEqual(env.doc.activeElement, env.previewBtn, 'Falls back to #btn-pty-mermaid-preview when opener is removed');

          // Fallback to #editor when both opener and fallback button are hidden
          env.previewBtn.classList.add('hidden');
          env.secondaryAgentPane.appendChild(overlay);
          A11y.registerDialog(overlay, {
            doc: env.doc,
            opener: tempOpener,
            fallbackFocus: () => env.doc.getElementById('btn-pty-mermaid-preview'),
            initialFocus: btnInsert,
          });
          env.secondaryAgentPane.removeChild(overlay);
          A11y.unregisterDialog(overlay, { doc: env.doc, restoreFocus: true });
          assert.strictEqual(env.doc.activeElement, env.editor, 'Falls back to #editor when opener and preview button are hidden');
          env.previewBtn.classList.remove('hidden');

          // unregisterDialog with restoreFocus: false leaves focus untouched
          env.secondaryAgentPane.appendChild(overlay);
          A11y.registerDialog(overlay, { doc: env.doc, opener: env.previewBtn, initialFocus: btnInsert });
          env.secondaryAgentPane.removeChild(overlay);
          A11y.unregisterDialog(overlay, { doc: env.doc, restoreFocus: false });
          assert.strictEqual(env.doc.activeElement, env.body, 'restoreFocus: false does not restore focus to opener');
        } finally {
          globalThis.requestAnimationFrame = prevRAF;
        }
      }

      // 4. Integration test of showAgentMermaidOverlay, closeAgentMermaidOverlay, redrawAllMermaidPreviews,
      //    and global Escape handler extracted from app.js
      {
        const prevRAF = globalThis.requestAnimationFrame;
        try {
          globalThis.requestAnimationFrame = (fn) => fn();
          const env = createMermaidDom();

          // Extract helper functions from app.js
          const focusStart = appSrc.indexOf('  let pendingMermaidFocusRestore = null;');
          const focusEnd = appSrc.indexOf('\n  // (Re)initialises Mermaid', focusStart);
          assert.ok(focusStart >= 0 && focusEnd > focusStart, 'Could not locate mermaid focus restore & redraw functions in app.js');

          const overlayStart = appSrc.indexOf('  let agentMermaidOverlayOpener = null;');
          const overlayEnd = appSrc.indexOf('\n  function syncSecondaryPrintButton()', overlayStart);
          assert.ok(overlayStart >= 0 && overlayEnd > overlayStart, 'Could not locate showAgentMermaidOverlay in app.js');

          // Verify Escape handler and closeSecondaryPane wire closeAgentMermaidOverlay
          assert.match(
            appSrc,
            /function closeSecondaryPane\(\)[\s\S]*?closeAgentMermaidOverlay\(\{\s*restoreFocus:\s*false\s*\}\);/,
            'closeSecondaryPane must call closeAgentMermaidOverlay({ restoreFocus: false })'
          );
          assert.match(
            appSrc,
            /if \(secondaryAgentPane && secondaryAgentPane\.querySelector\('\.agent-mermaid-overlay'\)\) \{\s*e\.preventDefault\(\);\s*closeAgentMermaidOverlay\(\{\s*restoreFocus:\s*true\s*\}\);\s*return;\s*\}/,
            'Global Escape handler must close .agent-mermaid-overlay and restore focus'
          );
          assert.match(
            appSrc,
            /isTerminalElement\(document\.activeElement\)\s*&&\s*!activeInMermaidOverlay/,
            'Terminal focus isolation must not swallow Escape when focus is inside .agent-mermaid-overlay'
          );

          let lang = 'ja';
          let insertedText = '';
          const t = (key, params) => {
            const primary = tFor(lang)(key, typeof params === 'object' ? params : undefined);
            if (primary !== key) return primary;
            const enVal = tFor('en')(key, typeof params === 'object' ? params : undefined);
            if (enVal !== key) return enVal;
            return typeof params === 'string' ? params : key;
          };

          const ctx = {
            document: env.doc,
            window: {
              A11y,
              mermaid: { render: async () => ({ svg: '<svg></svg>' }) },
              MermaidTone: {
                decorate: (pre) => {
                  const styleBtn = env.doc.createElement('button');
                  styleBtn.className = 'mermaid-style-btn';
                  styleBtn.textContent = 'Style';
                  pre.appendChild(styleBtn);
                },
              },
            },
            config: { general: {} },
            secondaryAgentPane: env.secondaryAgentPane,
            previewPane: null,
            secondaryPreviewPane: null,
            editorEl: env.editor,
            mermaidAppliedTone: null,
            renderPreview: () => {},
            renderSecondaryPreview: () => {},
            ensureAgentController: () => ({ getLatestMermaids: () => ['graph TD; A-->B;'] }),
            ensureMermaidLibraries: async () => {},
            applyMermaidTone: () => 'light',
            currentLook: () => 'paper',
            buildMermaidCardActions: () => ({}),
            sanitizeMermaidSubgraphs: (s) => s,
            removeMermaidLeftovers: () => {},
            escapeHtml: (s) => String(s),
            showToast: () => {},
            agentBridge: {
              insertTextIntoLeftNote: (md) => {
                insertedText = md;
                env.editor.focus();
              },
            },
            t,
          };

          vm.runInNewContext(
            appSrc.slice(focusStart, focusEnd) + '\n' +
            appSrc.slice(overlayStart, overlayEnd) + '\n' +
            'this.showAgentMermaidOverlay = showAgentMermaidOverlay;\n' +
            'this.closeAgentMermaidOverlay = closeAgentMermaidOverlay;\n' +
            'this.redrawAllMermaidPreviews = redrawAllMermaidPreviews;\n',
            ctx
          );

          // Open overlay from #btn-pty-mermaid-preview in JA
          env.previewBtn.focus();
          await ctx.showAgentMermaidOverlay();

          const overlay = env.secondaryAgentPane.querySelector('.agent-mermaid-overlay');
          assert.ok(overlay, 'Overlay must be appended to secondaryAgentPane');
          assert.strictEqual(overlay.getAttribute('role'), 'dialog');
          assert.strictEqual(overlay.getAttribute('aria-modal'), 'true');
          assert.strictEqual(overlay.getAttribute('data-a11y-dialog'), 'true');
          const labelledBy = overlay.getAttribute('aria-labelledby');
          assert.ok(labelledBy, 'Overlay must set aria-labelledby');
          const titleEl = env.doc.getElementById(labelledBy);
          assert.ok(titleEl, 'aria-labelledby must resolve to title element');
          assert.strictEqual(titleEl.textContent, I18N.ja.agentMermaidOverlayTitle);

          const buttons = overlay.querySelectorAll('button');
          const insertBtn = buttons[0];
          const closeBtn = buttons[1];
          const styleBtn = overlay.querySelector('.mermaid-style-btn');
          assert.ok(insertBtn && closeBtn && styleBtn, 'Overlay must contain insert, close, and mermaid style buttons');
          assert.strictEqual(closeBtn.getAttribute('aria-label'), I18N.ja.agentMermaidCloseBtn);
          assert.strictEqual(closeBtn.getAttribute('title'), I18N.ja.agentMermaidCloseBtn);
          assert.strictEqual(env.doc.activeElement, insertBtn, 'Opening overlay moves focus to insert button');

          // Tone redraw while focused on .mermaid-style-btn keeps focus on the new .mermaid-style-btn
          // and preserves the original opener (#btn-pty-mermaid-preview)
          styleBtn.focus();
          assert.strictEqual(env.doc.activeElement, styleBtn);
          ctx.redrawAllMermaidPreviews();
          // Flush async showAgentMermaidOverlay microtasks
          await new Promise((r) => setImmediate(r));
          await new Promise((r) => setImmediate(r));

          const redrawnOverlay = env.secondaryAgentPane.querySelector('.agent-mermaid-overlay');
          assert.ok(redrawnOverlay && redrawnOverlay !== overlay, 'Redraw replaces overlay element');
          const redrawnStyleBtn = redrawnOverlay.querySelector('.mermaid-style-btn');
          assert.strictEqual(env.doc.activeElement, redrawnStyleBtn, 'Redraw restores focus to .mermaid-style-btn instead of resetting to insertBtn');

          // Closing after redraw restores focus to the original opener (#btn-pty-mermaid-preview)
          assert.strictEqual(ctx.closeAgentMermaidOverlay({ restoreFocus: true }), true);
          assert.strictEqual(env.secondaryAgentPane.querySelector('.agent-mermaid-overlay'), null);
          assert.strictEqual(env.doc.activeElement, env.previewBtn, 'Closing after redraw restores focus to original opener');

          // Re-open in EN, click insertBtn -> inserts into note and keeps focus on #editor
          lang = 'en';
          env.previewBtn.focus();
          await ctx.showAgentMermaidOverlay();
          const enOverlay = env.secondaryAgentPane.querySelector('.agent-mermaid-overlay');
          const enCloseBtn = enOverlay.querySelectorAll('button')[1];
          assert.strictEqual(enCloseBtn.getAttribute('aria-label'), I18N.en.agentMermaidCloseBtn);
          enOverlay.querySelectorAll('button')[0].onclick();
          assert.ok(insertedText.includes('graph TD; A-->B;'), 'Insert button inserts mermaid block');
          assert.strictEqual(env.secondaryAgentPane.querySelector('.agent-mermaid-overlay'), null);
          assert.strictEqual(env.doc.activeElement, env.editor, 'Insert keeps focus on #editor');
        } finally {
          globalThis.requestAnimationFrame = prevRAF;
        }
      }

      console.log('PASS: Mermaid overlay dialog ARIA, Tab trap, Escape dismissal, localized labels, opener restore, and redraw focus preservation verified.');
    }

    // 23. Help menu dialog semantics, A11y.bindPopover wiring, and focus restoration
    {
      const indexHtml = readAllFrontendHtml();
      const helpBtnMatch = indexHtml.match(/<button\b[^>]*id="btn-help"[^>]*>[\s\S]*?<\/button>/);
      assert.ok(helpBtnMatch, 'index.html must contain #btn-help button');
      const helpBtnBlock = helpBtnMatch[0];
      const helpBtnOpen = helpBtnBlock.match(/<button\b[^>]*>/)[0];
      assert.match(helpBtnOpen, /\btype="button"/, '#btn-help must declare type="button"');
      assert.match(helpBtnOpen, /\baria-haspopup="dialog"/, '#btn-help must declare aria-haspopup="dialog"');
      assert.match(helpBtnOpen, /\baria-expanded="false"/, '#btn-help must declare aria-expanded="false"');
      assert.match(helpBtnOpen, /\baria-controls="help-menu"/, '#btn-help must declare aria-controls="help-menu"');
      assert.match(helpBtnBlock, /<svg\b[^>]*\baria-hidden="true"/, '#btn-help decorative <svg> must declare aria-hidden="true"');
      assert.match(helpBtnBlock, /<span\b[^>]*id="help-update-badge"[^>]*\baria-hidden="true"/, '#help-update-badge must declare aria-hidden="true"');

      const helpMenuOpenMatch = indexHtml.match(/<div\b[^>]*id="help-menu"[^>]*>/);
      assert.ok(helpMenuOpenMatch, 'index.html must contain #help-menu');
      assert.match(helpMenuOpenMatch[0], /\brole="dialog"/, '#help-menu must declare role="dialog"');
      assert.match(helpMenuOpenMatch[0], /\baria-modal="false"/, '#help-menu must declare aria-modal="false"');
      assert.ok(!/\brole="group"/.test(helpMenuOpenMatch[0]), '#help-menu must not declare role="group"');

      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_settings_help.js'), 'utf8');
      assert.ok(
        !/btnHelp\.setAttribute\(\s*['"]aria-haspopup['"]\s*,\s*['"]true['"]\s*\)/.test(appSrc),
        'deferred_settings_help.js must not set manual aria-haspopup="true" on btnHelp'
      );

      const helpStart = appSrc.indexOf('  let helpMenuHandlers = null;');
      const helpEnd = appSrc.indexOf('\n    return {', helpStart);
      assert.ok(helpStart > 0 && helpEnd > helpStart, 'should locate help menu section in deferred_settings_help.js');
      const helpSrc = appSrc.slice(helpStart, helpEnd);
      assert.match(helpSrc, /window\.A11y\.bindPopover\(/, 'help menu must be wired via window.A11y.bindPopover');

      function makeHelpHarness(opts) {
        const o = opts || {};
        const docListeners = {};
        const winListeners = {};
        const body = { tagName: 'BODY', id: 'body' };
        const doc = {
          activeElement: body,
          body: body,
          addEventListener: (ev, fn, cap) => {
            const key = ev + (cap ? ':cap' : '');
            (docListeners[key] = docListeners[key] || []).push(fn);
          },
          removeEventListener: (ev, fn, cap) => {
            const key = ev + (cap ? ':cap' : '');
            docListeners[key] = (docListeners[key] || []).filter((f) => f !== fn);
          },
          dispatch: (ev, eventObj, cap) => {
            const key = ev + (cap ? ':cap' : '');
            (docListeners[key] || []).slice().forEach((fn) => fn(eventObj));
          },
          getElementById: (id) => (id === 'header' ? headerEl : null),
        };

        function createHelpNode(tag, id, initAttrs, initClasses) {
          const el = createMockNode(tag, doc, { id: id || '', attrs: initAttrs || {}, classes: initClasses || [] });
          el._rect = { left: 100, top: 4, right: 132, bottom: 32, width: 32, height: 28 };
          Object.defineProperty(el, 'offsetParent', {
            get() {
              let cur = el;
              while (cur) {
                if (cur.classList && cur.classList.contains('hidden')) return null;
                cur = cur.parentElement;
              }
              return body;
            },
            enumerable: true,
            configurable: true,
          });
          el.getBoundingClientRect = () => (el.offsetParent === null ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } : el._rect);
          el.click = () => {
            const ev = { target: el, stopPropagation: () => {}, preventDefault: () => {} };
            if (typeof el.onclick === 'function') el.onclick(ev);
            el.dispatch('click', ev);
          };
          el.closest = (sel) => {
            if (sel === '.hidden' || sel === '[hidden]') {
              let cur = el;
              while (cur) {
                if (cur.classList && cur.classList.contains('hidden')) return cur;
                cur = cur.parentElement;
              }
            }
            return null;
          };
          el.querySelectorAll = (sel) => {
            const out = [];
            const walk = (n) => {
              (n.children || []).forEach((c) => {
                if (sel === 'button' ? c.tagName === 'BUTTON' : c.tagName === 'BUTTON') out.push(c);
                walk(c);
              });
            };
            walk(el);
            return out;
          };
          return el;
        }

        const headerEl = createHelpNode('HEADER', 'header', {}, []);
        headerEl._rect = { left: 0, top: 0, right: 800, bottom: 36, width: 800, height: 36 };
        const btnHelp = createHelpNode('BUTTON', 'btn-help', {
          type: 'button',
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
          'aria-controls': 'help-menu'
        }, []);
        const btnHeaderOverflow = createHelpNode('BUTTON', 'btn-header-overflow', {}, []);
        btnHeaderOverflow._rect = { left: 760, top: 4, right: 792, bottom: 32, width: 32, height: 28 };
        const activeEditor = createHelpNode('TEXTAREA', 'editor', {}, []);

        const helpMenu = o.omitHelpMenu ? null : createHelpNode('DIV', 'help-menu', { role: 'dialog', 'aria-modal': 'false' }, ['hidden']);
        const helpMenuUpdate = createHelpNode('DIV', 'help-menu-update', {}, ['hidden']);
        const helpMenuUpdateText = createHelpNode('DIV', 'help-menu-update-text', {}, []);
        const btnHelpMenuNotes = createHelpNode('BUTTON', 'help-menu-notes', { type: 'button' }, []);
        const btnHelpMenuWelcome = createHelpNode('BUTTON', 'help-menu-welcome', { type: 'button' }, []);
        const btnHelpMenuShortcuts = createHelpNode('BUTTON', 'help-menu-shortcuts', { type: 'button' }, []);
        const btnHelpMenuAbout = createHelpNode('BUTTON', 'help-menu-about', { type: 'button' }, []);
        if (helpMenu) {
          helpMenuUpdate.appendChild(helpMenuUpdateText);
          helpMenuUpdate.appendChild(btnHelpMenuNotes);
          helpMenu.appendChild(helpMenuUpdate);
          helpMenu.appendChild(btnHelpMenuWelcome);
          helpMenu.appendChild(btnHelpMenuShortcuts);
          helpMenu.appendChild(btnHelpMenuAbout);
        }

        const calls = {
          externalUrls: [],
          aboutOpened: 0,
          welcomeOpened: 0,
          settingsTab: null,
          badgeApplied: 0,
          storage: {}
        };
        const updateState = o.updateState || { status: 'none', latest: '', current: '1.0.0', url: '' };
        const win = {
          innerWidth: 800,
          A11y: A11y,
          addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); },
          removeEventListener: (ev, fn) => { winListeners[ev] = (winListeners[ev] || []).filter((f) => f !== fn); }
        };
        const ctx = {
          window: win,
          document: doc,
          localStorage: {
            setItem: (k, v) => { calls.storage[k] = String(v); }
          },
          btnHelp,
          btnHeaderOverflow,
          helpMenu,
          helpMenuUpdate,
          helpMenuUpdateText,
          btnHelpMenuNotes,
          btnHelpMenuWelcome,
          btnHelpMenuShortcuts,
          btnHelpMenuAbout,
          updateState,
          t: (k, params) => {
            if (k === 'helpTitle') return 'Help & Documentation';
            if (k === 'helpMenuUpdateText' && params) return `Update ${params.latest} (current ${params.current})`;
            return k;
          },
          applyUpdateBadge: () => { calls.badgeApplied++; },
          getActiveEditor: () => activeEditor,
          openAboutDialog: () => { calls.aboutOpened++; },
          openWelcomeNoteTab: () => { calls.welcomeOpened++; },
          openSettings: (tab) => { calls.settingsTab = tab; },
          openExternalUrl: (url) => { calls.externalUrls.push({ url, activeElement: doc.activeElement }); },
          releaseNotesUrlFor: (ver) => `https://github.com/youshinh/syki/releases/tag/v${ver}`,
          ensureModalHydrated: async () => helpMenu,
        };

        ctx.S = ctx;
        vm.runInNewContext(
          helpSrc + '\nthis.openHelpMenu = openHelpMenu; this.closeHelpMenu = closeHelpMenu; this.isHelpMenuOpen = isHelpMenuOpen; this.helpMenuController = helpMenuController;',
          ctx
        );
        return {
          ctx, doc, btnHelp, btnHeaderOverflow, activeEditor, helpMenu, helpMenuUpdate, helpMenuUpdateText,
          btnHelpMenuNotes, btnHelpMenuWelcome, btnHelpMenuShortcuts, btnHelpMenuAbout, calls
        };
      }

      // 1. Standard open, dialog attributes, ArrowDown/ArrowUp + Tab wrapping, and Escape focus return
      {
        const h = makeHelpHarness();
        assert.ok(h.ctx.helpMenuController, 'helpMenuController must be created via A11y.bindPopover');
        assert.strictEqual(h.btnHelp.getAttribute('aria-haspopup'), 'dialog');
        assert.strictEqual(h.btnHelp.getAttribute('aria-controls'), 'help-menu');
        assert.strictEqual(h.btnHelp.getAttribute('aria-expanded'), 'false');
        assert.strictEqual(h.helpMenu.getAttribute('role'), 'dialog');
        assert.strictEqual(h.helpMenu.getAttribute('aria-modal'), 'false');

        h.btnHelp.click();
        assert.strictEqual(h.ctx.isHelpMenuOpen(), true);
        assert.strictEqual(h.btnHelp.getAttribute('aria-expanded'), 'true');
        assert.strictEqual(h.helpMenu.getAttribute('aria-label'), 'Help & Documentation');
        assert.strictEqual(h.doc.activeElement, h.btnHelpMenuWelcome, 'initialFocus focuses Welcome when no update is available');

        // ArrowDown navigates to Shortcuts, ArrowUp returns to Welcome
        let prevented = false;
        h.helpMenu.dispatch('keydown', { key: 'ArrowDown', preventDefault: () => { prevented = true; } });
        assert.strictEqual(prevented, true);
        assert.strictEqual(h.doc.activeElement, h.btnHelpMenuShortcuts);
        h.helpMenu.dispatch('keydown', { key: 'ArrowUp', preventDefault: () => {} });
        assert.strictEqual(h.doc.activeElement, h.btnHelpMenuWelcome);

        // Tab wraps inside dialog via A11y.bindPopover
        h.btnHelpMenuAbout.focus();
        h.helpMenu.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault: () => {} });
        assert.strictEqual(h.doc.activeElement, h.btnHelpMenuWelcome, 'Tab wraps from last button to first button inside #help-menu');

        // Escape closes and restores focus to #btn-help
        h.doc.dispatch('keydown', { key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} }, true);
        assert.strictEqual(h.ctx.isHelpMenuOpen(), false);
        assert.strictEqual(h.btnHelp.getAttribute('aria-expanded'), 'false');
        assert.strictEqual(h.doc.activeElement, h.btnHelp, 'Escape must restore focus to #btn-help');
      }

      // 2. #help-menu-notes calls closeHelpMenu(true) before openExternalUrl and restores focus (with visible-target fallbacks)
      {
        const h = makeHelpHarness({
          updateState: { status: 'newer', latest: '2.1.0', current: '2.0.0', url: 'https://example.test/releases/v2.1.0' }
        });
        h.btnHelp.click();
        assert.strictEqual(h.helpMenuUpdate.classList.contains('hidden'), false, 'update banner must be shown when updateState.status is newer');
        assert.strictEqual(h.calls.storage.syki_dismissed_update_version, '2.1.0');
        assert.strictEqual(h.doc.activeElement, h.btnHelpMenuNotes, 'initialFocus focuses #help-menu-notes when update is available');

        // Case A: #btn-help visible -> focus returns to #btn-help BEFORE openExternalUrl
        h.btnHelpMenuNotes.click();
        assert.strictEqual(h.ctx.isHelpMenuOpen(), false);
        assert.strictEqual(h.calls.externalUrls.length, 1);
        assert.strictEqual(h.calls.externalUrls[0].url, 'https://example.test/releases/v2.1.0');
        assert.strictEqual(h.calls.externalUrls[0].activeElement, h.btnHelp, 'focus must return to #btn-help before openExternalUrl');
        assert.strictEqual(h.doc.activeElement, h.btnHelp);

        // Case B: #btn-help hidden in overflow (zero rect) -> focus falls back to #btn-header-overflow
        h.btnHelp._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        h.btnHelp.click();
        assert.strictEqual(h.ctx.isHelpMenuOpen(), true);
        h.btnHelpMenuNotes.click();
        assert.strictEqual(h.doc.activeElement, h.btnHeaderOverflow, 'focus must fall back to #btn-header-overflow when #btn-help is hidden');

        // Escape when #btn-help is hidden also falls back to #btn-header-overflow
        h.btnHelp.click();
        h.doc.dispatch('keydown', { key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} }, true);
        assert.strictEqual(h.doc.activeElement, h.btnHeaderOverflow, 'Escape must fall back to #btn-header-overflow when #btn-help is hidden');

        // Case C: both #btn-help and #btn-header-overflow hidden -> focus falls back to active editor
        h.btnHeaderOverflow._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        h.btnHelp.click();
        h.btnHelpMenuNotes.click();
        assert.strictEqual(h.doc.activeElement, h.activeEditor, 'focus must fall back to active editor when both header buttons are hidden');
      }

      // 3. Fallback to openAboutDialog when #help-menu is absent
      {
        const h = makeHelpHarness({ omitHelpMenu: true });
        assert.strictEqual(h.ctx.helpMenuController, null);
        h.btnHelp.click();
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(h.calls.aboutOpened, 1, 'clicking #btn-help without #help-menu must fall back to openAboutDialog');
      }

      console.log('PASS: #btn-help and #help-menu dialog semantics, A11y.bindPopover wiring, and focus restoration verified.');
    }

    // 24. Shared preview accessibility helper: focusable scroll regions, Mermaid tab-stop dedupe,
    // localized footnote backref labels, and HTML preview iframe titles across language switches.
    {
      function makePreviewEl(tag, opts) {
        const o = opts || {};
        const attrs = Object.assign({}, o.attrs || {});
        const classes = new Set(o.classes || []);
        const dataset = Object.assign({}, o.dataset || {});
        return {
          tagName: tag.toUpperCase(),
          id: o.id || '',
          title: o.title || '',
          dataset,
          classList: createMockClassList(Array.from(classes)),
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
          setAttribute: (k, v) => {
            attrs[k] = String(v);
            if (k === 'title') this.title = String(v);
          },
          removeAttribute: (k) => { delete attrs[k]; },
          closest: (sel) => (sel === 'li[id^="fn-"]' ? (o.parentLi || null) : null),
          parentElement: o.parentLi || null,
          _attrs: attrs,
        };
      }

      const codePre = makePreviewEl('pre');
      const mermaidPre = makePreviewEl('pre', {
        classes: ['mermaid-card'],
        attrs: { tabindex: '0', role: 'region', 'aria-label': 'Code block' },
      });
      const fallbackSvg = makePreviewEl('svg', {
        attrs: { role: 'img', 'aria-label': 'Mermaid diagram', 'data-syki-fallback-label': '1' },
      });
      const authoredSvg = makePreviewEl('svg', {
        attrs: { role: 'graphics-document document', 'aria-label': 'Custom architecture' },
      });
      const mermaidBody = makePreviewEl('div', { classes: ['mermaid-card-body'] });
      mermaidBody.querySelector = (sel) => (sel === 'svg' ? fallbackSvg : null);
      const linkedMermaidBody = makePreviewEl('div', {
        classes: ['mermaid-card-body'],
        attrs: { 'aria-labelledby': 'mermaid-card-caption-1' },
      });
      linkedMermaidBody.querySelector = (sel) => (sel === 'svg' ? authoredSvg : null);
      const backref1 = makePreviewEl('a', { classes: ['footnote-backref'], attrs: { href: '#fnref-1' } });
      const backref2 = makePreviewEl('a', { classes: ['footnote-backref'], parentLi: { id: 'fn-2' } });
      const primaryFrame = makePreviewEl('iframe', {
        id: 'html-preview-frame-primary',
        classes: ['html-preview-frame'],
        dataset: { noteTitle: 'Report.html' },
      });
      const secondaryFrame = makePreviewEl('iframe', {
        id: 'html-preview-frame-secondary',
        classes: ['html-preview-frame'],
        dataset: { noteTitle: '' },
      });

      const primaryPane = {
        querySelectorAll: (sel) => {
          if (sel === 'pre') return [codePre, mermaidPre];
          if (sel === '.mermaid-card-body') return [mermaidBody, linkedMermaidBody];
          if (sel === 'a.footnote-backref') return [backref1, backref2];
          if (sel === 'iframe.html-preview-frame') return [primaryFrame];
          return [];
        },
      };
      const secondaryPane = {
        querySelectorAll: (sel) => (sel === 'iframe.html-preview-frame' ? [secondaryFrame] : []),
      };
      const fakeDoc = {
        documentElement: { lang: 'en' },
        getElementById: (id) => {
          if (id === 'preview-pane') return primaryPane;
          if (id === 'secondary-preview-pane') return secondaryPane;
          return null;
        },
        querySelectorAll: () => [],
      };

      A11y.refreshPreviewAccessibility(fakeDoc);
      assert.strictEqual(codePre.getAttribute('tabindex'), '0', 'standard <pre> receives tabindex="0"');
      assert.strictEqual(codePre.getAttribute('role'), 'region', 'standard <pre> receives role="region"');
      assert.strictEqual(codePre.getAttribute('aria-label'), 'Code block', 'standard <pre> receives English aria-label');
      assert.strictEqual(mermaidPre.getAttribute('tabindex'), null, 'promoted pre.mermaid-card removes tabindex to avoid duplicate tab stops');
      assert.strictEqual(mermaidPre.getAttribute('role'), null, 'promoted pre.mermaid-card removes stale role');
      assert.strictEqual(mermaidPre.getAttribute('aria-label'), null, 'promoted pre.mermaid-card removes stale aria-label');
      assert.strictEqual(mermaidBody.getAttribute('tabindex'), '0', '.mermaid-card-body receives tabindex="0"');
      assert.strictEqual(mermaidBody.getAttribute('role'), 'region', '.mermaid-card-body receives role="region"');
      assert.strictEqual(mermaidBody.getAttribute('aria-label'), 'Mermaid diagram', '.mermaid-card-body without aria-labelledby receives English fallback aria-label');
      assert.strictEqual(linkedMermaidBody.getAttribute('role'), 'region', 'linked .mermaid-card-body receives role="region"');
      assert.strictEqual(linkedMermaidBody.getAttribute('aria-labelledby'), 'mermaid-card-caption-1', 'linked .mermaid-card-body keeps aria-labelledby');
      assert.strictEqual(linkedMermaidBody.getAttribute('aria-label'), null, 'linked .mermaid-card-body omits redundant fallback aria-label');
      assert.strictEqual(fallbackSvg.getAttribute('aria-label'), 'Mermaid diagram', 'fallback SVG keeps English diagram label');
      assert.strictEqual(authoredSvg.getAttribute('aria-label'), 'Custom architecture', 'authored SVG keeps custom aria-label');
      assert.strictEqual(backref1.getAttribute('aria-label'), 'Back to footnote reference 1');
      assert.strictEqual(backref2.getAttribute('aria-label'), 'Back to footnote reference 2');
      assert.strictEqual(primaryFrame.getAttribute('title'), 'HTML preview: Report.html');
      assert.strictEqual(secondaryFrame.getAttribute('title'), 'HTML preview');

      // Switching UI language to Japanese updates preview region labels, fallback SVG labels, footnote labels, and iframe titles via A11y.refresh
      fakeDoc.documentElement.lang = 'ja';
      A11y.refresh(fakeDoc);
      assert.strictEqual(codePre.getAttribute('aria-label'), 'コードブロック');
      assert.strictEqual(mermaidBody.getAttribute('aria-label'), 'Mermaid 図');
      assert.strictEqual(linkedMermaidBody.getAttribute('aria-label'), null, 'linked .mermaid-card-body still omits fallback aria-label after language refresh');
      assert.strictEqual(fallbackSvg.getAttribute('aria-label'), 'Mermaid 図', 'fallback SVG label refreshes to Japanese');
      assert.strictEqual(authoredSvg.getAttribute('aria-label'), 'Custom architecture', 'authored SVG label is untouched on language refresh');
      assert.strictEqual(backref1.getAttribute('aria-label'), '脚注参照 1 に戻る');
      assert.strictEqual(backref2.getAttribute('aria-label'), '脚注参照 2 に戻る');
      assert.strictEqual(primaryFrame.getAttribute('title'), 'HTML プレビュー: Report.html');
      assert.strictEqual(secondaryFrame.getAttribute('title'), 'HTML プレビュー');

      // Static contract checks for app.js, style.css, and preview.css
      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
      const previewSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_preview.js'), 'utf8');
      const cssSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'style.css'), 'utf8');
      const previewCssSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'preview.css'), 'utf8');
      assert.ok(!appSrc.includes('#html-preview-frame') && !previewSrc.includes('#html-preview-frame'), 'app.js/deferred_preview.js must not query duplicate #html-preview-frame ID');
      assert.ok(previewSrc.includes('html-preview-frame-primary') && previewSrc.includes('html-preview-frame-secondary'), 'deferred_preview.js must assign pane-specific iframe IDs');
      assert.ok(previewSrc.includes("sandbox', 'allow-scripts allow-modals allow-forms'"), 'HTML preview iframe sandbox must remain unchanged');
      assert.ok(previewSrc.includes('enhancePreviewRoot(root, document)'), 'renderMarkdownContentTo must invoke enhancePreviewRoot on dirtyRoots');
      assert.match(previewCssSrc, /\.markdown-body pre:focus-visible\s*\{[^}]*outline:/, 'preview.css must define standalone .markdown-body pre:focus-visible outline');
      assert.match(previewCssSrc, /\.markdown-body pre\.mermaid-card \.mermaid-card-body:focus-visible\s*\{[^}]*outline:/, 'preview.css must define standalone .mermaid-card-body:focus-visible outline');
      console.log('PASS: Shared preview accessibility helper, iframe IDs/titles, and focus-visible CSS verified.');

      // Ambient pills: native button target sizing and focus-visible rules in style.css and chrome.css
      const chromeCssSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'chrome.css'), 'utf8');
      const ambientPillRule = cssSrc.match(/\.ambient-pill\s*\{([^}]*)\}/);
      assert.ok(ambientPillRule, 'style.css must define .ambient-pill rule');
      assert.match(ambientPillRule[1], /height:\s*var\(--target-min\)/, '.ambient-pill must set height: var(--target-min)');
      assert.match(ambientPillRule[1], /min-width:\s*var\(--target-min\)/, '.ambient-pill must set min-width: var(--target-min)');
      assert.match(ambientPillRule[1], /margin:\s*0\b/, '.ambient-pill must reset native button margin');
      assert.match(ambientPillRule[1], /font-family:\s*inherit/, '.ambient-pill must inherit font-family');
      assert.match(ambientPillRule[1], /line-height:\s*1\b/, '.ambient-pill must set line-height: 1');
      assert.match(
        cssSrc,
        /\.ambient-pill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--text-on-statusbar\)[^}]*outline-offset:\s*-2px/,
        'style.css must define .ambient-pill:focus-visible outline matching .clickable-badge:focus-visible'
      );
      assert.ok(
        chromeCssSrc.includes('#status-bar :where(.ambient-pill:not(:hover):not(:focus-visible))'),
        'chrome.css quiet chrome must preserve border on .ambient-pill:focus-visible'
      );
      assert.match(
        chromeCssSrc,
        /@media\s*\(forced-colors:\s*active\)[\s\S]*#status-bar\s+\.ambient-pill:focus-visible\s*\{[^}]*border-color:\s*Highlight/,
        'chrome.css forced-colors must highlight .ambient-pill:focus-visible'
      );
      const chromeForcedColorsBlocks = [
        ...chromeCssSrc.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/g),
      ].map((m) => m[1]).join('\n');
      const semanticActiveRuleMatch = chromeForcedColorsBlocks.match(
        /(:where\([\s\S]*?\))\s*\{([^}]*)\}/
      );
      assert.ok(
        semanticActiveRuleMatch,
        'chrome.css @media (forced-colors: active) must define a :where(...) semantic ARIA active-state rule'
      );
      const semanticSel = semanticActiveRuleMatch[1];
      const semanticBody = semanticActiveRuleMatch[2];
      assert.match(
        semanticBody,
        /outline:\s*2px solid Highlight/,
        'chrome.css semantic ARIA forced-colors rule must apply outline: 2px solid Highlight'
      );
      assert.match(
        semanticBody,
        /outline-offset:\s*-2px/,
        'chrome.css semantic ARIA forced-colors rule must apply outline-offset: -2px'
      );
      for (const expectedSel of [
        'button[aria-pressed="true"]:not(.accent-swatch):not(.clickable-badge):not(.status-ai-row)',
        '[role="tab"][aria-selected="true"]',
        '[role="checkbox"][aria-checked="true"]:not(.status-ai-row)',
        '[role="switch"][aria-checked="true"]:not(.status-ai-row)',
        '.settings-tab-btn.active',
        '.shortcut-key-btn.recording',
      ]) {
        assert.ok(
          semanticSel.includes(expectedSel),
          `chrome.css forced-colors semantic active rule must include ${expectedSel}`
        );
      }
      const panelsCssSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'panels.css'), 'utf8');
      const panelsForcedColorsBlocks = [
        ...panelsCssSrc.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/g),
      ].map((m) => m[1]).join('\n');
      assert.match(
        panelsForcedColorsBlocks,
        /button\.inline-prompt-badge\s*\{[^}]*border:\s*1px solid ButtonText[^}]*padding:\s*0\s+\d+px/,
        'panels.css @media (forced-colors: active) must give button.inline-prompt-badge a 1px solid ButtonText border and horizontal padding'
      );
      console.log('PASS: Ambient pill target sizing, forced-colors semantic ARIA states, and button.inline-prompt-badge boundary verified across style.css, panels.css, and chrome.css.');
    }

    // Shared A11y.makeScrollableRegion helper and overlay focus/region contracts
    {
      function makeScrollEl(initialAttrs) {
        const attrs = Object.assign({}, initialAttrs || {});
        return {
          hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
          getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
          setAttribute: (k, v) => { attrs[k] = String(v); },
          removeAttribute: (k) => { delete attrs[k]; },
          _attrs: attrs,
        };
      }

      assert.strictEqual(typeof A11y.makeScrollableRegion, 'function', 'A11y.makeScrollableRegion must be exported');

      const regionEl = makeScrollEl();
      const returned = A11y.makeScrollableRegion(regionEl, '  AI activity log entries  ');
      assert.strictEqual(returned, regionEl, 'makeScrollableRegion returns the passed element');
      assert.strictEqual(regionEl.getAttribute('tabindex'), '0');
      assert.strictEqual(regionEl.getAttribute('role'), 'region');
      assert.strictEqual(regionEl.getAttribute('aria-label'), 'AI activity log entries');
      assert.strictEqual(regionEl.getAttribute('data-a11y-scroll-region'), '1');

      // Omitted or blank label preserves any existing aria-label without setting an empty string
      const existingLabelEl = makeScrollEl({ 'aria-label': 'Existing region name' });
      A11y.makeScrollableRegion(existingLabelEl, '   ');
      assert.strictEqual(existingLabelEl.getAttribute('tabindex'), '0');
      assert.strictEqual(existingLabelEl.getAttribute('role'), 'region');
      assert.strictEqual(existingLabelEl.getAttribute('data-a11y-scroll-region'), '1');
      assert.strictEqual(existingLabelEl.getAttribute('aria-label'), 'Existing region name');

      const noLabelEl = makeScrollEl();
      A11y.makeScrollableRegion(noLabelEl);
      assert.strictEqual(noLabelEl.getAttribute('aria-label'), null);

      // Safe no-op on null / non-element inputs
      assert.strictEqual(A11y.makeScrollableRegion(null, 'Label'), null);
      assert.strictEqual(A11y.makeScrollableRegion(undefined, 'Label'), undefined);
      const plainObj = {};
      assert.strictEqual(A11y.makeScrollableRegion(plainObj, 'Label'), plainObj);

      // Running Tasks #tasks-panel-list: bindPanelDom wires makeScrollableRegion and 1s renderUI preserves focus on #tasks-panel-list
      const tmSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'task_manager.js'), 'utf8');
      const a11ySrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'a11y.js'), 'utf8');
      const byId = new Map();
      function makeTaskEl(tag, id, initClasses, initAttrs) {
        const classes = new Set(initClasses || []);
        const attrs = Object.assign({}, initAttrs || {});
        const children = [];
        let inner = '';
        const el = {
          tagName: tag.toUpperCase(),
          id: id || '',
          parentNode: null,
          children,
          isConnected: true,
          style: {},
          textContent: '',
          title: '',
          disabled: false,
          classList: createMockClassList(Array.from(classes)),
          hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
          getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
          setAttribute: (k, v) => { attrs[k] = String(v); },
          removeAttribute: (k) => { delete attrs[k]; },
          checkVisibility: () => {
            let cur = el;
            while (cur) {
              if (cur.classList.contains('hidden')) return false;
              cur = cur.parentNode;
            }
            return true;
          },
          appendChild: (c) => {
            c.parentNode = el;
            children.push(c);
            if (c.id) byId.set(c.id, c);
            return c;
          },
          contains: (node) => {
            let cur = node;
            while (cur) {
              if (cur === el) return true;
              cur = cur.parentNode;
            }
            return false;
          },
          focus: () => {
            if (!el.disabled && el.checkVisibility()) doc.activeElement = el;
          },
          addEventListener: () => {},
          removeEventListener: () => {},
          querySelectorAll: (sel) => {
            const out = [];
            const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
            const matches = (n, p) => {
              if (p.includes(':not([disabled])') && n.disabled) return false;
              const base = p.replace(/:not\(\[disabled\]\)/g, '').replace(/:not\(\[tabindex="-1"\]\)/g, '').trim();
              if (base === 'button') return n.tagName === 'BUTTON';
              if (base.startsWith('.')) return n.classList.contains(base.slice(1));
              if (base === '[tabindex]') return n.hasAttribute('tabindex') && n.getAttribute('tabindex') !== '-1';
              return false;
            };
            const walk = (n) => {
              for (const c of n.children) {
                if (parts.some((p) => matches(c, p))) out.push(c);
                walk(c);
              }
            };
            walk(el);
            return out;
          },
          querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
          get innerHTML() { return inner; },
          set innerHTML(val) {
            inner = String(val || '');
            if (el.contains(doc.activeElement) && doc.activeElement !== el) {
              doc.activeElement = doc.body;
            }
            children.forEach((c) => { c.isConnected = false; c.parentNode = null; });
            children.length = 0;
            const btnRe = /<button\b([^>]*)>([^<]*)<\/button>/g;
            let m;
            while ((m = btnRe.exec(inner)) !== null) {
              const attrsObj = {};
              const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
              let am;
              while ((am = attrRe.exec(m[1])) !== null) attrsObj[am[1]] = am[2];
              const cls = (attrsObj.class || '').split(/\s+/).filter(Boolean);
              delete attrsObj.class;
              const btn = makeTaskEl('button', attrsObj.id || '', cls, attrsObj);
              btn.textContent = m[2];
              el.appendChild(btn);
            }
          },
        };
        if (id) byId.set(id, el);
        return el;
      }
      const body = makeTaskEl('body', 'body');
      const doc = {
        readyState: 'loading',
        body,
        documentElement: body,
        activeElement: body,
        hidden: false,
        getElementById: (id) => byId.get(id) || null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const statTasks = makeTaskEl('button', 'stat-tasks', ['clickable-badge', 'hidden']);
      const statTasksCount = makeTaskEl('span', 'stat-tasks-count');
      statTasks.appendChild(statTasksCount);
      const panel = makeTaskEl('div', 'running-tasks-panel', ['running-tasks-panel', 'hidden'], { role: 'dialog' });
      const activeCount = makeTaskEl('span', 'tasks-active-count');
      const btnClear = makeTaskEl('button', 'btn-tasks-clear-history', ['btn-task-action']);
      const btnClose = makeTaskEl('button', 'btn-tasks-close', ['btn-task-action']);
      const tasksList = makeTaskEl('div', 'tasks-panel-list', ['tasks-panel-body']);
      panel.appendChild(activeCount);
      panel.appendChild(btnClear);
      panel.appendChild(btnClose);
      panel.appendChild(tasksList);
      body.appendChild(statTasks);
      body.appendChild(panel);

      const win = {
        document: doc,
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
      };
      const sandbox = { window: win, document: doc, console, Date, setTimeout, clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval };
      vm.runInNewContext(a11ySrc, sandbox);
      vm.runInNewContext(tmSrc, sandbox);
      win.TaskManager.init();

      assert.strictEqual(tasksList.getAttribute('tabindex'), '0', '#tasks-panel-list must receive tabindex="0"');
      assert.strictEqual(tasksList.getAttribute('role'), 'region', '#tasks-panel-list must receive role="region"');
      assert.strictEqual(tasksList.getAttribute('data-a11y-scroll-region'), '1', '#tasks-panel-list must receive data-a11y-scroll-region="1"');
      assert.ok((tasksList.getAttribute('aria-label') || '').length > 0, '#tasks-panel-list must receive non-empty aria-label');

      // Add a running task and a completed history card, open panel, focus #tasks-panel-list, and verify renderUI preserves focus
      win.TaskManager.addTask({ id: 'scroll-keep-1', type: 'llm', agent: 'LLM', instruction: 'Long task', onCancel: () => {} });
      win.TaskManager.addTask({ id: 'scroll-keep-done', type: 'llm', agent: 'LLM', instruction: 'Finished task' });
      win.TaskManager.updateTask('scroll-keep-done', { status: 'completed' });
      win.TaskManager.showPanel();
      tasksList.focus();
      assert.strictEqual(doc.activeElement, tasksList);

      // 1-second renderUI rebuild with active task keeps focus on #tasks-panel-list (not first cancel button)
      win.TaskManager.renderUI();
      assert.strictEqual(doc.activeElement, tasksList, '1s renderUI rebuild must keep focus on #tasks-panel-list');

      // Completing the running task keeps focus on #tasks-panel-list
      win.TaskManager.updateTask('scroll-keep-1', { status: 'completed' });
      assert.strictEqual(doc.activeElement, tasksList, 'completing active task while list is focused must keep focus on #tasks-panel-list');

      // Clearing history (empty state) also keeps focus on #tasks-panel-list instead of moving to header buttons
      win.TaskManager.clearHistory();
      assert.strictEqual(doc.activeElement, tasksList, 'clearing history while list is focused must keep focus on #tasks-panel-list');

      // Static & i18n contracts
      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'app.js'), 'utf8');
      const llmBarsSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_llm_bars.js'), 'utf8');
      const cssSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'panels.css'), 'utf8');
      const tasksPartialHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'running-tasks-panel.html'), 'utf8');
      assert.match(cssSrc, /\[data-a11y-scroll-region="1"\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\);[^}]*outline-offset:\s*-2px;/, 'panels.css must style [data-a11y-scroll-region="1"]:focus-visible with inset 2px focus ring');
      assert.ok(tasksPartialHtml.includes('id="tasks-panel-list" data-i18n-aria-label="runningTasksListLabel"'), 'running-tasks-panel.html must bind data-i18n-aria-label on #tasks-panel-list');
      assert.ok((appSrc + '\n' + llmBarsSrc).includes("makeScrollableRegion(body, t('aiHistoryLogRegionLabel'"), 'openAiActivityLogModal must wire makeScrollableRegion on .ai-activity-modal-body');
      assert.ok(appSrc.includes("makeScrollableRegion(body, t('agentMermaidBodyLabel'"), 'Agent Mermaid overlay must wire makeScrollableRegion on .agent-mermaid-body');
      assert.ok(appSrc.includes("makeScrollableRegion(svgWrap, t('agentMermaidCardRegionLabel'"), 'Agent Mermaid multi-diagram card must wire makeScrollableRegion on .agent-mermaid-card-svg');

      for (const key of ['aiHistoryLogRegionLabel', 'agentMermaidBodyLabel', 'agentMermaidCardRegionLabel', 'runningTasksListLabel']) {
        assert.ok(typeof I18N.en[key] === 'string' && I18N.en[key].trim().length > 0, `I18N.en.${key} must be non-empty`);
        assert.ok(typeof I18N.ja[key] === 'string' && I18N.ja[key].trim().length > 0, `I18N.ja.${key} must be non-empty`);
      }
      assert.ok(I18N.en.agentMermaidCardRegionLabel.includes('{index}'), 'I18N.en.agentMermaidCardRegionLabel must include {index}');
      assert.ok(I18N.ja.agentMermaidCardRegionLabel.includes('{index}'), 'I18N.ja.agentMermaidCardRegionLabel must include {index}');
      console.log('PASS: A11y.makeScrollableRegion, #tasks-panel-list focus preservation, and overlay contracts verified.');
    }

    // Modal approval width clamping & scoped header close-button inset CSS contracts
    {
      const modalsCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'modals.css'), 'utf8');
      const styleCss = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'style.css'), 'utf8');

      assert.match(
        modalsCss,
        /(?:^|\n)\.terminal-approve-card\s*\{[^}]*max-width:\s*min\(420px,\s*90vw\)\s*;/,
        '.terminal-approve-card must clamp max-width to min(420px, 90vw)'
      );
      assert.match(
        modalsCss,
        /(?:^|\n)\.modal-header\s*\{[^}]*padding:\s*var\(--modal-header-pad-y\)\s+var\(--modal-pad-x\)\s*;/,
        '.modal-header must use symmetric padding with --modal-header-pad-y and --modal-pad-x'
      );
      assert.match(
        modalsCss,
        /(?:^|\n)\.modal-header\s*>\s*\.modal-close\s*\{[^}]*margin-right:\s*calc\(-1\s*\*\s*var\(--modal-close-inset\)\)\s*;/,
        '.modal-header > .modal-close must apply negative --modal-close-inset to margin-right (Safari 15.6 compat)'
      );
      const aboutHeaderMatch = modalsCss.match(/(?:^|\n)#about-modal\s+\.modal-header\s*\{([^}]*)\}/);
      assert.ok(aboutHeaderMatch, '#about-modal .modal-header rule must exist in modals.css');
      assert.ok(
        !/--modal-close-inset/.test(aboutHeaderMatch[1]) && !/\bpadding\s*:/.test(aboutHeaderMatch[1]),
        '#about-modal .modal-header must omit redundant padding and --modal-close-inset deduction'
      );
      assert.ok(
        !/#settings-modal\s+\.modal-header\s*\{[^}]*--modal-close-inset/.test(styleCss) &&
          !/#settings-modal\s+\.modal-header\s*\{[^}]*--modal-close-inset/.test(modalsCss),
        '#settings-modal .modal-header must not double-subtract --modal-close-inset'
      );
      console.log('PASS: .terminal-approve-card width clamp and scoped .modal-header close inset CSS contracts verified.');
    }

    // Accent color picker: hidden #cfg-theme select, span.form-group-label, localized swatch aria-labels,
    // hint-toggle padding, bubbling change dispatch, and Left/Right/Home/End keyboard navigation.
    {
      const settingsHtml = fs.readFileSync(path.join(FRONTEND_DIR, 'partials', 'settings-modal.html'), 'utf8');
      const cssSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'css', 'modals.css'), 'utf8');
      const appSrc = fs.readFileSync(path.join(FRONTEND_DIR, 'js', 'deferred_settings_help.js'), 'utf8');

      assert.ok(
        !/<label\b[^>]*\bfor="cfg-theme"/.test(settingsHtml),
        'settings-modal.html must not render <label for="cfg-theme"> for the hidden select'
      );
      assert.match(
        settingsHtml,
        /<span\b[^>]*\bid="cfg-theme-label"[^>]*\bclass="form-group-label"[^>]*\bdata-i18n="themeLabel"[^>]*>/,
        '#cfg-theme-label must use <span class="form-group-label" data-i18n="themeLabel">'
      );
      const selectMatch = settingsHtml.match(/<select\b[^>]*\bid="cfg-theme"[^>]*>/);
      assert.ok(selectMatch, '#cfg-theme select must remain in the DOM');
      const selectTag = selectMatch[0];
      assert.ok(/\bclass="[^"]*\bhidden\b[^"]*"/.test(selectTag), '#cfg-theme must have the hidden class');
      assert.ok(/\bhidden(?:\s|>|=)/.test(selectTag), '#cfg-theme must have the hidden attribute');
      assert.ok(/\baria-hidden="true"/.test(selectTag), '#cfg-theme must have aria-hidden="true"');
      assert.ok(/\btabindex="-1"/.test(selectTag), '#cfg-theme must have tabindex="-1"');

      const swatchBlockMatch = settingsHtml.match(/<div\b[^>]*\bid="accent-swatches"[^>]*>([\s\S]*?)<\/div>/);
      assert.ok(swatchBlockMatch, '#accent-swatches container must exist in settings-modal.html');
      const swatchButtons = swatchBlockMatch[1].match(/<button\b[^>]*>/g) || [];
      assert.strictEqual(swatchButtons.length, 6, '#accent-swatches must contain 6 swatch buttons');
      const expectedKeys = ['themeOlive', 'themeBlue', 'themeForest', 'themeCharcoal', 'themeVermilion', 'themeCustom'];
      swatchButtons.forEach((btnTag, i) => {
        const titleM = btnTag.match(/\bdata-i18n-title="([^"]+)"/);
        const ariaM = btnTag.match(/\bdata-i18n-aria-label="([^"]+)"/);
        assert.ok(titleM && ariaM, `accent swatch #${i} must declare both data-i18n-title and data-i18n-aria-label`);
        assert.strictEqual(titleM[1], expectedKeys[i], `accent swatch #${i} data-i18n-title must be ${expectedKeys[i]}`);
        assert.strictEqual(ariaM[1], titleM[1], `accent swatch #${i} data-i18n-aria-label must match data-i18n-title`);
        assert.ok(I18N.en[ariaM[1]], `Missing I18N.en.${ariaM[1]}`);
        assert.ok(I18N.ja[ariaM[1]], `Missing I18N.ja.${ariaM[1]}`);
      });

      assert.match(
        cssSrc,
        /\.form-group\.has-hint\s*>\s*\.form-group-label:first-of-type/,
        'style.css must reserve hint-toggle right padding for .form-group.has-hint > .form-group-label:first-of-type'
      );
      assert.match(
        appSrc,
        /themeEl\.dispatchEvent\(new Event\('change',\s*\{\s*bubbles:\s*true\s*\}\)\)/,
        'app.js swatch click handler must dispatch a bubbling change event on #cfg-theme'
      );
      assert.ok(
        appSrc.includes("e.key === 'ArrowRight'") &&
        appSrc.includes("e.key === 'ArrowLeft'") &&
        appSrc.includes("e.key === 'Home'") &&
        appSrc.includes("e.key === 'End'"),
        'app.js must wire ArrowLeft, ArrowRight, Home, and End navigation on #accent-swatches'
      );
      console.log('PASS: hidden #cfg-theme, span.form-group-label, swatch aria-labels, bubbling change, and arrow-key navigation verified.');
    }

    // A11y.canFocusNode hidden and ancestor .hidden checks
    {
      const { createMockDocument } = require('../../tests/helpers/mock_dom.js');
      const doc = createMockDocument();
      const parentBox = createMockNode('div', doc, { id: 'box' });
      const btnA = createMockNode('button', doc, { id: 'btn-a' });
      parentBox.appendChild(btnA);
      doc.body.appendChild(parentBox);

      assert.strictEqual(A11y.canFocusNode(btnA, doc), true);
      btnA.hidden = true;
      assert.strictEqual(A11y.canFocusNode(btnA, doc), false, 'canFocusNode rejects node.hidden === true');
      btnA.hidden = false;
      parentBox.classList.add('hidden');
      assert.strictEqual(A11y.canFocusNode(btnA, doc), false, 'canFocusNode rejects node inside .hidden ancestor');
      parentBox.classList.remove('hidden');
      assert.strictEqual(A11y.canFocusNode(btnA, doc), true);

      console.log('PASS: A11y.canFocusNode hidden/ancestor checks verified.');
    }
    console.log('a11y_test: all assertions passed');
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
