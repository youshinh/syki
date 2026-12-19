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
    if (!bootInitializing) {
      if (window.ChromeLayout && typeof window.ChromeLayout.syncDividers === 'function') {
        window.ChromeLayout.syncDividers('toolbar', document);
      }
      if (typeof scheduleHeaderOverflowRecompute === 'function') {
        scheduleHeaderOverflowRecompute();
      }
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

  // --- Autonomous Memory Reclaimer (OS WorkingSet & Go Heap Compression) ---
  let memoryTrimTimer = null;
  let lastMemoryTrimScheduledAt = 0;
  function isVoiceRecordingNow() {
    return !!(window.VoiceInput && typeof window.VoiceInput.isRecording === 'function' && window.VoiceInput.isRecording());
  }
  function scheduleMemoryTrim(delayMs = 60000) {
    const now = Date.now();
    if (memoryTrimTimer && delayMs >= 60000 && (now - lastMemoryTrimScheduledAt) < 5000) return;
    if (isVoiceRecordingNow()) {
      if (memoryTrimTimer) { clearTimeout(memoryTrimTimer); memoryTrimTimer = null; }
      return;
    }
    if (memoryTrimTimer) clearTimeout(memoryTrimTimer);
    lastMemoryTrimScheduledAt = now;
    memoryTrimTimer = setTimeout(() => {
      memoryTrimTimer = null;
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
    if (!isPreviewMode && typeof previewPane !== 'undefined' && previewPane && previewPane.childNodes && previewPane.childNodes.length > 0 && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
    }
    if ((!isSplitMode || secondaryViewMode !== 'preview') && typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane && secondaryPreviewPane.childNodes && secondaryPreviewPane.childNodes.length > 0 && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(secondaryPreviewPane);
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
  let isMirroringEditor = false;
  let cachedPrimaryScrollTop = 0;
  let cachedSecondaryScrollTop = 0;
  let lastSyncedPrimaryGutterScrollTop = 0;
  let lastSyncedSecondaryGutterScrollTop = 0;
  let primaryGutterScrollRaf = 0;
  let secondaryGutterScrollRaf = 0;
  const pendingBeforeInput = new WeakMap();
  const pendingCompositionSnap = new WeakMap();

  function getCachedScrollTop(editor) {
    return editor === editorSecondary ? cachedSecondaryScrollTop : cachedPrimaryScrollTop;
  }

  function attachTabContentAccessor(tab, initialContent) {
    if (!tab || typeof tab !== 'object') return tab;
    const seed = initialContent !== undefined
      ? (typeof initialContent === 'string' ? initialContent : (initialContent == null ? '' : String(initialContent)))
      : (typeof tab._content === 'string' ? tab._content : (typeof tab.content === 'string' ? tab.content : ''));
    Object.defineProperty(tab, '_content', {
      value: seed,
      writable: true,
      enumerable: false,
      configurable: true
    });
    Object.defineProperty(tab, 'content', {
      enumerable: true,
      configurable: true,
      get() {
        if (this._contentDirty) {
          return syncTabContent(this);
        }
        return typeof this._content === 'string' ? this._content : '';
      },
      set(val) {
        this._content = typeof val === 'string' ? val : (val == null ? '' : String(val));
        this._contentDirty = false;
        this._contentDirtyEditor = null;
      }
    });
    return tab;
  }

  function syncTabContent(tab, explicitEditor) {
    if (!tab) return '';
    const hasBacking = Object.prototype.hasOwnProperty.call(tab, '_content');
    if (tab._contentDirty) {
      const ed = explicitEditor
        || tab._contentDirtyEditor
        || (tab.id === activeTabId ? editorEl : (isSplitMode && secondaryViewMode === 'editor' && tab.id === secondaryTabId ? editorSecondary : null));
      tab._contentDirty = false;
      tab._contentDirtyEditor = null;
      if (ed) {
        const raw = ed.value;
        const val = typeof raw === 'string' ? raw : '';
        if (hasBacking) {
          tab._content = val;
        } else {
          tab.content = val;
        }
      }
    }
    if (hasBacking) {
      return typeof tab._content === 'string' ? tab._content : '';
    }
    return typeof tab.content === 'string' ? tab.content : '';
  }

  function captureBeforeInputHint(editor, e) {
    if (!editor || isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) return;
    const t = e && e.inputType;
    const atomic = t === 'insertFromPaste' || t === 'deleteByCut' || t === 'insertFromDrop';
    let hint = pendingBeforeInput.get(editor);
    if (!hint) {
      hint = { start: 0, end: 0, atomic: false, active: false };
      pendingBeforeInput.set(editor, hint);
    }
    hint.start = editor.selectionStart;
    hint.end = editor.selectionEnd;
    hint.atomic = atomic;
    hint.active = true;
  }

  function recordAutoHistory(editor, tab, selStart, selEnd) {
    if (!tabUndoHistory || !editor || !tab || isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) {
      if ((isApplyingUndoRedo || suppressAutoHistoryDepth > 0) && editor && editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.consumeLastEdit === 'function') {
        editor.__sykiVirtualEditor.consumeLastEdit();
      }
      return;
    }
    const bi = pendingBeforeInput.get(editor);
    const hasBi = !!(bi && bi.active);
    if (hasBi) bi.active = false;
    const bulkAtomic = !!(editor.__sykiBulkInsertAtomic);
    const bulkSelBefore = editor.__sykiBulkInsertSelBefore;
    const selBefore = hasBi
      ? { start: bi.start, end: bi.end }
      : (bulkSelBefore && typeof bulkSelBefore.start === 'number' && typeof bulkSelBefore.end === 'number'
        ? { start: bulkSelBefore.start, end: bulkSelBefore.end }
        : undefined);
    const afterStart = typeof selStart === 'number' ? selStart : editor.selectionStart;
    const afterEnd = typeof selEnd === 'number' ? selEnd : editor.selectionEnd;
    const atomic = !!(bulkAtomic || (hasBi && bi.atomic));
    const scrollTop = getCachedScrollTop(editor);
    const ve = editor.__sykiVirtualEditor;
    if (ve && !bulkAtomic && typeof tabUndoHistory.recordDelta === 'function') {
      const delta = ve.consumeLastEdit();
      if (delta) {
        const recorded = tabUndoHistory.recordDelta(tab.id, delta, {
          selBefore: selBefore || delta.selBefore,
          selAfter: { start: afterStart, end: afterEnd },
          scrollTop: scrollTop,
          atomic: atomic,
        });
        if (recorded) return;
      }
    }
    tabUndoHistory.record(tab.id, editor.value, {
      selBefore: selBefore,
      selAfter: { start: afterStart, end: afterEnd },
      scrollTop: scrollTop,
      atomic: atomic,
      trustedHint: !!(hasBi && !bulkAtomic),
    });
  }

  function recordAtomicTabEdit(editor, beforeText, selBefore) {
    if (!tabUndoHistory || !editor) return;
    if (editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.consumeLastEdit === 'function') {
      editor.__sykiVirtualEditor.consumeLastEdit();
    }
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
      let patched = false;
      if (typeof res.pos === 'number' && typeof res.oldEnd === 'number' && typeof res.replacement === 'string') {
        try {
          patched = mutateEditorRange(editor, res.pos, res.oldEnd, res.replacement, {
            selAfter: { start: res.selStart, end: res.selEnd },
          });
        } catch (_) {
          patched = false;
        }
      }
      if (!patched || editor.value !== res.text) {
        editor.value = res.text;
        try {
          editor.setSelectionRange(res.selStart, res.selEnd);
        } catch (_) {
          editor.selectionStart = res.selStart;
          editor.selectionEnd = res.selEnd;
        }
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
      tab._contentDirty = false;
      tab._contentDirtyEditor = null;
      tab.cursorPos = res.selStart;

      const nextDirty = !(tab.diskSig && window.DiskSync && window.DiskSync.sum(res.text) === tab.diskSig);
      if (tab.isDirty !== nextDirty) {
        tab.isDirty = nextDirty;
        patchTabItem(tab.id);
      }

      if (tab.isAutoTitle && !tab.path) {
        const headSlice = res.text.slice(0, 1024);
        if (tab._lastTitleHead !== headSlice) {
          syncAutoTitleFromHead(tab, headSlice);
        }
      }

      if (isSplitMode && secondaryViewMode === 'editor' && secondaryTabId === activeTabId) {
        if (editor === editorEl && editorSecondary && editorSecondary.value !== editor.value) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        } else if (editor === editorSecondary && editorEl && editorEl.value !== editor.value) {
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

  // Replaces [start, end) of `editor`. On a focused editable textarea, routes large multi-line edits
  // through BulkInsert.exec (execCommand('insertHTML')) and small edits through
  // document.execCommand('insertText' / 'delete') so Chromium patches the shadow DOM incrementally.
  // Deduplicates native `input` events, verifies exact value fidelity, falls back to setRangeText or
  // .value slicing on failure, and preserves TabUndoHistory atomic/selBefore hints in a finally block.
  function mutateEditorRange(editor, start, end, text, opts) {
    if (!window.BulkInsert || typeof window.BulkInsert.mutateRange !== 'function') return false;
    const o = Object.assign({}, opts, {
      doc: typeof document !== 'undefined' ? document : undefined,
      InputEvent: typeof InputEvent === 'function' ? InputEvent : undefined,
      Event: typeof Event === 'function' ? Event : undefined,
      bulkInsertWanted: typeof window.BulkInsert.wanted === 'function' ? window.BulkInsert.wanted : undefined,
      bulkInsertExec: typeof window.BulkInsert.exec === 'function' ? window.BulkInsert.exec : undefined,
    });
    return window.BulkInsert.mutateRange(editor, start, end, text, o);
  }

  // Inserts `text` at the current selection of `editor` via BulkInsert.exec (for large multi-line
  // inserts) or the shared mutateEditorRange helper, keeping the exact expected text and caret.
  function execInsertTextExact(editor, text) {
    if (!editor) return false;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const before = editor.value;
    const bulk = !!(window.BulkInsert && window.BulkInsert.wanted(text, before));
    if (!(bulk ? window.BulkInsert.exec(editor, text) : mutateEditorRange(editor, start, end, text))) {
      return false;
    }
    const after = editor.value;
    const normText = text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n');
    const baseLen = before.length - (end - start);
    const matchedText = (after.length === baseLen + text.length && after.startsWith(text, start))
      ? text
      : (normText !== text && after.length === baseLen + normText.length && after.startsWith(normText, start) ? normText : null);
    let caret = start + text.length;
    if (
      matchedText !== null &&
      (start === 0 || (after.charCodeAt(0) === before.charCodeAt(0) && after.charCodeAt(start - 1) === before.charCodeAt(start - 1))) &&
      (end === before.length || (after.charCodeAt(after.length - 1) === before.charCodeAt(before.length - 1) && after.charCodeAt(start + matchedText.length) === before.charCodeAt(end)))
    ) {
      caret = start + matchedText.length;
    } else {
      const expected = before.substring(0, start) + text + before.substring(end);
      if (after !== expected) editor.value = expected;
      caret = start + (editor.value.length === baseLen + normText.length ? normText.length : text.length);
    }
    editor.setSelectionRange(caret, caret);
    return true;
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
        success = execInsertTextExact(editor, text);
      } catch (e) {
        success = false;
      }
      if (!success && !editor.disabled && !editor.readOnly) {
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
          success = execInsertTextExact(editor, replacementText);
        } catch (e) {
          success = false;
        }
        if (!success && !editor.disabled && !editor.readOnly) {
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



  // ---- Explicit SykiApp Context & Feature Module Registration ----
  // Shared cross-domain state owned by SykiApp context
  let barVoice, bootInitializing, cliBadgeVerdict, deferredMenusHydrated, htmlPreviewImgCache, isComposing, lastRestoredSessionRaw, pluginPlatformState;

  // @syki-feature-bridge-start
  const SykiApp = Object.create(null);
  SykiApp.register = function registerFeatureApi(api) {
    if (api && typeof api === 'object') Object.assign(SykiApp, api);
  };
  if (typeof window !== 'undefined') window.SykiApp = SykiApp;

  var applyFontSize = function () { return SykiApp.applyFontSize.apply(this, arguments); };
  var applySplitRatio = function () { return SykiApp.applySplitRatio.apply(this, arguments); };
  var applyViewMode = function () { return SykiApp.applyViewMode.apply(this, arguments); };
  var approveAndReloadPlugin = function () { return SykiApp.approveAndReloadPlugin.apply(this, arguments); };
  var armAutoSave = function () { return SykiApp.armAutoSave.apply(this, arguments); };
  var bindDeferredFormatSubmenu = function () { return SykiApp.bindDeferredFormatSubmenu.apply(this, arguments); };
  var bindDeferredMenuSubmenus = function () { return SykiApp.bindDeferredMenuSubmenus.apply(this, arguments); };
  var bindGutterObserversOnce = function () { return SykiApp.bindGutterObserversOnce.apply(this, arguments); };
  var bindPluginStatusPillOnce = function () { return SykiApp.bindPluginStatusPillOnce.apply(this, arguments); };
  var bootPluginsOnce = function () { return SykiApp.bootPluginsOnce.apply(this, arguments); };
  var checkForAppUpdates = function () { return SykiApp.checkForAppUpdates.apply(this, arguments); };
  var checkPendingVoiceCaches = function () { return SykiApp.checkPendingVoiceCaches.apply(this, arguments); };
  var clearGhostText = function () { return SykiApp.clearGhostText.apply(this, arguments); };
  var clearHiddenPreviewPane = function () { return SykiApp.clearHiddenPreviewPane.apply(this, arguments); };
  var closeTab = function () { return SykiApp.closeTab.apply(this, arguments); };
  var createTab = function () { return SykiApp.createTab.apply(this, arguments); };
  var debouncedLivePreview = function () { return SykiApp.debouncedLivePreview.apply(this, arguments); };
  var deriveTitleFromContent = function () { return SykiApp.deriveTitleFromContent.apply(this, arguments); };
  var drawTabs = function () { return SykiApp.drawTabs.apply(this, arguments); };
  var ensurePluginPlatform = function () { return SykiApp.ensurePluginPlatform.apply(this, arguments); };
  var exportPlainText = function () { return SykiApp.exportPlainText.apply(this, arguments); };
  var formatShortcutForDisplay = function () { return SykiApp.formatShortcutForDisplay.apply(this, arguments); };
  var formatTitleWithShortcut = function () { return SykiApp.formatTitleWithShortcut.apply(this, arguments); };
  var formatTogglePreviewTitle = function () { return SykiApp.formatTogglePreviewTitle.apply(this, arguments); };
  var getActiveEditor = function () { return SykiApp.getActiveEditor.apply(this, arguments); };
  var getActiveTab = function () { return SykiApp.getActiveTab.apply(this, arguments); };
  var getCharPixelCoords = function () { return SykiApp.getCharPixelCoords.apply(this, arguments); };
  var getTab = function () { return SykiApp.getTab.apply(this, arguments); };
  var getTabIdForEditor = function () { return SykiApp.getTabIdForEditor.apply(this, arguments); };
  var getTabOverflow = function () { return SykiApp.getTabOverflow.apply(this, arguments); };
  var handleTabClick = function () { return SykiApp.handleTabClick.apply(this, arguments); };
  var hasPotentialPlugins = function () { return SykiApp.hasPotentialPlugins.apply(this, arguments); };
  var hideCursorAura = function () { return SykiApp.hideCursorAura.apply(this, arguments); };
  var initDraggablePanels = function () { return SykiApp.initDraggablePanels.apply(this, arguments); };
  var initPaneResizer = function () { return SykiApp.initPaneResizer.apply(this, arguments); };
  var initStatusAI = function () { return SykiApp.initStatusAI.apply(this, arguments); };
  var initTabDock = function () { return SykiApp.initTabDock.apply(this, arguments); };
  var initTabResizer = function () { return SykiApp.initTabResizer.apply(this, arguments); };
  var isEquivalentSession = function () { return SykiApp.isEquivalentSession.apply(this, arguments); };
  var layoutSectionOpen = function () { return SykiApp.layoutSectionOpen.apply(this, arguments); };
  var loadLocalConfigSync = function () { return SykiApp.loadLocalConfigSync.apply(this, arguments); };
  var loadLocalSessionSync = function () { return SykiApp.loadLocalSessionSync.apply(this, arguments); };
  var loadPlatformCapabilities = function () { return SykiApp.loadPlatformCapabilities.apply(this, arguments); };
  var loadWorkspaceFolder = function () { return SykiApp.loadWorkspaceFolder.apply(this, arguments); };
  var measureStripGap = function () { return SykiApp.measureStripGap.apply(this, arguments); };
  var migrateMacShortcuts = function () { return SykiApp.migrateMacShortcuts.apply(this, arguments); };
  var mirrorEditorText = function () { return SykiApp.mirrorEditorText.apply(this, arguments); };
  var notifyTabOverflow = function () { return SykiApp.notifyTabOverflow.apply(this, arguments); };
  var openExternalNotePayload = function () { return SykiApp.openExternalNotePayload.apply(this, arguments); };
  var openFile = function () { return SykiApp.openFile.apply(this, arguments); };
  var openFolder = function () { return SykiApp.openFolder.apply(this, arguments); };
  var openPluginsFolder = function () { return SykiApp.openPluginsFolder.apply(this, arguments); };
  var openSettings = function () { return SykiApp.openSettings.apply(this, arguments); };
  var patchTabItem = function () { return SykiApp.patchTabItem.apply(this, arguments); };
  var positionCliBar = function () { return SykiApp.positionCliBar.apply(this, arguments); };
  var recomputeHeaderOverflow = function () { return SykiApp.recomputeHeaderOverflow.apply(this, arguments); };
  var refreshDecisionLocalUi = function () { return SykiApp.refreshDecisionLocalUi.apply(this, arguments); };
  var refreshGhostLocalUi = function () { return SykiApp.refreshGhostLocalUi.apply(this, arguments); };
  var refreshInlinePromptSuggestions = function () { return SykiApp.refreshInlinePromptSuggestions.apply(this, arguments); };
  var refreshLiteLocalUi = function () { return SykiApp.refreshLiteLocalUi.apply(this, arguments); };
  var refreshPluginsHub = function () { return SykiApp.refreshPluginsHub.apply(this, arguments); };
  var removeTab = function () { return SykiApp.removeTab.apply(this, arguments); };
  var renderAutosaveStatus = function () { return SykiApp.renderAutosaveStatus.apply(this, arguments); };
  var renderHighContrastStatus = function () { return SykiApp.renderHighContrastStatus.apply(this, arguments); };
  var renderImeStatus = function () { return SykiApp.renderImeStatus.apply(this, arguments); };
  var renderLayoutEditors = function () { return SykiApp.renderLayoutEditors.apply(this, arguments); };
  var renderPiiStatus = function () { return SykiApp.renderPiiStatus.apply(this, arguments); };
  var renderPreview = function () { return SykiApp.renderPreview.apply(this, arguments); };
  var renderProviderDetectLine = function () { return SykiApp.renderProviderDetectLine.apply(this, arguments); };
  var renderSecondaryPreview = function () { return SykiApp.renderSecondaryPreview.apply(this, arguments); };
  var renderStatusOverflowMenu = function () { return SykiApp.renderStatusOverflowMenu.apply(this, arguments); };
  var reopenClosedTab = function () { return SykiApp.reopenClosedTab.apply(this, arguments); };
  var rescanPlugins = function () { return SykiApp.rescanPlugins.apply(this, arguments); };
  var resetAndReloadPlugin = function () { return SykiApp.resetAndReloadPlugin.apply(this, arguments); };
  var resetCliFilterUI = function () { return SykiApp.resetCliFilterUI.apply(this, arguments); };
  var restoreSessionFromData = function () { return SykiApp.restoreSessionFromData.apply(this, arguments); };
  var revokeAndUnloadPlugin = function () { return SykiApp.revokeAndUnloadPlugin.apply(this, arguments); };
  var savePersistentConfig = function () { return SykiApp.savePersistentConfig.apply(this, arguments); };
  var saveSessionDebounced = function () { return SykiApp.saveSessionDebounced.apply(this, arguments); };
  var scheduleDeferredBootScripts = function () { return SykiApp.scheduleDeferredBootScripts.apply(this, arguments); };
  var scheduleHeaderOverflowRecompute = function () { return SykiApp.scheduleHeaderOverflowRecompute.apply(this, arguments); };
  var scheduleUpdateLineNumbers = function () { return SykiApp.scheduleUpdateLineNumbers.apply(this, arguments); };
  var scheduleUpdateSecondaryLineNumbers = function () { return SykiApp.scheduleUpdateSecondaryLineNumbers.apply(this, arguments); };
  var scheduleUpdateStatusBar = function () { return SykiApp.scheduleUpdateStatusBar.apply(this, arguments); };
  var seedAcknowledgedBuffersFromBackend = function () { return SykiApp.seedAcknowledgedBuffersFromBackend.apply(this, arguments); };
  var setPinTabs = function () { return SykiApp.setPinTabs.apply(this, arguments); };
  var setPluginDevModeFlag = function () { return SykiApp.setPluginDevModeFlag.apply(this, arguments); };
  var showAgentMermaidOverlay = function () { return SykiApp.showAgentMermaidOverlay.apply(this, arguments); };
  var showMessage = function () { return SykiApp.showMessage.apply(this, arguments); };
  var showWelcomeOnFirstRun = function () { return SykiApp.showWelcomeOnFirstRun.apply(this, arguments); };
  var startLlmTask = function () { return SykiApp.startLlmTask.apply(this, arguments); };
  var syncBackendConfig = function () { return SykiApp.syncBackendConfig.apply(this, arguments); };
  var syncCodeBlockIMEMode = function () { return SykiApp.syncCodeBlockIMEMode.apply(this, arguments); };
  var syncInlinePromptBadgeA11y = function () { return SykiApp.syncInlinePromptBadgeA11y.apply(this, arguments); };
  var syncSecondaryTitle = function () { return SykiApp.syncSecondaryTitle.apply(this, arguments); };
  var toggleAgentPane = function () { return SykiApp.toggleAgentPane.apply(this, arguments); };
  var toggleFullscreen = function () { return SykiApp.toggleFullscreen.apply(this, arguments); };
  var togglePreview = function () { return SykiApp.togglePreview.apply(this, arguments); };
  var toggleSplitMode = function () { return SykiApp.toggleSplitMode.apply(this, arguments); };
  var triggerCursorAuraDebounced = function () { return SykiApp.triggerCursorAuraDebounced.apply(this, arguments); };
  var triggerVoiceToggle = function () { return SykiApp.triggerVoiceToggle.apply(this, arguments); };
  var updateActionStatus = function () { return SykiApp.updateActionStatus.apply(this, arguments); };
  var updateCheckAtStartup = function () { return SykiApp.updateCheckAtStartup.apply(this, arguments); };
  var updateCliFilterBarModeUI = function () { return SykiApp.updateCliFilterBarModeUI.apply(this, arguments); };
  var updateHeaderTitle = function () { return SykiApp.updateHeaderTitle.apply(this, arguments); };
  var updatePluginStatusPill = function () { return SykiApp.updatePluginStatusPill.apply(this, arguments); };
  var updateShortcutLabels = function () { return SykiApp.updateShortcutLabels.apply(this, arguments); };
  var verifyRestoredTabsAgainstDisk = function () { return SykiApp.verifyRestoredTabsAgainstDisk.apply(this, arguments); };

  function bindCoreToSykiApp() {
  Object.defineProperty(SykiApp, 'secondaryClosePromptOpen', { get() { return secondaryClosePromptOpen; }, set(v) { secondaryClosePromptOpen = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabs', { get() { return tabs; }, set(v) { tabs = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'closedTabs', { get() { return closedTabs; }, set(v) { closedTabs = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'recentFiles', { get() { return recentFiles; }, set(v) { recentFiles = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'activeTabId', { get() { return activeTabId; }, set(v) { activeTabId = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabCounter', { get() { return tabCounter; }, set(v) { tabCounter = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isPreviewMode', { get() { return isPreviewMode; }, set(v) { isPreviewMode = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'rpcAutoSaveTimers', { get() { return rpcAutoSaveTimers; }, set(v) { rpcAutoSaveTimers = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'autocompleteTimer', { get() { return autocompleteTimer; }, set(v) { autocompleteTimer = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'currentAutocompleteReqId', { get() { return currentAutocompleteReqId; }, set(v) { currentAutocompleteReqId = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'ghostSuggestion', { get() { return ghostSuggestion; }, set(v) { ghostSuggestion = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'ghostTargetCursor', { get() { return ghostTargetCursor; }, set(v) { ghostTargetCursor = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'specialPasteArmedAt', { get() { return specialPasteArmedAt; }, set(v) { specialPasteArmedAt = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cursorAuraTimer', { get() { return cursorAuraTimer; }, set(v) { cursorAuraTimer = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cursorAuraFadeTimer', { get() { return cursorAuraFadeTimer; }, set(v) { cursorAuraFadeTimer = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'charMirrorGeneration', { get() { return charMirrorGeneration; }, set(v) { charMirrorGeneration = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'pendingLLMRequests', { get() { return pendingLLMRequests; }, set(v) { pendingLLMRequests = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'llmRequestTimers', { get() { return llmRequestTimers; }, set(v) { llmRequestTimers = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cachedLineCount', { get() { return cachedLineCount; }, set(v) { cachedLineCount = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cachedSecondaryLineCount', { get() { return cachedSecondaryLineCount; }, set(v) { cachedSecondaryLineCount = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'rendererLibsLoaded', { get() { return rendererLibsLoaded; }, set(v) { rendererLibsLoaded = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'mdInstance', { get() { return mdInstance; }, set(v) { mdInstance = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'config', { get() { return config; }, set(v) { config = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'platformCapabilities', { get() { return platformCapabilities; }, set(v) { platformCapabilities = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'hasPersistedImeGuardianSetting', { get() { return hasPersistedImeGuardianSetting; }, set(v) { hasPersistedImeGuardianSetting = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'hasSavedConfig', { get() { return hasSavedConfig; }, set(v) { hasSavedConfig = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'calmToolbarApplied', { get() { return calmToolbarApplied; }, set(v) { calmToolbarApplied = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabOverflow', { get() { return tabOverflow; }, set(v) { tabOverflow = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'stripMode', { get() { return stripMode; }, set(v) { stripMode = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'stripGapMeasured', { get() { return stripGapMeasured; }, set(v) { stripGapMeasured = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'appearancePreviewing', { get() { return appearancePreviewing; }, set(v) { appearancePreviewing = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabDock', { get() { return tabDock; }, set(v) { tabDock = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabDockLoading', { get() { return tabDockLoading; }, set(v) { tabDockLoading = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'shortcutsTableRendered', { get() { return shortcutsTableRendered; }, set(v) { shortcutsTableRendered = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'shortcutsTableDirty', { get() { return shortcutsTableDirty; }, set(v) { shortcutsTableDirty = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'deferredModalI18nPending', { get() { return deferredModalI18nPending; }, set(v) { deferredModalI18nPending = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isSplitMode', { get() { return isSplitMode; }, set(v) { isSplitMode = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'splitRatio', { get() { return splitRatio; }, set(v) { splitRatio = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'activePane', { get() { return activePane; }, set(v) { activePane = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryTabId', { get() { return secondaryTabId; }, set(v) { secondaryTabId = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryViewMode', { get() { return secondaryViewMode; }, set(v) { secondaryViewMode = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'syncScrollEnabled', { get() { return syncScrollEnabled; }, set(v) { syncScrollEnabled = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryPane', { get() { return secondaryPane; }, set(v) { secondaryPane = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryPaneHeader', { get() { return secondaryPaneHeader; }, set(v) { secondaryPaneHeader = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryPaneTitle', { get() { return secondaryPaneTitle; }, set(v) { secondaryPaneTitle = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSecondarySync', { get() { return btnSecondarySync; }, set(v) { btnSecondarySync = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSecondaryMode', { get() { return btnSecondaryMode; }, set(v) { btnSecondaryMode = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSecondaryAgent', { get() { return btnSecondaryAgent; }, set(v) { btnSecondaryAgent = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSecondaryPrint', { get() { return btnSecondaryPrint; }, set(v) { btnSecondaryPrint = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSecondaryOverflow', { get() { return btnSecondaryOverflow; }, set(v) { btnSecondaryOverflow = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSecondaryClose', { get() { return btnSecondaryClose; }, set(v) { btnSecondaryClose = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryPreviewBadge', { get() { return secondaryPreviewBadge; }, set(v) { secondaryPreviewBadge = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryEditorPane', { get() { return secondaryEditorPane; }, set(v) { secondaryEditorPane = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryLineNumbers', { get() { return secondaryLineNumbers; }, set(v) { secondaryLineNumbers = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'editorSecondary', { get() { return editorSecondary; }, set(v) { editorSecondary = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryPreviewPane', { get() { return secondaryPreviewPane; }, set(v) { secondaryPreviewPane = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryAgentPane', { get() { return secondaryAgentPane; }, set(v) { secondaryAgentPane = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'agentController', { get() { return agentController; }, set(v) { agentController = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'agentBridge', { get() { return agentBridge; }, set(v) { agentBridge = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'ctxOpenToSide', { get() { return ctxOpenToSide; }, set(v) { ctxOpenToSide = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'ctxPreviewSide', { get() { return ctxPreviewSide; }, set(v) { ctxPreviewSide = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'ctxSaveAs', { get() { return ctxSaveAs; }, set(v) { ctxSaveAs = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'contextMenu', { get() { return contextMenu; }, set(v) { contextMenu = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'helpMenu', { get() { return helpMenu; }, set(v) { helpMenu = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'helpMenuUpdate', { get() { return helpMenuUpdate; }, set(v) { helpMenuUpdate = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'helpMenuUpdateText', { get() { return helpMenuUpdateText; }, set(v) { helpMenuUpdateText = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHelpMenuNotes', { get() { return btnHelpMenuNotes; }, set(v) { btnHelpMenuNotes = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHelpMenuWelcome', { get() { return btnHelpMenuWelcome; }, set(v) { btnHelpMenuWelcome = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHelpMenuShortcuts', { get() { return btnHelpMenuShortcuts; }, set(v) { btnHelpMenuShortcuts = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHelpMenuAbout', { get() { return btnHelpMenuAbout; }, set(v) { btnHelpMenuAbout = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastPipedCwd', { get() { return lastPipedCwd; }, set(v) { lastPipedCwd = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'findReplaceBar', { get() { return findReplaceBar; }, set(v) { findReplaceBar = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'findInput', { get() { return findInput; }, set(v) { findInput = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'findCount', { get() { return findCount; }, set(v) { findCount = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'findScopeBadge', { get() { return findScopeBadge; }, set(v) { findScopeBadge = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnToggleReplace', { get() { return btnToggleReplace; }, set(v) { btnToggleReplace = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFindCase', { get() { return btnFindCase; }, set(v) { btnFindCase = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFindWord', { get() { return btnFindWord; }, set(v) { btnFindWord = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFindRegex', { get() { return btnFindRegex; }, set(v) { btnFindRegex = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFindPrev', { get() { return btnFindPrev; }, set(v) { btnFindPrev = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFindNext', { get() { return btnFindNext; }, set(v) { btnFindNext = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFindClose', { get() { return btnFindClose; }, set(v) { btnFindClose = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'replaceRow', { get() { return replaceRow; }, set(v) { replaceRow = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'replaceInput', { get() { return replaceInput; }, set(v) { replaceInput = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnReplaceOne', { get() { return btnReplaceOne; }, set(v) { btnReplaceOne = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnReplaceAll', { get() { return btnReplaceAll; }, set(v) { btnReplaceAll = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptBar', { get() { return inlinePromptBar; }, set(v) { inlinePromptBar = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptBadge', { get() { return inlinePromptBadge; }, set(v) { inlinePromptBadge = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlineDiagramMode', { get() { return btnInlineDiagramMode; }, set(v) { btnInlineDiagramMode = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDiagramScope', { get() { return inlinePromptDiagramScope; }, set(v) { inlinePromptDiagramScope = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDiagramSetup', { get() { return inlinePromptDiagramSetup; }, set(v) { inlinePromptDiagramSetup = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDiagramActions', { get() { return inlinePromptDiagramActions; }, set(v) { inlinePromptDiagramActions = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlineDiagramInstall', { get() { return btnInlineDiagramInstall; }, set(v) { btnInlineDiagramInstall = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlineDiagramDismiss', { get() { return btnInlineDiagramDismiss; }, set(v) { btnInlineDiagramDismiss = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDiagramProgress', { get() { return inlinePromptDiagramProgress; }, set(v) { inlinePromptDiagramProgress = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDiagramStatus', { get() { return inlinePromptDiagramStatus; }, set(v) { inlinePromptDiagramStatus = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDiagramBar', { get() { return inlinePromptDiagramBar; }, set(v) { inlinePromptDiagramBar = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlineDiagramCancel', { get() { return btnInlineDiagramCancel; }, set(v) { btnInlineDiagramCancel = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptInput', { get() { return inlinePromptInput; }, set(v) { inlinePromptInput = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptTarget', { get() { return inlinePromptTarget; }, set(v) { inlinePromptTarget = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptHint', { get() { return inlinePromptHint; }, set(v) { inlinePromptHint = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptSend', { get() { return btnInlinePromptSend; }, set(v) { btnInlinePromptSend = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptSetup', { get() { return inlinePromptSetup; }, set(v) { inlinePromptSetup = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptSetup', { get() { return btnInlinePromptSetup; }, set(v) { btnInlinePromptSetup = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptChoice', { get() { return inlinePromptChoice; }, set(v) { inlinePromptChoice = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptError', { get() { return inlinePromptError; }, set(v) { inlinePromptError = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptErrorText', { get() { return inlinePromptErrorText; }, set(v) { inlinePromptErrorText = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptErrorDetail', { get() { return inlinePromptErrorDetail; }, set(v) { inlinePromptErrorDetail = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptErrorDetails', { get() { return inlinePromptErrorDetails; }, set(v) { inlinePromptErrorDetails = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptRetry', { get() { return btnInlinePromptRetry; }, set(v) { btnInlinePromptRetry = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptErrorSettings', { get() { return btnInlinePromptErrorSettings; }, set(v) { btnInlinePromptErrorSettings = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptClose', { get() { return btnInlinePromptClose; }, set(v) { btnInlinePromptClose = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDest', { get() { return inlinePromptDest; }, set(v) { inlinePromptDest = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptDestText', { get() { return inlinePromptDestText; }, set(v) { inlinePromptDestText = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptConsent', { get() { return inlinePromptConsent; }, set(v) { inlinePromptConsent = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'inlinePromptConsentText', { get() { return inlinePromptConsentText; }, set(v) { inlinePromptConsentText = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptConsentAllow', { get() { return btnInlinePromptConsentAllow; }, set(v) { btnInlinePromptConsentAllow = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnInlinePromptConsentCancel', { get() { return btnInlinePromptConsentCancel; }, set(v) { btnInlinePromptConsentCancel = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cliFilterBar', { get() { return cliFilterBar; }, set(v) { cliFilterBar = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cliFilterBadge', { get() { return cliFilterBadge; }, set(v) { cliFilterBadge = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cliFilterInput', { get() { return cliFilterInput; }, set(v) { cliFilterInput = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnCliFilterSend', { get() { return btnCliFilterSend; }, set(v) { btnCliFilterSend = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnCliFilterClose', { get() { return btnCliFilterClose; }, set(v) { btnCliFilterClose = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnCliFilterExpand', { get() { return btnCliFilterExpand; }, set(v) { btnCliFilterExpand = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cliFilterPreview', { get() { return cliFilterPreview; }, set(v) { cliFilterPreview = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'confirmModalRelease', { get() { return confirmModalRelease; }, set(v) { confirmModalRelease = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'confirmModalHydrating', { get() { return confirmModalHydrating; }, set(v) { confirmModalHydrating = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'imeGuardianInstance', { get() { return imeGuardianInstance; }, set(v) { imeGuardianInstance = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'activeImeSuggestion', { get() { return activeImeSuggestion; }, set(v) { activeImeSuggestion = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'deferredBootCssPromise', { get() { return deferredBootCssPromise; }, set(v) { deferredBootCssPromise = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'deferredBootJsPromise', { get() { return deferredBootJsPromise; }, set(v) { deferredBootJsPromise = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'deferredBootPostInitDone', { get() { return deferredBootPostInitDone; }, set(v) { deferredBootPostInitDone = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'rendererLibsLoadingPromise', { get() { return rendererLibsLoadingPromise; }, set(v) { rendererLibsLoadingPromise = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tablePreviewLoadingPromise', { get() { return tablePreviewLoadingPromise; }, set(v) { tablePreviewLoadingPromise = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'imageDrawLoadingPromise', { get() { return imageDrawLoadingPromise; }, set(v) { imageDrawLoadingPromise = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'mermaidLoaded', { get() { return mermaidLoaded; }, set(v) { mermaidLoaded = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'mermaidLoadingPromise', { get() { return mermaidLoadingPromise; }, set(v) { mermaidLoadingPromise = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'mermaidAppliedTone', { get() { return mermaidAppliedTone; }, set(v) { mermaidAppliedTone = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'pendingMermaidFocusRestore', { get() { return pendingMermaidFocusRestore; }, set(v) { pendingMermaidFocusRestore = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'mermaidFocusRestoreSeq', { get() { return mermaidFocusRestoreSeq; }, set(v) { mermaidFocusRestoreSeq = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'memoryTrimTimer', { get() { return memoryTrimTimer; }, set(v) { memoryTrimTimer = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastMemoryTrimScheduledAt', { get() { return lastMemoryTrimScheduledAt; }, set(v) { lastMemoryTrimScheduledAt = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastStatusText', { get() { return lastStatusText; }, set(v) { lastStatusText = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastStatusCharCount', { get() { return lastStatusCharCount; }, set(v) { lastStatusCharCount = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'suppressAutoHistoryDepth', { get() { return suppressAutoHistoryDepth; }, set(v) { suppressAutoHistoryDepth = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isApplyingUndoRedo', { get() { return isApplyingUndoRedo; }, set(v) { isApplyingUndoRedo = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isMirroringEditor', { get() { return isMirroringEditor; }, set(v) { isMirroringEditor = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cachedPrimaryScrollTop', { get() { return cachedPrimaryScrollTop; }, set(v) { cachedPrimaryScrollTop = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cachedSecondaryScrollTop', { get() { return cachedSecondaryScrollTop; }, set(v) { cachedSecondaryScrollTop = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastSyncedPrimaryGutterScrollTop', { get() { return lastSyncedPrimaryGutterScrollTop; }, set(v) { lastSyncedPrimaryGutterScrollTop = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastSyncedSecondaryGutterScrollTop', { get() { return lastSyncedSecondaryGutterScrollTop; }, set(v) { lastSyncedSecondaryGutterScrollTop = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'primaryGutterScrollRaf', { get() { return primaryGutterScrollRaf; }, set(v) { primaryGutterScrollRaf = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryGutterScrollRaf', { get() { return secondaryGutterScrollRaf; }, set(v) { secondaryGutterScrollRaf = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, '__perfStartup', { get() { return __perfStartup; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'BOOT_POLICY', { get() { return BOOT_POLICY; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'urlParams', { get() { return urlParams; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isSecondaryWindow', { get() { return isSecondaryWindow; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'initialWindowSplitAgent', { get() { return initialWindowSplitAgent; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'initialWindowFile', { get() { return initialWindowFile; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'SPECIAL_PASTE_WINDOW_MS', { get() { return SPECIAL_PASTE_WINDOW_MS; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'CURSOR_AURA_IDLE_DELAY', { get() { return CURSOR_AURA_IDLE_DELAY; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'charMirrors', { get() { return charMirrors; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'CHAR_MIRROR_IDLE_CLEAR_MS', { get() { return CHAR_MIRROR_IDLE_CLEAR_MS; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'LLM_REQUEST_TIMEOUT_MS', { get() { return LLM_REQUEST_TIMEOUT_MS; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isMac', { get() { return isMac; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'CALM_TOOLBAR_MARK', { get() { return CALM_TOOLBAR_MARK; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabEls', { get() { return tabEls; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabViews', { get() { return tabViews; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabStrips', { get() { return tabStrips; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'DEFAULT_SHORTCUTS_WIN', { get() { return DEFAULT_SHORTCUTS_WIN; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'DEFAULT_SHORTCUTS_MAC', { get() { return DEFAULT_SHORTCUTS_MAC; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'DEFAULT_SHORTCUTS', { get() { return DEFAULT_SHORTCUTS; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'TAB_STRIP_DEFAULT', { get() { return TAB_STRIP_DEFAULT; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabsListEl', { get() { return tabsListEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnNewTab', { get() { return btnNewTab; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnOpenTab', { get() { return btnOpenTab; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnPinTabs', { get() { return btnPinTabs; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabIndexLeft', { get() { return tabIndexLeft; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnNewFile', { get() { return btnNewFile; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnOpenFile', { get() { return btnOpenFile; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnOpenFolder', { get() { return btnOpenFolder; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSaveFile', { get() { return btnSaveFile; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnTogglePreview', { get() { return btnTogglePreview; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnToggleSplit', { get() { return btnToggleSplit; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnPreviewSide', { get() { return btnPreviewSide; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnAgentSide', { get() { return btnAgentSide; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFind', { get() { return btnFind; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHeaderLLM', { get() { return btnHeaderLLM; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSettings', { get() { return btnSettings; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnZen', { get() { return btnZen; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnFullscreen', { get() { return btnFullscreen; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'workspaceEl', { get() { return workspaceEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'editorPane', { get() { return editorPane; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'previewPane', { get() { return previewPane; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'editorEl', { get() { return editorEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cursorAuraEl', { get() { return cursorAuraEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'ghostOverlayEl', { get() { return ghostOverlayEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lineNumbersEl', { get() { return lineNumbersEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'secondaryPaneOverflowMenu', { get() { return secondaryPaneOverflowMenu; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'paneResizer', { get() { return paneResizer; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statCursor', { get() { return statCursor; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statChars', { get() { return statChars; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statSelection', { get() { return statSelection; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statLlmIndicator', { get() { return statLlmIndicator; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statLlmText', { get() { return statLlmText; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statMessage', { get() { return statMessage; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'floatingToast', { get() { return floatingToast; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHeaderOverflow', { get() { return btnHeaderOverflow; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'headerOverflowUpdateBadge', { get() { return headerOverflowUpdateBadge; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'headerOverflowMenu', { get() { return headerOverflowMenu; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statOverflowBtn', { get() { return statOverflowBtn; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statusOverflowMenu', { get() { return statusOverflowMenu; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statHighContrast', { get() { return statHighContrast; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statZoom', { get() { return statZoom; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statIme', { get() { return statIme; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statPii', { get() { return statPii; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statAutosave', { get() { return statAutosave; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statEncoding', { get() { return statEncoding; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getSettingsModal', { get() { return getSettingsModal; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getTabBtnGeneral', { get() { return getTabBtnGeneral; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getTabBtnModel', { get() { return getTabBtnModel; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getTabBtnMedia', { get() { return getTabBtnMedia; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getTabBtnTools', { get() { return getTabBtnTools; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getTabBtnShortcuts', { get() { return getTabBtnShortcuts; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnHelp', { get() { return btnHelp; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'helpUpdateBadge', { get() { return helpUpdateBadge; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getPaneGeneral', { get() { return getPaneGeneral; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getPaneModel', { get() { return getPaneModel; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getPaneMedia', { get() { return getPaneMedia; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getPaneTools', { get() { return getPaneTools; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getPaneShortcuts', { get() { return getPaneShortcuts; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getShortcutsListBody', { get() { return getShortcutsListBody; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getBtnResetShortcuts', { get() { return getBtnResetShortcuts; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnSearchScraps', { get() { return btnSearchScraps; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getScrapsSearchModal', { get() { return getScrapsSearchModal; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getScrapsSearchInput', { get() { return getScrapsSearchInput; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getScrapsSearchResults', { get() { return getScrapsSearchResults; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getBtnForgetCloudConsent', { get() { return getBtnForgetCloudConsent; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getGotoLineModal', { get() { return getGotoLineModal; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getGotoLineInput', { get() { return getGotoLineInput; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getModalGotoClose', { get() { return getModalGotoClose; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getBtnGotoConfirm', { get() { return getBtnGotoConfirm; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getBtnGotoCancel', { get() { return getBtnGotoCancel; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getQuickPickModal', { get() { return getQuickPickModal; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getQuickPickInput', { get() { return getQuickPickInput; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getQuickPickList', { get() { return getQuickPickList; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'statAmbientContainer', { get() { return statAmbientContainer; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnVoiceInput', { get() { return btnVoiceInput; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'btnQuickCapture', { get() { return btnQuickCapture; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getLayoutDetailsEl', { get() { return getLayoutDetailsEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getLayoutToolbarHostEl', { get() { return getLayoutToolbarHostEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getLayoutContextHostEl', { get() { return getLayoutContextHostEl; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getBtnLayoutReset', { get() { return getBtnLayoutReset; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModal', { get() { return getConfirmModal; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalMessage', { get() { return getConfirmModalMessage; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalDiff', { get() { return getConfirmModalDiff; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalSave', { get() { return getConfirmModalSave; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalDontSave', { get() { return getConfirmModalDontSave; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalOk', { get() { return getConfirmModalOk; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalCancel', { get() { return getConfirmModalCancel; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'getConfirmModalClose', { get() { return getConfirmModalClose; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'CONFIRM_KEY_GRACE_MS', { get() { return CONFIRM_KEY_GRACE_MS; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'loadedScriptPromises', { get() { return loadedScriptPromises; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'FEATURE_SCRIPTS', { get() { return FEATURE_SCRIPTS; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'featureLoadPromises', { get() { return featureLoadPromises; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'modalHydrationPromises', { get() { return modalHydrationPromises; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'tabUndoHistory', { get() { return tabUndoHistory; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'pendingBeforeInput', { get() { return pendingBeforeInput; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'pendingCompositionSnap', { get() { return pendingCompositionSnap; }, enumerable: true, configurable: true });
  SykiApp.clearCharPixelMirrorEntry = clearCharPixelMirrorEntry;
  SykiApp.scheduleCharPixelMirrorIdleClear = scheduleCharPixelMirrorIdleClear;
  SykiApp.clearCharPixelMirrorTexts = clearCharPixelMirrorTexts;
  SykiApp.invalidateCharPixelMirrors = invalidateCharPixelMirrors;
  SykiApp.applyCalmToolbarForNewProfile = applyCalmToolbarForNewProfile;
  SykiApp.t = t;
  SykiApp.decidePasteAction = decidePasteAction;
  SykiApp.isVisionConfigured = isVisionConfigured;
  SykiApp.assetExtForMime = assetExtForMime;
  SykiApp.listToText = listToText;
  SykiApp.textToList = textToList;
  SykiApp.clampNumber = clampNumber;
  SykiApp.genReqId = genReqId;
  SykiApp.refreshEditorFontMetrics = refreshEditorFontMetrics;
  SykiApp.syncAutoTitleFromHead = syncAutoTitleFromHead;
  SykiApp.exitPrimaryPreviewForSplit = exitPrimaryPreviewForSplit;
  SykiApp.stripPreviewOnlyMarkdown = stripPreviewOnlyMarkdown;
  SykiApp.reopenCliFilterAfterError = reopenCliFilterAfterError;
  SykiApp.scrollEditorAndSyncGutter = scrollEditorAndSyncGutter;
  SykiApp.positionAndOpenSubmenu = positionAndOpenSubmenu;
  SykiApp.appendOverflowToolIconAndLabel = appendOverflowToolIconAndLabel;
  SykiApp.applyAppearance = applyAppearance;
  SykiApp.applyTabStripWidth = applyTabStripWidth;
  SykiApp.applyTabBarTop = applyTabBarTop;
  SykiApp.applyTabDock = applyTabDock;
  SykiApp.applyTheme = applyTheme;
  SykiApp.rememberLook = rememberLook;
  SykiApp.refreshDiagramsForLook = refreshDiagramsForLook;
  SykiApp.appearanceSignature = appearanceSignature;
  SykiApp.translateDomSubtree = translateDomSubtree;
  SykiApp.applyLanguage = applyLanguage;
  SykiApp.handleConfirmModalEnterKey = handleConfirmModalEnterKey;
  SykiApp.reorderConfirmFooterButtons = reorderConfirmFooterButtons;
  SykiApp.confirmModalTaken = confirmModalTaken;
  SykiApp.openConfirmModal = openConfirmModal;
  SykiApp.confirmSaveDialog = confirmSaveDialog;
  SykiApp.customConfirm = customConfirm;
  SykiApp.getImeGuardian = getImeGuardian;
  SykiApp.loadScript = loadScript;
  SykiApp.loadStylesheet = loadStylesheet;
  SykiApp.ensureDeferredBootCss = ensureDeferredBootCss;
  SykiApp.onDeferredBootScriptsLoaded = onDeferredBootScriptsLoaded;
  SykiApp.ensureDeferredBootScripts = ensureDeferredBootScripts;
  SykiApp.ensureFeature = ensureFeature;
  SykiApp.ensureModalHydrated = ensureModalHydrated;
  SykiApp.ensureRendererLibraries = ensureRendererLibraries;
  SykiApp.ensureTablePreviewLibrary = ensureTablePreviewLibrary;
  SykiApp.ensureImageDrawLibrary = ensureImageDrawLibrary;
  SykiApp.currentLook = currentLook;
  SykiApp.readMermaidPalette = readMermaidPalette;
  SykiApp.getMermaidStyleOpts = getMermaidStyleOpts;
  SykiApp.captureMermaidFocusTarget = captureMermaidFocusTarget;
  SykiApp.clearMermaidFocusIfPending = clearMermaidFocusIfPending;
  SykiApp.restoreMermaidFocusIfPending = restoreMermaidFocusIfPending;
  SykiApp.redrawAllMermaidPreviews = redrawAllMermaidPreviews;
  SykiApp.applyMermaidTone = applyMermaidTone;
  SykiApp.setMermaidSurface = setMermaidSurface;
  SykiApp.setMermaidTextStyle = setMermaidTextStyle;
  SykiApp.setMermaidFlowDirection = setMermaidFlowDirection;
  SykiApp.buildMermaidCardActions = buildMermaidCardActions;
  SykiApp.mermaidExportSvg = mermaidExportSvg;
  SykiApp.removeMermaidLeftovers = removeMermaidLeftovers;
  SykiApp.rasterizeMermaidSvgToCanvas = rasterizeMermaidSvgToCanvas;
  SykiApp.writeCanvasPngToClipboard = writeCanvasPngToClipboard;
  SykiApp.copyMermaidDiagramAsPng = copyMermaidDiagramAsPng;
  SykiApp.saveMermaidDiagramAsPng = saveMermaidDiagramAsPng;
  SykiApp.downloadCanvasAsPng = downloadCanvasAsPng;
  SykiApp.ensureMermaidLibraries = ensureMermaidLibraries;
  SykiApp.isVoiceRecordingNow = isVoiceRecordingNow;
  SykiApp.scheduleMemoryTrim = scheduleMemoryTrim;
  SykiApp.triggerMemoryTrimNow = triggerMemoryTrimNow;
  SykiApp.getCachedScrollTop = getCachedScrollTop;
  SykiApp.attachTabContentAccessor = attachTabContentAccessor;
  SykiApp.syncTabContent = syncTabContent;
  SykiApp.captureBeforeInputHint = captureBeforeInputHint;
  SykiApp.recordAutoHistory = recordAutoHistory;
  SykiApp.recordAtomicTabEdit = recordAtomicTabEdit;
  SykiApp.applyTabUndoRedo = applyTabUndoRedo;
  SykiApp.handleUndoRedoKeydown = handleUndoRedoKeydown;
  SykiApp.mutateEditorRange = mutateEditorRange;
  SykiApp.execInsertTextExact = execInsertTextExact;
  SykiApp.insertTextWithUndo = insertTextWithUndo;
  SykiApp.replaceRangeWithUndo = replaceRangeWithUndo;
  SykiApp.restoreEditorUserContext = restoreEditorUserContext;
  SykiApp.flashGhostDiff = flashGhostDiff;
  SykiApp.anchorGap = anchorGap;
  SykiApp.endOfNoteInsertion = endOfNoteInsertion;
  SykiApp.replaceAnchorWithUndo = replaceAnchorWithUndo;
  SykiApp.initApp = initApp;
  SykiApp.initPluginPlatform = initPluginPlatform;
  SykiApp.syncQcThemeCacheIfNeeded = syncQcThemeCacheIfNeeded;
  Object.defineProperty(SykiApp, 'barVoice', { get() { return barVoice; }, set(v) { barVoice = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'bootInitializing', { get() { return bootInitializing; }, set(v) { bootInitializing = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'cliBadgeVerdict', { get() { return cliBadgeVerdict; }, set(v) { cliBadgeVerdict = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'deferredMenusHydrated', { get() { return deferredMenusHydrated; }, set(v) { deferredMenusHydrated = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'htmlPreviewImgCache', { get() { return htmlPreviewImgCache; }, set(v) { htmlPreviewImgCache = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'isComposing', { get() { return isComposing; }, set(v) { isComposing = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'lastRestoredSessionRaw', { get() { return lastRestoredSessionRaw; }, set(v) { lastRestoredSessionRaw = v; }, enumerable: true, configurable: true });
  Object.defineProperty(SykiApp, 'pluginPlatformState', { get() { return pluginPlatformState; }, set(v) { pluginPlatformState = v; }, enumerable: true, configurable: true });
  }

  function bootstrapFeatures() {
    bindCoreToSykiApp();
    const registry = (typeof window !== 'undefined' && window.SykiFeatures) || null;
    if (!registry) return;
    const order = ['tabs', 'split_panes', 'terminal', 'ai', 'files', 'cli_and_diagrams', 'voice', 'navigation', 'settings', 'rpc_surface'];
    for (let i = 0; i < order.length; i++) {
      const initFn = registry[order[i]];
      if (typeof initFn === 'function') initFn(SykiApp);
    }
  }
  bootstrapFeatures();
  // @syki-feature-bridge-end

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
      if (onlyIfIdle && isSplitMode && activePane === 'secondary') return;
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
                if (!(sessionData.isSplitMode && sessionData.activePane === 'secondary')) {
                  focusEditorAtEnd(true);
                }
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
})();
