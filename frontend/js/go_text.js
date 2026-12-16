// Words that the Go side builds itself. Go does not know the UI language, so it words its messages in Japanese (or in both
// languages at once), and the page used to show them as they came: an English UI showed "ファイルの保存に失敗しました: ..." after
// "Save error:", and "フォーク爆弾パターンを検知しました (Fork bomb detected)" when the command guard refused something. Two
// things say them in the UI language without touching the Go sources:
//   * pickLang(text, lang): a message of the form "日本語 (English)" (the command guard) or "日本語 / English: detail" (settings
//     packages) is cut into its two halves and the half for the UI language is kept;
//   * localize(text, lang, tr): in an English UI a known Japanese opening ("ファイルの保存に失敗しました", "Ollamaのインストールに
//     失敗しました", ...) is replaced by its i18n phrase; what follows it (the operating system's own words, a path) stays as it is.
// A text this does not know comes back unchanged, so nothing is ever lost.
(function (global) {
  'use strict';

  // Hiragana, katakana (also the prolonged-sound mark), kanji and half-width katakana: what an English half never holds.
  const CJK = /[぀-ヿ㐀-䶿一-鿿ｦ-ﾟ]/;
  const SLASH_FORM = /^([\s\S]+?) \/ ([^:\n]+?)(?:: ([\s\S]*))?$/; // "日本語 / English" or "日本語 / English: detail" (packErr in app_pack.go)
  const PAREN_FORM = /^([\s\S]*?)\s*\(([^()]+)\)$/; // "日本語 (English)" (the reasons of pkg/jev)

  // The Japanese openings of backend messages that reach the screen, and the i18n key of the phrase
  // that replaces each in an English UI.
  const PREFIXES = [
    ['ファイルの保存に失敗しました', 'goFileSaveFailed'],
    ['ファイルが見つかりません', 'goFileNotFound'],
    ['ファイルの読み込みに失敗しました', 'goFileReadFailed'],
    ['ディレクトリは開けません', 'goFileIsFolder'],
    ['文字コードのデコードに失敗しました', 'goDecodeFailed'],
    ['エンコードエラー', 'goEncodeFailed'],
    ['ファイルダイアログエラー', 'goDialogFailed'],
    ['保存ダイアログエラー', 'goSaveDialogFailed'],
    ['エクスポートダイアログエラー', 'goExportDialogFailed'],
    ['テキストエクスポートに失敗しました', 'goExportTextFailed'],
    ['開くファイルのパスが空です', 'goPathEmpty'],
    ['パスが空です', 'goPathEmpty'],
    ['指定されたフォルダにアクセスできません', 'goFolderDenied']
  ].sort((a, b) => b[0].length - a[0].length);

  function pickLang(text, lang) {
    const s = String(text == null ? '' : text);
    if (!CJK.test(s)) return s;
    let m = SLASH_FORM.exec(s);
    if (m && CJK.test(m[1]) && !CJK.test(m[2])) return (lang === 'ja' ? m[1] : m[2]) + (m[3] ? ': ' + m[3] : '');
    m = PAREN_FORM.exec(s.trim());
    // the English half is a phrase ("Fork bomb detected"), not a number with a unit or a code: "... タイムアウトしました (25s)" is whole
    if (m && CJK.test(m[1]) && !CJK.test(m[2]) && /^[A-Z][a-z]/.test(m[2].trim())) return lang === 'ja' ? m[1] : m[2];
    return s;
  }

  function localize(text, lang, tr) {
    let s = pickLang(text, lang);
    if (lang === 'ja' || !CJK.test(s) || typeof tr !== 'function') return s;
    let out = '';
    // "ファイルダイアログエラー: ファイルの読み込みに失敗しました: ..." has two openings: say both, then the rest as it is
    for (let i = 0; i < 3; i++) {
      const hit = PREFIXES.find((p) => s.startsWith(p[0]));
      if (!hit) break;
      const phrase = tr(hit[1]);
      if (!phrase || phrase === hit[1]) break; // no phrase for it: leave the text alone
      out += phrase;
      s = s.slice(hit[0].length);
      const sep = /^:\s*/.exec(s);
      const rest = sep ? s.slice(sep[0].length) : '';
      if (sep && PREFIXES.some((p) => rest.startsWith(p[0]))) {
        out += ': ';
        s = rest;
        continue;
      }
      break;
    }
    return out + s;
  }

  // Stable RPC error codes emitted via RpcResponse::err_with_detail mapped to i18n.js keys.
  const CODE_KEYS = {
    PII_MODEL_NOT_INSTALLED: 'errCodePiiModelMissing',
    PII_MODEL_SHA256_MISMATCH: 'errCodePiiSha256Mismatch',
    PII_MANIFEST_INVALID: 'errCodePiiManifestInvalid',
    PII_ORT_NOT_FOUND: 'errCodePiiOrtNotFound',
    PII_ORT_LOAD_FAILED: 'errCodePiiOrtLoadFailed',
    PII_TOKENIZER_LOAD_FAILED: 'errCodePiiTokenizerLoadFailed',
    PII_MODEL_LOAD_FAILED: 'errCodePiiModelLoadFailed',
    PII_REMOVE_FAILED: 'errCodePiiRemoveFailed',
    PII_INFERENCE_FAILED: 'errCodePiiInferenceFailed',
    SPEECH_EXTRACT_FAILED: 'errCodeSpeechExtractFailed',
    SPEECH_TAR_SPAWN_FAILED: 'errCodeSpeechTarSpawnFailed',
    SPEECH_PROCESS_SPAWN_FAILED: 'errCodeSpeechProcessSpawnFailed',
    SPEECH_TRANSCRIBE_FAILED: 'errCodeSpeechTranscribeFailed',
    SPEECH_DOWNLOAD_FAILED: 'errCodeSpeechDownloadFailed',
    SPEECH_SHA256_MISMATCH: 'errCodeSpeechSha256Mismatch',
    SPEECH_NO_SPEECH: 'errCodeSpeechNoSpeech',
    SPEECH_REMOVE_FAILED: 'errCodeSpeechRemoveFailed',
    SPEECH_PART_UNSUPPORTED: 'errCodeSpeechPartUnsupported',
    SPEECH_IO_FAILED: 'errCodeSpeechIoFailed',
    FILE_READ_FAILED: 'errCodeFileReadFailed',
    FILE_SAVE_FAILED: 'errCodeFileSaveFailed',
    FILE_ENCODING_LOSSY: 'errCodeFileEncodingLossy',
    FILE_NOT_FOUND: 'errCodeFileNotFound',
    FILE_PERMISSION_DENIED: 'errCodeFilePermissionDenied',
    FILE_IS_DIRECTORY: 'errCodeFileIsDirectory',
    FILE_PATH_EMPTY: 'errCodeFilePathEmpty',
    FILE_DIALOG_FAILED: 'errCodeFileDialogFailed',
    CONFIG_LOAD_FAILED: 'errCodeConfigLoadFailed',
    CONFIG_SAVE_FAILED: 'errCodeConfigSaveFailed',
    SESSION_LOAD_FAILED: 'errCodeSessionLoadFailed',
    SESSION_SAVE_FAILED: 'errCodeSessionSaveFailed',
    MODEL_REMOVE_FAILED: 'errCodeModelRemoveFailed',
    INVALID_PARAMS: 'errCodeInvalidParams',
    RPC_TIMEOUT: 'errCodeRpcTimeout'
  };

  function sanitizeDetail(raw) {
    if (raw == null) return '';
    const s = String(raw).replace(/\s+/g, ' ').trim();
    return s.length > 240 ? s.slice(0, 237) + '...' : s;
  }

  function inferCodeFromMessage(msg) {
    const s = String(msg || '');
    const lower = s.toLowerCase();
    if (!s) return '';
    if (lower.includes('rpc timeout')) return 'RPC_TIMEOUT';
    if (lower.includes('layer 2 pii model not installed')) return 'PII_MODEL_NOT_INSTALLED';
    if (lower.includes('pii model sha-256 mismatch') || lower.includes('pii model sha256 mismatch')) return 'PII_MODEL_SHA256_MISMATCH';
    if (lower.includes('onnxruntime.dll not found')) return 'PII_ORT_NOT_FOUND';
    if (s.includes('展開に失敗しました')) return 'SPEECH_EXTRACT_FAILED';
    if (s.includes('tar 実行失敗')) return 'SPEECH_TAR_SPAWN_FAILED';
    if (lower.includes('local speech spawn failed')) return 'SPEECH_PROCESS_SPAWN_FAILED';
    if (lower.includes('local speech failed')) return 'SPEECH_TRANSCRIBE_FAILED';
    if (s.includes('SHA-256 検証に失敗しました')) return 'SPEECH_SHA256_MISMATCH';
    if (s.includes('話し声が検出されませんでした')) return 'SPEECH_NO_SPEECH';
    return '';
  }

  function formatError(err, lang, tr) {
    const isObj = err && typeof err === 'object';
    const detailObj = isObj && err.detail && typeof err.detail === 'object' ? err.detail : null;
    const rawMsg = isObj
      ? String(err.message != null ? err.message : (detailObj && detailObj.detail ? detailObj.detail : ''))
      : String(err == null ? '' : err);
    const explicitCode = isObj
      ? String(err.code || (detailObj && detailObj.code) || '')
      : '';
    const code = explicitCode || inferCodeFromMessage(rawMsg);
    const rawDetail = isObj && typeof err.detail === 'string'
      ? err.detail
      : (detailObj && typeof detailObj.detail === 'string' ? detailObj.detail : rawMsg);
    const detail = sanitizeDetail(rawDetail);

    if (code && CODE_KEYS[code] && typeof tr === 'function') {
      const key = CODE_KEYS[code];
      const phrase = tr(key);
      if (phrase && phrase !== key) {
        return {
          message: phrase,
          code: code,
          detail: detail && detail !== phrase ? detail : ''
        };
      }
    }

    const localized = localize(rawMsg, lang, tr);
    return {
      message: localized || (typeof tr === 'function' && tr('errCodeUnknown') !== 'errCodeUnknown' ? tr('errCodeUnknown') : 'Error'),
      code: code || '',
      detail: ''
    };
  }

  function localizeError(err, lang, tr) {
    return formatError(err, lang, tr).message;
  }

  const api = {
    pickLang: pickLang,
    localize: localize,
    formatError: formatError,
    localizeError: localizeError,
    sanitizeDetail: sanitizeDetail,
    PREFIXES: PREFIXES,
    CODE_KEYS: CODE_KEYS
  };
  global.GoText = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
