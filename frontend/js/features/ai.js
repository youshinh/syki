// syki feature module: ai
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.ai = function init_ai(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
  // --- Zenkaku / Hankaku Guards & Code Block IME Mode Steering ---
  let lastInCodeBlock = false;
  let imeSyncTimer = null;
  function syncCodeBlockIMEModeNow(editor) {
    if (!config.general || config.general.imeGuardian === false) return;
    if (!window.backend || !window.backend.setIMEMode) return;
    if (platformCapabilities.nativeImeSwitch === false) return;
    const ed = editor || getActiveEditor();
    if (!ed) return;
    const guardian = getImeGuardian();
    if (!guardian || !guardian.isInsideCodeBlock) return;
    const ve = ed.__sykiVirtualEditor || null;
    let inCode;
    if (ve && ve.buffer) {
      inCode = guardian.isInsideCodeBlock(ve.buffer, ed.selectionStart);
    } else {
      // Fast path: 0ns bailout if no backticks exist in text
      const val = ed.value;
      if (val.indexOf('`') === -1) {
        if (lastInCodeBlock) lastInCodeBlock = false;
        return;
      }
      inCode = guardian.isInsideCodeBlock(val, ed.selectionStart);
    }
    if (inCode && !lastInCodeBlock) {
      lastInCodeBlock = true;
      try {
        window.backend.setIMEMode(false);
      } catch (_) {}
    } else if (!inCode && lastInCodeBlock) {
      lastInCodeBlock = false;
    }
  }
  function syncCodeBlockIMEMode(editor) {
    if (!config.general || config.general.imeGuardian === false) return;
    if (!window.backend || !window.backend.setIMEMode) return;
    if (platformCapabilities.nativeImeSwitch === false) return;
    if (IME_SYNC_DEBOUNCE_MS <= 0) {
      syncCodeBlockIMEModeNow(editor);
      return;
    }
    if (imeSyncTimer) clearTimeout(imeSyncTimer);
    imeSyncTimer = setTimeout(() => {
      imeSyncTimer = null;
      syncCodeBlockIMEModeNow(editor);
    }, IME_SYNC_DEBOUNCE_MS);
  }

  function handleZenkakuGuardOnCompositionEnd(editor, committedData) {
    if (!config.general || config.general.imeGuardian === false) return;
    const ed = editor || getActiveEditor();
    if (!ed) return;
    const pos = ed.selectionStart;
    if (pos <= 0 || ed.selectionEnd !== pos) return;

    const val = ed.value;
    const guardian = getImeGuardian();

    // 1. Inside Code: surgically normalize only the newly committed snippet or the character at cursor
    if (guardian && guardian.isInsideCode && guardian.isInsideCode(val, pos)) {
      const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
      const linePrefix = val.substring(lineStart, pos);
      if (/^[ \t]*('{3}|"{3}|@{3}|｀{3})[ \t]*$/.test(linePrefix)) {
        const indent = linePrefix.match(/^[ \t]*/)[0];
        replaceRangeWithUndo(ed, lineStart, pos, indent + '```');
        ed.setSelectionRange(lineStart + indent.length + 3, lineStart + indent.length + 3);
        onEditorInput(ed);
        return true;
      }
      if (typeof normalizeZenkakuCode === 'function') {
        const inCodeBlock = !!(guardian.isInsideCodeBlock && guardian.isInsideCodeBlock(val, pos));
        const lexicalOpts = { allowBacktickQuote: inCodeBlock };
        const lexicalPrefixFor = (beforeStr) => {
          if (inCodeBlock) return beforeStr;
          const bt = beforeStr.lastIndexOf('`');
          return bt >= 0 ? beforeStr.slice(bt + 1) : beforeStr;
        };
        const committed = committedData || '';
        const len = committed.length;
        if (len > 0 && pos >= len && val.substring(pos - len, pos) === committed) {
          const beforeCommit = lexicalPrefixFor(val.substring(lineStart, pos - len));
          if (typeof shouldSkipCodeZenkakuNormalization === 'function' &&
              shouldSkipCodeZenkakuNormalization(beforeCommit, committed, lexicalOpts)) {
            return false;
          }
          const norm = normalizeZenkakuCode(committed);
          if (norm !== committed) {
            replaceRangeWithUndo(ed, pos - len, pos, norm);
            ed.setSelectionRange(pos - len + norm.length, pos - len + norm.length);
            onEditorInput(ed);
            return true;
          }
        } else if (pos >= 1) {
          const char = val.charAt(pos - 1);
          const beforeChar = lexicalPrefixFor(val.substring(lineStart, pos - 1));
          if (typeof shouldSkipCodeZenkakuNormalization === 'function' &&
              shouldSkipCodeZenkakuNormalization(beforeChar, char, lexicalOpts)) {
            return false;
          }
          const norm = normalizeZenkakuCode(char);
          if (norm !== char) {
            replaceRangeWithUndo(ed, pos - 1, pos, norm);
            ed.setSelectionRange(pos, pos);
            onEditorInput(ed);
            return true;
          }
        }
      }
      return false;
    }

    // 2. Outside Code:
    // 2a. Inline backtick: ｀ right before caret becomes `
    if (pos >= 1 && val.charAt(pos - 1) === '｀') {
      replaceRangeWithUndo(ed, pos - 1, pos, '`');
      ed.setSelectionRange(pos, pos);
      onEditorInput(ed);
      return true;
    }

    // 2b. Line-Start Markdown triggers (headings, lists, blockquotes, code fences)
    const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
    const linePrefix = val.substring(lineStart, pos);
    if (typeof normalizeZenkakuMarkdownPrefix === 'function') {
      const normPrefix = normalizeZenkakuMarkdownPrefix(linePrefix);
      if (normPrefix !== linePrefix) {
        replaceRangeWithUndo(ed, lineStart, pos, normPrefix);
        ed.setSelectionRange(lineStart + normPrefix.length, lineStart + normPrefix.length);
        onEditorInput(ed);
        return true;
      }
    }
    return false;
  }

  function offerEnglishRetype(committed) {
    const log = getImeKeyLog();
    if (!log) return;
    const keys = log.valid ? log.text : '';
    resetImeKeyLog(log);
    if (!keys || !committed || !imeReverseWanted() || isPreviewMode) return;
    const english = typeof englishRetypeCandidate === 'function' ? englishRetypeCandidate(keys, committed) : null;
    if (!english) return;
    const end = editorEl.selectionStart;
    const start = end - committed.length;
    if (editorEl.selectionEnd !== end || start < 0 || editorEl.value.substring(start, end) !== committed) return;
    currentAutocompleteReqId = '';
    pendingAutocomplete = null;
    activeImeSuggestion = { reverse: true, startPos: start, endPos: end, committed: committed, english: english };
    renderGhostText(editorEl.value.substring(0, end), ` [Tab: ${english}]`);
  }

  function acceptImeSuggestion() {
    if (!activeImeSuggestion) return false;
    const currentCursor = editorEl.selectionStart;
    if (currentCursor !== activeImeSuggestion.endPos) {
      activeImeSuggestion = null;
      clearGhostText();
      return false;
    }

    if (activeImeSuggestion.reverse) {
      // English typed with the IME on: put the English where the kana is, and leave the IME in direct input
      const { startPos, endPos, english } = activeImeSuggestion;
      activeImeSuggestion = null;
      clearGhostText();
      editorEl.setSelectionRange(startPos, endPos);
      insertTextWithUndo(english);
      if (window.backend && window.backend.setIMEMode) {
        try { window.backend.setIMEMode(false); } catch (_) {}
      }
      onEditorInput();
      return true;
    }

    const { startPos, endPos, hiragana, word } = activeImeSuggestion;
    activeImeSuggestion = null;
    clearGhostText();

    if (imeRetypeAvailable() && /^[a-zA-Z]{1,32}$/.test(word || '')) {
      startImeRetype(startPos, endPos, word.toLowerCase(), hiragana);
      return true;
    }

    editorEl.setSelectionRange(startPos, endPos);
    insertTextWithUndo(hiragana);

    // Synchronize OS IME to Japanese (Windows IMM32 / VK_IME_ON)
    if (window.backend && window.backend.setIMEMode) {
      try {
        window.backend.setIMEMode(true);
      } catch (_) {}
    }

    onEditorInput();
    return true;
  }

  function hasNonWhitespaceAfterCaretOnLine(text, cursor) {
    const len = text.length;
    for (let i = cursor; i < len; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 10) return false;
      if (ch !== 32 && ch !== 9 && ch !== 13 && ch !== 0x3000 && !/\s/.test(text.charAt(i))) {
        return true;
      }
    }
    return false;
  }

  function checkImeSuggestion(cachedStart, cachedEnd, cachedValue) {
    const isImeEnabled = !!(config.general && config.general.imeGuardian);
    if (!isImeEnabled || isPreviewMode || isComposing) {
      activeImeSuggestion = null;
      return false;
    }
    const guardian = getImeGuardian();
    if (!guardian) {
      activeImeSuggestion = null;
      return false;
    }

    const cursor = typeof cachedStart === 'number' ? cachedStart : editorEl.selectionStart;
    const end = typeof cachedEnd === 'number' ? cachedEnd : editorEl.selectionEnd;
    if (cursor !== end) {
      activeImeSuggestion = null;
      return false;
    }

    const ve = typeof cachedValue === 'string' ? null : (editorEl && editorEl.__sykiVirtualEditor);
    let suggestion = null;
    let value = typeof cachedValue === 'string' ? cachedValue : null;
    if (ve) {
      if (cursor >= 3) {
        const winStart = Math.max(0, cursor - 64);
        const winText = ve.slice(winStart, cursor);
        let tokenStart = winText.length;
        while (tokenStart > 0) {
          const c = winText.charCodeAt(tokenStart - 1);
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) tokenStart--;
          else break;
        }
        const tokenLen = winText.length - tokenStart;
        if (tokenLen >= 3) {
          if (tokenStart === 0 && winStart > 0) {
            value = editorEl.value;
            suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
          } else {
            const word = winText.slice(tokenStart);
            if (guardian.isLikelyJapaneseRomaji(word)) {
              value = editorEl.value;
              suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
            }
          }
        }
      }
    } else {
      if (value === null) value = editorEl.value;
      suggestion = guardian.getRomajiSuggestion(value, cursor, isImeEnabled);
    }

    if (suggestion) {
      currentAutocompleteReqId = '';
      pendingAutocomplete = null;
      if (value === null) value = editorEl.value;
      if (hasNonWhitespaceAfterCaretOnLine(value, cursor)) {
        clearGhostText();
        return true;
      }
      activeImeSuggestion = suggestion;
      const textBefore = value.substring(0, cursor);
      renderGhostText(textBefore, ` [Tab: ${suggestion.hiragana}]`);
      return true;
    } else {
      const keepReverse = activeImeSuggestion && activeImeSuggestion.reverse && cursor === activeImeSuggestion.endPos &&
        (ve
          ? ve.slice(activeImeSuggestion.startPos, activeImeSuggestion.endPos) === activeImeSuggestion.committed
          : (value !== null ? value : editorEl.value).substring(activeImeSuggestion.startPos, activeImeSuggestion.endPos) === activeImeSuggestion.committed);
      if (keepReverse) return true; // still on offer: the caller must not clear it or start a completion over it
      if (activeImeSuggestion) {
        activeImeSuggestion = null;
        clearGhostText();
      }
      return false;
    }
  }

  function acceptGhostSuggestion() {
    if (activeImeSuggestion) {
      if (acceptImeSuggestion()) return true;
    }
    if (!ghostSuggestion) return false;
    const currentCursor = editorEl.selectionStart;
    if (currentCursor !== ghostTargetCursor) {
      clearGhostText();
      return false;
    }

    const suggestionToInsert = ghostSuggestion;
    clearGhostText();
    editorEl.setSelectionRange(currentCursor, currentCursor);
    isAcceptingGhost = true;
    try {
      insertTextWithUndo(suggestionToInsert);
    } finally {
      isAcceptingGhost = false;
    }

    onEditorInput(editorEl, getTab(activeTabId), false);
    return true;
  }

  function acceptGhostWord() {
    if (activeImeSuggestion) {
      return acceptImeSuggestion();
    }
    if (!ghostSuggestion) return false;
    const currentCursor = editorEl.selectionStart;
    if (currentCursor !== ghostTargetCursor) {
      clearGhostText();
      return false;
    }

    // Match leading whitespace + word/CJK cluster or punctuation group
    const regex = /^(\s*[\u4E00-\u9FAF]+\s*|\s*[\u3040-\u309F]+\s*|\s*[\u30A0-\u30FF]+\s*|\s*\w+\s*|\s*[^\s\w\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]+\s*|\s+)/;
    const match = ghostSuggestion.match(regex);
    const chunk = (match && match[0] && match[0].length > 0) ? match[0] : ghostSuggestion.charAt(0);
    if (!chunk) return false;

    const remaining = ghostSuggestion.slice(chunk.length);
    editorEl.setSelectionRange(currentCursor, currentCursor);

    isAcceptingGhost = true;
    try {
      insertTextWithUndo(chunk);
    } finally {
      isAcceptingGhost = false;
    }

    const newCursor = editorEl.selectionStart;
    ghostSuggestion = remaining;
    ghostTargetCursor = newCursor;

    const curTab = getTab(activeTabId);
    if (curTab) {
      curTab.content = editorEl.value;
      curTab.isDirty = true;
    }

    if (!ghostSuggestion) {
      clearGhostText();
      onEditorInput(editorEl, curTab, false);
    } else {
      const textBefore = editorEl.value.substring(0, newCursor);
      renderGhostText(textBefore, ghostSuggestion);
      onEditorInput(editorEl, curTab, true); // skipAutocomplete = true
    }
    return true;
  }

  let isComposing = false;

  function isAutocompleteCloudEndpoint(cfg) {
    const c = cfg || {};
    const base = String(c.baseUrl || '').trim();
    if (base) {
      return isCloudEndpoint(c);
    }
    const provider = String(c.provider || '').trim().toLowerCase();
    if (provider === 'syki-ghost' || provider === 'syki-lite' || provider === 'syki-diagram' || provider === 'syki-decision' || provider === 'ollama' || provider === 'local') {
      return false;
    }
    const model = String(c.model || '').trim().toLowerCase();
    if (model === 'syki-ghost') {
      return false;
    }
    return true;
  }

  function triggerAutocompleteDebounced(cachedStart, cachedEnd, cachedValue) {
    if (autocompleteTimer) {
      clearTimeout(autocompleteTimer);
      autocompleteTimer = null;
    }

    // Instant synchronous check for IME Guardian suggestion first
    if (checkImeSuggestion(cachedStart, cachedEnd, cachedValue)) {
      return; // IME Guardian suggestion is active, bypass LLM network request
    }

    clearGhostText();

    if (!config.autocomplete.enabled || isPreviewMode || isComposing) return;

    const baseDelay = Math.max(config.autocomplete.delayMs || 600, 300);
    const cursorPos = typeof cachedStart === 'number' ? cachedStart : editorEl.selectionStart;
    const ve = typeof cachedValue === 'string' ? null : (editorEl && editorEl.__sykiVirtualEditor);
    const prevChar = cursorPos > 0
      ? (typeof cachedValue === 'string' ? cachedValue.charAt(cursorPos - 1) : (ve ? ve.charAt(cursorPos - 1) : editorEl.value.charAt(cursorPos - 1)))
      : '';
    const isBoundary = cursorPos > 0 && /[\n、。．，：:\s\-・はがをにでともへ]/.test(prevChar);
    const delay = isBoundary ? baseDelay : baseDelay + 300;

    autocompleteTimer = setTimeout(async () => {
      if (isComposing || isPreviewMode || !config.autocomplete.enabled) return;

      const cursor = editorEl.selectionStart;
      const end = editorEl.selectionEnd;
      if (cursor !== end) return;

      const fullText = editorEl.value;
      if (!fullText.trim()) return;

      const prefix = fullText.substring(0, cursor);
      const suffix = fullText.substring(cursor);

      if (prefix.trim().length < 2) return;
      // renderGhostText refuses to show a suggestion when real text follows the caret on
      // the SAME LINE (see its own comment): asking for one here would just be a wasted
      // round trip. Text on later lines is fine, so this checks only up to the next
      // newline, not the whole suffix (that would also skip requesting a suggestion for
      // nearly every position in a multi-paragraph note).
      const nextNewlineInSuffix = suffix.indexOf('\n');
      const restOfLine = nextNewlineInSuffix === -1 ? suffix : suffix.slice(0, nextNewlineInSuffix);
      if (restOfLine.trim().length > 0) return;

      const reqId = genReqId('ac_');
      currentAutocompleteReqId = reqId;
      const requestedTabId = activeTabId;

      if (!isAutocompleteCloudEndpoint(config.autocomplete)) {
        pendingAutocomplete = { prefix, tabId: requestedTabId, piiMappings: null };

        if (config.autocomplete.enabled) setPredictStatus('busy');

        if (window.backend && window.backend.autocompleteAsync) {
          window.backend.autocompleteAsync(reqId, prefix, suffix, JSON.stringify(config.autocomplete));
        }
        return;
      }

      let sendPrefix = prefix;
      let sendSuffix = suffix;
      let piiMappings = null;

      try {
        if (!window.PiiMasker && typeof loadScript === 'function') {
          await loadScript('js/pii_masker.js?v=1.0.0');
          if (!window.PiiMasker) return;
          if (reqId !== currentAutocompleteReqId || isComposing || isPreviewMode || !config.autocomplete.enabled) return;
        }

        if (window.PiiMasker) {
          const { settings, enabledCategories } = getActivePiiMaskConfig();
          if (!settings || settings.enabled !== false) {
            const prefixTail = prefix.length > 600 ? prefix.slice(-600) : prefix;
            const suffixHead = suffix.length > 400 ? suffix.slice(0, 400) : suffix;
            let sep = '\n\uE000\uE001\uE002\n';
            while (prefixTail.includes(sep) || suffixHead.includes(sep)) {
              sep += '\uE000';
            }
            const combined = prefixTail + sep + suffixHead;
            const sepStart = prefixTail.length;
            const sepEnd = sepStart + sep.length;

            const l2 = await extractLayer2PiiSpansAsync(combined, enabledCategories);
            if (reqId !== currentAutocompleteReqId || isComposing || isPreviewMode || !config.autocomplete.enabled) return;
            if (activeTabId !== requestedTabId || editorEl.selectionStart !== cursor || editorEl.selectionEnd !== cursor || !editorEl.value.startsWith(prefix)) return;
            if (l2 && l2.error) {
              return;
            }

            const rawExternalSpans = l2 && Array.isArray(l2.spans) ? l2.spans : [];
            const externalSpans = rawExternalSpans.filter((sp) => {
              if (!sp || typeof sp !== 'object') return false;
              if (typeof sp.start === 'number' && typeof sp.end === 'number') {
                return sp.end <= sepStart || sp.start >= sepEnd;
              }
              if (typeof sp.text === 'string' && sp.text.includes(sep)) return false;
              return true;
            });

            const customEntries = typeof window.localStorage !== 'undefined'
              ? window.PiiMasker.loadDictionary(window.localStorage)
              : [];
            const secretPlaceholder = typeof t === 'function' ? t('piiSecretRemovedToken') : '[Secret removed]';
            const res = window.PiiMasker.maskText(combined, {
              customEntries,
              enabledCategories,
              externalSpans,
              secretPlaceholder
            });

            if (res && res.hitCount > 0) {
              if (!settings || settings.confirmMode !== 'auto') {
                const pausedMsg = typeof t === 'function' ? t('aiPopPredictPaused') : 'Personal data detected; cloud prediction paused.';
                setPredictStatus('paused', pausedMsg);
                return;
              }
              const splitIdx = res.maskedText.indexOf(sep);
              if (splitIdx === -1) {
                return;
              }
              sendPrefix = res.maskedText.slice(0, splitIdx);
              sendSuffix = res.maskedText.slice(splitIdx + sep.length);
              piiMappings = Array.isArray(res.mappings) && res.mappings.length > 0 ? res.mappings : null;
            } else {
              sendPrefix = prefixTail;
              sendSuffix = suffixHead;
            }
          }
        }
      } catch (_) {
        return;
      }

      if (reqId !== currentAutocompleteReqId || isComposing || isPreviewMode || !config.autocomplete.enabled) return;
      if (activeTabId !== requestedTabId || editorEl.selectionStart !== cursor || editorEl.selectionEnd !== cursor || !editorEl.value.startsWith(prefix)) return;

      pendingAutocomplete = { prefix, tabId: requestedTabId, piiMappings };

      if (config.autocomplete.enabled) setPredictStatus('busy');

      if (window.backend && window.backend.autocompleteAsync) {
        window.backend.autocompleteAsync(reqId, sendPrefix, sendSuffix, JSON.stringify(config.autocomplete));
      }
    }, delay);
  }

  window.__onAutocompleteResult = function (reqId, suggestion, errMsg) {
    if (reqId !== currentAutocompleteReqId) return;
    const asked = pendingAutocomplete;
    pendingAutocomplete = null;

    if (errMsg) {
      if (!activeImeSuggestion) clearGhostText();
      // In words (the same sorting as the ask bar's failure), not the Go client's raw line: that one is Japanese, cut at 160
      // characters in the tooltip and shown to someone who never asked the AI for anything. The model asked is the prediction's own.
      setPredictStatus('error', describeLlmFailure(errMsg, config.autocomplete).summary);
      return;
    }

    setPredictStatus('ok');

    if (activeImeSuggestion) return;

    if (!suggestion || isPreviewMode) {
      clearGhostText();
      return;
    }

    // A suggestion continues the note exactly as it was when it was requested. If the
    // caret or the text before it has changed since (Enter pressed, caret moved, note
    // switched), it no longer belongs at the caret: drawing it there is what put
    // "ございます" on the line below "おはよう". Drop it; the next pause asks again.
    const cursor = editorEl.selectionStart;
    if (!asked || asked.tabId !== activeTabId ||
        editorEl.selectionEnd !== cursor || cursor !== asked.prefix.length ||
        !editorEl.value.startsWith(asked.prefix)) {
      clearGhostText();
      return;
    }

    let restoredSuggestion = suggestion;
    if (Array.isArray(asked.piiMappings) && asked.piiMappings.length > 0 &&
        window.PiiMasker && typeof window.PiiMasker.unmaskText === 'function') {
      restoredSuggestion = window.PiiMasker.unmaskText(suggestion, asked.piiMappings);
    }

    renderGhostText(asked.prefix, restoredSuggestion);
  };

  // --- LLM tasks: one engine for "send a prompt, swap an in-note anchor for the answer" (ask bar, Auto Selector) ---

  // Hosted services that always reject a keyless request (openAIHostNeedsKey + the Gemini endpoint in pkg/llm);
  // local servers (Ollama, LM Studio, a LAN box) work without a key.
  const LLM_KEY_HOSTS = ['googleapis.com', 'openai.com', 'groq.com', 'together.xyz', 'openrouter.ai'];

  // False when the built-in LLM cannot possibly answer (no model / URL, or a hosted service without a key).
  function isLlmConfigured(showToast) {
    const cfg = config.text || {};
    const baseUrl = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim();
    let ok = !!baseUrl && !!model;
    if (ok && !String(cfg.apiKey || '').trim()) {
      ok = !(model.toLowerCase().indexOf('gemini') !== -1 || LLM_KEY_HOSTS.some((host) => baseUrl.indexOf(host) !== -1));
    }
    if (!ok && showToast) showMessage(t('askLlmNotConfigured'), 4500);
    return ok;
  }

  // The live text of a note, wherever it is shown (null when the tab is gone).
  function getTabText(tabId) {
    const tab = getTab(tabId);
    if (!tab) return null;
    if (tabId === activeTabId && editorEl) return editorEl.value;
    if (isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && editorSecondary) return editorSecondary.value;
    return typeof syncTabContent === 'function' ? syncTabContent(tab) : (tab.content || '');
  }

  function finishLlmTask(reqId, info, status, errorText) {
    if (!info || !(info.isTask || info.listed)) return;
    if (status === 'completed' && Array.isArray(info.injectedNerves) && info.injectedNerves.length > 0) {
      recordNerveFired(info.injectedNerves);
    }
    if (window.TaskManager && window.TaskManager.updateTask) {
      window.TaskManager.updateTask(reqId, { status: status, error: errorText || undefined });
    }
    if (typeof info.onFinish === 'function') {
      try {
        info.onFinish(status);
      } catch (e) {
        console.warn('LLM task onFinish failed:', e);
      }
    }
  }

  // The text that replaces a task's anchor: the caller's wrapper (a throwing wrapper falls back to the plain text).
  // A failure is always one line: providers answer with multi-line JSON.
  function llmTaskReplacement(info, cleanedResult, errorText, cfg) {
    if (errorText && info.restoreOnError) return info.cancelReplacement || '';
    const message = errorText ? plainLlmError(errorText, cfg) : '';
    const fallback = errorText ? `[${t('llmError')}${message}]` : cleanedResult;
    const wrap = errorText ? info.wrapError : info.wrapResult;
    if (typeof wrap !== 'function') return fallback;
    try {
      const wrapped = wrap(errorText ? message : cleanedResult);
      return typeof wrapped === 'string' ? wrapped : fallback;
    } catch (e) {
      return fallback;
    }
  }

  // Starts an LLM request whose answer replaces `anchorText` (already in the note) and lists it in the task panel.
  //   opts: { tabId, prompt, anchorText, label?, wrapResult?(text) -> string, wrapError?(message) -> string,
  //           cancelReplacement?: string (what a cancel leaves in place of the anchor, default ''),
  //           restoreOnError?: boolean (a failure puts cancelReplacement back instead of writing the error into the note),
  //           baseline?: { content, dirty } (the note before the anchor went in: a cancel or failure that puts back exactly that
  //             text leaves the note as unmodified as it was),
  //           persistRestore?: string (what a saved file / session holds in place of the anchor while the request waits),
  //           baseline?: { content, dirty } (the note before the anchor went in: a cancel or failure that restores exactly that
  //             text leaves the note as unmodified as it was), persistRestore?: string (what a saved file / session holds in
  //             place of the anchor while the request is waiting; without it the anchor is saved as it is),
  //           onFailure?(errorText) -> boolean (called after that; true = it showed the failure itself, so no toast),
  //           onFinish?(status: 'completed' | 'failed' | 'canceled') }
  // Returns the request id, or null when it cannot start.
  function isCloudEndpoint(cfg) {
    const c = cfg || (config && config.text) || {};
    const provider = String(c.provider || '').trim().toLowerCase();
    if (provider === 'syki-lite' || provider === 'syki-diagram' || provider === 'syki-ghost' || provider === 'syki-decision') {
      return false;
    }
    const base = String(c.baseUrl || '').trim().toLowerCase();
    if (!base) {
      return provider !== 'ollama';
    }
    if (base.startsWith('syki-lite://') || base.startsWith('syki-diagram://') || base.startsWith('syki-ghost://') || base.startsWith('syki-decision://')) {
      return false;
    }
    try {
      const host = new URL(base).hostname.toLowerCase();
      return !(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost') || host.endsWith('.local'));
    } catch (_) {
      return true;
    }
  }

  function getActivePiiMaskConfig() {
    if (!window.PiiMasker) return { settings: null, enabledCategories: null };
    const settings = window.PiiMasker.loadMaskSettings(typeof window.localStorage !== 'undefined' ? window.localStorage : null);
    const enabledCategories = window.PiiMasker.resolveEnabledCategories(settings);
    return { settings, enabledCategories };
  }

  async function extractLayer2PiiSpansAsync(raw, enabledCategories) {
    if (!raw || !window.PiiMasker || !window.PiiMasker.needsLayer2Model(enabledCategories)) {
      return { spans: [], error: null, ran: false };
    }
    try {
      if (typeof window.sykiPiiExtractor === 'function') {
        const res = await window.sykiPiiExtractor(raw, enabledCategories);
        return { spans: Array.isArray(res) ? res : [], error: null, ran: true };
      }
      if (window.backend && typeof window.backend.extractPiiSpans === 'function') {
        const res = await window.backend.extractPiiSpans(raw);
        if (typeof res === 'string') {
          const parsed = JSON.parse(res);
          return { spans: Array.isArray(parsed) ? parsed : [], error: null, ran: true };
        }
        return { spans: Array.isArray(res) ? res : [], error: null, ran: true };
      }
      return { spans: [], error: null, ran: false };
    } catch (e) {
      const errMsg = e && e.message ? e.message : String(e || 'Layer 2 PII extraction failed');
      console.warn('Layer 2 PII extraction failed (Fail-Closed):', errMsg);
      return { spans: [], error: errMsg, errorObj: e, ran: true };
    }
  }

  function computePayloadFnv1a64(text) {
    const str = String(text == null ? '' : text);
    if (window.EditLedger && typeof window.EditLedger.fnv1a64 === 'function') {
      return window.EditLedger.fnv1a64(str);
    }
    let h = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < str.length; i++) {
      h ^= BigInt(str.charCodeAt(i));
      h = (h * prime) & mask;
    }
    return h.toString(16).padStart(16, '0');
  }

  function formatPiiDestinationLabel(llmCfg) {
    const cfg = llmCfg || (config && config.text) || {};
    const model = String(cfg.model || 'unknown').trim() || 'unknown';
    let base = String(cfg.baseUrl || '').trim();
    if (!base) {
      const provider = String(cfg.provider || '').trim().toLowerCase();
      if (provider === 'anthropic') {
        base = 'https://api.anthropic.com/v1';
      } else if (provider === 'gemini') {
        base = 'https://generativelanguage.googleapis.com/v1beta/openai';
      } else if (provider === 'ollama') {
        base = 'http://127.0.0.1:11434';
      } else if (provider !== 'syki-lite' && provider !== 'syki-diagram' && provider !== 'syki-ghost' && provider !== 'syki-decision') {
        base = 'https://api.openai.com/v1';
      }
    }
    let host = base;
    try {
      if (base) host = new URL(base).host;
    } catch (_) {}
    const prefix = typeof t === 'function' ? t('piiConfirmDestLabel') : '送信先モデル:';
    return host ? `${prefix} ${model} (${host})` : `${prefix} ${model}`;
  }

  async function showPiiConfirmModalAsync(res, llmCfg) {
    await Promise.all([
      ensureModalHydrated('pii-confirm-modal', 'partials/pii-confirm-modal.html'),
      ensureFeature('ai')
    ]);
    const modal = document.getElementById('pii-confirm-modal');
    const destEl = document.getElementById('pii-confirm-destination');
    const summaryEl = document.getElementById('pii-confirm-summary');
    const listEl = document.getElementById('pii-confirm-list');
    const previewEl = document.getElementById('pii-confirm-preview');
    const previewControlsEl = document.getElementById('pii-confirm-preview-controls');
    const previewMetaEl = document.getElementById('pii-confirm-preview-meta');
    const previewToggleBtn = document.getElementById('btn-pii-confirm-preview-toggle');
    const btnSend = document.getElementById('btn-pii-confirm-send');
    const btnCancel = document.getElementById('btn-pii-confirm-cancel');
    const btnClose = document.getElementById('btn-pii-confirm-close');
    const rememberEl = document.getElementById('pii-confirm-remember');
    const rememberLabelEl = document.getElementById('pii-confirm-remember-label');
    const rememberNoteEl = document.getElementById('pii-confirm-remember-note');
    if (!modal || !summaryEl || !listEl || !previewEl || !btnSend || !btnCancel) {
      return Promise.resolve(null);
    }
    if (rememberEl) {
      rememberEl.checked = false;
      rememberEl.disabled = false;
      if (typeof rememberEl.removeAttribute === 'function') {
        rememberEl.removeAttribute('aria-describedby');
      }
    }
    if (rememberLabelEl && rememberLabelEl.classList) {
      rememberLabelEl.classList.remove('is-disabled');
    }
    if (rememberNoteEl && rememberNoteEl.classList) {
      rememberNoteEl.classList.add('hidden');
    }
    if (destEl) {
      destEl.textContent = formatPiiDestinationLabel(llmCfg);
    }
    const mappings = Array.isArray(res && res.mappings) ? res.mappings : [];
    const checkboxes = [];
    listEl.innerHTML = '';

    const computeSelection = () => {
      const activeMappings = [];
      const uncheckedMappings = [];
      let maskedHits = 0;
      for (let i = 0; i < mappings.length; i++) {
        const m = mappings[i];
        const cb = checkboxes[i];
        if (!cb || cb.checked) {
          activeMappings.push(m);
          maskedHits += (m.count || 1);
        } else {
          uncheckedMappings.push(m);
        }
      }
      const nextText = (uncheckedMappings.length > 0 && window.PiiMasker)
        ? window.PiiMasker.unmaskText(res.maskedText, uncheckedMappings)
        : String(res.maskedText || '');
      return { activeMappings, maskedHits, nextText, uncheckedCount: uncheckedMappings.length };
    };

    const PREVIEW_TRUNCATE_LIMIT = 1000;
    let previewExpanded = false;
    let lastPreviewHash = '';
    const refreshPreview = () => {
      const sel = computeSelection();
      lastPreviewHash = computePayloadFnv1a64(sel.nextText);
      summaryEl.textContent = t('piiConfirmSummary', { masked: sel.maskedHits, total: res.hitCount });
      const totalLen = sel.nextText.length;
      const isTruncatable = totalLen > PREVIEW_TRUNCATE_LIMIT;
      if (!isTruncatable) {
        previewExpanded = false;
      }
      previewEl.textContent = (isTruncatable && !previewExpanded)
        ? sel.nextText.slice(0, PREVIEW_TRUNCATE_LIMIT) + '\n...'
        : sel.nextText;
      if (previewEl.style) {
        previewEl.style.maxHeight = (isTruncatable && previewExpanded) ? '320px' : '160px';
      }
      if (previewControlsEl) {
        previewControlsEl.classList.toggle('hidden', !isTruncatable);
      }
      if (previewMetaEl && isTruncatable) {
        previewMetaEl.textContent = previewExpanded
          ? t('piiConfirmPreviewFullMeta', { total: totalLen })
          : t('piiConfirmPreviewTruncatedMeta', { shown: PREVIEW_TRUNCATE_LIMIT, total: totalLen });
      }
      if (previewToggleBtn) {
        previewToggleBtn.setAttribute('aria-expanded', previewExpanded ? 'true' : 'false');
        previewToggleBtn.textContent = t(previewExpanded ? 'piiConfirmShowExcerpt' : 'piiConfirmShowFull');
      }
      const hasUnchecked = sel.uncheckedCount > 0;
      if (rememberEl) {
        if (hasUnchecked) {
          rememberEl.checked = false;
        }
        rememberEl.disabled = hasUnchecked;
        if (rememberNoteEl) {
          if (hasUnchecked) {
            if (typeof rememberEl.setAttribute === 'function') {
              rememberEl.setAttribute('aria-describedby', 'pii-confirm-remember-note');
            }
          } else if (typeof rememberEl.removeAttribute === 'function') {
            rememberEl.removeAttribute('aria-describedby');
          }
        }
      }
      if (rememberLabelEl && rememberLabelEl.classList) {
        rememberLabelEl.classList.toggle('is-disabled', hasUnchecked);
      }
      if (rememberNoteEl && rememberNoteEl.classList) {
        rememberNoteEl.classList.toggle('hidden', !hasUnchecked);
      }
    };
    const onTogglePreview = () => {
      previewExpanded = !previewExpanded;
      refreshPreview();
    };
    if (previewToggleBtn) previewToggleBtn.addEventListener('click', onTogglePreview);

    mappings.forEach((m, idx) => {
      const row = document.createElement('label');
      row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 4px; border-bottom: 1px solid var(--border-color); cursor: pointer; margin: 0;';
      const leftWrap = document.createElement('span');
      leftWrap.style.cssText = 'display: flex; align-items: center; gap: 6px; font-weight: 600; flex-shrink: 0;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.piiIndex = String(idx);
      cb.style.cssText = 'width: auto; margin: 0;';
      cb.addEventListener('change', refreshPreview);
      checkboxes.push(cb);
      const tokSpan = document.createElement('span');
      const countLabel = t(m.count === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: m.count });
      tokSpan.textContent = `${m.token} (${countLabel})`;
      leftWrap.appendChild(cb);
      leftWrap.appendChild(tokSpan);

      const right = document.createElement('span');
      right.style.cssText = 'opacity: 0.85; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
      right.textContent = `← ${m.original}`;
      row.appendChild(leftWrap);
      row.appendChild(right);
      listEl.appendChild(row);
    });

    const irreversibleCount = res.hitCount - mappings.reduce((acc, m) => acc + (m.count || 0), 0);
    if (irreversibleCount > 0) {
      const row = document.createElement('div');
      row.style.cssText = 'padding: 3px 4px; opacity: 0.85;';
      row.textContent = t('piiConfirmIrreversible', { count: irreversibleCount });
      listEl.appendChild(row);
    }

    refreshPreview();
    modal.classList.remove('hidden');
    btnSend.focus();

    return new Promise((resolve) => {
      const cleanup = (accepted) => {
        modal.classList.add('hidden');
        btnSend.removeEventListener('click', onSend);
        btnCancel.removeEventListener('click', onCancel);
        if (btnClose) btnClose.removeEventListener('click', onCancel);
        if (previewToggleBtn) previewToggleBtn.removeEventListener('click', onTogglePreview);
        document.removeEventListener('keydown', onKey);
        if (!accepted) {
          resolve({ accepted: false });
          return;
        }
        const sel = computeSelection();
        if (rememberEl && rememberEl.checked && !rememberEl.disabled && sel.uncheckedCount === 0 && window.PiiMasker && typeof window.localStorage !== 'undefined') {
          const current = window.PiiMasker.loadMaskSettings(window.localStorage);
          window.PiiMasker.saveMaskSettings(window.localStorage, {
            enabled: current.enabled,
            confirmMode: 'auto',
            groups: current.groups
          });
          setPredictStatus('ok');
          syncPiiMaskSettingsUi();
        }
        const sendHash = computePayloadFnv1a64(sel.nextText);
        resolve({
          accepted: true,
          maskedText: sel.nextText,
          mappings: sel.activeMappings,
          previewHash: lastPreviewHash,
          sendHash
        });
      };
      const onSend = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cleanup(false);
        }
      };
      btnSend.addEventListener('click', onSend);
      btnCancel.addEventListener('click', onCancel);
      if (btnClose) btnClose.addEventListener('click', onCancel);
      document.addEventListener('keydown', onKey);
    });
  }

  function formatStructuredBackendError(err) {
    const lang = (config && config.general && config.general.language) || 'en';
    if (window.GoText && typeof window.GoText.formatError === 'function') {
      return window.GoText.formatError(err, lang, t);
    }
    const msg = err && typeof err === 'object' ? String(err.message || err) : String(err == null ? '' : err);
    return { message: msg || t('errCodeUnknown'), code: (err && err.code) || '', detail: '' };
  }

  function buildPiiCategorySummary(mappings, hitCount, mode) {
    const categories = Object.create(null);
    let mappedTotal = 0;
    const list = Array.isArray(mappings) ? mappings : [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m) continue;
      const cat = String(m.category || 'entity').trim().toLowerCase() || 'entity';
      const c = typeof m.count === 'number' && m.count > 0 ? m.count : 1;
      categories[cat] = (categories[cat] || 0) + c;
      mappedTotal += c;
    }
    const rawTotal = typeof hitCount === 'number' && hitCount > 0 ? hitCount : mappedTotal;
    const irreversibleCount = Math.max(0, rawTotal - mappedTotal);
    if (irreversibleCount > 0) {
      categories.key = (categories.key || 0) + irreversibleCount;
    }
    const total = mappedTotal + irreversibleCount;
    return {
      total,
      categories,
      mode: mode === 'auto' ? 'auto' : 'ask'
    };
  }

  function formatPiiCategoryCountLabel(cat, count) {
    const lang = (config && config.general && config.general.language) || 'en';
    const baseLabel = (window.PiiMasker && typeof window.PiiMasker.getCategoryLabel === 'function')
      ? window.PiiMasker.getCategoryLabel(cat, t)
      : String(cat || 'entity');
    if (lang === 'ja') {
      return `${baseLabel} ${count}`;
    }
    if (count === 1) {
      return `${count} ${baseLabel}`;
    }
    let plural = baseLabel;
    if (baseLabel === 'Person') plural = 'People';
    else if (baseLabel === 'Address') plural = 'Addresses';
    else if (baseLabel === 'Sensitive') plural = 'Sensitive items';
    else if (!baseLabel.endsWith('s')) plural = baseLabel + 's';
    return `${count} ${plural}`;
  }

  function formatPiiCategoryBreakdown(categories) {
    if (!categories || typeof categories !== 'object') return '';
    const lang = (config && config.general && config.general.language) || 'en';
    const sep = lang === 'ja' ? '、' : ', ';
    const parts = [];
    const keys = Object.keys(categories);
    for (let i = 0; i < keys.length; i++) {
      const cat = keys[i];
      const count = Number(categories[cat]) || 0;
      if (count > 0) {
        parts.push(formatPiiCategoryCountLabel(cat, count));
      }
    }
    return parts.join(sep);
  }

  function switchPiiConfirmModeToAsk() {
    if (!window.PiiMasker || typeof window.localStorage === 'undefined') return;
    const current = window.PiiMasker.loadMaskSettings(window.localStorage);
    window.PiiMasker.saveMaskSettings(window.localStorage, {
      enabled: current.enabled,
      confirmMode: 'ask',
      groups: current.groups
    });
    if (typeof syncPiiMaskSettingsUi === 'function') syncPiiMaskSettingsUi();
    if (typeof showMessage === 'function') {
      showMessage(t('piiSwitchedToAskNotice'), 3500);
    }
  }

  function formatPiiUnmaskWarning(report, mappings) {
    const missing = Array.isArray(report && report.missingTokens) ? report.missingTokens : [];
    const corrupted = Array.isArray(report && report.corruptedTokens) ? report.corruptedTokens : [];
    if (missing.length === 0 && corrupted.length === 0) return '';

    const tokenToCat = Object.create(null);
    if (Array.isArray(mappings)) {
      for (let i = 0; i < mappings.length; i++) {
        const m = mappings[i];
        if (m && m.token && m.category) tokenToCat[m.token] = m.category;
      }
    }

    const inferCat = (tok) => {
      if (Object.prototype.hasOwnProperty.call(tokenToCat, tok)) return tokenToCat[tok];
      if (window.PiiMasker && typeof window.PiiMasker.inferCategoryFromToken === 'function') {
        return window.PiiMasker.inferCategoryFromToken(tok);
      }
      return 'entity';
    };

    const seenCats = new Set();
    const labels = [];
    const addToken = (tok) => {
      const cat = inferCat(tok);
      if (seenCats.has(cat)) return;
      seenCats.add(cat);
      const label = (window.PiiMasker && typeof window.PiiMasker.getCategoryLabel === 'function')
        ? window.PiiMasker.getCategoryLabel(cat, t)
        : cat;
      labels.push(label);
    };
    missing.forEach(addToken);
    corrupted.forEach(addToken);

    const lang = (config && config.general && config.general.language) || 'en';
    const categories = labels.join(lang === 'ja' ? '、' : ', ');
    if (missing.length > 0 && corrupted.length > 0) {
      return t('piiUnmaskMixedWarning', { categories });
    }
    if (corrupted.length > 0) {
      return t('piiUnmaskCorruptedWarning', { categories });
    }
    return t('piiUnmaskMissingWarning', { categories });
  }

  function showPiiFailClosedNotice(err, opts) {
    const formatted = formatStructuredBackendError(err);
    const noticeMsg = t('piiFailClosedNotice', { reason: formatted.message });
    if (!(opts && opts.suppressToast) && typeof showMessage === 'function') {
      showMessage(noticeMsg, 9000, {
        important: true,
        action: {
          label: t('piiOpenAiModelsBtn'),
          onClick: () => {
            if (typeof openSettings === 'function') openSettings('model', { scrollTo: 'pii-filter-status' });
          }
        }
      });
    }
    return { reason: formatted.message, code: formatted.code, detail: formatted.detail, noticeMsg };
  }

  async function preparePromptWithPiiMaskAsync(promptPayload, llmCfg, opts) {
    const raw = String(promptPayload == null ? '' : promptPayload);
    if (!raw || !isCloudEndpoint(llmCfg)) {
      return { prompt: raw, mappings: null, cancelled: false, piiSummary: null };
    }
    const buildPiiFailClosedResult = (err) => {
      const suppressToast = Boolean(opts && opts.suppressFailClosedToast);
      const notice = showPiiFailClosedNotice(err, { suppressToast });
      return {
        prompt: raw,
        mappings: null,
        cancelled: true,
        failClosed: true,
        alreadyNotified: !suppressToast,
        error: notice.reason,
        errorCode: notice.code,
        detail: notice.detail,
        noticeMsg: notice.noticeMsg
      };
    };
    if (!window.PiiMasker) {
      let loadErr = null;
      if (typeof loadScript === 'function') {
        try {
          await loadScript('js/pii_masker.js?v=1.0.0');
        } catch (err) {
          loadErr = err;
        }
      }
      if (loadErr || !window.PiiMasker) {
        const failErr = {
          code: 'PII_INFERENCE_FAILED',
          message: loadErr ? 'Failed to load PII masker module' : 'PII masker module unavailable'
        };
        return buildPiiFailClosedResult(failErr);
      }
    }
    const { settings, enabledCategories } = getActivePiiMaskConfig();
    if (settings && settings.enabled === false) {
      return { prompt: raw, mappings: null, cancelled: false, piiSummary: null };
    }
    const l2 = await extractLayer2PiiSpansAsync(raw, enabledCategories);
    if (l2 && l2.error) {
      // Fail-Closed: block cloud transmission if on-device privacy detector errored
      return buildPiiFailClosedResult(l2.errorObj || l2.error);
    }
    const externalSpans = l2 && Array.isArray(l2.spans) ? l2.spans : [];
    const customEntries = typeof window.localStorage !== 'undefined'
      ? window.PiiMasker.loadDictionary(window.localStorage)
      : [];
    const secretPlaceholder = typeof t === 'function' ? t('piiSecretRemovedToken') : '[Secret removed]';
    const res = window.PiiMasker.maskText(raw, {
      customEntries,
      enabledCategories,
      externalSpans,
      secretPlaceholder
    });
    if (!res || !res.hitCount) {
      if (l2 && l2.ran && !(opts && opts.nonInteractive) && typeof showMessage === 'function') {
        showMessage(t('piiCheckZeroHits'), 2200);
      }
      return { prompt: raw, mappings: null, cancelled: false, piiSummary: null };
    }
    const previewHash = computePayloadFnv1a64(res.maskedText);
    if (settings && settings.confirmMode === 'auto') {
      const verifiedAutoHash = computePayloadFnv1a64(res.maskedText);
      if (!previewHash || verifiedAutoHash !== previewHash) {
        if (!(opts && opts.nonInteractive) && typeof showMessage === 'function') {
          showMessage(t('piiHashMismatch'), 5000);
        }
        return { prompt: raw, mappings: null, cancelled: true, error: 'PII payload hash mismatch' };
      }
      const mappings = Array.isArray(res.mappings) ? res.mappings : [];
      const piiSummary = buildPiiCategorySummary(mappings, res.hitCount, 'auto');
      if (!(opts && opts.nonInteractive) && typeof showMessage === 'function') {
        const details = formatPiiCategoryBreakdown(piiSummary.categories);
        const toastMsg = details
          ? t(piiSummary.total === 1 ? 'piiAutoMaskedSummaryOne' : 'piiAutoMaskedSummaryMany', { count: String(piiSummary.total), details })
          : t('piiAutoMaskedToast', { count: String(res.hitCount) });
        showMessage(toastMsg, 7000, {
          actions: [
            {
              label: t('piiSwitchToAskBtn'),
              onClick: () => { switchPiiConfirmModeToAsk(); }
            },
            {
              label: t('piiOpenActivityLogBtn'),
              secondary: true,
              onClick: () => {
                if (typeof openAiActivityLogModal === 'function') openAiActivityLogModal();
              }
            }
          ]
        });
      }
      return {
        prompt: res.maskedText,
        mappings,
        cancelled: false,
        piiSummary
      };
    }
    if (opts && opts.nonInteractive) {
      return {
        prompt: raw,
        mappings: null,
        cancelled: true,
        requiresInteractiveConfirm: true,
        piiSummary: null
      };
    }
    const modalResult = await showPiiConfirmModalAsync(res, llmCfg);
    if (modalResult === null) {
      const mappings = Array.isArray(res.mappings) ? res.mappings : [];
      const formatPiiCount = (n) => t(n === 1 ? 'piiConfirmItemOne' : 'piiConfirmItemMany', { count: n });
      const previewLines = mappings.slice(0, 8).map((m) => `- ${m.token} ← ${m.original} (${formatPiiCount(m.count)})`);
      const destLine = formatPiiDestinationLabel(llmCfg);
      const msg = t('piiConfirmModalFallbackPrompt', { dest: destLine, count: res.hitCount, preview: previewLines.join('\n') });
      if (typeof window.confirm === 'function' && !window.confirm(msg)) {
        return { prompt: raw, mappings: null, cancelled: true };
      }
      if (computePayloadFnv1a64(res.maskedText) !== previewHash) {
        return { prompt: raw, mappings: null, cancelled: true, error: 'PII payload hash mismatch' };
      }
      const piiSummary = buildPiiCategorySummary(mappings, res.hitCount, 'ask');
      return { prompt: res.maskedText, mappings, cancelled: false, piiSummary };
    }
    if (!modalResult.accepted) {
      return { prompt: raw, mappings: null, cancelled: true };
    }
    const verifiedSendHash = computePayloadFnv1a64(modalResult.maskedText);
    if (!modalResult.previewHash || modalResult.previewHash !== modalResult.sendHash || modalResult.previewHash !== verifiedSendHash) {
      if (typeof showMessage === 'function') {
        showMessage(t('piiHashMismatch'), 5000);
      }
      return { prompt: raw, mappings: null, cancelled: true, error: 'PII payload hash mismatch' };
    }
    const irreversibleCount = Math.max(0, res.hitCount - (Array.isArray(res.mappings) ? res.mappings.reduce((acc, m) => acc + (m.count || 0), 0) : 0));
    const activeMappedCount = Array.isArray(modalResult.mappings) ? modalResult.mappings.reduce((acc, m) => acc + (m.count || 1), 0) : 0;
    const piiSummary = buildPiiCategorySummary(modalResult.mappings, activeMappedCount + irreversibleCount, 'ask');
    return { prompt: modalResult.maskedText, mappings: modalResult.mappings, cancelled: false, piiSummary };
  }

  let localAiCapsCache = null;
  let localAiCapsFetchedAt = 0;
  const LOCAL_AI_CAPS_TTL_MS = 30000;

  function invalidateLocalAiCapabilitiesCache() {
    localAiCapsCache = null;
    localAiCapsFetchedAt = 0;
  }

  async function getLocalAiCapabilitiesAsync(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && localAiCapsCache && (now - localAiCapsFetchedAt) < LOCAL_AI_CAPS_TTL_MS) {
      return localAiCapsCache;
    }
    const probe = async (fn, check) => {
      if (typeof fn !== 'function') return false;
      try {
        const st = await fn();
        return Boolean(st && check(st));
      } catch (_) {
        return false;
      }
    };
    const b = window.backend || {};
    const [decisionInstalled, liteInstalled, filterInstalled] = await Promise.all([
      probe(b.getDecisionStatus, (st) => st.installed || st.ready || st.available),
      probe(b.getLiteStatus, (st) => st.installed || st.ready || st.available || (st.runtimeInstalled && (st.v5Installed || st.v4Installed || st.v3Installed))),
      probe(b.getPiiModelStatus, (st) => st.installed || st.ready || st.available)
    ]);
    localAiCapsCache = { decisionInstalled, liteInstalled, filterInstalled };
    localAiCapsFetchedAt = now;
    return localAiCapsCache;
  }

  async function resolveRoutedTextModelAsync({ inputText, instruction, opKind, promptPayload, baseCfgOverride }) {
    const rawPrompt = String(promptPayload || '');
    const baseTextCfg = (config && config.text) || {};
    if (!window.ModelRouter) {
      return {
        tier: 'standard',
        piiMode: isCloudEndpoint(baseTextCfg) ? 'layer2_filter' : 'skip_local',
        cfg: Object.assign({}, baseTextCfg, baseCfgOverride || {}),
        prompt: rawPrompt
      };
    }
    const capabilities = await getLocalAiCapabilitiesAsync(false);
    const isCloud = isCloudEndpoint(baseCfgOverride ? Object.assign({}, baseTextCfg, baseCfgOverride) : baseTextCfg);
    const plan = typeof window.ModelRouter.resolveRoutePlanAsync === 'function'
      ? await window.ModelRouter.resolveRoutePlanAsync({
          inputText: String(inputText || ''),
          instruction: String(instruction || ''),
          opKind: String(opKind || 'ask'),
          config,
          capabilities,
          isCloud,
          decisionFn: async (req) => {
            const summary = [
              req && req.opKind ? `op=${req.opKind}` : '',
              req && req.instruction ? `instruction=${String(req.instruction).slice(0, 300)}` : '',
              req && req.inputText ? `input(${req.inputLen || 0} chars)=${String(req.inputText).slice(0, 300)}` : ''
            ].filter(Boolean).join('\n');
            const localDecisionCfg = (capabilities && capabilities.decisionInstalled)
              ? {
                  enabled: true,
                  provider: 'syki-decision',
                  baseUrl: 'syki-decision://local',
                  model: 'syki-decision-v2',
                  apiKey: ''
                }
              : null;
            return await queryDecisionModel({
              input: summary,
              choices: req.choices,
              fallback: req.fallback || 'standard',
              prompt: 'Choose the best execution target and PII protection level for the request.',
              timeoutMs: 6000,
              actionConfig: localDecisionCfg
            });
          }
        })
      : Object.assign({ useLocalLite: false, piiMode: isCloud ? 'layer2_filter' : 'skip_local' },
          await window.ModelRouter.selectTextTierAsync({
            inputText: String(inputText || ''),
            instruction: String(instruction || ''),
            opKind: String(opKind || 'ask'),
            config
          }));

    let resolvedCfg = plan.useLocalLite && typeof window.ModelRouter.resolveLocalLiteConfig === 'function'
      ? window.ModelRouter.resolveLocalLiteConfig(config)
      : window.ModelRouter.resolveTextModelConfig(config, plan.tier);
    if (baseCfgOverride && typeof baseCfgOverride === 'object' && !plan.useLocalLite) {
      resolvedCfg = Object.assign({}, resolvedCfg, baseCfgOverride);
    }
    const isJa = /[一-龠ぁ-んァ-ヶ]/.test(rawPrompt) || (config && config.general && config.general.language === 'ja');
    const soft = window.ModelRouter.applySoftOutputLimit(resolvedCfg, rawPrompt, isJa);
    const finalCfg = Object.assign({}, soft.cfg);
    Object.defineProperty(finalCfg, '_piiMode', {
      value: plan.piiMode || (isCloudEndpoint(finalCfg) ? 'layer2_filter' : 'skip_local'),
      enumerable: false,
      configurable: true
    });
    return {
      tier: plan.tier,
      target: plan.target || plan.tier,
      useLocalLite: Boolean(plan.useLocalLite),
      piiMode: finalCfg._piiMode,
      by: plan.by,
      cfg: finalCfg,
      prompt: soft.prompt
    };
  }

  function dispatchProtectedQueryLLM(reqId, promptPayload, llmCfg) {
    const cfg = llmCfg || (config && config.text) || {};
    preparePromptWithPiiMaskAsync(promptPayload, cfg).then((piiRes) => {
      if (piiRes && piiRes.cancelled) {
        if (piiRes.failClosed) {
          window.__onLLMResult(reqId, '', piiRes.error || t('errCodePiiInferenceFailed'), {
            suppressToast: Boolean(piiRes.alreadyNotified)
          });
        } else {
          window.__onLLMResult(reqId, '', t('piiSendCancelled'));
        }
        return;
      }
      const reqInfo = pendingLLMRequests.get(reqId);
      if (!reqInfo) return;
      if (piiRes && piiRes.mappings) {
        reqInfo.piiMappings = piiRes.mappings;
      }
      if (piiRes && piiRes.piiSummary) {
        reqInfo.piiSummary = piiRes.piiSummary;
      }
      const finalPrompt = piiRes ? piiRes.prompt : promptPayload;
      Promise.resolve(window.backend.queryLLMAsync(reqId, finalPrompt, JSON.stringify(cfg))).catch((err) => {
        window.__onLLMResult(reqId, '', goErr(err || 'queryLLMAsync failed'));
      });
    }).catch((err) => {
      const notice = showPiiFailClosedNotice(err);
      window.__onLLMResult(reqId, '', notice.reason, { suppressToast: true });
    });
  }

  async function startLlmTask(opts) {
    const o = opts || {};
    if (!o.tabId || !getTab(o.tabId) || !o.anchorText || typeof o.prompt !== 'string') return null;

    let effectivePrompt = o.prompt;
    let piiMappings = Array.isArray(o.piiMappings) ? o.piiMappings : null;
    let piiSummary = o.piiSummary || null;
    if (o.piiMappings === undefined) {
      const masked = await preparePromptWithPiiMaskAsync(effectivePrompt, o.llmCfg || (config && config.text));
      if (masked.cancelled) {
        applyAnchorReplacement(o.tabId, o.anchorText, o.cancelReplacement || '', o.baseline);
        return null;
      }
      effectivePrompt = masked.prompt;
      piiMappings = masked.mappings;
      piiSummary = masked.piiSummary || null;
    }

    const reqId = genReqId('llm_');
    registerPendingLLMRequest(reqId, {
      tabId: o.tabId,
      anchorId: o.anchorText,
      prompt: effectivePrompt,
      piiMappings: piiMappings,
      piiSummary: piiSummary,
      originalText: typeof o.originalText === 'string' ? o.originalText : '',
      baseline: o.baseline,
      persistRestore: typeof o.persistRestore === 'string' ? o.persistRestore : undefined,
      isTask: true,
      isSykiDiagram: !!o.isSykiDiagram,
      llmCfg: o.llmCfg || null,
      injectedNerves: Array.isArray(o.injectedNerves) ? o.injectedNerves : [],
      nerveVersion: o.nerveVersion !== undefined ? o.nerveVersion : null,
      slot: o.slot ? String(o.slot) : '',
      wrapResult: o.wrapResult,
      wrapError: o.wrapError,
      cancelReplacement: typeof o.cancelReplacement === 'string' ? o.cancelReplacement : '',
      restoreOnError: !!o.restoreOnError,
      keepInteractiveToast: !!o.keepInteractiveToast,
      onResultApplied: typeof o.onResultApplied === 'function' ? o.onResultApplied : undefined,
      onFailure: o.onFailure,
      onFinish: o.onFinish
    });
    updateLLMIndicator();

    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: reqId,
        type: 'llm',
        agent: 'LLM',
        instruction: String(o.label || o.prompt).replace(/\s+/g, ' ').trim().substring(0, 80),
        onCancel: () => cancelLlmTask(reqId)
      });
    }

    if (!o.isSykiDiagram && window.BuiltinAI && window.BuiltinAI.isPromptAPIAvailable()) {
      window.BuiltinAI.generateText(effectivePrompt).then((text) => {
        if (text !== null) {
          window.__onLLMResult(reqId, text, '');
        } else {
          dispatchLlmToBackend(reqId, effectivePrompt, o.llmCfg);
        }
      });
    } else {
      dispatchLlmToBackend(reqId, effectivePrompt, o.llmCfg);
    }
    return reqId;
  }

  function buildLlmRequestConfig(prompt, baseCfg) {
    const cfg = Object.assign({}, baseCfg || {});
    const p = String(prompt || '');
    if (p.includes('公開API') && p.includes('{"steps":')) {
      cfg.twoStageJson = true;
    }
    return cfg;
  }

  // Shared by startLlmTask's real path and its browser-preview mock path (no window.backend at all).
  function dispatchLlmToBackend(reqId, prompt, llmCfg) {
    if (window.backend && window.backend.queryLLMAsync) {
      window.backend.queryLLMAsync(reqId, prompt, JSON.stringify(buildLlmRequestConfig(prompt, llmCfg || config.text)));
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `(LLM生成完了)\n> "${prompt}"\nについての回答です。`, '');
      }, 2500);
    }
  }

  // The request itself cannot be aborted on the Go side, so cancelling forgets it: the anchor goes away and the
  // late answer finds nothing waiting for it (see the pendingLLMRequests guard in __onLLMResult).
  function cancelLlmTask(reqId, opts) {
    const info = pendingLLMRequests.get(reqId);
    if (!info || !info.isTask) return false;
    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();

    const text = getTabText(info.tabId);
    if (text !== null && text.indexOf(info.anchorId) !== -1) {
      applyAnchorReplacement(info.tabId, info.anchorId, info.cancelReplacement || '', info.baseline);
    }
    finishLlmTask(reqId, info, 'canceled');
    if (!(opts && opts.silent)) showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  function cancelRewriteRequest(reqId, opts) {
    const info = pendingLLMRequests.get(reqId);
    if (!info || !info.isRewrite) return false;
    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();

    const text = getTabText(info.tabId);
    if (text !== null && text.indexOf(info.anchorId) !== -1) {
      applyAnchorReplacement(info.tabId, info.anchorId, info.originalText, info.baseline);
    }
    finishLlmTask(reqId, info, 'canceled');
    if (!(opts && opts.silent)) showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  // What the image's waiting text names as the reader of the picture: Gemini (the default), otherwise the model that is set (a local
  // qwen2.5vl was shown as "Gemini", which says the picture left the machine when it did not).
  function visionTargetLabel() {
    const cfg = config.vision || {};
    const base = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim();
    if (base === '' || base.indexOf('googleapis.com') !== -1) return 'Gemini';
    return model || base.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '') || 'Gemini';
  }

  // Vision / Image LLM Query (Gemini Flash Lite)
  // A picture with nothing to read (scenery, a person) used to be answered with a description of it, and that description went into the note
  // instead of the picture. The prompt now says what to answer when there is nothing to transcribe, and that answer puts the picture
  // itself in, as Ctrl+Shift+V would. The words are added to whatever prompt is set (the setting itself is not changed).
  const NO_TEXT_ANSWER = 'NO_TEXT';
  const DEFAULT_VISION_PROMPT = 'Transcribe the content of this image (text, diagrams, tables, code, etc.) into structured, faithful Markdown format.';
  const NO_TEXT_RULE = 'If the image has no text, diagram, table or code worth transcribing (for example a photo of scenery or people), answer with exactly ' +
    NO_TEXT_ANSWER + ' and nothing else.';

  function visionPromptWithNoText(prompt) {
    return (String(prompt || '').trim() || DEFAULT_VISION_PROMPT) + '\n\n' + NO_TEXT_RULE;
  }

  // The whole answer is that word (a model may quote it, bold it, put it in a code block or add a full stop); an answer that only
  // mentions it is a transcription.
  function isNoTextAnswer(text) {
    const s = String(text || '').replace(/[`*"'\u300c\u300d\s]/g, '').replace(/[.\u3002!]+$/, '');
    return /^no[_-]?text$/i.test(s);
  }

  // The answer was NO_TEXT: the waiting text becomes the picture, kept as a file next to the note like a pasted picture is (the same
  // folder, the same link). A failure puts the note back as it was and says so.
  async function putImageInsteadOfText(reqId, info) {
    const img = info.noTextImage;
    const done = (status, error) => finishLlmTask(reqId, info, status, error);
    try {
      if (!(window.backend && window.backend.saveAsset)) throw new Error(t('fanchorImportUnavailable'));
      const noteDir = await getNoteDir(getTab(info.tabId));
      const res = await window.backend.saveAsset(noteDir, assetExtForMime(img.mimeType), img.base64);
      const target = (res && (res.relPath || res.fileUrl)) || '';
      if (!target) throw new Error('no path');
      const safe = window.FileAnchor && window.FileAnchor.encodeLinkTarget ? window.FileAnchor.encodeLinkTarget(target) : target;
      applyAnchorReplacement(info.tabId, info.anchorId, `![image](${safe})`, info.baseline);
      done('completed');
      showMessage(t('pasteImageNoText'), 4000);
    } catch (err) {
      applyAnchorReplacement(info.tabId, info.anchorId, '', info.baseline); // the waiting text goes, the note is as it was
      done('failed', String((err && err.message) || err));
      showMessage(t('pasteImageSaveFailed', { error: String((err && err.message) || err) }), 5000, { important: true });
    }
  }

  async function triggerClipboardImageOCR(imageFileOrBlob, targetEditor) {
    const target = targetEditor
      ? { editor: targetEditor, tab: getTab(getTabIdForEditor(targetEditor)) }
      : getActivePaneTarget();
    const editor = target.editor;
    let imgData = null;

    if (imageFileOrBlob) {
      imgData = await convertBlobToBase64(imageFileOrBlob);
    } else {
      imgData = await getClipboardImage();
    }

    if (!imgData) {
      showMessage(t('noImageClipboard'), 3000);
      return;
    }

    const curTab = target.tab;
    if (!editor || !curTab) return;

    const reqId = genReqId('vision_');
    const anchorId = `[${uniqueAnchorLabel(curTab.id, t('ocrTranscribingAnchor', { target: visionTargetLabel() }))}]`;

    const insertPos = editor.selectionEnd;
    editor.setSelectionRange(insertPos, insertPos);
    const insertion = `\n\n${anchorId}\n\n`;
    insertTextWithUndo(insertion, editor);
    curTab.content = editor.value;
    curTab.isDirty = true;
    renderTabs();
    if (editor === editorSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: '',
      // the picture, until the answer comes: a picture with nothing to read is put in as a picture (putImageInsteadOfText)
      noTextImage: { base64: imgData.base64, mimeType: imgData.mimeType },
      listed: true // in the task panel (finishLlmTask settles it), where it can be cancelled
    });

    updateLLMIndicator();

    // The status bar counts the image being read ("AI working (1)"), so the task panel lists it too, with a way to stop waiting.
    if (window.TaskManager && window.TaskManager.addTask) {
      window.TaskManager.addTask({
        id: reqId,
        type: 'llm',
        agent: 'LLM',
        instruction: anchorId.slice(1, -1),
        onCancel: () => cancelImageRead(reqId)
      });
    }

    if (window.backend && window.backend.queryVisionAsync) {
      window.backend.queryVisionAsync(reqId, visionPromptWithNoText(config.vision.prompt), imgData.base64, imgData.mimeType, JSON.stringify(config.vision));
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `### 画像解析マークダウン (Gemini Flash Lite)\n\n- 解析テキスト完了`, '');
      }, 3000);
    }
  }

  // Stops waiting for an image being read (cancel in the task panel). Like cancelLlmTask: the request cannot be aborted on the Go side,
  // so it is forgotten; the waiting text goes with the line breaks it came with, and the late answer finds nothing waiting for it.
  function cancelImageRead(reqId, opts) {
    const info = pendingLLMRequests.get(reqId);
    if (!info || !info.listed) return false;
    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    const text = getTabText(info.tabId);
    const whole = info.persistedText || '';
    const landOn = whole && text !== null && text.indexOf(whole) !== -1 ? whole : info.anchorId;
    if (text !== null && text.indexOf(landOn) !== -1) applyAnchorReplacement(info.tabId, landOn, '', info.baseline);
    finishLlmTask(reqId, info, 'canceled');
    if (!(opts && opts.silent)) showMessage(t('llmTaskCanceled'), 2500);
    return true;
  }

  // A request that waits in the note ("[Generating the Mermaid diagram...]") is listed in the task panel, with a way to stop waiting: the
  // request itself cannot be aborted on the Go side, so stopping forgets it, takes the waiting text out, and the late answer is thrown away
  // (see cancelImageRead and the pendingLLMRequests guard of __onLLMResult).
  function listCancellableRequest(reqId, anchorId) {
    if (!(window.TaskManager && window.TaskManager.addTask)) return;
    window.TaskManager.addTask({
      id: reqId,
      type: 'llm',
      agent: 'LLM',
      instruction: String(anchorId).replace(/^\[|\]$/g, ''),
      onCancel: () => cancelImageRead(reqId)
    });
  }

  function insertCancellableLLMAnchor({
    reqId,
    anchorId,
    tab,
    selectionStart,
    selectionEnd,
    prefix = '\n\n',
    targetEditor,
    extraRequestInfo
  }) {
    const editor = targetEditor || (typeof getActiveEditor === 'function' ? getActiveEditor() : editorEl);
    if (!editor) return;
    const isSecondary = typeof editorSecondary !== 'undefined' && editorSecondary && editor === editorSecondary;
    const insertion = `${prefix}${anchorId}\n\n`;
    editor.setSelectionRange(selectionStart, selectionEnd);
    insertTextWithUndo(insertion, editor);

    tab.content = editor.value;
    tab.isDirty = true;
    renderTabs();
    if (isSecondary) {
      updateSecondaryLineNumbers();
    } else {
      if (typeof cachedLineCount !== 'undefined') cachedLineCount = 0;
      updateLineNumbers();
    }
    updateStatusBar();

    if (isSecondary) {
      if (typeof activeTabId !== 'undefined' && tab.id === activeTabId && editorEl && editorEl.value !== editor.value) {
        mirrorEditorText(editorEl, editor);
        if (typeof cachedLineCount !== 'undefined') cachedLineCount = 0;
        updateLineNumbers();
        if (typeof isPreviewMode !== 'undefined' && isPreviewMode) renderPreview();
      }
    } else {
      if (typeof isPreviewMode !== 'undefined' && isPreviewMode) renderPreview();
      if (typeof isSplitMode !== 'undefined' && isSplitMode && typeof secondaryTabId !== 'undefined' && secondaryTabId === tab.id) {
        if (typeof secondaryViewMode !== 'undefined' && secondaryViewMode === 'preview') {
          renderSecondaryPreview();
        } else if (typeof editorSecondary !== 'undefined' && editorSecondary && editorSecondary.value !== editor.value) {
          mirrorEditorText(editorSecondary, editor);
          updateSecondaryLineNumbers();
        }
      }
    }

    registerPendingLLMRequest(reqId, Object.assign({
      tabId: tab.id,
      anchorId: anchorId,
      persistedText: insertion,
      persistRestore: ''
    }, extraRequestInfo, {
      listed: true // in the task panel, where it can be cancelled (listCancellableRequest)
    }));
    listCancellableRequest(reqId, anchorId);

    updateLLMIndicator();
  }

  let cachedNerveState = null;

  async function ensureNerveState() {
    if (cachedNerveState) return cachedNerveState;
    if (!window.NerveRouter) return { nerves: [], meta: { version: 1, nerves: {} }, version: 1 };
    try {
      if (window.backend && typeof window.backend.getNerveState === 'function') {
        const res = await window.backend.getNerveState();
        const meta = window.NerveRouter.parseMeta(res && res.metaJson);
        const nerves = window.NerveRouter.parseNerveTsv((res && res.tsv) || '', meta);
        cachedNerveState = { nerves, meta, version: meta.version || 1 };
        return cachedNerveState;
      }
    } catch (e) {
      console.warn('getNerveState failed:', e);
    }
    return { nerves: [], meta: { version: 1, nerves: {} }, version: 1 };
  }

  function recordNerveFired(injectedNerves) {
    if (!cachedNerveState || !window.NerveRouter || !Array.isArray(injectedNerves) || injectedNerves.length === 0) return;
    const firedIds = new Set(injectedNerves.map((n) => (typeof n === 'string' ? n : n && n.id)).filter(Boolean));
    if (firedIds.size === 0) return;
    const nowIso = new Date().toISOString();
    const meta = cachedNerveState.meta || { version: cachedNerveState.version || 1, nerves: {} };
    if (!meta.nerves || typeof meta.nerves !== 'object') meta.nerves = {};
    for (let i = 0; i < cachedNerveState.nerves.length; i++) {
      const n = cachedNerveState.nerves[i];
      if (firedIds.has(n.id)) {
        n.last_fired_at = nowIso;
        if (!meta.nerves[n.id]) meta.nerves[n.id] = {};
        meta.nerves[n.id].last_fired_at = nowIso;
      }
    }
    cachedNerveState.meta = meta;
    if (window.backend && typeof window.backend.saveNerveState === 'function') {
      try {
        const tsv = window.NerveRouter.serializeNerveTsv(cachedNerveState.nerves);
        Promise.resolve(window.backend.saveNerveState(tsv, JSON.stringify(meta))).catch((e) => {
          console.warn('saveNerveState failed:', e);
        });
      } catch (e) {
        console.warn('saveNerveState failed:', e);
      }
    }
  }

  function resolveSlotForCfg(cfg) {
    const tcfg = cfg || (config && config.text) || {};
    const provider = String(tcfg.provider || '').toLowerCase();
    const model = String(tcfg.model || '').toLowerCase();
    if (provider === 'syki-lite' || model.includes('syki-lite')) {
      if (model.includes('v4') || model.includes('v5')) return '4';
      return '3';
    }
    return 'C';
  }

  function resolveActiveSlot() {
    return resolveSlotForCfg(config && config.text);
  }

  async function applyNerveRoutingToPrompt(opts) {
    const o = opts || {};
    const basePrompt = String(o.promptPayload || '');
    if (!window.NerveRouter) {
      return { promptPayload: basePrompt, injectedNerves: [], nerveVersion: null, slot: '' };
    }
    const state = await ensureNerveState();
    const scrapDir = (config && config.scraps && config.scraps.scrapDir) || '';
    const tabKind = window.EditLedger ? window.EditLedger.classifyTabKind(o.tabPath || '', scrapDir) : 'note';
    const sel = window.NerveRouter.routeAndSelect({
      nerves: state.nerves,
      op: o.op || 'ask',
      tabKind,
      text: `${o.instruction || ''}\n${o.targetText || ''}`,
      explicitSlot: o.explicitSlot || undefined,
      defaultSlot: o.defaultSlot || resolveActiveSlot(),
    });
    const hasRag = Array.isArray(o.ragChunks) && o.ragChunks.length > 0;
    const promptPayload = (sel.injectionText || hasRag)
      ? window.NerveRouter.injectBeforeUserQuery({
          ragChunks: o.ragChunks,
          injectionText: sel.injectionText,
          userQuery: basePrompt,
        })
      : basePrompt;
    return {
      promptPayload,
      injectedNerves: sel.injectedNerves,
      nerveVersion: state.version,
      slot: sel.slot,
    };
  }

  // Register a pending LLM request together with its watchdog timer.
  // Per-request watchdog timer so stalled LLM calls always settle cleanly.
  function registerPendingLLMRequest(reqId, info) {
    pendingLLMRequests.set(reqId, info);
    clearPendingLLMTimer(reqId);
    llmRequestTimers.set(reqId, setTimeout(() => {
      llmRequestTimers.delete(reqId);
      if (!pendingLLMRequests.has(reqId)) return;
      // Resolve through the normal result path so the anchor is restored /
      // replaced and the indicator clears exactly as on a backend error.
      window.__onLLMResult(reqId, '', t('llmTimeout'));
    }, LLM_REQUEST_TIMEOUT_MS));
  }

  function clearPendingLLMTimer(reqId) {
    if (llmRequestTimers.has(reqId)) {
      clearTimeout(llmRequestTimers.get(reqId));
      llmRequestTimers.delete(reqId);
    }
  }

  const AI_ACTIVITY_LOG_KEY = 'syki_ai_activity_log_v1';
  const AI_ACTIVITY_LOG_MAX = 30;

  function getLLMSecurityMeta(reqId, info) {
    const isVision = typeof reqId === 'string' && (reqId.startsWith('vision_') || reqId.startsWith('ocr_'));
    const activeCfg = isVision ? (config && config.vision) : ((config && (config.text || config.llm)) || {});
    const modelName = (info && info.model) || (activeCfg && activeCfg.model) || '';
    const baseUrl = String((info && info.baseUrl) || (activeCfg && activeCfg.baseUrl) || '').toLowerCase();
    const isLocal = baseUrl.startsWith('syki-lite://') || baseUrl.startsWith('syki-diagram://') || baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1');
    let secLabel = '';
    if (isLocal) {
      secLabel = t('llmSecLocal') || 'Local';
    } else {
      const pii = (config && config.piiMask) || {};
      const loadedPii = window.PiiMasker && typeof window.localStorage !== 'undefined'
        ? window.PiiMasker.loadMaskSettings(window.localStorage)
        : null;
      const masterOn = loadedPii ? loadedPii.enabled !== false : pii.enabled !== false;
      const g = (loadedPii && loadedPii.groups) || pii;
      const piiOn = masterOn && (g.key !== false || g.entities !== false || g.contact !== false || g.id !== false || g.fin !== false || g.tech !== false);
      secLabel = piiOn ? (t('llmSecPiiOn') || 'PII Masked') : (t('llmSecPiiOff') || 'PII Off');
    }
    return { modelName, secLabel };
  }

  function loadAiActivityLogs() {
    try {
      const raw = localStorage.getItem(AI_ACTIVITY_LOG_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function sanitizePiiSummaryForLog(summary) {
    if (!summary || typeof summary !== 'object') return null;
    const total = Number(summary.total) || 0;
    if (total <= 0) return null;
    const categories = {};
    if (summary.categories && typeof summary.categories === 'object') {
      const keys = Object.keys(summary.categories);
      for (let i = 0; i < keys.length; i++) {
        const k = String(keys[i]).toLowerCase();
        const c = Number(summary.categories[keys[i]]) || 0;
        if (k && c > 0) categories[k] = c;
      }
    }
    return {
      total,
      categories,
      mode: summary.mode === 'auto' ? 'auto' : 'ask'
    };
  }

  function recordAiActivity(reqId, reqInfo, resultText, errorText) {
    try {
      const list = loadAiActivityLogs();
      const { modelName, secLabel } = getLLMSecurityMeta(reqId, reqInfo);
      const kind = String(reqId || '').split('_')[0] || 'llm';
      const detail = errorText
        ? String(errorText).trim().slice(0, 300)
        : String(resultText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      const entry = {
        ts: Date.now(),
        kind,
        model: modelName || '-',
        security: secLabel || '-',
        ok: !errorText,
        detail
      };
      const safePii = sanitizePiiSummaryForLog(reqInfo && reqInfo.piiSummary);
      if (safePii) {
        entry.pii = safePii;
      }
      list.unshift(entry);
      localStorage.setItem(AI_ACTIVITY_LOG_KEY, JSON.stringify(list.slice(0, AI_ACTIVITY_LOG_MAX)));
    } catch (_) { /* ignore storage quota */ }
  }

  function openAiActivityLogModal() {
    const existing = document.getElementById('ai-activity-log-modal');
    if (existing) {
      if (typeof existing._closeModal === 'function') existing._closeModal();
      else existing.remove();
    }
    const logs = loadAiActivityLogs();
    const overlay = document.createElement('div');
    overlay.id = 'ai-activity-log-modal';
    overlay.className = 'modal-backdrop';
    const box = document.createElement('div');
    box.className = 'modal-card ai-activity-modal-card';
    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h2');
    heading.textContent = t('aiHistoryModalTitle') || 'AI Activity & Error Log';
    const btnRow = document.createElement('div');
    btnRow.className = 'modal-header-actions';
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn-secondary btn-sm';
    clearBtn.textContent = t('aiHistoryClear') || 'Clear';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn-icon modal-close';
    const closeLabel = t('aiHistoryClose') || 'Close';
    closeBtn.title = closeLabel;
    closeBtn.setAttribute('aria-label', closeLabel);
    closeBtn.textContent = '✕';
    btnRow.appendChild(clearBtn);
    btnRow.appendChild(closeBtn);
    header.appendChild(heading);
    header.appendChild(btnRow);

    const body = document.createElement('div');
    body.className = 'modal-body ai-activity-modal-body';

    const renderList = (items) => {
      body.innerHTML = '';
      if (!items.length) {
        const empty = document.createElement('div');
        empty.style.opacity = '0.75';
        empty.style.fontSize = '12px';
        empty.style.padding = '16px 4px';
        empty.textContent = t('aiHistoryEmpty') || 'No AI activity recorded yet.';
        body.appendChild(empty);
        return;
      }
      items.forEach((item) => {
        const row = document.createElement('div');
        row.style.border = '1px solid var(--border-color)';
        row.style.borderRadius = '6px';
        row.style.padding = '8px 10px';
        row.style.fontSize = '12px';
        const top = document.createElement('div');
        top.style.display = 'flex';
        top.style.justifyContent = 'space-between';
        top.style.gap = '8px';
        top.style.marginBottom = '4px';
        top.style.fontWeight = '600';
        const timeStr = new Date(item.ts || Date.now()).toLocaleTimeString();
        const statusStr = item.ok ? (t('aiHistoryStatusOk') || 'OK') : (t('aiHistoryStatusErr') || 'Error');
        const left = document.createElement('span');
        left.textContent = `${timeStr} · ${item.kind} · ${item.model} · ${item.security}`;
        const right = document.createElement('span');
        right.className = `ai-activity-status ${item.ok ? 'is-ok' : 'is-error'}`;
        right.textContent = statusStr;
        top.appendChild(left);
        top.appendChild(right);
        row.appendChild(top);
        if (item.pii && typeof item.pii === 'object' && Number(item.pii.total) > 0) {
          const piiLine = document.createElement('div');
          piiLine.className = 'ai-activity-pii-summary';
          piiLine.style.fontSize = '11px';
          piiLine.style.opacity = '0.82';
          piiLine.style.marginBottom = '4px';
          const modeLabel = item.pii.mode === 'auto' ? t('piiLogModeAuto') : t('piiLogModeAsk');
          const breakdown = formatPiiCategoryBreakdown(item.pii.categories);
          piiLine.textContent = t('piiLogMaskedSummary', {
            mode: modeLabel,
            details: breakdown || String(item.pii.total)
          });
          row.appendChild(piiLine);
        }
        const detail = document.createElement('div');
        detail.style.opacity = '0.88';
        detail.style.whiteSpace = 'pre-wrap';
        detail.style.wordBreak = 'break-word';
        detail.textContent = item.detail || '-';
        row.appendChild(detail);
        body.appendChild(row);
      });
    };
    renderList(logs);

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    const closeModal = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    };
    overlay._closeModal = closeModal;
    clearBtn.addEventListener('click', () => {
      try { localStorage.removeItem(AI_ACTIVITY_LOG_KEY); } catch (_) {}
      renderList([]);
      if (typeof window !== 'undefined' && window.A11y && typeof window.A11y.announce === 'function') {
        window.A11y.announce(t('aiHistoryEmpty') || 'No AI activity recorded yet.', 'polite', document);
      }
    });
    closeBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
    document.addEventListener('keydown', onKey);
    box.appendChild(header);
    box.appendChild(body);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
  }

  function updateLLMIndicator() {
    if (pendingLLMRequests.size === 0) {
      statLlmIndicator.classList.add('hidden');
    } else {
      statLlmIndicator.classList.remove('hidden');
      const entries = Array.from(pendingLLMRequests.entries());
      const [lastReqId, lastInfo] = entries[entries.length - 1] || [];
      const { modelName, secLabel } = getLLMSecurityMeta(lastReqId, lastInfo);
      const baseText = t('llmProcessingWithCount', { count: pendingLLMRequests.size });
      const meta = [modelName, secLabel].filter(Boolean).join(' · ');
      statLlmText.textContent = meta ? `${baseText} [${meta}]` : baseText;
    }
  }

  async function getClipboardImage() {
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith('image/')) {
              const blob = await item.getType(type);
              return await convertBlobToBase64(blob);
            }
          }
        }
      }
    } catch (err) {
      console.warn('Clipboard image access error:', err);
    }
    return null;
  }

  function convertBlobToBase64(blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        resolve({
          base64: reader.result,
          mimeType: blob.type || 'image/png'
        });
      };
      reader.readAsDataURL(blob);
    });
  }

  // markdownOnly: for free-form answers, where an untagged or ```text fence may be a real code
  // block the user asked for. Only a wrapper explicitly tagged markdown/md is removed.
  function stripMarkdownCodeFences(text, markdownOnly) {
    if (!text || typeof text !== 'string') return text;
    let s = text.trim();
    if (!s.startsWith('```')) return s;

    const lines = s.split('\n');
    if (lines.length < 2) return s;

    const firstLine = lines[0].trim();
    const lastLine = lines[lines.length - 1].trim();

    if (firstLine.startsWith('```') && lastLine === '```') {
      const lang = firstLine.replace(/^```/, '').trim().toLowerCase();
      const isMarkdownTag = lang === 'markdown' || lang === 'md';
      if (isMarkdownTag || (!markdownOnly && (lang === '' || lang === 'text'))) {
        const inner = lines.slice(1, lines.length - 1);
        if (markdownOnly && !fencesAreNested(inner)) return s;
        return inner.join('\n').trim();
      }
    }
    return s;
  }

  // False when the first line's fence is closed early and another block follows
  // ("```markdown ... ``` prose ```python ... ```"): that is two blocks, not a wrapper.
  function fencesAreNested(innerLines) {
    let open = false;
    for (const line of innerLines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('```')) continue;
      if (open && trimmed !== '```') return false;
      open = !open;
    }
    return !open;
  }

  function cleanAICorrectionResult(rawText) {
    if (!rawText) return '';
    let s = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (s.includes('<think>')) {
      s = s.substring(0, s.indexOf('<think>'));
    }
    s = s.trim();

    const introPatterns = [
      /^Here is the corrected text:\s*/i,
      /^Corrected text:\s*/i,
      /^Corrected version:\s*/i,
      /^Here's the corrected text:\s*/i,
      /^修正後のテキスト[：:]\s*/,
      /^修正結果[：:]\s*/,
      /^修正後[：:]\s*/
    ];
    for (const pat of introPatterns) {
      s = s.replace(pat, '').trim();
    }

    s = stripMarkdownCodeFences(s);

    s = s.trim();
    if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
        (s.startsWith('「') && s.endsWith('」') && s.length >= 2)) {
      s = s.slice(1, -1).trim();
    }
    return s;
  }

  // Global callback invoked by Go when background LLM finishes
  // An error line can carry the API key: the address of a cloud request holds it. Every error text passes through here before it
  // is shown, written into a note or kept in the task list. The keys in the settings are removed wherever they appear.
  function redactLlmSecrets(text) {
    if (!text || !window.LlmError || typeof window.LlmError.redact !== 'function') return text;
    const secrets = [];
    Object.keys(config).forEach((group) => {
      const entry = config[group];
      if (entry && typeof entry === 'object' && typeof entry.apiKey === 'string' && entry.apiKey) secrets.push(entry.apiKey);
    });
    return window.LlmError.redact(text, secrets);
  }

  // An error in words for a note or a toast: the kind of failure in the UI language ("Can't reach ..."), not the raw line the
  // client produced (Japanese text with an address in it). A failure that fits no kind keeps its own (redacted) one-line text.
  function plainLlmError(errorText, cfg) {
    if (errorText === t('llmTimeout') || errorText === t('llmEmptyAnswer')) return errorText; // our own words are plain already
    const failure = describeLlmFailure(errorText, cfg);
    if (failure.kind !== 'other') return failure.summary;
    return window.LlmError ? window.LlmError.oneLine(errorText, 300) : String(errorText || '').replace(/\s+/g, ' ').trim().substring(0, 300);
  }

  const SYKI_DIAGRAM_COMPILE_ERROR_PREFIX = '__SYKI_DIAGRAM_COMPILE_ERROR__:';

  function isSykiDiagramConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    const provider = String(cfg.provider || '').trim().toLowerCase();
    const baseUrl = String(cfg.baseUrl || '').trim().toLowerCase();
    const model = String(cfg.model || '').trim().toLowerCase();
    return provider === 'syki-diagram' || baseUrl.startsWith('syki-diagram://') || model === 'syki-diagram';
  }

  // The settings of the model a request went to: a local diagram request reports on syki-diagram,
  // an image read by the vision model reports on config.vision, and image generation reports on config.image.
  function llmConfigOf(reqId, reqInfo) {
    if (reqInfo && reqInfo.llmCfg) return reqInfo.llmCfg;
    if (reqInfo && reqInfo.isSykiDiagram) {
      if (window.SykiDiagram && typeof window.SykiDiagram.buildForcedConfig === 'function') {
        return window.SykiDiagram.buildForcedConfig();
      }
      return { provider: 'syki-diagram', baseUrl: 'syki-diagram://local', model: 'syki-diagram' };
    }
    if (String(reqId).startsWith('vision_')) return config.vision;
    if (String(reqId).startsWith('img_')) return config.image;
    return config.text;
  }

  window.__onLLMResult = function (reqId, resultText, errorText, meta) {
    const reqInfo = pendingLLMRequests.get(reqId);
    if (!reqInfo) return;
    errorText = redactLlmSecrets(errorText);

    pendingLLMRequests.delete(reqId);
    clearPendingLLMTimer(reqId);
    updateLLMIndicator();
    recordAiActivity(reqId, reqInfo, resultText, errorText);

    const targetTab = getTab(reqInfo.tabId);
    if (!targetTab) {
      finishLlmTask(reqId, reqInfo, 'canceled');
      return;
    }

    let cleanedResult = resultText || '';
    cleanedResult = cleanedResult.replace(/<think>[\s\S]*?<\/think>/gi, '');
    if (cleanedResult.includes('<think>')) {
      cleanedResult = cleanedResult.substring(0, cleanedResult.indexOf('<think>'));
    }
    cleanedResult = cleanedResult.trim();
    if (!errorText && reqInfo.piiMappings && reqInfo.piiMappings.length > 0 && window.PiiMasker) {
      if (typeof window.PiiMasker.unmaskTextWithReport === 'function') {
        const report = window.PiiMasker.unmaskTextWithReport(cleanedResult, reqInfo.piiMappings);
        cleanedResult = report.restoredText;
        const hasMissing = Array.isArray(report.missingTokens) && report.missingTokens.length > 0;
        const hasCorrupted = Array.isArray(report.corruptedTokens) && report.corruptedTokens.length > 0;
        if ((hasMissing || hasCorrupted) && typeof showMessage === 'function') {
          const warnMsg = formatPiiUnmaskWarning(report, reqInfo.piiMappings);
          if (warnMsg) showMessage(warnMsg, 5500, { important: true });
        }
      } else {
        cleanedResult = window.PiiMasker.unmaskText(cleanedResult, reqInfo.piiMappings);
      }
    }

    // A picture with nothing to read: it goes into the note as a picture, not as a description of it.
    if (reqInfo.noTextImage && !errorText && isNoTextAnswer(cleanedResult)) {
      putImageInsteadOfText(reqId, reqInfo);
      return;
    }

    let isRollback = false;
    if (reqInfo.isCorrection) {
      cleanedResult = cleanAICorrectionResult(cleanedResult);
      if (errorText || !cleanedResult || cleanedResult.trim() === '') {
        // Zero Data Loss: safely rollback to the original text
        cleanedResult = reqInfo.originalText || '';
        isRollback = true;
      }
    } else if (reqInfo.isRewrite) {
      // Same Zero Data Loss guarantee as isCorrection above: this also replaces a
      // selection in place (Ctrl+K), so a failed/empty rewrite must restore the
      // original text rather than leave the anchor or blank it out.
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
      if (errorText || !cleanedResult || cleanedResult.trim() === '') {
        cleanedResult = reqInfo.originalText || '';
        isRollback = true;
      } else if (reqInfo.originalText && reqInfo.originalText.trim() !== '') {
        // Successful rewrite: archive original text to a unique MD file in history folder
        try {
          const pad = (n) => String(n).padStart(2, '0');
          const now = new Date();
          const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
          const archive = window.FileAnchor && window.FileAnchor.archivePaths({
            tabPath: reqInfo.tabPath,
            tabTitle: reqInfo.tabTitle,
            scrapDir: reqInfo.scrapDir,
            dirName: config.general && config.general.rewriteHistoryDir,
            stamp: stamp
          });
          if (!archive) {
            // No folder to keep it in (a note with no file and no scrap folder): say so rather than write it to wherever the app runs.
            showMessage(t('historyArchiveFailed', { error: 'no folder' }), 5000, { important: true });
          } else if (window.backend && typeof window.backend.saveFile === 'function') {
            const histHeader = `# History: ${reqInfo.tabTitle || archive.fileName}\n- Archived: ${now.toLocaleString()}\n- Source: ${reqInfo.tabPath || '(Unsaved Note)'}\n\n---\n\n`;
            // The call answers later (it is a bound Go function), and a failure must not leave a link to nothing unsaid.
            Promise.resolve(window.backend.saveFile(archive.fullPath, histHeader + reqInfo.originalText, reqInfo.tabEncoding || 'UTF-8'))
              .then((res) => { if (res && res.Success === false) throw new Error('not saved'); })
              .catch((err) => showMessage(t('historyArchiveFailed', { error: String((err && err.message) || err) }), 6000, { important: true }));
            const shouldInsertLink = config.general ? (config.general.rewriteHistoryLink !== false) : true;
            const isMultiLineBlock = (reqInfo.originalText && reqInfo.originalText.includes('\n')) ||
              (cleanedResult && cleanedResult.includes('\n'));
            if (shouldInsertLink) {
              if (isMultiLineBlock) {
                // a block: the link stands on a line of its own under it
                const linkTitle = t('historyArchiveLink', { file: archive.fileName }) || `📜 History: ${archive.fileName}`;
                cleanedResult += `\n\n[${linkTitle}](${archive.linkTarget})`;
              } else {
                // one line: the link follows it on the same line (a line of its own would add two lines to a one-line rewrite)
                const shortTitle = t('historyArchiveLinkShort') || '📜 History';
                cleanedResult += ` [${shortTitle}](${archive.linkTarget})`;
              }
            }
          }
        } catch (histErr) {
          console.warn('Failed to archive rewrite original text:', histErr);
        }
      }
    } else if (reqId.startsWith('vision_') || reqId.startsWith('ocr_')) {
      cleanedResult = stripMarkdownCodeFences(cleanedResult);
    } else if (reqInfo.isSykiDiagram && !errorText) {
      let diagramCompileOk = true;
      if (window.SykiDiagram && typeof window.SykiDiagram.compileOutput === 'function') {
        const compiled = window.SykiDiagram.compileOutput(cleanedResult, {
          flowDirection: config.general && config.general.mermaidFlowDirection
        });
        if (!compiled || !compiled.ok) {
          diagramCompileOk = false;
          const warnings = Array.isArray(compiled && compiled.warnings) && compiled.warnings.length > 0
            ? compiled.warnings.join(', ')
            : 'compile_failed';
          const snippet = cleanedResult
            ? (window.LlmError ? window.LlmError.oneLine(cleanedResult, 180) : String(cleanedResult).replace(/\s+/g, ' ').trim().slice(0, 180))
            : '';
          errorText = snippet
            ? `${SYKI_DIAGRAM_COMPILE_ERROR_PREFIX}syki-diagram (${warnings}): ${snippet}`
            : `${SYKI_DIAGRAM_COMPILE_ERROR_PREFIX}syki-diagram (${warnings})`;
          cleanedResult = '';
        } else {
          cleanedResult = compiled.markdown;
        }
      } else {
        cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
      }
      if (diagramCompileOk && reqInfo.openPreviewOnComplete && targetTab.id === activeTabId) {
        setTimeout(() => {
          if (!isPreviewMode && !(isSplitMode && secondaryViewMode === 'preview' && secondaryTabId === targetTab.id)) {
            openPreviewToSide(targetTab.id);
          } else if (isSplitMode && secondaryViewMode === 'preview') {
            updateSecondaryPane();
          } else if (isPreviewMode) {
            renderPreview();
          }
        }, 0);
      }
    } else if (reqId.startsWith('mermaid_') && !errorText) {
      // the usual slips of the AI (fence tagged ```timeline, a label with parentheses, ...) are put right by rule (mermaid_repair.js)
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
    } else {
      cleanedResult = stripMarkdownCodeFences(cleanedResult, true);
    }

    // An answer with nothing in it (blank, or only a <think> block) is a failure, not "inserted": it used to leave the blank lines
    // the waiting text had around it and say the answer was inserted. A rewrite / correction already restores its text above.
    // A task goes down the failure path (the ask bar shows it with Retry); a plain request just has its waiting text taken out.
    // A page asked for from a model comes back in a fence (```html). When it is all the note is going to hold, the fence is taken off: the note
    // is the page itself (it is shown as a page, and saved as .html it is one).
    if (reqInfo.isTask && !errorText && !reqInfo.isCorrection && !reqInfo.isRewrite) {
      const page = unwrapFencedHtmlDocument(cleanedResult);
      const live = page !== null ? getTabText(reqInfo.tabId) : null;
      if (live !== null && live.split(reqInfo.anchorId).join('').trim() === '') cleanedResult = page.trim();
    }

    const emptyAnswer = !errorText && !cleanedResult && !reqInfo.isCorrection && !reqInfo.isRewrite;
    if (emptyAnswer && reqInfo.isTask) errorText = t('llmEmptyAnswer');

    const reqCfg = llmConfigOf(reqId, reqInfo);
    const shouldRestoreNonTask = !reqInfo.isTask && !reqInfo.isCorrection && !reqInfo.isRewrite &&
      (emptyAnswer || (!!errorText && (!!reqInfo.restoreOnError || !!reqInfo.isSykiDiagram)));
    let replacement = reqInfo.isTask
      ? llmTaskReplacement(reqInfo, cleanedResult, errorText, reqCfg)
      : (shouldRestoreNonTask
        ? ''
        : ((errorText && !reqInfo.isCorrection && !reqInfo.isRewrite) ? `[${t('llmError')}${plainLlmError(errorText, reqCfg)}]` : cleanedResult));

    // What the answer lands on is the waiting text (the whole insertion, with its line breaks, when nothing is to be written).
    let landOn = reqInfo.anchorId;
    const liveText = getTabText(reqInfo.tabId);
    if (shouldRestoreNonTask) {
      replacement = '';
      const whole = reqInfo.persistedText || `\n\n${reqInfo.anchorId}\n\n`;
      if (liveText !== null && liveText.indexOf(whole) !== -1) landOn = whole;
    }
    // A pure restore (a failed or empty answer puts the person's own text back, or nothing) has nothing to do once the waiting text
    // is gone from the note (Ctrl+Z took it out, and with it the request's reason to write): appending would duplicate the line.
    const restoreOnly = isRollback || (reqInfo.isTask && !!errorText && !!reqInfo.restoreOnError) || shouldRestoreNonTask;
    const nothingToRestore = restoreOnly && liveText !== null && liveText.indexOf(landOn) === -1;
    if (!nothingToRestore) applyAnchorReplacement(reqInfo.tabId, landOn, replacement, reqInfo.baseline);
    if (!nothingToRestore && !errorText && !isRollback && !emptyAnswer && typeof reqInfo.onResultApplied === 'function') {
      try { reqInfo.onResultApplied(replacement); } catch (_) {}
    }
    if (!nothingToRestore && window.EditLedger && config.general && config.general.editLedger === true) {
      const cfg = reqCfg;
      const edEl = reqInfo.tabId === activeTabId ? editorEl : (isSplitMode && reqInfo.tabId === secondaryTabId ? editorSecondary : null);
      const liveAfter = edEl ? edEl.value : '';
      const piiMappingsSnapshot = Array.isArray(reqInfo.piiMappings) ? reqInfo.piiMappings.slice().sort((a, b) => ((b && b.original ? b.original.length : 0) - (a && a.original ? a.original.length : 0))) : [];
      const ledgerSanitize = (s) => {
        let out = String(s || '');
        if (!out) return out;
        for (let i = 0; i < piiMappingsSnapshot.length; i++) {
          const m = piiMappingsSnapshot[i];
          if (m && m.original && (m.token || m.placeholder)) out = out.split(m.original).join(m.token || m.placeholder);
        }
        if (window.PiiMasker && typeof window.PiiMasker.maskText === 'function') {
          try {
            const customDict = typeof window.localStorage !== 'undefined' && typeof window.PiiMasker.loadDictionary === 'function'
              ? window.PiiMasker.loadDictionary(window.localStorage)
              : [];
            out = window.PiiMasker.maskText(out, { customEntries: customDict }).maskedText;
          } catch (_) {}
        }
        return out;
      };
      window.EditLedger.trackLanding({
        enabled: true,
        reqId: reqId,
        reqInfo: reqInfo,
        aiOutput: replacement,
        isRollback: isRollback,
        landingIdx: liveAfter && replacement ? liveAfter.indexOf(replacement) : -1,
        modelId: (cfg && cfg.model) || '',
        scrapDir: (config.scraps && config.scraps.scrapDir) || '',
        editor: edEl,
        sanitize: ledgerSanitize,
        sink: (line) => window.backend && window.backend.appendEditLedger && window.backend.appendEditLedger(line),
      });
    }
    // The note the answer went into is not one the person is looking at (they moved to another note while it was out): it is said by name,
    // and the note is autosaved (nothing else would start that: the text was not typed). It stays where it was, the screen does not move.
    const notViewedTitle = (reqInfo.tabId !== activeTabId && !(isSplitMode && reqInfo.tabId === secondaryTabId)) ? (targetTab.title || '') : '';
    if (notViewedTitle && !nothingToRestore && !errorText && typeof armAutoSave === 'function') armAutoSave(targetTab);
    // The task list gets the same plain words as the note and the toast, not the raw line (Japanese text, a Go error, an address).
    finishLlmTask(reqId, reqInfo, errorText ? 'failed' : 'completed', errorText ? plainLlmError(errorText, reqCfg) : undefined);

    // The ask / rewrite bars show a failure themselves (plain words, Retry, AI settings) instead of a toast.
    if (errorText && typeof reqInfo.onFailure === 'function') {
      let handled = false;
      try {
        handled = reqInfo.onFailure(errorText) === true;
      } catch (e) {
        console.warn('LLM onFailure failed:', e);
      }
      if (handled) return;
    }

    if (meta && meta.suppressToast) {
      return;
    }

    const elsewhere = () => t('llmInsertedInOther', { title: notViewedTitle });
    const completionToastOpts = reqInfo.keepInteractiveToast ? { quiet: true } : undefined;
    if (reqInfo.isCorrection) {
      if (isRollback) {
        showMessage(t('aiCorrectionRestored'), 4000);
      } else {
        showMessage(notViewedTitle ? elsewhere() : t('aiCorrectionSuccess'), 3000, completionToastOpts);
      }
    } else if (reqInfo.isRewrite) {
      if (isRollback) {
        showMessage(t('aiCorrectionRestored'), 4000);
      } else {
        showMessage(notViewedTitle ? elsewhere() : t('rewriteSuccess'), 3000, completionToastOpts);
      }
    } else if (errorText) {
      showMessage(`${t('llmError')}${plainLlmError(errorText, reqCfg)}`, 5000, { important: true });
    } else if (emptyAnswer) {
      showMessage(`${t('llmError')}${t('llmEmptyAnswer')}`, 5000, { important: true });
    } else {
      showMessage(notViewedTitle ? elsewhere() : t('llmResponseInserted'), 3000, completionToastOpts);
    }
  };

  // One native file dialog at a time. The dialogs are shown on the window's own thread: while one is being built or is
  // open, that thread serves nothing else, so a further click on Save / Open waits in the host and opens one more dialog
  // the moment the first is closed ("pressed Save a few times, got a few dialogs"). This script runs in another process and
  // is not held up, so it drops the extra requests itself. A dropped request reads as "cancelled" to every caller
  // (undefined), the same as closing the dialog.
      // @syki-bundle-body-end

      Object.defineProperties(SykiApp, {
        lastInCodeBlock: { get() { return lastInCodeBlock; }, set(v) { lastInCodeBlock = v; }, enumerable: true, configurable: true },
        imeSyncTimer: { get() { return imeSyncTimer; }, set(v) { imeSyncTimer = v; }, enumerable: true, configurable: true },
        isComposing: { get() { return isComposing; }, set(v) { isComposing = v; }, enumerable: true, configurable: true },
        localAiCapsCache: { get() { return localAiCapsCache; }, set(v) { localAiCapsCache = v; }, enumerable: true, configurable: true },
        localAiCapsFetchedAt: { get() { return localAiCapsFetchedAt; }, set(v) { localAiCapsFetchedAt = v; }, enumerable: true, configurable: true },
        cachedNerveState: { get() { return cachedNerveState; }, set(v) { cachedNerveState = v; }, enumerable: true, configurable: true },
        syncCodeBlockIMEModeNow: { get() { return syncCodeBlockIMEModeNow; }, enumerable: true, configurable: true },
        syncCodeBlockIMEMode: { get() { return syncCodeBlockIMEMode; }, enumerable: true, configurable: true },
        handleZenkakuGuardOnCompositionEnd: { get() { return handleZenkakuGuardOnCompositionEnd; }, enumerable: true, configurable: true },
        offerEnglishRetype: { get() { return offerEnglishRetype; }, enumerable: true, configurable: true },
        acceptImeSuggestion: { get() { return acceptImeSuggestion; }, enumerable: true, configurable: true },
        hasNonWhitespaceAfterCaretOnLine: { get() { return hasNonWhitespaceAfterCaretOnLine; }, enumerable: true, configurable: true },
        checkImeSuggestion: { get() { return checkImeSuggestion; }, enumerable: true, configurable: true },
        acceptGhostSuggestion: { get() { return acceptGhostSuggestion; }, enumerable: true, configurable: true },
        acceptGhostWord: { get() { return acceptGhostWord; }, enumerable: true, configurable: true },
        isAutocompleteCloudEndpoint: { get() { return isAutocompleteCloudEndpoint; }, enumerable: true, configurable: true },
        triggerAutocompleteDebounced: { get() { return triggerAutocompleteDebounced; }, enumerable: true, configurable: true },
        LLM_KEY_HOSTS: { get() { return LLM_KEY_HOSTS; }, enumerable: true, configurable: true },
        isLlmConfigured: { get() { return isLlmConfigured; }, enumerable: true, configurable: true },
        getTabText: { get() { return getTabText; }, enumerable: true, configurable: true },
        finishLlmTask: { get() { return finishLlmTask; }, enumerable: true, configurable: true },
        llmTaskReplacement: { get() { return llmTaskReplacement; }, enumerable: true, configurable: true },
        isCloudEndpoint: { get() { return isCloudEndpoint; }, enumerable: true, configurable: true },
        getActivePiiMaskConfig: { get() { return getActivePiiMaskConfig; }, enumerable: true, configurable: true },
        extractLayer2PiiSpansAsync: { get() { return extractLayer2PiiSpansAsync; }, enumerable: true, configurable: true },
        computePayloadFnv1a64: { get() { return computePayloadFnv1a64; }, enumerable: true, configurable: true },
        formatPiiDestinationLabel: { get() { return formatPiiDestinationLabel; }, enumerable: true, configurable: true },
        showPiiConfirmModalAsync: { get() { return showPiiConfirmModalAsync; }, enumerable: true, configurable: true },
        formatStructuredBackendError: { get() { return formatStructuredBackendError; }, enumerable: true, configurable: true },
        buildPiiCategorySummary: { get() { return buildPiiCategorySummary; }, enumerable: true, configurable: true },
        formatPiiCategoryCountLabel: { get() { return formatPiiCategoryCountLabel; }, enumerable: true, configurable: true },
        formatPiiCategoryBreakdown: { get() { return formatPiiCategoryBreakdown; }, enumerable: true, configurable: true },
        switchPiiConfirmModeToAsk: { get() { return switchPiiConfirmModeToAsk; }, enumerable: true, configurable: true },
        formatPiiUnmaskWarning: { get() { return formatPiiUnmaskWarning; }, enumerable: true, configurable: true },
        showPiiFailClosedNotice: { get() { return showPiiFailClosedNotice; }, enumerable: true, configurable: true },
        preparePromptWithPiiMaskAsync: { get() { return preparePromptWithPiiMaskAsync; }, enumerable: true, configurable: true },
        LOCAL_AI_CAPS_TTL_MS: { get() { return LOCAL_AI_CAPS_TTL_MS; }, enumerable: true, configurable: true },
        invalidateLocalAiCapabilitiesCache: { get() { return invalidateLocalAiCapabilitiesCache; }, enumerable: true, configurable: true },
        getLocalAiCapabilitiesAsync: { get() { return getLocalAiCapabilitiesAsync; }, enumerable: true, configurable: true },
        resolveRoutedTextModelAsync: { get() { return resolveRoutedTextModelAsync; }, enumerable: true, configurable: true },
        dispatchProtectedQueryLLM: { get() { return dispatchProtectedQueryLLM; }, enumerable: true, configurable: true },
        startLlmTask: { get() { return startLlmTask; }, enumerable: true, configurable: true },
        buildLlmRequestConfig: { get() { return buildLlmRequestConfig; }, enumerable: true, configurable: true },
        dispatchLlmToBackend: { get() { return dispatchLlmToBackend; }, enumerable: true, configurable: true },
        cancelLlmTask: { get() { return cancelLlmTask; }, enumerable: true, configurable: true },
        cancelRewriteRequest: { get() { return cancelRewriteRequest; }, enumerable: true, configurable: true },
        visionTargetLabel: { get() { return visionTargetLabel; }, enumerable: true, configurable: true },
        NO_TEXT_ANSWER: { get() { return NO_TEXT_ANSWER; }, enumerable: true, configurable: true },
        DEFAULT_VISION_PROMPT: { get() { return DEFAULT_VISION_PROMPT; }, enumerable: true, configurable: true },
        NO_TEXT_RULE: { get() { return NO_TEXT_RULE; }, enumerable: true, configurable: true },
        visionPromptWithNoText: { get() { return visionPromptWithNoText; }, enumerable: true, configurable: true },
        isNoTextAnswer: { get() { return isNoTextAnswer; }, enumerable: true, configurable: true },
        putImageInsteadOfText: { get() { return putImageInsteadOfText; }, enumerable: true, configurable: true },
        triggerClipboardImageOCR: { get() { return triggerClipboardImageOCR; }, enumerable: true, configurable: true },
        cancelImageRead: { get() { return cancelImageRead; }, enumerable: true, configurable: true },
        listCancellableRequest: { get() { return listCancellableRequest; }, enumerable: true, configurable: true },
        insertCancellableLLMAnchor: { get() { return insertCancellableLLMAnchor; }, enumerable: true, configurable: true },
        ensureNerveState: { get() { return ensureNerveState; }, enumerable: true, configurable: true },
        recordNerveFired: { get() { return recordNerveFired; }, enumerable: true, configurable: true },
        resolveSlotForCfg: { get() { return resolveSlotForCfg; }, enumerable: true, configurable: true },
        resolveActiveSlot: { get() { return resolveActiveSlot; }, enumerable: true, configurable: true },
        applyNerveRoutingToPrompt: { get() { return applyNerveRoutingToPrompt; }, enumerable: true, configurable: true },
        registerPendingLLMRequest: { get() { return registerPendingLLMRequest; }, enumerable: true, configurable: true },
        clearPendingLLMTimer: { get() { return clearPendingLLMTimer; }, enumerable: true, configurable: true },
        AI_ACTIVITY_LOG_KEY: { get() { return AI_ACTIVITY_LOG_KEY; }, enumerable: true, configurable: true },
        AI_ACTIVITY_LOG_MAX: { get() { return AI_ACTIVITY_LOG_MAX; }, enumerable: true, configurable: true },
        getLLMSecurityMeta: { get() { return getLLMSecurityMeta; }, enumerable: true, configurable: true },
        loadAiActivityLogs: { get() { return loadAiActivityLogs; }, enumerable: true, configurable: true },
        sanitizePiiSummaryForLog: { get() { return sanitizePiiSummaryForLog; }, enumerable: true, configurable: true },
        recordAiActivity: { get() { return recordAiActivity; }, enumerable: true, configurable: true },
        openAiActivityLogModal: { get() { return openAiActivityLogModal; }, enumerable: true, configurable: true },
        updateLLMIndicator: { get() { return updateLLMIndicator; }, enumerable: true, configurable: true },
        getClipboardImage: { get() { return getClipboardImage; }, enumerable: true, configurable: true },
        convertBlobToBase64: { get() { return convertBlobToBase64; }, enumerable: true, configurable: true },
        stripMarkdownCodeFences: { get() { return stripMarkdownCodeFences; }, enumerable: true, configurable: true },
        fencesAreNested: { get() { return fencesAreNested; }, enumerable: true, configurable: true },
        cleanAICorrectionResult: { get() { return cleanAICorrectionResult; }, enumerable: true, configurable: true },
        redactLlmSecrets: { get() { return redactLlmSecrets; }, enumerable: true, configurable: true },
        plainLlmError: { get() { return plainLlmError; }, enumerable: true, configurable: true },
        SYKI_DIAGRAM_COMPILE_ERROR_PREFIX: { get() { return SYKI_DIAGRAM_COMPILE_ERROR_PREFIX; }, enumerable: true, configurable: true },
        isSykiDiagramConfig: { get() { return isSykiDiagramConfig; }, enumerable: true, configurable: true },
        llmConfigOf: { get() { return llmConfigOf; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
