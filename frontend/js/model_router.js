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

  function normalizeCapabilities(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    return {
      decisionInstalled: Boolean(c.decisionInstalled),
      liteInstalled: Boolean(c.liteInstalled),
      smallInstalled: Boolean(c.smallInstalled),
      filterInstalled: Boolean(c.filterInstalled)
    };
  }

  function isSmallModelId(model) {
    const lower = String(model || '').trim().toLowerCase();
    return lower.includes('syki-small') || lower.includes('v5_grpo2c') || lower === 'small';
  }

  function resolveLocalLiteConfig(config) {
    const baseCfg = (config && config.text) || {};
    const isAlreadyLite = String(baseCfg.provider || '').toLowerCase() === 'syki-lite'
      || String(baseCfg.baseUrl || '').toLowerCase().startsWith('syki-lite://');
    const rawModel = String(baseCfg.model || '').trim();
    const model = isAlreadyLite && rawModel && !isSmallModelId(rawModel)
      ? rawModel
      : 'syki-lite-v8.2';
    return {
      tier: 'local_lite',
      provider: 'syki-lite',
      baseUrl: 'syki-lite://local',
      model,
      apiKey: '',
      systemPrompt: String(baseCfg.systemPrompt || ''),
      maxOutputChars: 0
    };
  }

  function resolveLocalSmallConfig(config) {
    const baseCfg = (config && config.text) || {};
    return {
      tier: 'local_small',
      provider: 'syki-lite',
      baseUrl: 'syki-lite://local',
      model: 'syki-small',
      apiKey: '',
      systemPrompt: String(baseCfg.systemPrompt || ''),
      maxOutputChars: 0
    };
  }

  function buildDecisionChoices(opts) {
    const o = opts || {};
    const caps = normalizeCapabilities(o.capabilities);
    const isCloud = Boolean(o.isCloud);
    const hasTierOverride = Boolean(o.hasTierOverride);
    const choices = [];

    if (caps.liteInstalled) {
      choices.push({
        id: 'local_lite',
        label: 'local_lite (local private edit, simple rewrite, RAG, no cloud transmission)'
      });
    }

    if (caps.smallInstalled) {
      choices.push({
        id: 'local_small',
        label: 'local_small (local high-accuracy 8B thinking, complex reasoning/writing, no cloud transmission)'
      });
    }

    if (hasTierOverride) {
      choices.push({ id: 'fast', label: 'fast (short typo/format/simple edit, no PII)' });
      choices.push({ id: 'standard', label: 'standard (normal ask/rewrite, no PII)' });
      choices.push({ id: 'thinking', label: 'thinking (complex reasoning/multi-step/long context, no PII)' });
      if (isCloud && caps.filterInstalled) {
        choices.push({ id: 'fast_pii', label: 'fast_pii (short edit containing personal/confidential info -> run syki-filter)' });
        choices.push({ id: 'standard_pii', label: 'standard_pii (normal ask/rewrite containing personal/confidential info -> run syki-filter)' });
        choices.push({ id: 'thinking_pii', label: 'thinking_pii (complex task containing personal/confidential info -> run syki-filter)' });
      }
    } else {
      choices.push({ id: 'standard', label: 'standard (normal ask/rewrite, no sensitive PII)' });
      if (isCloud && caps.filterInstalled) {
        choices.push({ id: 'standard_pii', label: 'standard_pii (contains personal/company/secret info -> run syki-filter)' });
      }
    }
    return choices;
  }

  function defaultPiiMode(isCloud) {
    return isCloud ? 'layer2_filter' : 'skip_local';
  }

  function parseRouteChoice(choiceId, opts) {
    const o = opts || {};
    const caps = normalizeCapabilities(o.capabilities);
    const isCloud = Boolean(o.isCloud);
    const id = String(choiceId || '').trim().toLowerCase();

    if (id === 'local_lite') {
      if (caps.liteInstalled) {
        return { target: 'local_lite', tier: 'local_lite', useLocalLite: true, useLocalSmall: false, piiMode: 'skip_local' };
      }
      return { target: 'standard', tier: 'standard', useLocalLite: false, useLocalSmall: false, piiMode: defaultPiiMode(isCloud) };
    }

    if (id === 'local_small') {
      if (caps.smallInstalled) {
        return { target: 'local_small', tier: 'local_small', useLocalLite: false, useLocalSmall: true, piiMode: 'skip_local' };
      }
      if (caps.liteInstalled) {
        return { target: 'local_lite', tier: 'local_lite', useLocalLite: true, useLocalSmall: false, piiMode: 'skip_local' };
      }
      return { target: 'standard', tier: 'standard', useLocalLite: false, useLocalSmall: false, piiMode: defaultPiiMode(isCloud) };
    }

    const piiMatch = /^(fast|standard|thinking)_pii$/.exec(id);
    if (piiMatch) {
      const tier = piiMatch[1];
      return {
        target: tier,
        tier,
        useLocalLite: false,
        piiMode: defaultPiiMode(isCloud)
      };
    }

    if (id === 'fast' || id === 'standard' || id === 'thinking') {
      return {
        target: id,
        tier: id,
        useLocalLite: false,
        piiMode: defaultPiiMode(isCloud)
      };
    }

    return null;
  }

  async function resolveRoutePlanAsync(opts) {
    const o = opts || {};
    const config = o.config || {};
    const caps = normalizeCapabilities(o.capabilities);
    const isCloud = Boolean(o.isCloud);
    const inputLen = String(o.inputText || '').length + String(o.instruction || '').length;
    const thresholds = resolveThresholds(config);
    const failClosedPii = defaultPiiMode(isCloud);
    const hasTierOverride = hasAnyTierOverride(config);

    // 1. Force thinking tier when input exceeds threshold (fail-closed PII on cloud)
    if (inputLen >= thresholds.forceThinkingInputChars) {
      return {
        target: 'thinking',
        tier: 'thinking',
        useLocalLite: false,
        piiMode: failClosedPii,
        by: 'length_force',
        inputLen
      };
    }

    // 2. Deterministic fast/local route for typo/grammar correction
    if (o.opKind === 'correction') {
      if (caps.liteInstalled) {
        return {
          target: 'local_lite',
          tier: 'local_lite',
          useLocalLite: true,
          piiMode: 'skip_local',
          by: 'op_correction_lite',
          inputLen
        };
      }
      return {
        target: 'fast',
        tier: 'fast',
        useLocalLite: false,
        piiMode: failClosedPii,
        by: 'op_correction',
        inputLen
      };
    }

    // 3. Unified syki-decision trigger when installed & there is a meaningful routing choice
    const choices = buildDecisionChoices({ capabilities: caps, isCloud, hasTierOverride });
    const shouldQueryDecision = caps.decisionInstalled
      && typeof o.decisionFn === 'function'
      && choices.length > 1;

    if (shouldQueryDecision) {
      const fallbackId = isCloud && caps.filterInstalled ? 'standard_pii' : 'standard';
      try {
        const rawRes = await o.decisionFn({
          instruction: String(o.instruction || ''),
          inputText: String(o.inputText || ''),
          opKind: String(o.opKind || 'ask'),
          inputLen,
          choices,
          fallback: fallbackId
        });
        const isObj = rawRes && typeof rawRes === 'object';
        const ok = isObj ? (rawRes.ok !== false) : Boolean(rawRes);
        const pickedId = isObj ? rawRes.choiceId : rawRes;
        if (ok) {
          const parsed = parseRouteChoice(pickedId, { capabilities: caps, isCloud });
          if (parsed) {
            return Object.assign({}, parsed, { by: 'decision', inputLen });
          }
        }
      } catch (_) {
        // Fall through to deterministic fail-closed fallback
      }
    }

    // 4. Deterministic fallback (fail-closed PII on cloud)
    const fallbackTier = inputLen <= thresholds.fastMaxInputChars ? 'fast' : 'standard';
    return {
      target: fallbackTier,
      tier: fallbackTier,
      useLocalLite: false,
      piiMode: failClosedPii,
      by: fallbackTier === 'fast' ? 'length_fast' : 'length_standard',
      inputLen
    };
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
    resolveLocalLiteConfig,
    resolveLocalSmallConfig,
    hasAnyTierOverride,
    normalizeCapabilities,
    buildDecisionChoices,
    parseRouteChoice,
    selectTextTierAsync,
    resolveRoutePlanAsync,
    applySoftOutputLimit
  };

  global.ModelRouter = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
