// syki feature module: settings
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.settings = function init_settings(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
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

    if (btnNewTab) btnNewTab.title = titleWithKey(t('newTabTitle'), 'newTab');
    const pinEl = document.getElementById('btn-pin-tabs');
    if (pinEl) pinEl.title = t((typeof isTabsPinned !== 'undefined' && isTabsPinned) ? 'unpinTabsTitle' : 'pinTabsTitle');
    if (btnOpenFile) btnOpenFile.title = titleWithKey(t('openFileTitle'), 'openFile');
    if (btnOpenFolder) btnOpenFolder.title = titleWithKey(t('openFolderTitle'), 'openFolder');
    if (btnSaveFile) btnSaveFile.title = titleWithKey(t('saveFileTitle'), 'saveFile');
    if (btnFind) btnFind.title = titleWithKey(t('findTitle'), 'find');
    if (btnSearchScraps) btnSearchScraps.title = titleWithKey(t('searchScrapsTitle'), 'searchScraps');
    if (btnHeaderLLM) btnHeaderLLM.title = titleWithKey(t('llmTitle'), 'inlinePrompt');
    if (btnToggleSplit) btnToggleSplit.title = titleWithKey(t('splitViewTitle'), 'toggleSplit');
    if (btnTogglePreview) btnTogglePreview.title = formatTogglePreviewTitle();
    const quickCaptureBtnEl = document.getElementById('btn-quick-capture');
    if (quickCaptureBtnEl) quickCaptureBtnEl.title = titleWithKey(t('quickCaptureTitle'), 'quickCapture');
    if (btnVoiceInput) btnVoiceInput.title = titleWithKey(t('voiceInputTitle'), 'voiceInput');
    if (btnPreviewSide) btnPreviewSide.title = titleWithKey(t('previewToSideTitle'), 'previewToSide');
    if (btnAgentSide) btnAgentSide.title = titleWithFixedShortcut(t('agentPaneTitle'), 'Ctrl+Alt+T');
    if (btnZen) btnZen.title = titleWithKey(t('zenToggleTitle'), 'zenMode');
    if (btnFullscreen) btnFullscreen.title = titleWithKey(t('fullscreenTitle'), 'toggleFullscreen');

    // Platform-specific modifier formatting for localized placeholders, Find bar tooltips, and Task list button.
    const editorElForHint = document.getElementById('editor');
    if (editorElForHint) {
      const inlinePromptSc = formatShortcutForDisplay(getEffectiveShortcut('inlinePrompt') || 'Ctrl+L');
      editorElForHint.placeholder = t('editorPlaceholder').replace('Ctrl+L', inlinePromptSc);
    }
    const scrapsSearchInputEl = document.getElementById('scraps-search-input');
    if (scrapsSearchInputEl && scrapsSearchInputEl.placeholder !== t('scrapsSearchPlaceholderMeaning')) {
      scrapsSearchInputEl.placeholder = formatScrapsSearchPlaceholder();
    }
    const toggleReplaceBtnEl = document.getElementById('btn-toggle-replace');
    if (toggleReplaceBtnEl) toggleReplaceBtnEl.title = titleWithKey(t('tipToggleReplace'), 'replace');
    const findCaseBtnEl = document.getElementById('btn-find-case');
    if (findCaseBtnEl) findCaseBtnEl.title = titleWithFixedShortcut(t('tipMatchCase'), 'Alt+C');
    const findWordBtnEl = document.getElementById('btn-find-word');
    if (findWordBtnEl) findWordBtnEl.title = titleWithFixedShortcut(t('tipMatchWord'), 'Alt+W');
    const findRegexBtnEl = document.getElementById('btn-find-regex');
    if (findRegexBtnEl) findRegexBtnEl.title = titleWithFixedShortcut(t('tipRegex'), 'Alt+R');
    const statTasksBtnEl = document.getElementById('stat-tasks');
    if (statTasksBtnEl) statTasksBtnEl.title = titleWithFixedShortcut(t('taskListTitle'), 'Alt+T');

    if (window.A11y && typeof window.A11y.syncEditorExitHint === 'function') {
      window.A11y.syncEditorExitHint(document, formatShortcutForDisplay((config.shortcuts && config.shortcuts.focusChrome) || 'F6'));
    }
  }

  function stripShortcutFromLabel(text) {
    return (window.ChromeLayout && typeof window.ChromeLayout.stripShortcut === 'function')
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
    const sc = formatShortcutForDisplay(getEffectiveShortcut('searchScraps') || 'Ctrl+Shift+F');
    return t('scrapsSearchPlaceholder').replace('Ctrl+Shift+F', sc);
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

  function getMatchingShortcutsForGroup(group, filterTerms) {
    const groupTitle = t(group.titleKey);
    const groupTitleLower = groupTitle.toLowerCase();
    const groupMatches = filterTerms.length > 0 && filterTerms.every(term => groupTitleLower.includes(term));

    const visibleActions = group.actions.filter(act => {
      if (act.needsBackend && !(window.backend && window.backend[act.needsBackend])) return false;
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
  let ghostLastStatus = null;

  function formatGhostBytes(bytes) {
    const n = Number(bytes || 0);
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  async function applySykiGhostPreset(persistNow) {
    const enEl = document.getElementById('cfg-auto-enabled');
    const urlEl = document.getElementById('cfg-auto-base-url');
    const modEl = document.getElementById('cfg-auto-model');
    const keyEl = document.getElementById('cfg-auto-api-key');
    if (enEl) enEl.checked = true;
    if (urlEl) urlEl.value = 'syki-ghost://local';
    if (modEl) modEl.value = 'syki-ghost';
    if (keyEl) keyEl.value = '';
    if (persistNow) {
      if (!config.autocomplete) config.autocomplete = {};
      config.autocomplete.enabled = true;
      config.autocomplete.baseUrl = 'syki-ghost://local';
      config.autocomplete.model = 'syki-ghost';
      config.autocomplete.apiKey = '';
      config.autocomplete.delayMs = 350;
      config.autocomplete.maxTokens = 24;
    }
    return finalizeLocalPresetPersistence(persistNow, [
      'cfg-auto-enabled',
      'cfg-auto-base-url',
      'cfg-auto-model',
      'cfg-auto-api-key',
    ]);
  }

  async function refreshGhostLocalUi(opts) {
    const preserveStatus = !!(opts && opts.preserveStatus);
    const statusEl = document.getElementById('ghost-local-status');
    const installBtn = document.getElementById('btn-ghost-install');
    const useBtn = document.getElementById('btn-ghost-use');
    const cancelBtn = document.getElementById('btn-ghost-cancel');
    const removeBtn = document.getElementById('btn-ghost-remove');
    const progEl = document.getElementById('ghost-local-progress');
    if (!statusEl || !window.backend || !window.backend.getGhostStatus) return;
    try {
      const st = await window.backend.getGhostStatus();
      ghostLastStatus = st || null;
      const installed = !!(st && st.installed);
      const installing = ghostDownloading || !!(st && st.installing);
      const enEl = document.getElementById('cfg-auto-enabled');
      const urlEl = document.getElementById('cfg-auto-base-url');
      const modalEl = document.getElementById('settings-modal');
      const modalOpen = !!(modalEl && modalEl.classList && !modalEl.classList.contains('hidden'));
      const useForm = !!(enEl && urlEl && (modalOpen || String(urlEl.value || '').trim()));
      const autoEnabled = useForm ? !!enEl.checked : !!(config.autocomplete && config.autocomplete.enabled);
      const autoBaseUrl = useForm ? String(urlEl.value || '') : String((config.autocomplete && config.autocomplete.baseUrl) || '');
      const isActivePreset = !!(autoEnabled && autoBaseUrl.toLowerCase().startsWith('syki-ghost://'));
      syncLocalModelControlState(
        { installBtn, useBtn, cancelBtn, removeBtn, progEl },
        statusEl,
        {
          installed,
          installing,
          isActivePreset,
          preserveStatus,
          running: !!(st && st.running),
          port: st && st.port,
          standbyKey: 'ghostStandby',
          totalSize: (st && st.totalSize) || 212239997
        }
      );
    } catch (e) {
      ghostDownloading = false;
      if (installBtn) { installBtn.hidden = false; installBtn.disabled = false; }
      if (cancelBtn) cancelBtn.hidden = true;
      if (progEl) progEl.hidden = true;
      const formatted = renderLocalModelFeedbackError('ghost-local-feedback', e, () => refreshGhostLocalUi());
      statusEl.textContent = t('localStatusError', { err: formatted.message });
    }
  }

  async function startGhostInstall() {
    if (!window.backend || !window.backend.installGhostAsync || ghostDownloading) return;
    const statusEl = document.getElementById('ghost-local-status');
    const installBtn = document.getElementById('btn-ghost-install');
    const useBtn = document.getElementById('btn-ghost-use');
    const cancelBtn = document.getElementById('btn-ghost-cancel');
    const removeBtn = document.getElementById('btn-ghost-remove');
    const progEl = document.getElementById('ghost-local-progress');
    clearLocalModelFeedback('ghost-local-feedback');
    ghostInstallReqId = 'ghost_' + Date.now();
    ghostDownloading = true;
    if (installBtn) { installBtn.hidden = true; installBtn.disabled = true; }
    if (useBtn) useBtn.hidden = true;
    if (removeBtn) removeBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = false;
    if (progEl) { progEl.hidden = false; progEl.value = 0; }
    if (statusEl) statusEl.textContent = t('localDownloadPreparing');
    try {
      await window.backend.installGhostAsync(ghostInstallReqId);
    } catch (err) {
      ghostDownloading = false;
      ghostInstallReqId = '';
      if (progEl) { progEl.hidden = true; progEl.value = 0; }
      if (cancelBtn) cancelBtn.hidden = true;
      if (installBtn) { installBtn.hidden = false; installBtn.disabled = false; }
      const formatted = renderLocalModelFeedbackError(
        'ghost-local-feedback',
        err,
        () => startGhostInstall(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('localInstallFailed', { err: formatted.message });
    }
  }

  async function executeRemoveGhost() {
    if (!window.backend || !window.backend.removeGhost) return;
    const statusEl = document.getElementById('ghost-local-status');
    const removeBtn = document.getElementById('btn-ghost-remove');
    if (removeBtn) removeBtn.disabled = true;
    if (statusEl) statusEl.textContent = t('modelRemovingStatus');
    try {
      await window.backend.removeGhost();
      invalidateLocalAiCapabilitiesCache();
      clearLocalModelFeedback('ghost-local-feedback');
      showMessage(t('ghostRemoved'), 2500);
      await refreshGhostLocalUi();
    } catch (err) {
      const formatted = renderLocalModelFeedbackError(
        'ghost-local-feedback',
        err,
        () => executeRemoveGhost(),
        t('modelRetryBtn')
      );
      if (statusEl) statusEl.textContent = t('modelRemoveFailed', { err: formatted.message });
    } finally {
      if (removeBtn) removeBtn.disabled = false;
    }
  }

  window.__onGhostInstall = async function (reqId, stage, state, done, total, message) {
    if (ghostInstallReqId && reqId && reqId !== ghostInstallReqId) return;
    const statusEl = document.getElementById('ghost-local-status');
    const progEl = document.getElementById('ghost-local-progress');
    if (state === 'progress') {
      ghostDownloading = true;
      renderLocalInstallProgress(progEl, statusEl, stage, done, total);
      return;
    }
    ghostDownloading = false;
    ghostInstallReqId = '';
    if (progEl) { progEl.hidden = true; progEl.value = 0; }
    if (state === 'done') {
      clearLocalModelFeedback('ghost-local-feedback');
      const saved = await applySykiGhostPreset(true);
      if (saved) showMessage(t('ghostInstallDone'), 3500);
      await refreshGhostLocalUi();
    } else if (state === 'canceled') {
      clearLocalModelFeedback('ghost-local-feedback');
      if (statusEl) statusEl.textContent = t('localDownloadCanceled');
      await refreshGhostLocalUi({ preserveStatus: true });
    } else {
      const formatted = renderLocalModelFeedbackError(
        'ghost-local-feedback',
        message || 'unknown error',
        () => startGhostInstall(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('localInstallFailed', { err: formatted.message });
      await refreshGhostLocalUi({ preserveStatus: true });
    }
  };

  function bindGhostLocalButtons() {
    const installBtn = document.getElementById('btn-ghost-install');
    const useBtn = document.getElementById('btn-ghost-use');
    const cancelBtn = document.getElementById('btn-ghost-cancel');
    const removeBtn = document.getElementById('btn-ghost-remove');
    if (installBtn) {
      installBtn.onclick = () => { startGhostInstall(); };
    }
    if (useBtn) {
      useBtn.onclick = async () => {
        const applied = await applySykiGhostPreset(false);
        if (applied) showMessage(t('ghostSwitched'), 2500);
        await refreshGhostLocalUi();
      };
    }
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        try {
          if (window.backend && window.backend.cancelGhostInstall) {
            await window.backend.cancelGhostInstall();
          }
        } catch (err) {
          renderLocalModelFeedbackError('ghost-local-feedback', err);
        }
      };
    }
    if (removeBtn) {
      removeBtn.onclick = () => {
        if (!window.backend || !window.backend.removeGhost) return;
        const sizeLabel = formatGhostBytes((ghostLastStatus && ghostLastStatus.totalSize) || 212239997);
        const feedbackEl = document.getElementById('ghost-local-feedback');
        if (feedbackEl && window.ModelLifecycle && typeof window.ModelLifecycle.renderRemoveConfirm === 'function') {
          window.ModelLifecycle.renderRemoveConfirm(feedbackEl, {
            name: 'syki-ghost v4.7',
            sizeLabel: sizeLabel,
            t: t,
            returnFocusEl: removeBtn,
            fallbackFocusEl: [installBtn, useBtn],
            onConfirm: () => executeRemoveGhost()
          });
        }
      };
    }
  }

  let decisionInstallReqId = '';
  let decisionDownloading = false;

  async function applySykiDecisionPreset(persistNow) {
    const routerEl = document.getElementById('cfg-action-intent-router');
    const urlEl = document.getElementById('cfg-action-base-url');
    const modEl = document.getElementById('cfg-action-model');
    const keyEl = document.getElementById('cfg-action-api-key');
    if (routerEl) routerEl.checked = true;
    if (urlEl) urlEl.value = 'syki-decision://local';
    if (modEl) modEl.value = 'syki-decision-v2';
    if (keyEl) keyEl.value = '';
    if (persistNow) {
      if (!config.action) config.action = {};
      config.action.intentRouter = true;
      config.action.baseUrl = 'syki-decision://local';
      config.action.model = 'syki-decision-v2';
      config.action.apiKey = '';
    }
    return finalizeLocalPresetPersistence(persistNow, [
      'cfg-action-intent-router',
      'cfg-action-base-url',
      'cfg-action-model',
      'cfg-action-api-key',
    ]);
  }

  let decisionLastStatus = null;

  async function finalizeLocalPresetPersistence(persistNow, controlIds) {
    if (persistNow) {
      const saved = await savePersistentConfig();
      if (saved && typeof ensureSettingsModal === 'function') {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.syncBaselineControls === 'function') {
          ctrl.syncBaselineControls(controlIds);
        }
      }
      if (typeof refreshStatusAI === 'function') refreshStatusAI();
      return saved;
    }
    if (typeof ensureSettingsModal === 'function') {
      const ctrl = ensureSettingsModal();
      if (ctrl && typeof ctrl.updateDirtyUi === 'function') ctrl.updateDirtyUi();
    }
    if (window.SettingsCompact && typeof window.SettingsCompact.refreshBadges === 'function') {
      window.SettingsCompact.refreshBadges(document);
    }
    return true;
  }

  function syncLocalModelControlState(controls, statusEl, state) {
    const { installBtn, useBtn, cancelBtn, removeBtn, progEl } = controls;
    const { installed, installing, isActivePreset, preserveStatus, running, port, standbyKey, totalSize } = state;
    if (installBtn) {
      installBtn.hidden = installed || installing;
      installBtn.disabled = false;
    }
    if (useBtn) useBtn.hidden = !installed || installing || isActivePreset;
    if (cancelBtn) cancelBtn.hidden = !installing;
    if (removeBtn) {
      removeBtn.hidden = !installed || installing;
      removeBtn.disabled = false;
    }
    if (progEl) progEl.hidden = !installing;
    if (!installing && !preserveStatus) {
      if (installed) {
        const runText = running ? t('localRunningPort', { port }) : t(standbyKey);
        statusEl.textContent = isActivePreset
          ? t('localInstalledActive', { state: runText })
          : t('localInstalledInactive', { state: runText });
      } else {
        statusEl.textContent = t('localNotInstalled', { size: formatGhostBytes(totalSize) });
      }
    }
  }

  function renderLocalInstallProgress(progEl, statusEl, stage, done, total) {
    const pct = total > 0 ? Math.min(100, Math.round((done * 100) / total)) : 0;
    if (progEl) { progEl.hidden = false; progEl.value = pct; }
    if (statusEl) {
      const label = stage === 'runtime' ? t('localStageRuntime') : t('localStageModel');
      statusEl.textContent = `${label} (${pct}% — ${formatGhostBytes(done)} / ${formatGhostBytes(total)})`;
    }
  }

  const LOCAL_MODEL_FEEDBACK_CONTROLS = {
    'ghost-local-feedback': ['btn-ghost-cancel', 'btn-ghost-install', 'btn-ghost-use', 'btn-ghost-remove'],
    'decision-local-feedback': ['btn-decision-cancel', 'btn-decision-install', 'btn-decision-use', 'btn-decision-remove'],
    'lite-local-feedback': ['btn-lite-cancel', 'btn-lite-install', 'btn-lite-remove'],
    'diagram-local-feedback': ['btn-diagram-cancel', 'btn-diagram-install', 'btn-diagram-remove'],
    'pii-filter-feedback': ['btn-pii-filter-cancel', 'btn-pii-filter-install', 'btn-pii-filter-remove']
  };

  function resolveLocalModelFallbackFocus(feedbackId) {
    const ids = LOCAL_MODEL_FEEDBACK_CONTROLS[feedbackId] || [];
    return ids.map((id) => document.getElementById(id)).filter(Boolean);
  }

  function renderLocalModelFeedbackError(feedbackId, err, onRetry, retryLabel) {
    const el = document.getElementById(feedbackId);
    const formatted = formatStructuredBackendError(err);
    if (el && window.ModelLifecycle && typeof window.ModelLifecycle.renderInlineError === 'function') {
      window.ModelLifecycle.renderInlineError(el, {
        message: formatted.message,
        detail: formatted.detail,
        onRetry: onRetry,
        retryLabel: retryLabel,
        fallbackFocusEl: () => resolveLocalModelFallbackFocus(feedbackId),
        t: t
      });
    }
    return formatted;
  }

  function clearLocalModelFeedback(feedbackId) {
    const el = document.getElementById(feedbackId);
    if (!el) return;
    if (window.ModelLifecycle && typeof window.ModelLifecycle.clearContainer === 'function') {
      window.ModelLifecycle.clearContainer(el);
    } else {
      el.textContent = '';
      el.classList.add('hidden');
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
      decisionLastStatus = st || null;
      const installed = !!(st && st.installed);
      const installing = decisionDownloading || !!(st && st.installing);
      const urlEl = document.getElementById('cfg-action-base-url');
      const modEl = document.getElementById('cfg-action-model');
      const modalEl = document.getElementById('settings-modal');
      const modalOpen = !!(modalEl && modalEl.classList && !modalEl.classList.contains('hidden'));
      const useForm = !!(urlEl && modEl && (modalOpen || String(urlEl.value || '').trim() || String(modEl.value || '').trim()));
      const actionBaseUrl = useForm ? String(urlEl.value || '') : String((config.action && config.action.baseUrl) || '');
      const actionModel = useForm ? String(modEl.value || '') : String((config.action && config.action.model) || '');
      const isActivePreset = !!(actionBaseUrl.toLowerCase().startsWith('syki-decision://') ||
        actionModel.toLowerCase().startsWith('syki-decision'));
      syncLocalModelControlState(
        { installBtn, useBtn, cancelBtn, removeBtn, progEl },
        statusEl,
        {
          installed,
          installing,
          isActivePreset,
          preserveStatus: false,
          running: !!(st && st.running),
          port: st && st.port,
          standbyKey: 'decisionStandby',
          totalSize: (st && st.totalSize) || 62070592
        }
      );
    } catch (e) {
      decisionDownloading = false;
      if (installBtn) { installBtn.hidden = false; installBtn.disabled = false; }
      if (cancelBtn) cancelBtn.hidden = true;
      if (progEl) progEl.hidden = true;
      const formatted = renderLocalModelFeedbackError('decision-local-feedback', e, () => refreshDecisionLocalUi());
      statusEl.textContent = t('localStatusError', { err: formatted.message });
    }
  }

  async function startDecisionInstall() {
    if (!window.backend || !window.backend.installDecisionAsync || decisionDownloading) return;
    const statusEl = document.getElementById('decision-local-status');
    const installBtn = document.getElementById('btn-decision-install');
    const cancelBtn = document.getElementById('btn-decision-cancel');
    const removeBtn = document.getElementById('btn-decision-remove');
    const progEl = document.getElementById('decision-local-progress');
    clearLocalModelFeedback('decision-local-feedback');
    decisionInstallReqId = 'decision_' + Date.now();
    decisionDownloading = true;
    if (installBtn) { installBtn.hidden = true; installBtn.disabled = true; }
    if (removeBtn) removeBtn.hidden = true;
    if (cancelBtn) cancelBtn.hidden = false;
    if (progEl) { progEl.hidden = false; progEl.value = 0; }
    if (statusEl) statusEl.textContent = t('localDownloadPreparing');
    try {
      await window.backend.installDecisionAsync(decisionInstallReqId);
    } catch (err) {
      decisionDownloading = false;
      decisionInstallReqId = '';
      if (progEl) progEl.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      if (installBtn) { installBtn.hidden = false; installBtn.disabled = false; }
      const formatted = renderLocalModelFeedbackError(
        'decision-local-feedback',
        err,
        () => startDecisionInstall(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('localInstallFailed', { err: formatted.message });
    }
  }

  async function executeRemoveDecision() {
    if (!window.backend || !window.backend.removeDecision) return;
    const statusEl = document.getElementById('decision-local-status');
    const removeBtn = document.getElementById('btn-decision-remove');
    if (removeBtn) removeBtn.disabled = true;
    if (statusEl) statusEl.textContent = t('modelRemovingStatus');
    try {
      await window.backend.removeDecision();
      invalidateLocalAiCapabilitiesCache();
      clearLocalModelFeedback('decision-local-feedback');
      showMessage(t('decisionRemoved'), 2500);
      await refreshDecisionLocalUi();
    } catch (err) {
      const formatted = renderLocalModelFeedbackError(
        'decision-local-feedback',
        err,
        () => executeRemoveDecision(),
        t('modelRetryBtn')
      );
      if (statusEl) statusEl.textContent = t('modelRemoveFailed', { err: formatted.message });
    } finally {
      if (removeBtn) removeBtn.disabled = false;
    }
  }

  window.__onDecisionInstall = async function (reqId, stage, state, done, total, message) {
    if (decisionInstallReqId && reqId && reqId !== decisionInstallReqId) return;
    const statusEl = document.getElementById('decision-local-status');
    const progEl = document.getElementById('decision-local-progress');
    if (state === 'progress') {
      decisionDownloading = true;
      renderLocalInstallProgress(progEl, statusEl, stage, done, total);
      return;
    }
    decisionDownloading = false;
    decisionInstallReqId = '';
    if (progEl) progEl.hidden = true;
    if (state === 'done') {
      clearLocalModelFeedback('decision-local-feedback');
      const saved = await applySykiDecisionPreset(true);
      if (saved) showMessage(t('decisionInstallDone'), 3500);
      await refreshDecisionLocalUi();
    } else if (state === 'canceled') {
      clearLocalModelFeedback('decision-local-feedback');
      if (statusEl) statusEl.textContent = t('localDownloadCanceled');
      refreshDecisionLocalUi();
    } else {
      const formatted = renderLocalModelFeedbackError(
        'decision-local-feedback',
        message || 'unknown error',
        () => startDecisionInstall(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('localInstallFailed', { err: formatted.message });
      refreshDecisionLocalUi();
    }
  };

  function bindDecisionLocalButtons() {
    const installBtn = document.getElementById('btn-decision-install');
    const useBtn = document.getElementById('btn-decision-use');
    const cancelBtn = document.getElementById('btn-decision-cancel');
    const removeBtn = document.getElementById('btn-decision-remove');
    if (installBtn) {
      installBtn.onclick = () => { startDecisionInstall(); };
    }
    if (useBtn) {
      useBtn.onclick = async () => {
        const applied = await applySykiDecisionPreset(false);
        if (applied) showMessage(t('decisionSwitched'), 2500);
        await refreshDecisionLocalUi();
      };
    }
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        try {
          if (window.backend && window.backend.cancelDecisionInstall) {
            await window.backend.cancelDecisionInstall();
          }
        } catch (err) {
          renderLocalModelFeedbackError('decision-local-feedback', err);
        }
      };
    }
    if (removeBtn) {
      removeBtn.onclick = () => {
        if (!window.backend || !window.backend.removeDecision) return;
        const sizeLabel = formatGhostBytes((decisionLastStatus && decisionLastStatus.totalSize) || 171861606);
        const feedbackEl = document.getElementById('decision-local-feedback');
        if (feedbackEl && window.ModelLifecycle && typeof window.ModelLifecycle.renderRemoveConfirm === 'function') {
          window.ModelLifecycle.renderRemoveConfirm(feedbackEl, {
            name: 'syki-decision v2',
            sizeLabel: sizeLabel,
            t: t,
            returnFocusEl: removeBtn,
            fallbackFocusEl: [installBtn, useBtn],
            onConfirm: () => executeRemoveDecision()
          });
        }
      };
    }
  }

  async function checkDiagramModelInstalled() {
    if (!window.backend || !window.backend.getLiteStatus) {
      if (diagramModelInstalled === null) diagramModelInstalled = false;
      return diagramModelInstalled === true;
    }
    try {
      const st = await window.backend.getLiteStatus();
      diagramModelInstalled = Boolean(st && st.diagramInstalled && st.runtimeInstalled);
      return diagramModelInstalled;
    } catch (_) {
      return diagramModelInstalled === true;
    }
  }

  async function refreshLiteLocalUi() {
    const box = document.getElementById('syki-lite-local-box');
    const urlEl = document.getElementById('cfg-base-url');
    const selEl = document.getElementById('cfg-text-provider');
    const statusEl = document.getElementById('lite-local-status');
    const installBtn = document.getElementById('btn-lite-install');
    const cancelBtn = document.getElementById('btn-lite-cancel');
    const removeBtn = document.getElementById('btn-lite-remove');
    if (!box) return;
    const isLite = (selEl && selEl.value === 'syki-lite') || (urlEl && urlEl.value.trim().toLowerCase().startsWith('syki-lite://'));
    box.classList.toggle('hidden', !isLite);
    if (!isLite) return;
    if (installBtn) installBtn.disabled = liteDownloading;
    if (btnAiChoiceLite) btnAiChoiceLite.disabled = liteDownloading;
    if (cancelBtn) cancelBtn.classList.toggle('hidden', !liteDownloading);
    if (liteDownloading && removeBtn) removeBtn.classList.add('hidden');
    if (!window.backend || !window.backend.getLiteStatus) {
      if (removeBtn) removeBtn.classList.add('hidden');
      return;
    }
    try {
      const st = await window.backend.getLiteStatus();
      if (!liteDownloading && statusEl && st) {
        const anyLiteModelInstalled = Boolean(st.v5Installed || st.v4Installed || st.v3Installed);
        const readyOffline = Boolean(st.runtimeInstalled && anyLiteModelInstalled);
        liteModelInstalled = anyLiteModelInstalled;
        statusEl.classList.toggle('is-installed', readyOffline);
        statusEl.textContent = t(readyOffline ? 'liteStatusInstalled' : 'liteStatusMissing');
        if (removeBtn) removeBtn.classList.toggle('hidden', !anyLiteModelInstalled || liteDownloading);
      }
    } catch (err) {
      liteDownloading = false;
      liteDownloadPct = 0;
      if (installBtn) installBtn.disabled = false;
      if (btnAiChoiceLite) btnAiChoiceLite.disabled = false;
      if (cancelBtn) cancelBtn.classList.add('hidden');
      if (removeBtn) removeBtn.classList.add('hidden');
      if (statusEl) statusEl.classList.remove('is-installed');
      refreshStatusAI();
      const formatted = renderLocalModelFeedbackError('lite-local-feedback', err, () => refreshLiteLocalUi());
      if (statusEl) statusEl.textContent = t('modelStatusFailed', { err: formatted.message });
    }
  }

  async function startLiteInstallFromSettings() {
    if (!window.backend || !window.backend.installLiteAsync || liteDownloading) return;
    const modelEl = document.getElementById('cfg-model');
    const keyEl = document.getElementById('cfg-api-key');
    const statusEl = document.getElementById('lite-local-status');
    const installBtn = document.getElementById('btn-lite-install');
    const cancelBtn = document.getElementById('btn-lite-cancel');
    const removeBtn = document.getElementById('btn-lite-remove');
    const model = (modelEl && modelEl.value.trim()) || 'syki-lite-v5';
    const hfToken = (keyEl && keyEl.value.trim()) || '';
    clearLocalModelFeedback('lite-local-feedback');
    liteInstallReqId = 'lite_' + Date.now();
    liteDownloading = true;
    liteDownloadPct = 0;
    if (installBtn) installBtn.disabled = true;
    if (btnAiChoiceLite) btnAiChoiceLite.disabled = true;
    if (cancelBtn) cancelBtn.classList.remove('hidden');
    if (removeBtn) removeBtn.classList.add('hidden');
    if (statusEl) {
      statusEl.classList.remove('is-installed');
      statusEl.textContent = t('aiChoiceLitePreparing', { model });
    }
    refreshStatusAI();
    if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
    try {
      await window.backend.installLiteAsync(liteInstallReqId, model, hfToken);
    } catch (err) {
      liteDownloading = false;
      liteDownloadPct = 0;
      liteInstallReqId = '';
      if (installBtn) installBtn.disabled = false;
      if (btnAiChoiceLite) btnAiChoiceLite.disabled = false;
      if (cancelBtn) cancelBtn.classList.add('hidden');
      if (removeBtn) removeBtn.classList.toggle('hidden', !liteModelInstalled);
      refreshStatusAI();
      if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
      const formatted = renderLocalModelFeedbackError(
        'lite-local-feedback',
        err,
        () => startLiteInstallFromSettings(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('modelInstallFailed', { err: formatted.message });
    }
  }

  window.__onLiteInstall = function (reqId, stage, state, done, total, message) {
    const reqStr = String(reqId || '');
    const isDiagramReq = reqStr.startsWith('diagram_') || (!reqStr && diagramDownloading && !liteDownloading);
    if (isDiagramReq) {
      if (diagramInstallReqId && reqStr && reqStr !== diagramInstallReqId) return;
      const statusEl = document.getElementById('diagram-local-status');
      const feedbackId = 'diagram-local-feedback';
      const updateInline = diagramInstallFromAskBar || (isAskBarOpen() && Boolean(currentInlinePromptContext && currentInlinePromptContext.diagramMode));
      if (state === 'progress') {
        const pct = total > 0 ? Math.min(99, Math.floor((done / total) * 100)) : 0;
        diagramDownloadPct = pct;
        const mb = Math.round((done || 0) / (1024 * 1024));
        const progressText = t('sykiDiagramInstallProgress', { pct, mb });
        if (statusEl) statusEl.textContent = progressText;
        if (updateInline) {
          if (inlinePromptDiagramSetup) inlinePromptDiagramSetup.classList.remove('hidden');
          setInlineDiagramInstallUi({ active: true, pct, statusText: progressText });
        }
        refreshStatusAI();
        return;
      }
      diagramDownloading = false;
      diagramDownloadPct = 0;
      diagramInstallReqId = '';
      const fromAskBar = diagramInstallFromAskBar;
      diagramInstallFromAskBar = false;
      refreshStatusAI();
      if (state === 'completed') {
        diagramModelInstalled = true;
        clearLocalModelFeedback(feedbackId);
        if (statusEl) statusEl.textContent = t('sykiDiagramStatusInstalled');
        invalidateLocalAiCapabilitiesCache();
        setInlineDiagramInstallUi({ active: false, statusText: '' });
        syncInlinePromptDiagramState();
        showMessage(t('sykiDiagramInstallDone'), 3000);
        if (fromAskBar && isAskBarOpen() && inlinePromptInput) inlinePromptInput.focus();
      } else if (state === 'canceled') {
        clearLocalModelFeedback(feedbackId);
        if (statusEl) statusEl.textContent = t('sykiDiagramInstallCanceled');
        if (updateInline) {
          setInlineDiagramInstallUi({ active: false, statusText: t('sykiDiagramInstallCanceled') });
        }
        syncInlinePromptDiagramState();
      } else {
        const formatted = renderLocalModelFeedbackError(
          feedbackId,
          message || 'unknown error',
          () => startDiagramInstallFromSettings(),
          t('modelRetryInstallBtn')
        );
        if (statusEl) statusEl.textContent = t('modelInstallFailed', { err: formatted.message });
        if (updateInline) {
          setInlineDiagramInstallUi({ active: false, statusText: t('modelInstallFailed', { err: formatted.message }) });
        }
        syncInlinePromptDiagramState();
      }
      refreshDiagramLocalUi();
      return;
    }

    if (liteInstallReqId && reqStr && reqStr !== liteInstallReqId) return;
    const statusEl = document.getElementById('lite-local-status');
    const feedbackId = 'lite-local-feedback';
    const updateInline = liteInstallFromAskBar || isAskBarOpen();
    if (state === 'progress') {
      const pct = total > 0 ? Math.min(99, Math.floor((done / total) * 100)) : 0;
      liteDownloadPct = pct;
      const mb = Math.round((done || 0) / (1024 * 1024));
      if (statusEl) statusEl.textContent = t('liteDownloadProgress', { stage: message || stage || '', pct, mb });
      if (updateInline) {
        setInlinePromptChoiceState(true);
        setInlineLiteInstallUi({ active: true, pct, statusText: t('aiChoiceLiteProgress', { stage: message || stage || 'model', pct, mb }) });
      }
      refreshStatusAI();
      return;
    }
    liteDownloading = false;
    liteDownloadPct = 0;
    liteInstallReqId = '';
    const fromAskBar = liteInstallFromAskBar;
    liteInstallFromAskBar = false;
    if (btnAiChoiceLite) btnAiChoiceLite.disabled = false;
    if (state === 'completed') {
      clearLocalModelFeedback(feedbackId);
      if (statusEl) statusEl.textContent = t('liteDownloadCompleted', { name: message || 'syki-lite' });
      if (fromAskBar) {
        commitSykiLiteConfig();
      }
      invalidateLocalAiCapabilitiesCache();
      refreshStatusAI();
      updateAskDestination(true);
      setInlineLiteInstallUi({ active: false, statusText: '' });
      setInlinePromptChoiceState(false);
      if (btnInlinePromptSend) btnInlinePromptSend.disabled = !isLlmConfigured(false);
      syncInlinePromptDiagramState();
      showMessage(t('aiChoiceLiteDone'), 3000);
      if (fromAskBar && isAskBarOpen() && inlinePromptInput) inlinePromptInput.focus();
    } else if (state === 'canceled') {
      clearLocalModelFeedback(feedbackId);
      if (statusEl) statusEl.textContent = t('localDownloadCanceled');
      if (!isDiagramReq) {
        refreshStatusAI();
        if (updateInline) {
          setInlinePromptChoiceState(true);
          setInlineLiteInstallUi({ active: false, statusText: t('aiChoiceLiteCanceled') });
          if (btnInlinePromptSend) btnInlinePromptSend.disabled = !isLlmConfigured(false);
        }
      }
    } else {
      const formatted = renderLocalModelFeedbackError(
        feedbackId,
        message || 'unknown error',
        () => startLiteInstallFromSettings(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('modelInstallFailed', { err: formatted.message });
      if (!isDiagramReq) {
        refreshStatusAI();
        if (updateInline) {
          setInlinePromptChoiceState(true);
          setInlineLiteInstallUi({ active: false, statusText: t('aiChoiceLiteFailed', { err: formatted.message }) });
          if (btnInlinePromptSend) btnInlinePromptSend.disabled = !isLlmConfigured(false);
        }
      }
    }
    refreshLiteLocalUi();
    if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
  };

  function syncInlineDiagramToggleUi() {
    if (!btnInlineDiagramMode) return;
    const ctx = currentInlinePromptContext;
    const hideChip = !ctx || ctx.mode === 'rewrite' || Boolean(ctx.onSubmit);
    const enabled = !hideChip && Boolean(ctx && ctx.diagramMode);
    btnInlineDiagramMode.classList.toggle('hidden', hideChip);
    btnInlineDiagramMode.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btnInlineDiagramMode.classList.toggle('active', enabled);
  }

  function syncInlinePromptDiagramState() {
    syncInlineDiagramToggleUi();
    const ctx = currentInlinePromptContext;
    if (!ctx) {
      if (inlinePromptDiagramScope) inlinePromptDiagramScope.classList.add('hidden');
      if (inlinePromptDiagramSetup) inlinePromptDiagramSetup.classList.add('hidden');
      return;
    }
    const isRewrite = ctx.mode === 'rewrite';
    const isCollectOnly = Boolean(ctx.onSubmit);
    const diagramActive = !isRewrite && !isCollectOnly && Boolean(ctx.diagramMode);
    const llmReady = isLlmConfigured(false);

    if (inlinePromptDiagramScope) {
      inlinePromptDiagramScope.classList.toggle('hidden', !diagramActive);
    }

    if (diagramActive) {
      if (inlinePromptInput) {
        inlinePromptInput.placeholder = t('sykiDiagramPromptPlaceholder');
      }
      setInlinePromptSetupState(false);
      setInlinePromptChoiceState(false);
      const diagramReady = diagramModelInstalled === true && !diagramDownloading;
      if (inlinePromptDiagramSetup) {
        inlinePromptDiagramSetup.classList.toggle('hidden', diagramReady);
      }
      if (!diagramReady) {
        if (diagramDownloading) {
          setInlineDiagramInstallUi({ active: true });
        } else {
          setInlineDiagramInstallUi({ active: false });
        }
      }
      if (btnInlinePromptSend) btnInlinePromptSend.disabled = !diagramReady;
      updateAskDestination(diagramReady);
      return;
    }

    if (inlinePromptDiagramSetup) inlinePromptDiagramSetup.classList.add('hidden');
    if (inlinePromptInput) {
      inlinePromptInput.placeholder = t(isRewrite ? 'rewritePlaceholder' : (ctx.recordInstruction ? 'askPlaceholderRecord' : 'inlinePromptPlaceholder'));
    }
    const showChoice = (!llmReady && aiChoiceNeeded()) || liteDownloading;
    setInlinePromptSetupState(!llmReady && !showChoice);
    setInlinePromptChoiceState(showChoice);
    if (btnInlinePromptSend) btnInlinePromptSend.disabled = !llmReady || liteDownloading;
    updateAskDestination(llmReady && !isCollectOnly);
  }

  function bindInlineDiagramListeners() {
  if (btnInlineDiagramMode) {
    btnInlineDiagramMode.addEventListener('click', async () => {
      const ctx = currentInlinePromptContext;
      if (!ctx || ctx.mode === 'rewrite' || ctx.onSubmit) return;
      ctx.diagramMode = !ctx.diagramMode;
      if (!ctx.diagramMode) {
        setInlineDiagramInstallUi({ active: false, statusText: '' });
      }
      syncInlinePromptDiagramState();
      showMessage(t(ctx.diagramMode ? 'sykiDiagramModeOnToast' : 'sykiDiagramModeOffToast'), 2500);
      if (ctx.diagramMode) {
        await checkDiagramModelInstalled();
        if (currentInlinePromptContext === ctx && ctx.diagramMode) {
          syncInlinePromptDiagramState();
          if (diagramModelInstalled === false && !diagramDownloading &&
              typeof window !== 'undefined' && window.A11y && typeof window.A11y.announce === 'function') {
            window.A11y.announce(t('sykiDiagramInlineSetupText'), 'polite');
          }
        }
      }
    });
  }
  if (btnInlineDiagramInstall) {
    btnInlineDiagramInstall.onclick = () => { startDiagramInstallFromAskBar(); };
  }
  if (btnInlineDiagramDismiss) {
    btnInlineDiagramDismiss.onclick = () => {
      if (currentInlinePromptContext) currentInlinePromptContext.diagramMode = false;
      setInlineDiagramInstallUi({ active: false, statusText: '' });
      syncInlinePromptDiagramState();
      if (inlinePromptInput) inlinePromptInput.focus();
    };
  }
  if (btnInlineDiagramCancel) {
    btnInlineDiagramCancel.onclick = async () => {
      if (window.backend && window.backend.cancelLiteInstall) {
        try {
          await window.backend.cancelLiteInstall();
        } catch (err) {
          const formatted = formatStructuredBackendError(err);
          setInlineDiagramInstallUi({ active: false, statusText: t('modelInstallFailed', { err: formatted.message }) });
        }
      }
    };
  }
  }
  bindInlineDiagramListeners();

  function setInlineDiagramInstallUi(opts) {
    const o = opts || {};
    const active = !!o.active;
    if (inlinePromptDiagramActions) inlinePromptDiagramActions.classList.toggle('hidden', active);
    if (inlinePromptDiagramProgress) inlinePromptDiagramProgress.classList.toggle('hidden', !active && !o.statusText);
    if (inlinePromptDiagramStatus && typeof o.statusText === 'string') {
      inlinePromptDiagramStatus.textContent = o.statusText;
    }
    if (inlinePromptDiagramBar) {
      inlinePromptDiagramBar.classList.toggle('hidden', !active);
      if (typeof o.pct === 'number') inlinePromptDiagramBar.value = o.pct;
    }
    if (btnInlineDiagramCancel) btnInlineDiagramCancel.classList.toggle('hidden', !active);
  }

  async function startDiagramInstallFromAskBar() {
    if (!window.backend || !window.backend.installLiteAsync || diagramDownloading) return;
    if (liteDownloading) {
      setInlineDiagramInstallUi({ active: false, statusText: t('sykiDiagramBusyWaitLite') });
      return;
    }
    clearLocalModelFeedback('diagram-local-feedback');
    diagramInstallReqId = 'diagram_' + Date.now();
    diagramDownloading = true;
    diagramDownloadPct = 0;
    diagramInstallFromAskBar = true;
    if (btnInlinePromptSend) btnInlinePromptSend.disabled = true;
    setInlineDiagramInstallUi({ active: true, pct: 0, statusText: t('sykiDiagramInstallPreparing') });
    refreshDiagramLocalUi();
    refreshStatusAI();
    try {
      await window.backend.installLiteAsync(diagramInstallReqId, 'syki-diagram', '');
    } catch (err) {
      diagramDownloading = false;
      diagramDownloadPct = 0;
      diagramInstallReqId = '';
      diagramInstallFromAskBar = false;
      const formatted = formatStructuredBackendError(err);
      setInlineDiagramInstallUi({ active: false, statusText: t('modelInstallFailed', { err: formatted.message }) });
      syncInlinePromptDiagramState();
      refreshDiagramLocalUi();
      refreshStatusAI();
    }
  }

  function syncDiagramDescribedBy(el, tokenId, active) {
    if (window.A11y && typeof window.A11y.syncDescribedByToken === 'function') {
      window.A11y.syncDescribedByToken(el, tokenId, active);
      return;
    }
    if (!el || !tokenId || typeof el.getAttribute !== 'function' || typeof el.setAttribute !== 'function') return;
    const next = String(el.getAttribute('aria-describedby') || '').trim().split(/\s+/).filter((t) => t && t !== tokenId);
    if (active) next.push(tokenId);
    if (next.length) el.setAttribute('aria-describedby', next.join(' '));
    else if (typeof el.removeAttribute === 'function') el.removeAttribute('aria-describedby');
  }

  async function refreshDiagramLocalUi() {
    const statusEl = document.getElementById('diagram-local-status');
    const installBtn = document.getElementById('btn-diagram-install');
    const cancelBtn = document.getElementById('btn-diagram-cancel');
    const removeBtn = document.getElementById('btn-diagram-remove');
    const busyNote = document.getElementById('diagram-local-busy-note');
    if (!statusEl) return;
    if (diagramDownloading) {
      statusEl.classList.remove('is-installed');
      if (installBtn) {
        installBtn.disabled = true;
        installBtn.classList.add('hidden');
        syncDiagramDescribedBy(installBtn, 'diagram-local-busy-note', false);
      }
      if (cancelBtn) cancelBtn.classList.remove('hidden');
      if (removeBtn) removeBtn.classList.add('hidden');
      if (busyNote) busyNote.classList.add('hidden');
      syncDiagramEnabledToggleUi(false);
      return;
    }
    if (cancelBtn) cancelBtn.classList.add('hidden');
    const busyWithLite = Boolean(liteDownloading);
    if (!window.backend || !window.backend.getLiteStatus) {
      const installed = diagramModelInstalled === true;
      statusEl.classList.toggle('is-installed', installed);
      statusEl.textContent = t(installed ? 'sykiDiagramStatusInstalled' : 'sykiDiagramStatusMissing');
      if (installBtn) {
        installBtn.disabled = busyWithLite;
        installBtn.classList.toggle('hidden', installed);
        syncDiagramDescribedBy(installBtn, 'diagram-local-busy-note', busyWithLite && !installed);
      }
      if (removeBtn) removeBtn.classList.toggle('hidden', !installed);
      if (busyNote) busyNote.classList.toggle('hidden', !busyWithLite || installed);
      syncDiagramEnabledToggleUi(installed);
      return;
    }
    try {
      const st = await window.backend.getLiteStatus();
      if (!diagramDownloading && st) {
        const installed = Boolean(st.diagramInstalled && st.runtimeInstalled);
        const busyNow = Boolean(liteDownloading);
        diagramModelInstalled = installed;
        statusEl.classList.toggle('is-installed', installed);
        statusEl.textContent = t(installed ? 'sykiDiagramStatusInstalled' : 'sykiDiagramStatusMissing');
        if (installBtn) {
          installBtn.disabled = busyNow;
          installBtn.classList.toggle('hidden', installed);
          syncDiagramDescribedBy(installBtn, 'diagram-local-busy-note', busyNow && !installed);
        }
        if (removeBtn) removeBtn.classList.toggle('hidden', !installed);
        if (busyNote) busyNote.classList.toggle('hidden', !busyNow || installed);
        syncDiagramEnabledToggleUi(installed);
      }
    } catch (err) {
      const busyNow = Boolean(liteDownloading);
      statusEl.classList.remove('is-installed');
      if (installBtn) {
        installBtn.disabled = busyNow;
        installBtn.classList.remove('hidden');
        syncDiagramDescribedBy(installBtn, 'diagram-local-busy-note', busyNow);
      }
      if (removeBtn) removeBtn.classList.add('hidden');
      if (busyNote) busyNote.classList.toggle('hidden', !busyNow);
      syncDiagramEnabledToggleUi(diagramModelInstalled === true);
      const formatted = renderLocalModelFeedbackError('diagram-local-feedback', err, () => refreshDiagramLocalUi());
      statusEl.textContent = t('modelStatusFailed', { err: formatted.message });
    }
  }

  function syncDiagramEnabledToggleUi(installed) {
    const cb = document.getElementById('cfg-syki-diagram-enabled');
    const label = document.getElementById('cfg-syki-diagram-enabled-label');
    const cue = document.getElementById('diagram-enable-install-cue');
    const ready = Boolean(installed);
    if (cb) {
      const wasDisabled = Boolean(cb.disabled);
      cb.disabled = !ready;
      syncDiagramDescribedBy(cb, 'diagram-enable-install-cue', !ready);
      if (!ready) {
        cb.checked = false;
      } else if (wasDisabled) {
        cb.checked = Boolean(config && config.general && config.general.sykiDiagramEnabled);
      }
    }
    if (label && label.classList) {
      label.classList.toggle('is-disabled', !ready);
    }
    if (cue && cue.classList) {
      cue.classList.toggle('hidden', ready);
    }
  }

  async function startDiagramInstallFromSettings() {
    if (!window.backend || !window.backend.installLiteAsync || diagramDownloading) return;
    if (liteDownloading) {
      refreshDiagramLocalUi();
      return;
    }
    const statusEl = document.getElementById('diagram-local-status');
    const installBtn = document.getElementById('btn-diagram-install');
    const cancelBtn = document.getElementById('btn-diagram-cancel');
    const removeBtn = document.getElementById('btn-diagram-remove');
    clearLocalModelFeedback('diagram-local-feedback');
    diagramInstallReqId = 'diagram_' + Date.now();
    diagramDownloading = true;
    diagramDownloadPct = 0;
    diagramInstallFromAskBar = false;
    if (statusEl) {
      statusEl.classList.remove('is-installed');
      statusEl.textContent = t('sykiDiagramInstallPreparing');
    }
    if (installBtn) {
      installBtn.disabled = true;
      installBtn.classList.add('hidden');
      syncDiagramDescribedBy(installBtn, 'diagram-local-busy-note', false);
    }
    if (removeBtn) removeBtn.classList.add('hidden');
    if (cancelBtn) cancelBtn.classList.remove('hidden');
    refreshStatusAI();
    try {
      await window.backend.installLiteAsync(diagramInstallReqId, 'syki-diagram', '');
    } catch (err) {
      diagramDownloading = false;
      diagramDownloadPct = 0;
      diagramInstallReqId = '';
      if (installBtn) {
        installBtn.disabled = false;
        installBtn.classList.remove('hidden');
        syncDiagramDescribedBy(installBtn, 'diagram-local-busy-note', false);
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
      refreshStatusAI();
      const formatted = renderLocalModelFeedbackError(
        'diagram-local-feedback',
        err,
        () => startDiagramInstallFromSettings(),
        t('modelRetryInstallBtn')
      );
      if (statusEl) statusEl.textContent = t('modelInstallFailed', { err: formatted.message });
    }
  }

  async function executeRemoveDiagram() {
    if (!window.backend || !window.backend.removeDiagram) return;
    const statusEl = document.getElementById('diagram-local-status');
    const removeBtn = document.getElementById('btn-diagram-remove');
    if (removeBtn) removeBtn.disabled = true;
    if (statusEl) statusEl.textContent = t('modelRemovingStatus');
    try {
      await window.backend.removeDiagram();
      diagramModelInstalled = false;
      if (config && config.general) {
        config.general.sykiDiagramEnabled = false;
      }
      if (typeof savePersistentConfig === 'function') {
        await savePersistentConfig();
      }
      invalidateLocalAiCapabilitiesCache();
      clearLocalModelFeedback('diagram-local-feedback');
      showMessage(t('sykiDiagramRemoved'), 2500);
      syncInlineDiagramToggleUi();
      syncInlinePromptDiagramState();
      await refreshDiagramLocalUi();
    } catch (err) {
      const formatted = renderLocalModelFeedbackError(
        'diagram-local-feedback',
        err,
        () => executeRemoveDiagram(),
        t('modelRetryBtn')
      );
      if (statusEl) statusEl.textContent = t('modelRemoveFailed', { err: formatted.message });
    } finally {
      if (removeBtn) removeBtn.disabled = false;
    }
  }

  async function executeRemoveLite() {
    if (!window.backend || !window.backend.removeLite) return;
    const statusEl = document.getElementById('lite-local-status');
    const removeBtn = document.getElementById('btn-lite-remove');
    if (removeBtn) removeBtn.disabled = true;
    if (statusEl) {
      statusEl.classList.remove('is-installed');
      statusEl.textContent = t('modelRemovingStatus');
    }
    try {
      await window.backend.removeLite();
      liteModelInstalled = false;
      invalidateLocalAiCapabilitiesCache();
      clearLocalModelFeedback('lite-local-feedback');
      showMessage(t('liteRemoved'), 2500);
      refreshStatusAI();
      await refreshLiteLocalUi();
    } catch (err) {
      const formatted = renderLocalModelFeedbackError(
        'lite-local-feedback',
        err,
        () => executeRemoveLite(),
        t('modelRetryBtn')
      );
      if (statusEl) statusEl.textContent = t('modelRemoveFailed', { err: formatted.message });
    } finally {
      if (removeBtn) removeBtn.disabled = false;
    }
  }

  function bindLiteLocalButtons() {
    const installBtn = document.getElementById('btn-lite-install');
    const cancelBtn = document.getElementById('btn-lite-cancel');
    const removeBtn = document.getElementById('btn-lite-remove');
    const provSel = document.getElementById('cfg-text-provider');
    if (provSel) provSel.addEventListener('change', () => refreshLiteLocalUi());
    if (installBtn) {
      installBtn.onclick = () => { startLiteInstallFromSettings(); };
    }
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        try {
          if (window.backend && window.backend.cancelLiteInstall) {
            await window.backend.cancelLiteInstall();
          }
        } catch (err) {
          renderLocalModelFeedbackError('lite-local-feedback', err);
        }
      };
    }
    if (removeBtn) {
      removeBtn.onclick = () => {
        if (!window.backend || !window.backend.removeLite) return;
        const feedbackEl = document.getElementById('lite-local-feedback');
        if (feedbackEl && window.ModelLifecycle && typeof window.ModelLifecycle.renderRemoveConfirm === 'function') {
          window.ModelLifecycle.renderRemoveConfirm(feedbackEl, {
            name: 'syki-lite',
            sizeLabel: '~2.5 GB',
            t: t,
            returnFocusEl: removeBtn,
            fallbackFocusEl: installBtn,
            onConfirm: () => executeRemoveLite()
          });
        } else {
          executeRemoveLite();
        }
      };
    }
    const diagInstallBtn = document.getElementById('btn-diagram-install');
    const diagCancelBtn = document.getElementById('btn-diagram-cancel');
    const diagRemoveBtn = document.getElementById('btn-diagram-remove');
    if (diagInstallBtn) {
      diagInstallBtn.onclick = () => { startDiagramInstallFromSettings(); };
    }
    if (diagCancelBtn) {
      diagCancelBtn.onclick = async () => {
        try {
          if (window.backend && window.backend.cancelLiteInstall) {
            await window.backend.cancelLiteInstall();
          }
        } catch (err) {
          renderLocalModelFeedbackError('diagram-local-feedback', err);
        }
      };
    }
    if (diagRemoveBtn) {
      diagRemoveBtn.onclick = () => {
        if (!window.backend || !window.backend.removeDiagram) return;
        const feedbackEl = document.getElementById('diagram-local-feedback');
        if (feedbackEl && window.ModelLifecycle && typeof window.ModelLifecycle.renderRemoveConfirm === 'function') {
          window.ModelLifecycle.renderRemoveConfirm(feedbackEl, {
            name: t('sykiDiagramCardTitle'),
            sizeLabel: '~510 MB',
            t: t,
            returnFocusEl: diagRemoveBtn,
            fallbackFocusEl: diagInstallBtn,
            onConfirm: () => executeRemoveDiagram()
          });
        } else {
          executeRemoveDiagram();
        }
      };
    }
  }

  async function openSettings(initialTab, options) {
    await Promise.all([
      ensureModalHydrated('settings-modal', 'partials/settings-modal.html', bindSettingsModalControlsOnce),
      ensureFeature('settings')
    ]);
    bindSettingsModalControlsOnce();
    bindSettingsSearchHooksOnce();
    const ctrl = ensureSettingsModal();
    const scrapDirEl = document.getElementById('cfg-scrap-dir');
    if (scrapDirEl) {
      scrapDirEl.value = (config.scraps && config.scraps.scrapDir) || '~/Documents/syki-sok/scraps';
    }
    if (ctrl) ctrl.open();
    setAiSetupIntentUi(null);
    if (initialTab) switchSettingsTab(initialTab);
    refreshGhostLocalUi();
    refreshDecisionLocalUi();
    if (typeof refreshLiteLocalUi === 'function') refreshLiteLocalUi();
    if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
    if (window.SettingsCompact && window.SettingsCompact.refreshBadges) {
      window.SettingsCompact.refreshBadges(document);
    }
    const scrollTargetId = typeof options === 'string'
      ? options
      : (options && typeof options.scrollTo === 'string' ? options.scrollTo : '');
    if (scrollTargetId) {
      const focusTarget = () => {
        const el = document.getElementById(scrollTargetId);
        if (!el) return;
        let parent = el.parentElement;
        while (parent) {
          if (parent.tagName && String(parent.tagName).toUpperCase() === 'DETAILS') {
            parent.open = true;
          }
          parent = parent.parentElement;
        }
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        el.classList.remove('settings-focus-highlight');
        void el.offsetWidth;
        el.classList.add('settings-focus-highlight');
        setTimeout(() => {
          el.classList.remove('settings-focus-highlight');
        }, 1800);
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusTarget);
      } else {
        focusTarget();
      }
    }
  }

  let piiMaskUiBound = false;
  let pendingPiiDictionary = [];

  function isPiiDictionaryDirty() {
    if (!window.PiiMasker || typeof window.PiiMasker.loadDictionary !== 'function') return false;
    if (!document.getElementById('cfg-pii-dict-list')) return false;
    const storage = typeof window.localStorage !== 'undefined' ? window.localStorage : null;
    const saved = window.PiiMasker.loadDictionary(storage);
    const current = typeof window.PiiMasker.normalizeDictionary === 'function'
      ? window.PiiMasker.normalizeDictionary(pendingPiiDictionary)
      : (Array.isArray(pendingPiiDictionary) ? pendingPiiDictionary : []);
    return JSON.stringify(current) !== JSON.stringify(saved);
  }

  function renderPiiDictionaryList() {
    const listEl = document.getElementById('cfg-pii-dict-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!Array.isArray(pendingPiiDictionary) || pendingPiiDictionary.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pii-dict-empty';
      empty.textContent = t('piiDictEmpty');
      listEl.appendChild(empty);
      return;
    }
    pendingPiiDictionary.forEach((entry, idx) => {
      const item = document.createElement('div');
      item.className = 'pii-dict-item';
      item.setAttribute('role', 'listitem');
      const termSpan = document.createElement('span');
      termSpan.className = 'pii-dict-item-term';
      termSpan.textContent = entry.term;
      const catSpan = document.createElement('span');
      catSpan.className = 'pii-dict-item-cat';
      catSpan.textContent = window.PiiMasker && typeof window.PiiMasker.getCategoryLabel === 'function'
        ? window.PiiMasker.getCategoryLabel(entry.category, t)
        : entry.category;
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'pii-dict-item-remove';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', t('piiDictRemoveAria', { term: entry.term }));
      removeBtn.addEventListener('click', () => {
        pendingPiiDictionary = pendingPiiDictionary.filter((_, i) => i !== idx);
        renderPiiDictionaryList();
        if (typeof settingsModalController !== 'undefined' && settingsModalController && typeof settingsModalController.updateDirtyUi === 'function') {
          settingsModalController.updateDirtyUi();
        }
      });
      item.appendChild(termSpan);
      item.appendChild(catSpan);
      item.appendChild(removeBtn);
      listEl.appendChild(item);
    });
  }

  function addPendingPiiDictionaryEntry() {
    const termEl = document.getElementById('cfg-pii-dict-term');
    const catEl = document.getElementById('cfg-pii-dict-category');
    if (!termEl) return;
    const term = String(termEl.value || '').trim();
    if (!term) {
      if (typeof termEl.focus === 'function') termEl.focus();
      return;
    }
    const category = catEl ? String(catEl.value || 'custom') : 'custom';
    const filtered = pendingPiiDictionary.filter((item) => item && item.term !== term);
    const next = filtered.concat([{ term, category }]);
    pendingPiiDictionary = (window.PiiMasker && typeof window.PiiMasker.normalizeDictionary === 'function')
      ? window.PiiMasker.normalizeDictionary(next)
      : next;
    termEl.value = '';
    renderPiiDictionaryList();
    if (typeof settingsModalController !== 'undefined' && settingsModalController && typeof settingsModalController.updateDirtyUi === 'function') {
      settingsModalController.updateDirtyUi();
    }
  }

  function applyPiiMaskDetailsState(enabled) {
    const detailsEl = document.getElementById('cfg-pii-details');
    const presetEl = document.getElementById('cfg-pii-preset');
    const confirmModeEl = document.getElementById('cfg-pii-confirm-mode');
    const dictTermEl = document.getElementById('cfg-pii-dict-term');
    const dictCatEl = document.getElementById('cfg-pii-dict-category');
    const dictAddBtn = document.getElementById('btn-cfg-pii-dict-add');
    if (detailsEl) {
      detailsEl.style.opacity = enabled ? '1' : '0.45';
      detailsEl.style.pointerEvents = enabled ? '' : 'none';
    }
    if (presetEl) presetEl.disabled = !enabled;
    if (confirmModeEl) confirmModeEl.disabled = !enabled;
    if (dictTermEl) dictTermEl.disabled = !enabled;
    if (dictCatEl) dictCatEl.disabled = !enabled;
    if (dictAddBtn) dictAddBtn.disabled = !enabled;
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
    pendingPiiDictionary = typeof window.PiiMasker.loadDictionary === 'function'
      ? window.PiiMasker.loadDictionary(typeof window.localStorage !== 'undefined' ? window.localStorage : null)
      : [];
    renderPiiDictionaryList();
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
      const dictAddBtn = document.getElementById('btn-cfg-pii-dict-add');
      const dictTermEl = document.getElementById('cfg-pii-dict-term');
      if (dictAddBtn) {
        dictAddBtn.addEventListener('click', addPendingPiiDictionaryEntry);
      }
      if (dictTermEl) {
        dictTermEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            addPendingPiiDictionaryEntry();
          }
        });
      }
    }
  }

  let piiFilterDownloading = false;
  let piiFilterUiBound = false;
  let piiFilterLastStatus = null;

  async function startPiiFilterInstall() {
    const statusEl = document.getElementById('pii-filter-status');
    const installBtn = document.getElementById('btn-pii-filter-install');
    const cancelBtn = document.getElementById('btn-pii-filter-cancel');
    const removeBtn = document.getElementById('btn-pii-filter-remove');
    if (!window.backend || !window.backend.installPiiFilterAsync || piiFilterDownloading) return;
    clearLocalModelFeedback('pii-filter-feedback');
    piiFilterDownloading = true;
    if (statusEl) statusEl.textContent = t('piiFilterStatusDownloading');
    if (installBtn) { installBtn.classList.add('hidden'); installBtn.disabled = true; }
    if (cancelBtn) cancelBtn.classList.remove('hidden');
    if (removeBtn) removeBtn.classList.add('hidden');
    try {
      await window.backend.installPiiFilterAsync('pii_' + Date.now());
    } catch (err) {
      piiFilterDownloading = false;
      if (installBtn) { installBtn.classList.remove('hidden'); installBtn.disabled = false; }
      if (cancelBtn) cancelBtn.classList.add('hidden');
      const formatted = renderLocalModelFeedbackError(
        'pii-filter-feedback',
        err,
        () => startPiiFilterInstall(),
        t('piiFilterInstallRetryBtn')
      );
      if (statusEl) statusEl.textContent = `${t('piiFilterStatusError')} (${formatted.message})`;
    }
  }

  async function executeRemovePiiFilter() {
    const statusEl = document.getElementById('pii-filter-status');
    const removeBtn = document.getElementById('btn-pii-filter-remove');
    if (!window.backend || !window.backend.removePiiFilter) return;
    if (removeBtn) removeBtn.disabled = true;
    if (statusEl) statusEl.textContent = t('modelRemovingStatus');
    try {
      await window.backend.removePiiFilter();
      invalidateLocalAiCapabilitiesCache();
      clearLocalModelFeedback('pii-filter-feedback');
      await refreshPiiFilterLocalUi();
    } catch (err) {
      const formatted = renderLocalModelFeedbackError(
        'pii-filter-feedback',
        err,
        () => executeRemovePiiFilter(),
        t('modelRetryBtn')
      );
      if (statusEl) statusEl.textContent = t('modelRemoveFailed', { err: formatted.message });
    } finally {
      if (removeBtn) removeBtn.disabled = false;
    }
  }

  async function refreshPiiFilterLocalUi() {
    const statusEl = document.getElementById('pii-filter-status');
    const installBtn = document.getElementById('btn-pii-filter-install');
    const cancelBtn = document.getElementById('btn-pii-filter-cancel');
    const removeBtn = document.getElementById('btn-pii-filter-remove');
    if (!statusEl || !installBtn) return;

    if (!piiFilterUiBound) {
      piiFilterUiBound = true;
      installBtn.addEventListener('click', () => { startPiiFilterInstall(); });
      if (cancelBtn) {
        cancelBtn.addEventListener('click', async () => {
          try {
            if (window.backend && window.backend.cancelPiiFilterInstall) {
              await window.backend.cancelPiiFilterInstall();
            }
          } catch (err) {
            renderLocalModelFeedbackError('pii-filter-feedback', err);
          }
        });
      }
      if (removeBtn) {
        removeBtn.addEventListener('click', () => {
          if (!window.backend || !window.backend.removePiiFilter) return;
          const bytes = (piiFilterLastStatus && piiFilterLastStatus.size_bytes) || 133613962;
          const sizeLabel = formatGhostBytes(bytes);
          const feedbackEl = document.getElementById('pii-filter-feedback');
          if (feedbackEl && window.ModelLifecycle && typeof window.ModelLifecycle.renderRemoveConfirm === 'function') {
            window.ModelLifecycle.renderRemoveConfirm(feedbackEl, {
              name: 'syki-filter',
              sizeLabel: sizeLabel,
              t: t,
              returnFocusEl: removeBtn,
              fallbackFocusEl: installBtn,
              onConfirm: () => executeRemovePiiFilter()
            });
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
          clearLocalModelFeedback('pii-filter-feedback');
          invalidateLocalAiCapabilitiesCache();
          refreshPiiFilterLocalUi();
        } else if (state === 'canceled') {
          piiFilterDownloading = false;
          clearLocalModelFeedback('pii-filter-feedback');
          statusEl.textContent = t('piiFilterStatusCanceled');
          installBtn.classList.remove('hidden');
          installBtn.disabled = false;
          if (cancelBtn) cancelBtn.classList.add('hidden');
          if (removeBtn) removeBtn.classList.add('hidden');
        } else if (state === 'error') {
          piiFilterDownloading = false;
          const formatted = renderLocalModelFeedbackError(
            'pii-filter-feedback',
            message || 'failed',
            () => startPiiFilterInstall(),
            t('piiFilterInstallRetryBtn')
          );
          statusEl.textContent = `${t('piiFilterStatusError')} (${formatted.message})`;
          installBtn.classList.remove('hidden');
          installBtn.disabled = false;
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
      piiFilterLastStatus = st || null;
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
        installBtn.disabled = false;
        if (removeBtn) {
          removeBtn.classList.toggle('hidden', !st.installed);
          removeBtn.disabled = false;
        }
      } else {
        statusEl.textContent = t('piiFilterStatusNotInstalled');
        installBtn.classList.remove('hidden');
        installBtn.disabled = false;
        if (removeBtn) removeBtn.classList.add('hidden');
      }
    } catch (e) {
      piiFilterDownloading = false;
      installBtn.classList.remove('hidden');
      installBtn.disabled = false;
      if (cancelBtn) cancelBtn.classList.add('hidden');
      const formatted = renderLocalModelFeedbackError('pii-filter-feedback', e, () => refreshPiiFilterLocalUi());
      statusEl.textContent = `${t('piiFilterStatusError')} (${formatted.message})`;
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

  // Cancel / × / Esc path: prompt inline when unsaved edits exist, otherwise revert & hide.
  // Never persists to disk (agents.yaml, config.json) — only Save does that.
  function cancelSettings() {
    const ctrl = ensureSettingsModal();
    if (ctrl && typeof ctrl.requestCancel === 'function') {
      ctrl.requestCancel();
      return;
    }
    restoreLiveConfigFromSnapshot();
    closeSettings();
  }

  // Wire protocol detection for the Text model's Base URL: the app used to
  // silently guess Ollama/Gemini/OpenAI from the URL shape with no feedback.
  // This surfaces what was actually detected, using the backend's own
  // heuristic (never re-implemented here).
  // The provider the last detection found ('' = none we know), null = no line is showing.
  // Block-scoped with let inside with(SykiApp) so the SykiApp getter/setter binds to this local variable rather than recursing.
  let lastDetectedProvider = null;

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
        syncCloudQuickPickChips(val);
        debouncedUpdateLLMProviderDetection();
      });
    }
    const quickPicksEl = document.getElementById('ai-cloud-quick-picks');
    if (quickPicksEl && !quickPicksEl.dataset.bound) {
      quickPicksEl.dataset.bound = '1';
      quickPicksEl.addEventListener('click', (e) => {
        const chip = e.target && e.target.closest ? e.target.closest('.ai-cloud-chip[data-provider]') : null;
        if (!chip) return;
        const provider = chip.getAttribute('data-provider');
        const provSel = document.getElementById('cfg-text-provider');
        if (provSel && provider) {
          provSel.value = provider;
          provSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncCloudQuickPickChips(provider);
        const keyInput = document.getElementById('cfg-api-key');
        if (keyInput) keyInput.focus();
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
      { input: document.getElementById('cfg-semantic-model'), kind: 'embed', endpoint: semanticEndpoint }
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

  let settingsSearchHooksBound = false;
  function bindSettingsSearchHooksOnce() {
    if (settingsSearchHooksBound) return;
    if (!window.SettingsCompact || typeof window.SettingsCompact.setSearchHooks !== 'function') return;
    settingsSearchHooksBound = true;
    window.SettingsCompact.setSearchHooks({
      prepareSearch: () => {
        const toolbarHost = getLayoutToolbarHostEl();
        const contextHost = getLayoutContextHostEl();
        const layoutUnrendered = (!toolbarHost || toolbarHost.children.length === 0) && (!contextHost || contextHost.children.length === 0);
        if (layoutUnrendered) {
          renderLayoutEditors();
        }
      },
      syncShortcutsFilter: (query) => {
        const q = query || '';
        const el = document.getElementById('cfg-shortcuts-filter');
        if (el) el.value = q;
        const pane = getPaneShortcuts();
        const paneHidden = !pane || pane.classList.contains('hidden');
        if (paneHidden) {
          shortcutsTableDirty = true;
          return countMatchingShortcuts(q);
        }
        renderShortcutsTable(true);
        return countMatchingShortcuts(q);
      }
    });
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
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.updateDirtyUi === 'function') ctrl.updateDirtyUi();
      };
    }

    const shortcutsFilterEl = document.getElementById('cfg-shortcuts-filter');
    if (shortcutsFilterEl && !shortcutsFilterEl.dataset.wired) {
      shortcutsFilterEl.dataset.wired = '1';
      shortcutsFilterEl.addEventListener('input', () => {
        renderShortcutsTable(true);
      });
      shortcutsFilterEl.addEventListener('keydown', (e) => {
        if (!e || e.key !== 'Escape') return;
        if (!String(shortcutsFilterEl.value || '').length) return;
        e.preventDefault();
        e.stopPropagation();
        shortcutsFilterEl.value = '';
        renderShortcutsTable(true);
      });
    }

    bindSettingsSearchHooksOnce();

    const btnResetShortcuts = getBtnResetShortcuts();
    if (btnResetShortcuts) {
      btnResetShortcuts.onclick = () => {
        config.shortcuts = Object.assign({}, DEFAULT_SHORTCUTS);
        clearShortcutParseCache();
        activeRecordingAction = null;
        shortcutsTableDirty = true;
        renderShortcutsTable();
        updateShortcutLabels();
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.updateDirtyUi === 'function') ctrl.updateDirtyUi();
      };
    }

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
    if (typeof bindPluginsHubToolbarOnce === 'function') {
      bindPluginsHubToolbarOnce();
    }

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
    const discardBtn = document.getElementById('btn-discard-settings');
    const keepEditingBtn = document.getElementById('btn-keep-editing-settings');
    if (modalCloseBtn) modalCloseBtn.onclick = cancelSettings;
    if (cancelBtn) cancelBtn.onclick = cancelSettings;
    if (saveBtn) saveBtn.onclick = saveSettingsFromModal;
    if (discardBtn) {
      discardBtn.onclick = () => {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.cancel === 'function') ctrl.cancel();
        else { restoreLiveConfigFromSnapshot(); closeSettings(); }
      };
    }
    if (keepEditingBtn) {
      keepEditingBtn.onclick = () => {
        const ctrl = ensureSettingsModal();
        if (ctrl && typeof ctrl.hideDiscardBar === 'function') ctrl.hideDiscardBar({ restoreFocus: true });
      };
    }
  }

  async function saveSettingsFromModal() {
    const settingsCtrl = ensureSettingsModal();
    if (settingsCtrl && typeof settingsCtrl.validateForm === 'function') {
      const validation = settingsCtrl.validateForm();
      if (!validation.valid) return;
    }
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

    const saveTabBarTopEl = document.getElementById('cfg-tab-bar-top');
    if (saveTabBarTopEl) {
      config.general.tabBarTop = saveTabBarTopEl.checked;
      applyTabBarTop();
    }
    const saveTabDockEl = document.getElementById('cfg-tab-dock');
    if (saveTabDockEl) {
      config.general.tabDock = saveTabDockEl.checked;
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
      config.voice.refine = {
        enabled: saveRefineEnabledEl.checked,
        model: (saveRefineModelEl && saveRefineModelEl.value.trim()) || 'gemini-flash-lite-latest',
        timeoutSec: 5
      };
    }

    if (!config.cli) config.cli = {};
    const saveCliOpenNewTabEl = document.getElementById('cfg-cli-open-new-tab');
    if (saveCliOpenNewTabEl) config.cli.openResultInNewTab = saveCliOpenNewTabEl.checked;
    const saveCliResultPlacementEl = document.getElementById('cfg-cli-result-placement');
    if (saveCliResultPlacementEl) config.cli.resultPlacement = saveCliResultPlacementEl.value === 'replace' ? 'replace' : 'below';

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
    if (mermaidToneSelect && window.MermaidTone) {
      // a saved 'dark' is what every config held before 'auto' existed: moving to paper without touching the tone makes it 'auto'
      const snapGeneral = (openedConfigSnapshot && openedConfigSnapshot.general) || {};
      const lookBefore = window.Appearance ? window.Appearance.normalize(openedConfigSnapshot && openedConfigSnapshot.appearance, snapGeneral.theme).look : 'ink';
      const lookAfter = window.Appearance && config.appearance ? config.appearance.look : lookBefore;
      const prevSelectVal = window.MermaidTone.resolveToneForSettingsSelect
        ? window.MermaidTone.resolveToneForSettingsSelect(snapGeneral.mermaidTone, snapGeneral.mermaidBgStyle)
        : (snapGeneral.mermaidTone === undefined ? 'auto' : window.MermaidTone.normalizeTone(snapGeneral.mermaidTone));
      const nextTone = window.MermaidTone.toneToSave(mermaidToneSelect.value, prevSelectVal, lookBefore, lookAfter);
      config.general.mermaidTone = nextTone;
      if (window.MermaidTone.normalizeTone(mermaidToneSelect.value) !== prevSelectVal ||
          (nextTone === 'auto' && prevSelectVal !== 'auto')) {
        if (typeof window.MermaidTone.toneToBgStyle === 'function') {
          config.general.mermaidBgStyle = window.MermaidTone.toneToBgStyle(nextTone);
        }
      }
    }
    const saveDiagramDetailSelect = document.getElementById('cfg-diagram-detail');
    if (saveDiagramDetailSelect) {
      config.general.diagramDetail = saveDiagramDetailSelect.value || 'balanced';
    }
    const saveDiagramStyleSelect = document.getElementById('cfg-diagram-style');
    if (saveDiagramStyleSelect) {
      config.general.diagramStyle = saveDiagramStyleSelect.value || 'material';
    }
    const saveSykiDiagramCb = document.getElementById('cfg-syki-diagram-enabled');
    if (saveSykiDiagramCb) {
      config.general.sykiDiagramEnabled = Boolean(
        diagramModelInstalled === true && saveSykiDiagramCb.checked && !saveSykiDiagramCb.disabled
      );
      syncInlineDiagramToggleUi();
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
        const savedPii = window.PiiMasker.saveMaskSettings(window.localStorage, {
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
        if (typeof window.PiiMasker.saveDictionary === 'function' && document.getElementById('cfg-pii-dict-list')) {
          pendingPiiDictionary = window.PiiMasker.saveDictionary(window.localStorage, pendingPiiDictionary);
        }
        if (!savedPii.enabled || savedPii.confirmMode === 'auto') {
          setPredictStatus('ok');
        }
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
    if (window.MermaidTone && (
      window.MermaidTone.normalizeTone(config.general.mermaidTone) !== window.MermaidTone.normalizeTone(prevGeneral.mermaidTone) ||
      window.MermaidTone.normalizeBgStyle(config.general.mermaidBgStyle) !== window.MermaidTone.normalizeBgStyle(prevGeneral.mermaidBgStyle)
    )) {
      redrawAllMermaidPreviews();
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
    delete config.scrap_dir;
    delete config.max_pipe_size_mb;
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
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        activeRecordingAction: { get() { return activeRecordingAction; }, set(v) { activeRecordingAction = v; }, enumerable: true, configurable: true },
        shortcutMigrationDirty: { get() { return shortcutMigrationDirty; }, set(v) { shortcutMigrationDirty = v; }, enumerable: true, configurable: true },
        openedConfigSnapshot: { get() { return openedConfigSnapshot; }, set(v) { openedConfigSnapshot = v; }, enumerable: true, configurable: true },
        settingsRefreshRequested: { get() { return settingsRefreshRequested; }, set(v) { settingsRefreshRequested = v; }, enumerable: true, configurable: true },
        ghostInstallReqId: { get() { return ghostInstallReqId; }, set(v) { ghostInstallReqId = v; }, enumerable: true, configurable: true },
        ghostDownloading: { get() { return ghostDownloading; }, set(v) { ghostDownloading = v; }, enumerable: true, configurable: true },
        ghostLastStatus: { get() { return ghostLastStatus; }, set(v) { ghostLastStatus = v; }, enumerable: true, configurable: true },
        decisionInstallReqId: { get() { return decisionInstallReqId; }, set(v) { decisionInstallReqId = v; }, enumerable: true, configurable: true },
        decisionDownloading: { get() { return decisionDownloading; }, set(v) { decisionDownloading = v; }, enumerable: true, configurable: true },
        decisionLastStatus: { get() { return decisionLastStatus; }, set(v) { decisionLastStatus = v; }, enumerable: true, configurable: true },
        piiMaskUiBound: { get() { return piiMaskUiBound; }, set(v) { piiMaskUiBound = v; }, enumerable: true, configurable: true },
        pendingPiiDictionary: { get() { return pendingPiiDictionary; }, set(v) { pendingPiiDictionary = v; }, enumerable: true, configurable: true },
        piiFilterDownloading: { get() { return piiFilterDownloading; }, set(v) { piiFilterDownloading = v; }, enumerable: true, configurable: true },
        piiFilterUiBound: { get() { return piiFilterUiBound; }, set(v) { piiFilterUiBound = v; }, enumerable: true, configurable: true },
        piiFilterLastStatus: { get() { return piiFilterLastStatus; }, set(v) { piiFilterLastStatus = v; }, enumerable: true, configurable: true },
        lastDetectedProvider: { get() { return lastDetectedProvider; }, set(v) { lastDetectedProvider = v; }, enumerable: true, configurable: true },
        settingsSearchHooksBound: { get() { return settingsSearchHooksBound; }, set(v) { settingsSearchHooksBound = v; }, enumerable: true, configurable: true },
        settingsControlsBound: { get() { return settingsControlsBound; }, set(v) { settingsControlsBound = v; }, enumerable: true, configurable: true },
        usableShortcuts: { get() { return usableShortcuts; }, enumerable: true, configurable: true },
        formatShortcutForDisplay: { get() { return formatShortcutForDisplay; }, enumerable: true, configurable: true },
        getShortcutDisplay: { get() { return getShortcutDisplay; }, enumerable: true, configurable: true },
        paletteDescWithShortcut: { get() { return paletteDescWithShortcut; }, enumerable: true, configurable: true },
        voiceInputPaletteDesc: { get() { return voiceInputPaletteDesc; }, enumerable: true, configurable: true },
        shortcutParseCache: { get() { return shortcutParseCache; }, enumerable: true, configurable: true },
        parseShortcutString: { get() { return parseShortcutString; }, enumerable: true, configurable: true },
        clearShortcutParseCache: { get() { return clearShortcutParseCache; }, enumerable: true, configurable: true },
        matchShortcut: { get() { return matchShortcut; }, enumerable: true, configurable: true },
        matchFocusChromeShortcut: { get() { return matchFocusChromeShortcut; }, enumerable: true, configurable: true },
        updateShortcutLabels: { get() { return updateShortcutLabels; }, enumerable: true, configurable: true },
        stripShortcutFromLabel: { get() { return stripShortcutFromLabel; }, enumerable: true, configurable: true },
        formatTitleWithShortcut: { get() { return formatTitleWithShortcut; }, enumerable: true, configurable: true },
        formatTogglePreviewTitle: { get() { return formatTogglePreviewTitle; }, enumerable: true, configurable: true },
        formatScrapsSearchPlaceholder: { get() { return formatScrapsSearchPlaceholder; }, enumerable: true, configurable: true },
        RESERVED_SYSTEM_SHORTCUTS_WIN: { get() { return RESERVED_SYSTEM_SHORTCUTS_WIN; }, enumerable: true, configurable: true },
        RESERVED_SYSTEM_SHORTCUTS_MAC: { get() { return RESERVED_SYSTEM_SHORTCUTS_MAC; }, enumerable: true, configurable: true },
        getReservedSystemShortcuts: { get() { return getReservedSystemShortcuts; }, enumerable: true, configurable: true },
        normalizeComboForCompare: { get() { return normalizeComboForCompare; }, enumerable: true, configurable: true },
        isReservedSystemShortcut: { get() { return isReservedSystemShortcut; }, enumerable: true, configurable: true },
        getAllShortcutActionKeys: { get() { return getAllShortcutActionKeys; }, enumerable: true, configurable: true },
        getActionLabelKey: { get() { return getActionLabelKey; }, enumerable: true, configurable: true },
        migrateInsertLineShortcuts: { get() { return migrateInsertLineShortcuts; }, enumerable: true, configurable: true },
        migrateZenShortcut: { get() { return migrateZenShortcut; }, enumerable: true, configurable: true },
        migrateAskShortcuts: { get() { return migrateAskShortcuts; }, enumerable: true, configurable: true },
        migrateFullscreenShortcut: { get() { return migrateFullscreenShortcut; }, enumerable: true, configurable: true },
        migrateImeHelpers: { get() { return migrateImeHelpers; }, enumerable: true, configurable: true },
        migrateMacShortcuts: { get() { return migrateMacShortcuts; }, enumerable: true, configurable: true },
        getEffectiveShortcut: { get() { return getEffectiveShortcut; }, enumerable: true, configurable: true },
        findShortcutConflict: { get() { return findShortcutConflict; }, enumerable: true, configurable: true },
        commitShortcutAssignment: { get() { return commitShortcutAssignment; }, enumerable: true, configurable: true },
        SHORTCUT_GROUPS: { get() { return SHORTCUT_GROUPS; }, enumerable: true, configurable: true },
        getMatchingShortcutsForGroup: { get() { return getMatchingShortcutsForGroup; }, enumerable: true, configurable: true },
        countMatchingShortcuts: { get() { return countMatchingShortcuts; }, enumerable: true, configurable: true },
        renderShortcutsTable: { get() { return renderShortcutsTable; }, enumerable: true, configurable: true },
        physicalCharFromCode: { get() { return physicalCharFromCode; }, enumerable: true, configurable: true },
        comboFromKeyEvent: { get() { return comboFromKeyEvent; }, enumerable: true, configurable: true },
        hasSendToBackend: { get() { return hasSendToBackend; }, enumerable: true, configurable: true },
        refreshSendToStatus: { get() { return refreshSendToStatus; }, enumerable: true, configurable: true },
        hasFileTypesBackend: { get() { return hasFileTypesBackend; }, enumerable: true, configurable: true },
        refreshFileTypesStatus: { get() { return refreshFileTypesStatus; }, enumerable: true, configurable: true },
        runFileTypesAction: { get() { return runFileTypesAction; }, enumerable: true, configurable: true },
        updateApiKeyPlaceholders: { get() { return updateApiKeyPlaceholders; }, enumerable: true, configurable: true },
        formatGhostBytes: { get() { return formatGhostBytes; }, enumerable: true, configurable: true },
        applySykiGhostPreset: { get() { return applySykiGhostPreset; }, enumerable: true, configurable: true },
        refreshGhostLocalUi: { get() { return refreshGhostLocalUi; }, enumerable: true, configurable: true },
        startGhostInstall: { get() { return startGhostInstall; }, enumerable: true, configurable: true },
        executeRemoveGhost: { get() { return executeRemoveGhost; }, enumerable: true, configurable: true },
        bindGhostLocalButtons: { get() { return bindGhostLocalButtons; }, enumerable: true, configurable: true },
        applySykiDecisionPreset: { get() { return applySykiDecisionPreset; }, enumerable: true, configurable: true },
        finalizeLocalPresetPersistence: { get() { return finalizeLocalPresetPersistence; }, enumerable: true, configurable: true },
        syncLocalModelControlState: { get() { return syncLocalModelControlState; }, enumerable: true, configurable: true },
        renderLocalInstallProgress: { get() { return renderLocalInstallProgress; }, enumerable: true, configurable: true },
        LOCAL_MODEL_FEEDBACK_CONTROLS: { get() { return LOCAL_MODEL_FEEDBACK_CONTROLS; }, enumerable: true, configurable: true },
        resolveLocalModelFallbackFocus: { get() { return resolveLocalModelFallbackFocus; }, enumerable: true, configurable: true },
        renderLocalModelFeedbackError: { get() { return renderLocalModelFeedbackError; }, enumerable: true, configurable: true },
        clearLocalModelFeedback: { get() { return clearLocalModelFeedback; }, enumerable: true, configurable: true },
        refreshDecisionLocalUi: { get() { return refreshDecisionLocalUi; }, enumerable: true, configurable: true },
        startDecisionInstall: { get() { return startDecisionInstall; }, enumerable: true, configurable: true },
        executeRemoveDecision: { get() { return executeRemoveDecision; }, enumerable: true, configurable: true },
        bindDecisionLocalButtons: { get() { return bindDecisionLocalButtons; }, enumerable: true, configurable: true },
        checkDiagramModelInstalled: { get() { return checkDiagramModelInstalled; }, enumerable: true, configurable: true },
        refreshLiteLocalUi: { get() { return refreshLiteLocalUi; }, enumerable: true, configurable: true },
        startLiteInstallFromSettings: { get() { return startLiteInstallFromSettings; }, enumerable: true, configurable: true },
        syncInlineDiagramToggleUi: { get() { return syncInlineDiagramToggleUi; }, enumerable: true, configurable: true },
        syncInlinePromptDiagramState: { get() { return syncInlinePromptDiagramState; }, enumerable: true, configurable: true },
        bindInlineDiagramListeners: { get() { return bindInlineDiagramListeners; }, enumerable: true, configurable: true },
        setInlineDiagramInstallUi: { get() { return setInlineDiagramInstallUi; }, enumerable: true, configurable: true },
        startDiagramInstallFromAskBar: { get() { return startDiagramInstallFromAskBar; }, enumerable: true, configurable: true },
        syncDiagramDescribedBy: { get() { return syncDiagramDescribedBy; }, enumerable: true, configurable: true },
        refreshDiagramLocalUi: { get() { return refreshDiagramLocalUi; }, enumerable: true, configurable: true },
        syncDiagramEnabledToggleUi: { get() { return syncDiagramEnabledToggleUi; }, enumerable: true, configurable: true },
        startDiagramInstallFromSettings: { get() { return startDiagramInstallFromSettings; }, enumerable: true, configurable: true },
        executeRemoveDiagram: { get() { return executeRemoveDiagram; }, enumerable: true, configurable: true },
        executeRemoveLite: { get() { return executeRemoveLite; }, enumerable: true, configurable: true },
        bindLiteLocalButtons: { get() { return bindLiteLocalButtons; }, enumerable: true, configurable: true },
        openSettings: { get() { return openSettings; }, enumerable: true, configurable: true },
        isPiiDictionaryDirty: { get() { return isPiiDictionaryDirty; }, enumerable: true, configurable: true },
        renderPiiDictionaryList: { get() { return renderPiiDictionaryList; }, enumerable: true, configurable: true },
        addPendingPiiDictionaryEntry: { get() { return addPendingPiiDictionaryEntry; }, enumerable: true, configurable: true },
        applyPiiMaskDetailsState: { get() { return applyPiiMaskDetailsState; }, enumerable: true, configurable: true },
        syncPiiMaskSettingsUi: { get() { return syncPiiMaskSettingsUi; }, enumerable: true, configurable: true },
        startPiiFilterInstall: { get() { return startPiiFilterInstall; }, enumerable: true, configurable: true },
        executeRemovePiiFilter: { get() { return executeRemovePiiFilter; }, enumerable: true, configurable: true },
        refreshPiiFilterLocalUi: { get() { return refreshPiiFilterLocalUi; }, enumerable: true, configurable: true },
        closeSettings: { get() { return closeSettings; }, enumerable: true, configurable: true },
        restoreLiveConfigFromSnapshot: { get() { return restoreLiveConfigFromSnapshot; }, enumerable: true, configurable: true },
        cancelSettings: { get() { return cancelSettings; }, enumerable: true, configurable: true },
        renderProviderDetectLine: { get() { return renderProviderDetectLine; }, enumerable: true, configurable: true },
        TEXT_PROVIDER_PRESETS: { get() { return TEXT_PROVIDER_PRESETS; }, enumerable: true, configurable: true },
        syncTextProviderSelect: { get() { return syncTextProviderSelect; }, enumerable: true, configurable: true },
        updateModelSuggestionsList: { get() { return updateModelSuggestionsList; }, enumerable: true, configurable: true },
        bindSettingsProviderControls: { get() { return bindSettingsProviderControls; }, enumerable: true, configurable: true },
        bindTierProviderSelect: { get() { return bindTierProviderSelect; }, enumerable: true, configurable: true },
        bindModelBaseUrlAutoFill: { get() { return bindModelBaseUrlAutoFill; }, enumerable: true, configurable: true },
        GEMINI_BASE: { get() { return GEMINI_BASE; }, enumerable: true, configurable: true },
        ensureModelList: { get() { return ensureModelList; }, enumerable: true, configurable: true },
        settingValue: { get() { return settingValue; }, enumerable: true, configurable: true },
        textEndpoint: { get() { return textEndpoint; }, enumerable: true, configurable: true },
        visionEndpoint: { get() { return visionEndpoint; }, enumerable: true, configurable: true },
        imageEndpoint: { get() { return imageEndpoint; }, enumerable: true, configurable: true },
        semanticEndpoint: { get() { return semanticEndpoint; }, enumerable: true, configurable: true },
        fastEndpoint: { get() { return fastEndpoint; }, enumerable: true, configurable: true },
        thinkingEndpoint: { get() { return thinkingEndpoint; }, enumerable: true, configurable: true },
        syncTierPresetSuggestionsOnFocus: { get() { return syncTierPresetSuggestionsOnFocus; }, enumerable: true, configurable: true },
        bindSettingsModelListControls: { get() { return bindSettingsModelListControls; }, enumerable: true, configurable: true },
        readAppearanceControls: { get() { return readAppearanceControls; }, enumerable: true, configurable: true },
        showAppearanceControls: { get() { return showAppearanceControls; }, enumerable: true, configurable: true },
        refreshAppearanceChrome: { get() { return refreshAppearanceChrome; }, enumerable: true, configurable: true },
        previewAppearance: { get() { return previewAppearance; }, enumerable: true, configurable: true },
        seedCustomAccent: { get() { return seedCustomAccent; }, enumerable: true, configurable: true },
        wireAppearanceControls: { get() { return wireAppearanceControls; }, enumerable: true, configurable: true },
        bindSettingsSearchHooksOnce: { get() { return bindSettingsSearchHooksOnce; }, enumerable: true, configurable: true },
        bindSettingsModalControlsOnce: { get() { return bindSettingsModalControlsOnce; }, enumerable: true, configurable: true },
        saveSettingsFromModal: { get() { return saveSettingsFromModal; }, enumerable: true, configurable: true },
        quickCaptureShortcutOf: { get() { return quickCaptureShortcutOf; }, enumerable: true, configurable: true },
        syncQuickCaptureShortcut: { get() { return syncQuickCaptureShortcut; }, enumerable: true, configurable: true },
        savePersistentConfig: { get() { return savePersistentConfig; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
