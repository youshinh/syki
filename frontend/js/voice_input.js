// syki::sok voice input: anchor-protected async voice recording with rescue recovery.
// Spec: 機能 3 (堅牢な非同期バッチ音声入力). Uses window.SykiBridge / window.backend only;
// never touches app.js internals directly.
(function (global) {
  'use strict';

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' ? require('./platform.js') : null);

  const __perfVoice = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.voice) || {};
  const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const RMS_THRESHOLD = 0.015;
  const SAMPLE_INTERVAL_MS = (__perfVoice.sampleIntervalMs >= 50 && __perfVoice.sampleIntervalMs <= 250)
    ? __perfVoice.sampleIntervalMs
    : 200;
  const DEFAULT_SILENCE_SEC = 5;
  const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
  const DEFAULT_MODEL = 'gemini-transcribe-1';
  const DEFAULT_PROMPT = 'この音声を正確に文字起こししてください。前置きや解説は不要です。句読点を含む自然な日本語テキストのみを出力してください。';
  const CACHE_KEY = 'syki_voice_cache_v1';
  const MAX_CACHE_ENTRIES = 50;
  // A request that has not answered this long after its own timeout is given up on, so the note never keeps
  // "文字起こし中" for good (a lost callback, or an app restart, would otherwise leave it there for ever).
  const TRANSCRIBE_GRACE_MS = 20000;
  const DEFAULT_REQUEST_TIMEOUT_SEC = 120;
  const LOCAL_REQUEST_TIMEOUT_SEC = 300; // the on-device engine: loading the model, waiting for its turn, then the recognition itself
  const MEETING_REQUEST_TIMEOUT_SEC = LOCAL_REQUEST_TIMEOUT_SEC;
  const MAX_KEPT_AUDIO = 5;
  // Second stage (tidying the transcript, or applying it to a selection as an edit instruction).
  const DEFAULT_REFINE_MODEL = 'gemini-flash-lite-latest';
  const DEFAULT_REFINE_TIMEOUT_SEC = 5;
  const MAX_REFINE_TIMEOUT_SEC = 30;
  // Speak-to-edit sends the whole selection to the model; a bigger one is refused, not cut.
  const MAX_EDIT_SELECTION = 8000;
  const MAX_CONTEXT_LINE = 400;

  const I18N_FALLBACK = {
    ja: {
      voiceMicDenied: 'マイクを使用できませんでした',
      voiceStarting: 'マイクを準備中...',
      voiceWaitingPermission: 'マイクの許可待ちです。許可の確認が表示されていたら「許可」を選んでください',
      voiceMicBlocked: 'マイクの使用が許可されていません。Windows の設定 → プライバシーとセキュリティ → マイク で「デスクトップ アプリがマイクにアクセスできるようにする」を確認してください',
      voiceMicNotFound: 'マイクが見つかりません',
      voiceMicBusy: 'マイクを開けません。他のアプリが使用中かもしれません',
      voiceNeedsEditor: '音声入力はエディタ表示で使えます',
      voiceTranscribeFailed: '文字起こしに失敗しました: {error}',
      voiceTranscribeUnavailable: '文字起こし機能を利用できません',
      voiceTranscribeTimeout: '文字起こしの応答がありません。ノートの [再試行] で送り直せます',
      voiceStaleRestored: '結果が届かなかった文字起こしを、再試行できる状態に戻しました',
      voiceStaleRemoved: '結果が届かなかった文字起こしの表示を削除しました(音声は残っていません)',
      voiceKeepFailed: '音声の保存に失敗しました',
      voiceDiscardFailed: '音声の破棄に失敗しました',
      voiceCacheMissing: '音声キャッシュが見つかりません',
      voiceEscHint: 'ESC で破棄',
      voiceStopLabel: '停止',
      voiceStopTitle: '録音を止めて、文字起こしを始めます',
      voiceRefineFailed: '推敲できなかったため、文字起こしをそのまま入れました: {error}',
      voiceEditFailed: '選択範囲を書き換えられなかったため、元のテキストに戻しました: {error}',
      voiceEditTooLong: '音声で書き換えられる選択範囲は {max} 文字までです。範囲を狭めてください',
      voiceEditNeedsCloud: '文字を選択したまま話して書き換えるには、音声入力(リアルタイム)をクラウドにしてください。選択を外すと、そのまま音声入力できます',
      voiceSetupCloudMissing: '音声入力にはクラウド API キーまたはローカル Whisper モデルの設定が必要です。',
      voiceSetupLocalMissing: 'ローカル Whisper モデルがまだインストールされていません。',
      voiceOpenSettings: '音声設定',
      voiceMeetingPlaybackOnly: '再生音のみ',
      voiceMeetingFailed: '会議の録音を始められませんでした: {error}',
      voiceMeetingFaultDegraded: '音声ストリームが中断されました（{error}）。残りのストリームで録音を続けます。',
      voiceMeetingFaultStopped: '音声デバイスが切断されました（{error}）。停止または分割で録音済み音声を回収できます。',
      voiceNoSpeech: '話し声が検出されませんでした。',
      voiceEngineLocalReady: '音声エンジン: Whisper ローカル（準備完了）',
      voiceEngineCloudReady: '音声エンジン: クラウド',
      voiceRescuePillRegion: '文字起こし失敗の復元操作',
      voiceRescuePillTitle: '文字起こしに失敗しました',
      voiceRescueRetry: '再試行',
      voiceRescueRetryAll: 'すべて再試行 ({count})',
      voiceRescueQueueCount: '{current} / {total}',
      voiceRescueQueueAnnounce: '文字起こし失敗が {count} 件あります',
      voiceRescueKeep: '音声保存',
      voiceRescueDiscard: '破棄'
    },
    en: {
      voiceMicDenied: 'Could not use the microphone',
      voiceStarting: 'Preparing the microphone...',
      voiceWaitingPermission: 'Waiting for microphone permission. If a permission prompt is showing, choose Allow.',
      voiceMicBlocked: 'Microphone access is blocked. Check Windows Settings -> Privacy & security -> Microphone -> let desktop apps access your microphone.',
      voiceMicNotFound: 'No microphone was found',
      voiceMicBusy: 'The microphone cannot be opened. Another app may be using it.',
      voiceNeedsEditor: 'Voice input works in the editor view',
      voiceTranscribeFailed: 'Transcription failed: {error}',
      voiceTranscribeUnavailable: 'Voice transcription is unavailable',
      voiceTranscribeTimeout: 'No answer to the transcription. Use [Retry] in the note to send it again.',
      voiceStaleRestored: 'A transcription whose result never arrived was put back into a state you can retry',
      voiceStaleRemoved: 'Removed a transcription marker whose result never arrived (the audio is gone)',
      voiceKeepFailed: 'Failed to save the audio',
      voiceDiscardFailed: 'Failed to discard the audio',
      voiceCacheMissing: 'Voice cache not found',
      voiceEscHint: 'ESC to discard',
      voiceStopLabel: 'Stop',
      voiceStopTitle: 'Stop recording and start the transcription',
      voiceRefineFailed: 'Could not tidy the text, so the transcript was inserted as spoken: {error}',
      voiceEditFailed: 'Could not rewrite the selection, so the original text was put back: {error}',
      voiceEditTooLong: 'Speak-to-edit works on selections of up to {max} characters. Select less text.',
      voiceEditNeedsCloud: 'Speaking over a selection needs the cloud engine for realtime voice input. Clear the selection to dictate with the on-device engine.',
      voiceSetupCloudMissing: 'Voice input needs a cloud API key or a local Whisper model.',
      voiceSetupLocalMissing: 'Local Whisper model is not installed yet.',
      voiceOpenSettings: 'Voice Settings',
      voiceMeetingPlaybackOnly: 'Playback only',
      voiceMeetingFailed: 'Could not start the meeting recording: {error}',
      voiceMeetingFaultDegraded: 'Audio stream interrupted ({error}). Continuing on the remaining stream.',
      voiceMeetingFaultStopped: 'Audio device disconnected ({error}). Stop or split to recover the buffered audio.',
      voiceNoSpeech: 'No speech was detected.',
      voiceEngineLocalReady: 'Speech engine: Whisper Local (Ready)',
      voiceEngineCloudReady: 'Speech engine: Cloud',
      voiceRescuePillRegion: 'Transcription recovery actions',
      voiceRescuePillTitle: 'Transcription failed',
      voiceRescueRetry: 'Retry',
      voiceRescueRetryAll: 'Retry all ({count})',
      voiceRescueQueueCount: '{current} of {total}',
      voiceRescueQueueAnnounce: '{count} failed transcriptions in recovery queue',
      voiceRescueKeep: 'Save audio',
      voiceRescueDiscard: 'Discard'
    }
  };

  // How long the start-up feedback stays in the status bar: long enough to be noticed, and the
  // explanations of a failure long enough to be read.
  const STARTING_TOAST_MS = 6000;
  const WAITING_TOAST_MS = 10000;
  const ERROR_TOAST_MS = 9000;
  const PERMISSION_WAIT_MS = 5000;

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  function genId() {
    let out = '';
    for (let i = 0; i < 4; i++) out += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
    return out;
  }

  // The words of the markers that stand in the note while a dictation runs. They are text in the note (and are saved with it),
  // so the wording follows the UI language when the marker is made, and every reader below accepts either language: a note
  // saved in one language and opened in the other still works.
  const ANCHOR_WORDS = {
    ja: { recording: '音声入力中...', transcribing: '文字起こし中...', failed: '文字起こし失敗:', retry: '再試行', keep: '音声保存', discard: '破棄' },
    en: { recording: 'Recording...', transcribing: 'Transcribing...', failed: 'Transcription failed:', retry: 'Retry', keep: 'Save audio', discard: 'Discard' }
  };

  function resolveI18n() {
    if (global.SykiI18n) return global.SykiI18n;
    try { return typeof require === 'function' ? require('./i18n.js') : null; } catch (e) { return null; }
  }

  function anchorWords(lang) {
    if (ANCHOR_WORDS[lang]) return ANCHOR_WORDS[lang];
    const i18n = resolveI18n();
    const uiLang = i18n && typeof i18n.getUILang === 'function'
      ? i18n.getUILang({ doc: global.document, defaultLang: 'ja' })
      : 'ja';
    return ANCHOR_WORDS[uiLang];
  }

  function buildRecordingAnchor(id, lang) { return `⦅${anchorWords(lang).recording} [id:${id}]⦆`; }
  function buildTranscribingAnchor(id, lang) { return `⦅${anchorWords(lang).transcribing} [id:${id}]⦆`; }
  function buildRescueAnchor(id, lang) {
    const w = anchorWords(lang);
    return `⦅${w.failed} [${w.retry}(id:${id})] [${w.keep}] [${w.discard}]⦆`;
  }

  // The buttons of a failed-transcription marker, in either language.
  const RESCUE_RETRY_RE = /\[(?:再試行|Retry)\(id:([a-z0-9]{4})\)\]/;
  const RESCUE_KEEP_RE = /\[(?:音声保存|Save audio)\]/;
  const RESCUE_DISCARD_RE = /\[(?:破棄|Discard)\]/;

  // Finds which rescue action (if any) the caret sits on, within the anchor on its own line.
  // text/caret only - no DOM - so it is cheap to call on every editor click and easy to test.
  function findRescueAction(text, caret) {
    if (typeof text !== 'string' || typeof caret !== 'number') return null;
    const lineStart = text.lastIndexOf('\n', caret - 1) + 1;
    let lineEnd = text.indexOf('\n', caret);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    if (line.indexOf('⦅') === -1 || line.indexOf('⦆') === -1) return null;

    const relCaret = caret - lineStart;
    const openRel = line.lastIndexOf('⦅', relCaret);
    if (openRel === -1) return null;
    const closeRel = line.indexOf('⦆', openRel);
    if (closeRel === -1) return null;
    if (relCaret < openRel || relCaret > closeRel + 1) return null;

    const anchorStart = lineStart + openRel;
    const anchorEnd = lineStart + closeRel + 1;
    const anchorText = text.slice(anchorStart, anchorEnd);
    const idMatch = RESCUE_RETRY_RE.exec(anchorText);
    const id = idMatch ? idMatch[1] : null;

    const patterns = [
      { action: 'retry', re: RESCUE_RETRY_RE },
      { action: 'keep', re: RESCUE_KEEP_RE },
      { action: 'discard', re: RESCUE_DISCARD_RE }
    ];
    for (const p of patterns) {
      const m = p.re.exec(anchorText);
      if (!m) continue;
      const bStart = anchorStart + m.index;
      const bEnd = bStart + m[0].length;
      if (caret >= bStart && caret <= bEnd) {
        return { action: p.action, id: id, anchorStart: anchorStart, anchorEnd: anchorEnd };
      }
    }
    return null;
  }

  // Silence detector: pure state machine, sampled on a plain timer (not rAF) so it stays cheap.
  function createSilenceState(timeoutSec) {
    const sec = (typeof timeoutSec === 'number' && timeoutSec > 0) ? timeoutSec : DEFAULT_SILENCE_SEC;
    return { silenceStartMs: null, timeoutMs: sec * 1000 };
  }

  // Returns true once `timeoutMs` has elapsed with every sample below threshold.
  function silenceUpdate(state, rms, nowMs) {
    if (rms >= RMS_THRESHOLD) {
      state.silenceStartMs = null;
      return false;
    }
    if (state.silenceStartMs === null) state.silenceStartMs = nowMs;
    return (nowMs - state.silenceStartMs) >= state.timeoutMs;
  }

  // Picks the best MediaRecorder mime type via an injected isTypeSupported so this stays testable.
  // Sent to the cloud, the recording stays what the browser makes best (webm/opus: small, no conversion, the fastest to send). For the
  // on-device Whisper (preferMp4) the first choice is MP4/AAC: Windows decodes it with its own media transcoder, while webm needs the
  // "Web Media Extensions" of the Microsoft Store (or ffmpeg) to be readable.
  function chooseMimeType(isSupportedFn, preferMp4) {
    if (typeof isSupportedFn !== 'function') return '';
    const candidates = preferMp4
      ? ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']
      : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/mp4;codecs=mp4a.40.2'];
    for (const c of candidates) {
      try { if (isSupportedFn(c)) return c; } catch (e) { /* keep trying */ }
    }
    return '';
  }

  // A list setting as an array of trimmed, non-empty strings. A hand-edited string is split on
  // sepRe (language codes: commas or newlines; vocabulary: newlines only).
  function toStringList(value, sepRe) {
    const items = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(sepRe) : []);
    return items.map((s) => String(s).trim()).filter((s) => s.length > 0);
  }

  // voice.refine with its defaults: on unless switched off, the fast Gemini model, a 5 s budget.
  function resolveRefineConfig(voice) {
    const r = (voice && voice.refine) || {};
    const sec = Math.round(Number(r.timeoutSec));
    return {
      enabled: r.enabled !== false,
      model: (typeof r.model === 'string' && r.model.trim()) || DEFAULT_REFINE_MODEL,
      timeoutSec: (sec >= 1 && sec <= MAX_REFINE_TIMEOUT_SEC) ? sec : DEFAULT_REFINE_TIMEOUT_SEC
    };
  }

  // What the second stage needs to know about the spot being dictated into: the caret's line, and
  // the selection (which then becomes the text the dictation edits). text/caret only, no DOM.
  function editorContext(text, selStart, selEnd) {
    const v = typeof text === 'string' ? text : '';
    const s = Math.max(0, Math.min(v.length, selStart | 0));
    const e = Math.max(s, Math.min(v.length, selEnd | 0));
    // lastIndexOf clamps a negative start to 0, so a caret at 0 needs its own case (the text may open with a newline).
    const lineStart = s === 0 ? 0 : v.lastIndexOf('\n', s - 1) + 1;
    let lineEnd = v.indexOf('\n', e);
    if (lineEnd === -1) lineEnd = v.length;
    return {
      line: v.slice(lineStart, Math.min(lineEnd, lineStart + MAX_CONTEXT_LINE)),
      selection: e > s ? v.slice(s, e) : ''
    };
  }

  // The host (and port) a base URL points at: lower case, no scheme, credentials or path. Keep in step with apiHost in
  // pkg/llm/audio.go. An empty URL stands for the default Gemini host.
  function apiHost(baseUrl) {
    const s = String(baseUrl == null ? '' : baseUrl).trim() || DEFAULT_BASE_URL;
    return s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#][\s\S]*$/, '').replace(/^.*@/, '').toLowerCase();
  }

  // Merges voice config with vision fallback (shared Gemini credentials) and spec defaults. The vision key is lent to voice only
  // while both talk to the same host: a Gemini key must not reach a speech server of someone else.
  // opts.timeout overrides the request timeout in seconds (0 = the backend's own default).
  // opts.profile is 'realtime' (the default: dictation, the bars, a dropped audio file) or 'batch' (the meeting recording, Mobile Drop):
  // the engine, the Gemini model, the API style and the Whisper model are the ones of that profile (js/voice_profiles.js).
  function profileOf(voice, name) {
    const VP = global.VoiceProfiles;
    if (VP && typeof VP.resolve === 'function') return VP.resolve(voice, name);
    // without the module (a page that does not load it): the single model and Gemini, as before the profiles
    return { engine: 'gemini', model: voice.model || '', apiStyle: voice.apiStyle || '', whisper: voice.whisper || {} };
  }

  function resolveVoiceConfig(rawConfig, opts) {
    const cfg = rawConfig || {};
    const voice = cfg.voice || {};
    const vision = cfg.vision || {};
    const baseUrl = voice.baseUrl || vision.baseUrl || DEFAULT_BASE_URL;
    const isBatch = !!(opts && opts.profile === 'batch');
    const profile = profileOf(voice, isBatch ? 'batch' : 'realtime');
    const apiStyle = profile.apiStyle || 'auto';
    const isOpenAI = String(apiStyle).trim().toLowerCase() === 'openai';
    const defaultTimeout = (isBatch || isOpenAI) ? LOCAL_REQUEST_TIMEOUT_SEC : 30;
    return {
      refine: resolveRefineConfig(voice),
      baseUrl: baseUrl,
      apiKey: voice.apiKey || (apiHost(baseUrl) === apiHost(vision.baseUrl) ? (vision.apiKey || '') : ''),
      model: profile.model || DEFAULT_MODEL,
      apiStyle: apiStyle,
      engine: profile.engine,
      whisper: profile.whisper,
      prompt: voice.prompt || DEFAULT_PROMPT,
      languageCodes: toStringList(voice.languageCodes, /[,\n]/),
      mode: String(voice.mode || '').toLowerCase() === 'verbatim' ? 'verbatim' : 'smart',
      customVocabulary: toStringList(voice.customVocabulary, /\n/),
      // Windows: record the sound the PC is playing (Zoom's other participants) together with the microphone.
      systemAudio: voice.includeSystemAudio === true,
      silence_timeout_sec: (typeof voice.silence_timeout_sec === 'number' && voice.silence_timeout_sec > 0)
        ? voice.silence_timeout_sec : DEFAULT_SILENCE_SEC,
      timeout: (opts && typeof opts.timeout === 'number' && opts.timeout >= 0) ? opts.timeout : defaultTimeout
    };
  }

  function resolvePiiMasker() {
    return (global && global.PiiMasker) || (global && global.window && global.window.PiiMasker) || null;
  }

  function resolvePiiStorage() {
    return (global && global.localStorage) || (global && global.window && global.window.localStorage) || null;
  }

  // Masks editor line + selection together for non-local refinement endpoints.
  // Fails closed (ok: false) whenever non-empty text would leave the PC and PiiMasker is
  // unavailable, throws, or detects PII while confirmMode !== 'auto'.
  function maskRefineContext(cfg, line, selection) {
    const rawLine = typeof line === 'string' ? line : '';
    const rawSelection = typeof selection === 'string' ? selection : '';
    if (!rawLine && !rawSelection) {
      return { ok: true, line: '', selection: '', piiMappings: null, wasLocal: isLocalBaseUrl(cfg && cfg.baseUrl) };
    }
    if (isLocalBaseUrl(cfg && cfg.baseUrl)) {
      return { ok: true, line: rawLine, selection: rawSelection, piiMappings: null, wasLocal: true };
    }
    const pii = resolvePiiMasker();
    if (!pii ||
        typeof pii.maskText !== 'function' ||
        typeof pii.loadMaskSettings !== 'function' ||
        typeof pii.loadDictionary !== 'function' ||
        typeof pii.resolveEnabledCategories !== 'function') {
      return { ok: false, reason: 'unavailable', line: '', selection: '', piiMappings: null, wasLocal: false };
    }
    try {
      const storage = resolvePiiStorage();
      const settings = pii.loadMaskSettings(storage);
      if (settings && settings.enabled === false) {
        return { ok: true, line: rawLine, selection: rawSelection, piiMappings: null, wasLocal: false };
      }
      const enabledCategories = pii.resolveEnabledCategories(settings);
      const customEntries = pii.loadDictionary(storage);
      let sep = '\n\uE000\uE001\uE002\n';
      while (rawLine.includes(sep) || rawSelection.includes(sep)) {
        sep += '\uE000';
      }
      const combined = rawLine + sep + rawSelection;
      const bridge = global.SykiBridge;
      const translatedSecret = (bridge && typeof bridge.t === 'function') ? bridge.t('piiSecretRemovedToken') : '';
      const secretPlaceholder = (translatedSecret && translatedSecret !== 'piiSecretRemovedToken')
        ? translatedSecret
        : '[Secret removed]';
      const res = pii.maskText(combined, {
        customEntries: customEntries,
        enabledCategories: enabledCategories,
        secretPlaceholder: secretPlaceholder
      });
      if (!res || typeof res.maskedText !== 'string') {
        return { ok: false, reason: 'error', line: '', selection: '', piiMappings: null, wasLocal: false };
      }
      if (res.hitCount > 0) {
        if (!settings || settings.confirmMode !== 'auto') {
          return { ok: false, reason: 'confirm_required', line: '', selection: '', piiMappings: null, wasLocal: false };
        }
        const splitIdx = res.maskedText.indexOf(sep);
        if (splitIdx === -1) {
          return { ok: false, reason: 'error', line: '', selection: '', piiMappings: null, wasLocal: false };
        }
        const maskedLine = res.maskedText.slice(0, splitIdx);
        const maskedSelection = res.maskedText.slice(splitIdx + sep.length);
        const mappings = Array.isArray(res.mappings) && res.mappings.length > 0 ? res.mappings : null;
        return { ok: true, line: maskedLine, selection: maskedSelection, piiMappings: mappings, wasLocal: false };
      }
      return { ok: true, line: rawLine, selection: rawSelection, piiMappings: null, wasLocal: false };
    } catch (_) {
      return { ok: false, reason: 'error', line: '', selection: '', piiMappings: null, wasLocal: false };
    }
  }

  function prepareJobForRequest(cfg, job) {
    if (!job || !job.refine) return job;
    if (job.omitRefineContext) return job;
    const isLocalNow = isLocalBaseUrl(cfg && cfg.baseUrl);
    if (job.contextMasked && (!job.maskedWasLocal || isLocalNow)) {
      return job;
    }
    const rawOriginal = typeof job.original === 'string' ? job.original : (job.selection || '');
    const masked = maskRefineContext(cfg, job.line, job.selection);
    if (!masked.ok) {
      return Object.assign({}, job, {
        refine: false,
        line: '',
        selection: '',
        original: rawOriginal,
        piiMappings: null,
        omitRefineContext: true,
        contextMasked: true,
        maskedWasLocal: false
      });
    }
    return Object.assign({}, job, {
      line: masked.line,
      selection: masked.selection,
      original: rawOriginal,
      piiMappings: masked.piiMappings,
      omitRefineContext: false,
      contextMasked: true,
      maskedWasLocal: masked.wasLocal
    });
  }

  // job (PC dictation only): { refine, line, selection } - whether this request goes through the
  // second stage and what the editor looked like. Without one (Mobile Drop, ...) the request carries
  // no refine block at all and the backend transcribes as before.
  function requestConfigJSON(cfg, job) {
    const req = {
      baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model, apiStyle: cfg.apiStyle, prompt: cfg.prompt,
      languageCodes: cfg.languageCodes, mode: cfg.mode, customVocabulary: cfg.customVocabulary, timeout: cfg.timeout,
      // who transcribes (Gemini, or the on-device Whisper) and its model: the ones of the profile this request belongs to
      engine: cfg.engine, whisper: cfg.whisper
    };
    if (job) {
      const prepared = prepareJobForRequest(cfg, job);
      req.refine = { enabled: !!prepared.refine, model: cfg.refine.model, timeoutSec: cfg.refine.timeoutSec };
      if (prepared.refine && !prepared.omitRefineContext) {
        req.refineContext = { line: prepared.line || '', selection: prepared.selection || '' };
      }
    }
    return JSON.stringify(req);
  }

  // The one place the voice config sent to the backend is built: PC recording, retry and
  // Mobile Drop all go through it.
  function configJSON(rawConfig, opts) {
    return requestConfigJSON(resolveVoiceConfig(rawConfig, opts));
  }

  function isLocalBaseUrl(baseUrl) {
    const host = apiHost(baseUrl);
    return host === 'localhost' || host.startsWith('localhost:') || host === '127.0.0.1' || host.startsWith('127.0.0.1:') || host === '[::1]' || host.startsWith('[::1]:');
  }

  function hasCloudCredentials(cfg) {
    if (!cfg) return false;
    if (String(cfg.apiKey || '').trim().length > 0) return true;
    return isLocalBaseUrl(cfg.baseUrl);
  }

  // Shared pre-flight speech readiness check used by VoiceInput.start, VoiceInput.startMeeting, and BarVoice.start.
  // Calls backend.getSpeechStatus before opening any microphone or WASAPI device.
  async function checkSpeechPreflight(cfg, backend) {
    if (!backend || typeof backend.getSpeechStatus !== 'function') {
      return { ready: true, skipped: true, engine: (cfg && cfg.engine) || 'gemini', status: null };
    }
    const isLocal = !!(cfg && cfg.engine === 'whisper-local');
    if (!isLocal && hasCloudCredentials(cfg)) {
      return { ready: true, engine: (cfg && cfg.engine) || 'gemini', localReady: false, status: null };
    }
    let status = null;
    try {
      const raw = await backend.getSpeechStatus(requestConfigJSON(cfg || {}, null));
      status = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
    } catch (e) {
      status = null;
    }
    const localReady = !!(status && ((status.local && status.local.ready === true) || status.available === true));
    if (isLocal) {
      if (localReady) {
        return { ready: true, engine: 'whisper-local', localReady: true, status: status };
      }
      if (cfg && cfg.whisper && cfg.whisper.cloudFallback === true && hasCloudCredentials(cfg)) {
        return { ready: true, engine: 'gemini', localReady: false, status: status };
      }
      return {
        ready: false,
        kind: 'local',
        engine: 'whisper-local',
        localReady: false,
        reason: (status && status.local && status.local.reason) || '',
        reasonCode: (status && status.local && typeof status.local.reasonCode === 'string') ? status.local.reasonCode : '',
        status: status
      };
    }
    if (hasCloudCredentials(cfg)) {
      return { ready: true, engine: (cfg && cfg.engine) || 'gemini', localReady: localReady, status: status };
    }
    return {
      ready: false,
      kind: 'cloud',
      engine: (cfg && cfg.engine) || 'gemini',
      localReady: localReady,
      reason: '',
      status: status
    };
  }

  function idFromReqId(reqId) {
    if (typeof reqId !== 'string') return null;
    const idx = reqId.lastIndexOf('_');
    return idx === -1 ? null : reqId.slice(idx + 1);
  }

  function isMeetingCachePath(p) {
    if (typeof p !== 'string') return false;
    return /(?:^|[/\\])meeting-(?:seg-)?[^/\\]+\.wav$/i.test(p)
      || /(?:^|[/\\])meeting[/\\][^/\\]+_\d{3,}\.wav$/i.test(p);
  }

  // ---- i18n / toast (falls back to a built-in JA/EN table when bridge.t doesn't know the key) --

  function tr(bridge, key, params) {
    const i18n = resolveI18n();
    return i18n ? i18n.translate(key, { bridge, defaultLang: 'ja', params, fallbackTable: I18N_FALLBACK }) : key;
  }

  // What went wrong with a recording or its text. In Zen mode an ordinary message is not shown, but these are failures: the status bar is
  // called back for them (showMessage's { important: true }; chrome_overlay.js). Guidance such as "put the cursor in a note first" is not.
  const FAILURE_KEYS = ['voiceBarBusy', 'voiceMicBlocked', 'voiceMicNotFound', 'voiceMicBusy', 'voiceMicDenied', 'voiceMeetingFailed', 'voiceMeetingNoMic',
    'voiceMeetingFaultStopped', 'voiceMeetingFaultDegraded',
    'voiceTranscribeUnavailable', 'voiceTranscribeTimeout', 'voiceTranscribeFailed', 'voiceEditFailed', 'voiceRefineFailed', 'voiceCacheMissing', 'voiceKeepFailed', 'voiceDiscardFailed'];

  function toast(bridge, key, params, durationMs, extraOpts) {
    try {
      const text = tr(bridge, key, params);
      if (bridge && typeof bridge.showMessage === 'function') {
        const base = FAILURE_KEYS.indexOf(key) >= 0 ? { important: true } : {};
        const opts = extraOpts ? Object.assign(base, extraOpts) : (Object.keys(base).length ? base : undefined);
        bridge.showMessage(text, durationMs || 4000, opts);
      }
    } catch (e) { /* ignore */ }
  }

  function voiceSettingsToastOpts(bridge) {
    if (!bridge || typeof bridge.openVoiceSettings !== 'function') return undefined;
    return {
      action: {
        label: tr(bridge, 'voiceOpenSettings'),
        onClick: () => bridge.openVoiceSettings()
      }
    };
  }

  const KEY_PARAM_RE = /([?&;](?:key|api[_-]?key|apikey|access[_-]?token|token)=)[^&\s"'<>)\]]+/gi;
  const GOOGLE_KEY_RE = /AIza[0-9A-Za-z_-]{16,}/g;
  const BEARER_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
  const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{16,}/g;

  function resolveGoText() {
    if (global.GoText) return global.GoText;
    if (global.window && global.window.GoText) return global.window.GoText;
    try { return typeof require === 'function' ? require('./go_text.js') : null; } catch (e) { return null; }
  }

  function resolveLlmError() {
    if (global.LlmError) return global.LlmError;
    if (global.window && global.window.LlmError) return global.window.LlmError;
    try { return typeof require === 'function' ? require('./llm_error.js') : null; } catch (e) { return null; }
  }

  function collectVoiceErrorSecrets(rootCfg, cfg) {
    const secrets = [];
    const pushKey = (obj) => {
      if (obj && typeof obj === 'object' && typeof obj.apiKey === 'string' && obj.apiKey) {
        secrets.push(obj.apiKey);
      }
    };
    if (rootCfg && typeof rootCfg === 'object') {
      Object.keys(rootCfg).forEach((group) => {
        const entry = rootCfg[group];
        pushKey(entry);
        if (entry && typeof entry === 'object') {
          pushKey(entry.realtime);
          pushKey(entry.batch);
          pushKey(entry.refine);
        }
      });
    }
    pushKey(cfg);
    if (cfg && typeof cfg === 'object') pushKey(cfg.refine);
    return secrets;
  }

  function resolveVoiceErrorLang(rootCfg, opts) {
    if (opts && typeof opts.lang === 'string' && opts.lang) return opts.lang;
    if (rootCfg && rootCfg.general && typeof rootCfg.general.language === 'string' && rootCfg.general.language) {
      return rootCfg.general.language;
    }
    const i18n = resolveI18n();
    if (i18n && typeof i18n.getUILang === 'function') {
      return i18n.getUILang({ doc: global.document, defaultLang: 'en' });
    }
    return 'en';
  }

  function resolveVoiceErrorCode(err, opts) {
    const o = opts || {};
    const goText = o.GoText !== undefined ? o.GoText : resolveGoText();
    if (!goText || typeof goText.formatError !== 'function') return '';
    const bridge = o.bridge || null;
    const rootCfg = o.config || (bridge && typeof bridge.getConfig === 'function' ? bridge.getConfig() : null) || {};
    const trFn = typeof o.t === 'function' ? o.t : (k, p) => tr(bridge, k, p);
    try {
      const formatted = goText.formatError(err, resolveVoiceErrorLang(rootCfg, o), trFn);
      return (formatted && typeof formatted.code === 'string') ? formatted.code : '';
    } catch (e) {
      return '';
    }
  }

  // Shared voice error formatter used by note dictation, meeting recording, and bar voice (js/bar_voice.js).
  // Applies GoText.formatError, LlmError.redact (with configured API keys), and LlmError.oneLine(..., 300),
  // with inline regex redaction and single-line fallback when optional globals are absent.
  function formatVoiceError(err, opts) {
    const o = opts || {};
    const raw = (err && typeof err === 'object' && err.message != null)
      ? String(err.message)
      : String(err == null ? '' : err);
    const hasStructuredCode = !!(err && typeof err === 'object' && (err.code || (err.detail && err.detail.code)));
    if (!raw.trim() && !hasStructuredCode) return '';

    const bridge = o.bridge || null;
    const rootCfg = o.config || (bridge && typeof bridge.getConfig === 'function' ? bridge.getConfig() : null) || {};
    const trFn = typeof o.t === 'function' ? o.t : (k, p) => tr(bridge, k, p);
    const lang = resolveVoiceErrorLang(rootCfg, o);
    const limit = (typeof o.maxLen === 'number' && o.maxLen > 0) ? o.maxLen : 300;

    let msg = raw;
    const goText = o.GoText !== undefined ? o.GoText : resolveGoText();
    if (goText && typeof goText.formatError === 'function') {
      try {
        const formatted = goText.formatError(err, lang, trFn);
        if (formatted && typeof formatted.message === 'string' && formatted.message.trim()) {
          msg = formatted.message;
        }
      } catch (e) { /* ignore */ }
    }

    const secrets = collectVoiceErrorSecrets(rootCfg, o.cfg);
    const llmErr = o.LlmError !== undefined ? o.LlmError : resolveLlmError();
    if (llmErr && typeof llmErr.redact === 'function') {
      msg = llmErr.redact(msg, secrets);
    } else {
      for (let i = 0; i < secrets.length; i++) {
        if (secrets[i].length >= 6) msg = msg.split(secrets[i]).join('***');
      }
      msg = msg
        .replace(KEY_PARAM_RE, '$1***')
        .replace(GOOGLE_KEY_RE, '***')
        .replace(BEARER_RE, '$1***')
        .replace(SK_KEY_RE, '***');
    }

    if (llmErr && typeof llmErr.oneLine === 'function') {
      const out = llmErr.oneLine(msg, limit);
      if (out.length > limit) return out.slice(0, Math.max(0, limit - 1)) + '…';
      return out;
    }
    const compact = String(msg || '').replace(/\s+/g, ' ').trim();
    return compact.length > limit ? compact.slice(0, Math.max(0, limit - 1)) + '…' : compact;
  }

  function formatPreflightSetupMessage(preflight, trFn) {
    const translate = typeof trFn === 'function'
      ? (key, params) => {
        try { return trFn(key, params); } catch (e) { return key; }
      }
      : (key, params) => tr(trFn, key, params);
    const isLocal = !!(preflight && preflight.kind === 'local');
    if (isLocal) {
      const code = String(
        (preflight.reasonCode || (preflight.status && preflight.status.local && preflight.status.local.reasonCode)) || ''
      ).trim();
      const reasonCodeKeys = _platform && typeof _platform.resolvePreflightReasonCodeKeys === 'function'
        ? _platform.resolvePreflightReasonCodeKeys(global)
        : {};
      if (code && Object.prototype.hasOwnProperty.call(reasonCodeKeys, code)) {
        const reasonKey = reasonCodeKeys[code];
        const localized = translate(reasonKey);
        if (localized && localized !== reasonKey) return localized;
      }
      const rawReason = String(
        (preflight.reason || (preflight.status && preflight.status.local && preflight.status.local.reason)) || ''
      ).trim();
      if (rawReason) return rawReason;
    }
    const fallbackKey = isLocal ? 'voiceSetupLocalMissing' : 'voiceSetupCloudMissing';
    const fallback = translate(fallbackKey);
    if (fallback && fallback !== fallbackKey) return fallback;
    return tr(null, fallbackKey);
  }

  function notifySetupNeeded(bridge, preflight) {
    if (!bridge) return;
    const text = formatPreflightSetupMessage(preflight, (k, p) => tr(bridge, k, p));
    if (typeof bridge.showVoiceBanner === 'function') {
      bridge.showVoiceBanner({
        kind: 'setup',
        text: text,
        showInstallLocal: !(preflight && preflight.localReady),
        showSettings: true,
        showCheckAudio: false
      });
    } else if (typeof bridge.showMessage === 'function') {
      try {
        bridge.showMessage(text, ERROR_TOAST_MS, voiceSettingsToastOpts(bridge));
      } catch (e) { /* ignore */ }
    }
  }

  // getUserMedia failure -> the i18n key that says what to do about it.
  function micErrorKey(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'voiceMicBlocked';
    if (name === 'NotFoundError') return 'voiceMicNotFound';
    if (name === 'NotReadableError' || name === 'AbortError') return 'voiceMicBusy';
    return 'voiceMicDenied';
  }

  // ---- rescue cache map (localStorage, keyed by anchor id, survives app restart) --------------

  function loadCacheMap() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(CACHE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) { return {}; }
  }

  function saveCacheMap(map) {
    try { if (global.localStorage) global.localStorage.setItem(CACHE_KEY, JSON.stringify(map)); } catch (e) { /* ignore */ }
  }

  function normalizeCacheEntry(raw) {
    if (typeof raw === 'string') {
      return raw ? { path: raw } : null;
    }
    if (raw && typeof raw === 'object') {
      const path = typeof raw.path === 'string' ? raw.path : '';
      const partial = (typeof raw.partial === 'string' && raw.partial) ? raw.partial : '';
      const meeting = raw.meeting === true;
      if (!path && !partial && !meeting) return null;
      const entry = {};
      if (path) entry.path = path;
      if (partial) entry.partial = partial;
      if (meeting) entry.meeting = true;
      return entry;
    }
    return null;
  }

  function getCacheEntry(id) {
    if (!id) return null;
    return normalizeCacheEntry(loadCacheMap()[id]);
  }

  function setCacheEntry(id, patch) {
    if (!id || !patch || typeof patch !== 'object') return;
    const map = loadCacheMap();
    const prev = normalizeCacheEntry(map[id]) || {};
    const next = {};
    const path = (typeof patch.path === 'string' && patch.path) ? patch.path : (prev.path || '');
    const partial = (typeof patch.partial === 'string' && patch.partial) ? patch.partial : (prev.partial || '');
    const meeting = patch.meeting === true || prev.meeting === true;
    if (path) next.path = path;
    if (partial) next.partial = partial;
    if (meeting) next.meeting = true;
    if (!next.path && !next.partial && !next.meeting) return;
    if (id in map) delete map[id];
    map[id] = next;
    const keys = Object.keys(map);
    while (keys.length > MAX_CACHE_ENTRIES) {
      delete map[keys.shift()];
    }
    saveCacheMap(map);
  }

  function getCachePath(id) {
    const entry = getCacheEntry(id);
    return (entry && entry.path) || null;
  }

  function clearCacheEntry(id) {
    if (!id) return;
    const map = loadCacheMap();
    if (id in map) { delete map[id]; saveCacheMap(map); }
  }

  function readTabText(bridge, tabId) {
    if (!bridge || tabId == null) return null;
    if (typeof bridge.getTabText === 'function') {
      try {
        const text = bridge.getTabText(tabId);
        if (typeof text === 'string') return text;
      } catch (e) { /* ignore */ }
    }
    if (typeof bridge.editorForTab === 'function') {
      try {
        const ed = bridge.editorForTab(tabId);
        if (ed && typeof ed.value === 'string') return ed.value;
      } catch (e) { /* ignore */ }
    }
    if (typeof bridge.getActiveEditor === 'function') {
      try {
        const ed = bridge.getActiveEditor();
        if (ed && typeof ed.value === 'string') {
          if (typeof bridge.getTabIdForEditor !== 'function' || bridge.getTabIdForEditor(ed) === tabId) {
            return ed.value;
          }
        }
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function replaceWithPartialFallback(bridge, tabId, prevPartial, waitingAnchor, replacement, opts) {
    if (tabId == null || !bridge || typeof bridge.replaceAnchor !== 'function') return false;
    if (prevPartial) {
      const fullSpan = prevPartial + '\n\n' + waitingAnchor;
      const tabText = readTabText(bridge, tabId);
      if (tabText !== null) {
        if (tabText.indexOf(fullSpan) !== -1) {
          return bridge.replaceAnchor(tabId, fullSpan, replacement, undefined, opts);
        }
        return bridge.replaceAnchor(tabId, waitingAnchor, replacement, undefined, opts);
      }
      if (bridge.replaceAnchor(tabId, fullSpan, replacement, undefined, opts)) {
        return true;
      }
    }
    return bridge.replaceAnchor(tabId, waitingAnchor, replacement, undefined, opts);
  }

  // ---- runtime state --------------------------------------------------------------------------

  let recording = false;
  let meetingMode = false; // the recording is made by the backend (mic + PC sound), not by a MediaRecorder here
  let meetingNoMic = false; // true when meeting recording started with loopback only (no microphone)
  let meetingFaulted = false; // true when all WASAPI capture streams failed and buffered audio awaits stop/split recovery
  let stopping = false;
  let aborting = false;
  let rescuePillEl = null;
  let rescuePillHost = null;
  let rescuePillId = null;
  let rescuePillLabelEl = null;
  let rescuePillRetryBtnEl = null;
  let rescuePillA11y = null;
  // Insertion-ordered map of queued failed segments: id -> { id, tabId, rescueAnchor, message, bridge }.
  const rescueQueue = new Map();
  let mediaStreamRef = null;
  let mediaRecorder = null;
  let audioCtx = null;
  let analyser = null;
  let silenceTimer = null;
  let silenceState = null;
  let chunks = [];
  let usedMimeType = 'audio/webm';
  let currentId = null;
  let currentTabId = null;
  let currentAnchor = null;
  let indicatorEl = null;
  let indicatorTimer = null;
  let indicatorStartMs = 0;
  let indicatorHost = null; // the status-bar item (#stat-recording) that shows the recording, when the page has one
  const pending = new Map(); // id -> tabId, while a transcription request is in flight
  // id -> { tabId, timer, timedOut }: active and timed-out watchdog metadata for every pending/timed-out request (unbounded so evicting audio backups never cancels watchdogs).
  const watchdogs = new Map();
  // id -> { base64, mimeType }: bounded LRU of in-memory audio backups (capped at MAX_KEPT_AUDIO) so a request
  // that goes missing (or whose result could not be cached by the backend) can be sent again from memory.
  const audioBackups = new Map();
  // id -> { refine, line, selection }: how the dictation was started (see requestConfigJSON). It lives
  // until the note has its result or the marker is discarded, so a retry asks the backend for the same
  // thing, and a rewrite that fails or is cancelled can put the selected text back.
  const jobs = new Map();
  const MAX_KEPT_JOBS = 20;

  function isRecording() { return recording; }
  function isBusy() { return recording || starting; }

  function rememberJob(id, job) {
    jobs.set(id, job);
    while (jobs.size > MAX_KEPT_JOBS) jobs.delete(jobs.keys().next().value);
  }

  // A dictation this session has no record of (started before an app restart) follows the setting alone.
  function jobFor(id, cfg) {
    return jobs.get(id) || { refine: !!(cfg && cfg.refine && cfg.refine.enabled), line: '', selection: '' };
  }

  // The text the marker stands for when it is removed instead of answered: the selection a spoken rewrite
  // was going to replace, else nothing.
  function markerReplacement(id) {
    const job = jobs.get(id);
    if (!job) return '';
    if (typeof job.original === 'string') return job.original;
    return job.selection || '';
  }

  function prepareTrackedJob(id, cfg) {
    const job = jobFor(id, cfg);
    const prepared = prepareJobForRequest(cfg, job);
    if (jobs.has(id) && prepared !== job) {
      jobs.set(id, prepared);
    }
    return prepared;
  }

  // Takes a marker out of the note for good (nothing will answer it) and forgets the dictation.
  function removeMarker(bridge, tabId, anchor, id) {
    if (tabId != null && bridge && typeof bridge.replaceAnchor === 'function') {
      bridge.replaceAnchor(tabId, anchor, markerReplacement(id), undefined, { transient: true });
    }
    jobs.delete(id);
  }

  function clearWatchdogTimer(entry) {
    if (entry && entry.timer) { global.clearTimeout(entry.timer); entry.timer = null; }
  }

  function dropWatchdog(id) {
    clearWatchdogTimer(watchdogs.get(id));
    watchdogs.delete(id);
  }

  function dropAudioBackup(id) {
    audioBackups.delete(id);
  }

  function dropInflight(id) {
    dropWatchdog(id);
    dropAudioBackup(id);
  }

  function rememberWatchdog(id, tabId) {
    const existing = watchdogs.get(id);
    clearWatchdogTimer(existing);
    const entry = { tabId: tabId, timer: null, timedOut: false };
    watchdogs.set(id, entry);
    return entry;
  }

  function rememberAudioBackup(id, base64, mimeType) {
    if (!base64) return;
    if (audioBackups.has(id)) audioBackups.delete(id);
    audioBackups.set(id, { base64: base64, mimeType: mimeType || '' });
    while (audioBackups.size > MAX_KEPT_AUDIO) {
      const oldest = audioBackups.keys().next().value;
      audioBackups.delete(oldest);
    }
  }

  function watchdogMs(cfg, job) {
    let sec = (cfg && typeof cfg.timeout === 'number' && cfg.timeout > 0) ? cfg.timeout : DEFAULT_REQUEST_TIMEOUT_SEC;
    // on this PC the model is loaded for every recording and recognitions take turns (one at a time), so the cloud's wait is too short
    if (cfg && (cfg.engine === 'whisper-local' || String(cfg.apiStyle || '').trim().toLowerCase() === 'openai')) {
      sec = Math.max(sec, LOCAL_REQUEST_TIMEOUT_SEC);
    }
    const refineSec = (job && job.refine && cfg && cfg.refine) ? cfg.refine.timeoutSec : 0;
    return (sec + refineSec) * 1000 + TRANSCRIBE_GRACE_MS;
  }

  // The request never answered: the marker becomes the retry marker, and a late answer is still accepted (see
  // __onVoiceResult).
  function giveUpWaiting(id, toastKey) {
    const entry = watchdogs.get(id);
    if (!entry || entry.timedOut) return;
    clearWatchdogTimer(entry);
    entry.timedOut = true;
    const bridge = global.SykiBridge;
    const tabId = pending.has(id) ? pending.get(id) : entry.tabId;
    pending.delete(id);
    if (tabId != null && bridge && typeof bridge.replaceAnchor === 'function') {
      bridge.replaceAnchor(tabId, buildTranscribingAnchor(id), buildRescueAnchor(id), undefined, { transient: true });
    }
    const shown = showRescuePill(bridge, id, tabId, buildRescueAnchor(id), tr(bridge, toastKey));
    if (!shown) toast(bridge, toastKey, null, ERROR_TOAST_MS, voiceSettingsToastOpts(bridge));
  }

  function armWatchdog(id, cfg, preparedJob) {
    const entry = watchdogs.get(id);
    if (!entry) return;
    clearWatchdogTimer(entry);
    entry.timedOut = false;
    entry.timer = global.setTimeout(() => giveUpWaiting(id, 'voiceTranscribeTimeout'), watchdogMs(cfg, preparedJob || jobFor(id, cfg)));
  }

  // Sends one recording to the backend. A refused call (the bound function rejecting) is treated like silence.
  function sendForTranscription(id, audio, cfg) {
    const backend = global.backend;
    const job = prepareTrackedJob(id, cfg);
    armWatchdog(id, cfg, job);
    let result;
    try {
      result = backend.transcribeAudioAsync('voice_' + id, audio.base64, audio.mimeType, requestConfigJSON(cfg, job));
    } catch (e) {
      giveUpWaiting(id, 'voiceTranscribeUnavailable');
      return;
    }
    if (result && typeof result.catch === 'function') {
      result.catch(() => giveUpWaiting(id, 'voiceTranscribeUnavailable'));
    }
  }

  // The toolbar button mirrors the recording state through this single listener.
  let stateListener = null;
  let lastNotified = false;
  function onStateChange(fn) { stateListener = typeof fn === 'function' ? fn : null; }
  function notifyState() {
    if (recording === lastNotified) return; // report changes only
    lastNotified = recording;
    if (!stateListener) return;
    try { stateListener(recording); } catch (e) { /* a UI listener must never break recording */ }
  }

  function announceVoice(bridge, key, params) {
    const a11y = global.A11y || (global.window && global.window.A11y);
    if (a11y && typeof a11y.announce === 'function') {
      try { a11y.announce(tr(bridge, key, params), 'polite'); } catch (e) { /* ignore */ }
    }
  }

  // ---- recording indicator (lazy CSS, no emoji) ------------------------------------------------

  // The app's line icon for "stop": an outlined square, and "split": a bar + next arrow.
  const STOP_ICON_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
  const SPLIT_ICON_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" y1="5" x2="6" y2="19"/><polyline points="11 7 18 12 11 17"/></svg>';

  function ensureStyles() {
    if (global.document.getElementById('voice-input-styles')) return;
    const style = global.document.createElement('style');
    style.id = 'voice-input-styles';
    style.textContent =
      '.voice-indicator{position:fixed;left:16px;bottom:calc(var(--ov-live-bottom, var(--ov-bottom, 24px)) + 12px);z-index:var(--z-toast);display:flex;align-items:center;' +
      'gap:8px;background:var(--bg-modal);color:var(--text-main);' +
      'border:1px solid var(--border-color);border-radius:999px;padding:6px 12px;' +
      'font-size:12px;box-shadow:var(--shadow-indicator);}' +
      '.voice-dot{width:8px;height:8px;border-radius:50%;background:var(--crimson);animation:voice-pulse 1.2s infinite;}' +
      '.voice-stop,.voice-split{display:inline-flex;align-items:center;gap:5px;background:transparent;color:inherit;font:inherit;' +
      'line-height:1.5;border:1px solid var(--border-color);border-radius:999px;padding:1px 9px;cursor:pointer;}' +
      '.voice-split{padding:1px 7px;}' +
      '.voice-stop:hover{border-color:var(--crimson);background:var(--crimson-16);}' +
      '.voice-split:hover{border-color:var(--accent-color,currentColor);background:var(--veil-25,rgba(255,255,255,0.12));}' +
      '.voice-stop svg,.voice-split svg{flex:none;}' +
      '@keyframes voice-pulse{0%,100%{opacity:1;}50%{opacity:.35;}}' +
      '@media (prefers-reduced-motion:reduce){.voice-dot{animation:none;}}';
    global.document.head.appendChild(style);
  }

  // Recording is shown in the status bar, where the other running things (AI, tasks) already are: a red blinking dot, the time,
  // what is recorded (a meeting: "PC sound + mic") and "Stop" in one real button, always in view. Without that item in the page
  // (the standalone tests) the old floating pill is used.
  function recordingHost() {
    const d = global.document;
    return d && typeof d.getElementById === 'function' ? d.getElementById('stat-recording') : null;
  }

  function showFooterIndicator(host, bridge) {
    indicatorHost = host;
    const set = (sel, text) => { const el = host.querySelector && host.querySelector(sel); if (el) el.textContent = text; };
    set('.rec-label', '');
    set('.rec-mode', meetingMode ? (meetingNoMic ? (tr(bridge, 'voiceMeetingTag') + ' (' + tr(bridge, 'voiceMeetingPlaybackOnly') + ')') : tr(bridge, 'voiceMeetingTag')) : '');
    set('.rec-warn', (meetingMode && meetingNoMic) ? tr(bridge, 'voiceMeetingNoMic') : '');
    if (host.classList && typeof host.classList.toggle === 'function') {
      host.classList.toggle('is-warning', !!(meetingMode && meetingNoMic));
    }
    const stopEl = host.querySelector && host.querySelector('.rec-stop');
    if (stopEl) {
      stopEl.title = tr(bridge, 'voiceStopTitle');
      if (stopEl.setAttribute) stopEl.setAttribute('aria-label', tr(bridge, 'voiceStopLabel'));
      if (!stopEl.recStopWired && typeof stopEl.addEventListener === 'function') {
        stopEl.recStopWired = true;
        stopEl.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
        stopEl.addEventListener('click', (ev) => {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          stop();
        });
      }
    }
    const splitEl = host.querySelector && host.querySelector('.rec-split');
    if (splitEl) {
      splitEl.title = tr(bridge, 'voiceSplitTitle');
      if (splitEl.setAttribute) splitEl.setAttribute('aria-label', tr(bridge, 'voiceSplitTitle'));
      if (!splitEl.recSplitWired && typeof splitEl.addEventListener === 'function') {
        splitEl.recSplitWired = true;
        splitEl.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
        splitEl.addEventListener('click', (ev) => {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          splitAndContinue();
        });
      }
    }
    host.title = (meetingMode && meetingNoMic) ? tr(bridge, 'voiceMeetingNoMic') : tr(bridge, 'voiceStatusTitle');
    if (host.setAttribute) host.setAttribute('aria-label', tr(bridge, 'voiceRecordingLabel') + ' - ' + tr(bridge, 'voiceStopLabel'));
    if (!host.recWired) {
      host.recWired = true;
      // Keep focus (and the caret) in the note when pressing the recording pill;
      // only .rec-stop stops recording so #stat-recording is a non-clickable group container.
      host.addEventListener('mousedown', (ev) => { ev.preventDefault(); });
    }
    host.classList.remove('hidden');
    indicatorStartMs = Date.now();
    updateIndicator();
    indicatorTimer = global.setInterval(updateIndicator, 1000);
  }

  function updateIndicator() {
    if (indicatorHost) {
      const sec = Math.max(0, Math.floor((Date.now() - indicatorStartMs) / 1000));
      const timeEl = indicatorHost.querySelector && indicatorHost.querySelector('.rec-time');
      if (timeEl) timeEl.textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      return;
    }
    if (!indicatorEl) return;
    const sec = Math.max(0, Math.floor((Date.now() - indicatorStartMs) / 1000));
    const elapsedEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-elapsed');
    if (elapsedEl) elapsedEl.textContent = meetingMode ? (Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')) : (sec + 's');
  }

  function showIndicator(bridge) {
    const host = recordingHost();
    if (host) { showFooterIndicator(host, bridge); return; }
    ensureStyles();
    if (!indicatorEl) {
      indicatorEl = global.document.createElement('div');
      indicatorEl.className = 'voice-indicator';
      indicatorEl.innerHTML =
        '<span class="voice-dot"></span><span class="voice-elapsed"></span><span class="voice-mode"></span>' +
        '<button type="button" class="voice-split">' + SPLIT_ICON_SVG + '</button>' +
        '<button type="button" class="voice-stop">' + STOP_ICON_SVG + '</button>' +
        '<span class="voice-esc"></span>';
      const splitEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-split');
      if (splitEl) {
        splitEl.addEventListener('mousedown', (ev) => { ev.preventDefault(); });
        splitEl.addEventListener('click', () => { splitAndContinue(); });
      }
      const stopEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-stop');
      if (stopEl) {
        // A click must not take the focus (and with it the caret) away from the note; it ends the recording
        // exactly as pressing the shortcut again does.
        stopEl.addEventListener('mousedown', (ev) => { ev.preventDefault(); });
        stopEl.addEventListener('click', () => { stop(); });
      }
      global.document.body.appendChild(indicatorEl);
    }
    const escEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-esc');
    if (escEl) escEl.textContent = tr(bridge, 'voiceEscHint');
    const modeEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-mode');
    if (modeEl) {
      modeEl.textContent = meetingMode
        ? (meetingNoMic ? (tr(bridge, 'voiceMeetingTag') + ' — ' + tr(bridge, 'voiceMeetingNoMic')) : tr(bridge, 'voiceMeetingTag'))
        : '';
    }
    const splitEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-split');
    if (splitEl) {
      splitEl.title = tr(bridge, 'voiceSplitTitle');
      if (splitEl.setAttribute) splitEl.setAttribute('aria-label', tr(bridge, 'voiceSplitTitle'));
    }
    const stopEl = indicatorEl.querySelector && indicatorEl.querySelector('.voice-stop');
    if (stopEl) {
      stopEl.title = tr(bridge, 'voiceStopTitle');
      if (stopEl.setAttribute) stopEl.setAttribute('aria-label', tr(bridge, 'voiceStopLabel'));
    }
    indicatorStartMs = Date.now();
    updateIndicator();
    indicatorTimer = global.setInterval(updateIndicator, 1000);
    const layout = _platform && typeof _platform.getBottomLayout === 'function' ? _platform.getBottomLayout(global) : null;
    if (layout) {
      if (typeof layout.register === 'function') {
        layout.register('voice-indicator', {
          priority: 35,
          getEl: () => indicatorEl,
          isOpen: () => !!(indicatorEl && indicatorEl.parentNode)
        });
      }
      if (typeof layout.notifyOpen === 'function') layout.notifyOpen('voice-indicator');
    }
  }

  function hideIndicator() {
    if (indicatorTimer) { global.clearInterval(indicatorTimer); indicatorTimer = null; }
    if (indicatorHost) {
      const warnEl = indicatorHost.querySelector && indicatorHost.querySelector('.rec-warn');
      if (warnEl) warnEl.textContent = '';
      if (indicatorHost.classList && typeof indicatorHost.classList.remove === 'function') {
        indicatorHost.classList.remove('is-warning');
      }
      indicatorHost.classList.add('hidden');
      indicatorHost = null;
    }
    const hadFallback = !!indicatorEl;
    if (indicatorEl && indicatorEl.parentNode) indicatorEl.parentNode.removeChild(indicatorEl);
    indicatorEl = null;
    if (hadFallback) {
      const layout = _platform && typeof _platform.getBottomLayout === 'function' ? _platform.getBottomLayout(global) : null;
      if (layout && typeof layout.notifyClose === 'function') layout.notifyClose('voice-indicator');
    }
  }

  function frontRescueEntry() {
    const iter = rescueQueue.values().next();
    return iter.done ? null : iter.value;
  }

  function formatRescuePillLabel(bridge, entry, total) {
    const base = (entry && entry.message) || tr(bridge, 'voiceRescuePillTitle');
    if (total <= 1) return base;
    return tr(bridge, 'voiceRescueQueueCount', { current: 1, total: total }) + ' — ' + base;
  }

  function unmountRescuePill(restoreFocus) {
    const ctrl = rescuePillA11y;
    const pill = rescuePillEl;
    rescuePillA11y = null;
    rescuePillEl = null;
    rescuePillHost = null;
    rescuePillId = null;
    rescuePillLabelEl = null;
    rescuePillRetryBtnEl = null;
    if (pill && pill.parentNode) {
      pill.parentNode.removeChild(pill);
    }
    if (pill) {
      const layout = _platform && typeof _platform.getBottomLayout === 'function' ? _platform.getBottomLayout(global) : null;
      if (layout && typeof layout.notifyClose === 'function') layout.notifyClose('voice-rescue-pill');
    }
    if (ctrl) {
      if (restoreFocus !== false) ctrl.restoreFocus();
      ctrl.destroy();
    }
  }

  function renderRescuePillInPlace() {
    const front = frontRescueEntry();
    if (!front || !rescuePillEl) return;
    const total = rescueQueue.size;
    const activeBridge = front.bridge || global.SykiBridge;
    rescuePillId = front.id;
    if (rescuePillLabelEl) {
      rescuePillLabelEl.textContent = formatRescuePillLabel(activeBridge, front, total);
    }
    if (rescuePillRetryBtnEl) {
      rescuePillRetryBtnEl.textContent = total > 1
        ? tr(activeBridge, 'voiceRescueRetryAll', { count: total })
        : tr(activeBridge, 'voiceRescueRetry');
    }
    const layout = _platform && typeof _platform.getBottomLayout === 'function' ? _platform.getBottomLayout(global) : null;
    if (layout) {
      if (typeof layout.recalculate === 'function') layout.recalculate();
      else if (typeof layout.notifyOpen === 'function') layout.notifyOpen('voice-rescue-pill');
    }
  }

  function hideRescuePill(id) {
    if (!id) {
      rescueQueue.clear();
      unmountRescuePill(true);
      return;
    }
    if (!rescueQueue.has(id)) {
      if (rescuePillId && id !== rescuePillId) return;
      if (!rescuePillEl) return;
      if (rescueQueue.size === 0) unmountRescuePill(true);
      return;
    }
    const prevCount = rescueQueue.size;
    const removed = rescueQueue.get(id);
    rescueQueue.delete(id);
    if (rescueQueue.size === 0) {
      unmountRescuePill(true);
      return;
    }
    renderRescuePillInPlace();
    if (rescueQueue.size >= 2 && rescueQueue.size !== prevCount) {
      const front = frontRescueEntry();
      announceVoice((front && front.bridge) || (removed && removed.bridge) || global.SykiBridge, 'voiceRescueQueueAnnounce', { count: rescueQueue.size });
    }
  }

  function showRescuePill(bridge, id, tabId, rescueAnchor, message) {
    const doc = global.document;
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return false;
    if (rescuePillEl && (rescuePillHost !== doc.body || (rescuePillEl.parentNode && rescuePillEl.parentNode !== doc.body) || rescuePillEl.isConnected === false)) {
      rescueQueue.clear();
      unmountRescuePill(false);
    }
    const prevCount = rescueQueue.size;
    const existing = rescueQueue.get(id);
    rescueQueue.set(id, {
      id: id,
      tabId: tabId != null ? tabId : (existing ? existing.tabId : null),
      rescueAnchor: rescueAnchor || (existing ? existing.rescueAnchor : ''),
      message: message || (existing ? existing.message : ''),
      bridge: bridge || (existing ? existing.bridge : null)
    });

    if (rescuePillEl && rescuePillHost === doc.body) {
      renderRescuePillInPlace();
      if (rescueQueue.size >= 2 && rescueQueue.size !== prevCount) {
        announceVoice(bridge, 'voiceRescueQueueAnnounce', { count: rescueQueue.size });
      }
      return true;
    }

    const pill = doc.createElement('div');
    pill.id = 'voice-rescue-pill';
    pill.className = 'voice-rescue-pill';
    if (pill.setAttribute) {
      pill.setAttribute('role', 'region');
      pill.setAttribute('aria-label', tr(bridge, 'voiceRescuePillRegion'));
    }
    const label = doc.createElement('span');
    label.className = 'voice-rescue-pill-label';

    const actions = doc.createElement('div');
    actions.className = 'voice-rescue-pill-actions';

    const makeBtn = (cls, text, onClick) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = cls;
      btn.textContent = text;
      if (typeof btn.addEventListener === 'function') {
        btn.addEventListener('click', (ev) => {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          onClick();
        });
      }
      return btn;
    };

    const btnRetry = makeBtn('btn-recovery-primary', tr(bridge, 'voiceRescueRetry'), () => {
      if (rescueQueue.size > 1) {
        const snapshot = Array.from(rescueQueue.values());
        hideRescuePill();
        for (let i = 0; i < snapshot.length; i++) {
          const item = snapshot[i];
          handleRescueAction({ action: 'retry', id: item.id }, item.rescueAnchor, item.tabId, item.bridge || global.SykiBridge);
        }
        return;
      }
      const current = frontRescueEntry();
      if (!current) { hideRescuePill(); return; }
      hideRescuePill(current.id);
      handleRescueAction({ action: 'retry', id: current.id }, current.rescueAnchor, current.tabId, current.bridge || global.SykiBridge);
    });
    const btnKeep = makeBtn('btn-recovery-secondary', tr(bridge, 'voiceRescueKeep'), () => {
      const current = frontRescueEntry();
      if (!current) { hideRescuePill(); return; }
      hideRescuePill(current.id);
      handleRescueAction({ action: 'keep', id: current.id }, current.rescueAnchor, current.tabId, current.bridge || global.SykiBridge);
    });
    const btnDiscard = makeBtn('btn-recovery-secondary', tr(bridge, 'voiceRescueDiscard'), () => {
      const current = frontRescueEntry();
      if (!current) { hideRescuePill(); return; }
      hideRescuePill(current.id);
      handleRescueAction({ action: 'discard', id: current.id }, current.rescueAnchor, current.tabId, current.bridge || global.SykiBridge);
    });
    const btnSettings = makeBtn('btn-recovery-secondary', tr(bridge, 'voiceOpenSettings'), () => {
      const current = frontRescueEntry();
      const activeBridge = (current && current.bridge) || global.SykiBridge;
      if (activeBridge && typeof activeBridge.openVoiceSettings === 'function') activeBridge.openVoiceSettings();
    });
    const btnClose = makeBtn('btn-recovery-close', '✕', () => {
      const current = frontRescueEntry();
      hideRescuePill(current ? current.id : undefined);
    });
    if (btnClose.setAttribute) btnClose.setAttribute('aria-label', tr(bridge, 'dialogClose'));

    if (typeof actions.appendChild === 'function') {
      actions.appendChild(btnRetry);
      actions.appendChild(btnKeep);
      actions.appendChild(btnDiscard);
      actions.appendChild(btnSettings);
      actions.appendChild(btnClose);
    }
    if (typeof pill.appendChild === 'function') {
      pill.appendChild(label);
      pill.appendChild(actions);
    }
    doc.body.appendChild(pill);
    rescuePillEl = pill;
    rescuePillHost = doc.body;
    rescuePillLabelEl = label;
    rescuePillRetryBtnEl = btnRetry;
    const front = frontRescueEntry();
    rescuePillId = front ? front.id : id;
    label.textContent = formatRescuePillLabel(bridge, front, rescueQueue.size);
    btnRetry.textContent = rescueQueue.size > 1
      ? tr(bridge, 'voiceRescueRetryAll', { count: rescueQueue.size })
      : tr(bridge, 'voiceRescueRetry');

    const a11y = global.A11y || (global.window && global.window.A11y);
    if (a11y && typeof a11y.bindRecoverySurface === 'function') {
      rescuePillA11y = a11y.bindRecoverySurface(pill, {
        doc: doc,
        isOpen: () => !!(rescuePillEl && rescuePillEl.parentNode),
        onClose: () => {
          const current = frontRescueEntry();
          hideRescuePill(current ? current.id : undefined);
        }
      });
      rescuePillA11y.rememberOpener();
    }
    const layout = _platform && typeof _platform.getBottomLayout === 'function' ? _platform.getBottomLayout(global) : null;
    if (layout) {
      if (typeof layout.register === 'function') {
        layout.register('voice-rescue-pill', {
          priority: 30,
          getEl: () => rescuePillEl,
          isOpen: () => !!(rescuePillEl && rescuePillEl.parentNode)
        });
      }
      if (typeof layout.notifyOpen === 'function') layout.notifyOpen('voice-rescue-pill');
    }
    if (rescueQueue.size >= 2 && rescueQueue.size !== prevCount) {
      announceVoice(bridge, 'voiceRescueQueueAnnounce', { count: rescueQueue.size });
    }
    return true;
  }

  // ---- recording lifecycle --------------------------------------------------------------------

  function stopTracks() {
    if (mediaStreamRef) {
      try { mediaStreamRef.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
    }
    mediaStreamRef = null;
  }

  function clearSilenceDetection() {
    if (silenceTimer) { global.clearInterval(silenceTimer); silenceTimer = null; }
    try { if (audioCtx && typeof audioCtx.close === 'function') audioCtx.close(); } catch (e) { /* ignore */ }
    audioCtx = null;
    analyser = null;
    silenceState = null;
  }

  function setupSilenceDetection(stream, cfg) {
    try {
      const Ctx = global.AudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
      const source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      silenceState = createSilenceState(cfg.silence_timeout_sec);
      silenceTimer = global.setInterval(() => {
        try {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          const rms = Math.sqrt(sum / buf.length);
          if (silenceUpdate(silenceState, rms, Date.now())) stop();
        } catch (e) { /* best effort */ }
      }, SAMPLE_INTERVAL_MS);
    } catch (e) { /* silence auto-stop is best effort; manual stop / ESC still work */ }
  }

  // The rendered preview hides the editor; recording into it would insert text nobody can see.
  function editorIsVisible(bridge) {
    return !(bridge && typeof bridge.isEditorVisible === 'function' && !bridge.isEditorVisible());
  }

  let starting = false; // getUserMedia is pending (possibly on a permission prompt)

  function resolveActiveVoiceEditor(bridge) {
    if (!editorIsVisible(bridge)) {
      toast(bridge, 'voiceNeedsEditor', null, ERROR_TOAST_MS);
      return null;
    }
    let editor = bridge.getActiveEditor && bridge.getActiveEditor();
    if (!editor && global.document) {
      editor = global.document.getElementById('editor');
      if (editor && typeof editor.focus === 'function') editor.focus();
    }
    if (!editor) {
      toast(bridge, 'voiceNeedsEditor', null, ERROR_TOAST_MS);
      return null;
    }
    return editor;
  }

  // opts.raw: skip the second stage for this dictation, whatever the setting says.
  // Mic + the PC's sound, recorded and mixed by the backend (Windows). Not a MediaRecorder: a meeting runs for a long time and is
  // written to disk in pieces there; what comes back is the transcript of all of it.
  async function startMeeting(bridge) {
    starting = true;
    try {
      const editor = resolveActiveVoiceEditor(bridge);
      if (!editor) return;
      const backend = global.backend;
      const cfgBatch = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {}, { profile: 'batch', timeout: MEETING_REQUEST_TIMEOUT_SEC });
      const preflight = await checkSpeechPreflight(cfgBatch, backend);
      if (!preflight.ready) {
        notifySetupNeeded(bridge, preflight);
        return;
      }
      const id = genId();
      toast(bridge, 'voiceStarting', null, STARTING_TOAST_MS);
      let info = {};
      try {
        const res = await backend.startMeetingRecording('voice_' + id, true);
        info = typeof res === 'string' ? JSON.parse(res || '{}') : (res || {});
      } catch (e) {
        const errText = formatVoiceError(e, { bridge: bridge, cfg: cfgBatch });
        if (bridge && typeof bridge.showVoiceBanner === 'function') {
          bridge.showVoiceBanner({
            kind: 'meeting-error',
            text: tr(bridge, 'voiceMeetingFailed', { error: errText }),
            showCheckAudio: true,
            showSettings: true,
            showInstallLocal: false
          });
        } else {
          toast(bridge, 'voiceMeetingFailed', { error: errText }, ERROR_TOAST_MS);
        }
        return;
      }
      starting = false;
      if (!editorIsVisible(bridge)) { // the view changed while the devices were opening
        try { backend.abortMeetingRecording('voice_' + id); } catch (e) { /* ignore */ }
        toast(bridge, 'voiceNeedsEditor', null, ERROR_TOAST_MS);
        return;
      }
      // A meeting is not an edit of the selection: the marker goes where the selection ends, and the selected text stays.
      try { editor.setSelectionRange(editor.selectionEnd, editor.selectionEnd); } catch (e) { /* ignore */ }
      const tabId = bridge.getTabIdForEditor ? bridge.getTabIdForEditor(editor) : null;
      const anchor = buildRecordingAnchor(id);
      bridge.insertTextWithUndo(anchor, editor, { transient: true });
      rememberJob(id, { refine: false, line: '', selection: '', meeting: true });
      recording = true;
      meetingMode = true;
      meetingNoMic = !!(info && info.microphone === false);
      meetingFaulted = false;
      stopping = false;
      aborting = false;
      currentId = id;
      currentTabId = tabId;
      currentAnchor = anchor;
      showIndicator(bridge);
      notifyState();
      announceVoice(bridge, 'voiceAnnounceMeetingStart');
      try { if (typeof bridge.showMessage === 'function') bridge.showMessage('', 1); } catch (e) { /* ignore */ }
      if (meetingNoMic) {
        if (typeof bridge.showVoiceBanner === 'function') {
          const meta = cfgBatch.engine === 'whisper-local' ? tr(bridge, 'voiceEngineLocalReady') : tr(bridge, 'voiceEngineCloudReady');
          bridge.showVoiceBanner({
            kind: 'meeting-no-mic',
            text: tr(bridge, 'voiceMeetingNoMic'),
            meta: meta,
            showCheckAudio: true,
            showSettings: true,
            showInstallLocal: false
          });
        }
      } else if (typeof bridge.hideVoiceBanner === 'function') {
        bridge.hideVoiceBanner();
      }
    } finally {
      starting = false;
    }
  }

  function resetMeetingRecordingState(bridge) {
    recording = false;
    meetingMode = false;
    meetingNoMic = false;
    meetingFaulted = false;
    stopping = false;
    hideIndicator();
    if (bridge && typeof bridge.hideVoiceBanner === 'function') bridge.hideVoiceBanner('meeting-no-mic');
    notifyState();
  }

  function handoffTranscribingAnchor(bridge, id, tabId, anchorText) {
    const transcribing = buildTranscribingAnchor(id);
    if (tabId != null && bridge && typeof bridge.replaceAnchor === 'function') {
      bridge.replaceAnchor(tabId, anchorText, transcribing, undefined, { transient: true });
    }
    pending.set(id, tabId);
    return transcribing;
  }

  // The recording is over: hand it to the backend, which stops the devices, transcribes the pieces and answers through
  // __onVoiceResult like a dictation does.
  function finishMeeting() {
    const bridge = global.SykiBridge;
    const id = currentId;
    const tabId = currentTabId;
    const anchorText = currentAnchor;
    resetMeetingRecordingState(bridge);
    announceVoice(bridge, 'voiceAnnounceStop');
    if (!id) return;
    const transcribing = handoffTranscribingAnchor(bridge, id, tabId, anchorText);
    const backend = global.backend;
    const cfg = resolveVoiceConfig(bridge && bridge.getConfig ? bridge.getConfig() : {}, { profile: 'batch', timeout: MEETING_REQUEST_TIMEOUT_SEC }); // a meeting is the batch profile
    rememberWatchdog(id, tabId);
    armWatchdog(id, cfg);
    let result;
    try {
      result = backend.stopMeetingRecordingAsync('voice_' + id, requestConfigJSON(cfg, null));
    } catch (e) {
      dropInflight(id);
      pending.delete(id);
      removeMarker(bridge, tabId, transcribing, id);
      toast(bridge, 'voiceTranscribeUnavailable');
      return;
    }
    if (result && typeof result.catch === 'function') {
      result.catch(() => {
        dropInflight(id);
        pending.delete(id);
        removeMarker(bridge, tabId, transcribing, id);
        toast(bridge, 'voiceTranscribeUnavailable');
      });
    }
  }

  async function start(opts) {
    if (recording || starting) return;
    const bridge = global.SykiBridge;
    if (!bridge) return;
    // The microphone is taken by the voice button of a bar (js/bar_voice.js): one recording at a time.
    if (typeof global.__barVoiceBusy === 'function' && global.__barVoiceBusy()) {
      toast(bridge, 'voiceBarBusy', null, ERROR_TOAST_MS);
      return;
    }
    starting = true;
    try {
      const backendNow = global.backend;
      const voiceNow = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {});
      // With "record the PC's sound too" on, every recording is a meeting, and a meeting leaves the selected text alone and writes after it. But text that is
      // selected while the second stage is on is the person's way of saying "do this to that": what they say is an instruction, and the PC's sound has no
      // part in it. So a selection (and not the raw dictation, which never edits) is spoken to edit, with the microphone alone.
      const pickedEditor = bridge.getActiveEditor && bridge.getActiveEditor();
      const speaksToEdit = !!(pickedEditor && typeof pickedEditor.selectionStart === 'number' &&
        pickedEditor.selectionEnd > pickedEditor.selectionStart && voiceNow.refine.enabled && !(opts && opts.raw));
      if (backendNow && typeof backendNow.startMeetingRecording === 'function' && voiceNow.systemAudio && !speaksToEdit) {
        await startMeeting(bridge);
        return;
      }
      if (!global.navigator || !global.navigator.mediaDevices || !global.navigator.mediaDevices.getUserMedia || !global.MediaRecorder) {
        toast(bridge, 'voiceMicDenied', null, ERROR_TOAST_MS);
        return;
      }
      const editor = resolveActiveVoiceEditor(bridge);
      if (!editor) return;

      // With the second stage on, a selection is what the dictation edits (speak-to-edit), and the whole
      // of it goes to the model: refuse one that is too big before the microphone is even asked for.
      const cfgNow = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {});
      const localEngine = cfgNow.engine === 'whisper-local';
      // The second stage is a cloud model, so it does not run with the on-device engine (the text would leave the PC). A selection then
      // cannot be spoken over: the dictation would replace it with what was said. It is refused before the microphone is asked for.
      if (localEngine && cfgNow.refine.enabled && !(opts && opts.raw) && editor.selectionEnd > editor.selectionStart) {
        toast(bridge, 'voiceEditNeedsCloud', null, ERROR_TOAST_MS);
        return;
      }
      const refineOn = cfgNow.refine.enabled && !localEngine && !(opts && opts.raw);
      if (refineOn && editor.selectionEnd - editor.selectionStart > MAX_EDIT_SELECTION) {
        toast(bridge, 'voiceEditTooLong', { max: MAX_EDIT_SELECTION }, ERROR_TOAST_MS);
        return;
      }

      if (localEngine && global.backend && typeof global.backend.prefetchSpeechModel === 'function') {
        Promise.resolve(global.backend.prefetchSpeechModel()).catch(() => {});
      }

      const preflight = await checkSpeechPreflight(cfgNow, global.backend);
      if (!preflight.ready) {
        notifySetupNeeded(bridge, preflight);
        return;
      }
      if (typeof bridge.hideVoiceBanner === 'function') bridge.hideVoiceBanner('setup');
      const preferLocalMime = localEngine && preflight.localReady !== false;

      // Something must show on screen the moment the shortcut / button is used, so the user can tell
      // the press arrived even when the microphone takes a while (or a permission prompt is up).
      toast(bridge, 'voiceStarting', null, STARTING_TOAST_MS);
      const waitTimer = global.setTimeout(() => toast(bridge, 'voiceWaitingPermission', null, WAITING_TOAST_MS), PERMISSION_WAIT_MS);

      let stream;
      try {
        stream = await global.navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e) {
        global.clearTimeout(waitTimer);
        try { console.warn('[voice] getUserMedia failed', e && e.name, e && e.message); } catch (_) { /* ignore */ }
        toast(bridge, micErrorKey(e), null, ERROR_TOAST_MS);
        return;
      }
      global.clearTimeout(waitTimer);
      starting = false;

      if (!editorIsVisible(bridge)) { // the view changed while the permission prompt was open
        stopTracksOf(stream);
        toast(bridge, 'voiceNeedsEditor', null, ERROR_TOAST_MS);
        return;
      }

      // Read now, after the permission prompt: this is the text the anchor is about to replace.
      const context = editorContext(editor.value, editor.selectionStart, editor.selectionEnd);
      if (refineOn && context.selection.length > MAX_EDIT_SELECTION) {
        stopTracksOf(stream);
        toast(bridge, 'voiceEditTooLong', { max: MAX_EDIT_SELECTION }, ERROR_TOAST_MS);
        return;
      }

      const mimeType = chooseMimeType(global.MediaRecorder.isTypeSupported ? global.MediaRecorder.isTypeSupported.bind(global.MediaRecorder) : null, preferLocalMime);
      let recorder;
      try {
        recorder = mimeType ? new global.MediaRecorder(stream, { mimeType: mimeType }) : new global.MediaRecorder(stream);
      } catch (e) {
        stopTracksOf(stream);
        toast(bridge, 'voiceMicDenied', null, ERROR_TOAST_MS);
        return;
      }

      const id = genId();
      const tabId = bridge.getTabIdForEditor ? bridge.getTabIdForEditor(editor) : null;
      const anchor = buildRecordingAnchor(id);
      bridge.insertTextWithUndo(anchor, editor, { transient: true });
      const cfgForMask = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {});
      const rawSelection = refineOn ? context.selection : '';
      if (refineOn) {
        const maskedCtx = maskRefineContext(cfgForMask, context.line, rawSelection);
        if (maskedCtx.ok) {
          rememberJob(id, {
            refine: true,
            line: maskedCtx.line,
            selection: maskedCtx.selection,
            original: rawSelection,
            piiMappings: maskedCtx.piiMappings,
            omitRefineContext: false,
            contextMasked: true,
            maskedWasLocal: maskedCtx.wasLocal
          });
        } else {
          rememberJob(id, {
            refine: false,
            line: '',
            selection: '',
            original: rawSelection,
            piiMappings: null,
            omitRefineContext: true,
            contextMasked: true,
            maskedWasLocal: false
          });
        }
      } else {
        rememberJob(id, { refine: false, line: '', selection: '', original: '' });
      }

      recording = true;
      stopping = false;
      aborting = false;
      currentId = id;
      currentTabId = tabId;
      currentAnchor = anchor;
      chunks = [];
      usedMimeType = (recorder.mimeType || mimeType || 'audio/webm');
      mediaRecorder = recorder;
      mediaStreamRef = stream;

      recorder.ondataavailable = (ev) => { if (mediaRecorder === recorder && ev.data && ev.data.size > 0) chunks.push(ev.data); };
      recorder.onstop = () => { if (mediaRecorder === recorder) onRecorderStop(); };
      recorder.start();

      const cfg = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {});

      setupSilenceDetection(stream, cfg);
      showIndicator(bridge);
      notifyState();
      announceVoice(bridge, 'voiceAnnounceStart');
      // The recording indicator takes over from the "preparing" / "waiting" messages.
      try { if (typeof bridge.showMessage === 'function') bridge.showMessage('', 1); } catch (e) { /* ignore */ }
    } finally {
      starting = false;
    }
  }

  function stopTracksOf(stream) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
  }

  function splitAndContinue() {
    if (!recording || stopping || aborting) return;
    const bridge = global.SykiBridge;
    const oldId = currentId;
    const tabId = currentTabId;
    const oldAnchor = currentAnchor;
    if (!oldId || !bridge) return;

    const transcribing = buildTranscribingAnchor(oldId);
    const newId = genId();
    const newAnchor = buildRecordingAnchor(newId);

    if (meetingMode) {
      const backend = global.backend;
      if (!backend || typeof backend.splitMeetingRecordingAsync !== 'function') return;
      const drainingFault = meetingFaulted;
      if (tabId != null && typeof bridge.replaceAnchor === 'function') {
        bridge.replaceAnchor(tabId, oldAnchor, drainingFault ? transcribing : (transcribing + '\n' + newAnchor), undefined, { transient: true });
      }
      pending.set(oldId, tabId);
      const cfg = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {}, { profile: 'batch', timeout: MEETING_REQUEST_TIMEOUT_SEC });
      rememberWatchdog(oldId, tabId);
      armWatchdog(oldId, cfg);
      if (drainingFault) {
        resetMeetingRecordingState(bridge);
      } else {
        currentId = newId;
        currentAnchor = newAnchor;
        rememberJob(newId, { refine: false, line: '', selection: '', meeting: true });
        indicatorStartMs = Date.now();
        updateIndicator();
      }
      announceVoice(bridge, 'voiceAnnounceSplit');
      try {
        const res = backend.splitMeetingRecordingAsync('voice_' + oldId, requestConfigJSON(cfg, null));
        if (res && typeof res.catch === 'function') {
          res.catch(() => {
            dropInflight(oldId);
            pending.delete(oldId);
            removeMarker(bridge, tabId, transcribing, oldId);
            toast(bridge, 'voiceTranscribeUnavailable');
          });
        }
      } catch (e) {
        dropInflight(oldId);
        pending.delete(oldId);
        removeMarker(bridge, tabId, transcribing, oldId);
        toast(bridge, 'voiceTranscribeUnavailable');
      }
      return;
    }

    const stream = mediaStreamRef;
    if (!stream) return;
    const cfg = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {});
    const oldMime = usedMimeType;

    const oldRec = mediaRecorder;
    const oldChunks = chunks;
    chunks = [];

    if (tabId != null && typeof bridge.replaceAnchor === 'function') {
      bridge.replaceAnchor(tabId, oldAnchor, transcribing + '\n' + newAnchor, undefined, { transient: true });
    }

    currentId = newId;
    currentAnchor = newAnchor;
    rememberJob(newId, { refine: false, line: '', selection: '' });
    indicatorStartMs = Date.now();
    updateIndicator();
    announceVoice(bridge, 'voiceAnnounceSplit');

    const finalizeOldSegment = () => {
      pending.set(oldId, tabId);
      const backend = global.backend;
      if (!backend || typeof backend.transcribeAudioAsync !== 'function') {
        pending.delete(oldId);
        removeMarker(bridge, tabId, transcribing, oldId);
        toast(bridge, 'voiceTranscribeUnavailable');
        return;
      }
      let blob;
      try { blob = new global.Blob(oldChunks, { type: oldMime }); } catch (e) { blob = null; }
      if (!blob) {
        pending.delete(oldId);
        removeMarker(bridge, tabId, transcribing, oldId);
        toast(bridge, 'voiceTranscribeUnavailable');
        return;
      }
      const sykiBlob = global.SykiBlob || (typeof require === 'function' ? require('./blob_base64.js') : null);
      (sykiBlob && typeof sykiBlob.blobToBase64 === 'function'
        ? sykiBlob.blobToBase64(blob, global.FileReader)
        : Promise.reject(new Error('SykiBlob.blobToBase64 is unavailable'))).then((base64) => {
        rememberWatchdog(oldId, tabId);
        rememberAudioBackup(oldId, base64, oldMime);
        sendForTranscription(oldId, { base64: base64, mimeType: oldMime }, cfg);
      }).catch(() => {
        pending.delete(oldId);
        dropInflight(oldId);
        removeMarker(bridge, tabId, transcribing, oldId);
        toast(bridge, 'voiceTranscribeUnavailable');
      });
    };

    if (oldRec) {
      oldRec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) oldChunks.push(ev.data); };
      oldRec.onstop = finalizeOldSegment;
      try {
        if (oldRec.state !== 'inactive') oldRec.stop();
        else finalizeOldSegment();
      } catch (e) {
        finalizeOldSegment();
      }
    } else {
      finalizeOldSegment();
    }

    try {
      const nextRec = oldMime ? new global.MediaRecorder(stream, { mimeType: oldMime }) : new global.MediaRecorder(stream);
      mediaRecorder = nextRec;
      usedMimeType = nextRec.mimeType || oldMime || 'audio/webm';
      nextRec.ondataavailable = (ev) => { if (mediaRecorder === nextRec && ev.data && ev.data.size > 0) chunks.push(ev.data); };
      nextRec.onstop = () => { if (mediaRecorder === nextRec) onRecorderStop(); };
      nextRec.start();
    } catch (e) {
      stop();
    }
  }

  function stop() {
    if (!recording || stopping) return;
    if (meetingMode) { stopping = true; finishMeeting(); return; }
    stopping = true;
    stopTracks();
    clearSilenceDetection();
    try {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
      else onRecorderStop();
    } catch (e) {
      onRecorderStop();
    }
  }

  function abort() {
    if (!recording) return;
    if (meetingMode) {
      const bridge = global.SykiBridge;
      const id = currentId;
      const tabId = currentTabId;
      const anchorText = currentAnchor;
      try { if (global.backend && global.backend.abortMeetingRecording) global.backend.abortMeetingRecording('voice_' + id); } catch (e) { /* ignore */ }
      resetMeetingRecordingState(bridge);
      announceVoice(bridge, 'voiceAnnounceAbort');
      if (anchorText) removeMarker(bridge, tabId, anchorText, id);
      return;
    }
    aborting = true;
    const bridge = global.SykiBridge;
    const tabId = currentTabId;
    const anchorText = currentAnchor;
    stopTracks();
    clearSilenceDetection();
    const rec = mediaRecorder;
    mediaRecorder = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      try { if (rec.state !== 'inactive') rec.stop(); } catch (e) { /* ignore */ }
    }
    recording = false;
    stopping = false;
    chunks = [];
    hideIndicator();
    notifyState();
    announceVoice(bridge, 'voiceAnnounceAbort');
    // A spoken rewrite that is cancelled gives the selected text back.
    if (anchorText) removeMarker(bridge, tabId, anchorText, currentId);
  }

  function onRecorderStop() {
    recording = false;
    stopping = false;
    hideIndicator();
    notifyState();
    if (aborting) { aborting = false; return; }

    const bridge = global.SykiBridge;
    announceVoice(bridge, 'voiceAnnounceStop');
    const id = currentId;
    const tabId = currentTabId;
    const anchorText = currentAnchor;
    const mimeType = usedMimeType;
    const collected = chunks;
    chunks = [];

    if (!id) return;
    const transcribing = handoffTranscribingAnchor(bridge, id, tabId, anchorText);

    const backend = global.backend;
    if (!backend || typeof backend.transcribeAudioAsync !== 'function') {
      pending.delete(id);
      removeMarker(bridge, tabId, transcribing, id);
      toast(bridge, 'voiceTranscribeUnavailable');
      return;
    }

    let blob;
    try { blob = new global.Blob(collected, { type: mimeType }); } catch (e) { blob = null; }
    if (!blob) {
      pending.delete(id);
      removeMarker(bridge, tabId, transcribing, id);
      toast(bridge, 'voiceTranscribeUnavailable');
      return;
    }

    const cfg = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {});
    const sykiBlob = global.SykiBlob || (typeof require === 'function' ? require('./blob_base64.js') : null);
    (sykiBlob && typeof sykiBlob.blobToBase64 === 'function'
      ? sykiBlob.blobToBase64(blob, global.FileReader)
      : Promise.reject(new Error('SykiBlob.blobToBase64 is unavailable'))).then((base64) => {
      rememberWatchdog(id, tabId);
      rememberAudioBackup(id, base64, mimeType);
      sendForTranscription(id, { base64: base64, mimeType: mimeType }, cfg);
    }).catch(() => {
      // The recording could not even be read back: there is nothing to send and nothing to retry.
      pending.delete(id);
      dropInflight(id);
      removeMarker(bridge, tabId, transcribing, id);
      toast(bridge, 'voiceTranscribeUnavailable');
    });
  }

  // opts.raw: when this press starts a recording, skip the second stage for it.
  function toggle(opts) {
    if (recording) stop(); else start(opts);
  }

  function surfaceMeetingFaultInline(warnMsg) {
    if (!indicatorHost) return false;
    const isHidden = !!indicatorHost.hidden ||
      !!(indicatorHost.classList && typeof indicatorHost.classList.contains === 'function' && indicatorHost.classList.contains('hidden'));
    if (isHidden) return false;
    const warnEl = indicatorHost.querySelector && indicatorHost.querySelector('.rec-warn');
    if (!warnEl) return false;
    warnEl.textContent = warnMsg;
    if (indicatorHost.classList && typeof indicatorHost.classList.add === 'function') {
      indicatorHost.classList.add('is-warning');
    }
    indicatorHost.title = warnMsg;
    return true;
  }

  global.__onMeetingFault = function (payload) {
    if (!payload || !recording || !meetingMode) return;
    const bridge = global.SykiBridge;
    const rawDetail = String(payload.error || payload.stream || payload.hresult || '');
    const errorCode = String(payload.errorCode || '').trim();
    const faultInput = errorCode ? { code: errorCode, message: rawDetail } : rawDetail;
    const detail = formatVoiceError(faultInput, { bridge: bridge });
    const stopped = !!payload.stopped;
    const degraded = !!payload.degraded;
    if (payload.microphoneLive === false) meetingNoMic = true;

    if (stopped) {
      meetingFaulted = true;
      if (indicatorTimer) { global.clearInterval(indicatorTimer); indicatorTimer = null; }
      const warnMsg = tr(bridge, 'voiceMeetingFaultStopped', { error: detail });
      if (!surfaceMeetingFaultInline(warnMsg)) {
        toast(bridge, 'voiceMeetingFaultStopped', { error: detail }, ERROR_TOAST_MS * 2);
      }
      notifyState();
      return;
    }

    if (degraded) {
      const warnMsg = tr(bridge, 'voiceMeetingFaultDegraded', { error: detail });
      if (!surfaceMeetingFaultInline(warnMsg)) {
        toast(bridge, 'voiceMeetingFaultDegraded', { error: detail }, ERROR_TOAST_MS * 2);
      }
    }
  };

  // ---- __onVoiceResult callback + rescue click handling ----------------------------------------

  // refineErr: the reason the second stage failed ("" = it worked or was not asked for). text is then the
  // transcript as spoken. meta: optional structured metadata { noSpeech, errorCode, refineErrorCode, refineApplied } or boolean noSpeech.
  global.__onVoiceResult = function (reqId, text, err, cachePath, refineErr, meta) {
    // The answer to a bar's voice button goes into that bar's box, not into the note (js/bar_voice.js).
    if (typeof global.__barVoiceHandle === 'function' && global.__barVoiceHandle(reqId, text, err, meta)) return;
    const id = idFromReqId(reqId);
    if (!id) return;
    const bridge = global.SykiBridge;
    const m = (meta && typeof meta === 'object') ? meta : {};
    const errorCode = String(m.errorCode || '').trim();
    const refineErrorCode = String(m.refineErrorCode || '').trim();
    const entry = watchdogs.get(id);
    const audio = audioBackups.get(id);
    const tabId = pending.has(id) ? pending.get(id) : (entry ? entry.tabId : null);
    pending.delete(id);
    // After the watchdog gave up, the note holds the retry marker instead of the "transcribing" one
    const rescueAnchor = buildRescueAnchor(id);
    const waitingAnchor = (entry && entry.timedOut) ? rescueAnchor : buildTranscribingAnchor(id);
    const failedJob = jobs.get(id);
    const prevCache = getCacheEntry(id);
    const prevPartial = (prevCache && prevCache.partial) || '';
    const original = markerReplacement(id);
    const refineApplied = m.refineApplied === true;
    const refineInput = refineErrorCode ? { code: refineErrorCode, message: refineErr || '' } : refineErr;
    const formattedRefineErr = (refineErr || refineErrorCode) ? formatVoiceError(refineInput, { bridge: bridge }) : '';
    const editFailed = !!(original && (!refineApplied || formattedRefineErr));
    const trimmedText = String(text || '').trim();
    const inferredCode = (!errorCode && err) ? resolveVoiceErrorCode(err, { bridge: bridge }) : '';
    const explicitNoSpeech = meta === true || m.noSpeech === true || errorCode === 'SPEECH_NO_SPEECH' || inferredCode === 'SPEECH_NO_SPEECH';
    const isNoSpeech = !editFailed && !trimmedText && (explicitNoSpeech || (!err && !errorCode));
    const goText = resolveGoText();
    const hasCodedNoSpeech = !!(isNoSpeech && errorCode && goText && goText.CODE_KEYS && goText.CODE_KEYS[errorCode]);
    const noSpeechKey = hasCodedNoSpeech ? goText.CODE_KEYS[errorCode] : 'voiceNoSpeech';
    const errInput = errorCode ? { code: errorCode, message: err || '' } : err;
    const effectiveErr = isNoSpeech
      ? (hasCodedNoSpeech ? formatVoiceError({ code: errorCode, message: '' }, { bridge: bridge }) : tr(bridge, 'voiceNoSpeech'))
      : ((err || errorCode) ? formatVoiceError(errInput, { bridge: bridge }) : '');
    if (effectiveErr) {
      const partial = trimmedText;
      const isMeeting = !!((failedJob && failedJob.meeting) || (prevCache && prevCache.meeting) || isMeetingCachePath(cachePath));
      const hasRecovery = !!(cachePath || (prevCache && prevCache.path) || (audio && audio.base64));
      if (isMeeting && !hasRecovery) {
        replaceWithPartialFallback(
          bridge,
          tabId,
          prevPartial,
          waitingAnchor,
          partial,
          partial ? { originalText: original } : { transient: true }
        );
        jobs.delete(id);
        dropInflight(id);
        clearCacheEntry(id);
        hideRescuePill(id);
        if (isNoSpeech) {
          toast(bridge, noSpeechKey, null, ERROR_TOAST_MS * 2, voiceSettingsToastOpts(bridge));
        } else {
          toast(bridge, 'voiceTranscribeFailed', { error: effectiveErr }, ERROR_TOAST_MS * 2, voiceSettingsToastOpts(bridge));
        }
        return;
      }
      const nextAnchor = partial ? (partial + '\n\n' + rescueAnchor) : rescueAnchor;
      if (tabId != null && bridge && typeof bridge.replaceAnchor === 'function' && (waitingAnchor !== rescueAnchor || partial)) {
        if (partial) {
          replaceWithPartialFallback(
            bridge,
            tabId,
            prevPartial,
            waitingAnchor,
            nextAnchor,
            { originalText: original, transientSuffix: rescueAnchor }
          );
        } else {
          bridge.replaceAnchor(
            tabId,
            waitingAnchor,
            nextAnchor,
            undefined,
            { transient: true }
          );
        }
      }
      setCacheEntry(id, { path: cachePath, partial: partial, meeting: isMeeting });
      if (cachePath || (prevCache && prevCache.path)) {
        dropInflight(id); // the backend keeps the audio now
      } else if (entry) {
        clearWatchdogTimer(entry); // it could not: keep the copy in memory so [Retry] (再試行) still has something to send
        entry.timedOut = true;
      }
      const failMsg = isNoSpeech ? effectiveErr : tr(bridge, 'voiceTranscribeFailed', { error: effectiveErr });
      const shown = showRescuePill(bridge, id, tabId, rescueAnchor, failMsg);
      if (!shown) {
        if (isNoSpeech) {
          toast(bridge, noSpeechKey, null, isMeeting ? ERROR_TOAST_MS * 2 : undefined, voiceSettingsToastOpts(bridge));
        } else {
          toast(bridge, 'voiceTranscribeFailed', { error: effectiveErr }, isMeeting ? ERROR_TOAST_MS * 2 : undefined, voiceSettingsToastOpts(bridge));
        }
      }
    } else {
      // A plain dictation whose second stage failed keeps the transcript. A spoken rewrite has nothing
      // useful to insert then (the transcript is an instruction), so the selection is put back.
      let outputText = trimmedText;
      if (!editFailed && refineApplied && failedJob && Array.isArray(failedJob.piiMappings) && failedJob.piiMappings.length > 0) {
        const pii = resolvePiiMasker();
        if (pii && typeof pii.unmaskText === 'function') {
          try {
            outputText = pii.unmaskText(trimmedText, failedJob.piiMappings);
          } catch (_) { /* keep trimmedText if unmask fails */ }
        }
      }
      const finalText = editFailed ? original : outputText;
      if (tabId != null && bridge && typeof bridge.replaceAnchor === 'function') {
        if (editFailed) {
          bridge.replaceAnchor(tabId, waitingAnchor, finalText, undefined, { transient: true });
        } else {
          replaceWithPartialFallback(bridge, tabId, prevPartial, waitingAnchor, finalText, { originalText: original });
        }
      }
      jobs.delete(id);
      dropInflight(id);
      clearCacheEntry(id);
      hideRescuePill(id);
      if (editFailed) {
        const editErr = formattedRefineErr || formatVoiceError({ code: 'SPEECH_REFINE_FAILED', message: '' }, { bridge: bridge });
        toast(bridge, 'voiceEditFailed', { error: editErr }, ERROR_TOAST_MS);
      } else if (formattedRefineErr) {
        toast(bridge, 'voiceRefineFailed', { error: formattedRefineErr }, ERROR_TOAST_MS);
      }
    }
  };

  async function handleRescueAction(found, anchorText, tabId, bridge) {
    const id = found.id;
    if (!id) { toast(bridge, 'voiceCacheMissing'); return; }
    hideRescuePill(id);

    if (found.action === 'retry') {
      const cacheEntry = getCacheEntry(id);
      const cachePath = (cacheEntry && cacheEntry.path) || null;
      const memory = audioBackups.get(id);
      const fromMemory = !cachePath && !!(memory && memory.base64);
      if (!cachePath && !fromMemory) { toast(bridge, 'voiceCacheMissing'); return; }
      const transcribing = buildTranscribingAnchor(id);
      const ok = tabId != null && typeof bridge.replaceAnchor === 'function' && bridge.replaceAnchor(tabId, anchorText, transcribing, undefined, { transient: true });
      if (!ok) return;
      pending.set(id, tabId);
      const backend = global.backend;
      const method = fromMemory ? 'transcribeAudioAsync' : 'retryVoiceCacheAsync';
      if (!backend || typeof backend[method] !== 'function') {
        pending.delete(id);
        bridge.replaceAnchor(tabId, transcribing, buildRescueAnchor(id), undefined, { transient: true });
        toast(bridge, 'voiceTranscribeUnavailable');
        return;
      }
      const existingJob = jobs.get(id);
      const isMeetingRetry = !!((existingJob && existingJob.meeting) || (cacheEntry && cacheEntry.meeting) || isMeetingCachePath(cachePath));
      const cfg = resolveVoiceConfig(bridge.getConfig ? bridge.getConfig() : {}, isMeetingRetry ? { profile: 'batch', timeout: MEETING_REQUEST_TIMEOUT_SEC } : undefined);
      if (fromMemory) {
        rememberWatchdog(id, tabId);
        rememberAudioBackup(id, memory.base64, memory.mimeType);
        sendForTranscription(id, memory, cfg);
        return;
      }
      if (isMeetingRetry) {
        rememberJob(id, { refine: false, line: '', selection: '', meeting: true });
        rememberWatchdog(id, tabId);
        armWatchdog(id, cfg);
        let result;
        try { result = backend.retryVoiceCacheAsync('voice_' + id, cachePath, requestConfigJSON(cfg, null)); } catch (e) {
          dropInflight(id);
          pending.delete(id);
          bridge.replaceAnchor(tabId, transcribing, buildRescueAnchor(id), undefined, { transient: true });
          toast(bridge, 'voiceTranscribeUnavailable');
          return;
        }
        if (result && typeof result.catch === 'function') {
          result.catch(() => {
            dropInflight(id);
            pending.delete(id);
            bridge.replaceAnchor(tabId, transcribing, buildRescueAnchor(id), undefined, { transient: true });
            toast(bridge, 'voiceTranscribeUnavailable');
          });
        }
        return;
      }
      // The audio is in the backend's cache: only a watchdog entry is kept here
      rememberWatchdog(id, tabId);
      const retryJob = prepareTrackedJob(id, cfg);
      armWatchdog(id, cfg, retryJob);
      let result;
      try { result = backend.retryVoiceCacheAsync('voice_' + id, cachePath, requestConfigJSON(cfg, retryJob)); } catch (e) { giveUpWaiting(id, 'voiceTranscribeUnavailable'); return; }
      if (result && typeof result.catch === 'function') result.catch(() => giveUpWaiting(id, 'voiceTranscribeUnavailable'));
      return;
    }

    if (found.action === 'keep') {
      const cachePath = getCachePath(id);
      if (!cachePath) { toast(bridge, 'voiceCacheMissing'); return; }
      try {
        const noteDir = bridge.getNoteDir ? await bridge.getNoteDir() : '';
        const backend = global.backend;
        if (!backend || typeof backend.keepVoiceCache !== 'function') { toast(bridge, 'voiceKeepFailed'); return; }
        const res = await backend.keepVoiceCache(cachePath, noteDir);
        const target = (res && typeof res === 'object' && (res.relPath || res.fileUrl)) || '';
        if (!target) {
          toast(bridge, 'voiceKeepFailed');
          return;
        }
        if (tabId != null) bridge.replaceAnchor(tabId, anchorText, `[audio](${target})`, undefined, { originalText: markerReplacement(id) });
        clearCacheEntry(id);
        dropInflight(id);
        jobs.delete(id);
      } catch (e) {
        toast(bridge, 'voiceKeepFailed', { error: formatVoiceError(e, { bridge: bridge }) });
      }
      return;
    }

    if (found.action === 'discard') {
      const cachePath = getCachePath(id);
      try {
        const backend = global.backend;
        if (cachePath && backend && typeof backend.discardVoiceCache === 'function') {
          await backend.discardVoiceCache(cachePath);
        }
        removeMarker(bridge, tabId, anchorText, id);
        dropInflight(id);
        clearCacheEntry(id);
      } catch (e) {
        toast(bridge, 'voiceDiscardFailed', { error: formatVoiceError(e, { bridge: bridge }) });
      }
    }
  }

  // A "文字起こし中" marker that no request waits for (the app was closed while it was pending, so the saved note brings it
  // back for ever) is turned into the retry marker when the recording is still around, and removed when it is not. Runs on
  // an editor click; the text is only searched when the marker text is there at all.
  function sweepStaleTranscribing(editor) {
    if (editor.value.indexOf('⦅文字起こし中') === -1 && editor.value.indexOf('⦅Transcribing') === -1) return;
    const bridge = global.SykiBridge;
    if (!bridge || typeof bridge.replaceAnchor !== 'function') return;
    const tabId = bridge.getTabIdForEditor ? bridge.getTabIdForEditor(editor) : null;
    if (tabId == null) return;
    const re = /⦅(?:文字起こし中|Transcribing)\.\.\. \[id:([a-z0-9]{4})\]⦆/g;
    const stale = [];
    let m;
    while ((m = re.exec(editor.value)) !== null) {
      if (!pending.has(m[1])) stale.push({ id: m[1], text: m[0] });
    }
    let restored = 0;
    let removed = 0;
    stale.forEach((s) => {
      const memory = audioBackups.get(s.id);
      const recoverable = !!getCachePath(s.id) || !!(memory && memory.base64);
      bridge.replaceAnchor(tabId, s.text, recoverable ? buildRescueAnchor(s.id) : markerReplacement(s.id), undefined, { transient: true });
      if (!recoverable) {
        jobs.delete(s.id);
        dropWatchdog(s.id);
      }
      if (recoverable) restored++; else removed++;
    });
    if (restored) toast(bridge, 'voiceStaleRestored', null, ERROR_TOAST_MS);
    else if (removed) toast(bridge, 'voiceStaleRemoved', null, ERROR_TOAST_MS);
  }

  function handleEditorClick(editor, event) {
    if (!editor || typeof editor.value !== 'string' || typeof editor.selectionStart !== 'number') return false;
    const found = findRescueAction(editor.value, editor.selectionStart);
    if (!found) {
      sweepStaleTranscribing(editor);
      return false;
    }
    const bridge = global.SykiBridge;
    if (!bridge) return false;
    const anchorText = editor.value.slice(found.anchorStart, found.anchorEnd);
    const tabId = bridge.getTabIdForEditor ? bridge.getTabIdForEditor(editor) : null;
    handleRescueAction(found, anchorText, tabId, bridge);
    return true;
  }

  function handleKeydown(event) {
    if (!recording) return false;
    if (!event || event.isComposing || event.keyCode === 229) return false;
    if (event.key === 'Escape') {
      abort();
      return true;
    }
    return false;
  }

  global.VoiceInput = {
    toggle: toggle,
    splitAndContinue: splitAndContinue,
    abort: abort,
    isRecording: isRecording,
    isBusy: isBusy,
    onStateChange: onStateChange,
    configJSON: configJSON,
    // what the bars' voice button (js/bar_voice.js) shares with the dictation: one config, one request shape, one set of mic errors
    helpers: {
      resolveVoiceConfig: resolveVoiceConfig, requestConfigJSON: requestConfigJSON, chooseMimeType: chooseMimeType,
      micErrorKey: micErrorKey, watchdogMs: watchdogMs, RMS_THRESHOLD: RMS_THRESHOLD,
      checkSpeechPreflight: checkSpeechPreflight, hasCloudCredentials: hasCloudCredentials,
      formatPreflightSetupMessage: formatPreflightSetupMessage, formatVoiceError: formatVoiceError
    },
    handleEditorClick: handleEditorClick,
    handleKeydown: handleKeydown
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      findRescueAction: findRescueAction,
      buildRecordingAnchor: buildRecordingAnchor,
      buildTranscribingAnchor: buildTranscribingAnchor,
      buildRescueAnchor: buildRescueAnchor,
      createSilenceState: createSilenceState,
      silenceUpdate: silenceUpdate,
      chooseMimeType: chooseMimeType,
      watchdogMs: watchdogMs,
      resolveVoiceConfig: resolveVoiceConfig,
      resolveRefineConfig: resolveRefineConfig,
      editorContext: editorContext,
      MAX_EDIT_SELECTION: MAX_EDIT_SELECTION,
      requestConfigJSON: requestConfigJSON,
      configJSON: configJSON,
      checkSpeechPreflight: checkSpeechPreflight,
      formatPreflightSetupMessage: formatPreflightSetupMessage,
      formatVoiceError: formatVoiceError,
      hasCloudCredentials: hasCloudCredentials,
      onStateChange: onStateChange,
      notifyState: notifyState,
      micErrorKey: micErrorKey,
      start: start,
      idFromReqId: idFromReqId,
      isMeetingCachePath: isMeetingCachePath,
      RMS_THRESHOLD: RMS_THRESHOLD
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
