// Rich-text clipboard copy helper (text/html + text/plain).
// Loaded on demand via loadScript('js/html_export.js') in frontend/js/app.js.
(function (global) {
  'use strict';

  async function copyRichTextToClipboard(html, plainText, deps) {
    const htmlStr = html == null ? '' : String(html);
    const plainStr = plainText == null ? '' : String(plainText);
    const env = deps && typeof deps === 'object' ? deps : {};
    const nav = 'navigator' in env ? env.navigator : (typeof navigator !== 'undefined' ? navigator : null);
    const doc = 'document' in env ? env.document : (typeof document !== 'undefined' ? document : null);
    const win = 'window' in env ? env.window : (typeof window !== 'undefined' ? window : global);
    const BlobCtor = 'Blob' in env ? env.Blob : (typeof Blob !== 'undefined' ? Blob : null);
    const ClipboardItemCtor = 'ClipboardItem' in env ? env.ClipboardItem : (typeof ClipboardItem !== 'undefined' ? ClipboardItem : null);

    if (nav && nav.clipboard && typeof nav.clipboard.write === 'function' && typeof ClipboardItemCtor === 'function' && typeof BlobCtor === 'function') {
      try {
        const item = new ClipboardItemCtor({
          'text/html': new BlobCtor([htmlStr], { type: 'text/html' }),
          'text/plain': new BlobCtor([plainStr], { type: 'text/plain' }),
        });
        await nav.clipboard.write([item]);
        return true;
      } catch (_) {
        // Fall through to off-screen contenteditable execCommand fallback.
      }
    }

    if (!doc || !doc.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
      return false;
    }

    const previouslyFocused = doc.activeElement;
    const scratch = doc.createElement('div');
    scratch.contentEditable = 'true';
    scratch.setAttribute('aria-hidden', 'true');
    scratch.style.position = 'fixed';
    scratch.style.left = '-9999px';
    scratch.style.top = '0';
    scratch.style.opacity = '0';
    scratch.style.pointerEvents = 'none';
    scratch.innerHTML = htmlStr;
    doc.body.appendChild(scratch);

    let copied = false;
    try {
      const selection = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
      if (selection && typeof doc.createRange === 'function') {
        const range = doc.createRange();
        range.selectNodeContents(scratch);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      if (typeof scratch.focus === 'function') {
        scratch.focus();
      }
      copied = !!doc.execCommand('copy');
      if (selection && typeof selection.removeAllRanges === 'function') {
        selection.removeAllRanges();
      }
    } catch (_) {
      copied = false;
    } finally {
      if (scratch.parentNode) {
        scratch.parentNode.removeChild(scratch);
      } else if (typeof doc.body.removeChild === 'function') {
        try { doc.body.removeChild(scratch); } catch (_) { /* ignore */ }
      }
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        previouslyFocused.focus();
      }
    }
    return copied;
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
