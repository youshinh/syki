// Deferred JSON-RPC and CLI automation bridge (bundled into /__boot_deferred.js).
(function (global) {
  'use strict';

  function initDeferredRpc(H) {
    const S = H.state;
    const {
      previewPane, editorEl, lineNumbersEl, statEncoding, setPrintButtonsDisabled, t, lfText, loadScript, ensureDeferredBootScripts, ensureFeature, ensureModalHydrated, getMermaidStyleOpts, applyMermaidTone, syncTabContent, recordAtomicTabEdit, mutateEditorRange, execInsertTextExact, restoreEditorUserContext, deriveTitleFromContent, createTab, showTab, updatePaneFocusClasses, selectTab, closeTab, removeTab, getTab, getActiveEditor, getTabOverflow, syncSecondaryTitle, renderTabs, updateLineNumbers, updateStatusBar, flushPreviewMountIfPending, togglePreview, openSplitEditor, openPreviewToSide, closeSecondaryPane, toggleSplitMode, updateSecondaryLineNumbers, renderPreview, renderSecondaryPreview, expandPreviewForPrint, syncGhostScroll, clearGhostText, getTabText, armAutoSave, showMessage, onEditorInput, toggleZenMode, isFullscreenNow, overlayInsets, editorForTab, openQuickPick, getCharPixelTop, revealCaretInHugeNote, openFindBar, ensureSearchWorkbench, openSettings, saveSessionDebounced, openAboutDialog, findTabByPath, adoptDiskText, rememberDiskText, releasePathFromOtherTabs, sameTextIgnoringEol, getTabIdForEditor, getNoteDir
    } = H;


  const rpcFail = function (kind, message) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.rpcFail(kind, message);
    const err = new Error('[' + kind + '] ' + message);
    err.rpcKind = kind;
    throw err;
  };
  const rpcHash = function (text) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.rpcHash(text);
    if (!window.NoteHash) throw new Error('note_hash.js is not loaded');
    return window.NoteHash.hash16(text);
  };

  function resolveTab(tabId) {
    if (!tabId) {
      const active = getTab(S.activeTabId) || S.tabs[0];
      if (!active) rpcFail('not_found', 'no tab is open');
      return active;
    }
    const tab = getTab(tabId);
    if (!tab) rpcFail('not_found', 'no such tab: ' + tabId);
    return tab;
  }


  function rangeOffsets(content, startLine, startCol, endLine, endCol) {
    const lines = content.split('\n');
    let startOffset = 0;
    for (let i = 0; i < Math.min(startLine - 1, lines.length); i++) startOffset += lines[i].length + 1;
    startOffset += Math.max(0, startCol - 1);
    let endOffset = 0;
    for (let i = 0; i < Math.min(endLine - 1, lines.length); i++) endOffset += lines[i].length + 1;
    endOffset += Math.max(0, endCol - 1);
    startOffset = Math.max(0, Math.min(startOffset, content.length));
    endOffset = Math.max(startOffset, Math.min(endOffset, content.length));
    return { start: startOffset, end: endOffset };
  }

  function editThroughEditor(editor, start, end, text, expected, mapOffset) {
    const snap = {
      activeEl: document.activeElement,
      start: editor.selectionStart,
      end: editor.selectionEnd,
      dir: editor.selectionDirection || 'none',
      scrollTop: editor.scrollTop || 0
    };
    const pane = S.activePane;
    const trackHistory = S.suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = { start: snap.start, end: snap.end };
    S.suppressAutoHistoryDepth++;
    try {
      editor.focus();
      editor.setSelectionRange(start, end);
      let ok = false;
      try {
        if (!text && start === end) ok = true; // nothing to insert or remove
        else ok = text ? execInsertTextExact(editor, text) : mutateEditorRange(editor, start, end, '');
      } catch (e) {
        ok = false;
      }
      if ((!ok || editor.value !== expected) && !editor.disabled && !editor.readOnly) editor.value = expected;
      restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
      if (!snap.activeEl || snap.activeEl === document.body) {
        if (typeof editor.blur === 'function') editor.blur(); // nothing had the focus before
      }
      if (S.activePane !== pane) {
        S.activePane = pane;
        updatePaneFocusClasses();
      }
    } finally {
      S.suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  function afterRpcTabEdit(tab) {
    tab.isDirty = true;
    if (tab.isAutoTitle && !tab.path) {
      const body = typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '');
      const derived = deriveTitleFromContent(body);
      if (derived && tab.title !== `${derived}.md`) {
        tab.title = `${derived}.md`;
        syncSecondaryTitle(tab);
      }
    }
    armAutoSave(tab);
    saveSessionDebounced();
    renderTabs();
  }

  function writeTabText(tab, text, mode, range) {
    text = lfText(text);
    const before = getTabText(tab.id);
    let start = 0;
    let end = before.length;
    if (mode === 'append') {
      start = end;
    } else if (mode === 'replace') {
      const r = range || {};
      ({ start, end } = rangeOffsets(before, r.startLine, r.startCol, r.endLine, r.endCol));
    }
    const after = before.slice(0, start) + text + before.slice(end);
    const removed = end - start;
    const mapOffset = (off) => {
      if (mode === 'set') return Math.min(off, after.length);
      if (off <= start) return off;
      if (off >= end) return off + text.length - removed;
      return start + text.length;
    };

    try {
      if (tab.id === S.activeTabId && editorEl) {
        clearGhostText();
        editThroughEditor(editorEl, start, end, text, after, mapOffset);
        onEditorInput(editorEl, tab, true); // the same bookkeeping as typing: dirty, title, autosave, session, split sync
        S.cachedLineCount = 0;
        updateLineNumbers();
        updateStatusBar();
        if (S.isPreviewMode) renderPreview();
        renderTabs();
      } else if (S.isSplitMode && S.secondaryViewMode === 'editor' && tab.id === S.secondaryTabId && S.editorSecondary) {
        editThroughEditor(S.editorSecondary, start, end, text, after, mapOffset);
        tab.content = S.editorSecondary.value;
        afterRpcTabEdit(tab);
        updateSecondaryLineNumbers();
        updateStatusBar();
      } else {
        tab.content = after;
        afterRpcTabEdit(tab);
        if (S.isSplitMode && S.secondaryViewMode === 'preview' && tab.id === S.secondaryTabId) renderSecondaryPreview();
      }
    } catch (err) {
      if (getTabText(tab.id) === before) throw err;
      console.warn('RPC write applied, but updating the screen failed:', err);
      tab.content = getTabText(tab.id);
      tab.isDirty = true;
    }
    return getTabText(tab.id);
  }


  async function closeTabForRpc(tabId, ifSaved, force) {
    if (!tabId) rpcFail('invalid_params', 'tab_id is required');
    const tab = getTab(tabId);
    if (!tab) rpcFail('not_found', 'no such tab: ' + tabId);

    if (force) {
      removeTab(tab.id);
      return { closed: true, forced: true };
    }

    if (ifSaved) {
      if (!tab.path) return { closed: false, reason: 'unsaved' };
      const shown = getTabText(tab.id);
      let onDisk = null;
      try {
        const res = window.backend && window.backend.readFileByPath ? await window.backend.readFileByPath(tab.path) : null;
        if (res && typeof res.content === 'string') onDisk = res.content;
      } catch (e) {
        onDisk = null; // gone or unreadable: it cannot be shown to be saved
      }
      const now = getTabText(tab.id);
      if (now === null) return { closed: false, reason: 'gone' }; // closed by someone else while the file was read
      if (onDisk === null || now !== shown || !sameTextIgnoringEol(onDisk, now)) return { closed: false, reason: 'unsaved' };
      removeTab(tab.id);
      return { closed: true };
    }

    if (!tab.isDirty) {
      removeTab(tab.id);
      return { closed: true };
    }
    return { closed: false, reason: 'unsaved_changes' };
  }


  function rpcRevealOffset(editor, offset) {
    if (!editor || editor.getClientRects().length === 0) return;
    const top = getCharPixelTop(offset, editor);
    const lineHeight = Math.max(22, Math.round(S.currentFontSize * 1.6));
    const viewHeight = editor.clientHeight;
    const ov = overlayInsets(editor); // a line under the header or the status bar is not "in view"
    if (top >= editor.scrollTop + ov.top && top + lineHeight <= editor.scrollTop + viewHeight - ov.bottom) return; // already in view
    const target = Math.max(0, top - Math.floor(viewHeight / 3));
    editor.scrollTop = target;
    const gutter = editor === S.editorSecondary ? S.secondaryLineNumbers : lineNumbersEl;
    if (gutter && !editor.__sykiVirtualEditor) gutter.scrollTop = target;
    if (editor === editorEl && S.ghostSuggestion) syncGhostScroll();
  }

  function rpcPreviewState() {
    if (S.isSplitMode && S.secondaryViewMode === 'preview') return 'side';
    return S.isPreviewMode ? 'full' : 'off';
  }

  function rpcUiState() {
    return {
      activeTabId: S.activeTabId || null,
      splitMode: !!S.isSplitMode,
      secondaryTabId: S.isSplitMode && S.secondaryTabId ? S.secondaryTabId : null,
      preview: rpcPreviewState(),
      zen: document.body.classList.contains('zen-mode'),
      fullscreen: isFullscreenNow()
    };
  }

  async function setUiStateForRpc(spec) {
    if (spec === undefined || spec === null) spec = {};
    if (typeof spec !== 'object' || Array.isArray(spec)) rpcFail('invalid_params', 'the state must be an object');
    Object.keys(spec).forEach((key) => {
      if (spec[key] !== undefined && spec[key] !== null && key !== 'preview' && key !== 'split' && key !== 'zen') {
        rpcFail('invalid_params', 'unknown key "' + key + '"; use preview, split, zen');
      }
    });
    const given = (key) => (spec[key] === undefined || spec[key] === null ? undefined : spec[key]);
    const preview = given('preview');
    const split = given('split');
    const zen = given('zen');
    if (preview !== undefined && preview !== 'off' && preview !== 'full' && preview !== 'side') {
      rpcFail('invalid_params', 'preview must be "off", "full" or "side"');
    }
    if (split !== undefined && typeof split !== 'boolean') rpcFail('invalid_params', 'split must be true or false');
    if (zen !== undefined && typeof zen !== 'boolean') rpcFail('invalid_params', 'zen must be true or false');
    if (preview === 'full' && split === true) rpcFail('invalid_params', 'preview "full" and split true cannot both hold: the full preview replaces the split');
    if (preview === 'side' && split === false) rpcFail('invalid_params', 'preview "side" and split false cannot both hold: the side preview is the split');

    if (preview !== undefined) {
      const now = rpcPreviewState();
      if (preview === 'full' && now !== 'full') await togglePreview(); // closes a split first
      else if (preview === 'side' && now !== 'side') await openPreviewToSide(); // leaves the full preview first
      else if (preview === 'off') {
        if (now === 'full') await togglePreview();
        else if (now === 'side') closeSecondaryPane();
      }
    }
    if (split !== undefined) {
      if (split && !S.isSplitMode) await openSplitEditor();
      else if (!split && S.isSplitMode) closeSecondaryPane();
    }
    if (zen !== undefined && zen !== document.body.classList.contains('zen-mode')) toggleZenMode();
    return rpcUiState();
  }

  const RPC_PANELS = ['find', 'replace', 'scraps_search', 'settings', 'shortcuts', 'all_tabs', 'command_palette', 'about'];

  async function openPanelForRpc(name, opts) {
    if (typeof name !== 'string' || RPC_PANELS.indexOf(name) === -1) {
      rpcFail('invalid_params', 'unknown panel "' + String(name == null ? '' : name) + '"; use one of: ' + RPC_PANELS.join(', '));
    }
    let shownMode = null;
    switch (name) {
      case 'find': await openFindBar(false); break;
      case 'replace': await openFindBar(true); break;
      case 'scraps_search': shownMode = await openScrapsSearchForRpc(opts); break;
      case 'settings': await openSettings(); break;
      case 'shortcuts': await openSettings('shortcuts'); break;
      case 'all_tabs': {
        let overflow = getTabOverflow();
        if (!overflow) {
          await ensureDeferredBootScripts();
          overflow = getTabOverflow();
        }
        if (!overflow) rpcFail('not_found', 'the all-tabs list is not available');
        overflow.openList();
        break;
      }
      case 'command_palette': await openQuickPick(); break;
      case 'about':
        await Promise.all([
          ensureModalHydrated('about-modal', 'partials/about-modal.html'),
          ensureFeature('about')
        ]);
        if (!window.AboutDialog) rpcFail('not_found', 'the About dialog is not available'); // openAboutDialog would open the online manual instead
        await openAboutDialog();
        break;
      default: break;
    }
    return shownMode ? { panel: name, mode: shownMode } : { panel: name };
  }

  async function openScrapsSearchForRpc(opts) {
    await Promise.all([
      ensureModalHydrated('scraps-search-modal', 'partials/scraps-search-modal.html'),
      ensureFeature('search')
    ]);
    const wb = ensureSearchWorkbench();
    return wb ? wb.openForRpc(opts, rpcFail) : null;
  }

  async function printPdfForRpc(tabId, settings, outPath) {
    if (S.rpcPrintBusy || S.printPanelOpen) rpcFail('conflict', 'a print is already in progress');
    if (!(window.backend && window.backend.printSavePdf)) rpcFail('not_found', 'this build has no PDF engine');
    const tab = resolveTab(tabId);
    S.rpcPrintBusy = true;
    setPrintButtonsDisabled(true);
    const before = rpcUiState();
    let restoreDiagrams = null;
    let restoreExpanded = null;
    try {
      if (tab.id !== S.activeTabId) selectTab(tab.id);
      await setUiStateForRpc({ preview: 'full' });
      await renderPreview();
      if (previewPane.classList.contains('html-mode')) {
        rpcFail('invalid_params', 'an HTML page has no print layout: only a Markdown note can be saved as a PDF');
      }
      restoreExpanded = expandPreviewForPrint(previewPane, tab);
      flushPreviewMountIfPending(previewPane);
      if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
      if (!window.PrintPanel) await loadScript('js/print_panel.js?v=1.0.1');
      restoreDiagrams = await window.PrintPreview.prepare(previewPane, {
        resetMermaid: () => { S.mermaidAppliedTone = null; applyMermaidTone(); },
        styleOpts: { textStyle: getMermaidStyleOpts().textStyle }
      });
      const asked = window.PrintPanel.requestOf({}, { title: tab.title, path: tab.path }, t('printUnsaved'));
      Object.assign(asked, {
        paper: settings.paper, landscape: settings.landscape === true, margin: settings.margin, scale: settings.scale,
        pages: settings.pages || '', headerFooter: settings.headerFooter === true
      });
      const saved = await window.backend.printSavePdf(asked, outPath);
      return { path: saved.path, bytes: saved.bytes, pages: saved.pages, tab_id: tab.id };
    } finally {
      if (restoreDiagrams) restoreDiagrams();
      if (restoreExpanded) restoreExpanded();
      try {
        if (before.activeTabId && before.activeTabId !== S.activeTabId && getTab(before.activeTabId)) selectTab(before.activeTabId);
        if (before.preview !== rpcPreviewState()) await setUiStateForRpc({ preview: before.preview });
      } catch (e) { /* the view stays as it is: the PDF is what was asked for */ }
      S.rpcPrintBusy = false;
      setPrintButtonsDisabled(false);
    }
  }

  function ensureRpcBridge() {
    if (typeof window === 'undefined') return null;
    if (!window.__sykiPtyLoopRPC) {
      window.__sykiPtyLoopRPC = {
        list: function () {
          return (S.agentBridge && typeof S.agentBridge.listLoops === 'function') ? S.agentBridge.listLoops() : [];
        },
        start: function (opts) {
          if (!S.agentBridge || typeof S.agentBridge.startHarnessLoop !== 'function') {
            throw new Error('harness loop bridge is not ready');
          }
          return S.agentBridge.startHarnessLoop(opts || {});
        },
        stop: function (id, force) {
          if (!S.agentBridge || typeof S.agentBridge.stopHarnessLoop !== 'function') {
            throw new Error('harness loop bridge is not ready');
          }
          return S.agentBridge.stopHarnessLoop(id, !!force);
        }
      };
    }
    if (window.__sykiRPC) return window.__sykiRPC;
    if (!window.SykiRpcBridge) return null;
    window.__sykiRPC = window.SykiRpcBridge.create({
    resolveTab: resolveTab,
    getTab: getTab,
    getTabText: getTabText,
    writeTabText: writeTabText,
    editorForTab: editorForTab,
    getTabs: function () { return S.tabs; },
    getViewState: function () {
      return { activeTabId: S.activeTabId, isSplitMode: S.isSplitMode, secondaryTabId: S.secondaryTabId };
    },
    selectTab: selectTab,
    getNoteDir: getNoteDir,
    getTabIdForEditor: getTabIdForEditor,
    createTab: createTab,
    findTabByPath: findTabByPath,
    adoptDiskText: adoptDiskText,
    showTab: showTab,
    rememberDiskText: rememberDiskText,
    closeTab: closeTab,
    closeTabForRpc: closeTabForRpc,
    commitSaveForTab: function (tab, info) {
      releasePathFromOtherTabs(tab, info.path);
      tab.path = info.path;
      tab.title = String(info.path).split(/[\\/]/).pop();
      tab.isAutoTitle = false;
      tab.encoding = info.encoding || tab.encoding;
      if (info.sig) { tab.diskSig = info.sig; tab.diskConflict = false; }
      tab.isDirty = false;
      if (tab.id === S.activeTabId) {
        if (statEncoding) statEncoding.textContent = tab.encoding;
        if (window.backend && window.backend.watchActiveFile) window.backend.watchActiveFile(tab.path);
      }
      syncSecondaryTitle(tab, true);
      renderTabs();
      updateStatusBar();
      saveSessionDebounced();
      showMessage(`${t('saveSuccess')}${tab.title}`, 2500);
      return { tab_id: tab.id, path: tab.path, title: tab.title };
    },
    toggleSplit: async function () {
      if (typeof toggleSplitMode === 'function') {
        await toggleSplitMode();
        return true;
      }
      return false;
    },
    getSelection: function (tabId) {
      let editor = getActiveEditor();
      let resolvedTabId = getTabIdForEditor(editor);
      if (tabId && tabId !== resolvedTabId) {
        if (tabId === S.activeTabId) {
          editor = editorEl;
          resolvedTabId = S.activeTabId;
        } else if (S.isSplitMode && tabId === S.secondaryTabId && S.secondaryViewMode === 'editor' && S.editorSecondary) {
          editor = S.editorSecondary;
          resolvedTabId = S.secondaryTabId;
        } else {
          if (!getTab(tabId)) rpcFail('not_found', 'no such tab: ' + tabId);
          selectTab(tabId);
          editor = editorEl;
          resolvedTabId = S.activeTabId;
        }
      }
      if (!editor) return { tabId: resolvedTabId || '', text: '', start: 0, end: 0, hasSelection: false };
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      return {
        tabId: resolvedTabId || '',
        text: editor.value.substring(start, end),
        start: start,
        end: end,
        hasSelection: end > start
      };
    },
    replaceSelection: function (text, tabId, expectedStart, expectedEnd) {
      let editor = getActiveEditor();
      let resolvedTabId = getTabIdForEditor(editor);
      if (tabId && tabId !== resolvedTabId) {
        if (tabId === S.activeTabId) {
          editor = editorEl;
        } else if (S.isSplitMode && tabId === S.secondaryTabId && S.secondaryViewMode === 'editor' && S.editorSecondary) {
          editor = S.editorSecondary;
        } else {
          if (!getTab(tabId)) rpcFail('not_found', 'no such tab: ' + tabId);
          selectTab(tabId);
          editor = editorEl;
        }
        resolvedTabId = tabId;
      }
      if (!editor) return { replaced: false, start: 0, end: 0, reason: 'no active editor' };
      if (expectedStart >= 0 && expectedEnd >= 0 &&
        (editor.selectionStart !== expectedStart || editor.selectionEnd !== expectedEnd)) {
        return { replaced: false, start: editor.selectionStart, end: editor.selectionEnd, reason: 'selection changed before replace could be applied' };
      }
      editor.focus();
      let success = false;
      try {
        success = execInsertTextExact(editor, text);
      } catch (e) {
        success = false;
      }
      if (!success) {
        const start = editor.selectionStart;
        const val = editor.value;
        editor.value = val.substring(0, start) + text + val.substring(editor.selectionEnd);
        editor.selectionStart = start;
        editor.selectionEnd = start + text.length;
      }
      const newEnd = editor.selectionEnd;
      const newStart = newEnd - text.length;
      editor.setSelectionRange(newStart, newEnd);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      if (typeof updateLineNumbers === 'function') updateLineNumbers();
      if (typeof saveSessionDebounced === 'function') saveSessionDebounced();
      return { replaced: true, start: newStart, end: newEnd, reason: '' };
    },
    setCursorForTab: function (tab, text, a, b, opts, lineColFn) {
      const focus = opts.focus === true;
      let editor = editorForTab(tab.id);
      if (!editor && focus) {
        selectTab(tab.id);
        editor = editorEl;
      }
      if (!editor) {
        tab.cursorPos = a;
        saveSessionDebounced();
        const at = lineColFn(text, a);
        return { tabId: tab.id, start: a, end: a, line: at.line, col: at.col };
      }
      editor.setSelectionRange(a, b);
      if (editor === getActiveEditor()) {
        clearGhostText();
        updateStatusBar();
      }
      if (focus) editor.focus();
      if (opts.scroll !== false) {
        rpcRevealOffset(editor, a);
        if (focus) revealCaretInHugeNote(editor);
      }
      const at = lineColFn(editor.value, editor.selectionStart);
      return { tabId: tab.id, start: editor.selectionStart, end: editor.selectionEnd, line: at.line, col: at.col };
    },
    rpcUiState: rpcUiState,
    getConfig: function () { return S.config; },
    setUiStateForRpc: setUiStateForRpc,
    printPdfForRpc: printPdfForRpc,
    openPanelForRpc: openPanelForRpc
  });
    return window.__sykiRPC;
  }

    if (typeof window !== 'undefined' && window.__sykiRPC && window.__sykiRPC.__isSykiRpcStub) {
      window.__sykiRPC = null;
    }
    if (typeof window !== 'undefined' && window.__sykiPtyLoopRPC && window.__sykiPtyLoopRPC.__isSykiPtyLoopStub) {
      window.__sykiPtyLoopRPC = null;
    }
    ensureRpcBridge();

    return {
      writeTabText,
      ensureRpcBridge,
      resolveTab,
      closeTabForRpc,
      rpcUiState,
      setUiStateForRpc,
      openPanelForRpc,
      printPdfForRpc,
    };
  }

  if (global.__sykiDeferredHost && typeof global.__sykiDeferredHost.register === 'function') {
    global.__sykiDeferredHost.register('rpc', initDeferredRpc);
  } else {
    (global.__sykiDeferredQueue = global.__sykiDeferredQueue || []).push(['rpc', initDeferredRpc]);
  }
})(typeof window !== 'undefined' ? window : globalThis);
