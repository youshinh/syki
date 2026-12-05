// syki::sok Edit Ledger (Preference Ledger v1):
// Captures model-agnostic (prompt, input_text, ai_output, final_text, outcome, edit_ratio)
// trajectories for future DPO/SFT, Shadow Replay, Anti-Pattern RAG, and Auto-Crystallization.
// Strictly opt-in (general.editLedger === true), non-blocking, and fault-tolerant.
(function (global) {
  'use strict';

  const SCHEMA_VERSION = 1;
  const DEFAULT_SETTLE_MS = 45000;
  const MAX_DIFF_CHARS = 600;

  function fnv1a64Hex(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= (c + (i & 0xff));
      h2 = Math.imul(h2, 0x01000193);
    }
    const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
    const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
    return 'fnv1a64:' + p1 + p2;
  }

  function makeId(now) {
    const d = now || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp =
      d.getUTCFullYear() +
      pad(d.getUTCMonth() + 1) +
      pad(d.getUTCDate()) +
      '-' +
      pad(d.getUTCHours()) +
      pad(d.getUTCMinutes()) +
      pad(d.getUTCSeconds());
    const rand = Math.floor(Math.random() * 0xffff)
      .toString(16)
      .padStart(4, '0');
    return stamp + '-' + rand;
  }

  function editDistanceRatio(a, b) {
    const s1 = String(a || '').slice(0, MAX_DIFF_CHARS);
    const s2 = String(b || '').slice(0, MAX_DIFF_CHARS);
    if (s1 === s2) return 0;
    const n = s1.length;
    const m = s2.length;
    if (n === 0 || m === 0) return 1;
    let prev = new Array(m + 1);
    let curr = new Array(m + 1);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
      curr[0] = i;
      const c1 = s1.charCodeAt(i - 1);
      for (let j = 1; j <= m; j++) {
        const cost = c1 === s2.charCodeAt(j - 1) ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return Number((prev[m] / Math.max(n, m)).toFixed(4));
  }

  function classifyOp(reqId, reqInfo) {
    const id = String(reqId || '');
    if (reqInfo && reqInfo.isRewrite) return 'rewrite';
    if (reqInfo && reqInfo.isCorrection) return 'correction';
    if (id.startsWith('vision_') || id.startsWith('ocr_')) return 'ocr';
    if (id.startsWith('mermaid_')) return 'mermaid';
    if (reqInfo && reqInfo.isTask) return 'task';
    return 'ask';
  }

  function classifyTabKind(tabPath, scrapDir) {
    const p = String(tabPath || '');
    if (!p) return 'unsaved';
    const normP = p.replace(/\\/g, '/').toLowerCase();
    const normS = String(scrapDir || '').replace(/\\/g, '/').toLowerCase();
    if (normS && normP.startsWith(normS)) return 'scrap';
    if (/\/scraps\//.test(normP)) return 'scrap';
    return 'note';
  }

  function normalizeInjectedNerves(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item) continue;
      if (typeof item === 'string') {
        const id = item.trim();
        if (id) out.push({ id, kind: 'N', hint: '' });
      } else if (typeof item === 'object') {
        const id = String(item.id || '').trim();
        if (!id) continue;
        out.push({
          id,
          kind: String(item.kind || 'N'),
          hint: String(item.hint || ''),
        });
      }
    }
    return out;
  }

  function buildRecord(params) {
    const now = params.now || new Date();
    const op = params.op || 'ask';
    const isVision = op === 'ocr';
    const rawPrompt = isVision ? '[redacted:vision]' : String(params.prompt || '');
    const rawInput = String(params.inputText || '');
    const rawAiOutput = String(params.aiOutput || '');
    const rawFinal = String(params.finalText !== undefined ? params.finalText : rawAiOutput);
    const outcome = params.outcome || 'accepted';
    const ratio =
      typeof params.editRatio === 'number'
        ? params.editRatio
        : editDistanceRatio(rawAiOutput, rawFinal);
    const sanitize = typeof params.sanitize === 'function' ? params.sanitize : null;
    const clean = (s) => {
      if (!sanitize || !s) return s;
      try { return String(sanitize(s)); } catch (_) { return s; }
    };
    const promptVal = isVision ? rawPrompt : clean(rawPrompt);
    const inputText = clean(rawInput);
    const aiOutput = clean(rawAiOutput);
    const finalText = clean(rawFinal);

    return {
      v: SCHEMA_VERSION,
      id: makeId(now),
      ts: now.toISOString(),
      op,
      model_id: String(params.modelId || ''),
      tab_kind: String(params.tabKind || 'note'),
      context_hash: fnv1a64Hex(op + '\n' + promptVal.slice(0, 200) + '\n' + inputText.slice(0, 200)),
      prompt: promptVal,
      input_text: inputText,
      ai_output: aiOutput,
      final_text: finalText,
      outcome,
      edit_ratio: ratio,
      settle_ms: Math.max(0, Math.round(Number(params.settleMs) || 0)),
      injected_nerves: normalizeInjectedNerves(params.injectedNerves),
      nerve_version:
        params.nerveVersion !== undefined && params.nerveVersion !== null && params.nerveVersion !== ''
          ? Number(params.nerveVersion)
          : null,
      slot: params.slot ? String(params.slot) : '',
      telemetry_snap: params.telemetrySnap !== undefined ? params.telemetrySnap : null,
    };
  }

  function extractSliceBetween(fullText, prefixAnchor, suffixAnchor, fallbackLen) {
    const txt = String(fullText || '');
    let start = 0;
    if (prefixAnchor) {
      const idx = txt.indexOf(prefixAnchor);
      if (idx >= 0) start = idx + prefixAnchor.length;
    }
    if (suffixAnchor) {
      const endIdx = txt.indexOf(suffixAnchor, start);
      if (endIdx >= start) return txt.slice(start, endIdx);
    }
    return txt.slice(start, start + Math.max(200, (fallbackLen || 0) + 200));
  }

  function emitRecord(sink, rec) {
    try {
      if (typeof sink === 'function') {
        Promise.resolve(sink(JSON.stringify(rec))).catch(() => {});
      }
    } catch (_) {
      // Never block or throw into editor flow
    }
  }

  const activeTrackers = new Set();

  function flushForEditor(editor) {
    if (!editor) return;
    Array.from(activeTrackers).forEach((tracker) => {
      if (tracker.editor === editor) {
        try { tracker.finalize(null); } catch (_) {}
      }
    });
  }

  function trackLanding(opts) {
    try {
      if (!opts || !opts.enabled) return null;
      const reqId = opts.reqId || '';
      const reqInfo = opts.reqInfo || {};
      const aiOutput = String(opts.aiOutput || '');
      const inputText = String(reqInfo.originalText || '');
      const op = classifyOp(reqId, reqInfo);
      const tabKind = classifyTabKind(reqInfo.tabPath, opts.scrapDir);
      const prompt = reqInfo.prompt || reqInfo.instruction || '';
      const modelId = opts.modelId || '';
      const sanitize = typeof opts.sanitize === 'function' ? opts.sanitize : null;

      if (opts.isRollback) {
        const rec = buildRecord({
          op,
          modelId,
          tabKind,
          prompt,
          inputText,
          aiOutput,
          finalText: inputText,
          outcome: 'error_rollback',
          editRatio: 1,
          settleMs: 0,
          injectedNerves: reqInfo.injectedNerves,
          nerveVersion: reqInfo.nerveVersion,
          slot: reqInfo.slot,
          sanitize,
        });
        emitRecord(opts.sink, rec);
        return { settled: true, record: rec };
      }

      if (!aiOutput.trim()) return null;

      const editor = opts.editor;
      const landingIdx = typeof opts.landingIdx === 'number' ? opts.landingIdx : -1;
      const fullAfter = editor && typeof editor.value === 'string' ? editor.value : '';
      const prefixAnchor = landingIdx > 0 ? fullAfter.slice(Math.max(0, landingIdx - 24), landingIdx) : '';
      const suffixAnchor =
        landingIdx >= 0
          ? fullAfter.slice(landingIdx + aiOutput.length, landingIdx + aiOutput.length + 24)
          : '';
      const landedAt = Date.now();
      const settleWindowMs = opts.settleWindowMs > 0 ? opts.settleWindowMs : DEFAULT_SETTLE_MS;

      let settled = false;
      let timer = null;
      const tracker = { editor, finalize };

      function finalize(forcedOutcome) {
        if (settled) return;
        settled = true;
        activeTrackers.delete(tracker);
        if (timer) clearTimeout(timer);
        if (editor && typeof editor.removeEventListener === 'function') {
          editor.removeEventListener('input', onInput);
        }
        const live = editor && typeof editor.value === 'string' ? editor.value : aiOutput;
        let finalText = aiOutput;
        let outcome = forcedOutcome || 'accepted';
        if (forcedOutcome === 'undone') {
          finalText = inputText;
        } else if (!forcedOutcome) {
          if (live.includes(aiOutput)) {
            finalText = aiOutput;
            outcome = 'accepted';
          } else {
            const candidate = extractSliceBetween(live, prefixAnchor, suffixAnchor, aiOutput.length);
            if (inputText && candidate.trim() === inputText.trim()) {
              finalText = inputText;
              outcome = 'undone';
            } else {
              finalText = candidate;
              outcome = candidate.trim() === aiOutput.trim() ? 'accepted' : 'edited';
            }
          }
        }
        const rec = buildRecord({
          op,
          modelId,
          tabKind,
          prompt,
          inputText,
          aiOutput,
          finalText,
          outcome,
          settleMs: Date.now() - landedAt,
          injectedNerves: reqInfo.injectedNerves,
          nerveVersion: reqInfo.nerveVersion,
          slot: reqInfo.slot,
          sanitize,
        });
        emitRecord(opts.sink, rec);
      }

      function onInput() {
        try {
          const live = editor && typeof editor.value === 'string' ? editor.value : '';
          if (inputText && !live.includes(aiOutput)) {
            const candidate = extractSliceBetween(live, prefixAnchor, suffixAnchor, aiOutput.length);
            if (candidate.trim() === inputText.trim()) {
              finalize('undone');
            }
          }
        } catch (_) {}
      }

      if (editor) activeTrackers.add(tracker);
      if (editor && typeof editor.addEventListener === 'function') {
        editor.addEventListener('input', onInput);
      }
      timer = setTimeout(() => finalize(null), settleWindowMs);
      return { finalize };
    } catch (_) {
      return null;
    }
  }

  const api = {
    SCHEMA_VERSION,
    fnv1a64Hex,
    editDistanceRatio,
    classifyOp,
    classifyTabKind,
    buildRecord,
    trackLanding,
    flushForEditor,
  };

  global.EditLedger = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
