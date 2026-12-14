// Shared FileReader-based Blob/File -> base64 helper (lazy-loaded on demand).
(function (global) {
  'use strict';

  function blobToBase64(blob, FileReaderCtor) {
    return new Promise(function (resolve, reject) {
      try {
        const Reader = FileReaderCtor || (global && global.FileReader);
        if (typeof Reader !== 'function') {
          reject(new Error('FileReader unavailable'));
          return;
        }
        const reader = new Reader();
        reader.onerror = function () {
          reject(reader.error || new Error('read failed'));
        };
        reader.onload = function () {
          const result = String(reader.result || '');
          const idx = result.indexOf(',');
          resolve(idx >= 0 ? result.slice(idx + 1) : result);
        };
        reader.readAsDataURL(blob);
      } catch (e) {
        reject(e);
      }
    });
  }

  const api = { blobToBase64: blobToBase64 };
  if (global) global.SykiBlob = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
