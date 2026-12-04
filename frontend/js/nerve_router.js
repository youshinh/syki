// syki::sok Nerve Router & 7-column TSV Parser (SPEC_SYKI_NERVE_ARCHITECTURE v1.2.1)
// Deterministic 2-stage router, RAG chunk sanitizer, and <=30-token prompt injector.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.NerveRouter = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const M_MAX = 64;
  const K_MAX = 3;
  const MAX_INJECT_TOKENS = 30;
  const SCORE_CAP = 3000;
  const INIT_SCORE_LEARNED = 500;
  const INIT_SCORE_PRESET = 2000;
  const EPSILON_SHADOW_DROP = 0.10;
  const PRUNE_UNUSED_DAYS = 30;
  const MAX_HINT_CHARS = 30;

  const VALID_KINDS = new Set(['N', '!']);
  const VALID_SLOTS = new Set(['C', '4', '3', 'D', 'X', '*']);
  const VALID_STATES = new Set(['Provisional', 'Confirmed', 'Validated']);

  function clampScore(val, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(SCORE_CAP, Math.floor(n)));
  }

  function sanitizeHint(hint) {
    const s = String(hint === undefined || hint === null ? '' : hint)
      .replace(/[\t\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!s || s === '-') return '-';
    return s.slice(0, MAX_HINT_CHARS);
  }

  // Neutralize leading [N] / [!] tags in external/RAG chunks to prevent tag spoofing (§2.1).
  function sanitizeRagChunk(text) {
    return String(text === undefined || text === null ? '' : text).replace(
      /(^|[\r\n])([ \t]*)\[(N|!)\]/g,
      '$1$2\\[$3]'
    );
  }

  function classifyLenBucket(text) {
    const len = String(text || '').trim().length;
    if (len <= 120) return 'short';
    if (len <= 800) return 'medium';
    return 'long';
  }

  function estimateTokens(text) {
    const s = String(text || '');
    if (!s) return 0;
    let ascii = 0;
    let nonAscii = 0;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) < 0x80) ascii++;
      else nonAscii++;
    }
    return Math.ceil(ascii / 3.5) + Math.ceil(nonAscii * 1.1);
  }

  function parseMeta(metaInput) {
    if (!metaInput) return { version: 1, nerves: {} };
    let obj = metaInput;
    if (typeof metaInput === 'string') {
      try {
        obj = JSON.parse(metaInput);
      } catch (_) {
        return { version: 1, nerves: {} };
      }
    }
    if (!obj || typeof obj !== 'object') return { version: 1, nerves: {} };
    return {
      version: Number.isFinite(Number(obj.version)) ? Number(obj.version) : 1,
      nerves: obj.nerves && typeof obj.nerves === 'object' ? obj.nerves : {},
    };
  }

  function parseTrig(trigStr) {
    const raw = String(trigStr || '').trim();
    if (!raw || raw === '*') return [];
    const parts = raw.split('&').map((p) => p.trim()).filter(Boolean);
    const clauses = [];
    for (let i = 0; i < parts.length; i++) {
      const idx = parts[i].indexOf(':');
      if (idx <= 0) {
        clauses.push({ key: 'invalid', value: parts[i] });
      } else {
        clauses.push({
          key: parts[i].slice(0, idx).trim().toLowerCase(),
          value: parts[i].slice(idx + 1).trim(),
        });
      }
    }
    return clauses;
  }

  function parseNerveTsv(tsvText, metaInput) {
    const meta = parseMeta(metaInput);
    const lines = String(tsvText || '').split(/\r?\n/);
    const nerves = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const cols = line.split('\t');
      if (cols.length < 7) continue;

      const scoreCol = Number(cols[0].trim());
      const kind = cols[1].trim();
      const id = cols[2].trim();
      const trig = cols[3].trim();
      const slot = cols[4].trim();
      const act = cols[5].trim();
      const hint = sanitizeHint(cols.slice(6).join(' '));

      if (!VALID_KINDS.has(kind) || !id || !VALID_SLOTS.has(slot) || !act) continue;

      const m = meta.nerves[id] && typeof meta.nerves[id] === 'object' ? meta.nerves[id] : {};
      const isPreset = m.source === 'preset';
      const defaultInternal = Number.isFinite(scoreCol)
        ? clampScore(scoreCol * 100, isPreset ? INIT_SCORE_PRESET : INIT_SCORE_LEARNED)
        : (isPreset ? INIT_SCORE_PRESET : INIT_SCORE_LEARNED);
      const scoreInternal = clampScore(m.score_internal, defaultInternal);
      const state = VALID_STATES.has(m.state)
        ? m.state
        : (isPreset ? 'Validated' : 'Provisional');
      const approved = kind === '!' ? (isPreset || m.approved === true) : true;
      const clauses = parseTrig(trig);

      nerves.push({
        score: Math.floor(scoreInternal / 100),
        score_internal: scoreInternal,
        kind,
        id,
        trig,
        clauses,
        specificity: clauses.length,
        slot,
        act,
        hint,
        source: isPreset ? 'preset' : (m.source || 'learned'),
        isPreset,
        state,
        approved,
        last_fired_at: m.last_fired_at || null,
      });
    }

    return nerves;
  }

  function serializeNerveTsv(nerves) {
    if (!Array.isArray(nerves) || nerves.length === 0) return '';
    return nerves
      .map((n) => {
        const scoreDisplay = Math.floor(clampScore(n.score_internal, 0) / 100);
        const hint = sanitizeHint(n.hint);
        return [scoreDisplay, n.kind, n.id, n.trig || '*', n.slot || '*', n.act || '-', hint].join('\t');
      })
      .join('\n') + '\n';
  }

  function matchClause(clause, ctx, isPreset) {
    if (!clause) return false;
    const val = clause.value;
    switch (clause.key) {
      case 'op':
        return String(ctx.op || '') === val;
      case 'tab_kind':
        return String(ctx.tabKind || '') === val;
      case 'len_bucket':
        return String(ctx.lenBucket || '') === val;
      case 'kw': {
        if (!val) return false;
        const hay = String(ctx.text || '').toLowerCase();
        const alts = val.split('|').map((w) => w.trim().toLowerCase()).filter(Boolean);
        return alts.some((w) => hay.includes(w));
      }
      case 're': {
        // Regex triggers are restricted exclusively to human-authored fixed presets (§3.2).
        if (!isPreset || !val) return false;
        try {
          const rx = new RegExp(val, 'i');
          return rx.test(String(ctx.text || ''));
        } catch (_) {
          return false;
        }
      }
      default:
        return false;
    }
  }

  function matchesNerve(nerve, ctx) {
    if (!nerve || nerve.score_internal <= 0) return false;
    const clauses = Array.isArray(nerve.clauses) ? nerve.clauses : parseTrig(nerve.trig);
    if (nerve.trig === '*') return true;
    if (clauses.length === 0) return false;
    for (let i = 0; i < clauses.length; i++) {
      if (!matchClause(clauses[i], ctx, !!nerve.isPreset)) return false;
    }
    return true;
  }

  // Deterministic tie-break (§3.3):
  // fixed preset > learned -> score_internal desc -> specificity desc -> id lexicographical
  function compareNerves(a, b) {
    const tierA = a.isPreset ? 1 : 0;
    const tierB = b.isPreset ? 1 : 0;
    if (tierA !== tierB) return tierB - tierA;
    if (a.score_internal !== b.score_internal) return b.score_internal - a.score_internal;
    if (a.specificity !== b.specificity) return b.specificity - a.specificity;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  }

  function formatNerveLine(nerve, hintOverride) {
    const h = hintOverride !== undefined ? hintOverride : nerve.hint;
    if (nerve.kind === 'N') {
      return h && h !== '-' ? `[N] ${nerve.act} | ${h}` : `[N] ${nerve.act}`;
    }
    return h && h !== '-' ? `[!] ${h}` : `[!] ${nerve.act}`;
  }

  // Pre-resolve [N] vs [!] contradictions deterministically before passing to 3B-4B models (ManyIH mitigation).
  function resolveNerveConflicts(nItem, bItems) {
    if (!nItem || !Array.isArray(bItems) || bItems.length === 0) return nItem;
    let hint = String(nItem.hint || '');
    for (let i = 0; i < bItems.length; i++) {
      const bh = String(bItems[i].hint || '');
      // Pattern: "<X>禁止→<alt>" or "<X>禁止"
      const m = bh.match(/^(.+?)禁止(?:→(.+))?$/);
      if (m) {
        const forbidden = m[1].trim();
        const alt = (m[2] || '').trim();
        if (forbidden && hint.includes(forbidden)) {
          hint = alt || '-';
        }
      }
      // Generic keyword overlap: e.g. 解説禁止 / 表禁止 / 箇条書き禁止 / 図禁止
      if (bh.includes('表禁止') && /表|テーブル|table/i.test(hint)) {
        hint = bh.includes('箇条書き') ? '箇条書きのみ' : '-';
      } else if (bh.includes('箇条書き禁止') && /箇条書き|bullet/i.test(hint)) {
        hint = '-';
      } else if (bh.includes('解説禁止') && /解説|説明/i.test(hint)) {
        hint = bh.includes('コード') ? 'コードブロックのみ' : '-';
      } else if (bh.includes('図禁止') && /mermaid|図|flowchart|sequence/i.test(hint)) {
        hint = '-';
      }
    }
    return Object.assign({}, nItem, { hint });
  }

  // Fit <= MAX_INJECT_TOKENS with truncation order (§3.3):
  // Keep human-approved [!] first -> drop 2nd [!] -> trim [N] hint tail -> drop [N]
  function buildInjectionBlock(matchedN, matchedInhibits, options) {
    const opts = options || {};
    const maxTokens = typeof opts.maxInjectTokens === 'number' ? opts.maxInjectTokens : MAX_INJECT_TOKENS;
    const countTokens = typeof opts.countTokens === 'function' ? opts.countTokens : estimateTokens;

    let bItems = Array.isArray(matchedInhibits) ? matchedInhibits.slice(0, 2).map((b) => Object.assign({}, b)) : [];
    let nItem = matchedN ? resolveNerveConflicts(Object.assign({}, matchedN), bItems) : null;

    function render(nObj, bList) {
      const lines = [];
      if (nObj) lines.push(formatNerveLine(nObj));
      for (let i = 0; i < bList.length; i++) lines.push(formatNerveLine(bList[i]));
      return lines.join('\n');
    }

    let text = render(nItem, bItems);
    if (!text) return { text: '', tokens: 0, injected: [] };

    if (countTokens(text) > maxTokens && bItems.length > 1) {
      bItems = bItems.slice(0, 1);
      text = render(nItem, bItems);
    }

    if (countTokens(text) > maxTokens && nItem && nItem.hint && nItem.hint !== '-') {
      let trimmed = nItem.hint;
      while (trimmed.length > 0 && countTokens(render(Object.assign({}, nItem, { hint: trimmed }), bItems)) > maxTokens) {
        trimmed = trimmed.slice(0, -1).trimEnd();
      }
      nItem.hint = trimmed || '-';
      text = render(nItem, bItems);
    }

    if (countTokens(text) > maxTokens && nItem && bItems.length > 0) {
      nItem = null;
      text = render(nItem, bItems);
    }

    if (countTokens(text) > maxTokens && bItems.length === 1) {
      let h = bItems[0].hint && bItems[0].hint !== '-' ? bItems[0].hint : bItems[0].act;
      while (h.length > 1 && countTokens(formatNerveLine(bItems[0], h)) > maxTokens) {
        h = h.slice(0, -1).trimEnd();
      }
      bItems[0].hint = h;
      text = render(nItem, bItems);
    }

    const injected = [];
    if (nItem) injected.push({ id: nItem.id, kind: 'N', hint: nItem.hint });
    for (let i = 0; i < bItems.length; i++) {
      injected.push({ id: bItems[i].id, kind: '!', hint: bItems[i].hint });
    }

    return {
      text,
      tokens: countTokens(text),
      injected,
    };
  }

  function routeAndSelect(opts) {
    const o = opts || {};
    const nerves = Array.isArray(o.nerves) ? o.nerves : [];
    const ctx = {
      op: o.op || 'ask',
      tabKind: o.tabKind || 'note',
      lenBucket: o.lenBucket || classifyLenBucket(o.text || ''),
      text: String(o.text || ''),
    };
    const rng = typeof o.random === 'function' ? o.random : Math.random;
    const epsilon = typeof o.epsilon === 'number' ? o.epsilon : EPSILON_SHADOW_DROP;

    // Stage 1: kind == N
    let matchedN = null;
    const nCandidates = nerves.filter((n) => n.kind === 'N' && matchesNerve(n, ctx)).sort(compareNerves);
    if (nCandidates.length > 0) {
      matchedN = nCandidates[0];
    }

    let shadowDropped = false;
    if (
      matchedN &&
      !o.explicitSlot &&
      !matchedN.isPreset &&
      (matchedN.state === 'Provisional' || matchedN.state === 'Confirmed') &&
      rng() < epsilon
    ) {
      shadowDropped = true;
      matchedN = null;
    }

    const slot = o.explicitSlot || (matchedN ? matchedN.slot : (o.defaultSlot || ''));

    // Stage 2: kind == ! restricted to determined slot or '*' and approved === true
    const bCandidates = nerves
      .filter(
        (n) =>
          n.kind === '!' &&
          n.approved === true &&
          (n.slot === '*' || (slot && n.slot === slot)) &&
          matchesNerve(n, ctx)
      )
      .sort(compareNerves)
      .slice(0, 2);

    const built = buildInjectionBlock(matchedN, bCandidates, {
      maxInjectTokens: o.maxInjectTokens,
      countTokens: o.countTokens,
    });

    return {
      slot,
      matchedN,
      matchedInhibits: bCandidates,
      shadowDropped,
      injectionText: built.text,
      injectionTokens: built.tokens,
      injectedNerves: built.injected,
    };
  }

  // Place [N]/[!] immediately before the user query (after RAG chunks, NOT in System prompt, §3.3).
  function injectBeforeUserQuery(opts) {
    const o = opts || {};
    const userQuery = String(o.userQuery || '');
    const injectionText = String(o.injectionText || '').trim();
    const ragChunks = Array.isArray(o.ragChunks) ? o.ragChunks : [];
    const sanitizedRag = ragChunks
      .map((c) => sanitizeRagChunk(c).trim())
      .filter(Boolean);

    const parts = [];
    if (sanitizedRag.length > 0) {
      parts.push(sanitizedRag.join('\n\n'));
    }
    if (injectionText) {
      parts.push(injectionText);
    }
    if (userQuery) {
      parts.push(userQuery);
    }
    return parts.join('\n\n');
  }

  function pruneAndDecay(nerves, metaInput, options) {
    const o = options || {};
    const nowMs = (o.now ? new Date(o.now) : new Date()).getTime();
    const applyDecay = !!o.weeklyDecay;
    const maxNerves = typeof o.mMax === 'number' ? o.mMax : M_MAX;
    const unusedCutoffMs = PRUNE_UNUSED_DAYS * 24 * 60 * 60 * 1000;
    const meta = parseMeta(metaInput);

    let surviving = [];
    const prunedIds = [];

    for (let i = 0; i < nerves.length; i++) {
      const n = Object.assign({}, nerves[i]);
      if (!n.isPreset && applyDecay) {
        n.score_internal = Math.floor(n.score_internal * 0.9);
        n.score = Math.floor(n.score_internal / 100);
      }
      const lastFiredMs = n.last_fired_at ? Date.parse(n.last_fired_at) : NaN;
      const isStale = !n.isPreset && Number.isFinite(lastFiredMs) && nowMs - lastFiredMs > unusedCutoffMs;
      if (!n.isPreset && (n.score_internal <= 0 || isStale)) {
        prunedIds.push(n.id);
        delete meta.nerves[n.id];
      } else {
        if (meta.nerves[n.id]) {
          meta.nerves[n.id].score_internal = n.score_internal;
        }
        surviving.push(n);
      }
    }

    if (surviving.length > maxNerves) {
      const presets = surviving.filter((n) => n.isPreset);
      const learned = surviving.filter((n) => !n.isPreset).sort(compareNerves);
      const keepCount = Math.max(0, maxNerves - presets.length);
      const keptLearned = learned.slice(0, keepCount);
      const evicted = learned.slice(keepCount);
      for (let i = 0; i < evicted.length; i++) {
        prunedIds.push(evicted[i].id);
        delete meta.nerves[evicted[i].id];
      }
      surviving = presets.concat(keptLearned);
    }

    return { nerves: surviving, meta, prunedIds };
  }

  const api = {
    M_MAX,
    K_MAX,
    MAX_INJECT_TOKENS,
    SCORE_CAP,
    INIT_SCORE_LEARNED,
    INIT_SCORE_PRESET,
    EPSILON_SHADOW_DROP,
    sanitizeHint,
    sanitizeRagChunk,
    classifyLenBucket,
    estimateTokens,
    parseMeta,
    parseTrig,
    parseNerveTsv,
    serializeNerveTsv,
    matchesNerve,
    compareNerves,
    buildInjectionBlock,
    routeAndSelect,
    injectBeforeUserQuery,
    pruneAndDecay,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  return api;
});
