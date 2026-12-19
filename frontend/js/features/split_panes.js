// syki feature module: split_panes
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.splitPanes = function init_split_panes(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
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
    if (pane && typeof window !== 'undefined' && window.PreviewIncremental && typeof window.PreviewIncremental.flushPendingMount === 'function') {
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
        window.PreviewIncremental &&
        typeof window.PreviewIncremental.isPaneReusable === 'function' &&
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
      const hasPending = !!(window.PreviewIncremental && typeof window.PreviewIncremental.hasPendingMount === 'function' && window.PreviewIncremental.hasPendingMount(previewPane));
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
  function applySplitRatio() {
    if (!isSplitMode) return;
    const VL = window.ViewLayout;
    editorPane.style.flex = VL ? `0 0 ${VL.basisOf(splitRatio, '--split-w')}` : `0 0 ${(splitRatio * 100).toFixed(2)}%`;
    if (secondaryPane) secondaryPane.style.flex = `1 1 0`;
    if (VL && paneResizer && typeof paneResizer.setAttribute === 'function') paneResizer.setAttribute('aria-valuenow', String(VL.percentOf(splitRatio)));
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

  let secondaryPaneBound = false;
  let startSecondaryPrint = null;
  let gutterResizeObserver = null;

  function bindSecondaryPaneOnce() {
    if (secondaryPaneBound) return;
    const sp = document.getElementById('secondary-pane');
    if (!sp) return;
    secondaryPaneBound = true;
    secondaryPane = sp;
    secondaryPaneHeader = document.getElementById('secondary-pane-header');
    secondaryPaneTitle = document.getElementById('secondary-pane-title');
    btnSecondarySync = document.getElementById('btn-secondary-sync');
    btnSecondaryMode = document.getElementById('btn-secondary-mode');
    btnSecondaryAgent = document.getElementById('btn-secondary-agent');
    btnSecondaryPrint = document.getElementById('btn-secondary-print');
    btnSecondaryOverflow = document.getElementById('btn-secondary-overflow');
    btnSecondaryClose = document.getElementById('btn-secondary-close');
    secondaryPreviewBadge = document.getElementById('secondary-preview-badge');
    secondaryEditorPane = document.getElementById('secondary-editor-pane');
    secondaryLineNumbers = document.getElementById('secondary-line-numbers');
    const rawSec = document.getElementById('editor-secondary');
    editorSecondary = (rawSec && window.VirtualEditor && typeof window.VirtualEditor.mount === 'function')
      ? window.VirtualEditor.mount(rawSec)
      : rawSec;
    secondaryPreviewPane = document.getElementById('secondary-preview-pane');
    secondaryAgentPane = document.getElementById('secondary-agent-pane');

    if (typeof bindSecondaryPreviewListeners === 'function') bindSecondaryPreviewListeners();
    if (typeof bindSecondaryEditorListeners === 'function') bindSecondaryEditorListeners();
    if (typeof bindSecondaryVirtualGutter === 'function') bindSecondaryVirtualGutter();
    if (typeof bindSecondaryHeaderListeners === 'function') bindSecondaryHeaderListeners();
    if (typeof bindSecondaryOverflowAndResize === 'function') bindSecondaryOverflowAndResize();
    if (typeof applyFontSize === 'function' && typeof currentFontSize === 'number') {
      applyFontSize(currentFontSize, false);
    }
    if (gutterResizeObserver && editorSecondary) {
      gutterResizeObserver.observe(editorSecondary);
    }
    if (window.A11y && typeof window.A11y.syncEditorExitHint === 'function') {
      window.A11y.syncEditorExitHint(document);
    }
  }

  async function ensureSecondaryPaneHydrated() {
    if (secondaryPaneBound && secondaryPane) return secondaryPane;
    await ensureModalHydrated('secondary-pane', 'partials/secondary-pane.html', bindSecondaryPaneOnce, {
      container: 'workspace',
      insertAfter: 'pane-resizer'
    });
    return secondaryPane;
  }

  // Open / Switch Split Editor (Right Pane)
  async function openSplitEditor(tabId) {
    clearGhostText();
    await ensureSecondaryPaneHydrated();
    if (!secondaryPane) return;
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
    await ensureSecondaryPaneHydrated();
    if (!secondaryPane) return;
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

    exitPrimaryPreviewForSplit();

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
    const o = opts || {};
    clearGhostText();
    await ensureSecondaryPaneHydrated();
    if (!secondaryPane) return;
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
    updateStatusBar();

    await ensureFeature('terminal');
    ensureAgentBridge();
    const ctrl = ensureAgentController();
    if (ctrl && secondaryAgentPane) {
      await ctrl.openPane(secondaryAgentPane, {
        preserveFocus: !!o.preserveFocus,
        skipLauncher: !!o.skipLauncher,
        pendingPrompt: typeof o.pendingPrompt === 'string' ? o.pendingPrompt : ''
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
    if (window.A11y && typeof window.A11y.unregisterDialog === 'function') {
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
      if (typeof showToast === 'function') {
        showToast(t('agentNoMermaidFound', 'No Mermaid block found in recent terminal output'));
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
      if (window.A11y && typeof window.A11y.unregisterDialog === 'function') {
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
    overlay.appendChild(body);
    secondaryAgentPane.appendChild(overlay);

    if (window.A11y && typeof window.A11y.registerDialog === 'function') {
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
        if (window.mermaid && typeof window.mermaid.render === 'function') {
          const tone = applyMermaidTone();
          let drawn = /^\s*(?:%%[^\n]*\n\s*)*mindmap\b/i.test(code) ? sanitizeMermaidSubgraphs(code) : code;
          if (window.MermaidTone && typeof window.MermaidTone.applyFlowDirection === 'function') {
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
          if (window.MermaidTone && typeof window.MermaidTone.decorate === 'function') {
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

    syncSecondaryPrintButton();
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
      if (typeof syncTabContent === 'function') syncTabContent(secTab);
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
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorSecondary);
    if (window.LineGutter && window.LineGutter.onReconcile) window.LineGutter.onReconcile(editorSecondary, onSecondaryGutterReconcile);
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
    const frameTitle = (window.A11y && typeof window.A11y.buildHtmlPreviewTitle === 'function')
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
    if (window.ImageDraw && typeof window.ImageDraw.flushActiveDrawings === 'function') {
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
      if (window.A11y && typeof window.A11y.enhancePreviewRoot === 'function') {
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
      if (shouldDeduplicateHeadings && window.PreviewMarkdown && typeof window.PreviewMarkdown.deduplicateHeadingIds === 'function') {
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

        if (window.A11y && typeof window.A11y.enhancePreviewRoot === 'function') {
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
            loadImageDrawing: (p, dir) => (window.backend && typeof window.backend.loadImageDrawing === 'function')
              ? window.backend.loadImageDrawing(p, dir || noteDir || '')
              : Promise.resolve(null),
            saveImageDrawing: (p, j, dir) => (window.backend && typeof window.backend.saveImageDrawing === 'function')
              ? window.backend.saveImageDrawing(p, j, dir || noteDir || '')
              : Promise.resolve(false),
            copyCanvasToClipboard: writeCanvasPngToClipboard,
            showToast: (msg) => showMessage(msg, 2500)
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
              if (window.MermaidTone && typeof window.MermaidTone.applyFlowDirection === 'function') {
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
    if (window.PreviewIncremental && typeof window.PreviewIncremental.renderPane === 'function') {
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
    clearPreviewFindHighlights();
    flushActiveImageDrawings(previewPane);
    const activeTab = getActiveTab();
    const tabPath = (activeTab && (activeTab.path || activeTab.title)) || '';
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
  }

  async function renderSecondaryPreview() {
    if (!isSplitMode || secondaryViewMode !== 'preview') return;
    flushActiveImageDrawings(secondaryPreviewPane);
    const secTab = getTab(secondaryTabId) || getActiveTab();
    if (!secTab) return;
    if (typeof syncTabContent === 'function') syncTabContent(secTab);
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
        // If relative path and clicked pane's tab has a file path, resolve against that tab's folder
        const curTab = typeof getTab === 'function'
          ? (pane === secondaryPreviewPane
            ? (getTab(secondaryTabId) || getActiveTab())
            : getTab(activeTabId))
          : getActiveTab();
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
        flushPreviewMountIfPending(printTarget().pane);
        restore = await window.PrintPreview.prepare(printTarget().pane, {
          resetMermaid: resetMermaid,
          styleOpts: { textStyle: getMermaidStyleOpts().textStyle }
        });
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
          prepare: () => {
            const target = printTarget().pane;
            flushPreviewMountIfPending(target);
            return window.PrintPreview.prepare(target, {
              resetMermaid: resetMermaid,
              styleOpts: { textStyle: getMermaidStyleOpts().textStyle }
            });
          },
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
      cached.eLen === eLen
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
      sectionOffsets.push({ startLine: startLine, previewY: topInPane < 0 ? 0 : topInPane });
    }

    let anchors = null;
    if (sectionOffsets.length > 0) {
      const eStyle = getComputedStyle(editorEl);
      const ePadY = (parseFloat(eStyle.paddingTop) || 0) + (parseFloat(eStyle.paddingBottom) || 0);
      const rawLineHeight = parseFloat(eStyle.lineHeight) || ((parseFloat(eStyle.fontSize) || 14) * 1.6);
      const totalLines = countTextLines(editorEl.value);
      const contentHeight = Math.max(1, eScrollH - ePadY);
      const avgLineHeight = totalLines > 0 ? (contentHeight / totalLines) : rawLineHeight;
      anchors = window.PreviewIncremental.buildScrollAnchors(
        sectionOffsets,
        avgLineHeight > 0 ? avgLineHeight : rawLineHeight,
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
            if (anchors && window.PreviewIncremental && typeof window.PreviewIncremental.interpolateScroll === 'function') {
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
            if (anchors && window.PreviewIncremental && typeof window.PreviewIncremental.interpolateScroll === 'function') {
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
    if (window.SykiPlatform && typeof window.SykiPlatform.escapeHtml === 'function') {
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
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        currentView: { get() { return currentView; }, set(v) { currentView = v; }, enumerable: true, configurable: true },
        deskWatch: { get() { return deskWatch; }, set(v) { deskWatch = v; }, enumerable: true, configurable: true },
        deskWheelOn: { get() { return deskWheelOn; }, set(v) { deskWheelOn = v; }, enumerable: true, configurable: true },
        previewPaneTabId: { get() { return previewPaneTabId; }, set(v) { previewPaneTabId = v; }, enumerable: true, configurable: true },
        secondaryPaneBound: { get() { return secondaryPaneBound; }, set(v) { secondaryPaneBound = v; }, enumerable: true, configurable: true },
        startSecondaryPrint: { get() { return startSecondaryPrint; }, set(v) { startSecondaryPrint = v; }, enumerable: true, configurable: true },
        gutterResizeObserver: { get() { return gutterResizeObserver; }, set(v) { gutterResizeObserver = v; }, enumerable: true, configurable: true },
        agentMermaidOverlayOpener: { get() { return agentMermaidOverlayOpener; }, set(v) { agentMermaidOverlayOpener = v; }, enumerable: true, configurable: true },
        agentMermaidOverlayTitleSeq: { get() { return agentMermaidOverlayTitleSeq; }, set(v) { agentMermaidOverlayTitleSeq = v; }, enumerable: true, configurable: true },
        livePreviewTimer: { get() { return livePreviewTimer; }, set(v) { livePreviewTimer = v; }, enumerable: true, configurable: true },
        livePreviewCostMs: { get() { return livePreviewCostMs; }, set(v) { livePreviewCostMs = v; }, enumerable: true, configurable: true },
        lastOwnInputAt: { get() { return lastOwnInputAt; }, set(v) { lastOwnInputAt = v; }, enumerable: true, configurable: true },
        ownInputTracked: { get() { return ownInputTracked; }, set(v) { ownInputTracked = v; }, enumerable: true, configurable: true },
        printPanelOpen: { get() { return printPanelOpen; }, set(v) { printPanelOpen = v; }, enumerable: true, configurable: true },
        rpcPrintBusy: { get() { return rpcPrintBusy; }, set(v) { rpcPrintBusy = v; }, enumerable: true, configurable: true },
        isSyncingEditorScroll: { get() { return isSyncingEditorScroll; }, set(v) { isSyncingEditorScroll = v; }, enumerable: true, configurable: true },
        isSyncingPreviewScroll: { get() { return isSyncingPreviewScroll; }, set(v) { isSyncingPreviewScroll = v; }, enumerable: true, configurable: true },
        editorScrollRaf: { get() { return editorScrollRaf; }, set(v) { editorScrollRaf = v; }, enumerable: true, configurable: true },
        previewUserActive: { get() { return previewUserActive; }, set(v) { previewUserActive = v; }, enumerable: true, configurable: true },
        previewUserTimer: { get() { return previewUserTimer; }, set(v) { previewUserTimer = v; }, enumerable: true, configurable: true },
        previewScrollRaf: { get() { return previewScrollRaf; }, set(v) { previewScrollRaf = v; }, enumerable: true, configurable: true },
        isAcceptingGhost: { get() { return isAcceptingGhost; }, set(v) { isAcceptingGhost = v; }, enumerable: true, configurable: true },
        ghostInnerEl: { get() { return ghostInnerEl; }, set(v) { ghostInnerEl = v; }, enumerable: true, configurable: true },
        ghostPrefixSpan: { get() { return ghostPrefixSpan; }, set(v) { ghostPrefixSpan = v; }, enumerable: true, configurable: true },
        ghostSuggestionSpan: { get() { return ghostSuggestionSpan; }, set(v) { ghostSuggestionSpan = v; }, enumerable: true, configurable: true },
        ghostPrefixText: { get() { return ghostPrefixText; }, set(v) { ghostPrefixText = v; }, enumerable: true, configurable: true },
        ghostGutter: { get() { return ghostGutter; }, set(v) { ghostGutter = v; }, enumerable: true, configurable: true },
        ghostGutterMeasured: { get() { return ghostGutterMeasured; }, set(v) { ghostGutterMeasured = v; }, enumerable: true, configurable: true },
        ghostGutterRafId: { get() { return ghostGutterRafId; }, set(v) { ghostGutterRafId = v; }, enumerable: true, configurable: true },
        pendingAutocomplete: { get() { return pendingAutocomplete; }, set(v) { pendingAutocomplete = v; }, enumerable: true, configurable: true },
        ghostHasDom: { get() { return ghostHasDom; }, set(v) { ghostHasDom = v; }, enumerable: true, configurable: true },
        pendingImeRetype: { get() { return pendingImeRetype; }, set(v) { pendingImeRetype = v; }, enumerable: true, configurable: true },
        imeRetypeSeq: { get() { return imeRetypeSeq; }, set(v) { imeRetypeSeq = v; }, enumerable: true, configurable: true },
        imeKeyLog: { get() { return imeKeyLog; }, set(v) { imeKeyLog = v; }, enumerable: true, configurable: true },
        applyViewMode: { get() { return applyViewMode; }, enumerable: true, configurable: true },
        watchDesk: { get() { return watchDesk; }, enumerable: true, configurable: true },
        setDeskWheel: { get() { return setDeskWheel; }, enumerable: true, configurable: true },
        isDesk: { get() { return isDesk; }, enumerable: true, configurable: true },
        onDeskPointerOver: { get() { return onDeskPointerOver; }, enumerable: true, configurable: true },
        onDeskPointerLeave: { get() { return onDeskPointerLeave; }, enumerable: true, configurable: true },
        onDeskWheel: { get() { return onDeskWheel; }, enumerable: true, configurable: true },
        clearHiddenPreviewPane: { get() { return clearHiddenPreviewPane; }, enumerable: true, configurable: true },
        flushPreviewMountIfPending: { get() { return flushPreviewMountIfPending; }, enumerable: true, configurable: true },
        togglePreview: { get() { return togglePreview; }, enumerable: true, configurable: true },
        applySplitRatio: { get() { return applySplitRatio; }, enumerable: true, configurable: true },
        initPaneResizer: { get() { return initPaneResizer; }, enumerable: true, configurable: true },
        bindSecondaryPaneOnce: { get() { return bindSecondaryPaneOnce; }, enumerable: true, configurable: true },
        ensureSecondaryPaneHydrated: { get() { return ensureSecondaryPaneHydrated; }, enumerable: true, configurable: true },
        openSplitEditor: { get() { return openSplitEditor; }, enumerable: true, configurable: true },
        openPreviewToSide: { get() { return openPreviewToSide; }, enumerable: true, configurable: true },
        closeSecondaryPane: { get() { return closeSecondaryPane; }, enumerable: true, configurable: true },
        toggleSplitMode: { get() { return toggleSplitMode; }, enumerable: true, configurable: true },
        ensureAgentController: { get() { return ensureAgentController; }, enumerable: true, configurable: true },
        syncAgentRunningBadge: { get() { return syncAgentRunningBadge; }, enumerable: true, configurable: true },
        openAgentPane: { get() { return openAgentPane; }, enumerable: true, configurable: true },
        toggleAgentPane: { get() { return toggleAgentPane; }, enumerable: true, configurable: true },
        closeAgentMermaidOverlay: { get() { return closeAgentMermaidOverlay; }, enumerable: true, configurable: true },
        showAgentMermaidOverlay: { get() { return showAgentMermaidOverlay; }, enumerable: true, configurable: true },
        syncSecondaryPrintButton: { get() { return syncSecondaryPrintButton; }, enumerable: true, configurable: true },
        updateSecondaryPane: { get() { return updateSecondaryPane; }, enumerable: true, configurable: true },
        onSecondaryGutterReconcile: { get() { return onSecondaryGutterReconcile; }, enumerable: true, configurable: true },
        updateSecondaryLineNumbers: { get() { return updateSecondaryLineNumbers; }, enumerable: true, configurable: true },
        livePreviewDelay: { get() { return livePreviewDelay; }, enumerable: true, configurable: true },
        debouncedLivePreview: { get() { return debouncedLivePreview; }, enumerable: true, configurable: true },
        HTML_LINK_ACTIVATION_MS: { get() { return HTML_LINK_ACTIVATION_MS; }, enumerable: true, configurable: true },
        trackOwnInput: { get() { return trackOwnInput; }, enumerable: true, configurable: true },
        decideHtmlPreviewLink: { get() { return decideHtmlPreviewLink; }, enumerable: true, configurable: true },
        openExternalFromHtmlPreview: { get() { return openExternalFromHtmlPreview; }, enumerable: true, configurable: true },
        unwrapFencedHtmlDocument: { get() { return unwrapFencedHtmlDocument; }, enumerable: true, configurable: true },
        isTableDocument: { get() { return isTableDocument; }, enumerable: true, configurable: true },
        isHtmlDocument: { get() { return isHtmlDocument; }, enumerable: true, configurable: true },
        HTML_PREVIEW_IMG_MAX: { get() { return HTML_PREVIEW_IMG_MAX; }, enumerable: true, configurable: true },
        HTML_PREVIEW_IMG_BYTES: { get() { return HTML_PREVIEW_IMG_BYTES; }, enumerable: true, configurable: true },
        HTML_PREVIEW_IMG_TOTAL: { get() { return HTML_PREVIEW_IMG_TOTAL; }, enumerable: true, configurable: true },
        htmlPreviewImgCache: { get() { return htmlPreviewImgCache; }, enumerable: true, configurable: true },
        HTML_PREVIEW_IMG_TAG: { get() { return HTML_PREVIEW_IMG_TAG; }, enumerable: true, configurable: true },
        htmlPreviewImagePath: { get() { return htmlPreviewImagePath; }, enumerable: true, configurable: true },
        hasHtmlPreviewImages: { get() { return hasHtmlPreviewImages; }, enumerable: true, configurable: true },
        blobToDataUrl: { get() { return blobToDataUrl; }, enumerable: true, configurable: true },
        htmlPreviewImageData: { get() { return htmlPreviewImageData; }, enumerable: true, configurable: true },
        inlineHtmlPreviewImages: { get() { return inlineHtmlPreviewImages; }, enumerable: true, configurable: true },
        renderHtmlPreviewTo: { get() { return renderHtmlPreviewTo; }, enumerable: true, configurable: true },
        __perfKb: { get() { return __perfKb; }, enumerable: true, configurable: true },
        PREVIEW_RESPONSIVE_CHAR_LIMIT: { get() { return PREVIEW_RESPONSIVE_CHAR_LIMIT; }, enumerable: true, configurable: true },
        formatPreviewSize: { get() { return formatPreviewSize; }, enumerable: true, configurable: true },
        slicePreviewForResponsiveness: { get() { return slicePreviewForResponsiveness; }, enumerable: true, configurable: true },
        resolvePreviewBaseDir: { get() { return resolvePreviewBaseDir; }, enumerable: true, configurable: true },
        flushActiveImageDrawings: { get() { return flushActiveImageDrawings; }, enumerable: true, configurable: true },
        renderMarkdownContentTo: { get() { return renderMarkdownContentTo; }, enumerable: true, configurable: true },
        linkifyVsCodePaths: { get() { return linkifyVsCodePaths; }, enumerable: true, configurable: true },
        sanitizeMermaidSubgraphs: { get() { return sanitizeMermaidSubgraphs; }, enumerable: true, configurable: true },
        renderPreview: { get() { return renderPreview; }, enumerable: true, configurable: true },
        renderSecondaryPreview: { get() { return renderSecondaryPreview; }, enumerable: true, configurable: true },
        isUnsafePreviewLocalPath: { get() { return isUnsafePreviewLocalPath; }, enumerable: true, configurable: true },
        btnPreviewPrint: { get() { return btnPreviewPrint; }, enumerable: true, configurable: true },
        setPrintButtonsDisabled: { get() { return setPrintButtonsDisabled; }, enumerable: true, configurable: true },
        shouldSyncScroll: { get() { return shouldSyncScroll; }, enumerable: true, configurable: true },
        markPreviewUser: { get() { return markPreviewUser; }, enumerable: true, configurable: true },
        bindSecondaryPreviewListeners: { get() { return bindSecondaryPreviewListeners; }, enumerable: true, configurable: true },
        escapeHtml: { get() { return escapeHtml; }, enumerable: true, configurable: true },
        ghostSpansAttached: { get() { return ghostSpansAttached; }, enumerable: true, configurable: true },
        ensureGhostSpans: { get() { return ensureGhostSpans; }, enumerable: true, configurable: true },
        syncGhostScroll: { get() { return syncGhostScroll; }, enumerable: true, configurable: true },
        measureGhostGutter: { get() { return measureGhostGutter; }, enumerable: true, configurable: true },
        scheduleGhostGutterSync: { get() { return scheduleGhostGutterSync; }, enumerable: true, configurable: true },
        syncGhostGutter: { get() { return syncGhostGutter; }, enumerable: true, configurable: true },
        clearGhostText: { get() { return clearGhostText; }, enumerable: true, configurable: true },
        renderGhostText: { get() { return renderGhostText; }, enumerable: true, configurable: true },
        IME_RETYPE_WAIT_MS: { get() { return IME_RETYPE_WAIT_MS; }, enumerable: true, configurable: true },
        imeRetypeAvailable: { get() { return imeRetypeAvailable; }, enumerable: true, configurable: true },
        imeRetypeReasonText: { get() { return imeRetypeReasonText; }, enumerable: true, configurable: true },
        finishImeRetype: { get() { return finishImeRetype; }, enumerable: true, configurable: true },
        startImeRetype: { get() { return startImeRetype; }, enumerable: true, configurable: true },
        getImeKeyLog: { get() { return getImeKeyLog; }, enumerable: true, configurable: true },
        imeReverseWanted: { get() { return imeReverseWanted; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
