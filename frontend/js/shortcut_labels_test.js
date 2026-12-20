// Regression tests for unified shortcut label helpers, Command Palette descriptions,
// Agent Terminal tooltips, togglePreview tooltips, platform modifier formatting,
// and deferred partial menu hydration.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const { createMockDocument, createMockNode } = require('../../tests/helpers/mock_dom.js');
const ChromeLayout = require('./chrome_layout.js');

console.log('=== shortcut_labels (app.js) ===');

const APP_SRC = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const I18N_EN_SRC = fs.readFileSync(path.join(__dirname, 'i18n_en.js'), 'utf8');
const I18N_JA_SRC = fs.readFileSync(path.join(__dirname, 'i18n_ja.js'), 'utf8');

function loadI18n() {
  const ctx = { window: { I18N: {} }, I18N: {} };
  ctx.window.SykiI18n = {
    registerLocale(lang, dict) {
      ctx.I18N[lang] = dict;
      ctx.window.I18N[lang] = dict;
    }
  };
  vm.runInNewContext(I18N_EN_SRC, ctx);
  vm.runInNewContext(I18N_JA_SRC, ctx);
  return ctx.I18N;
}

const I18N = loadI18n();

function extractConstObject(src, name) {
  const marker = `const ${name} = {`;
  const start = src.indexOf(marker);
  assert.ok(start !== -1, `Expected ${marker} in frontend/js/app.js`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1) + ';';
    }
  }
  throw new Error(`Unclosed object literal for ${name}`);
}

const DEFAULT_SHORTCUTS_WIN_SRC = extractConstObject(APP_SRC, 'DEFAULT_SHORTCUTS_WIN');
const DEFAULT_SHORTCUTS_MAC_SRC = extractConstObject(APP_SRC, 'DEFAULT_SHORTCUTS_MAC');
const FORMAT_SC_SRC = extractFunctionSource(APP_SRC, 'function formatShortcutForDisplay(');
const GET_EFF_SRC = extractFunctionSource(APP_SRC, 'function getEffectiveShortcut(');
const PALETTE_DESC_SRC = extractFunctionSource(APP_SRC, 'function paletteDescWithShortcut(');
const UPDATE_LABELS_SRC = extractFunctionSource(APP_SRC, 'function updateShortcutLabels(');
const STRIP_LABEL_SRC = extractFunctionSource(APP_SRC, 'function stripShortcutFromLabel(');
const FORMAT_TITLE_SRC = extractFunctionSource(APP_SRC, 'function formatTitleWithShortcut(');
const FORMAT_TOGGLE_PREVIEW_SRC = extractFunctionSource(APP_SRC, 'function formatTogglePreviewTitle(');
const FORMAT_SCRAPS_PLACEHOLDER_SRC = extractFunctionSource(APP_SRC, 'function formatScrapsSearchPlaceholder(');
const BASIC_PALETTE_SRC = extractFunctionSource(APP_SRC, 'function basicPaletteCommands(');
const OPEN_QUICK_PICK_SRC = extractFunctionSource(APP_SRC, 'async function openQuickPick(');
const TOGGLE_PREVIEW_SRC = extractFunctionSource(APP_SRC, 'async function togglePreview(');

function createShortcutHarness({ isMac = false, lang = 'en', shortcutOverrides = {} } = {}) {
  const doc = createMockDocument();
  const byId = new Map();
  const register = (tag, id, text = '') => {
    const el = createMockNode(tag, doc, { id });
    el.textContent = text;
    el.title = '';
    el.placeholder = '';
    byId.set(id, el);
    return el;
  };
  const registerMenuItemWithShortcut = (parentId, initialText) => {
    const parent = register('div', parentId);
    const sc = createMockNode('span', doc, { classes: ['shortcut'] });
    sc.textContent = initialText;
    parent.appendChild(sc);
    return sc;
  };

  // Context menu shortcut badges (11 previously stale items + others)
  const ctxIds = [
    'sc-ctx-undo', 'sc-ctx-redo', 'sc-ctx-cut', 'sc-ctx-copy', 'sc-ctx-paste', 'sc-ctx-select-all',
    'sc-ctx-find', 'sc-ctx-replace', 'sc-ctx-goto-line', 'sc-ctx-quick-pick', 'sc-ctx-open-folder',
    'sc-ctx-ai-correct', 'sc-ctx-convert-mermaid', 'sc-ctx-mermaid-to-image', 'sc-ctx-save-txt',
    'sc-ctx-insert-date', 'sc-ctx-toggle-preview', 'sc-ctx-preview-side', 'sc-ctx-open-to-side',
    'sc-ctx-save-as', 'sc-ctx-voice-input', 'sc-ctx-zen', 'sc-ctx-fullscreen',
    'sc-ctx-inline-prompt', 'sc-ctx-command-bar', 'sc-tab-ctx-reopen-closed',
    'sc-ctx-fmt-bold', 'sc-ctx-fmt-italic', 'sc-ctx-fmt-strikethrough', 'sc-ctx-fmt-inline-code',
    'sc-ctx-fmt-link', 'sc-ctx-fmt-h1', 'sc-ctx-fmt-h2', 'sc-ctx-fmt-h3',
    'sc-ctx-fmt-bullet-list', 'sc-ctx-fmt-ordered-list', 'sc-ctx-fmt-task-list'
  ];
  for (const id of ctxIds) register('span', id, 'STALE');

  const tabCtxShortcuts = {
    newTab: registerMenuItemWithShortcut('tab-ctx-new-file', 'Ctrl+N'),
    openFile: registerMenuItemWithShortcut('tab-ctx-open-file', 'Ctrl+O'),
    closeTab: registerMenuItemWithShortcut('tab-ctx-close', 'Ctrl+W'),
    toggleSplit: registerMenuItemWithShortcut('tab-ctx-open-to-side', 'Ctrl+\\')
  };

  // Toolbar buttons
  const btnNewTab = register('button', 'btn-new-tab');
  const btnOpenFile = register('button', 'btn-open-file');
  const btnOpenFolder = register('button', 'btn-open-folder');
  const btnSaveFile = register('button', 'btn-save-file');
  const btnFind = register('button', 'btn-find');
  const btnSearchScraps = register('button', 'btn-search-scraps');
  const btnHeaderLLM = register('button', 'btn-header-llm');
  const btnToggleSplit = register('button', 'btn-toggle-split');
  const btnTogglePreview = register('button', 'btn-toggle-preview');
  const btnQuickCapture = register('button', 'btn-quick-capture');
  const btnVoiceInput = register('button', 'btn-voice-input');
  const btnPreviewSide = register('button', 'btn-preview-side');
  const btnAgentSide = register('button', 'btn-agent-side');
  const btnZen = register('button', 'btn-zen');
  const btnFullscreen = register('button', 'btn-fullscreen');

  // Localized placeholders, Find bar tooltips, and Task list button
  const editorEl = register('textarea', 'editor');
  const scrapsSearchInput = register('input', 'scraps-search-input');
  const btnToggleReplace = register('button', 'btn-toggle-replace');
  const btnFindCase = register('button', 'btn-find-case');
  const btnFindWord = register('button', 'btn-find-word');
  const btnFindRegex = register('button', 'btn-find-regex');
  const statTasks = register('button', 'stat-tasks');

  doc.getElementById = (id) => byId.get(id) || null;

  const t = (key, params) => {
    let text = (I18N[lang] && I18N[lang][key] !== undefined) ? I18N[lang][key] : key;
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(new RegExp('\\{' + k + '\\}', 'g'), () => v);
      }
    }
    return text;
  };

  const sandbox = {
    isMac,
    isPreviewMode: false,
    isSplitMode: false,
    isTabsPinned: false,
    document: doc,
    window: { ChromeLayout, A11y: { syncEditorExitHint() {} } },
    t,
    config: { general: { language: lang }, shortcuts: {} },
    btnNewTab,
    btnOpenFile,
    btnOpenFolder,
    btnSaveFile,
    btnFind,
    btnSearchScraps,
    btnHeaderLLM,
    btnToggleSplit,
    btnTogglePreview,
    btnVoiceInput,
    btnPreviewSide,
    btnAgentSide,
    btnZen,
    btnFullscreen,
    editorEl,
    editorPane: createMockNode('div', doc, { id: 'editor-pane' }),
    previewPane: createMockNode('div', doc, { id: 'preview-pane', classes: ['hidden'] }),
    findReplaceBar: null,
    replaceRow: null,
    btnToggleReplace,
    findInput: null,
    mdInstance: {},
    previewPaneTabId: null,
    clearGhostText() {},
    clearPreviewFindHighlights() {},
    closeSecondaryPane() {},
    getActiveTab: () => ({ id: 't1', title: 'a.md', content: '' }),
    isTableDocument: () => false,
    syncStripMode() {},
    applyViewMode() {},
    hideCursorAura() {},
    ensureRendererLibraries: async () => {},
    renderPreview: async () => {},
    syncReplaceRowExpanded() {},
    syncFindScopeIndicator() {},
    isPreviewFindActive: () => false,
    searchMatches() {},
    flushActiveImageDrawings() {},
    clearHiddenPreviewPane() {},
    triggerCursorAuraDebounced() {},
    scheduleMemoryTrim() {},
    // Palette dependencies
    recentFiles: [],
    workspaceNotes: [],
    quickPickItems: [],
    quickPickSelectedIndex: 0,
    quickPickCombobox: null,
    getQuickPickModal: () => createMockNode('div', doc, { id: 'quick-pick-modal' }),
    getQuickPickInput: () => Object.assign(createMockNode('input', doc, { id: 'quick-pick-input' }), { focus() {}, select() {} }),
    getQuickPickList: () => createMockNode('div', doc, { id: 'quick-pick-list' }),
    ensureModalHydrated: async () => {},
    bindQuickPickModalControlsOnce() {},
    resultBlockPaletteCommands: () => [],
    markdownFormatPaletteCommands: () => [],
    voiceInputPaletteDesc: () => '',
    pathKey: (p) => String(p || ''),
    renderQuickPickList() {},
    resetQuickPickSessionCache() {},
    openQuickPickHeadings: async () => {},
    openSettings() {},
    openAiModelsSettings() {},
    openAboutDialog() {},
    openWelcomeNoteTab() {},
    saveActiveFile() {},
    openFindBar() {},
    openPreviewToSide() {},
    toggleAgentPane() {},
    openScrapsSearchModal() {},
    getTabOverflow: () => null,
    createTab() {},
    openFile() {},
    openFolder() {},
    reopenClosedTab() {},
    openInlinePromptBar() {},
    openCommandBar() {},
    triggerVoiceToggle() {},
    openAskBarWithPreset() {},
    convertSelectionToMermaid() {},
    generateImageFromMermaid() {},
    generateImagePromptFromMermaid() {},
    renderMermaidToImage() {},
    triggerAICorrection() {},
    executeToggleComment() {},
    getActiveEditor: () => editorEl,
    exportPlainText() {},
    copyAsRichText() {},
    toggleZenMode() {},
    toggleFullscreen() {},
    toggleSplitMode() {}
  };

  vm.runInNewContext([
    DEFAULT_SHORTCUTS_WIN_SRC,
    DEFAULT_SHORTCUTS_MAC_SRC,
    'const DEFAULT_SHORTCUTS = isMac ? DEFAULT_SHORTCUTS_MAC : DEFAULT_SHORTCUTS_WIN;',
    'config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS, shortcutOverrides);',
    FORMAT_SC_SRC,
    GET_EFF_SRC,
    PALETTE_DESC_SRC,
    UPDATE_LABELS_SRC,
    STRIP_LABEL_SRC,
    FORMAT_TITLE_SRC,
    FORMAT_TOGGLE_PREVIEW_SRC,
    FORMAT_SCRAPS_PLACEHOLDER_SRC,
    BASIC_PALETTE_SRC,
    OPEN_QUICK_PICK_SRC,
    TOGGLE_PREVIEW_SRC
  ].join('\n'), Object.assign(sandbox, { shortcutOverrides }));

  return {
    sandbox,
    byId,
    tabCtxShortcuts,
    els: {
      btnNewTab, btnOpenFile, btnOpenFolder, btnSaveFile, btnFind, btnSearchScraps,
      btnHeaderLLM, btnToggleSplit, btnTogglePreview, btnQuickCapture, btnVoiceInput,
      btnPreviewSide, btnAgentSide, btnZen, btnFullscreen,
      editorEl, scrapsSearchInput, btnToggleReplace, btnFindCase, btnFindWord, btnFindRegex, statTasks
    }
  };
}

// 1. Clearing any of the 11 context-menu actions clears its badge with no stale fallback
{
  const clearedContextActions = [
    ['sc-ctx-find', 'find'],
    ['sc-ctx-replace', 'replace'],
    ['sc-ctx-goto-line', 'gotoLine'],
    ['sc-ctx-quick-pick', 'quickPick'],
    ['sc-ctx-open-folder', 'openFolder'],
    ['sc-ctx-ai-correct', 'aiCorrection'],
    ['sc-ctx-convert-mermaid', 'convertMermaid'],
    ['sc-ctx-mermaid-to-image', 'mermaidToImage'],
    ['sc-ctx-save-txt', 'exportPlainText'],
    ['sc-ctx-insert-date', 'insertDate'],
    ['sc-ctx-toggle-preview', 'togglePreview']
  ];
  const overrides = {};
  for (const [, key] of clearedContextActions) overrides[key] = '';
  const { sandbox, byId } = createShortcutHarness({ isMac: false, shortcutOverrides: overrides });
  sandbox.updateShortcutLabels();
  for (const [elId, key] of clearedContextActions) {
    assert.strictEqual(byId.get(elId).textContent, '', `Unassigned context-menu action ${key} (${elId}) must clear stale text`);
  }
  console.log('PASS: clearing all 11 context-menu actions leaves empty badges');
}

// 2. Clearing any of the 9 primary toolbar actions omits parentheses with no stale fallback
{
  const primaryToolbar = [
    ['btnNewTab', 'newTab', 'New Note'],
    ['btnOpenFile', 'openFile', 'Open File'],
    ['btnOpenFolder', 'openFolder', 'Open Folder'],
    ['btnSaveFile', 'saveFile', 'Save'],
    ['btnFind', 'find', 'Find'],
    ['btnSearchScraps', 'searchScraps', 'Search All Notes'],
    ['btnHeaderLLM', 'inlinePrompt', 'Ask AI'],
    ['btnToggleSplit', 'toggleSplit', 'Split Editor Right'],
    ['btnTogglePreview', 'togglePreview', 'Toggle Preview']
  ];
  const overrides = {};
  for (const [, key] of primaryToolbar) overrides[key] = '';
  const { sandbox, els } = createShortcutHarness({ isMac: false, shortcutOverrides: overrides });
  sandbox.updateShortcutLabels();
  for (const [prop, key] of primaryToolbar) {
    const title = els[prop].title;
    assert.ok(title.length > 0, `${key}: title must remain non-empty`);
    assert.ok(!/[()（）]/.test(title), `${key}: unassigned toolbar tooltip must omit parentheses, got "${title}"`);
  }
  console.log('PASS: clearing all 9 primary toolbar actions omits parentheses');
}

// 3. Clearing any of the 9 Command Palette actions removes shortcut suffix with no empty parentheses
(async () => {
  const paletteActions = [
    ['cmd_preview_side', 'previewToSide'],
    ['cmd_goto_heading', 'gotoHeading'],
    ['cmd_new_tab', 'newTab'],
    ['cmd_open_file', 'openFile'],
    ['cmd_open_folder', 'openFolder'],
    ['cmd_ai_correct', 'aiCorrection'],
    ['cmd_toggle_zen', 'zenMode'],
    ['cmd_toggle_fullscreen', 'toggleFullscreen'],
    ['cmd_toggle_split', 'toggleSplit']
  ];
  const overrides = {};
  for (const [, key] of paletteActions) overrides[key] = '';

  for (const lang of ['en', 'ja']) {
    const { sandbox } = createShortcutHarness({ isMac: true, lang, shortcutOverrides: overrides });
    await sandbox.openQuickPick('all');
    const byCmdId = new Map(sandbox.quickPickItems.map((item) => [item.id, item]));
    for (const [cmdId, key] of paletteActions) {
      const item = byCmdId.get(cmdId);
      assert.ok(item, `${lang}: expected Command Palette item ${cmdId}`);
      assert.ok(!/\(\s*\)|（\s*）/.test(item.desc), `${lang}/${key}: cleared palette item must not have empty parentheses: "${item.desc}"`);
      assert.ok(!/(Ctrl|Cmd|Alt|Option|Shift|F11)/i.test(item.desc), `${lang}/${key}: cleared palette item must not fall back to default combo: "${item.desc}"`);
    }
  }
  console.log('PASS: clearing all 9 Command Palette actions drops shortcut suffix cleanly (EN & JA)');

  // 4. Agent Terminal: single OS-appropriate shortcut in cmd_agent_side and btn-agent-side without duplication
  for (const isMac of [false, true]) {
    const expectedSc = isMac ? 'Cmd+Option+T' : 'Ctrl+Alt+T';
    for (const lang of ['en', 'ja']) {
      const expectedTitle = lang === 'en' ? 'Agent Terminal' : 'エージェントターミナル';
      const { sandbox, els } = createShortcutHarness({ isMac, lang });
      sandbox.updateShortcutLabels();
      await sandbox.openQuickPick('all');
      const agentCmd = sandbox.quickPickItems.find((item) => item.id === 'cmd_agent_side');
      assert.ok(agentCmd, 'cmd_agent_side must exist');
      assert.strictEqual(agentCmd.title, expectedTitle, `cmd_agent_side title must not embed shortcut (${lang})`);
      assert.strictEqual(agentCmd.desc, expectedSc, `cmd_agent_side desc must match active OS (${isMac ? 'mac' : 'win'})`);
      assert.strictEqual(els.btnAgentSide.title, `${expectedTitle} (${expectedSc})`, `btn-agent-side tooltip must match active OS`);
    }
  }
  console.log('PASS: cmd_agent_side and btn-agent-side show single OS-appropriate shortcut on Windows and macOS');

  // 5. togglePreview() preserves active, remapped, macOS, and cleared togglePreview shortcut
  {
    const mac = createShortcutHarness({ isMac: true, lang: 'en', shortcutOverrides: { togglePreview: 'Cmd+Shift+V' } });
    await mac.sandbox.togglePreview();
    assert.strictEqual(mac.els.btnTogglePreview.title, 'Edit (Cmd+Shift+V)');
    await mac.sandbox.togglePreview();
    assert.strictEqual(mac.els.btnTogglePreview.title, 'Toggle Edit / Preview (Cmd+Shift+V)');

    const cleared = createShortcutHarness({ isMac: true, lang: 'en', shortcutOverrides: { togglePreview: '' } });
    await cleared.sandbox.togglePreview();
    assert.strictEqual(cleared.els.btnTogglePreview.title, 'Edit');
    await cleared.sandbox.togglePreview();
    assert.strictEqual(cleared.els.btnTogglePreview.title, 'Toggle Edit / Preview');
  }
  console.log('PASS: togglePreview preserves custom and cleared togglePreview bindings');

  // 6. Platform-specific modifiers for placeholders, Find bar tooltips, task list button, and tab context menu
  {
    const macEn = createShortcutHarness({ isMac: true, lang: 'en' });
    macEn.sandbox.updateShortcutLabels();
    assert.ok(macEn.els.editorEl.placeholder.includes('Cmd+L'), `macOS editor placeholder should show Cmd+L: ${macEn.els.editorEl.placeholder}`);
    assert.ok(!macEn.els.editorEl.placeholder.includes('Ctrl+L'), 'macOS editor placeholder must not show Ctrl+L');
    assert.strictEqual(macEn.els.scrapsSearchInput.placeholder, I18N.en.scrapsSearchPlaceholder);
    assert.ok(!macEn.els.scrapsSearchInput.placeholder.includes('Cmd+Shift+F') && !macEn.els.scrapsSearchInput.placeholder.includes('Ctrl+Shift+F') && !macEn.els.scrapsSearchInput.placeholder.includes('Esc'), `macOS scraps placeholder should omit open/close shortcuts: ${macEn.els.scrapsSearchInput.placeholder}`);
    assert.strictEqual(macEn.els.btnToggleReplace.title, 'Toggle replace (Cmd+Option+F)');
    assert.strictEqual(macEn.els.btnFindCase.title, 'Match case (Option+C)');
    assert.strictEqual(macEn.els.btnFindWord.title, 'Match whole word (Option+W)');
    assert.strictEqual(macEn.els.btnFindRegex.title, 'Use regular expression (Option+R)');
    assert.strictEqual(macEn.els.statTasks.title, 'Task list (Option+T)');
    assert.strictEqual(macEn.byId.get('sc-ctx-open-to-side').textContent, 'Cmd+\\');
    assert.strictEqual(macEn.byId.get('sc-ctx-save-as').textContent, 'Cmd+Shift+S');
    assert.strictEqual(macEn.tabCtxShortcuts.newTab.textContent, 'Cmd+N');
    assert.strictEqual(macEn.tabCtxShortcuts.openFile.textContent, 'Cmd+O');
    assert.strictEqual(macEn.tabCtxShortcuts.closeTab.textContent, 'Cmd+W');
    assert.strictEqual(macEn.tabCtxShortcuts.toggleSplit.textContent, 'Cmd+\\');

    const winEn = createShortcutHarness({ isMac: false, lang: 'en' });
    winEn.sandbox.updateShortcutLabels();
    assert.strictEqual(winEn.els.editorEl.placeholder, I18N.en.editorPlaceholder);
    assert.strictEqual(winEn.els.scrapsSearchInput.placeholder, I18N.en.scrapsSearchPlaceholder);
    assert.ok(!winEn.els.scrapsSearchInput.placeholder.includes('Ctrl+Shift+F') && !winEn.els.scrapsSearchInput.placeholder.includes('Esc'), `Windows scraps placeholder should omit open/close shortcuts: ${winEn.els.scrapsSearchInput.placeholder}`);
    assert.strictEqual(winEn.els.btnToggleReplace.title, 'Toggle replace (Ctrl+H)');
    assert.strictEqual(winEn.els.btnFindCase.title, 'Match case (Alt+C)');
    assert.strictEqual(winEn.els.btnFindWord.title, 'Match whole word (Alt+W)');
    assert.strictEqual(winEn.els.btnFindRegex.title, 'Use regular expression (Alt+R)');
    assert.strictEqual(winEn.els.statTasks.title, 'Task list (Alt+T)');
  }
  console.log('PASS: platform modifiers formatted for placeholders, Find bar tooltips, task list button, and tab context menu');

  // 7. ensureModalHydrated invokes updateShortcutLabels() right after translating hydrated partials
  {
    const ensureHydratedSrc = extractFunctionSource(APP_SRC, 'function ensureModalHydrated(');
    assert.ok(
      /translateDomSubtree\([^)]*\);\s*if\s*\(typeof updateShortcutLabels === 'function'\)\s*updateShortcutLabels\(\);/.test(ensureHydratedSrc),
      'ensureModalHydrated must invoke updateShortcutLabels() immediately after translateDomSubtree()'
    );
  }
  console.log('PASS: ensureModalHydrated triggers updateShortcutLabels() after partial hydration');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
