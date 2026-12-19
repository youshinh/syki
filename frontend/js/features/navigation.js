// syki feature module: navigation (extracted from frontend/js/app.js)
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.navigation = function register_navigation(SykiApp) {
    with (SykiApp) {
  // @syki-feature-body-start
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
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || ((e.key === 'Home' || e.key === 'End') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey)) {
        if (isImeComposingKey(e)) return;
        const itemCount = quickPickRenderedItems.length;
        if (itemCount > 0) {
          e.preventDefault();
          const nextIdx = (window.ComboboxA11y && typeof window.ComboboxA11y.nextActiveIndex === 'function')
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
        if (isImeComposingKey(e)) return; // the Enter that confirms a conversion must not run the first command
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
        desc: paletteDescWithShortcut('cmdPaletteAiCorrectDesc', 'aiCorrection'),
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
        if (width > 0 && window.LineGutter && typeof window.LineGutter.exactRowsFor === 'function') {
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
  let previewFindMatches = [];
  let hasPreviewFindHighlights = false;

  function isPreviewFindActive() {
    return !!(isPreviewMode && previewPane && !previewPane.classList.contains('hidden') && !previewPane.classList.contains('html-mode'));
  }

  function clearPreviewFindHighlights() {
    previewFindMatches = [];
    if (!hasPreviewFindHighlights) return;
    hasPreviewFindHighlights = false;
    if (window.FindReplaceEngine && typeof window.FindReplaceEngine.clearPreviewHighlights === 'function' && previewPane) {
      window.FindReplaceEngine.clearPreviewHighlights(previewPane);
    }
  }

  function clearEditorFindHighlights(targetEditor) {
    const editors = targetEditor ? [targetEditor] : [editorEl, editorSecondary];
    for (let i = 0; i < editors.length; i++) {
      const ed = editors[i];
      if (!ed) continue;
      if (typeof ed.setSearchMatches === 'function') {
        ed.setSearchMatches([], -1);
      } else if (ed.__sykiVirtualEditor && typeof ed.__sykiVirtualEditor.setSearchMatches === 'function') {
        ed.__sykiVirtualEditor.setSearchMatches([], -1);
      }
    }
  }

  function syncEditorFindHighlights(editor, matches, activeIdx) {
    if (!editor) return;
    if (editorEl && editorEl !== editor) clearEditorFindHighlights(editorEl);
    if (editorSecondary && editorSecondary !== editor) clearEditorFindHighlights(editorSecondary);
    if (typeof editor.setSearchMatches === 'function') {
      editor.setSearchMatches(matches, activeIdx);
    } else if (editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.setSearchMatches === 'function') {
      editor.__sykiVirtualEditor.setSearchMatches(matches, activeIdx);
    }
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
    if (!matchEl || !previewPane) return;
    if (typeof matchEl.getBoundingClientRect !== 'function' || typeof previewPane.getBoundingClientRect !== 'function') {
      if (typeof matchEl.scrollIntoView === 'function') matchEl.scrollIntoView({ block: 'center' });
      return;
    }
    const paneRect = previewPane.getBoundingClientRect();
    const matchRect = matchEl.getBoundingClientRect();
    const matchTop = matchRect.top - paneRect.top + (previewPane.scrollTop || 0);
    const matchBottom = matchTop + (matchRect.height || 24);
    const ov = overlayInsets(previewPane);
    let topReserved = ov.top + 85;
    if (findReplaceBar && !findReplaceBar.classList.contains('hidden') && typeof findReplaceBar.getBoundingClientRect === 'function') {
      const barRect = findReplaceBar.getBoundingClientRect();
      if (barRect.height > 0) {
        topReserved = Math.max(topReserved, Math.ceil(barRect.bottom - paneRect.top) + 16);
      }
    }
    const bottomReserved = ov.bottom + 20;
    const currentScroll = previewPane.scrollTop || 0;
    const viewHeight = previewPane.clientHeight || 0;
    const isVisible = (matchTop >= currentScroll + topReserved) && (matchBottom <= currentScroll + viewHeight - bottomReserved);
    if (isVisible) return;

    const availableHeight = Math.max(100, viewHeight - topReserved - bottomReserved);
    const targetScroll = Math.max(0, matchTop - topReserved - Math.floor(availableHeight / 3));
    const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (typeof previewPane.scrollTo === 'function') {
      previewPane.scrollTo({ top: targetScroll, behavior: reduceMotion ? 'auto' : 'smooth' });
    } else {
      previewPane.scrollTop = targetScroll;
    }
  }

  function syncReplaceRowExpanded() {
    if (!btnToggleReplace || !replaceRow) return;
    btnToggleReplace.setAttribute('aria-expanded', replaceRow.classList.contains('hidden') ? 'false' : 'true');
  }

  let findReplaceBarBound = false;
  function bindFindReplaceBarOnce() {
    if (findReplaceBarBound) return;
    const bar = document.getElementById('find-replace-bar');
    if (!bar) return;
    findReplaceBarBound = true;
    findReplaceBar = bar;
    findInput = document.getElementById('find-input');
    findCount = document.getElementById('find-count');
    findScopeBadge = document.getElementById('find-scope-badge');
    btnToggleReplace = document.getElementById('btn-toggle-replace');
    btnFindCase = document.getElementById('btn-find-case');
    btnFindWord = document.getElementById('btn-find-word');
    btnFindRegex = document.getElementById('btn-find-regex');
    btnFindPrev = document.getElementById('btn-find-prev');
    btnFindNext = document.getElementById('btn-find-next');
    btnFindClose = document.getElementById('btn-find-close');
    replaceRow = document.getElementById('replace-row');
    replaceInput = document.getElementById('replace-input');
    btnReplaceOne = document.getElementById('btn-replace-one');
    btnReplaceAll = document.getElementById('btn-replace-all');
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
    if (isPreviewMode && (showReplace || (previewPane && previewPane.classList.contains('html-mode')))) {
      await togglePreview();
      if (epoch !== findBarEpoch) return;
    }
    const wasOpen = !findReplaceBar.classList.contains('hidden');
    findReplaceBar.classList.remove('hidden');
    if (showReplace) {
      replaceRow.classList.remove('hidden');
      btnToggleReplace.textContent = '▼';
    } else if (isPreviewMode) {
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
      if (editorEl && typeof editorEl.setSearchMatches === 'function') editorEl.setSearchMatches([], -1);
      if (editorSecondary && typeof editorSecondary.setSearchMatches === 'function') editorSecondary.setSearchMatches([], -1);
    }
    clearPreviewFindHighlights();
    clearFindCountError();
    if (findReplaceBar) findReplaceBar.classList.add('hidden');
    syncFindScopeIndicator();
    findMatches = [];
    findSearchedText = null;
    currentMatchIndex = -1;
    if (isPreviewMode) {
      if (previewPane && typeof previewPane.focus === 'function') previewPane.focus();
    } else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  async function toggleReplaceRow() {
    const openingReplace = replaceRow.classList.contains('hidden');
    if (openingReplace && isPreviewMode) {
      await togglePreview();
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
    const hadPending = !!findSearchTimer;
    flushPendingSearch();
    if (isPreviewFindActive()) {
      const hasPending = !!(typeof window !== 'undefined' && window.PreviewIncremental && typeof window.PreviewIncremental.hasPendingMount === 'function' && window.PreviewIncremental.hasPendingMount(previewPane));
      const detached = previewFindMatches.length > 0 && previewPane && !previewPane.contains(previewFindMatches[0]);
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
  function searchMatches() {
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
      if (typeof clearEditorFindHighlights === 'function') {
        clearEditorFindHighlights();
      } else {
        if (editorEl && typeof editorEl.setSearchMatches === 'function') editorEl.setSearchMatches([], -1);
        if (editorSecondary && typeof editorSecondary.setSearchMatches === 'function') editorSecondary.setSearchMatches([], -1);
      }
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

    if (isPreviewFindActive()) {
      findMatches = [];
      findSearchedText = null;
      if (typeof clearEditorFindHighlights === 'function') clearEditorFindHighlights();
      if (typeof window !== 'undefined' && window.PreviewIncremental && typeof window.PreviewIncremental.flushPendingMount === 'function') {
        window.PreviewIncremental.flushPendingMount(previewPane);
      }
      try {
        previewFindMatches = engine.highlightPreviewMatches(previewPane, query, {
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
      if (typeof clearEditorFindHighlights === 'function') {
        clearEditorFindHighlights();
      } else if (editor && typeof editor.setSearchMatches === 'function') {
        editor.setSearchMatches([], -1);
      }
    } else {
      const cursorPos = editor ? editor.selectionStart : 0;
      let closestIdx = findMatches.findIndex(m => m.start >= cursorPos);
      if (closestIdx === -1) closestIdx = 0;
      currentMatchIndex = closestIdx;
      findCount.textContent = `${currentMatchIndex + 1}/${findMatches.length}`;
      if (typeof syncEditorFindHighlights === 'function') {
        syncEditorFindHighlights(editor, findMatches, currentMatchIndex);
      } else if (editor && typeof editor.setSearchMatches === 'function') {
        editor.setSearchMatches(findMatches, currentMatchIndex);
      }
      if (typeof scrollEditorMatchIntoView === 'function') {
        scrollEditorMatchIntoView(editor, findMatches[currentMatchIndex]);
      }
    }
  }

  function goToMatch(index) {
    if (isPreviewFindActive()) {
      if (previewFindMatches.length === 0) return;
      currentMatchIndex = (index + previewFindMatches.length) % previewFindMatches.length;
      const engine = window.FindReplaceEngine;
      const activeEl = (engine && typeof engine.setActivePreviewMatch === 'function')
        ? engine.setActivePreviewMatch(previewFindMatches, currentMatchIndex)
        : previewFindMatches[currentMatchIndex];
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
    if (isPreviewMode) {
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
    if (prevFocus && prevFocus !== editor && typeof prevFocus.focus === 'function') prevFocus.focus();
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
    if (isPreviewMode) {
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
        if (prevFocus && prevFocus !== editor && typeof prevFocus.focus === 'function') prevFocus.focus();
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
  function renderLayoutEditors() {
    const layoutApi = window.ChromeLayout;
    const layoutToolbarHostEl = getLayoutToolbarHostEl();
    const layoutContextHostEl = getLayoutContextHostEl();
    if (!layoutApi || !layoutToolbarHostEl || !layoutContextHostEl) return;
    const opts = {
      labels: {
        up: t('layoutMoveUp'),
        down: t('layoutMoveDown'),
        moveItemUp: t('layoutMoveItemUp'),
        moveItemDown: t('layoutMoveItemDown'),
        movedUp: t('layoutMovedUp'),
        movedDown: t('layoutMovedDown'),
        locked: t('layoutAlwaysShown')
      }
    };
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
    if (t0 && t0.matches && t0.matches('details.settings-section') && layoutDetailsEl && t0.contains(layoutDetailsEl) && t0.open) {
      const searchEl = document.getElementById('cfg-settings-search');
      const toolbarHost = getLayoutToolbarHostEl();
      if (searchEl && searchEl.value.trim() && toolbarHost && toolbarHost.children.length > 0) return;
      renderLayoutEditors();
    }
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
    if (typeof window !== 'undefined' && window.PreviewIncremental && typeof window.PreviewIncremental.hasPendingMount === 'function' && window.PreviewIncremental.hasPendingMount(pane)) {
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
  deferredMenusHydrated = false;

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


  // @syki-feature-body-end
      Object.defineProperty(SykiApp, 'quickPickItems', { get() { return quickPickItems; }, set(v) { quickPickItems = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickRenderedItems', { get() { return quickPickRenderedItems; }, set(v) { quickPickRenderedItems = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickRenderedEls', { get() { return quickPickRenderedEls; }, set(v) { quickPickRenderedEls = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickSelectedIndex', { get() { return quickPickSelectedIndex; }, set(v) { quickPickSelectedIndex = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickMode', { get() { return quickPickMode; }, set(v) { quickPickMode = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickHeadingsLoading', { get() { return quickPickHeadingsLoading; }, set(v) { quickPickHeadingsLoading = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickHeadingCache', { get() { return quickPickHeadingCache; }, set(v) { quickPickHeadingCache = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickBound', { get() { return quickPickBound; }, set(v) { quickPickBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'quickPickCombobox', { get() { return quickPickCombobox; }, set(v) { quickPickCombobox = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'findMatches', { get() { return findMatches; }, set(v) { findMatches = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'findSearchedText', { get() { return findSearchedText; }, set(v) { findSearchedText = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'currentMatchIndex', { get() { return currentMatchIndex; }, set(v) { currentMatchIndex = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'isCaseSensitive', { get() { return isCaseSensitive; }, set(v) { isCaseSensitive = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'isWholeWord', { get() { return isWholeWord; }, set(v) { isWholeWord = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'isRegex', { get() { return isRegex; }, set(v) { isRegex = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'findBarEpoch', { get() { return findBarEpoch; }, set(v) { findBarEpoch = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'previewFindMatches', { get() { return previewFindMatches; }, set(v) { previewFindMatches = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'hasPreviewFindHighlights', { get() { return hasPreviewFindHighlights; }, set(v) { hasPreviewFindHighlights = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'findReplaceBarBound', { get() { return findReplaceBarBound; }, set(v) { findReplaceBarBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'findSearchTimer', { get() { return findSearchTimer; }, set(v) { findSearchTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'findMark', { get() { return findMark; }, set(v) { findMark = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'gotoLineBound', { get() { return gotoLineBound; }, set(v) { gotoLineBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'outlineScrollSyncTimer', { get() { return outlineScrollSyncTimer; }, set(v) { outlineScrollSyncTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'searchWorkbench', { get() { return searchWorkbench; }, set(v) { searchWorkbench = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'cachedShortcutsRef', { get() { return cachedShortcutsRef; }, set(v) { cachedShortcutsRef = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'cachedHasUnmodCharShortcut', { get() { return cachedHasUnmodCharShortcut; }, set(v) { cachedHasUnmodCharShortcut = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'submenuCloseTimer', { get() { return submenuCloseTimer; }, set(v) { submenuCloseTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'formatSubmenuCloseTimer', { get() { return formatSubmenuCloseTimer; }, set(v) { formatSubmenuCloseTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'contextMenuTargetEditor', { get() { return contextMenuTargetEditor; }, set(v) { contextMenuTargetEditor = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'formatSubmenuOpenSeq', { get() { return formatSubmenuOpenSeq; }, set(v) { formatSubmenuOpenSeq = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'tabContextMenu', { get() { return tabContextMenu; }, set(v) { tabContextMenu = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'agentTabContextMenu', { get() { return agentTabContextMenu; }, set(v) { agentTabContextMenu = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'statusContextMenu', { get() { return statusContextMenu; }, set(v) { statusContextMenu = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'lastKeyboardContextMenuAt', { get() { return lastKeyboardContextMenuAt; }, set(v) { lastKeyboardContextMenuAt = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'contextMenuTargetDrawWrap', { get() { return contextMenuTargetDrawWrap; }, set(v) { contextMenuTargetDrawWrap = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'contextMenuOpenSeq', { get() { return contextMenuOpenSeq; }, set(v) { contextMenuOpenSeq = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'deferredPopoversBound', { get() { return deferredPopoversBound; }, set(v) { deferredPopoversBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'encodingPopController', { get() { return encodingPopController; }, set(v) { encodingPopController = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'deferredZoomBound', { get() { return deferredZoomBound; }, set(v) { deferredZoomBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'zoomPopController', { get() { return zoomPopController; }, set(v) { zoomPopController = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'wheelZoomAttached', { get() { return wheelZoomAttached; }, set(v) { wheelZoomAttached = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'CHAR_MIRROR_FULL_LIMIT', { get() { return CHAR_MIRROR_FULL_LIMIT; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'CHAR_MIRROR_WINDOW_LINES', { get() { return CHAR_MIRROR_WINDOW_LINES; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'CHAR_MIRROR_WINDOW_CHARS', { get() { return CHAR_MIRROR_WINDOW_CHARS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'FIND_DEBOUNCE_MS', { get() { return FIND_DEBOUNCE_MS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'FIND_MARK_MAX_ROWS', { get() { return FIND_MARK_MAX_ROWS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxUndo', { get() { return ctxUndo; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxRedo', { get() { return ctxRedo; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxFind', { get() { return ctxFind; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxReplace', { get() { return ctxReplace; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxGotoLine', { get() { return ctxGotoLine; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxQuickPick', { get() { return ctxQuickPick; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxOpenFolder', { get() { return ctxOpenFolder; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxAiCorrect', { get() { return ctxAiCorrect; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxCommandBar', { get() { return ctxCommandBar; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxConvertMermaid', { get() { return ctxConvertMermaid; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxMermaidToImage', { get() { return ctxMermaidToImage; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxCopyRichText', { get() { return ctxCopyRichText; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxSettings', { get() { return ctxSettings; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxZen', { get() { return ctxZen; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxFullscreen', { get() { return ctxFullscreen; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ctxVoiceInput', { get() { return ctxVoiceInput; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'refocusEditor', { get() { return refocusEditor; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'onWheelZoom', { get() { return onWheelZoom; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'setWheelZoomActive', { get() { return setWheelZoomActive; }, enumerable: true, configurable: true });
      SykiApp.resetQuickPickSessionCache = resetQuickPickSessionCache;
      SykiApp.basicPaletteCommands = basicPaletteCommands;
      SykiApp.bindQuickPickModalControlsOnce = bindQuickPickModalControlsOnce;
      SykiApp.openQuickPick = openQuickPick;
      SykiApp.isQuickPickHeadingFilterActive = isQuickPickHeadingFilterActive;
      SykiApp.buildQuickPickHeadingItems = buildQuickPickHeadingItems;
      SykiApp.getQuickPickFilteredItems = getQuickPickFilteredItems;
      SykiApp.closeQuickPick = closeQuickPick;
      SykiApp.updateQuickPickSelection = updateQuickPickSelection;
      SykiApp.renderQuickPickList = renderQuickPickList;
      SykiApp.charMirrorWindowStart = charMirrorWindowStart;
      SykiApp.caretLineTooLong = caretLineTooLong;
      SykiApp.estimateSkippedHeight = estimateSkippedHeight;
      SykiApp.probeCharMirrorRowPitch = probeCharMirrorRowPitch;
      SykiApp.getCharPixelCoords = getCharPixelCoords;
      SykiApp.getCharPixelTop = getCharPixelTop;
      SykiApp.keepCoordsInView = keepCoordsInView;
      SykiApp.revealCaretInHugeNote = revealCaretInHugeNote;
      SykiApp.hideCursorAura = hideCursorAura;
      SykiApp.triggerCursorAuraDebounced = triggerCursorAuraDebounced;
      SykiApp.showCursorAura = showCursorAura;
      SykiApp.getSearchSeed = getSearchSeed;
      SykiApp.isPreviewFindActive = isPreviewFindActive;
      SykiApp.clearPreviewFindHighlights = clearPreviewFindHighlights;
      SykiApp.clearEditorFindHighlights = clearEditorFindHighlights;
      SykiApp.syncEditorFindHighlights = syncEditorFindHighlights;
      SykiApp.scrollEditorMatchIntoView = scrollEditorMatchIntoView;
      SykiApp.syncFindScopeIndicator = syncFindScopeIndicator;
      SykiApp.scrollPreviewMatchIntoView = scrollPreviewMatchIntoView;
      SykiApp.syncReplaceRowExpanded = syncReplaceRowExpanded;
      SykiApp.bindFindReplaceBarOnce = bindFindReplaceBarOnce;
      SykiApp.ensureFindReplaceBarHydrated = ensureFindReplaceBarHydrated;
      SykiApp.openFindBar = openFindBar;
      SykiApp.clearFindCountError = clearFindCountError;
      SykiApp.setFindCountRegexError = setFindCountRegexError;
      SykiApp.closeFindBar = closeFindBar;
      SykiApp.toggleReplaceRow = toggleReplaceRow;
      SykiApp.searchMatchesDebounced = searchMatchesDebounced;
      SykiApp.flushPendingSearch = flushPendingSearch;
      SykiApp.cancelPendingSearch = cancelPendingSearch;
      SykiApp.ensureFreshMatches = ensureFreshMatches;
      SykiApp.searchMatches = searchMatches;
      SykiApp.goToMatch = goToMatch;
      SykiApp.isFocusInFindBar = isFocusInFindBar;
      SykiApp.findMarkRects = findMarkRects;
      SykiApp.hideFindMark = hideFindMark;
      SykiApp.showFindMark = showFindMark;
      SykiApp.stepFindMatch = stepFindMatch;
      SykiApp.findNext = findNext;
      SykiApp.findPrev = findPrev;
      SykiApp.replaceOne = replaceOne;
      SykiApp.replaceAll = replaceAll;
      SykiApp.mirrorEditorText = mirrorEditorText;
      SykiApp.changedSpan = changedSpan;
      SykiApp.bindFindReplaceListeners = bindFindReplaceListeners;
      SykiApp.copyTextToClipboard = copyTextToClipboard;
      SykiApp.applyChromeLayout = applyChromeLayout;
      SykiApp.renderLayoutEditors = renderLayoutEditors;
      SykiApp.layoutSectionOpen = layoutSectionOpen;
      SykiApp.bindGotoLineModalControlsOnce = bindGotoLineModalControlsOnce;
      SykiApp.openGotoLineModal = openGotoLineModal;
      SykiApp.closeGotoLineModal = closeGotoLineModal;
      SykiApp.gotoLineNumber = gotoLineNumber;
      SykiApp.flashEditorLine = flashEditorLine;
      SykiApp.executeGotoLine = executeGotoLine;
      SykiApp.getOutlineSourceContent = getOutlineSourceContent;
      SykiApp.findAnchorElementInPane = findAnchorElementInPane;
      SykiApp.suppressPreviewScrollSync = suppressPreviewScrollSync;
      SykiApp.scrollPreviewToAnchor = scrollPreviewToAnchor;
      SykiApp.jumpToHeading = jumpToHeading;
      SykiApp.oneLineFailure = oneLineFailure;
      SykiApp.backendErrorCode = backendErrorCode;
      SykiApp.ensureSearchWorkbench = ensureSearchWorkbench;
      SykiApp.openScrapsSearchModal = openScrapsSearchModal;
      SykiApp.refreshTabFromDisk = refreshTabFromDisk;
      SykiApp.openExternalNotePayload = openExternalNotePayload;
      SykiApp.isDialogOpen = isDialogOpen;
      SykiApp.hasUnmodifiedCharShortcut = hasUnmodifiedCharShortcut;
      SykiApp.forgetContextTabUnlessOnTab = forgetContextTabUnlessOnTab;
      SykiApp.resolveContextMenuEditor = resolveContextMenuEditor;
      SykiApp.showTabsSubmenu = showTabsSubmenu;
      SykiApp.hideTabsSubmenu = hideTabsSubmenu;
      SykiApp.bindDeferredMenuSubmenus = bindDeferredMenuSubmenus;
      SykiApp.showFormatSubmenu = showFormatSubmenu;
      SykiApp.hideFormatSubmenu = hideFormatSubmenu;
      SykiApp.bindDeferredFormatSubmenu = bindDeferredFormatSubmenu;
      SykiApp.syncTabsSubmenu = syncTabsSubmenu;
      SykiApp.ensureContextMenuHydrated = ensureContextMenuHydrated;
      SykiApp.ensureTabContextMenuHydrated = ensureTabContextMenuHydrated;
      SykiApp.ensureAgentTabContextMenuHydrated = ensureAgentTabContextMenuHydrated;
      SykiApp.ensureStatusContextMenuHydrated = ensureStatusContextMenuHydrated;
      SykiApp.isAnyContextMenuOpen = isAnyContextMenuOpen;
      SykiApp.positionContextMenu = positionContextMenu;
      SykiApp.hideAllContextMenus = hideAllContextMenus;
      SykiApp.summarizeTerminalOutputToLeftNote = summarizeTerminalOutputToLeftNote;
      SykiApp.ensureAgentBridge = ensureAgentBridge;
      SykiApp.openContextMenuForTarget = openContextMenuForTarget;
      SykiApp.bindDeferredContextMenuActions = bindDeferredContextMenuActions;
      SykiApp.bindSecondaryHeaderListeners = bindSecondaryHeaderListeners;
      SykiApp.bindDeferredPopovers = bindDeferredPopovers;
      SykiApp.bindZoomPopover = bindZoomPopover;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
