// Unit tests for voice_input.js pure helpers (anchor parsing, silence state machine, mime/config).
const assert = require('assert');
const { createMockClassList, createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator, createMockMediaRecorder } = require('../../tests/helpers/vm_harness.js');

const OpusRecorder = createMockMediaRecorder({
  mimeType: '',
  chunk: null,
  isTypeSupported: (type) => type === 'audio/webm;codecs=opus'
});
const SilentWebmRecorder = createMockMediaRecorder({ mimeType: 'audio/webm', chunk: null });
const ChunkWebmRecorder = createMockMediaRecorder({ mimeType: 'audio/webm', chunkSize: 4, includeChunkType: false });

function createRecordingHost(includeWarn = true) {
  const parts = {};
  const part = (sel) => {
    if (!includeWarn && sel === '.rec-warn') return null;
    return parts[sel] || (parts[sel] = {
      textContent: '', title: '', attrs: {}, listeners: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    });
  };
  const classList = createMockClassList(['hidden']);
  const host = {
    hidden: false,
    classes: classList._set, title: '', attrs: {}, listeners: {}, recWired: false,
    classList,
    setAttribute: (k, v) => { host.attrs[k] = v; },
    addEventListener: (type, fn) => { (host.listeners[type] = host.listeners[type] || []).push(fn); },
    querySelector: (sel) => part(sel),
    part
  };
  return host;
}

global.window = global;
global.document = {
  documentElement: { lang: 'ja' },
  getElementById: () => null,
  createElement: (tag) => createMockNode(tag, null),
  head: { appendChild() {} },
  body: { appendChild() {} }
};
global.localStorage = (function () {
  let store = {};
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    _reset: () => { store = {}; }
  };
})();
global.backend = {};
// Newer Node versions define navigator as a getter-only global, so a plain assignment is ignored.
function setNavigator(value) {
  Object.defineProperty(global, 'navigator', { value, configurable: true, writable: true });
}
setNavigator({});
global.PiiMasker = require('./pii_masker.js');

const VI = require('./voice_input.js');

// ---- findRescueAction --------------------------------------------------------------------------

function rescueAnchor(id) {
  return `⦅文字起こし失敗: [再試行(id:${id})] [音声保存] [破棄]⦆`;
}

(function testRetryClick() {
  const anchor = rescueAnchor('vx9a');
  const text = `line before\n${anchor}\nline after`;
  const retryStart = text.indexOf('[再試行');
  const caret = retryStart + 3; // inside "再試行"
  const found = VI.findRescueAction(text, caret);
  assert.ok(found, 'expected a match inside [再試行(...)]');
  assert.strictEqual(found.action, 'retry');
  assert.strictEqual(found.id, 'vx9a');
  assert.strictEqual(text.slice(found.anchorStart, found.anchorEnd), anchor);
})();

// ---- the markers follow the UI language, and either language is read -----------------------------

(function testEnglishMarkers() {
  const lang = global.document.documentElement.lang;
  try {
    global.document.documentElement.lang = 'en';
    assert.strictEqual(VI.buildRecordingAnchor('vx9a'), '⦅Recording... [id:vx9a]⦆');
    assert.strictEqual(VI.buildTranscribingAnchor('vx9a'), '⦅Transcribing... [id:vx9a]⦆');
    assert.strictEqual(VI.buildRescueAnchor('vx9a'), '⦅Transcription failed: [Retry(id:vx9a)] [Save audio] [Discard]⦆');
    global.document.documentElement.lang = 'ja';
    assert.strictEqual(VI.buildRecordingAnchor('vx9a'), '⦅音声入力中... [id:vx9a]⦆', 'the Japanese UI is unchanged');
    assert.strictEqual(VI.buildRescueAnchor('vx9a'), '⦅文字起こし失敗: [再試行(id:vx9a)] [音声保存] [破棄]⦆');
    assert.strictEqual(VI.buildRecordingAnchor('vx9a', 'en'), '⦅Recording... [id:vx9a]⦆', 'a language can be asked for');
  } finally {
    global.document.documentElement.lang = lang;
  }

  // The click handling reads both wordings, whatever the UI language now is.
  const en = VI.buildRescueAnchor('ab12', 'en');
  const text = `before\n${en}\nafter`;
  const retry = VI.findRescueAction(text, text.indexOf('[Retry') + 3);
  assert.ok(retry && retry.action === 'retry' && retry.id === 'ab12', 'Retry is recognised in an English marker');
  assert.strictEqual(VI.findRescueAction(text, text.indexOf('[Save audio]') + 2).action, 'keep');
  assert.strictEqual(VI.findRescueAction(text, text.indexOf('[Discard]') + 2).action, 'discard');
  assert.strictEqual(VI.findRescueAction(text, text.indexOf('[Save audio]') + 2).id, 'ab12');
  const ja = rescueAnchor('cd34');
  assert.strictEqual(VI.findRescueAction(ja, ja.indexOf('[再試行') + 3).action, 'retry', 'a Japanese marker still works after the UI switched to English');
})();

(function testKeepAndDiscardClicks() {
  const anchor = rescueAnchor('ab12');
  const text = anchor;
  const keepStart = text.indexOf('[音声保存]');
  const keepFound = VI.findRescueAction(text, keepStart + 2);
  assert.strictEqual(keepFound.action, 'keep');
  assert.strictEqual(keepFound.id, 'ab12', 'id is recovered from the same anchor even though [音声保存] has no id itself');

  const discardStart = text.indexOf('[破棄]');
  const discardFound = VI.findRescueAction(text, discardStart + 1);
  assert.strictEqual(discardFound.action, 'discard');
  assert.strictEqual(discardFound.id, 'ab12');
})();

(function testBracketEdges() {
  const anchor = rescueAnchor('zz99');
  const start = anchor.indexOf('[破棄]');
  const end = start + '[破棄]'.length;
  assert.ok(VI.findRescueAction(anchor, start), 'caret at opening bracket counts as inside');
  assert.ok(VI.findRescueAction(anchor, end), 'caret at closing bracket counts as inside');
  // Well inside the "文字起こし失敗:" prefix, long before any bracket opens - unambiguously outside.
  assert.strictEqual(VI.findRescueAction(anchor, 1), null, 'caret in the anchor prefix text is outside every bracket');
})();

(function testTwoAnchorsOnOneLine() {
  const a1 = rescueAnchor('aaaa');
  const a2 = rescueAnchor('bbbb');
  const text = `${a1} ${a2}`;
  const secondRetryStart = text.lastIndexOf('[再試行');
  const found = VI.findRescueAction(text, secondRetryStart + 2);
  assert.strictEqual(found.id, 'bbbb', 'the closer anchor on the line must win');

  const between = text.indexOf('⦆') + 1; // right after first anchor closes, before second opens
  assert.strictEqual(VI.findRescueAction(text, between), null, 'caret in the gap between two anchors is outside both');
})();

(function testAnchorWithoutRescueActions() {
  const recording = `⦅音声入力中... [id:vx9a]⦆`;
  assert.strictEqual(VI.findRescueAction(recording, 5), null, 'the in-progress anchor has no rescue actions to click');
})();

(function testCaretOutsideAnyAnchor() {
  const text = 'plain text with no anchors at all';
  assert.strictEqual(VI.findRescueAction(text, 10), null);
  assert.strictEqual(VI.findRescueAction('', 0), null);
})();

(function testAnchorBuilders() {
  assert.strictEqual(VI.buildRecordingAnchor('vx9a'), '⦅音声入力中... [id:vx9a]⦆');
  assert.strictEqual(VI.buildTranscribingAnchor('vx9a'), '⦅文字起こし中... [id:vx9a]⦆');
  assert.strictEqual(VI.buildRescueAnchor('vx9a'), rescueAnchor('vx9a'));
  // no emoji anywhere in generated strings
  [VI.buildRecordingAnchor('abcd'), VI.buildTranscribingAnchor('abcd'), VI.buildRescueAnchor('abcd')].forEach((s) => {
    assert.ok(!/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(s), 'anchor text must not contain emoji: ' + s);
  });
})();

// ---- silence state machine ----------------------------------------------------------------------

(function testSilenceUpdateStopsAfterTimeout() {
  const st = VI.createSilenceState(5);
  let t = 0;
  assert.strictEqual(VI.silenceUpdate(st, 0.001, t), false);
  t += 4000;
  assert.strictEqual(VI.silenceUpdate(st, 0.001, t), false, 'not yet at 5s of continuous silence');
  t += 1001;
  assert.strictEqual(VI.silenceUpdate(st, 0.001, t), true, '5s of continuous silence should trigger stop');
})();

(function testSilenceResetsOnSpeech() {
  const st = VI.createSilenceState(5);
  let t = 0;
  VI.silenceUpdate(st, 0.001, t);
  t += 4500;
  VI.silenceUpdate(st, 0.001, t); // still silent, close to timeout
  t += 100;
  assert.strictEqual(VI.silenceUpdate(st, 0.5, t), false, 'a loud sample must reset the silence clock');
  // First silent sample after the reset restarts the clock at this instant, not at reset time.
  t += 100;
  VI.silenceUpdate(st, 0.001, t);
  t += 4900;
  assert.strictEqual(VI.silenceUpdate(st, 0.001, t), false, 'less than 5s since the post-reset silence began');
  t += 200;
  assert.strictEqual(VI.silenceUpdate(st, 0.001, t), true);
})();

(function testSilenceThresholdBoundary() {
  const st = VI.createSilenceState(5);
  assert.strictEqual(VI.silenceUpdate(st, VI.RMS_THRESHOLD, 0), false, 'exactly-at-threshold counts as speech, not silence');
})();

(function testSilenceDefaultTimeout() {
  const st = VI.createSilenceState(undefined);
  assert.strictEqual(st.timeoutMs, 5000, 'default silence timeout is 5s per spec');
})();

// ---- chooseMimeType -------------------------------------------------------------------------

(function testChooseMimeTypePrefersOpus() {
  const supported = new Set(['audio/webm;codecs=opus', 'audio/webm']);
  const pick = VI.chooseMimeType((t) => supported.has(t));
  assert.strictEqual(pick, 'audio/webm;codecs=opus');
})();

(function testChooseMimeTypeFallsBackToMp4() {
  const supported = new Set(['audio/mp4']);
  const pick = VI.chooseMimeType((t) => supported.has(t));
  assert.strictEqual(pick, 'audio/mp4');
})();

(function testChooseMimeTypeNoneSupported() {
  assert.strictEqual(VI.chooseMimeType(() => false), '');
  assert.strictEqual(VI.chooseMimeType(undefined), '');
})();

// ---- resolveVoiceConfig ------------------------------------------------------------------------

(function testConfigDefaults() {
  const cfg = VI.resolveVoiceConfig({});
  assert.strictEqual(cfg.model, 'gemini-transcribe-1', 'the default voice model is Gemini Transcribe 1');
  assert.strictEqual(cfg.apiStyle, 'auto');
  assert.deepStrictEqual(cfg.languageCodes, [], 'no language hint = auto-detect');
  assert.strictEqual(cfg.mode, 'smart');
  assert.deepStrictEqual(cfg.customVocabulary, []);
  assert.strictEqual(cfg.silence_timeout_sec, 5);
  assert.strictEqual(cfg.baseUrl, 'https://generativelanguage.googleapis.com');
  assert.strictEqual(cfg.apiKey, '');
  assert.strictEqual(cfg.timeout, 30);
  assert.ok(cfg.prompt.length > 0);
  assert.strictEqual(VI.resolveVoiceConfig({ voice: { apiStyle: 'openai' } }).timeout, 300, 'openai/local LLM voice defaults to 300s timeout');
  assert.strictEqual(VI.resolveVoiceConfig({}, { profile: 'batch' }).timeout, 300, 'batch profile defaults to 300s timeout');
  assert.ok(VI.watchdogMs({ engine: 'gemini', apiStyle: 'openai', timeout: 30 }) >= 300 * 1000, 'openai/local LLM watchdog waits at least 5 minutes');
})();

(function testAlreadySavedModelIsRespected() {
  // A config saved by an older build still names gemini-2.5-flash: it must keep working as it was.
  const cfg = VI.resolveVoiceConfig({ voice: { model: 'gemini-2.5-flash', prompt: 'p', silence_timeout_sec: 5 } });
  assert.strictEqual(cfg.model, 'gemini-2.5-flash');
  assert.strictEqual(cfg.apiStyle, 'auto', 'keys missing from an old saved config fall back to the defaults');
  assert.strictEqual(cfg.mode, 'smart');
  assert.deepStrictEqual(cfg.languageCodes, []);
})();

(function testTranscribeOptionsAreNormalised() {
  const cfg = VI.resolveVoiceConfig({
    voice: { apiStyle: 'interactions', languageCodes: [' ja-JP ', '', 'en-US'], mode: 'Verbatim', customVocabulary: ['Kubernetes', '  ', ' BigQuery '] }
  });
  assert.strictEqual(cfg.apiStyle, 'interactions');
  assert.deepStrictEqual(cfg.languageCodes, ['ja-JP', 'en-US']);
  assert.strictEqual(cfg.mode, 'verbatim');
  assert.deepStrictEqual(cfg.customVocabulary, ['Kubernetes', 'BigQuery']);

  const fromText = VI.resolveVoiceConfig({ voice: { languageCodes: 'ja-JP, en-US\nfr-FR', customVocabulary: 'a b\nc', mode: 'nonsense' } });
  assert.deepStrictEqual(fromText.languageCodes, ['ja-JP', 'en-US', 'fr-FR'], 'a hand-edited string is split on commas and newlines');
  assert.deepStrictEqual(fromText.customVocabulary, ['a b', 'c'], 'vocabulary terms may hold spaces, so only newlines split them');
  assert.strictEqual(fromText.mode, 'smart', 'an unknown mode falls back to smart');
  assert.deepStrictEqual(VI.resolveVoiceConfig({ voice: { languageCodes: 42, customVocabulary: null } }).languageCodes, []);
})();

(function testConfigFallsBackToVisionCredentials() {
  const cfg = VI.resolveVoiceConfig({ vision: { baseUrl: 'https://vision.example', apiKey: 'vk-1' } });
  assert.strictEqual(cfg.baseUrl, 'https://vision.example');
  assert.strictEqual(cfg.apiKey, 'vk-1');
})();

(function testVisionKeyIsLentOnlyToTheSameHost() {
  // A key issued by one provider is never sent to another (same table as TestResolveVoiceConfig_KeyIsLentOnlyToTheSameHost).
  const vision = { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'GOOGLEKEY' };
  const key = (voice, v) => VI.resolveVoiceConfig({ voice: voice, vision: v === undefined ? vision : v }).apiKey;
  assert.strictEqual(key({ baseUrl: 'https://stt.selfhosted.example/v1' }), '', 'another host gets no key');
  assert.strictEqual(VI.configJSON({ voice: { baseUrl: 'https://stt.selfhosted.example/v1' }, vision: vision }).indexOf('GOOGLEKEY'), -1, 'and it is not in what is sent');
  assert.strictEqual(key({ baseUrl: 'https://stt.selfhosted.example/v1', apiKey: 'own' }), 'own', 'an own key is kept whatever the host');
  assert.strictEqual(key({ baseUrl: 'HTTPS://Generativelanguage.googleapis.com/v1beta' }), 'GOOGLEKEY', 'same host, other path and case');
  assert.strictEqual(key({}), 'GOOGLEKEY', 'an empty voice URL follows vision, so the key follows too');
  assert.strictEqual(key({}, { apiKey: 'GOOGLEKEY' }), 'GOOGLEKEY', 'both empty is the default Gemini host');
  assert.strictEqual(key({ baseUrl: 'https://generativelanguage.googleapis.com' }, { baseUrl: 'http://localhost:11434', apiKey: 'OLLAMAKEY' }), '');
  assert.strictEqual(key({ baseUrl: 'https://u:p@generativelanguage.googleapis.com' }), 'GOOGLEKEY', 'credentials in the URL do not make another host');
  assert.strictEqual(key({ baseUrl: 'https://generativelanguage.googleapis.com:8443' }), '', 'another port is another host');
})();

(function testConfigPrefersOwnVoiceSection() {
  const cfg = VI.resolveVoiceConfig({
    voice: { baseUrl: 'https://voice.example', apiKey: 'vk-2', model: 'gemini-2.5-pro', silence_timeout_sec: 8 },
    vision: { baseUrl: 'https://vision.example', apiKey: 'vk-1' }
  });
  assert.strictEqual(cfg.baseUrl, 'https://voice.example');
  assert.strictEqual(cfg.apiKey, 'vk-2');
  assert.strictEqual(cfg.model, 'gemini-2.5-pro');
  assert.strictEqual(cfg.silence_timeout_sec, 8);
})();

// ---- second stage (refine): settings, editor context, request shape ------------------------------

(function testRefineConfigDefaults() {
  assert.deepStrictEqual(VI.resolveRefineConfig({}), { enabled: true, model: 'gemini-flash-lite-latest', timeoutSec: 5 },
    'on by default, the fast Gemini model, a 5 s budget');
  assert.deepStrictEqual(VI.resolveRefineConfig(undefined), VI.resolveRefineConfig({}));
  assert.strictEqual(VI.resolveRefineConfig({ refine: { enabled: false } }).enabled, false);
  assert.strictEqual(VI.resolveRefineConfig({ refine: { enabled: 0 } }).enabled, true, 'only an explicit false switches it off');
  assert.strictEqual(VI.resolveRefineConfig({ refine: { model: '  gemini-custom-model ' } }).model, 'gemini-custom-model', 'the model name is trimmed');
  assert.strictEqual(VI.resolveRefineConfig({ refine: { model: '   ' } }).model, 'gemini-flash-lite-latest', 'a blank model falls back');
  assert.strictEqual(VI.resolveRefineConfig({ refine: { timeoutSec: 12 } }).timeoutSec, 12);
  [0, -3, 31, 'x', null].forEach((bad) => {
    assert.strictEqual(VI.resolveRefineConfig({ refine: { timeoutSec: bad } }).timeoutSec, 5, 'timeoutSec ' + bad + ' falls back to 5');
  });
  assert.deepStrictEqual(VI.resolveVoiceConfig({}).refine, VI.resolveRefineConfig({}), 'resolveVoiceConfig carries it');
})();

(function testEditorContext() {
  const text = 'top\n- [ ] 買い物\nbottom';
  const caret = text.indexOf('買い物') + 1;
  assert.deepStrictEqual(VI.editorContext(text, caret, caret), { line: '- [ ] 買い物', selection: '' }, 'the whole caret line, no selection');
  assert.deepStrictEqual(VI.editorContext(text, 0, 0), { line: 'top', selection: '' }, 'first line');
  assert.deepStrictEqual(VI.editorContext(text, text.length, text.length), { line: 'bottom', selection: '' }, 'last line, caret at the very end');
  const a = text.indexOf('買い物');
  assert.deepStrictEqual(VI.editorContext(text, a, a + 3), { line: '- [ ] 買い物', selection: '買い物' });
  const multi = VI.editorContext(text, 0, text.indexOf('- [ ]') + 5);
  assert.strictEqual(multi.selection, 'top\n- [ ]', 'a selection may span lines');
  assert.strictEqual(multi.line, 'top\n- [ ] 買い物', 'the line then runs from the start of the first selected line to the end of the last');
  assert.deepStrictEqual(VI.editorContext('\nabc', 0, 0), { line: '', selection: '' }, 'an empty first line is the caret line at position 0');
  assert.deepStrictEqual(VI.editorContext('', 0, 0), { line: '', selection: '' });
  assert.deepStrictEqual(VI.editorContext(undefined, undefined, undefined), { line: '', selection: '' }, 'a bare editor does not throw');
  assert.strictEqual(VI.editorContext('x'.repeat(2000), 5, 5).line.length, 400, 'a very long line is cut');
  assert.deepStrictEqual(VI.editorContext('abc', 3, 1), { line: 'abc', selection: '' }, 'a reversed range is not a selection');
})();

(function testRequestConfigJSONWithAJob() {
  const cfg = VI.resolveVoiceConfig({ voice: { refine: { model: 'm-y', timeoutSec: 9 } } });
  const on = JSON.parse(VI.requestConfigJSON(cfg, { refine: true, line: '- ', selection: 'sel' }));
  assert.deepStrictEqual(on.refine, { enabled: true, model: 'm-y', timeoutSec: 9 });
  assert.deepStrictEqual(on.refineContext, { line: '- ', selection: 'sel' });
  const off = JSON.parse(VI.requestConfigJSON(cfg, { refine: false, line: '- ', selection: 'sel' }));
  assert.strictEqual(off.refine.enabled, false);
  assert.ok(!('refineContext' in off), 'a raw dictation sends none of the editor text');
  const none = JSON.parse(VI.requestConfigJSON(cfg));
  assert.ok(!('refine' in none) && !('refineContext' in none), 'callers without a job (Mobile Drop) send no refine block');
  assert.ok(!('refine' in JSON.parse(VI.configJSON({}))), 'configJSON is unchanged');
})();

(function testRequestConfigJSONShape() {
  const cfg = VI.resolveVoiceConfig({});
  const parsed = JSON.parse(VI.requestConfigJSON(cfg));
  assert.deepStrictEqual(Object.keys(parsed).sort(),
    ['apiKey', 'apiStyle', 'baseUrl', 'customVocabulary', 'engine', 'languageCodes', 'mode', 'model', 'prompt', 'timeout', 'whisper'].sort());
  assert.strictEqual(parsed.model, 'gemini-transcribe-1');
  assert.strictEqual(parsed.apiStyle, 'auto');
  assert.strictEqual(parsed.mode, 'smart');
  assert.deepStrictEqual(parsed.languageCodes, []);
  assert.deepStrictEqual(parsed.customVocabulary, []);
  assert.ok(!('silence_timeout_sec' in parsed), 'the silence timeout is a frontend-only setting');
})();

// The single builder every caller uses (PC recording, retry, Mobile Drop).
(function testConfigJSONIsTheOneBuilder() {
  const raw = {
    vision: { baseUrl: 'https://vision.example', apiKey: 'vk-1' },
    voice: { model: 'gemini-2.5-flash', apiStyle: 'generateContent', languageCodes: ['ja-JP'], mode: 'verbatim', customVocabulary: ['x'], prompt: 'my prompt' }
  };
  assert.strictEqual(VI.configJSON(raw), VI.requestConfigJSON(VI.resolveVoiceConfig(raw)));
  const parsed = JSON.parse(VI.configJSON(raw));
  assert.strictEqual(parsed.apiKey, 'vk-1', 'the vision key is the fallback credential');
  assert.strictEqual(parsed.baseUrl, 'https://vision.example');
  assert.strictEqual(parsed.timeout, 30, 'PC recording keeps its 30 s timeout');
  assert.strictEqual(JSON.parse(VI.configJSON(raw, { timeout: 0 })).timeout, 0, 'Mobile Drop asks for the backend default (0)');
  assert.strictEqual(JSON.parse(VI.configJSON(raw, { timeout: -5 })).timeout, 30, 'a nonsense override is ignored');
  assert.strictEqual(typeof global.VoiceInput.configJSON, 'function', 'exposed for app.js (Mobile Drop)');
})();

(function testMicErrorKey() {
  const named = (name) => ({ name, message: 'x' });
  assert.strictEqual(VI.micErrorKey(named('NotAllowedError')), 'voiceMicBlocked');
  assert.strictEqual(VI.micErrorKey(named('SecurityError')), 'voiceMicBlocked');
  assert.strictEqual(VI.micErrorKey(named('NotFoundError')), 'voiceMicNotFound');
  assert.strictEqual(VI.micErrorKey(named('NotReadableError')), 'voiceMicBusy');
  assert.strictEqual(VI.micErrorKey(named('AbortError')), 'voiceMicBusy');
  assert.strictEqual(VI.micErrorKey(named('TypeError')), 'voiceMicDenied', 'anything else keeps the generic message');
  assert.strictEqual(VI.micErrorKey(undefined), 'voiceMicDenied');
  assert.strictEqual(VI.micErrorKey(null), 'voiceMicDenied');
})();

(function testIdFromReqId() {
  assert.strictEqual(VI.idFromReqId('voice_vx9a'), 'vx9a');
  assert.strictEqual(VI.idFromReqId('voice_retry_ab12'), 'ab12');
  assert.strictEqual(VI.idFromReqId('noUnderscore'), null);
  assert.strictEqual(VI.idFromReqId(undefined), null);
})();

// ---- start(): immediate feedback, specific errors, preview guard, state hook -------------------
(async function startFlowTests() {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realWarn = console.warn;

  function makeBridge(overrides) {
    const log = { messages: [], inserted: [], replaced: [] };
    const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
    const bridge = Object.assign({
      t: (key) => 'T:' + key,
      showMessage: (text, ms) => log.messages.push([text, ms]),
      isEditorVisible: () => true,
      getActiveEditor: () => editor,
      getTabIdForEditor: () => 'tab-1',
      insertTextWithUndo: (text) => log.inserted.push(text),
      replaceAnchor: (tabId, from, to) => { log.replaced.push([tabId, from, to]); return true; },
      getConfig: () => ({})
    }, overrides);
    global.SykiBridge = bridge;
    return { bridge, log };
  }

  function useFakeTimers() {
    const timers = [];
    global.setTimeout = (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; };
    global.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; };
    return timers;
  }

  function restore() {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    console.warn = realWarn;
  }

  const micError = (name) => Object.assign(new Error(name + ' happened'), { name });
  const tick = () => new Promise((resolve) => realSetTimeout(resolve, 0));

  // 1. Something is on screen the moment start() runs, before the microphone answers.
  {
    const { log } = makeBridge();
    const timers = useFakeTimers();
    let settle;
    let calls = 0;
    setNavigator({ mediaDevices: { getUserMedia: () => { calls++; return new Promise((_, reject) => { settle = reject; }); } } });
    global.MediaRecorder = function () {};
    const pendingStart = VI.start();
    await tick();
    assert.strictEqual(log.messages.length, 1, 'the press must be acknowledged immediately');
    assert.strictEqual(log.messages[0][0], 'T:voiceStarting');
    assert.ok(log.messages[0][1] >= 6000, 'the start-up message stays long enough to be noticed: ' + log.messages[0][1]);

    // 5 s without an answer -> tell the user a permission prompt may be waiting.
    const waiting = timers.find((t) => t.ms === 5000);
    assert.ok(waiting, 'a 5 s timer must be armed for the permission hint');
    waiting.fn();
    assert.strictEqual(log.messages.at(-1)[0], 'T:voiceWaitingPermission');
    assert.ok(log.messages.at(-1)[1] >= 6000);

    // A second press while the first is still waiting must not open a second request.
    await VI.start();
    assert.strictEqual(calls, 1, 'a press during a pending request is ignored');

    console.warn = () => {};
    settle(micError('NotAllowedError'));
    await pendingStart;
    assert.ok(waiting.cleared, 'the permission hint is cancelled once the request settles');
    restore();
    console.log('PASS: start() acknowledges the press at once and hints at a pending permission prompt.');
  }

  // 2. Each failure explains itself, stays on screen long enough to read, and is logged.
  {
    const cases = [
      ['NotAllowedError', 'voiceMicBlocked'], ['SecurityError', 'voiceMicBlocked'], ['NotFoundError', 'voiceMicNotFound'],
      ['NotReadableError', 'voiceMicBusy'], ['AbortError', 'voiceMicBusy'], ['TypeError', 'voiceMicDenied']
    ];
    for (const [name, key] of cases) {
      const { log } = makeBridge();
      useFakeTimers();
      const warned = [];
      console.warn = (...args) => warned.push(args);
      setNavigator({ mediaDevices: { getUserMedia: () => Promise.reject(micError(name)) } });
      global.MediaRecorder = function () {};
      await VI.start();
      restore();
      assert.strictEqual(log.messages[0][0], 'T:voiceStarting');
      const last = log.messages.at(-1);
      assert.strictEqual(last[0], 'T:' + key, `${name} must show ${key}`);
      assert.ok(last[1] >= 8000, `${key} must stay >= 8 s, got ${last[1]}`);
      assert.deepStrictEqual(warned[0].slice(0, 2), ['[voice] getUserMedia failed', name], 'the failure is logged with its name');
      assert.strictEqual(log.inserted.length, 0, 'nothing is inserted into the note when the microphone failed');
    }
    console.log('PASS: getUserMedia failures show a specific, long-lived message.');
  }

  // 3. A missing MediaRecorder / getUserMedia keeps the generic message (also long-lived).
  {
    const { log } = makeBridge();
    setNavigator({});
    await VI.start();
    assert.strictEqual(log.messages.at(-1)[0], 'T:voiceMicDenied');
    assert.ok(log.messages.at(-1)[1] >= 8000);
    console.log('PASS: no microphone API -> voiceMicDenied.');
  }

  // 4. The rendered preview hides the editor: say so, and never touch the microphone.
  {
    const { log } = makeBridge({ isEditorVisible: () => false });
    let asked = 0;
    setNavigator({ mediaDevices: { getUserMedia: () => { asked++; return Promise.resolve({}); } } });
    global.MediaRecorder = function () {};
    await VI.start();
    assert.strictEqual(asked, 0, 'no microphone request while the editor is hidden');
    assert.deepStrictEqual(log.messages.map((m) => m[0]), ['T:voiceNeedsEditor']);
    assert.ok(log.messages[0][1] >= 8000);
    assert.strictEqual(log.inserted.length, 0, 'nothing is inserted into the hidden editor');
    console.log('PASS: preview mode shows voiceNeedsEditor instead of recording into a hidden textarea.');
  }

  // 4b. The view switched to preview while the permission prompt was open.
  {
    let visible = true;
    const { log } = makeBridge({ isEditorVisible: () => visible });
    let stopped = 0;
    setNavigator({ mediaDevices: { getUserMedia: () => { visible = false; return Promise.resolve({ getTracks: () => [{ stop() { stopped++; } }] }); } } });
    global.MediaRecorder = function () {};
    await VI.start();
    assert.strictEqual(stopped, 1, 'the microphone is released again');
    assert.strictEqual(log.messages.at(-1)[0], 'T:voiceNeedsEditor');
    assert.strictEqual(log.inserted.length, 0);
    console.log('PASS: a view change during the permission prompt releases the microphone.');
  }

  // 5. Success: the anchor goes in, the state hook fires true/false, the "preparing" message is cleared.
  {
    const { log } = makeBridge();
    const states = [];
    VI.onStateChange((recording) => states.push(recording));
    global.MediaRecorder = OpusRecorder;
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    await VI.start();
    assert.deepStrictEqual(states, [true], 'the button turns active when recording starts');
    assert.strictEqual(log.inserted.length, 1);
    assert.ok(/⦅音声入力中\.\.\. \[id:[a-z0-9]{4}\]⦆/.test(log.inserted[0]));
    assert.deepStrictEqual(log.messages.at(-1), ['', 1], 'the recording indicator takes over from the "preparing" message');
    assert.strictEqual(global.VoiceInput.isRecording(), true);

    global.VoiceInput.abort();
    assert.deepStrictEqual(states, [true, false], 'an abort clears the active state');
    assert.strictEqual(global.VoiceInput.isRecording(), false);

    // stop() path: recording ends through the recorder's own stop event.
    global.backend = {};
    await VI.start();
    assert.deepStrictEqual(states, [true, false, true]);
    global.VoiceInput.toggle();
    assert.deepStrictEqual(states, [true, false, true, false], 'a normal stop clears the active state too');

    // A throwing listener must never break recording.
    VI.onStateChange(() => { throw new Error('ui bug'); });
    await VI.start();
    assert.strictEqual(global.VoiceInput.isRecording(), true, 'recording still started');
    global.VoiceInput.abort();
    VI.onStateChange(null);
    console.log('PASS: the state hook reports start, stop and abort (and cannot break recording).');
  }

  // 6. The recording indicator carries a stop button that ends the recording the way the shortcut does.
  {
    const realCreate = global.document.createElement;
    const realBody = global.document.body;
    const parts = {};
    let pill = null;
    const part = (sel) => {
      if (!parts[sel]) {
        parts[sel] = {
          textContent: '', title: '', listeners: {},
          addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
          querySelector: (inner) => part(sel + ' ' + inner)
        };
      }
      return parts[sel];
    };
    global.document.createElement = (tag) => {
      const el = { tag, className: '', innerHTML: '', style: {}, parentNode: null, querySelector: (sel) => part(sel) };
      if (tag === 'div') pill = el;
      return el;
    };
    global.document.body = { appendChild(el) { el.parentNode = this; }, removeChild(el) { el.parentNode = null; } };

    const { log } = makeBridge();
    global.MediaRecorder = OpusRecorder;
    global.backend = {};
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    await VI.start();
    assert.strictEqual(global.VoiceInput.isRecording(), true);
    assert.ok(pill && pill.innerHTML.includes('class="voice-stop"'), 'the indicator holds a stop button');
    assert.ok(/<svg[\s\S]*<rect[\s\S]*<\/svg>/.test(pill.innerHTML) && !/[■▪◼⏹]/.test(pill.innerHTML), 'its icon is a line SVG, not a text glyph');
    assert.ok(pill.innerHTML.indexOf('voice-elapsed') < pill.innerHTML.indexOf('voice-stop') && pill.innerHTML.indexOf('voice-stop') < pill.innerHTML.indexOf('voice-esc'),
      'the button sits between the elapsed time and the ESC hint');
    const stopButton = part('.voice-stop');
    assert.strictEqual(stopButton.title, 'T:voiceStopTitle', 'a tooltip says what it does');

    let prevented = 0;
    stopButton.listeners.mousedown.forEach((fn) => fn({ preventDefault() { prevented++; } }));
    assert.strictEqual(prevented, 1, 'pressing the button does not take the focus away from the note');
    assert.strictEqual(global.VoiceInput.isRecording(), true, 'pressing down alone does not stop');
    stopButton.listeners.click.forEach((fn) => fn({}));
    assert.strictEqual(global.VoiceInput.isRecording(), false, 'a click ends the recording');
    assert.strictEqual(pill.parentNode, null, 'and the indicator goes away');
    assert.ok(log.replaced.length >= 1, 'the recording anchor is handed on to the transcription');
    stopButton.listeners.click.forEach((fn) => fn({}));
    assert.strictEqual(global.VoiceInput.isRecording(), false, 'a second click on the vanished button changes nothing');

    global.document.createElement = realCreate;
    global.document.body = realBody;
    console.log('PASS: the recording indicator has a stop button (line icon, keeps the focus, ends the recording).');
  }

  // 7. A transcription that never answers must not leave "文字起こし中" in the note for ever.
  {
    class FakeFileReader {
      readAsDataURL() { Promise.resolve().then(() => { this.result = 'data:audio/webm;base64,QUJD'; if (this.onload) this.onload(); }); }
    }
    const realReader = global.FileReader;
    global.FileReader = FakeFileReader;
    global.MediaRecorder = OpusRecorder;
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    // records once and returns the request id the backend was given
    async function recordOnce(opts) {
      await VI.start(opts);
      global.VoiceInput.toggle();
      await tick();
      await tick();
      return calls.at(-1)[0].replace(/^voice_/, '');
    }
    let calls = [];
    let rejectNext = false;
    global.backend = {
      transcribeAudioAsync: (...args) => { calls.push(args); return rejectNext ? Promise.reject(new Error('rpc refused')) : Promise.resolve(); },
      retryVoiceCacheAsync: (...args) => { calls.push(['RETRY'].concat(args)); return Promise.resolve(); }
    };

    // 7a. The request is armed with a watchdog (its own 30 s timeout + a grace period); firing it leaves the retry marker
    {
      const { bridge, log } = makeBridge();
      const timers = useFakeTimers();
      const id = await recordOnce();
      assert.strictEqual(calls.length, 1, 'the recording was sent once');
      assert.strictEqual(calls[0][1], 'QUJD', 'the audio goes along');
      assert.strictEqual(calls[0][2], 'audio/webm;codecs=opus');
      const dog = timers.find((t) => t.ms === 55000);
      assert.ok(dog, 'a watchdog is armed: 30 s request timeout + 5 s for the second stage + 20 s grace');
      assert.deepStrictEqual(log.replaced.at(-1).slice(1), [VI.buildRecordingAnchor(id), VI.buildTranscribingAnchor(id)], 'the recording marker became the transcribing marker');
      const realBodyAppend = global.document.body.appendChild;
      const realCreate7a = global.document.createElement;
      const appended7a = [];
      global.document.createElement = (tag) => createMockNode(tag, null);
      global.document.body.appendChild = (el) => { appended7a.push(el); };
      dog.fn();
      global.document.body.appendChild = realBodyAppend;
      global.document.createElement = realCreate7a;
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), VI.buildRescueAnchor(id)], 'after the watchdog the note holds the retry marker');
      const pill7a = appended7a.find((el) => el.id === 'voice-rescue-pill');
      assert.ok(pill7a, 'timeout mounts the rescue pill');
      assert.strictEqual(pill7a.children[0].textContent, 'T:voiceTranscribeTimeout', 'rescue pill shows timeout message');
      assert.notStrictEqual(log.messages.at(-1)[0], 'T:voiceTranscribeTimeout', 'no duplicate timeout toast when rescue pill is mounted');
      const replacedBefore = log.replaced.length;
      dog.fn();
      assert.strictEqual(log.replaced.length, replacedBefore, 'a second firing is harmless');

      // the answer that comes late still lands in the note, in place of the retry marker
      global.__onVoiceResult('voice_' + id, 'こんにちは', '', '');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildRescueAnchor(id), 'こんにちは'], 'a late result replaces the retry marker');
      restore();
    }

    // 7b. [再試行] after a watchdog sends the recording again from memory (no backend cache exists for it)
    {
      const { bridge, log } = makeBridge();
      const timers = useFakeTimers();
      calls = [];
      const id = await recordOnce();
      timers.find((t) => t.ms === 55000).fn();
      const editor = bridge.getActiveEditor();
      editor.value = 'x\n' + VI.buildRescueAnchor(id) + '\ny';
      editor.selectionStart = editor.value.indexOf('[再試行') + 3;
      assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), true, 'the click on [再試行] is handled');
      assert.strictEqual(calls.length, 2, 'the recording is sent again');
      assert.strictEqual(calls[1][0], 'voice_' + id);
      assert.strictEqual(calls[1][1], calls[0][1], 'with the same audio');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildRescueAnchor(id), VI.buildTranscribingAnchor(id)]);
      assert.ok(timers.filter((t) => t.ms === 55000).length >= 2, 'and it is watched again');
      global.__onVoiceResult('voice_' + id, 'ok', '', '');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), 'ok'], 'the answer replaces the transcribing marker');
      assert.ok(timers.filter((t) => t.ms === 55000).every((t) => t.cleared), 'every watchdog is cancelled once the answer is in');
      restore();
    }

    // 7c. A refused call (the bound function rejecting) does not strand the marker either
    {
      const { log } = makeBridge();
      useFakeTimers();
      calls = [];
      rejectNext = true;
      const realBodyAppend = global.document.body.appendChild;
      const realCreate7c = global.document.createElement;
      const appended7c = [];
      global.document.createElement = (tag) => createMockNode(tag, null);
      global.document.body.appendChild = (el) => { appended7c.push(el); };
      const id = await recordOnce();
      await tick();
      global.document.body.appendChild = realBodyAppend;
      global.document.createElement = realCreate7c;
      rejectNext = false;
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), VI.buildRescueAnchor(id)], 'the marker becomes the retry marker');
      const pill7c = appended7c.find((el) => el.id === 'voice-rescue-pill');
      assert.ok(pill7c, 'refused call mounts the rescue pill');
      assert.strictEqual(pill7c.children[0].textContent, 'T:voiceTranscribeUnavailable', 'rescue pill shows unavailable message');
      assert.notStrictEqual(log.messages.at(-1)[0], 'T:voiceTranscribeUnavailable', 'no duplicate unavailable toast when rescue pill is mounted');
      restore();
    }

    // 7d. An answer with an error but no cache path keeps the recording in memory for [再試行]
    {
      const { bridge, log } = makeBridge();
      const timers = useFakeTimers();
      calls = [];
      const id = await recordOnce();
      global.__onVoiceResult('voice_' + id, '', 'no speech', '');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), VI.buildRescueAnchor(id)]);
      assert.ok(timers.find((t) => t.ms === 55000).cleared, 'the watchdog is off once an answer (even a failure) is in');
      const editor = bridge.getActiveEditor();
      editor.value = VI.buildRescueAnchor(id);
      editor.selectionStart = editor.value.indexOf('[再試行') + 3;
      global.VoiceInput.handleEditorClick(editor, {});
      assert.strictEqual(calls.length, 2, 'the retry works from memory');
      restore();
    }

    // 7e. A marker no request waits for (the app was closed while it was pending) is cleaned up by a click in the note
    {
      const { bridge, log } = makeBridge();
      const editor = bridge.getActiveEditor();
      editor.value = 'top\n' + VI.buildTranscribingAnchor('zu6l') + '\nbottom';
      editor.selectionStart = 0;
      assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), false, 'the click itself is not consumed');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor('zu6l'), ''], 'a dead marker with nothing behind it is removed');
      assert.strictEqual(log.messages.at(-1)[0], 'T:voiceStaleRemoved');

      // ... turned into the retry marker when the backend still holds the recording
      global.__onVoiceResult('voice_qq11', '', 'boom', 'C:/cache/2026_qq11.webm');
      log.replaced.length = 0;
      editor.value = VI.buildTranscribingAnchor('qq11');
      global.VoiceInput.handleEditorClick(editor, {});
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor('qq11'), VI.buildRescueAnchor('qq11')]);
      assert.strictEqual(log.messages.at(-1)[0], 'T:voiceStaleRestored');

      // a request that is still running is left alone
      log.replaced.length = 0;
      const timers = useFakeTimers();
      calls = [];
      const live = await recordOnce();
      const before = log.replaced.length;
      editor.value = 'a ' + VI.buildTranscribingAnchor(live) + ' b';
      global.VoiceInput.handleEditorClick(editor, {});
      assert.strictEqual(log.replaced.length, before, 'a marker that is waiting for its answer stays');
      global.__onVoiceResult('voice_' + live, 'done', '', '');
      restore();

      // and text without any marker costs nothing
      const other = makeBridge();
      const plain = other.bridge.getActiveEditor();
      plain.value = 'just a note';
      assert.strictEqual(global.VoiceInput.handleEditorClick(plain, {}), false);
      assert.strictEqual(other.log.replaced.length, 0);
    }

    console.log('PASS: a transcription that never answers ends in a retry marker (watchdog, refused call, late answer, dead marker).');

    // 8. The second stage: what a dictation asks the backend for, and what its failure does to the note.
    const requestArg = (i) => JSON.parse(calls[i][3]);
    const selectIn = (editor, value, needle) => {
      editor.value = value;
      editor.selectionStart = value.indexOf(needle);
      editor.selectionEnd = editor.selectionStart + needle.length;
    };
    const NOTE = 'top\n- [ ] 買い物\nbottom';

    // 8a. On by default: the request carries the caret line and the selection, and the watchdog allows for the extra call.
    {
      const { bridge, log } = makeBridge({ getConfig: () => ({ voice: { refine: { model: 'm-x', timeoutSec: 7 } } }) });
      const timers = useFakeTimers();
      calls = [];
      selectIn(bridge.getActiveEditor(), NOTE, '買い物');
      const id = await recordOnce();
      assert.deepStrictEqual(requestArg(0).refine, { enabled: true, model: 'm-x', timeoutSec: 7 });
      assert.deepStrictEqual(requestArg(0).refineContext, { line: '- [ ] 買い物', selection: '買い物' });
      assert.ok(timers.find((t) => t.ms === 57000), 'watchdog = 30 s + 7 s refine + 20 s grace');

      global.__onVoiceResult('voice_' + id, '牛乳を買う', '', '', '', { refineApplied: true });
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), '牛乳を買う'], 'the rewrite replaces the marker');
      restore();
    }

    // 8a-guard. Fail-closed selection guard: selected Japanese text is restored and voiceEditFailed is shown
    //           when refineApplied is absent or false, even if refineErr is empty.
    for (const metaCase of [undefined, {}, { refineApplied: false }, { refineApplied: 'true' }]) {
      const { bridge, log } = makeBridge();
      useFakeTimers();
      calls = [];
      selectIn(bridge.getActiveEditor(), '議事録の要点をまとめる。', '議事録の要点をまとめる。');
      const id = await recordOnce();
      global.__onVoiceResult('voice_' + id, 'ここを箇条書きにして', '', '', '', metaCase);
      assert.deepStrictEqual(
        log.replaced.at(-1),
        ['tab-1', VI.buildTranscribingAnchor(id), '議事録の要点をまとめる。'],
        'original Japanese selection is restored when refineApplied is not strictly true (' + JSON.stringify(metaCase) + ')'
      );
      assert.strictEqual(log.messages.at(-1)[0], 'T:voiceEditFailed', 'voiceEditFailed toast is shown on fail-closed restore');
      restore();
    }

    // 8a-ok. Selected Japanese text is rewritten only when refineApplied === true and refineErr is empty.
    {
      const { bridge, log } = makeBridge();
      useFakeTimers();
      calls = [];
      selectIn(bridge.getActiveEditor(), '議事録の要点をまとめる。', '議事録の要点をまとめる。');
      const id = await recordOnce();
      global.__onVoiceResult('voice_' + id, '- 議事録の要点をまとめる', '', '', '', { refineApplied: true });
      assert.deepStrictEqual(
        log.replaced.at(-1),
        ['tab-1', VI.buildTranscribingAnchor(id), '- 議事録の要点をまとめる'],
        'rewritten Japanese text replaces the marker when refineApplied is true'
      );
      assert.ok(!log.messages.some((m) => m[0] === 'T:voiceEditFailed'), 'no error toast on successful rewrite');
      restore();
    }

    // 8b. A spoken rewrite that fails puts the selection back; it never inserts the instruction it heard.
    {
      const { bridge, log } = makeBridge();
      useFakeTimers();
      calls = [];
      selectIn(bridge.getActiveEditor(), NOTE, '買い物');
      const id = await recordOnce();
      global.__onVoiceResult('voice_' + id, 'えーともっと丁寧に', '', '', '推敲が5秒以内に終わりませんでした');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), '買い物'], 'the original selection is restored');
      assert.strictEqual(log.messages.at(-1)[0], 'T:voiceEditFailed');
      restore();
    }

    // 8c. A plain dictation whose second stage failed keeps the transcript as spoken, and says so.
    {
      const { bridge, log } = makeBridge();
      useFakeTimers();
      calls = [];
      bridge.getActiveEditor().value = 'memo ';
      bridge.getActiveEditor().selectionStart = bridge.getActiveEditor().selectionEnd = 5;
      const id = await recordOnce();
      assert.deepStrictEqual(requestArg(0).refineContext, { line: 'memo ', selection: '' });
      global.__onVoiceResult('voice_' + id, ' えーと明日 ', '', '', 'Gemini APIエラー (500)');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), 'えーと明日']);
      assert.strictEqual(log.messages.at(-1)[0], 'T:voiceRefineFailed');
      restore();
    }

    // 8d. Raw dictation (the shortcut's opts, or the setting off) skips the stage and sends none of the editor's text;
    //     a selection is then replaced by the transcript as it always was.
    for (const mode of ['raw shortcut', 'setting off']) {
      const overrides = mode === 'raw shortcut' ? {} : { getConfig: () => ({ voice: { refine: { enabled: false } } }) };
      const { bridge, log } = makeBridge(overrides);
      useFakeTimers();
      calls = [];
      selectIn(bridge.getActiveEditor(), NOTE, '買い物');
      const id = await recordOnce(mode === 'raw shortcut' ? { raw: true } : undefined);
      assert.strictEqual(requestArg(0).refine.enabled, false, mode);
      assert.ok(!('refineContext' in requestArg(0)), mode + ': no editor text leaves the app');
      assert.strictEqual(log.inserted.length >= 1, true);
      global.__onVoiceResult('voice_' + id, 'えーと', '', '', '');
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildTranscribingAnchor(id), 'えーと'], mode + ': the transcript replaces the marker');
      restore();
    }

    // 8e. Cancelling a spoken rewrite gives the selection back; cancelling a plain dictation leaves nothing.
    {
      const { bridge, log } = makeBridge();
      useFakeTimers();
      selectIn(bridge.getActiveEditor(), NOTE, '買い物');
      await VI.start();
      const anchor = log.inserted.at(-1);
      global.VoiceInput.abort();
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', anchor, '買い物'], 'ESC restores the selected text');

      bridge.getActiveEditor().selectionStart = bridge.getActiveEditor().selectionEnd = 3;
      await VI.start();
      global.VoiceInput.abort();
      assert.strictEqual(log.replaced.at(-1)[2], '', 'no selection, nothing to restore');
      restore();
    }

    // 8f. A rewrite that could not even be transcribed keeps its selection through [再試行] and [破棄].
    {
      const { bridge, log } = makeBridge();
      useFakeTimers();
      calls = [];
      const editor = bridge.getActiveEditor();
      selectIn(editor, NOTE, '買い物');
      const id = await recordOnce();
      global.__onVoiceResult('voice_' + id, '', 'no speech', '');
      editor.value = VI.buildRescueAnchor(id);
      editor.selectionStart = editor.value.indexOf('[再試行') + 3;
      global.VoiceInput.handleEditorClick(editor, {});
      assert.strictEqual(calls.length, 2);
      assert.deepStrictEqual(requestArg(1).refineContext, { line: '- [ ] 買い物', selection: '買い物' }, 'the retry is the same rewrite');

      global.__onVoiceResult('voice_' + id, '', 'no speech again', '');
      editor.value = VI.buildRescueAnchor(id);
      editor.selectionStart = editor.value.indexOf('[破棄]') + 2;
      global.VoiceInput.handleEditorClick(editor, {});
      await tick();
      assert.deepStrictEqual(log.replaced.at(-1), ['tab-1', VI.buildRescueAnchor(id), '買い物'], 'discarding the marker restores the selection');
      restore();
    }

    // 8g. A selection too big for the model is refused before the microphone is touched (unless the dictation is raw).
    {
      const { bridge, log } = makeBridge();
      let asked = 0;
      setNavigator({ mediaDevices: { getUserMedia: () => { asked++; return Promise.resolve({ getTracks: () => [{ stop() {} }] }); } } });
      const editor = bridge.getActiveEditor();
      editor.value = 'x'.repeat(VI.MAX_EDIT_SELECTION + 1);
      editor.selectionStart = 0;
      editor.selectionEnd = editor.value.length;
      await VI.start();
      assert.strictEqual(asked, 0);
      assert.strictEqual(log.messages.at(-1)[0], 'T:voiceEditTooLong');
      assert.strictEqual(log.inserted.length, 0);
      await VI.start({ raw: true });
      assert.strictEqual(asked, 1, 'a raw dictation has no such limit');
      global.VoiceInput.abort();
      setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });
    }

    global.FileReader = realReader;
    console.log('PASS: the second stage (request shape, raw mode, failed rewrite restores the selection, cancel, retry, discard, size limit).');
  }

  // 9. Meeting recording (mic + the sound this PC plays): recorded by the backend, no MediaRecorder here; the transcript comes
  // back through __onVoiceResult like a dictation, but without the second stage.
  {
    const cfg = { voice: { includeSystemAudio: true, refine: { enabled: true } } };
    const { log } = makeBridge({ getConfig: () => cfg });
    const calls = [];
    global.backend = {
      startMeetingRecording: (id, mic) => { calls.push(['start', id, mic]); return Promise.resolve(JSON.stringify({ microphone: true, system: true })); },
      stopMeetingRecordingAsync: (id, json) => { calls.push(['stop', id, JSON.parse(json)]); return Promise.resolve(); },
      abortMeetingRecording: (id) => { calls.push(['abort', id]); }
    };
    let micAsked = 0;
    setNavigator({ mediaDevices: { getUserMedia: () => { micAsked++; return Promise.resolve({ getTracks: () => [] }); } } });
    global.MediaRecorder = function () {};
    const states = [];
    VI.onStateChange((recording) => states.push(recording));

    await VI.start();
    assert.strictEqual(micAsked, 0, 'the page never opens the microphone itself: the backend records both sources');
    assert.strictEqual(calls[0][0], 'start');
    assert.ok(/^voice_[a-z0-9]{4}$/.test(calls[0][1]), 'the request id is voice_<id>: ' + calls[0][1]);
    assert.strictEqual(calls[0][2], true, 'the microphone is part of it');
    assert.strictEqual(log.inserted.length, 1, 'a recording marker goes into the note');
    assert.strictEqual(global.VoiceInput.isRecording(), true);
    assert.deepStrictEqual(states, [true]);

    // a second press while recording is the stop
    global.VoiceInput.toggle();
    const stopCall = calls.find((c) => c[0] === 'stop');
    assert.ok(stopCall, 'stopping hands the recording to the backend');
    assert.strictEqual(stopCall[1], calls[0][1], 'the same request id');
    assert.strictEqual(stopCall[2].refine, undefined, 'a meeting is not fitted to the current line: no second stage');
    assert.strictEqual(stopCall[2].timeout, 300, 'meeting batch recording uses 300s timeout');
    assert.strictEqual(global.VoiceInput.isRecording(), false);
    assert.deepStrictEqual(states, [true, false]);
    assert.strictEqual(log.replaced.length, 1, 'the recording marker became the "transcribing" marker');
    assert.ok(/⦅文字起こし中\.\.\. \[id:[a-z0-9]{4}\]⦆/.test(log.replaced[0][2]), log.replaced[0][2]);

    // the transcript lands where the marker is
    global.__onVoiceResult(stopCall[1], '会議のまとめ', '', '', '');
    assert.strictEqual(log.replaced.length, 2);
    assert.strictEqual(log.replaced[1][2], '会議のまとめ');

    // Esc during a meeting throws the recording away and removes the marker
    await VI.start();
    const startedAgain = calls.filter((c) => c[0] === 'start').length;
    assert.strictEqual(startedAgain, 2);
    global.VoiceInput.abort();
    assert.ok(calls.some((c) => c[0] === 'abort' && c[1] === calls.filter((x) => x[0] === 'start')[1][1]), 'the backend is told to drop the recording');
    assert.strictEqual(global.VoiceInput.isRecording(), false);
    assert.strictEqual(log.replaced.at(-1)[2], '', 'the marker is removed');

    // a failed transcription: no retry marker (the audio is on disk, not in the page), the marker goes and the error is shown
    await VI.start();
    global.VoiceInput.toggle();
    const failStop = calls.filter((c) => c[0] === 'stop')[1];
    const before = log.messages.length;
    global.__onVoiceResult(failStop[1], '', '文字起こしに失敗しました（録音は C:/x に残っています）', '', '');
    assert.strictEqual(log.replaced.at(-1)[2], '', 'the transcribing marker is taken out');
    assert.ok(log.messages.length > before && /T:voiceTranscribeFailed/.test(String(log.messages.at(-1)[0])), 'and the failure is reported');

    // a failed transcription with cachePath keeps partial text + rescue marker and retries using the batch profile (300s, no refine)
    {
      const prevBridge = global.SykiBridge;
      const prevVP = global.VoiceProfiles;
      global.VoiceProfiles = require('./voice_profiles.js');
      try {
        const retryCalls = [];
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        const partialLog = [];
        const rescueBridge = {
          t: (key) => 'T:' + key,
          showMessage: () => {},
          isEditorVisible: () => true,
          getActiveEditor: () => editor,
          getTabIdForEditor: () => 'tab-m',
          insertTextWithUndo: (text) => { editor.value += text; },
          replaceAnchor: (tabId, from, to) => {
            partialLog.push([tabId, from, to]);
            if (!editor.value.includes(from)) return false;
            editor.value = editor.value.split(from).join(to);
            return true;
          },
          getConfig: () => ({
            voice: {
              includeSystemAudio: true,
              refine: { enabled: true },
              realtime: { engine: 'gemini', model: 'gemini-3.5-transcribe' },
              batch: { engine: 'gemini', model: 'qwen3-omni', apiStyle: 'openai' }
            }
          })
        };
        global.SykiBridge = rescueBridge;
        global.backend.retryVoiceCacheAsync = (reqId, path, json) => {
          retryCalls.push([reqId, path, JSON.parse(json)]);
          return Promise.resolve();
        };

        await VI.start();
        global.VoiceInput.toggle();
        const partialStop = calls.filter((c) => c[0] === 'stop')[2];
        const partialId = VI.idFromReqId(partialStop[1]);
        const cachePath = 'voice_cache/meeting-20261119-195000.wav';
        global.__onVoiceResult(partialStop[1], '区間1の結果', '文字起こしに失敗しました（2/3 つ目の区間）', cachePath, '');

        const expectedRescue = VI.buildRescueAnchor(partialId);
        assert.strictEqual(partialLog.at(-1)[2], '区間1の結果\n\n' + expectedRescue, 'partial result and rescue marker are placed in the note');
        assert.ok(editor.value.includes('区間1の結果\n\n' + expectedRescue));

        const retryToken = '[再試行(id:' + partialId + ')]';
        const clickPos = editor.value.indexOf(retryToken) + 2;
        editor.selectionStart = clickPos;
        editor.selectionEnd = clickPos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true, 'clicking [再試行] triggers meeting retry');
        assert.strictEqual(retryCalls.length, 1, 'retryVoiceCacheAsync was called');
        assert.strictEqual(retryCalls[0][1], cachePath);
        assert.strictEqual(retryCalls[0][2].timeout, 300, 'meeting retry uses 300s timeout');
        assert.strictEqual(retryCalls[0][2].refine, undefined, 'meeting retry skips second stage refine');
        assert.strictEqual(retryCalls[0][2].apiStyle, 'openai', 'meeting retry uses batch profile settings');

        global.__onVoiceResult(retryCalls[0][0], '区間1の結果\n区間2と3の結果', '', '', '');
        assert.strictEqual(editor.value, '区間1の結果\n区間2と3の結果', 'full-file retry replaces prior partial text and waiting marker without duplication');
        const savedAfterSuccess = JSON.parse(global.localStorage.getItem('syki_voice_cache_v1') || '{}');
        assert.strictEqual(savedAfterSuccess[partialId], undefined, 'rescue cache entry is cleared on final success');
      } finally {
        global.SykiBridge = prevBridge;
        global.VoiceProfiles = prevVP;
      }
    }

    // the backend cannot start it (no device): say so, leave the note alone, stay idle
    global.backend.startMeetingRecording = () => Promise.reject(new Error('no audio device'));
    const insertedBefore = log.inserted.length;
    await VI.start();
    assert.strictEqual(log.inserted.length, insertedBefore, 'no marker for a recording that did not start');
    assert.ok(log.messages.some((m) => /T:voiceMeetingFailed/.test(String(m[0]))), 'the start failure is reported');
    assert.strictEqual(global.VoiceInput.isRecording(), false);

    // the switch off: the ordinary microphone path, untouched
    cfg.voice.includeSystemAudio = false;
    global.MediaRecorder = SilentWebmRecorder;
    await VI.start();
    assert.strictEqual(micAsked, 1, 'with the switch off the microphone is opened by the page as before');
    global.VoiceInput.abort();
    VI.onStateChange(null);
    console.log('PASS: meeting recording (backend records mic + playback sound, no page microphone, no second stage, abort, failures) and the switch off leaves the old path alone.');
  }

  // 10. The recording shows in the status bar: one real button (red blinking dot, time, what is recorded, Stop); a click stops it.
  {
    const host = createRecordingHost(true);
    const realGet = global.document.getElementById;
    global.document.getElementById = (id) => (id === 'stat-recording' ? host : null);
    const cfg = { voice: { includeSystemAudio: false } };
    const { log } = makeBridge({ getConfig: () => cfg });
    global.MediaRecorder = SilentWebmRecorder;
    global.backend = {};
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    await VI.start();
    assert.strictEqual(host.classes.has('hidden'), false, 'the item is shown while recording');
    assert.strictEqual(host.part('.rec-label').textContent, '');
    assert.strictEqual(host.part('.rec-stop').title, 'T:voiceStopTitle');
    assert.strictEqual(host.part('.rec-stop').attrs['aria-label'], 'T:voiceStopLabel');
    assert.strictEqual(host.part('.rec-mode').textContent, '', 'a plain dictation has no mode tag');
    assert.strictEqual(host.part('.rec-time').textContent, '0:00');
    assert.strictEqual(host.title, 'T:voiceStatusTitle');
    let prevented = 0;
    host.listeners.mousedown.forEach((fn) => fn({ preventDefault() { prevented++; } }));
    assert.strictEqual(prevented, 1, 'pressing it keeps the focus in the note');
    assert.strictEqual(global.VoiceInput.isRecording(), true);
    const splitBtn = host.part('.rec-split');
    assert.strictEqual(splitBtn.title, 'T:voiceSplitTitle');
    let stoppedParent = false;
    splitBtn.listeners.click.forEach((fn) => fn({ stopPropagation() { stoppedParent = true; } }));
    assert.strictEqual(stoppedParent, true, 'split click does not bubble to stop');
    assert.strictEqual(global.VoiceInput.isRecording(), true, 'split keeps recording active');
    assert.strictEqual(host.classes.has('hidden'), false, 'status bar stays visible after split');
    const stopBtn = host.part('.rec-stop');
    let stopPrevented = 0;
    let stopMousedownStopped = false;
    stopBtn.listeners.mousedown.forEach((fn) => fn({ preventDefault() { stopPrevented++; }, stopPropagation() { stopMousedownStopped = true; } }));
    assert.strictEqual(stopPrevented, 1, 'pressing .rec-stop keeps focus in the note');
    assert.strictEqual(stopMousedownStopped, true, '.rec-stop mousedown stops propagation');
    let stopClickStopped = false;
    stopBtn.listeners.click.forEach((fn) => fn({ stopPropagation() { stopClickStopped = true; } }));
    assert.strictEqual(stopClickStopped, true, '.rec-stop click does not bubble to host');
    assert.strictEqual(global.VoiceInput.isRecording(), false, 'a direct .rec-stop click stops the recording');
    assert.strictEqual(host.classes.has('hidden'), true, 'and the item goes away');
    await VI.start();
    assert.strictEqual(host.classes.has('hidden'), false);
    assert.strictEqual((host.listeners.click || []).length, 0, '#stat-recording host must not attach a click-to-stop listener');
    (host.listeners.click || []).forEach((fn) => fn({}));
    assert.strictEqual(global.VoiceInput.isRecording(), true, 'clicking #stat-recording outside .rec-stop does not stop recording');
    assert.strictEqual(host.classes.has('hidden'), false, 'the item stays visible after clicking the non-button host area');
    stopBtn.listeners.click.forEach((fn) => fn({ stopPropagation() {} }));
    assert.strictEqual(global.VoiceInput.isRecording(), false, 'clicking .rec-stop stops the recording');
    assert.strictEqual(host.classes.has('hidden'), true, 'and the item goes away');
    assert.ok(log.replaced.length >= 2);

    // Esc (abort) hides it too, and a meeting names what is recorded
    await VI.start();
    assert.strictEqual(host.classes.has('hidden'), false);
    global.VoiceInput.abort();
    assert.strictEqual(host.classes.has('hidden'), true, 'an abort hides it');
    cfg.voice.includeSystemAudio = true;
    global.backend = {
      startMeetingRecording: () => Promise.resolve(JSON.stringify({ microphone: true, system: true })),
      stopMeetingRecordingAsync: () => Promise.resolve(),
      abortMeetingRecording: () => {}
    };
    await VI.start();
    assert.strictEqual(host.part('.rec-mode').textContent, 'T:voiceMeetingTag', 'a meeting says "Playback + mic"');
    global.VoiceInput.abort();
    assert.strictEqual(host.classes.has('hidden'), true);
    global.document.getElementById = realGet;
    console.log('PASS: the recording indicator lives in the status bar (shown, stop by click, hidden on stop/abort, meeting tag).');
  }

  {
    // Fallback editor when getActiveEditor returns null
    let fallbackFocused = false;
    const fallbackEditor = {
      tagName: 'TEXTAREA',
      id: 'editor',
      value: 'existing text',
      selectionStart: 0,
      selectionEnd: 0,
      focus: () => { fallbackFocused = true; }
    };
    const realGet = global.document.getElementById;
    global.document.getElementById = (id) => (id === 'editor' ? fallbackEditor : realGet(id));
    const origGetActive = global.SykiBridge.getActiveEditor;
    global.SykiBridge.getActiveEditor = () => null;

    global.backend = {
      startMeetingRecording: () => Promise.resolve(JSON.stringify({ microphone: true, system: true })),
      stopMeetingRecordingAsync: () => Promise.resolve(),
      abortMeetingRecording: () => {}
    };

    await VI.start();
    assert.strictEqual(fallbackFocused, true, 'fallback #editor is focused when getActiveEditor is null');
    global.VoiceInput.abort();

    // And if neither exists, it toasts voiceNeedsEditor instead of silently doing nothing
    global.document.getElementById = () => null;
    let toasted = null;
    const origShow = global.SykiBridge.showMessage;
    global.SykiBridge.showMessage = (msg) => { toasted = msg; };
    await VI.start();
    assert.strictEqual(toasted, 'T:voiceNeedsEditor', 'toasts voiceNeedsEditor when no editor can be found');

    global.SykiBridge.showMessage = origShow;
    global.SykiBridge.getActiveEditor = origGetActive;
    global.document.getElementById = realGet;
    console.log('PASS: getActiveEditor fallback to #editor and voiceNeedsEditor toast when no editor exists.');
  }

  // 11. A11y.announce fires on discrete recording transitions (start, split, stop, abort), never on timer ticks.
  {
    const announced = [];
    const prevA11y = global.A11y;
    const realSetInterval = global.setInterval;
    const realClearInterval = global.clearInterval;
    const intervals = [];
    global.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
    global.clearInterval = () => {};
    global.A11y = {
      announce: (msg, politeness) => { announced.push([msg, politeness]); }
    };

    try {
      makeBridge();
      global.MediaRecorder = OpusRecorder;
      global.Blob = function (parts, opts) { this.parts = parts; this.type = opts && opts.type; };
      global.backend = {};
      setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

      await VI.start();
      assert.deepStrictEqual(announced, [['T:voiceAnnounceStart', 'polite']], 'announces recording start');

      // Simulate 3 elapsed-time ticks (1000ms timer) - must NOT trigger any announcements
      const timerEntry = intervals.find((i) => i.ms === 1000);
      assert.ok(timerEntry, '1s elapsed timer should be registered');
      timerEntry.fn();
      timerEntry.fn();
      timerEntry.fn();
      assert.strictEqual(announced.length, 1, '1-second timer ticks must not trigger A11y.announce');

      // Split and continue
      global.VoiceInput.splitAndContinue();
      assert.deepStrictEqual(announced.at(-1), ['T:voiceAnnounceSplit', 'polite'], 'announces recording split');

      // Normal stop
      global.VoiceInput.toggle();
      assert.deepStrictEqual(announced.at(-1), ['T:voiceAnnounceStop', 'polite'], 'announces recording stop');

      // Start again and abort
      await VI.start();
      assert.deepStrictEqual(announced.at(-1), ['T:voiceAnnounceStart', 'polite']);
      global.VoiceInput.abort();
      assert.deepStrictEqual(announced.at(-1), ['T:voiceAnnounceAbort', 'polite'], 'announces recording abort');
    } finally {
      global.A11y = prevA11y;
      global.setInterval = realSetInterval;
      global.clearInterval = realClearInterval;
    }
    console.log('PASS: A11y.announce fires on start, split, stop, and abort without firing on 1s timer ticks.');
  }

  // 12. Shared pre-flight speech check blocks unconfigured dictation, meeting, and BarVoice before opening any audio device.
  {
    const BarVoice = require('./bar_voice.js');
    // Direct checkSpeechPreflight assertions
    const cloudUnconfigured = await VI.checkSpeechPreflight(
      VI.resolveVoiceConfig({ voice: { engine: 'gemini', apiKey: '' } }),
      { getSpeechStatus: () => JSON.stringify({ available: false, local: { ready: false } }) }
    );
    assert.strictEqual(cloudUnconfigured.ready, false);
    assert.strictEqual(cloudUnconfigured.kind, 'cloud');

    const localUnconfigured = await VI.checkSpeechPreflight(
      { engine: 'whisper-local', whisper: { cloudFallback: false }, apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com' },
      { getSpeechStatus: () => JSON.stringify({ available: false, local: { ready: false, reason: 'model missing' } }) }
    );
    assert.strictEqual(localUnconfigured.ready, false);
    assert.strictEqual(localUnconfigured.kind, 'local');

    const localReady = await VI.checkSpeechPreflight(
      { engine: 'whisper-local', whisper: { cloudFallback: false }, apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com' },
      { getSpeechStatus: () => JSON.stringify({ available: true, local: { ready: true } }) }
    );
    assert.strictEqual(localReady.ready, true);

    const cloudReady = await VI.checkSpeechPreflight(
      VI.resolveVoiceConfig({ voice: { apiKey: 'AIza-test-key' } }),
      { getSpeechStatus: () => JSON.stringify({ available: false, local: { ready: false } }) }
    );
    assert.strictEqual(cloudReady.ready, true);

    // VoiceInput.start never calls getUserMedia when unconfigured and shows inline setup banner
    const banners = [];
    let micCalls = 0;
    makeBridge({
      getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: '' } }),
      showVoiceBanner: (opts) => banners.push(opts),
      hideVoiceBanner: () => {}
    });
    global.backend = {
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: false, local: { ready: false } }))
    };
    setNavigator({ mediaDevices: { getUserMedia: () => { micCalls++; return Promise.resolve({ getTracks: () => [{ stop() {} }] }); } } });
    global.MediaRecorder = function () {};
    await VI.start();
    assert.strictEqual(micCalls, 0, 'getUserMedia must never be called when speech setup is incomplete');
    assert.strictEqual(banners.length, 1, 'inline setup banner shown');
    assert.strictEqual(banners[0].kind, 'setup');
    assert.strictEqual(banners[0].showInstallLocal, true);
    assert.strictEqual(banners[0].showSettings, true);

    // BarVoice.start never calls getUserMedia when unconfigured and invokes onSetupNeeded
    let barMicCalls = 0;
    const barSetupEvents = [];
    const makeTrackedEl = (tag) => createMockNode(tag || 'div', null);
    const fakeDoc = { createElement: (tag) => makeTrackedEl(tag) };
    const barRow = makeTrackedEl();
    barRow.parentNode = makeTrackedEl();
    const bv = BarVoice.create({
      document: fakeDoc,
      window: global,
      navigator: { mediaDevices: { getUserMedia: () => { barMicCalls++; return Promise.resolve({ getTracks: () => [] }); } } },
      VoiceInput: global.VoiceInput,
      MediaRecorder: function () {},
      getConfig: () => ({ voice: { apiKey: '' } }),
      getBackend: () => ({
        transcribeAudioAsync: () => Promise.resolve(),
        getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: false, local: { ready: false } }))
      }),
      t: (k) => 'T:' + k,
      onSetupNeeded: (pf) => barSetupEvents.push(pf)
    });
    bv.attach('ask', { input: makeTrackedEl(), row: barRow, send: makeTrackedEl() });
    bv.toggle('ask');
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(barMicCalls, 0, 'BarVoice must never call getUserMedia when unconfigured');
    assert.strictEqual(barSetupEvents.length, 1, 'BarVoice triggers onSetupNeeded');
    assert.strictEqual(barSetupEvents[0].ready, false);
    console.log('PASS: shared pre-flight speech check blocks VoiceInput and BarVoice before opening audio devices.');
  }

  // 13. Meeting no-mic warning persists inside #stat-recording and inline banner; failure shows Check audio devices banner.
  {
    const host = createRecordingHost(true);
    const realGet = global.document.getElementById;
    global.document.getElementById = (id) => (id === 'stat-recording' ? host : null);
    const banners = [];
    const hiddenBanners = [];
    makeBridge({
      getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'AIza-key' } }),
      showVoiceBanner: (o) => banners.push(o),
      hideVoiceBanner: (k) => hiddenBanners.push(k)
    });
    global.backend = {
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      startMeetingRecording: () => Promise.resolve({ loopback: true, microphone: false, loopbackError: '', microphoneError: 'no mic' }),
      abortMeetingRecording: () => {}
    };
    await VI.start();
    assert.strictEqual(host.classes.has('hidden'), false);
    assert.strictEqual(host.classes.has('is-warning'), true, 'recording bar marks warning state');
    assert.strictEqual(host.part('.rec-warn').textContent, 'T:voiceMeetingNoMic', 'voiceMeetingNoMic is surfaced inside recording indicator');
    assert.strictEqual(banners.at(-1).kind, 'meeting-no-mic', 'inline meeting-no-mic banner shown');
    global.VoiceInput.abort();
    assert.strictEqual(host.classes.has('is-warning'), false, 'warning state cleared on abort');
    assert.strictEqual(host.part('.rec-warn').textContent, '', 'warning text cleared on abort');
    assert.ok(hiddenBanners.includes('meeting-no-mic'), 'inline meeting-no-mic banner hidden on abort');

    // Both WASAPI streams fail -> error banner with Check audio devices, stays idle
    global.backend.startMeetingRecording = () => Promise.reject(new Error('WASAPI audio capture failed'));
    await VI.start();
    assert.strictEqual(global.VoiceInput.isRecording(), false);
    assert.strictEqual(banners.at(-1).kind, 'meeting-error');
    assert.strictEqual(banners.at(-1).showCheckAudio, true);
    global.document.getElementById = realGet;
    console.log('PASS: meeting no-mic warning persists in recording bar and total WASAPI failure shows Check audio devices banner.');
  }

  // 14. Failed transcription displays floating rescue pill (Retry/Save audio/Discard/Voice Settings) and Voice Settings toast action.
  {
    const realCreate = global.document.createElement;
    const realBody = global.document.body;
    const appended = [];
    const makeNode = (tag) => {
      const node = {
        tag, id: '', className: '', textContent: '', type: '', attrs: {}, children: [], listeners: {}, parentNode: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
        appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
        removeChild(child) { child.parentNode = null; this.children = this.children.filter((c) => c !== child); }
      };
      return node;
    };
    global.document.createElement = (tag) => makeNode(tag);
    global.document.body = {
      appendChild(el) { el.parentNode = this; appended.push(el); return el; },
      removeChild(el) { el.parentNode = null; const i = appended.indexOf(el); if (i >= 0) appended.splice(i, 1); }
    };

    const toastCalls = [];
    let settingsOpened = 0;
    const retried = [];
    makeBridge({
      getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: 'AIza-key' } }),
      showMessage: (text, ms, opts) => toastCalls.push({ text, ms, opts }),
      openVoiceSettings: () => { settingsOpened++; }
    });
    const installSimpleWebmRecorder = () => {
      global.MediaRecorder = SilentWebmRecorder;
      global.Blob = function (parts, opts) { this.parts = parts; this.type = opts && opts.type; };
      global.FileReader = function () {
        this.readAsDataURL = () => {
          this.result = 'data:audio/webm;base64,AAAA';
          if (this.onload) this.onload();
        };
      };
    };
    installSimpleWebmRecorder();
    let lastReqId = '';
    global.backend = {
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      transcribeAudioAsync: (reqId) => { lastReqId = reqId; return Promise.resolve(); },
      retryVoiceCacheAsync: (reqId, path) => { retried.push([reqId, path]); return Promise.resolve(); }
    };
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    await VI.start();
    global.VoiceInput.toggle();
    await tick();
    global.__onVoiceResult(lastReqId, '', 'network timeout', 'C:/cache/rec.wav', '');

    const pill = appended.find((el) => el.id === 'voice-rescue-pill');
    assert.ok(pill, 'floating rescue pill is mounted on transcription failure');
    assert.strictEqual(pill.children[0].textContent, 'T:voiceTranscribeFailed', 'rescue pill shows the failure reason directly');
    const buttons = pill.children[1].children;
    assert.deepStrictEqual(
      buttons.slice(0, 4).map((b) => b.textContent),
      ['T:voiceRescueRetry', 'T:voiceRescueKeep', 'T:voiceRescueDiscard', 'T:voiceOpenSettings'],
      'rescue pill offers Retry, Save audio, Discard, and Voice Settings buttons'
    );
    const failToast = toastCalls.find((c) => c.text === 'T:voiceTranscribeFailed');
    assert.strictEqual(failToast, undefined, 'no duplicate voiceTranscribeFailed toast is shown when rescue pill is mounted');

    // Click Voice Settings in pill
    buttons[3].listeners.click[0]({ stopPropagation() {} });
    assert.strictEqual(settingsOpened, 1);

    // Click Retry in pill -> calls retryVoiceCacheAsync and removes pill
    const retryTimers = useFakeTimers();
    buttons[0].listeners.click[0]({ stopPropagation() {} });
    assert.strictEqual(retried.length, 1, 'clicking Retry in floating pill retries cached audio');
    assert.strictEqual(retried[0][1], 'C:/cache/rec.wav');
    assert.strictEqual(appended.find((el) => el.id === 'voice-rescue-pill'), undefined, 'pill hides after retry');
    retryTimers.length = 0;
    restore();

    global.document.createElement = realCreate;
    global.document.body = realBody;
    console.log('PASS: failed transcription shows consolidated floating rescue pill without duplicate toast.');
  }

  // 15. Floating rescue pill focus restoration on Retry, Keep, Discard, Close, Escape, IME guard, and Settings focus preservation.
  {
    const A11y = require('./a11y.js');
    const prevA11y = global.A11y;
    const realCreate = global.document.createElement;
    const realBody = global.document.body;
    const realGetById = global.document.getElementById;
    const realActive = global.document.activeElement;

    const byId = {};
    const makeNode = (tag, id) => {
      const node = {
        tag, tagName: String(tag || 'DIV').toUpperCase(), id: id || '', className: '', textContent: '', type: '',
        disabled: false, isConnected: true, attrs: {}, children: [], listeners: {}, parentNode: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
        removeEventListener(type, fn) { if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((f) => f !== fn); },
        appendChild(child) { child.parentNode = this; child.isConnected = true; this.children.push(child); if (child.id) byId[child.id] = child; return child; },
        removeChild(child) { child.parentNode = null; child.isConnected = false; this.children = this.children.filter((c) => c !== child); },
        contains(other) {
          let cur = other;
          while (cur) { if (cur === this) return true; cur = cur.parentNode; }
          return false;
        },
        focus() { global.document.activeElement = this; },
        dispatch(type, ev) {
          const event = Object.assign({
            target: this, key: '', code: '', isComposing: false, keyCode: 0,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; }
          }, ev || {});
          (this.listeners[type] || []).slice().forEach((fn) => fn(event));
          return event;
        }
      };
      if (id) byId[id] = node;
      return node;
    };

    const body = makeNode('body', '');
    const editor = makeNode('textarea', 'editor');
    const openerBtn = makeNode('button', 'btn-voice-trigger');
    const settingsField = makeNode('input', 'cfg-voice-model');
    body.appendChild(editor);
    body.appendChild(openerBtn);
    body.appendChild(settingsField);

    global.A11y = A11y;
    global.document.createElement = (tag) => makeNode(tag, '');
    global.document.body = body;
    global.document.getElementById = (id) => byId[id] || null;

    let lastReqId = '';
    makeBridge({
      getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: 'AIza-key' } }),
      openVoiceSettings: () => { settingsField.focus(); }
    });
    global.MediaRecorder = SilentWebmRecorder;
    global.Blob = function (parts, opts) { Object.assign(this, { parts, type: opts && opts.type }); };
    global.FileReader = function () {
      this.readAsDataURL = () => { this.result = 'data:audio/webm;base64,AAAA'; this.onload && this.onload(); };
    };
    global.backend = {
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      transcribeAudioAsync: (reqId) => { lastReqId = reqId; return Promise.resolve(); },
      retryVoiceCacheAsync: () => Promise.resolve(),
      saveVoiceCacheAs: () => Promise.resolve('saved.wav'),
      discardVoiceCache: () => Promise.resolve()
    };
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    async function mountFailedPill(opener) {
      opener.focus();
      await VI.start();
      global.VoiceInput.toggle();
      await tick();
      global.__onVoiceResult(lastReqId, '', 'network timeout', 'C:/cache/rec.wav', '');
      const pill = body.children.find((el) => el.id === 'voice-rescue-pill');
      assert.ok(pill, 'rescue pill must mount on transcription failure');
      assert.strictEqual(global.document.activeElement, opener, 'mounting rescue pill must not steal focus');
      return { pill, buttons: pill.children[1].children };
    }

    // Retry, Keep, Discard, Close all remove the pill and restore focus to opener
    useFakeTimers();
    for (const [idx, label] of [[0, 'Retry'], [1, 'Keep'], [2, 'Discard'], [4, 'Close']]) {
      const { pill, buttons } = await mountFailedPill(openerBtn);
      buttons[idx].focus();
      buttons[idx].listeners.click[0]({ stopPropagation() {} });
      assert.strictEqual(body.children.find((el) => el.id === 'voice-rescue-pill'), undefined, `${label} removes rescue pill`);
      assert.strictEqual(global.document.activeElement, openerBtn, `${label} restores focus to opener (never body)`);
      assert.strictEqual((pill.listeners.keydown || []).length, 0, `${label} destroys keydown listener`);
    }
    restore();

    // Escape dismisses pill (ignoring IME) and falls back to #editor when opener is disconnected
    {
      const { pill, buttons } = await mountFailedPill(openerBtn);
      openerBtn.isConnected = false;
      buttons[4].focus();
      pill.dispatch('keydown', { key: 'Escape', isComposing: true });
      assert.ok(body.children.find((el) => el.id === 'voice-rescue-pill'), 'IME composing Escape must not dismiss rescue pill');
      const escEv = pill.dispatch('keydown', { key: 'Escape' });
      assert.strictEqual(escEv.defaultPrevented, true);
      assert.strictEqual(body.children.find((el) => el.id === 'voice-rescue-pill'), undefined, 'Escape removes rescue pill');
      assert.strictEqual(global.document.activeElement, editor, 'Escape falls back to #editor when opener is disconnected');
      openerBtn.isConnected = true;
    }

    // Clicking Voice Settings moves focus to Settings; dismissing pill while Settings has focus keeps focus in Settings
    {
      const { pill, buttons } = await mountFailedPill(openerBtn);
      buttons[3].focus();
      buttons[3].listeners.click[0]({ stopPropagation() {} });
      assert.strictEqual(global.document.activeElement, settingsField, 'Voice Settings moves focus into Settings');
      pill.dispatch('keydown', { key: 'Escape' });
      assert.strictEqual(global.document.activeElement, settingsField, 'hiding rescue pill must not pull focus out of Settings');
    }

    if (prevA11y === undefined) delete global.A11y;
    else global.A11y = prevA11y;
    global.document.createElement = realCreate;
    global.document.body = realBody;
    global.document.getElementById = realGetById;
    global.document.activeElement = realActive;
    console.log('PASS: floating rescue pill restores focus on Retry/Keep/Discard/Close/Escape without stealing from Settings.');
  }

  // 15. VoiceInput.start and BarVoice.start respect preflight.localReady for MIME selection while keeping backend fallback active.
  {
    const prevVoiceProfiles = global.VoiceProfiles;
    global.VoiceProfiles = require('./voice_profiles.js');
    try {
    const BarVoice = require('./bar_voice.js');
    const seenVoiceMimes = [];
    const seenVoiceConfigs = [];

    function makeMimeTrackingRecorder(sink) {
      return createMockMediaRecorder({
        mimeType: '',
        chunkSize: 4,
        includeChunkType: false,
        onConstruct: (rec) => { sink.push(rec.mimeType); },
        isTypeSupported: (t) => t === 'audio/mp4;codecs=mp4a.40.2' || t === 'audio/webm;codecs=opus'
      });
    }

    global.MediaRecorder = makeMimeTrackingRecorder(seenVoiceMimes);
    global.Blob = function (parts, opts) { this.parts = parts; this.type = opts && opts.type; };
    global.FileReader = function () {
      this.readAsDataURL = () => { this.result = 'data:audio/webm;base64,AAAA'; if (this.onload) this.onload(); };
    };
    setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });

    const localFallbackCfg = {
      voice: {
        apiKey: 'AIza-cloud-fallback',
        includeSystemAudio: false,
        realtime: {
          engine: 'whisper-local',
          whisper: { cloudFallback: true }
        }
      }
    };

    // VoiceInput.start: localReady=false + cloudFallback=true -> chooses webm/opus, still sends engine='whisper-local'
    let lastVoiceReqId = '';
    makeBridge({ getConfig: () => localFallbackCfg });
    global.backend = {
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: false, local: { ready: false, reason: 'model missing' } })),
      transcribeAudioAsync: (reqId, _b64, _mime, cfgJson) => {
        lastVoiceReqId = reqId;
        seenVoiceConfigs.push(JSON.parse(cfgJson));
        return Promise.resolve();
      }
    };
    await VI.start();
    assert.strictEqual(seenVoiceMimes.at(-1), 'audio/webm;codecs=opus', 'VoiceInput selects webm/opus when preflight falls back to cloud');
    global.VoiceInput.toggle();
    await tick();
    assert.strictEqual(seenVoiceConfigs.at(-1).engine, 'whisper-local', 'VoiceInput keeps engine=whisper-local so backend fallback remains active');
    assert.strictEqual(seenVoiceConfigs.at(-1).whisper.cloudFallback, true);
    global.__onVoiceResult(lastVoiceReqId, 'fallback ok', '', '', '');

    // VoiceInput.start: localReady=true -> chooses mp4/aac for on-device Whisper
    global.backend.getSpeechStatus = () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } }));
    await VI.start();
    assert.strictEqual(seenVoiceMimes.at(-1), 'audio/mp4;codecs=mp4a.40.2', 'VoiceInput selects mp4/aac when local STT is ready');
    global.VoiceInput.abort();

    // BarVoice.start: localReady=false + cloudFallback=true -> chooses webm/opus, sends noCache=true & engine='whisper-local'
    const barMimes = [];
    const barConfigs = [];
    const BarTrackingRecorder = makeMimeTrackingRecorder(barMimes);
    const fakeDoc = { createElement: (tag) => createMockNode(tag, null) };
    const barRow = createMockNode('div', null);
    barRow.parentNode = createMockNode('div', null);
    let barLocalReady = false;
    const bv = BarVoice.create({
      document: fakeDoc,
      window: global,
      navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } },
      VoiceInput: global.VoiceInput,
      MediaRecorder: BarTrackingRecorder,
      Blob: global.Blob,
      blobToBase64: () => Promise.resolve('AAAA'),
      getConfig: () => localFallbackCfg,
      getBackend: () => ({
        getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: barLocalReady, local: { ready: barLocalReady } })),
        transcribeAudioAsync: (_reqId, _b64, _mime, cfgJson) => {
          barConfigs.push(JSON.parse(cfgJson));
          return Promise.resolve();
        }
      }),
      t: (k) => 'T:' + k,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {}
    });
    bv.attach('ask', { input: createMockNode('input', null), row: barRow, send: createMockNode('button', null) });
    bv.toggle('ask');
    await tick();
    assert.strictEqual(barMimes.at(-1), 'audio/webm;codecs=opus', 'BarVoice selects webm/opus when preflight falls back to cloud');
    bv.toggle('ask'); // stop and send
    await tick();
    assert.strictEqual(barConfigs.at(-1).engine, 'whisper-local', 'BarVoice keeps engine=whisper-local for backend fallback');
    assert.strictEqual(barConfigs.at(-1).noCache, true, 'BarVoice sends noCache=true');
    bv.cancel('ask');

    barLocalReady = true;
    bv.toggle('ask');
    await tick();
    assert.strictEqual(barMimes.at(-1), 'audio/mp4;codecs=mp4a.40.2', 'BarVoice selects mp4/aac when local STT is ready');
    bv.cancel('ask');
    console.log('PASS: VoiceInput.start and BarVoice.start respect preflight.localReady for MIME selection while keeping backend fallback active.');
    } finally {
      if (prevVoiceProfiles === undefined) delete global.VoiceProfiles;
      else global.VoiceProfiles = prevVoiceProfiles;
    }
  }

  // Legacy whisper.streaming: true config works cleanly in batch dictation without SpeechStream or ensureSpeechServer.
  {
    const prevVoiceProfiles = global.VoiceProfiles;
    const prevSpeechStream = global.SpeechStream;
    try {
      delete global.SpeechStream;
      global.VoiceProfiles = require('./voice_profiles.js');
      let sentReqId = '';
      let sentCfg = null;
      const legacyStreamingCfg = {
        voice: {
          includeSystemAudio: false,
          realtime: {
            engine: 'whisper-local',
            whisper: { model: 'small-q5_1', streaming: true }
          }
        }
      };
      const { bridge, log } = makeBridge({ getConfig: () => legacyStreamingCfg });
      assert.strictEqual(bridge.ensureSpeechServer, undefined);
      global.backend = {
        getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
        transcribeAudioAsync: (reqId, _b64, _mime, cfgJson) => {
          sentReqId = reqId;
          sentCfg = JSON.parse(cfgJson);
          return Promise.resolve();
        }
      };
      await VI.start();
      assert.strictEqual(global.VoiceInput.isRecording(), true, 'batch recording starts cleanly without SpeechStream');
      global.VoiceInput.toggle();
      await tick();
      assert.ok(sentReqId, 'batch transcription request was dispatched');
      assert.strictEqual(sentCfg.engine, 'whisper-local');
      global.__onVoiceResult(sentReqId, 'batch dictation ok', '', '', '');
      assert.strictEqual(log.replaced.at(-1)[2], 'batch dictation ok', 'transcribed text replaces recording anchor');
      console.log('PASS: batch dictation works with legacy whisper.streaming config and without speech_stream.js');
    } finally {
      if (prevVoiceProfiles === undefined) delete global.VoiceProfiles;
      else global.VoiceProfiles = prevVoiceProfiles;
      if (prevSpeechStream === undefined) delete global.SpeechStream;
      else global.SpeechStream = prevSpeechStream;
    }
  }

  // 16. checkSpeechPreflight and notifySetupNeeded surface localized reasonCode diagnostics and clean fallbacks.
  {
    const localCfg = {
      voice: {
        includeSystemAudio: false,
        apiKey: '',
        realtime: { engine: 'whisper-local', whisper: { cloudFallback: false } }
      }
    };
    const prevVoiceProfiles = global.VoiceProfiles;
    global.VoiceProfiles = require('./voice_profiles.js');
    try {
      const cases = [
        {
          name: 'runtime_missing',
          local: { ready: false, reasonCode: 'runtime_missing', reason: 'raw runtime missing' },
          expectedCode: 'runtime_missing',
          expectedText: 'T:speechReasonRuntimeMissing'
        },
        {
          name: 'runtime_outdated',
          local: { ready: false, reasonCode: 'runtime_outdated', reason: 'raw runtime outdated' },
          expectedCode: 'runtime_outdated',
          expectedText: 'T:speechReasonRuntimeOutdated'
        },
        {
          name: 'custom_url_https_only',
          local: { ready: false, reasonCode: 'custom_url_https_only', reason: 'raw https only' },
          expectedCode: 'custom_url_https_only',
          expectedText: 'T:speechReasonCustomUrlHttpsOnly'
        },
        {
          name: 'custom_sha256_invalid',
          local: { ready: false, reasonCode: 'custom_sha256_invalid', reason: 'raw sha256' },
          expectedCode: 'custom_sha256_invalid',
          expectedText: 'T:speechReasonCustomSha256Invalid'
        },
        {
          name: 'model_missing',
          local: { ready: false, reasonCode: 'model_missing', reason: 'raw model missing' },
          expectedCode: 'model_missing',
          expectedText: 'T:speechReasonModelMissing'
        },
        {
          name: 'unknown_code_falls_back_to_raw_reason',
          local: { ready: false, reasonCode: 'future_unmapped_code', reason: 'Custom backend diagnostic' },
          expectedCode: 'future_unmapped_code',
          expectedText: 'Custom backend diagnostic'
        },
        {
          name: 'empty_code_and_reason_falls_back_to_local_missing',
          local: { ready: false, reasonCode: '', reason: '' },
          expectedCode: '',
          expectedText: 'T:voiceSetupLocalMissing'
        }
      ];

      for (const tc of cases) {
        const pf = await VI.checkSpeechPreflight(
          VI.resolveVoiceConfig(localCfg),
          { getSpeechStatus: () => JSON.stringify({ available: false, local: tc.local }) }
        );
        assert.strictEqual(pf.ready, false, tc.name + ': ready=false');
        assert.strictEqual(pf.kind, 'local', tc.name + ': kind=local');
        assert.strictEqual(pf.reasonCode, tc.expectedCode, tc.name + ': reasonCode exposed');

        // VoiceInput.start -> bridge.showVoiceBanner receives formatted message
        const banners = [];
        makeBridge({
          getConfig: () => localCfg,
          showVoiceBanner: (opts) => banners.push(opts)
        });
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: false, local: tc.local }))
        };
        await VI.start();
        assert.strictEqual(banners.length, 1, tc.name + ': banner shown');
        assert.strictEqual(banners[0].text, tc.expectedText, tc.name + ': banner text matches expected diagnostic');

        // VoiceInput.start -> toast fallback (no showVoiceBanner) receives formatted message
        const toasts = [];
        makeBridge({
          getConfig: () => localCfg,
          showMessage: (text, ms, opts) => toasts.push({ text, ms, opts }),
          openVoiceSettings: () => {}
        });
        await VI.start();
        assert.strictEqual(toasts.length, 1, tc.name + ': toast fallback shown');
        assert.strictEqual(toasts[0].text, tc.expectedText, tc.name + ': toast fallback text matches expected diagnostic');
      }
      console.log('PASS: checkSpeechPreflight and notifySetupNeeded surface localized reasonCode diagnostics and fallbacks.');
    } finally {
      if (prevVoiceProfiles === undefined) delete global.VoiceProfiles;
      else global.VoiceProfiles = prevVoiceProfiles;
    }
  }

  // 17. BarVoice: cancel during starting/writing preserves typed input, ignores late results, formats/redacts errors, and renders working Retry / Voice Settings controls.
  {
    const BarVoice = require('./bar_voice.js');
    const GoText = require('./go_text.js');
    const LlmError = require('./llm_error.js');
    const prevVoiceProfiles = global.VoiceProfiles;
    global.VoiceProfiles = require('./voice_profiles.js');

    try {
      const tr = (k, p) => {
        if (k === 'barVoiceFailed' && p && p.error !== undefined) return 'FAILED:' + p.error;
        return 'T:' + k;
      };

      // 17a. Cancel during starting (pending getUserMedia) and writing (in-flight transcription) preserves typed text and ignores late results.
      {
        const fakeDoc = { createElement: (tag) => createMockNode(tag, null), activeElement: null };
        const barRow = createMockNode('div', null);
        const barWrap = createMockNode('div', null);
        barRow.parentNode = barWrap;
        const barInput = createMockNode('input', null);
        barInput.value = 'typed before voice';

        let resolveMic = null;
        let tracksStopped = 0;
        let lastReqId = '';
        const CancelTestRecorder = ChunkWebmRecorder;
        const bv = BarVoice.create({
          document: fakeDoc,
          window: global,
          navigator: {
            mediaDevices: {
              getUserMedia: () => new Promise((resolve) => {
                resolveMic = () => resolve({ getTracks: () => [{ stop() { tracksStopped++; } }] });
              })
            }
          },
          VoiceInput: global.VoiceInput,
          MediaRecorder: CancelTestRecorder,
          Blob: global.Blob,
          blobToBase64: () => Promise.resolve('QUJD'),
          getConfig: () => ({ voice: { apiKey: 'AIzaSySecretKey1234567890' } }),
          getBackend: () => ({
            getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
            transcribeAudioAsync: (reqId) => { lastReqId = reqId; return Promise.resolve(); }
          }),
          t: tr,
          setTimeout: () => 1,
          clearTimeout: () => {},
          setInterval: () => 1,
          clearInterval: () => {}
        });
        bv.attach('ask', { input: barInput, row: barRow, send: createMockNode('button', null) });
        const btn = barRow.children[0];
        const statusEl = barWrap.children[0];

        // Starting phase -> button stays enabled with barVoiceCancel label, clicking cancels
        bv.toggle('ask');
        await tick();
        assert.strictEqual(bv.phase('ask'), 'starting');
        assert.strictEqual(btn.disabled, false, 'bar button stays enabled during starting');
        assert.strictEqual(btn.title, 'T:barVoiceCancel');
        assert.strictEqual(btn.getAttribute('aria-label'), 'T:barVoiceCancel');

        bv.toggle('ask');
        assert.strictEqual(bv.phase('ask'), 'idle', 'toggle cancels starting phase');
        assert.strictEqual(barInput.value, 'typed before voice', 'typed text preserved after starting cancel');
        // Late mic permission resolution releases stream immediately
        resolveMic();
        await tick();
        assert.strictEqual(tracksStopped, 1, 'late mic stream tracks are stopped after cancel');
        assert.strictEqual(bv.phase('ask'), 'idle');

        // Writing phase -> button stays enabled with barVoiceCancel label, clicking cancels and ignores late handleResult
        bv.toggle('ask');
        await tick();
        resolveMic();
        await tick();
        assert.strictEqual(bv.phase('ask'), 'listening');
        bv.toggle('ask'); // stop -> writing
        await tick();
        assert.strictEqual(bv.phase('ask'), 'writing');
        assert.strictEqual(btn.disabled, false, 'bar button stays enabled during writing');
        assert.strictEqual(btn.title, 'T:barVoiceCancel');
        assert.strictEqual(btn.getAttribute('aria-label'), 'T:barVoiceCancel');

        const cancelledReqId = lastReqId;
        assert.ok(cancelledReqId.startsWith('bar_ask_'));
        bv.toggle('ask'); // cancel writing
        assert.strictEqual(bv.phase('ask'), 'idle', 'toggle cancels writing phase');
        assert.strictEqual(statusEl.classList.contains('hidden'), true, 'status cleared on cancel');
        assert.strictEqual(barInput.value, 'typed before voice', 'typed text preserved after writing cancel');

        // Late result for cancelled request is ignored
        assert.strictEqual(bv.handleResult(cancelledReqId, 'late transcript', ''), true);
        assert.strictEqual(barInput.value, 'typed before voice', 'late result after cancel must not mutate input');
      }

      // 17b. Failure formatting (redacting API keys + localizing GoText speech errors) and Retry / Voice Settings buttons.
      {
        const fakeDoc = { createElement: (tag) => createMockNode(tag, null), activeElement: null };
        const barRow = createMockNode('div', null);
        const barWrap = createMockNode('div', null);
        barRow.parentNode = barWrap;
        const barInput = createMockNode('input', null);

        let settingsOpened = 0;
        let encodeShouldFail = false;
        const sentCalls = [];
        const timers = [];
        let micStarts = 0;

        const RecoveryRecorder = ChunkWebmRecorder;

        const bv = BarVoice.create({
          document: fakeDoc,
          window: global,
          navigator: {
            mediaDevices: {
              getUserMedia: () => {
                micStarts++;
                return Promise.resolve({ getTracks: () => [{ stop() {} }] });
              }
            }
          },
          VoiceInput: global.VoiceInput,
          GoText: GoText,
          LlmError: LlmError,
          MediaRecorder: RecoveryRecorder,
          Blob: global.Blob,
          blobToBase64: () => (encodeShouldFail ? Promise.reject(new Error('encode boom ?key=AIzaSySecretEncodeKey12345')) : Promise.resolve('RETAINED_B64')),
          getConfig: () => ({ general: { language: 'en' }, voice: { apiKey: 'AIzaSyConfiguredSecretKey999' } }),
          getBackend: () => ({
            getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
            transcribeAudioAsync: (reqId, b64, mime, reqJson) => {
              sentCalls.push({ reqId, b64, mime, reqJson });
              return Promise.resolve();
            }
          }),
          openVoiceSettings: () => { settingsOpened++; },
          t: tr,
          setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
          clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
          setInterval: () => 1,
          clearInterval: () => {}
        });
        bv.attach('ask', { input: barInput, row: barRow, send: createMockNode('button', null) });
        const statusEl = barWrap.children[0];

        // Case 1: handleResult error with leaked API key -> redacted + Retry & Voice Settings rendered
        bv.toggle('ask');
        await tick();
        bv.toggle('ask'); // stop -> send
        await tick();
        assert.strictEqual(sentCalls.length, 1);
        assert.strictEqual(micStarts, 1);
        bv.handleResult(
          sentCalls[0].reqId,
          '',
          'API error (401): https://generativelanguage.googleapis.com/v1?key=AIzaSyConfiguredSecretKey999'
        );
        assert.strictEqual(statusEl.classList.contains('is-error'), true);
        assert.strictEqual(statusEl.children.length, 2, 'status renders text span and actions span');
        const errText1 = statusEl.children[0].textContent;
        assert.ok(!errText1.includes('AIzaSyConfiguredSecretKey999'), 'API key must be redacted from bar voice error: ' + errText1);
        assert.ok(errText1.includes('***'), 'redacted marker present: ' + errText1);
        const actionBtns1 = statusEl.children[1].children;
        assert.strictEqual(actionBtns1.length, 2, 'Retry and Voice Settings buttons rendered');
        assert.strictEqual(actionBtns1[0].textContent, 'T:voiceRescueRetry');
        assert.strictEqual(actionBtns1[1].textContent, 'T:voiceOpenSettings');

        // Clicking Voice Settings calls openVoiceSettings
        actionBtns1[1].click();
        assert.strictEqual(settingsOpened, 1, 'Voice Settings button invokes openVoiceSettings');

        // Clicking Retry re-sends retained audio payload without reopening microphone
        actionBtns1[0].click();
        assert.strictEqual(micStarts, 1, 'Retry with retained payload does not reopen microphone');
        assert.strictEqual(sentCalls.length, 2, 'Retry re-dispatches transcribeAudioAsync');
        assert.strictEqual(sentCalls[1].b64, 'RETAINED_B64', 'Retry re-sends retained base64 payload');

        // Case 2: Structured GoText speech error -> localized via GoText
        bv.handleResult(sentCalls[1].reqId, '', 'local speech spawn failed: missing exe');
        const errText2 = statusEl.children[0].textContent;
        assert.strictEqual(errText2, 'FAILED:T:errCodeSpeechProcessSpawnFailed', 'structured speech error localized via GoText');

        // Case 3: Retry again -> watchdog timeout -> renders Retry & Voice Settings -> Retry succeeds and clears payload
        statusEl.children[1].children[0].click();
        assert.strictEqual(sentCalls.length, 3);
        timers.at(-1).fn(); // fire watchdog timeout
        assert.strictEqual(statusEl.children[0].textContent, 'T:barVoiceTimeout');
        assert.strictEqual(statusEl.children[1].children.length, 2, 'timeout renders Retry and Voice Settings');

        statusEl.children[1].children[0].click(); // retry after timeout
        assert.strictEqual(sentCalls.length, 4);
        bv.handleResult(sentCalls[3].reqId, 'hello world', '');
        assert.strictEqual(barInput.value, 'hello world');

        // Case 4: Encoding failure -> API key redacted, and clicking Retry starts a fresh recording
        encodeShouldFail = true;
        bv.toggle('ask');
        await tick();
        assert.strictEqual(micStarts, 2);
        bv.toggle('ask'); // stop -> encode fails
        await tick();
        const errText4 = statusEl.children[0].textContent;
        assert.ok(!errText4.includes('AIzaSySecretEncodeKey12345'), 'encode error redacts API key');
        encodeShouldFail = false;
        statusEl.children[1].children[0].click(); // Retry -> starts fresh recording since no payload retained
        await tick();
        assert.strictEqual(micStarts, 3, 'Retry after encode failure starts a fresh recording');
        bv.cancel('ask');

        // Case 5: BarVoice preflight failure renders formatted diagnostic in status
        const pfBarRow = createMockNode('div', null);
        const pfBarWrap = createMockNode('div', null);
        pfBarRow.parentNode = pfBarWrap;
        const pfBv = BarVoice.create({
          document: fakeDoc,
          window: global,
          navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [] }) } },
          VoiceInput: global.VoiceInput,
          MediaRecorder: RecoveryRecorder,
          getConfig: () => ({ voice: { realtime: { engine: 'whisper-local', whisper: { cloudFallback: false } } } }),
          getBackend: () => ({
            transcribeAudioAsync: () => Promise.resolve(),
            getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: false, local: { ready: false, reasonCode: 'runtime_missing', reason: 'raw' } }))
          }),
          t: tr
        });
        pfBv.attach('ask', { input: createMockNode('input', null), row: pfBarRow, send: createMockNode('button', null) });
        pfBv.toggle('ask');
        await tick();
        assert.strictEqual(pfBarWrap.children[0].textContent, 'T:speechReasonRuntimeMissing', 'BarVoice preflight status shows formatted diagnostic');
      }

      console.log('PASS: BarVoice supports cancel during starting/writing, error redaction/localization, and Retry/Voice Settings recovery.');
    } finally {
      if (prevVoiceProfiles === undefined) delete global.VoiceProfiles;
      else global.VoiceProfiles = prevVoiceProfiles;
    }
  }

  // 18. Synchronous start locks (VoiceInput, startMeeting, BarVoice, cross-surface) and split watchdogs vs bounded audio backups.
  {
    const BarVoice = require('./bar_voice.js');
    const prevVoiceProfiles = global.VoiceProfiles;
    const prevBarVoiceBusy = global.__barVoiceBusy;
    const prevSykiBlob = global.SykiBlob;
    global.VoiceProfiles = require('./voice_profiles.js');

    const LockTestRecorder = ChunkWebmRecorder;

    try {
      // 18a. Rapid double VoiceInput.start() before checkSpeechPreflight resolves (dictation) opens one mic and inserts one anchor; preflight failure clears starting.
      {
        const timers = useFakeTimers();
        const { log } = makeBridge({
          getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: 'k-test', realtime: { engine: 'whisper-local', whisper: { cloudFallback: true } } } })
        });
        let resolvePreflight = null;
        let micCalls = 0;
        let tracksStopped = 0;
        global.backend = {
          getSpeechStatus: () => new Promise((resolve) => { resolvePreflight = resolve; })
        };
        setNavigator({
          mediaDevices: {
            getUserMedia: () => {
              micCalls++;
              return Promise.resolve({ getTracks: () => [{ stop() { tracksStopped++; } }] });
            }
          }
        });
        global.MediaRecorder = LockTestRecorder;

        const p1 = VI.start();
        assert.strictEqual(global.VoiceInput.isBusy(), true, 'VoiceInput.isBusy() is synchronously true during preflight');
        assert.strictEqual(global.VoiceInput.isRecording(), false, 'VoiceInput.isRecording() remains false during preflight');
        const p2 = VI.start();
        resolvePreflight(JSON.stringify({ available: true, local: { ready: true } }));
        await Promise.all([p1, p2]);

        assert.strictEqual(micCalls, 1, 'rapid double VoiceInput.start() invokes getUserMedia once');
        assert.strictEqual(log.inserted.length, 1, 'rapid double VoiceInput.start() inserts one recording anchor');
        assert.strictEqual(global.VoiceInput.isRecording(), true);
        global.VoiceInput.abort();
        assert.strictEqual(tracksStopped, 1, 'abort releases the single microphone track');
        assert.strictEqual(global.VoiceInput.isBusy(), false);
        assert.ok(timers.every((t) => t.cleared || t.ms !== 5000), 'permission wait timer cleared');

        // Preflight failure must clear starting so a subsequent start can proceed
        const failCfg = { voice: { includeSystemAudio: false, apiKey: '', realtime: { engine: 'whisper-local', whisper: { cloudFallback: false } } } };
        makeBridge({ getConfig: () => failCfg });
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: false, local: { ready: false, reasonCode: 'runtime_missing' } }))
        };
        await VI.start();
        assert.strictEqual(global.VoiceInput.isBusy(), false, 'preflight failure clears starting lock');
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } }))
        };
        await VI.start();
        assert.strictEqual(micCalls, 2, 'subsequent start succeeds after preflight failure cleared starting');
        global.VoiceInput.abort();
        restore();
      }

      // 18b. Rapid double VoiceInput.start() in meeting mode before checkSpeechPreflight resolves invokes startMeetingRecording once.
      {
        const { log } = makeBridge({
          getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'k-test', batch: { engine: 'whisper-local', whisper: { cloudFallback: true } } } })
        });
        let resolvePreflight = null;
        let meetingStarts = 0;
        let meetingAborts = 0;
        global.backend = {
          getSpeechStatus: () => new Promise((resolve) => { resolvePreflight = resolve; }),
          startMeetingRecording: () => { meetingStarts++; return Promise.resolve(JSON.stringify({ microphone: true })); },
          abortMeetingRecording: () => { meetingAborts++; }
        };

        const p1 = VI.start();
        assert.strictEqual(global.VoiceInput.isBusy(), true, 'VoiceInput.isBusy() is synchronously true during meeting preflight');
        const p2 = VI.start();
        resolvePreflight(JSON.stringify({ available: true, local: { ready: true } }));
        await Promise.all([p1, p2]);

        assert.strictEqual(meetingStarts, 1, 'rapid double meeting start invokes startMeetingRecording once');
        assert.strictEqual(log.inserted.length, 1, 'rapid double meeting start inserts one recording anchor');
        assert.strictEqual(global.VoiceInput.isRecording(), true);
        global.VoiceInput.abort();
        assert.strictEqual(meetingAborts, 1);
        assert.strictEqual(global.VoiceInput.isBusy(), false);
      }

      // 18c. Rapid double BarVoice.start(id) before checkSpeechPreflight resolves + BarVoice.cancel(id) during preflight.
      {
        const fakeDoc = { createElement: (tag) => createMockNode(tag, null), activeElement: null };
        const barRow = createMockNode('div', null);
        const barWrap = createMockNode('div', null);
        barRow.parentNode = barWrap;
        let resolvePreflight = null;
        let micCalls = 0;
        let tracksStopped = 0;
        const activeTimers = new Set();
        const activeIntervals = new Set();
        let nextTimerId = 1;

        const bv = BarVoice.create({
          document: fakeDoc,
          window: global,
          navigator: {
            mediaDevices: {
              getUserMedia: () => {
                micCalls++;
                return Promise.resolve({ getTracks: () => [{ stop() { tracksStopped++; } }] });
              }
            }
          },
          VoiceInput: global.VoiceInput,
          MediaRecorder: LockTestRecorder,
          Blob: global.Blob,
          blobToBase64: () => Promise.resolve('QUJD'),
          getConfig: () => ({ voice: { apiKey: 'k-test', realtime: { engine: 'whisper-local', whisper: { cloudFallback: true } } } }),
          getBackend: () => ({
            getSpeechStatus: () => new Promise((resolve) => { resolvePreflight = resolve; }),
            transcribeAudioAsync: () => Promise.resolve()
          }),
          t: (k) => 'T:' + k,
          setTimeout: () => { const id = nextTimerId++; activeTimers.add(id); return id; },
          clearTimeout: (id) => { activeTimers.delete(id); },
          setInterval: () => { const id = nextTimerId++; activeIntervals.add(id); return id; },
          clearInterval: (id) => { activeIntervals.delete(id); }
        });
        bv.attach('ask', { input: createMockNode('input', null), row: barRow, send: createMockNode('button', null) });

        const bp1 = bv.start('ask');
        assert.strictEqual(bv.busy('ask'), true, 'BarVoice.busy() is synchronously true during preflight');
        assert.strictEqual(bv.phase('ask'), 'starting', 'BarVoice.phase() is synchronously starting during preflight');
        const bp2 = bv.start('ask');
        resolvePreflight(JSON.stringify({ available: true, local: { ready: true } }));
        await Promise.all([bp1, bp2]);

        assert.strictEqual(micCalls, 1, 'rapid double BarVoice.start() invokes getUserMedia once');
        assert.strictEqual(bv.phase('ask'), 'listening');
        bv.cancel('ask');
        assert.strictEqual(tracksStopped, 1, 'cancel releases the single MediaStream track');
        assert.strictEqual(activeTimers.size, 0, 'zero leaked BarVoice timers after cancel');
        assert.strictEqual(activeIntervals.size, 0, 'zero leaked BarVoice intervals after cancel');

        // Cancel while checkSpeechPreflight is pending prevents getUserMedia from being called
        const bp3 = bv.start('ask');
        assert.strictEqual(bv.phase('ask'), 'starting');
        assert.strictEqual(bv.cancel('ask'), true);
        assert.strictEqual(bv.phase('ask'), 'idle');
        resolvePreflight(JSON.stringify({ available: true, local: { ready: true } }));
        await bp3;
        assert.strictEqual(micCalls, 1, 'BarVoice.cancel() during preflight prevents getUserMedia after preflight resolves');
        assert.strictEqual(bv.phase('ask'), 'idle');
      }

      // 18d. Cross-surface rejection during preflight (BarVoice during VoiceInput preflight, and VoiceInput during BarVoice preflight).
      {
        const fakeDoc = { createElement: (tag) => createMockNode(tag, null), activeElement: null };
        const barRow = createMockNode('div', null);
        const barWrap = createMockNode('div', null);
        barRow.parentNode = barWrap;
        let resolveEditorPreflight = null;
        let resolveBarPreflight = null;
        let editorMicCalls = 0;
        let barMicCalls = 0;

        const { log } = makeBridge({
          getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: '', realtime: { engine: 'whisper-local', whisper: { cloudFallback: false } } } })
        });
        global.backend = {
          getSpeechStatus: () => new Promise((resolve) => { resolveEditorPreflight = resolve; })
        };
        setNavigator({
          mediaDevices: {
            getUserMedia: () => { editorMicCalls++; return Promise.resolve({ getTracks: () => [{ stop() {} }] }); }
          }
        });
        global.MediaRecorder = LockTestRecorder;

        const bv = BarVoice.create({
          document: fakeDoc,
          window: global,
          navigator: {
            mediaDevices: {
              getUserMedia: () => { barMicCalls++; return Promise.resolve({ getTracks: () => [{ stop() {} }] }); }
            }
          },
          VoiceInput: global.VoiceInput,
          MediaRecorder: LockTestRecorder,
          getConfig: () => ({ voice: { apiKey: 'k-test', realtime: { engine: 'whisper-local', whisper: { cloudFallback: true } } } }),
          getBackend: () => ({
            getSpeechStatus: () => new Promise((resolve) => { resolveBarPreflight = resolve; }),
            transcribeAudioAsync: () => Promise.resolve()
          }),
          t: (k) => 'T:' + k,
          setTimeout: () => 1,
          clearTimeout: () => {},
          setInterval: () => 1,
          clearInterval: () => {}
        });
        bv.attach('ask', { input: createMockNode('input', null), row: barRow, send: createMockNode('button', null) });
        global.__barVoiceBusy = () => bv.busy();

        // Editor in preflight -> BarVoice.start rejected as busy
        const ep = VI.start();
        assert.strictEqual(global.VoiceInput.isBusy(), true);
        await bv.start('ask');
        assert.strictEqual(bv.busy('ask'), false, 'BarVoice rejects start while VoiceInput is in preflight');
        assert.strictEqual(barWrap.children[0].textContent, 'T:barVoiceEditorBusy');
        assert.strictEqual(barMicCalls, 0);
        resolveEditorPreflight(JSON.stringify({ available: false, local: { ready: false } }));
        await ep;
        assert.strictEqual(editorMicCalls, 0);
        assert.strictEqual(global.VoiceInput.isBusy(), false);

        // BarVoice in preflight -> VoiceInput.start rejected as busy
        const bp = bv.start('ask');
        assert.strictEqual(bv.busy('ask'), true);
        await VI.start();
        assert.strictEqual(global.VoiceInput.isBusy(), false, 'VoiceInput rejects start while BarVoice is in preflight');
        assert.strictEqual(log.messages.at(-1)[0], 'T:voiceBarBusy');
        assert.strictEqual(editorMicCalls, 0);
        bv.cancel('ask');
        resolveBarPreflight(JSON.stringify({ available: true, local: { ready: true } }));
        await bp;
        assert.strictEqual(barMicCalls, 0);
      }

      // 18e. 6+ transcription jobs keep all active watchdogs armed, bound audioBackups to 5, convert all to rescue anchors on timeout, and accept late __onVoiceResult.
      {
        const timers = useFakeTimers();
        global.localStorage._reset();
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        const log = { messages: [], replaced: [] };
        global.SykiBridge = {
          t: (key) => 'T:' + key,
          showMessage: (text, ms) => log.messages.push([text, ms]),
          isEditorVisible: () => true,
          getActiveEditor: () => editor,
          getTabIdForEditor: () => 'tab-1',
          insertTextWithUndo: (text) => { editor.value += (editor.value ? '\n' : '') + text; },
          replaceAnchor: (_tabId, from, to) => {
            if (!editor.value.includes(from)) return false;
            editor.value = editor.value.replace(from, to);
            log.replaced.push([from, to]);
            return true;
          },
          getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: 'k-test', timeout: 30, refine: { enabled: false } } })
        };

        let audioSeq = 0;
        global.SykiBlob = {
          blobToBase64: () => Promise.resolve('AUDIO_' + (++audioSeq))
        };
        const sent = [];
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          transcribeAudioAsync: (reqId, b64, mime) => {
            sent.push({ reqId, b64, mime });
            return Promise.resolve();
          }
        };
        setNavigator({
          mediaDevices: {
            getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] })
          }
        });
        global.MediaRecorder = LockTestRecorder;
        global.Blob = function (parts, opts) { this.parts = parts; this.type = opts && opts.type; };
        delete global.__barVoiceBusy;

        const jobIds = [];
        for (let i = 0; i < 6; i++) {
          await VI.start();
          global.VoiceInput.toggle(); // stop -> dispatch transcription
          await tick();
          const lastReq = sent[sent.length - 1];
          jobIds.push(VI.idFromReqId(lastReq.reqId));
        }

        assert.strictEqual(sent.length, 6, 'all 6 transcription requests dispatched');
        const watchdogTimers = timers.filter((t) => t.ms >= 50000);
        assert.strictEqual(watchdogTimers.length, 6, 'all 6 jobs have watchdog timers armed');
        assert.strictEqual(watchdogTimers.filter((t) => !t.cleared).length, 6, 'evicting audio backup for job 1 must NOT clear its watchdog timer');

        // Fire all 6 watchdogs -> every job converts to a rescue anchor
        watchdogTimers.forEach((t) => t.fn());
        for (const id of jobIds) {
          assert.ok(editor.value.includes(VI.buildRescueAnchor(id)), `job ${id} converted to rescue anchor on watchdog timeout`);
          assert.ok(!editor.value.includes(VI.buildTranscribingAnchor(id)), `job ${id} no longer shows transcribing anchor`);
        }

        // Job 1 was evicted from the 5-entry audioBackups LRU -> clicking [再試行] reports voiceCacheMissing
        const retry1Pos = editor.value.indexOf(`[再試行(id:${jobIds[0]})]`) + 2;
        editor.selectionStart = retry1Pos;
        editor.selectionEnd = retry1Pos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), true);
        await tick();
        assert.strictEqual(sent.length, 6, 'evicted job 1 has no in-memory audio backup to resend');
        assert.strictEqual(log.messages.at(-1)[0], 'T:voiceCacheMissing');

        // Job 2 is still in the 5-entry audioBackups LRU -> clicking [再試行] resends AUDIO_2
        const retry2Pos = editor.value.indexOf(`[再試行(id:${jobIds[1]})]`) + 2;
        editor.selectionStart = retry2Pos;
        editor.selectionEnd = retry2Pos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), true);
        await tick();
        assert.strictEqual(sent.length, 7, 'job 2 retries from bounded audioBackups LRU');
        assert.strictEqual(sent[6].b64, 'AUDIO_2');
        global.__onVoiceResult('voice_' + jobIds[1], 'job 2 ok', '', '', '');
        assert.ok(editor.value.includes('job 2 ok'));

        // Late __onVoiceResult for timed-out job 1 still replaces its rescue anchor
        global.__onVoiceResult('voice_' + jobIds[0], 'late job 1 transcript', '', '', '');
        assert.ok(editor.value.includes('late job 1 transcript'), 'late __onVoiceResult replaces rescue anchor after giveUpWaiting removed job from pending');
        assert.ok(!editor.value.includes(VI.buildRescueAnchor(jobIds[0])));

        // 18f. sweepStaleTranscribing recovers stale marker backed by audioBackups and removes unrecoverable stale marker.
        const staleBackedId = jobIds[2]; // still in audioBackups, no longer in pending after timeout
        const staleLostId = 'zzzz';
        editor.value = `prefix\n${VI.buildTranscribingAnchor(staleBackedId)}\n${VI.buildTranscribingAnchor(staleLostId)}\nsuffix`;
        editor.selectionStart = 0;
        editor.selectionEnd = 0;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), false, 'click outside rescue actions runs sweepStaleTranscribing');
        assert.ok(editor.value.includes(VI.buildRescueAnchor(staleBackedId)), 'stale marker with audio backup is restored to rescue anchor');
        assert.ok(!editor.value.includes(VI.buildTranscribingAnchor(staleBackedId)));
        assert.ok(!editor.value.includes(VI.buildTranscribingAnchor(staleLostId)), 'unrecoverable stale marker is removed without leaving stranded text');
        assert.ok(!editor.value.includes(VI.buildRescueAnchor(staleLostId)));

        restore();
      }

      console.log('PASS: Synchronous start locks, cross-surface busy checks, unbounded watchdogs with bounded audio backups, and stale sweep all work.');
    } finally {
      if (prevVoiceProfiles === undefined) delete global.VoiceProfiles;
      else global.VoiceProfiles = prevVoiceProfiles;
      if (prevBarVoiceBusy === undefined) delete global.__barVoiceBusy;
      else global.__barVoiceBusy = prevBarVoiceBusy;
      if (prevSykiBlob === undefined) delete global.SykiBlob;
      else global.SykiBlob = prevSykiBlob;
    }
  }

  // 19. Typed STT outcome recovery: empty text no-speech rescue, meeting:fault degraded/stopped recovery,
  //     keepVoiceCache contract guard, BarVoice empty-text recovery, and CJK spacing in BarVoice.insertText.
  {
    // 19a. Empty text with empty err is treated as recoverable no-speech instead of erasing the anchor.
    {
      global.localStorage._reset();
      const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
      const messages = [];
      const prevDoc = global.document;
      const bodyChildren = [];
      function makeMockEl(tag) {
        return {
          tagName: String(tag || 'DIV').toUpperCase(),
          id: '',
          className: '',
          textContent: '',
          attributes: {},
          children: [],
          parentNode: null,
          setAttribute(k, v) { this.attributes[k] = String(v); },
          addEventListener() {},
          appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
          removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx >= 0) this.children.splice(idx, 1);
            child.parentNode = null;
            return child;
          },
          querySelector() { return null; }
        };
      }
      global.document = {
        head: { appendChild() {} },
        body: {
          children: bodyChildren,
          appendChild(child) { child.parentNode = this; bodyChildren.push(child); return child; },
          removeChild(child) {
            const idx = bodyChildren.indexOf(child);
            if (idx >= 0) bodyChildren.splice(idx, 1);
            child.parentNode = null;
            return child;
          }
        },
        createElement: makeMockEl,
        getElementById: () => null
      };
      try {
        global.SykiBridge = {
          t: (key) => 'T:' + key,
          showMessage: (text, ms) => messages.push([text, ms]),
          isEditorVisible: () => true,
          getActiveEditor: () => editor,
          getTabIdForEditor: () => 'tab-nospeech',
          getNoteDir: () => Promise.resolve('C:/notes'),
          insertTextWithUndo: (text) => { editor.value += text; },
          replaceAnchor: (_tabId, from, to) => {
            if (!editor.value.includes(from)) return false;
            editor.value = editor.value.replace(from, to);
            return true;
          },
          getConfig: () => ({ voice: { includeSystemAudio: false, apiKey: 'k-test', timeout: 30, refine: { enabled: false } } })
        };
        const sent = [];
        global.SykiBlob = { blobToBase64: () => Promise.resolve('NOSPEECH_AUDIO') };
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          transcribeAudioAsync: (reqId) => { sent.push(reqId); return Promise.resolve(); },
          keepVoiceCache: () => Promise.resolve(true) // invalid legacy boolean response
        };
        setNavigator({
          mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) }
        });
        global.MediaRecorder = SilentWebmRecorder;
        global.Blob = function (parts, opts) { this.parts = parts; this.type = opts && opts.type; };

        await VI.start();
        global.VoiceInput.toggle();
        await tick();
        const reqId = sent[0];
        const id = VI.idFromReqId(reqId);
        const cachePath = 'C:/data/voice-cache/voice-nospeech.wav';

        const readCachePath = (entryId) => {
          const raw = global.localStorage.getItem('syki_voice_cache_v1');
          const map = raw ? JSON.parse(raw) : {};
          const entry = map[entryId];
          return (typeof entry === 'string' ? entry : (entry && entry.path)) || '';
        };

        // Empty text + empty err with cachePath -> must keep rescue anchor & open rescue pill
        global.__onVoiceResult(reqId, '', '', cachePath, '');
        const rescueAnchor = VI.buildRescueAnchor(id);
        assert.ok(editor.value.includes(rescueAnchor), 'empty text + empty err must place rescue anchor instead of erasing');
        assert.ok(bodyChildren.some((el) => el.id === 'voice-rescue-pill'), 'no-speech outcome must open rescue pill');
        assert.strictEqual(readCachePath(id), cachePath, 'cachePath must remain tracked after no-speech');

        // 19b. keepVoiceCache returning boolean true must NOT clear cache tracking or erase rescue anchor.
        const keepPos = editor.value.indexOf('[音声保存]') + 2;
        editor.selectionStart = keepPos;
        editor.selectionEnd = keepPos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), true);
        await tick();
        assert.strictEqual(readCachePath(id), cachePath, 'cache tracking must NOT clear when keepVoiceCache returns boolean true');
        assert.ok(editor.value.includes(rescueAnchor), 'rescue anchor must remain when keepVoiceCache returns invalid payload');
        assert.strictEqual(messages.at(-1)[0], 'T:voiceKeepFailed');

        // Now backend returns valid { relPath, fileUrl } -> replaces anchor and clears cache tracking.
        global.backend.keepVoiceCache = (cp, noteDir) => {
          assert.strictEqual(cp, cachePath);
          assert.strictEqual(noteDir, 'C:/notes');
          return Promise.resolve({ relPath: './assets/voice-nospeech.wav', fileUrl: 'file:///C:/notes/assets/voice-nospeech.wav' });
        };
        const keepPos2 = editor.value.indexOf('[音声保存]') + 2;
        editor.selectionStart = keepPos2;
        editor.selectionEnd = keepPos2;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor, {}), true);
        await tick();
        assert.strictEqual(editor.value, '[audio](./assets/voice-nospeech.wav)', 'valid keepVoiceCache replaces rescue anchor with audio link');
        assert.strictEqual(readCachePath(id), '', 'cache tracking clears after valid keepVoiceCache response');
      } finally {
        global.document = prevDoc;
      }
    }

    // 19c. meeting:fault degraded warns and continues; stopped halts timer and allows split/stop recovery.
    {
      const prevSetInterval = global.setInterval;
      const prevClearInterval = global.clearInterval;
      const intervals = [];
      let nextIv = 1;
      global.setInterval = (fn, ms) => {
        const entry = { id: nextIv++, fn, ms, cleared: false };
        intervals.push(entry);
        return entry.id;
      };
      global.clearInterval = (id) => {
        const entry = intervals.find((x) => x.id === id);
        if (entry) entry.cleared = true;
      };
      try {
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        const messages = [];
        const splitCalls = [];
        global.SykiBridge = {
          t: (key) => 'T:' + key,
          showMessage: (text, ms, opts) => messages.push([text, ms, opts]),
          isEditorVisible: () => true,
          getActiveEditor: () => editor,
          getTabIdForEditor: () => 'tab-fault',
          insertTextWithUndo: (text) => { editor.value += text; },
          replaceAnchor: (_tabId, from, to) => {
            if (!editor.value.includes(from)) return false;
            editor.value = editor.value.replace(from, to);
            return true;
          },
          getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'k-test', timeout: 30, refine: { enabled: false } } })
        };
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          startMeetingRecording: () => Promise.resolve(JSON.stringify({ loopback: true, microphone: true })),
          splitMeetingRecordingAsync: (reqId, cfg) => { splitCalls.push([reqId, cfg]); return Promise.resolve(); },
          stopMeetingRecordingAsync: () => Promise.resolve()
        };

        await VI.start();
        assert.strictEqual(global.VoiceInput.isRecording(), true);
        const timerBefore = intervals[intervals.length - 1];
        assert.ok(timerBefore && !timerBefore.cleared, 'recording indicator timer started');

        // Degraded fault: warns and continues recording with timer still running.
        global.__onMeetingFault({
          stream: 'microphone',
          hresult: '0x88890004',
          error: 'device invalidated',
          loopbackLive: true,
          microphoneLive: false,
          degraded: true,
          stopped: false,
          hasBufferedAudio: true
        });
        assert.strictEqual(messages.at(-1)[0], 'T:voiceMeetingFaultDegraded');
        assert.strictEqual(messages.at(-1)[2] && messages.at(-1)[2].important, true, 'fallback degraded fault toast sets important: true');
        assert.strictEqual(global.VoiceInput.isRecording(), true, 'degraded fault keeps recording active');
        assert.strictEqual(timerBefore.cleared, false, 'degraded fault keeps timer running');

        // Stopped fault: halts timer while keeping recording recoverable via split or stop.
        global.__onMeetingFault({
          stream: 'loopback',
          hresult: '0x88890004',
          error: 'all devices disconnected',
          loopbackLive: false,
          microphoneLive: false,
          degraded: false,
          stopped: true,
          hasBufferedAudio: true
        });
        assert.strictEqual(messages.at(-1)[0], 'T:voiceMeetingFaultStopped');
        assert.strictEqual(messages.at(-1)[2] && messages.at(-1)[2].important, true, 'fallback stopped fault toast sets important: true');
        assert.strictEqual(timerBefore.cleared, true, 'stopped fault halts the recording timer');
        assert.strictEqual(global.VoiceInput.isRecording(), true, 'stopped fault keeps stop/split recovery available');

        // Split drains buffered snapshot and ends faulted recording without leaving a phantom recording anchor.
        global.VoiceInput.splitAndContinue();
        assert.strictEqual(splitCalls.length, 1, 'splitMeetingRecordingAsync invoked to drain faulted snapshot');
        assert.strictEqual(global.VoiceInput.isRecording(), false, 'draining faulted recording via split transitions to idle');
        const splitId = VI.idFromReqId(splitCalls[0][0]);
        assert.strictEqual(editor.value, VI.buildTranscribingAnchor(splitId), 'faulted split replaces anchor with transcribing marker only');
        global.__onVoiceResult(splitCalls[0][0], 'recovered meeting audio', '', '', '');
        assert.strictEqual(editor.value, 'recovered meeting audio', 'faulted split transcript replaces transcribing marker');
      } finally {
        global.setInterval = prevSetInterval;
        global.clearInterval = prevClearInterval;
      }
    }

    // 19d. BarVoice retains { recovery: true } on empty text and inserts CJK/full-width text without extra ASCII spaces.
    {
      const BarVoice = require('./bar_voice.js');
      const barWrap = createMockNode('div', null);
      const barRow = createMockNode('div', null);
      barRow.parentNode = barWrap;
      const inputEl = createMockNode('input', null);
      const mockDoc = {
        activeElement: inputEl,
        createElement: (tag) => createMockNode(tag, null)
      };
      let sentReqId = '';
      const bv = BarVoice.create({
        document: mockDoc,
        window: { Event: function (t) { this.type = t; } },
        navigator: {
          mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) }
        },
        VoiceInput: global.VoiceInput,
        MediaRecorder: ChunkWebmRecorder,
        Blob: function (p, o) { this.p = p; this.type = o && o.type; },
        blobToBase64: () => Promise.resolve('BAR_AUDIO'),
        t: (k) => 'T:' + k,
        getConfig: () => ({ voice: { apiKey: 'k-test', engine: 'gemini' } }),
        getBackend: () => ({
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          transcribeAudioAsync: (reqId) => { sentReqId = reqId; return Promise.resolve(); }
        }),
        openVoiceSettings: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {}
      });
      bv.attach('ask', { input: inputEl, row: barRow, send: createMockNode('button', null) });
      const statusEl = barWrap.children[0];
      await bv.start('ask');
      bv.toggle('ask'); // stop -> dispatch
      await tick();
      assert.ok(sentReqId.startsWith('bar_'), 'BarVoice dispatched transcription');

      // Empty text result -> must render recovery controls (Retry + Voice Settings).
      assert.strictEqual(bv.handleResult(sentReqId, '', ''), true);
      const actionWrap = statusEl.children.find((c) => c.className === 'bar-voice-status-actions');
      assert.ok(actionWrap, 'BarVoice must retain recovery controls on empty text');
      assert.ok(actionWrap.children.some((b) => b.textContent === 'T:voiceRescueRetry'), 'Retry button shown on empty text');
      assert.ok(actionWrap.children.some((b) => b.textContent === 'T:voiceOpenSettings'), 'Voice Settings button shown on empty text');

      // CJK / full-width boundary spacing in insertText
      inputEl.value = '日本語';
      inputEl.selectionStart = 3;
      inputEl.selectionEnd = 3;
      bv.insertText(inputEl, 'テスト');
      assert.strictEqual(inputEl.value, '日本語テスト', 'no ASCII space inserted between CJK characters');

      inputEl.value = 'メモ：';
      inputEl.selectionStart = 3;
      inputEl.selectionEnd = 3;
      bv.insertText(inputEl, '確認');
      assert.strictEqual(inputEl.value, 'メモ：確認', 'no ASCII space inserted after full-width punctuation');

      inputEl.value = 'hello';
      inputEl.selectionStart = 5;
      inputEl.selectionEnd = 5;
      bv.insertText(inputEl, 'world');
      assert.strictEqual(inputEl.value, 'hello world', 'ASCII space still inserted between Latin words');
    }

    console.log('PASS: No-speech rescue, meeting:fault recovery, keepVoiceCache guard, BarVoice recovery, and CJK spacing all pass.');
  }

  // 20. startMeetingRecording failure uses single surface: showVoiceBanner when available (no voiceMeetingFailed toast), else important toast fallback.
  {
    const banners = [];
    const { log } = makeBridge({
      getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'AIza-key' } }),
      showVoiceBanner: (o) => banners.push(o)
    });
    global.backend = {
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      startMeetingRecording: () => Promise.reject(new Error('WASAPI unavailable')),
      abortMeetingRecording: () => {}
    };
    await VI.start();
    assert.strictEqual(global.VoiceInput.isRecording(), false);
    assert.strictEqual(banners.length, 1, 'inline meeting-error banner is rendered when showVoiceBanner exists');
    assert.strictEqual(banners[0].kind, 'meeting-error');
    assert.strictEqual(banners[0].showCheckAudio, true);
    assert.strictEqual(banners[0].showSettings, true);
    assert.strictEqual(
      log.messages.filter((m) => /T:voiceMeetingFailed/.test(String(m[0]))).length,
      0,
      'showMessage is called zero times for voiceMeetingFailed when showVoiceBanner is defined'
    );

    // Without showVoiceBanner -> falls back to toast with important: true
    const fallbackMsgs = [];
    makeBridge({
      getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'AIza-key' } }),
      showMessage: (text, ms, opts) => fallbackMsgs.push({ text, ms, opts })
    });
    await VI.start();
    assert.strictEqual(global.VoiceInput.isRecording(), false);
    const failMsgs = fallbackMsgs.filter((m) => /T:voiceMeetingFailed/.test(String(m.text)));
    assert.strictEqual(failMsgs.length, 1, 'falls back to voiceMeetingFailed toast when showVoiceBanner is absent');
    assert.strictEqual(failMsgs[0].opts && failMsgs[0].opts.important, true, 'fallback voiceMeetingFailed toast sets important: true');
    console.log('PASS: startMeetingRecording failure routes to single surface (banner or important toast fallback).');
  }

  // 21. Structured voice and meeting error codes localize in EN/JA without CJK leakage and redact secrets.
  {
    const GoText = require('./go_text.js');
    const LlmError = require('./llm_error.js');
    const I18N = loadI18n();
    const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/;
    const prevGoText = global.GoText;
    const prevLlmError = global.LlmError;
    const prevDoc = global.document;
    global.GoText = GoText;
    global.LlmError = LlmError;
    global.document = null;

    const makeLangBridge = (lang) => {
      const toasts = [];
      const pills = [];
      const editor = { value: '', selectionStart: 0, selectionEnd: 0, focus() {} };
      const t = createTranslator(I18N, lang);
      const bridge = {
        getActiveTabId: () => 'tab-i18n',
        getActiveEditor: () => editor,
        getConfig: () => ({
          general: { language: lang },
          voice: { apiKey: 'AIzaSyCfgSecret12345678901234', includeSystemAudio: true, refine: { enabled: false } }
        }),
        t,
        showMessage: (msg) => toasts.push(String(msg)),
        showVoiceRescuePill: (_id, _tab, _anchor, msg) => { pills.push(String(msg)); return true; },
        hideVoiceRescuePill: () => {},
        insertAtCaret: (txt) => { editor.value += txt; },
        insertTextWithUndo: (txt) => { editor.value += txt; },
        replaceAnchor: (_tab, anchor, next) => {
          editor.value = editor.value.includes(anchor) ? editor.value.replace(anchor, next) : next;
          return true;
        }
      };
      global.SykiBridge = bridge;
      return { bridge, toasts, pills, editor };
    };

    try {
      // 21a. No-speech with raw Japanese error + errorCode: SPEECH_NO_SPEECH + noSpeech: true renders localized EN and JA.
      for (const lang of ['en', 'ja']) {
        const { toasts } = makeLangBridge(lang);
        global.__onVoiceResult(
          'voice_ns' + lang,
          '',
          '話し声が検出されませんでした',
          '',
          '',
          { noSpeech: true, errorCode: 'SPEECH_NO_SPEECH', refineErrorCode: '' }
        );
        const msg = toasts.at(-1) || '';
        assert.ok(msg.includes(createTranslator(I18N, lang)('errCodeSpeechNoSpeech')), lang + ' no-speech should resolve from errorCode, got: ' + msg);
        if (lang === 'en') {
          assert.ok(!CJK_RE.test(msg), 'English no-speech message must not contain Japanese: ' + msg);
        }
      }

      // 21b. Cloud auth / rate-limit / transport codes render localized copy without raw backend prefixes.
      for (const [code, key] of [
        ['SPEECH_CLOUD_AUTH', 'errCodeSpeechCloudAuth'],
        ['SPEECH_CLOUD_RATE_LIMIT', 'errCodeSpeechCloudRateLimit'],
        ['SPEECH_CLOUD_TRANSPORT', 'errCodeSpeechCloudTransport']
      ]) {
        const { toasts: enToasts } = makeLangBridge('en');
        global.__onVoiceResult(
          'voice_' + code + 'en',
          '',
          'Gemini APIエラー (401): key=AIzaSyRawSecret12345678901234',
          '/tmp/c.wav',
          '',
          { noSpeech: false, errorCode: code, refineErrorCode: '' }
        );
        const enMsg = enToasts.at(-1) || '';
        assert.ok(enMsg.includes(I18N.en[key]), 'EN should use ' + key + ', got: ' + enMsg);
        assert.ok(!CJK_RE.test(enMsg), 'EN message must not contain Japanese: ' + enMsg);
        assert.ok(!enMsg.includes('AIzaSyRawSecret'), 'EN message must not leak secret');

        const { toasts: jaToasts } = makeLangBridge('ja');
        global.__onVoiceResult(
          'voice_' + code + 'ja',
          '',
          'Gemini APIエラー (401): key=AIzaSyRawSecret12345678901234',
          '/tmp/c.wav',
          '',
          { noSpeech: false, errorCode: code, refineErrorCode: '' }
        );
        assert.ok((jaToasts.at(-1) || '').includes(I18N.ja[key]), 'JA should use ' + key);
      }

      // 21c. Refine failure with refineErrorCode localizes without raw Japanese text in EN.
      {
        const { toasts } = makeLangBridge('en');
        global.__onVoiceResult(
          'voice_refen',
          'transcribed text',
          '',
          '',
          '推敲が5秒以内に終わりませんでした (Bearer tok_secret_987654)',
          { noSpeech: false, errorCode: '', refineErrorCode: 'SPEECH_REFINE_TIMEOUT' }
        );
        const msg = toasts.at(-1) || '';
        assert.ok(msg.includes(I18N.en.errCodeSpeechRefineTimeout), 'EN refine timeout should localize: ' + msg);
        assert.ok(!CJK_RE.test(msg), 'EN refine timeout must not contain Japanese: ' + msg);
        assert.ok(!msg.includes('tok_secret_987654'), 'EN refine timeout must not leak Bearer token');
      }

      // 21d. Uncoded fallback error is redacted and compacted to a single line <= 300 chars.
      {
        const { toasts } = makeLangBridge('en');
        const longLeaky = 'raw fail\nhttps://host/v1?key=secret999\nBearer mytoken123456789\nsk-proj1234567890abcdef\n' + 'x'.repeat(400);
        global.__onVoiceResult('voice_rawredact', '', longLeaky, '/tmp/c.wav', '', {});
        const msg = toasts.at(-1) || '';
        assert.ok(!msg.includes('\n'), 'fallback error must be single-line');
        assert.ok(!msg.includes('secret999'), 'query key must be redacted');
        assert.ok(!msg.includes('mytoken123456789'), 'bearer token must be redacted');
        assert.ok(!msg.includes('sk-proj1234567890abcdef'), 'sk key must be redacted');
        assert.ok(msg.length <= 340, 'fallback error must be bounded by oneLine(300)');
      }

      // 21e. __onMeetingFault resolves MEETING_STREAM_DEGRADED / MEETING_STREAM_STOPPED in EN and redacts secrets.
      {
        global.document = prevDoc;
        const { toasts } = makeLangBridge('en');
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          startMeetingRecording: () => Promise.resolve(JSON.stringify({ loopback: true, microphone: true })),
          abortMeetingRecording: () => {}
        };
        await VI.start();
        global.__onMeetingFault({
          stream: 'microphone',
          hresult: '0x88890004',
          error: 'raw error\nBearer secret_tok_999999',
          errorCode: 'MEETING_STREAM_DEGRADED',
          loopbackLive: true,
          microphoneLive: false,
          degraded: true,
          stopped: false,
          hasBufferedAudio: true
        });
        assert.ok((toasts.at(-1) || '').includes(I18N.en.errCodeMeetingStreamDegraded));
        assert.ok(!(toasts.at(-1) || '').includes('secret_tok_999999'));

        global.__onMeetingFault({
          stream: 'loopback',
          hresult: '0x88890004',
          error: 'raw stopped',
          errorCode: 'MEETING_STREAM_STOPPED',
          loopbackLive: false,
          microphoneLive: false,
          degraded: false,
          stopped: true,
          hasBufferedAudio: true
        });
        assert.ok((toasts.at(-1) || '').includes(I18N.en.errCodeMeetingStreamStopped));
        global.VoiceInput.abort();
      }
      console.log('PASS: structured voice and meeting error codes localize in EN/JA and redact secrets.');
    } finally {
      global.GoText = prevGoText;
      global.LlmError = prevLlmError;
      global.document = prevDoc;
    }

    // 22. Unified voice error formatting: noSpeech / SPEECH_NO_SPEECH localization, secret redaction,
    //     single-line <= 300 char truncation across __onVoiceResult, __onMeetingFault, startMeeting,
    //     handleRescueAction keep/discard, fallback without globals, and BarVoice delegation.
    const makeTr = (lang) => createTranslator(I18N, lang);

    const CONFIGURED_KEY = 'custom-secret-token-987654';
    const LEAKY_ERR = [
      'Upstream failed with https://example.com/v1?key=AIzaSyLeakyQueryKey12345678',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecret',
      'openai=sk-proj1234567890abcdefghij',
      'configured=' + CONFIGURED_KEY,
      '{\n  "error": {\n    "message": "' + 'Z'.repeat(350) + '"\n  }\n}'
    ].join('\n');

    // 21a. Direct formatVoiceError helper: redaction, single-line <= 300, Gemini localization, and no-global fallback
    assert.strictEqual(typeof global.VoiceInput.helpers.formatVoiceError, 'function', 'VoiceInput.helpers.formatVoiceError exported');
    const formattedDirect = global.VoiceInput.helpers.formatVoiceError(LEAKY_ERR, {
      config: { general: { language: 'en' }, voice: { apiKey: CONFIGURED_KEY } },
      t: makeTr('en')
    });
    assert.ok(!formattedDirect.includes('AIzaSyLeakyQueryKey12345678'), 'redacts AIza query key');
    assert.ok(!formattedDirect.includes('eyJhbGciOiJIUzI1NiJ9.supersecret'), 'redacts Bearer token');
    assert.ok(!formattedDirect.includes('sk-proj1234567890abcdefghij'), 'redacts sk- key');
    assert.ok(!formattedDirect.includes(CONFIGURED_KEY), 'redacts configured apiKey');
    assert.ok(!/[\r\n]/.test(formattedDirect), 'collapses multi-line JSON to single line');
    assert.ok(formattedDirect.length <= 300, 'truncates to <= 300 chars, got ' + formattedDirect.length);

    const formattedFallback = global.VoiceInput.helpers.formatVoiceError(LEAKY_ERR, {
      config: { general: { language: 'en' }, voice: { apiKey: CONFIGURED_KEY } },
      t: makeTr('en'),
      GoText: null,
      LlmError: null
    });
    assert.ok(!formattedFallback.includes('AIzaSyLeakyQueryKey12345678'), 'fallback redacts AIza key without LlmError');
    assert.ok(!formattedFallback.includes('eyJhbGciOiJIUzI1NiJ9.supersecret'), 'fallback redacts Bearer without LlmError');
    assert.ok(!formattedFallback.includes('sk-proj1234567890abcdefghij'), 'fallback redacts sk- key without LlmError');
    assert.ok(!formattedFallback.includes(CONFIGURED_KEY), 'fallback redacts configured apiKey without LlmError');
    assert.ok(!/[\r\n]/.test(formattedFallback), 'fallback collapses newlines');
    assert.ok(formattedFallback.length <= 300, 'fallback truncates to <= 300 chars, got ' + formattedFallback.length);

    const formattedGeminiEn = global.VoiceInput.helpers.formatVoiceError('Gemini接続エラー: WinHttpSendRequest timed out', {
      config: { general: { language: 'en' } },
      t: makeTr('en')
    });
    assert.strictEqual(formattedGeminiEn, I18N.en.errCodeSpeechCloudConnectFailed, 'Gemini connect error localized in English');

    // 21b. __onVoiceResult with noSpeech: true (and Japanese err) renders English "No speech was detected." without prefix
    {
      const prevDoc = global.document;
      const bodyChildren = [];
      global.document = {
        head: { appendChild() {} },
        body: {
          children: bodyChildren,
          appendChild(c) { c.parentNode = this; bodyChildren.push(c); return c; },
          removeChild(c) {
            const i = bodyChildren.indexOf(c);
            if (i >= 0) bodyChildren.splice(i, 1);
            c.parentNode = null;
            return c;
          }
        },
        createElement: (tag) => createMockNode(tag, null),
        getElementById: () => null
      };
      try {
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        const messages = [];
        global.SykiBridge = {
          t: makeTr('en'),
          showMessage: (text, ms) => messages.push([text, ms]),
          isEditorVisible: () => true,
          getActiveEditor: () => editor,
          getTabIdForEditor: () => 'tab-en-ns',
          getNoteDir: () => Promise.resolve('C:/notes'),
          insertTextWithUndo: (text) => { editor.value += text; },
          replaceAnchor: (_tabId, from, to) => {
            if (!editor.value.includes(from)) return false;
            editor.value = editor.value.replace(from, to);
            return true;
          },
          getConfig: () => ({ general: { language: 'en' }, voice: { includeSystemAudio: false, apiKey: CONFIGURED_KEY, timeout: 30, refine: { enabled: false } } })
        };
        const sent = [];
        global.SykiBlob = { blobToBase64: () => Promise.resolve('EN_NOSPEECH') };
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          transcribeAudioAsync: (reqId) => { sent.push(reqId); return Promise.resolve(); },
          keepVoiceCache: () => Promise.reject(new Error('keep failed ' + LEAKY_ERR)),
          discardVoiceCache: () => Promise.reject(new Error('discard failed ' + LEAKY_ERR))
        };
        setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });
        global.MediaRecorder = SilentWebmRecorder;
        global.Blob = function (parts, opts) { Object.assign(this, { parts, type: opts && opts.type }); };

        await VI.start();
        global.VoiceInput.toggle();
        await tick();
        const reqId1 = sent[0];
        global.__onVoiceResult(reqId1, '', '話し声が検出されませんでした', 'C:/cache/ns1.wav', '', true);
        const pill1 = bodyChildren.find((el) => el.id === 'voice-rescue-pill');
        assert.ok(pill1, 'rescue pill shown for noSpeech: true');
        const label1 = pill1.children[0].textContent;
        assert.strictEqual(label1, 'No speech was detected.', 'English rescue pill renders localized voiceNoSpeech without prefix');
        assert.ok(!label1.includes('話し声'), 'no raw Japanese in English no-speech pill');
        assert.ok(!label1.includes('Transcription failed'), 'no Transcription failed prefix on no-speech');
        pill1.children[1].children[4].listeners.click[0]({ stopPropagation() {} });

        // Also check SPEECH_NO_SPEECH inference when noSpeech flag is omitted
        await VI.start();
        global.VoiceInput.toggle();
        await tick();
        const reqId2 = sent[1];
        global.__onVoiceResult(reqId2, '', '話し声が検出されませんでした', 'C:/cache/ns2.wav', '');
        const pill2 = bodyChildren.find((el) => el.id === 'voice-rescue-pill');
        assert.strictEqual(pill2.children[0].textContent, 'No speech was detected.', 'SPEECH_NO_SPEECH code maps to voiceNoSpeech even without flag');
        pill2.children[1].children[4].listeners.click[0]({ stopPropagation() {} });

        // Leaky cloud transcription error -> redacted, single-line, <= 300 chars in rescue pill
        await VI.start();
        global.VoiceInput.toggle();
        await tick();
        const reqId3 = sent[2];
        global.__onVoiceResult(reqId3, '', LEAKY_ERR, 'C:/cache/err3.wav', '', false);
        const pill3 = bodyChildren.find((el) => el.id === 'voice-rescue-pill');
        const label3 = pill3.children[0].textContent;
        assert.ok(!label3.includes('AIzaSyLeakyQueryKey12345678'), 'rescue pill redacts AIza key');
        assert.ok(!label3.includes('eyJhbGciOiJIUzI1NiJ9.supersecret'), 'rescue pill redacts Bearer token');
        assert.ok(!label3.includes('sk-proj1234567890abcdefghij'), 'rescue pill redacts sk- key');
        assert.ok(!label3.includes(CONFIGURED_KEY), 'rescue pill redacts configured apiKey');
        assert.ok(!/[\r\n]/.test(label3), 'rescue pill error is single line');

        // Leaky refineErr -> redacted single-line toast
        await VI.start();
        global.VoiceInput.toggle();
        await tick();
        const reqId4 = sent[3];
        global.__onVoiceResult(reqId4, 'spoken text', '', '', LEAKY_ERR, false);
        const refineToast = String(messages.at(-1)[0]);
        assert.ok(!refineToast.includes('AIzaSyLeakyQueryKey12345678'), 'refineErr toast redacts AIza key');
        assert.ok(!refineToast.includes(CONFIGURED_KEY), 'refineErr toast redacts configured apiKey');
        assert.ok(!/[\r\n]/.test(refineToast), 'refineErr toast is single line');

        // Toast fallback when rescue pill cannot mount: noSpeech renders without "Transcription failed:" prefix
        await VI.start();
        global.VoiceInput.toggle();
        await tick();
        const reqId5 = sent[4];
        const savedDoc = global.document;
        global.document = { body: null };
        try {
          global.__onVoiceResult(reqId5, '', '話し声が検出されませんでした', '', '', true);
          assert.strictEqual(messages.at(-1)[0], 'No speech was detected.', 'toast fallback for noSpeech omits Transcription failed prefix');
        } finally {
          global.document = savedDoc;
        }

        // handleRescueAction keep & discard catch blocks redact secrets from error params
        const idKeep = VI.idFromReqId(reqId3);
        const keepAnchor = VI.buildRescueAnchor(idKeep);
        editor.value = keepAnchor;
        const keepIdx = editor.value.indexOf('[Save audio]');
        const keepPos = (keepIdx >= 0 ? keepIdx : editor.value.indexOf('[音声保存]')) + 2;
        editor.selectionStart = keepPos;
        editor.selectionEnd = keepPos;
        const capturedKeepParams = [];
        const origT = global.SykiBridge.t;
        global.SykiBridge.t = (key, params) => {
          if (key === 'voiceKeepFailed' || key === 'voiceDiscardFailed') capturedKeepParams.push([key, params]);
          return origT(key, params);
        };
        global.VoiceInput.handleEditorClick(editor, {});
        await tick();
        const discardIdx = editor.value.indexOf('[Discard]');
        const discardPos = (discardIdx >= 0 ? discardIdx : editor.value.indexOf('[破棄]')) + 2;
        editor.selectionStart = discardPos;
        editor.selectionEnd = discardPos;
        global.VoiceInput.handleEditorClick(editor, {});
        await tick();
        global.SykiBridge.t = origT;
        assert.strictEqual(capturedKeepParams.length, 2, 'both keep and discard catch handlers ran');
        for (const [k, p] of capturedKeepParams) {
          assert.ok(p && typeof p.error === 'string', k + ' passes formatted error param');
          assert.ok(!p.error.includes('AIzaSyLeakyQueryKey12345678'), k + ' redacts AIza key');
          assert.ok(!p.error.includes(CONFIGURED_KEY), k + ' redacts configured apiKey');
          assert.ok(!/[\r\n]/.test(p.error), k + ' collapses newlines');
          assert.ok(p.error.length <= 300, k + ' truncates to <= 300 chars');
        }
      } finally {
        global.document = prevDoc;
      }
    }

    // 21c. startMeeting failure and __onMeetingFault redact secrets and collapse multi-line JSON
    {
      const prevSetInterval = global.setInterval;
      const prevClearInterval = global.clearInterval;
      global.setInterval = () => 1;
      global.clearInterval = () => {};
      const warnEl = { textContent: '' };
      const indicatorEl = Object.assign(createMockNode('div', null), {
        querySelector: (sel) => (sel === '.rec-warn' ? warnEl : null)
      });
      const prevDoc = global.document;
      global.document = {
        getElementById: (id) => (id === 'stat-recording' ? indicatorEl : null),
        createElement: () => ({ className: '', textContent: '', title: '', setAttribute() {}, addEventListener() {}, appendChild() {} }),
        body: { appendChild() {}, removeChild() {} }
      };
      try {
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        const messages = [];
        const banners = [];
        global.SykiBridge = {
          t: makeTr('en'),
          showMessage: (text, ms) => messages.push([text, ms]),
          showVoiceBanner: (o) => banners.push(o),
          isEditorVisible: () => true,
          getActiveEditor: () => editor,
          getTabIdForEditor: () => 'tab-fault-redact',
          insertTextWithUndo: (text) => { editor.value += text; },
          replaceAnchor: (_tabId, from, to) => {
            if (!editor.value.includes(from)) return false;
            editor.value = editor.value.replace(from, to);
            return true;
          },
          getConfig: () => ({ general: { language: 'en' }, voice: { includeSystemAudio: true, apiKey: CONFIGURED_KEY, timeout: 30, refine: { enabled: false } } })
        };
        global.backend = {
          getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
          startMeetingRecording: () => Promise.reject(new Error(LEAKY_ERR)),
          abortMeetingRecording: () => Promise.resolve()
        };
        await VI.start();
        assert.strictEqual(banners.length, 1, 'startMeeting failure renders banner');
        assert.ok(!banners[0].text.includes('AIzaSyLeakyQueryKey12345678'), 'startMeeting banner redacts AIza key');
        assert.ok(!banners[0].text.includes(CONFIGURED_KEY), 'startMeeting banner redacts configured apiKey');
        assert.ok(!/[\r\n]/.test(banners[0].text), 'startMeeting banner is single line');

        global.backend.startMeetingRecording = () => Promise.resolve(JSON.stringify({ loopback: true, microphone: true }));
        await VI.start();
        global.__onMeetingFault({
          stream: 'microphone',
          error: LEAKY_ERR,
          degraded: true,
          stopped: false
        });
        const faultToast = String(messages.at(-1)[0]);
        assert.ok(!faultToast.includes('AIzaSyLeakyQueryKey12345678'), 'meeting fault toast redacts AIza key');
        assert.ok(!faultToast.includes('eyJhbGciOiJIUzI1NiJ9.supersecret'), 'meeting fault toast redacts Bearer token');
        assert.ok(!faultToast.includes('sk-proj1234567890abcdefghij'), 'meeting fault toast redacts sk- key');
        assert.ok(!faultToast.includes(CONFIGURED_KEY), 'meeting fault toast redacts configured apiKey');
        assert.ok(!/[\r\n]/.test(faultToast), 'meeting fault toast is single line');
        assert.ok(!warnEl.textContent.includes(CONFIGURED_KEY), 'meeting warning label redacts configured apiKey');
        assert.ok(!indicatorEl.title.includes(CONFIGURED_KEY), 'meeting warning title redacts configured apiKey');
        global.VoiceInput.abort();
      } finally {
        global.document = prevDoc;
        global.setInterval = prevSetInterval;
        global.clearInterval = prevClearInterval;
      }
    }

    // 21d. BarVoice delegates to VoiceInput.helpers.formatVoiceError and handles noSpeech: true
    {
      const BarVoice = require('./bar_voice.js');
      let delegatedCount = 0;
      const origFmt = global.VoiceInput.helpers.formatVoiceError;
      global.VoiceInput.helpers.formatVoiceError = function () {
        delegatedCount++;
        return origFmt.apply(this, arguments);
      };
      try {
        const barWrap = createMockNode('div', null);
        const barRow = createMockNode('div', null);
        barRow.parentNode = barWrap;
        const inputEl = createMockNode('input', null);
        let sentReqId = '';
        const bv = BarVoice.create({
          document: { activeElement: inputEl, createElement: (tag) => createMockNode(tag, null) },
          window: global,
          navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } },
          VoiceInput: global.VoiceInput,
          MediaRecorder: ChunkWebmRecorder,
          Blob: function (p, o) { this.p = p; this.type = o && o.type; },
          blobToBase64: () => Promise.resolve('DELEG_AUDIO'),
          t: makeTr('en'),
          getConfig: () => ({ general: { language: 'en' }, voice: { apiKey: CONFIGURED_KEY, engine: 'gemini' } }),
          getBackend: () => ({
            getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
            transcribeAudioAsync: (reqId) => { sentReqId = reqId; return Promise.resolve(); }
          }),
          setTimeout: () => 1,
          clearTimeout: () => {},
          setInterval: () => 1,
          clearInterval: () => {}
        });
        bv.attach('ask', { input: inputEl, row: barRow, send: createMockNode('button', null) });
        await bv.start('ask');
        bv.toggle('ask');
        await tick();
        bv.handleResult(sentReqId, '', LEAKY_ERR, false);
        assert.strictEqual(delegatedCount, 1, 'BarVoice.formatFailure delegates to VoiceInput.helpers.formatVoiceError');
        const statusText = barWrap.children[0].children[0].textContent;
        assert.ok(!statusText.includes(CONFIGURED_KEY), 'BarVoice delegated output redacts configured apiKey');

        // BarVoice handles noSpeech: true cleanly
        await bv.start('ask');
        bv.toggle('ask');
        await tick();
        bv.handleResult(sentReqId, '', '話し声が検出されませんでした', true);
        assert.strictEqual(barWrap.children[0].children[0].textContent, I18N.en.barVoiceNoSpeech, 'BarVoice renders barVoiceNoSpeech when noSpeech is true');
      } finally {
        global.VoiceInput.helpers.formatVoiceError = origFmt;
      }
    }

    console.log('PASS: Unified voice error formatting, noSpeech localization, redaction, truncation, and BarVoice delegation all pass.');
  }

  // 22. isMeetingCachePath, post-restart meeting retry, consecutive partial failures, user-edited partial text, and cache cleanup.
  {
    assert.strictEqual(VI.isMeetingCachePath('voice_cache/meeting-20261119-195000.wav'), true, 'flat meeting-*.wav is detected');
    assert.strictEqual(VI.isMeetingCachePath('C:\\Users\\u\\syki\\voice_cache\\meeting-seg-20261119-195000-123.wav'), true, 'flat meeting-seg-*.wav is detected');
    assert.strictEqual(VI.isMeetingCachePath('meeting/foo_002.wav'), true, 'legacy nested meeting/*_002.wav stays compatible');
    assert.strictEqual(VI.isMeetingCachePath('voice_cache/voice-20261119-195000.wav'), false, 'non-meeting dictation wav is rejected');
    assert.strictEqual(VI.isMeetingCachePath('C:\\Users\\u\\syki\\voice_cache\\20261119-195000.webm'), false, 'non-meeting dictation webm is rejected');
    assert.strictEqual(VI.isMeetingCachePath('voice_cache/my-meeting-20261119.wav'), false, 'prefixed non-meeting filename is rejected');
    assert.strictEqual(VI.isMeetingCachePath(null), false, 'non-string path is rejected');

    const prevBridge = global.SykiBridge;
    const prevBackend = global.backend;
    const prevVP = global.VoiceProfiles;
    const prevVoiceInput = global.VoiceInput;
    const prevOnVoiceResult = global.__onVoiceResult;
    const prevOnMeetingFault = global.__onMeetingFault;
    const voiceInputPath = require.resolve('./voice_input.js');
    const prevCacheModule = require.cache[voiceInputPath];

    global.VoiceProfiles = require('./voice_profiles.js');
    global.localStorage._reset();

    const makeMeetingRescueBridge = (editor, replaceLog) => ({
      t: (key) => 'T:' + key,
      showMessage: () => {},
      isEditorVisible: () => true,
      getActiveEditor: () => editor,
      getTabIdForEditor: () => 'tab-r',
      getTabText: (tabId) => (tabId === 'tab-r' ? editor.value : null),
      getNoteDir: () => Promise.resolve('C:/notes'),
      insertTextWithUndo: (text) => { editor.value += text; },
      replaceAnchor: (tabId, from, to) => {
        if (replaceLog) replaceLog.push([tabId, from, to]);
        if (!editor.value.includes(from)) return false;
        editor.value = editor.value.replaceAll(from, to);
        return true;
      },
      getConfig: () => ({
        voice: Object.assign({ includeSystemAudio: true, refine: { enabled: true } }, {
          realtime: { engine: 'gemini', model: 'gemini-3.5-transcribe' },
          batch: { engine: 'gemini', model: 'qwen3-omni', apiStyle: 'openai' }
        })
      })
    });

    const reloadVoiceInput = () => {
      delete require.cache[voiceInputPath];
      return require('./voice_input.js');
    };

    try {
      // 21a. Post-restart retry (empty in-memory jobs map) for meeting-*.wav (structured entry) and meeting-seg-*.wav (legacy string entry).
      {
        const freshVI = reloadVoiceInput();
        const retryCalls = [];
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        global.SykiBridge = makeMeetingRescueBridge(editor);
        global.backend = {
          retryVoiceCacheAsync: (reqId, path, json) => {
            retryCalls.push([reqId, path, JSON.parse(json)]);
            return Promise.resolve();
          }
        };

        const id1 = 'mr01';
        const path1 = 'voice_cache/meeting-20261119-195000.wav';
        const anchor1 = freshVI.buildRescueAnchor(id1);
        editor.value = '区間1の結果\n\n' + anchor1;
        global.localStorage.setItem('syki_voice_cache_v1', JSON.stringify({
          [id1]: { path: path1, partial: '区間1の結果', meeting: true }
        }));

        const click1 = editor.value.indexOf('[再試行(id:' + id1 + ')]') + 2;
        editor.selectionStart = click1;
        editor.selectionEnd = click1;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true, 'post-restart meeting-*.wav click triggers retry');
        assert.strictEqual(retryCalls.length, 1);
        assert.strictEqual(retryCalls[0][1], path1);
        assert.strictEqual(retryCalls[0][2].timeout, 300, 'post-restart meeting-*.wav retry uses 300s timeout');
        assert.strictEqual(retryCalls[0][2].apiStyle, 'openai', 'post-restart meeting-*.wav retry uses batch profile');
        assert.strictEqual(retryCalls[0][2].refine, undefined, 'post-restart meeting-*.wav retry omits refine');

        global.__onVoiceResult(retryCalls[0][0], '区間1の結果\n区間2の結果', '', '', '');
        assert.strictEqual(editor.value, '区間1の結果\n区間2の結果', 'post-restart full-file retry replaces partial span without duplicating chunk 1');
        assert.strictEqual(JSON.parse(global.localStorage.getItem('syki_voice_cache_v1') || '{}')[id1], undefined, 'cache cleared after post-restart success');

        // Legacy string-only cache entry for meeting-seg-*.wav after restart
        const id2 = 'ms02';
        const path2 = 'C:\\Users\\u\\syki\\voice_cache\\meeting-seg-20261119-195000-123.wav';
        const anchor2 = freshVI.buildRescueAnchor(id2);
        editor.value = anchor2;
        global.localStorage.setItem('syki_voice_cache_v1', JSON.stringify({ [id2]: path2 }));

        const click2 = editor.value.indexOf('[再試行(id:' + id2 + ')]') + 2;
        editor.selectionStart = click2;
        editor.selectionEnd = click2;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true, 'post-restart legacy string meeting-seg-*.wav click triggers retry');
        assert.strictEqual(retryCalls.length, 2);
        assert.strictEqual(retryCalls[1][1], path2);
        assert.strictEqual(retryCalls[1][2].timeout, 300, 'post-restart meeting-seg-*.wav retry uses 300s timeout');
        assert.strictEqual(retryCalls[1][2].apiStyle, 'openai', 'post-restart meeting-seg-*.wav retry uses batch profile');
        assert.strictEqual(retryCalls[1][2].refine, undefined, 'post-restart meeting-seg-*.wav retry omits refine');

        global.__onVoiceResult(retryCalls[1][0], 'セグメント結果', '', '', '');
        assert.strictEqual(editor.value, 'セグメント結果');
      }

      // 21b. Second consecutive partial failure updates partial span cleanly without duplicating chunk 1.
      {
        const freshVI = reloadVoiceInput();
        const retryCalls = [];
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        global.SykiBridge = makeMeetingRescueBridge(editor);
        global.backend = {
          startMeetingRecording: () => Promise.resolve(JSON.stringify({ microphone: true, system: true })),
          stopMeetingRecordingAsync: (reqId) => { retryCalls.push(['stop', reqId]); return Promise.resolve(); },
          retryVoiceCacheAsync: (reqId, path, json) => {
            retryCalls.push(['retry', reqId, path, JSON.parse(json)]);
            return Promise.resolve();
          }
        };

        await freshVI.start();
        global.VoiceInput.toggle();
        const reqId = retryCalls[0][1];
        const id = freshVI.idFromReqId(reqId);
        const path = 'voice_cache/meeting-20261119-195100.wav';
        const rescue = freshVI.buildRescueAnchor(id);

        // First partial failure
        global.__onVoiceResult(reqId, '区間1の結果', 'chunk 2 failed', path, '');
        assert.strictEqual(editor.value, '区間1の結果\n\n' + rescue);

        // Click Retry -> second consecutive partial failure
        let clickPos = editor.value.indexOf('[再試行(id:' + id + ')]') + 2;
        editor.selectionStart = clickPos;
        editor.selectionEnd = clickPos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true);
        global.__onVoiceResult(retryCalls[1][1], '区間1の結果\n区間2の結果', 'chunk 3 failed', path, '');
        assert.strictEqual(editor.value, '区間1の結果\n区間2の結果\n\n' + rescue, 'second partial failure updates partial span without duplicating chunk 1');
        const midCache = JSON.parse(global.localStorage.getItem('syki_voice_cache_v1') || '{}')[id];
        assert.strictEqual(midCache && midCache.partial, '区間1の結果\n区間2の結果', 'stored partial is updated on consecutive partial failure');

        // Click Retry -> final success
        clickPos = editor.value.indexOf('[再試行(id:' + id + ')]') + 2;
        editor.selectionStart = clickPos;
        editor.selectionEnd = clickPos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true);
        global.__onVoiceResult(retryCalls[2][1], '区間1の結果\n区間2の結果\n区間3の結果', '', '', '');
        assert.strictEqual(editor.value, '区間1の結果\n区間2の結果\n区間3の結果', 'final success replaces updated partial span cleanly');
      }

      // 21c. User edits partial text before retrying -> edited text is preserved, only waiting marker is replaced.
      {
        const freshVI = reloadVoiceInput();
        const retryCalls = [];
        const replaceLog = [];
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        global.SykiBridge = makeMeetingRescueBridge(editor, replaceLog);
        global.backend = {
          retryVoiceCacheAsync: (reqId, path, json) => {
            retryCalls.push([reqId, path, JSON.parse(json)]);
            return Promise.resolve();
          }
        };

        const id = 'ed03';
        const path = 'voice_cache/meeting-20261119-195200.wav';
        const rescue = freshVI.buildRescueAnchor(id);
        global.localStorage.setItem('syki_voice_cache_v1', JSON.stringify({
          [id]: { path: path, partial: '区間1の結果', meeting: true }
        }));
        // User manually edited '区間1の結果' to '区間1の結果（ユーザー編集）'
        editor.value = '区間1の結果（ユーザー編集）\n\n' + rescue;

        const clickPos = editor.value.indexOf('[再試行(id:' + id + ')]') + 2;
        editor.selectionStart = clickPos;
        editor.selectionEnd = clickPos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true);

        const waiting = freshVI.buildTranscribingAnchor(id);
        replaceLog.length = 0;
        global.__onVoiceResult(retryCalls[0][0], '区間1の結果\n区間2の結果', '', '', '');
        assert.strictEqual(editor.value, '区間1の結果（ユーザー編集）\n\n区間1の結果\n区間2の結果', 'user-edited partial text is preserved and only waiting marker is replaced');
        assert.strictEqual(replaceLog.length, 1, 'replaceAnchor is called once with waitingAnchor only (no missing-span append)');
        assert.strictEqual(replaceLog[0][1], waiting);
      }

      // 21d. Keep and Discard clear structured cache entries (including partial and meeting metadata).
      {
        const freshVI = reloadVoiceInput();
        const editor = { value: '', selectionStart: 0, selectionEnd: 0 };
        global.SykiBridge = makeMeetingRescueBridge(editor);
        global.backend = {
          keepVoiceCache: () => Promise.resolve({ relPath: './assets/meeting.wav' }),
          discardVoiceCache: () => Promise.resolve()
        };

        const idKeep = 'kp04';
        const anchorKeep = freshVI.buildRescueAnchor(idKeep);
        editor.value = '区間1の結果\n\n' + anchorKeep;
        global.localStorage.setItem('syki_voice_cache_v1', JSON.stringify({
          [idKeep]: { path: 'voice_cache/meeting-20261119-195300.wav', partial: '区間1の結果', meeting: true }
        }));
        let pos = editor.value.indexOf('[音声保存]') + 2;
        editor.selectionStart = pos;
        editor.selectionEnd = pos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true);
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(JSON.parse(global.localStorage.getItem('syki_voice_cache_v1') || '{}')[idKeep], undefined, 'Keep clears structured cache entry');

        const idDisc = 'ds05';
        const anchorDisc = freshVI.buildRescueAnchor(idDisc);
        editor.value = '区間1の結果\n\n' + anchorDisc;
        global.localStorage.setItem('syki_voice_cache_v1', JSON.stringify({
          [idDisc]: { path: 'voice_cache/meeting-20261119-195400.wav', partial: '区間1の結果', meeting: true }
        }));
        pos = editor.value.indexOf('[破棄]') + 1;
        editor.selectionStart = pos;
        editor.selectionEnd = pos;
        assert.strictEqual(global.VoiceInput.handleEditorClick(editor), true);
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(JSON.parse(global.localStorage.getItem('syki_voice_cache_v1') || '{}')[idDisc], undefined, 'Discard clears structured cache entry');
      }
    } finally {
      require.cache[voiceInputPath] = prevCacheModule;
      global.VoiceInput = prevVoiceInput;
      global.__onVoiceResult = prevOnVoiceResult;
      global.__onMeetingFault = prevOnMeetingFault;
      global.SykiBridge = prevBridge;
      global.backend = prevBackend;
      global.VoiceProfiles = prevVP;
    }
    console.log('PASS: isMeetingCachePath, post-restart meeting retry, consecutive partial failures, user-edited partial text, and cache cleanup all pass.');
  }

  // 23. __onMeetingFault routes to single surface: visible #stat-recording .rec-warn (no toast), else important toast fallback when hidden or missing .rec-warn.
  {
    const realGet = global.document.getElementById;
    try {
      // 21a. Visible #stat-recording with .rec-warn -> updates inline warning, emits zero toasts.
      const visibleHost = createRecordingHost(true);
      global.document.getElementById = (id) => (id === 'stat-recording' ? visibleHost : null);
      const visibleMsgs = [];
      makeBridge({
        getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'AIza-key' } }),
        showMessage: (text, ms, opts) => visibleMsgs.push({ text, ms, opts })
      });
      global.backend = {
        getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
        startMeetingRecording: () => Promise.resolve(JSON.stringify({ loopback: true, microphone: true })),
        abortMeetingRecording: () => {}
      };

      await VI.start();
      assert.strictEqual(visibleHost.classes.has('hidden'), false, '#stat-recording is visible during meeting recording');
      visibleMsgs.length = 0;

      global.__onMeetingFault({ stream: 'microphone', error: 'mic unplugged', degraded: true, stopped: false, microphoneLive: false });
      assert.strictEqual(visibleHost.part('.rec-warn').textContent, 'T:voiceMeetingFaultDegraded');
      assert.strictEqual(visibleHost.classes.has('is-warning'), true);
      assert.strictEqual(visibleHost.title, 'T:voiceMeetingFaultDegraded');
      assert.strictEqual(visibleMsgs.length, 0, 'visible #stat-recording suppresses degraded fault toast');

      global.__onMeetingFault({ stream: 'loopback', error: 'all devices lost', degraded: false, stopped: true });
      assert.strictEqual(visibleHost.part('.rec-warn').textContent, 'T:voiceMeetingFaultStopped');
      assert.strictEqual(visibleHost.classes.has('is-warning'), true);
      assert.strictEqual(visibleHost.title, 'T:voiceMeetingFaultStopped');
      assert.strictEqual(visibleMsgs.length, 0, 'visible #stat-recording suppresses stopped fault toast');
      global.VoiceInput.abort();

      // 21b. Hidden #stat-recording (.hidden class or hidden property) -> falls back to important toast.
      const hiddenHost = createRecordingHost(true);
      global.document.getElementById = (id) => (id === 'stat-recording' ? hiddenHost : null);
      const hiddenMsgs = [];
      makeBridge({
        getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'AIza-key' } }),
        showMessage: (text, ms, opts) => hiddenMsgs.push({ text, ms, opts })
      });

      await VI.start();
      hiddenMsgs.length = 0;
      hiddenHost.classes.add('hidden');
      global.__onMeetingFault({ stream: 'microphone', error: 'mic lost', degraded: true, stopped: false });
      assert.strictEqual(hiddenMsgs.length, 1, 'hidden (.hidden) #stat-recording falls back to degraded fault toast');
      assert.strictEqual(hiddenMsgs[0].text, 'T:voiceMeetingFaultDegraded');
      assert.strictEqual(hiddenMsgs[0].opts && hiddenMsgs[0].opts.important, true, 'hidden-host degraded toast sets important: true');
      assert.strictEqual(hiddenHost.part('.rec-warn').textContent, '', 'hidden host .rec-warn is not mutated');

      hiddenHost.classes.delete('hidden');
      hiddenHost.hidden = true;
      global.__onMeetingFault({ stream: 'loopback', error: 'devices lost', degraded: false, stopped: true });
      assert.strictEqual(hiddenMsgs.length, 2, 'hidden (hidden=true) #stat-recording falls back to stopped fault toast');
      assert.strictEqual(hiddenMsgs[1].text, 'T:voiceMeetingFaultStopped');
      assert.strictEqual(hiddenMsgs[1].opts && hiddenMsgs[1].opts.important, true, 'hidden-host stopped toast sets important: true');
      global.VoiceInput.abort();

      // 21c. #stat-recording without .rec-warn -> falls back to important toast.
      const noWarnHost = createRecordingHost(false);
      global.document.getElementById = (id) => (id === 'stat-recording' ? noWarnHost : null);
      const noWarnMsgs = [];
      makeBridge({
        getConfig: () => ({ voice: { includeSystemAudio: true, apiKey: 'AIza-key' } }),
        showMessage: (text, ms, opts) => noWarnMsgs.push({ text, ms, opts })
      });

      await VI.start();
      noWarnMsgs.length = 0;
      global.__onMeetingFault({ stream: 'microphone', error: 'mic lost', degraded: true, stopped: false });
      assert.strictEqual(noWarnMsgs.length, 1, '#stat-recording lacking .rec-warn falls back to degraded fault toast');
      assert.strictEqual(noWarnMsgs[0].text, 'T:voiceMeetingFaultDegraded');
      assert.strictEqual(noWarnMsgs[0].opts && noWarnMsgs[0].opts.important, true, 'no-.rec-warn degraded toast sets important: true');

      global.__onMeetingFault({ stream: 'loopback', error: 'devices lost', degraded: false, stopped: true });
      assert.strictEqual(noWarnMsgs.length, 2, '#stat-recording lacking .rec-warn falls back to stopped fault toast');
      assert.strictEqual(noWarnMsgs[1].text, 'T:voiceMeetingFaultStopped');
      assert.strictEqual(noWarnMsgs[1].opts && noWarnMsgs[1].opts.important, true, 'no-.rec-warn stopped toast sets important: true');
      global.VoiceInput.abort();
    } finally {
      global.document.getElementById = realGet;
    }
    console.log('PASS: __onMeetingFault routes to single surface (#stat-recording .rec-warn or important toast fallback).');
  }

  // 22. Queue-backed #voice-rescue-pill: concurrent splitAndContinue failures, count indicator,
  // deduplication, batch retry, mixed Save/Discard actions, inline/late sync, Escape/Close advancement, EN/JA i18n, and polite A11y announcements.
  {
    const A11y = require('./a11y.js');
    const enDict = require('./i18n_en.js');
    const jaDict = require('./i18n_ja.js');
    const prevDoc = global.document;
    const prevA11y = global.A11y;
    const prevStorage = global.localStorage;
    const prevBlob = global.SykiBlob;

    function makeRealTr(dict) {
      return (key, params) => {
        if (!(key in dict)) return key;
        let out = String(dict[key]);
        if (params && typeof params === 'object') {
          for (const k of Object.keys(params)) {
            out = out.split('{' + k + '}').join(String(params[k]));
          }
        }
        return out;
      };
    }

    function createQueueTestEnv(lang, dict) {
      const store = new Map();
      global.localStorage = {
        getItem(k) { return store.has(k) ? store.get(k) : null; },
        setItem(k, v) { store.set(k, String(v)); },
        removeItem(k) { store.delete(k); }
      };
      const byId = {};
      const makeNode = (tag, id) => {
        const node = {
          tag, tagName: String(tag || 'DIV').toUpperCase(), id: id || '', className: '', textContent: '', type: '',
          disabled: false, isConnected: true, attrs: {}, children: [], listeners: {}, parentNode: null,
          setAttribute(k, v) { this.attrs[k] = v; },
          getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
          addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
          removeEventListener(type, fn) { if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((f) => f !== fn); },
          appendChild(child) { child.parentNode = this; child.isConnected = true; this.children.push(child); if (child.id) byId[child.id] = child; return child; },
          removeChild(child) { child.parentNode = null; child.isConnected = false; this.children = this.children.filter((c) => c !== child); return child; },
          contains(other) {
            let cur = other;
            while (cur) { if (cur === this) return true; cur = cur.parentNode; }
            return false;
          },
          focus() { global.document.activeElement = this; },
          dispatch(type, ev) {
            const event = Object.assign({
              target: this, key: '', code: '', isComposing: false, keyCode: 0,
              preventDefault() { this.defaultPrevented = true; },
              stopPropagation() { this.propagationStopped = true; }
            }, ev || {});
            (this.listeners[type] || []).slice().forEach((fn) => fn(event));
            return event;
          }
        };
        if (id) byId[id] = node;
        return node;
      };
      const body = makeNode('body', '');
      const editor = makeNode('textarea', 'editor');
      editor.value = '';
      editor.selectionStart = 0;
      editor.selectionEnd = 0;
      const opener = makeNode('button', 'btn-voice-queue-opener');
      body.appendChild(editor);
      body.appendChild(opener);
      global.document = {
        documentElement: { lang: lang },
        head: { appendChild() {} },
        body: body,
        activeElement: opener,
        createElement: (tag) => makeNode(tag, ''),
        getElementById: (id) => byId[id] || null
      };
      const announced = [];
      global.A11y = Object.assign({}, A11y, {
        announce: (msg, politeness) => { announced.push([msg, politeness]); return msg; }
      });
      const messages = [];
      const sent = [];
      const retried = [];
      const kept = [];
      const discarded = [];
      global.SykiBridge = {
        t: dict ? makeRealTr(dict) : (k) => k,
        showMessage: (text, ms, opts) => messages.push({ text, ms, opts }),
        isEditorVisible: () => true,
        getActiveEditor: () => editor,
        getTabIdForEditor: () => 'tab-q',
        getNoteDir: () => Promise.resolve('C:/notes'),
        insertTextWithUndo: (text) => { editor.value += text; },
        replaceAnchor: (_tabId, from, to) => {
          if (!editor.value.includes(from)) return false;
          editor.value = editor.value.replace(from, to);
          return true;
        },
        getConfig: () => ({ general: { language: lang }, voice: { includeSystemAudio: false, apiKey: 'AIza-test-key', timeout: 30, refine: { enabled: false } } })
      };
      global.SykiBlob = { blobToBase64: () => Promise.resolve('QUEUE_AUDIO_B64') };
      global.MediaRecorder = SilentWebmRecorder;
      global.Blob = function (parts, opts) { Object.assign(this, { parts, type: opts && opts.type }); };
      global.backend = {
        getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
        transcribeAudioAsync: (reqId) => { sent.push(reqId); return Promise.resolve(); },
        retryVoiceCacheAsync: (reqId, cachePath) => { retried.push([reqId, cachePath]); return Promise.resolve(); },
        keepVoiceCache: (cachePath) => { kept.push(cachePath); return Promise.resolve({ relPath: './assets/saved.wav' }); },
        discardVoiceCache: (cachePath) => { discarded.push(cachePath); return Promise.resolve(); }
      };
      setNavigator({ mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] }) } });
      return { body, editor, opener, announced, messages, sent, retried, kept, discarded };
    }

    try {
      // 22a. Three concurrent segments via splitAndContinue fail -> single pill, EN "1 of 3" + "Retry all (3)",
      // deduplication on repeat failure, polite A11y.announce, and batch retry with missing cache isolation.
      {
        const env = createQueueTestEnv('en', enDict);
        useFakeTimers();
        await VI.start();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.toggle();
        await tick();
        assert.strictEqual(env.sent.length, 3, 'three concurrent segments dispatched via splitAndContinue');
        const [req1, req2, req3] = env.sent;
        env.announced.length = 0;

        global.__onVoiceResult(req1, '', 'offline 1', 'C:/cache/seg1.wav', '');
        let pills = env.body.children.filter((el) => el.id === 'voice-rescue-pill');
        assert.strictEqual(pills.length, 1, 'single rescue pill mounted on first failure');
        const pill = pills[0];
        assert.strictEqual(pill.children[0].textContent, 'Transcription failed: offline 1', 'single failure keeps exact copy without count');
        assert.strictEqual(pill.children[1].children.length, 5, 'five-button layout preserved');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry', 'single failure keeps Retry button');

        global.__onVoiceResult(req2, '', 'offline 2', 'C:/cache/seg2.wav', '');
        pills = env.body.children.filter((el) => el.id === 'voice-rescue-pill');
        assert.strictEqual(pills.length, 1, 'second failure updates existing pill without stacking');
        assert.strictEqual(pills[0], pill, 'existing DOM element is updated in place');
        assert.strictEqual(pill.children[0].textContent, '1 of 2 — Transcription failed: offline 1');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry all (2)');
        assert.deepStrictEqual(env.announced.at(-1), ['2 failed transcriptions in recovery queue', 'polite']);

        global.__onVoiceResult(req3, '', 'offline 3', 'C:/cache/seg3.wav', '');
        pills = env.body.children.filter((el) => el.id === 'voice-rescue-pill');
        assert.strictEqual(pills.length, 1, 'third failure keeps single pill');
        assert.strictEqual(pill.children[0].textContent, '1 of 3 — Transcription failed: offline 1');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry all (3)');
        assert.deepStrictEqual(env.announced.at(-1), ['3 failed transcriptions in recovery queue', 'polite']);

        // Deduplication: repeated failure for req1 updates its message in place without increasing count or re-announcing
        const announceBeforeDedup = env.announced.length;
        global.__onVoiceResult(req1, '', 'offline 1 updated', 'C:/cache/seg1.wav', '');
        assert.strictEqual(pill.children[0].textContent, '1 of 3 — Transcription failed: offline 1 updated', 'dedup updates front message in place');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry all (3)', 'dedup does not increase queue count');
        assert.strictEqual(env.announced.length, announceBeforeDedup, 'dedup does not emit redundant count announcement');

        // Simulate cache file lost for segment 2 before batch retry (no memory backup since cachePath was set)
        const id2 = VI.idFromReqId(req2);
        const cacheMap = JSON.parse(global.localStorage.getItem('syki_voice_cache_v1') || '{}');
        delete cacheMap[id2];
        global.localStorage.setItem('syki_voice_cache_v1', JSON.stringify(cacheMap));

        // Click Retry all (3) -> hides pill, retries seg1 and seg3, emits voiceCacheMissing for seg2 without blocking seg3
        pill.children[1].children[0].listeners.click[0]({ stopPropagation() {} });
        assert.strictEqual(env.body.children.find((el) => el.id === 'voice-rescue-pill'), undefined, 'batch retry hides rescue pill');
        assert.deepStrictEqual(env.retried, [[req1, 'C:/cache/seg1.wav'], [req3, 'C:/cache/seg3.wav']], 'batch retry dispatches remaining segments in order');
        assert.ok(env.messages.some((m) => m.text === enDict.voiceCacheMissing), 'missing cache surfaces voiceCacheMissing toast without blocking other retries');
        restore();
      }

      // 22b. Japanese localization (1 / 3, すべて再試行 (3)) + fallback dictionary when bridge.t is unavailable.
      {
        const env = createQueueTestEnv('ja', jaDict);
        useFakeTimers();
        await VI.start();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.toggle();
        await tick();
        const [req1, req2, req3] = env.sent;
        global.__onVoiceResult(req1, '', '通信エラー1', 'C:/cache/j1.wav', '');
        global.__onVoiceResult(req2, '', '通信エラー2', 'C:/cache/j2.wav', '');
        global.__onVoiceResult(req3, '', '通信エラー3', 'C:/cache/j3.wav', '');
        const pill = env.body.children.find((el) => el.id === 'voice-rescue-pill');
        assert.ok(pill.children[0].textContent.startsWith('1 / 3 — '), 'Japanese count indicator renders 1 / 3');
        assert.strictEqual(pill.children[1].children[0].textContent, 'すべて再試行 (3)', 'Japanese batch retry renders すべて再試行 (3)');
        assert.deepStrictEqual(env.announced.at(-1), ['文字起こし失敗が 3 件あります', 'polite']);
        pill.children[1].children[0].listeners.click[0]({ stopPropagation() {} });
        assert.strictEqual(env.retried.length, 3, 'all 3 Japanese queued segments retried');
        restore();

        // Fallback dictionary check (bridge.t returns raw key)
        const envFallback = createQueueTestEnv('en', null);
        useFakeTimers();
        await VI.start();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.toggle();
        await tick();
        global.__onVoiceResult(envFallback.sent[0], '', 'net1', 'C:/cache/f1.wav', '');
        global.__onVoiceResult(envFallback.sent[1], '', 'net2', 'C:/cache/f2.wav', '');
        const fbPill = envFallback.body.children.find((el) => el.id === 'voice-rescue-pill');
        assert.ok(fbPill.children[0].textContent.startsWith('1 of 2 — '), 'EN fallback renders 1 of 2');
        assert.strictEqual(fbPill.children[1].children[0].textContent, 'Retry all (2)', 'EN fallback renders Retry all (2)');
        fbPill.children[1].children[0].listeners.click[0]({ stopPropagation() {} });
        restore();
      }

      // 22c. Mixed recovery actions: Save audio and Discard act on front segment and advance to next segment.
      {
        const env = createQueueTestEnv('en', enDict);
        useFakeTimers();
        await VI.start();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.toggle();
        await tick();
        const [req1, req2, req3] = env.sent;
        global.__onVoiceResult(req1, '', 'err1', 'C:/cache/m1.wav', '');
        global.__onVoiceResult(req2, '', 'err2', 'C:/cache/m2.wav', '');
        global.__onVoiceResult(req3, '', 'err3', 'C:/cache/m3.wav', '');
        const pill = env.body.children.find((el) => el.id === 'voice-rescue-pill');
        assert.strictEqual(pill.children[0].textContent, '1 of 3 — Transcription failed: err1');

        // Save audio on segment 1 -> advances to segment 2 (1 of 2, Retry all (2))
        pill.children[1].children[1].listeners.click[0]({ stopPropagation() {} });
        await tick();
        assert.deepStrictEqual(env.kept, ['C:/cache/m1.wav'], 'Save audio acts on front segment');
        assert.strictEqual(pill.children[0].textContent, '1 of 2 — Transcription failed: err2', 'Save audio advances pill to segment 2');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry all (2)');

        // Discard on segment 2 -> advances to segment 3 (single-failure label + Retry)
        pill.children[1].children[2].listeners.click[0]({ stopPropagation() {} });
        await tick();
        assert.deepStrictEqual(env.discarded, ['C:/cache/m2.wav'], 'Discard acts on active front segment');
        assert.strictEqual(pill.children[0].textContent, 'Transcription failed: err3', 'Discard advances to single-failure label');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry', 'single remaining segment restores Retry label');

        // Clean up segment 3
        pill.children[1].children[4].listeners.click[0]({ stopPropagation() {} });
        assert.strictEqual(env.body.children.find((el) => el.id === 'voice-rescue-pill'), undefined);
        restore();
      }

      // 22d. Queue synchronization: inline handleEditorClick and late __onVoiceResult success remove queued segment 2 and update segment 1.
      {
        const env = createQueueTestEnv('en', enDict);
        useFakeTimers();
        await VI.start();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.toggle();
        await tick();
        const [req1, req2, req3] = env.sent;
        const id2 = VI.idFromReqId(req2);
        global.__onVoiceResult(req1, '', 'err1', 'C:/cache/s1.wav', '');
        global.__onVoiceResult(req2, '', 'err2', 'C:/cache/s2.wav', '');
        global.__onVoiceResult(req3, '', 'err3', 'C:/cache/s3.wav', '');
        const pill = env.body.children.find((el) => el.id === 'voice-rescue-pill');
        assert.strictEqual(pill.children[0].textContent, '1 of 3 — Transcription failed: err1');

        // Resolve segment 2 via inline editor click on [Retry(id:...)]
        const retryToken = `[Retry(id:${id2})]`;
        const idx2 = env.editor.value.indexOf(retryToken);
        assert.ok(idx2 >= 0, 'inline rescue marker for segment 2 exists in editor');
        env.editor.selectionStart = idx2 + 2;
        env.editor.selectionEnd = idx2 + 2;
        assert.strictEqual(global.VoiceInput.handleEditorClick(env.editor, {}), true);
        assert.strictEqual(pill.children[0].textContent, '1 of 2 — Transcription failed: err1', 'inline click removes segment 2 and updates count');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry all (2)');

        // Resolve segment 3 via late __onVoiceResult success
        global.__onVoiceResult(req3, 'Late transcript for segment 3', '', '', '');
        assert.strictEqual(pill.children[0].textContent, 'Transcription failed: err1', 'late result removes segment 3 and returns to single-failure label');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry');

        pill.children[1].children[4].listeners.click[0]({ stopPropagation() {} });
        restore();
      }

      // 22e. Close and Escape dismiss active front segment and advance queue; last dismissal closes pill and restores focus.
      {
        const env = createQueueTestEnv('en', enDict);
        useFakeTimers();
        env.opener.focus();
        await VI.start();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.splitAndContinue();
        await tick();
        global.VoiceInput.toggle();
        await tick();
        const [req1, req2, req3] = env.sent;
        global.__onVoiceResult(req1, '', 'close1', 'C:/cache/c1.wav', '');
        global.__onVoiceResult(req2, '', 'close2', 'C:/cache/c2.wav', '');
        global.__onVoiceResult(req3, '', 'close3', 'C:/cache/c3.wav', '');
        const pill = env.body.children.find((el) => el.id === 'voice-rescue-pill');
        const closeBtn = pill.children[1].children[4];

        // Close button advances from 1 of 3 -> 1 of 2
        closeBtn.focus();
        closeBtn.listeners.click[0]({ stopPropagation() {} });
        assert.ok(env.body.children.find((el) => el.id === 'voice-rescue-pill'), 'pill remains open after closing segment 1 of 3');
        assert.strictEqual(pill.children[0].textContent, '1 of 2 — Transcription failed: close2');

        // Escape advances from 1 of 2 -> single failure (segment 3)
        pill.dispatch('keydown', { key: 'Escape' });
        assert.ok(env.body.children.find((el) => el.id === 'voice-rescue-pill'), 'pill remains open after Escape on segment 2 of 3');
        assert.strictEqual(pill.children[0].textContent, 'Transcription failed: close3');
        assert.strictEqual(pill.children[1].children[0].textContent, 'Retry');

        // Final Escape closes pill and restores focus cleanly to opener
        pill.dispatch('keydown', { key: 'Escape' });
        assert.strictEqual(env.body.children.find((el) => el.id === 'voice-rescue-pill'), undefined, 'final Escape unmounts pill');
        assert.strictEqual(global.document.activeElement, env.opener, 'final Escape restores focus to opener');
        restore();
      }
    } finally {
      global.document = prevDoc;
      if (prevA11y === undefined) delete global.A11y;
      else global.A11y = prevA11y;
      global.localStorage = prevStorage;
      if (prevBlob === undefined) delete global.SykiBlob;
      else global.SykiBlob = prevBlob;
    }
    console.log('PASS: queue-backed rescue pill handles concurrent failures, count indicator, deduplication, batch retry, mixed actions, sync, Escape/Close, and EN/JA i18n.');
  }

  // 23. Cloud voice refine PII masking, fail-closed guards, unmasking on __onVoiceResult, retry reuse, and localhost bypass.
  {
    const realPiiMasker = require('./pii_masker.js');
    const prevPiiMasker = global.PiiMasker;
    const prevReader = global.FileReader;
    const prevBlob = global.SykiBlob;
    const prevMediaRecorder = global.MediaRecorder;
    const prevBlobCtor = global.Blob;

    global.FileReader = class {
      readAsDataURL() {
        this.result = 'data:audio/webm;base64,QUJD';
        if (this.onload) this.onload();
      }
    };
    global.Blob = function MockBlob(parts, opts) { this.parts = parts; this.type = (opts && opts.type) || ''; };
    global.MediaRecorder = ChunkWebmRecorder;
    delete global.SykiBlob;

    const recordPiiOnce = async () => {
      await VI.start();
      assert.strictEqual(global.VoiceInput.isRecording(), true, 'recording should start');
      global.VoiceInput.toggle();
      await tick();
    };

    try {
      // 23a. Default PiiMasker settings (confirmMode: 'ask') + cloud baseUrl: fails closed, omits refineContext,
      //      never leaks email/secret, and restores unmasked selection on editFailed.
      {
        global.PiiMasker = realPiiMasker;
        global.localStorage._reset();
        const transcribeCalls = [];
        global.backend = {
          transcribeAudioAsync: (reqId, base64, mimeType, configJson) => {
            transcribeCalls.push({ reqId, base64, mimeType, configJson });
            return Promise.resolve();
          }
        };
        const { bridge, log } = makeBridge({
          getConfig: () => ({
            voice: {
              baseUrl: 'https://generativelanguage.googleapis.com',
              apiKey: 'test-key',
              refine: { enabled: true }
            }
          })
        });
        useFakeTimers();
        const editor = bridge.getActiveEditor();
        const rawLine = 'Contact alice@example.com with sk-test1234567890abcd';
        editor.value = rawLine;
        editor.selectionStart = 0;
        editor.selectionEnd = rawLine.length;

        await recordPiiOnce();
        assert.strictEqual(transcribeCalls.length, 1);
        const req = JSON.parse(transcribeCalls[0].configJson);
        const line = String((req.refineContext && req.refineContext.line) || '');
        const selection = String((req.refineContext && req.refineContext.selection) || '');
        assert.ok(!line.includes('alice@example.com') && !line.includes('sk-test1234567890abcd'), 'default ask mode must not leak PII in refineContext.line');
        assert.ok(!selection.includes('alice@example.com') && !selection.includes('sk-test1234567890abcd'), 'default ask mode must not leak PII in refineContext.selection');
        assert.strictEqual(req.refine.enabled, false, 'default ask mode disables cloud refine when PII is detected');
        assert.ok(!('refineContext' in req), 'refineContext is omitted when failing closed in ask mode');

        const id = VI.idFromReqId(transcribeCalls[0].reqId);
        global.__onVoiceResult('voice_' + id, 'rewrite this', '', '', '', { refineApplied: false });
        assert.deepStrictEqual(
          log.replaced.at(-1),
          ['tab-1', VI.buildTranscribingAnchor(id), rawLine],
          'unmasked original selection is restored on editFailed after fail-closed ask mode'
        );
        restore();
      }

      // 23b. Auto-mask mode (confirmMode: 'auto') + cloud baseUrl: masks line and selection together with consistent
      //      placeholders, reuses masked context on retry without re-reading stale editor state, and unmasks on __onVoiceResult.
      {
        global.PiiMasker = realPiiMasker;
        global.localStorage._reset();
        realPiiMasker.saveMaskSettings(global.localStorage, { enabled: true, preset: 'standard', confirmMode: 'auto' });
        realPiiMasker.saveDictionary(global.localStorage, [{ term: 'Project Apollo', category: 'project' }]);
        const transcribeCalls = [];
        const retryCalls = [];
        global.backend = {
          transcribeAudioAsync: (reqId, base64, mimeType, configJson) => {
            transcribeCalls.push({ reqId, base64, mimeType, configJson });
            return Promise.resolve();
          },
          retryVoiceCacheAsync: (reqId, cachePath, configJson) => {
            retryCalls.push({ reqId, cachePath, configJson });
            return Promise.resolve();
          }
        };
        const { bridge, log } = makeBridge({
          getConfig: () => ({
            voice: {
              baseUrl: 'https://generativelanguage.googleapis.com',
              apiKey: 'test-key',
              refine: { enabled: true }
            }
          })
        });
        useFakeTimers();
        const editor = bridge.getActiveEditor();
        const rawLine = 'Send Project Apollo to alice@example.com using sk-test1234567890abcd';
        const rawSel = 'alice@example.com using sk-test1234567890abcd';
        editor.value = rawLine;
        editor.selectionStart = rawLine.indexOf(rawSel);
        editor.selectionEnd = editor.selectionStart + rawSel.length;

        await recordPiiOnce();
        assert.strictEqual(transcribeCalls.length, 1);
        const req = JSON.parse(transcribeCalls[0].configJson);
        assert.strictEqual(req.refine.enabled, true, 'auto mode keeps cloud refine enabled');
        assert.ok(req.refineContext, 'auto mode sends masked refineContext');
        assert.ok(!req.refineContext.line.includes('alice@example.com') && !req.refineContext.line.includes('sk-test1234567890abcd') && !req.refineContext.line.includes('Project Apollo'));
        assert.ok(!req.refineContext.selection.includes('alice@example.com') && !req.refineContext.selection.includes('sk-test1234567890abcd'));
        assert.ok(req.refineContext.line.includes('[[MAIL_A]]') && req.refineContext.selection.includes('[[MAIL_A]]'), 'same placeholder is shared across line and selection');
        assert.ok(req.refineContext.line.includes('[[KEY_A]]') && req.refineContext.selection.includes('[[KEY_A]]'), 'key placeholder is shared across line and selection');
        assert.ok(req.refineContext.line.includes('[[PRJ_A]]'), 'custom dictionary term is masked');

        const id = VI.idFromReqId(transcribeCalls[0].reqId);
        // Simulate failure with backend cache, mutate editor text, and trigger retry: must reuse masked context.
        global.__onVoiceResult('voice_' + id, '', 'network error', 'C:/cache/pii-retry.wav', '');
        editor.value = 'stale changed text ' + VI.buildRescueAnchor(id);
        editor.selectionStart = editor.value.indexOf('[再試行') + 3;
        global.VoiceInput.handleEditorClick(editor, {});
        assert.strictEqual(retryCalls.length, 1, 'retry uses retryVoiceCacheAsync');
        const retryReq = JSON.parse(retryCalls[0].configJson);
        assert.deepStrictEqual(retryReq.refineContext, req.refineContext, 'retry reuses masked refineContext without re-reading stale editor state');

        // Complete with refineApplied: true -> placeholders must be unmasked before insertion.
        global.__onVoiceResult('voice_' + id, 'Email [[MAIL_A]] for [[PRJ_A]] with [[KEY_A]]', '', '', '', { refineApplied: true });
        assert.deepStrictEqual(
          log.replaced.at(-1),
          ['tab-1', VI.buildTranscribingAnchor(id), 'Email alice@example.com for Project Apollo with sk-test1234567890abcd'],
          '__onVoiceResult unmasks placeholders when refineApplied is true'
        );
        restore();
      }

      // 23c. Irreversible secret placeholder stripping preserves unmasked original selection on editFailed rollback.
      {
        global.localStorage._reset();
        global.PiiMasker = {
          loadMaskSettings: () => ({ enabled: true, confirmMode: 'auto', preset: 'standard', groups: {} }),
          resolveEnabledCategories: () => ({ key: true, email: true }),
          loadDictionary: () => [],
          maskText: (input, opts) => ({
            maskedText: input.replace(/sk-test1234567890abcd/g, opts.secretPlaceholder || '[Secret removed]'),
            mappings: [],
            hitCount: 1
          }),
          unmaskText: (text) => text
        };
        const transcribeCalls = [];
        global.backend = {
          transcribeAudioAsync: (reqId, base64, mimeType, configJson) => {
            transcribeCalls.push({ reqId, base64, mimeType, configJson });
            return Promise.resolve();
          }
        };
        const { bridge, log } = makeBridge({
          getConfig: () => ({ voice: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'test-key', refine: { enabled: true } } })
        });
        useFakeTimers();
        const editor = bridge.getActiveEditor();
        const rawSel = 'token=sk-test1234567890abcd';
        editor.value = rawSel;
        editor.selectionStart = 0;
        editor.selectionEnd = rawSel.length;

        await recordPiiOnce();
        const req = JSON.parse(transcribeCalls[0].configJson);
        assert.ok(!req.refineContext.selection.includes('sk-test1234567890abcd'), 'irreversible secret is stripped before cloud send');
        const id = VI.idFromReqId(transcribeCalls[0].reqId);
        global.__onVoiceResult('voice_' + id, 'spoken instruction', '', '', 'refine timeout', { refineApplied: false });
        assert.deepStrictEqual(
          log.replaced.at(-1),
          ['tab-1', VI.buildTranscribingAnchor(id), rawSel],
          'editFailed rollback restores original unmasked selection even after irreversible secret stripping'
        );
        restore();
      }

      // 23d. Fail-closed when PiiMasker is absent or throws an error on a cloud endpoint.
      for (const mode of ['absent', 'throws']) {
        global.localStorage._reset();
        if (mode === 'absent') {
          delete global.PiiMasker;
        } else {
          global.PiiMasker = {
            loadMaskSettings: () => ({ enabled: true, confirmMode: 'auto' }),
            resolveEnabledCategories: () => ({ email: true }),
            loadDictionary: () => [],
            maskText: () => { throw new Error('masker boom'); }
          };
        }
        const transcribeCalls = [];
        global.backend = {
          transcribeAudioAsync: (reqId, base64, mimeType, configJson) => {
            transcribeCalls.push({ reqId, base64, mimeType, configJson });
            return Promise.resolve();
          }
        };
        const { bridge } = makeBridge({
          getConfig: () => ({ voice: { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'test-key', refine: { enabled: true } } })
        });
        useFakeTimers();
        const editor = bridge.getActiveEditor();
        editor.value = 'private note alice@example.com';
        editor.selectionStart = editor.selectionEnd = editor.value.length;

        await recordPiiOnce();
        assert.strictEqual(transcribeCalls.length, 1);
        const req = JSON.parse(transcribeCalls[0].configJson);
        assert.strictEqual(req.refine.enabled, false, 'cloud refine disabled when PiiMasker ' + mode);
        assert.ok(!('refineContext' in req), 'refineContext omitted when PiiMasker ' + mode);
        restore();
      }

      // 23e. Localhost endpoints bypass PII masking even when confirmMode is 'ask' or PiiMasker is absent;
      //      switching to a cloud endpoint on retry masks the previously unmasked context.
      {
        delete global.PiiMasker;
        global.localStorage._reset();
        const transcribeCalls = [];
        const retryCalls = [];
        let activeBaseUrl = 'http://127.0.0.1:8080/v1';
        global.backend = {
          transcribeAudioAsync: (reqId, base64, mimeType, configJson) => {
            transcribeCalls.push({ reqId, base64, mimeType, configJson });
            return Promise.resolve();
          },
          retryVoiceCacheAsync: (reqId, cachePath, configJson) => {
            retryCalls.push({ reqId, cachePath, configJson });
            return Promise.resolve();
          }
        };
        const { bridge } = makeBridge({
          getConfig: () => ({
            voice: {
              baseUrl: activeBaseUrl,
              apiKey: 'test-key',
              refine: { enabled: true }
            }
          })
        });
        useFakeTimers();
        const editor = bridge.getActiveEditor();
        const rawLine = 'Localhost alice@example.com sk-test1234567890abcd';
        editor.value = rawLine;
        editor.selectionStart = 0;
        editor.selectionEnd = rawLine.length;

        await recordPiiOnce();
        const localReq = JSON.parse(transcribeCalls[0].configJson);
        assert.strictEqual(localReq.refine.enabled, true, 'localhost keeps refine enabled without PiiMasker');
        assert.deepStrictEqual(
          localReq.refineContext,
          { line: rawLine, selection: rawLine },
          'localhost endpoint bypasses PII masking'
        );

        // Now fail and switch to cloud baseUrl with auto-mask PiiMasker before retry: retry must mask!
        const id = VI.idFromReqId(transcribeCalls[0].reqId);
        global.__onVoiceResult('voice_' + id, '', 'local server down', 'C:/cache/local-to-cloud.wav', '');
        activeBaseUrl = 'https://generativelanguage.googleapis.com';
        global.PiiMasker = realPiiMasker;
        realPiiMasker.saveMaskSettings(global.localStorage, { enabled: true, preset: 'standard', confirmMode: 'auto' });
        editor.value = VI.buildRescueAnchor(id);
        editor.selectionStart = editor.value.indexOf('[再試行') + 3;
        global.VoiceInput.handleEditorClick(editor, {});
        assert.strictEqual(retryCalls.length, 1);
        const cloudRetryReq = JSON.parse(retryCalls[0].configJson);
        assert.strictEqual(cloudRetryReq.refine.enabled, true);
        assert.ok(!cloudRetryReq.refineContext.line.includes('alice@example.com') && !cloudRetryReq.refineContext.line.includes('sk-test1234567890abcd'), 'retry after switching from localhost to cloud masks refineContext');
        restore();
      }
    } finally {
      global.PiiMasker = prevPiiMasker;
      global.FileReader = prevReader;
      global.MediaRecorder = prevMediaRecorder;
      global.Blob = prevBlobCtor;
      if (prevBlob === undefined) delete global.SykiBlob;
      else global.SykiBlob = prevBlob;
      global.localStorage._reset();
    }
    console.log('PASS: cloud voice refine PII masking, fail-closed guards, unmasking, retry reuse, and localhost bypass.');
  }

  restore();
})().then(() => {
  console.log('voice_input_test.js: all assertions passed');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
