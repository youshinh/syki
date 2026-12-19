// syki feature module: rpc_ui
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.rpcUi = function init_rpc_ui(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
  // ---- The update check (UX review I2), About syki::sok (I1) and the Help menu ----
  // Nothing here runs at start-up except the one timer that asks GitHub for the latest release number, and only when
  // general.checkUpdates is not false. About syki::sok > Check now works whatever that setting says.
  const UPDATE_API_URL = 'https://api.github.com/repos/youshinh/syki/releases/latest';
  const UPDATE_CHECK_TIMEOUT_MS = 15000;

  // What the last check found. status: idle (never asked) | checking | current | newer | error. The dot on the Help button, the Help
  // menu and the About dialog all read it.
  let updateState = { status: 'idle', latest: '', current: '', url: '' };
  let updateCheckPromise = null;
  let updateNoticeQueuedFor = ''; // the version whose "newer version" notice is on screen or waiting its turn (see showStartupNotice)
  let appVersionCache = '';

  // general.checkUpdates: on unless the settings say false (an old config has no such key).
  function updateCheckAtStartup() {
    return !(config.general && config.general.checkUpdates === false);
  }

  async function appVersionString() {
    let currentVersion = '2.0.14';
    if (window.backend && typeof window.backend.getAppVersion === 'function') {
      try {
        const v = await window.backend.getAppVersion();
        if (v) currentVersion = String(v).replace(/^v/, '').trim();
      } catch (_) {}
    }
    appVersionCache = currentVersion;
    return currentVersion;
  }

  function releaseNotesUrlFor(version) {
    return (window.AboutDialog && window.AboutDialog.releaseNotesUrl) ? window.AboutDialog.releaseNotesUrl(version) : 'https://github.com/youshinh/syki/releases';
  }

  // The dot on the Help button: shown for a newer version the person has not looked at yet (opening the Help menu counts as looking).
  function applyUpdateBadge() {
    if (!helpUpdateBadge || !btnHelp) return;
    if (updateState.status === 'checking' || updateState.status === 'error') return; // keep what is shown until an answer comes
    let dismissedVersion = '';
    try {
      dismissedVersion = localStorage.getItem('syki_dismissed_update_version') || '';
    } catch (_) {}
    if (updateState.status === 'newer' && dismissedVersion !== updateState.latest) {
      const overflowClass = (window.ChromeLayout && window.ChromeLayout.OVERFLOW_CLASS) || 'header-overflow-hidden';
      const helpReachable = helpButtonVisible() || (btnHelp.classList.contains(overflowClass) && !btnHelp.classList.contains('layout-hidden'));
      if (helpReachable) {
        helpUpdateBadge.classList.remove('hidden');
        const tooltip = `${t('helpUpdateAvailable') || 'Update available'}: v${updateState.latest}`;
        btnHelp.title = tooltip;
        helpUpdateBadge.title = tooltip;
      } else {
        // The toolbar layout hides the Help button (a fresh installation does), so the dot has nowhere to sit: say it once instead.
        helpUpdateBadge.classList.add('hidden');
        if (!(window.AboutDialog && window.AboutDialog.isOpen && window.AboutDialog.isOpen()) && updateNoticeQueuedFor !== updateState.latest) {
          const latest = updateState.latest;
          updateNoticeQueuedFor = latest; // a second check while it waits must not queue it twice
          showStartupNotice(t('updateFoundHidden', { latest: 'v' + latest }), 9000, () => {
            try {
              localStorage.setItem('syki_dismissed_update_version', latest);
            } catch (_) {}
          });
        }
      }
    } else {
      helpUpdateBadge.classList.add('hidden');
    }
    syncHeaderOverflowUpdateBadge();
  }

  function helpButtonVisible() {
    if (!btnHelp || typeof btnHelp.getBoundingClientRect !== 'function') return false;
    const rect = btnHelp.getBoundingClientRect();
    return !!(rect && (rect.width || rect.height));
  }

  // Asks GitHub for the latest release and records the answer in updateState. Never throws. While a check is running, a second
  // call gets the same promise. updateState.status is 'checking' as soon as this returns, so a dialog can show it at once.
  function checkForAppUpdates() {
    if (updateCheckPromise) return updateCheckPromise;
    updateState = Object.assign({}, updateState, { status: 'checking' });
    const run = (async () => {
      let timer = null;
      try {
        // A proxy or captive portal can hold the connection open for good: without a limit About says "Checking..." for ever and
        // Check now stays disabled. Past 15 s the check counts as failed (it can be asked again).
        const control = typeof AbortController === 'function' ? new AbortController() : null;
        const limit = new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            if (control) control.abort();
            reject(new Error('timeout'));
          }, UPDATE_CHECK_TIMEOUT_MS);
        });
        const ask = (async () => {
          if (window.backend && typeof window.backend.checkAppUpdate === 'function') {
            return await window.backend.checkAppUpdate();
          }
          const init = { headers: { 'Accept': 'application/vnd.github.v3+json' }, cache: 'no-cache' };
          if (control) init.signal = control.signal;
          const resp = await fetch(UPDATE_API_URL, init);
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })();
        ask.catch(() => {}); // the loser of the race may fail later: nobody is waiting for it
        const data = await Promise.race([ask, limit]);
        const latestTag = String((data && data.tag_name) || '').replace(/^v/, '').trim();
        if (!latestTag) throw new Error('no release tag');
        const currentVersion = await appVersionString();
        updateState = {
          status: isNewerVersion(latestTag, currentVersion) ? 'newer' : 'current',
          latest: latestTag,
          current: currentVersion,
          url: releaseNotesUrlFor(latestTag)
        };
      } catch (e) {
        // Network and rate-limit failures are silent at start-up; the About dialog says it when the person asked.
        updateState = Object.assign({}, updateState, { status: 'error' });
      } finally {
        clearTimeout(timer);
      }
      applyUpdateBadge();
      return updateState;
    })();
    updateCheckPromise = run;
    const done = () => { if (updateCheckPromise === run) updateCheckPromise = null; };
    run.then(done, done);
    return run;
  }

  function openExternalUrl(url) {
    if (window.backend && window.backend.openExternal) {
      window.backend.openExternal(url);
    } else {
      window.open(url, '_blank');
    }
  }

  // About syki::sok (about_dialog.js). The host hands the module everything it needs, so it stays free of app.js state.
  async function openAboutDialog() {
    closeHelpMenu(false);
    try {
      await Promise.all([
        ensureModalHydrated('about-modal', 'partials/about-modal.html'),
        ensureFeature('about')
      ]);
    } catch (e) {
      console.warn('The About dialog assets could not load:', e);
    }
    if (!window.AboutDialog) {
      openExternalUrl('https://github.com/youshinh/syki/releases');
      return null;
    }
    return window.AboutDialog.open({
      t: t,
      language: (config.general && config.general.language) || 'en',
      userAgent: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
      getVersion: () => appVersionCache,
      getInfo: async () => {
        let info = null;
        if (window.backend && typeof window.backend.getAppInfo === 'function') {
          try { info = await window.backend.getAppInfo(); } catch (_) { info = null; }
        }
        const version = await appVersionString();
        return info ? Object.assign({}, info, { version: info.version || version }) : { version: version };
      },
      getUpdateState: () => updateState,
      checkNow: () => checkForAppUpdates(),
      isCheckAtStartup: updateCheckAtStartup,
      openExternal: openExternalUrl,
      openFolder: async (folder) => {
        if (!window.backend || !window.backend.openPath) throw new Error('openPath is unavailable');
        await window.backend.openPath(folder, '');
      },
      copyText: copyTextToClipboard
    }).catch((e) => {
      console.warn('The About dialog could not open:', e);
    });
  }

  // The Help button opens a small menu under itself: Welcome note, keyboard shortcuts,
  // release notes when an update is known, and About syki::sok.
  let helpMenuHandlers = null;
  let helpMenuController = null;

  function isHelpMenuOpen() {
    if (helpMenuController) return helpMenuController.isOpen();
    return !!helpMenu && !helpMenu.classList.contains('hidden');
  }

  function restoreHelpMenuFocus() {
    const helpRect = btnHelp && typeof btnHelp.getBoundingClientRect === 'function' ? btnHelp.getBoundingClientRect() : null;
    const moreRect = btnHeaderOverflow && typeof btnHeaderOverflow.getBoundingClientRect === 'function' ? btnHeaderOverflow.getBoundingClientRect() : null;
    const target = (helpRect && (helpRect.width || helpRect.height))
      ? btnHelp
      : ((moreRect && (moreRect.width || moreRect.height)) ? btnHeaderOverflow : getActiveEditor());
    if (target && typeof target.focus === 'function') target.focus();
  }

  function positionHelpMenu() {
    if (!helpMenu) return;
    // Anchor under #btn-help when visible, #btn-header-overflow on narrow viewports, or the top-right corner of #header
    // if the user manually hid #btn-help in toolbar customization.
    let rect = (btnHelp && typeof btnHelp.getBoundingClientRect === 'function') ? btnHelp.getBoundingClientRect() : null;
    if ((!rect || (!rect.width && !rect.height)) && btnHeaderOverflow && typeof btnHeaderOverflow.getBoundingClientRect === 'function') {
      const moreRect = btnHeaderOverflow.getBoundingClientRect();
      if (moreRect && (moreRect.width || moreRect.height)) rect = moreRect;
    }
    if (!rect || (!rect.width && !rect.height)) {
      const headerEl = document.getElementById('header');
      const headerRect = (headerEl && typeof headerEl.getBoundingClientRect === 'function') ? headerEl.getBoundingClientRect() : null;
      if (headerRect && (headerRect.width || headerRect.height)) {
        rect = { bottom: headerRect.bottom, right: Math.max(8, headerRect.right - 8) };
      } else {
        rect = { bottom: 36, right: Math.max(8, (window.innerWidth || 0) - 8) };
      }
    }
    helpMenu.style.top = Math.round(rect.bottom + 6) + 'px';
    helpMenu.style.right = Math.max(8, Math.round(window.innerWidth - rect.right)) + 'px';
  }

  function prepareHelpMenuOpen() {
    if (!helpMenu) return false;
    const known = updateState.status === 'newer';
    if (helpMenuUpdate) helpMenuUpdate.classList.toggle('hidden', !known);
    if (known) {
      if (helpMenuUpdateText) helpMenuUpdateText.textContent = t('helpMenuUpdateText', { latest: 'v' + updateState.latest, current: 'v' + updateState.current });
      // Having seen the notice is what dismisses the dot (a click on the button used to do it).
      try {
        localStorage.setItem('syki_dismissed_update_version', updateState.latest);
      } catch (_) {}
      applyUpdateBadge();
    }
    helpMenu.setAttribute('aria-label', t('helpTitle'));
    return known;
  }

  function handleHelpMenuArrowKey(e) {
    if (!helpMenu || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    if (!isHelpMenuOpen()) return;
    const items = Array.prototype.filter.call(helpMenu.querySelectorAll('button'), (b) => b.offsetParent !== null);
    if (!items.length) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1);
    items[next].focus();
  }

  let helpMenuBound = false;
  function bindHelpMenuOnce() {
    if (helpMenuBound) return;
    const menu = helpMenu || (document && document.getElementById && document.getElementById('help-menu'));
    if (!menu) return;
    helpMenuBound = true;
    helpMenu = menu;
    helpMenuUpdate = helpMenuUpdate || (document && document.getElementById && document.getElementById('help-menu-update'));
    helpMenuUpdateText = helpMenuUpdateText || (document && document.getElementById && document.getElementById('help-menu-update-text'));
    btnHelpMenuNotes = btnHelpMenuNotes || (document && document.getElementById && document.getElementById('help-menu-notes'));
    btnHelpMenuWelcome = btnHelpMenuWelcome || (document && document.getElementById && document.getElementById('help-menu-welcome'));
    btnHelpMenuShortcuts = btnHelpMenuShortcuts || (document && document.getElementById && document.getElementById('help-menu-shortcuts'));
    btnHelpMenuAbout = btnHelpMenuAbout || (document && document.getElementById && document.getElementById('help-menu-about'));

    if (btnHelp && helpMenu && window.A11y && typeof window.A11y.bindPopover === 'function') {
      btnHelp.onclick = null;
      helpMenuController = window.A11y.bindPopover({
        trigger: btnHelp,
        popover: helpMenu,
        onOpen: () => prepareHelpMenuOpen(),
        position: positionHelpMenu,
        initialFocus: () => (updateState.status === 'newer' ? btnHelpMenuNotes : (btnHelpMenuWelcome || btnHelpMenuAbout)),
        restoreFocus: restoreHelpMenuFocus
      });
      helpMenu.addEventListener('keydown', handleHelpMenuArrowKey);
    }
    if (btnHelpMenuWelcome) {
      btnHelpMenuWelcome.onclick = () => {
        closeHelpMenu(false);
        openWelcomeNoteTab();
      };
    }
    if (btnHelpMenuShortcuts) {
      btnHelpMenuShortcuts.onclick = () => {
        closeHelpMenu(false);
        openSettings('shortcuts');
      };
    }
    if (btnHelpMenuAbout) btnHelpMenuAbout.onclick = () => { closeHelpMenu(false); openAboutDialog(); };
    if (btnHelpMenuNotes) {
      btnHelpMenuNotes.onclick = () => {
        closeHelpMenu(true);
        openExternalUrl(updateState.url || releaseNotesUrlFor(updateState.latest));
      };
    }
  }

  bindHelpMenuOnce();
  if (btnHelp && !helpMenuController) {
    btnHelp.onclick = () => { openHelpMenu(); };
  }

  function closeHelpMenu(refocus) {
    if (!isHelpMenuOpen()) return;
    if (helpMenuController) {
      helpMenuController.close({ focus: !!refocus });
      return;
    }
    helpMenu.classList.add('hidden');
    if (btnHelp) btnHelp.setAttribute('aria-expanded', 'false');
    if (helpMenuHandlers) {
      document.removeEventListener('mousedown', helpMenuHandlers.down, true);
      document.removeEventListener('keydown', helpMenuHandlers.key, true);
      helpMenuHandlers = null;
    }
    if (refocus) restoreHelpMenuFocus();
  }

  async function openHelpMenu() {
    if (!helpMenu) {
      try {
        await ensureModalHydrated('help-menu', 'partials/help-menu.html', bindHelpMenuOnce);
      } catch (_) {
        openAboutDialog();
        return;
      }
    }
    if (!helpMenu) {
      openAboutDialog();
      return;
    }
    if (helpMenuController) {
      helpMenuController.toggle();
      return;
    }
    if (isHelpMenuOpen()) {
      closeHelpMenu(true);
      return;
    }
    const known = prepareHelpMenuOpen();
    positionHelpMenu();
    helpMenu.classList.remove('hidden');
    if (btnHelp) btnHelp.setAttribute('aria-expanded', 'true');
    helpMenuHandlers = {
      down: (e) => {
        if (helpMenu.contains(e.target) || (btnHelp && btnHelp.contains(e.target))) return;
        closeHelpMenu(false);
      },
      key: (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeHelpMenu(true);
        } else if (e.key === 'Tab') {
          // Focus goes back to the Help button first, so that this very Tab moves on from there (the menu is the last thing in the
          // page: leaving it hidden-but-focused sent Tab to the top of the page)
          closeHelpMenu(true);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          handleHelpMenuArrowKey(e);
        }
      }
    };
    document.addEventListener('mousedown', helpMenuHandlers.down, true);
    document.addEventListener('keydown', helpMenuHandlers.key, true);
    const first = known ? btnHelpMenuNotes : (btnHelpMenuWelcome || btnHelpMenuAbout);
    if (first && typeof first.focus === 'function') first.focus();
  }

  // ---- Support for the JSON-RPC writes (window.__sykiRPC below; the Go side is app_rpc.go and app_rpc_write.go) ----
  // Nothing here runs until an RPC call arrives.

  // An error the caller must see as a JSON-RPC error of its own carries its kind as a "[kind] " prefix; the Go side
  // (jsErrorResponse) maps not_found to -32002, conflict to -32001 and invalid_params to -32602. Any other error is -32603.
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

  // The tab an RPC call names: no id = the tab that is active in the primary pane (as before); an id that names no tab is an error.
  function resolveTab(tabId) {
    if (!tabId) {
      const active = getTab(activeTabId) || tabs[0];
      if (!active) rpcFail('not_found', 'no tab is open');
      return active;
    }
    const tab = getTab(tabId);
    if (!tab) rpcFail('not_found', 'no such tab: ' + tabId);
    return tab;
  }

  // Text in the editor has LF line endings (a textarea hands back LF whatever it was given), so RPC text is made LF too:
  // a tab that is not on screen then holds exactly what it will show, and its hash does not change when it is selected.
  const lfText = function (text) {
    if (typeof window !== 'undefined' && window.SykiRpcBridge) return window.SykiRpcBridge.lfText(text);
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  };

  // 1-based line / column (a column counts UTF-16 units, lines split on \n) -> offsets into the text, clamped, end >= start.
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

  // Replaces [start, end) of an editor's text through the browser's editing command, so Ctrl+Z undoes it, and puts back what
  // that would disturb: the focused element, the user's caret (moved along with the edit) and scroll, and which pane is the
  // active one. `expected` is the text the editor must hold afterwards; if the command was refused it is set directly.
  function editThroughEditor(editor, start, end, text, expected, mapOffset) {
    const snap = {
      activeEl: document.activeElement,
      start: editor.selectionStart,
      end: editor.selectionEnd,
      dir: editor.selectionDirection || 'none',
      scrollTop: editor.scrollTop || 0
    };
    const pane = activePane;
    const trackHistory = suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = { start: snap.start, end: snap.end };
    suppressAutoHistoryDepth++;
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
      if (activePane !== pane) {
        activePane = pane;
        updatePaneFocusClasses();
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  // What a user edit does to a tab that is not typed into directly: dirty, the automatic title, the autosave for a tab with
  // a file (the tab's own autosave timer, wherever the tab is shown), the session save, the tab bar.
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

  // Writes text into a tab wherever it is, WITHOUT selecting it or focusing anything: mode 'set' replaces the whole note,
  // 'append' adds at the end, 'replace' replaces the range {startLine, startCol, endLine, endCol}. Three places, the
  // precedent of applyAnchorReplacement: the tab active in the primary pane and the tab in the split editor are edited
  // through their editor (undoable; the user's caret and focus stay), any other tab is a plain string edit of tab.content
  // (it has no undo history: the RPC result's previous_hash is how a caller checks what it was). Returns the text the tab holds now.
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
    // Where a position of the old text is afterwards: before the edit it stays, after it it moves by the length change,
    // inside the replaced part it lands behind the new text (the whole note being replaced keeps the caret's offset).
    const mapOffset = (off) => {
      if (mode === 'set') return Math.min(off, after.length);
      if (off <= start) return off;
      if (off >= end) return off + text.length - removed;
      return start + text.length;
    };

    try {
      if (tab.id === activeTabId && editorEl) {
        clearGhostText();
        editThroughEditor(editorEl, start, end, text, after, mapOffset);
        onEditorInput(editorEl, tab, true); // the same bookkeeping as typing: dirty, title, autosave, session, split sync
        cachedLineCount = 0;
        updateLineNumbers();
        updateStatusBar();
        if (isPreviewMode) renderPreview();
        renderTabs();
      } else if (isSplitMode && secondaryViewMode === 'editor' && tab.id === secondaryTabId && editorSecondary) {
        editThroughEditor(editorSecondary, start, end, text, after, mapOffset);
        tab.content = editorSecondary.value;
        afterRpcTabEdit(tab);
        updateSecondaryLineNumbers();
        updateStatusBar();
      } else {
        tab.content = after;
        afterRpcTabEdit(tab);
        if (isSplitMode && secondaryViewMode === 'preview' && tab.id === secondaryTabId) renderSecondaryPreview();
      }
    } catch (err) {
      // If the text changed, the write HAPPENED and only refreshing the screen failed: report success (an error would make
      // the caller retry, and an append or a range replace would then be applied twice). Nothing written: a real error.
      if (getTabText(tab.id) === before) throw err;
      console.warn('RPC write applied, but updating the screen failed:', err);
      tab.content = getTabText(tab.id);
      tab.isDirty = true;
    }
    return getTabText(tab.id);
  }

  // Path comparison for "is this file already open": separators are not told apart, and a Windows path (drive letter or UNC)
  // is compared without regard to case.
  function pathKey(p) {
    if (window.SykiPlatform && typeof window.SykiPlatform.normalizePathKey === 'function') {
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
      const newSig = diskSig;
      tab.content = res.content;
      tab.needsDiskHydration = false;
      tab.cursorPos = Math.min(Math.max(0, Number.isFinite(tab.cursorPos) ? tab.cursorPos : 0), res.content.length);
      rememberDiskText(tab, res.content, res.content);
      if (tabUndoHistory) tabUndoHistory.syncBaseline(tab.id, tab.content);
      if (activeTabId === tab.id && editorEl) {
        editorEl.value = res.content;
        editorEl.selectionStart = editorEl.selectionEnd = tab.cursorPos;
        cachedLineCount = 0;
        updateLineNumbers();
        updateStatusBar();
        if (isPreviewMode) renderPreview();
      }
      if (isSplitMode && secondaryTabId === tab.id) updateSecondaryPane();
      return (prevSig && prevSig !== newSig) ? 'refreshed' : '';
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

  // slot_agent.js's file watcher callback read a changed file: a note that shows it follows it (see reconcileWithDisk). The app's
  // own save comes through here too and is recognised by its fingerprint.
  window.__onDiskTextSeen = function (path, res) {
    const tab = path ? findTabByPath(path) : null;
    if (!tab) return;
    if (reconcileWithDisk(tab, res) === 'refreshed') showMessage(t('diskChangedReloaded', { title: tab.title || '' }), 4000);
  };

  // The Go side wrote `text` to the file of a tab without going through a save (a slot or agent run saves the note first so that the
  // agent sees it): the file holds exactly that text now, so the next save must compare against it, not against the older text.
  window.__onDiskTextWritten = function (path, text) {
    const tab = path ? findTabByPath(path) : null;
    if (!tab || !window.DiskSync || typeof text !== 'string') return;
    const hadConflict = !!tab.diskConflict;
    tab.diskSig = window.DiskSync.sum(text);
    tab.diskConflict = false;
    if (hadConflict) renderTabs();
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
    if (refreshed.length === 1) showMessage(t('diskChangedWhileClosed', { title: refreshed[0].title || '' }), 5000);
    else if (refreshed.length > 1) showMessage(t('diskChangedWhileClosedMany', { count: refreshed.length }), 5000);
    if (missing.length === 1) showMessage(t('diskMissingWhileClosed', { title: missing[0].title || '' }), 6000, { important: true });
    else if (missing.length > 1) showMessage(t('diskMissingWhileClosedMany', { count: missing.length }), 6000, { important: true });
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

  // RPC tab.close: the tab's own answer, never waiting for a dialog. Resolves to {closed, reason?}.
  //   if_saved: closes without any prompt, and only when the tab has a file whose current content (read now, through the
  //     same bound reader the app uses) equals the tab's text; the text is looked at again after the read, so an edit in
  //     between cancels the close. Otherwise {closed:false, reason:'unsaved'}.
  //   no if_saved: a tab without unsaved changes is closed; one with them gets the GUI's own save prompt (not awaited) and
  //     the answer is {closed:false, reason:'prompt'}.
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

  // ---- Support for the JSON-RPC reads and controls of the editor's own state: cursor, UI layout, panels, tasks ----
  // (window.__sykiRPC.getCursor / setCursor / getUiState / setUiState / openPanel / getTasks / cancelTask below).
  // Nothing here runs until an RPC call arrives.

  // Scrolls `editor` so the line of `offset` is in view (a third of the way down when it was not), only when the editor has a box
  // (a preview covering it does not). Never takes the focus. In a huge note the pixel position is an estimate, see revealCaretInHugeNote.
  function rpcRevealOffset(editor, offset) {
    if (!editor || editor.getClientRects().length === 0) return;
    const top = getCharPixelTop(offset, editor);
    const lineHeight = Math.max(22, Math.round(currentFontSize * 1.6));
    const viewHeight = editor.clientHeight;
    const ov = overlayInsets(editor); // a line under the header or the status bar is not "in view"
    if (top >= editor.scrollTop + ov.top && top + lineHeight <= editor.scrollTop + viewHeight - ov.bottom) return; // already in view
    const target = Math.max(0, top - Math.floor(viewHeight / 3));
    editor.scrollTop = target;
    const gutter = editor === editorSecondary ? secondaryLineNumbers : lineNumbersEl;
    if (gutter && !editor.__sykiVirtualEditor) gutter.scrollTop = target;
    if (editor === editorEl && ghostSuggestion) syncGhostScroll();
  }

  // The preview as the person sees it: 'full' = the rendered note replaces the editor (isPreviewMode, Ctrl+P), 'side' = the preview
  // is the split's right-hand pane (Open Preview to the Side: isSplitMode with secondaryViewMode 'preview'), else 'off'.
  function rpcPreviewState() {
    if (isSplitMode && secondaryViewMode === 'preview') return 'side';
    return isPreviewMode ? 'full' : 'off';
  }

  // RPC ui.state / ui.set_view result. splitMode is the split view being on, a side preview included (it is the same split).
  function rpcUiState() {
    return {
      activeTabId: activeTabId || null,
      splitMode: !!isSplitMode,
      secondaryTabId: isSplitMode && secondaryTabId ? secondaryTabId : null,
      preview: rpcPreviewState(),
      zen: document.body.classList.contains('zen-mode'),
      fullscreen: isFullscreenNow()
    };
  }

  // RPC ui.set_view. spec: { preview?: 'off' | 'full' | 'side', split?: boolean, zen?: boolean }; every key optional, a key that already
  // holds is not touched. It calls what the shortcuts and the palette call (togglePreview, openPreviewToSide, openSplitEditor,
  // closeSecondaryPane, toggleZenMode), so their usual short messages and focus moves come with them. The whole spec is checked first:
  // a bad value or an impossible pair changes nothing. Impossible: preview 'full' with split true (Ctrl+P closes the split first, and a
  // split closes the full preview), preview 'side' with split false (a side preview IS the split).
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
      if (split && !isSplitMode) await openSplitEditor();
      else if (!split && isSplitMode) closeSecondaryPane();
    }
    if (zen !== undefined && zen !== document.body.classList.contains('zen-mode')) toggleZenMode();
    return rpcUiState();
  }

  // RPC ui.open_panel: the panels the command palette and the shortcuts open, through the same functions. Each only shows the
  // panel (nothing is sent, run or saved); a panel can be opened again, the way a second shortcut press does.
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
        const overflow = getTabOverflow();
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

  // ui.open_panel {name: 'scraps_search', mode?, query?}: the notes search, in the mode asked for (exact, or meaning when Settings >
  // Semantic search is on), with the query typed in and the search started. Only a search: the Deep search button stays the person's to
  // press (its dialog says what would be sent and where). Without query and mode it is the plain opening. Resolves the mode shown.
  async function openScrapsSearchForRpc(opts) {
    await Promise.all([
      ensureModalHydrated('scraps-search-modal', 'partials/scraps-search-modal.html'),
      ensureFeature('search')
    ]);
    const wb = ensureSearchWorkbench();
    return wb ? wb.openForRpc(opts, rpcFail) : null;
  }

  // Resolves when the pane has no diagram left to draw (a mermaid block is a <pre><code class="language-mermaid"> until it is drawn), or
  // after waitMs: a diagram that never comes does not stop the printing (it prints as the page shows it).
  async function waitForDiagrams(pane, waitMs) {
    const until = Date.now() + waitMs;
    while (pane.querySelector('pre code.language-mermaid') && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  // RPC print.pdf: a tab's preview as a PDF file. The tab's Markdown preview is shown (the tab that was active and the preview as it was,
  // off, full or side, are put back at the end), prepared the way the printer button does (the pictures loaded, the diagrams drawn
  // light for paper) and printed by the same engine as the print panel (backend.printSavePdf). settings were checked by the Go side
  // (paper, landscape, margin, scale, pages, headerFooter), and so was outPath (an absolute .pdf path in a folder that exists).
  // Errors: not_found (no such tab, no PDF engine in this build), invalid_params (an HTML page has no print layout), conflict (a print is
  // in progress, or the panel is open).
  async function printPdfForRpc(tabId, settings, outPath) {
    if (rpcPrintBusy || printPanelOpen) rpcFail('conflict', 'a print is already in progress');
    if (!(window.backend && window.backend.printSavePdf)) rpcFail('not_found', 'this build has no PDF engine');
    const tab = resolveTab(tabId);
    rpcPrintBusy = true;
    setPrintButtonsDisabled(true);
    const before = rpcUiState();
    let restoreDiagrams = null;
    try {
      if (tab.id !== activeTabId) selectTab(tab.id);
      await setUiStateForRpc({ preview: 'full' });
      await renderPreview();
      if (previewPane.classList.contains('html-mode')) {
        rpcFail('invalid_params', 'an HTML page has no print layout: only a Markdown note can be saved as a PDF');
      }
      flushPreviewMountIfPending(previewPane);
      await waitForDiagrams(previewPane, 4000);
      if (!window.PrintPreview) await loadScript('js/print_preview.js?v=1.0.1');
      if (!window.PrintPanel) await loadScript('js/print_panel.js?v=1.0.1');
      restoreDiagrams = await window.PrintPreview.prepare(previewPane, {
        resetMermaid: () => { mermaidAppliedTone = null; applyMermaidTone(); },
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
      try {
        if (before.activeTabId && before.activeTabId !== activeTabId && getTab(before.activeTabId)) selectTab(before.activeTabId);
        if (before.preview !== rpcPreviewState()) await setUiStateForRpc({ preview: before.preview });
      } catch (e) { /* the view stays as it is: the PDF is what was asked for */ }
      rpcPrintBusy = false;
      setPrintButtonsDisabled(false);
    }
  }

  // Expose programmatic RPC interface for CLI, Unix pipe, and Agent operations
  function ensureRpcBridge() {
    if (typeof window === 'undefined') return null;
    if (!window.__sykiPtyLoopRPC) {
      window.__sykiPtyLoopRPC = {
        list: function () {
          return (agentBridge && typeof agentBridge.listLoops === 'function') ? agentBridge.listLoops() : [];
        },
        start: function (opts) {
          if (!agentBridge || typeof agentBridge.startHarnessLoop !== 'function') {
            throw new Error('harness loop bridge is not ready');
          }
          return agentBridge.startHarnessLoop(opts || {});
        },
        stop: function (id, force) {
          if (!agentBridge || typeof agentBridge.stopHarnessLoop !== 'function') {
            throw new Error('harness loop bridge is not ready');
          }
          return agentBridge.stopHarnessLoop(id, !!force);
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
    getTabs: function () { return tabs; },
    getViewState: function () {
      return { activeTabId: activeTabId, isSplitMode: isSplitMode, secondaryTabId: secondaryTabId };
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
      if (tab.id === activeTabId) {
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
        if (tabId === activeTabId) {
          editor = editorEl;
          resolvedTabId = activeTabId;
        } else if (isSplitMode && tabId === secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
          editor = editorSecondary;
          resolvedTabId = secondaryTabId;
        } else {
          if (!getTab(tabId)) rpcFail('not_found', 'no such tab: ' + tabId);
          selectTab(tabId);
          editor = editorEl;
          resolvedTabId = activeTabId;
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
        if (tabId === activeTabId) {
          editor = editorEl;
        } else if (isSplitMode && tabId === secondaryTabId && secondaryViewMode === 'editor' && editorSecondary) {
          editor = editorSecondary;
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
    getConfig: function () { return config; },
    setUiStateForRpc: setUiStateForRpc,
    printPdfForRpc: printPdfForRpc,
    openPanelForRpc: openPanelForRpc
  });
    return window.__sykiRPC;
  }
  ensureRpcBridge();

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
      const statTasksEl = document.getElementById('stat-tasks');
      if (statTasksEl && !statTasksEl.dataset.deferredTaskHook) {
        statTasksEl.dataset.deferredTaskHook = '1';
        statTasksEl.addEventListener('click', () => {
          if (window.TaskManager) return;
          ensureDeferredBootScripts()
            .then(() => {
              if (window.TaskManager && typeof window.TaskManager.togglePanel === 'function') {
                window.TaskManager.togglePanel();
              }
            })
            .catch(() => {});
        });
      }
      if (!window.__sykiDeferredAltTHook) {
        window.__sykiDeferredAltTHook = true;
        document.addEventListener('keydown', (e) => {
          if (window.TaskManager) return;
          if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 't' || e.key === 'T' || e.code === 'KeyT')) {
            e.preventDefault();
            ensureDeferredBootScripts()
              .then(() => {
                if (window.TaskManager && typeof window.TaskManager.togglePanel === 'function') {
                  window.TaskManager.togglePanel();
                }
              })
              .catch(() => {});
          }
        });
      }
    }
    if ((!cssUrl || window.__bootDeferredCSSLoaded) && (!jsUrl || window.__bootDeferredJSLoaded)) return;
    if (window.__bootDeferredLoading) return;
    window.__bootDeferredLoading = true;
    const inject = () => {
      if (typeof document === 'undefined' || !document.head) return;
      ensureDeferredBootCss();
      ensureDeferredBootScripts().catch(() => {});
    };
    setTimeout(inject, Math.max(BOOT_POLICY.deferredScriptDelayMs, 3000));
  }

  let pluginPlatformPromise = null;
  let pluginPlatformState = null;

  function loadPluginPlatformScripts() {
    if (window.SykiBootstrap && typeof window.SykiBootstrap.createSykiPlatform === 'function') {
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
          modelLower.startsWith('syki-decision')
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
        if (provider.toLowerCase() === 'syki-decision') {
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
        toast: (msg) => { if (typeof showMessage === 'function') showMessage(String(msg || ''), 3000); },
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
        if (window.SykiPluginRuntime && typeof window.SykiPluginRuntime.filterAllowedPermissions === 'function') {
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
        breaker: (window.SykiPluginRuntime && typeof window.SykiPluginRuntime.createCircuitBreaker === 'function')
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
    return !!(typeof window !== 'undefined' && window.A11y && typeof window.A11y.announce === 'function');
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

  async function approveAndReloadPlugin(pluginId, sha256, requestedPermissions) {
    const id = String(pluginId);
    const perms = Array.isArray(requestedPermissions) ? requestedPermissions : [];
    if (window.backend && typeof window.backend.approvePlugin === 'function') {
      await window.backend.approvePlugin(id, String(sha256 || ''), perms);
    }
    dismissedPluginNotices.delete(id);
    const { platform } = await ensurePluginPlatform();
    const res = await platform.pluginManager.reload(id, Date.now());
    updatePluginStatusPill();
    await refreshPluginsHub();
    announcePluginStatusUpdate(id, res, platform.pluginManager.getStatus());
    return res;
  }

  async function resetAndReloadPlugin(pluginId) {
    const id = String(pluginId);
    const { platform } = await ensurePluginPlatform();
    if (typeof platform.pluginManager.resetBreaker === 'function') {
      platform.pluginManager.resetBreaker(id);
    }
    dismissedPluginNotices.delete(id);
    const res = await platform.pluginManager.reload(id, Date.now());
    updatePluginStatusPill();
    await refreshPluginsHub();
    announcePluginStatusUpdate(id, res, platform.pluginManager.getStatus());
    return res;
  }

  async function revokeAndUnloadPlugin(pluginId) {
    const id = String(pluginId);
    if (window.backend && typeof window.backend.revokePlugin === 'function') {
      await window.backend.revokePlugin(id);
    }
    const { platform } = await ensurePluginPlatform();
    if (typeof platform.pluginManager.setDevMode === 'function') {
      platform.pluginManager.setDevMode(id, false);
    }
    platform.pluginManager.unload(id);
    dismissedPluginNotices.delete(id);
    const res = await platform.pluginManager.reload(id, Date.now());
    updatePluginStatusPill();
    await refreshPluginsHub();
    announcePluginStatusUpdate(id, res, platform.pluginManager.getStatus());
    return res;
  }

  async function setPluginDevModeFlag(pluginId, enabled) {
    const id = String(pluginId);
    const next = Boolean(enabled);
    let ok = true;
    if (window.backend && typeof window.backend.setPluginDevMode === 'function') {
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
        throw new Error(t('pluginActionErrorGenericDetail'));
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
      const discovered = (window.backend && typeof window.backend.listPlugins === 'function')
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
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        updateState: { get() { return updateState; }, set(v) { updateState = v; }, enumerable: true, configurable: true },
        updateCheckPromise: { get() { return updateCheckPromise; }, set(v) { updateCheckPromise = v; }, enumerable: true, configurable: true },
        updateNoticeQueuedFor: { get() { return updateNoticeQueuedFor; }, set(v) { updateNoticeQueuedFor = v; }, enumerable: true, configurable: true },
        appVersionCache: { get() { return appVersionCache; }, set(v) { appVersionCache = v; }, enumerable: true, configurable: true },
        helpMenuHandlers: { get() { return helpMenuHandlers; }, set(v) { helpMenuHandlers = v; }, enumerable: true, configurable: true },
        helpMenuController: { get() { return helpMenuController; }, set(v) { helpMenuController = v; }, enumerable: true, configurable: true },
        helpMenuBound: { get() { return helpMenuBound; }, set(v) { helpMenuBound = v; }, enumerable: true, configurable: true },
        diskVerifyInFlight: { get() { return diskVerifyInFlight; }, set(v) { diskVerifyInFlight = v; }, enumerable: true, configurable: true },
        diskVerifyRerunPending: { get() { return diskVerifyRerunPending; }, set(v) { diskVerifyRerunPending = v; }, enumerable: true, configurable: true },
        pluginPlatformPromise: { get() { return pluginPlatformPromise; }, set(v) { pluginPlatformPromise = v; }, enumerable: true, configurable: true },
        pluginPlatformState: { get() { return pluginPlatformState; }, set(v) { pluginPlatformState = v; }, enumerable: true, configurable: true },
        pluginStatusPillBound: { get() { return pluginStatusPillBound; }, set(v) { pluginStatusPillBound = v; }, enumerable: true, configurable: true },
        pluginBootPromise: { get() { return pluginBootPromise; }, set(v) { pluginBootPromise = v; }, enumerable: true, configurable: true },
        UPDATE_API_URL: { get() { return UPDATE_API_URL; }, enumerable: true, configurable: true },
        UPDATE_CHECK_TIMEOUT_MS: { get() { return UPDATE_CHECK_TIMEOUT_MS; }, enumerable: true, configurable: true },
        updateCheckAtStartup: { get() { return updateCheckAtStartup; }, enumerable: true, configurable: true },
        appVersionString: { get() { return appVersionString; }, enumerable: true, configurable: true },
        releaseNotesUrlFor: { get() { return releaseNotesUrlFor; }, enumerable: true, configurable: true },
        applyUpdateBadge: { get() { return applyUpdateBadge; }, enumerable: true, configurable: true },
        helpButtonVisible: { get() { return helpButtonVisible; }, enumerable: true, configurable: true },
        checkForAppUpdates: { get() { return checkForAppUpdates; }, enumerable: true, configurable: true },
        openExternalUrl: { get() { return openExternalUrl; }, enumerable: true, configurable: true },
        openAboutDialog: { get() { return openAboutDialog; }, enumerable: true, configurable: true },
        isHelpMenuOpen: { get() { return isHelpMenuOpen; }, enumerable: true, configurable: true },
        restoreHelpMenuFocus: { get() { return restoreHelpMenuFocus; }, enumerable: true, configurable: true },
        positionHelpMenu: { get() { return positionHelpMenu; }, enumerable: true, configurable: true },
        prepareHelpMenuOpen: { get() { return prepareHelpMenuOpen; }, enumerable: true, configurable: true },
        handleHelpMenuArrowKey: { get() { return handleHelpMenuArrowKey; }, enumerable: true, configurable: true },
        bindHelpMenuOnce: { get() { return bindHelpMenuOnce; }, enumerable: true, configurable: true },
        closeHelpMenu: { get() { return closeHelpMenu; }, enumerable: true, configurable: true },
        openHelpMenu: { get() { return openHelpMenu; }, enumerable: true, configurable: true },
        rpcFail: { get() { return rpcFail; }, enumerable: true, configurable: true },
        rpcHash: { get() { return rpcHash; }, enumerable: true, configurable: true },
        resolveTab: { get() { return resolveTab; }, enumerable: true, configurable: true },
        lfText: { get() { return lfText; }, enumerable: true, configurable: true },
        rangeOffsets: { get() { return rangeOffsets; }, enumerable: true, configurable: true },
        editThroughEditor: { get() { return editThroughEditor; }, enumerable: true, configurable: true },
        afterRpcTabEdit: { get() { return afterRpcTabEdit; }, enumerable: true, configurable: true },
        writeTabText: { get() { return writeTabText; }, enumerable: true, configurable: true },
        pathKey: { get() { return pathKey; }, enumerable: true, configurable: true },
        findTabByPath: { get() { return findTabByPath; }, enumerable: true, configurable: true },
        adoptDiskText: { get() { return adoptDiskText; }, enumerable: true, configurable: true },
        rememberDiskText: { get() { return rememberDiskText; }, enumerable: true, configurable: true },
        reconcileWithDisk: { get() { return reconcileWithDisk; }, enumerable: true, configurable: true },
        runVerifyRestoredTabsAgainstDiskOnce: { get() { return runVerifyRestoredTabsAgainstDiskOnce; }, enumerable: true, configurable: true },
        verifyRestoredTabsAgainstDisk: { get() { return verifyRestoredTabsAgainstDisk; }, enumerable: true, configurable: true },
        tabHasUnsavedText: { get() { return tabHasUnsavedText; }, enumerable: true, configurable: true },
        releasePathFromOtherTabs: { get() { return releasePathFromOtherTabs; }, enumerable: true, configurable: true },
        sameTextIgnoringEol: { get() { return sameTextIgnoringEol; }, enumerable: true, configurable: true },
        closeTabForRpc: { get() { return closeTabForRpc; }, enumerable: true, configurable: true },
        rpcRevealOffset: { get() { return rpcRevealOffset; }, enumerable: true, configurable: true },
        rpcPreviewState: { get() { return rpcPreviewState; }, enumerable: true, configurable: true },
        rpcUiState: { get() { return rpcUiState; }, enumerable: true, configurable: true },
        setUiStateForRpc: { get() { return setUiStateForRpc; }, enumerable: true, configurable: true },
        RPC_PANELS: { get() { return RPC_PANELS; }, enumerable: true, configurable: true },
        openPanelForRpc: { get() { return openPanelForRpc; }, enumerable: true, configurable: true },
        openScrapsSearchForRpc: { get() { return openScrapsSearchForRpc; }, enumerable: true, configurable: true },
        waitForDiagrams: { get() { return waitForDiagrams; }, enumerable: true, configurable: true },
        printPdfForRpc: { get() { return printPdfForRpc; }, enumerable: true, configurable: true },
        ensureRpcBridge: { get() { return ensureRpcBridge; }, enumerable: true, configurable: true },
        dirOfPath: { get() { return dirOfPath; }, enumerable: true, configurable: true },
        getTabIdForEditor: { get() { return getTabIdForEditor; }, enumerable: true, configurable: true },
        getNoteDir: { get() { return getNoteDir; }, enumerable: true, configurable: true },
        scheduleDeferredBootScripts: { get() { return scheduleDeferredBootScripts; }, enumerable: true, configurable: true },
        loadPluginPlatformScripts: { get() { return loadPluginPlatformScripts; }, enumerable: true, configurable: true },
        pendingDecisionRequests: { get() { return pendingDecisionRequests; }, enumerable: true, configurable: true },
        resolveEffectiveDecisionConfig: { get() { return resolveEffectiveDecisionConfig; }, enumerable: true, configurable: true },
        queryDecisionModel: { get() { return queryDecisionModel; }, enumerable: true, configurable: true },
        ensurePluginPlatform: { get() { return ensurePluginPlatform; }, enumerable: true, configurable: true },
        PLUGIN_PERM_I18N_KEYS: { get() { return PLUGIN_PERM_I18N_KEYS; }, enumerable: true, configurable: true },
        formatPluginPermission: { get() { return formatPluginPermission; }, enumerable: true, configurable: true },
        pluginStatusBadgeMeta: { get() { return pluginStatusBadgeMeta; }, enumerable: true, configurable: true },
        dismissedPluginNotices: { get() { return dismissedPluginNotices; }, enumerable: true, configurable: true },
        getCachedPluginStatuses: { get() { return getCachedPluginStatuses; }, enumerable: true, configurable: true },
        bindPluginStatusPillOnce: { get() { return bindPluginStatusPillOnce; }, enumerable: true, configurable: true },
        updatePluginStatusPill: { get() { return updatePluginStatusPill; }, enumerable: true, configurable: true },
        normalizePluginSettingFields: { get() { return normalizePluginSettingFields; }, enumerable: true, configurable: true },
        hasA11yAnnounce: { get() { return hasA11yAnnounce; }, enumerable: true, configurable: true },
        announcePluginsHub: { get() { return announcePluginsHub; }, enumerable: true, configurable: true },
        announcePluginStatusUpdate: { get() { return announcePluginStatusUpdate; }, enumerable: true, configurable: true },
        isPluginsHubFocusLost: { get() { return isPluginsHubFocusLost; }, enumerable: true, configurable: true },
        getPluginsHubFocusableControls: { get() { return getPluginsHubFocusableControls; }, enumerable: true, configurable: true },
        capturePluginsHubFocus: { get() { return capturePluginsHubFocus; }, enumerable: true, configurable: true },
        restorePluginsHubFocus: { get() { return restorePluginsHubFocus; }, enumerable: true, configurable: true },
        approveAndReloadPlugin: { get() { return approveAndReloadPlugin; }, enumerable: true, configurable: true },
        resetAndReloadPlugin: { get() { return resetAndReloadPlugin; }, enumerable: true, configurable: true },
        revokeAndUnloadPlugin: { get() { return revokeAndUnloadPlugin; }, enumerable: true, configurable: true },
        setPluginDevModeFlag: { get() { return setPluginDevModeFlag; }, enumerable: true, configurable: true },
        formatPluginErrorDetail: { get() { return formatPluginErrorDetail; }, enumerable: true, configurable: true },
        setPluginCardFeedback: { get() { return setPluginCardFeedback; }, enumerable: true, configurable: true },
        setPluginsHubStatus: { get() { return setPluginsHubStatus; }, enumerable: true, configurable: true },
        setPluginsHubError: { get() { return setPluginsHubError; }, enumerable: true, configurable: true },
        isPluginsSafeMode: { get() { return isPluginsSafeMode; }, enumerable: true, configurable: true },
        syncPluginsHubToolbarState: { get() { return syncPluginsHubToolbarState; }, enumerable: true, configurable: true },
        openPluginsFolder: { get() { return openPluginsFolder; }, enumerable: true, configurable: true },
        rescanPlugins: { get() { return rescanPlugins; }, enumerable: true, configurable: true },
        bindPluginsHubToolbarOnce: { get() { return bindPluginsHubToolbarOnce; }, enumerable: true, configurable: true },
        refreshPluginsHub: { get() { return refreshPluginsHub; }, enumerable: true, configurable: true },
        hasPotentialPlugins: { get() { return hasPotentialPlugins; }, enumerable: true, configurable: true },
        bootPluginsOnce: { get() { return bootPluginsOnce; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
