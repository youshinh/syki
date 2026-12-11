// MD-Notepad Core Application Logic (High Performance, Autocomplete & Clean Minimalist UI)
(function () {
  'use strict';

  if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
    try { window.chrome.webview.postMessage({ type: '__perf_trace', phase: 'js_exec_start' }); } catch (_) {}
  }

  // Code-level startup pacing parameters (non-user-facing tuning knobs for boot responsiveness).
  const __perfStartup = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.startup) || {};
  const BOOT_POLICY = Object.freeze(Object.assign({
    deferredScriptDelayMs: (__perfStartup.deferredScriptDelayMs >= 20 && __perfStartup.deferredScriptDelayMs <= 200) ? __perfStartup.deferredScriptDelayMs : 60,
    backgroundSyncDelayMs: (__perfStartup.backgroundSyncDelayMs >= 20 && __perfStartup.backgroundSyncDelayMs <= 240) ? __perfStartup.backgroundSyncDelayMs : 60,
    pluginBootDelayMs: (__perfStartup.pluginBootDelayMs >= 40 && __perfStartup.pluginBootDelayMs <= 400) ? __perfStartup.pluginBootDelayMs : 120,
    workspaceRestoreDelayMs: 300,
    voiceRecoveryDelayMs: 1200,
    diskVerifyDelayMs: 1700,
    updateCheckDelayMs: 2500,
    agentNoticeDelayMs: 4000
  }, (typeof window !== 'undefined' && window.__SYKI_BOOT_POLICY && typeof window.__SYKI_BOOT_POLICY === 'object') ? window.__SYKI_BOOT_POLICY : {}));

  const urlParams = (typeof window !== 'undefined' && window.location) ? new URLSearchParams(window.location.search) : null;
  const isSecondaryWindow = !!(urlParams && urlParams.has('win'));
  const initialWindowSplitAgent = !!(urlParams && urlParams.get('split') === 'agent');
  const initialWindowFile = (urlParams && urlParams.get('file')) || '';

  let secondaryClosePromptOpen = false;
  if (typeof window !== 'undefined') {
    window.__sykiRequestCloseWindow = async function () {
      if (secondaryClosePromptOpen) return;
      const dirtyTabs = tabs.filter((tab) => tab && tab.isDirty);
      if (dirtyTabs.length > 0 && typeof showConfirmModal === 'function') {
        secondaryClosePromptOpen = true;
        try {
          const ok = await showConfirmModal({
            title: t('confirmTitle', 'Confirm'),
            message: t('unsavedCloseWindowConfirm', 'There are unsaved changes in this window. Close without saving?'),
            okLabel: t('closeWindowAction', 'Close'),
            safeDefault: true
          });
          if (!ok) return;
        } finally {
          secondaryClosePromptOpen = false;
        }
      }
      if (typeof window.backend_forceQuit === 'function') {
        window.backend_forceQuit();
      } else if (window.backend && typeof window.backend.forceQuit === 'function') {
        window.backend.forceQuit();
      }
    };
  }

  // State
  let tabs = [];
  let activeTabId = null;
  let tabCounter = 1;
  let isPreviewMode = false;
  // Autosave timers, one per tab (tab id -> timer; see armAutoSave): typing in another tab or in the other pane must never cancel a
  // pending save of this one. Created on the first edit of a note that has a file, so it costs nothing before that.
  let rpcAutoSaveTimers = null;
  let autocompleteTimer = null;
  let currentAutocompleteReqId = null;
  let ghostSuggestion = '';
  let ghostTargetCursor = 0;
  // Set by the global keydown handler on Ctrl/Cmd+Shift+V (without Alt), consumed by the
  // shared paste handler within SPECIAL_PASTE_WINDOW_MS: this is how "special paste" (paste
  // as Markdown / save image) is told apart from a normal paste, since both fire the same
  // browser 'paste' event.
  let specialPasteArmedAt = 0;
  const SPECIAL_PASTE_WINDOW_MS = 1000;
  let cursorAuraTimer = null;
  let cursorAuraFadeTimer = null;
  let lastCursorAuraPos = -1;
  const CURSOR_AURA_IDLE_DELAY = 700;

  // Hidden off-screen caret-measurement mirrors, one per editor (see
  // getCharPixelCoords). Declared here so early callers such as applyFontSize()
  // can invalidate them before that function is reached.
  const charMirrors = new WeakMap(); // editor -> { mirror, span, width, generation, paddingY, cachedText, textNode, range, idleTimer }
  const CHAR_MIRROR_IDLE_CLEAR_MS = 3000;
  let charMirrorGeneration = 0;

  function clearCharPixelMirrorEntry(entry) {
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.cachedText = null;
    entry.textNode = null;
    if (entry.mirror) entry.mirror.textContent = '';
  }

  function scheduleCharPixelMirrorIdleClear(entry) {
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      entry.cachedText = null;
      entry.textNode = null;
      if (entry.mirror) entry.mirror.textContent = '';
    }, CHAR_MIRROR_IDLE_CLEAR_MS);
  }

  function clearCharPixelMirrorTexts() {
    for (const ed of [typeof editorEl !== 'undefined' ? editorEl : null, typeof editorSecondary !== 'undefined' ? editorSecondary : null]) {
      if (!ed) continue;
      clearCharPixelMirrorEntry(charMirrors.get(ed));
    }
  }

  function invalidateCharPixelMirrors() {
    charMirrorGeneration++;
    clearCharPixelMirrorTexts();
  }

  let pendingLLMRequests = new Map();
  // Watchdog timers for pendingLLMRequests. The Go side gives up on an LLM call
  // after 120s (pkg/llm client timeout) plus up to ~6s of Ollama cold start, so a
  // 180s guard can never fire before a legitimately slow local model finishes; it
  // only catches a callback that never arrives at all, which would otherwise leave
  // the [AI生成中...] anchor in the note and the indicator spinning forever.
  const LLM_REQUEST_TIMEOUT_MS = 180000;
  let llmRequestTimers = new Map();
  let cachedLineCount = 0;
  let cachedSecondaryLineCount = 0;
  let rendererLibsLoaded = false;
  let mdInstance = null;

  let config = {
    text: {
      baseUrl: '',
      model: '',
      apiKey: '',
      systemPrompt: 'You are a helpful assistant. Provide concise, accurate markdown responses.'
    },
    textFast: {
      baseUrl: '',
      model: '',
      apiKey: '',
      maxOutputChars: 0
    },
    textThinking: {
      baseUrl: '',
      model: '',
      apiKey: '',
      maxOutputChars: 0
    },
    autocomplete: {
      enabled: false,
      baseUrl: '',
      model: '',
      apiKey: '',
      delayMs: 500,
      maxTokens: 30
    },
    vision: {
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-flash-lite-latest',
      apiKey: '',
      prompt: 'Transcribe the content of this image (text, diagrams, tables, code, etc.) into structured, faithful Markdown format.'
    },
    voice: {
      model: 'gemini-transcribe-1',
      apiStyle: 'auto',
      baseUrl: '',
      apiKey: '',
      languageCodes: [],
      mode: 'smart',
      customVocabulary: [],
      prompt: 'この音声を正確に文字起こししてください。前置きや解説は不要です。句読点を含む自然な日本語テキストのみを出力してください。',
      silence_timeout_sec: 5,
      barSilenceSec: 1.5, // the pause that ends a recording made in a bar
      // Second stage: tidy the transcript (or apply it to a selection as an edit instruction). Keep in
      // step with resolveRefineConfig in voice_input.js and llm.RefineSettings.
      refine: { enabled: true, model: 'gemini-flash-lite-latest', timeoutSec: 5 },
      // Windows: also record the sound this PC plays (Zoom's other participants), mixed with the microphone
      includeSystemAudio: false
    },
    cli: {
      model: '',
      baseUrl: '',
      apiKey: '',
      systemPrompt: '',
      openResultInNewTab: true,
      openErrorInNewTab: true,
      resultPlacement: 'below'
    },
    action: {
      enabled: false,
      intentRouter: true,
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'gemini-decision-1',
      apiKey: ''
    },
    image: {
      model: 'gemini-3.1-flash-lite-image',
      aspectRatio: '16:9',
      resolution: '1024'
    },
    general: {
      language: (typeof navigator !== 'undefined' && navigator.language && navigator.language.startsWith('ja')) ? 'ja' : 'en',
      theme: 'olive',
      mermaidTone: 'auto', // diagram colors in the preview: auto (follows the look) | dark | light | neutral | forest (mermaid_tone.js)
      diagramDetail: 'balanced', // simplified (<=7 nodes) | balanced (<=12 nodes) | faithful (<=20 nodes)
      diagramStyle: 'material', // material | sketchy | editorial | terminal | ink
      autoSave: true,
      defaultNoteDir: '', // where a note with no file yet is saved (empty: the daily scraps folder)
      barVoice: true, // the microphone button of the ask / rewrite / command bars (js/bar_voice.js)
      pasteImageOcr: true,
      pasteHtmlAsMarkdown: true,
      restoreSession: true,
      trayResident: true,
      trimWebViewWhenHidden: true, // Windows: the WebView2 processes give back unused memory while the window is hidden or minimized
      webViewInProcessGpu: false, // Windows: the GPU work runs in the browser process (one process less); read at start-up
      splitViewOnStartup: false,
      activityApps: false, // the activity log, Windows: which app is in front, with its window title (js/activity_log.js, pkg/telemetry/activity.go)
      activityEdits: false, // the activity log: which note was written in and by how much, the requests typed in the AI bars and what became of them
      telemetry: false, // the operation-rhythm log (js/telemetry.js): off until turned on; numbers only, kept on this PC (Settings > General)
      checkUpdates: true, // ask GitHub for the latest release ~2.5 s after start-up; false = no request at start-up (About > Check now still works)
      cloudConsent: {}, // cloud hosts the ask / rewrite bars may send text to: { "host": "date allowed" }; kept on this PC, never exported
      imeGuardian: (typeof navigator !== 'undefined' && navigator.language && navigator.language.startsWith('ja')),
      imeGuardianRetype: true,
      imeGuardianReverse: true,
      aiCorrection: true,
      cursorAura: true,
      tabBarTop: false, // experimental: show tabs horizontally under the header instead of at the window edge
      tabDock: true,
      tabDockFollowOs: false, // true: the system's "reduce motion" makes the magnification switch at once instead of easing
      tabStripWidth: 24, // 12..48 (px): the width of the fill of a collapsed index tab strip; its hit area is half as wide again (css --tab-fill-w, --tab-hit-w). The layout does not move with it: a wider strip covers the line numbers
      tabDockStrength: 100, // 20..100: the share of the full magnification (js/tab_dock.js)
      tabHideDelayMs: 300, // 0..1500 (ms): how long the index tabs stay open after the pointer leaves them
      tabHideDurationMs: 250, // 100..2000 (ms): how long the retract animation takes when the index tabs close
      rewriteHistoryDir: 'history',
      rewriteHistoryLink: true,
      editLedger: false,
      welcomeShown: false, // the Welcome note was shown (first_run.js): written on the very first start only; false / absent = not yet
      aiChoiceMade: false, // the ask bar's one-time model choice was answered (first_run.js); false / absent = not yet
      commentStyle: 'line', // Ctrl+/ writes one <!-- --> per line ('line') or one around the lines ('block'): comment_toggle.js
      // Toolbar icons / right-click menu items that are hidden, and their order (chrome_layout.js).
      // Empty = the built-in layout.
      toolbarLayout: { order: [], hidden: [] },
      contextMenuLayout: { order: [], hidden: [] }
    },
    scraps: {
      scrapDir: '~/Documents/syki-sok/scraps',
      maxPipeSizeMB: 10
    },
    shortcuts: {}
  };

  // Prefer the shared platform.js detection (loaded first in index.html) so every
  // frontend file agrees on the current platform; fall back to the same raw
  // expression when platform.js hasn't run (e.g. a test harness that extracts
  // and evaluates app.js source in isolation without loading index.html).
  const isMac = (typeof window !== 'undefined' && window.SykiPlatform)
    ? window.SykiPlatform.isMac
    : (typeof navigator !== 'undefined' && /Mac|iPhone|iPod|iPad/i.test(navigator.platform || navigator.userAgent));

  // Runtime OS capabilities, fetched (once, best-effort) from the Go backend via
  // window.backend.getPlatformCapabilities(). Conservative defaults (everything
  // supported) are assumed until/unless that call resolves, and forever if the
  // bound helper isn't present at all (older backend build) or the call rejects.
  let platformCapabilities = { os: isMac ? 'darwin' : 'win32', nativeImeSwitch: true, tray: true, globalHotkey: true };
  // True once we've seen a persisted config that already had an explicit
  // general.imeGuardian value (from localStorage or the backend config file).
  // Used to distinguish a genuinely first-ever run (nothing persisted yet) from
  // every subsequent launch, since savePersistentConfig() always serializes the
  // whole `config` object once the user has saved anything at all.
  let hasPersistedImeGuardianSetting = false;
  // A new profile starts with the calm header (ChromeLayout.calmToolbarLayout: seven icons, the rest reachable from the command
  // palette and the Settings list). "New" means nothing saved anywhere and no sign that this WebView was used before: an existing
  // config keeps the layout it has (an empty one means "show everything"), and so does someone who never saved a setting but has
  // a session or a workspace folder here, so nobody's toolbar changes on an upgrade. A new profile leaves one mark of its own
  // (CALM_TOOLBAR_MARK), so its second start, before it has saved anything, is calm too without waiting for config.json.
  // hasSavedConfig is set once localStorage or config.json is found.
  const CALM_TOOLBAR_MARK = 'syki_calm_toolbar_v1';
  let hasSavedConfig = false;
  let calmToolbarApplied = false;
  let tabOverflow; // undefined until getTabOverflow() first builds it
  // The strip's elements (see drawTabs): declared here, with the overflow module, so that no early render can hit them before they exist
  const tabEls = new Map();        // tab id -> its element
  const tabViews = new WeakMap();  // element -> what was last written to it, so that a repeat is a comparison and not a DOM write
  // The strips of the index tabs (drawTabs): the left page's, and the right page's when two note pages are on screen. They show the same notes
  // in the same order; each marks the note its own page has open, and a click on a strip changes that strip's page (handleTabClick). Every
  // strip has elements of its own: a note that is open in both pages has a tab in each. (Declared here, early, like tabEls.)
  const tabStrips = [
    { side: 'left', pane: 'primary', root: document.getElementById('tab-index-left'), listEl: document.getElementById('tabs-list'), els: tabEls, selected: () => activeTabId },
    { side: 'right', pane: 'secondary', root: document.getElementById('tab-index-right'), listEl: document.getElementById('tabs-list-right'), els: new Map(), selected: () => secondaryTabId }
  ];
  let stripMode = ''; // what the workspace says now: 'left' | 'both' | 'none' (TabStrip.stripsFor); '' before the first draw
  let stripGapMeasured = false; // measureStripGap has run
  function applyCalmToolbarForNewProfile() {
    if (hasSavedConfig || !window.ChromeLayout || !window.ChromeLayout.calmToolbarLayout) return;
    try {
      const marked = !!localStorage.getItem(CALM_TOOLBAR_MARK);
      const used = !!(localStorage.getItem('syki_session_v1') || localStorage.getItem('md_notepad_session_v1') || localStorage.getItem('syki_workspace_folder'));
      if (used && !marked) return;
      if (!marked) localStorage.setItem(CALM_TOOLBAR_MARK, '1');
    } catch (e) {
      return; // no storage to tell a new profile from an old one: keep the toolbar as it always was
    }
    if (!config.general) config.general = {};
    config.general.toolbarLayout = window.ChromeLayout.calmToolbarLayout();
    if (typeof window.ChromeLayout.calmContextMenuLayout === 'function') {
      config.general.contextMenuLayout = window.ChromeLayout.calmContextMenuLayout();
    }
    calmToolbarApplied = true;
  }

  const DEFAULT_SHORTCUTS_WIN = {
    newTab: 'Ctrl+N',
    openFile: 'Ctrl+O',
    openFolder: 'Ctrl+Shift+O',
    saveFile: 'Ctrl+S',
    saveFileAs: 'Ctrl+Shift+S',
    closeTab: 'Ctrl+W',
    exportPlainText: '',
    find: 'Ctrl+F',
    searchScraps: 'Ctrl+Shift+F',
    replace: 'Ctrl+H',
    gotoLine: 'Ctrl+G',
    gotoHeading: 'Ctrl+Shift+G',
    quickPick: 'Ctrl+Shift+P',
    insertDate: 'F5',
    toggleOutline: 'Ctrl+Alt+O',
    togglePreview: 'Ctrl+P',
    // The preview only, in the right-hand pane (it used to be a fixed key, absent from Settings > Shortcuts).
    previewToSide: 'Ctrl+Alt+V',
    toggleSplit: 'Ctrl+\\',
    zenMode: 'Shift+F11',
    // Takes the focus round the note, the header and the status bar (F6 is the Windows habit for "next pane"); the bars come back for it.
    focusChrome: 'F6',
    // F11 is full screen (the whole monitor, no title bar or taskbar); it is fixed, this entry is a second key for it.
    // Maximize / restore has no key of its own any more (the title bar's button and a double click do it).
    toggleFullscreen: 'F11',
    toggleMaximize: '',
    minimize: '',
    globalSummon: 'Ctrl+Alt+M',
    // Global (OS-level) hotkey for the native quick-capture popup; Windows only. Keep in step with
    // defaultQuickCaptureShortcut in quickcapture.go.
    quickCapture: 'Ctrl+Shift+Q',
    inlinePrompt: 'Ctrl+L',
    rewriteSelection: 'Ctrl+K',
    aiCorrection: 'Alt+C',
    convertMermaid: '',
    mermaidToImage: '',
    moveLineUp: 'Alt+ArrowUp',
    moveLineDown: 'Alt+ArrowDown',
    duplicateLineUp: 'Shift+Alt+ArrowUp',
    duplicateLineDown: 'Shift+Alt+ArrowDown',
    deleteLine: 'Ctrl+Shift+K',
    insertLineBelow: 'Shift+Enter',
    insertLineAbove: 'Shift+Alt+Enter',
    // Result blocks (result_blocks.js). No default keys: Alt+Shift+Up/Down, the natural pair, are the duplicate-line keys.
    resultNext: '',
    resultPrev: '',
    resultCopy: '',
    resultDelete: '',
    resultConfirm: '',
    commentToggle: 'Ctrl+/',
    formatBold: 'Ctrl+B',
    formatItalic: 'Ctrl+I',
    formatStrikethrough: 'Ctrl+Shift+X',
    formatInlineCode: 'Ctrl+`',
    formatLink: 'Ctrl+Shift+L',
    formatHeading1: 'Ctrl+Alt+1',
    formatHeading2: 'Ctrl+Alt+2',
    formatHeading3: 'Ctrl+Alt+3',
    formatHeading4: 'Ctrl+Alt+4',
    formatHeading5: 'Ctrl+Alt+5',
    formatHeading6: 'Ctrl+Alt+6',
    formatBulletList: 'Ctrl+Shift+8',
    formatOrderedList: 'Ctrl+Shift+7',
    formatTaskList: 'Ctrl+Shift+9',
    // One key for the command bar (it reopens in the mode last used); the two mode-specific keys are
    // opt-in now, a config that already saved Ctrl+Shift+B / Ctrl+Shift+E keeps them.
    commandBar: 'Ctrl+E',
    runCliFilter: '',
    runAiCli: '',
    voiceInput: 'Ctrl+Shift+R',
    voiceInputRaw: 'Ctrl+Shift+Alt+R',
    voiceRefineToggle: 'Ctrl+Alt+R',
    openSettings: 'Ctrl+,'
  };

  const DEFAULT_SHORTCUTS_MAC = {
    newTab: 'Cmd+N',
    openFile: 'Cmd+O',
    openFolder: 'Cmd+Shift+O',
    saveFile: 'Cmd+S',
    saveFileAs: 'Cmd+Shift+S',
    closeTab: 'Cmd+W',
    exportPlainText: '',
    find: 'Cmd+F',
    searchScraps: 'Cmd+Shift+F',
    replace: 'Cmd+Option+F',
    gotoLine: 'Cmd+G',
    gotoHeading: 'Cmd+Shift+G',
    quickPick: 'Cmd+Shift+P',
    insertDate: 'Cmd+Shift+I',
    toggleOutline: 'Cmd+Option+O',
    togglePreview: 'Cmd+P',
    previewToSide: 'Cmd+Option+V',
    toggleSplit: 'Cmd+\\',
    // NOT 'Cmd+Shift+Z': that's the native Edit menu's Redo, which consumes the
    // key equivalent before the WKWebView ever sees the keydown, making Zen
    // Mode permanently unreachable on macOS. See migrateMacShortcuts() for the
    // one-time migration of configs saved under the old (broken) default.
    zenMode: 'Ctrl+Cmd+Z',
    // F6 like Windows; on a Mac keyboard it may need Fn, so it can be changed in Settings > Shortcuts (open question for the owner).
    focusChrome: 'F6',
    toggleFullscreen: 'Ctrl+Cmd+F',
    toggleMaximize: '',
    minimize: 'Cmd+M',
    globalSummon: 'Cmd+Alt+M',
    quickCapture: '',
    inlinePrompt: 'Cmd+L',
    rewriteSelection: 'Cmd+K',
    aiCorrection: 'Cmd+Shift+C',
    convertMermaid: '',
    mermaidToImage: '',
    moveLineUp: 'Option+ArrowUp',
    moveLineDown: 'Option+ArrowDown',
    duplicateLineUp: 'Shift+Option+ArrowUp',
    duplicateLineDown: 'Shift+Option+ArrowDown',
    deleteLine: 'Cmd+Shift+K',
    insertLineBelow: 'Shift+Enter',
    insertLineAbove: 'Shift+Option+Enter',
    resultNext: '',
    resultPrev: '',
    resultCopy: '',
    resultDelete: '',
    resultConfirm: '',
    commentToggle: 'Cmd+/',
    formatBold: 'Cmd+B',
    formatItalic: 'Cmd+I',
    formatStrikethrough: 'Cmd+Shift+X',
    formatInlineCode: 'Cmd+`',
    formatLink: 'Cmd+Shift+L',
    formatHeading1: 'Cmd+Option+1',
    formatHeading2: 'Cmd+Option+2',
    formatHeading3: 'Cmd+Option+3',
    formatHeading4: 'Cmd+Option+4',
    formatHeading5: 'Cmd+Option+5',
    formatHeading6: 'Cmd+Option+6',
    formatBulletList: 'Cmd+Shift+8',
    formatOrderedList: 'Cmd+Shift+7',
    formatTaskList: 'Cmd+Shift+9',
    commandBar: 'Cmd+E',
    runCliFilter: '',
    runAiCli: '',
    voiceInput: 'Cmd+Shift+R',
    voiceInputRaw: 'Cmd+Shift+Option+R',
    voiceRefineToggle: 'Cmd+Option+R',
    openSettings: 'Cmd+,'
  };

  const DEFAULT_SHORTCUTS = isMac ? DEFAULT_SHORTCUTS_MAC : DEFAULT_SHORTCUTS_WIN;

  config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS);

  // Zero-Overhead Fast i18n Translation Helper
  function t(key, params) {
    const lang = (config.general && config.general.language) || 'en';
    const dict = (typeof I18N !== 'undefined' && I18N[lang]) || (typeof I18N !== 'undefined' && I18N['en']) || {};
    let text = dict[key] !== undefined
      ? dict[key]
      : (typeof I18N !== 'undefined' && I18N['en'] && I18N['en'][key] !== undefined
        ? I18N['en'][key]
        : (typeof params === 'string' ? params : key));
    if (params && typeof params === 'object' && typeof text === 'string') {
      for (const [k, v] of Object.entries(params)) {
        // A function: a value (an error text from a command, a model's answer) may hold "$&" or "$'", which a string would expand
        text = text.replace(new RegExp('\\{' + k + '\\}', 'g'), () => v);
      }
    }
    return text;
  }

  // Pure decision table for the clipboard paste branch (机能 1): normal paste (Ctrl/Cmd+V) vs
  // special paste (Ctrl/Cmd+Shift+V), crossed with what the clipboard actually holds. Kept
  // free of the DOM/editor so it can be unit tested directly (see
  // tests/rev3_wiring_test.mjs), and so the paste handler itself is just "look up the action,
  // then do it".
  // Ctrl+V makes Markdown of what it is given: HTML with structure (a table, headings, lists, links ...) becomes Markdown and
  // a picture on its own is transcribed by OCR. Ctrl+Shift+V pastes as it is: plain text, or the picture kept as a file.
  // With the setting general.pasteHtmlAsMarkdown off (htmlAsMarkdown false) the old split applies: Ctrl+V plain,
  // Ctrl+Shift+V converts.
  //   'ocr'       - a picture on its own, OCR-on-paste enabled and set up (Ctrl+V)
  //   'saveImage' - a picture on its own: save to ./assets, insert link. Ctrl+Shift+V always; Ctrl+V when the picture
  //                 cannot be transcribed (OCR off, or no API setup: visionReady false), the way Mobile Drop keeps
  //                 what it cannot transcribe
  //   'htmlToMd'  - HTML with structure (structured true) that does not come from an editor (editorOrigin false):
  //                 convert to Markdown, insert
  //   'readClipboard' - Ctrl+Shift+V whose event holds no picture and no plain text (Chromium strips everything but
  //                 text/plain from it): ask the async clipboard for the picture / HTML. Old split: also without HTML.
  //   'insertFiles' - files copied in a file manager (hasFiles, and no text, HTML or picture beside them): handled like a drop of the
  //                 same files on the note (a link, the file copied beside the note). The paste did nothing at all before.
  //   'default'   - let the browser perform its normal paste unmodified (plain text)
  function decidePasteAction(opts) {
    const o = opts || {};
    const types = o.types || [];
    const hasHtml = types.indexOf('text/html') !== -1;
    const hasPlain = types.indexOf('text/plain') !== -1;
    const pictureOnly = !!o.hasImage && !hasPlain;
    if (o.hasFiles && !hasPlain && !hasHtml && !o.hasImage) return 'insertFiles';
    if (o.htmlAsMarkdown === false) {
      if (o.special) {
        // Excel / Word put an image next to the HTML: the table is what the user wants.
        if (hasHtml) return 'htmlToMd';
        if (o.hasImage) return 'saveImage';
        return o.canReadClipboard ? 'readClipboard' : 'default';
      }
      if (pictureOnly) return (o.ocrEnabled && o.visionReady !== false) ? 'ocr' : 'saveImage';
      return 'default';
    }
    if (o.special) {
      if (pictureOnly) return 'saveImage';
      // Chromium gives "paste as plain text" (Ctrl+Shift+V) an event that carries text/plain and nothing else, so a
      // picture (or a page's HTML) is invisible to it. With no plain text in the event, ask the real clipboard.
      return (!hasPlain && !o.hasImage && o.canReadClipboard) ? 'readClipboard' : 'default';
    }
    if (pictureOnly) return (o.ocrEnabled && o.visionReady !== false) ? 'ocr' : 'saveImage';
    if (hasHtml && o.structured && !o.editorOrigin) return 'htmlToMd';
    return 'default';
  }

  // Whether the image (vision) model can answer at all. Mirrors QueryVision in pkg/llm: Gemini (also the default when the
  // URL is empty) needs an API key, and so do the hosted OpenAI-style services; a local server (Ollama, LM Studio, a LAN
  // box) does not.
  function isVisionConfigured() {
    const cfg = config.vision || {};
    if (String(cfg.apiKey || '').trim()) return true;
    const base = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = (String(cfg.model || '').trim() || 'gemini-flash-lite-latest').toLowerCase();
    const local = (base.indexOf('11434') !== -1 || base.indexOf(':1234') !== -1 || base.indexOf(':8080') !== -1) && base.indexOf('/v1beta') === -1;
    const gemini = !local && (base.indexOf('googleapis.com') !== -1 || model.indexOf('gemini') !== -1 || base.indexOf('/v1beta') !== -1 || base === '');
    if (gemini) return false;
    return !['openai.com', 'groq.com', 'together.xyz', 'openrouter.ai'].some((host) => base.indexOf(host) !== -1);
  }

  // ext whitelist mirrors assetExtWhitelist in app_inputs.go; only these ever reach SaveAsset.
  function assetExtForMime(mimeType) {
    const m = String(mimeType || '').toLowerCase();
    if (m.indexOf('jpeg') !== -1 || m.indexOf('jpg') !== -1) return 'jpg';
    if (m.indexOf('gif') !== -1) return 'gif';
    if (m.indexOf('webp') !== -1) return 'webp';
    return 'png';
  }

  // Settings text <-> list conversion for the voice fields (language codes, custom vocabulary).
  // A hand-edited config may hold a plain string instead of an array: it is shown as it is.
  function listToText(value, sep) {
    if (Array.isArray(value)) return value.join(sep);
    return typeof value === 'string' ? value : '';
  }

  // Splits on sepRe, trims, and drops empty items.
  function textToList(text, sepRe) {
    return String(text || '').split(sepRe).map((s) => s.trim()).filter((s) => s.length > 0);
  }

  // Clamps a settings numeric input's raw value into [min, max], falling back
  // to `fallback` when the value is empty/NaN. Used at every numeric settings
  // save site so an out-of-range or garbage value (e.g. a negative timeout)
  // can never reach the persisted config or a live backend call.
  function clampNumber(value, min, max, fallback, isFloat) {
    const num = isFloat ? parseFloat(value) : parseInt(value, 10);
    if (isNaN(num)) return fallback;
    let clamped = num;
    if (typeof min === 'number' && clamped < min) clamped = min;
    if (typeof max === 'number' && clamped > max) clamped = max;
    return clamped;
  }

  // Generates a request/tab id as `${prefix}${Date.now()}_${random}`. Several
  // call sites key off the prefix (e.g. an LLM callback checks reqId.startsWith
  // ('vision_')), so callers must keep passing their own existing prefix
  // unchanged; only the random-suffix boilerplate is deduplicated here.
  function genReqId(prefix) {
    return prefix + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
  }

  // Wires a number input so that on blur its value is clamped/reflected back,
  // giving the user immediate feedback about what will actually be saved.
  function wireNumberInputClamp(id, min, max, fallback, isFloat) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('blur', () => {
      if (el.value === '') return; // let placeholder/fallback logic handle empty on save
      const clamped = clampNumber(el.value, min, max, fallback, isFloat);
      el.value = clamped;
    });
  }

  // The look (ink / paper), the accent and the editor font (js/appearance.js): config.appearance, with config.general.theme as the
  // accent of a config that has none. Applying writes only what differs, so the default look writes nothing at start-up.
  // True while the Settings dialog shows a look, accent or font that is not saved (Cancel puts the saved one back).
  let appearancePreviewing = false;

  function applyAppearance(appearance) {
    const A = window.Appearance;
    if (!A || !A.apply) return null;
    const changed = A.apply(document, appearance);
    renderHighContrastStatus(appearance && appearance.highContrast === true);
    // Auto-hide of the header and the status bar (js/chrome_overlay.js): while it is off the overlay listens to nothing at all.
    const overlay = window.ChromeOverlay && window.ChromeOverlay.current;
    if (overlay) overlay.configure({ autoHide: !appearance || appearance.autoHide !== false });
    if (typeof invalidateCharPixelMirrors === 'function') invalidateCharPixelMirrors();
    if (changed.font) {
      // The typeface changes every measurement that depends on it: the caret mirrors, the link underlines, the wrapped lines in the
      // number gutter (the same steps as a change of the font size, applyFontSize).
      hideCursorAura(true);
      triggerCursorAuraDebounced();
      if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks();
      if (window.LineGutter && window.LineGutter.invalidate) {
        window.LineGutter.invalidate(editorEl);
        if (editorSecondary) window.LineGutter.invalidate(editorSecondary);
      }
      scheduleUpdateLineNumbers();
      scheduleUpdateSecondaryLineNumbers();
    }
    if (changed.boundary || changed.look) {
      if (typeof applySplitRatio === 'function') applySplitRatio();
    }
    if (changed.look) refreshDiagramsForLook();
    return changed;
  }

  // The Dock's magnification of the index tabs (js/tab_dock.js) is on unless Settings turned it off, or the system asks for less motion.
  let tabDock = null; // the magnification of the index tabs (js/tab_dock.js), made on the first hover
  let tabDockLoading = false;
  // The thin width of the index strips (Settings): --tab-fill-w is the fill, --tab-hit-w (half as wide again) is what the pointer can aim at. The style
  // sheet's own 24px / 36px stand when it is the default, so nothing is written at start-up for most people.
  const TAB_STRIP_DEFAULT = 24;
  function applyTabStripWidth() {
    const root = document.documentElement;
    if (!root || !root.style || typeof root.style.setProperty !== 'function') return;
    const n = Math.max(12, Math.min(48, Math.round(Number(config.general && config.general.tabStripWidth) || TAB_STRIP_DEFAULT)));
    if (n === TAB_STRIP_DEFAULT) {
      root.style.removeProperty('--tab-fill-w');
      root.style.removeProperty('--tab-hit-w');
    } else {
      root.style.setProperty('--tab-fill-w', n + 'px');
      root.style.setProperty('--tab-hit-w', Math.round(n * 1.5) + 'px');
    }
  }

  function applyTabBarTop() {
    const on = !!(config.general && config.general.tabBarTop);
    document.body.classList.toggle('tabs-top', on);
    if (on && tabDock) { tabDock.destroy(); tabDock = null; tabDockLoading = false; }
  }

  function applyTabDock() {
    const off = !!(config.general && config.general.tabDock === false);
    document.body.classList.toggle('tab-dock-off', off);
    if (off && tabDock) { tabDock.destroy(); tabDock = null; tabDockLoading = false; }
    const root = document.documentElement;
    if (root && root.style && typeof root.style.setProperty === 'function') {
      const raw = config.general && config.general.tabHideDelayMs;
      const n = (raw !== undefined && raw !== null && raw !== '') ? Number(raw) : 300;
      const ms = Math.max(0, Math.min(1500, Math.round(isFinite(n) ? n : 300)));
      root.style.setProperty('--tab-hide-delay', ms + 'ms');
      const rawDur = config.general && config.general.tabHideDurationMs;
      const nDur = (rawDur !== undefined && rawDur !== null && rawDur !== '') ? Number(rawDur) : 250;
      const durMs = Math.max(100, Math.min(2000, Math.round(isFinite(nDur) ? nDur : 250)));
      root.style.setProperty('--tab-hide-ms', durMs + 'ms');
    }
  }

  function applyTheme() {
    appearancePreviewing = false;
    applyTabBarTop();
    applyTabDock();
    applyTabStripWidth();
    if (window.Appearance) {
      const ap = window.Appearance.fromConfig(config);
      applyAppearance(ap);
      rememberLook(ap);
    } else if (typeof invalidateCharPixelMirrors === 'function') invalidateCharPixelMirrors();
    if (agentController && typeof agentController.syncTheme === 'function') {
      agentController.syncTheme();
    }
  }

  // The saved look is kept under a small key of its own (syki_look) so that the first script of index.html can put it on the page before
  // the first paint (the scripts at the end of the page run after it, and a paper profile would show the ink look for a moment). Written only
  // when it differs from what is there, and removed for the default look: an ordinary profile has no such key and writes nothing.
  function rememberLook(ap) {
    try {
      const want = window.Appearance.markerFor(ap);
      const have = localStorage.getItem('syki_look') || '';
      if (want === have) return;
      if (want) localStorage.setItem('syki_look', want); else localStorage.removeItem('syki_look');
    } catch (e) { /* storage unavailable: the look is applied a moment later, as before */ }
  }

  // Diagrams drawn in the tone "follow the look" change with the look: draw them again (nothing when no diagram is on screen
  // or the tone is a fixed one).
  function refreshDiagramsForLook() {
    if (!window.MermaidTone || !config.general || mermaidAppliedTone === null) return; // Mermaid has not drawn anything yet
    if (window.MermaidTone.normalizeTone(config.general.mermaidTone) !== 'auto') return;
    if (typeof renderPreview === 'function') renderPreview();
    if (typeof renderSecondaryPreview === 'function') renderSecondaryPreview();
  }

  // What the page paints for the appearance setting, as one short text (to skip work when two configs paint the same window).
  function appearanceSignature() {
    return window.Appearance ? window.Appearance.signature(window.Appearance.fromConfig(config)) : String((config.general && config.general.theme) || 'olive');
  }

  // Cache state for Settings > Shortcuts table to prevent heavy DOM thrashing on tab switch
  let shortcutsTableRendered = false;
  let shortcutsTableDirty = true;

  function translateDomSubtree(root, skipTitles) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const applyAttr = (el, attr, targetAttr, prop) => {
      if (!el || typeof el.getAttribute !== 'function') return;
      const key = el.getAttribute(attr);
      if (!key) return;
      const val = t(key);
      if (val === key) return;
      if (prop) {
        if (el[prop] !== val) el[prop] = val;
      } else if (el.getAttribute(targetAttr) !== val) {
        el.setAttribute(targetAttr, val);
      }
    };
    applyAttr(root, 'data-i18n', null, 'textContent');
    if (!skipTitles) applyAttr(root, 'data-i18n-title', null, 'title');
    applyAttr(root, 'data-i18n-placeholder', null, 'placeholder');
    applyAttr(root, 'data-i18n-aria-label', 'aria-label', null);
    root.querySelectorAll('[data-i18n]').forEach(el => {
      const key = el.getAttribute('data-i18n');
      const val = t(key);
      if (val !== key && el.textContent !== val) {
        el.textContent = val;
      }
    });
    if (!skipTitles) {
      root.querySelectorAll('[data-i18n-title]').forEach(el => {
        const key = el.getAttribute('data-i18n-title');
        const val = t(key);
        if (val !== key && el.title !== val) {
          el.title = val;
        }
      });
    }
    root.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
      const key = el.getAttribute('data-i18n-placeholder');
      const val = t(key);
      if (val !== key && el.placeholder !== val) {
        el.placeholder = val;
      }
    });
    root.querySelectorAll('[data-i18n-aria-label]').forEach(el => {
      const key = el.getAttribute('data-i18n-aria-label');
      const val = t(key);
      if (val !== key && el.getAttribute('aria-label') !== val) {
        el.setAttribute('aria-label', val);
      }
    });
  }

  let deferredModalI18nPending = false;
  function applyLanguage(opts) {
    const deferHiddenModals = !!(opts && opts.deferHiddenModals);
    if (typeof window !== 'undefined') window.__sykiApplyLangRan = true;
    const lang = (config.general && config.general.language) || 'en';
    if (document.documentElement.lang !== lang) document.documentElement.lang = lang;

    if (deferHiddenModals) {
      deferredModalI18nPending = true;
      const shellIds = ['skip-to-editor', 'workspace-heading', 'voice-recovery-bar', 'toolbar', 'tab-index-left', 'tab-index-right', 'status-bar', 'editor-pane', 'secondary-pane-header'];
      for (let i = 0; i < shellIds.length; i++) {
        const el = document.getElementById(shellIds[i]);
        if (el) translateDomSubtree(el, true);
      }
    } else {
      translateDomSubtree(document, false);
    }

    // Update status bar texts
    shortcutsTableDirty = true;
    renderAutosaveStatus();
    renderHighContrastStatus();
    renderImeStatus();
    renderPiiStatus();
    updateActionStatus(); // also redraws the AI item (its label and popover, in the new language)
    if (btnTogglePreview) btnTogglePreview.title = isPreviewMode ? t('edit') : t('togglePreviewTitle');
    if (btnOutline) btnOutline.title = t('outlineToggleTitle');
    if (btnToggleSplit) btnToggleSplit.title = t('splitViewTitle');
    if (btnHeaderOverflow) {
      const moreLabel = t('headerMoreActionsTitle');
      btnHeaderOverflow.title = moreLabel;
      btnHeaderOverflow.setAttribute('aria-label', moreLabel);
    }
    if (headerOverflowMenu) {
      headerOverflowMenu.setAttribute('aria-label', t('headerMoreActionsTitle'));
    }
    if (typeof recomputeHeaderOverflow === 'function') recomputeHeaderOverflow();
    if (typeof outlineDrawer !== 'undefined' && outlineDrawer && typeof outlineDrawer.updateLabels === 'function') {
      outlineDrawer.updateLabels();
    }
    if (!deferHiddenModals) {
      renderProviderDetectLine(); // Settings > AI Models "Protocol: ...", written once when the dialog opened
      updateShortcutLabels();
      if (typeof refreshGhostLocalUi === 'function') refreshGhostLocalUi();
      if (typeof refreshDecisionLocalUi === 'function') refreshDecisionLocalUi();
      if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
      if (window.SemanticSettings && typeof window.SemanticSettings.refresh === 'function') {
        window.SemanticSettings.refresh();
      }
    }
    // The editor's row labels are translated text: redraw them if it is open.
    if (layoutSectionOpen()) renderLayoutEditors();
    if (typeof syncInlinePromptBadgeA11y === 'function') syncInlinePromptBadgeA11y();
    if (typeof updateCliFilterBarModeUI === 'function') updateCliFilterBarModeUI();
    // Icon-only buttons are named by their (translated) title: name them again.
    if (window.A11y) {
      window.A11y.refresh();
      if (typeof window.A11y.syncEditorExitHint === 'function') {
        const exitKey = formatShortcutForDisplay((config && config.shortcuts && config.shortcuts.focusChrome) || 'F6');
        window.A11y.syncEditorExitHint(document, exitKey);
      }
    }
  }

  // State Variables
  let isSplitMode = false;
  let splitRatio = 0.5;
  let activePane = 'primary'; // 'primary' | 'secondary'
  let secondaryTabId = null;
  let secondaryViewMode = 'editor'; // 'editor' | 'preview'
  let syncScrollEnabled = true;

  const tabsListEl = document.getElementById('tabs-list');
  const btnNewTab = document.getElementById('btn-new-tab');
  const btnOpenTab = document.getElementById('btn-open-tab');
  const btnPinTabs = document.getElementById('btn-pin-tabs');
  const tabIndexLeft = document.getElementById('tab-index-left');
  const btnNewFile = document.getElementById('btn-new-file');
  const btnOpenFile = document.getElementById('btn-open-file');
  const btnOpenFolder = document.getElementById('btn-open-folder');
  const btnSaveFile = document.getElementById('btn-save-file');
  const btnTogglePreview = document.getElementById('btn-toggle-preview');
  const btnOutline = document.getElementById('btn-outline');
  const btnToggleSplit = document.getElementById('btn-toggle-split');
  const btnPreviewSide = document.getElementById('btn-preview-side');
  const btnAgentSide = document.getElementById('btn-agent-side');
  const btnFind = document.getElementById('btn-find');
  const btnHeaderLLM = document.getElementById('btn-header-llm');
  const btnSettings = document.getElementById('btn-settings');
  const btnZen = document.getElementById('btn-zen');
  const btnFullscreen = document.getElementById('btn-fullscreen');
  const workspaceEl = document.getElementById('workspace');
  const editorPane = document.getElementById('editor-pane');
  const previewPane = document.getElementById('preview-pane');
  const editorEl = document.getElementById('editor');
  const cursorAuraEl = document.getElementById('cursor-aura');
  const ghostOverlayEl = document.getElementById('ghost-overlay');
  const lineNumbersEl = document.getElementById('line-numbers');

  // Secondary Pane Elements
  const secondaryPane = document.getElementById('secondary-pane');
  const secondaryPaneHeader = document.getElementById('secondary-pane-header');
  const secondaryPaneTitle = document.getElementById('secondary-pane-title');
  const btnSecondarySync = document.getElementById('btn-secondary-sync');
  const btnSecondaryMode = document.getElementById('btn-secondary-mode');
  const btnSecondaryAgent = document.getElementById('btn-secondary-agent');
  const btnSecondaryPrint = document.getElementById('btn-secondary-print'); // printer button of the side preview (see startPrint)
  const btnSecondaryClose = document.getElementById('btn-secondary-close');
  const secondaryPreviewBadge = document.getElementById('secondary-preview-badge');
  const secondaryEditorPane = document.getElementById('secondary-editor-pane');
  const secondaryLineNumbers = document.getElementById('secondary-line-numbers');
  const editorSecondary = document.getElementById('editor-secondary');
  const secondaryPreviewPane = document.getElementById('secondary-preview-pane');
  const secondaryAgentPane = document.getElementById('secondary-agent-pane');
  let agentController = null;
  let agentBridge = null;
  const paneResizer = document.getElementById('pane-resizer');
  const ctxOpenToSide = document.getElementById('ctx-open-to-side');
  const ctxPreviewSide = document.getElementById('ctx-preview-side');
  const ctxSaveAs = document.getElementById('ctx-save-as');

  const statCursor = document.getElementById('stat-cursor');
  const statChars = document.getElementById('stat-chars');
  const statSelection = document.getElementById('stat-selection');
  const statLlmIndicator = document.getElementById('stat-llm-indicator');
  const statLlmText = document.getElementById('stat-llm-text');
  const statMessage = document.getElementById('stat-message');
  const floatingToast = document.getElementById('floating-toast');
  const btnHeaderOverflow = document.getElementById('btn-header-overflow') || document.getElementById('btn-header-more');
  const headerOverflowUpdateBadge = document.getElementById('header-overflow-update-badge');
  const headerOverflowMenu = document.getElementById('header-overflow-menu');
  const statOverflowBtn = document.getElementById('stat-overflow-btn');
  const statusOverflowMenu = document.getElementById('status-overflow-menu');
  const statHighContrast = document.getElementById('stat-high-contrast');
  const statZoom = document.getElementById('stat-zoom');
  const statIme = document.getElementById('stat-ime');
  const statPii = document.getElementById('stat-pii');
  const statAutosave = document.getElementById('stat-autosave');
  const statEncoding = document.getElementById('stat-encoding');
  const statMode = document.getElementById('stat-mode');

  const contextMenu = document.getElementById('context-menu');
  // Lazy modal DOM accessors: hidden modals are hydrated on first open via ensureModalHydrated().
  const getSettingsModal = () => document.getElementById('settings-modal');

  // Settings tab elements (5-tab architecture: general, model, media, tools, shortcuts)
  const getTabBtnGeneral = () => document.getElementById('tab-btn-general');
  const getTabBtnModel = () => document.getElementById('tab-btn-model');
  const getTabBtnMedia = () => document.getElementById('tab-btn-media');
  const getTabBtnTools = () => document.getElementById('tab-btn-tools') || document.getElementById('tab-btn-agent') || document.getElementById('tab-btn-cli');
  const getTabBtnShortcuts = () => document.getElementById('tab-btn-shortcuts');
  const btnHelp = document.getElementById('btn-help');
  const helpUpdateBadge = document.getElementById('help-update-badge');
  const helpMenu = document.getElementById('help-menu');
  const helpMenuUpdate = document.getElementById('help-menu-update');
  const helpMenuUpdateText = document.getElementById('help-menu-update-text');
  const btnHelpMenuNotes = document.getElementById('help-menu-notes');
  const btnHelpMenuWelcome = document.getElementById('help-menu-welcome');
  const btnHelpMenuShortcuts = document.getElementById('help-menu-shortcuts');
  const btnHelpMenuManual = document.getElementById('help-menu-manual');
  const btnHelpMenuAbout = document.getElementById('help-menu-about');

  const getPaneGeneral = () => document.getElementById('pane-general');
  const getPaneText = () => document.getElementById('pane-text'); // legacy fallback
  const getPaneImage = () => document.getElementById('pane-image'); // legacy fallback
  const getPaneModel = () => document.getElementById('pane-model');
  const getPaneMedia = () => document.getElementById('pane-media');
  const getPaneTools = () => document.getElementById('pane-tools') || document.getElementById('pane-agent') || document.getElementById('pane-cli');
  const getPaneShortcuts = () => document.getElementById('pane-shortcuts');
  const getShortcutsListBody = () => document.getElementById('shortcuts-list-body');
  const getBtnResetShortcuts = () => document.getElementById('btn-reset-shortcuts');

  const btnSearchScraps = document.getElementById('btn-search-scraps');
  const getScrapsSearchModal = () => document.getElementById('scraps-search-modal');
  const getScrapsSearchInput = () => document.getElementById('scraps-search-input');
  const getScrapsSearchResults = () => document.getElementById('scraps-search-results');
  let lastPipedCwd = '';

  // Find & Replace Elements
  const findReplaceBar = document.getElementById('find-replace-bar');
  const findInput = document.getElementById('find-input');
  const findCount = document.getElementById('find-count');
  const btnToggleReplace = document.getElementById('btn-toggle-replace');
  const btnFindCase = document.getElementById('btn-find-case');
  const btnFindWord = document.getElementById('btn-find-word');
  const btnFindRegex = document.getElementById('btn-find-regex');
  const btnFindPrev = document.getElementById('btn-find-prev');
  const btnFindNext = document.getElementById('btn-find-next');
  const btnFindClose = document.getElementById('btn-find-close');
  const replaceRow = document.getElementById('replace-row');
  const replaceInput = document.getElementById('replace-input');
  const btnReplaceOne = document.getElementById('btn-replace-one');
  const btnReplaceAll = document.getElementById('btn-replace-all');

  // Ask Bar Elements (Ctrl+L; the same bar doubles as the Ctrl+K rewrite bar, see openInlinePromptBar)
  const inlinePromptBar = document.getElementById('inline-prompt-bar');
  const inlinePromptBadge = document.getElementById('inline-prompt-badge');
  const inlinePromptInput = document.getElementById('inline-prompt-input');
  const inlinePromptTarget = document.getElementById('inline-prompt-target');
  const inlinePromptHint = document.getElementById('inline-prompt-hint');
  const btnInlinePromptSend = document.getElementById('btn-inline-prompt-send');
  const inlinePromptSetup = document.getElementById('inline-prompt-setup');
  const btnInlinePromptSetup = document.getElementById('btn-inline-prompt-setup');
  const inlinePromptChoice = document.getElementById('inline-prompt-choice');
  const inlinePromptError = document.getElementById('inline-prompt-error');
  const inlinePromptErrorText = document.getElementById('inline-prompt-error-text');
  const inlinePromptErrorDetail = document.getElementById('inline-prompt-error-detail');
  const inlinePromptErrorDetails = document.getElementById('inline-prompt-error-details');
  const btnInlinePromptRetry = document.getElementById('btn-inline-prompt-retry');
  const btnInlinePromptErrorSettings = document.getElementById('btn-inline-prompt-error-settings');
  const btnInlinePromptClose = document.getElementById('btn-inline-prompt-close');
  const inlinePromptDest = document.getElementById('inline-prompt-dest');
  const inlinePromptDestText = document.getElementById('inline-prompt-dest-text');
  const inlinePromptConsent = document.getElementById('inline-prompt-consent');
  const inlinePromptConsentText = document.getElementById('inline-prompt-consent-text');
  const btnInlinePromptConsentAllow = document.getElementById('btn-inline-prompt-consent-allow');
  const btnInlinePromptConsentCancel = document.getElementById('btn-inline-prompt-consent-cancel');
  const getBtnForgetCloudConsent = () => document.getElementById('btn-forget-cloud-consent');

  // Command Bar Elements (Ctrl+E)
  const cliFilterBar = document.getElementById('cli-filter-bar');
  const cliFilterBadge = document.getElementById('cli-filter-badge');
  const cliFilterInput = document.getElementById('cli-filter-input');
  const btnCliFilterSend = document.getElementById('btn-cli-filter-send');
  const btnCliFilterClose = document.getElementById('btn-cli-filter-close');
  const btnCliFilterExpand = document.getElementById('btn-cli-filter-expand');
  const cliFilterPreview = document.getElementById('cli-filter-preview');

  // Go to Line Elements (lazy — hydrated on first open)
  const getGotoLineModal = () => document.getElementById('goto-line-modal');
  const getGotoLineInput = () => document.getElementById('goto-line-input');
  const getModalGotoClose = () => document.getElementById('modal-goto-close');
  const getBtnGotoConfirm = () => document.getElementById('btn-goto-confirm');
  const getBtnGotoCancel = () => document.getElementById('btn-goto-cancel');

  // Quick Pick Elements (lazy — hydrated on first open)
  const getQuickPickModal = () => document.getElementById('quick-pick-modal');
  const getQuickPickInput = () => document.getElementById('quick-pick-input');
  const getQuickPickList = () => document.getElementById('quick-pick-list');
  const statAmbientContainer = document.getElementById('stat-ambient-container');

  const btnVoiceInput = document.getElementById('btn-voice-input');
  const btnQuickCapture = document.getElementById('btn-quick-capture');
  const getLayoutDetailsEl = () => document.getElementById('cfg-layout-details');
  const getLayoutToolbarHostEl = () => document.getElementById('cfg-layout-toolbar');
  const getLayoutContextHostEl = () => document.getElementById('cfg-layout-context');
  const getBtnLayoutReset = () => document.getElementById('btn-layout-reset');

  // Custom In-App Confirm Dialog (lazy — hydrated on first open)
  const getConfirmModal = () => document.getElementById('confirm-modal');
  const getConfirmModalMessage = () => document.getElementById('confirm-modal-message');
  const getConfirmModalSave = () => document.getElementById('confirm-modal-save');
  const getConfirmModalDontSave = () => document.getElementById('confirm-modal-dontsave');
  const getConfirmModalOk = () => document.getElementById('confirm-modal-ok');
  const getConfirmModalCancel = () => document.getElementById('confirm-modal-cancel');
  const getConfirmModalClose = () => document.getElementById('confirm-modal-close');

  // The Save / Don't Save / Cancel dialog and customConfirm show the same modal, so only one of them can own it at a time.
  // confirmModalRelease closes the owner (as Cancel). A second request while the modal is up (a repeated Ctrl+W, key repeat, a
  // second close request) is refused instead of stacking another key listener and taking the buttons over: the first dialog would
  // be orphaned, its window listener would stay, and it would answer a later plain d / n / s / Enter, discarding a tab.
  let confirmModalRelease = null;
  let confirmModalHydrating = false;
  // A plain d / n / s / Enter does not answer the Save dialog in its first moments: when something other than the person's own
  // keystroke opened it (an agent's tab.close while they type), the keys they were already typing would answer it unseen.
  // Clicks and Esc work at once.
  const CONFIRM_KEY_GRACE_MS = 400;

  function confirmModalTaken() {
    if (confirmModalHydrating) return true;
    if (!confirmModalRelease) return false;
    const cm = getConfirmModal();
    if (cm && !cm.classList.contains('hidden')) return true;
    confirmModalRelease(); // the modal was hidden behind its owner's back: let go of the owner's key listener
    return false;
  }

  async function openConfirmModal(config) {
    const {
      busyResult,
      missingDomResult,
      cancelResult,
      setup,
      buttons,
      onKeyDown,
      onCleanup,
      getInitialFocus,
    } = config;
    if (confirmModalTaken()) return busyResult;
    confirmModalHydrating = true;
    try {
      await ensureModalHydrated('confirm-modal', 'partials/confirm-modal.html');
    } finally {
      confirmModalHydrating = false;
    }
    if (confirmModalTaken()) return busyResult;
    const els = {
      modal: getConfirmModal(),
      message: getConfirmModalMessage(),
      save: getConfirmModalSave(),
      dontSave: getConfirmModalDontSave(),
      ok: getConfirmModalOk(),
      cancel: getConfirmModalCancel(),
      close: getConfirmModalClose(),
    };
    return new Promise((resolve) => {
      if (!els.modal || !els.message) {
        resolve(missingDomResult);
        return;
      }
      if (setup) setup(els);
      els.modal.classList.remove('hidden');
      const openedAt = Date.now();

      let settled = false;
      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        els.modal.classList.add('hidden');
        els.message.style.whiteSpace = '';
        if (onCleanup) onCleanup(els);
        [els.save, els.dontSave, els.ok, els.cancel, els.close].forEach((el) => {
          if (el) el.onclick = null;
        });
        window.removeEventListener('keydown', handleKeyDown, true);
        if (confirmModalRelease === release) confirmModalRelease = null;
        resolve(result);
      };
      const release = () => cleanup(cancelResult);
      confirmModalRelease = release;

      const handleKeyDown = (e) => {
        if (e.isComposing || e.keyCode === 229) return; // an IME is converting text: not an answer
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cleanup(cancelResult);
          return;
        }
        if (onKeyDown) onKeyDown(e, els, cleanup, openedAt);
      };

      if (els.cancel) els.cancel.onclick = () => cleanup(cancelResult);
      if (els.close) els.close.onclick = () => cleanup(cancelResult);
      if (buttons) buttons(els, cleanup);
      window.addEventListener('keydown', handleKeyDown, true);

      setTimeout(() => {
        if (settled) return;
        const first = getInitialFocus ? getInitialFocus(els) : null;
        if (first) first.focus();
      }, 10);
    });
  }

  // Notepad-standard 3-option dialog: Save / Don't Save / Cancel
  async function confirmSaveDialog(title) {
    // Already asking: one dialog, one outcome. The extra request is answered Cancel (it does nothing); the question on screen decides.
    return openConfirmModal({
      busyResult: 'cancel',
      missingDomResult: 'dontsave',
      cancelResult: 'cancel',
      setup(els) {
        els.message.textContent = t('confirmCloseUnsaved', { title: title || t('untitled') });
        if (els.save) {
          els.save.textContent = t('btnSave');
          els.save.style.display = '';
        }
        if (els.dontSave) {
          els.dontSave.textContent = t('btnDontSave');
          els.dontSave.style.display = '';
        }
        if (els.cancel) {
          els.cancel.textContent = t('btnCancel');
          els.cancel.style.display = '';
        }
        if (els.ok) {
          els.ok.style.display = 'none';
        }
      },
      buttons(els, cleanup) {
        if (els.save) els.save.onclick = () => cleanup('save');
        if (els.dontSave) els.dontSave.onclick = () => cleanup('dontsave');
      },
      onKeyDown(e, els, cleanup, openedAt) {
        // Ctrl / Alt / Cmd combinations (Ctrl+D, Alt+S, Ctrl+W, Cmd+N ...) are ordinary shortcuts, never an answer.
        if (e.ctrlKey || e.altKey || e.metaKey) return;
        const isEnter = e.key === 'Enter';
        const isDontSave = e.key === 'd' || e.key === 'D' || e.key === 'n' || e.key === 'N';
        const isSave = e.key === 's' || e.key === 'S';
        if (!isEnter && !isDontSave && !isSave) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return; // a held key is not an answer
        if (Date.now() - openedAt < CONFIRM_KEY_GRACE_MS) return; // typed before the dialog could be read: swallowed, not an answer
        if (isEnter) {
          // Enter presses the button that has the focus (Save when the focus is somewhere else).
          const focused = document.activeElement;
          if (focused && focused === els.dontSave) cleanup('dontsave');
          else if (focused && (focused === els.cancel || focused === els.close)) cleanup('cancel');
          else cleanup('save');
        } else {
          cleanup(isDontSave ? 'dontsave' : 'save');
        }
      },
      getInitialFocus(els) {
        return els.save;
      },
    });
  }

  // opts (all optional): okLabel (the OK button's text), multiline (keep the message's line breaks), safeDefault (focus
  // Cancel; Enter presses the focused button and Ctrl/Cmd+Enter does nothing, so a repeated shortcut cannot confirm).
  async function customConfirm(message, opts) {
    const o = opts || {};
    // The modal is already asking something (see confirmModalRelease): this request is declined, never stacked on top of it.
    return openConfirmModal({
      busyResult: false,
      missingDomResult: true,
      cancelResult: false,
      setup(els) {
        els.message.textContent = message;
        els.message.style.whiteSpace = o.multiline ? 'pre-line' : '';
        if (els.save) els.save.style.display = 'none';
        if (els.dontSave) els.dontSave.style.display = 'none';
        if (els.ok) {
          els.ok.textContent = o.okLabel || t('btnOk');
          els.ok.classList.remove('hidden');
          els.ok.style.display = '';
        }
        if (els.cancel) {
          els.cancel.textContent = t('btnCancel');
          els.cancel.style.display = '';
        }
      },
      buttons(els, cleanup) {
        if (els.ok) els.ok.onclick = () => cleanup(true);
      },
      onKeyDown(e, els, cleanup) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          if (!o.safeDefault) cleanup(true);
          else if (!e.ctrlKey && !e.metaKey && !e.repeat) cleanup(document.activeElement === els.ok);
        }
      },
      getInitialFocus(els) {
        return o.safeDefault ? els.cancel : els.ok;
      },
    });
  }

  // --- Non-Intrusive Tab-Based IME Guardian (On-Demand Instance) ---
  let imeGuardianInstance = null;
  function getImeGuardian() {
    if (!imeGuardianInstance && typeof IMEGuardian !== 'undefined') {
      imeGuardianInstance = new IMEGuardian();
    }
    return imeGuardianInstance;
  }
  let activeImeSuggestion = null;

  // Lazy Script, Stylesheet, Feature Group, and Modal Fragment Loaders for Ultra-Fast Startup
  const loadedScriptPromises = new Map();
  function loadScript(src) {
    const key = String(src || '').split('?')[0];
    if (loadedScriptPromises.has(key)) return loadedScriptPromises.get(key);
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = (err) => {
        loadedScriptPromises.delete(key);
        reject(err);
      };
      document.body.appendChild(script);
    });
    loadedScriptPromises.set(key, promise);
    return promise;
  }

  function loadStylesheet(href) {
    return new Promise((resolve) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = resolve;
      link.onerror = resolve;
      document.head.appendChild(link);
    });
  }

  let deferredBootCssPromise = null;
  function ensureDeferredBootCss() {
    const cssUrl = typeof window !== 'undefined' ? window.__bootDeferredCSS : '';
    if (!cssUrl || window.__bootDeferredCSSLoaded) return Promise.resolve();
    if (deferredBootCssPromise) return deferredBootCssPromise;
    window.__bootDeferredCSSLoaded = true;
    deferredBootCssPromise = loadStylesheet(cssUrl);
    return deferredBootCssPromise;
  }

  // 35 on-demand idle feature scripts grouped by feature area (removed from startup index.html)
  const FEATURE_SCRIPTS = {
    settings: [
      'js/settings_compact.js?v=1.0.1',
      'js/voice_profiles.js?v=1.0.1',
      'js/speech_settings.js?v=1.0.1',
      'js/semantic_settings.js?v=1.0.1',
      'js/pii_masker.js?v=1.0.0',
      'js/mermaid_tone.js?v=1.0.1',
      'js/settings_modal.js?v=1.0.1',
      'js/ext_theme_sync.js?v=1.0.0',
    ],
    about: [
      'js/about_dialog.js?v=1.0.1',
    ],
    terminal: [
      'js/terminal_pane.js?v=1.0.0',
    ],
    voice: [
      'js/voice_profiles.js?v=1.0.1',
      'js/speech_stream.js?v=1.0.1',
      'js/voice_input.js?v=1.0.1',
      'js/bar_voice.js?v=1.0.1',
    ],
    search: [
      'js/scrap_quote.js?v=1.0.1',
      'js/scraps_filter.js?v=1.0.1',
      'js/search_workbench.js?v=1.0.1',
      'js/find_replace_engine.js?v=1.0.1',
    ],
    ai: [
      'js/llm_error.js?v=1.0.1',
      'js/builtin_ai.js?v=1.0.1',
      'js/pii_masker.js?v=1.0.0',
      'js/model_router.js?v=1.0.0',
      'js/infographic_prompt.js?v=1.0.1',
      'js/intent_router.js?v=1.0.0',
      'js/ghost_diff.js?v=1.0.1',
      'js/status_ai.js?v=1.0.1',
      'js/result_blocks.js?v=1.0.1',
      'js/first_run.js?v=1.0.1',
    ],
    editorTools: [
      'js/goto_line.js?v=1.0.1',
      'js/html_to_md.js?v=1.0.1',
      'js/mermaid_tone.js?v=1.0.1',
      'js/preview_images.js?v=1.0.1',
      'js/drop_zones.js?v=1.0.1',
      'js/line_operations.js?v=1.0.1',
      'js/comment_toggle.js?v=1.0.1',
      'js/html_comments.js?v=1.0.1',
      'js/editor_zoom.js?v=1.0.1',
      'js/file_anchor.js?v=1.1.0',
      'js/markdown_editing.js?v=1.0.0',
    ],
    outline: [
      'js/doc_outline.js?v=1.0.0',
    ],
  };

  const featureLoadPromises = new Map();
  function ensureFeature(featureName) {
    if (featureLoadPromises.has(featureName)) return featureLoadPromises.get(featureName);
    const scripts = FEATURE_SCRIPTS[featureName];
    if (!scripts || scripts.length === 0) return Promise.resolve();
    const promise = (async () => {
      for (let i = 0; i < scripts.length; i++) {
        await loadScript(scripts[i]);
      }
      if (featureName === 'ai') {
        initStatusAI();
      } else if (featureName === 'editorTools') {
        if (window.FileAnchor) {
          if (typeof window.FileAnchor.init === 'function') window.FileAnchor.init();
          if (typeof window.FileAnchor.scheduleMarks === 'function') window.FileAnchor.scheduleMarks();
        }
      }
    })().catch((err) => {
      featureLoadPromises.delete(featureName);
      throw err;
    });
    featureLoadPromises.set(featureName, promise);
    return promise;
  }

  const modalHydrationPromises = new Map();
  function ensureModalHydrated(modalId, partialPath, onHydrated) {
    const existing = document.getElementById(modalId);
    if (existing) {
      if (typeof onHydrated === 'function') onHydrated(existing);
      return Promise.resolve(existing);
    }
    if (modalHydrationPromises.has(modalId)) return modalHydrationPromises.get(modalId);
    const promise = (async () => {
      await ensureDeferredBootCss();
      const resp = await fetch(partialPath);
      if (!resp.ok) throw new Error(`Failed to load modal partial ${partialPath}: HTTP ${resp.status}`);
      const html = await resp.text();
      let modalEl = document.getElementById(modalId);
      if (!modalEl) {
        const tpl = document.createElement('template');
        tpl.innerHTML = html.trim();
        const host = document.getElementById('app') || document.body;
        host.appendChild(tpl.content);
        modalEl = document.getElementById(modalId);
      }
      if (modalEl) {
        translateDomSubtree(modalEl, false);
        if (typeof updateShortcutLabels === 'function') updateShortcutLabels();
        if (typeof onHydrated === 'function') onHydrated(modalEl);
        if (window.A11y && typeof window.A11y.refresh === 'function') window.A11y.refresh();
      }
      return modalEl;
    })().catch((err) => {
      modalHydrationPromises.delete(modalId);
      throw err;
    });
    modalHydrationPromises.set(modalId, promise);
    return promise;
  }

  let rendererLibsLoadingPromise = null;
  async function ensureRendererLibraries() {
    if (rendererLibsLoaded) return;
    if (rendererLibsLoadingPromise) return rendererLibsLoadingPromise;

    rendererLibsLoadingPromise = (async () => {
      try {
        const tasks = [];
        if (!document.querySelector('link[href*="katex.min.css"]')) {
          tasks.push(loadStylesheet('vendor/katex.min.css'));
        }
        if (!window.markdownit) {
          tasks.push(loadScript('vendor/markdown-it.min.js'));
        }
        if (!window.katex) {
          tasks.push(loadScript('vendor/katex.min.js'));
        }
        if (!window.PreviewMarkdown) {
          tasks.push(loadScript('js/preview_markdown.js'));
        }
        if (!window.PreviewIncremental) {
          tasks.push(loadScript('js/preview_incremental.js'));
        }
        tasks.push(ensureFeature('editorTools'));
        if (tasks.length > 0) {
          await Promise.all(tasks);
        }

        if (window.markdownit && !mdInstance) {
          mdInstance = window.markdownit({
            html: false,
            linkify: true,
            typographer: true,
            breaks: true
          });
          // Allow safe <br> / <br/> line breaks in paragraphs and tables while keeping html: false for XSS safety.
          mdInstance.inline.ruler.before('html_inline', 'allow_br', (state, silent) => {
            if (state.src.charCodeAt(state.pos) !== 0x3C /* < */) return false;
            const match = /^<br\s*\/?>/i.exec(state.src.slice(state.pos));
            if (!match) return false;
            if (!silent) state.push('hardbreak', 'br', 0);
            state.pos += match[0].length;
            return true;
          });
          // Accept `![alt](/path with spaces/x.png)` (preview_images.js), e.g. ~/Library/Application Support.
          window.PreviewImages.installLooseImageRule(mdInstance);
          if (window.PreviewMarkdown) {
            window.PreviewMarkdown.installMathRules(mdInstance);
            window.PreviewMarkdown.installFootnoteRules(mdInstance);
            if (typeof window.PreviewMarkdown.installHeadingAnchorRules === 'function') {
              window.PreviewMarkdown.installHeadingAnchorRules(mdInstance);
            }
          }
        }
        rendererLibsLoaded = true;
      } catch (e) {
        console.warn('Renderer script load error:', e);
      } finally {
        rendererLibsLoadingPromise = null;
      }
    })();

    return rendererLibsLoadingPromise;
  }

  let tablePreviewLoadingPromise = null;
  async function ensureTablePreviewLibrary() {
    if (window.TablePreview) return;
    if (tablePreviewLoadingPromise) return tablePreviewLoadingPromise;
    tablePreviewLoadingPromise = loadScript('js/table_preview.js')
      .catch((e) => {
        console.warn('TablePreview script load error:', e);
      })
      .finally(() => {
        tablePreviewLoadingPromise = null;
      });
    return tablePreviewLoadingPromise;
  }

  let mermaidLoaded = false;
  let mermaidLoadingPromise = null;
  let mermaidAppliedTone = null;

  // The look that is on screen now ('ink' | 'paper'): what the window is painted with, which a Settings preview may have changed
  // before it is saved.
  function currentLook() {
    return document.body && document.body.classList && document.body.classList.contains('look-paper') ? 'paper' : 'ink';
  }

  // The three colours Mermaid's dark tone is drawn with, from the page's own tokens (Mermaid cannot take var(); read only here,
  // when a diagram is about to be drawn, so nothing is measured at start-up).
  function readMermaidPalette() {
    const cs = window.getComputedStyle ? window.getComputedStyle(document.body) : null;
    if (!cs) return null;
    const get = (name) => String(cs.getPropertyValue(name) || '').trim();
    return { background: get('--bg-mermaid-dark'), primary: get('--mermaid-primary'), text: get('--text-mermaid-dark') };
  }

  // (Re)initialises Mermaid when the diagram tone (config.general.mermaidTone, mermaid_tone.js; 'auto' follows the look) is not
  // the one it was last set up with. Returns the tone in force.
  function applyMermaidTone() {
    const tone = window.MermaidTone.resolveTone(config.general && config.general.mermaidTone, currentLook());
    if (window.mermaid && mermaidAppliedTone !== tone) {
      window.mermaid.initialize(window.MermaidTone.mermaidConfig(tone, readMermaidPalette()));
      mermaidAppliedTone = tone;
    }
    return tone;
  }

  // The button on each diagram: flips dark <-> light, remembers it, and redraws the diagrams.
  function flipMermaidTone() {
    if (!config.general) config.general = {};
    config.general.mermaidTone = window.MermaidTone.flipTone(config.general.mermaidTone, currentLook());
    savePersistentConfig();
    renderPreview();
    renderSecondaryPreview();
    if (secondaryAgentPane && secondaryAgentPane.querySelector('.agent-mermaid-overlay')) {
      showAgentMermaidOverlay();
    }
  }

  // The SVG to export. Mermaid draws labels as HTML inside <foreignObject>; the webview marks a canvas that an SVG with a
  // <foreignObject> was drawn on as tainted, so toBlob()/toDataURL() throw and nothing can be copied or saved. The diagram is
  // drawn once more from its source with plain SVG text labels (same theme), and that one is exported. The on-screen diagram is untouched.
  async function mermaidExportSvg(container) {
    const shown = container.querySelector('svg');
    const src = container.dataset && container.dataset.mermaidSrc;
    if (!shown || !src || !window.mermaid) return shown;
    const exportId = 'mermaid-export-' + Date.now();
    const noHtml = '%%{init: {"htmlLabels": false, "flowchart": {"htmlLabels": false}}}%%\n';
    // Front matter (---) has to stay first in the source; the directive goes after it.
    const fm = /^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/.exec(src);
    const code = fm ? fm[0] + noHtml + src.slice(fm[0].length) : noHtml + src;
    try {
      const { svg } = await window.mermaid.render(exportId, code);
      const holder = document.createElement('div');
      holder.innerHTML = svg;
      const el = holder.querySelector('svg');
      if (el && !el.querySelector('foreignObject')) return el;
    } catch (err) {
      console.warn('Plain-label diagram for export failed, using the shown one:', err);
      removeMermaidLeftovers(exportId);
    }
    return shown;
  }

  // A diagram that fails to render leaves Mermaid's own error element ("Syntax error in text") at the end of the page, under the status bar.
  // Mermaid names it after the id it was given (d + id).
  function removeMermaidLeftovers(id) {
    ['d' + id, id].forEach((x) => { const el = document.getElementById(x); if (el && el.parentNode) el.parentNode.removeChild(el); });
  }

  // Rasterizes a Mermaid SVG element to an HTML5 Canvas at high DPI (scale 2)
  async function rasterizeMermaidSvgToCanvas(container) {
    if (!container) throw new Error('Container not found');
    const svgEl = await mermaidExportSvg(container);
    if (!svgEl) throw new Error('SVG element not found in diagram container');

    const svgClone = svgEl.cloneNode(true);
    // Ensure XML namespace attributes
    if (!svgClone.getAttribute('xmlns')) {
      svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }

    // 1. Prioritize viewBox as the native vector dimension of the diagram
    const viewBox = svgEl.getAttribute('viewBox');
    let width = 0;
    let height = 0;
    if (viewBox) {
      const parts = viewBox.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        width = parts[2];
        height = parts[3];
      }
    }

    // 2. Fallback to width/height attributes if not a percentage
    if (width <= 0 || height <= 0) {
      const rawW = svgEl.getAttribute('width') || '';
      const rawH = svgEl.getAttribute('height') || '';
      if (!rawW.includes('%')) width = parseFloat(rawW) || 0;
      if (!rawH.includes('%')) height = parseFloat(rawH) || 0;
    }

    // 3. Fallback to bounding client rect
    if (width <= 0 || height <= 0) {
      const rect = svgEl.getBoundingClientRect();
      width = rect.width || 800;
      height = rect.height || 600;
    }

    if (width <= 0) width = 800;
    if (height <= 0) height = 600;

    // Remove fixed or percentage width/height style on clone so it renders crisply at full resolution
    svgClone.removeAttribute('style');
    svgClone.setAttribute('width', width);
    svgClone.setAttribute('height', height);

    // Determine background color based on container's rendered style or CSS tokens
    const bodyStyle = window.getComputedStyle ? window.getComputedStyle(document.body) : null;
    const darkBg = (bodyStyle && (bodyStyle.getPropertyValue('--bg-mermaid-dark').trim() || bodyStyle.getPropertyValue('--bg-main').trim())) || '';
    const lightBg = (bodyStyle && (bodyStyle.getPropertyValue('--bg-mermaid-light').trim() || bodyStyle.getPropertyValue('--bg-html-page').trim())) || '';
    let bgColor = window.getComputedStyle(container).backgroundColor;
    if (!bgColor || bgColor === 'transparent' || bgColor.includes('(0, 0, 0, 0)')) {
      bgColor = container.classList.contains('tone-dark') ? darkBg : lightBg;
    }
    if (!bgColor || bgColor === 'transparent') {
      bgColor = container.classList.contains('tone-dark') ? (bodyStyle && bodyStyle.getPropertyValue('--page').trim()) || '' : '';
    }

    const svgXml = new XMLSerializer().serializeToString(svgClone);
    const svgBytes = new TextEncoder().encode(svgXml);
    let svgBin = '';
    for (let i = 0; i < svgBytes.length; i++) svgBin += String.fromCharCode(svgBytes[i]);
    const svgBase64 = btoa(svgBin);
    const url = 'data:image/svg+xml;base64,' + svgBase64;

    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
          // Scale to achieve at least 2400px width for crystal-clear diagram export, or 4x scale
          let scale = Math.max(4, Math.round(dpr * 3));
          if (width * scale < 2400) {
            scale = Math.max(scale, Math.ceil(2400 / width));
          }
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(width * scale);
          canvas.height = Math.round(height * scale);
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Failed to get canvas 2d context'));
            return;
          }

          // Fill background
          ctx.fillStyle = bgColor;
          ctx.fillRect(0, 0, canvas.width, canvas.height);

          // Draw high-resolution SVG
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas);
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => {
        reject(new Error('Failed to render SVG image'));
      };
      img.src = url;
    });
  }

  async function writeCanvasPngToClipboard(canvas) {
    if (window.backend && typeof window.backend.copyPNGToClipboard === 'function') {
      const dataUrl = canvas.toDataURL('image/png');
      await window.backend.copyPNGToClipboard(dataUrl);
      return true;
    }
    if (canvas.toBlob && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (blob) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        return true;
      }
    }
    return false;
  }

  // Copy Mermaid diagram as PNG to clipboard
  async function copyMermaidDiagramAsPng(container) {
    try {
      const canvas = await rasterizeMermaidSvgToCanvas(container);
      try {
        const ok = await writeCanvasPngToClipboard(canvas);
        if (ok) {
          showMessage(t('mermaidCopiedImage'), 3000);
          return;
        }
      } catch (clipErr) {
        console.warn('Clipboard write failed:', clipErr);
      }
      downloadCanvasAsPng(canvas, 'diagram.png');
      showMessage('Clipboard access restricted. Downloaded as PNG file instead.', 3000);
    } catch (err) {
      console.warn('Copy diagram error:', err);
      showMessage(t('mermaidExportError', { err: err.message || String(err) }), 4000, { important: true });
    }
  }

  // Save Mermaid diagram as PNG file
  async function saveMermaidDiagramAsPng(container) {
    try {
      const canvas = await rasterizeMermaidSvgToCanvas(container);
      downloadCanvasAsPng(canvas, `diagram_${Date.now()}.png`);
    } catch (err) {
      console.warn('Save diagram error:', err);
      showMessage(t('mermaidExportError', { err: err.message || String(err) }), 4000, { important: true });
    }
  }

  function downloadCanvasAsPng(canvas, filename) {
    const a = document.createElement('a');
    a.download = filename || 'diagram.png';
    a.href = canvas.toDataURL('image/png');
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  async function ensureMermaidLibraries() {
    if (window.mermaid && mermaidLoaded) return;
    if (mermaidLoadingPromise) return mermaidLoadingPromise;

    mermaidLoadingPromise = (async () => {
      try {
        if (!window.mermaid) {
          await loadScript('vendor/mermaid.min.js');
        }
        if (window.mermaid) {
          applyMermaidTone();
          mermaidLoaded = true;
        }
      } catch (e) {
        console.warn('Mermaid load error:', e);
      } finally {
        mermaidLoadingPromise = null;
      }
    })();

    return mermaidLoadingPromise;
  }

  // --- Autonomous Memory Reclaimer (OS WorkingSet & Go Heap Compression) ---
  let memoryTrimTimer = null;
  function isVoiceRecordingNow() {
    return !!(window.VoiceInput && typeof window.VoiceInput.isRecording === 'function' && window.VoiceInput.isRecording());
  }
  function scheduleMemoryTrim(delayMs = 60000) {
    clearTimeout(memoryTrimTimer);
    if (isVoiceRecordingNow()) return;
    memoryTrimTimer = setTimeout(() => {
      if (!document.hidden || isVoiceRecordingNow()) return;
      triggerMemoryTrimNow();
    }, delayMs);
  }

  let lastStatusText = null;
  let lastStatusCharCount = 0;

  function triggerMemoryTrimNow() {
    clearTimeout(memoryTrimTimer);
    if (isVoiceRecordingNow()) return;
    lastStatusText = null;
    if (typeof htmlPreviewImgCache !== 'undefined' && htmlPreviewImgCache.clear) {
      htmlPreviewImgCache.clear();
    }
    if (typeof charMirrors !== 'undefined') {
      clearCharPixelMirrorTexts();
    }
    if (agentBridge && typeof agentBridge.trimIdleMemory === 'function') {
      agentBridge.trimIdleMemory();
    }
    if (window.backend && window.backend.trimMemory) {
      try {
        window.backend.trimMemory();
      } catch (_) {}
    }
  }

  // Only schedule trimming when the window is actually hidden (tray/minimized), never on transient blur,
  // and cancel immediately when returning so warm standby summon stays instant.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      scheduleMemoryTrim(60000);
    } else {
      clearTimeout(memoryTrimTimer);
    }
  });
  window.addEventListener('focus', () => {
    clearTimeout(memoryTrimTimer);
  });

  // Per-tab undo/redo history manager (js/tab_undo_history.js).
  // Preserves independent undo/redo stacks across tab switches and split-pane views
  // without relying on Chromium's shared-textarea undo buffer.
  const tabUndoHistory = (typeof window !== 'undefined' && window.TabUndoHistory && typeof window.TabUndoHistory.createManager === 'function')
    ? window.TabUndoHistory.createManager()
    : null;
  let suppressAutoHistoryDepth = 0;
  let isApplyingUndoRedo = false;
  let cachedPrimaryScrollTop = 0;
  let cachedSecondaryScrollTop = 0;
  const pendingBeforeInput = new WeakMap();
  const pendingCompositionSnap = new WeakMap();

  function getCachedScrollTop(editor) {
    return editor === editorSecondary ? cachedSecondaryScrollTop : cachedPrimaryScrollTop;
  }

  function recordAutoHistory(editor, tab) {
    if (!tabUndoHistory || !editor || !tab || isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) return;
    const bi = pendingBeforeInput.get(editor);
    if (bi) pendingBeforeInput.delete(editor);
    const bulkAtomic = !!(editor.__sykiBulkInsertAtomic);
    tabUndoHistory.record(tab.id, editor.value, {
      selBefore: bi ? { start: bi.start, end: bi.end } : undefined,
      selAfter: { start: editor.selectionStart, end: editor.selectionEnd },
      scrollTop: getCachedScrollTop(editor),
      atomic: !!(bulkAtomic || (bi && bi.atomic)),
    });
  }

  function recordAtomicTabEdit(editor, beforeText, selBefore) {
    if (!tabUndoHistory || !editor) return;
    const tabId = getTabIdForEditor(editor);
    if (!tabId || editor.value === beforeText) return;
    tabUndoHistory.record(tabId, editor.value, {
      prevText: beforeText,
      selBefore: selBefore,
      selAfter: { start: editor.selectionStart, end: editor.selectionEnd },
      scrollTop: getCachedScrollTop(editor),
      atomic: true,
    });
  }

  function applyTabUndoRedo(editor, direction) {
    if (!tabUndoHistory || !editor) return false;
    const tabId = getTabIdForEditor(editor);
    const tab = getTab(tabId);
    if (!tab) return false;
    const res = direction === 'redo'
      ? tabUndoHistory.redo(tabId, editor.value)
      : tabUndoHistory.undo(tabId, editor.value);
    if (!res) return false;

    isApplyingUndoRedo = true;
    suppressAutoHistoryDepth++;
    try {
      clearGhostText();
      editor.value = res.text;
      try {
        editor.setSelectionRange(res.selStart, res.selEnd);
      } catch (_) {
        editor.selectionStart = res.selStart;
        editor.selectionEnd = res.selEnd;
      }
      if (typeof res.scrollTop === 'number' && !isNaN(res.scrollTop)) {
        editor.scrollTop = res.scrollTop;
      }
      if (editor === editorSecondary) {
        cachedSecondaryScrollTop = editor.scrollTop || 0;
      } else {
        cachedPrimaryScrollTop = editor.scrollTop || 0;
      }
      if (imeGuardianInstance && typeof imeGuardianInstance.invalidateFenceCache === 'function') {
        imeGuardianInstance.invalidateFenceCache();
      }
      tab.content = res.text;
      tab.cursorPos = res.selStart;

      const nextDirty = !(tab.diskSig && window.DiskSync && window.DiskSync.sum(res.text) === tab.diskSig);
      if (tab.isDirty !== nextDirty) {
        tab.isDirty = nextDirty;
        patchTabItem(tab.id);
      }

      if (tab.isAutoTitle && !tab.path) {
        const headSlice = res.text.slice(0, 1024);
        if (tab._lastTitleHead !== headSlice) {
          tab._lastTitleHead = headSlice;
          const newTitle = deriveTitleFromContent(headSlice);
          if (newTitle && tab.title !== `${newTitle}.md`) {
            tab.title = `${newTitle}.md`;
            syncSecondaryTitle(tab);
            patchTabItem(tab.id);
            updateHeaderTitle();
          }
        }
      }

      if (isSplitMode && secondaryViewMode === 'editor' && secondaryTabId === activeTabId) {
        if (editor === editorEl && editorSecondary && editorSecondary.value !== editorEl.value) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        } else if (editor === editorSecondary && editorEl && editorEl.value !== editorSecondary.value) {
          mirrorEditorText(editorEl, editorSecondary);
          scheduleUpdateLineNumbers();
        }
      }

      if (editor === editorSecondary) {
        scheduleUpdateSecondaryLineNumbers();
      } else {
        scheduleUpdateLineNumbers();
      }
      scheduleUpdateStatusBar();
      armAutoSave(tab);
      saveSessionDebounced();
      if (isSplitMode || isPreviewMode) {
        debouncedLivePreview();
      }
      syncCodeBlockIMEMode(editor);
      return true;
    } finally {
      suppressAutoHistoryDepth--;
      isApplyingUndoRedo = false;
    }
  }

  function handleUndoRedoKeydown(editor, e) {
    if (!tabUndoHistory || !editor) return false;
    if (e.isComposing || e.keyCode === 229 || isComposing) return false;
    const key = (e.key || '').toLowerCase();
    const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    const isUndo = mod && !e.shiftKey && key === 'z';
    const isRedo = (mod && e.shiftKey && key === 'z') || (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && key === 'y');
    if (!isUndo && !isRedo) return false;
    e.preventDefault();
    e.stopPropagation();
    applyTabUndoRedo(editor, isUndo ? 'undo' : 'redo');
    return true;
  }

  // Chromium drops the space that follows the insertion point when the inserted text itself
  // contains whitespace (seen with an overflow:hidden ancestor). Replacing that space together
  // with the selection keeps it, in a single undo step.
  // A long many-line text does not go through the 'insertText' command: Chromium applies it line by line, each line costing a pass
  // over the whole note and an input event of its own (2,000 lines froze the window for ~6 s, 4,000 for ~20 s). bulk_insert.js
  // inserts it as one editing step (still one Ctrl+Z) with a single input event.
  function execInsertTextExact(editor, text) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const before = editor.value;
    const next = before.charAt(end);
    const guard = next === ' ' && /\s/.test(text);
    if (guard) editor.setSelectionRange(start, end + 1);
    const payload = guard ? text + next : text;
    const bulk = !!(window.BulkInsert && window.BulkInsert.wanted(payload, before));
    if (!(bulk ? window.BulkInsert.exec(editor, payload) : document.execCommand('insertText', false, payload))) {
      if (guard) editor.setSelectionRange(start, end);
      return false;
    }
    const expected = before.substring(0, start) + text + before.substring(end);
    if (editor.value !== expected) editor.value = expected;
    const caret = start + text.length;
    editor.setSelectionRange(caret, caret);
    return true;
  }

  // True when the editor has the focus after focus() was asked of it: only then does the insertText command go into it. An editor that
  // cannot be focused (the full preview covers it) leaves the focus where it was - in the ask bar's input, say - and the text would
  // go there, with the fix-up in execInsertTextExact then setting the note's text behind its back (and the undo history with it).
  // The caller puts the text in itself then.
  function takesInsertCommand(editor) {
    return document.activeElement === editor;
  }

  // Undo/Redo Friendly Text Insertion & Range Replacement
  function insertTextWithUndo(text, targetEditor) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return;
    const trackHistory = suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = trackHistory ? { start: editor.selectionStart, end: editor.selectionEnd } : null;
    suppressAutoHistoryDepth++;
    try {
      editor.focus();
      let success = false;
      try {
        success = takesInsertCommand(editor) && execInsertTextExact(editor, text);
      } catch (e) {
        success = false;
      }
      if (!success) {
        // Fallback if browser environment restricts execCommand
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        const val = editor.value;
        editor.value = val.substring(0, start) + text + val.substring(end);
        editor.selectionStart = start + text.length;
        editor.selectionEnd = start + text.length;
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  // Replaces [from, to) of the editor's text with `text` as ONE undo step and leaves the caret after it. Every edit of a range
  // must go through here (or insertTextWithUndo): a programmatic `editor.value = ...` throws the textarea's whole undo history
  // away, so Ctrl+Z would then do nothing at all, not even for what was typed before. Focuses the editor (execCommand needs that).
  function replaceRangeWithUndo(editor, from, to, text) {
    const trackHistory = suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = trackHistory ? { start: editor.selectionStart, end: editor.selectionEnd } : null;
    suppressAutoHistoryDepth++;
    try {
      editor.setSelectionRange(from, to);
      insertTextWithUndo(text, editor);
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  // Restore what an asynchronously arriving LLM result would otherwise disturb:
  // the user's focus target, selection (incl. direction) and editor scroll.
  function restoreEditorUserContext(editor, snap, newStart, newEnd) {
    const len = editor.value.length;
    const s = Math.max(0, Math.min(len, newStart));
    const e = Math.max(s, Math.min(len, newEnd));
    try {
      if (snap.dir && snap.dir !== 'none' && typeof editor.setSelectionRange === 'function') {
        editor.setSelectionRange(s, e, snap.dir);
      } else {
        editor.selectionStart = s;
        editor.selectionEnd = e;
      }
    } catch (err) {
      editor.selectionStart = editor.selectionEnd = s;
    }
    editor.scrollTop = snap.scrollTop;
    if (snap.activeEl && snap.activeEl !== editor && typeof snap.activeEl.focus === 'function') {
      try {
        snap.activeEl.focus();
      } catch (err) {
        /* element is gone; nothing to restore */
      }
    }
  }

  // The same "a few seconds of amber glow" cue slot_agent.js uses for {{ }} / {{ @agent }}
  // task results (ghost_diff.js: a band over just the rows that changed), reused here so every
  // place AI-generated text lands via an anchor — Ctrl+L, [[ @llm ]] Auto Selector tasks (both
  // go through startLlmTask below), Ctrl+K rewrite, Alt+C correction, voice, OCR, Mermaid, ...
  // — gets the same visual confirmation, not just slot/agent tasks. See replaceAnchorWithUndo.
  // [start, end) is the text that landed, as the textarea now holds it. Harmless wherever
  // there is no layout (tests, a tab that never made it onto a real pane): then there is no cue.
  function flashGhostDiff(editor, start, end) {
    if (!editor || !window.GhostDiff) return;
    // Nothing was added (a cancelled or failed request put the note back): there is no changed row to mark.
    if (!(end > start)) return;
    window.GhostDiff.flash(editor, start, end, { durationMs: config.ghost_diff_duration_ms || 4000 });
  }
  // Sibling modules that put text into the note themselves (Quick Actions) mark it the same way.
  window.flashGhostDiff = flashGhostDiff;

  // What really goes in when the waiting text \`anchor\` (found at \`at\` in \`text\`) is taken out for \`replacement\`. An ask under a line waits
  // with its own line breaks in front ("\n\n[AI Generating: x...]\n"). Taking it out for nothing (a failure, a cancel) also takes the
  // break that kept whatever follows on its own line: another request's waiting text, or a line typed on the empty line the ask
  // opened, would be glued to the line above it, and the answer that comes later would be appended to that line. One break stays then.
  function anchorGap(text, at, anchor, replacement) {
    if (replacement !== '' || anchor.charAt(0) !== '\n') return replacement;
    const before = at > 0 ? text.charAt(at - 1) : '';
    const after = text.charAt(at + anchor.length);
    if (before === '' || before === '\n' || after === '' || after === '\n') return replacement;
    return '\n';
  }

  // What goes on the end of the note for a result whose waiting text is gone (deleted, or taken out by Ctrl+Z): on lines of its own, a
  // blank line after what is there. The line breaks already there count: the note's own last ones, and those a result brings with it
  // (an ask's answer opens with a blank line and closes with a break; a task's result block too). They used to be added on top of
  // each other, and the result landed after three or four blank lines.
  function endOfNoteInsertion(text, replacement) {
    const own = (/^\n*/.exec(replacement) || [''])[0].length; // breaks the result opens with
    const have = text === '' ? 2 : (/\n*$/.exec(text) || [''])[0].length; // breaks the note ends with (an empty note needs none)
    const surplus = Math.max(0, Math.min(own, have + own - 2)); // those of the result that would make a second blank line
    const body = replacement.slice(surplus);
    return '\n'.repeat(Math.max(0, 2 - have - (own - surplus))) + body + (body.endsWith('\n') ? '' : '\n');
  }

  function replaceAnchorWithUndo(anchorId, replacementText, targetEditor) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return false;

    // Snapshot BEFORE focus()/setSelectionRange clobber it. The status text
    // promises "typing enabled", so the merge must be invisible to a user who
    // has moved on (Find box, CLI bar, settings, the other pane...).
    const snap = {
      activeEl: document.activeElement,
      start: editor.selectionStart,
      end: editor.selectionEnd,
      dir: editor.selectionDirection || 'none',
      scrollTop: editor.scrollTop || 0
    };

    const trackHistory = suppressAutoHistoryDepth === 0;
    const beforeVal = editor.value;
    const selBefore = { start: snap.start, end: snap.end };
    let replacedAnchor = false;
    suppressAutoHistoryDepth++;
    try {
      editor.focus();
      const currentVal = editor.value;
      const anchorIdx = currentVal.indexOf(anchorId);
      if (anchorIdx !== -1) {
        replacementText = anchorGap(currentVal, anchorIdx, anchorId, replacementText);
        const anchorEnd = anchorIdx + anchorId.length;
        const delta = replacementText.length - anchorId.length;
        // Before the anchor: untouched. After it: slide by the length delta.
        // At/inside it (the user is waiting right there): keep today's behavior of
        // landing just after the inserted text.
        const mapOffset = (off) => {
          if (off < anchorIdx) return off;
          if (off >= anchorEnd) return off + delta;
          return anchorIdx + replacementText.length;
        };

        editor.setSelectionRange(anchorIdx, anchorEnd);
        let success = false;
        try {
          success = takesInsertCommand(editor) && execInsertTextExact(editor, replacementText);
        } catch (e) {
          success = false;
        }
        if (!success) {
          // A function, so that "$&", "$$", "$`" and "$'" in a model's answer stay what they are
          editor.value = currentVal.replace(anchorId, () => replacementText);
        }
        restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
        // The length that actually went in: the textarea stores line breaks as \n, so it can differ from replacementText.length.
        flashGhostDiff(editor, anchorIdx, anchorIdx + Math.max(0, editor.value.length - (currentVal.length - anchorId.length)));
        replacedAnchor = true;
      } else {
        // If anchor was removed/missing, append to the end
        const appendAt = currentVal.length;
        const insertion = endOfNoteInsertion(currentVal, replacementText);
        editor.setSelectionRange(appendAt, appendAt);
        insertTextWithUndo(insertion, editor);
        const mapOffset = (off) => (off >= appendAt ? off + insertion.length : off);
        restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
        flashGhostDiff(editor, appendAt, editor.value.length);
        replacedAnchor = false;
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, beforeVal, selBefore);
    return replacedAnchor;
  }

  // ---- The waiting text of an AI request: one per request, and never part of a saved file ----

  // The label of the text a request leaves in the note while it waits ("AI Correcting...", "Transcribing Image (Gemini)...").
  // Every rewrite says the same, and an answer, a cancel and a restore all find their text with indexOf, i.e. the FIRST such text in
  // the note: with two waiting in one note the answers landed on each other's place. A label that is already taken in this note (in
  // its text, or by a request still waiting there) therefore gets a number ("AI Correcting... 2"); the first one keeps the plain look.
  function uniqueAnchorLabel(tabId, label) {
    const text = getTabText(tabId) || '';
    const waiting = [];
    pendingLLMRequests.forEach((info) => { if (info.tabId === tabId && info.anchorId) waiting.push(info.anchorId); });
    const taken = (candidate) => {
      const anchor = `[${candidate}]`;
      return text.includes(anchor) || waiting.some((w) => w.includes(anchor) || anchor.includes(w));
    };
    if (!taken(label)) return label;
    for (let n = 2; ; n++) {
      const candidate = `${label} ${n}`;
      if (!taken(candidate)) return candidate;
    }
  }

  // True when `text` (the span a rewrite or correction is about to take) holds the waiting text of a request in this note that has not
  // been answered yet: an ask, a rewrite, an image being read, a command task. The words are compared without the line breaks an
  // ask's waiting text carries, so a selection that starts or ends on the label itself counts too.
  function holdsWaitingAnchor(tabId, text) {
    if (!text) return false;
    const holds = (info) => {
      const label = info && info.tabId === tabId && typeof info.anchorId === 'string' ? info.anchorId.trim() : '';
      return label !== '' && text.indexOf(label) !== -1;
    };
    for (const info of pendingLLMRequests.values()) if (holds(info)) return true;
    return false;
  }

  // The text of a note as it belongs on disk and in the saved session. The waiting text of an ask, rewrite, correction or pasted
  // image whose answer has not come yet is not the person's note: it is swapped back for what it replaced (their own words, or
  // nothing). Otherwise the file kept "[AI Correcting...]" where their sentence had been when the answer never arrived (the note
  // closed, the app quit, the request lost), and the sentence was nowhere. Requests register what to put back as `persistRestore`
  // (and `persistedText` when more than the anchor was inserted). Returns tab.content itself when nothing is waiting.
  function persistedContent(tab) {
    const content = tab.content;
    if (pendingLLMRequests.size === 0 || typeof content !== 'string') return content;
    let out = content;
    // the newest first: a rewrite can have taken an older request's waiting text into its own original
    const waiting = Array.from(pendingLLMRequests.values()).reverse();
    for (const info of waiting) {
      if (info.tabId !== tab.id || typeof info.persistRestore !== 'string') continue;
      const shown = info.persistedText || info.anchorId;
      const at = shown ? out.indexOf(shown) : -1;
      if (at !== -1) out = out.slice(0, at) + anchorGap(out, at, shown, info.persistRestore) + out.slice(at + shown.length);
    }
    return out;
  }

  // Finds anchorId in the tab identified by tabId and replaces it with replacement (or
  // appends replacement if the anchor is no longer there), wherever that tab currently lives:
  // the active pane, the secondary pane, or neither (a background tab, edited as a plain
  // string). This is __onLLMResult's own three-branch dispatch, pulled out so
  // SykiBridge.replaceAnchor (used by voice_input.js / file_anchor.js) shares the exact
  // same behavior instead of re-implementing it. Returns false only when tabId names a tab
  // that no longer exists.
  // baseline ({ content, dirty }, optional): the note as it was before the request put its waiting text in, and whether it was
  // modified then. When the replacement brings the note back to exactly that text (a failure, a cancel), it is as unmodified as it
  // was; a note the person changed meanwhile, or whose waiting text moved, stays modified.
  function applyAnchorReplacement(tabId, anchorId, replacement, baseline) {
    const targetTab = getTab(tabId);
    if (!targetTab) return false;

    // The same note in both panes: the answer lands in the pane the person is working in, so the highlight (a few seconds of amber
    // band) is drawn where they are looking - not always in the left one. The other pane is brought up to date either way.
    const inSecondaryEditor = isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && !!editorSecondary;
    if (tabId === activeTabId && !(inSecondaryEditor && getActiveEditor() === editorSecondary)) {
      replaceAnchorWithUndo(anchorId, replacement, editorEl);

      targetTab.content = editorEl.value;
      targetTab.isDirty = true;
      renderTabs();
      cachedLineCount = 0;
      updateLineNumbers();
      updateStatusBar();
      if (isPreviewMode) renderPreview();
      if (isSplitMode && secondaryTabId === targetTab.id) {
        if (secondaryViewMode === 'preview') {
          renderSecondaryPreview();
        } else if (editorSecondary && editorSecondary.value !== editorEl.value) {
          mirrorEditorText(editorSecondary, editorEl);
          updateSecondaryLineNumbers();
        }
      }
    } else if (inSecondaryEditor) {
      replaceAnchorWithUndo(anchorId, replacement, editorSecondary);

      targetTab.content = editorSecondary.value;
      targetTab.isDirty = true;
      renderTabs();
      updateSecondaryLineNumbers();
      updateStatusBar();
      if (targetTab.id === activeTabId) {
        mirrorEditorText(editorEl, editorSecondary);
        cachedLineCount = 0;
        updateLineNumbers();
        if (isPreviewMode) renderPreview();
      }
    } else {
      const at = targetTab.content.indexOf(anchorId);
      if (at !== -1) {
        const put = anchorGap(targetTab.content, at, anchorId, replacement);
        // A function, so that "$&", "$$", "$`" and "$'" in the replacement stay what they are
        targetTab.content = targetTab.content.replace(anchorId, () => put);
      } else {
        targetTab.content += endOfNoteInsertion(targetTab.content, replacement);
      }
      targetTab.isDirty = true;
      renderTabs();
      // The note is shown only as the right pane's preview: that preview still held the waiting text.
      if (isSplitMode && secondaryViewMode === 'preview' && tabId === secondaryTabId) renderSecondaryPreview();
    }
    if (baseline && typeof baseline.content === 'string' && targetTab.content === baseline.content && targetTab.isDirty !== !!baseline.dirty) {
      targetTab.isDirty = !!baseline.dirty;
      renderTabs();
    }
    return true;
  }

  // --- Line Operations (delegated to js/line_operations.js) ---
  function executeMoveLine(editor, direction) {
    if (!editor) return;
    const lo = window.LineOperations;
    if (!lo) {
      ensureFeature('editorTools').then(() => {
        if (window.LineOperations) executeMoveLine(editor, direction);
      }).catch(() => {});
      return;
    }
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;

    if (direction === 'up') {
      const res = lo.computeMoveLineUp(val, start, end);
      if (!res) return; // At top

      editor.focus();
      editor.setSelectionRange(res.prevLineStart, res.lineEnd);
      let success = false;
      try {
        success = document.execCommand('insertText', false, res.newBlock);
      } catch (e) {}
      if (!success) {
        editor.value = res.value;
      }
      editor.setSelectionRange(res.selectionStart, res.selectionEnd);
    } else if (direction === 'down') {
      const res = lo.computeMoveLineDown(val, start, end);
      if (!res) return; // At bottom

      editor.focus();
      editor.setSelectionRange(res.lineStart, res.nextLineEnd);
      let success = false;
      try {
        success = document.execCommand('insertText', false, res.newBlock);
      } catch (e) {}
      if (!success) {
        editor.value = res.value;
      }
      editor.setSelectionRange(res.selectionStart, res.selectionEnd);
    }

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function executeDuplicateLine(editor, direction) {
    if (!editor) return;
    const lo = window.LineOperations;
    if (!lo) {
      ensureFeature('editorTools').then(() => {
        if (window.LineOperations) executeDuplicateLine(editor, direction);
      }).catch(() => {});
      return;
    }
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const res = direction === 'down'
      ? lo.computeDuplicateLineDown(val, start, end)
      : lo.computeDuplicateLineUp(val, start, end);

    editor.focus();
    editor.setSelectionRange(res.insertPos, res.insertPos);
    let success = false;
    try {
      success = document.execCommand('insertText', false, res.toInsert);
    } catch (e) {}
    if (!success) {
      editor.value = res.value;
    }
    editor.setSelectionRange(res.selectionStart, res.selectionEnd);

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function executeDeleteLine(editor) {
    if (!editor) return;
    const lo = window.LineOperations;
    if (!lo) {
      ensureFeature('editorTools').then(() => {
        if (window.LineOperations) executeDeleteLine(editor);
      }).catch(() => {});
      return;
    }
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const res = lo.computeDeleteLine(val, start, end);

    editor.focus();
    editor.setSelectionRange(res.deleteStart, res.deleteEnd);
    let success = false;
    try {
      success = document.execCommand('delete');
    } catch (e) {}
    if (!success) {
      editor.value = res.value;
    }
    const newPos = Math.min(res.selectionStart, editor.value.length);
    editor.setSelectionRange(newPos, newPos);

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function executeInsertLine(editor, position) {
    if (!editor) return;
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;

    editor.focus();
    if (position === 'below') {
      let lineEnd = val.indexOf('\n', end);
      if (lineEnd === -1) lineEnd = val.length;
      editor.setSelectionRange(lineEnd, lineEnd);
      insertTextWithUndo('\n', editor);
    } else { // 'above'
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      editor.setSelectionRange(lineStart, lineStart);
      insertTextWithUndo('\n', editor);
      editor.setSelectionRange(lineStart, lineStart);
    }

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  // --- Result blocks (result_blocks.js): go to the next / previous one, copy, delete or confirm the one at the caret ---
  // "Confirm" drops the two marker lines and keeps the text; "delete" drops the whole block. Each is ONE undo step
  // (Ctrl+Z brings the block back). The commands are in the palette and can be given keys in Settings -> Shortcuts.
  const RESULT_ACTIONS = ['resultNext', 'resultPrev', 'resultCopy', 'resultDelete', 'resultConfirm'];

  // Replaces text[start, end) of the editor as one step of the browser's own undo history, then tells the app the
  // text changed (line numbers, tab state, autosave). Setting .value would drop the undo history, so that is only the
  // fallback when the editing command is refused.
  function replaceEditorRange(editor, start, end, replacement) {
    const before = editor.value;
    const expected = before.slice(0, start) + replacement + before.slice(end);
    editor.focus();
    editor.setSelectionRange(start, end);
    try {
      if (replacement) insertTextWithUndo(replacement, editor);
      else document.execCommand('delete');
    } catch (e) { /* checked below */ }
    if (editor.value !== expected) editor.value = expected;
    const caret = Math.min(start, editor.value.length);
    editor.setSelectionRange(caret, caret);
    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function runResultAction(action) {
    const RB = window.ResultBlocks;
    const editor = getActiveEditor();
    if (!RB || !editor) return;
    // With the preview over the editor there is no caret to start from.
    if (editor === editorEl && isPreviewMode) {
      showMessage(t('resultNeedsEditor'), 3000);
      return;
    }
    const text = editor.value;

    if (action === 'resultNext' || action === 'resultPrev') {
      const blocks = RB.findResultBlocks(text);
      const block = RB.pickBlock(blocks, editor.selectionStart, action === 'resultNext' ? 1 : -1);
      if (!block) {
        showMessage(t('resultNone'), 3000);
        return;
      }
      gotoLineNumber(block.openLine + 1); // also scrolls it into view, huge notes included
      scheduleUpdateStatusBar();
      showMessage(t('resultAt', { n: blocks.indexOf(block) + 1, total: blocks.length }), 2500);
      return;
    }

    const block = RB.blockAt(text, editor.selectionStart);
    if (!block) {
      showMessage(t('resultNoneAtCaret'), 3000);
      return;
    }
    if (!block.closed) {
      showMessage(t('resultUnclosed'), 5000);
      return;
    }

    if (action === 'resultCopy') {
      const body = RB.bodyText(text, block);
      if (!body) {
        showMessage(t('resultEmptyBody'), 3000);
        return;
      }
      copyTextToClipboard(body).then((ok) => showMessage(ok ? t('resultCopied') : t('resultCopyFailed'), 2500, ok ? undefined : { important: true }));
      return;
    }

    let edit;
    if (action === 'resultDelete') {
      const range = RB.deleteRange(text, block);
      edit = range && { start: range.start, end: range.end, replacement: '' };
    } else {
      edit = RB.confirmEdit(text, block);
    }
    if (!edit) return;
    replaceEditorRange(editor, edit.start, edit.end, edit.replacement);
    showMessage(action === 'resultDelete' ? t('resultDeleted') : t('resultConfirmed'), 5000);
  }

  // The five palette entries. Each description ends with "({sc})", the action's current key (dropped when it has none).
  function resultBlockPaletteCommands() {
    const svg = (inner) => '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
    const entries = [
      ['resultNext', 'cmd_result_next', 'cmdPaletteResultNext', 'cmdPaletteResultNextDesc', '<polyline points="6 9 12 15 18 9"/><line x1="6" y1="19" x2="18" y2="19"/>'],
      ['resultPrev', 'cmd_result_prev', 'cmdPaletteResultPrev', 'cmdPaletteResultPrevDesc', '<polyline points="18 15 12 9 6 15"/><line x1="6" y1="5" x2="18" y2="5"/>'],
      ['resultCopy', 'cmd_result_copy', 'cmdPaletteResultCopy', 'cmdPaletteResultCopyDesc', '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'],
      ['resultDelete', 'cmd_result_delete', 'cmdPaletteResultDelete', 'cmdPaletteResultDeleteDesc', '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'],
      ['resultConfirm', 'cmd_result_confirm', 'cmdPaletteResultConfirm', 'cmdPaletteResultConfirmDesc', '<circle cx="12" cy="12" r="9"/><polyline points="8 12 11 15 16 9"/>']
    ];
    return entries.map((e) => ({
      id: e[1],
      title: t(e[2]),
      desc: paletteDescWithShortcut(e[3], e[0]),
      iconSvg: svg(e[4]),
      action: () => runResultAction(e[0])
    }));
  }

  // Ctrl+/ (Cmd+/): the lines of the selection become HTML comments, or back. comment_toggle.js decides (style:
  // general.commentStyle, 'line' or 'block'); the edit is one undo step. Lines left alone and refusals are told.
  function executeToggleComment(editor) {
    if (!editor) return;
    if (!window.CommentToggle) {
      ensureFeature('editorTools').then(() => {
        if (window.CommentToggle) executeToggleComment(editor);
      }).catch(() => {});
      return;
    }
    const style = config.general && config.general.commentStyle === 'block' ? 'block' : 'line';
    const r = window.CommentToggle.toggleComment(editor.value, editor.selectionStart, editor.selectionEnd, style);
    if (r.status === 'refused') {
      let msg = t('commentToggleUnsafe');
      if (r.reason === 'unclosed') msg = t('commentToggleUnclosed');
      else if (r.reason === 'terminator') msg = t('commentToggleTerminator');
      else if (r.reason === 'marker') msg = t('commentToggleMarker');
      else if (r.reason === 'overlap') msg = t('commentToggleOverlap');
      else if (r.reason === 'tags') msg = t('commentToggleTags');
      showMessage(msg, 4500);
      return;
    }
    if (r.status === 'commented' || r.status === 'uncommented') {
      editor.focus();
      editor.setSelectionRange(r.start, r.end);
      insertTextWithUndo(r.replacement, editor);
      editor.setSelectionRange(r.selStart, r.selEnd);
      onEditorInput(editor);
      hideCursorAura(true);
      triggerCursorAuraDebounced();
    }
    const lines = r.skipped.slice(0, 5).join(', ') + (r.skipped.length > 5 ? ', ...' : '');
    if (r.skipped.length) showMessage(t('commentToggleSkipped', { lines }), 4500);
    else if (r.status === 'nothing') showMessage(t(r.reason === 'tags' ? 'commentToggleTagsOnly' : 'commentToggleNothing'), 2500);
  }

  const MARKDOWN_FORMAT_ACTIONS = [
    'formatBold', 'formatItalic', 'formatStrikethrough', 'formatInlineCode', 'formatLink',
    'formatHeading1', 'formatHeading2', 'formatHeading3', 'formatHeading4', 'formatHeading5', 'formatHeading6',
    'formatBulletList', 'formatOrderedList', 'formatTaskList'
  ];

  let editorToolsWarmScheduled = false;
  function warmEditorToolsLazily() {
    if (window.MarkdownEditing || editorToolsWarmScheduled) return;
    editorToolsWarmScheduled = true;
    const kick = () => {
      if (!window.MarkdownEditing) {
        ensureFeature('editorTools').catch(() => {});
      }
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(kick, { timeout: 1500 });
    } else {
      setTimeout(kick, 600);
    }
  }

  function applyMarkdownEditResult(editor, r) {
    if (!editor || !r) return false;
    if (!r.noop) {
      const before = editor.value;
      const selBefore = { start: editor.selectionStart, end: editor.selectionEnd };
      suppressAutoHistoryDepth++;
      try {
        replaceRangeWithUndo(editor, r.start, r.end, r.replacement);
        editor.setSelectionRange(r.selStart, r.selEnd);
      } finally {
        suppressAutoHistoryDepth--;
      }
      recordAtomicTabEdit(editor, before, selBefore);
    } else {
      editor.setSelectionRange(r.selStart, r.selEnd);
    }
    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
    return true;
  }

  function executeMarkdownFormat(editor, action) {
    if (!editor || !action) return;
    if (!window.MarkdownEditing) {
      ensureFeature('editorTools').then(() => {
        if (window.MarkdownEditing) executeMarkdownFormat(editor, action);
      }).catch(() => {});
      return;
    }
    const r = window.MarkdownEditing.applyFormatAction(action, editor.value, editor.selectionStart, editor.selectionEnd);
    if (!r) return;
    editor.focus();
    applyMarkdownEditResult(editor, r);
  }

  function markdownFormatPaletteCommands() {
    const svg = (body) => '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
    const specs = [
      ['formatBold', 'cmd_format_bold', 'cmdPaletteFormatBold', 'cmdPaletteFormatBoldDesc', '<path d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/><path d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/>'],
      ['formatItalic', 'cmd_format_italic', 'cmdPaletteFormatItalic', 'cmdPaletteFormatItalicDesc', '<line x1="19" y1="4" x2="10" y2="4"/><line x1="14" y1="20" x2="5" y2="20"/><line x1="15" y1="4" x2="9" y2="20"/>'],
      ['formatStrikethrough', 'cmd_format_strikethrough', 'cmdPaletteFormatStrikethrough', 'cmdPaletteFormatStrikethroughDesc', '<path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" y1="12" x2="20" y2="12"/>'],
      ['formatInlineCode', 'cmd_format_inline_code', 'cmdPaletteFormatInlineCode', 'cmdPaletteFormatInlineCodeDesc', '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>'],
      ['formatLink', 'cmd_format_link', 'cmdPaletteFormatLink', 'cmdPaletteFormatLinkDesc', '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'],
      ['formatHeading1', 'cmd_format_h1', 'cmdPaletteFormatHeading1', 'cmdPaletteFormatHeading1Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="m17 12 3-2v8"/>'],
      ['formatHeading2', 'cmd_format_h2', 'cmdPaletteFormatHeading2', 'cmdPaletteFormatHeading2Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1"/>'],
      ['formatHeading3', 'cmd_format_h3', 'cmdPaletteFormatHeading3', 'cmdPaletteFormatHeading3Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2"/><path d="M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2"/>'],
      ['formatHeading4', 'cmd_format_h4', 'cmdPaletteFormatHeading4', 'cmdPaletteFormatHeading4Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M17 10v4h4"/><path d="M21 10v8"/>'],
      ['formatHeading5', 'cmd_format_h5', 'cmdPaletteFormatHeading5', 'cmdPaletteFormatHeading5Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M21 10h-4v4h3a2 2 0 0 1 0 4h-3"/>'],
      ['formatHeading6', 'cmd_format_h6', 'cmdPaletteFormatHeading6', 'cmdPaletteFormatHeading6Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><circle cx="19" cy="16" r="2"/><path d="M20 10c-2 0-3 2-3 6"/>'],
      ['formatBulletList', 'cmd_format_bullet_list', 'cmdPaletteFormatBulletList', 'cmdPaletteFormatBulletListDesc', '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>'],
      ['formatOrderedList', 'cmd_format_ordered_list', 'cmdPaletteFormatOrderedList', 'cmdPaletteFormatOrderedListDesc', '<line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><path d="M4 6h1v4"/><path d="M4 10h2"/><path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/>'],
      ['formatTaskList', 'cmd_format_task_list', 'cmdPaletteFormatTaskList', 'cmdPaletteFormatTaskListDesc', '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>']
    ];
    return specs.map((s) => ({
      id: s[1],
      title: t(s[2]),
      desc: paletteDescWithShortcut(s[3], s[0]),
      iconSvg: svg(s[4]),
      action: () => executeMarkdownFormat(getActiveEditor(), s[0])
    }));
  }

  function getFormattedDateTime(format) {
    const now = new Date();
    const YYYY = now.getFullYear();
    const MM = String(now.getMonth() + 1).padStart(2, '0');
    const DD = String(now.getDate()).padStart(2, '0');
    const HH = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');

    if (format === 'header') {
      return `# ${YYYY}-${MM}-${DD} ${HH}:${mm}\n\n`;
    }
    return `${YYYY}/${MM}/${DD} ${HH}:${mm}:${ss}`;
  }

  // Zero-Taxonomy: Derive clean filename / tab title (no ".md") from the note; the rules live in note_title.js.
  // This runs on every keystroke for auto-titled unsaved tabs; the module reads at most 200 lines.

  function deriveTitleFromContent(text) {
    if (!text || !window.NoteTitle) return '';
    return window.NoteTitle.deriveTitle(text);
  }

  // Tab Operations
  // background (RPC tab.new --background): the tab is added to the bar and nothing else moves (no selection, no focus).
  // A file that is already open is not opened twice (Ctrl+O, the palette, a drop, the file given at start-up, `syki file.md` on a
  // running instance): its tab is brought forward and comes back instead. A second copy would keep its own text and later save
  // it over the first copy's edits. The text the caller has just read from the file goes into that tab when the tab holds no unsaved
  // text (the file may have changed on disk since the tab was filled: a Git pull, another editor, a session restored after a change,
  // and the next save would write the older text over it); a tab with unsaved text keeps it (see adoptDiskText).
  let bootInitializing = false;

  function createTab(title, content, path, encoding, background) {
    const alreadyOpen = path ? findTabByPath(path) : null;
    if (alreadyOpen) {
      const adopted = adoptDiskText(alreadyOpen, content);
      if (!(background && activeTabId && getTab(activeTabId))) showTab(alreadyOpen.id);
      if (!background) {
        const key = adopted === 'refreshed' ? 'tabAlreadyOpenReloaded' : (adopted === 'kept' ? 'tabAlreadyOpenUnsaved' : 'tabAlreadyOpen');
        showMessage(t(key, { title: alreadyOpen.title || '' }), 2500);
      }
      return alreadyOpen;
    }
    const tabId = genReqId('tab_');
    const initialContent = content !== undefined ? content : getFormattedDateTime('header');

    let isAutoTitle = false;
    let initialTitle = title;
    if (!initialTitle && !path) {
      isAutoTitle = true;
      const derived = deriveTitleFromContent(initialContent);
      initialTitle = derived ? `${derived}.md` : `${t('untitled')}-${tabCounter++}.md`;
    } else if (!initialTitle) {
      initialTitle = `${t('untitled')}-${tabCounter++}.md`;
    }

    const newTab = {
      id: tabId,
      title: initialTitle,
      isAutoTitle: isAutoTitle,
      path: path || '',
      content: initialContent,
      isDirty: false,
      encoding: encoding || 'UTF-8',
      cursorPos: initialContent.length
    };
    // A tab opened from a file remembers what the file holds and its line ending (see rememberDiskText).
    if (path && content !== undefined) rememberDiskText(newTab, initialContent);

    tabs.push(newTab);
    if (tabUndoHistory) tabUndoHistory.syncBaseline(newTab.id, initialContent);
    if (!(background && activeTabId && getTab(activeTabId))) {
      showTab(tabId);
      if (!bootInitializing) {
        const activeEd = getActiveEditor();
        if (activeEd && typeof activeEd.focus === 'function') activeEd.focus();
      }
    } else {
      renderTabs();
    }
    saveSessionDebounced();
    return newTab;
  }

  // Puts a tab on screen in the pane the user is working in.
  function showTab(tabId) {
    if (paneForSelect() === 'secondary') {
      selectSecondaryTab(tabId);
    } else {
      selectTab(tabId);
    }
  }

  function updatePaneFocusClasses() {
    let changed = false;
    if (editorPane) {
      const wantPrimary = !isSplitMode || activePane === 'primary';
      if (editorPane.classList.contains('pane-focused') !== wantPrimary) {
        editorPane.classList.toggle('pane-focused', wantPrimary);
        changed = true;
      }
    }
    if (secondaryPane) {
      const wantSecondary = isSplitMode && activePane === 'secondary';
      if (secondaryPane.classList.contains('pane-focused') !== wantSecondary) {
        secondaryPane.classList.toggle('pane-focused', wantSecondary);
        changed = true;
      }
    }
    if (changed && document.body.classList.contains('tabs-top') && typeof drawTabs === 'function') drawTabs();
  }

  function selectTab(tabId) {
    // An id that names no tab changes nothing: it used to be stored in activeTabId before the lookup, which left the
    // app with no valid active tab until the user clicked one.
    if (!getTab(tabId)) return;
    clearGhostText();
    if (activeTabId) {
      const prevTab = getTab(activeTabId);
      if (prevTab && editorEl) {
        prevTab.content = editorEl.value;
        prevTab.cursorPos = editorEl.selectionStart;
      }
    }

    if (window.EditLedger && typeof window.EditLedger.flushForEditor === 'function') window.EditLedger.flushForEditor(editorEl);
    if (tabUndoHistory && activeTabId) tabUndoHistory.flush(activeTabId);
    if (window.Activity) window.Activity.flushEdit(); // the stretch of writing in the note that is leaving
    activeTabId = tabId;
    const tab = getTab(tabId);
    if (!tab) return;

    // A result's highlight belongs to the note it landed in, not to whatever this textarea shows next.
    if (window.GhostDiff) window.GhostDiff.clear(editorEl);
    editorEl.value = tab.content;
    if (tabUndoHistory) {
      tabUndoHistory.syncBaseline(tab.id, tab.content);
      tabUndoHistory.flush(tab.id);
    }
    if (!bootInitializing) {
      const pos = tab.cursorPos !== undefined ? tab.cursorPos : tab.content.length;
      editorEl.selectionStart = pos;
      editorEl.selectionEnd = pos;
    }

    statEncoding.textContent = tab.encoding;
    activePane = 'primary';
    updatePaneFocusClasses();
    renderTabs();
    cachedLineCount = 0;
    if (bootInitializing) {
      scheduleUpdateLineNumbers();
      scheduleUpdateStatusBar();
    } else {
      updateLineNumbers();
      updateStatusBar();
    }

    if (isPreviewMode) {
      renderPreview();
    }
    if (isSplitMode && secondaryViewMode === 'preview') {
      secondaryTabId = tabId;
      updateSecondaryPane();
    }
    saveSessionDebounced();
    hideCursorAura(true);
    triggerCursorAuraDebounced();

    if (window.backend && window.backend.watchActiveFile) {
      if (tab.path) {
        window.backend.watchActiveFile(tab.path);
      } else {
        window.backend.unwatchActiveFile();
      }
    }

    if (editorEl && !bootInitializing) {
      editorEl.focus();
    }
    followAskBarToActiveTab();
    scheduleOutlineRefresh();
  }

  window.getCurrentTabPath = function () {
    const tab = getTab(activeTabId);
    return tab ? (tab.path || '') : '';
  };

  window.getActiveEditorEl = function () {
    return getActiveEditor();
  };

  function selectSecondaryTab(tabId) {
    clearGhostText();
    if (secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor') {
        prevSecTab.content = editorSecondary.value;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }

    if (window.EditLedger && typeof window.EditLedger.flushForEditor === 'function') window.EditLedger.flushForEditor(editorSecondary);
    if (tabUndoHistory && secondaryTabId) tabUndoHistory.flush(secondaryTabId);
    secondaryTabId = tabId;
    const tab = getTab(tabId);
    if (!tab) return;
    if (tabUndoHistory) {
      tabUndoHistory.syncBaseline(tab.id, tab.content || '');
      tabUndoHistory.flush(tab.id);
    }

    activePane = 'secondary';
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    updateStatusBar();
    saveSessionDebounced();
    if (editorSecondary && secondaryViewMode === 'editor') {
      editorSecondary.focus();
    }
    followAskBarToActiveTab();
  }

  // A note was chosen: a click on a tab, Enter on one, a row of the list of all tabs. `pane` is the page the choice is for: the strip that was
  // clicked says it ('primary' = the left strip, 'secondary' = the right one); the list of all tabs and Ctrl+Tab say nothing and get the
  // page you are working in (paneForSelect). Alt+click always opens the note in the right page, from either strip.
  function handleTabClick(tabId, altKey = false, pane) {
    if (altKey) {
      openSplitEditor(tabId);
      return;
    }
    if (!isSplitMode) {
      selectTab(tabId);
      editorEl.focus();
      return;
    }

    if (pane && document.body.classList.contains('tabs-top')) pane = undefined;
    const target = pane || paneForSelect();
    if (target === 'secondary' && secondaryViewMode === 'editor') {
      if (tabId === secondaryTabId) {
        activePane = 'secondary';
        if (editorSecondary) editorSecondary.focus();
        updatePaneFocusClasses();
        renderTabs();
        updateStatusBar();
      } else {
        selectSecondaryTab(tabId);
      }
    } else {
      // the left page (also when a preview stands beside it: the preview follows, selectTab sees to it)
      if (tabId === activeTabId) {
        activePane = 'primary';
        editorEl.focus();
        updatePaneFocusClasses();
        renderTabs();
        updateStatusBar();
      } else {
        selectTab(tabId);
        editorEl.focus();
      }
    }
  }

  // The Save / Don't save / Cancel question for closing a note with unsaved text. Resolves to 'saved' (the note was written),
  // 'discard' (Don't save: its text is to be thrown away) or 'cancel' (Cancel, or the save was cancelled or failed: keep the note).
  // While the question is up the note is marked closePrompt: an automatic save would write the very text "Don't save" is about to
  // throw away, however long the person takes to answer. A second close request for the same note is declined at once by
  // confirmSaveDialog and must not lift the mark of the first one.
  async function askToSaveBeforeClosing(tab) {
    const owner = !tab.closePrompt;
    tab.closePrompt = true;
    let outcome = 'cancel';
    try {
      const action = await confirmSaveDialog(tab.title);
      if (action === 'dontsave') outcome = 'discard';
      else if (action === 'save' && (await saveTab(tab, false))) outcome = 'saved';
    } finally {
      if (owner) {
        tab.closePrompt = false;
        // The note stays: the autosave that came due while the question was up was skipped, so start it again.
        if (outcome === 'cancel' && getTab(tab.id) === tab && tab.isDirty) armAutoSave(tab);
      }
    }
    return outcome;
  }

  // The user's way to close a tab: a tab with unsaved changes asks first (Save / Don't save / Cancel).
  async function closeTab(tabId, e) {
    if (e) e.stopPropagation();
    const tab = getTab(tabId);
    if (!tab) return;

    if (tab.isDirty) {
      if ((await askToSaveBeforeClosing(tab)) === 'cancel') {
        return; // Cancel, or the save was cancelled or failed: keep the tab open
      }
      // 'saved', or 'discard' (Don't save): proceed to close the tab
    }

    removeTab(tabId);
  }

  // What a closed note's waiting requests can never do is put their answer anywhere: they are settled now, so the task list does not
  // keep showing them as "Running" (and the status bar counting them) until the answer or the 180 s watchdog arrives. A late answer
  // finds nothing waiting for it.
  function settleRequestsOfClosedTab(tabId) {
    Array.from(pendingLLMRequests.entries()).forEach(([reqId, info]) => {
      if (!info || info.tabId !== tabId) return;
      pendingLLMRequests.delete(reqId);
      clearPendingLLMTimer(reqId);
      finishLlmTask(reqId, info, 'canceled');
    });
    updateLLMIndicator();
  }

  // Takes a tab out without asking anything (closeTab asks; the RPC tab.close decides for itself). The index is
  // looked up now, not before a dialog: tabs may have come and gone while the prompt was open.
  function removeTab(tabId) {
    const tabIndex = tabs.findIndex(t => t.id === tabId);
    if (tabIndex === -1) return false;

    tabs.splice(tabIndex, 1);
    if (tabUndoHistory) tabUndoHistory.deleteTab(tabId);
    settleRequestsOfClosedTab(tabId);
    if (rpcAutoSaveTimers) {
      clearTimeout(rpcAutoSaveTimers.get(tabId));
      rpcAutoSaveTimers.delete(tabId);
    }
    if (isSplitMode && secondaryTabId === tabId) {
      const remaining = tabs.filter(t => t.id !== tabId);
      if (remaining.length > 0) {
        secondaryTabId = remaining[0].id;
        updateSecondaryPane();
      } else {
        closeSecondaryPane();
      }
    }
    if (tabs.length === 0) {
      createTab();
    } else if (activeTabId === tabId) {
      const nextIndex = Math.max(0, tabIndex - 1);
      selectTab(tabs[nextIndex].id);
    } else {
      renderTabs();
      saveSessionDebounced();
    }
    scheduleMemoryTrim(1000);
  }

  function getTab(tabId) {
    return tabs.find(t => t.id === tabId);
  }

  // Get the currently focused editor element ('primary' or 'secondary')
  function getActiveEditor() {
    if (isSplitMode && activePane === 'secondary' && secondaryViewMode === 'editor' && editorSecondary) {
      return editorSecondary;
    }
    return editorEl;
  }

  window.refocusActiveEditor = function () {
    const editor = getActiveEditor();
    if (editor && typeof editor.focus === 'function') {
      try { window.focus(); } catch (_) {}
      editor.focus();
    }
  };

  window.__onWindowRestored = function () {
    window.refocusActiveEditor();
    if (typeof verifyRestoredTabsAgainstDisk === 'function') {
      setTimeout(verifyRestoredTabsAgainstDisk, 500);
    }
  };

  window.__onNewTabRequested = function () {
    createTab();
    window.refocusActiveEditor();
  };

  // Get the tab corresponding to the currently active pane
  function getActiveTab() {
    if (isSplitMode && activePane === 'secondary' && secondaryTabId) {
      return getTab(secondaryTabId) || getTab(activeTabId);
    }
    return getTab(activeTabId);
  }

  let contextMenuTargetTabId = null; // the note a right-click on a tab named, for "Open to the Side"; any other right-click clears it

  // Which page a choice of a note goes to (a click on a tab with no strip of its own to say, Ctrl+Tab, the list of all tabs, a note that
  // has just been opened): the right page only when it is a second note page and the person is working in it. A preview beside the note
  // is never chosen from: it follows the left page (design D5), so with it on screen this is always the left.
  function paneForSelect() {
    return isSplitMode && secondaryViewMode === 'editor' && activePane === 'secondary' ? 'secondary' : 'primary';
  }

  // The note the list of all tabs marks as the open one: the page you are working in.
  function focusedTabId() {
    return paneForSelect() === 'secondary' ? secondaryTabId : activeTabId;
  }

  // Tab strip overflow (tab_overflow.js): "+" and the All tabs button stay in reach, cut-off ends fade, each strip's selected tab is scrolled
  // into view. The tabs stand in columns on the window's edges (the left page's strip and, with two note pages, the right page's: one
  // shared list), and the list of all tabs opens beside the left strip.
  // renderTabs tells it what changed (a strip does not depend on which page has the focus: each marks its own page's note); with tabs that
  // fit it draws nothing. Built on first use
  // (null when the page has no tab_overflow.js or no #tabs-scroll).
  // Where the list of all tabs hangs: beside the left strip as it is when it is open. The strip widens over the text under the pointer, and
  // the list opened from the palette or a key (the pointer far away) must not be placed at the width of the collapsed strip, nor sit in
  // the middle of the text once the pointer leaves the strip it was opened from.
  function stripListAnchor() {
    const root = document.getElementById('tab-index-left');
    return {
      getBoundingClientRect() {
        const box = root.getBoundingClientRect();
        const open = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(root).getPropertyValue('--tab-open-w')) : NaN;
        const width = Math.max(box.width, open || 0);
        return { left: box.left, top: box.top, right: box.left + width, bottom: box.bottom, width, height: box.height };
      }
    };
  }
  function getTabOverflow() {
    if (tabOverflow === undefined) {
      const rightScroll = document.getElementById('tabs-scroll-right');
      const rightList = document.getElementById('tabs-list-right');
      const strips = [{ scrollEl: document.getElementById('tabs-scroll'), listEl: tabsListEl, getActiveId: () => activeTabId }];
      if (rightScroll && rightList) strips.push({ scrollEl: rightScroll, listEl: rightList, getActiveId: () => secondaryTabId });
      tabOverflow = window.TabOverflow ? window.TabOverflow.create({
        scrollEl: strips[0].scrollEl,
        listEl: tabsListEl,
        strips,
        panelPlacement: 'side',
        panelAnchor: stripListAnchor,
        newBtn: document.getElementById('btn-new-tab'),
        allBtn: document.getElementById('btn-all-tabs'),
        getTabs: () => tabs,
        getActiveId: focusedTabId,
        onSelect: (tabId) => handleTabClick(tabId),
        // the All tabs button hides itself when the tabs fit: a keyboard user who pressed Esc in the list has the editor, not the page
        focusFallback: () => { const ed = getActiveEditor(); if (ed && ed.focus) ed.focus(); },
        label: (key) => t(key)
      }) : null;
    }
    return tabOverflow;
  }
  function notifyTabOverflow() {
    const overflow = getTabOverflow();
    if (overflow) overflow.update({ focusedIds: [activeTabId, secondaryTabId], count: tabs.length });
  }

  // The file name of the note on screen (the left page's), in the header (#header-title; css/chrome.css lays it out). The text is written
  // when it changed.
  let headerTitleEl = null;
  let headerTitleText = null;
  function updateHeaderTitle() {
    if (!headerTitleEl) headerTitleEl = document.getElementById('header-title');
    if (!headerTitleEl) return;
    const tab = typeof getTab === 'function' ? getTab(activeTabId) : null;
    const text = tab && tab.title ? String(tab.title) : '';
    if (text === headerTitleText) return;
    headerTitleText = text;
    headerTitleEl.textContent = text;
  }

  // Where the text of the note starts (the width of the number gutter plus the margin), for the title in the header: css/chrome.css works
  // --linenum-w out from these two numbers. They are set on the header, not on the page: a property that changes on the root restyles
  // every element of the page, and the page of a long note has a hundred thousand of them.
  let headerGutterDigits = -1;
  function noteHeaderGutterDigits(digits) {
    if (digits === headerGutterDigits) return;
    headerGutterDigits = digits;
    const header = document.getElementById('header');
    if (header && header.style && typeof header.style.setProperty === 'function') header.style.setProperty('--linenum-digits', String(digits > 4 ? digits : 0));
  }

  // ---- The index tabs (v2): one element per note, made once, written only when its note changed (js/tab_strip.js, css/style.css) ----
  // renderTabs() is called from ~40 places (every open, close, switch, save and rename). It used to throw the list away and build it
  // again each time; now it brings the elements it already has to the state of tabs[] and writes only what differs: a call that
  // changes nothing writes nothing, a tab with the keyboard focus keeps it, and typing never pays for it (the dot of a note that turns
  // unsaved is patchTabItem, once).
  // Which strips the view shows (TabStrip.stripsFor): <main id="workspace" data-tabs> says it for the stylesheet (none: the preview alone, no
  // strip at all), and the right strip is hidden unless there are two note pages. Cheap to repeat: it writes only when the view changed.
  function syncStripMode() {
    const view = window.TabStrip
      ? window.TabStrip.stripsFor({ isPreviewMode, isSplitMode, secondaryViewMode })
      : { mode: 'left', left: true, right: false };
    if (view.mode !== stripMode) {
      stripMode = view.mode;
      if (workspaceEl) workspaceEl.setAttribute('data-tabs', view.mode);
      const right = tabStrips[1];
      if (right.root) right.root.hidden = !view.right;
      if (view.right) measureStripGap();
    }
    return view;
  }

  // The right strip stands left of the scrollbar of the right page, which is as wide as the system draws it (15px on Windows, nothing
  // for a Mac's overlay scrollbars): measured once, the first time the strip is shown, on a box made for it and thrown away (nothing is
  // measured at start). The stylesheet's --tab-strip-gap-right is the least room it keeps; the strip only ever moves further out.
  function measureStripGap() {
    if (stripGapMeasured || bootInitializing) return;
    stripGapMeasured = true;
    const right = tabStrips[1].root;
    if (!right || !right.style || typeof right.style.setProperty !== 'function' || !document.body || !document.createElement) return;
    try {
      const probe = document.createElement('div');
      if (!probe.style) return;
      probe.style.cssText = 'position:absolute;visibility:hidden;width:100px;height:100px;overflow:scroll;top:0;left:0;pointer-events:none';
      document.body.appendChild(probe);
      const width = probe.offsetWidth - probe.clientWidth;
      detachNode(probe);
      if (width > 0 && width < 40) right.style.setProperty('--tab-scrollbar-w', width + 'px');
    } catch (err) { /* the strip keeps its stylesheet gap */ }
  }

  function setStyleVar(el, name, value) {
    if (el.style && typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  }

  function detachNode(node) {
    if (!node) return;
    if (typeof node.remove === 'function') node.remove();
    else if (node.parentElement && typeof node.parentElement.removeChild === 'function') node.parentElement.removeChild(node);
  }

  function setTabFlag(el, view, name, on) {
    if (view[name] === on) return;
    view[name] = on;
    el.classList.toggle(name, on);
  }

  // Writes what differs between the tab and its element. `selectedIndex` is the strip's selected tab (-1: none).
  function isSecondaryOpenTab(tabId) {
    if (!document.body.classList.contains('tabs-top') || !isSplitMode || secondaryViewMode === 'agent') return false;
    const primaryIsActive = !(secondaryViewMode === 'editor' && activePane === 'secondary');
    const otherId = primaryIsActive ? secondaryTabId : activeTabId;
    const activeId = primaryIsActive ? activeTabId : secondaryTabId;
    return !!otherId && otherId !== activeId && tabId === otherId;
  }

  function updateTabEl(el, tab, index, selectedIndex) {
    const v = tabViews.get(el);
    const active = index === selectedIndex;
    const dirty = !!tab.isDirty;
    const conflict = !!(tab.diskConflict || (tab.saveFailed && tab.isDirty));
    setTabFlag(el, v, 'active', active);
    setTabFlag(el, v, 'is-dirty', dirty);
    setTabFlag(el, v, 'has-conflict', conflict);
    setTabFlag(el, v, 'active-secondary', !active && isSecondaryOpenTab(tab.id));

    const title = tab.title || '';
    if (v.title !== title) {
      v.titleEl.textContent = title;
      v.title = title;
    }
    const tip = tab.path || tab.title || '';
    if (v.tip !== tip) {
      el.title = tip;
      v.tip = tip;
    }

    // The unsaved dot and the "!" are elements that exist only while they apply (flows and tests look for them); the stylesheet puts
    // them after the name (flex order), so they are appended here.
    const hostEl = v.selectEl || el;
    if (dirty !== !!v.dotEl) {
      if (dirty) {
        v.dotEl = document.createElement('span');
        v.dotEl.className = 'tab-dirty-dot';
        v.dotEl.textContent = '●';
        hostEl.appendChild(v.dotEl);
      } else {
        detachNode(v.dotEl);
        v.dotEl = null;
      }
    }
    // the file changed on disk under this note's unsaved text (Ctrl+S asks what to do), or the last save did not work (the text is
    // only in this tab until a save does)
    const warnTitle = conflict ? t(tab.diskConflict ? 'diskConflictTabTitle' : 'saveFailedTabTitle') : '';
    if (warnTitle !== v.warnTitle) {
      if (!conflict) {
        detachNode(v.warnEl);
        v.warnEl = null;
      } else {
        if (!v.warnEl) {
          v.warnEl = document.createElement('span');
          v.warnEl.className = 'tab-conflict-mark';
          v.warnEl.textContent = '!';
          hostEl.appendChild(v.warnEl);
        }
        v.warnEl.title = warnTitle;
      }
      v.warnTitle = warnTitle;
    }

    // one tab stop: the selected tab (the arrow keys move the focus along the rest, tabindex -1)
    const tabindex = active ? '0' : '-1';
    if (v.tabindex !== tabindex) {
      hostEl.setAttribute('tabindex', tabindex);
      hostEl.setAttribute('aria-selected', active ? 'true' : 'false');
      v.tabindex = tabindex;
    }
    // the shading: how far this tab is from the selected one (css/style.css fills the tab by it)
    const d = window.TabStrip ? window.TabStrip.distanceOf(index, selectedIndex) : 12;
    if (v.d !== d) {
      setStyleVar(el, '--d', String(d));
      v.d = d;
    }
  }

  function focusTabItem(el, opts) {
    if (!el) return;
    const v = tabViews.get(el);
    const target = (v && v.selectEl) || el;
    if (target && typeof target.focus === 'function') target.focus(opts);
  }

  function makeTabEl(tab, strip) {
    const id = tab.id;
    const el = document.createElement('div');
    el.className = 'tab-item';
    el.dataset.tabId = id;
    el.setAttribute('role', 'none');
    el.addEventListener('contextmenu', () => {
      contextMenuTargetTabId = id;
    });
    el.addEventListener('pointerdown', (e) => onTabPointerDown(e, el, id, strip));
    el.addEventListener('dblclick', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tab-close')) return;
      const targetTab = getTab(id);
      if (targetTab) {
        saveTabNow(targetTab, true);
      }
    });

    const selectEl = document.createElement('button');
    selectEl.type = 'button';
    selectEl.className = 'tab-select';
    selectEl.setAttribute('role', 'tab');
    selectEl.setAttribute('aria-selected', 'false');
    selectEl.setAttribute('tabindex', '-1');

    const titleEl = document.createElement('span');
    titleEl.className = 'tab-title';
    selectEl.appendChild(titleEl);
    el.appendChild(selectEl);

    const closeEl = document.createElement('button');
    closeEl.type = 'button';
    closeEl.className = 'tab-close';
    closeEl.textContent = '×';
    closeEl.title = t('closeTabTitle');
    closeEl.setAttribute('data-i18n-title', 'closeTabTitle'); // applyLanguage() retitles it when the UI language changes
    closeEl.onclick = (e) => {
      const viaKeyboard = !!(e && e.detail === 0);
      const at = tabs.findIndex((x) => x.id === id);
      Promise.resolve(closeTab(id, e)).then(() => {
        if (!viaKeyboard || tabs.some((x) => x.id === id)) return;
        const now = document.activeElement;
        if (now && now !== document.body) return;
        const left = tabs.map((x) => x.id);
        const next = left.length ? strip.els.get(left[Math.min(Math.max(0, at), left.length - 1)]) : null;
        if (next) focusTabItem(next);
      });
    };
    el.appendChild(closeEl);

    tabViews.set(el, { selectEl, titleEl, closeEl, dotEl: null, warnEl: null, title: undefined, tip: undefined, warnTitle: '', tabindex: '-1', d: -1 });
    return el;
  }

  // Brings the strips to the state of tabs[]: the left one always, the right one while it is shown. Returns nothing; does not touch the
  // title in the header, the autosave item or the overflow module (renderTabs does).
  function drawTabs() {
    const view = syncStripMode();
    tabStrips.forEach((strip) => {
      if (!strip.listEl || (strip.side === 'right' && !view.right)) return;
      drawStrip(strip);
    });
  }

  function drawStrip(strip) {
    const { listEl, els } = strip;
    if (strip.side === 'right' && isSplitMode && secondaryViewMode === 'agent') {
      els.clear();
      const ctrl = ensureAgentController();
      if (ctrl) ctrl.renderRightTabs(listEl);
      return;
    }
    const selectedId = strip.selected();
    const effectiveId = (strip.side === 'left' && document.body.classList.contains('tabs-top') && isSplitMode && secondaryViewMode === 'editor' && activePane === 'secondary')
      ? secondaryTabId
      : selectedId;
    const selectedIndex = tabs.findIndex((x) => x.id === effectiveId);
    // A tab with the keyboard focus keeps it when the list had to change shape (a tab closed or moved): the element is the same, but
    // taking it out of the list and putting it back drops the focus.
    const focused = document.activeElement;
    const focusedId = focused ? tabIdOfNode(focused, strip) : null;
    const focusedClose = !!(focusedId !== null && focused && focused.closest && focused.closest('.tab-close'));
    let structural = false;
    if (window.TabStrip) {
      structural = window.TabStrip.reconcile(listEl, tabs, els, {
        keyOf: (x) => x.id,
        make: (x) => makeTabEl(x, strip),
        update: (el, x, i) => updateTabEl(el, x, i, selectedIndex)
      }).structural;
    } else {
      // a page without js/tab_strip.js still draws its tabs: the same elements, put back one by one
      const keep = new Set();
      listEl.innerHTML = '';
      tabs.forEach((x, i) => {
        let el = els.get(x.id);
        if (!el) { el = makeTabEl(x, strip); els.set(x.id, el); }
        keep.add(x.id);
        updateTabEl(el, x, i, selectedIndex);
        listEl.appendChild(el);
      });
      Array.from(els.keys()).forEach((id) => { if (!keep.has(id)) els.delete(id); });
      structural = true;
    }
    if (structural && focusedId !== null) {
      const el = els.get(focusedId);
      const v = el ? tabViews.get(el) : null;
      const target = focusedClose ? (v && v.closeEl) : ((v && v.selectEl) || el);
      if (target && document.activeElement !== target && (!document.activeElement || document.activeElement === document.body)) target.focus({ preventScroll: true });
    }
  }

  // The note's own tab, brought up to date in every strip that has one: the dot of a note that has just turned unsaved, its name while the
  // first line is being typed. One element per strip is written, and only the first time something changes.
  function patchTabItem(tabId) {
    const tab = getTab(tabId);
    if (!tab) return;
    tabStrips.forEach((strip) => {
      const el = strip.els.get(tabId);
      if (!el) return;
      const selectedId = strip.selected();
      updateTabEl(el, tab, tabs.indexOf(tab), tabs.findIndex((x) => x.id === selectedId));
    });
  }

  // The name of a note that is shown in the right page's title (above its text), kept in step with the note's tab: one place for every site
  // that renames or saves a note. With `withPath` the tooltip (the file) is brought up to date too.
  function syncSecondaryTitle(tab, withPath) {
    if (secondaryViewMode === 'agent') return;
    if (!tab || !isSplitMode || secondaryTabId !== tab.id || !secondaryPaneTitle) return;
    secondaryPaneTitle.textContent = tab.title || t('untitled');
    if (withPath) secondaryPaneTitle.title = tab.path || tab.title || '';
  }

  // Reordering by dragging a tab (the pointer events of WebView2 are reliable where HTML5 drag and drop is not): a press that moves 4px
  // is a drag, a press that does not is a click. The strip is a column, so it is the pointer's height that picks the place. The order is
  // the notes' order, so both strips show the move. A drag is let go of (nothing moves) by Esc, by the pointer leaving the strip by more
  // than DRAG_LEAVE_PX, or by the system taking the pointer away (pointercancel); a press that did not become a drag is a click.
  const DRAG_LEAVE_PX = 56;
  function onTabPointerDown(e, tabEl, tabId, strip) {
    // Only primary mouse button and not clicking on the close button
    if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('.tab-close'))) return;
    if (e.target && e.target.closest && e.target.closest('.tab-conflict-mark')) {
      e.preventDefault();
      e.stopPropagation();
      const tab = getTab(tabId);
      if (tab) {
        saveTabNow(tab, false);
      }
      return;
    }
    strip = strip || tabStrips[0];

    const startX = e.clientX;
    const startY = e.clientY;
    let isDragging = false;
    let drop = null; // { id, after } where the dragged tab would land

    const clearMarks = () => {
      tabStrips.forEach((st) => st.els.forEach((el) => el.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom')));
    };

    // Is the pointer well away from this strip (its box, as wide as it is now, and a margin)? Then the drop is off.
    const farFromStrip = (ev) => {
      const box = strip.root && strip.root.getBoundingClientRect ? strip.root.getBoundingClientRect() : null;
      if (!box || !(box.width > 0)) return false;
      return ev.clientX < box.left - DRAG_LEAVE_PX || ev.clientX > box.right + DRAG_LEAVE_PX || ev.clientY < box.top - DRAG_LEAVE_PX || ev.clientY > box.bottom + DRAG_LEAVE_PX;
    };

    const onPointerMove = (moveEv) => {
      if (!isDragging) {
        if (Math.abs(moveEv.clientX - startX) > 4 || Math.abs(moveEv.clientY - startY) > 4) {
          isDragging = true;
          try {
            tabEl.setPointerCapture(e.pointerId);
          } catch (_) {}
          tabEl.classList.add('dragging');
        } else {
          return;
        }
      }
      const rects = tabs.map((x) => {
        const el = strip.els.get(x.id);
        const r = el ? el.getBoundingClientRect() : { top: 0, bottom: 0 };
        return { id: x.id, top: r.top, bottom: r.bottom };
      });
      const next = window.TabStrip && !farFromStrip(moveEv) ? window.TabStrip.dropTarget(rects, moveEv.clientY, tabId) : null;
      if (next && drop && next.id === drop.id && next.after === drop.after) return;
      if (!next && !drop) return;
      strip.els.forEach((el) => el.classList.remove('drag-over-top', 'drag-over-bottom'));
      drop = next;
      const targetEl = drop ? strip.els.get(drop.id) : null;
      if (targetEl) targetEl.classList.add(drop.after ? 'drag-over-bottom' : 'drag-over-top');
    };

    const finish = (apply) => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onDragKey, true);
      try {
        if (tabEl.hasPointerCapture(e.pointerId)) tabEl.releasePointerCapture(e.pointerId);
      } catch (_) {}

      if (isDragging) {
        clearMarks();
        const order = apply && drop && window.TabStrip ? window.TabStrip.reorder(tabs.map((x) => x.id), tabId, drop.id, drop.after) : null;
        if (order) {
          const byId = new Map(tabs.map((x) => [x.id, x]));
          tabs.splice(0, tabs.length, ...order.map((id) => byId.get(id)));
          renderTabs();
          saveSessionDebounced();
        }
        // The press gave the dragged tab the focus, and a strip with the focus in it stays open: the note has it back, as after a click.
        const held = document.activeElement;
        if (held && tabStrips.some((st) => tabIdOfNode(held, st) !== null)) {
          const ed = getActiveEditor();
          if (ed && typeof ed.focus === 'function') ed.focus();
        }
      } else if (apply) {
        // Normal click without drag threshold
        handleTabClick(tabId, e.altKey, strip.pane);
      }
    };
    const onPointerUp = () => finish(true);
    const onPointerCancel = () => finish(false);
    // Esc while dragging lets the tab go where it was; it does not reach the editor behind it.
    const onDragKey = (ev) => {
      if (ev.key !== 'Escape' || !isDragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onDragKey, true);
  }

  // The id of the tab a node of a strip belongs to (the tab itself, or something inside it), or null.
  function tabIdOfNode(node, strip) {
    const els = (strip || tabStrips[0]).els;
    for (let n = node; n; n = n.parentElement) {
      if (n.dataset && n.dataset.tabId !== undefined && els.get(n.dataset.tabId) === n) return n.dataset.tabId;
    }
    return null;
  }

  // The keyboard in a strip (one handler per list; the focus moves with the arrow keys and nothing is chosen until Enter, because
  // choosing a note is not free). Esc is the page's: it takes the focus back to the note (chrome_overlay.js leaveBar). Enter chooses for
  // the page this strip belongs to.
  tabStrips.forEach((strip) => {
    if (!strip.listEl) return;
    strip.listEl.addEventListener('keydown', (e) => {
      const id = tabIdOfNode(e.target, strip);
      if (id === null || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.target && e.target.closest && e.target.closest('.tab-close')) return;
        e.preventDefault();
        handleTabClick(id, e.altKey, strip.pane);
        return;
      }
      if (e.altKey) return;
      const ids = tabs.map((x) => x.id);
      if (e.key === 'Delete') {
        e.preventDefault();
        const at = ids.indexOf(id);
        // A tab that was not the open note leaves the keyboard with nothing to stand on: the one that took its place gets the focus
        // (closing the open note gives the focus to the note, as every close does).
        Promise.resolve(closeTab(id)).then(() => {
          const now = document.activeElement;
          if (now && now !== document.body) return;
          const left = tabs.map((x) => x.id);
          const next = left.length ? strip.els.get(left[Math.min(at, left.length - 1)]) : null;
          if (next) focusTabItem(next);
        });
        return;
      }
      const to = window.TabStrip ? window.TabStrip.keyMove(e.key, ids.indexOf(id), ids.length) : -1;
      if (to >= 0) {
        e.preventDefault();
        const el = strip.els.get(ids[to]);
        if (el) focusTabItem(el);
      }
    });
  });

  function renderTabs() {
    drawTabs();
    updateHeaderTitle();
    renderAutosaveStatus(); // "failed" follows the tabs: a note's save failing, working, or the note being closed
    if (!bootInitializing) notifyTabOverflow();
  }

  // Number of "\n" in text.substring(0, end) (the whole text when end is omitted). indexOf scans
  // natively: ~3.5x faster than a charCodeAt loop on a 3 MB note (1.1 ms vs 3.8 ms).
  function countNewlines(text, end) {
    const limit = end === undefined ? text.length : Math.min(end, text.length);
    let count = 0;
    for (let i = text.indexOf('\n'); i !== -1 && i < limit; i = text.indexOf('\n', i + 1)) count++;
    return count;
  }

  // Line-number gutter. The numbers are always 1..N, so adding or removing lines anywhere in the
  // note only changes the tail of the column. They are kept as blocks of GUTTER_BLOCK_LINES lines
  // ("1\n2\n...\n" in one <div> each) so that a change lays out one block instead of the whole
  // column: at 80,000 lines one text node cost ~200 ms per Enter, the blocks cost ~1 ms.
  const GUTTER_BLOCK_LINES = 1000;
  const lineGutters = new WeakMap(); // gutter element -> { blocks: [<div>], lines: rendered line count }

  // `rows` (from LineGutter.rowsFor) is how many screen rows each logical line takes when some lines
  // wrap; the number then sits on the line's first row and the wrapped rows stay blank. Without it
  // the gutter is the plain 1..N.
  function renderLineGutter(el, lines, rows) {
    let gutter = lineGutters.get(el);
    if (!gutter) {
      gutter = { blocks: [], lines: 0, wrapped: false, texts: [], digits: 0, lastRows: null };
      lineGutters.set(el, gutter);
      el.textContent = '';
    }
    // The 44px of style.css holds four digits (the last one may reach into the padding). From 10,000 lines on, the last digit of a
    // number was cut off (99999 read as 9999), so the gutter is at least as wide as its digits then: 13px is its padding and border,
    // 1ch one digit of its monospace font.
    const digits = String(lines).length;
    if (el.style && gutter.digits !== digits) {
      gutter.digits = digits;
      el.style.minWidth = digits > 4 ? `calc(13px + ${digits}ch)` : '';
      if (el.id === 'line-numbers' && typeof noteHeaderGutterDigits === 'function') noteHeaderGutterDigits(digits);
    }
    if (rows) {
      if (gutter.wrapped && gutter.lines === lines && gutter.lastRows === rows) return;
      const prevRows = gutter.wrapped ? gutter.lastRows : null;
      const prevLines = gutter.wrapped ? gutter.lines : 0;
      const blockCount = Math.ceil(lines / GUTTER_BLOCK_LINES);
      while (gutter.blocks.length > blockCount) { el.removeChild(gutter.blocks.pop()); gutter.texts.pop(); }
      for (let b = 0; b < blockCount; b++) {
        const from = b * GUTTER_BLOCK_LINES;
        const to = Math.min((b + 1) * GUTTER_BLOCK_LINES, lines);
        if (b < gutter.blocks.length && prevRows && Math.min((b + 1) * GUTTER_BLOCK_LINES, prevLines) === to && prevRows.length >= to) {
          let same = true;
          for (let i = from; i < to; i++) {
            if (prevRows[i] !== rows[i]) { same = false; break; }
          }
          if (same) continue;
        }
        const s = window.LineGutter.gutterBlockText(from, to, rows);
        if (b < gutter.blocks.length) {
          if (gutter.texts[b] !== s) gutter.blocks[b].textContent = s;
        } else {
          const block = document.createElement('div');
          block.textContent = s;
          el.appendChild(block);
          gutter.blocks.push(block);
        }
        gutter.texts[b] = s;
      }
      gutter.lines = lines;
      gutter.wrapped = true;
      gutter.lastRows = rows;
      return;
    }
    // Back to plain numbering after a wrapped layout: every block has to be rewritten.
    if (gutter.wrapped) { gutter.lines = 0; gutter.wrapped = false; gutter.texts = []; gutter.lastRows = null; }
    if (lines === gutter.lines) return;

    const blockCount = Math.ceil(lines / GUTTER_BLOCK_LINES);
    while (gutter.blocks.length > blockCount) el.removeChild(gutter.blocks.pop());
    // Lines 1..min(old, new) are unchanged: start at the block that holds the first changed line.
    for (let b = Math.floor(Math.min(gutter.lines, lines) / GUTTER_BLOCK_LINES); b < blockCount; b++) {
      const last = Math.min((b + 1) * GUTTER_BLOCK_LINES, lines);
      let s = '';
      for (let n = b * GUTTER_BLOCK_LINES + 1; n <= last; n++) s += n + '\n';
      if (b < gutter.blocks.length) {
        gutter.blocks[b].textContent = s;
      } else {
        const block = document.createElement('div');
        block.textContent = s;
        el.appendChild(block);
        gutter.blocks.push(block);
      }
    }
    gutter.lines = lines;
  }

  function onPrimaryGutterReconcile(_editor, rows) {
    const lines = rows ? rows.length : (countNewlines(editorEl.value) + 1);
    cachedLineCount = lines;
    renderLineGutter(lineNumbersEl, lines, rows);
    updateResultAccent(lineNumbersEl, editorEl, rows);
  }

  // Ultra-Fast Zero-HTML Line Numbers
  function updateLineNumbers() {
    // Every place that sets the note's text itself (tab switch, replace, LLM merge...) passes through
    // here, so this is where the link underlines are told the text may have changed (a no-op unless
    // the note has links; the work happens once typing pauses).
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
    if (window.LineGutter && window.LineGutter.onReconcile) window.LineGutter.onReconcile(editorEl, onPrimaryGutterReconcile);
    const lines = countNewlines(editorEl.value) + 1;
    const rows = lineRowsOf(editorEl);
    // Plain numbering only changes with the line count; a wrapped layout also changes when a line
    // wraps differently (typing, a resize, a zoom), so it is re-checked every time.
    if (rows || lines !== cachedLineCount || isGutterWrapped(lineNumbersEl)) {
      cachedLineCount = lines;
      renderLineGutter(lineNumbersEl, lines, rows);
    }
    updateResultAccent(lineNumbersEl, editorEl, rows);
  }

  // Screen rows per logical line, or null while nothing wraps (see line_gutter.js).
  function lineRowsOf(editor) {
    try {
      return window.LineGutter ? window.LineGutter.rowsFor(editor) : null;
    } catch (e) {
      return null;
    }
  }

  function isGutterWrapped(el) {
    const gutter = lineGutters.get(el);
    return !!(gutter && gutter.wrapped);
  }

  // Result blocks (result_blocks.js) show in the gutter as a 3px green bar: bright on the line that opens a block, light
  // on the lines of the result, dark on the line that closes it. The bars live in one overlay element inside the gutter,
  // so they scroll with the numbers, and take their rows from the same line height (and wrapped-row counts) as the
  // numbers. A note with no block has no overlay: the whole check is one indexOf inside findResultBlocks, and an
  // overlay left from an earlier text is removed. The bars are only rewritten when a position changed.
  const resultAccents = new WeakMap(); // gutter element -> { overlay: <div> | null, sig: string }

  // The height of one screen row as the layout really stacks the rows, or NaN when that cannot be read. The layout
  // cuts a fractional line height (14px * 1.6 = 22.4px) to 1/64px per row, so rows * 22.4 drifts from the real rows
  // by about a pixel per hundred rows (the bars would sit two lines off at line 5,000). The height of the first block of
  // numbers divided by the rows in it does not drift: the numbers are laid out by the same engine as the text.
  function gutterRowPitch(el, rows) {
    const g = lineGutters.get(el);
    const block = g && g.blocks[0];
    if (!block || !(g.lines > 0)) return NaN;
    const n = Math.min(GUTTER_BLOCK_LINES, g.lines);
    let count = n;
    if (rows) {
      count = 0;
      for (let i = 0; i < n; i++) count += rows[i] || 1;
    }
    const h = block.getBoundingClientRect().height;
    return h > 0 ? h / count : NaN;
  }

  function updateResultAccent(el, editor, rows) {
    const RB = window.ResultBlocks;
    if (!RB || !el || !editor) return;
    let st = resultAccents.get(el);
    const blocks = RB.findResultBlocks(editor.value);
    if (blocks.length === 0) {
      if (st && st.overlay) {
        if (st.overlay.parentNode === el) el.removeChild(st.overlay);
        st.overlay = null;
        st.sig = '';
      }
      return;
    }
    // A gutter that is not on screen cannot be measured; it is drawn when it comes back (every path that shows it
    // refreshes the numbers).
    if (!(el.clientWidth > 0)) return;
    let cachedPitch = st ? st.pitch : NaN;
    let cachedFontSize = st ? st.fontSize : 0;
    let cachedPadTop = st ? st.padTop : 0;
    const fontKey = `${(el.style && el.style.fontSize) || ''}|${(lineGutters.get(el) || {}).lines || 0}|${rows ? rows.length : 0}`;
    if (!st || st.fontKey !== fontKey || !(cachedPitch > 0)) {
      const cs = window.getComputedStyle(el);
      cachedFontSize = parseFloat(cs.fontSize) || 14;
      const cssLine = /px$/.test(cs.lineHeight) ? parseFloat(cs.lineHeight) : NaN;
      const measured = gutterRowPitch(el, rows);
      cachedPitch = measured > 0 ? measured : (cssLine > 0 ? cssLine : cachedFontSize * 1.6);
      cachedPadTop = parseFloat(cs.paddingTop) || 0;
      if (!st) {
        st = { overlay: null, sig: '' };
        resultAccents.set(el, st);
      }
      st.fontKey = fontKey;
      st.pitch = cachedPitch;
      st.fontSize = cachedFontSize;
      st.padTop = cachedPadTop;
    }
    const lineHeight = cachedPitch;
    const padTop = cachedPadTop;
    const bars = RB.accentBars(blocks, rows, lineHeight);
    let sig = String(padTop);
    for (let i = 0; i < bars.length; i++) sig += '|' + bars[i].kind.charAt(1) + bars[i].top + ',' + bars[i].height;
    if (st.overlay && st.sig === sig) return;
    if (!st.overlay) {
      st.overlay = document.createElement('div');
      st.overlay.className = 'result-accent';
      st.overlay.setAttribute('aria-hidden', 'true');
      el.appendChild(st.overlay);
    }
    st.overlay.style.top = padTop + 'px';
    st.overlay.textContent = '';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < bars.length; i++) {
      const bar = document.createElement('div');
      bar.className = 'result-accent-bar result-accent-' + bars[i].kind;
      bar.style.top = bars[i].top + 'px';
      bar.style.height = bars[i].height + 'px';
      frag.appendChild(bar);
    }
    st.overlay.appendChild(frag);
    st.sig = sig;
  }

  // Coalesce the full-buffer newline scan into one run per animation frame for
  // the typing paths. Call sites that must be correct synchronously (tab switch,
  // programmatic replace, scroll sync, LLM merge...) keep calling the immediate
  // updateLineNumbers() / updateSecondaryLineNumbers().
  const __perfKbTop = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.keyboard) || {};
  const LINE_NUMBERS_THROTTLE_MS = (__perfKbTop.lineNumbersThrottleMs >= 0 && __perfKbTop.lineNumbersThrottleMs <= 120)
    ? __perfKbTop.lineNumbersThrottleMs
    : 0;
  const STATUS_BAR_THROTTLE_MS = (__perfKbTop.statusBarThrottleMs >= 0 && __perfKbTop.statusBarThrottleMs <= 120)
    ? __perfKbTop.statusBarThrottleMs
    : 0;
  const IME_SYNC_DEBOUNCE_MS = (__perfKbTop.imeSyncDebounceMs >= 0 && __perfKbTop.imeSyncDebounceMs <= 100)
    ? __perfKbTop.imeSyncDebounceMs
    : 0;

  let lineNumbersScheduled = false;
  let lineNumbersTimer = null;
  function scheduleUpdateLineNumbers() {
    if (LINE_NUMBERS_THROTTLE_MS > 0) {
      if (lineNumbersTimer) return;
      lineNumbersTimer = setTimeout(() => {
        lineNumbersTimer = null;
        if (lineNumbersScheduled) return;
        lineNumbersScheduled = true;
        requestAnimationFrame(() => {
          setTimeout(() => {
            lineNumbersScheduled = false;
            updateLineNumbers();
          }, 0);
        });
      }, LINE_NUMBERS_THROTTLE_MS);
      return;
    }
    if (lineNumbersScheduled) return;
    lineNumbersScheduled = true;
    requestAnimationFrame(() => {
      setTimeout(() => {
        lineNumbersScheduled = false;
        updateLineNumbers();
      }, 0);
    });
  }

  let secondaryLineNumbersScheduled = false;
  function scheduleUpdateSecondaryLineNumbers() {
    if (secondaryLineNumbersScheduled) return;
    secondaryLineNumbersScheduled = true;
    requestAnimationFrame(() => {
      setTimeout(() => {
        secondaryLineNumbersScheduled = false;
        updateSecondaryLineNumbers();
      }, 0);
    });
  }

  let statusBarScheduled = false;
  let statusBarTimer = null;
  function scheduleUpdateStatusBar() {
    if (STATUS_BAR_THROTTLE_MS > 0) {
      if (statusBarTimer) return;
      statusBarTimer = setTimeout(() => {
        statusBarTimer = null;
        requestAnimationFrame(() => updateStatusBar());
      }, STATUS_BAR_THROTTLE_MS);
      return;
    }
    if (statusBarScheduled) return;
    statusBarScheduled = true;
    requestAnimationFrame(() => {
      statusBarScheduled = false;
      updateStatusBar();
    });
  }

  // How many characters a note has as a person counts them: an emoji is one, not its two UTF-16 units (a row of 300 emoji read
  // "605 chars"). Ln/Col stay in UTF-16 units. A note without surrogates, nearly every note, is settled by one native scan.
  function countChars(text) {
    if (!/[\uD800-\uDBFF]/.test(text)) return text.length;
    let n = text.length;
    for (let i = 0; i < text.length; i++) {
      if ((text.charCodeAt(i) & 0xFC00) === 0xD800 && (text.charCodeAt(i + 1) & 0xFC00) === 0xDC00) {
        n--;
        i++;
      }
    }
    return n;
  }

  function updateStatusBar() {
    const editor = getActiveEditor();
    if (!editor) return;
    const text = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;

    // Ln/Col without copying + splitting the whole prefix on every keystroke.
    // Identical result: 1-based line, 1-based column in UTF-16 code units.
    const lineNum = 1 + countNewlines(text, start);
    // NB: lastIndexOf clamps a negative fromIndex to 0, so start === 0 must be
    // special-cased or a leading "\n" would report Col 0.
    const lastNewline = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
    const colNum = start - lastNewline;

    const curStr = t('lineCol', { line: lineNum, col: colNum });
    if (statCursor.textContent !== curStr) statCursor.textContent = curStr;
    if (text !== lastStatusText) {
      lastStatusText = text;
      lastStatusCharCount = countChars(text);
    }
    const charStr = t('charCount', { count: lastStatusCharCount });
    if (statChars.textContent !== charStr) statChars.textContent = charStr;

    const selLength = Math.abs(end - start);
    if (selLength > 0) {
      const selStr = t('selectionCount', { count: countChars(text.substring(Math.min(start, end), Math.max(start, end))) });
      if (statSelection.textContent !== selStr) statSelection.textContent = selStr;
      if (statSelection.classList.contains('hidden')) statSelection.classList.remove('hidden');
    } else if (!statSelection.classList.contains('hidden')) {
      statSelection.classList.add('hidden');
    }

    const curTab = getActiveTab();
    if (curTab && statEncoding) {
      const enc = curTab.encoding || 'UTF-8';
      if (statEncoding.textContent !== enc) statEncoding.textContent = enc;
    }

    if (statMode) {
      const p = curTab ? curTab.path : '';
      let modeStr = 'Markdown';
      if (isHtmlDocument(text, p)) modeStr = 'HTML';
      else if (/\.tsv$/i.test(p || '')) modeStr = 'TSV';
      else if (/\.csv$/i.test(p || '')) modeStr = 'CSV';
      if (statMode.textContent !== modeStr) statMode.textContent = modeStr;
    }
  }

  // ---- The four displays (v2, js/view_layout.js): one page, two editors, the editor with the preview beside it, the preview alone. ----
  // The state is the three variables above; this puts its name on <body data-view="page|pair|side|preview"> and the stylesheet reads that one
  // attribute (css/style.css). It is called by the four functions that change the state, after they have changed it. Cheap to repeat: it writes
  // only when the display changed.
  //
  // A sheet of paper (side, preview) lies on a desk, and the wheel should work over the desk too. That takes a wheel listener, and a wheel
  // listener has a price that nothing else in the page pays while it scrolls: with one on the page, every wheel event is also handed to the main
  // thread, which has to find its target in the tree first (about 6 ms in the preview of an 80,000-line note: 755 ms over a 4 s scroll, measured).
  // So the wheel listener is on only while the pointer is over the desk (a pointerover that lands on the desk puts it on, one that lands on
  // anything else takes it off, and so does the pointer leaving the window); over the sheet and the editor the wheel is nobody's but the browser's,
  // and the pointer listener itself exists only in the two displays that have a desk. On the other displays nothing listens to anything.
  let currentView = 'page';
  let deskWatch = false; // the pointer is watched (a display with a desk is on screen)
  let deskWheelOn = false; // the wheel listener is on (the pointer is over the desk)
  function applyViewMode() {
    const view = window.ViewLayout ? window.ViewLayout.viewOf({ isPreviewMode, isSplitMode, secondaryViewMode }) : 'page';
    if (view === currentView) return view;
    currentView = view;
    if (document.body && document.body.dataset) document.body.dataset.view = view;
    watchDesk(view === 'side' || view === 'preview');
    scheduleOutlineRefresh();
    return view;
  }

  function watchDesk(on) {
    if (on === deskWatch || !workspaceEl || typeof workspaceEl.addEventListener !== 'function') return;
    deskWatch = on;
    if (on) {
      workspaceEl.addEventListener('pointerover', onDeskPointerOver, { passive: true });
      workspaceEl.addEventListener('pointerleave', onDeskPointerLeave, { passive: true });
    } else {
      workspaceEl.removeEventListener('pointerover', onDeskPointerOver);
      workspaceEl.removeEventListener('pointerleave', onDeskPointerLeave);
      setDeskWheel(false);
    }
  }

  function setDeskWheel(on) {
    if (on === deskWheelOn) return;
    deskWheelOn = on;
    if (on) workspaceEl.addEventListener('wheel', onDeskWheel, { passive: true });
    else workspaceEl.removeEventListener('wheel', onDeskWheel);
  }

  // The desk is the workspace itself (the margins of the preview alone), the right page (the margins beside the editor) and the grip of the divider.
  function isDesk(node) {
    return node === workspaceEl || node === secondaryPane || node === paneResizer;
  }

  function onDeskPointerOver(e) {
    setDeskWheel(isDesk(e.target));
  }

  function onDeskPointerLeave() {
    setDeskWheel(false);
  }

  // The wheel turned over the desk: the sheet is what scrolls. A wheel over the sheet or over the editor is the browser's own business. An HTML
  // page scrolls inside its frame: not forwarded.
  function onDeskWheel(e) {
    if (e.ctrlKey || e.defaultPrevented || !e.deltaY || !isDesk(e.target)) return;
    const sheet = isPreviewMode ? previewPane : secondaryPreviewPane;
    if (!sheet || sheet.classList.contains('html-mode')) return;
    sheet.scrollTop += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sheet.clientHeight : 1);
  }

  // 1-Screen Toggle: Editor ⇄ Preview
  async function togglePreview() {
    clearGhostText();
    if (isSplitMode) {
      closeSecondaryPane();
    }

    isPreviewMode = !isPreviewMode;
    if (isPreviewMode) {
      const activeTab = getActiveTab();
      if (activeTab) activeTab.content = editorEl.value;

      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(previewPane);
      previewPane.innerHTML = `<div style="color:var(--text-dim); padding:20px;">${t('rendererLoading')}</div>`;
      editorPane.classList.add('hidden');
      previewPane.classList.remove('hidden');
      if (btnTogglePreview) {
        btnTogglePreview.classList.add('active');
        btnTogglePreview.title = t('edit');
      }
      syncStripMode(); // the preview alone has no strip
      applyViewMode();

      hideCursorAura(true);
      if (!isTableDocument(activeTab && (activeTab.path || activeTab.title))) {
        await ensureRendererLibraries();
      }
      renderPreview();
    } else {
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(previewPane);
      previewPane.innerHTML = '';
      previewPane.classList.add('hidden');
      editorPane.classList.remove('hidden');
      if (btnTogglePreview) {
        btnTogglePreview.classList.remove('active');
        btnTogglePreview.title = t('togglePreviewTitle');
      }
      syncStripMode();
      applyViewMode();
      editorEl.focus();
      triggerCursorAuraDebounced();
      scheduleMemoryTrim(1000);
    }
  }

  // --- Flexible Split View & Pane Management (VS Code Style) ---
  // splitRatio is the left page's share of the room the two pages SHARE: the window minus the divider's own width (js/view_layout.js). The
  // divider's width is a custom property of the stylesheet (--split-w: the gutter, the grip, the thin line, a narrow window's smaller one), so
  // the pages stay equal whatever the divider looks like, and a window that is resized needs no script. The divider says the same to a
  // screen reader as aria-valuenow (a percent).
  function applySplitRatio() {
    if (!isSplitMode) return;
    const VL = window.ViewLayout;
    editorPane.style.flex = VL ? `0 0 ${VL.basisOf(splitRatio, '--split-w')}` : `0 0 ${(splitRatio * 100).toFixed(2)}%`;
    secondaryPane.style.flex = `1 1 0`;
    if (VL && paneResizer && typeof paneResizer.setAttribute === 'function') paneResizer.setAttribute('aria-valuenow', String(VL.percentOf(splitRatio)));
    invalidateCharPixelMirrors();
  }

  // The divider is a separator the keyboard can move: F6 reaches it (the editors keep Tab for indenting; the round of chromeOverlay stops
  // here); the arrows move it two points (Shift: ten), Home and End to the ends, Enter back to half and half (the double click's job).
  // The mouse works as it always did.
  function initPaneResizer() {
    if (!paneResizer) return;
    const VL = window.ViewLayout;

    let isResizing = false;
    let startX = 0;
    let startLeftWidth = 0;

    paneResizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      isResizing = true;
      startX = e.clientX;
      startLeftWidth = editorPane.getBoundingClientRect().width;

      paneResizer.classList.add('resizing');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      try { paneResizer.setPointerCapture(e.pointerId); } catch (_) {}

      const onPointerMove = (moveEv) => {
        if (!isResizing) return;
        const wsStyle = window.getComputedStyle ? window.getComputedStyle(workspaceEl) : null;
        const padRight = wsStyle ? (parseFloat(wsStyle.paddingRight) || 0) : 0;
        const totalWidth = workspaceEl.getBoundingClientRect().width - padRight;
        if (totalWidth <= 0) return;

        // the room to share is the window minus the divider (24px in a pair of pages), clamped to 15..85%
        const dividerWidth = paneResizer.getBoundingClientRect().width;
        const ratio = VL
          ? VL.ratioAfterDrag(startLeftWidth, moveEv.clientX - startX, totalWidth, dividerWidth)
          : Math.max(0.15, Math.min(0.85, (startLeftWidth + (moveEv.clientX - startX)) / totalWidth));
        if (ratio === null) return;
        splitRatio = ratio;
        applySplitRatio();
      };

      const onPointerUp = (upEv) => {
        isResizing = false;
        paneResizer.classList.remove('resizing');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        try { paneResizer.releasePointerCapture(e.pointerId); } catch (_) {}
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    });

    // Double-click to reset 50:50 equal split
    paneResizer.addEventListener('dblclick', () => {
      splitRatio = 0.5;
      applySplitRatio();
    });

    paneResizer.addEventListener('keydown', (e) => {
      if (!VL || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      const next = VL.ratioAfterKey(splitRatio, e.key, e.shiftKey);
      if (next === null) return;
      e.preventDefault();
      e.stopPropagation();
      splitRatio = next;
      applySplitRatio();
    });
  }

  // Open / Switch Split Editor (Right Pane)
  async function openSplitEditor(tabId) {
    clearGhostText();
    let targetTabId = tabId;
    if (!targetTabId) {
      if (tabs.length > 1) {
        const otherTab = tabs.find(t => t.id !== activeTabId);
        targetTabId = otherTab ? otherTab.id : activeTabId;
      } else {
        targetTabId = activeTabId;
      }
    }

    if (isSplitMode && secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor') {
        prevSecTab.content = editorSecondary.value;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }

    secondaryTabId = targetTabId;
    secondaryViewMode = 'editor';
    isSplitMode = true;

    workspaceEl.classList.add('split-mode');
    secondaryPane.classList.remove('hidden');
    paneResizer.classList.remove('hidden');
    if (btnToggleSplit) btnToggleSplit.classList.add('active');

    if (isPreviewMode) {
      isPreviewMode = false;
      previewPane.classList.add('hidden');
      editorPane.classList.remove('hidden');
      if (btnTogglePreview) btnTogglePreview.classList.remove('active');
    }
    applyViewMode();

    activePane = 'secondary';
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    editorSecondary.focus();
    saveSessionDebounced();
  }

  // Open Preview to the Side (Right Pane) with Smart Sync Scroll
  async function openPreviewToSide(tabId) {
    clearGhostText();
    if (isSplitMode && secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor') {
        prevSecTab.content = editorSecondary.value;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }
    const targetTabId = tabId || activeTabId;
    secondaryTabId = targetTabId;
    secondaryViewMode = 'preview';
    isSplitMode = true;
    syncScrollEnabled = true;

    workspaceEl.classList.add('split-mode');
    secondaryPane.classList.remove('hidden');
    paneResizer.classList.remove('hidden');
    if (btnToggleSplit) btnToggleSplit.classList.add('active');

    if (secondaryEditorPane) secondaryEditorPane.classList.add('hidden');
    if (secondaryAgentPane) secondaryAgentPane.classList.add('hidden');
    if (secondaryPreviewPane) secondaryPreviewPane.classList.remove('hidden');

    if (isPreviewMode) {
      isPreviewMode = false;
      previewPane.classList.add('hidden');
      editorPane.classList.remove('hidden');
      if (btnTogglePreview) btnTogglePreview.classList.remove('active');
    }
    applyViewMode();

    await ensureRendererLibraries();
    activePane = 'primary';
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    editorEl.focus();
    saveSessionDebounced();
  }

  function closeSecondaryPane() {
    if (secondaryTabId) {
      const secTab = getTab(secondaryTabId);
      if (secTab && editorSecondary && secondaryViewMode === 'editor') {
        secTab.content = editorSecondary.value;
        secTab.cursorPos = editorSecondary.selectionStart;
      }
    }
    isSplitMode = false;
    workspaceEl.classList.remove('split-mode');
    secondaryPane.classList.add('hidden');
    paneResizer.classList.add('hidden');
    editorPane.style.flex = '';
    if (secondaryPreviewPane) {
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(secondaryPreviewPane);
      secondaryPreviewPane.innerHTML = '';
    }
    if (secondaryAgentPane) secondaryAgentPane.classList.add('hidden');
    if (btnToggleSplit) btnToggleSplit.classList.remove('active');
    if (btnAgentSide) btnAgentSide.classList.remove('active');
    if (btnSecondaryAgent) btnSecondaryAgent.classList.remove('active');
    if (agentBridge) agentBridge.updateHeaderUI(false);
    applyViewMode();
    activePane = 'primary';
    updatePaneFocusClasses();
    renderTabs();
    updateStatusBar();
    editorEl.focus();
    saveSessionDebounced();
    scheduleMemoryTrim(1000);
  }

  async function toggleSplitMode() {
    if (isSplitMode) {
      closeSecondaryPane();
    } else {
      await openSplitEditor();
    }
  }

  function ensureAgentController() {
    if (agentController) return agentController;
    if (!window.TerminalPane || typeof window.TerminalPane.createController !== 'function') return null;
    agentController = window.TerminalPane.createController({
      doc: document,
      win: window,
      getActiveFilePath: () => {
        const tTab = getActiveTab();
        return tTab ? tTab.path : '';
      },
      getDefaultAgent: () => (config && config.default_agent) || '',
      getLanguage: () => (config && config.general && config.general.language) || 'ja',
      confirm: (message, opts) => customConfirm(message, opts),
      t,
      copyTextToClipboard,
      onSessionsChanged: () => {
        syncAgentRunningBadge();
        if (isSplitMode && secondaryViewMode === 'agent') {
          updateSecondaryPane();
          renderTabs();
        }
      },
      onLoopStateChanged: (loop) => {
        if (agentBridge && typeof agentBridge.handleLoopStateChanged === 'function') {
          agentBridge.handleLoopStateChanged(loop);
        }
      }
    });
    return agentController;
  }
  window.__sykiAgentController = ensureAgentController;

  function syncAgentRunningBadge() {
    const has = !!(agentController && agentController.hasRunningSession());
    if (btnAgentSide) btnAgentSide.classList.toggle('has-running', has);
  }

  async function openAgentPane(opts) {
    const o = opts || {};
    clearGhostText();
    if (isSplitMode && secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor') {
        prevSecTab.content = editorSecondary.value;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }
    secondaryViewMode = 'agent';
    isSplitMode = true;

    workspaceEl.classList.add('split-mode');
    secondaryPane.classList.remove('hidden');
    paneResizer.classList.remove('hidden');
    if (btnToggleSplit) btnToggleSplit.classList.remove('active');
    if (secondaryEditorPane) secondaryEditorPane.classList.add('hidden');
    if (secondaryPreviewPane) secondaryPreviewPane.classList.add('hidden');
    if (secondaryAgentPane) secondaryAgentPane.classList.remove('hidden');

    if (isPreviewMode) {
      isPreviewMode = false;
      previewPane.classList.add('hidden');
      editorPane.classList.remove('hidden');
      if (btnTogglePreview) btnTogglePreview.classList.remove('active');
    }
    applyViewMode();

    activePane = o.preserveFocus ? 'primary' : 'secondary';
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();

    await ensureFeature('terminal');
    ensureAgentBridge();
    const ctrl = ensureAgentController();
    if (ctrl && secondaryAgentPane) {
      await ctrl.openPane(secondaryAgentPane, {
        preserveFocus: !!o.preserveFocus,
        skipLauncher: !!o.skipLauncher
      });
    }
  }

  async function toggleAgentPane() {
    if (isSplitMode && secondaryViewMode === 'agent') {
      closeSecondaryPane();
    } else {
      await openAgentPane();
    }
  }

  async function showAgentMermaidOverlay() {
    const ctrl = ensureAgentController();
    if (!ctrl || !secondaryAgentPane) return;
    const blocks = typeof ctrl.getLatestMermaids === 'function'
      ? ctrl.getLatestMermaids()
      : (ctrl.getLatestMermaid() ? [ctrl.getLatestMermaid()] : []);
    if (blocks.length === 0) {
      if (typeof showToast === 'function') {
        showToast(t('agentNoMermaidFound', 'No Mermaid block found in recent terminal output'));
      }
      return;
    }
    await ensureMermaidLibraries();
    const prev = secondaryAgentPane.querySelector('.agent-mermaid-overlay');
    if (prev && prev.parentElement) prev.parentElement.removeChild(prev);

    const overlay = document.createElement('div');
    overlay.className = 'agent-mermaid-overlay';

    const bar = document.createElement('div');
    bar.className = 'agent-mermaid-bar';
    const label = document.createElement('span');
    label.textContent = blocks.length > 1 ? `Mermaid Preview (${blocks.length})` : 'Mermaid Preview';
    bar.appendChild(label);

    const actions = document.createElement('div');
    actions.className = 'agent-mermaid-bar-actions';

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'agent-launcher-btn primary';
    insertBtn.textContent = blocks.length > 1
      ? t('agentInsertAllToNoteBtn', 'Insert All')
      : t('agentInsertToNoteBtn', 'Insert to Note');
    insertBtn.onclick = () => {
      const md = blocks.map((c) => '```mermaid\n' + c + '\n```').join('\n\n');
      if (agentBridge) agentBridge.insertTextIntoLeftNote(md);
      if (overlay.parentElement) overlay.parentElement.removeChild(overlay);
    };
    actions.appendChild(insertBtn);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'agent-launcher-btn';
    closeBtn.textContent = '×';
    closeBtn.onclick = () => {
      if (overlay.parentElement) overlay.parentElement.removeChild(overlay);
    };
    actions.appendChild(closeBtn);
    bar.appendChild(actions);
    overlay.appendChild(bar);

    const body = document.createElement('div');
    body.className = 'agent-mermaid-body markdown-body' + (blocks.length > 1 ? ' multi' : '');
    overlay.appendChild(body);
    secondaryAgentPane.appendChild(overlay);

    const renderInto = async (targetEl, code, suffix) => {
      const pre = document.createElement('pre');
      pre.className = 'mermaid-card';
      targetEl.appendChild(pre);
      const id = 'agent-mmd-' + Date.now() + '-' + suffix;
      try {
        if (window.mermaid && typeof window.mermaid.render === 'function') {
          const tone = applyMermaidTone();
          let drawn = /^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(code) ? sanitizeMermaidSubgraphs(code) : code;
          let svg;
          try {
            const res = await window.mermaid.render(id, drawn);
            svg = res && res.svg ? res.svg : String(res || '');
          } catch (firstErr) {
            removeMermaidLeftovers(id);
            const sanitized = sanitizeMermaidSubgraphs(drawn);
            if (sanitized !== drawn) {
              drawn = sanitized;
              const resRetry = await window.mermaid.render(id + '-retry', drawn);
              svg = resRetry && resRetry.svg ? resRetry.svg : String(resRetry || '');
            } else {
              throw firstErr;
            }
          }
          pre.dataset.mermaidSrc = drawn;
          pre.innerHTML = svg;
          if (window.MermaidTone && typeof window.MermaidTone.decorate === 'function') {
            window.MermaidTone.decorate(pre, tone, t('mermaidToneToggle'), flipMermaidTone, currentLook(), {
              copyTitle: t('mermaidCopyImage'),
              onCopy: () => copyMermaidDiagramAsPng(pre),
              saveTitle: t('mermaidSaveImage'),
              onSave: () => saveMermaidDiagramAsPng(pre)
            });
          }
        } else {
          pre.textContent = code;
        }
      } catch (err) {
        removeMermaidLeftovers(id);
        pre.innerHTML = '<div class="mermaid-error" style="color:var(--coral);">' + escapeHtml(t('mermaidError', 'Mermaid syntax error: ')) + escapeHtml(err && err.message ? err.message : String(err)) + '</div>';
      }
    };

    if (blocks.length === 1) {
      await renderInto(body, blocks[0], '0');
    } else {
      for (let i = 0; i < blocks.length; i++) {
        const code = blocks[i];
        const card = document.createElement('div');
        card.className = 'agent-mermaid-card';
        const head = document.createElement('div');
        head.className = 'agent-mermaid-card-head';
        const num = document.createElement('span');
        num.textContent = `#${i + 1}`;
        const oneInsert = document.createElement('button');
        oneInsert.type = 'button';
        oneInsert.className = 'agent-launcher-btn';
        oneInsert.textContent = t('agentInsertToNoteBtn', 'Insert to Note');
        oneInsert.onclick = () => {
          if (agentBridge) agentBridge.insertTextIntoLeftNote('```mermaid\n' + code + '\n```');
        };
        head.appendChild(num);
        head.appendChild(oneInsert);
        const svgWrap = document.createElement('div');
        svgWrap.className = 'agent-mermaid-card-svg';
        card.appendChild(head);
        card.appendChild(svgWrap);
        body.appendChild(card);
        await renderInto(svgWrap, code, String(i));
      }
    }
  }

  function updateSecondaryPane() {
    if (!isSplitMode) return;

    if (secondaryViewMode === 'agent') {
      if (secondaryEditorPane) secondaryEditorPane.classList.add('hidden');
      if (secondaryPreviewPane) secondaryPreviewPane.classList.add('hidden');
      if (secondaryAgentPane) secondaryAgentPane.classList.remove('hidden');
      if (secondaryPreviewBadge) secondaryPreviewBadge.hidden = true;
      if (btnSecondaryPrint) btnSecondaryPrint.hidden = true;
      if (btnSecondarySync) btnSecondarySync.style.display = 'none';
      if (btnSecondaryMode) btnSecondaryMode.classList.remove('active');
      if (btnSecondaryAgent) btnSecondaryAgent.classList.add('active');
      if (btnAgentSide) btnAgentSide.classList.add('active');
      const bridge = ensureAgentBridge();
      if (bridge) bridge.updateHeaderUI(true);
      applySplitRatio();
      updatePaneFocusClasses();
      return;
    }

    if (secondaryAgentPane) secondaryAgentPane.classList.add('hidden');
    if (btnSecondaryAgent) btnSecondaryAgent.classList.remove('active');
    if (btnAgentSide) btnAgentSide.classList.remove('active');
    if (agentBridge) agentBridge.updateHeaderUI(false);

    const secTab = getTab(secondaryTabId) || getActiveTab();
    if (!secTab) return;
    secondaryTabId = secTab.id;

    syncSecondaryTitle(secTab, true);

    if (btnSecondaryPrint) btnSecondaryPrint.hidden = secondaryViewMode !== 'preview';
    if (secondaryViewMode === 'preview') {
      secondaryEditorPane.classList.add('hidden');
      secondaryPreviewPane.classList.remove('hidden');
      if (secondaryPreviewBadge) secondaryPreviewBadge.hidden = false;
      if (btnSecondaryMode) {
        btnSecondaryMode.classList.add('active');
        btnSecondaryMode.title = t('edit');
      }
      if (btnSecondarySync) {
        btnSecondarySync.style.display = 'inline-flex';
        btnSecondarySync.classList.toggle('active', syncScrollEnabled);
      }
      renderSecondaryPreview();
    } else {
      secondaryPreviewPane.classList.add('hidden');
      secondaryEditorPane.classList.remove('hidden');
      if (secondaryPreviewBadge) secondaryPreviewBadge.hidden = true;
      if (btnSecondaryMode) {
        btnSecondaryMode.classList.remove('active');
        btnSecondaryMode.title = t('preview');
      }
      if (btnSecondarySync) {
        btnSecondarySync.style.display = 'none';
      }
      editorSecondary.value = secTab.content || '';
      if (tabUndoHistory) tabUndoHistory.syncBaseline(secTab.id, secTab.content || '');
      cachedSecondaryLineCount = 0;
      updateSecondaryLineNumbers();
    }

    applySplitRatio();
    updatePaneFocusClasses();
  }

  function onSecondaryGutterReconcile(_editor, rows) {
    if (!isSplitMode || secondaryViewMode !== 'editor' || !editorSecondary || !secondaryLineNumbers) return;
    const lines = rows ? rows.length : (countNewlines(editorSecondary.value) + 1);
    cachedSecondaryLineCount = lines;
    renderLineGutter(secondaryLineNumbers, lines, rows);
    updateResultAccent(secondaryLineNumbers, editorSecondary, rows);
  }

  function updateSecondaryLineNumbers() {
    if (!isSplitMode || secondaryViewMode !== 'editor' || !editorSecondary || !secondaryLineNumbers) return;
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorSecondary);
    if (window.LineGutter && window.LineGutter.onReconcile) window.LineGutter.onReconcile(editorSecondary, onSecondaryGutterReconcile);
    const lines = countNewlines(editorSecondary.value) + 1;
    const rows = lineRowsOf(editorSecondary);
    if (rows || lines !== cachedSecondaryLineCount || isGutterWrapped(secondaryLineNumbers)) {
      cachedSecondaryLineCount = lines;
      renderLineGutter(secondaryLineNumbers, lines, rows);
    }
    updateResultAccent(secondaryLineNumbers, editorSecondary, rows);
  }

  // Live preview debouncer for typing in split mode. The wait follows what the last render cost (three times that, from 120 ms to 2 s):
  // a side preview of a 40,000-line note takes 1.5 s per render and was started at every pause in typing, so each key waited for
  // the render the key before had started. A small note still re-renders after 120 ms.
  let livePreviewTimer = null;
  let livePreviewCostMs = 0;
  function livePreviewDelay(costMs) {
    return Math.min(2000, Math.max(120, costMs * 3));
  }
  function debouncedLivePreview() {
    if (livePreviewTimer) clearTimeout(livePreviewTimer);
    livePreviewTimer = setTimeout(async () => {
      const startedAt = Date.now();
      if (isPreviewMode) await renderPreview();
      if (isSplitMode && secondaryViewMode === 'preview') await renderSecondaryPreview();
      livePreviewCostMs = Date.now() - startedAt;
    }, livePreviewDelay(livePreviewCostMs));
  }

  // --- Links in an HTML note's preview -------------------------------------------------------------------
  // The preview frame runs the note's own scripts next to a small helper that reports a click on a link
  // (renderHtmlPreviewTo). The note can send the same message without any click, so a message is only
  // believed when it comes from one of our preview frames, names an http(s) address, and follows a real
  // click inside the frame. Such a click gives this window transient user activation (navigator.userActivation),
  // which a script cannot create. Our own keys and clicks give it too (opening the preview with Ctrl+P is one),
  // and then a click in the frame cannot be told from a script that starts running right away: a message
  // that arrives within HTML_LINK_ACTIVATION_MS of our own input is refused and the user is asked to click again.
  // Nothing here runs until an HTML note is previewed.
  const HTML_LINK_ACTIVATION_MS = 6000; // browsers keep an activation for 5 s (Chromium, Firefox); a little more
  let lastOwnInputAt = -Infinity;       // performance.now() of the last key / pointer event this window received itself
  let ownInputTracked = false;

  function trackOwnInput() {
    lastOwnInputAt = performance.now();
    if (ownInputTracked) return;
    ownInputTracked = true;
    ['keydown', 'mousedown', 'pointerdown', 'pointerup', 'touchstart', 'touchend'].forEach((type) => {
      window.addEventListener(type, () => { lastOwnInputAt = performance.now(); }, { capture: true, passive: true });
    });
  }

  // info: { fromFrame, url, active (has transient activation), sinceOwnInput (ms) } -> { ok: true, url } | { ok: false, reason }
  function decideHtmlPreviewLink(info) {
    if (!info || !info.fromFrame) return { ok: false, reason: 'source' };
    let u = null;
    try { u = new URL(String(info.url)); } catch (err) { /* not an address */ }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return { ok: false, reason: 'scheme' };
    if (!info.active) return { ok: false, reason: 'no-click' };
    if (!(info.sinceOwnInput >= HTML_LINK_ACTIVATION_MS)) return { ok: false, reason: 'ambiguous' };
    return { ok: true, url: u.href };
  }

  function openExternalFromHtmlPreview(e) {
    let fromFrame = false;
    document.querySelectorAll('#html-preview-frame').forEach((frame) => {
      if (frame.contentWindow && frame.contentWindow === e.source) fromFrame = true;
    });
    const activation = navigator.userActivation;
    const verdict = decideHtmlPreviewLink({
      fromFrame: fromFrame,
      url: e.data && e.data.url,
      active: !!(activation && activation.isActive),
      sinceOwnInput: performance.now() - lastOwnInputAt
    });
    if (!verdict.ok) {
      if (verdict.reason === 'ambiguous') showMessage(t('htmlLinkRetry'), 4000);
      return;
    }
    if (window.backend && window.backend.openExternal) {
      window.backend.openExternal(verdict.url);
    } else {
      window.open(verdict.url, '_blank', 'noopener,noreferrer');
    }
  }

  // What a model returns when it is asked for a page: the whole page in one fence (```html ... ```). A note that is nothing but that is an
  // HTML note (it is shown as the page); the page itself is returned, or null when the text is not that.
  function unwrapFencedHtmlDocument(text) {
    if (!text) return null;
    const firstNonSpace = text.search(/\S/);
    if (firstNonSpace < 0 || text.charCodeAt(firstNonSpace) !== 96) return null;
    const m = /^\s*```[ \t]*(?:html|htm|xhtml)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*\s*$/i.exec(text);
    if (!m) return null;
    const inner = m[1].trim();
    return (/^<!DOCTYPE\s+html/i.test(inner) || /^<html[\s>]/i.test(inner)) ? m[1] : null;
  }

  function isTableDocument(targetPath) {
    return /\.(csv|tsv)$/i.test(String(targetPath || '').trim());
  }

  function isHtmlDocument(targetContent, targetPath) {
    const filename = targetPath || '';
    if (/\.(html|htm)$/i.test(filename)) return true;
    if (!targetContent) return false;
    const firstNonSpace = targetContent.search(/\S/);
    if (firstNonSpace < 0) return false;
    const ch = targetContent.charCodeAt(firstNonSpace);
    if (ch !== 60 && ch !== 96) return false;
    const head = targetContent.slice(firstNonSpace, firstNonSpace + 256);
    if (/^<!DOCTYPE\s+html/i.test(head) || /^<html[\s>]/i.test(head)) return true;
    if (ch === 96) return unwrapFencedHtmlDocument(targetContent) !== null;
    return false;
  }

  // Pictures of an HTML page that are files on this PC. The page runs in a frame that has no address of its own, so <img src="assets/x.png">
  // or <img src="C:\pics\x.png"> finds nothing. Before the frame is filled, each such picture (a path next to the note, above it, or an
  // absolute one, a file:// address too) is read (through the same /api/image the Markdown preview uses: only image files, never a network
  // share) and put in the page as a data: URI. These are the person's own pages: any picture on this PC may be named.
  const HTML_PREVIEW_IMG_MAX = 12;
  const HTML_PREVIEW_IMG_BYTES = 8 * 1024 * 1024;
  const HTML_PREVIEW_IMG_TOTAL = 24 * 1024 * 1024;
  const htmlPreviewImgCache = new Map(); // full path + size + date -> data URI (the last few)
  const HTML_PREVIEW_IMG_TAG = /(<img\b[^>]*?\ssrc\s*=\s*)(["'])([^"']+)\2/gi;

  // The file a picture's src stands for, or null when it is not a relative image inside `noteDir`
  // (a web address, a data: URI, a network/device path, an absolute path, `..` traversal, or no note folder).
  function htmlPreviewImagePath(src, noteDir) {
    if (!src || !noteDir) return null;
    let p = String(src).split(/[?#]/)[0];
    try { p = decodeURIComponent(p); } catch (e) { /* a stray % stays as it is */ }
    p = p.trim();
    if (!p || p.indexOf('\0') !== -1) return null;
    if (/^[a-z][a-z0-9+.-]+:/i.test(p)) return null; // http:, https:, file:, data:, blob:, javascript: ... (a drive letter is one letter)
    if (/^[\\/]{2}/.test(p) || /^[\\/]\?\?[\\/]/.test(p)) return null; // \\host\share, //host/share, /\, \/, \??\, \\?\, \\.\
    if (p.split(/[\\/]/).includes('..')) return null; // never allow parent-directory traversal outside noteDir
    if (!/\.(png|jpe?g|gif|webp|bmp|svg|avif|tiff?|ico)$/i.test(p)) return null;
    if (/^[a-zA-Z]:/.test(p) || p.charAt(0) === '/' || p.charAt(0) === '\\') return null; // restrict HTML preview inlining to relative paths inside noteDir
    const rel = p.replace(/^(\.[\\/])+/, '');
    if (!rel || rel === '.' || rel.charAt(0) === '/' || rel.charAt(0) === '\\') return null;
    return String(noteDir).replace(/[\\/]+$/, '') + '/' + rel;
  }

  function hasHtmlPreviewImages(html) {
    HTML_PREVIEW_IMG_TAG.lastIndex = 0;
    let m;
    while ((m = HTML_PREVIEW_IMG_TAG.exec(html)) !== null) {
      if (htmlPreviewImagePath(m[3], 'x') !== null) return true;
    }
    return false;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function htmlPreviewImageData(fullPath, budget) {
    const url = '/api/image?path=' + encodeURIComponent(fullPath);
    const head = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (!head.ok) return null;
    const size = Number(head.headers.get('content-length')) || 0;
    if (size > HTML_PREVIEW_IMG_BYTES || size > budget.left) return null;
    const key = fullPath + '|' + size + '|' + (head.headers.get('last-modified') || '');
    if (htmlPreviewImgCache.has(key)) {
      budget.left -= size;
      return htmlPreviewImgCache.get(key);
    }
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size > HTML_PREVIEW_IMG_BYTES || blob.size > budget.left) return null;
    const data = await blobToDataUrl(blob);
    budget.left -= blob.size;
    if (htmlPreviewImgCache.size >= 16) htmlPreviewImgCache.delete(htmlPreviewImgCache.keys().next().value);
    htmlPreviewImgCache.set(key, data);
    return data;
  }

  async function inlineHtmlPreviewImages(html, noteDir) {
    if (!noteDir) return html;
    const wanted = new Map(); // the src as written -> its data URI
    HTML_PREVIEW_IMG_TAG.lastIndex = 0;
    let m;
    while ((m = HTML_PREVIEW_IMG_TAG.exec(html)) !== null) {
      if (wanted.size >= HTML_PREVIEW_IMG_MAX) break;
      if (!wanted.has(m[3]) && htmlPreviewImagePath(m[3], noteDir) !== null) wanted.set(m[3], null);
    }
    if (!wanted.size) return html;
    const budget = { left: HTML_PREVIEW_IMG_TOTAL };
    for (const src of wanted.keys()) {
      const fullPath = htmlPreviewImagePath(src, noteDir);
      if (!fullPath) continue;
      try { wanted.set(src, await htmlPreviewImageData(fullPath, budget)); } catch (e) { /* the picture stays as written */ }
    }
    return html.replace(HTML_PREVIEW_IMG_TAG, (all, head, quote, src) => (wanted.get(src) ? head + quote + wanted.get(src) + quote : all));
  }

  function renderHtmlPreviewTo(rawHtml, targetPane, tabObj) {
    targetPane.classList.remove('table-mode');
    targetPane.classList.add('html-mode');
    trackOwnInput(); // see openExternalFromHtmlPreview: a page that starts running now must not ride on the input that opened it
    let frame = targetPane.querySelector('#html-preview-frame');

    const helperScript = `
<script>
(function() {
  window.addEventListener('message', function(e) {
    if (e.data && e.data.type === 'scrollRatio') {
      var max = document.documentElement.scrollHeight - window.innerHeight;
      if (max > 0) window.scrollTo({ top: max * e.data.ratio, behavior: 'instant' });
    }
  });
  window.addEventListener('scroll', function() {
    var max = document.documentElement.scrollHeight - window.innerHeight;
    if (max > 0) {
      window.parent.postMessage({ type: 'previewScroll', ratio: window.scrollY / max }, '*');
    }
  });
  document.addEventListener('click', function(e) {
    var a = e.target.closest('a');
    if (a && a.href) {
      var href = a.getAttribute('href') || a.href;
      if (href.startsWith('http://') || href.startsWith('https://')) {
        e.preventDefault();
        window.parent.postMessage({ type: 'openExternal', url: href }, '*');
      }
    }
  });
})();
<\/script>
`;

    let fullDoc;
    if (rawHtml.toLowerCase().includes('</body>')) {
      const idx = rawHtml.toLowerCase().lastIndexOf('</body>');
      fullDoc = rawHtml.substring(0, idx) + helperScript + rawHtml.substring(idx);
    } else {
      fullDoc = rawHtml + helperScript;
    }

    if (!frame) {
      targetPane.innerHTML = '';
      frame = document.createElement('iframe');
      frame.id = 'html-preview-frame';
      frame.setAttribute('sandbox', 'allow-scripts allow-modals allow-forms');
      frame.style.width = '100%';
      frame.style.height = '100%';
      frame.style.border = 'none';
      frame.style.display = 'block';
      frame.style.background = 'var(--bg-html-page)';
      targetPane.appendChild(frame);
    }

    // A page with pictures next to it is shown once they are read in; any other at once. A newer render makes an older one that is still
    // reading pictures give up.
    const seq = (targetPane.__htmlPreviewSeq = (targetPane.__htmlPreviewSeq || 0) + 1);
    if (!hasHtmlPreviewImages(fullDoc)) {
      frame.srcdoc = fullDoc;
      return;
    }
    getNoteDir(tabObj).then((dir) => inlineHtmlPreviewImages(fullDoc, dir)).then((doc) => {
      if (targetPane.__htmlPreviewSeq === seq) frame.srcdoc = doc;
    }).catch(() => {
      if (targetPane.__htmlPreviewSeq === seq) frame.srcdoc = fullDoc;
    });
  }

  // Core Markdown & Diagram Renderer (Reusable for both Primary and Secondary panes)
  const __perfKb = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.keyboard) || {};
  const PREVIEW_RESPONSIVE_CHAR_LIMIT = (__perfKb.previewResponsiveCharLimit >= 120000 && __perfKb.previewResponsiveCharLimit <= 350000)
    ? __perfKb.previewResponsiveCharLimit
    : 250000;

  function formatPreviewSize(chars) {
    return Number(chars || 0).toLocaleString('en-US');
  }

  function slicePreviewForResponsiveness(text, maxChars) {
    const s = text || '';
    const limit = maxChars > 0 ? maxChars : PREVIEW_RESPONSIVE_CHAR_LIMIT;
    if (s.length <= limit) {
      return { text: s, truncated: false, shownChars: s.length, totalChars: s.length };
    }
    let cut = s.lastIndexOf('\n', limit);
    if (cut <= 0) cut = limit;
    let out = s.slice(0, cut);
    let openFence = '';
    let pos = 0;
    while (pos < out.length) {
      let end = out.indexOf('\n', pos);
      if (end === -1) end = out.length;
      let line = out.slice(pos, end);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (m) {
        const marker = m[1];
        if (!openFence) {
          if (!(marker[0] === '`' && m[2].indexOf('`') !== -1)) openFence = marker;
        } else if (marker[0] === openFence[0] && marker.length >= openFence.length && /^\s*$/.test(m[2])) {
          openFence = '';
        }
      }
      pos = end + 1;
    }
    if (openFence) {
      out += '\n' + openFence;
    }
    return { text: out, truncated: true, shownChars: cut, totalChars: s.length };
  }

  function resolvePreviewBaseDir(tabObj) {
    let baseDir = lastPipedCwd || '';
    if (!baseDir && tabObj && tabObj.path) {
      baseDir = tabObj.path.replace(/[\\\/][^\\\/]+$/, '');
    }
    return baseDir;
  }

  function renderMarkdownContentTo(rawContent, targetPane, tabObj, opts) {
    if (!targetPane) return;
    const text = rawContent || '';

    if (isHtmlDocument(text, (tabObj && (tabObj.path || tabObj.title)) || '')) {
      targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(targetPane);
      const fencedPage = unwrapFencedHtmlDocument(text);
      renderHtmlPreviewTo(fencedPage !== null ? fencedPage : text, targetPane, tabObj);
      return;
    }

    targetPane.classList.remove('html-mode');
    targetPane.classList.remove('table-mode');

    if (!mdInstance) {
      targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(targetPane);
      targetPane.innerHTML = '<pre>' + escapeHtml(text) + '</pre>';
      return;
    }

    let previewSlice = { text: text, truncated: false, shownChars: text.length, totalChars: text.length };
    if (!(opts && opts.full) && !(tabObj && tabObj._fullPreviewAllowed) && text.length > PREVIEW_RESPONSIVE_CHAR_LIMIT) {
      previewSlice = slicePreviewForResponsiveness(text, PREVIEW_RESPONSIVE_CHAR_LIMIT);
    }

    let rawText = previewSlice.text;

    // 0. HTML comments are not shown (html_comments.js: outside code, syki markers left for stripMarkers). Taken out
    //    before the code is set aside, so a fence inside a comment can never pair with a real one.
    if (window.HtmlComments && rawText.indexOf('<!--') !== -1) {
      rawText = window.HtmlComments.removeComments(rawText);
    }

    // 0b. The history link a rewrite leaves is for the editor: the preview does not show it (file_anchor.js stripHistoryLinks; code is left alone).
    if (window.FileAnchor && typeof window.FileAnchor.stripHistoryLinks === 'function') {
      rawText = window.FileAnchor.stripHistoryLinks(rawText);
    }

    const noteDir = (tabObj && tabObj.path) ? tabObj.path.replace(/[\\\/][^\\\/]+$/, '') : '';
    const baseDir = resolvePreviewBaseDir(tabObj);

    // Render Markdown incrementally by section (caching unchanged sections and linkifying VS Code
    // paths on the HTML string before DOM insertion), falling back to full-document rendering
    // whenever global constructs (footnotes / reference links) are present.
    let dirtyRoots;
    let isFullRender = false;
    if (window.PreviewIncremental && typeof window.PreviewIncremental.renderPane === 'function') {
      const result = window.PreviewIncremental.renderPane(targetPane, rawText, {
        mdInstance: mdInstance,
        baseDir: baseDir,
        noteDir: noteDir
      });
      dirtyRoots = result.dirtyElements;
      isFullRender = !!result.fullFallback;
      if (!isFullRender && window.PreviewMarkdown && typeof window.PreviewMarkdown.deduplicateHeadingIds === 'function') {
        window.PreviewMarkdown.deduplicateHeadingIds(targetPane);
      }
    } else {
      const html = mdInstance.render(rawText);
      targetPane.innerHTML = html;
      linkifyVsCodePaths(targetPane, tabObj);
      dirtyRoots = [targetPane];
      isFullRender = true;
    }

    if (isFullRender) {
      targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
    }
    const paneMermaidGen = targetPane._mermaidRenderGen || 0;

    // Resolve local image paths and collect Mermaid blocks ONLY inside newly created/updated sections
    const mermaidJobs = [];
    for (let r = 0; r < dirtyRoots.length; r++) {
      const root = dirtyRoots[r];
      if (!root) continue;

      try {
        const imgs = root.querySelectorAll('img');
        imgs.forEach(img => {
          // preview_images.js: decodes the percent-escapes markdown-it puts in `src` (a space in
          // "Application Support", non-ASCII file names) so /api/image gets the real path.
          const fullPath = window.PreviewImages.resolveLocalImagePath(img.getAttribute('src'), noteDir);
          if (fullPath === null) return;
          // '' is a network path (//host/share/x.png): nothing is requested, the image just stays empty.
          if (fullPath === '') { img.removeAttribute('src'); return; }
          img.src = '/api/image?path=' + encodeURIComponent(fullPath);
        });
      } catch (e) {
        console.warn('Failed to resolve local preview images:', e);
      }

      const blocks = root.querySelectorAll('pre code.language-mermaid');
      if (blocks.length > 0) {
        const sectionGen = (root._mermaidSectionGen || 0) + 1;
        root._mermaidSectionGen = sectionGen;
        blocks.forEach(block => {
          mermaidJobs.push({ block: block, root: root, sectionGen: sectionGen });
        });
      }
    }

    // Render Mermaid diagrams on demand (only for dirty sections)
    if (mermaidJobs.length > 0) {
      ensureMermaidLibraries().then(() => {
        if (!window.mermaid || (targetPane._mermaidRenderGen || 0) !== paneMermaidGen) return;
        const tone = applyMermaidTone();
        mermaidJobs.forEach(async (job, idx) => {
          const { block, root, sectionGen } = job;
          if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen) return;
          const diagramCode = block.textContent;
          const container = block.parentElement;
          if (!container || !container.isConnected) return;
          container.dataset.mermaidSrc = diagramCode; // printing draws a dark-tone diagram again in the light tone (print_preview.js)
          const id = 'mermaid-svg-' + idx + '-' + Date.now();
          try {
            let drawn = /^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(diagramCode) ? sanitizeMermaidSubgraphs(diagramCode) : diagramCode;
            let svg;
            try {
              svg = (await window.mermaid.render(id, drawn)).svg;
            } catch (firstErr) {
              removeMermaidLeftovers(id);
              const sanitized = sanitizeMermaidSubgraphs(drawn);
              if (sanitized !== drawn) {
                drawn = sanitized;
                svg = (await window.mermaid.render(id + '-retry', drawn)).svg;
              } else {
                throw firstErr;
              }
            }
            if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen || !container.isConnected) {
              removeMermaidLeftovers(id);
              removeMermaidLeftovers(id + '-retry');
              return;
            }
            container.dataset.mermaidSrc = drawn;
            container.innerHTML = svg;
            window.MermaidTone.decorate(container, tone, t('mermaidToneToggle'), flipMermaidTone, currentLook(), {
              copyTitle: t('mermaidCopyImage'),
              onCopy: () => copyMermaidDiagramAsPng(container),
              saveTitle: t('mermaidSaveImage'),
              onSave: () => saveMermaidDiagramAsPng(container)
            });
          } catch (err) {
            removeMermaidLeftovers(id);
            removeMermaidLeftovers(id + '-retry');
            if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen || !container.isConnected) return;
            const hint = '例: subgraph id["名前"] のように引用符で囲むと描画できます。';
            container.innerHTML =
              '<div class="mermaid-error" style="color:var(--coral);">' +
              escapeHtml(t('mermaidError')) + escapeHtml(err.message) +
              '<div style="margin-top:4px;font-size:12px;color:var(--text-muted);">' + escapeHtml(hint) + '</div>' +
              '<pre style="margin-top:6px;white-space:pre-wrap;"><code>' + escapeHtml(diagramCode) + '</code></pre>' +
              '</div>';
          }
        });
      });
    }

    // Manage large-note truncation notice without disturbing cached section elements
    let existingNotice = null;
    for (let i = targetPane.children.length - 1; i >= 0; i--) {
      if (targetPane.children[i].classList && targetPane.children[i].classList.contains('preview-large-notice')) {
        existingNotice = targetPane.children[i];
        break;
      }
    }

    if (previewSlice.truncated) {
      const noticeText = t('previewLargeNotice', {
        shown: formatPreviewSize(previewSlice.shownChars),
        total: formatPreviewSize(previewSlice.totalChars)
      });
      if (existingNotice) {
        const msg = existingNotice.querySelector('span');
        if (msg) msg.textContent = noticeText;
        const fullBtn = existingNotice.querySelector('button');
        if (fullBtn) {
          fullBtn.onclick = () => {
            if (tabObj) tabObj._fullPreviewAllowed = true;
            renderMarkdownContentTo(text, targetPane, tabObj, { full: true });
          };
        }
        if (existingNotice !== targetPane.lastElementChild) {
          targetPane.appendChild(existingNotice);
        }
      } else {
        const notice = document.createElement('div');
        notice.className = 'preview-large-notice';
        const msg = document.createElement('span');
        msg.textContent = noticeText;
        const fullBtn = document.createElement('button');
        fullBtn.type = 'button';
        fullBtn.className = 'btn-secondary';
        fullBtn.textContent = t('previewRenderFullBtn');
        fullBtn.onclick = () => {
          if (tabObj) tabObj._fullPreviewAllowed = true;
          renderMarkdownContentTo(text, targetPane, tabObj, { full: true });
        };
        notice.appendChild(msg);
        notice.appendChild(fullBtn);
        targetPane.appendChild(notice);
      }
    } else if (existingNotice && existingNotice.parentNode === targetPane) {
      targetPane.removeChild(existingNotice);
    }
  }

  // Feature 5: Detect path/to/file.ext:line and convert to vscode:// URI links via DOM text-node traversal (fallback)
  function linkifyVsCodePaths(container, tabObj) {
    if (!container || !window.PreviewMarkdown) return;
    window.PreviewMarkdown.linkifyVsCodePaths(container, resolvePreviewBaseDir(tabObj));
  }

  function sanitizeMermaidSubgraphs(src) {
    if (window.MermaidTone && typeof window.MermaidTone.sanitizeSource === 'function') {
      return window.MermaidTone.sanitizeSource(src);
    }
    let idx = 0;
    return String(src || '')
      .replace(/^([ \t]*)sub[- ]?graph([ \t]+)/gim, '$1subgraph$2')
      .replace(/^(\s*subgraph\s+)(.+)$/gm, (full, prefix, rest) => {
        const title = rest.trim();
        if (!title || title.startsWith('"') || /\[.*\]/.test(title)) return full;
        if (!/[（）()「」【】]/.test(title)) return full;
        idx += 1;
        const escaped = title.replace(/"/g, '\\"');
        return `${prefix}sg_${idx}["${escaped}"]`;
      });
  }

  async function renderPreview() {
    const activeTab = getActiveTab();
    const tabPath = (activeTab && (activeTab.path || activeTab.title)) || '';
    if (isTableDocument(tabPath)) {
      await ensureTablePreviewLibrary();
      if (window.TablePreview) {
        if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(previewPane);
        window.TablePreview.renderTablePreview(editorEl.value, previewPane, activeTab);
        return;
      }
    }
    await ensureRendererLibraries();
    renderMarkdownContentTo(editorEl.value, previewPane, activeTab);
  }

  async function renderSecondaryPreview() {
    if (!isSplitMode || secondaryViewMode !== 'preview') return;
    const secTab = getTab(secondaryTabId) || getActiveTab();
    if (!secTab) return;
    const tabPath = secTab.path || secTab.title || '';
    if (isTableDocument(tabPath)) {
      await ensureTablePreviewLibrary();
      if (window.TablePreview) {
        if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(secondaryPreviewPane);
        window.TablePreview.renderTablePreview(secTab.content, secondaryPreviewPane, secTab);
        return;
      }
    }
    await ensureRendererLibraries();
    renderMarkdownContentTo(secTab.content, secondaryPreviewPane, secTab);
  }

  function isUnsafePreviewLocalPath(p) {
    if (window.FileAnchor && typeof window.FileAnchor.isUnsafeLocalPath === 'function') {
      return window.FileAnchor.isUnsafeLocalPath(p);
    }
    if (typeof p !== 'string') return true;
    if (p.indexOf('\0') !== -1) return true;
    const trimmed = p.trim();
    if (!trimmed) return true;
    if (/^[\\/]{2}|^[\\/]\?\?[\\/]/.test(trimmed)) return true;
    const rest = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (rest.indexOf(':') !== -1) return true;
    return false;
  }

  // Intercept all in-preview link clicks to prevent in-webview navigation
  [previewPane, secondaryPreviewPane].forEach(pane => {
    if (!pane) return;
    pane.addEventListener('click', async (e) => {
      const link = e.target.closest('a');
      if (link && (link.href || link.getAttribute('href'))) {
        e.preventDefault();
        const rawHref = link.getAttribute('href') || link.href;
        const trimmedHref = String(rawHref || '').trim();
        if (trimmedHref.startsWith('#')) {
          const targetId = trimmedHref.slice(1);
          if (targetId) {
            scrollPreviewToAnchor(pane, targetId, { smooth: true });
          }
          return;
        }
        if (/^(https?:|vscode:)\/\//i.test(trimmedHref)) {
          if (window.backend && window.backend.openExternal) {
            window.backend.openExternal(trimmedHref);
          } else {
            window.open(trimmedHref, '_blank', 'noopener,noreferrer');
          }
          return;
        }

        // Local or relative file link: parse file:// URLs with the same rules as file_anchor.js
        // and reject UNC/device/NUL/ADS paths before touching readFileByPath or openExternal.
        let targetPath = trimmedHref;
        if (/^file:\/\/[\\/]{2}/i.test(targetPath)) {
          return;
        }
        if (/^file:\/\/\//i.test(targetPath)) {
          try { targetPath = decodeURIComponent(targetPath.slice(8)); } catch (err) { targetPath = targetPath.slice(8); }
        } else if (/^file:\/\/localhost[\\/]/i.test(targetPath)) {
          try { targetPath = decodeURIComponent(targetPath.slice(17)); } catch (err) { targetPath = targetPath.slice(17); }
        } else if (/^file:\/\/[a-zA-Z]:[\\/]/i.test(targetPath)) {
          try { targetPath = decodeURIComponent(targetPath.slice(7)); } catch (err) { targetPath = targetPath.slice(7); }
        } else if (/^file:\/\//i.test(targetPath)) {
          return;
        } else {
          try { targetPath = decodeURIComponent(targetPath); } catch (err) { /* leave as-is */ }
        }
        if (isUnsafePreviewLocalPath(targetPath)) {
          return;
        }
        // If relative path and current tab has a file path, resolve against current tab's folder
        const curTab = getActiveTab();
        if (curTab && curTab.path && !targetPath.includes(':') && !targetPath.startsWith('/') && !targetPath.startsWith('\\')) {
          const sep = curTab.path.includes('\\') ? '\\' : '/';
          const dir = curTab.path.substring(0, curTab.path.lastIndexOf(sep));
          if (dir) {
            targetPath = dir + sep + targetPath.replace(/[\\/]/g, sep);
          }
        }
        if (isUnsafePreviewLocalPath(targetPath)) {
          return;
        }

        if (window.backend && window.backend.readFileByPath) {
          try {
            const res = await window.backend.readFileByPath(targetPath);
            if (res) {
              createTab(res.title || targetPath.split(/[\\/]/).pop(), res.content, res.path || targetPath, res.encoding);
              return;
            }
          } catch (err) {
            console.warn('Failed to open local link in syki:', err);
          }
        }
        // Fallback for missing backend or file error
        if (window.backend && window.backend.openExternal) {
          window.backend.openExternal(rawHref);
        }
      }
    });
  });

  // The printer button of the preview. On Windows it opens the print panel (print_panel.js: the pages as they will be printed beside
  // their settings, then "Save as PDF" or "Print..."; WebView2 makes the PDF). On a Mac it opens the system's own print dialog
  // (NSPrintOperation, backend.printSystem; "PDF > Save as PDF" is in that dialog), because WKWebView has no window.print() and no
  // PDF engine of ours. print_preview.js and print_panel.js are loaded on the first press and prepare the diagrams and the images;
  // css/print.css is the paper look (it applies only while printing). Without the backend that makes the PDF (a page that is not the
  // app) the press opens the system's print dialog alone.
  // Two buttons: the one at the top right of the full preview, and the one in the header of the pane that shows the preview beside the
  // editor (the side preview, which can be another note than the one in the editor). While something is printed from the side pane,
  // <body data-print-pane="secondary"> tells css/print.css to print that pane and not the full preview.
  let printPanelOpen = false; // the print panel is up (isDialogOpen)
  let rpcPrintBusy = false;   // print.pdf (JSON-RPC) is making a PDF: the buttons wait for it, and a second call is refused
  const btnPreviewPrint = document.getElementById('btn-preview-print');
  const setPrintButtonsDisabled = (on) => {
    if (btnPreviewPrint) btnPreviewPrint.disabled = on;
    if (btnSecondaryPrint) btnSecondaryPrint.disabled = on;
  };
  if (btnPreviewPrint) {
    let printBusy = false;
    let printSide = false; // the pane that is being printed: the side preview (true) or the full preview (false)
    const resetMermaid = () => { mermaidAppliedTone = null; applyMermaidTone(); };
    const idle = () => {
      printBusy = false;
      printPanelOpen = false;
      delete document.body.dataset.printPane;
      setPrintButtonsDisabled(false);
    };
    // What is printed: the pane, and the note it shows (the side preview shows secondaryTabId, which need not be the active note).
    const printTarget = () => (printSide
      ? { pane: secondaryPreviewPane, tab: getTab(secondaryTabId) || getActiveTab() }
      : { pane: previewPane, tab: getActiveTab() });

    // The system's print dialog alone, with the diagrams drawn light for the paper and put back afterwards.
    const printWithSystemDialog = async () => {
      let restore = null;
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true;
        window.removeEventListener('afterprint', finish);
        if (restore) restore();
        idle();
      };
      try {
        if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
        restore = await window.PrintPreview.prepare(printTarget().pane, { resetMermaid: resetMermaid });
        if (isMac && window.backend && window.backend.printSystem) {
          // the native dialog; its answer comes when the dialog is closed (printed, saved or cancelled), and no afterprint
          const tab = printTarget().tab;
          await window.backend.printSystem(tab && tab.title ? String(tab.title).replace(/\.(md|markdown|txt)$/i, '') : '');
          finish();
          return;
        }
        window.addEventListener('afterprint', finish);
        window.print(); // returns when the dialog is closed (afterprint says so too)
        setTimeout(finish, 1500); // a missing afterprint must not leave the diagrams light
      } catch (err) {
        finish();
        showMessage(t('previewPrintFailed', { message: oneLineFailure(err, false) }), 6000, { important: true });
      }
    };

    // side: the pane in the editor's right-hand half (its header button) instead of the full preview
    const startPrint = async (side) => {
      const pane = side ? secondaryPreviewPane : previewPane;
      if (printBusy || rpcPrintBusy || !pane || pane.classList.contains('hidden') || pane.classList.contains('html-mode')) return;
      printBusy = true;
      printSide = side;
      if (side) document.body.dataset.printPane = 'secondary';
      setPrintButtonsDisabled(true);
      if (isMac || !(window.backend && window.backend.printPreview)) {
        await printWithSystemDialog();
        return;
      }
      try {
        await ensureModalHydrated('print-modal', 'partials/print-modal.html');
        if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
        if (!window.PrintPanel) await loadScript('js/print_panel.js?v=1.0.1');
        printPanelOpen = true;
        await window.PrintPanel.open({
          t: t,
          backend: window.backend,
          note: () => { const tab = printTarget().tab; return { title: tab ? tab.title : '', path: tab ? tab.path : '' }; },
          prepare: () => window.PrintPreview.prepare(printTarget().pane, { resetMermaid: resetMermaid }),
          systemPrint: () => window.print(), // the diagrams are already light while the panel is open
          withNativeDialog: withNativeDialog,
          showMessage: showMessage,
          onClose: idle
        });
      } catch (err) {
        idle();
        showMessage(t('previewPrintFailed', { message: oneLineFailure(err, false) }), 6000, { important: true });
      }
    };

    btnPreviewPrint.addEventListener('click', () => startPrint(false));
    if (btnSecondaryPrint) btnSecondaryPrint.addEventListener('click', () => startPrint(true));
  }

  // Smart Proportional Scroll Synchronization (Active when same note is open in editor and side preview)
  let isSyncingEditorScroll = false;
  let isSyncingPreviewScroll = false;

  function shouldSyncScroll() {
    return isSplitMode && 
           secondaryViewMode === 'preview' && 
           syncScrollEnabled && 
           (activeTabId === secondaryTabId);
  }

  let editorScrollRaf = 0;
  editorEl.addEventListener('scroll', () => {
    if (!shouldSyncScroll() || isSyncingEditorScroll || editorScrollRaf) return;
    editorScrollRaf = requestAnimationFrame(() => {
      editorScrollRaf = 0;
      if (!shouldSyncScroll() || isSyncingEditorScroll) return;
      isSyncingPreviewScroll = true;
      const maxEditorScroll = editorEl.scrollHeight - editorEl.clientHeight;
      if (maxEditorScroll > 0) {
        const ratio = editorEl.scrollTop / maxEditorScroll;
        const targetPane = secondaryPreviewPane;
        const frame = targetPane.querySelector('#html-preview-frame');
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage({ type: 'scrollRatio', ratio: ratio }, '*');
        } else {
          const maxPreviewScroll = targetPane.scrollHeight - targetPane.clientHeight;
          targetPane.scrollTop = ratio * maxPreviewScroll;
        }
      }
      setTimeout(() => { isSyncingPreviewScroll = false; }, 40);
    });
  }, { passive: true });

  // The preview moves the editor only when the person is moving the preview (the wheel, a touch, a key, the scrollbar dragged). A preview that is
  // drawn again changes its own height (a diagram is a few lines of text for a moment and then a picture), the browser clamps its scroll position,
  // and that scroll event used to carry the editor away from the line being typed on, which is then out of sight.
  let previewUserActive = false;
  let previewUserTimer = 0;
  const markPreviewUser = (hold) => {
    previewUserActive = true;
    clearTimeout(previewUserTimer);
    if (!hold) previewUserTimer = setTimeout(() => { previewUserActive = false; }, 300);
  };
  ['wheel', 'touchstart', 'touchmove', 'keydown'].forEach((type) => secondaryPreviewPane.addEventListener(type, () => markPreviewUser(false), { passive: true }));
  secondaryPreviewPane.addEventListener('pointerdown', () => markPreviewUser(true), { passive: true });
  document.addEventListener('pointerup', () => { if (previewUserActive) markPreviewUser(false); }, true);

  let previewScrollRaf = 0;
  secondaryPreviewPane.addEventListener('scroll', () => {
    if (!shouldSyncScroll() || isSyncingPreviewScroll || !previewUserActive || previewScrollRaf) return;
    previewScrollRaf = requestAnimationFrame(() => {
      previewScrollRaf = 0;
      if (!shouldSyncScroll() || isSyncingPreviewScroll || !previewUserActive) return;
      isSyncingEditorScroll = true;
      const maxPreviewScroll = secondaryPreviewPane.scrollHeight - secondaryPreviewPane.clientHeight;
      if (maxPreviewScroll > 0) {
        const ratio = secondaryPreviewPane.scrollTop / maxPreviewScroll;
        const maxEditorScroll = editorEl.scrollHeight - editorEl.clientHeight;
        editorEl.scrollTop = ratio * maxEditorScroll;
      }
      setTimeout(() => { isSyncingEditorScroll = false; }, 40);
    });
  }, { passive: true });

  // Handle messages from sandboxed HTML preview iframe (scrolling & external link opening)
  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'previewScroll') {
      // The page scrolls inside its iframe, where no scroll event reaches this document: that is the person reading it (not the
      // echo of the editor's own scroll), so the bars go away.
      if (!isSyncingPreviewScroll && chromeOverlay) chromeOverlay.scrolled();
      if (!isSplitMode || isSyncingPreviewScroll) return;
      isSyncingEditorScroll = true;
      const maxEditorScroll = editorEl.scrollHeight - editorEl.clientHeight;
      if (maxEditorScroll > 0) {
        editorEl.scrollTop = e.data.ratio * maxEditorScroll;
      }
      setTimeout(() => { isSyncingEditorScroll = false; }, 40);
    } else if (e.data && e.data.type === 'openExternal' && e.data.url) {
      openExternalFromHtmlPreview(e);
    }
  });

  // Kept byte-identical (aside from its name's casing) to jev_action.js's and
  // task_manager.js's escapeHTML() — see tests/escape_html_parity_test.mjs.
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // Ghost Text & Autocomplete Engine
  let isAcceptingGhost = false;
  // The overlay mirrors the whole text before the caret so the suggestion lands
  // exactly on the real caret. Rebuilding it from an HTML string re-parsed and
  // re-laid-out a full copy of the note on every suggestion and on every
  // accepted word; keep the spans alive and write textContent instead.
  let ghostInnerEl = null;
  let ghostPrefixSpan = null;
  let ghostSuggestionSpan = null;
  let ghostPrefixText = '';
  let ghostGutter = 0;
  let ghostGutterMeasured = false;
  let ghostGutterRafId = 0;
  // The note the in-flight LLM suggestion was requested for (see __onAutocompleteResult).
  let pendingAutocomplete = null;

  function ghostSpansAttached() {
    return !!(ghostInnerEl && ghostInnerEl.parentElement === ghostOverlayEl &&
      ghostPrefixSpan && ghostPrefixSpan.parentElement === ghostInnerEl &&
      ghostSuggestionSpan && ghostSuggestionSpan.parentElement === ghostInnerEl);
  }

  function ensureGhostSpans() {
    if (!ghostOverlayEl) return false;
    if (ghostSpansAttached()) return true;
    ghostOverlayEl.innerHTML = '';
    ghostInnerEl = document.createElement('div');
    ghostPrefixSpan = document.createElement('span');
    ghostPrefixSpan.className = 'ghost-prefix';
    ghostSuggestionSpan = document.createElement('span');
    ghostSuggestionSpan.className = 'ghost-suggestion';
    ghostInnerEl.appendChild(ghostPrefixSpan);
    ghostInnerEl.appendChild(ghostSuggestionSpan);
    ghostOverlayEl.appendChild(ghostInnerEl);
    ghostPrefixText = '';
    return true;
  }

  // The overlay has to lay out and scroll exactly like the textarea, or the suggestion
  // lands away from the caret:
  //  * Scroll: the overlay only holds the text BEFORE the caret, so its own scroll range
  //    is shorter than the textarea's whenever the note continues below the caret.
  //    Assigning scrollTop gets clamped to that shorter range and draws the suggestion
  //    N lines too low (N = lines below the caret). The inner block is translated
  //    instead: a transform has no range to clamp against.
  //  * Width: a textarea with a vertical scrollbar wraps a scrollbar-width narrower than
  //    the scrollbar-less overlay, which shifts every wrapped line above the caret. The
  //    overlay reserves the same gutter.
  function syncGhostScroll() {
    if (!ghostInnerEl) return;
    ghostInnerEl.style.transform = `translate(${-editorEl.scrollLeft}px, ${-editorEl.scrollTop}px)`;
  }

  function measureGhostGutter() {
    if (!editorEl || !ghostOverlayEl) return;
    const gutter = editorEl.offsetWidth - editorEl.clientWidth;
    ghostGutterMeasured = true;
    if (gutter === ghostGutter) return;
    ghostGutter = gutter;
    ghostOverlayEl.style.right = `${gutter}px`;
  }

  function scheduleGhostGutterSync() {
    if (ghostGutterRafId) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    ghostGutterRafId = raf(() => {
      ghostGutterRafId = 0;
      measureGhostGutter();
    });
  }

  function syncGhostGutter() {
    if (!ghostOverlayEl) return;
    if (!ghostGutterMeasured) {
      scheduleGhostGutterSync();
      return;
    }
    const targetRight = `${ghostGutter}px`;
    if (ghostOverlayEl.style.right !== targetRight) {
      ghostOverlayEl.style.right = targetRight;
    }
  }

  function clearGhostText() {
    ghostSuggestion = '';
    activeImeSuggestion = null;
    if (!ghostOverlayEl) return;
    if (ghostSpansAttached()) {
      if (ghostPrefixText !== '') {
        ghostPrefixSpan.textContent = '';
        ghostPrefixText = '';
      }
      if (ghostSuggestionSpan.textContent !== '') {
        ghostSuggestionSpan.textContent = '';
      }
    } else if (ghostOverlayEl.firstChild) {
      ghostOverlayEl.innerHTML = '';
    }
  }

  function renderGhostText(prefix, suggestion) {
    if (!suggestion || isPreviewMode || !ghostOverlayEl) {
      clearGhostText();
      return;
    }
    // #ghost-overlay only ever draws prefix (invisible) + suggestion (colored): it never
    // redraws whatever real text already follows the caret. #editor sits ON TOP of it
    // (z-index 2 vs 1) and is fully opaque, so real text sitting on the SAME LINE as the
    // caret paints straight over the suggestion and hides it completely — a plain
    // <textarea> can't dim part of its own content to make room. Only guard against that:
    // text on LATER lines (the common case — writing mid-document with more paragraphs
    // below) never overlaps a suggestion drawn right after the caret on its own line, so
    // checking the whole rest of the document here (as an earlier version of this guard
    // did) was overbroad and hid suggestions almost everywhere. Sliced from the actual
    // caret, not from prefix.length: a caller's prefix is normally the text up to the
    // caret, but what matters here is where the caret really is right now.
    const caretNow = editorEl.selectionStart;
    const valueNow = editorEl.value;
    const nextNewline = valueNow.indexOf('\n', caretNow);
    const restOfLine = nextNewline === -1 ? valueNow.slice(caretNow) : valueNow.slice(caretNow, nextNewline);
    if (restOfLine.trim().length > 0) {
      clearGhostText();
      return;
    }
    ghostSuggestion = suggestion;
    ghostTargetCursor = editorEl.selectionStart;

    if (!ensureGhostSpans()) return;
    // Only touch the (huge) prefix node when it actually changed.
    if (prefix !== ghostPrefixText) {
      ghostPrefixSpan.textContent = prefix;
      ghostPrefixText = prefix;
    }
    if (ghostSuggestionSpan.textContent !== suggestion) {
      ghostSuggestionSpan.textContent = suggestion;
    }
    syncGhostGutter();
    syncGhostScroll();
  }

  // IME retype (Windows, opt-in): instead of committing the hiragana, remove the romaji and have the OS input method
  // type the same keys again, so the word arrives as an unconfirmed composition and Space offers kanji. If no
  // composition starts (the IME did not react, the window lost focus), the hiragana is committed as before.
  const IME_RETYPE_WAIT_MS = 900;
  let pendingImeRetype = null;
  let imeRetypeSeq = 0;

  function imeRetypeAvailable() {
    return !!(config.general && config.general.imeGuardianRetype && window.backend && window.backend.retypeWithImeAsync &&
      platformCapabilities.nativeImeSwitch !== false);
  }

  // Why the retype gave up, for the short message that follows a fall-back: 'timeout' (no composition started) or
  // what the Go side said (the window was not in front, the keys could not be sent).
  function imeRetypeReasonText(reason) {
    if (reason === 'timeout') return t('imeRetypeReasonTimeout');
    return String(reason || '').slice(0, 80);
  }

  function finishImeRetype(p, reason) {
    if (pendingImeRetype !== p) return;
    pendingImeRetype = null;
    clearTimeout(p.timer);
    const plan = typeof planImeRetypeFallback === 'function'
      ? planImeRetypeFallback(editorEl.value, p.pos, p.romaji, editorEl.selectionStart) : null;
    if (plan) {
      editorEl.setSelectionRange(plan.start, plan.end);
      insertTextWithUndo(p.hiragana);
      const why = imeRetypeReasonText(reason);
      showMessage(t('imeRetypeFellBack') + (why ? ' (' + why + ')' : ''), 5000);
    }
    if (window.backend && window.backend.setIMEMode) {
      try { window.backend.setIMEMode(true); } catch (_) {}
    }
    onEditorInput();
  }

  function startImeRetype(startPos, endPos, romaji, hiragana) {
    editorEl.focus();
    const before = editorEl.value;
    editorEl.setSelectionRange(startPos, endPos);
    let removed = false;
    try { removed = document.execCommand('delete'); } catch (_) { removed = false; }
    const expected = before.substring(0, startPos) + before.substring(endPos);
    if (!removed || editorEl.value !== expected) {
      editorEl.value = expected;
      editorEl.setSelectionRange(startPos, startPos);
    }
    const pending = { id: 'ime-retype-' + (++imeRetypeSeq), pos: startPos, romaji: romaji, hiragana: hiragana, timer: 0 };
    pending.timer = setTimeout(() => finishImeRetype(pending, 'timeout'), IME_RETYPE_WAIT_MS);
    pendingImeRetype = pending;
    onEditorInput();
    try {
      Promise.resolve(window.backend.retypeWithImeAsync(pending.id, romaji)).catch((e) => finishImeRetype(pending, e && e.message));
    } catch (e) {
      finishImeRetype(pending, e && e.message);
    }
  }

  // The keys were not sent (another window was in front, ...): do not wait for a composition that cannot start.
  window.__onImeRetypeResult = function (reqID, errMsg) {
    if (errMsg && pendingImeRetype && pendingImeRetype.id === reqID) finishImeRetype(pendingImeRetype, errMsg);
  };

  // English typed with the IME on (opt-in): the keys of each composition are logged, and when it ends as kana that cannot be
  // romaji, "[Tab: hello]" offers the English back (see englishRetypeCandidate in ime_guardian.js).
  let imeKeyLog = null;
  function getImeKeyLog() {
    if (!imeKeyLog && typeof newImeKeyLog === 'function') imeKeyLog = newImeKeyLog();
    return imeKeyLog;
  }

  function imeReverseWanted() {
    return !!(config.general && config.general.imeGuardian && config.general.imeGuardianReverse &&
      platformCapabilities.nativeImeSwitch !== false);
  }

  editorEl.addEventListener('keydown', (e) => {
    if (!config.general || !config.general.imeGuardianReverse) return;
    const log = getImeKeyLog();
    if (!log) return;
    if (e.isComposing || e.keyCode === 229) imeKeyLogPush(log, e);
    else resetImeKeyLog(log); // a key outside any composition: whatever was logged is over
  }, true);

  // --- Zenkaku / Hankaku Guards & Code Block IME Mode Steering ---
  let lastInCodeBlock = false;
  let imeSyncTimer = null;
  function syncCodeBlockIMEModeNow(editor) {
    if (!config.general || config.general.imeGuardian === false) return;
    if (!window.backend || !window.backend.setIMEMode) return;
    if (platformCapabilities.nativeImeSwitch === false) return;
    const ed = editor || getActiveEditor();
    if (!ed) return;
    // Fast path: 0ns bailout if no backticks exist in text
    if (ed.value.indexOf('`') === -1) {
      if (lastInCodeBlock) lastInCodeBlock = false;
      return;
    }
    const guardian = getImeGuardian();
    if (!guardian || !guardian.isInsideCodeBlock) return;
    const inCode = guardian.isInsideCodeBlock(ed.value, ed.selectionStart);
    if (inCode && !lastInCodeBlock) {
      lastInCodeBlock = true;
      try {
        window.backend.setIMEMode(false);
      } catch (_) {}
    } else if (!inCode && lastInCodeBlock) {
      lastInCodeBlock = false;
    }
  }
  function syncCodeBlockIMEMode(editor) {
    if (!config.general || config.general.imeGuardian === false) return;
    if (!window.backend || !window.backend.setIMEMode) return;
    if (platformCapabilities.nativeImeSwitch === false) return;
    if (IME_SYNC_DEBOUNCE_MS <= 0) {
      syncCodeBlockIMEModeNow(editor);
      return;
    }
    if (imeSyncTimer) clearTimeout(imeSyncTimer);
    imeSyncTimer = setTimeout(() => {
      imeSyncTimer = null;
      syncCodeBlockIMEModeNow(editor);
    }, IME_SYNC_DEBOUNCE_MS);
  }

  function handleZenkakuGuardOnCompositionEnd(editor, committedData) {
    if (!config.general || config.general.imeGuardian === false) return;
    const ed = editor || getActiveEditor();
    if (!ed) return;
    const pos = ed.selectionStart;
    if (pos <= 0 || ed.selectionEnd !== pos) return;

    const val = ed.value;
    const guardian = getImeGuardian();

    // 1. Inside Code: surgically normalize only the newly committed snippet or the character at cursor
    if (guardian && guardian.isInsideCode && guardian.isInsideCode(val, pos)) {
      const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
      const linePrefix = val.substring(lineStart, pos);
      if (/^[ \t]*(・{3}|'{3}|"{3}|@{3}|…+|｀{3})[ \t]*$/.test(linePrefix)) {
        const indent = linePrefix.match(/^[ \t]*/)[0];
        replaceRangeWithUndo(ed, lineStart, pos, indent + '```');
        ed.setSelectionRange(lineStart + indent.length + 3, lineStart + indent.length + 3);
        onEditorInput(ed);
        return true;
      }
      if (typeof normalizeZenkakuCode === 'function') {
        const committed = committedData || '';
        const len = committed.length;
        if (len > 0 && pos >= len && val.substring(pos - len, pos) === committed) {
          const norm = normalizeZenkakuCode(committed);
          if (norm !== committed) {
            replaceRangeWithUndo(ed, pos - len, pos, norm);
            ed.setSelectionRange(pos - len + norm.length, pos - len + norm.length);
            onEditorInput(ed);
            return true;
          }
        } else if (pos >= 1) {
          const char = val.charAt(pos - 1);
          const norm = normalizeZenkakuCode(char);
          if (norm !== char) {
            replaceRangeWithUndo(ed, pos - 1, pos, norm);
            ed.setSelectionRange(pos, pos);
            onEditorInput(ed);
            return true;
          }
        }
      }
      return false;
    }

    // 2. Outside Code:
    // 2a. Inline backtick: ｀ right before caret becomes `
    if (pos >= 1 && val.charAt(pos - 1) === '｀') {
      replaceRangeWithUndo(ed, pos - 1, pos, '`');
      ed.setSelectionRange(pos, pos);
      onEditorInput(ed);
      return true;
    }

    // 2b. Line-Start Markdown triggers (headings, lists, blockquotes, code fences)
    const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
    const linePrefix = val.substring(lineStart, pos);
    if (typeof normalizeZenkakuMarkdownPrefix === 'function') {
      const normPrefix = normalizeZenkakuMarkdownPrefix(linePrefix);
      if (normPrefix !== linePrefix) {
        replaceRangeWithUndo(ed, lineStart, pos, normPrefix);
        ed.setSelectionRange(lineStart + normPrefix.length, lineStart + normPrefix.length);
        onEditorInput(ed);
        return true;
      }
    }
    return false;
  }

  function offerEnglishRetype(committed) {
    const log = getImeKeyLog();
    if (!log) return;
    const keys = log.valid ? log.text : '';
    resetImeKeyLog(log);
    if (!keys || !committed || !imeReverseWanted() || isPreviewMode) return;
    const english = typeof englishRetypeCandidate === 'function' ? englishRetypeCandidate(keys, committed) : null;
    if (!english) return;
    const end = editorEl.selectionStart;
    const start = end - committed.length;
    if (editorEl.selectionEnd !== end || start < 0 || editorEl.value.substring(start, end) !== committed) return;
    currentAutocompleteReqId = '';
    pendingAutocomplete = null;
    activeImeSuggestion = { reverse: true, startPos: start, endPos: end, committed: committed, english: english };
    renderGhostText(editorEl.value.substring(0, end), ` [Tab: ${english}]`);
  }

  function acceptImeSuggestion() {
    if (!activeImeSuggestion) return false;
    const currentCursor = editorEl.selectionStart;
    if (currentCursor !== activeImeSuggestion.endPos) {
      activeImeSuggestion = null;
      clearGhostText();
      return false;
    }

    if (activeImeSuggestion.reverse) {
      // English typed with the IME on: put the English where the kana is, and leave the IME in direct input
      const { startPos, endPos, english } = activeImeSuggestion;
      activeImeSuggestion = null;
      clearGhostText();
      editorEl.setSelectionRange(startPos, endPos);
      insertTextWithUndo(english);
      if (window.backend && window.backend.setIMEMode) {
        try { window.backend.setIMEMode(false); } catch (_) {}
      }
      onEditorInput();
      return true;
    }

    const { startPos, endPos, hiragana, word } = activeImeSuggestion;
    activeImeSuggestion = null;
    clearGhostText();

    if (imeRetypeAvailable() && /^[a-zA-Z]{1,32}$/.test(word || '')) {
      startImeRetype(startPos, endPos, word.toLowerCase(), hiragana);
      return true;
    }

    editorEl.setSelectionRange(startPos, endPos);
    insertTextWithUndo(hiragana);

    // Synchronize OS IME to Japanese (Windows IMM32 / VK_IME_ON)
    if (window.backend && window.backend.setIMEMode) {
      try {
        window.backend.setIMEMode(true);
      } catch (_) {}
    }

    onEditorInput();
    return true;
  }

  function hasNonWhitespaceAfterCaretOnLine(text, cursor) {
    const len = text.length;
    for (let i = cursor; i < len; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 10) return false;
      if (ch !== 32 && ch !== 9 && ch !== 13 && ch !== 0x3000 && !/\s/.test(text.charAt(i))) {
        return true;
      }
    }
    return false;
  }

  function checkImeSuggestion() {
    const isImeEnabled = !!(config.general && config.general.imeGuardian);
    if (!isImeEnabled || isPreviewMode || isComposing) {
      activeImeSuggestion = null;
      return false;
    }
    const guardian = getImeGuardian();
    if (!guardian) {
      activeImeSuggestion = null;
      return false;
    }

    const cursor = editorEl.selectionStart;
    const end = editorEl.selectionEnd;
    if (cursor !== end) {
      activeImeSuggestion = null;
      return false;
    }

    const value = editorEl.value;
    const suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
    if (suggestion) {
      currentAutocompleteReqId = '';
      pendingAutocomplete = null;
      if (hasNonWhitespaceAfterCaretOnLine(value, cursor)) {
        clearGhostText();
        return true;
      }
      activeImeSuggestion = suggestion;
      const textBefore = value.substring(0, cursor);
      renderGhostText(textBefore, ` [Tab: ${suggestion.hiragana}]`);
      return true;
    } else {
      const keepReverse = activeImeSuggestion && activeImeSuggestion.reverse && cursor === activeImeSuggestion.endPos &&
        editorEl.value.substring(activeImeSuggestion.startPos, activeImeSuggestion.endPos) === activeImeSuggestion.committed;
      if (keepReverse) return true; // still on offer: the caller must not clear it or start a completion over it
      if (activeImeSuggestion) {
        activeImeSuggestion = null;
        clearGhostText();
      }
      return false;
    }
  }

  function acceptGhostSuggestion() {
    if (activeImeSuggestion) {
      if (acceptImeSuggestion()) return true;
    }
    if (!ghostSuggestion) return false;
    const currentCursor = editorEl.selectionStart;
    if (currentCursor !== ghostTargetCursor) {
      clearGhostText();
      return false;
    }

    const suggestionToInsert = ghostSuggestion;
    clearGhostText();
    editorEl.setSelectionRange(currentCursor, currentCursor);
    isAcceptingGhost = true;
    try {
      insertTextWithUndo(suggestionToInsert);
    } finally {
      isAcceptingGhost = false;
    }

    onEditorInput(editorEl, getTab(activeTabId), false);
    return true;
  }

  function acceptGhostWord() {
    if (activeImeSuggestion) {
      return acceptImeSuggestion();
    }
    if (!ghostSuggestion) return false;
    const currentCursor = editorEl.selectionStart;
    if (currentCursor !== ghostTargetCursor) {
      clearGhostText();
      return false;
    }

    // Match leading whitespace + word/CJK cluster or punctuation group
    const regex = /^(\s*[\u4E00-\u9FAF]+\s*|\s*[\u3040-\u309F]+\s*|\s*[\u30A0-\u30FF]+\s*|\s*\w+\s*|\s*[^\s\w\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]+\s*|\s+)/;
    const match = ghostSuggestion.match(regex);
    const chunk = (match && match[0] && match[0].length > 0) ? match[0] : ghostSuggestion.charAt(0);
    if (!chunk) return false;

    const remaining = ghostSuggestion.slice(chunk.length);
    editorEl.setSelectionRange(currentCursor, currentCursor);

    isAcceptingGhost = true;
    try {
      insertTextWithUndo(chunk);
    } finally {
      isAcceptingGhost = false;
    }

    const newCursor = editorEl.selectionStart;
    ghostSuggestion = remaining;
    ghostTargetCursor = newCursor;

    const curTab = getTab(activeTabId);
    if (curTab) {
      curTab.content = editorEl.value;
      curTab.isDirty = true;
    }

    if (!ghostSuggestion) {
      clearGhostText();
      onEditorInput(editorEl, curTab, false);
    } else {
      const textBefore = editorEl.value.substring(0, newCursor);
      renderGhostText(textBefore, ghostSuggestion);
      onEditorInput(editorEl, curTab, true); // skipAutocomplete = true
    }
    return true;
  }

  let isComposing = false;

  function triggerAutocompleteDebounced() {
    clearTimeout(autocompleteTimer);

    // Instant synchronous check for IME Guardian suggestion first
    if (checkImeSuggestion()) {
      return; // IME Guardian suggestion is active, bypass LLM network request
    }

    clearGhostText();

    if (!config.autocomplete.enabled || isPreviewMode || isComposing) return;

    const baseDelay = Math.max(config.autocomplete.delayMs || 600, 300);
    const cursorPos = editorEl.selectionStart;
    const isBoundary = cursorPos > 0 && /[\n、。．，：:\s\-・はがをにでともへ]/.test(editorEl.value.charAt(cursorPos - 1));
    const delay = isBoundary ? baseDelay : baseDelay + 300;

    autocompleteTimer = setTimeout(() => {
      if (isComposing || isPreviewMode || !config.autocomplete.enabled) return;

      const cursor = editorEl.selectionStart;
      const end = editorEl.selectionEnd;
      if (cursor !== end) return;

      const fullText = editorEl.value;
      if (!fullText.trim()) return;

      const prefix = fullText.substring(0, cursor);
      const suffix = fullText.substring(cursor);

      if (prefix.trim().length < 2) return;
      // renderGhostText refuses to show a suggestion when real text follows the caret on
      // the SAME LINE (see its own comment): asking for one here would just be a wasted
      // round trip. Text on later lines is fine, so this checks only up to the next
      // newline, not the whole suffix (that would also skip requesting a suggestion for
      // nearly every position in a multi-paragraph note).
      const nextNewlineInSuffix = suffix.indexOf('\n');
      const restOfLine = nextNewlineInSuffix === -1 ? suffix : suffix.slice(0, nextNewlineInSuffix);
      if (restOfLine.trim().length > 0) return;

      const reqId = genReqId('ac_');
      currentAutocompleteReqId = reqId;
      pendingAutocomplete = { prefix, tabId: activeTabId };

      if (config.autocomplete.enabled) setPredictStatus('busy');

      if (window.backend && window.backend.autocompleteAsync) {
        window.backend.autocompleteAsync(reqId, prefix, suffix, JSON.stringify(config.autocomplete));
      }
    }, delay);
  }

  window.__onAutocompleteResult = function (reqId, suggestion, errMsg) {
    if (reqId !== currentAutocompleteReqId) return;
    const asked = pendingAutocomplete;
    pendingAutocomplete = null;

    if (errMsg) {
      if (!activeImeSuggestion) clearGhostText();
      // In words (the same sorting as the ask bar's failure), not the Go client's raw line: that one is Japanese, cut at 160
      // characters in the tooltip and shown to someone who never asked the AI for anything. The model asked is the prediction's own.
      setPredictStatus('error', describeLlmFailure(errMsg, config.autocomplete).summary);
      return;
    }

    setPredictStatus('ok');

    if (activeImeSuggestion) return;

    if (!suggestion || isPreviewMode) {
      clearGhostText();
      return;
    }

    // A suggestion continues the note exactly as it was when it was requested. If the
    // caret or the text before it has changed since (Enter pressed, caret moved, note
    // switched), it no longer belongs at the caret: drawing it there is what put
    // "ございます" on the line below "おはよう". Drop it; the next pause asks again.
    const cursor = editorEl.selectionStart;
    if (!asked || asked.tabId !== activeTabId ||
        editorEl.selectionEnd !== cursor || cursor !== asked.prefix.length ||
        !editorEl.value.startsWith(asked.prefix)) {
      clearGhostText();
      return;
    }

    renderGhostText(asked.prefix, suggestion);
  };

  // --- LLM tasks: one engine for "send a prompt, swap an in-note anchor for the answer" (ask bar, Auto Selector) ---

  // Hosted services that always reject a keyless request (openAIHostNeedsKey + the Gemini endpoint in pkg/llm);
  // local servers (Ollama, LM Studio, a LAN box) work without a key.
  const LLM_KEY_HOSTS = ['googleapis.com', 'openai.com', 'groq.com', 'together.xyz', 'openrouter.ai'];

  // False when the built-in LLM cannot possibly answer (no model / URL, or a hosted service without a key).
  function isLlmConfigured(showToast) {
    const cfg = config.text || {};
    const baseUrl = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim();
    let ok = !!baseUrl && !!model;
    if (ok && !String(cfg.apiKey || '').trim()) {
      ok = !(model.toLowerCase().indexOf('gemini') !== -1 || LLM_KEY_HOSTS.some((host) => baseUrl.indexOf(host) !== -1));
    }
    if (!ok && showToast) showMessage(t('askLlmNotConfigured'), 4500);
    return ok;
  }

  // The live text of a note, wherever it is shown (null when the tab is gone).
  function getTabText(tabId) {
    const tab = getTab(tabId);
    if (!tab) return null;
    if (tabId === activeTabId && editorEl) return editorEl.value;
    if (isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && editorSecondary) return editorSecondary.value;
    return tab.content || '';
  }

  function finishLlmTask(reqId, info, status, errorText) {
    if (!info || !(info.isTask || info.listed)) return;
    if (status === 'completed' && Array.isArray(info.injectedNerves) && info.injectedNerves.length > 0) {
      recordNerveFired(info.injectedNerves);
    }
    if (window.TaskManager && window.TaskManager.updateTask) {
      window.TaskManager.updateTask(reqId, { status: status, error: errorText || undefined });
    }
    if (typeof info.onFinish === 'function') {
      try {
        info.onFinish(status);
      } catch (e) {
        console.warn('LLM task onFinish failed:', e);
      }
    }
  }

  // The text that replaces a task's anchor: the caller's wrapper (a throwing wrapper falls back to the plain text).
  // A failure is always one line: providers answer with multi-line JSON.
  function llmTaskReplacement(info, cleanedResult, errorText) {
    if (errorText && info.restoreOnError) return info.cancelReplacement || '';
    const message = errorText ? plainLlmError(errorText) : '';
    const fallback = errorText ? `[${t('llmError')}${message}]` : cleanedResult;
    const wrap = errorText ? info.wrapError : info.wrapResult;
    if (typeof wrap !== 'function') return fallback;
    try {
      const wrapped = wrap(errorText ? message : cleanedResult);
      return typeof wrapped === 'string' ? wrapped : fallback;
    } catch (e) {
      return fallback;
    }
  }

  // Starts an LLM request whose answer replaces `anchorText` (already in the note) and lists it in the task panel.
  //   opts: { tabId, prompt, anchorText, label?, wrapResult?(text) -> string, wrapError?(message) -> string,
  //           cancelReplacement?: string (what a cancel leaves in place of the anchor, default ''),
  //           restoreOnError?: boolean (a failure puts cancelReplacement back instead of writing the error into the note),
  //           baseline?: { content, dirty } (the note before the anchor went in: a cancel or failure that puts back exactly that
  //             text leaves the note as unmodified as it was),
  //           persistRestore?: string (what a saved file / session holds in place of the anchor while the request waits),
  //           baseline?: { content, dirty } (the note before the anchor went in: a cancel or failure that restores exactly that
  //             text leaves the note as unmodified as it was), persistRestore?: string (what a saved file / session holds in
  //             place of the anchor while the request is waiting; without it the anchor is saved as it is),
  //           onFailure?(errorText) -> boolean (called after that; true = it showed the failure itself, so no toast),
  //           onFinish?(status: 'completed' | 'failed' | 'canceled') }
  // Returns the request id, or null when it cannot start.
  function isCloudEndpoint(cfg) {
    const c = cfg || (config && config.text) || {};
    const provider = String(c.provider || '').trim().toLowerCase();
    if (provider === 'syki-lite' || provider === 'syki-ghost' || provider === 'syki-decision') {
      return false;
    }
    const base = String(c.baseUrl || '').trim().toLowerCase();
    if (!base) return false;
    if (base.startsWith('syki-lite://') || base.startsWith('syki-ghost://') || base.startsWith('syki-decision://')) {
      return false;
    }
    try {
      const host = new URL(base).hostname.toLowerCase();
      return !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost') || host.endsWith('.local'));
    } catch (_) {
      return true;
    }
  }

  function getActivePiiMaskConfig() {
    if (!window.PiiMasker) return { settings: null, enabledCategories: null };
    const settings = window.PiiMasker.loadMaskSettings(typeof window.localStorage !== 'undefined' ? window.localStorage : null);
    const enabledCategories = window.PiiMasker.resolveEnabledCategories(settings);
    return { settings, enabledCategories };
  }

  async function extractLayer2PiiSpansAsync(raw, enabledCategories) {
    if (!raw || !window.PiiMasker || !window.PiiMasker.needsLayer2Model(enabledCategories)) {
      return { spans: [], error: null, ran: false };
    }
    try {
      if (typeof window.sykiPiiExtractor === 'function') {
        const res = await window.sykiPiiExtractor(raw, enabledCategories);
        return { spans: Array.isArray(res) ? res : [], error: null, ran: true };
      }
      if (window.backend && typeof window.backend.extractPiiSpans === 'function') {
        const res = await window.backend.extractPiiSpans(raw);
        if (typeof res === 'string') {
          const parsed = JSON.parse(res);
          return { spans: Array.isArray(parsed) ? parsed : [], error: null, ran: true };
        }
        return { spans: Array.isArray(res) ? res : [], error: null, ran: true };
      }
      return { spans: [], error: null, ran: false };
    } catch (e) {
      const errMsg = e && e.message ? e.message : String(e || 'Layer 2 PII extraction failed');
      console.warn('Layer 2 PII extraction failed (Fail-Closed):', errMsg);
      return { spans: [], error: errMsg, ran: true };
    }
  }

  function applyPiiMaskWithSpans(raw, llmCfg, externalSpans) {
    if (!raw || !window.PiiMasker || !isCloudEndpoint(llmCfg)) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    const { settings, enabledCategories } = getActivePiiMaskConfig();
    if (settings && settings.enabled === false) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    const customEntries = typeof window.localStorage !== 'undefined'
      ? window.PiiMasker.loadDictionary(window.localStorage)
      : [];
    const spans = Array.isArray(externalSpans) ? externalSpans : [];
    const res = window.PiiMasker.maskText(raw, {
      customEntries,
      enabledCategories,
      externalSpans: spans
    });
    if (!res || !res.hitCount) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    const mappings = Array.isArray(res.mappings) ? res.mappings : [];
    const formatPiiCount = (n) => t(n === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: n });
    const previewLines = mappings.slice(0, 8).map((m) => `- ${m.token} ← ${m.original} (${formatPiiCount(m.count)})`);
    if (mappings.length > 8) previewLines.push(t('piiConfirmMoreItems', { count: mappings.length - 8 }));
    if (res.hitCount > mappings.reduce((acc, m) => acc + (m.count || 0), 0)) {
      previewLines.push(t('piiConfirmIrreversibleFallback'));
    }
    const msg = t('piiConfirmFallbackPrompt', { count: res.hitCount, preview: previewLines.join('\n') });
    if (typeof window.confirm === 'function' && !window.confirm(msg)) {
      return { prompt: raw, mappings: null, cancelled: true };
    }
    const preservationNote = '\n\n[Important: Keep all [[...]] anonymized placeholder tokens (e.g. [[ORG_A]], [[PER_A]]) verbatim in your response without translating, altering, or omitting them.]';
    return { prompt: res.maskedText + preservationNote, mappings, cancelled: false };
  }

  function computePayloadFnv1a64(text) {
    const str = String(text == null ? '' : text);
    if (window.EditLedger && typeof window.EditLedger.fnv1a64 === 'function') {
      return window.EditLedger.fnv1a64(str);
    }
    let h = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < str.length; i++) {
      h ^= BigInt(str.charCodeAt(i));
      h = (h * prime) & mask;
    }
    return h.toString(16).padStart(16, '0');
  }

  function preparePromptWithPiiMask(promptPayload, llmCfg, externalSpans) {
    const raw = String(promptPayload == null ? '' : promptPayload);
    if (!raw || !window.PiiMasker || !isCloudEndpoint(llmCfg)) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    let syncSpans = Array.isArray(externalSpans) ? externalSpans : [];
    const { settings, enabledCategories } = getActivePiiMaskConfig();
    if (settings && settings.enabled === false) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    if (syncSpans.length === 0 && typeof window.sykiPiiExtractor === 'function') {
      if (window.PiiMasker.needsLayer2Model(enabledCategories)) {
        try {
          const maybe = window.sykiPiiExtractor(raw, enabledCategories);
          if (Array.isArray(maybe)) syncSpans = maybe;
        } catch (e) {
          const errMsg = e && e.message ? e.message : String(e || 'Layer 2 PII extraction failed');
          console.warn('Layer 2 PII extraction failed (Fail-Closed):', errMsg);
          return { prompt: raw, mappings: null, cancelled: true, error: errMsg };
        }
      }
    }
    return applyPiiMaskWithSpans(raw, llmCfg, syncSpans);
  }

  function formatPiiDestinationLabel(llmCfg) {
    const cfg = llmCfg || (config && config.text) || {};
    const model = String(cfg.model || 'unknown').trim();
    const base = String(cfg.baseUrl || '').trim();
    let host = base;
    try {
      if (base) host = new URL(base).host;
    } catch (_) {}
    const prefix = typeof t === 'function' ? t('piiConfirmDestLabel') : '送信先モデル:';
    return host ? `${prefix} ${model} (${host})` : `${prefix} ${model}`;
  }

  async function showPiiConfirmModalAsync(res, llmCfg) {
    await Promise.all([
      ensureModalHydrated('pii-confirm-modal', 'partials/pii-confirm-modal.html'),
      ensureFeature('ai')
    ]);
    const modal = document.getElementById('pii-confirm-modal');
    const destEl = document.getElementById('pii-confirm-destination');
    const summaryEl = document.getElementById('pii-confirm-summary');
    const listEl = document.getElementById('pii-confirm-list');
    const previewEl = document.getElementById('pii-confirm-preview');
    const btnSend = document.getElementById('btn-pii-confirm-send');
    const btnCancel = document.getElementById('btn-pii-confirm-cancel');
    const btnClose = document.getElementById('btn-pii-confirm-close');
    const rememberEl = document.getElementById('pii-confirm-remember');
    if (!modal || !summaryEl || !listEl || !previewEl || !btnSend || !btnCancel) {
      return Promise.resolve(null);
    }
    if (rememberEl) {
      rememberEl.checked = false;
    }
    if (destEl) {
      destEl.textContent = formatPiiDestinationLabel(llmCfg);
    }
    const mappings = Array.isArray(res && res.mappings) ? res.mappings : [];
    const checkboxes = [];
    listEl.innerHTML = '';

    const computeSelection = () => {
      const activeMappings = [];
      const uncheckedMappings = [];
      let maskedHits = 0;
      for (let i = 0; i < mappings.length; i++) {
        const m = mappings[i];
        const cb = checkboxes[i];
        if (!cb || cb.checked) {
          activeMappings.push(m);
          maskedHits += (m.count || 1);
        } else {
          uncheckedMappings.push(m);
        }
      }
      const nextText = (uncheckedMappings.length > 0 && window.PiiMasker)
        ? window.PiiMasker.unmaskText(res.maskedText, uncheckedMappings)
        : String(res.maskedText || '');
      return { activeMappings, maskedHits, nextText };
    };

    let lastPreviewHash = '';
    const refreshPreview = () => {
      const sel = computeSelection();
      lastPreviewHash = computePayloadFnv1a64(sel.nextText);
      summaryEl.textContent = t('piiConfirmSummary', { masked: sel.maskedHits, total: res.hitCount });
      previewEl.textContent = sel.nextText.length > 1000 ? sel.nextText.slice(0, 1000) + '\n...' : sel.nextText;
    };

    mappings.forEach((m, idx) => {
      const row = document.createElement('label');
      row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 4px; border-bottom: 1px solid var(--border-color); cursor: pointer; margin: 0;';
      const leftWrap = document.createElement('span');
      leftWrap.style.cssText = 'display: flex; align-items: center; gap: 6px; font-weight: 600; flex-shrink: 0;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.piiIndex = String(idx);
      cb.style.cssText = 'width: auto; margin: 0;';
      cb.addEventListener('change', refreshPreview);
      checkboxes.push(cb);
      const tokSpan = document.createElement('span');
      const countLabel = t(m.count === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: m.count });
      tokSpan.textContent = `${m.token} (${countLabel})`;
      leftWrap.appendChild(cb);
      leftWrap.appendChild(tokSpan);

      const right = document.createElement('span');
      right.style.cssText = 'opacity: 0.85; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
      right.textContent = `← ${m.original}`;
      row.appendChild(leftWrap);
      row.appendChild(right);
      listEl.appendChild(row);
    });

    const irreversibleCount = res.hitCount - mappings.reduce((acc, m) => acc + (m.count || 0), 0);
    if (irreversibleCount > 0) {
      const row = document.createElement('div');
      row.style.cssText = 'padding: 3px 4px; opacity: 0.85;';
      row.textContent = t('piiConfirmIrreversible', { count: irreversibleCount });
      listEl.appendChild(row);
    }

    refreshPreview();
    modal.classList.remove('hidden');
    btnSend.focus();

    return new Promise((resolve) => {
      const cleanup = (accepted) => {
        modal.classList.add('hidden');
        btnSend.removeEventListener('click', onSend);
        btnCancel.removeEventListener('click', onCancel);
        if (btnClose) btnClose.removeEventListener('click', onCancel);
        document.removeEventListener('keydown', onKey);
        if (!accepted) {
          resolve({ accepted: false });
          return;
        }
        if (rememberEl && rememberEl.checked && window.PiiMasker && typeof window.localStorage !== 'undefined') {
          const current = window.PiiMasker.loadMaskSettings(window.localStorage);
          window.PiiMasker.saveMaskSettings(window.localStorage, {
            enabled: current.enabled,
            confirmMode: 'auto',
            groups: current.groups
          });
          syncPiiMaskSettingsUi();
        }
        const sel = computeSelection();
        const sendHash = computePayloadFnv1a64(sel.nextText);
        resolve({
          accepted: true,
          maskedText: sel.nextText,
          mappings: sel.activeMappings,
          previewHash: lastPreviewHash,
          sendHash
        });
      };
      const onSend = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cleanup(false);
        }
      };
      btnSend.addEventListener('click', onSend);
      btnCancel.addEventListener('click', onCancel);
      if (btnClose) btnClose.addEventListener('click', onCancel);
      document.addEventListener('keydown', onKey);
    });
  }

  async function preparePromptWithPiiMaskAsync(promptPayload, llmCfg) {
    const raw = String(promptPayload == null ? '' : promptPayload);
    if (!raw || !window.PiiMasker || !isCloudEndpoint(llmCfg)) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    const { settings, enabledCategories } = getActivePiiMaskConfig();
    if (settings && settings.enabled === false) {
      return { prompt: raw, mappings: null, cancelled: false };
    }
    const skipLayer2 = Boolean(llmCfg && llmCfg._piiMode === 'layer1_only');
    const l2 = skipLayer2
      ? { spans: [], error: null, ran: false }
      : await extractLayer2PiiSpansAsync(raw, enabledCategories);
    if (l2 && l2.error) {
      // Fail-Closed: block cloud transmission if Layer 2 inspection errored
      if (typeof showMessage === 'function') {
        const blockedMsg = typeof t === 'function'
          ? t('piiCheckFailedBlocked', { error: String(l2.error) })
          : `端末内のプライバシー検査に失敗したためクラウド送信を中止しました: ${l2.error}`;
        showMessage(blockedMsg, 5000);
      }
      return { prompt: raw, mappings: null, cancelled: true, error: l2.error };
    }
    const externalSpans = l2 && Array.isArray(l2.spans) ? l2.spans : [];
    const customEntries = typeof window.localStorage !== 'undefined'
      ? window.PiiMasker.loadDictionary(window.localStorage)
      : [];
    const res = window.PiiMasker.maskText(raw, {
      customEntries,
      enabledCategories,
      externalSpans
    });
    if (!res || !res.hitCount) {
      if (l2 && l2.ran && typeof showMessage === 'function') {
        showMessage(t('piiCheckZeroHits'), 2200);
      }
      return { prompt: raw, mappings: null, cancelled: false };
    }
    const previewHash = computePayloadFnv1a64(res.maskedText);
    if (settings && settings.confirmMode === 'auto') {
      const verifiedAutoHash = computePayloadFnv1a64(res.maskedText);
      if (!previewHash || verifiedAutoHash !== previewHash) {
        if (typeof showMessage === 'function') {
          showMessage('送信前プレビューと送信内容のハッシュが一致しないため送信を中止しました', 5000);
        }
        return { prompt: raw, mappings: null, cancelled: true, error: 'PII payload hash mismatch' };
      }
      if (typeof showMessage === 'function') {
        const toastMsg = typeof t === 'function'
          ? t('piiAutoMaskedToast', { count: String(res.hitCount) })
          : `送信前に機密情報を ${res.hitCount} 件自動でマスクしました`;
        showMessage(toastMsg, 3000);
      }
      return {
        prompt: res.maskedText,
        mappings: Array.isArray(res.mappings) ? res.mappings : [],
        cancelled: false
      };
    }
    const modalResult = await showPiiConfirmModalAsync(res, llmCfg);
    if (modalResult === null) {
      const mappings = Array.isArray(res.mappings) ? res.mappings : [];
      const formatPiiCount = (n) => t(n === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: n });
      const previewLines = mappings.slice(0, 8).map((m) => `- ${m.token} ← ${m.original} (${formatPiiCount(m.count)})`);
      const destLine = formatPiiDestinationLabel(llmCfg);
      const msg = t('piiConfirmModalFallbackPrompt', { dest: destLine, count: res.hitCount, preview: previewLines.join('\n') });
      if (typeof window.confirm === 'function' && !window.confirm(msg)) {
        return { prompt: raw, mappings: null, cancelled: true };
      }
      if (computePayloadFnv1a64(res.maskedText) !== previewHash) {
        return { prompt: raw, mappings: null, cancelled: true, error: 'PII payload hash mismatch' };
      }
      return { prompt: res.maskedText, mappings, cancelled: false };
    }
    if (!modalResult.accepted) {
      return { prompt: raw, mappings: null, cancelled: true };
    }
    const verifiedSendHash = computePayloadFnv1a64(modalResult.maskedText);
    if (!modalResult.previewHash || modalResult.previewHash !== modalResult.sendHash || modalResult.previewHash !== verifiedSendHash) {
      if (typeof showMessage === 'function') {
        showMessage(t('piiHashMismatch'), 5000);
      }
      return { prompt: raw, mappings: null, cancelled: true, error: 'PII payload hash mismatch' };
    }
    return { prompt: modalResult.maskedText, mappings: modalResult.mappings, cancelled: false };
  }

  let localAiCapsCache = null;
  let localAiCapsFetchedAt = 0;
  const LOCAL_AI_CAPS_TTL_MS = 30000;

  function invalidateLocalAiCapabilitiesCache() {
    localAiCapsCache = null;
    localAiCapsFetchedAt = 0;
  }

  async function getLocalAiCapabilitiesAsync(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && localAiCapsCache && (now - localAiCapsFetchedAt) < LOCAL_AI_CAPS_TTL_MS) {
      return localAiCapsCache;
    }
    const probe = async (fn, check) => {
      if (typeof fn !== 'function') return false;
      try {
        const st = await fn();
        return Boolean(st && check(st));
      } catch (_) {
        return false;
      }
    };
    const b = window.backend || {};
    const [decisionInstalled, liteInstalled, filterInstalled] = await Promise.all([
      probe(b.getDecisionStatus, (st) => st.installed || st.ready || st.available),
      probe(b.getLiteStatus, (st) => st.installed || st.ready || st.available || (st.runtimeInstalled && (st.v5Installed || st.v4Installed || st.v3Installed))),
      probe(b.getPiiModelStatus, (st) => st.installed || st.ready || st.available)
    ]);
    localAiCapsCache = { decisionInstalled, liteInstalled, filterInstalled };
    localAiCapsFetchedAt = now;
    return localAiCapsCache;
  }

  async function resolveRoutedTextModelAsync({ inputText, instruction, opKind, promptPayload, baseCfgOverride }) {
    const rawPrompt = String(promptPayload || '');
    const baseTextCfg = (config && config.text) || {};
    if (!window.ModelRouter) {
      return {
        tier: 'standard',
        piiMode: isCloudEndpoint(baseTextCfg) ? 'layer2_filter' : 'skip_local',
        cfg: Object.assign({}, baseTextCfg, baseCfgOverride || {}),
        prompt: rawPrompt
      };
    }
    const capabilities = await getLocalAiCapabilitiesAsync(false);
    const isCloud = isCloudEndpoint(baseCfgOverride ? Object.assign({}, baseTextCfg, baseCfgOverride) : baseTextCfg);
    const plan = typeof window.ModelRouter.resolveRoutePlanAsync === 'function'
      ? await window.ModelRouter.resolveRoutePlanAsync({
          inputText: String(inputText || ''),
          instruction: String(instruction || ''),
          opKind: String(opKind || 'ask'),
          config,
          capabilities,
          isCloud,
          decisionFn: async (req) => {
            const summary = [
              req && req.opKind ? `op=${req.opKind}` : '',
              req && req.instruction ? `instruction=${String(req.instruction).slice(0, 300)}` : '',
              req && req.inputText ? `input(${req.inputLen || 0} chars)=${String(req.inputText).slice(0, 300)}` : ''
            ].filter(Boolean).join('\n');
            return await queryDecisionModel({
              input: summary,
              choices: req.choices,
              fallback: req.fallback || 'standard',
              prompt: 'Choose the best execution target and PII protection level for the request.',
              timeoutMs: 6000
            });
          }
        })
      : Object.assign({ useLocalLite: false, piiMode: isCloud ? 'layer2_filter' : 'skip_local' },
          await window.ModelRouter.selectTextTierAsync({
            inputText: String(inputText || ''),
            instruction: String(instruction || ''),
            opKind: String(opKind || 'ask'),
            config
          }));

    let resolvedCfg = plan.useLocalLite && typeof window.ModelRouter.resolveLocalLiteConfig === 'function'
      ? window.ModelRouter.resolveLocalLiteConfig(config)
      : window.ModelRouter.resolveTextModelConfig(config, plan.tier);
    if (baseCfgOverride && typeof baseCfgOverride === 'object' && !plan.useLocalLite) {
      resolvedCfg = Object.assign({}, resolvedCfg, baseCfgOverride);
    }
    const isJa = /[一-龠ぁ-んァ-ヶ]/.test(rawPrompt) || (config && config.general && config.general.language === 'ja');
    const soft = window.ModelRouter.applySoftOutputLimit(resolvedCfg, rawPrompt, isJa);
    const finalCfg = Object.assign({}, soft.cfg);
    Object.defineProperty(finalCfg, '_piiMode', {
      value: plan.piiMode || (isCloudEndpoint(finalCfg) ? 'layer2_filter' : 'skip_local'),
      enumerable: false,
      configurable: true
    });
    return {
      tier: plan.tier,
      target: plan.target || plan.tier,
      useLocalLite: Boolean(plan.useLocalLite),
      piiMode: finalCfg._piiMode,
      by: plan.by,
      cfg: finalCfg,
      prompt: soft.prompt
    };
  }

  function dispatchProtectedQueryLLM(reqId, promptPayload, llmCfg) {
    const cfg = llmCfg || (config && config.text) || {};
    preparePromptWithPiiMaskAsync(promptPayload, cfg).then((piiRes) => {
      if (piiRes && piiRes.cancelled) {
        window.__onLLMResult(reqId, '', '送信がキャンセルされました（PII保護）');
        return;
      }
      const reqInfo = pendingLLMRequests.get(reqId);
      if (!reqInfo) return;
      if (piiRes && piiRes.mappings) {
        reqInfo.piiMappings = piiRes.mappings;
      }
      const finalPrompt = piiRes ? piiRes.prompt : promptPayload;
      Promise.resolve(window.backend.queryLLMAsync(reqId, finalPrompt, JSON.stringify(cfg))).catch((err) => {
        window.__onLLMResult(reqId, '', String((err && err.message) || err || 'queryLLMAsync failed'));
      });
    }).catch((err) => {
      window.__onLLMResult(reqId, '', `PII検査エラーにより送信を中止しました: ${err && err.message ? err.message : err}`);
    });
  }

  function buildFallbackSykiApi() {
    const syncTabFromEditor = (ed) => {
      const curTab = getActiveTab();
      if (curTab && ed) {
        curTab.content = ed.value;
        curTab.isDirty = true;
        renderTabs();
        updateLineNumbers();
        updateStatusBar();
      }
    };
    return {
      editor: {
        getText: () => {
          const ed = getActiveEditor();
          return ed ? ed.value : '';
        },
        setText: (text) => {
          const ed = getActiveEditor();
          if (!ed) return false;
          ed.setSelectionRange(0, ed.value.length);
          insertTextWithUndo(String(text == null ? '' : text), ed);
          syncTabFromEditor(ed);
          return true;
        },
        insert: (text) => {
          const ed = getActiveEditor();
          if (!ed) return false;
          insertTextWithUndo(String(text == null ? '' : text), ed);
          syncTabFromEditor(ed);
          return true;
        },
        replaceSelection: (text) => {
          const ed = getActiveEditor();
          if (!ed) return false;
          insertTextWithUndo(String(text == null ? '' : text), ed);
          syncTabFromEditor(ed);
          return true;
        },
        replaceRange: (from, to, text) => {
          const ed = getActiveEditor();
          if (!ed) return false;
          const start = Math.max(0, Math.min(ed.value.length, Number(from) || 0));
          const end = Math.max(start, Math.min(ed.value.length, Number(to) || 0));
          ed.setSelectionRange(start, end);
          insertTextWithUndo(String(text == null ? '' : text), ed);
          syncTabFromEditor(ed);
          return true;
        }
      },
      ui: {
        notify: (message, opts) => {
          showMessage(String(message == null ? '' : message), (opts && opts.durationMs) || 3000);
          return true;
        },
        toast: (message) => {
          showMessage(String(message == null ? '' : message), 3000);
          return true;
        }
      },
      exec: {
        generateImage: () => {
          generateImageFromMermaid();
          return true;
        }
      }
    };
  }

  async function executeSykiActionPlan(planOrRaw, opts) {
    if (!window.ActionPlan || typeof window.ActionPlan.executePlan !== 'function') {
      return { ok: false, results: [], error: 'ActionPlan module not loaded' };
    }
    const api = (pluginPlatformState && pluginPlatformState.platform && pluginPlatformState.platform.syki)
      ? pluginPlatformState.platform.syki
      : buildFallbackSykiApi();
    return window.ActionPlan.executePlan(planOrRaw, api, opts || {});
  }

  if (typeof window !== 'undefined') {
    window.sykiActionPlan = {
      parse: (raw) => window.ActionPlan ? window.ActionPlan.parsePlan(raw) : null,
      validate: (plan) => window.ActionPlan ? window.ActionPlan.validatePlan(plan) : null,
      execute: executeSykiActionPlan,
    };
  }

  async function startLlmTask(opts) {
    const o = opts || {};
    if (!o.tabId || !getTab(o.tabId) || !o.anchorText || typeof o.prompt !== 'string') return null;

    let effectivePrompt = o.prompt;
    let piiMappings = Array.isArray(o.piiMappings) ? o.piiMappings : null;
    if (o.piiMappings === undefined) {
      const masked = await preparePromptWithPiiMaskAsync(effectivePrompt, o.llmCfg || (config && config.text));
      if (masked.cancelled) {
        applyAnchorReplacement(o.tabId, o.anchorText, o.cancelReplacement || '', o.baseline);
        return null;
      }
      effectivePrompt = masked.prompt;
      piiMappings = masked.mappings;
    }

    const reqId = genReqId('llm_');
    registerPendingLLMRequest(reqId, {
      tabId: o.tabId,
      anchorId: o.anchorText,
      prompt: effectivePrompt,
      piiMappings: piiMappings,
      originalText: typeof o.originalText === 'string' ? o.originalText : '',
      baseline: o.baseline,
      persistRestore: typeof o.persistRestore === 'string' ? o.persistRestore : undefined,
      isTask: true,
      isActionPlan: !!o.isActionPlan,
      injectedNerves: Array.isArray(o.injectedNerves) ? o.injectedNerves : [],
      nerveVersion: o.nerveVersion !== undefined ? o.nerveVersion : null,
      slot: o.slot ? String(o.slot) : '',
      wrapResult: o.wrapResult,
      wrapError: o.wrapError,
      cancelReplacement: typeof o.cancelReplacement === 'string' ? o.cancelReplacement : '',
      restoreOnError: !!o.restoreOnError,
      onFailure: o.onFailure,
      onFinish: o.onFinish
    });
    updateLLMIndicator();

    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: reqId,
        type: 'llm',
        agent: 'LLM',
        instruction: String(o.label || o.prompt).replace(/\s+/g, ' ').trim().substring(0, 80),
        onCancel: () => cancelLlmTask(reqId)
      });
    }

    if (window.BuiltinAI && window.BuiltinAI.isPromptAPIAvailable()) {
      window.BuiltinAI.generateText(effectivePrompt).then((text) => {
        if (text !== null) {
          window.__onLLMResult(reqId, text, '');
        } else {
          dispatchLlmToBackend(reqId, effectivePrompt, o.llmCfg);
        }
      });
    } else {
      dispatchLlmToBackend(reqId, effectivePrompt, o.llmCfg);
    }
    return reqId;
  }

  function buildLlmRequestConfig(prompt, baseCfg) {
    const cfg = Object.assign({}, baseCfg || {});
    const p = String(prompt || '');
    if (p.includes('公開API') && p.includes('{"steps":')) {
      cfg.twoStageJson = true;
    }
    return cfg;
  }

  // Shared by startLlmTask's real path and its browser-preview mock path (no window.backend at all).
  function dispatchLlmToBackend(reqId, prompt, llmCfg) {
    if (window.backend && window.backend.queryLLMAsync) {
      window.backend.queryLLMAsync(reqId, prompt, JSON.stringify(buildLlmRequestConfig(prompt, llmCfg || config.text)));
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `(LLM生成完了)\n> "${prompt}"\nについての回答です。`, '');
      }, 2500);
    }
  }

  // The request itself cannot be aborted on the Go side, so cancelling forgets it: the anchor goes away and the
  // late answer finds nothing waiting for it (see the pendingLLMRequests guard in __onLLMResult).
  function cancelLlmTask(reqId) {
    const info = pendingLLMRequests.get(reqId);
    if (!info || !info.isTask) return false;
    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();

    const text = getTabText(info.tabId);
    if (text !== null && text.indexOf(info.anchorId) !== -1) {
      applyAnchorReplacement(info.tabId, info.anchorId, info.cancelReplacement || '', info.baseline);
    }
    finishLlmTask(reqId, info, 'canceled');
    showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  // What the image's waiting text names as the reader of the picture: Gemini (the default), otherwise the model that is set (a local
  // qwen2.5vl was shown as "Gemini", which says the picture left the machine when it did not).
  function visionTargetLabel() {
    const cfg = config.vision || {};
    const base = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim();
    if (base === '' || base.indexOf('googleapis.com') !== -1) return 'Gemini';
    return model || base.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '') || 'Gemini';
  }

  // Vision / Image LLM Query (Gemini Flash Lite)
  // A picture with nothing to read (scenery, a person) used to be answered with a description of it, and that description went into the note
  // instead of the picture. The prompt now says what to answer when there is nothing to transcribe, and that answer puts the picture
  // itself in, as Ctrl+Shift+V would. The words are added to whatever prompt is set (the setting itself is not changed).
  const NO_TEXT_ANSWER = 'NO_TEXT';
  const DEFAULT_VISION_PROMPT = 'Transcribe the content of this image (text, diagrams, tables, code, etc.) into structured, faithful Markdown format.';
  const NO_TEXT_RULE = 'If the image has no text, diagram, table or code worth transcribing (for example a photo of scenery or people), answer with exactly ' +
    NO_TEXT_ANSWER + ' and nothing else.';

  function visionPromptWithNoText(prompt) {
    return (String(prompt || '').trim() || DEFAULT_VISION_PROMPT) + '\n\n' + NO_TEXT_RULE;
  }

  // The whole answer is that word (a model may quote it, bold it, put it in a code block or add a full stop); an answer that only
  // mentions it is a transcription.
  function isNoTextAnswer(text) {
    const s = String(text || '').replace(/[`*"'\u300c\u300d\s]/g, '').replace(/[.\u3002!]+$/, '');
    return /^no[_-]?text$/i.test(s);
  }

  // The answer was NO_TEXT: the waiting text becomes the picture, kept as a file next to the note like a pasted picture is (the same
  // folder, the same link). A failure puts the note back as it was and says so.
  async function putImageInsteadOfText(reqId, info) {
    const img = info.noTextImage;
    const done = (status, error) => finishLlmTask(reqId, info, status, error);
    try {
      if (!(window.backend && window.backend.saveAsset)) throw new Error(t('fanchorImportUnavailable'));
      const noteDir = await getNoteDir(getTab(info.tabId));
      const res = await window.backend.saveAsset(noteDir, assetExtForMime(img.mimeType), img.base64);
      const target = (res && (res.relPath || res.fileUrl)) || '';
      if (!target) throw new Error('no path');
      const safe = window.FileAnchor && window.FileAnchor.encodeLinkTarget ? window.FileAnchor.encodeLinkTarget(target) : target;
      applyAnchorReplacement(info.tabId, info.anchorId, `![image](${safe})`, info.baseline);
      done('completed');
      showMessage(t('pasteImageNoText'), 4000);
    } catch (err) {
      applyAnchorReplacement(info.tabId, info.anchorId, '', info.baseline); // the waiting text goes, the note is as it was
      done('failed', String((err && err.message) || err));
      showMessage(t('pasteImageSaveFailed', { error: String((err && err.message) || err) }), 5000, { important: true });
    }
  }

  async function triggerClipboardImageOCR(imageFileOrBlob, targetEditor) {
    const editor = targetEditor || getActiveEditor();
    let imgData = null;

    if (imageFileOrBlob) {
      imgData = await convertBlobToBase64(imageFileOrBlob);
    } else {
      imgData = await getClipboardImage();
    }

    if (!imgData) {
      showMessage(t('noImageClipboard'), 3000);
      return;
    }

    const curTab = getActiveTab();
    if (!curTab) return;

    const reqId = genReqId('vision_');
    const anchorId = `[${uniqueAnchorLabel(curTab.id, t('ocrTranscribingAnchor', { target: visionTargetLabel() }))}]`;

    const insertPos = editor.selectionEnd;
    editor.setSelectionRange(insertPos, insertPos);
    const insertion = `\n\n${anchorId}\n\n`;
    insertTextWithUndo(insertion, editor);

    curTab.content = editor.value;
    curTab.isDirty = true;
    renderTabs();
    updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      // the picture, until the answer comes: a picture with nothing to read is put in as a picture (putImageInsteadOfText)
      noTextImage: { base64: imgData.base64, mimeType: imgData.mimeType },
      listed: true // in the task panel (finishLlmTask settles it), where it can be cancelled
    });

    updateLLMIndicator();

    // The status bar counts the image being read ("AI working (1)"), so the task panel lists it too, with a way to stop waiting.
    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: reqId,
        type: 'llm',
        agent: 'LLM',
        instruction: anchorId.slice(1, -1),
        onCancel: () => cancelImageRead(reqId)
      });
    }

    if (window.backend && window.backend.queryVisionAsync) {
      window.backend.queryVisionAsync(reqId, visionPromptWithNoText(config.vision.prompt), imgData.base64, imgData.mimeType, JSON.stringify(config.vision));
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `### 画像解析マークダウン (Gemini Flash Lite)\n\n- 解析テキスト完了`, '');
      }, 3000);
    }
  }

  // Stops waiting for an image being read (cancel in the task panel). Like cancelLlmTask: the request cannot be aborted on the Go side,
  // so it is forgotten; the waiting text goes with the line breaks it came with, and the late answer finds nothing waiting for it.
  function cancelImageRead(reqId) {
    const info = pendingLLMRequests.get(reqId);
    if (!info || !info.listed) return false;
    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    const text = getTabText(info.tabId);
    const whole = info.persistedText || '';
    const landOn = whole && text !== null && text.indexOf(whole) !== -1 ? whole : info.anchorId;
    if (text !== null && text.indexOf(landOn) !== -1) applyAnchorReplacement(info.tabId, landOn, '', info.baseline);
    finishLlmTask(reqId, info, 'canceled');
    showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  // A request that waits in the note ("[Generating the Mermaid diagram...]") is listed in the task panel, with a way to stop waiting: the
  // request itself cannot be aborted on the Go side, so stopping forgets it, takes the waiting text out, and the late answer is thrown away
  // (see cancelImageRead and the pendingLLMRequests guard of __onLLMResult).
  function listCancellableRequest(reqId, anchorId) {
    if (!(window.TaskManager && window.TaskManager.addTask)) return;
    window.TaskManager.addTask({
      id: reqId,
      type: 'llm',
      agent: 'LLM',
      instruction: String(anchorId).replace(/^\[|\]$/g, ''),
      onCancel: () => cancelImageRead(reqId)
    });
  }

  let cachedNerveState = null;

  async function ensureNerveState() {
    if (cachedNerveState) return cachedNerveState;
    if (!window.NerveRouter) return { nerves: [], meta: { version: 1, nerves: {} }, version: 1 };
    try {
      if (window.backend && typeof window.backend.getNerveState === 'function') {
        const res = await window.backend.getNerveState();
        const meta = window.NerveRouter.parseMeta(res && res.metaJson);
        const nerves = window.NerveRouter.parseNerveTsv((res && res.tsv) || '', meta);
        cachedNerveState = { nerves, meta, version: meta.version || 1 };
        return cachedNerveState;
      }
    } catch (e) {
      console.warn('getNerveState failed:', e);
    }
    return { nerves: [], meta: { version: 1, nerves: {} }, version: 1 };
  }

  function recordNerveFired(injectedNerves) {
    if (!cachedNerveState || !window.NerveRouter || !Array.isArray(injectedNerves) || injectedNerves.length === 0) return;
    const firedIds = new Set(injectedNerves.map((n) => (typeof n === 'string' ? n : n && n.id)).filter(Boolean));
    if (firedIds.size === 0) return;
    const nowIso = new Date().toISOString();
    const meta = cachedNerveState.meta || { version: cachedNerveState.version || 1, nerves: {} };
    if (!meta.nerves || typeof meta.nerves !== 'object') meta.nerves = {};
    for (let i = 0; i < cachedNerveState.nerves.length; i++) {
      const n = cachedNerveState.nerves[i];
      if (firedIds.has(n.id)) {
        n.last_fired_at = nowIso;
        if (!meta.nerves[n.id]) meta.nerves[n.id] = {};
        meta.nerves[n.id].last_fired_at = nowIso;
      }
    }
    cachedNerveState.meta = meta;
    if (window.backend && typeof window.backend.saveNerveState === 'function') {
      try {
        const tsv = window.NerveRouter.serializeNerveTsv(cachedNerveState.nerves);
        Promise.resolve(window.backend.saveNerveState(tsv, JSON.stringify(meta))).catch((e) => {
          console.warn('saveNerveState failed:', e);
        });
      } catch (e) {
        console.warn('saveNerveState failed:', e);
      }
    }
  }

  function resolveSlotForCfg(cfg) {
    const tcfg = cfg || (config && config.text) || {};
    const provider = String(tcfg.provider || '').toLowerCase();
    const model = String(tcfg.model || '').toLowerCase();
    if (provider === 'syki-lite' || model.includes('syki-lite')) {
      if (model.includes('v4') || model.includes('v5')) return '4';
      return '3';
    }
    return 'C';
  }

  function resolveActiveSlot() {
    return resolveSlotForCfg(config && config.text);
  }

  async function applyNerveRoutingToPrompt(opts) {
    const o = opts || {};
    const basePrompt = String(o.promptPayload || '');
    if (!window.NerveRouter) {
      return { promptPayload: basePrompt, injectedNerves: [], nerveVersion: null, slot: '' };
    }
    const state = await ensureNerveState();
    const scrapDir = (config && config.scraps && config.scraps.scrapDir) || '';
    const tabKind = window.EditLedger ? window.EditLedger.classifyTabKind(o.tabPath || '', scrapDir) : 'note';
    const sel = window.NerveRouter.routeAndSelect({
      nerves: state.nerves,
      op: o.op || 'ask',
      tabKind,
      text: `${o.instruction || ''}\n${o.targetText || ''}`,
      explicitSlot: o.explicitSlot || undefined,
      defaultSlot: o.defaultSlot || resolveActiveSlot(),
    });
    const hasRag = Array.isArray(o.ragChunks) && o.ragChunks.length > 0;
    const promptPayload = (sel.injectionText || hasRag)
      ? window.NerveRouter.injectBeforeUserQuery({
          ragChunks: o.ragChunks,
          injectionText: sel.injectionText,
          userQuery: basePrompt,
        })
      : basePrompt;
    return {
      promptPayload,
      injectedNerves: sel.injectedNerves,
      nerveVersion: state.version,
      slot: sel.slot,
    };
  }

  // Register a pending LLM request together with its watchdog timer.
  // Per-request watchdog timer so stalled LLM calls always settle cleanly.
  function registerPendingLLMRequest(reqId, info) {
    pendingLLMRequests.set(reqId, info);
    clearPendingLLMTimer(reqId);
    llmRequestTimers.set(reqId, setTimeout(() => {
      llmRequestTimers.delete(reqId);
      if (!pendingLLMRequests.has(reqId)) return;
      // Resolve through the normal result path so the anchor is restored /
      // replaced and the indicator clears exactly as on a backend error.
      window.__onLLMResult(reqId, '', t('llmTimeout'));
    }, LLM_REQUEST_TIMEOUT_MS));
  }

  function clearPendingLLMTimer(reqId) {
    if (llmRequestTimers.has(reqId)) {
      clearTimeout(llmRequestTimers.get(reqId));
      llmRequestTimers.delete(reqId);
    }
  }

  const AI_ACTIVITY_LOG_KEY = 'syki_ai_activity_log_v1';
  const AI_ACTIVITY_LOG_MAX = 30;

  function getLLMSecurityMeta(reqId, info) {
    const isVision = typeof reqId === 'string' && (reqId.startsWith('vision_') || reqId.startsWith('ocr_'));
    const activeCfg = isVision ? (config && config.vision) : ((config && (config.text || config.llm)) || {});
    const modelName = (info && info.model) || (activeCfg && activeCfg.model) || '';
    const baseUrl = String((info && info.baseUrl) || (activeCfg && activeCfg.baseUrl) || '').toLowerCase();
    const isLocal = baseUrl.startsWith('syki-lite://') || baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');
    let secLabel = '';
    if (isLocal) {
      secLabel = t('llmSecLocal') || 'Local';
    } else {
      const pii = (config && config.piiMask) || {};
      const loadedPii = window.PiiMasker && typeof window.localStorage !== 'undefined'
        ? window.PiiMasker.loadMaskSettings(window.localStorage)
        : null;
      const masterOn = loadedPii ? loadedPii.enabled !== false : pii.enabled !== false;
      const g = (loadedPii && loadedPii.groups) || pii;
      const piiOn = masterOn && (g.key !== false || g.entities !== false || g.contact !== false || g.id !== false || g.fin !== false || g.tech !== false);
      secLabel = piiOn ? (t('llmSecPiiOn') || 'PII Masked') : (t('llmSecPiiOff') || 'PII Off');
    }
    return { modelName, secLabel };
  }

  function loadAiActivityLogs() {
    try {
      const raw = localStorage.getItem(AI_ACTIVITY_LOG_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function recordAiActivity(reqId, reqInfo, resultText, errorText) {
    try {
      const list = loadAiActivityLogs();
      const { modelName, secLabel } = getLLMSecurityMeta(reqId, reqInfo);
      const kind = String(reqId || '').split('_')[0] || 'llm';
      const detail = errorText
        ? String(errorText).trim().slice(0, 300)
        : String(resultText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      list.unshift({
        ts: Date.now(),
        kind,
        model: modelName || '-',
        security: secLabel || '-',
        ok: !errorText,
        detail
      });
      localStorage.setItem(AI_ACTIVITY_LOG_KEY, JSON.stringify(list.slice(0, AI_ACTIVITY_LOG_MAX)));
    } catch (_) { /* ignore storage quota */ }
  }

  function openAiActivityLogModal() {
    const existing = document.getElementById('ai-activity-log-modal');
    if (existing) {
      if (typeof existing._closeModal === 'function') existing._closeModal();
      else existing.remove();
    }
    const logs = loadAiActivityLogs();
    const overlay = document.createElement('div');
    overlay.id = 'ai-activity-log-modal';
    overlay.className = 'modal-backdrop';
    overlay.style.zIndex = '10020';
    const box = document.createElement('div');
    box.className = 'modal-card';
    box.style.maxWidth = '680px';
    box.style.width = '92vw';
    box.style.maxHeight = '78vh';
    box.style.display = 'flex';
    box.style.flexDirection = 'column';
    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h2');
    heading.style.margin = '0';
    heading.textContent = t('aiHistoryModalTitle') || 'AI Activity & Error Log';
    const btnRow = document.createElement('div');
    btnRow.style.display = 'flex';
    btnRow.style.gap = '8px';
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn-secondary';
    clearBtn.textContent = t('aiHistoryClear') || 'Clear';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn-secondary';
    closeBtn.textContent = t('aiHistoryClose') || 'Close';
    btnRow.appendChild(clearBtn);
    btnRow.appendChild(closeBtn);
    header.appendChild(heading);
    header.appendChild(btnRow);

    const body = document.createElement('div');
    body.className = 'modal-body';
    body.style.overflowY = 'auto';
    body.style.flex = '1';
    body.style.gap = '8px';

    const renderList = (items) => {
      body.innerHTML = '';
      if (!items.length) {
        const empty = document.createElement('div');
        empty.style.opacity = '0.75';
        empty.style.fontSize = '12px';
        empty.style.padding = '16px 4px';
        empty.textContent = t('aiHistoryEmpty') || 'No AI activity recorded yet.';
        body.appendChild(empty);
        return;
      }
      items.forEach((item) => {
        const row = document.createElement('div');
        row.style.border = '1px solid var(--border-color)';
        row.style.borderRadius = '6px';
        row.style.padding = '8px 10px';
        row.style.fontSize = '12px';
        const top = document.createElement('div');
        top.style.display = 'flex';
        top.style.justifyContent = 'space-between';
        top.style.gap = '8px';
        top.style.marginBottom = '4px';
        top.style.fontWeight = '600';
        const timeStr = new Date(item.ts || Date.now()).toLocaleTimeString();
        const statusStr = item.ok ? (t('aiHistoryStatusOk') || 'OK') : (t('aiHistoryStatusErr') || 'Error');
        const left = document.createElement('span');
        left.textContent = `${timeStr} · ${item.kind} · ${item.model} · ${item.security}`;
        const right = document.createElement('span');
        right.textContent = statusStr;
        right.style.color = item.ok ? 'var(--accent-color, #4f8cff)' : '#ef4444';
        top.appendChild(left);
        top.appendChild(right);
        const detail = document.createElement('div');
        detail.style.opacity = '0.88';
        detail.style.whiteSpace = 'pre-wrap';
        detail.style.wordBreak = 'break-word';
        detail.textContent = item.detail || '-';
        row.appendChild(top);
        row.appendChild(detail);
        body.appendChild(row);
      });
    };
    renderList(logs);

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    const closeModal = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    overlay._closeModal = closeModal;
    clearBtn.addEventListener('click', () => {
      try { localStorage.removeItem(AI_ACTIVITY_LOG_KEY); } catch (_) {}
      renderList([]);
    });
    closeBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    document.addEventListener('keydown', onKey);
    box.appendChild(header);
    box.appendChild(body);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
  }

  function updateLLMIndicator() {
    if (pendingLLMRequests.size === 0) {
      statLlmIndicator.classList.add('hidden');
    } else {
      statLlmIndicator.classList.remove('hidden');
      const entries = Array.from(pendingLLMRequests.entries());
      const [lastReqId, lastInfo] = entries[entries.length - 1] || [];
      const { modelName, secLabel } = getLLMSecurityMeta(lastReqId, lastInfo);
      const baseText = t('llmProcessingWithCount', { count: pendingLLMRequests.size });
      const meta = [modelName, secLabel].filter(Boolean).join(' · ');
      statLlmText.textContent = meta ? `${baseText} [${meta}]` : baseText;
    }
  }

  async function getClipboardImage() {
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith('image/')) {
              const blob = await item.getType(type);
              return await convertBlobToBase64(blob);
            }
          }
        }
      }
    } catch (err) {
      console.warn('Clipboard image access error:', err);
    }
    return null;
  }

  function convertBlobToBase64(blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        resolve({
          base64: reader.result,
          mimeType: blob.type || 'image/png'
        });
      };
      reader.readAsDataURL(blob);
    });
  }

  // markdownOnly: for free-form answers, where an untagged or ```text fence may be a real code
  // block the user asked for. Only a wrapper explicitly tagged markdown/md is removed.
  function stripMarkdownCodeFences(text, markdownOnly) {
    if (!text || typeof text !== 'string') return text;
    let s = text.trim();
    if (!s.startsWith('```')) return s;

    const lines = s.split('\n');
    if (lines.length < 2) return s;

    const firstLine = lines[0].trim();
    const lastLine = lines[lines.length - 1].trim();

    if (firstLine.startsWith('```') && lastLine === '```') {
      const lang = firstLine.replace(/^```/, '').trim().toLowerCase();
      const isMarkdownTag = lang === 'markdown' || lang === 'md';
      if (isMarkdownTag || (!markdownOnly && (lang === '' || lang === 'text'))) {
        const inner = lines.slice(1, lines.length - 1);
        if (markdownOnly && !fencesAreNested(inner)) return s;
        return inner.join('\n').trim();
      }
    }
    return s;
  }

  // False when the first line's fence is closed early and another block follows
  // ("```markdown ... ``` prose ```python ... ```"): that is two blocks, not a wrapper.
  function fencesAreNested(innerLines) {
    let open = false;
    for (const line of innerLines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('```')) continue;
      if (open && trimmed !== '```') return false;
      open = !open;
    }
    return !open;
  }

  function cleanAICorrectionResult(rawText) {
    if (!rawText) return '';
    let s = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (s.includes('<think>')) {
      s = s.substring(0, s.indexOf('<think>'));
    }
    s = s.trim();

    const introPatterns = [
      /^Here is the corrected text:\s*/i,
      /^Corrected text:\s*/i,
      /^Corrected version:\s*/i,
      /^Here's the corrected text:\s*/i,
      /^修正後のテキスト[：:]\s*/,
      /^修正結果[：:]\s*/,
      /^修正後[：:]\s*/
    ];
    for (const pat of introPatterns) {
      s = s.replace(pat, '').trim();
    }

    s = stripMarkdownCodeFences(s);

    s = s.trim();
    if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
        (s.startsWith('「') && s.endsWith('」') && s.length >= 2)) {
      s = s.slice(1, -1).trim();
    }
    return s;
  }

  // Global callback invoked by Go when background LLM finishes
  // An error line can carry the API key: the address of a cloud request holds it. Every error text passes through here before it
  // is shown, written into a note or kept in the task list. The keys in the settings are removed wherever they appear.
  function redactLlmSecrets(text) {
    if (!text || !window.LlmError || typeof window.LlmError.redact !== 'function') return text;
    const secrets = [];
    Object.keys(config).forEach((group) => {
      const entry = config[group];
      if (entry && typeof entry === 'object' && typeof entry.apiKey === 'string' && entry.apiKey) secrets.push(entry.apiKey);
    });
    return window.LlmError.redact(text, secrets);
  }

  // An error in words for a note or a toast: the kind of failure in the UI language ("Can't reach ..."), not the raw line the
  // client produced (Japanese text with an address in it). A failure that fits no kind keeps its own (redacted) one-line text.
  function plainLlmError(errorText, cfg) {
    if (errorText === t('llmTimeout') || errorText === t('llmEmptyAnswer')) return errorText; // our own words are plain already
    const failure = describeLlmFailure(errorText, cfg);
    if (failure.kind !== 'other') return failure.summary;
    return window.LlmError ? window.LlmError.oneLine(errorText, 300) : String(errorText || '').replace(/\s+/g, ' ').trim().substring(0, 300);
  }

  // The settings of the model a request went to: an image read by the vision model reports on config.vision,
  // and image generation (Mermaid diagram, etc.) reports on config.image.
  function llmConfigOf(reqId) {
    if (String(reqId).startsWith('vision_')) return config.vision;
    if (String(reqId).startsWith('img_')) return config.image;
    return config.text;
  }

  window.__onLLMResult = function (reqId, resultText, errorText) {
    const reqInfo = pendingLLMRequests.get(reqId);
    if (!reqInfo) return;
    errorText = redactLlmSecrets(errorText);

    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    recordAiActivity(reqId, reqInfo, resultText, errorText);

    const targetTab = getTab(reqInfo.tabId);
    if (!targetTab) {
      finishLlmTask(reqId, reqInfo, 'canceled');
      return;
    }

    let cleanedResult = resultText || '';
    cleanedResult = cleanedResult.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (cleanedResult.includes('<think>')) {
      cleanedResult = cleanedResult.substring(0, cleanedResult.indexOf('<think>'));
    }
    cleanedResult = cleanedResult.trim();
    if (!errorText && reqInfo.piiMappings && reqInfo.piiMappings.length > 0 && window.PiiMasker) {
      if (typeof window.PiiMasker.unmaskTextWithReport === 'function') {
        const report = window.PiiMasker.unmaskTextWithReport(cleanedResult, reqInfo.piiMappings);
        cleanedResult = report.restoredText;
        if (report.missingTokens && report.missingTokens.length > 0 && typeof showMessage === 'function') {
          showMessage(`注意: 一部の仮名化プレースホルダが応答から省略されました (${report.missingTokens.join(', ')})`, 5000);
        }
      } else {
        cleanedResult = window.PiiMasker.unmaskText(cleanedResult, reqInfo.piiMappings);
      }
    }
    if (!errorText && reqInfo.isActionPlan && window.ActionPlan) {
      try {
        const parsedPlan = window.ActionPlan.parsePlan(cleanedResult);
        executeSykiActionPlan(parsedPlan).then((execRes) => {
          if (execRes && !execRes.ok && execRes.error) {
            showMessage(`ActionPlan error: ${execRes.error}`, 4000);
          }
        }).catch(() => {});
      } catch (planErr) {
        // Non-plan text output falls through cleanly into the note
      }
    }

    // A picture with nothing to read: it goes into the note as a picture, not as a description of it.
    if (reqInfo.noTextImage && !errorText && isNoTextAnswer(cleanedResult)) {
      putImageInsteadOfText(reqId, reqInfo);
      return;
    }

    let isRollback = false;
    if (reqInfo.isCorrection) {
      cleanedResult = cleanAICorrectionResult(cleanedResult);
      if (errorText || !cleanedResult || cleanedResult.trim() === '') {
        // Zero Data Loss: safely rollback to the original text
        cleanedResult = reqInfo.originalText || '';
        isRollback = true;
      }
    } else if (reqInfo.isRewrite) {
      // Same Zero Data Loss guarantee as isCorrection above: this also replaces a
      // selection in place (Ctrl+K), so a failed/empty rewrite must restore the
      // original text rather than leave the anchor or blank it out.
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
      if (errorText || !cleanedResult || cleanedResult.trim() === '') {
        cleanedResult = reqInfo.originalText || '';
        isRollback = true;
      } else if (reqInfo.originalText && reqInfo.originalText.trim() !== '') {
        // Successful rewrite: archive original text to a unique MD file in history folder
        try {
          const pad = (n) => String(n).padStart(2, '0');
          const now = new Date();
          const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
          const archive = window.FileAnchor && window.FileAnchor.archivePaths({
            tabPath: reqInfo.tabPath,
            tabTitle: reqInfo.tabTitle,
            scrapDir: reqInfo.scrapDir,
            dirName: config.general && config.general.rewriteHistoryDir,
            stamp: stamp
          });
          if (!archive) {
            // No folder to keep it in (a note with no file and no scrap folder): say so rather than write it to wherever the app runs.
            showMessage(t('historyArchiveFailed', { error: 'no folder' }), 5000, { important: true });
          } else if (window.backend && typeof window.backend.saveFile === 'function') {
            const histHeader = `# History: ${reqInfo.tabTitle || archive.fileName}\n- Archived: ${now.toLocaleString()}\n- Source: ${reqInfo.tabPath || '(Unsaved Note)'}\n\n---\n\n`;
            // The call answers later (it is a bound Go function), and a failure must not leave a link to nothing unsaid.
            Promise.resolve(window.backend.saveFile(archive.fullPath, histHeader + reqInfo.originalText, reqInfo.tabEncoding || 'UTF-8'))
              .then((res) => { if (res && res.Success === false) throw new Error('not saved'); })
              .catch((err) => showMessage(t('historyArchiveFailed', { error: String((err && err.message) || err) }), 6000, { important: true }));
            const shouldInsertLink = config.general ? (config.general.rewriteHistoryLink !== false) : true;
            const isMultiLineBlock = (reqInfo.originalText && reqInfo.originalText.includes('\n')) ||
              (cleanedResult && cleanedResult.includes('\n'));
            if (shouldInsertLink) {
              if (isMultiLineBlock) {
                // a block: the link stands on a line of its own under it
                const linkTitle = t('historyArchiveLink', { file: archive.fileName }) || `📜 History: ${archive.fileName}`;
                cleanedResult += `\n\n[${linkTitle}](${archive.linkTarget})`;
              } else {
                // one line: the link follows it on the same line (a line of its own would add two lines to a one-line rewrite)
                const shortTitle = t('historyArchiveLinkShort') || '📜 History';
                cleanedResult += ` [${shortTitle}](${archive.linkTarget})`;
              }
            }
          }
        } catch (histErr) {
          console.warn('Failed to archive rewrite original text:', histErr);
        }
      }
    } else if (reqId.startsWith('vision_') || reqId.startsWith('ocr_')) {
      cleanedResult = stripMarkdownCodeFences(cleanedResult);
    } else if (reqId.startsWith('mermaid_') && !errorText) {
      // the usual slips of the AI (fence tagged ```timeline, a label with parentheses, ...) are put right by rule (mermaid_repair.js)
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
    } else {
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
    }

    // An answer with nothing in it (blank, or only a <think> block) is a failure, not "inserted": it used to leave the blank lines
    // the waiting text had around it and say the answer was inserted. A rewrite / correction already restores its text above.
    // A task goes down the failure path (the ask bar shows it with Retry); a plain request just has its waiting text taken out.
    // A page asked for from a model comes back in a fence (```html). When it is all the note is going to hold, the fence is taken off: the note
    // is the page itself (it is shown as a page, and saved as .html it is one).
    if (reqInfo.isTask && !errorText && !reqInfo.isCorrection && !reqInfo.isRewrite) {
      const page = unwrapFencedHtmlDocument(cleanedResult);
      const live = page !== null ? getTabText(reqInfo.tabId) : null;
      if (live !== null && live.split(reqInfo.anchorId).join('').trim() === '') cleanedResult = page.trim();
    }

    const emptyAnswer = !errorText && !cleanedResult && !reqInfo.isCorrection && !reqInfo.isRewrite;
    if (emptyAnswer && reqInfo.isTask) errorText = t('llmEmptyAnswer');

    let replacement = reqInfo.isTask
      ? llmTaskReplacement(reqInfo, cleanedResult, errorText)
      : ((errorText && !reqInfo.isCorrection && !reqInfo.isRewrite) ? `[${t('llmError')}${plainLlmError(errorText, llmConfigOf(reqId))}]` : cleanedResult);

    // What the answer lands on is the waiting text (the whole insertion, with its line breaks, when nothing is to be written).
    let landOn = reqInfo.anchorId;
    const liveText = getTabText(reqInfo.tabId);
    if (emptyAnswer && !reqInfo.isTask) {
      replacement = '';
      const whole = reqInfo.persistedText || `\n\n${reqInfo.anchorId}\n\n`;
      if (liveText !== null && liveText.indexOf(whole) !== -1) landOn = whole;
    }
    // A pure restore (a failed or empty answer puts the person's own text back, or nothing) has nothing to do once the waiting text
    // is gone from the note (Ctrl+Z took it out, and with it the request's reason to write): appending would duplicate the line.
    const restoreOnly = isRollback || (reqInfo.isTask && !!errorText && !!reqInfo.restoreOnError) || (emptyAnswer && !reqInfo.isTask);
    const nothingToRestore = restoreOnly && liveText !== null && liveText.indexOf(landOn) === -1;
    if (!nothingToRestore) applyAnchorReplacement(reqInfo.tabId, landOn, replacement, reqInfo.baseline);
    if (!nothingToRestore && window.EditLedger && config.general && config.general.editLedger === true) {
      const cfg = llmConfigOf(reqId);
      const edEl = reqInfo.tabId === activeTabId ? editorEl : (isSplitMode && reqInfo.tabId === secondaryTabId ? editorSecondary : null);
      const liveAfter = edEl ? edEl.value : '';
      const piiMappingsSnapshot = Array.isArray(reqInfo.piiMappings) ? reqInfo.piiMappings.slice().sort((a, b) => ((b && b.original ? b.original.length : 0) - (a && a.original ? a.original.length : 0))) : [];
      const ledgerSanitize = (s) => {
        let out = String(s || '');
        if (!out) return out;
        for (let i = 0; i < piiMappingsSnapshot.length; i++) {
          const m = piiMappingsSnapshot[i];
          if (m && m.original && (m.token || m.placeholder)) out = out.split(m.original).join(m.token || m.placeholder);
        }
        if (window.PiiMasker && typeof window.PiiMasker.maskText === 'function') {
          try {
            const customDict = typeof window.localStorage !== 'undefined' && typeof window.PiiMasker.loadDictionary === 'function'
              ? window.PiiMasker.loadDictionary(window.localStorage)
              : [];
            out = window.PiiMasker.maskText(out, { customEntries: customDict }).maskedText;
          } catch (_) {}
        }
        return out;
      };
      window.EditLedger.trackLanding({
        enabled: true,
        reqId: reqId,
        reqInfo: reqInfo,
        aiOutput: replacement,
        isRollback: isRollback,
        landingIdx: liveAfter && replacement ? liveAfter.indexOf(replacement) : -1,
        modelId: (cfg && cfg.model) || '',
        scrapDir: (config.scraps && config.scraps.scrapDir) || '',
        editor: edEl,
        sanitize: ledgerSanitize,
        sink: (line) => window.backend && window.backend.appendEditLedger && window.backend.appendEditLedger(line),
      });
    }
    // The note the answer went into is not one the person is looking at (they moved to another note while it was out): it is said by name,
    // and the note is autosaved (nothing else would start that: the text was not typed). It stays where it was, the screen does not move.
    const notViewedTitle = (reqInfo.tabId !== activeTabId && !(isSplitMode && reqInfo.tabId === secondaryTabId)) ? (targetTab.title || '') : '';
    if (notViewedTitle && !nothingToRestore && !errorText && typeof armAutoSave === 'function') armAutoSave(targetTab);
    // The task list gets the same plain words as the note and the toast, not the raw line (Japanese text, a Go error, an address).
    finishLlmTask(reqId, reqInfo, errorText ? 'failed' : 'completed', errorText ? plainLlmError(errorText, llmConfigOf(reqId)) : undefined);

    // The ask / rewrite bars show a failure themselves (plain words, Retry, AI settings) instead of a toast.
    if (errorText && typeof reqInfo.onFailure === 'function') {
      let handled = false;
      try {
        handled = reqInfo.onFailure(errorText) === true;
      } catch (e) {
        console.warn('LLM onFailure failed:', e);
      }
      if (handled) return;
    }

    const elsewhere = () => t('llmInsertedInOther', { title: notViewedTitle });
    if (reqInfo.isCorrection) {
      if (isRollback) {
        showMessage(t('aiCorrectionRestored'), 4000);
      } else {
        showMessage(notViewedTitle ? elsewhere() : t('aiCorrectionSuccess'), 3000);
      }
    } else if (reqInfo.isRewrite) {
      if (isRollback) {
        showMessage(t('aiCorrectionRestored'), 4000);
      } else {
        showMessage(notViewedTitle ? elsewhere() : t('rewriteSuccess'), 3000);
      }
    } else if (errorText) {
      showMessage(`${t('llmError')}${plainLlmError(errorText, llmConfigOf(reqId))}`, 5000, { important: true });
    } else if (emptyAnswer) {
      showMessage(`${t('llmError')}${t('llmEmptyAnswer')}`, 5000, { important: true });
    } else {
      showMessage(notViewedTitle ? elsewhere() : t('llmResponseInserted'), 3000);
    }
  };

  // One native file dialog at a time. The dialogs are shown on the window's own thread: while one is being built or is
  // open, that thread serves nothing else, so a further click on Save / Open waits in the host and opens one more dialog
  // the moment the first is closed ("pressed Save a few times, got a few dialogs"). This script runs in another process and
  // is not held up, so it drops the extra requests itself. A dropped request reads as "cancelled" to every caller
  // (undefined), the same as closing the dialog.
  let nativeDialogBusy = false;
  async function withNativeDialog(open) {
    if (nativeDialogBusy) {
      showMessage(t('dialogAlreadyOpen'), 2500);
      return undefined;
    }
    nativeDialogBusy = true;
    try {
      if (typeof document !== 'undefined' && document.activeElement && typeof document.activeElement.blur === 'function') {
        try { document.activeElement.blur(); } catch (_) {}
      }
      return await open();
    } finally {
      nativeDialogBusy = false;
    }
  }

  // File Operations (Save as-is / Export Plain Text / Open)
  //
  // One write per note at a time: a save that starts while another is still writing this note waits for it, so an older text can
  // never land after a newer one (an autosave that fires during a slow write, Ctrl+S during an autosave). Costs nothing when saves
  // do not overlap: the first one runs at once.
  const saveInFlight = new WeakMap();
  // opts.auto (the autosave timer): if it had to wait and the write it waited for left nothing unsaved (or the tab was closed with
  // "Don't save" meanwhile), there is nothing left to write.
  async function saveTab(tab, forceSaveAs, opts) {
    if (!tab) return false;
    let waited = false;
    while (saveInFlight.has(tab)) {
      waited = true;
      await saveInFlight.get(tab);
    }
    if (waited && opts && opts.auto && (!tab.isDirty || getTab(tab.id) !== tab)) return true;
    const run = saveTabNow(tab, forceSaveAs, opts);
    const release = () => { if (saveInFlight.get(tab) === settled) saveInFlight.delete(tab); };
    const settled = run.then(release, release);
    saveInFlight.set(tab, settled);
    return run;
  }

  // Marks a tab saved up to `sent`, the text that was handed to the backend. Whatever was typed while the write was in flight is
  // not on disk: the tab stays unsaved, so the next autosave and the close prompt still cover it.
  function markSavedUpTo(tab, sent) {
    const now = getTabText(tab.id);
    tab.saveFailed = false; // this write worked (see the catch of saveTabNow)
    tab.isDirty = now !== null && now !== sent;
    if (tab.isDirty) armAutoSave(tab);
    else tab.autoSaveSince = 0; // nothing unsaved is waiting any more (see scheduleAutoSave)
  }

  // The tab's text written to its file with the file's own line ending. A file the tab already knows is written through
  // saveFileChecked, which first makes sure it still holds what the tab last read or wrote (`force` skips that check: the person chose
  // to overwrite). Without that, a Git pull, a sync client or another editor changed the file and the next save wrote the older
  // text over it. Backends without saveFileChecked (a test mock) and tabs that never learned the file save plainly.
  function writeTabToItsFile(tab, force) {
    const body = window.DiskSync ? window.DiskSync.applyEol(persistedContent(tab), tab.eol) : persistedContent(tab);
    if (!force && tab.diskSig && (window.backend.saveFileCheckedAsync || window.backend.saveFileChecked)) {
      return window.backend.saveFileCheckedAsync
        ? window.backend.saveFileCheckedAsync(tab.path, body, tab.encoding, tab.diskSig)
        : window.backend.saveFileChecked(tab.path, body, tab.encoding, tab.diskSig);
    }
    return window.backend.saveFile(tab.path, body, tab.encoding);
  }

  // What the file holds after a write of the tab's text: the Go side fingerprints what it wrote; a backend that does not say gets
  // the page's own fingerprint of the same text.
  function rememberWritten(tab, res) {
    if (!window.DiskSync) return;
    tab.diskSig = (res && res.sig) || window.DiskSync.sum(persistedContent(tab));
    tab.diskConflict = false;
  }

  // The file changed on disk under a tab that has unsaved text. Autosave stops for this note (it would ask, in the middle of typing)
  // and the person is told once; Ctrl+S asks what to do (see saveTabNow).
  function flagDiskConflict(tab) {
    if (tab.diskConflict) return;
    tab.diskConflict = true;
    renderTabs();
    showMessage(t('diskChangedUnsaved', { title: tab.title || '' }), 7000, { important: true });
  }

  // What to do with a file that changed on disk when the person saves: 'saveas', 'reload', 'overwrite' or 'cancel'. The same modal as
  // the close prompt, so it is never stacked on another question; no letter shortcuts, Esc cancels, and Enter presses the focused
  // button (Save as first: it destroys nothing).
  async function confirmDiskConflict(title) {
    return openConfirmModal({
      busyResult: 'cancel',
      missingDomResult: 'cancel',
      cancelResult: 'cancel',
      setup(els) {
        els.message.textContent = t('diskConflictMessage', { title: title || t('untitled') });
        els.message.style.whiteSpace = 'pre-line';
        const labelled = [
          [els.save, 'diskConflictSaveAs'],
          [els.dontSave, 'diskConflictReload'],
          [els.ok, 'diskConflictOverwrite'],
          [els.cancel, 'btnCancel'],
        ];
        labelled.forEach(([el, key]) => {
          if (!el) return;
          el.textContent = t(key);
          el.classList.remove('hidden');
          el.style.display = '';
        });
        // four long choices: one under the other; the one that destroys the other change is not the highlighted button
        els.modal.classList.add('confirm-stacked');
        if (els.ok) els.ok.classList.replace('btn-primary', 'btn-secondary');
      },
      buttons(els, cleanup) {
        if (els.save) els.save.onclick = () => cleanup('saveas');
        if (els.dontSave) els.dontSave.onclick = () => cleanup('reload');
        if (els.ok) els.ok.onclick = () => cleanup('overwrite');
      },
      onKeyDown(e, els, cleanup) {
        if (e.ctrlKey || e.altKey || e.metaKey || e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const focused = document.activeElement;
        if (focused === els.dontSave) cleanup('reload');
        else if (focused === els.ok) cleanup('overwrite');
        else if (focused === els.cancel || focused === els.close) cleanup('cancel');
        else cleanup('saveas');
      },
      onCleanup(els) {
        els.modal.classList.remove('confirm-stacked');
        if (els.ok) els.ok.classList.replace('btn-secondary', 'btn-primary');
      },
      getInitialFocus(els) {
        return els.save;
      },
    });
  }

  // "Load the file": the tab shows the file as it is on disk. The person's own text is not thrown away: it goes into a new unsaved
  // tab next to this one. Resolves to true when the tab was switched.
  async function reloadTabFromDisk(tab, mine) {
    let res = null;
    try {
      res = window.backend && window.backend.readFileByPath ? await window.backend.readFileByPath(tab.path) : null;
    } catch (e) {
      showMessage(`${t('diskConflictLoadFailed')}${goErr(e.message || e)}`, 4000, { important: true });
      return false;
    }
    if (!res || typeof res.content !== 'string') {
      showMessage(`${t('diskConflictLoadFailed')}${tab.path}`, 4000, { important: true });
      return false;
    }
    let mineTab = null;
    if (lfText(res.content) !== lfText(mine)) {
      const base = String(tab.title || t('untitled')).replace(/\.(md|markdown|txt)$/i, '');
      mineTab = createTab(t('diskConflictMineTitle', { title: base }), mine, '', tab.encoding, true);
      mineTab.isDirty = true;
    }
    tab.isDirty = false;
    tab.content = mine; // so that the tab being on screen counts as showing nothing unsaved while it takes the file's text
    if (tab.encoding && res.encoding) tab.encoding = res.encoding;
    adoptDiskText(tab, res.content, res.content);
    renderTabs();
    saveSessionDebounced();
    showMessage(mineTab ? t('diskConflictKept', { title: tab.title || '', mine: mineTab.title }) : t('diskConflictLoaded', { title: tab.title || '' }), 6000);
    return true;
  }

  // The name a new note is saved under: "YYYY-MM-DD_<summary>.md" (the note's own date heading, else today) for a note that still has its
  // automatic title, else the title it has.
  function suggestedNoteName(tab) {
    let suggestedName = tab.title;
    const isDefaultUntitled = !suggestedName ||
      tab.isAutoTitle ||
      suggestedName.startsWith(t('untitled')) ||
      suggestedName.startsWith('untitled') ||
      suggestedName.startsWith('無題') ||
      /^\d{4}[-/]\d{2}/.test(suggestedName);
    if (isDefaultUntitled) {
      const clean = typeof persistedContent === 'function' ? persistedContent(tab) : tab.content;
      const derived = window.NoteTitle ? (clean !== tab.content ? window.NoteTitle.defaultSaveName(clean, new Date()) : window.NoteTitle.defaultSaveName(tab.content, new Date())) : '';
      suggestedName = derived || (tab.title || `${t('untitled')}.md`);
    }
    return suggestedName;
  }

  // The folder set for new notes joined to a file name (a full path tells the Save dialog where to start); a bare name when no folder is set.
  function joinDefaultNoteDir(name) {
    const dir = String((config.general && config.general.defaultNoteDir) || '').trim();
    if (!dir || /^~/.test(dir)) return name; // "~" is resolved by the app, which starts the dialog in its default folder
    const sep = dir.indexOf('\\') !== -1 ? '\\' : '/';
    return dir.replace(/[\\/]+$/, '') + sep + name;
  }

  // Whether autosave may make a file for this note: it has none yet, it has text (an empty note makes no file), and the app can create one.
  function canAutoCreate(tab) {
    if (!tab || tab.path || tab.noAutoCreate) return false;
    if (!(window.backend && window.backend.createNoteInFolder)) return false;
    if (window.VoiceInput && typeof window.VoiceInput.isRecording === 'function' && window.VoiceInput.isRecording()) return false;
    const text = getTabText(tab.id);
    const raw = String(text == null ? tab.content : text).trim();
    if (raw === '' || /⦅[^⦆]*⦆/.test(raw)) return false;
    if (typeof holdsWaitingAnchor === 'function' && holdsWaitingAnchor(tab.id, raw)) return false;
    if (window.NoteTitle && typeof window.NoteTitle.analyze === 'function' && !window.NoteTitle.analyze(raw).title) return false;
    return true;
  }

  async function saveTabNow(tab, forceSaveAs, opts) {
    if (tab.id === activeTabId && editorEl) {
      tab.content = editorEl.value;
    } else if (isSplitMode && tab.id === secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
      tab.content = editorSecondary.value;
    }
    // The file changed under this note's unsaved text: an automatic save would have to ask in the middle of typing, so it waits for
    // Ctrl+S (see flagDiskConflict).
    if (opts && opts.auto && tab.diskConflict && tab.path && !forceSaveAs) return false;
    // The close prompt of this note is open: an automatic save would write the very text "Don't save" is about to throw away (see
    // askToSaveBeforeClosing, which starts the autosave again if the note stays).
    if (opts && opts.auto && tab.closePrompt) return false;
    const sent = tab.content; // exactly what this save writes

    if (!window.backend) {
      tab.isDirty = false;
      renderTabs();
      showMessage('Saved (Web Mock)', 2000);
      return true;
    }

    try {
      // Autosave of a note that has no file yet: the file is made in the folder for new notes, without asking (see CreateNoteInFolder).
      if (opts && opts.auto && !tab.path && !forceSaveAs) {
        if (!canAutoCreate(tab)) return false;
        const body = window.DiskSync ? window.DiskSync.applyEol(persistedContent(tab), tab.eol) : persistedContent(tab);
        const made = await window.backend.createNoteInFolder(body, tab.encoding, suggestedNoteName(tab), (config.general && config.general.defaultNoteDir) || '');
        if (made && made.path) {
          releasePathFromOtherTabs(tab, made.path);
          tab.path = made.path;
          tab.title = made.title;
          tab.isAutoTitle = false;
          rememberWritten(tab, made);
          markSavedUpTo(tab, sent);
          renderTabs();
          showMessage(t('newNoteAutoSaved', { path: made.path }), 4000);
          return true;
        }
        return false;
      }
      if (!tab.path || forceSaveAs) {
        const suggestedName = suggestedNoteName(tab);
        const asBody = window.DiskSync ? window.DiskSync.applyEol(persistedContent(tab), tab.eol) : persistedContent(tab);
        // A note that has a file: Save As starts next to that file, with its name (a full path says where the dialog starts). A new
        // note gets a bare name, and the app starts the dialog in its default folder (saveDialogTarget in app_files.go) instead of in
        // the folder of whatever was opened or saved last.
        const startAt = tab.path || joinDefaultNoteDir(suggestedName);
        const res = await withNativeDialog(() => window.backend.saveFileAs(asBody, tab.encoding, startAt));
        if (res && res.path) {
          // Another tab may show this very file (Save As over an open note): it is out of date now and must not own the path too.
          const displaced = releasePathFromOtherTabs(tab, res.path);
          tab.path = res.path;
          tab.title = res.title;
          tab.isAutoTitle = false;
          rememberWritten(tab, res);
          markSavedUpTo(tab, sent);
          renderTabs();
          showMessage(displaced === 'detached' ? t('saveAsOtherTabKept', { title: tab.title }) : `${t('saveSuccess')}${tab.title}`, 2500);
          return true;
        }
        return false; // User cancelled Save As dialog
      } else {
        let res = await writeTabToItsFile(tab, false);
        if (res && res.conflict) {
          // The file holds something other than what this note last knew of it; nothing was written.
          if (opts && opts.auto) {
            flagDiskConflict(tab);
            return false;
          }
          const choice = await confirmDiskConflict(tab.title);
          if (choice === 'saveas') return saveTabNow(tab, true, opts);
          if (choice === 'reload') {
            await reloadTabFromDisk(tab, sent);
            return false;
          }
          if (choice !== 'overwrite') return false;
          res = await writeTabToItsFile(tab, true);
        }
        rememberWritten(tab, res);
        markSavedUpTo(tab, sent);
        renderTabs();
        // An automatic save is routine: its "Saved" note must not bring the dimmed status bar back every time typing pauses.
        showMessage(`${t('saveSuccess')}${tab.title}`, 2000, { quiet: !!(opts && opts.auto) });
        return true;
      }
    } catch (e) {
      showMessage(`${t('saveError')}${goErr(e.message || e)}`, 4000, { important: true });
      // The toast is gone in four seconds: what stays says the text is NOT on disk (a mark on the tab, "failed" on the autosave
      // item). The next keystroke arms the autosave again (onEditorInput), Ctrl+S tries at once; a save that works clears it.
      tab.saveFailed = true;
      renderTabs();
      return false;
    }
  }

  async function saveActiveFile(forceSaveAs) {
    return saveTab(getActiveTab(), forceSaveAs);
  }

  // Schedules a debounced autosave for a SPECIFIC tab (captured at schedule time,
  // not "whatever is active" when the timer fires). Callers pass that tab's own timer
  // handle (see armAutoSave) so typing in one tab or pane never cancels a pending save
  // of another. Returns the new timer handle.
  function scheduleAutoSave(tab, currentTimer) {
    clearTimeout(currentTimer);
    // 1.5 s after the last keystroke, but never later than 10 s after the first one that is still unsaved: a debounce alone writes
    // nothing for as long as the pauses between keystrokes stay under 1.5 s, and a crash then loses all of it.
    const now = Date.now();
    if (!tab.autoSaveSince) tab.autoSaveSince = now;
    const delay = Math.max(0, Math.min(1500, 10000 - (now - tab.autoSaveSince)));
    return setTimeout(() => {
      tab.autoSaveSince = 0;
      // Re-validate: the tab may have been closed, saved, or emptied of its
      // path in the time between scheduling and firing. One whose close prompt is
      // open waits for the answer.
      if (getTab(tab.id) === tab && !tab.closePrompt && tab.isDirty && (tab.path || canAutoCreate(tab)) && !tab.diskConflict) {
        saveTab(tab, false, { auto: true });
      }
    }, delay);
  }

  // The tab's debounced autosave, on the tab's own timer (every note, shown in a pane or not, keeps one; a keystroke in another
  // note, switching tabs, or the other pane cannot cancel it). Nothing happens with autosave off or for a note without a file.
  function armAutoSave(tab) {
    if (!tab || !config.general.autoSave) return;
    if (!tab.path && !canAutoCreate(tab)) return; // a note with no file gets one only when it has text (see canAutoCreate)
    if (!rpcAutoSaveTimers) rpcAutoSaveTimers = new Map();
    rpcAutoSaveTimers.set(tab.id, scheduleAutoSave(tab, rpcAutoSaveTimers.get(tab.id)));
  }

  // Explicit Plain Text Export (.txt with stripped markdown formatting)
  async function exportPlainText() {
    const tab = getActiveTab();
    if (!tab) return;
    const editor = getActiveEditor();
    if (editor) tab.content = editor.value;

    if (!window.backend) {
      showMessage('Exported plain text (Web Mock)', 2000);
      return;
    }

    try {
      const defaultTxtName = (tab.title || t('untitled')).replace(/\.md$/i, '') + '.txt';
      const res = await withNativeDialog(() => window.backend.exportPlainTextAs(tab.content, tab.encoding, defaultTxtName));
      if (res && res.path) {
        showMessage(`${t('exportPlainTextSuccess')}${res.title}`, 3000);
      }
    } catch (e) {
      showMessage(`${t('exportPlainTextError')}${goErr(e.message || e)}`, 4000, { important: true });
    }
  }

  let htmlExportLoadingPromise = null;
  async function ensureHtmlExport() {
    if (window.HtmlExport) return window.HtmlExport;
    if (!htmlExportLoadingPromise) {
      htmlExportLoadingPromise = loadScript('js/html_export.js').then(() => window.HtmlExport).catch((err) => {
        htmlExportLoadingPromise = null;
        throw err;
      });
    }
    return htmlExportLoadingPromise;
  }

  async function renderMarkdownForExport(rawContent) {
    await ensureRendererLibraries();
    let rawText = rawContent == null ? '' : String(rawContent);
    if (window.HtmlComments && rawText.indexOf('<!--') !== -1) {
      rawText = window.HtmlComments.removeComments(rawText);
    }
    if (window.FileAnchor && typeof window.FileAnchor.stripHistoryLinks === 'function') {
      rawText = window.FileAnchor.stripHistoryLinks(rawText);
    }
    if (mdInstance) {
      return mdInstance.render(rawText);
    }
    return '<pre>' + escapeHtml(rawText) + '</pre>';
  }

  async function exportHtml() {
    const tab = getActiveTab();
    if (!tab) return;
    const editor = getActiveEditor();
    if (editor) tab.content = editor.value;

    try {
      const [htmlExport, bodyHtml] = await Promise.all([
        ensureHtmlExport(),
        renderMarkdownForExport(tab.content)
      ]);
      const baseTitle = (tab.title || t('untitled')).replace(/\.(md|markdown|txt)$/i, '');
      const defaultHtmlName = baseTitle + '.html';
      const lang = (config && config.general && config.general.language) || (document.documentElement && document.documentElement.lang) || 'en';
      const htmlDoc = htmlExport.buildHtmlDocument(bodyHtml, baseTitle, { styled: true, lang });

      if (!window.backend || typeof window.backend.exportHtmlAs !== 'function') {
        const blob = new Blob([htmlDoc], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = defaultHtmlName;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showMessage(`${t('exportHtmlSuccess')}${defaultHtmlName}`, 3000);
        return;
      }

      const res = await withNativeDialog(() => window.backend.exportHtmlAs(htmlDoc, defaultHtmlName));
      if (res && res.path) {
        showMessage(`${t('exportHtmlSuccess')}${res.title || defaultHtmlName}`, 3000);
      }
    } catch (e) {
      showMessage(`${t('exportHtmlError')}${goErr(e.message || e)}`, 4000, { important: true });
    }
  }

  async function copyAsRichText() {
    const tab = getActiveTab();
    if (!tab) return;
    const editor = getActiveEditor();
    if (editor) tab.content = editor.value;

    const hasSelection = editor && editor.selectionStart !== editor.selectionEnd;
    const sourceText = hasSelection ? editor.value.slice(editor.selectionStart, editor.selectionEnd) : tab.content;

    try {
      const [htmlExport, bodyHtml] = await Promise.all([
        ensureHtmlExport(),
        renderMarkdownForExport(sourceText)
      ]);
      const copied = await htmlExport.copyRichTextToClipboard(bodyHtml, sourceText);
      if (copied) {
        showMessage(t('copyRichTextSuccess'), 2500);
      } else {
        showMessage(t('copyRichTextError'), 3500, { important: true });
      }
    } catch (e) {
      showMessage(`${t('copyRichTextError')}: ${goErr(e.message || e)}`, 4000, { important: true });
    }
  }

  async function copyAsHtmlCode() {
    const tab = getActiveTab();
    if (!tab) return;
    const editor = getActiveEditor();
    if (editor) tab.content = editor.value;

    const hasSelection = editor && editor.selectionStart !== editor.selectionEnd;
    const sourceText = hasSelection ? editor.value.slice(editor.selectionStart, editor.selectionEnd) : tab.content;

    try {
      const bodyHtml = await renderMarkdownForExport(sourceText);
      const copied = await copyTextToClipboard(bodyHtml);
      if (copied) {
        showMessage(t('copyHtmlCodeSuccess'), 2500);
      } else {
        showMessage(t('copyHtmlCodeError'), 3500, { important: true });
      }
    } catch (e) {
      showMessage(`${t('copyHtmlCodeError')}: ${goErr(e.message || e)}`, 4000, { important: true });
    }
  }

  // Workspace Notes for Ambient Context & Search
  let workspaceRootPath = '';
  let workspaceNotes = [];

  async function openFolder() {
    if (!window.backend || !window.backend.openFolder) return;
    try {
      const folderPath = await withNativeDialog(() => window.backend.openFolder());
      if (folderPath) {
        await loadWorkspaceFolder(folderPath);
      }
    } catch (e) {
      showMessage(`${t('openError')}${goErr(e.message || e)}`, 4000, { important: true });
    }
  }

  async function loadWorkspaceFolder(folderPath, quiet) {
    if (!folderPath) return;
    workspaceRootPath = folderPath;
    try {
      localStorage.setItem('syki_workspace_folder', folderPath);
    } catch (e) {}

    if (window.backend && window.backend.scanFolderFiles) {
      try {
        const entries = await window.backend.scanFolderFiles(folderPath);
        if (entries && Array.isArray(entries)) {
          workspaceNotes = entries.map(n => ({
            ...n,
            _lowerTitle: (n.title || '').toLowerCase(),
            _lowerSnippet: (n.snippet || '').toLowerCase(),
            _lowerRel: (n.relPath || '').toLowerCase()
          }));
          if (!quiet) showMessage(t('folderLoaded', { count: entries.length }), 3000);
          triggerAmbientContextImmediate();
        }
      } catch (err) {
        console.warn('Failed to scan workspace folder:', err);
      }
    }
  }

  async function openFile() {
    if (!window.backend) return;
    try {
      const res = await withNativeDialog(() => window.backend.openFile());
      if (res && res.path) {
        // Ensure editable editor is visible (switch out of preview mode if active)
        if (isPreviewMode) {
          await togglePreview();
        }
        const tab = createTab(res.title, res.content, res.path, res.encoding);
        editorEl.focus();
      }
    } catch (e) {
      showMessage(`${t('openError')}${goErr(e.message || e)}`, 4000, { important: true });
    }
  }

  function setEncoding(nextEncoding) {
    const tab = getActiveTab();
    if (!tab) return false;
    const target = nextEncoding === 'Shift_JIS' ? 'Shift_JIS' : 'UTF-8';
    const current = tab.encoding || 'UTF-8';
    if (current === target) return false;
    tab.encoding = target;
    if (statEncoding) statEncoding.textContent = tab.encoding;
    tab.isDirty = true;
    renderTabs();
    showMessage(t('encodingSwitched', { enc: tab.encoding }), 3000);
    return true;
  }

  function toggleEncoding() {
    const tab = getActiveTab();
    if (!tab) return;
    setEncoding((tab.encoding === 'UTF-8') ? 'Shift_JIS' : 'UTF-8');
  }

  // The AI item of the status bar (its label and its popover of switches) follows the config; see status_ai.js.
  // Before status_ai.js is lazy-loaded, update the #stat-ai badge directly so startup and live language switches stay accurate.
  function refreshStatusAI() {
    if (window.StatusAI) {
      window.StatusAI.refresh();
      return;
    }
    const trigger = document.getElementById('stat-ai');
    if (!trigger) return;
    const configured = !!isLlmConfigured(false);
    if (!configured) {
      trigger.textContent = t('statAiNotSet');
      trigger.title = t('statAiTitleNotSet');
      trigger.classList.add('status-ai-unset');
      trigger.classList.remove('status-ai-error');
      trigger.removeAttribute('aria-haspopup');
    } else {
      const textCfg = (config && config.text) || {};
      const local = !isCloudEndpoint(textCfg);
      const model = String(textCfg.model == null ? '' : textCfg.model).trim();
      trigger.textContent = t(local ? 'statAiLocal' : 'statAiCloud');
      trigger.title = t(local ? 'statAiTitleLocal' : 'statAiTitleCloud', { model });
      trigger.classList.remove('status-ai-unset', 'status-ai-error');
      trigger.setAttribute('aria-haspopup', 'dialog');
    }
    trigger.setAttribute('aria-expanded', 'false');
  }

  // The last text prediction as the AI item shows it: 'busy' while a request is out, 'error' with the message, else 'ok'.
  function setPredictStatus(state, detail) {
    if (window.StatusAI) window.StatusAI.setPredict(state, detail);
  }

  // Text prediction (ghost text) on / off. Turning it off forgets a failed or pending request: there is nothing to show.
  function toggleAutocomplete() {
    config.autocomplete.enabled = !config.autocomplete.enabled;
    setPredictStatus('ok');
    refreshStatusAI();
    showMessage(t(config.autocomplete.enabled ? 'toastPredictionOn' : 'toastPredictionOff'), 2000);
    if (!config.autocomplete.enabled) {
      clearGhostText();
    }
    savePersistentConfig();
  }

  function isPiiMaskActive() {
    if (typeof window.localStorage === 'undefined') return true;
    if (window.PiiMasker) {
      const s = window.PiiMasker.loadMaskSettings(window.localStorage);
      if (s.enabled === false) return false;
      const g = s.groups || {};
      return Boolean(g.key || g.entities || g.contact || g.id || g.fin || g.tech);
    }
    try {
      const raw = window.localStorage.getItem('syki_pii_mask_settings_v1');
      if (!raw) return true;
      const s = JSON.parse(raw);
      if (s && s.enabled === false) return false;
      if (s && s.groups && typeof s.groups === 'object') {
        const g = s.groups;
        return Boolean(g.key || g.entities || g.contact || g.id || g.fin || g.tech);
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  function renderPiiStatus() {
    if (!statPii) return;
    const cloud = isCloudEndpoint(config && config.text);
    statPii.classList.toggle('hidden', !cloud);
    const on = isPiiMaskActive();
    statPii.classList.toggle('status-disabled', !on);
    statPii.setAttribute('aria-pressed', on ? 'true' : 'false');
    const tip = on ? t('statPiiOnTooltip') : t('statPiiOffTooltip');
    statPii.title = tip;
    statPii.setAttribute('aria-label', tip);
  }

  async function togglePiiMask() {
    if (typeof window.localStorage === 'undefined') return;
    if (!window.PiiMasker) {
      try {
        await loadScript('js/pii_masker.js?v=1.0.0');
      } catch (_) {
        return;
      }
    }
    if (!window.PiiMasker) return;
    const current = window.PiiMasker.loadMaskSettings(window.localStorage);
    const nextEnabled = current.enabled === false;
    window.PiiMasker.saveMaskSettings(window.localStorage, {
      enabled: nextEnabled,
      confirmMode: current.confirmMode,
      groups: current.groups
    });
    renderPiiStatus();
    refreshStatusAI();
    syncPiiMaskSettingsUi();
    if (typeof showMessage === 'function') {
      showMessage(nextEnabled ? t('statPiiOnMsg') : t('statPiiOffMsg'), 2000);
    }
  }

  function renderHighContrastStatus(forceOn) {
    const on = typeof forceOn === 'boolean'
      ? forceOn
      : !!(config.appearance && config.appearance.highContrast === true);
    if (statHighContrast) {
      statHighContrast.textContent = on ? t('statHighContrastOn') : t('statHighContrastOff');
      statHighContrast.title = on ? t('statHighContrastOnTooltip') : t('statHighContrastTooltip');
      statHighContrast.setAttribute('aria-pressed', on ? 'true' : 'false');
      statHighContrast.classList.toggle('hidden', !on);
    }
    const cfgBtn = document.getElementById('cfg-high-contrast');
    if (cfgBtn) {
      cfgBtn.textContent = on ? t('highContrastOn') : t('highContrastOff');
      cfgBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function renderAutosaveStatus() {
    if (!statAutosave) return;
    const on = !!(config.general && config.general.autoSave);
    // A save that failed and has not worked since: "ON" would say the text is being kept (it is only in the tab and the session).
    const failed = tabs.some((tb) => tb.saveFailed && tb.isDirty);
    statAutosave.textContent = failed ? t('statAutosaveFailed') : (on ? t('statAutosaveOn') : t('statAutosaveOff'));
    statAutosave.title = failed ? t('statAutosaveFailedTooltip') : (on ? t('statAutosaveTooltip') : t('statAutosaveOffTooltip'));
    statAutosave.style.opacity = on || failed ? '1' : '0.6';
    statAutosave.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  // The IME Guardian toggle: only in the Japanese UI. Words, look and pressed state follow the config.
  function renderImeStatus() {
    if (!statIme) return;
    if (((config.general && config.general.language) || 'en') !== 'ja') {
      statIme.style.display = 'none';
      return;
    }
    const on = !!(config.general && config.general.imeGuardian);
    statIme.style.display = '';
    statIme.textContent = on ? t('statImeOn') : t('statImeOff');
    statIme.title = t('statImeTooltip');
    statIme.style.opacity = on ? '1' : '0.6';
    statIme.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  // Settings > AI Models > Voice input: "also record the sound this PC plays". Shown where the backend can do it (Windows);
  // "Check audio devices" opens the microphone and the PC-audio capture for half a second and says what each one did.
  let meetingAudioCheck = null;
  window.__onMeetingAudioCheck = function (reqId, json) {
    const c = meetingAudioCheck;
    meetingAudioCheck = null;
    if (!c) return;
    c.btn.disabled = false;
    try {
      const r = JSON.parse(json);
      const part = (p, key) => p.ok ? t(key + 'Ok') : t(key + 'Fail', { error: p.error || '' });
      c.out.textContent = part(r.microphone, 'voiceMeetingMic') + '  /  ' + part(r.system, 'voiceMeetingSys');
    } catch (e) {
      c.out.textContent = t('voiceMeetingCheckFailed');
    }
  };

  function initMeetingAudioSettings() {
    const group = document.getElementById('cfg-voice-system-audio-group');
    const box = document.getElementById('cfg-voice-system-audio');
    if (box) box.checked = !!(config.voice && config.voice.includeSystemAudio);
    if (!group) return;
    const backend = window.backend;
    if (!backend || typeof backend.meetingRecordingSupported !== 'function') { group.classList.add('hidden'); return; }
    Promise.resolve(backend.meetingRecordingSupported()).then((ok) => { group.classList.toggle('hidden', !ok); }).catch(() => group.classList.add('hidden'));
    const btn = document.getElementById('btn-check-meeting-audio');
    const out = document.getElementById('meeting-audio-check-result');
    if (btn && !btn.dataset.wired) {
      btn.dataset.wired = '1';
      btn.addEventListener('click', () => {
        if (!out || typeof backend.checkMeetingAudioAsync !== 'function') return;
        btn.disabled = true;
        out.textContent = t('voiceMeetingChecking');
        meetingAudioCheck = { btn: btn, out: out };
        try {
          const called = backend.checkMeetingAudioAsync('chk_' + Date.now());
          if (called && typeof called.catch === 'function') called.catch(() => window.__onMeetingAudioCheck('', ''));
        } catch (e) {
          window.__onMeetingAudioCheck('', '');
        }
      });
    }
  }

  function voiceRefineEnabled() {
    return !(config.voice && config.voice.refine && config.voice.refine.enabled === false);
  }

  // Voice tidy-up: the second stage of voice input (tidying the transcript, speak-to-edit). Its switch is in the AI popover.
  function toggleVoiceRefine() {
    if (!config.voice) config.voice = {};
    config.voice.refine = Object.assign({ model: 'gemini-flash-lite-latest', timeoutSec: 5 }, config.voice.refine, { enabled: !voiceRefineEnabled() });
    refreshStatusAI();
    showMessage(t(config.voice.refine.enabled ? 'voiceRefineOnToast' : 'voiceRefineOffToast'), 2500);
    savePersistentConfig();
  }

  function toggleHighContrast() {
    if (!config.appearance || typeof config.appearance !== 'object') config.appearance = {};
    const next = !(config.appearance.highContrast === true);
    config.appearance.highContrast = next;
    applyTheme();
    renderHighContrastStatus(next);
    showMessage(t(next ? 'toastHighContrastOn' : 'toastHighContrastOff'), 2000);
    savePersistentConfig();
  }

  function toggleAutoSave() {
    config.general.autoSave = !config.general.autoSave;
    renderAutosaveStatus();
    showMessage(t(config.general.autoSave ? 'toastAutosaveOn' : 'toastAutosaveOff'), 2000);
    if (rpcAutoSaveTimers) {
      rpcAutoSaveTimers.forEach((timer) => clearTimeout(timer));
      rpcAutoSaveTimers.clear();
    }
    if (config.general.autoSave) {
      // Pick up the edits made while autosave was off, in every note that has a file (not only the ones on screen)
      tabs.forEach((tb) => {
        if (tb.isDirty) armAutoSave(tb);
      });
    }
    const cfgAutosaveEl = document.getElementById('cfg-autosave');
    if (cfgAutosaveEl) cfgAutosaveEl.checked = config.general.autoSave;
    savePersistentConfig();
  }

  function toggleIME() {
    config.general.imeGuardian = !config.general.imeGuardian;
    renderImeStatus();
    showMessage(t(config.general.imeGuardian ? 'toastImeOn' : 'toastImeOff'), 2000);
    if (!config.general.imeGuardian && imeGuardianInstance) {
      imeGuardianInstance.reset();
    }
    savePersistentConfig();
  }

  function ensureActionConfig() {
    if (!config.action) {
      config.action = {
        enabled: true,
        manualOnly: false,
        delaySec: 1.5,
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'gemini-decision-1',
        apiKey: ''
      };
    }
    return config.action;
  }

  function updateActionStatus() {
    ensureActionConfig();
    refreshStatusAI();
  }

  function actionMode() {
    const isEn = ensureActionConfig().enabled !== false;
    return !isEn ? 'off' : (config.action.manualOnly ? 'manual' : 'auto');
  }

  function setActionMode(mode) {
    ensureActionConfig();
    config.action.enabled = mode !== 'off';
    config.action.manualOnly = mode === 'manual';

    updateActionStatus();

    const toastKey = mode === 'off' ? 'toastSuggestionsOff' : (mode === 'manual' ? 'toastSuggestionsManual' : 'toastSuggestionsOn');
    showMessage(t(toastKey, { key: suggestionsKeyLabel() }), 2500);
    savePersistentConfig();
  }

  function suggestionsKeyLabel() {
    return isMac ? 'Cmd+J' : 'Ctrl+J';
  }

  function toggleSuggestions() {
    setActionMode(actionMode() === 'off' ? 'auto' : 'off');
  }

  function toggleSuggestionsManual() {
    setActionMode(actionMode() === 'manual' ? 'auto' : 'manual');
  }

  // The AI item of the status bar (status_ai.js): the popover holds Text prediction, Suggestions and Voice tidy-up as switches,
  // and the item says which model answers. Every toggle is the function the rest of the app already uses.
  let statusAiInitialized = false;
  let statusAiBootstrapHandler = null;
  function attachStatusAiBootstrap() {
    const trigger = document.getElementById('stat-ai');
    if (!trigger || statusAiBootstrapHandler || statusAiInitialized) return;
    statusAiBootstrapHandler = async () => {
      if (statusAiInitialized) return;
      if (!isLlmConfigured(false)) {
        openSettings('model');
        return;
      }
      try {
        await ensureFeature('ai');
      } catch (e) {
        console.warn('Failed to load AI status popover:', e);
        return;
      }
      if (window.StatusAI) window.StatusAI.open();
    };
    trigger.addEventListener('click', statusAiBootstrapHandler);
  }
  function initStatusAI() {
    if (statusAiInitialized) return;
    if (!window.StatusAI) {
      attachStatusAiBootstrap();
      refreshStatusAI();
      return;
    }
    statusAiInitialized = true;
    const trigger = document.getElementById('stat-ai');
    if (trigger && statusAiBootstrapHandler) {
      trigger.removeEventListener('click', statusAiBootstrapHandler);
      statusAiBootstrapHandler = null;
    }
    window.StatusAI.init({
      t,
      getConfig: () => config,
      isConfigured: () => isLlmConfigured(false),
      isPiiActive: () => isPiiMaskActive(),
      actions: {
        prediction: toggleAutocomplete,
        voice: toggleVoiceRefine,
        pii: togglePiiMask,
        openSettings: () => {
          openSettings('model');
        },
        openHistory: openAiActivityLogModal
      }
    });
  }

  function insertDateAtCursor() {
    const editor = getActiveEditor();
    const dateStr = getFormattedDateTime('standard');
    insertTextWithUndo(dateStr, editor);
    onEditorInput();
  }

  // opts.quiet: a routine note (an automatic save). It shows as usual, but while the status bar is dimmed for writing (Zen) it
  // does not bring the bar back to full opacity: that is what made the bar flash bright each time typing paused.
  // opts.quiet: routine (the automatic "Saved"): it never calls the dimmed status bar back. opts.important: a failure (something that was
  // asked for did not happen, or text is not saved): in Zen mode, where an ordinary message is not shown, it calls the status bar back
  // for as long as it is on screen. It is written out ({ important: true }) at each place, not named: several tests run these functions on
  // their own with a few names handed in, and a new name would be one more thing for each of them to supply.
  const NARROW_CHROME_BREAKPOINT = 900;
  let toastSeq = 0;

  function syncFloatingToastOffset() {
    if (!floatingToast) return;
    if (statusOverflowMenu && !statusOverflowMenu.classList.contains('hidden')) {
      const r = statusOverflowMenu.getBoundingClientRect();
      if (r && r.height > 0) {
        floatingToast.style.bottom = `${Math.round(window.innerHeight - r.top + 10)}px`;
        return;
      }
    }
    floatingToast.style.bottom = '';
  }

  function showMessage(msg, duration, opts) {
    const seq = ++toastSeq;
    const text = String(msg == null ? '' : msg);
    const trimmed = text.trim();
    const isImportant = !!(opts && opts.important);
    const isQuiet = !!(opts && opts.quiet);
    // The marks first, the text last: the status bar watches the text (css/chrome.css and js/chrome_overlay.js read both).
    if (isQuiet) statMessage.setAttribute('data-quiet', ''); else statMessage.removeAttribute('data-quiet');
    if (isImportant) statMessage.setAttribute('data-important', ''); else statMessage.removeAttribute('data-important');
    statMessage.textContent = text;
    statMessage.title = text;

    if (floatingToast) {
      const isZen = document.body && document.body.classList.contains('zen-mode');
      const isNarrow = typeof window !== 'undefined' && window.innerWidth <= NARROW_CHROME_BREAKPOINT;
      const shouldFloat = trimmed.length > 0 && (isImportant || (isNarrow && !isZen));
      if (shouldFloat) {
        floatingToast.textContent = text;
        floatingToast.classList.toggle('floating-toast-important', isImportant);
        floatingToast.classList.remove('hidden');
        syncFloatingToastOffset();
      } else {
        floatingToast.textContent = '';
        floatingToast.classList.remove('floating-toast-important');
        floatingToast.classList.add('hidden');
        floatingToast.style.bottom = '';
      }
    }

    setTimeout(() => {
      if (seq === toastSeq && statMessage.textContent === text) {
        statMessage.textContent = '';
        statMessage.title = '';
        statMessage.removeAttribute('data-quiet');
        statMessage.removeAttribute('data-important');
        if (floatingToast) {
          floatingToast.textContent = '';
          floatingToast.classList.remove('floating-toast-important');
          floatingToast.classList.add('hidden');
        }
      }
    }, duration || 2500);
  }
  // Exposed so slot_agent.js / jev_action.js can surface their own status toasts
  // (e.g. "no slot found" / "already running") through the same status-bar message
  // area, the same way getCharPixelCoords / getActiveEditorEl are shared.
  window.showMessage = showMessage;

  // A message that the Go side worded (it does not know the UI language: Japanese, or "日本語 (English)" in one string) in the UI
  // language where it is known (see go_text.js); anything else is shown as it came.
  function goErr(text) {
    const s = String(text == null ? '' : text);
    return window.GoText ? window.GoText.localize(s, (config.general && config.general.language) || 'en', t) : s;
  }

  // The notices that are said once, a few seconds after start-up (a newer version, agent definitions that need a look), share the one
  // status-bar line. Each waits for the one before it to run out instead of replacing it: a notice that is overwritten is never said
  // again. `onShown` runs when it is really on screen (that is when it counts as seen).
  let startupNoticeFreeAt = 0;
  function showStartupNotice(msg, duration, onShown) {
    const wait = startupNoticeFreeAt - Date.now();
    if (wait > 0) {
      setTimeout(() => showStartupNotice(msg, duration, onShown), wait + 50);
      return;
    }
    startupNoticeFreeAt = Date.now() + duration;
    showMessage(msg, duration);
    if (onShown) onShown();
  }

  // Event Listeners
  function onEditorInput(targetEditor, targetTab, skipAutocomplete = false) {
    const editor = targetEditor || getActiveEditor();
    const tab = targetTab || (editor === editorSecondary ? getTab(secondaryTabId) : getTab(activeTabId));
    if (tab && editor) {
      tab.content = editor.value;
      recordAutoHistory(editor, tab);
      if (!tab.isDirty) {
        tab.isDirty = true;
        patchTabItem(tab.id); // the dot, once; nothing here runs again for the next keystroke
      }

      // Zero-Taxonomy: If tab is unfiled/untitled, update tab title dynamically from 1st line
      if (tab.isAutoTitle && !tab.path) {
        const headSlice = editor.value.slice(0, 1024);
        if (tab._lastTitleHead !== headSlice) {
          tab._lastTitleHead = headSlice;
          const newTitle = deriveTitleFromContent(headSlice);
          if (newTitle && tab.title !== `${newTitle}.md`) {
            tab.title = `${newTitle}.md`;
            syncSecondaryTitle(tab);
            patchTabItem(tab.id);
            updateHeaderTitle();
          }
        }
      }

      // Sync between primary and secondary editor if editing the same note
      if (isSplitMode && secondaryViewMode === 'editor' && secondaryTabId === activeTabId) {
        if (editor === editorEl && editorSecondary && editorSecondary.value !== editorEl.value) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        } else if (editor === editorSecondary && editorEl && editorEl.value !== editorSecondary.value) {
          mirrorEditorText(editorEl, editorSecondary);
          scheduleUpdateLineNumbers();
        }
      }
    }
    if (editor === editorSecondary) {
      scheduleUpdateSecondaryLineNumbers();
    } else {
      scheduleUpdateLineNumbers();
    }
    scheduleUpdateStatusBar();
    triggerAmbientContextDebounced();

    // Auto-save debouncing. Each tab has its own timer, so typing in another tab or in
    // the other pane cannot cancel a pending save of this one, and the tab being saved
    // is the one captured here, not whatever happens to be "active" 1.5s from now.
    armAutoSave(tab);

    // Save session state (unfiled buffer persistence)
    saveSessionDebounced();

    // Live preview in split mode, and in the full preview (Ctrl+P): a result that lands while it is open ({{ }} tasks write through
    // here) must not leave the "running" text on screen. Nobody types into the hidden editor, so this costs nothing otherwise.
    if (isSplitMode || isPreviewMode) {
      debouncedLivePreview();
    }

    // Trigger local LLM autocomplete
    if (skipAutocomplete !== true) {
      triggerAutocompleteDebounced();
    }
    syncCodeBlockIMEMode(editor);

    // Schedule background memory trimming when editing idles
    scheduleMemoryTrim();

    // Debounced outline refresh only when drawer is open (zero cost when closed)
    if (outlineDrawer && outlineDrawer.isOpen()) {
      scheduleOutlineRefresh();
    }
  }

  editorEl.addEventListener('beforeinput', (e) => {
    if (isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) return;
    const t = e && e.inputType;
    const atomic = t === 'insertFromPaste' || t === 'deleteByCut' || t === 'insertFromDrop';
    pendingBeforeInput.set(editorEl, {
      start: editorEl.selectionStart,
      end: editorEl.selectionEnd,
      atomic: atomic,
    });
  });

  editorEl.addEventListener('compositionstart', () => {
    isComposing = true;
    if (tabUndoHistory && activeTabId) tabUndoHistory.flush(activeTabId);
    pendingCompositionSnap.set(editorEl, {
      text: editorEl.value,
      sel: { start: editorEl.selectionStart, end: editorEl.selectionEnd },
      scrollTop: cachedPrimaryScrollTop,
    });
    if (pendingImeRetype) { // the IME took the retyped keys: it owns the word now
      clearTimeout(pendingImeRetype.timer);
      pendingImeRetype = null;
    }
    clearGhostText();
    hideCursorAura(true);
    clearTimeout(autocompleteTimer);
  });

  editorEl.addEventListener('compositionend', (e) => {
    isComposing = false;
    const compSnap = pendingCompositionSnap.get(editorEl);
    pendingCompositionSnap.delete(editorEl);
    suppressAutoHistoryDepth++;
    try {
      const guardHandled = handleZenkakuGuardOnCompositionEnd(editorEl, e && e.data);
      offerEnglishRetype(e && e.data);
      if (!guardHandled) {
        onEditorInput(editorEl, getTab(activeTabId), false);
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (tabUndoHistory && activeTabId) {
      const prevText = compSnap ? compSnap.text : tabUndoHistory.getLastText(activeTabId);
      tabUndoHistory.record(activeTabId, editorEl.value, {
        prevText: typeof prevText === 'string' ? prevText : '',
        selBefore: compSnap ? compSnap.sel : undefined,
        selAfter: { start: editorEl.selectionStart, end: editorEl.selectionEnd },
        scrollTop: compSnap ? compSnap.scrollTop : cachedPrimaryScrollTop,
        atomic: true,
      });
    }
    if (agentBridge) {
      agentBridge.flushPendingLoopNoteSyncs();
      agentBridge.scheduleLiveLoopInstructionSync(getTab(activeTabId));
    }
    triggerCursorAuraDebounced();
  });

  function updateImeGuardianFenceCacheOnInput(editor, e) {
    if (!imeGuardianInstance || !imeGuardianInstance.applySimpleEdit) return;
    if (imeGuardianInstance._fenceText === null) return;
    const newText = editor.value;
    const cursor = editor.selectionStart;
    const inputType = e && e.inputType;
    if (inputType === 'insertText' && typeof e.data === 'string' && e.data.length > 0) {
      imeGuardianInstance.applySimpleEdit(newText, cursor - e.data.length, 0, e.data);
    } else if (inputType === 'insertLineBreak') {
      imeGuardianInstance.applySimpleEdit(newText, cursor - 1, 0, '\n');
    } else if (inputType === 'deleteContentBackward' || inputType === 'deleteContentForward') {
      const removed = imeGuardianInstance._fenceText.length - newText.length;
      if (removed > 0) {
        imeGuardianInstance.applySimpleEdit(newText, cursor, removed, '');
      } else {
        imeGuardianInstance.invalidateFenceCache();
      }
    } else {
      imeGuardianInstance.invalidateFenceCache();
    }
  }

  editorEl.addEventListener('input', (e) => {
    if (isComposing) return; // Native IME composition runs at full speed without JS interference
    updateImeGuardianFenceCacheOnInput(editorEl, e);
    if (activePane !== 'primary') {
      activePane = 'primary';
      updatePaneFocusClasses();
    }
    if (isAcceptingGhost) {
      onEditorInput(editorEl, getTab(activeTabId), true);
    } else {
      onEditorInput(editorEl, getTab(activeTabId), false);
    }
    if (agentBridge) {
      agentBridge.scheduleLiveLoopInstructionSync(getTab(activeTabId));
    }
    triggerCursorAuraDebounced();
  });
  let layoutScrollContainers = null;
  function getLayoutScrollContainers() {
    if (!layoutScrollContainers) {
      const appRoot = typeof document !== 'undefined' && document.getElementById ? document.getElementById('app') : null;
      layoutScrollContainers = [
        appRoot,
        workspaceEl,
        editorPane,
        editorEl ? editorEl.parentElement : null,
        secondaryPane,
        secondaryEditorPane,
        editorSecondary ? editorSecondary.parentElement : null
      ].filter(Boolean);
    }
    return layoutScrollContainers;
  }

  function resetLayoutContainerScrolls() {
    const containers = getLayoutScrollContainers();
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (c.scrollTop !== 0) c.scrollTop = 0;
      if (c.scrollLeft !== 0) c.scrollLeft = 0;
    }
  }

  let resetLayoutScrollsRafId = 0;
  function scheduleResetLayoutContainerScrolls() {
    if (resetLayoutScrollsRafId) return;
    if (typeof requestAnimationFrame === 'function') {
      resetLayoutScrollsRafId = requestAnimationFrame(() => {
        resetLayoutScrollsRafId = 0;
        resetLayoutContainerScrolls();
      });
    } else {
      resetLayoutContainerScrolls();
    }
  }

  editorEl.addEventListener('keyup', (e) => {
    if (isComposing) return;
    if (activeImeSuggestion && editorEl.selectionStart !== activeImeSuggestion.endPos) {
      clearGhostText();
    } else if (ghostSuggestion && !activeImeSuggestion && editorEl.selectionStart !== ghostTargetCursor) {
      // Arrow keys / Home / End moved the caret away: the suggestion stays where it was
      // drawn and can no longer be accepted, so take it down instead of leaving it behind.
      clearGhostText();
    }
    if (ghostSuggestion) syncGhostScroll();
    const k = e && e.key;
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown' ||
        k === 'Home' || k === 'End' || k === 'PageUp' || k === 'PageDown') {
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
      syncCodeBlockIMEMode(editorEl);
    }
  });
  editorEl.addEventListener('click', () => {
    activePane = 'primary';
    syncCodeBlockIMEMode(editorEl);
    updatePaneFocusClasses();
    clearGhostText();
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
  });
  // Voice rescue-anchor clicks (retry/save/discard) and file-anchor Ctrl/Cmd+Click (open) /
  // Alt+Click (reveal) both bail out immediately unless the caret landed on something they
  // recognize, so this costs nothing on an ordinary click.
  editorEl.addEventListener('click', (e) => {
    if (agentBridge && agentBridge.handleEditorClick(editorEl, e)) { e.preventDefault(); return; }
    if (window.VoiceInput && window.VoiceInput.handleEditorClick(editorEl, e)) { e.preventDefault(); return; }
    if (window.FileAnchor && window.FileAnchor.handleEditorClick(editorEl, e)) { e.preventDefault(); }
  });
  editorEl.addEventListener('mouseup', () => {
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
  });
  editorEl.addEventListener('select', () => {
    resetLayoutContainerScrolls();
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
  });
  editorEl.addEventListener('scroll', () => {
    scheduleResetLayoutContainerScrolls();
    cachedPrimaryScrollTop = editorEl.scrollTop || 0;
    lineNumbersEl.scrollTop = editorEl.scrollTop;
    if (ghostSuggestion) syncGhostScroll();
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  });
  editorEl.addEventListener('focus', () => {
    activePane = 'primary';
    updatePaneFocusClasses();
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
    warmEditorToolsLazily();
  });
  editorEl.addEventListener('blur', () => {
    hideCursorAura(true);
  });
  window.addEventListener('blur', () => {
    hideCursorAura(true);
  });

  // Secondary Editor Event Listeners (Zero overhead when not in split mode)
  if (editorSecondary) {
    editorSecondary.addEventListener('beforeinput', (e) => {
      if (isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) return;
      const t = e && e.inputType;
      const atomic = t === 'insertFromPaste' || t === 'deleteByCut' || t === 'insertFromDrop';
      pendingBeforeInput.set(editorSecondary, {
        start: editorSecondary.selectionStart,
        end: editorSecondary.selectionEnd,
        atomic: atomic,
      });
    });
    editorSecondary.addEventListener('compositionstart', () => {
      isComposing = true;
      if (tabUndoHistory && secondaryTabId) tabUndoHistory.flush(secondaryTabId);
      pendingCompositionSnap.set(editorSecondary, {
        text: editorSecondary.value,
        sel: { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd },
        scrollTop: cachedSecondaryScrollTop,
      });
      hideCursorAura(true);
    });
    editorSecondary.addEventListener('compositionend', (e) => {
      isComposing = false;
      const compSnap = pendingCompositionSnap.get(editorSecondary);
      pendingCompositionSnap.delete(editorSecondary);
      suppressAutoHistoryDepth++;
      try {
        const guardHandled = handleZenkakuGuardOnCompositionEnd(editorSecondary, e && e.data);
        if (!guardHandled) {
          onEditorInput(editorSecondary, getTab(secondaryTabId), false);
        }
      } finally {
        suppressAutoHistoryDepth--;
      }
      if (tabUndoHistory && secondaryTabId) {
        const prevText = compSnap ? compSnap.text : tabUndoHistory.getLastText(secondaryTabId);
        tabUndoHistory.record(secondaryTabId, editorSecondary.value, {
          prevText: typeof prevText === 'string' ? prevText : '',
          selBefore: compSnap ? compSnap.sel : undefined,
          selAfter: { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd },
          scrollTop: compSnap ? compSnap.scrollTop : cachedSecondaryScrollTop,
          atomic: true,
        });
      }
      if (agentBridge) {
        agentBridge.flushPendingLoopNoteSyncs();
        agentBridge.scheduleLiveLoopInstructionSync(getTab(secondaryTabId));
      }
      triggerCursorAuraDebounced();
    });
    editorSecondary.addEventListener('input', () => {
      if (isComposing) return;
      const secTab = getTab(secondaryTabId);
      if (secTab) {
        secTab.content = editorSecondary.value;
        recordAutoHistory(editorSecondary, secTab);
        if (!secTab.isDirty) {
          secTab.isDirty = true;
          patchTabItem(secTab.id);
        }

        // Zero-Taxonomy: If tab is unfiled/untitled, update tab title dynamically from 1st line
        if (secTab.isAutoTitle && !secTab.path) {
          const headSlice = editorSecondary.value.slice(0, 1024);
          if (secTab._lastTitleHead !== headSlice) {
            secTab._lastTitleHead = headSlice;
            const newTitle = deriveTitleFromContent(headSlice);
            if (newTitle && secTab.title !== `${newTitle}.md`) {
              secTab.title = `${newTitle}.md`;
              syncSecondaryTitle(secTab);
              patchTabItem(secTab.id);
              updateHeaderTitle();
            }
          }
        }
      }
      if (secondaryTabId === activeTabId) {
        mirrorEditorText(editorEl, editorSecondary);
        cachedLineCount = 0;
        scheduleUpdateLineNumbers();
        if (isSplitMode || isPreviewMode) {
          debouncedLivePreview();
        }
      }
      if (agentBridge) agentBridge.scheduleLiveLoopInstructionSync(secTab);
      scheduleUpdateSecondaryLineNumbers();
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();

      // Auto-save debouncing for the secondary editor (the tab's own timer; see armAutoSave)
      armAutoSave(secTab);

      saveSessionDebounced();
      scheduleMemoryTrim();
    });

    editorSecondary.addEventListener('scroll', () => {
      scheduleResetLayoutContainerScrolls();
      cachedSecondaryScrollTop = editorSecondary.scrollTop || 0;
      if (secondaryLineNumbers) {
        secondaryLineNumbers.scrollTop = editorSecondary.scrollTop;
      }
      hideCursorAura(true);
      triggerCursorAuraDebounced();
    });

    editorSecondary.addEventListener('focus', () => {
      activePane = 'secondary';
      updatePaneFocusClasses();
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
      warmEditorToolsLazily();
    });

    editorSecondary.addEventListener('click', () => {
      activePane = 'secondary';
      updatePaneFocusClasses();
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
    });
    editorSecondary.addEventListener('click', (e) => {
      if (agentBridge && agentBridge.handleEditorClick(editorSecondary, e)) { e.preventDefault(); return; }
      if (window.VoiceInput && window.VoiceInput.handleEditorClick(editorSecondary, e)) { e.preventDefault(); return; }
      if (window.FileAnchor && window.FileAnchor.handleEditorClick(editorSecondary, e)) { e.preventDefault(); }
    });

    editorSecondary.addEventListener('keyup', () => {
      resetLayoutContainerScrolls();
      activePane = 'secondary';
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
    });

    editorSecondary.addEventListener('select', () => {
      resetLayoutContainerScrolls();
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
    });

    editorSecondary.addEventListener('blur', () => {
      hideCursorAura(true);
    });

    // Smart Enter list continuation, Tab/Shift+Tab indent-unindent, and selection auto-pairing
    // parity with the primary editor. Ghost text / IME suggestion acceptance is deliberately
    // NOT wired here: that overlay (#ghost-overlay) only ever renders over the primary pane.
    editorSecondary.addEventListener('keydown', (e) => {
      if (handleUndoRedoKeydown(editorSecondary, e)) return;
      if (handleEditorSmartKeydown(editorSecondary, e)) return;
      const isTabKey = e.key === 'Tab' || (e.code === 'Tab' && !e.isComposing);
      if (isTabKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        applyTabIndent(editorSecondary, e);
      }
    });

    editorSecondary.addEventListener('paste', (e) => handleEditorPaste(e, editorSecondary));
  }

  // Intercepts paste on either editor pane: normal image paste -> OCR (unchanged), special
  // paste (Ctrl/Cmd+Shift+V, armed by the global keydown handler) -> HTML-to-Markdown or
  // save-image-to-assets. Plain text is left to the browser/textarea in both cases (a
  // textarea already only ever holds plain text).
  async function handleEditorPaste(e, editor) {
    clearGhostText();
    hideCursorAura(true);
    triggerCursorAuraDebounced();

    const special = (Date.now() - specialPasteArmedAt) < SPECIAL_PASTE_WINDOW_MS;
    if (special) specialPasteArmedAt = 0;

    const cd = e.clipboardData;
    let types = cd && cd.types ? Array.from(cd.types) : [];
    let imageItem = null;
    if (cd && cd.items) {
      for (const item of cd.items) {
        if (item.type && item.type.indexOf('image/') === 0) { imageItem = item; break; }
      }
    }

    const ocrOn = !!(config.general && config.general.pasteImageOcr);
    const htmlAsMarkdown = !(config.general && config.general.pasteHtmlAsMarkdown === false);
    const hasHtmlType = types.indexOf('text/html') !== -1;
    const rawHtml = hasHtmlType && cd ? (cd.getData('text/html') || '') : '';
    const rawPlain = cd ? (cd.getData('text/plain') || '') : '';
    const hasFiles = types.indexOf('Files') !== -1 && !!(cd && cd.files && cd.files.length);
    const editorOrigin = types.indexOf('vscode-editor-data') !== -1;

    // Lazy-load html_to_md.js on first structured HTML paste; clipboardData must be read and preventDefault called synchronously before awaiting.
    if (!window.HtmlToMd && htmlAsMarkdown && rawHtml && !imageItem && !hasFiles && !editorOrigin) {
      const maybeStructured = special || /<(table|h[1-6]|ul|ol|li|pre|code|blockquote|a|img|strong|b|em|i|del|s|hr)\b/i.test(rawHtml);
      if (maybeStructured) {
        e.preventDefault();
        const pasteTabId = getTabIdForEditor(editor);
        try {
          await loadScript('js/html_to_md.js?v=1.0.1');
        } catch (_) { /* fall back to plain text below */ }
        const isStructured = special || !!(window.HtmlToMd && window.HtmlToMd.hasStructure && window.HtmlToMd.hasStructure(rawHtml));
        const markdown = (isStructured && window.HtmlToMd) ? window.HtmlToMd.convert(rawHtml) : '';
        if (markdown.trim()) {
          insertPastedText(markdown, editor, 'pasteHtmlConverted', true, pasteTabId);
        } else if (rawPlain) {
          insertPastedText(rawPlain.replace(/\r\n?/g, '\n'), editor, '', false, pasteTabId);
        }
        return;
      }
    }

    // Only a plain Ctrl+V needs to know whether the HTML is worth converting (and where it came from)
    const structured = htmlAsMarkdown && !special && hasHtmlType &&
      !!(window.HtmlToMd && window.HtmlToMd.hasStructure && window.HtmlToMd.hasStructure(rawHtml));
    const action = decidePasteAction({
      special: special,
      types: types,
      hasImage: !!imageItem,
      hasFiles: hasFiles,
      ocrEnabled: ocrOn,
      visionReady: isVisionConfigured(),
      htmlAsMarkdown: htmlAsMarkdown,
      structured: structured,
      editorOrigin: editorOrigin,
      canReadClipboard: !!(navigator.clipboard && navigator.clipboard.read)
    });

    if (action === 'insertFiles') {
      // handleDrop reads `.types` and `.files` of what it is given: a clipboard has both, like a drop's dataTransfer
      if (window.FileAnchor && typeof window.FileAnchor.handleDrop === 'function') {
        e.preventDefault();
        await window.FileAnchor.handleDrop({ dataTransfer: cd, preventDefault() {} }, editor);
      }
      return;
    }

    if (action === 'ocr') {
      const file = imageItem.getAsFile();
      if (file) {
        e.preventDefault();
        triggerClipboardImageOCR(file, editor);
      }
      return;
    }

    if (action === 'saveImage') {
      // A normal paste gets here when the picture cannot be transcribed: it is kept as a file (like Mobile Drop does) and
      // the message says why.
      const why = special ? 'pasteImageSaved' : (ocrOn ? 'pasteImageSavedNoVision' : 'pasteImageSavedOcrOff');
      await savePastedImage(e, imageItem, editor, why);
      return;
    }

    if (action === 'htmlToMd') {
      if (!window.HtmlToMd) {
        e.preventDefault();
        const pasteTabId = getTabIdForEditor(editor);
        const imageFile = imageItem ? imageItem.getAsFile() : null;
        try {
          await loadScript('js/html_to_md.js?v=1.0.1');
        } catch (_) { /* fall back below */ }
        const markdown = window.HtmlToMd ? window.HtmlToMd.convert(rawHtml) : '';
        const onlyAnImage = /^!\[[^\]]*\]\([^)]*\)$/.test(markdown.trim());
        if (imageFile && (!markdown.trim() || onlyAnImage)) {
          await savePastedImageBlob(imageFile, editor, 'pasteImageSaved', pasteTabId);
          return;
        }
        if (markdown.trim()) {
          insertPastedText(markdown, editor, 'pasteHtmlConverted', true, pasteTabId);
        } else if (rawPlain) {
          insertPastedText(rawPlain.replace(/\r\n?/g, '\n'), editor, '', false, pasteTabId);
        }
        return;
      }
      const markdown = window.HtmlToMd ? window.HtmlToMd.convert(rawHtml) : '';
      const onlyAnImage = /^!\[[^\]]*\]\([^)]*\)$/.test(markdown.trim());
      if (imageItem && (!markdown.trim() || onlyAnImage)) {
        await savePastedImage(e, imageItem, editor);
        return;
      }
      if (!markdown.trim()) return; // default plain-text paste
      e.preventDefault();
      insertPastedText(markdown, editor, 'pasteHtmlConverted', true);
      return;
    }

    if (action === 'readClipboard') {
      // Chromium's "paste as plain text" event carries no picture and no text/html; the async
      // clipboard API still sees them. preventDefault must happen before the first await.
      const plain = rawPlain;
      e.preventDefault();
      const pasteTabId = getTabIdForEditor(editor); // the reads below can wait on a permission dialog: the note is fixed now
      let html = '';
      let imageBlob = null;
      let readFailed = false;
      try {
        const items = await navigator.clipboard.read();
        for (const clipItem of items) {
          const kinds = clipItem.types || [];
          const imageType = kinds.find((k) => k.indexOf('image/') === 0);
          if (imageType && !imageBlob) imageBlob = await clipItem.getType(imageType);
          if (!html && kinds.indexOf('text/html') !== -1) html = await (await clipItem.getType('text/html')).text();
        }
      } catch (err) { readFailed = true; }
      if (html && !window.HtmlToMd) {
        try { await loadScript('js/html_to_md.js?v=1.0.1'); } catch (_) {}
      }
      const markdown = html && window.HtmlToMd ? window.HtmlToMd.convert(html) : '';
      const onlyAnImage = /^!\[[^\]]*\]\([^)]*\)$/.test(markdown.trim());
      if (imageBlob && (htmlAsMarkdown || !markdown.trim() || onlyAnImage)) {
        // "As it is": a picture is kept as a file (a browser's "copy image" also brings an <img> HTML that is only a remote link)
        await savePastedImageBlob(imageBlob, editor, 'pasteImageSaved', pasteTabId);
      } else if (markdown.trim()) {
        insertPastedText(markdown, editor, 'pasteHtmlConverted', true, pasteTabId);
      } else if (plain) {
        insertPastedText(plain.replace(/\r\n?/g, '\n'), editor, '', false, pasteTabId);
      } else if (readFailed) {
        showMessage(t('pasteClipboardUnreadable'), 5000, { important: true });
      }
    }
  }

  // asBlock: Markdown made from a paste (a table, a heading, a picture link): kept apart from the words around the caret.
  // tabId: the note the paste was made into, fixed when it happened. An await in between (saving the picture, the clipboard's
  // permission dialog) leaves time to switch notes, and the shared textarea then shows another one: the text goes into that note
  // (through writeTabText, at the caret it had), never into whatever the editor shows now. The note closed meanwhile: nothing to do.
  function insertPastedText(text, editor, messageKey, asBlock, tabId) {
    const away = !!tabId && getTabIdForEditor(editor) !== tabId;
    if (away) {
      const tab = getTab(tabId);
      if (!tab) return;
      const content = getTabText(tabId) || '';
      const shown = editorForTab(tabId);
      let at = shown ? shown.selectionStart : tab.cursorPos;
      at = Math.max(0, Math.min(typeof at === 'number' ? at : content.length, content.length));
      if (asBlock && window.HtmlToMd && window.HtmlToMd.separateBlock) text = window.HtmlToMd.separateBlock(text, content.slice(0, at), content.slice(at));
      const lines = content.slice(0, at).split('\n');
      const col = lines[lines.length - 1].length + 1;
      writeTabText(tab, text, 'replace', { startLine: lines.length, startCol: col, endLine: lines.length, endCol: col });
      if (messageKey) showMessage(t(messageKey), 3000);
      return;
    }
    if (asBlock && window.HtmlToMd && window.HtmlToMd.separateBlock) {
      const value = editor.value;
      text = window.HtmlToMd.separateBlock(text, value.slice(0, editor.selectionStart), value.slice(editor.selectionEnd));
    }
    insertTextWithUndo(text, editor);
    onEditorInput(editor, getTab(getTabIdForEditor(editor)) || getActiveTab(), true);
    if (messageKey) showMessage(t(messageKey), 3000);
  }

  async function savePastedImage(e, imageItem, editor, messageKey) {
    const file = imageItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    await savePastedImageBlob(file, editor, messageKey);
  }

  // pasteTabId: the note the picture was pasted into (default: the one `editor` shows now). It is read before the first await, so a
  // switch to another note while the file is being saved cannot send the link there; the picture's folder is that note's too.
  async function savePastedImageBlob(blob, editor, messageKey, pasteTabId) {
    const tabId = pasteTabId || getTabIdForEditor(editor);
    const noteDir = getNoteDir(getTab(tabId));
    try {
      const imgData = await convertBlobToBase64(blob);
      if (!(window.backend && window.backend.saveAsset)) {
        showMessage(t('fanchorImportUnavailable'), 3000, { important: true });
        return;
      }
      const res = await window.backend.saveAsset(await noteDir, assetExtForMime(imgData.mimeType), imgData.base64);
      const target = (res && (res.relPath || res.fileUrl)) || '';
      if (!target) return;
      const safeTarget = window.FileAnchor && window.FileAnchor.encodeLinkTarget ? window.FileAnchor.encodeLinkTarget(target) : target;
      insertPastedText(`![image](${safeTarget})`, editor, messageKey || 'pasteImageSaved', true, tabId);
    } catch (err) {
      showMessage(t('pasteImageSaveFailed', { error: String((err && err.message) || err) }), 4000, { important: true });
    }
  }

  editorEl.addEventListener('paste', (e) => handleEditorPaste(e, editorEl));

  // Smart Enter list continuation and selection auto-pairing shared across #editor and #editor-secondary.
  // Zero synchronous layout reads, zero DOM queries, zero IPC calls.
  function handleEditorSmartKeydown(ed, e) {
    if (!ed || !e) return false;
    if (e.isComposing || e.keyCode === 229) return false;

    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      handleZenkakuGuardOnCompositionEnd(ed);
      syncCodeBlockIMEMode(ed);
      if (!e.shiftKey && window.MarkdownEditing && ed.selectionStart === ed.selectionEnd) {
        const cont = window.MarkdownEditing.computeEnterContinuation(ed.value, ed.selectionStart, ed.selectionEnd);
        if (cont) {
          e.preventDefault();
          applyMarkdownEditResult(ed, cont);
          return true;
        }
      }
      return false;
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey && ed.selectionStart < ed.selectionEnd && window.MarkdownEditing) {
      const paired = window.MarkdownEditing.computeSelectionAutoPair(ed.value, ed.selectionStart, ed.selectionEnd, e.key);
      if (paired) {
        e.preventDefault();
        applyMarkdownEditResult(ed, paired);
        return true;
      }
    }

    return false;
  }

  // Tab / Shift+Tab indent-unindent, shared by both editor panes (see the
  // editorSecondary keydown listener above). Ghost-text / IME-suggestion
  // acceptance on Tab is intentionally NOT part of this shared function: that
  // overlay only exists for the primary editor (#ghost-overlay is a single,
  // primary-pane-only element — see ghostOverlayEl), so there is nothing for
  // the secondary pane to accept, and wiring it in would just be dead code.
  function applyTabIndent(ed, e) {
    e.preventDefault(); // Always prevent Tab from moving focus to menu buttons

    const start = ed.selectionStart;
    const end = ed.selectionEnd;
    const val = ed.value;
    const tabSpaces = '    '; // 4 spaces for markdown indentation
    const selBefore = { start: start, end: end };

    suppressAutoHistoryDepth++;
    try {
      if (start === end) {
        const listIndent = window.MarkdownEditing
          ? window.MarkdownEditing.computeListTabIndent(val, start, end, e.shiftKey)
          : null;
        if (listIndent) {
          if (listIndent.noop) return;
          replaceRangeWithUndo(ed, listIndent.start, listIndent.end, listIndent.replacement);
          ed.setSelectionRange(listIndent.selStart, listIndent.selEnd);
        } else if (!e.shiftKey) {
          // Insert 4 spaces at cursor with undo history support
          insertTextWithUndo(tabSpaces, ed);
        } else {
          // Shift+Tab: unindent current line (only the line itself is looked at: a line of blanks must not eat its line break)
          const lineStart = val.lastIndexOf('\n', start - 1) + 1;
          let lineEnd = val.indexOf('\n', lineStart);
          if (lineEnd === -1) lineEnd = val.length;
          const lineText = val.substring(lineStart, lineEnd);
          let count = 0;
          if (lineText.startsWith('    ')) count = 4;
          else if (lineText.startsWith('\t')) count = 1;
          else if (lineText.startsWith(' ')) count = Math.min(lineText.search(/\S|$/), 4);
          if (count > 0) {
            replaceRangeWithUndo(ed, lineStart, lineStart + count, '');
            ed.setSelectionRange(Math.max(lineStart, start - count), Math.max(lineStart, end - count));
          }
        }
      } else {
        // Multi-line selection: indent or unindent whole block
        const startLineStart = val.lastIndexOf('\n', start - 1) + 1;
        let endLineEnd = val.indexOf('\n', end);
        if (endLineEnd === -1) endLineEnd = val.length;

        const selectedBlock = val.substring(startLineStart, endLineEnd);
        const lines = selectedBlock.split('\n');

        let modifiedLines;
        if (!e.shiftKey) {
          modifiedLines = lines.map(line => tabSpaces + line);
        } else {
          modifiedLines = lines.map(line => {
            if (line.startsWith('    ')) return line.substring(4);
            if (line.startsWith('\t')) return line.substring(1);
            return line.replace(/^ {1,3}/, '');
          });
        }

        const newBlock = modifiedLines.join('\n');
        if (newBlock !== selectedBlock) replaceRangeWithUndo(ed, startLineStart, endLineEnd, newBlock);
        ed.setSelectionRange(startLineStart, startLineStart + newBlock.length);
      }
    } finally {
      suppressAutoHistoryDepth--;
    }

    recordAtomicTabEdit(ed, val, selBefore);
    onEditorInput(ed);
  }

  // Editor specific keydown (Smart Enter/Auto-pair, Tab key & Shift+Tab handling to keep focus inside editor)
  editorEl.addEventListener('keydown', (e) => {
    hideCursorAura(false);

    if (handleUndoRedoKeydown(editorEl, e)) return;
    if (handleEditorSmartKeydown(editorEl, e)) return;

    const isTabKey = e.key === 'Tab' || (e.code === 'Tab' && !e.isComposing);
    if (isTabKey) {
      // Ctrl+Tab is the note-switch shortcut (and Quick Actions' "move highlight"): it
      // must not indent the note it is leaving.
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // If ghost text / IME suggestion is active and user presses Tab (not Shift+Tab), accept completion
      if (!e.shiftKey && (ghostSuggestion || activeImeSuggestion)) {
        e.preventDefault();
        e.stopPropagation();
        if (acceptGhostSuggestion()) {
          return;
        }
      }

      applyTabIndent(editorEl, e);
      return;
    }

    if ((e.key === 'ArrowRight' || e.key === 'Right') && (e.ctrlKey || e.altKey || e.metaKey) && (ghostSuggestion || activeImeSuggestion)) {
      if (editorEl.selectionStart === ghostTargetCursor || activeImeSuggestion) {
        if (acceptGhostWord()) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    }

    if ((e.key === 'ArrowRight' || e.key === 'Right') && !e.ctrlKey && !e.altKey && !e.metaKey && (ghostSuggestion || activeImeSuggestion)) {
      if (editorEl.selectionStart === ghostTargetCursor || activeImeSuggestion) {
        if (acceptGhostSuggestion()) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
    }
  });

  // --- Editor Zoom (Font Size, delegated to js/editor_zoom.js) ---
  let currentFontSize = 14;
  if (window.EditorZoom) {
    currentFontSize = window.EditorZoom.loadSavedFontSize();
  } else {
    try {
      const savedSize = localStorage.getItem('syki_font_size');
      if (savedSize) {
        const parsed = parseInt(savedSize, 10);
        if (!isNaN(parsed)) currentFontSize = Math.max(10, Math.min(36, parsed));
      }
    } catch (e) {}
  }

  function applyFontSize(size, persist = true) {
    const zoomMod = window.EditorZoom;
    currentFontSize = zoomMod ? zoomMod.clampFontSize(size) : Math.max(10, Math.min(36, parseInt(size, 10) || 14));
    editorEl.style.fontSize = `${currentFontSize}px`;
    ghostOverlayEl.style.fontSize = `${currentFontSize}px`;
    lineNumbersEl.style.fontSize = `${currentFontSize}px`;
    const headerForFont = document.getElementById('header');
    if (headerForFont && headerForFont.style && typeof headerForFont.style.setProperty === 'function') headerForFont.style.setProperty('--editor-fs', `${currentFontSize}px`); // see noteHeaderGutterDigits
    if (editorSecondary) editorSecondary.style.fontSize = `${currentFontSize}px`;
    if (secondaryLineNumbers) secondaryLineNumbers.style.fontSize = `${currentFontSize}px`;
    const zoomBase = zoomMod ? zoomMod.calculateZoomReset() : 14;
    const zoomRatio = currentFontSize / zoomBase;
    if (previewPane) previewPane.style.zoom = `${zoomRatio}`;
    if (secondaryPreviewPane) secondaryPreviewPane.style.zoom = `${zoomRatio}`;
    if (agentController && typeof agentController.setFontSize === 'function') agentController.setFontSize(currentFontSize);
    if (persist && zoomMod) {
      zoomMod.saveFontSize(currentFontSize);
    }
    invalidateCharPixelMirrors();
    hideCursorAura(true);
    triggerCursorAuraDebounced();
    // The link underlines take the editor's font, so they follow a zoom. So do the wrapped lines
    // in the line-number gutter: a bigger font wraps more.
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks();
    if (window.LineGutter && window.LineGutter.invalidate) {
      window.LineGutter.invalidate(editorEl);
      if (editorSecondary) window.LineGutter.invalidate(editorSecondary);
    }
    scheduleUpdateLineNumbers();
    scheduleUpdateSecondaryLineNumbers();
    renderZoomStatus();
  }

  function renderZoomStatus() {
    const zoomMod = window.EditorZoom;
    const base = zoomMod ? zoomMod.calculateZoomReset() : 14;
    const pct = Math.round((currentFontSize / base) * 100);
    if (statZoom) {
      statZoom.textContent = `${pct}%`;
      statZoom.classList.toggle('is-default-zoom', pct === 100);
    }
    const popPct = document.getElementById('zoom-pop-pct');
    if (popPct) popPct.textContent = `${pct}%`;
  }
  applyFontSize(currentFontSize, false);

  // Where a line wraps depends on the editor's width (a window resize, a dragged split pane, the
  // scrollbar appearing), and the gutter numbers follow the wrapping.
  // (Debounced: dragging a window edge or the split bar reports a new width every frame, and every
  // new width means measuring the long lines again.)
  if (typeof ResizeObserver === 'function') {
    let gutterResizeTimer = null;
    const gutterResizeObserver = new ResizeObserver((entries) => {
      measureGhostGutter();
      if (window.LineGutter && window.LineGutter.invalidate) {
        for (let i = 0; i < entries.length; i++) {
          window.LineGutter.invalidate(entries[i].target);
        }
      }
      clearTimeout(gutterResizeTimer);
      gutterResizeTimer = setTimeout(() => {
        scheduleUpdateLineNumbers();
        scheduleUpdateSecondaryLineNumbers();
      }, 80);
    });
    gutterResizeObserver.observe(editorEl);
    if (editorSecondary) gutterResizeObserver.observe(editorSecondary);
  }
  scheduleGhostGutterSync();

  function zoomIn() {
    const zoomMod = window.EditorZoom;
    if (!zoomMod) {
      ensureFeature('editorTools').then(() => {
        if (window.EditorZoom) zoomIn();
      }).catch(() => {});
      return;
    }
    applyFontSize(zoomMod.calculateZoomIn(currentFontSize));
  }
  function zoomOut() {
    const zoomMod = window.EditorZoom;
    if (!zoomMod) {
      ensureFeature('editorTools').then(() => {
        if (window.EditorZoom) zoomOut();
      }).catch(() => {});
      return;
    }
    applyFontSize(zoomMod.calculateZoomOut(currentFontSize));
  }
  function zoomReset() {
    const zoomMod = window.EditorZoom;
    if (!zoomMod) {
      ensureFeature('editorTools').then(() => {
        if (window.EditorZoom) zoomReset();
      }).catch(() => {});
      return;
    }
    applyFontSize(zoomMod.calculateZoomReset());
  }

  // --- The header and the status bar fade away while you write or scroll (js/chrome_overlay.js, css/chrome.css) ---
  // This replaces the old typing dimmer, which dimmed the bars to 0.12 while a note editor had the focus. The overlay does not
  // dim: the bars are gone (opacity 0, still in the reading order) until the mouse moves, focus goes into them, or the
  // status bar has something to say (a message, a running AI request, a recording, its popover open). Not listening to anything
  // until configure(): applyAppearance (Settings > Appearance > "Hide the header and status bar while writing") owns that switch, and
  // it runs at start-up (applyTheme in loadLocalConfigSync), so it is on by default and not a single listener exists when it is off.
  const chromeOverlay = window.ChromeOverlay && window.ChromeOverlay.create ? window.ChromeOverlay.create({
    isEditor: (node) => node === editorEl || (!!editorSecondary && node === editorSecondary),
    scrollers: () => [
      editorEl,
      editorSecondary,
      previewPane,
      secondaryPreviewPane,
      previewPane && previewPane.querySelector('.tp-scroll'),
      secondaryPreviewPane && secondaryPreviewPane.querySelector('.tp-scroll')
    ],
    // F6 stops at the strips of the index tabs on the way from the header to the status bar (the right one only while it is there), and at the
    // divider between two pages (the editors keep Tab for indenting, so Tab never reaches it; it takes the stop only while there are two pages)
    strips: () => ['tab-index-left', 'tab-index-right', 'pane-resizer'].map((id) => document.getElementById(id)).filter((el) => el && !el.hidden),
    focusNote: () => { const ed = getActiveEditor(); if (ed) ed.focus(); }
  }) : null;

  // --- Zen Mode (Distraction-Free Focus): the permanent switch (Shift+F11). The text keeps its (wider) margins; the header and the
  // status bar stay away until the pointer waits at the top / bottom edge, focus goes into them (F6), a failure is reported or a
  // recording runs (js/chrome_overlay.js, css/chrome.css). An ordinary status message is not shown (it stays in the live region). ---
  function toggleZenMode() {
    const isZen = document.body.classList.toggle('zen-mode');
    if (chromeOverlay) chromeOverlay.setZen(isZen);
    // The text's margin changed (css/chrome.css, body.zen-mode): the hidden copies that measure where a character is must measure again
    invalidateCharPixelMirrors();
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks();
    if (isZen) {
      // Show whatever shortcut is actually configured/effective (formatted for
      // the current platform), not a hardcoded string. The defaults are Shift+F11
      // (Windows/Linux) and Ctrl+Cmd+Z (macOS); Ctrl+Shift+Z is Redo everywhere.
      const sc = formatShortcutForDisplay(getEffectiveShortcut('zenMode')) || (isMac ? 'Ctrl+Cmd+Z' : 'Shift+F11');
      showMessage(t('zenModeEnabled', { sc }) || `Zen Mode: Distraction-free (Esc / ${sc} to exit)`, 3000);
    } else {
      showMessage(t('zenModeDisabled') || 'Zen Mode: Off', 3000);
    }
  }

  // --- Pinned Index Tabs: keep open as a persistent sidebar ---
  let isTabsPinned = false;
  // Unpinning closes the strips at once. The pin button still has the focus and the pointer is still over the strip, and either keeps a strip
  // open (:focus-within, :hover) until the person clicks into the note. So the focus leaves the strip, and the strip is deaf to the pointer
  // (class tabs-away: css/style.css) until the pointer has been out of it; the keyboard (F6, Tab) still opens it.
  function closeStripsAfterUnpin() {
    const strips = [tabIndexLeft, document.getElementById('tab-index-right')].filter(Boolean);
    const focused = document.activeElement;
    if (focused && focused !== document.body && strips.some((el) => el.contains(focused))) focused.blur();
    strips.forEach((el) => el.classList.add('tabs-away'));
    const release = (e) => {
      const over = strips.some((el) => {
        const b = el.getBoundingClientRect();
        return e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom;
      });
      if (over) return;
      strips.forEach((el) => el.classList.remove('tabs-away'));
      document.removeEventListener('pointermove', release, true);
    };
    document.addEventListener('pointermove', release, true);
  }

  function setPinTabs(pinned) {
    const wasPinned = isTabsPinned;
    isTabsPinned = !!pinned;
    if (wasPinned && !isTabsPinned) closeStripsAfterUnpin();
    document.body.classList.toggle('tabs-pinned', isTabsPinned);
    if (isTabsPinned && tabDock) { tabDock.destroy(); tabDock = null; tabDockLoading = false; }
    if (tabIndexLeft) tabIndexLeft.classList.toggle('is-pinned', isTabsPinned);
    if (btnPinTabs) {
      btnPinTabs.classList.toggle('active', isTabsPinned);
      btnPinTabs.setAttribute('aria-pressed', isTabsPinned ? 'true' : 'false');
      btnPinTabs.title = t(isTabsPinned ? 'unpinTabsTitle' : 'pinTabsTitle');
    }
    try {
      localStorage.setItem('syki-tabs-pinned', isTabsPinned ? '1' : '0');
    } catch (_) {}
  }
  function togglePinTabs() {
    setPinTabs(!isTabsPinned);
  }

  // The Dock's magnification: tab_dock.js is read the first time the mouse reaches a strip (nothing of it is loaded at start-up), and that
  // first pointer event is handed to it. A pinned strip is a sidebar: the script is not told about it, and ignores a strip that is pinned.
  function initTabDock() {
    const strips = [tabIndexLeft, document.getElementById('tab-index-right')].filter(Boolean);
    // The magnification is the feature, and it eases whatever the system says, unless Settings asks to follow the system's "reduce motion":
    // then the tabs still come out under the pointer, but at once.
    const reduced = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    strips.forEach((el) => {
      el.addEventListener('pointerenter', (e) => {
        if (tabDock || tabDockLoading || isTabsPinned || (config.general && config.general.tabBarTop) || e.pointerType === 'touch') return;
        if (config.general && config.general.tabDock === false) return;
        tabDockLoading = true;
        loadScript('js/tab_dock.js?v=1.0.2').then(() => {
          tabDock = window.TabDock.create({
            strips: [
              { el: tabIndexLeft, listEl: tabsListEl, footEl: tabIndexLeft.querySelector('.tab-index-foot') },
              { el: document.getElementById('tab-index-right'), listEl: document.getElementById('tabs-list-right') }
            ].filter((s) => s.el && s.listEl),
            hitWidth: () => parseFloat(getComputedStyle(tabIndexLeft).getPropertyValue('--tab-hit-w')) || 36,
            strength: () => (config.general && config.general.tabDockStrength) || 100,
            instant: () => !!(config.general && config.general.tabDockFollowOs) && reduced(),
            hideDelay: () => {
              const v = config.general && config.general.tabHideDelayMs;
              return typeof v === 'number' && isFinite(v) ? v : 300;
            },
            hideDuration: () => {
              const v = config.general && config.general.tabHideDurationMs;
              return typeof v === 'number' && isFinite(v) ? v : 250;
            },
            fullWidth: () => (isTabsPinned ? 0 : parseFloat(getComputedStyle(tabIndexLeft).getPropertyValue('--tab-open-w')) || 200)
          });
          tabDock.enter(el, e);
        }, (err) => { tabDockLoading = false; console.warn('tab_dock.js did not load:', err); });
      });
    });
  }

  const tabsScrollTopEl = document.getElementById('tabs-scroll');
  if (tabsScrollTopEl) {
    tabsScrollTopEl.addEventListener('wheel', (e) => {
      if (!document.body.classList.contains('tabs-top') || !e.deltaY) return;
      tabsScrollTopEl.scrollLeft += e.deltaY;
      e.preventDefault();
    }, { passive: false });
  }

  // The width of the pinned strip, dragged at its edge: --tab-pinned-w on the page (css/style.css), kept in the browser's storage as a
  // per-person convenience. The least width and the "let go" point are TabStrip's (pinnedWidth).
  const TAB_WIDTH_KEY = 'syki-tabs-pinned-w';
  function syncTabResizerAria(px) {
    const handle = document.getElementById('tab-index-resizer');
    if (handle && window.TabStrip) {
      handle.setAttribute('aria-valuenow', String(px));
      handle.setAttribute('aria-valuemin', String(window.TabStrip.PINNED_MIN));
      handle.setAttribute('aria-valuemax', String(window.TabStrip.PINNED_MAX));
    }
  }
  function setPinnedWidth(px) {
    const root = document.documentElement;
    if (root && root.style && typeof root.style.setProperty === 'function') root.style.setProperty('--tab-pinned-w', px + 'px');
    syncTabResizerAria(px);
  }
  function initTabResizer() {
    const handle = document.getElementById('tab-index-resizer');
    const strip = tabIndexLeft;
    if (!handle || !strip || !window.TabStrip) return;
    const TS = window.TabStrip;
    let saved = TS.PINNED_DEFAULT;
    try {
      const n = parseInt(localStorage.getItem(TAB_WIDTH_KEY), 10);
      if (isFinite(n)) saved = TS.pinnedWidth(n).width;
    } catch (_) {}
    if (saved !== TS.PINNED_DEFAULT) setPinnedWidth(saved); // the default is the CSS's own 200px: nothing to write at start-up
    else syncTabResizerAria(saved);
    const remember = (px) => { try { localStorage.setItem(TAB_WIDTH_KEY, String(px)); } catch (_) {} };

    let dragging = false;
    let last = { width: saved, unpin: false };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !isTabsPinned) return;
      dragging = true;
      last = { width: saved, unpin: false };
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      document.body.classList.add('tabs-resizing');
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      last = TS.pinnedWidth(e.clientX - strip.getBoundingClientRect().left);
      handle.classList.toggle('will-unpin', last.unpin);
      if (!last.unpin) setPinnedWidth(last.width);
    });
    const finish = () => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging', 'will-unpin');
      document.body.classList.remove('tabs-resizing');
      if (last.unpin) {
        setPinTabs(false);
        setPinnedWidth(saved); // the next pin starts from the width it had before this drag
      } else {
        saved = last.width;
        remember(saved);
      }
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    handle.addEventListener('dblclick', () => {
      saved = TS.PINNED_DEFAULT;
      setPinnedWidth(saved);
      remember(saved);
    });
    handle.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = TS.pinnedWidth(saved + (e.key === 'ArrowRight' ? 16 : -16) * (e.shiftKey ? 3 : 1));
      saved = next.width;
      setPinnedWidth(saved);
      remember(saved);
    });
  }

  // --- Full screen: the window covers the whole monitor (the native window does it; the browser API is the fallback) ---
  function toggleFullscreen() {
    if (window.backend && window.backend.toggleFullscreen) {
      window.backend.toggleFullscreen();
    } else if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  }

  // The native window says nothing when it changes size, so full screen is recognised by its size: the page fills the
  // whole screen. Keeps the header button pressed while it lasts.
  function isFullscreenNow() {
    if (document.fullscreenElement) return true;
    return Math.abs(window.innerWidth - screen.width) <= 1 && Math.abs(window.innerHeight - screen.height) <= 1;
  }

  function syncFullscreenState() {
    const on = isFullscreenNow();
    if (document.body.classList.contains('is-fullscreen') === on) return;
    document.body.classList.toggle('is-fullscreen', on);
    const btn = document.getElementById('btn-fullscreen');
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  window.addEventListener('resize', syncFullscreenState);

  // The round button that lowers from the top edge, near the middle, in Zen mode and full screen, and leaves them (js/immersive_exit.js).
  if (window.ImmersiveExit) {
    const immersiveExit = window.ImmersiveExit.create({
      document: document,
      window: window,
      label: t('immersiveExitTitle'),
      isImmersive: () => document.body.classList.contains('zen-mode') || document.body.classList.contains('is-fullscreen'),
      onExit: () => {
        if (document.body.classList.contains('is-fullscreen')) toggleFullscreen();
        if (document.body.classList.contains('zen-mode')) toggleZenMode();
        refocusEditor();
      }
    });
    immersiveExit.ensure(); // in the page from the start, so that Tab can reach it too
  }
  document.addEventListener('fullscreenchange', syncFullscreenState);

  // --- Ask Bar (Ctrl+L): ask the built-in LLM about the selection, the current line or the whole note ---
  let currentInlinePromptContext = null;

  // What the bar acts on: the selection, else the current line, else (on a blank line) the whole note.
  function resolveAskTarget(text, start, end) {
    if (end > start) {
      const selected = text.substring(start, end).trim();
      if (selected) return { kind: 'selection', text: selected, start: start, end: end };
    }
    const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = text.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.substring(lineStart, lineEnd).trim();
    if (line) return { kind: 'line', text: line, start: lineStart, end: lineEnd };
    const whole = text.trim();
    if (whole) return { kind: 'note', text: whole, start: 0, end: text.length };
    return { kind: 'none', text: '', start: start, end: end };
  }

  // Where the answer goes: the end of the target's last line (the caret's line when the target is the whole note).
  function askInsertPos(text, target, caret) {
    let from = caret;
    if (target.kind !== 'note' && target.kind !== 'none') {
      from = (target.end > target.start && text.charAt(target.end - 1) === '\n') ? target.end - 1 : target.end;
    }
    const nl = text.indexOf('\n', from);
    return nl === -1 ? text.length : nl;
  }

  function askTargetLabel(target) {
    if (target.kind === 'selection') return t('askTargetSelection', { count: target.text.length });
    if (target.kind === 'line') return t('askTargetLine');
    if (target.kind === 'note') return t('askTargetNote');
    return t('askTargetNone');
  }

  function isAskBarOpen() {
    return !!inlinePromptBar && !inlinePromptBar.classList.contains('hidden');
  }

  // How much of the top and the bottom of `el` the header and the status bar cover (they are overlays, css/chrome.css). {0, 0} when
  // the overlay module is not there (a page without the bars).
  function overlayInsets(el) {
    try {
      return window.ChromeOverlay ? window.ChromeOverlay.insets(el) : { top: 0, bottom: 0 };
    } catch (e) {
      return { top: 0, bottom: 0 };
    }
  }

  // Where a bar's top edge is when it sits at the top of the workspace: the bar's own computed `top` (the header bar's height and the gap
  // under it, css/chrome.css), so the number used to decide "does it cover the text" and the style sheet cannot disagree. It is read with
  // the bottom-edge class off (that class says top: auto, and a computed `top` of an auto-placed box is where it landed). NaN when the
  // page has no styles to ask (a test's mock document).
  function panelTopEdge(bar) {
    let wasAtBottom = false;
    let top = NaN;
    try {
      wasAtBottom = bar.classList.contains('panel-dock-bottom');
      if (wasAtBottom) bar.classList.remove('panel-dock-bottom');
      if (typeof getComputedStyle === 'function') top = parseFloat(getComputedStyle(bar).top);
    } catch (err) {
      top = NaN;
    }
    try {
      if (wasAtBottom) bar.classList.add('panel-dock-bottom');
    } catch (err) { /* nothing to put back on a mock */ }
    return top;
  }

  // Where a floating bar sits (docs/design/panel-template.md): 16px under the header, centred, 560px wide (all in the style sheet).
  // The one exception is a target near the top of the note: the bar then goes to the bottom edge so it never covers the text it is about.
  // Call with the bar already shown (its height is measured).
  function dockPanelBar(bar, editor, index) {
    if (!bar) return;
    bar.style.left = '';
    bar.style.top = '';
    bar.style.width = '';
    let bottom = false;
    try {
      if (editor && workspaceEl) {
        const coords = keepCoordsInView(getCharPixelCoords(index, editor), editor);
        const editorRect = editor.getBoundingClientRect();
        const workspaceRect = workspaceEl.getBoundingClientRect();
        const cursorY = (editorRect.top - workspaceRect.top) + (coords.top - editor.scrollTop);
        const lineHeight = Math.max(22, Math.round(currentFontSize * 1.6));
        // The bar's top edge is its own computed `top`; the header is an overlay over the top of the workspace, so when the style sheet
        // cannot be asked, its height plus the 16px gap stands in for it.
        const topEdge = panelTopEdge(bar);
        const barBottom = (Number.isFinite(topEdge) ? topEdge : overlayInsets(workspaceEl).top + 16) + (bar.offsetHeight || 74) + 8;
        bottom = cursorY < barBottom && cursorY + lineHeight > 0;
      }
    } catch (err) {
      console.warn('Failed to compute the target position for a panel bar:', err);
    }
    bar.classList.toggle('panel-dock-bottom', bottom);
  }

  // Ctrl+L / Ctrl+K: when focus leaves the bar (a click in the note, Tab away) it closes after a 0.4 s grace and a 0.2 s
  // fade, unless something was typed into it. Alt+Tab away does not count (panel_fade.js; docs/design/panel-template.md).
  // The microphone button of the ask / rewrite and command bars (js/bar_voice.js); set up with the command bar below.
  let barVoice = null;
  let lastInlineBarVoiceAt = 0;

  const askBarFade = window.PanelFade && inlinePromptBar ? window.PanelFade.create(inlinePromptBar, {
    isOpen: isAskBarOpen,
    close: () => closeInlinePromptBar(),
    getValue: () => (inlinePromptInput ? inlinePromptInput.value : ''),
    isBusy: () => askErrorShown || askConsentShown || !!(barVoice && barVoice.busy('ask')),
    refocus: () => { if (inlinePromptInput) inlinePromptInput.focus(); }
  }) : null;

  // The editor showing a note, or null when the note is not on screen.
  function editorForTab(tabId) {
    const focused = getActiveEditor();
    if (getTabIdForEditor(focused) === tabId) return focused;
    if (tabId === activeTabId) return editorEl;
    if (isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && editorSecondary) return editorSecondary;
    return null;
  }

  // ---- The bar's offsets and the note: the bar takes character offsets when it opens, the note can change before Enter ----

  // Where offset `off` of `oldText` is in `newText` when the two differ by one edit (typing, an answer landing): the text that
  // both start with and end with is found, what lies before the edit stays, what lies after it moves by the change in length.
  // -1 = the offset is inside the part that was changed.
  function offsetAfterEdit(oldText, newText, off) {
    if (oldText === newText) return off;
    const max = Math.min(oldText.length, newText.length);
    let head = 0;
    while (head < max && oldText.charCodeAt(head) === newText.charCodeAt(head)) head++;
    let tail = 0;
    while (tail < max - head && oldText.charCodeAt(oldText.length - 1 - tail) === newText.charCodeAt(newText.length - 1 - tail)) tail++;
    if (off <= head) return off;
    if (off >= oldText.length - tail) return off + (newText.length - oldText.length);
    return -1;
  }

  // The occurrence of `piece` in `text` nearest to `near` (-1: there is none).
  function nearestOccurrence(text, piece, near) {
    if (!piece) return -1;
    let best = -1;
    for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
      if (best === -1 || Math.abs(at - near) < Math.abs(best - near)) best = at;
      else if (at > near) break;
    }
    return best;
  }

  // [start, end) narrowed to the words inside it: what a rewrite replaces. The white space around them (the indentation of a list
  // item, the line break at the end of a selection) belongs to the note and stays where it is.
  function trimmedSpan(text, start, end) {
    const raw = text.substring(start, end);
    const lead = raw.length - raw.trimStart().length;
    const tail = raw.length - raw.trimEnd().length;
    if (lead + tail >= raw.length) return { start: start, end: start };
    return { start: start + lead, end: end - tail };
  }

  // Brings what the bar took when it opened (the target's offsets, where the answer goes) up to date with the note as it is now:
  // the target is found again by its own text, nearest to where it was. False when it is gone (the very text was edited): the
  // caller says so instead of writing the answer over whatever sits at the old offsets.
  function refreshAskContext(ctx, tab) {
    const editor = editorForTab(tab.id);
    const current = editor ? editor.value : (tab.content || '');
    const old = ctx.textAtOpen;
    if (typeof old !== 'string' || old === current) return true;
    const target = ctx.target;
    let caret = offsetAfterEdit(old, current, ctx.caret);
    if (caret < 0) caret = Math.min(ctx.caret, current.length);
    if (target.kind === 'note') {
      target.start = 0;
      target.end = current.length;
    } else if (target.kind === 'none') {
      target.start = caret;
      target.end = caret;
    } else {
      const raw = ctx.targetRaw || '';
      let near = offsetAfterEdit(old, current, target.start);
      if (near < 0) near = Math.min(target.start, current.length);
      const at = raw ? nearestOccurrence(current, raw, near) : near;
      if (at === -1) return false;
      target.start = at;
      target.end = at + raw.length;
    }
    ctx.caret = caret;
    ctx.insertPos = askInsertPos(current, target, caret);
    ctx.textAtOpen = current;
    return true;
  }

  const INLINE_REWRITE_PRESETS = [
    { value: '/chat', label: 'チャット返信用 (Slack/Teams: 簡潔・口語調・迅速)', instruction: 'SlackやTeamsなどのビジネスチャット向けに、結論ファースト・簡潔・自然な口語調で書き直してください。' },
    { value: '/email', label: 'ビジネスメール本文用 (敬語・礼儀・定型挨拶)', instruction: '社外・社内向けの丁寧なビジネスメールの文体として、適切な敬語・挨拶・用件・締めの構成で書き直してください。' },
    { value: '/summary', label: '要約 (3箇条書き・重要エッセンス抽出)', instruction: '内容の最重要ポイントを3点以内の簡潔な箇条書きで要約してください。' },
    { value: '/proofread', label: '文章校正・誤字脱字修正 (自然な日本語)', instruction: '元の文意やニュアンスを完全に保ったまま、誤字脱字・不自然な表現・助詞の重複を整えて自然な日本語に校正してください。' },
    { value: '/polite', label: 'より丁寧な表現に書き直す', instruction: '相手に敬意と配慮が伝わる丁寧で柔らかな敬語表現に書き直してください。' },
    { value: '/casual', label: 'フランク・親しみやすい表現に書き直す', instruction: '親しみやすく自然でフランクな口語表現に書き直してください。' },
    { value: '/markdown', label: 'Markdown構造化 (見出し・箇条書き・表整形)', instruction: 'Markdownの見出し、箇条書き、必要に応じて表形式を用いて論理的で読みやすい構造に整理してください。' },
    { value: '/translate-en', label: '英語に翻訳 (自然な英語・ビジネス英語)', instruction: '自然でこなれた英語（ビジネスシーンでも通用する表現）に翻訳してください。解説は不要です。' },
    { value: '/translate-ja', label: '日本語に翻訳 (自然な日本語)', instruction: '自然で読みやすい日本語に翻訳してください。解説は不要です。' },
  ];

  async function refreshInlinePromptSuggestions(filePath) {
    const datalist = document.getElementById('inline-prompt-suggestions');
    if (!datalist) return;
    datalist.innerHTML = '';

    // 1. Built-in rewrite presets
    INLINE_REWRITE_PRESETS.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p.value;
      opt.textContent = p.label;
      datalist.appendChild(opt);
    });

    // 2. Discover skills from project and ~/.gemini/skills / ~/.claude/skills
    if (window.backend && typeof window.backend.getAvailableSkillsJSON === 'function') {
      try {
        const raw = await window.backend.getAvailableSkillsJSON(filePath || '');
        const skills = raw ? JSON.parse(raw) : [];
        if (Array.isArray(skills)) {
          skills.forEach(s => {
            if (s && s.name && !INLINE_REWRITE_PRESETS.some(p => p.value === '/' + s.name)) {
              const opt = document.createElement('option');
              opt.value = '/' + s.name;
              opt.textContent = `スキル: ${s.name}${s.description ? ' (' + s.description + ')' : ''}`;
              datalist.appendChild(opt);
            }
          });
        }
      } catch (err) {
        console.warn('Failed to load available skills for datalist:', err);
      }
    }
  }

  // opts (all optional): { tabId, target: { text, start, end, kind? }, recordInstruction, onSubmit(instruction, ctx), mode }
  // Without onSubmit this is the quick ask: the answer lands below the target. With onSubmit the bar only collects
  // the instruction and hands it back (the caller writes the task line); ctx = { tabId, target, insertPos, recordInstruction }.
  // mode: 'rewrite' (Ctrl+K) replaces the target with the answer instead of inserting below it (see
  // executeInlinePromptQuery); it needs actual text to rewrite, so — unlike the default ask — it does not
  // fall back to the whole note or an empty line.
  function openInlinePromptBar(opts) {
    ensureFeature('ai').catch(() => {});
    clearGhostText();
    if (!inlinePromptBar) return;
    const o = opts || {};
    const isRewrite = o.mode === 'rewrite';

    // The shortcut pressed again inside the open bar brings the caret back to it - unless the bar no longer matches what the person is
    // looking at: another note, another selection, or the other mode (Ctrl+K with the ask bar open). Then it opens again on the current
    // target; what was typed stays, and the banner of an earlier failure goes.
    let keptText = null;
    if (isAskBarOpen() && !o.tabId && !o.target && !o.onSubmit) {
      const held = currentInlinePromptContext;
      if (!held || held.onSubmit || !askBarOutdated(held, isRewrite ? 'rewrite' : 'ask')) {
        inlinePromptInput.focus();
        return;
      }
      keptText = inlinePromptInput.value;
    }

    const curTab = o.tabId ? getTab(o.tabId) : getActiveTab();
    if (!curTab) return;
    // Text typed into the command bar is not thrown away to make room (docs/design/panel-template.md: a panel with input stays open).
    if (cliBarHoldsText()) {
      showMessage(t('commandBarHasText'), 4000);
      if (cliFilterInput) cliFilterInput.focus();
      return;
    }
    // Without a model that can answer the bar still opens, with a way to fix that: a toast vanished and left nothing to click.
    const llmReady = isLlmConfigured(false);
    if (!llmReady && o.onSubmit) { isLlmConfigured(true); return; }

    const editor = editorForTab(curTab.id);
    const text = editor ? editor.value : (curTab.content || '');
    const start = editor ? editor.selectionStart : 0;
    const end = editor ? editor.selectionEnd : 0;

    let target;
    if (o.target && typeof o.target.text === 'string') {
      target = {
        kind: o.target.kind || 'selection',
        text: o.target.text,
        start: Number.isFinite(o.target.start) ? o.target.start : start,
        end: Number.isFinite(o.target.end) ? o.target.end : end
      };
    } else {
      target = resolveAskTarget(text, start, end);
    }

    if (isRewrite && (target.kind === 'note' || target.kind === 'none')) {
      showMessage(t('aiCorrectionNoText'), 3000);
      return;
    }

    currentInlinePromptContext = {
      tabId: curTab.id,
      target: target,
      insertPos: askInsertPos(text, target, end),
      // the note and the caret as they were now: executeInlinePromptQuery re-finds the target if the note changed before Enter
      textAtOpen: text,
      targetRaw: text.substring(target.start, target.end),
      caret: end,
      // where the note's own selection was: a later press of the shortcut that finds it elsewhere means a new target (askBarOutdated)
      seenStart: start,
      seenEnd: end,
      recordInstruction: !!o.recordInstruction,
      onSubmit: typeof o.onSubmit === 'function' ? o.onSubmit : null,
      mode: isRewrite ? 'rewrite' : 'ask'
    };

    // Both bars float at the caret: an idle command bar makes room (one with text in it was dealt with above), a running one is left alone.
    if (cliFilterBar && !cliFilterBar.classList.contains('hidden') && !isCliFilterRunning && !isAiCliGenerating) {
      closeCliFilterBar();
    }

    if (askBarFade) askBarFade.reset();
    const wasAskOpen = isAskBarOpen();
    if (!wasAskOpen && inlinePromptBarA11y) inlinePromptBarA11y.rememberOpener();
    inlinePromptBar.classList.remove('hidden');
    if (barVoice) barVoice.refresh(); // the voice button shows when the setting and the page allow it
    inlinePromptBar.classList.toggle('inline-prompt-rewrite', isRewrite);
    syncInlinePromptBadgeA11y();
    const showChoice = (!llmReady && aiChoiceNeeded()) || liteDownloading;
    setInlinePromptSetupState(!llmReady && !showChoice);
    setInlinePromptChoiceState(showChoice);
    if (btnInlinePromptSend) btnInlinePromptSend.disabled = !llmReady || liteDownloading;
    setInlinePromptError(null);
    setInlinePromptConsent(false);
    // The instruction typed before the bar was left for Settings (and the model fixed there) comes back once, for the same note and mode.
    const draft = askDraft;
    askDraft = null;
    const draftFits = !!draft && !o.onSubmit && !o.target && draft.tabId === curTab.id && draft.mode === (isRewrite ? 'rewrite' : 'ask') &&
      Date.now() - draft.at < ASK_DRAFT_MS;
    inlinePromptInput.value = keptText !== null ? keptText : (draftFits ? draft.text : '');
    if (inlinePromptInput.value && askBarFade && askBarFade.markTyped) askBarFade.markTyped(); // text that is back counts as typed
    inlinePromptInput.placeholder = t(isRewrite ? 'rewritePlaceholder' : (o.recordInstruction ? 'askPlaceholderRecord' : 'inlinePromptPlaceholder'));
    if (inlinePromptTarget) {
      inlinePromptTarget.textContent = askTargetLabel(target);
      inlinePromptTarget.title = target.text.length > 300 ? target.text.substring(0, 300) + '...' : target.text;
    }
    if (inlinePromptHint) inlinePromptHint.textContent = t(isRewrite ? 'rewriteKeysHint' : (o.recordInstruction ? 'askRecordHint' : 'askKeysHint'));
    // Where the text goes. A bar that only collects a task instruction (onSubmit) does not know yet: the task decides.
    updateAskDestination(llmReady && !o.onSubmit);

    // Every panel opens in the same place (top centre, 560px); it moves to the bottom edge only when the target would sit under it.
    dockPanelBar(inlinePromptBar, editor, (target.kind === 'selection' || o.target) ? target.end : start);
    refreshInlinePromptSuggestions(curTab ? curTab.path : '');
    if (!o.quiet) inlinePromptInput.focus(); // quiet: the bar follows the person to another note without taking the focus from it
  }

  function syncInlinePromptBadgeA11y() {
    if (!inlinePromptBadge) return;
    const held = currentInlinePromptContext;
    const isRewrite = !!(held && held.mode === 'rewrite');
    const locked = !!(held && held.onSubmit);
    const label = t(isRewrite ? 'badgeRewrite' : 'badgeAsk');
    inlinePromptBadge.textContent = label;
    inlinePromptBadge.disabled = locked;
    inlinePromptBadge.setAttribute('aria-pressed', isRewrite ? 'true' : 'false');
    if (locked) {
      inlinePromptBadge.removeAttribute('title');
      inlinePromptBadge.setAttribute('aria-label', label);
    } else {
      const hint = t('inlinePromptBadgeHint');
      inlinePromptBadge.title = hint;
      inlinePromptBadge.setAttribute('aria-label', label + ', ' + hint);
    }
  }

  // Toggles the open bar between Ask (Ctrl+L) and Rewrite (Ctrl+K) mode without losing typed prompt
  function toggleInlinePromptMode() {
    const held = currentInlinePromptContext;
    if (!isAskBarOpen() || !held || held.onSubmit) return;
    const newMode = held.mode === 'rewrite' ? 'ask' : 'rewrite';
    const curTab = getTab(held.tabId);
    if (!curTab) return;
    const editor = editorForTab(curTab.id);
    const text = editor ? editor.value : (curTab.content || '');
    let target = held.target;

    if (newMode === 'rewrite') {
      if (target.kind === 'note' || target.kind === 'none') {
        const start = editor ? editor.selectionStart : 0;
        const end = editor ? editor.selectionEnd : 0;
        const resolved = resolveAskTarget(text, start, end);
        if (resolved.kind === 'note' || resolved.kind === 'none') {
          showMessage(t('aiCorrectionNoText'), 3000);
          return;
        }
        target = resolved;
      }
    }

    held.mode = newMode;
    held.target = target;
    const isRewrite = newMode === 'rewrite';
    inlinePromptBar.classList.toggle('inline-prompt-rewrite', isRewrite);
    syncInlinePromptBadgeA11y();
    inlinePromptInput.placeholder = t(isRewrite ? 'rewritePlaceholder' : (held.recordInstruction ? 'askPlaceholderRecord' : 'inlinePromptPlaceholder'));
    if (inlinePromptTarget) {
      inlinePromptTarget.textContent = askTargetLabel(target);
      inlinePromptTarget.title = target.text.length > 300 ? target.text.substring(0, 300) + '...' : target.text;
    }
    if (inlinePromptHint) inlinePromptHint.textContent = t(isRewrite ? 'rewriteKeysHint' : (held.recordInstruction ? 'askRecordHint' : 'askKeysHint'));
    updateAskDestination(isLlmConfigured(false));
  }

  // True when the open bar's target is no longer the one a fresh open would take: another note is in the pane the person works in, the
  // shortcut asks for the other mode, or the note's selection is not where it was when the bar opened.
  function askBarOutdated(held, mode) {
    const tab = getActiveTab();
    if (!tab || held.tabId !== tab.id || held.mode !== mode) return true;
    const editor = editorForTab(tab.id);
    return !!editor && (editor.selectionStart !== held.seenStart || editor.selectionEnd !== held.seenEnd);
  }

  // Another note was brought into the pane the person works in: the open bar follows it (what was typed stays) instead of going on
  // about a note that is out of sight - Enter would send the old note's text and put the answer into a note nobody is looking at.
  // Called from selectTab / selectSecondaryTab; with no bar open it is one test.
  function followAskBarToActiveTab() {
    const held = currentInlinePromptContext;
    if (!isAskBarOpen() || !held || held.onSubmit) return;
    const tab = getActiveTab();
    if (!tab || tab.id === held.tabId) return;
    openInlinePromptBar({ mode: held.mode === 'rewrite' ? 'rewrite' : undefined, quiet: true });
    // nothing to ask about in this note (a rewrite needs text): the old bar must not stay on
    if (currentInlinePromptContext === held) closeInlinePromptBar();
  }

  // The bar's text stays when it is left for Settings: it was typed for a note, and the way back is usually the same shortcut.
  const ASK_DRAFT_MS = 10 * 60 * 1000;
  let askDraft = null;
  function closeAskBarForSettings() {
    const held = currentInlinePromptContext;
    const typed = inlinePromptInput ? inlinePromptInput.value : '';
    closeInlinePromptBar();
    askDraft = (held && !held.onSubmit && typed.trim()) ? { tabId: held.tabId, mode: held.mode, text: typed, at: Date.now() } : null;
  }

  // A ready-made prompt from the palette: put in the input and counted as typed, so the bar does not fade away at the first click in
  // the note (panel_fade.js only counts input events, and a value set by the page raises none).
  function openAskBarWithPreset(text) {
    openInlinePromptBar();
    if (!inlinePromptInput || !isAskBarOpen()) return;
    inlinePromptInput.value = text;
    if (askBarFade && askBarFade.markTyped) askBarFade.markTyped();
  }

  // True when the command bar is open with text in it that a close would lose (not a running or generating one: it is left alone).
  function cliBarHoldsText() {
    if (!cliFilterBar || cliFilterBar.classList.contains('hidden') || isCliFilterRunning || isAiCliGenerating) return false;
    if (cliBarFade && typeof cliBarFade.isTyped === 'function') return cliBarFade.isTyped();
    return !!(cliFilterInput && String(cliFilterInput.value || '').trim());
  }

  // The same for the ask / rewrite bar: typed text, a failure banner with its Retry, or the open question about a cloud host.
  function askBarHoldsText() {
    if (!isAskBarOpen()) return false;
    if (askErrorShown || askConsentShown) return true;
    if (askBarFade && typeof askBarFade.isTyped === 'function') return askBarFade.isTyped();
    return !!(inlinePromptInput && String(inlinePromptInput.value || '').trim());
  }

  // ---- Where the ask / rewrite text goes, and the one-time question for a cloud host (UX review I3) ----
  // The bar's context row says "-> Local Ollama (model)" or "-> model (cloud)". The first request to a cloud host asks once, in the bar;
  // general.cloudConsent keeps the answer per host ({ "host": "date allowed" }). Both read config.text, the model the ask and rewrite
  // bars use. A local model is never asked. Nothing here runs until the bar opens.

  // { kind: 'local' | 'cloud', host, model, ollama, consentKey } for config.text, or null when no model is set up (the setup banner
  // shows then). consentKey is what an answer is stored under: the host for https, "http://host" for plain http, so allowing
  // https://host never allows http://host (the key and the text would then travel unencrypted). A key without a scheme, which
  // is what every earlier answer was stored under, therefore stays an https answer; nothing is widened.
  function askDestination() {
    const cfg = config.text || {};
    const baseUrl = String(cfg.baseUrl || '').trim();
    const model = String(cfg.model || '').trim();
    if (!baseUrl || !model || !window.LlmError) return null;
    const host = window.LlmError.hostOf(baseUrl);
    const local = window.LlmError.isLocal(baseUrl);
    const consentKey = /^http:\/\//i.test(baseUrl) ? 'http://' + host : host;
    return { kind: local ? 'local' : 'cloud', host: host, model: model, ollama: local && /:11434$/.test(host), consentKey: consentKey };
  }

  function cloudConsentMap() {
    const c = config.general && config.general.cloudConsent;
    return (c && typeof c === 'object' && !Array.isArray(c)) ? c : {};
  }

  function cloudConsentGiven(host) {
    const c = cloudConsentMap();
    return Object.prototype.hasOwnProperty.call(c, host) && !!c[host];
  }

  // An older build keyed the answer on the URL's whole authority, "user:password@host". A key with an @ is never matched (the host
  // is credential-free now), never listed, and dropped the next time an answer is saved, so the password does not stay on show.
  function cloudConsentHosts() {
    const c = cloudConsentMap();
    return Object.keys(c).filter((h) => !!c[h] && h.indexOf('@') === -1).sort();
  }

  function rememberCloudConsent(host) {
    if (!config.general) config.general = {};
    const old = cloudConsentMap();
    const c = {};
    Object.keys(old).forEach((h) => { if (h.indexOf('@') === -1) c[h] = old[h]; });
    c[host] = new Date().toISOString().slice(0, 10);
    config.general.cloudConsent = c;
    return savePersistentConfig(); // a caller that goes on to send (Deep search) waits for the answer to be on disk
  }

  // True when the next ask / rewrite would leave for a cloud host the person has not allowed yet.
  function needsCloudConsent() {
    const dest = askDestination();
    return !!dest && dest.kind === 'cloud' && !cloudConsentGiven(dest.consentKey);
  }

  // show: false hides the line (no model set up, or the bar only collects a task instruction and the destination is decided later).
  function updateAskDestination(show) {
    const dest = show ? askDestination() : null;
    if (inlinePromptDest) inlinePromptDest.classList.toggle('hidden', !dest);
    if (!dest || !inlinePromptDest) return;
    inlinePromptDest.setAttribute('data-kind', dest.kind);
    if (inlinePromptDestText) {
      inlinePromptDestText.textContent = t(dest.kind === 'cloud' ? 'askDestCloud' : (dest.ollama ? 'askDestLocalOllama' : 'askDestLocalServer'), { model: dest.model });
    }
    inlinePromptDest.title = t(dest.kind === 'cloud' ? 'askDestTitleCloud' : 'askDestTitleLocal', { host: dest.host });
  }

  let askConsentShown = false;
  let askConsentShownAt = 0;

  function setInlinePromptConsent(on) {
    askConsentShown = !!on;
    if (inlinePromptConsent) inlinePromptConsent.classList.toggle('hidden', !on);
    if (on) {
      const dest = askDestination();
      if (inlinePromptConsentText) inlinePromptConsentText.textContent = t('askConsentText', { host: dest ? dest.host : '' });
      askConsentShownAt = Date.now();
    }
  }

  function allowCloudConsent(evt) {
    // An Enter still held down from the request that raised the question must not answer it (a key press has detail 0).
    if (evt && evt.detail === 0 && Date.now() - askConsentShownAt < 350) return;
    const dest = askDestination();
    if (dest && dest.kind === 'cloud') rememberCloudConsent(dest.consentKey);
    setInlinePromptConsent(false);
    executeInlinePromptQuery();
  }

  function declineCloudConsent() {
    setInlinePromptConsent(false);
    if (inlinePromptInput) inlinePromptInput.focus();
  }

  // Settings > General: the hosts that were allowed, with a button to forget them all. Hidden while there are none.
  function renderCloudConsentRow() {
    const row = document.getElementById('cfg-cloud-consent-row');
    const list = document.getElementById('cfg-cloud-consent-hosts');
    if (!row || !list) return;
    const hosts = cloudConsentHosts();
    row.classList.toggle('hidden', hosts.length === 0);
    list.textContent = hosts.join(', ');
  }

  function setInlinePromptSetupState(needed) {
    if (inlinePromptSetup) inlinePromptSetup.classList.toggle('hidden', !needed);
    if (btnInlinePromptSend) btnInlinePromptSend.disabled = !!needed;
  }

  // The one-time model choice (first_run.js; docs/design/first-run.md, UX review A2): the first time the bar opens while no
  // text model is set up yet and no choice was made, it offers: install syki-lite, connect Ollama, use a cloud key, or later.
  // Clicking "Later" dismisses for the current session only; general.aiChoiceMade is persisted once the user saves a configured
  // model in Settings or runs an Ask AI query.
  let aiChoiceDismissedForSession = false;

  function aiChoiceNeeded() {
    if (aiChoiceDismissedForSession) return false;
    if (window.FirstRun) return !!window.FirstRun.shouldOfferAiChoice(config.general, config.text);
    if (config.general && config.general.aiChoiceMade) return false;
    const tcfg = config.text || {};
    return !String(tcfg.baseUrl || '').trim() && !String(tcfg.model || '').trim() && !String(tcfg.apiKey || '').trim();
  }

  function setInlinePromptChoiceState(on) {
    if (inlinePromptChoice) inlinePromptChoice.classList.toggle('hidden', !on);
  }

  // Persist general.aiChoiceMade once the user completes setup or runs an Ask AI query.
  function markAiChoiceMade() {
    aiChoiceDismissedForSession = true;
    setInlinePromptChoiceState(false);
    if (!config.general || config.general.aiChoiceMade === true) return;
    config.general.aiChoiceMade = true;
    savePersistentConfig();
  }

  const LOCAL_OR_UNSET_TEXT_PROVIDERS = new Set(['', 'custom', 'syki-lite', 'ollama', 'lmstudio']);

  // Settings > AI Models with the connection card in view: 'local' scrolls the provider card into view, refreshes the
  // syki-lite box, and focuses #cfg-text-provider; 'cloud' scrolls the same card into view and focuses #cfg-text-provider
  // when a local/unset provider is active or #cfg-api-key when a cloud provider is already selected.
  async function openAiModelsSettings(part) {
    closeAskBarForSettings();
    await openSettings('model');
    const provSel = document.getElementById('cfg-text-provider');
    if (part === 'local' && typeof refreshLiteLocalUi === 'function') {
      refreshLiteLocalUi();
    }
    const anchor = (part === 'local' || part === 'cloud')
      ? ((provSel && provSel.closest && provSel.closest('.ai-frame-card')) || provSel || document.getElementById('cfg-base-url'))
      : document.getElementById('cfg-base-url');
    if (anchor) {
      for (let n = anchor; n; n = n.parentElement) {
        if (n.tagName === 'DETAILS') n.open = true;
      }
      const block = (anchor.classList && anchor.classList.contains('ai-frame-card'))
        ? anchor
        : (anchor.parentElement ? anchor.parentElement : anchor);
      if (typeof block.scrollIntoView === 'function') block.scrollIntoView({ block: 'start' });
    }
    // openSettings() moves focus to its first tab after 50 ms; the field the person asked for gets it after that.
    setTimeout(() => {
      let targetId = 'cfg-base-url';
      if (part === 'local') {
        targetId = 'cfg-text-provider';
      } else if (part === 'cloud') {
        const curProv = provSel ? String(provSel.value || '').trim() : '';
        targetId = LOCAL_OR_UNSET_TEXT_PROVIDERS.has(curProv) ? 'cfg-text-provider' : 'cfg-api-key';
      }
      const field = document.getElementById(targetId);
      if (field) field.focus({ preventScroll: true });
    }, 80);
  }

  // What went wrong with an AI request, in words: { kind, summary, detail }. The raw line (Japanese, multi-line JSON at times)
  // is only the detail.
  // cfg: the model the request went to (config.text unless it was the image reader's).
  function describeLlmFailure(errorText, cfg) {
    // The model answered, with nothing: not a connection or setup problem, so it has no kind of its own to sort into.
    if (errorText === t('llmEmptyAnswer')) return { kind: 'empty', summary: errorText, detail: errorText };
    const info = window.LlmError ? window.LlmError.classify(errorText) : { kind: 'other', status: null };
    const model = cfg || config.text;
    const baseUrl = (model && model.baseUrl) || '';
    const local = window.LlmError ? window.LlmError.isLocal(baseUrl) : true;
    const keys = {
      conn: local ? 'llmErrConnLocal' : 'llmErrConnCloud',
      auth: 'llmErrAuth',
      model: 'llmErrModel',
      timeout: 'llmErrTimeout',
      rate: 'llmErrRate',
      server: 'llmErrServer',
      other: 'llmErrOther'
    };
    const target = (window.LlmError ? window.LlmError.hostOf(baseUrl) : baseUrl) || 'localhost:11434';
    return {
      kind: info.kind,
      summary: t(keys[info.kind] || 'llmErrOther', { target: target, model: (model && model.model) || '', status: info.status || '' }),
      detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(errorText), 300) : String(errorText || '')
    };
  }

  let askErrorShown = false;
  function setInlinePromptError(failure) {
    askErrorShown = !!failure;
    if (!inlinePromptError) return;
    inlinePromptError.classList.toggle('hidden', !failure);
    if (failure) {
      setInlinePromptChoiceState(false); // a failure is shown alone, never next to the one-time choice
      if (inlinePromptErrorText) inlinePromptErrorText.textContent = failure.summary;
      if (inlinePromptErrorDetail) inlinePromptErrorDetail.textContent = failure.detail;
      if (inlinePromptErrorDetails) inlinePromptErrorDetails.open = false;
    }
  }

  // A failed ask / rewrite: the note is already back to how it was. Reopen the bar on the same target with the same
  // instruction so Retry is one press; when the person has moved on (another note, or a new bar is open) say it in a toast.
  // The toast for a failure that cannot reopen the bar (another bar is open, or another note is in front). It says what was asked: the
  // second failure in a row, or one that comes while something else is typed, would otherwise be a message about nobody's request.
  function askFailureToast(f, failure) {
    const what = String(f.instruction || (f.target && f.target.text) || '').replace(/\s+/g, ' ').trim();
    if (!what) return failure.summary;
    return t('askFailedNamed', { request: what.length > 40 ? what.substring(0, 40) + '...' : what, summary: failure.summary });
  }

  function showAskFailure(f) {
    const failure = describeLlmFailure(f.errorText);
    // "The note the person is in" is the one in the focused pane: with the right pane focused, that is not activeTabId (the left one).
    if (f.tabId !== getTabIdForEditor(getActiveEditor()) || isAskBarOpen()) {
      showMessage(askFailureToast(f, failure), 7000, { important: true });
      return true;
    }
    const editor = editorForTab(f.tabId);
    // The note may have moved on while the request waited (another answer landed above the target): the target is found again by its
    // own text, nearest to where it was, so Retry is about the same words. Gone (edited meanwhile): the bar opens on the caret as usual.
    let target = f.target;
    if (editor && target && editor.value.substring(target.start, target.end).trim() !== target.text) {
      const at = target.text ? nearestOccurrence(editor.value, target.text, target.start) : -1;
      target = at === -1 ? null : { kind: target.kind, text: target.text, start: at, end: at + target.text.length };
    }
    const sameText = !!(editor && target);
    openInlinePromptBar(sameText ? { tabId: f.tabId, target: target, mode: f.mode === 'rewrite' ? 'rewrite' : undefined } : {});
    if (!isAskBarOpen()) {
      showMessage(askFailureToast(f, failure), 7000, { important: true });
      return true;
    }
    inlinePromptInput.value = f.instruction || '';
    setInlinePromptError(failure);
    inlinePromptInput.focus();
    const end = inlinePromptInput.value.length;
    try { inlinePromptInput.setSelectionRange(end, end); } catch (e) { /* not a text field in some tests */ }
    return true;
  }

  function closeInlinePromptBar() {
    if (barVoice) barVoice.cancel('ask'); // Esc / closing: the recording and an answer on its way are thrown away
    if (askBarFade) askBarFade.cancel();
    setInlinePromptConsent(false);
    if (inlinePromptBar) inlinePromptBar.classList.add('hidden');
    currentInlinePromptContext = null;
    if (inlinePromptBarA11y) {
      inlinePromptBarA11y.restoreFocus(() => getActiveEditor());
    } else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  async function executeInlinePromptQuery() {
    if (!currentInlinePromptContext) return;
    await ensureFeature('ai');

    const ctx = currentInlinePromptContext;
    const rawInstruction = inlinePromptInput.value.trim();
    let instruction = rawInstruction;
    let isDiagramRoute = false;
    const curTab = getTab(ctx.tabId);
    if (!curTab) {
      closeInlinePromptBar();
      return;
    }

    // Resolve /command: built-in presets or /skill-name command
    const skillMatch = instruction.match(/^[/@]([a-zA-Z0-9_\-]+)(?:\s+([\s\S]*))?$/);
    if (skillMatch) {
      const skillName = skillMatch[1];
      const userPrompt = (skillMatch[2] || '').trim();
      const preset = INLINE_REWRITE_PRESETS.find(p => p.value === '/' + skillName);
      if (preset) {
        instruction = userPrompt ? `${preset.instruction}\n\n【追加指示】: ${userPrompt}` : preset.instruction;
      } else {
        let skillInstruction = '';
        if (window.backend && typeof window.backend.getSkillInstruction === 'function') {
          try {
            skillInstruction = await window.backend.getSkillInstruction(curTab.path || '', skillName);
          } catch (e) {
            console.warn('Skill instruction load failed:', e);
          }
        }
        if (skillInstruction) {
          if (userPrompt) {
            instruction = `【スキル: ${skillName}】\n${skillInstruction}\n\n【指示】:\n${userPrompt}`;
          } else {
            instruction = `【スキル: ${skillName}】\n${skillInstruction}`;
          }
        } else {
          showMessage(`Skill "${skillName}" not found (skills/${skillName}/SKILL.md)`, 4000);
        }
      }
    }

    // Intent Router (Decision Model + UI State + History): fast-route natural language before LLM checks
    if (!ctx.onSubmit && ctx.mode !== 'rewrite' && !skillMatch && rawInstruction && window.IntentRouter) {
      const routerEnabled = !!(config && config.action && config.action.enabled !== false && config.action.intentRouter !== false);
      if (routerEnabled) {
        const uiState = {
          source: (Date.now() - lastInlineBarVoiceAt < 8000) ? 'bar_voice' : 'bar_text',
          hasSelection: !!(ctx.target && ctx.target.kind === 'selection'),
          selectionChars: (ctx.target && ctx.target.text) ? ctx.target.text.length : 0,
          selectionPreview: (ctx.target && ctx.target.kind === 'selection') ? ctx.target.text.slice(0, 60) : '',
          activeFile: curTab.title || '',
          hasEditorContent: !!(curTab.content && curTab.content.trim()),
          rightPane: isSplitMode ? secondaryViewMode : 'closed',
          agentRunning: !!(btnAgentSide && btnAgentSide.classList.contains('has-running'))
        };
        const routed = await window.IntentRouter.routeIntent({
          input: rawInstruction,
          uiState,
          enabled: true,
          queryDecision: queryDecisionModel,
          timeoutMs: 2500,
          stripSecrets: window.SecretStrip ? window.SecretStrip.stripURLSecrets : undefined
        });
        if (routed.route === 'search_semantic') {
          closeInlinePromptBar();
          const wb = ensureSearchWorkbench();
          const canMeaning = !!(config && config.semantic && config.semantic.enabled);
          if (wb) wb.openForRpc({ mode: canMeaning ? 'meaning' : 'exact', query: routed.query || rawInstruction });
          showMessage(t(canMeaning ? 'intentRoutedSearchSemantic' : 'intentRoutedSearchGrep'), 2500);
          return;
        }
        if (routed.route === 'search_grep') {
          closeInlinePromptBar();
          const wb = ensureSearchWorkbench();
          if (wb) wb.openForRpc({ mode: 'exact', query: routed.query || rawInstruction });
          showMessage(t('intentRoutedSearchGrep'), 2500);
          return;
        }
        if (routed.route === 'send_agent') {
          closeInlinePromptBar();
          await openAgentPane();
          const ctrl = ensureAgentController();
          const sent = ctrl && typeof ctrl.sendTextToActive === 'function' ? ctrl.sendTextToActive(rawInstruction) : false;
          showMessage(t(sent ? 'intentRoutedSendAgent' : 'intentRoutedSendAgentNoSession'), 3000);
          return;
        }
        if (routed.route === 'run_cli') {
          closeInlinePromptBar();
          openCommandBar('ai');
          if (cliFilterInput) {
            cliFilterInput.value = rawInstruction;
            if (cliBarFade && cliBarFade.markTyped) cliBarFade.markTyped();
          }
          showMessage(t('intentRoutedRunCli'), 2500);
          generateAiCliCommand();
          return;
        }
        if (routed.route === 'infographic') {
          closeInlinePromptBar();
          showMessage(t('intentRoutedInfographic'), 2500);
          generateImageFromMermaid();
          return;
        }
        if (routed.route === 'edit_note' && ctx.target && ctx.target.kind !== 'note' && ctx.target.kind !== 'none' && ctx.target.text) {
          ctx.mode = 'rewrite';
          showMessage(t('intentRoutedEditNote'), 2200);
        } else if (routed.route === 'diagram') {
          isDiagramRoute = true;
          instruction = `Mermaid図（flowchart / sequenceDiagram / erDiagram 等）で簡潔に図解してください。コードブロック \`\`\`mermaid ... \`\`\` を含めてください。\n\n${rawInstruction}`;
          showMessage(t('intentRoutedDiagram'), 2200);
        }
      }
    }

    if (!ctx.onSubmit && !isLlmConfigured(false)) {
      if (btnInlinePromptSetup) btnInlinePromptSetup.focus();
      return;
    }
    // The offsets the bar took when it opened are only good while the note is as it was then (typing, another answer landing).
    // A bar that only collects a task instruction hands them to its caller, which finds its text again by itself.
    if (!ctx.onSubmit && !refreshAskContext(ctx, curTab)) {
      closeInlinePromptBar();
      showMessage(t('askTargetMoved'), 5000);
      return;
    }
    // Running an Ask AI query retires the one-time setup choice permanently.
    if ((instruction || ctx.target.text) && config.general && config.general.aiChoiceMade !== true) markAiChoiceMade();

    // Collect-only mode: the caller turns the instruction into a task line and runs it.
    if (ctx.onSubmit) {
      if (!instruction) {
        inlinePromptInput.focus();
        return;
      }
      closeInlinePromptBar();
      try {
        ctx.onSubmit(instruction, {
          tabId: ctx.tabId,
          target: ctx.target,
          insertPos: ctx.insertPos,
          recordInstruction: ctx.recordInstruction
        });
      } catch (e) {
        console.warn('Ask bar onSubmit failed:', e);
      }
      return;
    }

    const targetText = ctx.target.text;
    if (!instruction && !targetText) {
      closeInlinePromptBar();
      return;
    }

    // The first request to a cloud host asks once, here in the bar (general.cloudConsent); nothing is written into the note before the answer.
    if (needsCloudConsent()) {
      setInlinePromptConsent(true);
      if (btnInlinePromptConsentAllow) btnInlinePromptConsentAllow.focus();
      return;
    }

    // Rewrite mode (Ctrl+K): replace the target IN PLACE with the answer, the way Alt+C's
    // typo correction does, instead of inserting a new answer below it. openInlinePromptBar
    // already refused to open this mode without real text to rewrite (kind 'note'/'none').
    if (ctx.mode === 'rewrite') {
      // A note with no file keeps the original in the scrap folder; the backend answers asynchronously, so it is asked before the edit starts.
      let rewriteScrapDir = '';
      if (!curTab.path && window.backend && typeof window.backend.getScrapDir === 'function') {
        try { rewriteScrapDir = (await window.backend.getScrapDir()) || ''; } catch (e) { /* no folder: reported when the answer arrives */ }
      }
      closeInlinePromptBar();

      const editor = editorForTab(curTab.id);
      if (!editor) { // the tab isn't on screen: nothing to replace in place - and the person is told, not left with a bar that just closed
        showMessage(t('askTargetMoved'), 5000);
        return;
      }

      const hasJapanese = /[一-龠ぁ-んァ-ヶ]/.test(targetText);
      const isJa = hasJapanese || (config.general && config.general.language === 'ja');
      const effectiveInstruction = instruction || t('rewriteDefaultInstruction');
      const rawPromptPayload = isJa
        ? `以下のテキストを、次の指示に沿って自然に書き直し、書き直した後のテキストのみを出力してください。挨拶・解説・前置き・引用符などは一切含めず、書き直した本文のみを直接出力してください。\n\n【指示】:\n${effectiveInstruction}\n\n【対象テキスト】:\n${targetText}`
        : `Rewrite the following text according to the instruction below. Output ONLY the rewritten text, with no greetings, explanations, or conversational filler.\n\n[Instruction]:\n${effectiveInstruction}\n\n[Text]:\n${targetText}`;
      const routedRewrite = await resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction: effectiveInstruction,
        opKind: 'rewrite',
        promptPayload: rawPromptPayload
      });
      const rewriteSlot = resolveSlotForCfg(routedRewrite.cfg);
      const nerveApplied = await applyNerveRoutingToPrompt({
        op: 'rewrite',
        tabPath: curTab.path || '',
        instruction: effectiveInstruction,
        targetText,
        promptPayload: routedRewrite.prompt,
        explicitSlot: routedRewrite.by === 'syki-decision' ? rewriteSlot : undefined,
        defaultSlot: rewriteSlot,
      });
      const piiRewrite = await preparePromptWithPiiMaskAsync(nerveApplied.promptPayload, routedRewrite.cfg);
      if (piiRewrite.cancelled) {
        return;
      }
      const promptPayload = piiRewrite.prompt;

      const reqId = genReqId('rewrite_');
      const anchorId = `[${uniqueAnchorLabel(curTab.id, t('aiCorrectingAnchor'))}]`;
      // Only the words are replaced: the indentation before them and the line break after them stay in the note.
      const span = trimmedSpan(editor.value, ctx.target.start, ctx.target.end);
      const originalText = editor.value.substring(span.start, span.end);
      // The span holds another request's waiting text: it would go into this request's original, a failure would put it back
      // as plain text and the other answer would then have no place to land (it ended up at the end of the note).
      if (holdsWaitingAnchor(curTab.id, originalText)) {
        showMessage(t('rewriteOverWaiting'), 5000);
        return;
      }
      const baseline = { content: editor.value, dirty: !!curTab.isDirty };
      const preRewriteTitle = (curTab.isAutoTitle && !curTab.path && window.NoteTitle ? window.NoteTitle.deriveTitle(baseline.content) : '') || curTab.title || 'untitled';

      editor.setSelectionRange(span.start, span.end);
      insertTextWithUndo(anchorId, editor);
      curTab.content = editor.value;
      curTab.isDirty = true;
      renderTabs();
      if (editor === editorSecondary) {
        updateSecondaryLineNumbers();
      } else {
        updateLineNumbers();
      }
      updateStatusBar();

      registerPendingLLMRequest(reqId, {
        tabId: curTab.id,
        tabPath: curTab.path || '',
        tabTitle: preRewriteTitle,
        tabEncoding: curTab.encoding || 'UTF-8',
        scrapDir: rewriteScrapDir,
        anchorId: anchorId,
        originalText: originalText,
        instruction: instruction,
        prompt: promptPayload,
        piiMappings: piiRewrite.mappings,
        targetKind: ctx.target.kind,
        baseline: baseline,
        persistRestore: originalText,
        isRewrite: true,
        injectedNerves: nerveApplied.injectedNerves,
        nerveVersion: nerveApplied.nerveVersion,
        slot: nerveApplied.slot,
        onFailure: (errorText) => showAskFailure({
          tabId: curTab.id, mode: 'rewrite', target: { kind: ctx.target.kind, text: originalText, start: span.start, end: span.end }, instruction: instruction, errorText: errorText
        })
      });

      updateLLMIndicator();
      showMessage(t('rewriteInProgress'), 3000);

      if (window.backend && window.backend.queryLLMAsync) {
        window.backend.queryLLMAsync(reqId, promptPayload, JSON.stringify(routedRewrite.cfg));
      } else {
        setTimeout(() => {
          window.__onLLMResult(reqId, targetText, '');
        }, 1500);
      }
      return;
    }

    let finalPrompt = targetText;
    if (instruction && targetText) {
      finalPrompt = `【指示】:\n${instruction}\n\n【対象テキスト】:\n${targetText}`;
    } else if (instruction) {
      finalPrompt = instruction;
    }

    const displayInstruction = rawInstruction || instruction;
    const shortInstruction = displayInstruction ? displayInstruction.substring(0, 20) : (config.general && config.general.language === 'ja' ? '処理中' : 'Processing');
    const anchorLabel = `[${uniqueAnchorLabel(curTab.id, t('aiGeneratingAnchor', { instruction: shortInstruction }))}]`;

    // The answer sits below the target's last line; with no target (blank line) it takes the blank line itself.
    // The anchor carries the surrounding line breaks, so cancelling it restores the note exactly.
    const onOwnLine = ctx.target.kind === 'note' || ctx.target.kind === 'none';
    const anchorText = onOwnLine ? `${anchorLabel}\n` : `\n\n${anchorLabel}\n`;
    const wrapResult = onOwnLine ? (answer) => `${answer}\n` : (answer) => `\n\n${answer}\n`;
    const wrapError = (message) => wrapResult(`[${t('llmError')}${message}]`);

    const editor = editorForTab(curTab.id);
    const baseline = { content: editor ? editor.value : (curTab.content || ''), dirty: !!curTab.isDirty };
    if (editor) {
      const insertPos = Math.min(ctx.insertPos, editor.value.length);
      editor.setSelectionRange(insertPos, insertPos);
      insertTextWithUndo(anchorText, editor);
      curTab.content = editor.value;
    } else {
      const content = curTab.content || '';
      const insertPos = Math.min(ctx.insertPos, content.length);
      curTab.content = content.substring(0, insertPos) + anchorText + content.substring(insertPos);
    }
    curTab.isDirty = true;
    renderTabs();
    if (editor === editorSecondary) {
      updateSecondaryLineNumbers();
    } else if (editor) {
      updateLineNumbers();
    }
    updateStatusBar();
    closeInlinePromptBar();

    const routedAsk = await resolveRoutedTextModelAsync({
      inputText: targetText,
      instruction,
      opKind: isDiagramRoute ? 'mermaid' : 'ask',
      promptPayload: finalPrompt
    });
    const askSlot = resolveSlotForCfg(routedAsk.cfg);
    const nerveAppliedAsk = await applyNerveRoutingToPrompt({
      op: isDiagramRoute ? 'mermaid' : 'ask',
      tabPath: curTab.path || '',
      instruction,
      targetText,
      promptPayload: routedAsk.prompt,
      explicitSlot: routedAsk.by === 'syki-decision' ? askSlot : undefined,
      defaultSlot: askSlot,
    });
    const piiAsk = await preparePromptWithPiiMaskAsync(nerveAppliedAsk.promptPayload, routedAsk.cfg);
    if (piiAsk.cancelled) {
      applyAnchorReplacement(curTab.id, anchorText, '', baseline);
      return;
    }

    const askReqId = startLlmTask({
      tabId: curTab.id,
      prompt: piiAsk.prompt,
      piiMappings: piiAsk.mappings,
      llmCfg: routedAsk.cfg,
      anchorText: anchorText,
      label: instruction || targetText,
      injectedNerves: nerveAppliedAsk.injectedNerves,
      nerveVersion: nerveAppliedAsk.nerveVersion,
      slot: nerveAppliedAsk.slot,
      wrapResult: wrapResult,
      wrapError: wrapError,
      restoreOnError: true,
      baseline: baseline,
      persistRestore: '',
      onFailure: (errorText) => showAskFailure({ tabId: curTab.id, mode: 'ask', target: ctx.target, instruction: instruction, errorText: errorText }),
      onFinish: isDiagramRoute ? (status) => {
        if (status === 'completed' && curTab.id === activeTabId) {
          if (!isPreviewMode && !(isSplitMode && secondaryViewMode === 'preview' && secondaryTabId === curTab.id)) {
            openPreviewToSide(curTab.id);
          } else if (isSplitMode && secondaryViewMode === 'preview') {
            updateSecondaryPane();
          } else if (isPreviewMode) {
            renderPreview();
          }
        }
      } : undefined
    });
  }

  // AI Typo, Mistake & Context Correction (Alt+C / Cmd+Shift+C)
  async function triggerAICorrection() {
    await ensureFeature('ai');
    clearGhostText();
    const curTab = getActiveTab();
    const editor = getActiveEditor();
    if (!curTab || !editor) return;

    let targetText = '';
    let isExplicitSelection = false;
    let start = editor.selectionStart;
    let end = editor.selectionEnd;

    if (end > start) {
      targetText = editor.value.substring(start, end).trim();
      isExplicitSelection = true;
    } else {
      const text = editor.value;
      const prevNewline = text.lastIndexOf('\n', start - 1);
      const nextNewline = text.indexOf('\n', end);
      start = prevNewline === -1 ? 0 : prevNewline + 1;
      end = nextNewline === -1 ? text.length : nextNewline;
      targetText = text.substring(start, end).trim();
    }

    if (!targetText) {
      showMessage(t('aiCorrectionNoText'), 3000);
      return;
    }

    const reqId = genReqId('correct_');
    const anchorId = `[${uniqueAnchorLabel(curTab.id, t('aiCorrectingAnchor'))}]`;
    // Only the words are replaced: the indentation before them and the line break after them stay in the note.
    const span = trimmedSpan(editor.value, start, end);
    const originalText = editor.value.substring(span.start, span.end);
    if (holdsWaitingAnchor(curTab.id, originalText)) { // see the rewrite in executeInlinePromptQuery
      showMessage(t('rewriteOverWaiting'), 5000);
      return;
    }
    const baseline = { content: editor.value, dirty: !!curTab.isDirty };

    editor.setSelectionRange(span.start, span.end);
    insertTextWithUndo(anchorId, editor);

    curTab.content = editor.value;
    curTab.isDirty = true;
    renderTabs();
    if (editor === editorSecondary) {
      updateSecondaryLineNumbers();
    } else {
      updateLineNumbers();
    }
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      originalText: originalText,
      baseline: baseline,
      persistRestore: originalText,
      isCorrection: true
    });

    updateLLMIndicator();
    showMessage(t('aiCorrecting'), 3000);

    const hasJapanese = /[一-龠ぁ-んァ-ヶ]/.test(targetText);
    const isJa = hasJapanese || (config.general && config.general.language === 'ja');

    let promptPayload = '';
    if (isJa) {
      promptPayload = `以下のテキストの誤字・脱字・打ち間違い・変換ミス・文脈エラーを自然に修正し、修正後のテキストのみを出力してください。挨拶・解説・前置き・引用符などは一切含めず、修正後の本文のみを直接出力してください。\n\n【対象テキスト】:\n${targetText}`;
    } else {
      promptPayload = `Fix all typos, spelling errors, grammar mistakes, and accidental keystrokes in the following text. Output ONLY the corrected text without any greetings, explanations, markdown quotes, or conversational filler.\n\n[Text]:\n${targetText}`;
    }

    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction: '',
        opKind: 'correction',
        promptPayload
      }).then((routed) => {
        dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg);
      }).catch(() => {
        dispatchProtectedQueryLLM(reqId, promptPayload, config.text);
      });
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, targetText, '');
      }, 1500);
    }
  }

  // Enter that confirms an IME conversion (Safari reports it as a plain Enter with keyCode 229) must not submit.
  function isImeComposingKey(e) {
    return !!(e && (e.isComposing || e.keyCode === 229));
  }

  const inlinePromptBarA11y = (window.A11y && typeof window.A11y.bindFloatingBar === 'function' && inlinePromptBar)
    ? window.A11y.bindFloatingBar(inlinePromptBar, {
        isOpen: isAskBarOpen,
        onToggleMode: toggleInlinePromptMode,
        onClose: closeInlinePromptBar
      })
    : null;

  if (inlinePromptBadge) {
    inlinePromptBadge.addEventListener('click', () => {
      toggleInlinePromptMode();
    });
  }

  if (inlinePromptInput) {
    inlinePromptInput.addEventListener('input', () => { if (askErrorShown) setInlinePromptError(null); });
    inlinePromptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        executeInlinePromptQuery();
      } else if (!inlinePromptBarA11y && e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        // One Esc closes one thing: the window's Esc chain would otherwise go on to the next open panel (and drop what is typed there).
        e.stopPropagation();
        closeInlinePromptBar();
      }
    });
  }
  if (btnInlinePromptSend) btnInlinePromptSend.onclick = executeInlinePromptQuery;
  if (btnInlinePromptSetup) {
    // Same as the choice's buttons: the field to fill in gets the focus (it used to stay on the General tab of a window showing AI Models)
    btnInlinePromptSetup.onclick = () => openAiModelsSettings('text');
  }
  if (btnInlinePromptRetry) btnInlinePromptRetry.onclick = executeInlinePromptQuery;
  if (btnInlinePromptConsentAllow) {
    btnInlinePromptConsentAllow.onclick = allowCloudConsent;
    // Enter held down from the request that raised the question keeps repeating into the focused button: a repeat never answers it.
    btnInlinePromptConsentAllow.addEventListener('keydown', (e) => { if (e.repeat) e.preventDefault(); });
  }
  if (btnInlinePromptConsentCancel) btnInlinePromptConsentCancel.onclick = declineCloudConsent;
  if (btnInlinePromptErrorSettings) {
    btnInlinePromptErrorSettings.onclick = () => {
      closeAskBarForSettings();
      openSettings('model');
    };
  }
  if (btnInlinePromptClose) btnInlinePromptClose.onclick = closeInlinePromptBar;
  const btnAiChoiceLite = document.getElementById('btn-ai-choice-lite');
  const btnAiChoiceLocal = document.getElementById('btn-ai-choice-local');
  const btnAiChoiceCloud = document.getElementById('btn-ai-choice-cloud');
  const btnAiChoiceLater = document.getElementById('btn-ai-choice-later');
  const btnAiChoiceLiteCancel = document.getElementById('btn-ai-choice-lite-cancel');
  const inlinePromptChoiceActions = document.getElementById('inline-prompt-choice-actions');
  const inlinePromptLiteProgress = document.getElementById('inline-prompt-lite-progress');
  const inlinePromptLiteStatus = document.getElementById('inline-prompt-lite-status');
  const inlinePromptLiteBar = document.getElementById('inline-prompt-lite-bar');

  function setInlineLiteInstallUi(opts) {
    const o = opts || {};
    const active = !!o.active;
    if (inlinePromptChoiceActions) inlinePromptChoiceActions.classList.toggle('hidden', active);
    if (inlinePromptLiteProgress) inlinePromptLiteProgress.classList.toggle('hidden', !active && !o.statusText);
    if (inlinePromptLiteStatus && typeof o.statusText === 'string') {
      inlinePromptLiteStatus.textContent = o.statusText;
    }
    if (inlinePromptLiteBar) {
      inlinePromptLiteBar.classList.toggle('hidden', !active);
      if (typeof o.pct === 'number') inlinePromptLiteBar.value = o.pct;
    }
    if (btnAiChoiceLiteCancel) btnAiChoiceLiteCancel.classList.toggle('hidden', !active);
  }

  if (btnAiChoiceLite) {
    btnAiChoiceLite.onclick = async () => {
      const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
      if (preset) {
        if (!config.text) config.text = {};
        config.text.baseUrl = preset.baseUrl;
        config.text.model = preset.defaultModel;
        config.text.apiKey = '';
      }
      if (!config.general) config.general = {};
      config.general.aiChoiceMade = true;
      savePersistentConfig();
      const model = (preset && preset.defaultModel) || 'syki-lite-v5';
      if (window.backend && window.backend.installLiteAsync) {
        liteInstallReqId = 'lite_' + Date.now();
        liteDownloading = true;
        liteInstallFromAskBar = true;
        setInlinePromptSetupState(false);
        setInlinePromptChoiceState(true);
        if (btnInlinePromptSend) btnInlinePromptSend.disabled = true;
        setInlineLiteInstallUi({ active: true, pct: 0, statusText: t('aiChoiceLitePreparing', { model }) });
        await window.backend.installLiteAsync(liteInstallReqId, model, '');
      } else {
        setInlinePromptChoiceState(false);
        setInlinePromptSetupState(false);
        refreshStatusAI();
        updateAskDestination(true);
        if (btnInlinePromptSend) btnInlinePromptSend.disabled = false;
        if (inlinePromptInput) inlinePromptInput.focus();
      }
    };
  }
  if (btnAiChoiceLiteCancel) {
    btnAiChoiceLiteCancel.onclick = async () => {
      if (window.backend && window.backend.cancelLiteInstall) {
        await window.backend.cancelLiteInstall();
      }
    };
  }
  if (btnAiChoiceLocal) btnAiChoiceLocal.onclick = () => { openAiModelsSettings('local'); };
  if (btnAiChoiceCloud) btnAiChoiceCloud.onclick = () => { openAiModelsSettings('cloud'); };
  if (btnAiChoiceLater) {
    btnAiChoiceLater.onclick = () => {
      aiChoiceDismissedForSession = true;
      setInlinePromptChoiceState(false);
      if (inlinePromptInput) inlinePromptInput.focus();
    };
  }

  // --- Command bar (Ctrl+E): a shell filter over the selection, or AI that writes the command ---
  const CLI_PRESET_SNIPPETS = [
    { value: 'sort', label: '行を昇順ソート (Sort ascending)' },
    { value: 'sort -r', label: '行を降順ソート (Sort descending)' },
    { value: 'sort -u', label: '重複行を排除してソート (Sort unique)' },
    { value: 'uniq', label: '連続する重複行を排除 (Remove repeated adjacent lines)' },
    { value: 'jq .', label: 'JSON整形・インデント (Pretty-print JSON)' },
    { value: 'jq -c .', label: 'JSONを1行に圧縮 (Minify JSON)' },
    { value: 'tr a-z A-Z', label: '大文字に変換 (Convert to uppercase)' },
    { value: 'tr A-Z a-z', label: '小文字に変換 (Convert to lowercase)' },
    { value: 'wc -l', label: '行数をカウント (Count lines)' },
    { value: 'wc -w', label: '単語数をカウント (Count words)' },
    { value: 'base64 -d', label: 'Base64デコード (Decode base64)' },
    { value: 'base64', label: 'Base64エンコード (Encode base64)' },
    { value: 'npx prettier --parser markdown', label: 'Markdown整形 (Prettier format)' },
    { value: 'duckdb -box', label: 'SQL実行: DuckDB 表形式 (DuckDB query)' },
    { value: 'sqlite3 -header -column', label: 'SQL実行: SQLite 表形式 (SQLite query)' },
    { value: 'psql -f -', label: 'SQL実行: PostgreSQL (psql execute stdin)' },
    { value: 'mysql -t', label: 'SQL実行: MySQL 表形式 (MySQL execute stdin)' }
  ];

  // The fixed filters above are labelled "日本語 (English)". A Japanese UI keeps both halves; an English UI shows only the English one.
  function cliPresetLabel(label) {
    if (((config.general && config.general.language) || 'en') === 'ja') return label;
    const m = /\(([^()]*)\)\s*$/.exec(label);
    return m ? m[1] : label;
  }

  function cliPresetSnippets() {
    return CLI_PRESET_SNIPPETS.map((p) => ({ value: p.value, label: cliPresetLabel(p.label) }));
  }

  // 'win' / 'unix': which variant of a command snippet suits the shell the bar runs commands through.
  function currentCommandOs() {
    const os = String((platformCapabilities && platformCapabilities.os) || '').toLowerCase();
    if (os === 'windows' || os === 'win32') return 'win';
    if (os === 'darwin' || os === 'linux') return 'unix';
    if (isMac) return 'unix';
    return (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent || '')) ? 'win' : 'unix';
  }

  function refreshCommandUserSnippets() {}

  function commandPresetItems() {
    return cliPresetSnippets();
  }

  function refreshCliSnippetsDatalist() {
    const datalist = document.getElementById('cli-snippets');
    if (!datalist) return;
    datalist.innerHTML = '';

    let history = [];
    try {
      const saved = localStorage.getItem('syki_cli_history');
      if (saved) history = JSON.parse(saved);
    } catch (e) {}

    const seen = new Set();

    // 1. Add recent history first
    if (Array.isArray(history)) {
      history.forEach(cmd => {
        if (!cmd || seen.has(cmd)) return;
        seen.add(cmd);
        const opt = document.createElement('option');
        opt.value = cmd;
        opt.label = `${t('cliHistoryPrefix')} ${cmd}`;
        datalist.appendChild(opt);
      });
    }

    // 2. Add preset snippets
    commandPresetItems().forEach(snip => {
      if (seen.has(snip.value)) return;
      seen.add(snip.value);
      const opt = document.createElement('option');
      opt.value = snip.value;
      opt.label = snip.label;
      datalist.appendChild(opt);
    });
  }

  let isAiCliMode = false;
  let isAiCliGenerating = false;
  let activeAiCliGenReqId = null;
  // What the badge says about the text now in the input: 'blocked' / 'warn' (the safety check) or 'error' (the run failed). The
  // verdict is about that text only, so the next edit takes it away.
  let cliBadgeVerdict = '';
  window.__aiCliGenCallbacks = new Map();

  window.__onCliCommandGenerated = function(reqID, cleanCmd, errStr, valResult) {
    if (window.__aiCliGenCallbacks && window.__aiCliGenCallbacks.has(reqID)) {
      const cb = window.__aiCliGenCallbacks.get(reqID);
      window.__aiCliGenCallbacks.delete(reqID);
      cb(cleanCmd, errStr, valResult);
    }
  };

  function updateCliFilterBarModeUI() {
    if (cliFilterBadge) {
      const busy = !!(isAiCliGenerating || isCliFilterRunning);
      let visibleLabel = '';
      if (isAiCliGenerating) {
        visibleLabel = t('aiCliThinking') || 'Thinking...';
        cliFilterBadge.innerHTML = '<span class="cli-spinner cli-spinner-sm"></span>' + visibleLabel;
        cliFilterBadge.style.color = 'var(--accent-label)';
      } else if (isCliFilterRunning) {
        visibleLabel = t('cliRunningShort') || 'Running...';
        cliFilterBadge.innerHTML = '<span class="cli-spinner cli-spinner-sm"></span>' + visibleLabel;
        cliFilterBadge.style.color = 'var(--text-warn-orange)';
      } else if (cliBadgeVerdict) {
        visibleLabel = t({ blocked: 'cliBadgeBlocked', warn: 'cliBadgeWarn', error: 'cliBadgeError' }[cliBadgeVerdict]);
        cliFilterBadge.textContent = visibleLabel;
        cliFilterBadge.style.color = cliBadgeVerdict === 'warn' ? 'var(--text-warn-orange)' : 'var(--text-danger-badge)';
      } else if (isAiCliMode) {
        visibleLabel = t('aiCliFilterBadge') || 'AI CLI';
        cliFilterBadge.textContent = visibleLabel;
        cliFilterBadge.style.color = 'var(--accent-label)';
      } else {
        visibleLabel = t('cliFilterBadge') || 'CLI';
        cliFilterBadge.textContent = visibleLabel;
        cliFilterBadge.style.color = 'var(--accent-label)';
      }
      cliFilterBadge.disabled = busy;
      cliFilterBadge.setAttribute('aria-pressed', isAiCliMode ? 'true' : 'false');
      const badgeHint = t('commandBarBadgeHint');
      cliFilterBadge.title = badgeHint;
      cliFilterBadge.setAttribute('aria-label', busy ? visibleLabel : (visibleLabel + ', ' + badgeHint));
    }
    if (cliFilterInput) {
      if (isAiCliMode) {
        cliFilterInput.placeholder = t('aiCliFilterPlaceholder');
        cliFilterInput.removeAttribute('list');
      } else {
        cliFilterInput.placeholder = t('cliFilterPlaceholder');
        cliFilterInput.setAttribute('list', 'cli-snippets');
      }
    }
    if (btnCliFilterSend) {
      if (isAiCliGenerating) {
        btnCliFilterSend.innerHTML = '<span class="cli-spinner"></span>';
        btnCliFilterSend.title = t('aiCliThinking') || 'Thinking...';
        btnCliFilterSend.disabled = true;
      } else if (isCliFilterRunning) {
        btnCliFilterSend.innerHTML = '<span class="cli-spinner"></span>';
        btnCliFilterSend.title = t('cliRunningShort') || 'Running...';
        btnCliFilterSend.disabled = true;
      } else if (isAiCliMode) {
        btnCliFilterSend.textContent = t('btnGenCli') || 'Generate';
        btnCliFilterSend.title = t('tipGenerateEnter');
        btnCliFilterSend.disabled = false;
      } else {
        btnCliFilterSend.textContent = t('btnRunCli') || 'Run';
        btnCliFilterSend.title = t('tipRunEnter');
        btnCliFilterSend.disabled = false;
      }
    }
  }

  // The mode the bar opens in is the one the user last picked (badge click, Tab, or opening a mode explicitly);
  // the switch back to manual after an AI command was generated is automatic and is not remembered.
  const COMMAND_BAR_MODE_KEY = 'syki_cmdbar_mode';

  function readCommandBarMode() {
    try {
      return localStorage.getItem(COMMAND_BAR_MODE_KEY) === 'ai' ? 'ai' : 'cli';
    } catch (e) {
      return 'cli';
    }
  }

  function setCliMode(aiMode, remember) {
    isAiCliMode = !!aiMode;
    // the manual mode takes a command, typed: a recording of the AI mode is thrown away and the voice button goes
    if (barVoice) { if (!isAiCliMode) barVoice.cancel('cmd'); barVoice.refresh(); }
    updateCliFilterBarModeUI();
    if (remember) {
      try {
        localStorage.setItem(COMMAND_BAR_MODE_KEY, isAiCliMode ? 'ai' : 'cli');
      } catch (e) {}
    }
  }

  // The preset list belongs to the manual mode: rebuilt whenever that mode is shown.
  function refreshCommandPresets() {
    refreshCliSnippetsDatalist();
    refreshCommandUserSnippets();
  }

  // Badge click and Alt+M: switch between the manual and the AI mode (ignored while a command runs or is generated).
  function toggleCommandBarMode(e) {
    if (isCliFilterRunning || isAiCliGenerating) return;
    cliBadgeVerdict = '';
    setCliMode(!isAiCliMode, true);
    if (!isAiCliMode) refreshCommandPresets();
    if (e && e.type === 'click' && e.detail > 0 && cliFilterInput) cliFilterInput.focus();
  }

  if (cliFilterBadge) {
    cliFilterBadge.addEventListener('click', toggleCommandBarMode);
  }

  function updateCliFilterPreview(cmdText) {
    if (!cliFilterPreview) return;
    const text = (cmdText !== undefined ? cmdText : (cliFilterInput ? cliFilterInput.value : '')).trim();
    if (text) {
      cliFilterPreview.textContent = text;
      if (cliFilterInput) cliFilterInput.title = text;
    } else {
      cliFilterPreview.textContent = '';
      if (cliFilterInput) cliFilterInput.removeAttribute('title');
    }
  }

  function toggleCliFilterPreview() {
    if (!cliFilterPreview) return;
    const isHidden = cliFilterPreview.classList.contains('hidden');
    if (isHidden) {
      updateCliFilterPreview();
      cliFilterPreview.classList.remove('hidden');
    } else {
      cliFilterPreview.classList.add('hidden');
    }
    const ed = getActiveEditor();
    if (ed) positionCliBar(ed);
  }

  function positionCliBar(editor) {
    dockPanelBar(cliFilterBar, editor, editor ? editor.selectionEnd : 0);
  }

  // mode: 'cli' (manual command), 'ai' (AI writes the command) or nothing = the mode the user last picked.
  function openCommandBar(mode) {
    clearGhostText();
    if (!cliFilterBar) return;

    const editor = getActiveEditor();
    if (!editor) return;

    const wantAi = (mode === 'ai' || mode === 'cli') ? mode === 'ai' : readCommandBarMode() === 'ai';

    // Already open: keep what was typed, follow an explicitly requested mode, and bring the caret back.
    if (!cliFilterBar.classList.contains('hidden')) {
      if ((mode === 'ai' || mode === 'cli') && wantAi !== isAiCliMode && !isCliFilterRunning && !isAiCliGenerating) {
        setCliMode(wantAi, true);
        if (!wantAi) refreshCommandPresets();
      }
      if (cliFilterInput) cliFilterInput.focus();
      return;
    }

    // An ask / rewrite bar with text, a failure or a question in it stays (docs/design/panel-template.md); an empty one makes room.
    if (isAskBarOpen()) {
      if (askBarHoldsText()) {
        showMessage(t('askBarHasText'), 4000);
        inlinePromptInput.focus();
        return;
      }
      closeInlinePromptBar();
    }
    if (!findReplaceBar.classList.contains('hidden')) {
      closeFindBar();
    }

    cliBadgeVerdict = ''; // a bar that opens empty has nothing to say yet
    setCliMode(wantAi, true);
    if (cliFilterPreview) {
      cliFilterPreview.classList.add('hidden');
      cliFilterPreview.textContent = '';
    }
    if (cliBarFade) cliBarFade.reset();
    if (cliFilterBarA11y) cliFilterBarA11y.rememberOpener();
    cliFilterBar.classList.remove('hidden');
    if (barVoice) barVoice.refresh();
    if (cliFilterInput) {
      cliFilterInput.removeAttribute('title');
      cliFilterInput.value = '';
    }

    let selected = '';
    if (wantAi) {
      // If text is selected in the editor, preload it as the request
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      selected = (start !== end) ? editor.value.substring(start, end).trim() : '';
      if (cliFilterInput) cliFilterInput.value = selected;
    } else {
      refreshCommandPresets();
    }

    positionCliBar(editor);
    if (cliFilterInput) {
      cliFilterInput.focus();
      if (selected) cliFilterInput.select();
    }
  }

  let activeCliReqId = null;
  let isCliFilterRunning = false;
  window.__cliCallbacks = new Map();

  window.__onCliFilterResult = function(reqID, result, errStr) {
    if (window.__cliCallbacks && window.__cliCallbacks.has(reqID)) {
      const cb = window.__cliCallbacks.get(reqID);
      window.__cliCallbacks.delete(reqID);
      cb(result, errStr);
    }
  };

  function resetCliFilterUI() {
    isCliFilterRunning = false;
    isAiCliGenerating = false;
    activeCliReqId = null;
    activeAiCliGenReqId = null;
    updateCliFilterBarModeUI();
    if (cliFilterInput) {
      cliFilterInput.disabled = false;
    }
  }

  function cancelActiveCliFilter() {
    if (isCliFilterRunning && activeCliReqId) {
      // Forget the request: the host still answers a cancelled command ("cancelled by user", exit 130), and that late answer must not
      // open an error tab or take the bar over (it may by then be running another command). cancelCommandTask does the same.
      if (window.__cliCallbacks) window.__cliCallbacks.delete(activeCliReqId);
      if (window.backend && window.backend.cancelCommandFilter) {
        try {
          window.backend.cancelCommandFilter(activeCliReqId);
        } catch (e) {}
      }
      showMessage(t('cliCancelled'), 2000);
    }
    resetCliFilterUI();
  }

  // Ctrl+E: same as the ask bar; a running or generating command keeps it open.
  const cliBarFade = window.PanelFade && cliFilterBar ? window.PanelFade.create(cliFilterBar, {
    isOpen: () => !cliFilterBar.classList.contains('hidden'),
    close: () => closeCliFilterBar(),
    getValue: () => (cliFilterInput ? cliFilterInput.value : ''),
    isBusy: () => isCliFilterRunning || isAiCliGenerating || !!(barVoice && barVoice.busy('cmd')),
    refocus: () => { if (cliFilterInput && !cliFilterInput.disabled) cliFilterInput.focus(); }
  }) : null;

  let voiceModulesInitialized = false;
  let pendingEarlyVoiceAfterDefer = false;
  function ensureVoiceModules() {
    if (voiceModulesInitialized) return;
    if (!window.BarVoice && !window.VoiceInput) return;
    voiceModulesInitialized = true;
    if (window.BarVoice) {
      barVoice = window.BarVoice.create({
        document: document, window: window, navigator: navigator, VoiceInput: window.VoiceInput,
        getConfig: () => config, getBackend: () => window.backend, t: (key, params) => t(key, params)
      });
      if (inlinePromptInput && inlinePromptBar) {
        barVoice.attach('ask', {
          input: inlinePromptInput, row: inlinePromptBar.querySelector('.inline-prompt-row'), send: btnInlinePromptSend,
          onText: () => { lastInlineBarVoiceAt = Date.now(); if (askBarFade && askBarFade.markTyped) askBarFade.markTyped(); }
        });
      }
      if (cliFilterInput && cliFilterBar) {
        barVoice.attach('cmd', {
          input: cliFilterInput, row: cliFilterBar.querySelector('.inline-prompt-row'), send: btnCliFilterSend,
          available: () => isAiCliMode, // the manual mode takes a command: exact input, typed
          onText: () => { if (cliBarFade && cliBarFade.markTyped) cliBarFade.markTyped(); }
        });
      }
      window.__barVoiceHandle = (reqId, text, err) => barVoice.handleResult(reqId, text, err);
      window.__barVoiceBusy = () => barVoice.busy();
    }
    if (window.VoiceInput && window.VoiceInput.onStateChange) {
      window.VoiceInput.onStateChange((recording) => {
        if (btnVoiceInput) btnVoiceInput.classList.toggle('active', !!recording);
      });
    }
    if (pendingEarlyVoiceAfterDefer && window.VoiceInput) {
      pendingEarlyVoiceAfterDefer = false;
      setTimeout(() => { if (window.VoiceInput) window.VoiceInput.toggle(); }, 0);
    }
  }
  ensureVoiceModules();

  async function triggerVoiceToggle(opts) {
    try {
      await ensureFeature('voice');
      ensureVoiceModules();
      if (opts && opts.barId && barVoice) {
        barVoice.toggle(opts.barId);
        return;
      }
      if (window.VoiceInput) {
        if (opts && opts.raw) window.VoiceInput.toggle({ raw: true });
        else window.VoiceInput.toggle();
      }
    } catch (err) {
      console.warn('Voice feature load failed:', err);
    }
  }


  function closeCliFilterBar() {
    if (cliBarFade) cliBarFade.cancel();
    if (isCliFilterRunning) {
      cancelActiveCliFilter();
    }
    // A command the AI is still writing is dropped as well. Left alone, the bar the person opens next would still say "Thinking...",
    // with its input disabled, and the answer that comes late would be put into it whatever they had typed meanwhile.
    if (isAiCliGenerating) {
      if (activeAiCliGenReqId && window.__aiCliGenCallbacks) window.__aiCliGenCallbacks.delete(activeAiCliGenReqId);
      resetCliFilterUI();
    }
    if (barVoice) barVoice.cancel('cmd');
    if (cliFilterBar) cliFilterBar.classList.add('hidden');
    if (cliFilterPreview) {
      cliFilterPreview.classList.add('hidden');
      cliFilterPreview.textContent = '';
    }
    if (cliFilterBarA11y) {
      cliFilterBarA11y.restoreFocus(() => getActiveEditor());
    } else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  // An API key belongs to the provider that issued it. A settings group with no key of its own may borrow another group's only
  // when that group points at the same host as `baseUrl`, so no key reaches a host its owner never chose (a Gemini key to a
  // self-hosted server, an OpenAI key to OpenRouter). groups: [{ baseUrl, apiKey }] in order of preference. '' when none
  // qualifies, so the caller's "key not set" message applies.
  function borrowedApiKey(baseUrl, groups) {
    const hostOf = (u) => (window.LlmError ? window.LlmError.hostOf(u) : String(u || '').trim().toLowerCase());
    const host = hostOf(baseUrl);
    for (const g of groups) {
      if (g && g.apiKey && hostOf(g.baseUrl) === host) return g.apiKey;
    }
    return '';
  }

  async function generateAiCliCommand() {
    if (isAiCliGenerating) return;
    if (!cliFilterInput) return;
    const promptText = (cliFilterInput.value || '').trim();
    if (!promptText) {
      closeCliFilterBar();
      return;
    }

    isAiCliGenerating = true;
    updateCliFilterBarModeUI();
    if (cliFilterInput) cliFilterInput.disabled = true;

    const reqID = genReqId('aicli_');
    activeAiCliGenReqId = reqID;

    showMessage(t('aiCliGenerating'), 4000);

    try {
      if (!window.backend || !window.backend.generateCliCommandAsync) {
        throw new Error("AI CLI generation is only available in native desktop mode.");
      }

      // Gather active file and path context for command generation
      const activeTab = getActiveTab();
      const activeFilePath = (activeTab && activeTab.path) || '';
      let activeFileDir = '';
      let activeFileName = '';
      if (activeFilePath) {
        const lastSlash = Math.max(activeFilePath.lastIndexOf('/'), activeFilePath.lastIndexOf('\\'));
        if (lastSlash !== -1) {
          activeFileDir = activeFilePath.substring(0, lastSlash);
          activeFileName = activeFilePath.substring(lastSlash + 1);
        } else {
          activeFileName = activeFilePath;
        }
      }

      const contextMeta = {
        filePath: activeFilePath,
        fileDir: activeFileDir,
        fileName: activeFileName
      };

      const genRes = await new Promise((resolve, reject) => {
        window.__aiCliGenCallbacks.set(reqID, (cmd, errStr, valResult) => {
          if (errStr && !cmd) {
            reject(new Error(errStr));
          } else {
            resolve({ cmd, valResult });
          }
        });

        const cliBaseUrl = (config.cli && config.cli.baseUrl) || config.text.baseUrl || 'http://localhost:11434';
        const effectiveCliConfig = {
          baseUrl: cliBaseUrl,
          model: (config.cli && config.cli.model) || config.text.model || 'qwen2.5:latest',
          // The text model's key goes along only while the command model talks to the same host as the text model.
          apiKey: (config.cli && config.cli.apiKey) || borrowedApiKey(cliBaseUrl, [{ baseUrl: config.text.baseUrl || 'http://localhost:11434', apiKey: config.text.apiKey }]),
          systemPrompt: (config.cli && config.cli.systemPrompt) || ''
        };
        preparePromptWithPiiMaskAsync(promptText, effectiveCliConfig).then((piiCli) => {
          if (piiCli && piiCli.cancelled) {
            window.__aiCliGenCallbacks.delete(reqID);
            reject(new Error('送信がキャンセルされました（PII保護）'));
            return;
          }
          const origCb = window.__aiCliGenCallbacks.get(reqID);
          if (origCb && piiCli && piiCli.mappings && piiCli.mappings.length > 0 && window.PiiMasker) {
            window.__aiCliGenCallbacks.set(reqID, (cmd, errStr, valResult) => {
              const restoredCmd = cmd ? window.PiiMasker.unmaskText(cmd, piiCli.mappings) : cmd;
              origCb(restoredCmd, errStr, valResult);
            });
          }
          window.backend.generateCliCommandAsync(reqID, piiCli ? piiCli.prompt : promptText, JSON.stringify(effectiveCliConfig), JSON.stringify(contextMeta));
        }).catch((err) => {
          window.__aiCliGenCallbacks.delete(reqID);
          reject(err);
        });
      });

      let cleanCmd = (genRes.cmd || '').trim();
      // Defensive client-side strip for shell wrappers or language headers
      cleanCmd = cleanCmd.replace(/^(?:powershell|pwsh|cmd|bash|sh|zsh|shell|terminal):?\r?\n+/i, '');
      cleanCmd = cleanCmd.replace(/^(?:powershell|pwsh|bash|sh)\s+([^-/].*)$/i, '$1');

      const valResult = genRes.valResult || { isSafe: true };

      // If command has newlines, format safely with semicolon separator for single-line input
      const singleLineCmd = cleanCmd.includes('\n')
        ? cleanCmd.split(/\r?\n/).map(s => s.trim()).filter(Boolean).join('; ')
        : cleanCmd;

      isAiCliGenerating = false;
      if (cliFilterInput) {
        cliFilterInput.disabled = false;
        cliFilterInput.value = singleLineCmd;
        cliFilterInput.title = cleanCmd;
      }
      updateCliFilterPreview(cleanCmd);

      // If blocked by security policy, alert and refuse to execute
      if (valResult.isBlocked) {
        cliBadgeVerdict = 'blocked';
        setCliMode(false);
        showMessage(t('cliBlockedError', { reason: goErr(valResult.reason) }), 6000, { important: true });
        if (cliFilterInput) {
          cliFilterInput.focus();
          cliFilterInput.scrollLeft = 0;
        }
        return;
      }

      // Switch back to normal CLI mode so user can inspect and press Enter to execute!
      cliBadgeVerdict = valResult.isWarning ? 'warn' : '';
      setCliMode(false);

      if (valResult.isWarning) {
        showMessage(goErr(valResult.reason), 5000);
      } else {
        showMessage(t('aiCliGenerated'), 4000);
      }

      // Auto-show preview if command has multiple lines or is long
      if (cliFilterPreview && (cleanCmd.includes('\n') || cleanCmd.length > 70)) {
        cliFilterPreview.classList.remove('hidden');
      }

      const activeEd = getActiveEditor();
      if (activeEd) positionCliBar(activeEd);

      if (cliFilterInput) {
        cliFilterInput.focus();
        cliFilterInput.scrollLeft = 0; // Ensure start of command is visible
        cliFilterInput.setSelectionRange(0, cleanCmd.length, 'backward');
      }
    } catch (e) {
      resetCliFilterUI();
      showMessage(t('cliError', { err: e.message || String(e) }), 5000, { important: true });
      if (cliFilterInput) {
        cliFilterInput.focus();
      }
    }
  }

  // Where a command's output goes when it is put into the note: on the lines below the text it was run on (the default; that
  // text stays) or over that text (the classic filter). Settings -> Agent -> Commands.
  function cliResultPlacement() {
    return (config.cli && config.cli.resultPlacement === 'replace') ? 'replace' : 'below';
  }

  // True when a command gave back the very text it was run on (sort on sorted lines, cat, jq . on tidy JSON ...), line breaks and
  // trailing white space aside. Below the input that would only be a second copy of it, so nothing is put there.
  function isCliOutputSameAsInput(input, output) {
    const norm = (s) => String(s || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    const text = norm(input);
    return text !== '' && text === norm(output);
  }

  // Puts `output` on a new line below the last line of the input (which ends at `endOfInput`); false when there is nothing to put.
  function insertCliOutputBelow(editor, endOfInput, output) {
    const body = String(output || '').replace(/[\r\n]+$/, '');
    if (!body) return false;
    const text = editor.value;
    let from = Math.min(endOfInput, text.length);
    if (from > 0 && text.charAt(from - 1) === '\n') from -= 1; // a selection that took its last line break with it
    const nl = text.indexOf('\n', from);
    const pos = nl === -1 ? text.length : nl;
    editor.focus();
    editor.setSelectionRange(pos, pos);
    insertTextWithUndo('\n' + body, editor);
    // Mark the rows the output went into (not the line break that starts them: it is skipped by the band).
    flashGhostDiff(editor, pos, pos + Math.max(0, editor.value.length - text.length));
    return true;
  }

  // Replaces [start, end) with a command's output as one undo step and marks the rows it went into.
  function replaceWithCliOutput(editor, start, end, output) {
    const before = editor.value.length;
    editor.setSelectionRange(start, end);
    insertTextWithUndo(output, editor);
    flashGhostDiff(editor, start, start + Math.max(0, editor.value.length - before + (end - start)));
  }

  async function executeCliFilter() {
    if (isAiCliMode) {
      // In AI mode, Enter generates the command
      return generateAiCliCommand();
    }

    if (isCliFilterRunning) return; // Prevent double-triggering
    if (!cliFilterInput) return;
    const cmdStr = (cliFilterInput.value || '').trim();
    if (!cmdStr) {
      closeCliFilterBar();
      return;
    }

    // Direct CLI execution for syki (Ctrl+E).
    cliBadgeVerdict = '';
    isCliFilterRunning = true;
    updateCliFilterBarModeUI();

    let editor = getActiveEditor();
    if (!editor) {
      resetCliFilterUI();
      return;
    }
    // The primary pane's textarea shows every note in turn (selectTab swaps its text), so this element cannot say whose text the
    // offsets below belong to. Remember the note; the output is only put into it while it is still on screen (see below).
    const originTabId = getTabIdForEditor(editor);

    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const isSelection = start !== end;
    const inputContent = isSelection ? val.substring(start, end) : val;

    isCliFilterRunning = true;
    updateCliFilterBarModeUI();
    if (cliFilterInput) {
      cliFilterInput.disabled = true;
    }

    const reqID = genReqId('cli_');
    activeCliReqId = reqID;

    showMessage(t('cliRunning', { cmd: cmdStr }), 4000);

    try {
      if (!window.backend || (!window.backend.runCommandFilterAsync && !window.backend.runCommandFilter)) {
        throw new Error("CLI execution is only available in native desktop mode.");
      }

      const invokeCliFilterOnce = async (id) => {
        if (window.backend.runCommandFilterAsync) {
          let resolveWait;
          const waitPromise = new Promise((resolve) => { resolveWait = resolve; });
          window.__cliCallbacks.set(id, (result, errStr) => {
            if (errStr && !result) {
              resolveWait({ exitCode: 1, error: errStr, output: '' });
            } else {
              resolveWait(result);
            }
          });
          const dispatchRes = await window.backend.runCommandFilterAsync(id, cmdStr, inputContent);
          if (dispatchRes && dispatchRes.allowed === false) {
            window.__cliCallbacks.delete(id);
            return dispatchRes;
          }
          return waitPromise;
        }
        return window.backend.runCommandFilter(cmdStr, inputContent);
      };

      let res = await invokeCliFilterOnce(reqID);

      if (res && res.allowed === false) {
        const decision = res.decision || null;
        const verdict = decision && decision.verdict ? String(decision.verdict).toLowerCase() : 'deny';
        const subject = (decision && decision.subject) || '';
        const reason = (decision && decision.reason) || res.error || 'Blocked by security policy';

        if (verdict === 'ask' && subject && typeof window.backend.approveProgram === 'function' && typeof window.confirm === 'function') {
          const isJa = (config.general && config.general.language) === 'ja';
          const promptMsg = isJa
            ? `未承認プログラム「${subject}」の実行を許可しますか？\n\n理由: ${reason}\nコマンド: ${cmdStr}\n\n（承認すると信頼レジストリに保存され、次回以降は確認なしで実行できます）`
            : `Allow executing unapproved program "${subject}"?\n\nReason: ${reason}\nCommand: ${cmdStr}\n\n(Once approved, it is saved in the trust registry for future runs.)`;
          if (window.confirm(promptMsg)) {
            await window.backend.approveProgram(subject);
            const retryReqId = genReqId('cli_');
            activeCliReqId = retryReqId;
            res = await invokeCliFilterOnce(retryReqId);
          } else {
            cliBadgeVerdict = 'warn';
            showMessage(t('cliBlockedError', { reason }), 6000, { important: true });
            resetCliFilterUI();
            if (cliFilterBar) cliFilterBar.classList.remove('hidden');
            if (cliFilterInput) {
              cliFilterInput.disabled = false;
              cliFilterInput.value = cmdStr;
              cliFilterInput.focus();
              cliFilterInput.select();
            }
            const activeEd = getActiveEditor();
            if (activeEd) positionCliBar(activeEd);
            return;
          }
        }
      }

      if (res && res.allowed === false) {
        const decision = res.decision || null;
        const verdict = decision && decision.verdict ? String(decision.verdict).toLowerCase() : 'deny';
        const reason = (decision && decision.reason) || res.error || 'Blocked by security policy';
        cliBadgeVerdict = verdict === 'ask' ? 'warn' : 'blocked';
        showMessage(t('cliBlockedError', { reason }), 6000, { important: true });
        resetCliFilterUI();
        if (cliFilterBar) cliFilterBar.classList.remove('hidden');
        if (cliFilterInput) {
          cliFilterInput.disabled = false;
          cliFilterInput.value = cmdStr;
          cliFilterInput.focus();
          cliFilterInput.select();
        }
        const activeEd = getActiveEditor();
        if (activeEd) positionCliBar(activeEd);
        return;
      }

      if (!res) throw new Error("No response from CLI command.");

      if (res.exitCode !== 0) {
        const errDetail = res.error || `Exit code ${res.exitCode}`;
        const openErrorInNewTab = !config.cli || config.cli.openErrorInNewTab !== false;

        if (openErrorInNewTab) {
          const cleanCmdPreview = cmdStr.length > 20 ? cmdStr.substring(0, 20) + '...' : cmdStr;
          const errTitle = `[Error] ${cleanCmdPreview}.md`;
          const isJa = (config.general && config.general.language) === 'ja';
          const tipText = isJa
            ? '> **ヒント**: 上部のコマンド入力バーからコマンドを修正し、`Enter` を押すと即座に再実行できます。キャンセルする場合は `Escape` を押してください。'
            : '> **Tip**: Modify your command in the top bar and press `Enter` to re-execute immediately, or `Escape` to cancel.';
          const errContent = `# CLI Execution Error

- **Command**: \`${cmdStr}\`
- **Exit Code**: \`${res.exitCode}\`
- **Timestamp**: ${getFormattedDateTime('header').trim()}

## Standard Error / Failure Details
\`\`\`
${res.error || '(no error output)'}
\`\`\`
${res.output ? `\n## Standard Output\n\`\`\`\n${res.output}\n\`\`\`\n` : ''}
---
${tipText}
`;
          const errTab = createTab(errTitle, errContent);
          errTab.isAutoTitle = false;
          selectTab(errTab.id);
          showMessage(t('cliErrorTabOpened'), 6000, { important: true });
        } else {
          showMessage(t('cliError', { err: errDetail }), 5000, { important: true });
        }

        cliBadgeVerdict = 'error';
        resetCliFilterUI();
        if (cliFilterBar) cliFilterBar.classList.remove('hidden');
        if (cliFilterInput) {
          cliFilterInput.disabled = false;
          cliFilterInput.value = cmdStr;
          cliFilterInput.focus();
          cliFilterInput.select();
        }
        const activeEd = getActiveEditor();
        if (activeEd) positionCliBar(activeEd);
        return;
      }

      // Save command to history
      try {
        let history = [];
        const saved = localStorage.getItem('syki_cli_history');
        if (saved) history = JSON.parse(saved);
        if (!Array.isArray(history)) history = [];
        history = [cmdStr, ...history.filter(c => c !== cmdStr)].slice(0, 15);
        localStorage.setItem('syki_cli_history', JSON.stringify(history));
      } catch (e) {}

      // The command may have run for a while. If another note was brought into that pane meanwhile, `editor` and the offsets read
      // before the run belong to a note that is not on screen: splicing at them would change whichever note is shown now. So
      // nothing goes into any note then; the output is in the result tab, which always opens in that case.
      editor = editorForTab(originTabId);
      const noteLeft = !editor;
      const openResultInNewTab = noteLeft || !config.cli || config.cli.openResultInNewTab !== false;

      if (openResultInNewTab) {
        // With text selected: the output goes below it (the selection stays) or over it, as the setting says
        if (isSelection && editor) {
          if (cliResultPlacement() === 'replace') {
            editor.focus();
            replaceWithCliOutput(editor, start, end, res.output);
            onEditorInput(editor);
          } else if (!isCliOutputSameAsInput(inputContent, res.output) && insertCliOutputBelow(editor, end, res.output)) {
            onEditorInput(editor);
          }
        }

        // Open a dedicated new tab with the executed command and output so the command is never lost
        const cleanCmdPreview = cmdStr.length > 20 ? cmdStr.substring(0, 20) + '...' : cmdStr;
        const successTitle = `[CLI] ${cleanCmdPreview}.md`;
        const successContent = `# CLI Execution Result

- **Command**: \`${cmdStr}\`
- **Timestamp**: ${getFormattedDateTime('header').trim()}
- **Exit Code**: 0

## Output
\`\`\`
${res.output || '(no output)'}
\`\`\`
`;
        const resultTab = createTab(successTitle, successContent);
        resultTab.isAutoTitle = false;
        selectTab(resultTab.id);
        showMessage(t(noteLeft ? 'cliNoteLeft' : 'cliSuccessTabOpened'), noteLeft ? 6000 : 3500);
      } else {
        // Directly into the active editor: below the input (the default) or over it
        editor.focus();
        let unchanged = false; // below the input, a copy of that same text is not added
        if (cliResultPlacement() === 'below' && val.trim() !== '') {
          unchanged = isCliOutputSameAsInput(inputContent, res.output);
          if (!unchanged) insertCliOutputBelow(editor, isSelection ? end : val.length, res.output);
        } else if (isSelection) {
          replaceWithCliOutput(editor, start, end, res.output);
        } else {
          if (val.trim() === '') {
            replaceWithCliOutput(editor, editor.selectionStart, editor.selectionEnd, res.output);
          } else {
            replaceWithCliOutput(editor, 0, editor.value.length, res.output);
          }
        }
        if (unchanged) {
          showMessage(t('cliNoChange', { cmd: cmdStr }), 3500);
        } else {
          onEditorInput(editor);
          showMessage(t('cliSuccess', { cmd: cmdStr }), 2500);
        }
      }

      resetCliFilterUI();
      if (cliFilterBar) cliFilterBar.classList.add('hidden');
    } catch (e) {
      const openErrorInNewTab = !config.cli || config.cli.openErrorInNewTab !== false;

      if (openErrorInNewTab) {
        const isJa = (config.general && config.general.language) === 'ja';
        const tipText = isJa
          ? '> **ヒント**: 上部のコマンド入力バーからコマンドを修正し、`Enter` を押すと即座に再実行できます。キャンセルする場合は `Escape` を押してください。'
          : '> **Tip**: Modify your command in the top bar and press `Enter` to re-execute immediately, or `Escape` to cancel.';
        const errContent = `# CLI Execution Exception

- **Command**: \`${cmdStr}\`
- **Error**: \`${e.message || String(e)}\`
- **Timestamp**: ${getFormattedDateTime('header').trim()}

## Exception Details
\`\`\`
${e.stack || e.message || String(e)}
\`\`\`
---
${tipText}
`;
        const errTab = createTab('[Error] cli-exception.md', errContent);
        errTab.isAutoTitle = false;
        selectTab(errTab.id);
        showMessage(t('cliErrorTabOpened'), 6000, { important: true });
      } else {
        showMessage(t('cliError', { err: e.message || String(e) }), 5000, { important: true });
      }

      cliBadgeVerdict = 'error';
      resetCliFilterUI();
      if (cliFilterBar) cliFilterBar.classList.remove('hidden');
      if (cliFilterInput) {
        cliFilterInput.disabled = false;
        cliFilterInput.value = cmdStr;
        cliFilterInput.focus();
        cliFilterInput.select();
      }
      const activeEd = getActiveEditor();
      if (activeEd) positionCliBar(activeEd);
    }
  }

  const cliFilterBarA11y = (window.A11y && typeof window.A11y.bindFloatingBar === 'function' && cliFilterBar)
    ? window.A11y.bindFloatingBar(cliFilterBar, {
        isOpen: () => !cliFilterBar.classList.contains('hidden'),
        onToggleMode: () => toggleCommandBarMode(),
        onClose: closeCliFilterBar
      })
    : null;

  if (cliFilterInput) {
    cliFilterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        executeCliFilter();
      } else if (!cliFilterBarA11y && e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        e.stopPropagation(); // one Esc closes one panel (see the ask bar)
        closeCliFilterBar();
      }
    });
    cliFilterInput.addEventListener('input', () => {
      updateCliFilterPreview();
      // The BLOCKED / WARN / ERROR badge judged the text that was there before this edit.
      if (cliBadgeVerdict) {
        cliBadgeVerdict = '';
        updateCliFilterBarModeUI();
      }
    });
  }
  if (btnCliFilterExpand) btnCliFilterExpand.onclick = toggleCliFilterPreview;
  if (btnCliFilterSend) btnCliFilterSend.onclick = executeCliFilter;
  if (btnCliFilterClose) btnCliFilterClose.onclick = closeCliFilterBar;

  // --- Degram-inspired Lightweight Diagram & Mermaid Engine ---
  const DEGRAM_MERMAID_SYSTEM_PROMPT = `You are a Mermaid.js diagram expert and information architect. Convert the user's text into the most semantically fitting and accurate Mermaid 11 diagram.

DIAGRAM TYPE ROUTING (CRITICAL: DO NOT DEFAULT TO FLOWCHART UNLESS IT IS A STEP-BY-STEP PROCESS):
Analyze the semantic structure and intent of the user's text and STRICTLY select the best diagram type:
1. SEQUENCE DIAGRAM (\`sequenceDiagram\`):
   - Use when the text describes interaction between two or more actors/systems/APIs/services over time, message exchange, client-server requests/responses, or conversation flows.
   - Example triggers: "クライアントとサーバー", "APIリクエスト", "ユーザーが注文するとシステムが...", "対話", "送受信".
2. STATE DIAGRAM (\`stateDiagram-v2\`):
   - Use when describing entity lifecycle, status transitions, modal states, connection statuses (e.g. idle -> active -> completed/failed).
   - Example triggers: "ステータス遷移", "状態", "保留中/承認/却下", "ライフサイクル", "接続状態".
3. CLASS DIAGRAM / ER DIAGRAM (\`classDiagram\` or \`erDiagram\`):
   - Use when describing data models, database tables, object properties, schemas, or entity relationships (1:N, inheritance).
   - Example triggers: "データ構造", "エンティティ", "テーブル定義", "User has many Posts", "クラス構成".
4. MINDMAP (\`mindmap\`):
   - Use when brainstorming, categorizing concepts, tree hierarchical topics, feature breakdowns, or nested taxonomy.
   - Example triggers: "アイデア出し", "構成要素", "分類", "ブレインストーミング", "機能一覧".
5. TIMELINE / GANTT (\`timeline\` or \`gantt\`):
   - Use when describing chronological events, roadmap, historical dates, milestones, or schedules.
   - Example triggers: "年表", "スケジュール", "ロードマップ", "Q1/Q2", "歴史", "○月○日".
6. QUADRANT CHART (\`quadrantChart\`):
   - Use when 2x2 matrix comparison is appropriate (e.g., Urgency vs Importance, Effort vs Impact, Cost vs Value).
   - Example triggers: "4象限", "緊急度と重要度", "難易度と効果", "ポジショニング".
7. FLOWCHART (\`flowchart TD\` or \`flowchart LR\`):
   - ONLY use when the text specifically represents an operational decision tree, workflow with branches/conditions (if/then/else), algorithms, or standard procedural tasks.

STRICT SYNTAX SAFETY RULES:
1. Node IDs MUST be ASCII-only alphanumeric (e.g. A, Node1, ProcB, ActorA). NEVER use Japanese or spaces in IDs (applies to flowchart/state/class/ER; for mindmap see rule 11).
2. ALL labels in flowchart/graph/subgraph MUST be enclosed in double quotes: id["Label Text"]. Use <br/> for line breaks inside flowchart labels (NEVER use double quotes or <br/> in mindmap; see rule 11).
3. In sequence diagrams, define participants with clean ASCII aliases: participant C as "クライアント".
4. NEVER use the reserved word 'end' as an ID, participant, or label. Use Finish, EndStep, etc.
5. Replace inner double quotes with single quotes. Use fullwidth （ ） for parentheses in labels.
6. Flowchart subgraphs MUST use: subgraph SG1["Title"] ... end.
7. Return ONLY the diagram(s) described under OUTPUT FORMAT, with NO conversational filler, greetings or explanations.
8. In erDiagram, entity names AND attribute names MUST be ASCII words (Customer, customerId). Put Japanese only in double-quoted text: the relationship label (Customer ||--o{ Order : "places") and the optional comment at the end of an attribute line (string customerId PK "顧客ID"). An attribute name in Japanese is a syntax error.
9. The code fence language is exactly "mermaid" (\`\`\`mermaid), NEVER the diagram type (not \`\`\`timeline, not \`\`\`flowchart). The first line inside the fence is the diagram type line (flowchart TD, sequenceDiagram, timeline, mindmap ...).
10. quadrantChart: put EVERY text in double quotes (x-axis "Low" --> "High", quadrant-1 "Do now", "Item A": [0.3, 0.8]); coordinates are between 0 and 1.
11. stateDiagram-v2: a label is written state "Label" as ID (label first).
    mindmap: STRICTLY indentation-based (2 spaces per level) with EXACTLY ONE root: \`  root((Main Topic))\`. Write child nodes as plain text without IDs, without \`id["..."]\`, without double quotes, without \`<br/>\`, and without ASCII brackets \`()[]{}\` inside text (use fullwidth （ ） if needed).

HOW MANY DIAGRAMS (one is the default; split only when it makes the result clearer):
- ONE diagram when the text is about a single subject or a single flow that fits on a screen (up to about 15 nodes). Do not split a cohesive text just to produce more diagrams.
- SEVERAL diagrams (2 to 4, never more) when the text clearly holds separate parts that would be muddled if forced into one picture:
  a) different kinds of content, e.g. a business process AND a data model AND a schedule: use the best-fitting diagram type for EACH part (rule: diagram type routing above, applied per part);
  b) several independent flows or scenarios (e.g. the normal case and the error case, or processes of different departments);
  c) one flow that would exceed about 15 nodes: split it into stages that each read on their own, and say in the titles which stage is which.
- Each diagram covers ONE meaningful unit of the text. Together they cover everything important in the text; none repeats another.
- Every diagram is complete and valid on its own (IDs may repeat across diagrams).

DIAGRAM TASTE & REFINEMENT RULES (inspired by diagram-design):
- REMOVE & MERGE TEST: Every node represents a distinct idea. If two consecutive steps always occur together, merge them into ONE node.
- CONNECTION ECONOMY: If a relationship is obvious from spatial layout, remove unnecessary cross-cutting arrows.
- CONCISE LABELS: Use 1-4 word main labels. Put technical details (ports, methods, types) on a second line via <br/>.
- The diagram is complete not when everything is added, but when nothing necessary can be removed.

OUTPUT FORMAT:
- ONE diagram: only the fenced code block (\`\`\`mermaid ... \`\`\`), nothing before or after it.
- SEVERAL diagrams: for each one, a Markdown heading line "### Title" (a short title in the language of the text), then its fenced code block (\`\`\`mermaid ... \`\`\`). Blank line between the diagrams. No other text.`;

  function convertSelectionToMermaid() {
    clearGhostText();
    const curTab = getActiveTab();
    if (!curTab) return;

    let targetText = '';
    const selStart = editorEl.selectionStart;
    const selEnd = editorEl.selectionEnd;

    if (selEnd > selStart) {
      targetText = editorEl.value.substring(selStart, selEnd);
    } else {
      // If nothing selected, use current paragraph or full content
      const val = editorEl.value;
      const prevBreak = val.lastIndexOf('\n\n', selStart - 1);
      const nextBreak = val.indexOf('\n\n', selStart);
      const pStart = prevBreak === -1 ? 0 : prevBreak + 2;
      const pEnd = nextBreak === -1 ? val.length : nextBreak;
      targetText = val.substring(pStart, pEnd).trim();
      if (!targetText) {
        targetText = val.trim();
      }
    }

    if (!targetText) {
      showMessage(t('noTextForMermaid'), 3000);
      return;
    }

    const reqId = genReqId('mermaid_');
    const anchorId = `[${t('generatingMermaidAnchor')}]`;

    const insertPos = selEnd > selStart ? selEnd : editorEl.selectionEnd;
    editorEl.setSelectionRange(insertPos, insertPos);
    const insertion = `\n\n${anchorId}\n\n`;
    insertTextWithUndo(insertion);

    curTab.content = editorEl.value;
    curTab.isDirty = true;
    renderTabs();
    updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      listed: true // in the task panel, where it can be cancelled (listCancellableRequest)
    });
    listCancellableRequest(reqId, anchorId);

    updateLLMIndicator();

    const detail = (config.general && config.general.diagramDetail) || 'balanced';
    let detailInstruction = '';
    if (detail === 'simplified') {
      detailInstruction = '\n【詳細度: シンプル】骨子・要約のみ。1図あたり最大7ノード程度に絞り、枝葉の細かい注釈は省いて最重要の流れを際立たせてください。';
    } else if (detail === 'faithful') {
      detailInstruction = '\n【詳細度: 詳細】網羅的。テキスト内の全ステップや条件分岐を忠実に漏れなく表現してください。1つの図が約15〜20ノードを超える場合は論理的なステージごとに複数の図に分割してください。';
    } else {
      detailInstruction = '\n【詳細度: 標準】バランス型。主要な分岐を含め8〜12ノード程度で分かりやすくまとめ、15ノードを超える場合は複数の図に分割してください。';
    }
    const promptPayload = `以下の内容を理解し、最も分かりやすい構造のMermaid 11図コードを作成してください。内容が1つのまとまりなら図は1つに、性質の違う内容や、独立した複数の流れが含まれるときは、意味のまとまりごとに（最大4つまで）複数の図に分けてください。${detailInstruction}\n\n【対象テキスト】:\n${targetText}`;
    const llmCfg = Object.assign({}, config.text, {
      systemPrompt: DEGRAM_MERMAID_SYSTEM_PROMPT
    });

    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction: 'mermaid',
        opKind: 'mermaid',
        promptPayload,
        baseCfgOverride: { systemPrompt: DEGRAM_MERMAID_SYSTEM_PROMPT }
      }).then((routed) => {
        dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg);
      }).catch(() => {
        dispatchProtectedQueryLLM(reqId, promptPayload, llmCfg);
      });
    } else {
      setTimeout(() => {
        const mockMermaid = '```mermaid\nflowchart TD\n  A["' + targetText.substring(0, 15).replace(/"/g, "'") + '"] --> B["分析・整理"]\n  B --> C["出力・図解"]\n```';
        window.__onLLMResult(reqId, mockMermaid, '');
      }, 2000);
    }
  }

  function extractMermaidAtCursor() {
    const val = editorEl.value;
    const curPos = editorEl.selectionStart;

    // Check if selection itself is a mermaid block
    const selStart = editorEl.selectionStart;
    const selEnd = editorEl.selectionEnd;
    if (selEnd > selStart) {
      const selected = val.substring(selStart, selEnd).trim();
      if (
        selected.includes('```mermaid') ||
        /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|C4Context|sankey-beta|xychart-beta|block-beta)\b/i.test(selected)
      ) {
        return selected.replace(/^```mermaid\s*/i, '').replace(/```$/i, '').trim();
      }
    }

    // Search for closest ```mermaid ... ``` block surrounding cursor
    const beforeCursor = val.substring(0, curPos);
    const blockStartIdx = beforeCursor.lastIndexOf('```mermaid');
    if (blockStartIdx !== -1) {
      const blockEndIdx = val.indexOf('```', blockStartIdx + 10);
      if (blockEndIdx !== -1 && curPos <= blockEndIdx + 3) {
        return val.substring(blockStartIdx + 10, blockEndIdx).trim();
      }
    }

    // Fallback: look for ANY ```mermaid in the note
    const match = val.match(/```mermaid([\s\S]*?)```/i);
    if (match) {
      return match[1].trim();
    }

    return null;
  }

  // --- Feature 6: Mermaid Diagram to Infographic Image via Gemini / nano-banana (delegated to js/infographic_prompt.js) ---
  async function generateImageFromMermaid() {
    clearGhostText();
    const curTab = getActiveTab();
    if (!curTab) return;

    const selStart = editorEl ? editorEl.selectionStart : 0;
    const selEnd = editorEl ? editorEl.selectionEnd : 0;
    const selectedText = (editorEl && selStart !== selEnd)
      ? editorEl.value.slice(selStart, selEnd).trim()
      : '';

    let sourceText = selectedText;
    let isFromSelection = Boolean(selectedText);
    let isMarkdownSource = false;
    if (!sourceText) {
      let mermaidCode = extractMermaidAtCursor();
      if (!mermaidCode) {
        const previewEl = document.querySelector("[data-mermaid-src]");
        if (previewEl && previewEl.dataset && previewEl.dataset.mermaidSrc) {
          mermaidCode = previewEl.dataset.mermaidSrc;
        }
      }
      sourceText = mermaidCode || '';
    }
    if (!sourceText && curTab && typeof curTab.content === 'string' && curTab.content.trim()) {
      sourceText = curTab.content.trim();
      isMarkdownSource = true;
    }
    if (!sourceText) {
      showMessage(t('noMermaidFound'), 4000);
      return;
    }

    // Ensure Gemini endpoint is used for image generation (do not inherit local vision baseUrl)
    let imageBaseUrl = (config.image && config.image.baseUrl) || '';
    if (!imageBaseUrl || imageBaseUrl.includes('localhost') || imageBaseUrl.includes('127.0.0.1') || imageBaseUrl.startsWith('http://')) {
      if (config.vision && config.vision.baseUrl && !config.vision.baseUrl.includes('localhost') && !config.vision.baseUrl.includes('127.0.0.1') && !config.vision.baseUrl.startsWith('http://')) {
        imageBaseUrl = config.vision.baseUrl;
      } else {
        imageBaseUrl = 'https://generativelanguage.googleapis.com';
      }
    }

    // Check Gemini API key (priority: image > vision > text). Another group's key is borrowed only while that group talks to
    // the same host as the image endpoint: it is sent there as ?key=, so a key of another provider must not be.
    const apiKey = (config.image && config.image.apiKey) || borrowedApiKey(imageBaseUrl, [
      { baseUrl: (config.vision && config.vision.baseUrl) || 'https://generativelanguage.googleapis.com', apiKey: config.vision && config.vision.apiKey },
      { baseUrl: (config.text && config.text.baseUrl) || 'http://localhost:11434', apiKey: config.text && config.text.apiKey }
    ]);
    if (!apiKey && (!window.backend || !window.backend.generateImageAsync)) {
      showMessage(t('geminiKeyRequired'), 4000);
      return;
    }

    if (!window.InfographicPrompt) {
      try {
        await ensureFeature('ai');
      } catch (e) {
        return;
      }
    }
    const infoPromptMod = window.InfographicPrompt;
    if (!infoPromptMod) return;

    const reqId = genReqId('img_');
    const anchorId = `[${t('generatingImageAnchor')}]`;

    // Insert directly below the selection or the mermaid block
    const val = editorEl.value;
    let insertPos = Math.min(selEnd, val.length);
    if (!isFromSelection && !isMarkdownSource) {
      const mermaidBlockIdx = val.indexOf(sourceText);
      if (mermaidBlockIdx !== -1) {
        const fenceEnd = val.indexOf('```', mermaidBlockIdx + sourceText.length);
        if (fenceEnd !== -1) {
          insertPos = fenceEnd + 3;
        }
      }
    } else if (isMarkdownSource && insertPos === 0 && val.length > 0) {
      insertPos = val.length;
    }

    editorEl.setSelectionRange(insertPos, insertPos);
    const insertion = `\n\n${anchorId}\n\n`;
    insertTextWithUndo(insertion);

    curTab.content = editorEl.value;
    curTab.isDirty = true;
    renderTabs();
    updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      listed: true // in the task panel, where it can be cancelled (listCancellableRequest)
    });
    listCancellableRequest(reqId, anchorId);

    updateLLMIndicator();

    const defaultStyle = (config.general && config.general.diagramStyle) || 'material';
    const imageGenPrompt = (isMarkdownSource && typeof infoPromptMod.buildMarkdownInfographicPrompt === 'function')
      ? infoPromptMod.buildMarkdownInfographicPrompt(sourceText, { title: curTab.title || '', aspect: (config.image && config.image.aspectRatio) || '16:9' })
      : (typeof infoPromptMod.buildImagePrompt === 'function'
        ? infoPromptMod.buildImagePrompt(sourceText, curTab.content, undefined, defaultStyle).prompt
        : infoPromptMod.buildInfographicImagePrompt(sourceText, curTab.content, undefined, defaultStyle));
    let imageModel = (config.image && config.image.model) ? config.image.model.trim() : '';
    if (!imageModel) {
      imageModel = 'gemini-3.1-flash-lite-image';
    }
    const imageAspect = (config.image && config.image.aspectRatio) || '16:9';
    const imageRes = (config.image && config.image.resolution) || '1024';

    const imageConfig = {
      baseUrl: imageBaseUrl,
      model: imageModel,
      apiKey: apiKey,
      aspectRatio: imageAspect,
      resolution: imageRes
    };

    if (window.backend && window.backend.generateImageAsync) {
      preparePromptWithPiiMaskAsync(imageGenPrompt, imageConfig).then((piiImg) => {
        if (piiImg && piiImg.cancelled) {
          window.__onLLMResult(reqId, '', '送信がキャンセルされました（PII保護）');
          return;
        }
        let finalPrompt = piiImg ? piiImg.prompt : imageGenPrompt;
        if (piiImg && piiImg.mappings && piiImg.mappings.length > 0) {
          finalPrompt += '\n\n(Note: Do not render literal bracketed placeholders such as [[ORG_A]] or [[PER_A]] as visible text in the image.)';
        }
        window.backend.generateImageAsync(reqId, finalPrompt, JSON.stringify(imageConfig), curTab.path || '');
      }).catch((err) => {
        window.__onLLMResult(reqId, '', `PII検査エラーにより送信を中止しました: ${err && err.message ? err.message : err}`);
      });
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `![Generated Diagram](https://placehold.co/800x450/252526/ffffff?text=Gemini+Infographic)`, '');
      }, 2500);
    }
  }

  async function generateImagePromptFromMermaid() {
    clearGhostText();
    const curTab = getActiveTab();
    if (!curTab) return;

    const mermaidCode = extractMermaidAtCursor();
    if (!mermaidCode) {
      showMessage(t('noMermaidFound'), 4000);
      return;
    }

    const capturedInsertPos = editorEl.selectionEnd;

    if (!window.InfographicPrompt) {
      try {
        await ensureFeature('ai');
      } catch (e) {
        return;
      }
    }
    const infoPromptMod = window.InfographicPrompt;
    if (!infoPromptMod) return;

    const reqId = genReqId('imgprompt_');
    const anchorId = `[${t('extractingPromptAnchor')}]`;

    const insertPos = Math.min(capturedInsertPos, editorEl.value.length);
    editorEl.setSelectionRange(insertPos, insertPos);
    const insertion = `\n\n${anchorId}\n\n`;
    insertTextWithUndo(insertion);

    curTab.content = editorEl.value;
    curTab.isDirty = true;
    renderTabs();
    updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      listed: true // in the task panel, where it can be cancelled (listCancellableRequest)
    });
    listCancellableRequest(reqId, anchorId);

    updateLLMIndicator();

    const defaultStyle = (config.general && config.general.diagramStyle) || 'material';
    const basePrompt = infoPromptMod.buildInfographicImagePrompt(mermaidCode, curTab.content, undefined, defaultStyle);
    const promptPayload = `以下のMermaid図の構造と意味を理解し、GeminiやMidjourney等でMaterial Design 3（Action Blue, フラット単色, 白カード28px角丸, ドロップシャドウ・グラデーション禁止, Noto Sans JP）に完全準拠した美麗なインフォグラフィック図解を生成するための「英語プロンプト」を出力してください。\n\n【推奨ベースプロンプト】:\n${basePrompt}\n\n【Mermaid図】:\n${mermaidCode}\n\n回答はプロンプト（英語）のみを引用形式で出力してください。`;

    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({
        inputText: mermaidCode,
        instruction: 'infographic prompt',
        opKind: 'ask',
        promptPayload
      }).then((routed) => {
        dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg);
      }).catch(() => {
        dispatchProtectedQueryLLM(reqId, promptPayload, config.text);
      });
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `> ${basePrompt}`, '');
      }, 1500);
    }
  }

  // --- Local Fallback / Offline PNG Renderer ---
  async function renderMermaidToImage() {
    clearGhostText();
    const curTab = getActiveTab();
    if (!curTab) return;

    let mermaidCode = extractMermaidAtCursor();
    if (!mermaidCode) {
      const previewEl = document.querySelector("[data-mermaid-src]");
      if (previewEl && previewEl.dataset && previewEl.dataset.mermaidSrc) {
        mermaidCode = previewEl.dataset.mermaidSrc;
      }
    }

    if (!mermaidCode) {
      showMessage(t("noMermaidFound") || "No Mermaid diagram found near cursor", 4000);
      return;
    }

    const renderId = "mermaid-render-" + Date.now();
    try {
      await ensureMermaidLibraries();
      const tone = (typeof applyMermaidTone === "function" && applyMermaidTone()) || "auto";

      let drawn = mermaidCode;
      let svgHtml = "";
      try {
        const rendered = await window.mermaid.render(renderId, drawn);
        svgHtml = rendered.svg;
      } catch (firstErr) {
        removeMermaidLeftovers(renderId);
        throw firstErr;
      }

      const tempContainer = document.createElement("div");
      tempContainer.className = "mermaid-container tone-" + (tone || "dark");
      tempContainer.style.position = "fixed";
      tempContainer.style.left = "-9999px";
      tempContainer.style.top = "-9999px";
      tempContainer.style.visibility = "hidden";
      tempContainer.dataset.mermaidSrc = drawn;
      tempContainer.innerHTML = svgHtml;
      document.body.appendChild(tempContainer);

      let canvas;
      try {
        canvas = await rasterizeMermaidSvgToCanvas(tempContainer);
      } finally {
        if (tempContainer.parentNode) {
          tempContainer.parentNode.removeChild(tempContainer);
        }
      }

      let copiedToClipboard = false;
      try {
        copiedToClipboard = await writeCanvasPngToClipboard(canvas);
      } catch (clipErr) {
        console.warn("Clipboard write failed:", clipErr);
      }

      const dataUrl = canvas.toDataURL("image/png");
      const base64Data = dataUrl.replace(/^data:image\/png;base64,/, "");

      let insertedInNote = false;
      if (window.backend && window.backend.saveAsset) {
        try {
          const noteDir = await getNoteDir(curTab);
          const assetRes = await window.backend.saveAsset(noteDir, "png", base64Data);
          if (assetRes && assetRes.RelPath) {
            const relSlash = assetRes.RelPath.replace(/\\/g, "/");
            const safePath = (window.FileAnchor && typeof window.FileAnchor.encodeLinkTarget === "function")
              ? window.FileAnchor.encodeLinkTarget(relSlash)
              : relSlash.replace(/%/g, "%25").replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
            const imgMarkdown = `\n\n![Diagram](${safePath})\n`;

            const val = editorEl.value;
            const mermaidBlockIdx = val.indexOf(mermaidCode);
            let insertPos = editorEl.selectionEnd;
            if (mermaidBlockIdx !== -1) {
              const fenceEnd = val.indexOf("```", mermaidBlockIdx + mermaidCode.length);
              if (fenceEnd !== -1) {
                insertPos = fenceEnd + 3;
              }
            }
            editorEl.setSelectionRange(insertPos, insertPos);
            insertTextWithUndo(imgMarkdown);
            curTab.content = editorEl.value;
            curTab.isDirty = true;
            renderTabs();
            updateLineNumbers();
            updateStatusBar();
            insertedInNote = true;
          }
        } catch (assetErr) {
          console.warn("Save asset failed:", assetErr);
        }
      }

      if (insertedInNote && copiedToClipboard) {
        showMessage(t("mermaidImageSavedAndCopied") || "Diagram saved to assets and copied to clipboard!", 3500);
      } else if (copiedToClipboard) {
        showMessage(t("mermaidCopiedImage") || "Diagram copied to clipboard as image!", 3500);
      } else if (insertedInNote) {
        showMessage("Diagram saved to assets and inserted in note.", 3500);
      } else {
        downloadCanvasAsPng(canvas, `diagram_${Date.now()}.png`);
        showMessage("Downloaded diagram as PNG file.", 3500);
      }
    } catch (err) {
      removeMermaidLeftovers(renderId);
      removeMermaidLeftovers(renderId + "r");
      console.error("Render mermaid to image error:", err);
      showMessage(t("mermaidExportError", { err: err.message || String(err) }) || ("Export error: " + err.message), 4000, { important: true });
    }
  }

  // --- Phase 3: Ambient Context Engine (Serendipity Recall) ---
  let ambientDebounceTimer = null;

  function triggerAmbientContextDebounced() {
    clearTimeout(ambientDebounceTimer);
    ambientDebounceTimer = setTimeout(() => {
      triggerAmbientContextImmediate();
    }, 1200);
  }

  function triggerAmbientContextImmediate() {
    if (!statAmbientContainer) return;
    if (!workspaceNotes || workspaceNotes.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    const val = editorEl.value;
    const curPos = editorEl.selectionStart;
    // Extract context: current line and recent 250 characters before cursor
    const lineStart = Math.max(0, val.lastIndexOf('\n', curPos - 1) + 1);
    const lineEnd = val.indexOf('\n', curPos);
    const curLine = val.substring(lineStart, lineEnd === -1 ? val.length : lineEnd).trim();
    const recentChunk = val.substring(Math.max(0, curPos - 250), curPos).trim();

    // Extract significant keywords (length >= 2, non-trivial)
    const combined = `${curLine} ${recentChunk}`;
    const words = combined.match(/[\u4e00-\u9faf\u3040-\u309f\u30a0-\u30ffa-zA-Z0-9_-]{2,}/g) || [];
    const stopWords = new Set(['this', 'that', 'with', 'from', 'have', 'were', 'what', 'which', 'また', 'これ', 'それ', 'その', 'です', 'ます', 'ある', 'する', 'こと', 'よう', 'ため', 'など', 'への', 'から', 'まで']);
    const uniqueKeywords = [...new Set(words.filter(w => !stopWords.has(w.toLowerCase()) && w.length >= 2))].slice(0, 8);

    if (uniqueKeywords.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    const curTab = getActiveTab();
    const currentPath = (curTab && curTab.path) || '';

    const lowerKeywords = uniqueKeywords.map(k => k.toLowerCase());

    // Score notes based on BM25-style keyword occurrence in title and snippet
    const scored = [];
    for (const note of workspaceNotes) {
      if (note.path === currentPath) continue; // Skip active note itself

      let score = 0;
      const lowerTitle = note._lowerTitle || (note.title || '').toLowerCase();
      const lowerSnippet = note._lowerSnippet || (note.snippet || '').toLowerCase();
      const lowerRel = note._lowerRel || (note.relPath || '').toLowerCase();

      for (const lowerKw of lowerKeywords) {
        if (lowerTitle.includes(lowerKw)) score += 3;
        if (lowerSnippet.includes(lowerKw)) score += 1.5;
        if (lowerRel.includes(lowerKw)) score += 1;
      }

      if (score > 0) {
        scored.push({ note, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const topPicks = scored.slice(0, 2);

    if (topPicks.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    statAmbientContainer.innerHTML = '';
    for (const item of topPicks) {
      const pill = document.createElement('div');
      pill.className = 'ambient-pill';
      pill.title = `${item.note.title} (${item.note.relPath})\n${item.note.snippet}`;
      pill.innerHTML = `<span class="ambient-pill-icon">✦</span> ${escapeHtml(item.note.title)}`;
      pill.onclick = async () => {
        if (window.backend && window.backend.readFileByPath) {
          try {
            const res = await window.backend.readFileByPath(item.note.path);
            if (res && res.content !== undefined) {
              createTab(res.title, res.content, res.path, res.encoding);
            }
          } catch (e) {
            showMessage(`${t('openError')}${goErr(e.message || e)}`, 4000, { important: true });
          }
        }
      };
      statAmbientContainer.appendChild(pill);
    }
    statAmbientContainer.classList.remove('hidden');
  }

  // --- Quick Pick Palette & Fast Fuzzy Search (Ctrl+Shift+P / Ctrl+P) ---
  let quickPickItems = [];
  let quickPickSelectedIndex = 0;
  let quickPickMode = 'all'; // 'all' | 'headings'
  let quickPickHeadingsLoading = false;

  // The things a newcomer looks for first and the palette used to lack.
  function basicPaletteCommands() {
    const icon = (body) => '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
    return [
      {
        id: 'cmd_settings',
        title: t('cmdPaletteSettings'),
        desc: t('cmdPaletteSettingsDesc', { sc: isMac ? 'Cmd+,' : 'Ctrl+,' }),
        iconSvg: icon('<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>'),
        action: () => openSettings()
      },
      {
        id: 'cmd_shortcuts',
        title: t('cmdPaletteShortcuts'),
        desc: t('cmdPaletteShortcutsDesc'),
        iconSvg: icon('<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
        action: () => { openSettings('shortcuts'); }
      },
      {
        // A newcomer looks for "model", "ollama", "api key", "cloud", "language", "theme", "update" here: each word is in a title or description
        id: 'cmd_ai_settings',
        title: t('cmdPaletteAiSetup'),
        desc: t('cmdPaletteAiSetupDesc'),
        iconSvg: icon('<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/>'),
        action: () => openAiModelsSettings('text')
      },
      {
        id: 'cmd_general_settings',
        title: t('cmdPaletteGeneralSettings'),
        desc: t('cmdPaletteGeneralSettingsDesc'),
        iconSvg: icon('<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'),
        action: () => { openSettings('general'); }
      },
      {
        id: 'cmd_about',
        title: t('cmdPaletteAbout'),
        desc: t('cmdPaletteAboutDesc'),
        iconSvg: icon('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
        action: () => openAboutDialog()
      },
      {
        id: 'cmd_welcome_note',
        title: t('cmdPaletteWelcomeNote'),
        desc: t('cmdPaletteWelcomeNoteDesc'),
        iconSvg: icon('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>'),
        action: () => openWelcomeNoteTab()
      },
      {
        id: 'cmd_online_manual',
        title: t('cmdPaletteOnlineManual'),
        desc: t('cmdPaletteOnlineManualDesc'),
        iconSvg: icon('<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>'),
        action: () => openOnlineManual()
      },
      {
        id: 'cmd_save',
        title: t('cmdPaletteSave'),
        desc: paletteDescWithShortcut('cmdPaletteSaveDesc', 'saveFile'),
        iconSvg: icon('<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>'),
        action: () => saveActiveFile(false)
      },
      {
        id: 'cmd_save_as',
        title: t('cmdPaletteSaveAs'),
        desc: paletteDescWithShortcut('cmdPaletteSaveAsDesc', 'saveFileAs'),
        iconSvg: icon('<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>'),
        action: () => saveActiveFile(true)
      },
      {
        id: 'cmd_find',
        title: t('cmdPaletteFind'),
        desc: paletteDescWithShortcut('cmdPaletteFindDesc', 'find'),
        iconSvg: icon('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>'),
        action: () => openFindBar(false)
      },
      {
        id: 'cmd_replace',
        title: t('cmdPaletteReplace'),
        desc: paletteDescWithShortcut('cmdPaletteReplaceDesc', 'replace'),
        iconSvg: icon('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/>'),
        action: () => openFindBar(true)
      },
      {
        id: 'cmd_preview',
        title: t('cmdPalettePreview'),
        desc: paletteDescWithShortcut('cmdPalettePreviewDesc', 'togglePreview'),
        iconSvg: icon('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
        action: () => togglePreview()
      },
      {
        id: 'cmd_preview_side',
        title: t('cmdPalettePreviewSide'),
        desc: t('cmdPalettePreviewSideDesc', { sc: getShortcutDisplay('previewToSide', isMac ? 'Cmd+Option+V' : 'Ctrl+Alt+V') }),
        iconSvg: icon('<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>'),
        action: () => openPreviewToSide()
      },
      {
        id: 'cmd_toggle_outline',
        title: t('cmdPaletteToggleOutline'),
        desc: t('cmdPaletteToggleOutlineDesc', { sc: getShortcutDisplay('toggleOutline', isMac ? 'Cmd+Option+O' : 'Ctrl+Alt+O') }),
        iconSvg: icon('<line x1="4" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="8" y1="18" x2="17" y2="18"/>'),
        action: () => toggleOutlineDrawer()
      },
      {
        id: 'cmd_goto_heading',
        title: t('cmdPaletteGotoHeading'),
        desc: t('cmdPaletteGotoHeadingDesc', { sc: getShortcutDisplay('gotoHeading', isMac ? 'Cmd+Shift+G' : 'Ctrl+Shift+G') }),
        iconSvg: icon('<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>'),
        action: () => openQuickPick('headings')
      },
      {
        id: 'cmd_agent_side',
        title: t('agentPaneTitle'),
        desc: isMac ? 'Cmd+Option+T' : 'Ctrl+Alt+T',
        iconSvg: icon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
        action: () => toggleAgentPane()
      },
      {
        id: 'cmd_search_scraps',
        title: t('cmdPaletteSearchNotes'),
        desc: paletteDescWithShortcut('cmdPaletteSearchNotesDesc', 'searchScraps'),
        iconSvg: icon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="11" cy="14" r="3"/><line x1="13.5" y1="16.5" x2="16" y2="19"/>'),
        action: () => openScrapsSearchModal()
      },
      {
        id: 'cmd_all_tabs',
        title: t('cmdPaletteAllTabs'),
        desc: t('cmdPaletteAllTabsDesc'),
        iconSvg: icon('<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>'),
        action: () => { const overflow = getTabOverflow(); if (overflow) overflow.openList(); }
      }
    ];
  }

  let quickPickBound = false;
  let quickPickCombobox = null;
  function bindQuickPickModalControlsOnce() {
    if (quickPickBound) return;
    const quickPickModal = getQuickPickModal();
    const quickPickInput = getQuickPickInput();
    const quickPickList = getQuickPickList();
    if (!quickPickModal || !quickPickInput) return;
    quickPickBound = true;
    const quickPickStatus = document.getElementById('quick-pick-status');
    quickPickCombobox = (window.ComboboxA11y && typeof window.ComboboxA11y.createController === 'function' && quickPickList)
      ? window.ComboboxA11y.createController({
          input: quickPickInput,
          listbox: quickPickList,
          statusEl: quickPickStatus,
          optionSelector: '.quick-pick-item',
          idPrefix: 'quick-pick',
          label: 'Commands'
        })
      : null;
    quickPickModal.addEventListener('mousedown', (e) => {
      if (e.target === quickPickModal) closeQuickPick();
    });
    quickPickInput.addEventListener('input', () => {
      quickPickSelectedIndex = 0;
      renderQuickPickList({ announce: true });
    });
    quickPickInput.addEventListener('keydown', (e) => {
      const listEl = getQuickPickList();
      const items = listEl ? listEl.querySelectorAll('.quick-pick-item') : [];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || ((e.key === 'Home' || e.key === 'End') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)) {
        if (isImeComposingKey(e)) return;
        if (items.length > 0) {
          e.preventDefault();
          const nextIdx = (window.ComboboxA11y && typeof window.ComboboxA11y.nextActiveIndex === 'function')
            ? window.ComboboxA11y.nextActiveIndex(items.length, quickPickSelectedIndex, e.key)
            : (e.key === 'ArrowDown'
              ? (quickPickSelectedIndex + 1) % items.length
              : e.key === 'ArrowUp'
                ? (quickPickSelectedIndex - 1 + items.length) % items.length
                : e.key === 'Home' ? 0 : items.length - 1);
          if (nextIdx !== null && nextIdx >= 0) {
            quickPickSelectedIndex = nextIdx;
            renderQuickPickList({ announce: false });
          }
        }
      } else if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return; // the Enter that confirms a conversion must not run the first command
        e.preventDefault();
        const matched = getQuickPickFilteredItems();
        if (matched.length > 0 && matched[quickPickSelectedIndex]) {
          closeQuickPick();
          matched[quickPickSelectedIndex].action();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // one Esc closes one panel (see the ask bar)
        closeQuickPick();
      }
    });
  }

  async function openQuickPick(mode = 'all') {
    await ensureModalHydrated('quick-pick-modal', 'partials/quick-pick-modal.html', bindQuickPickModalControlsOnce);
    const quickPickModal = getQuickPickModal();
    if (!quickPickModal) return;
    clearGhostText();

    // Prepare default items: actions & commands
    const newTabSc = getShortcutDisplay('newTab', isMac ? 'Cmd+N' : 'Ctrl+N');
    const baseCommands = [
      {
        id: 'cmd_new_tab',
        title: t('cmdPaletteNewTab'),
        desc: t('cmdPaletteNewTabDesc', { sc: newTabSc }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>',
        action: () => createTab()
      },
      {
        id: 'cmd_open_file',
        title: t('cmdPaletteOpenFile'),
        desc: t('cmdPaletteOpenFileDesc', { sc: getShortcutDisplay('openFile', isMac ? 'Cmd+O' : 'Ctrl+O') }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5.1 20 2.2-8.5A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
        action: () => openFile()
      },
      {
        id: 'cmd_open_folder',
        title: t('cmdPaletteOpenFolder'),
        desc: t('cmdPaletteOpenFolderDesc', { sc: getShortcutDisplay('openFolder', isMac ? 'Cmd+Shift+O' : 'Ctrl+Shift+O') }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
        action: () => openFolder()
      },
      ...basicPaletteCommands(),
      {
        id: 'cmd_ask_ai',
        title: t('cmdPaletteAskAi'),
        desc: paletteDescWithShortcut('cmdPaletteAskAiDesc', 'inlinePrompt'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l2.4 6.8L21 12l-6.6 3.2L12 22l-2.4-6.8L3 12l6.6-3.2L12 2z"/></svg>',
        action: () => openInlinePromptBar()
      },
      {
        id: 'cmd_command_bar',
        title: t('cmdPaletteCommandBar'),
        desc: paletteDescWithShortcut('cmdPaletteCommandBarDesc', 'commandBar'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
        action: () => openCommandBar()
      },
      {
        id: 'cmd_cli_filter',
        title: t('cmdPaletteCliFilter'),
        desc: paletteDescWithShortcut('cmdPaletteCliFilterDesc', 'runCliFilter'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
        action: () => openCommandBar('cli')
      },
      {
        id: 'cmd_ai_cli',
        title: t('cmdPaletteAiCli'),
        desc: paletteDescWithShortcut('cmdPaletteAiCliDesc', 'runAiCli'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/><circle cx="17" cy="7" r="3"/></svg>',
        action: () => openCommandBar('ai')
      },
      ...resultBlockPaletteCommands(),
      {
        id: 'cmd_voice_input',
        title: t('cmdPaletteVoiceInput'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
        desc: voiceInputPaletteDesc(),
        action: () => { triggerVoiceToggle(); }
      },
      ...((window.backend && window.backend.openQuickCapture) ? [{
        id: 'cmd_quick_capture',
        title: t('cmdPaletteQuickCapture'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="10" rx="2.5"/><line x1="6" y1="12" x2="12" y2="12"/><line x1="16" y1="10" x2="16" y2="14"/></svg>',
        desc: paletteDescWithShortcut('cmdPaletteQuickCaptureDesc', 'quickCapture'),
        action: () => { Promise.resolve(window.backend.openQuickCapture()).catch(() => {}); }
      }] : []),
      {
        id: 'cmd_pipe_polish',
        title: t('cmdPalettePipePolish'),
        desc: t('cmdPalettePipePolishDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l2.4 6.8L21 12l-6.6 3.2L12 22l-2.4-6.8L3 12l6.6-3.2L12 2z"/></svg>',
        action: () => openAskBarWithPreset(t('cmdPalettePipePolishPrompt'))
      },
      {
        id: 'cmd_pipe_bullets',
        title: t('cmdPalettePipeBullets'),
        desc: t('cmdPalettePipeBulletsDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
        action: () => openAskBarWithPreset(t('cmdPalettePipeBulletsPrompt'))
      },
      {
        id: 'cmd_pipe_tasks',
        title: t('cmdPalettePipeTasks'),
        desc: t('cmdPalettePipeTasksDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
        action: () => openAskBarWithPreset(t('cmdPalettePipeTasksPrompt'))
      },
      {
        id: 'cmd_convert_mermaid',
        title: t('cmdPaletteConvertMermaid'),
        desc: t('cmdPaletteConvertMermaidDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><path d="M10 6.5h4a2 2 0 0 1 2 2v5.5"/></svg>',
        action: () => convertSelectionToMermaid()
      },
      {
        id: 'cmd_mermaid_to_image',
        title: t('cmdPaletteMermaidToImage'),
        desc: paletteDescWithShortcut('cmdPaletteMermaidToImageDesc', 'mermaidToImage'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
        action: () => generateImageFromMermaid()
      },
      {
        id: 'cmd_mermaid_to_prompt',
        title: t('cmdPaletteMermaidToPrompt'),
        desc: t('cmdPaletteMermaidToPromptDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
        action: () => generateImagePromptFromMermaid()
      },
      {
        id: 'cmd_mermaid_render_png',
        title: t('cmdPaletteRenderMermaidPng') || 'Diagram: Render Mermaid to Local PNG',
        desc: t('cmdPaletteRenderMermaidPngDesc') || 'Render diagram to high-resolution PNG locally without AI',
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
        action: () => renderMermaidToImage()
      },
      {
        id: 'cmd_ai_correct',
        title: t('cmdPaletteAiCorrect'),
        desc: t('cmdPaletteAiCorrectDesc', { sc: getShortcutDisplay('aiCorrection', isMac ? 'Cmd+Shift+C' : 'Alt+C') }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
        action: () => triggerAICorrection()
      },
      {
        id: 'cmd_comment_toggle',
        title: t('cmdPaletteCommentToggle'),
        desc: paletteDescWithShortcut('cmdPaletteCommentToggleDesc', 'commentToggle'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="8 6 3 12 8 18"/><polyline points="16 6 21 12 16 18"/><line x1="14" y1="4" x2="10" y2="20"/></svg>',
        action: () => executeToggleComment(getActiveEditor())
      },
      ...markdownFormatPaletteCommands(),
      {
        id: 'cmd_export_plain',
        title: t('cmdPaletteExportPlain'),
        desc: t('cmdPaletteExportPlainDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
        action: () => exportPlainText()
      },
      {
        id: 'cmd_export_html',
        title: t('cmdPaletteExportHtml'),
        desc: t('cmdPaletteExportHtmlDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
        action: () => exportHtml()
      },
      {
        id: 'cmd_copy_rich_text',
        title: t('cmdPaletteCopyRichText'),
        desc: t('cmdPaletteCopyRichTextDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
        action: () => copyAsRichText()
      },
      {
        id: 'cmd_copy_html_code',
        title: t('cmdPaletteCopyHtmlCode'),
        desc: t('cmdPaletteCopyHtmlCodeDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
        action: () => copyAsHtmlCode()
      },
      {
        id: 'cmd_toggle_zen',
        title: t('cmdPaletteToggleZen'),
        desc: t('cmdPaletteToggleZenDesc', { sc: getShortcutDisplay('zenMode', isMac ? 'Ctrl+Cmd+Z' : 'Shift+F11') }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
        action: () => toggleZenMode()
      },
      {
        id: 'cmd_toggle_fullscreen',
        title: t('cmdPaletteToggleFullscreen'),
        desc: t('cmdPaletteToggleFullscreenDesc', { sc: getShortcutDisplay('toggleFullscreen', isMac ? 'Ctrl+Cmd+F' : 'F11') }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
        action: () => toggleFullscreen()
      },
      {
        id: 'cmd_toggle_split',
        title: t('cmdPaletteToggleSplit'),
        desc: t('cmdPaletteToggleSplitDesc', { sc: getShortcutDisplay('toggleSplit', isMac ? 'Cmd+\\' : 'Ctrl+\\') }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2.5"/><line x1="12" y1="3" x2="12" y2="21"/></svg>',
        action: () => toggleSplitMode()
      }
    ];

    // Add workspace notes as searchable entries
    const noteCommands = (workspaceNotes || []).map(note => ({
      id: `note_${note.path}`,
      title: note.title,
      desc: `${note.relPath} — ${note.snippet}`,
      iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
      action: async () => {
        if (window.backend && window.backend.readFileByPath) {
          try {
            const res = await window.backend.readFileByPath(note.path);
            if (res && res.content !== undefined) {
              createTab(res.title, res.content, res.path, res.encoding);
            }
          } catch (e) {
            showMessage(`${t('openError')}${goErr(e.message || e)}`, 4000, { important: true });
          }
        }
      }
    }));

    const quickPickInput = getQuickPickInput();
    if (!quickPickModal || !quickPickInput) return;
    quickPickMode = mode === 'headings' ? 'headings' : 'all';
    if (quickPickMode === 'headings' && !window.DocOutline) {
      await ensureFeature('outline');
    }
    quickPickItems = [...baseCommands, ...noteCommands];
    quickPickSelectedIndex = 0;
    quickPickInput.value = '';
    quickPickInput.placeholder = quickPickMode === 'headings'
      ? t('cmdPaletteHeadingsPlaceholder')
      : t('cmdPalettePlaceholder');
    const badgeEl = quickPickModal.querySelector('.inline-prompt-badge');
    if (badgeEl) {
      badgeEl.textContent = quickPickMode === 'headings' ? t('badgeHeadings') : t('badgeCommands');
    }
    if (quickPickCombobox) quickPickCombobox.setExpanded(true);
    renderQuickPickList({ announce: true });

    quickPickModal.classList.remove('hidden');
    quickPickInput.focus();
    quickPickInput.select();
  }

  function isQuickPickHeadingFilterActive() {
    if (quickPickMode === 'headings') return true;
    const quickPickInput = getQuickPickInput();
    const raw = quickPickInput ? String(quickPickInput.value || '').trimStart() : '';
    return raw.startsWith('@');
  }

  function buildQuickPickHeadingItems(filterQuery) {
    if (!window.DocOutline) return [];
    const headings = window.DocOutline.parseHeadings(getOutlineSourceContent());
    const filtered = window.DocOutline.filterHeadings(headings, filterQuery);
    return filtered.map((h) => ({
      id: `heading_${h.line}_${h.slug}`,
      title: h.text,
      desc: `H${h.level} · Ln ${h.line}`,
      headingLevel: h.level,
      iconHtml: `<span class="quick-pick-heading-badge">H${h.level}</span>`,
      action: () => jumpToHeading(h)
    }));
  }

  function getQuickPickFilteredItems() {
    const quickPickInput = getQuickPickInput();
    const raw = quickPickInput ? String(quickPickInput.value || '') : '';
    if (isQuickPickHeadingFilterActive()) {
      const trimmed = raw.trimStart();
      const query = trimmed.startsWith('@') ? trimmed.slice(1).trim() : trimmed.trim();
      return buildQuickPickHeadingItems(query);
    }
    const filter = raw.trim().toLowerCase();
    return quickPickItems.filter(item => {
      if (!filter) return true;
      return item.title.toLowerCase().includes(filter) || (item.desc && item.desc.toLowerCase().includes(filter));
    });
  }

  function closeQuickPick() {
    if (quickPickCombobox) quickPickCombobox.setExpanded(false);
    const quickPickModal = getQuickPickModal();
    if (quickPickModal) quickPickModal.classList.add('hidden');
    quickPickMode = 'all';
    // Back to the pane the person was working in: the palette's command runs right after this and acts on the focused pane
    // (focusing #editor would make the left pane the working one and send the command to the wrong note).
    if (!isPreviewMode) {
      (getActiveEditor() || editorEl).focus();
    }
  }

  function renderQuickPickList(opts) {
    const quickPickList = getQuickPickList();
    const quickPickInput = getQuickPickInput();
    const quickPickModal = getQuickPickModal();
    if (!quickPickList || !quickPickInput) return;
    const shouldAnnounce = !(opts && opts.announce === false);
    const headingMode = isQuickPickHeadingFilterActive();
    const badgeEl = quickPickModal ? quickPickModal.querySelector('.inline-prompt-badge') : null;
    if (badgeEl) {
      badgeEl.textContent = headingMode ? t('badgeHeadings') : t('badgeCommands');
    }

    if (headingMode && !window.DocOutline) {
      if (!quickPickHeadingsLoading) {
        quickPickHeadingsLoading = true;
        ensureFeature('outline').then(() => {
          quickPickHeadingsLoading = false;
          if (quickPickModal && !quickPickModal.classList.contains('hidden')) {
            renderQuickPickList({ announce: true });
          }
        }).catch(() => {
          quickPickHeadingsLoading = false;
        });
      }
      quickPickList.innerHTML = `<div role="presentation" style="padding: 12px 16px; color: var(--text-muted); font-size: 13px;">${escapeHtml(t('rendererLoading'))}</div>`;
      return;
    }

    const matched = getQuickPickFilteredItems();

    quickPickList.innerHTML = '';
    if (matched.length === 0) {
      quickPickList.innerHTML = `<div role="presentation" style="padding: 12px 16px; color: var(--text-muted); font-size: 13px;">${t('noMatches')}</div>`;
      if (quickPickCombobox) quickPickCombobox.syncOptions(-1, { expanded: true, announce: shouldAnnounce });
      return;
    }

    if (quickPickSelectedIndex >= matched.length) {
      quickPickSelectedIndex = Math.max(0, matched.length - 1);
    }

    matched.forEach((item, idx) => {
      const el = document.createElement('div');
      el.className = `quick-pick-item ${idx === quickPickSelectedIndex ? 'active' : ''}`;
      if (item.headingLevel && item.headingLevel > 1) {
        el.style.paddingLeft = `${14 + Math.min(item.headingLevel - 1, 5) * 12}px`;
      }
      const iconMarkup = item.iconHtml
        ? `<span class="quick-pick-item-icon" aria-hidden="true">${item.iconHtml}</span>`
        : (item.iconSvg ? `<span class="quick-pick-item-icon" aria-hidden="true">${item.iconSvg}</span>` : '');
      el.innerHTML = `
        <div class="quick-pick-item-main">
          ${iconMarkup}
          <div class="quick-pick-item-content">
            <div class="quick-pick-item-title">${escapeHtml(item.title)}</div>
            ${item.desc ? `<div class="quick-pick-item-desc">${escapeHtml(item.desc)}</div>` : ''}
          </div>
        </div>
      `;
      el.onmousedown = (e) => {
        e.preventDefault();
        closeQuickPick();
        item.action();
      };
      quickPickList.appendChild(el);
    });

    if (quickPickCombobox) quickPickCombobox.syncOptions(quickPickSelectedIndex, { expanded: true, announce: shouldAnnounce });

    // Auto-scroll selected item into view
    const activeItemEl = quickPickList.children[quickPickSelectedIndex];
    if (activeItemEl) {
      activeItemEl.scrollIntoView({ block: 'nearest' });
    }
  }


  // --- Find & Replace & Navigation ---
  let findMatches = [];
  let findSearchedText = null; // the text findMatches was computed from (its offsets mean nothing for any other text)
  let currentMatchIndex = -1;
  let isCaseSensitive = false;
  let isWholeWord = false;
  let isRegex = false;


  // Huge notes: laying out everything before the caret in the mirror costs ~0.45 ms per 1000
  // characters (about 2 s per call at 3 MB, on every pause in typing with the cursor aura on, on
  // Ctrl+J, ...). Above CHAR_MIRROR_FULL_LIMIT characters only a window is measured: from the start
  // of the line CHAR_MIRROR_WINDOW_LINES above the caret's line (fewer if that would be more than
  // CHAR_MIRROR_WINDOW_CHARS characters; the caret's own line is always whole, so `left` and the
  // wrapped row stay exact) down to the caret.
  const CHAR_MIRROR_FULL_LIMIT = (__perfKb.charMirrorFullLimit >= 80000 && __perfKb.charMirrorFullLimit <= 220000)
    ? __perfKb.charMirrorFullLimit
    : 150000;
  const CHAR_MIRROR_WINDOW_LINES = 300;
  const CHAR_MIRROR_WINDOW_CHARS = 40000;

  // Offset where the measured window starts: a line start, at most maxLines lines above the line
  // that holds charIndex and not making the window from there to charIndex longer than maxChars.
  function charMirrorWindowStart(text, charIndex, maxLines, maxChars) {
    // (lastIndexOf clamps a negative fromIndex to 0, hence the explicit guards.)
    let start = charIndex > 0 ? text.lastIndexOf('\n', charIndex - 1) + 1 : 0;
    for (let n = 0; n < maxLines && start > 0; n++) {
      const above = start > 1 ? text.lastIndexOf('\n', start - 2) + 1 : 0;
      if (charIndex - above > maxChars) break;
      start = above;
    }
    return start;
  }

  // True in a huge note when the caret's own line is longer than the window: that line is always measured whole, so locating the
  // caret on a 10 MB line took 0.5 to 1.4 s at every pause in typing. The cursor aura (a soft glow) is not worth that and is skipped.
  function caretLineTooLong(text, caret) {
    try {
      return text.length > CHAR_MIRROR_FULL_LIMIT && caret - charMirrorWindowStart(text, caret, 0, CHAR_MIRROR_WINDOW_CHARS) > CHAR_MIRROR_WINDOW_CHARS;
    } catch (e) {
      return false; // asked before the constants above exist (a page that runs timers while the script is still loading)
    }
  }

  // Height of the skippedLines logical lines that are not measured: their share of the content
  // height the textarea itself reports (wrapped rows included), i.e. the average line height.
  function estimateSkippedHeight(skippedLines, totalLines, contentHeight) {
    if (!(skippedLines > 0 && totalLines > 0 && contentHeight > 0)) return 0;
    return skippedLines * (contentHeight / totalLines);
  }

  // Accurate pixel coordinate calculation (top & left) for character offset in textarea.
  // One hidden off-screen mirror is kept alive per editor; its styles are only
  // re-copied when they can have changed (font size / zoom, theme, window or
  // split-pane resize), instead of running getComputedStyle plus a DOM
  // insert/remove on every single call.
  // In a huge note (see CHAR_MIRROR_FULL_LIMIT) `left` is still exact and so is `top` near the
  // start and the end of the note; elsewhere `top` is an estimate (flagged with estimated: true):
  // exact inside the window, the lines above it counted at the average line height.
  function getCharPixelCoords(charIndex, targetEditor) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return { top: 0, left: 0 };
    try {
      let entry = charMirrors.get(editor);
      if (!entry) {
        const mirror = document.createElement('div');
        mirror.setAttribute('aria-hidden', 'true');
        mirror.style.position = 'absolute';
        mirror.style.visibility = 'hidden';
        mirror.style.pointerEvents = 'none';
        mirror.style.contain = 'layout style';
        mirror.style.top = '0';
        mirror.style.left = '-9999px';
        const span = document.createElement('span');
        span.textContent = '|';
        const range = typeof document.createRange === 'function' ? document.createRange() : null;
        // Only cache once the node is actually in the document: if the host
        // cannot append (e.g. unit-test stub), fall through to the estimate.
        document.body.appendChild(mirror);
        entry = {
          mirror: mirror,
          span: span,
          width: -1,
          generation: -1,
          paddingY: 0,
          cachedText: null,
          textNode: null,
          range: range,
          idleTimer: null,
        };
        charMirrors.set(editor, entry);
      }

      const width = editor.clientWidth;
      if (entry.generation !== charMirrorGeneration || entry.width !== width) {
        const style = window.getComputedStyle(editor);
        const ms = entry.mirror.style;
        entry.paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        ms.width = `${width}px`;
        ms.fontFamily = style.fontFamily;
        ms.fontSize = style.fontSize;
        ms.lineHeight = style.lineHeight;
        ms.padding = style.padding;
        ms.boxSizing = style.boxSizing;
        ms.whiteSpace = style.whiteSpace;
        ms.wordWrap = style.wordWrap;
        ms.tabSize = style.tabSize;
        entry.width = width;
        entry.generation = charMirrorGeneration;
        entry.cachedText = null;
        entry.textNode = null;
      }

      scheduleCharPixelMirrorIdleClear(entry);

      const text = editor.value;
      // substring() semantics for the caret: NaN and negatives mean 0, too large means the end.
      const caret = Math.min(Math.floor(Math.max(charIndex, 0) || 0), text.length);
      if (text.length > CHAR_MIRROR_FULL_LIMIT) {
        entry.cachedText = null;
        entry.textNode = null;
        // Near the end of the note count from the bottom instead: the distance from the caret to
        // the end is measured, and the textarea's own scrollHeight gives the rest exactly.
        const fromBottom = text.length - caret <= CHAR_MIRROR_WINDOW_CHARS && editor.scrollHeight > 0;
        const windowStart = charMirrorWindowStart(text, caret, fromBottom ? 0 : CHAR_MIRROR_WINDOW_LINES, CHAR_MIRROR_WINDOW_CHARS);
        if (windowStart > 0) {
          entry.mirror.textContent = text.substring(windowStart, caret);
          entry.mirror.appendChild(entry.span);
          if (fromBottom) {
            let tail = text.substring(caret);
            // A textarea shows a trailing newline as one more (empty) row; a plain div does not.
            if (tail.charCodeAt(tail.length - 1) === 10) tail += '\u200b';
            if (tail) entry.mirror.appendChild(document.createTextNode(tail));
            return {
              top: Math.round(editor.scrollHeight - (entry.mirror.offsetHeight - entry.span.offsetTop)),
              left: entry.span.offsetLeft
            };
          }
          const skipped = estimateSkippedHeight(
            countNewlines(text, windowStart),
            countNewlines(text) + 1,
            editor.scrollHeight - entry.paddingY
          );
          return { top: Math.round(entry.span.offsetTop + skipped), left: entry.span.offsetLeft, estimated: true };
        }
      } else if (entry.range && typeof entry.range.getClientRects === 'function' && typeof entry.mirror.getBoundingClientRect === 'function') {
        if (entry.cachedText !== text || !entry.textNode || entry.textNode.parentNode !== entry.mirror) {
          entry.mirror.textContent = '';
          const textNode = document.createTextNode(text + '\u200b');
          entry.mirror.appendChild(textNode);
          entry.textNode = textNode;
          entry.cachedText = text;
        }
        const code = text.charCodeAt(caret);
        const isHighSurrogate = code >= 0xd800 && code <= 0xdbff && caret + 1 < text.length;
        entry.range.setStart(entry.textNode, caret);
        entry.range.setEnd(entry.textNode, caret + (isHighSurrogate ? 2 : 1));
        const rects = entry.range.getClientRects();
        if (rects && rects.length > 0) {
          const rect = rects[0];
          const mirrorRect = entry.mirror.getBoundingClientRect();
          return {
            top: Math.round(rect.top - mirrorRect.top),
            left: Math.round(rect.left - mirrorRect.left),
          };
        }
      }

      entry.cachedText = null;
      entry.textNode = null;
      const before = text.substring(0, caret);
      entry.mirror.textContent = before;
      entry.mirror.appendChild(entry.span);

      return { top: entry.span.offsetTop, left: entry.span.offsetLeft };
    } catch (e) {
      const lineNum = editor.value.substring(0, charIndex).split('\n').length;
      return { top: (lineNum - 1) * 22, left: 14 };
    }
  }

  function getCharPixelTop(charIndex, targetEditor) {
    return getCharPixelCoords(charIndex, targetEditor).top;
  }

  // Floating UI that hangs off the caret (Command Bar, inline prompt) must stay on screen: an
  // estimated `top` (huge note) can be far off, so pin it to the visible part of the editor.
  function keepCoordsInView(coords, editor) {
    if (!coords.estimated) return coords;
    const lineHeight = Math.max(22, Math.round(currentFontSize * 1.6));
    const top = Math.min(Math.max(coords.top, editor.scrollTop), editor.scrollTop + editor.clientHeight - lineHeight);
    return { top: top, left: coords.left };
  }

  // A scroll computed from an estimated `top` can miss the caret in a huge note. The browser
  // scrolls a textarea to its caret when the field takes focus, so let it finish the job. It only
  // does that for a collapsed caret, not for a range: collapse to the start, then put the range back.
  function revealCaretInHugeNote(editor) {
    if (editor.value.length <= CHAR_MIRROR_FULL_LIMIT) return;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const direction = editor.selectionDirection;
    editor.setSelectionRange(start, start);
    editor.blur();
    editor.focus();
    editor.setSelectionRange(start, end, direction);
  }

  // Sibling frontend modules (SlotAgent quick selector, JevAction panel docking)
  // need caret pixel coordinates; expose the single implementation rather than
  // letting them duplicate the mirror-measurement logic.
  window.getCharPixelCoords = getCharPixelCoords;

  // --- Subtle Cursor Aura (Ambient Affordance Engine) ---

  function hideCursorAura(immediate) {
    clearTimeout(cursorAuraTimer);
    clearTimeout(cursorAuraFadeTimer);
    if (!cursorAuraEl || !cursorAuraEl.classList.contains('active')) return;
    if (immediate) {
      cursorAuraEl.style.transition = 'none';
      cursorAuraEl.style.animation = 'none';
      cursorAuraEl.classList.remove('active');
    } else {
      cursorAuraEl.classList.remove('active');
    }
  }

  function triggerCursorAuraDebounced() {
    hideCursorAura(false);
    if (!config.general || config.general.cursorAura === false) return;
    const editor = getActiveEditor();
    if (isPreviewMode || !editor) return;

    cursorAuraTimer = setTimeout(() => {
      showCursorAura();
    }, CURSOR_AURA_IDLE_DELAY);
  }

  function showCursorAura() {
    if (!config.general || config.general.cursorAura === false) return;
    const editor = getActiveEditor();
    if (isPreviewMode || !editor || !cursorAuraEl) return;

    // Only activate if active editor is focused or window has focus
    if (document.activeElement !== editor && !document.hasFocus()) return;

    // Ensure cursorAuraEl is appended to the editor pane (above line-numbers and text)
    const targetPane = (isSplitMode && editor === editorSecondary) ? secondaryEditorPane : editorPane;
    if (targetPane && cursorAuraEl.parentElement !== targetPane) {
      targetPane.appendChild(cursorAuraEl);
    }

    const cursorPos = editor.selectionStart;
    if (caretLineTooLong(editor.value, cursorPos)) {
      hideCursorAura(true);
      return;
    }
    const coords = getCharPixelCoords(cursorPos, editor);

    // Calculate position relative to editorPane considering textarea scroll and offsets
    const editorWrapper = editor.parentElement;
    const offsetX = editorWrapper ? editorWrapper.offsetLeft : 0;
    const offsetY = editorWrapper ? editorWrapper.offsetTop : 0;
    const x = offsetX + coords.left - editor.scrollLeft;
    const y = offsetY + coords.top - editor.scrollTop + 10; // align with middle of font line

    // Verify coordinates are within editor viewport
    const innerX = coords.left - editor.scrollLeft;
    const innerY = coords.top - editor.scrollTop;
    if (innerX < 0 || innerX > editor.clientWidth || innerY < 0 || innerY > editor.clientHeight) {
      hideCursorAura(true);
      return;
    }

    const auraSize = Math.max(160, Math.min(260, Math.round(currentFontSize * 14)));
    const halfAura = auraSize / 2;
    const paneW = targetPane ? targetPane.clientWidth : editor.clientWidth;
    const paneH = targetPane ? targetPane.clientHeight : editor.clientHeight;
    const clampedX = paneW > auraSize ? Math.max(halfAura, Math.min(paneW - halfAura, x)) : Math.min(Math.max(0, x), paneW);
    const clampedY = paneH > auraSize ? Math.max(halfAura, Math.min(paneH - halfAura, y)) : Math.min(Math.max(0, y), paneH);
    cursorAuraEl.style.width = `${auraSize}px`;
    cursorAuraEl.style.height = `${auraSize}px`;
    cursorAuraEl.style.background = 'var(--aura-gradient)';
    cursorAuraEl.style.left = `${clampedX}px`;
    cursorAuraEl.style.top = `${clampedY}px`;

    // Avoid flashing if already actively visible at the position
    if (cursorAuraEl.classList.contains('active')) {
      return;
    }

    // Smoothly fade in with CSS keyframe animation from 0%
    cursorAuraEl.style.transition = '';
    cursorAuraEl.style.animation = '';
    cursorAuraEl.classList.remove('active');
    void cursorAuraEl.offsetWidth; // Force clean animation restart
    cursorAuraEl.classList.add('active');
  }

  // What Ctrl+F / Ctrl+Shift+F put in their search box (scrap_quote.js): the selection - in the editor or
  // in a preview pane - or, for the scrap search only (allowWord), the word just before the caret.
  // Call it before focus moves into the search box.
  function getSearchSeed(allowWord) {
    const active = document.activeElement;
    const inEditor = active === editorEl || (!!editorSecondary && active === editorSecondary);
    if (!inEditor && window.getSelection) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.anchorNode) {
        const node = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
        const inPreview = !!node && ((previewPane && previewPane.contains(node)) ||
          (secondaryPreviewPane && secondaryPreviewPane.contains(node)));
        if (inPreview) {
          // Selection.toString() is empty when the page has lost focus; the range's own text is not.
          return window.ScrapQuote.seedFromSelection(sel.toString() || (sel.rangeCount ? sel.getRangeAt(0).toString() : ''));
        }
      }
    }
    const editor = inEditor ? active : getActiveEditor();
    // A hidden editor (the preview covers it) keeps a stale selection and caret: they are not what the user sees.
    if (!editor || editor.getClientRects().length === 0) return '';
    return window.ScrapQuote.searchSeed(editor.value, editor.selectionStart, editor.selectionEnd, allowWord);
  }

  let findBarEpoch = 0;

  async function openFindBar(showReplace = false) {
    const epoch = ++findBarEpoch;
    if (!window.FindReplaceEngine || !window.ScrapQuote) {
      try {
        await ensureFeature('search');
      } catch (_) {}
      if (epoch !== findBarEpoch) return;
    }
    const seed = window.ScrapQuote ? getSearchSeed(false) : '';
    const wasOpen = !findReplaceBar.classList.contains('hidden');
    findReplaceBar.classList.remove('hidden');
    if (showReplace) {
      replaceRow.classList.remove('hidden');
      btnToggleReplace.textContent = '▼';
    }
    if (seed && !(wasOpen && findInput.value)) findInput.value = seed;
    searchMatches();
    if (showReplace && findInput.value) {
      replaceInput.focus();
      replaceInput.select();
    } else {
      findInput.focus();
      findInput.select();
    }
  }

  function closeFindBar() {
    findBarEpoch++;
    cancelPendingSearch();
    hideFindMark();
    findReplaceBar.classList.add('hidden');
    findMatches = [];
    findSearchedText = null;
    currentMatchIndex = -1;
    const editor = getActiveEditor();
    if (editor) editor.focus();
  }

  function toggleReplaceRow() {
    const isHidden = replaceRow.classList.toggle('hidden');
    btnToggleReplace.textContent = isHidden ? '▶' : '▼';
    if (!isHidden) {
      replaceInput.focus();
    }
  }

  // searchMatches() scans the whole document with a RegExp and collects every
  // match; running it on each keystroke in the Find box stalls typing on large
  // notes. Debounce it, and flush before anything that acts on the match list.
  const FIND_DEBOUNCE_MS = (__perfKb.findDebounceMs >= 40 && __perfKb.findDebounceMs <= 180)
    ? __perfKb.findDebounceMs
    : 120;
  let findSearchTimer = null;

  function searchMatchesDebounced() {
    clearTimeout(findSearchTimer);
    findSearchTimer = setTimeout(() => {
      findSearchTimer = null;
      searchMatches();
    }, FIND_DEBOUNCE_MS);
  }

  function flushPendingSearch() {
    if (findSearchTimer) {
      clearTimeout(findSearchTimer);
      findSearchTimer = null;
      searchMatches();
    }
  }

  function cancelPendingSearch() {
    clearTimeout(findSearchTimer);
    findSearchTimer = null;
  }

  // The match list is offsets into the text as it was when the search ran. Typing, pasting, undo or an AI edit changes that text
  // without running a search, and selecting or replacing at the old offsets would hit unrelated characters. So whatever acts on
  // the list first searches again when the text is no longer the one the list was made from (comparing two strings costs far less
  // than a search). A list that is still good is left alone, so the match the person navigated to stays current.
  function ensureFreshMatches() {
    flushPendingSearch();
    const editor = getActiveEditor();
    const text = editor ? editor.value : '';
    if (findMatches.length === 0 || text !== findSearchedText) searchMatches();
  }

  // Search and replace regex/word-boundary/expansion helpers live in js/find_replace_engine.js.
  function searchMatches() {
    cancelPendingSearch();
    hideFindMark(); // a new search: the box drawn for the old current match no longer says anything
    const query = findInput.value;
    if (!query) {
      findMatches = [];
      findSearchedText = null;
      currentMatchIndex = -1;
      findCount.textContent = '0/0';
      return;
    }

    const engine = window.FindReplaceEngine;
    if (!engine) {
      ensureFeature('search').then(() => {
        if (window.FindReplaceEngine && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
          searchMatches();
        }
      }).catch(() => {});
      return;
    }

    const editor = getActiveEditor();
    const text = editor ? editor.value : '';
    findMatches = [];
    findSearchedText = text;

    try {
      const regex = engine.buildFindRegex(query, isRegex, isCaseSensitive);
      engine.scanFindMatches(text, regex, isWholeWord, (match) => {
        findMatches.push({ start: match.index, end: match.index + match[0].length });
      });
    } catch (e) {
      findCount.textContent = '!';
      return;
    }

    if (findMatches.length === 0) {
      currentMatchIndex = -1;
      findCount.textContent = '0/0';
    } else {
      const cursorPos = editor ? editor.selectionStart : 0;
      let closestIdx = findMatches.findIndex(m => m.start >= cursorPos);
      if (closestIdx === -1) closestIdx = 0;
      currentMatchIndex = closestIdx;
      findCount.textContent = `${currentMatchIndex + 1}/${findMatches.length}`;
    }
  }

  function goToMatch(index) {
    if (findMatches.length === 0) return;
    const editor = getActiveEditor();
    if (!editor) return;

    currentMatchIndex = (index + findMatches.length) % findMatches.length;
    const match = findMatches[currentMatchIndex];
    // Asked from inside the find bar (Enter in the box, the arrow buttons, Replace): the focus stays there, so the next Enter goes
    // on to the next match. Moving it into the note made the second Enter replace the selected match with a line break (and
    // Shift+Enter insert a blank line). The note paints its selection only while it is focused, so the match is drawn behind the
    // text instead (showFindMark). From anywhere else (F3 in the note) the note takes the focus, as before.
    const prevFocus = document.activeElement;
    const keepFocus = isFocusInFindBar();
    if (!keepFocus) editor.focus();
    editor.setSelectionRange(match.start, match.end);

    const startCoords = getCharPixelCoords(match.start, editor);
    const charTop = startCoords.top;
    const viewHeight = editor.clientHeight;
    // Find bar height + top margin is ~75px. We reserve ~80px top buffer so match is not hidden underneath it. The header bar is an
    // overlay over the top of the first pane (the find bar sits under it), the status bar over the bottom of both.
    const ov = overlayInsets(editor);
    const topReserved = ov.top + 85;
    const currentScroll = editor.scrollTop;
    const charBottom = charTop + 24;

    // Check if match is already comfortably in view outside the find bar area
    const isVisible = (charTop >= currentScroll + topReserved) && (charBottom <= currentScroll + viewHeight - ov.bottom - 20);
    if (!isVisible) {
      // Center the match in the visible area below the find bar
      const availableHeight = Math.max(100, viewHeight - topReserved);
      const targetScroll = Math.max(0, charTop - topReserved - Math.floor(availableHeight / 3));
      editor.scrollTop = targetScroll;
      if (editor === editorSecondary) {
        if (secondaryLineNumbers) secondaryLineNumbers.scrollTop = targetScroll;
      } else {
        if (lineNumbersEl) lineNumbersEl.scrollTop = targetScroll;
      }
    }
    revealCaretInHugeNote(editor); // (focuses the note for a moment in a huge note)
    if (keepFocus) {
      if (prevFocus && document.activeElement !== prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
      showFindMark(editor, match.start, match.end, startCoords);
    }

    findCount.textContent = `${currentMatchIndex + 1}/${findMatches.length}`;
  }

  function isFocusInFindBar() {
    const active = document.activeElement;
    return !!(active && findReplaceBar && findReplaceBar.contains(active));
  }

  // The boxes for a match that runs from coordinate c0 (its first character) to c1 (just after its last one): one box when both are
  // on the same row, otherwise the tail of the first row, the whole rows between, and the head of the last row (left out when empty).
  function findMarkRects(c0, c1, lineHeight, padLeft, rightEdge, maxRows) {
    const rows = Math.max(1, Math.round((c1.top - c0.top) / lineHeight) + 1);
    if (rows === 1) return [{ top: c0.top, left: c0.left, width: Math.max(2, c1.left - c0.left), height: lineHeight }];
    const rects = [];
    for (let i = 0; i < Math.min(rows, maxRows); i++) {
      const left = i === 0 ? c0.left : padLeft;
      const right = i === rows - 1 ? c1.left : rightEdge;
      if (right - left >= 1) rects.push({ top: c0.top + i * lineHeight, left: left, width: right - left, height: lineHeight });
    }
    return rects;
  }

  // The current match while the focus is in the find bar: a textarea paints its selection only while it has the focus, and the
  // focus has to stay in the find box (see goToMatch), so the match is drawn as boxes behind the note's text instead (one per row;
  // a very long match is cut off after FIND_MARK_MAX_ROWS rows). Nothing exists until a match is shown from the find bar. It is
  // taken away by everything that could make it point at other text: typing, the note taking the focus (its own selection is
  // painted then), a new search, closing the bar, a resize, and any change of the marked text however it came about (a poll runs
  // only while the mark is shown). Not drawn in a huge note (over CHAR_MIRROR_FULL_LIMIT characters), whose row positions are only
  // estimated and whose measuring would cost more than the cue is worth: there the match is just selected.
  const FIND_MARK_MAX_ROWS = 60;
  let findMark = null; // { editor, layer, timer, onScroll, onHide } while shown

  function hideFindMark() {
    const m = findMark;
    if (!m) return;
    findMark = null;
    clearInterval(m.timer);
    m.editor.removeEventListener('scroll', m.onScroll);
    m.editor.removeEventListener('input', m.onHide);
    m.editor.removeEventListener('focus', m.onHide);
    if (m.layer.parentNode) m.layer.parentNode.removeChild(m.layer);
  }

  function showFindMark(editor, start, end, startCoords) {
    hideFindMark();
    const wrap = editor.parentElement;
    // (the length of the text the list was made from is the note's length now: no second read of a big textarea's value)
    if (!wrap || !(end > start) || (findSearchedText || '').length > CHAR_MIRROR_FULL_LIMIT) return;
    try {
      const cs = window.getComputedStyle(editor);
      const lineHeight = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.6) || 22.4;
      const c0 = startCoords || getCharPixelCoords(start, editor);
      const c1 = getCharPixelCoords(end, editor);
      if (c0.estimated || c1.estimated) return;
      const rects = findMarkRects(c0, c1, lineHeight, parseFloat(cs.paddingLeft) || 0,
        editor.clientWidth - (parseFloat(cs.paddingRight) || 0), FIND_MARK_MAX_ROWS);
      if (rects.length === 0) return;
      if (window.getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';

      const layer = document.createElement('div');
      layer.className = 'find-match-layer';
      layer.setAttribute('aria-hidden', 'true');
      layer.style.left = editor.offsetLeft + 'px';
      layer.style.top = editor.offsetTop + 'px';
      layer.style.width = editor.offsetWidth + 'px';
      layer.style.height = editor.offsetHeight + 'px';
      const inner = document.createElement('div');
      inner.className = 'find-match-inner';
      const follow = () => { inner.style.transform = 'translateY(' + (-(editor.scrollTop || 0)) + 'px)'; };
      follow();
      rects.forEach((r) => {
        const box = document.createElement('div');
        box.className = 'find-match-rect';
        box.style.left = r.left + 'px';
        box.style.top = r.top + 'px';
        box.style.width = r.width + 'px';
        box.style.height = r.height + 'px';
        inner.appendChild(box);
      });
      layer.appendChild(inner);
      wrap.appendChild(layer);

      const marked = editor.value.substring(start, end);
      const width = editor.clientWidth;
      findMark = { editor: editor, layer: layer, timer: null, onScroll: follow, onHide: () => hideFindMark() };
      findMark.timer = setInterval(() => {
        if (editor.value.substring(start, end) !== marked || editor.clientWidth !== width) hideFindMark();
      }, 300);
      editor.addEventListener('scroll', follow, { passive: true });
      editor.addEventListener('input', findMark.onHide);
      editor.addEventListener('focus', findMark.onHide);
    } catch (e) {
      hideFindMark(); // a visual cue only: the match is still selected in the note
    }
  }

  function findNext() {
    ensureFreshMatches();
    if (findMatches.length === 0) return;

    const editor = getActiveEditor();
    const m = findMatches[currentMatchIndex];
    if (editor && m && (editor.selectionStart !== m.start || editor.selectionEnd !== m.end)) {
      goToMatch(currentMatchIndex);
    } else {
      goToMatch(currentMatchIndex + 1);
    }
  }

  function findPrev() {
    ensureFreshMatches();
    if (findMatches.length === 0) return;

    const editor = getActiveEditor();
    const m = findMatches[currentMatchIndex];
    if (editor && m && (editor.selectionStart !== m.start || editor.selectionEnd !== m.end)) {
      goToMatch(currentMatchIndex);
    } else {
      goToMatch(currentMatchIndex - 1);
    }
  }

  function replaceOne() {
    if (!window.FindReplaceEngine) {
      ensureFeature('search').then(() => {
        if (window.FindReplaceEngine && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
          replaceOne();
        }
      }).catch(() => {});
      return;
    }
    ensureFreshMatches(); // (offsets of an earlier search would replace whatever sits there now)
    if (findMatches.length === 0 || currentMatchIndex === -1) return;

    const editor = getActiveEditor();
    if (!editor) return;

    const m = findMatches[currentMatchIndex];
    const repVal = replaceInput.value || '';

    const nextSearchPos = m.start + repVal.length;
    // One undo step (a `.value =` would empty the undo history). The edit needs the note focused for a moment; the focus goes
    // back to where it was so that Enter in the replace box can go on to the next match.
    const prevFocus = document.activeElement;
    replaceRangeWithUndo(editor, m.start, m.end, repVal);
    clearTimeout(autocompleteTimer); // the edit's input event asked for a ghost suggestion; a replacement is not typing
    if (prevFocus && prevFocus !== editor && typeof prevFocus.focus === 'function') prevFocus.focus();
    const tab = getActiveTab();
    if (tab) {
      tab.content = editor.value;
      tab.isDirty = true;
      renderTabs();
    }
    if (editor === editorSecondary) {
      updateSecondaryLineNumbers();
    } else {
      updateLineNumbers();
    }
    scheduleUpdateStatusBar();
    saveSessionDebounced();

    // Re-run search matches on new content
    searchMatches();
    if (findMatches.length > 0) {
      let nextIdx = findMatches.findIndex(match => match.start >= nextSearchPos);
      if (nextIdx === -1) nextIdx = 0;
      goToMatch(nextIdx);
    } else {
      currentMatchIndex = -1;
      findCount.textContent = '0/0';
    }
  }

  function replaceAll() {
    if (!window.FindReplaceEngine) {
      ensureFeature('search').then(() => {
        if (window.FindReplaceEngine && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
          replaceAll();
        }
      }).catch(() => {});
      return;
    }
    ensureFreshMatches();
    if (findMatches.length === 0) return;

    const editor = getActiveEditor();
    if (!editor) return;

    const query = findInput.value;
    const repVal = replaceInput.value || '';
    const text = editor.value;
    const engine = window.FindReplaceEngine;

    try {
      const regex = engine.buildFindRegex(query, isRegex, isCaseSensitive);
      // Plain mode puts the replacement in as typed, like Replace (one) does; only regex mode expands "$1" / "$&".
      let replaced;
      if (!isWholeWord) {
        replaced = text.replace(regex, isRegex ? repVal : () => repVal);
      } else {
        // Whole word keeps only some of the regex's matches (the same ones the search counted), so the text is put together by hand.
        const parts = [];
        let from = 0;
        engine.scanFindMatches(text, regex, true, (m) => {
          parts.push(text.substring(from, m.index), isRegex ? engine.expandReplacement(repVal, m, text) : repVal);
          from = m.index + m[0].length;
        });
        replaced = parts.join('') + text.substring(from);
      }
      if (replaced !== text) {
        // One undo step, and only the stretch from the first change to the last goes through the editor (a whole-note
        // replacement of a big note would be slow and would fill the undo history with a copy of the note).
        const span = changedSpan(text, replaced);
        const prevFocus = document.activeElement;
        replaceRangeWithUndo(editor, span.from, span.oldEnd, replaced.substring(span.from, span.newEnd));
        clearTimeout(autocompleteTimer);
        if (prevFocus && prevFocus !== editor && typeof prevFocus.focus === 'function') prevFocus.focus();
      }
      const tab = getActiveTab();
      if (tab) {
        tab.content = editor.value;
        tab.isDirty = true;
        renderTabs();
      }
      if (editor === editorSecondary) {
        updateSecondaryLineNumbers();
      } else {
        updateLineNumbers();
      }
      scheduleUpdateStatusBar();
      saveSessionDebounced();
      searchMatches();
    } catch (e) {
      console.warn('Replace all regex error:', e);
    }
  }

  // Makes `dst` (one pane) show the text of `src` (the other pane of the same note). Assigning `.value` puts the caret at the end of
  // the note, so the pane the person had put their caret in lost it whenever the other pane changed (typing there, an answer
  // arriving). Only the stretch that differs is replaced, and the selection is kept in step with it ('preserve').
  function mirrorEditorText(dst, src) {
    const from = dst.value;
    const to = src.value;
    if (from === to) return;
    if (typeof dst.setRangeText !== 'function') {
      dst.value = to;
      return;
    }
    const span = changedSpan(from, to);
    dst.setRangeText(to.substring(span.from, span.newEnd), span.from, span.oldEnd, 'preserve');
  }

  // The stretch that differs between two texts: text.substring(from, oldEnd) became next.substring(from, newEnd). Never cuts a
  // surrogate pair in two (an emoji that changes into another one).
  function changedSpan(text, next) {
    const max = Math.min(text.length, next.length);
    let from = 0;
    while (from < max && text.charCodeAt(from) === next.charCodeAt(from)) from++;
    let tail = 0;
    while (tail < max - from && text.charCodeAt(text.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)) tail++;
    const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF;
    const isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;
    if (from > 0 && isHigh(text.charCodeAt(from - 1))) from--;
    if (tail > 0 && isLow(text.charCodeAt(text.length - tail))) tail--;
    return { from: from, oldEnd: text.length - tail, newEnd: next.length - tail };
  }

  // Find & Replace Input and Button Events
  findInput.addEventListener('input', searchMatchesDebounced);
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (isImeComposingKey(e)) return; // the Enter that confirms a conversion belongs to the IME (WKWebView sends it as a plain Enter)
      e.preventDefault();
      e.stopPropagation(); // the key is answered here: the note's line shortcuts (Shift+Enter = a line below) must not see it too
      if (e.shiftKey) findPrev();
      else findNext();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // one Esc closes one panel (see the ask bar)
      closeFindBar();
    }
  });

  replaceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (isImeComposingKey(e)) return; // else the half-typed kana is what replaces the match
      e.preventDefault();
      replaceOne();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // one Esc closes one panel (see the ask bar)
      closeFindBar();
    }
  });

  btnToggleReplace.onclick = toggleReplaceRow;
  btnFindCase.onclick = () => {
    isCaseSensitive = !isCaseSensitive;
    btnFindCase.classList.toggle('active', isCaseSensitive);
    btnFindCase.setAttribute('aria-pressed', String(isCaseSensitive)); // on/off for a screen reader, not only the colour
    searchMatches();
  };
  btnFindWord.onclick = () => {
    isWholeWord = !isWholeWord;
    btnFindWord.classList.toggle('active', isWholeWord);
    btnFindWord.setAttribute('aria-pressed', String(isWholeWord));
    searchMatches();
  };
  btnFindRegex.onclick = () => {
    isRegex = !isRegex;
    btnFindRegex.classList.toggle('active', isRegex);
    btnFindRegex.setAttribute('aria-pressed', String(isRegex));
    searchMatches();
  };
  btnFindPrev.onclick = findPrev;
  btnFindNext.onclick = findNext;
  btnFindClose.onclick = closeFindBar;
  btnReplaceOne.onclick = replaceOne;
  btnReplaceAll.onclick = replaceAll;

  // navigator.clipboard needs a secure context and a user gesture; some webviews refuse it, so
  // fall back to a throw-away textarea + execCommand. Resolves to whether anything was copied.
  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through to the legacy path */ }
    const previouslyFocused = document.activeElement;
    const scratch = document.createElement('textarea');
    scratch.value = text;
    scratch.setAttribute('readonly', '');
    scratch.style.position = 'fixed';
    scratch.style.opacity = '0';
    document.body.appendChild(scratch);
    scratch.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (e) { copied = false; }
    document.body.removeChild(scratch);
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
    return copied;
  }

  // --- Toolbar / right-click menu layout (chrome_layout.js) ---
  // Which items are shown and in what order. A layout nobody customised costs nothing: applyAll
  // returns before touching the DOM.
  function applyChromeLayout() {
    if (window.ChromeLayout) window.ChromeLayout.applyAll(config);
    if (typeof recomputeHeaderOverflow === 'function') recomputeHeaderOverflow();
  }

  // The settings rows are built only when the section is opened (and redrawn after a language change).
  function renderLayoutEditors() {
    const layoutApi = window.ChromeLayout;
    const layoutToolbarHostEl = getLayoutToolbarHostEl();
    const layoutContextHostEl = getLayoutContextHostEl();
    if (!layoutApi || !layoutToolbarHostEl || !layoutContextHostEl) return;
    const opts = { labels: { up: t('layoutMoveUp'), down: t('layoutMoveDown'), locked: t('layoutAlwaysShown') } };
    layoutApi.renderEditor('toolbar', layoutToolbarHostEl, layoutApi.ensureLayout(config, 'toolbar'), opts);
    layoutApi.renderEditor('context', layoutContextHostEl, layoutApi.ensureLayout(config, 'context'), opts);
  }

  // The editor lives in a section that folds like the others (settings_compact.js wraps it in details.settings-section); its rows
  // are built when that section opens. toggle does not bubble, so listen in the capture phase.
  function layoutSectionOpen() {
    const layoutDetailsEl = getLayoutDetailsEl();
    const section = layoutDetailsEl && layoutDetailsEl.closest ? layoutDetailsEl.closest('details.settings-section') : null;
    return !!(section && section.open);
  }
  document.addEventListener('toggle', (e) => {
    const t0 = e.target;
    const layoutDetailsEl = getLayoutDetailsEl();
    if (t0 && t0.matches && t0.matches('details.settings-section') && layoutDetailsEl && t0.contains(layoutDetailsEl) && t0.open) renderLayoutEditors();
  }, true);

  // --- Go to Line Modal ---
  let gotoLineBound = false;
  function bindGotoLineModalControlsOnce() {
    if (gotoLineBound) return;
    const modalGotoClose = getModalGotoClose();
    const btnGotoCancel = getBtnGotoCancel();
    const btnGotoConfirm = getBtnGotoConfirm();
    const gotoLineInput = getGotoLineInput();
    if (!modalGotoClose || !btnGotoCancel || !btnGotoConfirm || !gotoLineInput) return;
    gotoLineBound = true;
    modalGotoClose.onclick = closeGotoLineModal;
    btnGotoCancel.onclick = closeGotoLineModal;
    btnGotoConfirm.onclick = executeGotoLine;
    gotoLineInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        executeGotoLine();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // one Esc closes one panel (see the ask bar)
        closeGotoLineModal();
      }
    });
  }

  async function openGotoLineModal() {
    const editor = getActiveEditor();
    if (!editor) return;
    await Promise.all([
      ensureModalHydrated('goto-line-modal', 'partials/goto-line-modal.html', bindGotoLineModalControlsOnce),
      ensureFeature('editorTools')
    ]);
    const gotoLineModal = getGotoLineModal();
    const gotoLineInput = getGotoLineInput();
    if (!gotoLineModal || !gotoLineInput) return;
    const gl = window.GotoLine;
    const lines = gl ? gl.getEditorLineCount(editor.value) : editor.value.split('\n').length;
    const curLine = gl ? gl.getEditorCurrentLine(editor.value, editor.selectionStart) : editor.value.substring(0, editor.selectionStart).split('\n').length;
    gotoLineInput.max = lines;
    gotoLineInput.value = curLine;
    gotoLineModal.classList.remove('hidden');
    gotoLineInput.focus();
    gotoLineInput.select();
  }

  function closeGotoLineModal() {
    const gotoLineModal = getGotoLineModal();
    if (gotoLineModal) gotoLineModal.classList.add('hidden');
    const editor = getActiveEditor();
    if (editor) editor.focus();
  }

  function gotoLineNumber(targetLine) {
    const editor = getActiveEditor();
    if (!editor) return;
    const gl = window.GotoLine;
    const pos = gl ? gl.calculateTargetPosition(editor.value, targetLine) : null;
    let charPos;
    if (pos) {
      charPos = pos.charPos;
    } else if (!isNaN(targetLine) && targetLine >= 1) {
      const lines = editor.value.split('\n');
      const clampedLine = Math.min(targetLine, lines.length);
      charPos = 0;
      for (let i = 0; i < clampedLine - 1; i++) {
        charPos += lines[i].length + 1;
      }
    } else {
      return;
    }
    editor.focus();
    editor.setSelectionRange(charPos, charPos);
    const targetY = getCharPixelTop(charPos, editor);
    const viewHeight = editor.clientHeight;
    const targetScroll = Math.max(0, targetY - Math.floor(viewHeight / 3));
    editor.scrollTop = targetScroll;
    if (editor === editorSecondary) {
      if (secondaryLineNumbers) secondaryLineNumbers.scrollTop = targetScroll;
    } else {
      if (lineNumbersEl) lineNumbersEl.scrollTop = targetScroll;
      if (ghostSuggestion) syncGhostScroll();
    }
    revealCaretInHugeNote(editor);
  }

  function flashEditorLine(lineNum) {
    // (The gutter is blocks of 1000 numbers, not one element per line: nothing to flash there.)
    editorEl.classList.remove('scrap-flash-highlight');
    void editorEl.offsetWidth;
    editorEl.classList.add('scrap-flash-highlight');
    setTimeout(() => editorEl.classList.remove('scrap-flash-highlight'), 1600);
  }

  function executeGotoLine() {
    const gotoLineInput = getGotoLineInput();
    if (!gotoLineInput) return;
    const targetLine = parseInt(gotoLineInput.value, 10);
    gotoLineNumber(targetLine);
    closeGotoLineModal();
  }

  // --- Pinnable Document Outline Drawer & Multi-View Heading Jump ---
  const OUTLINE_PIN_STORAGE_KEY = 'syki_outline_pinned_v1';
  let outlineDrawer = null;
  let outlineRefreshTimer = null;
  let outlineActiveTimer = null;
  let outlinePinned = false;
  try {
    outlinePinned = localStorage.getItem(OUTLINE_PIN_STORAGE_KEY) === '1';
  } catch (e) { /* ignore storage errors */ }

  function getOutlineSourceContent() {
    const view = window.ViewLayout
      ? window.ViewLayout.viewOf({ isPreviewMode, isSplitMode, secondaryViewMode })
      : 'page';
    if (view === 'pair' && activePane === 'secondary' && editorSecondary) {
      return editorSecondary.value || '';
    }
    if (editorEl) return editorEl.value || '';
    const tab = getActiveTab();
    return tab ? (tab.content || '') : '';
  }

  function getCurrentEditorLine() {
    const editor = getActiveEditor() || editorEl;
    if (!editor) return 1;
    const text = editor.value || '';
    const pos = Math.max(0, Math.min(text.length, editor.selectionStart || 0));
    let line = 1;
    for (let i = 0; i < pos; i++) {
      if (text.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  function findAnchorElementInPane(pane, rawId) {
    if (!pane || !rawId) return null;
    const candidates = [rawId];
    try {
      const decoded = decodeURIComponent(rawId);
      if (decoded && decoded !== rawId) candidates.push(decoded);
    } catch (e) { /* ignore malformed URI sequences */ }
    for (let c = 0; c < candidates.length; c++) {
      const id = candidates[c];
      const byAttr = pane.querySelectorAll('[id]');
      for (let i = 0; i < byAttr.length; i++) {
        if (byAttr[i].id === id) return byAttr[i];
      }
    }
    return null;
  }

  let outlineScrollSyncTimer = null;
  function suppressPreviewScrollSync(durationMs) {
    isSyncingPreviewScroll = true;
    isSyncingEditorScroll = true;
    if (outlineScrollSyncTimer) clearTimeout(outlineScrollSyncTimer);
    outlineScrollSyncTimer = setTimeout(() => {
      outlineScrollSyncTimer = null;
      isSyncingPreviewScroll = false;
      isSyncingEditorScroll = false;
    }, durationMs || 450);
  }

  function scrollPreviewToAnchor(pane, slug, opts) {
    if (!pane || !slug) return false;
    const target = findAnchorElementInPane(pane, slug);
    if (!target) return false;
    const paneRect = pane.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const headerInset = 52; // keep heading cleanly below the floating header bar
    const nextTop = Math.max(0, pane.scrollTop + (targetRect.top - paneRect.top) - headerInset);
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const smooth = !!(opts && opts.smooth && !reduceMotion);
    if (pane === secondaryPreviewPane) {
      suppressPreviewScrollSync(smooth ? 550 : 80);
    }
    const behavior = smooth ? 'smooth' : 'auto';
    if (typeof pane.scrollTo === 'function') {
      pane.scrollTo({ top: nextTop, behavior: behavior });
    } else {
      pane.scrollTop = nextTop;
    }
    return true;
  }

  function jumpToHeading(heading) {
    if (!heading) return;
    const view = window.ViewLayout
      ? window.ViewLayout.viewOf({ isPreviewMode, isSplitMode, secondaryViewMode })
      : 'page';

    if (view === 'side' && secondaryPreviewPane) {
      suppressPreviewScrollSync(550);
    }
    if (view === 'page' || view === 'pair' || view === 'side' || view === 'agent') {
      gotoLineNumber(heading.line);
    }
    if (view === 'side' && secondaryPreviewPane) {
      scrollPreviewToAnchor(secondaryPreviewPane, heading.slug, { smooth: true });
    } else if (view === 'preview' && previewPane) {
      scrollPreviewToAnchor(previewPane, heading.slug, { smooth: true });
    }

    if (outlineDrawer && outlineDrawer.isOpen() && window.DocOutline) {
      const list = outlineDrawer.getHeadings();
      const idx = list.findIndex((h) => h.line === heading.line && h.slug === heading.slug);
      if (idx >= 0) outlineDrawer.setActiveIndex(idx);
    }
  }

  function applyOutlinePinnedState(pinned) {
    outlinePinned = !!pinned;
    try {
      localStorage.setItem(OUTLINE_PIN_STORAGE_KEY, outlinePinned ? '1' : '0');
    } catch (e) { /* ignore storage errors */ }
    const active = !!(outlineDrawer && outlineDrawer.isOpen() && outlinePinned);
    document.body.classList.toggle('outline-pinned', active);
    if (isSplitMode) applySplitRatio();
  }

  function syncOutlineButtonState() {
    if (!btnOutline) return;
    const open = !!(outlineDrawer && outlineDrawer.isOpen());
    btnOutline.classList.toggle('active', open);
    btnOutline.setAttribute('aria-pressed', open ? 'true' : 'false');
  }

  function computeActiveOutlineIndex(headings) {
    if (!window.DocOutline || !Array.isArray(headings) || headings.length === 0) return -1;
    const view = window.ViewLayout
      ? window.ViewLayout.viewOf({ isPreviewMode, isSplitMode, secondaryViewMode })
      : 'page';
    if (view === 'preview' && previewPane) {
      return findActiveHeadingIndexFromPreview(previewPane, headings);
    }
    return window.DocOutline.findActiveHeadingIndex(headings, getCurrentEditorLine());
  }

  function findActiveHeadingIndexFromPreview(pane, headings) {
    if (!pane || !headings || headings.length === 0) return -1;
    const paneTop = pane.getBoundingClientRect().top + 72;
    let activeIdx = 0;
    for (let i = 0; i < headings.length; i++) {
      const el = findAnchorElementInPane(pane, headings[i].slug);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= paneTop) {
        activeIdx = i;
      } else {
        break;
      }
    }
    return activeIdx;
  }

  function refreshOutlineNow() {
    if (!outlineDrawer || !outlineDrawer.isOpen() || !window.DocOutline) return;
    const headings = window.DocOutline.parseHeadings(getOutlineSourceContent());
    const activeIdx = computeActiveOutlineIndex(headings);
    outlineDrawer.render(headings, activeIdx);
  }

  function scheduleOutlineRefresh() {
    if (!outlineDrawer || !outlineDrawer.isOpen()) return;
    if (outlineRefreshTimer) clearTimeout(outlineRefreshTimer);
    outlineRefreshTimer = setTimeout(() => {
      outlineRefreshTimer = null;
      refreshOutlineNow();
    }, 150);
  }

  function scheduleOutlineActiveSync(fromPreviewPane) {
    if (!outlineDrawer || !outlineDrawer.isOpen() || !window.DocOutline) return;
    if (outlineActiveTimer) clearTimeout(outlineActiveTimer);
    outlineActiveTimer = setTimeout(() => {
      outlineActiveTimer = null;
      if (!outlineDrawer || !outlineDrawer.isOpen()) return;
      const headings = outlineDrawer.getHeadings();
      if (!headings || headings.length === 0) return;
      const nextIdx = fromPreviewPane
        ? findActiveHeadingIndexFromPreview(fromPreviewPane, headings)
        : window.DocOutline.findActiveHeadingIndex(headings, getCurrentEditorLine());
      outlineDrawer.setActiveIndex(nextIdx);
    }, 120);
  }

  async function ensureOutlineDrawer() {
    await ensureDeferredBootCss();
    await ensureFeature('outline');
    if (!outlineDrawer && window.DocOutline && typeof window.DocOutline.createOutlineDrawer === 'function') {
      outlineDrawer = window.DocOutline.createOutlineDrawer({
        doc: document,
        mountTarget: workspaceEl || document.body,
        t: t,
        initialPinned: outlinePinned,
        onSelect: (heading) => {
          jumpToHeading(heading);
        },
        onPinChange: (pinned) => {
          applyOutlinePinnedState(pinned);
        },
        onClose: (closeOpts) => {
          document.body.classList.remove('outline-pinned');
          if (isSplitMode) applySplitRatio();
          syncOutlineButtonState();
          if (closeOpts && closeOpts.restoreFocus && !isPreviewMode) {
            const ed = getActiveEditor() || editorEl;
            if (ed) ed.focus();
          }
        }
      });
    }
    return outlineDrawer;
  }

  async function openOutlineDrawer(opts) {
    const drawer = await ensureOutlineDrawer();
    if (!drawer) return;
    drawer.open({ focusList: !!(opts && opts.focusList) });
    document.body.classList.toggle('outline-pinned', outlinePinned);
    if (isSplitMode) applySplitRatio();
    syncOutlineButtonState();
    refreshOutlineNow();
  }

  function closeOutlineDrawer(opts) {
    if (!outlineDrawer || !outlineDrawer.isOpen()) return;
    outlineDrawer.close(opts || {});
  }

  async function toggleOutlineDrawer() {
    if (outlineDrawer && outlineDrawer.isOpen()) {
      closeOutlineDrawer({ restoreFocus: true });
    } else {
      await openOutlineDrawer({ focusList: true });
    }
  }

  // Passive debounced active-heading tracking listeners (no-ops when drawer is closed)
  [editorEl, editorSecondary].forEach((ed) => {
    if (!ed) return;
    ed.addEventListener('keyup', () => {
      if (outlineDrawer && outlineDrawer.isOpen()) scheduleOutlineActiveSync(null);
    }, { passive: true });
    ed.addEventListener('mouseup', () => {
      if (outlineDrawer && outlineDrawer.isOpen()) scheduleOutlineActiveSync(null);
    }, { passive: true });
  });
  [previewPane, secondaryPreviewPane].forEach((pane) => {
    if (!pane) return;
    pane.addEventListener('scroll', () => {
      if (outlineDrawer && outlineDrawer.isOpen()) scheduleOutlineActiveSync(pane);
    }, { passive: true });
  });

  // A failure in one line, secrets taken out. llm: the text model's failure (worded by kind, like the ask bar); otherwise the
  // message as the backend gave it (the embedding model's, or a setting that is off).
  function oneLineFailure(err, llm) {
    const raw = redactLlmSecrets(goErr(String((err && err.message) || err || '')));
    if (llm) return plainLlmError(raw);
    return window.LlmError ? window.LlmError.oneLine(raw, 240) : raw.replace(/\s+/g, ' ').trim().substring(0, 240);
  }

  // The code the backend puts first in a message it wants the screen to act on ("cancelled", "consent_required", "plan_expired",
  // "model_not_configured", "superseded"), or '' for a sentence meant to be read.
  function backendErrorCode(err) {
    const m = /^[a-z_]+/.exec(String((err && err.message) || err || ''));
    return m ? m[0] : '';
  }


  let searchWorkbench = null;
  function ensureSearchWorkbench() {
    if (searchWorkbench) return searchWorkbench;
    if (typeof window === 'undefined' || !window.SykiSearchWorkbench) return null;
    searchWorkbench = window.SykiSearchWorkbench.create({
      t: t,
      getConfig: function () { return config; },
      escapeHtml: escapeHtml,
      showMessage: showMessage,
      oneLineFailure: oneLineFailure,
      backendErrorCode: backendErrorCode,
      getActiveEditor: getActiveEditor,
      getActiveTab: getActiveTab,
      getSearchSeed: getSearchSeed,
      insertTextWithUndo: insertTextWithUndo,
      onEditorInput: onEditorInput,
      findTabByPath: findTabByPath,
      createTab: createTab,
      selectTab: selectTab,
      showTab: showTab,
      renderTabs: renderTabs,
      saveSessionDebounced: saveSessionDebounced,
      gotoLineNumber: gotoLineNumber,
      flashEditorLine: flashEditorLine,
      openAiModelsSettings: openAiModelsSettings,
      rememberCloudConsent: rememberCloudConsent,
      onDeepDialogChange: function (open) { deepDialogOpen = open; },
      dom: {
        scrapsSearchModal: getScrapsSearchModal(),
        scrapsSearchInput: getScrapsSearchInput(),
        scrapsSearchResults: getScrapsSearchResults(),
        btnSearchScraps: btnSearchScraps
      }
    });
    return searchWorkbench;
  }
  let deepDialogOpen = false;
  if (btnSearchScraps) btnSearchScraps.onclick = () => openScrapsSearchModal();
  async function openScrapsSearchModal() {
    await Promise.all([
      ensureModalHydrated('scraps-search-modal', 'partials/scraps-search-modal.html'),
      ensureFeature('search')
    ]);
    const wb = ensureSearchWorkbench();
    return wb ? wb.open() : undefined;
  }
  function closeScrapsSearchModal() { const wb = ensureSearchWorkbench(); return wb ? wb.close() : undefined; }
  async function setScrapsSearchMode(mode) {
    await Promise.all([
      ensureModalHydrated('scraps-search-modal', 'partials/scraps-search-modal.html'),
      ensureFeature('search')
    ]);
    const wb = ensureSearchWorkbench();
    return wb ? wb.setMode(mode) : undefined;
  }

  // Brings the tab that shows a scrap file up to date after something appended to that file (CLI pipe, Quick Capture, hot folder,
  // Discord). A tab with unsaved text is never overwritten and never marked saved: what was typed there is not on disk, so the tab
  // is left as it is (checked before the read AND after it, the person may type while the file is read). Resolves to 'refreshed',
  // 'unchanged', 'kept' (unsaved text), 'gone' (the tab was closed meanwhile) or 'failed'.
  async function refreshTabFromDisk(tab, filePath) {
    if (!window.backend || !window.backend.readFileByPath) return 'failed';
    if (tabHasUnsavedText(tab)) return 'kept';
    let res;
    try {
      res = await window.backend.readFileByPath(filePath);
    } catch (e) {
      console.warn('Failed to refresh scrap tab:', e);
      return 'failed';
    }
    if (getTab(tab.id) !== tab) return 'gone';
    if (tabHasUnsavedText(tab)) return 'kept';
    if (!res || typeof res.content !== 'string') return 'failed';
    rememberDiskText(tab, res.content); // the tab shows the file as it is now (or is about to): that is what its next save compares with
    if (res.content === tab.content || lfText(res.content) === lfText(tab.content)) return 'unchanged';
    tab.content = res.content;
    if (tabUndoHistory) tabUndoHistory.syncBaseline(tab.id, tab.content);
    if (activeTabId === tab.id) {
      editorEl.value = res.content;
      updateLineNumbers();
      if (isPreviewMode) renderPreview();
    }
    if (isSplitMode && secondaryTabId === tab.id) updateSecondaryPane();
    saveSessionDebounced();
    return 'refreshed';
  }

  // --- Feature 2: Webview Scrap Appended Listener ---
  window.__onConfigChanged = function (payload) {
    try {
      const next = payload && payload.config && typeof payload.config === 'object' ? payload.config : null;
      if (!next) return;
      const prevLang = (config.general && config.general.language) || 'en';
      const prevTheme = (config.general && config.general.theme) || '';
      const prevAppearance = appearanceSignature();
      const prevMermaid = config.general ? config.general.mermaidTone : undefined;
      for (const grp of ['text', 'autocomplete', 'vision', 'voice', 'cli', 'image', 'scraps', 'action', 'general']) {
        if (next[grp] && typeof next[grp] === 'object' && !Array.isArray(next[grp])) {
          if (!config[grp] || typeof config[grp] !== 'object') config[grp] = {};
          Object.assign(config[grp], next[grp]);
        }
      }
      if (next.semantic && typeof next.semantic === 'object' && !Array.isArray(next.semantic)) {
        config.semantic = Object.assign({}, config.semantic || {}, next.semantic);
      }
      loadAppearanceGroup(next);
      if (next.shortcuts && typeof next.shortcuts === 'object') {
        config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS, config.shortcuts || {}, usableShortcuts(next.shortcuts));
      }
      try {
        if (window.SecretStrip) window.SecretStrip.saveLocalCopy(localStorage, config);
      } catch (_) {}
      if ((config.general && config.general.theme) !== prevTheme || appearanceSignature() !== prevAppearance) {
        applyTheme();
      }
      if ((config.general && config.general.language) !== prevLang) {
        applyLanguage();
      }
      renderAutosaveStatus();
      renderImeStatus();
      refreshStatusAI();
      applyTabBarTop();
      applyTabDock();
      if (window.MermaidTone && window.MermaidTone.normalizeTone(config.general && config.general.mermaidTone) !== window.MermaidTone.normalizeTone(prevMermaid)) {
        renderPreview();
        renderSecondaryPreview();
      }
    } catch (e) {
      console.warn('__onConfigChanged failed:', e);
    }
  };

  window.onScrapAppended = async function(data) {
    if (!data) return;
    if (data.cwd) lastPipedCwd = data.cwd;

    // Matched on the file's path only: a note that merely has the same name (the date-named scrap of another folder) is another note.
    let targetTab = data.filePath ? findTabByPath(data.filePath) : null;
    if (targetTab) {
      if ((await refreshTabFromDisk(targetTab, data.filePath)) === 'kept') {
        if (data.ocrReplace && data.ocrReplace.marker && typeof targetTab.content === 'string' && targetTab.content.includes(data.ocrReplace.marker)) {
          targetTab.content = targetTab.content.replace(data.ocrReplace.marker, data.ocrReplace.replacement || '');
          if (targetTab.id === activeTabId) {
            editorEl.value = targetTab.content;
            updateLineNumbers();
            if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
          }
          saveSessionDebounced();
          return;
        }
        if (data.appendedEntry) {
          const cur = targetTab.content || '';
          const sep = cur && !cur.endsWith('\n') ? '\n\n' : (cur ? '\n' : '');
          targetTab.content = cur + sep + data.appendedEntry;
          targetTab.isDirty = true;
          selectTab(targetTab.id);
          editorEl.value = targetTab.content;
          updateLineNumbers();
          if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
          saveSessionDebounced();
          setTimeout(() => {
            editorEl.scrollTop = editorEl.scrollHeight;
          }, 50);
          showMessage(t('scrapAppended', { command: data.command || 'CLI Pipe' }), 2500);
          return;
        }
        showMessage(t('scrapKeptUnsavedEdits'), 4000);
        return;
      }
      selectTab(targetTab.id);
      setTimeout(() => {
        editorEl.scrollTop = editorEl.scrollHeight;
      }, 50);
    } else {
      let content = '';
      if (window.backend && window.backend.readFileByPath) {
        try {
          const res = await window.backend.readFileByPath(data.filePath);
          if (res && res.content !== undefined) {
            content = res.content;
          }
        } catch (e) {
          console.warn('Failed to read initial scrap tab:', e);
        }
      }
      const newTab = createTab(data.fileName, content, data.filePath);
      newTab.isAutoTitle = false; // Bypass auto title from 1st line
      newTab.isScrap = (data && typeof data.isScrap === 'boolean') ? data.isScrap : true;
      selectTab(newTab.id);
      setTimeout(() => {
        editorEl.scrollTop = editorEl.scrollHeight;
      }, 50);
    }

    showMessage(t('scrapAppended', { command: data.command || 'CLI Pipe' }), 2500);
  };

  // Voice input's ESC-to-abort must beat every other Escape consumer (modals, the Quick
  // Actions panel in jev_action.js, the bubble-phase handler below) and only while actually
  // recording (VoiceInput.handleKeydown returns false otherwise, so this is a no-op the rest
  // of the time). Registered in the capture phase for that reason.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && window.VoiceInput && window.VoiceInput.handleKeydown(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // A dialog that takes the whole window is up (Settings, About, the command palette, the note search, a question that waits for an
  // answer ...). The shortcuts that open the floating bars stand back while one is: the bar would open behind it, out of sight, and
  // Enter in it would still send the note's text to the model.
  function isDialogOpen() {
    const shown = (el) => !!el && !el.classList.contains('hidden');
    return shown(getSettingsModal()) || shown(getGotoLineModal()) || shown(getQuickPickModal()) || shown(getConfirmModal()) ||
      shown(getScrapsSearchModal()) || deepDialogOpen || printPanelOpen ||
      !!(window.AboutDialog && window.AboutDialog.isOpen && window.AboutDialog.isOpen());
  }

  // Global Keyboard Shortcuts
  window.addEventListener('keydown', (e) => {
    const isCtrl = e.ctrlKey || e.metaKey;

    // On macOS, physical Ctrl+<letter> is reserved by the OS/WebKit for the
    // standard Emacs-style text-editing bindings on A, E, K, D, F, B, N, P, H,
    // T, O, L, V and Y (NSStandardKeyBindingResponding — e.g. physical Ctrl+A
    // is "move to beginning of line", not "select all"). A hardcoded (i.e. not
    // user-rebindable via the shortcut registry) combo that uses one of those
    // letters must require Cmd specifically on macOS, so a physical Ctrl press
    // is left alone for the OS to handle. Everywhere else `isCtrl` is still the
    // right check (Windows/Linux, or combos that don't collide with a macOS
    // text-editing binding, like Ctrl+Tab / Ctrl+W).
    const isModStrict = isMac ? e.metaKey : isCtrl;

    // Embedded PTY Agent Pane toggle (Ctrl+Alt+T / Cmd+Alt+T) and Send-to-Agent (Ctrl+Shift+Enter)
    if (isCtrl && e.altKey && !e.shiftKey && e.code === 'KeyT') {
      e.preventDefault();
      toggleAgentPane();
      return;
    }
    if (isCtrl && e.shiftKey && !e.altKey && e.key === 'Enter' && isSplitMode && secondaryViewMode === 'agent') {
      const payload = agentBridge ? agentBridge.getLeftNoteSelectionOrLine() : '';
      if (payload && ensureAgentController()) {
        e.preventDefault();
        ensureAgentController().sendTextToActive(payload);
        return;
      }
    }
    // Focus isolation: when the embedded terminal has keyboard focus, let Ctrl+C/Ctrl+N/Ctrl+//Tab go directly to the PTY.
    if (window.TerminalPane && window.TerminalPane.isTerminalElement(document.activeElement)) {
      if (isCtrl && (e.key === '1' || e.key === '2')) {
        e.preventDefault();
        if (e.key === '1' && editorEl) {
          editorEl.focus();
          activePane = 'primary';
          updatePaneFocusClasses();
          renderTabs();
        }
      }
      return;
    }

    // Voice input start/stop (機能 3): a configurable shortcut (default Ctrl/Cmd+Shift+R; an
    // unassigned one matches nothing). matchShortcut also accepts the physical key (e.code), so a
    // Japanese IME that delivers the press as key 'Process' / keyCode 229 still triggers it.
    // WebView2 has its browser accelerator keys disabled (see configureWebViewSettings in
    // window_windows.go), so there is no native "reload" to race with.
    if (matchShortcut(e, config.shortcuts && config.shortcuts.voiceInput)) {
      e.preventDefault();
      // with an ask / rewrite bar (or the command bar in AI mode) open, the same key works the bar's microphone
      const barId = isAskBarOpen() ? 'ask' : ((cliFilterBar && !cliFilterBar.classList.contains('hidden') && isAiCliMode) ? 'cmd' : '');
      if (barId) { triggerVoiceToggle({ barId }); return; }
      triggerVoiceToggle();
      return;
    }
    // The same recording without the second stage (tidying / speak-to-edit), whatever the setting says.
    if (matchShortcut(e, config.shortcuts && config.shortcuts.voiceInputRaw)) {
      e.preventDefault();
      triggerVoiceToggle({ raw: true });
      return;
    }
    if (matchShortcut(e, config.shortcuts && config.shortcuts.voiceRefineToggle)) {
      e.preventDefault();
      toggleVoiceRefine();
      return;
    }

    // Arms "special paste" (paste as Markdown / save image instead of plain text / OCR) for
    // the next 'paste' event. Deliberately does NOT call preventDefault: the browser must
    // still fire its native paste event for the shared handler below to see clipboardData.
    // Only from an editor: pressed in the find box (or anywhere else) no editor paste event follows, the flag would stay up for the
    // whole window and turn the next plain Ctrl+V into a special paste.
    if (isModStrict && e.shiftKey && !e.altKey && (e.key === 'v' || e.key === 'V') &&
        (e.target === editorEl || (editorSecondary && e.target === editorSecondary))) {
      specialPasteArmedAt = Date.now();
    }

    // Direct clipboard & editing fallback for macOS webview if needed
    const activeEl = document.activeElement;
    const isEditable = activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT' || activeEl.isContentEditable);

    if (isModStrict && (e.key === 'a' || e.key === 'A') && isEditable) {
      if (typeof activeEl.select === 'function') {
        activeEl.select();
        e.preventDefault();
        return;
      }
    }

    // Direct Redo fallback for macOS webview (Cmd+Shift+Z)
    if (isMac && e.metaKey && e.shiftKey && (e.key === 'z' || e.key === 'Z') && isEditable) {
      if (document.execCommand) {
        document.execCommand('redo');
        e.preventDefault();
        return;
      }
    }

    // Open Settings shortcut (macOS standard Cmd+, / Windows Ctrl+,)
    if (matchShortcut(e, config.shortcuts && config.shortcuts.openSettings) || (isCtrl && (e.key === ','))) {
      e.preventDefault();
      openSettings();
      return;
    }

    // AI Typo & Mistake Correction
    if (matchShortcut(e, config.shortcuts && config.shortcuts.aiCorrection)) {
      e.preventDefault();
      triggerAICorrection();
      return;
    }

    // Line Operations (active only when editor is focused)
    const isEditorActive = (activeEl === editorEl || activeEl === editorSecondary);
    if (isEditorActive) {
      if (matchShortcut(e, config.shortcuts && config.shortcuts.moveLineUp)) {
        e.preventDefault();
        executeMoveLine(activeEl, 'up');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.moveLineDown)) {
        e.preventDefault();
        executeMoveLine(activeEl, 'down');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.duplicateLineUp)) {
        e.preventDefault();
        executeDuplicateLine(activeEl, 'up');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.duplicateLineDown)) {
        e.preventDefault();
        executeDuplicateLine(activeEl, 'down');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.deleteLine)) {
        e.preventDefault();
        executeDeleteLine(activeEl);
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.insertLineBelow)) {
        e.preventDefault();
        executeInsertLine(activeEl, 'below');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.insertLineAbove)) {
        e.preventDefault();
        executeInsertLine(activeEl, 'above');
        return;
      }
      // Result blocks: next / previous / copy / delete / confirm (all unassigned until the user gives them a key).
      const resultAction = RESULT_ACTIONS.find((a) => matchShortcut(e, config.shortcuts && config.shortcuts[a]));
      if (resultAction) {
        e.preventDefault();
        runResultAction(resultAction);
        return;
      }

      // Toggle comment (Ctrl+/, Cmd+/ on macOS). A key the IME is still composing with is not the shortcut.
      if (matchShortcut(e, config.shortcuts && config.shortcuts.commentToggle)) {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (!e.repeat) executeToggleComment(activeEl);
        return;
      }

      // Markdown formatting shortcuts (fast-path skips plain typing without modifiers to protect typingP95Ms).
      if (!e.isComposing && e.keyCode !== 229 && (e.ctrlKey || e.metaKey || e.altKey || (e.key && e.key.length > 1))) {
        const sc = config.shortcuts;
        if (sc) {
          for (let i = 0; i < MARKDOWN_FORMAT_ACTIONS.length; i++) {
            const act = MARKDOWN_FORMAT_ACTIONS[i];
            if (matchShortcut(e, sc[act])) {
              e.preventDefault();
              if (!e.repeat) executeMarkdownFormat(activeEl, act);
              return;
            }
          }
        }
      }
    }

    // Escape priority order: Ghost / IME suggestion -> Inline prompt -> CLI filter -> Find bar -> Modals -> Zen mode
    // (Never minimize window to prevent accidental hiding while typing/editing)
    if (e.key === 'Escape') {
      if (isAnyContextMenuOpen()) {
        e.preventDefault();
        hideAllContextMenus({ restoreFocus: true });
        return;
      }
      if (activeImeSuggestion || ghostSuggestion) {
        clearGhostText();
        return;
      }
      if (inlinePromptBar && !inlinePromptBar.classList.contains('hidden')) {
        closeInlinePromptBar();
        return;
      }
      if (cliFilterBar && !cliFilterBar.classList.contains('hidden')) {
        closeCliFilterBar();
        return;
      }
      if (!findReplaceBar.classList.contains('hidden')) {
        closeFindBar();
        return;
      }
      const _gotoLineModal = getGotoLineModal();
      if (_gotoLineModal && !_gotoLineModal.classList.contains('hidden')) {
        closeGotoLineModal();
        return;
      }
      const _settingsModal = getSettingsModal();
      if (_settingsModal && !_settingsModal.classList.contains('hidden')) {
        cancelSettings();
        return;
      }
      const _quickPickModal = getQuickPickModal();
      if (_quickPickModal && !_quickPickModal.classList.contains('hidden')) {
        closeQuickPick();
        return;
      }
      if (chromeOverlay && chromeOverlay.leaveBar()) {
        return; // the focus was in the header or the status bar (F6, Tab): Esc takes it back to the note
      }
      if (document.body.classList.contains('zen-mode')) {
        toggleZenMode();
        return;
      }
      return;
    }

    // Toggle Zen Mode: only the configured shortcut. (A hard-wired Ctrl+Shift+Z used to work here
    // whatever the binding was, which kept Redo from ever working on Windows/Linux.)
    if (matchShortcut(e, config.shortcuts && config.shortcuts.zenMode)) {
      e.preventDefault();
      toggleZenMode();
      return;
    }

    // F6 / Shift+F6 by default (and as a fallback if focusChrome is cleared, so the editors never become a keyboard trap):
    // the focus goes round the note -> the header -> the status bar -> the note, and the bars come back for it.
    // The same key backwards is the shortcut with Shift added (unless it already has Shift in it).
    if (chromeOverlay) {
      const focusChromeChord = (config.shortcuts && config.shortcuts.focusChrome) || 'F6';
      const chordHasShift = /(^|\+)shift(\+|$)/i.test(focusChromeChord);
      const backwards = e.shiftKey && !chordHasShift;
      const asPressed = backwards ? { key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: false } : e;
      if (matchShortcut(asPressed, focusChromeChord) && !isDialogOpen()) {
        e.preventDefault();
        chromeOverlay.focusBar(backwards ? -1 : 1);
        return;
      }
    }

    // Full screen (F11 by default). Holding the key must not flip the window back and forth.
    if (matchShortcut(e, config.shortcuts && config.shortcuts.toggleFullscreen)) {
      e.preventDefault();
      if (!e.repeat) toggleFullscreen();
      return;
    }

    // Maximize / restore the window (no key by default)
    if (matchShortcut(e, config.shortcuts && config.shortcuts.toggleMaximize)) {
      e.preventDefault();
      if (window.backend && window.backend.toggleMaximize) window.backend.toggleMaximize();
      return;
    }

    // Minimize Window
    if (matchShortcut(e, config.shortcuts && config.shortcuts.minimize)) {
      e.preventDefault();
      if (window.backend && window.backend.minimizeWindow) {
        window.backend.minimizeWindow();
      }
      return;
    }

    // Convert selection to Mermaid Diagram
    if (matchShortcut(e, config.shortcuts && config.shortcuts.convertMermaid)) {
      e.preventDefault();
      convertSelectionToMermaid();
      return;
    }

    // Mermaid Diagram to AI Infographic Image (Gemini / nano-banana)
    if (matchShortcut(e, config.shortcuts && config.shortcuts.mermaidToImage)) {
      e.preventDefault();
      generateImageFromMermaid();
      return;
    }

    // Export Plain Text
    if (matchShortcut(e, config.shortcuts && config.shortcuts.exportPlainText)) {
      e.preventDefault();
      exportPlainText();
      return;
    }

    // Command Palette / Search Notes
    if (matchShortcut(e, config.shortcuts && config.shortcuts.quickPick)) {
      e.preventDefault();
      openQuickPick();
      return;
    }

    // Open Folder / Notes Workspace
    if (matchShortcut(e, config.shortcuts && config.shortcuts.openFolder)) {
      e.preventDefault();
      openFolder();
      return;
    }

    // Search All Daily Scraps (Ctrl+Shift+F)
    if (matchShortcut(e, config.shortcuts && config.shortcuts.searchScraps)) {
      e.preventDefault();
      openScrapsSearchModal();
      return;
    }

    // Find & Replace shortcuts
    if (matchShortcut(e, config.shortcuts && config.shortcuts.find)) {
      e.preventDefault();
      openFindBar(false);
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.replace)) {
      e.preventDefault();
      openFindBar(true);
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.gotoLine)) {
      e.preventDefault();
      openGotoLineModal();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.gotoHeading)) {
      e.preventDefault();
      openQuickPick('headings');
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.toggleOutline)) {
      e.preventDefault();
      toggleOutlineDrawer();
    } else if (e.key === 'F3') {
      e.preventDefault();
      if (e.shiftKey) findPrev();
      else findNext();
    } else if (isCtrl && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      zoomIn();
    } else if (isCtrl && (e.key === '-' || e.key === '_')) {
      e.preventDefault();
      zoomOut();
    } else if (isCtrl && e.key === '0') {
      e.preventDefault();
      zoomReset();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.togglePreview)) {
      e.preventDefault();
      togglePreview();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.toggleSplit)) {
      e.preventDefault();
      toggleSplitMode();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.previewToSide)) {
      // Moved from Ctrl/Cmd+Shift+V, which is now the "special paste" (paste-as-Markdown /
      // save-image) trigger handled by the shared paste listener. A shortcut the person can
      // change in Settings > Shortcuts; matchShortcut reads the physical key (e.code) too,
      // because Option remaps e.key on macOS (e.g. Option+V -> '√').
      e.preventDefault();
      openPreviewToSide();
    } else if (isCtrl && e.key === '1') {
      e.preventDefault();
      editorEl.focus();
      activePane = 'primary';
      renderTabs();
    } else if (isCtrl && e.key === '2') {
      e.preventDefault();
      if (isSplitMode && secondaryViewMode === 'editor' && editorSecondary) {
        editorSecondary.focus();
        activePane = 'secondary';
        renderTabs();
      }
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.saveFileAs)) {
      e.preventDefault();
      saveActiveFile(true);
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.saveFile)) {
      e.preventDefault();
      saveActiveFile(false);
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.openFile)) {
      e.preventDefault();
      openFile();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.newTab)) {
      e.preventDefault();
      createTab();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.closeTab) || (isCtrl && (e.key === 'w' || e.key === 'W'))) {
      e.preventDefault();
      if (isSplitMode && activePane === 'secondary') {
        closeSecondaryPane();
        return;
      }
      if (tabs.length === 1) {
        // Notepad standard behavior: closing the sole remaining tab exits the application
        const tab = tabs[0];
        if (tab.isDirty) {
          askToSaveBeforeClosing(tab).then(async (outcome) => {
            if (outcome === 'cancel') return;
            if (outcome === 'discard') {
              // "Don't save" throws the text away: take the note out, and write that to the session before the window goes, so the
              // discarded text does not come back from session.json at the next start (or from the hidden window of a tray-resident app).
              removeTab(tab.id);
              await savePersistentSession();
            }
            if (window.backend && window.backend.closeWindow) {
              window.backend.closeWindow();
            }
          });
          return;
        }
        if (window.backend && window.backend.closeWindow) {
          window.backend.closeWindow();
        }
      } else if (activeTabId) {
        closeTab(activeTabId);
      }
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.inlinePrompt)) {
      e.preventDefault();
      if (!isDialogOpen()) { openInlinePromptBar(); }
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.rewriteSelection)) {
      e.preventDefault();
      if (!isDialogOpen()) { openInlinePromptBar({ mode: 'rewrite' }); }
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.runCliFilter)) {
      e.preventDefault();
      if (!isDialogOpen()) { openCommandBar('cli'); }
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.runAiCli)) {
      e.preventDefault();
      if (!isDialogOpen()) { openCommandBar('ai'); }
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.insertDate)) {
      e.preventDefault();
      insertDateAtCursor();
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.commandBar)) {
      // Last in the chain: a binding the user chose for another action before this default existed still wins.
      e.preventDefault();
      if (!isDialogOpen()) { openCommandBar(); }
    } else if (isCtrl && e.key === 'Tab') {
      e.preventDefault();
      if (tabs.length > 1) {
        // Ctrl+Tab goes to the next note, Ctrl+Shift+Tab to the previous one (it used to go forward with Shift too)
        const step = e.shiftKey ? tabs.length - 1 : 1;
        if (paneForSelect() === 'secondary') {
          const curSecIdx = tabs.findIndex(t => t.id === secondaryTabId);
          const nextSecIdx = (curSecIdx + step) % tabs.length;
          selectSecondaryTab(tabs[nextSecIdx].id);
        } else {
          const curIdx = tabs.findIndex(t => t.id === activeTabId);
          const nextIdx = (curIdx + step) % tabs.length;
          selectTab(tabs[nextIdx].id);
        }
      }
    }
  });

  // Context Menu Handling with Smart Overflow & Flip Detection
  // "Open to the Side" acts on the tab that was right-clicked. The tab's own listener (makeTabEl) has already named it when the press was on
  // a tab; a right-click anywhere else is about the note on screen, so a tab named earlier must not be remembered.
  function forgetContextTabUnlessOnTab(target) {
    if (!tabStrips.some((strip) => tabIdOfNode(target, strip) !== null)) contextMenuTargetTabId = null;
  }

  let submenuCloseTimer = null;
  let formatSubmenuCloseTimer = null;
  let contextMenuTargetEditor = null;

  function showTabsSubmenu(opts) {
    clearTimeout(submenuCloseTimer);
    hideFormatSubmenu(true);
    const item = document.getElementById('ctx-switch-tab');
    const submenu = document.getElementById('ctx-tabs-submenu');
    if (!item || !submenu) return;
    if (submenu.children.length === 0) return;

    submenu.classList.remove('hidden');
    item.setAttribute('aria-expanded', 'true');
    const itemRect = item.getBoundingClientRect();
    const subWidth = submenu.offsetWidth || 180;
    const subHeight = submenu.offsetHeight || 160;
    const pad = 8;

    // 水平位置：右側に十分なスペースがあれば右、なければ左
    let left = itemRect.right - 2;
    if (left + subWidth > window.innerWidth - pad) {
      left = Math.max(pad, itemRect.left - subWidth + 2);
    }

    // 垂直位置：親アイテムの上端に揃え、画面下端からはみ出さないようクランプ
    let top = itemRect.top - 4;
    if (top + subHeight > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - subHeight - pad);
    }

    submenu.style.left = `${left}px`;
    submenu.style.top = `${top}px`;

    if (window.MenuA11y) {
      if (opts && opts.focus) {
        window.MenuA11y.openMenu(submenu, { preferActive: true, focus: true });
      } else {
        window.MenuA11y.syncMenu(submenu);
      }
    }
  }

  function hideTabsSubmenu(immediate) {
    const submenu = document.getElementById('ctx-tabs-submenu');
    const item = document.getElementById('ctx-switch-tab');
    if (!submenu) return;
    clearTimeout(submenuCloseTimer);
    if (immediate) {
      submenu.classList.add('hidden');
      if (item) item.setAttribute('aria-expanded', 'false');
    } else {
      submenuCloseTimer = setTimeout(() => {
        submenu.classList.add('hidden');
        if (item) item.setAttribute('aria-expanded', 'false');
      }, 180);
    }
  }

  const switchTabItem = document.getElementById('ctx-switch-tab');
  const tabsSubmenuEl = document.getElementById('ctx-tabs-submenu');
  if (switchTabItem && tabsSubmenuEl) {
    switchTabItem.addEventListener('mouseenter', () => showTabsSubmenu({ focus: false }));
    switchTabItem.addEventListener('mouseleave', () => hideTabsSubmenu(false));
    tabsSubmenuEl.addEventListener('mouseenter', () => clearTimeout(submenuCloseTimer));
    tabsSubmenuEl.addEventListener('mouseleave', () => hideTabsSubmenu(false));
  }
  if (window.MenuA11y && typeof window.MenuA11y.registerSubmenuHandlers === 'function') {
    window.MenuA11y.registerSubmenuHandlers({
      open: showTabsSubmenu,
      close: hideTabsSubmenu
    });
  }

  function showFormatSubmenu(opts) {
    clearTimeout(formatSubmenuCloseTimer);
    hideTabsSubmenu(true);
    const item = document.getElementById('ctx-format');
    const submenu = document.getElementById('ctx-format-submenu');
    if (!item || !submenu) return;

    submenu.classList.remove('hidden');
    item.setAttribute('aria-expanded', 'true');
    const itemRect = item.getBoundingClientRect();
    const subWidth = submenu.offsetWidth || 210;
    const subHeight = submenu.offsetHeight || 280;
    const pad = 8;

    let left = itemRect.right - 2;
    if (left + subWidth > window.innerWidth - pad) {
      left = Math.max(pad, itemRect.left - subWidth + 2);
    }

    let top = itemRect.top - 4;
    if (top + subHeight > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - subHeight - pad);
    }

    submenu.style.left = `${left}px`;
    submenu.style.top = `${top}px`;

    if (window.MenuA11y) {
      if (opts && opts.focus) {
        window.MenuA11y.openMenu(submenu, { focus: true });
      } else {
        window.MenuA11y.syncMenu(submenu);
      }
    }
  }

  function hideFormatSubmenu(immediate) {
    const submenu = document.getElementById('ctx-format-submenu');
    const item = document.getElementById('ctx-format');
    if (!submenu) return;
    clearTimeout(formatSubmenuCloseTimer);
    if (immediate) {
      submenu.classList.add('hidden');
      if (item) item.setAttribute('aria-expanded', 'false');
    } else {
      formatSubmenuCloseTimer = setTimeout(() => {
        submenu.classList.add('hidden');
        if (item) item.setAttribute('aria-expanded', 'false');
      }, 180);
    }
  }

  const formatMenuItem = document.getElementById('ctx-format');
  const formatSubmenuEl = document.getElementById('ctx-format-submenu');
  if (formatMenuItem && formatSubmenuEl) {
    formatMenuItem.addEventListener('mouseenter', () => showFormatSubmenu({ focus: false }));
    formatMenuItem.addEventListener('mouseleave', () => hideFormatSubmenu(false));
    formatSubmenuEl.addEventListener('mouseenter', () => clearTimeout(formatSubmenuCloseTimer));
    formatSubmenuEl.addEventListener('mouseleave', () => hideFormatSubmenu(false));
    formatSubmenuEl.querySelectorAll('.submenu-item[data-format-action]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const act = el.getAttribute('data-format-action');
        const targetEd = contextMenuTargetEditor || getActiveEditor();
        hideAllContextMenus();
        executeMarkdownFormat(targetEd, act);
      });
    });
  }
  if (window.MenuA11y && typeof window.MenuA11y.registerSubmenuHandlers === 'function') {
    window.MenuA11y.registerSubmenuHandlers('ctx-format', {
      open: showFormatSubmenu,
      close: hideFormatSubmenu
    });
  }

  function syncTabsSubmenu() {
    const submenu = document.getElementById('ctx-tabs-submenu');
    const item = document.getElementById('ctx-switch-tab');
    if (!submenu || !item) return;

    if (!Array.isArray(tabs) || tabs.length === 0) {
      item.classList.add('hidden');
      hideTabsSubmenu(true);
      return;
    }
    item.classList.remove('hidden');
    submenu.innerHTML = '';

    const currentActiveId = (typeof paneForSelect === 'function' && paneForSelect() === 'secondary') ? secondaryTabId : activeTabId;

    tabs.forEach((tab) => {
      const subItem = document.createElement('div');
      subItem.className = 'submenu-item';
      const isActive = tab.id === currentActiveId;
      if (isActive) {
        subItem.classList.add('active');
      }

      const check = document.createElement('span');
      check.className = 'tab-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = isActive ? '✓' : '';
      subItem.appendChild(check);

      const title = document.createElement('span');
      title.className = 'submenu-tab-title';
      let name = tab.title || (typeof t === 'function' ? t('untitled') : 'Untitled');
      if (tab.isDirty) {
        name += ' ●';
      }
      title.textContent = name;
      subItem.appendChild(title);

      subItem.addEventListener('click', (e) => {
        e.stopPropagation();
        hideAllContextMenus();
        if (typeof paneForSelect === 'function' && paneForSelect() === 'secondary') {
          selectSecondaryTab(tab.id);
        } else {
          selectTab(tab.id);
        }
      });

      submenu.appendChild(subItem);
    });
    if (window.MenuA11y && typeof window.MenuA11y.syncMenu === 'function') {
      window.MenuA11y.syncMenu(submenu);
    }
  }

  const tabContextMenu = document.getElementById('tab-context-menu');
  const agentTabContextMenu = document.getElementById('agent-tab-context-menu');
  const statusContextMenu = document.getElementById('status-context-menu');

  function isAnyContextMenuOpen() {
    if (window.MenuA11y && typeof window.MenuA11y.hasOpenMenu === 'function') {
      return window.MenuA11y.hasOpenMenu(document);
    }
    const sub = document.getElementById('ctx-tabs-submenu');
    const fmtSub = document.getElementById('ctx-format-submenu');
    return [contextMenu, tabContextMenu, agentTabContextMenu, statusContextMenu, sub, fmtSub]
      .some((m) => m && !m.classList.contains('hidden'));
  }

  function positionContextMenu(menuEl, x, y, openerEl) {
    menuEl.classList.remove('hidden');
    const menuWidth = menuEl.offsetWidth || 220;
    const menuHeight = menuEl.offsetHeight || 300;
    const padding = 8;

    let left = x;
    if (left + menuWidth > window.innerWidth - padding) {
      if (x - menuWidth >= padding) {
        left = x - menuWidth;
      } else {
        left = Math.max(padding, window.innerWidth - menuWidth - padding);
      }
    }

    let top = y;
    if (top + menuHeight > window.innerHeight - padding) {
      if (y - menuHeight >= padding) {
        top = y - menuHeight;
      } else {
        top = Math.max(padding, window.innerHeight - menuHeight - padding);
      }
    }

    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;

    if (window.MenuA11y && typeof window.MenuA11y.openMenu === 'function') {
      window.MenuA11y.openMenu(menuEl, {
        opener: openerEl !== undefined ? openerEl : document.activeElement
      });
    }
  }

  function hideAllContextMenus(opts) {
    if (window.MenuA11y && typeof window.MenuA11y.closeAllMenus === 'function') {
      window.MenuA11y.closeAllMenus(opts || {});
    } else {
      if (contextMenu) contextMenu.classList.add('hidden');
      if (tabContextMenu) tabContextMenu.classList.add('hidden');
      if (agentTabContextMenu) agentTabContextMenu.classList.add('hidden');
      if (statusContextMenu) statusContextMenu.classList.add('hidden');
      hideTabsSubmenu(true);
      hideFormatSubmenu(true);
    }
  }

  function summarizeTerminalOutputToLeftNote(rawOutput) {
    const cleaned = String(rawOutput || '').trim();
    if (!cleaned) return;
    const curTab = getActiveTab();
    if (!curTab || !editorEl) return;

    const reqId = genReqId('pty_sum_');
    const baseLabel = t('summarizingTerminalAnchor') || 'Summarizing terminal output...';
    const anchorId = `[${uniqueAnchorLabel(curTab.id, baseLabel)}]`;

    const start = editorEl.selectionStart || 0;
    const end = editorEl.selectionEnd || 0;
    const prefix = start > 0 && editorEl.value[start - 1] !== '\n' ? '\n\n' : '';
    const insertion = `${prefix}${anchorId}\n\n`;
    editorEl.setSelectionRange(start, end);
    insertTextWithUndo(insertion, editorEl);

    curTab.content = editorEl.value;
    curTab.isDirty = true;
    renderTabs();
    updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      listed: true
    });
    listCancellableRequest(reqId, anchorId);
    updateLLMIndicator();

    const lang = (config && config.general && config.general.language) || 'ja';
    const clipped = cleaned.length > 12000 ? cleaned.slice(-12000) : cleaned;
    const isJa = lang === 'ja';
    const promptPayload = isJa
      ? `以下のターミナル出力を読み、要点を簡潔なMarkdown箇条書きで要約してください。\n- 結論と件数（成功/失敗/スキップ等）\n- エラーや警告がある場合は最優先でファイル名と原因を明記\n- 次のアクション（必要なら1〜2行）\n冗長なパス列挙や前置きは省き、ノートにそのまま貼れるMarkdownのみを出力してください。\n\n\`\`\`\n${clipped}\n\`\`\``
      : `Summarize the following terminal output as concise Markdown bullet points:\n- Outcome and counts (pass/fail/skip)\n- Prioritize any errors or warnings with exact file names and reasons\n- Next actions (1-2 lines if needed)\nOmit verbose path listings and preamble; output only clean Markdown.\n\n\`\`\`\n${clipped}\n\`\`\``;

    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({
        inputText: clipped,
        instruction: 'summarize terminal output',
        opKind: 'summary',
        promptPayload
      }).then((routed) => {
        dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg);
      }).catch(() => {
        dispatchProtectedQueryLLM(reqId, promptPayload, (config && config.text) || {});
      });
    } else {
      setTimeout(() => {
        const lines = clipped.split(/\r?\n/).filter((l) => l.trim()).slice(-6);
        const fallback = '### Terminal Summary\n' + lines.map((l) => `- ${l.trim()}`).join('\n');
        window.__onLLMResult(reqId, fallback, '');
      }, 200);
    }
  }

  function ensureAgentBridge() {
    if (agentBridge) return agentBridge;
    if (!window.TerminalPane || typeof window.TerminalPane.createWorkspaceBridge !== 'function') return null;
    agentBridge = window.TerminalPane.createWorkspaceBridge({
        doc: document,
        win: window,
        editorEl,
        editorSecondary,
        secondaryAgentPane,
        secondaryPaneTitle,
        agentTabContextMenu,
        t,
        getController: () => agentController,
        ensureController: ensureAgentController,
        openAgentPane,
        showToast: (msg, ms) => { if (typeof showMessage === 'function') showMessage(msg, ms || 3500); },
        getActiveTab,
        getTab,
        getTabs: () => tabs,
        getActiveTabId: () => activeTabId,
        getSecondaryTabId: () => secondaryTabId,
        isSplitAgent: () => isSplitMode && secondaryViewMode === 'agent',
        isSplitEditor: () => isSplitMode && secondaryViewMode === 'editor',
        getIsComposing: () => isComposing,
        getLanguage: () => (config && config.general && config.general.language) || 'en',
        hideAllContextMenus,
        selectTab,
        openPathInTab: async (filePath) => {
          if (!window.backend || typeof window.backend.readFileByPath !== 'function') return null;
          const res = await window.backend.readFileByPath(filePath);
          if (!res) return null;
          return createTab(res.title || String(filePath).split(/[\\/]/).pop(), res.content, res.path || filePath, res.encoding || 'UTF-8');
        },
        ensurePrimaryEditorVisible: async () => { if (isPreviewMode) await togglePreview(); },
        focusPrimaryEditor: () => {
          activePane = 'primary';
          updatePaneFocusClasses();
        },
        onTabTextReplaced: (tab, res, isPrimary, isSecondary) => {
          tab.content = res.text;
          if (!tab.isDirty) tab.isDirty = true;
          patchTabItem(tab.id);
          if (isPrimary) {
            cachedLineCount = 0;
            scheduleUpdateLineNumbers();
            if (isSplitMode || isPreviewMode) debouncedLivePreview();
          }
          if (isSecondary) scheduleUpdateSecondaryLineNumbers();
          scheduleUpdateStatusBar();
          armAutoSave(tab);
          saveSessionDebounced();
        },
        refreshUi: () => {
          updateSecondaryPane();
          renderTabs();
        },
        showMessage,
        copyTextToClipboard,
        renderMermaidOverlay: showAgentMermaidOverlay,
        summarizeToLeftNote: summarizeTerminalOutputToLeftNote
      });
    if (agentBridge && isSplitMode && secondaryViewMode === 'agent') {
      agentBridge.updateHeaderUI(true);
    }
    return agentBridge;
  }
  ensureAgentBridge();

  let lastKeyboardContextMenuAt = 0;

  function openContextMenuForTarget(target, x, y, openerEl) {
    const resolvedTarget = target || document.activeElement || editorEl;
    const resolvedOpener = openerEl !== undefined ? openerEl : document.activeElement;
    if (resolvedTarget === editorSecondary || (editorSecondary && resolvedOpener === editorSecondary)) {
      contextMenuTargetEditor = editorSecondary;
    } else if (resolvedTarget === editorEl || resolvedOpener === editorEl) {
      contextMenuTargetEditor = editorEl;
    } else {
      contextMenuTargetEditor = getActiveEditor();
    }
    if (agentBridge) agentBridge.captureEditorSelection();
    hideAllContextMenus({ clearOpener: false });

    // 0. Right-click or keyboard context trigger on Agent Tab Strip or Agent Pane
    const bridgeForCtx = ensureAgentBridge();
    if (isSplitMode && secondaryViewMode === 'agent' && bridgeForCtx && bridgeForCtx.openAgentTabContextMenu({ target: resolvedTarget, clientX: x, clientY: y }, positionContextMenu, resolvedOpener)) {
      return;
    }

    // 1. Right-click or keyboard context trigger on Tab Item or Tab Strip
    const tabEl = resolvedTarget && resolvedTarget.closest ? resolvedTarget.closest('.tab-item') : null;
    const tabStripEl = resolvedTarget && resolvedTarget.closest ? resolvedTarget.closest('.tab-strip') : null;
    if (tabEl || tabStripEl) {
      const targetId = tabEl ? tabEl.dataset.tabId : (contextMenuTargetTabId || activeTabId);
      contextMenuTargetTabId = targetId || activeTabId;
      if (tabContextMenu) {
        positionContextMenu(tabContextMenu, x, y, resolvedOpener);
        return;
      }
    }

    // 2. Right-click or keyboard context trigger on Status Bar
    const statusBarEl = resolvedTarget && resolvedTarget.closest ? resolvedTarget.closest('#status-bar') : null;
    if (statusBarEl && statusContextMenu) {
      positionContextMenu(statusContextMenu, x, y, resolvedOpener);
      return;
    }

    // 3. Regular Editor / Workspace Context Menu
    if (window.ChromeLayout && !window.ChromeLayout.hasVisibleItems('context')) {
      return;
    }
    forgetContextTabUnlessOnTab(resolvedTarget);
    syncTabsSubmenu();
    if (agentBridge) agentBridge.syncHarnessContextMenuItems();
    if (window.ChromeLayout && typeof window.ChromeLayout.syncDividers === 'function') {
      window.ChromeLayout.syncDividers('context');
    }
    if (window.ChromeLayout && !window.ChromeLayout.hasVisibleItems('context')) {
      return;
    }
    positionContextMenu(contextMenu, x, y, resolvedOpener);
  }

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (Date.now() - lastKeyboardContextMenuAt < 120) return;
    let x = e.clientX;
    let y = e.clientY;
    const opener = document.activeElement;
    if (x === 0 && y === 0 && window.MenuA11y && typeof window.MenuA11y.computeAnchorPoint === 'function') {
      const pt = window.MenuA11y.computeAnchorPoint(e.target || opener, { width: window.innerWidth, height: window.innerHeight });
      x = pt.x;
      y = pt.y;
    }
    openContextMenuForTarget(e.target, x, y, opener);
  });

  window.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const isContextKey = e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey);
    if (!isContextKey) return;
    e.preventDefault();
    e.stopPropagation();
    lastKeyboardContextMenuAt = Date.now();
    const active = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : (getActiveEditor() || editorEl);
    const pt = (window.MenuA11y && typeof window.MenuA11y.computeAnchorPoint === 'function')
      ? window.MenuA11y.computeAnchorPoint(active, { width: window.innerWidth, height: window.innerHeight })
      : { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
    openContextMenuForTarget(active, pt.x, pt.y, active);
  });

  window.addEventListener('click', (e) => {
    const subEl = document.getElementById('ctx-tabs-submenu');
    const fmtSubEl = document.getElementById('ctx-format-submenu');
    const inCtx = contextMenu && contextMenu.contains(e.target);
    const inTabCtx = tabContextMenu && tabContextMenu.contains(e.target);
    const inAgentTabCtx = agentTabContextMenu && agentTabContextMenu.contains(e.target);
    const inStatCtx = statusContextMenu && statusContextMenu.contains(e.target);
    const inSub = subEl && subEl.contains(e.target);
    const inHeaderOverflow = (headerOverflowMenu && headerOverflowMenu.contains(e.target))
      || (btnHeaderOverflow && btnHeaderOverflow.contains(e.target));
    const inFmtSub = fmtSubEl && fmtSubEl.contains(e.target);
    if (!inCtx && !inTabCtx && !inAgentTabCtx && !inStatCtx && !inSub && !inFmtSub && !inHeaderOverflow) {
      hideAllContextMenus();
    }
  });

  // Tab Header Context Menu Actions
  if (tabContextMenu) {
    const btnTabNew = document.getElementById('tab-ctx-new-file');
    if (btnTabNew) {
      btnTabNew.onclick = () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        newTab();
      };
    }

    const btnTabOpen = document.getElementById('tab-ctx-open-file');
    if (btnTabOpen) {
      btnTabOpen.onclick = () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        openFile();
      };
    }

    const btnTabClose = document.getElementById('tab-ctx-close');
    if (btnTabClose) {
      btnTabClose.onclick = () => {
        hideAllContextMenus();
        const targetId = contextMenuTargetTabId || activeTabId;
        contextMenuTargetTabId = null;
        closeTab(targetId);
      };
    }

    const btnTabCloseOthers = document.getElementById('tab-ctx-close-others');
    if (btnTabCloseOthers) {
      btnTabCloseOthers.onclick = async () => {
        hideAllContextMenus();
        const targetId = contextMenuTargetTabId || activeTabId;
        contextMenuTargetTabId = null;
        const otherTabs = tabs.filter(t => t.id !== targetId);
        for (const t of otherTabs) {
          await closeTab(t.id);
        }
      };
    }

    const btnTabCloseBelow = document.getElementById('tab-ctx-close-below');
    if (btnTabCloseBelow) {
      btnTabCloseBelow.onclick = async () => {
        hideAllContextMenus();
        const targetId = contextMenuTargetTabId || activeTabId;
        contextMenuTargetTabId = null;
        const targetIdx = tabs.findIndex(t => t.id === targetId);
        if (targetIdx !== -1) {
          const belowTabs = tabs.slice(targetIdx + 1);
          for (const t of belowTabs) {
            await closeTab(t.id);
          }
        }
      };
    }

    const btnTabCloseSaved = document.getElementById('tab-ctx-close-saved');
    if (btnTabCloseSaved) {
      btnTabCloseSaved.onclick = async () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        const savedTabs = tabs.filter(t => !t.isDirty && t.path);
        for (const t of savedTabs) {
          await closeTab(t.id);
        }
      };
    }

    const btnTabCloseAll = document.getElementById('tab-ctx-close-all');
    if (btnTabCloseAll) {
      btnTabCloseAll.onclick = async () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        const allTabs = [...tabs];
        for (const t of allTabs) {
          await closeTab(t.id);
        }
      };
    }

    const btnTabOpenSide = document.getElementById('tab-ctx-open-to-side');
    if (btnTabOpenSide) {
      btnTabOpenSide.onclick = () => {
        hideAllContextMenus();
        const targetId = contextMenuTargetTabId || activeTabId;
        contextMenuTargetTabId = null;
        openSplitEditor(targetId);
      };
    }

    const btnTabCopyPath = document.getElementById('tab-ctx-copy-path');
    if (btnTabCopyPath) {
      btnTabCopyPath.onclick = async () => {
        hideAllContextMenus();
        const targetId = contextMenuTargetTabId || activeTabId;
        contextMenuTargetTabId = null;
        const tab = getTab(targetId);
        const pathToCopy = (tab && tab.path) || (tab && tab.title) || '';
        if (pathToCopy) {
          await copyTextToClipboard(pathToCopy);
          showMessage(t('tabCtxPathCopied') || 'File path copied!', 2500);
        }
      };
    }

    const btnTabReveal = document.getElementById('tab-ctx-reveal-explorer');
    if (btnTabReveal) {
      btnTabReveal.onclick = () => {
        hideAllContextMenus();
        const targetId = contextMenuTargetTabId || activeTabId;
        contextMenuTargetTabId = null;
        const tab = getTab(targetId);
        if (tab && tab.path && window.backend && window.backend.showInFileExplorer) {
          window.backend.showInFileExplorer(tab.path);
        } else if (!tab || !tab.path) {
          showMessage(t('noteNotSavedOnDisk') || 'ノートがまだディスクに保存されていません', 3000, { important: true });
        }
      };
    }
  }

  // Status Bar Context Menu Actions
  if (statusContextMenu) {
    const btnStatCopyMsg = document.getElementById('stat-ctx-copy-message');
    if (btnStatCopyMsg) {
      btnStatCopyMsg.onclick = async () => {
        hideAllContextMenus();
        const msgText = (statMessage && statMessage.textContent ? statMessage.textContent.trim() : '') ||
                        (statMessage && statMessage.title ? statMessage.title.trim() : '');
        if (msgText) {
          await copyTextToClipboard(msgText);
          showMessage(t('statCtxMessageCopied') || 'Status message copied!', 2500);
        } else {
          showMessage('コピーする通知メッセージがありません', 2000);
        }
      };
    }

    const btnStatCopyAll = document.getElementById('stat-ctx-copy-all-info');
    if (btnStatCopyAll) {
      btnStatCopyAll.onclick = async () => {
        hideAllContextMenus();
        const cur = document.getElementById('stat-cursor') ? document.getElementById('stat-cursor').textContent : '';
        const chars = document.getElementById('stat-chars') ? document.getElementById('stat-chars').textContent : '';
        const sel = document.getElementById('stat-selection') ? document.getElementById('stat-selection').textContent : '';
        const enc = document.getElementById('stat-encoding') ? document.getElementById('stat-encoding').textContent : '';
        const auto = document.getElementById('stat-autosave') ? document.getElementById('stat-autosave').textContent : '';
        const msg = statMessage ? statMessage.textContent.trim() : '';

        const fullInfo = [cur, chars, sel, `Encoding: ${enc}`, auto, msg ? `Message: ${msg}` : '']
          .filter(Boolean)
          .join(' | ');

        await copyTextToClipboard(fullInfo);
        showMessage(t('statCtxAllInfoCopied') || 'Status info copied!', 2500);
      };
    }

    const btnStatClearMsg = document.getElementById('stat-ctx-clear-message');
    if (btnStatClearMsg) {
      btnStatClearMsg.onclick = () => {
        hideAllContextMenus();
        if (statMessage) {
          statMessage.textContent = '';
          statMessage.title = '';
          statMessage.removeAttribute('data-quiet');
          statMessage.removeAttribute('data-important');
        }
      };
    }

    const btnStatOpenTasks = document.getElementById('stat-ctx-open-tasks');
    if (btnStatOpenTasks) {
      btnStatOpenTasks.onclick = () => {
        hideAllContextMenus();
        toggleRunningTasksPanel();
      };
    }
  }

  // Context Menu Actions
  const ctxUndo = document.getElementById('ctx-undo');
  if (ctxUndo) {
    ctxUndo.onclick = () => {
      contextMenu.classList.add('hidden');
      const ed = getActiveEditor();
      if (tabUndoHistory && (ed === editorEl || ed === editorSecondary)) {
        applyTabUndoRedo(ed, 'undo');
      } else {
        document.execCommand('undo');
      }
    };
  }
  const ctxRedo = document.getElementById('ctx-redo');
  if (ctxRedo) {
    ctxRedo.onclick = () => {
      contextMenu.classList.add('hidden');
      const ed = getActiveEditor();
      if (tabUndoHistory && (ed === editorEl || ed === editorSecondary)) {
        applyTabUndoRedo(ed, 'redo');
      } else {
        document.execCommand('redo');
      }
    };
  }
  const ctxFind = document.getElementById('ctx-find');
  if (ctxFind) {
    ctxFind.onclick = () => {
      contextMenu.classList.add('hidden');
      openFindBar(false);
    };
  }
  const ctxReplace = document.getElementById('ctx-replace');
  if (ctxReplace) {
    ctxReplace.onclick = () => {
      contextMenu.classList.add('hidden');
      openFindBar(true);
    };
  }
  const ctxGotoLine = document.getElementById('ctx-goto-line');
  if (ctxGotoLine) {
    ctxGotoLine.onclick = () => {
      contextMenu.classList.add('hidden');
      openGotoLineModal();
    };
  }
  const ctxQuickPick = document.getElementById('ctx-quick-pick');
  if (ctxQuickPick) {
    ctxQuickPick.onclick = () => {
      contextMenu.classList.add('hidden');
      openQuickPick();
    };
  }
  const ctxOpenFolder = document.getElementById('ctx-open-folder');
  if (ctxOpenFolder) {
    ctxOpenFolder.onclick = () => {
      contextMenu.classList.add('hidden');
      openFolder();
    };
  }
  document.getElementById('ctx-llm-query').onclick = () => {
    contextMenu.classList.add('hidden');
    openInlinePromptBar();
  };
  const ctxAiCorrect = document.getElementById('ctx-ai-correct');
  if (ctxAiCorrect) {
    ctxAiCorrect.onclick = () => {
      contextMenu.classList.add('hidden');
      triggerAICorrection();
    };
  }
  const ctxCommandBar = document.getElementById('ctx-command-bar');
  if (ctxCommandBar) {
    ctxCommandBar.onclick = () => {
      contextMenu.classList.add('hidden');
      openCommandBar();
    };
  }
  const ctxConvertMermaid = document.getElementById('ctx-convert-mermaid');
  if (ctxConvertMermaid) {
    ctxConvertMermaid.onclick = () => {
      contextMenu.classList.add('hidden');
      convertSelectionToMermaid();
    };
  }
  const ctxMermaidToImage = document.getElementById('ctx-mermaid-to-image');
  if (ctxMermaidToImage) {
    ctxMermaidToImage.onclick = () => {
      contextMenu.classList.add('hidden');
      generateImageFromMermaid();
    };
  }
  document.getElementById('ctx-save-txt').onclick = () => {
    contextMenu.classList.add('hidden');
    exportPlainText();
  };
  const ctxExportHtml = document.getElementById('ctx-export-html');
  if (ctxExportHtml) {
    ctxExportHtml.onclick = () => {
      contextMenu.classList.add('hidden');
      exportHtml();
    };
  }
  const ctxCopyRichText = document.getElementById('ctx-copy-rich-text');
  if (ctxCopyRichText) {
    ctxCopyRichText.onclick = () => {
      contextMenu.classList.add('hidden');
      copyAsRichText();
    };
  }
  document.getElementById('ctx-cut').onclick = () => {
    contextMenu.classList.add('hidden');
    document.execCommand('cut');
  };
  document.getElementById('ctx-copy').onclick = () => {
    contextMenu.classList.add('hidden');
    document.execCommand('copy');
  };
  document.getElementById('ctx-paste').onclick = () => {
    contextMenu.classList.add('hidden');
    navigator.clipboard.readText().then(text => {
      insertTextWithUndo(text);
      onEditorInput();
    }).catch(() => document.execCommand('paste'));
  };
  document.getElementById('ctx-select-all').onclick = () => {
    contextMenu.classList.add('hidden');
    editorEl.select();
  };
  document.getElementById('ctx-insert-date').onclick = () => {
    contextMenu.classList.add('hidden');
    insertDateAtCursor();
  };
  document.getElementById('ctx-toggle-preview').onclick = () => {
    contextMenu.classList.add('hidden');
    togglePreview();
  };
  if (ctxPreviewSide) {
    ctxPreviewSide.onclick = () => {
      contextMenu.classList.add('hidden');
      const previewTarget = contextMenuTargetTabId || activeTabId;
      contextMenuTargetTabId = null; // the tab was named once
      openPreviewToSide(previewTarget);
    };
  }
  if (ctxOpenToSide) {
    ctxOpenToSide.onclick = () => {
      contextMenu.classList.add('hidden');
      const target = contextMenuTargetTabId || activeTabId;
      contextMenuTargetTabId = null; // used up: the next menu is about whatever it is opened on
      openSplitEditor(target);
    };
  }
  if (ctxSaveAs) {
    ctxSaveAs.onclick = () => {
      contextMenu.classList.add('hidden');
      const saveTarget = contextMenuTargetTabId || activeTabId;
      contextMenuTargetTabId = null;
      const tab = getTab(saveTarget);
      if (tab) {
        saveTabNow(tab, true);
      }
    };
  }
  document.getElementById('ctx-settings').onclick = () => {
    contextMenu.classList.add('hidden');
    openSettings();
  };
  const ctxZen = document.getElementById('ctx-zen');
  if (ctxZen) {
    ctxZen.onclick = () => {
      contextMenu.classList.add('hidden');
      toggleZenMode();
      refocusEditor();
    };
  }
  const ctxFullscreen = document.getElementById('ctx-fullscreen');
  if (ctxFullscreen) {
    ctxFullscreen.onclick = () => {
      contextMenu.classList.add('hidden');
      toggleFullscreen();
      refocusEditor();
    };
  }
  const ctxVoiceInput = document.getElementById('ctx-voice-input');
  if (ctxVoiceInput) {
    ctxVoiceInput.onclick = () => {
      contextMenu.classList.add('hidden');
      triggerVoiceToggle();
    };
  }

  // Header Button Bindings
  btnNewTab.onclick = () => createTab();
  if (btnNewFile) btnNewFile.onclick = () => createTab();
  if (btnOpenTab) btnOpenTab.onclick = () => openFile();
  if (btnPinTabs) btnPinTabs.onclick = () => togglePinTabs();
  btnOpenFile.onclick = () => openFile();
  if (btnOpenFolder) btnOpenFolder.onclick = () => openFolder();
  btnSaveFile.onclick = () => saveActiveFile(false);
  if (btnFind) btnFind.onclick = () => openFindBar(false);
  if (btnHeaderLLM) btnHeaderLLM.onclick = () => openInlinePromptBar();
  // Zen mode and full screen: the same toggles as their shortcuts; the note gets the focus back so typing goes on.
  const refocusEditor = () => { const ed = getActiveEditor(); if (ed) ed.focus(); };
  if (btnZen) btnZen.onclick = () => { toggleZenMode(); refocusEditor(); };
  if (btnFullscreen) btnFullscreen.onclick = () => { toggleFullscreen(); refocusEditor(); };
  // Voice input: the same toggle as the shortcut. The button shows the recording state, which
  // VoiceInput reports through one listener (nothing polls).
  if (btnVoiceInput) btnVoiceInput.onclick = () => { triggerVoiceToggle(); };
  // Quick Capture exists only where the native popup does (Windows). Elsewhere the button is removed
  // rather than hidden, so the toolbar-layout logic (which toggles the hidden class itself) cannot bring it back.
  if (btnQuickCapture) {
    if (window.backend && window.backend.openQuickCapture) {
      btnQuickCapture.onclick = () => { Promise.resolve(window.backend.openQuickCapture()).catch(() => {}); };
    } else {
      if (btnQuickCapture.parentNode) btnQuickCapture.parentNode.removeChild(btnQuickCapture);
    }
  }
  if (window.VoiceInput && window.VoiceInput.onStateChange) {
    window.VoiceInput.onStateChange((recording) => {
      if (btnVoiceInput) btnVoiceInput.classList.toggle('active', !!recording);
    });
  }
  if (btnToggleSplit) btnToggleSplit.onclick = () => toggleSplitMode();
  if (btnPreviewSide) btnPreviewSide.onclick = () => openPreviewToSide();
  if (btnAgentSide) btnAgentSide.onclick = () => toggleAgentPane();
  btnTogglePreview.onclick = () => togglePreview();
  if (btnOutline) btnOutline.onclick = () => toggleOutlineDrawer();
  btnSettings.onclick = () => openSettings();

  if (btnSecondaryAgent) {
    btnSecondaryAgent.onclick = () => openAgentPane();
  }

  // Secondary Pane Button Bindings
  if (btnSecondarySync) {
    btnSecondarySync.onclick = () => {
      syncScrollEnabled = !syncScrollEnabled;
      btnSecondarySync.classList.toggle('active', syncScrollEnabled);
    };
  }
  if (btnSecondaryMode) {
    btnSecondaryMode.onclick = async () => {
      clearGhostText();
      if (secondaryViewMode === 'editor') {
        const secTab = getTab(secondaryTabId);
        if (secTab && editorSecondary) {
          secTab.content = editorSecondary.value;
          secTab.cursorPos = editorSecondary.selectionStart;
        }
        await ensureRendererLibraries();
        secondaryViewMode = 'preview';
      } else {
        secondaryViewMode = 'editor';
      }
      updateSecondaryPane();
      renderTabs(); // the right page has a strip of its own only while it is a note page
      if (secondaryViewMode === 'editor' && editorSecondary) {
        editorSecondary.focus();
      }
    };
  }
  if (btnSecondaryClose) {
    btnSecondaryClose.onclick = () => closeSecondaryPane();
  }
  if (secondaryPaneHeader) {
    secondaryPaneHeader.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      activePane = 'secondary';
      updatePaneFocusClasses();
      renderTabs();
      updateStatusBar();
    });
  }
  if (secondaryPreviewPane) {
    secondaryPreviewPane.addEventListener('click', () => {
      activePane = 'secondary';
      updatePaneFocusClasses();
      renderTabs();
      updateStatusBar();
    });
  }

  if (statEncoding) {
    const encodingPopover = document.getElementById('encoding-popover');
    const encodingOptUtf8 = document.getElementById('encoding-opt-utf8');
    const encodingOptSjis = document.getElementById('encoding-opt-sjis');
    const encodingOpts = [encodingOptUtf8, encodingOptSjis].filter(Boolean);

    const renderEncodingPopover = () => {
      const tab = getActiveTab();
      const cur = (tab && tab.encoding) || (statEncoding && statEncoding.textContent) || 'UTF-8';
      encodingOpts.forEach((btn) => {
        const active = btn.getAttribute('data-encoding') === cur;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    };

    const positionEncodingPopover = () => {
      if (!encodingPopover) return;
      const r = statEncoding.getBoundingClientRect();
      encodingPopover.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
      encodingPopover.style.bottom = `${Math.round(window.innerHeight - r.top + 6)}px`;
    };

    let encodingPopController = null;
    if (encodingPopover && window.A11y && typeof window.A11y.bindPopover === 'function') {
      encodingPopController = window.A11y.bindPopover({
        trigger: statEncoding,
        popover: encodingPopover,
        initialFocus: () => {
          const tab = getActiveTab();
          const cur = (tab && tab.encoding) || 'UTF-8';
          return cur === 'Shift_JIS' ? encodingOptSjis : encodingOptUtf8;
        },
        onOpen: () => renderEncodingPopover(),
        position: positionEncodingPopover
      });
    } else if (encodingPopover) {
      statEncoding.onclick = (e) => {
        e.stopPropagation();
        const willOpen = encodingPopover.classList.contains('hidden');
        if (willOpen) {
          renderEncodingPopover();
          positionEncodingPopover();
          encodingPopover.classList.remove('hidden');
          statEncoding.setAttribute('aria-expanded', 'true');
        } else {
          encodingPopover.classList.add('hidden');
          statEncoding.setAttribute('aria-expanded', 'false');
        }
      };
    }

    const closeEncodingPopover = (focusTrigger) => {
      if (encodingPopController) {
        encodingPopController.close({ focus: !!focusTrigger });
      } else if (encodingPopover) {
        encodingPopover.classList.add('hidden');
        statEncoding.setAttribute('aria-expanded', 'false');
        if (focusTrigger && statEncoding.focus) statEncoding.focus();
      }
    };

    if (encodingPopover) {
      encodingPopover.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        if (!encodingOpts.length) return;
        const idx = encodingOpts.indexOf(document.activeElement);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const next = idx < 0 ? 0 : (idx + delta + encodingOpts.length) % encodingOpts.length;
        e.preventDefault();
        encodingOpts[next].focus();
      });
    }

    encodingOpts.forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const targetEnc = btn.getAttribute('data-encoding');
        setEncoding(targetEnc);
        renderEncodingPopover();
        closeEncodingPopover(true);
      };
    });
  }
  if (statPii) statPii.onclick = () => togglePiiMask();
  if (statAutosave) statAutosave.onclick = () => toggleAutoSave();
  if (statHighContrast) statHighContrast.onclick = () => toggleHighContrast();
  if (statZoom) {
    const zoomPopover = document.getElementById('zoom-popover');
    const zoomPopOut = document.getElementById('zoom-pop-out');
    const zoomPopIn = document.getElementById('zoom-pop-in');
    const zoomPopReset = document.getElementById('zoom-pop-reset');

    const positionZoomPopover = () => {
      if (!zoomPopover) return;
      const r = statZoom.getBoundingClientRect();
      zoomPopover.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
      zoomPopover.style.bottom = `${window.innerHeight - r.top + 6}px`;
    };

    if (zoomPopover && window.A11y && typeof window.A11y.bindPopover === 'function') {
      window.A11y.bindPopover({
        trigger: statZoom,
        popover: zoomPopover,
        initialFocus: zoomPopOut,
        onOpen: () => { translateDomSubtree(zoomPopover, false); renderZoomStatus(); },
        position: positionZoomPopover
      });
    } else {
      statZoom.onclick = (e) => {
        e.stopPropagation();
        if (!zoomPopover) return zoomReset();
        const willOpen = zoomPopover.classList.contains('hidden');
        if (willOpen) {
          translateDomSubtree(zoomPopover, false);
          renderZoomStatus();
          positionZoomPopover();
          zoomPopover.classList.remove('hidden');
        } else {
          zoomPopover.classList.add('hidden');
        }
      };
    }
    if (zoomPopOut) zoomPopOut.onclick = (e) => { e.stopPropagation(); zoomOut(); };
    if (zoomPopIn) zoomPopIn.onclick = (e) => { e.stopPropagation(); zoomIn(); };
    if (zoomPopReset) zoomPopReset.onclick = (e) => { e.stopPropagation(); zoomReset(); };
  }
  let wheelZoomAttached = false;
  const onWheelZoom = (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY < 0) zoomIn();
      else if (e.deltaY > 0) zoomOut();
    }
  };
  const setWheelZoomActive = (active) => {
    if (active && !wheelZoomAttached) {
      window.addEventListener('wheel', onWheelZoom, { passive: false });
      wheelZoomAttached = true;
    } else if (!active && wheelZoomAttached) {
      window.removeEventListener('wheel', onWheelZoom, { passive: false });
      wheelZoomAttached = false;
    }
  };
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Control' || e.key === 'Meta' || e.ctrlKey || e.metaKey) setWheelZoomActive(true);
  }, { passive: true });
  window.addEventListener('keyup', (e) => {
    if (!e.ctrlKey && !e.metaKey) setWheelZoomActive(false);
  }, { passive: true });
  window.addEventListener('blur', () => setWheelZoomActive(false), { passive: true });
  if (statIme) statIme.onclick = () => toggleIME();
  initStatusAI();

  // Header Help button: a small menu (online manual, the release notes when an update is known, About syki::sok).
  if (btnHelp) {
    btnHelp.setAttribute('aria-haspopup', 'true');
    btnHelp.setAttribute('aria-expanded', 'false');
    btnHelp.onclick = () => openHelpMenu();
  }

  // --- Responsive Header Overflow Menu (ResizeObserver + ChromeLayout + MenuA11y) ---
  let headerOverflowRaf = 0;

  function isHeaderOverflowOpen() {
    return !!headerOverflowMenu && !headerOverflowMenu.classList.contains('hidden');
  }

  function syncHeaderOverflowUpdateBadge() {
    if (!headerOverflowUpdateBadge) return;
    const overflowClass = (window.ChromeLayout && window.ChromeLayout.OVERFLOW_CLASS) || 'header-overflow-hidden';
    const helpOverflowed = !!(btnHelp && btnHelp.classList.contains(overflowClass) && !btnHelp.classList.contains('layout-hidden'));
    const hasUpdate = !!(helpUpdateBadge && !helpUpdateBadge.classList.contains('hidden'));
    headerOverflowUpdateBadge.classList.toggle('hidden', !(helpOverflowed && hasUpdate));
  }

  function positionHeaderOverflowMenu() {
    if (!headerOverflowMenu || !btnHeaderOverflow) return;
    const r = btnHeaderOverflow.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 320;
    const pad = 8;
    headerOverflowMenu.style.top = `${Math.round(r.bottom + 4)}px`;
    headerOverflowMenu.style.left = 'auto';
    headerOverflowMenu.style.right = `${Math.max(pad, Math.round(vw - r.right))}px`;
    headerOverflowMenu.style.maxWidth = `${Math.max(160, vw - pad * 2)}px`;
  }

  function closeHeaderOverflowMenu(refocus) {
    if (!isHeaderOverflowOpen()) return;
    if (window.MenuA11y && typeof window.MenuA11y.closeAllMenus === 'function') {
      window.MenuA11y.closeAllMenus({ restoreFocus: !!refocus });
    } else {
      headerOverflowMenu.classList.add('hidden');
      if (btnHeaderOverflow) btnHeaderOverflow.setAttribute('aria-expanded', 'false');
      if (refocus && btnHeaderOverflow && typeof btnHeaderOverflow.focus === 'function') btnHeaderOverflow.focus();
    }
  }

  function populateHeaderOverflowMenu() {
    if (!headerOverflowMenu) return [];
    const overflowed = (window.ChromeLayout && typeof window.ChromeLayout.getOverflowedToolbarButtons === 'function')
      ? window.ChromeLayout.getOverflowedToolbarButtons(document)
      : [];
    headerOverflowMenu.innerHTML = '';
    const created = [];
    overflowed.forEach((srcBtn) => {
      if (!srcBtn || srcBtn.classList.contains('hidden') || srcBtn.classList.contains('layout-hidden')) return;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'menu-item overflow-menu-item';
      item.setAttribute('role', 'menuitem');
      item.setAttribute('data-source-id', srcBtn.id);
      const isPressed = srcBtn.getAttribute('aria-pressed') === 'true';
      if (srcBtn.classList.contains('active') || isPressed) {
        item.classList.add('active');
      }
      if (srcBtn.hasAttribute('aria-pressed')) {
        item.setAttribute('aria-pressed', isPressed ? 'true' : 'false');
      }
      const svg = srcBtn.querySelector('svg');
      if (svg) {
        const iconClone = svg.cloneNode(true);
        iconClone.classList.add('menu-icon');
        iconClone.setAttribute('aria-hidden', 'true');
        item.appendChild(iconClone);
      }
      const rawTitle = srcBtn.getAttribute('title') || srcBtn.getAttribute('aria-label') || srcBtn.id;
      const cleanLabel = (window.ChromeLayout && typeof window.ChromeLayout.stripShortcut === 'function')
        ? window.ChromeLayout.stripShortcut(rawTitle)
        : rawTitle;
      const labelSpan = document.createElement('span');
      labelSpan.className = 'menu-label overflow-menu-label';
      labelSpan.textContent = cleanLabel || srcBtn.id;
      item.appendChild(labelSpan);

      if (srcBtn.id === 'btn-help' && helpUpdateBadge && !helpUpdateBadge.classList.contains('hidden')) {
        const dot = document.createElement('span');
        dot.className = 'overflow-update-badge';
        dot.setAttribute('aria-hidden', 'true');
        if (helpUpdateBadge.title) dot.title = helpUpdateBadge.title;
        item.appendChild(dot);
      }

      item.onclick = (e) => {
        e.stopPropagation();
        closeHeaderOverflowMenu(false);
        srcBtn.click();
      };
      headerOverflowMenu.appendChild(item);
      created.push(item);
    });
    return created;
  }

  function recomputeHeaderOverflow() {
    if (!window.ChromeLayout || typeof window.ChromeLayout.recomputeToolbarOverflow !== 'function') return [];
    const overflowed = window.ChromeLayout.recomputeToolbarOverflow(document);
    syncHeaderOverflowUpdateBadge();
    if (isHeaderOverflowOpen()) {
      if (!overflowed.length) {
        closeHeaderOverflowMenu(false);
      } else {
        populateHeaderOverflowMenu();
        positionHeaderOverflowMenu();
        if (window.MenuA11y && typeof window.MenuA11y.syncMenu === 'function') {
          window.MenuA11y.syncMenu(headerOverflowMenu, document);
        }
      }
    }
    return overflowed;
  }

  function scheduleHeaderOverflowRecompute() {
    if (headerOverflowRaf) return;
    if (typeof requestAnimationFrame === 'function') {
      headerOverflowRaf = requestAnimationFrame(() => {
        headerOverflowRaf = 0;
        recomputeHeaderOverflow();
      });
    } else {
      recomputeHeaderOverflow();
    }
  }

  function openHeaderOverflowMenu() {
    if (!btnHeaderOverflow || !headerOverflowMenu) return;
    if (isHeaderOverflowOpen()) {
      closeHeaderOverflowMenu(true);
      return;
    }
    recomputeHeaderOverflow();
    hideAllContextMenus({ clearOpener: false });
    const items = populateHeaderOverflowMenu();
    if (!items.length) return;
    positionHeaderOverflowMenu();
    if (window.MenuA11y && typeof window.MenuA11y.openMenu === 'function') {
      window.MenuA11y.openMenu(headerOverflowMenu, {
        doc: document,
        opener: btnHeaderOverflow,
        focus: true
      });
    } else {
      headerOverflowMenu.classList.remove('hidden');
      btnHeaderOverflow.setAttribute('aria-expanded', 'true');
      items[0].focus();
    }
  }

  if (btnHeaderOverflow) {
    btnHeaderOverflow.onclick = (e) => {
      e.stopPropagation();
      openHeaderOverflowMenu();
    };
    btnHeaderOverflow.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (!isHeaderOverflowOpen()) openHeaderOverflowMenu();
      }
    });
  }

  const headerElForOverflow = document.getElementById('header');
  if (headerElForOverflow && typeof ResizeObserver === 'function') {
    const headerResizeObserver = new ResizeObserver(() => {
      scheduleHeaderOverflowRecompute();
    });
    headerResizeObserver.observe(headerElForOverflow);
  }
  window.addEventListener('resize', scheduleHeaderOverflowRecompute, { passive: true });
  if (window.ChromeLayout && typeof window.ChromeLayout.onToolbarLayoutChange === 'function') {
    window.ChromeLayout.onToolbarLayoutChange(scheduleHeaderOverflowRecompute);
  }
  recomputeHeaderOverflow();

  function renderStatusOverflowMenu() {
    if (!statusOverflowMenu) return;
    statusOverflowMenu.innerHTML = '';

    const addToggleRow = (labelText, sourceBtn, getBtnLabel, onClick) => {
      if (!sourceBtn) return;
      const row = document.createElement('div');
      row.className = 'status-overflow-row';
      const label = document.createElement('span');
      label.className = 'status-overflow-label';
      label.textContent = labelText;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'status-overflow-action';
      btn.setAttribute('data-source-id', sourceBtn.id);
      const syncBtn = () => {
        btn.textContent = getBtnLabel();
        const pressed = sourceBtn.getAttribute('aria-pressed');
        if (pressed !== null) btn.setAttribute('aria-pressed', pressed);
      };
      syncBtn();
      btn.onclick = (e) => {
        e.stopPropagation();
        onClick();
        syncBtn();
      };
      row.appendChild(label);
      row.appendChild(btn);
      statusOverflowMenu.appendChild(row);
    };

    // High Contrast (shown only while active; Settings > Appearance is the primary toggle)
    if (statHighContrast && !statHighContrast.classList.contains('hidden')) {
      addToggleRow(
        'High Contrast',
        statHighContrast,
        () => (statHighContrast.getAttribute('aria-pressed') === 'true' ? 'ON' : 'OFF'),
        () => toggleHighContrast()
      );
    }

    // Zoom controls
    if (statZoom) {
      const row = document.createElement('div');
      row.className = 'status-overflow-row';
      const label = document.createElement('span');
      label.className = 'status-overflow-label';
      label.textContent = 'Zoom';
      const group = document.createElement('div');
      group.className = 'status-overflow-zoom-group';

      const btnOut = document.createElement('button');
      btnOut.type = 'button';
      btnOut.className = 'status-overflow-action';
      btnOut.setAttribute('aria-label', 'Zoom out');
      btnOut.textContent = '−';

      const btnReset = document.createElement('button');
      btnReset.type = 'button';
      btnReset.className = 'status-overflow-action';
      btnReset.setAttribute('data-source-id', 'stat-zoom');
      btnReset.setAttribute('title', 'Reset zoom to 100%');

      const btnIn = document.createElement('button');
      btnIn.type = 'button';
      btnIn.className = 'status-overflow-action';
      btnIn.setAttribute('aria-label', 'Zoom in');
      btnIn.textContent = '＋';

      const syncZoom = () => {
        btnReset.textContent = (statZoom && statZoom.textContent) || '100%';
      };
      syncZoom();
      btnOut.onclick = (e) => { e.stopPropagation(); zoomOut(); syncZoom(); };
      btnReset.onclick = (e) => { e.stopPropagation(); zoomReset(); syncZoom(); };
      btnIn.onclick = (e) => { e.stopPropagation(); zoomIn(); syncZoom(); };

      group.appendChild(btnOut);
      group.appendChild(btnReset);
      group.appendChild(btnIn);
      row.appendChild(label);
      row.appendChild(group);
      statusOverflowMenu.appendChild(row);
    }

    // IME Guardian (shown when enabled/available on platform)
    if (statIme && statIme.style.display !== 'none') {
      addToggleRow(
        'IME',
        statIme,
        () => (statIme.getAttribute('aria-pressed') === 'true' ? 'ON' : 'OFF'),
        () => toggleIME()
      );
    }

    // PII Masking (only for cloud AI endpoints)
    if (statPii && isCloudEndpoint(config && config.text)) {
      addToggleRow(
        'PII Mask',
        statPii,
        () => (statPii.getAttribute('aria-pressed') === 'true' ? 'ON' : 'OFF'),
        () => togglePiiMask()
      );
    }

    // Autosave
    addToggleRow(
      'Autosave',
      statAutosave,
      () => (statAutosave && statAutosave.getAttribute('aria-pressed') === 'true' ? 'ON' : 'OFF'),
      () => toggleAutoSave()
    );

    // Encoding (UTF-8 / Shift_JIS)
    if (statEncoding) {
      const row = document.createElement('div');
      row.className = 'status-overflow-row';
      const label = document.createElement('span');
      label.className = 'status-overflow-label';
      label.textContent = 'Encoding';
      const group = document.createElement('div');
      group.className = 'status-overflow-zoom-group';

      const makeEncBtn = (enc) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'status-overflow-action';
        b.textContent = enc;
        const sync = () => {
          const cur = (statEncoding && statEncoding.textContent) || 'UTF-8';
          b.setAttribute('aria-pressed', cur === enc ? 'true' : 'false');
        };
        sync();
        b.onclick = (e) => {
          e.stopPropagation();
          setEncoding(enc);
          syncUtf8();
          syncSjis();
        };
        return { btn: b, sync };
      };
      const u = makeEncBtn('UTF-8');
      const s = makeEncBtn('Shift_JIS');
      const syncUtf8 = u.sync;
      const syncSjis = s.sync;
      group.appendChild(u.btn);
      group.appendChild(s.btn);
      row.appendChild(label);
      row.appendChild(group);
      statusOverflowMenu.appendChild(row);
    }
  }

  let statusOverflowController = null;
  if (statOverflowBtn && statusOverflowMenu) {
    const positionStatusOverflow = () => {
      if (window.innerWidth > NARROW_CHROME_BREAKPOINT && statusOverflowController) {
        statusOverflowController.close({ focus: false });
        return;
      }
      const r = statOverflowBtn.getBoundingClientRect();
      statusOverflowMenu.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
      statusOverflowMenu.style.bottom = `${Math.round(window.innerHeight - r.top + 6)}px`;
      syncFloatingToastOffset();
    };
    if (window.A11y && typeof window.A11y.bindPopover === 'function') {
      statusOverflowController = window.A11y.bindPopover({
        trigger: statOverflowBtn,
        popover: statusOverflowMenu,
        onOpen: () => renderStatusOverflowMenu(),
        onClose: () => syncFloatingToastOffset(),
        position: positionStatusOverflow
      });
    } else {
      statOverflowBtn.onclick = (e) => {
        e.stopPropagation();
        const willOpen = statusOverflowMenu.classList.contains('hidden');
        if (willOpen) {
          renderStatusOverflowMenu();
          positionStatusOverflow();
          statusOverflowMenu.classList.remove('hidden');
          statOverflowBtn.setAttribute('aria-expanded', 'true');
          syncFloatingToastOffset();
        } else {
          statusOverflowMenu.classList.add('hidden');
          statOverflowBtn.setAttribute('aria-expanded', 'false');
          syncFloatingToastOffset();
        }
      };
    }
  }

  // External Agent / Slot config management removed for syki.
  let settingsModalController = null;
  function ensureSettingsModal() {
    if (settingsModalController) return settingsModalController;
    if (typeof window === 'undefined' || !window.SykiSettingsModal) return null;
    settingsModalController = window.SykiSettingsModal.create({
      document,
      window,
      getConfig: () => config,
      getSnapshot: () => openedConfigSnapshot,
      setSnapshot: (snap) => { openedConfigSnapshot = snap; },
      consumeRefreshRequested: () => {
        const requested = settingsRefreshRequested;
        settingsRefreshRequested = false;
        return requested;
      },
      getElements: () => ({
        settingsModal: getSettingsModal(),
        contextMenu,
        tabBtnGeneral: getTabBtnGeneral(),
        tabBtnModel: getTabBtnModel(),
        tabBtnMedia: getTabBtnMedia(),
        tabBtnTools: getTabBtnTools(),
        tabBtnShortcuts: getTabBtnShortcuts(),
        paneGeneral: getPaneGeneral(),
        paneText: getPaneText(),
        paneImage: getPaneImage(),
        paneModel: getPaneModel(),
        paneMedia: getPaneMedia(),
        paneTools: getPaneTools(),
        paneShortcuts: getPaneShortcuts(),
      }),
      getRecordingAction: () => activeRecordingAction,
      clearRecordingAction: () => { activeRecordingAction = null; },
      isShortcutsDirtyOrUnrendered: () => !shortcutsTableRendered || shortcutsTableDirty || activeRecordingAction,
      renderShortcutsTable: () => renderShortcutsTable(),
      syncTextProviderSelect: () => syncTextProviderSelect(),
      updateApiKeyPlaceholders: () => updateApiKeyPlaceholders(),
      listToText: (arr, sep) => listToText(arr, sep),
      voiceRefineEnabled: () => voiceRefineEnabled(),
      initMeetingAudioSettings: () => initMeetingAudioSettings(),
      cliResultPlacement: () => cliResultPlacement(),
      showAppearanceControls: (v) => showAppearanceControls(v),
      updateImeGuardianCapabilityHint: () => updateImeGuardianCapabilityHint(),
      applyTrayCapabilityUI: () => applyTrayCapabilityUI(),
      renderCloudConsentRow: () => renderCloudConsentRow(),
      updateCheckAtStartup: () => updateCheckAtStartup(),
      getPlatformCapabilities: () => platformCapabilities,
      isMac: () => isMac,
      getIsAppearancePreviewing: () => appearancePreviewing,
      clearShortcutParseCache: () => clearShortcutParseCache(),
      updateShortcutLabels: () => updateShortcutLabels(),
      refreshSendToStatus: () => refreshSendToStatus(),
      refreshFileTypesStatus: () => refreshFileTypesStatus(),
      refreshPiiFilterLocalUi: () => refreshPiiFilterLocalUi(),
      applyLanguage: () => applyLanguage(),
      applyTheme: () => applyTheme(),
      applyChromeLayout: () => applyChromeLayout(),
      getActiveEditor: () => getActiveEditor(),
      t,
      oneLineFailure: (e) => oneLineFailure(e, false),
      setLastDetectedProvider: (v) => { lastDetectedProvider = v; },
      renderProviderDetectLine: () => renderProviderDetectLine(),
    });
    return settingsModalController;
  }

  function switchSettingsTab(tabName) {
    const ctrl = ensureSettingsModal();
    if (ctrl) ctrl.switchTab(tabName);
  }

  // --- Dynamic Keyboard Shortcuts Engine ---

  // The shortcuts of a config that may hold anything (config.json is edited by hand, and agents write it): only a string can be a
  // key combination ('' and null mean "unassigned"). A number, true or a list in its place would make every key press throw in
  // parseShortcutString and keep Settings from opening, so it is left out and that action keeps its default.
  function usableShortcuts(map) {
    const out = {};
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      Object.keys(map).forEach((k) => {
        if (k !== '__proto__' && (typeof map[k] === 'string' || map[k] === null)) out[k] = map[k];
      });
    }
    return out;
  }

  function formatShortcutForDisplay(shortcutStr) {
    if (!shortcutStr) return '';
    const parts = shortcutStr.split('+').map(p => p.trim());
    const normalizeKey = (k) => {
      if (k === 'ArrowUp' || k === 'Up') return '↑';
      if (k === 'ArrowDown' || k === 'Down') return '↓';
      if (k === 'ArrowLeft' || k === 'Left') return '←';
      if (k === 'ArrowRight' || k === 'Right') return '→';
      if (k === 'Enter' || k === 'Return') return 'Enter';
      return k;
    };

    if (isMac) {
      const hasCmd = parts.some(p => p === 'Cmd' || p === 'Command' || p === '⌘');
      const hasCtrl = parts.some(p => p === 'Ctrl' || p === 'Control');
      // If legacy shortcut has only 'Ctrl' on Mac, display as 'Cmd'
      if (hasCtrl && !hasCmd) {
        return parts.map(p => (p === 'Ctrl' || p === 'Control') ? 'Cmd' : (p === 'Alt' ? 'Option' : normalizeKey(p))).join('+');
      }
      return parts.map(p => p === 'Alt' ? 'Option' : normalizeKey(p)).join('+');
    } else {
      // Windows/Linux: normalize Cmd -> Ctrl, Option -> Alt
      return parts.map(p => (p === 'Cmd' || p === 'Command') ? 'Ctrl' : (p === 'Option' ? 'Alt' : normalizeKey(p))).join('+');
    }
  }

  function getShortcutDisplay(key, fallback) {
    return formatShortcutForDisplay((config.shortcuts && config.shortcuts[key]) || fallback || '');
  }

  // A palette description's "{sc}" is the action's CURRENT binding; an unassigned action drops the empty "()".
  function paletteDescWithShortcut(descKey, actionKey) {
    const sc = getEffectiveShortcut(actionKey);
    const text = t(descKey, { sc: sc ? formatShortcutForDisplay(sc) : '' });
    return sc ? text : text.replace(/\s*[(（]\s*[)）]\s*$/, '');
  }

  // The palette entry's description names the CURRENT voice-input binding; an unassigned one shows none.
  function voiceInputPaletteDesc() {
    const sc = getEffectiveShortcut('voiceInput');
    const text = t('cmdPaletteVoiceInputDesc', { sc: sc ? formatShortcutForDisplay(sc) : '' });
    return sc ? text : text.replace(/\s*[(（]\s*[)）]\s*$/, '');
  }

  // matchShortcut runs ~36 times per keydown; the shortcut strings are immutable,
  // so their parsed form is memoized (cleared when shortcuts are re-recorded).
  const shortcutParseCache = new Map();

  function parseShortcutString(shortcutStr) {
    let parsed = shortcutParseCache.get(shortcutStr);
    if (parsed !== undefined) return parsed;

    const parts = shortcutStr.split('+').map(p => p.trim());

    let hasCtrl = false;
    let hasCmd = false;
    let hasShift = false;
    let hasAlt = false;
    let mainKey = null;

    for (const p of parts) {
      if (p === 'Ctrl' || p === 'Control') hasCtrl = true;
      else if (p === 'Cmd' || p === 'Command' || p === '⌘') hasCmd = true;
      else if (p === 'Shift' || p === '⇧') hasShift = true;
      else if (p === 'Alt' || p === 'Option' || p === '⌥') hasAlt = true;
      else mainKey = p;
    }

    parsed = mainKey
      ? { hasCtrl, hasCmd, hasShift, hasAlt, target: mainKey.toUpperCase() }
      : null;

    if (shortcutParseCache.size > 256) shortcutParseCache.clear();
    shortcutParseCache.set(shortcutStr, parsed);
    return parsed;
  }

  function clearShortcutParseCache() {
    shortcutParseCache.clear();
  }

  function matchShortcut(e, shortcutStr) {
    if (!shortcutStr) return false;
    const parsed = parseShortcutString(shortcutStr);
    if (!parsed) return false;
    const hasCtrl = parsed.hasCtrl;
    const hasCmd = parsed.hasCmd;
    const hasShift = parsed.hasShift;
    const hasAlt = parsed.hasAlt;

    if (isMac) {
      let reqMeta = hasCmd;
      let reqCtrl = hasCtrl;
      // If a shortcut was configured with only "Ctrl" (e.g. from older default or Windows config),
      // treat it as Cmd on Mac unless Cmd was also explicitly specified (like 'Ctrl+Cmd+F')
      if (hasCtrl && !hasCmd) {
        reqMeta = true;
        reqCtrl = false;
      }
      if (reqMeta !== Boolean(e.metaKey)) return false;
      if (reqCtrl !== Boolean(e.ctrlKey)) return false;
    } else {
      // "Ctrl+Cmd+X" is a macOS chord (Zen mode is Ctrl+Cmd+Z, full screen Ctrl+Cmd+F). The Windows recorder never writes Cmd, so one
      // that got here came from a Mac's settings; reading it as plain Ctrl+X would swallow Ctrl+Z / Ctrl+F, so it matches nothing.
      if (hasCtrl && hasCmd) return false;
      // On Windows / Linux: Ctrl or Cmd matches e.ctrlKey
      const reqCtrl = hasCtrl || hasCmd;
      if (reqCtrl !== Boolean(e.ctrlKey)) return false;
    }

    if (hasShift !== Boolean(e.shiftKey)) return false;
    if (hasAlt !== Boolean(e.altKey)) return false;

    const target = parsed.target;
    if (target === '\\' || target === 'BACKSLASH') {
      return e.key === '\\' || e.code === 'Backslash';
    }
    if (target === ',' || target === 'COMMA') {
      return e.key === ',' || e.code === 'Comma';
    }
    if (target === 'UP' || target === 'ARROWUP' || target === '↑') {
      return e.key === 'ArrowUp';
    }
    if (target === 'DOWN' || target === 'ARROWDOWN' || target === '↓') {
      return e.key === 'ArrowDown';
    }
    if (target === 'ENTER' || target === 'RETURN') {
      return e.key === 'Enter';
    }
    if (target.startsWith('F') && !isNaN(target.substring(1))) {
      return e.key.toUpperCase() === target;
    }
    // Digits: on macOS, holding Option/Alt composes a different character into
    // e.key (Option+1 -> '¡', Option+2 -> '™', Option+3 -> '£', ...), so a
    // shortcut recorded as e.g. "Option+1" would otherwise never match. `.code`
    // stays the physical digit key regardless of Option, on every platform.
    if (target.length === 1 && target >= '0' && target <= '9') {
      return e.key === target || e.code === 'Digit' + target || e.code === 'Numpad' + target;
    }
    // Punctuation the shortcut recorder can produce, subject to the same
    // Option-composition problem as digits (e.g. Option+, -> '≤' on macOS,
    // Option+\ -> '«'). '\\' and ',' already have dedicated branches above;
    // this covers the rest of the recorder's punctuation keys. Declared inline
    // (rather than module-level) so this function stays a single self-contained
    // unit — some of this repo's tests extract matchShortcut's source text
    // standalone and eval it in an isolated sandbox.
    const punctCodeMap = {
      '`': 'Backquote', '.': 'Period', '/': 'Slash', ';': 'Semicolon',
      "'": 'Quote', '[': 'BracketLeft', ']': 'BracketRight', '-': 'Minus', '=': 'Equal'
    };
    const punctCode = punctCodeMap[target];
    if (punctCode) {
      return e.key === target || e.code === punctCode;
    }
    return (e.key && e.key.toUpperCase() === target) || (e.code && e.code.toUpperCase() === 'KEY' + target);
  }

  function updateShortcutLabels() {
    if (!config.shortcuts) return;

    const setLabel = (id, sc) => {
      const el = document.getElementById(id);
      if (el && sc) el.textContent = formatShortcutForDisplay(sc);
    };
    setLabel('sc-ctx-undo', isMac ? 'Cmd+Z' : 'Ctrl+Z');
    setLabel('sc-ctx-redo', isMac ? 'Cmd+Shift+Z' : 'Ctrl+Y');
    setLabel('sc-ctx-cut', isMac ? 'Cmd+X' : 'Ctrl+X');
    setLabel('sc-ctx-copy', isMac ? 'Cmd+C' : 'Ctrl+C');
    setLabel('sc-ctx-paste', isMac ? 'Cmd+V' : 'Ctrl+V');
    setLabel('sc-ctx-select-all', isMac ? 'Cmd+A' : 'Ctrl+A');
    setLabel('sc-ctx-find', config.shortcuts.find);
    setLabel('sc-ctx-replace', config.shortcuts.replace);
    setLabel('sc-ctx-goto-line', config.shortcuts.gotoLine);
    setLabel('sc-ctx-quick-pick', config.shortcuts.quickPick);
    setLabel('sc-ctx-open-folder', config.shortcuts.openFolder);
    setLabel('sc-ctx-ai-correct', config.shortcuts.aiCorrection);
    setLabel('sc-ctx-convert-mermaid', config.shortcuts.convertMermaid);
    setLabel('sc-ctx-mermaid-to-image', config.shortcuts.mermaidToImage);
    setLabel('sc-ctx-save-txt', config.shortcuts.exportPlainText);
    setLabel('sc-ctx-insert-date', config.shortcuts.insertDate);
    setLabel('sc-ctx-toggle-preview', config.shortcuts.togglePreview);
    const previewSideScEl = document.getElementById('sc-ctx-preview-side');
    if (previewSideScEl) previewSideScEl.textContent = config.shortcuts.previewToSide ? formatShortcutForDisplay(config.shortcuts.previewToSide) : '';
    // Unlike setLabel, an unassigned voice-input shortcut must blank its label, not keep a stale one.
    const voiceScEl = document.getElementById('sc-ctx-voice-input');
    if (voiceScEl) voiceScEl.textContent = config.shortcuts.voiceInput ? formatShortcutForDisplay(config.shortcuts.voiceInput) : '';
    const zenScEl = document.getElementById('sc-ctx-zen');
    if (zenScEl) zenScEl.textContent = config.shortcuts.zenMode ? formatShortcutForDisplay(config.shortcuts.zenMode) : '';
    const fullscreenScEl = document.getElementById('sc-ctx-fullscreen');
    if (fullscreenScEl) fullscreenScEl.textContent = config.shortcuts.toggleFullscreen ? formatShortcutForDisplay(config.shortcuts.toggleFullscreen) : '';
    const askScEl = document.getElementById('sc-ctx-inline-prompt');
    if (askScEl) askScEl.textContent = config.shortcuts.inlinePrompt ? formatShortcutForDisplay(config.shortcuts.inlinePrompt) : '';
    const commandBarScEl = document.getElementById('sc-ctx-command-bar');
    if (commandBarScEl) commandBarScEl.textContent = config.shortcuts.commandBar ? formatShortcutForDisplay(config.shortcuts.commandBar) : '';

    const setFormatLabel = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.textContent = config.shortcuts[key] ? formatShortcutForDisplay(config.shortcuts[key]) : '';
    };
    setFormatLabel('sc-ctx-fmt-bold', 'formatBold');
    setFormatLabel('sc-ctx-fmt-italic', 'formatItalic');
    setFormatLabel('sc-ctx-fmt-strikethrough', 'formatStrikethrough');
    setFormatLabel('sc-ctx-fmt-inline-code', 'formatInlineCode');
    setFormatLabel('sc-ctx-fmt-link', 'formatLink');
    setFormatLabel('sc-ctx-fmt-h1', 'formatHeading1');
    setFormatLabel('sc-ctx-fmt-h2', 'formatHeading2');
    setFormatLabel('sc-ctx-fmt-h3', 'formatHeading3');
    setFormatLabel('sc-ctx-fmt-bullet-list', 'formatBulletList');
    setFormatLabel('sc-ctx-fmt-ordered-list', 'formatOrderedList');
    setFormatLabel('sc-ctx-fmt-task-list', 'formatTaskList');

    const getSc = (key, fallback) => formatShortcutForDisplay((config.shortcuts && config.shortcuts[key]) || fallback);
    // The i18n titles already end in a default "(Ctrl+O)": drop it before appending the configured one.
    const baseTitle = (text) => (window.ChromeLayout ? window.ChromeLayout.stripShortcut(text) : text);

    if (btnNewTab) btnNewTab.title = `${baseTitle(t('newTabTitle'))} (${getSc('newTab', isMac ? 'Cmd+N' : 'Ctrl+N')})`;
    const pinEl = document.getElementById('btn-pin-tabs');
    if (pinEl) pinEl.title = t((typeof isTabsPinned !== 'undefined' && isTabsPinned) ? 'unpinTabsTitle' : 'pinTabsTitle');
    if (btnOpenFile) btnOpenFile.title = `${baseTitle(t('openFileTitle'))} (${getSc('openFile', isMac ? 'Cmd+O' : 'Ctrl+O')})`;
    if (btnOpenFolder) btnOpenFolder.title = `${baseTitle(t('openFolderTitle'))} (${getSc('openFolder', isMac ? 'Cmd+Shift+O' : 'Ctrl+Shift+O')})`;
    if (btnSaveFile) btnSaveFile.title = `${baseTitle(t('saveFileTitle'))} (${getSc('saveFile', isMac ? 'Cmd+S' : 'Ctrl+S')})`;
    if (btnFind) btnFind.title = `${baseTitle(t('findTitle'))} (${getSc('find', isMac ? 'Cmd+F' : 'Ctrl+F')})`;
    if (btnSearchScraps) btnSearchScraps.title = `${baseTitle(t('searchScrapsTitle'))} (${getSc('searchScraps', isMac ? 'Cmd+Shift+F' : 'Ctrl+Shift+F')})`;
    if (btnHeaderLLM) btnHeaderLLM.title = `${baseTitle(t('llmTitle'))} (${getSc('inlinePrompt', isMac ? 'Cmd+L' : 'Ctrl+L')})`;
    if (btnToggleSplit) btnToggleSplit.title = `${baseTitle(t('splitViewTitle'))} (${getSc('toggleSplit', isMac ? 'Cmd+\\' : 'Ctrl+\\')})`;
    if (btnTogglePreview) btnTogglePreview.title = `${isPreviewMode ? t('edit') : baseTitle(t('togglePreviewTitle'))} (${getSc('togglePreview', isMac ? 'Cmd+P' : 'Ctrl+P')})`;
    if (btnOutline) {
      btnOutline.title = config.shortcuts.toggleOutline
        ? `${baseTitle(t('outlineToggleTitle'))} (${formatShortcutForDisplay(config.shortcuts.toggleOutline)})`
        : baseTitle(t('outlineToggleTitle'));
    }
    const quickCaptureBtnEl = document.getElementById('btn-quick-capture');
    if (quickCaptureBtnEl) {
      quickCaptureBtnEl.title = config.shortcuts.quickCapture
        ? `${baseTitle(t('quickCaptureTitle'))} (${formatShortcutForDisplay(config.shortcuts.quickCapture)})`
        : baseTitle(t('quickCaptureTitle'));
    }
    if (btnVoiceInput) {
      // The shortcut may have been cleared: then the tooltip carries no combo at all.
      btnVoiceInput.title = config.shortcuts.voiceInput
        ? `${baseTitle(t('voiceInputTitle'))} (${formatShortcutForDisplay(config.shortcuts.voiceInput)})`
        : baseTitle(t('voiceInputTitle'));
    }
    if (btnPreviewSide) {
      // A cleared or changed shortcut shows in the tooltip like the others.
      btnPreviewSide.title = config.shortcuts.previewToSide
        ? `${baseTitle(t('previewToSideTitle'))} (${formatShortcutForDisplay(config.shortcuts.previewToSide)})`
        : baseTitle(t('previewToSideTitle'));
    }
    // A cleared shortcut leaves the tooltip without a combo, like the voice button.
    const titleWithKey = (label, key) => (config.shortcuts && config.shortcuts[key])
      ? `${baseTitle(label)} (${formatShortcutForDisplay(config.shortcuts[key])})`
      : baseTitle(label);
    if (btnZen) btnZen.title = titleWithKey(t('zenToggleTitle'), 'zenMode');
    if (btnFullscreen) btnFullscreen.title = titleWithKey(t('fullscreenTitle'), 'toggleFullscreen');
    if (window.A11y && typeof window.A11y.syncEditorExitHint === 'function') {
      window.A11y.syncEditorExitHint(document, formatShortcutForDisplay((config.shortcuts && config.shortcuts.focusChrome) || 'F6'));
    }
  }

  let activeRecordingAction = null;

  // Combos the app itself handles outside the shortcut registry (see the
  // global keydown handler: Ctrl+Tab cycles tabs, Ctrl+, opens Settings).
  // Assigning any user shortcut to one
  // of these would silently do nothing useful (the hardcoded handler always
  // wins first), so recording one is blocked with an inline message instead.
  // The second row is the fixed shortcuts the app handles itself BEFORE the registry is consulted
  // (special paste, task panel, ghost-text word accept; "preview to the side" is a registry shortcut now), and the
  // third row is the editing keys the browser owns: binding an action to any of them would either
  // never fire or break copy/paste/undo, so the recorder refuses them.
  const RESERVED_SYSTEM_SHORTCUTS_WIN = ['Ctrl+Tab', 'Ctrl+,',
    'Ctrl+Shift+V', 'Alt+T', 'Ctrl+ArrowRight',
    // SlotAgent captures every Ctrl+Enter variant in the editor to run a slot, so none of these could ever fire.
    'Ctrl+Enter', 'Ctrl+Shift+Enter', 'Ctrl+Alt+Enter', 'Ctrl+Shift+Alt+Enter',
    'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+A', 'Ctrl+Z', 'Ctrl+Shift+Z', 'Ctrl+Y'];
  // macOS: the native app/Edit menu's key equivalents consume these before the
  // WKWebView's keydown handler ever runs, so binding a user shortcut to one of
  // them would be just as silently useless as the Windows list above. Ctrl+Tab
  // is kept too — this app hardcodes it for tab cycling on every platform, and
  // it must stay physical Ctrl on macOS (Cmd+Tab is the system app switcher).
  // Cmd+, is reserved for the same reason as Windows' Ctrl+, (the app itself
  // hardcodes a Cmd/Ctrl+, fallback to open Settings, independent of isMac —
  // see the "Open Settings shortcut" check in the global keydown handler).
  // F11 is NOT reserved here: macOS' own Mission Control already intercepts it
  // before it ever reaches the WKWebView, and the app's mac default for
  // toggleFullscreen is 'Ctrl+Cmd+F', not F11, so nothing in this app is actually
  // depending on F11 arriving as a keydown on macOS.
  const RESERVED_SYSTEM_SHORTCUTS_MAC = [
    'Ctrl+Tab', 'Cmd+,', 'Cmd+Q', 'Cmd+H', 'Cmd+Option+H', 'Cmd+M',
    'Cmd+Z', 'Cmd+Shift+Z', 'Cmd+X', 'Cmd+C', 'Cmd+V', 'Cmd+A', 'Cmd+Tab', 'Cmd+Space',
    // App-fixed shortcuts (see the Windows list above); Ctrl and Cmd compare as equal.
    'Cmd+Shift+V', 'Option+T', 'Cmd+ArrowRight',
    'Cmd+Enter', 'Cmd+Shift+Enter', 'Cmd+Option+Enter', 'Cmd+Shift+Option+Enter'
  ];

  function getReservedSystemShortcuts() {
    return isMac ? RESERVED_SYSTEM_SHORTCUTS_MAC : RESERVED_SYSTEM_SHORTCUTS_WIN;
  }

  function normalizeComboForCompare(comboStr) {
    if (!comboStr) return '';
    const parts = comboStr.split('+').map(p => p.trim());
    let ctrl = false, shift = false, alt = false, key = '';
    parts.forEach(p => {
      if (p === 'Ctrl' || p === 'Control' || p === 'Cmd' || p === 'Command') ctrl = true;
      else if (p === 'Shift') shift = true;
      else if (p === 'Alt' || p === 'Option') alt = true;
      else key = p.toUpperCase();
    });
    return `${ctrl ? 1 : 0}|${shift ? 1 : 0}|${alt ? 1 : 0}|${key}`;
  }

  function isReservedSystemShortcut(comboStr) {
    if (!comboStr) return false;
    const norm = normalizeComboForCompare(comboStr);
    return getReservedSystemShortcuts().some(r => normalizeComboForCompare(r) === norm);
  }

  function getAllShortcutActionKeys() {
    const keys = [];
    SHORTCUT_GROUPS.forEach(group => group.actions.forEach(act => keys.push(act.key)));
    return keys;
  }

  function getActionLabelKey(actionKey) {
    for (const group of SHORTCUT_GROUPS) {
      const found = group.actions.find(a => a.key === actionKey);
      if (found) return found.labelKey;
    }
    return actionKey;
  }

  // One-time migration + ongoing safety net for macOS shortcut configs, run
  // after every config load (local, backend-synced, or imported):
  //  - Older builds defaulted Zen Mode to Cmd+Shift+Z, which the native Edit
  //    menu's Redo now consumes before the WKWebView ever sees the keydown
  //    (Zen was permanently unreachable). Move stale configs onto the new
  //    default (Ctrl+Cmd+Z).
  //  - A Windows-authored config can fold to a mac-reserved combo once Ctrl is
  //    remapped to Cmd (see matchShortcut's mac branch) — e.g. replace:
  //    'Ctrl+H' becomes Cmd+H (Hide App), silently breaking that action since
  //    the native menu consumes the keystroke first. Fall back to that
  //    action's own mac default instead, but only when the configured combo
  //    differs from that default already: some defaults (like minimize's
  //    Cmd+M) are deliberately in the reserved list and must be left alone.
  // `showToast` is false for the earliest, synchronous local-storage load (so
  // the user isn't shown a toast before the UI has even painted); the
  // authoritative backend config load passes true.
  // Set when a migration below changed a binding; syncBackendConfig saves the config once so the
  // change (and its notice) does not repeat on every start.
  let shortcutMigrationDirty = false;

  // "Insert line below/above" used to default to Ctrl/Cmd+Enter and Ctrl/Cmd+Shift+Enter. SlotAgent
  // captures every Ctrl+Enter variant first (to run a slot), so those bindings never fired; the
  // first replacement default for "below" was Alt+Enter. A config that still holds one of these old
  // defaults is moved to the current default; any other value the user chose is left alone.
  function migrateInsertLineShortcuts() {
    if (!config.shortcuts) return;
    const oldDefaults = {
      insertLineBelow: ['Ctrl+Enter', 'Alt+Enter'],
      insertLineAbove: ['Ctrl+Shift+Enter']
    };
    Object.keys(oldDefaults).forEach((key) => {
      const cur = config.shortcuts[key];
      if (!cur) return;
      const curNorm = normalizeComboForCompare(cur);
      if (oldDefaults[key].some((old) => normalizeComboForCompare(old) === curNorm)) {
        config.shortcuts[key] = DEFAULT_SHORTCUTS[key];
        shortcutMigrationDirty = true;
      }
    });
  }

  // Zen mode used to default to Ctrl+Shift+Z on Windows/Linux, which is Redo almost everywhere. It
  // now defaults to Shift+F11 (next to F11) and Ctrl+Shift+Z is Redo again. macOS already moved
  // (see migrateMacShortcuts), so this only touches the other platforms.
  function migrateZenShortcut(showToast) {
    if (isMac || !config.shortcuts) return;
    const cur = config.shortcuts.zenMode;
    if (!cur || normalizeComboForCompare(cur) !== normalizeComboForCompare('Ctrl+Shift+Z')) return;
    config.shortcuts.zenMode = DEFAULT_SHORTCUTS.zenMode;
    shortcutMigrationDirty = true;
    if (showToast && typeof showMessage === 'function') {
      showMessage(t('zenShortcutMoved', { sc: formatShortcutForDisplay(DEFAULT_SHORTCUTS.zenMode) }), 8000);
    }
  }

  // The inline bar (Ctrl+K) and the prompt dialog (Ctrl+L) became one ask bar on Ctrl+L. A saved Ctrl+K moves to the
  // new default with one notice, unless another action already holds Ctrl+L (then the old key keeps working);
  // the dialog's own binding has nothing left to open and is dropped. Anything else the user chose is kept.
  // Only a config that still carries that dialog binding predates the change: the binding is dropped by the first
  // run, so a Ctrl+K the user assigns to the ask bar afterwards is theirs and is not moved back at the next start.
  function migrateAskShortcuts(showToast) {
    if (!config.shortcuts) return;
    const oldCombo = normalizeComboForCompare('Ctrl+K');
    const newCombo = DEFAULT_SHORTCUTS.inlinePrompt;
    const cur = config.shortcuts.inlinePrompt;
    const predatesMerge = Object.prototype.hasOwnProperty.call(config.shortcuts, 'llmModal');

    if (predatesMerge && cur && normalizeComboForCompare(cur) === oldCombo) {
      const target = normalizeComboForCompare(newCombo);
      const taken = Object.keys(config.shortcuts).some((key) =>
        key !== 'inlinePrompt' && key !== 'llmModal' && config.shortcuts[key] && normalizeComboForCompare(config.shortcuts[key]) === target);
      if (!taken) {
        config.shortcuts.inlinePrompt = newCombo;
        shortcutMigrationDirty = true;
        if (showToast && typeof showMessage === 'function') {
          showMessage(t('askShortcutMoved', { sc: formatShortcutForDisplay(newCombo) }), 8000);
        }
      }
    }
    if (predatesMerge) {
      delete config.shortcuts.llmModal;
      shortcutMigrationDirty = true;
    }
  }

  // F11 (Ctrl+Cmd+F on macOS) used to be the key for "maximize"; it is full screen now. A config that still holds that old
  // default for maximize hands the key to full screen and leaves maximize without one; a key the user chose is left alone.
  function migrateFullscreenShortcut() {
    if (!config.shortcuts) return;
    const cur = config.shortcuts.toggleMaximize;
    const oldDefault = isMac ? 'Ctrl+Cmd+F' : 'F11';
    if (!cur || normalizeComboForCompare(cur) !== normalizeComboForCompare(oldDefault)) return;
    config.shortcuts.toggleMaximize = '';
    if (!config.shortcuts.toggleFullscreen) config.shortcuts.toggleFullscreen = DEFAULT_SHORTCUTS.toggleFullscreen;
    shortcutMigrationDirty = true;
  }

  // v1.10.8 shipped the two Japanese-input helpers off and wrote that default into config.json whenever Settings was saved, so
  // v1.10.9's new default never reached those files. Once, put both on. imeHelpersMigrated is set only by the authoritative load,
  // so a later load of the file (which carries the person's own choice and the flag) is never overridden.
  function migrateImeHelpers(authoritative) {
    if (!config.general || config.general.imeHelpersMigrated === true) return;
    config.general.imeGuardianRetype = true;
    config.general.imeGuardianReverse = true;
    if (authoritative) config.general.imeHelpersMigrated = true;
  }

  function migrateMacShortcuts(showToast) {
    if (!isMac || !config.shortcuts) return;

    if (config.shortcuts.zenMode === 'Cmd+Shift+Z') {
      config.shortcuts.zenMode = DEFAULT_SHORTCUTS_MAC.zenMode;
    }

    let fellBack = false;
    getAllShortcutActionKeys().forEach((key) => {
      const combo = config.shortcuts[key];
      if (!combo) return;
      if (combo === DEFAULT_SHORTCUTS_MAC[key]) return;
      if (isReservedSystemShortcut(combo)) {
        config.shortcuts[key] = DEFAULT_SHORTCUTS_MAC[key] || '';
        fellBack = true;
      }
    });

    if (fellBack && showToast && typeof showMessage === 'function') {
      showMessage(t('macReservedShortcutFallback'), 4500);
    }
  }

  function getEffectiveShortcut(actionKey) {
    return (config.shortcuts && config.shortcuts[actionKey] !== undefined)
      ? config.shortcuts[actionKey]
      : (DEFAULT_SHORTCUTS[actionKey] || '');
  }

  // Returns the action key already bound to `comboStr` (other than
  // `excludeKey`), or null if the combo is free.
  function findShortcutConflict(comboStr, excludeKey) {
    if (!comboStr) return null;
    const norm = normalizeComboForCompare(comboStr);
    for (const key of getAllShortcutActionKeys()) {
      if (key === excludeKey) continue;
      const existing = getEffectiveShortcut(key);
      if (existing && normalizeComboForCompare(existing) === norm) return key;
    }
    return null;
  }

  function commitShortcutAssignment(actionKey, comboOrEmpty, conflictKeyToClear) {
    if (!config.shortcuts) config.shortcuts = {};
    if (conflictKeyToClear) {
      config.shortcuts[conflictKeyToClear] = '';
    }
    config.shortcuts[actionKey] = comboOrEmpty;
    clearShortcutParseCache();
    shortcutsTableDirty = true;
    renderShortcutsTable();
    updateShortcutLabels();
  }

  const SHORTCUT_GROUPS = [
    {
      titleKey: 'shortcutGroupFile',
      actions: [
        { key: 'newTab', labelKey: 'shortcutActionNewTab' },
        { key: 'openFile', labelKey: 'shortcutActionOpenFile' },
        { key: 'openFolder', labelKey: 'shortcutActionOpenFolder' },
        { key: 'saveFile', labelKey: 'shortcutActionSaveFile' },
        { key: 'saveFileAs', labelKey: 'shortcutActionSaveFileAs' },
        { key: 'closeTab', labelKey: 'shortcutActionCloseTab' },
        { key: 'exportPlainText', labelKey: 'shortcutActionExportPlainText' }
      ]
    },
    {
      titleKey: 'shortcutGroupEdit',
      actions: [
        { key: 'find', labelKey: 'shortcutActionFind' },
        { key: 'searchScraps', labelKey: 'searchScrapsTitle' },
        { key: 'replace', labelKey: 'shortcutActionReplace' },
        { key: 'gotoLine', labelKey: 'shortcutActionGotoLine' },
        { key: 'gotoHeading', labelKey: 'shortcutActionGotoHeading' },
        { key: 'quickPick', labelKey: 'shortcutActionQuickPick' },
        { key: 'insertDate', labelKey: 'shortcutActionInsertDate' }
      ]
    },
    {
      titleKey: 'shortcutGroupFormat',
      actions: [
        { key: 'formatBold', labelKey: 'shortcutActionFormatBold' },
        { key: 'formatItalic', labelKey: 'shortcutActionFormatItalic' },
        { key: 'formatStrikethrough', labelKey: 'shortcutActionFormatStrikethrough' },
        { key: 'formatInlineCode', labelKey: 'shortcutActionFormatInlineCode' },
        { key: 'formatLink', labelKey: 'shortcutActionFormatLink' },
        { key: 'formatHeading1', labelKey: 'shortcutActionFormatHeading1' },
        { key: 'formatHeading2', labelKey: 'shortcutActionFormatHeading2' },
        { key: 'formatHeading3', labelKey: 'shortcutActionFormatHeading3' },
        { key: 'formatHeading4', labelKey: 'shortcutActionFormatHeading4' },
        { key: 'formatHeading5', labelKey: 'shortcutActionFormatHeading5' },
        { key: 'formatHeading6', labelKey: 'shortcutActionFormatHeading6' },
        { key: 'formatBulletList', labelKey: 'shortcutActionFormatBulletList' },
        { key: 'formatOrderedList', labelKey: 'shortcutActionFormatOrderedList' },
        { key: 'formatTaskList', labelKey: 'shortcutActionFormatTaskList' }
      ]
    },
    {
      titleKey: 'shortcutGroupLine',
      actions: [
        { key: 'moveLineUp', labelKey: 'shortcutActionMoveLineUp' },
        { key: 'moveLineDown', labelKey: 'shortcutActionMoveLineDown' },
        { key: 'duplicateLineUp', labelKey: 'shortcutActionDuplicateLineUp' },
        { key: 'duplicateLineDown', labelKey: 'shortcutActionDuplicateLineDown' },
        { key: 'deleteLine', labelKey: 'shortcutActionDeleteLine' },
        { key: 'insertLineBelow', labelKey: 'shortcutActionInsertLineBelow' },
        { key: 'insertLineAbove', labelKey: 'shortcutActionInsertLineAbove' },
        { key: 'commentToggle', labelKey: 'shortcutActionCommentToggle' }
      ]
    },
    {
      titleKey: 'shortcutGroupResult',
      actions: [
        { key: 'resultNext', labelKey: 'shortcutActionResultNext' },
        { key: 'resultPrev', labelKey: 'shortcutActionResultPrev' },
        { key: 'resultCopy', labelKey: 'shortcutActionResultCopy' },
        { key: 'resultDelete', labelKey: 'shortcutActionResultDelete' },
        { key: 'resultConfirm', labelKey: 'shortcutActionResultConfirm' }
      ]
    },
    {
      titleKey: 'shortcutGroupCLI',
      actions: [
        { key: 'commandBar', labelKey: 'shortcutActionCommandBar' },
        { key: 'runCliFilter', labelKey: 'shortcutActionRunCliFilter' },
        { key: 'runAiCli', labelKey: 'shortcutActionRunAiCli' }
      ]
    },
    {
      titleKey: 'shortcutGroupView',
      actions: [
        { key: 'togglePreview', labelKey: 'shortcutActionTogglePreview' },
        { key: 'toggleOutline', labelKey: 'shortcutActionToggleOutline' },
        { key: 'previewToSide', labelKey: 'shortcutActionPreviewToSide' },
        { key: 'toggleSplit', labelKey: 'shortcutActionToggleSplit' },
        { key: 'zenMode', labelKey: 'shortcutActionZenMode' },
        { key: 'focusChrome', labelKey: 'shortcutActionFocusChrome' },
        { key: 'toggleFullscreen', labelKey: 'shortcutActionToggleFullscreen' },
        { key: 'toggleMaximize', labelKey: 'shortcutActionToggleMaximize' },
        { key: 'minimize', labelKey: 'shortcutActionMinimize' },
        { key: 'globalSummon', labelKey: 'shortcutActionGlobalSummon' },
        { key: 'quickCapture', labelKey: 'shortcutActionQuickCapture', needsBackend: 'openQuickCapture' }
      ]
    },
    {
      titleKey: 'shortcutGroupAI',
      actions: [
        { key: 'inlinePrompt', labelKey: 'shortcutActionInlinePrompt' },
        { key: 'rewriteSelection', labelKey: 'shortcutActionRewriteSelection' },
        { key: 'aiCorrection', labelKey: 'shortcutActionAICorrection' },
        { key: 'convertMermaid', labelKey: 'shortcutActionConvertMermaid' },
        { key: 'mermaidToImage', labelKey: 'shortcutActionMermaidToImage' },
        { key: 'voiceInput', labelKey: 'shortcutActionVoiceInput' },
        { key: 'voiceInputRaw', labelKey: 'shortcutActionVoiceInputRaw' },
        { key: 'voiceRefineToggle', labelKey: 'shortcutActionVoiceRefineToggle' }
      ]
    },
    {
      titleKey: 'shortcutGroupGeneral',
      actions: [
        { key: 'openSettings', labelKey: 'shortcutActionOpenSettings' }
      ]
    }
  ];

  function renderShortcutsTable(force) {
    const shortcutsListBody = getShortcutsListBody();
    if (!shortcutsListBody) return;
    if (!force && shortcutsTableRendered && !shortcutsTableDirty && !activeRecordingAction) {
      return;
    }
    const shortcutsHintEl = document.getElementById('shortcuts-hint');
    if (shortcutsHintEl) {
      shortcutsHintEl.textContent = activeRecordingAction ? t('shortcutRecordingHint') : t('shortcutsHint');
    }

    const filterInput = document.getElementById('cfg-shortcuts-filter');
    const filterQuery = (filterInput && filterInput.value ? filterInput.value.trim().toLowerCase() : '');

    const fragment = document.createDocumentFragment();
    let totalVisible = 0;

    SHORTCUT_GROUPS.forEach(group => {
      const groupTitle = t(group.titleKey);
      const groupMatches = filterQuery && groupTitle.toLowerCase().includes(filterQuery);

      const visibleActions = group.actions.filter(act => {
        if (act.needsBackend && !(window.backend && window.backend[act.needsBackend])) return false;
        if (!filterQuery || groupMatches) return true;
        const actLabel = t(act.labelKey).toLowerCase();
        const raw = ((config.shortcuts && config.shortcuts[act.key] !== undefined)
          ? config.shortcuts[act.key]
          : (DEFAULT_SHORTCUTS[act.key] || '')).toLowerCase();
        return actLabel.includes(filterQuery) || act.key.toLowerCase().includes(filterQuery) || raw.includes(filterQuery);
      });

      if (visibleActions.length === 0) return;

      // Category header row
      const headerTr = document.createElement('tr');
      headerTr.className = 'shortcut-category-row';
      const headerTh = document.createElement('th');
      headerTh.colSpan = 2;
      headerTh.textContent = groupTitle;
      headerTr.appendChild(headerTh);
      fragment.appendChild(headerTr);

      visibleActions.forEach(act => {
        totalVisible++;
        const tr = document.createElement('tr');

        const tdAction = document.createElement('td');
        tdAction.textContent = t(act.labelKey);

        const tdKey = document.createElement('td');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'shortcut-key-btn';
        if (activeRecordingAction === act.key) {
          btn.classList.add('recording');
          btn.textContent = t('shortcutPressKey');
        } else {
          const raw = (config.shortcuts && config.shortcuts[act.key] !== undefined)
            ? config.shortcuts[act.key]
            : (DEFAULT_SHORTCUTS[act.key] || '');
          if (raw) {
            btn.textContent = formatShortcutForDisplay(raw);
          } else {
            btn.classList.add('empty');
            btn.textContent = t('shortcutUnassigned');
            btn.title = t('shortcutClickToAssign');
          }
        }

        btn.onclick = (e) => {
          e.stopPropagation();
          if (activeRecordingAction === act.key) {
            activeRecordingAction = null;
          } else {
            activeRecordingAction = act.key;
          }
          renderShortcutsTable(true);
        };

        tdKey.appendChild(btn);
        tr.appendChild(tdAction);
        tr.appendChild(tdKey);
        fragment.appendChild(tr);
      });
    });

    if (totalVisible === 0 && filterQuery) {
      const emptyTr = document.createElement('tr');
      const emptyTd = document.createElement('td');
      emptyTd.colSpan = 2;
      emptyTd.style.textAlign = 'center';
      emptyTd.style.padding = '16px';
      emptyTd.style.color = 'var(--text-muted)';
      emptyTd.textContent = t('quickPickNoMatch') || 'No matching shortcuts';
      emptyTr.appendChild(emptyTd);
      fragment.appendChild(emptyTr);
    }

    shortcutsListBody.innerHTML = '';
    shortcutsListBody.appendChild(fragment);
    shortcutsTableRendered = true;
    shortcutsTableDirty = false;
  }

  // Maps a KeyboardEvent.code to the physical, un-shifted character it
  // produces, independent of any Option/Alt-composed character in `.key`.
  // Used by the shortcut recorder below (see the Option-composition problem
  // documented on matchShortcut's own digit/punctuation fallback): without
  // this, recording "Option+T" on macOS would store the mojibake
  // "Option+†" instead of the intended "Option+T".
  function physicalCharFromCode(code) {
    if (typeof code !== 'string') return '';
    if (code.slice(0, 3) === 'Key' && code.length === 4) return code.slice(3);
    if (code.slice(0, 5) === 'Digit' && code.length === 6) return code.slice(5);
    const PUNCT = {
      Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
      Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/'
    };
    return PUNCT[code] || '';
  }

  // Turns a keydown event into the "Ctrl+Shift+X" style combo string the shortcut
  // recorder stores/matches. Pure (no preventDefault, no access to
  // activeRecordingAction or the DOM) so it can be unit tested directly; the
  // recorder below is just "compute the combo, then decide what to do with it".
  function comboFromKeyEvent(e) {
    const parts = [];
    if (isMac) {
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.metaKey) parts.push('Cmd');
      if (e.altKey) parts.push('Option');
      if (e.shiftKey) parts.push('Shift');
    } else {
      if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
      if (e.shiftKey) parts.push('Shift');
      if (e.altKey) parts.push('Alt');
    }

    let k = e.key;
    // When Alt/Option is held, prefer the PHYSICAL character from e.code over
    // the (possibly composed) e.key: on macOS, Option+T reports key '†', code
    // 'KeyT' — without this, the recorder would store the mojibake "Option+†"
    // instead of "Option+T". On Windows/Linux this is a no-op (Alt+letter
    // already reports the plain letter in e.key), so behavior there is unchanged.
    if (e.altKey) {
      const physical = physicalCharFromCode(e.code);
      if (physical) k = physical;
    }
    if (k === ' ') k = 'Space';
    else if (k.length === 1) k = k.toUpperCase();
    parts.push(k);
    return parts.join('+');
  }

  window.addEventListener('keydown', (e) => {
    if (activeRecordingAction) {
      const _sm = getSettingsModal();
      if (!_sm || _sm.classList.contains('hidden')) {
        activeRecordingAction = null;
        return;
      }
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;

      e.preventDefault();
      e.stopPropagation();

      const recordingKey = activeRecordingAction;

      if (e.key === 'Escape') {
        activeRecordingAction = null;
        renderShortcutsTable();
        return;
      }

      // The registry already supports empty strings (several defaults are
      // unassigned), so Backspace/Delete simply clears this action's binding.
      if (e.key === 'Backspace' || e.key === 'Delete') {
        activeRecordingAction = null;
        commitShortcutAssignment(recordingKey, '', null);
        return;
      }

      const newCombo = comboFromKeyEvent(e);

      activeRecordingAction = null;

      if (isReservedSystemShortcut(newCombo)) {
        renderShortcutsTable();
        showMessage(t('shortcutReservedByApp', { combo: formatShortcutForDisplay(newCombo) }), 4000);
        return;
      }

      const conflictKey = findShortcutConflict(newCombo, recordingKey);
      if (conflictKey) {
        renderShortcutsTable();
        const conflictLabel = t(getActionLabelKey(conflictKey));
        customConfirm(t('shortcutOverwriteConfirm', { action: conflictLabel })).then((confirmed) => {
          if (confirmed) {
            commitShortcutAssignment(recordingKey, newCombo, conflictKey);
          }
        });
        return;
      }

      commitShortcutAssignment(recordingKey, newCombo, null);
    }
  }, true);

  // Send To (Explorer right-click OCR): the section only exists where the native binding does
  // (Windows). On any other platform/preview, hide it instead of wiring buttons that would fail.
  const hasSendToBackend = !!(window.backend && window.backend.isSendToShortcutInstalled);

  async function refreshSendToStatus() {
    if (!hasSendToBackend) return;
    const badge = document.getElementById('sendto-status-badge');
    const btnInstall = document.getElementById('btn-install-sendto');
    const btnUninstall = document.getElementById('btn-uninstall-sendto');
    try {
      const installed = await window.backend.isSendToShortcutInstalled();
      if (badge) {
        badge.textContent = installed ? t('sendToStatusInstalled') : t('sendToStatusNotInstalled');
      }
      if (btnInstall) btnInstall.classList.toggle('hidden', !!installed);
      if (btnUninstall) btnUninstall.classList.toggle('hidden', !installed);
    } catch (e) {
      if (badge) badge.textContent = t('sendToStatusNotInstalled');
    }
  }

  // Text file types (Windows): syki in "Open with" and in Default apps (filetypes_windows.go). Only where the binding exists.
  const hasFileTypesBackend = !!(window.backend && window.backend.fileTypesStatus);

  async function refreshFileTypesStatus() {
    if (!hasFileTypesBackend) return;
    const badge = document.getElementById('filetypes-status-badge');
    const btnRegister = document.getElementById('btn-register-filetypes');
    const btnUnregister = document.getElementById('btn-unregister-filetypes');
    let state = 'no';
    try { state = await window.backend.fileTypesStatus(); } catch (e) { state = 'no'; }
    if (badge) badge.textContent = t(state === 'yes' ? 'fileTypesStatusYes' : (state === 'moved' ? 'fileTypesStatusMoved' : 'fileTypesStatusNo'));
    if (btnRegister) btnRegister.classList.toggle('hidden', state === 'yes');
    if (btnUnregister) btnUnregister.classList.toggle('hidden', state === 'no');
  }

  async function runFileTypesAction(action, doneKey) {
    const hint = document.getElementById('filetypes-result-hint');
    if (!window.backend || !window.backend[action]) return;
    try {
      await window.backend[action]();
      if (hint) hint.textContent = doneKey ? t(doneKey) : '';
    } catch (e) {
      if (hint) hint.textContent = t('fileTypesFailed', { err: goErr((e && e.message) || e) });
    }
    refreshFileTypesStatus();
  }

  // Settings Dialog
  let openedConfigSnapshot = null;

  // Set by the import, which changes the config under the open dialog and wants every field redrawn (see openSettings).
  let settingsRefreshRequested = false;


  function updateApiKeyPlaceholders() {
    const mainKeyEl = document.getElementById('cfg-api-key');
    const mainKey = mainKeyEl ? mainKeyEl.value.trim() : '';
    const mainBaseUrlEl = document.getElementById('cfg-base-url');
    const mainBaseUrl = mainBaseUrlEl ? mainBaseUrlEl.value.trim() : '';
    const isLocal = !mainKey && (!mainBaseUrl || mainBaseUrl.includes('11434') || mainBaseUrl.includes('1234'));

    const fields = [
      'cfg-vision-api-key',
      'cfg-image-api-key',
      'cfg-auto-api-key',
      'cfg-action-api-key',
      'cfg-semantic-api-key'
    ];

    fields.forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      if (mainKey) {
        el.placeholder = t('apiKeyInheritedPlaceholder') || '(Inherited from Text / Common API Key)';
      } else if (isLocal) {
        el.placeholder = t('apiKeyLocalPlaceholder') || '(Leave empty for local models)';
      }
    });
  }

  let ghostInstallReqId = '';
  let ghostDownloading = false;

  function formatGhostBytes(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function applySykiGhostPreset(persistNow) {
    const enEl = document.getElementById('cfg-auto-enabled');
    const urlEl = document.getElementById('cfg-auto-base-url');
    const modEl = document.getElementById('cfg-auto-model');
    const keyEl = document.getElementById('cfg-auto-api-key');
    if (enEl) enEl.checked = true;
    if (urlEl) urlEl.value = 'syki-ghost://local';
    if (modEl) modEl.value = 'syki-ghost';
    if (keyEl) keyEl.value = '';
    if (!config.autocomplete) config.autocomplete = {};
    config.autocomplete.enabled = true;
    config.autocomplete.baseUrl = 'syki-ghost://local';
    config.autocomplete.model = 'syki-ghost';
    config.autocomplete.apiKey = '';
    config.autocomplete.delayMs = 350;
    config.autocomplete.maxTokens = 24;
    if (persistNow) {
      saveConfig();
      if (typeof refreshStatusAi === 'function') refreshStatusAi();
    }
  }

  async function refreshGhostLocalUi() {
    const statusEl = document.getElementById('ghost-local-status');
    const installBtn = document.getElementById('btn-ghost-install');
    const useBtn = document.getElementById('btn-ghost-use');
    const cancelBtn = document.getElementById('btn-ghost-cancel');
    const removeBtn = document.getElementById('btn-ghost-remove');
    const progEl = document.getElementById('ghost-local-progress');
    if (!statusEl || !window.backend || !window.backend.getGhostStatus) return;
    try {
      const st = await window.backend.getGhostStatus();
      const installed = !!(st && st.installed);
      const installing = ghostDownloading || !!(st && st.installing);
      const isActivePreset = !!(config.autocomplete && config.autocomplete.enabled &&
        String(config.autocomplete.baseUrl || '').toLowerCase().startsWith('syki-ghost://'));
      if (installBtn) installBtn.hidden = installed || installing;
      if (useBtn) useBtn.hidden = !installed || installing || isActivePreset;
      if (cancelBtn) cancelBtn.hidden = !installing;
      if (removeBtn) removeBtn.hidden = !installed || installing;
      if (progEl) progEl.hidden = !installing;
      if (!installing) {
        if (installed) {
          const runText = st.running ? t('localRunningPort', { port: st.port }) : t('ghostStandby');
          statusEl.textContent = isActivePreset
            ? t('localInstalledActive', { state: runText })
            : t('localInstalledInactive', { state: runText });
        } else {
          statusEl.textContent = t('localNotInstalled', { size: formatGhostBytes(st.totalSize || 212239997) });
        }
      }
    } catch (e) {
      statusEl.textContent = t('localStatusError', { err: e && e.message ? e.message : e });
    }
  }

  window.__onGhostInstall = function (reqId, stage, state, done, total, message) {
    if (ghostInstallReqId && reqId && reqId !== ghostInstallReqId) return;
    const statusEl = document.getElementById('ghost-local-status');
    const progEl = document.getElementById('ghost-local-progress');
    if (state === 'progress') {
      ghostDownloading = true;
      const pct = total > 0 ? Math.min(100, Math.round((done * 100) / total)) : 0;
      if (progEl) { progEl.hidden = false; progEl.value = pct; }
      if (statusEl) {
        const label = stage === 'runtime' ? t('localStageRuntime') : t('localStageModel');
        statusEl.textContent = `${label} (${pct}% — ${formatGhostBytes(done)} / ${formatGhostBytes(total)})`;
      }
      return;
    }
    ghostDownloading = false;
    ghostInstallReqId = '';
    if (progEl) progEl.hidden = true;
    if (state === 'done') {
      applySykiGhostPreset(true);
      showMessage(t('ghostInstallDone'), 3500);
      refreshGhostLocalUi();
    } else if (state === 'canceled') {
      if (statusEl) statusEl.textContent = t('localDownloadCanceled');
      refreshGhostLocalUi();
    } else {
      if (statusEl) statusEl.textContent = t('localInstallFailed', { err: message || 'unknown error' });
      refreshGhostLocalUi();
    }
  };

  function bindGhostLocalButtons() {
    const installBtn = document.getElementById('btn-ghost-install');
    const useBtn = document.getElementById('btn-ghost-use');
    const cancelBtn = document.getElementById('btn-ghost-cancel');
    const removeBtn = document.getElementById('btn-ghost-remove');
    if (installBtn) {
      installBtn.onclick = async () => {
        if (!window.backend || !window.backend.installGhostAsync) return;
        ghostInstallReqId = 'ghost_' + Date.now();
        ghostDownloading = true;
        refreshGhostLocalUi();
        const statusEl = document.getElementById('ghost-local-status');
        if (statusEl) statusEl.textContent = t('localDownloadPreparing');
        await window.backend.installGhostAsync(ghostInstallReqId);
      };
    }
    if (useBtn) {
      useBtn.onclick = () => {
        applySykiGhostPreset(true);
        showMessage(t('ghostSwitched'), 2500);
        refreshGhostLocalUi();
      };
    }
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        if (window.backend && window.backend.cancelGhostInstall) {
          await window.backend.cancelGhostInstall();
        }
      };
    }
    if (removeBtn) {
      removeBtn.onclick = async () => {
        if (!window.backend || !window.backend.removeGhost) return;
        await window.backend.removeGhost();
        showMessage(t('ghostRemoved'), 2500);
        refreshGhostLocalUi();
      };
    }
  }

  let decisionInstallReqId = '';
  let decisionDownloading = false;

  function applySykiDecisionPreset(persistNow) {
    const routerEl = document.getElementById('cfg-action-intent-router');
    const urlEl = document.getElementById('cfg-action-base-url');
    const modEl = document.getElementById('cfg-action-model');
    const keyEl = document.getElementById('cfg-action-api-key');
    if (routerEl) routerEl.checked = true;
    if (urlEl) urlEl.value = 'syki-decision://local';
    if (modEl) modEl.value = 'syki-decision-v2';
    if (keyEl) keyEl.value = '';
    if (!config.action) config.action = {};
    config.action.intentRouter = true;
    config.action.baseUrl = 'syki-decision://local';
    config.action.model = 'syki-decision-v2';
    config.action.apiKey = '';
    if (persistNow) {
      saveConfig();
      if (typeof refreshStatusAi === 'function') refreshStatusAi();
    }
  }

  async function refreshDecisionLocalUi() {
    const statusEl = document.getElementById('decision-local-status');
    const installBtn = document.getElementById('btn-decision-install');
    const useBtn = document.getElementById('btn-decision-use');
    const cancelBtn = document.getElementById('btn-decision-cancel');
    const removeBtn = document.getElementById('btn-decision-remove');
    const progEl = document.getElementById('decision-local-progress');
    if (!statusEl || !window.backend || !window.backend.getDecisionStatus) return;
    try {
      const st = await window.backend.getDecisionStatus();
      const installed = !!(st && st.installed);
      const installing = decisionDownloading || !!(st && st.installing);
      const isActivePreset = !!(config.action &&
        (String(config.action.baseUrl || '').toLowerCase().startsWith('syki-decision://') ||
          String(config.action.model || '').toLowerCase().startsWith('syki-decision')));
      if (installBtn) installBtn.hidden = installed || installing;
      if (useBtn) useBtn.hidden = !installed || installing || isActivePreset;
      if (cancelBtn) cancelBtn.hidden = !installing;
      if (removeBtn) removeBtn.hidden = !installed || installing;
      if (progEl) progEl.hidden = !installing;
      if (!installing) {
        if (installed) {
          const runText = st.running ? t('localRunningPort', { port: st.port }) : t('decisionStandby');
          statusEl.textContent = isActivePreset
            ? t('localInstalledActive', { state: runText })
            : t('localInstalledInactive', { state: runText });
        } else {
          statusEl.textContent = t('localNotInstalled', { size: formatGhostBytes(st.totalSize || 62070592) });
        }
      }
    } catch (e) {
      statusEl.textContent = t('localStatusError', { err: e && e.message ? e.message : e });
    }
  }

  window.__onDecisionInstall = function (reqId, stage, state, done, total, message) {
    if (decisionInstallReqId && reqId && reqId !== decisionInstallReqId) return;
    const statusEl = document.getElementById('decision-local-status');
    const progEl = document.getElementById('decision-local-progress');
    if (state === 'progress') {
      decisionDownloading = true;
      const pct = total > 0 ? Math.min(100, Math.round((done * 100) / total)) : 0;
      if (progEl) { progEl.hidden = false; progEl.value = pct; }
      if (statusEl) {
        const label = stage === 'runtime' ? t('localStageRuntime') : t('localStageModel');
        statusEl.textContent = `${label} (${pct}% — ${formatGhostBytes(done)} / ${formatGhostBytes(total)})`;
      }
      return;
    }
    decisionDownloading = false;
    decisionInstallReqId = '';
    if (progEl) progEl.hidden = true;
    if (state === 'done') {
      applySykiDecisionPreset(true);
      showMessage(t('decisionInstallDone'), 3500);
      refreshDecisionLocalUi();
    } else if (state === 'canceled') {
      if (statusEl) statusEl.textContent = t('localDownloadCanceled');
      refreshDecisionLocalUi();
    } else {
      if (statusEl) statusEl.textContent = t('localInstallFailed', { err: message || 'unknown error' });
      refreshDecisionLocalUi();
    }
  };

  function bindDecisionLocalButtons() {
    const installBtn = document.getElementById('btn-decision-install');
    const useBtn = document.getElementById('btn-decision-use');
    const cancelBtn = document.getElementById('btn-decision-cancel');
    const removeBtn = document.getElementById('btn-decision-remove');
    if (installBtn) {
      installBtn.onclick = async () => {
        if (!window.backend || !window.backend.installDecisionAsync) return;
        decisionInstallReqId = 'decision_' + Date.now();
        decisionDownloading = true;
        refreshDecisionLocalUi();
        const statusEl = document.getElementById('decision-local-status');
        if (statusEl) statusEl.textContent = t('localDownloadPreparing');
        await window.backend.installDecisionAsync(decisionInstallReqId);
      };
    }
    if (useBtn) {
      useBtn.onclick = () => {
        applySykiDecisionPreset(true);
        showMessage(t('decisionSwitched'), 2500);
        refreshDecisionLocalUi();
      };
    }
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        if (window.backend && window.backend.cancelDecisionInstall) {
          await window.backend.cancelDecisionInstall();
        }
      };
    }
    if (removeBtn) {
      removeBtn.onclick = async () => {
        if (!window.backend || !window.backend.removeDecision) return;
        await window.backend.removeDecision(); invalidateLocalAiCapabilitiesCache();
        showMessage(t('decisionRemoved'), 2500);
        refreshDecisionLocalUi();
      };
    }
  }

  let liteDownloading = false;
  let liteInstallReqId = '';
  let liteInstallFromAskBar = false;

  async function refreshLiteLocalUi() {
    const box = document.getElementById('syki-lite-local-box');
    const urlEl = document.getElementById('cfg-base-url');
    const selEl = document.getElementById('cfg-text-provider');
    const statusEl = document.getElementById('lite-local-status');
    const installBtn = document.getElementById('btn-lite-install');
    const cancelBtn = document.getElementById('btn-lite-cancel');
    if (!box) return;
    const isLite = (selEl && selEl.value === 'syki-lite') || (urlEl && urlEl.value.trim().toLowerCase().startsWith('syki-lite://'));
    box.classList.toggle('hidden', !isLite);
    if (!isLite) return;
    if (installBtn) installBtn.disabled = liteDownloading;
    if (cancelBtn) cancelBtn.classList.toggle('hidden', !liteDownloading);
    if (!window.backend || !window.backend.getLiteStatus) return;
    try {
      const st = await window.backend.getLiteStatus();
      if (!liteDownloading && statusEl && st) {
        const rt = st.runtimeInstalled ? t('liteRuntimeInstalled') : t('liteRuntimeMissing');
        const v3 = t(st.v3Installed ? 'liteVersionInstalled' : 'liteVersionMissing', { ver: 'v3' });
        const v4 = t(st.v4Installed ? 'liteVersionInstalled' : 'liteVersionMissing', { ver: 'v4' });
        const v5 = t(st.v5Installed ? 'liteVersionInstalled' : 'liteVersionMissing', { ver: 'v5' });
        statusEl.textContent = `${rt} / ${v5} / ${v4} / ${v3}`;
      }
    } catch (_) {}
  }

  window.__onLiteInstall = function (reqId, stage, state, done, total, message) {
    if (liteInstallReqId && reqId && reqId !== liteInstallReqId) return;
    const statusEl = document.getElementById('lite-local-status');
    const updateInline = liteInstallFromAskBar || isAskBarOpen();
    if (state === 'progress') {
      const pct = total > 0 ? Math.min(99, Math.floor((done / total) * 100)) : 0;
      const mb = Math.round((done || 0) / (1024 * 1024));
      if (statusEl) statusEl.textContent = t('liteDownloadProgress', { stage: message || stage || '', pct, mb });
      if (updateInline) {
        setInlinePromptChoiceState(true);
        setInlineLiteInstallUi({ active: true, pct, statusText: t('aiChoiceLiteProgress', { stage: message || stage || 'model', pct, mb }) });
      }
      return;
    }
    liteDownloading = false;
    const fromAskBar = liteInstallFromAskBar;
    liteInstallFromAskBar = false;
    if (state === 'completed') {
      if (statusEl) statusEl.textContent = t('liteDownloadCompleted', { name: message || 'syki-lite' });
      invalidateLocalAiCapabilitiesCache();
      refreshStatusAI();
      updateAskDestination(true);
      setInlineLiteInstallUi({ active: false, statusText: '' });
      setInlinePromptChoiceState(false);
      setInlinePromptSetupState(!isLlmConfigured(false));
      if (btnInlinePromptSend) btnInlinePromptSend.disabled = !isLlmConfigured(false);
      showMessage(t('aiChoiceLiteDone'), 3000);
      if (fromAskBar && isAskBarOpen() && inlinePromptInput) inlinePromptInput.focus();
    } else if (state === 'canceled') {
      if (statusEl) statusEl.textContent = t('liteDownloadCanceled');
      if (updateInline) {
        setInlineLiteInstallUi({ active: false, statusText: t('aiChoiceLiteCanceled') });
      }
    } else {
      if (statusEl) statusEl.textContent = t('liteDownloadFailed', { err: message || 'unknown error' });
      if (updateInline) {
        setInlineLiteInstallUi({ active: false, statusText: t('aiChoiceLiteFailed', { err: message || 'unknown error' }) });
      }
    }
    refreshLiteLocalUi();
  };

  function bindLiteLocalButtons() {
    const installBtn = document.getElementById('btn-lite-install');
    const cancelBtn = document.getElementById('btn-lite-cancel');
    const provSel = document.getElementById('cfg-text-provider');
    if (provSel) provSel.addEventListener('change', () => refreshLiteLocalUi());
    if (installBtn) {
      installBtn.onclick = async () => {
        if (!window.backend || !window.backend.installLiteAsync) return;
        const modelEl = document.getElementById('cfg-model');
        const keyEl = document.getElementById('cfg-api-key');
        const model = (modelEl && modelEl.value.trim()) || 'syki-lite-v5';
        const hfToken = (keyEl && keyEl.value.trim()) || '';
        liteInstallReqId = 'lite_' + Date.now();
        liteDownloading = true;
        refreshLiteLocalUi();
        const statusEl = document.getElementById('lite-local-status');
        if (statusEl) statusEl.textContent = t('liteDownloadPreparing', { model });
        await window.backend.installLiteAsync(liteInstallReqId, model, hfToken);
      };
    }
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        if (window.backend && window.backend.cancelLiteInstall) {
          await window.backend.cancelLiteInstall();
        }
      };
    }
  }

  async function openSettings(initialTab) {
    await Promise.all([
      ensureModalHydrated('settings-modal', 'partials/settings-modal.html', bindSettingsModalControlsOnce),
      ensureFeature('settings')
    ]);
    bindSettingsModalControlsOnce();
    const ctrl = ensureSettingsModal();
    const scrapDirEl = document.getElementById('cfg-scrap-dir');
    if (scrapDirEl) {
      scrapDirEl.value = (config.scraps && config.scraps.scrapDir) || config.scrap_dir || '~/Documents/syki-sok/scraps';
    }
    if (ctrl) ctrl.open();
    if (initialTab) switchSettingsTab(initialTab);
    refreshGhostLocalUi();
    refreshDecisionLocalUi();
    if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
    syncPiiMaskSettingsUi();
    if (window.SettingsCompact && window.SettingsCompact.refreshBadges) {
      window.SettingsCompact.refreshBadges(document);
    }
  }

  let piiMaskUiBound = false;
  function applyPiiMaskDetailsState(enabled) {
    const detailsEl = document.getElementById('cfg-pii-details');
    const presetEl = document.getElementById('cfg-pii-preset');
    const confirmModeEl = document.getElementById('cfg-pii-confirm-mode');
    if (detailsEl) {
      detailsEl.style.opacity = enabled ? '1' : '0.45';
      detailsEl.style.pointerEvents = enabled ? '' : 'none';
    }
    if (presetEl) presetEl.disabled = !enabled;
    if (confirmModeEl) confirmModeEl.disabled = !enabled;
  }

  function syncPiiMaskSettingsUi() {
    if (!window.PiiMasker) return;
    const enabledEl = document.getElementById('cfg-pii-enabled');
    const presetEl = document.getElementById('cfg-pii-preset');
    const confirmModeEl = document.getElementById('cfg-pii-confirm-mode');
    const keyEl = document.getElementById('cfg-pii-key');
    const entitiesEl = document.getElementById('cfg-pii-entities');
    const contactEl = document.getElementById('cfg-pii-contact');
    const idEl = document.getElementById('cfg-pii-id');
    const finEl = document.getElementById('cfg-pii-fin');
    const techEl = document.getElementById('cfg-pii-tech');
    if (!presetEl || !keyEl || !entitiesEl || !contactEl || !idEl || !finEl || !techEl) return;

    const loaded = window.PiiMasker.loadMaskSettings(typeof window.localStorage !== 'undefined' ? window.localStorage : null);
    const isEnabled = loaded.enabled !== false;
    if (enabledEl) enabledEl.checked = isEnabled;
    presetEl.value = loaded.preset;
    if (confirmModeEl) confirmModeEl.value = loaded.confirmMode || 'ask';
    keyEl.checked = loaded.groups.key;
    entitiesEl.checked = loaded.groups.entities;
    contactEl.checked = loaded.groups.contact;
    idEl.checked = loaded.groups.id;
    finEl.checked = loaded.groups.fin;
    techEl.checked = loaded.groups.tech;
    applyPiiMaskDetailsState(isEnabled);

    if (!piiMaskUiBound) {
      piiMaskUiBound = true;
      if (enabledEl) {
        enabledEl.addEventListener('change', () => {
          applyPiiMaskDetailsState(enabledEl.checked);
        });
      }
      presetEl.addEventListener('change', () => {
        const p = window.PiiMasker.MASK_PRESETS[presetEl.value];
        if (!p) return;
        keyEl.checked = p.key;
        entitiesEl.checked = p.entities;
        contactEl.checked = p.contact;
        idEl.checked = p.id;
        finEl.checked = p.fin;
        techEl.checked = p.tech;
      });
      [keyEl, entitiesEl, contactEl, idEl, finEl, techEl].forEach((el) => {
        el.addEventListener('change', () => {
          const norm = window.PiiMasker.normalizeMaskSettings({
            groups: {
              key: keyEl.checked,
              entities: entitiesEl.checked,
              contact: contactEl.checked,
              id: idEl.checked,
              fin: finEl.checked,
              tech: techEl.checked
            }
          });
          presetEl.value = norm.preset;
        });
      });
    }
  }

  let piiFilterDownloading = false;
  let piiFilterUiBound = false;
  async function refreshPiiFilterLocalUi() {
    const statusEl = document.getElementById('pii-filter-status');
    const installBtn = document.getElementById('btn-pii-filter-install');
    const cancelBtn = document.getElementById('btn-pii-filter-cancel');
    const removeBtn = document.getElementById('btn-pii-filter-remove');
    if (!statusEl || !installBtn) return;

    if (!piiFilterUiBound) {
      piiFilterUiBound = true;
      installBtn.addEventListener('click', async () => {
        if (!window.backend || !window.backend.installPiiFilterAsync) return;
        piiFilterDownloading = true;
        statusEl.textContent = t('piiFilterStatusDownloading');
        installBtn.classList.add('hidden');
        if (cancelBtn) cancelBtn.classList.remove('hidden');
        if (removeBtn) removeBtn.classList.add('hidden');
        await window.backend.installPiiFilterAsync('pii_' + Date.now());
      });
      if (cancelBtn) {
        cancelBtn.addEventListener('click', async () => {
          if (window.backend && window.backend.cancelPiiFilterInstall) {
            await window.backend.cancelPiiFilterInstall();
          }
        });
      }
      if (removeBtn) {
        removeBtn.addEventListener('click', async () => {
          if (window.backend && window.backend.removePiiFilter) {
            await window.backend.removePiiFilter(); invalidateLocalAiCapabilitiesCache();
            refreshPiiFilterLocalUi();
          }
        });
      }
      window.__onPiiInstall = (_reqId, stage, state, done, total, message) => {
        if (state === 'progress') {
          piiFilterDownloading = true;
          const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
          statusEl.textContent = `${t('piiFilterStatusDownloading')} (${stage}: ${pct}%)`;
        } else if (state === 'done') {
          piiFilterDownloading = false;
          invalidateLocalAiCapabilitiesCache();
          refreshPiiFilterLocalUi();
        } else if (state === 'canceled') {
          piiFilterDownloading = false;
          statusEl.textContent = t('piiFilterStatusCanceled');
          installBtn.classList.remove('hidden');
          if (cancelBtn) cancelBtn.classList.add('hidden');
          if (removeBtn) removeBtn.classList.add('hidden');
        } else if (state === 'error') {
          piiFilterDownloading = false;
          statusEl.textContent = `${t('piiFilterStatusError')} (${message || 'failed'})`;
          installBtn.classList.remove('hidden');
          if (cancelBtn) cancelBtn.classList.add('hidden');
          if (removeBtn) removeBtn.classList.add('hidden');
        }
      };
    }

    if (!window.backend || !window.backend.getPiiModelStatus) {
      statusEl.textContent = t('piiFilterStatusNoBackend');
      return;
    }
    try {
      const st = await window.backend.getPiiModelStatus();
      piiFilterDownloading = Boolean(st && st.downloading);
      if (piiFilterDownloading) {
        installBtn.classList.add('hidden');
        if (cancelBtn) cancelBtn.classList.remove('hidden');
        if (removeBtn) removeBtn.classList.add('hidden');
        return;
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
      if (st && st.available) {
        const mb = st.size_bytes ? (st.size_bytes / (1024 * 1024)).toFixed(1) : '127.4';
        statusEl.textContent = `${t('piiFilterStatusInstalled')} (${mb} MiB${st.installed ? '' : ' / Dev'})`;
        installBtn.classList.add('hidden');
        if (removeBtn) removeBtn.classList.toggle('hidden', !st.installed);
      } else {
        statusEl.textContent = t('piiFilterStatusNotInstalled');
        installBtn.classList.remove('hidden');
        if (removeBtn) removeBtn.classList.add('hidden');
      }
    } catch (e) {
      statusEl.textContent = t('piiFilterStatusError');
    }
  }

  function closeSettings() {
    const ctrl = ensureSettingsModal();
    if (ctrl) ctrl.close();
  }

  function restoreLiveConfigFromSnapshot() {
    const ctrl = ensureSettingsModal();
    if (ctrl) ctrl.restoreLiveConfigFromSnapshot();
  }

  // Cancel / × / Esc path: undo anything applied live, then hide the dialog.
  // Never persists to disk (agents.yaml, config.json) — only Save does that.
  function cancelSettings() {
    restoreLiveConfigFromSnapshot();
    closeSettings();
  }

  // Wire protocol detection for the Text model's Base URL: the app used to
  // silently guess Ollama/Gemini/OpenAI from the URL shape with no feedback.
  // This surfaces what was actually detected, using the backend's own
  // heuristic (never re-implemented here).
  // The provider the last detection found ('' = none we know), null = no line is showing. A var, not a let: applyLanguage()
  // reads it through renderProviderDetectLine(), and it may run before this line has.
  var lastDetectedProvider = null;
  function updateLLMProviderDetection() {
    const ctrl = ensureSettingsModal();
    if (ctrl) return ctrl.updateProviderDetection();
  }

  // Writes the protocol line from the provider that was detected last, so that a change of the UI language can write it
  // again without asking the backend. Does nothing while no protocol has been detected.
  function renderProviderDetectLine() {
    const lineEl = lastDetectedProvider == null ? null : document.getElementById('text-provider-detect-line');
    if (!lineEl) return;
    const providerLabelKeys = {
      ollama: 'providerOllama',
      gemini: 'providerGemini',
      'openai-compatible': 'providerOpenAICompatible'
    };
    const key = providerLabelKeys[lastDetectedProvider];
    lineEl.textContent = key ? t('llmProtocolDetected', { protocol: t(key) }) : t('llmProtocolUnknown');
  }

  const TEXT_PROVIDER_PRESETS = {
    gemini: {
      baseUrl: 'https://generativelanguage.googleapis.com',
      defaultModel: 'gemini-3.8-flash',
      fastModel: 'gemini-3.5-flash-lite',
      thinkingModel: 'gemini-4-argon',
      models: [
        { id: 'gemini-4-argon', label: 'Gemini 4 Argon (Google Cloud / Coding & Reasoning)' },
        { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Google Cloud / Fast Daily & Agentic)' },
        { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Google Cloud / Fast & High Quality)' },
        { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (Google Cloud / Free Tier & Light)' },
        { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview (Google Cloud / Deep Reasoning)' }
      ]
    },
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-6.1-sol',
      fastModel: 'gpt-6-luna',
      thinkingModel: 'gpt-6-astra',
      models: [
        { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol (OpenAI / Balanced Flagship)' },
        { id: 'gpt-6-astra', label: 'GPT-6 Astra (OpenAI / Complex Reasoning & Agents)' },
        { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra (OpenAI / Visual & Writing)' },
        { id: 'gpt-6-luna', label: 'GPT-6 Luna (OpenAI / Fast & Cost Effective)' }
      ]
    },
    claude: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'anthropic/claude-sonnet-5-5',
      fastModel: 'anthropic/claude-haiku-5-5',
      thinkingModel: 'anthropic/claude-opus-5-5',
      models: [
        { id: 'anthropic/claude-sonnet-5-5', label: 'Claude 5.5 Sonnet (Anthropic / Coding & Writing)' },
        { id: 'anthropic/claude-haiku-5-5', label: 'Claude 5.5 Haiku (Anthropic / Ultra Fast)' },
        { id: 'anthropic/claude-opus-5-5', label: 'Claude 5.5 Opus (Anthropic / Heavy Knowledge Work)' },
        { id: 'anthropic/claude-fable-5-2', label: 'Claude 5.2 Fable (Anthropic / Top-Tier Reasoning)' }
      ]
    },
    sakana: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'sakana/evollm-jp-v1-7b',
      models: [
        { id: 'sakana/evollm-jp-v1-7b', label: 'EvoLLM-JP (Sakana AI / Japanese Evolutionary Model)' }
      ]
    },
    deepseek: {
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModel: 'deepseek-chat',
      fastModel: 'deepseek-chat',
      thinkingModel: 'deepseek-reasoner',
      models: [
        { id: 'deepseek-chat', label: 'DeepSeek-V4 (DeepSeek / High Performance & Low Cost)' },
        { id: 'deepseek-reasoner', label: 'DeepSeek-R1 (DeepSeek / Deep Reasoning)' }
      ]
    },
    qwen: {
      baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      defaultModel: 'qwen-plus',
      fastModel: 'qwen-turbo',
      thinkingModel: 'qwen-max',
      models: [
        { id: 'qwen-plus', label: 'Qwen 3.6 Plus (Alibaba / Balanced)' },
        { id: 'qwen-max', label: 'Qwen Max (Alibaba / Flagship)' },
        { id: 'qwen-turbo', label: 'Qwen Turbo (Alibaba / Fast)' },
        { id: 'qwen-coder-plus', label: 'Qwen Coder Plus (Alibaba / Code Specialist)' }
      ]
    },
    moonshot: {
      baseUrl: 'https://api.moonshot.cn/v1',
      defaultModel: 'moonshot-v1-8k',
      models: [
        { id: 'moonshot-v1-8k', label: 'Moonshot Kimi v1 8K (Moonshot AI)' },
        { id: 'moonshot-v1-32k', label: 'Moonshot Kimi v1 32K (Moonshot AI / Long Context)' },
        { id: 'moonshot-v1-128k', label: 'Moonshot Kimi v1 128K (Moonshot AI / Extra Long)' }
      ]
    },
    mistral: {
      baseUrl: 'https://api.mistral.ai/v1',
      defaultModel: 'mistral-large-latest',
      fastModel: 'mistral-small-latest',
      thinkingModel: 'mistral-large-latest',
      models: [
        { id: 'mistral-large-latest', label: 'Mistral Large (Mistral AI / Flagship)' },
        { id: 'mistral-small-latest', label: 'Mistral Small (Mistral AI / Fast)' },
        { id: 'codestral-latest', label: 'Codestral (Mistral AI / Coding Specialist)' }
      ]
    },
    openrouter: {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'google/gemini-3.8-flash',
      fastModel: 'google/gemini-4-hydrogen',
      thinkingModel: 'google/gemini-4-argon',
      models: [
        { id: 'google/gemini-4-argon', label: 'Gemini 4 Argon (OpenRouter)' },
        { id: 'google/gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (OpenRouter)' },
        { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash (OpenRouter)' },
        { id: 'anthropic/claude-sonnet-5-5', label: 'Claude 5.5 Sonnet (OpenRouter)' },
        { id: 'openai/gpt-6.1-sol', label: 'GPT-6.1 Sol (OpenRouter)' },
        { id: 'deepseek/deepseek-chat', label: 'DeepSeek V4 (OpenRouter)' },
        { id: 'meta-llama/llama-4-maverick', label: 'Llama 4 Maverick (Meta / OpenRouter)' }
      ]
    },
    groq: {
      baseUrl: 'https://api.groq.com/openai/v1',
      defaultModel: 'llama-4-maverick-17b-128e-instruct',
      models: [
        { id: 'llama-4-maverick-17b-128e-instruct', label: 'Llama 4 Maverick 17B (Meta via Groq / Ultra Fast)' },
        { id: 'llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B (Meta via Groq / Long Context)' },
        { id: 'qwen-3-32b', label: 'Qwen 3 32B (Alibaba via Groq)' }
      ]
    },
    ollama: {
      baseUrl: 'http://localhost:11434',
      defaultModel: 'gemma4:latest',
      fastModel: 'qwen3:latest',
      thinkingModel: 'deepseek-r1:latest',
      models: [
        { id: 'gemma4:latest', label: 'Gemma 4 (Ollama / Local Google Open Weights)' },
        { id: 'qwen3:latest', label: 'Qwen 3 (Ollama / Local Japanese & Coding)' },
        { id: 'llama4:latest', label: 'Llama 4 (Ollama / Meta)' },
        { id: 'deepseek-r1:latest', label: 'DeepSeek R1 (Ollama / Reasoning)' }
      ]
    },
    lmstudio: {
      baseUrl: 'http://localhost:1234/v1',
      defaultModel: 'local-model',
      models: [
        { id: 'local-model', label: 'Currently loaded model in LM Studio' }
      ]
    },
    'syki-lite': {
      baseUrl: 'syki-lite://local',
      defaultModel: 'syki-lite-v5',
      fastModel: 'syki-lite-v5',
      thinkingModel: 'syki-lite-v5',
      models: [
        { id: 'syki-lite-v5', label: 'syki-lite v5 (Qwen3-4B / Nerve + Action JSON + RAG)' }
      ]
    }
  };

  function syncTextProviderSelect() {
    const sel = document.getElementById('cfg-text-provider');
    const url = (document.getElementById('cfg-base-url') && document.getElementById('cfg-base-url').value.trim()) || '';
    if (!sel) return;
    if (url.includes('generativelanguage.googleapis.com')) {
      sel.value = 'gemini';
    } else if (url.includes('api.deepseek.com')) {
      sel.value = 'deepseek';
    } else if (url.includes('dashscope') || url.includes('aliyuncs.com')) {
      sel.value = 'qwen';
    } else if (url.includes('moonshot.cn')) {
      sel.value = 'moonshot';
    } else if (url.includes('api.mistral.ai')) {
      sel.value = 'mistral';
    } else if (url.startsWith('syki-lite://')) {
      sel.value = 'syki-lite';
    } else if (url.includes('11434')) {
      sel.value = 'ollama';
    } else if (url.includes('1234')) {
      sel.value = 'lmstudio';
    } else if (url.includes('api.openai.com')) {
      sel.value = 'openai';
    } else if (url.includes('openrouter.ai')) {
      const model = (document.getElementById('cfg-model') && document.getElementById('cfg-model').value.trim()) || '';
      if (model.includes('claude')) sel.value = 'claude';
      else if (model.includes('sakana')) sel.value = 'sakana';
      else sel.value = 'openrouter';
    } else if (url.includes('groq.com')) {
      sel.value = 'groq';
    } else {
      sel.value = 'custom';
    }
    if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
  }

  function updateModelSuggestionsList(models, datalistId = 'text-model-suggestions') {
    const dl = document.getElementById(datalistId);
    if (!dl || !Array.isArray(models)) return;
    dl.innerHTML = '';
    models.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.id || m.name || m;
      if (m.label) opt.textContent = m.label;
      dl.appendChild(opt);
    });
  }

  function bindSettingsProviderControls() {
    const cfgTextProviderEl = document.getElementById('cfg-text-provider');
    if (cfgTextProviderEl) {
      cfgTextProviderEl.addEventListener('change', () => {
        const val = cfgTextProviderEl.value;
        const preset = TEXT_PROVIDER_PRESETS[val];
        if (!preset) return;
        const baseUrlInput = document.getElementById('cfg-base-url');
        const modelInput = document.getElementById('cfg-model');
        const fastModelInput = document.getElementById('cfg-fast-model');
        const thinkingModelInput = document.getElementById('cfg-thinking-model');
        if (baseUrlInput) baseUrlInput.value = preset.baseUrl;
        if (modelInput && val !== 'custom') {
          modelInput.value = preset.defaultModel;
        }
        const fastProviderEl = document.getElementById('cfg-fast-provider');
        const thinkingProviderEl = document.getElementById('cfg-thinking-provider');
        if (fastModelInput && val !== 'custom' && (!fastProviderEl || fastProviderEl.value === 'inherit')) {
          fastModelInput.value = preset.fastModel || preset.defaultModel || '';
        }
        if (thinkingModelInput && val !== 'custom' && (!thinkingProviderEl || thinkingProviderEl.value === 'inherit')) {
          thinkingModelInput.value = preset.thinkingModel || preset.defaultModel || '';
        }
        updateModelSuggestionsList(preset.models, 'text-model-suggestions');
        if (!fastProviderEl || fastProviderEl.value === 'inherit') {
          updateModelSuggestionsList(preset.models, 'fast-model-suggestions');
        }
        if (!thinkingProviderEl || thinkingProviderEl.value === 'inherit') {
          updateModelSuggestionsList(preset.models, 'thinking-model-suggestions');
        }
        debouncedUpdateLLMProviderDetection();
      });
    }
    bindTierProviderSelect('cfg-fast-provider', 'cfg-fast-url', 'cfg-fast-model', 'cfg-fast-key', 'fast-model-suggestions', 'fastModel');
    bindTierProviderSelect('cfg-thinking-provider', 'cfg-thinking-url', 'cfg-thinking-model', 'cfg-thinking-key', 'thinking-model-suggestions', 'thinkingModel');
    bindModelBaseUrlAutoFill('cfg-model', 'cfg-base-url', 'llm', (url) => {
      syncTextProviderDropdown(url);
      debouncedUpdateLLMProviderDetection();
    });
    bindModelBaseUrlAutoFill('cfg-auto-model', 'cfg-auto-base-url', 'llm');
    bindModelBaseUrlAutoFill('cfg-action-model', 'cfg-action-base-url', 'action');
    bindModelBaseUrlAutoFill('cfg-vision-model', 'cfg-vision-base-url', 'llm');
    bindModelBaseUrlAutoFill('cfg-semantic-model', 'cfg-semantic-base-url', 'embed');
  }

  function bindTierProviderSelect(selectId, urlId, modelId, keyId, datalistId, tierKey) {
    const selEl = document.getElementById(selectId);
    if (!selEl) return;
    selEl.addEventListener('change', () => {
      const val = selEl.value;
      const urlEl = document.getElementById(urlId);
      const modelEl = document.getElementById(modelId);
      const keyEl = document.getElementById(keyId);
      if (val === 'inherit') {
        if (urlEl) urlEl.value = '';
        if (keyEl) keyEl.value = '';
        const stdProvider = document.getElementById('cfg-text-provider')?.value;
        const stdPreset = TEXT_PROVIDER_PRESETS[stdProvider];
        if (modelEl && stdPreset && stdProvider !== 'custom') {
          modelEl.value = stdPreset[tierKey] || stdPreset.defaultModel || '';
          updateModelSuggestionsList(stdPreset.models, datalistId);
        }
        return;
      }
      const preset = TEXT_PROVIDER_PRESETS[val];
      if (!preset) return;
      if (urlEl) urlEl.value = preset.baseUrl || '';
      if (modelEl) modelEl.value = preset[tierKey] || preset.defaultModel || '';
      updateModelSuggestionsList(preset.models, datalistId);
    });
  }

  function bindModelBaseUrlAutoFill(modelId, baseUrlId, kind, onApplied) {
    const modelEl = document.getElementById(modelId);
    const baseEl = document.getElementById(baseUrlId);
    if (!modelEl || !baseEl) return;
    const apply = () => {
      if (!window.SykiSettingsModal) return;
      const inferred = window.SykiSettingsModal.inferBaseUrlForModel(modelEl.value, { kind });
      if (!window.SykiSettingsModal.shouldAutoFillBaseUrl(baseEl.value, inferred)) return;
      if (baseEl.value.trim() === inferred) return;
      baseEl.value = inferred;
      baseEl.dispatchEvent(new Event('input', { bubbles: true }));
      baseEl.dispatchEvent(new Event('change', { bubbles: true }));
      if (onApplied) onApplied(inferred);
    };
    modelEl.addEventListener('input', apply);
    modelEl.addEventListener('change', apply);
    modelEl.addEventListener('blur', apply);
  }

  // The model fields read their suggestions from the provider (frontend/js/model_list.js, loaded on the first focus of one of them); the
  // options of index.html are the fallback.
  const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
  const ensureModelList = () => window.ModelList ? Promise.resolve() : loadScript('js/model_list.js?v=1.0.1');
  const settingValue = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
  const textEndpoint = () => ({ baseUrl: settingValue('cfg-base-url'), apiKey: settingValue('cfg-api-key') });
  const visionEndpoint = () => {
    const baseUrl = settingValue('cfg-vision-base-url') || GEMINI_BASE;
    return { baseUrl, apiKey: settingValue('cfg-vision-api-key') || borrowedApiKey(baseUrl, [textEndpoint()]) };
  };
  const imageEndpoint = () => ({
    baseUrl: GEMINI_BASE,
    apiKey: settingValue('cfg-image-api-key') || borrowedApiKey(GEMINI_BASE, [visionEndpoint(), textEndpoint()])
  });
  const semanticEndpoint = () => ({ baseUrl: settingValue('cfg-semantic-base-url') || 'http://localhost:11434', apiKey: settingValue('cfg-semantic-api-key') });
  const fastEndpoint = () => ({
    baseUrl: settingValue('cfg-fast-url') || settingValue('cfg-base-url'),
    apiKey: settingValue('cfg-fast-key') || settingValue('cfg-api-key')
  });
  const thinkingEndpoint = () => ({
    baseUrl: settingValue('cfg-thinking-url') || settingValue('cfg-base-url'),
    apiKey: settingValue('cfg-thinking-key') || settingValue('cfg-api-key')
  });
  const syncTierPresetSuggestionsOnFocus = (providerSelectId, datalistId) => {
    const sel = document.getElementById(providerSelectId);
    const prov = (!sel || sel.value === 'inherit') ? (document.getElementById('cfg-text-provider')?.value || '') : sel.value;
    const preset = TEXT_PROVIDER_PRESETS[prov];
    if (preset && Array.isArray(preset.models)) {
      updateModelSuggestionsList(preset.models, datalistId);
    }
  };

  function bindSettingsModelListControls() {
    const textModelField = { input: document.getElementById('cfg-model'), kind: 'text', endpoint: textEndpoint };
    [
      textModelField,
      { input: document.getElementById('cfg-fast-model'), kind: 'text', tier: 'fast', endpoint: fastEndpoint, onFocus: () => syncTierPresetSuggestionsOnFocus('cfg-fast-provider', 'fast-model-suggestions') },
      { input: document.getElementById('cfg-thinking-model'), kind: 'text', tier: 'thinking', endpoint: thinkingEndpoint, onFocus: () => syncTierPresetSuggestionsOnFocus('cfg-thinking-provider', 'thinking-model-suggestions') },
      { input: document.getElementById('cfg-vision-model'), kind: 'text', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-voice-model-rt'), kind: 'voice', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-voice-model-bt'), kind: 'voice', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-voice-refine-model'), kind: 'text', endpoint: visionEndpoint },
      { input: document.getElementById('cfg-image-model'), kind: 'image', endpoint: imageEndpoint },
      { input: document.getElementById('cfg-semantic-model'), kind: 'embed', endpoint: semanticEndpoint },
      { input: document.getElementById('cfg-cli-model'), kind: 'text', endpoint: textEndpoint }
    ].forEach(field => {
      if (field.input) field.input.addEventListener('focus', () => {
        if (field.onFocus) field.onFocus();
        ensureModelList().then(() => ModelList.refreshIfStale(field), () => {});
      });
    });

    const btnFetchModelsEl = document.getElementById('btn-fetch-models');
    if (btnFetchModelsEl) {
      btnFetchModelsEl.addEventListener('click', async () => {
        if (!textEndpoint().baseUrl) {
          showMessage(t('pleaseEnterBaseUrl') || 'Base URLを入力してください', 3000, { important: true });
          return;
        }
        btnFetchModelsEl.disabled = true;
        const originalText = btnFetchModelsEl.textContent;
        btnFetchModelsEl.textContent = '⏳ Fetching...';
        try {
          await ensureModelList();
          const n = await ModelList.refresh(textModelField);
          if (n > 0) {
            showMessage(`Found ${n} models! Model list updated.`, 3000);
            const modelInput = textModelField.input;
            if (modelInput && !modelInput.value.trim() && modelInput.list && modelInput.list.options[0]) {
              modelInput.value = modelInput.list.options[0].value;
            }
          } else {
            showMessage('No models returned from endpoint.', 3000, { important: true });
          }
        } catch (err) {
          showMessage(`Fetch models failed: ${err.message || String(err)}`, 4000, { important: true });
        } finally {
          btnFetchModelsEl.disabled = false;
          btnFetchModelsEl.textContent = originalText;
        }
      });
    }

    const cfgLanguageSelect = document.getElementById('cfg-language');
    if (cfgLanguageSelect) {
      cfgLanguageSelect.onchange = () => {
        config.general.language = cfgLanguageSelect.value;
        const imeCheckbox = document.getElementById('cfg-ime-guardian');
        // Don't auto-check IME Guardian on an OS that can't switch the input
        // source automatically (see applyImeGuardianCapabilityDefault()): turning
        // it on there just produces mixed kana/latin text, so switching the UI
        // language to Japanese must not silently flip it on behind the user.
        // And not where the person (or an imported file) already decided: the checkbox is a default for a profile that has never
        // saved one, and a language chosen to try it out must not turn it on, or off, for good with the next Save.
        if (imeCheckbox && platformCapabilities.nativeImeSwitch !== false && !hasPersistedImeGuardianSetting) {
          imeCheckbox.checked = (cfgLanguageSelect.value === 'ja');
        }
        applyLanguage();
      };
    }
  }

  // ---- Settings > Appearance (js/appearance.js) ---------------------------------------------------------------------
  // The setting as the controls show it, laid over the saved one: a key that has no control here (a later setting's) is kept.
  function readAppearanceControls() {
    const el = (id) => document.getElementById(id);
    const next = Object.assign({}, config.appearance || {});
    if (el('cfg-look')) next.look = el('cfg-look').value;
    if (el('cfg-high-contrast')) next.highContrast = el('cfg-high-contrast').getAttribute('aria-pressed') === 'true';
    if (el('cfg-theme')) next.accent = el('cfg-theme').value;
    if (el('cfg-accent-custom-hex')) next.accentCustom = el('cfg-accent-custom-hex').value;
    if (el('cfg-editor-font')) next.editorFont = el('cfg-editor-font').value;
    if (el('cfg-bars')) next.bars = el('cfg-bars').value;
    if (el('cfg-auto-hide')) next.autoHide = el('cfg-auto-hide').checked;
    if (el('cfg-split-boundary')) next.splitBoundary = el('cfg-split-boundary').value;
    return window.Appearance.normalize(next, config.general && config.general.theme);
  }

  // Puts a (normalized) setting into the controls: values, the swatch row and the custom colour row.
  function showAppearanceControls(ap) {
    const el = (id) => document.getElementById(id);
    if (!ap) {
      if (el('cfg-theme')) el('cfg-theme').value = (config.general && config.general.theme) || 'olive';
      return;
    }
    if (el('cfg-look')) el('cfg-look').value = ap.look;
    if (el('cfg-high-contrast')) {
      const hcOn = ap.highContrast === true;
      el('cfg-high-contrast').setAttribute('aria-pressed', hcOn ? 'true' : 'false');
      el('cfg-high-contrast').textContent = hcOn ? t('highContrastOn') : t('highContrastOff');
    }
    if (el('cfg-theme')) el('cfg-theme').value = ap.accent;
    if (el('cfg-accent-custom-hex')) el('cfg-accent-custom-hex').value = ap.accentCustom;
    if (el('cfg-accent-custom') && ap.accentCustom) el('cfg-accent-custom').value = ap.accentCustom;
    if (el('cfg-editor-font')) el('cfg-editor-font').value = ap.editorFont;
    if (el('cfg-bars')) el('cfg-bars').value = ap.bars;
    if (el('cfg-auto-hide')) el('cfg-auto-hide').checked = ap.autoHide !== false;
    if (el('cfg-split-boundary')) el('cfg-split-boundary').value = ap.splitBoundary;
    refreshAppearanceChrome(ap);
  }

  // The parts of the section that follow the chosen accent: which swatch is pressed, the colour of the "your own" swatch, and the
  // row with the colour picker (only while the accent is a colour of one's own).
  function refreshAppearanceChrome(ap) {
    const row = document.getElementById('accent-custom-row');
    if (row) row.classList.toggle('hidden', ap.accent !== 'custom');
    document.querySelectorAll('#accent-swatches .accent-swatch').forEach((b) => {
      b.setAttribute('aria-pressed', b.getAttribute('data-accent') === ap.accent ? 'true' : 'false');
    });
    const own = document.getElementById('accent-swatch-custom');
    if (own) {
      if (ap.accentCustom) own.style.setProperty('--swatch-custom', ap.accentCustom);
      else own.style.removeProperty('--swatch-custom');
    }
  }

  // Any control changed: show the result at once. Nothing is saved and config is not touched (Cancel just applies config again).
  function previewAppearance() {
    if (!window.Appearance) return;
    const ap = readAppearanceControls();
    refreshAppearanceChrome(ap);
    appearancePreviewing = true;
    applyAppearance(ap);
  }

  // Choosing "your own color" starts from the color that is on screen, so the window does not jump to a color nobody picked.
  function seedCustomAccent() {
    const hexEl = document.getElementById('cfg-accent-custom-hex');
    const pick = document.getElementById('cfg-accent-custom');
    if (!hexEl || !pick || window.Appearance.normHex(hexEl.value)) return;
    const shown = window.getComputedStyle ? String(window.getComputedStyle(document.body).getPropertyValue('--accent-color') || '').trim() : '';
    const seed = window.Appearance.normHex(shown) || window.Appearance.normHex(pick.value);
    hexEl.value = seed;
    if (seed) pick.value = seed;
  }

  function wireAppearanceControls() {
    const el = (id) => document.getElementById(id);
    if (el('cfg-look')) el('cfg-look').onchange = previewAppearance;
    if (el('cfg-high-contrast')) {
      el('cfg-high-contrast').onclick = () => {
        const btn = el('cfg-high-contrast');
        const next = btn.getAttribute('aria-pressed') !== 'true';
        btn.setAttribute('aria-pressed', next ? 'true' : 'false');
        btn.textContent = next ? t('highContrastOn') : t('highContrastOff');
        previewAppearance();
      };
    }
    if (el('cfg-theme')) {
      el('cfg-theme').onchange = () => {
        if (el('cfg-theme').value === 'custom' && window.Appearance) seedCustomAccent();
        previewAppearance();
      };
    }
    document.querySelectorAll('#accent-swatches .accent-swatch').forEach((b) => {
      b.onclick = () => {
        if (!el('cfg-theme')) return;
        el('cfg-theme').value = b.getAttribute('data-accent');
        el('cfg-theme').onchange();
      };
    });
    if (el('cfg-accent-custom')) {
      el('cfg-accent-custom').oninput = () => {
        if (el('cfg-accent-custom-hex')) el('cfg-accent-custom-hex').value = el('cfg-accent-custom').value;
        previewAppearance();
      };
    }
    if (el('cfg-accent-custom-hex')) {
      el('cfg-accent-custom-hex').oninput = () => {
        const hex = window.Appearance ? window.Appearance.normHex(el('cfg-accent-custom-hex').value) : '';
        if (!hex) return; // half typed: wait for a whole color
        if (el('cfg-accent-custom')) el('cfg-accent-custom').value = hex;
        previewAppearance();
      };
      el('cfg-accent-custom-hex').onblur = () => {
        const hex = window.Appearance ? window.Appearance.normHex(el('cfg-accent-custom-hex').value) : '';
        if (hex) el('cfg-accent-custom-hex').value = hex;
      };
    }
    // The font changes the layout of the whole note, so it applies when the name is settled (Enter, a pick from the list, leaving
    // the field), not on every key.
    if (el('cfg-editor-font')) el('cfg-editor-font').onchange = previewAppearance;
    // The bars' tint and whether they hide while writing show at once, like the look (Cancel puts the saved ones back).
    if (el('cfg-bars')) el('cfg-bars').onchange = previewAppearance;
    if (el('cfg-auto-hide')) el('cfg-auto-hide').onchange = previewAppearance;
    // The divider between two pages shows at once too (a change of width: applyAppearance measures the editors again).
    if (el('cfg-split-boundary')) el('cfg-split-boundary').onchange = previewAppearance;
    if (el('btn-editor-font-default')) {
      el('btn-editor-font-default').onclick = () => {
        if (el('cfg-editor-font')) el('cfg-editor-font').value = '';
        previewAppearance();
      };
    }
  }

  let settingsControlsBound = false;
  function bindSettingsModalControlsOnce() {
    if (settingsControlsBound) return;
    const modal = getSettingsModal();
    if (!modal) return;
    settingsControlsBound = true;

    // Settings Tab Switching (5-tab architecture: general, model, media, tools, shortcuts)
    const tabBtnGeneral = getTabBtnGeneral();
    const tabBtnModel = getTabBtnModel();
    const tabBtnMedia = getTabBtnMedia();
    const tabBtnTools = getTabBtnTools();
    const tabBtnShortcuts = getTabBtnShortcuts();
    if (tabBtnGeneral) tabBtnGeneral.onclick = () => switchSettingsTab('general');
    if (tabBtnModel) tabBtnModel.onclick = () => switchSettingsTab('model');
    if (tabBtnMedia) tabBtnMedia.onclick = () => switchSettingsTab('media');
    if (tabBtnTools) tabBtnTools.onclick = () => switchSettingsTab('tools');
    if (tabBtnShortcuts) tabBtnShortcuts.onclick = () => switchSettingsTab('shortcuts');

    const btnBrowseNoteDir = document.getElementById('btn-browse-note-dir');
    if (btnBrowseNoteDir) {
      btnBrowseNoteDir.onclick = async () => {
        if (!window.backend || !window.backend.openFolder) return;
        try {
          const selected = await withNativeDialog(() => window.backend.openFolder());
          const input = document.getElementById('cfg-default-note-dir');
          if (selected && input) input.value = selected;
        } catch (e) {
          console.error('Failed to open the folder dialog for new notes:', e);
        }
      };
    }

    const btnBrowseScrapDir = document.getElementById('btn-browse-scrap-dir');
    if (btnBrowseScrapDir) {
      btnBrowseScrapDir.onclick = async () => {
        if (window.backend && window.backend.openFolder) {
          try {
            const selected = await withNativeDialog(() => window.backend.openFolder());
            if (selected) {
              const input = document.getElementById('cfg-scrap-dir');
              if (input) input.value = selected;
            }
          } catch (e) {
            console.error('Failed to open scrap folder dialog:', e);
          }
        }
      };
    }

    const btnForgetCloudConsent = getBtnForgetCloudConsent();
    if (btnForgetCloudConsent) {
      btnForgetCloudConsent.onclick = () => {
        if (!config.general) return;
        config.general.cloudConsent = {};
        renderCloudConsentRow();
        showMessage(t('cloudConsentForgotten'), 4000);
      };
    }

    const btnLayoutReset = getBtnLayoutReset();
    if (btnLayoutReset) {
      btnLayoutReset.onclick = () => {
        const layoutApi = window.ChromeLayout;
        if (!layoutApi) return;
        layoutApi.reset('toolbar', layoutApi.ensureLayout(config, 'toolbar'));
        layoutApi.reset('context', layoutApi.ensureLayout(config, 'context'));
        renderLayoutEditors();
      };
    }

    const shortcutsFilterEl = document.getElementById('cfg-shortcuts-filter');
    if (shortcutsFilterEl && !shortcutsFilterEl.dataset.wired) {
      shortcutsFilterEl.dataset.wired = '1';
      shortcutsFilterEl.addEventListener('input', () => {
        renderShortcutsTable(true);
      });
    }

    const btnResetShortcuts = getBtnResetShortcuts();
    if (btnResetShortcuts) {
      btnResetShortcuts.onclick = () => {
        config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS);
        clearShortcutParseCache();
        activeRecordingAction = null;
        shortcutsTableDirty = true;
        renderShortcutsTable();
        updateShortcutLabels();
      };
    }

    // Clamp every numeric settings field on blur so users see what will be saved
    wireNumberInputClamp('cfg-auto-delay', 200, 2000, 500);
    wireNumberInputClamp('cfg-auto-tokens', 5, 100, 30);
    wireNumberInputClamp('cfg-max-pipe-size', 1, 100, 10);

    const sendToSection = document.getElementById('sendto-section');
    const sendToCard = document.getElementById('sendto-card');
    if (!hasSendToBackend) {
      const sendToFold = sendToSection && sendToSection.closest && sendToSection.closest('details.settings-section');
      if (sendToFold) sendToFold.classList.add('hidden');
      if (sendToSection) sendToSection.classList.add('hidden');
      if (sendToCard) sendToCard.classList.add('hidden');
    }
    const btnInstallSendTo = document.getElementById('btn-install-sendto');
    if (btnInstallSendTo) {
      btnInstallSendTo.addEventListener('click', async () => {
        const hint = document.getElementById('sendto-result-hint');
        if (!window.backend || !window.backend.installSendToShortcut) return;
        try {
          await window.backend.installSendToShortcut();
          if (hint) { hint.textContent = ''; }
        } catch (e) {
          if (hint) hint.textContent = t('sendToInstallFailed', { err: (e && e.message) || String(e) });
        }
        refreshSendToStatus();
      });
    }
    const btnUninstallSendTo = document.getElementById('btn-uninstall-sendto');
    if (btnUninstallSendTo) {
      btnUninstallSendTo.addEventListener('click', async () => {
        const hint = document.getElementById('sendto-result-hint');
        if (!window.backend || !window.backend.uninstallSendToShortcut) return;
        try {
          await window.backend.uninstallSendToShortcut();
          if (hint) { hint.textContent = ''; }
        } catch (e) {
          if (hint) hint.textContent = t('sendToInstallFailed', { err: (e && e.message) || String(e) });
        }
        refreshSendToStatus();
      });
    }

    const fileTypesCard = document.getElementById('filetypes-card');
    if (!hasFileTypesBackend && fileTypesCard) fileTypesCard.classList.add('hidden');
    const btnRegisterFileTypes = document.getElementById('btn-register-filetypes');
    if (btnRegisterFileTypes) btnRegisterFileTypes.addEventListener('click', () => runFileTypesAction('registerFileTypes', 'fileTypesRegisteredNote'));
    const btnUnregisterFileTypes = document.getElementById('btn-unregister-filetypes');
    if (btnUnregisterFileTypes) btnUnregisterFileTypes.addEventListener('click', () => runFileTypesAction('unregisterFileTypes', ''));

    bindGhostLocalButtons();
    bindDecisionLocalButtons();
    bindLiteLocalButtons();
    bindSettingsProviderControls();
    bindSettingsModelListControls();
    wireAppearanceControls();

    modal.querySelectorAll('.btn-get-gemini-key').forEach(btn => {
      btn.onclick = () => {
        const url = 'https://aistudio.google.com/app/apikey';
        if (window.backend && window.backend.openExternal) {
          window.backend.openExternal(url);
        } else {
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      };
    });

    modal.querySelectorAll('.link-external').forEach(link => {
      link.onclick = (e) => {
        e.preventDefault();
        const url = link.getAttribute('href');
        if (url) {
          if (window.backend && window.backend.openExternal) {
            window.backend.openExternal(url);
          } else {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        }
      };
    });

    const modalCloseBtn = document.getElementById('modal-close');
    const cancelBtn = document.getElementById('btn-cancel-settings');
    const saveBtn = document.getElementById('btn-save-settings');
    if (modalCloseBtn) modalCloseBtn.onclick = cancelSettings;
    if (cancelBtn) cancelBtn.onclick = cancelSettings;
    if (saveBtn) saveBtn.onclick = saveSettingsFromModal;
  }

  async function saveSettingsFromModal() {
    config.text.baseUrl = document.getElementById('cfg-base-url').value.trim() || 'http://localhost:11434';
    config.text.model = document.getElementById('cfg-model').value.trim() || 'qwen2.5:latest';
    config.text.apiKey = document.getElementById('cfg-api-key').value.trim();
    config.text.systemPrompt = document.getElementById('cfg-system-prompt').value.trim();
    const readPositiveOrZero = (id) => {
      const el = document.getElementById(id);
      if (!el) return 0;
      const n = parseInt(String(el.value || '').trim(), 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    config.text.maxOutputChars = readPositiveOrZero('cfg-text-max-output');
    config.text.fastMaxInputChars = readPositiveOrZero('cfg-fast-max-input');
    config.text.forceThinkingInputChars = readPositiveOrZero('cfg-force-thinking-input');
    config.textFast = {
      ...(config.textFast || {}),
      baseUrl: (document.getElementById('cfg-fast-url')?.value || '').trim(),
      model: (document.getElementById('cfg-fast-model')?.value || '').trim(),
      apiKey: (document.getElementById('cfg-fast-key')?.value || '').trim(),
      maxOutputChars: readPositiveOrZero('cfg-fast-max-output')
    };
    config.textThinking = {
      ...(config.textThinking || {}),
      baseUrl: (document.getElementById('cfg-thinking-url')?.value || '').trim(),
      model: (document.getElementById('cfg-thinking-model')?.value || '').trim(),
      apiKey: (document.getElementById('cfg-thinking-key')?.value || '').trim(),
      maxOutputChars: readPositiveOrZero('cfg-thinking-max-output')
    };

    config.autocomplete.enabled = document.getElementById('cfg-auto-enabled').checked;
    config.autocomplete.baseUrl = document.getElementById('cfg-auto-base-url').value.trim() || 'http://localhost:11434';
    config.autocomplete.model = document.getElementById('cfg-auto-model').value.trim() || 'qwen2.5:latest';
    config.autocomplete.apiKey = document.getElementById('cfg-auto-api-key').value.trim();
    const saveAutoDelayEl = document.getElementById('cfg-auto-delay');
    if (saveAutoDelayEl) {
      config.autocomplete.delayMs = clampNumber(saveAutoDelayEl.value, 200, 2000, 500);
    }
    const saveAutoTokensEl = document.getElementById('cfg-auto-tokens');
    if (saveAutoTokensEl) {
      config.autocomplete.maxTokens = clampNumber(saveAutoTokensEl.value, 5, 100, 30);
    }

    if (!config.action) config.action = {};
    const saveActionIntentRouterEl = document.getElementById('cfg-action-intent-router');
    if (saveActionIntentRouterEl) config.action.intentRouter = !!saveActionIntentRouterEl.checked;
    const saveActionBaseEl = document.getElementById('cfg-action-base-url');
    if (saveActionBaseEl) config.action.baseUrl = saveActionBaseEl.value.trim();
    const saveActionModelEl = document.getElementById('cfg-action-model');
    if (saveActionModelEl) config.action.model = saveActionModelEl.value.trim() || 'gemini-decision-1';
    const saveActionKeyEl = document.getElementById('cfg-action-api-key');
    if (saveActionKeyEl) config.action.apiKey = saveActionKeyEl.value.trim();

    config.vision.baseUrl = document.getElementById('cfg-vision-base-url').value.trim() || 'https://generativelanguage.googleapis.com';
    config.vision.model = document.getElementById('cfg-vision-model').value.trim() || 'gemini-flash-lite-latest';
    config.vision.apiKey = document.getElementById('cfg-vision-api-key').value.trim();
    config.vision.prompt = document.getElementById('cfg-vision-prompt').value.trim();

    const saveInheritEl = document.getElementById('cfg-inherit-to-all');
    if (saveInheritEl) {
      config.general.inheritTextConnection = saveInheritEl.checked;
      if (saveInheritEl.checked) {
        if (!config.vision.baseUrl || config.vision.baseUrl === 'https://generativelanguage.googleapis.com') {
          config.vision.baseUrl = config.text.baseUrl;
        }
        if (!config.vision.apiKey && config.text.apiKey) {
          config.vision.apiKey = config.text.apiKey;
        }
        // Inherit API key only (never overwrite image model with text model)
        if (!config.image) config.image = {};
        if (!config.image.apiKey && config.text.apiKey) {
          config.image.apiKey = config.text.apiKey;
        }
      }
    }

    const saveRewriteHistDirEl = document.getElementById('cfg-rewrite-history-dir');
    if (saveRewriteHistDirEl) {
      config.general.rewriteHistoryDir = saveRewriteHistDirEl.value.trim() || 'history';
    }
    const saveTabBarTopEl = document.getElementById('cfg-tab-bar-top');
    if (saveTabBarTopEl) {
      config.general.tabBarTop = saveTabBarTopEl.checked;
      applyTabBarTop();
    }
    const saveTabDockEl = document.getElementById('cfg-tab-dock');
    if (saveTabDockEl) {
      config.general.tabDock = saveTabDockEl.checked;
      const saveWidthEl = document.getElementById('cfg-tab-strip-width');
      if (saveWidthEl) {
        config.general.tabStripWidth = Math.max(12, Math.min(48, parseInt(saveWidthEl.value, 10) || 24));
        applyTabStripWidth();
      }
      const saveOsEl = document.getElementById('cfg-tab-dock-follow-os');
      if (saveOsEl) config.general.tabDockFollowOs = saveOsEl.checked;
      const saveStrengthEl = document.getElementById('cfg-tab-dock-strength');
      if (saveStrengthEl) config.general.tabDockStrength = Math.max(20, Math.min(100, parseInt(saveStrengthEl.value, 10) || 100));
      const saveHideDelayEl = document.getElementById('cfg-tab-hide-delay');
      if (saveHideDelayEl) {
        const v = parseInt(saveHideDelayEl.value, 10);
        config.general.tabHideDelayMs = Math.max(0, Math.min(1500, isFinite(v) ? v : 300));
      }
      const saveHideDurEl = document.getElementById('cfg-tab-hide-duration');
      if (saveHideDurEl) {
        const v = parseInt(saveHideDurEl.value, 10);
        config.general.tabHideDurationMs = Math.max(100, Math.min(2000, isFinite(v) ? v : 250));
      }
      applyTabDock();
    }
    const saveRewriteHistLinkEl = document.getElementById('cfg-rewrite-history-link');
    if (saveRewriteHistLinkEl) {
      config.general.rewriteHistoryLink = saveRewriteHistLinkEl.checked;
    }

    if (!config.voice) config.voice = {};
    // The model and API style of each profile go into config.voice.realtime / .batch; SpeechSettings.save adds the engine and the Whisper
    // model and writes the two profiles (VoiceProfiles.writeProfiles, which also keeps voice.model for readers that know only one).
    [['-rt', 'realtime'], ['-bt', 'batch']].forEach(([sfx, name]) => {
      const modelEl = document.getElementById('cfg-voice-model' + sfx);
      const styleEl = document.getElementById('cfg-voice-api-style' + sfx);
      if (!modelEl && !styleEl) return;
      const old = config.voice[name] && typeof config.voice[name] === 'object' ? config.voice[name] : {};
      config.voice[name] = Object.assign({}, old, {
        model: modelEl ? (modelEl.value.trim() || 'gemini-transcribe-1') : old.model,
        apiStyle: styleEl ? (styleEl.value || 'auto') : old.apiStyle
      });
    });
    const saveVoiceLanguageEl = document.getElementById('cfg-voice-language');
    if (saveVoiceLanguageEl) config.voice.languageCodes = textToList(saveVoiceLanguageEl.value, /[\s,、，]+/);
    const saveVoiceModeEl = document.getElementById('cfg-voice-mode');
    if (saveVoiceModeEl) config.voice.mode = saveVoiceModeEl.value === 'verbatim' ? 'verbatim' : 'smart';
    const saveVoiceVocabularyEl = document.getElementById('cfg-voice-vocabulary');
    if (saveVoiceVocabularyEl) config.voice.customVocabulary = textToList(saveVoiceVocabularyEl.value, /\r?\n/);
    const saveVoiceSilenceEl = document.getElementById('cfg-voice-silence');
    if (saveVoiceSilenceEl) config.voice.silence_timeout_sec = clampNumber(saveVoiceSilenceEl.value, 1, 30, 5);
    const saveBarSilenceEl = document.getElementById('cfg-voice-bar-silence');
    if (saveBarSilenceEl) config.voice.barSilenceSec = clampNumber(saveBarSilenceEl.value, 1, 5, 1.5);
    const saveBarVoiceEl = document.getElementById('cfg-bar-voice');
    if (saveBarVoiceEl) config.general.barVoice = !!saveBarVoiceEl.checked;
    if (barVoice) barVoice.refresh();
    const saveVoicePromptEl = document.getElementById('cfg-voice-prompt');
    if (saveVoicePromptEl) config.voice.prompt = saveVoicePromptEl.value.trim();
    const saveSystemAudioEl = document.getElementById('cfg-voice-system-audio');
    if (saveSystemAudioEl) config.voice.includeSystemAudio = !!saveSystemAudioEl.checked;
    const saveRefineEnabledEl = document.getElementById('cfg-voice-refine-enabled');
    if (saveRefineEnabledEl) {
      const saveRefineModelEl = document.getElementById('cfg-voice-refine-model');
      const saveRefineTimeoutEl = document.getElementById('cfg-voice-refine-timeout');
      config.voice.refine = {
        enabled: saveRefineEnabledEl.checked,
        model: (saveRefineModelEl && saveRefineModelEl.value.trim()) || 'gemini-flash-lite-latest',
        timeoutSec: saveRefineTimeoutEl ? clampNumber(saveRefineTimeoutEl.value, 1, 30, 5) : 5
      };
    }

    if (!config.cli) config.cli = {};
    const saveCliModelEl = document.getElementById('cfg-cli-model');
    if (saveCliModelEl) config.cli.model = saveCliModelEl.value.trim();
    const saveCliBaseUrlEl = document.getElementById('cfg-cli-base-url');
    if (saveCliBaseUrlEl) config.cli.baseUrl = saveCliBaseUrlEl.value.trim();
    const saveCliApiKeyEl = document.getElementById('cfg-cli-api-key');
    if (saveCliApiKeyEl) config.cli.apiKey = saveCliApiKeyEl.value.trim();
    const saveCliPromptEl = document.getElementById('cfg-cli-system-prompt');
    if (saveCliPromptEl) config.cli.systemPrompt = saveCliPromptEl.value.trim();
    const saveCliOpenNewTabEl = document.getElementById('cfg-cli-open-new-tab');
    if (saveCliOpenNewTabEl) config.cli.openResultInNewTab = saveCliOpenNewTabEl.checked;
    const saveCliResultPlacementEl = document.getElementById('cfg-cli-result-placement');
    if (saveCliResultPlacementEl) config.cli.resultPlacement = saveCliResultPlacementEl.value === 'replace' ? 'replace' : 'below';
    const saveCliOpenErrorTabEl = document.getElementById('cfg-cli-open-error-tab');
    if (saveCliOpenErrorTabEl) config.cli.openErrorInNewTab = saveCliOpenErrorTabEl.checked;

    updateActionStatus();

    if (!config.image) config.image = {};
    const imgApiKeyEl = document.getElementById('cfg-image-api-key');
    if (imgApiKeyEl) config.image.apiKey = imgApiKeyEl.value.trim();
    const imgModelEl = document.getElementById('cfg-image-model');
    if (imgModelEl) {
      const enteredModel = imgModelEl.value.trim();
      config.image.model = enteredModel || 'gemini-3.1-flash-lite-image';
    }
    const imgAspectEl = document.getElementById('cfg-image-aspect-ratio');
    if (imgAspectEl) config.image.aspectRatio = imgAspectEl.value || '16:9';
    const imgResEl = document.getElementById('cfg-image-resolution');
    if (imgResEl) config.image.resolution = imgResEl.value || '1024';

    // The look, accent and editor font: config.appearance, and the accent also in general.theme (an older version reads only that).
    if (window.Appearance) {
      config.appearance = readAppearanceControls();
      config.general.theme = window.Appearance.legacyThemeFor(config.appearance, config.general.theme);
    } else {
      const themeSelect = document.getElementById('cfg-theme');
      if (themeSelect) config.general.theme = themeSelect.value || 'olive';
    }
    const mermaidToneSelect = document.getElementById('cfg-mermaid-tone');
    if (mermaidToneSelect) {
      // a saved 'dark' is what every config held before 'auto' existed: moving to paper without touching the tone makes it 'auto'
      const snapGeneral = (openedConfigSnapshot && openedConfigSnapshot.general) || {};
      const lookBefore = window.Appearance ? window.Appearance.normalize(openedConfigSnapshot && openedConfigSnapshot.appearance, snapGeneral.theme).look : 'ink';
      const lookAfter = window.Appearance && config.appearance ? config.appearance.look : lookBefore;
      config.general.mermaidTone = window.MermaidTone.toneToSave(mermaidToneSelect.value, snapGeneral.mermaidTone === undefined ? 'auto' : window.MermaidTone.normalizeTone(snapGeneral.mermaidTone), lookBefore, lookAfter);
    }
    const saveDiagramDetailSelect = document.getElementById('cfg-diagram-detail');
    if (saveDiagramDetailSelect) {
      config.general.diagramDetail = saveDiagramDetailSelect.value || 'balanced';
    }
    const saveDiagramStyleSelect = document.getElementById('cfg-diagram-style');
    if (saveDiagramStyleSelect) {
      config.general.diagramStyle = saveDiagramStyleSelect.value || 'material';
    }
    config.general.language = document.getElementById('cfg-language').value || 'en';
    config.general.restoreSession = document.getElementById('cfg-restore-session').checked;
    config.general.autoSave = document.getElementById('cfg-autosave').checked;
    const saveNoteDirEl = document.getElementById('cfg-default-note-dir');
    if (saveNoteDirEl) config.general.defaultNoteDir = saveNoteDirEl.value.trim();
    config.general.pasteImageOcr = document.getElementById('cfg-paste-image-ocr').checked;
    const savePasteHtmlMdEl = document.getElementById('cfg-paste-html-md');
    if (savePasteHtmlMdEl) config.general.pasteHtmlAsMarkdown = savePasteHtmlMdEl.checked;
    const imeGuardianSaveCheckbox = document.getElementById('cfg-ime-guardian');
    if (imeGuardianSaveCheckbox) {
      config.general.imeGuardian = imeGuardianSaveCheckbox.checked;
    }
    const imeRetypeSaveCheckbox = document.getElementById('cfg-ime-retype');
    if (imeRetypeSaveCheckbox) config.general.imeGuardianRetype = imeRetypeSaveCheckbox.checked;
    const imeReverseSaveCheckbox = document.getElementById('cfg-ime-reverse');
    if (imeReverseSaveCheckbox) config.general.imeGuardianReverse = imeReverseSaveCheckbox.checked;
    const aiCorrectionSaveCheckbox = document.getElementById('cfg-ai-correction');
    if (aiCorrectionSaveCheckbox) {
      config.general.aiCorrection = aiCorrectionSaveCheckbox.checked;
    }
    const commentStyleSaveSelect = document.getElementById('cfg-comment-style');
    if (commentStyleSaveSelect) {
      config.general.commentStyle = commentStyleSaveSelect.value === 'block' ? 'block' : 'line';
    }
    const cursorAuraSaveCheckbox = document.getElementById('cfg-cursor-aura');
    if (cursorAuraSaveCheckbox) {
      config.general.cursorAura = cursorAuraSaveCheckbox.checked;
      if (!config.general.cursorAura) {
        hideCursorAura(true);
      } else {
        triggerCursorAuraDebounced();
      }
    }
    const trimWebViewSaveEl = document.getElementById('cfg-trim-webview');
    if (trimWebViewSaveEl) config.general.trimWebViewWhenHidden = trimWebViewSaveEl.checked;
    const webViewGpuSaveEl = document.getElementById('cfg-webview-inproc-gpu');
    if (webViewGpuSaveEl) config.general.webViewInProcessGpu = webViewGpuSaveEl.checked;
    const trayResidentSaveCheckbox = document.getElementById('cfg-tray-resident');
    if (trayResidentSaveCheckbox) {
      config.general.trayResident = trayResidentSaveCheckbox.checked;
    }
    const splitViewOnStartupSaveCheckbox = document.getElementById('cfg-split-view-on-startup');
    if (splitViewOnStartupSaveCheckbox) {
      config.general.splitViewOnStartup = splitViewOnStartupSaveCheckbox.checked;
    }
    const checkUpdatesSaveCheckbox = document.getElementById('cfg-check-updates');
    if (checkUpdatesSaveCheckbox) config.general.checkUpdates = checkUpdatesSaveCheckbox.checked;

    if (window.PiiMasker && typeof window.localStorage !== 'undefined') {
      const enabledEl = document.getElementById('cfg-pii-enabled');
      const confirmModeEl = document.getElementById('cfg-pii-confirm-mode');
      const keyEl = document.getElementById('cfg-pii-key');
      const entitiesEl = document.getElementById('cfg-pii-entities');
      const contactEl = document.getElementById('cfg-pii-contact');
      const idEl = document.getElementById('cfg-pii-id');
      const finEl = document.getElementById('cfg-pii-fin');
      const techEl = document.getElementById('cfg-pii-tech');
      if (keyEl && entitiesEl && contactEl && idEl && finEl && techEl) {
        window.PiiMasker.saveMaskSettings(window.localStorage, {
          enabled: enabledEl ? enabledEl.checked : true,
          confirmMode: confirmModeEl ? confirmModeEl.value : 'ask',
          groups: {
            key: keyEl.checked,
            entities: entitiesEl.checked,
            contact: contactEl.checked,
            id: idEl.checked,
            fin: finEl.checked,
            tech: techEl.checked
          }
        });
        renderPiiStatus();
      }
    }

    // Snapshot comparison for differential / dirty updates
    const prev = openedConfigSnapshot || {};
    const prevScraps = prev.scraps || {};
    const prevShortcuts = prev.shortcuts || {};
    const prevGeneral = prev.general || {};
    const prevAppearanceSignature = window.Appearance ? window.Appearance.signature(window.Appearance.normalize(prev.appearance, prevGeneral.theme)) : '';

    // Save Scraps Settings
    if (!config.scraps) config.scraps = {};
    const saveScrapDirEl = document.getElementById('cfg-scrap-dir');
    if (saveScrapDirEl) {
      config.scraps.scrapDir = saveScrapDirEl.value.trim() || '~/Documents/syki-sok/scraps';
      config.scrap_dir = config.scraps.scrapDir;
    }
    const saveMaxPipeSizeEl = document.getElementById('cfg-max-pipe-size');
    if (saveMaxPipeSizeEl) {
      config.scraps.maxPipeSizeMB = clampNumber(saveMaxPipeSizeEl.value, 1, 100, 10);
      config.max_pipe_size_mb = config.scraps.maxPipeSizeMB;
    }

    if (window.SpeechSettings) window.SpeechSettings.save(config);
    if (window.SemanticSettings) window.SemanticSettings.save(config);

    // Apply the look, accent and font only when they changed (the dialog already showed them: this puts the saved ones on screen and
    // ends the preview) and the language only when changed
    if (config.general.theme !== prevGeneral.theme || appearancePreviewing || appearanceSignature() !== prevAppearanceSignature) {
      applyTheme();
    }
    if (config.general.language !== prevGeneral.language) {
      applyLanguage();
    }
    // The status-bar toggles follow what was just saved: autosave, IME and the AI item (model label, switches).
    renderAutosaveStatus();
    renderImeStatus();
    renderPiiStatus();
    refreshStatusAI();
    // Diagram colors: redraw the diagrams already on screen (preview panes only; nothing when unchanged).
    if (window.MermaidTone.normalizeTone(config.general.mermaidTone) !== window.MermaidTone.normalizeTone(prevGeneral.mermaidTone)) {
      renderPreview();
      renderSecondaryPreview();
    }

    // Whether the global OS shortcut needs updating is decided here (before the
    // config snapshot variables go out of scope), but the actual backend call
    // and its failure handling are deferred until after the optimistic
    // close/save below — see the "Update global OS shortcut" block there.
    const prevShortcut = (prevShortcuts && prevShortcuts.globalSummon) || DEFAULT_SHORTCUTS.globalSummon;
    const prevQuickCapture = quickCaptureShortcutOf(prevShortcuts);
    const curShortcut = (config.shortcuts && config.shortcuts.globalSummon) || DEFAULT_SHORTCUTS.globalSummon;
    if (curShortcut !== prevShortcut) {
      updateShortcutLabels();
    }

    // Persist aiChoiceMade once Settings is saved with a configured text model.
    const textModelConfigured = window.FirstRun
      ? !window.FirstRun.isDefaultTextModel(config.text)
      : !!(config.text.baseUrl || config.text.model || config.text.apiKey);
    if (textModelConfigured && config.general && config.general.aiChoiceMade !== true) {
      config.general.aiChoiceMade = true;
      aiChoiceDismissedForSession = true;
      setInlinePromptChoiceState(false);
    }

    // Optimistic UI: the modal closes at once, the write runs in the background. The "saved" toast waits for the write: when
    // config.json cannot be written, savePersistentConfig has already said so and this toast must not.
    closeSettings();
    saveSessionDebounced();
    savePersistentConfig().then((saved) => {
      if (saved !== false) showMessage(t('settingsSaved'), 2000);
    }).catch(e => {
      console.warn('Failed to save config persistently:', e);
    });

    // Update global OS shortcut only when changed. Deferred to here (after the
    // optimistic close/save above) so this async correction never delays
    // closing the dialog. The backend reports whether the OS actually accepted
    // the registration (on macOS in particular, this can genuinely fail); if it
    // didn't, revert to the previous value instead of leaving the user thinking
    // a broken shortcut is live.
    if (curShortcut !== prevShortcut && window.backend && window.backend.updateGlobalShortcut) {
      Promise.resolve(window.backend.updateGlobalShortcut(curShortcut)).then((ok) => {
        if (ok === false) {
          if (config.shortcuts) config.shortcuts.globalSummon = prevShortcut;
          clearShortcutParseCache();
          renderShortcutsTable();
          updateShortcutLabels();
          savePersistentConfig().catch(() => {});
          showMessage(t('globalShortcutRegisterFailed'), 5000, { important: true });
        }
      }).catch((err) => {
        console.warn('updateGlobalShortcut failed:', err);
      });
    }
    syncQuickCaptureShortcut(prevQuickCapture);
  };

  // The quick-capture hotkey is registered with the OS (Windows), so a changed binding is handed to the
  // backend; if the OS refuses it (another program already owns the combination) the previous binding is
  // restored. An empty string means "no global hotkey", and only a missing value means the default.
  function quickCaptureShortcutOf(shortcuts) {
    const v = shortcuts && shortcuts.quickCapture;
    return typeof v === 'string' ? v : (DEFAULT_SHORTCUTS.quickCapture || '');
  }

  function syncQuickCaptureShortcut(prev) {
    if (!(window.backend && window.backend.updateQuickCaptureShortcut)) return;
    const cur = quickCaptureShortcutOf(config.shortcuts);
    if (cur === prev) return;
    Promise.resolve(window.backend.updateQuickCaptureShortcut(cur)).then((ok) => {
      if (ok === false) {
        if (config.shortcuts) config.shortcuts.quickCapture = prev;
        clearShortcutParseCache();
        renderShortcutsTable();
        updateShortcutLabels();
        savePersistentConfig().catch(() => {});
        showMessage(t('globalShortcutRegisterFailed'), 5000, { important: true });
      }
    }).catch((err) => {
      console.warn('updateQuickCaptureShortcut failed:', err);
    });
  }

  // Settings Export/Import (ConfigPack) removed for syki.

  // Resolves true when config.json took the config (or there is no backend to write to), false when it did not. A failure is
  // said here, in the status bar, every time - not only in the console - so no caller has to remember to (and none can show a
  // "saved" that is not true). It never rejects.
  async function savePersistentConfig() {
    try {
      // The copy kept in this WebView's storage has no API keys or tokens: config.json (through
      // window.backend below, and read back by syncBackendConfig) is the only place they live.
      if (window.SecretStrip) window.SecretStrip.saveLocalCopy(localStorage, config);
    } catch (e) {}

    if (window.backend && window.backend.saveConfig) {
      // The keys are not in the local copy any more: when config.json could not be read at start-up, this page
      // does not have them, and writing the config now would blank them in the file. Nothing is saved until the
      // page is reloaded with a readable config.json.
      if (backendConfigLoadFailed) {
        showMessage(t('configNotSavedUnreadable'), 8000, { important: true });
        return false;
      }
      try {
        await window.backend.saveConfig(JSON.stringify(config));
      } catch (e) {
        console.warn('Failed to save config to local file:', e);
        // Go words its error in Japanese ("<sentence>: open C:\...\config.json: Access is denied."): keep what the system said, so the
        // English toast does not carry a Japanese sentence.
        const why = String((e && e.message) || e || '').replace(/\s+/g, ' ').replace(/^[^:]*[\u3040-\u30ff\u4e00-\u9fff][^:]*:\s*/, '').trim();
        showMessage(t('configSaveFailed', { err: (why.length > 120 ? why.slice(0, 120) + '…' : why) || t('configSaveFailedUnknown') }), 9000, { important: true });
        return false;
      }
    }
    return true;
  }

  // Set when the backend's config.json could not be read at start-up (see syncBackendConfig).
  let backendConfigLoadFailed = false;

  // config.appearance from a saved config (the local copy or config.json): kept as an object with the keys it has, none dropped,
  // so a key a later version adds survives this version's save. A value that is not an object (or an absent one) leaves the current.
  function loadAppearanceGroup(saved) {
    const v = saved && saved.appearance;
    if (v && typeof v === 'object' && !Array.isArray(v)) config.appearance = Object.assign({}, v);
  }

  // Load Saved Config from local storage & backend RPC
  function loadLocalConfigSync() {
    try {
      const saved = localStorage.getItem('syki_config_v1') || localStorage.getItem('md_notepad_config_v3');
      if (saved) {
        hasSavedConfig = true;
        const parsed = JSON.parse(saved);
        if (parsed.text) Object.assign(config.text, parsed.text);
        if (parsed.textFast) {
          if (!config.textFast) config.textFast = {};
          Object.assign(config.textFast, parsed.textFast);
        }
        if (parsed.textThinking) {
          if (!config.textThinking) config.textThinking = {};
          Object.assign(config.textThinking, parsed.textThinking);
        }
        if (parsed.autocomplete) Object.assign(config.autocomplete, parsed.autocomplete);
        if (parsed.vision) Object.assign(config.vision, parsed.vision);
        if (parsed.voice) Object.assign(config.voice, parsed.voice);
        if (parsed.cli) {
          if (!config.cli) config.cli = {};
          Object.assign(config.cli, parsed.cli);
        }
        if (parsed.image) {
          if (!config.image) config.image = {};
          Object.assign(config.image, parsed.image);
        }
        if (parsed.scraps) {
          if (!config.scraps) config.scraps = {};
          Object.assign(config.scraps, parsed.scraps);
        }
        if (parsed.action) {
          if (!config.action) config.action = {};
          Object.assign(config.action, parsed.action);
        }
        // The look, accent and editor font (js/appearance.js). A group that is not read here is lost with the next save, which writes
        // the whole config back (the same trap as config.semantic): so it is copied as it is, keys this version does not know included.
        loadAppearanceGroup(parsed);
        if (parsed.general) Object.assign(config.general, parsed.general);
        if (parsed.general && parsed.general.imeGuardian !== undefined) hasPersistedImeGuardianSetting = true;
        if (parsed.shortcuts) config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS, usableShortcuts(parsed.shortcuts));
        migrateInsertLineShortcuts();
        migrateZenShortcut(false);
        migrateAskShortcuts(false);
        // No toast here: this runs synchronously before the UI has painted.
        // The authoritative backend load below (syncBackendConfig) re-runs this
        // migration and shows the toast if anything actually fell back.
        migrateMacShortcuts(false);
        migrateFullscreenShortcut();
        migrateImeHelpers(false);
      }
    } catch (e) {}
    applyCalmToolbarForNewProfile();
    applyTheme();
    if (typeof window !== 'undefined') window.__sykiApplyLangRan = false;
    applyLanguage({ deferHiddenModals: true });
    applyChromeLayout(); // synchronous, before the first paint: no flash of hidden icons
  }

  // The scrap settings that only the older flat keys of config.json decide (scrap_dir, git_sync_enabled, ...), as `scraps.*` names.
  // The backend reads both forms (parseScrapConfig in app_scrap.go) and the nested `scraps` object wins, but only with a usable value
  // (not "", not 0); the page used to read only the nested one, so Settings showed the defaults and the next Save wrote them over the
  // person's own folder (and switched Git sync back on).
  function legacyScrapSettings(fileConfig) {
    const out = {};
    if (!fileConfig || typeof fileConfig !== 'object') return out;
    const nested = fileConfig.scraps && typeof fileConfig.scraps === 'object' ? fileConfig.scraps : {};
    const usable = (v, kind) => (kind === 'bool' ? typeof v === 'boolean' : kind === 'str' ? typeof v === 'string' && v !== '' : typeof v === 'number' && v > 0);
    [['scrap_dir', 'scrapDir', 'str'], ['max_pipe_size_mb', 'maxPipeSizeMB', 'num']].forEach(([flat, name, kind]) => {
      if (usable(fileConfig[flat], kind) && !usable(nested[name], kind)) out[name] = fileConfig[flat];
    });
    return out;
  }

  // Resolves to true / false: config.json exists / does not (first_run.js needs a definite false), or null when that could not be told.
  async function syncBackendConfig() {
    let configFileFound = null;
    if (window.backend && window.backend.getConfig) {
      try {
        const pendingCfg = window.backend.__preloadedConfig;
        window.backend.__preloadedConfig = null;
        const fileConfigStr = await (pendingCfg || window.backend.getConfig());
        configFileFound = !!(fileConfigStr && String(fileConfigStr).trim());
        if (fileConfigStr) {
          const fileConfig = JSON.parse(fileConfigStr);
          if (fileConfig.text) Object.assign(config.text, fileConfig.text);
          if (fileConfig.textFast) {
            if (!config.textFast) config.textFast = {};
            Object.assign(config.textFast, fileConfig.textFast);
          }
          if (fileConfig.textThinking) {
            if (!config.textThinking) config.textThinking = {};
            Object.assign(config.textThinking, fileConfig.textThinking);
          }
          if (fileConfig.autocomplete) Object.assign(config.autocomplete, fileConfig.autocomplete);
          if (fileConfig.vision) Object.assign(config.vision, fileConfig.vision);
          if (fileConfig.voice) Object.assign(config.voice, fileConfig.voice);
          if (fileConfig.cli) {
            if (!config.cli) config.cli = {};
            Object.assign(config.cli, fileConfig.cli);
          }
          if (fileConfig.image) {
            if (!config.image) config.image = {};
            Object.assign(config.image, fileConfig.image);
          }
          const flatScraps = legacyScrapSettings(fileConfig);
          if (fileConfig.scraps || Object.keys(flatScraps).length) {
            if (!config.scraps) config.scraps = {};
            Object.assign(config.scraps, fileConfig.scraps || {}, flatScraps);
          }
          // The semantic index's settings have no screen yet. They are kept exactly as the file has them: the notes search reads
          // config.semantic.enabled to offer "Meaning", and this page rewrites the whole file on a save, so a group it did not
          // read here would be lost then. (The local copy blanks the keys inside it like those of every other group.)
          if (fileConfig.semantic && typeof fileConfig.semantic === 'object' && !Array.isArray(fileConfig.semantic)) {
            config.semantic = fileConfig.semantic;
          }
          if (fileConfig.action) {
            if (!config.action) config.action = {};
            Object.assign(config.action, fileConfig.action);
          }
          // Remember what the (already applied) local config produced so the
          // whole-DOM i18n / theme passes are not repeated for no reason.
          const prevAppearance = appearanceSignature();
          const prevLang = (config.general && config.general.language) || 'en';
          loadAppearanceGroup(fileConfig); // the file is the authority, as for every other group

          if (fileConfig.general) Object.assign(config.general, fileConfig.general);
          if (fileConfig.general && fileConfig.general.imeGuardian !== undefined) hasPersistedImeGuardianSetting = true;
          hasSavedConfig = true;
          if (calmToolbarApplied) {
            // The page's own storage was empty but config.json is there (a reinstall, a cleared WebView profile): its layout wins, and a
            // config from before layouts were saved means "show everything".
            calmToolbarApplied = false;
            const savedLayout = fileConfig.general && fileConfig.general.toolbarLayout;
            if (!savedLayout || typeof savedLayout !== 'object') config.general.toolbarLayout = { order: [], hidden: [] };
            const savedContextLayout = fileConfig.general && fileConfig.general.contextMenuLayout;
            if (!savedContextLayout || typeof savedContextLayout !== 'object') config.general.contextMenuLayout = { order: [], hidden: [] };
          }
          if (fileConfig.shortcuts) config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS, config.shortcuts, usableShortcuts(fileConfig.shortcuts));
          migrateInsertLineShortcuts();
          migrateZenShortcut(true);
          migrateAskShortcuts(true);
          // Authoritative config load: this is the one place the migration is
          // allowed to toast the user, since the UI has already painted by now.
          migrateMacShortcuts(true);
          migrateFullscreenShortcut();
          migrateImeHelpers(true);
          // The backend-reported config is authoritative for whether this is a
          // genuinely new install; re-apply the IME Guardian capability default
          // now that we know for sure.
          applyImeGuardianCapabilityDefault();
          if (appearanceSignature() !== prevAppearance) {
            applyTheme();
          }
          if (((config.general && config.general.language) || 'en') !== prevLang) {
            applyLanguage();
          }
          applyChromeLayout(); // a no-op unless the backend copy differs from what is applied
          updateShortcutLabels();
          updateActionStatus();
          renderPiiStatus();
          renderAutosaveStatus();
          renderImeStatus();
          if (shortcutMigrationDirty) {
            shortcutMigrationDirty = false;
            savePersistentConfig();
          }
        }
      } catch (e) {
        backendConfigLoadFailed = true;
        configFileFound = null;
        console.warn('Failed to load persistent config from backend:', e);
        // Say it now, not at the first Save: the theme, the language and every key in config.json are missing from this page.
        showMessage(t('configNotSavedUnreadable'), 8000, { important: true });
      }
    }
    return configFileFound;
  }

  // Fetches OS capabilities from the backend (window.backend.getPlatformCapabilities()
  // -> Promise<{os, nativeImeSwitch, tray, globalHotkey}>), if that bound helper
  // exists at all (older backend builds won't have it). Best-effort: absence or
  // rejection just keeps the conservative "everything supported" defaults above,
  // so behavior is unchanged on any platform/build that predates this.
  async function loadPlatformCapabilities() {
    if (!(window.backend && window.backend.getPlatformCapabilities)) return;
    try {
      const caps = await window.backend.getPlatformCapabilities();
      if (caps && typeof caps === 'object') {
        platformCapabilities = Object.assign({}, platformCapabilities, caps);
      }
    } catch (e) {
      console.warn('Failed to fetch platform capabilities:', e);
    }
    applyImeGuardianCapabilityDefault();
    applyTrayCapabilityUI();
  }

  // On an OS that can't switch the input source automatically (nativeImeSwitch
  // === false), the IME Guardian's romaji->kana text conversion has no OS-level
  // follow-up, which produces mixed kana/latin text. New configs (nothing
  // persisted yet) default the feature OFF there instead of ON; a user who
  // explicitly turns it on (or whose config already had an explicit value,
  // persisted or imported) keeps that choice. Only ever called from the
  // startup config-load paths — NOT from openSettings() — so it can never
  // clobber a checkbox the user just toggled on in an still-open dialog.
  function applyImeGuardianCapabilityDefault() {
    if (!hasPersistedImeGuardianSetting) {
      if (platformCapabilities.nativeImeSwitch === false) {
        config.general.imeGuardian = false;
      } else if (config.general && config.general.language === 'ja') {
        config.general.imeGuardian = true;
      }
    }
    updateImeGuardianCapabilityHint();
  }

  // Just the persistent hint's visibility — safe to call anytime, including
  // every time the Settings dialog opens (unlike applyImeGuardianCapabilityDefault(),
  // this never touches config.general.imeGuardian itself).
  function updateImeGuardianCapabilityHint() {
    const hintEl = document.getElementById('ime-guardian-os-hint');
    if (hintEl) {
      hintEl.classList.toggle('hidden', platformCapabilities.nativeImeSwitch !== false);
    }
  }

  // "Keep resident in background/tray on close" only means anything where a
  // tray icon exists to be resident in. When the backend reports tray === false
  // the setting is disabled with an explanatory hint rather than relabeled to
  // Dock wording, because (as of this build) window_darwin.go doesn't wire this
  // option to anything on macOS at all — relabeling it would imply a working
  // "resident in Dock" behavior that doesn't exist yet.
  function applyTrayCapabilityUI() {
    const checkbox = document.getElementById('cfg-tray-resident');
    const hintEl = document.getElementById('tray-resident-os-hint');
    const unsupported = platformCapabilities.tray === false;
    if (checkbox) checkbox.disabled = unsupported;
    if (hintEl) hintEl.classList.toggle('hidden', !unsupported);
  }

  // Session Management (Unsaved documents & Tabs Persistence)
  let sessionSaveTimer = null;
  // Per-tab JSON fragment cache used by getSessionDataJson: when none of the fields
  // that go into a tab's session entry changed since the last save, its previous
  // JSON fragment is reused instead of being re-escaped by JSON.stringify. This
  // matters because `content` can be tens of MB for a huge note, and otherwise every
  // debounced save (triggered by typing in ANY tab) re-stringifies every open tab.
  const sessionTabFragmentCache = new WeakMap();

  function syncActiveEditorsIntoTabs() {
    const primaryTab = getTab(activeTabId);
    if (primaryTab && editorEl) {
      primaryTab.content = editorEl.value;
      primaryTab.cursorPos = editorEl.selectionStart;
    }
    if (isSplitMode && secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
      const secTab = getTab(secondaryTabId);
      if (secTab) {
        secTab.content = editorSecondary.value;
        secTab.cursorPos = editorSecondary.selectionStart;
      }
    }
  }

  function getSessionData() {
    syncActiveEditorsIntoTabs();
    return {
      activeTabId: activeTabId,
      tabCounter: tabCounter,
      isSplitMode: !!isSplitMode,
      secondaryTabId: secondaryTabId || null,
      secondaryViewMode: secondaryViewMode || 'editor',
      activePane: activePane || 'primary',
      isPreviewMode: !!isPreviewMode,
      tabs: tabs.map(t => ({
        id: t.id,
        title: t.title,
        path: t.path,
        content: persistedContent(t),
        isDirty: t.isDirty,
        encoding: t.encoding,
        cursorPos: t.cursorPos,
        diskSig: t.diskSig,
        eol: t.eol
      }))
    };
  }

  // JSON fragment for one tab's session entry (same shape/key order as the object
  // literal in getSessionData's tabs.map above), reusing the previous serialization
  // when id/title/path/content/isDirty/encoding/cursorPos are all unchanged. An
  // unchanged `content` compares equal by reference in O(1); a changed-but-equal
  // string still costs an O(n) comparison here, but that is cheaper than the
  // O(n) escaping scan JSON.stringify would do anyway, so this is never a loss.
  function sessionTabFragment(t) {
    // what belongs on disk: a request still waiting for its answer has not changed the person's note (see persistedContent)
    const content = persistedContent(t);
    const cached = sessionTabFragmentCache.get(t);
    if (
      cached &&
      cached.id === t.id &&
      cached.title === t.title &&
      cached.path === t.path &&
      cached.content === content &&
      cached.isDirty === t.isDirty &&
      cached.encoding === t.encoding &&
      cached.cursorPos === t.cursorPos &&
      cached.diskSig === t.diskSig &&
      cached.eol === t.eol
    ) {
      return cached.json;
    }
    const json = JSON.stringify({
      id: t.id,
      title: t.title,
      path: t.path,
      content: content,
      isDirty: t.isDirty,
      encoding: t.encoding,
      cursorPos: t.cursorPos,
      diskSig: t.diskSig,
      eol: t.eol
    });
    sessionTabFragmentCache.set(t, {
      id: t.id,
      title: t.title,
      path: t.path,
      content: content,
      isDirty: t.isDirty,
      encoding: t.encoding,
      cursorPos: t.cursorPos,
      diskSig: t.diskSig,
      eol: t.eol,
      json: json
    });
    return json;
  }

  // Byte-identical to JSON.stringify(getSessionData()), built by splicing per-tab
  // fragments (see sessionTabFragment) into the small "head" object's JSON instead
  // of re-stringifying every open tab's full content on every save.
  function getSessionDataJson() {
    syncActiveEditorsIntoTabs();
    const head = JSON.stringify({
      activeTabId: activeTabId,
      tabCounter: tabCounter,
      isSplitMode: !!isSplitMode,
      secondaryTabId: secondaryTabId || null,
      secondaryViewMode: secondaryViewMode || 'editor',
      activePane: activePane || 'primary',
      isPreviewMode: !!isPreviewMode
    });
    const tabsJson = '[' + tabs.map(sessionTabFragment).join(',') + ']';
    if (head === '{}') return '{"tabs":' + tabsJson + '}';
    return head.slice(0, -1) + ',"tabs":' + tabsJson + '}';
  }

  let sessionSaveAskedAt = 0; // when the session was first asked to be saved since it last was
  function saveSessionDebounced() {
    clearTimeout(sessionSaveTimer);
    // 0.5 s after the last change, but never later than 5 s after the first one: with keystrokes closer together than 0.5 s a plain
    // debounce writes nothing while the person types, and a crash loses all of it.
    const now = Date.now();
    if (!sessionSaveAskedAt) sessionSaveAskedAt = now;
    const delay = Math.max(0, Math.min(500, 5000 - (now - sessionSaveAskedAt)));
    sessionSaveTimer = setTimeout(() => {
      sessionSaveAskedAt = 0;
      savePersistentSession();
    }, delay);
  }

  async function savePersistentSession() {
    if (isSecondaryWindow || config.general.restoreSession === false) return;
    const jsonStr = getSessionDataJson();

    try {
      localStorage.setItem('syki_session_v1', jsonStr);
    } catch (e) {}

    if (window.backend && window.backend.saveSession) {
      try {
        await window.backend.saveSession(jsonStr);
      } catch (e) {
        console.warn('Failed to save session to backend:', e);
      }
    }
  }

  // The tabs of a saved session, made safe to use. session.json / localStorage are read back after a downgrade, a hand edit or a
  // damaged write, and one malformed element must not stop the start or take another note's place. An element that is not an
  // object is dropped; every field gets the type the rest of the app relies on (a tab without `content` used to show the text
  // "undefined"); an id that is missing, or already used by an earlier tab, is replaced by a fresh one so the tabs stay distinct;
  // isDirty stays only when it is literally true, diskSig / eol only when they are strings.
  function normalizeSessionTabs(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    raw.forEach((r) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return;
      let id = typeof r.id === 'string' ? r.id : (typeof r.id === 'number' && isFinite(r.id) ? String(r.id) : '');
      while (!id || seen.has(id)) id = genReqId('tab_');
      seen.add(id);
      const path = typeof r.path === 'string' ? r.path : '';
      const content = typeof r.content === 'string' ? r.content : '';
      const tab = {
        id: id,
        title: (typeof r.title === 'string' && r.title) || path.split(/[\\/]/).pop() || `${t('untitled')}.md`,
        path: path,
        content: content,
        isDirty: r.isDirty === true,
        encoding: (typeof r.encoding === 'string' && r.encoding) || 'UTF-8',
        cursorPos: Number.isFinite(r.cursorPos) ? Math.min(Math.max(0, Math.floor(r.cursorPos)), content.length) : content.length
      };
      if (typeof r.diskSig === 'string') tab.diskSig = r.diskSig;
      if (typeof r.eol === 'string') tab.eol = r.eol;
      if (r.isAutoTitle === true) tab.isAutoTitle = true; // written by older versions; the current session format leaves it out
      out.push(tab);
    });
    return out;
  }

  function restoreSessionFromData(sessionData) {
    const restoredTabs = sessionData ? normalizeSessionTabs(sessionData.tabs) : [];
    if (restoredTabs.length > 0) {
      tabs = restoredTabs;
      tabCounter = Number.isInteger(sessionData.tabCounter) && sessionData.tabCounter > 0 ? sessionData.tabCounter : tabs.length + 1;
      const asId = (id) => (id == null ? '' : String(id));
      const targetTabId = tabs.some(t => t.id === asId(sessionData.activeTabId))
        ? asId(sessionData.activeTabId)
        : tabs[0].id;
      selectTab(targetTabId);

      // Restore layout & split mode state
      if (sessionData.isSplitMode) {
        const secTabId = (sessionData.secondaryTabId != null && tabs.some(t => t.id === asId(sessionData.secondaryTabId)))
          ? asId(sessionData.secondaryTabId)
          : (tabs.find(t => t.id !== targetTabId)?.id || targetTabId);

        if (sessionData.secondaryViewMode === 'preview') {
          openPreviewToSide(secTabId);
        } else {
          openSplitEditor(secTabId);
        }
        if (sessionData.activePane === 'secondary') {
          activePane = 'secondary';
          updatePaneFocusClasses();
        }
      } else {
        if (isSplitMode) {
          closeSecondaryPane();
        }
        if (sessionData.isPreviewMode && !isPreviewMode) {
          togglePreview();
        }
      }
      return true;
    }
    return false;
  }

  let lastRestoredSessionRaw = '';

  function isEquivalentSession(dataA, dataB) {
    if (!dataA || !dataB) return false;
    try {
      const a = typeof dataA === 'string' ? JSON.parse(dataA) : dataA;
      const b = typeof dataB === 'string' ? JSON.parse(dataB) : dataB;
      if (!a.tabs || !b.tabs || a.tabs.length !== b.tabs.length) return false;
      if (String(a.activeTabId || '') !== String(b.activeTabId || '')) return false;
      for (let i = 0; i < a.tabs.length; i++) {
        if (a.tabs[i].id !== b.tabs[i].id || a.tabs[i].content !== b.tabs[i].content || a.tabs[i].path !== b.tabs[i].path) {
          return false;
        }
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function loadLocalSessionSync() {
    if (isSecondaryWindow) return false;
    try {
      const str = localStorage.getItem('syki_session_v1') || localStorage.getItem('md_notepad_session_v1');
      if (str) {
        const ok = restoreSessionFromData(JSON.parse(str));
        if (ok) lastRestoredSessionRaw = str;
        return ok;
      }
    } catch (e) {}
    return false;
  }

  // Save session on window close or tab visibility change
  window.addEventListener('beforeunload', () => {
    if (!isSecondaryWindow && config.general.restoreSession !== false) {
      const jsonStr = getSessionDataJson();
      try {
        localStorage.setItem('syki_session_v1', jsonStr);
      } catch (e) {}
      if (window.backend && window.backend.saveSessionSync) {
        window.backend.saveSessionSync(jsonStr);
      } else if (window.backend && window.backend.saveSession) {
        window.backend.saveSession(jsonStr);
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      savePersistentSession();
    }
  });

  // Intercept window drag and drop to prevent default WebView2 file navigation and open files as tabs
  // Which editor pane (if any) a window-level drag event is currently over: e.target is the
  // element directly under the pointer, and for a drag inside the editor that is the textarea
  // itself (a drag anywhere else - the tab bar, the header - falls through to the old
  // "open as a new tab" behavior).
  function editorUnderPointer(e) {
    if (e.target === editorEl) return editorEl;
    if (editorSecondary && e.target === editorSecondary) return editorSecondary;
    return null;
  }

  // The editor a dropped file's link goes into: the one in the pane being worked in (the second pane only when it shows text).
  function dropLinkEditor() {
    if (isSplitMode && activePane === 'secondary' && editorSecondary && secondaryViewMode === 'editor') return editorSecondary;
    return editorEl;
  }

  // The two places a dragged file can go, drawn over the window while it is dragged (js/drop_zones.js): open, and insert a link.
  let dropZonesInstance = null;
  function getDropZones() {
    if (!dropZonesInstance && window.DropZones) {
      dropZonesInstance = window.DropZones.create({
        document: document,
        tr: (key, params) => t(key, params),
        canLink: () => { const ed = dropLinkEditor(); return !!(ed && ed.offsetParent !== null); }
      });
    }
    return dropZonesInstance;
  }

  window.addEventListener('dragover', (e) => {
    if (!window.DropZones) {
      ensureFeature('editorTools').catch(() => {});
    }
    const dz = getDropZones();
    if (dz && window.DropZones.hasFiles(e.dataTransfer)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      dz.onDragOver(e);
      return;
    }
    const editor = editorUnderPointer(e);
    if (editor && window.FileAnchor && window.FileAnchor.handleDragOver(e, editor)) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  });

  window.addEventListener('dragleave', (e) => {
    if (window.FileAnchor) window.FileAnchor.handleDragLeave(e);
  });
  window.addEventListener('dragend', (e) => {
    if (window.FileAnchor) window.FileAnchor.handleDragLeave(e);
    const dz = getDropZones();
    if (dz) dz.hide();
  });

  // A file dropped on the tab bar or the header opens as a note only when it is text: a picture, a PDF or an archive became a tab of
  // garbage characters (and saving it wrote a broken .md). A picture type says so at once; for the rest the first 8 KB decide: text has
  // no NUL byte, and nearly every binary format has one in its header (a UTF-16 file starts with its byte order mark and is let through).
  async function looksLikeTextFile(file) {
    if (/^(image|audio|video)\//.test(file.type || '')) return false;
    try {
      const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
      if ((head[0] === 0xFF && head[1] === 0xFE) || (head[0] === 0xFE && head[1] === 0xFF)) return true;
      for (let i = 0; i < head.length; i++) if (head[i] === 0) return false;
    } catch (err) { /* not readable this way: the read below reports it */ }
    return true;
  }

  // The folder-less File of a drop -> the path of the file on disk, or ''. A path the page already has (file.path) is used as it is.
  async function resolveDroppedFilePath(file) {
    if (file.path) return file.path;
    if (!window.backend || !window.backend.resolveDroppedFile || !window.backend.readFileByPath) return '';
    const dirs = [];
    if (typeof workspaceRootPath === 'string' && workspaceRootPath) dirs.push(workspaceRootPath);
    tabs.forEach((tb) => { if (tb.path) dirs.push(tb.path.replace(/[\\/][^\\/]*$/, '')); });
    try {
      return (await window.backend.resolveDroppedFile(file.name, file.size, file.lastModified, Array.from(new Set(dirs)).join('\n'))) || '';
    } catch (err) {
      console.warn('Could not look for the dropped file on disk:', err);
      return '';
    }
  }

  // An image or a recording dropped to be opened is read by the vision / voice service (the settings of Mobile Drop and voice input) and
  // becomes a new note of its text, without a dialog. '' for anything else. A file that came with no type is told by its extension.
  const DROP_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
  const DROP_CONFIRM_FILES = 5; // this many files or more dropped at once ask before anything happens
  function droppedMediaKind(file) {
    const ext = (/\.([A-Za-z0-9]+)$/.exec(file.name || "") || [])[1];
    const e = ext ? ext.toLowerCase() : "";
    if (/^(png|jpe?g|webp|gif|heic|heif|bmp)$/.test(e)) return "image";
    if (/^(mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/.test(e)) return "audio";
    const type = String(file.type || "").toLowerCase();
    if (type === "image/svg+xml") return "";
    if (type.startsWith("image/")) return "image";
    if (type.startsWith("audio/")) return "audio";
    return "";
  }

  function fileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error || new Error('read failed'));
      reader.onload = () => {
        const s = String(reader.result || '');
        resolve(s.slice(s.indexOf(',') + 1));
      };
      reader.readAsDataURL(file);
    });
  }

  // Images and recordings dropped to be opened are read in parallel (a few at a time) and become ONE note: a section for each file in the
  // order they were dropped (a single file makes a note of its text alone). The note is named after the first file, and autosave then
  // gives it a file in the folder for new notes.
  const DROP_MEDIA_PARALLEL = 3; // the same bound as Mobile Drop: a dozen photos do not hit the vision / voice service all at once
  const DROP_MEDIA_WAIT_MS = 10 * 60 * 1000;
  const droppedMediaPending = new Map();

  // One file through the backend: resolves to { text }, { error } or { canceled }; never rejects. batch ({ canceled, ids }) is the drop it
  // belongs to: once it is cancelled a file that has not been sent is not sent, and one that is out has its answer thrown away.
  async function readDroppedMedia(file, kind, batch) {
    const id = genReqId('dropmedia_');
    const answered = new Promise((resolve) => {
      const timer = setTimeout(() => { droppedMediaPending.delete(id); resolve({ error: t('dropMediaTimeout') }); }, DROP_MEDIA_WAIT_MS);
      droppedMediaPending.set(id, (r) => { clearTimeout(timer); resolve(r); });
    });
    if (batch) batch.ids.add(id);
    try {
      const data = await fileAsBase64(file);
      if (batch && batch.canceled) { droppedMediaPending.delete(id); return { canceled: true }; }
      const voiceJSON = window.VoiceInput && window.VoiceInput.configJSON ? window.VoiceInput.configJSON(config, { timeout: 0, profile: 'realtime' }) : '{}'; // a dropped audio file is the realtime profile
      await window.backend.processDroppedMedia(id, file.name, file.type || '', data, JSON.stringify(config.vision || {}), voiceJSON);
    } catch (err) {
      droppedMediaPending.delete(id);
      return { error: goErr((err && err.message) || err) };
    }
    return answered;
  }

  // The answer of ProcessDroppedMedia (the backend calls this when a file has been read).
  window.__onDroppedMedia = function (reqId, text, err) {
    const settle = droppedMediaPending.get(reqId);
    if (!settle) return;
    droppedMediaPending.delete(reqId);
    settle(err ? { error: goErr(err) } : { text: String(text || '') });
  };

  // items: [{ file, kind }] in the order dropped.
  async function openDroppedMediaBatch(items) {
    if (!window.backend || !window.backend.processDroppedMedia) {
      items.forEach((it) => showMessage(t('dropNotTextFile', { name: it.file.name }), 4000));
      return;
    }
    const readable = items.filter((it) => {
      if (it.file.size > DROP_MEDIA_MAX_BYTES) {
        showMessage(t('dropMediaTooLarge', { name: it.file.name }), 5000, { important: true });
        return false;
      }
      return true;
    });
    if (readable.length === 0) return;
    showMessage(readable.length === 1
      ? t(readable[0].kind === 'audio' ? 'dropMediaWorkingAudio' : 'dropMediaWorkingImage', { name: readable[0].file.name })
      : t('dropMediaWorkingMany', { n: readable.length }), 4000);

    // The drop is one entry of the task panel, with a cancel: it stops the files not yet sent, throws away the answers of those that are
    // out (the request itself cannot be aborted on the Go side), and no note is made.
    const batch = { canceled: false, ids: new Set() };
    const taskId = genReqId('dropbatch_');
    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: taskId,
        type: 'llm',
        agent: 'LLM',
        instruction: readable.length === 1 ? readable[0].file.name : t('dropMediaWorkingMany', { n: readable.length }),
        onCancel: () => {
          batch.canceled = true;
          batch.ids.forEach((id) => {
            const settle = droppedMediaPending.get(id);
            droppedMediaPending.delete(id);
            if (settle) settle({ canceled: true });
          });
          showMessage(t('llmTaskCanceled'), 2500);
        }
      });
    }
    const endTask = (status) => { if (window.TaskManager && window.TaskManager.updateTask) window.TaskManager.updateTask(taskId, { status: status }); };

    // A few at a time, each worker taking the next file; the results keep the order of the drop.
    const results = new Array(readable.length);
    let next = 0;
    const worker = async () => {
      while (next < readable.length && !batch.canceled) {
        const i = next++;
        results[i] = await readDroppedMedia(readable[i].file, readable[i].kind, batch);
      }
    };
    await Promise.all(Array.from({ length: Math.min(DROP_MEDIA_PARALLEL, readable.length) }, worker));
    if (batch.canceled) return; // cancelled in the task panel (the panel has already marked the entry): no note

    const sections = [];
    let failed = 0;
    readable.forEach((it, i) => {
      const r = results[i] || { error: '' };
      if (r.error) {
        failed++;
        showMessage(t('dropMediaFailed', { name: it.file.name, err: r.error }), 6000, { important: true });
      }
      const body = r.error ? '> ' + t('dropMediaItemFailed', { err: r.error }) : r.text.replace(/\s+$/, '');
      sections.push(readable.length === 1 ? body : '## ' + it.file.name + '\n\n' + body);
    });
    if (failed === readable.length) { endTask('failed'); return; } // nothing was read: no note, the messages above say why
    endTask('completed');

    const first = readable[0].file.name.replace(/\.[^.]+$/, '');
    const title = (readable.length === 1 ? first : t('dropMediaBatchTitle', { first: first, n: readable.length - 1 })) + '.md';
    const tab = createTab(title, sections.join('\n\n') + '\n');
    tab.isAutoTitle = false;
    tab.isDirty = true;
    armAutoSave(tab);
    renderTabs();
    showMessage(readable.length === 1 ? t('dropMediaDone', { name: readable[0].file.name }) : t('dropMediaDoneMany', { n: readable.length - failed }), 3000);
  }

  window.addEventListener('drop', async (e) => {
    // The zone the file was dropped on, when the zones were shown ('link' | 'open'); without them the old rule: on the text it is a
    // link, anywhere else the file opens.
    const dz = getDropZones();
    const zone = dz ? dz.zoneOf(e) : '';
    if (dz) dz.hide();
    const editor = zone === 'link' ? dropLinkEditor() : (zone === 'open' ? null : editorUnderPointer(e));
    // The files are taken now: a drop's data cannot be read after the first await.
    const dropped = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    // preventDefault() must run synchronously, before any await below - otherwise the
    // browser's own "navigate to the dropped file" default can win the race.
    e.preventDefault();
    e.stopPropagation();

    // Many files at once: ask before opening or linking all of them.
    if (dropped.length >= DROP_CONFIRM_FILES) {
      const ok = await customConfirm(t(editor ? 'dropManyLinkConfirm' : 'dropManyOpenConfirm', { n: dropped.length }),
        { okLabel: t(editor ? 'dropManyLinkOk' : 'dropManyOpenOk') });
      if (!ok) return;
    }

    if (editor && window.FileAnchor) {
      const handled = await window.FileAnchor.handleDrop(dropped.length > 0 ? { dataTransfer: { types: ['Files'], files: dropped }, preventDefault() {} } : e, editor);
      if (handled) return;
    }

    if (dropped.length > 0) {
      const mediaBatch = []; // the images and recordings of this drop: one note, read in parallel (openDroppedMediaBatch)
      for (const file of dropped) {
        try {
          const mediaKind = droppedMediaKind(file);
          if (mediaKind) {
            mediaBatch.push({ file: file, kind: mediaKind });
            continue;
          }
          if (!(await looksLikeTextFile(file))) {
            showMessage(t('dropNotTextFile', { name: file.name }), 4000);
            continue;
          }
          // The webview gives a dropped file no path, and a note without a file asks "Save as" on every save. The file it came from
          // is looked for by name, size and modification time (app_drop.go); when it is found the note is that file (read the way
          // Open reads it, so a Shift_JIS file is not garbled) and Ctrl+S overwrites it. Not found, or two copies that fit: a new note.
          const linked = await resolveDroppedFilePath(file);
          if (linked) {
            const res = await window.backend.readFileByPath(linked).catch(() => null);
            if (res && typeof res.content === 'string') {
              createTab(res.title || file.name, res.content, res.path || linked, res.encoding);
              continue;
            }
          }
          const text = await file.text();
          createTab(file.name, text, file.path || '');
        } catch (err) {
          console.warn('Failed to read dropped file:', err);
        }
      }
      if (mediaBatch.length > 0) openDroppedMediaBatch(mediaBatch); // in the background: the text files above are already open
    }
  });

  // The very first start only (first_run.js; docs/design/first-run.md, UX review A1). Once the backend has said there is no config.json,
  // the first note is still empty, and there is no session, workspace folder or start-up file, that note becomes an editable Welcome
  // note and general.welcomeShown is written so it never comes back. Any later start costs one boolean test; a note the person has
  // already typed into is never replaced.
  function welcomeNoteKeys() {
    const shortcut = (action) => {
      const sc = getEffectiveShortcut(action);
      return sc ? formatShortcutForDisplay(sc) : '';
    };
    return {
      ask: shortcut('inlinePrompt'),
      palette: shortcut('quickPick'),
      settings: shortcut('openSettings'),
      search: shortcut('searchScraps'),
      preview: shortcut('togglePreview'),
      save: shortcut('saveFile'),
      scrapDir: (config.scraps && config.scraps.scrapDir) || ''
    };
  }

  // Open a fresh editable Welcome scratch tab on demand (Help menu / Command Palette).
  // Never overwrites the active tab and never modifies config.general.welcomeShown.
  async function openWelcomeNoteTab() {
    await ensureFeature('ai');
    const FR = window.FirstRun;
    if (!FR || typeof FR.welcomeNote !== 'function') return null;
    const note = FR.welcomeNote(config.general.language, welcomeNoteKeys());
    if (isPreviewMode) {
      await togglePreview();
    }
    const tab = createTab(note.title, note.content, '');
    if (tab) {
      tab.isAutoTitle = false;
      tab.isDirty = false;
      tab.cursorPos = note.cursorPos;
      const ed = editorForTab(tab.id);
      if (ed && typeof ed.setSelectionRange === 'function') {
        ed.setSelectionRange(note.cursorPos, note.cursorPos);
        ed.scrollTop = 0;
      }
      renderTabs();
    }
    return tab;
  }

  function showWelcomeOnFirstRun(signals) {
    const FR = window.FirstRun;
    // Every start after the first ends here: a config.json exists (true), or the backend could not say (null).
    if (!FR || !editorEl || !signals || signals.configFileFound !== false) return false;
    const welcomeShown = !!(config.general && config.general.welcomeShown);
    let localConfigFound = false;
    try {
      localConfigFound = !!(localStorage.getItem('syki_config_v1') || localStorage.getItem('md_notepad_config_v3'));
    } catch (e) { /* storage unavailable: the backend's answer decides */ }
    if (!FR.isFirstRun(Object.assign({ welcomeShown: welcomeShown, localConfigFound: localConfigFound }, signals))) return false;
    if (tabs.length !== 1 || !FR.isUntouchedNewTab(tabs[0], editorEl.value)) return false;

    const note = FR.welcomeNote(config.general.language, welcomeNoteKeys());
    const tab = tabs[0];
    tab.title = note.title;
    tab.isAutoTitle = false;
    tab.isDirty = false;
    tab.content = note.content;
    tab.cursorPos = note.cursorPos;
    // selectTab copies the live editor into the tab it leaves, so the editor has to hold the note first.
    editorEl.value = note.content;
    editorEl.setSelectionRange(0, 0);
    selectTab(tab.id);

    config.general.welcomeShown = true;
    try {
      // The toolbar layout in effect goes with the flag: a profile with no config file starts with the calm toolbar, and a config file
      // that has no layout would turn it into "show everything" on the next start (applyCalmToolbarForNewProfile).
      const saved = window.backend && window.backend.saveConfig ? window.backend.saveConfig(FR.welcomeConfigJson({ toolbarLayout: config.general.toolbarLayout, contextMenuLayout: config.general.contextMenuLayout })) : null;
      if (saved && typeof saved.catch === 'function') saved.catch((e) => console.warn('Failed to remember the welcome note:', e));
    } catch (e) {
      console.warn('Failed to remember the welcome note:', e);
    }
    return true;
  }

  // Draggable Sticky Note Floating Panels (GPU-accelerated smooth dragging with event delegation)
  function initDraggablePanels() {
    const PANEL_SELECTOR = [
      '#inline-prompt-bar',
      '#cli-filter-bar',
      '#quick-pick-modal .quick-pick-modal',
      '.scraps-search-dialog',
      '#tab-list-panel',
      '#settings-modal .modal-card'
    ].join(', ');

    const INTERACTIVE_SELECTOR = 'button, input, textarea, a, select, option, details, summary, .quick-pick-item';

    function getTransformXY(el) {
      const tr = (el && el.style && el.style.transform) || '';
      const match = tr.match(/translate(?:3d)?\(\s*(-?[\d.]+)px\s*,\s*(-?[\d.]+)px/);
      if (match) {
        return { x: parseFloat(match[1]) || 0, y: parseFloat(match[2]) || 0 };
      }
      return { x: 0, y: 0 };
    }

    // ダブルクリックで中央初期位置にリセット
    document.addEventListener('dblclick', (e) => {
      if (!e || !e.target || typeof e.target.closest !== 'function') return;
      if (e.target.closest(INTERACTIVE_SELECTOR)) return;
      const panel = e.target.closest(PANEL_SELECTOR);
      if (!panel || !panel.style) return;
      panel.style.transform = 'translate3d(0px, 0px, 0px)';
    });

    let currentPanel = null;
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let baseTx = 0;
    let baseTy = 0;

    document.addEventListener('pointerdown', (e) => {
      if (!e || e.button !== 0) return; // 左クリックのみ
      if (!e.target || typeof e.target.closest !== 'function') return;
      if (e.target.closest(INTERACTIVE_SELECTOR)) return;

      const panel = e.target.closest(PANEL_SELECTOR);
      if (!panel || !panel.style) return;

      // 設定モーダルはモーダルヘッダー部分のみをドラッグ対象とする
      if (panel.matches && panel.matches('#settings-modal .modal-card') && !e.target.closest('.modal-header')) return;

      // エディタの不要な blur イベント（パネル自動フェードアウトの原因）および不要なテキスト選択を抑制
      e.preventDefault();

      currentPanel = panel;
      isDragging = true;
      let hasMoved = false;
      startX = e.clientX;
      startY = e.clientY;

      const currentXY = getTransformXY(panel);
      baseTx = currentXY.x;
      baseTy = currentXY.y;

      document.body.classList.add('is-panel-dragging');

      try { e.target.setPointerCapture(e.pointerId); } catch (_) {}

      const onPointerMove = (ev) => {
        if (!isDragging || !currentPanel) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          hasMoved = true;
        }

        const newTx = Math.round(baseTx + dx);
        const newTy = Math.round(baseTy + dy);

        currentPanel.style.transform = `translate3d(${newTx}px, ${newTy}px, 0px)`;
      };

      const onPointerUp = (ev) => {
        if (!isDragging) return;
        isDragging = false;
        document.body.classList.remove('is-panel-dragging');
        if (hasMoved) {
          window.__recentlyDraggedPanel = true;
          setTimeout(() => {
            window.__recentlyDraggedPanel = false;
          }, 150);
        }
        try { ev.target.releasePointerCapture(ev.pointerId); } catch (_) {}
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
        currentPanel = null;
      };

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    });
  }

  // App Startup Entrypoint (Zero-Latency Instant Paint)
  function initApp() {
    bootInitializing = true;
    if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
      try { window.chrome.webview.postMessage({ type: '__perf_trace', phase: 'init_app_start' }); } catch (_) {}
    }
    loadLocalConfigSync();

    // 1. Instant Synchronous First Paint:
    // Restore tabs and render workspace synchronously from localStorage without waiting for IPC
    let restored = false;
    if (config.general.restoreSession !== false) {
      restored = loadLocalSessionSync();
    }
    if (!restored || tabs.length === 0) {
      createTab();
    }
    try {
      if (localStorage.getItem('syki-tabs-pinned') === '1') {
        setPinTabs(true);
      }
    } catch (_) {}
    const focusEditorAtEnd = (onlyIfIdle) => {
      if (!editorEl || isPreviewMode) return;
      if (onlyIfIdle && document.activeElement && document.activeElement !== document.body && document.activeElement !== editorEl) {
        return;
      }
      const endPos = editorEl.value.length;
      editorEl.focus();
      try {
        editorEl.setSelectionRange(endPos, endPos);
      } catch (_) {}
      if (onlyIfIdle && endPos > 0) {
        editorEl.scrollTop = editorEl.scrollHeight;
        if (lineNumbersEl) lineNumbersEl.scrollTop = editorEl.scrollTop;
      }
      const curTab = getTab(activeTabId);
      if (curTab) curTab.cursorPos = endPos;
      scheduleUpdateStatusBar();
    };
    // Replay early captured shortcuts / keystrokes while app.js was loading (0ms response)
    if (typeof window.__cleanupEarlyKey === 'function') {
      window.__cleanupEarlyKey();
    }
    if (window.__earlyPendingNewTab) {
      window.__earlyPendingNewTab = false;
      createTab();
    }
    if (window.__earlyPendingVoice) {
      window.__earlyPendingVoice = false;
      triggerVoiceToggle();
    } else if (window.__earlyKeys && window.__earlyKeys.length > 0 && editorEl) {
      const earlyChars = window.__earlyKeys.join('');
      window.__earlyKeys = [];
      insertTextWithUndo(earlyChars, editorEl);
    }
    bootInitializing = false;
    if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
      try { window.chrome.webview.postMessage({ type: '__perf_trace', phase: 'app_ready' }); } catch (_) {}
    }
    focusEditorAtEnd(false);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        focusEditorAtEnd(true);
        notifyTabOverflow();
      });
    }
    window.addEventListener('focus', () => {
      if (document.activeElement === document.body && editorEl && !isPreviewMode) {
        editorEl.focus();
      }
    });

    // Defer non-critical chrome listeners (resizers, tab dock, draggable panels, cursor aura,
    // hidden modal i18n) until after first paint, editor focus, and early key/voice replay.
    const scheduleIdleChromeInit = () => {
      initTabResizer();
      initTabDock();
      initDraggablePanels();
      initPaneResizer();
      triggerCursorAuraDebounced();
      if (deferredModalI18nPending) {
        deferredModalI18nPending = false;
        applyLanguage();
      } else if (typeof window === 'undefined' || !window.__sykiApplyLangRan) {
        updateShortcutLabels();
        updateActionStatus();
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(scheduleIdleChromeInit, 0));
    } else {
      setTimeout(scheduleIdleChromeInit, 0);
    }

    // 2. Background Asynchronous Verification & Sync:
    const runBackgroundStartupSync = () => {
      loadPlatformCapabilities();
      (async () => {
      // Check if a file path was passed via CLI argument or double-clicked from Explorer / Finder
      // The file is opened as one more tab AFTER the session, the workspace and the settings are restored (below): a start with a
      // file is still a normal start, it only adds a tab.
      const startupFilePromise = (!isSecondaryWindow && window.backend && window.backend.getStartupFile) ? Promise.resolve().then(() => window.backend.getStartupFile()) : null;
      const sessionPromise = (!isSecondaryWindow && config.general.restoreSession !== false && window.backend && window.backend.getSession) ? Promise.resolve().then(() => window.backend.getSession()) : null;
      if (window.backend && window.backend.getConfig) {
        window.backend.__preloadedConfig = Promise.resolve().then(() => window.backend.getConfig());
        window.backend.__preloadedConfig.catch(() => {});
      }
      if (sessionPromise) sessionPromise.catch(() => {});

      let startupFile = null;
      let startupError = '';
      if (startupFilePromise) {
        try {
          startupFile = await startupFilePromise;
        } catch (e) {
          console.warn('Failed to retrieve startup file:', e);
          startupError = String((e && e.message) || e || 'unknown error');
        }
      }

      // Sync session from backend file (AppData/syki-sok/session.json)
      let backendSessionFound = false;
      let sessionUnreadable = false;
      if (sessionPromise) {
        try {
          const backendSessionStr = await sessionPromise;
          if (backendSessionStr) {
            backendSessionFound = true;
            if (restored && (backendSessionStr === lastRestoredSessionRaw || isEquivalentSession(backendSessionStr, lastRestoredSessionRaw))) {
              // Local session is identical to backend file; skip redundant DOM rebuild for maximum speed
            } else {
              const sessionData = JSON.parse(backendSessionStr);
              if (sessionData && Array.isArray(sessionData.tabs) && sessionData.tabs.length > 0) {
                restoreSessionFromData(sessionData);
                lastRestoredSessionRaw = backendSessionStr;
                focusEditorAtEnd(true);
              }
            }
          }
        } catch (e) {
          console.warn('Failed to load session from backend:', e);
          // Text that is not JSON (cut off by a crash, edited by hand), as opposed to a call that failed: said below.
          if (e && e.name === 'SyntaxError') sessionUnreadable = true;
        }
      }

      // The file given on the command line / opened from Explorer or Finder. The restored tabs stay; only an untouched first note
      // (the empty note a start with no session begins with) gives way to it, so nothing anyone wrote is replaced.
      if (startupFile && startupFile.path) {
        if (isPreviewMode) {
          await togglePreview();
        }
        const first = tabs.length === 1 ? tabs[0] : null;
        const FR = window.FirstRun;
        const emptyFirstNote = !!first && !first.path && !first.isDirty &&
          (FR ? FR.isUntouchedNewTab(first, first.id === activeTabId ? editorEl.value : undefined) : String(first.content == null ? '' : first.content).trim() === '');
        createTab(startupFile.title, startupFile.content, startupFile.path, startupFile.encoding);
        if (emptyFirstNote && tabs.length > 1 && getTab(first.id)) removeTab(first.id);
        editorEl.focus();
      } else if (startupError) {
        // Go's message names the file; say what was being done as well, so a failed start-up file is not a silent blank note.
        showMessage(t('startupFileFailed', { err: startupError }), 8000, { important: true });
      }
      if (isSecondaryWindow) {
        if (initialWindowFile && window.backend && typeof window.backend.readFileByPath === 'function') {
          try {
            const res = await window.backend.readFileByPath(initialWindowFile);
            if (res && res.path) {
              const first = tabs.length === 1 ? tabs[0] : null;
              const FR = window.FirstRun;
              const emptyFirstNote = !!first && !first.path && !first.isDirty &&
                (FR ? FR.isUntouchedNewTab(first, first.id === activeTabId ? editorEl.value : undefined) : String(first.content == null ? '' : first.content).trim() === '');
              createTab(res.title || String(initialWindowFile).split(/[\\/]/).pop(), res.content, res.path, res.encoding || 'UTF-8');
              if (emptyFirstNote && tabs.length > 1 && getTab(first.id)) removeTab(first.id);
              editorEl.focus();
            }
          } catch (e) {
            console.warn('Failed to open file in secondary window:', e);
          }
        }
        if (initialWindowSplitAgent && (!isSplitMode || secondaryViewMode !== 'agent')) {
          toggleAgentPane();
        }
      }
      // A session that could not be read is replaced by the next save about a second from now, and nothing else says it ever existed:
      // tell the person, and where the old file is kept (the Go side copies it to session.json.bak). Not when the page's own copy
      // of the session was restored: then nothing is missing.
      if (sessionUnreadable && !restored) showMessage(t('sessionUnreadable'), 10000, { important: true });

      // The restored tabs are checked against their files once the window is up (a file may have changed while the app was closed).
      setTimeout(verifyRestoredTabsAgainstDisk, BOOT_POLICY.diskVerifyDelayMs);

      // Restore saved workspace folder if any (defer non-critical heavy scan well after first paint and input responsiveness)
      const savedFolder = localStorage.getItem('syki_workspace_folder');
      if (savedFolder) {
        setTimeout(() => { loadWorkspaceFolder(savedFolder, true); }, BOOT_POLICY.workspaceRestoreDelayMs);
      }

      // Background asynchronous sync of configuration
      const configFileFound = await syncBackendConfig();
      // The very first start only: the still-empty first note becomes the Welcome note (first_run.js).
      showWelcomeOnFirstRun({ configFileFound: configFileFound, sessionFound: restored || backendSessionFound, workspaceFolder: savedFolder });

      // Only force split mode if session restore is disabled AND explicitly configured
      if (config.general && config.general.restoreSession === false && config.general.splitViewOnStartup && !isSplitMode) {
        await toggleSplitMode();
      }

      // Check for app updates asynchronously in background (deferred 2.5s to keep startup 0ms smooth)
      // (general.checkUpdates = false: no timer and no request; About syki::sok > Check now still works)
      if (!isSecondaryWindow && updateCheckAtStartup()) {
        setTimeout(() => {
          if (updateCheckAtStartup()) checkForAppUpdates();
        }, BOOT_POLICY.updateCheckDelayMs);
      }
      })();
    };
    if (document && document.readyState === 'loading') {
      setTimeout(runBackgroundStartupSync, BOOT_POLICY.backgroundSyncDelayMs);
    } else {
      runBackgroundStartupSync();
    }

    if (!isSecondaryWindow) {
      setTimeout(checkPendingVoiceCaches, BOOT_POLICY.voiceRecoveryDelayMs);
    }
  }

  // Asynchronous background update checker (Zero impact on startup)

  // Pending Voice Recovery Banner (AAA)
  async function checkPendingVoiceCaches() {
    if (!window.backend || typeof window.backend.listVoiceCaches !== 'function') return;
    try {
      const caches = await window.backend.listVoiceCaches();
      if (!Array.isArray(caches) || caches.length === 0) return;

      const bar = document.getElementById('voice-recovery-bar');
      const textEl = document.getElementById('voice-recovery-text');
      const btnTranscribe = document.getElementById('btn-voice-recovery-transcribe');
      const btnDiscard = document.getElementById('btn-voice-recovery-discard');
      const btnClose = document.getElementById('btn-voice-recovery-close');
      if (!bar || !textEl || !btnTranscribe || !btnDiscard) return;

      const count = caches.length;
      const latest = caches[0];
      const countMsg = count === 1
        ? t('voiceRecoverySingle', { timestamp: latest.timestamp, size: latest.sizeStr })
        : t('voiceRecoveryMultiple', { count: String(count), timestamp: latest.timestamp, size: latest.sizeStr });
      textEl.textContent = countMsg;
      bar.classList.remove('hidden');

      const hideBar = () => { bar.classList.add('hidden'); };

      if (btnClose) btnClose.onclick = hideBar;

      btnDiscard.onclick = async () => {
        if (!(await customConfirm(t('voiceRecoveryDiscardConfirm', { count: String(count) })))) return;
        try {
          if (window.backend.discardAllVoiceCaches) {
            await window.backend.discardAllVoiceCaches();
          } else {
            for (const c of caches) {
              await window.backend.discardVoiceCache(c.path);
            }
          }
          showMessage(t('voiceDiscardSuccess'), 2500);
        } catch (e) {
          showMessage(String((e && e.message) || e), 4000, { important: true });
        }
        hideBar();
      };

      btnTranscribe.onclick = async () => {
        hideBar();
        showMessage(
          count === 1
            ? t('voiceRecoveryTranscribingOne')
            : t('voiceRecoveryTranscribingMany', { count: String(count) }),
          5000
        );

        const jobs = caches.map((item) => {
          const profile = item.kind === 'meeting' ? 'batch' : 'realtime';
          const timeout = item.kind === 'meeting' ? 300 : 0;
          const voiceJSON = window.VoiceInput && window.VoiceInput.configJSON
            ? window.VoiceInput.configJSON(config, { timeout, profile })
            : '{}';
          let engine = '';
          try { engine = String((JSON.parse(voiceJSON) || {}).engine || '').trim(); } catch (e) { /* ignore */ }
          return { item, voiceJSON, isLocal: engine === 'whisper-local' };
        });

        // Cloud models run in parallel (bounded); local whisper stays serial to protect CPU/RAM.
        const hasLocal = jobs.some(j => j.isLocal);
        const concurrency = hasLocal ? 1 : Math.min(4, jobs.length);
        const results = new Array(jobs.length);
        let successCount = 0;
        let nextJobIdx = 0;

        async function runRecoveryWorker() {
          while (nextJobIdx < jobs.length) {
            const idx = nextJobIdx++;
            const { item, voiceJSON } = jobs[idx];
            const headingLine = `## ${t('voiceRecoveryHeading', { timestamp: item.timestamp, size: item.sizeStr })}`;
            try {
              let text = '';
              if (window.backend.transcribeVoiceCache) {
                text = await window.backend.transcribeVoiceCache(item.path, voiceJSON);
              }
              if (text && text.trim()) {
                results[idx] = `${headingLine}\n\n${text.trim()}`;
                successCount++;
              } else {
                results[idx] = `${headingLine}\n\n> ${t('voiceRecoveryEmpty')}`;
              }
            } catch (err) {
              results[idx] = `${headingLine}\n\n> ${t('voiceRecoveryFailed', { error: err.message || String(err) })}`;
            }
          }
        }

        await Promise.all(Array.from({ length: concurrency }, () => runRecoveryWorker()));

        if (results.length > 0) {
          const nowStr = new Date().toISOString().slice(0, 10);
          const tabTitle = `${t('voiceRecoveryTabPrefix')}${nowStr}.md`;
          const body = results.join('\n\n---\n\n') + '\n';
          const tab = createTab(tabTitle, body);
          tab.isAutoTitle = false;
          tab.isDirty = true;
          armAutoSave(tab);
          renderTabs();
          showMessage(
            successCount > 0
              ? t('voiceRecoveryRestored', { count: String(successCount) })
              : t('voiceRecoveryEmpty'),
            3500
          );
        }
      };
    } catch (e) {
      console.warn('checkPendingVoiceCaches failed:', e);
    }
  }
  function isNewerVersion(latest, current) {
    const p1 = latest.split('.').map(n => parseInt(n, 10) || 0);
    const p2 = current.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      const v1 = p1[i] || 0;
      const v2 = p2[i] || 0;
      if (v1 > v2) return true;
      if (v1 < v2) return false;
    }
    return false;
  }

  // ---- The update check (UX review I2), About syki::sok (I1) and the Help menu ----
  // Nothing here runs at start-up except the one timer that asks GitHub for the latest release number, and only when
  // general.checkUpdates is not false. About syki::sok > Check now works whatever that setting says.
  const UPDATE_API_URL = 'https://api.github.com/repos/youshinh/syki/releases/latest';
  const UPDATE_CHECK_TIMEOUT_MS = 15000;

  // What the last check found. status: idle (never asked) | checking | current | newer | error. The dot on the Help button, the Help
  // menu and the About dialog all read it.
  let updateState = { status: 'idle', latest: '', current: '', url: '' };
  let updateCheckPromise = null;
  let updateNoticeQueuedFor = ''; // the version whose "newer version" notice is on screen or waiting its turn (see showStartupNotice)
  let appVersionCache = '';

  // general.checkUpdates: on unless the settings say false (an old config has no such key).
  function updateCheckAtStartup() {
    return !(config.general && config.general.checkUpdates === false);
  }

  async function appVersionString() {
    let currentVersion = '2.0.14';
    if (window.backend && typeof window.backend.getAppVersion === 'function') {
      try {
        const v = await window.backend.getAppVersion();
        if (v) currentVersion = String(v).replace(/^v/, '').trim();
      } catch (_) {}
    }
    appVersionCache = currentVersion;
    return currentVersion;
  }

  function releaseNotesUrlFor(version) {
    return (window.AboutDialog && window.AboutDialog.releaseNotesUrl) ? window.AboutDialog.releaseNotesUrl(version) : 'https://github.com/youshinh/syki/releases';
  }

  // The dot on the Help button: shown for a newer version the person has not looked at yet (opening the Help menu counts as looking).
  function applyUpdateBadge() {
    if (!helpUpdateBadge || !btnHelp) return;
    if (updateState.status === 'checking' || updateState.status === 'error') return; // keep what is shown until an answer comes
    let dismissedVersion = '';
    try {
      dismissedVersion = localStorage.getItem('syki_dismissed_update_version') || '';
    } catch (_) {}
    if (updateState.status === 'newer' && dismissedVersion !== updateState.latest) {
      const overflowClass = (window.ChromeLayout && window.ChromeLayout.OVERFLOW_CLASS) || 'header-overflow-hidden';
      const helpReachable = helpButtonVisible() || (btnHelp.classList.contains(overflowClass) && !btnHelp.classList.contains('layout-hidden'));
      if (helpReachable) {
        helpUpdateBadge.classList.remove('hidden');
        const tooltip = `${t('helpUpdateAvailable') || 'Update available'}: v${updateState.latest}`;
        btnHelp.title = tooltip;
        helpUpdateBadge.title = tooltip;
      } else {
        // The toolbar layout hides the Help button (a fresh installation does), so the dot has nowhere to sit: say it once instead.
        helpUpdateBadge.classList.add('hidden');
        if (!(window.AboutDialog && window.AboutDialog.isOpen && window.AboutDialog.isOpen()) && updateNoticeQueuedFor !== updateState.latest) {
          const latest = updateState.latest;
          updateNoticeQueuedFor = latest; // a second check while it waits must not queue it twice
          showStartupNotice(t('updateFoundHidden', { latest: 'v' + latest }), 9000, () => {
            try {
              localStorage.setItem('syki_dismissed_update_version', latest);
            } catch (_) {}
          });
        }
      }
    } else {
      helpUpdateBadge.classList.add('hidden');
    }
    syncHeaderOverflowUpdateBadge();
  }

  function helpButtonVisible() {
    if (!btnHelp || typeof btnHelp.getBoundingClientRect !== 'function') return false;
    const rect = btnHelp.getBoundingClientRect();
    return !!(rect && (rect.width || rect.height));
  }

  // Asks GitHub for the latest release and records the answer in updateState. Never throws. While a check is running, a second
  // call gets the same promise. updateState.status is 'checking' as soon as this returns, so a dialog can show it at once.
  function checkForAppUpdates() {
    if (updateCheckPromise) return updateCheckPromise;
    updateState = Object.assign({}, updateState, { status: 'checking' });
    const run = (async () => {
      let timer = null;
      try {
        // A proxy or captive portal can hold the connection open for good: without a limit About says "Checking..." for ever and
        // Check now stays disabled. Past 15 s the check counts as failed (it can be asked again).
        const control = typeof AbortController === 'function' ? new AbortController() : null;
        const limit = new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            if (control) control.abort();
            reject(new Error('timeout'));
          }, UPDATE_CHECK_TIMEOUT_MS);
        });
        const ask = (async () => {
          if (window.backend && typeof window.backend.checkAppUpdate === 'function') {
            return await window.backend.checkAppUpdate();
          }
          const init = { headers: { 'Accept': 'application/vnd.github.v3+json' }, cache: 'no-cache' };
          if (control) init.signal = control.signal;
          const resp = await fetch(UPDATE_API_URL, init);
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })();
        ask.catch(() => {}); // the loser of the race may fail later: nobody is waiting for it
        const data = await Promise.race([ask, limit]);
        const latestTag = String((data && data.tag_name) || '').replace(/^v/, '').trim();
        if (!latestTag) throw new Error('no release tag');
        const currentVersion = await appVersionString();
        updateState = {
          status: isNewerVersion(latestTag, currentVersion) ? 'newer' : 'current',
          latest: latestTag,
          current: currentVersion,
          url: releaseNotesUrlFor(latestTag)
        };
      } catch (e) {
        // Network and rate-limit failures are silent at start-up; the About dialog says it when the person asked.
        updateState = Object.assign({}, updateState, { status: 'error' });
      } finally {
        clearTimeout(timer);
      }
      applyUpdateBadge();
      return updateState;
    })();
    updateCheckPromise = run;
    const done = () => { if (updateCheckPromise === run) updateCheckPromise = null; };
    run.then(done, done);
    return run;
  }

  function openExternalUrl(url) {
    if (window.backend && window.backend.openExternal) {
      window.backend.openExternal(url);
    } else {
      window.open(url, '_blank');
    }
  }

  // About syki::sok (about_dialog.js). The host hands the module everything it needs, so it stays free of app.js state.
  async function openAboutDialog() {
    closeHelpMenu(false);
    try {
      await Promise.all([
        ensureModalHydrated('about-modal', 'partials/about-modal.html'),
        ensureFeature('about')
      ]);
    } catch (e) {
      console.warn('The About dialog assets could not load:', e);
    }
    if (!window.AboutDialog) {
      openExternalUrl('https://github.com/youshinh/syki/releases');
      return null;
    }
    return window.AboutDialog.open({
      t: t,
      language: (config.general && config.general.language) || 'en',
      userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
      getVersion: () => appVersionCache,
      getInfo: async () => {
        let info = null;
        if (window.backend && typeof window.backend.getAppInfo === 'function') {
          try { info = await window.backend.getAppInfo(); } catch (_) { info = null; }
        }
        const version = await appVersionString();
        return info ? Object.assign({}, info, { version: info.version || version }) : { version: version };
      },
      getUpdateState: () => updateState,
      checkNow: () => checkForAppUpdates(),
      isCheckAtStartup: updateCheckAtStartup,
      openExternal: openExternalUrl,
      openFolder: async (folder) => {
        if (!window.backend || !window.backend.openPath) throw new Error('openPath is unavailable');
        await window.backend.openPath(folder, '');
      },
      copyText: copyTextToClipboard
    }).catch((e) => {
      console.warn('The About dialog could not open:', e);
    });
  }

  function onlineManualUrl() {
    const lang = (config.general && config.general.language) || 'en';
    return lang === 'ja'
      ? 'https://github.com/youshinh/syki/blob/main/README.ja.md'
      : 'https://github.com/youshinh/syki/blob/main/README.md';
  }

  function openOnlineManual() {
    openExternalUrl(onlineManualUrl());
  }

  // The Help button opens a small menu under itself: Welcome note, keyboard shortcuts, online manual,
  // release notes when an update is known, and About syki::sok.
  let helpMenuHandlers = null;

  function isHelpMenuOpen() {
    return !!helpMenu && !helpMenu.classList.contains('hidden');
  }

  function closeHelpMenu(refocus) {
    if (!isHelpMenuOpen()) return;
    helpMenu.classList.add('hidden');
    if (btnHelp) btnHelp.setAttribute('aria-expanded', 'false');
    if (helpMenuHandlers) {
      document.removeEventListener('mousedown', helpMenuHandlers.down, true);
      document.removeEventListener('keydown', helpMenuHandlers.key, true);
      helpMenuHandlers = null;
    }
    if (refocus) {
      const helpRect = btnHelp && typeof btnHelp.getBoundingClientRect === 'function' ? btnHelp.getBoundingClientRect() : null;
      const moreRect = btnHeaderOverflow && typeof btnHeaderOverflow.getBoundingClientRect === 'function' ? btnHeaderOverflow.getBoundingClientRect() : null;
      const target = (helpRect && (helpRect.width || helpRect.height))
        ? btnHelp
        : ((moreRect && (moreRect.width || moreRect.height)) ? btnHeaderOverflow : getActiveEditor());
      if (target && typeof target.focus === 'function') target.focus();
    }
  }

  function openHelpMenu() {
    if (!helpMenu) {
      openAboutDialog();
      return;
    }
    // Anchor under #btn-help when visible, #btn-header-overflow on narrow viewports, or the top-right corner of #header
    // if the user manually hid #btn-help in toolbar customization.
    let rect = (btnHelp && typeof btnHelp.getBoundingClientRect === 'function') ? btnHelp.getBoundingClientRect() : null;
    if ((!rect || (!rect.width && !rect.height)) && btnHeaderOverflow && typeof btnHeaderOverflow.getBoundingClientRect === 'function') {
      const moreRect = btnHeaderOverflow.getBoundingClientRect();
      if (moreRect && (moreRect.width || moreRect.height)) rect = moreRect;
    }
    if (!rect || (!rect.width && !rect.height)) {
      const headerEl = document.getElementById('header');
      const headerRect = (headerEl && typeof headerEl.getBoundingClientRect === 'function') ? headerEl.getBoundingClientRect() : null;
      if (headerRect && (headerRect.width || headerRect.height)) {
        rect = { bottom: headerRect.bottom, right: Math.max(8, headerRect.right - 8) };
      } else {
        rect = { bottom: 36, right: Math.max(8, (window.innerWidth || 0) - 8) };
      }
    }
    if (isHelpMenuOpen()) {
      closeHelpMenu(true);
      return;
    }
    const known = updateState.status === 'newer';
    if (helpMenuUpdate) helpMenuUpdate.classList.toggle('hidden', !known);
    if (known) {
      if (helpMenuUpdateText) helpMenuUpdateText.textContent = t('helpMenuUpdateText', { latest: 'v' + updateState.latest, current: 'v' + updateState.current });
      // Having seen the notice is what dismisses the dot (a click on the button used to do it).
      try {
        localStorage.setItem('syki_dismissed_update_version', updateState.latest);
      } catch (_) {}
      applyUpdateBadge();
    }
    helpMenu.setAttribute('aria-label', t('helpTitle'));
    helpMenu.style.top = Math.round(rect.bottom + 6) + 'px';
    helpMenu.style.right = Math.max(8, Math.round(window.innerWidth - rect.right)) + 'px';
    helpMenu.classList.remove('hidden');
    if (btnHelp) btnHelp.setAttribute('aria-expanded', 'true');
    helpMenuHandlers = {
      down: (e) => {
        if (helpMenu.contains(e.target) || (btnHelp && btnHelp.contains(e.target))) return;
        closeHelpMenu(false);
      },
      key: (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeHelpMenu(true);
        } else if (e.key === 'Tab') {
          // Focus goes back to the Help button first, so that this very Tab moves on from there (the menu is the last thing in the
          // page: leaving it hidden-but-focused sent Tab to the top of the page)
          closeHelpMenu(true);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const items = Array.prototype.filter.call(helpMenu.querySelectorAll('button'), (b) => b.offsetParent !== null);
          if (!items.length) return;
          e.preventDefault();
          const at = items.indexOf(document.activeElement);
          const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1);
          items[next].focus();
        }
      }
    };
    document.addEventListener('mousedown', helpMenuHandlers.down, true);
    document.addEventListener('keydown', helpMenuHandlers.key, true);
    const first = known ? btnHelpMenuNotes : (btnHelpMenuWelcome || btnHelpMenuAbout);
    if (first && typeof first.focus === 'function') first.focus();
  }

  if (btnHelpMenuWelcome) {
    btnHelpMenuWelcome.onclick = () => {
      closeHelpMenu(false);
      openWelcomeNoteTab();
    };
  }
  if (btnHelpMenuShortcuts) {
    btnHelpMenuShortcuts.onclick = () => {
      closeHelpMenu(false);
      openSettings('shortcuts');
    };
  }
  if (btnHelpMenuManual) {
    btnHelpMenuManual.onclick = () => {
      closeHelpMenu(false);
      openOnlineManual();
    };
  }
  if (btnHelpMenuAbout) btnHelpMenuAbout.onclick = () => { closeHelpMenu(false); openAboutDialog(); };
  if (btnHelpMenuNotes) {
    btnHelpMenuNotes.onclick = () => {
      closeHelpMenu(false);
      openExternalUrl(updateState.url || releaseNotesUrlFor(updateState.latest));
    };
  }

  // ---- Support for the JSON-RPC writes (window.__sykiRPC below; the Go side is app_rpc.go and app_rpc_write.go) ----
  // Nothing here runs until an RPC call arrives.

  // An error the caller must see as a JSON-RPC error of its own carries its kind as a "[kind] " prefix; the Go side
  // (jsErrorResponse) maps not_found to -32002, conflict to -32001 and invalid_params to -32602. Any other error is -32603.
  const rpcFail = function (kind, message) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.rpcFail(kind, message);
    const err = new Error('[' + kind + '] ' + message);
    err.rpcKind = kind;
    throw err;
  };
  const rpcHash = function (text) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.rpcHash(text);
    if (!window.NoteHash) throw new Error('note_hash.js is not loaded');
    return window.NoteHash.hash16(text);
  };

  // The tab an RPC call names: no id = the tab that is active in the primary pane (as before); an id that names no tab is an error.
  function resolveTab(tabId) {
    if (!tabId) {
      const active = getTab(activeTabId) || tabs[0];
      if (!active) rpcFail('not_found', 'no tab is open');
      return active;
    }
    const tab = getTab(tabId);
    if (!tab) rpcFail('not_found', 'no such tab: ' + tabId);
    return tab;
  }

  // Text in the editor has LF line endings (a textarea hands back LF whatever it was given), so RPC text is made LF too:
  // a tab that is not on screen then holds exactly what it will show, and its hash does not change when it is selected.
  const lfText = function (text) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.lfText(text);
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  };

  // 1-based line / column (a column counts UTF-16 units, lines split on \n) -> offsets into the text, clamped, end >= start.
  function rangeOffsets(content, startLine, startCol, endLine, endCol) {
    const lines = content.split('\n');
    let startOffset = 0;
    for (let i = 0; i < Math.min(startLine - 1, lines.length); i++) startOffset += lines[i].length + 1;
    startOffset += Math.max(0, startCol - 1);
    let endOffset = 0;
    for (let i = 0; i < Math.min(endLine - 1, lines.length); i++) endOffset += lines[i].length + 1;
    endOffset += Math.max(0, endCol - 1);
    startOffset = Math.max(0, Math.min(startOffset, content.length));
    endOffset = Math.max(startOffset, Math.min(endOffset, content.length));
    return { start: startOffset, end: endOffset };
  }

  // Replaces [start, end) of an editor's text through the browser's editing command, so Ctrl+Z undoes it, and puts back what
  // that would disturb: the focused element, the user's caret (moved along with the edit) and scroll, and which pane is the
  // active one. `expected` is the text the editor must hold afterwards; if the command was refused it is set directly.
  function editThroughEditor(editor, start, end, text, expected, mapOffset) {
    const snap = {
      activeEl: document.activeElement,
      start: editor.selectionStart,
      end: editor.selectionEnd,
      dir: editor.selectionDirection || 'none',
      scrollTop: editor.scrollTop || 0
    };
    const pane = activePane;
    const trackHistory = suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = { start: snap.start, end: snap.end };
    suppressAutoHistoryDepth++;
    try {
      editor.focus();
      editor.setSelectionRange(start, end);
      let ok = false;
      try {
        if (!text && start === end) ok = true; // nothing to insert or remove ('delete' on a bare caret would eat a character)
        else ok = text ? execInsertTextExact(editor, text) : document.execCommand('delete');
      } catch (e) {
        ok = false;
      }
      if (!ok || editor.value !== expected) editor.value = expected;
      restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
      if (!snap.activeEl || snap.activeEl === document.body) {
        if (typeof editor.blur === 'function') editor.blur(); // nothing had the focus before
      }
      if (activePane !== pane) {
        activePane = pane;
        updatePaneFocusClasses();
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  // What a user edit does to a tab that is not typed into directly: dirty, the automatic title, the autosave for a tab with
  // a file (the tab's own autosave timer, wherever the tab is shown), the session save, the tab bar.
  function afterRpcTabEdit(tab) {
    tab.isDirty = true;
    if (tab.isAutoTitle && !tab.path) {
      const body = tab.content;
      const derived = deriveTitleFromContent(body);
      if (derived && tab.title !== `${derived}.md`) {
        tab.title = `${derived}.md`;
        syncSecondaryTitle(tab);
      }
    }
    armAutoSave(tab);
    saveSessionDebounced();
    renderTabs();
  }

  // Writes text into a tab wherever it is, WITHOUT selecting it or focusing anything: mode 'set' replaces the whole note,
  // 'append' adds at the end, 'replace' replaces the range {startLine, startCol, endLine, endCol}. Three places, the
  // precedent of applyAnchorReplacement: the tab active in the primary pane and the tab in the split editor are edited
  // through their editor (undoable; the user's caret and focus stay), any other tab is a plain string edit of tab.content
  // (it has no undo history: the RPC result's previous_hash is how a caller checks what it was). Returns the text the tab holds now.
  function writeTabText(tab, text, mode, range) {
    text = lfText(text);
    const before = getTabText(tab.id);
    let start = 0;
    let end = before.length;
    if (mode === 'append') {
      start = end;
    } else if (mode === 'replace') {
      const r = range || {};
      ({ start, end } = rangeOffsets(before, r.startLine, r.startCol, r.endLine, r.endCol));
    }
    const after = before.slice(0, start) + text + before.slice(end);
    const removed = end - start;
    // Where a position of the old text is afterwards: before the edit it stays, after it it moves by the length change,
    // inside the replaced part it lands behind the new text (the whole note being replaced keeps the caret's offset).
    const mapOffset = (off) => {
      if (mode === 'set') return Math.min(off, after.length);
      if (off <= start) return off;
      if (off >= end) return off + text.length - removed;
      return start + text.length;
    };

    try {
      if (tab.id === activeTabId && editorEl) {
        clearGhostText();
        editThroughEditor(editorEl, start, end, text, after, mapOffset);
        onEditorInput(editorEl, tab, true); // the same bookkeeping as typing: dirty, title, autosave, session, split sync
        cachedLineCount = 0;
        updateLineNumbers();
        updateStatusBar();
        if (isPreviewMode) renderPreview();
        renderTabs();
      } else if (isSplitMode && secondaryViewMode === 'editor' && tab.id === secondaryTabId && editorSecondary) {
        editThroughEditor(editorSecondary, start, end, text, after, mapOffset);
        tab.content = editorSecondary.value;
        afterRpcTabEdit(tab);
        updateSecondaryLineNumbers();
        updateStatusBar();
      } else {
        tab.content = after;
        afterRpcTabEdit(tab);
        if (isSplitMode && secondaryViewMode === 'preview' && tab.id === secondaryTabId) renderSecondaryPreview();
      }
    } catch (err) {
      // If the text changed, the write HAPPENED and only refreshing the screen failed: report success (an error would make
      // the caller retry, and an append or a range replace would then be applied twice). Nothing written: a real error.
      if (getTabText(tab.id) === before) throw err;
      console.warn('RPC write applied, but updating the screen failed:', err);
      tab.content = getTabText(tab.id);
      tab.isDirty = true;
    }
    return getTabText(tab.id);
  }

  // Path comparison for "is this file already open": separators are not told apart, and a Windows path (drive letter or UNC)
  // is compared without regard to case.
  function pathKey(p) {
    let key = String(p || '').replace(/\\/g, '/');
    if (/^\/\/\?\/UNC\//i.test(key)) key = '//' + key.slice(8);
    else if (key.startsWith('//?/')) key = key.slice(4);
    key = key.replace(/\/+$/, '');
    if (/^[A-Za-z]:\//.test(key) || key.indexOf('//') === 0) key = key.toLowerCase();
    return key;
  }

  function findTabByPath(path) {
    const key = pathKey(path);
    if (!key) return null;
    return tabs.find((t) => t.path && pathKey(t.path) === key) || null;
  }

  // A file that is opened again while a tab already shows it: `text` is what was just read from the file (undefined: nothing was read).
  // A tab with no unsaved text takes it, so it shows the file as it is now. A tab with unsaved text keeps its own (what was typed there
  // is not on disk). Resolves to 'refreshed', 'kept' (unsaved text that differs from the file's) or 'unchanged'.
  function adoptDiskText(tab, text, rawText) {
    if (typeof text !== 'string') return 'unchanged';
    const same = (a) => a === text || lfText(a) === lfText(text);
    if (tabHasUnsavedText(tab)) {
      if (!same(getTabText(tab.id) || '')) return 'kept';
      rememberDiskText(tab, text, rawText); // the tab's own text is the file's: that is what the file holds
      return 'unchanged';
    }
    rememberDiskText(tab, text, rawText);
    if (same(tab.content)) return 'unchanged';
    tab.content = text;
    if (tabUndoHistory) tabUndoHistory.syncBaseline(tab.id, tab.content);
    if (activeTabId === tab.id && editorEl) {
      const caret = Math.min(editorEl.selectionStart, text.length);
      editorEl.value = text;
      editorEl.selectionStart = editorEl.selectionEnd = caret;
      tab.cursorPos = caret;
      cachedLineCount = 0;
      updateLineNumbers();
      if (isPreviewMode) renderPreview();
    }
    if (isSplitMode && secondaryTabId === tab.id) updateSecondaryPane();
    saveSessionDebounced();
    return 'refreshed';
  }

  // The tab now knows what its file holds: the fingerprint of that text (the next save sends it, and the Go side refuses to write
  // over a file that holds something else, see disk_sync.js) and the file's own line ending, which a save writes back. `rawText`
  // is the text as read, when `text` has already been turned into LF.
  function rememberDiskText(tab, text, rawText) {
    if (!window.DiskSync || typeof text !== 'string') return;
    tab.diskSig = window.DiskSync.sum(text);
    if (window.DiskSync.detectEol(typeof rawText === 'string' ? rawText : text) === 'crlf') tab.eol = 'crlf';
    else delete tab.eol;
    tab.diskConflict = false;
  }

  // A tab's file has been read again (the watcher saw it change, or the app has just started): bring the tab in line with it.
  // Returns 'refreshed' (the tab had nothing unsaved and now shows the file's text), 'conflict' (the tab has unsaved text AND the
  // file changed under it: see flagDiskConflict) or '' (the file is what the tab knows, or nothing can be told).
  function reconcileWithDisk(tab, res) {
    if (!window.DiskSync || !res || typeof res.content !== 'string') return '';
    const plan = window.DiskSync.planExternalChange({
      tabSig: tab.diskSig,
      diskSig: window.DiskSync.sum(res.content),
      hasUnsavedText: tabHasUnsavedText(tab),
      diskConflict: !!tab.diskConflict
    });
    if (plan === 'clear') {
      tab.diskConflict = false;
      renderTabs();
      return '';
    }
    if (plan === 'reload') return adoptDiskText(tab, res.content, res.content) === 'refreshed' ? 'refreshed' : '';
    if (plan === 'conflict') {
      flagDiskConflict(tab);
      return 'conflict';
    }
    return '';
  }

  // slot_agent.js's file watcher callback read a changed file: a note that shows it follows it (see reconcileWithDisk). The app's
  // own save comes through here too and is recognised by its fingerprint.
  window.__onDiskTextSeen = function (path, res) {
    const tab = path ? findTabByPath(path) : null;
    if (!tab) return;
    if (reconcileWithDisk(tab, res) === 'refreshed') showMessage(t('diskChangedReloaded', { title: tab.title || '' }), 4000);
  };

  // The Go side wrote `text` to the file of a tab without going through a save (a slot or agent run saves the note first so that the
  // agent sees it): the file holds exactly that text now, so the next save must compare against it, not against the older text.
  window.__onDiskTextWritten = function (path, text) {
    const tab = path ? findTabByPath(path) : null;
    if (!tab || !window.DiskSync || typeof text !== 'string') return;
    tab.diskSig = window.DiskSync.sum(text);
    tab.diskConflict = false;
  };

  // The tabs of the last session show the text they held when the app closed. A file that changed in the meantime (a Git pull, a
  // sync client, another editor) would be written over by the next save of a tab that still shows the old text. After the first
  // paint, each file tab is checked against its file: one with nothing unsaved shows the new text, one with unsaved text is
  // flagged (autosave pauses, Ctrl+S asks). A file that is gone or unreadable leaves its tab as it is.
  async function verifyRestoredTabsAgainstDisk() {
    if (!window.DiskSync || !window.backend || !window.backend.readFileByPath) return;
    const refreshed = [];
    for (const tab of tabs.filter((x) => x.path).slice(0, 30)) {
      let res = null;
      try {
        res = await window.backend.readFileByPath(tab.path);
      } catch (e) {
        continue;
      }
      if (getTab(tab.id) !== tab) continue;
      if (reconcileWithDisk(tab, res) === 'refreshed') refreshed.push(tab);
    }
    if (refreshed.length === 1) showMessage(t('diskChangedWhileClosed', { title: refreshed[0].title || '' }), 5000);
    else if (refreshed.length > 1) showMessage(t('diskChangedWhileClosedMany', { count: refreshed.length }), 5000);
    if (refreshed.length) renderTabs();
  }

  // True when a tab holds text that is not in its file: it is marked unsaved, or (the tab on screen) the editor differs from the tab.
  function tabHasUnsavedText(tab) {
    if (tab.isDirty) return true;
    if (tab.id !== activeTabId || !editorEl) return false;
    const live = editorEl.value;
    return live !== tab.content && lfText(live) !== lfText(tab.content); // the plain comparison first: a big note is scanned only when it differs
  }

  // No two tabs own one file. `tab` is being bound to `path` (Save As, RPC buffer.save) and another tab already shows that file, so
  // the other one is out of date. With no unsaved text it is closed; with some it stays as a note of its own (no file, its text and
  // its unsaved mark kept), so its edits are not lost and it can never be saved over the file. Returns '', 'closed' or 'detached'.
  function releasePathFromOtherTabs(tab, path) {
    const key = pathKey(path);
    if (!key) return '';
    let outcome = '';
    tabs.filter((other) => other !== tab && other.path && pathKey(other.path) === key).forEach((other) => {
      if (tabHasUnsavedText(other)) {
        other.path = '';
        other.isAutoTitle = false;
        other.isDirty = true;
        if (other.id === activeTabId && window.backend && window.backend.unwatchActiveFile) window.backend.unwatchActiveFile();
        outcome = 'detached';
      } else {
        removeTab(other.id);
        if (!outcome) outcome = 'closed';
      }
    });
    return outcome;
  }

  // Line endings do not count when a tab's text is compared with its file.
  function sameTextIgnoringEol(a, b) {
    return lfText(a) === lfText(b);
  }

  // RPC tab.close: the tab's own answer, never waiting for a dialog. Resolves to {closed, reason?}.
  //   if_saved: closes without any prompt, and only when the tab has a file whose current content (read now, through the
  //     same bound reader the app uses) equals the tab's text; the text is looked at again after the read, so an edit in
  //     between cancels the close. Otherwise {closed:false, reason:'unsaved'}.
  //   no if_saved: a tab without unsaved changes is closed; one with them gets the GUI's own save prompt (not awaited) and
  //     the answer is {closed:false, reason:'prompt'}.
  async function closeTabForRpc(tabId, ifSaved, force) {
    if (!tabId) rpcFail('invalid_params', 'tab_id is required');
    const tab = getTab(tabId);
    if (!tab) rpcFail('not_found', 'no such tab: ' + tabId);

    if (force) {
      removeTab(tab.id);
      return { closed: true, forced: true };
    }

    if (ifSaved) {
      if (!tab.path) return { closed: false, reason: 'unsaved' };
      const shown = getTabText(tab.id);
      let onDisk = null;
      try {
        const res = window.backend && window.backend.readFileByPath ? await window.backend.readFileByPath(tab.path) : null;
        if (res && typeof res.content === 'string') onDisk = res.content;
      } catch (e) {
        onDisk = null; // gone or unreadable: it cannot be shown to be saved
      }
      const now = getTabText(tab.id);
      if (now === null) return { closed: false, reason: 'gone' }; // closed by someone else while the file was read
      if (onDisk === null || now !== shown || !sameTextIgnoringEol(onDisk, now)) return { closed: false, reason: 'unsaved' };
      removeTab(tab.id);
      return { closed: true };
    }

    if (!tab.isDirty) {
      removeTab(tab.id);
      return { closed: true };
    }
    return { closed: false, reason: 'unsaved_changes' };
  }

  // ---- Support for the JSON-RPC reads and controls of the editor's own state: cursor, UI layout, panels, tasks ----
  // (window.__sykiRPC.getCursor / setCursor / getUiState / setUiState / openPanel / getTasks / cancelTask below).
  // Nothing here runs until an RPC call arrives.

  // Scrolls `editor` so the line of `offset` is in view (a third of the way down when it was not), only when the editor has a box
  // (a preview covering it does not). Never takes the focus. In a huge note the pixel position is an estimate, see revealCaretInHugeNote.
  function rpcRevealOffset(editor, offset) {
    if (!editor || editor.getClientRects().length === 0) return;
    const top = getCharPixelTop(offset, editor);
    const lineHeight = Math.max(22, Math.round(currentFontSize * 1.6));
    const viewHeight = editor.clientHeight;
    const ov = overlayInsets(editor); // a line under the header or the status bar is not "in view"
    if (top >= editor.scrollTop + ov.top && top + lineHeight <= editor.scrollTop + viewHeight - ov.bottom) return; // already in view
    const target = Math.max(0, top - Math.floor(viewHeight / 3));
    editor.scrollTop = target;
    const gutter = editor === editorSecondary ? secondaryLineNumbers : lineNumbersEl;
    if (gutter) gutter.scrollTop = target;
    if (editor === editorEl && ghostSuggestion) syncGhostScroll();
  }

  // The preview as the person sees it: 'full' = the rendered note replaces the editor (isPreviewMode, Ctrl+P), 'side' = the preview
  // is the split's right-hand pane (Open Preview to the Side: isSplitMode with secondaryViewMode 'preview'), else 'off'.
  function rpcPreviewState() {
    if (isSplitMode && secondaryViewMode === 'preview') return 'side';
    return isPreviewMode ? 'full' : 'off';
  }

  // RPC ui.state / ui.set_view result. splitMode is the split view being on, a side preview included (it is the same split).
  function rpcUiState() {
    return {
      activeTabId: activeTabId || null,
      splitMode: !!isSplitMode,
      secondaryTabId: isSplitMode && secondaryTabId ? secondaryTabId : null,
      preview: rpcPreviewState(),
      zen: document.body.classList.contains('zen-mode'),
      fullscreen: isFullscreenNow()
    };
  }

  // RPC ui.set_view. spec: { preview?: 'off' | 'full' | 'side', split?: boolean, zen?: boolean }; every key optional, a key that already
  // holds is not touched. It calls what the shortcuts and the palette call (togglePreview, openPreviewToSide, openSplitEditor,
  // closeSecondaryPane, toggleZenMode), so their usual short messages and focus moves come with them. The whole spec is checked first:
  // a bad value or an impossible pair changes nothing. Impossible: preview 'full' with split true (Ctrl+P closes the split first, and a
  // split closes the full preview), preview 'side' with split false (a side preview IS the split).
  async function setUiStateForRpc(spec) {
    if (spec === undefined || spec === null) spec = {};
    if (typeof spec !== 'object' || Array.isArray(spec)) rpcFail('invalid_params', 'the state must be an object');
    Object.keys(spec).forEach((key) => {
      if (spec[key] !== undefined && spec[key] !== null && key !== 'preview' && key !== 'split' && key !== 'zen') {
        rpcFail('invalid_params', 'unknown key "' + key + '"; use preview, split, zen');
      }
    });
    const given = (key) => (spec[key] === undefined || spec[key] === null ? undefined : spec[key]);
    const preview = given('preview');
    const split = given('split');
    const zen = given('zen');
    if (preview !== undefined && preview !== 'off' && preview !== 'full' && preview !== 'side') {
      rpcFail('invalid_params', 'preview must be "off", "full" or "side"');
    }
    if (split !== undefined && typeof split !== 'boolean') rpcFail('invalid_params', 'split must be true or false');
    if (zen !== undefined && typeof zen !== 'boolean') rpcFail('invalid_params', 'zen must be true or false');
    if (preview === 'full' && split === true) rpcFail('invalid_params', 'preview "full" and split true cannot both hold: the full preview replaces the split');
    if (preview === 'side' && split === false) rpcFail('invalid_params', 'preview "side" and split false cannot both hold: the side preview is the split');

    if (preview !== undefined) {
      const now = rpcPreviewState();
      if (preview === 'full' && now !== 'full') await togglePreview(); // closes a split first
      else if (preview === 'side' && now !== 'side') await openPreviewToSide(); // leaves the full preview first
      else if (preview === 'off') {
        if (now === 'full') await togglePreview();
        else if (now === 'side') closeSecondaryPane();
      }
    }
    if (split !== undefined) {
      if (split && !isSplitMode) await openSplitEditor();
      else if (!split && isSplitMode) closeSecondaryPane();
    }
    if (zen !== undefined && zen !== document.body.classList.contains('zen-mode')) toggleZenMode();
    return rpcUiState();
  }

  // RPC ui.open_panel: the panels the command palette and the shortcuts open, through the same functions. Each only shows the
  // panel (nothing is sent, run or saved); a panel can be opened again, the way a second shortcut press does.
  const RPC_PANELS = ['find', 'replace', 'scraps_search', 'settings', 'shortcuts', 'all_tabs', 'command_palette', 'about'];

  async function openPanelForRpc(name, opts) {
    if (typeof name !== 'string' || RPC_PANELS.indexOf(name) === -1) {
      rpcFail('invalid_params', 'unknown panel "' + String(name == null ? '' : name) + '"; use one of: ' + RPC_PANELS.join(', '));
    }
    let shownMode = null;
    switch (name) {
      case 'find': await openFindBar(false); break;
      case 'replace': await openFindBar(true); break;
      case 'scraps_search': shownMode = await openScrapsSearchForRpc(opts); break;
      case 'settings': await openSettings(); break;
      case 'shortcuts': await openSettings('shortcuts'); break;
      case 'all_tabs': {
        const overflow = getTabOverflow();
        if (!overflow) rpcFail('not_found', 'the all-tabs list is not available');
        overflow.openList();
        break;
      }
      case 'command_palette': await openQuickPick(); break;
      case 'about':
        await Promise.all([
          ensureModalHydrated('about-modal', 'partials/about-modal.html'),
          ensureFeature('about')
        ]);
        if (!window.AboutDialog) rpcFail('not_found', 'the About dialog is not available'); // openAboutDialog would open the online manual instead
        await openAboutDialog();
        break;
      default: break;
    }
    return shownMode ? { panel: name, mode: shownMode } : { panel: name };
  }

  // ui.open_panel {name: 'scraps_search', mode?, query?}: the notes search, in the mode asked for (exact, or meaning when Settings >
  // Semantic search is on), with the query typed in and the search started. Only a search: the Deep search button stays the person's to
  // press (its dialog says what would be sent and where). Without query and mode it is the plain opening. Resolves the mode shown.
  async function openScrapsSearchForRpc(opts) {
    await Promise.all([
      ensureModalHydrated('scraps-search-modal', 'partials/scraps-search-modal.html'),
      ensureFeature('search')
    ]);
    const wb = ensureSearchWorkbench();
    return wb ? wb.openForRpc(opts, rpcFail) : null;
  }

  // Resolves when the pane has no diagram left to draw (a mermaid block is a <pre><code class="language-mermaid"> until it is drawn), or
  // after waitMs: a diagram that never comes does not stop the printing (it prints as the page shows it).
  async function waitForDiagrams(pane, waitMs) {
    const until = Date.now() + waitMs;
    while (pane.querySelector('pre code.language-mermaid') && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // RPC print.pdf: a tab's preview as a PDF file. The tab's Markdown preview is shown (the tab that was active and the preview as it was,
  // off, full or side, are put back at the end), prepared the way the printer button does (the pictures loaded, the diagrams drawn
  // light for paper) and printed by the same engine as the print panel (backend.printSavePdf). settings were checked by the Go side
  // (paper, landscape, margin, scale, pages, headerFooter), and so was outPath (an absolute .pdf path in a folder that exists).
  // Errors: not_found (no such tab, no PDF engine in this build), invalid_params (an HTML page has no print layout), conflict (a print is
  // in progress, or the panel is open).
  async function printPdfForRpc(tabId, settings, outPath) {
    if (rpcPrintBusy || printPanelOpen) rpcFail('conflict', 'a print is already in progress');
    if (!(window.backend && window.backend.printSavePdf)) rpcFail('not_found', 'this build has no PDF engine');
    const tab = resolveTab(tabId);
    rpcPrintBusy = true;
    setPrintButtonsDisabled(true);
    const before = rpcUiState();
    let restoreDiagrams = null;
    try {
      if (tab.id !== activeTabId) selectTab(tab.id);
      await setUiStateForRpc({ preview: 'full' });
      await renderPreview();
      if (previewPane.classList.contains('html-mode')) {
        rpcFail('invalid_params', 'an HTML page has no print layout: only a Markdown note can be saved as a PDF');
      }
      await waitForDiagrams(previewPane, 4000);
      if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
      if (!window.PrintPanel) await loadScript('js/print_panel.js?v=1.0.1');
      restoreDiagrams = await window.PrintPreview.prepare(previewPane, { resetMermaid: () => { mermaidAppliedTone = null; applyMermaidTone(); } });
      const asked = window.PrintPanel.requestOf({}, { title: tab.title, path: tab.path }, t('printUnsaved'));
      Object.assign(asked, {
        paper: settings.paper, landscape: settings.landscape === true, margin: settings.margin, scale: settings.scale,
        pages: settings.pages || '', headerFooter: settings.headerFooter === true
      });
      const saved = await window.backend.printSavePdf(asked, outPath);
      return { path: saved.path, bytes: saved.bytes, pages: saved.pages, tab_id: tab.id };
    } finally {
      if (restoreDiagrams) restoreDiagrams();
      try {
        if (before.activeTabId && before.activeTabId !== activeTabId && getTab(before.activeTabId)) selectTab(before.activeTabId);
        if (before.preview !== rpcPreviewState()) await setUiStateForRpc({ preview: before.preview });
      } catch (e) { /* the view stays as it is: the PDF is what was asked for */ }
      rpcPrintBusy = false;
      setPrintButtonsDisabled(false);
    }
  }

  // Expose programmatic RPC interface for CLI, Unix pipe, and Agent operations
  function ensureRpcBridge() {
    if (typeof window === 'undefined') return null;
    if (!window.__sykiPtyLoopRPC) {
      window.__sykiPtyLoopRPC = {
        list: function () {
          return (agentBridge && typeof agentBridge.listLoops === 'function') ? agentBridge.listLoops() : [];
        },
        start: function (opts) {
          if (!agentBridge || typeof agentBridge.startHarnessLoop !== 'function') {
            throw new Error('harness loop bridge is not ready');
          }
          return agentBridge.startHarnessLoop(opts || {});
        },
        stop: function (id, force) {
          if (!agentBridge || typeof agentBridge.stopHarnessLoop !== 'function') {
            throw new Error('harness loop bridge is not ready');
          }
          return agentBridge.stopHarnessLoop(id, !!force);
        }
      };
    }
    if (window.__sykiRPC) return window.__sykiRPC;
    if (!window.SykiRpcBridge) return null;
    window.__sykiRPC = window.SykiRpcBridge.create({
    resolveTab: resolveTab,
    getTab: getTab,
    getTabText: getTabText,
    writeTabText: writeTabText,
    editorForTab: editorForTab,
    getTabs: function () { return tabs; },
    getViewState: function () {
      return { activeTabId: activeTabId, isSplitMode: isSplitMode, secondaryTabId: secondaryTabId };
    },
    selectTab: selectTab,
    getNoteDir: getNoteDir,
    getTabIdForEditor: getTabIdForEditor,
    createTab: createTab,
    findTabByPath: findTabByPath,
    adoptDiskText: adoptDiskText,
    showTab: showTab,
    rememberDiskText: rememberDiskText,
    closeTab: closeTab,
    closeTabForRpc: closeTabForRpc,
    commitSaveForTab: function (tab, info) {
      releasePathFromOtherTabs(tab, info.path);
      tab.path = info.path;
      tab.title = String(info.path).split(/[\\/]/).pop();
      tab.isAutoTitle = false;
      tab.encoding = info.encoding || tab.encoding;
      if (info.sig) { tab.diskSig = info.sig; tab.diskConflict = false; }
      tab.isDirty = false;
      if (tab.id === activeTabId) {
        if (statEncoding) statEncoding.textContent = tab.encoding;
        if (window.backend && window.backend.watchActiveFile) window.backend.watchActiveFile(tab.path);
      }
      syncSecondaryTitle(tab, true);
      renderTabs();
      updateStatusBar();
      saveSessionDebounced();
      showMessage(`${t('saveSuccess')}${tab.title}`, 2500);
      return { tab_id: tab.id, path: tab.path, title: tab.title };
    },
    toggleSplit: async function () {
      if (typeof toggleSplitMode === 'function') {
        await toggleSplitMode();
        return true;
      }
      return false;
    },
    getSelection: function (tabId) {
      let editor = getActiveEditor();
      let resolvedTabId = getTabIdForEditor(editor);
      if (tabId && tabId !== resolvedTabId) {
        if (tabId === activeTabId) {
          editor = editorEl;
          resolvedTabId = activeTabId;
        } else if (isSplitMode && tabId === secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
          editor = editorSecondary;
          resolvedTabId = secondaryTabId;
        } else {
          if (!getTab(tabId)) rpcFail('not_found', 'no such tab: ' + tabId);
          selectTab(tabId);
          editor = editorEl;
          resolvedTabId = activeTabId;
        }
      }
      if (!editor) return { tabId: resolvedTabId || '', text: '', start: 0, end: 0, hasSelection: false };
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      return {
        tabId: resolvedTabId || '',
        text: editor.value.substring(start, end),
        start: start,
        end: end,
        hasSelection: end > start
      };
    },
    replaceSelection: function (text, tabId, expectedStart, expectedEnd) {
      let editor = getActiveEditor();
      let resolvedTabId = getTabIdForEditor(editor);
      if (tabId && tabId !== resolvedTabId) {
        if (tabId === activeTabId) {
          editor = editorEl;
        } else if (isSplitMode && tabId === secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
          editor = editorSecondary;
        } else {
          if (!getTab(tabId)) rpcFail('not_found', 'no such tab: ' + tabId);
          selectTab(tabId);
          editor = editorEl;
        }
        resolvedTabId = tabId;
      }
      if (!editor) return { replaced: false, start: 0, end: 0, reason: 'no active editor' };
      if (expectedStart >= 0 && expectedEnd >= 0 &&
        (editor.selectionStart !== expectedStart || editor.selectionEnd !== expectedEnd)) {
        return { replaced: false, start: editor.selectionStart, end: editor.selectionEnd, reason: 'selection changed before replace could be applied' };
      }
      editor.focus();
      let success = false;
      try {
        success = execInsertTextExact(editor, text);
      } catch (e) {
        success = false;
      }
      if (!success) {
        const start = editor.selectionStart;
        const val = editor.value;
        editor.value = val.substring(0, start) + text + val.substring(editor.selectionEnd);
        editor.selectionStart = start;
        editor.selectionEnd = start + text.length;
      }
      const newEnd = editor.selectionEnd;
      const newStart = newEnd - text.length;
      editor.setSelectionRange(newStart, newEnd);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      if (typeof updateLineNumbers === 'function') updateLineNumbers();
      if (typeof saveSessionDebounced === 'function') saveSessionDebounced();
      return { replaced: true, start: newStart, end: newEnd, reason: '' };
    },
    setCursorForTab: function (tab, text, a, b, opts, lineColFn) {
      const focus = opts.focus === true;
      let editor = editorForTab(tab.id);
      if (!editor && focus) {
        selectTab(tab.id);
        editor = editorEl;
      }
      if (!editor) {
        tab.cursorPos = a;
        saveSessionDebounced();
        const at = lineColFn(text, a);
        return { tabId: tab.id, start: a, end: a, line: at.line, col: at.col };
      }
      editor.setSelectionRange(a, b);
      if (editor === getActiveEditor()) {
        clearGhostText();
        updateStatusBar();
      }
      if (focus) editor.focus();
      if (opts.scroll !== false) {
        rpcRevealOffset(editor, a);
        if (focus) revealCaretInHugeNote(editor);
      }
      const at = lineColFn(editor.value, editor.selectionStart);
      return { tabId: tab.id, start: editor.selectionStart, end: editor.selectionEnd, line: at.line, col: at.col };
    },
    rpcUiState: rpcUiState,
    getConfig: function () { return config; },
    setUiStateForRpc: setUiStateForRpc,
    printPdfForRpc: printPdfForRpc,
    openPanelForRpc: openPanelForRpc
  });
    return window.__sykiRPC;
  }
  ensureRpcBridge();

  // Directory component of a note path, tolerating both '/' (POSIX) and '\' (Windows)
  // separators regardless of the platform this instance is running on.
  function dirOfPath(p) {
    if (!p) return '';
    const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return idx === -1 ? '' : p.slice(0, idx);
  }

  function getTabIdForEditor(editor) {
    if (editor === editorSecondary) return secondaryTabId;
    return activeTabId;
  }

  // Directory a paste/drop-created asset (or a rescued voice recording) should be written
  // relative to: the active note's own folder when it has one, else the open workspace
  // folder, else '' (SaveAsset/ImportAssetFile then fall back to the app data dir).
  // forTab (optional): another note than the active one, when the asset belongs to it.
  async function getNoteDir(forTab) {
    const tab = forTab || getActiveTab();
    if (tab && tab.path) {
      const dir = dirOfPath(tab.path);
      if (dir) return dir;
    }
    return workspaceRootPath || '';
  }

  // Bridge new frontend modules (voice_input.js, file_anchor.js) use instead of reaching into
  // app.js internals directly. See rev3_contract.md for the exact shape.
  window.SykiBridge = {
    getActiveEditor: getActiveEditor,
    getActiveTab: getActiveTab,
    getTabIdForEditor: getTabIdForEditor,
    insertTextWithUndo: insertTextWithUndo,
    replaceAnchor: applyAnchorReplacement,
    notifyEdited: function (editor) {
      const tab = getActiveTab();
      if (editor && tab) onEditorInput(editor, tab, true);
    },
    t: t,
    showMessage: showMessage,
    getConfig: function () { return config; },
    getNoteDir: getNoteDir,
    // False while the rendered preview covers the editor (its textarea is then hidden).
    isEditorVisible: function () { return !isPreviewMode; },
    // Ask bar (Ctrl+L). opts: { tabId?, target?: { text, start, end }, recordInstruction?, onSubmit?(instruction, ctx) }.
    // Without onSubmit it is the quick ask (answer below the target); with it the bar only collects the instruction.
    openAskBar: openInlinePromptBar,
    // LLM requests that leave an anchor in the note: see startLlmTask above for the options.
    startLlmTask: startLlmTask,
    cancelLlmTask: cancelLlmTask,
    // False (with a toast when asked) if the built-in LLM cannot answer: no model / URL, or a hosted service without a key.
    isLlmConfigured: isLlmConfigured,
    // The live text of a note wherever it is shown, or null when the tab is gone.
    getTabText: getTabText,
    // The pane that shows a note right now (the focused one when both do), or null when it is not on screen.
    editorForTab: editorForTab
  };

  // Expose test and screenshot automation helpers safely
  window.__testHelper = {
    toggleSplitMode,
    openSplitEditor,
    openPreviewToSide,
    closeSecondaryPane,
    openQuickPick,
    openInlinePromptBar,
    convertSelectionToMermaid,
    renderMermaidToImage,
    generateImageFromMermaid,
    generateImagePromptFromMermaid,
    triggerAICorrection,
    createTab,
    getActiveEditor,
    applyLanguage,
    openAboutDialog,
    checkForAppUpdates,
    askDestination,
    config
  };

  function scheduleDeferredBootScripts() {
    // Only inject deferred panel/modal CSS after boot; on-demand feature scripts load strictly on user trigger.
    const cssUrl = typeof window !== 'undefined' ? window.__bootDeferredCSS : '';
    if (!cssUrl || window.__bootDeferredCSSLoaded || window.__bootDeferredLoading) return;
    window.__bootDeferredLoading = true;
    const inject = () => {
      if (typeof document === 'undefined' || !document.head) return;
      ensureDeferredBootCss();
    };
    setTimeout(inject, BOOT_POLICY.deferredScriptDelayMs);
  }

  let pluginPlatformPromise = null;
  let pluginPlatformState = null;

  function loadPluginPlatformScripts() {
    if (window.SykiBootstrap && typeof window.SykiBootstrap.createSykiPlatform === 'function') {
      return Promise.resolve();
    }
    const scripts = [
      'js/syki_api_core.js?v=1.0.0',
      'js/syki_api_flow.js?v=1.0.0',
      'js/syki_api_ext.js?v=1.0.0',
      'js/syki_api_media.js?v=1.0.0',
      'js/plugin_runtime.js?v=1.0.0',
      'js/syki_bootstrap.js?v=1.0.0',
    ];
    return scripts.reduce((chain, src) => chain.then(() => new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('failed to load ' + src));
      document.head.appendChild(s);
    })), Promise.resolve());
  }

  const pendingDecisionRequests = new Map();
  window.__onLLMDecisionResult = (reqId, choiceId, reason, by, ok) => {
    const settle = pendingDecisionRequests.get(reqId);
    if (!settle) return;
    pendingDecisionRequests.delete(reqId);
    settle({ choiceId: String(choiceId || ''), reason: String(reason || ''), by: String(by || ''), ok: !!ok });
  };

  async function queryDecisionModel({ input, choices, fallback, prompt, timeoutMs }) {
    if (!window.backend || typeof window.backend.queryDecisionAsync !== 'function') {
      return { choiceId: String(fallback || ''), reason: 'backend unavailable', by: 'fallback', ok: false };
    }
    const reqId = genReqId('dec_');
    const actionCfg = JSON.stringify((config && config.action) || {});
    const defaultCfg = JSON.stringify((config && config.text) || {});
    return new Promise((resolve) => {
      const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
      const timer = setTimeout(() => {
        if (pendingDecisionRequests.delete(reqId)) {
          resolve({ choiceId: String(fallback || ''), reason: 'timeout', by: 'timeout', ok: false });
        }
      }, ms + 2000);
      pendingDecisionRequests.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      const failDecision = (err) => {
        clearTimeout(timer);
        if (pendingDecisionRequests.delete(reqId)) {
          resolve({ choiceId: String(fallback || ''), reason: String((err && err.message) || err), by: 'error', ok: false });
        }
      };
      try {
        Promise.resolve(window.backend.queryDecisionAsync(
          reqId,
          actionCfg,
          defaultCfg,
          String(input || ''),
          Array.isArray(choices) ? choices : [],
          String(fallback || ''),
          String(prompt || ''),
          ms
        )).catch(failDecision);
      } catch (err) {
        failDecision(err);
      }
    });
  }

  function ensurePluginPlatform() {
    if (pluginPlatformState) return Promise.resolve(pluginPlatformState);
    if (pluginPlatformPromise) return pluginPlatformPromise;
    pluginPlatformPromise = loadPluginPlatformScripts().then(() => {
      if (!window.SykiBootstrap || typeof window.SykiBootstrap.createSykiPlatform !== 'function') {
        throw new Error('SykiBootstrap not available');
      }
      const registeredCommands = new Map();

      function ensurePluginActionBar() {
        let bar = document.getElementById('syki-plugin-actions');
        if (bar) return bar;
        const header = document.getElementById('header');
        if (!header) return null;
        bar = document.createElement('span');
        bar.id = 'syki-plugin-actions';
        bar.className = 'syki-plugin-actions';
        bar.style.display = 'inline-flex';
        bar.style.alignItems = 'center';
        bar.style.gap = '4px';
        header.appendChild(bar);
        return bar;
      }

      function ensurePluginStatusBar() {
        let bar = document.getElementById('syki-plugin-status-actions');
        if (bar) return bar;
        const sb = document.getElementById('status-bar');
        if (!sb) return null;
        bar = document.createElement('span');
        bar.id = 'syki-plugin-status-actions';
        bar.className = 'syki-plugin-status-actions';
        bar.style.display = 'inline-flex';
        bar.style.alignItems = 'center';
        bar.style.gap = '4px';
        sb.appendChild(bar);
        return bar;
      }

      const editorAdapter = {
        getText: () => (window.__sykiRPC ? (window.__sykiRPC.getBuffer().content || '') : ''),
        setText: (text) => { if (window.__sykiRPC) window.__sykiRPC.setBuffer(String(text == null ? '' : text)); },
        getSelection: () => (window.__sykiRPC ? (window.__sykiRPC.getSelection().text || '') : ''),
        replaceSelection: (text) => { if (window.__sykiRPC) window.__sykiRPC.replaceSelection(String(text == null ? '' : text)); },
        insert: (text) => { if (window.__sykiRPC) window.__sykiRPC.replaceSelection(String(text == null ? '' : text)); },
        openTab: (opts) => (window.__sykiRPC ? window.__sykiRPC.openTab(opts) : null),
      };
      const deps = {
        queryDecision: queryDecisionModel,
        locale: (config && config.general && config.general.language === 'en') ? 'en' : 'ja',
        editorAdapter,
        getText: editorAdapter.getText,
        setText: editorAdapter.setText,
        getSelection: editorAdapter.getSelection,
        replaceSelection: editorAdapter.replaceSelection,
        insertAtCursor: editorAdapter.insert,
        openTab: editorAdapter.openTab,
        toast: (msg) => { if (typeof showMessage === 'function') showMessage(String(msg || ''), 3000); },
        getTheme: () => (document.body && document.body.classList.contains('look-paper') ? 'paper' : 'ink'),
        mountPanel: (slot, opts) => {
          const panelOpts = (opts && typeof opts === 'object') ? opts : ((slot && typeof slot === 'object') ? slot : {});
          const host = document.createElement('div');
          host.className = 'syki-plugin-panel-host';
          host.dataset.sykiPluginPanel = panelOpts.id || 'panel';
          if (typeof slot === 'string' && slot) host.dataset.sykiPluginSlot = slot;
          document.body.appendChild(host);
          return {
            host,
            unmount() { host.remove(); },
            dispose() { host.remove(); },
          };
        },
        registerAction: (spec) => {
          const isStatusbar = !!(spec && spec.slot === 'statusbar');
          const bar = isStatusbar ? ensurePluginStatusBar() : ensurePluginActionBar();
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = isStatusbar ? 'toolbar-btn syki-plugin-btn syki-plugin-status-btn' : 'toolbar-btn syki-plugin-btn';
          if (spec && spec.id) btn.dataset.pluginAction = String(spec.id);
          const labelSpan = document.createElement('span');
          labelSpan.textContent = (spec && spec.label) ? String(spec.label) : (spec && spec.id ? String(spec.id) : 'Plugin');
          btn.appendChild(labelSpan);
          const badgeSpan = document.createElement('span');
          badgeSpan.className = 'syki-plugin-badge';
          if (spec && spec.badge) badgeSpan.textContent = ' ' + String(spec.badge);
          btn.appendChild(badgeSpan);
          if (spec && typeof spec.run === 'function') {
            btn.addEventListener('click', () => { Promise.resolve(spec.run()).catch(() => {}); });
            if (spec.id) registeredCommands.set(String(spec.id), spec.run);
            if (spec.pluginId && spec.id) registeredCommands.set(String(spec.pluginId) + ':' + String(spec.id), spec.run);
          }
          if (bar) bar.appendChild(btn);
          return {
            update(patch) {
              if (!patch || typeof patch !== 'object') return;
              if (typeof patch.label === 'string') labelSpan.textContent = patch.label;
              if (typeof patch.badge === 'string') badgeSpan.textContent = patch.badge ? ' ' + patch.badge : '';
              if (typeof patch.disabled === 'boolean') btn.disabled = patch.disabled;
            },
            dispose() {
              btn.remove();
              if (spec && spec.id) registeredCommands.delete(String(spec.id));
              if (spec && spec.pluginId && spec.id) registeredCommands.delete(String(spec.pluginId) + ':' + String(spec.id));
            },
          };
        },
        registerCommand: (payload) => {
          const id = payload && payload.id ? String(payload.id) : '';
          if (id && payload && typeof payload.run === 'function') {
            registeredCommands.set(id, payload.run);
          }
          return {
            dispose() {
              if (id) registeredCommands.delete(id);
            },
          };
        },
        storage: {
          get: async (key) => {
            try {
              const raw = localStorage.getItem('syki:plugin:storage:' + String(key));
              return raw === null ? undefined : JSON.parse(raw);
            } catch (_) {
              return undefined;
            }
          },
          set: async (key, val) => {
            try {
              localStorage.setItem('syki:plugin:storage:' + String(key), JSON.stringify(val));
            } catch (_) {}
          },
        },
      };

      const filterAllowedPluginPermissions = (perms) => {
        if (window.SykiPluginRuntime && typeof window.SykiPluginRuntime.filterAllowedPermissions === 'function') {
          return window.SykiPluginRuntime.filterAllowedPermissions(perms);
        }
        const allowedExact = new Set(['llm', 'decision', 'voice', 'meeting', 'vision', 'image', 'semantic', 'pty']);
        if (!Array.isArray(perms)) return [];
        const out = [];
        for (const raw of perms) {
          const p = typeof raw === 'string' ? raw.trim() : '';
          const ok = allowedExact.has(p) || (p.startsWith('shell:') && /^[A-Za-z0-9._-]+$/.test(p.slice(6)));
          if (ok && !out.includes(p)) out.push(p);
        }
        return out;
      };

      deps.pluginManager = {
        async policyCheck(entry) {
          if (!entry || !entry.id) return { allowed: false, reason: 'Missing plugin id' };
          if (!window.backend || typeof window.backend.evaluatePluginLoad !== 'function') {
            return { allowed: false, reason: 'Plugin trust policy backend unavailable' };
          }
          const res = await window.backend.evaluatePluginLoad(String(entry.id));
          if (!res || typeof res !== 'object') {
            return { allowed: false, reason: 'Invalid policy response' };
          }
          if (res.allowed === true) {
            return {
              allowed: true,
              permissions: filterAllowedPluginPermissions(res.grantedPermissions),
            };
          }
          const verdict = String(res.verdict || '').toLowerCase();
          if (
            verdict === 'ask'
            && res.sha256
            && typeof window.confirm === 'function'
            && typeof window.backend.approvePlugin === 'function'
          ) {
            const requested = filterAllowedPluginPermissions(
              Array.isArray(res.requestedPermissions) ? res.requestedPermissions : entry.requestedPermissions
            );
            const permText = requested.length > 0 ? requested.join(', ') : '(none)';
            const msg = 'Plugin "' + String(entry.name || entry.id) + '" requires approval before loading.\n\n'
              + 'SHA-256: ' + String(res.sha256) + '\n'
              + 'Requested permissions: ' + permText + '\n'
              + (res.reason ? '\n' + String(res.reason) + '\n' : '')
              + '\nAllow and trust this plugin with these permissions?';
            if (window.confirm(msg)) {
              await window.backend.approvePlugin(String(entry.id), String(res.sha256), requested);
              return { allowed: true, permissions: requested };
            }
          }
          return { allowed: false, reason: res.reason || 'Blocked by plugin trust policy' };
        },
      };

      const platform = window.SykiBootstrap.createSykiPlatform(deps);
      pluginPlatformState = { platform, registeredCommands };
      return pluginPlatformState;
    });
    return pluginPlatformPromise;
  }

  function initPluginPlatform() {
    if (!window.__sykiPlugins) {
      window.__sykiPlugins = {
        async list() {
          const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
          const hasAny = preloadExt && !preloadExt.safeMode && Array.isArray(preloadExt.plugins) && preloadExt.plugins.length > 0;
          if (!pluginPlatformState && !hasAny) return [];
          const { platform } = await ensurePluginPlatform();
          return platform.pluginManager.getStatus();
        },
        async status(pluginId) {
          const all = await window.__sykiPlugins.list();
          if (pluginId) {
            const found = all.find((p) => p.id === pluginId);
            if (!found) throw new Error('plugin not found: ' + pluginId);
            return found;
          }
          return all;
        },
        async reload(pluginId) {
          const { platform } = await ensurePluginPlatform();
          return await platform.pluginManager.reload(pluginId, Date.now());
        },
        async remove(pluginId) {
          if (!pluginPlatformState) return;
          const { platform } = pluginPlatformState;
          if (platform && platform.pluginManager && typeof platform.pluginManager.remove === 'function') {
            platform.pluginManager.remove(pluginId);
          }
        },
        async prune(validIds) {
          if (!pluginPlatformState) return;
          const { platform } = pluginPlatformState;
          if (platform && platform.pluginManager && typeof platform.pluginManager.prune === 'function') {
            platform.pluginManager.prune(validIds);
          }
        },
        async getCommandMeta(commandId) {
          const { platform } = await ensurePluginPlatform();
          if (platform && platform.syki && platform.syki.sys && typeof platform.syki.sys.getCommandMeta === 'function') {
            return platform.syki.sys.getCommandMeta(String(commandId));
          }
          return null;
        },
        async run(commandId, args) {
          const { platform, registeredCommands } = await ensurePluginPlatform();
          const id = String(commandId);
          if (platform && platform.syki && platform.syki.sys && typeof platform.syki.sys.runCommand === 'function') {
            try {
              return await platform.syki.sys.runCommand(id, args, { viaRpc: true });
            } catch (err) {
              if (!err || err.code !== 'COMMAND_NOT_FOUND') throw err;
            }
          }
          const fn = registeredCommands.get(id);
          if (typeof fn !== 'function') {
            throw new Error('unknown plugin command: ' + commandId);
          }
          return await fn(args);
        },
      };
    }

    const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
    if (preloadExt && !preloadExt.safeMode && Array.isArray(preloadExt.plugins) && preloadExt.plugins.length > 0) {
      setTimeout(() => {
        ensurePluginPlatform()
          .then(({ platform }) => platform.pluginManager.loadAll(preloadExt.plugins))
          .catch((err) => { console.warn('Plugin loadAll failed:', err); });
      }, BOOT_POLICY.pluginBootDelayMs);
    }
  }

  function syncQcThemeCacheIfNeeded() {
    const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
    if (!preloadExt || !preloadExt.hasUserCss || preloadExt.safeMode) return;
    if (!window.backend || typeof window.backend.saveQcThemeCache !== 'function') return;
    const saveFn = (snapshot) => {
      try { Promise.resolve(window.backend.saveQcThemeCache(JSON.stringify(snapshot))).catch(() => {}); } catch (_) {}
    };
    if (window.ExtThemeSync && typeof window.ExtThemeSync.syncQcThemeIfNeeded === 'function') {
      window.ExtThemeSync.syncQcThemeIfNeeded(window, saveFn);
      return;
    }
    try {
      const style = window.getComputedStyle(document.body || document.documentElement);
      const pick = (v) => style.getPropertyValue(v).trim();
      const snapshot = {
        isDark: !document.body.classList.contains('look-paper'),
        bg: pick('--bg-modal'),
        field: pick('--bg-field'),
        border: pick('--border-color'),
        btn: pick('--bg-btn'),
        btnSave: pick('--accent-color'),
        text: pick('--text-main'),
        textOnSave: pick('--text-on-accent'),
        hint: pick('--text-muted'),
      };
      saveFn(snapshot);
    } catch (_) {}
  }

  initApp();
  initPluginPlatform();
  if (window.__sykiPreload && window.__sykiPreload.ext && window.__sykiPreload.ext.hasUserCss && !window.__sykiPreload.ext.safeMode) {
    setTimeout(syncQcThemeCacheIfNeeded, BOOT_POLICY.deferredScriptDelayMs + 50);
  }
  if (window.FileAnchor && typeof window.FileAnchor.init === 'function') {
    window.FileAnchor.init();
  }
  scheduleDeferredBootScripts();
})();
