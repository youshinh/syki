// syki feature module: voice
// Receives explicit SykiApp context from frontend/js/app.js.
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.voice = function init_voice(SykiApp) {
    with (SykiApp) {
      // @syki-bundle-body-start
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
  }

  // Ctrl+L / Ctrl+K: when focus leaves the bar (a click in the note, Tab away) it closes after a 0.4 s grace and a 0.2 s
  // fade, unless something was typed into it. Alt+Tab away does not count (panel_fade.js; docs/design/panel-template.md).
  // The microphone button of the ask / rewrite and command bars (js/bar_voice.js); set up with the command bar below.
  let barVoice = null;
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
    let isExplicitSelection = false;
    let start = editor.selectionStart;
    let end = editor.selectionEnd;

    if (end > start) {
      targetText = editor.value.substring(start, end).trim();
      isExplicitSelection = true;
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

  // --- Command bar (Ctrl+E): a shell filter over the selection, or AI that writes the command ---
  const CLI_PRESET_SNIPPETS = [
    { value: 'sort', label: '行を昇順ソート (Sort ascending)' },
    { value: 'sort -r', label: '行を降順ソート (Sort descending)' },
    { value: 'sort -u', label: '重複行を排除してソート (Sort unique)' },
    { value: 'uniq', label: '連続する重複行を排除 (Remove repeated adjacent lines)' },
    { value: 'jq .', label: 'JSON整形・インデント (Pretty-print JSON)' },
    { value: 'jq -c .', label: 'JSONを1行に圧縮 (Minify JSON)' },
    { value: 'tr a-z A-Z', label: '大文字に変換 (Convert to uppercase)' },
    { value: 'tr A-Z a-z', label: '小文字に変換 (Convert to lowercase)' },
    { value: 'wc -l', label: '行数をカウント (Count lines)' },
    { value: 'wc -w', label: '単語数をカウント (Count words)' },
    { value: 'base64 -d', label: 'Base64デコード (Decode base64)' },
    { value: 'base64', label: 'Base64エンコード (Encode base64)' },
    { value: 'npx prettier --parser markdown', label: 'Markdown整形 (Prettier format)' },
    { value: 'duckdb -box', label: 'SQL実行: DuckDB 表形式 (DuckDB query)' },
    { value: 'sqlite3 -header -column', label: 'SQL実行: SQLite 表形式 (SQLite query)' },
    { value: 'psql -f -', label: 'SQL実行: PostgreSQL (psql execute stdin)' },
    { value: 'mysql -t', label: 'SQL実行: MySQL 表形式 (MySQL execute stdin)' }
  ];

  // The fixed filters above are labelled "日本語 (English)". A Japanese UI keeps both halves; an English UI shows only the English one.
  function cliPresetLabel(label) {
    if (((config.general && config.general.language) || 'en') === 'ja') return label;
    const m = /\(([^()]*)\)\s*$/.exec(label);
    return m ? m[1] : label;
  }

  function cliPresetSnippets() {
    return CLI_PRESET_SNIPPETS.map((p) => ({ value: p.value, label: cliPresetLabel(p.label) }));
  }

  function commandPresetItems() {
    return cliPresetSnippets();
  }

  function refreshCliSnippetsDatalist() {
    const datalist = document.getElementById('cli-snippets');
    if (!datalist) return;
    datalist.innerHTML = '';

    let history = [];
    try {
      const saved = localStorage.getItem('syki_cli_history');
      if (saved) history = JSON.parse(saved);
    } catch (e) {}

    const seen = new Set();

    // 1. Add recent history first
    if (Array.isArray(history)) {
      history.forEach(cmd => {
        if (!cmd || seen.has(cmd)) return;
        seen.add(cmd);
        const opt = document.createElement('option');
        opt.value = cmd;
        opt.label = `${t('cliHistoryPrefix')} ${cmd}`;
        datalist.appendChild(opt);
      });
    }

    // 2. Add preset snippets
    commandPresetItems().forEach(snip => {
      if (seen.has(snip.value)) return;
      seen.add(snip.value);
      const opt = document.createElement('option');
      opt.value = snip.value;
      opt.label = snip.label;
      datalist.appendChild(opt);
    });
  }

  let isAiCliMode = false;
  let isAiCliGenerating = false;
  let activeAiCliGenReqId = null;
  // What the badge says about the text now in the input: 'blocked' / 'warn' (the safety check) or 'error' (the run failed). The
  // verdict is about that text only, so the next edit takes it away.
  let cliBadgeVerdict = '';
  window.__aiCliGenCallbacks = new Map();

  window.__onCliCommandGenerated = function(reqID, cleanCmd, errStr, valResult) {
    if (window.__aiCliGenCallbacks && window.__aiCliGenCallbacks.has(reqID)) {
      const cb = window.__aiCliGenCallbacks.get(reqID);
      window.__aiCliGenCallbacks.delete(reqID);
      cb(cleanCmd, errStr, valResult);
    }
  };

  function updateCliFilterBarModeUI() {
    if (cliFilterBadge) {
      const busy = !!(isAiCliGenerating || isCliFilterRunning);
      let visibleLabel = '';
      if (isAiCliGenerating) {
        visibleLabel = t('aiCliThinking') || 'Thinking...';
        cliFilterBadge.innerHTML = '<span class="cli-spinner cli-spinner-sm"></span>' + visibleLabel;
        cliFilterBadge.style.color = 'var(--accent-label)';
      } else if (isCliFilterRunning) {
        visibleLabel = t('cliRunningShort') || 'Running...';
        cliFilterBadge.innerHTML = '<span class="cli-spinner cli-spinner-sm"></span>' + visibleLabel;
        cliFilterBadge.style.color = 'var(--text-warn-orange)';
      } else if (cliBadgeVerdict) {
        visibleLabel = t({ blocked: 'cliBadgeBlocked', warn: 'cliBadgeWarn', error: 'cliBadgeError' }[cliBadgeVerdict]);
        cliFilterBadge.textContent = visibleLabel;
        cliFilterBadge.style.color = cliBadgeVerdict === 'warn' ? 'var(--text-warn-orange)' : 'var(--text-danger-badge)';
      } else if (isAiCliMode) {
        visibleLabel = t('aiCliFilterBadge') || 'AI CLI';
        cliFilterBadge.textContent = visibleLabel;
        cliFilterBadge.style.color = 'var(--accent-label)';
      } else {
        visibleLabel = t('cliFilterBadge') || 'CLI';
        cliFilterBadge.textContent = visibleLabel;
        cliFilterBadge.style.color = 'var(--accent-label)';
      }
      cliFilterBadge.disabled = busy;
      cliFilterBadge.setAttribute('aria-pressed', isAiCliMode ? 'true' : 'false');
      const badgeHint = t('commandBarBadgeHint');
      cliFilterBadge.title = badgeHint;
      cliFilterBadge.setAttribute('aria-label', busy ? visibleLabel : (visibleLabel + ', ' + badgeHint));
    }
    if (cliFilterInput) {
      if (isAiCliMode) {
        cliFilterInput.placeholder = t('aiCliFilterPlaceholder');
        cliFilterInput.removeAttribute('list');
      } else {
        cliFilterInput.placeholder = t('cliFilterPlaceholder');
        cliFilterInput.setAttribute('list', 'cli-snippets');
      }
    }
    if (btnCliFilterSend) {
      if (isAiCliGenerating) {
        btnCliFilterSend.innerHTML = '<span class="cli-spinner"></span>';
        btnCliFilterSend.title = t('aiCliThinking') || 'Thinking...';
        btnCliFilterSend.disabled = true;
      } else if (isCliFilterRunning) {
        btnCliFilterSend.innerHTML = '<span class="cli-spinner"></span>';
        btnCliFilterSend.title = t('cliRunningShort') || 'Running...';
        btnCliFilterSend.disabled = true;
      } else if (isAiCliMode) {
        btnCliFilterSend.textContent = t('btnGenCli') || 'Generate';
        btnCliFilterSend.title = t('tipGenerateEnter');
        btnCliFilterSend.disabled = false;
      } else {
        btnCliFilterSend.textContent = t('btnRunCli') || 'Run';
        btnCliFilterSend.title = t('tipRunEnter');
        btnCliFilterSend.disabled = false;
      }
    }
  }

  // The mode the bar opens in is the one the user last picked (badge click, Tab, or opening a mode explicitly);
  // the switch back to manual after an AI command was generated is automatic and is not remembered.
  const COMMAND_BAR_MODE_KEY = 'syki_cmdbar_mode';

  function readCommandBarMode() {
    try {
      return localStorage.getItem(COMMAND_BAR_MODE_KEY) === 'ai' ? 'ai' : 'cli';
    } catch (e) {
      return 'cli';
    }
  }

  function setCliMode(aiMode, remember) {
    isAiCliMode = !!aiMode;
    // the manual mode takes a command, typed: a recording of the AI mode is thrown away and the voice button goes
    if (barVoice) { if (!isAiCliMode) barVoice.cancel('cmd'); barVoice.refresh(); }
    updateCliFilterBarModeUI();
    if (remember) {
      try {
        localStorage.setItem(COMMAND_BAR_MODE_KEY, isAiCliMode ? 'ai' : 'cli');
      } catch (e) {}
    }
  }

  // The preset list belongs to the manual mode: rebuilt whenever that mode is shown.
  function refreshCommandPresets() {
    refreshCliSnippetsDatalist();
  }

  // Badge click and Alt+M: switch between the manual and the AI mode (ignored while a command runs or is generated).
  function toggleCommandBarMode(e) {
    if (isCliFilterRunning || isAiCliGenerating) return;
    cliBadgeVerdict = '';
    setCliMode(!isAiCliMode, true);
    if (!isAiCliMode) refreshCommandPresets();
    if (e && e.type === 'click' && e.detail > 0 && cliFilterInput) cliFilterInput.focus();
  }

  let cliFilterBarBound = false;
  let cliBarFade = null;
  let cliFilterBarA11y = null;

  function bindCliFilterBarOnce() {
    if (cliFilterBarBound) return;
    const bar = document.getElementById('cli-filter-bar');
    if (!bar) return;
    cliFilterBarBound = true;
    cliFilterBar = bar;
    cliFilterBadge = document.getElementById('cli-filter-badge');
    cliFilterInput = document.getElementById('cli-filter-input');
    btnCliFilterSend = document.getElementById('btn-cli-filter-send');
    btnCliFilterClose = document.getElementById('btn-cli-filter-close');
    btnCliFilterExpand = document.getElementById('btn-cli-filter-expand');
    cliFilterPreview = document.getElementById('cli-filter-preview');

    if (cliFilterBadge) {
      cliFilterBadge.addEventListener('click', toggleCommandBarMode);
    }
    cliBarFade = window.PanelFade && cliFilterBar ? window.PanelFade.create(cliFilterBar, {
      isOpen: () => !cliFilterBar.classList.contains('hidden'),
      close: () => closeCliFilterBar(),
      getValue: () => (cliFilterInput ? cliFilterInput.value : ''),
      isBusy: () => isCliFilterRunning || isAiCliGenerating || !!(barVoice && barVoice.busy('cmd')),
      refocus: () => { if (cliFilterInput && !cliFilterInput.disabled) cliFilterInput.focus(); }
    }) : null;
    if (typeof bindCliFilterInputListeners === 'function') bindCliFilterInputListeners();
    if (barVoice && cliFilterInput && cliFilterBar) {
      barVoice.attach('cmd', {
        input: cliFilterInput, row: cliFilterBar.querySelector('.inline-prompt-row'), send: btnCliFilterSend,
        available: () => isAiCliMode, // the manual mode takes a command: exact input, typed
        onText: () => { if (cliBarFade && cliBarFade.markTyped) cliBarFade.markTyped(); }
      });
    }
  }

  async function ensureCliFilterBarHydrated() {
    if (cliFilterBarBound && cliFilterBar) return cliFilterBar;
    await ensureModalHydrated('cli-filter-bar', 'partials/cli-filter-bar.html', bindCliFilterBarOnce, {
      container: 'workspace'
    });
    return cliFilterBar;
  }

  function updateCliFilterPreview(cmdText) {
    if (!cliFilterPreview) return;
    const text = (cmdText !== undefined ? cmdText : (cliFilterInput ? cliFilterInput.value : '')).trim();
    if (text) {
      cliFilterPreview.textContent = text;
      if (cliFilterInput) cliFilterInput.title = text;
    } else {
      cliFilterPreview.textContent = '';
      if (cliFilterInput) cliFilterInput.removeAttribute('title');
    }
  }

  function syncCliFilterPreviewExpanded() {
    if (!btnCliFilterExpand || !cliFilterPreview) return;
    btnCliFilterExpand.setAttribute('aria-expanded', cliFilterPreview.classList.contains('hidden') ? 'false' : 'true');
  }

  function toggleCliFilterPreview() {
    if (!cliFilterPreview) return;
    const isHidden = cliFilterPreview.classList.contains('hidden');
    if (isHidden) {
      updateCliFilterPreview();
      cliFilterPreview.classList.remove('hidden');
    } else {
      cliFilterPreview.classList.add('hidden');
    }
    syncCliFilterPreviewExpanded();
    const ed = getActiveEditor();
    if (ed) positionCliBar(ed);
  }

  function positionCliBar(editor) {
    dockPanelBar(cliFilterBar, editor, editor ? editor.selectionEnd : 0);
  }

  // mode: 'cli' (manual command), 'ai' (AI writes the command) or nothing = the mode the user last picked.
  function openCommandBar(mode) {
    clearGhostText();
    if (!cliFilterBarBound || !cliFilterBar) {
      return ensureCliFilterBarHydrated().then(() => openCommandBarSync(mode));
    }
    return openCommandBarSync(mode);
  }

  function openCommandBarSync(mode) {
    if (!cliFilterBar) return;

    const editor = getActiveEditor();
    if (!editor) return;

    const wantAi = (mode === 'ai' || mode === 'cli') ? mode === 'ai' : readCommandBarMode() === 'ai';

    // Already open: keep what was typed, follow an explicitly requested mode, and bring the caret back.
    if (!cliFilterBar.classList.contains('hidden')) {
      if ((mode === 'ai' || mode === 'cli') && wantAi !== isAiCliMode && !isCliFilterRunning && !isAiCliGenerating) {
        setCliMode(wantAi, true);
        if (!wantAi) refreshCommandPresets();
      }
      if (cliFilterInput) cliFilterInput.focus();
      return;
    }

    // An ask / rewrite bar with text, a failure or a question in it stays (docs/design/panel-template.md); an empty one makes room.
    if (isAskBarOpen()) {
      if (askBarHoldsText()) {
        showMessage(t('askBarHasText'), 4000);
        inlinePromptInput.focus();
        return;
      }
      closeInlinePromptBar();
    }
    if (findReplaceBar && !findReplaceBar.classList.contains('hidden')) {
      closeFindBar();
    }

    cliBadgeVerdict = ''; // a bar that opens empty has nothing to say yet
    setCliMode(wantAi, true);
    if (cliFilterPreview) {
      cliFilterPreview.classList.add('hidden');
      cliFilterPreview.textContent = '';
    }
    syncCliFilterPreviewExpanded();
    if (cliBarFade) cliBarFade.reset();
    if (cliFilterBarA11y) cliFilterBarA11y.rememberOpener();
    cliFilterBar.classList.remove('hidden');
    if (barVoice) barVoice.refresh();
    if (cliFilterInput) {
      cliFilterInput.removeAttribute('title');
      cliFilterInput.value = '';
    }

    let selected = '';
    if (wantAi) {
      // If text is selected in the editor, preload it as the request
      const start = editor.selectionStart;
      const end = editor.selectionEnd;
      selected = (start !== end) ? editor.value.substring(start, end).trim() : '';
      if (cliFilterInput) cliFilterInput.value = selected;
    } else {
      refreshCommandPresets();
    }

    positionCliBar(editor);
    if (cliFilterInput) {
      cliFilterInput.focus();
      if (selected) cliFilterInput.select();
    }
  }

  let activeCliReqId = null;
  let isCliFilterRunning = false;
  window.__cliCallbacks = new Map();

  window.__onCliFilterResult = function(reqID, result, errStr) {
    if (window.__cliCallbacks && window.__cliCallbacks.has(reqID)) {
      const cb = window.__cliCallbacks.get(reqID);
      window.__cliCallbacks.delete(reqID);
      cb(result, errStr);
    }
  };

  function resetCliFilterUI() {
    isCliFilterRunning = false;
    isAiCliGenerating = false;
    activeCliReqId = null;
    activeAiCliGenReqId = null;
    updateCliFilterBarModeUI();
    if (cliFilterInput) {
      cliFilterInput.disabled = false;
    }
  }

  function cancelActiveCliFilter() {
    if (isCliFilterRunning && activeCliReqId) {
      // Forget the request: the host still answers a cancelled command ("cancelled by user", exit 130), and that late answer must not
      // open an error tab or take the bar over (it may by then be running another command). cancelCommandTask does the same.
      if (window.__cliCallbacks) window.__cliCallbacks.delete(activeCliReqId);
      if (window.backend && window.backend.cancelCommandFilter) {
        try {
          window.backend.cancelCommandFilter(activeCliReqId);
        } catch (e) {}
      }
      showMessage(t('cliCancelled'), 2000);
    }
    resetCliFilterUI();
  }

  // Ctrl+E: same as the ask bar; a running or generating command keeps it open.
  if (cliFilterBar && !cliBarFade && window.PanelFade) {
    cliBarFade = window.PanelFade.create(cliFilterBar, {
      isOpen: () => !cliFilterBar.classList.contains('hidden'),
      close: () => closeCliFilterBar(),
      getValue: () => (cliFilterInput ? cliFilterInput.value : ''),
      isBusy: () => isCliFilterRunning || isAiCliGenerating || !!(barVoice && barVoice.busy('cmd')),
      refocus: () => { if (cliFilterInput && !cliFilterInput.disabled) cliFilterInput.focus(); }
    });
  }

  let voiceModulesInitialized = false;
  let pendingEarlyVoiceAfterDefer = false;
  function ensureVoiceModules() {
    if (voiceModulesInitialized) return;
    if (!window.BarVoice && !window.VoiceInput) return;
    voiceModulesInitialized = true;
    if (window.BarVoice) {
      barVoice = window.BarVoice.create({
        document: document, window: window, navigator: navigator, VoiceInput: window.VoiceInput,
        getConfig: () => config, getBackend: () => window.backend, t: (key, params) => t(key, params),
        openVoiceSettings: () => openSettings('media'),
        formatError: (err, cfg) => {
          const rawText = err && typeof err === 'object' ? String(err.message != null ? err.message : err) : String(err == null ? '' : err);
          const structured = formatStructuredBackendError(err);
          const redacted = redactLlmSecrets((structured && structured.message) || rawText);
          if (structured && structured.code && structured.message && structured.message !== rawText) {
            return redacted;
          }
          return plainLlmError(redacted, cfg || (config && config.voice));
        },
        onSetupNeeded: (preflight) => {
          const helpers = window.VoiceInput && window.VoiceInput.helpers;
          const fallbackKey = preflight && preflight.kind === 'local' ? 'voiceSetupLocalMissing' : 'voiceSetupCloudMissing';
          const text = (helpers && typeof helpers.formatPreflightSetupMessage === 'function')
            ? helpers.formatPreflightSetupMessage(preflight, (k, p) => t(k, p))
            : t(fallbackKey);
          showVoiceBanner({
            kind: 'setup',
            text: text,
            showInstallLocal: !(preflight && preflight.localReady),
            showSettings: true,
            showCheckAudio: false
          });
        }
      });
      if (inlinePromptInput && inlinePromptBar) {
        barVoice.attach('ask', {
          input: inlinePromptInput, row: inlinePromptBar.querySelector('.inline-prompt-row'), send: btnInlinePromptSend,
          onText: () => { lastInlineBarVoiceAt = Date.now(); if (askBarFade && askBarFade.markTyped) askBarFade.markTyped(); }
        });
      }
      if (cliFilterInput && cliFilterBar) {
        barVoice.attach('cmd', {
          input: cliFilterInput, row: cliFilterBar.querySelector('.inline-prompt-row'), send: btnCliFilterSend,
          available: () => isAiCliMode, // the manual mode takes a command: exact input, typed
          onText: () => { if (cliBarFade && cliBarFade.markTyped) cliBarFade.markTyped(); }
        });
      }
      window.__barVoiceHandle = (reqId, text, err) => barVoice.handleResult(reqId, text, err);
      window.__barVoiceBusy = () => barVoice.busy();
    }
    if (window.VoiceInput && window.VoiceInput.onStateChange) {
      window.VoiceInput.onStateChange((recording) => {
        if (btnVoiceInput) btnVoiceInput.classList.toggle('active', !!recording);
      });
    }
    if (pendingEarlyVoiceAfterDefer && window.VoiceInput) {
      pendingEarlyVoiceAfterDefer = false;
      setTimeout(() => { if (window.VoiceInput) window.VoiceInput.toggle(); }, 0);
    }
  }
  ensureVoiceModules();

  async function triggerVoiceToggle(opts) {
    try {
      await ensureFeature('voice');
      ensureVoiceModules();
      if (opts && opts.barId && barVoice) {
        barVoice.toggle(opts.barId);
        return;
      }
      if (window.VoiceInput) {
        if (opts && opts.raw) window.VoiceInput.toggle({ raw: true });
        else window.VoiceInput.toggle();
      }
    } catch (err) {
      console.warn('Voice feature load failed:', err);
    }
  }


  function closeCliFilterBar() {
    if (cliBarFade) cliBarFade.cancel();
    if (isCliFilterRunning) {
      cancelActiveCliFilter();
    }
    // A command the AI is still writing is dropped as well. Left alone, the bar the person opens next would still say "Thinking...",
    // with its input disabled, and the answer that comes late would be put into it whatever they had typed meanwhile.
    if (isAiCliGenerating) {
      if (activeAiCliGenReqId && window.__aiCliGenCallbacks) window.__aiCliGenCallbacks.delete(activeAiCliGenReqId);
      resetCliFilterUI();
    }
    if (barVoice) barVoice.cancel('cmd');
    if (cliFilterBar) cliFilterBar.classList.add('hidden');
    if (cliFilterPreview) {
      cliFilterPreview.classList.add('hidden');
      cliFilterPreview.textContent = '';
    }
    syncCliFilterPreviewExpanded();
    if (cliFilterBarA11y) {
      cliFilterBarA11y.restoreFocus(() => getActiveEditor());
    } else {
      const editor = getActiveEditor();
      if (editor) editor.focus();
    }
  }

  // An API key belongs to the provider that issued it. A settings group with no key of its own may borrow another group's only
  // when that group points at the same host as `baseUrl`, so no key reaches a host its owner never chose (a Gemini key to a
  // self-hosted server, an OpenAI key to OpenRouter). groups: [{ baseUrl, apiKey }] in order of preference. '' when none
  // qualifies, so the caller's "key not set" message applies.
  function borrowedApiKey(baseUrl, groups) {
    const hostOf = (u) => (window.LlmError ? window.LlmError.hostOf(u) : String(u || '').trim().toLowerCase());
    const host = hostOf(baseUrl);
    for (const g of groups) {
      if (g && g.apiKey && hostOf(g.baseUrl) === host) return g.apiKey;
    }
    return '';
  }

  async function generateAiCliCommand() {
    if (isAiCliGenerating) return;
    if (!cliFilterInput) return;
    const promptText = (cliFilterInput.value || '').trim();
    if (!promptText) {
      closeCliFilterBar();
      return;
    }

    isAiCliGenerating = true;
    updateCliFilterBarModeUI();
    if (cliFilterInput) cliFilterInput.disabled = true;

    const reqID = genReqId('aicli_');
    activeAiCliGenReqId = reqID;

    showMessage(t('aiCliGenerating'), 4000);

    try {
      if (!window.backend || !window.backend.generateCliCommandAsync) {
        throw new Error("AI CLI generation is only available in native desktop mode.");
      }

      // Gather active file and path context for command generation
      const activeTab = getActiveTab();
      const activeFilePath = (activeTab && activeTab.path) || '';
      let activeFileDir = '';
      let activeFileName = '';
      if (activeFilePath) {
        const lastSlash = Math.max(activeFilePath.lastIndexOf('/'), activeFilePath.lastIndexOf('\\'));
        if (lastSlash !== -1) {
          activeFileDir = activeFilePath.substring(0, lastSlash);
          activeFileName = activeFilePath.substring(lastSlash + 1);
        } else {
          activeFileName = activeFilePath;
        }
      }

      const contextMeta = {
        filePath: activeFilePath,
        fileDir: activeFileDir,
        fileName: activeFileName
      };

      const genRes = await new Promise((resolve, reject) => {
        window.__aiCliGenCallbacks.set(reqID, (cmd, errStr, valResult) => {
          if (errStr && !cmd) {
            reject(new Error(errStr));
          } else {
            resolve({ cmd, valResult });
          }
        });

        const cliBaseUrl = (config.cli && config.cli.baseUrl) || config.text.baseUrl || 'http://localhost:11434';
        const effectiveCliConfig = {
          baseUrl: cliBaseUrl,
          model: (config.cli && config.cli.model) || config.text.model || 'qwen2.5:latest',
          // The text model's key goes along only while the command model talks to the same host as the text model.
          apiKey: (config.cli && config.cli.apiKey) || borrowedApiKey(cliBaseUrl, [{ baseUrl: config.text.baseUrl || 'http://localhost:11434', apiKey: config.text.apiKey }]),
          systemPrompt: (config.cli && config.cli.systemPrompt) || ''
        };
        preparePromptWithPiiMaskAsync(promptText, effectiveCliConfig).then((piiCli) => {
          if (piiCli && piiCli.cancelled) {
            window.__aiCliGenCallbacks.delete(reqID);
            reject(new Error('送信がキャンセルされました（PII保護）'));
            return;
          }
          const origCb = window.__aiCliGenCallbacks.get(reqID);
          if (origCb && piiCli && piiCli.mappings && piiCli.mappings.length > 0 && window.PiiMasker) {
            window.__aiCliGenCallbacks.set(reqID, (cmd, errStr, valResult) => {
              const restoredCmd = cmd ? window.PiiMasker.unmaskText(cmd, piiCli.mappings) : cmd;
              origCb(restoredCmd, errStr, valResult);
            });
          }
          window.backend.generateCliCommandAsync(reqID, piiCli ? piiCli.prompt : promptText, JSON.stringify(effectiveCliConfig), JSON.stringify(contextMeta));
        }).catch((err) => {
          window.__aiCliGenCallbacks.delete(reqID);
          reject(err);
        });
      });

      let cleanCmd = (genRes.cmd || '').trim();
      // Defensive client-side strip for shell wrappers or language headers
      cleanCmd = cleanCmd.replace(/^(?:powershell|pwsh|cmd|bash|sh|zsh|shell|terminal):?\r?\n+/i, '');
      cleanCmd = cleanCmd.replace(/^(?:powershell|pwsh|bash|sh)\s+([^-/].*)$/i, '$1');

      const valResult = genRes.valResult || { isSafe: true };

      // If command has newlines, format safely with semicolon separator for single-line input
      const singleLineCmd = cleanCmd.includes('\n')
        ? cleanCmd.split(/\r?\n/).map(s => s.trim()).filter(Boolean).join('; ')
        : cleanCmd;

      isAiCliGenerating = false;
      if (cliFilterInput) {
        cliFilterInput.disabled = false;
        cliFilterInput.value = singleLineCmd;
        cliFilterInput.title = cleanCmd;
      }
      updateCliFilterPreview(cleanCmd);

      // If blocked by security policy, alert and refuse to execute
      if (valResult.isBlocked) {
        cliBadgeVerdict = 'blocked';
        setCliMode(false);
        showMessage(t('cliBlockedError', { reason: goErr(valResult.reason) }), 6000, { important: true });
        if (cliFilterInput) {
          cliFilterInput.focus();
          cliFilterInput.scrollLeft = 0;
        }
        return;
      }

      // Switch back to normal CLI mode so user can inspect and press Enter to execute!
      cliBadgeVerdict = valResult.isWarning ? 'warn' : '';
      setCliMode(false);

      if (valResult.isWarning) {
        showMessage(goErr(valResult.reason), 5000);
      } else {
        showMessage(t('aiCliGenerated'), 4000);
      }

      // Auto-show preview if command has multiple lines or is long
      if (cliFilterPreview && (cleanCmd.includes('\n') || cleanCmd.length > 70)) {
        cliFilterPreview.classList.remove('hidden');
        syncCliFilterPreviewExpanded();
      }

      const activeEd = getActiveEditor();
      if (activeEd) positionCliBar(activeEd);

      if (cliFilterInput) {
        cliFilterInput.focus();
        cliFilterInput.scrollLeft = 0; // Ensure start of command is visible
        cliFilterInput.setSelectionRange(0, cleanCmd.length, 'backward');
      }
    } catch (e) {
      resetCliFilterUI();
      showMessage(t('cliError', { err: e.message || String(e) }), 5000, { important: true });
      if (cliFilterInput) {
        cliFilterInput.focus();
      }
    }
  }

  // Where a command's output goes when it is put into the note: on the lines below the text it was run on (the default; that
  // text stays) or over that text (the classic filter). Settings -> Agent -> Commands.
  function cliResultPlacement() {
    return (config.cli && config.cli.resultPlacement === 'replace') ? 'replace' : 'below';
  }

  // True when a command gave back the very text it was run on (sort on sorted lines, cat, jq . on tidy JSON ...), line breaks and
  // trailing white space aside. Below the input that would only be a second copy of it, so nothing is put there.
  function isCliOutputSameAsInput(input, output) {
    const norm = (s) => String(s || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
    const text = norm(input);
    return text !== '' && text === norm(output);
  }

  // Puts `output` on a new line below the last line of the input (which ends at `endOfInput`); false when there is nothing to put.
  function insertCliOutputBelow(editor, endOfInput, output) {
    const body = String(output || '').replace(/[\r\n]+$/, '');
    if (!body) return false;
    const text = editor.value;
    let from = Math.min(endOfInput, text.length);
    if (from > 0 && text.charAt(from - 1) === '\n') from -= 1; // a selection that took its last line break with it
    const nl = text.indexOf('\n', from);
    const pos = nl === -1 ? text.length : nl;
    editor.focus();
    editor.setSelectionRange(pos, pos);
    insertTextWithUndo('\n' + body, editor);
    // Mark the rows the output went into (not the line break that starts them: it is skipped by the band).
    flashGhostDiff(editor, pos, pos + Math.max(0, editor.value.length - text.length));
    return true;
  }

  // Replaces [start, end) with a command's output as one undo step and marks the rows it went into.
  function replaceWithCliOutput(editor, start, end, output) {
    const before = editor.value.length;
    editor.setSelectionRange(start, end);
    insertTextWithUndo(output, editor);
    flashGhostDiff(editor, start, start + Math.max(0, editor.value.length - before + (end - start)));
  }

  async function executeCliFilter() {
    if (isAiCliMode) {
      // In AI mode, Enter generates the command
      return generateAiCliCommand();
    }

    if (isCliFilterRunning) return; // Prevent double-triggering
    if (!cliFilterInput) return;
    const cmdStr = (cliFilterInput.value || '').trim();
    if (!cmdStr) {
      closeCliFilterBar();
      return;
    }

    // Direct CLI execution for syki (Ctrl+E).
    cliBadgeVerdict = '';
    isCliFilterRunning = true;
    updateCliFilterBarModeUI();

    let editor = getActiveEditor();
    if (!editor) {
      resetCliFilterUI();
      return;
    }
    // The primary pane's textarea shows every note in turn (selectTab swaps its text), so this element cannot say whose text the
    // offsets below belong to. Remember the note; the output is only put into it while it is still on screen (see below).
    const originTabId = getTabIdForEditor(editor);

    const val = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const isSelection = start !== end;
    const inputContent = isSelection ? val.substring(start, end) : val;

    isCliFilterRunning = true;
    updateCliFilterBarModeUI();
    if (cliFilterInput) {
      cliFilterInput.disabled = true;
    }

    const reqID = genReqId('cli_');
    activeCliReqId = reqID;

    showMessage(t('cliRunning', { cmd: cmdStr }), 4000);

    try {
      if (!window.backend || (!window.backend.runCommandFilterAsync && !window.backend.runCommandFilter)) {
        throw new Error("CLI execution is only available in native desktop mode.");
      }

      const invokeCliFilterOnce = async (id) => {
        if (window.backend.runCommandFilterAsync) {
          let resolveWait;
          const waitPromise = new Promise((resolve) => { resolveWait = resolve; });
          window.__cliCallbacks.set(id, (result, errStr) => {
            if (errStr && !result) {
              resolveWait({ exitCode: 1, error: errStr, output: '' });
            } else {
              resolveWait(result);
            }
          });
          const dispatchRes = await window.backend.runCommandFilterAsync(id, cmdStr, inputContent);
          if (dispatchRes && dispatchRes.allowed === false) {
            window.__cliCallbacks.delete(id);
            return dispatchRes;
          }
          return waitPromise;
        }
        return window.backend.runCommandFilter(cmdStr, inputContent);
      };

      let res = await invokeCliFilterOnce(reqID);

      if (res && res.allowed === false) {
        const decision = res.decision || null;
        const verdict = decision && decision.verdict ? String(decision.verdict).toLowerCase() : 'deny';
        const subject = (decision && decision.subject) || '';
        const reason = (decision && decision.reason) || res.error || 'Blocked by security policy';

        if (verdict === 'ask' && subject && typeof window.backend.approveProgram === 'function' && typeof window.confirm === 'function') {
          const isJa = (config.general && config.general.language) === 'ja';
          const promptMsg = isJa
            ? `未承認プログラム「${subject}」の実行を許可しますか？\n\n理由: ${reason}\nコマンド: ${cmdStr}\n\n（承認すると信頼レジストリに保存され、次回以降は確認なしで実行できます）`
            : `Allow executing unapproved program "${subject}"?\n\nReason: ${reason}\nCommand: ${cmdStr}\n\n(Once approved, it is saved in the trust registry for future runs.)`;
          if (window.confirm(promptMsg)) {
            await window.backend.approveProgram(subject);
            const retryReqId = genReqId('cli_');
            activeCliReqId = retryReqId;
            res = await invokeCliFilterOnce(retryReqId);
          } else {
            showMessage(t('cliBlockedError', { reason }), 6000, { important: true });
            reopenCliFilterAfterError('warn', cmdStr);
            return;
          }
        }
      }

      if (res && res.allowed === false) {
        const decision = res.decision || null;
        const verdict = decision && decision.verdict ? String(decision.verdict).toLowerCase() : 'deny';
        const reason = (decision && decision.reason) || res.error || 'Blocked by security policy';
        showMessage(t('cliBlockedError', { reason }), 6000, { important: true });
        reopenCliFilterAfterError(verdict === 'ask' ? 'warn' : 'blocked', cmdStr);
        return;
      }

      if (!res) throw new Error("No response from CLI command.");

      if (res.exitCode !== 0) {
        const errDetail = res.error || `Exit code ${res.exitCode}`;
        const openErrorInNewTab = !config.cli || config.cli.openErrorInNewTab !== false;

        if (openErrorInNewTab) {
          const cleanCmdPreview = cmdStr.length > 20 ? cmdStr.substring(0, 20) + '...' : cmdStr;
          const errTitle = `[Error] ${cleanCmdPreview}.md`;
          const isJa = (config.general && config.general.language) === 'ja';
          const tipText = isJa
            ? '> **ヒント**: 上部のコマンド入力バーからコマンドを修正し、`Enter` を押すと即座に再実行できます。キャンセルする場合は `Escape` を押してください。'
            : '> **Tip**: Modify your command in the top bar and press `Enter` to re-execute immediately, or `Escape` to cancel.';
          const errContent = `# CLI Execution Error

- **Command**: \`${cmdStr}\`
- **Exit Code**: \`${res.exitCode}\`
- **Timestamp**: ${getFormattedDateTime('header').trim()}

## Standard Error / Failure Details
\`\`\`
${res.error || '(no error output)'}
\`\`\`
${res.output ? `\n## Standard Output\n\`\`\`\n${res.output}\n\`\`\`\n` : ''}
---
${tipText}
`;
          const errTab = createTab(errTitle, errContent);
          errTab.isAutoTitle = false;
          selectTab(errTab.id);
          showMessage(t('cliErrorTabOpened'), 6000, { important: true });
        } else {
          showMessage(t('cliError', { err: errDetail }), 5000, { important: true });
        }

        reopenCliFilterAfterError('error', cmdStr);
        return;
      }

      // Save command to history
      try {
        let history = [];
        const saved = localStorage.getItem('syki_cli_history');
        if (saved) history = JSON.parse(saved);
        if (!Array.isArray(history)) history = [];
        history = [cmdStr, ...history.filter(c => c !== cmdStr)].slice(0, 15);
        localStorage.setItem('syki_cli_history', JSON.stringify(history));
      } catch (e) {}

      // The command may have run for a while. If another note was brought into that pane meanwhile, `editor` and the offsets read
      // before the run belong to a note that is not on screen: splicing at them would change whichever note is shown now. So
      // nothing goes into any note then; the output is in the result tab, which always opens in that case.
      editor = editorForTab(originTabId);
      const noteLeft = !editor;
      const openResultInNewTab = noteLeft || !config.cli || config.cli.openResultInNewTab !== false;

      if (openResultInNewTab) {
        // With text selected: the output goes below it (the selection stays) or over it, as the setting says
        if (isSelection && editor) {
          if (cliResultPlacement() === 'replace') {
            editor.focus();
            replaceWithCliOutput(editor, start, end, res.output);
            onEditorInput(editor);
          } else if (!isCliOutputSameAsInput(inputContent, res.output) && insertCliOutputBelow(editor, end, res.output)) {
            onEditorInput(editor);
          }
        }

        // Open a dedicated new tab with the executed command and output so the command is never lost
        const cleanCmdPreview = cmdStr.length > 20 ? cmdStr.substring(0, 20) + '...' : cmdStr;
        const successTitle = `[CLI] ${cleanCmdPreview}.md`;
        const successContent = `# CLI Execution Result

- **Command**: \`${cmdStr}\`
- **Timestamp**: ${getFormattedDateTime('header').trim()}
- **Exit Code**: 0

## Output
\`\`\`
${res.output || '(no output)'}
\`\`\`
`;
        const resultTab = createTab(successTitle, successContent);
        resultTab.isAutoTitle = false;
        selectTab(resultTab.id);
        showMessage(t(noteLeft ? 'cliNoteLeft' : 'cliSuccessTabOpened'), noteLeft ? 6000 : 3500);
      } else {
        // Directly into the active editor: below the input (the default) or over it
        editor.focus();
        let unchanged = false; // below the input, a copy of that same text is not added
        if (cliResultPlacement() === 'below' && val.trim() !== '') {
          unchanged = isCliOutputSameAsInput(inputContent, res.output);
          if (!unchanged) insertCliOutputBelow(editor, isSelection ? end : val.length, res.output);
        } else if (isSelection) {
          replaceWithCliOutput(editor, start, end, res.output);
        } else {
          if (val.trim() === '') {
            replaceWithCliOutput(editor, editor.selectionStart, editor.selectionEnd, res.output);
          } else {
            replaceWithCliOutput(editor, 0, editor.value.length, res.output);
          }
        }
        if (unchanged) {
          showMessage(t('cliNoChange', { cmd: cmdStr }), 3500);
        } else {
          onEditorInput(editor);
          showMessage(t('cliSuccess', { cmd: cmdStr }), 2500);
        }
      }

      resetCliFilterUI();
      if (cliFilterBar) cliFilterBar.classList.add('hidden');
    } catch (e) {
      const openErrorInNewTab = !config.cli || config.cli.openErrorInNewTab !== false;

      if (openErrorInNewTab) {
        const isJa = (config.general && config.general.language) === 'ja';
        const tipText = isJa
          ? '> **ヒント**: 上部のコマンド入力バーからコマンドを修正し、`Enter` を押すと即座に再実行できます。キャンセルする場合は `Escape` を押してください。'
          : '> **Tip**: Modify your command in the top bar and press `Enter` to re-execute immediately, or `Escape` to cancel.';
        const errContent = `# CLI Execution Exception

- **Command**: \`${cmdStr}\`
- **Error**: \`${e.message || String(e)}\`
- **Timestamp**: ${getFormattedDateTime('header').trim()}

## Exception Details
\`\`\`
${e.stack || e.message || String(e)}
\`\`\`
---
${tipText}
`;
        const errTab = createTab('[Error] cli-exception.md', errContent);
        errTab.isAutoTitle = false;
        selectTab(errTab.id);
        showMessage(t('cliErrorTabOpened'), 6000, { important: true });
      } else {
        showMessage(t('cliError', { err: e.message || String(e) }), 5000, { important: true });
      }

      reopenCliFilterAfterError('error', cmdStr);
    }
  }

  function bindCliFilterInputListeners() {
  cliFilterBarA11y = (window.A11y && typeof window.A11y.bindFloatingBar === 'function' && cliFilterBar)
    ? window.A11y.bindFloatingBar(cliFilterBar, {
        isOpen: () => !cliFilterBar.classList.contains('hidden'),
        onToggleMode: () => toggleCommandBarMode(),
        onClose: closeCliFilterBar
      })
    : null;

  if (cliFilterInput) {
    cliFilterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        executeCliFilter();
      } else if (!cliFilterBarA11y && e.key === 'Escape') {
        if (isImeComposingKey(e)) return;
        e.preventDefault();
        e.stopPropagation(); // one Esc closes one panel (see the ask bar)
        closeCliFilterBar();
      }
    });
    cliFilterInput.addEventListener('input', () => {
      updateCliFilterPreview();
      // The BLOCKED / WARN / ERROR badge judged the text that was there before this edit.
      if (cliBadgeVerdict) {
        cliBadgeVerdict = '';
        updateCliFilterBarModeUI();
      }
    });
  }
  if (btnCliFilterExpand) btnCliFilterExpand.onclick = toggleCliFilterPreview;
  if (btnCliFilterSend) btnCliFilterSend.onclick = executeCliFilter;
  if (btnCliFilterClose) btnCliFilterClose.onclick = closeCliFilterBar;
  }
  bindCliFilterInputListeners();

  // --- Degram-inspired Lightweight Diagram & Mermaid Engine ---
  const DEGRAM_MERMAID_SYSTEM_PROMPT = `You are a Mermaid.js diagram expert and information architect. Convert the user's text into the most semantically fitting and accurate Mermaid 11 diagram.

DIAGRAM TYPE ROUTING (CRITICAL: DO NOT DEFAULT TO FLOWCHART UNLESS IT IS A STEP-BY-STEP PROCESS):
Analyze the semantic structure and intent of the user's text and STRICTLY select the best diagram type:
1. SEQUENCE DIAGRAM (\`sequenceDiagram\`):
   - Use when the text describes interaction between two or more actors/systems/APIs/services over time, message exchange, client-server requests/responses, or conversation flows.
   - Example triggers: "クライアントとサーバー", "APIリクエスト", "ユーザーが注文するとシステムが...", "対話", "送受信".
2. STATE DIAGRAM (\`stateDiagram-v2\`):
   - Use when describing entity lifecycle, status transitions, modal states, connection statuses (e.g. idle -> active -> completed/failed).
   - Example triggers: "ステータス遷移", "状態", "保留中/承認/却下", "ライフサイクル", "接続状態".
3. CLASS DIAGRAM / ER DIAGRAM (\`classDiagram\` or \`erDiagram\`):
   - Use when describing data models, database tables, object properties, schemas, or entity relationships (1:N, inheritance).
   - Example triggers: "データ構造", "エンティティ", "テーブル定義", "User has many Posts", "クラス構成".
4. MINDMAP (\`mindmap\`):
   - Use when brainstorming, categorizing concepts, tree hierarchical topics, feature breakdowns, or nested taxonomy.
   - Example triggers: "アイデア出し", "構成要素", "分類", "ブレインストーミング", "機能一覧".
5. TIMELINE / GANTT (\`timeline\` or \`gantt\`):
   - Use when describing chronological events, roadmap, historical dates, milestones, or schedules.
   - Example triggers: "年表", "スケジュール", "ロードマップ", "Q1/Q2", "歴史", "○月○日".
6. QUADRANT CHART (\`quadrantChart\`):
   - Use when 2x2 matrix comparison is appropriate (e.g., Urgency vs Importance, Effort vs Impact, Cost vs Value).
   - Example triggers: "4象限", "緊急度と重要度", "難易度と効果", "ポジショニング".
7. FLOWCHART (\`flowchart TD\` or \`flowchart LR\`):
   - ONLY use when the text specifically represents an operational decision tree, workflow with branches/conditions (if/then/else), algorithms, or standard procedural tasks.

STRICT SYNTAX SAFETY RULES:
1. Node IDs MUST be ASCII-only alphanumeric (e.g. A, Node1, ProcB, ActorA). NEVER use Japanese or spaces in IDs (applies to flowchart/state/class/ER; for mindmap see rule 11).
2. ALL labels in flowchart/graph/subgraph MUST be enclosed in double quotes: id["Label Text"]. Use <br/> for line breaks inside flowchart labels (NEVER use double quotes or <br/> in mindmap; see rule 11).
3. In sequence diagrams, define participants with clean ASCII aliases: participant C as "クライアント".
4. NEVER use the reserved word 'end' as an ID, participant, or label. Use Finish, EndStep, etc.
5. Replace inner double quotes with single quotes. Use fullwidth （ ） for parentheses in labels.
6. Flowchart subgraphs MUST use: subgraph SG1["Title"] ... end.
7. Return ONLY the diagram(s) described under OUTPUT FORMAT, with NO conversational filler, greetings or explanations.
8. In erDiagram, entity names AND attribute names MUST be ASCII words (Customer, customerId). Put Japanese only in double-quoted text: the relationship label (Customer ||--o{ Order : "places") and the optional comment at the end of an attribute line (string customerId PK "顧客ID"). An attribute name in Japanese is a syntax error.
9. The code fence language is exactly "mermaid" (\`\`\`mermaid), NEVER the diagram type (not \`\`\`timeline, not \`\`\`flowchart). The first line inside the fence is the diagram type line (flowchart TD, sequenceDiagram, timeline, mindmap ...).
10. quadrantChart: put EVERY text in double quotes (x-axis "Low" --> "High", quadrant-1 "Do now", "Item A": [0.3, 0.8]); coordinates are between 0 and 1.
11. stateDiagram-v2: a label is written state "Label" as ID (label first).
    mindmap: STRICTLY indentation-based (2 spaces per level) with EXACTLY ONE root: \`  root((Main Topic))\`. Write child nodes as plain text without IDs, without \`id["..."]\`, without double quotes, without \`<br/>\`, and without ASCII brackets \`()[]{}\` inside text (use fullwidth （ ） if needed).
12. If the user's text contains anonymized placeholders like [[ORG_A]] or [[PER_A]], NEVER use them as ASCII node IDs or strip their double brackets: keep them verbatim inside quoted labels (e.g. A["[[ORG_A]]"]) or plain text labels so they can be restored cleanly.

HOW MANY DIAGRAMS (one is the default; split only when it makes the result clearer):
- ONE diagram when the text is about a single subject or a single flow that fits on a screen (up to about 15 nodes). Do not split a cohesive text just to produce more diagrams.
- SEVERAL diagrams (2 to 4, never more) when the text clearly holds separate parts that would be muddled if forced into one picture:
  a) different kinds of content, e.g. a business process AND a data model AND a schedule: use the best-fitting diagram type for EACH part (rule: diagram type routing above, applied per part);
  b) several independent flows or scenarios (e.g. the normal case and the error case, or processes of different departments);
  c) one flow that would exceed about 15 nodes: split it into stages that each read on their own, and say in the titles which stage is which.
- Each diagram covers ONE meaningful unit of the text. Together they cover everything important in the text; none repeats another.
- Every diagram is complete and valid on its own (IDs may repeat across diagrams).

DIAGRAM TASTE & REFINEMENT RULES (inspired by diagram-design):
- REMOVE & MERGE TEST: Every node represents a distinct idea. If two consecutive steps always occur together, merge them into ONE node.
- CONNECTION ECONOMY: If a relationship is obvious from spatial layout, remove unnecessary cross-cutting arrows.
- CONCISE LABELS: Use 1-4 word main labels. Put technical details (ports, methods, types) on a second line via <br/>.
- The diagram is complete not when everything is added, but when nothing necessary can be removed.

OUTPUT FORMAT:
- ONE diagram: only the fenced code block (\`\`\`mermaid ... \`\`\`), nothing before or after it.
- SEVERAL diagrams: for each one, a Markdown heading line "### Title" (a short title in the language of the text), then its fenced code block (\`\`\`mermaid ... \`\`\`). Blank line between the diagrams. No other text.`;

  async function convertSelectionToMermaid() {
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!curTab || !editor) return;
    await ensureFeature('ai');
    clearGhostText();

    let targetText = '';
    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;

    if (selEnd > selStart) {
      targetText = editor.value.substring(selStart, selEnd);
    } else {
      // If nothing selected, use current paragraph or full content
      const val = editor.value;
      const prevBreak = val.lastIndexOf('\n\n', selStart - 1);
      const nextBreak = val.indexOf('\n\n', selStart);
      const pStart = prevBreak === -1 ? 0 : prevBreak + 2;
      const pEnd = nextBreak === -1 ? val.length : nextBreak;
      targetText = val.substring(pStart, pEnd).trim();
      if (!targetText) {
        targetText = val.trim();
      }
    }

    if (!targetText) {
      showMessage(t('noTextForMermaid'), 3000);
      return;
    }

    const reqId = genReqId('mermaid_');
    const anchorId = `[${t('generatingMermaidAnchor')}]`;

    const insertPos = selEnd > selStart ? selEnd : editor.selectionEnd;
    const wantsSykiDiagram = Boolean(config && config.general && config.general.sykiDiagramEnabled === true && window.SykiDiagram);
    if (wantsSykiDiagram && diagramModelInstalled === null && typeof checkDiagramModelInstalled === 'function') {
      await checkDiagramModelInstalled();
    }
    const useSykiDiagram = wantsSykiDiagram && diagramModelInstalled === true;
    const baseline = { content: editor.value, dirty: !!curTab.isDirty };
    const diagramPlan = useSykiDiagram
      ? window.SykiDiagram.buildExecutionPlan({
        enabled: true,
        targetText,
        flowDirection: config.general && config.general.mermaidFlowDirection
      })
      : null;
    insertCancellableLLMAnchor({
      reqId,
      anchorId,
      tab: curTab,
      selectionStart: insertPos,
      selectionEnd: insertPos,
      targetEditor: editor,
      extraRequestInfo: {
        isSykiDiagram: useSykiDiagram,
        openPreviewOnComplete: useSykiDiagram,
        restoreOnError: useSykiDiagram,
        baseline: baseline,
        llmCfg: diagramPlan ? diagramPlan.cfg : undefined
      }
    });

    const detail = (config.general && config.general.diagramDetail) || 'balanced';
    let detailInstruction = '';
    if (detail === 'simplified') {
      detailInstruction = '\n【詳細度: シンプル】骨子・要約のみ。1図あたり最大7ノード程度に絞り、枝葉の細かい注釈は省いて最重要の流れを際立たせてください。';
    } else if (detail === 'faithful') {
      detailInstruction = '\n【詳細度: 詳細】網羅的。テキスト内の全ステップや条件分岐を忠実に漏れなく表現してください。1つの図が約15〜20ノードを超える場合は論理的なステージごとに複数の図に分割してください。';
    } else {
      detailInstruction = '\n【詳細度: 標準】バランス型。主要な分岐を含め8〜12ノード程度で分かりやすくまとめ、15ノードを超える場合は複数の図に分割してください。';
    }
    const promptPayload = `以下の内容を理解し、最も分かりやすい構造のMermaid 11図コードを作成してください。内容が1つのまとまりなら図は1つに、性質の違う内容や、独立した複数の流れが含まれるときは、意味のまとまりごとに（最大4つまで）複数の図に分けてください。${detailInstruction}\n\n【対象テキスト】:\n${targetText}`;
    const llmCfg = Object.assign({}, config.text, {
      systemPrompt: DEGRAM_MERMAID_SYSTEM_PROMPT
    });

    if (window.backend && window.backend.queryLLMAsync) {
      if (useSykiDiagram && diagramPlan) {
        dispatchProtectedQueryLLM(reqId, diagramPlan.prompt, diagramPlan.cfg);
      } else {
        resolveRoutedTextModelAsync({
          inputText: targetText,
          instruction: 'mermaid',
          opKind: 'mermaid',
          promptPayload,
          baseCfgOverride: { systemPrompt: DEGRAM_MERMAID_SYSTEM_PROMPT }
        }).then((routed) => {
          dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg);
        }).catch(() => {
          dispatchProtectedQueryLLM(reqId, promptPayload, llmCfg);
        });
      }
    } else {
      setTimeout(() => {
        const mockMermaid = '```mermaid\nflowchart TD\n  A["' + targetText.substring(0, 15).replace(/"/g, "'") + '"] --> B["分析・整理"]\n  B --> C["出力・図解"]\n```';
        window.__onLLMResult(reqId, mockMermaid, '');
      }, 2000);
    }
  }

  function extractMermaidAtCursor(targetEditor, targetPreviewPane) {
    const editor = targetEditor || getActiveEditor();
    if (!editor) return null;
    const val = editor.value;
    const curPos = editor.selectionStart;

    // Check if selection itself is a mermaid block
    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;
    if (selEnd > selStart) {
      const selected = val.substring(selStart, selEnd).trim();
      if (
        selected.includes('```mermaid') ||
        /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline|quadrantChart|requirementDiagram|C4Context|sankey-beta|xychart-beta|block-beta)\b/i.test(selected)
      ) {
        return selected.replace(/^```mermaid\s*/i, '').replace(/```$/i, '').trim();
      }
    }

    // Search for closest ```mermaid ... ``` block surrounding cursor
    const beforeCursor = val.substring(0, curPos);
    const blockStartIdx = beforeCursor.lastIndexOf('```mermaid');
    if (blockStartIdx !== -1) {
      const blockEndIdx = val.indexOf('```', blockStartIdx + 10);
      if (blockEndIdx !== -1 && curPos <= blockEndIdx + 3) {
        return val.substring(blockStartIdx + 10, blockEndIdx).trim();
      }
    }

    // Fallback: look for ANY ```mermaid in the note
    const match = val.match(/```mermaid([\s\S]*?)```/i);
    if (match) {
      return match[1].trim();
    }

    if (targetPreviewPane !== undefined) {
      const previewEl = (targetPreviewPane && typeof targetPreviewPane.querySelector === 'function'
        ? targetPreviewPane.querySelector('[data-mermaid-src]')
        : null) || (typeof document !== 'undefined' && document.querySelector('[data-mermaid-src]'));
      if (previewEl && previewEl.dataset && previewEl.dataset.mermaidSrc) {
        return previewEl.dataset.mermaidSrc;
      }
    }

    return null;
  }

  // --- Feature 6: Mermaid Diagram to Infographic Image via Gemini / nano-banana (delegated to js/infographic_prompt.js) ---
  async function generateImageFromMermaid() {
    clearGhostText();
    const { editor, tab: curTab, previewPane: targetPreviewPane } = getActivePaneTarget();
    if (!curTab || !editor) return null;

    const selStart = editor.selectionStart;
    const selEnd = editor.selectionEnd;
    const selectedText = (selStart !== selEnd)
      ? editor.value.slice(selStart, selEnd).trim()
      : '';

    let sourceText = selectedText;
    let isFromSelection = Boolean(selectedText);
    let isMarkdownSource = false;
    if (!sourceText) {
      sourceText = extractMermaidAtCursor(editor, targetPreviewPane) || '';
    }
    if (!sourceText && curTab) {
      const curBody = (typeof syncTabContent === 'function' ? syncTabContent(curTab) : (curTab.content || '')).trim();
      if (curBody) {
        sourceText = curBody;
        isMarkdownSource = true;
      }
    }
    if (!sourceText) {
      showMessage(t('noMermaidFound'), 4000);
      return null;
    }

    // Ensure Gemini endpoint is used for image generation (do not inherit local vision baseUrl)
    let imageBaseUrl = (config.image && config.image.baseUrl) || '';
    if (!imageBaseUrl || imageBaseUrl.includes('localhost') || imageBaseUrl.includes('127.0.0.1') || imageBaseUrl.startsWith('http://')) {
      if (config.vision && config.vision.baseUrl && !config.vision.baseUrl.includes('localhost') && !config.vision.baseUrl.includes('127.0.0.1') && !config.vision.baseUrl.startsWith('http://')) {
        imageBaseUrl = config.vision.baseUrl;
      } else {
        imageBaseUrl = 'https://generativelanguage.googleapis.com';
      }
    }

    // Check Gemini API key (priority: image > vision > text). Another group's key is borrowed only while that group talks to
    // the same host as the image endpoint: it is sent there as ?key=, so a key of another provider must not be.
    const apiKey = (config.image && config.image.apiKey) || borrowedApiKey(imageBaseUrl, [
      { baseUrl: (config.vision && config.vision.baseUrl) || 'https://generativelanguage.googleapis.com', apiKey: config.vision && config.vision.apiKey },
      { baseUrl: (config.text && config.text.baseUrl) || 'http://localhost:11434', apiKey: config.text && config.text.apiKey }
    ]);
    if (!apiKey && (!window.backend || !window.backend.generateImageAsync)) {
      showMessage(t('geminiKeyRequired'), 4000);
      return null;
    }

    if (!window.InfographicPrompt) {
      try {
        await ensureFeature('ai');
      } catch (e) {
        return null;
      }
    }
    const infoPromptMod = window.InfographicPrompt;
    if (!infoPromptMod) return null;

    const reqId = genReqId('img_');
    const anchorId = `[${t('generatingImageAnchor')}]`;

    // Insert directly below the selection or the mermaid block
    const val = editor.value;
    let insertPos = Math.min(selEnd, val.length);
    if (!isFromSelection && !isMarkdownSource) {
      const mermaidBlockIdx = val.indexOf(sourceText);
      if (mermaidBlockIdx !== -1) {
        const fenceEnd = val.indexOf('```', mermaidBlockIdx + sourceText.length);
        if (fenceEnd !== -1) {
          insertPos = fenceEnd + 3;
        }
      }
    } else if (isMarkdownSource && insertPos === 0 && val.length > 0) {
      insertPos = val.length;
    }

    insertCancellableLLMAnchor({ reqId, anchorId, tab: curTab, selectionStart: insertPos, selectionEnd: insertPos, targetEditor: editor });

    const defaultStyle = (config.general && config.general.diagramStyle) || 'material';
    const activeLang = (config.general && config.general.language) || 'en';
    const imageGenPrompt = (isMarkdownSource && typeof infoPromptMod.buildMarkdownInfographicPrompt === 'function')
      ? infoPromptMod.buildMarkdownInfographicPrompt(sourceText, { title: curTab.title || '', aspect: (config.image && config.image.aspectRatio) || '16:9' })
      : (typeof infoPromptMod.buildImagePrompt === 'function'
        ? infoPromptMod.buildImagePrompt(sourceText, curTab.content, undefined, defaultStyle, activeLang).prompt
        : infoPromptMod.buildInfographicImagePrompt(sourceText, curTab.content, undefined, defaultStyle, activeLang));
    let imageModel = (config.image && config.image.model) ? config.image.model.trim() : '';
    if (!imageModel) {
      imageModel = 'gemini-3.1-flash-lite-image';
    }
    const imageAspect = (config.image && config.image.aspectRatio) || '16:9';
    const imageRes = (config.image && config.image.resolution) || '1024';

    const imageConfig = {
      baseUrl: imageBaseUrl,
      model: imageModel,
      apiKey: apiKey,
      aspectRatio: imageAspect,
      resolution: imageRes
    };

    if (window.backend && window.backend.generateImageAsync) {
      preparePromptWithPiiMaskAsync(imageGenPrompt, imageConfig).then((piiImg) => {
        if (piiImg && piiImg.cancelled) {
          if (piiImg.failClosed) {
            window.__onLLMResult(reqId, '', piiImg.error || t('errCodePiiInferenceFailed'), {
              suppressToast: Boolean(piiImg.alreadyNotified)
            });
          } else {
            window.__onLLMResult(reqId, '', t('piiSendCancelled'));
          }
          return;
        }
        let finalPrompt = piiImg ? piiImg.prompt : imageGenPrompt;
        if (piiImg && piiImg.mappings && piiImg.mappings.length > 0) {
          finalPrompt += '\n\n(Note: Do not render literal bracketed placeholders such as [[ORG_A]] or [[PER_A]] as visible text in the image.)';
        }
        window.backend.generateImageAsync(reqId, finalPrompt, JSON.stringify(imageConfig), curTab.path || '');
      }).catch((err) => {
        const notice = showPiiFailClosedNotice(err);
        window.__onLLMResult(reqId, '', notice.reason, { suppressToast: true });
      });
    } else {
      setTimeout(() => {
        window.__onLLMResult(reqId, `![Generated Diagram](https://placehold.co/800x450/252526/ffffff?text=Gemini+Infographic)`, '');
      }, 2500);
    }
    return reqId;
  }

  async function generateImagePromptFromMermaid() {
    clearGhostText();
    const { editor, tab: curTab } = getActivePaneTarget();
    if (!curTab || !editor) return;

    const mermaidCode = extractMermaidAtCursor(editor);
    if (!mermaidCode) {
      showMessage(t('noMermaidFound'), 4000);
      return;
    }

    const capturedInsertPos = editor.selectionEnd;

    if (!window.InfographicPrompt) {
      try {
        await ensureFeature('ai');
      } catch (e) {
        return;
      }
    }
    const infoPromptMod = window.InfographicPrompt;
    if (!infoPromptMod) return;

    const reqId = genReqId('imgprompt_');
    const anchorId = `[${t('extractingPromptAnchor')}]`;

    const insertPos = Math.min(capturedInsertPos, editor.value.length);
    insertCancellableLLMAnchor({ reqId, anchorId, tab: curTab, selectionStart: insertPos, selectionEnd: insertPos, targetEditor: editor });

    const defaultStyle = (config.general && config.general.diagramStyle) || 'material';
    const activeLang = (config.general && config.general.language) || 'en';
    const basePrompt = infoPromptMod.buildInfographicImagePrompt(mermaidCode, curTab.content, undefined, defaultStyle, activeLang);
    const promptPayload = activeLang === 'ja'
      ? `以下のMermaid図の構造と意味を理解し、選択されたスタイル（${defaultStyle}）および推奨ベースプロンプトの設計方針・制約に忠実な美麗なインフォグラフィック図解を生成するための「英語プロンプト」を出力してください。\n\n【推奨ベースプロンプト】:\n${basePrompt}\n\n【Mermaid図】:\n${mermaidCode}\n\n回答はプロンプト（英語）のみを引用形式で出力してください。`
      : `Understand the structure and meaning of the Mermaid diagram below, and output an English image-generation prompt for a clean infographic diagram that strictly follows the selected "${defaultStyle}" style and the layout and negative constraints in the recommended base prompt.\n\n[Recommended Base Prompt]:\n${basePrompt}\n\n[Mermaid Diagram]:\n${mermaidCode}\n\nRespond with only the English prompt formatted as a blockquote.`;

    if (window.backend && window.backend.queryLLMAsync) {
      resolveRoutedTextModelAsync({ inputText: mermaidCode, instruction: 'infographic prompt', opKind: 'ask', promptPayload })
        .then((routed) => dispatchProtectedQueryLLM(reqId, routed.prompt, routed.cfg))
        .catch(() => dispatchProtectedQueryLLM(reqId, promptPayload, config.text));
    } else {
      setTimeout(() => { window.__onLLMResult(reqId, `> ${basePrompt}`, ''); }, 1500);
    }
  }

  // --- Local Fallback / Offline PNG Renderer ---
  async function renderMermaidToImage() {
    clearGhostText();
    const { editor, tab: curTab, previewPane: targetPreviewPane } = getActivePaneTarget();
    if (!curTab || !editor) return;

    const mermaidCode = extractMermaidAtCursor(editor, targetPreviewPane) || '';

    if (!mermaidCode) {
      showMessage(t("noMermaidFound") || "No Mermaid diagram found near cursor", 4000);
      return;
    }

    const renderId = "mermaid-render-" + Date.now();
    try {
      await ensureMermaidLibraries();
      const tone = (typeof applyMermaidTone === "function" && applyMermaidTone()) || "auto";

      let drawn = mermaidCode;
      let svgHtml = "";
      try {
        const rendered = await window.mermaid.render(renderId, drawn);
        svgHtml = rendered.svg;
      } catch (firstErr) {
        removeMermaidLeftovers(renderId);
        throw firstErr;
      }

      const tempContainer = document.createElement("div");
      tempContainer.className = "mermaid-container tone-" + (tone || "dark");
      tempContainer.style.position = "fixed";
      tempContainer.style.left = "-9999px";
      tempContainer.style.top = "-9999px";
      tempContainer.style.visibility = "hidden";
      tempContainer.dataset.mermaidSrc = drawn;
      tempContainer.innerHTML = svgHtml;
      document.body.appendChild(tempContainer);

      let canvas;
      try {
        canvas = await rasterizeMermaidSvgToCanvas(tempContainer);
      } finally {
        if (tempContainer.parentNode) {
          tempContainer.parentNode.removeChild(tempContainer);
        }
      }

      let copiedToClipboard = false;
      try {
        copiedToClipboard = await writeCanvasPngToClipboard(canvas);
      } catch (clipErr) {
        console.warn("Clipboard write failed:", clipErr);
      }

      const dataUrl = canvas.toDataURL("image/png");
      const base64Data = dataUrl.replace(/^data:image\/png;base64,/, "");

      let insertedInNote = false;
      if (window.backend && window.backend.saveAsset) {
        try {
          const noteDir = await getNoteDir(curTab);
          const assetRes = await window.backend.saveAsset(noteDir, "png", base64Data);
          if (assetRes && assetRes.RelPath) {
            const relSlash = assetRes.RelPath.replace(/\\/g, "/");
            const safePath = (window.FileAnchor && typeof window.FileAnchor.encodeLinkTarget === "function")
              ? window.FileAnchor.encodeLinkTarget(relSlash)
              : relSlash.replace(/%/g, "%25").replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
            const imgMarkdown = `\n\n![Diagram](${safePath})\n`;

            const val = editor.value;
            const mermaidBlockIdx = val.indexOf(mermaidCode);
            let insertPos = editor.selectionEnd;
            if (mermaidBlockIdx !== -1) {
              const fenceEnd = val.indexOf("```", mermaidBlockIdx + mermaidCode.length);
              if (fenceEnd !== -1) {
                insertPos = fenceEnd + 3;
              }
            }
            editor.setSelectionRange(insertPos, insertPos);
            insertTextWithUndo(imgMarkdown, editor);
            const isSecondary = typeof editorSecondary !== 'undefined' && editorSecondary && editor === editorSecondary;
            if (!isSecondary && typeof cachedLineCount !== 'undefined') cachedLineCount = 0;
            curTab.content = editor.value;
            curTab.isDirty = true;
            renderTabs();
            if (isSecondary) updateSecondaryLineNumbers(); else updateLineNumbers();
            updateStatusBar();
            if (isSecondary) {
              if (typeof activeTabId !== 'undefined' && curTab.id === activeTabId && editorEl && editorEl.value !== editor.value) {
                mirrorEditorText(editorEl, editor);
                if (typeof cachedLineCount !== 'undefined') cachedLineCount = 0;
                updateLineNumbers();
                if (typeof isPreviewMode !== 'undefined' && isPreviewMode) renderPreview();
              }
            } else {
              if (typeof isPreviewMode !== 'undefined' && isPreviewMode) renderPreview();
              if (isSplitMode && secondaryTabId === curTab.id) {
                if (secondaryViewMode === 'preview') renderSecondaryPreview();
                else if (editorSecondary && editorSecondary.value !== editor.value) {
                  mirrorEditorText(editorSecondary, editor);
                  scheduleUpdateSecondaryLineNumbers();
                }
              }
            }
            insertedInNote = true;
          }
        } catch (assetErr) {
          console.warn("Save asset failed:", assetErr);
        }
      }

      if (insertedInNote && copiedToClipboard) {
        showMessage(t("mermaidImageSavedAndCopied") || "Diagram saved to assets and copied to clipboard!", 3500);
      } else if (copiedToClipboard) {
        showMessage(t("mermaidCopiedImage") || "Diagram copied to clipboard as image!", 3500);
      } else if (insertedInNote) {
        showMessage("Diagram saved to assets and inserted in note.", 3500);
      } else {
        downloadCanvasAsPng(canvas, `diagram_${Date.now()}.png`);
        showMessage("Downloaded diagram as PNG file.", 3500);
      }
    } catch (err) {
      removeMermaidLeftovers(renderId);
      removeMermaidLeftovers(renderId + "r");
      console.error("Render mermaid to image error:", err);
      showMessage(t("mermaidExportError", { err: err.message || String(err) }) || ("Export error: " + err.message), 4000, { important: true });
    }
  }

  // --- Phase 3: Ambient Context Engine (Serendipity Recall) ---
  let ambientDebounceTimer = null;

  function triggerAmbientContextDebounced() {
    if (!statAmbientContainer || !workspaceNotes || workspaceNotes.length === 0) {
      if (ambientDebounceTimer) {
        clearTimeout(ambientDebounceTimer);
        ambientDebounceTimer = null;
      }
      return;
    }
    if (ambientDebounceTimer) clearTimeout(ambientDebounceTimer);
    ambientDebounceTimer = setTimeout(() => {
      ambientDebounceTimer = null;
      triggerAmbientContextImmediate();
    }, 1200);
  }

  function triggerAmbientContextImmediate() {
    if (!statAmbientContainer) return;
    if (!workspaceNotes || workspaceNotes.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    const { editor, tab: curTab } = getActivePaneTarget();
    if (!editor) return;

    const val = editor.value;
    const curPos = editor.selectionStart;
    // Extract context: current line and recent 250 characters before cursor
    const lineStart = Math.max(0, val.lastIndexOf('\n', curPos - 1) + 1);
    const lineEnd = val.indexOf('\n', curPos);
    const curLine = val.substring(lineStart, lineEnd === -1 ? val.length : lineEnd).trim();
    const recentChunk = val.substring(Math.max(0, curPos - 250), curPos).trim();

    // Extract significant keywords (length >= 2, non-trivial)
    const combined = `${curLine} ${recentChunk}`;
    const words = combined.match(/[\u4e00-\u9faf\u3040-\u309f\u30a0-\u30ffa-zA-Z0-9_-]{2,}/g) || [];
    const stopWords = new Set(['this', 'that', 'with', 'from', 'have', 'were', 'what', 'which', 'また', 'これ', 'それ', 'その', 'です', 'ます', 'ある', 'する', 'こと', 'よう', 'ため', 'など', 'への', 'から', 'まで']);
    const uniqueKeywords = [...new Set(words.filter(w => !stopWords.has(w.toLowerCase()) && w.length >= 2))].slice(0, 8);

    if (uniqueKeywords.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    const currentPath = (curTab && curTab.path) || '';

    const lowerKeywords = uniqueKeywords.map(k => k.toLowerCase());

    // Score notes based on BM25-style keyword occurrence in title and snippet
    const scored = [];
    for (const note of workspaceNotes) {
      if (note.path === currentPath) continue; // Skip active note itself

      let score = 0;
      const lowerTitle = note._lowerTitle || (note.title || '').toLowerCase();
      const lowerSnippet = note._lowerSnippet || (note.snippet || '').toLowerCase();
      const lowerRel = note._lowerRel || (note.relPath || '').toLowerCase();

      for (const lowerKw of lowerKeywords) {
        if (lowerTitle.includes(lowerKw)) score += 3;
        if (lowerSnippet.includes(lowerKw)) score += 1.5;
        if (lowerRel.includes(lowerKw)) score += 1;
      }

      if (score > 0) {
        scored.push({ note, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const topPicks = scored.slice(0, 2);

    if (topPicks.length === 0) {
      statAmbientContainer.classList.add('hidden');
      statAmbientContainer.innerHTML = '';
      return;
    }

    statAmbientContainer.innerHTML = '';
    for (const item of topPicks) {
      const pill = document.createElement('div');
      pill.className = 'ambient-pill';
      pill.title = `${item.note.title} (${item.note.relPath})\n${item.note.snippet}`;
      pill.innerHTML = `<span class="ambient-pill-icon">✦</span> ${escapeHtml(item.note.title)}`;
      pill.onclick = async () => {
        if (window.backend && window.backend.readFileByPath) {
          try {
            const res = await window.backend.readFileByPath(item.note.path);
            if (res && res.content !== undefined) {
              createTab(res.title, res.content, res.path, res.encoding);
            }
          } catch (e) {
            showMessage(`${t('openError')}${goErr(e.message || e)}`, 4000, { important: true });
          }
        }
      };
      statAmbientContainer.appendChild(pill);
    }
    statAmbientContainer.classList.remove('hidden');
  }
      // @syki-bundle-body-end


      Object.defineProperties(SykiApp, {
        currentInlinePromptContext: { get() { return currentInlinePromptContext; }, set(v) { currentInlinePromptContext = v; }, enumerable: true, configurable: true },
        barVoice: { get() { return barVoice; }, set(v) { barVoice = v; }, enumerable: true, configurable: true },
        lastInlineBarVoiceAt: { get() { return lastInlineBarVoiceAt; }, set(v) { lastInlineBarVoiceAt = v; }, enumerable: true, configurable: true },
        askBarFade: { get() { return askBarFade; }, set(v) { askBarFade = v; }, enumerable: true, configurable: true },
        inlinePromptBarA11y: { get() { return inlinePromptBarA11y; }, set(v) { inlinePromptBarA11y = v; }, enumerable: true, configurable: true },
        inlinePromptBarBound: { get() { return inlinePromptBarBound; }, set(v) { inlinePromptBarBound = v; }, enumerable: true, configurable: true },
        btnAiChoiceLite: { get() { return btnAiChoiceLite; }, set(v) { btnAiChoiceLite = v; }, enumerable: true, configurable: true },
        btnAiChoiceLocal: { get() { return btnAiChoiceLocal; }, set(v) { btnAiChoiceLocal = v; }, enumerable: true, configurable: true },
        btnAiChoiceCloud: { get() { return btnAiChoiceCloud; }, set(v) { btnAiChoiceCloud = v; }, enumerable: true, configurable: true },
        btnAiChoiceLater: { get() { return btnAiChoiceLater; }, set(v) { btnAiChoiceLater = v; }, enumerable: true, configurable: true },
        btnAiChoiceLiteCancel: { get() { return btnAiChoiceLiteCancel; }, set(v) { btnAiChoiceLiteCancel = v; }, enumerable: true, configurable: true },
        inlinePromptChoiceActions: { get() { return inlinePromptChoiceActions; }, set(v) { inlinePromptChoiceActions = v; }, enumerable: true, configurable: true },
        inlinePromptLiteProgress: { get() { return inlinePromptLiteProgress; }, set(v) { inlinePromptLiteProgress = v; }, enumerable: true, configurable: true },
        inlinePromptLiteStatus: { get() { return inlinePromptLiteStatus; }, set(v) { inlinePromptLiteStatus = v; }, enumerable: true, configurable: true },
        inlinePromptLiteBar: { get() { return inlinePromptLiteBar; }, set(v) { inlinePromptLiteBar = v; }, enumerable: true, configurable: true },
        askDraft: { get() { return askDraft; }, set(v) { askDraft = v; }, enumerable: true, configurable: true },
        askConsentShown: { get() { return askConsentShown; }, set(v) { askConsentShown = v; }, enumerable: true, configurable: true },
        askConsentShownAt: { get() { return askConsentShownAt; }, set(v) { askConsentShownAt = v; }, enumerable: true, configurable: true },
        aiChoiceDismissedForSession: { get() { return aiChoiceDismissedForSession; }, set(v) { aiChoiceDismissedForSession = v; }, enumerable: true, configurable: true },
        askErrorShown: { get() { return askErrorShown; }, set(v) { askErrorShown = v; }, enumerable: true, configurable: true },
        askErrorPiiFailClosed: { get() { return askErrorPiiFailClosed; }, set(v) { askErrorPiiFailClosed = v; }, enumerable: true, configurable: true },
        isAiCliMode: { get() { return isAiCliMode; }, set(v) { isAiCliMode = v; }, enumerable: true, configurable: true },
        isAiCliGenerating: { get() { return isAiCliGenerating; }, set(v) { isAiCliGenerating = v; }, enumerable: true, configurable: true },
        activeAiCliGenReqId: { get() { return activeAiCliGenReqId; }, set(v) { activeAiCliGenReqId = v; }, enumerable: true, configurable: true },
        cliBadgeVerdict: { get() { return cliBadgeVerdict; }, set(v) { cliBadgeVerdict = v; }, enumerable: true, configurable: true },
        cliFilterBarBound: { get() { return cliFilterBarBound; }, set(v) { cliFilterBarBound = v; }, enumerable: true, configurable: true },
        cliBarFade: { get() { return cliBarFade; }, set(v) { cliBarFade = v; }, enumerable: true, configurable: true },
        cliFilterBarA11y: { get() { return cliFilterBarA11y; }, set(v) { cliFilterBarA11y = v; }, enumerable: true, configurable: true },
        activeCliReqId: { get() { return activeCliReqId; }, set(v) { activeCliReqId = v; }, enumerable: true, configurable: true },
        isCliFilterRunning: { get() { return isCliFilterRunning; }, set(v) { isCliFilterRunning = v; }, enumerable: true, configurable: true },
        voiceModulesInitialized: { get() { return voiceModulesInitialized; }, set(v) { voiceModulesInitialized = v; }, enumerable: true, configurable: true },
        pendingEarlyVoiceAfterDefer: { get() { return pendingEarlyVoiceAfterDefer; }, set(v) { pendingEarlyVoiceAfterDefer = v; }, enumerable: true, configurable: true },
        ambientDebounceTimer: { get() { return ambientDebounceTimer; }, set(v) { ambientDebounceTimer = v; }, enumerable: true, configurable: true },
        resolveAskTarget: { get() { return resolveAskTarget; }, enumerable: true, configurable: true },
        askInsertPos: { get() { return askInsertPos; }, enumerable: true, configurable: true },
        askTargetLabel: { get() { return askTargetLabel; }, enumerable: true, configurable: true },
        isAskBarOpen: { get() { return isAskBarOpen; }, enumerable: true, configurable: true },
        overlayInsets: { get() { return overlayInsets; }, enumerable: true, configurable: true },
        panelTopEdge: { get() { return panelTopEdge; }, enumerable: true, configurable: true },
        dockPanelBar: { get() { return dockPanelBar; }, enumerable: true, configurable: true },
        bindInlinePromptBarOnce: { get() { return bindInlinePromptBarOnce; }, enumerable: true, configurable: true },
        ensureInlinePromptBarHydrated: { get() { return ensureInlinePromptBarHydrated; }, enumerable: true, configurable: true },
        editorForTab: { get() { return editorForTab; }, enumerable: true, configurable: true },
        offsetAfterEdit: { get() { return offsetAfterEdit; }, enumerable: true, configurable: true },
        nearestOccurrence: { get() { return nearestOccurrence; }, enumerable: true, configurable: true },
        trimmedSpan: { get() { return trimmedSpan; }, enumerable: true, configurable: true },
        refreshAskContext: { get() { return refreshAskContext; }, enumerable: true, configurable: true },
        INLINE_REWRITE_PRESETS: { get() { return INLINE_REWRITE_PRESETS; }, enumerable: true, configurable: true },
        isJapanesePromptContext: { get() { return isJapanesePromptContext; }, enumerable: true, configurable: true },
        resolveInlineRewritePresetInstruction: { get() { return resolveInlineRewritePresetInstruction; }, enumerable: true, configurable: true },
        refreshInlinePromptSuggestions: { get() { return refreshInlinePromptSuggestions; }, enumerable: true, configurable: true },
        openInlinePromptBar: { get() { return openInlinePromptBar; }, enumerable: true, configurable: true },
        openInlinePromptBarSync: { get() { return openInlinePromptBarSync; }, enumerable: true, configurable: true },
        syncInlinePromptBadgeA11y: { get() { return syncInlinePromptBadgeA11y; }, enumerable: true, configurable: true },
        toggleInlinePromptMode: { get() { return toggleInlinePromptMode; }, enumerable: true, configurable: true },
        askBarOutdated: { get() { return askBarOutdated; }, enumerable: true, configurable: true },
        followAskBarToActiveTab: { get() { return followAskBarToActiveTab; }, enumerable: true, configurable: true },
        ASK_DRAFT_MS: { get() { return ASK_DRAFT_MS; }, enumerable: true, configurable: true },
        closeAskBarForSettings: { get() { return closeAskBarForSettings; }, enumerable: true, configurable: true },
        openAskBarWithPreset: { get() { return openAskBarWithPreset; }, enumerable: true, configurable: true },
        cliBarHoldsText: { get() { return cliBarHoldsText; }, enumerable: true, configurable: true },
        askBarHoldsText: { get() { return askBarHoldsText; }, enumerable: true, configurable: true },
        askDestination: { get() { return askDestination; }, enumerable: true, configurable: true },
        cloudConsentMap: { get() { return cloudConsentMap; }, enumerable: true, configurable: true },
        cloudConsentGiven: { get() { return cloudConsentGiven; }, enumerable: true, configurable: true },
        cloudConsentHosts: { get() { return cloudConsentHosts; }, enumerable: true, configurable: true },
        rememberCloudConsent: { get() { return rememberCloudConsent; }, enumerable: true, configurable: true },
        needsCloudConsent: { get() { return needsCloudConsent; }, enumerable: true, configurable: true },
        updateAskDestination: { get() { return updateAskDestination; }, enumerable: true, configurable: true },
        setInlinePromptConsent: { get() { return setInlinePromptConsent; }, enumerable: true, configurable: true },
        allowCloudConsent: { get() { return allowCloudConsent; }, enumerable: true, configurable: true },
        declineCloudConsent: { get() { return declineCloudConsent; }, enumerable: true, configurable: true },
        renderCloudConsentRow: { get() { return renderCloudConsentRow; }, enumerable: true, configurable: true },
        setInlinePromptSetupState: { get() { return setInlinePromptSetupState; }, enumerable: true, configurable: true },
        aiChoiceNeeded: { get() { return aiChoiceNeeded; }, enumerable: true, configurable: true },
        setInlinePromptChoiceState: { get() { return setInlinePromptChoiceState; }, enumerable: true, configurable: true },
        markAiChoiceMade: { get() { return markAiChoiceMade; }, enumerable: true, configurable: true },
        LOCAL_OR_UNSET_TEXT_PROVIDERS: { get() { return LOCAL_OR_UNSET_TEXT_PROVIDERS; }, enumerable: true, configurable: true },
        isTextModelUnset: { get() { return isTextModelUnset; }, enumerable: true, configurable: true },
        syncCloudQuickPickChips: { get() { return syncCloudQuickPickChips; }, enumerable: true, configurable: true },
        setAiSetupIntentUi: { get() { return setAiSetupIntentUi; }, enumerable: true, configurable: true },
        openAiModelsSettings: { get() { return openAiModelsSettings; }, enumerable: true, configurable: true },
        describeLlmFailure: { get() { return describeLlmFailure; }, enumerable: true, configurable: true },
        setInlinePromptError: { get() { return setInlinePromptError; }, enumerable: true, configurable: true },
        askFailureToast: { get() { return askFailureToast; }, enumerable: true, configurable: true },
        showAskFailure: { get() { return showAskFailure; }, enumerable: true, configurable: true },
        closeInlinePromptBar: { get() { return closeInlinePromptBar; }, enumerable: true, configurable: true },
        executeInlinePromptQuery: { get() { return executeInlinePromptQuery; }, enumerable: true, configurable: true },
        triggerAICorrection: { get() { return triggerAICorrection; }, enumerable: true, configurable: true },
        isImeComposingKey: { get() { return isImeComposingKey; }, enumerable: true, configurable: true },
        bindInlinePromptListeners: { get() { return bindInlinePromptListeners; }, enumerable: true, configurable: true },
        setInlineLiteInstallUi: { get() { return setInlineLiteInstallUi; }, enumerable: true, configurable: true },
        commitSykiLiteConfig: { get() { return commitSykiLiteConfig; }, enumerable: true, configurable: true },
        bindAiChoiceButtons: { get() { return bindAiChoiceButtons; }, enumerable: true, configurable: true },
        CLI_PRESET_SNIPPETS: { get() { return CLI_PRESET_SNIPPETS; }, enumerable: true, configurable: true },
        cliPresetLabel: { get() { return cliPresetLabel; }, enumerable: true, configurable: true },
        cliPresetSnippets: { get() { return cliPresetSnippets; }, enumerable: true, configurable: true },
        commandPresetItems: { get() { return commandPresetItems; }, enumerable: true, configurable: true },
        refreshCliSnippetsDatalist: { get() { return refreshCliSnippetsDatalist; }, enumerable: true, configurable: true },
        updateCliFilterBarModeUI: { get() { return updateCliFilterBarModeUI; }, enumerable: true, configurable: true },
        COMMAND_BAR_MODE_KEY: { get() { return COMMAND_BAR_MODE_KEY; }, enumerable: true, configurable: true },
        readCommandBarMode: { get() { return readCommandBarMode; }, enumerable: true, configurable: true },
        setCliMode: { get() { return setCliMode; }, enumerable: true, configurable: true },
        refreshCommandPresets: { get() { return refreshCommandPresets; }, enumerable: true, configurable: true },
        toggleCommandBarMode: { get() { return toggleCommandBarMode; }, enumerable: true, configurable: true },
        bindCliFilterBarOnce: { get() { return bindCliFilterBarOnce; }, enumerable: true, configurable: true },
        ensureCliFilterBarHydrated: { get() { return ensureCliFilterBarHydrated; }, enumerable: true, configurable: true },
        updateCliFilterPreview: { get() { return updateCliFilterPreview; }, enumerable: true, configurable: true },
        syncCliFilterPreviewExpanded: { get() { return syncCliFilterPreviewExpanded; }, enumerable: true, configurable: true },
        toggleCliFilterPreview: { get() { return toggleCliFilterPreview; }, enumerable: true, configurable: true },
        positionCliBar: { get() { return positionCliBar; }, enumerable: true, configurable: true },
        openCommandBar: { get() { return openCommandBar; }, enumerable: true, configurable: true },
        openCommandBarSync: { get() { return openCommandBarSync; }, enumerable: true, configurable: true },
        resetCliFilterUI: { get() { return resetCliFilterUI; }, enumerable: true, configurable: true },
        cancelActiveCliFilter: { get() { return cancelActiveCliFilter; }, enumerable: true, configurable: true },
        ensureVoiceModules: { get() { return ensureVoiceModules; }, enumerable: true, configurable: true },
        triggerVoiceToggle: { get() { return triggerVoiceToggle; }, enumerable: true, configurable: true },
        closeCliFilterBar: { get() { return closeCliFilterBar; }, enumerable: true, configurable: true },
        borrowedApiKey: { get() { return borrowedApiKey; }, enumerable: true, configurable: true },
        generateAiCliCommand: { get() { return generateAiCliCommand; }, enumerable: true, configurable: true },
        cliResultPlacement: { get() { return cliResultPlacement; }, enumerable: true, configurable: true },
        isCliOutputSameAsInput: { get() { return isCliOutputSameAsInput; }, enumerable: true, configurable: true },
        insertCliOutputBelow: { get() { return insertCliOutputBelow; }, enumerable: true, configurable: true },
        replaceWithCliOutput: { get() { return replaceWithCliOutput; }, enumerable: true, configurable: true },
        executeCliFilter: { get() { return executeCliFilter; }, enumerable: true, configurable: true },
        bindCliFilterInputListeners: { get() { return bindCliFilterInputListeners; }, enumerable: true, configurable: true },
        DEGRAM_MERMAID_SYSTEM_PROMPT: { get() { return DEGRAM_MERMAID_SYSTEM_PROMPT; }, enumerable: true, configurable: true },
        convertSelectionToMermaid: { get() { return convertSelectionToMermaid; }, enumerable: true, configurable: true },
        extractMermaidAtCursor: { get() { return extractMermaidAtCursor; }, enumerable: true, configurable: true },
        generateImageFromMermaid: { get() { return generateImageFromMermaid; }, enumerable: true, configurable: true },
        generateImagePromptFromMermaid: { get() { return generateImagePromptFromMermaid; }, enumerable: true, configurable: true },
        renderMermaidToImage: { get() { return renderMermaidToImage; }, enumerable: true, configurable: true },
        triggerAmbientContextDebounced: { get() { return triggerAmbientContextDebounced; }, enumerable: true, configurable: true },
        triggerAmbientContextImmediate: { get() { return triggerAmbientContextImmediate; }, enumerable: true, configurable: true },
      });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
