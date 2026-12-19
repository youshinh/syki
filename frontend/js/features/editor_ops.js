// syki feature module: editor_ops
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.editorOps = function init_editor_ops(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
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
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        quickPickItems: { get() { return quickPickItems; }, set(v) { quickPickItems = v; }, enumerable: true, configurable: true },
        quickPickRenderedItems: { get() { return quickPickRenderedItems; }, set(v) { quickPickRenderedItems = v; }, enumerable: true, configurable: true },
        quickPickRenderedEls: { get() { return quickPickRenderedEls; }, set(v) { quickPickRenderedEls = v; }, enumerable: true, configurable: true },
        quickPickSelectedIndex: { get() { return quickPickSelectedIndex; }, set(v) { quickPickSelectedIndex = v; }, enumerable: true, configurable: true },
        quickPickMode: { get() { return quickPickMode; }, set(v) { quickPickMode = v; }, enumerable: true, configurable: true },
        quickPickHeadingsLoading: { get() { return quickPickHeadingsLoading; }, set(v) { quickPickHeadingsLoading = v; }, enumerable: true, configurable: true },
        quickPickHeadingCache: { get() { return quickPickHeadingCache; }, set(v) { quickPickHeadingCache = v; }, enumerable: true, configurable: true },
        quickPickBound: { get() { return quickPickBound; }, set(v) { quickPickBound = v; }, enumerable: true, configurable: true },
        quickPickCombobox: { get() { return quickPickCombobox; }, set(v) { quickPickCombobox = v; }, enumerable: true, configurable: true },
        findMatches: { get() { return findMatches; }, set(v) { findMatches = v; }, enumerable: true, configurable: true },
        findSearchedText: { get() { return findSearchedText; }, set(v) { findSearchedText = v; }, enumerable: true, configurable: true },
        currentMatchIndex: { get() { return currentMatchIndex; }, set(v) { currentMatchIndex = v; }, enumerable: true, configurable: true },
        isCaseSensitive: { get() { return isCaseSensitive; }, set(v) { isCaseSensitive = v; }, enumerable: true, configurable: true },
        isWholeWord: { get() { return isWholeWord; }, set(v) { isWholeWord = v; }, enumerable: true, configurable: true },
        isRegex: { get() { return isRegex; }, set(v) { isRegex = v; }, enumerable: true, configurable: true },
        findBarEpoch: { get() { return findBarEpoch; }, set(v) { findBarEpoch = v; }, enumerable: true, configurable: true },
        previewFindMatches: { get() { return previewFindMatches; }, set(v) { previewFindMatches = v; }, enumerable: true, configurable: true },
        hasPreviewFindHighlights: { get() { return hasPreviewFindHighlights; }, set(v) { hasPreviewFindHighlights = v; }, enumerable: true, configurable: true },
        findReplaceBarBound: { get() { return findReplaceBarBound; }, set(v) { findReplaceBarBound = v; }, enumerable: true, configurable: true },
        findSearchTimer: { get() { return findSearchTimer; }, set(v) { findSearchTimer = v; }, enumerable: true, configurable: true },
        findMark: { get() { return findMark; }, set(v) { findMark = v; }, enumerable: true, configurable: true },
        gotoLineBound: { get() { return gotoLineBound; }, set(v) { gotoLineBound = v; }, enumerable: true, configurable: true },
        outlineScrollSyncTimer: { get() { return outlineScrollSyncTimer; }, set(v) { outlineScrollSyncTimer = v; }, enumerable: true, configurable: true },
        searchWorkbench: { get() { return searchWorkbench; }, set(v) { searchWorkbench = v; }, enumerable: true, configurable: true },
        resetQuickPickSessionCache: { get() { return resetQuickPickSessionCache; }, enumerable: true, configurable: true },
        basicPaletteCommands: { get() { return basicPaletteCommands; }, enumerable: true, configurable: true },
        bindQuickPickModalControlsOnce: { get() { return bindQuickPickModalControlsOnce; }, enumerable: true, configurable: true },
        openQuickPick: { get() { return openQuickPick; }, enumerable: true, configurable: true },
        isQuickPickHeadingFilterActive: { get() { return isQuickPickHeadingFilterActive; }, enumerable: true, configurable: true },
        buildQuickPickHeadingItems: { get() { return buildQuickPickHeadingItems; }, enumerable: true, configurable: true },
        getQuickPickFilteredItems: { get() { return getQuickPickFilteredItems; }, enumerable: true, configurable: true },
        closeQuickPick: { get() { return closeQuickPick; }, enumerable: true, configurable: true },
        updateQuickPickSelection: { get() { return updateQuickPickSelection; }, enumerable: true, configurable: true },
        renderQuickPickList: { get() { return renderQuickPickList; }, enumerable: true, configurable: true },
        CHAR_MIRROR_FULL_LIMIT: { get() { return CHAR_MIRROR_FULL_LIMIT; }, enumerable: true, configurable: true },
        CHAR_MIRROR_WINDOW_LINES: { get() { return CHAR_MIRROR_WINDOW_LINES; }, enumerable: true, configurable: true },
        CHAR_MIRROR_WINDOW_CHARS: { get() { return CHAR_MIRROR_WINDOW_CHARS; }, enumerable: true, configurable: true },
        charMirrorWindowStart: { get() { return charMirrorWindowStart; }, enumerable: true, configurable: true },
        caretLineTooLong: { get() { return caretLineTooLong; }, enumerable: true, configurable: true },
        estimateSkippedHeight: { get() { return estimateSkippedHeight; }, enumerable: true, configurable: true },
        probeCharMirrorRowPitch: { get() { return probeCharMirrorRowPitch; }, enumerable: true, configurable: true },
        getCharPixelCoords: { get() { return getCharPixelCoords; }, enumerable: true, configurable: true },
        getCharPixelTop: { get() { return getCharPixelTop; }, enumerable: true, configurable: true },
        keepCoordsInView: { get() { return keepCoordsInView; }, enumerable: true, configurable: true },
        revealCaretInHugeNote: { get() { return revealCaretInHugeNote; }, enumerable: true, configurable: true },
        hideCursorAura: { get() { return hideCursorAura; }, enumerable: true, configurable: true },
        triggerCursorAuraDebounced: { get() { return triggerCursorAuraDebounced; }, enumerable: true, configurable: true },
        showCursorAura: { get() { return showCursorAura; }, enumerable: true, configurable: true },
        getSearchSeed: { get() { return getSearchSeed; }, enumerable: true, configurable: true },
        isPreviewFindActive: { get() { return isPreviewFindActive; }, enumerable: true, configurable: true },
        clearPreviewFindHighlights: { get() { return clearPreviewFindHighlights; }, enumerable: true, configurable: true },
        clearEditorFindHighlights: { get() { return clearEditorFindHighlights; }, enumerable: true, configurable: true },
        syncEditorFindHighlights: { get() { return syncEditorFindHighlights; }, enumerable: true, configurable: true },
        scrollEditorMatchIntoView: { get() { return scrollEditorMatchIntoView; }, enumerable: true, configurable: true },
        syncFindScopeIndicator: { get() { return syncFindScopeIndicator; }, enumerable: true, configurable: true },
        scrollPreviewMatchIntoView: { get() { return scrollPreviewMatchIntoView; }, enumerable: true, configurable: true },
        syncReplaceRowExpanded: { get() { return syncReplaceRowExpanded; }, enumerable: true, configurable: true },
        bindFindReplaceBarOnce: { get() { return bindFindReplaceBarOnce; }, enumerable: true, configurable: true },
        ensureFindReplaceBarHydrated: { get() { return ensureFindReplaceBarHydrated; }, enumerable: true, configurable: true },
        openFindBar: { get() { return openFindBar; }, enumerable: true, configurable: true },
        clearFindCountError: { get() { return clearFindCountError; }, enumerable: true, configurable: true },
        setFindCountRegexError: { get() { return setFindCountRegexError; }, enumerable: true, configurable: true },
        closeFindBar: { get() { return closeFindBar; }, enumerable: true, configurable: true },
        toggleReplaceRow: { get() { return toggleReplaceRow; }, enumerable: true, configurable: true },
        FIND_DEBOUNCE_MS: { get() { return FIND_DEBOUNCE_MS; }, enumerable: true, configurable: true },
        searchMatchesDebounced: { get() { return searchMatchesDebounced; }, enumerable: true, configurable: true },
        flushPendingSearch: { get() { return flushPendingSearch; }, enumerable: true, configurable: true },
        cancelPendingSearch: { get() { return cancelPendingSearch; }, enumerable: true, configurable: true },
        ensureFreshMatches: { get() { return ensureFreshMatches; }, enumerable: true, configurable: true },
        searchMatches: { get() { return searchMatches; }, enumerable: true, configurable: true },
        goToMatch: { get() { return goToMatch; }, enumerable: true, configurable: true },
        isFocusInFindBar: { get() { return isFocusInFindBar; }, enumerable: true, configurable: true },
        findMarkRects: { get() { return findMarkRects; }, enumerable: true, configurable: true },
        FIND_MARK_MAX_ROWS: { get() { return FIND_MARK_MAX_ROWS; }, enumerable: true, configurable: true },
        hideFindMark: { get() { return hideFindMark; }, enumerable: true, configurable: true },
        showFindMark: { get() { return showFindMark; }, enumerable: true, configurable: true },
        stepFindMatch: { get() { return stepFindMatch; }, enumerable: true, configurable: true },
        findNext: { get() { return findNext; }, enumerable: true, configurable: true },
        findPrev: { get() { return findPrev; }, enumerable: true, configurable: true },
        replaceOne: { get() { return replaceOne; }, enumerable: true, configurable: true },
        replaceAll: { get() { return replaceAll; }, enumerable: true, configurable: true },
        mirrorEditorText: { get() { return mirrorEditorText; }, enumerable: true, configurable: true },
        changedSpan: { get() { return changedSpan; }, enumerable: true, configurable: true },
        bindFindReplaceListeners: { get() { return bindFindReplaceListeners; }, enumerable: true, configurable: true },
        copyTextToClipboard: { get() { return copyTextToClipboard; }, enumerable: true, configurable: true },
        applyChromeLayout: { get() { return applyChromeLayout; }, enumerable: true, configurable: true },
        renderLayoutEditors: { get() { return renderLayoutEditors; }, enumerable: true, configurable: true },
        layoutSectionOpen: { get() { return layoutSectionOpen; }, enumerable: true, configurable: true },
        bindGotoLineModalControlsOnce: { get() { return bindGotoLineModalControlsOnce; }, enumerable: true, configurable: true },
        openGotoLineModal: { get() { return openGotoLineModal; }, enumerable: true, configurable: true },
        closeGotoLineModal: { get() { return closeGotoLineModal; }, enumerable: true, configurable: true },
        gotoLineNumber: { get() { return gotoLineNumber; }, enumerable: true, configurable: true },
        flashEditorLine: { get() { return flashEditorLine; }, enumerable: true, configurable: true },
        executeGotoLine: { get() { return executeGotoLine; }, enumerable: true, configurable: true },
        getOutlineSourceContent: { get() { return getOutlineSourceContent; }, enumerable: true, configurable: true },
        findAnchorElementInPane: { get() { return findAnchorElementInPane; }, enumerable: true, configurable: true },
        suppressPreviewScrollSync: { get() { return suppressPreviewScrollSync; }, enumerable: true, configurable: true },
        scrollPreviewToAnchor: { get() { return scrollPreviewToAnchor; }, enumerable: true, configurable: true },
        jumpToHeading: { get() { return jumpToHeading; }, enumerable: true, configurable: true },
        oneLineFailure: { get() { return oneLineFailure; }, enumerable: true, configurable: true },
        backendErrorCode: { get() { return backendErrorCode; }, enumerable: true, configurable: true },
        ensureSearchWorkbench: { get() { return ensureSearchWorkbench; }, enumerable: true, configurable: true },
        openScrapsSearchModal: { get() { return openScrapsSearchModal; }, enumerable: true, configurable: true },
        refreshTabFromDisk: { get() { return refreshTabFromDisk; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
