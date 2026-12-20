// syki::sok file anchors: Ctrl/Cmd+Click open, Alt+Click reveal, image hover preview and
// drag & drop of files into the editor as markdown links. Spec: 機能 4.
// Links in the editor are also marked: a thin underline under every clickable link (dotted for a
// local image, which previews on hover), drawn by a transparent copy of the note behind the
// textarea, and a hint while the pointer rests on one.
// Uses window.SykiBridge / window.backend only; never touches app.js internals directly.
(function (global) {
  'use strict';

  const __perfKb = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.keyboard) || {};
  const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
  const MAX_HOVER_LINKS = 200;
  const HOVER_DEBOUNCE_MS = (__perfKb.linkHoverDebounceMs >= 150 && __perfKb.linkHoverDebounceMs <= 450)
    ? __perfKb.linkHoverDebounceMs
    : 300;

  // Link marks (underlines). Only the visible viewport lines plus an overscan buffer are rendered
  // into the layer so DOM work stays bounded to viewport size instead of total note length.
  const MARK_MAX_CHARS = (__perfKb.linkMarkMaxChars >= 50000 && __perfKb.linkMarkMaxChars <= 150000)
    ? __perfKb.linkMarkMaxChars
    : 100000;
  const WRAP_MEASURE_MAX_CHARS = 120000;
  const MARK_OVERSCAN_LINES = 15;
  const MAX_MARKS = 3000;
  const MARK_DEBOUNCE_MS = (__perfKb.linkMarkDebounceMs >= 120 && __perfKb.linkMarkDebounceMs <= 400)
    ? __perfKb.linkMarkDebounceMs
    : 250;

  function resolveI18n() {
    if (global.SykiI18n) return global.SykiI18n;
    try { return typeof require === 'function' ? require('./i18n.js') : null; } catch (e) { return null; }
  }

  const I18N_FALLBACK = {
    ja: {
      fanchorOpenFailed: 'ファイルを開けませんでした: {error}',
      fanchorRevealFailed: 'ファイルの場所を開けませんでした: {error}',
      fanchorImportFailed: '{name} の取り込みに失敗しました: {error}',
      fanchorImportFailedMany: '{count} 件のファイルの取り込みに失敗しました',
      fanchorImportUnavailable: 'ファイルの取り込み機能を利用できません',
      fanchorFileTooLarge: '{name} は大きすぎます（25MB超）',
      fanchorFileTooLargeMany: '{count} 件のファイルは大きすぎます（25MB超）',
      fanchorDropLabel: 'リンクとして挿入',
      fanchorHintLocal: '{mod}+クリックで開く / Alt+クリックで場所を表示',
      fanchorHintRemote: '{mod}+クリックでブラウザで開く',
      fanchorImagePreviewAlt: '画像プレビュー'
    },
    en: {
      fanchorOpenFailed: 'Could not open the file: {error}',
      fanchorRevealFailed: 'Could not reveal the file: {error}',
      fanchorImportFailed: 'Failed to import {name}: {error}',
      fanchorImportFailedMany: 'Failed to import {count} files',
      fanchorImportUnavailable: 'File import is unavailable',
      fanchorFileTooLarge: '{name} is too large (over 25MB)',
      fanchorFileTooLargeMany: '{count} files are too large (over 25MB)',
      fanchorDropLabel: 'Insert as link',
      fanchorHintLocal: '{mod}+click to open / Alt+click to show its location',
      fanchorHintRemote: '{mod}+click to open in the browser',
      fanchorImagePreviewAlt: 'Image preview'
    }
  };

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  // Bare (non-angle-wrapped) targets never contain a literal space or ')' - those cases must be
  // percent-encoded or wrapped in <...>, matching the spec's own guidance.
  // The third form of the target is the history link of an older version, which wrote the note's name into it with its spaces: "(history/a b_history_X.md)".
  // CommonMark does not read it as a link, but a click should still open it. It has to end in a note file name and have no parentheses.
  const LINK_RE = /(!)?\[([^\]]*)\]\(\s*(?:<([^>]*)>|([^\s()]*)|([^()<>\n"]*?\.(?:md|markdown|txt)))(?:\s+"[^"]*")?\s*\)/g;

  function isRemoteScheme(target) {
    return /^(https?:|mailto:)/i.test(target);
  }

  const _plat = (global && global.SykiPlatform) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);
  const isNetworkPath = (p) => _plat.isNetworkPath(p);
  const hasParentTraversal = (p) => _plat.hasParentTraversal(p);

  const BLOCKED_BUNDLE_EXTENSIONS = new Set([
    'app', 'workflow', 'action', 'scptd', 'mpkg', 'bundle',
    'prefpane', 'qlgenerator', 'mdimporter', 'osax'
  ]);

  const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
    'exe', 'bat', 'cmd', 'com', 'ps1', 'ps2', 'psc1', 'psc2', 'psm1', 'psd1',
    'vbs', 'vbe', 'js', 'jse', 'ws', 'wsc', 'wsf', 'wsh', 'hta',
    'lnk', 'url', 'scr', 'msi', 'msp', 'msix', 'msixbundle', 'appx', 'appxbundle',
    'pif', 'cpl', 'msc', 'jar', 'jnlp', 'reg', 'scf', 'sct', 'inf',
    'chm', 'diagcab', 'settingcontent-ms', 'search-ms', 'library-ms', 'searchconnector-ms',
    'appref-ms', 'application', 'xbap', 'gadget', 'msu',
    'iso', 'img', 'vhd', 'vhdx', 'py', 'pyw',
    'app', 'workflow', 'action', 'scptd', 'mpkg', 'bundle',
    'prefpane', 'qlgenerator', 'mdimporter', 'osax',
    'command', 'sh', 'zsh', 'bash', 'csh', 'ksh', 'scpt', 'applescript',
    'pkg', 'dmg', 'terminal', 'inetloc', 'webloc', 'fileloc', 'tool', 'dylib'
  ]);

  function isUnsafeLocalPath(p) {
    if (typeof p !== 'string') return true;
    if (p.indexOf('\0') !== -1) return true;
    const trimmed = p.trim();
    if (!trimmed) return true;
    if (trimmed.startsWith('-')) return true;
    if (isNetworkPath(trimmed)) return true;
    if (/^[\\/]\?\?[\\/]/.test(trimmed)) return true;
    // Reject NTFS alternate data streams and unparsed URI schemes (colon outside drive prefix `C:`).
    const rest = /^[a-zA-Z]:/.test(trimmed) ? trimmed.slice(2) : trimmed;
    if (rest.indexOf(':') !== -1) return true;
    return false;
  }

  function extractNormalizedExt(trimmed, stripTrailingSeps) {
    const effective = stripTrailingSeps ? trimmed.replace(/[\\/]+$/, '') : trimmed;
    const sepIdx = Math.max(effective.lastIndexOf('/'), effective.lastIndexOf('\\'));
    const base = sepIdx >= 0 ? effective.slice(sepIdx + 1) : effective;
    const beforeStream = base.split(':')[0];
    const normalized = beforeStream.replace(/[.\s]+$/, '');
    const dotIdx = normalized.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === normalized.length - 1) return '';
    return normalized.slice(dotIdx + 1).toLowerCase();
  }

  function isBlockedExecutablePath(p) {
    if (typeof p !== 'string') return false;
    const trimmed = p.trim();
    if (!trimmed) return false;
    const bundleExt = extractNormalizedExt(trimmed, true);
    if (bundleExt && BLOCKED_BUNDLE_EXTENSIONS.has(bundleExt)) return true;
    const ext = extractNormalizedExt(trimmed, false);
    return !!(ext && BLOCKED_EXECUTABLE_EXTENSIONS.has(ext));
  }

  function decodeUriComponentSafe(str) {
    try { return decodeURIComponent(str); } catch (e) { return str; }
  }

  // Splits a raw local link target into { filePath, query, fragment } BEFORE URI decoding,
  // decodes file:// URLs (Windows and POSIX) and percent-encoded paths, and applies
  // isUnsafeLocalPath + isBlockedExecutablePath checks.
  function parseLocalLinkTarget(rawTarget, opts) {
    const allowExecutable = !!(opts && opts.allowExecutable);
    const trimmed = String(rawTarget == null ? '' : rawTarget).trim();
    if (!trimmed) {
      return { ok: false, filePath: '', query: '', fragment: '', error: 'network or unsafe path is not allowed', blockedReason: 'unsafe' };
    }
    if (trimmed.indexOf('\0') !== -1 || isNetworkPath(trimmed)) {
      return { ok: false, filePath: '', query: '', fragment: '', error: 'network or device path is not allowed', blockedReason: 'unsafe' };
    }
    if (/^file:\/\/[\\/]{2}/i.test(trimmed)) {
      return { ok: false, filePath: '', query: '', fragment: '', error: 'network or device path is not allowed', blockedReason: 'unsafe' };
    }

    let pathPart = trimmed;
    let rawFragment = '';
    const hashIdx = pathPart.indexOf('#');
    if (hashIdx !== -1) {
      rawFragment = pathPart.slice(hashIdx + 1);
      pathPart = pathPart.slice(0, hashIdx);
    }
    let query = '';
    const queryIdx = pathPart.indexOf('?');
    if (queryIdx !== -1) {
      query = pathPart.slice(queryIdx + 1);
      pathPart = pathPart.slice(0, queryIdx);
    }

    const fragment = rawFragment ? decodeUriComponentSafe(rawFragment) : '';
    let filePath = pathPart;

    if (/^file:\/\/\//i.test(filePath)) {
      const decoded = decodeUriComponentSafe(filePath.slice(8));
      if (!decoded || /^[a-zA-Z]:[\\/]/.test(decoded) || /^[\\/]/.test(decoded)) {
        filePath = decoded;
      } else {
        filePath = '/' + decoded;
      }
    } else if (/^file:\/\/localhost[\\/]/i.test(filePath)) {
      const decoded = decodeUriComponentSafe(filePath.slice(17));
      if (!decoded || /^[a-zA-Z]:[\\/]/.test(decoded) || /^[\\/]/.test(decoded)) {
        filePath = decoded;
      } else {
        filePath = '/' + decoded;
      }
    } else if (/^file:\/\/[a-zA-Z]:[\\/]/i.test(filePath)) {
      filePath = decodeUriComponentSafe(filePath.slice(7));
    } else if (/^file:\/\//i.test(filePath)) {
      return { ok: false, filePath: '', query: query, fragment: fragment, error: 'network path is not allowed', blockedReason: 'unsafe' };
    } else {
      filePath = decodeUriComponentSafe(filePath);
    }

    if (isUnsafeLocalPath(filePath)) {
      return { ok: false, filePath: filePath, query: query, fragment: fragment, error: 'network or unsafe path is not allowed', blockedReason: 'unsafe' };
    }
    if (!allowExecutable && isBlockedExecutablePath(filePath)) {
      return { ok: false, filePath: filePath, query: query, fragment: fragment, error: 'executable or script file cannot be opened directly', blockedReason: 'executable' };
    }
    return { ok: true, filePath: filePath, query: query, fragment: fragment, error: '', blockedReason: '' };
  }

  // Bare web addresses in running text. ASCII only: a URL written right before Japanese text
  // ("https://example.com/aです") must not swallow the text after it.
  const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#@!$&*+,;=%]+/g;
  const URL_TAIL_RE = /[.,;:!?]+$/;

  // Something with a scheme other than http(s)/file (mailto:, javascript:, ...) has nothing to open.
  // A Windows drive path ("C:\x") has a one-letter "scheme" and is a file.
  function isOpenableTarget(target) {
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]+):/.exec(target);
    if (!m) return true;
    const scheme = m[1].toLowerCase();
    return scheme === 'http' || scheme === 'https' || scheme === 'file';
  }

  // Every link in `text` that Ctrl/Cmd+Click can open, in order: Markdown links and images, then the
  // bare http(s) addresses that are not already inside one of those. Each is
  //   { start, end, label, target, isImage, remote }
  // where remote means an http(s) address (opened in the browser); everything else is a local file.
  function scanLinks(text, limit) {
    const out = [];
    if (typeof text !== 'string' || !text) return out;
    const cap = limit > 0 ? limit : MAX_MARKS;
    if (text.indexOf('](') !== -1) {
      LINK_RE.lastIndex = 0;
      let m;
      while ((m = LINK_RE.exec(text))) {
        const target = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
        if (!target || !isOpenableTarget(target)) continue;
        out.push({
          start: m.index, end: m.index + m[0].length, label: m[2], target: target,
          isImage: !!m[1], remote: /^https?:/i.test(target)
        });
        if (out.length >= cap) return out;
      }
    }
    if (text.indexOf('://') !== -1) {
      const md = out.slice();
      let j = 0;
      URL_RE.lastIndex = 0;
      let m;
      while ((m = URL_RE.exec(text))) {
        const url = m[0].replace(URL_TAIL_RE, '');
        if (url.length <= 8) continue; // just "https://"
        const start = m.index;
        const end = start + url.length;
        while (j < md.length && md[j].end <= start) j++;
        if (j < md.length && md[j].start < end) continue; // part of a Markdown link
        out.push({ start: start, end: end, label: '', target: url, isImage: false, remote: true });
        if (out.length >= cap) break;
      }
      if (md.length && out.length > md.length) out.sort((a, b) => a.start - b.start);
    }
    return out;
  }

  // Finds the link under `caret`, restricted to its own line (a textarea has no DOM to inspect, so
  // caret position + surrounding text is all we have). null when the caret is not on an openable link.
  function findLinkAt(text, caret) {
    if (typeof text !== 'string' || typeof caret !== 'number') return null;
    const lineStart = text.lastIndexOf('\n', caret - 1) + 1;
    let lineEnd = text.indexOf('\n', caret);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    if (line.indexOf('](') === -1 && line.indexOf('://') === -1) return null;

    const links = scanLinks(line);
    for (let i = 0; i < links.length; i++) {
      const l = links[i];
      const start = lineStart + l.start;
      const end = lineStart + l.end;
      if (caret < start || caret > end) continue;
      return { isImage: l.isImage, label: l.label, target: l.target, start: start, end: end, remote: l.remote };
    }
    return null;
  }

  // Splits `text` into the pieces the mark layer is built from: plain runs (link: -1) and the links
  // themselves (link: index into `links`). `links` must be ordered and non-overlapping, as scanLinks
  // returns them. Empty pieces are left out.
  function segmentText(text, links) {
    const out = [];
    let pos = 0;
    for (let i = 0; i < links.length; i++) {
      const l = links[i];
      if (l.start < pos) continue;
      if (l.start > pos) out.push({ text: text.slice(pos, l.start), link: -1 });
      out.push({ text: text.slice(l.start, l.end), link: i });
      pos = l.end;
    }
    if (pos < text.length) out.push({ text: text.slice(pos), link: -1 });
    return out;
  }

  // ---- viewport line windowing helpers (exported for Node tests) --------------------------------

  function countLines(text) {
    if (typeof text !== 'string' || text.length === 0) return 0;
    let lines = 1;
    let pos = -1;
    while ((pos = text.indexOf('\n', pos + 1)) !== -1) lines++;
    return lines;
  }

  // Derives the exact vertical row pitch from the textarea's scrollHeight when overflowing so
  // subpixel line-height rounding in Chromium does not drift over thousands of lines.
  function computeRowPitch(scrollHeight, clientHeight, padTop, padBottom, totalRows, lineHeight) {
    const fallback = (lineHeight > 0) ? lineHeight : 22;
    if (totalRows > 0 && scrollHeight > clientHeight) {
      const contentH = scrollHeight - (padTop || 0) - (padBottom || 0);
      if (contentH > 0) {
        const pitch = contentH / totalRows;
        if (!(lineHeight > 0) || Math.abs(pitch - lineHeight) <= lineHeight * 0.25) {
          return pitch;
        }
      }
    }
    return fallback;
  }

  // Maps viewport scroll metrics and optional per-line visual row counts (from LineGutter.rowsFor)
  // to a clamped logical line range [firstLine, lastLine] with overscan, plus the vertical pixel
  // offset `offsetY` for `firstLine`.
  function computeVisibleLineWindow(opts) {
    const lineCount = Math.max(0, (opts && opts.lineCount) || 0);
    const scrollTop = Math.max(0, (opts && opts.scrollTop) || 0);
    const clientHeight = Math.max(0, (opts && opts.clientHeight) || 0);
    const scrollHeight = Math.max(0, (opts && opts.scrollHeight) || 0);
    const lineHeight = (opts && opts.lineHeight > 0) ? opts.lineHeight : 22;
    const padTop = Math.max(0, (opts && opts.padTop) || 0);
    const padBottom = Math.max(0, (opts && opts.padBottom) || 0);
    const overscan = (opts && typeof opts.overscan === 'number' && opts.overscan >= 0)
      ? Math.floor(opts.overscan)
      : MARK_OVERSCAN_LINES;
    const rows = (opts && opts.rows && opts.rows.length === lineCount) ? opts.rows : null;

    if (lineCount === 0) {
      return {
        firstLine: 0, lastLine: 0, visFirstLine: 0, visLastLine: 0,
        rowsBeforeFirst: 0, totalRows: 0, rowPitch: lineHeight, offsetY: 0
      };
    }

    let totalRows = lineCount;
    if (rows) {
      totalRows = 0;
      for (let i = 0; i < lineCount; i++) totalRows += rows[i] > 0 ? rows[i] : 1;
    }

    const rowPitch = computeRowPitch(scrollHeight, clientHeight, padTop, padBottom, totalRows, lineHeight);
    const topPx = Math.max(0, scrollTop - padTop);
    const bottomPx = Math.max(0, scrollTop + clientHeight - padTop);
    const visStartRow = Math.min(totalRows - 1, Math.max(0, Math.floor(topPx / rowPitch)));
    const visEndRow = Math.min(totalRows - 1, Math.max(visStartRow, Math.ceil(bottomPx / rowPitch)));

    let visFirstLine = 0;
    let visLastLine = lineCount - 1;
    let firstLine = 0;
    let lastLine = lineCount - 1;
    let rowsBeforeFirst = 0;

    if (!rows) {
      visFirstLine = Math.min(lineCount - 1, visStartRow);
      visLastLine = Math.min(lineCount - 1, visEndRow);
      firstLine = Math.max(0, visFirstLine - overscan);
      lastLine = Math.min(lineCount - 1, visLastLine + overscan);
      rowsBeforeFirst = firstLine;
    } else {
      let acc = 0;
      let foundFirst = false;
      visLastLine = 0;
      for (let i = 0; i < lineCount; i++) {
        const r = rows[i] > 0 ? rows[i] : 1;
        const nextAcc = acc + r;
        if (!foundFirst && nextAcc > visStartRow) {
          visFirstLine = i;
          foundFirst = true;
        }
        if (acc <= visEndRow) {
          visLastLine = i;
        } else if (foundFirst) {
          break;
        }
        acc = nextAcc;
      }
      if (!foundFirst) visFirstLine = lineCount - 1;
      if (visLastLine < visFirstLine) visLastLine = visFirstLine;
      firstLine = Math.max(0, visFirstLine - overscan);
      lastLine = Math.min(lineCount - 1, visLastLine + overscan);
      for (let i = 0; i < firstLine; i++) rowsBeforeFirst += rows[i] > 0 ? rows[i] : 1;
    }

    return {
      firstLine: firstLine,
      lastLine: lastLine,
      visFirstLine: visFirstLine,
      visLastLine: visLastLine,
      rowsBeforeFirst: rowsBeforeFirst,
      totalRows: totalRows,
      rowPitch: rowPitch,
      offsetY: rowsBeforeFirst * rowPitch
    };
  }

  // Extracts logical lines [firstLine, lastLine] (0-based, inclusive) without allocating split('\n').
  function sliceLines(text, firstLine, lastLine) {
    if (typeof text !== 'string' || text.length === 0) {
      return { text: '', startOffset: 0, endOffset: 0 };
    }
    const startLine = Math.max(0, firstLine || 0);
    const endLine = Math.max(startLine, lastLine || 0);
    let startOffset = 0;
    let line = 0;
    while (line < startLine) {
      const nl = text.indexOf('\n', startOffset);
      if (nl === -1) return { text: '', startOffset: text.length, endOffset: text.length };
      startOffset = nl + 1;
      line++;
    }
    let endOffset = startOffset;
    while (line <= endLine) {
      const nl = text.indexOf('\n', endOffset);
      if (nl === -1) {
        endOffset = text.length;
        break;
      }
      if (line === endLine) {
        endOffset = nl;
        break;
      }
      endOffset = nl + 1;
      line++;
    }
    return { text: text.slice(startOffset, endOffset), startOffset: startOffset, endOffset: endOffset };
  }

  // Conservative wrap check matching LineGutter.wrapUnits for notes above LineGutter's 120k cap.
  const WIDE_WRAP_RE = /[\u{2E3A}\u{2E3B}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}]/gu;
  function hasPotentialWrap(text, contentWidth, fontSize, tabSize) {
    if (typeof text !== 'string' || !text) return false;
    if (!(contentWidth > 0) || !(fontSize > 0)) return false;
    const units = Math.floor(contentWidth / fontSize);
    if (units <= 0) return true;
    const tabExtra = (tabSize > 1 ? tabSize : 4) - 1;
    let nextTab = text.indexOf('\t');
    WIDE_WRAP_RE.lastIndex = 0;
    const hasWide = WIDE_WRAP_RE.test(text);
    let start = 0;
    for (;;) {
      let end = text.indexOf('\n', start);
      if (end === -1) end = text.length;
      let len = end - start;
      if (nextTab !== -1 && nextTab < start) nextTab = text.indexOf('\t', start);
      if (nextTab !== -1 && nextTab < end) {
        for (let p = nextTab; p !== -1 && p < end; p = text.indexOf('\t', p + 1)) len += tabExtra;
      }
      if (hasWide) {
        const wide = text.slice(start, end).match(WIDE_WRAP_RE);
        if (wide) len += wide.length * 7;
      }
      if (len > units) return true;
      if (end >= text.length) break;
      start = end + 1;
    }
    return false;
  }

  function isWindowCovering(layer, visFirstLine, visLastLine) {
    if (!layer || layer.firstLine < 0 || layer.lastLine < 0) return false;
    return visFirstLine >= layer.firstLine && visLastLine <= layer.lastLine;
  }

  // All local (non-http/mailto) image links in the whole note, for the hover-preview scan.
  function collectImageLinks(text) {
    const out = [];
    LINK_RE.lastIndex = 0;
    let m;
    while ((m = LINK_RE.exec(text))) {
      if (!m[1]) continue; // not an image
      const target = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
      if (!target || isRemoteScheme(target) || isNetworkPath(target) || hasParentTraversal(target)) continue;
      out.push({ start: m.index, end: m.index + m[0].length, label: m[2], target: target });
      if (out.length > MAX_HOVER_LINKS) break;
    }
    return out;
  }

  // Resolves a link target to a URL the webview can actually load as an <img src>, reusing the
  // exact same /api/image local-file route app.js's renderPreview() uses for note preview images.
  // '' when the target must not be fetched (a network/device path, `..` traversal, or raw `/api/image`).
  function resolveLocalImageSrc(target, noteDir) {
    if (!target) return '';
    let p = String(target).trim();
    if (!p || /^\/api\/image(?:[/?#]|$)/i.test(p)) return '';
    if (/^file:\/\/\//i.test(p)) {
      try { p = decodeURIComponent(p.slice(8)); } catch (e) { p = p.slice(8); }
    } else if (/^file:\/\//i.test(p)) {
      try { p = decodeURIComponent(p.slice(7)); } catch (e) { p = p.slice(7); }
    } else {
      try { p = decodeURIComponent(p); } catch (e) { /* leave as-is */ }
    }
    const trimmed = p.trim();
    if (!trimmed || trimmed.indexOf('\0') !== -1 || isNetworkPath(trimmed) || hasParentTraversal(trimmed) || /^\/api\/image(?:[/?#]|$)/i.test(trimmed)) {
      return '';
    }
    const isWinAbs = /^[a-zA-Z]:[\\/]/.test(p);
    const isUnixAbs = p.startsWith('/');
    if (!isWinAbs && !isUnixAbs && noteDir) {
      p = String(noteDir).replace(/[\\/]+$/, '') + '/' + p;
    }
    return '/api/image?path=' + encodeURIComponent(p);
  }

  // Converts a local filesystem path (Windows or POSIX) to a well-formed file:// URL, percent-
  // encoding each path segment so spaces / Japanese / '#' / '%' round-trip correctly.
  function pathToFileUrl(p) {
    if (typeof p !== 'string' || !p) return '';
    const norm = p.replace(/\\/g, '/');
    const winMatch = /^([a-zA-Z]):\/(.*)$/.exec(norm);
    if (winMatch) {
      const rest = winMatch[2].split('/').map(encodeURIComponent).join('/');
      return `file:///${winMatch[1]}:/${rest}`;
    }
    const abs = norm.startsWith('/') ? norm : '/' + norm;
    const encoded = abs.split('/').map(encodeURIComponent).join('/');
    return 'file://' + encoded;
  }

  function escapeLabel(name) {
    return String(name || '').replace(/[[\]]/g, (c) => (c === '[' ? '\\[' : '\\]'));
  }

  function isImageName(name, mimeType) {
    if (mimeType && /^image\//.test(mimeType)) return true;
    return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(String(name || ''));
  }

  function hasFiles(dataTransfer) {
    if (!dataTransfer) return false;
    if (dataTransfer.types) {
      for (let i = 0; i < dataTransfer.types.length; i++) {
        if (dataTransfer.types[i] === 'Files') return true;
      }
      return false;
    }
    return !!(dataTransfer.files && dataTransfer.files.length);
  }

  // ---- i18n / toast ----------------------------------------------------------------------------

  function tr(bridge, key, params) {
    const i18n = resolveI18n();
    return i18n ? i18n.translate(key, { bridge, defaultLang: 'ja', params, fallbackTable: I18N_FALLBACK }) : key;
  }

  // Every message of this file is a failure (a file that did not open, a picture that did not come in): in Zen mode, where an ordinary message
  // is not shown, the status bar is called back for it (showMessage's { important: true }).
  function toast(bridge, key, params) {
    try {
      const text = tr(bridge, key, params);
      if (bridge && typeof bridge.showMessage === 'function') bridge.showMessage(text, 4000, { important: true });
    } catch (e) { /* ignore */ }
  }

  // ---- click: Ctrl/Cmd+Click open, Alt+Click reveal --------------------------------------------

  // The folder a relative link in `editor` is read against: that pane's own note (the right pane has its own), not the one that is selected.
  async function noteDirOf(bridge, editor) {
    let dir = '';
    if (editor && typeof bridge.getNoteDirForEditor === 'function') dir = await bridge.getNoteDirForEditor(editor);
    else if (bridge.getNoteDir) dir = await bridge.getNoteDir();
    if (!dir && typeof bridge.getConfig === 'function') {
      const cfg = bridge.getConfig();
      if (cfg && cfg.scraps && cfg.scraps.scrapDir) dir = cfg.scraps.scrapDir;
    }
    return dir || '';
  }

  async function openOrReveal(target, wantOpen, bridge, editor) {
    try {
      const parsed = parseLocalLinkTarget(target, { allowExecutable: !wantOpen });
      if (!parsed.ok) {
        toast(bridge, wantOpen ? 'fanchorOpenFailed' : 'fanchorRevealFailed', { error: parsed.error });
        return;
      }
      const cleanTarget = parsed.filePath;
      const noteDir = await noteDirOf(bridge, editor);
      const isWinAbs = /^[a-zA-Z]:[\\/]/.test(cleanTarget);
      const isUnixAbs = cleanTarget.startsWith('/');
      if (!isWinAbs && !isUnixAbs && noteDir && isUnsafeLocalPath(noteDir)) {
        toast(bridge, wantOpen ? 'fanchorOpenFailed' : 'fanchorRevealFailed', { error: 'network or unsafe path is not allowed' });
        return;
      }
      const backend = global.backend;
      if (wantOpen) {
        if (backend && typeof backend.openPath === 'function') await backend.openPath(cleanTarget, noteDir);
      } else if (backend && typeof backend.revealPath === 'function') {
        await backend.revealPath(cleanTarget, noteDir);
      }
    } catch (e) {
      toast(bridge, wantOpen ? 'fanchorOpenFailed' : 'fanchorRevealFailed', { error: String((e && e.message) || e) });
    }
  }

  function isVirtualEditor(editor) {
    return !!(editor && editor.__sykiVirtualEditor);
  }

  function handleEditorClick(editor, event) {
    if (!event || (!event.ctrlKey && !event.metaKey && !event.altKey)) return false; // hot path bail
    if (!editor) return false;
    let link = null;
    if (isVirtualEditor(editor)) {
      if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
        const hit = hitTest(editor, event.clientX, event.clientY);
        if (hit && hit.link) link = hit.link;
      }
      if (!link && typeof editor.selectionStart === 'number' && editor.__sykiVirtualEditor.buffer) {
        const buf = editor.__sykiVirtualEditor.buffer;
        const lc = buf.offsetToLineCol(editor.selectionStart);
        link = findLinkAt(buf.getLine(lc.line), lc.col);
      }
    } else {
      if (typeof editor.value !== 'string' || typeof editor.selectionStart !== 'number') return false;
      link = findLinkAt(editor.value, editor.selectionStart);
    }
    if (!link) return false;
    const bridge = global.SykiBridge;
    if (!bridge) return false;
    const wantOpen = !!(event.ctrlKey || event.metaKey);
    const wantReveal = !wantOpen && !!event.altKey;
    if (!wantOpen && !wantReveal) return false;
    if (link.remote) {
      // A web address opens in the browser; there is no file to reveal.
      if (!wantOpen) return false;
      openInBrowser(link.target, bridge);
      return true;
    }
    openOrReveal(link.target, wantOpen, bridge, editor);
    return true;
  }

  function openInBrowser(url, bridge) {
    try {
      const backend = global.backend;
      if (backend && typeof backend.openExternal === 'function') {
        Promise.resolve(backend.openExternal(url)).catch((e) => {
          toast(bridge, 'fanchorOpenFailed', { error: String((e && e.message) || e) });
        });
      }
    } catch (e) {
      toast(bridge, 'fanchorOpenFailed', { error: String((e && e.message) || e) });
    }
  }

  // ---- hover preview --------------------------------------------------------------------------

  const TOOLTIP_HIDE_DELAY_MS = 180;
  let hoverTimer = null;
  let hideTimer = null;
  let isTooltipHovered = false;
  let tooltipSession = 0;
  let tooltipEl = null;
  let hoverListenersBound = false;

  function ensureStyles() {
    if (global.document.getElementById('fanchor-styles')) return;
    const style = global.document.createElement('style');
    style.id = 'fanchor-styles';
    style.textContent =
      '.fanchor-tooltip{position:fixed;z-index:var(--z-popover);display:none;padding:4px;border-radius:6px;' +
      'background:var(--bg-modal);border:1px solid var(--border-color);' +
      'box-shadow:var(--shadow-tooltip);pointer-events:auto;}' +
      '.fanchor-tooltip img{display:block;max-width:240px;max-height:180px;object-fit:contain;}' +
      '.fanchor-hint{padding:2px 6px;font-size:12px;line-height:1.5;white-space:nowrap;' +
      'color:var(--text-main);}' +
      '.fanchor-tooltip img+.fanchor-hint{padding-top:6px;}' +
      // The mark layer: a transparent copy of the note behind the textarea (which is see-through),
      // laid out like the textarea so each link lines up with the text above it. Only the underline
      // of a link is visible. It copies the textarea's font/padding at update time (see copyMetrics).
      '.fanchor-layer{position:absolute;top:0;left:0;right:0;bottom:0;box-sizing:border-box;' +
      'pointer-events:none;overflow:hidden;user-select:none;-webkit-user-select:none;' +
      'color:transparent;white-space:pre-wrap;word-wrap:break-word;z-index:1;contain:layout style;}' +
      // The theme's accent, lightened toward the text colour: the charcoal theme's accent is a dark
      // grey (2.6:1 on the editor background), which alone would be a barely visible line.
      '.fanchor-layer .lnk,.syki-ve-line .lnk{text-decoration:underline;' +
      'text-decoration-color:var(--accent-hover);' +
      'text-decoration-color:color-mix(in srgb,var(--accent-hover) 65%,var(--text-main));' +
      'text-decoration-thickness:1px;text-underline-offset:3px;}' +
      '.fanchor-layer .lnk-img,.syki-ve-line .lnk-img{text-decoration-style:dotted;text-decoration-thickness:2px;}' +
      '.fanchor-layer .lnk-hot,.syki-ve-line .lnk-hot{text-decoration-thickness:2px;}' +
      '.fanchor-layer .lnk-img.lnk-hot,.syki-ve-line .lnk-img.lnk-hot{text-decoration-style:solid;}' +
      '.fanchor-drop-target{outline:2px solid var(--accent-color);outline-offset:-2px;' +
      'animation:fanchor-pulse 1.1s ease-in-out infinite;}' +
      '@keyframes fanchor-pulse{0%,100%{outline-color:var(--accent-color);}' +
      '50%{outline-color:var(--accent-hover);}}' +
      '@media (prefers-reduced-motion:reduce){.fanchor-drop-target{animation:none;}}' +
      '.fanchor-drop-badge{position:fixed;z-index:var(--z-popover);display:flex;align-items:center;gap:6px;' +
      'padding:4px 10px;border-radius:999px;font-size:12px;pointer-events:none;' +
      'background:var(--bg-modal);color:var(--text-main);' +
      'border:1px solid var(--border-color);}';
    global.document.head.appendChild(style);
  }

  function isInTooltip(node) {
    if (!tooltipEl || !node) return false;
    if (node === tooltipEl) return true;
    return typeof tooltipEl.contains === 'function' ? tooltipEl.contains(node) : false;
  }

  function cancelHideTooltip() {
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  function hideTooltip() {
    tooltipSession++;
    clearTimeout(hoverTimer);
    hoverTimer = null;
    cancelHideTooltip();
    isTooltipHovered = false;
    if (tooltipEl) tooltipEl.style.display = 'none';
  }

  function scheduleHideTooltip() {
    if (isTooltipHovered) return;
    if (!tooltipEl || tooltipEl.style.display === 'none') return;
    if (hideTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!isTooltipHovered) hideTooltip();
    }, TOOLTIP_HIDE_DELAY_MS);
  }

  // The tooltip shows an image preview (src, may be empty) and/or a one-line hint on how to open.
  function showTooltip(clientX, clientY, src, hint, altText) {
    ensureStyles();
    cancelHideTooltip();
    if (!tooltipEl) {
      tooltipEl = global.document.createElement('div');
      tooltipEl.className = 'fanchor-tooltip';
      if (typeof tooltipEl.setAttribute === 'function') tooltipEl.setAttribute('role', 'tooltip');
      if (typeof tooltipEl.addEventListener === 'function') {
        tooltipEl.addEventListener('mouseenter', () => {
          isTooltipHovered = true;
          cancelHideTooltip();
          clearTimeout(hoverTimer);
          hoverTimer = null;
        });
        tooltipEl.addEventListener('mouseleave', () => {
          isTooltipHovered = false;
          scheduleHideTooltip();
        });
      }
      tooltipEl.appendChild(global.document.createElement('img'));
      const hintEl = global.document.createElement('div');
      hintEl.className = 'fanchor-hint';
      tooltipEl.appendChild(hintEl);
      global.document.body.appendChild(tooltipEl);
    }
    const img = tooltipEl.querySelector ? tooltipEl.querySelector('img') : tooltipEl.children[0];
    if (img) {
      if (src) {
        img.src = src;
        const trimmedAlt = typeof altText === 'string' ? altText.trim() : '';
        img.alt = trimmedAlt || tr(global.SykiBridge, 'fanchorImagePreviewAlt');
      } else {
        img.alt = '';
      }
      img.style.display = src ? 'block' : 'none';
    }
    const hintEl = tooltipEl.querySelector ? tooltipEl.querySelector('.fanchor-hint') : tooltipEl.children[1];
    if (hintEl) {
      hintEl.textContent = hint || '';
      hintEl.style.display = hint ? 'block' : 'none';
    }
    tooltipEl.style.display = 'block';
    const vw = (typeof global.innerWidth === 'number' && global.innerWidth > 0)
      ? global.innerWidth
      : ((global.document && global.document.documentElement && global.document.documentElement.clientWidth) || 0);
    const vh = (typeof global.innerHeight === 'number' && global.innerHeight > 0)
      ? global.innerHeight
      : ((global.document && global.document.documentElement && global.document.documentElement.clientHeight) || 0);
    const rect = typeof tooltipEl.getBoundingClientRect === 'function' ? tooltipEl.getBoundingClientRect() : null;
    const tw = (rect && rect.width) || tooltipEl.offsetWidth || 0;
    const th = (rect && rect.height) || tooltipEl.offsetHeight || 0;
    const margin = 8;
    let left = clientX + 16;
    let top = clientY + 16;
    if (vw > 0) {
      if (tw > 0 && left + tw + margin > vw) left = Math.max(margin, vw - tw - margin);
      else left = Math.max(margin, Math.min(left, vw - margin));
    } else if (left < 0) {
      left = 0;
    }
    if (vh > 0) {
      if (th > 0 && top + th + margin > vh) top = Math.max(margin, vh - th - margin);
      else top = Math.max(margin, Math.min(top, vh - margin));
    } else if (top < 0) {
      top = 0;
    }
    tooltipEl.style.left = left + 'px';
    tooltipEl.style.top = top + 'px';
  }

  function lineOf(text, index) {
    let n = 0;
    for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
    return n;
  }

  // The image-only preview for a note that has no mark layer (a huge note): it finds the image link
  // from character coordinates, which are estimates there.
  async function checkHoverLegacy(editor, clientX, clientY) {
    const bridge = global.SykiBridge;
    if (!bridge || typeof global.getCharPixelCoords !== 'function') return;
    const text = editor.value || '';
    if (text.indexOf('](') === -1) return;
    const links = collectImageLinks(text);
    if (links.length === 0 || links.length > MAX_HOVER_LINKS) return;

    let lineHeight = 22;
    try {
      const parsed = parseFloat(global.getComputedStyle(editor).lineHeight);
      if (!isNaN(parsed) && parsed > 0) lineHeight = parsed;
    } catch (e) { /* keep default */ }

    const scrollTop = editor.scrollTop || 0;
    const firstVisibleLine = Math.max(0, Math.floor(scrollTop / lineHeight) - 1);
    const lastVisibleLine = Math.ceil((scrollTop + (editor.clientHeight || 0)) / lineHeight) + 1;

    let rect;
    try { rect = editor.getBoundingClientRect(); } catch (e) { return; }
    const localX = clientX - rect.left + (editor.scrollLeft || 0);
    const localY = clientY - rect.top + scrollTop;

    for (const link of links) {
      const ln = lineOf(text, link.start);
      if (ln < firstVisibleLine || ln > lastVisibleLine) continue;
      let coords;
      try { coords = global.getCharPixelCoords(link.start, editor); } catch (e) { continue; }
      if (!coords) continue;
      const approxWidth = Math.max(20, (link.end - link.start) * 7);
      const withinY = localY >= coords.top && localY <= coords.top + lineHeight;
      const withinX = localX >= coords.left && localX <= coords.left + approxWidth;
      if (withinY && withinX) {
        const session = tooltipSession;
        const noteDir = await noteDirOf(bridge, editor);
        if (session !== tooltipSession) return;
        const src = resolveLocalImageSrc(link.target, noteDir);
        if (src) showTooltip(clientX, clientY, src, '', link.label);
        else scheduleHideTooltip();
        return;
      }
    }
    scheduleHideTooltip();
  }

  // ---- link marks -------------------------------------------------------------------------------

  // One mark layer per editor, made the first time its note has a link and kept (emptied) after.
  //   { el, inner, links, spans, text, fullText, sliceText, hasAnyLinks, firstLine, lastLine,
  //     totalLines, offsetY, rowPitch, rows, hot, metricsSig, ... }
  // el is the positioned box behind the textarea; inner holds only the visible line window plus
  // overscan and is translated by translate(-scrollLeft, offsetY - scrollTop).
  const layers = new WeakMap();
  const scrollFrames = new WeakMap();
  const hotItems = new WeakMap();

  function modKey() {
    if (global.SykiPlatform && typeof global.SykiPlatform.modLabel === 'string') {
      return global.SykiPlatform.modLabel;
    }
    try {
      if (global.navigator) {
        const plat = (global.navigator.userAgentData && typeof global.navigator.userAgentData.platform === 'string' && global.navigator.userAgentData.platform)
          || global.navigator.userAgent
          || '';
        if (/Mac|iPhone|iPod|iPad/i.test(plat)) return 'Cmd';
      }
    } catch (e) { /* ignore */ }
    return 'Ctrl';
  }

  function invalidateLayer(layer) {
    if (!layer) return;
    layer.metricsSig = '';
    layer.firstLine = -1;
    layer.lastLine = -1;
    layer.sliceText = null;
    layer.rows = null;
  }

  function makeLayer(editor) {
    const parent = editor.parentElement;
    if (!parent || !global.document.createElement) return null;
    ensureStyles();
    const el = global.document.createElement('div');
    el.className = 'fanchor-layer';
    el.setAttribute('aria-hidden', 'true');
    if (el.style) el.style.contain = 'layout style paint';
    const inner = global.document.createElement('div');
    el.appendChild(inner);
    parent.insertBefore(el, editor);
    const layer = {
      el: el,
      inner: inner,
      links: [],
      spans: [],
      text: null,
      fullText: null,
      sliceText: null,
      hasAnyLinks: false,
      firstLine: -1,
      lastLine: -1,
      totalLines: 0,
      offsetY: 0,
      rowPitch: 22,
      rows: null,
      hot: null,
      metricsSig: '',
      lineHeight: 22,
      padTop: 0,
      padBottom: 0,
      padX: 0,
      fontSizeNum: 14,
      tabSizeNum: 4
    };
    layers.set(editor, layer);
    if (!hoverListenersBound) bindHoverListeners();
    // The textarea's scrollbar or width comes and goes (a note growing past the window, a resize,
    // a split pane being dragged), so invalidate cached window bounds and rebuild on the next frame.
    if (typeof global.ResizeObserver === 'function') {
      try {
        let syncScheduled = false;
        new global.ResizeObserver(() => {
          if (!layer.hasAnyLinks || syncScheduled) return;
          syncScheduled = true;
          const raf = typeof global.requestAnimationFrame === 'function'
            ? global.requestAnimationFrame
            : (fn) => setTimeout(fn, 16);
          raf(() => {
            syncScheduled = false;
            if (layer.hasAnyLinks) {
              invalidateLayer(layer);
              updateMarks(editor, true);
            }
          });
        }).observe(editor);
      } catch (e) { /* the gutter is still refreshed on every scroll and update */ }
    }
    return layer;
  }

  function clearLayer(layer) {
    if (!layer) return;
    if (layer.text === null && !layer.hasAnyLinks && layer.spans.length === 0) return;
    layer.inner.textContent = '';
    layer.links = [];
    layer.spans = [];
    layer.text = null;
    layer.fullText = null;
    layer.sliceText = null;
    layer.hasAnyLinks = false;
    layer.firstLine = -1;
    layer.lastLine = -1;
    layer.totalLines = 0;
    layer.offsetY = 0;
    layer.rows = null;
    layer.hot = null;
  }

  // The layer must lay out exactly like the textarea, so it takes the textarea's own font and box.
  function copyMetrics(editor, layer) {
    let cs;
    try { cs = global.getComputedStyle(editor); } catch (e) { return; }
    if (!cs) return;
    const sig = [cs.fontFamily, cs.fontSize, cs.fontWeight, cs.lineHeight, cs.letterSpacing, cs.padding, cs.tabSize, cs.whiteSpace, cs.wordBreak, cs.overflowWrap].join('|');
    if (layer.metricsSig === sig) return;
    layer.metricsSig = sig;
    layer.firstLine = -1;
    layer.lastLine = -1;
    layer.sliceText = null;
    const fontSizeNum = parseFloat(cs.fontSize) || 14;
    layer.fontSizeNum = fontSizeNum;
    layer.lineHeight = parseFloat(cs.lineHeight) || fontSizeNum * 1.6;
    layer.padTop = parseFloat(cs.paddingTop) || 0;
    layer.padBottom = parseFloat(cs.paddingBottom) || 0;
    layer.padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    layer.tabSizeNum = parseInt(cs.tabSize, 10) || 4;
    const st = layer.el.style;
    if (!st) return;
    st.fontFamily = cs.fontFamily;
    st.fontSize = cs.fontSize;
    st.fontWeight = cs.fontWeight;
    st.lineHeight = cs.lineHeight;
    st.letterSpacing = cs.letterSpacing;
    st.padding = cs.padding;
    st.tabSize = cs.tabSize;
    st.whiteSpace = cs.whiteSpace;
    st.wordBreak = cs.wordBreak;
    st.overflowWrap = cs.overflowWrap;
  }

  // Follows the textarea's scroll, offsets the virtualized slice by layer.offsetY, and reserves
  // the width of the scrollbar so line wrapping matches the textarea.
  function syncLayerScroll(editor, layer, metrics) {
    // Batch all DOM layout/scroll reads before any style writes to avoid forced reflow.
    const scrollLeft = metrics ? metrics.scrollLeft : (editor.scrollLeft || 0);
    const scrollTop = metrics ? metrics.scrollTop : (editor.scrollTop || 0);
    const offsetWidth = metrics ? metrics.offsetWidth : (editor.offsetWidth || 0);
    const clientWidth = metrics ? metrics.clientWidth : (editor.clientWidth || 0);
    const offsetY = layer.offsetY || 0;
    const gutter = offsetWidth - clientWidth;
    const nextTransform = 'translate(' + (-scrollLeft) + 'px, ' + (offsetY - scrollTop) + 'px)';
    const nextRight = (gutter > 0 ? gutter : 0) + 'px';
    if (layer.lastTransform !== nextTransform) {
      if (layer.inner.style) layer.inner.style.transform = nextTransform;
      layer.lastTransform = nextTransform;
    }
    if (layer.lastRight !== nextRight) {
      if (layer.el.style) layer.el.style.right = nextRight;
      layer.lastRight = nextRight;
    }
  }

  function updateMarks(editor, force) {
    if (!editor || !global.document) return;
    if (isVirtualEditor(editor)) {
      clearLayer(layers.get(editor));
      if (force && typeof editor.__sykiVirtualEditor.refreshLinks === 'function') {
        editor.__sykiVirtualEditor.refreshLinks();
      }
      return;
    }
    if (typeof editor.value !== 'string') return;
    const text = editor.value;
    let layer = layers.get(editor);
    if (
      text.length === 0 ||
      text.length > MARK_MAX_CHARS ||
      (text.indexOf('](') === -1 && text.indexOf('://') === -1)
    ) {
      clearLayer(layer);
      return;
    }
    if (!layer) layer = makeLayer(editor);
    if (!layer) return;
    if (force) invalidateLayer(layer);
    copyMetrics(editor, layer);

    const m = readEditorLayoutMetrics(editor);
    const { scrollTop, scrollLeft, clientHeight, scrollHeight, offsetWidth, clientWidth } = m;

    let rows = null;
    if (global.LineGutter && typeof global.LineGutter.rowsFor === 'function') {
      try { rows = global.LineGutter.rowsFor(editor); } catch (e) { rows = null; }
    }

    // Above LineGutter's 120k wrap-measurement cap, rowsFor returns null even if lines wrap.
    // Verify whether any line may wrap before assuming 1-row-per-line offsets; skip marks if so
    // so Ctrl+Click and checkHoverLegacy remain accurate.
    if (!rows && text.length > WRAP_MEASURE_MAX_CHARS) {
      const contentWidth = clientWidth - (layer.padX || 0);
      if (hasPotentialWrap(text, contentWidth, layer.fontSizeNum || 14, layer.tabSizeNum || 4)) {
        clearLayer(layer);
        return;
      }
    }

    const lineCount = rows ? rows.length : countLines(text);
    const win = computeVisibleLineWindow({
      lineCount: lineCount,
      scrollTop: scrollTop,
      clientHeight: clientHeight,
      scrollHeight: scrollHeight,
      lineHeight: layer.lineHeight,
      padTop: layer.padTop,
      padBottom: layer.padBottom,
      rows: rows,
      overscan: MARK_OVERSCAN_LINES
    });

    const sliced = sliceLines(text, win.firstLine, win.lastLine);
    const sliceText = sliced.text;

    if (
      force ||
      layer.fullText !== text ||
      layer.firstLine !== win.firstLine ||
      layer.lastLine !== win.lastLine ||
      layer.sliceText !== sliceText
    ) {
      const links = (sliceText.indexOf('](') !== -1 || sliceText.indexOf('://') !== -1)
        ? scanLinks(sliceText, MAX_MARKS)
        : [];
      if (links.length === 0) {
        layer.inner.textContent = '';
        layer.links = [];
        layer.spans = [];
      } else {
        const frag = global.document.createDocumentFragment();
        const spans = [];
        const parts = segmentText(sliceText, links);
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (part.link < 0) {
            frag.appendChild(global.document.createTextNode(part.text));
            continue;
          }
          const link = links[part.link];
          const span = global.document.createElement('span');
          span.className = link.isImage && !link.remote ? 'lnk lnk-img' : 'lnk';
          span.textContent = part.text;
          frag.appendChild(span);
          spans.push({ el: span, link: link });
        }
        layer.inner.textContent = '';
        layer.inner.appendChild(frag);
        layer.links = links;
        layer.spans = spans;
      }
      layer.text = sliceText;
      layer.fullText = text;
      layer.sliceText = sliceText;
      layer.hasAnyLinks = true;
      layer.firstLine = win.firstLine;
      layer.lastLine = win.lastLine;
      layer.totalLines = lineCount;
      layer.offsetY = win.offsetY;
      layer.rowPitch = win.rowPitch;
      layer.rows = rows;
      layer.hot = null;
    } else {
      layer.offsetY = win.offsetY;
      layer.rowPitch = win.rowPitch;
      layer.rows = rows;
    }
    syncLayerScroll(editor, layer, {
      scrollLeft: scrollLeft,
      scrollTop: scrollTop,
      offsetWidth: offsetWidth,
      clientWidth: clientWidth
    });
  }

  function readEditorLayoutMetrics(editor) {
    return {
      scrollTop: editor.scrollTop || 0,
      scrollLeft: editor.scrollLeft || 0,
      clientHeight: editor.clientHeight || 0,
      scrollHeight: editor.scrollHeight || 0,
      offsetWidth: editor.offsetWidth || 0,
      clientWidth: editor.clientWidth || 0
    };
  }

  function handleEditorScrollFrame(editor) {
    scrollFrames.delete(editor);
    const layer = layers.get(editor);
    if (!layer || !layer.hasAnyLinks) return;
    const m = readEditorLayoutMetrics(editor);
    const win = computeVisibleLineWindow({
      lineCount: layer.totalLines,
      scrollTop: m.scrollTop,
      clientHeight: m.clientHeight,
      scrollHeight: m.scrollHeight,
      lineHeight: layer.lineHeight,
      padTop: layer.padTop,
      padBottom: layer.padBottom,
      rows: layer.rows,
      overscan: MARK_OVERSCAN_LINES
    });
    if (!isWindowCovering(layer, win.visFirstLine, win.visLastLine)) {
      try { updateMarks(editor, false); } catch (e) { /* the marks are decoration only */ }
      return;
    }
    syncLayerScroll(editor, layer, {
      scrollLeft: m.scrollLeft,
      scrollTop: m.scrollTop,
      offsetWidth: m.offsetWidth,
      clientWidth: m.clientWidth
    });
  }

  // Marks are refreshed once typing pauses, not per keystroke or during IME composition.
  const markTimers = new Map();
  const markComposing = new WeakSet();

  function scheduleMarks(editor, force) {
    if (!editor) return;
    if (isVirtualEditor(editor)) {
      if (force && typeof editor.__sykiVirtualEditor.refreshLinks === 'function') {
        editor.__sykiVirtualEditor.refreshLinks();
      }
      return;
    }
    if (markComposing.has(editor)) return;
    const ve = editor.__sykiVirtualEditor;
    const ver = ve ? ve.getVersion() : -1;
    const text = ve ? null : (typeof editor.value === 'string' ? editor.value : '');
    let st = markTimers.get(editor);
    if (!st) { st = { timer: null, pendingText: null, pendingVersion: -1, force: false }; markTimers.set(editor, st); }
    if (!force && st.timer && (ve ? st.pendingVersion === ver : st.pendingText === text)) return;
    if (st.timer) clearTimeout(st.timer);
    if (force) {
      st.force = true;
      invalidateLayer(layers.get(editor));
    }
    st.pendingText = text;
    st.pendingVersion = ver;
    st.timer = setTimeout(() => {
      const shouldForce = !!st.force;
      st.timer = null;
      st.pendingText = null;
      st.pendingVersion = -1;
      st.force = false;
      if (markComposing.has(editor)) return;
      try { updateMarks(editor, shouldForce); } catch (e) { /* the marks are decoration only */ }
    }, MARK_DEBOUNCE_MS);
  }

  // The link under a viewport point, from the geometry of the layer's own spans (or VirtualEditor's
  // inline link spans). Exact on both wrapped and unwrapped lines.
  function hitTest(editor, clientX, clientY) {
    if (isVirtualEditor(editor)) {
      const ve = editor.__sykiVirtualEditor;
      if (!ve || typeof ve.getVisibleLinkSpans !== 'function') return null;
      const spans = ve.getVisibleLinkSpans();
      for (let i = 0; i < spans.length; i++) {
        const item = spans[i];
        const el = item && item.el;
        if (!el || typeof el.getClientRects !== 'function') continue;
        const rects = el.getClientRects();
        for (let r = 0; r < rects.length; r++) {
          const rc = rects[r];
          if (clientX >= rc.left && clientX <= rc.right && clientY >= rc.top && clientY <= rc.bottom) return item;
        }
      }
      return null;
    }
    const layer = layers.get(editor);
    if (!layer || layer.spans.length === 0) return null;
    const top = editor.scrollTop || 0;
    const bottom = top + (editor.clientHeight || 0);
    const offsetY = layer.offsetY || 0;
    for (let i = 0; i < layer.spans.length; i++) {
      const item = layer.spans[i];
      const el = item.el;
      const elTop = el.offsetTop + offsetY;
      if (elTop > bottom || elTop + el.offsetHeight < top) continue;
      const rects = el.getClientRects();
      for (let r = 0; r < rects.length; r++) {
        const rc = rects[r];
        if (clientX >= rc.left && clientX <= rc.right && clientY >= rc.top && clientY <= rc.bottom) return item;
      }
    }
    return null;
  }

  function setHot(editor, item) {
    const layer = layers.get(editor);
    const prev = layer ? layer.hot : (hotItems.get(editor) || null);
    if (prev === item) return;
    if (prev && prev.el && prev.el.classList) prev.el.classList.remove('lnk-hot');
    if (layer) layer.hot = item;
    if (item) hotItems.set(editor, item);
    else hotItems.delete(editor);
    if (item && item.el && item.el.classList) item.el.classList.add('lnk-hot');
    if (editor && editor.style) editor.style.cursor = item ? 'pointer' : '';
  }

  // While Ctrl/Cmd/Alt is held, a link under the pointer thickens and the pointer becomes a hand -
  // the same cue the Ctrl+Click will act on. Alt only acts on files (it reveals them), so a web
  // address does not react to it.
  let hotEditor = null;
  let hotFrame = 0;
  let hotX = 0;
  let hotY = 0;
  let hotAlt = false;
  let hotCtrl = false;

  function clearHot() {
    if (hotEditor) setHot(hotEditor, null);
    hotEditor = null;
  }

  function updateHot() {
    hotFrame = 0;
    const editor = hotEditor;
    if (!editor) return;
    const item = hitTest(editor, hotX, hotY);
    const acts = item && (hotCtrl || (hotAlt && !item.link.remote));
    setHot(editor, acts ? item : null);
  }

  function scheduleHot(editor, event) {
    if (hotEditor && hotEditor !== editor) setHot(hotEditor, null);
    hotEditor = editor;
    hotX = event.clientX;
    hotY = event.clientY;
    hotCtrl = !!(event.ctrlKey || event.metaKey);
    hotAlt = !!event.altKey;
    if (hotFrame) return;
    const raf = global.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
    hotFrame = raf(updateHot);
  }

  // Resting the pointer on a link shows how to open it (and, for a local image, the image).
  async function checkHover(editor, clientX, clientY) {
    if (!isVirtualEditor(editor)) {
      const layer = layers.get(editor);
      if (!layer || !layer.hasAnyLinks) return checkHoverLegacy(editor, clientX, clientY);
      if (layer.spans.length === 0) { scheduleHideTooltip(); return; }
    }
    const item = hitTest(editor, clientX, clientY);
    if (!item) { scheduleHideTooltip(); return; }
    const bridge = global.SykiBridge;
    const link = item.link;
    const hint = tr(bridge, link.remote ? 'fanchorHintRemote' : 'fanchorHintLocal', { mod: modKey() });
    const session = tooltipSession;
    let src = '';
    if (link.isImage && !link.remote && bridge) {
      const noteDir = await noteDirOf(bridge, editor);
      if (session !== tooltipSession) return;
      src = resolveLocalImageSrc(link.target, noteDir);
    }
    showTooltip(clientX, clientY, src, hint, link.label);
  }

  function onMouseMove(event) {
    if (!event || !event.target) { scheduleHideTooltip(); clearHot(); return; }
    const target = event.target;
    if (isInTooltip(target)) {
      cancelHideTooltip();
      clearTimeout(hoverTimer);
      hoverTimer = null;
      if (hotEditor) clearHot();
      return;
    }
    const editor = target.tagName === 'TEXTAREA'
      ? target
      : (typeof target.closest === 'function' ? target.closest('#editor, #editor-secondary') : null);
    if (!editor) {
      if (!isTooltipHovered) scheduleHideTooltip();
      clearHot();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) scheduleHot(editor, event);
    else if (hotEditor) clearHot();
    const x = event.clientX;
    const y = event.clientY;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => { checkHover(editor, x, y); }, HOVER_DEBOUNCE_MS);
  }

  function onKeyUp(event) {
    if (hotEditor && !(event.ctrlKey || event.metaKey || event.altKey)) clearHot();
  }

  const MARKED_EDITOR_IDS = ['editor', 'editor-secondary'];

  function bindMarkListeners() {
    for (let i = 0; i < MARKED_EDITOR_IDS.length; i++) {
      const editor = global.document.getElementById(MARKED_EDITOR_IDS[i]);
      if (!editor) continue;
      if (isVirtualEditor(editor)) {
        ensureStyles();
        if (typeof editor.__sykiVirtualEditor.refreshLinks === 'function') {
          editor.__sykiVirtualEditor.refreshLinks();
        }
        continue;
      }
      if (!editor.addEventListener) continue;
      editor.addEventListener('compositionstart', () => {
        markComposing.add(editor);
        const st = markTimers.get(editor);
        if (st && st.timer) { clearTimeout(st.timer); st.timer = null; st.pendingText = null; }
      });
      editor.addEventListener('compositionend', () => {
        markComposing.delete(editor);
        scheduleMarks(editor, false);
      });
      editor.addEventListener('input', () => {
        if (markComposing.has(editor)) return;
        scheduleMarks(editor, false);
      });
      editor.addEventListener('scroll', () => {
        const layer = layers.get(editor);
        if (!layer || !layer.hasAnyLinks) return;
        if (scrollFrames.has(editor)) return;
        const raf = typeof global.requestAnimationFrame === 'function'
          ? global.requestAnimationFrame
          : (fn) => setTimeout(fn, 16);
        scrollFrames.set(editor, raf(() => handleEditorScrollFrame(editor)));
      });
      scheduleMarks(editor, false);
    }
  }

  function refreshMarks() {
    for (let i = 0; i < MARKED_EDITOR_IDS.length; i++) {
      const editor = global.document.getElementById(MARKED_EDITOR_IDS[i]);
      if (editor) scheduleMarks(editor, true);
    }
  }

  function bindHoverListeners() {
    if (hoverListenersBound) return;
    hoverListenersBound = true;
    global.document.addEventListener('mousemove', onMouseMove);
    global.document.addEventListener('mouseleave', scheduleHideTooltip, true);
    global.document.addEventListener('scroll', hideTooltip, true);
    global.document.addEventListener('keydown', hideTooltip);
    global.document.addEventListener('keyup', onKeyUp);
    global.document.addEventListener('click', hideTooltip);
    bindMarkListeners();
  }

  // ---- drag & drop ------------------------------------------------------------------------------

  let dropBadgeEl = null;
  let dropTargetEditor = null;

  const DROP_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M9 17H7a5 5 0 0 1 0-10h2"></path><path d="M15 7h2a5 5 0 0 1 0 10h-2"></path>' +
    '<line x1="8" y1="12" x2="16" y2="12"></line></svg>';

  function showDropBadge(bridge, clientX, clientY) {
    ensureStyles();
    if (!dropBadgeEl) {
      dropBadgeEl = global.document.createElement('div');
      dropBadgeEl.className = 'fanchor-drop-badge';
      global.document.body.appendChild(dropBadgeEl);
    }
    dropBadgeEl.innerHTML = DROP_ICON + '<span>' + tr(bridge, 'fanchorDropLabel') + '</span>';
    dropBadgeEl.style.left = (clientX + 16) + 'px';
    dropBadgeEl.style.top = (clientY + 16) + 'px';
    dropBadgeEl.style.display = 'flex';
  }

  function clearDropFeedback() {
    if (dropTargetEditor && dropTargetEditor.parentElement && dropTargetEditor.parentElement.classList) {
      dropTargetEditor.parentElement.classList.remove('fanchor-drop-target');
    }
    dropTargetEditor = null;
    if (dropBadgeEl) dropBadgeEl.style.display = 'none';
  }

  function handleDragOver(event, editor) {
    if (!event || !editor) return false;
    if (!hasFiles(event.dataTransfer)) return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const bridge = global.SykiBridge;
    const wrapper = editor.parentElement;
    if (wrapper && wrapper.classList) {
      ensureStyles();
      wrapper.classList.add('fanchor-drop-target');
      dropTargetEditor = editor;
    }
    showDropBadge(bridge, event.clientX || 0, event.clientY || 0);
    return true;
  }

  function handleDragLeave(event) {
    clearDropFeedback();
  }

  async function insertOneFile(file, noteDir) {
    const label = escapeLabel(file.name || 'file');
    const image = isImageName(file.name, file.type);
    if (file.path) {
      const url = pathToFileUrl(file.path);
      return { ok: true, line: (image ? '!' : '') + `[${label}](${url})` };
    }
    if (typeof file.size === 'number' && file.size > MAX_IMPORT_BYTES) {
      return { ok: false, reason: 'tooLarge', name: file.name };
    }
    const backend = global.backend;
    if (!backend || typeof backend.importAssetFile !== 'function') {
      return { ok: false, reason: 'unavailable', name: file.name };
    }
    try {
      const sykiBlob = global.SykiBlob || (typeof require === 'function' ? require('./blob_base64.js') : null);
      if (!sykiBlob || typeof sykiBlob.blobToBase64 !== 'function') {
        throw new Error('SykiBlob.blobToBase64 is unavailable');
      }
      const dataBase64 = await sykiBlob.blobToBase64(file, global.FileReader);
      const res = await backend.importAssetFile(noteDir, file.name, dataBase64);
      if (res && res.error) {
        throw new Error(String(res.error));
      }
      const target = (res && (res.relPath || res.fileUrl)) || '';
      if (!target) {
        return { ok: false, reason: 'failed', name: file.name, error: 'empty asset path' };
      }
      return { ok: true, line: (image ? '!' : '') + `[${label}](${encodeLinkTarget(target)})` };
    } catch (e) {
      return { ok: false, reason: 'failed', name: file.name, error: String((e && e.message) || e) };
    }
  }

  function emitDropFailureSummary(bridge, failures) {
    if (!failures || failures.length === 0) return;
    if (failures.length === 1) {
      const f = failures[0];
      if (f.reason === 'tooLarge') {
        toast(bridge, 'fanchorFileTooLarge', { name: f.name });
      } else if (f.reason === 'unavailable') {
        toast(bridge, 'fanchorImportUnavailable');
      } else {
        toast(bridge, 'fanchorImportFailed', { name: f.name, error: f.error || '' });
      }
      return;
    }
    if (failures.every((f) => f.reason === 'unavailable')) {
      toast(bridge, 'fanchorImportUnavailable');
      return;
    }
    if (failures.every((f) => f.reason === 'tooLarge')) {
      toast(bridge, 'fanchorFileTooLargeMany', { count: failures.length });
      return;
    }
    toast(bridge, 'fanchorImportFailedMany', { count: failures.length });
  }

  async function handleDrop(event, editor) {
    if (!event || !editor) return false;
    if (!hasFiles(event.dataTransfer)) return false;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    clearDropFeedback();

    const bridge = global.SykiBridge;
    if (!bridge) return false;
    const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
    if (files.length === 0) return false;

    const noteDir = await noteDirOf(bridge, editor);
    const lines = [];
    const failures = [];
    for (const file of files) {
      const result = await insertOneFile(file, noteDir);
      if (result && result.ok && result.line) {
        lines.push(result.line);
      } else if (result && !result.ok) {
        failures.push(result);
      }
    }
    if (lines.length > 0) {
      bridge.insertTextWithUndo(lines.join('\n') + '\n', editor);
      if (typeof bridge.notifyEdited === 'function') bridge.notifyEdited(editor);
    }
    if (failures.length > 0) {
      emitDropFailureSummary(bridge, failures);
    }
    return true;
  }

  // A raw space or parenthesis would end a Markdown link target early.
  function encodeLinkTarget(target) {
    return String(target || '').replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
  }

  // Where the Ctrl+K rewrite keeps the text it replaced, and the link that points at it. A saved note keeps it in <its folder>/<dirName>/ and
  // the link is relative to that folder (the note's own folder is what a click resolves a relative link against); a note with no file
  // yet keeps it in the scrap folder, which a click does not resolve against, so its link is the full path. The link target is encoded
  // (a note called "2026-10-08 21-54" has a space in its name). null when there is no folder to write to. o: { tabPath, tabTitle,
  // scrapDir, dirName, stamp }.
  const BS = String.fromCharCode(92); // a backslash
  function archivePaths(o) {
    const tabPath = o.tabPath || '';
    const dirName = String(o.dirName || '').trim() || 'history';
    let baseDir = '';
    let name = o.tabTitle || 'untitled';
    if (tabPath) {
      const i = Math.max(tabPath.lastIndexOf('/'), tabPath.lastIndexOf(BS));
      if (i !== -1) { baseDir = tabPath.slice(0, i); name = tabPath.slice(i + 1); }
    } else {
      baseDir = o.scrapDir || '';
    }
    if (!baseDir) return null;
    name = name.replace(/\.[^.]+$/, '').split(BS).join('_').replace(/[/:*?"<>|\r\n\t]/g, '_').trim();
    if (name.length > 50) name = name.slice(0, 50).trim(); // keeps the path under MAX_PATH on Windows
    if (!name) name = 'note';
    const fileName = `${name}_history_${o.stamp}.md`;
    const sep = baseDir.includes(BS) ? BS : '/';
    const fullPath = `${baseDir}${sep}${dirName}${sep}${fileName}`;
    const target = tabPath ? `${dirName}/${fileName}` : fullPath.split(BS).join('/');
    return { fileName: fileName, fullPath: fullPath, linkTarget: encodeLinkTarget(target) };
  }

  // The history link a rewrite leaves (js/app.js): a pointer to the text it replaced, for the editor. The preview and anything made from it leave it out.
  // A link whose target ends in _history_<date>_<time>.md, with its label and the space before it on the same line. Code is left alone (a fenced block,
  // and a span of inline code), so a note that shows an example of one keeps it.
  const HISTORY_LINK_RE = /[ \t]*\[[^\]\n]*\]\(\s*(?:<[^>\n]*_history_\d{8}_\d{6}\.md>|[^()\n]*_history_\d{8}_\d{6}\.md)\s*\)/g;
  const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})/;
  function stripHistoryLinks(text) {
    if (typeof text !== 'string' || text.indexOf('_history_') === -1) return text;
    const lines = text.split('\n');
    const out = [];
    let fence = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const f = FENCE_LINE_RE.exec(line);
      if (fence) {
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length && /^\s*$/.test(line.slice(f[0].length))) fence = '';
        out.push(line);
        continue;
      }
      if (f) { fence = f[1]; out.push(line); continue; }
      if (line.indexOf('_history_') === -1) { out.push(line); continue; }
      const spans = [];
      const masked = line.replace(/(`+)[^`]*?\1/g, (m) => { spans.push(m); return '\u0000' + (spans.length - 1) + '\u0000'; });
      const stripped = masked.replace(HISTORY_LINK_RE, '');
      if (stripped === masked) { out.push(line); continue; }
      if (stripped.trim() === '') continue; // the link stood on a line of its own
      out.push(stripped.replace(/\u0000(\d+)\u0000/g, (m, k) => spans[Number(k)]));
    }
    return out.join('\n');
  }

  function init() {
    bindHoverListeners();
  }

  global.FileAnchor = {
    init: init,
    handleEditorClick: handleEditorClick,
    handleDragOver: handleDragOver,
    handleDragLeave: handleDragLeave,
    handleDrop: handleDrop,
    encodeLinkTarget: encodeLinkTarget,
    archivePaths: archivePaths,
    stripHistoryLinks: stripHistoryLinks,
    isUnsafeLocalPath: isUnsafeLocalPath,
    isBlockedExecutablePath: isBlockedExecutablePath,
    parseLocalLinkTarget: parseLocalLinkTarget,
    scanLinks: scanLinks,
    segmentText: segmentText,
    // Refresh the link underlines of an editor (or of both, without an argument) once typing pauses;
    // app.js calls this wherever it sets a note's text itself, which fires no input event.
    scheduleMarks: function (editor) { if (editor) scheduleMarks(editor, false); else refreshMarks(); }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      findLinkAt: findLinkAt,
      scanLinks: scanLinks,
      segmentText: segmentText,
      countLines: countLines,
      computeRowPitch: computeRowPitch,
      computeVisibleLineWindow: computeVisibleLineWindow,
      sliceLines: sliceLines,
      hasPotentialWrap: hasPotentialWrap,
      isWindowCovering: isWindowCovering,
      updateMarks: updateMarks,
      scheduleMarks: scheduleMarks,
      refreshMarks: refreshMarks,
      hitTest: hitTest,
      MARK_OVERSCAN_LINES: MARK_OVERSCAN_LINES,
      encodeLinkTarget: encodeLinkTarget,
      archivePaths: archivePaths,
      stripHistoryLinks: stripHistoryLinks,
      collectImageLinks: collectImageLinks,
      pathToFileUrl: pathToFileUrl,
      resolveLocalImageSrc: resolveLocalImageSrc,
      escapeLabel: escapeLabel,
      isImageName: isImageName,
      hasFiles: hasFiles,
      isNetworkPath: isNetworkPath,
      isUnsafeLocalPath: isUnsafeLocalPath,
      isBlockedExecutablePath: isBlockedExecutablePath,
      parseLocalLinkTarget: parseLocalLinkTarget,
      handleEditorClick: handleEditorClick,
      checkHover: checkHover,
      checkHoverLegacy: checkHoverLegacy,
      modKey: modKey
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
