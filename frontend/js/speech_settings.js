// syki::sok settings: the speech engine of the two profiles - realtime and batch (js/voice_profiles.js) - and the on-device Whisper they can use:
// the engine choice of each, its Whisper model (download / remove, or a custom file or URL), and what the two share: the Whisper
// program (one download) and the advanced options.
// It talks to window.backend only; app.js calls init() once and load()/save() around the Settings dialog.
//
// Element ids: what belongs to one profile ends in -rt (realtime) or -bt (batch); the rest is shared.
(function (global) {
  'use strict';

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' ? require('./platform.js') : null);

  const LOCAL_ENGINE = 'whisper-local';
  const MODEL_CUSTOM_PATH = 'custom-path';
  const MODEL_CUSTOM_URL = 'custom-url';
  // key: the name in config.voice and in VoiceProfiles; sfx: the end of the element ids.
  const PROFILES = [{ key: 'realtime', sfx: '-rt' }, { key: 'batch', sfx: '-bt' }];
  const ADDONS = [
    { key: 'diarize', id: 'nemotron-3-diarization', controlId: 'cfg-speech-diarize' },
    { key: 'enhance', id: 're-use', controlId: 'cfg-speech-enhance' },
    { key: 'vad', id: 'silero-vad', controlIds: ['cfg-speech-diarize', 'cfg-speech-timestamps'] }
  ];

  const CATALOG_I18N_KEYS = {
    'speech-runtime-v0.21.0-win-x64': {
      title: 'speechCatalogRuntimeSpeechTitle',
      note: 'speechCatalogRuntimeSpeechNote'
    },
    'speech-runtime-macos-arm64': {
      title: 'speechCatalogRuntimeSpeechMacTitle',
      note: 'speechCatalogRuntimeSpeechMacNote'
    },
    'speech-runtime-v0.10.1-win-x64': {
      title: 'speechCatalogRuntimeSpeechTitle',
      note: 'speechCatalogRuntimeSpeechNote'
    },
    'whisper-runtime-b5130-win-x64': {
      title: 'speechCatalogRuntimeWhisperTitle',
      note: 'speechCatalogRuntimeWhisperNote'
    },
    'sherpa-onnx-v2.0.3-win-x64': {
      title: 'speechCatalogRuntimeSherpaTitle',
      note: 'speechCatalogRuntimeSherpaNote'
    },
    'nemotron-3.5-asr-ja-dialogue': {
      title: 'speechCatalogModelNemotronDialogueTitle',
      note: 'speechCatalogModelNemotronDialogueNote'
    },
    'chibi-asr-v2-q8_0': {
      title: 'speechCatalogModelChibiAsrV2Q8Title',
      note: 'speechCatalogModelChibiAsrV2Q8Note'
    },
    'haas-ja-v1.5-q8_0': {
      title: 'speechCatalogModelHaasV15Q8Title',
      note: 'speechCatalogModelHaasV15Q8Note'
    },
    'haas-ja-v1.5-q5_k': {
      title: 'speechCatalogModelHaasV15Q5Title',
      note: 'speechCatalogModelHaasV15Q5Note'
    },
    'haas-ja-v1.5-q4_k': {
      title: 'speechCatalogModelHaasV15Q4Title',
      note: 'speechCatalogModelHaasV15Q4Note'
    },
    'haas-ja-v1.0-q8_0': {
      title: 'speechCatalogModelHaasQ8Title',
      note: 'speechCatalogModelHaasQ8Note'
    },
    'haas-ja-v1.0-q4_k': {
      title: 'speechCatalogModelHaasQ4Title',
      note: 'speechCatalogModelHaasQ4Note'
    },
    'kotoba-v2.0-q5_0': {
      title: 'speechCatalogModelKotobaQ5Title',
      note: 'speechCatalogModelKotobaQ5Note'
    },
    'kotoba-v2.0': {
      title: 'speechCatalogModelKotobaFullTitle',
      note: 'speechCatalogModelKotobaFullNote'
    },
    'large-v3-turbo-q5_0': {
      title: 'speechCatalogModelLargeV3TurboTitle',
      note: 'speechCatalogModelLargeV3TurboNote'
    },
    'small-q5_1': {
      title: 'speechCatalogModelSmallQ5Title',
      note: 'speechCatalogModelSmallQ5Note'
    },
    'base': {
      title: 'speechCatalogModelBaseTitle',
      note: 'speechCatalogModelBaseNote'
    },
    'silero-vad': {
      title: 'speechCatalogAddonSileroVadTitle',
      note: 'speechCatalogAddonSileroVadNote'
    },
    'nemotron-3-diarization': {
      title: 'speechCatalogAddonNemotronDiarizationTitle',
      note: 'speechCatalogAddonNemotronDiarizationNote'
    },
    're-use': {
      title: 'speechCatalogAddonReUseTitle',
      note: 'speechCatalogAddonReUseNote'
    },
    'custom-url': {
      title: 'speechCatalogCustomUrlTitle'
    }
  };

  // 1024-based, like Explorer, so a size matches what the file shows on disk.
  function formatSize(bytes) {
    const p = (global && global.SykiPlatform) || (typeof require === 'function' ? require('./platform.js') : null);
    return p && typeof p.formatBytes === 'function' ? p.formatBytes(bytes, { includeGb: true, mbDecimals: 0 }) : (Number(bytes) || 0) + ' B';
  }

  function percent(done, total) {
    return total > 0 ? Math.max(0, Math.min(100, Math.floor((done * 100) / total))) : 0;
  }

  // A profile's whisper block, with every field present and typed.
  function normalizeWhisper(w) {
    const src = w || {};
    const threads = parseInt(src.threads, 10);
    return {
      model: typeof src.model === 'string' ? src.model : '',
      modelPath: typeof src.modelPath === 'string' ? src.modelPath : '',
      customUrl: typeof src.customUrl === 'string' ? src.customUrl : '',
      customSha256: typeof src.customSha256 === 'string' ? src.customSha256 : '',
      language: typeof src.language === 'string' ? src.language : '',
      threads: Number.isFinite(threads) && threads > 0 ? threads : 0,
      prompt: typeof src.prompt === 'string' ? src.prompt : '',
      cloudFallback: !!src.cloudFallback,
      diarize: !!src.diarize,
      enhance: !!src.enhance,
      timestamps: !!src.timestamps
    };
  }

  function normalizeEngine(e) {
    return e === LOCAL_ENGINE ? LOCAL_ENGINE : 'gemini';
  }

  // The engine and Whisper block of a profile as config.voice stores them (the same resolution as the backend's: js/voice_profiles.js).
  function profileOfConfig(voice, key) {
    const VP = global.VoiceProfiles;
    if (VP && typeof VP.resolve === 'function') {
      const r = VP.resolve(voice, key);
      return { engine: normalizeEngine(r.engine), whisper: normalizeWhisper(r.whisper) };
    }
    return { engine: key === 'batch' ? normalizeEngine(voice && voice.engine) : 'gemini', whisper: normalizeWhisper(voice && voice.whisper) };
  }

  let t = (key) => key;
  let getLang = () => 'en';
  let backend = null;
  let doc = null;
  const lastStatus = { realtime: null, batch: null };
  let refreshTimer = null;
  let bound = false;
  let loaded = false;
  const UI_WHISPER_KEYS = new Set([
    'model', 'modelPath', 'customUrl', 'customSha256', 'language',
    'threads', 'prompt', 'cloudFallback', 'diarize', 'enhance', 'timestamps'
  ]);
  const OBSOLETE_WHISPER_KEYS = new Set(['streaming']);

  function clonePlain(val) {
    if (val === null || typeof val !== 'object') return val;
    try { return JSON.parse(JSON.stringify(val)); } catch (_) { return val; }
  }

  function extractExtraWhisper(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    Object.keys(raw).forEach((k) => {
      if (UI_WHISPER_KEYS.has(k) || OBSOLETE_WHISPER_KEYS.has(k)) return;
      if (raw[k] !== undefined) out[k] = clonePlain(raw[k]);
    });
    return out;
  }

  function rawWhisperOfConfig(voice, key) {
    const VP = global.VoiceProfiles;
    if (VP && typeof VP.resolve === 'function') {
      const r = VP.resolve(voice, key);
      return (r && r.whisper && typeof r.whisper === 'object' && !Array.isArray(r.whisper)) ? r.whisper : {};
    }
    const prof = voice && voice[key] && typeof voice[key] === 'object' ? voice[key] : null;
    if (prof && prof.whisper && typeof prof.whisper === 'object' && !Array.isArray(prof.whisper)) return prof.whisper;
    return (voice && voice.whisper && typeof voice.whisper === 'object' && !Array.isArray(voice.whisper)) ? voice.whisper : {};
  }

  // The saved model id of each profile, used until its <select> has been filled from the backend's catalog (and kept when there is no
  // backend at all, so saving never wipes it).
  const savedModel = { realtime: '', batch: '' };
  const savedThreads = { realtime: 0, batch: 0 };
  const savedExtraWhisper = { realtime: {}, batch: {} };
  const installs = { runtime: null, 'model-rt': null, 'model-bt': null };
  const pendingRemovals = {};

  const $ = (id) => (doc ? doc.getElementById(id) : null);
  const setHidden = (el, hidden) => { if (el) el.classList.toggle('hidden', !!hidden); };
  const setText = (id, text) => {
    const el = $(id);
    const next = text == null ? '' : String(text);
    if (el && el.textContent !== next) el.textContent = next;
  };
  const sfxOf = (key) => (PROFILES.find((p) => p.key === key) || PROFILES[0]).sfx;
  const keyOfSfx = (sfx) => (PROFILES.find((p) => p.sfx === sfx) || PROFILES[0]).key;

  function hasBackend() {
    return !!(backend && typeof backend.getSpeechStatus === 'function');
  }

  function modelValue(key) {
    const sel = $('cfg-speech-model' + sfxOf(key));
    return sel && sel.options && sel.options.length > 0 ? sel.value : savedModel[key];
  }

  function extractWhisperLanguage(raw) {
    const first = String(raw || '')
      .split(/[\s,、，]+/)
      .map((s) => s.trim())
      .filter(Boolean)[0] || '';
    if (!first) return '';
    const base = first.split(/[-_]/)[0].toLowerCase();
    return base || first;
  }

  // What the settings screen shows for one profile, in the shape config.voice stores it. The advanced options are shared: both profiles
  // carry the same.
  function readUI(key) {
    const sfx = sfxOf(key);
    const get = (id) => { const el = $(id); return el ? el.value : ''; };
    const checked = (id) => { const el = $(id); return !!(el && el.checked); };
    return {
      engine: normalizeEngine(get('cfg-speech-engine' + sfx)),
      whisper: normalizeWhisper({
        model: modelValue(key),
        modelPath: get('cfg-speech-model-path' + sfx).trim(),
        customUrl: get('cfg-speech-model-url' + sfx).trim(),
        customSha256: get('cfg-speech-model-sha' + sfx).trim(),
        language: extractWhisperLanguage(get('cfg-voice-language')),
        threads: savedThreads[key] || 0,
        prompt: get('cfg-voice-prompt').trim(),
        cloudFallback: checked('cfg-speech-cloud-fallback'),
        diarize: checked('cfg-speech-diarize'),
        enhance: checked('cfg-speech-enhance'),
        timestamps: checked('cfg-speech-timestamps')
      })
    };
  }

  function configJSON(key) {
    return JSON.stringify(readUI(key));
  }

  function load(config) {
    if (!doc) return;
    const voice = (config && config.voice) || {};
    const set = (id, v) => { const el = $(id); if (el) el.value = v; };
    PROFILES.forEach((p) => {
      const prof = profileOfConfig(voice, p.key);
      const w = prof.whisper;
      set('cfg-speech-engine' + p.sfx, prof.engine);
      set('cfg-speech-model-path' + p.sfx, w.modelPath);
      set('cfg-speech-model-url' + p.sfx, w.customUrl);
      set('cfg-speech-model-sha' + p.sfx, w.customSha256);
      savedModel[p.key] = w.model;
      savedThreads[p.key] = w.threads;
      savedExtraWhisper[p.key] = extractExtraWhisper(rawWhisperOfConfig(voice, p.key));
      const sel = $('cfg-speech-model' + p.sfx);
      if (sel && sel.options && sel.options.length > 0) {
        const known = Array.from(sel.options).some((o) => o.value === w.model);
        const dflt = lastStatus[p.key] && lastStatus[p.key].defaultModel;
        sel.value = known ? w.model : (dflt || sel.value);
      }
    });
    // the advanced options are shared; the batch profile's block is where a config saved before the profiles kept them
    const shared = profileOfConfig(voice, 'batch').whisper;
    const langEl = $('cfg-voice-language');
    if (langEl && !String(langEl.value || '').trim()) {
      const codes = Array.isArray(voice.languageCodes)
        ? voice.languageCodes.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      langEl.value = codes.length > 0 ? codes.join(', ') : (shared.language || '');
    }
    const promptEl = $('cfg-voice-prompt');
    if (promptEl && !String(promptEl.value || '').trim()) {
      promptEl.value = (typeof voice.prompt === 'string' && voice.prompt.trim())
        ? voice.prompt
        : (shared.prompt || '');
    }
    const cf = $('cfg-speech-cloud-fallback');
    if (cf) cf.checked = shared.cloudFallback;
    const dia = $('cfg-speech-diarize');
    if (dia) dia.checked = !!shared.diarize;
    const enh = $('cfg-speech-enhance');
    if (enh) enh.checked = !!shared.enhance;
    const ts = $('cfg-speech-timestamps');
    if (ts) ts.checked = !!shared.timestamps;
    loaded = true;
    refresh();
  }

  function reset() {
    loaded = false;
  }

  // Puts each profile's engine and Whisper block into config.voice.realtime / .batch (keeping the model and API style that
  // app.js has already put there), then writes the profiles the one way (VoiceProfiles.writeProfiles).
  function save(config) {
    if (!loaded || !config || !doc) return;
    if (!config.voice) config.voice = {};
    const next = {};
    PROFILES.forEach((p) => {
      const ui = readUI(p.key);
      const old = config.voice[p.key] && typeof config.voice[p.key] === 'object' ? config.voice[p.key] : {};
      const oldWhisper = (old.whisper && typeof old.whisper === 'object' && !Array.isArray(old.whisper))
        ? old.whisper
        : ((config.voice.whisper && typeof config.voice.whisper === 'object' && !Array.isArray(config.voice.whisper)) ? config.voice.whisper : {});
      const mergedWhisper = Object.assign({}, clonePlain(savedExtraWhisper[p.key]), oldWhisper, ui.whisper);
      OBSOLETE_WHISPER_KEYS.forEach((k) => { delete mergedWhisper[k]; });
      next[p.key] = Object.assign({}, old, { engine: ui.engine, whisper: mergedWhisper });
    });
    const VP = global.VoiceProfiles;
    if (VP && typeof VP.writeProfiles === 'function') {
      VP.writeProfiles(config.voice, next);
    } else {
      config.voice.realtime = next.realtime;
      config.voice.batch = next.batch;
    }
  }

  function feedbackIdFor(slot) {
    if (slot === 'runtime') return 'speech-runtime-feedback';
    if (slot.startsWith('addon-')) return 'speech-addon-feedback-' + slot.slice('addon-'.length);
    return 'speech-model-feedback' + slot.slice('model'.length);
  }

  function formatBackendError(err) {
    if (global.GoText && typeof global.GoText.formatError === 'function') {
      return global.GoText.formatError(err, getLang(), t);
    }
    const msg = err && typeof err === 'object' ? String(err.message || err) : String(err == null ? '' : err);
    return { message: msg || 'Error', code: (err && err.code) || '', detail: '' };
  }

  function clearSlotFeedback(slot) {
    const el = $(feedbackIdFor(slot));
    if (!el) return;
    if (global.ModelLifecycle && typeof global.ModelLifecycle.clearContainer === 'function') {
      global.ModelLifecycle.clearContainer(el);
    } else {
      if (typeof el.replaceChildren === 'function') el.replaceChildren();
      else el.innerHTML = '';
      if (el.classList && el.classList.toggle) el.classList.toggle('hidden', true);
    }
  }

  let fallbackConfirmSeq = 0;

  function slotControls(slot) {
    if (slot === 'runtime') {
      return {
        installBtn: $('btn-speech-runtime-install'),
        cancelBtn: $('btn-speech-runtime-cancel'),
        removeBtn: $('btn-speech-runtime-remove')
      };
    }
    if (slot.startsWith('addon-')) {
      const k = slot.slice('addon-'.length);
      return {
        installBtn: $('btn-speech-addon-install-' + k),
        cancelBtn: $('btn-speech-addon-cancel-' + k),
        removeBtn: $('btn-speech-addon-remove-' + k)
      };
    }
    const sfx = slot.slice('model'.length);
    return {
      installBtn: $('btn-speech-model-install' + sfx),
      cancelBtn: $('btn-speech-model-cancel' + sfx),
      removeBtn: $('btn-speech-model-remove' + sfx)
    };
  }

  function focusFirstVisible(candidates) {
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || el.disabled || el.isConnected === false || typeof el.focus !== 'function') continue;
      if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('hidden')) continue;
      if (typeof el.getBoundingClientRect === 'function') {
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) continue;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) continue;
      }
      el.focus();
      return el;
    }
    return null;
  }

  function showSlotError(slot, err, onRetry) {
    const formatted = formatBackendError(err);
    const el = $(feedbackIdFor(slot));
    let rendered = false;
    if (el && global.ModelLifecycle && typeof global.ModelLifecycle.renderInlineError === 'function') {
      const controls = slotControls(slot);
      rendered = Boolean(global.ModelLifecycle.renderInlineError(el, {
        message: formatted.message,
        detail: formatted.detail,
        onRetry: onRetry,
        returnFocusEl: controls.installBtn,
        fallbackFocusEl: () => {
          const cur = slotControls(slot);
          return [cur.cancelBtn, cur.installBtn, cur.removeBtn];
        },
        t: t,
        doc: doc
      }));
    }
    return Object.assign({}, formatted, { rendered });
  }

  function refresh() {
    updatePanelVisibility();
    if (!hasBackend()) return Promise.resolve();
    const statusErrors = {};
    return Promise.all(PROFILES.map((p) => {
      let raw;
      try {
        raw = backend.getSpeechStatus(configJSON(p.key));
      } catch (e) {
        statusErrors[p.key] = e;
        return Promise.resolve();
      }
      return Promise.resolve(raw).then((json) => {
        try { lastStatus[p.key] = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { /* keep the last */ }
      }).catch((e) => {
        statusErrors[p.key] = e;
      });
    })).then(() => {
      render();
      PROFILES.forEach((p) => {
        if (statusErrors[p.key]) {
          const slot = 'model' + p.sfx;
          const formatted = showSlotError(slot, statusErrors[p.key], () => refresh());
          if (!formatted.rendered) {
            setText(hintIdFor(slot), t('modelStatusFailed', { err: formatted.message }));
          }
        }
      });
    });
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, 350);
  }

  function engineOf(key) {
    return normalizeEngine(($('cfg-speech-engine' + sfxOf(key)) || {}).value);
  }

  function updatePanelVisibility() {
    const backendThere = hasBackend();
    const anyLocal = PROFILES.some((p) => engineOf(p.key) === LOCAL_ENGINE);
    PROFILES.forEach((p) => {
      setHidden($('speech-whisper' + p.sfx), engineOf(p.key) !== LOCAL_ENGINE);
      // Gemini's model is the cloud's; it stays when Whisper may fall back to it
      const fallback = !!($('cfg-speech-cloud-fallback') || {}).checked;
      setHidden($('voice-gemini' + p.sfx), engineOf(p.key) === LOCAL_ENGINE && !fallback);
    });
    // the engine choice itself needs the backend; the Whisper program and the options show once a profile uses it
    PROFILES.forEach((p) => setHidden($('speech-engine-choice' + p.sfx), !backendThere));
    setHidden($('speech-engine-block'), !backendThere || !anyLocal);
  }

  function findAddon(status, id) {
    if (!status || !Array.isArray(status.addons)) return null;
    return status.addons.find((a) => a.part && a.part.id === id) || null;
  }

  function findPart(status, id) {
    if (!status) return null;
    const all = (status.models || []).slice();
    if (status.custom) all.push(status.custom);
    return all.find((m) => m.part && m.part.id === id) || null;
  }

  function translateOrFallback(key, params, fallback) {
    if (!key) return fallback || '';
    const res = params ? t(key, params) : t(key);
    if (res && res !== key) return res;
    return fallback || '';
  }

  function catalogTitle(part) {
    if (!part) return '';
    const entry = part.id ? CATALOG_I18N_KEYS[part.id] : null;
    if (entry && entry.title) {
      return translateOrFallback(entry.title, null, part.title || '');
    }
    return part.title || '';
  }

  function catalogNote(part) {
    if (!part) return '';
    const entry = part.id ? CATALOG_I18N_KEYS[part.id] : null;
    if (entry && entry.note) {
      return translateOrFallback(entry.note, null, part.note || '');
    }
    return part.note || '';
  }

  function formatLocalReason(local, status, any) {
    const code = local && typeof local.reasonCode === 'string' ? local.reasonCode : '';
    const runtimeBytes = (status && status.runtime && status.runtime.part && status.runtime.part.size)
      || (any && any.runtime && any.runtime.part && any.runtime.part.size)
      || 0;
    if (code === 'runtime_missing') {
      if (local.modelInstalled && runtimeBytes > 0) {
        return translateOrFallback('speechReasonRuntimeMissingWithSize', { size: formatSize(runtimeBytes) }, local.reason || '');
      }
      return translateOrFallback('speechReasonRuntimeMissing', null, local.reason || '');
    }
    if (code === 'runtime_outdated') {
      if (runtimeBytes > 0) {
        return translateOrFallback('speechReasonRuntimeOutdatedWithSize', { size: formatSize(runtimeBytes) }, local.reason || '');
      }
      return translateOrFallback('speechReasonRuntimeOutdated', null, local.reason || '');
    }
    const reasonCodeKeys = _platform && typeof _platform.resolvePreflightReasonCodeKeys === 'function'
      ? _platform.resolvePreflightReasonCodeKeys(global)
      : {};
    if (code && Object.prototype.hasOwnProperty.call(reasonCodeKeys, code)) {
      return translateOrFallback(reasonCodeKeys[code], null, local.reason || '');
    }
    if (!code && !local.runtimeInstalled && local.modelInstalled && runtimeBytes > 0) {
      return translateOrFallback('speechReasonRuntimeMissingWithSize', { size: formatSize(runtimeBytes) }, local.reason || '');
    }
    return local.reason || '';
  }

  function fillModelSelect(key, status) {
    const sel = $('cfg-speech-model' + sfxOf(key));
    if (!sel || !doc) return;
    const wanted = sel.options.length === 0 ? savedModel[key] : sel.value;
    while (sel.options.length > 0) sel.remove(0);
    const add = (value, label) => {
      const o = doc.createElement('option');
      o.value = value;
      o.textContent = label;
      sel.appendChild(o);
    };
    (status.models || []).forEach((m) => {
      const isInst = !!(m.status && m.status.installed);
      const badge = isInst ? (' ' + (t('speechInstalledBadge') || '[ダウンロード済]')) : '';
      add(m.part.id, catalogTitle(m.part) + ' (' + formatSize(m.part.size) + ')' + badge);
    });
    add(MODEL_CUSTOM_PATH, t('speechModelCustomPath'));
    add(MODEL_CUSTOM_URL, t('speechModelCustomUrl'));
    const known = Array.from(sel.options).some((o) => o.value === wanted);
    sel.value = known ? wanted : (status.defaultModel || '');
  }

  function hasActiveInstall() {
    return Object.values(installs).some(Boolean);
  }

  // idSuffix: '' for the shared program row, '-rt' / '-bt' for a model row; prefix: 'runtime' | 'model'.
  function renderRow(prefix, idSuffix, entry, downloading, supported, otherDownloading) {
    const statusEl = $('speech-' + prefix + '-status' + idSuffix);
    const installBtn = $('btn-speech-' + prefix + '-install' + idSuffix);
    const removeBtn = $('btn-speech-' + prefix + '-remove' + idSuffix);
    const cancelBtn = $('btn-speech-' + prefix + '-cancel' + idSuffix);
    const progress = $('speech-' + prefix + '-progress' + idSuffix);
    const installed = !!(entry && entry.status && entry.status.installed);
    const updateRequired = !!(entry && entry.status && entry.status.updateRequired);
    if (statusEl && !downloading) {
      const nextStatus = !entry
        ? ''
        : (updateRequired
          ? t('speechUpdateRequired') + (entry.part.size ? ' (' + formatSize(entry.part.size) + ')' : '')
          : (installed
            ? t('speechInstalled') + ' (' + formatSize(entry.status.size) + ')'
            : t('speechNotInstalled') + (entry.part.size ? ' (' + formatSize(entry.part.size) + ')' : '')));
      if (statusEl.textContent !== nextStatus) statusEl.textContent = nextStatus;
    }
    if (installBtn) {
      const nextLabel = updateRequired ? t('speechUpdate') : t('speechDownload');
      if (installBtn.textContent !== nextLabel) installBtn.textContent = nextLabel;
    }
    setHidden(installBtn, downloading || (installed && !updateRequired) || !entry || !supported);
    if (installBtn) installBtn.disabled = !!otherDownloading;
    setHidden(removeBtn, downloading || (!installed && !updateRequired));
    setHidden(cancelBtn, !downloading);
    setHidden(progress, !downloading);
  }

  function render() {
    updatePanelVisibility();
    const any = lastStatus.realtime || lastStatus.batch;
    if (!any) return;
    const supported = !!any.supported;
    const anyDownloading = hasActiveInstall();
    setHidden($('speech-unsupported'), supported);
    // where the on-device engine does not exist (macOS), it cannot be chosen
    PROFILES.forEach((p) => {
      const sel = $('cfg-speech-engine' + p.sfx);
      if (sel && sel.options) Array.from(sel.options).forEach((o) => { if (o.value === LOCAL_ENGINE) o.disabled = !supported; });
    });

    renderRow('runtime', '', any.runtime, !!installs.runtime, supported, anyDownloading && !installs.runtime);
    setText('speech-storage-dir', any.storageDir || '');

    PROFILES.forEach((p) => {
      const status = lastStatus[p.key];
      if (!status) return;
      fillModelSelect(p.key, status);
      const modelId = ($('cfg-speech-model' + p.sfx) || {}).value;
      const isPath = modelId === MODEL_CUSTOM_PATH;
      const isUrl = modelId === MODEL_CUSTOM_URL;
      setHidden($('speech-custom-path' + p.sfx), !isPath);
      setHidden($('speech-custom-url' + p.sfx), !isUrl);
      setHidden($('speech-model-actions' + p.sfx), isPath);
      const entry = isPath ? null : (isUrl ? status.custom : findPart(status, modelId));
      const modelDownloading = !!installs['model' + p.sfx];
      renderRow('model', p.sfx, entry, modelDownloading, supported, anyDownloading && !modelDownloading);
      setText('speech-model-note' + p.sfx, entry && entry.part ? catalogNote(entry.part) : '');
      if (isUrl && !status.custom) setText('speech-model-status' + p.sfx, '');

      // what this profile needs is said for this profile only, and only when it uses Whisper
      const local = status.local || {};
      let hint = '';
      const hintEl = $('speech-ready-hint' + p.sfx);
      const quickBtn = $('btn-speech-quick-runtime' + p.sfx);
      if (engineOf(p.key) === LOCAL_ENGINE) {
        if (local.ready) {
          hint = '✓ ' + (t('speechReady') || '準備完了: 音声はこのPC内で高速・安全に文字起こしされます。');
          if (hintEl) {
            hintEl.style.color = 'var(--text-ok)';
            hintEl.style.fontWeight = '600';
          }
          setHidden(quickBtn, true);
        } else {
          const isOutdatedRuntime = local.reasonCode === 'runtime_outdated' || !!local.runtimeUpdateRequired;
          const isMissingRuntime = !local.runtimeInstalled && (
            local.reasonCode === 'runtime_missing'
            || (!local.reasonCode && !!local.modelInstalled)
          );
          hint = formatLocalReason(local, status, any);
          if (local.modelWarning) hint += (hint ? ' ' : '') + local.modelWarning;
          if (hintEl) {
            hintEl.style.color = 'var(--text-warn-orange)';
            hintEl.style.fontWeight = 'normal';
          }
          if (quickBtn) {
            const quickLabel = isOutdatedRuntime
              ? (t('speechUpdateEngine') || '音声認識エンジンを更新')
              : (t('speechDownloadEngine') || '音声認識エンジンをダウンロード');
            if (quickBtn.textContent !== quickLabel) quickBtn.textContent = quickLabel;
          }
          setHidden(quickBtn, !(isMissingRuntime || isOutdatedRuntime) || !!installs.runtime);
          if (quickBtn) quickBtn.disabled = anyDownloading && !installs.runtime;
        }
      } else {
        setHidden(quickBtn, true);
        if (quickBtn) quickBtn.disabled = false;
        if (hintEl) {
          hintEl.style.color = '';
          hintEl.style.fontWeight = 'normal';
        }
      }
      if (hintEl && hintEl.textContent !== hint) hintEl.textContent = hint;
    });

    ADDONS.forEach((ad) => {
      const isVisible = ad.controlId
        ? !!($(ad.controlId) || {}).checked
        : (ad.controlIds || []).some((cid) => !!($(cid) || {}).checked);
      setHidden($('speech-addon-row-' + ad.key), !isVisible || !supported);
      if (isVisible) {
        const entry = findAddon(any, ad.id);
        const addonDownloading = !!installs['addon-' + ad.key];
        renderRow('addon', '-' + ad.key, entry, addonDownloading, supported, anyDownloading && !addonDownloading);
      }
    });
  }

  function newReqId(which) {
    return 'speech_' + which + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  // slot: 'runtime', 'model-rt', 'model-bt', or 'addon-<key>'.
  function startInstall(slot) {
    if (!hasBackend() || typeof backend.installSpeechPartAsync !== 'function' || hasActiveInstall()) return;
    clearSlotFeedback(slot);
    delete pendingRemovals[slot];
    const isAddon = slot.startsWith('addon-');
    const isModel = !isAddon && slot !== 'runtime';
    const key = isModel ? keyOfSfx(slot.slice('model'.length)) : 'realtime';
    const reqId = newReqId(slot);
    installs[slot] = reqId;
    if (isAddon) {
      const ad = ADDONS.find((a) => a.key === slot.slice('addon-'.length));
      if (!ad) {
        installs[slot] = null;
        return;
      }
      setText('speech-addon-status-' + ad.key, t('speechDownloading', { done: formatSize(0), total: '…' }));
      render();
      try {
        const p = backend.installSpeechPartAsync(reqId, 'addon:' + ad.id, configJSON('realtime'));
        if (p && typeof p.catch === 'function') p.catch((e) => finishInstall(reqId, 'error', e));
      } catch (e) {
        finishInstall(reqId, 'error', e);
      }
      return;
    }
    setText(hintIdFor(slot), '');
    setText('speech-' + (isModel ? 'model-status' + sfxOf(key) : 'runtime-status'), t('speechDownloading', { done: formatSize(0), total: '…' }));
    render();
    try {
      const p = backend.installSpeechPartAsync(reqId, isModel ? 'model' : 'runtime', configJSON(key));
      if (p && typeof p.catch === 'function') p.catch((e) => finishInstall(reqId, 'error', e));
    } catch (e) {
      finishInstall(reqId, 'error', e);
    }
  }

  function slotForReq(reqId) {
    return Object.keys(installs).find((k) => installs[k] === reqId) || null;
  }

  function activeLocalProfileSfx() {
    const active = PROFILES.find((p) => engineOf(p.key) === LOCAL_ENGINE);
    return active ? active.sfx : sfxOf('realtime');
  }

  // Where a message about a slot goes: a model's own hint, or the shared runtime hint (with active local profile fallback).
  function hintIdFor(slot) {
    if (slot.startsWith('addon-')) return 'speech-addon-status-' + slot.slice('addon-'.length);
    if (slot === 'runtime') {
      if ($('speech-runtime-hint')) return 'speech-runtime-hint';
      return 'speech-ready-hint' + activeLocalProfileSfx();
    }
    return 'speech-ready-hint' + slot.slice('model'.length);
  }

  function finishInstall(reqId, state, message, code) {
    const slot = slotForReq(reqId);
    if (!slot) return;
    installs[slot] = null;
    const errInput = (state === 'error' && code && typeof message !== 'object')
      ? { code: code, message: message || '' }
      : message;
    if (state !== 'error') {
      clearSlotFeedback(slot);
    }
    refresh().then(() => {
      // Apply install error/cancel state once after render() so refresh() doesn't hide or duplicate it.
      if (state === 'error') {
        const formatted = showSlotError(slot, errInput, () => startInstall(slot));
        if (!formatted.rendered) {
          setText(hintIdFor(slot), t('speechInstallFailed', { error: formatted ? formatted.message : (message || '') }));
        }
      } else if (state === 'canceled') {
        setText(hintIdFor(slot), t('speechCanceled'));
      }
      // Auto-install runtime if a model finished installing successfully but runtime is still missing or outdated
      if (state !== 'error' && state !== 'canceled' && slot.startsWith('model')) {
        const any = lastStatus.realtime || lastStatus.batch;
        if (any && any.runtime && (!any.runtime.status.installed || any.runtime.status.updateRequired) && !installs.runtime) {
          startInstall('runtime');
        }
      }
    });
  }

  // Called by the backend: window.__onSpeechInstall(reqId, state, done, total, message, code).
  function onInstallEvent(reqId, state, done, total, message, code) {
    const slot = slotForReq(reqId);
    if (!slot) return;
    if (state === 'progress') {
      const isAddon = slot.startsWith('addon-');
      const bar = isAddon
        ? $('speech-addon-progress-' + slot.slice('addon-'.length))
        : $(slot === 'runtime' ? 'speech-runtime-progress' : 'speech-model-progress' + slot.slice('model'.length));
      if (bar) bar.value = percent(done, total);
      const statusId = isAddon
        ? 'speech-addon-status-' + slot.slice('addon-'.length)
        : (slot === 'runtime' ? 'speech-runtime-status' : 'speech-model-status' + slot.slice('model'.length));
      setText(statusId, t('speechDownloading', { done: formatSize(done), total: total ? formatSize(total) : '…' }));
      return;
    }
    finishInstall(reqId, state, message, code);
  }

  function cancelInstall(slot) {
    const reqId = installs[slot];
    if (!reqId || !backend || typeof backend.cancelSpeechInstall !== 'function') return;
    Promise.resolve()
      .then(() => backend.cancelSpeechInstall(reqId))
      .catch((e) => {
        const formatted = showSlotError(slot, e);
        if (!formatted.rendered) {
          setText(hintIdFor(slot), formatted.message);
        }
      });
  }

  // A model is shared by name: removing it in one profile must not take away what the other still uses.
  function modelUsedByOther(key) {
    const other = key === 'realtime' ? 'batch' : 'realtime';
    if (engineOf(other) !== LOCAL_ENGINE) return false;
    const mine = modelValue(key);
    return !!mine && mine !== MODEL_CUSTOM_PATH && mine === modelValue(other);
  }

  function describeSlotTarget(slot) {
    const any = lastStatus.realtime || lastStatus.batch;
    if (slot.startsWith('addon-')) {
      const key = slot.slice('addon-'.length);
      const ad = ADDONS.find((a) => a.key === key);
      const entry = ad ? findAddon(any, ad.id) : null;
      const bytes = (entry && entry.status && entry.status.size) || (entry && entry.part && entry.part.size) || 0;
      return {
        name: (entry && entry.part && catalogTitle(entry.part)) || (ad ? ad.id : slot),
        sizeLabel: bytes ? formatSize(bytes) : '?'
      };
    }
    if (slot === 'runtime') {
      const entry = any && any.runtime;
      const bytes = (entry && entry.status && entry.status.size) || (entry && entry.part && entry.part.size) || 0;
      return {
        name: (entry && entry.part && catalogTitle(entry.part)) || t('speechRuntimeLabel') || 'Speech runtime',
        sizeLabel: bytes ? formatSize(bytes) : '?'
      };
    }
    const key = keyOfSfx(slot.slice('model'.length));
    const status = lastStatus[key] || any;
    const modelId = modelValue(key);
    const entry = status ? (modelId === MODEL_CUSTOM_URL ? status.custom : findPart(status, modelId)) : null;
    const bytes = (entry && entry.status && entry.status.size) || (entry && entry.part && entry.part.size) || 0;
    return {
      name: (entry && entry.part && catalogTitle(entry.part)) || modelId || 'Speech model',
      sizeLabel: bytes ? formatSize(bytes) : '?'
    };
  }

  async function executeRemovePart(slot) {
    if (!hasBackend() || typeof backend.removeSpeechPart !== 'function') return;
    delete pendingRemovals[slot];
    let partArg = 'runtime';
    let cfgKey = 'realtime';
    if (slot.startsWith('addon-')) {
      const ad = ADDONS.find((a) => a.key === slot.slice('addon-'.length));
      if (!ad) return;
      partArg = 'addon:' + ad.id;
    } else if (slot !== 'runtime') {
      cfgKey = keyOfSfx(slot.slice('model'.length));
      if (modelUsedByOther(cfgKey)) {
        setText(hintIdFor(slot), t('speechModelInUse'));
        return;
      }
      partArg = 'model';
    }
    let removeErr = null;
    try {
      const res = await backend.removeSpeechPart(partArg, configJSON(cfgKey));
      if (typeof res === 'string' && res.trim() !== '') {
        removeErr = new Error(res.trim());
      }
    } catch (e) {
      removeErr = e;
    } finally {
      await refresh();
      if (removeErr) {
        const formatted = showSlotError(slot, removeErr, () => executeRemovePart(slot));
        if (!formatted.rendered) {
          setText(hintIdFor(slot), t('modelRemoveFailed', { err: formatted.message }));
        }
      } else {
        clearSlotFeedback(slot);
        if (slot === 'runtime') setText(hintIdFor('runtime'), '');
      }
    }
  }

  function removePart(slot) {
    if (!hasBackend() || typeof backend.removeSpeechPart !== 'function') return;
    if (slot !== 'runtime' && !slot.startsWith('addon-')) {
      const key = keyOfSfx(slot.slice('model'.length));
      if (modelUsedByOther(key)) {
        setText(hintIdFor(slot), t('speechModelInUse'));
        return;
      }
    }
    const target = describeSlotTarget(slot);
    const feedbackEl = $(feedbackIdFor(slot));
    const controls = slotControls(slot);
    pendingRemovals[slot] = target;
    if (feedbackEl && global.ModelLifecycle && typeof global.ModelLifecycle.renderRemoveConfirm === 'function') {
      global.ModelLifecycle.renderRemoveConfirm(feedbackEl, {
        name: target.name,
        sizeLabel: target.sizeLabel,
        returnFocusEl: controls.removeBtn,
        fallbackFocusEl: () => {
          const cur = slotControls(slot);
          return [cur.installBtn, cur.removeBtn];
        },
        t: t,
        doc: doc,
        onCancel: () => {
          delete pendingRemovals[slot];
        },
        onConfirm: () => executeRemovePart(slot)
      });
    } else if (feedbackEl && doc && typeof doc.createElement === 'function') {
      const opener = controls.removeBtn || (doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null);
      if (typeof feedbackEl.replaceChildren === 'function') feedbackEl.replaceChildren();
      else feedbackEl.innerHTML = '';
      if (feedbackEl.classList && feedbackEl.classList.remove) feedbackEl.classList.remove('hidden');
      const msgId = 'speech-remove-confirm-msg-' + (++fallbackConfirmSeq);
      const strip = doc.createElement('div');
      strip.className = 'model-remove-confirm-strip';
      if (typeof strip.setAttribute === 'function') {
        strip.setAttribute('role', 'group');
        strip.setAttribute('aria-labelledby', msgId);
      }
      const msg = doc.createElement('span');
      msg.id = msgId;
      if (typeof msg.setAttribute === 'function') msg.setAttribute('id', msgId);
      msg.className = 'model-remove-confirm-msg';
      msg.textContent = t('modelRemoveConfirmPrompt', { name: target.name, size: target.sizeLabel });
      const dismissCancel = () => {
        delete pendingRemovals[slot];
        clearSlotFeedback(slot);
        const cur = slotControls(slot);
        focusFirstVisible([opener, cur.removeBtn, cur.installBtn]);
      };
      const cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-secondary btn-sm model-confirm-cancel-btn';
      cancelBtn.textContent = t('modelCancelBtn');
      cancelBtn.addEventListener('click', dismissCancel);
      const confirmBtn = doc.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'btn-danger btn-sm model-confirm-remove-btn';
      confirmBtn.textContent = t('modelConfirmRemoveBtn');
      confirmBtn.addEventListener('click', () => {
        clearSlotFeedback(slot);
        const res = executeRemovePart(slot);
        const cur = slotControls(slot);
        focusFirstVisible([cur.installBtn, opener, cur.removeBtn]);
        if (res && typeof res.then === 'function') {
          const recheck = () => {
            const active = doc && doc.activeElement;
            const curAfter = slotControls(slot);
            if (!active || active === (doc && doc.body) || (active.classList && active.classList.contains('hidden')) || active.disabled) {
              focusFirstVisible([curAfter.installBtn, opener, curAfter.removeBtn]);
            }
          };
          res.then(recheck, recheck);
        }
      });
      if (typeof strip.addEventListener === 'function') {
        strip.addEventListener('keydown', (e) => {
          if (!e || e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
          if (typeof e.preventDefault === 'function') e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          dismissCancel();
        });
      }
      strip.appendChild(msg);
      strip.appendChild(cancelBtn);
      strip.appendChild(confirmBtn);
      feedbackEl.appendChild(strip);
      if (global.A11y && typeof global.A11y.announce === 'function') {
        global.A11y.announce(msg.textContent, 'polite', doc);
      }
      if (typeof cancelBtn.focus === 'function') cancelBtn.focus();
    }
  }

  function validateChosenPath(key) {
    const sfx = sfxOf(key);
    const path = (($('cfg-speech-model-path' + sfx) || {}).value || '').trim();
    const out = $('speech-model-path-result' + sfx);
    if (!out) return;
    if (!path || !backend || typeof backend.validateWhisperModelFile !== 'function') {
      if (out.textContent !== '') out.textContent = '';
      return;
    }
    Promise.resolve(backend.validateWhisperModelFile(path)).then((raw) => {
      let res = {};
      try { res = typeof raw === 'string' ? JSON.parse(raw) : (raw || {}); } catch (e) { /* leave empty */ }
      const nextOut = res.ok ? t('speechModelOk') : (res.error || '');
      if (out.textContent !== nextOut) out.textContent = nextOut;
      refresh();
    }).catch(() => {});
  }

  function browseModelFile(key) {
    if (!backend || typeof backend.pickFilePath !== 'function') return;
    Promise.resolve(backend.pickFilePath(t('speechModelPathLabel'))).then((picked) => {
      if (!picked) return;
      const input = $('cfg-speech-model-path' + sfxOf(key));
      if (input) input.value = picked;
      validateChosenPath(key);
    }).catch(() => { /* cancelled */ });
  }

  function bind() {
    const on = (id, evt, fn) => { const el = $(id); if (el) el.addEventListener(evt, fn); };
    PROFILES.forEach((p) => {
      on('cfg-speech-engine' + p.sfx, 'change', refresh);
      on('cfg-speech-model' + p.sfx, 'change', refresh);
      ['cfg-speech-model-url', 'cfg-speech-model-sha'].forEach((id) => on(id + p.sfx, 'input', scheduleRefresh));
      on('cfg-speech-model-path' + p.sfx, 'change', () => validateChosenPath(p.key));
      on('btn-speech-model-browse' + p.sfx, 'click', () => browseModelFile(p.key));
      on('btn-speech-model-install' + p.sfx, 'click', () => startInstall('model' + p.sfx));
      on('btn-speech-model-cancel' + p.sfx, 'click', () => cancelInstall('model' + p.sfx));
      on('btn-speech-model-remove' + p.sfx, 'click', () => removePart('model' + p.sfx));
    });
    on('cfg-voice-language', 'input', scheduleRefresh);
    on('cfg-speech-cloud-fallback', 'change', updatePanelVisibility);
    on('btn-speech-runtime-install', 'click', () => startInstall('runtime'));
    on('btn-speech-runtime-cancel', 'click', () => cancelInstall('runtime'));
    on('btn-speech-runtime-remove', 'click', () => removePart('runtime'));
    on('btn-speech-quick-runtime-rt', 'click', () => startInstall('runtime'));
    on('btn-speech-quick-runtime-bt', 'click', () => startInstall('runtime'));
    ADDONS.forEach((ad) => {
      on('btn-speech-addon-install-' + ad.key, 'click', () => startInstall('addon-' + ad.key));
      on('btn-speech-addon-cancel-' + ad.key, 'click', () => cancelInstall('addon-' + ad.key));
      on('btn-speech-addon-remove-' + ad.key, 'click', () => removePart('addon-' + ad.key));
    });
    ['cfg-speech-diarize', 'cfg-speech-enhance', 'cfg-speech-timestamps'].forEach((id) => on(id, 'change', render));
  }

  // opts: { t: (key, params) => string, getLang?: () => string, backend: window.backend, doc: document }
  function init(opts) {
    const o = opts || {};
    if (typeof o.t === 'function') t = o.t;
    if (typeof o.getLang === 'function') getLang = o.getLang;
    backend = o.backend || global.backend || null;
    doc = o.doc || (typeof document !== 'undefined' ? document : null);
    global.__onSpeechInstall = onInstallEvent;
    if (!bound) {
      bind();
      bound = true;
    }
    updatePanelVisibility();
  }

  const api = { init, load, save, reset, refresh, onInstallEvent, removePart, executeRemovePart, formatSize, percent, normalizeWhisper, normalizeEngine, catalogTitle, catalogNote, PROFILES, CATALOG_I18N_KEYS };
  global.SpeechSettings = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
