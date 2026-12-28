// Tests for go_text.js: structured Rust RPC error formatting, i18n key coverage, detail sanitization, and plain-string fallback.
const assert = require('assert');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');
const GoText = require('./go_text.js');

const I18N = loadI18n(__dirname);
const tr = (lang) => createTranslator(I18N, lang);
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/;

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS: ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL: ' + name);
    console.log(e && e.stack ? e.stack : e);
  }
}

check('every structured RPC code in CODE_KEYS maps to both languages with no CJK in English', () => {
  const codes = Object.keys(GoText.CODE_KEYS);
  assert.ok(codes.length >= 25, 'expected structured error codes in CODE_KEYS');
  for (const code of codes) {
    const key = GoText.CODE_KEYS[code];
    assert.ok(I18N.en[key] && I18N.ja[key], key + ' (for ' + code + ') exists in both languages');
    assert.ok(!CJK.test(I18N.en[key]), key + ' in English holds no Japanese: ' + I18N.en[key]);
  }
});

check('formatError maps structured error.code for PII, speech, and file I/O without leaking raw paths in primary message', () => {
  const en = tr('en');
  const ja = tr('ja');

  const piiErr = new Error('Layer 2 PII model not installed: C:\\Users\\alice\\AppData\\Local\\syki\\models\\pii-filter\\model.onnx');
  piiErr.code = 'PII_MODEL_NOT_INSTALLED';
  const piiEn = GoText.formatError(piiErr, 'en', en);
  const piiJa = GoText.formatError(piiErr, 'ja', ja);
  assert.strictEqual(piiEn.code, 'PII_MODEL_NOT_INSTALLED');
  assert.strictEqual(piiEn.message, I18N.en.errCodePiiModelMissing);
  assert.ok(!piiEn.message.includes('C:\\Users'), 'raw path must stay out of primary message');
  assert.ok(piiEn.detail.includes('C:\\Users'), 'raw detail stays available for optional Details toggle');
  assert.strictEqual(piiJa.message, I18N.ja.errCodePiiModelMissing);

  const shaErr = { code: 'PII_MODEL_SHA256_MISMATCH', message: 'PII model SHA-256 mismatch: expected abc got def' };
  assert.strictEqual(GoText.localizeError(shaErr, 'en', en), I18N.en.errCodePiiSha256Mismatch);
  assert.strictEqual(GoText.localizeError(shaErr, 'ja', ja), I18N.ja.errCodePiiSha256Mismatch);

  const speechErr = { code: 'SPEECH_EXTRACT_FAILED', message: '展開に失敗しました (status=1): tar: stderr line' };
  const speechEn = GoText.formatError(speechErr, 'en', en);
  assert.strictEqual(speechEn.message, I18N.en.errCodeSpeechExtractFailed);
  assert.ok(!speechEn.message.includes('stderr line'), 'stderr must stay out of primary message');
  assert.ok(speechEn.detail.includes('stderr line'), 'stderr available in detail');
  assert.strictEqual(GoText.localizeError(speechErr, 'ja', ja), I18N.ja.errCodeSpeechExtractFailed);

  const fileErr = { code: 'FILE_PERMISSION_DENIED', message: 'saveFile failed: EACCES /root/secret.md' };
  assert.strictEqual(GoText.localizeError(fileErr, 'en', en), I18N.en.errCodeFilePermissionDenied);
  assert.strictEqual(GoText.localizeError(fileErr, 'ja', ja), I18N.ja.errCodeFilePermissionDenied);

  const timeoutErr = new Error('RPC timeout: getPiiModelStatus (30000ms)');
  assert.strictEqual(GoText.formatError(timeoutErr, 'en', en).code, 'RPC_TIMEOUT');
  assert.strictEqual(GoText.localizeError(timeoutErr, 'en', en), I18N.en.errCodeRpcTimeout);

  const voiceCodes = [
    ['SPEECH_NO_SPEECH', 'errCodeSpeechNoSpeech'],
    ['SPEECH_CLOUD_TRANSPORT', 'errCodeSpeechCloudTransport'],
    ['SPEECH_CLOUD_AUTH', 'errCodeSpeechCloudAuth'],
    ['SPEECH_CLOUD_RATE_LIMIT', 'errCodeSpeechCloudRateLimit'],
    ['SPEECH_CLOUD_API_ERROR', 'errCodeSpeechCloudApiError'],
    ['SPEECH_REFINE_TIMEOUT', 'errCodeSpeechRefineTimeout'],
    ['SPEECH_REFINE_FAILED', 'errCodeSpeechRefineFailed'],
    ['SPEECH_TRANSCODER_MISSING', 'errCodeSpeechTranscoderMissing'],
    ['SPEECH_BUSY', 'errCodeSpeechBusy'],
    ['SPEECH_CONFIG_INVALID', 'errCodeSpeechConfigInvalid'],
    ['SPEECH_CACHE_NOT_FOUND', 'errCodeSpeechCacheNotFound'],
    ['MEETING_STREAM_DEGRADED', 'errCodeMeetingStreamDegraded'],
    ['MEETING_STREAM_STOPPED', 'errCodeMeetingStreamStopped']
  ];
  for (const [code, key] of voiceCodes) {
    assert.strictEqual(GoText.localizeError({ code, message: 'raw Japanese 話し声' }, 'en', en), I18N.en[key]);
    assert.strictEqual(GoText.localizeError({ code, message: 'raw Japanese 話し声' }, 'ja', ja), I18N.ja[key]);
  }
});

check('sanitizeDetail normalizes whitespace, handles nullish values, and caps long strings', () => {
  assert.strictEqual(GoText.sanitizeDetail(null), '');
  assert.strictEqual(GoText.sanitizeDetail(undefined), '');
  assert.strictEqual(GoText.sanitizeDetail('  line1\r\n\t line2  '), 'line1 line2');
  const capped = GoText.sanitizeDetail('x'.repeat(400));
  assert.strictEqual(capped.length, 240);
  assert.ok(capped.endsWith('...'));
});

check('formatError caps long detail strings and returns plain-string fallback for uncoded errors', () => {
  const en = tr('en');
  const ja = tr('ja');
  const longStderr = 'x'.repeat(400);
  const res = GoText.formatError({ code: 'SPEECH_TRANSCRIBE_FAILED', message: longStderr }, 'en', en);
  assert.strictEqual(res.message, I18N.en.errCodeSpeechTranscribeFailed);
  assert.ok(res.detail.length <= 240 && res.detail.endsWith('...'), 'detail should be sanitized and capped');

  const plain = GoText.formatError('Access is denied.', 'en', en);
  assert.deepStrictEqual(plain, { message: 'Access is denied.', code: '', detail: '' });
  assert.strictEqual(GoText.localizeError('CLI command rejected: invalid flag', 'en', en), 'CLI command rejected: invalid flag');

  const emptyEn = GoText.formatError('', 'en', en);
  assert.deepStrictEqual(emptyEn, { message: I18N.en.errCodeUnknown, code: '', detail: '' });
  const emptyJa = GoText.formatError(null, 'ja', ja);
  assert.deepStrictEqual(emptyJa, { message: I18N.ja.errCodeUnknown, code: '', detail: '' });
  assert.strictEqual(GoText.localizeError('', 'en'), 'Error');
  assert.strictEqual(GoText.localizeError('', 'en', (k) => k), 'Error');
});

check('inferCodeFromMessage maps Japanese-prefixed Gemini speech errors and empty-transcript no-speech strings', () => {
  const en = tr('en');
  const ja = tr('ja');

  const cases = [
    ['Gemini接続エラー: WinHttpSendRequest timed out', 'SPEECH_CLOUD_CONNECT_FAILED', 'errCodeSpeechCloudConnectFailed'],
    ['Gemini APIエラー (401): Unauthorized', 'SPEECH_CLOUD_API_FAILED', 'errCodeSpeechCloudApiFailed'],
    ['Gemini応答読込エラー: unexpected EOF', 'SPEECH_CLOUD_RESPONSE_READ_FAILED', 'errCodeSpeechCloudResponseReadFailed'],
    ['Gemini応答解析エラー: expected value at line 1', 'SPEECH_CLOUD_RESPONSE_PARSE_FAILED', 'errCodeSpeechCloudResponseParseFailed'],
    ['話し声が検出されませんでした', 'SPEECH_NO_SPEECH', 'errCodeSpeechNoSpeech'],
    ['文字起こし結果が空でした', 'SPEECH_NO_SPEECH', 'errCodeSpeechNoSpeech'],
    ['audio transcoder missing (ffmpeg required for non-WAV input): unsupported', 'SPEECH_TRANSCODER_MISSING', 'errCodeSpeechTranscoderMissing'],
    ['speech model installation already in progress', 'SPEECH_BUSY', 'errCodeSpeechBusy'],
    ['invalid speech config: baseUrl host is invalid', 'SPEECH_CONFIG_INVALID', 'errCodeSpeechConfigInvalid'],
    ['voice cache file not found', 'SPEECH_CACHE_NOT_FOUND', 'errCodeSpeechCacheNotFound'],
    ['Gemini connection error: connection reset', 'SPEECH_CLOUD_CONNECT_FAILED', 'errCodeSpeechCloudConnectFailed'],
    ['Gemini API error (500): internal', 'SPEECH_CLOUD_API_FAILED', 'errCodeSpeechCloudApiFailed'],
    ['Gemini response parse error: invalid json', 'SPEECH_CLOUD_RESPONSE_PARSE_FAILED', 'errCodeSpeechCloudResponseParseFailed'],
    ['MODEL_INSTALL_BUSY', 'MODEL_INSTALL_BUSY', 'errCodeModelInstallBusy'],
    ['既にダウンロードが進行中です', 'MODEL_INSTALL_BUSY', 'errCodeModelInstallBusy']
  ];
  for (const [raw, expectedCode, expectedKey] of cases) {
    const enRes = GoText.formatError(raw, 'en', en);
    const jaRes = GoText.formatError(raw, 'ja', ja);
    assert.strictEqual(enRes.code, expectedCode, raw + ' should map to ' + expectedCode);
    assert.strictEqual(enRes.message, I18N.en[expectedKey], raw + ' should localize in English');
    assert.ok(!CJK.test(enRes.message), 'English message must not contain Japanese: ' + enRes.message);
    assert.strictEqual(jaRes.message, I18N.ja[expectedKey], raw + ' should localize in Japanese');
  }

  const structuredBusyEn = GoText.formatError({ code: 'MODEL_INSTALL_BUSY', message: '既にダウンロードが進行中です' }, 'en', en);
  assert.strictEqual(structuredBusyEn.code, 'MODEL_INSTALL_BUSY');
  assert.strictEqual(structuredBusyEn.message, I18N.en.errCodeModelInstallBusy);
  assert.ok(!CJK.test(structuredBusyEn.message), 'structured busy error in English must have no Japanese');
  const structuredBusyJa = GoText.formatError({ code: 'MODEL_INSTALL_BUSY', message: 'MODEL_INSTALL_BUSY' }, 'ja', ja);
  assert.strictEqual(structuredBusyJa.message, I18N.ja.errCodeModelInstallBusy);
});

if (failed) {
  console.log(failed + ' go_text check(s) failed');
  process.exit(1);
}
console.log('All go_text tests passed.');
