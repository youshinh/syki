// syki feature module: tabs
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.tabs = function init_tabs(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
  // --- Autonomous Memory Reclaimer (OS WorkingSet & Go Heap Compression) ---
  let memoryTrimTimer = null;
  let lastMemoryTrimScheduledAt = 0;
  function isVoiceRecordingNow() {
    return !!(window.VoiceInput && typeof window.VoiceInput.isRecording === 'function' && window.VoiceInput.isRecording());
  }
  function scheduleMemoryTrim(delayMs = 60000) {
    const now = Date.now();
    if (memoryTrimTimer && delayMs >= 60000 && (now - lastMemoryTrimScheduledAt) < 5000) return;
    if (isVoiceRecordingNow()) {
      if (memoryTrimTimer) { clearTimeout(memoryTrimTimer); memoryTrimTimer = null; }
      return;
    }
    if (memoryTrimTimer) clearTimeout(memoryTrimTimer);
    lastMemoryTrimScheduledAt = now;
    memoryTrimTimer = setTimeout(() => {
      memoryTrimTimer = null;
      if (!document.hidden || isVoiceRecordingNow()) return;
      triggerMemoryTrimNow();
    }, delayMs);
  }

  let lastStatusText = null;
  let lastStatusCharCount = 0;

  function triggerMemoryTrimNow() {
    clearTimeout(memoryTrimTimer);
    if (isVoiceRecordingNow()) return;
    lastStatusText = null;
    if (typeof htmlPreviewImgCache !== 'undefined' && htmlPreviewImgCache.clear) {
      htmlPreviewImgCache.clear();
    }
    if (typeof charMirrors !== 'undefined') {
      clearCharPixelMirrorTexts();
    }
    if (agentBridge && typeof agentBridge.trimIdleMemory === 'function') {
      agentBridge.trimIdleMemory();
    }
    if (!isPreviewMode && typeof previewPane !== 'undefined' && previewPane && previewPane.childNodes && previewPane.childNodes.length > 0 && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
    }
    if ((!isSplitMode || secondaryViewMode !== 'preview') && typeof secondaryPreviewPane !== 'undefined' && secondaryPreviewPane && secondaryPreviewPane.childNodes && secondaryPreviewPane.childNodes.length > 0 && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(secondaryPreviewPane);
    }
    if (window.backend && window.backend.trimMemory) {
      try {
        window.backend.trimMemory();
      } catch (_) {}
    }
  }

  // Only schedule trimming when the window is actually hidden (tray/minimized), never on transient blur,
  // and cancel immediately when returning so warm standby summon stays instant.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      scheduleMemoryTrim(60000);
    } else {
      clearTimeout(memoryTrimTimer);
    }
  });
  window.addEventListener('focus', () => {
    clearTimeout(memoryTrimTimer);
  });

  // Per-tab undo/redo history manager (js/tab_undo_history.js).
  // Preserves independent undo/redo stacks across tab switches and split-pane views
  // without relying on Chromium's shared-textarea undo buffer.
  const tabUndoHistory = (typeof window !== 'undefined' && window.TabUndoHistory && typeof window.TabUndoHistory.createManager === 'function')
    ? window.TabUndoHistory.createManager()
    : null;
  let suppressAutoHistoryDepth = 0;
  let isApplyingUndoRedo = false;
  let isMirroringEditor = false;
  let cachedPrimaryScrollTop = 0;
  let cachedSecondaryScrollTop = 0;
  let lastSyncedPrimaryGutterScrollTop = 0;
  let lastSyncedSecondaryGutterScrollTop = 0;
  let primaryGutterScrollRaf = 0;
  let secondaryGutterScrollRaf = 0;
  const pendingBeforeInput = new WeakMap();
  const pendingCompositionSnap = new WeakMap();

  function getCachedScrollTop(editor) {
    return editor === editorSecondary ? cachedSecondaryScrollTop : cachedPrimaryScrollTop;
  }

  function syncTabContent(tab, explicitEditor) {
    if (!tab) return '';
    if (tab._contentDirty) {
      const ed = explicitEditor
        || tab._contentDirtyEditor
        || (tab.id === activeTabId ? editorEl : (isSplitMode && secondaryViewMode === 'editor' && tab.id === secondaryTabId ? editorSecondary : null));
      if (ed) {
        tab.content = ed.value;
      }
      tab._contentDirty = false;
      tab._contentDirtyEditor = null;
    }
    return typeof tab.content === 'string' ? tab.content : '';
  }

  function captureBeforeInputHint(editor, e) {
    if (!editor || isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) return;
    const t = e && e.inputType;
    const atomic = t === 'insertFromPaste' || t === 'deleteByCut' || t === 'insertFromDrop';
    let hint = pendingBeforeInput.get(editor);
    if (!hint) {
      hint = { start: 0, end: 0, atomic: false, active: false };
      pendingBeforeInput.set(editor, hint);
    }
    hint.start = editor.selectionStart;
    hint.end = editor.selectionEnd;
    hint.atomic = atomic;
    hint.active = true;
  }

  function recordAutoHistory(editor, tab, selStart, selEnd) {
    if (!tabUndoHistory || !editor || !tab || isComposing || isApplyingUndoRedo || suppressAutoHistoryDepth > 0) {
      if ((isApplyingUndoRedo || suppressAutoHistoryDepth > 0) && editor && editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.consumeLastEdit === 'function') {
        editor.__sykiVirtualEditor.consumeLastEdit();
      }
      return;
    }
    const bi = pendingBeforeInput.get(editor);
    const hasBi = !!(bi && bi.active);
    if (hasBi) bi.active = false;
    const bulkAtomic = !!(editor.__sykiBulkInsertAtomic);
    const bulkSelBefore = editor.__sykiBulkInsertSelBefore;
    const selBefore = hasBi
      ? { start: bi.start, end: bi.end }
      : (bulkSelBefore && typeof bulkSelBefore.start === 'number' && typeof bulkSelBefore.end === 'number'
        ? { start: bulkSelBefore.start, end: bulkSelBefore.end }
        : undefined);
    const afterStart = typeof selStart === 'number' ? selStart : editor.selectionStart;
    const afterEnd = typeof selEnd === 'number' ? selEnd : editor.selectionEnd;
    const atomic = !!(bulkAtomic || (hasBi && bi.atomic));
    const scrollTop = getCachedScrollTop(editor);
    const ve = editor.__sykiVirtualEditor;
    if (ve && !bulkAtomic && typeof tabUndoHistory.recordDelta === 'function') {
      const delta = ve.consumeLastEdit();
      if (delta) {
        const recorded = tabUndoHistory.recordDelta(tab.id, delta, {
          selBefore: selBefore || delta.selBefore,
          selAfter: { start: afterStart, end: afterEnd },
          scrollTop: scrollTop,
          atomic: atomic,
        });
        if (recorded) return;
      }
    }
    tabUndoHistory.record(tab.id, editor.value, {
      selBefore: selBefore,
      selAfter: { start: afterStart, end: afterEnd },
      scrollTop: scrollTop,
      atomic: atomic,
      trustedHint: !!(hasBi && !bulkAtomic),
    });
  }

  function recordAtomicTabEdit(editor, beforeText, selBefore) {
    if (!tabUndoHistory || !editor) return;
    if (editor.__sykiVirtualEditor && typeof editor.__sykiVirtualEditor.consumeLastEdit === 'function') {
      editor.__sykiVirtualEditor.consumeLastEdit();
    }
    const tabId = getTabIdForEditor(editor);
    if (!tabId || editor.value === beforeText) return;
    tabUndoHistory.record(tabId, editor.value, {
      prevText: beforeText,
      selBefore: selBefore,
      selAfter: { start: editor.selectionStart, end: editor.selectionEnd },
      scrollTop: getCachedScrollTop(editor),
      atomic: true,
    });
  }

  function applyTabUndoRedo(editor, direction) {
    if (!tabUndoHistory || !editor) return false;
    const tabId = getTabIdForEditor(editor);
    const tab = getTab(tabId);
    if (!tab) return false;
    const res = direction === 'redo'
      ? tabUndoHistory.redo(tabId, editor.value)
      : tabUndoHistory.undo(tabId, editor.value);
    if (!res) return false;

    isApplyingUndoRedo = true;
    suppressAutoHistoryDepth++;
    try {
      clearGhostText();
      let patched = false;
      if (typeof res.pos === 'number' && typeof res.oldEnd === 'number' && typeof res.replacement === 'string') {
        try {
          patched = mutateEditorRange(editor, res.pos, res.oldEnd, res.replacement, {
            selAfter: { start: res.selStart, end: res.selEnd },
          });
        } catch (_) {
          patched = false;
        }
      }
      if (!patched || editor.value !== res.text) {
        editor.value = res.text;
        try {
          editor.setSelectionRange(res.selStart, res.selEnd);
        } catch (_) {
          editor.selectionStart = res.selStart;
          editor.selectionEnd = res.selEnd;
        }
      }
      if (typeof res.scrollTop === 'number' && !isNaN(res.scrollTop)) {
        editor.scrollTop = res.scrollTop;
      }
      if (editor === editorSecondary) {
        cachedSecondaryScrollTop = editor.scrollTop || 0;
      } else {
        cachedPrimaryScrollTop = editor.scrollTop || 0;
      }
      if (imeGuardianInstance && typeof imeGuardianInstance.invalidateFenceCache === 'function') {
        imeGuardianInstance.invalidateFenceCache();
      }
      tab.content = res.text;
      tab._contentDirty = false;
      tab._contentDirtyEditor = null;
      tab.cursorPos = res.selStart;

      const nextDirty = !(tab.diskSig && window.DiskSync && window.DiskSync.sum(res.text) === tab.diskSig);
      if (tab.isDirty !== nextDirty) {
        tab.isDirty = nextDirty;
        patchTabItem(tab.id);
      }

      if (tab.isAutoTitle && !tab.path) {
        const headSlice = res.text.slice(0, 1024);
        if (tab._lastTitleHead !== headSlice) {
          syncAutoTitleFromHead(tab, headSlice);
        }
      }

      if (isSplitMode && secondaryViewMode === 'editor' && secondaryTabId === activeTabId) {
        if (editor === editorEl && editorSecondary && editorSecondary.value !== editor.value) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        } else if (editor === editorSecondary && editorEl && editorEl.value !== editor.value) {
          mirrorEditorText(editorEl, editorSecondary);
          scheduleUpdateLineNumbers();
        }
      }

      if (editor === editorSecondary) {
        scheduleUpdateSecondaryLineNumbers();
      } else {
        scheduleUpdateLineNumbers();
      }
      scheduleUpdateStatusBar();
      armAutoSave(tab);
      saveSessionDebounced();
      if (isSplitMode || isPreviewMode) {
        debouncedLivePreview();
      }
      syncCodeBlockIMEMode(editor);
      return true;
    } finally {
      suppressAutoHistoryDepth--;
      isApplyingUndoRedo = false;
    }
  }

  function handleUndoRedoKeydown(editor, e) {
    if (!tabUndoHistory || !editor) return false;
    if (e.isComposing || e.keyCode === 229 || isComposing) return false;
    const key = (e.key || '').toLowerCase();
    const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    const isUndo = mod && !e.shiftKey && key === 'z';
    const isRedo = (mod && e.shiftKey && key === 'z') || (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && key === 'y');
    if (!isUndo && !isRedo) return false;
    e.preventDefault();
    e.stopPropagation();
    applyTabUndoRedo(editor, isUndo ? 'undo' : 'redo');
    return true;
  }

  // Replaces [start, end) of `editor`. On a focused editable textarea, routes large multi-line edits
  // through BulkInsert.exec (execCommand('insertHTML')) and small edits through
  // document.execCommand('insertText' / 'delete') so Chromium patches the shadow DOM incrementally.
  // Deduplicates native `input` events, verifies exact value fidelity, falls back to setRangeText or
  // .value slicing on failure, and preserves TabUndoHistory atomic/selBefore hints in a finally block.
  function mutateEditorRange(editor, start, end, text, opts) {
    if (!window.BulkInsert || typeof window.BulkInsert.mutateRange !== 'function') return false;
    const o = Object.assign({}, opts, {
      doc: typeof document !== 'undefined' ? document : undefined,
      InputEvent: typeof InputEvent === 'function' ? InputEvent : undefined,
      Event: typeof Event === 'function' ? Event : undefined,
      bulkInsertWanted: typeof window.BulkInsert.wanted === 'function' ? window.BulkInsert.wanted : undefined,
      bulkInsertExec: typeof window.BulkInsert.exec === 'function' ? window.BulkInsert.exec : undefined,
    });
    return window.BulkInsert.mutateRange(editor, start, end, text, o);
  }

  // Inserts `text` at the current selection of `editor` via BulkInsert.exec (for large multi-line
  // inserts) or the shared mutateEditorRange helper, keeping the exact expected text and caret.
  function execInsertTextExact(editor, text) {
    if (!editor) return false;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const before = editor.value;
    const bulk = !!(window.BulkInsert && window.BulkInsert.wanted(text, before));
    if (!(bulk ? window.BulkInsert.exec(editor, text) : mutateEditorRange(editor, start, end, text))) {
      return false;
    }
    const after = editor.value;
    const normText = text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n');
    const baseLen = before.length - (end - start);
    const matchedText = (after.length === baseLen + text.length && after.startsWith(text, start))
      ? text
      : (normText !== text && after.length === baseLen + normText.length && after.startsWith(normText, start) ? normText : null);
    let caret = start + text.length;
    if (
      matchedText !== null &&
      (start === 0 || (after.charCodeAt(0) === before.charCodeAt(0) && after.charCodeAt(start - 1) === before.charCodeAt(start - 1))) &&
      (end === before.length || (after.charCodeAt(after.length - 1) === before.charCodeAt(before.length - 1) && after.charCodeAt(start + matchedText.length) === before.charCodeAt(end)))
    ) {
      caret = start + matchedText.length;
    } else {
      const expected = before.substring(0, start) + text + before.substring(end);
      if (after !== expected) editor.value = expected;
      caret = start + (editor.value.length === baseLen + normText.length ? normText.length : text.length);
    }
    editor.setSelectionRange(caret, caret);
    return true;
  }

  // Undo/Redo Friendly Text Insertion & Range Replacement
  function insertTextWithUndo(text, targetEditor) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return;
    const trackHistory = suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = trackHistory ? { start: editor.selectionStart, end: editor.selectionEnd } : null;
    suppressAutoHistoryDepth++;
    try {
      editor.focus();
      let success = false;
      try {
        success = execInsertTextExact(editor, text);
      } catch (e) {
        success = false;
      }
      if (!success && !editor.disabled && !editor.readOnly) {
        const start = editor.selectionStart;
        const end = editor.selectionEnd;
        const val = editor.value;
        editor.value = val.substring(0, start) + text + val.substring(end);
        editor.selectionStart = start + text.length;
        editor.selectionEnd = start + text.length;
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  // Replaces [from, to) of the editor's text with `text` as ONE undo step and leaves the caret after it. Every edit of a range
  // must go through here (or insertTextWithUndo): a programmatic `editor.value = ...` throws the textarea's whole undo history
  // away, so Ctrl+Z would then do nothing at all, not even for what was typed before. Focuses the editor (execCommand needs that).
  function replaceRangeWithUndo(editor, from, to, text) {
    const trackHistory = suppressAutoHistoryDepth === 0;
    const before = trackHistory ? editor.value : '';
    const selBefore = trackHistory ? { start: editor.selectionStart, end: editor.selectionEnd } : null;
    suppressAutoHistoryDepth++;
    try {
      editor.setSelectionRange(from, to);
      insertTextWithUndo(text, editor);
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, before, selBefore);
  }

  // Restore what an asynchronously arriving LLM result would otherwise disturb:
  // the user's focus target, selection (incl. direction) and editor scroll.
  function restoreEditorUserContext(editor, snap, newStart, newEnd) {
    const len = editor.value.length;
    const s = Math.max(0, Math.min(len, newStart));
    const e = Math.max(s, Math.min(len, newEnd));
    try {
      if (snap.dir && snap.dir !== 'none' && typeof editor.setSelectionRange === 'function') {
        editor.setSelectionRange(s, e, snap.dir);
      } else {
        editor.selectionStart = s;
        editor.selectionEnd = e;
      }
    } catch (err) {
      editor.selectionStart = editor.selectionEnd = s;
    }
    editor.scrollTop = snap.scrollTop;
    if (snap.activeEl && snap.activeEl !== editor && typeof snap.activeEl.focus === 'function') {
      try {
        snap.activeEl.focus();
      } catch (err) {
        /* element is gone; nothing to restore */
      }
    }
  }

  // The same "a few seconds of amber glow" cue slot_agent.js uses for {{ }} / {{ @agent }}
  // task results (ghost_diff.js: a band over just the rows that changed), reused here so every
  // place AI-generated text lands via an anchor — Ctrl+L, [[ @llm ]] Auto Selector tasks (both
  // go through startLlmTask below), Ctrl+K rewrite, Alt+C correction, voice, OCR, Mermaid, ...
  // — gets the same visual confirmation, not just slot/agent tasks. See replaceAnchorWithUndo.
  // [start, end) is the text that landed, as the textarea now holds it. Harmless wherever
  // there is no layout (tests, a tab that never made it onto a real pane): then there is no cue.
  function flashGhostDiff(editor, start, end) {
    if (!editor || !window.GhostDiff) return;
    // Nothing was added (a cancelled or failed request put the note back): there is no changed row to mark.
    if (!(end > start)) return;
    window.GhostDiff.flash(editor, start, end, { durationMs: config.ghost_diff_duration_ms || 4000 });
  }
  // Sibling modules that put text into the note themselves (Quick Actions) mark it the same way.
  window.flashGhostDiff = flashGhostDiff;

  // What really goes in when the waiting text \`anchor\` (found at \`at\` in \`text\`) is taken out for \`replacement\`. An ask under a line waits
  // with its own line breaks in front ("\n\n[AI Generating: x...]\n"). Taking it out for nothing (a failure, a cancel) also takes the
  // break that kept whatever follows on its own line: another request's waiting text, or a line typed on the empty line the ask
  // opened, would be glued to the line above it, and the answer that comes later would be appended to that line. One break stays then.
  function anchorGap(text, at, anchor, replacement) {
    if (replacement !== '' || anchor.charAt(0) !== '\n') return replacement;
    const before = at > 0 ? text.charAt(at - 1) : '';
    const after = text.charAt(at + anchor.length);
    if (before === '' || before === '\n' || after === '' || after === '\n') return replacement;
    return '\n';
  }

  // What goes on the end of the note for a result whose waiting text is gone (deleted, or taken out by Ctrl+Z): on lines of its own, a
  // blank line after what is there. The line breaks already there count: the note's own last ones, and those a result brings with it
  // (an ask's answer opens with a blank line and closes with a break; a task's result block too). They used to be added on top of
  // each other, and the result landed after three or four blank lines.
  function endOfNoteInsertion(text, replacement) {
    const own = (/^\n*/.exec(replacement) || [''])[0].length; // breaks the result opens with
    const have = text === '' ? 2 : (/\n*$/.exec(text) || [''])[0].length; // breaks the note ends with (an empty note needs none)
    const surplus = Math.max(0, Math.min(own, have + own - 2)); // those of the result that would make a second blank line
    const body = replacement.slice(surplus);
    return '\n'.repeat(Math.max(0, 2 - have - (own - surplus))) + body + (body.endsWith('\n') ? '' : '\n');
  }

  function replaceAnchorWithUndo(anchorId, replacementText, targetEditor) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return false;

    // Snapshot BEFORE focus()/setSelectionRange clobber it. The status text
    // promises "typing enabled", so the merge must be invisible to a user who
    // has moved on (Find box, CLI bar, settings, the other pane...).
    const snap = {
      activeEl: document.activeElement,
      start: editor.selectionStart,
      end: editor.selectionEnd,
      dir: editor.selectionDirection || 'none',
      scrollTop: editor.scrollTop || 0
    };

    const trackHistory = suppressAutoHistoryDepth === 0;
    const beforeVal = editor.value;
    const selBefore = { start: snap.start, end: snap.end };
    let replacedAnchor = false;
    suppressAutoHistoryDepth++;
    try {
      editor.focus();
      const currentVal = editor.value;
      const anchorIdx = currentVal.indexOf(anchorId);
      if (anchorIdx !== -1) {
        replacementText = anchorGap(currentVal, anchorIdx, anchorId, replacementText);
        const anchorEnd = anchorIdx + anchorId.length;
        const delta = replacementText.length - anchorId.length;
        // Before the anchor: untouched. After it: slide by the length delta.
        // At/inside it (the user is waiting right there): keep today's behavior of
        // landing just after the inserted text.
        const mapOffset = (off) => {
          if (off < anchorIdx) return off;
          if (off >= anchorEnd) return off + delta;
          return anchorIdx + replacementText.length;
        };

        editor.setSelectionRange(anchorIdx, anchorEnd);
        let success = false;
        try {
          success = execInsertTextExact(editor, replacementText);
        } catch (e) {
          success = false;
        }
        if (!success && !editor.disabled && !editor.readOnly) {
          // A function, so that "$&", "$$", "$`" and "$'" in a model's answer stay what they are
          editor.value = currentVal.replace(anchorId, () => replacementText);
        }
        restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
        // The length that actually went in: the textarea stores line breaks as \n, so it can differ from replacementText.length.
        flashGhostDiff(editor, anchorIdx, anchorIdx + Math.max(0, editor.value.length - (currentVal.length - anchorId.length)));
        replacedAnchor = true;
      } else {
        // If anchor was removed/missing, append to the end
        const appendAt = currentVal.length;
        const insertion = endOfNoteInsertion(currentVal, replacementText);
        editor.setSelectionRange(appendAt, appendAt);
        insertTextWithUndo(insertion, editor);
        const mapOffset = (off) => (off >= appendAt ? off + insertion.length : off);
        restoreEditorUserContext(editor, snap, mapOffset(snap.start), mapOffset(snap.end));
        flashGhostDiff(editor, appendAt, editor.value.length);
        replacedAnchor = false;
      }
    } finally {
      suppressAutoHistoryDepth--;
    }
    if (trackHistory) recordAtomicTabEdit(editor, beforeVal, selBefore);
    return replacedAnchor;
  }

  // ---- The waiting text of an AI request: one per request, and never part of a saved file ----

  // The label of the text a request leaves in the note while it waits ("AI Correcting...", "Transcribing Image (Gemini)...").
  // Every rewrite says the same, and an answer, a cancel and a restore all find their text with indexOf, i.e. the FIRST such text in
  // the note: with two waiting in one note the answers landed on each other's place. A label that is already taken in this note (in
  // its text, or by a request still waiting there) therefore gets a number ("AI Correcting... 2"); the first one keeps the plain look.
  function uniqueAnchorLabel(tabId, label) {
    const text = getTabText(tabId) || '';
    const waiting = [];
    pendingLLMRequests.forEach((info) => { if (info.tabId === tabId && info.anchorId) waiting.push(info.anchorId); });
    const taken = (candidate) => {
      const anchor = `[${candidate}]`;
      return text.includes(anchor) || waiting.some((w) => w.includes(anchor) || anchor.includes(w));
    };
    if (!taken(label)) return label;
    for (let n = 2; ; n++) {
      const candidate = `${label} ${n}`;
      if (!taken(candidate)) return candidate;
    }
  }

  // True when `text` (the span a rewrite or correction is about to take) holds the waiting text of a request in this note that has not
  // been answered yet: an ask, a rewrite, an image being read, a command task. The words are compared without the line breaks an
  // ask's waiting text carries, so a selection that starts or ends on the label itself counts too.
  function holdsWaitingAnchor(tabId, text) {
    if (!text) return false;
    const holds = (info) => {
      const label = info && info.tabId === tabId && typeof info.anchorId === 'string' ? info.anchorId.trim() : '';
      return label !== '' && text.indexOf(label) !== -1;
    };
    for (const info of pendingLLMRequests.values()) if (holds(info)) return true;
    return false;
  }

  // The text of a note as it belongs on disk and in the saved session. The waiting text of an ask, rewrite, correction or pasted
  // image whose answer has not come yet is not the person's note: it is swapped back for what it replaced (their own words, or
  // nothing). Otherwise the file kept "[AI Correcting...]" where their sentence had been when the answer never arrived (the note
  // closed, the app quit, the request lost), and the sentence was nowhere. Requests register what to put back as `persistRestore`
  // (and `persistedText` when more than the anchor was inserted). Returns tab.content itself when nothing is waiting.
  function persistedContent(tab) {
    const content = typeof syncTabContent === 'function' ? syncTabContent(tab) : tab.content;
    if (pendingLLMRequests.size === 0 || typeof content !== 'string') return content;
    let out = content;
    // the newest first: a rewrite can have taken an older request's waiting text into its own original
    const waiting = Array.from(pendingLLMRequests.values()).reverse();
    for (const info of waiting) {
      if (info.tabId !== tab.id || typeof info.persistRestore !== 'string') continue;
      const shown = info.persistedText || info.anchorId;
      const at = shown ? out.indexOf(shown) : -1;
      if (at !== -1) out = out.slice(0, at) + anchorGap(out, at, shown, info.persistRestore) + out.slice(at + shown.length);
    }
    return out;
  }

  // Finds anchorId in the tab identified by tabId and replaces it with replacement (or
  // appends replacement if the anchor is no longer there), wherever that tab currently lives:
  // the active pane, the secondary pane, or neither (a background tab, edited as a plain
  // string). This is __onLLMResult's own three-branch dispatch, pulled out so
  // SykiBridge.replaceAnchor (used by voice_input.js / file_anchor.js) shares the exact
  // same behavior instead of re-implementing it. Returns false only when tabId names a tab
  // that no longer exists.
  // baseline ({ content, dirty }, optional): the note as it was before the request put its waiting text in, and whether it was
  // modified then. When the replacement brings the note back to exactly that text (a failure, a cancel), it is as unmodified as it
  // was; a note the person changed meanwhile, or whose waiting text moved, stays modified.
  function applyAnchorReplacement(tabId, anchorId, replacement, baseline) {
    const targetTab = getTab(tabId);
    if (!targetTab) return false;

    // The same note in both panes: the answer lands in the pane the person is working in, so the highlight (a few seconds of amber
    // band) is drawn where they are looking - not always in the left one. The other pane is brought up to date either way.
    const inSecondaryEditor = isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && !!editorSecondary;
    if (tabId === activeTabId && !(inSecondaryEditor && getActiveEditor() === editorSecondary)) {
      replaceAnchorWithUndo(anchorId, replacement, editorEl);

      targetTab.content = editorEl.value;
      cachedLineCount = 0;
      scheduleUpdateLineNumbers();
      scheduleUpdateStatusBar();
      if (isPreviewMode) renderPreview();
      if (isSplitMode && secondaryTabId === targetTab.id) {
        if (secondaryViewMode === 'preview') {
          renderSecondaryPreview();
        } else if (editorSecondary && editorSecondary.value !== editorEl.value) {
          mirrorEditorText(editorSecondary, editorEl);
          scheduleUpdateSecondaryLineNumbers();
        }
      }
    } else if (inSecondaryEditor) {
      replaceAnchorWithUndo(anchorId, replacement, editorSecondary);

      targetTab.content = editorSecondary.value;
      scheduleUpdateSecondaryLineNumbers();
      scheduleUpdateStatusBar();
      if (targetTab.id === activeTabId) {
        if (editorEl.value !== editorSecondary.value) {
          mirrorEditorText(editorEl, editorSecondary);
        }
        cachedLineCount = 0;
        scheduleUpdateLineNumbers();
        if (isPreviewMode) renderPreview();
      }
    } else {
      const at = targetTab.content.indexOf(anchorId);
      if (at !== -1) {
        const put = anchorGap(targetTab.content, at, anchorId, replacement);
        // A function, so that "$&", "$$", "$`" and "$'" in the replacement stay what they are
        targetTab.content = targetTab.content.replace(anchorId, () => put);
      } else {
        targetTab.content += endOfNoteInsertion(targetTab.content, replacement);
      }
      // The note is shown only as the right pane's preview: that preview still held the waiting text.
      if (isSplitMode && secondaryViewMode === 'preview' && tabId === secondaryTabId) renderSecondaryPreview();
    }
    const nextDirty = (baseline && typeof baseline.content === 'string' && targetTab.content === baseline.content)
      ? !!baseline.dirty
      : true;
    if (targetTab.isDirty !== nextDirty) {
      targetTab.isDirty = nextDirty;
      renderTabs();
    }
    return true;
  }

  // --- Line Operations (delegated to js/line_operations.js) ---
  function executeMoveLine(editor, direction) {
    if (!editor) return;
    const lo = window.LineOperations;
    if (!lo) {
      ensureFeature('editorTools').then(() => {
        if (window.LineOperations) executeMoveLine(editor, direction);
      }).catch(() => {});
      return;
    }
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;

    if (direction === 'up') {
      const res = lo.computeMoveLineUp(val, start, end);
      if (!res) return; // At top

      editor.focus();
      if (!mutateEditorRange(editor, res.prevLineStart, res.lineEnd, res.newBlock, {
        selBefore: { start: start, end: end },
        selAfter: { start: res.selectionStart, end: res.selectionEnd },
      })) {
        return;
      }
    } else if (direction === 'down') {
      const res = lo.computeMoveLineDown(val, start, end);
      if (!res) return; // At bottom

      editor.focus();
      if (!mutateEditorRange(editor, res.lineStart, res.nextLineEnd, res.newBlock, {
        selBefore: { start: start, end: end },
        selAfter: { start: res.selectionStart, end: res.selectionEnd },
      })) {
        return;
      }
    }

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function executeDuplicateLine(editor, direction) {
    if (!editor) return;
    const lo = window.LineOperations;
    if (!lo) {
      ensureFeature('editorTools').then(() => {
        if (window.LineOperations) executeDuplicateLine(editor, direction);
      }).catch(() => {});
      return;
    }
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const res = direction === 'down'
      ? lo.computeDuplicateLineDown(val, start, end)
      : lo.computeDuplicateLineUp(val, start, end);

    editor.focus();
    if (!mutateEditorRange(editor, res.insertPos, res.insertPos, res.toInsert, {
      selBefore: { start: start, end: end },
      selAfter: { start: res.selectionStart, end: res.selectionEnd },
    })) {
      return;
    }

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function executeDeleteLine(editor) {
    if (!editor) return;
    const lo = window.LineOperations;
    if (!lo) {
      ensureFeature('editorTools').then(() => {
        if (window.LineOperations) executeDeleteLine(editor);
      }).catch(() => {});
      return;
    }
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const res = lo.computeDeleteLine(val, start, end);
    const newPos = Math.min(res.selectionStart, res.value.length);

    editor.focus();
    if (!mutateEditorRange(editor, res.deleteStart, res.deleteEnd, '', {
      selBefore: { start: start, end: end },
      selAfter: { start: newPos, end: newPos },
    })) {
      return;
    }

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function executeInsertLine(editor, position) {
    if (!editor) return;
    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;

    editor.focus();
    if (position === 'below') {
      let lineEnd = val.indexOf('\n', end);
      if (lineEnd === -1) lineEnd = val.length;
      editor.setSelectionRange(lineEnd, lineEnd);
      insertTextWithUndo('\n', editor);
    } else { // 'above'
      const lineStart = val.lastIndexOf('\n', start - 1) + 1;
      editor.setSelectionRange(lineStart, lineStart);
      insertTextWithUndo('\n', editor);
      editor.setSelectionRange(lineStart, lineStart);
    }

    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  // --- Result blocks (result_blocks.js): go to the next / previous one, copy, delete or confirm the one at the caret ---
  // "Confirm" drops the two marker lines and keeps the text; "delete" drops the whole block. Each is ONE undo step
  // (Ctrl+Z brings the block back). The commands are in the palette and can be given keys in Settings -> Shortcuts.
  const RESULT_ACTIONS = ['resultNext', 'resultPrev', 'resultCopy', 'resultDelete', 'resultConfirm'];

  // Replaces text[start, end) of the editor as one atomic TabUndoHistory step, then tells the app the
  // text changed (line numbers, tab state, autosave).
  function replaceEditorRange(editor, start, end, replacement) {
    if (!editor || editor.disabled || editor.readOnly) return;
    const before = editor.value;
    const text = typeof replacement === 'string' ? replacement : '';
    const expected = before.slice(0, start) + text + before.slice(end);
    const caret = Math.min(start, expected.length);
    editor.focus();
    const ok = mutateEditorRange(editor, start, end, text, {
      selBefore: { start: start, end: end },
      selAfter: { start: caret, end: caret },
    });
    if (!ok) return;
    if (editor.value !== expected) {
      editor.value = expected;
      const clampedCaret = Math.min(start, editor.value.length);
      editor.setSelectionRange(clampedCaret, clampedCaret);
    }
    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
  }

  function runResultAction(action) {
    const RB = window.ResultBlocks;
    const editor = getActiveEditor();
    if (!RB || !editor) return;
    // With the preview over the editor there is no caret to start from.
    if (editor === editorEl && isPreviewMode) {
      showMessage(t('resultNeedsEditor'), 3000);
      return;
    }
    const text = editor.value;

    if (action === 'resultNext' || action === 'resultPrev') {
      const blocks = RB.findResultBlocks(text);
      const block = RB.pickBlock(blocks, editor.selectionStart, action === 'resultNext' ? 1 : -1);
      if (!block) {
        showMessage(t('resultNone'), 3000);
        return;
      }
      gotoLineNumber(block.openLine + 1); // also scrolls it into view, huge notes included
      scheduleUpdateStatusBar();
      showMessage(t('resultAt', { n: blocks.indexOf(block) + 1, total: blocks.length }), 2500);
      return;
    }

    const block = RB.blockAt(text, editor.selectionStart);
    if (!block) {
      showMessage(t('resultNoneAtCaret'), 3000);
      return;
    }
    if (!block.closed) {
      showMessage(t('resultUnclosed'), 5000);
      return;
    }

    if (action === 'resultCopy') {
      const body = RB.bodyText(text, block);
      if (!body) {
        showMessage(t('resultEmptyBody'), 3000);
        return;
      }
      copyTextToClipboard(body).then((ok) => showMessage(ok ? t('resultCopied') : t('resultCopyFailed'), 2500, ok ? undefined : { important: true }));
      return;
    }

    let edit;
    if (action === 'resultDelete') {
      const range = RB.deleteRange(text, block);
      edit = range && { start: range.start, end: range.end, replacement: '' };
    } else {
      edit = RB.confirmEdit(text, block);
    }
    if (!edit) return;
    replaceEditorRange(editor, edit.start, edit.end, edit.replacement);
    showMessage(action === 'resultDelete' ? t('resultDeleted') : t('resultConfirmed'), 5000);
  }

  // The five palette entries. Each description ends with "({sc})", the action's current key (dropped when it has none).
  function resultBlockPaletteCommands() {
    const svg = (inner) => '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
    const entries = [
      ['resultNext', 'cmd_result_next', 'cmdPaletteResultNext', 'cmdPaletteResultNextDesc', '<polyline points="6 9 12 15 18 9"/><line x1="6" y1="19" x2="18" y2="19"/>'],
      ['resultPrev', 'cmd_result_prev', 'cmdPaletteResultPrev', 'cmdPaletteResultPrevDesc', '<polyline points="18 15 12 9 6 15"/><line x1="6" y1="5" x2="18" y2="5"/>'],
      ['resultCopy', 'cmd_result_copy', 'cmdPaletteResultCopy', 'cmdPaletteResultCopyDesc', '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'],
      ['resultDelete', 'cmd_result_delete', 'cmdPaletteResultDelete', 'cmdPaletteResultDeleteDesc', '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'],
      ['resultConfirm', 'cmd_result_confirm', 'cmdPaletteResultConfirm', 'cmdPaletteResultConfirmDesc', '<circle cx="12" cy="12" r="9"/><polyline points="8 12 11 15 16 9"/>']
    ];
    return entries.map((e) => ({
      id: e[1],
      title: t(e[2]),
      desc: paletteDescWithShortcut(e[3], e[0]),
      iconSvg: svg(e[4]),
      action: () => runResultAction(e[0])
    }));
  }

  // Ctrl+/ (Cmd+/): the lines of the selection become HTML comments, or back. comment_toggle.js decides (style:
  // general.commentStyle, 'line' or 'block'); the edit is one undo step. Lines left alone and refusals are told.
  function executeToggleComment(editor) {
    if (!editor) return;
    if (!window.CommentToggle) {
      ensureFeature('editorTools').then(() => {
        if (window.CommentToggle) executeToggleComment(editor);
      }).catch(() => {});
      return;
    }
    const style = config.general && config.general.commentStyle === 'block' ? 'block' : 'line';
    const r = window.CommentToggle.toggleComment(editor.value, editor.selectionStart, editor.selectionEnd, style);
    if (r.status === 'refused') {
      let msg = t('commentToggleUnsafe');
      if (r.reason === 'unclosed') msg = t('commentToggleUnclosed');
      else if (r.reason === 'terminator') msg = t('commentToggleTerminator');
      else if (r.reason === 'marker') msg = t('commentToggleMarker');
      else if (r.reason === 'overlap') msg = t('commentToggleOverlap');
      else if (r.reason === 'tags') msg = t('commentToggleTags');
      showMessage(msg, 4500);
      return;
    }
    if (r.status === 'commented' || r.status === 'uncommented') {
      editor.focus();
      editor.setSelectionRange(r.start, r.end);
      insertTextWithUndo(r.replacement, editor);
      editor.setSelectionRange(r.selStart, r.selEnd);
      onEditorInput(editor);
      hideCursorAura(true);
      triggerCursorAuraDebounced();
    }
    const lines = r.skipped.slice(0, 5).join(', ') + (r.skipped.length > 5 ? ', ...' : '');
    if (r.skipped.length) showMessage(t('commentToggleSkipped', { lines }), 4500);
    else if (r.status === 'nothing') showMessage(t(r.reason === 'tags' ? 'commentToggleTagsOnly' : 'commentToggleNothing'), 2500);
  }

  const MARKDOWN_FORMAT_ACTIONS = [
    'formatBold', 'formatItalic', 'formatStrikethrough', 'formatInlineCode', 'formatLink',
    'formatHeading1', 'formatHeading2', 'formatHeading3', 'formatHeading4', 'formatHeading5', 'formatHeading6',
    'formatBulletList', 'formatOrderedList', 'formatTaskList'
  ];

  let editorToolsWarmScheduled = false;
  function warmEditorToolsLazily() {
    if (window.MarkdownEditing || editorToolsWarmScheduled) return;
    editorToolsWarmScheduled = true;
    const kick = () => {
      if (!window.MarkdownEditing) {
        ensureFeature('editorTools').catch(() => {});
      }
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(kick, { timeout: 1500 });
    } else {
      setTimeout(kick, 600);
    }
  }

  function applyMarkdownEditResult(editor, r) {
    if (!editor || !r) return false;
    if (!r.noop) {
      const before = editor.value;
      const selBefore = { start: editor.selectionStart, end: editor.selectionEnd };
      suppressAutoHistoryDepth++;
      try {
        replaceRangeWithUndo(editor, r.start, r.end, r.replacement);
        editor.setSelectionRange(r.selStart, r.selEnd);
      } finally {
        suppressAutoHistoryDepth--;
      }
      recordAtomicTabEdit(editor, before, selBefore);
    } else {
      editor.setSelectionRange(r.selStart, r.selEnd);
    }
    onEditorInput(editor);
    hideCursorAura(true);
    triggerCursorAuraDebounced();
    return true;
  }

  function executeMarkdownFormat(editor, action) {
    if (!editor || !action) return;
    if (!window.MarkdownEditing) {
      ensureFeature('editorTools').then(() => {
        if (window.MarkdownEditing) executeMarkdownFormat(editor, action);
      }).catch(() => {});
      return;
    }
    const r = window.MarkdownEditing.applyFormatAction(action, editor.value, editor.selectionStart, editor.selectionEnd);
    if (!r) return;
    editor.focus();
    applyMarkdownEditResult(editor, r);
  }

  function markdownFormatPaletteCommands() {
    const svg = (body) => '<svg class="menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
    const specs = [
      ['formatBold', 'cmd_format_bold', 'cmdPaletteFormatBold', 'cmdPaletteFormatBoldDesc', '<path d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/><path d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"/>'],
      ['formatItalic', 'cmd_format_italic', 'cmdPaletteFormatItalic', 'cmdPaletteFormatItalicDesc', '<line x1="19" y1="4" x2="10" y2="4"/><line x1="14" y1="20" x2="5" y2="20"/><line x1="15" y1="4" x2="9" y2="20"/>'],
      ['formatStrikethrough', 'cmd_format_strikethrough', 'cmdPaletteFormatStrikethrough', 'cmdPaletteFormatStrikethroughDesc', '<path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" y1="12" x2="20" y2="12"/>'],
      ['formatInlineCode', 'cmd_format_inline_code', 'cmdPaletteFormatInlineCode', 'cmdPaletteFormatInlineCodeDesc', '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>'],
      ['formatLink', 'cmd_format_link', 'cmdPaletteFormatLink', 'cmdPaletteFormatLinkDesc', '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'],
      ['formatHeading1', 'cmd_format_h1', 'cmdPaletteFormatHeading1', 'cmdPaletteFormatHeading1Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="m17 12 3-2v8"/>'],
      ['formatHeading2', 'cmd_format_h2', 'cmdPaletteFormatHeading2', 'cmdPaletteFormatHeading2Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1"/>'],
      ['formatHeading3', 'cmd_format_h3', 'cmdPaletteFormatHeading3', 'cmdPaletteFormatHeading3Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2"/><path d="M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2"/>'],
      ['formatHeading4', 'cmd_format_h4', 'cmdPaletteFormatHeading4', 'cmdPaletteFormatHeading4Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M17 10v4h4"/><path d="M21 10v8"/>'],
      ['formatHeading5', 'cmd_format_h5', 'cmdPaletteFormatHeading5', 'cmdPaletteFormatHeading5Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M21 10h-4v4h3a2 2 0 0 1 0 4h-3"/>'],
      ['formatHeading6', 'cmd_format_h6', 'cmdPaletteFormatHeading6', 'cmdPaletteFormatHeading6Desc', '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><circle cx="19" cy="16" r="2"/><path d="M20 10c-2 0-3 2-3 6"/>'],
      ['formatBulletList', 'cmd_format_bullet_list', 'cmdPaletteFormatBulletList', 'cmdPaletteFormatBulletListDesc', '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>'],
      ['formatOrderedList', 'cmd_format_ordered_list', 'cmdPaletteFormatOrderedList', 'cmdPaletteFormatOrderedListDesc', '<line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><path d="M4 6h1v4"/><path d="M4 10h2"/><path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/>'],
      ['formatTaskList', 'cmd_format_task_list', 'cmdPaletteFormatTaskList', 'cmdPaletteFormatTaskListDesc', '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>']
    ];
    return specs.map((s) => ({
      id: s[1],
      title: t(s[2]),
      desc: paletteDescWithShortcut(s[3], s[0]),
      iconSvg: svg(s[4]),
      action: () => executeMarkdownFormat(getActiveEditor(), s[0])
    }));
  }

  function getFormattedDateTime(format) {
    const now = new Date();
    const YYYY = now.getFullYear();
    const MM = String(now.getMonth() + 1).padStart(2, '0');
    const DD = String(now.getDate()).padStart(2, '0');
    const HH = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');

    if (format === 'header') {
      return `# ${YYYY}-${MM}-${DD} ${HH}:${mm}\n\n`;
    }
    return `${YYYY}/${MM}/${DD} ${HH}:${mm}:${ss}`;
  }

  // Zero-Taxonomy: Derive clean filename / tab title (no ".md") from the note; the rules live in note_title.js.
  // This runs on every keystroke for auto-titled unsaved tabs; the module reads at most 200 lines.

  function deriveTitleFromContent(text) {
    if (!text || !window.NoteTitle) return '';
    return window.NoteTitle.deriveTitle(text);
  }

  // Tab Operations
  // background (RPC tab.new --background): the tab is added to the bar and nothing else moves (no selection, no focus).
  // A file that is already open is not opened twice (Ctrl+O, the palette, a drop, the file given at start-up, `syki file.md` on a
  // running instance): its tab is brought forward and comes back instead. A second copy would keep its own text and later save
  // it over the first copy's edits. The text the caller has just read from the file goes into that tab when the tab holds no unsaved
  // text (the file may have changed on disk since the tab was filled: a Git pull, another editor, a session restored after a change,
  // and the next save would write the older text over it); a tab with unsaved text keeps it (see adoptDiskText).
  let bootInitializing = false;

  function createTab(title, content, path, encoding, background) {
    const alreadyOpen = path ? findTabByPath(path) : null;
    if (alreadyOpen) {
      const adopted = adoptDiskText(alreadyOpen, content);
      trackRecentFile(alreadyOpen);
      if (!(background && activeTabId && getTab(activeTabId))) showTab(alreadyOpen.id);
      if (!background) {
        const key = adopted === 'refreshed' ? 'tabAlreadyOpenReloaded' : (adopted === 'kept' ? 'tabAlreadyOpenUnsaved' : 'tabAlreadyOpen');
        showMessage(t(key, { title: alreadyOpen.title || '' }), 2500);
      }
      return alreadyOpen;
    }
    const tabId = genReqId('tab_');
    const initialContent = content !== undefined ? content : getFormattedDateTime('header');

    let isAutoTitle = false;
    let initialTitle = title;
    if (!initialTitle && !path) {
      isAutoTitle = true;
      const derived = deriveTitleFromContent(initialContent);
      initialTitle = derived ? `${derived}.md` : `${t('untitled')}-${tabCounter++}.md`;
    } else if (!initialTitle) {
      initialTitle = `${t('untitled')}-${tabCounter++}.md`;
    }

    const newTab = {
      id: tabId,
      title: initialTitle,
      isAutoTitle: isAutoTitle,
      path: path || '',
      content: initialContent,
      isDirty: false,
      encoding: encoding || 'UTF-8',
      cursorPos: initialContent.length
    };
    // A tab opened from a file remembers what the file holds and its line ending (see rememberDiskText).
    if (path && content !== undefined) rememberDiskText(newTab, initialContent);
    if (newTab.path) trackRecentFile(newTab);

    tabs.push(newTab);
    if (tabUndoHistory) tabUndoHistory.syncBaseline(newTab.id, initialContent);
    if (!(background && activeTabId && getTab(activeTabId))) {
      showTab(tabId);
      if (!bootInitializing) {
        const activeEd = getActiveEditor();
        if (activeEd && typeof activeEd.focus === 'function') activeEd.focus();
      }
    } else {
      renderTabs();
    }
    if (!bootInitializing) saveSessionDebounced();
    return newTab;
  }

  // Puts a tab on screen in the pane the user is working in.
  function showTab(tabId) {
    if (paneForSelect() === 'secondary') {
      selectSecondaryTab(tabId);
    } else {
      selectTab(tabId);
    }
  }

  function updatePaneFocusClasses() {
    let changed = false;
    if (editorPane) {
      const wantPrimary = !isSplitMode || activePane === 'primary';
      if (editorPane.classList.contains('pane-focused') !== wantPrimary) {
        editorPane.classList.toggle('pane-focused', wantPrimary);
        changed = true;
      }
    }
    if (secondaryPane) {
      const wantSecondary = isSplitMode && activePane === 'secondary';
      if (secondaryPane.classList.contains('pane-focused') !== wantSecondary) {
        secondaryPane.classList.toggle('pane-focused', wantSecondary);
        changed = true;
      }
    }
    if (changed && document.body.classList.contains('tabs-top') && typeof drawTabs === 'function') {
      drawTabs();
      if (!bootInitializing) notifyTabOverflow();
    }
    if (typeof syncFindScopeIndicator === 'function') {
      syncFindScopeIndicator();
    }
    if ((!isSplitMode || secondaryViewMode !== 'editor') && typeof clearEditorFindHighlights === 'function' && editorSecondary) {
      clearEditorFindHighlights(editorSecondary);
    }
  }

  function selectTab(tabId) {
    // An id that names no tab changes nothing: it used to be stored in activeTabId before the lookup, which left the
    // app with no valid active tab until the user clicked one.
    if (!getTab(tabId)) return;
    clearGhostText();
    if (activeTabId) {
      const prevTab = getTab(activeTabId);
      if (prevTab && editorEl) {
        prevTab.content = editorEl.value;
        prevTab._contentDirty = false;
        prevTab._contentDirtyEditor = null;
        prevTab.cursorPos = editorEl.selectionStart;
      }
    }

    if (window.EditLedger && typeof window.EditLedger.flushForEditor === 'function') window.EditLedger.flushForEditor(editorEl);
    if (tabUndoHistory && activeTabId) tabUndoHistory.flush(activeTabId);
    if (window.Activity) window.Activity.flushEdit(); // the stretch of writing in the note that is leaving
    flushActiveImageDrawings(previewPane);
    if (isSplitMode && secondaryViewMode === 'preview') {
      flushActiveImageDrawings(secondaryPreviewPane);
    }
    if (typeof previewPaneTabId !== 'undefined' && tabId !== previewPaneTabId && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
      if (!isPreviewMode && typeof scheduleMemoryTrim === 'function') {
        scheduleMemoryTrim(1000);
      }
    }
    activeTabId = tabId;
    const tab = getTab(tabId);
    if (!tab) return;

    // A result's highlight belongs to the note it landed in, not to whatever this textarea shows next.
    if (window.GhostDiff) window.GhostDiff.clear(editorEl);
    if (typeof syncTabContent === 'function') syncTabContent(tab);
    editorEl.value = tab.content;
    if (tabUndoHistory) {
      tabUndoHistory.syncBaseline(tab.id, tab.content);
      tabUndoHistory.flush(tab.id);
    }
    if (!bootInitializing) {
      const pos = tab.cursorPos !== undefined ? tab.cursorPos : tab.content.length;
      editorEl.selectionStart = pos;
      editorEl.selectionEnd = pos;
    }

    statEncoding.textContent = tab.encoding;
    activePane = 'primary';
    updatePaneFocusClasses();
    renderTabs();
    cachedLineCount = 0;
    if (bootInitializing) {
      scheduleUpdateLineNumbers();
      scheduleUpdateStatusBar();
    } else {
      updateLineNumbers();
      updateStatusBar();
    }

    if (isPreviewMode) {
      const previewPromise = renderPreview();
      if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
        Promise.resolve(previewPromise).then(() => {
          if (activeTabId !== tabId || !isPreviewFindActive()) return;
          if (!findReplaceBar || findReplaceBar.classList.contains('hidden')) return;
          if (findInput && findInput.value) {
            searchMatches();
          } else {
            clearPreviewFindHighlights();
            clearFindCountError();
            currentMatchIndex = -1;
            if (findCount) findCount.textContent = '0/0';
          }
        }).catch(() => {});
      }
    }
    if (isSplitMode && secondaryViewMode === 'preview') {
      secondaryTabId = tabId;
      updateSecondaryPane();
    }
    if (!bootInitializing) {
      saveSessionDebounced();
      hideCursorAura(true);
      triggerCursorAuraDebounced();

      if (window.backend && window.backend.watchActiveFile) {
        if (tab.path) {
          window.backend.watchActiveFile(tab.path);
        } else {
          window.backend.unwatchActiveFile();
        }
      }
    }

    if (tab.needsDiskHydration) {
      hydrateTabFromDisk(tab);
    }

    if (editorEl && !bootInitializing) {
      editorEl.focus();
    }
    followAskBarToActiveTab();
  }

  function selectSecondaryTab(tabId) {
    clearGhostText();
    if (secondaryTabId) {
      const prevSecTab = getTab(secondaryTabId);
      if (prevSecTab && editorSecondary && secondaryViewMode === 'editor') {
        prevSecTab.content = editorSecondary.value;
        prevSecTab._contentDirty = false;
        prevSecTab._contentDirtyEditor = null;
        prevSecTab.cursorPos = editorSecondary.selectionStart;
      }
    }

    if (window.EditLedger && typeof window.EditLedger.flushForEditor === 'function') window.EditLedger.flushForEditor(editorSecondary);
    if (tabUndoHistory && secondaryTabId) tabUndoHistory.flush(secondaryTabId);
    flushActiveImageDrawings(secondaryPreviewPane);
    secondaryTabId = tabId;
    const tab = getTab(tabId);
    if (!tab) return;
    if (tabUndoHistory) {
      tabUndoHistory.syncBaseline(tab.id, tab.content || '');
      tabUndoHistory.flush(tab.id);
    }

    activePane = 'secondary';
    updateSecondaryPane();
    updatePaneFocusClasses();
    renderTabs();
    updateStatusBar();
    saveSessionDebounced();
    if (tab.needsDiskHydration) {
      hydrateTabFromDisk(tab);
    }
    if (editorSecondary && secondaryViewMode === 'editor') {
      editorSecondary.focus();
    }
    followAskBarToActiveTab();
  }

  // A note was chosen: a click on a tab, Enter on one, a row of the list of all tabs. `pane` is the page the choice is for: the strip that was
  // clicked says it ('primary' = the left strip, 'secondary' = the right one); the list of all tabs and Ctrl+Tab say nothing and get the
  // page you are working in (paneForSelect). Alt+click always opens the note in the right page, from either strip.
  function handleTabClick(tabId, altKey = false, pane) {
    if (altKey) {
      openSplitEditor(tabId);
      return;
    }
    if (!isSplitMode) {
      selectTab(tabId);
      editorEl.focus();
      return;
    }

    if (pane && document.body.classList.contains('tabs-top')) pane = undefined;
    const target = pane || paneForSelect();
    if (target === 'secondary' && secondaryViewMode === 'editor') {
      if (tabId === secondaryTabId) {
        activePane = 'secondary';
        if (editorSecondary) editorSecondary.focus();
        updatePaneFocusClasses();
        renderTabs();
        updateStatusBar();
      } else {
        selectSecondaryTab(tabId);
      }
    } else {
      // the left page (also when a preview stands beside it: the preview follows, selectTab sees to it)
      if (tabId === activeTabId) {
        activePane = 'primary';
        editorEl.focus();
        updatePaneFocusClasses();
        renderTabs();
        updateStatusBar();
      } else {
        selectTab(tabId);
        editorEl.focus();
      }
    }
  }

  // The Save / Don't save / Cancel question for closing a note with unsaved text. Resolves to 'saved' (the note was written),
  // 'discard' (Don't save: its text is to be thrown away) or 'cancel' (Cancel, or the save was cancelled or failed: keep the note).
  // While the question is up the note is marked closePrompt: an automatic save would write the very text "Don't save" is about to
  // throw away, however long the person takes to answer. A second close request for the same note is declined at once by
  // confirmSaveDialog and must not lift the mark of the first one.
  async function askToSaveBeforeClosing(tab) {
    const owner = !tab.closePrompt;
    tab.closePrompt = true;
    let outcome = 'cancel';
    try {
      if (tab.diskConflict && tab.path) {
        const res = await saveTab(tab, false, { closing: true });
        if (res === 'discard') outcome = 'discard';
        else if (res) outcome = 'saved';
      } else {
        const action = await confirmSaveDialog(tab.title);
        if (action === 'dontsave') outcome = 'discard';
        else if (action === 'save') {
          const res = await saveTab(tab, false, { closing: true });
          if (res === 'discard') outcome = 'discard';
          else if (res) outcome = 'saved';
        }
      }
    } finally {
      if (owner) {
        tab.closePrompt = false;
        // The note stays: the autosave that came due while the question was up was skipped, so start it again.
        if (outcome === 'cancel' && getTab(tab.id) === tab && tab.isDirty) armAutoSave(tab);
      }
    }
    return outcome;
  }

  function isEmptyDefaultScratchTab(tab) {
    if (!tab || tab.path) return false;
    const text = String(typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '')).trim();
    if (!text) return true;
    return /^#\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(text);
  }

  function trackRecentFile(tab) {
    if (!tab || !tab.path) return;
    if (!window.TabStrip || typeof window.TabStrip.recordRecentFile !== 'function') return;
    recentFiles = window.TabStrip.recordRecentFile(recentFiles, {
      path: tab.path,
      title: tab.title,
      encoding: tab.encoding,
      cursorPos: tab.cursorPos,
      lastOpenedAt: Date.now()
    });
  }

  function dropRecentFileByPath(filePath) {
    const key = pathKey(filePath);
    if (!key) return;
    recentFiles = recentFiles.filter((item) => !item || !item.path || pathKey(item.path) !== key);
  }

  function applyRestoredCursorPos(tab, cursorPos) {
    if (!tab || !Number.isFinite(cursorPos)) return;
    const clamped = Math.min(Math.max(0, Math.floor(cursorPos)), String(typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '')).length);
    tab.cursorPos = clamped;
    if (tab.id === activeTabId && editorEl) {
      editorEl.selectionStart = clamped;
      editorEl.selectionEnd = clamped;
      updateStatusBar();
    } else if (isSplitMode && tab.id === secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
      editorSecondary.selectionStart = clamped;
      editorSecondary.selectionEnd = clamped;
      updateStatusBar();
    }
  }

  async function restoreFileTabFromDisk(entry) {
    try {
      const res = await window.backend.readFileByPath(entry.path);
      if (res && res.content !== undefined) {
        const tab = createTab(res.title || entry.title, res.content, res.path || entry.path, res.encoding || entry.encoding);
        applyRestoredCursorPos(tab, entry.cursorPos);
        saveSessionDebounced();
        return true;
      }
    } catch (_) {}
    dropRecentFileByPath(entry.path);
    saveSessionDebounced();
    showMessage(t('reopenClosedTabMissing', { title: entry.title || entry.path }), 4000, { important: true });
    return false;
  }

  async function openRecentFileEntry(entry) {
    if (!entry || !entry.path) return false;
    const existing = findTabByPath(entry.path);
    if (existing) {
      createTab(entry.title, undefined, entry.path, entry.encoding);
      return true;
    }
    if (!window.backend || typeof window.backend.readFileByPath !== 'function') return false;
    return restoreFileTabFromDisk(entry);
  }

  async function reopenClosedTab() {
    if (!window.TabStrip || typeof window.TabStrip.popClosedTab !== 'function') return false;
    let showedMissing = false;
    while (closedTabs.length > 0) {
      const popped = window.TabStrip.popClosedTab(closedTabs);
      closedTabs = popped.list;
      const entry = popped.item;
      if (!entry) continue;
      if (entry.path) {
        const existing = findTabByPath(entry.path);
        if (existing) {
          createTab(entry.title, undefined, entry.path, entry.encoding);
          saveSessionDebounced();
          return true;
        }
        if (window.backend && typeof window.backend.readFileByPath === 'function') {
          if (await restoreFileTabFromDisk(entry)) return true;
          showedMissing = true;
          continue;
        }
      } else if (typeof entry.content === 'string') {
        const tab = createTab(entry.title, entry.content, '', entry.encoding);
        applyRestoredCursorPos(tab, entry.cursorPos);
        saveSessionDebounced();
        return true;
      }
    }
    saveSessionDebounced();
    if (!showedMissing) {
      showMessage(t('reopenClosedTabEmpty'), 2500);
    }
    return false;
  }

  // The user's way to close a tab: a tab with unsaved changes asks first (Save / Don't save / Cancel).
  async function closeTab(tabId, e) {
    if (e) e.stopPropagation();
    const tab = getTab(tabId);
    if (!tab) return;

    let discarded = false;
    if (tab.isDirty) {
      const outcome = await askToSaveBeforeClosing(tab);
      if (outcome === 'cancel') {
        return; // Cancel, or the save was cancelled or failed: keep the tab open
      }
      if (outcome === 'discard') discarded = true;
      // 'saved', or 'discard' (Don't save): proceed to close the tab
    }

    removeTab(tabId, { discarded });
  }

  // What a closed note's waiting requests can never do is put their answer anywhere: they are settled now, so the task list does not
  // keep showing them as "Running" (and the status bar counting them) until the answer or the 180 s watchdog arrives. A late answer
  // finds nothing waiting for it.
  function settleRequestsOfClosedTab(tabId) {
    Array.from(pendingLLMRequests.entries()).forEach(([reqId, info]) => {
      if (!info || info.tabId !== tabId) return;
      pendingLLMRequests.delete(reqId);
      clearPendingLLMTimer(reqId);
      finishLlmTask(reqId, info, 'canceled');
    });
    updateLLMIndicator();
  }

  function recordClosedTabHistoryAndRecent(tab, discarded) {
    if (!tab) return;
    const skipClosedHistory = isEmptyDefaultScratchTab(tab) || (!tab.path && (tab.isDirty || discarded));
    if (!skipClosedHistory && window.TabStrip && typeof window.TabStrip.pushClosedTab === 'function') {
      if (tab.path) {
        closedTabs = window.TabStrip.pushClosedTab(closedTabs, {
          path: tab.path,
          title: tab.title,
          encoding: tab.encoding,
          cursorPos: tab.cursorPos,
          closedAt: Date.now()
        });
      } else {
        closedTabs = window.TabStrip.pushClosedTab(closedTabs, {
          path: '',
          title: tab.title,
          content: persistedContent(tab),
          encoding: tab.encoding,
          cursorPos: tab.cursorPos,
          closedAt: Date.now()
        });
      }
    }
    if (tab.path) {
      trackRecentFile(tab);
    }
  }

  function cleanupClosedTabResources(tabId) {
    if (tabUndoHistory) tabUndoHistory.deleteTab(tabId);
    settleRequestsOfClosedTab(tabId);
    if (rpcAutoSaveTimers) {
      clearTimeout(rpcAutoSaveTimers.get(tabId));
      rpcAutoSaveTimers.delete(tabId);
    }
    if (typeof previewPaneTabId !== 'undefined' && tabId === previewPaneTabId && !isPreviewMode && typeof clearHiddenPreviewPane === 'function') {
      clearHiddenPreviewPane(previewPane);
    }
  }

  // Takes a tab out without asking anything (closeTab asks; the RPC tab.close decides for itself). The index is
  // looked up now, not before a dialog: tabs may have come and gone while the prompt was open.
  function removeTab(tabId, opts) {
    const tabIndex = tabs.findIndex(t => t.id === tabId);
    if (tabIndex === -1) return false;

    flushActiveImageDrawings(previewPane);
    if (isSplitMode && secondaryViewMode === 'preview') {
      flushActiveImageDrawings(secondaryPreviewPane);
    }

    const tab = tabs[tabIndex];
    if (tab) {
      if (tab.id === activeTabId && editorEl) {
        tab.content = editorEl.value;
        tab.cursorPos = editorEl.selectionStart;
      } else if (isSplitMode && tab.id === secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
        tab.content = editorSecondary.value;
        tab.cursorPos = editorSecondary.selectionStart;
      }
      recordClosedTabHistoryAndRecent(tab, !!(opts && opts.discarded));
    }

    tabs.splice(tabIndex, 1);
    cleanupClosedTabResources(tabId);
    if (isSplitMode && secondaryTabId === tabId) {
      const remaining = tabs.filter(t => t.id !== tabId);
      if (remaining.length > 0) {
        secondaryTabId = remaining[0].id;
        updateSecondaryPane();
      } else {
        closeSecondaryPane();
      }
    }
    if (tabs.length === 0) {
      createTab();
    } else if (activeTabId === tabId) {
      const nextIndex = Math.max(0, tabIndex - 1);
      selectTab(tabs[nextIndex].id);
    } else {
      renderTabs();
      saveSessionDebounced();
    }
    scheduleMemoryTrim(1000);
  }

  // Closes multiple tabs in one state and DOM pass after resolving any unsaved-change prompts sequentially.
  async function closeTabsBatch(tabIds) {
    if (!Array.isArray(tabIds) || tabIds.length === 0) return 0;

    const seen = new Set();
    const uniqueIds = [];
    for (let i = 0; i < tabIds.length; i++) {
      const id = tabIds[i];
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const confirmed = [];
    for (let i = 0; i < uniqueIds.length; i++) {
      const tabId = uniqueIds[i];
      const tab = getTab(tabId);
      if (!tab) continue;

      let discarded = false;
      if (tab.isDirty) {
        const outcome = await askToSaveBeforeClosing(tab);
        if (outcome === 'cancel') {
          continue;
        }
        if (outcome === 'discard') discarded = true;
      }
      confirmed.push({ id: tabId, discarded });
    }

    if (confirmed.length === 0) return 0;

    flushActiveImageDrawings(previewPane);
    if (isSplitMode && secondaryViewMode === 'preview') {
      flushActiveImageDrawings(secondaryPreviewPane);
    }

    // Re-validate against live `tabs` after async dialogs: tabs may have opened or closed while prompts were up.
    const toRemove = [];
    const removeSet = new Set();
    for (let i = 0; i < confirmed.length; i++) {
      const item = confirmed[i];
      const tab = getTab(item.id);
      if (!tab || removeSet.has(tab.id)) continue;
      removeSet.add(tab.id);
      toRemove.push({ tab, discarded: item.discarded });
    }

    if (toRemove.length === 0) return 0;

    // Snapshot active primary and secondary editor text/cursor before mutating `tabs`.
    const activeTab = getTab(activeTabId);
    if (activeTab && editorEl) {
      activeTab.content = editorEl.value;
      activeTab.cursorPos = editorEl.selectionStart;
    }
    if (isSplitMode && secondaryTabId && editorSecondary && secondaryViewMode === 'editor') {
      const secTab = getTab(secondaryTabId);
      if (secTab && secTab !== activeTab) {
        secTab.content = editorSecondary.value;
        secTab.cursorPos = editorSecondary.selectionStart;
      }
    }

    const prevActiveIndex = tabs.findIndex(t => t.id === activeTabId);
    const activeRemoved = prevActiveIndex !== -1 && removeSet.has(activeTabId);
    let survivedBeforeActive = 0;
    if (activeRemoved) {
      for (let i = 0; i < prevActiveIndex; i++) {
        if (!removeSet.has(tabs[i].id)) survivedBeforeActive++;
      }
    }
    const secondaryRemoved = isSplitMode && !!secondaryTabId && removeSet.has(secondaryTabId);

    for (let i = 0; i < toRemove.length; i++) {
      recordClosedTabHistoryAndRecent(toRemove[i].tab, toRemove[i].discarded);
    }

    // Remove all confirmed tabs in a single pass.
    let writeIdx = 0;
    for (let i = 0; i < tabs.length; i++) {
      if (!removeSet.has(tabs[i].id)) {
        tabs[writeIdx++] = tabs[i];
      }
    }
    tabs.length = writeIdx;

    for (let i = 0; i < toRemove.length; i++) {
      cleanupClosedTabResources(toRemove[i].tab.id);
    }

    if (tabs.length === 0) {
      if (isSplitMode && (secondaryRemoved || !getTab(secondaryTabId))) {
        secondaryTabId = null;
        closeSecondaryPane();
      }
      createTab();
    } else if (activeRemoved) {
      if (isSplitMode && secondaryRemoved && secondaryViewMode !== 'preview') {
        secondaryTabId = tabs[0].id;
        updateSecondaryPane();
      }
      const nextIndex = Math.min(tabs.length - 1, Math.max(0, survivedBeforeActive - 1));
      selectTab(tabs[nextIndex].id);
    } else {
      if (isSplitMode && secondaryRemoved) {
        secondaryTabId = tabs[0].id;
        updateSecondaryPane();
      }
      renderTabs();
      saveSessionDebounced();
    }

    scheduleMemoryTrim(1000);
    return toRemove.length;
  }

  function getTab(tabId) {
    return tabs.find(t => t.id === tabId);
  }

  // Get the currently focused editor element ('primary' or 'secondary')
  function getActiveEditor() {
    if (isSplitMode && activePane === 'secondary' && secondaryViewMode === 'editor' && editorSecondary) {
      return editorSecondary;
    }
    return editorEl;
  }

  window.refocusActiveEditor = function () {
    const editor = getActiveEditor();
    if (editor && typeof editor.focus === 'function') {
      try { window.focus(); } catch (_) {}
      editor.focus();
    }
  };

  let windowRestoreVerifyTimer = null;

  window.__onWindowRestored = function () {
    window.refocusActiveEditor();
    if (typeof verifyRestoredTabsAgainstDisk === 'function') {
      if (windowRestoreVerifyTimer !== null) {
        clearTimeout(windowRestoreVerifyTimer);
      }
      windowRestoreVerifyTimer = setTimeout(() => {
        windowRestoreVerifyTimer = null;
        verifyRestoredTabsAgainstDisk();
      }, 500);
    }
  };

  window.__onNewTabRequested = function () {
    createTab();
    window.refocusActiveEditor();
  };

  // Get the tab corresponding to the currently active pane
  function getActiveTab() {
    if (isSplitMode && activePane === 'secondary' && secondaryViewMode === 'editor' && secondaryTabId) {
      return getTab(secondaryTabId) || getTab(activeTabId);
    }
    return getTab(activeTabId);
  }

  // Resolve the active pane's paired { pane, editor, tab, previewPane } from a single
  // condition so editor reads/writes and tab state updates always target the same pane.
  function getActivePaneTarget() {
    if (isSplitMode && activePane === 'secondary' && secondaryViewMode === 'editor' && editorSecondary) {
      const secondaryTab = secondaryTabId ? getTab(secondaryTabId) : null;
      if (secondaryTab) {
        return {
          pane: 'secondary',
          editor: editorSecondary,
          tab: secondaryTab,
          previewPane: typeof secondaryPreviewPane !== 'undefined' ? secondaryPreviewPane : null
        };
      }
    }
    return {
      pane: 'primary',
      editor: editorEl,
      tab: getTab(activeTabId),
      previewPane: typeof previewPane !== 'undefined' ? previewPane : null
    };
  }

  let contextMenuTargetTabId = null; // the note a right-click on a tab named, for "Open to the Side"; any other right-click clears it

  // Which page a choice of a note goes to (a click on a tab with no strip of its own to say, Ctrl+Tab, the list of all tabs, a note that
  // has just been opened): the right page only when it is a second note page and the person is working in it. A preview beside the note
  // is never chosen from: it follows the left page (design D5), so with it on screen this is always the left.
  function paneForSelect() {
    return isSplitMode && secondaryViewMode === 'editor' && activePane === 'secondary' ? 'secondary' : 'primary';
  }

  // The note the list of all tabs marks as the open one: the page you are working in.
  function focusedTabId() {
    return paneForSelect() === 'secondary' ? secondaryTabId : activeTabId;
  }

  // Tab strip overflow (tab_overflow.js): "+" and the All tabs button stay in reach, cut-off ends fade, each strip's selected tab is scrolled
  // into view. The tabs stand in columns on the window's edges (the left page's strip and, with two note pages, the right page's: one
  // shared list), and the list of all tabs opens beside the left strip.
  // renderTabs tells it what changed (a strip does not depend on which page has the focus: each marks its own page's note); with tabs that
  // fit it draws nothing. Built on first use
  // (null when the page has no tab_overflow.js or no #tabs-scroll).
  // Where the list of all tabs hangs: beside the left strip as it is when it is open. The strip widens over the text under the pointer, and
  // the list opened from the palette or a key (the pointer far away) must not be placed at the width of the collapsed strip, nor sit in
  // the middle of the text once the pointer leaves the strip it was opened from.
  function stripListAnchor() {
    const root = document.getElementById('tab-index-left');
    return {
      getBoundingClientRect() {
        const box = root.getBoundingClientRect();
        const open = typeof getComputedStyle === 'function' ? parseFloat(getComputedStyle(root).getPropertyValue('--tab-open-w')) : NaN;
        const width = Math.max(box.width, open || 0);
        return { left: box.left, top: box.top, right: box.left + width, bottom: box.bottom, width, height: box.height };
      }
    };
  }
  function getTabOverflow() {
    if (tabOverflow === undefined) {
      const rightScroll = document.getElementById('tabs-scroll-right');
      const rightList = document.getElementById('tabs-list-right');
      const isTopBar = () => document.body.classList.contains('tabs-top');
      const strips = [{
        scrollEl: document.getElementById('tabs-scroll'),
        listEl: tabsListEl,
        getActiveId: () => (isTopBar() ? focusedTabId() : activeTabId),
        axis: () => (isTopBar() ? 'horizontal' : 'vertical')
      }];
      if (rightScroll && rightList) strips.push({ scrollEl: rightScroll, listEl: rightList, getActiveId: () => secondaryTabId, axis: 'vertical' });
      tabOverflow = window.TabOverflow ? window.TabOverflow.create({
        scrollEl: strips[0].scrollEl,
        listEl: tabsListEl,
        strips,
        panelPlacement: () => (isTopBar() ? 'below' : 'side'),
        panelAnchor: (placement) => (placement === 'side' ? stripListAnchor() : document.getElementById('tab-index-left')),
        newBtn: document.getElementById('btn-new-tab'),
        allBtn: document.getElementById('btn-all-tabs'),
        getTabs: () => tabs,
        getActiveId: focusedTabId,
        onSelect: (tabId) => handleTabClick(tabId),
        // the All tabs button hides itself when the tabs fit: a keyboard user who pressed Esc in the list has the editor, not the page
        focusFallback: () => { const ed = getActiveEditor(); if (ed && ed.focus) ed.focus(); },
        label: (key) => t(key)
      }) : null;
    }
    return tabOverflow;
  }
  function notifyTabOverflow() {
    const overflow = getTabOverflow();
    if (!overflow) return;
    const leftId = document.body.classList.contains('tabs-top') ? focusedTabId() : activeTabId;
    overflow.update({ focusedIds: [leftId, secondaryTabId], count: tabs.length });
  }

  // The file name of the note on screen (the left page's), in the header (#header-title; css/chrome.css lays it out). The text is written
  // when it changed.
  let headerTitleEl = null;
  let headerTitleText = null;
  function updateHeaderTitle() {
    if (!headerTitleEl) headerTitleEl = document.getElementById('header-title');
    if (!headerTitleEl) return;
    const tab = typeof getTab === 'function' ? getTab(activeTabId) : null;
    const text = tab && tab.title ? String(tab.title) : '';
    if (text === headerTitleText) return;
    headerTitleText = text;
    headerTitleEl.textContent = text;
  }

  // Where the text of the note starts (the width of the number gutter plus the margin), for the title in the header: css/chrome.css works
  // --linenum-w out from these two numbers. They are set on the header, not on the page: a property that changes on the root restyles
  // every element of the page, and the page of a long note has a hundred thousand of them.
  let headerGutterDigits = -1;
  function noteHeaderGutterDigits(digits) {
    if (digits === headerGutterDigits) return;
    headerGutterDigits = digits;
    const header = document.getElementById('header');
    if (header && header.style && typeof header.style.setProperty === 'function') header.style.setProperty('--linenum-digits', String(digits > 4 ? digits : 0));
  }

  // ---- The index tabs (v2): one element per note, made once, written only when its note changed (js/tab_strip.js, css/style.css) ----
  // renderTabs() is called from ~40 places (every open, close, switch, save and rename). It used to throw the list away and build it
  // again each time; now it brings the elements it already has to the state of tabs[] and writes only what differs: a call that
  // changes nothing writes nothing, a tab with the keyboard focus keeps it, and typing never pays for it (the dot of a note that turns
  // unsaved is patchTabItem, once).
  // Which strips the view shows (TabStrip.stripsFor): <main id="workspace" data-tabs> says it for the stylesheet (none: the preview alone, no
  // strip at all), and the right strip is hidden unless there are two note pages. Cheap to repeat: it writes only when the view changed.
  function syncStripMode() {
    const view = window.TabStrip
      ? window.TabStrip.stripsFor({ isPreviewMode, isSplitMode, secondaryViewMode })
      : { mode: 'left', left: true, right: false };
    if (view.mode !== stripMode) {
      stripMode = view.mode;
      if (workspaceEl) workspaceEl.setAttribute('data-tabs', view.mode);
      const right = tabStrips[1];
      if (right.root) right.root.hidden = !view.right;
      if (view.right) measureStripGap();
    }
    return view;
  }

  // The right strip stands left of the scrollbar of the right page, which is as wide as the system draws it (15px on Windows, nothing
  // for a Mac's overlay scrollbars): measured once, the first time the strip is shown, on a box made for it and thrown away (nothing is
  // measured at start). The stylesheet's --tab-strip-gap-right is the least room it keeps; the strip only ever moves further out.
  function measureStripGap() {
    if (stripGapMeasured || bootInitializing) return;
    stripGapMeasured = true;
    const right = tabStrips[1].root;
    if (!right || !right.style || typeof right.style.setProperty !== 'function' || !document.body || !document.createElement) return;
    try {
      const probe = document.createElement('div');
      if (!probe.style) return;
      probe.style.cssText = 'position:absolute;visibility:hidden;width:100px;height:100px;overflow:scroll;top:0;left:0;pointer-events:none';
      document.body.appendChild(probe);
      const width = probe.offsetWidth - probe.clientWidth;
      detachNode(probe);
      if (width > 0 && width < 40) right.style.setProperty('--tab-scrollbar-w', width + 'px');
    } catch (err) { /* the strip keeps its stylesheet gap */ }
  }

  function setStyleVar(el, name, value) {
    if (el.style && typeof el.style.setProperty === 'function') el.style.setProperty(name, value);
  }

  function detachNode(node) {
    if (!node) return;
    if (typeof node.remove === 'function') node.remove();
    else if (node.parentElement && typeof node.parentElement.removeChild === 'function') node.parentElement.removeChild(node);
  }

  function setTabFlag(el, view, name, on) {
    if (view[name] === on) return;
    view[name] = on;
    el.classList.toggle(name, on);
  }

  // Writes what differs between the tab and its element. `selectedIndex` is the strip's selected tab (-1: none).
  function isSecondaryOpenTab(tabId) {
    if (!document.body.classList.contains('tabs-top') || !isSplitMode || secondaryViewMode === 'agent') return false;
    const primaryIsActive = !(secondaryViewMode === 'editor' && activePane === 'secondary');
    const otherId = primaryIsActive ? secondaryTabId : activeTabId;
    const activeId = primaryIsActive ? activeTabId : secondaryTabId;
    return !!otherId && otherId !== activeId && tabId === otherId;
  }

  function updateTabEl(el, tab, index, selectedIndex) {
    const v = tabViews.get(el);
    const active = index === selectedIndex;
    const dirty = !!tab.isDirty;
    const conflict = !!(tab.diskConflict || (tab.saveFailed && tab.isDirty));
    setTabFlag(el, v, 'active', active);
    setTabFlag(el, v, 'is-dirty', dirty);
    setTabFlag(el, v, 'has-conflict', conflict);
    setTabFlag(el, v, 'active-secondary', !active && isSecondaryOpenTab(tab.id));

    const title = tab.title || '';
    if (v.title !== title) {
      v.titleEl.textContent = title;
      v.title = title;
    }
    const tip = tab.path || tab.title || '';
    if (v.tip !== tip) {
      el.title = tip;
      v.tip = tip;
    }

    // The unsaved dot and the "!" are elements that exist only while they apply (flows and tests look for them); the stylesheet puts
    // them after the name (flex order), so they are appended here.
    const hostEl = v.selectEl || el;
    if (dirty !== !!v.dotEl) {
      if (dirty) {
        v.dotEl = document.createElement('span');
        v.dotEl.className = 'tab-dirty-dot';
        v.dotEl.textContent = '●';
        hostEl.appendChild(v.dotEl);
      } else {
        detachNode(v.dotEl);
        v.dotEl = null;
      }
    }
    // the file changed on disk under this note's unsaved text (Ctrl+S asks what to do), or the last save did not work (the text is
    // only in this tab until a save does)
    const warnTitle = conflict ? t(tab.diskConflict ? 'diskConflictTabTitle' : 'saveFailedTabTitle') : '';
    if (warnTitle !== v.warnTitle) {
      if (!conflict) {
        detachNode(v.warnEl);
        v.warnEl = null;
      } else {
        if (!v.warnEl) {
          v.warnEl = document.createElement('button');
          v.warnEl.type = 'button';
          v.warnEl.className = 'tab-conflict-mark';
          v.warnEl.textContent = '!';
          v.warnEl.onclick = (e) => {
            if (e) e.stopPropagation();
            if (e && e.detail !== 0) return;
            const current = getTab(tab.id);
            if (current) saveTab(current, false);
          };
          el.insertBefore(v.warnEl, v.closeEl || null);
        }
        v.warnEl.title = warnTitle;
        v.warnEl.setAttribute('aria-label', warnTitle);
      }
      v.warnTitle = warnTitle;
    }

    // one tab stop: the selected tab (the arrow keys move the focus along the rest, tabindex -1)
    const tabindex = active ? '0' : '-1';
    if (v.tabindex !== tabindex) {
      hostEl.setAttribute('tabindex', tabindex);
      if (active) {
        hostEl.setAttribute('aria-current', 'page');
      } else {
        hostEl.removeAttribute('aria-current');
      }
      v.tabindex = tabindex;
    }
    // the shading: how far this tab is from the selected one (css/style.css fills the tab by it)
    const d = window.TabStrip ? window.TabStrip.distanceOf(index, selectedIndex) : 12;
    if (v.d !== d) {
      setStyleVar(el, '--d', String(d));
      v.d = d;
    }
  }

  function focusTabItem(el, opts) {
    if (!el) return;
    const v = tabViews.get(el);
    const target = (v && v.selectEl) || el;
    if (target && typeof target.focus === 'function') target.focus(opts);
  }

  function makeTabEl(tab, strip) {
    const id = tab.id;
    const el = document.createElement('div');
    el.className = 'tab-item';
    el.dataset.tabId = id;
    el.setAttribute('role', 'listitem');
    el.addEventListener('contextmenu', () => {
      contextMenuTargetTabId = id;
    });
    el.addEventListener('pointerdown', (e) => onTabPointerDown(e, el, id, strip));
    el.addEventListener('dblclick', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tab-close, .tab-conflict-mark')) return;
      const targetTab = getTab(id);
      if (targetTab) {
        saveTabNow(targetTab, true);
      }
    });

    const selectEl = document.createElement('button');
    selectEl.type = 'button';
    selectEl.className = 'tab-select';
    selectEl.setAttribute('tabindex', '-1');

    const titleEl = document.createElement('span');
    titleEl.className = 'tab-title';
    selectEl.appendChild(titleEl);
    el.appendChild(selectEl);

    const closeEl = document.createElement('button');
    closeEl.type = 'button';
    closeEl.className = 'tab-close';
    closeEl.textContent = '×';
    closeEl.title = t('closeTabTitle');
    closeEl.setAttribute('data-i18n-title', 'closeTabTitle'); // applyLanguage() retitles it when the UI language changes
    closeEl.onclick = (e) => {
      const viaKeyboard = !!(e && e.detail === 0);
      const at = tabs.findIndex((x) => x.id === id);
      Promise.resolve(closeTab(id, e)).then(() => {
        if (!viaKeyboard || tabs.some((x) => x.id === id)) return;
        const now = document.activeElement;
        if (now && now !== document.body) return;
        const left = tabs.map((x) => x.id);
        const next = left.length ? strip.els.get(left[Math.min(Math.max(0, at), left.length - 1)]) : null;
        if (next) focusTabItem(next);
      });
    };
    el.appendChild(closeEl);

    tabViews.set(el, { selectEl, titleEl, closeEl, dotEl: null, warnEl: null, title: undefined, tip: undefined, warnTitle: '', tabindex: '-1', d: -1 });
    return el;
  }

  // Brings the strips to the state of tabs[]: the left one always, the right one while it is shown. Returns nothing; does not touch the
  // title in the header, the autosave item or the overflow module (renderTabs does).
  function drawTabs() {
    const view = syncStripMode();
    tabStrips.forEach((strip) => {
      if (!strip.listEl || (strip.side === 'right' && !view.right)) return;
      drawStrip(strip);
    });
  }

  function drawStrip(strip) {
    const { listEl, els } = strip;
    if (strip.side === 'right' && isSplitMode && secondaryViewMode === 'agent') {
      els.clear();
      const ctrl = ensureAgentController();
      if (ctrl) ctrl.renderRightTabs(listEl);
      return;
    }
    const selectedId = strip.selected();
    const effectiveId = (strip.side === 'left' && document.body.classList.contains('tabs-top') && isSplitMode && secondaryViewMode === 'editor' && activePane === 'secondary')
      ? secondaryTabId
      : selectedId;
    const selectedIndex = tabs.findIndex((x) => x.id === effectiveId);
    // A tab with the keyboard focus keeps it when the list had to change shape (a tab closed or moved): the element is the same, but
    // taking it out of the list and putting it back drops the focus.
    const focused = document.activeElement;
    const focusedId = focused ? tabIdOfNode(focused, strip) : null;
    const focusedClose = !!(focusedId !== null && focused && focused.closest && focused.closest('.tab-close'));
    let structural = false;
    if (window.TabStrip) {
      structural = window.TabStrip.reconcile(listEl, tabs, els, {
        keyOf: (x) => x.id,
        make: (x) => makeTabEl(x, strip),
        update: (el, x, i) => updateTabEl(el, x, i, selectedIndex)
      }).structural;
    } else {
      // a page without js/tab_strip.js still draws its tabs: the same elements, put back one by one
      const keep = new Set();
      listEl.innerHTML = '';
      tabs.forEach((x, i) => {
        let el = els.get(x.id);
        if (!el) { el = makeTabEl(x, strip); els.set(x.id, el); }
        keep.add(x.id);
        updateTabEl(el, x, i, selectedIndex);
        listEl.appendChild(el);
      });
      Array.from(els.keys()).forEach((id) => { if (!keep.has(id)) els.delete(id); });
      structural = true;
    }
    if (structural && focusedId !== null) {
      const el = els.get(focusedId);
      const v = el ? tabViews.get(el) : null;
      const target = focusedClose ? (v && v.closeEl) : ((v && v.selectEl) || el);
      if (target && document.activeElement !== target && (!document.activeElement || document.activeElement === document.body)) target.focus({ preventScroll: true });
    }
  }

  // The note's own tab, brought up to date in every strip that has one: the dot of a note that has just turned unsaved, its name while the
  // first line is being typed. One element per strip is written, and only the first time something changes.
  function patchTabItem(tabId) {
    const tab = getTab(tabId);
    if (!tab) return;
    tabStrips.forEach((strip) => {
      const el = strip.els.get(tabId);
      if (!el) return;
      const selectedId = strip.selected();
      updateTabEl(el, tab, tabs.indexOf(tab), tabs.findIndex((x) => x.id === selectedId));
    });
  }

  // The name of a note that is shown in the right page's title (above its text), kept in step with the note's tab: one place for every site
  // that renames or saves a note. With `withPath` the tooltip (the file) is brought up to date too.
  function syncSecondaryTitle(tab, withPath) {
    if (secondaryViewMode === 'agent') return;
    if (!tab || !isSplitMode || secondaryTabId !== tab.id || !secondaryPaneTitle) return;
    secondaryPaneTitle.textContent = tab.title || t('untitled');
    if (withPath) secondaryPaneTitle.title = tab.path || tab.title || '';
  }

  // Reordering by dragging a tab (the pointer events of WebView2 are reliable where HTML5 drag and drop is not): a press that moves 4px
  // is a drag, a press that does not is a click. The strip is a column, so it is the pointer's height that picks the place. The order is
  // the notes' order, so both strips show the move. A drag is let go of (nothing moves) by Esc, by the pointer leaving the strip by more
  // than DRAG_LEAVE_PX, or by the system taking the pointer away (pointercancel); a press that did not become a drag is a click.
  const DRAG_LEAVE_PX = 56;
  function onTabPointerDown(e, tabEl, tabId, strip) {
    // Only primary mouse button and not clicking on the close button
    if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('.tab-close'))) return;
    if (e.target && e.target.closest && e.target.closest('.tab-conflict-mark')) {
      e.preventDefault();
      e.stopPropagation();
      const tab = getTab(tabId);
      if (tab) {
        saveTab(tab, false);
      }
      return;
    }
    strip = strip || tabStrips[0];

    const startX = e.clientX;
    const startY = e.clientY;
    let isDragging = false;
    let drop = null; // { id, after } where the dragged tab would land

    const clearMarks = () => {
      tabStrips.forEach((st) => st.els.forEach((el) => el.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom', 'drag-over-left', 'drag-over-right')));
    };

    // Is the pointer well away from this strip (its box, as wide as it is now, and a margin)? Then the drop is off.
    const farFromStrip = (ev) => {
      const box = strip.root && strip.root.getBoundingClientRect ? strip.root.getBoundingClientRect() : null;
      if (!box || !(box.width > 0)) return false;
      return ev.clientX < box.left - DRAG_LEAVE_PX || ev.clientX > box.right + DRAG_LEAVE_PX || ev.clientY < box.top - DRAG_LEAVE_PX || ev.clientY > box.bottom + DRAG_LEAVE_PX;
    };

    const onPointerMove = (moveEv) => {
      if (!isDragging) {
        if (Math.abs(moveEv.clientX - startX) > 4 || Math.abs(moveEv.clientY - startY) > 4) {
          isDragging = true;
          try {
            tabEl.setPointerCapture(e.pointerId);
          } catch (_) {}
          tabEl.classList.add('dragging');
        } else {
          return;
        }
      }
      const horiz = strip.side === 'left' && document.body.classList.contains('tabs-top');
      const rects = tabs.map((x) => {
        const el = strip.els.get(x.id);
        const r = el ? el.getBoundingClientRect() : (horiz ? { left: 0, right: 0 } : { top: 0, bottom: 0 });
        return horiz ? { id: x.id, left: r.left, right: r.right } : { id: x.id, top: r.top, bottom: r.bottom };
      });
      const next = window.TabStrip && !farFromStrip(moveEv)
        ? window.TabStrip.dropTarget(rects, horiz ? moveEv.clientX : moveEv.clientY, tabId)
        : null;
      if (next && drop && next.id === drop.id && next.after === drop.after) return;
      if (!next && !drop) return;
      strip.els.forEach((el) => el.classList.remove('drag-over-top', 'drag-over-bottom', 'drag-over-left', 'drag-over-right'));
      drop = next;
      const targetEl = drop ? strip.els.get(drop.id) : null;
      if (targetEl) {
        targetEl.classList.add(horiz ? (drop.after ? 'drag-over-right' : 'drag-over-left') : (drop.after ? 'drag-over-bottom' : 'drag-over-top'));
      }
    };

    const finish = (apply) => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onDragKey, true);
      try {
        if (tabEl.hasPointerCapture(e.pointerId)) tabEl.releasePointerCapture(e.pointerId);
      } catch (_) {}

      if (isDragging) {
        clearMarks();
        const order = apply && drop && window.TabStrip ? window.TabStrip.reorder(tabs.map((x) => x.id), tabId, drop.id, drop.after) : null;
        if (order) {
          const byId = new Map(tabs.map((x) => [x.id, x]));
          tabs.splice(0, tabs.length, ...order.map((id) => byId.get(id)));
          renderTabs();
          saveSessionDebounced();
        }
        // The press gave the dragged tab the focus, and a strip with the focus in it stays open: the note has it back, as after a click.
        const held = document.activeElement;
        if (held && tabStrips.some((st) => tabIdOfNode(held, st) !== null)) {
          const ed = getActiveEditor();
          if (ed && typeof ed.focus === 'function') ed.focus();
        }
      } else if (apply) {
        // Normal click without drag threshold
        handleTabClick(tabId, e.altKey, strip.pane);
      }
    };
    const onPointerUp = () => finish(true);
    const onPointerCancel = () => finish(false);
    // Esc while dragging lets the tab go where it was; it does not reach the editor behind it.
    const onDragKey = (ev) => {
      if (ev.key !== 'Escape' || !isDragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onDragKey, true);
  }

  // The id of the tab a node of a strip belongs to (the tab itself, or something inside it), or null.
  function tabIdOfNode(node, strip) {
    const els = (strip || tabStrips[0]).els;
    for (let n = node; n; n = n.parentElement) {
      if (n.dataset && n.dataset.tabId !== undefined && els.get(n.dataset.tabId) === n) return n.dataset.tabId;
    }
    return null;
  }

  // The keyboard in a strip (one handler per list; the focus moves with the arrow keys and nothing is chosen until Enter, because
  // choosing a note is not free). Esc is the page's: it takes the focus back to the note (chrome_overlay.js leaveBar). Enter chooses for
  // the page this strip belongs to.
  tabStrips.forEach((strip) => {
    if (!strip.listEl) return;
    strip.listEl.addEventListener('keydown', (e) => {
      const id = tabIdOfNode(e.target, strip);
      if (id === null || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.target && e.target.closest && e.target.closest('.tab-close')) return;
        e.preventDefault();
        handleTabClick(id, e.altKey, strip.pane);
        return;
      }
      if (e.altKey) return;
      const ids = tabs.map((x) => x.id);
      if (e.key === 'Delete') {
        e.preventDefault();
        const at = ids.indexOf(id);
        // A tab that was not the open note leaves the keyboard with nothing to stand on: the one that took its place gets the focus
        // (closing the open note gives the focus to the note, as every close does).
        Promise.resolve(closeTab(id)).then(() => {
          const now = document.activeElement;
          if (now && now !== document.body) return;
          const left = tabs.map((x) => x.id);
          const next = left.length ? strip.els.get(left[Math.min(at, left.length - 1)]) : null;
          if (next) focusTabItem(next);
        });
        return;
      }
      const to = window.TabStrip ? window.TabStrip.keyMove(e.key, ids.indexOf(id), ids.length) : -1;
      if (to >= 0) {
        e.preventDefault();
        const el = strip.els.get(ids[to]);
        if (el) focusTabItem(el);
      }
    });
  });

  function renderTabs() {
    drawTabs();
    updateHeaderTitle();
    renderAutosaveStatus(); // "failed" follows the tabs: a note's save failing, working, or the note being closed
    if (!bootInitializing) notifyTabOverflow();
  }

  // Number of "\n" in text.substring(0, end) (the whole text when end is omitted). indexOf scans
  // natively: ~3.5x faster than a charCodeAt loop on a 3 MB note (1.1 ms vs 3.8 ms).
  function countNewlines(text, end) {
    const limit = end === undefined ? text.length : Math.min(end, text.length);
    let count = 0;
    for (let i = text.indexOf('\n'); i !== -1 && i < limit; i = text.indexOf('\n', i + 1)) count++;
    return count;
  }

  // Line-number gutter. The numbers are always 1..N, so adding or removing lines anywhere in the
  // note only changes the tail of the column. They are kept as blocks of GUTTER_BLOCK_LINES lines
  // ("1\n2\n...\n" in one <div> each) so that a change lays out one block instead of the whole
  // column: at 80,000 lines one text node cost ~200 ms per Enter, the blocks cost ~1 ms.
  const GUTTER_BLOCK_LINES = 1000;
  const lineGutters = new WeakMap(); // gutter element -> { blocks: [<div>], lines: rendered line count }

  // Virtualized line gutter: renders only visible + overscan line numbers from VirtualEditor's
  // unified viewport window inside a single fixed-height viewport container translated with translate3d.
  function renderVirtualLineGutter(el, vp) {
    if (!el || !vp) return false;
    let gutter = lineGutters.get(el);
    if (!gutter || !gutter.virtual) {
      const vpEl = document.createElement('div');
      vpEl.className = 'syki-gutter-viewport';
      const textNode = document.createTextNode('');
      vpEl.appendChild(textNode);
      const existingAccent = el.querySelector ? el.querySelector('.result-accent') : null;
      el.textContent = '';
      el.appendChild(vpEl);
      if (existingAccent) el.appendChild(existingAccent);
      if (el.scrollTop) el.scrollTop = 0;
      gutter = {
        virtual: true,
        viewportEl: vpEl,
        textNode: textNode,
        blocks: [vpEl],
        lines: 0,
        wrapped: false,
        texts: [],
        digits: 0,
        lastRows: null,
        rowsRevision: -1,
        firstLine: -1,
        lastLine: -1,
        lastY: NaN
      };
      lineGutters.set(el, gutter);
    }

    let changed = false;
    const lines = Math.max(1, vp.lineCount || 1);
    const digits = String(lines).length;
    if (el.style && gutter.digits !== digits) {
      gutter.digits = digits;
      el.style.minWidth = digits > 4 ? `calc(13px + ${digits}ch)` : '';
      if (el.id === 'line-numbers' && typeof noteHeaderGutterDigits === 'function') noteHeaderGutterDigits(digits);
      changed = true;
    }

    const firstLine = vp.firstLine || 0;
    const lastLine = Math.max(firstLine, Math.min(lines - 1, vp.lastLine || 0));
    const rows = vp.rows || null;
    const rowsRevision = vp.rowsRevision || 0;
    if (
      gutter.firstLine !== firstLine ||
      gutter.lastLine !== lastLine ||
      gutter.lines !== lines ||
      gutter.lastRows !== rows ||
      gutter.rowsRevision !== rowsRevision
    ) {
      let s = '';
      if (rows && window.LineGutter && typeof window.LineGutter.gutterBlockText === 'function') {
        s = window.LineGutter.gutterBlockText(firstLine, lastLine + 1, rows);
      } else {
        for (let n = firstLine + 1; n <= lastLine + 1; n++) s += n + '\n';
      }
      if (gutter.textNode.nodeValue !== s) {
        gutter.textNode.nodeValue = s;
        changed = true;
      }
      gutter.firstLine = firstLine;
      gutter.lastLine = lastLine;
      gutter.lines = lines;
      gutter.wrapped = !!rows;
      gutter.lastRows = rows;
      gutter.rowsRevision = rowsRevision;
    }

    const gutterY = (vp.containerY || 0) - (vp.scrollTop || 0);
    if (gutter.lastY !== gutterY) {
      gutter.viewportEl.style.transform = 'translate3d(0,' + gutterY + 'px,0)';
      gutter.lastY = gutterY;
    }

    const accentState = resultAccents.get(el);
    if (accentState && accentState.overlay) {
      const accentY = -(vp.scrollTop || 0);
      if (accentState.lastScrollY !== accentY) {
        accentState.overlay.style.transform = 'translate3d(0,' + accentY + 'px,0)';
        accentState.lastScrollY = accentY;
      }
    }

    return changed;
  }

  if (editorEl && editorEl.__sykiVirtualEditor && typeof editorEl.__sykiVirtualEditor.onViewportChange === 'function') {
    editorEl.__sykiVirtualEditor.onViewportChange((vp) => {
      cachedLineCount = vp.lineCount;
      cachedPrimaryScrollTop = vp.scrollTop || 0;
      lastSyncedPrimaryGutterScrollTop = cachedPrimaryScrollTop;
      renderVirtualLineGutter(lineNumbersEl, vp);
    });
  }
  function bindSecondaryVirtualGutter() {
    if (editorSecondary && editorSecondary.__sykiVirtualEditor && typeof editorSecondary.__sykiVirtualEditor.onViewportChange === 'function') {
      editorSecondary.__sykiVirtualEditor.onViewportChange((vp) => {
        if (!isSplitMode || secondaryViewMode !== 'editor' || !secondaryLineNumbers) return;
        cachedSecondaryLineCount = vp.lineCount;
        cachedSecondaryScrollTop = vp.scrollTop || 0;
        lastSyncedSecondaryGutterScrollTop = cachedSecondaryScrollTop;
        renderVirtualLineGutter(secondaryLineNumbers, vp);
      });
    }
  }
  bindSecondaryVirtualGutter();

  // `rows` (from LineGutter.rowsFor) is how many screen rows each logical line takes when some lines
  // wrap; the number then sits on the line's first row and the wrapped rows stay blank. Without it
  // the gutter is the plain 1..N.
  function renderLineGutter(el, lines, rows) {
    let changed = false;
    let gutter = lineGutters.get(el);
    if (!gutter) {
      gutter = { blocks: [], lines: 0, wrapped: false, texts: [], digits: 0, lastRows: null };
      lineGutters.set(el, gutter);
      el.textContent = '';
      changed = true;
    }
    // The 44px of style.css holds four digits (the last one may reach into the padding). From 10,000 lines on, the last digit of a
    // number was cut off (99999 read as 9999), so the gutter is at least as wide as its digits then: 13px is its padding and border,
    // 1ch one digit of its monospace font.
    const digits = String(lines).length;
    if (el.style && gutter.digits !== digits) {
      gutter.digits = digits;
      el.style.minWidth = digits > 4 ? `calc(13px + ${digits}ch)` : '';
      if (el.id === 'line-numbers' && typeof noteHeaderGutterDigits === 'function') noteHeaderGutterDigits(digits);
      changed = true;
    }
    if (rows) {
      if (gutter.wrapped && gutter.lines === lines && gutter.lastRows === rows) return changed;
      const prevRows = gutter.wrapped ? gutter.lastRows : null;
      const prevLines = gutter.wrapped ? gutter.lines : 0;
      const blockCount = Math.ceil(lines / GUTTER_BLOCK_LINES);
      while (gutter.blocks.length > blockCount) { el.removeChild(gutter.blocks.pop()); gutter.texts.pop(); changed = true; }
      for (let b = 0; b < blockCount; b++) {
        const from = b * GUTTER_BLOCK_LINES;
        const to = Math.min((b + 1) * GUTTER_BLOCK_LINES, lines);
        if (b < gutter.blocks.length && prevRows && Math.min((b + 1) * GUTTER_BLOCK_LINES, prevLines) === to && prevRows.length >= to) {
          let same = true;
          for (let i = from; i < to; i++) {
            if (prevRows[i] !== rows[i]) { same = false; break; }
          }
          if (same) continue;
        }
        const s = window.LineGutter.gutterBlockText(from, to, rows);
        if (b < gutter.blocks.length) {
          if (gutter.texts[b] !== s) {
            gutter.blocks[b].textContent = s;
            changed = true;
          }
        } else {
          const block = document.createElement('div');
          block.textContent = s;
          el.appendChild(block);
          gutter.blocks.push(block);
          changed = true;
        }
        gutter.texts[b] = s;
      }
      gutter.lines = lines;
      gutter.wrapped = true;
      gutter.lastRows = rows;
      return changed;
    }
    // Back to plain numbering after a wrapped layout: every block has to be rewritten.
    if (gutter.wrapped) { gutter.lines = 0; gutter.wrapped = false; gutter.texts = []; gutter.lastRows = null; }
    if (lines === gutter.lines) return changed;

    const blockCount = Math.ceil(lines / GUTTER_BLOCK_LINES);
    while (gutter.blocks.length > blockCount) { el.removeChild(gutter.blocks.pop()); changed = true; }
    // Lines 1..min(old, new) are unchanged: start at the block that holds the first changed line.
    for (let b = Math.floor(Math.min(gutter.lines, lines) / GUTTER_BLOCK_LINES); b < blockCount; b++) {
      const last = Math.min((b + 1) * GUTTER_BLOCK_LINES, lines);
      let s = '';
      for (let n = b * GUTTER_BLOCK_LINES + 1; n <= last; n++) s += n + '\n';
      if (b < gutter.blocks.length) {
        gutter.blocks[b].textContent = s;
      } else {
        const block = document.createElement('div');
        block.textContent = s;
        el.appendChild(block);
        gutter.blocks.push(block);
      }
      changed = true;
    }
    gutter.lines = lines;
    return changed;
  }

  function syncPrimaryGutterScrollNow() {
    primaryGutterScrollRaf = 0;
    if (!lineNumbersEl || !editorEl) return;
    if (editorEl.__sykiVirtualEditor) {
      const vp = editorEl.__sykiVirtualEditor.getViewportState();
      if (vp) renderVirtualLineGutter(lineNumbersEl, vp);
      return;
    }
    const target = editorEl.scrollTop || 0;
    cachedPrimaryScrollTop = target;
    if (lineNumbersEl.scrollTop !== target) {
      lineNumbersEl.scrollTop = target;
    }
    lastSyncedPrimaryGutterScrollTop = target;
  }

  function schedulePrimaryGutterScrollSync() {
    if (!lineNumbersEl || !editorEl) return;
    if (editorEl.__sykiVirtualEditor) {
      editorEl.__sykiVirtualEditor.scheduleRender();
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      if (primaryGutterScrollRaf) return;
      primaryGutterScrollRaf = requestAnimationFrame(syncPrimaryGutterScrollNow);
    } else {
      syncPrimaryGutterScrollNow();
    }
  }

  function syncSecondaryGutterScrollNow() {
    secondaryGutterScrollRaf = 0;
    if (!isSplitMode || secondaryViewMode !== 'editor' || !secondaryLineNumbers || !editorSecondary) return;
    if (editorSecondary.__sykiVirtualEditor) {
      const vp = editorSecondary.__sykiVirtualEditor.getViewportState();
      if (vp) renderVirtualLineGutter(secondaryLineNumbers, vp);
      return;
    }
    const target = editorSecondary.scrollTop || 0;
    cachedSecondaryScrollTop = target;
    if (secondaryLineNumbers.scrollTop !== target) {
      secondaryLineNumbers.scrollTop = target;
    }
    lastSyncedSecondaryGutterScrollTop = target;
  }

  function scheduleSecondaryGutterScrollSync() {
    if (!secondaryLineNumbers || !editorSecondary) return;
    if (editorSecondary.__sykiVirtualEditor) {
      editorSecondary.__sykiVirtualEditor.scheduleRender();
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      if (secondaryGutterScrollRaf) return;
      secondaryGutterScrollRaf = requestAnimationFrame(syncSecondaryGutterScrollNow);
    } else {
      syncSecondaryGutterScrollNow();
    }
  }

  function onPrimaryGutterReconcile(_editor, rows) {
    if (editorEl && editorEl.__sykiVirtualEditor) {
      editorEl.__sykiVirtualEditor.invalidateMetrics();
      updateResultAccent(lineNumbersEl, editorEl, rows);
      return;
    }
    const lines = rows ? rows.length : (countNewlines(editorEl.value) + 1);
    cachedLineCount = lines;
    const gutterChanged = renderLineGutter(lineNumbersEl, lines, rows);
    updateResultAccent(lineNumbersEl, editorEl, rows);
    if (gutterChanged || cachedPrimaryScrollTop !== lastSyncedPrimaryGutterScrollTop) {
      schedulePrimaryGutterScrollSync();
    }
  }

  // Ultra-Fast Zero-HTML Line Numbers
  function updateLineNumbers() {
    // Every place that sets the note's text itself (tab switch, replace, LLM merge...) passes through
    // here, so this is where the link underlines are told the text may have changed (a no-op unless
    // the note has links; the work happens once typing pauses).
    if (window.FileAnchor && window.FileAnchor.scheduleMarks) window.FileAnchor.scheduleMarks(editorEl);
    if (window.LineGutter && window.LineGutter.onReconcile) window.LineGutter.onReconcile(editorEl, onPrimaryGutterReconcile);
    if (editorEl && editorEl.__sykiVirtualEditor) {
      const ve = editorEl.__sykiVirtualEditor;
      cachedLineCount = ve.buffer.getLineCount();
      const vp = ve.getViewportState();
      if (vp && vp.bufferVersion === ve.buffer.version && !ve._dirty && !ve._dirtyRows) {
        renderVirtualLineGutter(lineNumbersEl, vp);
      } else {
        ve.scheduleRender();
      }
      updateResultAccent(lineNumbersEl, editorEl, (vp && vp.rows) || ve._rows || null);
      return;
    }
    const wasReset = cachedLineCount === 0;
    const ve = editorEl && editorEl.__sykiVirtualEditor;
    const cachedLayout = ve ? ve.getCachedRows() : null;
    const rows = cachedLayout ? cachedLayout.rows : lineRowsOf(editorEl);
    const unwrappedLines = (!rows && !cachedLayout && window.LineGutter && window.LineGutter.unwrappedLineCount)
      ? window.LineGutter.unwrappedLineCount(editorEl)
      : 0;
    const lines = rows
      ? rows.length
      : (cachedLayout ? cachedLayout.lineCount : (unwrappedLines > 0 ? unwrappedLines : (ve ? ve.getLineCount() : (editorEl.value ? countNewlines(editorEl.value) + 1 : 1))));
    // Plain numbering only changes with the line count; a wrapped layout also changes when a line
    // wraps differently (typing, a resize, a zoom), so it is re-checked every time.
    let gutterChanged = false;
    if (rows || lines !== cachedLineCount || isGutterWrapped(lineNumbersEl)) {
      cachedLineCount = lines;
      gutterChanged = renderLineGutter(lineNumbersEl, lines, rows);
    }
    updateResultAccent(lineNumbersEl, editorEl, rows);
    if (gutterChanged || wasReset || cachedPrimaryScrollTop !== lastSyncedPrimaryGutterScrollTop) {
      schedulePrimaryGutterScrollSync();
    }
  }

  // Screen rows per logical line, or null while nothing wraps (see line_gutter.js).
  function lineRowsOf(editor) {
    if (!editor || !editor.value) return null;
    try {
      return window.LineGutter ? window.LineGutter.rowsFor(editor) : null;
    } catch (e) {
      return null;
    }
  }

  function isGutterWrapped(el) {
    const gutter = lineGutters.get(el);
    return !!(gutter && gutter.wrapped);
  }

  // Result blocks (result_blocks.js) show in the gutter as a 3px green bar: bright on the line that opens a block, light
  // on the lines of the result, dark on the line that closes it. The bars live in one overlay element inside the gutter,
  // so they scroll with the numbers, and take their rows from the same line height (and wrapped-row counts) as the
  // numbers. A note with no block has no overlay: the whole check is one indexOf inside findResultBlocks, and an
  // overlay left from an earlier text is removed. The bars are only rewritten when a position changed.
  const resultAccents = new WeakMap(); // gutter element -> { overlay: <div> | null, sig: string }

  // The height of one screen row as the layout really stacks the rows, or NaN when that cannot be read. The layout
  // cuts a fractional line height (14px * 1.6 = 22.4px) to 1/64px per row, so rows * 22.4 drifts from the real rows
  // by about a pixel per hundred rows (the bars would sit two lines off at line 5,000). The height of the first block of
  // numbers divided by the rows in it does not drift: the numbers are laid out by the same engine as the text.
  function gutterRowPitch(el, rows) {
    if (el === lineNumbersEl && editorEl && editorEl.__sykiVirtualEditor) {
      return editorEl.__sykiVirtualEditor._lineHeight || NaN;
    }
    if (el === secondaryLineNumbers && editorSecondary && editorSecondary.__sykiVirtualEditor) {
      return editorSecondary.__sykiVirtualEditor._lineHeight || NaN;
    }
    const g = lineGutters.get(el);
    const block = g && g.blocks[0];
    if (!block || !(g.lines > 0)) return NaN;
    const n = Math.min(GUTTER_BLOCK_LINES, g.lines);
    let count = n;
    if (rows) {
      count = 0;
      for (let i = 0; i < n; i++) count += rows[i] || 1;
    }
    const h = block.getBoundingClientRect().height;
    return h > 0 ? h / count : NaN;
  }

  function updateResultAccent(el, editor, rows) {
    const RB = window.ResultBlocks;
    if (!RB || !el || !editor) return;
    let st = resultAccents.get(el);
    const ve = editor.__sykiVirtualEditor;
    if (ve && st && !st.overlay && st.lastEmptySyntaxVersion === ve._syntaxVersion) return;
    if (!ve && st && !st.overlay && st.lastEmptyText === editor.value) return;
    const text = editor.value;
    const blocks = RB.findResultBlocks(text);
    if (blocks.length === 0) {
      if (st && st.overlay) {
        if (st.overlay.parentNode === el) el.removeChild(st.overlay);
        st.overlay = null;
        st.sig = '';
      }
      if (!st) {
        st = { overlay: null, sig: '', lastEmptyText: ve ? null : text, lastEmptySyntaxVersion: ve ? ve._syntaxVersion : -1 };
        resultAccents.set(el, st);
      } else {
        st.lastEmptyText = ve ? null : text;
        st.lastEmptySyntaxVersion = ve ? ve._syntaxVersion : -1;
      }
      return;
    }
    if (st) {
      st.lastEmptyText = null;
      st.lastEmptySyntaxVersion = -1;
    }
    // A gutter that is not on screen cannot be measured; it is drawn when it comes back (every path that shows it
    // refreshes the numbers).
    if (!(el.clientWidth > 0)) return;
    let cachedPitch = st ? st.pitch : NaN;
    let cachedFontSize = st ? st.fontSize : 0;
    let cachedPadTop = st ? st.padTop : 0;
    const fontKey = `${(el.style && el.style.fontSize) || ''}|${(lineGutters.get(el) || {}).lines || 0}|${rows ? rows.length : 0}`;
    if (!st || st.fontKey !== fontKey || !(cachedPitch > 0)) {
      const cs = window.getComputedStyle(el);
      cachedFontSize = parseFloat(cs.fontSize) || 14;
      const cssLine = /px$/.test(cs.lineHeight) ? parseFloat(cs.lineHeight) : NaN;
      const measured = gutterRowPitch(el, rows);
      cachedPitch = measured > 0 ? measured : (cssLine > 0 ? cssLine : cachedFontSize * 1.6);
      cachedPadTop = parseFloat(cs.paddingTop) || 0;
      if (!st) {
        st = { overlay: null, sig: '' };
        resultAccents.set(el, st);
      }
      st.fontKey = fontKey;
      st.pitch = cachedPitch;
      st.fontSize = cachedFontSize;
      st.padTop = cachedPadTop;
    }
    const lineHeight = cachedPitch;
    const padTop = cachedPadTop;
    const bars = RB.accentBars(blocks, rows, lineHeight);
    let sig = String(padTop);
    for (let i = 0; i < bars.length; i++) sig += '|' + bars[i].kind.charAt(1) + bars[i].top + ',' + bars[i].height;
    if (st.overlay && st.sig === sig) return;
    if (!st.overlay) {
      st.overlay = document.createElement('div');
      st.overlay.className = 'result-accent';
      st.overlay.setAttribute('aria-hidden', 'true');
      el.appendChild(st.overlay);
    }
    st.overlay.style.top = padTop + 'px';
    st.overlay.textContent = '';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < bars.length; i++) {
      const bar = document.createElement('div');
      bar.className = 'result-accent-bar result-accent-' + bars[i].kind;
      bar.style.top = bars[i].top + 'px';
      bar.style.height = bars[i].height + 'px';
      frag.appendChild(bar);
    }
    st.overlay.appendChild(frag);
    st.sig = sig;
  }

  // Coalesce the full-buffer newline scan into one run per animation frame for
  // the typing paths. Call sites that must be correct synchronously (tab switch,
  // programmatic replace, scroll sync, LLM merge...) keep calling the immediate
  // updateLineNumbers() / updateSecondaryLineNumbers().
  const __perfKbTop = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.keyboard) || {};
  const LINE_NUMBERS_THROTTLE_MS = (__perfKbTop.lineNumbersThrottleMs >= 0 && __perfKbTop.lineNumbersThrottleMs <= 120)
    ? __perfKbTop.lineNumbersThrottleMs
    : 0;
  const STATUS_BAR_THROTTLE_MS = (__perfKbTop.statusBarThrottleMs >= 0 && __perfKbTop.statusBarThrottleMs <= 120)
    ? __perfKbTop.statusBarThrottleMs
    : 0;
  const IME_SYNC_DEBOUNCE_MS = (__perfKbTop.imeSyncDebounceMs >= 0 && __perfKbTop.imeSyncDebounceMs <= 100)
    ? __perfKbTop.imeSyncDebounceMs
    : 0;

  let lineNumbersScheduled = false;
  let lineNumbersTimer = null;
  function scheduleUpdateLineNumbers() {
    if (LINE_NUMBERS_THROTTLE_MS > 0) {
      if (lineNumbersTimer) return;
      lineNumbersTimer = setTimeout(() => {
        lineNumbersTimer = null;
        if (lineNumbersScheduled) return;
        lineNumbersScheduled = true;
        requestAnimationFrame(() => {
          setTimeout(() => {
            lineNumbersScheduled = false;
            updateLineNumbers();
          }, 0);
        });
      }, LINE_NUMBERS_THROTTLE_MS);
      return;
    }
    if (lineNumbersScheduled) return;
    lineNumbersScheduled = true;
    requestAnimationFrame(() => {
      setTimeout(() => {
        lineNumbersScheduled = false;
        updateLineNumbers();
      }, 0);
    });
  }

  let secondaryLineNumbersScheduled = false;
  function scheduleUpdateSecondaryLineNumbers() {
    if (secondaryLineNumbersScheduled) return;
    secondaryLineNumbersScheduled = true;
    requestAnimationFrame(() => {
      setTimeout(() => {
        secondaryLineNumbersScheduled = false;
        updateSecondaryLineNumbers();
      }, 0);
    });
  }

  let statusBarScheduled = false;
  let statusBarTimer = null;
  function scheduleUpdateStatusBar() {
    if (STATUS_BAR_THROTTLE_MS > 0) {
      if (statusBarTimer) return;
      statusBarTimer = setTimeout(() => {
        statusBarTimer = null;
        requestAnimationFrame(() => updateStatusBar());
      }, STATUS_BAR_THROTTLE_MS);
      return;
    }
    if (statusBarScheduled) return;
    statusBarScheduled = true;
    requestAnimationFrame(() => {
      statusBarScheduled = false;
      updateStatusBar();
    });
  }

  // How many characters a note has as a person counts them: an emoji is one, not its two UTF-16 units (a row of 300 emoji read
  // "605 chars"). Ln/Col stay in UTF-16 units. A note without surrogates, nearly every note, is settled by one native scan.
  function countChars(text) {
    if (!/[\uD800-\uDBFF]/.test(text)) return text.length;
    let n = text.length;
    for (let i = 0; i < text.length; i++) {
      if ((text.charCodeAt(i) & 0xFC00) === 0xD800 && (text.charCodeAt(i + 1) & 0xFC00) === 0xDC00) {
        n--;
        i++;
      }
    }
    return n;
  }

  function countNewlinesRange(text, from, to) {
    let count = 0;
    for (let i = text.indexOf('\n', from); i !== -1 && i < to; i = text.indexOf('\n', i + 1)) count++;
    return count;
  }

  let lastStatCursorStr = null;
  let lastStatCharsStr = null;
  let lastStatSelStr = null;
  let lastStatSelHidden = true;
  let lastStatEncStr = null;
  let lastLineCountText = null;
  let lastLineCountStart = 0;
  let lastLineCountVal = 0;

  function noteStatusLineEdit(nextText, editFrom) {
    if (lastLineCountText !== null && typeof editFrom === 'number' && editFrom >= lastLineCountStart) {
      lastLineCountText = nextText;
    } else {
      lastLineCountText = null;
    }
  }

  function updateStatusBar() {
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!editor) return;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const ve = editor.__sykiVirtualEditor;

    let lineNum;
    let colNum;
    let charCount;
    let selCharCount = 0;
    const selLength = Math.abs(end - start);

    if (ve) {
      const lc = ve.offsetToLineCol(start);
      lineNum = lc.line + 1;
      colNum = lc.col + 1;
      charCount = ve.getCharCount();
      if (selLength > 0) {
        selCharCount = countChars(ve.slice(Math.min(start, end), Math.max(start, end)));
      }
    } else {
      const text = editor.value;
      // Ln/Col incrementally when text is unchanged or edited strictly after lastLineCountStart.
      let nlCount;
      if (lastLineCountText === text) {
        if (start === lastLineCountStart) {
          nlCount = lastLineCountVal;
        } else if (start > lastLineCountStart) {
          nlCount = lastLineCountVal + countNewlinesRange(text, lastLineCountStart, start);
        } else {
          nlCount = lastLineCountVal - countNewlinesRange(text, start, lastLineCountStart);
        }
      } else {
        nlCount = countNewlines(text, start);
      }
      lastLineCountText = text;
      lastLineCountStart = start;
      lastLineCountVal = nlCount;
      lineNum = 1 + nlCount;
      // NB: lastIndexOf clamps a negative fromIndex to 0, so start === 0 must be
      // special-cased or a leading "\n" would report Col 0.
      const lastNewline = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
      colNum = start - lastNewline;

      if (text !== lastStatusText) {
        const prevLen = lastStatusText !== null ? lastStatusText.length : -1;
        const delta = prevLen > 0 ? text.length - prevLen : 0;
        if (
          prevLen > 0 &&
          lastStatusCharCount === prevLen &&
          delta > 0 && delta <= 64 &&
          start >= delta &&
          (delta === 1
            ? (text.charCodeAt(start - 1) & 0xF800) !== 0xD800
            : !/[\uD800-\uDFFF]/.test(text.slice(start - delta, start)))
        ) {
          lastStatusCharCount += delta;
        } else {
          lastStatusCharCount = countChars(text);
        }
        lastStatusText = text;
      }
      charCount = lastStatusCharCount;
      if (selLength > 0) {
        selCharCount = countChars(text.substring(Math.min(start, end), Math.max(start, end)));
      }
    }

    const curStr = t('lineCol', { line: lineNum, col: colNum });
    if (lastStatCursorStr !== curStr) {
      lastStatCursorStr = curStr;
      statCursor.textContent = curStr;
    }
    const charStr = t('charCount', { count: charCount });
    if (lastStatCharsStr !== charStr) {
      lastStatCharsStr = charStr;
      statChars.textContent = charStr;
    }

    if (selLength > 0) {
      const selStr = t('selectionCount', { count: selCharCount });
      if (lastStatSelStr !== selStr) {
        lastStatSelStr = selStr;
        statSelection.textContent = selStr;
      }
      if (lastStatSelHidden) {
        lastStatSelHidden = false;
        statSelection.classList.remove('hidden');
      }
    } else if (!lastStatSelHidden) {
      lastStatSelHidden = true;
      statSelection.classList.add('hidden');
    }

    if (curTab && statEncoding) {
      const enc = curTab.encoding || 'UTF-8';
      if (lastStatEncStr !== enc) {
        lastStatEncStr = enc;
        statEncoding.textContent = enc;
      }
    }
  }
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        memoryTrimTimer: { get() { return memoryTrimTimer; }, set(v) { memoryTrimTimer = v; }, enumerable: true, configurable: true },
        lastMemoryTrimScheduledAt: { get() { return lastMemoryTrimScheduledAt; }, set(v) { lastMemoryTrimScheduledAt = v; }, enumerable: true, configurable: true },
        lastStatusText: { get() { return lastStatusText; }, set(v) { lastStatusText = v; }, enumerable: true, configurable: true },
        lastStatusCharCount: { get() { return lastStatusCharCount; }, set(v) { lastStatusCharCount = v; }, enumerable: true, configurable: true },
        suppressAutoHistoryDepth: { get() { return suppressAutoHistoryDepth; }, set(v) { suppressAutoHistoryDepth = v; }, enumerable: true, configurable: true },
        isApplyingUndoRedo: { get() { return isApplyingUndoRedo; }, set(v) { isApplyingUndoRedo = v; }, enumerable: true, configurable: true },
        isMirroringEditor: { get() { return isMirroringEditor; }, set(v) { isMirroringEditor = v; }, enumerable: true, configurable: true },
        cachedPrimaryScrollTop: { get() { return cachedPrimaryScrollTop; }, set(v) { cachedPrimaryScrollTop = v; }, enumerable: true, configurable: true },
        cachedSecondaryScrollTop: { get() { return cachedSecondaryScrollTop; }, set(v) { cachedSecondaryScrollTop = v; }, enumerable: true, configurable: true },
        lastSyncedPrimaryGutterScrollTop: { get() { return lastSyncedPrimaryGutterScrollTop; }, set(v) { lastSyncedPrimaryGutterScrollTop = v; }, enumerable: true, configurable: true },
        lastSyncedSecondaryGutterScrollTop: { get() { return lastSyncedSecondaryGutterScrollTop; }, set(v) { lastSyncedSecondaryGutterScrollTop = v; }, enumerable: true, configurable: true },
        primaryGutterScrollRaf: { get() { return primaryGutterScrollRaf; }, set(v) { primaryGutterScrollRaf = v; }, enumerable: true, configurable: true },
        secondaryGutterScrollRaf: { get() { return secondaryGutterScrollRaf; }, set(v) { secondaryGutterScrollRaf = v; }, enumerable: true, configurable: true },
        editorToolsWarmScheduled: { get() { return editorToolsWarmScheduled; }, set(v) { editorToolsWarmScheduled = v; }, enumerable: true, configurable: true },
        bootInitializing: { get() { return bootInitializing; }, set(v) { bootInitializing = v; }, enumerable: true, configurable: true },
        windowRestoreVerifyTimer: { get() { return windowRestoreVerifyTimer; }, set(v) { windowRestoreVerifyTimer = v; }, enumerable: true, configurable: true },
        contextMenuTargetTabId: { get() { return contextMenuTargetTabId; }, set(v) { contextMenuTargetTabId = v; }, enumerable: true, configurable: true },
        headerTitleEl: { get() { return headerTitleEl; }, set(v) { headerTitleEl = v; }, enumerable: true, configurable: true },
        headerTitleText: { get() { return headerTitleText; }, set(v) { headerTitleText = v; }, enumerable: true, configurable: true },
        headerGutterDigits: { get() { return headerGutterDigits; }, set(v) { headerGutterDigits = v; }, enumerable: true, configurable: true },
        lineNumbersScheduled: { get() { return lineNumbersScheduled; }, set(v) { lineNumbersScheduled = v; }, enumerable: true, configurable: true },
        lineNumbersTimer: { get() { return lineNumbersTimer; }, set(v) { lineNumbersTimer = v; }, enumerable: true, configurable: true },
        secondaryLineNumbersScheduled: { get() { return secondaryLineNumbersScheduled; }, set(v) { secondaryLineNumbersScheduled = v; }, enumerable: true, configurable: true },
        statusBarScheduled: { get() { return statusBarScheduled; }, set(v) { statusBarScheduled = v; }, enumerable: true, configurable: true },
        statusBarTimer: { get() { return statusBarTimer; }, set(v) { statusBarTimer = v; }, enumerable: true, configurable: true },
        lastStatCursorStr: { get() { return lastStatCursorStr; }, set(v) { lastStatCursorStr = v; }, enumerable: true, configurable: true },
        lastStatCharsStr: { get() { return lastStatCharsStr; }, set(v) { lastStatCharsStr = v; }, enumerable: true, configurable: true },
        lastStatSelStr: { get() { return lastStatSelStr; }, set(v) { lastStatSelStr = v; }, enumerable: true, configurable: true },
        lastStatSelHidden: { get() { return lastStatSelHidden; }, set(v) { lastStatSelHidden = v; }, enumerable: true, configurable: true },
        lastStatEncStr: { get() { return lastStatEncStr; }, set(v) { lastStatEncStr = v; }, enumerable: true, configurable: true },
        lastLineCountText: { get() { return lastLineCountText; }, set(v) { lastLineCountText = v; }, enumerable: true, configurable: true },
        lastLineCountStart: { get() { return lastLineCountStart; }, set(v) { lastLineCountStart = v; }, enumerable: true, configurable: true },
        lastLineCountVal: { get() { return lastLineCountVal; }, set(v) { lastLineCountVal = v; }, enumerable: true, configurable: true },
        isVoiceRecordingNow: { get() { return isVoiceRecordingNow; }, enumerable: true, configurable: true },
        scheduleMemoryTrim: { get() { return scheduleMemoryTrim; }, enumerable: true, configurable: true },
        triggerMemoryTrimNow: { get() { return triggerMemoryTrimNow; }, enumerable: true, configurable: true },
        tabUndoHistory: { get() { return tabUndoHistory; }, enumerable: true, configurable: true },
        pendingBeforeInput: { get() { return pendingBeforeInput; }, enumerable: true, configurable: true },
        pendingCompositionSnap: { get() { return pendingCompositionSnap; }, enumerable: true, configurable: true },
        getCachedScrollTop: { get() { return getCachedScrollTop; }, enumerable: true, configurable: true },
        syncTabContent: { get() { return syncTabContent; }, enumerable: true, configurable: true },
        captureBeforeInputHint: { get() { return captureBeforeInputHint; }, enumerable: true, configurable: true },
        recordAutoHistory: { get() { return recordAutoHistory; }, enumerable: true, configurable: true },
        recordAtomicTabEdit: { get() { return recordAtomicTabEdit; }, enumerable: true, configurable: true },
        applyTabUndoRedo: { get() { return applyTabUndoRedo; }, enumerable: true, configurable: true },
        handleUndoRedoKeydown: { get() { return handleUndoRedoKeydown; }, enumerable: true, configurable: true },
        mutateEditorRange: { get() { return mutateEditorRange; }, enumerable: true, configurable: true },
        execInsertTextExact: { get() { return execInsertTextExact; }, enumerable: true, configurable: true },
        insertTextWithUndo: { get() { return insertTextWithUndo; }, enumerable: true, configurable: true },
        replaceRangeWithUndo: { get() { return replaceRangeWithUndo; }, enumerable: true, configurable: true },
        restoreEditorUserContext: { get() { return restoreEditorUserContext; }, enumerable: true, configurable: true },
        flashGhostDiff: { get() { return flashGhostDiff; }, enumerable: true, configurable: true },
        anchorGap: { get() { return anchorGap; }, enumerable: true, configurable: true },
        endOfNoteInsertion: { get() { return endOfNoteInsertion; }, enumerable: true, configurable: true },
        replaceAnchorWithUndo: { get() { return replaceAnchorWithUndo; }, enumerable: true, configurable: true },
        uniqueAnchorLabel: { get() { return uniqueAnchorLabel; }, enumerable: true, configurable: true },
        holdsWaitingAnchor: { get() { return holdsWaitingAnchor; }, enumerable: true, configurable: true },
        persistedContent: { get() { return persistedContent; }, enumerable: true, configurable: true },
        applyAnchorReplacement: { get() { return applyAnchorReplacement; }, enumerable: true, configurable: true },
        executeMoveLine: { get() { return executeMoveLine; }, enumerable: true, configurable: true },
        executeDuplicateLine: { get() { return executeDuplicateLine; }, enumerable: true, configurable: true },
        executeDeleteLine: { get() { return executeDeleteLine; }, enumerable: true, configurable: true },
        executeInsertLine: { get() { return executeInsertLine; }, enumerable: true, configurable: true },
        RESULT_ACTIONS: { get() { return RESULT_ACTIONS; }, enumerable: true, configurable: true },
        replaceEditorRange: { get() { return replaceEditorRange; }, enumerable: true, configurable: true },
        runResultAction: { get() { return runResultAction; }, enumerable: true, configurable: true },
        resultBlockPaletteCommands: { get() { return resultBlockPaletteCommands; }, enumerable: true, configurable: true },
        executeToggleComment: { get() { return executeToggleComment; }, enumerable: true, configurable: true },
        MARKDOWN_FORMAT_ACTIONS: { get() { return MARKDOWN_FORMAT_ACTIONS; }, enumerable: true, configurable: true },
        warmEditorToolsLazily: { get() { return warmEditorToolsLazily; }, enumerable: true, configurable: true },
        applyMarkdownEditResult: { get() { return applyMarkdownEditResult; }, enumerable: true, configurable: true },
        executeMarkdownFormat: { get() { return executeMarkdownFormat; }, enumerable: true, configurable: true },
        markdownFormatPaletteCommands: { get() { return markdownFormatPaletteCommands; }, enumerable: true, configurable: true },
        getFormattedDateTime: { get() { return getFormattedDateTime; }, enumerable: true, configurable: true },
        deriveTitleFromContent: { get() { return deriveTitleFromContent; }, enumerable: true, configurable: true },
        createTab: { get() { return createTab; }, enumerable: true, configurable: true },
        showTab: { get() { return showTab; }, enumerable: true, configurable: true },
        updatePaneFocusClasses: { get() { return updatePaneFocusClasses; }, enumerable: true, configurable: true },
        selectTab: { get() { return selectTab; }, enumerable: true, configurable: true },
        selectSecondaryTab: { get() { return selectSecondaryTab; }, enumerable: true, configurable: true },
        handleTabClick: { get() { return handleTabClick; }, enumerable: true, configurable: true },
        askToSaveBeforeClosing: { get() { return askToSaveBeforeClosing; }, enumerable: true, configurable: true },
        isEmptyDefaultScratchTab: { get() { return isEmptyDefaultScratchTab; }, enumerable: true, configurable: true },
        trackRecentFile: { get() { return trackRecentFile; }, enumerable: true, configurable: true },
        dropRecentFileByPath: { get() { return dropRecentFileByPath; }, enumerable: true, configurable: true },
        applyRestoredCursorPos: { get() { return applyRestoredCursorPos; }, enumerable: true, configurable: true },
        restoreFileTabFromDisk: { get() { return restoreFileTabFromDisk; }, enumerable: true, configurable: true },
        openRecentFileEntry: { get() { return openRecentFileEntry; }, enumerable: true, configurable: true },
        reopenClosedTab: { get() { return reopenClosedTab; }, enumerable: true, configurable: true },
        closeTab: { get() { return closeTab; }, enumerable: true, configurable: true },
        settleRequestsOfClosedTab: { get() { return settleRequestsOfClosedTab; }, enumerable: true, configurable: true },
        recordClosedTabHistoryAndRecent: { get() { return recordClosedTabHistoryAndRecent; }, enumerable: true, configurable: true },
        cleanupClosedTabResources: { get() { return cleanupClosedTabResources; }, enumerable: true, configurable: true },
        removeTab: { get() { return removeTab; }, enumerable: true, configurable: true },
        closeTabsBatch: { get() { return closeTabsBatch; }, enumerable: true, configurable: true },
        getTab: { get() { return getTab; }, enumerable: true, configurable: true },
        getActiveEditor: { get() { return getActiveEditor; }, enumerable: true, configurable: true },
        getActiveTab: { get() { return getActiveTab; }, enumerable: true, configurable: true },
        getActivePaneTarget: { get() { return getActivePaneTarget; }, enumerable: true, configurable: true },
        paneForSelect: { get() { return paneForSelect; }, enumerable: true, configurable: true },
        focusedTabId: { get() { return focusedTabId; }, enumerable: true, configurable: true },
        stripListAnchor: { get() { return stripListAnchor; }, enumerable: true, configurable: true },
        getTabOverflow: { get() { return getTabOverflow; }, enumerable: true, configurable: true },
        notifyTabOverflow: { get() { return notifyTabOverflow; }, enumerable: true, configurable: true },
        updateHeaderTitle: { get() { return updateHeaderTitle; }, enumerable: true, configurable: true },
        noteHeaderGutterDigits: { get() { return noteHeaderGutterDigits; }, enumerable: true, configurable: true },
        syncStripMode: { get() { return syncStripMode; }, enumerable: true, configurable: true },
        measureStripGap: { get() { return measureStripGap; }, enumerable: true, configurable: true },
        setStyleVar: { get() { return setStyleVar; }, enumerable: true, configurable: true },
        detachNode: { get() { return detachNode; }, enumerable: true, configurable: true },
        setTabFlag: { get() { return setTabFlag; }, enumerable: true, configurable: true },
        isSecondaryOpenTab: { get() { return isSecondaryOpenTab; }, enumerable: true, configurable: true },
        updateTabEl: { get() { return updateTabEl; }, enumerable: true, configurable: true },
        focusTabItem: { get() { return focusTabItem; }, enumerable: true, configurable: true },
        makeTabEl: { get() { return makeTabEl; }, enumerable: true, configurable: true },
        drawTabs: { get() { return drawTabs; }, enumerable: true, configurable: true },
        drawStrip: { get() { return drawStrip; }, enumerable: true, configurable: true },
        patchTabItem: { get() { return patchTabItem; }, enumerable: true, configurable: true },
        syncSecondaryTitle: { get() { return syncSecondaryTitle; }, enumerable: true, configurable: true },
        DRAG_LEAVE_PX: { get() { return DRAG_LEAVE_PX; }, enumerable: true, configurable: true },
        onTabPointerDown: { get() { return onTabPointerDown; }, enumerable: true, configurable: true },
        tabIdOfNode: { get() { return tabIdOfNode; }, enumerable: true, configurable: true },
        renderTabs: { get() { return renderTabs; }, enumerable: true, configurable: true },
        countNewlines: { get() { return countNewlines; }, enumerable: true, configurable: true },
        GUTTER_BLOCK_LINES: { get() { return GUTTER_BLOCK_LINES; }, enumerable: true, configurable: true },
        lineGutters: { get() { return lineGutters; }, enumerable: true, configurable: true },
        renderVirtualLineGutter: { get() { return renderVirtualLineGutter; }, enumerable: true, configurable: true },
        bindSecondaryVirtualGutter: { get() { return bindSecondaryVirtualGutter; }, enumerable: true, configurable: true },
        renderLineGutter: { get() { return renderLineGutter; }, enumerable: true, configurable: true },
        syncPrimaryGutterScrollNow: { get() { return syncPrimaryGutterScrollNow; }, enumerable: true, configurable: true },
        schedulePrimaryGutterScrollSync: { get() { return schedulePrimaryGutterScrollSync; }, enumerable: true, configurable: true },
        syncSecondaryGutterScrollNow: { get() { return syncSecondaryGutterScrollNow; }, enumerable: true, configurable: true },
        scheduleSecondaryGutterScrollSync: { get() { return scheduleSecondaryGutterScrollSync; }, enumerable: true, configurable: true },
        onPrimaryGutterReconcile: { get() { return onPrimaryGutterReconcile; }, enumerable: true, configurable: true },
        updateLineNumbers: { get() { return updateLineNumbers; }, enumerable: true, configurable: true },
        lineRowsOf: { get() { return lineRowsOf; }, enumerable: true, configurable: true },
        isGutterWrapped: { get() { return isGutterWrapped; }, enumerable: true, configurable: true },
        resultAccents: { get() { return resultAccents; }, enumerable: true, configurable: true },
        gutterRowPitch: { get() { return gutterRowPitch; }, enumerable: true, configurable: true },
        updateResultAccent: { get() { return updateResultAccent; }, enumerable: true, configurable: true },
        __perfKbTop: { get() { return __perfKbTop; }, enumerable: true, configurable: true },
        LINE_NUMBERS_THROTTLE_MS: { get() { return LINE_NUMBERS_THROTTLE_MS; }, enumerable: true, configurable: true },
        STATUS_BAR_THROTTLE_MS: { get() { return STATUS_BAR_THROTTLE_MS; }, enumerable: true, configurable: true },
        IME_SYNC_DEBOUNCE_MS: { get() { return IME_SYNC_DEBOUNCE_MS; }, enumerable: true, configurable: true },
        scheduleUpdateLineNumbers: { get() { return scheduleUpdateLineNumbers; }, enumerable: true, configurable: true },
        scheduleUpdateSecondaryLineNumbers: { get() { return scheduleUpdateSecondaryLineNumbers; }, enumerable: true, configurable: true },
        scheduleUpdateStatusBar: { get() { return scheduleUpdateStatusBar; }, enumerable: true, configurable: true },
        countChars: { get() { return countChars; }, enumerable: true, configurable: true },
        countNewlinesRange: { get() { return countNewlinesRange; }, enumerable: true, configurable: true },
        noteStatusLineEdit: { get() { return noteStatusLineEdit; }, enumerable: true, configurable: true },
        updateStatusBar: { get() { return updateStatusBar; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
