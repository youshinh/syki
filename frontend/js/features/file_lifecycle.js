// syki feature module: file_lifecycle
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.fileLifecycle = function init_file_lifecycle(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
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
    const info = window.DiskSync && typeof window.DiskSync.classifySaveError === 'function'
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
    const info = window.DiskSync && typeof window.DiskSync.classifySaveError === 'function'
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
    if (window.VoiceInput && typeof window.VoiceInput.isRecording === 'function' && window.VoiceInput.isRecording()) return false;
    const text = getTabText(tab.id);
    const raw = String(text == null ? tab.content : text).trim();
    if (raw === '' || /⦅[^⦆]*⦆/.test(raw)) return false;
    if (typeof holdsWaitingAnchor === 'function' && holdsWaitingAnchor(tab.id, raw)) return false;
    if (window.NoteTitle && typeof window.NoteTitle.analyze === 'function' && !window.NoteTitle.analyze(raw).title) return false;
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
          window.DiskSync &&
          typeof window.DiskSync.classifySaveError === 'function' &&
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
          if (window.DiskSync && typeof window.DiskSync.summarizeDiff === 'function' && window.backend && typeof window.backend.readFileByPath === 'function') {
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
      if (window.NoteTitle && typeof window.NoteTitle.sanitizeFileName === 'function') {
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

    if (window.backend && window.backend.scanFolderFiles) {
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
      trigger.classList.add('status-ai-unset');
      trigger.classList.remove('status-ai-error', 'status-ai-paused');
      trigger.removeAttribute('aria-haspopup');
    } else {
      const textCfg = (config && config.text) || {};
      const local = !isCloudEndpoint(textCfg);
      const model = String(textCfg.model == null ? '' : textCfg.model).trim();
      trigger.textContent = t(local ? 'statAiLocal' : 'statAiCloud');
      trigger.title = t(local ? 'statAiTitleLocal' : 'statAiTitleCloud', { model });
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

  function renderPiiStatus() {
    if (!statPii) return;
    const textCfg = config && config.text;
    const hasConfiguredEndpoint = Boolean(
      textCfg && (
        String(textCfg.provider || '').trim() ||
        String(textCfg.baseUrl || '').trim() ||
        String(textCfg.model || '').trim()
      )
    );
    const cloud = hasConfiguredEndpoint && isCloudEndpoint(config && config.text);
    statPii.classList.toggle('hidden', !cloud);
    const on = isPiiMaskActive();
    statPii.classList.toggle('status-disabled', !on);
    statPii.setAttribute('aria-pressed', on ? 'true' : 'false');
    const tip = on ? t('statPiiOnTooltip') : t('statPiiOffTooltip');
    statPii.title = tip;
    statPii.setAttribute('aria-label', tip);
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
    renderPiiStatus();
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
    const isDiagram = kind === 'diagram' || (!liteDownloading && diagramDownloading);
    if (!isAskBarOpen()) {
      openInlinePromptBar();
    }
    if (isDiagram) {
      if (currentInlinePromptContext) currentInlinePromptContext.diagramMode = true;
      syncInlinePromptDiagramState();
      const pct = (typeof diagramDownloadPct === 'number' && Number.isFinite(diagramDownloadPct)) ? diagramDownloadPct : 0;
      const statusText = (inlinePromptDiagramStatus && inlinePromptDiagramStatus.textContent)
        ? undefined
        : t('sykiDiagramInstallPreparing');
      setInlineDiagramInstallUi({ active: true, pct, statusText });
      if (btnInlineDiagramCancel && !btnInlineDiagramCancel.classList.contains('hidden')) {
        btnInlineDiagramCancel.focus();
      }
      return;
    }
    if (currentInlinePromptContext) currentInlinePromptContext.diagramMode = false;
    syncInlinePromptDiagramState();
    setInlinePromptSetupState(false);
    setInlinePromptChoiceState(true);
    if (btnInlinePromptSend) btnInlinePromptSend.disabled = true;
    const pct = (typeof liteDownloadPct === 'number' && Number.isFinite(liteDownloadPct)) ? liteDownloadPct : 0;
    const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
    const model = (preset && preset.defaultModel) || 'syki-lite-v5';
    const statusText = (inlinePromptLiteStatus && inlinePromptLiteStatus.textContent)
      ? undefined
      : t('aiChoiceLitePreparing', { model });
    setInlineLiteInstallUi({ active: true, pct, statusText });
    if (btnAiChoiceLiteCancel && !btnAiChoiceLiteCancel.classList.contains('hidden')) {
      btnAiChoiceLiteCancel.focus();
    }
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
  let toastSeq = 0;
  let interactiveToastActive = false;
  let interactiveToastOpener = null;
  let interactiveToastStatLiveBackup = null;
  let interactiveToastText = '';
  let floatingToastListenersBound = false;

  function isInteractiveToastOpen() {
    return !!(floatingToast && interactiveToastActive && !floatingToast.classList.contains('hidden'));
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

  function restoreToastFocus(preferredEl) {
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
    const prevText = interactiveToastText;
    interactiveToastActive = false;
    interactiveToastOpener = null;
    interactiveToastText = '';

    if (floatingToast) {
      floatingToast.textContent = '';
      floatingToast.classList.remove('floating-toast-important', 'floating-toast-interactive');
      floatingToast.classList.add('hidden');
      floatingToast.setAttribute('aria-hidden', 'true');
      floatingToast.style.bottom = '';
    }
    if (statMessage && prevText && statMessage.textContent === prevText) {
      statMessage.textContent = '';
      statMessage.title = '';
      statMessage.removeAttribute('data-quiet');
      statMessage.removeAttribute('data-important');
    }
    restoreStatMessageLive();

    if (opts && opts.restoreFocus && (hadFocus || !document.activeElement || document.activeElement === document.body || document.activeElement === document.documentElement)) {
      restoreToastFocus(opener);
    }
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
    if (statusOverflowMenu && !statusOverflowMenu.classList.contains('hidden')) {
      const r = statusOverflowMenu.getBoundingClientRect();
      if (r && r.height > 0) {
        floatingToast.style.bottom = `${Math.round(window.innerHeight - r.top + 10)}px`;
        return;
      }
    }
    if (typeof cliFilterBar !== 'undefined' && cliFilterBar && !cliFilterBar.classList.contains('hidden')) {
      const r = cliFilterBar.getBoundingClientRect();
      if (r && r.height > 0 && (window.innerHeight - r.top) < 220) {
        floatingToast.style.bottom = `${Math.round(window.innerHeight - r.top + 10)}px`;
        return;
      }
    }
    floatingToast.style.bottom = '';
  }

  function showMessage(msg, duration, opts) {
    const seq = ++toastSeq;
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
    const keepActiveInteractiveToast = !isInteractive && isInteractiveToastOpen() && (isFocusInsideFloatingToast() || isQuiet);

    if (isInteractive) {
      pauseStatMessageLive();
    } else if (!keepActiveInteractiveToast && interactiveToastActive) {
      interactiveToastActive = false;
      interactiveToastOpener = null;
      interactiveToastText = '';
      restoreStatMessageLive();
    }

    // The marks first, the text last: the status bar watches the text (css/chrome.css and js/chrome_overlay.js read both).
    if (isQuiet) statMessage.setAttribute('data-quiet', ''); else statMessage.removeAttribute('data-quiet');
    if (isImportant) statMessage.setAttribute('data-important', ''); else statMessage.removeAttribute('data-important');
    statMessage.textContent = text;
    statMessage.title = text;

    if (floatingToast && !keepActiveInteractiveToast) {
      const isZen = document.body && document.body.classList.contains('zen-mode');
      const isNarrow = typeof window !== 'undefined' && window.innerWidth <= NARROW_CHROME_BREAKPOINT;
      const shouldFloat = trimmed.length > 0 && (isImportant || hasActions || (isNarrow && !isZen));
      if (shouldFloat) {
        floatingToast.textContent = '';
        floatingToast.classList.toggle('floating-toast-important', isImportant);
        floatingToast.classList.toggle('floating-toast-interactive', isInteractive);
        if (isInteractive) {
          ensureFloatingToastListeners();
          rememberToastOpener();
          interactiveToastActive = true;
          interactiveToastText = text;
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
          if (typeof window !== 'undefined' && window.A11y && typeof window.A11y.announce === 'function') {
            window.A11y.announce(trimmed, isImportant ? 'assertive' : 'polite');
          }
        } else {
          floatingToast.textContent = text;
          floatingToast.setAttribute('aria-hidden', 'true');
        }
        floatingToast.classList.remove('hidden');
        syncFloatingToastOffset();
      } else {
        floatingToast.textContent = '';
        floatingToast.classList.remove('floating-toast-important', 'floating-toast-interactive');
        floatingToast.classList.add('hidden');
        floatingToast.setAttribute('aria-hidden', 'true');
        floatingToast.style.bottom = '';
      }
    }

    if (isInteractive) {
      return;
    }

    setTimeout(() => {
      if (seq === toastSeq && statMessage.textContent === text) {
        statMessage.textContent = '';
        statMessage.title = '';
        statMessage.removeAttribute('data-quiet');
        statMessage.removeAttribute('data-important');
        if (floatingToast && !interactiveToastActive) {
          floatingToast.textContent = '';
          floatingToast.classList.remove('floating-toast-important', 'floating-toast-interactive');
          floatingToast.classList.add('hidden');
          floatingToast.setAttribute('aria-hidden', 'true');
        }
      }
    }, duration || 2500);
  }
  // Exposed so helper modules can surface their own status toasts
  // (e.g. "no slot found" / "already running") through the same status-bar message
  // area, the same way getCharPixelCoords is shared.
  window.showMessage = showMessage;

  // A message or structured RPC Error from the backend in the active UI language (see go_text.js).
  function goErr(err) {
    const lang = (config.general && config.general.language) || 'en';
    if (window.GoText && typeof window.GoText.localizeError === 'function') {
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

    // Schedule background memory trimming when editing idles
    scheduleMemoryTrim();

  }

  editorEl.addEventListener('beforeinput', (e) => {
    captureBeforeInputHint(editorEl, e);
  });

  editorEl.addEventListener('compositionstart', () => {
    isComposing = true;
    if (tabUndoHistory && activeTabId) tabUndoHistory.flush(activeTabId);
    pendingCompositionSnap.set(editorEl, {
      text: editorEl.value,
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

  editorEl.addEventListener('compositionend', (e) => {
    isComposing = false;
    const compSnap = pendingCompositionSnap.get(editorEl);
    pendingCompositionSnap.delete(editorEl);
    const committedText = editorEl.value;
    const committedSel = { start: editorEl.selectionStart, end: editorEl.selectionEnd };
    const compScrollTop = compSnap ? compSnap.scrollTop : cachedPrimaryScrollTop;
    if (tabUndoHistory && activeTabId) {
      const prevText = compSnap ? compSnap.text : tabUndoHistory.getLastText(activeTabId);
      tabUndoHistory.record(activeTabId, committedText, {
        prevText: typeof prevText === 'string' ? prevText : '',
        selBefore: compSnap ? compSnap.sel : undefined,
        selAfter: committedSel,
        scrollTop: compScrollTop,
        atomic: true,
      });
    }
    let guardHandled = false;
    suppressAutoHistoryDepth++;
    try {
      guardHandled = !!handleZenkakuGuardOnCompositionEnd(editorEl, e && e.data);
      offerEnglishRetype(e && e.data);
      if (!guardHandled) {
        onEditorInput(editorEl, getTab(activeTabId), false);
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (guardHandled && tabUndoHistory && activeTabId && editorEl.value !== committedText) {
      tabUndoHistory.record(activeTabId, editorEl.value, {
        prevText: committedText,
        selBefore: committedSel,
        selAfter: { start: editorEl.selectionStart, end: editorEl.selectionEnd },
        scrollTop: cachedPrimaryScrollTop,
        atomic: true,
      });
    }
    if (agentBridge) {
      agentBridge.flushPendingLoopNoteSyncs();
      agentBridge.scheduleLiveLoopInstructionSync(getTab(activeTabId));
    }
    triggerCursorAuraDebounced();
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
  function getLayoutScrollContainers() {
    if (!layoutScrollContainers) {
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

  function resetLayoutContainerScrolls() {
    const containers = getLayoutScrollContainers();
    for (let i = 0; i < containers.length; i++) {
      const c = containers[i];
      if (c.scrollTop !== 0) c.scrollTop = 0;
      if (c.scrollLeft !== 0) c.scrollLeft = 0;
    }
  }

  let resetLayoutScrollsRafId = 0;
  function scheduleResetLayoutContainerScrolls() {
    if (resetLayoutScrollsRafId) return;
    if (typeof requestAnimationFrame === 'function') {
      resetLayoutScrollsRafId = requestAnimationFrame(() => {
        resetLayoutScrollsRafId = 0;
        resetLayoutContainerScrolls();
      });
    } else {
      resetLayoutContainerScrolls();
    }
  }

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
    resetLayoutContainerScrolls();
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
  });
  editorEl.addEventListener('scroll', () => {
    scheduleResetLayoutContainerScrolls();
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
      searchMatches();
    }
    scheduleUpdateStatusBar();
    triggerCursorAuraDebounced();
    warmEditorToolsLazily();
  });
  editorEl.addEventListener('blur', () => {
    isComposing = false;
    pendingCompositionSnap.delete(editorEl);
    hideCursorAura(true);
  });
  window.addEventListener('blur', () => {
    isComposing = false;
    pendingCompositionSnap.delete(editorEl);
    if (editorSecondary) pendingCompositionSnap.delete(editorSecondary);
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
      pendingCompositionSnap.set(editorSecondary, {
        text: editorSecondary.value,
        sel: { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd },
        scrollTop: cachedSecondaryScrollTop,
      });
      hideCursorAura(true);
    });
    editorSecondary.addEventListener('compositionend', (e) => {
      isComposing = false;
      const compSnap = pendingCompositionSnap.get(editorSecondary);
      pendingCompositionSnap.delete(editorSecondary);
      const committedText = editorSecondary.value;
      const committedSel = { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd };
      const compScrollTop = compSnap ? compSnap.scrollTop : cachedSecondaryScrollTop;
      if (tabUndoHistory && secondaryTabId) {
        const prevText = compSnap ? compSnap.text : tabUndoHistory.getLastText(secondaryTabId);
        tabUndoHistory.record(secondaryTabId, committedText, {
          prevText: typeof prevText === 'string' ? prevText : '',
          selBefore: compSnap ? compSnap.sel : undefined,
          selAfter: committedSel,
          scrollTop: compScrollTop,
          atomic: true,
        });
      }
      let guardHandled = false;
      suppressAutoHistoryDepth++;
      try {
        guardHandled = !!handleZenkakuGuardOnCompositionEnd(editorSecondary, e && e.data);
        if (!guardHandled) {
          onEditorInput(editorSecondary, getTab(secondaryTabId), false);
        }
      } finally {
        suppressAutoHistoryDepth--;
      }
      if (guardHandled && tabUndoHistory && secondaryTabId && editorSecondary.value !== committedText) {
        tabUndoHistory.record(secondaryTabId, editorSecondary.value, {
          prevText: committedText,
          selBefore: committedSel,
          selAfter: { start: editorSecondary.selectionStart, end: editorSecondary.selectionEnd },
          scrollTop: cachedSecondaryScrollTop,
          atomic: true,
        });
      }
      if (agentBridge) {
        agentBridge.flushPendingLoopNoteSyncs();
        agentBridge.scheduleLiveLoopInstructionSync(getTab(secondaryTabId));
      }
      triggerCursorAuraDebounced();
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
      scheduleResetLayoutContainerScrolls();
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
        searchMatches();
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
      resetLayoutContainerScrolls();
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
      resetLayoutContainerScrolls();
      scheduleUpdateStatusBar();
      triggerCursorAuraDebounced();
    });

    editorSecondary.addEventListener('blur', () => {
      isComposing = false;
      pendingCompositionSnap.delete(editorSecondary);
      hideCursorAura(true);
    });

    // Smart Enter list continuation, Tab/Shift+Tab indent-unindent, and selection auto-pairing
    // parity with the primary editor. Ghost text / IME suggestion acceptance is deliberately
    // NOT wired here: that overlay (#ghost-overlay) only ever renders over the primary pane.
    editorSecondary.addEventListener('keydown', (e) => {
      if (handleUndoRedoKeydown(editorSecondary, e)) return;
      if (handleEditorSmartKeydown(editorSecondary, e)) return;
      const isTabKey = e.key === 'Tab' || (e.code === 'Tab' && !e.isComposing);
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
      if (window.FileAnchor && typeof window.FileAnchor.handleDrop === 'function') {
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
      if (!(window.backend && window.backend.saveAsset)) {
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

    if (handleUndoRedoKeydown(editorEl, e)) return;
    if (handleEditorSmartKeydown(editorEl, e)) return;

    const isTabKey = e.key === 'Tab' || (e.code === 'Tab' && !e.isComposing);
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
        if (window.LineGutter && window.LineGutter.invalidate) {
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
  const chromeOverlay = window.ChromeOverlay && window.ChromeOverlay.create ? window.ChromeOverlay.create({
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
    focusNote: () => { const ed = getActiveEditor(); if (ed) ed.focus(); }
  }) : null;

  // --- Zen Mode (Distraction-Free Focus): the permanent switch (Shift+F11). The text keeps its (wider) margins; the header and the
  // status bar stay away until the pointer waits at the top / bottom edge, focus goes into them (F6), a failure is reported or a
  // recording runs (js/chrome_overlay.js, css/chrome.css). An ordinary status message is not shown (it stays in the live region). ---
  function toggleZenMode() {
    const isZen = document.body.classList.toggle('zen-mode');
    if (chromeOverlay) chromeOverlay.setZen(isZen);
    // The text's margin changed (css/chrome.css, body.zen-mode): the hidden copies that measure where a character is must measure again
    invalidateCharPixelMirrors();
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks();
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
    if (wasPinned && !isTabsPinned) closeStripsAfterUnpin();
    document.body.classList.toggle('tabs-pinned', isTabsPinned);
    if (isTabsPinned && tabDock) { tabDock.destroy(); tabDock = null; tabDockLoading = false; }
    if (tabIndexLeft) tabIndexLeft.classList.toggle('is-pinned', isTabsPinned);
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
    if (window.backend && window.backend.toggleFullscreen) {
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
  if (window.ImmersiveExit) {
    const immersiveExit = window.ImmersiveExit.create({
      document: document,
      window: window,
      label: t('immersiveExitTitle'),
      isImmersive: () => document.body.classList.contains('zen-mode') || document.body.classList.contains('is-fullscreen'),
      onExit: () => {
        if (document.body.classList.contains('is-fullscreen')) toggleFullscreen();
        if (document.body.classList.contains('zen-mode')) toggleZenMode();
        refocusEditor();
      }
    });
    immersiveExit.ensure(); // in the page from the start, so that Tab can reach it too
  }
  document.addEventListener('fullscreenchange', syncFullscreenState);
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        nativeDialogBusy: { get() { return nativeDialogBusy; }, set(v) { nativeDialogBusy = v; }, enumerable: true, configurable: true },
        htmlExportLoadingPromise: { get() { return htmlExportLoadingPromise; }, set(v) { htmlExportLoadingPromise = v; }, enumerable: true, configurable: true },
        workspaceRootPath: { get() { return workspaceRootPath; }, set(v) { workspaceRootPath = v; }, enumerable: true, configurable: true },
        workspaceNotes: { get() { return workspaceNotes; }, set(v) { workspaceNotes = v; }, enumerable: true, configurable: true },
        liteDownloading: { get() { return liteDownloading; }, set(v) { liteDownloading = v; }, enumerable: true, configurable: true },
        liteModelInstalled: { get() { return liteModelInstalled; }, set(v) { liteModelInstalled = v; }, enumerable: true, configurable: true },
        liteDownloadPct: { get() { return liteDownloadPct; }, set(v) { liteDownloadPct = v; }, enumerable: true, configurable: true },
        liteInstallReqId: { get() { return liteInstallReqId; }, set(v) { liteInstallReqId = v; }, enumerable: true, configurable: true },
        liteInstallFromAskBar: { get() { return liteInstallFromAskBar; }, set(v) { liteInstallFromAskBar = v; }, enumerable: true, configurable: true },
        diagramDownloading: { get() { return diagramDownloading; }, set(v) { diagramDownloading = v; }, enumerable: true, configurable: true },
        diagramDownloadPct: { get() { return diagramDownloadPct; }, set(v) { diagramDownloadPct = v; }, enumerable: true, configurable: true },
        diagramInstallReqId: { get() { return diagramInstallReqId; }, set(v) { diagramInstallReqId = v; }, enumerable: true, configurable: true },
        diagramInstallFromAskBar: { get() { return diagramInstallFromAskBar; }, set(v) { diagramInstallFromAskBar = v; }, enumerable: true, configurable: true },
        diagramModelInstalled: { get() { return diagramModelInstalled; }, set(v) { diagramModelInstalled = v; }, enumerable: true, configurable: true },
        meetingAudioCheck: { get() { return meetingAudioCheck; }, set(v) { meetingAudioCheck = v; }, enumerable: true, configurable: true },
        statusAiInitialized: { get() { return statusAiInitialized; }, set(v) { statusAiInitialized = v; }, enumerable: true, configurable: true },
        statusAiBootstrapHandler: { get() { return statusAiBootstrapHandler; }, set(v) { statusAiBootstrapHandler = v; }, enumerable: true, configurable: true },
        toastSeq: { get() { return toastSeq; }, set(v) { toastSeq = v; }, enumerable: true, configurable: true },
        interactiveToastActive: { get() { return interactiveToastActive; }, set(v) { interactiveToastActive = v; }, enumerable: true, configurable: true },
        interactiveToastOpener: { get() { return interactiveToastOpener; }, set(v) { interactiveToastOpener = v; }, enumerable: true, configurable: true },
        interactiveToastStatLiveBackup: { get() { return interactiveToastStatLiveBackup; }, set(v) { interactiveToastStatLiveBackup = v; }, enumerable: true, configurable: true },
        interactiveToastText: { get() { return interactiveToastText; }, set(v) { interactiveToastText = v; }, enumerable: true, configurable: true },
        floatingToastListenersBound: { get() { return floatingToastListenersBound; }, set(v) { floatingToastListenersBound = v; }, enumerable: true, configurable: true },
        startupNoticeFreeAt: { get() { return startupNoticeFreeAt; }, set(v) { startupNoticeFreeAt = v; }, enumerable: true, configurable: true },
        layoutScrollContainers: { get() { return layoutScrollContainers; }, set(v) { layoutScrollContainers = v; }, enumerable: true, configurable: true },
        resetLayoutScrollsRafId: { get() { return resetLayoutScrollsRafId; }, set(v) { resetLayoutScrollsRafId = v; }, enumerable: true, configurable: true },
        currentFontSize: { get() { return currentFontSize; }, set(v) { currentFontSize = v; }, enumerable: true, configurable: true },
        gutterObserversBound: { get() { return gutterObserversBound; }, set(v) { gutterObserversBound = v; }, enumerable: true, configurable: true },
        isTabsPinned: { get() { return isTabsPinned; }, set(v) { isTabsPinned = v; }, enumerable: true, configurable: true },
        withNativeDialog: { get() { return withNativeDialog; }, enumerable: true, configurable: true },
        saveInFlight: { get() { return saveInFlight; }, enumerable: true, configurable: true },
        saveTab: { get() { return saveTab; }, enumerable: true, configurable: true },
        markSavedUpTo: { get() { return markSavedUpTo; }, enumerable: true, configurable: true },
        syncEncodingStatus: { get() { return syncEncodingStatus; }, enumerable: true, configurable: true },
        writeTabToItsFile: { get() { return writeTabToItsFile; }, enumerable: true, configurable: true },
        rememberWritten: { get() { return rememberWritten; }, enumerable: true, configurable: true },
        flagDiskConflict: { get() { return flagDiskConflict; }, enumerable: true, configurable: true },
        confirmDiskConflict: { get() { return confirmDiskConflict; }, enumerable: true, configurable: true },
        reloadTabFromDisk: { get() { return reloadTabFromDisk; }, enumerable: true, configurable: true },
        saveFailureMessage: { get() { return saveFailureMessage; }, enumerable: true, configurable: true },
        confirmSaveFailure: { get() { return confirmSaveFailure; }, enumerable: true, configurable: true },
        handleAutosaveStatusClick: { get() { return handleAutosaveStatusClick; }, enumerable: true, configurable: true },
        suggestedNoteName: { get() { return suggestedNoteName; }, enumerable: true, configurable: true },
        joinDefaultNoteDir: { get() { return joinDefaultNoteDir; }, enumerable: true, configurable: true },
        canAutoCreate: { get() { return canAutoCreate; }, enumerable: true, configurable: true },
        saveTabNow: { get() { return saveTabNow; }, enumerable: true, configurable: true },
        saveActiveFile: { get() { return saveActiveFile; }, enumerable: true, configurable: true },
        scheduleAutoSave: { get() { return scheduleAutoSave; }, enumerable: true, configurable: true },
        armAutoSave: { get() { return armAutoSave; }, enumerable: true, configurable: true },
        buildPlainTextExportName: { get() { return buildPlainTextExportName; }, enumerable: true, configurable: true },
        exportPlainText: { get() { return exportPlainText; }, enumerable: true, configurable: true },
        ensureHtmlExport: { get() { return ensureHtmlExport; }, enumerable: true, configurable: true },
        renderMarkdownForExport: { get() { return renderMarkdownForExport; }, enumerable: true, configurable: true },
        copyAsRichText: { get() { return copyAsRichText; }, enumerable: true, configurable: true },
        openFolder: { get() { return openFolder; }, enumerable: true, configurable: true },
        loadWorkspaceFolder: { get() { return loadWorkspaceFolder; }, enumerable: true, configurable: true },
        openFile: { get() { return openFile; }, enumerable: true, configurable: true },
        SUPPORTED_ENCODINGS: { get() { return SUPPORTED_ENCODINGS; }, enumerable: true, configurable: true },
        setEncoding: { get() { return setEncoding; }, enumerable: true, configurable: true },
        refreshStatusAI: { get() { return refreshStatusAI; }, enumerable: true, configurable: true },
        getActiveModelDownload: { get() { return getActiveModelDownload; }, enumerable: true, configurable: true },
        setPredictStatus: { get() { return setPredictStatus; }, enumerable: true, configurable: true },
        toggleAutocomplete: { get() { return toggleAutocomplete; }, enumerable: true, configurable: true },
        isPiiMaskActive: { get() { return isPiiMaskActive; }, enumerable: true, configurable: true },
        renderPiiStatus: { get() { return renderPiiStatus; }, enumerable: true, configurable: true },
        togglePiiMask: { get() { return togglePiiMask; }, enumerable: true, configurable: true },
        renderHighContrastStatus: { get() { return renderHighContrastStatus; }, enumerable: true, configurable: true },
        renderAutosaveStatus: { get() { return renderAutosaveStatus; }, enumerable: true, configurable: true },
        renderImeStatus: { get() { return renderImeStatus; }, enumerable: true, configurable: true },
        initMeetingAudioSettings: { get() { return initMeetingAudioSettings; }, enumerable: true, configurable: true },
        voiceRefineEnabled: { get() { return voiceRefineEnabled; }, enumerable: true, configurable: true },
        toggleVoiceRefine: { get() { return toggleVoiceRefine; }, enumerable: true, configurable: true },
        toggleHighContrast: { get() { return toggleHighContrast; }, enumerable: true, configurable: true },
        toggleAutoSave: { get() { return toggleAutoSave; }, enumerable: true, configurable: true },
        toggleIME: { get() { return toggleIME; }, enumerable: true, configurable: true },
        ensureActionConfig: { get() { return ensureActionConfig; }, enumerable: true, configurable: true },
        updateActionStatus: { get() { return updateActionStatus; }, enumerable: true, configurable: true },
        reopenAskBarForDownload: { get() { return reopenAskBarForDownload; }, enumerable: true, configurable: true },
        attachStatusAiBootstrap: { get() { return attachStatusAiBootstrap; }, enumerable: true, configurable: true },
        initStatusAI: { get() { return initStatusAI; }, enumerable: true, configurable: true },
        insertDateAtCursor: { get() { return insertDateAtCursor; }, enumerable: true, configurable: true },
        NARROW_CHROME_BREAKPOINT: { get() { return NARROW_CHROME_BREAKPOINT; }, enumerable: true, configurable: true },
        isInteractiveToastOpen: { get() { return isInteractiveToastOpen; }, enumerable: true, configurable: true },
        isFocusInsideFloatingToast: { get() { return isFocusInsideFloatingToast; }, enumerable: true, configurable: true },
        rememberToastOpener: { get() { return rememberToastOpener; }, enumerable: true, configurable: true },
        pauseStatMessageLive: { get() { return pauseStatMessageLive; }, enumerable: true, configurable: true },
        restoreStatMessageLive: { get() { return restoreStatMessageLive; }, enumerable: true, configurable: true },
        canRestoreFocusTo: { get() { return canRestoreFocusTo; }, enumerable: true, configurable: true },
        restoreToastFocus: { get() { return restoreToastFocus; }, enumerable: true, configurable: true },
        shouldRestoreFocusAfterAction: { get() { return shouldRestoreFocusAfterAction; }, enumerable: true, configurable: true },
        dismissFloatingToast: { get() { return dismissFloatingToast; }, enumerable: true, configurable: true },
        ensureFloatingToastListeners: { get() { return ensureFloatingToastListeners; }, enumerable: true, configurable: true },
        syncFloatingToastOffset: { get() { return syncFloatingToastOffset; }, enumerable: true, configurable: true },
        showMessage: { get() { return showMessage; }, enumerable: true, configurable: true },
        goErr: { get() { return goErr; }, enumerable: true, configurable: true },
        showStartupNotice: { get() { return showStartupNotice; }, enumerable: true, configurable: true },
        onEditorInput: { get() { return onEditorInput; }, enumerable: true, configurable: true },
        updateImeGuardianFenceCacheOnInput: { get() { return updateImeGuardianFenceCacheOnInput; }, enumerable: true, configurable: true },
        getLayoutScrollContainers: { get() { return getLayoutScrollContainers; }, enumerable: true, configurable: true },
        resetLayoutContainerScrolls: { get() { return resetLayoutContainerScrolls; }, enumerable: true, configurable: true },
        scheduleResetLayoutContainerScrolls: { get() { return scheduleResetLayoutContainerScrolls; }, enumerable: true, configurable: true },
        bindSecondaryEditorListeners: { get() { return bindSecondaryEditorListeners; }, enumerable: true, configurable: true },
        handleEditorPaste: { get() { return handleEditorPaste; }, enumerable: true, configurable: true },
        insertPastedText: { get() { return insertPastedText; }, enumerable: true, configurable: true },
        savePastedImage: { get() { return savePastedImage; }, enumerable: true, configurable: true },
        savePastedImageBlob: { get() { return savePastedImageBlob; }, enumerable: true, configurable: true },
        handleEditorSmartKeydown: { get() { return handleEditorSmartKeydown; }, enumerable: true, configurable: true },
        applyTabIndent: { get() { return applyTabIndent; }, enumerable: true, configurable: true },
        applyFontSize: { get() { return applyFontSize; }, enumerable: true, configurable: true },
        renderZoomStatus: { get() { return renderZoomStatus; }, enumerable: true, configurable: true },
        bindGutterObserversOnce: { get() { return bindGutterObserversOnce; }, enumerable: true, configurable: true },
        zoomIn: { get() { return zoomIn; }, enumerable: true, configurable: true },
        zoomOut: { get() { return zoomOut; }, enumerable: true, configurable: true },
        zoomReset: { get() { return zoomReset; }, enumerable: true, configurable: true },
        chromeOverlay: { get() { return chromeOverlay; }, enumerable: true, configurable: true },
        toggleZenMode: { get() { return toggleZenMode; }, enumerable: true, configurable: true },
        closeStripsAfterUnpin: { get() { return closeStripsAfterUnpin; }, enumerable: true, configurable: true },
        setPinTabs: { get() { return setPinTabs; }, enumerable: true, configurable: true },
        togglePinTabs: { get() { return togglePinTabs; }, enumerable: true, configurable: true },
        initTabDock: { get() { return initTabDock; }, enumerable: true, configurable: true },
        tabsScrollTopEl: { get() { return tabsScrollTopEl; }, enumerable: true, configurable: true },
        TAB_WIDTH_KEY: { get() { return TAB_WIDTH_KEY; }, enumerable: true, configurable: true },
        syncTabResizerAria: { get() { return syncTabResizerAria; }, enumerable: true, configurable: true },
        setPinnedWidth: { get() { return setPinnedWidth; }, enumerable: true, configurable: true },
        initTabResizer: { get() { return initTabResizer; }, enumerable: true, configurable: true },
        toggleFullscreen: { get() { return toggleFullscreen; }, enumerable: true, configurable: true },
        isFullscreenNow: { get() { return isFullscreenNow; }, enumerable: true, configurable: true },
        syncFullscreenState: { get() { return syncFullscreenState; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
