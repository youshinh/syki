// syki feature module: ai (extracted from frontend/js/app.js)
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.ai = function register_ai(SykiApp) {
    with (SykiApp) {
  // @syki-feature-body-start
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

  isComposing = false;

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

  // --- Ask Bar (Ctrl+L): ask the built-in LLM about the selection, the current line or the whole note ---
  let currentInlinePromptContext = null;

  // What the bar acts on: the selection, else the current line, else (on a blank line) the whole note.
  function resolveAskTarget(text, start, end) {
    if (end > start) {
      const selected = text.substring(start, end).trim();
      if (selected) return { kind: 'selection', text: selected, start: start, end: end };
    }
    const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = text.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.substring(lineStart, lineEnd).trim();
    if (line) return { kind: 'line', text: line, start: lineStart, end: lineEnd };
    const whole = text.trim();
    if (whole) return { kind: 'note', text: whole, start: 0, end: text.length };
    return { kind: 'none', text: '', start: start, end: end };
  }

  // Where the answer goes: the end of the target's last line (the caret's line when the target is the whole note).
  function askInsertPos(text, target, caret) {
    let from = caret;
    if (target.kind !== 'note' && target.kind !== 'none') {
      from = (target.end > target.start && text.charAt(target.end - 1) === '\n') ? target.end - 1 : target.end;
    }
    const nl = text.indexOf('\n', from);
    return nl === -1 ? text.length : nl;
  }

  function askTargetLabel(target) {
    if (target.kind === 'selection') return t('askTargetSelection', { count: target.text.length });
    if (target.kind === 'line') return t('askTargetLine');
    if (target.kind === 'note') return t('askTargetNote');
    return t('askTargetNone');
  }

  function isAskBarOpen() {
    return !!inlinePromptBar && !inlinePromptBar.classList.contains('hidden');
  }

  // How much of the top and the bottom of `el` the header and the status bar cover (they are overlays, css/chrome.css). {0, 0} when
  // the overlay module is not there (a page without the bars).
  function overlayInsets(el) {
    try {
      return window.ChromeOverlay ? window.ChromeOverlay.insets(el) : { top: 0, bottom: 0 };
    } catch (e) {
      return { top: 0, bottom: 0 };
    }
  }

  // Where a bar's top edge is when it sits at the top of the workspace: the bar's own computed `top` (the header bar's height and the gap
  // under it, css/chrome.css), so the number used to decide "does it cover the text" and the style sheet cannot disagree. It is read with
  // the bottom-edge class off (that class says top: auto, and a computed `top` of an auto-placed box is where it landed). NaN when the
  // page has no styles to ask (a test's mock document).
  function panelTopEdge(bar) {
    let wasAtBottom = false;
    let top = NaN;
    try {
      wasAtBottom = bar.classList.contains('panel-dock-bottom');
      if (wasAtBottom) bar.classList.remove('panel-dock-bottom');
      if (typeof getComputedStyle === 'function') top = parseFloat(getComputedStyle(bar).top);
    } catch (err) {
      top = NaN;
    }
    try {
      if (wasAtBottom) bar.classList.add('panel-dock-bottom');
    } catch (err) { /* nothing to put back on a mock */ }
    return top;
  }

  // Where a floating bar sits (docs/design/panel-template.md): 16px under the header, centred, 560px wide (all in the style sheet).
  // The one exception is a target near the top of the note: the bar then goes to the bottom edge so it never covers the text it is about.
  // Call with the bar already shown (its height is measured).
  function dockPanelBar(bar, editor, index) {
    if (!bar) return;
    bar.style.left = '';
    bar.style.top = '';
    bar.style.width = '';
    let bottom = false;
    try {
      if (editor && workspaceEl) {
        const coords = keepCoordsInView(getCharPixelCoords(index, editor), editor);
        const editorRect = editor.getBoundingClientRect();
        const workspaceRect = workspaceEl.getBoundingClientRect();
        const cursorY = (editorRect.top - workspaceRect.top) + (coords.top - editor.scrollTop);
        const lineHeight = Math.max(22, Math.round(currentFontSize * 1.6));
        // The bar's top edge is its own computed `top`; the header is an overlay over the top of the workspace, so when the style sheet
        // cannot be asked, its height plus the 16px gap stands in for it.
        const topEdge = panelTopEdge(bar);
        const barBottom = (Number.isFinite(topEdge) ? topEdge : overlayInsets(workspaceEl).top + 16) + (bar.offsetHeight || 74) + 8;
        bottom = cursorY < barBottom && cursorY + lineHeight > 0;
      }
    } catch (err) {
      console.warn('Failed to compute the target position for a panel bar:', err);
    }
    bar.classList.toggle('panel-dock-bottom', bottom);
    const bl = typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout;
    if (bl && typeof bl.recalculate === 'function') {
      bl.recalculate();
    } else if (typeof syncFloatingToastOffset === 'function') {
      syncFloatingToastOffset();
    }
  }

  // Ctrl+L / Ctrl+K: when focus leaves the bar (a click in the note, Tab away) it closes after a 0.4 s grace and a 0.2 s
  // fade, unless something was typed into it. Alt+Tab away does not count (panel_fade.js; docs/design/panel-template.md).
  // The microphone button of the ask / rewrite and command bars (js/bar_voice.js); set up with the command bar below.
  barVoice = null;
  let lastInlineBarVoiceAt = 0;

  let askBarFade = null;
  let inlinePromptBarA11y = null;
  let inlinePromptBarBound = false;
  let btnAiChoiceLite = null;
  let btnAiChoiceLocal = null;
  let btnAiChoiceCloud = null;
  let btnAiChoiceLater = null;
  let btnAiChoiceLiteCancel = null;
  let inlinePromptChoiceActions = null;
  let inlinePromptLiteProgress = null;
  let inlinePromptLiteStatus = null;
  let inlinePromptLiteBar = null;

  function bindInlinePromptBarOnce() {
    if (inlinePromptBarBound) return;
    const bar = document.getElementById('inline-prompt-bar');
    if (!bar) return;
    inlinePromptBarBound = true;
    inlinePromptBar = bar;
    inlinePromptBadge = document.getElementById('inline-prompt-badge');
    btnInlineDiagramMode = document.getElementById('btn-inline-diagram-mode');
    inlinePromptDiagramScope = document.getElementById('inline-prompt-diagram-scope');
    inlinePromptDiagramSetup = document.getElementById('inline-prompt-diagram-setup');
    inlinePromptDiagramActions = document.getElementById('inline-prompt-diagram-actions');
    btnInlineDiagramInstall = document.getElementById('btn-inline-diagram-install');
    btnInlineDiagramDismiss = document.getElementById('btn-inline-diagram-dismiss');
    inlinePromptDiagramProgress = document.getElementById('inline-prompt-diagram-progress');
    inlinePromptDiagramStatus = document.getElementById('inline-prompt-diagram-status');
    inlinePromptDiagramBar = document.getElementById('inline-prompt-diagram-bar');
    btnInlineDiagramCancel = document.getElementById('btn-inline-diagram-cancel');
    inlinePromptInput = document.getElementById('inline-prompt-input');
    inlinePromptTarget = document.getElementById('inline-prompt-target');
    inlinePromptHint = document.getElementById('inline-prompt-hint');
    btnInlinePromptSend = document.getElementById('btn-inline-prompt-send');
    inlinePromptSetup = document.getElementById('inline-prompt-setup');
    btnInlinePromptSetup = document.getElementById('btn-inline-prompt-setup');
    inlinePromptChoice = document.getElementById('inline-prompt-choice');
    inlinePromptError = document.getElementById('inline-prompt-error');
    inlinePromptErrorText = document.getElementById('inline-prompt-error-text');
    inlinePromptErrorDetail = document.getElementById('inline-prompt-error-detail');
    inlinePromptErrorDetails = document.getElementById('inline-prompt-error-details');
    btnInlinePromptRetry = document.getElementById('btn-inline-prompt-retry');
    btnInlinePromptErrorSettings = document.getElementById('btn-inline-prompt-error-settings');
    btnInlinePromptClose = document.getElementById('btn-inline-prompt-close');
    inlinePromptDest = document.getElementById('inline-prompt-dest');
    inlinePromptDestText = document.getElementById('inline-prompt-dest-text');
    inlinePromptConsent = document.getElementById('inline-prompt-consent');
    inlinePromptConsentText = document.getElementById('inline-prompt-consent-text');
    btnInlinePromptConsentAllow = document.getElementById('btn-inline-prompt-consent-allow');
    btnInlinePromptConsentCancel = document.getElementById('btn-inline-prompt-consent-cancel');
    btnAiChoiceLite = document.getElementById('btn-ai-choice-lite');
    btnAiChoiceLocal = document.getElementById('btn-ai-choice-local');
    btnAiChoiceCloud = document.getElementById('btn-ai-choice-cloud');
    btnAiChoiceLater = document.getElementById('btn-ai-choice-later');
    btnAiChoiceLiteCancel = document.getElementById('btn-ai-choice-lite-cancel');
    inlinePromptChoiceActions = document.getElementById('inline-prompt-choice-actions');
    inlinePromptLiteProgress = document.getElementById('inline-prompt-lite-progress');
    inlinePromptLiteStatus = document.getElementById('inline-prompt-lite-status');
    inlinePromptLiteBar = document.getElementById('inline-prompt-lite-bar');

    askBarFade = window.PanelFade && inlinePromptBar ? window.PanelFade.create(inlinePromptBar, {
      isOpen: isAskBarOpen,
      close: () => closeInlinePromptBar(),
      getValue: () => (inlinePromptInput ? inlinePromptInput.value : ''),
      isBusy: () => askErrorShown || askConsentShown || !!(barVoice && barVoice.busy('ask')),
      refocus: () => { if (inlinePromptInput) inlinePromptInput.focus(); }
    }) : null;

    if (typeof bindInlinePromptListeners === 'function') bindInlinePromptListeners();
    if (typeof bindInlineDiagramListeners === 'function') bindInlineDiagramListeners();
    if (barVoice && inlinePromptInput && inlinePromptBar) {
      barVoice.attach('ask', {
        input: inlinePromptInput, row: inlinePromptBar.querySelector('.inline-prompt-row'), send: btnInlinePromptSend,
        onText: () => { lastInlineBarVoiceAt = Date.now(); if (askBarFade && askBarFade.markTyped) askBarFade.markTyped(); }
      });
    }
  }

  async function ensureInlinePromptBarHydrated() {
    if (inlinePromptBarBound && inlinePromptBar) return inlinePromptBar;
    await ensureModalHydrated('inline-prompt-bar', 'partials/inline-prompt-bar.html', bindInlinePromptBarOnce, {
      container: 'workspace'
    });
    return inlinePromptBar;
  }

  // The editor showing a note, or null when the note is not on screen.
  function editorForTab(tabId) {
    const focused = getActiveEditor();
    if (getTabIdForEditor(focused) === tabId) return focused;
    if (tabId === activeTabId) return editorEl;
    if (isSplitMode && secondaryViewMode === 'editor' && tabId === secondaryTabId && editorSecondary) return editorSecondary;
    return null;
  }

  // ---- The bar's offsets and the note: the bar takes character offsets when it opens, the note can change before Enter ----

  // Where offset `off` of `oldText` is in `newText` when the two differ by one edit (typing, an answer landing): the text that
  // both start with and end with is found, what lies before the edit stays, what lies after it moves by the change in length.
  // -1 = the offset is inside the part that was changed.
  function offsetAfterEdit(oldText, newText, off) {
    if (oldText === newText) return off;
    const max = Math.min(oldText.length, newText.length);
    let head = 0;
    while (head < max && oldText.charCodeAt(head) === newText.charCodeAt(head)) head++;
    let tail = 0;
    while (tail < max - head && oldText.charCodeAt(oldText.length - 1 - tail) === newText.charCodeAt(newText.length - 1 - tail)) tail++;
    if (off <= head) return off;
    if (off >= oldText.length - tail) return off + (newText.length - oldText.length);
    return -1;
  }

  // The occurrence of `piece` in `text` nearest to `near` (-1: there is none).
  function nearestOccurrence(text, piece, near) {
    if (!piece) return -1;
    let best = -1;
    for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
      if (best === -1 || Math.abs(at - near) < Math.abs(best - near)) best = at;
      else if (at > near) break;
    }
    return best;
  }

  // [start, end) narrowed to the words inside it: what a rewrite replaces. The white space around them (the indentation of a list
  // item, the line break at the end of a selection) belongs to the note and stays where it is.
  function trimmedSpan(text, start, end) {
    const raw = text.substring(start, end);
    const lead = raw.length - raw.trimStart().length;
    const tail = raw.length - raw.trimEnd().length;
    if (lead + tail >= raw.length) return { start: start, end: start };
    return { start: start + lead, end: end - tail };
  }

  // Brings what the bar took when it opened (the target's offsets, where the answer goes) up to date with the note as it is now:
  // the target is found again by its own text, nearest to where it was. False when it is gone (the very text was edited): the
  // caller says so instead of writing the answer over whatever sits at the old offsets.
  function refreshAskContext(ctx, tab) {
    const editor = editorForTab(tab.id);
    const current = editor ? editor.value : (tab.content || '');
    const old = ctx.textAtOpen;
    if (typeof old !== 'string' || old === current) return true;
    const target = ctx.target;
    let caret = offsetAfterEdit(old, current, ctx.caret);
    if (caret < 0) caret = Math.min(ctx.caret, current.length);
    if (target.kind === 'note') {
      target.start = 0;
      target.end = current.length;
    } else if (target.kind === 'none') {
      target.start = caret;
      target.end = caret;
    } else {
      const raw = ctx.targetRaw || '';
      let near = offsetAfterEdit(old, current, target.start);
      if (near < 0) near = Math.min(target.start, current.length);
      const at = raw ? nearestOccurrence(current, raw, near) : near;
      if (at === -1) return false;
      target.start = at;
      target.end = at + raw.length;
    }
    ctx.caret = caret;
    ctx.insertPos = askInsertPos(current, target, caret);
    ctx.textAtOpen = current;
    return true;
  }

  const INLINE_REWRITE_PRESETS = [
    {
      value: '/chat',
      labelKey: 'askPresetChat',
      instruction: {
        en: 'Rewrite for business chat (such as Slack or Teams): lead with the main point, keep it concise, and use a natural conversational tone.',
        ja: 'SlackやTeamsなどのビジネスチャット向けに、結論ファースト・簡潔・自然な口語調で書き直してください。'
      }
    },
    {
      value: '/email',
      labelKey: 'askPresetEmail',
      instruction: {
        en: 'Rewrite as a polite, professional business email with an appropriate greeting, clear main point, and closing.',
        ja: '社外・社内向けの丁寧なビジネスメールの文体として、適切な敬語・挨拶・用件・締めの構成で書き直してください。'
      }
    },
    {
      value: '/summary',
      labelKey: 'askPresetSummary',
      instruction: {
        en: 'Summarize the key points concisely in at most 3 bullet points.',
        ja: '内容の最重要ポイントを3点以内の簡潔な箇条書きで要約してください。'
      }
    },
    {
      value: '/proofread',
      labelKey: 'askPresetProofread',
      instruction: {
        en: 'Proofread and fix typos, awkward phrasing, and grammatical errors into natural English while fully preserving the original meaning and nuance.',
        ja: '元の文意やニュアンスを完全に保ったまま、誤字脱字・不自然な表現・助詞の重複を整えて自然な日本語に校正してください。'
      }
    },
    {
      value: '/polite',
      labelKey: 'askPresetPolite',
      instruction: {
        en: 'Rewrite in a polite, respectful, and courteous tone.',
        ja: '相手に敬意と配慮が伝わる丁寧で柔らかな敬語表現に書き直してください。'
      }
    },
    {
      value: '/casual',
      labelKey: 'askPresetCasual',
      instruction: {
        en: 'Rewrite in a friendly, natural, and casual conversational tone.',
        ja: '親しみやすく自然でフランクな口語表現に書き直してください。'
      }
    },
    {
      value: '/markdown',
      labelKey: 'askPresetMarkdown',
      instruction: {
        en: 'Organize into a clear, logical Markdown structure using headings, bullet lists, and tables where helpful.',
        ja: 'Markdownの見出し、箇条書き、必要に応じて表形式を用いて論理的で読みやすい構造に整理してください。'
      }
    },
    {
      value: '/translate-en',
      labelKey: 'askPresetTranslateEn',
      instruction: {
        en: 'Translate into natural, idiomatic English suitable for business contexts. Output only the translation with no explanations.',
        ja: '自然でこなれた英語（ビジネスシーンでも通用する表現）に翻訳してください。解説は不要です。'
      }
    },
    {
      value: '/translate-ja',
      labelKey: 'askPresetTranslateJa',
      instruction: {
        en: 'Translate into natural, easy-to-read Japanese. Output only the translation with no explanations.',
        ja: '自然で読みやすい日本語に翻訳してください。解説は不要です。'
      }
    },
  ];

  function isJapanesePromptContext(text) {
    const hasJapanese = /[一-龠ぁ-んァ-ヶ]/.test(text || '');
    return hasJapanese || Boolean(config && config.general && config.general.language === 'ja');
  }

  function resolveInlineRewritePresetInstruction(preset, isJa) {
    if (!preset) return '';
    if (typeof preset.instruction === 'string') return preset.instruction;
    if (preset.instruction && typeof preset.instruction === 'object') {
      return isJa
        ? (preset.instruction.ja || preset.instruction.en || '')
        : (preset.instruction.en || preset.instruction.ja || '');
    }
    return '';
  }

  async function refreshInlinePromptSuggestions(filePath) {
    const datalist = document.getElementById('inline-prompt-suggestions');
    if (!datalist) return;
    datalist.innerHTML = '';

    // 1. Built-in rewrite presets
    INLINE_REWRITE_PRESETS.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p.value;
      opt.setAttribute('data-i18n', p.labelKey);
      opt.textContent = t(p.labelKey);
      datalist.appendChild(opt);
    });

    // 2. Discover skills from project and ~/.gemini/skills / ~/.claude/skills
    if (window.backend && typeof window.backend.getAvailableSkillsJSON === 'function') {
      try {
        const raw = await window.backend.getAvailableSkillsJSON(filePath || '');
        const skills = raw ? JSON.parse(raw) : [];
        if (Array.isArray(skills)) {
          const skillPrefix = t('askSkillPrefix');
          skills.forEach(s => {
            if (s && s.name && !INLINE_REWRITE_PRESETS.some(p => p.value === '/' + s.name)) {
              const opt = document.createElement('option');
              opt.value = '/' + s.name;
              opt.textContent = `${skillPrefix} ${s.name}${s.description ? ' (' + s.description + ')' : ''}`;
              datalist.appendChild(opt);
            }
          });
        }
      } catch (err) {
        console.warn('Failed to load available skills for datalist:', err);
      }
    }
  }

  // opts (all optional): { tabId, target: { text, start, end, kind? }, recordInstruction, onSubmit(instruction, ctx), mode }
  // Without onSubmit this is the quick ask: the answer lands below the target. With onSubmit the bar only collects
  // the instruction and hands it back (the caller writes the task line); ctx = { tabId, target, insertPos, recordInstruction }.
  // mode: 'rewrite' (Ctrl+K) replaces the target with the answer instead of inserting below it (see
  // executeInlinePromptQuery); it needs actual text to rewrite, so — unlike the default ask — it does not
  // fall back to the whole note or an empty line.
  function openInlinePromptBar(opts) {
    ensureFeature('ai').catch(() => {});
    clearGhostText();
    if (!inlinePromptBarBound || !inlinePromptBar) {
      return ensureInlinePromptBarHydrated().then(() => openInlinePromptBarSync(opts));
    }
    return openInlinePromptBarSync(opts);
  }

  function openInlinePromptBarSync(opts) {
    syncInlineDiagramToggleUi();
    if (!inlinePromptBar) return;
    const o = opts || {};
    const isRewrite = o.mode === 'rewrite';

    // The shortcut pressed again inside the open bar brings the caret back to it - unless the bar no longer matches what the person is
    // looking at: another note, another selection, or the other mode (Ctrl+K with the ask bar open). Then it opens again on the current
    // target; what was typed stays, and the banner of an earlier failure goes.
    let keptText = null;
    if (isAskBarOpen() && !o.tabId && !o.target && !o.onSubmit) {
      const held = currentInlinePromptContext;
      if (!held || held.onSubmit || !askBarOutdated(held, isRewrite ? 'rewrite' : 'ask')) {
        inlinePromptInput.focus();
        return;
      }
      keptText = inlinePromptInput.value;
    }

    const curTab = o.tabId ? getTab(o.tabId) : getActiveTab();
    if (!curTab) return;
    // Text typed into the command bar is not thrown away to make room (docs/design/panel-template.md: a panel with input stays open).
    if (cliBarHoldsText()) {
      showMessage(t('commandBarHasText'), 4000);
      if (cliFilterInput) cliFilterInput.focus();
      return;
    }
    // Without a model that can answer the bar still opens, with a way to fix that: a toast vanished and left nothing to click.
    const llmReady = isLlmConfigured(false);
    if (!llmReady && o.onSubmit) { isLlmConfigured(true); return; }

    const editor = editorForTab(curTab.id);
    const text = editor ? editor.value : (curTab.content || '');
    const start = editor ? editor.selectionStart : 0;
    const end = editor ? editor.selectionEnd : 0;

    let target;
    if (o.target && typeof o.target.text === 'string') {
      target = {
        kind: o.target.kind || 'selection',
        text: o.target.text,
        start: Number.isFinite(o.target.start) ? o.target.start : start,
        end: Number.isFinite(o.target.end) ? o.target.end : end
      };
    } else {
      target = resolveAskTarget(text, start, end);
    }

    if (isRewrite && (target.kind === 'note' || target.kind === 'none')) {
      showMessage(t('aiCorrectionNoText'), 3000);
      return;
    }

    currentInlinePromptContext = {
      tabId: curTab.id,
      target: target,
      insertPos: askInsertPos(text, target, end),
      // the note and the caret as they were now: executeInlinePromptQuery re-finds the target if the note changed before Enter
      textAtOpen: text,
      targetRaw: text.substring(target.start, target.end),
      caret: end,
      // where the note's own selection was: a later press of the shortcut that finds it elsewhere means a new target (askBarOutdated)
      seenStart: start,
      seenEnd: end,
      recordInstruction: !!o.recordInstruction,
      onSubmit: typeof o.onSubmit === 'function' ? o.onSubmit : null,
      mode: isRewrite ? 'rewrite' : 'ask',
      diagramMode: !isRewrite && !o.onSubmit && !!o.diagramMode
    };

    // Both bars float at the caret: an idle command bar makes room (one with text in it was dealt with above), a running one is left alone.
    if (cliFilterBar && !cliFilterBar.classList.contains('hidden') && !isCliFilterRunning && !isAiCliGenerating) {
      closeCliFilterBar();
    }

    if (askBarFade) askBarFade.reset();
    const wasAskOpen = isAskBarOpen();
    if (!wasAskOpen && inlinePromptBarA11y) inlinePromptBarA11y.rememberOpener();
    inlinePromptBar.classList.remove('hidden');
    if (barVoice) barVoice.refresh(); // the voice button shows when the setting and the page allow it
    inlinePromptBar.classList.toggle('inline-prompt-rewrite', isRewrite);
    syncInlinePromptBadgeA11y();
    if (!liteDownloading) setInlineLiteInstallUi({ active: false, statusText: '' });
    setInlinePromptError(null);
    setInlinePromptConsent(false);
    // The instruction typed before the bar was left for Settings (and the model fixed there) comes back once, for the same note and mode.
    const draft = askDraft;
    askDraft = null;
    const draftFits = !!draft && !o.onSubmit && !o.target && draft.tabId === curTab.id && draft.mode === (isRewrite ? 'rewrite' : 'ask') &&
      Date.now() - draft.at < ASK_DRAFT_MS;
    inlinePromptInput.value = keptText !== null ? keptText : (draftFits ? draft.text : '');
    if (inlinePromptInput.value && askBarFade && askBarFade.markTyped) askBarFade.markTyped(); // text that is back counts as typed
    if (inlinePromptTarget) {
      inlinePromptTarget.textContent = askTargetLabel(target);
      inlinePromptTarget.title = target.text.length > 300 ? target.text.substring(0, 300) + '...' : target.text;
    }
    if (inlinePromptHint) inlinePromptHint.textContent = t(isRewrite ? 'rewriteKeysHint' : (o.recordInstruction ? 'askRecordHint' : 'askKeysHint'));
    syncInlinePromptDiagramState();
    if (currentInlinePromptContext.diagramMode && diagramModelInstalled === null && typeof checkDiagramModelInstalled === 'function') {
      const openedCtx = currentInlinePromptContext;
      checkDiagramModelInstalled().then(() => {
        if (currentInlinePromptContext === openedCtx && openedCtx.diagramMode) {
          syncInlinePromptDiagramState();
        }
      }).catch(() => {});
    }

    // Every panel opens in the same place (top centre, 560px); it moves to the bottom edge only when the target would sit under it.
    dockPanelBar(inlinePromptBar, editor, (target.kind === 'selection' || o.target) ? target.end : start);
    refreshInlinePromptSuggestions(curTab ? curTab.path : '');
    if (!o.quiet) inlinePromptInput.focus(); // quiet: the bar follows the person to another note without taking the focus from it
  }

  function syncInlinePromptBadgeA11y() {
    if (!inlinePromptBadge) return;
    const held = currentInlinePromptContext;
    const isRewrite = !!(held && held.mode === 'rewrite');
    const locked = !!(held && held.onSubmit);
    const label = t(isRewrite ? 'badgeRewrite' : 'badgeAsk');
    inlinePromptBadge.textContent = label;
    inlinePromptBadge.disabled = locked;
    inlinePromptBadge.setAttribute('aria-pressed', isRewrite ? 'true' : 'false');
    if (locked) {
      inlinePromptBadge.removeAttribute('title');
      inlinePromptBadge.setAttribute('aria-label', label);
    } else {
      const hint = t('inlinePromptBadgeHint');
      inlinePromptBadge.title = hint;
      inlinePromptBadge.setAttribute('aria-label', label + ', ' + hint);
    }
  }

  // Toggles the open bar between Ask (Ctrl+L) and Rewrite (Ctrl+K) mode without losing typed prompt
  function toggleInlinePromptMode() {
    const held = currentInlinePromptContext;
    if (!isAskBarOpen() || !held || held.onSubmit) return;
    const newMode = held.mode === 'rewrite' ? 'ask' : 'rewrite';
    const curTab = getTab(held.tabId);
    if (!curTab) return;
    const editor = editorForTab(curTab.id);
    const text = editor ? editor.value : (curTab.content || '');
    let target = held.target;

    if (newMode === 'rewrite') {
      if (target.kind === 'note' || target.kind === 'none') {
        const start = editor ? editor.selectionStart : 0;
        const end = editor ? editor.selectionEnd : 0;
        const resolved = resolveAskTarget(text, start, end);
        if (resolved.kind === 'note' || resolved.kind === 'none') {
          showMessage(t('aiCorrectionNoText'), 3000);
          return;
        }
        target = resolved;
      }
    }

    held.mode = newMode;
    held.target = target;
    const isRewrite = newMode === 'rewrite';
    if (isRewrite) held.diagramMode = false;
    inlinePromptBar.classList.toggle('inline-prompt-rewrite', isRewrite);
    syncInlinePromptBadgeA11y();
    if (inlinePromptTarget) {
      inlinePromptTarget.textContent = askTargetLabel(target);
      inlinePromptTarget.title = target.text.length > 300 ? target.text.substring(0, 300) + '...' : target.text;
    }
    if (inlinePromptHint) inlinePromptHint.textContent = t(isRewrite ? 'rewriteKeysHint' : (held.recordInstruction ? 'askRecordHint' : 'askKeysHint'));
    syncInlinePromptDiagramState();
  }

  // True when the open bar's target is no longer the one a fresh open would take: another note is in the pane the person works in, the
  // shortcut asks for the other mode, or the note's selection is not where it was when the bar opened.
  function askBarOutdated(held, mode) {
    const tab = getActiveTab();
    if (!tab || held.tabId !== tab.id || held.mode !== mode) return true;
    const editor = editorForTab(tab.id);
    return !!editor && (editor.selectionStart !== held.seenStart || editor.selectionEnd !== held.seenEnd);
  }

  // Another note was brought into the pane the person works in: the open bar follows it (what was typed stays) instead of going on
  // about a note that is out of sight - Enter would send the old note's text and put the answer into a note nobody is looking at.
  // Called from selectTab / selectSecondaryTab; with no bar open it is one test.
  function followAskBarToActiveTab() {
    const held = currentInlinePromptContext;
    if (!isAskBarOpen() || !held || held.onSubmit) return;
    const tab = getActiveTab();
    if (!tab || tab.id === held.tabId) return;
    const finish = () => {
      // nothing to ask about in this note (a rewrite needs text): the old bar must not stay on
      if (currentInlinePromptContext === held) closeInlinePromptBar();
    };
    const res = openInlinePromptBar({ mode: held.mode === 'rewrite' ? 'rewrite' : undefined, quiet: true });
    if (res && typeof res.then === 'function') res.then(finish);
    else finish();
  }

  // The bar's text stays when it is left for Settings: it was typed for a note, and the way back is usually the same shortcut.
  const ASK_DRAFT_MS = 10 * 60 * 1000;
  let askDraft = null;
  function closeAskBarForSettings() {
    const held = currentInlinePromptContext;
    const typed = inlinePromptInput ? inlinePromptInput.value : '';
    closeInlinePromptBar();
    askDraft = (held && !held.onSubmit && typed.trim()) ? { tabId: held.tabId, mode: held.mode, text: typed, at: Date.now() } : null;
  }

  // A ready-made prompt from the palette: put in the input and counted as typed, so the bar does not fade away at the first click in
  // the note (panel_fade.js only counts input events, and a value set by the page raises none).
  function openAskBarWithPreset(text) {
    const apply = () => {
      if (!inlinePromptInput || !isAskBarOpen()) return;
      inlinePromptInput.value = text;
      if (askBarFade && askBarFade.markTyped) askBarFade.markTyped();
    };
    const res = openInlinePromptBar();
    if (res && typeof res.then === 'function') res.then(apply);
    else apply();
  }

  // True when the command bar is open with text in it that a close would lose (not a running or generating one: it is left alone).
  function cliBarHoldsText() {
    if (!cliFilterBar || cliFilterBar.classList.contains('hidden') || isCliFilterRunning || isAiCliGenerating) return false;
    if (cliBarFade && typeof cliBarFade.isTyped === 'function') return cliBarFade.isTyped();
    return !!(cliFilterInput && String(cliFilterInput.value || '').trim());
  }

  // The same for the ask / rewrite bar: typed text, a failure banner with its Retry, or the open question about a cloud host.
  function askBarHoldsText() {
    if (!isAskBarOpen()) return false;
    if (askErrorShown || askConsentShown) return true;
    if (askBarFade && typeof askBarFade.isTyped === 'function') return askBarFade.isTyped();
    return !!(inlinePromptInput && String(inlinePromptInput.value || '').trim());
  }

  // ---- Where the ask / rewrite text goes, and the one-time question for a cloud host (UX review I3) ----
  // The bar's context row says "-> Local Ollama (model)" or "-> model (cloud)". The first request to a cloud host asks once, in the bar;
  // general.cloudConsent keeps the answer per host ({ "host": "date allowed" }). Both read config.text, the model the ask and rewrite
  // bars use. A local model is never asked. Nothing here runs until the bar opens.

  // { kind: 'local' | 'cloud', host, model, ollama, consentKey } for config.text, or null when no model is set up (the setup banner
  // shows then). consentKey is what an answer is stored under: the host for https, "http://host" for plain http, so allowing
  // https://host never allows http://host (the key and the text would then travel unencrypted). A key without a scheme, which
  // is what every earlier answer was stored under, therefore stays an https answer; nothing is widened.
  function askDestination() {
    const cfg = config.text || {};
    const baseUrl = String(cfg.baseUrl || '').trim();
    const model = String(cfg.model || '').trim();
    if (!baseUrl || !model || !window.LlmError) return null;
    const host = window.LlmError.hostOf(baseUrl);
    const local = window.LlmError.isLocal(baseUrl);
    const consentKey = /^http:\/\//i.test(baseUrl) ? 'http://' + host : host;
    return { kind: local ? 'local' : 'cloud', host: host, model: model, ollama: local && /:11434$/.test(host), consentKey: consentKey };
  }

  function cloudConsentMap() {
    const c = config.general && config.general.cloudConsent;
    return (c && typeof c === 'object' && !Array.isArray(c)) ? c : {};
  }

  function cloudConsentGiven(host) {
    const c = cloudConsentMap();
    return Object.prototype.hasOwnProperty.call(c, host) && !!c[host];
  }

  // An older build keyed the answer on the URL's whole authority, "user:password@host". A key with an @ is never matched (the host
  // is credential-free now), never listed, and dropped the next time an answer is saved, so the password does not stay on show.
  function cloudConsentHosts() {
    const c = cloudConsentMap();
    return Object.keys(c).filter((h) => !!c[h] && h.indexOf('@') === -1).sort();
  }

  function rememberCloudConsent(host) {
    if (!config.general) config.general = {};
    const old = cloudConsentMap();
    const c = {};
    Object.keys(old).forEach((h) => { if (h.indexOf('@') === -1) c[h] = old[h]; });
    c[host] = new Date().toISOString().slice(0, 10);
    config.general.cloudConsent = c;
    return savePersistentConfig(); // a caller that goes on to send (Deep search) waits for the answer to be on disk
  }

  // True when the next ask / rewrite would leave for a cloud host the person has not allowed yet.
  function needsCloudConsent() {
    const dest = askDestination();
    return !!dest && dest.kind === 'cloud' && !cloudConsentGiven(dest.consentKey);
  }

  // show: false hides the line (no model set up, or the bar only collects a task instruction and the destination is decided later).
  function updateAskDestination(show) {
    const isPerRequestDiagram = Boolean(
      currentInlinePromptContext &&
      currentInlinePromptContext.diagramMode &&
      currentInlinePromptContext.mode !== 'rewrite' &&
      !currentInlinePromptContext.onSubmit
    );
    if (show && isPerRequestDiagram) {
      if (inlinePromptDest) {
        inlinePromptDest.classList.remove('hidden');
        inlinePromptDest.setAttribute('data-kind', 'local');
        if (inlinePromptDestText) {
          inlinePromptDestText.textContent = t('sykiDiagramDestLocal');
        }
        inlinePromptDest.title = t('sykiDiagramDestTitle');
      }
      return;
    }
    const dest = show ? askDestination() : null;
    if (inlinePromptDest) inlinePromptDest.classList.toggle('hidden', !dest);
    if (!dest || !inlinePromptDest) return;
    inlinePromptDest.setAttribute('data-kind', dest.kind);
    if (inlinePromptDestText) {
      inlinePromptDestText.textContent = t(dest.kind === 'cloud' ? 'askDestCloud' : (dest.ollama ? 'askDestLocalOllama' : 'askDestLocalServer'), { model: dest.model });
    }
    inlinePromptDest.title = t(dest.kind === 'cloud' ? 'askDestTitleCloud' : 'askDestTitleLocal', { host: dest.host });
  }

  let askConsentShown = false;
  let askConsentShownAt = 0;

  function setInlinePromptConsent(on) {
    askConsentShown = !!on;
    if (inlinePromptConsent) inlinePromptConsent.classList.toggle('hidden', !on);
    if (on) {
      const dest = askDestination();
      if (inlinePromptConsentText) inlinePromptConsentText.textContent = t('askConsentText', { host: dest ? dest.host : '' });
      askConsentShownAt = Date.now();
    }
  }

  function allowCloudConsent(evt) {
    // An Enter still held down from the request that raised the question must not answer it (a key press has detail 0).
    if (evt && evt.detail === 0 && Date.now() - askConsentShownAt < 350) return;
    const dest = askDestination();
    if (dest && dest.kind === 'cloud') rememberCloudConsent(dest.consentKey);
    setInlinePromptConsent(false);
    executeInlinePromptQuery();
  }

  function declineCloudConsent() {
    setInlinePromptConsent(false);
    if (inlinePromptInput) inlinePromptInput.focus();
  }

  // Settings > General: the hosts that were allowed, with a button to forget them all. Hidden while there are none.
  function renderCloudConsentRow() {
    const row = document.getElementById('cfg-cloud-consent-row');
    const list = document.getElementById('cfg-cloud-consent-hosts');
    if (!row || !list) return;
    const hosts = cloudConsentHosts();
    row.classList.toggle('hidden', hosts.length === 0);
    list.textContent = hosts.join(', ');
  }

  function setInlinePromptSetupState(needed) {
    if (inlinePromptSetup) inlinePromptSetup.classList.toggle('hidden', !needed);
    if (btnInlinePromptSend) btnInlinePromptSend.disabled = !!needed;
  }

  // The one-time model choice (first_run.js; docs/design/first-run.md, UX review A2): the first time the bar opens while no
  // text model is set up yet and no choice was made, it offers: install syki-lite, connect Ollama, use a cloud key, or later.
  // Clicking "Later" dismisses for the current session only; general.aiChoiceMade is persisted once the user saves a configured
  // model in Settings or runs an Ask AI query.
  let aiChoiceDismissedForSession = false;

  function aiChoiceNeeded() {
    if (aiChoiceDismissedForSession) return false;
    if (window.FirstRun) return !!window.FirstRun.shouldOfferAiChoice(config.general, config.text);
    if (config.general && config.general.aiChoiceMade) return false;
    const tcfg = config.text || {};
    return !String(tcfg.baseUrl || '').trim() && !String(tcfg.model || '').trim() && !String(tcfg.apiKey || '').trim();
  }

  function setInlinePromptChoiceState(on) {
    if (inlinePromptChoice) inlinePromptChoice.classList.toggle('hidden', !on);
  }

  // Persist general.aiChoiceMade once the user completes setup or runs an Ask AI query.
  function markAiChoiceMade() {
    aiChoiceDismissedForSession = true;
    setInlinePromptChoiceState(false);
    if (!config.general || config.general.aiChoiceMade === true) return;
    config.general.aiChoiceMade = true;
    savePersistentConfig();
  }

  const LOCAL_OR_UNSET_TEXT_PROVIDERS = new Set(['', 'custom', 'syki-lite', 'ollama', 'lmstudio']);

  function isTextModelUnset() {
    const textCfg = config && config.text;
    if (window.FirstRun && typeof window.FirstRun.isDefaultTextModel === 'function') {
      return window.FirstRun.isDefaultTextModel(textCfg);
    }
    if (!textCfg || typeof textCfg !== 'object') return true;
    return !String(textCfg.baseUrl || '').trim()
      && !String(textCfg.model || '').trim()
      && !String(textCfg.apiKey || '').trim();
  }

  function syncCloudQuickPickChips(providerValue) {
    const strip = document.getElementById('ai-cloud-quick-picks');
    if (!strip) return;
    const activeProv = String(providerValue || '').trim();
    strip.querySelectorAll('.ai-cloud-chip[data-provider]').forEach((chip) => {
      const matched = chip.getAttribute('data-provider') === activeProv;
      chip.classList.toggle('active', matched);
      chip.setAttribute('aria-pressed', matched ? 'true' : 'false');
    });
  }

  function setAiSetupIntentUi(intent) {
    const banner = document.getElementById('ai-setup-intent-banner');
    const strip = document.getElementById('ai-cloud-quick-picks');
    if (banner) {
      if (intent === 'local' || intent === 'cloud') {
        const key = intent === 'local' ? 'aiSetupBannerLocal' : 'aiSetupBannerCloud';
        banner.setAttribute('data-i18n', key);
        banner.textContent = t(key);
        banner.classList.remove('hidden');
      } else {
        banner.removeAttribute('data-i18n');
        banner.textContent = '';
        banner.classList.add('hidden');
      }
    }
    if (strip) {
      const showCloud = intent === 'cloud';
      strip.classList.toggle('hidden', !showCloud);
      if (showCloud) {
        const provSel = document.getElementById('cfg-text-provider');
        syncCloudQuickPickChips(provSel ? provSel.value : '');
      } else {
        syncCloudQuickPickChips('');
      }
    }
  }

  // Settings > AI with the connection card in view: when config.text is unset, 'local' preselects Ollama (filling
  // its base URL and default models), shows the local setup banner, and focuses #btn-fetch-models; 'cloud' shows
  // the cloud setup banner and quick-pick provider strip. When config.text is already configured, existing settings
  // are preserved and the guided banner/strip stay hidden.
  async function openAiModelsSettings(part) {
    closeAskBarForSettings();
    await openSettings('model');
    const provSel = document.getElementById('cfg-text-provider');
    const unset = isTextModelUnset();
    if (part === 'local' && typeof refreshLiteLocalUi === 'function') {
      refreshLiteLocalUi();
    }
    if (unset && part === 'local') {
      if (provSel) {
        provSel.value = 'ollama';
        provSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setAiSetupIntentUi('local');
    } else if (unset && part === 'cloud') {
      setAiSetupIntentUi('cloud');
    } else {
      setAiSetupIntentUi(null);
    }
    const anchor = (part === 'local' || part === 'cloud')
      ? ((provSel && provSel.closest && provSel.closest('.ai-frame-card')) || provSel || document.getElementById('cfg-base-url'))
      : document.getElementById('cfg-base-url');
    if (anchor) {
      for (let n = anchor; n; n = n.parentElement) {
        if (n.tagName === 'DETAILS') n.open = true;
      }
      const block = (anchor.classList && anchor.classList.contains('ai-frame-card'))
        ? anchor
        : (anchor.parentElement ? anchor.parentElement : anchor);
      if (typeof block.scrollIntoView === 'function') block.scrollIntoView({ block: 'start' });
    }
    // openSettings() moves focus to its first tab after 50 ms; the field the person asked for gets it after that.
    setTimeout(() => {
      if (unset && part === 'local') {
        const fetchBtn = document.getElementById('btn-fetch-models');
        if (fetchBtn) {
          fetchBtn.focus({ preventScroll: true });
          return;
        }
      }
      if (unset && part === 'cloud') {
        const firstChip = document.querySelector('#ai-cloud-quick-picks .ai-cloud-chip');
        if (firstChip) {
          firstChip.focus({ preventScroll: true });
          return;
        }
      }
      let targetId = 'cfg-base-url';
      if (part === 'local') {
        targetId = 'cfg-text-provider';
      } else if (part === 'cloud') {
        const curProv = provSel ? String(provSel.value || '').trim() : '';
        targetId = LOCAL_OR_UNSET_TEXT_PROVIDERS.has(curProv) ? 'cfg-text-provider' : 'cfg-api-key';
      }
      const field = document.getElementById(targetId);
      if (field) field.focus({ preventScroll: true });
    }, 80);
  }

  // What went wrong with an AI request, in words: { kind, summary, detail }. The raw line (Japanese, multi-line JSON at times)
  // is only the detail.
  // cfg: the model the request went to (config.text unless it was the image reader's).
  function describeLlmFailure(errorText, cfg) {
    const rawErr = String(errorText == null ? '' : errorText);
    if (rawErr.startsWith(SYKI_DIAGRAM_COMPILE_ERROR_PREFIX)) {
      const rawDetail = rawErr.slice(SYKI_DIAGRAM_COMPILE_ERROR_PREFIX.length);
      return {
        kind: 'diagram_compile',
        summary: t('sykiDiagramErrCompile'),
        detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(rawDetail), 300) : rawDetail
      };
    }
    if (isSykiDiagramConfig(cfg)) {
      if (errorText === t('llmEmptyAnswer')) {
        return {
          kind: 'diagram_compile',
          summary: t('sykiDiagramErrCompile'),
          detail: errorText
        };
      }
      const info = window.LlmError ? window.LlmError.classify(errorText) : { kind: 'other', status: null };
      return {
        kind: info.kind === 'other' ? 'diagram_runtime' : info.kind,
        summary: t('sykiDiagramErrRuntime'),
        detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(errorText), 300) : rawErr
      };
    }
    // The model answered, with nothing: not a connection or setup problem, so it has no kind of its own to sort into.
    if (errorText === t('llmEmptyAnswer')) return { kind: 'empty', summary: errorText, detail: errorText };
    const info = window.LlmError ? window.LlmError.classify(errorText) : { kind: 'other', status: null };
    const model = cfg || config.text;
    const baseUrl = (model && model.baseUrl) || '';
    const local = window.LlmError ? window.LlmError.isLocal(baseUrl) : true;
    const keys = {
      conn: local ? 'llmErrConnLocal' : 'llmErrConnCloud',
      auth: 'llmErrAuth',
      model: 'llmErrModel',
      timeout: 'llmErrTimeout',
      rate: 'llmErrRate',
      server: 'llmErrServer',
      other: 'llmErrOther'
    };
    const target = (window.LlmError ? window.LlmError.hostOf(baseUrl) : baseUrl) || 'localhost:11434';
    return {
      kind: info.kind,
      summary: t(keys[info.kind] || 'llmErrOther', { target: target, model: (model && model.model) || '', status: info.status || '' }),
      detail: window.LlmError ? window.LlmError.oneLine(redactLlmSecrets(errorText), 300) : String(errorText || '')
    };
  }

  let askErrorShown = false;
  let askErrorPiiFailClosed = false;
  function setInlinePromptError(failure) {
    askErrorShown = !!failure;
    askErrorPiiFailClosed = !!(failure && failure.isPiiFailClosed);
    if (!inlinePromptError) return;
    inlinePromptError.classList.toggle('hidden', !failure);
    if (failure) {
      setInlinePromptChoiceState(false); // a failure is shown alone, never next to the one-time choice
      if (inlinePromptErrorText) inlinePromptErrorText.textContent = failure.summary;
      const detailText = failure.detail || '';
      if (inlinePromptErrorDetail) inlinePromptErrorDetail.textContent = detailText;
      if (inlinePromptErrorDetails) {
        inlinePromptErrorDetails.open = false;
        inlinePromptErrorDetails.classList.toggle('hidden', !detailText);
      }
      if (btnInlinePromptErrorSettings) {
        btnInlinePromptErrorSettings.textContent = askErrorPiiFailClosed
          ? t('piiOpenPrivacyDetectorBtn')
          : t('askErrSettings');
      }
    } else {
      if (inlinePromptErrorDetails) inlinePromptErrorDetails.classList.remove('hidden');
      if (btnInlinePromptErrorSettings) btnInlinePromptErrorSettings.textContent = t('askErrSettings');
    }
  }

  // A failed ask / rewrite: the note is already back to how it was. Reopen the bar on the same target with the same
  // instruction so Retry is one press; when the person has moved on (another note, or a new bar is open) say it in a toast.
  // The toast for a failure that cannot reopen the bar (another bar is open, or another note is in front). It says what was asked: the
  // second failure in a row, or one that comes while something else is typed, would otherwise be a message about nobody's request.
  function askFailureToast(f, failure) {
    const what = String(f.instruction || (f.target && f.target.text) || '').replace(/\s+/g, ' ').trim();
    if (!what) return failure.summary;
    return t('askFailedNamed', { request: what.length > 40 ? what.substring(0, 40) + '...' : what, summary: failure.summary });
  }

  function showAskFailure(f) {
    const failure = describeLlmFailure(f.errorText, f.llmCfg);
    // "The note the person is in" is the one in the focused pane: with the right pane focused, that is not activeTabId (the left one).
    if (f.tabId !== getTabIdForEditor(getActiveEditor()) || isAskBarOpen()) {
      showMessage(askFailureToast(f, failure), 7000, { important: true });
      return true;
    }
    const editor = editorForTab(f.tabId);
    // The note may have moved on while the request waited (another answer landed above the target): the target is found again by its
    // own text, nearest to where it was, so Retry is about the same words. Gone (edited meanwhile): the bar opens on the caret as usual.
    let target = f.target;
    if (editor && target && editor.value.substring(target.start, target.end).trim() !== target.text) {
      const at = target.text ? nearestOccurrence(editor.value, target.text, target.start) : -1;
      target = at === -1 ? null : { kind: target.kind, text: target.text, start: at, end: at + target.text.length };
    }
    const sameText = !!(editor && target);
    const reopenOpts = sameText
      ? { tabId: f.tabId, target: target, mode: f.mode === 'rewrite' ? 'rewrite' : undefined }
      : {};
    if (f.diagramMode && f.mode !== 'rewrite') reopenOpts.diagramMode = true;
    const applyFailure = () => {
      if (!isAskBarOpen()) {
        showMessage(askFailureToast(f, failure), 7000, { important: true });
        return;
      }
      inlinePromptInput.value = f.instruction || '';
      setInlinePromptError(failure);
      inlinePromptInput.focus();
      const end = inlinePromptInput.value.length;
      try { inlinePromptInput.setSelectionRange(end, end); } catch (e) { /* not a text field in some tests */ }
    };
    const res = openInlinePromptBar(reopenOpts);
    if (res && typeof res.then === 'function') res.then(applyFailure);
    else applyFailure();
    return true;
  }

  function closeInlinePromptBar() {
    if (barVoice) barVoice.cancel('ask'); // Esc / closing: the recording and an answer on its way are thrown away
    if (askBarFade) askBarFade.cancel();
    setInlinePromptConsent(false);
    if (inlinePromptDiagramSetup) inlinePromptDiagramSetup.classList.add('hidden');
    if (inlinePromptDiagramScope) inlinePromptDiagramScope.classList.add('hidden');
    if (inlinePromptBar) inlinePromptBar.classList.add('hidden');
    if (typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout && typeof window.ChromeOverlay.bottomLayout.notifyClose === 'function') {
      window.ChromeOverlay.bottomLayout.notifyClose('inline-prompt-bar');
    }
    currentInlinePromptContext = null;
    syncInlineDiagramToggleUi();
    if (inlinePromptBarA11y) {
      inlinePromptBarA11y.restoreFocus(() => getActiveEditor());
    } else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  async function executeInlinePromptQuery(overrideOpts) {
    if (!currentInlinePromptContext) return;
    await ensureFeature('ai');

    const ctx = currentInlinePromptContext;
    const bypassIntentRouter = !!(overrideOpts && typeof overrideOpts === 'object' && overrideOpts.bypassIntentRouter === true) || !!ctx.bypassIntentRouter;
    const rawInstruction = inlinePromptInput.value.trim();
    let instruction = rawInstruction;
    let isDiagramRoute = false;
    let routedIntentMeta = null;
    const originalCtxSnapshot = {
      tabId: ctx.tabId,
      target: ctx.target ? Object.assign({}, ctx.target) : null,
      insertPos: ctx.insertPos,
      textAtOpen: ctx.textAtOpen,
      targetRaw: ctx.targetRaw,
      caret: ctx.caret,
      seenStart: ctx.seenStart,
      seenEnd: ctx.seenEnd,
      recordInstruction: !!ctx.recordInstruction,
      onSubmit: ctx.onSubmit || null,
      mode: 'ask',
      diagramMode: false,
      bypassIntentRouter: true
    };
    const runIntentOverride = (historyId, routedFrom, undoFn) => {
      if (typeof undoFn === 'function') {
        try { undoFn(); } catch (e) { console.warn('Intent override undo failed:', e); }
      }
      if (window.IntentRouter && typeof window.IntentRouter.recordCorrection === 'function') {
        window.IntentRouter.recordCorrection(historyId, 'ask_ai', {
          text: rawInstruction,
          route: routedFrom
        });
      }
      currentInlinePromptContext = Object.assign({}, originalCtxSnapshot, {
        target: originalCtxSnapshot.target ? Object.assign({}, originalCtxSnapshot.target) : null
      });
      if (inlinePromptInput) inlinePromptInput.value = rawInstruction;
      executeInlinePromptQuery({ bypassIntentRouter: true });
    };
    const forceSykiDiagram = !ctx.onSubmit && ctx.mode !== 'rewrite' && Boolean(ctx.diagramMode);
    if (forceSykiDiagram) {
      isDiagramRoute = true;
    }
    const curTab = getTab(ctx.tabId);
    if (!curTab) {
      closeInlinePromptBar();
      return;
    }

    // Resolve /command: built-in presets or /skill-name command
    const skillMatch = instruction.match(/^[/@]([a-zA-Z0-9_\-]+)(?:\s+([\s\S]*))?$/);
    if (skillMatch) {
      const commandPrefix = skillMatch[0].charAt(0);
      const skillName = skillMatch[1];
      const userPrompt = (skillMatch[2] || '').trim();
      const targetHint = (ctx.target && ctx.target.text) || '';
      const isJaCommand = isJapanesePromptContext(`${targetHint}\n${userPrompt}`);
      const preset = INLINE_REWRITE_PRESETS.find(p => p.value === '/' + skillName);
      if (preset) {
        const presetInstruction = resolveInlineRewritePresetInstruction(preset, isJaCommand);
        instruction = userPrompt
          ? (isJaCommand
            ? `${presetInstruction}\n\n【追加指示】: ${userPrompt}`
            : `${presetInstruction}\n\n[Additional Instruction]: ${userPrompt}`)
          : presetInstruction;
      } else {
        let skillInstruction = '';
        if (window.backend && typeof window.backend.getSkillInstruction === 'function') {
          try {
            skillInstruction = await window.backend.getSkillInstruction(curTab.path || '', skillName);
          } catch (e) {
            console.warn('Skill instruction load failed:', e);
          }
        }
        if (skillInstruction) {
          if (userPrompt) {
            instruction = isJaCommand
              ? `【スキル: ${skillName}】\n${skillInstruction}\n\n【指示】:\n${userPrompt}`
              : `[Skill: ${skillName}]\n${skillInstruction}\n\n[Instruction]:\n${userPrompt}`;
          } else {
            instruction = isJaCommand
              ? `【スキル: ${skillName}】\n${skillInstruction}`
              : `[Skill: ${skillName}]\n${skillInstruction}`;
          }
        } else {
          showMessage(t('askUnknownCommand', { command: `${commandPrefix}${skillName}` }), 4000);
          if (inlinePromptInput && typeof inlinePromptInput.focus === 'function') inlinePromptInput.focus();
          return;
        }
      }
    }

    // Intent Router (Decision Model + UI State + History): fast-route natural language before LLM checks
    if (!bypassIntentRouter && !forceSykiDiagram && !ctx.onSubmit && ctx.mode !== 'rewrite' && !skillMatch && rawInstruction && window.IntentRouter) {
      const routerEnabled = !!(config && config.action && config.action.enabled !== false && config.action.intentRouter !== false);
      if (routerEnabled) {
        const uiState = {
          source: (Date.now() - lastInlineBarVoiceAt < 8000) ? 'bar_voice' : 'bar_text',
          hasSelection: !!(ctx.target && ctx.target.kind === 'selection'),
          selectionChars: (ctx.target && ctx.target.text) ? ctx.target.text.length : 0,
          selectionPreview: (ctx.target && ctx.target.kind === 'selection') ? ctx.target.text.slice(0, 60) : '',
          activeFile: curTab.title || '',
          hasEditorContent: !!((typeof syncTabContent === 'function' ? syncTabContent(curTab) : (curTab.content || '')).trim()),
          rightPane: isSplitMode ? secondaryViewMode : 'closed',
          agentRunning: !!(btnAgentSide && btnAgentSide.classList.contains('has-running'))
        };
        const routed = await window.IntentRouter.routeIntent({
          input: rawInstruction,
          uiState,
          enabled: true,
          queryDecision: queryDecisionModel,
          timeoutMs: 2500,
          stripSecrets: window.SecretStrip ? window.SecretStrip.stripURLSecrets : undefined
        });
        if (routed.route === 'search_semantic' || routed.route === 'search_grep') {
          closeInlinePromptBar();
          const wb = ensureSearchWorkbench();
          const canMeaning = routed.route === 'search_semantic' && !!(config && config.semantic && config.semantic.enabled);
          if (wb) wb.openForRpc({ mode: canMeaning ? 'meaning' : 'exact', query: routed.query || rawInstruction });
          showMessage(t(canMeaning ? 'intentRoutedSearchSemantic' : 'intentRoutedSearchGrep'), 0, {
            action: {
              label: t('intentOverrideAskAi'),
              onClick: () => runIntentOverride(routed.historyId, routed.route, () => {
                if (wb && typeof wb.close === 'function') wb.close();
              })
            }
          });
          return;
        }
        if (routed.route === 'send_agent') {
          const wasAgentOpen = isSplitMode && secondaryViewMode === 'agent';
          closeInlinePromptBar();
          await openAgentPane({ pendingPrompt: rawInstruction });
          const ctrl = ensureAgentController();
          const activeSession = ctrl && typeof ctrl.getActiveSession === 'function' ? ctrl.getActiveSession() : null;
          const hasActiveSession = !!(activeSession && activeSession.running);
          const undoAgent = () => {
            if (ctrl && typeof ctrl.clearPendingPrompt === 'function') {
              ctrl.clearPendingPrompt();
            }
            if (!wasAgentOpen && isSplitMode && secondaryViewMode === 'agent' && typeof closeSecondaryPane === 'function') {
              closeSecondaryPane();
            }
          };
          if (hasActiveSession) {
            showMessage(t('intentRoutedSendAgent'), 0, {
              actions: [
                {
                  label: t('intentSendToAgentConfirm'),
                  onClick: () => {
                    if (ctrl && typeof ctrl.sendTextToActive === 'function') {
                      ctrl.sendTextToActive(rawInstruction);
                    }
                  }
                },
                {
                  label: t('intentOverrideAskAi'),
                  secondary: true,
                  onClick: () => runIntentOverride(routed.historyId, routed.route, undoAgent)
                }
              ]
            });
          } else {
            showMessage(t('intentRoutedSendAgentNoSession'), 0, {
              actions: [
                {
                  label: t('intentCopyPrompt'),
                  onClick: () => {
                    if (typeof copyTextToClipboard === 'function') {
                      copyTextToClipboard(rawInstruction);
                    } else if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                      navigator.clipboard.writeText(rawInstruction).catch(() => {});
                    }
                  }
                },
                {
                  label: t('intentOverrideAskAi'),
                  secondary: true,
                  onClick: () => runIntentOverride(routed.historyId, routed.route, undoAgent)
                }
              ]
            });
          }
          return;
        }
        if (routed.route === 'run_cli') {
          closeInlinePromptBar();
          await openCommandBar('ai');
          if (cliFilterInput) {
            cliFilterInput.value = rawInstruction;
            if (cliBarFade && cliBarFade.markTyped) cliBarFade.markTyped();
            if (typeof cliFilterInput.focus === 'function') cliFilterInput.focus();
          }
          showMessage(t('intentRoutedRunCli'), 0, {
            action: {
              label: t('intentOverrideAskAi'),
              onClick: () => runIntentOverride(routed.historyId, routed.route, () => {
                if (typeof closeCliFilterBar === 'function') closeCliFilterBar();
              })
            }
          });
          return;
        }
        if (routed.route === 'infographic') {
          closeInlinePromptBar();
          const imgReqId = await generateImageFromMermaid();
          if (!imgReqId) return;
          showMessage(t('intentRoutedInfographic'), 0, {
            action: {
              label: t('intentOverrideAskAi'),
              onClick: () => runIntentOverride(routed.historyId, routed.route, () => {
                if (imgReqId && typeof cancelImageRead === 'function') {
                  cancelImageRead(imgReqId, { silent: true });
                }
              })
            }
          });
          return;
        }
        if (routed.route === 'edit_note' && ctx.target && ctx.target.kind !== 'note' && ctx.target.kind !== 'none' && ctx.target.text) {
          ctx.mode = 'rewrite';
          routedIntentMeta = { route: 'edit_note', historyId: routed.historyId };
        } else if (routed.route === 'diagram') {
          isDiagramRoute = true;
          routedIntentMeta = { route: 'diagram', historyId: routed.historyId };
          const targetHint = (ctx.target && ctx.target.text) || '';
          const isJaDiagram = isJapanesePromptContext(`${targetHint}\n${rawInstruction}`);
          instruction = isJaDiagram
            ? `Mermaid図（flowchart / sequenceDiagram / erDiagram 等）で簡潔に図解してください。コードブロック \`\`\`mermaid ... \`\`\` を含めてください。\n\n${rawInstruction}`
            : `Create a concise Mermaid diagram (such as flowchart, sequenceDiagram, or erDiagram) illustrating the request. Include a \`\`\`mermaid ... \`\`\` code block.\n\n${rawInstruction}`;
        }
      }
    }

    if (forceSykiDiagram) {
      if (diagramDownloading) return;
      const diagramReady = await checkDiagramModelInstalled();
      if (!diagramReady) {
        syncInlinePromptDiagramState();
        if (btnInlineDiagramInstall && !btnInlineDiagramInstall.classList.contains('hidden')) {
          btnInlineDiagramInstall.focus();
        }
        return;
      }
    }
    if (!ctx.onSubmit && !forceSykiDiagram && !isLlmConfigured(false)) {
      if (liteDownloading) return;
      if (bypassIntentRouter && typeof inlinePromptBar !== 'undefined' && inlinePromptBar) {
        inlinePromptBar.classList.remove('hidden');
      }
      setInlinePromptChoiceState(false);
      setInlinePromptSetupState(true);
      if (btnInlinePromptSetup) btnInlinePromptSetup.focus();
      return;
    }
    // The offsets the bar took when it opened are only good while the note is as it was then (typing, another answer landing).
    // A bar that only collects a task instruction hands them to its caller, which finds its text again by itself.
    if (!ctx.onSubmit && !refreshAskContext(ctx, curTab)) {
      closeInlinePromptBar();
      showMessage(t('askTargetMoved'), 5000);
      return;
    }
    // Running an Ask AI query retires the one-time setup choice permanently.
    if ((instruction || ctx.target.text) && config.general && config.general.aiChoiceMade !== true) markAiChoiceMade();

    // Collect-only mode: the caller turns the instruction into a task line and runs it.
    if (ctx.onSubmit) {
      if (!instruction) {
        inlinePromptInput.focus();
        return;
      }
      closeInlinePromptBar();
      try {
        ctx.onSubmit(instruction, {
          tabId: ctx.tabId,
          target: ctx.target,
          insertPos: ctx.insertPos,
          recordInstruction: ctx.recordInstruction
        });
      } catch (e) {
        console.warn('Ask bar onSubmit failed:', e);
      }
      return;
    }

    const targetText = ctx.target.text;
    if (!instruction && !targetText) {
      closeInlinePromptBar();
      return;
    }

    // The first request to a cloud host asks once, here in the bar (general.cloudConsent); nothing is written into the note before the answer.
    if (!forceSykiDiagram && needsCloudConsent()) {
      if (bypassIntentRouter && typeof inlinePromptBar !== 'undefined' && inlinePromptBar) {
        inlinePromptBar.classList.remove('hidden');
      }
      setInlinePromptConsent(true);
      if (btnInlinePromptConsentAllow) btnInlinePromptConsentAllow.focus();
      return;
    }

    // Rewrite mode (Ctrl+K): replace the target IN PLACE with the answer, the way Alt+C's
    // typo correction does, instead of inserting a new answer below it. openInlinePromptBar
    // already refused to open this mode without real text to rewrite (kind 'note'/'none').
    if (ctx.mode === 'rewrite') {
      // A note with no file keeps the original in the scrap folder; the backend answers asynchronously, so it is asked before the edit starts.
      let rewriteScrapDir = '';
      if (!curTab.path && window.backend && typeof window.backend.getScrapDir === 'function') {
        try { rewriteScrapDir = (await window.backend.getScrapDir()) || ''; } catch (e) { /* no folder: reported when the answer arrives */ }
      }

      const editor = editorForTab(curTab.id);
      if (!editor) { // the tab isn't on screen: nothing to replace in place - and the person is told, not left with a bar that just closed
        closeInlinePromptBar();
        showMessage(t('askTargetMoved'), 5000);
        return;
      }

      const isJa = isJapanesePromptContext(targetText);
      const effectiveInstruction = instruction || t('rewriteDefaultInstruction');
      const rawPromptPayload = isJa
        ? `以下のテキストを、次の指示に沿って自然に書き直し、書き直した後のテキストのみを出力してください。挨拶・解説・前置き・引用符などは一切含めず、書き直した本文のみを直接出力してください。\n\n【指示】:\n${effectiveInstruction}\n\n【対象テキスト】:\n${targetText}`
        : `Rewrite the following text according to the instruction below. Output ONLY the rewritten text, with no greetings, explanations, or conversational filler.\n\n[Instruction]:\n${effectiveInstruction}\n\n[Text]:\n${targetText}`;
      const routedRewrite = await resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction: effectiveInstruction,
        opKind: 'rewrite',
        promptPayload: rawPromptPayload
      });
      const rewriteSlot = resolveSlotForCfg(routedRewrite.cfg);
      const nerveApplied = await applyNerveRoutingToPrompt({
        op: 'rewrite',
        tabPath: curTab.path || '',
        instruction: effectiveInstruction,
        targetText,
        promptPayload: routedRewrite.prompt,
        explicitSlot: routedRewrite.by === 'syki-decision' ? rewriteSlot : undefined,
        defaultSlot: rewriteSlot,
      });
      const piiRewrite = await preparePromptWithPiiMaskAsync(nerveApplied.promptPayload, routedRewrite.cfg, {
        suppressFailClosedToast: true
      });
      if (piiRewrite.cancelled) {
        if (piiRewrite.failClosed) {
          setInlinePromptError({
            summary: piiRewrite.noticeMsg || t('piiFailClosedNotice', { reason: piiRewrite.error || t('errCodePiiInferenceFailed') }),
            detail: piiRewrite.detail || '',
            isPiiFailClosed: true
          });
        }
        return;
      }
      closeInlinePromptBar();
      const promptPayload = piiRewrite.prompt;

      const reqId = genReqId('rewrite_');
      const anchorId = `[${uniqueAnchorLabel(curTab.id, t('aiCorrectingAnchor'))}]`;
      // Only the words are replaced: the indentation before them and the line break after them stay in the note.
      const span = trimmedSpan(editor.value, ctx.target.start, ctx.target.end);
      const originalText = editor.value.substring(span.start, span.end);
      if (holdsWaitingAnchor(curTab.id, originalText)) { showMessage(t('rewriteOverWaiting'), 5000); return; }
      const baseline = { content: editor.value, dirty: !!curTab.isDirty };
      const preRewriteTitle = (curTab.isAutoTitle && !curTab.path && window.NoteTitle ? window.NoteTitle.deriveTitle(baseline.content) : '') || curTab.title || 'untitled';

      editor.setSelectionRange(span.start, span.end);
      insertTextWithUndo(anchorId, editor);
      curTab.content = editor.value;
      curTab.isDirty = true;
      renderTabs();
      if (editor === editorSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
      updateStatusBar();

      let landedRewriteText = null;
      const isRoutedEditNote = !!(routedIntentMeta && routedIntentMeta.route === 'edit_note');
      registerPendingLLMRequest(reqId, {
        tabId: curTab.id,
        tabPath: curTab.path || '',
        tabTitle: preRewriteTitle,
        tabEncoding: curTab.encoding || 'UTF-8',
        scrapDir: rewriteScrapDir,
        anchorId: anchorId,
        originalText: originalText,
        instruction: instruction,
        prompt: promptPayload,
        piiMappings: piiRewrite.mappings,
        piiSummary: piiRewrite.piiSummary || null,
        targetKind: ctx.target.kind,
        baseline: baseline,
        persistRestore: originalText,
        isRewrite: true,
        keepInteractiveToast: isRoutedEditNote,
        onResultApplied: isRoutedEditNote ? (text) => { landedRewriteText = text; } : undefined,
        injectedNerves: nerveApplied.injectedNerves,
        nerveVersion: nerveApplied.nerveVersion,
        slot: nerveApplied.slot,
        onFailure: (errorText) => showAskFailure({
          tabId: curTab.id, mode: 'rewrite', target: { kind: ctx.target.kind, text: originalText, start: span.start, end: span.end }, instruction: instruction, errorText: errorText
        })
      });

      updateLLMIndicator();
      if (isRoutedEditNote) {
        const editHistoryId = routedIntentMeta.historyId;
        showMessage(t('intentRoutedEditNote'), 0, {
          action: {
            label: t('intentOverrideAskAi'),
            onClick: () => runIntentOverride(editHistoryId, 'edit_note', () => {
              const cancelled = typeof cancelRewriteRequest === 'function' ? cancelRewriteRequest(reqId, { silent: true }) : false;
              if (!cancelled && typeof landedRewriteText === 'string' && landedRewriteText && typeof applyAnchorReplacement === 'function') {
                applyAnchorReplacement(curTab.id, landedRewriteText, originalText, baseline);
              }
              const ed = editorForTab(curTab.id);
              if (ed && typeof ed.setSelectionRange === 'function') {
                const restoreStart = span.start;
                const restoreEnd = span.start + originalText.length;
                if (ed.value.substring(restoreStart, restoreEnd) === originalText) {
                  ed.setSelectionRange(restoreStart, restoreEnd);
                }
              }
            })
          }
        });
      } else {
        showMessage(t('rewriteInProgress'), 3000);
      }

      if (window.backend && window.backend.queryLLMAsync) {
        window.backend.queryLLMAsync(reqId, promptPayload, JSON.stringify(routedRewrite.cfg));
      } else {
        setTimeout(() => {
          window.__onLLMResult(reqId, targetText, '');
        }, 1500);
      }
      return;
    }

    let finalPrompt = targetText;
    if (instruction && targetText) {
      const isJaAsk = isJapanesePromptContext(`${targetText}\n${instruction}`);
      finalPrompt = isJaAsk
        ? `【指示】:\n${instruction}\n\n【対象テキスト】:\n${targetText}`
        : `[Instruction]:\n${instruction}\n\n[Text]:\n${targetText}`;
    } else if (instruction) {
      finalPrompt = instruction;
    }

    const displayInstruction = rawInstruction || instruction;
    const shortInstruction = displayInstruction ? displayInstruction.substring(0, 20) : (config.general && config.general.language === 'ja' ? '処理中' : 'Processing');
    const anchorLabel = `[${uniqueAnchorLabel(curTab.id, t('aiGeneratingAnchor', { instruction: shortInstruction }))}]`;

    // The answer sits below the target's last line; with no target (blank line) it takes the blank line itself.
    // The anchor carries the surrounding line breaks, so cancelling it restores the note exactly.
    const onOwnLine = ctx.target.kind === 'note' || ctx.target.kind === 'none';
    const anchorText = onOwnLine ? `${anchorLabel}\n` : `\n\n${anchorLabel}\n`;
    const wrapResult = onOwnLine ? (answer) => `${answer}\n` : (answer) => `\n\n${answer}\n`;
    const wrapError = (message) => wrapResult(`[${t('llmError')}${message}]`);

    const wantsSykiDiagram = forceSykiDiagram || (isDiagramRoute && Boolean(config && config.general && config.general.sykiDiagramEnabled === true));
    if (wantsSykiDiagram && diagramModelInstalled === null && typeof checkDiagramModelInstalled === 'function') {
      await checkDiagramModelInstalled();
    }
    const useSykiDiagram = wantsSykiDiagram && diagramModelInstalled === true;
    let askPromptToSend = finalPrompt;
    let askCfgToSend = null;
    let askPiiMappings = [];
    let askPiiSummary = null;
    let askInjectedNerves = [];
    let askNerveVersion = null;
    let askSlotName = '';

    if (useSykiDiagram && window.SykiDiagram) {
      const plan = window.SykiDiagram.buildExecutionPlan({
        enabled: true,
        targetText,
        instruction: forceSykiDiagram ? rawInstruction : '',
        flowDirection: config.general && config.general.mermaidFlowDirection
      });
      askPromptToSend = plan.prompt;
      askCfgToSend = plan.cfg;
      askSlotName = 'syki-diagram';
    } else {
      const routedAsk = await resolveRoutedTextModelAsync({
        inputText: targetText,
        instruction,
        opKind: isDiagramRoute ? 'mermaid' : 'ask',
        promptPayload: finalPrompt
      });
      const askSlot = resolveSlotForCfg(routedAsk.cfg);
      const nerveAppliedAsk = await applyNerveRoutingToPrompt({
        op: isDiagramRoute ? 'mermaid' : 'ask',
        tabPath: curTab.path || '',
        instruction,
        targetText,
        promptPayload: routedAsk.prompt,
        explicitSlot: routedAsk.by === 'syki-decision' ? askSlot : undefined,
        defaultSlot: askSlot,
      });
      const piiAsk = await preparePromptWithPiiMaskAsync(nerveAppliedAsk.promptPayload, routedAsk.cfg, {
        suppressFailClosedToast: true
      });
      if (piiAsk.cancelled) {
        if (piiAsk.failClosed) {
          setInlinePromptError({
            summary: piiAsk.noticeMsg || t('piiFailClosedNotice', { reason: piiAsk.error || t('errCodePiiInferenceFailed') }),
            detail: piiAsk.detail || '',
            isPiiFailClosed: true
          });
        }
        return;
      }
      askPromptToSend = piiAsk.prompt;
      askCfgToSend = routedAsk.cfg;
      askPiiMappings = piiAsk.mappings;
      askPiiSummary = piiAsk.piiSummary || null;
      askInjectedNerves = nerveAppliedAsk.injectedNerves;
      askNerveVersion = nerveAppliedAsk.nerveVersion;
      askSlotName = nerveAppliedAsk.slot;
    }

    const editor = editorForTab(curTab.id);
    const baseline = { content: editor ? editor.value : (curTab.content || ''), dirty: !!curTab.isDirty };
    if (editor) {
      const insertPos = Math.min(ctx.insertPos, editor.value.length);
      editor.setSelectionRange(insertPos, insertPos);
      insertTextWithUndo(anchorText, editor);
      curTab.content = editor.value;
    } else {
      const content = curTab.content || '';
      const insertPos = Math.min(ctx.insertPos, content.length);
      curTab.content = content.substring(0, insertPos) + anchorText + content.substring(insertPos);
    }
    curTab.isDirty = true;
    renderTabs();
    if (editor === editorSecondary) {
      updateSecondaryLineNumbers();
    } else if (editor) {
      updateLineNumbers();
    }
    updateStatusBar();
    closeInlinePromptBar();

    let landedDiagramText = null;
    const isRoutedDiagram = !!(routedIntentMeta && routedIntentMeta.route === 'diagram');
    const askReqId = await startLlmTask({
      tabId: curTab.id,
      prompt: askPromptToSend,
      piiMappings: askPiiMappings,
      piiSummary: askPiiSummary,
      llmCfg: askCfgToSend,
      isSykiDiagram: useSykiDiagram,
      anchorText: anchorText,
      label: instruction || targetText,
      injectedNerves: askInjectedNerves,
      nerveVersion: askNerveVersion,
      slot: askSlotName,
      wrapResult: wrapResult,
      wrapError: wrapError,
      restoreOnError: true,
      keepInteractiveToast: isRoutedDiagram,
      onResultApplied: isRoutedDiagram ? (text) => { landedDiagramText = text; } : undefined,
      baseline: baseline,
      persistRestore: '',
      onFailure: (errorText) => showAskFailure({
        tabId: curTab.id,
        mode: 'ask',
        target: ctx.target,
        instruction: rawInstruction,
        errorText: errorText,
        diagramMode: useSykiDiagram,
        llmCfg: askCfgToSend
      }),
      onFinish: isDiagramRoute ? (status) => {
        if (status === 'completed' && curTab.id === activeTabId) {
          if (!isPreviewMode && !(isSplitMode && secondaryViewMode === 'preview' && secondaryTabId === curTab.id)) {
            openPreviewToSide(curTab.id);
          } else if (isSplitMode && secondaryViewMode === 'preview') {
            updateSecondaryPane();
          } else if (isPreviewMode) {
            renderPreview();
          }
        }
      } : undefined
    });
    if (isRoutedDiagram) {
      const diagramHistoryId = routedIntentMeta.historyId;
      showMessage(t('intentRoutedDiagram'), 0, {
        action: {
          label: t('intentOverrideAskAi'),
          onClick: () => runIntentOverride(diagramHistoryId, 'diagram', () => {
            const cancelled = askReqId && typeof cancelLlmTask === 'function' ? cancelLlmTask(askReqId, { silent: true }) : false;
            if (!cancelled && typeof landedDiagramText === 'string' && landedDiagramText && typeof applyAnchorReplacement === 'function') {
              applyAnchorReplacement(curTab.id, landedDiagramText, '', baseline);
            }
          })
        }
      });
    }
  }

  // AI Typo, Mistake & Context Correction (Alt+C / Cmd+Shift+C)
  async function triggerAICorrection() {
    await ensureFeature('ai');
    clearGhostText();
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!curTab || !editor) return;

    let targetText = '';
    let start = editor.selectionStart;
    let end = editor.selectionEnd;

    if (end > start) {
      targetText = editor.value.substring(start, end).trim();
    } else {
      const text = editor.value;
      const prevNewline = text.lastIndexOf('\n', start - 1);
      const nextNewline = text.indexOf('\n', end);
      start = prevNewline === -1 ? 0 : prevNewline + 1;
      end = nextNewline === -1 ? text.length : nextNewline;
      targetText = text.substring(start, end).trim();
    }

    if (!targetText) {
      showMessage(t('aiCorrectionNoText'), 3000);
      return;
    }

    const reqId = genReqId('correct_');
    const anchorId = `[${uniqueAnchorLabel(curTab.id, t('aiCorrectingAnchor'))}]`;
    // Only the words are replaced: the indentation before them and the line break after them stay in the note.
    const span = trimmedSpan(editor.value, start, end);
    const originalText = editor.value.substring(span.start, span.end);
    if (holdsWaitingAnchor(curTab.id, originalText)) { showMessage(t('rewriteOverWaiting'), 5000); return; }
    const baseline = { content: editor.value, dirty: !!curTab.isDirty };

    editor.setSelectionRange(span.start, span.end);
    insertTextWithUndo(anchorId, editor);
    curTab.content = editor.value;
    curTab.isDirty = true;
    renderTabs();
    if (editor === editorSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
    updateStatusBar();

    registerPendingLLMRequest(reqId, {
      tabId: curTab.id,
      anchorId: anchorId,
      originalText: originalText,
      baseline: baseline,
      persistRestore: originalText,
      isCorrection: true
    });

    updateLLMIndicator();
    showMessage(t('aiCorrecting'), 3000);

    const hasJapanese = /[一-龠ぁ-んァ-ヶ]/.test(targetText);
    const isJa = hasJapanese || (config.general && config.general.language === 'ja');

    let promptPayload = '';
    if (isJa) {
      promptPayload = `以下のテキストの誤字・脱字・打ち間違い・変換ミス・文脈エラーを自然に修正し、修正後のテキストのみを出力してください。挨拶・解説・前置き・引用符などは一切含めず、修正後の本文のみを直接出力してください。\n\n【対象テキスト】:\n${targetText}`;
    } else {
      promptPayload = `Fix all typos, spelling errors, grammar mistakes, and accidental keystrokes in the following text. Output ONLY the corrected text without any greetings, explanations, markdown quotes, or conversational filler.\n\n[Text]:\n${targetText}`;
    }

    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({ inputText: targetText, instruction: '', opKind: 'correction', promptPayload })
        .then((routed) => dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg))
        .catch(() => dispatchProtectedQueryLLM(reqId, promptPayload, config.text));
    } else {
      setTimeout(() => { window.__onLLMResult(reqId, targetText, ''); }, 1500);
    }
  }

  // Enter that confirms an IME conversion (Safari reports it as a plain Enter with keyCode 229) must not submit.
  function isImeComposingKey(e) {
    return !!(e && (e.isComposing || e.keyCode === 229));
  }

  function bindInlinePromptListeners() {
  inlinePromptBarA11y = (window.A11y && typeof window.A11y.bindFloatingBar === 'function' && inlinePromptBar)
    ? window.A11y.bindFloatingBar(inlinePromptBar, {
        isOpen: isAskBarOpen,
        onToggleMode: toggleInlinePromptMode,
        onClose: closeInlinePromptBar
      })
    : null;

  if (inlinePromptBadge) {
    inlinePromptBadge.addEventListener('click', () => {
      toggleInlinePromptMode();
    });
  }

  if (inlinePromptInput) {
    inlinePromptInput.addEventListener('input', () => { if (askErrorShown) setInlinePromptError(null); });
    inlinePromptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        executeInlinePromptQuery();
      } else if (!inlinePromptBarA11y && e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        // One Esc closes one thing: the window's Esc chain would otherwise go on to the next open panel (and drop what is typed there).
        e.stopPropagation();
        closeInlinePromptBar();
      }
    });
  }
  if (btnInlinePromptSend) btnInlinePromptSend.onclick = executeInlinePromptQuery;
  if (btnInlinePromptSetup) {
    btnInlinePromptSetup.onclick = () => {
      aiChoiceDismissedForSession = false;
      if (aiChoiceNeeded() || isTextModelUnset()) {
        setInlinePromptSetupState(false);
        setInlinePromptChoiceState(true);
        if (btnInlinePromptSend) btnInlinePromptSend.disabled = !isLlmConfigured(false);
        const liteBtn = document.getElementById('btn-ai-choice-lite');
        if (liteBtn) liteBtn.focus();
        return;
      }
      openAiModelsSettings('text');
    };
  }
  if (btnInlinePromptRetry) btnInlinePromptRetry.onclick = executeInlinePromptQuery;
  if (btnInlinePromptConsentAllow) {
    btnInlinePromptConsentAllow.onclick = allowCloudConsent;
    // Enter held down from the request that raised the question keeps repeating into the focused button: a repeat never answers it.
    btnInlinePromptConsentAllow.addEventListener('keydown', (e) => { if (e.repeat) e.preventDefault(); });
  }
  if (btnInlinePromptConsentCancel) btnInlinePromptConsentCancel.onclick = declineCloudConsent;
  if (btnInlinePromptErrorSettings) {
    btnInlinePromptErrorSettings.onclick = () => {
      if (askErrorPiiFailClosed) {
        openSettings('model', { scrollTo: 'pii-filter-status' });
      } else {
        closeAskBarForSettings();
        openSettings('model');
      }
    };
  }
  if (btnInlinePromptClose) btnInlinePromptClose.onclick = closeInlinePromptBar;
  if (typeof bindAiChoiceButtons === 'function') bindAiChoiceButtons();
  }
  bindInlinePromptListeners();

  function setInlineLiteInstallUi(opts) {
    const o = opts || {};
    const active = !!o.active;
    if (inlinePromptChoiceActions) inlinePromptChoiceActions.classList.toggle('hidden', active);
    if (inlinePromptLiteProgress) inlinePromptLiteProgress.classList.toggle('hidden', !active && !o.statusText);
    if (inlinePromptLiteStatus && typeof o.statusText === 'string') {
      inlinePromptLiteStatus.textContent = o.statusText;
    }
    if (inlinePromptLiteBar) {
      inlinePromptLiteBar.classList.toggle('hidden', !active);
      if (typeof o.pct === 'number') inlinePromptLiteBar.value = o.pct;
    }
    if (btnAiChoiceLiteCancel) btnAiChoiceLiteCancel.classList.toggle('hidden', !active);
  }

  function commitSykiLiteConfig() {
    const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
    if (!config.text) config.text = {};
    config.text.baseUrl = (preset && preset.baseUrl) || 'syki-lite://local';
    config.text.model = (preset && preset.defaultModel) || 'syki-lite-v5';
    config.text.apiKey = '';
    if (!config.general) config.general = {};
    config.general.aiChoiceMade = true;
    aiChoiceDismissedForSession = true;
    savePersistentConfig();
  }

  function bindAiChoiceButtons() {
  if (btnAiChoiceLite) {
    btnAiChoiceLite.onclick = async () => {
      if (liteDownloading) return;
      const preset = TEXT_PROVIDER_PRESETS['syki-lite'];
      const model = (preset && preset.defaultModel) || 'syki-lite-v5';
      if (window.backend && window.backend.installLiteAsync) {
        liteInstallReqId = 'lite_' + Date.now();
        liteDownloading = true;
        liteDownloadPct = 0;
        liteInstallFromAskBar = true;
        btnAiChoiceLite.disabled = true;
        const settingsLiteBtn = document.getElementById('btn-lite-install');
        if (settingsLiteBtn) settingsLiteBtn.disabled = true;
        setInlinePromptSetupState(false);
        setInlinePromptChoiceState(true);
        if (btnInlinePromptSend) btnInlinePromptSend.disabled = true;
        setInlineLiteInstallUi({ active: true, pct: 0, statusText: t('aiChoiceLitePreparing', { model }) });
        refreshStatusAI();
        if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        try {
          await window.backend.installLiteAsync(liteInstallReqId, model, '');
        } catch (err) {
          liteDownloading = false;
          liteDownloadPct = 0;
          liteInstallReqId = '';
          liteInstallFromAskBar = false;
          btnAiChoiceLite.disabled = false;
          const settingsBtn = document.getElementById('btn-lite-install');
          if (settingsBtn) settingsBtn.disabled = false;
          const formatted = formatStructuredBackendError(err);
          setInlinePromptChoiceState(true);
          setInlineLiteInstallUi({ active: false, statusText: t('aiChoiceLiteFailed', { err: formatted.message }) });
          if (btnInlinePromptSend) btnInlinePromptSend.disabled = !isLlmConfigured(false);
          refreshStatusAI();
          if (typeof refreshDiagramLocalUi === 'function') refreshDiagramLocalUi();
        }
      } else {
        commitSykiLiteConfig();
        setInlinePromptChoiceState(false);
        setInlinePromptSetupState(false);
        refreshStatusAI();
        updateAskDestination(true);
        if (btnInlinePromptSend) btnInlinePromptSend.disabled = false;
        if (inlinePromptInput) inlinePromptInput.focus();
      }
    };
  }
  if (btnAiChoiceLiteCancel) {
    btnAiChoiceLiteCancel.onclick = async () => {
      if (window.backend && window.backend.cancelLiteInstall) {
        await window.backend.cancelLiteInstall();
      }
    };
  }
  if (btnAiChoiceLocal) btnAiChoiceLocal.onclick = () => { openAiModelsSettings('local'); };
  if (btnAiChoiceCloud) btnAiChoiceCloud.onclick = () => { openAiModelsSettings('cloud'); };
  if (btnAiChoiceLater) {
    btnAiChoiceLater.onclick = () => {
      aiChoiceDismissedForSession = true;
      setInlinePromptChoiceState(false);
      setInlinePromptSetupState(true);
      if (btnInlinePromptSetup) btnInlinePromptSetup.focus();
    };
  }
  }
  bindAiChoiceButtons();
  // end ai choice handlers


  // @syki-feature-body-end
      Object.defineProperty(SykiApp, 'lastInCodeBlock', { get() { return lastInCodeBlock; }, set(v) { lastInCodeBlock = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'imeSyncTimer', { get() { return imeSyncTimer; }, set(v) { imeSyncTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'localAiCapsCache', { get() { return localAiCapsCache; }, set(v) { localAiCapsCache = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'localAiCapsFetchedAt', { get() { return localAiCapsFetchedAt; }, set(v) { localAiCapsFetchedAt = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'cachedNerveState', { get() { return cachedNerveState; }, set(v) { cachedNerveState = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'nativeDialogBusy', { get() { return nativeDialogBusy; }, set(v) { nativeDialogBusy = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'currentInlinePromptContext', { get() { return currentInlinePromptContext; }, set(v) { currentInlinePromptContext = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'lastInlineBarVoiceAt', { get() { return lastInlineBarVoiceAt; }, set(v) { lastInlineBarVoiceAt = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'askBarFade', { get() { return askBarFade; }, set(v) { askBarFade = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'inlinePromptBarA11y', { get() { return inlinePromptBarA11y; }, set(v) { inlinePromptBarA11y = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'inlinePromptBarBound', { get() { return inlinePromptBarBound; }, set(v) { inlinePromptBarBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'btnAiChoiceLite', { get() { return btnAiChoiceLite; }, set(v) { btnAiChoiceLite = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'btnAiChoiceLocal', { get() { return btnAiChoiceLocal; }, set(v) { btnAiChoiceLocal = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'btnAiChoiceCloud', { get() { return btnAiChoiceCloud; }, set(v) { btnAiChoiceCloud = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'btnAiChoiceLater', { get() { return btnAiChoiceLater; }, set(v) { btnAiChoiceLater = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'btnAiChoiceLiteCancel', { get() { return btnAiChoiceLiteCancel; }, set(v) { btnAiChoiceLiteCancel = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'inlinePromptChoiceActions', { get() { return inlinePromptChoiceActions; }, set(v) { inlinePromptChoiceActions = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'inlinePromptLiteProgress', { get() { return inlinePromptLiteProgress; }, set(v) { inlinePromptLiteProgress = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'inlinePromptLiteStatus', { get() { return inlinePromptLiteStatus; }, set(v) { inlinePromptLiteStatus = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'inlinePromptLiteBar', { get() { return inlinePromptLiteBar; }, set(v) { inlinePromptLiteBar = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'askDraft', { get() { return askDraft; }, set(v) { askDraft = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'askConsentShown', { get() { return askConsentShown; }, set(v) { askConsentShown = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'askConsentShownAt', { get() { return askConsentShownAt; }, set(v) { askConsentShownAt = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'aiChoiceDismissedForSession', { get() { return aiChoiceDismissedForSession; }, set(v) { aiChoiceDismissedForSession = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'askErrorShown', { get() { return askErrorShown; }, set(v) { askErrorShown = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'askErrorPiiFailClosed', { get() { return askErrorPiiFailClosed; }, set(v) { askErrorPiiFailClosed = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'LLM_KEY_HOSTS', { get() { return LLM_KEY_HOSTS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'LOCAL_AI_CAPS_TTL_MS', { get() { return LOCAL_AI_CAPS_TTL_MS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'NO_TEXT_ANSWER', { get() { return NO_TEXT_ANSWER; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'DEFAULT_VISION_PROMPT', { get() { return DEFAULT_VISION_PROMPT; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'NO_TEXT_RULE', { get() { return NO_TEXT_RULE; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'AI_ACTIVITY_LOG_KEY', { get() { return AI_ACTIVITY_LOG_KEY; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'AI_ACTIVITY_LOG_MAX', { get() { return AI_ACTIVITY_LOG_MAX; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'SYKI_DIAGRAM_COMPILE_ERROR_PREFIX', { get() { return SYKI_DIAGRAM_COMPILE_ERROR_PREFIX; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'saveInFlight', { get() { return saveInFlight; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'INLINE_REWRITE_PRESETS', { get() { return INLINE_REWRITE_PRESETS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ASK_DRAFT_MS', { get() { return ASK_DRAFT_MS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'LOCAL_OR_UNSET_TEXT_PROVIDERS', { get() { return LOCAL_OR_UNSET_TEXT_PROVIDERS; }, enumerable: true, configurable: true });
      SykiApp.syncCodeBlockIMEModeNow = syncCodeBlockIMEModeNow;
      SykiApp.syncCodeBlockIMEMode = syncCodeBlockIMEMode;
      SykiApp.handleZenkakuGuardOnCompositionEnd = handleZenkakuGuardOnCompositionEnd;
      SykiApp.offerEnglishRetype = offerEnglishRetype;
      SykiApp.acceptImeSuggestion = acceptImeSuggestion;
      SykiApp.hasNonWhitespaceAfterCaretOnLine = hasNonWhitespaceAfterCaretOnLine;
      SykiApp.checkImeSuggestion = checkImeSuggestion;
      SykiApp.acceptGhostSuggestion = acceptGhostSuggestion;
      SykiApp.acceptGhostWord = acceptGhostWord;
      SykiApp.isAutocompleteCloudEndpoint = isAutocompleteCloudEndpoint;
      SykiApp.triggerAutocompleteDebounced = triggerAutocompleteDebounced;
      SykiApp.isLlmConfigured = isLlmConfigured;
      SykiApp.getTabText = getTabText;
      SykiApp.finishLlmTask = finishLlmTask;
      SykiApp.llmTaskReplacement = llmTaskReplacement;
      SykiApp.isCloudEndpoint = isCloudEndpoint;
      SykiApp.getActivePiiMaskConfig = getActivePiiMaskConfig;
      SykiApp.extractLayer2PiiSpansAsync = extractLayer2PiiSpansAsync;
      SykiApp.computePayloadFnv1a64 = computePayloadFnv1a64;
      SykiApp.formatPiiDestinationLabel = formatPiiDestinationLabel;
      SykiApp.showPiiConfirmModalAsync = showPiiConfirmModalAsync;
      SykiApp.formatStructuredBackendError = formatStructuredBackendError;
      SykiApp.buildPiiCategorySummary = buildPiiCategorySummary;
      SykiApp.formatPiiCategoryCountLabel = formatPiiCategoryCountLabel;
      SykiApp.formatPiiCategoryBreakdown = formatPiiCategoryBreakdown;
      SykiApp.switchPiiConfirmModeToAsk = switchPiiConfirmModeToAsk;
      SykiApp.formatPiiUnmaskWarning = formatPiiUnmaskWarning;
      SykiApp.showPiiFailClosedNotice = showPiiFailClosedNotice;
      SykiApp.preparePromptWithPiiMaskAsync = preparePromptWithPiiMaskAsync;
      SykiApp.invalidateLocalAiCapabilitiesCache = invalidateLocalAiCapabilitiesCache;
      SykiApp.getLocalAiCapabilitiesAsync = getLocalAiCapabilitiesAsync;
      SykiApp.resolveRoutedTextModelAsync = resolveRoutedTextModelAsync;
      SykiApp.dispatchProtectedQueryLLM = dispatchProtectedQueryLLM;
      SykiApp.startLlmTask = startLlmTask;
      SykiApp.buildLlmRequestConfig = buildLlmRequestConfig;
      SykiApp.dispatchLlmToBackend = dispatchLlmToBackend;
      SykiApp.cancelLlmTask = cancelLlmTask;
      SykiApp.cancelRewriteRequest = cancelRewriteRequest;
      SykiApp.visionTargetLabel = visionTargetLabel;
      SykiApp.visionPromptWithNoText = visionPromptWithNoText;
      SykiApp.isNoTextAnswer = isNoTextAnswer;
      SykiApp.putImageInsteadOfText = putImageInsteadOfText;
      SykiApp.triggerClipboardImageOCR = triggerClipboardImageOCR;
      SykiApp.cancelImageRead = cancelImageRead;
      SykiApp.listCancellableRequest = listCancellableRequest;
      SykiApp.insertCancellableLLMAnchor = insertCancellableLLMAnchor;
      SykiApp.ensureNerveState = ensureNerveState;
      SykiApp.recordNerveFired = recordNerveFired;
      SykiApp.resolveSlotForCfg = resolveSlotForCfg;
      SykiApp.resolveActiveSlot = resolveActiveSlot;
      SykiApp.applyNerveRoutingToPrompt = applyNerveRoutingToPrompt;
      SykiApp.registerPendingLLMRequest = registerPendingLLMRequest;
      SykiApp.clearPendingLLMTimer = clearPendingLLMTimer;
      SykiApp.getLLMSecurityMeta = getLLMSecurityMeta;
      SykiApp.loadAiActivityLogs = loadAiActivityLogs;
      SykiApp.sanitizePiiSummaryForLog = sanitizePiiSummaryForLog;
      SykiApp.recordAiActivity = recordAiActivity;
      SykiApp.openAiActivityLogModal = openAiActivityLogModal;
      SykiApp.updateLLMIndicator = updateLLMIndicator;
      SykiApp.getClipboardImage = getClipboardImage;
      SykiApp.convertBlobToBase64 = convertBlobToBase64;
      SykiApp.stripMarkdownCodeFences = stripMarkdownCodeFences;
      SykiApp.fencesAreNested = fencesAreNested;
      SykiApp.cleanAICorrectionResult = cleanAICorrectionResult;
      SykiApp.redactLlmSecrets = redactLlmSecrets;
      SykiApp.plainLlmError = plainLlmError;
      SykiApp.isSykiDiagramConfig = isSykiDiagramConfig;
      SykiApp.llmConfigOf = llmConfigOf;
      SykiApp.withNativeDialog = withNativeDialog;
      SykiApp.saveTab = saveTab;
      SykiApp.markSavedUpTo = markSavedUpTo;
      SykiApp.syncEncodingStatus = syncEncodingStatus;
      SykiApp.writeTabToItsFile = writeTabToItsFile;
      SykiApp.rememberWritten = rememberWritten;
      SykiApp.flagDiskConflict = flagDiskConflict;
      SykiApp.resolveAskTarget = resolveAskTarget;
      SykiApp.askInsertPos = askInsertPos;
      SykiApp.askTargetLabel = askTargetLabel;
      SykiApp.isAskBarOpen = isAskBarOpen;
      SykiApp.overlayInsets = overlayInsets;
      SykiApp.panelTopEdge = panelTopEdge;
      SykiApp.dockPanelBar = dockPanelBar;
      SykiApp.bindInlinePromptBarOnce = bindInlinePromptBarOnce;
      SykiApp.ensureInlinePromptBarHydrated = ensureInlinePromptBarHydrated;
      SykiApp.editorForTab = editorForTab;
      SykiApp.offsetAfterEdit = offsetAfterEdit;
      SykiApp.nearestOccurrence = nearestOccurrence;
      SykiApp.trimmedSpan = trimmedSpan;
      SykiApp.refreshAskContext = refreshAskContext;
      SykiApp.isJapanesePromptContext = isJapanesePromptContext;
      SykiApp.resolveInlineRewritePresetInstruction = resolveInlineRewritePresetInstruction;
      SykiApp.refreshInlinePromptSuggestions = refreshInlinePromptSuggestions;
      SykiApp.openInlinePromptBar = openInlinePromptBar;
      SykiApp.openInlinePromptBarSync = openInlinePromptBarSync;
      SykiApp.syncInlinePromptBadgeA11y = syncInlinePromptBadgeA11y;
      SykiApp.toggleInlinePromptMode = toggleInlinePromptMode;
      SykiApp.askBarOutdated = askBarOutdated;
      SykiApp.followAskBarToActiveTab = followAskBarToActiveTab;
      SykiApp.closeAskBarForSettings = closeAskBarForSettings;
      SykiApp.openAskBarWithPreset = openAskBarWithPreset;
      SykiApp.cliBarHoldsText = cliBarHoldsText;
      SykiApp.askBarHoldsText = askBarHoldsText;
      SykiApp.askDestination = askDestination;
      SykiApp.cloudConsentMap = cloudConsentMap;
      SykiApp.cloudConsentGiven = cloudConsentGiven;
      SykiApp.cloudConsentHosts = cloudConsentHosts;
      SykiApp.rememberCloudConsent = rememberCloudConsent;
      SykiApp.needsCloudConsent = needsCloudConsent;
      SykiApp.updateAskDestination = updateAskDestination;
      SykiApp.setInlinePromptConsent = setInlinePromptConsent;
      SykiApp.allowCloudConsent = allowCloudConsent;
      SykiApp.declineCloudConsent = declineCloudConsent;
      SykiApp.renderCloudConsentRow = renderCloudConsentRow;
      SykiApp.setInlinePromptSetupState = setInlinePromptSetupState;
      SykiApp.aiChoiceNeeded = aiChoiceNeeded;
      SykiApp.setInlinePromptChoiceState = setInlinePromptChoiceState;
      SykiApp.markAiChoiceMade = markAiChoiceMade;
      SykiApp.isTextModelUnset = isTextModelUnset;
      SykiApp.syncCloudQuickPickChips = syncCloudQuickPickChips;
      SykiApp.setAiSetupIntentUi = setAiSetupIntentUi;
      SykiApp.openAiModelsSettings = openAiModelsSettings;
      SykiApp.describeLlmFailure = describeLlmFailure;
      SykiApp.setInlinePromptError = setInlinePromptError;
      SykiApp.askFailureToast = askFailureToast;
      SykiApp.showAskFailure = showAskFailure;
      SykiApp.closeInlinePromptBar = closeInlinePromptBar;
      SykiApp.executeInlinePromptQuery = executeInlinePromptQuery;
      SykiApp.triggerAICorrection = triggerAICorrection;
      SykiApp.isImeComposingKey = isImeComposingKey;
      SykiApp.bindInlinePromptListeners = bindInlinePromptListeners;
      SykiApp.setInlineLiteInstallUi = setInlineLiteInstallUi;
      SykiApp.commitSykiLiteConfig = commitSykiLiteConfig;
      SykiApp.bindAiChoiceButtons = bindAiChoiceButtons;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
