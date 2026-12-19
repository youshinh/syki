// syki feature module: terminal
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.terminal = function init_terminal(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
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
    if (content === undefined && window.backend && typeof window.backend.readFileByPath === 'function') {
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
            if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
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
    if (!isCtrl && !e.altKey && e.key && e.key.length === 1 &&
        (e.target === editorEl || (editorSecondary && e.target === editorSecondary)) &&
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
      if (chromeOverlay) {
        const focusChromeMatch = matchFocusChromeShortcut(e);
        if (focusChromeMatch && !isDialogOpen()) {
          e.preventDefault();
          chromeOverlay.focusBar(focusChromeMatch.backwards ? -1 : 1);
          return;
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
        if (window.SettingsCompact && typeof window.SettingsCompact.clearSearchIfActive === 'function' && window.SettingsCompact.clearSearchIfActive(document)) {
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
      if (!e.isComposing && e.keyCode !== 229 && isInteractiveToastOpen()) {
        e.preventDefault();
        dismissFloatingToast({ restoreFocus: true });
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
      const focusChromeMatch = matchFocusChromeShortcut(e);
      if (focusChromeMatch && !isDialogOpen()) {
        e.preventDefault();
        chromeOverlay.focusBar(focusChromeMatch.backwards ? -1 : 1);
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

  function resolveContextMenuEditor() {
    const ed = contextMenuTargetEditor || getActiveEditor();
    contextMenuTargetEditor = null;
    return ed;
  }

  function showTabsSubmenu(opts) {
    clearTimeout(submenuCloseTimer);
    hideFormatSubmenu(true);
    const item = document.getElementById('ctx-switch-tab');
    const submenu = document.getElementById('ctx-tabs-submenu');
    if (!item || !submenu) return;
    if (submenu.children.length === 0) return;

    positionAndOpenSubmenu(item, submenu, 180, 160, { preferActive: true, focus: true }, opts);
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

  function bindDeferredMenuSubmenus() {
    const switchTabItem = document.getElementById('ctx-switch-tab');
    const tabsSubmenuEl = document.getElementById('ctx-tabs-submenu');
    if (switchTabItem && tabsSubmenuEl && !switchTabItem.__sykiSubmenuBound) {
      switchTabItem.__sykiSubmenuBound = true;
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
  }
  bindDeferredMenuSubmenus();

  let formatSubmenuOpenSeq = 0;
  async function showFormatSubmenu(opts) {
    clearTimeout(formatSubmenuCloseTimer);
    hideTabsSubmenu(true);
    const seq = ++formatSubmenuOpenSeq;
    const item = document.getElementById('ctx-format');
    if (!item) return;
    if (!document.getElementById('ctx-format-submenu')) {
      try {
        await ensureModalHydrated('ctx-format-submenu', 'partials/ctx-format-submenu.html', bindDeferredFormatSubmenu);
      } catch (_) {
        return;
      }
      if (seq !== formatSubmenuOpenSeq) return;
      if (!contextMenu || contextMenu.classList.contains('hidden')) return;
    }
    const submenu = document.getElementById('ctx-format-submenu');
    if (!submenu) return;

    positionAndOpenSubmenu(item, submenu, 210, 280, { focus: true }, opts);
  }

  function hideFormatSubmenu(immediate) {
    formatSubmenuOpenSeq++;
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

  function bindDeferredFormatSubmenu() {
    const formatMenuItem = document.getElementById('ctx-format');
    const formatSubmenuEl = document.getElementById('ctx-format-submenu');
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
    if (window.MenuA11y && typeof window.MenuA11y.registerSubmenuHandlers === 'function') {
      window.MenuA11y.registerSubmenuHandlers('ctx-format', {
        open: showFormatSubmenu,
        close: hideFormatSubmenu
      });
    }
  }
  bindDeferredFormatSubmenu();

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
      if (window.ChromeLayout && typeof window.ChromeLayout.applyAll === 'function') {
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

    const positionEncodingPopover = () => {
      if (!encodingPopover) return;
      const r = statEncoding.getBoundingClientRect();
      encodingPopover.style.right = `${Math.max(8, Math.round(window.innerWidth - r.right))}px`;
      encodingPopover.style.bottom = `${Math.round(window.innerHeight - r.top + 6)}px`;
    };

    if (encodingPopover && window.A11y && typeof window.A11y.bindPopover === 'function') {
      encodingPopController = window.A11y.bindPopover({
        trigger: statEncoding,
        popover: encodingPopover,
        initialFocus: () => {
          const tab = getActiveTab();
          const cur = (tab && tab.encoding) || (statEncoding && statEncoding.textContent) || 'UTF-8';
          return encodingOpts.find((btn) => btn.getAttribute('data-encoding') === cur) || encodingOpts[0] || null;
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
  }
  if (statPii) statPii.onclick = () => togglePiiMask();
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

    const positionZoomPopover = () => {
      if (!zoomPopover) return;
      const r = statZoom.getBoundingClientRect();
      zoomPopover.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
      zoomPopover.style.bottom = `${window.innerHeight - r.top + 6}px`;
    };

    if (zoomPopover && window.A11y && typeof window.A11y.bindPopover === 'function') {
      zoomPopController = window.A11y.bindPopover({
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
    if (window.MenuA11y && typeof window.MenuA11y.closeAllMenus === 'function') {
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

  function createHeaderOverflowToolItem(srcBtn) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item overflow-menu-item';
    const isToggle = srcBtn.hasAttribute('aria-pressed');
    const isPressed = srcBtn.getAttribute('aria-pressed') === 'true';
    item.setAttribute('role', isToggle ? 'menuitemcheckbox' : 'menuitem');
    item.setAttribute('data-source-id', srcBtn.id);
    if (srcBtn.classList.contains('active') || isPressed) {
      item.classList.add('active');
    }
    if (isToggle) {
      item.setAttribute('aria-checked', isPressed ? 'true' : 'false');
    }
    const rawTitle = appendOverflowToolIconAndLabel(item, srcBtn);

    const shortcut = (window.ChromeLayout && typeof window.ChromeLayout.extractShortcut === 'function')
      ? window.ChromeLayout.extractShortcut(rawTitle)
      : '';
    if (shortcut) {
      const scSpan = document.createElement('span');
      scSpan.className = 'overflow-menu-shortcut';
      scSpan.setAttribute('aria-hidden', 'true');
      scSpan.textContent = shortcut;
      item.appendChild(scSpan);
    }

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
    return item;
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
    if (shortcut) {
      const scSpan = document.createElement('span');
      scSpan.className = 'overflow-menu-shortcut';
      scSpan.setAttribute('aria-hidden', 'true');
      scSpan.textContent = shortcut;
      item.appendChild(scSpan);
    }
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
    renderLayoutEditors();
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
    const overflowedRaw = (window.ChromeLayout && typeof window.ChromeLayout.getOverflowedToolbarButtons === 'function')
      ? window.ChromeLayout.getOverflowedToolbarButtons(document)
      : [];
    const layoutHiddenRaw = (window.ChromeLayout && typeof window.ChromeLayout.getLayoutHiddenToolbarButtons === 'function')
      ? window.ChromeLayout.getLayoutHiddenToolbarButtons(document)
      : [];
    const seenIds = new Set();
    const overflowed = [];
    overflowedRaw.forEach((srcBtn) => {
      if (!srcBtn || !srcBtn.id || srcBtn.classList.contains('hidden') || srcBtn.classList.contains('layout-hidden')) return;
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
      if (!overflowed.length && !layoutHidden.length) {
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
    let headerResizeSeen = false;
    const headerResizeObserver = new ResizeObserver(() => {
      if (!headerResizeSeen) { headerResizeSeen = true; return; }
      scheduleHeaderOverflowRecompute();
    });
    headerResizeObserver.observe(headerElForOverflow);
  }
  window.addEventListener('resize', scheduleHeaderOverflowRecompute, { passive: true });
  if (window.ChromeLayout && typeof window.ChromeLayout.onToolbarLayoutChange === 'function') {
    window.ChromeLayout.onToolbarLayoutChange(scheduleHeaderOverflowRecompute);
  }

  // --- Compact Secondary Pane Header & Overflow Menu (ResizeObserver + MenuA11y) ---
  const SECONDARY_PANE_COMPACT_WIDTH = 340;
  const SECONDARY_PANE_OVERFLOW_IDS = [
    'btn-secondary-sync',
    'btn-secondary-print',
    'btn-secondary-agent',
    'btn-pty-loop-stop',
    'btn-pty-link-to-left',
    'btn-pty-done-next',
    'btn-pty-sleep',
    'btn-pty-relay',
    'btn-pty-mermaid-preview',
    'btn-pty-copy-to-left',
    'btn-pty-summarize-to-left'
  ];

  function isSecondaryOverflowOpen() {
    return !!secondaryPaneOverflowMenu && !secondaryPaneOverflowMenu.classList.contains('hidden');
  }

  function closeSecondaryOverflowMenu(refocus) {
    if (!isSecondaryOverflowOpen()) return;
    if (window.MenuA11y && typeof window.MenuA11y.closeAllMenus === 'function') {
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
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item overflow-menu-item';
    const isToggle = srcBtn.hasAttribute('aria-pressed')
      || srcBtn.id === 'btn-secondary-sync'
      || srcBtn.id === 'btn-secondary-agent';
    const isActive = srcBtn.classList.contains('active') || srcBtn.getAttribute('aria-pressed') === 'true';
    item.setAttribute('role', isToggle ? 'menuitemcheckbox' : 'menuitem');
    item.setAttribute('data-source-id', srcBtn.id);
    if (isActive) item.classList.add('active');
    if (isToggle) item.setAttribute('aria-checked', isActive ? 'true' : 'false');
    if (srcBtn.disabled) item.disabled = true;

    appendOverflowToolIconAndLabel(item, srcBtn);

    item.onclick = (e) => {
      e.stopPropagation();
      closeSecondaryOverflowMenu(false);
      if (!srcBtn.disabled && typeof srcBtn.click === 'function') srcBtn.click();
    };
    return item;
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
        if (window.MenuA11y && typeof window.MenuA11y.syncMenu === 'function') {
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
    if (window.MenuA11y && typeof window.MenuA11y.openMenu === 'function') {
      window.MenuA11y.openMenu(secondaryPaneOverflowMenu, {
        doc: document,
        opener: btnSecondaryOverflow,
        focus: true
      });
    } else {
      secondaryPaneOverflowMenu.classList.remove('hidden');
      btnSecondaryOverflow.setAttribute('aria-expanded', 'true');
      items[0].focus();
    }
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
  window.addEventListener('resize', () => syncSecondaryPaneCompact(), { passive: true });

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

    // PII Masking (only for configured cloud AI endpoints)
    const overflowTextCfg = config && config.text;
    const overflowHasTextEndpoint = Boolean(
      overflowTextCfg && (
        String(overflowTextCfg.provider || '').trim() ||
        String(overflowTextCfg.baseUrl || '').trim() ||
        String(overflowTextCfg.model || '').trim()
      )
    );
    if (statPii && overflowHasTextEndpoint && isCloudEndpoint(overflowTextCfg)) {
      addToggleRow(
        t('statOverflowPii'),
        statPii,
        () => (statPii.getAttribute('aria-pressed') === 'true' ? t('badgeOn') : t('badgeOff')),
        () => togglePiiMask(),
        { fallbackKey: 'pii-mask' }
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
      refreshFileTypesStatus: () => refreshFileTypesStatus(),
      refreshPluginsHub: () => refreshPluginsHub(),
      refreshPiiFilterLocalUi: () => refreshPiiFilterLocalUi(),
      syncPiiMaskSettingsUi: () => syncPiiMaskSettingsUi(),
      isPiiDictionaryDirty: () => isPiiDictionaryDirty(),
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
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        cachedShortcutsRef: { get() { return cachedShortcutsRef; }, set(v) { cachedShortcutsRef = v; }, enumerable: true, configurable: true },
        cachedHasUnmodCharShortcut: { get() { return cachedHasUnmodCharShortcut; }, set(v) { cachedHasUnmodCharShortcut = v; }, enumerable: true, configurable: true },
        submenuCloseTimer: { get() { return submenuCloseTimer; }, set(v) { submenuCloseTimer = v; }, enumerable: true, configurable: true },
        formatSubmenuCloseTimer: { get() { return formatSubmenuCloseTimer; }, set(v) { formatSubmenuCloseTimer = v; }, enumerable: true, configurable: true },
        contextMenuTargetEditor: { get() { return contextMenuTargetEditor; }, set(v) { contextMenuTargetEditor = v; }, enumerable: true, configurable: true },
        formatSubmenuOpenSeq: { get() { return formatSubmenuOpenSeq; }, set(v) { formatSubmenuOpenSeq = v; }, enumerable: true, configurable: true },
        tabContextMenu: { get() { return tabContextMenu; }, set(v) { tabContextMenu = v; }, enumerable: true, configurable: true },
        agentTabContextMenu: { get() { return agentTabContextMenu; }, set(v) { agentTabContextMenu = v; }, enumerable: true, configurable: true },
        statusContextMenu: { get() { return statusContextMenu; }, set(v) { statusContextMenu = v; }, enumerable: true, configurable: true },
        deferredMenusHydrated: { get() { return deferredMenusHydrated; }, set(v) { deferredMenusHydrated = v; }, enumerable: true, configurable: true },
        lastKeyboardContextMenuAt: { get() { return lastKeyboardContextMenuAt; }, set(v) { lastKeyboardContextMenuAt = v; }, enumerable: true, configurable: true },
        contextMenuTargetDrawWrap: { get() { return contextMenuTargetDrawWrap; }, set(v) { contextMenuTargetDrawWrap = v; }, enumerable: true, configurable: true },
        contextMenuOpenSeq: { get() { return contextMenuOpenSeq; }, set(v) { contextMenuOpenSeq = v; }, enumerable: true, configurable: true },
        deferredPopoversBound: { get() { return deferredPopoversBound; }, set(v) { deferredPopoversBound = v; }, enumerable: true, configurable: true },
        encodingPopController: { get() { return encodingPopController; }, set(v) { encodingPopController = v; }, enumerable: true, configurable: true },
        deferredZoomBound: { get() { return deferredZoomBound; }, set(v) { deferredZoomBound = v; }, enumerable: true, configurable: true },
        zoomPopController: { get() { return zoomPopController; }, set(v) { zoomPopController = v; }, enumerable: true, configurable: true },
        wheelZoomAttached: { get() { return wheelZoomAttached; }, set(v) { wheelZoomAttached = v; }, enumerable: true, configurable: true },
        headerOverflowRaf: { get() { return headerOverflowRaf; }, set(v) { headerOverflowRaf = v; }, enumerable: true, configurable: true },
        statusOverflowController: { get() { return statusOverflowController; }, set(v) { statusOverflowController = v; }, enumerable: true, configurable: true },
        settingsModalController: { get() { return settingsModalController; }, set(v) { settingsModalController = v; }, enumerable: true, configurable: true },
        openExternalNotePayload: { get() { return openExternalNotePayload; }, enumerable: true, configurable: true },
        isDialogOpen: { get() { return isDialogOpen; }, enumerable: true, configurable: true },
        hasUnmodifiedCharShortcut: { get() { return hasUnmodifiedCharShortcut; }, enumerable: true, configurable: true },
        forgetContextTabUnlessOnTab: { get() { return forgetContextTabUnlessOnTab; }, enumerable: true, configurable: true },
        resolveContextMenuEditor: { get() { return resolveContextMenuEditor; }, enumerable: true, configurable: true },
        showTabsSubmenu: { get() { return showTabsSubmenu; }, enumerable: true, configurable: true },
        hideTabsSubmenu: { get() { return hideTabsSubmenu; }, enumerable: true, configurable: true },
        bindDeferredMenuSubmenus: { get() { return bindDeferredMenuSubmenus; }, enumerable: true, configurable: true },
        showFormatSubmenu: { get() { return showFormatSubmenu; }, enumerable: true, configurable: true },
        hideFormatSubmenu: { get() { return hideFormatSubmenu; }, enumerable: true, configurable: true },
        bindDeferredFormatSubmenu: { get() { return bindDeferredFormatSubmenu; }, enumerable: true, configurable: true },
        syncTabsSubmenu: { get() { return syncTabsSubmenu; }, enumerable: true, configurable: true },
        ensureContextMenuHydrated: { get() { return ensureContextMenuHydrated; }, enumerable: true, configurable: true },
        ensureTabContextMenuHydrated: { get() { return ensureTabContextMenuHydrated; }, enumerable: true, configurable: true },
        ensureAgentTabContextMenuHydrated: { get() { return ensureAgentTabContextMenuHydrated; }, enumerable: true, configurable: true },
        ensureStatusContextMenuHydrated: { get() { return ensureStatusContextMenuHydrated; }, enumerable: true, configurable: true },
        isAnyContextMenuOpen: { get() { return isAnyContextMenuOpen; }, enumerable: true, configurable: true },
        positionContextMenu: { get() { return positionContextMenu; }, enumerable: true, configurable: true },
        hideAllContextMenus: { get() { return hideAllContextMenus; }, enumerable: true, configurable: true },
        summarizeTerminalOutputToLeftNote: { get() { return summarizeTerminalOutputToLeftNote; }, enumerable: true, configurable: true },
        ensureAgentBridge: { get() { return ensureAgentBridge; }, enumerable: true, configurable: true },
        openContextMenuForTarget: { get() { return openContextMenuForTarget; }, enumerable: true, configurable: true },
        bindDeferredContextMenuActions: { get() { return bindDeferredContextMenuActions; }, enumerable: true, configurable: true },
        refocusEditor: { get() { return refocusEditor; }, enumerable: true, configurable: true },
        bindSecondaryHeaderListeners: { get() { return bindSecondaryHeaderListeners; }, enumerable: true, configurable: true },
        bindDeferredPopovers: { get() { return bindDeferredPopovers; }, enumerable: true, configurable: true },
        bindZoomPopover: { get() { return bindZoomPopover; }, enumerable: true, configurable: true },
        onWheelZoom: { get() { return onWheelZoom; }, enumerable: true, configurable: true },
        setWheelZoomActive: { get() { return setWheelZoomActive; }, enumerable: true, configurable: true },
        isHeaderOverflowOpen: { get() { return isHeaderOverflowOpen; }, enumerable: true, configurable: true },
        syncHeaderOverflowUpdateBadge: { get() { return syncHeaderOverflowUpdateBadge; }, enumerable: true, configurable: true },
        positionHeaderOverflowMenu: { get() { return positionHeaderOverflowMenu; }, enumerable: true, configurable: true },
        closeHeaderOverflowMenu: { get() { return closeHeaderOverflowMenu; }, enumerable: true, configurable: true },
        createHeaderOverflowDivider: { get() { return createHeaderOverflowDivider; }, enumerable: true, configurable: true },
        createHeaderOverflowToolItem: { get() { return createHeaderOverflowToolItem; }, enumerable: true, configurable: true },
        createHeaderOverflowUtilityItem: { get() { return createHeaderOverflowUtilityItem; }, enumerable: true, configurable: true },
        openCustomizeToolbarSettings: { get() { return openCustomizeToolbarSettings; }, enumerable: true, configurable: true },
        populateHeaderOverflowMenu: { get() { return populateHeaderOverflowMenu; }, enumerable: true, configurable: true },
        recomputeHeaderOverflow: { get() { return recomputeHeaderOverflow; }, enumerable: true, configurable: true },
        scheduleHeaderOverflowRecompute: { get() { return scheduleHeaderOverflowRecompute; }, enumerable: true, configurable: true },
        openHeaderOverflowMenu: { get() { return openHeaderOverflowMenu; }, enumerable: true, configurable: true },
        headerElForOverflow: { get() { return headerElForOverflow; }, enumerable: true, configurable: true },
        SECONDARY_PANE_COMPACT_WIDTH: { get() { return SECONDARY_PANE_COMPACT_WIDTH; }, enumerable: true, configurable: true },
        SECONDARY_PANE_OVERFLOW_IDS: { get() { return SECONDARY_PANE_OVERFLOW_IDS; }, enumerable: true, configurable: true },
        isSecondaryOverflowOpen: { get() { return isSecondaryOverflowOpen; }, enumerable: true, configurable: true },
        closeSecondaryOverflowMenu: { get() { return closeSecondaryOverflowMenu; }, enumerable: true, configurable: true },
        isSecondaryOverflowSourceActive: { get() { return isSecondaryOverflowSourceActive; }, enumerable: true, configurable: true },
        createSecondaryOverflowToolItem: { get() { return createSecondaryOverflowToolItem; }, enumerable: true, configurable: true },
        populateSecondaryOverflowMenu: { get() { return populateSecondaryOverflowMenu; }, enumerable: true, configurable: true },
        positionSecondaryOverflowMenu: { get() { return positionSecondaryOverflowMenu; }, enumerable: true, configurable: true },
        syncSecondaryPaneCompact: { get() { return syncSecondaryPaneCompact; }, enumerable: true, configurable: true },
        openSecondaryOverflowMenu: { get() { return openSecondaryOverflowMenu; }, enumerable: true, configurable: true },
        bindSecondaryOverflowAndResize: { get() { return bindSecondaryOverflowAndResize; }, enumerable: true, configurable: true },
        renderStatusOverflowMenu: { get() { return renderStatusOverflowMenu; }, enumerable: true, configurable: true },
        ensureSettingsModal: { get() { return ensureSettingsModal; }, enumerable: true, configurable: true },
        switchSettingsTab: { get() { return switchSettingsTab; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
