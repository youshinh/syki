// Tests for bar_voice.js: structured voice error codes, noSpeech metadata, EN/JA localization, and secret redaction.
'use strict';

const assert = require('assert');
const BarVoice = require('./bar_voice.js');
const GoText = require('./go_text.js');
const LlmError = require('./llm_error.js');
const { createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator, createMockMediaRecorder } = require('../../tests/helpers/vm_harness.js');
require('./voice_profiles.js');
require('./voice_input.js');

const I18N = loadI18n();
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/;

function createHarness(lang, opts) {
  const options = opts || {};
  const doc = {
    activeElement: null,
    createElement: (tag) => createMockNode(tag, doc),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt) })
  };
  let sentReqId = '';
  const sentCalls = [];
  const timers = [];
  let micStarts = 0;
  let onTextCalls = 0;
  let settingsOpened = 0;
  const FakeMediaRecorder = createMockMediaRecorder({ mimeType: 'audio/webm', chunkSize: 16 });
  const t = createTranslator(I18N, lang);
  const cfg = {
    general: { language: lang },
    voice: { apiKey: 'AIzaSyBarSecretKey12345678901234', engine: 'gemini', timeout: 30 }
  };
  const bv = BarVoice.create({
    window: { Event: function (name) { this.type = name; } },
    document: doc,
    navigator: {
      mediaDevices: {
        getUserMedia: () => {
          micStarts++;
          return Promise.resolve({ getTracks: () => [{ stop() {} }] });
        }
      }
    },
    MediaRecorder: FakeMediaRecorder,
    Blob: function (parts, blobOpts) { this.parts = parts; this.type = blobOpts && blobOpts.type; },
    VoiceInput: options.VoiceInput || global.VoiceInput,
    t,
    getConfig: () => cfg,
    getBackend: () => ({
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      transcribeAudioAsync: (reqId, b64, mime, reqJson) => {
        sentReqId = reqId;
        sentCalls.push({ reqId, b64, mime, reqJson, req: JSON.parse(reqJson) });
        return Promise.resolve();
      }
    }),
    openVoiceSettings: () => { settingsOpened++; },
    blobToBase64: () => Promise.resolve('AAAA'),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    GoText,
    LlmError
  });

  const barWrap = doc.createElement('div');
  const row = doc.createElement('div');
  row.parentNode = barWrap;
  const input = doc.createElement('input');
  const send = doc.createElement('button');
  row.appendChild(input);
  row.appendChild(send);
  bv.attach('ask', { input, row, send, onText: () => { onTextCalls++; } });
  const statusEl = barWrap.children[0];

  async function recordAndGetReqId() {
    sentReqId = '';
    await bv.start('ask');
    bv.toggle('ask');
    await new Promise((r) => setImmediate(r));
    assert.ok(sentReqId && sentReqId.startsWith('bar_'), 'expected bar_ reqId');
    return sentReqId;
  }

  function statusText() {
    if (!statusEl) return '';
    if (statusEl.children.length > 0 && statusEl.children[0].className === 'bar-voice-status-text') {
      return statusEl.children[0].textContent;
    }
    return statusEl.textContent;
  }

  function actionButtons() {
    if (!statusEl || statusEl.children.length < 2) return [];
    return statusEl.children[1].children || [];
  }

  return {
    bv,
    cfg,
    input,
    statusEl,
    sentCalls,
    timers,
    getMicStarts: () => micStarts,
    getOnTextCalls: () => onTextCalls,
    getSettingsOpened: () => settingsOpened,
    recordAndGetReqId,
    statusText,
    actionButtons
  };
}

(async () => {
  // 1. SPEECH_NO_SPEECH with noSpeech: true localizes cleanly in EN and JA without wrapping in barVoiceFailed.
  for (const lang of ['en', 'ja']) {
    const tr = createTranslator(I18N, lang);
    const h = createHarness(lang);
    const reqId = await h.recordAndGetReqId();
    const handled = h.bv.handleResult(reqId, '', '話し声が検出されませんでした', {
      noSpeech: true,
      errorCode: 'SPEECH_NO_SPEECH',
      refineErrorCode: ''
    });
    assert.strictEqual(handled, true);
    assert.strictEqual(h.statusText(), tr('errCodeSpeechNoSpeech'));
    if (lang === 'en') {
      assert.ok(!CJK_RE.test(h.statusText()), 'EN bar voice no-speech must not contain Japanese');
    }
  }

  // 2. Cloud error codes (auth, rate limit, transport, api error) resolve from errorCode in EN and JA.
  for (const [code, key] of [
    ['SPEECH_CLOUD_AUTH', 'errCodeSpeechCloudAuth'],
    ['SPEECH_CLOUD_RATE_LIMIT', 'errCodeSpeechCloudRateLimit'],
    ['SPEECH_CLOUD_TRANSPORT', 'errCodeSpeechCloudTransport'],
    ['SPEECH_CLOUD_API_ERROR', 'errCodeSpeechCloudApiError']
  ]) {
    for (const lang of ['en', 'ja']) {
      const tr = createTranslator(I18N, lang);
      const h = createHarness(lang);
      const reqId = await h.recordAndGetReqId();
      h.bv.handleResult(reqId, '', 'Gemini APIエラー (401): key=AIzaSyLeakyKey12345678901234', {
        noSpeech: false,
        errorCode: code,
        refineErrorCode: ''
      });
      const out = h.statusText();
      assert.ok(out.includes(tr(key)), `${lang} ${code} expected ${key}, got: ${out}`);
      assert.ok(!out.includes('AIzaSyLeakyKey'), 'secret must not appear in status');
      if (lang === 'en') {
        assert.ok(!CJK_RE.test(out), `EN ${code} must not contain Japanese: ${out}`);
      }
    }
  }

  // 3. Fallback uncoded error still redacts secrets and compacts to a single line <= 300 chars.
  {
    const h = createHarness('en');
    const reqId = await h.recordAndGetReqId();
    const leaky = 'provider failed\n?key=secret_q_123\nBearer bearer_tok_98765\nsk-proj1234567890abcdef\n' + 'z'.repeat(350);
    h.bv.handleResult(reqId, '', leaky, {});
    const out = h.statusText();
    assert.ok(!out.includes('\n'), 'status must be single-line');
    assert.ok(!out.includes('secret_q_123'), 'query key must be redacted');
    assert.ok(!out.includes('bearer_tok_98765'), 'bearer token must be redacted');
    assert.ok(!out.includes('sk-proj1234567890abcdef'), 'sk key must be redacted');
    assert.ok(out.length <= 340, 'fallback status must be bounded by oneLine(300)');
  }

  // 4. Retry refreshes live Voice Settings (engine, apiKey, watchdog) instead of replaying stale pre-recording cfg.
  {
    const h = createHarness('en');
    h.cfg.voice = {
      apiKey: 'AIzaSyOldInvalidKey123456789012',
      realtime: { engine: 'gemini', model: 'gemini-2.5-flash', apiStyle: 'auto' }
    };
    const reqId = await h.recordAndGetReqId();
    assert.strictEqual(h.sentCalls.length, 1);
    assert.strictEqual(h.sentCalls[0].req.engine, 'gemini');
    assert.strictEqual(h.sentCalls[0].req.apiKey, 'AIzaSyOldInvalidKey123456789012');
    const initialMime = h.sentCalls[0].mime;

    h.bv.handleResult(reqId, '', 'Gemini API error (401)', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_AUTH',
      refineErrorCode: ''
    });
    const btns = h.actionButtons();
    assert.strictEqual(btns.length, 2, 'Retry and Voice Settings buttons must render on failure');

    // User opens Voice Settings and switches engine / API key / apiStyle before clicking Retry.
    h.cfg.voice = {
      apiKey: 'AIzaSyNewValidKey98765432109876',
      realtime: { engine: 'whisper-local', model: 'ggml-base', apiStyle: 'openai' }
    };
    const timerCountBeforeRetry = h.timers.length;
    btns[0].click();

    assert.strictEqual(h.getMicStarts(), 1, 'Retry must reuse retained audio without reopening microphone');
    assert.strictEqual(h.sentCalls.length, 2, 'Retry must dispatch a second transcription request');
    assert.strictEqual(h.sentCalls[1].b64, 'AAAA', 'Retry must resend retained audio payload');
    assert.strictEqual(h.sentCalls[1].mime, initialMime, 'Retry must preserve stored payload.mime');
    assert.strictEqual(h.sentCalls[1].req.engine, 'whisper-local', 'Retry must send updated live engine');
    assert.strictEqual(h.sentCalls[1].req.apiKey, 'AIzaSyNewValidKey98765432109876', 'Retry must send updated live apiKey');
    assert.strictEqual(h.sentCalls[1].req.model, 'ggml-base', 'Retry must send updated live model');
    const retryWatchdog = h.timers[timerCountBeforeRetry];
    assert.ok(retryWatchdog, 'Retry must schedule a watchdog timer');
    assert.strictEqual(
      retryWatchdog.ms,
      global.VoiceInput.helpers.watchdogMs(global.VoiceInput.helpers.resolveVoiceConfig(h.cfg), null),
      'Retry watchdog must use refreshed live voice config'
    );

    // Error after retry still redacts the new live key and keeps recovery controls.
    h.bv.handleResult(h.sentCalls[1].reqId, '', 'failed with key=AIzaSyNewValidKey98765432109876', {});
    assert.ok(!h.statusText().includes('AIzaSyNewValidKey98765432109876'), 'Retry error must redact refreshed live key');
    assert.strictEqual(h.actionButtons().length, 2, 'Recovery banner must remain available after retry error');
  }

  // 5. Partial CJK transcript on SPEECH_CLOUD_API_ERROR is inserted into input while keeping recovery banner and Retry payload.
  {
    const tr = createTranslator(I18N, 'ja');
    const h = createHarness('ja');
    h.input.value = '議事録';
    const reqId = await h.recordAndGetReqId();
    const handled = h.bv.handleResult(reqId, '会議のメモ', 'Gemini APIエラー (500)', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(handled, true);
    assert.strictEqual(h.input.value, '議事録会議のメモ', 'partial CJK text must be inserted without extra ASCII space');
    assert.strictEqual(h.getOnTextCalls(), 1, 'onText callback must run when partial text is inserted');
    assert.ok(h.statusText().includes(tr('errCodeSpeechCloudApiError')), 'status must still show localized API error');
    const btns = h.actionButtons();
    assert.strictEqual(btns.length, 2, 'Retry and Voice Settings recovery buttons must remain visible');

    // Clicking Retry after partial insertion resends the full retained payload and replaces the prior partial span without duplicating it.
    btns[0].click();
    assert.strictEqual(h.getMicStarts(), 1, 'Retry after partial text must reuse retained payload');
    assert.strictEqual(h.sentCalls.length, 2, 'Retry after partial text must resend transcription');
    h.bv.handleResult(h.sentCalls[1].reqId, '会議のメモの続き', '');
    assert.strictEqual(h.input.value, '議事録会議のメモの続き', 'retry full transcript must replace prior partial span without duplicating prefix');
    assert.strictEqual(h.getOnTextCalls(), 2, 'onText callback must run again on retry success');
  }

  // 5b. Second partial error on Retry replaces the first partial span and updates tracking for the final retry.
  {
    const h = createHarness('ja');
    h.input.value = '議事録';
    const reqId = await h.recordAndGetReqId();
    h.bv.handleResult(reqId, '会議', 'Gemini APIエラー (500)', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(h.input.value, '議事録会議', 'first partial error inserts initial partial text');

    // First Retry fails again with a longer partial transcript.
    h.actionButtons()[0].click();
    assert.strictEqual(h.sentCalls.length, 2);
    h.bv.handleResult(h.sentCalls[1].reqId, '会議のメモ', 'Gemini APIエラー (502)', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(h.input.value, '議事録会議のメモ', 'second partial error must replace first partial span without duplication');

    // Second Retry succeeds with the complete transcript.
    h.actionButtons()[0].click();
    assert.strictEqual(h.sentCalls.length, 3);
    h.bv.handleResult(h.sentCalls[2].reqId, '会議のメモの続き', '');
    assert.strictEqual(h.input.value, '議事録会議のメモの続き', 'final retry must replace updated partial span cleanly');
  }

  // 5c. Manual edits to the inserted partial span before Retry trigger safe fallback append without overwriting user edits.
  {
    const h = createHarness('ja');
    h.input.value = '議事録';
    const reqId = await h.recordAndGetReqId();
    h.bv.handleResult(reqId, '会議のメモ', 'Gemini APIエラー (500)', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(h.input.value, '議事録会議のメモ');

    // User manually edits the inserted partial text before clicking Retry.
    h.input.value = '議事録（手動修正）';
    h.input.selectionStart = h.input.value.length;
    h.input.selectionEnd = h.input.value.length;
    h.actionButtons()[0].click();
    assert.strictEqual(h.sentCalls.length, 2);
    h.bv.handleResult(h.sentCalls[1].reqId, '会議のメモの続き', '');
    assert.strictEqual(
      h.input.value,
      '議事録（手動修正）会議のメモの続き',
      'edited partial span must not be overwritten; retry must safely fall back to caret/end append'
    );
  }

  // 5d. cancel() clears the tracked partial span so subsequent voice insertions do not replace earlier text.
  {
    const h = createHarness('ja');
    h.input.value = '議事録';
    const reqId = await h.recordAndGetReqId();
    h.bv.handleResult(reqId, '会議のメモ', 'Gemini APIエラー (500)', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(h.input.value, '議事録会議のメモ');

    // Cancel clears retained payload and tracked partial span.
    h.bv.cancel('ask');
    assert.strictEqual(h.statusText(), '', 'cancel must clear error status banner');

    const reqId2 = await h.recordAndGetReqId();
    h.bv.handleResult(reqId2, '別のメモ', '');
    assert.strictEqual(
      h.input.value,
      '議事録会議のメモ別のメモ',
      'after cancel, new transcription must append instead of replacing the earlier partial span'
    );
  }

  // 5e. ASCII partial replacement preserves clean single-space boundaries without double spaces.
  {
    const h = createHarness('en');
    h.input.value = 'notes';
    const reqId = await h.recordAndGetReqId();
    h.bv.handleResult(reqId, 'hello', 'API failure', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(h.input.value, 'notes hello');

    h.actionButtons()[0].click();
    h.bv.handleResult(h.sentCalls[1].reqId, 'hello world', '');
    assert.strictEqual(h.input.value, 'notes hello world', 'ASCII retry must replace partial span with a single leading space');
  }

  // 6. Error with empty/whitespace transcript leaves input unchanged and does not invoke onText.
  {
    const h = createHarness('en');
    h.input.value = 'existing draft';
    const reqId = await h.recordAndGetReqId();
    h.bv.handleResult(reqId, '   ', 'API failure', {
      noSpeech: false,
      errorCode: 'SPEECH_CLOUD_API_ERROR',
      refineErrorCode: ''
    });
    assert.strictEqual(h.input.value, 'existing draft', 'empty/whitespace transcript on error must leave input unchanged');
    assert.strictEqual(h.getOnTextCalls(), 0, 'onText must not run when partial transcript is empty');
    assert.strictEqual(h.actionButtons().length, 2, 'recovery buttons must still render when transcript is empty');
  }

  console.log('bar_voice_test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
