// Deferred Quick Pick Palette & Fast Fuzzy Search (bundled into /__boot_deferred.js).
(function (global) {
  'use strict';

  function initDeferredQuickPick(H) {
    const S = H.state;
    const {
      clearGhostText, convertSelectionToMermaid, copyAsRichText, createTab, editorEl, ensureDeferredBootScripts, ensureFeature, ensureModalHydrated, escapeHtml, executeToggleComment, exportPlainText, formatShortcutForDisplay, generateImageFromMermaid, generateImagePromptFromMermaid, getActiveEditor, getOutlineSourceContent, getQuickPickInput, getQuickPickList, getQuickPickModal, getTabOverflow, goErr, isImeComposingKey, isMac, jumpToHeading, markdownFormatPaletteCommands, openAboutDialog, openAiModelsSettings, openAskBarWithPreset, openCommandBar, openFile, openFindBar, openFolder, openInlinePromptBar, openPreviewToSide, openRecentFileEntry, openScrapsSearchModal, openSettings, openWelcomeNoteTab, paletteDescWithShortcut, pathKey, renderMermaidToImage, reopenClosedTab, resultBlockPaletteCommands, saveActiveFile, showMessage, t, toggleAgentPane, toggleFullscreen, togglePreview, toggleSplitMode, toggleZenMode, triggerAICorrection, triggerVoiceToggle, voiceInputPaletteDesc
    } = H;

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
  const _qpIcon = (b) => '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + b + '</svg>';
  function basicPaletteCommands() {
    return [
      {
        id: 'cmd_settings',
        title: t('cmdPaletteSettings'),
        desc: t('cmdPaletteSettingsDesc', { sc: isMac ? 'Cmd+,' : 'Ctrl+,' }),
        iconSvg: _qpIcon('<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>'),
        action: () => openSettings()
      },
      {
        id: 'cmd_shortcuts',
        title: t('cmdPaletteShortcuts'),
        desc: t('cmdPaletteShortcutsDesc'),
        iconSvg: _qpIcon('<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
        action: () => { openSettings('shortcuts'); }
      },
      {
        // A newcomer looks for "model", "ollama", "api key", "cloud", "language", "theme", "update" here: each word is in a title or description
        id: 'cmd_ai_settings',
        title: t('cmdPaletteAiSetup'),
        desc: t('cmdPaletteAiSetupDesc'),
        iconSvg: _qpIcon('<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/>'),
        action: () => openAiModelsSettings('text')
      },
      {
        id: 'cmd_general_settings',
        title: t('cmdPaletteGeneralSettings'),
        desc: t('cmdPaletteGeneralSettingsDesc'),
        iconSvg: _qpIcon('<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'),
        action: () => { openSettings('general'); }
      },
      {
        id: 'cmd_about',
        title: t('cmdPaletteAbout'),
        desc: t('cmdPaletteAboutDesc'),
        iconSvg: _qpIcon('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
        action: () => openAboutDialog()
      },
      {
        id: 'cmd_welcome_note',
        title: t('cmdPaletteWelcomeNote'),
        desc: t('cmdPaletteWelcomeNoteDesc'),
        iconSvg: _qpIcon('<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>'),
        action: () => openWelcomeNoteTab()
      },
      {
        id: 'cmd_save',
        title: t('cmdPaletteSave'),
        desc: paletteDescWithShortcut('cmdPaletteSaveDesc', 'saveFile'),
        iconSvg: _qpIcon('<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>'),
        action: () => saveActiveFile(false)
      },
      {
        id: 'cmd_save_as',
        title: t('cmdPaletteSaveAs'),
        desc: paletteDescWithShortcut('cmdPaletteSaveAsDesc', 'saveFileAs'),
        iconSvg: _qpIcon('<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>'),
        action: () => saveActiveFile(true)
      },
      {
        id: 'cmd_find',
        title: t('cmdPaletteFind'),
        desc: paletteDescWithShortcut('cmdPaletteFindDesc', 'find'),
        iconSvg: _qpIcon('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>'),
        action: () => openFindBar(false)
      },
      {
        id: 'cmd_replace',
        title: t('cmdPaletteReplace'),
        desc: paletteDescWithShortcut('cmdPaletteReplaceDesc', 'replace'),
        iconSvg: _qpIcon('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/>'),
        action: () => openFindBar(true)
      },
      {
        id: 'cmd_preview',
        title: t('cmdPalettePreview'),
        desc: paletteDescWithShortcut('cmdPalettePreviewDesc', 'togglePreview'),
        iconSvg: _qpIcon('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
        action: () => togglePreview()
      },
      {
        id: 'cmd_preview_side',
        title: t('cmdPalettePreviewSide'),
        desc: paletteDescWithShortcut('cmdPalettePreviewSideDesc', 'previewToSide'),
        iconSvg: _qpIcon('<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>'),
        action: () => openPreviewToSide()
      },
      {
        id: 'cmd_goto_heading',
        title: t('cmdPaletteGotoHeading'),
        desc: paletteDescWithShortcut('cmdPaletteGotoHeadingDesc', 'gotoHeading'),
        iconSvg: _qpIcon('<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>'),
        action: () => openQuickPick('headings')
      },
      {
        id: 'cmd_agent_side',
        title: t('agentPaneTitle'),
        desc: formatShortcutForDisplay('Ctrl+Alt+T'),
        iconSvg: _qpIcon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
        action: () => toggleAgentPane()
      },
      {
        id: 'cmd_search_scraps',
        title: t('cmdPaletteSearchNotes'),
        desc: paletteDescWithShortcut('cmdPaletteSearchNotesDesc', 'searchScraps'),
        iconSvg: _qpIcon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><circle cx="11" cy="14" r="3"/><line x1="13.5" y1="16.5" x2="16" y2="19"/>'),
        action: () => openScrapsSearchModal()
      },
      {
        id: 'cmd_all_tabs',
        title: t('cmdPaletteAllTabs'),
        desc: t('cmdPaletteAllTabsDesc'),
        iconSvg: _qpIcon('<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>'),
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
        iconSvg: _qpIcon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/>'),
        action: () => createTab()
      },
      {
        id: 'cmd_open_file',
        title: t('cmdPaletteOpenFile'),
        desc: paletteDescWithShortcut('cmdPaletteOpenFileDesc', 'openFile'),
        iconSvg: _qpIcon('<path d="m5.1 20 2.2-8.5A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>'),
        action: () => openFile()
      },
      {
        id: 'cmd_open_folder',
        title: t('cmdPaletteOpenFolder'),
        desc: paletteDescWithShortcut('cmdPaletteOpenFolderDesc', 'openFolder'),
        iconSvg: _qpIcon('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'),
        action: () => openFolder()
      },
      {
        id: 'cmd_reopen_closed_tab',
        title: t('cmdPaletteReopenClosedTab'),
        desc: paletteDescWithShortcut('cmdPaletteReopenClosedTabDesc', 'reopenClosedTab'),
        iconSvg: _qpIcon('<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>'),
        action: () => reopenClosedTab()
      },
      ...basicPaletteCommands(),
      ...(hasLlm ? [{
        id: 'cmd_ask_ai',
        title: t('cmdPaletteAskAi'),
        desc: paletteDescWithShortcut('cmdPaletteAskAiDesc', 'inlinePrompt'),
        iconSvg: _qpIcon('<path d="M12 2l2.4 6.8L21 12l-6.6 3.2L12 22l-2.4-6.8L3 12l6.6-3.2L12 2z"/>'),
        action: () => openInlinePromptBar()
      }] : []),
      {
        id: 'cmd_command_bar',
        title: t('cmdPaletteCommandBar'),
        desc: paletteDescWithShortcut('cmdPaletteCommandBarDesc', 'commandBar'),
        iconSvg: _qpIcon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
        action: () => openCommandBar()
      },
      ...(hasCliFilter ? [{
        id: 'cmd_cli_filter',
        title: t('cmdPaletteCliFilter'),
        desc: paletteDescWithShortcut('cmdPaletteCliFilterDesc', 'runCliFilter'),
        iconSvg: _qpIcon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>'),
        action: () => openCommandBar('cli')
      }] : []),
      ...(hasLlm ? [{
        id: 'cmd_ai_cli',
        title: t('cmdPaletteAiCli'),
        desc: paletteDescWithShortcut('cmdPaletteAiCliDesc', 'runAiCli'),
        iconSvg: _qpIcon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/><circle cx="17" cy="7" r="3"/>'),
        action: () => openCommandBar('ai')
      }] : []),
      ...resultBlockPaletteCommands(),
      {
        id: 'cmd_voice_input',
        title: t('cmdPaletteVoiceInput'),
        iconSvg: _qpIcon('<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/>'),
        desc: voiceInputPaletteDesc(),
        action: () => { triggerVoiceToggle(); }
      },
      ...((window.backend && window.backend.openQuickCapture) ? [{
        id: 'cmd_quick_capture',
        title: t('cmdPaletteQuickCapture'),
        iconSvg: _qpIcon('<rect x="2" y="7" width="20" height="10" rx="2.5"/><line x1="6" y1="12" x2="12" y2="12"/><line x1="16" y1="10" x2="16" y2="14"/>'),
        desc: paletteDescWithShortcut('cmdPaletteQuickCaptureDesc', 'quickCapture'),
        action: () => { Promise.resolve(window.backend.openQuickCapture()).catch(() => {}); }
      }] : []),
      ...(hasLlm ? [
        {
          id: 'cmd_pipe_polish',
          title: t('cmdPalettePipePolish'),
          desc: t('cmdPalettePipePolishDesc'),
          iconSvg: _qpIcon('<path d="M12 2l2.4 6.8L21 12l-6.6 3.2L12 22l-2.4-6.8L3 12l6.6-3.2L12 2z"/>'),
          action: () => openAskBarWithPreset(t('cmdPalettePipePolishPrompt'))
        },
        {
          id: 'cmd_pipe_bullets',
          title: t('cmdPalettePipeBullets'),
          desc: t('cmdPalettePipeBulletsDesc'),
          iconSvg: _qpIcon('<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>'),
          action: () => openAskBarWithPreset(t('cmdPalettePipeBulletsPrompt'))
        },
        {
          id: 'cmd_pipe_tasks',
          title: t('cmdPalettePipeTasks'),
          desc: t('cmdPalettePipeTasksDesc'),
          iconSvg: _qpIcon('<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>'),
          action: () => openAskBarWithPreset(t('cmdPalettePipeTasksPrompt'))
        },
        {
          id: 'cmd_convert_mermaid',
          title: t('cmdPaletteConvertMermaid'),
          desc: t('cmdPaletteConvertMermaidDesc'),
          iconSvg: _qpIcon('<rect x="3" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><path d="M10 6.5h4a2 2 0 0 1 2 2v5.5"/>'),
          action: () => convertSelectionToMermaid()
        }
      ] : []),
      ...(hasImageGen ? [{
        id: 'cmd_mermaid_to_image',
        title: t('cmdPaletteMermaidToImage'),
        desc: paletteDescWithShortcut('cmdPaletteMermaidToImageDesc', 'mermaidToImage'),
        iconSvg: _qpIcon('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>'),
        action: () => generateImageFromMermaid()
      }] : []),
      ...(hasLlm ? [{
        id: 'cmd_mermaid_to_prompt',
        title: t('cmdPaletteMermaidToPrompt'),
        desc: t('cmdPaletteMermaidToPromptDesc'),
        iconSvg: _qpIcon('<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>'),
        action: () => generateImagePromptFromMermaid()
      }] : []),
      {
        id: 'cmd_mermaid_render_png',
        title: t('cmdPaletteRenderMermaidPng') || 'Diagram: Render Mermaid to Local PNG',
        desc: t('cmdPaletteRenderMermaidPngDesc') || 'Render diagram to high-resolution PNG locally without AI',
        iconSvg: _qpIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
        action: () => renderMermaidToImage()
      },
      ...(hasLlm ? [{
        id: 'cmd_ai_correct',
        title: t('cmdPaletteAiCorrect'),
        desc: paletteDescWithShortcut('cmdPaletteAiCorrectDesc', 'aiCorrection'),
        iconSvg: _qpIcon('<path d="M20 6L9 17l-5-5"/>'),
        action: () => triggerAICorrection()
      }] : []),
      {
        id: 'cmd_comment_toggle',
        title: t('cmdPaletteCommentToggle'),
        desc: paletteDescWithShortcut('cmdPaletteCommentToggleDesc', 'commentToggle'),
        iconSvg: _qpIcon('<polyline points="8 6 3 12 8 18"/><polyline points="16 6 21 12 16 18"/><line x1="14" y1="4" x2="10" y2="20"/>'),
        action: () => executeToggleComment(getActiveEditor())
      },
      ...markdownFormatPaletteCommands(),
      {
        id: 'cmd_export_plain',
        title: t('cmdPaletteExportPlain'),
        desc: t('cmdPaletteExportPlainDesc'),
        iconSvg: _qpIcon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>'),
        action: () => exportPlainText()
      },
      {
        id: 'cmd_copy_rich_text',
        title: t('cmdPaletteCopyRichText'),
        desc: t('cmdPaletteCopyRichTextDesc'),
        iconSvg: _qpIcon('<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
        action: () => copyAsRichText()
      },
      {
        id: 'cmd_toggle_zen',
        title: t('cmdPaletteToggleZen'),
        desc: paletteDescWithShortcut('cmdPaletteToggleZenDesc', 'zenMode'),
        iconSvg: _qpIcon('<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'),
        action: () => toggleZenMode()
      },
      {
        id: 'cmd_toggle_fullscreen',
        title: t('cmdPaletteToggleFullscreen'),
        desc: paletteDescWithShortcut('cmdPaletteToggleFullscreenDesc', 'toggleFullscreen'),
        iconSvg: _qpIcon('<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>'),
        action: () => toggleFullscreen()
      },
      {
        id: 'cmd_toggle_split',
        title: t('cmdPaletteToggleSplit'),
        desc: paletteDescWithShortcut('cmdPaletteToggleSplitDesc', 'toggleSplit'),
        iconSvg: _qpIcon('<rect x="3" y="3" width="18" height="18" rx="2.5"/><line x1="12" y1="3" x2="12" y2="21"/>'),
        action: () => toggleSplitMode()
      }
    ];

    // Add deduplicated recent files ahead of workspace notes (skip paths already in S.workspaceNotes)
    const workspaceNoteKeys = new Set((S.workspaceNotes || []).map(n => pathKey(n.path)).filter(Boolean));
    const recentCommands = (S.recentFiles || [])
      .filter(rf => rf && rf.path && !workspaceNoteKeys.has(pathKey(rf.path)))
      .map(rf => ({
        id: `recent_${rf.path}`,
        title: rf.title || rf.path.split(/[\\/]/).pop() || rf.path,
        desc: t('cmdPaletteRecentFileDesc', { path: rf.path }),
        iconSvg: _qpIcon('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
        action: () => openRecentFileEntry(rf)
      }));

    // Add workspace notes as searchable entries
    const noteCommands = (S.workspaceNotes || []).map(note => ({
      id: `note_${note.path}`,
      title: note.title,
      desc: `${note.relPath} — ${note.snippet}`,
      iconSvg: _qpIcon('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'),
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
      desc: `H${h.level} · ${t('lineNumberShort', { line: h.line })}`,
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
    if (!S.isPreviewMode) {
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


    return { openQuickPick, closeQuickPick };
  }

  if (global.__sykiDeferredHost && typeof global.__sykiDeferredHost.register === 'function') {
    global.__sykiDeferredHost.register('quickPick', initDeferredQuickPick);
  } else {
    (global.__sykiDeferredQueue = global.__sykiDeferredQueue || []).push(['quickPick', initDeferredQuickPick]);
  }
})(typeof window !== 'undefined' ? window : globalThis);
