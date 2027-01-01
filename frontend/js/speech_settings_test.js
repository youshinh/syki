// Unit tests for speech_settings.js: pure helpers and the config <-> form round trip of the two profiles (realtime -rt, batch -bt).
const assert = require('assert');
const { createMockClassList, createMockDocument, createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

global.window = global;
require('./voice_profiles.js');
const S = require('./speech_settings.js');

function fakeDoc(ids) {
  const doc = createMockDocument();
  ids.forEach((id) => { doc.registerElement(id, createMockNode('div', doc)); });
  return doc;
}

const PER_PROFILE = [
  'speech-engine-choice', 'voice-gemini', 'speech-whisper', 'cfg-speech-engine', 'cfg-speech-model', 'cfg-speech-model-path',
  'cfg-speech-model-url', 'cfg-speech-model-sha'
];
const SHARED = ['speech-engine-block', 'cfg-voice-language', 'cfg-voice-prompt', 'cfg-speech-cloud-fallback', 'cfg-speech-diarize', 'cfg-speech-enhance', 'cfg-speech-timestamps'];
const FORM_IDS = SHARED.concat(...['-rt', '-bt'].map((sfx) => PER_PROFILE.map((id) => id + sfx)));

// formatSize / percent
assert.strictEqual(S.formatSize(0), '0 B');
assert.strictEqual(S.formatSize(2048), '2 KB');
assert.strictEqual(S.formatSize(8573270), '8 MB');
assert.strictEqual(S.formatSize(537819875), '513 MB');
assert.strictEqual(S.formatSize(1519521155), '1.4 GB');
{
  const prevPlatform = global.SykiPlatform;
  try {
    delete global.SykiPlatform;
    assert.strictEqual(S.formatSize(537819875), '513 MB', 'integer MB rounding preserved when window.SykiPlatform is unset');
    assert.strictEqual(S.formatSize(1519521155), '1.4 GB');
  } finally {
    global.SykiPlatform = prevPlatform;
  }
}
assert.strictEqual(S.percent(50, 200), 25);
assert.strictEqual(S.percent(300, 200), 100);
assert.strictEqual(S.percent(5, 0), 0);
assert.strictEqual(S.percent(-5, 100), 0);

// normalizers
assert.strictEqual(S.normalizeEngine('whisper-local'), 'whisper-local');
assert.strictEqual(S.normalizeEngine('anything else'), 'gemini');
assert.strictEqual(S.normalizeEngine(undefined), 'gemini');
assert.deepStrictEqual(S.normalizeWhisper(undefined), {
  model: '', modelPath: '', customUrl: '', customSha256: '', language: '', threads: 0, prompt: '', cloudFallback: false,
  diarize: false, enhance: false, timestamps: false
});
assert.strictEqual(S.normalizeWhisper({ threads: '6' }).threads, 6);
assert.strictEqual(S.normalizeWhisper({ threads: -3 }).threads, 0);
assert.strictEqual(S.normalizeWhisper({ threads: 'abc' }).threads, 0);
assert.strictEqual(S.normalizeWhisper({ cloudFallback: 1 }).cloudFallback, true);
{
  const legacyNormalized = S.normalizeWhisper({ streaming: true, model: 'small-q5_1', language: 'ja' });
  assert.strictEqual('streaming' in legacyNormalized, false, 'normalizeWhisper ignores legacy whisper.streaming');
  assert.strictEqual(legacyNormalized.model, 'small-q5_1');
  assert.strictEqual(legacyNormalized.language, 'ja');
}
assert.strictEqual(S.normalizeWhisper({ diarize: 1 }).diarize, true);
assert.strictEqual(S.normalizeWhisper({ enhance: 1 }).enhance, true);
assert.strictEqual(S.normalizeWhisper({ timestamps: 1 }).timestamps, true);
assert.strictEqual(S.normalizeWhisper({ model: 5 }).model, '');

const LEGACY_WHISPER = {
  model: 'kotoba-v2.0-q5_0', modelPath: 'C:\\m\\x.bin', customUrl: 'https://h/x.bin', customSha256: 'ab12',
  language: 'ja', threads: 6, prompt: '田中, syki::sok', cloudFallback: true,
  diarize: false, enhance: false, timestamps: false
};

// Guarded save: saving before init, after load with no doc, after init without load, or after reset must leave config.voice untouched.
{
  const initialVoice = {
    model: 'gemini-3.5-transcribe',
    realtime: { engine: 'whisper-local', model: 'rt', apiStyle: 'interactions', whisper: { model: 'small-q5_1', threads: 4 } },
    batch: { engine: 'whisper-local', model: 'bt', apiStyle: 'auto', whisper: Object.assign({}, LEGACY_WHISPER) }
  };

  // 1. Before init (doc === null, loaded === false)
  const beforeInit = { voice: JSON.parse(JSON.stringify(initialVoice)) };
  S.save(beforeInit);
  assert.deepStrictEqual(beforeInit.voice, initialVoice, 'save before init must preserve config.voice');

  // Calling load before init (doc === null) must not mark loaded
  S.load(beforeInit);
  S.save(beforeInit);
  assert.deepStrictEqual(beforeInit.voice, initialVoice, 'load without doc must not enable save');

  // 2. After init without load
  const doc = fakeDoc(FORM_IDS);
  S.init({ t: (k) => k, backend: null, doc });
  const afterInitOnly = { voice: JSON.parse(JSON.stringify(initialVoice)) };
  S.save(afterInitOnly);
  assert.deepStrictEqual(afterInitOnly.voice, initialVoice, 'save after init without load must preserve config.voice');

  // Legacy voice.engine / voice.whisper also preserved when unloaded
  const legacyBeforeLoad = { voice: { model: 'gemini-3.5-transcribe', engine: 'whisper-local', whisper: Object.assign({}, LEGACY_WHISPER) } };
  const legacySnapshot = JSON.parse(JSON.stringify(legacyBeforeLoad.voice));
  S.save(legacyBeforeLoad);
  assert.deepStrictEqual(legacyBeforeLoad.voice, legacySnapshot, 'save before load must preserve legacy voice keys');

  // 3. After load + DOM edits + reset (simulating canceled dialog reopened on another tab)
  S.load({ voice: JSON.parse(JSON.stringify(initialVoice)) });
  doc.els['cfg-speech-engine-rt'].value = 'gemini';
  doc.els['cfg-speech-engine-bt'].value = 'gemini';
  doc.els['cfg-voice-language'].value = 'fr';
  S.reset();
  const afterReset = { voice: JSON.parse(JSON.stringify(initialVoice)) };
  S.save(afterReset);
  assert.deepStrictEqual(afterReset.voice, initialVoice, 'save after reset must preserve config.voice despite stale form edits');
}

// A config saved before the profiles existed: its engine and Whisper block belong to the batch profile (the hot folder and Discord used
// them); realtime is Gemini. Load shows that, and saving writes the two profiles and drops the old keys.
{
  const doc = fakeDoc(FORM_IDS);
  S.init({ t: (k) => k, backend: null, doc });
  const config = { voice: { model: 'gemini-3.5-transcribe', engine: 'whisper-local', whisper: LEGACY_WHISPER } };
  S.load(config);
  assert.strictEqual(doc.els['cfg-speech-engine-bt'].value, 'whisper-local', 'the old engine is the batch profile\'s');
  assert.strictEqual(doc.els['cfg-speech-engine-rt'].value, 'gemini', 'voice input stays Gemini');
  assert.strictEqual(doc.els['cfg-speech-cloud-fallback'].checked, true);
  assert.strictEqual(doc.els['cfg-speech-model-path-bt'].value, 'C:\\m\\x.bin');
  assert.ok(doc.els['speech-engine-block'].classList.contains('hidden'), 'no backend: the shared block is hidden');

  const out = { voice: { model: 'gemini-3.5-transcribe', apiKey: 'keep-me', engine: 'whisper-local', whisper: LEGACY_WHISPER } };
  S.save(out);
  assert.strictEqual(out.voice.apiKey, 'keep-me', 'other voice settings are untouched');
  assert.ok(!('engine' in out.voice) && !('whisper' in out.voice), 'the profiles replace voice.engine and voice.whisper');
  assert.strictEqual(out.voice.batch.engine, 'whisper-local');
  assert.strictEqual(out.voice.realtime.engine, 'gemini');
  // The <select> was never filled (no backend), so the saved model must survive rather than become ''.
  assert.deepStrictEqual(out.voice.batch.whisper, LEGACY_WHISPER);
  // the options are shared: both profiles carry them (the realtime profile starts from the same Whisper model)
  assert.strictEqual(out.voice.realtime.whisper.threads, 6);
}

// Legacy config files that still contain whisper.streaming: true must load cleanly and save without corrupting other settings.
{
  const doc = fakeDoc(FORM_IDS);
  S.init({ t: (k) => k, backend: null, doc });
  const legacyStreamingConfig = {
    voice: {
      model: 'gemini-3.5-transcribe',
      apiKey: 'keep-key',
      realtime: {
        engine: 'whisper-local',
        model: 'rt',
        apiStyle: 'interactions',
        whisper: { model: 'small-q5_1', language: 'ja', threads: 4, streaming: true }
      },
      batch: {
        engine: 'whisper-local',
        model: 'bt',
        apiStyle: 'auto',
        whisper: { model: 'large-v3-turbo-q5_0', language: 'ja', threads: 4, streaming: true }
      }
    }
  };
  S.load(legacyStreamingConfig);
  assert.strictEqual(doc.els['cfg-speech-engine-rt'].value, 'whisper-local');
  assert.strictEqual(doc.els['cfg-voice-language'].value, 'ja');

  const saved = JSON.parse(JSON.stringify(legacyStreamingConfig));
  S.save(saved);
  assert.strictEqual(saved.voice.apiKey, 'keep-key');
  assert.strictEqual(saved.voice.realtime.engine, 'whisper-local');
  assert.strictEqual(saved.voice.realtime.whisper.model, 'small-q5_1');
  assert.strictEqual(saved.voice.realtime.whisper.threads, 4);
  assert.strictEqual('streaming' in saved.voice.realtime.whisper, false);
  assert.strictEqual('streaming' in saved.voice.batch.whisper, false);
}

// Round-trip with both profiles already written: changes in the form reach the saved voice config.
{
  const doc = fakeDoc(FORM_IDS);
  S.init({ t: (k) => k, backend: null, doc });
  const config = {
    voice: {
      model: 'old', apiStyle: 'auto',
      realtime: { engine: 'gemini', model: 'rt', apiStyle: 'interactions', whisper: { model: 'small-q5_1', threads: 2 } },
      batch: { engine: 'whisper-local', model: 'bt', apiStyle: 'auto', whisper: { model: 'large-v3-turbo-q5_0', threads: 8 } }
    }
  };
  S.load(config);
  assert.strictEqual(doc.els['cfg-speech-engine-rt'].value, 'gemini');
  assert.strictEqual(doc.els['cfg-speech-engine-bt'].value, 'whisper-local');

  // Change the form and save; distinct per-profile threads are preserved across realtime and batch.
  doc.els['cfg-speech-engine-rt'].value = 'whisper-local';
  doc.els['cfg-voice-language'].value = 'en-US, ja-JP';
  doc.els['cfg-voice-prompt'].value = 'Syki, Whisper';
  doc.els['cfg-speech-cloud-fallback'].checked = true;

  const out = JSON.parse(JSON.stringify(config));
  S.save(out);
  assert.strictEqual(out.voice.realtime.engine, 'whisper-local');
  assert.strictEqual(out.voice.batch.engine, 'whisper-local');
  assert.strictEqual(out.voice.realtime.whisper.threads, 2);
  assert.strictEqual(out.voice.batch.whisper.threads, 8);
  assert.strictEqual(out.voice.realtime.whisper.language, 'en');
  assert.strictEqual(out.voice.batch.whisper.language, 'en');
  assert.strictEqual(out.voice.realtime.whisper.prompt, 'Syki, Whisper');
  assert.strictEqual(out.voice.batch.whisper.prompt, 'Syki, Whisper');
  assert.strictEqual(out.voice.batch.whisper.cloudFallback, true);
  assert.strictEqual(out.voice.realtime.whisper.cloudFallback, true);
}

// Blank threads becomes 0 (auto); invalid becomes 0.
{
  const doc = fakeDoc(FORM_IDS);
  S.init({ t: (k) => k, backend: null, doc });
  S.load({ voice: { batch: { whisper: { threads: '' } } } });
  const out = {};
  S.save(out);
  assert.strictEqual(out.voice.realtime.whisper.threads, 0);
  assert.strictEqual(out.voice.batch.whisper.threads, 0);
}

// Empty config object is handled safely.
{
  const doc = fakeDoc(FORM_IDS);
  S.init({ t: (k) => k, backend: null, doc });
  S.load({});
  assert.strictEqual(doc.els['cfg-speech-engine-rt'].value, 'gemini');
  assert.strictEqual(doc.els['cfg-speech-engine-bt'].value, 'gemini');
  assert.strictEqual(doc.els['cfg-speech-cloud-fallback'].checked, false);
  const out = {};
  S.save(out);
  assert.strictEqual(out.voice.realtime.whisper.threads, 0);
  assert.strictEqual(out.voice.batch.whisper.threads, 0);
}


(async () => {
  // Test model select installed badge
  {
    const doc = fakeDoc(FORM_IDS);
    const sel = doc.els['cfg-speech-model-rt'];
    sel.options = [];
    sel.remove = (i) => sel.options.splice(i, 1);
    sel.appendChild = (opt) => sel.options.push(opt);

    const fakeStatus = {
      realtime: {
        defaultModel: 'm1',
        models: [
          { part: { id: 'm1', title: 'Model One', size: 1000 }, status: { installed: true, size: 1000 } },
          { part: { id: 'm2', title: 'Model Two', size: 2000 }, status: { installed: false, size: 0 } }
        ]
      }
    };
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(fakeStatus.realtime)
    };
    S.init({ t: (k) => k === 'speechInstalledBadge' ? '[ダウンロード済]' : k, backend: fakeBackend, doc });
    await S.refresh();
    assert.ok(sel.options[0].textContent.includes('[ダウンロード済]'), 'installed model should have badge');
    assert.ok(!sel.options[1].textContent.includes('[ダウンロード済]'), 'uninstalled model should not have badge');
    console.log('badge test passed');
  }

  // Test addon rows render based on checkboxes
  {
    const ADDON_IDS = [
      'speech-addon-row-diarize', 'speech-addon-status-diarize', 'btn-speech-addon-install-diarize', 'btn-speech-addon-remove-diarize', 'btn-speech-addon-cancel-diarize', 'speech-addon-progress-diarize',
      'speech-addon-row-enhance', 'speech-addon-status-enhance', 'btn-speech-addon-install-enhance', 'btn-speech-addon-remove-enhance', 'btn-speech-addon-cancel-enhance', 'speech-addon-progress-enhance',
      'speech-addon-row-vad', 'speech-addon-status-vad', 'btn-speech-addon-install-vad', 'btn-speech-addon-remove-vad', 'btn-speech-addon-cancel-vad', 'speech-addon-progress-vad'
    ];
    const allIds = FORM_IDS.concat(ADDON_IDS).concat(['speech-unsupported', 'speech-storage-dir']);
    const doc = fakeDoc(allIds);
    const fakeStatus = {
      supported: true,
      addons: [
        { part: { id: 'nemotron-3-diarization', size: 106000000 }, status: { installed: true, size: 106000000 } },
        { part: { id: 're-use', size: 38000000 }, status: { installed: false, size: 0 } },
        { part: { id: 'silero-vad', size: 1200000 }, status: { installed: true, size: 1200000 } }
      ]
    };
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(fakeStatus)
    };
    S.init({ t: (k) => k, backend: fakeBackend, doc });
    await S.refresh();

    assert.ok(doc.els['speech-addon-row-diarize'].classList.contains('hidden'), 'diarize row hidden initially');
    assert.ok(doc.els['speech-addon-row-enhance'].classList.contains('hidden'), 'enhance row hidden initially');
    assert.ok(doc.els['speech-addon-row-vad'].classList.contains('hidden'), 'vad row hidden initially');

    // Check diarize -> diarize and vad become visible
    doc.els['cfg-speech-diarize'].checked = true;
    await S.refresh();
    assert.ok(!doc.els['speech-addon-row-diarize'].classList.contains('hidden'), 'diarize row visible when checked');
    assert.ok(!doc.els['speech-addon-row-vad'].classList.contains('hidden'), 'vad row visible when diarize checked');
    assert.ok(doc.els['speech-addon-row-enhance'].classList.contains('hidden'), 'enhance still hidden');
    assert.ok(doc.els['speech-addon-status-diarize'].textContent.includes('speechInstalled'), 'diarize installed text');

    // Check enhance
    doc.els['cfg-speech-enhance'].checked = true;
    await S.refresh();
    assert.ok(!doc.els['speech-addon-row-enhance'].classList.contains('hidden'), 'enhance row visible');
    assert.ok(doc.els['speech-addon-status-enhance'].textContent.includes('speechNotInstalled'), 'enhance not installed text');
    console.log('addon render test passed');
  }

  // Install error must not be overwritten by refresh() -> render()
  {
    delete require.cache[require.resolve('./speech_settings.js')];
    const S2 = require('./speech_settings.js');
    const doc = fakeDoc(FORM_IDS.concat([
      'speech-ready-hint-rt', 'btn-speech-quick-runtime-rt', 'speech-runtime-status'
    ]));
    doc.els['speech-ready-hint-rt'].style = {};
    const listeners = {};
    doc.els['btn-speech-quick-runtime-rt'].addEventListener = (ev, fn) => { listeners[ev] = fn; };
    doc.els['cfg-speech-engine-rt'].value = 'whisper-local';
    let capturedReqId = null;
    const fakeStatus = {
      supported: true,
      realtime: {
        ready: false,
        runtimeInstalled: false,
        modelInstalled: true,
        reason: '実行ファイルがありません',
        runtime: { part: { id: 'speech-runtime-v0.10.1-darwin-arm64', size: 6087757 }, status: { installed: false, size: 0 } },
        model: { part: { id: 'haas-ja-v1.0-q8_0', size: 656381472 }, status: { installed: true, size: 656381472 } }
      },
      addons: []
    };
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(fakeStatus),
      installSpeechPartAsync: (reqId) => {
        capturedReqId = reqId;
        return Promise.resolve();
      }
    };
    S2.init({ t: (k, p) => (p && p.error ? k + ':' + p.error : k), backend: fakeBackend, doc });
    assert.strictEqual(typeof listeners.click, 'function', 'quick runtime click bound');
    listeners.click();
    assert.ok(capturedReqId, 'installSpeechPartAsync called');
    S2.onInstallEvent(capturedReqId, 'error', 0, 0, 'size mismatch');
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(doc.els['speech-ready-hint-rt'].textContent, 'speechInstallFailed:size mismatch');
    console.log('install error persistence test passed');
  }

  // Inline two-step remove confirmation, rejected removal surfacing, and structured install code localization
  {
    const I18N = loadI18n(__dirname);
    const tEn = createTranslator(I18N, 'en');

    global.window.GoText = require('./go_text.js');
    global.window.ModelLifecycle = require('./model_lifecycle.js');
    global.window.confirm = () => { throw new Error('window.confirm must not be called'); };

    delete require.cache[require.resolve('./speech_settings.js')];
    const S3 = require('./speech_settings.js');

    const findByClass = (root, cls) => (root ? (root.classList && root.classList.contains(cls) ? root : root.querySelector(`.${cls}`)) : null);

    const extraIds = [
      'btn-speech-runtime-remove', 'speech-runtime-feedback', 'speech-runtime-status', 'speech-ready-hint-rt',
      'btn-speech-quick-runtime-rt', 'speech-model-feedback-rt'
    ];
    const doc = fakeDoc(FORM_IDS.concat(extraIds));
    const els = doc.els;
    els['cfg-speech-engine-rt'].value = 'whisper-local';

    let removeCalls = 0;
    let capturedReqId = null;
    const fakeStatus = {
      supported: true,
      realtime: {
        ready: true,
        runtimeInstalled: true,
        modelInstalled: true,
        runtime: { part: { id: 'speech-runtime-win', title: 'Speech Runtime', size: 6087757 }, status: { installed: true, size: 6087757 } },
        model: { part: { id: 'm1', title: 'Model One', size: 1000 }, status: { installed: true, size: 1000 } }
      },
      addons: []
    };
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(fakeStatus),
      removeSpeechPart: () => {
        removeCalls++;
        const e = new Error('removeSpeechPart failed: locked');
        e.code = 'SPEECH_REMOVE_FAILED';
        return Promise.reject(e);
      },
      installSpeechPartAsync: (reqId) => {
        capturedReqId = reqId;
        return Promise.resolve();
      }
    };

    S3.init({ t: tEn, getLang: () => 'en', backend: fakeBackend, doc });
    await S3.refresh();

    // Clicking Remove renders inline confirmation strip without calling backend yet
    els['btn-speech-runtime-remove'].click();
    assert.strictEqual(removeCalls, 0, 'removeSpeechPart must wait for inline confirmation');
    const confirmBtn = findByClass(els['speech-runtime-feedback'], 'model-confirm-remove-btn');
    assert.ok(confirmBtn, 'inline Confirm Remove button rendered');

    // Confirming triggers removeSpeechPart; rejection surfaces localized error in feedback strip
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(removeCalls, 1, 'removeSpeechPart called once after confirm');
    const errMsg = findByClass(els['speech-runtime-feedback'], 'model-error-strip-msg');
    assert.ok(errMsg && errMsg.textContent.includes(I18N.en.errCodeSpeechRemoveFailed), 'rejected removal surfaced localized error');

    // Structured 6th arg code on onInstallEvent localizes cleanly
    els['btn-speech-quick-runtime-rt'].click();
    assert.ok(capturedReqId);
    S3.onInstallEvent(capturedReqId, 'error', 0, 0, '展開に失敗しました: tar stderr', 'SPEECH_EXTRACT_FAILED');
    await new Promise((r) => setTimeout(r, 15));
    const installErrMsg = findByClass(els['speech-runtime-feedback'], 'model-error-strip-msg');
    assert.ok(installErrMsg && installErrMsg.textContent.includes(I18N.en.errCodeSpeechExtractFailed), 'structured install error code localized');
    assert.ok(!installErrMsg.textContent.includes('tar stderr'), 'raw stderr hidden from primary message');
    console.log('speech inline remove confirmation & structured code test passed');
  }

  // English localization: reasonCode rendering, dynamic runtime size, catalog translation, fallbacks, and Batch-only runtime hints
  {
    const I18N = loadI18n(__dirname);
    const tEn = createTranslator(I18N, 'en');

    global.window.GoText = require('./go_text.js');
    global.window.ModelLifecycle = require('./model_lifecycle.js');

    function collectText(node) {
      if (!node) return '';
      return (node.textContent || '') + (node.childNodes || []).map(collectText).join(' ');
    }

    const extraIds = [
      'speech-ready-hint-rt', 'speech-ready-hint-bt',
      'btn-speech-quick-runtime-rt', 'btn-speech-quick-runtime-bt',
      'speech-model-note-rt', 'speech-model-note-bt',
      'speech-runtime-status', 'speech-runtime-feedback', 'speech-runtime-hint',
      'btn-speech-runtime-install', 'btn-speech-runtime-remove', 'btn-speech-runtime-cancel',
      'speech-runtime-progress', 'speech-model-feedback-bt'
    ];
    const doc = fakeDoc(FORM_IDS.concat(extraIds));
    const els = doc.els;

    delete require.cache[require.resolve('./speech_settings.js')];
    const S4 = require('./speech_settings.js');

    // Batch-only mode: Realtime = gemini, Batch = whisper-local
    els['cfg-speech-engine-rt'].value = 'gemini';
    els['cfg-speech-engine-bt'].value = 'whisper-local';

    let statusPayload = {
      supported: true,
      defaultModel: 'haas-ja-v1.0-q8_0',
      runtime: {
        part: {
          id: 'speech-runtime-v0.21.0-win-x64',
          title: 'speech.cpp 実行ファイル (v0.21.0 / Windows x64 AVX2/Vulkan)',
          note: 'Chibi ASR v2 対応のローカル音声認識エンジン(約21MB)',
          size: 21647148
        },
        status: { installed: false, size: 0 }
      },
      models: [
        {
          part: {
            id: 'haas-ja-v1.0-q8_0',
            title: 'Haas-ja v1.0 量子化版(q8_0・推奨)',
            note: '日本語特化の超高速・高精度ストリーミング対応ASRモデル。約626MB',
            size: 656381472
          },
          status: { installed: true, size: 656381472 }
        },
        {
          part: {
            id: 'unknown-future-model',
            title: 'Future ASR Model',
            note: 'Future model note',
            size: 1048576
          },
          status: { installed: false, size: 0 }
        }
      ],
      addons: [],
      local: {
        ready: false,
        runtimeInstalled: false,
        modelInstalled: true,
        reason: '音声認識を実行するプログラム（実行ファイル）が未ダウンロードです。',
        reasonCode: 'runtime_missing',
        modelWarning: ''
      }
    };

    let capturedReqId = null;
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(statusPayload),
      installSpeechPartAsync: (reqId) => {
        capturedReqId = reqId;
        return Promise.resolve();
      },
      removeSpeechPart: () => Promise.resolve(),
      cancelSpeechInstall: () => Promise.resolve()
    };

    S4.init({ t: tEn, getLang: () => 'en', backend: fakeBackend, doc });
    await S4.refresh();

    // 1. Catalog translation & dynamic runtime size (21,647,148 bytes -> 21 MB, not hardcoded 15 MB)
    const btSel = els['cfg-speech-model-bt'];
    assert.ok(btSel.options[0].textContent.includes(I18N.en.speechCatalogModelHaasQ8Title), 'known catalog model title translated in EN');
    assert.ok(!btSel.options[0].textContent.includes('量子化版'), 'no Japanese model title in EN');
    assert.ok(btSel.options[1].textContent.includes('Future ASR Model'), 'unknown catalog part falls back to part.title');
    assert.strictEqual(els['speech-model-note-bt'].textContent, I18N.en.speechCatalogModelHaasQ8Note, 'model note translated in EN');

    const hintBt = els['speech-ready-hint-bt'].textContent;
    assert.ok(hintBt.includes('21 MB'), 'missing runtime hint computes dynamic size 21 MB, got: ' + hintBt);
    assert.ok(!hintBt.includes('15MB') && !hintBt.includes('15 MB'), 'no hardcoded 15MB in missing runtime hint');
    assert.ok(!hintBt.includes('モデル'), 'no Japanese characters in EN missing runtime hint');
    assert.ok(!els['btn-speech-quick-runtime-bt'].classList.contains('hidden'), 'quick runtime button shown via reasonCode');

    // Unknown part.id note fallback
    btSel.value = 'unknown-future-model';
    await S4.refresh();
    assert.strictEqual(els['speech-model-note-bt'].textContent, 'Future model note', 'unknown model note falls back to part.note');
    btSel.value = 'haas-ja-v1.0-q8_0';

    // 2. Other reasonCodes localize cleanly & omitted reasonCode falls back to local.reason
    statusPayload.local = {
      ready: false, runtimeInstalled: false, modelInstalled: false,
      reason: 'カスタムモデルのダウンロードには 64 文字の 16 進数 SHA-256 ダイジェストが必要です。',
      reasonCode: 'custom_sha256_invalid', modelWarning: ''
    };
    await S4.refresh();
    assert.strictEqual(els['speech-ready-hint-bt'].textContent, I18N.en.speechReasonCustomSha256Invalid);
    assert.ok(els['btn-speech-quick-runtime-bt'].classList.contains('hidden'), 'quick runtime button hidden for SHA error');

    statusPayload.local = {
      ready: false, runtimeInstalled: false, modelInstalled: false,
      reason: 'Fallback backend reason',
      modelWarning: ''
    };
    await S4.refresh();
    assert.strictEqual(els['speech-ready-hint-bt'].textContent, 'Fallback backend reason', 'omitted reasonCode falls back to local.reason');

    // 3. describeSlotTarget translates runtime title and falls back to '?' when size is 0
    statusPayload.runtime = {
      part: { id: 'speech-runtime-v0.21.0-win-x64', title: 'speech.cpp 実行ファイル', size: 0 },
      status: { installed: true, size: 0 }
    };
    await S4.refresh();
    els['btn-speech-runtime-remove'].click();
    const confirmText = collectText(els['speech-runtime-feedback']);
    assert.ok(confirmText.includes(I18N.en.speechCatalogRuntimeSpeechTitle), 'runtime remove confirm uses translated catalog title');
    assert.ok(confirmText.includes('?'), 'zero-size runtime falls back to ? instead of ~15 MB');
    assert.ok(!confirmText.includes('15 MB'), 'runtime remove confirm never shows ~15 MB fallback');

    // 4. Batch-only mode: runtime cancellation and error hints surface in #speech-runtime-hint (not hidden #speech-ready-hint-rt)
    assert.ok(els['speech-whisper-rt'].classList.contains('hidden'), 'realtime whisper panel hidden in Batch-only mode');
    assert.ok(!els['speech-engine-block'].classList.contains('hidden'), 'shared engine block visible in Batch-only mode');

    els['btn-speech-runtime-install'].click();
    assert.ok(capturedReqId, 'runtime install started');
    S4.onInstallEvent(capturedReqId, 'canceled', 0, 0, '');
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(els['speech-runtime-hint'].textContent, I18N.en.speechCanceled, 'runtime cancel hint surfaces in #speech-runtime-hint');
    assert.strictEqual(els['speech-ready-hint-rt'].textContent, '', 'hidden realtime hint stays untouched');

    capturedReqId = null;
    els['btn-speech-runtime-install'].click();
    assert.ok(capturedReqId, 'runtime install retried');
    S4.onInstallEvent(capturedReqId, 'error', 0, 0, 'network failed', 'SPEECH_DOWNLOAD_FAILED');
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      collectText(els['speech-runtime-feedback']).includes(I18N.en.errCodeSpeechDownloadFailed),
      'runtime error surfaces in #speech-runtime-feedback'
    );
    assert.strictEqual(els['speech-runtime-hint'].textContent, '', '#speech-runtime-hint stays free of duplicate runtime error');
    assert.strictEqual(els['speech-ready-hint-rt'].textContent, '', 'hidden realtime hint stays untouched on runtime error');

    // 5. Minimal DOM fixture without #speech-runtime-hint falls back to active local profile hint (#speech-ready-hint-bt)
    delete els['speech-runtime-hint'];
    capturedReqId = null;
    els['btn-speech-runtime-install'].click();
    S4.onInstallEvent(capturedReqId, 'canceled', 0, 0, '');
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(
      els['speech-ready-hint-bt'].textContent,
      I18N.en.speechCanceled,
      'missing #speech-runtime-hint falls back to active local profile hint (-bt)'
    );

    console.log('speech EN localization, dynamic size, catalog & batch-only runtime hint tests passed');
  }

  // Live-region no-op write guard: unchanged textContent must not trigger redundant DOM writes
  {
    delete require.cache[require.resolve('./speech_settings.js')];
    const S5 = require('./speech_settings.js');

    function trackedEl() {
      let _text = '';
      let writeCount = 0;
      const el = {
        value: '',
        checked: false,
        options: [],
        style: {},
        classList: createMockClassList(),
        addEventListener() {},
        appendChild(child) { el.options.push(child); },
        remove(idx) { el.options.splice(idx, 1); },
        get textContent() { return _text; },
        set textContent(v) {
          writeCount++;
          _text = v;
        },
        getTextWriteCount: () => writeCount,
        resetTextWriteCount: () => { writeCount = 0; }
      };
      return el;
    }

    const extraIds = [
      'speech-storage-dir', 'speech-unsupported',
      'speech-runtime-status', 'speech-runtime-progress', 'speech-runtime-hint',
      'speech-model-status-rt', 'speech-model-note-rt', 'speech-ready-hint-rt',
      'btn-speech-quick-runtime-rt', 'speech-model-progress-rt',
      'speech-addon-row-diarize', 'speech-addon-status-diarize', 'speech-addon-progress-diarize'
    ];
    const els = {};
    FORM_IDS.concat(extraIds).forEach((id) => { els[id] = trackedEl(); });
    const doc = {
      els,
      getElementById: (id) => els[id] || null,
      createElement: () => trackedEl()
    };

    els['cfg-speech-engine-rt'].value = 'whisper-local';
    els['cfg-speech-diarize'].checked = true;

    const statusPayload = {
      supported: true,
      storageDir: 'C:\\syki\\speech',
      defaultModel: 'm1',
      runtime: { part: { id: 'rt', title: 'Runtime', size: 1000 }, status: { installed: true, size: 1000 } },
      models: [{ part: { id: 'm1', title: 'Model 1', note: 'Fast', size: 2000 }, status: { installed: true, size: 2000 } }],
      addons: [{ part: { id: 'nemotron-3-diarization', size: 3000 }, status: { installed: false, size: 0 } }],
      local: { ready: true, runtimeInstalled: true, modelInstalled: true }
    };
    let capturedReqId = null;
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(statusPayload),
      installSpeechPartAsync: (reqId) => {
        capturedReqId = reqId;
        return Promise.resolve();
      }
    };

    S5.init({
      t: (k, p) => (p && p.done !== undefined ? `${k}:${p.done}/${p.total}` : k),
      backend: fakeBackend,
      doc
    });
    await S5.refresh();

    // Reset write counters after initial render, then refresh again with identical status
    const watched = [
      'speech-storage-dir',
      'speech-runtime-status',
      'speech-model-status-rt',
      'speech-model-note-rt',
      'speech-ready-hint-rt',
      'speech-addon-status-diarize'
    ];
    watched.forEach((id) => els[id].resetTextWriteCount());
    await S5.refresh();
    for (const id of watched) {
      assert.strictEqual(els[id].getTextWriteCount(), 0, `#${id} must skip redundant textContent write on identical refresh`);
    }

    // Repeated identical onInstallEvent progress ticks skip redundant setText writes, while changed ticks write once
    const diarizeListeners = {};
    els['btn-speech-addon-install-diarize'] = trackedEl();
    els['btn-speech-addon-install-diarize'].addEventListener = (ev, fn) => { diarizeListeners[ev] = fn; };
    delete require.cache[require.resolve('./speech_settings.js')];
    const S6 = require('./speech_settings.js');
    S6.init({
      t: (k, p) => (p && p.done !== undefined ? `${k}:${p.done}/${p.total}` : k),
      backend: fakeBackend,
      doc
    });
    await S6.refresh();
    diarizeListeners.click();
    assert.ok(capturedReqId, 'addon install started');
    els['speech-addon-status-diarize'].resetTextWriteCount();
    S6.onInstallEvent(capturedReqId, 'progress', 1024, 4096);
    assert.strictEqual(els['speech-addon-status-diarize'].getTextWriteCount(), 1, 'new progress text writes once');
    S6.onInstallEvent(capturedReqId, 'progress', 1024, 4096);
    assert.strictEqual(els['speech-addon-status-diarize'].getTextWriteCount(), 1, 'identical progress text skips redundant write');
    S6.onInstallEvent(capturedReqId, 'progress', 2048, 4096);
    assert.strictEqual(els['speech-addon-status-diarize'].getTextWriteCount(), 2, 'updated progress text writes again');

    console.log('speech live-region no-op write guard test passed');
  }

  // Accessibility: speech ModelLifecycle & fallback confirmation focus restoration, Escape dismissal, and Retry focus
  {
    const announcements = [];
    const prevA11y = global.window.A11y;
    const prevML = global.window.ModelLifecycle;
    global.window.A11y = {
      announce(msg, politeness) { announcements.push({ msg, politeness }); return msg; }
    };

    const focusableEl = (tag, docRef) => createMockNode(tag, docRef);
    const findClass = (root, cls) => (root ? (root.classList && root.classList.contains(cls) ? root : root.querySelector(`.${cls}`)) : null);

    const extraIds = [
      'speech-runtime-status', 'speech-runtime-feedback', 'speech-runtime-hint',
      'btn-speech-runtime-install', 'btn-speech-runtime-remove', 'btn-speech-runtime-cancel',
      'speech-runtime-progress'
    ];

    for (const withModelLifecycle of [true, false]) {
      global.window.ModelLifecycle = withModelLifecycle ? require('./model_lifecycle.js') : undefined;
      const doc = { body: null, activeElement: null };
      doc.body = focusableEl('body', doc);
      doc.activeElement = doc.body;
      const els = {};
      FORM_IDS.concat(extraIds).forEach((id) => { els[id] = focusableEl('div', doc); els[id].id = id; });
      doc.getElementById = (id) => els[id] || null;
      doc.createElement = (tag) => focusableEl(tag, doc);

      let runtimeInstalled = true;
      const fakeBackend = {
        getSpeechStatus: () => Promise.resolve(JSON.stringify({
          supported: true,
          defaultModel: 'base',
          runtime: {
            part: { id: 'speech-runtime', title: 'speech.cpp', size: 28 * 1024 * 1024 },
            status: { installed: runtimeInstalled, size: runtimeInstalled ? 28 * 1024 * 1024 : 0 }
          },
          models: [{ part: { id: 'base', title: 'Base', size: 100 }, status: { installed: false, size: 0 } }],
          addons: [],
          local: { ready: false, runtimeInstalled, modelInstalled: false }
        })),
        removeSpeechPart: () => {
          runtimeInstalled = false;
          return Promise.resolve('');
        },
        installSpeechPartAsync: () => Promise.resolve()
      };

      delete require.cache[require.resolve('./speech_settings.js')];
      const S7 = require('./speech_settings.js');
      S7.init({ t: (k) => k, backend: fakeBackend, doc });
      await S7.refresh();

      // Open remove confirm -> group + aria-labelledby + focus on cancelBtn
      els['btn-speech-runtime-remove'].focus();
      S7.removePart('runtime');
      const fb = els['speech-runtime-feedback'];
      const strip = findClass(fb, 'model-remove-confirm-strip');
      const promptEl = findClass(fb, 'model-remove-confirm-msg');
      const cancelBtn = findClass(fb, 'model-confirm-cancel-btn');
      assert.strictEqual(strip.getAttribute('role'), 'group', `withML=${withModelLifecycle}: role=group`);
      assert.ok(promptEl && promptEl.id, `withML=${withModelLifecycle}: prompt id`);
      assert.strictEqual(strip.getAttribute('aria-labelledby'), promptEl.id, `withML=${withModelLifecycle}: aria-labelledby`);
      assert.strictEqual(doc.activeElement, cancelBtn, `withML=${withModelLifecycle}: focus moves to cancelBtn`);

      // Escape restores focus to remove button
      const escEv = strip.dispatch('keydown', { key: 'Escape' });
      assert.strictEqual(escEv.defaultPrevented, true);
      assert.strictEqual(escEv.propagationStopped, true);
      assert.strictEqual(doc.activeElement, els['btn-speech-runtime-remove'], `withML=${withModelLifecycle}: Escape restores focus`);

      // Confirm remove -> after async refresh hides removeBtn & shows installBtn, focus lands on installBtn
      els['btn-speech-runtime-remove'].focus();
      S7.removePart('runtime');
      const confirmBtn = findClass(fb, 'model-confirm-remove-btn');
      confirmBtn.focus();
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(doc.activeElement, els['btn-speech-runtime-install'], `withML=${withModelLifecycle}: Confirm moves focus to installBtn`);
    }

    global.window.A11y = prevA11y;
    global.window.ModelLifecycle = prevML;
    assert.ok(announcements.length >= 2, 'speech confirm prompts announced politely');
    console.log('speech focus & ARIA accessibility test passed');
  }

  // Single-flight speech install guard: active slot disables other install buttons and blocks concurrent starts
  {
    delete require.cache[require.resolve('./speech_settings.js')];
    const S8 = require('./speech_settings.js');
    const doc = fakeDoc(FORM_IDS.concat([
      'speech-storage-dir', 'speech-unsupported',
      'speech-runtime-status', 'speech-runtime-progress', 'speech-runtime-hint',
      'btn-speech-runtime-install', 'btn-speech-runtime-cancel', 'btn-speech-runtime-remove',
      'speech-model-status-rt', 'speech-model-note-rt', 'speech-ready-hint-rt', 'speech-model-progress-rt',
      'btn-speech-model-install-rt', 'btn-speech-model-cancel-rt', 'btn-speech-model-remove-rt', 'btn-speech-quick-runtime-rt',
      'speech-model-status-bt', 'speech-model-note-bt', 'speech-ready-hint-bt', 'speech-model-progress-bt',
      'btn-speech-model-install-bt', 'btn-speech-model-cancel-bt', 'btn-speech-model-remove-bt', 'btn-speech-quick-runtime-bt',
      'speech-addon-row-diarize', 'speech-addon-status-diarize', 'speech-addon-progress-diarize',
      'btn-speech-addon-install-diarize', 'btn-speech-addon-cancel-diarize', 'btn-speech-addon-remove-diarize'
    ]));
    const { els } = doc;
    els['cfg-speech-engine-rt'].value = 'whisper-local';
    els['cfg-speech-engine-bt'].value = 'whisper-local';
    els['cfg-speech-diarize'].checked = true;

    const statusPayload = {
      supported: true,
      storageDir: 'C:\\syki\\speech',
      defaultModel: 'm1',
      runtime: { part: { id: 'rt', title: 'Runtime', size: 1000 }, status: { installed: false, size: 0 } },
      models: [{ part: { id: 'm1', title: 'Model 1', note: 'Fast', size: 2000 }, status: { installed: false, size: 0 } }],
      addons: [{ part: { id: 'nemotron-3-diarization', size: 3000 }, status: { installed: false, size: 0 } }],
      local: { ready: false, runtimeInstalled: false, modelInstalled: false, reasonCode: 'runtime_missing' }
    };

    const started = [];
    const canceled = [];
    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(statusPayload),
      installSpeechPartAsync: (reqId, part) => {
        started.push({ reqId, part });
        return Promise.resolve();
      },
      cancelSpeechInstall: (reqId) => {
        canceled.push(reqId);
        return Promise.resolve();
      },
      removeSpeechPart: () => Promise.resolve()
    };

    S8.init({ t: (k) => k, backend: fakeBackend, doc });
    await S8.refresh();

    // Initially all install actions are enabled
    assert.strictEqual(els['btn-speech-runtime-install'].disabled, false);
    assert.strictEqual(els['btn-speech-model-install-rt'].disabled, false);
    assert.strictEqual(els['btn-speech-model-install-bt'].disabled, false);
    assert.strictEqual(els['btn-speech-addon-install-diarize'].disabled, false);
    assert.strictEqual(els['btn-speech-quick-runtime-rt'].disabled, false);

    // Start realtime model install -> other install buttons become disabled
    els['btn-speech-model-install-rt'].click();
    assert.strictEqual(started.length, 1);
    assert.strictEqual(started[0].part, 'model');
    assert.strictEqual(els['btn-speech-runtime-install'].disabled, true, 'runtime install button disabled while model installs');
    assert.strictEqual(els['btn-speech-model-install-bt'].disabled, true, 'batch model install button disabled while realtime model installs');
    assert.strictEqual(els['btn-speech-addon-install-diarize'].disabled, true, 'addon install button disabled while model installs');
    assert.strictEqual(els['btn-speech-quick-runtime-rt'].disabled, true, 'quick runtime button disabled while model installs');

    // Clicking other install buttons programmatically while active must not invoke backend again
    els['btn-speech-runtime-install'].click();
    els['btn-speech-model-install-bt'].click();
    els['btn-speech-addon-install-diarize'].click();
    assert.strictEqual(started.length, 1, 'concurrent speech install clicks must be ignored while active');

    // Cancel sends the exact active reqId
    els['btn-speech-model-cancel-rt'].click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepStrictEqual(canceled, [started[0].reqId], 'cancel passes active reqId');

    // Canceled event re-enables other install buttons and allows starting a new install
    S8.onInstallEvent(started[0].reqId, 'canceled', 0, 2000, '');
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(els['btn-speech-runtime-install'].disabled, false, 'runtime install re-enabled after cancel');
    assert.strictEqual(els['btn-speech-model-install-bt'].disabled, false, 'batch model install re-enabled after cancel');
    assert.strictEqual(els['btn-speech-addon-install-diarize'].disabled, false, 'addon install re-enabled after cancel');
    assert.strictEqual(els['btn-speech-quick-runtime-rt'].disabled, false, 'quick runtime button re-enabled after cancel');

    els['btn-speech-runtime-install'].click();
    assert.strictEqual(started.length, 2, 'new install starts cleanly after previous install canceled');
    assert.strictEqual(started[1].part, 'runtime');
    console.log('speech single-flight install & reqId cancel test passed');
  }

  // Haas-ja-v1.5 backend-only whisper fields, distinct threads, and per-profile credentials survive save.
  {
    const doc = fakeDoc(FORM_IDS);
    S.init({ t: (k) => k, backend: null, doc });
    const richVoice = {
      voice: {
        model: 'gemini-transcribe-1',
        apiStyle: 'auto',
        realtime: {
          engine: 'whisper-local',
          model: 'gemini-rt',
          apiStyle: 'interactions',
          baseUrl: 'https://rt.example.com',
          apiKey: 'sk-rt-secret',
          whisper: {
            model: 'haas-ja-v1.5-q8_0',
            threads: 2,
            transcriptMode: 'intended',
            focusVoicePath: 'C:\\voice\\rt-focus.wav',
            binaryPath: 'C:\\bin\\speech.exe'
          }
        },
        batch: {
          engine: 'whisper-local',
          model: 'gemini-bt',
          apiStyle: 'auto',
          baseUrl: 'https://bt.example.com',
          apiKey: 'sk-bt-secret',
          whisper: {
            model: 'haas-ja-v1.5-q5_k',
            threads: 8,
            transcriptMode: 'verbatim',
            focusVoicePath: 'C:\\voice\\bt-focus.wav'
          }
        }
      }
    };
    S.load(richVoice);
    doc.els['cfg-speech-diarize'].checked = true;
    const saved = JSON.parse(JSON.stringify(richVoice));
    S.save(saved);
    assert.strictEqual(saved.voice.realtime.apiKey, 'sk-rt-secret', 'realtime apiKey preserved');
    assert.strictEqual(saved.voice.realtime.baseUrl, 'https://rt.example.com', 'realtime baseUrl preserved');
    assert.strictEqual(saved.voice.realtime.whisper.threads, 2, 'realtime threads preserved');
    assert.strictEqual(saved.voice.realtime.whisper.transcriptMode, 'intended', 'realtime transcriptMode preserved');
    assert.strictEqual(saved.voice.realtime.whisper.focusVoicePath, 'C:\\voice\\rt-focus.wav', 'realtime focusVoicePath preserved');
    assert.strictEqual(saved.voice.realtime.whisper.binaryPath, 'C:\\bin\\speech.exe', 'realtime binaryPath preserved');
    assert.strictEqual(saved.voice.batch.apiKey, 'sk-bt-secret', 'batch apiKey preserved');
    assert.strictEqual(saved.voice.batch.baseUrl, 'https://bt.example.com', 'batch baseUrl preserved');
    assert.strictEqual(saved.voice.batch.whisper.threads, 8, 'batch threads preserved');
    assert.strictEqual(saved.voice.batch.whisper.transcriptMode, 'verbatim', 'batch transcriptMode preserved');
    assert.strictEqual(saved.voice.batch.whisper.focusVoicePath, 'C:\\voice\\bt-focus.wav', 'batch focusVoicePath preserved');
    assert.strictEqual(saved.voice.batch.whisper.diarize, true, 'UI edit still applied');
  }

  // English speech catalog localizes v0.21.0 runtime, Chibi ASR v2, and Haas-ja-v1.5 without Japanese fallback.
  {
    const I18N = loadI18n();
    const tEn = createTranslator(I18N, 'en');
    delete require.cache[require.resolve('./speech_settings.js')];
    const SChibi = require('./speech_settings.js');
    const doc = fakeDoc(FORM_IDS.concat([
      'speech-runtime-status', 'speech-runtime-note', 'speech-model-note-rt', 'speech-model-note-bt'
    ]));
    ['-rt', '-bt'].forEach((sfx) => {
      const sel = doc.els['cfg-speech-model' + sfx];
      sel.options = [];
      sel.remove = (i) => sel.options.splice(i, 1);
      sel.appendChild = (opt) => sel.options.push(opt);
    });
    doc.els['cfg-speech-engine-rt'].value = 'whisper-local';
    doc.els['cfg-speech-engine-bt'].value = 'whisper-local';
    const v15Status = {
      supported: true,
      defaultModel: 'chibi-asr-v2-q8_0',
      runtime: {
        part: {
          id: 'speech-runtime-v0.21.0-win-x64',
          title: 'speech.cpp 実行ファイル (v0.21.0 / Windows x64 AVX2/Vulkan)',
          note: '軽量・高速なローカル音声認識エンジン(Chibi ASR v2対応、約21MB)',
          size: 21647148
        },
        status: { installed: true, size: 21647148 }
      },
      models: [
        { part: { id: 'chibi-asr-v2-q8_0', title: 'Chibi ASR v2 Q8_0', note: 'Japanese', size: 28837984 }, status: { installed: false, size: 0 } },
        { part: { id: 'haas-ja-v1.5-q8_0', title: 'Haas-ja v1.5 量子化版(q8_0・推奨)', note: '日本語', size: 683840800 }, status: { installed: false, size: 0 } },
        { part: { id: 'haas-ja-v1.5-q5_k', title: 'Haas-ja v1.5 バランス版(q5_k)', note: '日本語', size: 455480608 }, status: { installed: false, size: 0 } },
        { part: { id: 'haas-ja-v1.5-q4_k', title: 'Haas-ja v1.5 超軽量版(q4_k)', note: '日本語', size: 379360544 }, status: { installed: false, size: 0 } }
      ],
      addons: []
    };
    const fakeBackend = { getSpeechStatus: () => JSON.stringify(v15Status) };
    SChibi.init({ t: tEn, getLang: () => 'en', backend: fakeBackend, doc });
    await SChibi.refresh();

    const rtSel = doc.els['cfg-speech-model-rt'];
    const jpRe = /[\u3040-\u30ff\u4e00-\u9fff]/;
    const rtTitle = SChibi.catalogTitle(v15Status.runtime.part);
    const rtNote = SChibi.catalogNote(v15Status.runtime.part);
    assert.strictEqual(rtTitle, I18N.en.speechCatalogRuntimeSpeechTitle, 'v0.21.0 runtime title localized in EN');
    assert.strictEqual(rtNote, I18N.en.speechCatalogRuntimeSpeechNote, 'v0.21.0 runtime note localized in EN');
    assert.ok(!jpRe.test(rtTitle) && !jpRe.test(rtNote), 'v0.21.0 runtime title/note have no Japanese fallback in EN');
    assert.ok(rtSel.options[0].textContent.includes(I18N.en.speechCatalogModelChibiAsrV2Q8Title), 'Chibi ASR v2 title localized in EN');
    assert.strictEqual(rtSel.value, 'chibi-asr-v2-q8_0', 'new profile selects the configured default Chibi model');
    assert.ok(!jpRe.test(rtSel.options[0].textContent), 'Chibi ASR v2 option has no Japanese in EN');
    assert.strictEqual(doc.els['speech-model-note-rt'].textContent, I18N.en.speechCatalogModelChibiAsrV2Q8Note, 'Chibi ASR v2 note localized in EN');
    assert.ok(rtSel.options[1].textContent.includes(I18N.en.speechCatalogModelHaasV15Q8Title), 'haas-ja-v1.5-q8_0 title localized in EN');
    assert.strictEqual(SChibi.catalogNote(v15Status.models[2].part), I18N.en.speechCatalogModelHaasV15Q5Note, 'haas-ja-v1.5-q5_k note localized in EN');
    assert.strictEqual(SChibi.catalogNote(v15Status.models[3].part), I18N.en.speechCatalogModelHaasV15Q4Note, 'haas-ja-v1.5-q4_k note localized in EN');
  }

  // Outdated runtime Update flow + v0.21.0 / ASR catalog localization
  {
    const I18N = loadI18n(__dirname);
    const tEn = createTranslator(I18N, 'en');
    const tJa = createTranslator(I18N, 'ja');

    delete require.cache[require.resolve('./speech_settings.js')];
    const S9 = require('./speech_settings.js');
    const doc = fakeDoc(FORM_IDS.concat([
      'speech-storage-dir', 'speech-unsupported',
      'speech-runtime-status', 'speech-runtime-progress', 'speech-runtime-hint', 'speech-runtime-feedback',
      'btn-speech-runtime-install', 'btn-speech-runtime-cancel', 'btn-speech-runtime-remove',
      'speech-model-status-rt', 'speech-model-note-rt', 'speech-ready-hint-rt', 'speech-model-progress-rt',
      'btn-speech-model-install-rt', 'btn-speech-model-cancel-rt', 'btn-speech-model-remove-rt', 'btn-speech-quick-runtime-rt'
    ]));
    const els = doc.els;
    els['cfg-speech-engine-rt'].value = 'whisper-local';

    let startedReqId = null;
    let statusPayload = {
      supported: true,
      defaultModel: 'haas-ja-v1.5-q8_0',
      runtime: {
        part: {
          id: 'speech-runtime-v0.21.0-win-x64',
          title: 'speech.cpp 実行ファイル (v0.21.0 / Windows x64 AVX2/Vulkan)',
          note: 'Chibi ASR v2 対応のローカル音声認識エンジン(約21MB)',
          size: 21647148
        },
        status: { installed: false, updateRequired: true, installedVersion: 'legacy', size: 28000000 }
      },
      models: [
        { part: { id: 'haas-ja-v1.5-q8_0', title: 'raw q8', note: 'raw q8 note', size: 683840800 }, status: { installed: true, size: 683840800 } },
        { part: { id: 'haas-ja-v1.5-q5_k', title: 'raw q5', note: 'raw q5 note', size: 455480608 }, status: { installed: false, size: 0 } },
        { part: { id: 'haas-ja-v1.5-q4_k', title: 'raw q4', note: 'raw q4 note', size: 379360544 }, status: { installed: false, size: 0 } }
      ],
      addons: [],
      local: {
        ready: false,
        runtimeInstalled: false,
        runtimeUpdateRequired: true,
        modelInstalled: true,
        reason: 'raw outdated',
        reasonCode: 'runtime_outdated',
        modelWarning: ''
      }
    };

    const fakeBackend = {
      getSpeechStatus: () => JSON.stringify(statusPayload),
      installSpeechPartAsync: (reqId) => {
        startedReqId = reqId;
        return Promise.resolve();
      },
      cancelSpeechInstall: () => Promise.resolve()
    };

    S9.init({ t: tEn, getLang: () => 'en', backend: fakeBackend, doc });
    await S9.refresh();

    // Update button & Remove button both visible for outdated runtime
    assert.strictEqual(els['btn-speech-runtime-install'].classList.contains('hidden'), false, 'Update button shown for outdated runtime');
    assert.strictEqual(els['btn-speech-runtime-install'].textContent, I18N.en.speechUpdate, 'Runtime button labeled Update');
    assert.strictEqual(els['btn-speech-runtime-remove'].classList.contains('hidden'), false, 'Remove button remains visible alongside Update');
    assert.ok(els['speech-runtime-status'].textContent.includes(I18N.en.speechUpdateRequired), 'Runtime status shows Update required');
    assert.ok(els['speech-ready-hint-rt'].textContent.includes('21 MB'), 'Outdated hint includes dynamic runtime size');
    assert.strictEqual(els['btn-speech-quick-runtime-rt'].classList.contains('hidden'), false, 'Quick runtime update button visible');
    assert.strictEqual(els['btn-speech-quick-runtime-rt'].textContent, I18N.en.speechUpdateEngine, 'Quick button labeled Update Speech Engine');

    // Haas-ja-v1.5 catalog titles & notes localized in EN
    const rtSel = els['cfg-speech-model-rt'];
    assert.ok(rtSel.options[0].textContent.includes(I18N.en.speechCatalogModelHaasV15Q8Title));
    assert.ok(rtSel.options[1].textContent.includes(I18N.en.speechCatalogModelHaasV15Q5Title));
    assert.ok(rtSel.options[2].textContent.includes(I18N.en.speechCatalogModelHaasV15Q4Title));
    assert.strictEqual(els['speech-model-note-rt'].textContent, I18N.en.speechCatalogModelHaasV15Q8Note);
    assert.ok(I18N.en.speechCatalogRuntimeSpeechTitle.includes('v0.21.0'));
    assert.ok(I18N.ja.speechCatalogRuntimeSpeechTitle.includes('v0.21.0'));
    assert.ok(tJa('speechCatalogModelHaasV15Q8Title').includes('Haas-ja v1.5'));

    // Clicking Update shows progress + cancel and hides Update & Remove while downloading
    els['btn-speech-runtime-install'].click();
    assert.ok(startedReqId, 'Clicking Update starts runtime install');
    assert.strictEqual(els['btn-speech-runtime-install'].classList.contains('hidden'), true);
    assert.strictEqual(els['btn-speech-runtime-remove'].classList.contains('hidden'), true);
    assert.strictEqual(els['btn-speech-runtime-cancel'].classList.contains('hidden'), false);
    assert.strictEqual(els['speech-runtime-progress'].classList.contains('hidden'), false);

    // Completing update transitions runtime row to Installed + Ready
    statusPayload.runtime.status = { installed: true, updateRequired: false, installedVersion: 'speech-runtime-v0.21.0-win-x64', size: 21647148 };
    statusPayload.local = { ready: true, runtimeInstalled: true, runtimeUpdateRequired: false, modelInstalled: true, reason: '', reasonCode: '', modelWarning: '' };
    S9.onInstallEvent(startedReqId, 'done', 21647148, 21647148, '');
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(els['btn-speech-runtime-install'].classList.contains('hidden'), true, 'Update button hidden once up-to-date');
    assert.strictEqual(els['btn-speech-runtime-remove'].classList.contains('hidden'), false, 'Remove button visible once up-to-date');
    assert.ok(els['speech-ready-hint-rt'].textContent.includes(I18N.en.speechReady), 'Profile shows Ready after runtime update');
    console.log('speech outdated runtime update & Haas-ja-v1.5 localization test passed');
  }

  // Snapshot preservation of transcriptMode, focusVoicePath, and future whisper keys even when save() receives a fresh object.
  {
    const doc = fakeDoc(FORM_IDS);
    S.init({ t: (k) => k, backend: null, doc });
    const loadedConfig = {
      voice: {
        realtime: {
          engine: 'whisper-local',
          whisper: {
            model: 'haas-ja-v1.5-q8_0',
            threads: 4,
            transcriptMode: 'intended',
            focusVoicePath: '/path/to/rt-voice.wav',
            futureFlag: true,
            futureNested: { beamSize: 5 },
            streaming: true
          }
        },
        batch: {
          engine: 'whisper-local',
          whisper: {
            model: 'haas-ja-v1.5-q5_k',
            threads: 6,
            transcriptMode: 'verbatim',
            focusVoicePath: '/path/to/bt-voice.wav',
            futureBatchOption: 'auto',
            streaming: true
          }
        }
      }
    };
    S.load(loadedConfig);
    // Simulate save() into a fresh/minimal config object (no pre-populated voice.realtime/batch)
    const freshOut = {};
    S.save(freshOut);
    assert.strictEqual(freshOut.voice.realtime.whisper.transcriptMode, 'intended', 'fresh save preserves realtime transcriptMode');
    assert.strictEqual(freshOut.voice.realtime.whisper.focusVoicePath, '/path/to/rt-voice.wav', 'fresh save preserves realtime focusVoicePath');
    assert.strictEqual(freshOut.voice.realtime.whisper.futureFlag, true, 'fresh save preserves arbitrary future realtime whisper key');
    assert.deepStrictEqual(freshOut.voice.realtime.whisper.futureNested, { beamSize: 5 }, 'fresh save preserves nested future realtime whisper key');
    assert.strictEqual('streaming' in freshOut.voice.realtime.whisper, false, 'legacy streaming remains stripped on realtime');
    assert.strictEqual(freshOut.voice.batch.whisper.transcriptMode, 'verbatim', 'fresh save preserves batch transcriptMode');
    assert.strictEqual(freshOut.voice.batch.whisper.focusVoicePath, '/path/to/bt-voice.wav', 'fresh save preserves batch focusVoicePath');
    assert.strictEqual(freshOut.voice.batch.whisper.futureBatchOption, 'auto', 'fresh save preserves arbitrary future batch whisper key');
    assert.strictEqual('streaming' in freshOut.voice.batch.whisper, false, 'legacy streaming remains stripped on batch');
    // Mutating saved nested object must not mutate internal snapshot
    freshOut.voice.realtime.whisper.futureNested.beamSize = 99;
    const secondOut = {};
    S.save(secondOut);
    assert.deepStrictEqual(secondOut.voice.realtime.whisper.futureNested, { beamSize: 5 }, 'snapshot is isolated from caller mutations');
  }

  // EN and JA localization for runtime and model catalog entries, including Chibi ASR v2.
  {
    const I18N = loadI18n(__dirname);
    const tEn = createTranslator(I18N, 'en');
    const tJa = createTranslator(I18N, 'ja');
    const jpRe = /[\u3040-\u30ff\u4e00-\u9fff]/;
    const targets = [
      { id: 'speech-runtime-v0.21.0-win-x64', titleKey: 'speechCatalogRuntimeSpeechTitle', noteKey: 'speechCatalogRuntimeSpeechNote' },
      { id: 'speech-runtime-macos-arm64', titleKey: 'speechCatalogRuntimeSpeechMacTitle', noteKey: 'speechCatalogRuntimeSpeechMacNote' },
      { id: 'chibi-asr-v2-q8_0', titleKey: 'speechCatalogModelChibiAsrV2Q8Title', noteKey: 'speechCatalogModelChibiAsrV2Q8Note' },
      { id: 'haas-ja-v1.5-q8_0', titleKey: 'speechCatalogModelHaasV15Q8Title', noteKey: 'speechCatalogModelHaasV15Q8Note' },
      { id: 'haas-ja-v1.5-q5_k', titleKey: 'speechCatalogModelHaasV15Q5Title', noteKey: 'speechCatalogModelHaasV15Q5Note' },
      { id: 'haas-ja-v1.5-q4_k', titleKey: 'speechCatalogModelHaasV15Q4Title', noteKey: 'speechCatalogModelHaasV15Q4Note' }
    ];
    const doc = fakeDoc(FORM_IDS);

    S.init({ t: tEn, getLang: () => 'en', backend: null, doc });
    targets.forEach((item) => {
      const part = { id: item.id, title: '日本語タイトル', note: '日本語ノート' };
      const title = S.catalogTitle(part);
      const note = S.catalogNote(part);
      assert.strictEqual(title, I18N.en[item.titleKey], `${item.id} EN title matches i18n_en`);
      assert.strictEqual(note, I18N.en[item.noteKey], `${item.id} EN note matches i18n_en`);
      assert.ok(!jpRe.test(title), `${item.id} EN title has no Japanese fallback`);
      assert.ok(!jpRe.test(note), `${item.id} EN note has no Japanese fallback`);
    });

    S.init({ t: tJa, getLang: () => 'ja', backend: null, doc });
    targets.forEach((item) => {
      const part = { id: item.id, title: 'fallback-title', note: 'fallback-note' };
      assert.strictEqual(S.catalogTitle(part), I18N.ja[item.titleKey], `${item.id} JA title matches i18n_ja`);
      assert.strictEqual(S.catalogNote(part), I18N.ja[item.noteKey], `${item.id} JA note matches i18n_ja`);
    });
  }

  // Single-region speech error routing: finishInstall writes once to *-feedback, skips hint writes when feedback renders, and falls back when feedback is absent
  {
    const I18N = loadI18n(__dirname);
    const tEn = createTranslator(I18N, 'en');
    const RealModelLifecycle = require('./model_lifecycle.js');

    let inlineErrorCalls = 0;
    global.window.GoText = require('./go_text.js');
    global.window.ModelLifecycle = Object.assign({}, RealModelLifecycle, {
      renderInlineError(container, opts) {
        inlineErrorCalls++;
        return RealModelLifecycle.renderInlineError(container, opts);
      }
    });

    delete require.cache[require.resolve('./speech_settings.js')];
    const S10 = require('./speech_settings.js');

    const extraIds = [
      'speech-runtime-status', 'speech-runtime-feedback', 'speech-runtime-hint',
      'btn-speech-runtime-install', 'btn-speech-runtime-cancel', 'btn-speech-runtime-remove',
      'speech-model-status-rt', 'speech-model-feedback-rt', 'speech-ready-hint-rt',
      'btn-speech-model-install-rt', 'btn-speech-model-cancel-rt', 'btn-speech-model-remove-rt'
    ];
    const doc = fakeDoc(FORM_IDS.concat(extraIds));
    const els = doc.els;
    els['cfg-speech-engine-rt'].value = 'whisper-local';

    let hintWrites = [];
    let runtimeHintText = '';
    Object.defineProperty(els['speech-runtime-hint'], 'textContent', {
      get: () => runtimeHintText,
      set: (v) => {
        hintWrites.push(String(v));
        runtimeHintText = String(v);
      },
      configurable: true
    });

    const fakeStatus = {
      supported: true,
      defaultModel: 'm1',
      runtime: { part: { id: 'rt', title: 'Runtime', size: 1000 }, status: { installed: true, size: 1000 } },
      models: [{ part: { id: 'm1', title: 'Model 1', note: 'Fast', size: 2000 }, status: { installed: true, size: 2000 } }],
      addons: [],
      local: { ready: true, runtimeInstalled: true, modelInstalled: true }
    };

    let capturedReqId = null;
    let failStatus = false;
    let failCancel = false;
    let failRemove = false;
    const fakeBackend = {
      getSpeechStatus: () => {
        if (failStatus) return Promise.reject(new Error('status rpc boom'));
        return JSON.stringify(fakeStatus);
      },
      installSpeechPartAsync: (reqId) => {
        capturedReqId = reqId;
        return Promise.resolve();
      },
      cancelSpeechInstall: () => (failCancel ? Promise.reject(new Error('cancel rpc boom')) : Promise.resolve()),
      removeSpeechPart: () => (failRemove ? Promise.reject(new Error('remove rpc boom')) : Promise.resolve())
    };

    S10.init({ t: tEn, getLang: () => 'en', backend: fakeBackend, doc });
    await S10.refresh();

    // 1. finishInstall error calls renderInlineError exactly once (after refresh) and does not write error text to #speech-runtime-hint
    hintWrites = [];
    inlineErrorCalls = 0;
    els['btn-speech-runtime-install'].click();
    assert.ok(capturedReqId, 'runtime install started');
    hintWrites = []; // ignore startInstall's clear write
    S10.onInstallEvent(capturedReqId, 'error', 0, 0, 'checksum bad', 'SPEECH_DOWNLOAD_FAILED');
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(inlineErrorCalls, 1, 'finishInstall must call renderInlineError exactly once');
    assert.deepStrictEqual(hintWrites, [], 'finishInstall error must not write to #speech-runtime-hint when feedback renders');

    // 2. cancelInstall and executeRemovePart errors skip hint writes when feedback renders
    capturedReqId = null;
    failCancel = true;
    els['btn-speech-runtime-install'].click();
    hintWrites = [];
    inlineErrorCalls = 0;
    els['btn-speech-runtime-cancel'].click();
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(inlineErrorCalls, 1, 'cancelInstall error renders into feedback');
    assert.deepStrictEqual(hintWrites, [], 'cancelInstall error skips #speech-runtime-hint when feedback renders');
    // Finish active install so remove can proceed cleanly
    S10.onInstallEvent(capturedReqId, 'canceled', 0, 0, '');
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(els['speech-runtime-hint'].textContent, I18N.en.speechCanceled, 'canceled state still writes to #speech-runtime-hint');

    failRemove = true;
    els['btn-speech-runtime-remove'].click();
    const confirmRemoveBtn = els['speech-runtime-feedback'].querySelector('.model-confirm-remove-btn');
    assert.ok(confirmRemoveBtn, 'confirm remove button rendered');
    hintWrites = [];
    inlineErrorCalls = 0;
    confirmRemoveBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.strictEqual(inlineErrorCalls, 1, 'executeRemovePart error renders into feedback');
    assert.deepStrictEqual(hintWrites, [], 'executeRemovePart error skips #speech-runtime-hint when feedback renders');

    // 3. refresh() status error skips #speech-ready-hint-rt when #speech-model-feedback-rt renders
    failStatus = true;
    inlineErrorCalls = 0;
    const prevReadyHint = els['speech-ready-hint-rt'].textContent;
    await S10.refresh();
    assert.ok(inlineErrorCalls >= 1, 'refresh status error renders into model feedback');
    assert.strictEqual(els['speech-ready-hint-rt'].textContent, prevReadyHint, 'refresh status error does not overwrite #speech-ready-hint-rt when feedback renders');

    // 4. Missing-feedback fallback: deleting *-feedback restores hint writes for refresh, finishInstall, cancelInstall, and executeRemovePart
    delete els['speech-model-feedback-rt'];
    delete els['speech-runtime-feedback'];
    await S10.refresh();
    assert.ok(els['speech-ready-hint-rt'].textContent.includes('status rpc boom'), 'refresh status error falls back to hint when feedback is absent');

    failStatus = false;
    await S10.refresh();
    capturedReqId = null;
    els['btn-speech-runtime-install'].click();
    S10.onInstallEvent(capturedReqId, 'error', 0, 0, 'missing fb install err');
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(els['speech-runtime-hint'].textContent.includes('missing fb install err'), 'finishInstall falls back to hint when feedback is absent');

    capturedReqId = null;
    els['btn-speech-runtime-install'].click();
    els['btn-speech-runtime-cancel'].click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(els['speech-runtime-hint'].textContent.includes('cancel rpc boom'), 'cancelInstall falls back to hint when feedback is absent');

    S10.onInstallEvent(capturedReqId, 'canceled', 0, 0, '');
    await new Promise((r) => setTimeout(r, 15));

    // Restore ModelLifecycle for subsequent assertions
    global.window.ModelLifecycle = RealModelLifecycle;
    console.log('single-region speech error routing & fallback tests passed');
  }

  // Verify VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS is frozen and exposes all 12 reason codes
  assert.ok(global.VoiceProfiles && global.VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS, 'VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS exported');
  assert.strictEqual(Object.isFrozen(global.VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS), true, 'PREFLIGHT_REASON_CODE_KEYS is frozen');
  assert.strictEqual(Object.keys(global.VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS).length, 12, 'PREFLIGHT_REASON_CODE_KEYS has 12 entries');
  assert.strictEqual(global.VoiceProfiles.PREFLIGHT_REASON_CODE_KEYS.runtime_outdated, 'speechReasonRuntimeOutdated');

  console.log('speech_settings tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
