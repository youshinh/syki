// Tests for bar_voice.js: structured voice error codes, noSpeech metadata, EN/JA localization, and secret redaction.
'use strict';

const assert = require('assert');
const BarVoice = require('./bar_voice.js');
const GoText = require('./go_text.js');
const LlmError = require('./llm_error.js');
const { createMockNode } = require('../../tests/helpers/mock_dom.js');
const { loadI18n, createTranslator, createMockMediaRecorder } = require('../../tests/helpers/vm_harness.js');
require('./voice_input.js');

const I18N = loadI18n();
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/;

function createHarness(lang) {
  const doc = {
    activeElement: null,
    createElement: (tag) => createMockNode(tag, doc),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt) })
  };
  let sentReqId = '';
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
        getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() {} }] })
      }
    },
    MediaRecorder: FakeMediaRecorder,
    Blob: function (parts, opts) { this.parts = parts; this.type = opts && opts.type; },
    VoiceInput: global.VoiceInput,
    t,
    getConfig: () => cfg,
    getBackend: () => ({
      getSpeechStatus: () => Promise.resolve(JSON.stringify({ available: true, local: { ready: true } })),
      transcribeAudioAsync: (reqId) => { sentReqId = reqId; return Promise.resolve(); }
    }),
    blobToBase64: () => Promise.resolve('AAAA'),
    setTimeout: () => 1,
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
  bv.attach('ask', { input, row, send });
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

  return { bv, recordAndGetReqId, statusText };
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

  console.log('bar_voice_test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
