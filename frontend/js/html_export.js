// Lazy-loaded HTML5 document exporter and rich-text clipboard helper for syki.
// Loaded on demand via loadScript('js/html_export.js') in frontend/js/app.js.
(function (global) {
  'use strict';

  const DEFAULT_STYLES = [
    ':root { color-scheme: light dark; }',
    'body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Hiragino Sans", "Yu Gothic UI", sans-serif; line-height: 1.7; max-width: 760px; margin: 2rem auto; padding: 0 1.25rem; color: #1f2328; background: #ffffff; }',
    'h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin-top: 1.6em; margin-bottom: 0.6em; font-weight: 600; }',
    'h1 { font-size: 1.9em; border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }',
    'h2 { font-size: 1.45em; border-bottom: 1px solid #e5e8ec; padding-bottom: 0.25em; }',
    'p, ul, ol, blockquote, pre, table { margin-top: 0; margin-bottom: 1em; }',
    'a { color: #0969da; text-decoration: none; }',
    'a:hover { text-decoration: underline; }',
    'code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; background: rgba(175, 184, 193, 0.2); padding: 0.15em 0.35em; border-radius: 4px; }',
    'pre { background: #f6f8fa; padding: 0.9rem 1rem; border-radius: 6px; overflow-x: auto; }',
    'pre code { background: transparent; padding: 0; font-size: 0.88em; }',
    'blockquote { margin-left: 0; padding: 0.1em 1em; color: #57606a; border-left: 4px solid #d0d7de; }',
    'table { border-collapse: collapse; width: 100%; }',
    'th, td { border: 1px solid #d0d7de; padding: 0.45rem 0.7rem; text-align: left; }',
    'th { background: #f6f8fa; font-weight: 600; }',
    'img { max-width: 100%; height: auto; }',
    'hr { border: 0; border-top: 1px solid #d0d7de; margin: 1.5rem 0; }',
    '@media (prefers-color-scheme: dark) {',
    '  body { color: #e6edf3; background: #0d1117; }',
    '  h1, h2 { border-bottom-color: #30363d; }',
    '  a { color: #58a6ff; }',
    '  code { background: rgba(110, 118, 129, 0.3); }',
    '  pre, th { background: #161b22; }',
    '  blockquote { color: #8b949e; border-left-color: #30363d; }',
    '  th, td { border-color: #30363d; }',
    '  hr { border-top-color: #30363d; }',
    '}',
  ].join('\n    ');

  function escapeHtmlTitle(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeLang(lang) {
    const raw = String(lang || 'en').trim();
    return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(raw) ? raw : 'en';
  }

  /**
   * Wraps rendered Markdown body HTML in a standalone UTF-8 HTML5 document.
   * @param {string} bodyHtml - Rendered HTML fragment for the document body.
   * @param {string} [title] - Document title (HTML-escaped into <title>).
   * @param {{ styled?: boolean, lang?: string }} [opts] - Formatting options.
   * @returns {string}
   */
  function buildHtmlDocument(bodyHtml, title, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const styled = options.styled !== false;
    const safeLang = sanitizeLang(options.lang);
    const safeTitle = escapeHtmlTitle(title != null && String(title).trim() !== '' ? title : 'Untitled');
    const body = bodyHtml == null ? '' : String(bodyHtml);
    const styleBlock = styled ? `  <style>\n    ${DEFAULT_STYLES}\n  </style>\n` : '';
    return (
      '<!DOCTYPE html>\n' +
      `<html lang="${safeLang}">\n` +
      '<head>\n' +
      '  <meta charset="UTF-8">\n' +
      '  <meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
      `  <title>${safeTitle}</title>\n` +
      styleBlock +
      '</head>\n' +
      '<body>\n' +
      body +
      (body.endsWith('\n') || body === '' ? '' : '\n') +
      '</body>\n' +
      '</html>\n'
    );
  }

  /**
   * Copies formatted HTML and plain-text fallback to the system clipboard.
   * Uses navigator.clipboard.write + ClipboardItem when available, falling back
   * to an off-screen contenteditable element + document.execCommand('copy').
   * @param {string} html
   * @param {string} plainText
   * @param {{ navigator?: any, document?: any, window?: any, Blob?: any, ClipboardItem?: any }} [deps]
   * @returns {Promise<boolean>}
   */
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
    DEFAULT_STYLES,
    escapeHtmlTitle,
    buildHtmlDocument,
    copyRichTextToClipboard,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (global) {
    global.HtmlExport = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
