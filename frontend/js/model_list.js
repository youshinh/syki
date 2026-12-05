// syki::sok: the model suggestions of the settings (text, vision, voice, image, embedding), read from the provider so a new model shows up
// without a new release. The <datalist> options written in index.html stay as the offline fallback and are kept after the fetched ones.
//
//  - Pure functions first (no DOM): the list URL of a provider, the parsing of its answer, and which models fit a field.
//  - Not loaded at startup: app.js loads this file on the first focus of a model field. refreshIfStale() then fetches the list once per
//    endpoint and key, silently; refresh() is the same fetch on demand, for the "Fetch Models" button, and it reports failures.
(function (global) {
  'use strict';

  const GOOGLE_HOST = 'generativelanguage.googleapis.com';
  const GOOGLE_BASE = 'https://' + GOOGLE_HOST;
  const ANTHROPIC_HOST = 'api.anthropic.com';

  function isGoogle(baseUrl) {
    return String(baseUrl || '').includes(GOOGLE_HOST);
  }
  function isAnthropic(baseUrl) {
    return String(baseUrl || '').includes(ANTHROPIC_HOST);
  }
  function isOllama(baseUrl) {
    return /:11434(\/|$)/.test(String(baseUrl || ''));
  }

  // The URL that lists the models of baseUrl. Gemini wants the host alone (a base URL of the settings may end in /v1beta), Ollama has
  // /api/tags, Anthropic has /v1/models?limit=1000, and an OpenAI-compatible server has <base>/v1/models (or <base>/models when the base already ends in /v1).
  function listUrl(baseUrl, apiKey) {
    const base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (isGoogle(base)) {
      return `${GOOGLE_BASE}/v1beta/models?pageSize=1000${apiKey ? `&key=${encodeURIComponent(apiKey)}` : ''}`;
    }
    if (isAnthropic(base)) {
      if (base.endsWith('/models')) return `${base}?limit=1000`;
      return /\/v\d+$/.test(base) ? `${base}/models?limit=1000` : `${base}/v1/models?limit=1000`;
    }
    if (isOllama(base)) return base.replace(/\/(v1|api)$/, '') + '/api/tags';
    if (base.endsWith('/models')) return base;
    return /\/v\d+$/.test(base) ? `${base}/models` : `${base}/v1/models`;
  }

  function parseTimestampMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
      const t = Date.parse(raw);
      if (Number.isFinite(t) && t > 0) return t;
    }
    return 0;
  }

  function hasDeprecatedFlag(m) {
    if (!m || typeof m !== 'object') return false;
    if (m.deprecated === true || m.isDeprecated === true) return true;
    const desc = String(m.description || '').toLowerCase();
    return /\b(?:deprecated|discontinued|sunset|legacy model)\b/.test(desc);
  }

  // [{ id, label, methods, (created?), (deprecated?) }] from the answer of any of the supported servers.
  function parse(data) {
    if (!data || typeof data !== 'object') return [];
    if (Array.isArray(data.data)) {
      return data.data.map(m => {
        const id = String(m.id || '');
        const label = m.display_name ? `${m.display_name} (${id})` : '';
        const item = { id, label, methods: [] };
        const ts = parseTimestampMs(m.created !== undefined ? m.created : m.created_at);
        if (ts > 0) item.created = ts;
        if (hasDeprecatedFlag(m)) item.deprecated = true;
        return item;
      }).filter(m => m.id);
    }
    if (!Array.isArray(data.models)) return [];
    return data.models.map(m => {
      const id = String(m.name || m.id || '').replace(/^models\//, '');
      let label = '';
      if (m.displayName) label = `${m.displayName} (${id})`;
      else if (m.details && m.details.parameter_size) label = `${id} (${m.details.parameter_size})`;
      const item = { id: id, label: label, methods: Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [] };
      const ts = parseTimestampMs(m.created !== undefined ? m.created : (m.created_at !== undefined ? m.created_at : m.modified_at));
      if (ts > 0) item.created = ts;
      if (hasDeprecatedFlag(m)) item.deprecated = true;
      return item;
    }).filter(m => m.id);
  }

  const IMAGE_RE = /image|imagen|banana|dall-e/i;
  const EMBED_RE = /embed|bge|e5-|minilm/i;
  const NOT_TEXT_RE = /image|imagen|banana|dall-e|embed|tts|transcribe|whisper|moderation|sora|realtime|native-audio|live|veo|lyria|aqa/i;
  const LEGACY_TEXT_RE = /(?:^|\/)(?:babbage|davinci|curie|ada|text-|code-|ft:|gpt-3\.5|claude-2(?:\.|$)|claude-instant|gemini-1\.0|gemini-1\.5|palm-|chat-bison|text-bison)|(?:^|[-_])(?:legacy|deprecated)(?:$|[-_])/i;
  const DATED_SNAPSHOT_RE = /-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|preview-\d{2}-\d{2}|exp-\d{4}|\d{3})$/i;
  const FAST_TIER_RE = /(?:^|[-_/:])(?:flash|mini|nano|haiku|lite|small|fast|scout)(?:$|[-_/:0-9])/i;
  const THINKING_TIER_RE = /(?:^|[-_/:])(?:pro|opus|thinking|reasoner|r1|o3|o4|max)(?:$|[-_/:0-9])/i;

  function isLegacyModel(m) {
    if (!m || !m.id) return true;
    if (m.deprecated === true) return true;
    return LEGACY_TEXT_RE.test(m.id);
  }

  function snapshotBaseOf(id) {
    const s = String(id || '');
    return DATED_SNAPSHOT_RE.test(s) ? s.replace(DATED_SNAPSHOT_RE, '') : '';
  }

  function extractSnapshotDateNum(id) {
    const s = String(id || '');
    const mIso = /-((?:20\d{2})-(\d{2})-(\d{2}))$/.exec(s);
    if (mIso) return Number(mIso[1].replace(/-/g, ''));
    const m8 = /-(20\d{6})$/.exec(s);
    if (m8) return Number(m8[1]);
    const m3 = /-(\d{3})$/.exec(s);
    if (m3) return Number(m3[1]);
    return 0;
  }

  function versionScore(id) {
    const s = String(id || '').toLowerCase();
    const m = /(?:gpt-|gemini-|claude-(?:opus-|sonnet-|haiku-)?|llama-?|qwen-?|deepseek-v?|gemma-?)(\d+)(?:[.-](\d+))?/.exec(s);
    if (!m) return 0;
    const major = Number(m[1]) || 0;
    const minor = m[2] !== undefined ? Number(m[2]) || 0 : 0;
    return major * 100 + minor;
  }

  function tierBonus(id, tier) {
    if (tier === 'fast') return FAST_TIER_RE.test(id) ? 1 : 0;
    if (tier === 'thinking') return THINKING_TIER_RE.test(id) ? 1 : 0;
    return 0;
  }

  function compareModels(a, b, tier) {
    const tb = tierBonus(b.id, tier) - tierBonus(a.id, tier);
    if (tb !== 0) return tb;
    const ca = Number(a.created) || 0;
    const cb = Number(b.created) || 0;
    if (cb !== ca) return cb - ca;
    const va = versionScore(a.id);
    const vb = versionScore(b.id);
    if (vb !== va) return vb - va;
    const da = extractSnapshotDateNum(a.id);
    const db = extractSnapshotDateNum(b.id);
    if (db !== da) return db - da;
    return 0;
  }

  function curateModels(models, opts) {
    const o = opts || {};
    const kind = o.kind || 'text';
    const includeLegacy = Boolean(o.includeLegacy);
    const includeSnapshots = Boolean(o.includeSnapshots);
    const tier = o.tier || '';

    let list = Array.isArray(models) ? models.slice() : [];
    if (kind === 'text' && !includeLegacy) {
      const nonLegacy = list.filter(m => !isLegacyModel(m));
      if (nonLegacy.length > 0) list = nonLegacy;
    }

    if (kind === 'text' && !includeSnapshots) {
      const exactIds = new Set(list.map(m => m.id));
      const latestSnapByBase = new Map();
      for (const m of list) {
        const base = snapshotBaseOf(m.id);
        if (!base || exactIds.has(base)) continue;
        const prev = latestSnapByBase.get(base);
        if (!prev || compareModels(m, prev, '') < 0 || extractSnapshotDateNum(m.id) > extractSnapshotDateNum(prev.id)) {
          latestSnapByBase.set(base, m);
        }
      }
      list = list.filter(m => {
        const base = snapshotBaseOf(m.id);
        if (!base) return true;
        if (exactIds.has(base)) return false;
        return latestSnapByBase.get(base) === m;
      });
    }

    return list.sort((a, b) => compareModels(a, b, tier));
  }

  // Whether model m fits the field kind: 'text' (chat and vision), 'voice', 'image' or 'embed'. Gemini says what a model supports; the other
  // servers do not, so their names decide.
  function fits(kind, m) {
    const id = m.id;
    const has = (method) => m.methods.includes(method);
    switch (kind) {
      case 'image': return IMAGE_RE.test(id);
      case 'embed': return has('embedContent') || EMBED_RE.test(id);
      case 'voice': return /transcribe/i.test(id) || fits('text', m);
      default: return !NOT_TEXT_RE.test(id) && !EMBED_RE.test(id) && (m.methods.length === 0 || has('generateContent'));
    }
  }

  function filterFor(kind, models, opts) {
    const matched = (Array.isArray(models) ? models : []).filter(m => fits(kind, m));
    return curateModels(matched, Object.assign({ kind: kind }, opts || {}));
  }

  async function fetchModels(baseUrl, apiKey, fetchImpl) {
    if (!fetchImpl && global.backend && typeof global.backend.fetchModels === 'function') {
      const data = await global.backend.fetchModels(baseUrl, apiKey || '');
      return parse(data);
    }
    const doFetch = fetchImpl || global.fetch;
    const headers = {};
    if (apiKey && isAnthropic(baseUrl)) {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else if (apiKey && !isGoogle(baseUrl)) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const res = await doFetch(listUrl(baseUrl, apiKey), { headers: headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ': ' + res.statusText : ''}`);
    return parse(await res.json());
  }

  // ---- DOM ----

  const fallbacks = new WeakMap(); // datalist -> its options from index.html, as [{ id, label }]
  const loaded = new WeakMap();    // input -> the endpoint+key its list was read for

  function fallbackOf(dl) {
    if (!fallbacks.has(dl)) {
      fallbacks.set(dl, Array.from(dl.querySelectorAll('option')).map(o => ({ id: o.value, label: o.textContent })));
    }
    return fallbacks.get(dl);
  }

  function fill(dl, models) {
    const seen = new Set();
    const live = Array.isArray(models) ? models : [];
    const all = live.length > 0 ? live : fallbackOf(dl);
    dl.innerHTML = '';
    for (const m of all) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      const opt = dl.ownerDocument.createElement('option');
      opt.value = m.id;
      if (m.label) opt.textContent = m.label;
      dl.appendChild(opt);
    }
  }

  // field: { input, kind, tier?, endpoint: () => ({ baseUrl, apiKey }) }. Returns the number of models read; throws when the server could not be read.
  async function refresh(field) {
    const dl = field.input && field.input.list;
    if (!dl) return 0;
    const ep = field.endpoint() || {};
    if (!ep.baseUrl) throw new Error('no base URL');
    if ((isGoogle(ep.baseUrl) || isAnthropic(ep.baseUrl)) && !ep.apiKey) throw new Error('no API key');
    fallbackOf(dl);
    const models = filterFor(field.kind, await fetchModels(ep.baseUrl, ep.apiKey), { tier: field.tier || '' });
    fill(dl, models);
    loaded.set(field.input, ep.baseUrl + '\n' + (ep.apiKey || ''));
    return models.length;
  }

  // The silent refresh of a focused field: once per endpoint and key, and a failure leaves the suggestions of index.html.
  function refreshIfStale(field) {
    if (!field.input || !field.input.list) return;
    const ep = field.endpoint() || {};
    if (loaded.get(field.input) === ep.baseUrl + '\n' + (ep.apiKey || '')) return;
    refresh(field).catch(() => { /* offline or no key */ });
  }

  const api = { listUrl: listUrl, parse: parse, fits: fits, isLegacyModel: isLegacyModel, snapshotBaseOf: snapshotBaseOf, curateModels: curateModels, filterFor: filterFor, fetchModels: fetchModels, fill: fill, refresh: refresh, refreshIfStale: refreshIfStale, GOOGLE_BASE: GOOGLE_BASE };
  global.ModelList = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
