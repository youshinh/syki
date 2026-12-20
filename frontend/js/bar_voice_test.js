// Tests for bar_voice.js: structured voice error codes, noSpeech metadata, EN/JA localization, and secret redaction.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const BarVoice = require('./bar_voice.js');
const GoText = require('./go_text.js');
const LlmError = require('./llm_error.js');
require('./voice_input.js');

const i18nCtx = {};
vm.createContext(i18nCtx);
vm.runInContext(
  ['i18n.js', 'i18n_en.js', 'i18n_ja.js']
    .map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8'))
    .join('\n') + '; this.I18N = I18N;',
  i18nCtx
);
const I18N = i18nCtx.I18N;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/;

function makeStubNode(tag) {
  const classes = new Set();
  const listeners = new Map();
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    type: '',
    className: '',
    textContent: '',
    title: '',
    disabled: false,
    hidden: false,
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    children: [],
    parentNode: null,
    get firstChild() { return this.children[0] || null; },
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, f) => {
        const on = f === undefined ? !classes.has(c) : !!f;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains: (c) => classes.has(c)
    },
    setAttribute() {},
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent() { return true; },
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
    focus() {}
  };
  return node;
}

function createHarness(lang) {
  const doc = {
    activeElement: null,
    createElement: (tag) => makeStubNode(tag),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt) })
  };
  let sentReqId = '';
  class FakeMediaRecorder {
    constructor() {
      this.state = 'inactive';
      this.mimeType = 'audio/webm';
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      if (this.ondataavailable) this.ondataavailable({ data: { size: 16, type: 'audio/webm' } });
      if (this.onstop) this.onstop();
    }
  }
  const t = (key, params) => {
    let s = (I18N[lang] && I18N[lang][key] !== undefined) ? I18N[lang][key] : key;
    if (params) {
      for (const k of Object.keys(params)) {
        s = s.split('{' + k + '}').join(String(params[k]));
      }
    }
    return s;
  };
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

  const barWrap = makeStubNode('div');
  const row = makeStubNode('div');
  row.parentNode = barWrap;
  const input = makeStubNode('input');
  const send = makeStubNode('button');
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
    const h = createHarness(lang);
    const reqId = await h.recordAndGetReqId();
    const handled = h.bv.handleResult(reqId, '', '話し声が検出されませんでした', {
      noSpeech: true,
      errorCode: 'SPEECH_NO_SPEECH',
      refineErrorCode: ''
    });
    assert.strictEqual(handled, true);
    assert.strictEqual(h.statusText(), I18N[lang].errCodeSpeechNoSpeech);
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
      const h = createHarness(lang);
      const reqId = await h.recordAndGetReqId();
      h.bv.handleResult(reqId, '', 'Gemini APIエラー (401): key=AIzaSyLeakyKey12345678901234', {
        noSpeech: false,
        errorCode: code,
        refineErrorCode: ''
      });
      const out = h.statusText();
      assert.ok(out.includes(I18N[lang][key]), `${lang} ${code} expected ${key}, got: ${out}`);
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
