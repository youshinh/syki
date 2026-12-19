// syki feature module: terminal (extracted from frontend/js/app.js)
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.terminal = function register_terminal(SykiApp) {
    with (SykiApp) {
  // @syki-feature-body-start
  async function openAgentPane(opts) {
    const seq = ++secondaryPaneSeq;
    const o = opts || {};
    clearGhostText();
    await ensureSecondaryPaneHydrated();
    if (seq !== secondaryPaneSeq || !secondaryPane) return;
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


  // @syki-feature-body-end
      Object.defineProperty(SykiApp, 'agentMermaidOverlayOpener', { get() { return agentMermaidOverlayOpener; }, set(v) { agentMermaidOverlayOpener = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'agentMermaidOverlayTitleSeq', { get() { return agentMermaidOverlayTitleSeq; }, set(v) { agentMermaidOverlayTitleSeq = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'livePreviewTimer', { get() { return livePreviewTimer; }, set(v) { livePreviewTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'livePreviewCostMs', { get() { return livePreviewCostMs; }, set(v) { livePreviewCostMs = v; }, enumerable: true, configurable: true });
      SykiApp.openAgentPane = openAgentPane;
      SykiApp.toggleAgentPane = toggleAgentPane;
      SykiApp.closeAgentMermaidOverlay = closeAgentMermaidOverlay;
      SykiApp.showAgentMermaidOverlay = showAgentMermaidOverlay;
      SykiApp.syncSecondaryPrintButton = syncSecondaryPrintButton;
      SykiApp.updateSecondaryPane = updateSecondaryPane;
      SykiApp.onSecondaryGutterReconcile = onSecondaryGutterReconcile;
      SykiApp.updateSecondaryLineNumbers = updateSecondaryLineNumbers;
      SykiApp.livePreviewDelay = livePreviewDelay;
      SykiApp.debouncedLivePreview = debouncedLivePreview;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
