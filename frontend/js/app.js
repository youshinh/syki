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
    if (hasSavedConfig || !window.ChromeLayout || typeof window.ChromeLayout.defaultLayout !== 'function') return;
    try {
      const marked = !!localStorage.getItem(CALM_TOOLBAR_MARK);
      const used = !!(localStorage.getItem('syki_session_v1') || localStorage.getItem('md_notepad_session_v1') || localStorage.getItem('syki_workspace_folder'));
      if (used && !marked) return;
      if (!marked) localStorage.setItem(CALM_TOOLBAR_MARK, '1');
    } catch (e) {
      return; // no storage to tell a new profile from an old one: keep the toolbar as it always was
    }
    if (!config.general) config.general = {};
    config.general.toolbarLayout = window.ChromeLayout.defaultLayout('toolbar');
    config.general.contextMenuLayout = window.ChromeLayout.defaultLayout('context');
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
    if (typeof text === 'string' && text.indexOf('{key:') !== -1) {
      text = text.replace(/\{key:([^}]+)\}/g, (_, sc) => (
        typeof formatShortcutForDisplay === 'function' ? formatShortcutForDisplay(sc) : sc
      ));
    }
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
    if (window.FileAnchor?.scheduleMarks) window.FileAnchor.scheduleMarks();
    if (window.LineGutter?.invalidate) {
      window.LineGutter.invalidate(editorEl);
      if (editorSecondary) window.LineGutter.invalidate(editorSecondary);
    }
    if (editorEl && editorEl.__sykiVirtualEditor && typeof editorEl.__sykiVirtualEditor.invalidateMetrics === 'function') {
      editorEl.__sykiVirtualEditor.invalidateMetrics();
    }
    if (editorSecondary && editorSecondary.__sykiVirtualEditor && typeof editorSecondary.__sykiVirtualEditor.invalidateMetrics === 'function') {
      editorSecondary.__sykiVirtualEditor.invalidateMetrics();
    }
    if (typeof invalidateSecondaryScrollAnchors === 'function') {
      invalidateSecondaryScrollAnchors();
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
    if (typeof window.FileAnchor?.stripHistoryLinks === 'function') {
      text = window.FileAnchor.stripHistoryLinks(text);
    }
    return text;
  }

  function reopenCliFilterAfterError(verdict, cmdStr) {
    cliBadgeVerdict = verdict;
    resetCliFilterUI();
    const suspended = typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator?.isSuspended('cmd');
    if (cliFilterInput) { cliFilterInput.disabled = false; cliFilterInput.value = cmdStr; }
    if (suspended) return;
    if (cliFilterBar) cliFilterBar.classList.remove('hidden');
    if (cliFilterInput) { cliFilterInput.focus(); cliFilterInput.select(); }
    const activeEd = getActiveEditor();
    if (activeEd) positionCliBar(activeEd);
    if (typeof syncFloatingToastOffset === 'function') syncFloatingToastOffset();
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
    const cleanLabel = (typeof window.ChromeLayout?.stripShortcut === 'function')
      ? window.ChromeLayout.stripShortcut(rawTitle)
      : rawTitle;
    const labelSpan = document.createElement('span');
    labelSpan.className = 'menu-label overflow-menu-label';
    labelSpan.textContent = cleanLabel || srcBtn.id;
    item.appendChild(labelSpan);
    return rawTitle;
  }

  let chromeOverlay = null;
  let chromeOverlayAutoHide = null;
  let chromeOverlayZen = false;
  let bottomLayoutReady = false;
  function getBottomLayout() {
    return (typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout) || null;
  }
  function syncTopOverlayLayout() {
    const tl = typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.topLayout;
    if (tl && typeof tl.recalculate === 'function') { tl.recalculate(); return; }
    if (typeof ensureDeferredBootScripts === 'function' && typeof document !== 'undefined') {
      const b = document.getElementById('voice-inline-banner');
      const r = document.getElementById('voice-recovery-bar');
      if ((b && !b.classList.contains('hidden')) || (r && !r.classList.contains('hidden'))) ensureDeferredBootScripts();
    }
  }

  function applyAppearance(appearance) {
    const A = window.Appearance;
    if (!A || !A.apply) return null;
    const changed = A.apply(document, appearance);
    renderHighContrastStatus(appearance && appearance.highContrast === true);
    // Auto-hide of the header and the status bar (js/chrome_overlay.js): while it is off the overlay listens to nothing at all.
    chromeOverlayAutoHide = !appearance || appearance.autoHide !== false;
    const overlay = chromeOverlay || (window.ChromeOverlay && window.ChromeOverlay.current);
    if (overlay) overlay.configure({ autoHide: chromeOverlayAutoHide });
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
    document.body.classList.toggle('tabs-pinned', isTabsPinned && !on);
    if (tabIndexLeft) tabIndexLeft.classList.toggle('is-pinned', isTabsPinned && !on);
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
      if (typeof window.ChromeLayout?.syncDividers === 'function') {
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
      typeof window.SykiI18n?.hasLocale === 'function' &&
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
    if (!bootInitializing && typeof refreshCliSnippetsDatalist === 'function') {
      refreshCliSnippetsDatalist();
    }
    if (!bootInitializing && typeof recomputeHeaderOverflow === 'function') recomputeHeaderOverflow();
    if (!deferHiddenModals) {
      renderProviderDetectLine(); // Settings > AI Models "Protocol: ...", written once when the dialog opened
      updateShortcutLabels();
      if (typeof refreshGhostLocalUi === 'function') refreshGhostLocalUi();
      if (typeof refreshDecisionLocalUi === 'function') refreshDecisionLocalUi();
      if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
      if (typeof window.SemanticSettings?.refresh === 'function') {
        window.SemanticSettings.refresh();
      }
    }
    // The editor's row labels are translated text: redraw them if it is open.
    if (layoutSectionOpen()) renderLayoutEditors();
    if (typeof syncInlinePromptBadgeA11y === 'function') syncInlinePromptBadgeA11y();
    if (typeof updateCliFilterBarModeUI === 'function') updateCliFilterBarModeUI();
    if (typeof updatePluginStatusPill === 'function') updatePluginStatusPill();
    if (window.SykiFeatureRegistry) window.SykiFeatureRegistry.emitLanguageChange({ lang, deferHiddenModals, bootInitializing });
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

  const byId = (id) => document.getElementById(id);
  const lazyById = (id) => () => byId(id);

  const tabsListEl = byId('tabs-list');
  const btnNewTab = byId('btn-new-tab');
  const btnOpenTab = byId('btn-open-tab');
  const btnPinTabs = byId('btn-pin-tabs');
  const tabIndexLeft = byId('tab-index-left');
  const btnNewFile = byId('btn-new-file');
  const btnOpenFile = byId('btn-open-file');
  const btnOpenFolder = byId('btn-open-folder');
  const btnSaveFile = byId('btn-save-file');
  const btnTogglePreview = byId('btn-toggle-preview');
  const btnToggleSplit = byId('btn-toggle-split');
  const btnPreviewSide = byId('btn-preview-side');
  const btnAgentSide = byId('btn-agent-side');
  const btnFind = byId('btn-find');
  const btnHeaderLLM = byId('btn-header-llm');
  const btnSettings = byId('btn-settings');
  const btnZen = byId('btn-zen');
  const btnFullscreen = byId('btn-fullscreen');
  const workspaceEl = byId('workspace');
  const editorPane = byId('editor-pane');
  const previewPane = byId('preview-pane');
  const editorEl = (window.VirtualEditor && typeof window.VirtualEditor.mount === 'function')
    ? window.VirtualEditor.mount(byId('editor'))
    : byId('editor');
  function resolveEditorHost(node) {
    if (!node) return null;
    if (typeof window.VirtualEditor?.resolveEditorElement === 'function') {
      const resolved = window.VirtualEditor.resolveEditorElement(node);
      if (resolved) return resolved;
    }
    if (node === editorEl || (editorEl && typeof editorEl.contains === 'function' && editorEl.contains(node))) return editorEl;
    if (editorSecondary && (node === editorSecondary || (typeof editorSecondary.contains === 'function' && editorSecondary.contains(node)))) return editorSecondary;
    return null;
  }
  function isEditorFocused(ed) {
    if (!ed || typeof document === 'undefined') return false;
    const active = document.activeElement;
    return active === ed || resolveEditorHost(active) === ed;
  }
  const cursorAuraEl = byId('cursor-aura');
  const ghostOverlayEl = byId('ghost-overlay');
  const lineNumbersEl = byId('line-numbers');

  // Secondary Pane Elements (lazy — hydrated on first split/preview/agent open)
  let secondaryPane = null;
  let secondaryPaneHeader = null;
  let secondaryPaneTitle = null;
  let btnSecondarySync = null;
  let btnSecondaryMode = null;
  let btnSecondaryAgent = null;
  let btnSecondaryPrint = null; // printer button of the side preview (see startPrint)
  let btnSecondaryOverflow = null;
  const secondaryPaneOverflowMenu = byId('secondary-pane-overflow-menu');
  let btnSecondaryClose = null;
  let secondaryEditorPane = null;
  let secondaryLineNumbers = null;
  let editorSecondary = null;
  let secondaryPreviewPane = null;
  let secondaryAgentPane = null;
  let agentController = null;
  let agentBridge = null;
  const paneResizer = byId('pane-resizer');
  let ctxOpenToSide = byId('ctx-open-to-side');
  let ctxPreviewSide = byId('ctx-preview-side');
  let ctxSaveAs = byId('ctx-save-as');

  const statCursor = byId('stat-cursor');
  const statChars = byId('stat-chars');
  const statSelection = byId('stat-selection');
  const statLlmIndicator = byId('stat-llm-indicator');
  const statLlmText = byId('stat-llm-text');
  const statMessage = byId('stat-message');
  const floatingToast = byId('floating-toast');
  const btnHeaderOverflow = byId('btn-header-overflow');
  const headerOverflowUpdateBadge = byId('header-overflow-update-badge');
  const headerOverflowMenu = byId('header-overflow-menu');
  const statOverflowBtn = byId('stat-overflow-btn');
  const statusOverflowMenu = byId('status-overflow-menu');
  const statHighContrast = byId('stat-high-contrast');
  const statZoom = byId('stat-zoom');
  const statIme = byId('stat-ime');
  const statAutosave = byId('stat-autosave');
  const statEncoding = byId('stat-encoding');

  let contextMenu = byId('context-menu');
  // Lazy modal DOM accessors: hidden modals are hydrated on first open via ensureModalHydrated().
  const getSettingsModal = lazyById('settings-modal');

  // Settings tab elements (5-tab architecture: general, model, media, tools, shortcuts)
  const getTabBtnGeneral = lazyById('tab-btn-general');
  const getTabBtnModel = lazyById('tab-btn-model');
  const getTabBtnMedia = lazyById('tab-btn-media');
  const getTabBtnTools = lazyById('tab-btn-tools');
  const getTabBtnShortcuts = lazyById('tab-btn-shortcuts');
  const btnHelp = byId('btn-help');
  const helpUpdateBadge = byId('help-update-badge');
  let helpMenu = null;
  let helpMenuUpdate = null;
  let helpMenuUpdateText = null;
  let btnHelpMenuNotes = null;
  let btnHelpMenuWelcome = null;
  let btnHelpMenuShortcuts = null;
  let btnHelpMenuAbout = null;

  const getPaneGeneral = lazyById('pane-general');
  const getPaneModel = lazyById('pane-model');
  const getPaneMedia = lazyById('pane-media');
  const getPaneTools = lazyById('pane-tools');
  const getPaneShortcuts = lazyById('pane-shortcuts');
  const getShortcutsListBody = lazyById('shortcuts-list-body');
  const getBtnResetShortcuts = lazyById('btn-reset-shortcuts');

  const btnSearchScraps = byId('btn-search-scraps');
  const getScrapsSearchModal = lazyById('scraps-search-modal');
  const getScrapsSearchInput = lazyById('scraps-search-input');
  const getScrapsSearchResults = lazyById('scraps-search-results');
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
  const getBtnForgetCloudConsent = lazyById('btn-forget-cloud-consent');

  // Command Bar Elements (Ctrl+E; lazy — hydrated on first open)
  let cliFilterBar = null;
  let cliFilterBadge = null;
  let cliFilterInput = null;
  let btnCliFilterSend = null;
  let btnCliFilterClose = null;
  let btnCliFilterExpand = null;
  let cliFilterPreview = null;

  // Go to Line Elements (lazy — hydrated on first open)
  const getGotoLineModal = lazyById('goto-line-modal');
  const getGotoLineInput = lazyById('goto-line-input');
  const getBtnGotoConfirm = lazyById('btn-goto-confirm');
  const getBtnGotoCancel = lazyById('btn-goto-cancel');

  // Quick Pick Elements (lazy — hydrated on first open)
  const getQuickPickModal = lazyById('quick-pick-modal');
  const getQuickPickInput = lazyById('quick-pick-input');
  const getQuickPickList = lazyById('quick-pick-list');
  const statAmbientContainer = byId('stat-ambient-container');

  const btnVoiceInput = byId('btn-voice-input');
  const btnQuickCapture = byId('btn-quick-capture');
  const getLayoutDetailsEl = lazyById('cfg-layout-details');
  const getLayoutToolbarHostEl = lazyById('cfg-layout-toolbar');
  const getLayoutContextHostEl = lazyById('cfg-layout-context');
  const getBtnLayoutReset = lazyById('btn-layout-reset');

  // Custom In-App Confirm Dialog (lazy — hydrated on first open)
  function handleConfirmModalEnterKey(e, els, cleanup, actions) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    const focused = document.activeElement;
    if (focused === els.dontSave) cleanup(actions.dontSave);
    else if (actions.ok && focused === els.ok) cleanup(actions.ok);
    else if (focused === els.cancel) cleanup('cancel');
    else cleanup(actions.primary);
  }
  const getConfirmModal = () => document.getElementById('confirm-modal');
  const getConfirmModalMessage = () => document.getElementById('confirm-modal-message');
  const getConfirmModalDiff = () => document.getElementById('confirm-modal-diff');
  const getConfirmModalSave = () => document.getElementById('confirm-modal-save');
  const getConfirmModalDontSave = () => document.getElementById('confirm-modal-dontsave');
  const getConfirmModalOk = () => document.getElementById('confirm-modal-ok');
  const getConfirmModalCancel = () => document.getElementById('confirm-modal-cancel');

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
        [els.save, els.dontSave, els.ok, els.cancel].forEach((el) => {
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
        else if (focused && focused === els.cancel) cleanup('cancel');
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

  function loadStylesheet(href, before) {
    return new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => resolve();
      link.onerror = (err) => {
        if (link.parentNode) link.parentNode.removeChild(link);
        reject(err || new Error(`Failed to load stylesheet: ${href}`));
      };
      if (before && before.parentNode === document.head) document.head.insertBefore(link, before);
      else document.head.appendChild(link);
    });
  }

  let deferredBootCssPromise = null;
  function ensureDeferredBootCss() {
    const cssUrl = typeof window !== 'undefined' ? window.__bootDeferredCSS : '';
    if (!cssUrl || window.__bootDeferredCSSLoaded) return Promise.resolve();
    if (deferredBootCssPromise) return deferredBootCssPromise;
    deferredBootCssPromise = loadStylesheet(
      cssUrl,
      document.getElementById('syki-chrome-css') || document.getElementById('syki-user-css')
    )
      .then(() => {
        window.__bootDeferredCSSLoaded = true;
      })
      .catch((err) => {
        deferredBootCssPromise = null;
        throw err;
      });
    return deferredBootCssPromise;
  }

  function ensureDeferredBoot() {
    return Promise.all([ensureDeferredBootCss(), ensureDeferredBootScripts()]);
  }

  let deferredBootJsPromise = null;
  let deferredBootPostInitDone = false;
  function onDeferredBootScriptsLoaded() {
    if (deferredBootPostInitDone) return;
    deferredBootPostInitDone = true;
    initChromeOverlay();
    initBottomLayout();
    if (typeof syncTopOverlayLayout === 'function') syncTopOverlayLayout();
    initImmersiveExit();
    if (typeof notifyTabOverflow === 'function') notifyTabOverflow();
    makeAskBarFade();
    makeCliBarFade();
    if (typeof refreshStatusAI === 'function') refreshStatusAI();
    if (typeof bindTaskManagerPanelHydrator === 'function') bindTaskManagerPanelHydrator();
    if (typeof bindStatusOverflowPopover === 'function') bindStatusOverflowPopover();
    if (typeof document !== 'undefined') {
      if (deferredMenusHydrated) {
        if (typeof bindDeferredMenuSubmenus === 'function') bindDeferredMenuSubmenus();
        if (typeof bindDeferredFormatSubmenu === 'function') bindDeferredFormatSubmenu();
      }
      const a11y = window.A11y;
      if (a11y) {
        a11y.init?.(document);
        a11y.refresh?.();
        if (typeof a11y.syncEditorExitHint === 'function') {
          a11y.syncEditorExitHint(document, formatShortcutForDisplay(config?.shortcuts?.focusChrome || 'F6'));
        }
      } else {
        window.MenuA11y?.refresh?.(document);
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
      'js/local_model_controller.js?v=1.0.0',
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
      await ensureDeferredBoot();
      for (let i = 0; i < scripts.length; i++) {
        await loadScript(scripts[i]);
      }
      if (featureName === 'ai') {
        initStatusAI();
      } else if (featureName === 'editorTools') {
        window.FileAnchor?.init?.();
        window.FileAnchor?.scheduleMarks?.();
      }
    })().catch((err) => {
      featureLoadPromises.delete(featureName);
      throw err;
    });
    featureLoadPromises.set(featureName, promise);
    return promise;
  }

  let boundTaskManagerInstance = null;
  function bindTaskManagerPanelHydrator() {
    if (typeof window === 'undefined' || !window.TaskManager || typeof window.TaskManager.setPanelHydrator !== 'function') {
      return false;
    }
    if (boundTaskManagerInstance === window.TaskManager) return true;
    window.TaskManager.setPanelHydrator(() => ensureModalHydrated('running-tasks-panel', 'partials/running-tasks-panel.html'));
    boundTaskManagerInstance = window.TaskManager;
    return true;
  }

  const modalHydrationPromises = new Map();
  function ensureModalHydrated(modalId, partialPath, onHydrated, options) {
    const existing = document.getElementById(modalId);
    if (existing) {
      if (typeof onHydrated === 'function') onHydrated(existing);
      return ensureDeferredBootCss().then(() => existing);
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
        if (typeof window.A11y?.refresh === 'function') {
          window.A11y.refresh(document);
        } else if (typeof window.MenuA11y?.refresh === 'function') {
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
    bindTaskManagerPanelHydrator();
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
    if (typeof window.PreviewIncremental?.resetPaneState === 'function') {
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
    if (typeof window.MermaidTone?.surfaceToTone === 'function') {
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
      diagramLabel: t('mermaidDiagramLabel'),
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
    if (typeof window.backend?.copyPNGToClipboard === 'function') {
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
      showMessage(t('mermaidClipboardFallbackDownload'), 3000);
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
    return !!(typeof window.VoiceInput?.isRecording === 'function' && window.VoiceInput.isRecording());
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
      if (isVoiceRecordingNow()) return;
      triggerMemoryTrimNow();
    }, delayMs);
  }

  let lastStatusText = null;
  let lastStatusCharCount = 0;

  function triggerMemoryTrimNow(opts) {
    if (memoryTrimTimer) {
      clearTimeout(memoryTrimTimer);
      memoryTrimTimer = null;
    }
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
    if (tabUndoHistory?.trimIdleMemory) {
      tabUndoHistory.trimIdleMemory({
        activeTabIds: [activeTabId, isSplitMode && secondaryViewMode === 'editor' ? secondaryTabId : 0].filter(Boolean)
      });
    }
    if (!isPreviewMode && typeof previewPane !== 'undefined' && previewPane && previewPane.childNodes && previewPane.childNodes.length > 0 && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
    }
    if ((!isSplitMode || secondaryViewMode !== 'preview') && typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane && secondaryPreviewPane.childNodes && secondaryPreviewPane.childNodes.length > 0 && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(secondaryPreviewPane);
    }
    if (!(opts && opts.skipBackend) && window.backend && window.backend.trimMemory) {
      try {
        window.backend.trimMemory();
      } catch (_) {}
    }
  }

  // Schedule hidden-window trim as a fallback and cancel pending timers on return
  // so warm standby summon stays instant.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      scheduleMemoryTrim(60000);
    } else if (memoryTrimTimer) {
      clearTimeout(memoryTrimTimer);
      memoryTrimTimer = null;
    }
  });
  window.addEventListener('focus', () => {
    if (memoryTrimTimer) {
      clearTimeout(memoryTrimTimer);
      memoryTrimTimer = null;
    }
  });

  // Per-tab undo/redo history manager (js/tab_undo_history.js).
  // Preserves independent undo/redo stacks across tab switches and split-pane views
  // without relying on Chromium's shared-textarea undo buffer.
  const tabUndoHistory = (typeof window !== 'undefined' && typeof window.TabUndoHistory?.createManager === 'function')
    ? window.TabUndoHistory.createManager()
    : null;
  let suppressAutoHistoryDepth = 0;
  let isApplyingUndoRedo = false;
  let isMirroringEditor = false;
  let cachedPrimaryScrollTop = 0;
  let cachedSecondaryScrollTop = 0;
  let lastSyncedPrimaryGutterScrollTop = 0;
  let lastSyncedSecondaryGutterScrollTop = 0;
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

  function recordTransientTabEdit(editor, beforeText, selBefore) {
    if (!tabUndoHistory || !editor || typeof tabUndoHistory.applyTransientEdit !== 'function') return;
    if (editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.consumeLastEdit === 'function') {
      editor.__sykiVirtualEditor.consumeLastEdit();
    }
    const tabId = getTabIdForEditor(editor);
    const afterText = editor.value;
    if (!tabId || afterText === beforeText) return;
    if (tabUndoHistory.getLastText(tabId) === undefined) {
      tabUndoHistory.syncBaseline(tabId, beforeText);
    }
    if (selBefore && typeof selBefore.start === 'number' && typeof selBefore.end === 'number') {
      const start = Math.max(0, Math.min(selBefore.start, beforeText.length));
      const end = Math.max(start, Math.min(selBefore.end, beforeText.length));
      const oldLen = end - start;
      const insLen = afterText.length - (beforeText.length - oldLen);
      if (insLen >= 0) {
        const inserted = afterText.slice(start, start + insLen);
        if (beforeText.slice(0, start) + inserted + beforeText.slice(end) === afterText) {
          tabUndoHistory.applyTransientEdit(tabId, start, oldLen, inserted);
          return;
        }
      }
    }
    const span = (typeof window.TabUndoHistory?.changedSpan === 'function')
      ? window.TabUndoHistory.changedSpan(beforeText, afterText, selBefore)
      : { from: 0, oldEnd: beforeText.length, newEnd: afterText.length };
    tabUndoHistory.applyTransientEdit(tabId, span.from, span.oldEnd - span.from, afterText.slice(span.from, span.newEnd));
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
  function insertTextWithUndo(text, targetEditor, opts) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return;
    const isTransient = !!(opts && opts.transient);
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
    if (trackHistory) {
      if (isTransient) {
        recordTransientTabEdit(editor, before, selBefore);
      } else {
        recordAtomicTabEdit(editor, before, selBefore);
      }
    }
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
    const snapHost = (snap.activeEl && typeof window !== 'undefined' && typeof window.VirtualEditor?.resolveEditorElement === 'function')
      ? window.VirtualEditor.resolveEditorElement(snap.activeEl)
      : null;
    const snapInEditor = !!(snap.activeEl && (snap.activeEl === editor || snapHost === editor || (typeof editor.contains === 'function' && editor.contains(snap.activeEl))));
    if (snap.activeEl && !snapInEditor && typeof snap.activeEl.focus === 'function') {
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

  function replaceAnchorWithUndo(anchorId, replacementText, targetEditor, opts) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return false;
    const isTransient = !!(opts && opts.transient);
    const hasOriginal = !!(opts && typeof opts.originalText === 'string');
    const transientSuffix = (opts && typeof opts.transientSuffix === 'string') ? opts.transientSuffix : '';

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
    let foundAnchorIdx = -1;
    let actualInserted = '';
    suppressAutoHistoryDepth++;
    try {
      const currentVal = editor.value;
      const anchorIdx = currentVal.indexOf(anchorId);
      if (anchorIdx !== -1) {
        editor.focus();
        foundAnchorIdx = anchorIdx;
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
        const insertedLen = Math.max(0, editor.value.length - (currentVal.length - anchorId.length));
        actualInserted = editor.value.slice(anchorIdx, anchorIdx + insertedLen);
        restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
        // The length that actually went in: the textarea stores line breaks as \n, so it can differ from replacementText.length.
        if (!isTransient) flashGhostDiff(editor, anchorIdx, anchorIdx + insertedLen);
        replacedAnchor = true;
      } else if (!isTransient) {
        // If anchor was removed/missing, append to the end
        editor.focus();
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
    if (trackHistory) {
      if (replacedAnchor && (isTransient || hasOriginal) && tabUndoHistory) {
        if (editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.consumeLastEdit === 'function') {
          editor.__sykiVirtualEditor.consumeLastEdit();
        }
        const tabId = getTabIdForEditor(editor);
        if (tabId) {
          if (tabUndoHistory.getLastText(tabId) === undefined) {
            tabUndoHistory.syncBaseline(tabId, beforeVal);
          }
          if (isTransient && typeof tabUndoHistory.applyTransientEdit === 'function') {
            tabUndoHistory.applyTransientEdit(tabId, foundAnchorIdx, anchorId.length, actualInserted);
          } else if (hasOriginal && typeof tabUndoHistory.commitTransientReplacement === 'function') {
            const effectiveOriginal = anchorGap(beforeVal, foundAnchorIdx, anchorId, opts.originalText);
            const recordOpts = {
              selBefore: selBefore,
              selAfter: { start: editor.selectionStart, end: editor.selectionEnd },
              scrollTop: getCachedScrollTop(editor),
              atomic: true,
            };
            if (transientSuffix && actualInserted.endsWith(transientSuffix)) {
              const committedPart = actualInserted.slice(0, actualInserted.length - transientSuffix.length);
              tabUndoHistory.commitTransientReplacement(tabId, foundAnchorIdx, anchorId.length, effectiveOriginal, committedPart, recordOpts);
              if (typeof tabUndoHistory.applyTransientEdit === 'function') {
                tabUndoHistory.applyTransientEdit(tabId, foundAnchorIdx + committedPart.length, 0, transientSuffix);
              }
            } else {
              tabUndoHistory.commitTransientReplacement(tabId, foundAnchorIdx, anchorId.length, effectiveOriginal, actualInserted, recordOpts);
            }
          }
        }
      } else if (!isTransient) {
        recordAtomicTabEdit(editor, beforeVal, selBefore);
      }
    }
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
    const content = typeof syncTabContent === 'function' ? syncTabContent(tab) : tab.content;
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
  function applyAnchorReplacement(tabId, anchorId, replacement, baseline, opts) {
    const targetTab = getTab(tabId);
    if (!targetTab) return false;

    // The same note in both panes: the answer lands in the pane the person is working in, so the highlight (a few seconds of amber
    // band) is drawn where they are looking - not always in the left one. The other pane is brought up to date either way.
    const inSecondaryEditor = isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && !!editorSecondary;
    if (tabId === activeTabId && !(inSecondaryEditor && getActiveEditor() === editorSecondary)) {
      replaceAnchorWithUndo(anchorId, replacement, editorEl, opts);

      targetTab.content = editorEl.value;
      cachedLineCount = 0;
      scheduleUpdateLineNumbers();
      scheduleUpdateStatusBar();
      if (isPreviewMode) renderPreview();
      if (isSplitMode && secondaryTabId === targetTab.id) {
        if (secondaryViewMode === 'preview') {
          renderSecondaryPreview();
        } else if (editorSecondary && editorSecondary.value !== editorEl.value) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        }
      }
    } else if (inSecondaryEditor) {
      replaceAnchorWithUndo(anchorId, replacement, editorSecondary, opts);

      targetTab.content = editorSecondary.value;
      scheduleUpdateSecondaryLineNumbers();
      scheduleUpdateStatusBar();
      if (targetTab.id === activeTabId) {
        if (editorEl.value !== editorSecondary.value) {
          mirrorEditorText(editorEl, editorSecondary);
        }
        cachedLineCount = 0;
        scheduleUpdateLineNumbers();
        if (isPreviewMode) renderPreview();
      }
    } else {
      const prevContent = targetTab.content;
      const isTransient = !!(opts && opts.transient);
      const hasOriginal = !!(opts && typeof opts.originalText === 'string');
      const transientSuffix = (opts && typeof opts.transientSuffix === 'string') ? opts.transientSuffix : '';
      const at = prevContent.indexOf(anchorId);
      if (at !== -1) {
        const put = anchorGap(prevContent, at, anchorId, replacement);
        targetTab.content = prevContent.slice(0, at) + put + prevContent.slice(at + anchorId.length);
        if (typeof tabUndoHistory !== 'undefined' && tabUndoHistory) {
          if (tabUndoHistory.getLastText(tabId) === undefined) {
            tabUndoHistory.syncBaseline(tabId, prevContent);
          }
          if (isTransient && typeof tabUndoHistory.applyTransientEdit === 'function') {
            tabUndoHistory.applyTransientEdit(tabId, at, anchorId.length, put);
          } else if (hasOriginal && typeof tabUndoHistory.commitTransientReplacement === 'function') {
            const effectiveOriginal = anchorGap(prevContent, at, anchorId, opts.originalText);
            if (transientSuffix && put.endsWith(transientSuffix)) {
              const committedPart = put.slice(0, put.length - transientSuffix.length);
              tabUndoHistory.commitTransientReplacement(tabId, at, anchorId.length, effectiveOriginal, committedPart, { atomic: true });
              if (typeof tabUndoHistory.applyTransientEdit === 'function') {
                tabUndoHistory.applyTransientEdit(tabId, at + committedPart.length, 0, transientSuffix);
              }
            } else {
              tabUndoHistory.commitTransientReplacement(tabId, at, anchorId.length, effectiveOriginal, put, { atomic: true });
            }
          } else {
            tabUndoHistory.record(tabId, targetTab.content, { prevText: prevContent, atomic: true });
          }
        }
      } else if (!isTransient) {
        targetTab.content += endOfNoteInsertion(prevContent, replacement);
        if (typeof tabUndoHistory !== 'undefined' && tabUndoHistory) {
          if (tabUndoHistory.getLastText(tabId) === undefined) {
            tabUndoHistory.syncBaseline(tabId, prevContent);
          }
          tabUndoHistory.record(tabId, targetTab.content, { prevText: prevContent, atomic: true });
        }
      }
      // The note is shown only as the right pane's preview: that preview still held the waiting text.
      if (isSplitMode && secondaryViewMode === 'preview' && tabId === secondaryTabId) renderSecondaryPreview();
    }
    const nextDirty = (baseline && typeof baseline.content === 'string' && targetTab.content === baseline.content)
      ? !!baseline.dirty
      : true;
    if (targetTab.isDirty !== nextDirty) {
      targetTab.isDirty = nextDirty;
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
      if (!mutateEditorRange(editor, res.prevLineStart, res.lineEnd, res.newBlock, {
        selBefore: { start: start, end: end },
        selAfter: { start: res.selectionStart, end: res.selectionEnd },
      })) {
        return;
      }
    } else if (direction === 'down') {
      const res = lo.computeMoveLineDown(val, start, end);
      if (!res) return; // At bottom

      editor.focus();
      if (!mutateEditorRange(editor, res.lineStart, res.nextLineEnd, res.newBlock, {
        selBefore: { start: start, end: end },
        selAfter: { start: res.selectionStart, end: res.selectionEnd },
      })) {
        return;
      }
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
    if (!mutateEditorRange(editor, res.insertPos, res.insertPos, res.toInsert, {
      selBefore: { start: start, end: end },
      selAfter: { start: res.selectionStart, end: res.selectionEnd },
    })) {
      return;
    }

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
    const newPos = Math.min(res.selectionStart, res.value.length);

    editor.focus();
    if (!mutateEditorRange(editor, res.deleteStart, res.deleteEnd, '', {
      selBefore: { start: start, end: end },
      selAfter: { start: newPos, end: newPos },
    })) {
      return;
    }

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

  // Replaces text[start, end) of the editor as one atomic TabUndoHistory step, then tells the app the
  // text changed (line numbers, tab state, autosave).
  function replaceEditorRange(editor, start, end, replacement) {
    if (!editor || editor.disabled || editor.readOnly) return;
    const before = editor.value;
    const text = typeof replacement === 'string' ? replacement : '';
    const expected = before.slice(0, start) + text + before.slice(end);
    const caret = Math.min(start, expected.length);
    editor.focus();
    const ok = mutateEditorRange(editor, start, end, text, {
      selBefore: { start: start, end: end },
      selAfter: { start: caret, end: caret },
    });
    if (!ok) return;
    if (editor.value !== expected) {
      editor.value = expected;
      const clampedCaret = Math.min(start, editor.value.length);
      editor.setSelectionRange(clampedCaret, clampedCaret);
    }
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
      trackRecentFile(alreadyOpen);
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
    if (typeof attachTabContentAccessor === 'function') {
      attachTabContentAccessor(newTab, initialContent);
    }
    // A tab opened from a file remembers what the file holds and its line ending (see rememberDiskText).
    if (path && content !== undefined) rememberDiskText(newTab, initialContent);
    if (newTab.path) trackRecentFile(newTab);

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
    if (!bootInitializing) saveSessionDebounced();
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
    if (changed && document.body.classList.contains('tabs-top') && typeof drawTabs === 'function') {
      drawTabs();
      if (!bootInitializing) notifyTabOverflow();
    }
    if (typeof syncFindScopeIndicator === 'function') {
      syncFindScopeIndicator();
    }
    if ((!isSplitMode || secondaryViewMode !== 'editor') && typeof clearEditorFindHighlights === 'function' && editorSecondary) {
      clearEditorFindHighlights(editorSecondary);
    }
  }

  function selectTab(tabId) {
    // An id that names no tab changes nothing: it used to be stored in activeTabId before the lookup, which left the
    // app with no valid active tab until the user clicked one.
    if (!getTab(tabId)) return;
    clearGhostText();
    if (activeTabId) {
      const prevTab = getTab(activeTabId);
      if (prevTab && editorEl && !prevTab.needsDiskHydration && !prevTab.needsBackendHydration) {
        prevTab.content = editorEl.value;
        prevTab._contentDirty = false;
        prevTab._contentDirtyEditor = null;
        prevTab.cursorPos = editorEl.selectionStart;
      }
    }

    if (typeof window.EditLedger?.flushForEditor === 'function') window.EditLedger.flushForEditor(editorEl);
    if (tabUndoHistory && activeTabId) tabUndoHistory.flush(activeTabId);
    if (window.Activity) window.Activity.flushEdit(); // the stretch of writing in the note that is leaving
    flushActiveImageDrawings(previewPane);
    if (isSplitMode && secondaryViewMode === 'preview') {
      flushActiveImageDrawings(secondaryPreviewPane);
    }
    if (typeof previewPaneTabId !== 'undefined' && tabId !== previewPaneTabId && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
      if (!isPreviewMode && typeof scheduleMemoryTrim === 'function') {
        scheduleMemoryTrim(1000);
      }
    }
    activeTabId = tabId;
    const tab = getTab(tabId);
    if (!tab) return;

    // A result's highlight belongs to the note it landed in, not to whatever this textarea shows next.
    if (window.GhostDiff) window.GhostDiff.clear(editorEl);
    if (typeof syncTabContent === 'function') syncTabContent(tab);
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
      const previewPromise = renderPreview();
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        Promise.resolve(previewPromise).then(() => {
          if (activeTabId !== tabId || !isPreviewFindActive()) return;
          if (!findReplaceBar || findReplaceBar.classList.contains('hidden')) return;
          if (findInput && findInput.value) {
            searchMatches({ passive: true });
          } else {
            clearPreviewFindHighlights();
            clearFindCountError();
            currentMatchIndex = -1;
            if (findCount) findCount.textContent = '0/0';
          }
        }).catch(() => {});
      }
    } else if (findReplaceBar && !findReplaceBar.classList.contains('hidden') && typeof searchMatches === 'function') {
      searchMatches({ passive: true });
    }
    if (isSplitMode && secondaryViewMode === 'preview') {
      secondaryTabId = tabId;
      updateSecondaryPane();
    }
    if (!bootInitializing) {
      saveSessionDebounced();
      hideCursorAura(true);
      triggerCursorAuraDebounced();

      if (window.backend?.watchActiveFile) {
        if (tab.path) {
          window.backend.watchActiveFile(tab.path);
        } else {
          window.backend.unwatchActiveFile();
        }
      }
    }

    if (tab.needsDiskHydration) {
      hydrateTabFromDisk(tab);
    }

    if (editorEl && !bootInitializing) {
      editorEl.focus();
    }
    followAskBarToActiveTab();
  }

  function selectSecondaryTab(tabId) {
    clearGhostText();
    if (secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor') {
        prevSecTab.content = editorSecondary.value;
        prevSecTab._contentDirty = false;
        prevSecTab._contentDirtyEditor = null;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }

    if (typeof window.EditLedger?.flushForEditor === 'function') window.EditLedger.flushForEditor(editorSecondary);
    if (tabUndoHistory && secondaryTabId) tabUndoHistory.flush(secondaryTabId);
    flushActiveImageDrawings(secondaryPreviewPane);
    secondaryTabId = tabId;
    const tab = getTab(tabId);
    if (!tab) return;
    if (tabUndoHistory) {
      tabUndoHistory.syncBaseline(tab.id, tab.content || '');
      tabUndoHistory.flush(tab.id);
    }

    activePane = 'secondary';
    const secondaryUpdatePromise = updateSecondaryPane();
    updatePaneFocusClasses();
    if (typeof findReplaceBar !== 'undefined' && findReplaceBar && !findReplaceBar.classList.contains('hidden') && typeof searchMatches === 'function') {
      if (secondaryViewMode === 'preview') {
        Promise.resolve(secondaryUpdatePromise).then(() => {
          if (secondaryTabId !== tabId || !isPreviewFindActive()) return;
          if (!findReplaceBar || findReplaceBar.classList.contains('hidden')) return;
          searchMatches({ passive: true });
        }).catch(() => {});
      } else {
        searchMatches({ passive: true });
      }
    }
    renderTabs();
    updateStatusBar();
    saveSessionDebounced();
    if (tab.needsDiskHydration) {
      hydrateTabFromDisk(tab);
    }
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
      if (tab.diskConflict && tab.path) {
        const res = await saveTab(tab, false, { closing: true });
        if (res === 'discard') outcome = 'discard';
        else if (res) outcome = 'saved';
      } else {
        const action = await confirmSaveDialog(tab.title);
        if (action === 'dontsave') outcome = 'discard';
        else if (action === 'save') {
          const res = await saveTab(tab, false, { closing: true });
          if (res === 'discard') outcome = 'discard';
          else if (res) outcome = 'saved';
        }
      }
    } finally {
      if (owner) {
        tab.closePrompt = false;
        // The note stays: the autosave that came due while the question was up was skipped, so start it again.
        if (outcome === 'cancel' && getTab(tab.id) === tab && tab.isDirty) armAutoSave(tab);
      }
    }
    return outcome;
  }

  function isEmptyDefaultScratchTab(tab) {
    if (!tab || tab.path) return false;
    const text = String(typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '')).trim();
    if (!text) return true;
    return /^#\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(text);
  }

  function trackRecentFile(tab) {
    if (!tab || !tab.path) return;
    if (!window.TabStrip || typeof window.TabStrip.recordRecentFile !== 'function') return;
    recentFiles = window.TabStrip.recordRecentFile(recentFiles, {
      path: tab.path,
      title: tab.title,
      encoding: tab.encoding,
      cursorPos: tab.cursorPos,
      lastOpenedAt: Date.now()
    });
  }

  function dropRecentFileByPath(filePath) {
    const key = pathKey(filePath);
    if (!key) return;
    recentFiles = recentFiles.filter((item) => !item || !item.path || pathKey(item.path) !== key);
  }

  function applyRestoredCursorPos(tab, cursorPos) {
    if (!tab || !Number.isFinite(cursorPos)) return;
    const clamped = Math.min(Math.max(0, Math.floor(cursorPos)), String(typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '')).length);
    tab.cursorPos = clamped;
    if (tab.id === activeTabId && editorEl) {
      editorEl.selectionStart = clamped;
      editorEl.selectionEnd = clamped;
      updateStatusBar();
    } else if (isSplitMode && tab.id === secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
      editorSecondary.selectionStart = clamped;
      editorSecondary.selectionEnd = clamped;
      updateStatusBar();
    }
  }

  async function restoreFileTabFromDisk(entry) {
    try {
      const res = await window.backend.readFileByPath(entry.path);
      if (res && res.content !== undefined) {
        const tab = createTab(res.title || entry.title, res.content, res.path || entry.path, res.encoding || entry.encoding);
        applyRestoredCursorPos(tab, entry.cursorPos);
        saveSessionDebounced();
        return true;
      }
    } catch (_) {}
    dropRecentFileByPath(entry.path);
    saveSessionDebounced();
    showMessage(t('reopenClosedTabMissing', { title: entry.title || entry.path }), 4000, { important: true });
    return false;
  }

  async function openRecentFileEntry(entry) {
    if (!entry || !entry.path) return false;
    const existing = findTabByPath(entry.path);
    if (existing) {
      createTab(entry.title, undefined, entry.path, entry.encoding);
      return true;
    }
    if (!window.backend || typeof window.backend.readFileByPath !== 'function') return false;
    return restoreFileTabFromDisk(entry);
  }

  async function reopenClosedTab() {
    if (!window.TabStrip || typeof window.TabStrip.popClosedTab !== 'function') return false;
    let showedMissing = false;
    while (closedTabs.length > 0) {
      const popped = window.TabStrip.popClosedTab(closedTabs);
      closedTabs = popped.list;
      const entry = popped.item;
      if (!entry) continue;
      if (entry.path) {
        const existing = findTabByPath(entry.path);
        if (existing) {
          createTab(entry.title, undefined, entry.path, entry.encoding);
          saveSessionDebounced();
          return true;
        }
        if (typeof window.backend?.readFileByPath === 'function') {
          if (await restoreFileTabFromDisk(entry)) return true;
          showedMissing = true;
          continue;
        }
      } else if (typeof entry.content === 'string') {
        const tab = createTab(entry.title, entry.content, '', entry.encoding);
        applyRestoredCursorPos(tab, entry.cursorPos);
        saveSessionDebounced();
        return true;
      }
    }
    saveSessionDebounced();
    if (!showedMissing) {
      showMessage(t('reopenClosedTabEmpty'), 2500);
    }
    return false;
  }

  // The user's way to close a tab: a tab with unsaved changes asks first (Save / Don't save / Cancel).
  async function closeTab(tabId, e) {
    if (e) e.stopPropagation();
    const tab = getTab(tabId);
    if (!tab) return;

    let discarded = false;
    if (tab.isDirty) {
      const outcome = await askToSaveBeforeClosing(tab);
      if (outcome === 'cancel') {
        return; // Cancel, or the save was cancelled or failed: keep the tab open
      }
      if (outcome === 'discard') discarded = true;
      // 'saved', or 'discard' (Don't save): proceed to close the tab
    }

    removeTab(tabId, { discarded });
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

  function recordClosedTabHistoryAndRecent(tab, discarded) {
    if (!tab) return;
    const skipClosedHistory = isEmptyDefaultScratchTab(tab) || (!tab.path && (tab.isDirty || discarded));
    if (!skipClosedHistory && typeof window.TabStrip?.pushClosedTab === 'function') {
      if (tab.path) {
        closedTabs = window.TabStrip.pushClosedTab(closedTabs, {
          path: tab.path,
          title: tab.title,
          encoding: tab.encoding,
          cursorPos: tab.cursorPos,
          closedAt: Date.now()
        });
      } else {
        closedTabs = window.TabStrip.pushClosedTab(closedTabs, {
          path: '',
          title: tab.title,
          content: persistedContent(tab),
          encoding: tab.encoding,
          cursorPos: tab.cursorPos,
          closedAt: Date.now()
        });
      }
    }
    if (tab.path) {
      trackRecentFile(tab);
    }
  }

  function cleanupClosedTabResources(tabId) {
    if (tabUndoHistory) tabUndoHistory.deleteTab(tabId);
    settleRequestsOfClosedTab(tabId);
    if (rpcAutoSaveTimers) {
      clearTimeout(rpcAutoSaveTimers.get(tabId));
      rpcAutoSaveTimers.delete(tabId);
    }
    if (typeof previewPaneTabId !== 'undefined' && tabId === previewPaneTabId && !isPreviewMode && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
    }
  }

  // Takes a tab out without asking anything (closeTab asks; the RPC tab.close decides for itself). The index is
  // looked up now, not before a dialog: tabs may have come and gone while the prompt was open.
  function removeTab(tabId, opts) {
    const tabIndex = tabs.findIndex(t => t.id === tabId);
    if (tabIndex === -1) return false;

    flushActiveImageDrawings(previewPane);
    if (isSplitMode && secondaryViewMode === 'preview') {
      flushActiveImageDrawings(secondaryPreviewPane);
    }

    const tab = tabs[tabIndex];
    if (tab) {
      if (tab.id === activeTabId && editorEl) {
        tab.content = editorEl.value;
        tab.cursorPos = editorEl.selectionStart;
      } else if (isSplitMode && tab.id === secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
        tab.content = editorSecondary.value;
        tab.cursorPos = editorSecondary.selectionStart;
      }
      recordClosedTabHistoryAndRecent(tab, !!(opts && opts.discarded));
    }

    tabs.splice(tabIndex, 1);
    cleanupClosedTabResources(tabId);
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

  // Closes multiple tabs in one state and DOM pass after resolving any unsaved-change prompts sequentially.
  async function closeTabsBatch(tabIds) {
    if (!Array.isArray(tabIds) || tabIds.length === 0) return 0;

    const seen = new Set();
    const uniqueIds = [];
    for (let i = 0; i < tabIds.length; i++) {
      const id = tabIds[i];
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const confirmed = [];
    for (let i = 0; i < uniqueIds.length; i++) {
      const tabId = uniqueIds[i];
      const tab = getTab(tabId);
      if (!tab) continue;

      let discarded = false;
      if (tab.isDirty) {
        const outcome = await askToSaveBeforeClosing(tab);
        if (outcome === 'cancel') {
          continue;
        }
        if (outcome === 'discard') discarded = true;
      }
      confirmed.push({ id: tabId, discarded });
    }

    if (confirmed.length === 0) return 0;

    flushActiveImageDrawings(previewPane);
    if (isSplitMode && secondaryViewMode === 'preview') {
      flushActiveImageDrawings(secondaryPreviewPane);
    }

    // Re-validate against live `tabs` after async dialogs: tabs may have opened or closed while prompts were up.
    const toRemove = [];
    const removeSet = new Set();
    for (let i = 0; i < confirmed.length; i++) {
      const item = confirmed[i];
      const tab = getTab(item.id);
      if (!tab || removeSet.has(tab.id)) continue;
      removeSet.add(tab.id);
      toRemove.push({ tab, discarded: item.discarded });
    }

    if (toRemove.length === 0) return 0;

    // Snapshot active primary and secondary editor text/cursor before mutating `tabs`.
    const activeTab = getTab(activeTabId);
    if (activeTab && editorEl) {
      activeTab.content = editorEl.value;
      activeTab.cursorPos = editorEl.selectionStart;
    }
    if (isSplitMode && secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
      const secTab = getTab(secondaryTabId);
      if (secTab && secTab !== activeTab) {
        secTab.content = editorSecondary.value;
        secTab.cursorPos = editorSecondary.selectionStart;
      }
    }

    const prevActiveIndex = tabs.findIndex(t => t.id === activeTabId);
    const activeRemoved = prevActiveIndex !== -1 && removeSet.has(activeTabId);
    let survivedBeforeActive = 0;
    if (activeRemoved) {
      for (let i = 0; i < prevActiveIndex; i++) {
        if (!removeSet.has(tabs[i].id)) survivedBeforeActive++;
      }
    }
    const secondaryRemoved = isSplitMode && !!secondaryTabId && removeSet.has(secondaryTabId);

    for (let i = 0; i < toRemove.length; i++) {
      recordClosedTabHistoryAndRecent(toRemove[i].tab, toRemove[i].discarded);
    }

    // Remove all confirmed tabs in a single pass.
    let writeIdx = 0;
    for (let i = 0; i < tabs.length; i++) {
      if (!removeSet.has(tabs[i].id)) {
        tabs[writeIdx++] = tabs[i];
      }
    }
    tabs.length = writeIdx;

    for (let i = 0; i < toRemove.length; i++) {
      cleanupClosedTabResources(toRemove[i].tab.id);
    }

    if (tabs.length === 0) {
      if (isSplitMode && (secondaryRemoved || !getTab(secondaryTabId))) {
        secondaryTabId = null;
        closeSecondaryPane();
      }
      createTab();
    } else if (activeRemoved) {
      if (isSplitMode && secondaryRemoved && secondaryViewMode !== 'preview') {
        secondaryTabId = tabs[0].id;
        updateSecondaryPane();
      }
      const nextIndex = Math.min(tabs.length - 1, Math.max(0, survivedBeforeActive - 1));
      selectTab(tabs[nextIndex].id);
    } else {
      if (isSplitMode && secondaryRemoved) {
        secondaryTabId = tabs[0].id;
        updateSecondaryPane();
      }
      renderTabs();
      saveSessionDebounced();
    }

    scheduleMemoryTrim(1000);
    return toRemove.length;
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

  function refocusActiveEditor() {
    const editor = getActiveEditor();
    if (editor && typeof editor.focus === 'function') {
      try { window.focus(); } catch (_) {}
      editor.focus();
    }
  }

  let windowRestoreVerifyTimer = null;

  window.__onWindowRestored = function () {
    refocusActiveEditor();
    if (typeof verifyRestoredTabsAgainstDisk === 'function') {
      if (windowRestoreVerifyTimer !== null) {
        clearTimeout(windowRestoreVerifyTimer);
      }
      windowRestoreVerifyTimer = setTimeout(() => {
        windowRestoreVerifyTimer = null;
        verifyRestoredTabsAgainstDisk();
      }, 500);
    }
  };

  // Get the tab corresponding to the currently active pane
  function getActiveTab() {
    if (isSplitMode && activePane === 'secondary' && secondaryViewMode === 'editor' && secondaryTabId) {
      return getTab(secondaryTabId) || getTab(activeTabId);
    }
    return getTab(activeTabId);
  }

  // Resolve the active pane's paired { pane, editor, tab, previewPane } from a single
  // condition so editor reads/writes and tab state updates always target the same pane.
  function getActivePaneTarget() {
    if (isSplitMode && activePane === 'secondary' && secondaryViewMode === 'editor' && editorSecondary) {
      const secondaryTab = secondaryTabId ? getTab(secondaryTabId) : null;
      if (secondaryTab) {
        return {
          pane: 'secondary',
          editor: editorSecondary,
          tab: secondaryTab,
          previewPane: typeof secondaryPreviewPane !== 'undefined' ? secondaryPreviewPane : null
        };
      }
    }
    return {
      pane: 'primary',
      editor: editorEl,
      tab: getTab(activeTabId),
      previewPane: typeof previewPane !== 'undefined' ? previewPane : null
    };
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

  // Tab strip overflow (tab_overflow.js): built on first use; anchors All tabs beside the expanded left strip.
  function stripListAnchor() {
    const root = byId('tab-index-left');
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
    if (!tabOverflow) {
      if (!window.TabOverflow) return null;
      const rightScroll = byId('tabs-scroll-right');
      const rightList = byId('tabs-list-right');
      const isTopBar = () => document.body.classList.contains('tabs-top');
      const strips = [{
        scrollEl: byId('tabs-scroll'),
        listEl: tabsListEl,
        getActiveId: () => (isTopBar() ? focusedTabId() : activeTabId),
        axis: () => (isTopBar() ? 'horizontal' : 'vertical')
      }];
      if (rightScroll && rightList) strips.push({ scrollEl: rightScroll, listEl: rightList, getActiveId: () => secondaryTabId, axis: 'vertical' });
      tabOverflow = window.TabOverflow.create({
        scrollEl: strips[0].scrollEl,
        listEl: tabsListEl,
        strips,
        panelPlacement: () => (isTopBar() ? 'below' : 'side'),
        panelAnchor: (placement) => (placement === 'side' ? stripListAnchor() : byId('tab-index-left')),
        newBtn: byId('btn-new-tab'),
        allBtn: byId('btn-all-tabs'),
        getTabs: () => tabs,
        getActiveId: focusedTabId,
        onSelect: (tabId) => handleTabClick(tabId),
        // the All tabs button hides itself when the tabs fit: a keyboard user who pressed Esc in the list has the editor, not the page
        focusFallback: () => { const ed = getActiveEditor(); if (ed && ed.focus) ed.focus(); },
        label: (key) => t(key)
      });
    }
    return tabOverflow;
  }
  function notifyTabOverflow() {
    const overflow = getTabOverflow();
    if (!overflow) return;
    const leftId = document.body.classList.contains('tabs-top') ? focusedTabId() : activeTabId;
    overflow.update({ focusedIds: [leftId, secondaryTabId], count: tabs.length });
  }

  // The file name of the note on screen (the left page's), in the header (#header-title; css/chrome.css lays it out). The text is written
  // when it changed.
  let headerTitleEl = null;
  let headerTitleText = null;
  function updateHeaderTitle() {
    if (!headerTitleEl) headerTitleEl = byId('header-title');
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
    const header = byId('header');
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
          v.warnEl = document.createElement('button');
          v.warnEl.type = 'button';
          v.warnEl.className = 'tab-conflict-mark';
          v.warnEl.textContent = '!';
          v.warnEl.onclick = (e) => {
            if (e) e.stopPropagation();
            if (e && e.detail !== 0) return;
            const current = getTab(tab.id);
            if (current) saveTab(current, false);
          };
          el.insertBefore(v.warnEl, v.closeEl || null);
        }
        v.warnEl.title = warnTitle;
        v.warnEl.setAttribute('aria-label', warnTitle);
      }
      v.warnTitle = warnTitle;
    }

    // one tab stop: the selected tab (the arrow keys move the focus along the rest, tabindex -1)
    const tabindex = active ? '0' : '-1';
    if (v.tabindex !== tabindex) {
      hostEl.setAttribute('tabindex', tabindex);
      if (active) {
        hostEl.setAttribute('aria-current', 'page');
      } else {
        hostEl.removeAttribute('aria-current');
      }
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
    el.setAttribute('role', 'listitem');
    el.addEventListener('contextmenu', () => {
      contextMenuTargetTabId = id;
    });
    el.addEventListener('pointerdown', (e) => onTabPointerDown(e, el, id, strip));
    el.addEventListener('dblclick', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tab-close, .tab-conflict-mark')) return;
      const targetTab = getTab(id);
      if (targetTab) {
        saveTabNow(targetTab, true);
      }
    });

    const selectEl = document.createElement('button');
    selectEl.type = 'button';
    selectEl.className = 'tab-select';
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
        saveTab(tab, false);
      }
      return;
    }
    strip = strip || tabStrips[0];

    const startX = e.clientX;
    const startY = e.clientY;
    let isDragging = false;
    let drop = null; // { id, after } where the dragged tab would land

    const clearMarks = () => {
      tabStrips.forEach((st) => st.els.forEach((el) => el.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom', 'drag-over-left', 'drag-over-right')));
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
      const horiz = strip.side === 'left' && document.body.classList.contains('tabs-top');
      const rects = tabs.map((x) => {
        const el = strip.els.get(x.id);
        const r = el ? el.getBoundingClientRect() : (horiz ? { left: 0, right: 0 } : { top: 0, bottom: 0 });
        return horiz ? { id: x.id, left: r.left, right: r.right } : { id: x.id, top: r.top, bottom: r.bottom };
      });
      const next = window.TabStrip && !farFromStrip(moveEv)
        ? window.TabStrip.dropTarget(rects, horiz ? moveEv.clientX : moveEv.clientY, tabId)
        : null;
      if (next && drop && next.id === drop.id && next.after === drop.after) return;
      if (!next && !drop) return;
      strip.els.forEach((el) => el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-left', 'drag-over-right'));
      drop = next;
      const targetEl = drop ? strip.els.get(drop.id) : null;
      if (targetEl) {
        targetEl.classList.add(horiz ? (drop.after ? 'drag-over-right' : 'drag-over-left') : (drop.after ? 'drag-over-bottom' : 'drag-over-top'));
      }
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

  // Virtualized line gutter: renders only visible + overscan line numbers from VirtualEditor's
  // unified viewport window inside a single fixed-height viewport container translated with translate3d.
  function renderVirtualLineGutter(el, vp) {
    if (!el || !vp) return false;
    let gutter = lineGutters.get(el);
    if (!gutter || !gutter.virtual) {
      const vpEl = document.createElement('div');
      vpEl.className = 'syki-gutter-viewport';
      const textNode = document.createTextNode('');
      vpEl.appendChild(textNode);
      const existingAccent = el.querySelector ? el.querySelector('.result-accent') : null;
      el.textContent = '';
      el.appendChild(vpEl);
      if (existingAccent) el.appendChild(existingAccent);
      if (el.scrollTop) el.scrollTop = 0;
      gutter = {
        virtual: true,
        viewportEl: vpEl,
        textNode: textNode,
        blocks: [vpEl],
        lines: 0,
        wrapped: false,
        texts: [],
        digits: 0,
        lastRows: null,
        rowsRevision: -1,
        firstLine: -1,
        lastLine: -1,
        lastY: NaN
      };
      lineGutters.set(el, gutter);
    }

    let changed = false;
    const lines = Math.max(1, vp.lineCount || 1);
    const digits = String(lines).length;
    if (el.style && gutter.digits !== digits) {
      gutter.digits = digits;
      el.style.minWidth = digits > 4 ? `calc(13px + ${digits}ch)` : '';
      if (el.id === 'line-numbers' && typeof noteHeaderGutterDigits === 'function') noteHeaderGutterDigits(digits);
      changed = true;
    }

    const firstLine = vp.firstLine || 0;
    const lastLine = Math.max(firstLine, Math.min(lines - 1, vp.lastLine || 0));
    const rows = vp.rows || null;
    const rowsRevision = vp.rowsRevision || 0;
    if (
      gutter.firstLine !== firstLine ||
      gutter.lastLine !== lastLine ||
      gutter.lines !== lines ||
      gutter.lastRows !== rows ||
      gutter.rowsRevision !== rowsRevision
    ) {
      let s = '';
      if (rows && typeof window.LineGutter?.gutterBlockText === 'function') {
        s = window.LineGutter.gutterBlockText(firstLine, lastLine + 1, rows);
      } else {
        for (let n = firstLine + 1; n <= lastLine + 1; n++) s += n + '\n';
      }
      if (gutter.textNode.nodeValue !== s) {
        gutter.textNode.nodeValue = s;
        changed = true;
      }
      gutter.firstLine = firstLine;
      gutter.lastLine = lastLine;
      gutter.lines = lines;
      gutter.wrapped = !!rows;
      gutter.lastRows = rows;
      gutter.rowsRevision = rowsRevision;
    }

    const gutterY = (vp.containerY || 0) - (vp.scrollTop || 0);
    if (gutter.lastY !== gutterY) {
      gutter.viewportEl.style.transform = 'translate3d(0,' + gutterY + 'px,0)';
      gutter.lastY = gutterY;
    }

    const accentState = resultAccents.get(el);
    if (accentState && accentState.overlay) {
      const accentY = -(vp.scrollTop || 0);
      if (accentState.lastScrollY !== accentY) {
        accentState.overlay.style.transform = 'translate3d(0,' + accentY + 'px,0)';
        accentState.lastScrollY = accentY;
      }
    }

    return changed;
  }

  if (editorEl && editorEl.__sykiVirtualEditor && typeof editorEl.__sykiVirtualEditor.onViewportChange === 'function') {
    editorEl.__sykiVirtualEditor.onViewportChange((vp) => {
      cachedLineCount = vp.lineCount;
      cachedPrimaryScrollTop = vp.scrollTop || 0;
      lastSyncedPrimaryGutterScrollTop = cachedPrimaryScrollTop;
      renderVirtualLineGutter(lineNumbersEl, vp);
    });
  }
  function bindSecondaryVirtualGutter() {
    if (editorSecondary && editorSecondary.__sykiVirtualEditor && typeof editorSecondary.__sykiVirtualEditor.onViewportChange === 'function') {
      editorSecondary.__sykiVirtualEditor.onViewportChange((vp) => {
        if (!isSplitMode || secondaryViewMode !== 'editor' || !secondaryLineNumbers) return;
        cachedSecondaryLineCount = vp.lineCount;
        cachedSecondaryScrollTop = vp.scrollTop || 0;
        lastSyncedSecondaryGutterScrollTop = cachedSecondaryScrollTop;
        renderVirtualLineGutter(secondaryLineNumbers, vp);
      });
    }
  }
  bindSecondaryVirtualGutter();

  // `rows` (from LineGutter.rowsFor) is how many screen rows each logical line takes when some lines
  // wrap; the number then sits on the line's first row and the wrapped rows stay blank. Without it
  // the gutter is the plain 1..N.
  function renderLineGutter(el, lines, rows) {
    let changed = false;
    let gutter = lineGutters.get(el);
    if (!gutter) {
      gutter = { blocks: [], lines: 0, wrapped: false, texts: [], digits: 0, lastRows: null };
      lineGutters.set(el, gutter);
      el.textContent = '';
      changed = true;
    }
    // The 44px of style.css holds four digits (the last one may reach into the padding). From 10,000 lines on, the last digit of a
    // number was cut off (99999 read as 9999), so the gutter is at least as wide as its digits then: 13px is its padding and border,
    // 1ch one digit of its monospace font.
    const digits = String(lines).length;
    if (el.style && gutter.digits !== digits) {
      gutter.digits = digits;
      el.style.minWidth = digits > 4 ? `calc(13px + ${digits}ch)` : '';
      if (el.id === 'line-numbers' && typeof noteHeaderGutterDigits === 'function') noteHeaderGutterDigits(digits);
      changed = true;
    }
    if (rows) {
      if (gutter.wrapped && gutter.lines === lines && gutter.lastRows === rows) return changed;
      const prevRows = gutter.wrapped ? gutter.lastRows : null;
      const prevLines = gutter.wrapped ? gutter.lines : 0;
      const blockCount = Math.ceil(lines / GUTTER_BLOCK_LINES);
      while (gutter.blocks.length > blockCount) { el.removeChild(gutter.blocks.pop()); gutter.texts.pop(); changed = true; }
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
          if (gutter.texts[b] !== s) {
            gutter.blocks[b].textContent = s;
            changed = true;
          }
        } else {
          const block = document.createElement('div');
          block.textContent = s;
          el.appendChild(block);
          gutter.blocks.push(block);
          changed = true;
        }
        gutter.texts[b] = s;
      }
      gutter.lines = lines;
      gutter.wrapped = true;
      gutter.lastRows = rows;
      return changed;
    }
    // Back to plain numbering after a wrapped layout: every block has to be rewritten.
    if (gutter.wrapped) { gutter.lines = 0; gutter.wrapped = false; gutter.texts = []; gutter.lastRows = null; }
    if (lines === gutter.lines) return changed;

    const blockCount = Math.ceil(lines / GUTTER_BLOCK_LINES);
    while (gutter.blocks.length > blockCount) { el.removeChild(gutter.blocks.pop()); changed = true; }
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
      changed = true;
    }
    gutter.lines = lines;
    return changed;
  }

  function createGutterScrollSyncController({ getEditor, getGutter, canSync, onSynced }) {
    let rafId = 0;
    function syncNow() {
      rafId = 0;
      const editor = getEditor();
      const gutter = getGutter();
      if ((canSync && !canSync()) || !gutter || !editor) return;
      if (editor.__sykiVirtualEditor) {
        const vp = editor.__sykiVirtualEditor.getViewportState();
        if (vp) renderVirtualLineGutter(gutter, vp);
        return;
      }
      const target = editor.scrollTop || 0;
      if (gutter.scrollTop !== target) {
        gutter.scrollTop = target;
      }
      if (onSynced) onSynced(target);
    }
    function schedule() {
      const editor = getEditor();
      const gutter = getGutter();
      if (!gutter || !editor) return;
      if (editor.__sykiVirtualEditor) {
        editor.__sykiVirtualEditor.scheduleRender();
        return;
      }
      if (typeof requestAnimationFrame === 'function') {
        if (rafId) return;
        rafId = requestAnimationFrame(syncNow);
      } else {
        syncNow();
      }
    }
    return { syncNow, schedule };
  }

  const primaryGutterScrollSync = createGutterScrollSyncController({
    getEditor: () => editorEl,
    getGutter: () => lineNumbersEl,
    onSynced: (target) => {
      cachedPrimaryScrollTop = target;
      lastSyncedPrimaryGutterScrollTop = target;
    }
  });

  const secondaryGutterScrollSync = createGutterScrollSyncController({
    getEditor: () => editorSecondary,
    getGutter: () => secondaryLineNumbers,
    canSync: () => isSplitMode && secondaryViewMode === 'editor',
    onSynced: (target) => {
      cachedSecondaryScrollTop = target;
      lastSyncedSecondaryGutterScrollTop = target;
    }
  });

  function syncPrimaryGutterScrollNow() {
    primaryGutterScrollSync.syncNow();
  }

  function schedulePrimaryGutterScrollSync() {
    primaryGutterScrollSync.schedule();
  }

  function syncSecondaryGutterScrollNow() {
    secondaryGutterScrollSync.syncNow();
  }

  function scheduleSecondaryGutterScrollSync() {
    secondaryGutterScrollSync.schedule();
  }

  function onPrimaryGutterReconcile(_editor, rows) {
    if (editorEl && editorEl.__sykiVirtualEditor) {
      editorEl.__sykiVirtualEditor.invalidateMetrics();
      updateResultAccent(lineNumbersEl, editorEl, rows);
      return;
    }
    const lines = rows ? rows.length : (countNewlines(editorEl.value) + 1);
    cachedLineCount = lines;
    const gutterChanged = renderLineGutter(lineNumbersEl, lines, rows);
    updateResultAccent(lineNumbersEl, editorEl, rows);
    if (gutterChanged || cachedPrimaryScrollTop !== lastSyncedPrimaryGutterScrollTop) {
      schedulePrimaryGutterScrollSync();
    }
  }

  // Ultra-Fast Zero-HTML Line Numbers
  function updateLineNumbers() {
    // Every place that sets the note's text itself (tab switch, replace, LLM merge...) passes through
    // here, so this is where the link underlines are told the text may have changed (a no-op unless
    // the note has links; the work happens once typing pauses).
    if (window.FileAnchor?.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
    if (window.LineGutter?.onReconcile) window.LineGutter.onReconcile(editorEl, onPrimaryGutterReconcile);
    if (editorEl && editorEl.__sykiVirtualEditor) {
      const ve = editorEl.__sykiVirtualEditor;
      cachedLineCount = ve.buffer.getLineCount();
      const vp = ve.getViewportState();
      if (vp && vp.bufferVersion === ve.buffer.version && !ve._dirty && !ve._dirtyRows) {
        renderVirtualLineGutter(lineNumbersEl, vp);
      } else {
        ve.scheduleRender();
      }
      updateResultAccent(lineNumbersEl, editorEl, (vp && vp.rows) || ve._rows || null);
      return;
    }
    const wasReset = cachedLineCount === 0;
    const ve = editorEl && editorEl.__sykiVirtualEditor;
    const cachedLayout = ve ? ve.getCachedRows() : null;
    const rows = cachedLayout ? cachedLayout.rows : lineRowsOf(editorEl);
    const unwrappedLines = (!rows && !cachedLayout && window.LineGutter && window.LineGutter.unwrappedLineCount)
      ? window.LineGutter.unwrappedLineCount(editorEl)
      : 0;
    const lines = rows
      ? rows.length
      : (cachedLayout ? cachedLayout.lineCount : (unwrappedLines > 0 ? unwrappedLines : (ve ? ve.getLineCount() : (editorEl.value ? countNewlines(editorEl.value) + 1 : 1))));
    // Plain numbering only changes with the line count; a wrapped layout also changes when a line
    // wraps differently (typing, a resize, a zoom), so it is re-checked every time.
    let gutterChanged = false;
    if (rows || lines !== cachedLineCount || isGutterWrapped(lineNumbersEl)) {
      cachedLineCount = lines;
      gutterChanged = renderLineGutter(lineNumbersEl, lines, rows);
    }
    updateResultAccent(lineNumbersEl, editorEl, rows);
    if (gutterChanged || wasReset || cachedPrimaryScrollTop !== lastSyncedPrimaryGutterScrollTop) {
      schedulePrimaryGutterScrollSync();
    }
  }

  // Screen rows per logical line, or null while nothing wraps (see line_gutter.js).
  function lineRowsOf(editor) {
    if (!editor || !editor.value) return null;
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
    if (el === lineNumbersEl && editorEl && editorEl.__sykiVirtualEditor) {
      return editorEl.__sykiVirtualEditor._lineHeight || NaN;
    }
    if (el === secondaryLineNumbers && editorSecondary && editorSecondary.__sykiVirtualEditor) {
      return editorSecondary.__sykiVirtualEditor._lineHeight || NaN;
    }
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
    const ve = editor.__sykiVirtualEditor;
    if (ve && st && !st.overlay && st.lastEmptySyntaxVersion === ve._syntaxVersion) return;
    if (!ve && st && !st.overlay && st.lastEmptyText === editor.value) return;
    const cb = ve && st && st.cb;
    let blocks;
    if (cb && cb.ve === ve && cb.sv === ve._syntaxVersion && cb.lv === ve._lineStructureVersion) {
      blocks = cb.b;
    } else {
      const text = editor.value;
      blocks = RB.findResultBlocks(text);
      if (blocks.length === 0) {
        if (st && st.overlay) {
          if (st.overlay.parentNode === el) el.removeChild(st.overlay);
          st.overlay = null;
          st.sig = '';
        }
        if (!st) resultAccents.set(el, (st = { overlay: null, sig: '' }));
        st.lastEmptyText = ve ? null : text;
        st.lastEmptySyntaxVersion = ve ? ve._syntaxVersion : -1;
        st.cb = null;
        return;
      }
      if (!st) resultAccents.set(el, (st = { overlay: null, sig: '' }));
      st.lastEmptyText = null;
      st.lastEmptySyntaxVersion = -1;
      st.cb = ve ? { ve, sv: ve._syntaxVersion, lv: ve._lineStructureVersion, b: blocks } : null;
    }
    // A gutter that is not on screen cannot be measured; it is drawn when it comes back (every path that shows it
    // refreshes the numbers).
    if (!(el.clientWidth > 0)) return;
    let cachedPitch = st ? st.pitch : NaN;
    let cachedFontSize = st ? st.fontSize : 0;
    let cachedPadTop = st ? st.padTop : 0;
    const fs = (el.style && el.style.fontSize) || '';
    const fontKey = ve
      ? `${fs}|${ve._lineHeight || 0}`
      : `${fs}|${(lineGutters.get(el) || {}).lines || 0}|${rows ? rows.length : 0}`;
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

  function countNewlinesRange(text, from, to) {
    let count = 0;
    for (let i = text.indexOf('\n', from); i !== -1 && i < to; i = text.indexOf('\n', i + 1)) count++;
    return count;
  }

  let lastStatCursorStr = null;
  let lastStatCharsStr = null;
  let lastStatSelStr = null;
  let lastStatSelHidden = true;
  let lastStatEncStr = null;
  let lastLineCountText = null;
  let lastLineCountStart = 0;
  let lastLineCountVal = 0;

  function noteStatusLineEdit(nextText, editFrom) {
    if (lastLineCountText !== null && typeof editFrom === 'number' && editFrom >= lastLineCountStart) {
      lastLineCountText = nextText;
    } else {
      lastLineCountText = null;
    }
  }

  function updateStatusBar() {
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!editor) return;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const ve = editor.__sykiVirtualEditor;

    let lineNum;
    let colNum;
    let charCount;
    let selCharCount = 0;
    const selLength = Math.abs(end - start);

    if (ve) {
      const lc = ve.offsetToLineCol(start);
      lineNum = lc.line + 1;
      colNum = lc.col + 1;
      charCount = ve.getCharCount();
      if (selLength > 0) {
        selCharCount = countChars(ve.slice(Math.min(start, end), Math.max(start, end)));
      }
    } else {
      const text = editor.value;
      // Ln/Col incrementally when text is unchanged or edited strictly after lastLineCountStart.
      let nlCount;
      if (lastLineCountText === text) {
        if (start === lastLineCountStart) {
          nlCount = lastLineCountVal;
        } else if (start > lastLineCountStart) {
          nlCount = lastLineCountVal + countNewlinesRange(text, lastLineCountStart, start);
        } else {
          nlCount = lastLineCountVal - countNewlinesRange(text, start, lastLineCountStart);
        }
      } else {
        nlCount = countNewlines(text, start);
      }
      lastLineCountText = text;
      lastLineCountStart = start;
      lastLineCountVal = nlCount;
      lineNum = 1 + nlCount;
      // NB: lastIndexOf clamps a negative fromIndex to 0, so start === 0 must be
      // special-cased or a leading "\n" would report Col 0.
      const lastNewline = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
      colNum = start - lastNewline;

      if (text !== lastStatusText) {
        const prevLen = lastStatusText !== null ? lastStatusText.length : -1;
        const delta = prevLen > 0 ? text.length - prevLen : 0;
        if (
          prevLen > 0 &&
          lastStatusCharCount === prevLen &&
          delta > 0 && delta <= 64 &&
          start >= delta &&
          (delta === 1
            ? (text.charCodeAt(start - 1) & 0xF800) !== 0xD800
            : !/[\uD800-\uDFFF]/.test(text.slice(start - delta, start)))
        ) {
          lastStatusCharCount += delta;
        } else {
          lastStatusCharCount = countChars(text);
        }
        lastStatusText = text;
      }
      charCount = lastStatusCharCount;
      if (selLength > 0) {
        selCharCount = countChars(text.substring(Math.min(start, end), Math.max(start, end)));
      }
    }

    const curStr = t('lineCol', { line: lineNum, col: colNum });
    if (lastStatCursorStr !== curStr) {
      lastStatCursorStr = curStr;
      statCursor.textContent = curStr;
    }
    const charStr = t('charCount', { count: charCount });
    if (lastStatCharsStr !== charStr) {
      lastStatCharsStr = charStr;
      statChars.textContent = charStr;
    }

    if (selLength > 0) {
      const selStr = t('selectionCount', { count: selCharCount });
      if (lastStatSelStr !== selStr) {
        lastStatSelStr = selStr;
        statSelection.textContent = selStr;
      }
      if (lastStatSelHidden) {
        lastStatSelHidden = false;
        statSelection.classList.remove('hidden');
      }
    } else if (!lastStatSelHidden) {
      lastStatSelHidden = true;
      statSelection.classList.add('hidden');
    }

    if (curTab && statEncoding) {
      const enc = curTab.encoding || 'UTF-8';
      if (lastStatEncStr !== enc) {
        lastStatEncStr = enc;
        statEncoding.textContent = enc;
      }
    }
  }

  // Four view modes (js/view_layout.js): syncs <body data-view="page|pair|side|preview"> and attaches desk wheel listener only while hovered.
  let currentView = 'page';
  let deskWatch = false; // the pointer is watched (a display with a desk is on screen)
  let deskWheelOn = false; // the wheel listener is on (the pointer is over the desk)
  function applyViewMode() {
    const view = window.ViewLayout ? window.ViewLayout.viewOf({ isPreviewMode, isSplitMode, secondaryViewMode }) : 'page';
    if (view === currentView) return view;
    currentView = view;
    if (document.body && document.body.dataset) document.body.dataset.view = view;
    watchDesk(view === 'side' || view === 'preview');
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

  let previewPaneTabId = null;

  function clearHiddenPreviewPane(pane) {
    if (!pane) return;
    pane._mermaidRenderGen = (pane._mermaidRenderGen || 0) + 1;
    if (typeof window !== 'undefined' && window.PreviewIncremental) {
      if (typeof window.PreviewIncremental.resetPaneState === 'function') {
        window.PreviewIncremental.resetPaneState(pane);
      } else if (typeof window.PreviewIncremental.cancelPendingMount === 'function') {
        window.PreviewIncremental.cancelPendingMount(pane);
      }
    }
    pane.innerHTML = '';
    if (pane === previewPane) previewPaneTabId = null;
  }

  function flushPreviewMountIfPending(pane) {
    if (pane && typeof window !== 'undefined' && typeof window.PreviewIncremental?.flushPendingMount === 'function') {
      return window.PreviewIncremental.flushPendingMount(pane);
    }
    return null;
  }

  // 1-Screen Toggle: Editor ⇄ Preview
  async function togglePreview() {
    clearGhostText();
    clearPreviewFindHighlights();
    if (isSplitMode) {
      closeSecondaryPane();
    }

    isPreviewMode = !isPreviewMode;
    if (isPreviewMode) {
      if (typeof ensureDeferredBootCss === 'function') await ensureDeferredBootCss();
      const activeTab = getActiveTab();
      if (activeTab) activeTab.content = editorEl.value;
      const isTable = isTableDocument(activeTab && (activeTab.path || activeTab.title));
      const canReusePreview = !!(
        activeTab &&
        !isTable &&
        previewPaneTabId === activeTab.id &&
        !previewPane.classList.contains('html-mode') &&
        !previewPane.classList.contains('table-mode') &&
        previewPane.childNodes.length > 0 &&
        typeof window.PreviewIncremental?.isPaneReusable === 'function' &&
        window.PreviewIncremental.isPaneReusable(previewPane)
      );

      if (!canReusePreview) {
        if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(previewPane);
        previewPaneTabId = null;
        if (!mdInstance || isTable) {
          previewPane.innerHTML = `<div style="color:var(--text-dim); padding:20px;">${t('rendererLoading')}</div>`;
        }
      }
      editorPane.classList.add('hidden');
      previewPane.classList.remove('hidden');
      if (btnTogglePreview) {
        btnTogglePreview.classList.add('active');
        btnTogglePreview.title = typeof formatTogglePreviewTitle === 'function' ? formatTogglePreviewTitle() : t('edit');
      }
      syncStripMode(); // the preview alone has no strip
      applyViewMode();

      hideCursorAura(true);
      if (!isTable) {
        await ensureRendererLibraries();
      }
      await renderPreview();
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        if (replaceRow) replaceRow.classList.add('hidden');
        if (btnToggleReplace) btnToggleReplace.textContent = '▶';
        syncReplaceRowExpanded();
        syncFindScopeIndicator();
        if (isPreviewFindActive() && findInput && findInput.value) {
          searchMatches();
        }
      } else {
        syncFindScopeIndicator();
      }
    } else {
      flushActiveImageDrawings(previewPane);
      const hasPending = !!(typeof window.PreviewIncremental?.hasPendingMount === 'function' && window.PreviewIncremental.hasPendingMount(previewPane));
      const isSpecialMode = previewPane.classList.contains('html-mode') || previewPane.classList.contains('table-mode');
      if (hasPending || isSpecialMode) {
        clearHiddenPreviewPane(previewPane);
      } else {
        const activeTab = getActiveTab();
        previewPaneTabId = activeTab ? activeTab.id : null;
      }
      previewPane.classList.add('hidden');
      editorPane.classList.remove('hidden');
      if (btnTogglePreview) {
        btnTogglePreview.classList.remove('active');
        btnTogglePreview.title = typeof formatTogglePreviewTitle === 'function' ? formatTogglePreviewTitle() : t('togglePreviewTitle');
      }
      syncStripMode();
      applyViewMode();
      syncFindScopeIndicator();
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        searchMatches();
      }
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
  function isSplitStacked() {
    if (!isSplitMode || !workspaceEl) return false;
    if (window.getComputedStyle) {
      const dir = window.getComputedStyle(workspaceEl).flexDirection;
      if (dir === 'column' || dir === 'column-reverse') return true;
      if (dir === 'row' || dir === 'row-reverse') return false;
    }
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    return vw > 0 && vw <= 480;
  }

  function syncSplitOrientation() {
    if (!paneResizer || typeof paneResizer.setAttribute !== 'function') return;
    paneResizer.setAttribute('aria-orientation', isSplitStacked() ? 'horizontal' : 'vertical');
  }

  function applySplitRatio() {
    if (!isSplitMode) return;
    const VL = window.ViewLayout;
    editorPane.style.flex = VL ? `0 0 ${VL.basisOf(splitRatio, '--split-w')}` : `0 0 ${(splitRatio * 100).toFixed(2)}%`;
    if (secondaryPane) secondaryPane.style.flex = `1 1 0`;
    if (VL && paneResizer && typeof paneResizer.setAttribute === 'function') paneResizer.setAttribute('aria-valuenow', String(VL.percentOf(splitRatio)));
    syncSplitOrientation();
    invalidateCharPixelMirrors();
    if (typeof syncSecondaryPaneCompact === 'function') syncSecondaryPaneCompact();
  }

  // The divider is a separator the keyboard can move: F6 reaches it (the editors keep Tab for indenting; the round of chromeOverlay stops
  // here); the arrows move it two points (Shift: ten), Home and End to the ends, Enter back to half and half (the double click's job).
  // The mouse works as it always did.
  function initPaneResizer() {
    if (!paneResizer) return;
    const VL = window.ViewLayout;

    let isResizing = false;
    let startPos = 0;
    let startPaneSize = 0;

    paneResizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const stacked = isSplitStacked();
      isResizing = true;
      startPos = stacked ? e.clientY : e.clientX;
      startPaneSize = stacked ? editorPane.getBoundingClientRect().height : editorPane.getBoundingClientRect().width;

      paneResizer.classList.add('resizing');
      document.body.style.cursor = stacked ? 'row-resize' : 'col-resize';
      document.body.style.userSelect = 'none';
      try { paneResizer.setPointerCapture(e.pointerId); } catch (_) {}

      const onPointerMove = (moveEv) => {
        if (!isResizing) return;
        const wsStyle = window.getComputedStyle ? window.getComputedStyle(workspaceEl) : null;
        const wsRect = workspaceEl.getBoundingClientRect();
        const pad = stacked
          ? (wsStyle ? ((parseFloat(wsStyle.paddingTop) || 0) + (parseFloat(wsStyle.paddingBottom) || 0)) : 0)
          : (wsStyle ? (parseFloat(wsStyle.paddingRight) || 0) : 0);
        const totalSize = (stacked ? wsRect.height : wsRect.width) - pad;
        if (totalSize <= 0) return;

        // the room to share is the window minus the divider (24px in a pair of pages), clamped to 15..85%
        const resizerRect = paneResizer.getBoundingClientRect();
        const dividerSize = stacked ? resizerRect.height : resizerRect.width;
        const delta = (stacked ? moveEv.clientY : moveEv.clientX) - startPos;
        const ratio = VL
          ? VL.ratioAfterDrag(startPaneSize, delta, totalSize, dividerSize)
          : Math.max(0.15, Math.min(0.85, (startPaneSize + delta) / totalSize));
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
      const next = VL.ratioAfterKey(splitRatio, e.key, e.shiftKey, isSplitStacked());
      if (next === null) return;
      e.preventDefault();
      e.stopPropagation();
      splitRatio = next;
      applySplitRatio();
    });
  }

  let secondaryPaneBound = false;
  let secondaryPaneSeq = 0;
  let startSecondaryPrint = null;
  let gutterResizeObserver = null;

  function bindSecondaryPaneOnce() {
    if (secondaryPaneBound) return;
    const g = (id) => document.getElementById(id);
    const sp = g('secondary-pane');
    if (!sp) return;
    secondaryPaneBound = true;
    secondaryPane = sp;
    secondaryPaneHeader = g('secondary-pane-header');
    secondaryPaneTitle = g('secondary-pane-title');
    btnSecondarySync = g('btn-secondary-sync');
    btnSecondaryMode = g('btn-secondary-mode');
    btnSecondaryAgent = g('btn-secondary-agent');
    btnSecondaryPrint = g('btn-secondary-print');
    btnSecondaryOverflow = g('btn-secondary-overflow');
    btnSecondaryClose = g('btn-secondary-close');
    secondaryEditorPane = g('secondary-editor-pane');
    secondaryLineNumbers = g('secondary-line-numbers');
    const rawSec = g('editor-secondary');
    editorSecondary = (rawSec && window.VirtualEditor && typeof window.VirtualEditor.mount === 'function')
      ? window.VirtualEditor.mount(rawSec)
      : rawSec;
    secondaryPreviewPane = g('secondary-preview-pane');
    secondaryAgentPane = g('secondary-agent-pane');

    if (typeof bindSecondaryPreviewListeners === 'function') bindSecondaryPreviewListeners();
    if (typeof bindSecondaryEditorListeners === 'function') bindSecondaryEditorListeners();
    if (typeof bindSecondaryVirtualGutter === 'function') bindSecondaryVirtualGutter();
    if (typeof bindSecondaryHeaderListeners === 'function') bindSecondaryHeaderListeners();
    if (typeof bindSecondaryOverflowAndResize === 'function') bindSecondaryOverflowAndResize();
    if (typeof bindLayoutContainerScrollGuards === 'function') bindLayoutContainerScrollGuards(true);
    if (typeof applyFontSize === 'function' && typeof currentFontSize === 'number') {
      applyFontSize(currentFontSize, false);
    }
    if (gutterResizeObserver && editorSecondary) {
      gutterResizeObserver.observe(editorSecondary);
    }
    if (typeof window.A11y?.syncEditorExitHint === 'function') {
      window.A11y.syncEditorExitHint(document);
    }
    if (window.SykiFeatureRegistry) window.SykiFeatureRegistry.emitPaneMount({ paneId: 'secondary', paneEl: secondaryPane, editorEl: editorSecondary, previewEl: secondaryPreviewPane, agentEl: secondaryAgentPane });
  }

  async function ensureSecondaryPaneHydrated() {
    if (secondaryPaneBound && secondaryPane) return secondaryPane;
    await ensureModalHydrated('secondary-pane', 'partials/secondary-pane.html', bindSecondaryPaneOnce, {
      container: 'workspace',
      insertAfter: 'pane-resizer'
    });
    return secondaryPane;
  }

  function activateSecondarySplitPane(mode, opts) {
    const o = opts || {};
    if (o.tabId !== undefined) secondaryTabId = o.tabId;
    secondaryViewMode = mode;
    isSplitMode = true;
    if (o.syncScroll) syncScrollEnabled = true;

    workspaceEl.classList.add('split-mode');
    secondaryPane.classList.remove('hidden');
    paneResizer.classList.remove('hidden');
    if (btnToggleSplit) btnToggleSplit.classList.toggle('active', mode !== 'agent');

    if (mode !== 'editor') {
      if (typeof secondaryEditorPane !== 'undefined' && secondaryEditorPane && secondaryEditorPane.classList) {
        secondaryEditorPane.classList.add('hidden');
      }
      if (typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane && secondaryPreviewPane.classList) {
        secondaryPreviewPane.classList.toggle('hidden', mode !== 'preview');
      }
      if (typeof secondaryAgentPane !== 'undefined' && secondaryAgentPane && secondaryAgentPane.classList) {
        secondaryAgentPane.classList.toggle('hidden', mode !== 'agent');
      }
    }

    exitPrimaryPreviewForSplit();
  }

  // Open / Switch Split Editor (Right Pane)
  async function openSplitEditor(tabId, opts) {
    const seq = await prepareSecondaryPane();
    if (!seq) return;
    const o = opts || {};
    let targetTabId = tabId;
    if (!targetTabId) {
      if (tabs.length > 1) {
        const otherTab = tabs.find(t => t.id !== activeTabId);
        targetTabId = otherTab ? otherTab.id : activeTabId;
      } else {
        targetTabId = activeTabId;
      }
    }

    activateSecondarySplitPane('editor', { tabId: targetTabId });

    const targetActivePane = (o.activePane === 'primary' || o.activePane === 'secondary')
      ? o.activePane
      : 'secondary';
    activePane = targetActivePane;
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    if (targetActivePane === 'secondary') {
      if (editorSecondary && typeof editorSecondary.focus === 'function') editorSecondary.focus();
    } else if (editorEl && typeof editorEl.focus === 'function') {
      editorEl.focus();
    }
    saveSessionDebounced();
  }

  async function prepareSecondaryPane() {
    const seq = ++secondaryPaneSeq;
    clearGhostText();
    await ensureSecondaryPaneHydrated();
    if (seq !== secondaryPaneSeq || !secondaryPane) return 0;
    if (isSplitMode && secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor' && !prevSecTab.needsDiskHydration && !prevSecTab.needsBackendHydration) {
        prevSecTab.content = editorSecondary.value;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }
    return seq;
  }

  // Open Preview to the Side (Right Pane) with Smart Sync Scroll
  async function openPreviewToSide(tabId, opts) {
    if (typeof ensureDeferredBootCss === 'function') await ensureDeferredBootCss();
    const seq = await prepareSecondaryPane();
    if (!seq) return;
    const o = opts || {};
    const targetTabId = tabId || activeTabId;
    activateSecondarySplitPane('preview', { tabId: targetTabId, syncScroll: true });

    await ensureRendererLibraries();
    if (seq !== secondaryPaneSeq) return;
    const targetActivePane = (o.activePane === 'primary' || o.activePane === 'secondary')
      ? o.activePane
      : 'primary';
    activePane = targetActivePane;
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    if (targetActivePane === 'primary') {
      if (editorEl && typeof editorEl.focus === 'function') editorEl.focus();
    } else {
      if (typeof document !== 'undefined' && isEditorFocused(editorEl) && editorEl && typeof editorEl.blur === 'function') {
        editorEl.blur();
      }
      if (secondaryPreviewPane && typeof secondaryPreviewPane.focus === 'function') {
        secondaryPreviewPane.focus();
      }
    }
    saveSessionDebounced();
  }

  function closeSecondaryPane() {
    secondaryPaneSeq++;
    if (secondaryTabId) {
      const secTab = getTab(secondaryTabId);
      if (secTab && editorSecondary && secondaryViewMode === 'editor') {
        secTab.content = editorSecondary.value;
        secTab.cursorPos = editorSecondary.selectionStart;
      }
    }
    isSplitMode = false;
    workspaceEl.classList.remove('split-mode');
    if (secondaryPane) secondaryPane.classList.add('hidden');
    paneResizer.classList.add('hidden');
    editorPane.style.flex = '';
    if (secondaryPreviewPane) {
      flushActiveImageDrawings(secondaryPreviewPane);
      secondaryPreviewPane._mermaidRenderGen = (secondaryPreviewPane._mermaidRenderGen || 0) + 1;
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(secondaryPreviewPane);
      secondaryPreviewPane.innerHTML = '';
    }
    closeAgentMermaidOverlay({ restoreFocus: false });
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
      showMessage,
      copyTextToClipboard,
      shouldPassKeyToHost: (e) => {
        if (!e) return false;
        const isCtrl = !!(e.ctrlKey || e.metaKey);
        const keyLower = String(e.key || '').toLowerCase();
        if (isCtrl && e.altKey && !e.shiftKey && (e.code === 'KeyT' || keyLower === 't')) return true;
        if (isCtrl && !e.altKey && !e.shiftKey && (e.key === '1' || e.code === 'Digit1')) return true;
        return Boolean(matchFocusChromeShortcut(e));
      },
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

  function syncAgentRunningBadge() {
    const has = !!(agentController && agentController.hasRunningSession());
    if (btnAgentSide) btnAgentSide.classList.toggle('has-running', has);
  }

  async function openAgentPane(opts) {
    if (typeof ensureDeferredBootCss === 'function') await ensureDeferredBootCss();
    const seq = await prepareSecondaryPane();
    if (!seq) return;
    const o = opts || {};
    activateSecondarySplitPane('agent');

    activePane = o.preserveFocus ? 'primary' : 'secondary';
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    updateStatusBar();

    await ensureFeature('terminal');
    if (seq !== secondaryPaneSeq) return;
    ensureAgentBridge();
    const ctrl = ensureAgentController();
    if (ctrl && secondaryAgentPane) {
      await ctrl.openPane(secondaryAgentPane, {
        preserveFocus: !!o.preserveFocus,
        skipLauncher: !!o.skipLauncher,
        pendingPrompt: typeof o.pendingPrompt === 'string' ? o.pendingPrompt : ''
      });
      if (seq !== secondaryPaneSeq) return;
    }
  }

  async function toggleAgentPane() {
    if (isSplitMode && secondaryViewMode === 'agent') {
      closeSecondaryPane();
    } else {
      await openAgentPane();
    }
  }

  let agentMermaidOverlayOpener = null;
  let agentMermaidOverlayTitleSeq = 0;

  function closeAgentMermaidOverlay(opts) {
    const o = opts || {};
    const shouldRestoreFocus = o.restoreFocus !== false;
    const overlay = secondaryAgentPane && typeof secondaryAgentPane.querySelector === 'function'
      ? secondaryAgentPane.querySelector('.agent-mermaid-overlay')
      : null;
    if (!overlay) {
      agentMermaidOverlayOpener = null;
      return false;
    }
    const opener = agentMermaidOverlayOpener;
    agentMermaidOverlayOpener = null;
    clearMermaidFocusIfPending(secondaryAgentPane, null, 0);
    if (overlay.parentElement) {
      overlay.parentElement.removeChild(overlay);
    }
    if (typeof window.A11y?.unregisterDialog === 'function') {
      window.A11y.unregisterDialog(overlay, { doc: document, restoreFocus: shouldRestoreFocus });
    } else if (shouldRestoreFocus) {
      const canFocus = (el) => {
        if (!el || el === document.body || el.disabled || typeof el.focus !== 'function') return false;
        if (el.isConnected === false) return false;
        if (el.classList && el.classList.contains('hidden')) return false;
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
        if (typeof el.getBoundingClientRect === 'function') {
          const r = el.getBoundingClientRect();
          if (!r || r.width <= 0 || r.height <= 0) return false;
        }
        return true;
      };
      const fallbackBtn = document.getElementById('btn-pty-mermaid-preview');
      const target = canFocus(opener)
        ? opener
        : (canFocus(fallbackBtn) ? fallbackBtn : editorEl);
      if (target && typeof target.focus === 'function') target.focus();
    }
    return true;
  }

  async function showAgentMermaidOverlay() {
    const ctrl = ensureAgentController();
    if (!ctrl || !secondaryAgentPane) return;
    const blocks = typeof ctrl.getLatestMermaids === 'function'
      ? ctrl.getLatestMermaids()
      : (ctrl.getLatestMermaid() ? [ctrl.getLatestMermaid()] : []);
    if (blocks.length === 0) {
      clearMermaidFocusIfPending(secondaryAgentPane, null, 0);
      if (typeof showMessage === 'function') {
        showMessage(t('agentNoMermaidFound', 'No Mermaid block found in recent terminal output'), 3500);
      }
      return;
    }
    const existingBeforeLoad = secondaryAgentPane.querySelector('.agent-mermaid-overlay');
    const activeBeforeOpen = document.activeElement;
    const opener = existingBeforeLoad
      ? (agentMermaidOverlayOpener || document.getElementById('btn-pty-mermaid-preview'))
      : ((activeBeforeOpen && activeBeforeOpen !== document.body && !(activeBeforeOpen.closest && activeBeforeOpen.closest('.agent-mermaid-overlay')))
        ? activeBeforeOpen
        : document.getElementById('btn-pty-mermaid-preview'));
    let agentFocusRestoreSeq = 0;
    if (pendingMermaidFocusRestore && pendingMermaidFocusRestore.pane === secondaryAgentPane) {
      if (pendingMermaidFocusRestore.bound || pendingMermaidFocusRestore.cardIndex >= blocks.length) {
        pendingMermaidFocusRestore = null;
      } else {
        pendingMermaidFocusRestore.bound = true;
        agentFocusRestoreSeq = pendingMermaidFocusRestore.seq;
      }
    }
    await ensureMermaidLibraries();
    const prev = secondaryAgentPane.querySelector('.agent-mermaid-overlay');
    if (prev) {
      if (prev.parentElement) prev.parentElement.removeChild(prev);
      if (typeof window.A11y?.unregisterDialog === 'function') {
        window.A11y.unregisterDialog(prev, { doc: document, restoreFocus: false });
      }
    }
    agentMermaidOverlayOpener = opener || null;

    const titleId = `agent-mermaid-overlay-title-${++agentMermaidOverlayTitleSeq}`;
    const overlay = document.createElement('div');
    overlay.className = 'agent-mermaid-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('data-a11y-dialog', 'true');
    overlay.setAttribute('aria-labelledby', titleId);

    const bar = document.createElement('div');
    bar.className = 'agent-mermaid-bar';
    const label = document.createElement('span');
    label.id = titleId;
    label.textContent = blocks.length > 1
      ? t('agentMermaidOverlayTitleMulti', { count: blocks.length })
      : t('agentMermaidOverlayTitle', 'Mermaid Preview');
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
      closeAgentMermaidOverlay({ restoreFocus: true });
    };
    actions.appendChild(insertBtn);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'agent-launcher-btn';
    const closeLabel = t('agentMermaidCloseBtn', 'Close Mermaid preview');
    closeBtn.setAttribute('aria-label', closeLabel);
    closeBtn.setAttribute('title', closeLabel);
    closeBtn.textContent = '×';
    closeBtn.onclick = () => {
      closeAgentMermaidOverlay({ restoreFocus: true });
    };
    actions.appendChild(closeBtn);
    bar.appendChild(actions);
    overlay.appendChild(bar);

    const body = document.createElement('div');
    body.className = 'agent-mermaid-body markdown-body' + (blocks.length > 1 ? ' multi' : '');
    if (typeof window !== 'undefined' && typeof window.A11y?.makeScrollableRegion === 'function') {
      window.A11y.makeScrollableRegion(body, t('agentMermaidBodyLabel', 'Mermaid diagram preview'));
    }
    overlay.appendChild(body);
    secondaryAgentPane.appendChild(overlay);

    if (typeof window.A11y?.registerDialog === 'function') {
      window.A11y.registerDialog(overlay, {
        doc: document,
        opener: agentMermaidOverlayOpener,
        fallbackFocus: () => document.getElementById('btn-pty-mermaid-preview'),
        initialFocus: insertBtn,
        skipInitialFocus: agentFocusRestoreSeq > 0
      });
    } else if (agentFocusRestoreSeq === 0 && typeof insertBtn.focus === 'function') {
      insertBtn.focus();
    }

    const renderInto = async (targetEl, code, suffix) => {
      const pre = document.createElement('pre');
      pre.className = 'mermaid-card';
      targetEl.appendChild(pre);
      const id = 'agent-mmd-' + Date.now() + '-' + suffix;
      try {
        if (typeof window.mermaid?.render === 'function') {
          const tone = applyMermaidTone();
          let drawn = /^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(code) ? sanitizeMermaidSubgraphs(code) : code;
          if (typeof window.MermaidTone?.applyFlowDirection === 'function') {
            drawn = window.MermaidTone.applyFlowDirection(drawn, config.general && config.general.mermaidFlowDirection);
          }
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
          if (typeof window.MermaidTone?.decorate === 'function') {
            window.MermaidTone.decorate(pre, tone, t('mermaidStyleBtnTitle'), null, currentLook(), buildMermaidCardActions(pre, code));
          }
          restoreMermaidFocusIfPending(secondaryAgentPane, Number(suffix), pre, agentFocusRestoreSeq);
        } else {
          pre.textContent = code;
          clearMermaidFocusIfPending(secondaryAgentPane, Number(suffix), agentFocusRestoreSeq);
        }
      } catch (err) {
        removeMermaidLeftovers(id);
        clearMermaidFocusIfPending(secondaryAgentPane, Number(suffix), agentFocusRestoreSeq);
        if (err && err.sykiUnsupportedDiagram) {
          pre.innerHTML =
            '<div class="mermaid-error mermaid-unsupported" style="color:var(--text-muted);">' +
            '<div>' + escapeHtml(t('mermaidUnsupportedDiagram', { type: err.sykiUnsupportedDiagram })) + '</div>' +
            '<pre style="margin-top:6px;white-space:pre-wrap;"><code>' + escapeHtml(code) + '</code></pre>' +
            '</div>';
        } else {
          pre.innerHTML = '<div class="mermaid-error" style="color:var(--coral);">' + escapeHtml(t('mermaidError', 'Mermaid syntax error: ')) + escapeHtml(err && err.message ? err.message : String(err)) + '</div>';
        }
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
        if (typeof window !== 'undefined' && typeof window.A11y?.makeScrollableRegion === 'function') {
          window.A11y.makeScrollableRegion(svgWrap, t('agentMermaidCardRegionLabel', { index: i + 1 }));
        }
        card.appendChild(head);
        card.appendChild(svgWrap);
        body.appendChild(card);
        await renderInto(svgWrap, code, String(i));
      }
    }
    if (agentFocusRestoreSeq > 0 && overlay.isConnected !== false) {
      const activeAfter = document.activeElement;
      if (!activeAfter || activeAfter === document.body || activeAfter === document.documentElement || !(overlay.contains && overlay.contains(activeAfter))) {
        if (typeof insertBtn.focus === 'function') insertBtn.focus();
      }
    }
  }

  function syncSecondaryPrintButton() {
    if (!btnSecondaryPrint) return;
    const isHtmlMode = !!(secondaryPreviewPane && secondaryPreviewPane.classList.contains('html-mode'));
    btnSecondaryPrint.hidden = secondaryViewMode !== 'preview' || isHtmlMode;
  }

  function updateSecondaryPane() {
    if (!isSplitMode) return;

    if (secondaryViewMode === 'agent') {
      if (secondaryEditorPane) secondaryEditorPane.classList.add('hidden');
      if (secondaryPreviewPane) secondaryPreviewPane.classList.add('hidden');
      if (secondaryAgentPane) secondaryAgentPane.classList.remove('hidden');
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

    syncSecondaryPrintButton();
    let previewPromise = null;
    if (secondaryViewMode === 'preview') {
      secondaryEditorPane.classList.add('hidden');
      secondaryPreviewPane.classList.remove('hidden');
      if (btnSecondaryMode) {
        btnSecondaryMode.classList.add('active');
        btnSecondaryMode.title = t('edit');
      }
      if (btnSecondarySync) {
        btnSecondarySync.style.display = 'inline-flex';
        btnSecondarySync.classList.toggle('active', syncScrollEnabled);
      }
      previewPromise = renderSecondaryPreview();
    } else {
      secondaryPreviewPane.classList.add('hidden');
      secondaryEditorPane.classList.remove('hidden');
      if (btnSecondaryMode) {
        btnSecondaryMode.classList.remove('active');
        btnSecondaryMode.title = t('preview');
      }
      if (btnSecondarySync) {
        btnSecondarySync.style.display = 'none';
      }
      if (typeof syncTabContent === 'function') syncTabContent(secTab);
      editorSecondary.value = secTab.content || '';
      if (tabUndoHistory) tabUndoHistory.syncBaseline(secTab.id, secTab.content || '');
      cachedSecondaryLineCount = 0;
      updateSecondaryLineNumbers();
    }

    applySplitRatio();
    updatePaneFocusClasses();
    return previewPromise;
  }

  function onSecondaryGutterReconcile(_editor, rows) {
    if (!isSplitMode || secondaryViewMode !== 'editor' || !editorSecondary || !secondaryLineNumbers) return;
    if (editorSecondary.__sykiVirtualEditor) {
      editorSecondary.__sykiVirtualEditor.invalidateMetrics();
      updateResultAccent(secondaryLineNumbers, editorSecondary, rows);
      return;
    }
    const lines = rows ? rows.length : (countNewlines(editorSecondary.value) + 1);
    cachedSecondaryLineCount = lines;
    const gutterChanged = renderLineGutter(secondaryLineNumbers, lines, rows);
    updateResultAccent(secondaryLineNumbers, editorSecondary, rows);
    if (gutterChanged || cachedSecondaryScrollTop !== lastSyncedSecondaryGutterScrollTop) {
      scheduleSecondaryGutterScrollSync();
    }
  }

  function updateSecondaryLineNumbers() {
    if (!isSplitMode || secondaryViewMode !== 'editor' || !editorSecondary || !secondaryLineNumbers) return;
    if (window.FileAnchor?.scheduleMarks) window.FileAnchor.scheduleMarks(editorSecondary);
    if (window.LineGutter?.onReconcile) window.LineGutter.onReconcile(editorSecondary, onSecondaryGutterReconcile);
    if (editorSecondary.__sykiVirtualEditor) {
      const ve = editorSecondary.__sykiVirtualEditor;
      cachedSecondaryLineCount = ve.buffer.getLineCount();
      const vp = ve.getViewportState();
      if (vp && vp.bufferVersion === ve.buffer.version && !ve._dirty && !ve._dirtyRows) {
        renderVirtualLineGutter(secondaryLineNumbers, vp);
      } else {
        ve.scheduleRender();
      }
      updateResultAccent(secondaryLineNumbers, editorSecondary, (vp && vp.rows) || ve._rows || null);
      return;
    }
    const wasReset = cachedSecondaryLineCount === 0;
    const ve = editorSecondary && editorSecondary.__sykiVirtualEditor;
    const cachedLayout = ve ? ve.getCachedRows() : null;
    const rows = cachedLayout ? cachedLayout.rows : lineRowsOf(editorSecondary);
    const lines = rows
      ? rows.length
      : (cachedLayout ? cachedLayout.lineCount : (ve ? ve.getLineCount() : (editorSecondary.value ? countNewlines(editorSecondary.value) + 1 : 1)));
    let gutterChanged = false;
    if (rows || lines !== cachedSecondaryLineCount || isGutterWrapped(secondaryLineNumbers)) {
      cachedSecondaryLineCount = lines;
      gutterChanged = renderLineGutter(secondaryLineNumbers, lines, rows);
    }
    updateResultAccent(secondaryLineNumbers, editorSecondary, rows);
    if (gutterChanged || wasReset || cachedSecondaryScrollTop !== lastSyncedSecondaryGutterScrollTop) {
      scheduleSecondaryGutterScrollSync();
    }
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

  // HTML preview link clicks: allow only http(s) messages from our preview frames with transient user activation outside HTML_LINK_ACTIVATION_MS.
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
    document.querySelectorAll('.html-preview-frame').forEach((frame) => {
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
    if (window.backend?.openExternal) {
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
    if (targetPane === secondaryPreviewPane) syncSecondaryPrintButton();
    trackOwnInput(); // see openExternalFromHtmlPreview: a page that starts running now must not ride on the input that opened it
    let frame = targetPane.querySelector('.html-preview-frame');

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

    const frameId = (targetPane === secondaryPreviewPane || targetPane.id === 'secondary-preview-pane')
      ? 'html-preview-frame-secondary'
      : 'html-preview-frame-primary';
    const noteTitle = (tabObj && typeof tabObj.title === 'string') ? tabObj.title.trim() : '';
    const frameTitle = (typeof window.A11y?.buildHtmlPreviewTitle === 'function')
      ? window.A11y.buildHtmlPreviewTitle(noteTitle, document)
      : (noteTitle ? t('htmlPreviewFrameTitleWithNote', { title: noteTitle }) : t('htmlPreviewFrameTitle'));

    if (!frame) {
      targetPane.innerHTML = '';
      frame = document.createElement('iframe');
      frame.id = frameId;
      frame.className = 'html-preview-frame';
      frame.setAttribute('sandbox', 'allow-scripts allow-modals allow-forms');
      frame.style.width = '100%';
      frame.style.height = '100%';
      frame.style.border = 'none';
      frame.style.display = 'block';
      frame.style.background = 'var(--bg-html-page)';
      targetPane.appendChild(frame);
    } else {
      frame.id = frameId;
      frame.classList.add('html-preview-frame');
    }
    frame.dataset.noteTitle = noteTitle;
    frame.title = frameTitle;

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

  function flushActiveImageDrawings(root) {
    if (typeof window.ImageDraw?.flushActiveDrawings === 'function') {
      return window.ImageDraw.flushActiveDrawings(root);
    }
    return null;
  }

  function renderMarkdownContentTo(rawContent, targetPane, tabObj, opts) {
    if (!targetPane) return;
    flushActiveImageDrawings(targetPane);
    const text = rawContent || '';

    if (isHtmlDocument(text, (tabObj && (tabObj.path || tabObj.title)) || '')) {
      targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(targetPane);
      if (targetPane === previewPane) previewPaneTabId = null;
      const fencedPage = unwrapFencedHtmlDocument(text);
      renderHtmlPreviewTo(fencedPage !== null ? fencedPage : text, targetPane, tabObj);
      return;
    }

    targetPane.classList.remove('html-mode');
    targetPane.classList.remove('table-mode');
    if (targetPane === secondaryPreviewPane) syncSecondaryPrintButton();

    if (!mdInstance) {
      targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
      if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(targetPane);
      if (targetPane === previewPane) previewPaneTabId = null;
      targetPane.innerHTML = '<pre>' + escapeHtml(text) + '</pre>';
      if (typeof window.A11y?.enhancePreviewRoot === 'function') {
        window.A11y.enhancePreviewRoot(targetPane, document);
      }
      return;
    }

    if (targetPane === previewPane) {
      previewPaneTabId = tabObj ? tabObj.id : null;
    }

    let previewSlice = { text: text, truncated: false, shownChars: text.length, totalChars: text.length };
    if (!(opts && opts.full) && !(tabObj && tabObj._fullPreviewAllowed) && text.length > PREVIEW_RESPONSIVE_CHAR_LIMIT) {
      previewSlice = slicePreviewForResponsiveness(text, PREVIEW_RESPONSIVE_CHAR_LIMIT);
    }

    let rawText = stripPreviewOnlyMarkdown(previewSlice.text);

    const noteDir = (tabObj && tabObj.path) ? tabObj.path.replace(/[\\\/][^\\\/]+$/, '') : '';
    const baseDir = resolvePreviewBaseDir(tabObj);

    const batchState = {
      paneMermaidGen: targetPane._mermaidRenderGen || 0,
      mermaidCardOffset: 0
    };

    const enhanceRenderedBatch = (dirtyRoots, shouldDeduplicateHeadings, isFinalBatch) => {
      if ((targetPane._mermaidRenderGen || 0) !== batchState.paneMermaidGen) {
        return;
      }
      if (shouldDeduplicateHeadings && typeof window.PreviewMarkdown?.deduplicateHeadingIds === 'function') {
        window.PreviewMarkdown.deduplicateHeadingIds(targetPane);
      }
      if (!dirtyRoots || dirtyRoots.length === 0) {
        if (isFinalBatch && pendingMermaidFocusRestore && pendingMermaidFocusRestore.pane === targetPane && !pendingMermaidFocusRestore.bound) {
          pendingMermaidFocusRestore = null;
        }
        return;
      }

      const paneMermaidGen = batchState.paneMermaidGen;
      // Resolve local image paths, apply preview accessibility, and collect Mermaid blocks ONLY inside newly created/updated sections
      const mermaidJobs = [];
      const imageDrawRoots = [];
      for (let r = 0; r < dirtyRoots.length; r++) {
        const root = dirtyRoots[r];
        if (!root) continue;

        if (typeof window.A11y?.enhancePreviewRoot === 'function') {
          window.A11y.enhancePreviewRoot(root, document);
        }

        try {
          const imgs = root.querySelectorAll('img');
          if (imgs.length > 0) imageDrawRoots.push(root);
          imgs.forEach(img => {
            // preview_images.js: decodes the percent-escapes markdown-it puts in `src` (a space in
            // "Application Support", non-ASCII file names) so /api/image gets the real path.
            const fullPath = window.PreviewImages.resolveLocalImagePath(img.getAttribute('src'), noteDir);
            if (fullPath === null) return;
            // '' is a network path (//host/share/x.png): nothing is requested, the image just stays empty.
            if (fullPath === '') { img.removeAttribute('src'); return; }
            img.dataset.localImagePath = fullPath;
            if (noteDir) img.dataset.noteDir = noteDir;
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
            mermaidJobs.push({ block: block, root: root, sectionGen: sectionGen, cardIndex: batchState.mermaidCardOffset++ });
          });
        }
      }

      if (imageDrawRoots.length > 0) {
        ensureImageDrawLibrary().then(() => {
          if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen) return;
          if (!window.ImageDraw || typeof window.ImageDraw.enhancePreviewImages !== 'function') return;
          const drawHelpers = {
            t: t,
            noteDir: noteDir,
            loadImageDrawing: (p, dir) => (typeof window.backend?.loadImageDrawing === 'function')
              ? window.backend.loadImageDrawing(p, dir || noteDir || '')
              : Promise.resolve(null),
            saveImageDrawing: (p, j, dir) => (typeof window.backend?.saveImageDrawing === 'function')
              ? window.backend.saveImageDrawing(p, j, dir || noteDir || '')
              : Promise.resolve(false),
            copyCanvasToClipboard: writeCanvasPngToClipboard,
            showToast: (msg, ms, opts) => showMessage(msg, ms || 2500, opts)
          };
          for (let i = 0; i < imageDrawRoots.length; i++) {
            if (imageDrawRoots[i].isConnected) {
              window.ImageDraw.enhancePreviewImages(imageDrawRoots[i], drawHelpers);
            }
          }
        });
      }

      let paneFocusRestoreSeq = 0;
      if (pendingMermaidFocusRestore && pendingMermaidFocusRestore.pane === targetPane) {
        const targetIdx = pendingMermaidFocusRestore.cardIndex;
        const matchedInBatch = !pendingMermaidFocusRestore.bound && mermaidJobs.some((job) => job.cardIndex === targetIdx);
        if (matchedInBatch) {
          pendingMermaidFocusRestore.bound = true;
          paneFocusRestoreSeq = pendingMermaidFocusRestore.seq;
        } else if (isFinalBatch && !pendingMermaidFocusRestore.bound) {
          pendingMermaidFocusRestore = null;
        }
      }

      // Render Mermaid diagrams on demand (only for dirty sections)
      if (mermaidJobs.length > 0) {
        ensureMermaidLibraries().then(() => {
          if (!window.mermaid || (targetPane._mermaidRenderGen || 0) !== paneMermaidGen) {
            clearMermaidFocusIfPending(targetPane, null, paneFocusRestoreSeq);
            return;
          }
          const tone = applyMermaidTone();
          mermaidJobs.forEach(async (job) => {
            const { block, root, sectionGen, cardIndex } = job;
            if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen) {
              clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
              return;
            }
            const diagramCode = block.textContent;
            const container = block.parentElement;
            if (!container || !container.isConnected) {
              clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
              return;
            }
            container.dataset.mermaidSrc = diagramCode; // printing draws a dark-tone diagram again in the light tone (print_preview.js)
            const id = 'mermaid-svg-' + cardIndex + '-' + Date.now();
            try {
              let drawn = /^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(diagramCode) ? sanitizeMermaidSubgraphs(diagramCode) : diagramCode;
              if (typeof window.MermaidTone?.applyFlowDirection === 'function') {
                drawn = window.MermaidTone.applyFlowDirection(drawn, config.general && config.general.mermaidFlowDirection);
              }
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
                clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
                return;
              }
              container.dataset.mermaidSrc = drawn;
              container.innerHTML = svg;
              window.MermaidTone.decorate(container, tone, t('mermaidStyleBtnTitle'), null, currentLook(), buildMermaidCardActions(container, diagramCode));
              restoreMermaidFocusIfPending(targetPane, cardIndex, container, paneFocusRestoreSeq);
            } catch (err) {
              removeMermaidLeftovers(id);
              removeMermaidLeftovers(id + '-retry');
              clearMermaidFocusIfPending(targetPane, cardIndex, paneFocusRestoreSeq);
              if ((targetPane._mermaidRenderGen || 0) !== paneMermaidGen || root._mermaidSectionGen !== sectionGen || !container.isConnected) return;
              if (err && err.sykiUnsupportedDiagram) {
                container.innerHTML =
                  '<div class="mermaid-error mermaid-unsupported" style="color:var(--text-muted);">' +
                  '<div>' + escapeHtml(t('mermaidUnsupportedDiagram', { type: err.sykiUnsupportedDiagram })) + '</div>' +
                  '<pre style="margin-top:6px;white-space:pre-wrap;"><code>' + escapeHtml(diagramCode) + '</code></pre>' +
                  '</div>';
              } else {
                const hint = '例: subgraph id["名前"] のように引用符で囲むと描画できます。';
                container.innerHTML =
                  '<div class="mermaid-error" style="color:var(--coral);">' +
                  escapeHtml(t('mermaidError')) + escapeHtml(err.message) +
                  '<div style="margin-top:4px;font-size:12px;color:var(--text-muted);">' + escapeHtml(hint) + '</div>' +
                  '<pre style="margin-top:6px;white-space:pre-wrap;"><code>' + escapeHtml(diagramCode) + '</code></pre>' +
                  '</div>';
              }
            }
          });
        });
      }
    };

    // Render Markdown incrementally by section (caching unchanged sections and linkifying VS Code
    // paths on the HTML string before DOM insertion), keeping incremental patching active while
    // global definitions (footnotes / reference links) stay unchanged.
    let dirtyRoots;
    let isFullRender = false;
    let isRebuild = false;
    let shouldDeduplicateHeadings = false;
    let hasPendingChunks = false;
    if (typeof window.PreviewIncremental?.renderPane === 'function') {
      const result = window.PreviewIncremental.renderPane(targetPane, rawText, {
        mdInstance: mdInstance,
        baseDir: baseDir,
        noteDir: noteDir,
        sync: !!(opts && opts.sync),
        onBatch: (batchInfo) => {
          const batchDirty = batchInfo && batchInfo.dirtyElements ? batchInfo.dirtyElements : [];
          const batchHeadings = !!(batchInfo && batchInfo.headingsChanged);
          enhanceRenderedBatch(batchDirty, batchHeadings, !!(batchInfo && batchInfo.done));
          if (targetPane === secondaryPreviewPane) invalidateSecondaryScrollAnchors();
        }
      });
      dirtyRoots = result.dirtyElements;
      isFullRender = !!result.fullFallback;
      isRebuild = !!result.isRebuild;
      hasPendingChunks = !!result.pending;
      shouldDeduplicateHeadings = isFullRender
        ? dirtyRoots.length > 0
        : (typeof result.headingsChanged === 'boolean'
          ? result.headingsChanged
          : dirtyRoots.some((root) => root && typeof root.querySelector === 'function' && !!root.querySelector('h1, h2, h3, h4, h5, h6')));
    } else {
      const html = mdInstance.render(rawText);
      targetPane.innerHTML = html;
      linkifyVsCodePaths(targetPane, tabObj);
      dirtyRoots = [targetPane];
      isFullRender = true;
      isRebuild = true;
      shouldDeduplicateHeadings = true;
    }

    if (isFullRender || isRebuild) {
      targetPane._mermaidRenderGen = (targetPane._mermaidRenderGen || 0) + 1;
    }
    batchState.paneMermaidGen = targetPane._mermaidRenderGen || 0;

    enhanceRenderedBatch(dirtyRoots, shouldDeduplicateHeadings, !hasPendingChunks);
    if (targetPane === secondaryPreviewPane) invalidateSecondaryScrollAnchors();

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
    if (typeof window.MermaidTone?.sanitizeSource === 'function') {
      return window.MermaidTone.sanitizeSource(src);
    }
    return String(src || '');
  }

  let lastPrimaryPreviewRenderPromise = Promise.resolve();
  let lastSecondaryPreviewRenderPromise = Promise.resolve();

  async function renderPreview() {
    clearPreviewFindHighlights();
    flushActiveImageDrawings(previewPane);
    const activeTab = getActiveTab();
    const tabPath = (activeTab && (activeTab.path || activeTab.title)) || '';
    const renderTask = (async () => {
      if (isTableDocument(tabPath)) {
        await ensureTablePreviewLibrary();
        if (window.TablePreview) {
          if (window.PreviewIncremental) window.PreviewIncremental.resetPaneState(previewPane);
          previewPaneTabId = null;
          window.TablePreview.renderTablePreview(editorEl.value, previewPane, activeTab);
          return;
        }
      }
      await ensureRendererLibraries();
      renderMarkdownContentTo(editorEl.value, previewPane, activeTab);
    })();
    lastPrimaryPreviewRenderPromise = renderTask;
    return renderTask;
  }

  async function renderSecondaryPreview() {
    if (!isSplitMode || secondaryViewMode !== 'preview') return;
    flushActiveImageDrawings(secondaryPreviewPane);
    const secTab = getTab(secondaryTabId) || getActiveTab();
    if (!secTab) return;
    if (typeof syncTabContent === 'function') syncTabContent(secTab);
    const tabPath = secTab.path || secTab.title || '';
    const renderTask = (async () => {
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
    })();
    lastSecondaryPreviewRenderPromise = renderTask;
    return renderTask;
  }

  function isUnsafePreviewLocalPath(p) {
    if (typeof window.FileAnchor?.isUnsafeLocalPath === 'function') {
      return window.FileAnchor.isUnsafeLocalPath(p);
    }
    if (typeof p !== 'string') return true;
    if (p.indexOf('\0') !== -1) return true;
    const trimmed = p.trim();
    if (!trimmed) return true;
    if (trimmed.startsWith('-')) return true;
    if (/^[\\/]{2}|^[\\/]\?\?[\\/]/.test(trimmed)) return true;
    const rest = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (rest.indexOf(':') !== -1) return true;
    return false;
  }

  function isBlockedPreviewExecutablePath(p) {
    if (typeof window.FileAnchor?.isBlockedExecutablePath === 'function') {
      return window.FileAnchor.isBlockedExecutablePath(p);
    }
    return true;
  }

  function isPreviewNotePath(filePath) {
    return /\.(md|markdown|mdown|mkd|mkdn|mdx|txt|text|csv|tsv)$/i.test(String(filePath || '').trim());
  }

  function showPreviewLinkError(detail) {
    if (typeof showMessage !== 'function') return;
    const msg = typeof t === 'function'
      ? t('fanchorOpenFailed', { error: detail })
      : `Could not open the file: ${detail}`;
    showMessage(msg, 4000, { important: true });
  }

  async function parsePreviewLocalLink(rawHref) {
    if (!(typeof window.FileAnchor?.parseLocalLinkTarget === 'function') && typeof ensureFeature === 'function') {
      try {
        await ensureFeature('editorTools');
      } catch (err) {
        /* fall through to fail-closed check */
      }
    }
    if (typeof window.FileAnchor?.parseLocalLinkTarget === 'function') {
      return window.FileAnchor.parseLocalLinkTarget(rawHref);
    }
    const trimmed = String(rawHref || '').trim();
    if (!trimmed || /^file:\/\//i.test(trimmed) || isUnsafePreviewLocalPath(trimmed)) {
      return { ok: false, filePath: '', query: '', fragment: '', error: 'network or unsafe path is not allowed', blockedReason: 'unsafe' };
    }
    return { ok: true, filePath: trimmed, query: '', fragment: '', error: '', blockedReason: '' };
  }

  function resolvePreviewAnchorSourceLine(pane, targetId) {
    let cur = typeof findAnchorElementInPane === 'function' ? findAnchorElementInPane(pane, targetId) : null;
    for (; cur && cur !== pane; cur = cur.parentElement || cur.parentNode) {
      const n = parseInt(cur.getAttribute?.('data-source-line') ?? '', 10);
      if (n >= 0) return n;
    }
    if (window.DocOutline?.parseHeadings && typeof editorEl !== 'undefined' && editorEl) {
      let dec = targetId;
      try { dec = decodeURIComponent(targetId); } catch {}
      const hit = window.DocOutline.parseHeadings(editorEl.value || '').find(
        (h) => h && (h.slug === targetId || h.slug === dec) && h.line >= 1
      );
      if (hit) return hit.line - 1;
    }
    return -1;
  }

  function syncEditorToPreviewLine(startLine, opts) {
    if (typeof editorEl === 'undefined' || !editorEl) return false;
    if (typeof isSplitMode !== 'undefined' && !isSplitMode) return false;
    if (typeof secondaryViewMode !== 'undefined' && secondaryViewMode !== 'preview') return false;
    if (typeof activeTabId !== 'undefined' && typeof secondaryTabId !== 'undefined' && activeTabId !== secondaryTabId) return false;

    const lineIdx = Math.max(0, Number(startLine) || 0);
    if (typeof suppressPreviewScrollSync === 'function') suppressPreviewScrollSync(opts?.suppressMs || 120);

    const ve = editorEl.__sykiVirtualEditor;
    let targetY = lineIdx === 0 ? 0 : ve?.getLineTopPx?.(lineIdx);
    if (!Number.isFinite(targetY)) {
      const s = typeof getComputedStyle === 'function' ? getComputedStyle(editorEl) : null;
      const padY = s ? (parseFloat(s.paddingTop) || 0) + (parseFloat(s.paddingBottom) || 0) : 0;
      const rawLH = s ? parseFloat(s.lineHeight) || (parseFloat(s.fontSize) || 14) * 1.6 : 22;
      const val = editorEl.value || '';
      const lines = typeof countTextLines === 'function' ? countTextLines(val) : (val ? val.split('\n').length : 1);
      targetY = lineIdx * (lines > 0 ? Math.max(1, (editorEl.scrollHeight || 0) - padY) / lines : rawLH);
    }

    const maxScroll = Math.max(0, (editorEl.scrollHeight || 0) - (editorEl.clientHeight || 0));
    const targetScroll = Math.max(0, Math.min(maxScroll, targetY));

    let charPos = 0;
    if (lineIdx > 0) {
      if (ve?.buffer?.getLineStart) {
        charPos = ve.buffer.getLineStart(lineIdx);
      } else {
        const val = typeof editorEl.value === 'string' ? editorEl.value : '';
        for (let l = 0, nl; l < lineIdx; l++) {
          nl = val.indexOf('\n', charPos);
          if (nl < 0) { charPos = val.length; break; }
          charPos = nl + 1;
        }
      }
    }

    editorEl.setSelectionRange?.(charPos, charPos);
    if (opts?.updateTabCursor && typeof getActiveTab === 'function') {
      const tab = getActiveTab();
      if (tab) tab.cursorPos = charPos;
    }
    if (typeof scrollEditorAndSyncGutter === 'function') scrollEditorAndSyncGutter(editorEl, targetScroll);
    else editorEl.scrollTop = targetScroll;
    return true;
  }

  function syncEditorToPreviewAnchor(pane, targetId, opts) {
    if (pane !== secondaryPreviewPane) return false;
    const line = resolvePreviewAnchorSourceLine(pane, targetId);
    return line >= 0 && syncEditorToPreviewLine(line, opts);
  }

  // Intercept all in-preview link clicks to prevent in-webview navigation
  const boundPreviewLinkPanes = new WeakSet();
  let previewLinkNavGen = 0;
  function bindPreviewLinkInterceptor(pane) {
    if (!pane || boundPreviewLinkPanes.has(pane)) return;
    boundPreviewLinkPanes.add(pane);
    pane.addEventListener('click', async (e) => {
      const link = e.target.closest('a');
      if (link && (link.href || link.getAttribute('href'))) {
        e.preventDefault();
        const rawHref = link.getAttribute('href') || link.href;
        const trimmedHref = String(rawHref || '').trim();
        if (trimmedHref.startsWith('#')) {
          const targetId = trimmedHref.slice(1);
          if (targetId) {
            const scrolled = typeof scrollPreviewToAnchor === 'function'
              ? scrollPreviewToAnchor(pane, targetId, { smooth: true, focusTarget: true })
              : false;
            if (scrolled && pane === secondaryPreviewPane) {
              syncEditorToPreviewAnchor(pane, targetId, { suppressMs: 550 });
            }
          }
          return;
        }
        if (/^(?:(?:https?|vscode):\/\/|mailto:)/i.test(trimmedHref)) {
          if (window.backend?.openExternal) {
            window.backend.openExternal(trimmedHref);
          } else {
            window.open(trimmedHref, '_blank', 'noopener,noreferrer');
          }
          return;
        }

        // Local or relative file link: delegate parsing and safety validation to file_anchor.js.
        const parsed = await parsePreviewLocalLink(trimmedHref);
        if (!parsed.ok) {
          showPreviewLinkError(parsed.error || 'network or unsafe path is not allowed');
          return;
        }

        const cleanPath = parsed.filePath;
        const fragment = parsed.fragment;
        const curTab = typeof getTab === 'function'
          ? (pane === secondaryPreviewPane
            ? (getTab(secondaryTabId) || getActiveTab())
            : getTab(activeTabId))
          : getActiveTab();
        let noteDir = '';
        let pathSep = '/';
        if (curTab && curTab.path) {
          pathSep = curTab.path.includes('\\') ? '\\' : '/';
          const lastSep = curTab.path.lastIndexOf(pathSep);
          if (lastSep > 0) {
            noteDir = curTab.path.substring(0, lastSep);
          } else if (lastSep === 0) {
            noteDir = pathSep;
          }
        }

        const isWinAbs = /^[a-zA-Z]:[\\/]/.test(cleanPath);
        const isUnixAbs = cleanPath.startsWith('/');
        const isRelative = !isWinAbs && !isUnixAbs && !cleanPath.startsWith('\\');
        if (isRelative && noteDir && isUnsafePreviewLocalPath(noteDir)) {
          showPreviewLinkError('network or unsafe path is not allowed');
          return;
        }

        if (!isPreviewNotePath(cleanPath)) {
          if (isBlockedPreviewExecutablePath(cleanPath)) {
            showPreviewLinkError('executable or script file cannot be opened directly');
            return;
          }
          if (typeof window.backend?.openPath === 'function') {
            try {
              await window.backend.openPath(cleanPath, noteDir);
            } catch (err) {
              showPreviewLinkError(String((err && err.message) || err));
            }
          } else {
            showPreviewLinkError('openPath is unavailable');
          }
          return;
        }

        let targetPath = cleanPath;
        if (isRelative && noteDir) {
          targetPath = (noteDir === pathSep ? pathSep : noteDir + pathSep) + cleanPath.replace(/[\\/]/g, pathSep);
        }
        if (isUnsafePreviewLocalPath(targetPath)) {
          showPreviewLinkError('network or unsafe path is not allowed');
          return;
        }

        if (!window.backend || typeof window.backend.readFileByPath !== 'function') {
          showPreviewLinkError(typeof t === 'function' ? t('errCodeFileNotFound') : 'File not found.');
          return;
        }

        const clickGen = ++previewLinkNavGen;
        let res = null;
        try {
          res = await window.backend.readFileByPath(targetPath);
        } catch (err) {
          console.warn('Failed to open local link in syki:', err);
          showPreviewLinkError(String((err && err.message) || err));
          return;
        }
        if (!res) {
          showPreviewLinkError(typeof t === 'function' ? t('errCodeFileNotFound') : 'File not found.');
          return;
        }
        if (clickGen !== previewLinkNavGen) return;

        const openedTab = createTab(res.title || targetPath.split(/[\\/]/).pop(), res.content, res.path || targetPath, res.encoding);
        if (!fragment) return;

        const isSecondaryTarget = pane === secondaryPreviewPane;
        const targetPane = isSecondaryTarget ? secondaryPreviewPane : previewPane;
        const targetTabId = openedTab && openedTab.id ? openedTab.id : null;

        try {
          const renderPromise = isSecondaryTarget
            ? (typeof lastSecondaryPreviewRenderPromise !== 'undefined' ? lastSecondaryPreviewRenderPromise : null)
            : (typeof lastPrimaryPreviewRenderPromise !== 'undefined' ? lastPrimaryPreviewRenderPromise : null);
          if (renderPromise) {
            await renderPromise;
          }
        } catch (err) {
          /* ignore render errors before anchor lookup */
        }

        if (clickGen !== previewLinkNavGen) return;
        if (targetTabId) {
          if (isSecondaryTarget) {
            if (typeof secondaryTabId !== 'undefined' && secondaryTabId !== targetTabId) return;
          } else if (typeof activeTabId !== 'undefined' && activeTabId !== targetTabId) {
            return;
          }
        }
        if (isSecondaryTarget) {
          if (typeof secondaryViewMode !== 'undefined' && secondaryViewMode !== 'preview') return;
        } else if (typeof isPreviewMode !== 'undefined' && !isPreviewMode) {
          return;
        }

        const scrolled = typeof scrollPreviewToAnchor === 'function'
          ? scrollPreviewToAnchor(targetPane, fragment, { smooth: false, focusTarget: true })
          : false;
        if (scrolled && isSecondaryTarget) {
          syncEditorToPreviewAnchor(targetPane, fragment, { updateTabCursor: true });
        }
        if (scrolled && typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (clickGen !== previewLinkNavGen) return;
            if (targetTabId) {
              if (isSecondaryTarget) {
                if (typeof secondaryTabId !== 'undefined' && secondaryTabId !== targetTabId) return;
              } else if (typeof activeTabId !== 'undefined' && activeTabId !== targetTabId) {
                return;
              }
            }
            if (typeof scrollPreviewToAnchor === 'function') {
              scrollPreviewToAnchor(targetPane, fragment, { smooth: false, focusTarget: false });
            }
            if (isSecondaryTarget) {
              syncEditorToPreviewAnchor(targetPane, fragment, { updateTabCursor: true });
            }
          });
        }
        if (!scrolled) {
          if (targetPane) {
            if (typeof targetPane.scrollTo === 'function') {
              targetPane.scrollTo({ top: 0, behavior: 'auto' });
            } else {
              targetPane.scrollTop = 0;
            }
          }
          if (isSecondaryTarget) {
            syncEditorToPreviewLine(0, { updateTabCursor: true });
          }
          if (typeof showMessage === 'function') {
            const notice = typeof t === 'function'
              ? t('previewAnchorNotFound', { anchor: fragment })
              : `Heading #${fragment} was not found`;
            showMessage(notice, 3000);
          }
        }
      }
    });
  }
  bindPreviewLinkInterceptor(previewPane);
  bindPreviewLinkInterceptor(secondaryPreviewPane);

  // The printer button of the preview. Opens Windows print panel or macOS print dialog; expands truncated previews with cleanup.
  function expandPreviewForPrint(pane, tab) {
    if (!pane || pane.classList.contains('html-mode')) return () => {};
    if (pane.classList.contains('table-mode')) {
      if (typeof window.TablePreview?.expandAllRowsForPrint === 'function') {
        return window.TablePreview.expandAllRowsForPrint(pane);
      }
      return () => {};
    }
    const rawText = (tab && typeof getTabText === 'function' && tab.id != null)
      ? getTabText(tab.id)
      : (pane === previewPane && editorEl ? editorEl.value : (tab && typeof tab.content === 'string' ? tab.content : ''));
    if (typeof rawText !== 'string') return () => {};
    const isTruncated = !(tab && tab._fullPreviewAllowed) && (
      rawText.length > PREVIEW_RESPONSIVE_CHAR_LIMIT ||
      !!(typeof pane.querySelector === 'function' && pane.querySelector('.preview-large-notice'))
    );
    if (!isTruncated) return () => {};

    const prevScrollTop = pane.scrollTop || 0;
    const prevScrollLeft = pane.scrollLeft || 0;
    const prevTabId = tab && tab.id != null ? tab.id : null;
    renderMarkdownContentTo(rawText, pane, tab, { full: true, sync: true });
    flushPreviewMountIfPending(pane);

    let restored = false;
    return function restoreExpandedPreview() {
      if (restored) return;
      restored = true;
      if (pane.classList.contains('html-mode') || pane.classList.contains('table-mode')) return;
      if (tab && tab._fullPreviewAllowed) return;
      if (prevTabId !== null) {
        if (pane === previewPane && activeTabId !== prevTabId) return;
        if (pane === secondaryPreviewPane && (secondaryTabId || activeTabId) !== prevTabId) return;
      }
      const restoreText = (tab && typeof getTabText === 'function' && tab.id != null)
        ? getTabText(tab.id)
        : rawText;
      if (typeof restoreText !== 'string') return;
      renderMarkdownContentTo(restoreText, pane, tab, { sync: true });
      flushPreviewMountIfPending(pane);
      pane.scrollTop = prevScrollTop;
      pane.scrollLeft = prevScrollLeft;
    };
  }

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
      let restoreExpanded = null;
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true;
        window.removeEventListener('afterprint', finish);
        if (restore) restore();
        if (restoreExpanded) restoreExpanded();
        idle();
      };
      try {
        if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
        const target = printTarget();
        restoreExpanded = expandPreviewForPrint(target.pane, target.tab);
        flushPreviewMountIfPending(target.pane);
        restore = await window.PrintPreview.prepare(target.pane, {
          resetMermaid: resetMermaid,
          styleOpts: { textStyle: getMermaidStyleOpts().textStyle }
        });
        if (isMac && window.backend && window.backend.printSystem) {
          // the native dialog; its answer comes when the dialog is closed (printed, saved or cancelled), and no afterprint
          const tab = target.tab;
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
      let restoreExpanded = null;
      const cleanupExpanded = () => {
        if (!restoreExpanded) return;
        const fn = restoreExpanded;
        restoreExpanded = null;
        fn();
      };
      try {
        await ensureModalHydrated('print-modal', 'partials/print-modal.html');
        if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
        if (!window.PrintPanel) await loadScript('js/print_panel.js?v=1.0.1');
        printPanelOpen = true;
        await window.PrintPanel.open({
          t: t,
          backend: window.backend,
          note: () => { const tab = printTarget().tab; return { title: tab ? tab.title : '', path: tab ? tab.path : '' }; },
          prepare: async () => {
            const target = printTarget();
            restoreExpanded = expandPreviewForPrint(target.pane, target.tab);
            flushPreviewMountIfPending(target.pane);
            let restoreDiagrams = null;
            try {
              restoreDiagrams = await window.PrintPreview.prepare(target.pane, {
                resetMermaid: resetMermaid,
                styleOpts: { textStyle: getMermaidStyleOpts().textStyle }
              });
            } catch (err) {
              cleanupExpanded();
              throw err;
            }
            return () => {
              if (restoreDiagrams) restoreDiagrams();
              cleanupExpanded();
            };
          },
          systemPrint: () => window.print(), // the diagrams are already light while the panel is open
          withNativeDialog: withNativeDialog,
          showMessage: showMessage,
          onClose: () => {
            cleanupExpanded();
            idle();
          }
        });
      } catch (err) {
        cleanupExpanded();
        idle();
        showMessage(t('previewPrintFailed', { message: oneLineFailure(err, false) }), 6000, { important: true });
      }
    };

    btnPreviewPrint.addEventListener('click', () => startPrint(false));
    startSecondaryPrint = () => startPrint(true);
    if (btnSecondaryPrint) btnSecondaryPrint.addEventListener('click', startSecondaryPrint);
  }

  // Smart Section-Anchor Scroll Synchronization (Active when same note is open in editor and side preview)
  let isSyncingEditorScroll = false;
  let isSyncingPreviewScroll = false;
  let secondaryPreviewAnchorGen = 0;
  let secondaryScrollAnchorCache = null;

  function invalidateSecondaryScrollAnchors() {
    secondaryPreviewAnchorGen++;
    secondaryScrollAnchorCache = null;
  }

  function countTextLines(str) {
    if (!str) return 1;
    let count = 1;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) === 10) count++;
    }
    return count;
  }

  function getSecondaryScrollAnchors(maxEditorScroll, maxPreviewScroll) {
    if (!secondaryPreviewPane || !editorEl) return null;
    if (!window.PreviewIncremental || typeof window.PreviewIncremental.buildScrollAnchors !== 'function') return null;
    if (secondaryPreviewPane.classList.contains('html-mode') || secondaryPreviewPane.classList.contains('table-mode')) return null;

    const eScrollH = editorEl.scrollHeight;
    const eClientH = editorEl.clientHeight;
    const eClientW = editorEl.clientWidth;
    const pScrollH = secondaryPreviewPane.scrollHeight;
    const pClientH = secondaryPreviewPane.clientHeight;
    const pClientW = secondaryPreviewPane.clientWidth;
    const pChildren = secondaryPreviewPane.children;
    const pChildCount = pChildren ? pChildren.length : 0;
    const eLen = editorEl.value ? editorEl.value.length : 0;
    const ve = editorEl.__sykiVirtualEditor;
    const veHasLineTop = typeof ve?.getLineTopPx === 'function';
    const veLayoutRev = ve?.getLayoutRevision?.() ?? null;

    const cached = secondaryScrollAnchorCache;
    if (
      cached &&
      cached.gen === secondaryPreviewAnchorGen &&
      cached.eScrollH === eScrollH &&
      cached.eClientH === eClientH &&
      cached.eClientW === eClientW &&
      cached.pScrollH === pScrollH &&
      cached.pClientH === pClientH &&
      cached.pClientW === pClientW &&
      cached.pChildCount === pChildCount &&
      cached.eLen === eLen &&
      cached.veLayoutRev === veLayoutRev
    ) {
      return cached.anchors;
    }

    const sectionOffsets = [];
    let paneTop = 0;
    let paneScrollTop = 0;
    let previewPadTop = 0;
    let measuredPane = false;
    for (let i = 0; i < pChildCount; i++) {
      const child = pChildren[i];
      if (!child || !child.classList || !child.classList.contains('md-section')) continue;
      const lineAttr = child.getAttribute('data-source-line');
      if (lineAttr === null || lineAttr === '') continue;
      const startLine = parseInt(lineAttr, 10);
      if (!Number.isFinite(startLine) || startLine < 0) continue;
      if (!measuredPane) {
        paneTop = secondaryPreviewPane.getBoundingClientRect().top;
        paneScrollTop = secondaryPreviewPane.scrollTop;
        const pStyle = getComputedStyle(secondaryPreviewPane);
        previewPadTop = parseFloat(pStyle.paddingTop) || 0;
        measuredPane = true;
      }
      const topInPane = child.getBoundingClientRect().top - paneTop + paneScrollTop - previewPadTop;
      const entry = { startLine: startLine, previewY: topInPane < 0 ? 0 : topInPane };
      if (veHasLineTop) {
        const editorY = ve.getLineTopPx(startLine);
        if (Number.isFinite(editorY)) {
          entry.editorY = editorY;
        }
      }
      sectionOffsets.push(entry);
    }

    let anchors = null;
    if (sectionOffsets.length > 0) {
      let fallbackLineHeight = 0;
      if (!veHasLineTop) {
        const eStyle = getComputedStyle(editorEl);
        const ePadY = (parseFloat(eStyle.paddingTop) || 0) + (parseFloat(eStyle.paddingBottom) || 0);
        const rawLineHeight = parseFloat(eStyle.lineHeight) || ((parseFloat(eStyle.fontSize) || 14) * 1.6);
        const totalLines = countTextLines(editorEl.value);
        const contentHeight = Math.max(1, eScrollH - ePadY);
        const avgLineHeight = totalLines > 0 ? (contentHeight / totalLines) : rawLineHeight;
        fallbackLineHeight = avgLineHeight > 0 ? avgLineHeight : rawLineHeight;
      }
      anchors = window.PreviewIncremental.buildScrollAnchors(
        sectionOffsets,
        fallbackLineHeight,
        maxEditorScroll,
        maxPreviewScroll
      );
    }

    secondaryScrollAnchorCache = {
      gen: secondaryPreviewAnchorGen,
      eScrollH: eScrollH,
      eClientH: eClientH,
      eClientW: eClientW,
      pScrollH: pScrollH,
      pClientH: pClientH,
      pClientW: pClientW,
      pChildCount: pChildCount,
      eLen: eLen,
      veLayoutRev: ve?.getLayoutRevision?.() ?? null,
      anchors: anchors
    };
    return anchors;
  }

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
        const frame = targetPane.querySelector('.html-preview-frame');
        if (frame && frame.contentWindow) {
          frame.contentWindow.postMessage({ type: 'scrollRatio', ratio: ratio }, '*');
        } else {
          const maxPreviewScroll = targetPane.scrollHeight - targetPane.clientHeight;
          if (maxPreviewScroll > 0) {
            const anchors = getSecondaryScrollAnchors(maxEditorScroll, maxPreviewScroll);
            if (anchors && typeof window.PreviewIncremental?.interpolateScroll === 'function') {
              targetPane.scrollTop = window.PreviewIncremental.interpolateScroll(anchors, editorEl.scrollTop, 'editorY', 'previewY');
            } else {
              targetPane.scrollTop = ratio * maxPreviewScroll;
            }
          }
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
  let previewScrollRaf = 0;
  function bindSecondaryPreviewListeners() {
    if (!secondaryPreviewPane) return;
    if (typeof bindPreviewLinkInterceptor === 'function') bindPreviewLinkInterceptor(secondaryPreviewPane);
    ['wheel', 'touchstart', 'touchmove', 'keydown'].forEach((type) => secondaryPreviewPane.addEventListener(type, () => markPreviewUser(false), { passive: true }));
    secondaryPreviewPane.addEventListener('pointerdown', () => markPreviewUser(true), { passive: true });
    secondaryPreviewPane.addEventListener('scroll', () => {
      if (!shouldSyncScroll() || isSyncingPreviewScroll || !previewUserActive || previewScrollRaf) return;
      previewScrollRaf = requestAnimationFrame(() => {
        previewScrollRaf = 0;
        if (!shouldSyncScroll() || isSyncingPreviewScroll || !previewUserActive || !secondaryPreviewPane) return;
        isSyncingEditorScroll = true;
        const maxPreviewScroll = secondaryPreviewPane.scrollHeight - secondaryPreviewPane.clientHeight;
        if (maxPreviewScroll > 0) {
          const maxEditorScroll = editorEl.scrollHeight - editorEl.clientHeight;
          if (maxEditorScroll > 0) {
            const anchors = getSecondaryScrollAnchors(maxEditorScroll, maxPreviewScroll);
            if (anchors && typeof window.PreviewIncremental?.interpolateScroll === 'function') {
              editorEl.scrollTop = window.PreviewIncremental.interpolateScroll(anchors, secondaryPreviewPane.scrollTop, 'previewY', 'editorY');
            } else {
              const ratio = secondaryPreviewPane.scrollTop / maxPreviewScroll;
              editorEl.scrollTop = ratio * maxEditorScroll;
            }
          }
        }
        setTimeout(() => { isSyncingEditorScroll = false; }, 40);
      });
    }, { passive: true });
  }
  document.addEventListener('pointerup', () => { if (previewUserActive) markPreviewUser(false); }, true);
  bindSecondaryPreviewListeners();

  // Handle messages from sandboxed HTML preview iframe (scrolling & external link opening)
  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'previewScroll') {
      // The page scrolls inside its iframe, where no scroll event reaches this document: that is the person reading it (not the
      // echo of the editor's own scroll), so the bars go away.
      if (!isSyncingPreviewScroll && chromeOverlay) chromeOverlay.scrolled();
      if (!shouldSyncScroll() || isSyncingPreviewScroll) return;
      const activeSecondaryFrame = secondaryPreviewPane ? secondaryPreviewPane.querySelector('.html-preview-frame') : null;
      if (!activeSecondaryFrame || !activeSecondaryFrame.contentWindow || e.source !== activeSecondaryFrame.contentWindow) return;
      const ratio = Number(e.data.ratio);
      if (!Number.isFinite(ratio)) return;
      const clampedRatio = Math.max(0, Math.min(1, ratio));
      isSyncingEditorScroll = true;
      const maxEditorScroll = editorEl.scrollHeight - editorEl.clientHeight;
      if (maxEditorScroll > 0) {
        editorEl.scrollTop = clampedRatio * maxEditorScroll;
      }
      setTimeout(() => { isSyncingEditorScroll = false; }, 40);
    } else if (e.data && e.data.type === 'openExternal' && e.data.url) {
      openExternalFromHtmlPreview(e);
    }
  });

  function escapeHtml(str) {
    if (typeof window.SykiPlatform?.escapeHtml === 'function') {
      return window.SykiPlatform.escapeHtml(str);
    }
    return str == null ? '' : String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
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

  let ghostHasDom = false;
  function clearGhostText() {
    if (!ghostHasDom && !ghostSuggestion && !activeImeSuggestion && !ghostPrefixText) return;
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
    ghostHasDom = false;
  }

  function renderGhostText(prefix, suggestion) {
    if (!suggestion || isPreviewMode || !ghostOverlayEl) {
      clearGhostText();
      return;
    }
    ghostHasDom = true;
    // Guard only against opaque text on the same line after the actual caret overlapping #ghost-overlay.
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
    if (window.backend?.setIMEMode) {
      try { window.backend.setIMEMode(true); } catch (_) {}
    }
    onEditorInput();
  }

  function startImeRetype(startPos, endPos, romaji, hiragana) {
    if (!editorEl || editorEl.disabled || editorEl.readOnly) return;
    editorEl.focus();
    const before = editorEl.value;
    let removed = false;
    try {
      removed = mutateEditorRange(editorEl, startPos, endPos, '', {
        selBefore: { start: startPos, end: endPos },
        selAfter: { start: startPos, end: startPos },
      });
    } catch (_) { removed = false; }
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
    const guardian = getImeGuardian();
    if (!guardian || !guardian.isInsideCodeBlock) return;
    const ve = ed.__sykiVirtualEditor || null;
    let inCode;
    if (ve && ve.buffer) {
      inCode = guardian.isInsideCodeBlock(ve.buffer, ed.selectionStart);
    } else {
      // Fast path: 0ns bailout if no backticks exist in text
      const val = ed.value;
      if (val.indexOf('`') === -1) {
        if (lastInCodeBlock) lastInCodeBlock = false;
        return;
      }
      inCode = guardian.isInsideCodeBlock(val, ed.selectionStart);
    }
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

    const ve = ed.__sykiVirtualEditor;
    const buf = ve && ve.buffer ? ve.buffer : null;
    const val = buf ? null : ed.value;
    const source = buf || val;
    const guardian = getImeGuardian();

    let lineStart;
    let linePrefix;
    if (buf) {
      const lc = buf.offsetToLineCol(pos);
      lineStart = buf.getLineStart(lc.line);
      linePrefix = buf.getLine(lc.line).slice(0, lc.col);
    } else {
      lineStart = val.lastIndexOf('\n', pos - 1) + 1;
      linePrefix = val.substring(lineStart, pos);
    }

    // 1. Inside Code: surgically normalize only the newly committed snippet or the character at cursor
    if (guardian && guardian.isInsideCode && guardian.isInsideCode(source, pos)) {
      if (/^[ \t]*('{3}|"{3}|@{3}|｀{3})[ \t]*$/.test(linePrefix)) {
        const indent = linePrefix.match(/^[ \t]*/)[0];
        replaceRangeWithUndo(ed, lineStart, pos, indent + '```');
        ed.setSelectionRange(lineStart + indent.length + 3, lineStart + indent.length + 3);
        onEditorInput(ed);
        return true;
      }
      if (typeof normalizeZenkakuCode === 'function') {
        const inCodeBlock = !!(guardian.isInsideCodeBlock && guardian.isInsideCodeBlock(source, pos));
        const lexicalOpts = { allowBacktickQuote: inCodeBlock };
        const lexicalPrefixFor = (beforeStr) => {
          if (inCodeBlock) return beforeStr;
          const bt = beforeStr.lastIndexOf('`');
          return bt >= 0 ? beforeStr.slice(bt + 1) : beforeStr;
        };
        const committed = committedData || '';
        const len = committed.length;
        const committedMatch = len > 0 && pos >= len && (buf ? buf.slice(pos - len, pos) : val.substring(pos - len, pos)) === committed;
        if (committedMatch || pos >= 1) {
          const target = committedMatch ? committed : (buf ? buf.charAt(pos - 1) : val.charAt(pos - 1));
          const startPos = committedMatch ? pos - len : pos - 1;
          const beforeStr = committedMatch
            ? (startPos >= lineStart ? linePrefix.slice(0, startPos - lineStart) : (buf ? '' : val.substring(lineStart, startPos)))
            : (linePrefix.length > 0 ? linePrefix.slice(0, linePrefix.length - 1) : '');
          if (typeof shouldSkipCodeZenkakuNormalization === 'function' &&
              shouldSkipCodeZenkakuNormalization(lexicalPrefixFor(beforeStr), target, lexicalOpts)) {
            return false;
          }
          const norm = normalizeZenkakuCode(target);
          if (norm !== target) {
            replaceRangeWithUndo(ed, startPos, pos, norm);
            ed.setSelectionRange(startPos + norm.length, startPos + norm.length);
            onEditorInput(ed);
            return true;
          }
        }
      }
      return false;
    }

    // 2. Outside Code:
    // 2a. Inline backtick: ｀ right before caret becomes `
    const prevChar = buf ? buf.charAt(pos - 1) : val.charAt(pos - 1);
    if (pos >= 1 && prevChar === '｀') {
      replaceRangeWithUndo(ed, pos - 1, pos, '`');
      ed.setSelectionRange(pos, pos);
      onEditorInput(ed);
      return true;
    }

    // 2b. Line-Start Markdown triggers (headings, lists, blockquotes, code fences)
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
      if (window.backend?.setIMEMode) {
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
    if (window.backend?.setIMEMode) {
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

  function checkImeSuggestion(cachedStart, cachedEnd, cachedValue) {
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

    const cursor = typeof cachedStart === 'number' ? cachedStart : editorEl.selectionStart;
    const end = typeof cachedEnd === 'number' ? cachedEnd : editorEl.selectionEnd;
    if (cursor !== end) {
      activeImeSuggestion = null;
      return false;
    }

    const ve = typeof cachedValue === 'string' ? null : (editorEl && editorEl.__sykiVirtualEditor);
    let suggestion = null;
    let value = typeof cachedValue === 'string' ? cachedValue : null;
    if (ve) {
      if (cursor >= 3) {
        const winStart = Math.max(0, cursor - 64);
        const winText = ve.slice(winStart, cursor);
        let tokenStart = winText.length;
        while (tokenStart > 0) {
          const c = winText.charCodeAt(tokenStart - 1);
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) tokenStart--;
          else break;
        }
        const tokenLen = winText.length - tokenStart;
        if (tokenLen >= 3) {
          if (tokenStart === 0 && winStart > 0) {
            value = editorEl.value;
            suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
          } else {
            const word = winText.slice(tokenStart);
            if (guardian.isLikelyJapaneseRomaji(word)) {
              value = editorEl.value;
              suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
            }
          }
        }
      }
    } else {
      if (value === null) value = editorEl.value;
      suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
    }

    if (suggestion) {
      currentAutocompleteReqId = '';
      pendingAutocomplete = null;
      if (value === null) value = editorEl.value;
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
        (ve
          ? ve.slice(activeImeSuggestion.startPos, activeImeSuggestion.endPos) === activeImeSuggestion.committed
          : (value !== null ? value : editorEl.value).substring(activeImeSuggestion.startPos, activeImeSuggestion.endPos) === activeImeSuggestion.committed);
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

  function isAutocompleteCloudEndpoint(cfg) {
    const c = cfg || {};
    const base = String(c.baseUrl || '').trim();
    if (base) {
      return isCloudEndpoint(c);
    }
    const provider = String(c.provider || '').trim().toLowerCase();
    if (provider === 'syki-ghost' || provider === 'syki-lite' || provider === 'syki-diagram' || provider === 'syki-decision' || provider === 'ollama' || provider === 'local') {
      return false;
    }
    const model = String(c.model || '').trim().toLowerCase();
    if (model === 'syki-ghost') {
      return false;
    }
    return true;
  }

  function triggerAutocompleteDebounced(cachedStart, cachedEnd, cachedValue) {
    if (autocompleteTimer) {
      clearTimeout(autocompleteTimer);
      autocompleteTimer = null;
    }

    // Instant synchronous check for IME Guardian suggestion first
    if (checkImeSuggestion(cachedStart, cachedEnd, cachedValue)) {
      return; // IME Guardian suggestion is active, bypass LLM network request
    }

    clearGhostText();

    if (!config.autocomplete.enabled || isPreviewMode || isComposing) return;

    const baseDelay = Math.max(config.autocomplete.delayMs || 600, 300);
    const cursorPos = typeof cachedStart === 'number' ? cachedStart : editorEl.selectionStart;
    const ve = typeof cachedValue === 'string' ? null : (editorEl && editorEl.__sykiVirtualEditor);
    const prevChar = cursorPos > 0
      ? (typeof cachedValue === 'string' ? cachedValue.charAt(cursorPos - 1) : (ve ? ve.charAt(cursorPos - 1) : editorEl.value.charAt(cursorPos - 1)))
      : '';
    const isBoundary = cursorPos > 0 && /[\n、。．，：:\s\-・はがをにでともへ]/.test(prevChar);
    const delay = isBoundary ? baseDelay : baseDelay + 300;

    autocompleteTimer = setTimeout(async () => {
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
      const requestedTabId = activeTabId;

      if (!isAutocompleteCloudEndpoint(config.autocomplete)) {
        pendingAutocomplete = { prefix, tabId: requestedTabId, piiMappings: null };

        if (config.autocomplete.enabled) setPredictStatus('busy');

        if (window.backend?.autocompleteAsync) {
          window.backend.autocompleteAsync(reqId, prefix, suffix, JSON.stringify(config.autocomplete));
        }
        return;
      }

      let sendPrefix = prefix;
      let sendSuffix = suffix;
      let piiMappings = null;

      try {
        if (!window.PiiMasker && typeof loadScript === 'function') {
          await loadScript('js/pii_masker.js?v=1.0.0');
          if (!window.PiiMasker) return;
          if (reqId !== currentAutocompleteReqId || isComposing || isPreviewMode || !config.autocomplete.enabled) return;
        }

        if (window.PiiMasker) {
          const { settings, enabledCategories } = getActivePiiMaskConfig();
          if (!settings || settings.enabled !== false) {
            const prefixTail = prefix.length > 600 ? prefix.slice(-600) : prefix;
            const suffixHead = suffix.length > 400 ? suffix.slice(0, 400) : suffix;
            let sep = '\n\uE000\uE001\uE002\n';
            while (prefixTail.includes(sep) || suffixHead.includes(sep)) {
              sep += '\uE000';
            }
            const combined = prefixTail + sep + suffixHead;
            const sepStart = prefixTail.length;
            const sepEnd = sepStart + sep.length;

            const l2 = await extractLayer2PiiSpansAsync(combined, enabledCategories);
            if (reqId !== currentAutocompleteReqId || isComposing || isPreviewMode || !config.autocomplete.enabled) return;
            if (activeTabId !== requestedTabId || editorEl.selectionStart !== cursor || editorEl.selectionEnd !== cursor || !editorEl.value.startsWith(prefix)) return;
            if (l2 && l2.error) {
              return;
            }

            const rawExternalSpans = l2 && Array.isArray(l2.spans) ? l2.spans : [];
            const externalSpans = rawExternalSpans.filter((sp) => {
              if (!sp || typeof sp !== 'object') return false;
              if (typeof sp.start === 'number' && typeof sp.end === 'number') {
                return sp.end <= sepStart || sp.start >= sepEnd;
              }
              if (typeof sp.text === 'string' && sp.text.includes(sep)) return false;
              return true;
            });

            const customEntries = typeof window.localStorage !== 'undefined'
              ? window.PiiMasker.loadDictionary(window.localStorage)
              : [];
            const secretPlaceholder = typeof t === 'function' ? t('piiSecretRemovedToken') : '[Secret removed]';
            const res = window.PiiMasker.maskText(combined, {
              customEntries,
              enabledCategories,
              externalSpans,
              secretPlaceholder
            });

            if (res && res.hitCount > 0) {
              if (!settings || settings.confirmMode !== 'auto') {
                const pausedMsg = typeof t === 'function' ? t('aiPopPredictPaused') : 'Personal data detected; cloud prediction paused.';
                setPredictStatus('paused', pausedMsg);
                return;
              }
              const splitIdx = res.maskedText.indexOf(sep);
              if (splitIdx === -1) {
                return;
              }
              sendPrefix = res.maskedText.slice(0, splitIdx);
              sendSuffix = res.maskedText.slice(splitIdx + sep.length);
              piiMappings = Array.isArray(res.mappings) && res.mappings.length > 0 ? res.mappings : null;
            } else {
              sendPrefix = prefixTail;
              sendSuffix = suffixHead;
            }
          }
        }
      } catch (_) {
        return;
      }

      if (reqId !== currentAutocompleteReqId || isComposing || isPreviewMode || !config.autocomplete.enabled) return;
      if (activeTabId !== requestedTabId || editorEl.selectionStart !== cursor || editorEl.selectionEnd !== cursor || !editorEl.value.startsWith(prefix)) return;

      pendingAutocomplete = { prefix, tabId: requestedTabId, piiMappings };

      if (config.autocomplete.enabled) setPredictStatus('busy');

      if (window.backend?.autocompleteAsync) {
        window.backend.autocompleteAsync(reqId, sendPrefix, sendSuffix, JSON.stringify(config.autocomplete));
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

    let restoredSuggestion = suggestion;
    if (Array.isArray(asked.piiMappings) && asked.piiMappings.length > 0 &&
        typeof window.PiiMasker?.unmaskText === 'function') {
      restoredSuggestion = window.PiiMasker.unmaskText(suggestion, asked.piiMappings);
    }

    renderGhostText(asked.prefix, restoredSuggestion);
  };

  // Pure AI configuration and cloud/PII classification helpers kept in boot so startup status
  // and fail-closed PII checks remain accurate before /__boot_deferred.js loads.
  const LLM_KEY_HOSTS = ['googleapis.com', 'openai.com', 'groq.com', 'together.xyz', 'openrouter.ai'];

  function isLlmConfigured(showToast) {
    const cfg = (config && config.text) || {};
    const baseUrl = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim();
    let ok = !!baseUrl && !!model;
    if (ok && !String(cfg.apiKey || '').trim()) {
      ok = !(model.toLowerCase().indexOf('gemini') !== -1 || LLM_KEY_HOSTS.some((host) => baseUrl.indexOf(host) !== -1));
    }
    if (!ok && showToast) showMessage(t('askLlmNotConfigured'), 4500, { important: true });
    return ok;
  }

  function isCloudEndpoint(cfg) {
    const c = cfg || (config && config.text) || {};
    const provider = String(c.provider || '').trim().toLowerCase();
    if (provider === 'syki-lite' || provider === 'syki-diagram' || provider === 'syki-ghost' || provider === 'syki-decision') {
      return false;
    }
    const base = String(c.baseUrl || '').trim().toLowerCase();
    if (!base) {
      return provider !== 'ollama';
    }
    if (base.startsWith('syki-lite://') || base.startsWith('syki-diagram://') || base.startsWith('syki-ghost://') || base.startsWith('syki-decision://')) {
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

  // Thin lazy entry stubs for deferred LLM tasks engine, Ask Bar, and Command Bar (js/deferred_llm_bars.js).
  let currentInlinePromptContext = null, barVoice = null, lastInlineBarVoiceAt = 0, askBarFade = null,
    btnAiChoiceLite = null, btnAiChoiceLiteCancel = null, inlinePromptLiteStatus = null,
    aiChoiceDismissedForSession = false, isAiCliMode = false, cliBadgeVerdict = null, cliBarFade = null;
  function _llmMod() { return deferredHost?.m.llm; }
  function _callLlmAsync(fn, args) {
    const m = _llmMod();
    if (m && typeof m[fn] === 'function') return Promise.resolve().then(() => m[fn](...args));
    return ensureDeferredBootScripts().then(() => {
      const mm = _llmMod();
      if (!mm || typeof mm[fn] !== 'function') throw new Error(`Deferred LLM module unavailable: ${fn}`);
      return mm[fn](...args);
    });
  }
  function finishLlmTask(...a) { return _llmMod()?.finishLlmTask(...a); }
  async function extractLayer2PiiSpansAsync(...a) {
    try {
      const r = await _callLlmAsync('extractLayer2PiiSpansAsync', a);
      return r && typeof r === 'object' ? r : { spans: [], error: 'Layer 2 PII extractor unavailable', ran: true };
    } catch (e) {
      return { spans: [], error: e?.message || String(e || 'Layer 2 PII extraction failed'), errorObj: e, ran: true };
    }
  }
  function formatStructuredBackendError(err) { const m = _llmMod(); return m ? m.formatStructuredBackendError(err) : String(err?.message || err || ''); }
  function showPiiFailClosedNotice(...a) { return _llmMod()?.showPiiFailClosedNotice(...a); }
  async function preparePromptWithPiiMaskAsync(promptPayload, llmCfg, opts) {
    const p = String(promptPayload ?? '');
    try {
      const r = await _callLlmAsync('preparePromptWithPiiMaskAsync', [promptPayload, llmCfg, opts]);
      return r && typeof r === 'object' ? r : { prompt: p, mappings: null, cancelled: true, failClosed: true, error: 'PII protection unavailable' };
    } catch (e) {
      return { prompt: p, mappings: null, cancelled: true, failClosed: true, error: e?.message || String(e || 'PII protection unavailable') };
    }
  }
  function invalidateLocalAiCapabilitiesCache() { _llmMod()?.invalidateLocalAiCapabilitiesCache(); }
  async function resolveRoutedTextModelAsync(...a) { return _callLlmAsync('resolveRoutedTextModelAsync', a); }
  function dispatchProtectedQueryLLM(...a) { return _callLlmAsync('dispatchProtectedQueryLLM', a); }
  async function startLlmTask(opts) { return _callLlmAsync('startLlmTask', [opts]); }
  function cancelLlmTask(reqId, opts) { return _llmMod()?.cancelLlmTask(reqId, opts) ?? false; }
  async function triggerClipboardImageOCR(...a) { return _callLlmAsync('triggerClipboardImageOCR', a); }
  function insertCancellableLLMAnchor(opts) { const m = _llmMod(); return m ? m.insertCancellableLLMAnchor(opts) : _callLlmAsync('insertCancellableLLMAnchor', [opts]); }
  function clearPendingLLMTimer(reqId) { _llmMod()?.clearPendingLLMTimer(reqId); }
  function openAiActivityLogModal() { return _callLlmAsync('openAiActivityLogModal', []); }
  function updateLLMIndicator() { _llmMod()?.updateLLMIndicator(); }
  function redactLlmSecrets(text) { const m = _llmMod(); return m ? m.redactLlmSecrets(text) : String(text || ''); }
  function plainLlmError(e, c) { const m = _llmMod(); return m ? m.plainLlmError(e, c) : String(e || ''); }
  function isAskBarOpen() { return !!_llmMod()?.isAskBarOpen(); }
  function makeAskBarFade() { _llmMod()?.makeAskBarFade(); }
  function refreshInlinePromptSuggestions() { _llmMod()?.refreshInlinePromptSuggestions(); }
  function openInlinePromptBar(opts) { const m = _llmMod(); return m ? m.openInlinePromptBar(opts) : _callLlmAsync('openInlinePromptBar', [opts]); }
  function syncInlinePromptBadgeA11y() { _llmMod()?.syncInlinePromptBadgeA11y(); }
  function followAskBarToActiveTab() { _llmMod()?.followAskBarToActiveTab(); }
  function openAskBarWithPreset(p) { return _callLlmAsync('openAskBarWithPreset', [p]); }
  function rememberCloudConsent(k) { _llmMod()?.rememberCloudConsent(k); }
  function updateAskDestination() { _llmMod()?.updateAskDestination(); }
  function renderCloudConsentRow() { _llmMod()?.renderCloudConsentRow(); }
  function setInlinePromptSetupState(v) { _llmMod()?.setInlinePromptSetupState(v); }
  function aiChoiceNeeded() { return !!_llmMod()?.aiChoiceNeeded(); }
  function setInlinePromptChoiceState(v) { _llmMod()?.setInlinePromptChoiceState(v); }
  function syncCloudQuickPickChips() { _llmMod()?.syncCloudQuickPickChips(); }
  function setAiSetupIntentUi(v) { _llmMod()?.setAiSetupIntentUi(v); }
  function openAiModelsSettings(o) { return _callLlmAsync('openAiModelsSettings', [o]); }
  function describeLlmFailure(e, c) { const m = _llmMod(); if (m) return m.describeLlmFailure(e, c); const msg = String(e || ''); return { headline: msg, detail: '', summary: msg }; }
  function closeInlinePromptBar() { _llmMod()?.closeInlinePromptBar(); }
  async function triggerAICorrection(...a) { return _callLlmAsync('triggerAICorrection', a); }
  function setInlineLiteInstallUi(o) { _llmMod()?.setInlineLiteInstallUi(o); }
  function commitSykiLiteConfig() { _llmMod()?.commitSykiLiteConfig(); }
  function updateCliFilterBarModeUI() { _llmMod()?.updateCliFilterBarModeUI(); }
  function refreshCliSnippetsDatalist() { _llmMod()?.refreshCliSnippetsDatalist(); }
  function makeCliBarFade() { _llmMod()?.makeCliBarFade(); }
  function positionCliBar(ed) { _llmMod()?.positionCliBar(ed); }
  function openCommandBar(mode) { const m = _llmMod(); return m ? m.openCommandBar(mode) : _callLlmAsync('openCommandBar', [mode]); }
  function resetCliFilterUI() { _llmMod()?.resetCliFilterUI(); }
  function closeCliFilterBar() { _llmMod()?.closeCliFilterBar(); }
  function borrowedApiKey(u, g) { return _llmMod()?.borrowedApiKey(u, g) ?? ''; }
  function cliResultPlacement() { return _llmMod()?.cliResultPlacement() ?? 'below'; }
  function getTabText(tabId) {
    const tab = getTab(tabId);
    if (!tab) return null;
    if (tabId === activeTabId && editorEl) return editorEl.value;
    if (isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && editorSecondary) return editorSecondary.value;
    return typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '');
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
    tab.saveFailedAsSaveAs = false;
    tab.saveError = '';
    tab.isDirty = now !== null && now !== sent;
    if (tab.isDirty) armAutoSave(tab);
    else tab.autoSaveSince = 0; // nothing unsaved is waiting any more (see scheduleAutoSave)
  }

  // Refreshes the status-bar encoding label immediately after a save (e.g. UTF-8 upgrade during recovery).
  function syncEncodingStatus(tab) {
    if (!tab || tab.id !== activeTabId) return;
    if (typeof statEncoding === 'undefined' || !statEncoding) return;
    const enc = tab.encoding || 'UTF-8';
    if (typeof lastStatEncStr !== 'undefined') lastStatEncStr = enc;
    statEncoding.textContent = enc;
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

  // What to do with a file that changed on disk when the person saves: 'saveas', 'reload' (or 'discard' when closing), 'overwrite'
  // or 'cancel'. The same modal as the close prompt, so it is never stacked on another question; no letter shortcuts, Esc cancels,
  // and Enter presses the focused button (Save as first: it destroys nothing).
  async function confirmDiskConflict(title) {
    const diffSummary = arguments.length > 1 ? arguments[1] : null;
    const opts = arguments.length > 2 && arguments[2] ? arguments[2] : null;
    const closing = Boolean(opts && opts.closing);
    const secondaryAction = closing ? 'discard' : 'reload';
    return openConfirmModal({
      busyResult: 'cancel',
      missingDomResult: 'cancel',
      cancelResult: 'cancel',
      setup(els) {
        els.message.textContent = t(closing ? 'diskConflictCloseMessage' : 'diskConflictMessage', { title: title || t('untitled') });
        els.message.style.whiteSpace = 'pre-line';
        if (els.diff) {
          els.diff.textContent = '';
          if (diffSummary && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            const header = document.createElement('div');
            header.className = 'confirm-diff-header';
            const heading = document.createElement('span');
            heading.className = 'confirm-diff-title';
            heading.textContent = t('diskConflictDiffTitle');
            const stats = document.createElement('span');
            stats.className = 'confirm-diff-stats';
            const delta = Number(diffSummary.charDelta) || 0;
            const signedChars = delta >= 0 ? `+${delta}` : String(delta);
            stats.textContent = t('diskConflictDiffStats', {
              added: Number(diffSummary.addedLines) || 0,
              removed: Number(diffSummary.removedLines) || 0,
              chars: signedChars
            });
            header.appendChild(heading);
            header.appendChild(stats);
            els.diff.appendChild(header);

            const preview = Array.isArray(diffSummary.previewLines) ? diffSummary.previewLines.slice(0, 3) : [];
            if (preview.length > 0) {
              const list = document.createElement('div');
              list.className = 'confirm-diff-lines';
              preview.forEach((entry) => {
                const row = document.createElement('div');
                const isAdd = entry && entry.type === 'add';
                row.className = `confirm-diff-line ${isAdd ? 'confirm-diff-add' : 'confirm-diff-remove'}`;
                row.textContent = `${isAdd ? '+ ' : '- '}${entry && entry.text != null ? entry.text : ''}`;
                list.appendChild(row);
              });
              els.diff.appendChild(list);
            }
            els.diff.classList.remove('hidden');
          } else {
            els.diff.classList.add('hidden');
          }
        }
        const labelled = [
          [els.save, 'diskConflictSaveAs'],
          [els.dontSave, closing ? 'diskConflictDiscardClose' : 'diskConflictReload'],
          [els.ok, 'diskConflictOverwrite'],
          [els.cancel, 'btnCancel'],
        ];
        labelled.forEach(([el, key]) => {
          if (!el) return;
          el.textContent = t(key);
          el.classList.remove('hidden');
          el.style.display = '';
        });
        // four long choices: one under the other; DOM order matches visual order so Tab follows top-to-bottom.
        reorderConfirmFooterButtons([els.save, els.dontSave, els.ok, els.cancel]);
        els.modal.classList.add('confirm-stacked');
        if (els.ok) els.ok.classList.replace('btn-primary', 'btn-secondary');
      },
      buttons(els, cleanup) {
        if (els.save) els.save.onclick = () => cleanup('saveas');
        if (els.dontSave) els.dontSave.onclick = () => cleanup(secondaryAction);
        if (els.ok) els.ok.onclick = () => cleanup('overwrite');
      },
      onKeyDown(e, els, cleanup) {
        handleConfirmModalEnterKey(e, els, cleanup, { primary: 'saveas', dontSave: secondaryAction, ok: 'overwrite' });
      },
      onCleanup(els) {
        reorderConfirmFooterButtons([els.cancel, els.dontSave, els.save, els.ok]);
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

  // Maps a tab's failed save error to a clear recovery message in the active UI language.
  function saveFailureMessage(tab) {
    const title = (tab && tab.title) || t('untitled');
    const encoding = (tab && tab.encoding) || 'UTF-8';
    const info = typeof window.DiskSync?.classifySaveError === 'function'
      ? window.DiskSync.classifySaveError(tab && tab.saveError)
      : { kind: 'io' };
    if (info.kind === 'encoding_lossy') {
      return t('saveFailureMessageEncodingLossy', { title, encoding });
    }
    const keyByKind = {
      permission_denied: 'saveFailureMessagePermission',
      locked: 'saveFailureMessageLocked',
      not_found: 'saveFailureMessageNotFound',
      disk_full: 'saveFailureMessageDiskFull',
      io: 'saveFailureMessageIo',
    };
    return t(keyByKind[info.kind] || 'saveFailureMessageIo', { title });
  }

  // Recovery dialog for a failed save: 'save_utf8' (for encoding_lossy), 'saveas', 'retry', 'cancel', or 'busy' (when #confirm-modal is already open).
  async function confirmSaveFailure(tab) {
    const info = typeof window.DiskSync?.classifySaveError === 'function'
      ? window.DiskSync.classifySaveError(tab && tab.saveError)
      : { kind: 'io' };
    const isEncodingLossy = info.kind === 'encoding_lossy';
    const primaryAction = isEncodingLossy ? 'save_utf8' : 'saveas';
    const secondaryAction = isEncodingLossy ? 'saveas' : 'retry';
    return openConfirmModal({
      busyResult: 'busy',
      missingDomResult: 'cancel',
      cancelResult: 'cancel',
      setup(els) {
        els.message.textContent = saveFailureMessage(tab);
        if (els.save) {
          els.save.textContent = isEncodingLossy ? t('saveFailureSaveUtf8') : t('saveFailureSaveAs');
          els.save.classList.remove('hidden');
          els.save.style.display = '';
        }
        if (els.dontSave) {
          els.dontSave.textContent = isEncodingLossy ? t('saveFailureSaveAs') : t('saveFailureRetry');
          els.dontSave.classList.remove('hidden');
          els.dontSave.style.display = '';
        }
        if (els.ok) {
          els.ok.classList.add('hidden');
          els.ok.style.display = 'none';
        }
        if (els.cancel) {
          els.cancel.textContent = t('btnCancel');
          els.cancel.classList.remove('hidden');
          els.cancel.style.display = '';
        }
        // DOM order matches visual order (Cancel | secondary | primary) so keyboard Tab follows left-to-right.
        reorderConfirmFooterButtons([els.cancel, els.dontSave, els.save, els.ok]);
        els.modal.classList.add('confirm-save-failure');
      },
      buttons(els, cleanup) {
        if (els.save) els.save.onclick = () => cleanup(primaryAction);
        if (els.dontSave) els.dontSave.onclick = () => cleanup(secondaryAction);
      },
      onKeyDown(e, els, cleanup) {
        handleConfirmModalEnterKey(e, els, cleanup, { primary: primaryAction, dontSave: secondaryAction });
      },
      onCleanup(els) {
        reorderConfirmFooterButtons([els.cancel, els.dontSave, els.save, els.ok]);
        els.modal.classList.remove('confirm-save-failure');
      },
      getInitialFocus(els) {
        return els.save;
      },
    });
  }

  // Opens recovery for the first failed dirty tab (preferring the active tab), then any conflicted tab, or toggles autosave when healthy.
  async function handleAutosaveStatusClick() {
    const active = getActiveTab();
    const failedTab = (active && active.saveFailed && active.isDirty)
      ? active
      : tabs.find((tb) => tb.saveFailed && tb.isDirty);
    if (failedTab) {
      if (failedTab.id !== activeTabId) selectTab(failedTab.id);
      if (confirmModalTaken()) {
        showMessage(`${t('saveError')}${goErr(failedTab.saveError || '')}`, 4000, { important: true });
        return;
      }
      const choice = await confirmSaveFailure(failedTab);
      if (choice === 'save_utf8') {
        const prevEncoding = failedTab.encoding;
        failedTab.encoding = 'UTF-8';
        const ok = await saveTab(failedTab, Boolean(failedTab.saveFailedAsSaveAs));
        if (!ok) failedTab.encoding = prevEncoding;
      } else if (choice === 'saveas') {
        await saveTab(failedTab, true);
      } else if (choice === 'retry') {
        await saveTab(failedTab, Boolean(failedTab.saveFailedAsSaveAs));
      } else if (choice === 'busy') {
        showMessage(`${t('saveError')}${goErr(failedTab.saveError || '')}`, 4000, { important: true });
      }
      return;
    }
    const conflictTab = (active && active.diskConflict)
      ? active
      : tabs.find((tb) => tb.diskConflict);
    if (conflictTab) {
      if (conflictTab.id !== activeTabId) selectTab(conflictTab.id);
      await saveTab(conflictTab, false);
      return;
    }
    toggleAutoSave();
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
      if (typeof syncTabContent === 'function') syncTabContent(tab);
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
    if (typeof window.VoiceInput?.isRecording === 'function' && window.VoiceInput.isRecording()) return false;
    const text = getTabText(tab.id);
    const raw = String(text == null ? tab.content : text).trim();
    if (raw === '' || /⦅[^⦆]*⦆/.test(raw)) return false;
    if (typeof holdsWaitingAnchor === 'function' && holdsWaitingAnchor(tab.id, raw)) return false;
    if (typeof window.NoteTitle?.analyze === 'function' && !window.NoteTitle.analyze(raw).title) return false;
    return true;
  }

  async function saveTabNow(tab, forceSaveAs, opts) {
    if (tab.id === activeTabId && editorEl) {
      tab.content = editorEl.value;
      tab._contentDirty = false;
      tab._contentDirtyEditor = null;
    } else if (isSplitMode && tab.id === secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
      tab.content = editorSecondary.value;
      tab._contentDirty = false;
      tab._contentDirtyEditor = null;
    } else if (typeof syncTabContent === 'function') {
      syncTabContent(tab);
    }
    // The file changed under this note's unsaved text: an automatic save would have to ask in the middle of typing, so it waits for
    // Ctrl+S (see flagDiskConflict).
    if (opts && opts.auto && tab.diskConflict && tab.path && !forceSaveAs) return false;
    // The last save failed: pause repeating background autosaves until the user retries or saves under another name.
    if (opts && opts.auto && tab.saveFailed && !forceSaveAs) return false;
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
          trackRecentFile(tab);
          saveSessionDebounced();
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
        const upgradeSaveAsEncoding = Boolean(
          tab.saveFailed &&
          typeof window.DiskSync?.classifySaveError === 'function' &&
          window.DiskSync.classifySaveError(tab.saveError).kind === 'encoding_lossy'
        );
        const saveAsEncoding = upgradeSaveAsEncoding ? 'UTF-8' : tab.encoding;
        const res = await withNativeDialog(() => window.backend.saveFileAs(asBody, saveAsEncoding, startAt));
        if (res && res.path) {
          if (upgradeSaveAsEncoding) tab.encoding = 'UTF-8';
          // Another tab may show this very file (Save As over an open note): it is out of date now and must not own the path too.
          const displaced = releasePathFromOtherTabs(tab, res.path);
          tab.path = res.path;
          tab.title = res.title;
          tab.isAutoTitle = false;
          rememberWritten(tab, res);
          markSavedUpTo(tab, sent);
          syncEncodingStatus(tab);
          trackRecentFile(tab);
          saveSessionDebounced();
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
          let diffSummary = null;
          if (typeof window.DiskSync?.summarizeDiff === 'function' && typeof window.backend?.readFileByPath === 'function') {
            try {
              const diskRes = await window.backend.readFileByPath(tab.path);
              if (diskRes && typeof diskRes.content === 'string') {
                diffSummary = window.DiskSync.summarizeDiff(sent, diskRes.content);
              }
            } catch (_) {
              diffSummary = null;
            }
          }
          const closing = Boolean(opts && opts.closing);
          const choice = await confirmDiskConflict(tab.title, diffSummary, { closing });
          if (choice === 'saveas') return saveTabNow(tab, true, opts);
          if (choice === 'discard' && closing) return 'discard';
          if (choice === 'reload') {
            await reloadTabFromDisk(tab, sent);
            return false;
          }
          if (choice !== 'overwrite') return false;
          res = await writeTabToItsFile(tab, true);
        }
        rememberWritten(tab, res);
        markSavedUpTo(tab, sent);
        syncEncodingStatus(tab);
        trackRecentFile(tab);
        saveSessionDebounced();
        renderTabs();
        // An automatic save is routine: its "Saved" note must not bring the dimmed status bar back every time typing pauses.
        showMessage(`${t('saveSuccess')}${tab.title}`, 2000, { quiet: !!(opts && opts.auto) });
        return true;
      }
    } catch (e) {
      const rawErr = String((e && e.message) || e || '');
      // Keep the failure visible on the tab and status bar; background autosaves pause until the user resolves it.
      tab.saveFailed = true;
      tab.saveFailedAsSaveAs = Boolean(forceSaveAs);
      tab.saveError = rawErr;
      renderTabs();
      if ((opts && opts.auto) || confirmModalTaken()) {
        showMessage(`${t('saveError')}${goErr(rawErr)}`, 4000, { important: true });
        return false;
      }
      const choice = await confirmSaveFailure(tab);
      if (choice === 'save_utf8') {
        const prevEncoding = tab.encoding;
        tab.encoding = 'UTF-8';
        const ok = await saveTabNow(tab, Boolean(forceSaveAs), opts);
        if (!ok) tab.encoding = prevEncoding;
        return ok;
      }
      if (choice === 'saveas') return saveTabNow(tab, true, opts);
      if (choice === 'retry') return saveTabNow(tab, Boolean(forceSaveAs), opts);
      if (choice === 'busy') {
        showMessage(`${t('saveError')}${goErr(rawErr)}`, 4000, { important: true });
      }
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
      // open or whose last save failed waits for an explicit action.
      if (getTab(tab.id) === tab && !tab.closePrompt && tab.isDirty && (tab.path || canAutoCreate(tab)) && !tab.diskConflict && !tab.saveFailed) {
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
  function buildPlainTextExportName(title, fallbackTitle) {
    const stripExt = (s) => String(s == null ? '' : s).trim().replace(/\.(?:md|txt)$/i, '').trim();
    const sanitize = (s) => {
      if (typeof window.NoteTitle?.sanitizeFileName === 'function') {
        return window.NoteTitle.sanitizeFileName(s);
      }
      return String(s == null ? '' : s)
        .replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/, '');
    };
    const base = sanitize(stripExt(title)) || sanitize(stripExt(fallbackTitle)) || 'untitled';
    return `${base}.txt`;
  }

  async function exportPlainText() {
    const { editor, tab } = getActivePaneTarget();
    if (!tab) return;
    const content = editor ? editor.value : (tab.content || '');

    if (!window.backend) {
      showMessage('Exported plain text (Web Mock)', 2000);
      return;
    }

    try {
      const defaultTxtName = buildPlainTextExportName(tab.title, t('untitled'));
      const encoding = tab.encoding || 'UTF-8';
      const res = await withNativeDialog(() => window.backend.exportPlainTextAs(content, encoding, defaultTxtName));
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
    const rawText = stripPreviewOnlyMarkdown(rawContent);
    if (mdInstance) {
      return mdInstance.render(rawText);
    }
    return '<pre>' + escapeHtml(rawText) + '</pre>';
  }


  async function copyAsRichText() {
    const { editor, tab } = getActivePaneTarget();
    if (!tab) return;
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

    if (window.backend?.scanFolderFiles) {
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

  const SUPPORTED_ENCODINGS = ['UTF-8', 'Shift_JIS', 'EUC-JP', 'UTF-16LE', 'UTF-16BE'];

  function setEncoding(nextEncoding) {
    const tab = getActiveTab();
    if (!tab) return false;
    const supported = typeof SUPPORTED_ENCODINGS !== 'undefined'
      ? SUPPORTED_ENCODINGS
      : ['UTF-8', 'Shift_JIS', 'EUC-JP', 'UTF-16LE', 'UTF-16BE'];
    if (typeof nextEncoding !== 'string' || !supported.includes(nextEncoding)) return false;
    const current = tab.encoding || 'UTF-8';
    if (current === nextEncoding) return false;
    tab.encoding = nextEncoding;
    if (statEncoding) statEncoding.textContent = tab.encoding;
    tab.isDirty = true;
    renderTabs();
    showMessage(t('encodingSwitched', { enc: tab.encoding }), 3000);
    return true;
  }

  let liteDownloading = false;
  let liteModelInstalled = false;
  let liteDownloadPct = 0;
  let liteInstallReqId = '';
  let liteInstallFromAskBar = false;
  let diagramDownloading = false;
  let diagramDownloadPct = 0;
  let diagramInstallReqId = '';
  let diagramInstallFromAskBar = false;
  let diagramModelInstalled = null;

  // The AI item of the status bar (its label and its popover of switches) follows the config; see status_ai.js.
  // Before status_ai.js is lazy-loaded, update the #stat-ai badge directly so startup and live language switches stay accurate.
  function refreshStatusAI() {
    if (window.StatusAI) {
      window.StatusAI.refresh();
      return;
    }
    const trigger = document.getElementById('stat-ai');
    if (!trigger) return;
    const dl = getActiveModelDownload();
    if (dl) {
      trigger.textContent = t('statAiInstalling', { pct: dl.pct });
      trigger.title = t('statAiTitleInstalling', { pct: dl.pct });
      trigger.classList.remove('status-ai-unset', 'status-ai-error', 'status-ai-paused');
      trigger.classList.add('status-ai-downloading');
      if (trigger.style && typeof trigger.style.setProperty === 'function') {
        trigger.style.setProperty('--ai-download-pct', dl.pct + '%');
      }
      trigger.removeAttribute('data-pii');
      trigger.removeAttribute('aria-label');
      trigger.removeAttribute('aria-haspopup');
      trigger.setAttribute('aria-expanded', 'false');
      return;
    }
    trigger.classList.remove('status-ai-downloading');
    if (trigger.style && typeof trigger.style.removeProperty === 'function') {
      trigger.style.removeProperty('--ai-download-pct');
    }
    const configured = !!isLlmConfigured(false);
    if (!configured) {
      trigger.textContent = t('statAiNotSet');
      trigger.title = t('statAiTitleNotSet');
      trigger.removeAttribute('data-pii');
      trigger.removeAttribute('aria-label');
      trigger.classList.add('status-ai-unset');
      trigger.classList.remove('status-ai-error', 'status-ai-paused');
      trigger.removeAttribute('aria-haspopup');
    } else {
      const textCfg = (config && config.text) || {};
      const local = !isCloudEndpoint(textCfg);
      const model = String(textCfg.model == null ? '' : textCfg.model).trim();
      trigger.textContent = t(local ? 'statAiLocal' : 'statAiCloud');
      if (local) {
        trigger.title = t('statAiTitleLocal', { model });
        trigger.removeAttribute('data-pii');
        trigger.removeAttribute('aria-label');
      } else {
        const piiOn = isPiiMaskActive();
        trigger.title = t(piiOn ? 'statAiTitleCloudPiiOn' : 'statAiTitleCloudPiiOff', { model });
        trigger.setAttribute('data-pii', piiOn ? 'on' : 'off');
        trigger.setAttribute('aria-label', t(piiOn ? 'statAiAriaCloudPiiOn' : 'statAiAriaCloudPiiOff'));
      }
      trigger.classList.remove('status-ai-unset', 'status-ai-error', 'status-ai-paused');
      trigger.setAttribute('aria-haspopup', 'dialog');
    }
    trigger.setAttribute('aria-expanded', 'false');
  }

  function getActiveModelDownload() {
    if (liteDownloading) {
      const pct = (typeof liteDownloadPct === 'number' && Number.isFinite(liteDownloadPct))
        ? Math.max(0, Math.min(99, Math.floor(liteDownloadPct)))
        : 0;
      return { kind: 'lite', pct };
    }
    if (diagramDownloading) {
      const pct = (typeof diagramDownloadPct === 'number' && Number.isFinite(diagramDownloadPct))
        ? Math.max(0, Math.min(99, Math.floor(diagramDownloadPct)))
        : 0;
      return { kind: 'diagram', pct };
    }
    return null;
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
    if (!nextEnabled) setPredictStatus('ok');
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
    const on = !!(config.general && config.general.autoSave);
    // A save that failed and has not worked since: "ON" would say the text is being kept (it is only in the tab and the session).
    const failed = tabs.some((tb) => tb.saveFailed && tb.isDirty);
    const conflicted = !failed && tabs.some((tb) => tb.diskConflict);
    if (statAutosave) {
      statAutosave.textContent = failed
        ? t('statAutosaveFailed')
        : (conflicted ? t('statAutosaveConflict') : (on ? t('statAutosaveOn') : t('statAutosaveOff')));
      statAutosave.title = failed
        ? t('statAutosaveFailedTooltip')
        : (conflicted ? t('statAutosaveConflictTooltip') : (on ? t('statAutosaveTooltip') : t('statAutosaveOffTooltip')));
      statAutosave.style.opacity = on || failed || conflicted ? '1' : '0.6';
      statAutosave.classList.toggle('status-autosave-failed', failed);
      statAutosave.classList.toggle('status-autosave-conflict', conflicted);
      statAutosave.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (statOverflowBtn) {
      statOverflowBtn.classList.toggle('status-autosave-failed', failed);
      statOverflowBtn.classList.toggle('status-autosave-conflict', conflicted);
      statOverflowBtn.title = failed
        ? t('statAutosaveFailedTooltip')
        : (conflicted ? t('statAutosaveConflictTooltip') : t('statOverflowTitle'));
    }
    if (statusOverflowMenu && !statusOverflowMenu.classList.contains('hidden') && typeof renderStatusOverflowMenu === 'function') {
      renderStatusOverflowMenu();
    }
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
        if (tb.isDirty && !tb.saveFailed) armAutoSave(tb);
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

  // The AI item of the status bar (status_ai.js): the popover holds Text prediction, Suggestions and Voice tidy-up as switches,
  // and the item says which model answers. Every toggle is the function the rest of the app already uses.
  function reopenAskBarForDownload(kind) {
    const m = _setMod();
    if (m) return m.reopenAskBarForDownload(kind);
    return ensureDeferredBootScripts().then(() => { const s = _setMod(); if (s) s.reopenAskBarForDownload(kind); });
  }

  let statusAiInitialized = false;
  let statusAiBootstrapHandler = null;
  function attachStatusAiBootstrap() {
    const trigger = document.getElementById('stat-ai');
    if (!trigger || statusAiBootstrapHandler || statusAiInitialized) return;
    statusAiBootstrapHandler = async () => {
      if (statusAiInitialized) return;
      const dl = getActiveModelDownload();
      if (dl) {
        reopenAskBarForDownload(dl.kind);
        return;
      }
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
      isLocal: (baseUrl, textCfg) => !isCloudEndpoint(textCfg || { baseUrl }),
      getDownload: getActiveModelDownload,
      isPiiActive: () => isPiiMaskActive(),
      actions: {
        prediction: toggleAutocomplete,
        voice: toggleVoiceRefine,
        pii: togglePiiMask,
        openSettings: () => {
          openSettings('model');
        },
        openPiiSettings: () => {
          openSettings('model', { scrollTo: 'cfg-pii-mask-box' });
        },
        openDownloadProgress: (kind) => {
          reopenAskBarForDownload(kind);
        },
        openHistory: openAiActivityLogModal
      }
    });
  }

  function insertDateAtCursor(targetEditor) {
    const editor = targetEditor || getActiveEditor();
    const dateStr = getFormattedDateTime('standard');
    insertTextWithUndo(dateStr, editor);
    onEditorInput(editor);
  }

  // opts.quiet: a routine note (an automatic save). It shows as usual, but while the status bar is dimmed for writing (Zen) it
  // does not bring the bar back to full opacity: that is what made the bar flash bright each time typing paused.
  // opts.quiet: routine (the automatic "Saved"): it never calls the dimmed status bar back. opts.important: a failure (something that was
  // asked for did not happen, or text is not saved): in Zen mode, where an ordinary message is not shown, it calls the status bar back
  // for as long as it is on screen. It is written out ({ important: true }) at each place, not named: several tests run these functions on
  // their own with a few names handed in, and a new name would be one more thing for each of them to supply.
  const NARROW_CHROME_BREAKPOINT = 900;
  const TOAST_COALESCE_MS = 1500;
  let toastSeq = 0;
  let floatingToastSeq = 0;
  let interactiveToastActive = false;
  let importantToastActive = false;
  let interactiveToastOpener = null;
  let interactiveToastStatLiveBackup = null;
  let interactiveToastText = '';
  let importantToastText = '';
  let interactiveToastTag = '';
  let floatingToastListenersBound = false;
  let lastNonInteractiveToast = null;

  function isInteractiveToastOpen() {
    return !!(floatingToast && interactiveToastActive && !floatingToast.classList.contains('hidden'));
  }

  function isImportantToastOpen() {
    return !!(floatingToast && importantToastActive && !floatingToast.classList.contains('hidden'));
  }

  function notifyFloatingToastClosed() {
    typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.notifyClose?.('floating-toast');
  }

  function isFocusInsideFloatingToast() {
    const active = document && document.activeElement;
    return !!(floatingToast && active && typeof floatingToast.contains === 'function' && floatingToast.contains(active));
  }

  function rememberToastOpener(candidate) {
    const target = candidate !== undefined ? candidate : (document ? document.activeElement : null);
    if (!target || target === document.body || target === document.documentElement) return;
    if (floatingToast && typeof floatingToast.contains === 'function' && floatingToast.contains(target)) return;
    interactiveToastOpener = target;
  }

  function pauseStatMessageLive() {
    if (!statMessage) return;
    if (interactiveToastStatLiveBackup === null) {
      interactiveToastStatLiveBackup = statMessage.getAttribute('aria-live');
    }
    statMessage.setAttribute('aria-live', 'off');
  }

  function restoreStatMessageLive() {
    if (!statMessage) return;
    if (interactiveToastStatLiveBackup !== null) {
      statMessage.setAttribute('aria-live', interactiveToastStatLiveBackup);
    } else if (statMessage.getAttribute('aria-live') === 'off') {
      statMessage.setAttribute('aria-live', 'polite');
    }
    interactiveToastStatLiveBackup = null;
  }

  function canRestoreFocusTo(el) {
    if (!el || el.isConnected === false || typeof el.focus !== 'function') return false;
    if (el === document.body || el === document.documentElement) return false;
    if (floatingToast && typeof floatingToast.contains === 'function' && floatingToast.contains(el)) return false;
    if (el.disabled) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    return true;
  }

  function getTopOpenModal() {
    if (!document) return null;
    if (typeof document.querySelectorAll === 'function') {
      const list = Array.prototype.filter.call(
        document.querySelectorAll('.modal-backdrop:not(.hidden), [data-a11y-dialog="true"]:not(.hidden)'),
        (el) => el && !(typeof el.closest === 'function' && el.closest('.hidden'))
      );
      if (list.length > 0) return list[list.length - 1];
    }
    if (typeof document.querySelector === 'function') {
      return document.querySelector('.modal-backdrop:not(.hidden)');
    }
    return null;
  }

  function findModalFocusTarget(modal) {
    if (!modal) return null;
    const selector = (typeof window !== 'undefined' && window.A11y && window.A11y.FOCUSABLE)
      || 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), details > summary:first-of-type, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';
    if (typeof modal.querySelectorAll === 'function') {
      const items = modal.querySelectorAll(selector);
      for (let i = 0; i < items.length; i++) {
        if (canRestoreFocusTo(items[i])) return items[i];
      }
    }
    const card = typeof modal.querySelector === 'function' ? modal.querySelector('.modal-card') : null;
    if (canRestoreFocusTo(card)) return card;
    return canRestoreFocusTo(modal) ? modal : null;
  }

  function restoreToastFocus(preferredEl) {
    const topModal = getTopOpenModal();
    if (topModal) {
      if (preferredEl && typeof topModal.contains === 'function' && topModal.contains(preferredEl) && canRestoreFocusTo(preferredEl)) {
        preferredEl.focus();
        return preferredEl;
      }
      const modalTarget = findModalFocusTarget(topModal);
      if (modalTarget && typeof modalTarget.focus === 'function') {
        modalTarget.focus();
        return modalTarget;
      }
      return null;
    }
    if (canRestoreFocusTo(preferredEl)) {
      preferredEl.focus();
      return preferredEl;
    }
    const fallback = (typeof getActiveEditor === 'function' && getActiveEditor())
      || (document && typeof document.getElementById === 'function' ? document.getElementById('editor') : null);
    if (fallback && typeof fallback.focus === 'function') {
      fallback.focus();
      return fallback;
    }
    return null;
  }

  function shouldRestoreFocusAfterAction() {
    if (document && typeof document.querySelector === 'function' && document.querySelector('.modal-backdrop:not(.hidden)')) {
      return false;
    }
    const active = document ? document.activeElement : null;
    if (!active || active === document.body || active === document.documentElement) return true;
    if (floatingToast && typeof floatingToast.contains === 'function' && floatingToast.contains(active)) return true;
    return false;
  }

  function dismissFloatingToast(opts) {
    const opener = interactiveToastOpener;
    const hadFocus = isFocusInsideFloatingToast();
    const prevText = interactiveToastText || importantToastText;
    ++floatingToastSeq;
    interactiveToastActive = false;
    importantToastActive = false;
    interactiveToastOpener = null;
    interactiveToastText = '';
    importantToastText = '';
    interactiveToastTag = '';
    lastNonInteractiveToast = null;

    if (floatingToast) {
      floatingToast.textContent = '';
      floatingToast.classList.remove('floating-toast-important', 'floating-toast-interactive');
      floatingToast.classList.add('hidden');
      floatingToast.setAttribute('aria-hidden', 'true');
      floatingToast.style.bottom = '';
    }
    notifyFloatingToastClosed();
    if (statMessage) {
      statMessage.removeAttribute('data-toast-active');
      if (prevText && statMessage.textContent === prevText) {
        statMessage.textContent = '';
        statMessage.title = '';
        statMessage.removeAttribute('data-quiet');
        statMessage.removeAttribute('data-important');
      }
    }
    restoreStatMessageLive();

    if (opts && opts.restoreFocus && (hadFocus || !document.activeElement || document.activeElement === document.body || document.activeElement === document.documentElement)) {
      restoreToastFocus(opener);
    }
  }

  function dismissFloatingToastByTag(tag) {
    if (!tag || !isInteractiveToastOpen() || interactiveToastTag !== tag) return false;
    dismissFloatingToast({ restoreFocus: false });
    return true;
  }

  function ensureFloatingToastListeners() {
    if (!floatingToast || floatingToastListenersBound || typeof floatingToast.addEventListener !== 'function') return;
    floatingToastListenersBound = true;
    floatingToast.addEventListener('focusin', (e) => {
      if (e && e.relatedTarget) rememberToastOpener(e.relatedTarget);
    });
    floatingToast.addEventListener('keydown', (e) => {
      if (!e || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && isInteractiveToastOpen()) {
        e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        dismissFloatingToast({ restoreFocus: true });
      }
    });
  }

  function syncFloatingToastOffset() {
    if (!floatingToast) return;
    const layout = typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout;
    if (layout?.recalculate) { layout.recalculate(); return; }
    floatingToast.style.bottom = '';
  }

  function scheduleToastExpiry(seq, fSeq, text, duration) {
    setTimeout(() => {
      if (fSeq !== 0 && fSeq === floatingToastSeq) {
        importantToastActive = false;
        importantToastText = '';
        if (floatingToast && !interactiveToastActive) {
          const wasVisible = !floatingToast.classList.contains('hidden');
          floatingToast.textContent = '';
          floatingToast.classList.remove('floating-toast-important', 'floating-toast-interactive');
          floatingToast.classList.add('hidden');
          floatingToast.setAttribute('aria-hidden', 'true');
          floatingToast.style.bottom = '';
          if (wasVisible) notifyFloatingToastClosed();
        }
        if (statMessage && !interactiveToastActive) {
          statMessage.removeAttribute('data-toast-active');
        }
        if (lastNonInteractiveToast && lastNonInteractiveToast.fSeq === fSeq) {
          lastNonInteractiveToast = null;
        }
      }
      if (seq === toastSeq && statMessage.textContent === text) {
        statMessage.textContent = '';
        statMessage.title = '';
        statMessage.removeAttribute('data-quiet');
        statMessage.removeAttribute('data-important');
        if (!isInteractiveToastOpen() && !isImportantToastOpen()) {
          statMessage.removeAttribute('data-toast-active');
        }
        if (lastNonInteractiveToast && lastNonInteractiveToast.seq === seq) {
          lastNonInteractiveToast = null;
        }
      }
    }, duration || 2500);
  }

  function showMessage(msg, duration, opts) {
    const text = String(msg == null ? '' : msg);
    const trimmed = text.trim();
    const isImportant = !!(opts && opts.important);
    const isQuiet = !!(opts && opts.quiet);
    const actions = [];
    if (opts && Array.isArray(opts.actions)) {
      opts.actions.forEach((a) => {
        if (a && typeof a.onClick === 'function') actions.push(a);
      });
    } else if (opts && opts.action && typeof opts.action.onClick === 'function') {
      actions.push(opts.action);
    }
    const hasActions = actions.length > 0;
    const isInteractive = !!(floatingToast && hasActions && trimmed.length > 0);
    const keepActiveProtectedToast = !isInteractive && !isImportant && (isInteractiveToastOpen() || isImportantToastOpen());

    const isZen = document.body && document.body.classList.contains('zen-mode');
    const isNarrow = typeof window !== 'undefined' && window.innerWidth <= NARROW_CHROME_BREAKPOINT;
    const hasOpenModal = !!getTopOpenModal();
    const shouldFloat = !!(floatingToast && trimmed.length > 0 && (isImportant || hasActions || (isNarrow && !isZen) || (hasOpenModal && !isQuiet)));
    const ownsFloatingToast = !!(floatingToast && !keepActiveProtectedToast && shouldFloat);
    const now = Date.now();

    if (!isInteractive && trimmed.length > 0 && lastNonInteractiveToast &&
        lastNonInteractiveToast.text === text &&
        lastNonInteractiveToast.isImportant === isImportant &&
        lastNonInteractiveToast.isQuiet === isQuiet &&
        lastNonInteractiveToast.ownsFloatingToast === ownsFloatingToast &&
        (now - lastNonInteractiveToast.at) < TOAST_COALESCE_MS &&
        statMessage && statMessage.textContent === text &&
        (!ownsFloatingToast || (!floatingToast.classList.contains('hidden') && !interactiveToastActive && floatingToast.textContent === text))) {
      const seq = ++toastSeq;
      const fSeq = ownsFloatingToast ? ++floatingToastSeq : 0;
      lastNonInteractiveToast.at = now;
      lastNonInteractiveToast.seq = seq;
      lastNonInteractiveToast.fSeq = fSeq;
      scheduleToastExpiry(seq, fSeq, text, duration);
      return;
    }

    const seq = ++toastSeq;
    let fSeq = 0;

    if (isInteractive) {
      pauseStatMessageLive();
      importantToastActive = false;
      importantToastText = '';
      lastNonInteractiveToast = null;
    } else if (!keepActiveProtectedToast && interactiveToastActive) {
      const opener = interactiveToastOpener;
      const hadFocus = isFocusInsideFloatingToast();
      interactiveToastActive = false;
      interactiveToastOpener = null;
      interactiveToastText = '';
      interactiveToastTag = '';
      restoreStatMessageLive();
      if (hadFocus) restoreToastFocus(opener);
    }

    const toastActive = keepActiveProtectedToast || shouldFloat;

    // The marks first, the text last: the status bar watches the text (css/chrome.css and js/chrome_overlay.js read both).
    if (isQuiet) statMessage.setAttribute('data-quiet', ''); else statMessage.removeAttribute('data-quiet');
    if (isImportant) statMessage.setAttribute('data-important', ''); else statMessage.removeAttribute('data-important');
    if (toastActive) statMessage.setAttribute('data-toast-active', ''); else statMessage.removeAttribute('data-toast-active');
    statMessage.textContent = text;
    statMessage.title = text;

    if (floatingToast && !keepActiveProtectedToast) {
      if (shouldFloat) {
        floatingToast.textContent = '';
        floatingToast.classList.toggle('floating-toast-important', isImportant);
        floatingToast.classList.toggle('floating-toast-interactive', isInteractive);
        if (isInteractive) {
          ++floatingToastSeq;
          ensureFloatingToastListeners();
          rememberToastOpener();
          interactiveToastActive = true;
          interactiveToastText = text;
          interactiveToastTag = (opts && typeof opts.tag === 'string') ? opts.tag : '';
          const span = document.createElement('span');
          span.className = 'floating-toast-text';
          span.textContent = text;
          floatingToast.appendChild(span);
          const actionsWrap = document.createElement('span');
          actionsWrap.className = 'floating-toast-actions';
          actions.forEach((act) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = act.secondary ? 'floating-toast-action floating-toast-action-secondary' : 'floating-toast-action';
            btn.textContent = act.label || '';
            btn.addEventListener('click', () => {
              const opener = interactiveToastOpener;
              const hadFocus = isFocusInsideFloatingToast();
              dismissFloatingToast({ restoreFocus: false });
              act.onClick();
              if (hadFocus && shouldRestoreFocusAfterAction()) {
                restoreToastFocus(opener);
              }
            });
            actionsWrap.appendChild(btn);
          });
          floatingToast.appendChild(actionsWrap);
          const closeLabel = typeof t === 'function' ? t('dialogClose') : 'Close';
          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'floating-toast-close';
          closeBtn.setAttribute('aria-label', closeLabel);
          closeBtn.setAttribute('title', closeLabel);
          closeBtn.setAttribute('data-i18n-aria-label', 'dialogClose');
          closeBtn.setAttribute('data-i18n-title', 'dialogClose');
          closeBtn.textContent = '✕';
          closeBtn.addEventListener('click', () => {
            dismissFloatingToast({ restoreFocus: true });
          });
          floatingToast.appendChild(closeBtn);
          floatingToast.setAttribute('aria-hidden', 'false');
          if (typeof window !== 'undefined' && typeof window.A11y?.announce === 'function') {
            window.A11y.announce(trimmed, isImportant ? 'assertive' : 'polite');
          }
        } else {
          fSeq = ++floatingToastSeq;
          importantToastActive = isImportant;
          importantToastText = isImportant ? text : '';
          floatingToast.textContent = text;
          floatingToast.setAttribute('aria-hidden', 'true');
        }
        floatingToast.classList.remove('hidden');
        syncFloatingToastOffset();
      } else {
        const wasVisible = !floatingToast.classList.contains('hidden');
        ++floatingToastSeq;
        importantToastActive = false;
        importantToastText = '';
        floatingToast.textContent = '';
        floatingToast.classList.remove('floating-toast-important', 'floating-toast-interactive');
        floatingToast.classList.add('hidden');
        floatingToast.setAttribute('aria-hidden', 'true');
        floatingToast.style.bottom = '';
        if (wasVisible) notifyFloatingToastClosed();
      }
    }

    if (isInteractive) {
      return;
    }

    lastNonInteractiveToast = trimmed.length > 0
      ? { text, isImportant, isQuiet, ownsFloatingToast, at: now, seq, fSeq }
      : null;

    scheduleToastExpiry(seq, fSeq, text, duration);
  }
  // Exposed so helper modules can surface their own status toasts
  // (e.g. "no slot found" / "already running") through the same status-bar message
  // area, the same way getCharPixelCoords is shared.
  window.showMessage = showMessage;

  // A message or structured RPC Error from the backend in the active UI language (see go_text.js).
  function goErr(err) {
    const lang = (config.general && config.general.language) || 'en';
    if (typeof window.GoText?.localizeError === 'function') {
      return window.GoText.localizeError(err, lang, t);
    }
    return err && typeof err === 'object' ? String(err.message || err) : String(err == null ? '' : err);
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
    let cachedSelStart;
    let cachedSelEnd;
    let cachedVal;
    if (tab && editor) {
      const ve = editor.__sykiVirtualEditor || null;
      const biHint = editor === getActiveEditor() ? pendingBeforeInput.get(editor) : null;
      const biActive = !!(biHint && biHint.active);
      const biStart = biActive ? biHint.start : -1;
      const lastEdit = ve ? ve.getLastEdit() : null;
      if (ve) {
        tab._contentDirty = true;
        tab._contentDirtyEditor = editor;
        lastLineCountText = null;
      } else {
        cachedVal = editor.value;
        tab.content = cachedVal;
        tab._contentDirty = false;
        tab._contentDirtyEditor = null;
        if (biActive) {
          noteStatusLineEdit(cachedVal, biStart);
        } else {
          lastLineCountText = null;
        }
      }
      cachedSelStart = editor.selectionStart;
      cachedSelEnd = editor.selectionEnd;
      recordAutoHistory(editor, tab, cachedSelStart, cachedSelEnd);
      if (!tab.isDirty) {
        tab.isDirty = true;
        patchTabItem(tab.id); // the dot, once; nothing here runs again for the next keystroke
      }

      // Zero-Taxonomy: If tab is unfiled/untitled, update tab title dynamically from 1st line
      const editFromKnown = !!(biActive || lastEdit);
      const editFrom = biActive ? biStart : (lastEdit ? lastEdit.pos : -1);
      if (tab.isAutoTitle && !tab.path && (!editFromKnown || editFrom < 1024 || typeof tab._lastTitleHead !== 'string')) {
        if (ve) {
          const headSlice = ve.slice(0, 1024);
          if (typeof tab._lastTitleHead !== 'string' || tab._lastTitleHead !== headSlice) {
            syncAutoTitleFromHead(tab, headSlice);
          }
        } else {
          const headLen = cachedVal.length < 1024 ? cachedVal.length : 1024;
          if (typeof tab._lastTitleHead !== 'string' || tab._lastTitleHead.length !== headLen || !cachedVal.startsWith(tab._lastTitleHead)) {
            syncAutoTitleFromHead(tab, cachedVal.slice(0, 1024));
          }
        }
      }

      // Sync between primary and secondary editor if editing the same note
      if (isSplitMode && secondaryViewMode === 'editor' && secondaryTabId === activeTabId) {
        const liveVal = ve ? (typeof syncTabContent === 'function' ? syncTabContent(tab, editor) : editor.value) : cachedVal;
        if (editor === editorEl && editorSecondary && editorSecondary.value !== liveVal) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        } else if (editor === editorSecondary && editorEl && editorEl.value !== liveVal) {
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
      if (editor === editorEl && typeof cachedSelStart === 'number') {
        triggerAutocompleteDebounced(cachedSelStart, cachedSelEnd, cachedVal);
      } else {
        triggerAutocompleteDebounced();
      }
    }
    syncCodeBlockIMEMode(editor);

    // Schedule debounced passive Find refresh when Find bar is visible and editor search is active
    if (typeof findReplaceBar !== 'undefined' && findReplaceBar && !findReplaceBar.classList.contains('hidden') &&
        typeof findInput !== 'undefined' && findInput && findInput.value &&
        !(typeof isPreviewFindActive === 'function' && isPreviewFindActive()) &&
        typeof searchMatchesDebounced === 'function') {
      searchMatchesDebounced({ passive: true });
    }

    // Schedule background memory trimming when editing idles
    scheduleMemoryTrim();

  }

  editorEl.addEventListener('beforeinput', (e) => {
    captureBeforeInputHint(editorEl, e);
  });

  function clearCompositionState(editor) {
    if (editor) pendingCompositionSnap.delete(editor);
    const other = editor === editorEl ? editorSecondary : (editor === editorSecondary ? editorEl : null);
    isComposing = !!(other && other.__sykiVirtualEditor && other.__sykiVirtualEditor.isComposing);
  }

  editorEl.addEventListener('compositionstart', () => {
    isComposing = true;
    if (tabUndoHistory && activeTabId) tabUndoHistory.flush(activeTabId);
    const ve = editorEl.__sykiVirtualEditor;
    pendingCompositionSnap.set(editorEl, {
      text: ve ? null : editorEl.value,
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

  function commitImeComposition(editor, tabId, scrollTop, e, offerRetype) {
    isComposing = false;
    const compSnap = pendingCompositionSnap.get(editor);
    pendingCompositionSnap.delete(editor);
    const ve = editor.__sykiVirtualEditor;
    const committedSel = { start: editor.selectionStart, end: editor.selectionEnd };
    const compScrollTop = compSnap ? compSnap.scrollTop : scrollTop;
    let committedText = null;
    const rec = (text, prevText, selBefore, selAfter, snapScrollTop) => {
      tabUndoHistory.record(tabId, text, { prevText, selBefore, selAfter, scrollTop: snapScrollTop, atomic: true });
    };
    const tryDelta = (selBefore, selAfter, snapScrollTop) => {
      if (!ve || !ve.consumeLastEdit || !tabUndoHistory.recordDelta) return null;
      const d = ve.consumeLastEdit();
      if (!d) return null;
      if (!d.removed.length && !d.inserted.length) return true;
      return tabUndoHistory.recordDelta(tabId, d, {
        selBefore: selBefore || d.selBefore,
        selAfter,
        scrollTop: snapScrollTop,
        atomic: true,
      }) ? true : d;
    };
    if (tabUndoHistory && tabId) {
      const r = tryDelta(compSnap && compSnap.sel, committedSel, compScrollTop);
      if (r !== true) {
        committedText = editor.value;
        const last = tabUndoHistory.getLastText(tabId);
        const prevText = compSnap && typeof compSnap.text === 'string'
          ? compSnap.text
          : typeof last === 'string'
            ? last
            : (r ? committedText.slice(0, r.pos) + r.removed + committedText.slice(r.newEnd) : '');
        rec(committedText, prevText, compSnap ? compSnap.sel : undefined, committedSel, compScrollTop);
      }
    }
    let guardHandled = false;
    suppressAutoHistoryDepth++;
    try {
      guardHandled = !!handleZenkakuGuardOnCompositionEnd(editor, e && e.data);
      if (typeof offerRetype === 'function') offerRetype(e && e.data);
      if (!guardHandled) {
        onEditorInput(editor, getTab(tabId), false);
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (guardHandled && tabUndoHistory && tabId) {
      const afterSel = { start: editor.selectionStart, end: editor.selectionEnd };
      if (tryDelta(committedSel, afterSel, scrollTop) !== true) {
        const afterGuardText = editor.value;
        const prevGuardText = committedText !== null ? committedText : tabUndoHistory.getLastText(tabId);
        if (typeof prevGuardText !== 'string' || afterGuardText !== prevGuardText) {
          rec(afterGuardText, typeof prevGuardText === 'string' ? prevGuardText : '', committedSel, afterSel, scrollTop);
        }
      }
    }
    if (agentBridge) {
      agentBridge.flushPendingLoopNoteSyncs();
      agentBridge.scheduleLiveLoopInstructionSync(getTab(tabId));
    }
    triggerCursorAuraDebounced();
  }

  editorEl.addEventListener('compositionend', (e) => {
    commitImeComposition(editorEl, activeTabId, cachedPrimaryScrollTop, e, offerEnglishRetype);
  });

  editorEl.addEventListener('compositionreset', () => {
    clearCompositionState(editorEl);
  });

  function updateImeGuardianFenceCacheOnInput(editor, e) {
    if (!imeGuardianInstance || !imeGuardianInstance.applySimpleEdit) return;
    if (imeGuardianInstance._fenceText === null && !imeGuardianInstance._fenceBuffer) return;
    if (editor && editor.__sykiVirtualEditor) {
      const ve = editor.__sykiVirtualEditor;
      const lastEdit = typeof ve.getLastEdit === 'function' ? ve.getLastEdit() : null;
      if (lastEdit && ve.buffer && imeGuardianInstance._fenceBuffer === ve.buffer) {
        imeGuardianInstance.applySimpleEdit(ve.buffer, lastEdit.pos, lastEdit.removed, lastEdit.inserted, lastEdit.version);
      } else {
        imeGuardianInstance.invalidateFenceCache();
      }
      return;
    }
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
    if (isComposing || isApplyingUndoRedo || isMirroringEditor) return; // Native IME composition runs at full speed without JS interference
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
  const boundLayoutScrollContainers = new WeakSet();
  function getLayoutScrollContainers(refresh) {
    if (refresh || !layoutScrollContainers) {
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

  function bindLayoutContainerScrollGuards(refresh) {
    const containers = getLayoutScrollContainers(refresh);
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (!c || typeof c.addEventListener !== 'function' || boundLayoutScrollContainers.has(c)) continue;
      boundLayoutScrollContainers.add(c);
      c.addEventListener('scroll', () => {
        if (c.scrollTop !== 0) c.scrollTop = 0;
        if (c.scrollLeft !== 0) c.scrollLeft = 0;
      }, { passive: true });
    }
  }
  bindLayoutContainerScrollGuards();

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
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
  });
  editorEl.addEventListener('scroll', () => {
    const st = editorEl.scrollTop || 0;
    cachedPrimaryScrollTop = st;
    if (!editorEl.__sykiVirtualEditor) {
      lineNumbersEl.scrollTop = st;
      lastSyncedPrimaryGutterScrollTop = st;
    }
    if (ghostSuggestion) syncGhostScroll();
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }, { passive: true });
  editorEl.addEventListener('focus', () => {
    activePane = 'primary';
    updatePaneFocusClasses();
    if (findReplaceBar && !findReplaceBar.classList.contains('hidden') && !isPreviewMode) {
      searchMatches({ passive: true });
    }
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
    warmEditorToolsLazily();
  });
  editorEl.addEventListener('blur', () => {
    clearCompositionState(editorEl);
    hideCursorAura(true);
  });
  window.addEventListener('blur', () => {
    clearCompositionState(editorEl);
    if (editorSecondary) clearCompositionState(editorSecondary);
    hideCursorAura(true);
  });

  // Secondary Editor Event Listeners (Zero overhead when not in split mode; bound lazily on mount)
  function bindSecondaryEditorListeners() {
  if (editorSecondary) {
    editorSecondary.addEventListener('beforeinput', (e) => {
      captureBeforeInputHint(editorSecondary, e);
    });
    editorSecondary.addEventListener('compositionstart', () => {
      isComposing = true;
      if (tabUndoHistory && secondaryTabId) tabUndoHistory.flush(secondaryTabId);
      const ve = editorSecondary.__sykiVirtualEditor;
      pendingCompositionSnap.set(editorSecondary, {
        text: ve ? null : editorSecondary.value,
        sel: { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd },
        scrollTop: cachedSecondaryScrollTop,
      });
      hideCursorAura(true);
    });
    editorSecondary.addEventListener('compositionend', (e) => {
      commitImeComposition(editorSecondary, secondaryTabId, cachedSecondaryScrollTop, e, null);
    });
    editorSecondary.addEventListener('compositionreset', () => {
      clearCompositionState(editorSecondary);
    });
    editorSecondary.addEventListener('input', (e) => {
      if (isComposing || isApplyingUndoRedo || isMirroringEditor) return;
      updateImeGuardianFenceCacheOnInput(editorSecondary, e);
      const secTab = getTab(secondaryTabId);
      onEditorInput(editorSecondary, secTab, false);
      if (agentBridge) agentBridge.scheduleLiveLoopInstructionSync(secTab);
      triggerCursorAuraDebounced();
    });

    editorSecondary.addEventListener('scroll', () => {
      const st = editorSecondary.scrollTop || 0;
      cachedSecondaryScrollTop = st;
      if (secondaryLineNumbers && !editorSecondary.__sykiVirtualEditor) {
        secondaryLineNumbers.scrollTop = st;
        lastSyncedSecondaryGutterScrollTop = st;
      }
      hideCursorAura(true);
      triggerCursorAuraDebounced();
    }, { passive: true });

    editorSecondary.addEventListener('focus', () => {
      activePane = 'secondary';
      updatePaneFocusClasses();
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden') && !isPreviewMode) {
        searchMatches({ passive: true });
      }
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
      warmEditorToolsLazily();
    });

    editorSecondary.addEventListener('click', () => {
      activePane = 'secondary';
      syncCodeBlockIMEMode(editorSecondary);
      updatePaneFocusClasses();
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
    });
    editorSecondary.addEventListener('click', (e) => {
      if (agentBridge && agentBridge.handleEditorClick(editorSecondary, e)) { e.preventDefault(); return; }
      if (window.VoiceInput && window.VoiceInput.handleEditorClick(editorSecondary, e)) { e.preventDefault(); return; }
      if (window.FileAnchor && window.FileAnchor.handleEditorClick(editorSecondary, e)) { e.preventDefault(); }
    });

    editorSecondary.addEventListener('keyup', (e) => {
      if (isComposing) return;
      activePane = 'secondary';
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
      const k = e && e.key;
      if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown' ||
          k === 'Home' || k === 'End' || k === 'PageUp' || k === 'PageDown') {
        syncCodeBlockIMEMode(editorSecondary);
      }
    });

    editorSecondary.addEventListener('select', () => {
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
    });

    editorSecondary.addEventListener('blur', () => {
      clearCompositionState(editorSecondary);
      hideCursorAura(true);
    });

    // Smart Enter list continuation, Tab/Shift+Tab indent-unindent, and selection auto-pairing
    // parity with the primary editor. Ghost text / IME suggestion acceptance is deliberately
    // NOT wired here: that overlay (#ghost-overlay) only ever renders over the primary pane.
    editorSecondary.addEventListener('keydown', (e) => {
      if (isImeComposingKey(e) || isComposing) return;
      if (handleUndoRedoKeydown(editorSecondary, e)) return;
      if (handleEditorSmartKeydown(editorSecondary, e)) return;
      const isTabKey = e.key === 'Tab' || e.code === 'Tab';
      if (isTabKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        applyTabIndent(editorSecondary, e);
      }
    });

    editorSecondary.addEventListener('paste', (e) => handleEditorPaste(e, editorSecondary));
  }
  }
  bindSecondaryEditorListeners();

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
      if (typeof window.FileAnchor?.handleDrop === 'function') {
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
      if (!(typeof window.backend?.saveAsset === 'function')) {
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

    if (!e.ctrlKey && !e.metaKey && !e.altKey && window.MarkdownEditing) {
      const k = e.key;
      if (k === '"' || k === "'" || k === '`' || k === '(' || k === '[' || k === '{' || k === '*' || k === '_' || k === '~') {
        if (ed.selectionStart < ed.selectionEnd) {
          const paired = window.MarkdownEditing.computeSelectionAutoPair(ed.value, ed.selectionStart, ed.selectionEnd, k);
          if (paired) {
            e.preventDefault();
            applyMarkdownEditResult(ed, paired);
            return true;
          }
        }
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
    if (isImeComposingKey(e) || isComposing) return;

    if (handleUndoRedoKeydown(editorEl, e)) return;
    if (handleEditorSmartKeydown(editorEl, e)) return;

    const isTabKey = e.key === 'Tab' || e.code === 'Tab';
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
    refreshEditorFontMetrics();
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
  // Defer initial gutter measurement/observation until after first paint so boot avoids synchronous getComputedStyle().
  let gutterObserversBound = false;
  function bindGutterObserversOnce() {
    if (gutterObserversBound) return;
    gutterObserversBound = true;
    applyFontSize(currentFontSize, false);
    if (typeof ResizeObserver === 'function') {
      let gutterResizeTimer = null;
      let gutterResizeInit = true;
      gutterResizeObserver = new ResizeObserver((entries) => {
        if (gutterResizeInit) {
          gutterResizeInit = false;
          return;
        }
        measureGhostGutter();
        if (window.LineGutter?.invalidate) {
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
  }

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
  function initChromeOverlay() {
    if (chromeOverlay) return chromeOverlay;
    if (!(typeof window !== 'undefined' && typeof window.ChromeOverlay?.create === 'function')) {
      return null;
    }
    chromeOverlay = window.ChromeOverlay.create({
      isEditor: (node) => node === editorEl || (!!editorEl && typeof editorEl.contains === 'function' && editorEl.contains(node)) || (!!editorSecondary && (node === editorSecondary || (typeof editorSecondary.contains === 'function' && editorSecondary.contains(node)))),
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
      toast: () => (isInteractiveToastOpen() ? floatingToast : null),
      focusNote: () => { const ed = getActiveEditor(); if (ed) ed.focus(); }
    });
    if (chromeOverlayAutoHide !== null) {
      chromeOverlay.configure({ autoHide: chromeOverlayAutoHide });
    }
    const isZen = chromeOverlayZen || (typeof document !== 'undefined' && document.body && document.body.classList.contains('zen-mode'));
    if (isZen) {
      chromeOverlay.setZen(true);
    }
    return chromeOverlay;
  }

  function initBottomLayout() {
    if (bottomLayoutReady) return getBottomLayout();
    const bl = getBottomLayout();
    if (!bl) return null;
    bottomLayoutReady = true;
    if (typeof bl.start === 'function') bl.start();
    if (typeof bl.register === 'function') {
      bl.register('floating-toast', {
        priority: 40,
        getEl: () => floatingToast,
        isOpen: () => !!(floatingToast && !floatingToast.classList.contains('hidden'))
      });
      bl.register('inline-prompt-bar', {
        priority: 10,
        getEl: () => inlinePromptBar || document.getElementById('inline-prompt-bar'),
        isOpen: () => {
          const el = inlinePromptBar || document.getElementById('inline-prompt-bar');
          return !!(el && !el.classList.contains('hidden') && el.classList.contains('panel-dock-bottom'));
        }
      });
      bl.register('cli-filter-bar', {
        priority: 10,
        getEl: () => cliFilterBar || document.getElementById('cli-filter-bar'),
        isOpen: () => {
          const el = cliFilterBar || document.getElementById('cli-filter-bar');
          return !!(el && !el.classList.contains('hidden'));
        }
      });
      if (statOverflowBtn && statusOverflowMenu) {
        bl.register('status-overflow-menu', {
          priority: 20,
          group: 'right-popover',
          getEl: () => statusOverflowMenu,
          isOpen: () => !statusOverflowMenu.classList.contains('hidden'),
          close: closeStatusOverflow,
          baseBottom: (liveBottom) => {
            const r = statOverflowBtn.getBoundingClientRect();
            const minBottom = (liveBottom || 0) + 6;
            return r && r.height > 0 ? Math.max(minBottom, Math.round(window.innerHeight - r.top + 6)) : minBottom;
          }
        });
      }
    }
    if (typeof bl.recalculate === 'function') bl.recalculate();
    return bl;
  }

  initChromeOverlay();
  initBottomLayout();

  // --- Zen Mode (Distraction-Free Focus): the permanent switch (Shift+F11). The text keeps its (wider) margins; the header and the
  // status bar stay away until the pointer waits at the top / bottom edge, focus goes into them (F6), a failure is reported or a
  // recording runs (js/chrome_overlay.js, css/chrome.css). An ordinary status message is not shown (it stays in the live region). ---
  function toggleZenMode() {
    const isZen = document.body.classList.toggle('zen-mode');
    chromeOverlayZen = isZen;
    const ov = chromeOverlay || initChromeOverlay();
    if (ov) {
      ov.setZen(isZen);
    } else if (typeof ensureDeferredBootScripts === 'function' && typeof window !== 'undefined' && window.__bootDeferredURL && !window.__bootDeferredJSLoaded) {
      ensureDeferredBootScripts().catch(() => {});
    }
    // The text's margin changed (css/chrome.css, body.zen-mode): the hidden copies that measure where a character is must measure again
    invalidateCharPixelMirrors();
    if (window.FileAnchor?.scheduleMarks) window.FileAnchor.scheduleMarks();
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
    const isTopBar = !!(config.general && config.general.tabBarTop);
    if (wasPinned && !isTabsPinned) closeStripsAfterUnpin();
    document.body.classList.toggle('tabs-pinned', isTabsPinned && !isTopBar);
    if (isTabsPinned && tabDock) { tabDock.destroy(); tabDock = null; tabDockLoading = false; }
    if (tabIndexLeft) tabIndexLeft.classList.toggle('is-pinned', isTabsPinned && !isTopBar);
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
    if (window.backend?.toggleFullscreen) {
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
  // js/immersive_exit.js is deferred out of the boot bundle: set up here when present, else once the deferred scripts land.
  let immersiveExitReady = false;
  function initImmersiveExit() {
    if (immersiveExitReady || !window.ImmersiveExit) return;
    immersiveExitReady = true;
    const immersiveExit = window.ImmersiveExit.create({
      document: document,
      window: window,
      label: t('immersiveExitTitle'),
      isImmersive: () => document.body.classList.contains('zen-mode') || document.body.classList.contains('is-fullscreen'),
      isSuppressed: () => window.ImmersiveExit.isOverlaySuppressed(document, window),
      onExit: () => {
        if (document.body.classList.contains('is-fullscreen')) toggleFullscreen();
        if (document.body.classList.contains('zen-mode')) toggleZenMode();
        refocusEditor();
      }
    });
    immersiveExit.ensure(); // in the page from the start, so that Tab can reach it too
  }
  initImmersiveExit();
  document.addEventListener('fullscreenchange', syncFullscreenState);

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
    const bl = typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout;
    if (bl?.recalculate) bl.recalculate();
    else if (typeof syncFloatingToastOffset === 'function') syncFloatingToastOffset();
  }

  // Ctrl+L / Ctrl+K: when focus leaves the bar (a click in the note, Tab away) it closes after a 0.4 s grace and a 0.2 s
  // fade, unless something was typed into it. Alt+Tab away does not count (panel_fade.js; docs/design/panel-template.md).
  // The microphone button of the ask / rewrite and command bars (js/bar_voice.js); set up with the command bar below.
  function editorForTab(tabId) {
    const focused = getActiveEditor();
    if (getTabIdForEditor(focused) === tabId) return focused;
    if (tabId === activeTabId) return editorEl;
    if (isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && editorSecondary) return editorSecondary;
    return null;
  }

  function isImeComposingKey(e) {
    if (typeof window.A11y?.isImeComposingKey === 'function') return window.A11y.isImeComposingKey(e);
    return !!(e && (e.isComposing || e.keyCode === 229));
  }

  let voiceModulesInitialized = false;
  let pendingEarlyVoiceAfterDefer = false;
  function ensureVoiceModules() {
    if (voiceModulesInitialized) return;
    if (!window.BarVoice && !window.VoiceInput) return;
    voiceModulesInitialized = true;
    if (window.BarVoice) {
      barVoice = window.BarVoice.create({
        document: document, window: window, navigator: navigator, VoiceInput: window.VoiceInput,
        getConfig: () => config, getBackend: () => window.backend, t: (key, params) => t(key, params),
        openVoiceSettings: () => openSettings('media'),
        formatError: (err, cfg) => {
          const rawText = err && typeof err === 'object' ? String(err.message != null ? err.message : err) : String(err == null ? '' : err);
          const structured = formatStructuredBackendError(err);
          const redacted = redactLlmSecrets((structured && structured.message) || rawText);
          if (structured && structured.code && structured.message && structured.message !== rawText) {
            return redacted;
          }
          return plainLlmError(redacted, cfg || (config && config.voice));
        },
        onSetupNeeded: (preflight) => {
          const helpers = window.VoiceInput && window.VoiceInput.helpers;
          const fallbackKey = preflight && preflight.kind === 'local' ? 'voiceSetupLocalMissing' : 'voiceSetupCloudMissing';
          const text = (helpers && typeof helpers.formatPreflightSetupMessage === 'function')
            ? helpers.formatPreflightSetupMessage(preflight, (k, p) => t(k, p))
            : t(fallbackKey);
          showVoiceBanner({
            kind: 'setup',
            text: text,
            showInstallLocal: !(preflight && preflight.localReady),
            showSettings: true,
            showCheckAudio: false
          });
        }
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
      window.__barVoiceHandle = (reqId, text, err, meta) => barVoice.handleResult(reqId, text, err, meta);
      window.__barVoiceBusy = () => barVoice.busy();
    }
    if (window.VoiceInput?.onStateChange) {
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


  // --- Degram-inspired Lightweight Diagram & Mermaid Engine ---
  async function convertSelectionToMermaid() {
    if (typeof window !== 'undefined' && window.backend && !window.backend.queryLLMAsync) {
      showMessage(t('aiBackendUnavailable'), 4000, { important: true });
      return;
    }
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!curTab || !editor) return;
    await ensureFeature('ai');
    clearGhostText();

    let targetText = '';
    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;

    if (selEnd > selStart) {
      targetText = editor.value.substring(selStart, selEnd);
    } else {
      // If nothing selected, use current paragraph or full content
      const val = editor.value;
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

    const insertPos = selEnd > selStart ? selEnd : editor.selectionEnd;
    const wantsSykiDiagram = Boolean(config && config.general && config.general.sykiDiagramEnabled === true && window.SykiDiagram);
    if (wantsSykiDiagram && diagramModelInstalled === null && typeof checkDiagramModelInstalled === 'function') {
      await checkDiagramModelInstalled();
    }
    const useSykiDiagram = wantsSykiDiagram && diagramModelInstalled === true;
    const baseline = { content: editor.value, dirty: !!curTab.isDirty };
    const diagramPlan = useSykiDiagram
      ? window.SykiDiagram.buildExecutionPlan({
        enabled: true,
        targetText,
        flowDirection: config.general && config.general.mermaidFlowDirection
      })
      : null;
    insertCancellableLLMAnchor({
      reqId,
      anchorId,
      tab: curTab,
      selectionStart: insertPos,
      selectionEnd: insertPos,
      targetEditor: editor,
      extraRequestInfo: {
        isSykiDiagram: useSykiDiagram,
        openPreviewOnComplete: useSykiDiagram,
        restoreOnError: useSykiDiagram,
        baseline: baseline,
        llmCfg: diagramPlan ? diagramPlan.cfg : undefined
      }
    });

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
    const mermaidSystemPrompt =
      (window.SykiDiagram && window.SykiDiagram.DEGRAM_MERMAID_SYSTEM_PROMPT) ||
      (typeof DEGRAM_MERMAID_SYSTEM_PROMPT === 'string' ? DEGRAM_MERMAID_SYSTEM_PROMPT : '');
    const llmCfg = Object.assign({}, config.text, {
      systemPrompt: mermaidSystemPrompt
    });

    if (window.backend?.queryLLMAsync) {
      if (useSykiDiagram && diagramPlan) {
        dispatchProtectedQueryLLM(reqId, diagramPlan.prompt, diagramPlan.cfg);
      } else {
        resolveRoutedTextModelAsync({
          inputText: targetText,
          instruction: 'mermaid',
          opKind: 'mermaid',
          promptPayload,
          baseCfgOverride: { systemPrompt: mermaidSystemPrompt }
        }).then((routed) => {
          dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg);
        }).catch(() => {
          dispatchProtectedQueryLLM(reqId, promptPayload, llmCfg);
        });
      }
    } else {
      setTimeout(() => {
        const mockMermaid = '```mermaid\nflowchart TD\n  A["' + targetText.substring(0, 15).replace(/"/g, "'") + '"] --> B["分析・整理"]\n  B --> C["出力・図解"]\n```';
        window.__onLLMResult(reqId, mockMermaid, '');
      }, 2000);
    }
  }

  function extractMermaidAtCursor(targetEditor, targetPreviewPane) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return null;
    const val = editor.value;
    const curPos = editor.selectionStart;

    // Check if selection itself is a mermaid block
    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;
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

    if (targetPreviewPane !== undefined) {
      const previewEl = (targetPreviewPane && typeof targetPreviewPane.querySelector === 'function'
        ? targetPreviewPane.querySelector('[data-mermaid-src]')
        : null) || (typeof document !== 'undefined' && document.querySelector('[data-mermaid-src]'));
      if (previewEl && previewEl.dataset && previewEl.dataset.mermaidSrc) {
        return previewEl.dataset.mermaidSrc;
      }
    }

    return null;
  }

  // --- Feature 6: Mermaid Diagram to Infographic Image via Gemini / nano-banana (delegated to js/infographic_prompt.js) ---
  async function generateImageFromMermaid() {
    clearGhostText();
    const { editor, tab: curTab, previewPane: targetPreviewPane } = getActivePaneTarget();
    if (!curTab || !editor) return null;

    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;
    const selectedText = (selStart !== selEnd)
      ? editor.value.slice(selStart, selEnd).trim()
      : '';

    let sourceText = selectedText;
    let isFromSelection = Boolean(selectedText);
    let isMarkdownSource = false;
    if (!sourceText) {
      sourceText = extractMermaidAtCursor(editor, targetPreviewPane) || '';
    }
    if (!sourceText && curTab) {
      const curBody = (typeof syncTabContent === 'function' ? syncTabContent(curTab) : (curTab.content || '')).trim();
      if (curBody) {
        sourceText = curBody;
        isMarkdownSource = true;
      }
    }
    if (!sourceText) {
      showMessage(t('noMermaidFound'), 4000);
      return null;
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
      return null;
    }

    if (!window.InfographicPrompt) {
      try {
        await ensureFeature('ai');
      } catch (e) {
        return null;
      }
    }
    const infoPromptMod = window.InfographicPrompt;
    if (!infoPromptMod) return null;

    const reqId = genReqId('img_');
    const anchorId = `[${t('generatingImageAnchor')}]`;

    // Insert directly below the selection or the mermaid block
    const val = editor.value;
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

    insertCancellableLLMAnchor({ reqId, anchorId, tab: curTab, selectionStart: insertPos, selectionEnd: insertPos, targetEditor: editor });

    const defaultStyle = (config.general && config.general.diagramStyle) || 'material';
    const activeLang = (config.general && config.general.language) || 'en';
    const imageGenPrompt = (isMarkdownSource && typeof infoPromptMod.buildMarkdownInfographicPrompt === 'function')
      ? infoPromptMod.buildMarkdownInfographicPrompt(sourceText, { title: curTab.title || '', aspect: (config.image && config.image.aspectRatio) || '16:9' })
      : (typeof infoPromptMod.buildImagePrompt === 'function'
        ? infoPromptMod.buildImagePrompt(sourceText, curTab.content, undefined, defaultStyle, activeLang).prompt
        : infoPromptMod.buildInfographicImagePrompt(sourceText, curTab.content, undefined, defaultStyle, activeLang));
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

    if (window.backend?.generateImageAsync) {
      preparePromptWithPiiMaskAsync(imageGenPrompt, imageConfig).then((piiImg) => {
        if (piiImg && piiImg.cancelled) {
          window.__onLLMResult(
            reqId,
            '',
            piiImg.failClosed ? (piiImg.error || t('errCodePiiInferenceFailed')) : t('piiSendCancelled'),
            { suppressToast: Boolean(piiImg.alreadyNotified) }
          );
          return;
        }
        let finalPrompt = piiImg ? piiImg.prompt : imageGenPrompt;
        if (piiImg && piiImg.mappings && piiImg.mappings.length > 0) {
          finalPrompt += '\n\n(Note: Do not render literal bracketed placeholders such as [[ORG_A]] or [[PER_A]] as visible text in the image.)';
        }
        window.backend.generateImageAsync(reqId, finalPrompt, JSON.stringify(imageConfig), curTab.path || '');
      }).catch((err) => {
        const notice = showPiiFailClosedNotice(err);
        window.__onLLMResult(reqId, '', notice.reason, { suppressToast: true });
      });
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `![Generated Diagram](https://placehold.co/800x450/252526/ffffff?text=Gemini+Infographic)`, '');
      }, 2500);
    }
    return reqId;
  }

  async function generateImagePromptFromMermaid() {
    clearGhostText();
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!curTab || !editor) return;

    const mermaidCode = extractMermaidAtCursor(editor);
    if (!mermaidCode) {
      showMessage(t('noMermaidFound'), 4000);
      return;
    }

    const capturedInsertPos = editor.selectionEnd;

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

    const insertPos = Math.min(capturedInsertPos, editor.value.length);
    insertCancellableLLMAnchor({ reqId, anchorId, tab: curTab, selectionStart: insertPos, selectionEnd: insertPos, targetEditor: editor });

    const defaultStyle = (config.general && config.general.diagramStyle) || 'material';
    const activeLang = (config.general && config.general.language) || 'en';
    const basePrompt = infoPromptMod.buildInfographicImagePrompt(mermaidCode, curTab.content, undefined, defaultStyle, activeLang);
    const promptPayload = activeLang === 'ja'
      ? `以下のMermaid図の構造と意味を理解し、選択されたスタイル（${defaultStyle}）および推奨ベースプロンプトの設計方針・制約に忠実な美麗なインフォグラフィック図解を生成するための「英語プロンプト」を出力してください。\n\n【推奨ベースプロンプト】:\n${basePrompt}\n\n【Mermaid図】:\n${mermaidCode}\n\n回答はプロンプト（英語）のみを引用形式で出力してください。`
      : `Understand the structure and meaning of the Mermaid diagram below, and output an English image-generation prompt for a clean infographic diagram that strictly follows the selected "${defaultStyle}" style and the layout and negative constraints in the recommended base prompt.\n\n[Recommended Base Prompt]:\n${basePrompt}\n\n[Mermaid Diagram]:\n${mermaidCode}\n\nRespond with only the English prompt formatted as a blockquote.`;

    if (window.backend?.queryLLMAsync) {
      resolveRoutedTextModelAsync({ inputText: mermaidCode, instruction: 'infographic prompt', opKind: 'ask', promptPayload })
        .then((routed) => dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg))
        .catch(() => dispatchProtectedQueryLLM(reqId, promptPayload, config.text));
    } else {
      setTimeout(() => { window.__onLLMResult(reqId, `> ${basePrompt}`, ''); }, 1500);
    }
  }

  // --- Local Fallback / Offline PNG Renderer ---
  async function renderMermaidToImage() {
    clearGhostText();
    const { editor, tab: curTab, previewPane: targetPreviewPane } = getActivePaneTarget();
    if (!curTab || !editor) return;

    const mermaidCode = extractMermaidAtCursor(editor, targetPreviewPane) || '';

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
      if (window.backend?.saveAsset) {
        try {
          const noteDir = await getNoteDir(curTab);
          const assetRes = await window.backend.saveAsset(noteDir, "png", base64Data);
          if (assetRes && assetRes.RelPath) {
            const relSlash = assetRes.RelPath.replace(/\\/g, "/");
            const safePath = (window.FileAnchor && typeof window.FileAnchor.encodeLinkTarget === "function")
              ? window.FileAnchor.encodeLinkTarget(relSlash)
              : relSlash.replace(/%/g, "%25").replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
            const imgMarkdown = `\n\n![Diagram](${safePath})\n`;

            const val = editor.value;
            const mermaidBlockIdx = val.indexOf(mermaidCode);
            let insertPos = editor.selectionEnd;
            if (mermaidBlockIdx !== -1) {
              const fenceEnd = val.indexOf("```", mermaidBlockIdx + mermaidCode.length);
              if (fenceEnd !== -1) {
                insertPos = fenceEnd + 3;
              }
            }
            editor.setSelectionRange(insertPos, insertPos);
            insertTextWithUndo(imgMarkdown, editor);
            const isSecondary = typeof editorSecondary !== 'undefined' && editorSecondary && editor === editorSecondary;
            if (!isSecondary && typeof cachedLineCount !== 'undefined') cachedLineCount = 0;
            curTab.content = editor.value;
            curTab.isDirty = true;
            renderTabs();
            if (isSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
            updateStatusBar();
            if (isSecondary) {
              if (typeof activeTabId !== 'undefined' && curTab.id === activeTabId && editorEl && editorEl.value !== editor.value) {
                mirrorEditorText(editorEl, editor);
                if (typeof cachedLineCount !== 'undefined') cachedLineCount = 0;
                updateLineNumbers();
                if (typeof isPreviewMode !== 'undefined' && isPreviewMode) renderPreview();
              }
            } else {
              if (typeof isPreviewMode !== 'undefined' && isPreviewMode) renderPreview();
              if (isSplitMode && secondaryTabId === curTab.id) {
                if (secondaryViewMode === 'preview') renderSecondaryPreview();
                else if (editorSecondary && editorSecondary.value !== editor.value) {
                  mirrorEditorText(editorSecondary, editor);
                  scheduleUpdateSecondaryLineNumbers();
                }
              }
            }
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
        showMessage(t('mermaidImageSavedInNote'), 3500);
      } else {
        downloadCanvasAsPng(canvas, `diagram_${Date.now()}.png`);
        showMessage(t('mermaidImageDownloaded'), 3500);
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
    if (!statAmbientContainer || !workspaceNotes || workspaceNotes.length === 0) {
      if (ambientDebounceTimer) {
        clearTimeout(ambientDebounceTimer);
        ambientDebounceTimer = null;
      }
      return;
    }
    if (ambientDebounceTimer) clearTimeout(ambientDebounceTimer);
    ambientDebounceTimer = setTimeout(() => {
      ambientDebounceTimer = null;
      triggerAmbientContextImmediate();
    }, 1200);
  }

  function triggerAmbientContextImmediate() {
    if (!statAmbientContainer) return;
    if (
      typeof document !== 'undefined' &&
      document.activeElement &&
      typeof statAmbientContainer.contains === 'function' &&
      statAmbientContainer.contains(document.activeElement)
    ) {
      return;
    }
    if (!workspaceNotes || workspaceNotes.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    const { editor, tab: curTab } = getActivePaneTarget();
    if (!editor) return;

    const val = editor.value;
    const curPos = editor.selectionStart;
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
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'ambient-pill';
      pill.title = `${item.note.title} (${item.note.relPath})\n${item.note.snippet}`;
      pill.innerHTML = `<span class="ambient-pill-icon" aria-hidden="true">✦</span> ${escapeHtml(item.note.title)}`;
      pill.onclick = async () => {
        if (window.backend?.readFileByPath) {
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
  let quickPickRenderedItems = [];
  let quickPickRenderedEls = [];
  let quickPickSelectedIndex = 0;
  let quickPickMode = 'all'; // 'all' | 'headings'
  let quickPickHeadingsLoading = false;
  let quickPickHeadingCache = { source: null, headings: null };

  function resetQuickPickSessionCache() {
    quickPickRenderedItems = [];
    quickPickRenderedEls = [];
    quickPickHeadingCache.source = null;
    quickPickHeadingCache.headings = null;
  }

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
        desc: paletteDescWithShortcut('cmdPalettePreviewSideDesc', 'previewToSide'),
        iconSvg: icon('<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>'),
        action: () => openPreviewToSide()
      },
      {
        id: 'cmd_goto_heading',
        title: t('cmdPaletteGotoHeading'),
        desc: paletteDescWithShortcut('cmdPaletteGotoHeadingDesc', 'gotoHeading'),
        iconSvg: icon('<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>'),
        action: () => openQuickPick('headings')
      },
      {
        id: 'cmd_agent_side',
        title: t('agentPaneTitle'),
        desc: formatShortcutForDisplay('Ctrl+Alt+T'),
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
        action: () => {
          const overflow = getTabOverflow();
          if (overflow) { overflow.openList(); return; }
          ensureDeferredBootScripts().then(() => { const ready = getTabOverflow(); if (ready) ready.openList(); });
        }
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
    quickPickCombobox = (typeof window.ComboboxA11y?.createController === 'function' && quickPickList)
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
      if (isImeComposingKey(e)) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || ((e.key === 'Home' || e.key === 'End') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)) {
        const itemCount = quickPickRenderedItems.length;
        if (itemCount > 0) {
          e.preventDefault();
          const nextIdx = (typeof window.ComboboxA11y?.nextActiveIndex === 'function')
            ? window.ComboboxA11y.nextActiveIndex(itemCount, quickPickSelectedIndex, e.key)
            : (e.key === 'ArrowDown'
              ? (quickPickSelectedIndex + 1) % itemCount
              : e.key === 'ArrowUp'
                ? (quickPickSelectedIndex - 1 + itemCount) % itemCount
                : e.key === 'Home' ? 0 : itemCount - 1);
          if (nextIdx !== null && nextIdx >= 0) {
            updateQuickPickSelection(nextIdx);
          }
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const selectedItem = quickPickRenderedItems[quickPickSelectedIndex];
        if (selectedItem && typeof selectedItem.action === 'function') {
          closeQuickPick();
          selectedItem.action();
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
    const hasBackend = typeof window !== 'undefined' && !!window.backend;
    const hasLlm = !hasBackend || !!window.backend.queryLLMAsync;
    const hasCliFilter = !hasBackend || !!window.backend.runCommandFilterAsync;
    const hasImageGen = !hasBackend || !!window.backend.generateImageAsync;
    const baseCommands = [
      {
        id: 'cmd_new_tab',
        title: t('cmdPaletteNewTab'),
        desc: paletteDescWithShortcut('cmdPaletteNewTabDesc', 'newTab'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>',
        action: () => createTab()
      },
      {
        id: 'cmd_open_file',
        title: t('cmdPaletteOpenFile'),
        desc: paletteDescWithShortcut('cmdPaletteOpenFileDesc', 'openFile'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5.1 20 2.2-8.5A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
        action: () => openFile()
      },
      {
        id: 'cmd_open_folder',
        title: t('cmdPaletteOpenFolder'),
        desc: paletteDescWithShortcut('cmdPaletteOpenFolderDesc', 'openFolder'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
        action: () => openFolder()
      },
      {
        id: 'cmd_reopen_closed_tab',
        title: t('cmdPaletteReopenClosedTab'),
        desc: paletteDescWithShortcut('cmdPaletteReopenClosedTabDesc', 'reopenClosedTab'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>',
        action: () => reopenClosedTab()
      },
      ...basicPaletteCommands(),
      ...(hasLlm ? [{
        id: 'cmd_ask_ai',
        title: t('cmdPaletteAskAi'),
        desc: paletteDescWithShortcut('cmdPaletteAskAiDesc', 'inlinePrompt'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l2.4 6.8L21 12l-6.6 3.2L12 22l-2.4-6.8L3 12l6.6-3.2L12 2z"/></svg>',
        action: () => openInlinePromptBar()
      }] : []),
      {
        id: 'cmd_command_bar',
        title: t('cmdPaletteCommandBar'),
        desc: paletteDescWithShortcut('cmdPaletteCommandBarDesc', 'commandBar'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
        action: () => openCommandBar()
      },
      ...(hasCliFilter ? [{
        id: 'cmd_cli_filter',
        title: t('cmdPaletteCliFilter'),
        desc: paletteDescWithShortcut('cmdPaletteCliFilterDesc', 'runCliFilter'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
        action: () => openCommandBar('cli')
      }] : []),
      ...(hasLlm ? [{
        id: 'cmd_ai_cli',
        title: t('cmdPaletteAiCli'),
        desc: paletteDescWithShortcut('cmdPaletteAiCliDesc', 'runAiCli'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/><circle cx="17" cy="7" r="3"/></svg>',
        action: () => openCommandBar('ai')
      }] : []),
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
      ...(hasLlm ? [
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
        }
      ] : []),
      ...(hasImageGen ? [{
        id: 'cmd_mermaid_to_image',
        title: t('cmdPaletteMermaidToImage'),
        desc: paletteDescWithShortcut('cmdPaletteMermaidToImageDesc', 'mermaidToImage'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
        action: () => generateImageFromMermaid()
      }] : []),
      ...(hasLlm ? [{
        id: 'cmd_mermaid_to_prompt',
        title: t('cmdPaletteMermaidToPrompt'),
        desc: t('cmdPaletteMermaidToPromptDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
        action: () => generateImagePromptFromMermaid()
      }] : []),
      {
        id: 'cmd_mermaid_render_png',
        title: t('cmdPaletteRenderMermaidPng') || 'Diagram: Render Mermaid to Local PNG',
        desc: t('cmdPaletteRenderMermaidPngDesc') || 'Render diagram to high-resolution PNG locally without AI',
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
        action: () => renderMermaidToImage()
      },
      ...(hasLlm ? [{
        id: 'cmd_ai_correct',
        title: t('cmdPaletteAiCorrect'),
        desc: paletteDescWithShortcut('cmdPaletteAiCorrectDesc', 'aiCorrection'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
        action: () => triggerAICorrection()
      }] : []),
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
        id: 'cmd_copy_rich_text',
        title: t('cmdPaletteCopyRichText'),
        desc: t('cmdPaletteCopyRichTextDesc'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
        action: () => copyAsRichText()
      },
      {
        id: 'cmd_toggle_zen',
        title: t('cmdPaletteToggleZen'),
        desc: paletteDescWithShortcut('cmdPaletteToggleZenDesc', 'zenMode'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
        action: () => toggleZenMode()
      },
      {
        id: 'cmd_toggle_fullscreen',
        title: t('cmdPaletteToggleFullscreen'),
        desc: paletteDescWithShortcut('cmdPaletteToggleFullscreenDesc', 'toggleFullscreen'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
        action: () => toggleFullscreen()
      },
      {
        id: 'cmd_toggle_split',
        title: t('cmdPaletteToggleSplit'),
        desc: paletteDescWithShortcut('cmdPaletteToggleSplitDesc', 'toggleSplit'),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2.5"/><line x1="12" y1="3" x2="12" y2="21"/></svg>',
        action: () => toggleSplitMode()
      }
    ];

    // Add deduplicated recent files ahead of workspace notes (skip paths already in workspaceNotes)
    const workspaceNoteKeys = new Set((workspaceNotes || []).map(n => pathKey(n.path)).filter(Boolean));
    const recentCommands = (recentFiles || [])
      .filter(rf => rf && rf.path && !workspaceNoteKeys.has(pathKey(rf.path)))
      .map(rf => ({
        id: `recent_${rf.path}`,
        title: rf.title || rf.path.split(/[\\/]/).pop() || rf.path,
        desc: t('cmdPaletteRecentFileDesc', { path: rf.path }),
        iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
        action: () => openRecentFileEntry(rf)
      }));

    // Add workspace notes as searchable entries
    const noteCommands = (workspaceNotes || []).map(note => ({
      id: `note_${note.path}`,
      title: note.title,
      desc: `${note.relPath} — ${note.snippet}`,
      iconSvg: '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
      action: async () => {
        if (window.backend?.readFileByPath) {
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
    resetQuickPickSessionCache();
    if (quickPickMode === 'headings' && !window.DocOutline) {
      await ensureFeature('outline');
    }
    quickPickItems = [...baseCommands, ...recentCommands, ...noteCommands].map((item) => ({
      ...item,
      searchText: `${item.title || ''}\n${item.desc || ''}`.toLowerCase()
    }));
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
    const source = getOutlineSourceContent();
    let headings;
    if (quickPickHeadingCache.headings !== null && quickPickHeadingCache.source === source) {
      headings = quickPickHeadingCache.headings;
    } else {
      headings = window.DocOutline.parseHeadings(source);
      quickPickHeadingCache.source = source;
      quickPickHeadingCache.headings = headings;
    }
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
    if (!filter) return quickPickItems;
    return quickPickItems.filter(item => {
      if (typeof item.searchText === 'string') {
        return item.searchText.includes(filter);
      }
      return String(item.title || '').toLowerCase().includes(filter) || (item.desc && String(item.desc).toLowerCase().includes(filter));
    });
  }

  function closeQuickPick() {
    if (quickPickCombobox) quickPickCombobox.setExpanded(false);
    const quickPickModal = getQuickPickModal();
    if (quickPickModal) quickPickModal.classList.add('hidden');
    quickPickMode = 'all';
    resetQuickPickSessionCache();
    // Back to the pane the person was working in: the palette's command runs right after this and acts on the focused pane
    // (focusing #editor would make the left pane the working one and send the command to the wrong note).
    if (!isPreviewMode) {
      (getActiveEditor() || editorEl).focus();
    }
  }

  function updateQuickPickSelection(nextIndex) {
    const quickPickList = getQuickPickList();
    if (!quickPickList) return;
    let items = quickPickRenderedEls;
    let cacheStale = items.length === 0;
    if (!cacheStale) {
      const candidateIdx = (typeof nextIndex === 'number' && nextIndex >= 0 && nextIndex < items.length)
        ? nextIndex
        : Math.max(0, Math.min(quickPickSelectedIndex, items.length - 1));
      const checkPrev = (quickPickSelectedIndex >= 0 && quickPickSelectedIndex < items.length)
        ? items[quickPickSelectedIndex]
        : null;
      const checkNext = items[candidateIdx] || null;
      if ((checkPrev && checkPrev.isConnected === false) || (checkNext && checkNext.isConnected === false)) {
        cacheStale = true;
      }
    }
    if (cacheStale) {
      items = Array.prototype.slice.call(quickPickList.querySelectorAll('.quick-pick-item'));
      quickPickRenderedEls = items;
    }
    if (items.length === 0) {
      quickPickSelectedIndex = 0;
      if (quickPickCombobox) quickPickCombobox.syncOptions(-1, { expanded: false, announce: false });
      return;
    }
    const prevIndex = quickPickSelectedIndex;
    if (typeof nextIndex === 'number' && nextIndex >= 0 && nextIndex < items.length) {
      quickPickSelectedIndex = nextIndex;
    } else {
      quickPickSelectedIndex = Math.max(0, Math.min(quickPickSelectedIndex, items.length - 1));
    }
    const prevEl = (prevIndex >= 0 && prevIndex < items.length) ? items[prevIndex] : null;
    const activeItemEl = items[quickPickSelectedIndex] || null;
    if (cacheStale) {
      items.forEach((el, idx) => {
        el.classList.toggle('active', idx === quickPickSelectedIndex);
      });
    } else {
      if (prevEl && prevEl !== activeItemEl) {
        prevEl.classList.remove('active');
      }
      if (activeItemEl) {
        activeItemEl.classList.add('active');
      }
    }
    if (quickPickCombobox) {
      if (typeof quickPickCombobox.setActiveIndex === 'function') {
        quickPickCombobox.setActiveIndex(quickPickSelectedIndex, { expanded: true });
      } else {
        quickPickCombobox.syncOptions(quickPickSelectedIndex, { expanded: true, announce: false });
      }
    }
    if (activeItemEl) {
      activeItemEl.scrollIntoView({ block: 'nearest' });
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
      quickPickRenderedItems = [];
      quickPickRenderedEls = [];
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
      if (quickPickCombobox) quickPickCombobox.syncOptions(-1, { expanded: false, announce: false });
      return;
    }

    const matched = getQuickPickFilteredItems();

    quickPickList.innerHTML = '';
    if (matched.length === 0) {
      quickPickRenderedItems = [];
      quickPickRenderedEls = [];
      quickPickList.innerHTML = `<div role="presentation" style="padding: 12px 16px; color: var(--text-muted); font-size: 13px;">${t('noMatches')}</div>`;
      if (quickPickCombobox) quickPickCombobox.syncOptions(-1, { expanded: false, announce: shouldAnnounce });
      return;
    }

    quickPickRenderedItems = matched;
    quickPickRenderedEls = [];
    if (quickPickSelectedIndex >= matched.length) {
      quickPickSelectedIndex = Math.max(0, matched.length - 1);
    }

    const frag = document.createDocumentFragment();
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
      frag.appendChild(el);
      quickPickRenderedEls.push(el);
    });
    quickPickList.appendChild(frag);

    if (quickPickCombobox) quickPickCombobox.syncOptions(quickPickSelectedIndex, { expanded: true, announce: shouldAnnounce });

    // Auto-scroll selected item into view
    const activeItemEl = quickPickRenderedEls[quickPickSelectedIndex];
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

  function probeCharMirrorRowPitch(entry) {
    const probeLines = 10;
    const probeNode = document.createTextNode('a\n'.repeat(probeLines) + 'a');
    entry.mirror.textContent = '';
    entry.mirror.appendChild(probeNode);
    entry.cachedText = null;
    entry.cachedLineText = null;
    entry.textNode = null;
    entry.range.setStart(probeNode, 0);
    entry.range.setEnd(probeNode, 1);
    const r0 = entry.range.getClientRects();
    entry.range.setStart(probeNode, probeLines * 2);
    entry.range.setEnd(probeNode, probeLines * 2 + 1);
    const rN = entry.range.getClientRects();
    if (r0 && r0.length > 0 && rN && rN.length > 0) {
      const pitch = (rN[0].top - r0[0].top) / probeLines;
      if (pitch > 0) return pitch;
    }
    return entry.lineHeight > 0 ? entry.lineHeight : 22;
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
          lineHeight: 0,
          rowPitch: 0,
          rowPitchFromScroll: false,
          cachedText: null,
          cachedLineText: null,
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
        entry.lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 14) * 1.6;
        entry.rowPitch = 0;
        entry.rowPitchFromScroll = false;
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
        entry.cachedLineText = null;
        entry.textNode = null;
      }

      scheduleCharPixelMirrorIdleClear(entry);

      const text = editor.value;
      // substring() semantics for the caret: NaN and negatives mean 0, too large means the end.
      const caret = Math.min(Math.floor(Math.max(charIndex, 0) || 0), text.length);
      if (text.length > CHAR_MIRROR_FULL_LIMIT) {
        entry.cachedText = null;
        entry.cachedLineText = null;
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
        if (width > 0 && typeof window.LineGutter?.exactRowsFor === 'function') {
          const lineStart = caret > 0 ? text.lastIndexOf('\n', caret - 1) + 1 : 0;
          const nlAfter = text.indexOf('\n', caret);
          const lineEnd = nlAfter === -1 ? text.length : nlAfter;
          const lineIdx = lineStart > 0 ? countNewlines(text, lineStart) : 0;

          let rows = null;
          let rowsOk = false;
          const needScrollPitch = !entry.rowPitchFromScroll && editor.scrollHeight > editor.clientHeight;
          try {
            rows = needScrollPitch
              ? window.LineGutter.exactRowsFor(editor, CHAR_MIRROR_FULL_LIMIT)
              : window.LineGutter.exactRowsFor(editor, CHAR_MIRROR_FULL_LIMIT, lineIdx);
            rowsOk = (rows === null) || (rows && rows.length > lineIdx);
          } catch (_e) {
            rowsOk = false;
          }

          if (rowsOk) {
            let rowsBefore = lineIdx;
            let totalRows = 0;
            if (rows) {
              rowsBefore = 0;
              for (let i = 0; i < lineIdx; i++) {
                const r = rows[i];
                rowsBefore += r > 0 ? r : 1;
              }
              if (needScrollPitch) {
                totalRows = rowsBefore;
                for (let i = lineIdx; i < rows.length; i++) {
                  const r = rows[i];
                  totalRows += r > 0 ? r : 1;
                }
              }
            } else if (needScrollPitch) {
              totalRows = lineIdx + 1;
              for (let p = text.indexOf('\n', lineEnd); p !== -1; p = text.indexOf('\n', p + 1)) totalRows++;
            }

            if (needScrollPitch && totalRows > 0) {
              const contentH = editor.scrollHeight - entry.paddingY;
              if (contentH > 0) {
                const pitch = contentH / totalRows;
                if (!(entry.lineHeight > 0) || Math.abs(pitch - entry.lineHeight) <= entry.lineHeight * 0.25) {
                  entry.rowPitch = pitch;
                  entry.rowPitchFromScroll = true;
                }
              }
            }

            let rowPitch = entry.lineHeight > 0 ? entry.lineHeight : 22;
            if (rowsBefore > 0) {
              if (!(entry.rowPitch > 0)) {
                entry.rowPitch = probeCharMirrorRowPitch(entry);
              }
              if (entry.rowPitch > 0) rowPitch = entry.rowPitch;
            }

            const lineText = text.substring(lineStart, lineEnd);
            if (entry.cachedLineText !== lineText || !entry.textNode || entry.textNode.parentNode !== entry.mirror) {
              entry.mirror.textContent = '';
              const textNode = document.createTextNode(lineText + '\u200b');
              entry.mirror.appendChild(textNode);
              entry.textNode = textNode;
              entry.cachedLineText = lineText;
              entry.cachedText = null;
            }
            const localCaret = caret - lineStart;
            const code = lineText.charCodeAt(localCaret);
            const isHighSurrogate = code >= 0xd800 && code <= 0xdbff && localCaret + 1 < lineText.length;
            entry.range.setStart(entry.textNode, localCaret);
            entry.range.setEnd(entry.textNode, localCaret + (isHighSurrogate ? 2 : 1));
            const rects = entry.range.getClientRects();
            if (rects && rects.length > 0) {
              const rect = rects[0];
              const mirrorRect = entry.mirror.getBoundingClientRect();
              return {
                top: Math.round((rect.top - mirrorRect.top) + rowsBefore * rowPitch),
                left: Math.round(rect.left - mirrorRect.left),
              };
            }
          }
        }

        if (entry.cachedText !== text || !entry.textNode || entry.textNode.parentNode !== entry.mirror) {
          entry.mirror.textContent = '';
          const textNode = document.createTextNode(text + '\u200b');
          entry.mirror.appendChild(textNode);
          entry.textNode = textNode;
          entry.cachedText = text;
          entry.cachedLineText = null;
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
      entry.cachedLineText = null;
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
    if (!isEditorFocused(editor) && !document.hasFocus()) return;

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
    const resolvedActive = resolveEditorHost(active);
    const inEditor = resolvedActive === editorEl || (!!editorSecondary && resolvedActive === editorSecondary);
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
    const editor = inEditor ? resolvedActive : getActiveEditor();
    // A hidden editor (the preview covers it) keeps a stale selection and caret: they are not what the user sees.
    if (!editor || editor.getClientRects().length === 0) return '';
    return window.ScrapQuote.searchSeed(editor.value, editor.selectionStart, editor.selectionEnd, allowWord);
  }

  let findBarEpoch = 0;
  let suspendedAskBarForFind = false;
  let floatingBarCoordinator = null;
  let previewFindMatches = [];
  let hasPreviewFindHighlights = false;

  function getActivePreviewFindPane() {
    if (isPreviewMode && previewPane && !previewPane.classList.contains('hidden') && !previewPane.classList.contains('html-mode')) {
      return previewPane;
    }
    if (isSplitMode && secondaryViewMode === 'preview' && activePane === 'secondary' &&
        typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane &&
        !secondaryPreviewPane.classList.contains('hidden') && !secondaryPreviewPane.classList.contains('html-mode')) {
      return secondaryPreviewPane;
    }
    return null;
  }

  function isPreviewFindActive() {
    return !!getActivePreviewFindPane();
  }

  async function exitPreviewFindForReplace() {
    if (isPreviewMode) {
      await togglePreview();
      return true;
    }
    if (isPreviewFindActive()) {
      activePane = 'primary';
      clearPreviewFindHighlights();
      if (typeof updatePaneFocusClasses === 'function') {
        updatePaneFocusClasses();
      } else if (typeof syncFindScopeIndicator === 'function') {
        syncFindScopeIndicator();
      }
      return true;
    }
    return false;
  }

  function clearPreviewFindHighlights() {
    previewFindMatches = [];
    if (!hasPreviewFindHighlights) return;
    hasPreviewFindHighlights = false;
    if (typeof window.FindReplaceEngine?.clearPreviewHighlights === 'function') {
      if (previewPane) window.FindReplaceEngine.clearPreviewHighlights(previewPane);
      if (typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane) {
        window.FindReplaceEngine.clearPreviewHighlights(secondaryPreviewPane);
      }
    }
  }

  function clearEditorFindHighlights(targetEditor) {
    for (const ed of (targetEditor ? [targetEditor] : [editorEl, editorSecondary])) {
      if (!ed) continue;
      if (typeof ed.setSearchMatches === 'function') ed.setSearchMatches([], -1);
      else ed.__sykiVirtualEditor?.setSearchMatches?.([], -1);
    }
  }

  function syncEditorFindHighlights(editor, matches, activeIdx) {
    if (!editor) return;
    if (editorEl && editorEl !== editor) clearEditorFindHighlights(editorEl);
    if (editorSecondary && editorSecondary !== editor) clearEditorFindHighlights(editorSecondary);
    if (typeof editor.setSearchMatches === 'function') editor.setSearchMatches(matches, activeIdx);
    else editor.__sykiVirtualEditor?.setSearchMatches?.(matches, activeIdx);
  }

  function scrollEditorMatchIntoView(editor, match, startCoords) {
    if (!editor || !match) return null;
    const ve = editor.__sykiVirtualEditor;
    const coords = startCoords || (ve && typeof ve.getCharPixelCoords === 'function'
      ? ve.getCharPixelCoords(match.start)
      : getCharPixelCoords(match.start, editor));
    const charTop = coords.top;
    const viewHeight = editor.clientHeight || 0;
    if (viewHeight <= 0) return coords;
    // Find bar height + top margin is ~75px. We reserve ~80px top buffer so match is not hidden underneath it. The header bar is an
    // overlay over the top of the first pane (the find bar sits under it), the status bar over the bottom of both.
    const ov = overlayInsets(editor);
    const topReserved = ov.top + 85;
    const currentScroll = editor.scrollTop || 0;
    const charBottom = charTop + 24;

    // Check if match is already comfortably in view outside the find bar area
    const isVisible = (charTop >= currentScroll + topReserved) && (charBottom <= currentScroll + viewHeight - ov.bottom - 20);
    if (!isVisible) {
      // Center the match in the visible area below the find bar
      const availableHeight = Math.max(100, viewHeight - topReserved);
      const targetScroll = Math.max(0, charTop - topReserved - Math.floor(availableHeight / 3));
      scrollEditorAndSyncGutter(editor, targetScroll);
    }
    return coords;
  }

  function syncFindScopeIndicator() {
    const previewScope = isPreviewFindActive();
    const splitEditorScope = !previewScope && !!(isSplitMode && secondaryViewMode === 'editor');
    const showBadge = previewScope || splitEditorScope;
    if (findScopeBadge) {
      findScopeBadge.classList.toggle('hidden', !showBadge);
      if (previewScope) {
        findScopeBadge.setAttribute('data-i18n', 'findScopePreview');
        findScopeBadge.setAttribute('data-i18n-title', 'findScopePreviewTitle');
        findScopeBadge.textContent = t('findScopePreview');
        findScopeBadge.title = t('findScopePreviewTitle');
      } else if (splitEditorScope) {
        const isSecondary = activePane === 'secondary' && !!editorSecondary;
        const labelKey = isSecondary ? 'findScopeRightPane' : 'findScopeLeftPane';
        const titleKey = isSecondary ? 'findScopeRightPaneTitle' : 'findScopeLeftPaneTitle';
        findScopeBadge.setAttribute('data-i18n', labelKey);
        findScopeBadge.setAttribute('data-i18n-title', titleKey);
        findScopeBadge.textContent = t(labelKey);
        findScopeBadge.title = t(titleKey);
      }
    }
    if (findReplaceBar) {
      findReplaceBar.classList.toggle('is-preview-scope', previewScope);
      findReplaceBar.classList.toggle('has-scope-badge', showBadge);
    }
  }

  function scrollPreviewMatchIntoView(matchEl) {
    const targetPane = (typeof getActivePreviewFindPane === 'function' ? getActivePreviewFindPane() : null) || previewPane;
    if (!matchEl || !targetPane) return;
    if (typeof matchEl.getBoundingClientRect !== 'function' || typeof targetPane.getBoundingClientRect !== 'function') {
      if (typeof matchEl.scrollIntoView === 'function') matchEl.scrollIntoView({ block: 'center' });
      return;
    }
    const paneRect = targetPane.getBoundingClientRect();
    const matchRect = matchEl.getBoundingClientRect();
    const matchTop = matchRect.top - paneRect.top + (targetPane.scrollTop || 0);
    const matchBottom = matchTop + (matchRect.height || 24);
    const ov = overlayInsets(targetPane);
    let topReserved = ov.top + 85;
    if (findReplaceBar && !findReplaceBar.classList.contains('hidden') && typeof findReplaceBar.getBoundingClientRect === 'function') {
      const barRect = findReplaceBar.getBoundingClientRect();
      if (barRect.height > 0) {
        topReserved = Math.max(topReserved, Math.ceil(barRect.bottom - paneRect.top) + 16);
      }
    }
    const bottomReserved = ov.bottom + 20;
    const currentScroll = targetPane.scrollTop || 0;
    const viewHeight = targetPane.clientHeight || 0;
    const isVisible = (matchTop >= currentScroll + topReserved) && (matchBottom <= currentScroll + viewHeight - bottomReserved);
    if (isVisible) return;

    const availableHeight = Math.max(100, viewHeight - topReserved - bottomReserved);
    const targetScroll = Math.max(0, matchTop - topReserved - Math.floor(availableHeight / 3));
    const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (typeof targetPane.scrollTo === 'function') {
      targetPane.scrollTo({ top: targetScroll, behavior: reduceMotion ? 'auto' : 'smooth' });
    } else {
      targetPane.scrollTop = targetScroll;
    }
  }

  function syncReplaceRowExpanded() {
    if (!btnToggleReplace || !replaceRow) return;
    btnToggleReplace.setAttribute('aria-expanded', replaceRow.classList.contains('hidden') ? 'false' : 'true');
  }

  let findReplaceBarBound = false;
  function bindFindReplaceBarOnce() {
    if (findReplaceBarBound) return;
    const bar = byId('find-replace-bar');
    if (!bar) return;
    findReplaceBarBound = true;
    findReplaceBar = bar;
    findInput = byId('find-input');
    findCount = byId('find-count');
    findScopeBadge = byId('find-scope-badge');
    btnToggleReplace = byId('btn-toggle-replace');
    btnFindCase = byId('btn-find-case');
    btnFindWord = byId('btn-find-word');
    btnFindRegex = byId('btn-find-regex');
    btnFindPrev = byId('btn-find-prev');
    btnFindNext = byId('btn-find-next');
    btnFindClose = byId('btn-find-close');
    replaceRow = byId('replace-row');
    replaceInput = byId('replace-input');
    btnReplaceOne = byId('btn-replace-one');
    btnReplaceAll = byId('btn-replace-all');
    if (typeof bindFindReplaceListeners === 'function') bindFindReplaceListeners();
  }

  async function ensureFindReplaceBarHydrated() {
    if (findReplaceBarBound && findReplaceBar) return findReplaceBar;
    await ensureModalHydrated('find-replace-bar', 'partials/find-replace-bar.html', bindFindReplaceBarOnce, {
      container: 'workspace'
    });
    return findReplaceBar;
  }

  async function openFindBar(showReplace = false) {
    const epoch = ++findBarEpoch;
    await ensureFindReplaceBarHydrated();
    if (epoch !== findBarEpoch || !findReplaceBar) return;
    if (!window.FindReplaceEngine || !window.ScrapQuote) {
      try {
        await ensureFeature('search');
      } catch (_) {}
      if (epoch !== findBarEpoch) return;
    }
    const seed = window.ScrapQuote ? getSearchSeed(false) : '';
    if (showReplace) {
      if (typeof exitPreviewFindForReplace === 'function') {
        if (await exitPreviewFindForReplace() && epoch !== findBarEpoch) return;
      } else if (isPreviewMode) {
        await togglePreview();
        if (epoch !== findBarEpoch) return;
      }
    } else if (isPreviewMode && previewPane && previewPane.classList.contains('html-mode')) {
      await togglePreview();
      if (epoch !== findBarEpoch) return;
    }
    if (typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator) {
      floatingBarCoordinator.prepareOpenFind();
    } else {
      if (typeof inlinePromptBar !== 'undefined' && inlinePromptBar && !inlinePromptBar.classList.contains('hidden')) {
        const askHasTypedText = (typeof askBarFade !== 'undefined' && askBarFade?.isTyped?.()) ||
          (typeof inlinePromptInput !== 'undefined' && String(inlinePromptInput?.value || '').trim() !== '');
        if (askHasTypedText) {
          typeof askBarFade !== 'undefined' && askBarFade?.cancel?.();
          inlinePromptBar.classList.add('hidden');
          typeof window !== 'undefined' && window.ChromeOverlay?.bottomLayout?.notifyClose?.('inline-prompt-bar');
          if (typeof suspendedAskBarForFind !== 'undefined') suspendedAskBarForFind = true;
        } else if (typeof closeInlinePromptBar === 'function') closeInlinePromptBar();
      }
      if (typeof cliFilterBar !== 'undefined' && cliFilterBar && !cliFilterBar.classList.contains('hidden') && typeof closeCliFilterBar === 'function') closeCliFilterBar();
    }
    const wasOpen = !findReplaceBar.classList.contains('hidden');
    findReplaceBar.classList.remove('hidden');
    if (showReplace) {
      replaceRow.classList.remove('hidden');
      btnToggleReplace.textContent = '▼';
    } else if (isPreviewMode || (typeof isPreviewFindActive === 'function' && isPreviewFindActive())) {
      replaceRow.classList.add('hidden');
      btnToggleReplace.textContent = '▶';
    }
    syncReplaceRowExpanded();
    syncFindScopeIndicator();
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

  function clearFindCountError() {
    if (!findCount) return;
    findCount.removeAttribute('title');
    findCount.removeAttribute('aria-label');
  }

  function setFindCountRegexError(err) {
    if (!findCount) return;
    const prefix = t('findInvalidRegex');
    const detail = err && err.message ? String(err.message) : '';
    const msg = detail
      ? (detail.toLowerCase().startsWith(prefix.toLowerCase()) ? detail : `${prefix}: ${detail}`)
      : prefix;
    findCount.textContent = '!';
    findCount.setAttribute('title', msg);
    findCount.setAttribute('aria-label', msg);
  }

  function closeFindBar() {
    findBarEpoch++;
    cancelPendingSearch();
    hideFindMark();
    if (typeof clearEditorFindHighlights === 'function') {
      clearEditorFindHighlights();
    } else {
      editorEl?.setSearchMatches?.([], -1);
      editorSecondary?.setSearchMatches?.([], -1);
    }
    clearPreviewFindHighlights();
    clearFindCountError();
    if (findReplaceBar) findReplaceBar.classList.add('hidden');
    syncFindScopeIndicator();
    findMatches = [];
    findSearchedText = null;
    currentMatchIndex = -1;
    if (typeof floatingBarCoordinator !== 'undefined' && floatingBarCoordinator) {
      if (floatingBarCoordinator.onFindClosed().restored) return;
    } else if (typeof suspendedAskBarForFind !== 'undefined' && suspendedAskBarForFind) {
      suspendedAskBarForFind = false;
      if (typeof inlinePromptBar !== 'undefined' && inlinePromptBar?.classList.contains('hidden') &&
          (typeof currentInlinePromptContext === 'undefined' || currentInlinePromptContext)) {
        inlinePromptBar.classList.remove('hidden');
        if (typeof followAskBarToActiveTab === 'function') followAskBarToActiveTab();
        typeof inlinePromptInput !== 'undefined' && inlinePromptInput?.focus?.();
        return;
      }
    }
    if (isPreviewMode) {
      if (previewPane?.focus) previewPane.focus();
    } else if (isPreviewFindActive()) {
      (typeof getActivePreviewFindPane === 'function' ? getActivePreviewFindPane() : null)?.focus?.();
    } else {
      getActiveEditor()?.focus?.();
    }
  }

  async function toggleReplaceRow() {
    const openingReplace = replaceRow.classList.contains('hidden');
    if (openingReplace && (isPreviewMode || (typeof isPreviewFindActive === 'function' && isPreviewFindActive()))) {
      if (typeof exitPreviewFindForReplace === 'function') {
        await exitPreviewFindForReplace();
      } else if (isPreviewMode) {
        await togglePreview();
      }
      replaceRow.classList.remove('hidden');
      btnToggleReplace.textContent = '▼';
      syncReplaceRowExpanded();
      syncFindScopeIndicator();
      searchMatches();
      replaceInput.focus();
      return;
    }
    const isHidden = replaceRow.classList.toggle('hidden');
    btnToggleReplace.textContent = isHidden ? '▶' : '▼';
    syncReplaceRowExpanded();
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

  function searchMatchesDebounced(options) {
    const passive = !!(options && options.passive === true);
    clearTimeout(findSearchTimer);
    findSearchTimer = setTimeout(() => {
      findSearchTimer = null;
      searchMatches(passive ? { passive: true } : undefined);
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
    const hadPending = !!findSearchTimer;
    flushPendingSearch();
    if (isPreviewFindActive()) {
      const previewTarget = (typeof getActivePreviewFindPane === 'function' ? getActivePreviewFindPane() : null) || previewPane;
      const hasPending = !!(typeof window !== 'undefined' && typeof window.PreviewIncremental?.hasPendingMount === 'function' && window.PreviewIncremental.hasPendingMount(previewTarget));
      const detached = previewFindMatches.length > 0 && previewTarget && !previewTarget.contains(previewFindMatches[0]);
      if (previewFindMatches.length === 0 || detached || hasPending) {
        searchMatches();
        return true;
      }
      return hadPending;
    }
    const editor = getActiveEditor();
    const text = editor ? editor.value : '';
    if (findMatches.length === 0 || text !== findSearchedText) {
      searchMatches();
      return true;
    }
    return hadPending;
  }

  // Search and replace regex/word-boundary/expansion helpers live in js/find_replace_engine.js.
  function searchMatches(options) {
    const passive = !!(options && options.passive === true);
    cancelPendingSearch();
    hideFindMark(); // a new search: the box drawn for the old current match no longer says anything
    clearPreviewFindHighlights();
    clearFindCountError();
    syncFindScopeIndicator();
    const query = findInput.value;
    if (!query) {
      findMatches = [];
      findSearchedText = null;
      currentMatchIndex = -1;
      findCount.textContent = '0/0';
      if (typeof clearEditorFindHighlights === 'function') clearEditorFindHighlights();
      else {
        editorEl?.setSearchMatches?.([], -1);
        editorSecondary?.setSearchMatches?.([], -1);
      }
      return;
    }

    const engine = window.FindReplaceEngine;
    if (!engine) {
      ensureFeature('search').then(() => {
        if (window.FindReplaceEngine && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
          searchMatches(passive ? { passive: true } : undefined);
        }
      }).catch(() => {});
      return;
    }

    if (isPreviewFindActive()) {
      const previewTarget = (typeof getActivePreviewFindPane === 'function' ? getActivePreviewFindPane() : null) || previewPane;
      findMatches = [];
      findSearchedText = null;
      if (typeof clearEditorFindHighlights === 'function') clearEditorFindHighlights();
      if (typeof window !== 'undefined' && typeof window.PreviewIncremental?.flushPendingMount === 'function') {
        window.PreviewIncremental.flushPendingMount(previewTarget);
      }
      try {
        previewFindMatches = engine.highlightPreviewMatches(previewTarget, query, {
          useRegex: isRegex,
          caseSensitive: isCaseSensitive,
          wholeWord: isWholeWord,
          skipClear: true
        });
        hasPreviewFindHighlights = previewFindMatches.length > 0;
      } catch (e) {
        previewFindMatches = [];
        currentMatchIndex = -1;
        setFindCountRegexError(e);
        return;
      }
      if (previewFindMatches.length === 0) {
        currentMatchIndex = -1;
        findCount.textContent = '0/0';
      } else if (passive) {
        currentMatchIndex = 0;
        engine.setActivePreviewMatch?.(previewFindMatches, currentMatchIndex);
        findCount.textContent = `${currentMatchIndex + 1}/${previewFindMatches.length}`;
      } else {
        goToMatch(0);
      }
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
      if (typeof clearEditorFindHighlights === 'function') clearEditorFindHighlights();
      setFindCountRegexError(e);
      return;
    }

    if (findMatches.length === 0) {
      currentMatchIndex = -1;
      findCount.textContent = '0/0';
      if (typeof clearEditorFindHighlights === 'function') clearEditorFindHighlights();
      else editor?.setSearchMatches?.([], -1);
    } else {
      const cursorPos = editor ? editor.selectionStart : 0;
      let closestIdx = findMatches.findIndex(m => m.start >= cursorPos);
      if (closestIdx === -1) closestIdx = 0;
      currentMatchIndex = closestIdx;
      findCount.textContent = `${currentMatchIndex + 1}/${findMatches.length}`;
      if (typeof syncEditorFindHighlights === 'function') syncEditorFindHighlights(editor, findMatches, currentMatchIndex);
      else editor?.setSearchMatches?.(findMatches, currentMatchIndex);
      if (!passive && typeof scrollEditorMatchIntoView === 'function') {
        scrollEditorMatchIntoView(editor, findMatches[currentMatchIndex]);
      }
    }
  }

  function goToMatch(index) {
    if (isPreviewFindActive()) {
      if (previewFindMatches.length === 0) return;
      currentMatchIndex = (index + previewFindMatches.length) % previewFindMatches.length;
      const activeEl = window.FindReplaceEngine?.setActivePreviewMatch?.(previewFindMatches, currentMatchIndex) ?? previewFindMatches[currentMatchIndex];
      scrollPreviewMatchIntoView(activeEl);
      findCount.textContent = `${currentMatchIndex + 1}/${previewFindMatches.length}`;
      return;
    }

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

    const startCoords = scrollEditorMatchIntoView(editor, match);
    const hasVirtualEditor = !!(editor.__sykiVirtualEditor || typeof editor.setSearchMatches === 'function');
    if (hasVirtualEditor) {
      syncEditorFindHighlights(editor, findMatches, currentMatchIndex);
    } else {
      revealCaretInHugeNote(editor); // (focuses the note for a moment in a huge note)
      if (keepFocus) {
        if (prevFocus && document.activeElement !== prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
        showFindMark(editor, match.start, match.end, startCoords);
      }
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

  function stepFindMatch(delta) {
    const refreshed = ensureFreshMatches();
    if (isPreviewFindActive()) {
      if (previewFindMatches.length === 0) return;
      if (refreshed) {
        if (delta < 0) goToMatch(previewFindMatches.length - 1);
      } else {
        goToMatch(currentMatchIndex + delta);
      }
      return;
    }
    if (findMatches.length === 0) return;

    const editor = getActiveEditor();
    const m = findMatches[currentMatchIndex];
    if (editor && m && (editor.selectionStart !== m.start || editor.selectionEnd !== m.end)) {
      goToMatch(currentMatchIndex);
    } else {
      goToMatch(currentMatchIndex + delta);
    }
  }

  function findNext() {
    stepFindMatch(1);
  }

  function findPrev() {
    stepFindMatch(-1);
  }

  async function replaceOne() {
    if (!window.FindReplaceEngine) {
      ensureFeature('search').then(() => {
        if (window.FindReplaceEngine && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
          replaceOne();
        }
      }).catch(() => {});
      return;
    }
    if (typeof exitPreviewFindForReplace === 'function') {
      await exitPreviewFindForReplace();
    } else if (isPreviewMode) {
      await togglePreview();
    }
    ensureFreshMatches(); // (offsets of an earlier search would replace whatever sits there now)
    if (findMatches.length === 0 || currentMatchIndex === -1) return;

    const target = getActivePaneTarget();
    const editor = target.editor;
    if (!editor) return;

    const m = findMatches[currentMatchIndex];
    const rawRepVal = replaceInput.value || '';
    let repVal = rawRepVal;
    if (isRegex) {
      const engine = window.FindReplaceEngine;
      const query = findInput.value;
      const text = editor.value;
      try {
        const regex = engine.buildFindRegex(query, true, isCaseSensitive);
        regex.lastIndex = m.start;
        const execMatch = regex.exec(text);
        if (execMatch && execMatch.index === m.start && execMatch[0].length === m.end - m.start) {
          repVal = engine.expandReplacement(rawRepVal, execMatch, text);
        }
      } catch (e) {
        console.warn('Replace regex error:', e);
        return;
      }
    }

    const nextSearchPos = m.start + repVal.length + (m.end === m.start ? 1 : 0);
    // One undo step (a `.value =` would empty the undo history). The edit needs the note focused for a moment; the focus goes
    // back to where it was so that Enter in the replace box can go on to the next match.
    const prevFocus = document.activeElement;
    replaceRangeWithUndo(editor, m.start, m.end, repVal);
    clearTimeout(autocompleteTimer); // the edit's input event asked for a ghost suggestion; a replacement is not typing
    if (prevFocus && prevFocus !== editor && resolveEditorHost(prevFocus) !== editor && typeof prevFocus.focus === 'function') prevFocus.focus();
    if (target.tab) { target.tab.content = editor.value; target.tab.isDirty = true; renderTabs(); }
    if (editor === editorSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
    scheduleUpdateStatusBar();
    saveSessionDebounced();
    if (isPreviewMode || (isSplitMode && secondaryViewMode === 'preview')) debouncedLivePreview();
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

  async function replaceAll() {
    if (!window.FindReplaceEngine) {
      ensureFeature('search').then(() => {
        if (window.FindReplaceEngine && findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
          replaceAll();
        }
      }).catch(() => {});
      return;
    }
    if (typeof exitPreviewFindForReplace === 'function') {
      await exitPreviewFindForReplace();
    } else if (isPreviewMode) {
      await togglePreview();
    }
    ensureFreshMatches();
    if (findMatches.length === 0) return;

    const target = getActivePaneTarget();
    const editor = target.editor;
    if (!editor) return;

    const query = findInput.value;
    const repVal = replaceInput.value || '';
    const text = editor.value;
    const engine = window.FindReplaceEngine;
    const replacedCount = findMatches.length;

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
      const didReplace = replaced !== text;
      if (didReplace) {
        // One undo step, and only the stretch from the first change to the last goes through the editor (a whole-note
        // replacement of a big note would be slow and would fill the undo history with a copy of the note).
        const span = changedSpan(text, replaced);
        const prevFocus = document.activeElement;
        replaceRangeWithUndo(editor, span.from, span.oldEnd, replaced.substring(span.from, span.newEnd));
        clearTimeout(autocompleteTimer);
        if (prevFocus && prevFocus !== editor && resolveEditorHost(prevFocus) !== editor && typeof prevFocus.focus === 'function') prevFocus.focus();
      }
      if (target.tab) { target.tab.content = editor.value; target.tab.isDirty = true; renderTabs(); }
      if (editor === editorSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
      scheduleUpdateStatusBar();
      saveSessionDebounced();
      if (isPreviewMode || (isSplitMode && secondaryViewMode === 'preview')) debouncedLivePreview();
      searchMatches();
      if (didReplace && replacedCount > 0 && typeof showMessage === 'function') {
        showMessage(replacedCount === 1 ? t('replaceAllDoneOne') : t('replaceAllDone', { count: replacedCount }));
      }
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
    const span = changedSpan(from, to);
    const replacement = to.substring(span.from, span.newEnd);
    const dstVe = dst.__sykiVirtualEditor;
    if (dstVe && typeof dstVe.applyTransaction === 'function') {
      const prevScrollTop = dst.scrollTop || 0;
      isMirroringEditor = true;
      suppressAutoHistoryDepth++;
      try {
        dstVe.applyTransaction(span.from, span.oldEnd, replacement, {
          selectMode: 'preserve',
          dispatchInput: false,
        });
      } finally {
        suppressAutoHistoryDepth--;
        isMirroringEditor = false;
      }
      dst.scrollTop = prevScrollTop;
      return;
    }
    const doc = dst.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (doc && doc.activeElement === dst && typeof doc.execCommand === 'function') {
      const prevStart = typeof dst.selectionStart === 'number' ? dst.selectionStart : 0;
      const prevEnd = typeof dst.selectionEnd === 'number' ? dst.selectionEnd : prevStart;
      const prevDir = dst.selectionDirection || 'none';
      const prevScrollTop = dst.scrollTop || 0;
      const delta = replacement.length - (span.oldEnd - span.from);
      const mapPreserve = (pos) => {
        if (pos <= span.from) return pos;
        if (pos >= span.oldEnd) return pos + delta;
        return span.from + replacement.length;
      };
      const nextStart = Math.max(0, Math.min(to.length, mapPreserve(prevStart)));
      const nextEnd = Math.max(nextStart, Math.min(to.length, mapPreserve(prevEnd)));
      isMirroringEditor = true;
      suppressAutoHistoryDepth++;
      let patched = false;
      try {
        patched = mutateEditorRange(dst, span.from, span.oldEnd, replacement, {
          selAfter: { start: nextStart, end: nextEnd },
          dispatchInput: false,
        });
      } catch (_) {
        patched = false;
      } finally {
        suppressAutoHistoryDepth--;
        isMirroringEditor = false;
      }
      if (patched && dst.value === to) {
        if (prevDir !== 'none' && typeof dst.setSelectionRange === 'function') {
          try { dst.setSelectionRange(nextStart, nextEnd, prevDir); } catch (_) {}
        }
        dst.scrollTop = prevScrollTop;
        return;
      }
      if (dst.value !== to) {
        if (typeof dst.setRangeText === 'function' && dst.value === from) {
          dst.setRangeText(replacement, span.from, span.oldEnd, 'preserve');
        } else {
          dst.value = to;
          if (typeof dst.setSelectionRange === 'function') {
            try { dst.setSelectionRange(nextStart, nextEnd, prevDir); } catch (_) {}
          } else {
            dst.selectionStart = nextStart;
            dst.selectionEnd = nextEnd;
          }
        }
        dst.scrollTop = prevScrollTop;
      }
      return;
    }
    if (typeof dst.setRangeText !== 'function') {
      dst.value = to;
      return;
    }
    dst.setRangeText(replacement, span.from, span.oldEnd, 'preserve');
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
  function bindFindReplaceListeners() {
  if (!findInput || !replaceInput) return;
  findInput.addEventListener('input', searchMatchesDebounced);
  findInput.addEventListener('keydown', (e) => {
    if (isImeComposingKey(e)) return; // the Enter/Escape during IME composition belongs to the IME
    if (e.key === 'Enter') {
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
    if (isImeComposingKey(e)) return; // else the half-typed kana is what replaces the match or closes the bar
    if (e.key === 'Enter') {
      e.preventDefault();
      replaceOne();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // one Esc closes one panel (see the ask bar)
      closeFindBar();
    }
  });

  if (btnToggleReplace) btnToggleReplace.onclick = toggleReplaceRow;
  if (btnFindCase) btnFindCase.onclick = () => {
    isCaseSensitive = !isCaseSensitive;
    btnFindCase.classList.toggle('active', isCaseSensitive);
    btnFindCase.setAttribute('aria-pressed', String(isCaseSensitive)); // on/off for a screen reader, not only the colour
    searchMatches();
  };
  if (btnFindWord) btnFindWord.onclick = () => {
    isWholeWord = !isWholeWord;
    btnFindWord.classList.toggle('active', isWholeWord);
    btnFindWord.setAttribute('aria-pressed', String(isWholeWord));
    searchMatches();
  };
  if (btnFindRegex) btnFindRegex.onclick = () => {
    isRegex = !isRegex;
    btnFindRegex.classList.toggle('active', isRegex);
    btnFindRegex.setAttribute('aria-pressed', String(isRegex));
    searchMatches();
  };
  if (btnFindPrev) btnFindPrev.onclick = findPrev;
  if (btnFindNext) btnFindNext.onclick = findNext;
  if (btnFindClose) btnFindClose.onclick = closeFindBar;
  if (btnReplaceOne) btnReplaceOne.onclick = replaceOne;
  if (btnReplaceAll) btnReplaceAll.onclick = replaceAll;
  }
  bindFindReplaceListeners();

  // Writes plain text via the Async Clipboard API. Resolves to whether the write succeeded.
  async function copyTextToClipboard(text) {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      return false;
    }
  }

  // --- Toolbar / right-click menu layout (chrome_layout.js) ---
  // Which items are shown and in what order. A layout nobody customised costs nothing: applyAll
  // returns before touching the DOM.
  function applyChromeLayout() {
    if (window.ChromeLayout) {
      window.ChromeLayout.applyAll(config, document, {
        deferOverflow: bootInitializing,
        deferContext: bootInitializing
      });
    }
    if (!bootInitializing && typeof recomputeHeaderOverflow === 'function') recomputeHeaderOverflow();
  }

  // The settings rows are built only when the section is opened (and redrawn after a language change).
  let layoutEditorsRenderToken = 0;
  async function renderLayoutEditors() {
    const layoutApi = window.ChromeLayout;
    const layoutToolbarHostEl = getLayoutToolbarHostEl();
    const layoutContextHostEl = getLayoutContextHostEl();
    if (!layoutApi || !layoutToolbarHostEl || !layoutContextHostEl) return;
    const renderToken = ++layoutEditorsRenderToken;
    const opts = {
      labels: {
        up: t('layoutMoveUp'),
        down: t('layoutMoveDown'),
        moveItemUp: t('layoutMoveItemUp'),
        moveItemDown: t('layoutMoveItemDown'),
        movedUp: t('layoutMovedUp'),
        movedDown: t('layoutMovedDown'),
        locked: t('layoutAlwaysShown')
      },
      onChange: () => {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.notifyUserEdit === 'function') ctrl.notifyUserEdit();
      }
    };
    layoutApi.renderEditor('toolbar', layoutToolbarHostEl, layoutApi.ensureLayout(config, 'toolbar'), opts);
    if (!document.getElementById('context-menu')) {
      try {
        await ensureContextMenuHydrated();
      } catch (err) {
        if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
          console.error('Failed to hydrate context menu for layout editor:', err);
        }
        return;
      }
      if (renderToken !== layoutEditorsRenderToken) return;
      const currentContextHostEl = getLayoutContextHostEl();
      if (!currentContextHostEl || currentContextHostEl !== layoutContextHostEl) return;
      if (typeof currentContextHostEl.isConnected === 'boolean' && !currentContextHostEl.isConnected) return;
      if (!document.getElementById('context-menu')) return;
    }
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
    if (t0 && t0.matches && t0.matches('details.settings-section') && layoutDetailsEl && t0.contains(layoutDetailsEl) && t0.open) {
      const searchEl = document.getElementById('cfg-settings-search');
      const toolbarHost = getLayoutToolbarHostEl();
      const contextHost = getLayoutContextHostEl();
      if (searchEl && searchEl.value.trim() && toolbarHost && toolbarHost.children.length > 0 && contextHost && contextHost.children.length > 0) return;
      renderLayoutEditors();
    }
  }, true);

  // --- Go to Line Modal ---
  let gotoLineBound = false;
  function bindGotoLineModalControlsOnce() {
    if (gotoLineBound) return;
    const btnGotoCancel = getBtnGotoCancel();
    const btnGotoConfirm = getBtnGotoConfirm();
    const gotoLineInput = getGotoLineInput();
    if (!btnGotoCancel || !btnGotoConfirm || !gotoLineInput) return;
    gotoLineBound = true;
    btnGotoCancel.onclick = closeGotoLineModal;
    btnGotoConfirm.onclick = executeGotoLine;
    gotoLineInput.addEventListener('keydown', (e) => {
      if (isImeComposingKey(e)) return;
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
    if (isPreviewMode) {
      await togglePreview();
    }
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
    scrollEditorAndSyncGutter(editor, targetScroll);
    if (editor !== editorSecondary && ghostSuggestion) syncGhostScroll();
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

  // --- Multi-View Heading Jump ---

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

  function findAnchorElementInPane(pane, rawId) {
    if (!pane || !rawId) return null;
    const candidates = [rawId];
    try {
      const decoded = decodeURIComponent(rawId);
      if (decoded && decoded !== rawId) candidates.push(decoded);
    } catch (e) { /* ignore malformed URI sequences */ }
    const lookup = () => {
      for (let c = 0; c < candidates.length; c++) {
        const id = candidates[c];
        const byAttr = pane.querySelectorAll('[id]');
        for (let i = 0; i < byAttr.length; i++) {
          if (byAttr[i].id === id) return byAttr[i];
        }
      }
      return null;
    };
    const found = lookup();
    if (found) return found;
    if (typeof window !== 'undefined' && typeof window.PreviewIncremental?.hasPendingMount === 'function' && window.PreviewIncremental.hasPendingMount(pane)) {
      window.PreviewIncremental.flushPendingMount(pane);
      return lookup();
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
    const focusTarget = !opts || opts.focusTarget !== false;
    if (focusTarget && typeof target.focus === 'function') {
      const hasTabIndex = (typeof target.hasAttribute === 'function' && target.hasAttribute('tabindex'))
        || (typeof target.getAttribute === 'function' && target.getAttribute('tabindex') !== null);
      const tag = String(target.tagName || '').toUpperCase();
      const isDisabled = !!(target.disabled || (typeof target.hasAttribute === 'function' && target.hasAttribute('disabled')));
      const hasHref = typeof target.hasAttribute === 'function'
        ? target.hasAttribute('href')
        : !!(typeof target.getAttribute === 'function' && target.getAttribute('href') !== null);
      const inputType = tag === 'INPUT'
        ? String((typeof target.getAttribute === 'function' ? target.getAttribute('type') : target.type) || '').toLowerCase()
        : '';
      const contentEditable = typeof target.getAttribute === 'function' ? target.getAttribute('contenteditable') : null;
      const isNativelyFocusable =
        ((tag === 'A' || tag === 'AREA') && hasHref) ||
        ((tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') && !isDisabled) ||
        (tag === 'INPUT' && inputType !== 'hidden' && !isDisabled) ||
        tag === 'SUMMARY' ||
        tag === 'IFRAME' ||
        (contentEditable !== null && String(contentEditable).toLowerCase() !== 'false');
      if (!hasTabIndex && !isNativelyFocusable && typeof target.setAttribute === 'function') {
        target.setAttribute('tabindex', '-1');
      }
      try {
        target.focus({ preventScroll: true });
      } catch (e) {
        try { target.focus(); } catch (e2) { /* ignore focus errors in legacy/detached WebViews */ }
      }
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
      scrollPreviewToAnchor(secondaryPreviewPane, heading.slug, { smooth: true, focusTarget: false });
    } else if (view === 'preview' && previewPane) {
      scrollPreviewToAnchor(previewPane, heading.slug, { smooth: true, focusTarget: true });
    }

  }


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
      getTab: getTab,
      getTabIdForEditor: getTabIdForEditor,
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
      getWorkspaceRootPath: function () { return workspaceRootPath; },
      openAiModelsSettings: openAiModelsSettings,
      formatScrapsSearchPlaceholder: formatScrapsSearchPlaceholder,
      rememberCloudConsent: rememberCloudConsent,
      onClose: function () { dismissFloatingToastByTag('search-route-override'); },
      dom: {
        scrapsSearchModal: getScrapsSearchModal(),
        scrapsSearchInput: getScrapsSearchInput(),
        scrapsSearchResults: getScrapsSearchResults(),
        btnSearchScraps: btnSearchScraps
      }
    });
    return searchWorkbench;
  }
  if (btnSearchScraps) btnSearchScraps.onclick = () => openScrapsSearchModal();
  async function openScrapsSearchModal() {
    await Promise.all([
      ensureModalHydrated('scraps-search-modal', 'partials/scraps-search-modal.html'),
      ensureFeature('search')
    ]);
    const wb = ensureSearchWorkbench();
    return wb ? wb.open() : undefined;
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
    if (typeof syncTabContent === 'function') syncTabContent(tab);
    if (res.content === tab.content || lfText(res.content) === lfText(tab.content)) return 'unchanged';
    const prevText = tab.content;
    tab.content = res.content;
    tab._contentDirty = false;
    tab._contentDirtyEditor = null;
    if (tabUndoHistory) tabUndoHistory.record(tab.id, res.content, { prevText, atomic: true });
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
      const prevMermaidBg = config.general ? config.general.mermaidBgStyle : undefined;
      for (const grp of ['text', 'textFast', 'textThinking', 'autocomplete', 'vision', 'voice', 'cli', 'image', 'scraps', 'action', 'general']) {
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
      if (typeof copyUnmanagedConfigSections === 'function') copyUnmanagedConfigSections(next, config);
      if (typeof recordSyncedBackendConfig === 'function') recordSyncedBackendConfig(next);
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
      if (window.MermaidTone && (
        window.MermaidTone.normalizeTone(config.general && config.general.mermaidTone) !== window.MermaidTone.normalizeTone(prevMermaid) ||
        window.MermaidTone.normalizeBgStyle(config.general && config.general.mermaidBgStyle) !== window.MermaidTone.normalizeBgStyle(prevMermaidBg)
      )) {
        redrawAllMermaidPreviews();
      }
    } catch (e) {
      console.warn('__onConfigChanged failed:', e);
    }
  };

  async function openExternalNotePayload(data) {
    if (!data) return null;
    if (data.newTab && !data.path && !data.filePath) {
      if (isPreviewMode) await togglePreview();
      const tab = createTab('', '');
      if (editorEl) editorEl.focus();
      return tab;
    }
    const filePath = data.path || data.filePath;
    if (!filePath) return null;
    if (isPreviewMode) {
      await togglePreview();
    }
    let content = typeof data.content === 'string' ? data.content : undefined;
    let encoding = data.encoding;
    let title = data.title || data.fileName;
    if (content === undefined && typeof window.backend?.readFileByPath === 'function') {
      try {
        const res = await window.backend.readFileByPath(filePath);
        if (res && res.content !== undefined) {
          content = res.content;
          if (!encoding) encoding = res.encoding;
          if (!title) title = res.title;
        }
      } catch (e) {
        console.warn('Failed to read external file:', e);
      }
    }
    if (!title) title = String(filePath).split(/[\\/]/).pop() || 'untitled.md';
    const first = tabs.length === 1 ? tabs[0] : null;
    const FR = window.FirstRun;
    const emptyFirstNote = !!first && !first.path && !first.isDirty &&
      (FR ? FR.isUntouchedNewTab(first, first.id === activeTabId ? editorEl.value : undefined) : String(first.content == null ? '' : first.content).trim() === '');
    const tab = createTab(title, content, filePath, encoding);
    if (tab && typeof data.isScrap === 'boolean') tab.isScrap = data.isScrap;
    if (emptyFirstNote && tabs.length > 1 && getTab(first.id)) removeTab(first.id);
    if (editorEl) editorEl.focus();
    return tab;
  }

  window.__onHostOpenFile = openExternalNotePayload;

  window.onScrapAppended = async function(data) {
    if (!data) return;
    if (data.cwd) lastPipedCwd = data.cwd;

    // Matched on the file's path only: a note that merely has the same name (the date-named scrap of another folder) is another note.
    let targetTab = data.filePath ? findTabByPath(data.filePath) : null;
    if (targetTab) {
      if ((await refreshTabFromDisk(targetTab, data.filePath)) === 'kept') {
        if (data.ocrReplace && data.ocrReplace.marker && typeof targetTab.content === 'string' && targetTab.content.includes(data.ocrReplace.marker)) {
          const prevText = targetTab.content;
          targetTab.content = prevText.replace(data.ocrReplace.marker, data.ocrReplace.replacement || '');
          if (tabUndoHistory) {
            tabUndoHistory.record(targetTab.id, targetTab.content, {
              prevText: prevText,
              atomic: true,
              scrollTop: targetTab.id === activeTabId && editorEl ? (editorEl.scrollTop || 0) : 0,
            });
          }
          if (targetTab.id === activeTabId) {
            editorEl.value = targetTab.content;
            updateLineNumbers();
            if (window.FileAnchor?.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
          }
          saveSessionDebounced();
          return;
        }
        if (data.appendedEntry) {
          const prevText = targetTab.content || '';
          const sep = prevText && !prevText.endsWith('\n') ? '\n\n' : (prevText ? '\n' : '');
          targetTab.content = prevText + sep + data.appendedEntry;
          if (tabUndoHistory) {
            tabUndoHistory.record(targetTab.id, targetTab.content, {
              prevText: prevText,
              atomic: true,
              scrollTop: targetTab.id === activeTabId && editorEl ? (editorEl.scrollTop || 0) : 0,
            });
          }
          targetTab.isDirty = true;
          if (targetTab.id === activeTabId && editorEl) {
            editorEl.value = targetTab.content;
          }
          selectTab(targetTab.id);
          editorEl.value = targetTab.content;
          updateLineNumbers();
          if (window.FileAnchor?.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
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
      if (window.backend?.readFileByPath) {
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
      shown(getScrapsSearchModal()) || printPanelOpen ||
      !!(window.AboutDialog && window.AboutDialog.isOpen && window.AboutDialog.isOpen());
  }

  let cachedShortcutsRef = null;
  let cachedHasUnmodCharShortcut = false;
  function hasUnmodifiedCharShortcut() {
    const sc = config && config.shortcuts;
    if (sc === cachedShortcutsRef) return cachedHasUnmodCharShortcut;
    cachedShortcutsRef = sc;
    cachedHasUnmodCharShortcut = false;
    if (sc && typeof sc === 'object') {
      for (const v of Object.values(sc)) {
        if (typeof v === 'string' && v.length === 1) {
          cachedHasUnmodCharShortcut = true;
          break;
        }
      }
    }
    return cachedHasUnmodCharShortcut;
  }

  // Global Keyboard Shortcuts
  window.addEventListener('keydown', (e) => {
    const isCtrl = e.ctrlKey || e.metaKey;
    const targetEditor = resolveEditorHost(e.target);
    if (!isCtrl && !e.altKey && e.key && e.key.length === 1 &&
        (targetEditor === editorEl || (editorSecondary && targetEditor === editorSecondary)) &&
        !hasUnmodifiedCharShortcut()) {
      return;
    }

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
    // Focus isolation: when the embedded terminal has keyboard focus, let Ctrl+C/Ctrl+N/Ctrl+//Tab go directly to the PTY,
    // while still honoring host exit shortcuts (Ctrl/Cmd+1 and focusChrome / Shift+focusChrome).
    const activeInMermaidOverlay = !!(document.activeElement && typeof document.activeElement.closest === 'function' && document.activeElement.closest('.agent-mermaid-overlay'));
    if (window.TerminalPane && window.TerminalPane.isTerminalElement(document.activeElement) && !activeInMermaidOverlay) {
      if (e.key === 'Escape' && secondaryAgentPane && secondaryAgentPane.querySelector('.agent-mermaid-overlay')) {
        e.preventDefault();
        closeAgentMermaidOverlay({ restoreFocus: true });
        return;
      }
      if (isCtrl && !e.altKey && !e.shiftKey && (e.key === '1' || e.key === '2')) {
        e.preventDefault();
        if (e.key === '1' && editorEl) {
          editorEl.focus();
          activePane = 'primary';
          updatePaneFocusClasses();
          renderTabs();
        }
        return;
      }
      if (handleFocusChromeShortcut(e)) return;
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
        (targetEditor === editorEl || (editorSecondary && targetEditor === editorSecondary))) {
      specialPasteArmedAt = Date.now();
    }

    // Direct clipboard & editing fallback for macOS webview if needed
    const activeEl = document.activeElement;
    const activeEditor = resolveEditorHost(activeEl);
    const isEditable = activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT' || activeEl.isContentEditable);

    if (isModStrict && (e.key === 'a' || e.key === 'A') && isEditable) {
      const selectTarget = activeEditor || activeEl;
      if (typeof selectTarget.select === 'function') {
        selectTarget.select();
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
    const isEditorActive = !!(activeEditor && (activeEditor === editorEl || activeEditor === editorSecondary));
    if (isEditorActive) {
      if (matchShortcut(e, config.shortcuts && config.shortcuts.moveLineUp)) {
        e.preventDefault();
        executeMoveLine(activeEditor, 'up');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.moveLineDown)) {
        e.preventDefault();
        executeMoveLine(activeEditor, 'down');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.duplicateLineUp)) {
        e.preventDefault();
        executeDuplicateLine(activeEditor, 'up');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.duplicateLineDown)) {
        e.preventDefault();
        executeDuplicateLine(activeEditor, 'down');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.deleteLine)) {
        e.preventDefault();
        executeDeleteLine(activeEditor);
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.insertLineBelow)) {
        e.preventDefault();
        executeInsertLine(activeEditor, 'below');
        return;
      }
      if (matchShortcut(e, config.shortcuts && config.shortcuts.insertLineAbove)) {
        e.preventDefault();
        executeInsertLine(activeEditor, 'above');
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
        if (!e.repeat) executeToggleComment(activeEditor);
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
              if (!e.repeat) executeMarkdownFormat(activeEditor, act);
              return;
            }
          }
        }
      }
    }

    // Escape priority order: Ghost / IME suggestion -> Inline prompt -> CLI filter -> Find bar -> Modals -> Zen mode
    // (Never minimize window to prevent accidental hiding while typing/editing)
    if (e.key === 'Escape') {
      if (isImeComposingKey(e)) return;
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
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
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
        if (typeof window.SettingsCompact?.clearSearchIfActive === 'function' && window.SettingsCompact.clearSearchIfActive(document)) {
          e.preventDefault();
          return;
        }
        const _scFilter = document.getElementById('cfg-shortcuts-filter');
        if (_scFilter && document.activeElement === _scFilter && String(_scFilter.value || '').length > 0) {
          e.preventDefault();
          _scFilter.value = '';
          renderShortcutsTable(true);
          return;
        }
        cancelSettings();
        return;
      }
      const _quickPickModal = getQuickPickModal();
      if (_quickPickModal && !_quickPickModal.classList.contains('hidden')) {
        closeQuickPick();
        return;
      }
      if (secondaryAgentPane && secondaryAgentPane.querySelector('.agent-mermaid-overlay')) {
        e.preventDefault();
        closeAgentMermaidOverlay({ restoreFocus: true });
        return;
      }
      if (isInteractiveToastOpen()) {
        e.preventDefault();
        dismissFloatingToast({ restoreFocus: true });
        return;
      }
      const ov = chromeOverlay || (typeof initChromeOverlay === 'function' ? initChromeOverlay() : null);
      if (ov && ov.leaveBar()) {
        return; // the focus was in the header or the status bar (F6, Tab): Esc takes it back to the note
      }
      if (!ov && typeof ensureDeferredBootScripts === 'function' && typeof window !== 'undefined' && window.__bootDeferredURL && !window.__bootDeferredJSLoaded) {
        const active = document.activeElement;
        const inBar = active && typeof active.closest === 'function' && !!active.closest('#header, #status-bar, #tab-index-left, #tab-index-right, #pane-resizer');
        if (inBar) {
          ensureDeferredBootScripts().then(() => {
            const ready = chromeOverlay || (typeof initChromeOverlay === 'function' ? initChromeOverlay() : null);
            if (ready) ready.leaveBar();
          }).catch(() => {});
          return;
        }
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
    if (handleFocusChromeShortcut(e)) return;

    // Full screen (F11 by default). Holding the key must not flip the window back and forth.
    if (matchShortcut(e, config.shortcuts && config.shortcuts.toggleFullscreen)) {
      e.preventDefault();
      if (!e.repeat) toggleFullscreen();
      return;
    }

    // Maximize / restore the window (no key by default)
    if (matchShortcut(e, config.shortcuts && config.shortcuts.toggleMaximize)) {
      e.preventDefault();
      if (window.backend?.toggleMaximize) window.backend.toggleMaximize();
      return;
    }

    // Minimize Window
    if (matchShortcut(e, config.shortcuts && config.shortcuts.minimize)) {
      e.preventDefault();
      if (window.backend?.minimizeWindow) {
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
    } else if (matchShortcut(e, config.shortcuts && config.shortcuts.reopenClosedTab)) {
      e.preventDefault();
      reopenClosedTab();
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
              removeTab(tab.id, { discarded: true });
              await savePersistentSession();
            }
            if (window.backend?.closeWindow) {
              window.backend.closeWindow();
            }
          });
          return;
        }
        if (window.backend?.closeWindow) {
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

  function resolveContextMenuEditor() {
    const ed = contextMenuTargetEditor || getActiveEditor();
    contextMenuTargetEditor = null;
    return ed;
  }

  function showTabsSubmenu(opts) {
    clearTimeout(submenuCloseTimer);
    hideFormatSubmenu(true);
    const item = byId('ctx-switch-tab');
    const submenu = byId('ctx-tabs-submenu');
    if (!item || !submenu) return;
    if (submenu.children.length === 0) return;

    positionAndOpenSubmenu(item, submenu, 180, 160, { preferActive: true, focus: true }, opts);
  }

  function hideTabsSubmenu(immediate) {
    const submenu = byId('ctx-tabs-submenu');
    const item = byId('ctx-switch-tab');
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

  function bindDeferredMenuSubmenus() {
    const switchTabItem = byId('ctx-switch-tab');
    const tabsSubmenuEl = byId('ctx-tabs-submenu');
    if (switchTabItem && tabsSubmenuEl && !switchTabItem.__sykiSubmenuBound) {
      switchTabItem.__sykiSubmenuBound = true;
      switchTabItem.addEventListener('mouseenter', () => showTabsSubmenu({ focus: false }));
      switchTabItem.addEventListener('mouseleave', () => hideTabsSubmenu(false));
      tabsSubmenuEl.addEventListener('mouseenter', () => clearTimeout(submenuCloseTimer));
      tabsSubmenuEl.addEventListener('mouseleave', () => hideTabsSubmenu(false));
    }
    if (typeof window.MenuA11y?.registerSubmenuHandlers === 'function') {
      window.MenuA11y.registerSubmenuHandlers({
        open: showTabsSubmenu,
        close: hideTabsSubmenu
      });
    }
  }
  bindDeferredMenuSubmenus();

  let formatSubmenuOpenSeq = 0;
  async function showFormatSubmenu(opts) {
    clearTimeout(formatSubmenuCloseTimer);
    hideTabsSubmenu(true);
    const seq = ++formatSubmenuOpenSeq;
    const item = byId('ctx-format');
    if (!item) return;
    if (!byId('ctx-format-submenu')) {
      try {
        await ensureModalHydrated('ctx-format-submenu', 'partials/ctx-format-submenu.html', bindDeferredFormatSubmenu);
      } catch (_) {
        return;
      }
      if (seq !== formatSubmenuOpenSeq) return;
      if (!contextMenu || contextMenu.classList.contains('hidden')) return;
    }
    const submenu = byId('ctx-format-submenu');
    if (!submenu) return;

    positionAndOpenSubmenu(item, submenu, 210, 280, { focus: true }, opts);
  }

  function hideFormatSubmenu(immediate) {
    formatSubmenuOpenSeq++;
    const submenu = byId('ctx-format-submenu');
    const item = byId('ctx-format');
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

  function bindDeferredFormatSubmenu() {
    const formatMenuItem = byId('ctx-format');
    const formatSubmenuEl = byId('ctx-format-submenu');
    if (formatMenuItem && !formatMenuItem.__sykiFormatTriggerBound) {
      formatMenuItem.__sykiFormatTriggerBound = true;
      formatMenuItem.addEventListener('mouseenter', () => { showFormatSubmenu({ focus: false }); });
      formatMenuItem.addEventListener('mouseleave', () => hideFormatSubmenu(false));
    }
    if (formatSubmenuEl && !formatSubmenuEl.__sykiFormatSubmenuBound) {
      formatSubmenuEl.__sykiFormatSubmenuBound = true;
      formatSubmenuEl.addEventListener('mouseenter', () => clearTimeout(formatSubmenuCloseTimer));
      formatSubmenuEl.addEventListener('mouseleave', () => hideFormatSubmenu(false));
      formatSubmenuEl.querySelectorAll('.submenu-item[data-format-action]').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          const act = el.getAttribute('data-format-action');
          const targetEd = resolveContextMenuEditor();
          hideAllContextMenus();
          executeMarkdownFormat(targetEd, act);
        });
      });
    }
    if (typeof window.MenuA11y?.registerSubmenuHandlers === 'function') {
      window.MenuA11y.registerSubmenuHandlers('ctx-format', {
        open: showFormatSubmenu,
        close: hideFormatSubmenu
      });
    }
  }
  bindDeferredFormatSubmenu();

  function syncTabsSubmenu() {
    const submenu = byId('ctx-tabs-submenu');
    const item = byId('ctx-switch-tab');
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
    if (typeof window.MenuA11y?.syncMenu === 'function') {
      window.MenuA11y.syncMenu(submenu);
    }
  }

  let tabContextMenu = document.getElementById('tab-context-menu');
  let agentTabContextMenu = document.getElementById('agent-tab-context-menu');
  let statusContextMenu = document.getElementById('status-context-menu');
  let deferredMenusHydrated = false;

  async function ensureContextMenuHydrated() {
    await ensureModalHydrated('context-menu', 'partials/context-menu.html', () => {
      contextMenu = document.getElementById('context-menu');
      ctxOpenToSide = document.getElementById('ctx-open-to-side');
      ctxPreviewSide = document.getElementById('ctx-preview-side');
      ctxSaveAs = document.getElementById('ctx-save-as');
      deferredMenusHydrated = true;
      if (typeof window.ChromeLayout?.applyAll === 'function') {
        window.ChromeLayout.applyAll(config, document);
      }
      bindDeferredMenuSubmenus();
      bindDeferredFormatSubmenu();
      bindDeferredContextMenuActions();
    });
    return contextMenu;
  }

  async function ensureTabContextMenuHydrated() {
    await ensureModalHydrated('tab-context-menu', 'partials/tab-context-menu.html', () => {
      tabContextMenu = document.getElementById('tab-context-menu');
      bindDeferredContextMenuActions();
    });
    return tabContextMenu;
  }

  async function ensureAgentTabContextMenuHydrated() {
    await ensureModalHydrated('agent-tab-context-menu', 'partials/agent-tab-context-menu.html', () => {
      agentTabContextMenu = document.getElementById('agent-tab-context-menu');
    });
    return agentTabContextMenu;
  }

  async function ensureStatusContextMenuHydrated() {
    await ensureModalHydrated('status-context-menu', 'partials/status-context-menu.html', () => {
      statusContextMenu = document.getElementById('status-context-menu');
      bindDeferredContextMenuActions();
    });
    return statusContextMenu;
  }

  function isAnyContextMenuOpen() {
    if (typeof window.MenuA11y?.hasOpenMenu === 'function') {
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

    if (typeof window.MenuA11y?.openMenu === 'function') {
      window.MenuA11y.openMenu(menuEl, {
        opener: openerEl !== undefined ? openerEl : document.activeElement
      });
    }
  }

  function hideAllContextMenus(opts) {
    if (typeof window.MenuA11y?.closeAllMenus === 'function') {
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
    const curTab = getTab(activeTabId);
    if (!curTab || !editorEl) return;

    const reqId = genReqId('pty_sum_');
    const baseLabel = t('summarizingTerminalAnchor') || 'Summarizing terminal output...';
    const anchorId = `[${uniqueAnchorLabel(curTab.id, baseLabel)}]`;

    const start = editorEl.selectionStart || 0;
    const end = editorEl.selectionEnd || 0;
    const prefix = start > 0 && editorEl.value[start - 1] !== '\n' ? '\n\n' : '';
    insertCancellableLLMAnchor({
      reqId,
      anchorId,
      tab: curTab,
      selectionStart: start,
      selectionEnd: end,
      prefix,
      targetEditor: editorEl
    });

    const lang = (config && config.general && config.general.language) || 'ja';
    const clipped = cleaned.length > 12000 ? cleaned.slice(-12000) : cleaned;
    const isJa = lang === 'ja';
    const promptPayload = isJa
      ? `以下のターミナル出力を読み、要点を簡潔なMarkdown箇条書きで要約してください。\n- 結論と件数（成功/失敗/スキップ等）\n- エラーや警告がある場合は最優先でファイル名と原因を明記\n- 次のアクション（必要なら1〜2行）\n冗長なパス列挙や前置きは省き、ノートにそのまま貼れるMarkdownのみを出力してください。\n\n\`\`\`\n${clipped}\n\`\`\``
      : `Summarize the following terminal output as concise Markdown bullet points:\n- Outcome and counts (pass/fail/skip)\n- Prioritize any errors or warnings with exact file names and reasons\n- Next actions (1-2 lines if needed)\nOmit verbose path listings and preamble; output only clean Markdown.\n\n\`\`\`\n${clipped}\n\`\`\``;

    if (window.backend?.queryLLMAsync) {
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
        showToast: (msg, ms, opts) => { if (typeof showMessage === 'function') showMessage(msg, ms || 3500, opts); },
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
        mutateEditorRange,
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
  let contextMenuTargetDrawWrap = null;

  let contextMenuOpenSeq = 0;
  async function openContextMenuForTarget(target, x, y, openerEl) {
    const seq = ++contextMenuOpenSeq;
    const resolvedTarget = target || document.activeElement || editorEl;
    const resolvedOpener = openerEl !== undefined ? openerEl : document.activeElement;
    const inDrawTextEditor = resolvedTarget && resolvedTarget.classList && resolvedTarget.classList.contains('img-draw-text-editor');
    contextMenuTargetDrawWrap = (!inDrawTextEditor && resolvedTarget && typeof resolvedTarget.closest === 'function')
      ? resolvedTarget.closest('.img-draw-wrap.is-editing')
      : null;
    if (resolvedTarget === editorSecondary) {
      contextMenuTargetEditor = editorSecondary;
    } else if (resolvedTarget === editorEl) {
      contextMenuTargetEditor = editorEl;
    } else if (editorSecondary && resolvedOpener === editorSecondary) {
      contextMenuTargetEditor = editorSecondary;
    } else if (resolvedOpener === editorEl) {
      contextMenuTargetEditor = editorEl;
    } else {
      contextMenuTargetEditor = getActiveEditor();
    }
    if (agentBridge) agentBridge.captureEditorSelection();
    hideAllContextMenus({ clearOpener: false });

    // 0. Right-click or keyboard context trigger on Agent Tab Strip or Agent Pane
    const bridgeForCtx = ensureAgentBridge();
    const inAgentZone = isSplitMode && secondaryViewMode === 'agent' && resolvedTarget && typeof resolvedTarget.closest === 'function'
      && !!resolvedTarget.closest('#tab-index-right, #secondary-pane-header, #secondary-agent-pane');
    if (inAgentZone && bridgeForCtx) {
      await ensureAgentTabContextMenuHydrated();
      if (seq !== contextMenuOpenSeq) return;
      if (bridgeForCtx.openAgentTabContextMenu({ target: resolvedTarget, clientX: x, clientY: y }, positionContextMenu, resolvedOpener)) {
        return;
      }
    }

    // 1. Right-click or keyboard context trigger on Tab Item or Tab Strip
    const tabEl = resolvedTarget && resolvedTarget.closest ? resolvedTarget.closest('.tab-item') : null;
    const tabStripEl = resolvedTarget && resolvedTarget.closest ? resolvedTarget.closest('.tab-strip') : null;
    if (tabEl || tabStripEl) {
      const targetId = tabEl ? tabEl.dataset.tabId : (contextMenuTargetTabId || activeTabId);
      contextMenuTargetTabId = targetId || activeTabId;
      await ensureTabContextMenuHydrated();
      if (seq !== contextMenuOpenSeq) return;
      if (tabContextMenu) {
        positionContextMenu(tabContextMenu, x, y, resolvedOpener);
        return;
      }
    }

    // 2. Right-click or keyboard context trigger on Status Bar
    const statusBarEl = resolvedTarget && resolvedTarget.closest ? resolvedTarget.closest('#status-bar') : null;
    if (statusBarEl) {
      await ensureStatusContextMenuHydrated();
      if (seq !== contextMenuOpenSeq) return;
      if (statusContextMenu) {
        positionContextMenu(statusContextMenu, x, y, resolvedOpener);
        return;
      }
    }

    // 3. Regular Editor / Workspace Context Menu
    await ensureContextMenuHydrated();
    if (seq !== contextMenuOpenSeq || !contextMenu) return;
    if (window.ChromeLayout && !window.ChromeLayout.hasVisibleItems('context')) {
      return;
    }
    forgetContextTabUnlessOnTab(resolvedTarget);
    syncTabsSubmenu();
    if (agentBridge) agentBridge.syncHarnessContextMenuItems();
    if (typeof window.ChromeLayout?.syncDividers === 'function') {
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
    if (x === 0 && y === 0 && typeof window.MenuA11y?.computeAnchorPoint === 'function') {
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
    const pt = (typeof window.MenuA11y?.computeAnchorPoint === 'function')
      ? window.MenuA11y.computeAnchorPoint(active, { width: window.innerWidth, height: window.innerHeight })
      : { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
    openContextMenuForTarget(active, pt.x, pt.y, active);
  });

  window.addEventListener('click', (e) => {
    const subEl = byId('ctx-tabs-submenu');
    const fmtSubEl = byId('ctx-format-submenu');
    const inCtx = contextMenu && contextMenu.contains(e.target);
    const inTabCtx = tabContextMenu && tabContextMenu.contains(e.target);
    const inAgentTabCtx = agentTabContextMenu && agentTabContextMenu.contains(e.target);
    const inStatCtx = statusContextMenu && statusContextMenu.contains(e.target);
    const inSub = subEl && subEl.contains(e.target);
    const inHeaderOverflow = (headerOverflowMenu && headerOverflowMenu.contains(e.target))
      || (btnHeaderOverflow && btnHeaderOverflow.contains(e.target));
    const inSecondaryOverflow = (secondaryPaneOverflowMenu && secondaryPaneOverflowMenu.contains(e.target))
      || (btnSecondaryOverflow && btnSecondaryOverflow.contains(e.target));
    const inFmtSub = fmtSubEl && fmtSubEl.contains(e.target);
    if (!inCtx && !inTabCtx && !inAgentTabCtx && !inStatCtx && !inSub && !inFmtSub && !inHeaderOverflow && !inSecondaryOverflow) {
      hideAllContextMenus();
    }
  });

  function bindDeferredContextMenuActions() {
    if (!contextMenu && !tabContextMenu && !statusContextMenu) return;
  // Tab Header Context Menu Actions
  if (tabContextMenu && !tabContextMenu.__sykiCtxBound) {
    tabContextMenu.__sykiCtxBound = true;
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

    const btnTabReopenClosed = document.getElementById('tab-ctx-reopen-closed');
    if (btnTabReopenClosed) {
      btnTabReopenClosed.onclick = () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        reopenClosedTab();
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
        const otherTabIds = tabs.filter(t => t.id !== targetId).map(t => t.id);
        await closeTabsBatch(otherTabIds);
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
          const belowTabIds = tabs.slice(targetIdx + 1).map(t => t.id);
          await closeTabsBatch(belowTabIds);
        }
      };
    }

    const btnTabCloseSaved = document.getElementById('tab-ctx-close-saved');
    if (btnTabCloseSaved) {
      btnTabCloseSaved.onclick = async () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        const savedTabIds = tabs.filter(t => !t.isDirty && t.path).map(t => t.id);
        await closeTabsBatch(savedTabIds);
      };
    }

    const btnTabCloseAll = document.getElementById('tab-ctx-close-all');
    if (btnTabCloseAll) {
      btnTabCloseAll.onclick = async () => {
        hideAllContextMenus();
        contextMenuTargetTabId = null;
        const allTabIds = tabs.map(t => t.id);
        await closeTabsBatch(allTabIds);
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
  if (statusContextMenu && !statusContextMenu.__sykiCtxBound) {
    statusContextMenu.__sykiCtxBound = true;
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
        dismissFloatingToast({ restoreFocus: false });
        ++toastSeq;
        lastNonInteractiveToast = null;
        if (statMessage) {
          statMessage.textContent = '';
          statMessage.title = '';
          statMessage.removeAttribute('data-quiet');
          statMessage.removeAttribute('data-important');
          statMessage.removeAttribute('data-toast-active');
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
  if (contextMenu && !contextMenu.__sykiCtxBound) {
  contextMenu.__sykiCtxBound = true;
  const ctxUndo = document.getElementById('ctx-undo');
  if (ctxUndo) {
    ctxUndo.onclick = () => {
      contextMenu.classList.add('hidden');
      const ed = resolveContextMenuEditor();
      if (tabUndoHistory && (ed === editorEl || ed === editorSecondary)) {
        applyTabUndoRedo(ed, 'undo');
      } else {
        if (ed && typeof ed.focus === 'function') ed.focus();
        document.execCommand('undo');
      }
    };
  }
  const ctxRedo = document.getElementById('ctx-redo');
  if (ctxRedo) {
    ctxRedo.onclick = () => {
      contextMenu.classList.add('hidden');
      const ed = resolveContextMenuEditor();
      if (tabUndoHistory && (ed === editorEl || ed === editorSecondary)) {
        applyTabUndoRedo(ed, 'redo');
      } else {
        if (ed && typeof ed.focus === 'function') ed.focus();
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
  const ctxHasLlm = !window.backend || !!window.backend.queryLLMAsync;
  const ctxLlmQuery = document.getElementById('ctx-llm-query');
  if (ctxLlmQuery) {
    if (ctxHasLlm) {
      ctxLlmQuery.onclick = () => {
        contextMenu.classList.add('hidden');
        openInlinePromptBar();
      };
    } else {
      ctxLlmQuery.classList.add('hidden');
    }
  }
  const ctxAiCorrect = document.getElementById('ctx-ai-correct');
  if (ctxAiCorrect) {
    if (ctxHasLlm) {
      ctxAiCorrect.onclick = () => {
        contextMenu.classList.add('hidden');
        triggerAICorrection();
      };
    } else {
      ctxAiCorrect.classList.add('hidden');
    }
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
    if (ctxHasLlm) {
      ctxConvertMermaid.onclick = () => {
        contextMenu.classList.add('hidden');
        convertSelectionToMermaid();
      };
    } else {
      ctxConvertMermaid.classList.add('hidden');
    }
  }
  const ctxMermaidToImage = document.getElementById('ctx-mermaid-to-image');
  if (ctxMermaidToImage) {
    if (!window.backend || !!window.backend.generateImageAsync) {
      ctxMermaidToImage.onclick = () => {
        contextMenu.classList.add('hidden');
        generateImageFromMermaid();
      };
    } else {
      ctxMermaidToImage.classList.add('hidden');
    }
  }
  document.getElementById('ctx-save-txt').onclick = () => {
    contextMenu.classList.add('hidden');
    exportPlainText();
  };
  const ctxCopyRichText = document.getElementById('ctx-copy-rich-text');
  if (ctxCopyRichText) {
    ctxCopyRichText.onclick = () => {
      contextMenu.classList.add('hidden');
      copyAsRichText();
    };
  }
  document.getElementById('ctx-cut').onclick = async () => {
    contextMenu.classList.add('hidden');
    const drawWrap = contextMenuTargetDrawWrap;
    contextMenuTargetDrawWrap = null;
    if (drawWrap && typeof drawWrap._imgDrawCut === 'function') {
      contextMenuTargetEditor = null;
      drawWrap._imgDrawCut();
      return;
    }
    const ed = resolveContextMenuEditor();
    if (!ed || typeof ed.selectionStart !== 'number' || typeof ed.selectionEnd !== 'number') return;
    const start = ed.selectionStart;
    const end = ed.selectionEnd;
    if (end <= start) return;
    const selected = ed.value.slice(start, end);
    const copied = await copyTextToClipboard(selected);
    if (!copied) return;
    replaceRangeWithUndo(ed, start, end, '');
    onEditorInput(ed);
  };
  document.getElementById('ctx-copy').onclick = () => {
    contextMenu.classList.add('hidden');
    const drawWrap = contextMenuTargetDrawWrap;
    contextMenuTargetDrawWrap = null;
    if (drawWrap && typeof drawWrap._imgDrawCopy === 'function') {
      contextMenuTargetEditor = null;
      drawWrap._imgDrawCopy();
      return;
    }
    const ed = resolveContextMenuEditor();
    const editorSelected = (ed && typeof ed.selectionStart === 'number' && typeof ed.selectionEnd === 'number' && ed.selectionEnd > ed.selectionStart)
      ? ed.value.slice(ed.selectionStart, ed.selectionEnd)
      : '';
    const docSelected = typeof window.getSelection === 'function' ? String(window.getSelection() || '') : '';
    const text = editorSelected || docSelected;
    if (text) copyTextToClipboard(text);
  };
  document.getElementById('ctx-paste').onclick = () => {
    contextMenu.classList.add('hidden');
    const drawWrap = contextMenuTargetDrawWrap;
    contextMenuTargetDrawWrap = null;
    if (drawWrap && typeof drawWrap._imgDrawPaste === 'function') {
      contextMenuTargetEditor = null;
      drawWrap._imgDrawPaste();
      return;
    }
    const ed = resolveContextMenuEditor();
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') return;
    navigator.clipboard.readText().then(text => {
      insertTextWithUndo(text, ed);
      onEditorInput(ed);
    }).catch(() => {});
  };
  document.getElementById('ctx-select-all').onclick = () => {
    contextMenu.classList.add('hidden');
    const ed = resolveContextMenuEditor();
    if (!ed) return;
    if (typeof ed.focus === 'function') ed.focus();
    if (typeof ed.select === 'function') ed.select();
  };
  document.getElementById('ctx-insert-date').onclick = () => {
    contextMenu.classList.add('hidden');
    const ed = resolveContextMenuEditor();
    insertDateAtCursor(ed);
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
  const ctxSettings = document.getElementById('ctx-settings');
  if (ctxSettings) {
    ctxSettings.onclick = () => {
      contextMenu.classList.add('hidden');
      openSettings();
    };
  }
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
  }
  }
  bindDeferredContextMenuActions();

  // Header Button Bindings
  btnNewTab.onclick = () => createTab();
  if (btnNewFile) btnNewFile.onclick = () => createTab();
  if (btnOpenTab) btnOpenTab.onclick = () => openFile();
  if (btnPinTabs) btnPinTabs.onclick = () => togglePinTabs();
  btnOpenFile.onclick = () => openFile();
  if (btnOpenFolder) btnOpenFolder.onclick = () => openFolder();
  btnSaveFile.onclick = () => saveActiveFile(false);
  if (btnFind) btnFind.onclick = () => openFindBar(false);
  if (btnHeaderLLM) {
    if (!window.backend || !!window.backend.queryLLMAsync) {
      btnHeaderLLM.onclick = () => openInlinePromptBar();
    } else {
      if (btnHeaderLLM.parentNode) btnHeaderLLM.parentNode.removeChild(btnHeaderLLM);
    }
  }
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
    if (window.backend?.openQuickCapture) {
      btnQuickCapture.onclick = () => { Promise.resolve(window.backend.openQuickCapture()).catch(() => {}); };
    } else {
      if (btnQuickCapture.parentNode) btnQuickCapture.parentNode.removeChild(btnQuickCapture);
    }
  }
  if (window.VoiceInput?.onStateChange) {
    window.VoiceInput.onStateChange((recording) => {
      if (btnVoiceInput) btnVoiceInput.classList.toggle('active', !!recording);
    });
  }
  if (btnToggleSplit) btnToggleSplit.onclick = () => toggleSplitMode();
  if (btnPreviewSide) btnPreviewSide.onclick = () => openPreviewToSide();
  if (btnAgentSide) btnAgentSide.onclick = () => toggleAgentPane();
  btnTogglePreview.onclick = () => togglePreview();
  btnSettings.onclick = () => openSettings();

  function bindSecondaryHeaderListeners() {
  if (btnSecondaryPrint && startSecondaryPrint) {
    btnSecondaryPrint.addEventListener('click', startSecondaryPrint);
  }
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
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        searchMatches({ passive: true });
      }
      renderTabs();
      updateStatusBar();
    });
  }
  }
  bindSecondaryHeaderListeners();

  let deferredPopoversBound = false;
  let encodingPopController = null;
  function bindDeferredPopovers() {
    if (deferredPopoversBound) return;
    const encodingPopover = document.getElementById('encoding-popover');
    if (!statEncoding || !encodingPopover) return;
    deferredPopoversBound = true;
    statEncoding.onclick = null;
    if (statEncoding && encodingPopover) {
    const encodingOpts = Array.from(encodingPopover.querySelectorAll('.encoding-popover-opt'));

    const renderEncodingPopover = () => {
      const tab = getActiveTab();
      const cur = (tab && tab.encoding) || (statEncoding && statEncoding.textContent) || 'UTF-8';
      encodingOpts.forEach((btn) => {
        const active = btn.getAttribute('data-encoding') === cur;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    };

    const bl = typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout;

    const closeEncodingPopover = (focusTrigger) => {
      if (encodingPopController) {
        encodingPopController.close({ focus: !!focusTrigger });
      } else if (encodingPopover && !encodingPopover.classList.contains('hidden')) {
        encodingPopover.classList.add('hidden');
        statEncoding.setAttribute('aria-expanded', 'false');
        if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('encoding-popover');
        else syncFloatingToastOffset();
        if (focusTrigger && statEncoding.focus) statEncoding.focus();
      }
    };

    if (bl && typeof bl.register === 'function') {
      bl.register('encoding-popover', {
        priority: 20,
        group: 'right-popover',
        getEl: () => encodingPopover,
        isOpen: () => !encodingPopover.classList.contains('hidden'),
        close: () => closeEncodingPopover(false),
        baseBottom: (liveBottom) => {
          const r = statEncoding.getBoundingClientRect();
          const minBottom = (liveBottom || 0) + 6;
          return r && r.height > 0 ? Math.max(minBottom, Math.round(window.innerHeight - r.top + 6)) : minBottom;
        }
      });
    }

    const positionEncodingPopover = () => {
      if (!encodingPopover) return;
      const liveBottom = bl && typeof bl.getBottomInset === 'function' ? bl.getBottomInset() : 0;
      const r = statEncoding.getBoundingClientRect();
      encodingPopover.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
      encodingPopover.style.bottom = `${Math.max(liveBottom + 6, Math.round(window.innerHeight - r.top + 6))}px`;
      if (bl && typeof bl.recalculate === 'function') bl.recalculate();
      else syncFloatingToastOffset();
    };

    if (encodingPopover && typeof window.A11y?.bindPopover === 'function') {
      encodingPopController = window.A11y.bindPopover({
        trigger: statEncoding,
        popover: encodingPopover,
        initialFocus: () => {
          const tab = getActiveTab();
          const cur = (tab && tab.encoding) || (statEncoding && statEncoding.textContent) || 'UTF-8';
          return encodingOpts.find((btn) => btn.getAttribute('data-encoding') === cur) || encodingOpts[0] || null;
        },
        onOpen: () => {
          if (bl && typeof bl.notifyOpen === 'function') bl.notifyOpen('encoding-popover');
          renderEncodingPopover();
        },
        onClose: () => {
          if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('encoding-popover');
          else syncFloatingToastOffset();
        },
        position: positionEncodingPopover
      });
    } else if (encodingPopover) {
      statEncoding.onclick = (e) => {
        e.stopPropagation();
        const willOpen = encodingPopover.classList.contains('hidden');
        if (willOpen) {
          if (bl && typeof bl.notifyOpen === 'function') bl.notifyOpen('encoding-popover');
          renderEncodingPopover();
          encodingPopover.classList.remove('hidden');
          statEncoding.setAttribute('aria-expanded', 'true');
          positionEncodingPopover();
        } else {
          encodingPopover.classList.add('hidden');
          statEncoding.setAttribute('aria-expanded', 'false');
          if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('encoding-popover');
          else syncFloatingToastOffset();
        }
      };
    }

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
  }
  if (statAutosave) statAutosave.onclick = () => handleAutosaveStatusClick();
  if (statHighContrast) statHighContrast.onclick = () => toggleHighContrast();
  bindDeferredPopovers();
  if (statEncoding && !deferredPopoversBound) {
    statEncoding.onclick = async (e) => {
      e.stopPropagation();
      await ensureModalHydrated('encoding-popover', 'partials/encoding-popover.html', bindDeferredPopovers);
      if (encodingPopController) {
        encodingPopController.open();
      } else if (typeof statEncoding.onclick === 'function') {
        statEncoding.onclick(e);
      }
    };
  }
  let deferredZoomBound = false;
  let zoomPopController = null;
  function bindZoomPopover() {
    if (deferredZoomBound) return;
    const zoomPopover = document.getElementById('zoom-popover');
    if (!statZoom || !zoomPopover) return;
    deferredZoomBound = true;
    statZoom.onclick = null;
    const zoomPopOut = document.getElementById('zoom-pop-out');
    const zoomPopIn = document.getElementById('zoom-pop-in');
    const zoomPopReset = document.getElementById('zoom-pop-reset');

    const bl = typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout;

    const closeZoomPopover = () => {
      if (zoomPopController) {
        zoomPopController.close({ focus: false });
      } else if (zoomPopover && !zoomPopover.classList.contains('hidden')) {
        zoomPopover.classList.add('hidden');
        statZoom.setAttribute('aria-expanded', 'false');
        if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('zoom-popover');
        else syncFloatingToastOffset();
      }
    };

    if (bl && typeof bl.register === 'function') {
      bl.register('zoom-popover', {
        priority: 20,
        group: 'right-popover',
        getEl: () => zoomPopover,
        isOpen: () => !zoomPopover.classList.contains('hidden'),
        close: closeZoomPopover,
        baseBottom: (liveBottom) => {
          const r = statZoom.getBoundingClientRect();
          const minBottom = (liveBottom || 0) + 6;
          return r && r.height > 0 ? Math.max(minBottom, Math.round(window.innerHeight - r.top + 6)) : minBottom;
        }
      });
    }

    const positionZoomPopover = () => {
      if (!zoomPopover) return;
      const liveBottom = bl && typeof bl.getBottomInset === 'function' ? bl.getBottomInset() : 0;
      const r = statZoom.getBoundingClientRect();
      zoomPopover.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
      zoomPopover.style.bottom = `${Math.max(liveBottom + 6, Math.round(window.innerHeight - r.top + 6))}px`;
      if (bl && typeof bl.recalculate === 'function') bl.recalculate();
      else syncFloatingToastOffset();
    };

    if (zoomPopover && typeof window.A11y?.bindPopover === 'function') {
      zoomPopController = window.A11y.bindPopover({
        trigger: statZoom,
        popover: zoomPopover,
        initialFocus: zoomPopOut,
        onOpen: () => {
          if (bl && typeof bl.notifyOpen === 'function') bl.notifyOpen('zoom-popover');
          translateDomSubtree(zoomPopover, false);
          renderZoomStatus();
        },
        onClose: () => {
          if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('zoom-popover');
          else syncFloatingToastOffset();
        },
        position: positionZoomPopover
      });
    } else {
      statZoom.onclick = (e) => {
        e.stopPropagation();
        if (!zoomPopover) return zoomReset();
        const willOpen = zoomPopover.classList.contains('hidden');
        if (willOpen) {
          if (bl && typeof bl.notifyOpen === 'function') bl.notifyOpen('zoom-popover');
          translateDomSubtree(zoomPopover, false);
          renderZoomStatus();
          zoomPopover.classList.remove('hidden');
          statZoom.setAttribute('aria-expanded', 'true');
          positionZoomPopover();
        } else {
          zoomPopover.classList.add('hidden');
          statZoom.setAttribute('aria-expanded', 'false');
          if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('zoom-popover');
          else syncFloatingToastOffset();
        }
      };
    }
    if (zoomPopOut) zoomPopOut.onclick = (e) => { e.stopPropagation(); zoomOut(); };
    if (zoomPopIn) zoomPopIn.onclick = (e) => { e.stopPropagation(); zoomIn(); };
    if (zoomPopReset) zoomPopReset.onclick = (e) => { e.stopPropagation(); zoomReset(); };
  }
  bindZoomPopover();
  if (statZoom && !deferredZoomBound) {
    statZoom.onclick = async (e) => {
      e.stopPropagation();
      await ensureModalHydrated('zoom-popover', 'partials/zoom-popover.html', bindZoomPopover);
      if (zoomPopController) {
        zoomPopController.open();
      } else if (typeof statZoom.onclick === 'function') {
        statZoom.onclick(e);
      }
    };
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

  // Header Help button: wired via A11y.bindPopover in the help menu section below (with openHelpMenu fallback when absent).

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
    if (typeof window.MenuA11y?.closeAllMenus === 'function') {
      window.MenuA11y.closeAllMenus({ restoreFocus: !!refocus });
    } else {
      headerOverflowMenu.classList.add('hidden');
      if (btnHeaderOverflow) btnHeaderOverflow.setAttribute('aria-expanded', 'false');
      if (refocus && btnHeaderOverflow && typeof btnHeaderOverflow.focus === 'function') btnHeaderOverflow.focus();
    }
  }

  function createHeaderOverflowDivider() {
    const div = document.createElement('div');
    div.className = 'menu-divider';
    div.setAttribute('role', 'separator');
    return div;
  }

  function appendOverflowShortcutSpan(item, shortcut) {
    if (!shortcut) return;
    const scSpan = document.createElement('span');
    scSpan.className = 'overflow-menu-shortcut';
    scSpan.setAttribute('aria-hidden', 'true');
    scSpan.textContent = shortcut;
    item.appendChild(scSpan);
  }

  function createOverflowToolItem(srcBtn, opts) {
    const o = opts || {};
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item overflow-menu-item';
    const isPressed = srcBtn.getAttribute('aria-pressed') === 'true';
    const isToggle = srcBtn.hasAttribute('aria-pressed') || (typeof o.isToggle === 'function' && o.isToggle(srcBtn));
    const isActive = srcBtn.classList.contains('active') || isPressed;
    item.setAttribute('role', isToggle ? 'menuitemcheckbox' : 'menuitem');
    item.setAttribute('data-source-id', srcBtn.id);
    if (isActive) item.classList.add('active');
    if (isToggle) {
      const checked = o.checkedFromActive ? isActive : isPressed;
      item.setAttribute('aria-checked', checked ? 'true' : 'false');
    }
    if (o.syncDisabled && srcBtn.disabled) item.disabled = true;

    const rawTitle = appendOverflowToolIconAndLabel(item, srcBtn);
    if (o.includeShortcut) {
      const shortcut = (typeof window.ChromeLayout?.extractShortcut === 'function')
        ? window.ChromeLayout.extractShortcut(rawTitle)
        : '';
      appendOverflowShortcutSpan(item, shortcut);
    }
    if (typeof o.decorate === 'function') {
      o.decorate(item, srcBtn);
    }

    item.onclick = (e) => {
      e.stopPropagation();
      if (typeof o.closeMenu === 'function') o.closeMenu(false);
      if (o.guardDisabled) {
        if (!srcBtn.disabled && typeof srcBtn.click === 'function') srcBtn.click();
      } else {
        srcBtn.click();
      }
    };
    return item;
  }

  function openOverflowPopoverMenu(menuEl, openerEl, items) {
    if (typeof window.MenuA11y?.openMenu === 'function') {
      window.MenuA11y.openMenu(menuEl, {
        doc: document,
        opener: openerEl,
        focus: true
      });
    } else {
      menuEl.classList.remove('hidden');
      openerEl.setAttribute('aria-expanded', 'true');
      items[0].focus();
    }
  }

  function createHeaderOverflowToolItem(srcBtn) {
    return createOverflowToolItem(srcBtn, {
      includeShortcut: true,
      closeMenu: closeHeaderOverflowMenu,
      decorate: (item, btn) => {
        if (btn.id === 'btn-help' && helpUpdateBadge && !helpUpdateBadge.classList.contains('hidden')) {
          const dot = document.createElement('span');
          dot.className = 'overflow-update-badge';
          dot.setAttribute('aria-hidden', 'true');
          if (helpUpdateBadge.title) dot.title = helpUpdateBadge.title;
          item.appendChild(dot);
        }
      }
    });
  }

  function createHeaderOverflowUtilityItem({ actionId, iconSvg, label, shortcut, onClick }) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item overflow-menu-item overflow-menu-utility-item';
    item.setAttribute('role', 'menuitem');
    item.setAttribute('data-overflow-action', actionId);
    if (iconSvg) {
      item.insertAdjacentHTML('beforeend', iconSvg);
    }
    const labelSpan = document.createElement('span');
    labelSpan.className = 'menu-label overflow-menu-label';
    labelSpan.textContent = label;
    item.appendChild(labelSpan);
    appendOverflowShortcutSpan(item, shortcut);
    item.onclick = (e) => {
      e.stopPropagation();
      closeHeaderOverflowMenu(false);
      onClick();
    };
    return item;
  }

  async function openCustomizeToolbarSettings() {
    await openSettings('general');
    const layoutDetailsEl = getLayoutDetailsEl();
    const section = layoutDetailsEl && layoutDetailsEl.closest ? layoutDetailsEl.closest('details.settings-section') : null;
    if (section) {
      section.open = true;
    }
    await renderLayoutEditors();
    const target = section || layoutDetailsEl;
    if (target && typeof target.scrollIntoView === 'function') {
      const scrollNow = () => {
        try {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (_) {
          target.scrollIntoView();
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(scrollNow);
      } else {
        scrollNow();
      }
    }
  }

  function populateHeaderOverflowMenu() {
    if (!headerOverflowMenu) return [];
    const overflowedRaw = (typeof window.ChromeLayout?.getOverflowedToolbarButtons === 'function')
      ? window.ChromeLayout.getOverflowedToolbarButtons(document)
      : [];
    const layoutHiddenRaw = (typeof window.ChromeLayout?.getLayoutHiddenToolbarButtons === 'function')
      ? window.ChromeLayout.getLayoutHiddenToolbarButtons(document)
      : [];
    const seenIds = new Set();
    const isTabsTop = !!(document.body && document.body.classList.contains('tabs-top'));
    const overflowed = [];
    overflowedRaw.forEach((srcBtn) => {
      const forcedVisible = isTabsTop && srcBtn && (srcBtn.id === 'btn-new-file' || srcBtn.id === 'btn-open-file');
      if (!srcBtn || !srcBtn.id || srcBtn.classList.contains('hidden') || (srcBtn.classList.contains('layout-hidden') && !forcedVisible)) return;
      if (seenIds.has(srcBtn.id)) return;
      seenIds.add(srcBtn.id);
      overflowed.push(srcBtn);
    });
    const layoutHidden = [];
    layoutHiddenRaw.forEach((srcBtn) => {
      if (!srcBtn || !srcBtn.id || srcBtn.classList.contains('hidden') || !srcBtn.classList.contains('layout-hidden')) return;
      if (seenIds.has(srcBtn.id)) return;
      seenIds.add(srcBtn.id);
      layoutHidden.push(srcBtn);
    });

    headerOverflowMenu.innerHTML = '';
    if (!overflowed.length && !layoutHidden.length) return [];

    const created = [];
    if (overflowed.length) {
      overflowed.forEach((srcBtn) => {
        const item = createHeaderOverflowToolItem(srcBtn);
        headerOverflowMenu.appendChild(item);
        created.push(item);
      });
    }

    if (overflowed.length && layoutHidden.length) {
      headerOverflowMenu.appendChild(createHeaderOverflowDivider());
    }

    if (layoutHidden.length) {
      const heading = document.createElement('div');
      heading.className = 'overflow-menu-section-label';
      heading.setAttribute('role', 'presentation');
      heading.textContent = t('headerOverflowHiddenSection');
      headerOverflowMenu.appendChild(heading);

      layoutHidden.forEach((srcBtn) => {
        const item = createHeaderOverflowToolItem(srcBtn);
        headerOverflowMenu.appendChild(item);
        created.push(item);
      });
    }

    headerOverflowMenu.appendChild(createHeaderOverflowDivider());

    const quickPickEff = getEffectiveShortcut('quickPick');
    const quickPickSc = quickPickEff ? formatShortcutForDisplay(quickPickEff) : '';
    const cmdPaletteItem = createHeaderOverflowUtilityItem({
      actionId: 'command-palette',
      iconSvg: '<svg class="menu-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z"></path></svg>',
      label: t('headerOverflowCommandPalette'),
      shortcut: quickPickSc,
      onClick: () => openQuickPick()
    });
    headerOverflowMenu.appendChild(cmdPaletteItem);
    created.push(cmdPaletteItem);

    const customizeItem = createHeaderOverflowUtilityItem({
      actionId: 'customize-toolbar',
      iconSvg: '<svg class="menu-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6"></line><circle cx="9" cy="6" r="2"></circle><line x1="4" y1="12" x2="20" y2="12"></line><circle cx="15" cy="12" r="2"></circle><line x1="4" y1="18" x2="20" y2="18"></line><circle cx="11" cy="18" r="2"></circle></svg>',
      label: t('headerOverflowCustomizeToolbar'),
      shortcut: '',
      onClick: () => { openCustomizeToolbarSettings(); }
    });
    headerOverflowMenu.appendChild(customizeItem);
    created.push(customizeItem);

    return created;
  }

  function recomputeHeaderOverflow() {
    if (!window.ChromeLayout || typeof window.ChromeLayout.recomputeToolbarOverflow !== 'function') return [];
    const overflowed = window.ChromeLayout.recomputeToolbarOverflow(document);
    const layoutHidden = (typeof window.ChromeLayout.getLayoutHiddenToolbarButtons === 'function')
      ? window.ChromeLayout.getLayoutHiddenToolbarButtons(document)
      : [];
    syncHeaderOverflowUpdateBadge();
    if (isHeaderOverflowOpen()) {
      if (!overflowed.length) {
        closeHeaderOverflowMenu(false);
      } else {
        populateHeaderOverflowMenu();
        positionHeaderOverflowMenu();
        if (typeof window.MenuA11y?.syncMenu === 'function') {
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
    openOverflowPopoverMenu(headerOverflowMenu, btnHeaderOverflow, items);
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
    let headerResizeSeen = false;
    const headerResizeObserver = new ResizeObserver(() => {
      if (!headerResizeSeen) { headerResizeSeen = true; return; }
      scheduleHeaderOverflowRecompute();
    });
    headerResizeObserver.observe(headerElForOverflow);
  }
  window.addEventListener('resize', scheduleHeaderOverflowRecompute, { passive: true });
  if (typeof window.ChromeLayout?.onToolbarLayoutChange === 'function') {
    window.ChromeLayout.onToolbarLayoutChange(scheduleHeaderOverflowRecompute);
  }

  // --- Compact Secondary Pane Header & Overflow Menu (ResizeObserver + MenuA11y) ---
  const SECONDARY_PANE_COMPACT_WIDTH = 340;
  const SECONDARY_PANE_OVERFLOW_IDS = [
    'btn-secondary-sync',
    'btn-secondary-print',
    'btn-secondary-agent',
    'btn-pty-loop-stop',
    'btn-pty-mermaid-preview',
    'btn-pty-copy-to-left',
    'btn-pty-summarize-to-left'
  ];

  function isSecondaryOverflowOpen() {
    return !!secondaryPaneOverflowMenu && !secondaryPaneOverflowMenu.classList.contains('hidden');
  }

  function closeSecondaryOverflowMenu(refocus) {
    if (!isSecondaryOverflowOpen()) return;
    if (typeof window.MenuA11y?.closeAllMenus === 'function') {
      window.MenuA11y.closeAllMenus({ restoreFocus: !!refocus });
    } else {
      secondaryPaneOverflowMenu.classList.add('hidden');
      if (btnSecondaryOverflow) btnSecondaryOverflow.setAttribute('aria-expanded', 'false');
      if (refocus && btnSecondaryOverflow && typeof btnSecondaryOverflow.focus === 'function') btnSecondaryOverflow.focus();
    }
  }

  function isSecondaryOverflowSourceActive(srcBtn) {
    if (!srcBtn || srcBtn.hidden) return false;
    if (srcBtn.classList.contains('hidden') || srcBtn.classList.contains('layout-hidden')) return false;
    if (srcBtn.style && srcBtn.style.display === 'none') return false;
    if (srcBtn.id === 'btn-secondary-sync' && secondaryViewMode !== 'preview') return false;
    return true;
  }

  function createSecondaryOverflowToolItem(srcBtn) {
    return createOverflowToolItem(srcBtn, {
      isToggle: (btn) => btn.id === 'btn-secondary-sync' || btn.id === 'btn-secondary-agent',
      checkedFromActive: true,
      syncDisabled: true,
      guardDisabled: true,
      closeMenu: closeSecondaryOverflowMenu
    });
  }

  function populateSecondaryOverflowMenu() {
    if (!secondaryPaneOverflowMenu) return [];
    secondaryPaneOverflowMenu.innerHTML = '';
    const created = [];
    for (let i = 0; i < SECONDARY_PANE_OVERFLOW_IDS.length; i++) {
      const srcBtn = document.getElementById(SECONDARY_PANE_OVERFLOW_IDS[i]);
      if (!isSecondaryOverflowSourceActive(srcBtn)) continue;
      const item = createSecondaryOverflowToolItem(srcBtn);
      secondaryPaneOverflowMenu.appendChild(item);
      created.push(item);
    }
    return created;
  }

  function positionSecondaryOverflowMenu() {
    if (!secondaryPaneOverflowMenu || !btnSecondaryOverflow) return;
    const r = btnSecondaryOverflow.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 320;
    const pad = 8;
    secondaryPaneOverflowMenu.style.top = `${Math.round(r.bottom + 4)}px`;
    secondaryPaneOverflowMenu.style.left = 'auto';
    secondaryPaneOverflowMenu.style.right = `${Math.max(pad, Math.round(vw - r.right))}px`;
    secondaryPaneOverflowMenu.style.maxWidth = `${Math.max(160, vw - pad * 2)}px`;
  }

  function syncSecondaryPaneCompact(explicitWidth) {
    if (!secondaryPane) return false;
    const w = (typeof explicitWidth === 'number' && Number.isFinite(explicitWidth))
      ? explicitWidth
      : (secondaryPane.clientWidth || (typeof secondaryPane.getBoundingClientRect === 'function' ? secondaryPane.getBoundingClientRect().width : 0));
    const isCompact = !!(isSplitMode && w > 0 && w <= SECONDARY_PANE_COMPACT_WIDTH);
    secondaryPane.classList.toggle('pane-compact', isCompact);
    if (!isCompact && isSecondaryOverflowOpen()) {
      closeSecondaryOverflowMenu(false);
    } else if (isCompact && isSecondaryOverflowOpen()) {
      const items = populateSecondaryOverflowMenu();
      if (!items.length) {
        closeSecondaryOverflowMenu(false);
      } else {
        positionSecondaryOverflowMenu();
        if (typeof window.MenuA11y?.syncMenu === 'function') {
          window.MenuA11y.syncMenu(secondaryPaneOverflowMenu, document);
        }
      }
    }
    return isCompact;
  }

  function openSecondaryOverflowMenu() {
    if (!btnSecondaryOverflow || !secondaryPaneOverflowMenu) return;
    if (isSecondaryOverflowOpen()) {
      closeSecondaryOverflowMenu(true);
      return;
    }
    hideAllContextMenus({ clearOpener: false });
    const items = populateSecondaryOverflowMenu();
    if (!items.length) return;
    positionSecondaryOverflowMenu();
    openOverflowPopoverMenu(secondaryPaneOverflowMenu, btnSecondaryOverflow, items);
  }

  function bindSecondaryOverflowAndResize() {
    if (btnSecondaryOverflow) {
      btnSecondaryOverflow.onclick = (e) => {
        e.stopPropagation();
        openSecondaryOverflowMenu();
      };
      btnSecondaryOverflow.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          e.stopPropagation();
          if (!isSecondaryOverflowOpen()) openSecondaryOverflowMenu();
        }
      });
    }

    if (secondaryPane && typeof ResizeObserver === 'function') {
      const secondaryPaneResizeObserver = new ResizeObserver((entries) => {
        const entry = entries && entries[0];
        const w = entry && entry.contentRect ? entry.contentRect.width : undefined;
        syncSecondaryPaneCompact(w);
      });
      secondaryPaneResizeObserver.observe(secondaryPane);
    }
  }
  bindSecondaryOverflowAndResize();

  let lastStatusBarInsetPx = null;
  function syncStatusBarInset(explicitHeight) {
    const root = document.documentElement;
    const sb = document.getElementById('status-bar');
    if (!root || !root.style || !sb) return;
    const vw = window.innerWidth || root.clientWidth || 0;
    let nextPx = null;
    if (vw > 0 && vw <= 520) {
      const h = (typeof explicitHeight === 'number' && Number.isFinite(explicitHeight))
        ? Math.ceil(explicitHeight)
        : Math.ceil(typeof sb.getBoundingClientRect === 'function' ? sb.getBoundingClientRect().height : (sb.offsetHeight || 0));
      if (h > 32) nextPx = h;
    }
    if (nextPx === lastStatusBarInsetPx) return;
    lastStatusBarInsetPx = nextPx;
    if (nextPx !== null) {
      root.style.setProperty('--ov-inset-bottom', `${nextPx}px`);
    } else {
      root.style.removeProperty('--ov-inset-bottom');
    }
  }
  const statusBarForInset = document.getElementById('status-bar');
  if (statusBarForInset && typeof ResizeObserver === 'function') {
    const statusBarResizeObserver = new ResizeObserver((entries) => {
      const entry = entries && entries[0];
      const box = entry && entry.borderBoxSize && entry.borderBoxSize[0];
      const h = box && typeof box.blockSize === 'number'
        ? box.blockSize
        : (entry && entry.contentRect ? entry.contentRect.height : undefined);
      syncStatusBarInset(h);
    });
    statusBarResizeObserver.observe(statusBarForInset);
  }
  syncStatusBarInset();

  window.addEventListener('resize', () => {
    syncSecondaryPaneCompact();
    if (isSplitMode) syncSplitOrientation();
    syncStatusBarInset();
  }, { passive: true });

  function renderStatusOverflowMenu() {
    if (!statusOverflowMenu) return;
    statusOverflowMenu.innerHTML = '';
    statusOverflowMenu.setAttribute('aria-label', t('statOverflowTitle'));

    const addToggleRow = (labelText, sourceBtn, getBtnLabel, onClick, opts) => {
      if (!sourceBtn) return;
      const row = document.createElement('div');
      row.className = 'status-overflow-row';
      const label = document.createElement('span');
      label.className = 'status-overflow-label';
      const labelKey = (sourceBtn.id && String(sourceBtn.id).trim())
        || (opts && opts.fallbackKey)
        || String(labelText || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
        || 'toggle';
      const labelId = `status-overflow-label-${labelKey}`;
      const btnId = `status-overflow-action-${labelKey}`;
      label.id = labelId;
      label.textContent = labelText;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = btnId;
      btn.className = 'status-overflow-action';
      btn.setAttribute('aria-labelledby', `${labelId} ${btnId}`);
      btn.setAttribute('data-source-id', sourceBtn.id);
      const syncBtn = () => {
        btn.textContent = getBtnLabel();
        const pressed = sourceBtn.getAttribute('aria-pressed');
        if (pressed !== null) btn.setAttribute('aria-pressed', pressed);
        if (sourceBtn.title) btn.setAttribute('title', sourceBtn.title);
        if (opts && typeof opts.onSync === 'function') opts.onSync(btn);
      };
      syncBtn();
      btn.onclick = (e) => {
        e.stopPropagation();
        const res = onClick();
        if (res && typeof res.then === 'function') {
          res.then(() => syncBtn());
        } else {
          syncBtn();
        }
      };
      row.appendChild(label);
      row.appendChild(btn);
      statusOverflowMenu.appendChild(row);
    };

    // High Contrast (shown only while active; Settings > Appearance is the primary toggle)
    if (statHighContrast && !statHighContrast.classList.contains('hidden')) {
      addToggleRow(
        t('statOverflowHighContrast'),
        statHighContrast,
        () => (statHighContrast.getAttribute('aria-pressed') === 'true' ? t('badgeOn') : t('badgeOff')),
        () => toggleHighContrast(),
        { fallbackKey: 'high-contrast' }
      );
    }

    // Zoom controls
    if (statZoom) {
      const row = document.createElement('div');
      row.className = 'status-overflow-row';
      const label = document.createElement('span');
      label.className = 'status-overflow-label';
      label.id = 'status-overflow-label-zoom';
      label.textContent = t('zoomPopoverLabel');
      const group = document.createElement('div');
      group.className = 'status-overflow-zoom-group';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', label.id);

      const btnOut = document.createElement('button');
      btnOut.type = 'button';
      btnOut.className = 'status-overflow-action';
      btnOut.setAttribute('aria-label', t('zoomOutTitle'));
      btnOut.setAttribute('title', t('zoomOutTitle'));
      btnOut.textContent = '−';

      const btnReset = document.createElement('button');
      btnReset.type = 'button';
      btnReset.className = 'status-overflow-action';
      btnReset.setAttribute('data-source-id', 'stat-zoom');
      btnReset.setAttribute('title', t('zoomResetTitle'));

      const btnIn = document.createElement('button');
      btnIn.type = 'button';
      btnIn.className = 'status-overflow-action';
      btnIn.setAttribute('aria-label', t('zoomInTitle'));
      btnIn.setAttribute('title', t('zoomInTitle'));
      btnIn.textContent = '＋';

      const syncZoom = () => {
        const pct = (statZoom && statZoom.textContent) || '100%';
        btnReset.textContent = pct;
        btnReset.setAttribute('aria-label', t('statOverflowZoomResetAria', { pct }));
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
        t('statOverflowIme'),
        statIme,
        () => (statIme.getAttribute('aria-pressed') === 'true' ? t('badgeOn') : t('badgeOff')),
        () => toggleIME(),
        { fallbackKey: 'ime' }
      );
    }

    // Autosave (mirrors failed dirty-tab / conflict state and recovery click path from renderAutosaveStatus)
    const hasFailedDirtyTab = () => typeof tabs !== 'undefined' && Array.isArray(tabs) && tabs.some((tb) => tb.saveFailed && tb.isDirty);
    const hasConflictTab = () => typeof tabs !== 'undefined' && Array.isArray(tabs) && tabs.some((tb) => tb.diskConflict);
    addToggleRow(
      t('statOverflowAutosave'),
      statAutosave,
      () => (hasFailedDirtyTab()
        ? t('statAutosaveFailed')
        : (hasConflictTab()
          ? t('statAutosaveConflict')
          : (statAutosave && statAutosave.getAttribute('aria-pressed') === 'true' ? t('badgeOn') : t('badgeOff')))),
      () => {
        if ((hasFailedDirtyTab() || hasConflictTab()) && typeof statusOverflowController !== 'undefined' && statusOverflowController) {
          statusOverflowController.close({ focus: false });
        }
        return typeof handleAutosaveStatusClick === 'function' ? handleAutosaveStatusClick() : toggleAutoSave();
      },
      {
        fallbackKey: 'autosave',
        onSync: (btn) => {
          const failed = hasFailedDirtyTab();
          const conflicted = !failed && hasConflictTab();
          if (btn.classList) {
            if (typeof btn.classList.toggle === 'function') {
              btn.classList.toggle('status-autosave-failed', failed);
              btn.classList.toggle('status-autosave-conflict', conflicted);
            } else {
              if (failed) btn.classList.add('status-autosave-failed');
              else btn.classList.remove('status-autosave-failed');
              if (conflicted) btn.classList.add('status-autosave-conflict');
              else btn.classList.remove('status-autosave-conflict');
            }
          }
          if (failed) {
            btn.setAttribute('title', t('statAutosaveFailedTooltip'));
          } else if (conflicted) {
            btn.setAttribute('title', t('statAutosaveConflictTooltip'));
          } else {
            const on = statAutosave && statAutosave.getAttribute('aria-pressed') === 'true';
            btn.setAttribute('title', on ? t('statAutosaveTooltip') : t('statAutosaveOffTooltip'));
          }
        }
      }
    );

    // Encoding (UTF-8 / Shift_JIS / EUC-JP / UTF-16LE / UTF-16BE)
    if (statEncoding) {
      const supportedEncodings = typeof SUPPORTED_ENCODINGS !== 'undefined'
        ? SUPPORTED_ENCODINGS
        : ['UTF-8', 'Shift_JIS', 'EUC-JP', 'UTF-16LE', 'UTF-16BE'];
      const row = document.createElement('div');
      row.className = 'status-overflow-row';
      const label = document.createElement('span');
      label.className = 'status-overflow-label';
      label.id = 'status-overflow-label-encoding';
      label.textContent = t('encodingPopoverTitle');
      const group = document.createElement('div');
      group.className = 'status-overflow-zoom-group';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', label.id);

      const syncEncButtons = [];
      const syncAllEncodings = () => {
        syncEncButtons.forEach((sync) => sync());
      };
      supportedEncodings.forEach((enc) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'status-overflow-action';
        b.setAttribute('data-encoding', enc);
        b.textContent = enc;
        const sync = () => {
          const cur = (statEncoding && statEncoding.textContent) || 'UTF-8';
          b.setAttribute('aria-pressed', cur === enc ? 'true' : 'false');
        };
        sync();
        b.onclick = (e) => {
          e.stopPropagation();
          setEncoding(enc);
          syncAllEncodings();
        };
        syncEncButtons.push(sync);
        group.appendChild(b);
      });
      row.appendChild(label);
      row.appendChild(group);
      statusOverflowMenu.appendChild(row);
    }
  }

  let statusOverflowController = null;
  let onFallbackStatusOverflowResize = null;
  const detachFallbackStatusOverflowResize = () => {
    if (onFallbackStatusOverflowResize && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onFallbackStatusOverflowResize);
    }
    onFallbackStatusOverflowResize = null;
  };
  function closeStatusOverflow() {
    if (!statOverflowBtn || !statusOverflowMenu) return;
    if (typeof statusOverflowController !== 'undefined' && statusOverflowController) {
      statusOverflowController.close({ focus: false });
    } else if (!statusOverflowMenu.classList.contains('hidden')) {
      statusOverflowMenu.classList.add('hidden');
      statOverflowBtn.setAttribute('aria-expanded', 'false');
      detachFallbackStatusOverflowResize();
      const bl = getBottomLayout();
      if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('status-overflow-menu');
      else syncFloatingToastOffset();
    }
  }
  function bindStatusOverflowPopover() {
    if (!statOverflowBtn || !statusOverflowMenu) return false;
    if (statusOverflowController) return true;
    const positionStatusOverflow = () => {
      const vw = (typeof window !== 'undefined' && window.innerWidth)
        || (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientWidth)
        || 320;
      if (vw > NARROW_CHROME_BREAKPOINT) {
        if (statusOverflowController || !statusOverflowMenu.classList.contains('hidden')) {
          closeStatusOverflow();
        }
        return;
      }
      const pad = 8;
      const bl = getBottomLayout();
      const liveBottom = bl && typeof bl.getBottomInset === 'function' ? bl.getBottomInset() : 0;
      const r = statOverflowBtn.getBoundingClientRect();
      const menuRect = typeof statusOverflowMenu.getBoundingClientRect === 'function'
        ? statusOverflowMenu.getBoundingClientRect()
        : null;
      const rawMenuWidth = (menuRect && menuRect.width > 0)
        ? menuRect.width
        : (statusOverflowMenu.offsetWidth > 0 ? statusOverflowMenu.offsetWidth : 0);
      const maxAllowedWidth = Math.max(0, vw - pad * 2);
      const menuWidth = rawMenuWidth > 0
        ? Math.min(Math.ceil(rawMenuWidth), maxAllowedWidth)
        : Math.min(240, maxAllowedWidth);
      const rightPx = Math.max(pad, Math.round(vw - r.right));
      if (vw - rightPx - menuWidth < pad) {
        statusOverflowMenu.style.left = `${pad}px`;
        statusOverflowMenu.style.right = 'auto';
      } else {
        statusOverflowMenu.style.left = 'auto';
        statusOverflowMenu.style.right = `${rightPx}px`;
      }
      statusOverflowMenu.style.bottom = `${Math.max(liveBottom + 6, Math.round(window.innerHeight - r.top + 6))}px`;
      syncFloatingToastOffset();
    };
    const notifyStatusOverflowOpen = () => {
      const bl = getBottomLayout();
      if (bl && typeof bl.notifyOpen === 'function') {
        bl.notifyOpen('status-overflow-menu');
      } else if (typeof ensureDeferredBootScripts === 'function' && typeof window !== 'undefined' && window.__bootDeferredURL && !window.__bootDeferredJSLoaded) {
        ensureDeferredBootScripts().then(() => {
          const readyBl = getBottomLayout();
          if (!statusOverflowMenu.classList.contains('hidden')) {
            if (readyBl && typeof readyBl.notifyOpen === 'function') readyBl.notifyOpen('status-overflow-menu');
            positionStatusOverflow();
          }
        }).catch(() => {});
      }
    };
    if (typeof window !== 'undefined' && typeof window.A11y?.bindPopover === 'function') {
      const wasOpen = !statusOverflowMenu.classList.contains('hidden');
      statOverflowBtn.onclick = null;
      detachFallbackStatusOverflowResize();
      if (wasOpen) statusOverflowMenu.classList.add('hidden');
      statusOverflowController = window.A11y.bindPopover({
        trigger: statOverflowBtn,
        popover: statusOverflowMenu,
        onOpen: () => {
          notifyStatusOverflowOpen();
          renderStatusOverflowMenu();
        },
        onClose: () => {
          const bl = getBottomLayout();
          if (bl && typeof bl.notifyClose === 'function') bl.notifyClose('status-overflow-menu');
          else syncFloatingToastOffset();
        },
        position: positionStatusOverflow
      });
      if (wasOpen && statusOverflowController && typeof statusOverflowController.open === 'function') {
        statusOverflowController.open();
      }
      return true;
    }
    if (!statOverflowBtn.onclick) {
      statOverflowBtn.onclick = (e) => {
        e.stopPropagation();
        const willOpen = statusOverflowMenu.classList.contains('hidden');
        if (willOpen) {
          notifyStatusOverflowOpen();
          renderStatusOverflowMenu();
          statusOverflowMenu.classList.remove('hidden');
          statOverflowBtn.setAttribute('aria-expanded', 'true');
          positionStatusOverflow();
          if (!statusOverflowMenu.classList.contains('hidden') && !onFallbackStatusOverflowResize && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            onFallbackStatusOverflowResize = () => {
              if (!statusOverflowMenu.classList.contains('hidden')) positionStatusOverflow();
            };
            window.addEventListener('resize', onFallbackStatusOverflowResize);
          }
        } else {
          closeStatusOverflow();
        }
      };
    }
    return false;
  }
  bindStatusOverflowPopover();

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
      getElements: () => ({
        settingsModal: getSettingsModal(),
        contextMenu,
        tabBtnGeneral: getTabBtnGeneral(),
        tabBtnModel: getTabBtnModel(),
        tabBtnMedia: getTabBtnMedia(),
        tabBtnTools: getTabBtnTools(),
        tabBtnShortcuts: getTabBtnShortcuts(),
        paneGeneral: getPaneGeneral(),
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
      isDiagramModelInstalled: () => diagramModelInstalled === true,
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
      refreshPluginsHub: () => refreshPluginsHub(),
      refreshPiiFilterLocalUi: () => refreshPiiFilterLocalUi(),
      syncPiiMaskSettingsUi: () => syncPiiMaskSettingsUi(),
      isPiiDictionaryDirty: () => isPiiDictionaryDirty(),
      isAppearanceDirty: () => isAppearanceDirty(),
      applyLanguage: () => applyLanguage(),
      applyTheme: () => applyTheme(),
      applyChromeLayout: () => applyChromeLayout(),
      getActiveEditor: () => getActiveEditor(),
      t,
      oneLineFailure: (e) => oneLineFailure(e, false),
      setLastDetectedProvider: (v) => { if (deferredHost && deferredHost.m.settings) deferredHost.m.settings.setLastDetectedProvider(v); },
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

  function matchFocusChromeShortcut(e) {
    if (!e) return null;
    const focusChromeChord = (config.shortcuts && config.shortcuts.focusChrome) || 'F6';
    const chordHasShift = /(^|\+)shift(\+|$)/i.test(focusChromeChord);
    const backwards = Boolean(e.shiftKey) && !chordHasShift;
    const asPressed = backwards
      ? { key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: false }
      : e;
    if (!matchShortcut(asPressed, focusChromeChord)) return null;
    return { backwards };
  }

  function handleFocusChromeShortcut(e) {
    const focusChromeMatch = matchFocusChromeShortcut(e);
    if (!focusChromeMatch || isDialogOpen()) return false;
    const ov = chromeOverlay || (typeof initChromeOverlay === 'function' ? initChromeOverlay() : null);
    if (ov) {
      e.preventDefault();
      ov.focusBar(focusChromeMatch.backwards ? -1 : 1);
      return true;
    }
    if (typeof ensureDeferredBootScripts === 'function' && typeof window !== 'undefined' && window.__bootDeferredURL && !window.__bootDeferredJSLoaded) {
      e.preventDefault();
      const dir = focusChromeMatch.backwards ? -1 : 1;
      ensureDeferredBootScripts().then(() => {
        const ready = chromeOverlay || (typeof initChromeOverlay === 'function' ? initChromeOverlay() : null);
        if (ready && !isDialogOpen()) ready.focusBar(dir);
      }).catch(() => {});
      return true;
    }
    return false;
  }

  function updateShortcutLabels() {
    if (!config.shortcuts) return;

    const setLabel = (id, sc) => {
      const el = document.getElementById(id);
      if (el) el.textContent = sc ? formatShortcutForDisplay(sc) : '';
    };
    const setChildShortcut = (parentId, sc) => {
      const parent = document.getElementById(parentId);
      const el = parent && typeof parent.querySelector === 'function' ? parent.querySelector('.shortcut') : null;
      if (el) el.textContent = sc ? formatShortcutForDisplay(sc) : '';
    };
    setLabel('sc-ctx-undo', isMac ? 'Cmd+Z' : 'Ctrl+Z');
    setLabel('sc-ctx-redo', isMac ? 'Cmd+Shift+Z' : 'Ctrl+Y');
    setLabel('sc-ctx-cut', isMac ? 'Cmd+X' : 'Ctrl+X');
    setLabel('sc-ctx-copy', isMac ? 'Cmd+C' : 'Ctrl+C');
    setLabel('sc-ctx-paste', isMac ? 'Cmd+V' : 'Ctrl+V');
    setLabel('sc-ctx-select-all', isMac ? 'Cmd+A' : 'Ctrl+A');
    setLabel('sc-ctx-find', getEffectiveShortcut('find'));
    setLabel('sc-ctx-replace', getEffectiveShortcut('replace'));
    setLabel('sc-ctx-goto-line', getEffectiveShortcut('gotoLine'));
    setLabel('sc-ctx-quick-pick', getEffectiveShortcut('quickPick'));
    setLabel('sc-ctx-open-folder', getEffectiveShortcut('openFolder'));
    setLabel('sc-ctx-ai-correct', getEffectiveShortcut('aiCorrection'));
    setLabel('sc-ctx-convert-mermaid', getEffectiveShortcut('convertMermaid'));
    setLabel('sc-ctx-mermaid-to-image', getEffectiveShortcut('mermaidToImage'));
    setLabel('sc-ctx-save-txt', getEffectiveShortcut('exportPlainText'));
    setLabel('sc-ctx-insert-date', getEffectiveShortcut('insertDate'));
    setLabel('sc-ctx-toggle-preview', getEffectiveShortcut('togglePreview'));
    setLabel('sc-ctx-preview-side', getEffectiveShortcut('previewToSide'));
    setLabel('sc-ctx-open-to-side', getEffectiveShortcut('toggleSplit'));
    setLabel('sc-ctx-save-as', getEffectiveShortcut('saveFileAs'));
    setLabel('sc-ctx-voice-input', getEffectiveShortcut('voiceInput'));
    setLabel('sc-ctx-zen', getEffectiveShortcut('zenMode'));
    setLabel('sc-ctx-fullscreen', getEffectiveShortcut('toggleFullscreen'));
    setLabel('sc-ctx-inline-prompt', getEffectiveShortcut('inlinePrompt'));
    setLabel('sc-ctx-command-bar', getEffectiveShortcut('commandBar'));
    setLabel('sc-tab-ctx-reopen-closed', getEffectiveShortcut('reopenClosedTab'));
    setChildShortcut('tab-ctx-new-file', getEffectiveShortcut('newTab'));
    setChildShortcut('tab-ctx-open-file', getEffectiveShortcut('openFile'));
    setChildShortcut('tab-ctx-close', getEffectiveShortcut('closeTab'));
    setChildShortcut('tab-ctx-open-to-side', getEffectiveShortcut('toggleSplit'));

    const setFormatLabel = (id, key) => {
      setLabel(id, getEffectiveShortcut(key));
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

    // A cleared shortcut leaves the tooltip without a combo; default/custom shortcuts use platform modifiers.
    const titleWithKey = (label, key) => formatTitleWithShortcut(label, key);
    const titleWithFixedShortcut = (label, combo) => `${stripShortcutFromLabel(label)} (${formatShortcutForDisplay(combo)})`;

    const g = (id) => document.getElementById(id);
    if (btnNewTab) btnNewTab.title = titleWithKey(t('newTabTitle'), 'newTab');
    const pinEl = g('btn-pin-tabs');
    if (pinEl) pinEl.title = t((typeof isTabsPinned !== 'undefined' && isTabsPinned) ? 'unpinTabsTitle' : 'pinTabsTitle');
    if (btnOpenFile) btnOpenFile.title = titleWithKey(t('openFileTitle'), 'openFile');
    if (btnOpenFolder) btnOpenFolder.title = titleWithKey(t('openFolderTitle'), 'openFolder');
    if (btnSaveFile) btnSaveFile.title = titleWithKey(t('saveFileTitle'), 'saveFile');
    if (btnFind) btnFind.title = titleWithKey(t('findTitle'), 'find');
    if (btnSearchScraps) btnSearchScraps.title = titleWithKey(t('searchScrapsTitle'), 'searchScraps');
    if (btnHeaderLLM) btnHeaderLLM.title = titleWithKey(t('llmTitle'), 'inlinePrompt');
    if (btnToggleSplit) btnToggleSplit.title = titleWithKey(t('splitViewTitle'), 'toggleSplit');
    if (btnTogglePreview) btnTogglePreview.title = formatTogglePreviewTitle();
    const quickCaptureBtnEl = g('btn-quick-capture');
    if (quickCaptureBtnEl) quickCaptureBtnEl.title = titleWithKey(t('quickCaptureTitle'), 'quickCapture');
    if (btnVoiceInput) btnVoiceInput.title = titleWithKey(t('voiceInputTitle'), 'voiceInput');
    if (btnPreviewSide) btnPreviewSide.title = titleWithKey(t('previewToSideTitle'), 'previewToSide');
    if (btnAgentSide) btnAgentSide.title = titleWithFixedShortcut(t('agentPaneTitle'), 'Ctrl+Alt+T');
    if (btnZen) btnZen.title = titleWithKey(t('zenToggleTitle'), 'zenMode');
    if (btnFullscreen) btnFullscreen.title = titleWithKey(t('fullscreenTitle'), 'toggleFullscreen');

    // Platform-specific modifier formatting for localized placeholders, Find bar tooltips, and Task list button.
    const editorElForHint = g('editor');
    if (editorElForHint) {
      const inlinePromptSc = formatShortcutForDisplay(getEffectiveShortcut('inlinePrompt') || 'Ctrl+L');
      editorElForHint.placeholder = t('editorPlaceholder').replace('Ctrl+L', inlinePromptSc);
    }
    const scrapsSearchInputEl = g('scraps-search-input');
    if (scrapsSearchInputEl && scrapsSearchInputEl.placeholder !== t('scrapsSearchPlaceholderMeaning')) {
      scrapsSearchInputEl.placeholder = formatScrapsSearchPlaceholder();
    }
    const toggleReplaceBtnEl = g('btn-toggle-replace');
    if (toggleReplaceBtnEl) toggleReplaceBtnEl.title = titleWithKey(t('tipToggleReplace'), 'replace');
    const findCaseBtnEl = g('btn-find-case');
    if (findCaseBtnEl) findCaseBtnEl.title = titleWithFixedShortcut(t('tipMatchCase'), 'Alt+C');
    const findWordBtnEl = g('btn-find-word');
    if (findWordBtnEl) findWordBtnEl.title = titleWithFixedShortcut(t('tipMatchWord'), 'Alt+W');
    const findRegexBtnEl = g('btn-find-regex');
    if (findRegexBtnEl) findRegexBtnEl.title = titleWithFixedShortcut(t('tipRegex'), 'Alt+R');
    const statTasksBtnEl = g('stat-tasks');
    if (statTasksBtnEl) statTasksBtnEl.title = titleWithFixedShortcut(t('taskListTitle'), 'Alt+T');

    if (typeof window.A11y?.syncEditorExitHint === 'function') {
      window.A11y.syncEditorExitHint(document, formatShortcutForDisplay((config.shortcuts && config.shortcuts.focusChrome) || 'F6'));
    }
  }

  function stripShortcutFromLabel(text) {
    return (typeof window.ChromeLayout?.stripShortcut === 'function')
      ? window.ChromeLayout.stripShortcut(text)
      : String(text || '').replace(/\s*[(（][^()（）]*[)）]\s*$/, '').trim();
  }

  function formatTitleWithShortcut(label, actionKey) {
    const base = stripShortcutFromLabel(label);
    const sc = getEffectiveShortcut(actionKey);
    return sc ? `${base} (${formatShortcutForDisplay(sc)})` : base;
  }

  function formatTogglePreviewTitle() {
    return formatTitleWithShortcut(isPreviewMode ? t('edit') : t('togglePreviewTitle'), 'togglePreview');
  }

  function formatScrapsSearchPlaceholder() {
    return t('scrapsSearchPlaceholder');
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
  // macOS reserved combos (native menu equivalents, hardcoded Ctrl+Tab, and Cmd+,; F11 is handled by macOS Mission Control).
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

  // macOS shortcut migration & safety net: move stale Zen Cmd+Shift+Z -> Ctrl+Cmd+Z and fall back mac-reserved Windows bindings to mac defaults.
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
        { key: 'reopenClosedTab', labelKey: 'shortcutActionReopenClosedTab' },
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
        { key: 'previewToSide', labelKey: 'shortcutActionPreviewToSide' },
        { key: 'toggleSplit', labelKey: 'shortcutActionToggleSplit' },
        { key: 'zenMode', labelKey: 'shortcutActionZenMode' },
        { key: 'focusChrome', labelKey: 'shortcutActionFocusChrome' },
        { key: 'toggleFullscreen', labelKey: 'shortcutActionToggleFullscreen' },
        { key: 'toggleMaximize', labelKey: 'shortcutActionToggleMaximize' },
        { key: 'minimize', labelKey: 'shortcutActionMinimize' },
        { key: 'globalSummon', labelKey: 'shortcutActionGlobalSummon', needsBackend: 'updateGlobalShortcut', needsCapability: 'globalHotkey' },
        { key: 'quickCapture', labelKey: 'shortcutActionQuickCapture', needsBackend: 'openQuickCapture', needsCapability: 'globalHotkey' }
      ]
    },
    {
      titleKey: 'shortcutGroupAI',
      actions: [
        { key: 'inlinePrompt', labelKey: 'shortcutActionInlinePrompt', needsBackend: 'queryLLMAsync' },
        { key: 'rewriteSelection', labelKey: 'shortcutActionRewriteSelection', needsBackend: 'queryLLMAsync' },
        { key: 'aiCorrection', labelKey: 'shortcutActionAICorrection', needsBackend: 'queryLLMAsync' },
        { key: 'convertMermaid', labelKey: 'shortcutActionConvertMermaid', needsBackend: 'queryLLMAsync' },
        { key: 'mermaidToImage', labelKey: 'shortcutActionMermaidToImage', needsBackend: 'generateImageAsync' },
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

  function getMatchingShortcutsForGroup(group, filterTerms) {
    const groupTitle = t(group.titleKey);
    const groupTitleLower = groupTitle.toLowerCase();
    const groupMatches = filterTerms.length > 0 && filterTerms.every(term => groupTitleLower.includes(term));

    const visibleActions = group.actions.filter(act => {
      if (act.needsBackend && !(window.backend && window.backend[act.needsBackend])) return false;
      if (act.needsCapability && platformCapabilities[act.needsCapability] === false) return false;
      if (filterTerms.length === 0 || groupMatches) return true;
      const actLabel = t(act.labelKey).toLowerCase();
      const raw = ((config.shortcuts && config.shortcuts[act.key] !== undefined)
        ? config.shortcuts[act.key]
        : (DEFAULT_SHORTCUTS[act.key] || '')).toLowerCase();
      const haystack = `${actLabel} ${act.key.toLowerCase()} ${raw} ${groupTitleLower}`;
      return filterTerms.every(term => haystack.includes(term));
    });
    return { groupTitle, visibleActions };
  }

  function countMatchingShortcuts(query) {
    const filterQuery = String(query || '').trim().toLowerCase();
    const filterTerms = filterQuery ? filterQuery.split(/\s+/).filter(Boolean) : [];
    let total = 0;
    SHORTCUT_GROUPS.forEach(group => {
      const { visibleActions } = getMatchingShortcutsForGroup(group, filterTerms);
      total += visibleActions.length;
    });
    return total;
  }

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
    const filterTerms = filterQuery ? filterQuery.split(/\s+/).filter(Boolean) : [];

    const fragment = document.createDocumentFragment();
    let totalVisible = 0;

    SHORTCUT_GROUPS.forEach(group => {
      const { groupTitle, visibleActions } = getMatchingShortcutsForGroup(group, filterTerms);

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
        tr.className = 'shortcut-action-row';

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
      emptyTr.className = 'shortcut-empty-row';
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

  let openedConfigSnapshot = null;
  function _setMod() { return deferredHost?.m.settings; }
  function refreshSendToStatus() { return _setMod()?.refreshSendToStatus() ?? Promise.resolve(); }
  function updateApiKeyPlaceholders() { _setMod()?.updateApiKeyPlaceholders(); }
  function refreshGhostLocalUi(o) { return _setMod()?.refreshGhostLocalUi(o) ?? Promise.resolve(); }
  function refreshDecisionLocalUi(o) { return _setMod()?.refreshDecisionLocalUi(o) ?? Promise.resolve(); }
  async function checkDiagramModelInstalled() { if (!_setMod()) await ensureDeferredBootScripts(); return _setMod()?.checkDiagramModelInstalled() ?? false; }
  function refreshLiteLocalUi(o) { return _setMod()?.refreshLiteLocalUi(o) ?? Promise.resolve(); }
  function syncInlineDiagramToggleUi() { _setMod()?.syncInlineDiagramToggleUi(); }
  function syncInlinePromptDiagramState() { _setMod()?.syncInlinePromptDiagramState(); }
  function bindInlineDiagramListeners() { _setMod()?.bindInlineDiagramListeners(); }
  function setInlineDiagramInstallUi(o) { _setMod()?.setInlineDiagramInstallUi(o); }
  function refreshDiagramLocalUi() { return _setMod()?.refreshDiagramLocalUi() ?? Promise.resolve(); }
  async function openSettings(initialTab, options) {
    if (!deferredHost?.m.settings) await ensureDeferredBootScripts();
    return deferredHost?.m.settings?.openSettings(initialTab, options);
  }
  function isPiiDictionaryDirty() { return !!_setMod()?.isPiiDictionaryDirty(); }
  function syncPiiMaskSettingsUi() { _setMod()?.syncPiiMaskSettingsUi(); }
  async function refreshPiiFilterLocalUi() {
    if (!_setMod()) await ensureDeferredBootScripts();
    return _setMod()?.refreshPiiFilterLocalUi();
  }
  function cancelSettings() { _setMod()?.cancelSettings(); }
  function renderProviderDetectLine() { _setMod()?.renderProviderDetectLine(); }
  const TEXT_PROVIDER_PRESETS = new Proxy({}, { get: (_t, k) => _setMod()?.TEXT_PROVIDER_PRESETS?.[k] });
  function syncTextProviderSelect() { _setMod()?.syncTextProviderSelect(); }
  function showAppearanceControls(ap) { _setMod()?.showAppearanceControls(ap); }
  function isAppearanceDirty() { return !!_setMod()?.isAppearanceDirty(); }
  function quickCaptureShortcutOf(shortcuts) {
    const v = shortcuts && shortcuts.quickCapture;
    return typeof v === 'string' ? v : (DEFAULT_SHORTCUTS.quickCapture || '');
  }

  function syncGlobalShortcutsOnSave(prevShortcut, prevQuickCapture, afterSavePromise) {
    const b = window.backend;
    const curShortcut = (config.shortcuts && config.shortcuts.globalSummon) || DEFAULT_SHORTCUTS.globalSummon;
    const curQuickCapture = quickCaptureShortcutOf(config.shortcuts);
    const tasks = [];
    for (const [key, cur, prev, method] of [
      ['globalSummon', curShortcut, prevShortcut, 'updateGlobalShortcut'],
      ['quickCapture', curQuickCapture, prevQuickCapture, 'updateQuickCaptureShortcut']
    ]) {
      if (cur !== prev && b && b[method]) {
        tasks.push(
          Promise.resolve(b[method](cur))
            .then((ok) => ({ key, prev, failed: ok === false }))
            .catch((err) => {
              console.warn(method + ' failed:', err);
              return { key, prev, failed: false };
            })
        );
      }
    }
    if (!tasks.length) return Promise.resolve({ reverted: [], saved: true });
    return Promise.all(tasks).then((results) => {
      const reverted = results.filter((r) => r && r.failed);
      if (!reverted.length) return { reverted: [], saved: true };
      const revertedKeys = reverted.map((r) => r.key);
      if (config.shortcuts) reverted.forEach((r) => { config.shortcuts[r.key] = r.prev; });
      clearShortcutParseCache();
      renderShortcutsTable();
      updateShortcutLabels();
      return Promise.resolve(afterSavePromise).catch(() => false).then((initialSaved) => {
        if (initialSaved === false) {
          try {
            if (window.SecretStrip) window.SecretStrip.saveLocalCopy(localStorage, config);
          } catch (e) {}
          return { reverted: revertedKeys, saved: false };
        }
        return savePersistentConfig().then((saved) => {
          if (saved !== false) showMessage(t('globalShortcutRegisterFailed'), 5000, { important: true });
          return { reverted: revertedKeys, saved };
        }).catch(() => ({ reverted: revertedKeys, saved: false }));
      });
    });
  }

  // Settings Export/Import (ConfigPack) removed for syki.

  const MANAGED_CONFIG_SECTIONS = new Set([
    'text', 'textFast', 'textThinking', 'autocomplete', 'vision', 'voice',
    'cli', 'image', 'scraps', 'semantic', 'action', 'appearance', 'general', 'shortcuts'
  ]);
  const API_KEY_CONFIG_SECTIONS = [
    'text', 'textFast', 'textThinking', 'autocomplete', 'vision', 'action', 'image', 'voice', 'semantic'
  ];
  let lastSyncedBackendConfig = null;

  function cloneConfigValue(v) {
    try {
      return JSON.parse(JSON.stringify(v));
    } catch (_) {
      return {};
    }
  }

  function recordSyncedBackendConfig(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const copy = cloneConfigValue(snapshot);
    API_KEY_CONFIG_SECTIONS.forEach((sec) => {
      if (copy[sec] && typeof copy[sec] === 'object' && copy[sec].apiKey === '') {
        delete copy[sec].apiKey;
      }
    });
    delete copy.scrap_dir;
    delete copy.max_pipe_size_mb;
    lastSyncedBackendConfig = copy;
  }

  function copyUnmanagedConfigSections(src, dst) {
    if (!src || typeof src !== 'object' || !dst || typeof dst !== 'object') return;
    Object.keys(src).forEach((k) => {
      if (
        MANAGED_CONFIG_SECTIONS.has(k) ||
        k === '__proto__' || k === 'constructor' || k === 'prototype' ||
        k === 'scrap_dir' || k === 'max_pipe_size_mb'
      ) {
        return;
      }
      const val = src[k];
      if (val === undefined) return;
      dst[k] = val && typeof val === 'object' ? cloneConfigValue(val) : val;
    });
  }

  function buildPersistentConfigPayload(cfg) {
    const payload = cloneConfigValue(cfg);
    const prev = lastSyncedBackendConfig;
    if (prev && typeof prev === 'object') {
      if (Object.prototype.hasOwnProperty.call(prev, 'scrap_dir')) payload.scrap_dir = null;
      if (Object.prototype.hasOwnProperty.call(prev, 'max_pipe_size_mb')) payload.max_pipe_size_mb = null;
      API_KEY_CONFIG_SECTIONS.forEach((sec) => {
        if (
          prev[sec] && typeof prev[sec] === 'object' &&
          Object.prototype.hasOwnProperty.call(prev[sec], 'apiKey') &&
          payload[sec] && typeof payload[sec] === 'object' &&
          payload[sec].apiKey === ''
        ) {
          payload[sec].apiKey = null;
        }
      });
      if (prev.general && prev.general.cloudConsent && typeof prev.general.cloudConsent === 'object') {
        if (!payload.general || typeof payload.general !== 'object') payload.general = {};
        if (!payload.general.cloudConsent || typeof payload.general.cloudConsent !== 'object') payload.general.cloudConsent = {};
        Object.keys(prev.general.cloudConsent).forEach((host) => {
          if (!Object.prototype.hasOwnProperty.call(payload.general.cloudConsent, host)) {
            payload.general.cloudConsent[host] = null;
          }
        });
      }
      if (
        prev.semantic && prev.semantic.privacy &&
        prev.semantic.privacy.cloudConsent && typeof prev.semantic.privacy.cloudConsent === 'object' &&
        payload.semantic && payload.semantic.privacy &&
        payload.semantic.privacy.cloudConsent && typeof payload.semantic.privacy.cloudConsent === 'object'
      ) {
        Object.keys(prev.semantic.privacy.cloudConsent).forEach((host) => {
          if (!Object.prototype.hasOwnProperty.call(payload.semantic.privacy.cloudConsent, host)) {
            payload.semantic.privacy.cloudConsent[host] = null;
          }
        });
      }
      if (prev.shortcuts && typeof prev.shortcuts === 'object' && payload.shortcuts && typeof payload.shortcuts === 'object') {
        Object.keys(prev.shortcuts).forEach((k) => {
          if (!Object.prototype.hasOwnProperty.call(payload.shortcuts, k)) {
            payload.shortcuts[k] = null;
          }
        });
      }
      if (prev.voice && typeof prev.voice === 'object' && payload.voice && typeof payload.voice === 'object') {
        if (Object.prototype.hasOwnProperty.call(prev.voice, 'engine') && !Object.prototype.hasOwnProperty.call(payload.voice, 'engine')) {
          payload.voice.engine = null;
        }
        if (Object.prototype.hasOwnProperty.call(prev.voice, 'whisper') && !Object.prototype.hasOwnProperty.call(payload.voice, 'whisper')) {
          payload.voice.whisper = null;
        }
        ['realtime', 'batch'].forEach((prof) => {
          if (
            prev.voice[prof] && prev.voice[prof].whisper &&
            Object.prototype.hasOwnProperty.call(prev.voice[prof].whisper, 'streaming') &&
            payload.voice[prof] && payload.voice[prof].whisper &&
            !Object.prototype.hasOwnProperty.call(payload.voice[prof].whisper, 'streaming')
          ) {
            payload.voice[prof].whisper.streaming = null;
          }
        });
      }
    }
    return JSON.stringify(payload);
  }

  async function persistConfigPayload(payloadJson, warnMessage) {
    try {
      // The copy kept in this WebView's storage has no API keys or tokens: config.json (through
      // window.backend below, and read back by syncBackendConfig) is the only place they live.
      if (window.SecretStrip) window.SecretStrip.saveLocalCopy(localStorage, config);
    } catch (e) {}

    if (window.backend?.saveConfig) {
      // The keys are not in the local copy any more: when config.json could not be read at start-up, this page
      // does not have them, and writing the config now would blank them in the file. Nothing is saved until the
      // page is reloaded with a readable config.json.
      if (backendConfigLoadFailed) {
        showMessage(t('configNotSavedUnreadable'), 8000, { important: true });
        return false;
      }
      try {
        await window.backend.saveConfig(payloadJson);
        if (typeof recordSyncedBackendConfig === 'function') {
          recordSyncedBackendConfig(config);
        }
      } catch (e) {
        console.warn(warnMessage, e);
        // Go words its error in Japanese ("<sentence>: open C:\...\config.json: Access is denied."): keep what the system said, so the
        // English toast does not carry a Japanese sentence.
        const why = String((e && e.message) || e || '').replace(/\s+/g, ' ').replace(/^[^:]*[\u3040-\u30ff\u4e00-\u9fff][^:]*:\s*/, '').trim();
        showMessage(t('configSaveFailed', { err: (why.length > 120 ? why.slice(0, 120) + '…' : why) || t('configSaveFailedUnknown') }), 9000, { important: true });
        return false;
      }
    }
    return true;
  }

  async function saveConfigPatch(patch) {
    return persistConfigPayload(JSON.stringify(patch), 'Failed to save config patch to local file:');
  }

  // Resolves true when config.json took the config (or there is no backend to write to), false when it did not. A failure is
  // said here, in the status bar, every time - not only in the console - so no caller has to remember to (and none can show a
  // "saved" that is not true). It never rejects.
  async function savePersistentConfig() {
    delete config.scrap_dir;
    delete config.max_pipe_size_mb;
    const payloadJson = (typeof buildPersistentConfigPayload === 'function' && buildPersistentConfigPayload(config))
      || JSON.stringify(config);
    return persistConfigPayload(payloadJson, 'Failed to save config to local file:');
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
        if (parsed.semantic && typeof parsed.semantic === 'object' && !Array.isArray(parsed.semantic)) {
          config.semantic = Object.assign({}, config.semantic || {}, parsed.semantic);
        }
        // The look, accent and editor font (js/appearance.js). A group that is not read here is lost with the next save, which writes
        // the whole config back (the same trap as config.semantic): so it is copied as it is, keys this version does not know included.
        loadAppearanceGroup(parsed);
        if (parsed.general) Object.assign(config.general, parsed.general);
        if (parsed.general && parsed.general.imeGuardian !== undefined) hasPersistedImeGuardianSetting = true;
        if (parsed.shortcuts) config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS, usableShortcuts(parsed.shortcuts));
        if (typeof copyUnmanagedConfigSections === 'function') copyUnmanagedConfigSections(parsed, config);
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
    if (window.backend?.getConfig) {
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
          if (typeof copyUnmanagedConfigSections === 'function') copyUnmanagedConfigSections(fileConfig, config);
          if (typeof lastSyncedBackendConfig !== 'undefined') lastSyncedBackendConfig = cloneConfigValue(fileConfig);
          shortcutMigrationDirty = false;
          const shortcutsBeforeMigration = Object.assign({}, config.shortcuts);
          const hadLlmModalBefore = Object.prototype.hasOwnProperty.call(shortcutsBeforeMigration, 'llmModal');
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
          renderAutosaveStatus();
          renderImeStatus();
          if (shortcutMigrationDirty) {
            shortcutMigrationDirty = false;
            const shortcutPatch = {};
            Object.keys(config.shortcuts).forEach((k) => {
              if (config.shortcuts[k] !== shortcutsBeforeMigration[k]) {
                shortcutPatch[k] = config.shortcuts[k];
              }
            });
            if (hadLlmModalBefore && !Object.prototype.hasOwnProperty.call(config.shortcuts, 'llmModal')) {
              shortcutPatch.llmModal = null;
            }
            if (Object.keys(shortcutPatch).length > 0) {
              saveConfigPatch({ shortcuts: shortcutPatch });
            }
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
    applyGlobalHotkeyCapabilityUI();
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

  function applyGlobalHotkeyCapabilityUI() {
    if (platformCapabilities.globalHotkey === false && (activeRecordingAction === 'globalSummon' || activeRecordingAction === 'quickCapture')) {
      activeRecordingAction = null;
    }
    shortcutsTableDirty = true;
    if (shortcutsTableRendered) {
      renderShortcutsTable(true);
    }
  }

  // Session Management (Unsaved documents & Tabs Persistence)
  let sessionSaveTimer = null;
  const SESSION_FORMAT_VERSION = 2;
  const LOCAL_SESSION_CONTENT_MAX_BYTES = 256 * 1024;
  let localSessionTextEncoder = null;
  // Per-tab content revision tracker: O(1) reference comparison on persistedContent(t)
  // bumps contentRev only when the tab's persisted content actually changes.
  const tabContentTracker = new WeakMap();
  // Map<tabId, contentRev> acknowledged as persisted in backend session-buffers/.
  const acknowledgedBufferRevs = new Map();
  // Deduplicates concurrent disk rehydration reads for clean file-backed tabs.
  const diskHydrationInFlight = new Map();

  function estimateUtf8BytesForLocalCap(str) {
    if (typeof str !== 'string' || str.length === 0) return 0;
    if (str.length > LOCAL_SESSION_CONTENT_MAX_BYTES) return str.length;
    if (str.length * 3 <= LOCAL_SESSION_CONTENT_MAX_BYTES) return str.length;
    if (typeof TextEncoder === 'function') {
      if (!localSessionTextEncoder) localSessionTextEncoder = new TextEncoder();
      return localSessionTextEncoder.encode(str).byteLength;
    }
    return str.length * 2;
  }

  function syncActiveEditorsIntoTabs() {
    const primaryTab = getTab(activeTabId);
    if (primaryTab && editorEl && !primaryTab.needsDiskHydration && !primaryTab.needsBackendHydration) {
      primaryTab.content = editorEl.value;
      primaryTab._contentDirty = false;
      primaryTab._contentDirtyEditor = null;
      primaryTab.cursorPos = editorEl.selectionStart;
    }
    if (isSplitMode && secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
      const secTab = getTab(secondaryTabId);
      if (secTab && !secTab.needsDiskHydration && !secTab.needsBackendHydration) {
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
  // (and secondary pane when split) when under LOCAL_SESSION_CONTENT_MAX_BYTES so first paint
  // stays synchronous for typical notes without writing multi-MB notes to localStorage.
  function buildLocalSessionJson() {
    syncActiveEditorsIntoTabs();
    const manifest = buildCompactSessionManifest((tab) => {
      const isActivePaneTab = tab.id === activeTabId || (isSplitMode && secondaryTabId && tab.id === secondaryTabId);
      if (!isActivePaneTab || tab.needsDiskHydration || tab.needsBackendHydration) return false;
      const text = persistedContent(tab);
      return typeof text === 'string' && estimateUtf8BytesForLocalCap(text) <= LOCAL_SESSION_CONTENT_MAX_BYTES;
    });
    return JSON.stringify(manifest);
  }

  // Incremental delta payload for saveSessionDelta / saveSessionDeltaSync:
  // sends the compact manifest, persistedContent(t) ONLY for dirty/untitled tabs whose
  // contentRev changed since the last acknowledged save, and removeBuffers for closed
  // or newly clean tabs. Returns a structured object so WebView2 IPC serializes once.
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
      if (tab.needsBackendHydration) continue;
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
      delta: {
        manifest: manifest,
        buffers: buffers,
        bufferRevs: bufferRevs,
        removeBuffers: removeBuffers
      },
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
    if (config.general.restoreSession === false) return '';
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
  let sessionSavePendingLocalCache = false;

  async function performSessionSavePass(useSync, skipLocalCache) {
    if (config.general.restoreSession === false) return;
    cancelPendingSessionSaveTimer();
    if (!skipLocalCache) writeLocalSessionCache();

    const hasSync = !!(typeof window.backend?.saveSessionDeltaSync === 'function');
    const hasAsync = !!(typeof window.backend?.saveSessionDelta === 'function');
    if (!hasSync && !hasAsync) return;

    const { delta, sentBufferRevs, removeBuffers } = buildSessionDeltaPayload();
    try {
      if (useSync && hasSync) {
        await window.backend.saveSessionDeltaSync(delta);
      } else if (hasAsync) {
        await window.backend.saveSessionDelta(delta);
      } else {
        await window.backend.saveSessionDeltaSync(delta);
      }
      commitAcknowledgedDelta(sentBufferRevs, removeBuffers);
    } catch (e) {
      console.warn('Failed to save session delta to backend:', e);
    }
  }

  function enqueueSessionSave(useSync, options) {
    if (config.general.restoreSession === false) {
      return Promise.resolve();
    }
    cancelPendingSessionSaveTimer();
    const shouldWriteLocalCache = !!(useSync || (options && options.writeLocalCache));
    if (shouldWriteLocalCache) {
      writeLocalSessionCache();
    }

    if (sessionSaveInFlight) {
      sessionSavePending = true;
      if (useSync) sessionSavePendingSync = true;
      if (shouldWriteLocalCache) sessionSavePendingLocalCache = true;
      return sessionSaveInFlight;
    }

    const runLoop = (async () => {
      let nextSync = !!useSync;
      let nextWriteLocalCache = false;
      try {
        while (true) {
          sessionSavePending = false;
          sessionSavePendingSync = false;
          sessionSavePendingLocalCache = false;
          await performSessionSavePass(nextSync, !nextWriteLocalCache);
          if (!sessionSavePending) break;
          nextSync = sessionSavePendingSync;
          nextWriteLocalCache = sessionSavePendingLocalCache;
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
  window.__sykiTrimMemory = () => triggerMemoryTrimNow({ skipBackend: true });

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
        applyHydratedDiskContent(tab, res.content);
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
      const needsBackendHydration = !!(r.hasBuffer === true && !hasContent);
      const preserveCursorPos = needsDiskHydration || needsBackendHydration;
      const cursorPos = Number.isFinite(r.cursorPos)
        ? (preserveCursorPos ? Math.max(0, Math.floor(r.cursorPos)) : Math.min(Math.max(0, Math.floor(r.cursorPos)), content.length))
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
      if (typeof attachTabContentAccessor === 'function') {
        attachTabContentAccessor(tab, content);
      }
      if (needsDiskHydration) tab.needsDiskHydration = true;
      if (needsBackendHydration) tab.needsBackendHydration = true;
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
      closedTabs = (typeof window.TabStrip?.normalizeClosedTabs === 'function')
        ? window.TabStrip.normalizeClosedTabs(sessionData.closedTabs)
        : [];
      recentFiles = (typeof window.TabStrip?.normalizeRecentFiles === 'function')
        ? window.TabStrip.normalizeRecentFiles(sessionData.recentFiles)
        : [];
    }
    const restoredTabs = sessionData ? normalizeSessionTabs(sessionData.tabs) : [];
    if (restoredTabs.length > 0) {
      tabs = restoredTabs;
      // Clear active/secondary IDs before selecting restored tabs so selectTab()/openSplitEditor()
      // do not overwrite freshly hydrated backend tab content with stale/empty editor DOM values.
      activeTabId = null;
      secondaryTabId = null;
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
        const restoreActivePane = sessionData.activePane === 'secondary' ? 'secondary' : 'primary';
        const openerPromise = sessionData.secondaryViewMode === 'preview'
          ? openPreviewToSide(secTabId, { activePane: restoreActivePane })
          : openSplitEditor(secTabId, { activePane: restoreActivePane });
        const restoreSeq = typeof secondaryPaneSeq === 'number' ? secondaryPaneSeq : null;
        const applyRestoredPaneFocus = () => {
          if (restoreSeq !== null && secondaryPaneSeq !== restoreSeq) return;
          if (!isSplitMode) return;
          activePane = restoreActivePane;
          updatePaneFocusClasses();
        };
        if (openerPromise && typeof openerPromise.then === 'function') {
          openerPromise.then(applyRestoredPaneFocus).catch(() => {});
        } else {
          applyRestoredPaneFocus();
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

  // Save session on window close, blur, or tab visibility change
  window.addEventListener('beforeunload', () => {
    flushSessionSaveSync();
  });

  window.addEventListener('blur', () => {
    writeLocalSessionCache();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      enqueueSessionSave(false, { writeLocalCache: true });
    }
  });

  // Intercept window drag and drop to prevent default WebView2 file navigation and open files as tabs
  // Which editor pane (if any) a window-level drag event is currently over: e.target is the
  // element directly under the pointer, and for a drag inside the editor that is the textarea
  // itself (a drag anywhere else - the tab bar, the header - falls through to the old
  // "open as a new tab" behavior).
  function editorUnderPointer(e) {
    const resolved = resolveEditorHost(e.target);
    if (resolved === editorEl) return editorEl;
    if (editorSecondary && resolved === editorSecondary) return editorSecondary;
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
  async function openDroppedMediaBatch(items, rejectedNonText) {
    const rejected = Array.isArray(rejectedNonText) ? rejectedNonText : [];
    if (!window.backend || !window.backend.processDroppedMedia) {
      const allRejected = rejected.concat(items.map((it) => it.file));
      if (allRejected.length === 1) {
        showMessage(t('dropNotTextFile', { name: allRejected[0].name }), 4000, { important: true });
      } else if (allRejected.length > 1) {
        showMessage(t('dropNotTextFileMany', { count: allRejected.length }), 4000, { important: true });
      }
      return;
    }
    const oversized = [];
    const readable = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.file.size > DROP_MEDIA_MAX_BYTES) {
        oversized.push(it);
      } else {
        readable.push(it);
      }
    }
    const preWarnings = [];
    if (oversized.length === 1) {
      preWarnings.push(t('dropMediaTooLarge', { name: oversized[0].file.name }));
    } else if (oversized.length > 1) {
      preWarnings.push(t('dropMediaTooLargeMany', { count: oversized.length }));
    }
    if (rejected.length === 1) {
      preWarnings.push(t('dropNotTextFile', { name: rejected[0].name }));
    } else if (rejected.length > 1) {
      preWarnings.push(t('dropNotTextFileMany', { count: rejected.length }));
    }
    const warningMsg = preWarnings.length === 2
      ? t('dropBatchWarningJoin', { first: preWarnings[0], second: preWarnings[1] })
      : (preWarnings[0] || '');

    if (readable.length === 0) {
      if (warningMsg) showMessage(warningMsg, 5000, { important: true });
      return;
    }
    const workingMsg = readable.length === 1
      ? t(readable[0].kind === 'audio' ? 'dropMediaWorkingAudio' : 'dropMediaWorkingImage', { name: readable[0].file.name })
      : t('dropMediaWorkingMany', { n: readable.length });
    if (warningMsg) {
      showMessage(t('dropMediaWorkingWithWarning', { working: workingMsg, warning: warningMsg }), 5000, { important: true });
    } else {
      showMessage(workingMsg, 4000);
    }

    // The drop is one entry of the task panel, with a cancel: it stops the files not yet sent, throws away the answers of those that are
    // out (the request itself cannot be aborted on the Go side), and no note is made.
    const batch = { canceled: false, ids: new Set() };
    const taskId = genReqId('dropbatch_');
    if (window.TaskManager?.addTask) {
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
    const endTask = (status) => { if (window.TaskManager?.updateTask) window.TaskManager.updateTask(taskId, { status: status }); };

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
    const failedItems = [];
    readable.forEach((it, i) => {
      const r = results[i] || { error: '' };
      if (r.error) {
        failedItems.push({ name: it.file.name, err: r.error });
      }
      const body = r.error ? '> ' + t('dropMediaItemFailed', { err: r.error }) : r.text.replace(/\s+$/, '');
      sections.push(readable.length === 1 ? body : '## ' + it.file.name + '\n\n' + body);
    });
    const failed = failedItems.length;
    if (failed === readable.length) {
      endTask('failed');
      if (failed === 1) {
        showMessage(t('dropMediaFailed', { name: failedItems[0].name, err: failedItems[0].err }), 6000, { important: true });
      } else {
        showMessage(t('dropMediaFailedMany', { count: failed }), 6000, { important: true });
      }
      return;
    }
    endTask('completed');

    const first = readable[0].file.name.replace(/\.[^.]+$/, '');
    const title = (readable.length === 1 ? first : t('dropMediaBatchTitle', { first: first, n: readable.length - 1 })) + '.md';
    const tab = createTab(title, sections.join('\n\n') + '\n');
    tab.isAutoTitle = false;
    tab.isDirty = true;
    armAutoSave(tab);
    renderTabs();
    if (failed > 0) {
      showMessage(t('dropMediaDoneWithFailed', { done: readable.length - failed, failed: failed }), 6000, { important: true });
    } else {
      showMessage(readable.length === 1 ? t('dropMediaDone', { name: readable[0].file.name }) : t('dropMediaDoneMany', { n: readable.length }), 3000);
    }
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
    const hostPathsPromise = (!editor && dropped.length > 0 && typeof window.backend?.resolveDroppedFilePaths === 'function')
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
      const rejectedNonText = [];
      for (let i = 0; i < dropped.length; i++) {
        const file = dropped[i];
        try {
          const mediaKind = droppedMediaKind(file);
          if (mediaKind) {
            mediaBatch.push({ file: file, kind: mediaKind });
            continue;
          }
          if (!(await looksLikeTextFile(file))) {
            rejectedNonText.push(file);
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
      if (mediaBatch.length > 0) {
        openDroppedMediaBatch(mediaBatch, rejectedNonText); // in the background: the text files above are already open
      } else if (rejectedNonText.length === 1) {
        showMessage(t('dropNotTextFile', { name: rejectedNonText[0].name }), 4000, { important: true });
      } else if (rejectedNonText.length > 1) {
        showMessage(t('dropNotTextFileMany', { count: rejectedNonText.length }), 4000, { important: true });
      }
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
      if (onlyIfIdle && isSplitMode && activePane === 'secondary') return;
      if (onlyIfIdle && document.activeElement && document.activeElement !== document.body && !isEditorFocused(editorEl)) {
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
    if (typeof window.backend?.onEvent === 'function') {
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
    if (window.SykiFeatureRegistry) {
      window.SykiFeatureRegistry.emitInit({ config, editorEl, document });
      window.addEventListener('beforeunload', () => window.SykiFeatureRegistry.emitDestroy({ reason: 'beforeunload' }));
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
      const startupFilePromise = (window.backend && window.backend.getStartupFile) ? Promise.resolve().then(() => window.backend.getStartupFile()) : null;
      const sessionPromise = (config.general.restoreSession !== false && window.backend && window.backend.getSession) ? Promise.resolve().then(() => window.backend.getSession()) : null;
      if (window.backend?.getConfig) {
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
          const backendSessionRaw = await sessionPromise;
          if (backendSessionRaw) {
            backendSessionFound = true;
            if (restored && (backendSessionRaw === lastRestoredSessionRaw || isEquivalentSession(backendSessionRaw, lastRestoredSessionRaw))) {
              // Local session matches open tabs; skip redundant DOM rebuild, but still sync history & acks.
              const backendData = typeof backendSessionRaw === 'string' ? JSON.parse(backendSessionRaw) : backendSessionRaw;
              if (backendSessionRaw !== lastRestoredSessionRaw) {
                if (backendData && typeof backendData === 'object') {
                  if (typeof window.TabStrip?.normalizeClosedTabs === 'function') {
                    closedTabs = window.TabStrip.normalizeClosedTabs(backendData.closedTabs);
                  }
                  if (typeof window.TabStrip?.normalizeRecentFiles === 'function') {
                    recentFiles = window.TabStrip.normalizeRecentFiles(backendData.recentFiles);
                  }
                }
                lastRestoredSessionRaw = backendSessionRaw;
              }
              seedAcknowledgedBuffersFromBackend(backendData);
            } else {
              const sessionData = typeof backendSessionRaw === 'string' ? JSON.parse(backendSessionRaw) : backendSessionRaw;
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
                lastRestoredSessionRaw = backendSessionRaw;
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
      if (updateCheckAtStartup()) {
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

    setTimeout(checkPendingVoiceCaches, BOOT_POLICY.voiceRecoveryDelayMs);
  }

  // Asynchronous background update checker (Zero impact on startup)

  // Non-modal Inline Voice Setup / Warning Banner
  let voiceBannerKind = '';
  let voiceBannerPendingKind = '';
  let voiceBannerSeq = 0;
  let voiceBannerWired = false;
  let voiceBannerA11y = null;
  function ensureVoiceBannerWired() {
    if (voiceBannerWired) return;
    const g = (id) => document.getElementById(id);
    const banner = g('voice-inline-banner');
    if (!banner) return;
    voiceBannerWired = true;
    voiceBannerA11y = (typeof window.A11y?.bindRecoverySurface === 'function')
      ? window.A11y.bindRecoverySurface(banner, {
          isOpen: () => !banner.classList.contains('hidden'),
          onClose: () => hideVoiceBanner()
        })
      : null;
    const btnClose = g('btn-voice-banner-close');
    const btnSettings = g('btn-voice-banner-settings');
    const btnInstallLocal = g('btn-voice-banner-install-local');
    const btnCheckAudio = g('btn-voice-banner-check-audio');
    if (btnClose) btnClose.onclick = () => hideVoiceBanner();
    if (btnSettings) btnSettings.onclick = () => {
      hideVoiceBanner('setup');
      openSettings('media');
    };
    if (btnInstallLocal) btnInstallLocal.onclick = async () => {
      hideVoiceBanner('setup');
      await openSettings('media');
      setTimeout(() => {
        const candidates = [
          { btn: g('btn-speech-model-install-rt'), panel: g('speech-whisper-rt') },
          { btn: g('btn-speech-model-install-bt'), panel: g('speech-whisper-bt') }
        ];
        const target = candidates.find(({ btn, panel }) => {
          if (!btn || btn.disabled || btn.classList.contains('hidden')) return false;
          if (panel && panel.classList.contains('hidden')) return false;
          if (typeof btn.closest === 'function' && btn.closest('.hidden')) return false;
          if (typeof btn.checkVisibility === 'function' && !btn.checkVisibility()) return false;
          return true;
        });
        if (target) {
          target.btn.click();
        }
      }, 120);
    };
    if (btnCheckAudio) btnCheckAudio.onclick = async () => {
      await openSettings('media');
      setTimeout(() => {
        const checkBtn = g('btn-check-meeting-audio');
        if (checkBtn && !checkBtn.disabled) checkBtn.click();
      }, 120);
    };
  }

  function renderVoiceBanner(opts) {
    const g = (id) => document.getElementById(id);
    const banner = g('voice-inline-banner');
    const textEl = g('voice-inline-banner-text');
    const metaEl = g('voice-inline-banner-meta');
    const btnCheckAudio = g('btn-voice-banner-check-audio');
    const btnInstallLocal = g('btn-voice-banner-install-local');
    const btnSettings = g('btn-voice-banner-settings');
    const btnClose = g('btn-voice-banner-close');
    if (!banner || !textEl) return;
    ensureVoiceBannerWired();
    const o = opts || {};
    voiceBannerKind = o.kind || 'setup';
    voiceBannerPendingKind = '';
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
    if (typeof syncTopOverlayLayout === 'function') syncTopOverlayLayout();
    if (voiceBannerA11y) {
      voiceBannerA11y.handoffFocus([btnInstallLocal, btnCheckAudio, btnSettings, btnClose]);
    }
    const announceText = [o.text, o.meta].filter(Boolean).join(' ').trim();
    if (announceText && typeof window.A11y?.announce === 'function') {
      window.A11y.announce(announceText, isErr ? 'assertive' : 'polite');
    }
  }

  function showVoiceBanner(opts) {
    const o = opts || {};
    const nextKind = o.kind || 'setup';
    const seq = ++voiceBannerSeq;
    const banner = document.getElementById('voice-inline-banner');
    if (!banner) {
      voiceBannerPendingKind = nextKind;
      ensureModalHydrated('voice-inline-banner', 'partials/voice-inline-banner.html', null, { container: 'workspace' })
        .then(() => {
          if (seq !== voiceBannerSeq) return;
          if (!document.getElementById('voice-inline-banner')) {
            voiceBannerPendingKind = '';
            return;
          }
          renderVoiceBanner(o);
        })
        .catch(() => {
          if (seq === voiceBannerSeq) voiceBannerPendingKind = '';
        });
      return;
    }
    renderVoiceBanner(o);
  }

  function hideVoiceBanner(expectedKind) {
    const activeKind = voiceBannerKind || voiceBannerPendingKind;
    if (expectedKind && (!activeKind || activeKind !== expectedKind)) return;
    voiceBannerSeq++;
    const banner = document.getElementById('voice-inline-banner');
    const wasOpen = !!(banner && !banner.classList.contains('hidden'));
    if (banner) banner.classList.add('hidden');
    if (typeof syncTopOverlayLayout === 'function') syncTopOverlayLayout();
    voiceBannerKind = '';
    voiceBannerPendingKind = '';
    if (wasOpen && voiceBannerA11y) voiceBannerA11y.restoreFocus();
  }

  // Pending Voice Recovery Banner (AAA) — delegated to deferred_settings_help.js
  function checkPendingVoiceCaches() {
    if (deferredHost && deferredHost.m.settings) return deferredHost.m.settings.checkPendingVoiceCaches();
    return ensureDeferredBootScripts().then(() => deferredHost && deferredHost.m.settings && deferredHost.m.settings.checkPendingVoiceCaches());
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

  function updateCheckAtStartup() {
    return !(config && config.general && config.general.checkUpdates === false);
  }
  function checkForAppUpdates() {
    const m = _setMod();
    return m ? m.checkForAppUpdates() : ensureDeferredBootScripts().then(() => _setMod()?.checkForAppUpdates());
  }
  async function openAboutDialog() {
    if (!deferredHost?.m.settings) await ensureDeferredBootScripts();
    return deferredHost?.m.settings?.openAboutDialog();
  }
  async function openHelpMenu() {
    if (!deferredHost?.m.settings) await ensureDeferredBootScripts();
    return deferredHost?.m.settings?.openHelpMenu();
  }
  if (btnHelp) btnHelp.onclick = () => { openHelpMenu(); };
  // Text in the editor has LF line endings (a textarea hands back LF whatever it was given).
  const lfText = function (text) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.lfText(text);
    return String(text ?? '').replace(/\r\n?/g, '\n');
  };

  function writeTabText(tab, text, mode, range) {
    const m = deferredHost?.m.rpc;
    return m ? m.writeTabText(tab, text, mode, range) : ensureDeferredBootScripts().then(() => deferredHost?.m.rpc?.writeTabText(tab, text, mode, range));
  }
  // Path comparison for "is this file already open": separators are not told apart, and a Windows path (drive letter or UNC)
  // is compared without regard to case.
  function pathKey(p) {
    if (typeof window.SykiPlatform?.normalizePathKey === 'function') {
      return window.SykiPlatform.normalizePathKey(p);
    }
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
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
    if (typeof syncTabContent === 'function') syncTabContent(tab);
    if (same(tab.content)) return 'unchanged';
    const prevText = tab.content;
    tab.content = text;
    tab._contentDirty = false;
    tab._contentDirtyEditor = null;
    if (tabUndoHistory) tabUndoHistory.record(tab.id, text, { prevText, atomic: true });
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
    const diskSig = (typeof res.sig === 'string' && res.sig) ? res.sig : window.DiskSync.sum(res.content);
    if (tab.needsDiskHydration && !tab.isDirty) {
      const prevSig = tab.diskSig || '';
      applyHydratedDiskContent(tab, res.content);
      return (prevSig && prevSig !== diskSig) ? 'refreshed' : '';
    }
    const plan = window.DiskSync.planExternalChange({
      tabSig: tab.diskSig,
      diskSig: diskSig,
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

  function applyHydratedDiskContent(tab, content) {
    tab.content = content;
    tab.needsDiskHydration = false;
    tab.cursorPos = Math.min(Math.max(0, Number.isFinite(tab.cursorPos) ? tab.cursorPos : 0), content.length);
    rememberDiskText(tab, content, content);
    if (tabUndoHistory) tabUndoHistory.syncBaseline(tab.id, tab.content);
    if (activeTabId === tab.id && editorEl) {
      editorEl.value = content;
      editorEl.selectionStart = editorEl.selectionEnd = tab.cursorPos;
      cachedLineCount = 0;
      updateLineNumbers();
      updateStatusBar();
      if (isPreviewMode) renderPreview();
    }
    if (isSplitMode && secondaryTabId === tab.id) updateSecondaryPane();
  }

  // slot_agent.js's file watcher callback read a changed file: a note that shows it follows it (see reconcileWithDisk). The app's
  // own save comes through here too and is recognised by its fingerprint.
  window.__onDiskTextSeen = function (path, res) {
    const tab = path ? findTabByPath(path) : null;
    if (!tab) return;
    if (reconcileWithDisk(tab, res) === 'refreshed') showMessage(t('diskChangedReloaded', { title: tab.title || '' }), 4000);
  };

  // The tabs of the last session show the text they held when the app closed. A file that changed in the meantime (a Git pull, a
  // sync client, another editor) would be written over by the next save of a tab that still shows the old text. After the first
  // paint, each file tab is checked against its file: one with nothing unsaved shows the new text, one with unsaved text is
  // flagged (autosave pauses, Ctrl+S asks). A file that is gone or unreadable leaves its tab as it is.
  let diskVerifyInFlight = false;
  let diskVerifyRerunPending = false;

  async function runVerifyRestoredTabsAgainstDiskOnce() {
    const fileTabs = tabs.filter((x) => x.path).slice(0, 30);
    if (!fileTabs.length) return;
    const refreshed = [];
    const missing = [];
    if (typeof window.backend.checkFilesDiskSig === 'function') {
      let entries = null;
      try {
        entries = await window.backend.checkFilesDiskSig(fileTabs.map((tab) => tab.path));
      } catch (e) {
        return;
      }
      if (!Array.isArray(entries)) return;
      for (let i = 0; i < fileTabs.length; i++) {
        const tab = fileTabs[i];
        const entry = entries[i];
        if (!entry) continue;
        if (getTab(tab.id) !== tab) continue;
        if (!entry.ok) {
          tab.diskMissing = true;
          missing.push(tab);
          continue;
        }
        tab.diskMissing = false;
        if (typeof entry.sig !== 'string' || !entry.sig) continue;
        const plan = window.DiskSync.planExternalChange({
          tabSig: tab.diskSig,
          diskSig: entry.sig,
          hasUnsavedText: tabHasUnsavedText(tab),
          diskConflict: !!tab.diskConflict
        });
        if (plan === 'ignore') continue;
        if (plan === 'clear') {
          tab.diskConflict = false;
          renderTabs();
          continue;
        }
        if (plan === 'conflict') {
          flagDiskConflict(tab);
          continue;
        }
        if (plan === 'reload') {
          if (typeof window.backend.readFileByPath !== 'function') continue;
          let res = null;
          try {
            res = await window.backend.readFileByPath(tab.path);
          } catch (e) {
            continue;
          }
          if (getTab(tab.id) !== tab) continue;
          if (reconcileWithDisk(tab, res) === 'refreshed') refreshed.push(tab);
        }
      }
    } else {
      for (const tab of fileTabs) {
        let res = null;
        try {
          res = await window.backend.readFileByPath(tab.path);
        } catch (e) {
          if (getTab(tab.id) === tab) {
            tab.diskMissing = true;
            missing.push(tab);
          }
          continue;
        }
        if (getTab(tab.id) !== tab) continue;
        tab.diskMissing = false;
        if (reconcileWithDisk(tab, res) === 'refreshed') refreshed.push(tab);
      }
    }
    if (refreshed.length > 0 && missing.length > 0) {
      showMessage(t('diskChangedAndMissingWhileClosed', { refreshed: refreshed.length, missing: missing.length }), 6000, { important: true });
    } else if (refreshed.length === 1) {
      showMessage(t('diskChangedWhileClosed', { title: refreshed[0].title || '' }), 5000);
    } else if (refreshed.length > 1) {
      showMessage(t('diskChangedWhileClosedMany', { count: refreshed.length }), 5000);
    } else if (missing.length === 1) {
      showMessage(t('diskMissingWhileClosed', { title: missing[0].title || '' }), 6000, { important: true });
    } else if (missing.length > 1) {
      showMessage(t('diskMissingWhileClosedMany', { count: missing.length }), 6000, { important: true });
    }
    if (refreshed.length || missing.length) renderTabs();
  }

  async function verifyRestoredTabsAgainstDisk() {
    if (!window.DiskSync || !window.backend) return;
    const hasBatch = typeof window.backend.checkFilesDiskSig === 'function';
    const hasRead = typeof window.backend.readFileByPath === 'function';
    if (!hasBatch && !hasRead) return;
    if (diskVerifyInFlight) {
      diskVerifyRerunPending = true;
      return;
    }
    diskVerifyInFlight = true;
    try {
      do {
        diskVerifyRerunPending = false;
        await runVerifyRestoredTabsAgainstDiskOnce();
      } while (diskVerifyRerunPending);
    } finally {
      diskVerifyInFlight = false;
    }
  }

  // True when a tab holds text that is not in its file: it is marked unsaved, or (the tab on screen) the editor differs from the tab.
  function tabHasUnsavedText(tab) {
    if (tab.isDirty) return true;
    if (tab.needsDiskHydration) return false;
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

  // Narrow internal host-context bridge for deferred non-boot modules in /__boot_deferred.js.
  const _gs = (get, set) => ({ get, set, enumerable: true, configurable: true });
  const deferredHostState = Object.defineProperties({}, {
    tabs: _gs(() => tabs),
    activeTabId: _gs(() => activeTabId),
    isPreviewMode: _gs(() => isPreviewMode),
    ghostSuggestion: _gs(() => ghostSuggestion),
    cachedLineCount: _gs(() => cachedLineCount, (v) => { cachedLineCount = v; }),
    config: _gs(() => config),
    isSplitMode: _gs(() => isSplitMode),
    activePane: _gs(() => activePane, (v) => { activePane = v; }),
    secondaryTabId: _gs(() => secondaryTabId),
    secondaryViewMode: _gs(() => secondaryViewMode),
    secondaryLineNumbers: _gs(() => secondaryLineNumbers),
    editorSecondary: _gs(() => editorSecondary),
    agentBridge: _gs(() => agentBridge),
    mermaidAppliedTone: _gs(() => mermaidAppliedTone, (v) => { mermaidAppliedTone = v; }),
    suppressAutoHistoryDepth: _gs(() => suppressAutoHistoryDepth, (v) => { suppressAutoHistoryDepth = v; }),
    printPanelOpen: _gs(() => printPanelOpen),
    rpcPrintBusy: _gs(() => rpcPrintBusy, (v) => { rpcPrintBusy = v; }),
    currentFontSize: _gs(() => currentFontSize),
    platformCapabilities: _gs(() => platformCapabilities),
    hasPersistedImeGuardianSetting: _gs(() => hasPersistedImeGuardianSetting),
    appearancePreviewing: _gs(() => appearancePreviewing, (v) => { appearancePreviewing = v; }),
    shortcutsTableDirty: _gs(() => shortcutsTableDirty, (v) => { shortcutsTableDirty = v; }),
    helpMenu: _gs(() => helpMenu, (v) => { helpMenu = v; }),
    helpMenuUpdate: _gs(() => helpMenuUpdate, (v) => { helpMenuUpdate = v; }),
    helpMenuUpdateText: _gs(() => helpMenuUpdateText, (v) => { helpMenuUpdateText = v; }),
    btnHelpMenuNotes: _gs(() => btnHelpMenuNotes, (v) => { btnHelpMenuNotes = v; }),
    btnHelpMenuWelcome: _gs(() => btnHelpMenuWelcome, (v) => { btnHelpMenuWelcome = v; }),
    btnHelpMenuShortcuts: _gs(() => btnHelpMenuShortcuts, (v) => { btnHelpMenuShortcuts = v; }),
    btnHelpMenuAbout: _gs(() => btnHelpMenuAbout, (v) => { btnHelpMenuAbout = v; }),
    diagramModelInstalled: _gs(() => diagramModelInstalled, (v) => { diagramModelInstalled = v; }),
    barVoice: _gs(() => barVoice),
    aiChoiceDismissedForSession: _gs(() => aiChoiceDismissedForSession, (v) => { aiChoiceDismissedForSession = v; }),
    settingsModalController: _gs(() => settingsModalController),
    activeRecordingAction: _gs(() => activeRecordingAction, (v) => { activeRecordingAction = v; }),
    openedConfigSnapshot: _gs(() => openedConfigSnapshot),
    pendingLLMRequests: _gs(() => pendingLLMRequests),
    llmRequestTimers: _gs(() => llmRequestTimers),
    findReplaceBar: _gs(() => findReplaceBar),
    inlinePromptBar: _gs(() => inlinePromptBar, (v) => { inlinePromptBar = v; }),
    inlinePromptBadge: _gs(() => inlinePromptBadge, (v) => { inlinePromptBadge = v; }),
    btnInlineDiagramMode: _gs(() => btnInlineDiagramMode, (v) => { btnInlineDiagramMode = v; }),
    inlinePromptDiagramScope: _gs(() => inlinePromptDiagramScope, (v) => { inlinePromptDiagramScope = v; }),
    inlinePromptDiagramSetup: _gs(() => inlinePromptDiagramSetup, (v) => { inlinePromptDiagramSetup = v; }),
    inlinePromptDiagramActions: _gs(() => inlinePromptDiagramActions, (v) => { inlinePromptDiagramActions = v; }),
    btnInlineDiagramInstall: _gs(() => btnInlineDiagramInstall, (v) => { btnInlineDiagramInstall = v; }),
    btnInlineDiagramDismiss: _gs(() => btnInlineDiagramDismiss, (v) => { btnInlineDiagramDismiss = v; }),
    inlinePromptDiagramProgress: _gs(() => inlinePromptDiagramProgress, (v) => { inlinePromptDiagramProgress = v; }),
    inlinePromptDiagramStatus: _gs(() => inlinePromptDiagramStatus, (v) => { inlinePromptDiagramStatus = v; }),
    inlinePromptDiagramBar: _gs(() => inlinePromptDiagramBar, (v) => { inlinePromptDiagramBar = v; }),
    btnInlineDiagramCancel: _gs(() => btnInlineDiagramCancel, (v) => { btnInlineDiagramCancel = v; }),
    inlinePromptInput: _gs(() => inlinePromptInput, (v) => { inlinePromptInput = v; }),
    inlinePromptTarget: _gs(() => inlinePromptTarget, (v) => { inlinePromptTarget = v; }),
    inlinePromptHint: _gs(() => inlinePromptHint, (v) => { inlinePromptHint = v; }),
    btnInlinePromptSend: _gs(() => btnInlinePromptSend, (v) => { btnInlinePromptSend = v; }),
    inlinePromptSetup: _gs(() => inlinePromptSetup, (v) => { inlinePromptSetup = v; }),
    btnInlinePromptSetup: _gs(() => btnInlinePromptSetup, (v) => { btnInlinePromptSetup = v; }),
    inlinePromptChoice: _gs(() => inlinePromptChoice, (v) => { inlinePromptChoice = v; }),
    inlinePromptError: _gs(() => inlinePromptError, (v) => { inlinePromptError = v; }),
    inlinePromptErrorText: _gs(() => inlinePromptErrorText, (v) => { inlinePromptErrorText = v; }),
    inlinePromptErrorDetail: _gs(() => inlinePromptErrorDetail, (v) => { inlinePromptErrorDetail = v; }),
    inlinePromptErrorDetails: _gs(() => inlinePromptErrorDetails, (v) => { inlinePromptErrorDetails = v; }),
    btnInlinePromptRetry: _gs(() => btnInlinePromptRetry, (v) => { btnInlinePromptRetry = v; }),
    btnInlinePromptErrorSettings: _gs(() => btnInlinePromptErrorSettings, (v) => { btnInlinePromptErrorSettings = v; }),
    btnInlinePromptClose: _gs(() => btnInlinePromptClose, (v) => { btnInlinePromptClose = v; }),
    inlinePromptDest: _gs(() => inlinePromptDest, (v) => { inlinePromptDest = v; }),
    inlinePromptDestText: _gs(() => inlinePromptDestText, (v) => { inlinePromptDestText = v; }),
    inlinePromptConsent: _gs(() => inlinePromptConsent, (v) => { inlinePromptConsent = v; }),
    inlinePromptConsentText: _gs(() => inlinePromptConsentText, (v) => { inlinePromptConsentText = v; }),
    btnInlinePromptConsentAllow: _gs(() => btnInlinePromptConsentAllow, (v) => { btnInlinePromptConsentAllow = v; }),
    btnInlinePromptConsentCancel: _gs(() => btnInlinePromptConsentCancel, (v) => { btnInlinePromptConsentCancel = v; }),
    cliFilterBar: _gs(() => cliFilterBar, (v) => { cliFilterBar = v; }),
    cliFilterBadge: _gs(() => cliFilterBadge, (v) => { cliFilterBadge = v; }),
    cliFilterInput: _gs(() => cliFilterInput, (v) => { cliFilterInput = v; }),
    btnCliFilterSend: _gs(() => btnCliFilterSend, (v) => { btnCliFilterSend = v; }),
    btnCliFilterClose: _gs(() => btnCliFilterClose, (v) => { btnCliFilterClose = v; }),
    btnCliFilterExpand: _gs(() => btnCliFilterExpand, (v) => { btnCliFilterExpand = v; }),
    cliFilterPreview: _gs(() => cliFilterPreview, (v) => { cliFilterPreview = v; }),
    liteDownloading: _gs(() => liteDownloading, (v) => { liteDownloading = v; }),
    liteDownloadPct: _gs(() => liteDownloadPct, (v) => { liteDownloadPct = v; }),
    liteInstallReqId: _gs(() => liteInstallReqId, (v) => { liteInstallReqId = v; }),
    liteInstallFromAskBar: _gs(() => liteInstallFromAskBar, (v) => { liteInstallFromAskBar = v; }),
    diagramDownloading: _gs(() => diagramDownloading, (v) => { diagramDownloading = v; }),
    currentInlinePromptContext: _gs(() => currentInlinePromptContext, (v) => { currentInlinePromptContext = v; }),
    lastInlineBarVoiceAt: _gs(() => lastInlineBarVoiceAt, (v) => { lastInlineBarVoiceAt = v; }),
    askBarFade: _gs(() => askBarFade, (v) => { askBarFade = v; }),
    suspendedAskBarForFind: _gs(() => suspendedAskBarForFind, (v) => { suspendedAskBarForFind = v; }),
    btnAiChoiceLite: _gs(() => btnAiChoiceLite, (v) => { btnAiChoiceLite = v; }),
    btnAiChoiceLiteCancel: _gs(() => btnAiChoiceLiteCancel, (v) => { btnAiChoiceLiteCancel = v; }),
    inlinePromptLiteStatus: _gs(() => inlinePromptLiteStatus, (v) => { inlinePromptLiteStatus = v; }),
    isAiCliMode: _gs(() => isAiCliMode, (v) => { isAiCliMode = v; }),
    cliBadgeVerdict: _gs(() => cliBadgeVerdict, (v) => { cliBadgeVerdict = v; }),
    cliBarFade: _gs(() => cliBarFade, (v) => { cliBarFade = v; }),
    liteModelInstalled: _gs(() => liteModelInstalled, (v) => { liteModelInstalled = v; }),
    diagramDownloadPct: _gs(() => diagramDownloadPct, (v) => { diagramDownloadPct = v; }),
    diagramInstallReqId: _gs(() => diagramInstallReqId, (v) => { diagramInstallReqId = v; }),
    diagramInstallFromAskBar: _gs(() => diagramInstallFromAskBar, (v) => { diagramInstallFromAskBar = v; }),
  });
  var deferredHost = {
    state: deferredHostState,
    m: Object.create(null),
    register(name, factory) {
      if (typeof factory !== 'function') return null;
      const mod = factory(deferredHost);
      deferredHost.m[name] = mod || {};
      return deferredHost.m[name];
    },
    DEFAULT_SHORTCUTS, LLM_REQUEST_TIMEOUT_MS, TEXT_PROVIDER_PRESETS, adoptDiskText, aiChoiceNeeded,
    appearanceSignature, applyAnchorReplacement, applyAppearance, applyLanguage, applyMermaidTone,
    applyTabBarTop, applyTabDock, applyTheme, armAutoSave, assetExtForMime,
    bindInlineDiagramListeners, bindPluginsHubToolbarOnce, borrowedApiKey, btnAgentSide, btnHeaderOverflow,
    btnHelp, checkDiagramModelInstalled, clampNumber, clearGhostText, clearShortcutParseCache,
    closeFindBar, closeSecondaryPane, closeTab, commitSykiLiteConfig, convertBlobToBase64,
    copyTextToClipboard, countMatchingShortcuts, createTab, customConfirm, deriveTitleFromContent,
    dockPanelBar, editorEl, editorForTab, ensureAgentController, ensureDeferredBootScripts,
    ensureFeature, ensureModalHydrated, ensureSearchWorkbench, ensureSettingsModal, execInsertTextExact,
    expandPreviewForPrint, findTabByPath, flashGhostDiff, flushPreviewMountIfPending, formatStructuredBackendError,
    genReqId, generateImageFromMermaid, getActiveEditor, getActivePaneTarget, getActivePiiMaskConfig,
    getActiveTab, getBtnForgetCloudConsent, getBtnLayoutReset, getBtnResetShortcuts, getCharPixelTop,
    getFormattedDateTime, getLayoutContextHostEl, getLayoutToolbarHostEl, getMermaidStyleOpts, getNoteDir,
    getPaneShortcuts, getSettingsModal, getTab, getTabBtnGeneral, getTabBtnMedia,
    getTabBtnModel, getTabBtnShortcuts, getTabBtnTools, getTabIdForEditor, getTabOverflow,
    getTabText, goErr, hasSendToBackend, helpUpdateBadge, hideCursorAura,
    holdsWaitingAnchor, insertTextWithUndo, invalidateLocalAiCapabilitiesCache, isAskBarOpen, isCloudEndpoint,
    isFullscreenNow, isImeComposingKey, isLlmConfigured, isNewerVersion, lfText,
    lineNumbersEl, loadScript, mirrorEditorText, mutateEditorRange, onEditorInput,
    openAboutDialog, openAgentPane, openFindBar, openInlinePromptBar, openPreviewToSide,
    openQuickPick, openSettings, openSplitEditor, openWelcomeNoteTab, overlayInsets,
    previewPane, queryDecisionModel, quickCaptureShortcutOf, recordAtomicTabEdit, redrawAllMermaidPreviews,
    refreshDiagramLocalUi, refreshLiteLocalUi, refreshStatusAI, releasePathFromOtherTabs, rememberDiskText,
    removeTab, renderAutosaveStatus, renderCloudConsentRow, renderImeStatus, renderLayoutEditors,
    renderPreview, renderSecondaryPreview, renderShortcutsTable, renderTabs, reopenCliFilterAfterError,
    restoreEditorUserContext, revealCaretInHugeNote, sameTextIgnoringEol, savePersistentConfig, saveSessionDebounced,
    selectTab, setAiSetupIntentUi, setInlineLiteInstallUi, setInlinePromptChoiceState, setInlinePromptSetupState,
    setPredictStatus, setPrintButtonsDisabled, showMessage, showStartupNotice, showTab,
    statEncoding, statLlmIndicator, statLlmText, switchSettingsTab, syncCloudQuickPickChips,
    syncGhostScroll, syncGlobalShortcutsOnSave, syncHeaderOverflowUpdateBadge, syncInlineDiagramToggleUi, syncInlinePromptDiagramState,
    syncPiiMaskSettingsUi, syncSecondaryTitle, syncTabContent, t, tabUndoHistory,
    textToList, togglePreview, toggleSplitMode, toggleZenMode, triggerCursorAuraDebounced,
    uniqueAnchorLabel, unwrapFencedHtmlDocument, updateActionStatus, updateAskDestination, updateCheckAtStartup,
    updateLineNumbers, updatePaneFocusClasses, updateSecondaryLineNumbers, updateSecondaryPane, updateShortcutLabels,
    updateStatusBar, withNativeDialog,
  };
  if (typeof window !== 'undefined') {
    window.__sykiDeferredHost = deferredHost;
    if (Array.isArray(window.__sykiDeferredQueue)) {
      const q = window.__sykiDeferredQueue.splice(0);
      for (const item of q) {
        if (Array.isArray(item) && item.length >= 2) deferredHost.register(item[0], item[1]);
      }
    }
  }

  function installSykiRpcStub() {
    if (typeof window === 'undefined') return;
    const install = (key, flag) => {
      if (window[key]) return;
      window[key] = new Proxy({}, {
        get(_t, prop) {
          if (prop === flag) return true;
          if (prop === 'then' || typeof prop === 'symbol') return undefined;
          return async (...args) => {
            await ensureDeferredBootScripts();
            const rpc = window[key];
            if (!rpc || rpc[flag] || typeof rpc[prop] !== 'function') throw new Error(`${key}.${String(prop)} is not available`);
            return await rpc[prop](...args);
          };
        }
      });
    };
    install('__sykiRPC', '__isSykiRpcStub');
    install('__sykiPtyLoopRPC', '__isSykiPtyLoopStub');
  }
  installSykiRpcStub();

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
      const tab = editor ? getTab(getTabIdForEditor(editor)) : null;
      if (editor && tab) onEditorInput(editor, tab, true);
    },
    t: t,
    showMessage: showMessage,
    getConfig: function () { return config; },
    getNoteDir: getNoteDir,
    getNoteDirForEditor: function (editor) {
      return getNoteDir(getTab(getTabIdForEditor(editor)));
    },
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
    editorForTab: editorForTab,
    openVoiceSettings: function () { return openSettings('media'); },
    showVoiceBanner: showVoiceBanner,
    hideVoiceBanner: hideVoiceBanner
  };

  function scheduleDeferredBootScripts() {
    // Inject deferred panel/modal CSS and non-critical boot JS after app_ready.
    const cssUrl = typeof window !== 'undefined' ? window.__bootDeferredCSS : '';
    const jsUrl = typeof window !== 'undefined' ? window.__bootDeferredURL : '';
    if (jsUrl && !window.__bootDeferredJSLoaded && typeof document !== 'undefined') {
      const openDeferredTasks = () => {
        ensureDeferredBoot().then(() => window.TaskManager?.togglePanel?.()).catch(() => {});
      };
      const statTasksEl = document.getElementById('stat-tasks');
      if (statTasksEl && !statTasksEl.dataset.deferredTaskHook) {
        statTasksEl.dataset.deferredTaskHook = '1';
        statTasksEl.addEventListener('click', () => {
          if (!window.TaskManager) openDeferredTasks();
        });
      }
      if (!window.__sykiDeferredAltTHook) {
        window.__sykiDeferredAltTHook = true;
        document.addEventListener('keydown', (e) => {
          if (window.TaskManager) return;
          if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 't' || e.key === 'T' || e.code === 'KeyT')) {
            e.preventDefault();
            openDeferredTasks();
          }
        });
      }
    }
    if ((!cssUrl || window.__bootDeferredCSSLoaded) && (!jsUrl || window.__bootDeferredJSLoaded)) return;
    if (window.__bootDeferredLoading) return;
    window.__bootDeferredLoading = true;
    const inject = () => {
      if (typeof document === 'undefined' || !document.head) return;
      ensureDeferredBootCss().catch(() => {});
      ensureDeferredBootScripts().catch(() => {});
    };
    setTimeout(inject, Math.max(BOOT_POLICY.deferredScriptDelayMs, 3000));
  }

  let pluginPlatformPromise = null;
  let pluginPlatformState = null;

  function loadPluginPlatformScripts() {
    if (typeof window.SykiBootstrap?.createSykiPlatform === 'function') {
      return Promise.resolve();
    }
    const scripts = [
      'js/syki_api_utils.js?v=1.0.0',
      'js/syki_api_core.js?v=1.0.0',
      'js/syki_api_flow.js?v=1.0.0',
      'js/syki_api_ext.js?v=1.0.0',
      'js/syki_api_media.js?v=1.0.0',
      'js/plugin_rpc_codec.js?v=1.0.0',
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

  function resolveEffectiveDecisionConfig(actionCfg, textCfg) {
    const isConfigured = (cfg) => {
      if (!cfg || typeof cfg !== 'object') return false;
      if (cfg.enabled === false) return false;
      return Boolean(
        String(cfg.model || '').trim() ||
        String(cfg.baseUrl || '').trim() ||
        String(cfg.provider || '').trim() ||
        String(cfg.apiKey || '').trim()
      );
    };
    const normalize = (raw, fallbackCfg) => {
      let provider = String(raw.provider || '').trim();
      let baseUrl = String(raw.baseUrl || '').trim();
      const model = String(raw.model || '').trim();
      const apiKey = String(raw.apiKey || '').trim();
      const modelLower = model.toLowerCase();
      const baseLower = baseUrl.toLowerCase();

      if (!provider) {
        if (
          baseLower === 'syki-decision://local' ||
          baseLower.startsWith('syki-decision://') ||
          modelLower === 'syki-decision' ||
          modelLower.startsWith('syki-decision-')
        ) {
          provider = 'syki-decision';
        } else if (baseLower.includes('11434') || baseLower.includes('ollama')) {
          provider = 'ollama';
        } else if (modelLower.startsWith('gemini-') || baseLower.includes('generativelanguage.googleapis.com')) {
          provider = 'gemini';
        } else if (modelLower.startsWith('claude-') || baseLower.includes('anthropic')) {
          provider = 'anthropic';
        } else if (modelLower.startsWith('gpt-') || modelLower.startsWith('jev-')) {
          provider = 'openai';
        } else if (baseLower.includes('anthropic')) {
          provider = 'anthropic';
        } else if (baseLower.includes('generativelanguage.googleapis.com')) {
          provider = 'gemini';
        } else {
          provider = 'openai';
        }
      }

      if (!baseUrl) {
        const providerLower = provider.toLowerCase();
        if (providerLower === 'syki-decision' || providerLower.startsWith('syki-decision-')) {
          baseUrl = 'syki-decision://local';
        } else if (modelLower.startsWith('jev-') && fallbackCfg && String(fallbackCfg.baseUrl || '').trim()) {
          baseUrl = String(fallbackCfg.baseUrl).trim().replace(/\/+$/, '');
        }
      }

      return { provider, baseUrl, model, apiKey };
    };

    if (isConfigured(actionCfg)) {
      return normalize(actionCfg, textCfg);
    }
    if (isConfigured(textCfg)) {
      return normalize(textCfg, null);
    }
    return null;
  }

  async function queryDecisionModel({ input, choices, fallback, prompt, timeoutMs, actionConfig }) {
    if (!window.backend || typeof window.backend.queryDecisionAsync !== 'function') {
      return { choiceId: String(fallback || ''), reason: 'backend unavailable', by: 'fallback', ok: false };
    }
    const rawActionCfg = (actionConfig && typeof actionConfig === 'object')
      ? actionConfig
      : ((config && config.action) || {});
    const rawTextCfg = (config && config.text) || {};
    const effectiveCfg = resolveEffectiveDecisionConfig(rawActionCfg, rawTextCfg);
    if (!effectiveCfg) {
      return { choiceId: String(fallback || ''), reason: 'decision model not configured', by: 'fallback', ok: false };
    }

    let effectiveInput = String(input || '');
    let effectivePrompt = String(prompt || '');
    if (isCloudEndpoint(effectiveCfg)) {
      try {
        const piiInputRes = await preparePromptWithPiiMaskAsync(effectiveInput, effectiveCfg, {
          suppressFailClosedToast: true,
          nonInteractive: true
        });
        if (!piiInputRes || piiInputRes.cancelled || piiInputRes.failClosed) {
          return { choiceId: String(fallback || ''), reason: 'pii_blocked', by: 'fallback', ok: false };
        }
        effectiveInput = String(piiInputRes.prompt == null ? '' : piiInputRes.prompt);

        const piiPromptRes = await preparePromptWithPiiMaskAsync(effectivePrompt, effectiveCfg, {
          suppressFailClosedToast: true,
          nonInteractive: true
        });
        if (!piiPromptRes || piiPromptRes.cancelled || piiPromptRes.failClosed) {
          return { choiceId: String(fallback || ''), reason: 'pii_blocked', by: 'fallback', ok: false };
        }
        effectivePrompt = String(piiPromptRes.prompt == null ? '' : piiPromptRes.prompt);
      } catch (_) {
        return { choiceId: String(fallback || ''), reason: 'pii_blocked', by: 'fallback', ok: false };
      }
    }

    const reqId = genReqId('dec_');
    const actionCfg = JSON.stringify(rawActionCfg);
    const defaultCfg = JSON.stringify(rawTextCfg);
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
          effectiveInput,
          Array.isArray(choices) ? choices : [],
          String(fallback || ''),
          effectivePrompt,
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
      function createPluginToastBridge(emit, nowFn) {
        const DEDUPE_MS = 1500;
        const WINDOW_MS = 5000;
        const MAX_PER_WINDOW = 3;
        const MAX_BUCKETS = 64;
        const getNow = typeof nowFn === 'function' ? nowFn : () => Date.now();
        const buckets = new Map();

        return function pluginToast(msg, level) {
          if (typeof emit !== 'function') return;
          const text = String(msg == null ? '' : msg);
          if (!text.trim()) return;
          const isError = level === 'error';
          const prefixMatch = text.match(/^\[([^\]]{1,64})\]\s*/);
          const pluginKey = prefixMatch ? prefixMatch[1] : '__default__';
          const bucketKey = pluginKey + (isError ? ':error' : ':normal');
          const now = getNow();

          if (buckets.size >= MAX_BUCKETS && !buckets.has(bucketKey)) {
            for (const [k, b] of buckets.entries()) {
              if (now - b.lastAt > WINDOW_MS) buckets.delete(k);
            }
            if (buckets.size >= MAX_BUCKETS) {
              const oldestKey = buckets.keys().next().value;
              if (oldestKey !== undefined) buckets.delete(oldestKey);
            }
          }

          let bucket = buckets.get(bucketKey);
          if (!bucket) {
            bucket = { lastText: '', lastAt: -Infinity, timestamps: [] };
            buckets.set(bucketKey, bucket);
          }

          if (bucket.lastText === text && (now - bucket.lastAt) < DEDUPE_MS) {
            return;
          }

          bucket.timestamps = bucket.timestamps.filter((ts) => (now - ts) < WINDOW_MS);
          if (bucket.timestamps.length >= MAX_PER_WINDOW) {
            return;
          }

          bucket.lastText = text;
          bucket.lastAt = now;
          bucket.timestamps.push(now);
          if (isError) {
            emit(text, 5000, { important: true });
          } else {
            emit(text, 3000);
          }
        };
      }

      const pluginToastBridge = createPluginToastBridge((text, duration, opts) => {
        if (typeof showMessage === 'function') showMessage(text, duration, opts);
      });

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
        toast: pluginToastBridge,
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
          get: (key) => {
            try {
              const raw = localStorage.getItem('syki:plugin:storage:' + String(key));
              return raw === null ? undefined : JSON.parse(raw);
            } catch (_) {
              return undefined;
            }
          },
          set: (key, val) => {
            try {
              localStorage.setItem('syki:plugin:storage:' + String(key), JSON.stringify(val));
            } catch (_) {}
          },
        },
      };

      const filterAllowedPluginPermissions = (perms) => {
        if (typeof window.SykiPluginRuntime?.filterAllowedPermissions === 'function') {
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
        breaker: (typeof window.SykiPluginRuntime?.createCircuitBreaker === 'function')
          ? window.SykiPluginRuntime.createCircuitBreaker(typeof localStorage !== 'undefined' ? localStorage : null)
          : undefined,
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
          if (verdict === 'ask') {
            const requested = filterAllowedPluginPermissions(
              Array.isArray(res.requestedPermissions) ? res.requestedPermissions : entry.requestedPermissions
            );
            return {
              allowed: false,
              status: 'pending_approval',
              sha256: String(res.sha256 || ''),
              requestedPermissions: requested,
              reason: res.reason || 'Approval required',
            };
          }
          return {
            allowed: false,
            sha256: String(res.sha256 || ''),
            reason: res.reason || 'Blocked by plugin trust policy',
          };
        },
      };

      const platform = window.SykiBootstrap.createSykiPlatform(deps);
      pluginPlatformState = { platform, registeredCommands };
      return pluginPlatformState;
    });
    return pluginPlatformPromise;
  }

  const PLUGIN_PERM_I18N_KEYS = {
    llm: 'pluginPermLlm',
    decision: 'pluginPermDecision',
    voice: 'pluginPermVoice',
    meeting: 'pluginPermMeeting',
    vision: 'pluginPermVision',
    image: 'pluginPermImage',
    semantic: 'pluginPermSemantic',
    pty: 'pluginPermPty',
  };

  function formatPluginPermission(perm) {
    const raw = typeof perm === 'string' ? perm.trim() : '';
    if (!raw) return t('pluginPermNone');
    if (Object.prototype.hasOwnProperty.call(PLUGIN_PERM_I18N_KEYS, raw)) {
      return t(PLUGIN_PERM_I18N_KEYS[raw]);
    }
    if (raw.startsWith('shell:')) {
      const program = raw.slice('shell:'.length).trim();
      return t('pluginPermShell', { program: program || raw });
    }
    return raw;
  }

  function pluginStatusBadgeMeta(status) {
    switch (String(status || '')) {
      case 'pending_approval':
        return { label: t('pluginStatusPending'), cls: 'is-pending' };
      case 'active':
        return { label: t('pluginStatusActive'), cls: 'is-active' };
      case 'isolated':
        return { label: t('pluginStatusIsolated'), cls: 'is-isolated' };
      case 'blocked':
        return { label: t('pluginStatusBlocked'), cls: 'is-blocked' };
      case 'error':
        return { label: t('pluginStatusError'), cls: 'is-error' };
      case 'disabled':
        return { label: t('pluginStatusDisabled'), cls: 'is-disabled' };
      default:
        return { label: t('pluginStatusUnloaded'), cls: 'is-unloaded' };
    }
  }

  const dismissedPluginNotices = new Set();
  let pluginStatusPillBound = false;

  function getCachedPluginStatuses() {
    if (!pluginPlatformState || !pluginPlatformState.platform || !pluginPlatformState.platform.pluginManager) {
      return [];
    }
    return pluginPlatformState.platform.pluginManager.getStatus();
  }

  function bindPluginStatusPillOnce() {
    if (pluginStatusPillBound) return;
    const reviewBtn = document.getElementById('stat-plugin-review-btn');
    const dismissBtn = document.getElementById('stat-plugin-dismiss-btn');
    if (!reviewBtn && !dismissBtn) return;
    pluginStatusPillBound = true;
    if (reviewBtn) {
      reviewBtn.addEventListener('click', () => {
        openSettings('tools', { scrollTo: 'plugins-section' });
      });
    }
    if (dismissBtn) {
      dismissBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const list = getCachedPluginStatuses();
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (item && (item.status === 'pending_approval' || item.status === 'isolated')) {
            dismissedPluginNotices.add(item.id);
          }
        }
        updatePluginStatusPill(list);
      });
    }
  }

  function updatePluginStatusPill(statusesOverride) {
    const pillEl = document.getElementById('stat-plugin-pill');
    const textEl = document.getElementById('stat-plugin-pill-text');
    if (!pillEl || !textEl) return;
    bindPluginStatusPillOnce();
    const list = Array.isArray(statusesOverride) ? statusesOverride : getCachedPluginStatuses();
    const attention = list.filter(
      (p) => p && (p.status === 'pending_approval' || p.status === 'isolated') && !dismissedPluginNotices.has(p.id)
    );
    if (attention.length === 0) {
      pillEl.classList.add('hidden');
      textEl.textContent = '';
      return;
    }
    textEl.textContent = attention.length === 1
      ? t('pluginPillOne')
      : t('pluginPillMany', { count: attention.length });
    pillEl.classList.remove('hidden');
  }

  function normalizePluginSettingFields(schema, values) {
    const vals = values && typeof values === 'object' ? values : {};
    const fields = [];
    if (Array.isArray(schema)) {
      for (let i = 0; i < schema.length; i += 1) {
        const item = schema[i];
        if (!item || typeof item !== 'object' || !item.key) continue;
        const key = String(item.key);
        const defVal = 'defaultValue' in item ? item.defaultValue : ('default' in item ? item.default : '');
        fields.push({
          key,
          label: item.label ? String(item.label) : key,
          type: item.type ? String(item.type) : (Array.isArray(item.options) ? 'select' : 'text'),
          value: Object.prototype.hasOwnProperty.call(vals, key) ? vals[key] : defVal,
          options: Array.isArray(item.options) ? item.options : [],
        });
      }
      return fields;
    }
    if (schema && typeof schema === 'object') {
      const keys = Object.keys(schema);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const spec = schema[key];
        if (!spec || typeof spec !== 'object') continue;
        const defVal = 'defaultValue' in spec ? spec.defaultValue : ('default' in spec ? spec.default : '');
        fields.push({
          key,
          label: spec.label ? String(spec.label) : key,
          type: spec.type ? String(spec.type) : (Array.isArray(spec.options) ? 'select' : typeof defVal === 'boolean' ? 'boolean' : typeof defVal === 'number' ? 'number' : 'text'),
          value: Object.prototype.hasOwnProperty.call(vals, key) ? vals[key] : defVal,
          options: Array.isArray(spec.options) ? spec.options : [],
        });
      }
    }
    return fields;
  }

  function hasA11yAnnounce() {
    return !!(typeof window !== 'undefined' && typeof window.A11y?.announce === 'function');
  }

  function announcePluginsHub(message, politeness) {
    const text = message ? String(message).trim() : '';
    if (!text || !hasA11yAnnounce()) return;
    window.A11y.announce(text, politeness === 'assertive' ? 'assertive' : 'polite');
  }

  function announcePluginStatusUpdate(pluginId, result, statuses) {
    const id = String(pluginId || '');
    const list = Array.isArray(statuses) ? statuses : [];
    const rec = list.find((item) => item && item.id === id) || null;
    const displayName = (rec && rec.name) || (result && result.name) || id;
    const status = (rec && rec.status) || (result && result.status) || '';
    if (!displayName || !status) return;
    const badge = pluginStatusBadgeMeta(status);
    announcePluginsHub(displayName + ': ' + badge.label, 'polite');
  }

  function isPluginsHubFocusLost() {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement;
    return !active || active === document.body || active === document.documentElement;
  }

  function getPluginsHubFocusableControls(root) {
    const out = [];
    if (!root) return out;
    const walk = (node) => {
      if (!node || !node.children) return;
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        const tag = String(child.tagName || '').toUpperCase();
        const isDisabled = Boolean(child.disabled);
        if (
          !isDisabled && (
            tag === 'BUTTON' ||
            (tag === 'INPUT' && String(child.type || '').toLowerCase() !== 'hidden') ||
            tag === 'SELECT' ||
            tag === 'TEXTAREA' ||
            tag === 'SUMMARY' ||
            (tag === 'A' && typeof child.getAttribute === 'function' && child.getAttribute('href') != null)
          )
        ) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(root);
    return out;
  }

  function capturePluginsHubFocus(listEl) {
    if (!listEl || typeof listEl.contains !== 'function') return null;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (!activeEl || !listEl.contains(activeEl)) return null;

    const getAttr = (el, name) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
    let pluginId = null;
    let cur = activeEl;
    while (cur && cur !== listEl) {
      const pid = (cur.dataset && cur.dataset.pluginId) || getAttr(cur, 'data-plugin-id');
      if (pid) {
        pluginId = String(pid);
        break;
      }
      cur = cur.parentNode || cur.parentElement || null;
    }

    const action = (activeEl.dataset && activeEl.dataset.pluginAction) || getAttr(activeEl, 'data-plugin-action') || null;
    const settingKey = (activeEl.dataset && activeEl.dataset.pluginSettingKey) || getAttr(activeEl, 'data-plugin-setting-key') || null;
    const isSummary = String(activeEl.tagName || '').toUpperCase() === 'SUMMARY';
    const controls = getPluginsHubFocusableControls(listEl);
    const controlIndex = controls.indexOf(activeEl);

    return { pluginId, action, settingKey, isSummary, controlIndex };
  }

  function restorePluginsHubFocus(listEl, saved) {
    if (!saved || !listEl) return;
    const getAttr = (el, name) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
    let target = null;

    if (saved.pluginId && listEl.children) {
      let card = null;
      for (let i = 0; i < listEl.children.length; i += 1) {
        const ch = listEl.children[i];
        const pid = (ch.dataset && ch.dataset.pluginId) || getAttr(ch, 'data-plugin-id');
        if (pid === saved.pluginId) {
          card = ch;
          break;
        }
      }
      if (card) {
        const cardControls = getPluginsHubFocusableControls(card);
        if (saved.action) {
          target = cardControls.find(
            (el) => ((el.dataset && el.dataset.pluginAction) || getAttr(el, 'data-plugin-action')) === saved.action
          ) || null;
        } else if (saved.settingKey) {
          target = cardControls.find(
            (el) => ((el.dataset && el.dataset.pluginSettingKey) || getAttr(el, 'data-plugin-setting-key')) === saved.settingKey
          ) || null;
        } else if (saved.isSummary) {
          target = cardControls.find((el) => String(el.tagName || '').toUpperCase() === 'SUMMARY') || null;
        }
        if (!target && cardControls.length > 0) {
          target = cardControls[0];
        }
      }
    }

    if (!target) {
      const allControls = getPluginsHubFocusableControls(listEl);
      if (allControls.length > 0) {
        const idx = saved.controlIndex >= 0 ? Math.min(saved.controlIndex, allControls.length - 1) : 0;
        target = allControls[idx];
      }
    }

    if (!target && typeof document !== 'undefined' && typeof document.getElementById === 'function') {
      const hubEl = document.getElementById('plugins-hub') || document.getElementById('plugins-section');
      if (hubEl && typeof hubEl.focus === 'function') {
        if (typeof hubEl.setAttribute === 'function' && (typeof hubEl.getAttribute !== 'function' || hubEl.getAttribute('tabindex') == null)) {
          hubEl.setAttribute('tabindex', '-1');
        }
        target = hubEl;
      }
    }

    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }

  async function reloadPluginAndRefreshHub(id, platform) {
    dismissedPluginNotices.delete(id);
    const res = await platform.pluginManager.reload(id, Date.now());
    updatePluginStatusPill();
    await refreshPluginsHub();
    announcePluginStatusUpdate(id, res, platform.pluginManager.getStatus());
    return res;
  }

  async function approveAndReloadPlugin(pluginId, sha256, requestedPermissions) {
    const id = String(pluginId);
    const perms = Array.isArray(requestedPermissions) ? requestedPermissions : [];
    if (typeof window.backend?.approvePlugin === 'function') {
      await window.backend.approvePlugin(id, String(sha256 || ''), perms);
    }
    const { platform } = await ensurePluginPlatform();
    return reloadPluginAndRefreshHub(id, platform);
  }

  async function resetAndReloadPlugin(pluginId) {
    const id = String(pluginId);
    const { platform } = await ensurePluginPlatform();
    if (typeof platform.pluginManager.resetBreaker === 'function') {
      platform.pluginManager.resetBreaker(id);
    }
    return reloadPluginAndRefreshHub(id, platform);
  }

  async function revokeAndUnloadPlugin(pluginId) {
    const id = String(pluginId);
    if (typeof window.backend?.revokePlugin === 'function') {
      await window.backend.revokePlugin(id);
    }
    const { platform } = await ensurePluginPlatform();
    if (typeof platform.pluginManager.setDevMode === 'function') {
      platform.pluginManager.setDevMode(id, false);
    }
    platform.pluginManager.unload(id);
    return reloadPluginAndRefreshHub(id, platform);
  }

  async function setPluginDevModeFlag(pluginId, enabled) {
    const id = String(pluginId);
    const next = Boolean(enabled);
    let ok = true;
    if (typeof window.backend?.setPluginDevMode === 'function') {
      ok = Boolean(await window.backend.setPluginDevMode(id, next));
    }
    if (ok && pluginPlatformState && pluginPlatformState.platform && pluginPlatformState.platform.pluginManager) {
      if (typeof pluginPlatformState.platform.pluginManager.setDevMode === 'function') {
        pluginPlatformState.platform.pluginManager.setDevMode(id, next);
      }
    }
    return ok;
  }

  function formatPluginErrorDetail(err) {
    if (!err) return '';
    if (typeof err === 'string') return err.trim();
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    try {
      return String(err).trim();
    } catch (_) {
      return '';
    }
  }

  function setPluginCardFeedback(feedbackEl, kind, message, options) {
    if (!feedbackEl) return;
    const text = message ? String(message) : '';
    if (!text) {
      feedbackEl.className = 'plugin-card-feedback hidden';
      feedbackEl.removeAttribute('role');
      feedbackEl.removeAttribute('aria-live');
      feedbackEl.textContent = '';
      return;
    }
    const canAnnounce = hasA11yAnnounce();
    const shouldAnnounce = !options || options.announce !== false;
    if (kind === 'error') {
      feedbackEl.className = 'plugin-card-feedback is-error';
      feedbackEl.setAttribute('role', 'alert');
      feedbackEl.setAttribute('aria-live', canAnnounce ? 'off' : 'assertive');
      feedbackEl.textContent = text;
      if (shouldAnnounce && canAnnounce) {
        announcePluginsHub(text, 'assertive');
      }
    } else {
      feedbackEl.className = 'plugin-card-feedback is-status';
      feedbackEl.setAttribute('role', 'status');
      feedbackEl.setAttribute('aria-live', canAnnounce ? 'off' : 'polite');
      feedbackEl.textContent = text;
      if (shouldAnnounce && canAnnounce) {
        announcePluginsHub(text, 'polite');
      }
    }
  }

  function setPluginsHubStatus(message, options) {
    const statusEl = typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('plugins-hub-status')
      : null;
    const text = message ? String(message) : '';
    const canAnnounce = hasA11yAnnounce();
    const shouldAnnounce = !options || options.announce !== false;
    if (statusEl) {
      if (!text) {
        statusEl.textContent = '';
        statusEl.classList.add('hidden');
      } else {
        statusEl.setAttribute('role', 'status');
        statusEl.setAttribute('aria-live', canAnnounce ? 'off' : 'polite');
        statusEl.textContent = text;
        statusEl.classList.remove('hidden');
      }
    }
    if (text && shouldAnnounce && canAnnounce) {
      announcePluginsHub(text, 'polite');
    }
  }

  function setPluginsHubError(message, options) {
    const errorEl = typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('plugins-hub-error')
      : null;
    const text = message ? String(message) : '';
    const canAnnounce = hasA11yAnnounce();
    const shouldAnnounce = !options || options.announce !== false;
    if (errorEl) {
      if (!text) {
        errorEl.textContent = '';
        errorEl.classList.add('hidden');
      } else {
        errorEl.setAttribute('role', 'alert');
        errorEl.setAttribute('aria-live', canAnnounce ? 'off' : 'assertive');
        errorEl.textContent = text;
        errorEl.classList.remove('hidden');
      }
    }
    if (text && shouldAnnounce && canAnnounce) {
      announcePluginsHub(text, 'assertive');
    }
  }

  function isPluginsSafeMode() {
    const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
    return !!(preloadExt && preloadExt.safeMode);
  }

  function syncPluginsHubToolbarState() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const openBtn = document.getElementById('btn-plugins-open-folder');
    const rescanBtn = document.getElementById('btn-plugins-rescan');
    if (openBtn) {
      const canOpenFolder = !!(typeof window.backend?.openPluginsFolder === 'function');
      openBtn.classList.toggle('hidden', !canOpenFolder);
      openBtn.disabled = !canOpenFolder;
      openBtn.setAttribute('aria-label', t('pluginBtnOpenFolder'));
    }
    if (rescanBtn) {
      const safeMode = isPluginsSafeMode();
      if (safeMode) {
        const notice = t('pluginRescanSafeMode');
        rescanBtn.disabled = true;
        rescanBtn.setAttribute('title', notice);
        rescanBtn.setAttribute('aria-label', t('pluginBtnRescan') + ': ' + notice);
      } else {
        if (rescanBtn.dataset.rescanning !== 'true') {
          rescanBtn.disabled = false;
        }
        rescanBtn.removeAttribute('title');
        rescanBtn.setAttribute('aria-label', t('pluginBtnRescan'));
      }
    }
  }

  async function openPluginsFolder() {
    setPluginsHubError('', { announce: false });
    try {
      if (!window.backend || typeof window.backend.openPluginsFolder !== 'function') {
        setPluginsHubError(t('pluginOpenFolderUnavailable'), { announce: true });
        return false;
      }
      await window.backend.openPluginsFolder();
      return true;
    } catch (err) {
      const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
      setPluginsHubError(t('pluginOpenFolderError', { detail }), { announce: true });
      console.warn('openPluginsFolder failed:', err);
      return false;
    }
  }

  async function rescanPlugins() {
    if (isPluginsSafeMode()) {
      setPluginsHubError('', { announce: false });
      setPluginsHubStatus(t('pluginRescanSafeMode'), { announce: true });
      return [];
    }
    setPluginsHubError('', { announce: false });
    try {
      const discovered = (typeof window.backend?.listPlugins === 'function')
        ? await window.backend.listPlugins()
        : [];
      const entries = Array.isArray(discovered) ? discovered : [];
      const validIds = [];
      for (let i = 0; i < entries.length; i += 1) {
        if (entries[i] && entries[i].id) {
          validIds.push(String(entries[i].id));
        }
      }
      const validSet = new Set(validIds);
      for (const id of Array.from(dismissedPluginNotices)) {
        if (!validSet.has(id)) {
          dismissedPluginNotices.delete(id);
        }
      }

      let statuses = [];
      if (pluginPlatformState || entries.length > 0) {
        const { platform } = await ensurePluginPlatform();
        if (typeof platform.pluginManager.prune === 'function') {
          platform.pluginManager.prune(validIds);
        }
        const existingStatuses = typeof platform.pluginManager.getStatus === 'function'
          ? platform.pluginManager.getStatus()
          : [];
        const existingById = new Map();
        for (let i = 0; i < existingStatuses.length; i += 1) {
          const item = existingStatuses[i];
          if (item && item.id) {
            existingById.set(String(item.id), item);
          }
        }
        const toLoad = [];
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (!entry || !entry.id) continue;
          const existing = existingById.get(String(entry.id));
          if (!existing || (existing.status !== 'active' && existing.status !== 'isolated')) {
            toLoad.push(entry);
          }
        }
        if (toLoad.length > 0 && typeof platform.pluginManager.loadAll === 'function') {
          await platform.pluginManager.loadAll(toLoad);
        }
        statuses = typeof platform.pluginManager.getStatus === 'function'
          ? platform.pluginManager.getStatus()
          : [];
      }

      updatePluginStatusPill(statuses);
      await refreshPluginsHub();
      const statusMsg = statuses.length > 0
        ? t('pluginRescanFound', { count: statuses.length })
        : t('pluginRescanNone');
      setPluginsHubStatus(statusMsg, { announce: true });
      return statuses;
    } catch (err) {
      const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
      setPluginsHubError(t('pluginRescanError', { detail }), { announce: true });
      console.warn('rescanPlugins failed:', err);
      return null;
    }
  }

  function bindPluginsHubToolbarOnce() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const openBtn = document.getElementById('btn-plugins-open-folder');
    const rescanBtn = document.getElementById('btn-plugins-rescan');
    syncPluginsHubToolbarState();

    if (openBtn && openBtn.dataset.pluginsToolbarBound !== 'true') {
      openBtn.dataset.pluginsToolbarBound = 'true';
      openBtn.addEventListener('click', async () => {
        const hadFocus = typeof document !== 'undefined' && document.activeElement === openBtn;
        openBtn.disabled = true;
        try {
          await openPluginsFolder();
        } finally {
          openBtn.disabled = false;
          if (hadFocus && isPluginsHubFocusLost() && typeof openBtn.focus === 'function') {
            openBtn.focus();
          }
        }
      });
    }

    if (rescanBtn && rescanBtn.dataset.pluginsToolbarBound !== 'true') {
      rescanBtn.dataset.pluginsToolbarBound = 'true';
      rescanBtn.addEventListener('click', async () => {
        const hadFocus = typeof document !== 'undefined' && document.activeElement === rescanBtn;
        rescanBtn.dataset.rescanning = 'true';
        rescanBtn.disabled = true;
        rescanBtn.textContent = t('pluginBtnRescanning');
        try {
          await rescanPlugins();
        } finally {
          rescanBtn.dataset.rescanning = 'false';
          rescanBtn.textContent = t('pluginBtnRescan');
          syncPluginsHubToolbarState();
          if (hadFocus && !rescanBtn.disabled && isPluginsHubFocusLost() && typeof rescanBtn.focus === 'function') {
            rescanBtn.focus();
          }
        }
      });
    }
  }

  async function refreshPluginsHub() {
    const listEl = document.getElementById('plugins-list');
    const emptyEl = document.getElementById('plugins-empty-state');
    const errorEl = document.getElementById('plugins-hub-error');
    const countEl = document.getElementById('plugins-count-badge');
    if (!listEl || !emptyEl) return;

    if (typeof bindPluginsHubToolbarOnce === 'function') {
      bindPluginsHubToolbarOnce();
    }

    const liveFocus = capturePluginsHubFocus(listEl);
    const pendingFocus = listEl.__pendingPluginsHubFocus || null;
    listEl.__pendingPluginsHubFocus = null;
    const savedFocus = liveFocus || (isPluginsHubFocusLost() ? pendingFocus : null);

    const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
    const hasPreloadPlugins = !!(preloadExt && !preloadExt.safeMode && (
      (Array.isArray(preloadExt.plugins) && preloadExt.plugins.length > 0) ||
      preloadExt.hasPlugins
    ));
    let statuses = [];
    let settingsByPlugin = new Map();
    let loadError = null;

    if (pluginPlatformState || hasPreloadPlugins) {
      try {
        if (!pluginPlatformState && typeof bootPluginsOnce === 'function') {
          await bootPluginsOnce();
        }
        if (pluginPlatformState || typeof bootPluginsOnce !== 'function') {
          const { platform } = await ensurePluginPlatform();
          statuses = platform.pluginManager.getStatus();
          if (platform.syki && platform.syki.ui && typeof platform.syki.ui.listRegisteredSettings === 'function') {
            const allSettings = platform.syki.ui.listRegisteredSettings();
            for (let i = 0; i < allSettings.length; i += 1) {
              settingsByPlugin.set(allSettings[i].pluginId, allSettings[i]);
            }
          }
        }
      } catch (err) {
        loadError = err;
        console.warn('refreshPluginsHub failed:', err);
      }
    }

    if (loadError) {
      if (countEl) countEl.textContent = '';
      emptyEl.classList.add('hidden');
      listEl.innerHTML = '';
      const detail = formatPluginErrorDetail(loadError) || t('pluginActionErrorGenericDetail');
      const errorMsg = t('pluginsHubLoadError', { detail });
      const canAnnounce = hasA11yAnnounce();
      if (errorEl) {
        errorEl.setAttribute('role', 'alert');
        errorEl.setAttribute('aria-live', canAnnounce ? 'off' : 'assertive');
        errorEl.textContent = errorMsg;
        errorEl.classList.remove('hidden');
      } else {
        const fallbackErr = document.createElement('div');
        fallbackErr.className = 'plugins-hub-error';
        fallbackErr.setAttribute('role', 'alert');
        fallbackErr.setAttribute('aria-live', canAnnounce ? 'off' : 'assertive');
        fallbackErr.textContent = errorMsg;
        listEl.appendChild(fallbackErr);
      }
      if (canAnnounce) {
        announcePluginsHub(errorMsg, 'assertive');
      }
      restorePluginsHubFocus(listEl, savedFocus);
      return;
    }

    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }

    updatePluginStatusPill(statuses);

    if (countEl) {
      countEl.textContent = statuses.length > 0 ? t('pluginsCountInstalled', { count: statuses.length }) : '';
    }
    emptyEl.classList.toggle('hidden', statuses.length > 0);
    listEl.innerHTML = '';
    if (statuses.length === 0) {
      restorePluginsHubFocus(listEl, savedFocus);
      return;
    }

    const orderRank = (st) => {
      if (st === 'pending_approval') return 0;
      if (st === 'active') return 1;
      if (st === 'isolated') return 2;
      return 3;
    };
    const sorted = statuses.slice().sort((a, b) => orderRank(a.status) - orderRank(b.status));

    for (let i = 0; i < sorted.length; i += 1) {
      const rec = sorted[i];
      const badge = pluginStatusBadgeMeta(rec.status);
      const pluginDisplayName = rec.name || rec.id;
      const safeId = String(rec.id || i).replace(/[^a-zA-Z0-9_-]/g, '-');
      const headingId = 'plugin-card-title-' + safeId + '-' + i;

      const card = document.createElement('article');
      card.className = 'plugin-card ' + badge.cls;
      card.dataset.pluginId = rec.id;
      card.dataset.pluginStatus = rec.status;
      card.setAttribute('aria-labelledby', headingId);

      const feedbackEl = document.createElement('div');
      feedbackEl.className = 'plugin-card-feedback hidden';
      feedbackEl.dataset.pluginFeedback = 'true';

      const header = document.createElement('div');
      header.className = 'plugin-card-header';
      const titleRow = document.createElement('div');
      titleRow.className = 'plugin-card-title-row';
      const nameEl = document.createElement('h4');
      nameEl.id = headingId;
      nameEl.className = 'plugin-card-name';
      nameEl.textContent = pluginDisplayName;
      const badgeEl = document.createElement('span');
      badgeEl.className = 'plugin-status-badge ' + badge.cls;
      badgeEl.textContent = badge.label;
      titleRow.appendChild(nameEl);
      titleRow.appendChild(badgeEl);
      header.appendChild(titleRow);
      card.appendChild(header);

      const appendPluginTechDetails = (targetCard) => {
        if (!rec.sha256) return;
        const details = document.createElement('details');
        details.className = 'plugin-tech-details';
        const summary = document.createElement('summary');
        const techDetailsLabel = t('pluginTechDetails');
        summary.textContent = techDetailsLabel;
        summary.setAttribute('aria-label', techDetailsLabel + ': ' + pluginDisplayName);
        const techBody = document.createElement('div');
        techBody.className = 'plugin-tech-body';
        techBody.textContent = 'sha256:' + rec.sha256;
        details.appendChild(summary);
        details.appendChild(techBody);
        targetCard.appendChild(details);
      };

      const createPluginRevokeButton = () => {
        const revokeBtn = document.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'btn-secondary';
        revokeBtn.dataset.pluginAction = 'revoke';
        const revokeLabel = t('pluginBtnRevoke');
        revokeBtn.textContent = revokeLabel;
        revokeBtn.setAttribute('aria-label', revokeLabel + ': ' + pluginDisplayName);
        revokeBtn.addEventListener('click', async () => {
          const hadFocus = typeof document !== 'undefined' && document.activeElement === revokeBtn;
          if (hadFocus) {
            listEl.__pendingPluginsHubFocus = capturePluginsHubFocus(listEl);
          }
          revokeBtn.disabled = true;
          setPluginCardFeedback(feedbackEl, '', '');
          try {
            await revokeAndUnloadPlugin(rec.id);
          } catch (err) {
            listEl.__pendingPluginsHubFocus = null;
            revokeBtn.disabled = false;
            if (hadFocus && isPluginsHubFocusLost() && typeof revokeBtn.focus === 'function') {
              revokeBtn.focus();
            }
            const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
            setPluginCardFeedback(feedbackEl, 'error', t('pluginActionErrorRevoke', { detail }));
            console.warn('revokeAndUnloadPlugin failed:', err);
          }
        });
        return revokeBtn;
      };

      if (rec.status === 'pending_approval') {
        const perms = Array.isArray(rec.requestedPermissions) ? rec.requestedPermissions : [];
        if (perms.length === 0) {
          const p = document.createElement('p');
          p.className = 'plugin-card-desc';
          p.textContent = t('pluginPermNone');
          card.appendChild(p);
        } else if (perms.length === 1) {
          const p = document.createElement('p');
          p.className = 'plugin-card-desc';
          p.textContent = formatPluginPermission(perms[0]);
          card.appendChild(p);
        } else {
          const ul = document.createElement('ul');
          ul.className = 'plugin-perm-list';
          for (let j = 0; j < perms.length; j += 1) {
            const li = document.createElement('li');
            li.textContent = formatPluginPermission(perms[j]);
            ul.appendChild(li);
          }
          card.appendChild(ul);
        }

        const details = document.createElement('details');
        details.className = 'plugin-tech-details';
        const summary = document.createElement('summary');
        const techDetailsLabel = t('pluginTechDetails');
        summary.textContent = techDetailsLabel;
        summary.setAttribute('aria-label', techDetailsLabel + ': ' + pluginDisplayName);
        const techBody = document.createElement('div');
        techBody.className = 'plugin-tech-body';
        if (rec.sha256) {
          const hashLine = document.createElement('div');
          hashLine.textContent = 'sha256:' + rec.sha256;
          techBody.appendChild(hashLine);
        }
        if (rec.policyReason) {
          const reasonLine = document.createElement('div');
          reasonLine.textContent = rec.policyReason;
          techBody.appendChild(reasonLine);
        }
        details.appendChild(summary);
        details.appendChild(techBody);
        card.appendChild(details);

        const actions = document.createElement('div');
        actions.className = 'plugin-card-actions';
        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'btn-secondary';
        dismissBtn.dataset.pluginAction = 'dismiss';
        const dismissLabel = t('pluginBtnDismiss');
        dismissBtn.textContent = dismissLabel;
        dismissBtn.setAttribute('aria-label', dismissLabel + ': ' + pluginDisplayName);

        const allowBtn = document.createElement('button');
        allowBtn.type = 'button';
        allowBtn.className = 'btn-primary';
        allowBtn.dataset.pluginAction = 'allow';
        const allowLabel = t('pluginBtnAllow');
        allowBtn.textContent = allowLabel;
        allowBtn.setAttribute('aria-label', allowLabel + ': ' + pluginDisplayName);

        const markCardDismissed = (announce) => {
          card.classList.add('is-dismissed');
          card.dataset.pluginDismissed = 'true';
          dismissBtn.disabled = true;
          const dismissedLabel = t('pluginBtnDismissed');
          dismissBtn.textContent = dismissedLabel;
          dismissBtn.setAttribute('aria-label', dismissedLabel + ': ' + pluginDisplayName);
          setPluginCardFeedback(feedbackEl, 'status', t('pluginNoticeDismissed'), { announce: announce !== false });
        };

        if (dismissedPluginNotices.has(rec.id)) {
          markCardDismissed(false);
        }

        dismissBtn.addEventListener('click', () => {
          const hadFocus = typeof document !== 'undefined' && document.activeElement === dismissBtn;
          dismissedPluginNotices.add(rec.id);
          updatePluginStatusPill();
          markCardDismissed(true);
          if (hadFocus && !allowBtn.disabled && typeof allowBtn.focus === 'function') {
            allowBtn.focus();
          }
        });

        allowBtn.addEventListener('click', async () => {
          const hadFocus = typeof document !== 'undefined' && document.activeElement === allowBtn;
          if (hadFocus) {
            listEl.__pendingPluginsHubFocus = capturePluginsHubFocus(listEl);
          }
          allowBtn.disabled = true;
          setPluginCardFeedback(feedbackEl, '', '');
          try {
            await approveAndReloadPlugin(rec.id, rec.sha256, rec.requestedPermissions);
          } catch (err) {
            listEl.__pendingPluginsHubFocus = null;
            allowBtn.disabled = false;
            if (hadFocus && isPluginsHubFocusLost() && typeof allowBtn.focus === 'function') {
              allowBtn.focus();
            }
            const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
            setPluginCardFeedback(feedbackEl, 'error', t('pluginActionErrorApprove', { detail }));
            console.warn('approveAndReloadPlugin failed:', err);
          }
        });
        actions.appendChild(dismissBtn);
        actions.appendChild(allowBtn);
        card.appendChild(actions);
      } else if (rec.status === 'active') {
        const grantedPerms = Array.isArray(rec.grantedPermissions) ? rec.grantedPermissions : [];
        if (grantedPerms.length === 0) {
          const noPermEl = document.createElement('p');
          noPermEl.className = 'plugin-card-desc';
          noPermEl.textContent = t('pluginPermNone');
          card.appendChild(noPermEl);
        } else {
          const permWrap = document.createElement('div');
          permWrap.className = 'plugin-perm-badges';
          permWrap.setAttribute('role', 'list');
          permWrap.setAttribute('aria-label', t('pluginGrantedPermsLabel') + ': ' + pluginDisplayName);
          for (let j = 0; j < grantedPerms.length; j += 1) {
            const permBadge = document.createElement('span');
            permBadge.className = 'plugin-perm-badge';
            permBadge.setAttribute('role', 'listitem');
            permBadge.textContent = formatPluginPermission(grantedPerms[j]);
            permWrap.appendChild(permBadge);
          }
          card.appendChild(permWrap);
        }

        const row = document.createElement('div');
        row.className = 'plugin-card-row';

        const regEntry = settingsByPlugin.get(rec.id);
        const fields = regEntry ? normalizePluginSettingFields(regEntry.schema, regEntry.values) : [];
        if (fields.length > 0) {
          const fieldsWrap = document.createElement('div');
          fieldsWrap.className = 'plugin-settings-fields';
          for (let j = 0; j < fields.length; j += 1) {
            const f = fields[j];
            const labelEl = document.createElement('label');
            labelEl.className = 'plugin-setting-field';
            const span = document.createElement('span');
            span.textContent = f.label;
            labelEl.appendChild(span);

            let inputEl;
            if (f.type === 'select' || (Array.isArray(f.options) && f.options.length > 0)) {
              inputEl = document.createElement('select');
              for (let k = 0; k < f.options.length; k += 1) {
                const opt = f.options[k];
                const optEl = document.createElement('option');
                if (opt && typeof opt === 'object') {
                  optEl.value = String(opt.value);
                  optEl.textContent = String(opt.label != null ? opt.label : opt.value);
                } else {
                  optEl.value = String(opt);
                  optEl.textContent = String(opt);
                }
                if (String(f.value) === optEl.value) optEl.selected = true;
                inputEl.appendChild(optEl);
              }
              inputEl.addEventListener('change', () => {
                if (pluginPlatformState && pluginPlatformState.platform && pluginPlatformState.platform.syki && pluginPlatformState.platform.syki.ui) {
                  pluginPlatformState.platform.syki.ui.updateRegisteredSetting(rec.id, f.key, inputEl.value);
                }
              });
            } else if (f.type === 'boolean' || f.type === 'checkbox') {
              inputEl = document.createElement('input');
              inputEl.type = 'checkbox';
              inputEl.checked = Boolean(f.value);
              inputEl.addEventListener('change', () => {
                if (pluginPlatformState && pluginPlatformState.platform && pluginPlatformState.platform.syki && pluginPlatformState.platform.syki.ui) {
                  pluginPlatformState.platform.syki.ui.updateRegisteredSetting(rec.id, f.key, Boolean(inputEl.checked));
                }
              });
            } else if (f.type === 'number') {
              inputEl = document.createElement('input');
              inputEl.type = 'number';
              inputEl.value = f.value == null ? '' : String(f.value);
              inputEl.addEventListener('change', () => {
                const num = Number(inputEl.value);
                if (!Number.isNaN(num) && pluginPlatformState && pluginPlatformState.platform && pluginPlatformState.platform.syki && pluginPlatformState.platform.syki.ui) {
                  pluginPlatformState.platform.syki.ui.updateRegisteredSetting(rec.id, f.key, num);
                }
              });
            } else {
              inputEl = document.createElement('input');
              inputEl.type = 'text';
              inputEl.value = f.value == null ? '' : String(f.value);
              inputEl.addEventListener('change', () => {
                if (pluginPlatformState && pluginPlatformState.platform && pluginPlatformState.platform.syki && pluginPlatformState.platform.syki.ui) {
                  pluginPlatformState.platform.syki.ui.updateRegisteredSetting(rec.id, f.key, inputEl.value);
                }
              });
            }
            inputEl.dataset.pluginSettingKey = f.key;
            labelEl.appendChild(inputEl);
            fieldsWrap.appendChild(labelEl);
          }
          row.appendChild(fieldsWrap);
        }

        const actions = document.createElement('div');
        actions.className = 'plugin-card-actions';

        const devHelpId = 'plugin-dev-help-' + safeId + '-' + i;
        const devTooltip = t('pluginDevModeTooltip');
        const devLabel = document.createElement('label');
        devLabel.className = 'plugin-dev-toggle';
        devLabel.setAttribute('title', devTooltip);
        const devInput = document.createElement('input');
        devInput.type = 'checkbox';
        devInput.checked = Boolean(rec.devMode);
        devInput.dataset.pluginAction = 'dev-mode';
        const devModeLabel = t('pluginDevMode');
        devInput.setAttribute('aria-label', devModeLabel + ': ' + pluginDisplayName);
        devInput.setAttribute('title', devTooltip);
        devInput.setAttribute('aria-describedby', devHelpId);
        devInput.addEventListener('change', async () => {
          const hadFocus = typeof document !== 'undefined' && document.activeElement === devInput;
          const desired = Boolean(devInput.checked);
          devInput.disabled = true;
          setPluginCardFeedback(feedbackEl, '', '');
          try {
            const ok = await setPluginDevModeFlag(rec.id, desired);
            if (!ok) {
              devInput.checked = !desired;
              setPluginCardFeedback(feedbackEl, 'error', t('pluginActionErrorDevMode', { detail: t('pluginActionErrorGenericDetail') }));
            }
          } catch (err) {
            devInput.checked = !desired;
            const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
            setPluginCardFeedback(feedbackEl, 'error', t('pluginActionErrorDevMode', { detail }));
            console.warn('setPluginDevModeFlag failed:', err);
          } finally {
            devInput.disabled = false;
            if (hadFocus && isPluginsHubFocusLost() && typeof devInput.focus === 'function') {
              devInput.focus();
            }
          }
        });
        const devText = document.createElement('span');
        devText.textContent = devModeLabel;
        devLabel.appendChild(devInput);
        devLabel.appendChild(devText);
        actions.appendChild(devLabel);
        actions.appendChild(createPluginRevokeButton());

        row.appendChild(actions);
        card.appendChild(row);

        const devHelpEl = document.createElement('p');
        devHelpEl.id = devHelpId;
        devHelpEl.className = 'plugin-dev-help';
        devHelpEl.textContent = t('pluginDevModeHelp');
        card.appendChild(devHelpEl);

        appendPluginTechDetails(card);
      } else if (rec.status === 'isolated') {
        const row = document.createElement('div');
        row.className = 'plugin-card-row';
        const desc = document.createElement('p');
        desc.className = 'plugin-card-desc';
        desc.textContent = t('pluginIsolatedHint');
        row.appendChild(desc);

        const actions = document.createElement('div');
        actions.className = 'plugin-card-actions';
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'btn-secondary';
        resetBtn.dataset.pluginAction = 'reset-reload';
        const resetLabel = t('pluginBtnResetReload');
        resetBtn.textContent = resetLabel;
        resetBtn.setAttribute('aria-label', resetLabel + ': ' + pluginDisplayName);
        resetBtn.addEventListener('click', async () => {
          const hadFocus = typeof document !== 'undefined' && document.activeElement === resetBtn;
          if (hadFocus) {
            listEl.__pendingPluginsHubFocus = capturePluginsHubFocus(listEl);
          }
          resetBtn.disabled = true;
          setPluginCardFeedback(feedbackEl, '', '');
          try {
            await resetAndReloadPlugin(rec.id);
          } catch (err) {
            listEl.__pendingPluginsHubFocus = null;
            resetBtn.disabled = false;
            if (hadFocus && isPluginsHubFocusLost() && typeof resetBtn.focus === 'function') {
              resetBtn.focus();
            }
            const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
            setPluginCardFeedback(feedbackEl, 'error', t('pluginActionErrorReset', { detail }));
            console.warn('resetAndReloadPlugin failed:', err);
          }
        });
        actions.appendChild(resetBtn);
        actions.appendChild(createPluginRevokeButton());

        row.appendChild(actions);
        card.appendChild(row);

        if (rec.lastError) {
          const errDesc = document.createElement('p');
          errDesc.className = 'plugin-isolated-error';
          errDesc.textContent = t('pluginIsolatedErrorLabel', { detail: rec.lastError });
          card.appendChild(errDesc);
        }

        appendPluginTechDetails(card);
      } else {
        if (rec.lastError || rec.policyReason) {
          const desc = document.createElement('p');
          desc.className = 'plugin-card-desc';
          desc.textContent = rec.lastError || rec.policyReason;
          card.appendChild(desc);
        }
        appendPluginTechDetails(card);
        if (rec.status === 'error' || rec.status === 'unloaded' || rec.status === 'blocked') {
          const actions = document.createElement('div');
          actions.className = 'plugin-card-actions';
          const reloadBtn = document.createElement('button');
          reloadBtn.type = 'button';
          reloadBtn.className = 'btn-secondary';
          reloadBtn.dataset.pluginAction = 'reload';
          const reloadLabel = t('pluginBtnReload');
          reloadBtn.textContent = reloadLabel;
          reloadBtn.setAttribute('aria-label', reloadLabel + ': ' + pluginDisplayName);
          reloadBtn.addEventListener('click', async () => {
            const hadFocus = typeof document !== 'undefined' && document.activeElement === reloadBtn;
            if (hadFocus) {
              listEl.__pendingPluginsHubFocus = capturePluginsHubFocus(listEl);
            }
            reloadBtn.disabled = true;
            setPluginCardFeedback(feedbackEl, '', '');
            try {
              const { platform } = await ensurePluginPlatform();
              const res = await platform.pluginManager.reload(rec.id, Date.now());
              updatePluginStatusPill();
              await refreshPluginsHub();
              announcePluginStatusUpdate(rec.id, res, platform.pluginManager.getStatus());
            } catch (err) {
              listEl.__pendingPluginsHubFocus = null;
              reloadBtn.disabled = false;
              if (hadFocus && isPluginsHubFocusLost() && typeof reloadBtn.focus === 'function') {
                reloadBtn.focus();
              }
              const detail = formatPluginErrorDetail(err) || t('pluginActionErrorGenericDetail');
              setPluginCardFeedback(feedbackEl, 'error', t('pluginActionErrorReload', { detail }));
              console.warn('plugin reload failed:', err);
            }
          });
          actions.appendChild(reloadBtn);
          card.appendChild(actions);
        }
      }

      card.appendChild(feedbackEl);
      listEl.appendChild(card);
    }

    restorePluginsHubFocus(listEl, savedFocus);
  }

  let pluginBootPromise = null;
  function hasPotentialPlugins() {
    const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
    if (!preloadExt || preloadExt.safeMode) return false;
    if (Array.isArray(preloadExt.plugins) && preloadExt.plugins.length > 0) return true;
    return !!preloadExt.hasPlugins;
  }

  function bootPluginsOnce() {
    if (pluginBootPromise) return pluginBootPromise;
    const preloadExt = window.__sykiPreload && window.__sykiPreload.ext;
    if (!preloadExt || preloadExt.safeMode) {
      return Promise.resolve([]);
    }
    pluginBootPromise = (async () => {
      let entries = (Array.isArray(preloadExt.plugins) && preloadExt.plugins.length > 0)
        ? preloadExt.plugins
        : null;
      if (!entries) {
        if (!preloadExt.hasPlugins || !window.backend || typeof window.backend.listPlugins !== 'function') {
          return [];
        }
        const discovered = await window.backend.listPlugins();
        entries = Array.isArray(discovered) ? discovered : [];
      }
      if (entries.length === 0) {
        return [];
      }
      const { platform } = await ensurePluginPlatform();
      const statuses = await platform.pluginManager.loadAll(entries);
      updatePluginStatusPill(statuses);
      if (document.getElementById('plugins-list')) {
        refreshPluginsHub();
      }
      return statuses;
    })().catch((err) => {
      pluginBootPromise = null;
      throw err;
    });
    return pluginBootPromise;
  }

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
    if (typeof window.ExtThemeSync?.syncQcThemeIfNeeded === 'function') {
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
  if (typeof window.FileAnchor?.init === 'function') {
    window.FileAnchor.init();
  }
  scheduleDeferredBootScripts();
})();
