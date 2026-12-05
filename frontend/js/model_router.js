// syki::model_router: 3-tier text model routing (fast / standard / thinking)
// with configurable input char thresholds, syki-decision preference, force-thinking override,
// and soft output length instructions (preventing mid-sentence max_tokens truncation).
(function (global) {
  'use strict';

  const DEFAULT_FAST_MAX_INPUT_CHARS = 300;
  const DEFAULT_FORCE_THINKING_INPUT_CHARS = 1500;
  const DEFAULT_MAX_OUTPUT_CHARS = Object.freeze({
    fast: 300,
    standard: 1000,
    thinking: 0 // 0 = unlimited by default
  });

  function positiveIntOr(val, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.floor(n);
  }

  function resolveThresholds(config) {
    const t = (config && config.text) || {};
    return {
      fastMaxInputChars: positiveIntOr(t.fastMaxInputChars, DEFAULT_FAST_MAX_INPUT_CHARS),
      forceThinkingInputChars: positiveIntOr(t.forceThinkingInputChars, DEFAULT_FORCE_THINKING_INPUT_CHARS)
    };
  }

  function sameHost(urlA, urlB) {
    try {
      if (!urlA || !urlB) return false;
      return new URL(urlA).host.toLowerCase() === new URL(urlB).host.toLowerCase();
    } catch (_) {
      return false;
    }
  }

  function hasCustomModelConfig(slot) {
    if (!slot || typeof slot !== 'object') return false;
    const base = String(slot.baseUrl || '').trim();
    const model = String(slot.model || '').trim();
    const prov = String(slot.provider || '').trim();
    return Boolean(base || model || (prov && prov !== 'custom'));
  }

  function resolveMaxOutputChars(slot, tier, hasExplicitConfig) {
    if (slot && slot.maxOutputChars !== undefined && slot.maxOutputChars !== null && slot.maxOutputChars !== '') {
      const n = Number(slot.maxOutputChars);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
      // For thinking tier, 0/empty means unlimited (0). For fast/standard, 0/empty means tier default.
      if (tier === 'thinking') return 0;
    }
    if (tier === 'thinking') return 0;
    if (!hasExplicitConfig && tier !== 'standard') {
      // Inherited standard slot: use standard's configured maxOutputChars if set, else tier default
      return DEFAULT_MAX_OUTPUT_CHARS[tier];
    }
    return DEFAULT_MAX_OUTPUT_CHARS[tier] || 0;
  }

  function resolveTextModelConfig(config, tier) {
    const baseCfg = (config && config.text) || {};
    const t = (tier === 'fast' || tier === 'thinking') ? tier : 'standard';

    if (t === 'standard') {
      return {
        tier: 'standard',
        provider: String(baseCfg.provider || ''),
        baseUrl: String(baseCfg.baseUrl || ''),
        model: String(baseCfg.model || ''),
        apiKey: String(baseCfg.apiKey || ''),
        systemPrompt: String(baseCfg.systemPrompt || ''),
        maxOutputChars: resolveMaxOutputChars(baseCfg, 'standard', true)
      };
    }

    const slot = t === 'fast' ? (config && config.textFast) : (config && config.textThinking);
    const custom = hasCustomModelConfig(slot);
    if (!custom) {
      return {
        tier: t,
        provider: String(baseCfg.provider || ''),
        baseUrl: String(baseCfg.baseUrl || ''),
        model: String(baseCfg.model || ''),
        apiKey: String(baseCfg.apiKey || ''),
        systemPrompt: String(baseCfg.systemPrompt || ''),
        maxOutputChars: resolveMaxOutputChars(slot, t, false) || resolveMaxOutputChars(baseCfg, t, false)
      };
    }

    const slotBase = String((slot && slot.baseUrl) || '').trim() || String(baseCfg.baseUrl || '');
    const slotKey = String((slot && slot.apiKey) || '').trim()
      || (sameHost(slotBase, baseCfg.baseUrl) ? String(baseCfg.apiKey || '') : '');
    return {
      tier: t,
      provider: String((slot && slot.provider) || '').trim() || (slotBase === String(baseCfg.baseUrl || '') ? String(baseCfg.provider || '') : ''),
      baseUrl: slotBase,
      model: String((slot && slot.model) || '').trim() || String(baseCfg.model || ''),
      apiKey: slotKey,
      systemPrompt: String(baseCfg.systemPrompt || ''),
      maxOutputChars: resolveMaxOutputChars(slot, t, true)
    };
  }

  function hasAnyTierOverride(config) {
    return hasCustomModelConfig(config && config.textFast) || hasCustomModelConfig(config && config.textThinking);
  }

  async function selectTextTierAsync(opts) {
    const o = opts || {};
    const config = o.config || {};
    const inputLen = String(o.inputText || '').length + String(o.instruction || '').length;
    const thresholds = resolveThresholds(config);

    // 1. Force thinking tier when input exceeds threshold
    if (inputLen >= thresholds.forceThinkingInputChars) {
      return { tier: 'thinking', by: 'length_force', inputLen };
    }

    // 2. Deterministic fast tier for typo/grammar correction
    if (o.opKind === 'correction') {
      return { tier: 'fast', by: 'op_correction', inputLen };
    }

    // 3. Prefer syki-decision when available & multi-tier models are configured
    if (typeof o.decisionFn === 'function' && hasAnyTierOverride(config)) {
      try {
        const picked = await o.decisionFn({
          instruction: String(o.instruction || ''),
          inputText: String(o.inputText || ''),
          opKind: String(o.opKind || 'ask'),
          inputLen
        });
        if (picked === 'fast' || picked === 'standard' || picked === 'thinking') {
          return { tier: picked, by: 'decision', inputLen };
        }
      } catch (_) {
        // Fall through to length-based fallback
      }
    }

    // 4. Fallback to input character threshold
    if (inputLen <= thresholds.fastMaxInputChars) {
      return { tier: 'fast', by: 'length_fast', inputLen };
    }
    return { tier: 'standard', by: 'length_standard', inputLen };
  }

  function applySoftOutputLimit(cfg, promptPayload, isJa) {
    const limit = Number(cfg && cfg.maxOutputChars) || 0;
    const text = String(promptPayload == null ? '' : promptPayload);
    if (limit <= 0) {
      return { cfg, prompt: text };
    }
    const hint = isJa
      ? `\n\n[出力文字数目安]: 回答はおよそ${limit}文字以内で、文の途中で切れないよう簡潔に完結させてください。`
      : `\n\n[Output length guideline]: Keep your response concise within approximately ${limit} characters and finish sentences cleanly.`;
    const nextCfg = Object.assign({}, cfg, {
      systemPrompt: (String((cfg && cfg.systemPrompt) || '') + hint).trim()
    });
    return { cfg: nextCfg, prompt: text };
  }

  const api = {
    DEFAULT_FAST_MAX_INPUT_CHARS,
    DEFAULT_FORCE_THINKING_INPUT_CHARS,
    DEFAULT_MAX_OUTPUT_CHARS,
    resolveThresholds,
    resolveTextModelConfig,
    hasAnyTierOverride,
    selectTextTierAsync,
    applySoftOutputLimit
  };

  global.ModelRouter = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
