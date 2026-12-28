// Structured Rust RPC error formatting: maps stable error codes emitted via RpcResponse::err_with_detail
// (or inferred from known runtime messages) to localized i18n.js phrases, while keeping raw technical
// details sanitized and separate from the primary user-facing message.
(function (global) {
  'use strict';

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
    SPEECH_CLOUD_TRANSPORT: 'errCodeSpeechCloudTransport',
    SPEECH_CLOUD_AUTH: 'errCodeSpeechCloudAuth',
    SPEECH_CLOUD_RATE_LIMIT: 'errCodeSpeechCloudRateLimit',
    SPEECH_CLOUD_API_ERROR: 'errCodeSpeechCloudApiError',
    SPEECH_REFINE_TIMEOUT: 'errCodeSpeechRefineTimeout',
    SPEECH_REFINE_FAILED: 'errCodeSpeechRefineFailed',
    SPEECH_CLOUD_CONNECT_FAILED: 'errCodeSpeechCloudConnectFailed',
    SPEECH_CLOUD_API_FAILED: 'errCodeSpeechCloudApiFailed',
    SPEECH_CLOUD_RESPONSE_READ_FAILED: 'errCodeSpeechCloudResponseReadFailed',
    SPEECH_CLOUD_RESPONSE_PARSE_FAILED: 'errCodeSpeechCloudResponseParseFailed',
    SPEECH_REMOVE_FAILED: 'errCodeSpeechRemoveFailed',
    SPEECH_PART_UNSUPPORTED: 'errCodeSpeechPartUnsupported',
    SPEECH_IO_FAILED: 'errCodeSpeechIoFailed',
    SPEECH_TRANSCODER_MISSING: 'errCodeSpeechTranscoderMissing',
    SPEECH_BUSY: 'errCodeSpeechBusy',
    SPEECH_CONFIG_INVALID: 'errCodeSpeechConfigInvalid',
    SPEECH_CACHE_NOT_FOUND: 'errCodeSpeechCacheNotFound',
    MEETING_STREAM_DEGRADED: 'errCodeMeetingStreamDegraded',
    MEETING_STREAM_STOPPED: 'errCodeMeetingStreamStopped',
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
    MODEL_INSTALL_BUSY: 'errCodeModelInstallBusy',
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
    if (lower.includes('audio transcoder missing') || lower.includes('transcoder missing') || lower.includes('brew install ffmpeg') || s.includes('ffmpeg が必要です')) return 'SPEECH_TRANSCODER_MISSING';
    if (lower.includes('invalid speech config')) return 'SPEECH_CONFIG_INVALID';
    if (lower.includes('voice cache file not found') || s.includes('キャッシュファイルが見つかりません')) return 'SPEECH_CACHE_NOT_FOUND';
    if (lower.includes('already in progress') && lower.includes('speech')) return 'SPEECH_BUSY';
    if (s.includes('展開に失敗しました')) return 'SPEECH_EXTRACT_FAILED';
    if (s.includes('tar 実行失敗')) return 'SPEECH_TAR_SPAWN_FAILED';
    if (lower.includes('local speech spawn failed')) return 'SPEECH_PROCESS_SPAWN_FAILED';
    if (lower.includes('local speech failed')) return 'SPEECH_TRANSCRIBE_FAILED';
    if (s.includes('SHA-256 検証に失敗しました') || lower.includes('sha-256 verification failed') || lower.includes('sha-256 calculation failed') || lower.includes('invalid sha-256 digest')) return 'SPEECH_SHA256_MISMATCH';
    if (s.includes('話し声が検出されませんでした') || s.includes('文字起こし結果が空でした')) return 'SPEECH_NO_SPEECH';
    if (lower.includes('gemini api key is not set')) return 'SPEECH_CLOUD_AUTH';
    if (s.includes('Gemini接続エラー') || lower.includes('gemini connection error')) return 'SPEECH_CLOUD_CONNECT_FAILED';
    if (s.includes('Gemini APIエラー') || lower.includes('gemini api error')) return 'SPEECH_CLOUD_API_FAILED';
    if (s.includes('Gemini応答読込エラー') || lower.includes('gemini response read error')) return 'SPEECH_CLOUD_RESPONSE_READ_FAILED';
    if (s.includes('Gemini応答解析エラー') || lower.includes('gemini response parse error')) return 'SPEECH_CLOUD_RESPONSE_PARSE_FAILED';
    if (lower.includes('speech component is not supported')) return 'SPEECH_PART_UNSUPPORTED';
    if (s === 'MODEL_INSTALL_BUSY' || s.includes('既にダウンロードが進行中です')) return 'MODEL_INSTALL_BUSY';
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

    const unknownFallback = typeof tr === 'function' ? tr('errCodeUnknown') : '';
    return {
      message: rawMsg || (unknownFallback && unknownFallback !== 'errCodeUnknown' ? unknownFallback : 'Error'),
      code: code || '',
      detail: ''
    };
  }

  function localizeError(err, lang, tr) {
    return formatError(err, lang, tr).message;
  }

  const api = {
    formatError: formatError,
    localizeError: localizeError,
    sanitizeDetail: sanitizeDetail,
    CODE_KEYS: CODE_KEYS
  };
  global.GoText = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
