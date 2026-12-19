// syki feature module: cli_and_diagrams (extracted from frontend/js/app.js)
(function (global) {
  global.SykiFeatures = global.SykiFeatures || {};
  global.SykiFeatures.cli_and_diagrams = function register_cli_and_diagrams(SykiApp) {
    with (SykiApp) {
  // @syki-feature-body-start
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
  cliBadgeVerdict = '';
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
    if (typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout && typeof window.ChromeOverlay.bottomLayout.notifyClose === 'function') {
      window.ChromeOverlay.bottomLayout.notifyClose('cli-filter-bar');
    }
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
      if (typeof window !== 'undefined' && window.ChromeOverlay && window.ChromeOverlay.bottomLayout && typeof window.ChromeOverlay.bottomLayout.notifyClose === 'function') {
        window.ChromeOverlay.bottomLayout.notifyClose('cli-filter-bar');
      }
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


  // @syki-feature-body-end
      Object.defineProperty(SykiApp, 'isAiCliMode', { get() { return isAiCliMode; }, set(v) { isAiCliMode = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'isAiCliGenerating', { get() { return isAiCliGenerating; }, set(v) { isAiCliGenerating = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'activeAiCliGenReqId', { get() { return activeAiCliGenReqId; }, set(v) { activeAiCliGenReqId = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'cliFilterBarBound', { get() { return cliFilterBarBound; }, set(v) { cliFilterBarBound = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'cliBarFade', { get() { return cliBarFade; }, set(v) { cliBarFade = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'cliFilterBarA11y', { get() { return cliFilterBarA11y; }, set(v) { cliFilterBarA11y = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'activeCliReqId', { get() { return activeCliReqId; }, set(v) { activeCliReqId = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'isCliFilterRunning', { get() { return isCliFilterRunning; }, set(v) { isCliFilterRunning = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'ambientDebounceTimer', { get() { return ambientDebounceTimer; }, set(v) { ambientDebounceTimer = v; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'CLI_PRESET_SNIPPETS', { get() { return CLI_PRESET_SNIPPETS; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'COMMAND_BAR_MODE_KEY', { get() { return COMMAND_BAR_MODE_KEY; }, enumerable: true, configurable: true });
      Object.defineProperty(SykiApp, 'DEGRAM_MERMAID_SYSTEM_PROMPT', { get() { return DEGRAM_MERMAID_SYSTEM_PROMPT; }, enumerable: true, configurable: true });
      SykiApp.cliPresetLabel = cliPresetLabel;
      SykiApp.cliPresetSnippets = cliPresetSnippets;
      SykiApp.commandPresetItems = commandPresetItems;
      SykiApp.refreshCliSnippetsDatalist = refreshCliSnippetsDatalist;
      SykiApp.updateCliFilterBarModeUI = updateCliFilterBarModeUI;
      SykiApp.readCommandBarMode = readCommandBarMode;
      SykiApp.setCliMode = setCliMode;
      SykiApp.refreshCommandPresets = refreshCommandPresets;
      SykiApp.toggleCommandBarMode = toggleCommandBarMode;
      SykiApp.bindCliFilterBarOnce = bindCliFilterBarOnce;
      SykiApp.ensureCliFilterBarHydrated = ensureCliFilterBarHydrated;
      SykiApp.updateCliFilterPreview = updateCliFilterPreview;
      SykiApp.syncCliFilterPreviewExpanded = syncCliFilterPreviewExpanded;
      SykiApp.toggleCliFilterPreview = toggleCliFilterPreview;
      SykiApp.positionCliBar = positionCliBar;
      SykiApp.openCommandBar = openCommandBar;
      SykiApp.openCommandBarSync = openCommandBarSync;
      SykiApp.resetCliFilterUI = resetCliFilterUI;
      SykiApp.cancelActiveCliFilter = cancelActiveCliFilter;
      SykiApp.closeCliFilterBar = closeCliFilterBar;
      SykiApp.borrowedApiKey = borrowedApiKey;
      SykiApp.generateAiCliCommand = generateAiCliCommand;
      SykiApp.cliResultPlacement = cliResultPlacement;
      SykiApp.isCliOutputSameAsInput = isCliOutputSameAsInput;
      SykiApp.insertCliOutputBelow = insertCliOutputBelow;
      SykiApp.replaceWithCliOutput = replaceWithCliOutput;
      SykiApp.executeCliFilter = executeCliFilter;
      SykiApp.bindCliFilterInputListeners = bindCliFilterInputListeners;
      SykiApp.convertSelectionToMermaid = convertSelectionToMermaid;
      SykiApp.extractMermaidAtCursor = extractMermaidAtCursor;
      SykiApp.generateImageFromMermaid = generateImageFromMermaid;
      SykiApp.generateImagePromptFromMermaid = generateImagePromptFromMermaid;
      SykiApp.renderMermaidToImage = renderMermaidToImage;
      SykiApp.triggerAmbientContextDebounced = triggerAmbientContextDebounced;
      SykiApp.triggerAmbientContextImmediate = triggerAmbientContextImmediate;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
