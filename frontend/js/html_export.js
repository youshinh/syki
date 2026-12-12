// Rich-text clipboard copy helper (text/html + text/plain).
// Loaded on demand via loadScript('js/html_export.js') in frontend/js/app.js.
(function (global) {
  'use strict';

  async function copyRichTextToClipboard(html, plainText, deps) {
    const htmlStr = html == null ? '' : String(html);
    const plainStr = plainText == null ? '' : String(plainText);
    const env = deps && typeof deps === 'object' ? deps : {};
    const nav = 'navigator' in env ? env.navigator : (typeof navigator !== 'undefined' ? navigator : null);
    const BlobCtor = 'Blob' in env ? env.Blob : (typeof Blob !== 'undefined' ? Blob : null);
    const ClipboardItemCtor = 'ClipboardItem' in env ? env.ClipboardItem : (typeof ClipboardItem !== 'undefined' ? ClipboardItem : null);

    if (!nav || !nav.clipboard || typeof nav.clipboard.write !== 'function' || typeof ClipboardItemCtor !== 'function' || typeof BlobCtor !== 'function') {
      return false;
    }

    try {
      const item = new ClipboardItemCtor({
        'text/html': new BlobCtor([htmlStr], { type: 'text/html' }),
        'text/plain': new BlobCtor([plainStr], { type: 'text/plain' }),
      });
      await nav.clipboard.write([item]);
      return true;
    } catch (_) {
      return false;
    }
  }

  const api = {
    copyRichTextToClipboard,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.HtmlExport = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
