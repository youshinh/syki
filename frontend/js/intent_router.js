(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.IntentRouter = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HISTORY_STORAGE_KEY = 'syki_intent_history_v1';
  const HISTORY_MAX = 16;

  const INTENT_CHOICES = [
    { id: 'ask_ai', description: 'Answer a question, explain, brainstorm, or generate general text in the note.' },
    { id: 'edit_note', description: 'Rewrite, proofread, summarize, translate, or reformat the selected/current text in place.' },
    { id: 'diagram', description: 'Create a Mermaid diagram (flowchart, sequence, ER, architecture, mindmap) from the request or note.' },
    { id: 'search_semantic', description: 'Search past notes/scraps by meaning, topic, or vague memory (natural language).' },
    { id: 'search_grep', description: 'Search past notes/scraps by exact keyword, identifier, symbol, code, or regex.' },
    { id: 'send_agent', description: 'Delegate a coding, debugging, shell command, or file task to the right-side Agent/Terminal pane.' },
    { id: 'run_cli', description: 'Generate and run a shell/CLI pipeline command over the selected text or local environment (e.g. ping IPs, curl URLs, sort/dedupe/aggregate CSV/JSON/logs).' },
    { id: 'infographic', description: 'Generate an infographic / visual slide image from the selected text or Mermaid diagram.' }
  ];

  const VALID_ROUTES = new Set(INTENT_CHOICES.map((c) => c.id));

  const SYSTEM_HINT = [
    'Route the user request from the AI/voice bar to exactly one action ID.',
    'Use [UI State] and [Recent History] (especially user corrections) as strong signals:',
    '- If hasSelection=true and the user asks to shorten, fix, translate, format, summarize into meeting minutes, or rewrite, prefer edit_note.',
    '- If the user asks to find/look up past notes by topic or memory, prefer search_semantic; for exact symbols/code/regex, prefer search_grep.',
    '- If agentRunning=true or the task asks to run commands, fix tests, or edit repository files, prefer send_agent.',
    '- If the user asks for a diagram/chart/flow/ER/mindmap, prefer diagram.',
    '- If the user asks to run a local check/command/script over text or OS (e.g. ping, curl, HTTP status, CSV/JSON/log filtering or aggregation), prefer run_cli.',
    '- If the user asks to generate an infographic or visual slide image (not a Mermaid text diagram), prefer infographic.',
    '- Otherwise prefer ask_ai.'
  ].join('\n');

  function extractSearchQuery(rawInput) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) return '';
    let q = trimmed
      .replace(/^(?:search\s+for|find\s+notes?\s+(?:about|on)|grep\s+for)\s+/i, '')
      .replace(/^(?:grep|rg|search|検索)\s+/i, '')
      .replace(/(?:のメモ|のノート)?(?:を)?(?:意味検索|セマンティック検索|全文検索|grep検索|検索)(?:して|する)?[。．.!！?？]*$/i, '')
      .replace(/(?:のメモ|のノート)?(?:を)?(?:探して|さがして|調べて|しらべて)[。．.!！?？]*$/i, '')
      .trim();
    return q || trimmed;
  }

  const SEARCH_HINT_RE = /(?:検索|探して|さがして|調べて|しらべて|どこ|以前|過去|メモ|\bgrep\b|\bsearch\b|\bfind\b)/i;

  function matchFastRule(rawInput, _uiState) {
    const s = String(rawInput || '').trim();
    if (!s) return null;
    if (s.startsWith('/') || s.startsWith('@')) return null;

    if (/^(?:grep|rg)\s+\S+/i.test(s)) {
      return { route: 'search_grep', by: 'rule', query: extractSearchQuery(s) };
    }
    if (/(?:意味検索|セマンティック検索|semantic\s+search)/i.test(s)) {
      return { route: 'search_semantic', by: 'rule', query: extractSearchQuery(s) };
    }
    if (/(?:grep|完全一致).*(?:検索|探して|調べて|search|find)/i.test(s)) {
      return { route: 'search_grep', by: 'rule', query: extractSearchQuery(s) };
    }
    if (/(?:検索|探して|さがして|調べて|しらべて|\bsearch\b|\bfind\b)/i.test(s) &&
        (/\b[A-Z][A-Z0-9_]{2,}\b/.test(s) ||
         /(?:^|[\s"'`])\.[a-zA-Z0-9_.-]{2,}/.test(s) ||
         /\b[\w-]+\.(?:rs|js|ts|mjs|md|json|toml|yaml|yml|env|log|ps1|py|css|html)\b/i.test(s))) {
      return { route: 'search_grep', by: 'rule', query: extractSearchQuery(s) };
    }
    if (/(?:インフォグラフィック|図解画像|スライド風.*画像|画像にして|画像化して|infographic)/i.test(s)) {
      return { route: 'infographic', by: 'rule', query: '' };
    }
    if (/(?:mermaid|フローチャート|シーケンス図|構成図|er図|マインドマップ|図にして|図解して|draw\s+a\s+diagram)/i.test(s)) {
      return { route: 'diagram', by: 'rule', query: '' };
    }
    if (/(?:エージェントに|エージェントで|agentに|ターミナルで|シェルで実行|右ペインで)/i.test(s)) {
      return { route: 'send_agent', by: 'rule', query: '' };
    }
    if (/(?:\bping\b|疎通確認|疎通状態|\bcurl\b|httpステータス|ポート確認|重複除去|重複行|集計して|ワンライナー|パイプ処理|コマンド生成)/i.test(s)) {
      return { route: 'run_cli', by: 'rule', query: '' };
    }
    const hasEditVerb = /(?:議事録|要約|箇条書き|校正|添削|整形|清書|リライト|言い換|言いかえ|言換|パラフレーズ|短縮|短く|書き直|書き換|置き換|置換|翻訳|英訳|和訳|summarize|summary|rewrite|paraphrase|rephrase|reword|polish|refine|clean\s+up|condense|shorten|proofread|translate|format|minutes)/i.test(s);
    const hasExplainAsk = /(?:説明して|解説して|教えて|何をして|どういう意味|なぜ|どうして|\bexplain\b|\bwhat\s+does\b)/i.test(s);
    if (_uiState && _uiState.hasSelection &&
        !(hasExplainAsk && !hasEditVerb) &&
        /(?:議事録|要約|箇条書き|校正|添削|整形|清書|リライト|言い換|言いかえ|言換|パラフレーズ|別表現|わかりやすく|分かりやすく|柔らかく|やわらかく|敬語|カジュアル|ですます|だである|短縮|短く|詳し|膨らま|追記|補完|書き直|書き換|置き換|置換|翻訳|英訳|和訳|まとめて|整えて|直して|簡潔に|丁寧に|summarize|summary|rewrite|paraphrase|rephrase|reword|polish|refine|clean\s+up|condense|shorten|expand|elaborate|simplify|formal|casual|polite|shorter|longer|proofread|translate|format|minutes)/i.test(s)) {
      return { route: 'edit_note', by: 'rule', query: '' };
    }
    if (_uiState && !_uiState.hasSelection && !SEARCH_HINT_RE.test(s) &&
        /(?:たたき台|下書き|構成案|洗い出して|チェック観点|チェックリスト|要約して|まとめて|サマリーして)/.test(s)) {
      return { route: 'ask_ai', by: 'rule', query: '' };
    }
    if (_uiState && !_uiState.hasSelection && _uiState.hasEditorContent && /^(?:(?:これを|ノートを|全体を)?(?:要約|サマリー)(?:して|お願い|してください)?|(?:summarize|summary)(?:\s+(?:this|note|it))?)[。．.!！?？]*$/i.test(s)) {
      return { route: 'ask_ai', by: 'rule', query: '' };
    }
    return null;
  }

  function getStorage(storage) {
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch (_) { /* ignore */ }
    return null;
  }

  function loadHistory(storage) {
    const st = getStorage(storage);
    if (!st) return [];
    try {
      const raw = st.getItem(HISTORY_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(-HISTORY_MAX) : [];
    } catch (_) {
      return [];
    }
  }

  function saveHistory(list, storage) {
    const st = getStorage(storage);
    if (!st) return;
    try {
      st.setItem(HISTORY_STORAGE_KEY, JSON.stringify(list.slice(-HISTORY_MAX)));
    } catch (_) { /* ignore quota */ }
  }

  function recordIntent(entry, storage) {
    const list = loadHistory(storage);
    const id = (entry && entry.id) || ('ih_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));
    const item = {
      id,
      text: String((entry && entry.text) || '').trim().slice(0, 60),
      route: String((entry && entry.route) || 'ask_ai'),
      by: String((entry && entry.by) || 'decision'),
      ts: (entry && entry.ts) || Date.now()
    };
    if (entry && entry.correctedTo) item.correctedTo = String(entry.correctedTo);
    list.push(item);
    saveHistory(list.slice(-HISTORY_MAX), storage);
    return id;
  }

  function recordCorrection(historyId, correctedTo, storageOrOpts) {
    const target = String(correctedTo || '').trim();
    if (!VALID_ROUTES.has(target)) return false;
    const isStorageObj = storageOrOpts && typeof storageOrOpts.getItem === 'function' && typeof storageOrOpts.setItem === 'function';
    const opts = (!isStorageObj && storageOrOpts && typeof storageOrOpts === 'object') ? storageOrOpts : {};
    const storage = isStorageObj ? storageOrOpts : opts.storage;
    const list = loadHistory(storage);
    const idStr = historyId ? String(historyId) : '';
    let updated = false;
    if (idStr) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] && list[i].id === idStr) {
          list[i].correctedTo = target;
          list[i].correctedAt = Date.now();
          updated = true;
          break;
        }
      }
    }
    if (!updated && opts.text && opts.route) {
      list.push({
        id: idStr || ('ih_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6)),
        text: String(opts.text).trim().slice(0, 60),
        route: String(opts.route),
        by: 'correction',
        ts: Date.now(),
        correctedTo: target,
        correctedAt: Date.now()
      });
      updated = true;
    }
    if (updated) {
      saveHistory(list.slice(-HISTORY_MAX), storage);
    }
    return updated;
  }

  function normalizePromptText(text) {
    return String(text || '').trim().slice(0, 60).replace(/\s+/g, ' ').toLowerCase();
  }

  function findSavedCorrection(rawInput, history) {
    const target = normalizePromptText(rawInput);
    if (!target || !Array.isArray(history) || history.length === 0) return null;
    for (let i = history.length - 1; i >= 0; i--) {
      const item = history[i];
      if (!item || typeof item.correctedTo !== 'string' || !VALID_ROUTES.has(item.correctedTo)) continue;
      if (normalizePromptText(item.text) === target) {
        return {
          route: item.correctedTo,
          by: 'correction',
          query: (item.correctedTo === 'search_semantic' || item.correctedTo === 'search_grep')
            ? extractSearchQuery(rawInput)
            : '',
          historyId: item.id || ''
        };
      }
    }
    return null;
  }

  function formatHistoryHint(history, maxItems) {
    const limit = typeof maxItems === 'number' && maxItems > 0 ? maxItems : 5;
    if (!Array.isArray(history) || history.length === 0) return '';
    const corrected = history.filter((h) => h && h.correctedTo).slice(-Math.min(3, limit));
    const recent = history.filter((h) => h && !h.correctedTo).slice(-Math.max(0, limit - corrected.length));
    const picked = corrected.concat(recent);
    return picked.map((h) => {
      const label = h.correctedTo ? `${h.correctedTo} (corrected from ${h.route})` : h.route;
      return `- "${String(h.text || '').replace(/\s+/g, ' ')}" -> ${label}`;
    }).join('\n');
  }

  function buildDecisionPayload(rawInput, uiState, history, stripSecrets) {
    const st = uiState || {};
    const sanitize = typeof stripSecrets === 'function' ? stripSecrets : (s) => String(s || '');
    const selPreview = st.selectionPreview ? sanitize(String(st.selectionPreview).replace(/\s+/g, ' ').slice(0, 60)) : '';
    const stateLine = [
      `source=${st.source || 'bar_text'}`,
      `hasSelection=${!!st.hasSelection}(${Number(st.selectionChars || 0)}ch)`,
      selPreview ? `selectionPreview="${selPreview}"` : '',
      st.activeFile ? `activeFile="${String(st.activeFile).slice(0, 40)}"` : '',
      `hasContent=${!!st.hasEditorContent}`,
      `rightPane=${st.rightPane || 'closed'}`,
      `agentRunning=${!!st.agentRunning}`
    ].filter(Boolean).join(', ');

    const histText = formatHistoryHint(history, 5);
    const parts = [`[UI State] ${stateLine}`];
    if (histText) {
      parts.push(`[Recent History]\n${sanitize(histText)}`);
    }
    parts.push(`[User Input]\n${sanitize(String(rawInput || '').trim())}`);
    return parts.join('\n\n');
  }

  async function routeIntent(opts) {
    const o = opts || {};
    const raw = String(o.input || '').trim();
    if (!o.enabled || !raw || raw.startsWith('/') || raw.startsWith('@')) {
      return { route: 'ask_ai', by: 'bypass', query: '' };
    }

    const history = loadHistory(o.storage);
    const saved = findSavedCorrection(raw, history);
    if (saved) {
      const historyId = saved.historyId || recordIntent({
        text: raw,
        route: saved.route,
        by: 'correction',
        correctedTo: saved.route
      }, o.storage);
      return { route: saved.route, by: 'correction', query: saved.query, historyId };
    }

    const fast = matchFastRule(raw, o.uiState);
    if (fast) {
      const historyId = recordIntent({ text: raw, route: fast.route, by: 'rule' }, o.storage);
      return { route: fast.route, by: 'rule', query: fast.query || '', historyId };
    }

    if (typeof o.queryDecision !== 'function') {
      return { route: 'ask_ai', by: 'fallback', query: '' };
    }

    const payload = buildDecisionPayload(raw, o.uiState, history, o.stripSecrets);
    let res = null;
    try {
      res = await o.queryDecision({
        input: payload,
        choices: INTENT_CHOICES,
        fallback: 'ask_ai',
        prompt: SYSTEM_HINT,
        timeoutMs: Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 2500
      });
    } catch (_) {
      return { route: 'ask_ai', by: 'fallback', query: '' };
    }

    let chosen = res && typeof res.choiceId === 'string' && VALID_ROUTES.has(res.choiceId)
      ? res.choiceId
      : 'ask_ai';
    let by = (res && res.by) || 'decision';
    const topProb = (res && typeof res.topProb === 'number' && Number.isFinite(res.topProb))
      ? res.topProb
      : null;
    // Sanity guards against high-impact misroutes from the small decision model
    if ((chosen === 'search_semantic' || chosen === 'search_grep') &&
        topProb !== null && topProb < 0.55 && !SEARCH_HINT_RE.test(raw)) {
      chosen = 'ask_ai';
      by = 'decision_guard';
    } else if (o.uiState && o.uiState.hasSelection && (chosen === 'search_semantic' || chosen === 'search_grep') &&
        !SEARCH_HINT_RE.test(raw)) {
      chosen = 'edit_note';
      by = 'decision_guard';
    } else if (chosen === 'diagram' &&
        !/(?:diagram|mermaid|図|チャート|フロー|シーケンス|構成|マインドマップ|er図|\bchart\b|\bflow\b|\bgraph\b|\bdraw\b)/i.test(raw) &&
        /(?:要約|まとめ|サマリー|言い換|言換|summarize|summary|paraphrase|rephrase|reword|explain|clarify|elaborate|outline|解説|説明|質問|教えて)/i.test(raw)) {
      chosen = (o.uiState && o.uiState.hasSelection) ? 'edit_note' : 'ask_ai';
      by = 'decision_guard';
    } else if ((chosen === 'send_agent' || chosen === 'run_cli') &&
        !/(?:エージェント|agent|claude|codex|gemini|agy|ターミナル|terminal|シェル|shell|コマンド|command|\bcli\b|\bpty\b|実行して|走らせて|\brun\b|\bexec\b)/i.test(raw)) {
      chosen = (o.uiState && o.uiState.hasSelection) ? 'edit_note' : 'ask_ai';
      by = 'decision_guard';
    }
    const historyId = recordIntent({ text: raw, route: chosen, by }, o.storage);
    const query = (chosen === 'search_semantic' || chosen === 'search_grep')
      ? extractSearchQuery(raw)
      : '';

    return {
      route: chosen,
      by,
      query,
      historyId,
      reason: res && res.reason
    };
  }

  return {
    HISTORY_STORAGE_KEY,
    INTENT_CHOICES,
    SYSTEM_HINT,
    extractSearchQuery,
    matchFastRule,
    loadHistory,
    recordIntent,
    recordCorrection,
    findSavedCorrection,
    formatHistoryHint,
    buildDecisionPayload,
    routeIntent
  };
}));
