// MD-Notepad Core Application Bootstrap Coordinator
// Shares state with frontend/js/features/*.js via the explicit SykiApp context object.
(function () {
  const SykiApp = (typeof window !== 'undefined' ? (window.SykiApp = Object.create(null)) : Object.create(null));
  const __features = (typeof window !== 'undefined' && window.SykiFeatures) || {};
  with (SykiApp) {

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
  let closedTabs = [];
  let recentFiles = [];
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
  const CURSOR_AURA_IDLE_DELAY = 700;

  // Hidden off-screen caret-measurement mirrors, one per editor (see
  // getCharPixelCoords). Declared here so early callers such as applyFontSize()
  // can invalidate them before that function is reached.
  const charMirrors = new WeakMap(); // editor -> { mirror, span, width, generation, paddingY, lineHeight, rowPitch, cachedText, cachedLineText, textNode, range, idleTimer }
  const CHAR_MIRROR_IDLE_CLEAR_MS = 3000;
  let charMirrorGeneration = 0;

  function clearCharPixelMirrorEntry(entry) {
    if (!entry) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.cachedText = null;
    entry.cachedLineText = null;
    entry.textNode = null;
    if (entry.mirror) entry.mirror.textContent = '';
  }

  function scheduleCharPixelMirrorIdleClear(entry) {
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      entry.cachedText = null;
      entry.cachedLineText = null;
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
    for (const ed of [typeof editorEl !== 'undefined' ? editorEl : null, typeof editorSecondary !== 'undefined' ? editorSecondary : null]) {
      if (ed && ed.__sykiVirtualEditor && typeof ed.__sykiVirtualEditor.invalidateMetrics === 'function') {
        ed.__sykiVirtualEditor.invalidateMetrics();
      }
    }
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
      mermaidFlowDirection: 'auto', // flowchart direction in preview: auto | TD | LR
      mermaidTextStyle: 'default', // diagram text preset in preview: default | large | bold | mono | accent
      mermaidBgStyle: 'auto', // diagram background preset in preview: auto | light | dark | grid | transparent
      sykiDiagramEnabled: false, // ON: force local syki-diagram (syki-dsl v1) | OFF: normal text model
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
    : (typeof navigator !== 'undefined' && !!navigator && /Mac|iPhone|iPod|iPad/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.userAgent || ''));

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
    reopenClosedTab: 'Ctrl+Shift+T',
    exportPlainText: '',
    find: 'Ctrl+F',
    searchScraps: 'Ctrl+Shift+F',
    replace: 'Ctrl+H',
    gotoLine: 'Ctrl+G',
    gotoHeading: 'Ctrl+Shift+G',
    quickPick: 'Ctrl+Shift+P',
    insertDate: 'F5',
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
    reopenClosedTab: 'Cmd+Shift+T',
    exportPlainText: '',
    find: 'Cmd+F',
    searchScraps: 'Cmd+Shift+F',
    replace: 'Cmd+Option+F',
    gotoLine: 'Cmd+G',
    gotoHeading: 'Cmd+Shift+G',
    quickPick: 'Cmd+Shift+P',
    insertDate: 'Cmd+Shift+I',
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

  // The look (ink / paper), the accent and the editor font (js/appearance.js): config.appearance, with config.general.theme as the
  // accent of a config that has none. Applying writes only what differs, so the default look writes nothing at start-up.
  // True while the Settings dialog shows a look, accent or font that is not saved (Cancel puts the saved one back).
  let appearancePreviewing = false;

  function refreshEditorFontMetrics() {
    hideCursorAura(true);
    triggerCursorAuraDebounced();
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks();
    if (window.LineGutter && window.LineGutter.invalidate) {
      window.LineGutter.invalidate(editorEl);
      if (editorSecondary) window.LineGutter.invalidate(editorSecondary);
    }
    if (editorEl && editorEl.__sykiVirtualEditor && typeof editorEl.__sykiVirtualEditor.invalidateMetrics === 'function') {
      editorEl.__sykiVirtualEditor.invalidateMetrics();
    }
    if (editorSecondary && editorSecondary.__sykiVirtualEditor && typeof editorSecondary.__sykiVirtualEditor.invalidateMetrics === 'function') {
      editorSecondary.__sykiVirtualEditor.invalidateMetrics();
    }
    scheduleUpdateLineNumbers();
    scheduleUpdateSecondaryLineNumbers();
  }

  function syncAutoTitleFromHead(tab, headSlice) {
    tab._lastTitleHead = headSlice;
    const newTitle = deriveTitleFromContent(headSlice);
    if (newTitle && tab.title !== `${newTitle}.md`) {
      tab.title = `${newTitle}.md`;
      syncSecondaryTitle(tab);
      patchTabItem(tab.id);
      updateHeaderTitle();
    }
  }

  function exitPrimaryPreviewForSplit() {
    if (isPreviewMode) {
      isPreviewMode = false;
      previewPane.classList.add('hidden');
      editorPane.classList.remove('hidden');
      if (btnTogglePreview) btnTogglePreview.classList.remove('active');
    }
    applyViewMode();
  }

  function stripPreviewOnlyMarkdown(raw) {
    let text = raw == null ? '' : String(raw);
    if (window.HtmlComments && text.indexOf('<!--') !== -1) {
      text = window.HtmlComments.removeComments(text);
    }
    if (window.FileAnchor && typeof window.FileAnchor.stripHistoryLinks === 'function') {
      text = window.FileAnchor.stripHistoryLinks(text);
    }
    return text;
  }

  function reopenCliFilterAfterError(verdict, cmdStr) {
    cliBadgeVerdict = verdict;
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

  function scrollEditorAndSyncGutter(editor, targetScroll) {
    editor.scrollTop = targetScroll;
    if (editor === editorSecondary) {
      cachedSecondaryScrollTop = targetScroll;
      if (secondaryLineNumbers && !(editorSecondary && editorSecondary.__sykiVirtualEditor)) {
        secondaryLineNumbers.scrollTop = targetScroll;
        lastSyncedSecondaryGutterScrollTop = targetScroll;
      }
    } else {
      cachedPrimaryScrollTop = targetScroll;
      if (lineNumbersEl && !(editorEl && editorEl.__sykiVirtualEditor)) {
        lineNumbersEl.scrollTop = targetScroll;
        lastSyncedPrimaryGutterScrollTop = targetScroll;
      }
    }
  }

  function positionAndOpenSubmenu(item, submenu, defaultWidth, defaultHeight, openOpts, opts) {
    submenu.classList.remove('hidden');
    item.setAttribute('aria-expanded', 'true');
    const itemRect = item.getBoundingClientRect();
    const subWidth = submenu.offsetWidth || defaultWidth;
    const subHeight = submenu.offsetHeight || defaultHeight;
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
        window.MenuA11y.openMenu(submenu, openOpts);
      } else {
        window.MenuA11y.syncMenu(submenu);
      }
    }
  }

  function appendOverflowToolIconAndLabel(item, srcBtn) {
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
    return rawTitle;
  }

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
      refreshEditorFontMetrics();
    }
    if (changed.boundary || changed.look) {
      if (typeof applySplitRatio === 'function') applySplitRatio();
    }
    if (changed.look) refreshDiagramsForLook();
    if (!appearancePreviewing && (changed.look || changed.accent || changed.highContrast)) {
      syncQcThemeCacheIfNeeded();
      if (agentController && typeof agentController.syncTheme === 'function') {
        agentController.syncTheme();
      }
    }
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
    const leftScroll = document.getElementById('tabs-scroll');
    if (leftScroll) {
      if (on) leftScroll.scrollTop = 0;
      else leftScroll.scrollLeft = 0;
    }
    if (tabOverflow) {
      if (tabOverflow.isListOpen && tabOverflow.isListOpen()) tabOverflow.closeList(false);
      if (!bootInitializing) notifyTabOverflow();
      if (typeof tabOverflow.refresh === 'function') tabOverflow.refresh();
    }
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
    const wasPreviewing = appearancePreviewing;
    appearancePreviewing = false;
    applyTabBarTop();
    applyTabDock();
    applyTabStripWidth();
    let changed = null;
    if (window.Appearance) {
      const ap = window.Appearance.fromConfig(config);
      changed = applyAppearance(ap);
      rememberLook(ap);
    } else if (typeof invalidateCharPixelMirrors === 'function') invalidateCharPixelMirrors();
    const syncedInApply = !!(changed && (changed.look || changed.accent || changed.highContrast));
    if (wasPreviewing && !syncedInApply) {
      syncQcThemeCacheIfNeeded();
    }
    if (!syncedInApply && agentController && typeof agentController.syncTheme === 'function') {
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
    if (
      typeof window !== 'undefined' &&
      window.SykiI18n &&
      typeof window.SykiI18n.hasLocale === 'function' &&
      typeof window.SykiI18n.ensureLocale === 'function' &&
      !window.SykiI18n.hasLocale(lang)
    ) {
      window.SykiI18n.ensureLocale(lang)
        .then(() => {
          const activeLang = (config.general && config.general.language) || 'en';
          if (activeLang === lang) {
            applyLanguage();
          }
        })
        .catch(() => {});
      return;
    }
    if (document.documentElement.lang !== lang) document.documentElement.lang = lang;

    if (deferHiddenModals) {
      deferredModalI18nPending = true;
      if (!(bootInitializing && lang === 'en')) {
        const shellIds = ['skip-to-editor', 'workspace-heading', 'voice-recovery-bar', 'toolbar', 'tab-index-left', 'tab-index-right', 'status-bar', 'editor-pane', 'secondary-pane-header'];
        for (let i = 0; i < shellIds.length; i++) {
          const el = document.getElementById(shellIds[i]);
          if (el) translateDomSubtree(el, true);
        }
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
    updateActionStatus();
    if (btnTogglePreview) btnTogglePreview.title = formatTogglePreviewTitle();
    if (btnToggleSplit) btnToggleSplit.title = formatTitleWithShortcut(t('splitViewTitle'), 'toggleSplit');
    if (btnHeaderOverflow) {
      const moreLabel = t('headerMoreActionsTitle');
      btnHeaderOverflow.title = moreLabel;
      btnHeaderOverflow.setAttribute('aria-label', moreLabel);
    }
    if (headerOverflowMenu) {
      headerOverflowMenu.setAttribute('aria-label', t('headerMoreActionsTitle'));
    }
    if (statOverflowBtn) {
      statOverflowBtn.textContent = t('statOverflowBtn');
    }
    if (statusOverflowMenu) {
      statusOverflowMenu.setAttribute('aria-label', t('statOverflowTitle'));
      if (!statusOverflowMenu.classList.contains('hidden') && typeof renderStatusOverflowMenu === 'function') {
        renderStatusOverflowMenu();
      }
    }
    if (!bootInitializing && typeof refreshInlinePromptSuggestions === 'function') {
      const curTabForAsk = typeof getActiveTab === 'function' ? getActiveTab() : null;
      refreshInlinePromptSuggestions(curTabForAsk ? curTabForAsk.path : '');
    }
    if (!bootInitializing && typeof recomputeHeaderOverflow === 'function') recomputeHeaderOverflow();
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
    if (typeof updatePluginStatusPill === 'function') updatePluginStatusPill();
    if (typeof refreshPluginsHub === 'function' && document.getElementById('plugins-list')) {
      refreshPluginsHub();
    }
    // Icon-only buttons are named by their (translated) title: name them again.
    if (!bootInitializing && window.A11y) {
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
  const editorEl = (window.VirtualEditor && typeof window.VirtualEditor.mount === 'function')
    ? window.VirtualEditor.mount(document.getElementById('editor'))
    : document.getElementById('editor');
  const cursorAuraEl = document.getElementById('cursor-aura');
  const ghostOverlayEl = document.getElementById('ghost-overlay');
  const lineNumbersEl = document.getElementById('line-numbers');

  // Secondary Pane Elements (lazy — hydrated on first split/preview/agent open)
  let secondaryPane = null;
  let secondaryPaneHeader = null;
  let secondaryPaneTitle = null;
  let btnSecondarySync = null;
  let btnSecondaryMode = null;
  let btnSecondaryAgent = null;
  let btnSecondaryPrint = null; // printer button of the side preview (see startPrint)
  let btnSecondaryOverflow = null;
  const secondaryPaneOverflowMenu = document.getElementById('secondary-pane-overflow-menu');
  let btnSecondaryClose = null;
  let secondaryPreviewBadge = null;
  let secondaryEditorPane = null;
  let secondaryLineNumbers = null;
  let editorSecondary = null;
  let secondaryPreviewPane = null;
  let secondaryAgentPane = null;
  let agentController = null;
  let agentBridge = null;
  const paneResizer = document.getElementById('pane-resizer');
  let ctxOpenToSide = document.getElementById('ctx-open-to-side');
  let ctxPreviewSide = document.getElementById('ctx-preview-side');
  let ctxSaveAs = document.getElementById('ctx-save-as');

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

  let contextMenu = document.getElementById('context-menu');
  // Lazy modal DOM accessors: hidden modals are hydrated on first open via ensureModalHydrated().
  const getSettingsModal = () => document.getElementById('settings-modal');

  // Settings tab elements (5-tab architecture: general, model, media, tools, shortcuts)
  const getTabBtnGeneral = () => document.getElementById('tab-btn-general');
  const getTabBtnModel = () => document.getElementById('tab-btn-model');
  const getTabBtnMedia = () => document.getElementById('tab-btn-media');
  const getTabBtnTools = () => document.getElementById('tab-btn-tools');
  const getTabBtnShortcuts = () => document.getElementById('tab-btn-shortcuts');
  const btnHelp = document.getElementById('btn-help');
  const helpUpdateBadge = document.getElementById('help-update-badge');
  let helpMenu = null;
  let helpMenuUpdate = null;
  let helpMenuUpdateText = null;
  let btnHelpMenuNotes = null;
  let btnHelpMenuWelcome = null;
  let btnHelpMenuShortcuts = null;
  let btnHelpMenuAbout = null;

  const getPaneGeneral = () => document.getElementById('pane-general');
  const getPaneModel = () => document.getElementById('pane-model');
  const getPaneMedia = () => document.getElementById('pane-media');
  const getPaneTools = () => document.getElementById('pane-tools');
  const getPaneShortcuts = () => document.getElementById('pane-shortcuts');
  const getShortcutsListBody = () => document.getElementById('shortcuts-list-body');
  const getBtnResetShortcuts = () => document.getElementById('btn-reset-shortcuts');

  const btnSearchScraps = document.getElementById('btn-search-scraps');
  const getScrapsSearchModal = () => document.getElementById('scraps-search-modal');
  const getScrapsSearchInput = () => document.getElementById('scraps-search-input');
  const getScrapsSearchResults = () => document.getElementById('scraps-search-results');
  let lastPipedCwd = '';

  // Find & Replace Elements (lazy — hydrated on first open)
  let findReplaceBar = null;
  let findInput = null;
  let findCount = null;
  let findScopeBadge = null;
  let btnToggleReplace = null;
  let btnFindCase = null;
  let btnFindWord = null;
  let btnFindRegex = null;
  let btnFindPrev = null;
  let btnFindNext = null;
  let btnFindClose = null;
  let replaceRow = null;
  let replaceInput = null;
  let btnReplaceOne = null;
  let btnReplaceAll = null;

  // Ask Bar Elements (Ctrl+L; lazy — hydrated on first open)
  let inlinePromptBar = null;
  let inlinePromptBadge = null;
  let btnInlineDiagramMode = null;
  let inlinePromptDiagramScope = null;
  let inlinePromptDiagramSetup = null;
  let inlinePromptDiagramActions = null;
  let btnInlineDiagramInstall = null;
  let btnInlineDiagramDismiss = null;
  let inlinePromptDiagramProgress = null;
  let inlinePromptDiagramStatus = null;
  let inlinePromptDiagramBar = null;
  let btnInlineDiagramCancel = null;
  let inlinePromptInput = null;
  let inlinePromptTarget = null;
  let inlinePromptHint = null;
  let btnInlinePromptSend = null;
  let inlinePromptSetup = null;
  let btnInlinePromptSetup = null;
  let inlinePromptChoice = null;
  let inlinePromptError = null;
  let inlinePromptErrorText = null;
  let inlinePromptErrorDetail = null;
  let inlinePromptErrorDetails = null;
  let btnInlinePromptRetry = null;
  let btnInlinePromptErrorSettings = null;
  let btnInlinePromptClose = null;
  let inlinePromptDest = null;
  let inlinePromptDestText = null;
  let inlinePromptConsent = null;
  let inlinePromptConsentText = null;
  let btnInlinePromptConsentAllow = null;
  let btnInlinePromptConsentCancel = null;
  const getBtnForgetCloudConsent = () => document.getElementById('btn-forget-cloud-consent');

  // Command Bar Elements (Ctrl+E; lazy — hydrated on first open)
  let cliFilterBar = null;
  let cliFilterBadge = null;
  let cliFilterInput = null;
  let btnCliFilterSend = null;
  let btnCliFilterClose = null;
  let btnCliFilterExpand = null;
  let cliFilterPreview = null;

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
  function handleConfirmModalEnterKey(e, els, cleanup, actions) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    const focused = document.activeElement;
    if (focused === els.dontSave) cleanup(actions.dontSave);
    else if (actions.ok && focused === els.ok) cleanup(actions.ok);
    else if (focused === els.cancel || focused === els.close) cleanup('cancel');
    else cleanup(actions.primary);
  }
  const getConfirmModal = () => document.getElementById('confirm-modal');
  const getConfirmModalMessage = () => document.getElementById('confirm-modal-message');
  const getConfirmModalDiff = () => document.getElementById('confirm-modal-diff');
  const getConfirmModalSave = () => document.getElementById('confirm-modal-save');
  const getConfirmModalDontSave = () => document.getElementById('confirm-modal-dontsave');
  const getConfirmModalOk = () => document.getElementById('confirm-modal-ok');
  const getConfirmModalCancel = () => document.getElementById('confirm-modal-cancel');
  const getConfirmModalClose = () => document.getElementById('confirm-modal-close');

  // The Save / Don't Save / Cancel dialog and customConfirm show the same modal, so only one of them can own it at a time.
  // confirmModalRelease closes the owner (as Cancel). A second request while the modal is up (a repeated Ctrl+W, key repeat, a
  // second close request) is refused instead of stacking another key listener and taking the buttons over: the first dialog would
  // be orphaned, its window listener would stay, and it would answer a later Enter, discarding a tab.
  let confirmModalRelease = null;
  let confirmModalHydrating = false;
  // A plain Enter does not answer the Save dialog in its first moments: when something other than the person's own
  // keystroke opened it (an agent's tab.close while they type), the keys they were already typing would answer it unseen.
  // Clicks and Esc work at once.
  const CONFIRM_KEY_GRACE_MS = 400;

  function reorderConfirmFooterButtons(buttons) {
    const first = buttons.find((el) => el && el.parentNode && typeof el.parentNode.appendChild === 'function');
    if (!first) return;
    const footer = first.parentNode;
    buttons.forEach((el) => {
      if (el && el.parentNode === footer) footer.appendChild(el);
    });
  }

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
      diff: getConfirmModalDiff(),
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
        if (els.diff) {
          els.diff.classList.add('hidden');
          els.diff.textContent = '';
        }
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
        // Ctrl / Alt / Cmd combinations (Ctrl+Enter, Alt+Enter, Cmd+Enter ...) are ordinary shortcuts, never an answer.
        if (e.ctrlKey || e.altKey || e.metaKey || e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return; // a held key is not an answer
        if (Date.now() - openedAt < CONFIRM_KEY_GRACE_MS) return; // typed before the dialog could be read: swallowed, not an answer
        // Enter presses the button that has the focus (Save when the focus is somewhere else).
        const focused = document.activeElement;
        if (focused && focused === els.dontSave) cleanup('dontsave');
        else if (focused && (focused === els.cancel || focused === els.close)) cleanup('cancel');
        else cleanup('save');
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
        if (e.ctrlKey || e.altKey || e.metaKey || e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        const focused = document.activeElement;
        if (o.safeDefault) {
          cleanup(focused === els.ok);
        } else if (focused && (focused === els.cancel || focused === els.close)) {
          cleanup(false);
        } else {
          cleanup(true);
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

  let deferredBootJsPromise = null;
  let deferredBootPostInitDone = false;
  function onDeferredBootScriptsLoaded() {
    if (deferredBootPostInitDone) return;
    deferredBootPostInitDone = true;
    if (typeof document !== 'undefined') {
      if (deferredMenusHydrated) {
        if (typeof bindDeferredMenuSubmenus === 'function') bindDeferredMenuSubmenus();
        if (typeof bindDeferredFormatSubmenu === 'function') bindDeferredFormatSubmenu();
      }
      if (window.A11y) {
        if (typeof window.A11y.init === 'function') window.A11y.init(document);
        if (typeof window.A11y.refresh === 'function') window.A11y.refresh();
        if (typeof window.A11y.syncEditorExitHint === 'function') {
          const exitKey = formatShortcutForDisplay((config && config.shortcuts && config.shortcuts.focusChrome) || 'F6');
          window.A11y.syncEditorExitHint(document, exitKey);
        }
      } else if (window.MenuA11y && typeof window.MenuA11y.refresh === 'function') {
        window.MenuA11y.refresh(document);
      }
    }
  }

  function ensureDeferredBootScripts() {
    const jsUrl = typeof window !== 'undefined' ? window.__bootDeferredURL : '';
    if (!jsUrl || window.__bootDeferredJSLoaded) {
      return Promise.resolve();
    }
    if (deferredBootJsPromise) return deferredBootJsPromise;
    deferredBootJsPromise = loadScript(jsUrl)
      .then(() => {
        window.__bootDeferredJSLoaded = true;
        onDeferredBootScriptsLoaded();
      })
      .catch((err) => {
        deferredBootJsPromise = null;
        throw err;
      });
    return deferredBootJsPromise;
  }

  // 35 on-demand idle feature scripts grouped by feature area (removed from startup index.html)
  const FEATURE_SCRIPTS = {
    settings: [
      'js/settings_compact.js?v=1.0.1',
      'js/model_lifecycle.js?v=1.0.0',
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
      'js/blob_base64.js?v=1.0.0',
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
      'js/syki_dsl_compiler.js?v=1.0.0',
      'js/syki_diagram.js?v=1.0.0',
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
      'js/syki_dsl_compiler.js?v=1.0.0',
      'js/syki_diagram.js?v=1.0.0',
      'js/preview_images.js?v=1.0.1',
      'js/drop_zones.js?v=1.0.1',
      'js/line_operations.js?v=1.0.1',
      'js/comment_toggle.js?v=1.0.1',
      'js/html_comments.js?v=1.0.1',
      'js/editor_zoom.js?v=1.0.1',
      'js/blob_base64.js?v=1.0.0',
      'js/file_anchor.js?v=1.1.0',
      'js/markdown_editing.js?v=1.0.0',
    ],
    outline: [
      'js/heading_slug.js?v=1.0.0',
      'js/doc_outline.js?v=1.0.0',
    ],
  };

  const featureLoadPromises = new Map();
  function ensureFeature(featureName) {
    if (featureLoadPromises.has(featureName)) return featureLoadPromises.get(featureName);
    const scripts = FEATURE_SCRIPTS[featureName];
    if (!scripts || scripts.length === 0) return Promise.resolve();
    const promise = (async () => {
      await ensureDeferredBootScripts();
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
  function ensureModalHydrated(modalId, partialPath, onHydrated, options) {
    const existing = document.getElementById(modalId);
    if (existing) {
      if (typeof onHydrated === 'function') onHydrated(existing);
      return Promise.resolve(existing);
    }
    if (modalHydrationPromises.has(modalId)) return modalHydrationPromises.get(modalId);
    const opts = options || {};
    const promise = (async () => {
      await Promise.all([ensureDeferredBootCss(), ensureDeferredBootScripts()]);
      const resp = await fetch(partialPath);
      if (!resp.ok) throw new Error(`Failed to load partial ${partialPath}: HTTP ${resp.status}`);
      const html = await resp.text();
      let modalEl = document.getElementById(modalId);
      if (!modalEl) {
        const tpl = document.createElement('template');
        tpl.innerHTML = html.trim();
        const insertAfterEl = typeof opts.insertAfter === 'string'
          ? document.getElementById(opts.insertAfter)
          : opts.insertAfter;
        if (insertAfterEl && insertAfterEl.parentNode) {
          insertAfterEl.parentNode.insertBefore(tpl.content, insertAfterEl.nextSibling);
        } else {
          const host = (typeof opts.container === 'string'
            ? document.getElementById(opts.container)
            : opts.container) || document.getElementById('app') || document.body;
          host.appendChild(tpl.content);
        }
        modalEl = document.getElementById(modalId);
      }
      if (modalEl) {
        translateDomSubtree(modalEl, !!opts.skipTitles);
        if (typeof updateShortcutLabels === 'function') updateShortcutLabels();
        if (typeof onHydrated === 'function') onHydrated(modalEl);
        if (window.A11y && typeof window.A11y.refresh === 'function') {
          window.A11y.refresh(document);
        } else if (window.MenuA11y && typeof window.MenuA11y.refresh === 'function') {
          window.MenuA11y.refresh(document);
        }
      }
      return modalEl;
    })().catch((err) => {
      modalHydrationPromises.delete(modalId);
      throw err;
    });
    modalHydrationPromises.set(modalId, promise);
    return promise;
  }

  if (window.TaskManager && typeof window.TaskManager.setPanelHydrator === 'function') {
    window.TaskManager.setPanelHydrator(() => ensureModalHydrated('running-tasks-panel', 'partials/running-tasks-panel.html'));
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
          tasks.push(
            loadScript('js/heading_slug.js?v=1.0.0').then(() => loadScript('js/preview_markdown.js'))
          );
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
            if (typeof window.PreviewMarkdown.installCjkEmphasisRules === 'function') {
              window.PreviewMarkdown.installCjkEmphasisRules(mdInstance);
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

  let imageDrawLoadingPromise = null;
  async function ensureImageDrawLibrary() {
    if (window.ImageDraw) return;
    if (imageDrawLoadingPromise) return imageDrawLoadingPromise;
    imageDrawLoadingPromise = loadScript('js/image_draw.js')
      .catch((e) => {
        console.warn('ImageDraw script load error:', e);
      })
      .finally(() => {
        imageDrawLoadingPromise = null;
      });
    return imageDrawLoadingPromise;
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

  function getMermaidStyleOpts() {
    const g = (config && config.general) || {};
    return {
      flowDirection: window.MermaidTone ? window.MermaidTone.normalizeFlowDirection(g.mermaidFlowDirection) : 'auto',
      textStyle: window.MermaidTone ? window.MermaidTone.normalizeTextStyle(g.mermaidTextStyle) : 'default',
      bgStyle: window.MermaidTone ? window.MermaidTone.normalizeBgStyle(g.mermaidBgStyle) : 'auto'
    };
  }

  let pendingMermaidFocusRestore = null;
  let mermaidFocusRestoreSeq = 0;

  function captureMermaidFocusTarget() {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement || typeof active.closest !== 'function') {
      return null;
    }
    const card = active.closest('.mermaid-card');
    if (!card) return null;
    let pane = null;
    if (previewPane && previewPane.contains(card)) {
      pane = previewPane;
    } else if (typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane && secondaryPreviewPane.contains(card)) {
      pane = secondaryPreviewPane;
    } else if (secondaryAgentPane && secondaryAgentPane.contains(card)) {
      pane = secondaryAgentPane;
    }
    if (!pane) return null;
    const cards = Array.prototype.slice.call(pane.querySelectorAll('.mermaid-card'));
    const cardIndex = cards.indexOf(card);
    if (cardIndex < 0) return null;
    return {
      pane: pane,
      cardIndex: cardIndex,
      seq: ++mermaidFocusRestoreSeq,
      bound: false
    };
  }

  function clearMermaidFocusIfPending(pane, cardIndex, restoreSeq) {
    if (!pendingMermaidFocusRestore) return;
    if (pendingMermaidFocusRestore.pane !== pane) return;
    if (restoreSeq && pendingMermaidFocusRestore.seq !== restoreSeq) return;
    if (cardIndex !== null && cardIndex !== undefined && pendingMermaidFocusRestore.cardIndex !== cardIndex) return;
    pendingMermaidFocusRestore = null;
  }

  function restoreMermaidFocusIfPending(pane, cardIndex, container, restoreSeq) {
    if (!pendingMermaidFocusRestore) return;
    if (pendingMermaidFocusRestore.pane !== pane) return;
    if (restoreSeq && pendingMermaidFocusRestore.seq !== restoreSeq) return;
    if (pendingMermaidFocusRestore.cardIndex !== cardIndex) return;
    pendingMermaidFocusRestore = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && active.isConnected !== false) {
      return;
    }
    const styleBtn = container && typeof container.querySelector === 'function'
      ? container.querySelector('.mermaid-style-btn')
      : null;
    if (styleBtn && typeof styleBtn.focus === 'function') {
      styleBtn.focus();
    }
  }

  function redrawAllMermaidPreviews() {
    pendingMermaidFocusRestore = captureMermaidFocusTarget();
    mermaidAppliedTone = null;
    // The note text did not change, so the incremental preview would treat every section as clean and skip
    // the diagrams: drop its cache so the next render redraws them with the new style.
    if (window.PreviewIncremental && typeof window.PreviewIncremental.resetPaneState === 'function') {
      window.PreviewIncremental.resetPaneState(previewPane);
      if (typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane) {
        window.PreviewIncremental.resetPaneState(secondaryPreviewPane);
      }
    }
    renderPreview();
    renderSecondaryPreview();
    if (secondaryAgentPane && secondaryAgentPane.querySelector('.agent-mermaid-overlay')) {
      showAgentMermaidOverlay();
    }
  }

  // (Re)initialises Mermaid when the diagram tone/text/background settings change. Returns the tone in force.
  function applyMermaidTone() {
    const styleOpts = getMermaidStyleOpts();
    const tone = window.MermaidTone.resolveEffectiveTone
      ? window.MermaidTone.resolveEffectiveTone(config.general && config.general.mermaidTone, currentLook(), styleOpts)
      : window.MermaidTone.resolveTone(config.general && config.general.mermaidTone, currentLook());
    const cacheKey = `${tone}|${styleOpts.textStyle}|${styleOpts.bgStyle}`;
    if (window.mermaid && mermaidAppliedTone !== cacheKey) {
      window.mermaid.initialize(window.MermaidTone.mermaidConfig(config.general && config.general.mermaidTone, readMermaidPalette(), currentLook(), styleOpts));
      mermaidAppliedTone = cacheKey;
    }
    return tone;
  }

  function setMermaidSurface(surface) {
    if (!config.general) config.general = {};
    const nextBg = window.MermaidTone ? window.MermaidTone.normalizeBgStyle(surface) : 'auto';
    config.general.mermaidBgStyle = nextBg;
    if (window.MermaidTone && typeof window.MermaidTone.surfaceToTone === 'function') {
      config.general.mermaidTone = window.MermaidTone.surfaceToTone(nextBg, config.general.mermaidTone);
    } else if (nextBg === 'auto' && (config.general.mermaidTone === 'light' || config.general.mermaidTone === 'dark')) {
      config.general.mermaidTone = 'auto';
    }
    savePersistentConfig();
    redrawAllMermaidPreviews();
  }

  function setMermaidTextStyle(textStyle) {
    if (!config.general) config.general = {};
    config.general.mermaidTextStyle = window.MermaidTone ? window.MermaidTone.normalizeTextStyle(textStyle) : 'default';
    savePersistentConfig();
    redrawAllMermaidPreviews();
  }

  function setMermaidFlowDirection(direction) {
    if (!config.general) config.general = {};
    config.general.mermaidFlowDirection = window.MermaidTone ? window.MermaidTone.normalizeFlowDirection(direction) : 'auto';
    savePersistentConfig();
    redrawAllMermaidPreviews();
  }

  function buildMermaidCardActions(container, rawSrc) {
    const styleOpts = getMermaidStyleOpts();
    const srcDir = window.MermaidTone && window.MermaidTone.detectFlowDirection ? window.MermaidTone.detectFlowDirection(rawSrc) : null;
    const rawTone = config.general && config.general.mermaidTone;
    const activeSurface = window.MermaidTone && window.MermaidTone.resolveSurfaceSelection
      ? window.MermaidTone.resolveSurfaceSelection(rawTone, styleOpts.bgStyle)
      : styleOpts.bgStyle;
    return {
      caption: t('mermaidCardCaption'),
      styleLabel: t('mermaidStyleBtn'),
      styleTitle: t('mermaidStyleBtnTitle'),
      copyLabel: t('mermaidCopyPngBtn'),
      copyTitle: t('mermaidCopyImage'),
      onCopy: () => copyMermaidDiagramAsPng(container),
      saveLabel: t('mermaidSavePngBtn'),
      saveTitle: t('mermaidSaveImage'),
      onSave: () => saveMermaidDiagramAsPng(container),
      surface: activeSurface,
      bgStyle: styleOpts.bgStyle,
      surfaceLabel: t('mermaidStyleSurfaceLabel'),
      surfaceLabels: {
        auto: t('mermaidBgAuto'),
        light: t('mermaidBgLight'),
        gray: t('mermaidBgGray'),
        dark: t('mermaidBgDark'),
        grid: t('mermaidBgGrid'),
        transparent: t('mermaidBgTransparent')
      },
      onSelectSurface: setMermaidSurface,
      textStyle: styleOpts.textStyle,
      textLabel: t('mermaidStyleTextLabel'),
      textLabels: {
        default: t('mermaidTextDefault'),
        large: t('mermaidTextLarge'),
        bold: t('mermaidTextBold'),
        mono: t('mermaidTextMono'),
        accent: t('mermaidTextAccent')
      },
      onSelectTextStyle: setMermaidTextStyle,
      isFlowchart: Boolean(srcDir),
      flowDirection: styleOpts.flowDirection,
      flowLabel: t('mermaidStyleFlowLabel'),
      flowLabels: {
        auto: t('mermaidDirAuto'),
        TD: t('mermaidDirTD'),
        LR: t('mermaidDirLR')
      },
      onSelectFlowDirection: setMermaidFlowDirection,
      scopeNote: t('mermaidStyleScopeNote')
    };
  }

  // The SVG to export. Mermaid draws labels as HTML inside <foreignObject>; the webview marks a canvas that an SVG with a
  // <foreignObject> was drawn on as tainted, so toBlob()/toDataURL() throw and nothing can be copied or saved. The diagram is
  // drawn once more from its source with plain SVG text labels (same theme), and that one is exported. The on-screen diagram is untouched.
  async function mermaidExportSvg(container) {
    const shown = container.querySelector('.mermaid-card-body svg, svg[id^="mermaid"], svg[id^="agent-mmd"]') || container.querySelector('svg');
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


    Object.defineProperties(SykiApp, {
      secondaryClosePromptOpen: { get() { return secondaryClosePromptOpen; }, set(v) { secondaryClosePromptOpen = v; }, enumerable: true, configurable: true },
      tabs: { get() { return tabs; }, set(v) { tabs = v; }, enumerable: true, configurable: true },
      closedTabs: { get() { return closedTabs; }, set(v) { closedTabs = v; }, enumerable: true, configurable: true },
      recentFiles: { get() { return recentFiles; }, set(v) { recentFiles = v; }, enumerable: true, configurable: true },
      activeTabId: { get() { return activeTabId; }, set(v) { activeTabId = v; }, enumerable: true, configurable: true },
      tabCounter: { get() { return tabCounter; }, set(v) { tabCounter = v; }, enumerable: true, configurable: true },
      isPreviewMode: { get() { return isPreviewMode; }, set(v) { isPreviewMode = v; }, enumerable: true, configurable: true },
      rpcAutoSaveTimers: { get() { return rpcAutoSaveTimers; }, set(v) { rpcAutoSaveTimers = v; }, enumerable: true, configurable: true },
      autocompleteTimer: { get() { return autocompleteTimer; }, set(v) { autocompleteTimer = v; }, enumerable: true, configurable: true },
      currentAutocompleteReqId: { get() { return currentAutocompleteReqId; }, set(v) { currentAutocompleteReqId = v; }, enumerable: true, configurable: true },
      ghostSuggestion: { get() { return ghostSuggestion; }, set(v) { ghostSuggestion = v; }, enumerable: true, configurable: true },
      ghostTargetCursor: { get() { return ghostTargetCursor; }, set(v) { ghostTargetCursor = v; }, enumerable: true, configurable: true },
      specialPasteArmedAt: { get() { return specialPasteArmedAt; }, set(v) { specialPasteArmedAt = v; }, enumerable: true, configurable: true },
      cursorAuraTimer: { get() { return cursorAuraTimer; }, set(v) { cursorAuraTimer = v; }, enumerable: true, configurable: true },
      cursorAuraFadeTimer: { get() { return cursorAuraFadeTimer; }, set(v) { cursorAuraFadeTimer = v; }, enumerable: true, configurable: true },
      charMirrorGeneration: { get() { return charMirrorGeneration; }, set(v) { charMirrorGeneration = v; }, enumerable: true, configurable: true },
      pendingLLMRequests: { get() { return pendingLLMRequests; }, set(v) { pendingLLMRequests = v; }, enumerable: true, configurable: true },
      llmRequestTimers: { get() { return llmRequestTimers; }, set(v) { llmRequestTimers = v; }, enumerable: true, configurable: true },
      cachedLineCount: { get() { return cachedLineCount; }, set(v) { cachedLineCount = v; }, enumerable: true, configurable: true },
      cachedSecondaryLineCount: { get() { return cachedSecondaryLineCount; }, set(v) { cachedSecondaryLineCount = v; }, enumerable: true, configurable: true },
      rendererLibsLoaded: { get() { return rendererLibsLoaded; }, set(v) { rendererLibsLoaded = v; }, enumerable: true, configurable: true },
      mdInstance: { get() { return mdInstance; }, set(v) { mdInstance = v; }, enumerable: true, configurable: true },
      config: { get() { return config; }, set(v) { config = v; }, enumerable: true, configurable: true },
      platformCapabilities: { get() { return platformCapabilities; }, set(v) { platformCapabilities = v; }, enumerable: true, configurable: true },
      hasPersistedImeGuardianSetting: { get() { return hasPersistedImeGuardianSetting; }, set(v) { hasPersistedImeGuardianSetting = v; }, enumerable: true, configurable: true },
      hasSavedConfig: { get() { return hasSavedConfig; }, set(v) { hasSavedConfig = v; }, enumerable: true, configurable: true },
      calmToolbarApplied: { get() { return calmToolbarApplied; }, set(v) { calmToolbarApplied = v; }, enumerable: true, configurable: true },
      tabOverflow: { get() { return tabOverflow; }, set(v) { tabOverflow = v; }, enumerable: true, configurable: true },
      stripMode: { get() { return stripMode; }, set(v) { stripMode = v; }, enumerable: true, configurable: true },
      stripGapMeasured: { get() { return stripGapMeasured; }, set(v) { stripGapMeasured = v; }, enumerable: true, configurable: true },
      appearancePreviewing: { get() { return appearancePreviewing; }, set(v) { appearancePreviewing = v; }, enumerable: true, configurable: true },
      tabDock: { get() { return tabDock; }, set(v) { tabDock = v; }, enumerable: true, configurable: true },
      tabDockLoading: { get() { return tabDockLoading; }, set(v) { tabDockLoading = v; }, enumerable: true, configurable: true },
      shortcutsTableRendered: { get() { return shortcutsTableRendered; }, set(v) { shortcutsTableRendered = v; }, enumerable: true, configurable: true },
      shortcutsTableDirty: { get() { return shortcutsTableDirty; }, set(v) { shortcutsTableDirty = v; }, enumerable: true, configurable: true },
      deferredModalI18nPending: { get() { return deferredModalI18nPending; }, set(v) { deferredModalI18nPending = v; }, enumerable: true, configurable: true },
      isSplitMode: { get() { return isSplitMode; }, set(v) { isSplitMode = v; }, enumerable: true, configurable: true },
      splitRatio: { get() { return splitRatio; }, set(v) { splitRatio = v; }, enumerable: true, configurable: true },
      activePane: { get() { return activePane; }, set(v) { activePane = v; }, enumerable: true, configurable: true },
      secondaryTabId: { get() { return secondaryTabId; }, set(v) { secondaryTabId = v; }, enumerable: true, configurable: true },
      secondaryViewMode: { get() { return secondaryViewMode; }, set(v) { secondaryViewMode = v; }, enumerable: true, configurable: true },
      syncScrollEnabled: { get() { return syncScrollEnabled; }, set(v) { syncScrollEnabled = v; }, enumerable: true, configurable: true },
      secondaryPane: { get() { return secondaryPane; }, set(v) { secondaryPane = v; }, enumerable: true, configurable: true },
      secondaryPaneHeader: { get() { return secondaryPaneHeader; }, set(v) { secondaryPaneHeader = v; }, enumerable: true, configurable: true },
      secondaryPaneTitle: { get() { return secondaryPaneTitle; }, set(v) { secondaryPaneTitle = v; }, enumerable: true, configurable: true },
      btnSecondarySync: { get() { return btnSecondarySync; }, set(v) { btnSecondarySync = v; }, enumerable: true, configurable: true },
      btnSecondaryMode: { get() { return btnSecondaryMode; }, set(v) { btnSecondaryMode = v; }, enumerable: true, configurable: true },
      btnSecondaryAgent: { get() { return btnSecondaryAgent; }, set(v) { btnSecondaryAgent = v; }, enumerable: true, configurable: true },
      btnSecondaryPrint: { get() { return btnSecondaryPrint; }, set(v) { btnSecondaryPrint = v; }, enumerable: true, configurable: true },
      btnSecondaryOverflow: { get() { return btnSecondaryOverflow; }, set(v) { btnSecondaryOverflow = v; }, enumerable: true, configurable: true },
      btnSecondaryClose: { get() { return btnSecondaryClose; }, set(v) { btnSecondaryClose = v; }, enumerable: true, configurable: true },
      secondaryPreviewBadge: { get() { return secondaryPreviewBadge; }, set(v) { secondaryPreviewBadge = v; }, enumerable: true, configurable: true },
      secondaryEditorPane: { get() { return secondaryEditorPane; }, set(v) { secondaryEditorPane = v; }, enumerable: true, configurable: true },
      secondaryLineNumbers: { get() { return secondaryLineNumbers; }, set(v) { secondaryLineNumbers = v; }, enumerable: true, configurable: true },
      editorSecondary: { get() { return editorSecondary; }, set(v) { editorSecondary = v; }, enumerable: true, configurable: true },
      secondaryPreviewPane: { get() { return secondaryPreviewPane; }, set(v) { secondaryPreviewPane = v; }, enumerable: true, configurable: true },
      secondaryAgentPane: { get() { return secondaryAgentPane; }, set(v) { secondaryAgentPane = v; }, enumerable: true, configurable: true },
      agentController: { get() { return agentController; }, set(v) { agentController = v; }, enumerable: true, configurable: true },
      agentBridge: { get() { return agentBridge; }, set(v) { agentBridge = v; }, enumerable: true, configurable: true },
      ctxOpenToSide: { get() { return ctxOpenToSide; }, set(v) { ctxOpenToSide = v; }, enumerable: true, configurable: true },
      ctxPreviewSide: { get() { return ctxPreviewSide; }, set(v) { ctxPreviewSide = v; }, enumerable: true, configurable: true },
      ctxSaveAs: { get() { return ctxSaveAs; }, set(v) { ctxSaveAs = v; }, enumerable: true, configurable: true },
      contextMenu: { get() { return contextMenu; }, set(v) { contextMenu = v; }, enumerable: true, configurable: true },
      helpMenu: { get() { return helpMenu; }, set(v) { helpMenu = v; }, enumerable: true, configurable: true },
      helpMenuUpdate: { get() { return helpMenuUpdate; }, set(v) { helpMenuUpdate = v; }, enumerable: true, configurable: true },
      helpMenuUpdateText: { get() { return helpMenuUpdateText; }, set(v) { helpMenuUpdateText = v; }, enumerable: true, configurable: true },
      btnHelpMenuNotes: { get() { return btnHelpMenuNotes; }, set(v) { btnHelpMenuNotes = v; }, enumerable: true, configurable: true },
      btnHelpMenuWelcome: { get() { return btnHelpMenuWelcome; }, set(v) { btnHelpMenuWelcome = v; }, enumerable: true, configurable: true },
      btnHelpMenuShortcuts: { get() { return btnHelpMenuShortcuts; }, set(v) { btnHelpMenuShortcuts = v; }, enumerable: true, configurable: true },
      btnHelpMenuAbout: { get() { return btnHelpMenuAbout; }, set(v) { btnHelpMenuAbout = v; }, enumerable: true, configurable: true },
      lastPipedCwd: { get() { return lastPipedCwd; }, set(v) { lastPipedCwd = v; }, enumerable: true, configurable: true },
      findReplaceBar: { get() { return findReplaceBar; }, set(v) { findReplaceBar = v; }, enumerable: true, configurable: true },
      findInput: { get() { return findInput; }, set(v) { findInput = v; }, enumerable: true, configurable: true },
      findCount: { get() { return findCount; }, set(v) { findCount = v; }, enumerable: true, configurable: true },
      findScopeBadge: { get() { return findScopeBadge; }, set(v) { findScopeBadge = v; }, enumerable: true, configurable: true },
      btnToggleReplace: { get() { return btnToggleReplace; }, set(v) { btnToggleReplace = v; }, enumerable: true, configurable: true },
      btnFindCase: { get() { return btnFindCase; }, set(v) { btnFindCase = v; }, enumerable: true, configurable: true },
      btnFindWord: { get() { return btnFindWord; }, set(v) { btnFindWord = v; }, enumerable: true, configurable: true },
      btnFindRegex: { get() { return btnFindRegex; }, set(v) { btnFindRegex = v; }, enumerable: true, configurable: true },
      btnFindPrev: { get() { return btnFindPrev; }, set(v) { btnFindPrev = v; }, enumerable: true, configurable: true },
      btnFindNext: { get() { return btnFindNext; }, set(v) { btnFindNext = v; }, enumerable: true, configurable: true },
      btnFindClose: { get() { return btnFindClose; }, set(v) { btnFindClose = v; }, enumerable: true, configurable: true },
      replaceRow: { get() { return replaceRow; }, set(v) { replaceRow = v; }, enumerable: true, configurable: true },
      replaceInput: { get() { return replaceInput; }, set(v) { replaceInput = v; }, enumerable: true, configurable: true },
      btnReplaceOne: { get() { return btnReplaceOne; }, set(v) { btnReplaceOne = v; }, enumerable: true, configurable: true },
      btnReplaceAll: { get() { return btnReplaceAll; }, set(v) { btnReplaceAll = v; }, enumerable: true, configurable: true },
      inlinePromptBar: { get() { return inlinePromptBar; }, set(v) { inlinePromptBar = v; }, enumerable: true, configurable: true },
      inlinePromptBadge: { get() { return inlinePromptBadge; }, set(v) { inlinePromptBadge = v; }, enumerable: true, configurable: true },
      btnInlineDiagramMode: { get() { return btnInlineDiagramMode; }, set(v) { btnInlineDiagramMode = v; }, enumerable: true, configurable: true },
      inlinePromptDiagramScope: { get() { return inlinePromptDiagramScope; }, set(v) { inlinePromptDiagramScope = v; }, enumerable: true, configurable: true },
      inlinePromptDiagramSetup: { get() { return inlinePromptDiagramSetup; }, set(v) { inlinePromptDiagramSetup = v; }, enumerable: true, configurable: true },
      inlinePromptDiagramActions: { get() { return inlinePromptDiagramActions; }, set(v) { inlinePromptDiagramActions = v; }, enumerable: true, configurable: true },
      btnInlineDiagramInstall: { get() { return btnInlineDiagramInstall; }, set(v) { btnInlineDiagramInstall = v; }, enumerable: true, configurable: true },
      btnInlineDiagramDismiss: { get() { return btnInlineDiagramDismiss; }, set(v) { btnInlineDiagramDismiss = v; }, enumerable: true, configurable: true },
      inlinePromptDiagramProgress: { get() { return inlinePromptDiagramProgress; }, set(v) { inlinePromptDiagramProgress = v; }, enumerable: true, configurable: true },
      inlinePromptDiagramStatus: { get() { return inlinePromptDiagramStatus; }, set(v) { inlinePromptDiagramStatus = v; }, enumerable: true, configurable: true },
      inlinePromptDiagramBar: { get() { return inlinePromptDiagramBar; }, set(v) { inlinePromptDiagramBar = v; }, enumerable: true, configurable: true },
      btnInlineDiagramCancel: { get() { return btnInlineDiagramCancel; }, set(v) { btnInlineDiagramCancel = v; }, enumerable: true, configurable: true },
      inlinePromptInput: { get() { return inlinePromptInput; }, set(v) { inlinePromptInput = v; }, enumerable: true, configurable: true },
      inlinePromptTarget: { get() { return inlinePromptTarget; }, set(v) { inlinePromptTarget = v; }, enumerable: true, configurable: true },
      inlinePromptHint: { get() { return inlinePromptHint; }, set(v) { inlinePromptHint = v; }, enumerable: true, configurable: true },
      btnInlinePromptSend: { get() { return btnInlinePromptSend; }, set(v) { btnInlinePromptSend = v; }, enumerable: true, configurable: true },
      inlinePromptSetup: { get() { return inlinePromptSetup; }, set(v) { inlinePromptSetup = v; }, enumerable: true, configurable: true },
      btnInlinePromptSetup: { get() { return btnInlinePromptSetup; }, set(v) { btnInlinePromptSetup = v; }, enumerable: true, configurable: true },
      inlinePromptChoice: { get() { return inlinePromptChoice; }, set(v) { inlinePromptChoice = v; }, enumerable: true, configurable: true },
      inlinePromptError: { get() { return inlinePromptError; }, set(v) { inlinePromptError = v; }, enumerable: true, configurable: true },
      inlinePromptErrorText: { get() { return inlinePromptErrorText; }, set(v) { inlinePromptErrorText = v; }, enumerable: true, configurable: true },
      inlinePromptErrorDetail: { get() { return inlinePromptErrorDetail; }, set(v) { inlinePromptErrorDetail = v; }, enumerable: true, configurable: true },
      inlinePromptErrorDetails: { get() { return inlinePromptErrorDetails; }, set(v) { inlinePromptErrorDetails = v; }, enumerable: true, configurable: true },
      btnInlinePromptRetry: { get() { return btnInlinePromptRetry; }, set(v) { btnInlinePromptRetry = v; }, enumerable: true, configurable: true },
      btnInlinePromptErrorSettings: { get() { return btnInlinePromptErrorSettings; }, set(v) { btnInlinePromptErrorSettings = v; }, enumerable: true, configurable: true },
      btnInlinePromptClose: { get() { return btnInlinePromptClose; }, set(v) { btnInlinePromptClose = v; }, enumerable: true, configurable: true },
      inlinePromptDest: { get() { return inlinePromptDest; }, set(v) { inlinePromptDest = v; }, enumerable: true, configurable: true },
      inlinePromptDestText: { get() { return inlinePromptDestText; }, set(v) { inlinePromptDestText = v; }, enumerable: true, configurable: true },
      inlinePromptConsent: { get() { return inlinePromptConsent; }, set(v) { inlinePromptConsent = v; }, enumerable: true, configurable: true },
      inlinePromptConsentText: { get() { return inlinePromptConsentText; }, set(v) { inlinePromptConsentText = v; }, enumerable: true, configurable: true },
      btnInlinePromptConsentAllow: { get() { return btnInlinePromptConsentAllow; }, set(v) { btnInlinePromptConsentAllow = v; }, enumerable: true, configurable: true },
      btnInlinePromptConsentCancel: { get() { return btnInlinePromptConsentCancel; }, set(v) { btnInlinePromptConsentCancel = v; }, enumerable: true, configurable: true },
      cliFilterBar: { get() { return cliFilterBar; }, set(v) { cliFilterBar = v; }, enumerable: true, configurable: true },
      cliFilterBadge: { get() { return cliFilterBadge; }, set(v) { cliFilterBadge = v; }, enumerable: true, configurable: true },
      cliFilterInput: { get() { return cliFilterInput; }, set(v) { cliFilterInput = v; }, enumerable: true, configurable: true },
      btnCliFilterSend: { get() { return btnCliFilterSend; }, set(v) { btnCliFilterSend = v; }, enumerable: true, configurable: true },
      btnCliFilterClose: { get() { return btnCliFilterClose; }, set(v) { btnCliFilterClose = v; }, enumerable: true, configurable: true },
      btnCliFilterExpand: { get() { return btnCliFilterExpand; }, set(v) { btnCliFilterExpand = v; }, enumerable: true, configurable: true },
      cliFilterPreview: { get() { return cliFilterPreview; }, set(v) { cliFilterPreview = v; }, enumerable: true, configurable: true },
      confirmModalRelease: { get() { return confirmModalRelease; }, set(v) { confirmModalRelease = v; }, enumerable: true, configurable: true },
      confirmModalHydrating: { get() { return confirmModalHydrating; }, set(v) { confirmModalHydrating = v; }, enumerable: true, configurable: true },
      imeGuardianInstance: { get() { return imeGuardianInstance; }, set(v) { imeGuardianInstance = v; }, enumerable: true, configurable: true },
      activeImeSuggestion: { get() { return activeImeSuggestion; }, set(v) { activeImeSuggestion = v; }, enumerable: true, configurable: true },
      deferredBootCssPromise: { get() { return deferredBootCssPromise; }, set(v) { deferredBootCssPromise = v; }, enumerable: true, configurable: true },
      deferredBootJsPromise: { get() { return deferredBootJsPromise; }, set(v) { deferredBootJsPromise = v; }, enumerable: true, configurable: true },
      deferredBootPostInitDone: { get() { return deferredBootPostInitDone; }, set(v) { deferredBootPostInitDone = v; }, enumerable: true, configurable: true },
      rendererLibsLoadingPromise: { get() { return rendererLibsLoadingPromise; }, set(v) { rendererLibsLoadingPromise = v; }, enumerable: true, configurable: true },
      tablePreviewLoadingPromise: { get() { return tablePreviewLoadingPromise; }, set(v) { tablePreviewLoadingPromise = v; }, enumerable: true, configurable: true },
      imageDrawLoadingPromise: { get() { return imageDrawLoadingPromise; }, set(v) { imageDrawLoadingPromise = v; }, enumerable: true, configurable: true },
      mermaidLoaded: { get() { return mermaidLoaded; }, set(v) { mermaidLoaded = v; }, enumerable: true, configurable: true },
      mermaidLoadingPromise: { get() { return mermaidLoadingPromise; }, set(v) { mermaidLoadingPromise = v; }, enumerable: true, configurable: true },
      mermaidAppliedTone: { get() { return mermaidAppliedTone; }, set(v) { mermaidAppliedTone = v; }, enumerable: true, configurable: true },
      pendingMermaidFocusRestore: { get() { return pendingMermaidFocusRestore; }, set(v) { pendingMermaidFocusRestore = v; }, enumerable: true, configurable: true },
      mermaidFocusRestoreSeq: { get() { return mermaidFocusRestoreSeq; }, set(v) { mermaidFocusRestoreSeq = v; }, enumerable: true, configurable: true },
      __perfStartup: { get() { return __perfStartup; }, enumerable: true, configurable: true },
      BOOT_POLICY: { get() { return BOOT_POLICY; }, enumerable: true, configurable: true },
      urlParams: { get() { return urlParams; }, enumerable: true, configurable: true },
      isSecondaryWindow: { get() { return isSecondaryWindow; }, enumerable: true, configurable: true },
      initialWindowSplitAgent: { get() { return initialWindowSplitAgent; }, enumerable: true, configurable: true },
      initialWindowFile: { get() { return initialWindowFile; }, enumerable: true, configurable: true },
      SPECIAL_PASTE_WINDOW_MS: { get() { return SPECIAL_PASTE_WINDOW_MS; }, enumerable: true, configurable: true },
      CURSOR_AURA_IDLE_DELAY: { get() { return CURSOR_AURA_IDLE_DELAY; }, enumerable: true, configurable: true },
      charMirrors: { get() { return charMirrors; }, enumerable: true, configurable: true },
      CHAR_MIRROR_IDLE_CLEAR_MS: { get() { return CHAR_MIRROR_IDLE_CLEAR_MS; }, enumerable: true, configurable: true },
      clearCharPixelMirrorEntry: { get() { return clearCharPixelMirrorEntry; }, enumerable: true, configurable: true },
      scheduleCharPixelMirrorIdleClear: { get() { return scheduleCharPixelMirrorIdleClear; }, enumerable: true, configurable: true },
      clearCharPixelMirrorTexts: { get() { return clearCharPixelMirrorTexts; }, enumerable: true, configurable: true },
      invalidateCharPixelMirrors: { get() { return invalidateCharPixelMirrors; }, enumerable: true, configurable: true },
      LLM_REQUEST_TIMEOUT_MS: { get() { return LLM_REQUEST_TIMEOUT_MS; }, enumerable: true, configurable: true },
      isMac: { get() { return isMac; }, enumerable: true, configurable: true },
      CALM_TOOLBAR_MARK: { get() { return CALM_TOOLBAR_MARK; }, enumerable: true, configurable: true },
      tabEls: { get() { return tabEls; }, enumerable: true, configurable: true },
      tabViews: { get() { return tabViews; }, enumerable: true, configurable: true },
      tabStrips: { get() { return tabStrips; }, enumerable: true, configurable: true },
      applyCalmToolbarForNewProfile: { get() { return applyCalmToolbarForNewProfile; }, enumerable: true, configurable: true },
      DEFAULT_SHORTCUTS_WIN: { get() { return DEFAULT_SHORTCUTS_WIN; }, enumerable: true, configurable: true },
      DEFAULT_SHORTCUTS_MAC: { get() { return DEFAULT_SHORTCUTS_MAC; }, enumerable: true, configurable: true },
      DEFAULT_SHORTCUTS: { get() { return DEFAULT_SHORTCUTS; }, enumerable: true, configurable: true },
      t: { get() { return t; }, enumerable: true, configurable: true },
      decidePasteAction: { get() { return decidePasteAction; }, enumerable: true, configurable: true },
      isVisionConfigured: { get() { return isVisionConfigured; }, enumerable: true, configurable: true },
      assetExtForMime: { get() { return assetExtForMime; }, enumerable: true, configurable: true },
      listToText: { get() { return listToText; }, enumerable: true, configurable: true },
      textToList: { get() { return textToList; }, enumerable: true, configurable: true },
      clampNumber: { get() { return clampNumber; }, enumerable: true, configurable: true },
      genReqId: { get() { return genReqId; }, enumerable: true, configurable: true },
      refreshEditorFontMetrics: { get() { return refreshEditorFontMetrics; }, enumerable: true, configurable: true },
      syncAutoTitleFromHead: { get() { return syncAutoTitleFromHead; }, enumerable: true, configurable: true },
      exitPrimaryPreviewForSplit: { get() { return exitPrimaryPreviewForSplit; }, enumerable: true, configurable: true },
      stripPreviewOnlyMarkdown: { get() { return stripPreviewOnlyMarkdown; }, enumerable: true, configurable: true },
      reopenCliFilterAfterError: { get() { return reopenCliFilterAfterError; }, enumerable: true, configurable: true },
      scrollEditorAndSyncGutter: { get() { return scrollEditorAndSyncGutter; }, enumerable: true, configurable: true },
      positionAndOpenSubmenu: { get() { return positionAndOpenSubmenu; }, enumerable: true, configurable: true },
      appendOverflowToolIconAndLabel: { get() { return appendOverflowToolIconAndLabel; }, enumerable: true, configurable: true },
      applyAppearance: { get() { return applyAppearance; }, enumerable: true, configurable: true },
      TAB_STRIP_DEFAULT: { get() { return TAB_STRIP_DEFAULT; }, enumerable: true, configurable: true },
      applyTabStripWidth: { get() { return applyTabStripWidth; }, enumerable: true, configurable: true },
      applyTabBarTop: { get() { return applyTabBarTop; }, enumerable: true, configurable: true },
      applyTabDock: { get() { return applyTabDock; }, enumerable: true, configurable: true },
      applyTheme: { get() { return applyTheme; }, enumerable: true, configurable: true },
      rememberLook: { get() { return rememberLook; }, enumerable: true, configurable: true },
      refreshDiagramsForLook: { get() { return refreshDiagramsForLook; }, enumerable: true, configurable: true },
      appearanceSignature: { get() { return appearanceSignature; }, enumerable: true, configurable: true },
      translateDomSubtree: { get() { return translateDomSubtree; }, enumerable: true, configurable: true },
      applyLanguage: { get() { return applyLanguage; }, enumerable: true, configurable: true },
      tabsListEl: { get() { return tabsListEl; }, enumerable: true, configurable: true },
      btnNewTab: { get() { return btnNewTab; }, enumerable: true, configurable: true },
      btnOpenTab: { get() { return btnOpenTab; }, enumerable: true, configurable: true },
      btnPinTabs: { get() { return btnPinTabs; }, enumerable: true, configurable: true },
      tabIndexLeft: { get() { return tabIndexLeft; }, enumerable: true, configurable: true },
      btnNewFile: { get() { return btnNewFile; }, enumerable: true, configurable: true },
      btnOpenFile: { get() { return btnOpenFile; }, enumerable: true, configurable: true },
      btnOpenFolder: { get() { return btnOpenFolder; }, enumerable: true, configurable: true },
      btnSaveFile: { get() { return btnSaveFile; }, enumerable: true, configurable: true },
      btnTogglePreview: { get() { return btnTogglePreview; }, enumerable: true, configurable: true },
      btnToggleSplit: { get() { return btnToggleSplit; }, enumerable: true, configurable: true },
      btnPreviewSide: { get() { return btnPreviewSide; }, enumerable: true, configurable: true },
      btnAgentSide: { get() { return btnAgentSide; }, enumerable: true, configurable: true },
      btnFind: { get() { return btnFind; }, enumerable: true, configurable: true },
      btnHeaderLLM: { get() { return btnHeaderLLM; }, enumerable: true, configurable: true },
      btnSettings: { get() { return btnSettings; }, enumerable: true, configurable: true },
      btnZen: { get() { return btnZen; }, enumerable: true, configurable: true },
      btnFullscreen: { get() { return btnFullscreen; }, enumerable: true, configurable: true },
      workspaceEl: { get() { return workspaceEl; }, enumerable: true, configurable: true },
      editorPane: { get() { return editorPane; }, enumerable: true, configurable: true },
      previewPane: { get() { return previewPane; }, enumerable: true, configurable: true },
      editorEl: { get() { return editorEl; }, enumerable: true, configurable: true },
      cursorAuraEl: { get() { return cursorAuraEl; }, enumerable: true, configurable: true },
      ghostOverlayEl: { get() { return ghostOverlayEl; }, enumerable: true, configurable: true },
      lineNumbersEl: { get() { return lineNumbersEl; }, enumerable: true, configurable: true },
      secondaryPaneOverflowMenu: { get() { return secondaryPaneOverflowMenu; }, enumerable: true, configurable: true },
      paneResizer: { get() { return paneResizer; }, enumerable: true, configurable: true },
      statCursor: { get() { return statCursor; }, enumerable: true, configurable: true },
      statChars: { get() { return statChars; }, enumerable: true, configurable: true },
      statSelection: { get() { return statSelection; }, enumerable: true, configurable: true },
      statLlmIndicator: { get() { return statLlmIndicator; }, enumerable: true, configurable: true },
      statLlmText: { get() { return statLlmText; }, enumerable: true, configurable: true },
      statMessage: { get() { return statMessage; }, enumerable: true, configurable: true },
      floatingToast: { get() { return floatingToast; }, enumerable: true, configurable: true },
      btnHeaderOverflow: { get() { return btnHeaderOverflow; }, enumerable: true, configurable: true },
      headerOverflowUpdateBadge: { get() { return headerOverflowUpdateBadge; }, enumerable: true, configurable: true },
      headerOverflowMenu: { get() { return headerOverflowMenu; }, enumerable: true, configurable: true },
      statOverflowBtn: { get() { return statOverflowBtn; }, enumerable: true, configurable: true },
      statusOverflowMenu: { get() { return statusOverflowMenu; }, enumerable: true, configurable: true },
      statHighContrast: { get() { return statHighContrast; }, enumerable: true, configurable: true },
      statZoom: { get() { return statZoom; }, enumerable: true, configurable: true },
      statIme: { get() { return statIme; }, enumerable: true, configurable: true },
      statPii: { get() { return statPii; }, enumerable: true, configurable: true },
      statAutosave: { get() { return statAutosave; }, enumerable: true, configurable: true },
      statEncoding: { get() { return statEncoding; }, enumerable: true, configurable: true },
      getSettingsModal: { get() { return getSettingsModal; }, enumerable: true, configurable: true },
      getTabBtnGeneral: { get() { return getTabBtnGeneral; }, enumerable: true, configurable: true },
      getTabBtnModel: { get() { return getTabBtnModel; }, enumerable: true, configurable: true },
      getTabBtnMedia: { get() { return getTabBtnMedia; }, enumerable: true, configurable: true },
      getTabBtnTools: { get() { return getTabBtnTools; }, enumerable: true, configurable: true },
      getTabBtnShortcuts: { get() { return getTabBtnShortcuts; }, enumerable: true, configurable: true },
      btnHelp: { get() { return btnHelp; }, enumerable: true, configurable: true },
      helpUpdateBadge: { get() { return helpUpdateBadge; }, enumerable: true, configurable: true },
      getPaneGeneral: { get() { return getPaneGeneral; }, enumerable: true, configurable: true },
      getPaneModel: { get() { return getPaneModel; }, enumerable: true, configurable: true },
      getPaneMedia: { get() { return getPaneMedia; }, enumerable: true, configurable: true },
      getPaneTools: { get() { return getPaneTools; }, enumerable: true, configurable: true },
      getPaneShortcuts: { get() { return getPaneShortcuts; }, enumerable: true, configurable: true },
      getShortcutsListBody: { get() { return getShortcutsListBody; }, enumerable: true, configurable: true },
      getBtnResetShortcuts: { get() { return getBtnResetShortcuts; }, enumerable: true, configurable: true },
      btnSearchScraps: { get() { return btnSearchScraps; }, enumerable: true, configurable: true },
      getScrapsSearchModal: { get() { return getScrapsSearchModal; }, enumerable: true, configurable: true },
      getScrapsSearchInput: { get() { return getScrapsSearchInput; }, enumerable: true, configurable: true },
      getScrapsSearchResults: { get() { return getScrapsSearchResults; }, enumerable: true, configurable: true },
      getBtnForgetCloudConsent: { get() { return getBtnForgetCloudConsent; }, enumerable: true, configurable: true },
      getGotoLineModal: { get() { return getGotoLineModal; }, enumerable: true, configurable: true },
      getGotoLineInput: { get() { return getGotoLineInput; }, enumerable: true, configurable: true },
      getModalGotoClose: { get() { return getModalGotoClose; }, enumerable: true, configurable: true },
      getBtnGotoConfirm: { get() { return getBtnGotoConfirm; }, enumerable: true, configurable: true },
      getBtnGotoCancel: { get() { return getBtnGotoCancel; }, enumerable: true, configurable: true },
      getQuickPickModal: { get() { return getQuickPickModal; }, enumerable: true, configurable: true },
      getQuickPickInput: { get() { return getQuickPickInput; }, enumerable: true, configurable: true },
      getQuickPickList: { get() { return getQuickPickList; }, enumerable: true, configurable: true },
      statAmbientContainer: { get() { return statAmbientContainer; }, enumerable: true, configurable: true },
      btnVoiceInput: { get() { return btnVoiceInput; }, enumerable: true, configurable: true },
      btnQuickCapture: { get() { return btnQuickCapture; }, enumerable: true, configurable: true },
      getLayoutDetailsEl: { get() { return getLayoutDetailsEl; }, enumerable: true, configurable: true },
      getLayoutToolbarHostEl: { get() { return getLayoutToolbarHostEl; }, enumerable: true, configurable: true },
      getLayoutContextHostEl: { get() { return getLayoutContextHostEl; }, enumerable: true, configurable: true },
      getBtnLayoutReset: { get() { return getBtnLayoutReset; }, enumerable: true, configurable: true },
      handleConfirmModalEnterKey: { get() { return handleConfirmModalEnterKey; }, enumerable: true, configurable: true },
      getConfirmModal: { get() { return getConfirmModal; }, enumerable: true, configurable: true },
      getConfirmModalMessage: { get() { return getConfirmModalMessage; }, enumerable: true, configurable: true },
      getConfirmModalDiff: { get() { return getConfirmModalDiff; }, enumerable: true, configurable: true },
      getConfirmModalSave: { get() { return getConfirmModalSave; }, enumerable: true, configurable: true },
      getConfirmModalDontSave: { get() { return getConfirmModalDontSave; }, enumerable: true, configurable: true },
      getConfirmModalOk: { get() { return getConfirmModalOk; }, enumerable: true, configurable: true },
      getConfirmModalCancel: { get() { return getConfirmModalCancel; }, enumerable: true, configurable: true },
      getConfirmModalClose: { get() { return getConfirmModalClose; }, enumerable: true, configurable: true },
      CONFIRM_KEY_GRACE_MS: { get() { return CONFIRM_KEY_GRACE_MS; }, enumerable: true, configurable: true },
      reorderConfirmFooterButtons: { get() { return reorderConfirmFooterButtons; }, enumerable: true, configurable: true },
      confirmModalTaken: { get() { return confirmModalTaken; }, enumerable: true, configurable: true },
      openConfirmModal: { get() { return openConfirmModal; }, enumerable: true, configurable: true },
      confirmSaveDialog: { get() { return confirmSaveDialog; }, enumerable: true, configurable: true },
      customConfirm: { get() { return customConfirm; }, enumerable: true, configurable: true },
      getImeGuardian: { get() { return getImeGuardian; }, enumerable: true, configurable: true },
      loadedScriptPromises: { get() { return loadedScriptPromises; }, enumerable: true, configurable: true },
      loadScript: { get() { return loadScript; }, enumerable: true, configurable: true },
      loadStylesheet: { get() { return loadStylesheet; }, enumerable: true, configurable: true },
      ensureDeferredBootCss: { get() { return ensureDeferredBootCss; }, enumerable: true, configurable: true },
      onDeferredBootScriptsLoaded: { get() { return onDeferredBootScriptsLoaded; }, enumerable: true, configurable: true },
      ensureDeferredBootScripts: { get() { return ensureDeferredBootScripts; }, enumerable: true, configurable: true },
      FEATURE_SCRIPTS: { get() { return FEATURE_SCRIPTS; }, enumerable: true, configurable: true },
      featureLoadPromises: { get() { return featureLoadPromises; }, enumerable: true, configurable: true },
      ensureFeature: { get() { return ensureFeature; }, enumerable: true, configurable: true },
      modalHydrationPromises: { get() { return modalHydrationPromises; }, enumerable: true, configurable: true },
      ensureModalHydrated: { get() { return ensureModalHydrated; }, enumerable: true, configurable: true },
      ensureRendererLibraries: { get() { return ensureRendererLibraries; }, enumerable: true, configurable: true },
      ensureTablePreviewLibrary: { get() { return ensureTablePreviewLibrary; }, enumerable: true, configurable: true },
      ensureImageDrawLibrary: { get() { return ensureImageDrawLibrary; }, enumerable: true, configurable: true },
      currentLook: { get() { return currentLook; }, enumerable: true, configurable: true },
      readMermaidPalette: { get() { return readMermaidPalette; }, enumerable: true, configurable: true },
      getMermaidStyleOpts: { get() { return getMermaidStyleOpts; }, enumerable: true, configurable: true },
      captureMermaidFocusTarget: { get() { return captureMermaidFocusTarget; }, enumerable: true, configurable: true },
      clearMermaidFocusIfPending: { get() { return clearMermaidFocusIfPending; }, enumerable: true, configurable: true },
      restoreMermaidFocusIfPending: { get() { return restoreMermaidFocusIfPending; }, enumerable: true, configurable: true },
      redrawAllMermaidPreviews: { get() { return redrawAllMermaidPreviews; }, enumerable: true, configurable: true },
      applyMermaidTone: { get() { return applyMermaidTone; }, enumerable: true, configurable: true },
      setMermaidSurface: { get() { return setMermaidSurface; }, enumerable: true, configurable: true },
      setMermaidTextStyle: { get() { return setMermaidTextStyle; }, enumerable: true, configurable: true },
      setMermaidFlowDirection: { get() { return setMermaidFlowDirection; }, enumerable: true, configurable: true },
      buildMermaidCardActions: { get() { return buildMermaidCardActions; }, enumerable: true, configurable: true },
      mermaidExportSvg: { get() { return mermaidExportSvg; }, enumerable: true, configurable: true },
      removeMermaidLeftovers: { get() { return removeMermaidLeftovers; }, enumerable: true, configurable: true },
      rasterizeMermaidSvgToCanvas: { get() { return rasterizeMermaidSvgToCanvas; }, enumerable: true, configurable: true },
      writeCanvasPngToClipboard: { get() { return writeCanvasPngToClipboard; }, enumerable: true, configurable: true },
      copyMermaidDiagramAsPng: { get() { return copyMermaidDiagramAsPng; }, enumerable: true, configurable: true },
      saveMermaidDiagramAsPng: { get() { return saveMermaidDiagramAsPng; }, enumerable: true, configurable: true },
      downloadCanvasAsPng: { get() { return downloadCanvasAsPng; }, enumerable: true, configurable: true },
      ensureMermaidLibraries: { get() { return ensureMermaidLibraries; }, enumerable: true, configurable: true },
    });

    if (typeof __features.tabs === 'function') __features.tabs(SykiApp);
    if (typeof __features.splitPanes === 'function') __features.splitPanes(SykiApp);
    if (typeof __features.ai === 'function') __features.ai(SykiApp);
    if (typeof __features.fileLifecycle === 'function') __features.fileLifecycle(SykiApp);
    if (typeof __features.voice === 'function') __features.voice(SykiApp);
    if (typeof __features.editorOps === 'function') __features.editorOps(SykiApp);
    if (typeof __features.terminal === 'function') __features.terminal(SykiApp);
    if (typeof __features.settings === 'function') __features.settings(SykiApp);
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
          if (fileConfig.scraps) {
            if (!config.scraps) config.scraps = {};
            Object.assign(config.scraps, fileConfig.scraps);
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
  const SESSION_FORMAT_VERSION = 2;
  // Per-tab content revision tracker: O(1) reference comparison on persistedContent(t)
  // bumps contentRev only when the tab's persisted content actually changes.
  const tabContentTracker = new WeakMap();
  // Map<tabId, contentRev> acknowledged as persisted in backend session-buffers/.
  const acknowledgedBufferRevs = new Map();
  // Deduplicates concurrent disk rehydration reads for clean file-backed tabs.
  const diskHydrationInFlight = new Map();

  function syncActiveEditorsIntoTabs() {
    const primaryTab = getTab(activeTabId);
    if (primaryTab && editorEl && !primaryTab.needsDiskHydration) {
      primaryTab.content = editorEl.value;
      primaryTab._contentDirty = false;
      primaryTab._contentDirtyEditor = null;
      primaryTab.cursorPos = editorEl.selectionStart;
    }
    if (isSplitMode && secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
      const secTab = getTab(secondaryTabId);
      if (secTab && !secTab.needsDiskHydration) {
        secTab.content = editorSecondary.value;
        secTab._contentDirty = false;
        secTab._contentDirtyEditor = null;
        secTab.cursorPos = editorSecondary.selectionStart;
      }
    }
  }

  function shouldPersistTabBuffer(tab) {
    return !!(tab && (tab.isDirty === true || !tab.path));
  }

  function syncTabContentRev(tab) {
    const content = persistedContent(tab);
    const tracked = tabContentTracker.get(tab);
    if (!tracked) {
      const initialRev = Number.isInteger(tab.contentRev) && tab.contentRev > 0 ? tab.contentRev : 1;
      tab.contentRev = initialRev;
      tabContentTracker.set(tab, { lastContent: content, contentRev: initialRev });
      return { content, contentRev: initialRev };
    }
    if (tracked.lastContent !== content) {
      tracked.contentRev += 1;
      tracked.lastContent = content;
    }
    tab.contentRev = tracked.contentRev;
    return { content, contentRev: tracked.contentRev };
  }

  function buildSessionManifestTab(tab, includeContent) {
    const hasBuffer = shouldPersistTabBuffer(tab);
    let content = '';
    let contentRev = Number.isInteger(tab.contentRev) && tab.contentRev >= 0 ? tab.contentRev : 0;
    if (hasBuffer || includeContent) {
      const synced = syncTabContentRev(tab);
      content = typeof synced.content === 'string' ? synced.content : '';
      contentRev = synced.contentRev;
    }
    const entry = {
      id: tab.id,
      title: tab.title,
      path: tab.path,
      isDirty: tab.isDirty,
      encoding: tab.encoding,
      cursorPos: tab.cursorPos,
      diskSig: tab.diskSig,
      eol: tab.eol,
      contentRev: contentRev,
      hasBuffer: hasBuffer
    };
    if (includeContent) {
      entry.content = content;
    }
    return entry;
  }

  function buildCompactSessionManifest(includeContentPredicate) {
    return {
      version: SESSION_FORMAT_VERSION,
      activeTabId: activeTabId,
      tabCounter: tabCounter,
      isSplitMode: !!isSplitMode,
      secondaryTabId: secondaryTabId || null,
      secondaryViewMode: secondaryViewMode || 'editor',
      activePane: activePane || 'primary',
      isPreviewMode: !!isPreviewMode,
      closedTabs: closedTabs,
      recentFiles: recentFiles,
      tabs: tabs.map((tab) => buildSessionManifestTab(tab, !!(includeContentPredicate && includeContentPredicate(tab))))
    };
  }

  // Compact localStorage snapshot: manifest metadata + content ONLY for the active pane
  // (and secondary pane when split) so first paint stays synchronous without writing
  // multi-MB background tabs to localStorage.
  function buildLocalSessionJson() {
    syncActiveEditorsIntoTabs();
    const manifest = buildCompactSessionManifest((tab) => {
      if (tab.id === activeTabId) return !tab.needsDiskHydration;
      if (isSplitMode && secondaryTabId && tab.id === secondaryTabId) return !tab.needsDiskHydration;
      return false;
    });
    return JSON.stringify(manifest);
  }

  // Incremental delta payload for saveSessionDelta / saveSessionDeltaSync:
  // sends the compact manifest, persistedContent(t) ONLY for dirty/untitled tabs whose
  // contentRev changed since the last acknowledged save, and removeBuffers for closed
  // or newly clean tabs.
  function buildSessionDeltaPayload() {
    syncActiveEditorsIntoTabs();
    const buffers = Object.create(null);
    const bufferRevs = Object.create(null);
    const sentBufferRevs = [];
    const liveBufferIds = new Set();

    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      if (!shouldPersistTabBuffer(tab)) continue;
      liveBufferIds.add(tab.id);
      const { content, contentRev } = syncTabContentRev(tab);
      if (acknowledgedBufferRevs.get(tab.id) !== contentRev) {
        buffers[tab.id] = typeof content === 'string' ? content : '';
        bufferRevs[tab.id] = contentRev;
        sentBufferRevs.push([tab.id, contentRev]);
      }
    }

    const removeBuffers = [];
    for (const prevId of acknowledgedBufferRevs.keys()) {
      if (!liveBufferIds.has(prevId)) {
        removeBuffers.push(prevId);
      }
    }

    const manifest = buildCompactSessionManifest(() => false);
    return {
      deltaJson: JSON.stringify({
        manifest: manifest,
        buffers: buffers,
        bufferRevs: bufferRevs,
        removeBuffers: removeBuffers
      }),
      sentBufferRevs: sentBufferRevs,
      removeBuffers: removeBuffers
    };
  }

  function commitAcknowledgedDelta(sentBufferRevs, removeBuffers) {
    for (let i = 0; i < sentBufferRevs.length; i++) {
      const [id, rev] = sentBufferRevs[i];
      const prev = acknowledgedBufferRevs.get(id);
      if (prev === undefined || rev > prev) {
        acknowledgedBufferRevs.set(id, rev);
      }
    }
    for (let i = 0; i < removeBuffers.length; i++) {
      acknowledgedBufferRevs.delete(removeBuffers[i]);
    }
  }

  function seedAcknowledgedBuffersFromBackend(sessionData) {
    acknowledgedBufferRevs.clear();
    if (!sessionData || sessionData.version !== SESSION_FORMAT_VERSION || !Array.isArray(sessionData.tabs)) {
      return;
    }
    for (let i = 0; i < sessionData.tabs.length; i++) {
      const rawTab = sessionData.tabs[i];
      if (!rawTab || rawTab.hasBuffer !== true || typeof rawTab.id !== 'string') continue;
      const liveTab = getTab(rawTab.id);
      if (!liveTab || !shouldPersistTabBuffer(liveTab)) continue;
      const rev = Number.isInteger(rawTab.contentRev) && rawTab.contentRev > 0 ? rawTab.contentRev : 1;
      liveTab.contentRev = rev;
      tabContentTracker.set(liveTab, { lastContent: persistedContent(liveTab), contentRev: rev });
      acknowledgedBufferRevs.set(liveTab.id, rev);
    }
  }

  function cancelPendingSessionSaveTimer() {
    if (sessionSaveTimer) {
      clearTimeout(sessionSaveTimer);
      sessionSaveTimer = null;
    }
    sessionSaveAskedAt = 0;
  }

  function writeLocalSessionCache() {
    const localJson = buildLocalSessionJson();
    try {
      localStorage.setItem('syki_session_v1', localJson);
    } catch (e) {}
    return localJson;
  }

  let sessionSaveAskedAt = 0; // when the session was first asked to be saved since it last was
  let sessionSaveDirtyAt = 0;
  function scheduleSessionSaveFlush(delay) {
    sessionSaveTimer = setTimeout(() => {
      const now = Date.now();
      const maxWaitRemaining = 5000 - (now - sessionSaveAskedAt);
      const idleRemaining = 1000 - (now - sessionSaveDirtyAt);
      if (maxWaitRemaining > 0 && idleRemaining > 0) {
        scheduleSessionSaveFlush(Math.min(idleRemaining, maxWaitRemaining));
        return;
      }
      sessionSaveAskedAt = 0;
      sessionSaveDirtyAt = 0;
      sessionSaveTimer = null;
      savePersistentSession();
    }, delay);
  }
  function saveSessionDebounced() {
    // 1 s after the last change, but never later than 5 s after the first one: with keystrokes closer together than 1 s a plain
    // debounce writes nothing while the person types, and a crash loses all of it.
    const now = Date.now();
    sessionSaveDirtyAt = now;
    if (!sessionSaveAskedAt) sessionSaveAskedAt = now;
    if (sessionSaveTimer) return;
    const delay = Math.max(0, Math.min(1000, 5000 - (now - sessionSaveAskedAt)));
    scheduleSessionSaveFlush(delay);
  }

  let sessionSaveInFlight = null;
  let sessionSavePending = false;
  let sessionSavePendingSync = false;

  async function performSessionSavePass(useSync, skipLocalCache) {
    if (isSecondaryWindow || config.general.restoreSession === false) return;
    cancelPendingSessionSaveTimer();
    if (!skipLocalCache) writeLocalSessionCache();

    const hasSync = !!(window.backend && typeof window.backend.saveSessionDeltaSync === 'function');
    const hasAsync = !!(window.backend && typeof window.backend.saveSessionDelta === 'function');
    if (!hasSync && !hasAsync) return;

    const { deltaJson, sentBufferRevs, removeBuffers } = buildSessionDeltaPayload();
    try {
      if (useSync && hasSync) {
        await window.backend.saveSessionDeltaSync(deltaJson);
      } else if (hasAsync) {
        await window.backend.saveSessionDelta(deltaJson);
      } else {
        await window.backend.saveSessionDeltaSync(deltaJson);
      }
      commitAcknowledgedDelta(sentBufferRevs, removeBuffers);
    } catch (e) {
      console.warn('Failed to save session delta to backend:', e);
    }
  }

  function enqueueSessionSave(useSync) {
    if (isSecondaryWindow || config.general.restoreSession === false) {
      return Promise.resolve();
    }
    cancelPendingSessionSaveTimer();
    writeLocalSessionCache();

    if (sessionSaveInFlight) {
      sessionSavePending = true;
      if (useSync) sessionSavePendingSync = true;
      return sessionSaveInFlight;
    }

    const runLoop = (async () => {
      let nextSync = !!useSync;
      let firstPass = true;
      try {
        while (true) {
          sessionSavePending = false;
          sessionSavePendingSync = false;
          await performSessionSavePass(nextSync, firstPass);
          firstPass = false;
          if (!sessionSavePending) break;
          nextSync = sessionSavePendingSync;
        }
      } finally {
        sessionSaveInFlight = null;
      }
    })();

    sessionSaveInFlight = runLoop;
    return runLoop;
  }

  function savePersistentSession() {
    return enqueueSessionSave(false);
  }

  function flushSessionSaveSync() {
    return enqueueSessionSave(true);
  }

  window.__sykiBeforeQuit = flushSessionSaveSync;

  async function hydrateTabFromDisk(tab) {
    if (!tab || !tab.needsDiskHydration || !tab.path) return false;
    if (!window.backend || typeof window.backend.readFileByPath !== 'function') return false;
    if (diskHydrationInFlight.has(tab.id)) return diskHydrationInFlight.get(tab.id);
    const task = (async () => {
      try {
        const res = await window.backend.readFileByPath(tab.path);
        if (getTab(tab.id) !== tab || !tab.needsDiskHydration) return false;
        if (!res || typeof res.content !== 'string') return false;
        if (tab.isDirty) {
          tab.needsDiskHydration = false;
          return false;
        }
        const prevSig = tab.diskSig || '';
        tab.content = res.content;
        tab.needsDiskHydration = false;
        tab.cursorPos = Math.min(Math.max(0, Number.isFinite(tab.cursorPos) ? tab.cursorPos : 0), res.content.length);
        rememberDiskText(tab, res.content, res.content);
        if (tabUndoHistory) tabUndoHistory.syncBaseline(tab.id, tab.content);
        if (activeTabId === tab.id && editorEl) {
          editorEl.value = res.content;
          editorEl.selectionStart = editorEl.selectionEnd = tab.cursorPos;
          cachedLineCount = 0;
          updateLineNumbers();
          updateStatusBar();
          if (isPreviewMode) renderPreview();
        }
        if (isSplitMode && secondaryTabId === tab.id) updateSecondaryPane();
        return !!(prevSig && tab.diskSig && prevSig !== tab.diskSig);
      } catch (_) {
        return false;
      } finally {
        diskHydrationInFlight.delete(tab.id);
      }
    })();
    diskHydrationInFlight.set(tab.id, task);
    return task;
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
      const hasContent = typeof r.content === 'string';
      const content = hasContent ? r.content : '';
      const isDirty = r.isDirty === true;
      const needsDiskHydration = !!(path && !isDirty && !hasContent);
      const cursorPos = Number.isFinite(r.cursorPos)
        ? (needsDiskHydration ? Math.max(0, Math.floor(r.cursorPos)) : Math.min(Math.max(0, Math.floor(r.cursorPos)), content.length))
        : content.length;
      const tab = {
        id: id,
        title: (typeof r.title === 'string' && r.title) || path.split(/[\\/]/).pop() || `${t('untitled')}.md`,
        path: path,
        content: content,
        isDirty: isDirty,
        encoding: (typeof r.encoding === 'string' && r.encoding) || 'UTF-8',
        cursorPos: cursorPos
      };
      if (needsDiskHydration) tab.needsDiskHydration = true;
      if (Number.isInteger(r.contentRev) && r.contentRev >= 0) tab.contentRev = r.contentRev;
      if (typeof r.diskSig === 'string') tab.diskSig = r.diskSig;
      if (typeof r.eol === 'string') tab.eol = r.eol;
      if (r.isAutoTitle === true) tab.isAutoTitle = true; // written by older versions; the current session format leaves it out
      out.push(tab);
    });
    return out;
  }

  function restoreSessionFromData(sessionData) {
    if (sessionData && typeof sessionData === 'object') {
      closedTabs = (window.TabStrip && typeof window.TabStrip.normalizeClosedTabs === 'function')
        ? window.TabStrip.normalizeClosedTabs(sessionData.closedTabs)
        : [];
      recentFiles = (window.TabStrip && typeof window.TabStrip.normalizeRecentFiles === 'function')
        ? window.TabStrip.normalizeRecentFiles(sessionData.recentFiles)
        : [];
    }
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
        if (
          a.tabs[i].id !== b.tabs[i].id ||
          typeof a.tabs[i].content !== typeof b.tabs[i].content ||
          a.tabs[i].content !== b.tabs[i].content ||
          a.tabs[i].path !== b.tabs[i].path ||
          !!a.tabs[i].isDirty !== !!b.tabs[i].isDirty
        ) {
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
    flushSessionSaveSync();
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

    // Ask the WebView2 host for the real disk paths synchronously before any await yields the drop event.
    const hostPathsPromise = (!editor && dropped.length > 0 && window.backend && typeof window.backend.resolveDroppedFilePaths === 'function')
      ? window.backend.resolveDroppedFilePaths(dropped).catch(() => [])
      : null;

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
      const hostPaths = hostPathsPromise ? await hostPathsPromise : [];
      const mediaBatch = []; // the images and recordings of this drop: one note, read in parallel (openDroppedMediaBatch)
      for (let i = 0; i < dropped.length; i++) {
        const file = dropped[i];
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
          // Prefer the real filesystem path resolved by the WebView2 host from AdditionalObjects
          // so files dropped from outside the workspace open in place instead of creating a copy.
          const hostPath = typeof hostPaths[i] === 'string' ? hostPaths[i] : '';
          const linked = hostPath || (await resolveDroppedFilePath(file));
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
      scrapDir: (config.scraps && config.scraps.scrapDir) || '',
      tabGeneral: t('tabGeneral'),
      tabModel: t('tabModel')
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
        const st = editorEl.scrollTop || 0;
        cachedPrimaryScrollTop = st;
        if (lineNumbersEl && !editorEl.__sykiVirtualEditor) {
          lineNumbersEl.scrollTop = st;
          lastSyncedPrimaryGutterScrollTop = st;
        }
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
    if (window.__earlyKeys && window.__earlyKeys.length > 0 && editorEl) {
      const earlyChars = window.__earlyKeys.join('');
      window.__earlyKeys = [];
      insertTextWithUndo(earlyChars, editorEl);
    }
    if (window.__earlyPendingVoice) {
      window.__earlyPendingVoice = false;
      triggerVoiceToggle();
    }
    if (window.backend && typeof window.backend.onEvent === 'function') {
      window.backend.onEvent('startup:early_input', (payload) => {
        if (!payload) return;
        if (payload.newTab) createTab();
        if (typeof payload.chars === 'string' && payload.chars.length > 0 && editorEl) {
          insertTextWithUndo(payload.chars, editorEl);
        }
        if (payload.voice && !isVoiceRecordingNow()) {
          triggerVoiceToggle();
        }
      });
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
        if (typeof bindGutterObserversOnce === 'function') bindGutterObserversOnce();
        if (typeof recomputeHeaderOverflow === 'function') recomputeHeaderOverflow();
        if (window.A11y) {
          if (typeof window.A11y.init === 'function') window.A11y.init(document);
          if (typeof window.A11y.refresh === 'function') window.A11y.refresh();
          if (typeof window.A11y.syncEditorExitHint === 'function') {
            const exitKey = formatShortcutForDisplay((config && config.shortcuts && config.shortcuts.focusChrome) || 'F6');
            window.A11y.syncEditorExitHint(document, exitKey);
          }
        }
      });
    } else if (typeof bindGutterObserversOnce === 'function') {
      bindGutterObserversOnce();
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
              // Local session matches open tabs; skip redundant DOM rebuild, but still sync history & acks.
              const backendData = JSON.parse(backendSessionStr);
              if (backendSessionStr !== lastRestoredSessionRaw) {
                if (backendData && typeof backendData === 'object') {
                  if (window.TabStrip && typeof window.TabStrip.normalizeClosedTabs === 'function') {
                    closedTabs = window.TabStrip.normalizeClosedTabs(backendData.closedTabs);
                  }
                  if (window.TabStrip && typeof window.TabStrip.normalizeRecentFiles === 'function') {
                    recentFiles = window.TabStrip.normalizeRecentFiles(backendData.recentFiles);
                  }
                }
                lastRestoredSessionRaw = backendSessionStr;
              }
              seedAcknowledgedBuffersFromBackend(backendData);
            } else {
              const sessionData = JSON.parse(backendSessionStr);
              if (sessionData && Array.isArray(sessionData.tabs) && sessionData.tabs.length > 0) {
                // Preserve already-painted localStorage content for clean file-backed tabs
                // when backend manifest intentionally omitted their content.
                if (restored && Array.isArray(tabs) && tabs.length > 0) {
                  const localById = new Map(tabs.map((lt) => [lt.id, lt]));
                  for (let i = 0; i < sessionData.tabs.length; i++) {
                    const bt = sessionData.tabs[i];
                    if (!bt || typeof bt.content === 'string' || !bt.path || bt.isDirty === true) continue;
                    const lt = localById.get(String(bt.id));
                    if (lt && !lt.needsDiskHydration && lt.path === bt.path && (!bt.diskSig || lt.diskSig === bt.diskSig)) {
                      bt.content = lt.content;
                    }
                  }
                }
                restoreSessionFromData(sessionData);
                seedAcknowledgedBuffersFromBackend(sessionData);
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
        await openExternalNotePayload(startupFile);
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
    const scheduleBackgroundStartupSync = () => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          setTimeout(runBackgroundStartupSync, BOOT_POLICY.backgroundSyncDelayMs);
        });
      } else {
        setTimeout(runBackgroundStartupSync, BOOT_POLICY.backgroundSyncDelayMs);
      }
    };
    scheduleBackgroundStartupSync();

    if (!isSecondaryWindow) {
      setTimeout(checkPendingVoiceCaches, BOOT_POLICY.voiceRecoveryDelayMs);
    }
  }

  // Asynchronous background update checker (Zero impact on startup)

  // Non-modal Inline Voice Setup / Warning Banner
  let voiceBannerKind = '';
  let voiceBannerWired = false;
  let voiceBannerA11y = null;
  let voiceRecoveryBarA11y = null;
  function ensureVoiceBannerWired() {
    if (voiceBannerWired) return;
    const banner = document.getElementById('voice-inline-banner');
    if (!banner) return;
    voiceBannerWired = true;
    voiceBannerA11y = (window.A11y && typeof window.A11y.bindRecoverySurface === 'function')
      ? window.A11y.bindRecoverySurface(banner, {
          isOpen: () => !banner.classList.contains('hidden'),
          onClose: () => hideVoiceBanner()
        })
      : null;
    const btnClose = document.getElementById('btn-voice-banner-close');
    const btnSettings = document.getElementById('btn-voice-banner-settings');
    const btnInstallLocal = document.getElementById('btn-voice-banner-install-local');
    const btnCheckAudio = document.getElementById('btn-voice-banner-check-audio');
    if (btnClose) btnClose.onclick = () => hideVoiceBanner();
    if (btnSettings) btnSettings.onclick = () => {
      hideVoiceBanner('setup');
      openSettings('media');
    };
    if (btnInstallLocal) btnInstallLocal.onclick = async () => {
      hideVoiceBanner('setup');
      await openSettings('media');
      setTimeout(() => {
        const installBtn = document.getElementById('btn-speech-rt-install') || document.getElementById('btn-speech-batch-install');
        if (installBtn && !installBtn.disabled && !installBtn.classList.contains('hidden')) {
          installBtn.click();
        }
      }, 120);
    };
    if (btnCheckAudio) btnCheckAudio.onclick = async () => {
      await openSettings('media');
      setTimeout(() => {
        const checkBtn = document.getElementById('btn-check-meeting-audio');
        if (checkBtn && !checkBtn.disabled) checkBtn.click();
      }, 120);
    };
  }

  function showVoiceBanner(opts) {
    const banner = document.getElementById('voice-inline-banner');
    if (!banner) {
      ensureModalHydrated('voice-inline-banner', 'partials/voice-inline-banner.html', null, { container: 'workspace' })
        .then(() => { if (document.getElementById('voice-inline-banner')) showVoiceBanner(opts); })
        .catch(() => {});
      return;
    }
    const textEl = document.getElementById('voice-inline-banner-text');
    const metaEl = document.getElementById('voice-inline-banner-meta');
    const btnCheckAudio = document.getElementById('btn-voice-banner-check-audio');
    const btnInstallLocal = document.getElementById('btn-voice-banner-install-local');
    const btnSettings = document.getElementById('btn-voice-banner-settings');
    const btnClose = document.getElementById('btn-voice-banner-close');
    if (!banner || !textEl) return;
    ensureVoiceBannerWired();
    const o = opts || {};
    voiceBannerKind = o.kind || 'setup';
    const isErr = voiceBannerKind === 'meeting-error';
    const wasHidden = banner.classList.contains('hidden');
    if (wasHidden && voiceBannerA11y) voiceBannerA11y.rememberOpener();
    banner.classList.toggle('is-error', isErr);
    textEl.textContent = o.text || '';
    if (metaEl) {
      metaEl.textContent = o.meta || '';
      metaEl.classList.toggle('hidden', !o.meta);
    }
    if (btnCheckAudio) btnCheckAudio.classList.toggle('hidden', !o.showCheckAudio);
    if (btnInstallLocal) btnInstallLocal.classList.toggle('hidden', !o.showInstallLocal);
    if (btnSettings) btnSettings.classList.toggle('hidden', o.showSettings === false);
    banner.classList.remove('hidden');
    if (voiceBannerA11y) {
      voiceBannerA11y.handoffFocus([btnInstallLocal, btnCheckAudio, btnSettings, btnClose]);
    }
    const announceText = [o.text, o.meta].filter(Boolean).join(' ').trim();
    if (announceText && window.A11y && typeof window.A11y.announce === 'function') {
      window.A11y.announce(announceText, isErr ? 'assertive' : 'polite');
    }
  }

  function hideVoiceBanner(expectedKind) {
    if (expectedKind && voiceBannerKind && voiceBannerKind !== expectedKind) return;
    const banner = document.getElementById('voice-inline-banner');
    const wasOpen = !!(banner && !banner.classList.contains('hidden'));
    if (banner) banner.classList.add('hidden');
    voiceBannerKind = '';
    if (wasOpen && voiceBannerA11y) voiceBannerA11y.restoreFocus();
  }

  // Pending Voice Recovery Banner (AAA)
  async function checkPendingVoiceCaches() {
    if (!window.backend || typeof window.backend.listVoiceCaches !== 'function') return;
    try {
      const caches = await window.backend.listVoiceCaches();
      if (!Array.isArray(caches) || caches.length === 0) return;

      await ensureModalHydrated('voice-recovery-bar', 'partials/voice-recovery-bar.html', null, { container: 'workspace' });
      const bar = document.getElementById('voice-recovery-bar');
      const textEl = document.getElementById('voice-recovery-text');
      const progressWrap = document.getElementById('voice-recovery-progress-wrap');
      const progressEl = document.getElementById('voice-recovery-progress');
      const btnTranscribe = document.getElementById('btn-voice-recovery-transcribe');
      const btnRetry = document.getElementById('btn-voice-recovery-retry');
      const btnSettings = document.getElementById('btn-voice-recovery-settings');
      const btnCancel = document.getElementById('btn-voice-recovery-cancel');
      const btnDiscard = document.getElementById('btn-voice-recovery-discard');
      const btnClose = document.getElementById('btn-voice-recovery-close');
      if (!bar || !textEl || !btnTranscribe || !btnDiscard) return;

      let activeItems = caches.slice();
      let running = false;
      let cancelRequested = false;

      const hideBar = () => {
        const wasOpen = !bar.classList.contains('hidden');
        if (running) cancelRequested = true;
        bar.classList.add('hidden');
        if (wasOpen && voiceRecoveryBarA11y) voiceRecoveryBarA11y.restoreFocus();
      };

      if (voiceRecoveryBarA11y && typeof voiceRecoveryBarA11y.destroy === 'function') {
        voiceRecoveryBarA11y.destroy();
      }
      voiceRecoveryBarA11y = (window.A11y && typeof window.A11y.bindRecoverySurface === 'function')
        ? window.A11y.bindRecoverySurface(bar, {
            isOpen: () => !bar.classList.contains('hidden'),
            onClose: hideBar
          })
        : null;

      const setBarMode = (mode) => {
        if (progressWrap) progressWrap.classList.toggle('hidden', mode !== 'running' && mode !== 'failed');
        btnTranscribe.classList.toggle('hidden', mode !== 'idle');
        if (btnRetry) btnRetry.classList.toggle('hidden', mode !== 'failed');
        if (btnSettings) btnSettings.classList.toggle('hidden', mode !== 'failed');
        if (btnCancel) btnCancel.classList.toggle('hidden', mode !== 'running');
        btnDiscard.classList.toggle('hidden', mode === 'running');
        if (btnClose) btnClose.classList.toggle('hidden', mode === 'running');
        if (voiceRecoveryBarA11y) {
          if (mode === 'running') {
            voiceRecoveryBarA11y.handoffFocus([btnCancel]);
          } else if (mode === 'failed') {
            voiceRecoveryBarA11y.handoffFocus([btnRetry, btnSettings, btnDiscard, btnClose]);
          } else {
            voiceRecoveryBarA11y.handoffFocus([btnTranscribe, btnDiscard, btnClose]);
          }
        }
      };

      const renderIdle = () => {
        const count = activeItems.length;
        const latest = activeItems[0];
        textEl.textContent = count === 1
          ? t('voiceRecoverySingle', { timestamp: latest.timestamp, size: latest.sizeStr })
          : t('voiceRecoveryMultiple', { count: String(count), timestamp: latest.timestamp, size: latest.sizeStr });
        const wasHidden = bar.classList.contains('hidden');
        if (wasHidden && voiceRecoveryBarA11y) voiceRecoveryBarA11y.rememberOpener();
        setBarMode('idle');
        bar.classList.remove('hidden');
      };

      renderIdle();

      if (btnClose) btnClose.onclick = hideBar;
      if (btnSettings) btnSettings.onclick = () => openSettings('media');
      if (btnCancel) btnCancel.onclick = () => {
        if (!running) return;
        cancelRequested = true;
        btnCancel.disabled = true;
      };

      btnDiscard.onclick = async () => {
        if (running) return;
        const count = activeItems.length;
        if (!(await customConfirm(t('voiceRecoveryDiscardConfirm', { count: String(count) })))) return;
        try {
          if (activeItems.length === caches.length && window.backend.discardAllVoiceCaches) {
            await window.backend.discardAllVoiceCaches();
          } else {
            for (const c of activeItems) {
              await window.backend.discardVoiceCache(c.path);
            }
          }
          showMessage(t('voiceDiscardSuccess'), 2500);
        } catch (e) {
          showMessage(String((e && e.message) || e), 4000, { important: true });
        }
        hideBar();
      };

      const runBatch = async (itemsToRun) => {
        if (running || !itemsToRun.length) return;
        running = true;
        cancelRequested = false;
        if (btnCancel) btnCancel.disabled = false;
        setBarMode('running');

        const jobs = itemsToRun.map((item) => {
          const profile = item.kind === 'meeting' ? 'batch' : 'realtime';
          const timeout = item.kind === 'meeting' ? 300 : 0;
          const voiceJSON = window.VoiceInput && window.VoiceInput.configJSON
            ? window.VoiceInput.configJSON(config, { timeout, profile })
            : '{}';
          let engine = '';
          try { engine = String((JSON.parse(voiceJSON) || {}).engine || '').trim(); } catch (e) { /* ignore */ }
          return { item, voiceJSON, isLocal: engine === 'whisper-local' };
        });

        const total = jobs.length;
        if (progressEl) {
          progressEl.max = total;
          progressEl.value = 0;
        }

        const hasLocal = jobs.some(j => j.isLocal);
        const concurrency = hasLocal ? 1 : Math.min(4, total);
        const successResults = [];
        const failedItems = [];
        const started = new Array(total).fill(false);
        let completed = 0;
        let nextJobIdx = 0;

        const updateProgressUi = (currentItem) => {
          if (progressEl) progressEl.value = completed;
          const shownIdx = Math.min(completed + 1, total);
          const item = currentItem || (jobs[Math.min(completed, total - 1)] && jobs[Math.min(completed, total - 1)].item) || { timestamp: '', sizeStr: '' };
          const key = failedItems.length > 0 ? 'voiceRecoveryProgressWithFailed' : 'voiceRecoveryProgress';
          textEl.textContent = t(key, {
            done: String(shownIdx),
            total: String(total),
            timestamp: item.timestamp || '',
            size: item.sizeStr || '',
            failed: String(failedItems.length)
          });
        };

        updateProgressUi(jobs[0].item);

        async function runRecoveryWorker() {
          while (nextJobIdx < jobs.length) {
            if (cancelRequested) break;
            const idx = nextJobIdx++;
            started[idx] = true;
            const { item, voiceJSON } = jobs[idx];
            updateProgressUi(item);
            const headingLine = `## ${t('voiceRecoveryHeading', { timestamp: item.timestamp, size: item.sizeStr })}`;
            try {
              let text = '';
              if (window.backend.transcribeVoiceCache) {
                text = await window.backend.transcribeVoiceCache(item.path, voiceJSON);
              }
              if (text && text.trim()) {
                successResults.push({ idx, content: `${headingLine}\n\n${text.trim()}` });
              } else {
                successResults.push({ idx, content: `${headingLine}\n\n> ${t('voiceRecoveryEmpty')}` });
              }
            } catch (err) {
              failedItems.push(item);
            }
            completed++;
            if (progressEl) progressEl.value = completed;
            if (!cancelRequested && completed < total) {
              updateProgressUi(jobs[Math.min(nextJobIdx, total - 1)].item);
            }
          }
        }

        await Promise.all(Array.from({ length: concurrency }, () => runRecoveryWorker()));
        running = false;

        // Unstarted items (when canceled) stay on disk alongside failed items for retry.
        const remainingItems = failedItems.slice();
        for (let i = 0; i < jobs.length; i++) {
          if (!started[i]) remainingItems.push(jobs[i].item);
        }

        if (successResults.length > 0) {
          successResults.sort((a, b) => a.idx - b.idx);
          const nowStr = new Date().toISOString().slice(0, 10);
          const tabTitle = `${t('voiceRecoveryTabPrefix')}${nowStr}.md`;
          const body = successResults.map(r => r.content).join('\n\n---\n\n') + '\n';
          const tab = createTab(tabTitle, body);
          tab.isAutoTitle = false;
          tab.isDirty = true;
          armAutoSave(tab);
          renderTabs();
        }

        if (remainingItems.length > 0) {
          activeItems = remainingItems;
          if (progressEl) progressEl.value = completed;
          textEl.textContent = cancelRequested
            ? t('voiceRecoveryCanceled', { done: String(successResults.length), remaining: String(remainingItems.length) })
            : t('voiceRecoveryPartialFailed', { done: String(successResults.length), failed: String(remainingItems.length) });
          setBarMode('failed');
          bar.classList.remove('hidden');
        } else {
          showMessage(
            successResults.length > 0
              ? t('voiceRecoveryRestored', { count: String(successResults.length) })
              : t('voiceRecoveryEmpty'),
            3500
          );
          hideBar();
        }
      };

      btnTranscribe.onclick = () => runBatch(activeItems);
      if (btnRetry) btnRetry.onclick = () => runBatch(activeItems);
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


    Object.defineProperties(SykiApp, {
      backendConfigLoadFailed: { get() { return backendConfigLoadFailed; }, set(v) { backendConfigLoadFailed = v; }, enumerable: true, configurable: true },
      sessionSaveTimer: { get() { return sessionSaveTimer; }, set(v) { sessionSaveTimer = v; }, enumerable: true, configurable: true },
      sessionSaveAskedAt: { get() { return sessionSaveAskedAt; }, set(v) { sessionSaveAskedAt = v; }, enumerable: true, configurable: true },
      sessionSaveDirtyAt: { get() { return sessionSaveDirtyAt; }, set(v) { sessionSaveDirtyAt = v; }, enumerable: true, configurable: true },
      sessionSaveInFlight: { get() { return sessionSaveInFlight; }, set(v) { sessionSaveInFlight = v; }, enumerable: true, configurable: true },
      sessionSavePending: { get() { return sessionSavePending; }, set(v) { sessionSavePending = v; }, enumerable: true, configurable: true },
      sessionSavePendingSync: { get() { return sessionSavePendingSync; }, set(v) { sessionSavePendingSync = v; }, enumerable: true, configurable: true },
      lastRestoredSessionRaw: { get() { return lastRestoredSessionRaw; }, set(v) { lastRestoredSessionRaw = v; }, enumerable: true, configurable: true },
      dropZonesInstance: { get() { return dropZonesInstance; }, set(v) { dropZonesInstance = v; }, enumerable: true, configurable: true },
      voiceBannerKind: { get() { return voiceBannerKind; }, set(v) { voiceBannerKind = v; }, enumerable: true, configurable: true },
      voiceBannerWired: { get() { return voiceBannerWired; }, set(v) { voiceBannerWired = v; }, enumerable: true, configurable: true },
      voiceBannerA11y: { get() { return voiceBannerA11y; }, set(v) { voiceBannerA11y = v; }, enumerable: true, configurable: true },
      voiceRecoveryBarA11y: { get() { return voiceRecoveryBarA11y; }, set(v) { voiceRecoveryBarA11y = v; }, enumerable: true, configurable: true },
      loadAppearanceGroup: { get() { return loadAppearanceGroup; }, enumerable: true, configurable: true },
      loadLocalConfigSync: { get() { return loadLocalConfigSync; }, enumerable: true, configurable: true },
      syncBackendConfig: { get() { return syncBackendConfig; }, enumerable: true, configurable: true },
      loadPlatformCapabilities: { get() { return loadPlatformCapabilities; }, enumerable: true, configurable: true },
      applyImeGuardianCapabilityDefault: { get() { return applyImeGuardianCapabilityDefault; }, enumerable: true, configurable: true },
      updateImeGuardianCapabilityHint: { get() { return updateImeGuardianCapabilityHint; }, enumerable: true, configurable: true },
      applyTrayCapabilityUI: { get() { return applyTrayCapabilityUI; }, enumerable: true, configurable: true },
      SESSION_FORMAT_VERSION: { get() { return SESSION_FORMAT_VERSION; }, enumerable: true, configurable: true },
      tabContentTracker: { get() { return tabContentTracker; }, enumerable: true, configurable: true },
      acknowledgedBufferRevs: { get() { return acknowledgedBufferRevs; }, enumerable: true, configurable: true },
      diskHydrationInFlight: { get() { return diskHydrationInFlight; }, enumerable: true, configurable: true },
      syncActiveEditorsIntoTabs: { get() { return syncActiveEditorsIntoTabs; }, enumerable: true, configurable: true },
      shouldPersistTabBuffer: { get() { return shouldPersistTabBuffer; }, enumerable: true, configurable: true },
      syncTabContentRev: { get() { return syncTabContentRev; }, enumerable: true, configurable: true },
      buildSessionManifestTab: { get() { return buildSessionManifestTab; }, enumerable: true, configurable: true },
      buildCompactSessionManifest: { get() { return buildCompactSessionManifest; }, enumerable: true, configurable: true },
      buildLocalSessionJson: { get() { return buildLocalSessionJson; }, enumerable: true, configurable: true },
      buildSessionDeltaPayload: { get() { return buildSessionDeltaPayload; }, enumerable: true, configurable: true },
      commitAcknowledgedDelta: { get() { return commitAcknowledgedDelta; }, enumerable: true, configurable: true },
      seedAcknowledgedBuffersFromBackend: { get() { return seedAcknowledgedBuffersFromBackend; }, enumerable: true, configurable: true },
      cancelPendingSessionSaveTimer: { get() { return cancelPendingSessionSaveTimer; }, enumerable: true, configurable: true },
      writeLocalSessionCache: { get() { return writeLocalSessionCache; }, enumerable: true, configurable: true },
      scheduleSessionSaveFlush: { get() { return scheduleSessionSaveFlush; }, enumerable: true, configurable: true },
      saveSessionDebounced: { get() { return saveSessionDebounced; }, enumerable: true, configurable: true },
      performSessionSavePass: { get() { return performSessionSavePass; }, enumerable: true, configurable: true },
      enqueueSessionSave: { get() { return enqueueSessionSave; }, enumerable: true, configurable: true },
      savePersistentSession: { get() { return savePersistentSession; }, enumerable: true, configurable: true },
      flushSessionSaveSync: { get() { return flushSessionSaveSync; }, enumerable: true, configurable: true },
      hydrateTabFromDisk: { get() { return hydrateTabFromDisk; }, enumerable: true, configurable: true },
      normalizeSessionTabs: { get() { return normalizeSessionTabs; }, enumerable: true, configurable: true },
      restoreSessionFromData: { get() { return restoreSessionFromData; }, enumerable: true, configurable: true },
      isEquivalentSession: { get() { return isEquivalentSession; }, enumerable: true, configurable: true },
      loadLocalSessionSync: { get() { return loadLocalSessionSync; }, enumerable: true, configurable: true },
      editorUnderPointer: { get() { return editorUnderPointer; }, enumerable: true, configurable: true },
      dropLinkEditor: { get() { return dropLinkEditor; }, enumerable: true, configurable: true },
      getDropZones: { get() { return getDropZones; }, enumerable: true, configurable: true },
      looksLikeTextFile: { get() { return looksLikeTextFile; }, enumerable: true, configurable: true },
      resolveDroppedFilePath: { get() { return resolveDroppedFilePath; }, enumerable: true, configurable: true },
      DROP_MEDIA_MAX_BYTES: { get() { return DROP_MEDIA_MAX_BYTES; }, enumerable: true, configurable: true },
      DROP_CONFIRM_FILES: { get() { return DROP_CONFIRM_FILES; }, enumerable: true, configurable: true },
      droppedMediaKind: { get() { return droppedMediaKind; }, enumerable: true, configurable: true },
      fileAsBase64: { get() { return fileAsBase64; }, enumerable: true, configurable: true },
      DROP_MEDIA_PARALLEL: { get() { return DROP_MEDIA_PARALLEL; }, enumerable: true, configurable: true },
      DROP_MEDIA_WAIT_MS: { get() { return DROP_MEDIA_WAIT_MS; }, enumerable: true, configurable: true },
      droppedMediaPending: { get() { return droppedMediaPending; }, enumerable: true, configurable: true },
      readDroppedMedia: { get() { return readDroppedMedia; }, enumerable: true, configurable: true },
      openDroppedMediaBatch: { get() { return openDroppedMediaBatch; }, enumerable: true, configurable: true },
      welcomeNoteKeys: { get() { return welcomeNoteKeys; }, enumerable: true, configurable: true },
      openWelcomeNoteTab: { get() { return openWelcomeNoteTab; }, enumerable: true, configurable: true },
      showWelcomeOnFirstRun: { get() { return showWelcomeOnFirstRun; }, enumerable: true, configurable: true },
      initDraggablePanels: { get() { return initDraggablePanels; }, enumerable: true, configurable: true },
      initApp: { get() { return initApp; }, enumerable: true, configurable: true },
      ensureVoiceBannerWired: { get() { return ensureVoiceBannerWired; }, enumerable: true, configurable: true },
      showVoiceBanner: { get() { return showVoiceBanner; }, enumerable: true, configurable: true },
      hideVoiceBanner: { get() { return hideVoiceBanner; }, enumerable: true, configurable: true },
      checkPendingVoiceCaches: { get() { return checkPendingVoiceCaches; }, enumerable: true, configurable: true },
      isNewerVersion: { get() { return isNewerVersion; }, enumerable: true, configurable: true },
    });

    if (typeof __features.rpcUi === 'function') __features.rpcUi(SykiApp);
  function initPluginPlatform() {
    bindPluginStatusPillOnce();
    if (!window.__sykiPlugins) {
      window.__sykiPlugins = {
        async list() {
          if (!pluginPlatformState && !hasPotentialPlugins()) return [];
          if (!pluginPlatformState) {
            await bootPluginsOnce();
          }
          if (!pluginPlatformState) return [];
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
          const res = await platform.pluginManager.reload(pluginId, Date.now());
          updatePluginStatusPill();
          return res;
        },
        async resetBreaker(pluginId) {
          return await resetAndReloadPlugin(pluginId);
        },
        async approve(pluginId, sha256, requestedPermissions) {
          return await approveAndReloadPlugin(pluginId, sha256, requestedPermissions);
        },
        async revoke(pluginId) {
          return await revokeAndUnloadPlugin(pluginId);
        },
        async setDevMode(pluginId, enabled) {
          return await setPluginDevModeFlag(pluginId, enabled);
        },
        async listSettings() {
          if (!pluginPlatformState) return [];
          const { platform } = pluginPlatformState;
          if (platform && platform.syki && platform.syki.ui && typeof platform.syki.ui.listRegisteredSettings === 'function') {
            return platform.syki.ui.listRegisteredSettings();
          }
          return [];
        },
        async updateSetting(pluginId, key, value) {
          const { platform } = await ensurePluginPlatform();
          if (platform && platform.syki && platform.syki.ui && typeof platform.syki.ui.updateRegisteredSetting === 'function') {
            return platform.syki.ui.updateRegisteredSetting(pluginId, key, value);
          }
          return null;
        },
        async refreshUi() {
          updatePluginStatusPill();
          await refreshPluginsHub();
        },
        async rescan() {
          return await rescanPlugins();
        },
        async openFolder() {
          return await openPluginsFolder();
        },
        async remove(pluginId) {
          if (!pluginPlatformState) return;
          const { platform } = pluginPlatformState;
          if (platform && platform.pluginManager && typeof platform.pluginManager.remove === 'function') {
            platform.pluginManager.remove(pluginId);
          }
          updatePluginStatusPill();
        },
        async prune(validIds) {
          if (!pluginPlatformState) return;
          const { platform } = pluginPlatformState;
          if (platform && platform.pluginManager && typeof platform.pluginManager.prune === 'function') {
            platform.pluginManager.prune(validIds);
          }
          updatePluginStatusPill();
        },
        async getCommandMeta(commandId) {
          if (!pluginPlatformState && hasPotentialPlugins()) {
            await bootPluginsOnce();
          }
          const { platform } = await ensurePluginPlatform();
          if (platform && platform.syki && platform.syki.sys && typeof platform.syki.sys.getCommandMeta === 'function') {
            return platform.syki.sys.getCommandMeta(String(commandId));
          }
          return null;
        },
        async run(commandId, args) {
          if (!pluginPlatformState && hasPotentialPlugins()) {
            await bootPluginsOnce();
          }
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

    if (hasPotentialPlugins()) {
      setTimeout(() => {
        bootPluginsOnce().catch((err) => {
          console.warn('Plugin loadAll failed:', err);
        });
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

    Object.defineProperties(SykiApp, {
      initPluginPlatform: { get() { return initPluginPlatform; }, enumerable: true, configurable: true },
      syncQcThemeCacheIfNeeded: { get() { return syncQcThemeCacheIfNeeded; }, enumerable: true, configurable: true },
    });
  }
})();
