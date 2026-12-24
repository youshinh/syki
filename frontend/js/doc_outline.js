// Pure vanilla JS Markdown document outline parser, deterministic slugger, and lazy pinnable drawer controller.
// Loaded on demand via FEATURE_SCRIPTS.outline in app.js (zero startup parse cost).
(function (global) {
  'use strict';

  const RE_ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
  const RE_UNICODE_PUNCT = /\p{P}/u;
  const RE_OPENING_PUNCT = /[\p{Ps}\p{Pi}]/u;
  const RE_CLOSING_PUNCT = /[\p{Pe}\p{Pf}]/u;

  function isAsciiWordCode(code) {
    return (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5A) ||
      (code >= 0x61 && code <= 0x7A)
    );
  }

  function isCjkNonSpaceCode(code) {
    return (
      (code >= 0x3001 && code <= 0x30FF) ||
      (code >= 0x31F0 && code <= 0x31FF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0xFF01 && code <= 0xFF60) ||
      (code >= 0xFF61 && code <= 0xFF9F) ||
      (code >= 0xAC00 && code <= 0xD7AF)
    );
  }

  function isSpaceCode(code) {
    return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D || code === 0x0C || code === 0x3000;
  }

  function isAsciiPunctChar(ch) {
    return ch.length === 1 && RE_ASCII_PUNCT.test(ch);
  }

  function isPunctCode(code, placeholderCode) {
    if (code === placeholderCode) return true;
    const ch = String.fromCharCode(code);
    return RE_ASCII_PUNCT.test(ch) || RE_UNICODE_PUNCT.test(ch);
  }

  function isOpeningPunctCode(code) {
    return RE_OPENING_PUNCT.test(String.fromCharCode(code));
  }

  function isClosingPunctCode(code) {
    return RE_CLOSING_PUNCT.test(String.fromCharCode(code));
  }

  function protectCodeSpans(src, stash) {
    let out = '';
    let i = 0;
    const len = src.length;
    while (i < len) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < len && isAsciiPunctChar(src[i + 1])) {
        out += ch + src[i + 1];
        i += 2;
        continue;
      }
      if (ch === '`') {
        let openEnd = i;
        while (openEnd < len && src[openEnd] === '`') openEnd++;
        const tickLen = openEnd - i;
        let closeStart = -1;
        let closeEnd = -1;
        let scan = openEnd;
        while (scan < len) {
          if (src[scan] === '`') {
            let runEnd = scan;
            while (runEnd < len && src[runEnd] === '`') runEnd++;
            if (runEnd - scan === tickLen) {
              closeStart = scan;
              closeEnd = runEnd;
              break;
            }
            scan = runEnd;
          } else {
            scan++;
          }
        }
        if (closeStart !== -1) {
          let content = src.slice(openEnd, closeStart);
          if (content.length >= 2 && content[0] === ' ' && content[content.length - 1] === ' ' && /[^ ]/.test(content)) {
            content = content.slice(1, -1);
          }
          out += stash(content);
          i = closeEnd;
        } else {
          out += src.slice(i, openEnd);
          i = openEnd;
        }
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }

  function stripUnderscoreEmphasis(src, placeholderCode) {
    if (src.indexOf('_') === -1) return src;
    const len = src.length;
    const runs = [];
    let i = 0;
    while (i < len) {
      if (src.charCodeAt(i) !== 0x5F) {
        i++;
        continue;
      }
      let end = i;
      while (end < len && src.charCodeAt(end) === 0x5F) end++;
      const runLen = end - i;
      const prevCode = i > 0 ? src.charCodeAt(i - 1) : 0x20;
      const nextCode = end < len ? src.charCodeAt(end) : 0x20;
      const prevIsSpace = isSpaceCode(prevCode);
      const nextIsSpace = isSpaceCode(nextCode);
      const prevIsPunct = !prevIsSpace && isPunctCode(prevCode, placeholderCode);
      const nextIsPunct = !nextIsSpace && isPunctCode(nextCode, placeholderCode);

      const leftFlanking = !nextIsSpace && (!nextIsPunct || prevIsSpace || prevIsPunct);
      const rightFlanking = !prevIsSpace && (!prevIsPunct || nextIsSpace || nextIsPunct);

      let canOpen = leftFlanking && (!rightFlanking || prevIsPunct);
      let canClose = rightFlanking && (!leftFlanking || nextIsPunct);

      // Mirror preview_markdown.js installCjkEmphasisRules: never relax `_` when either
      // adjacent character is an ASCII word character so snake_case identifiers stay intact.
      if (!isAsciiWordCode(prevCode) && !isAsciiWordCode(nextCode)) {
        const directCjk = isCjkNonSpaceCode(prevCode) || isCjkNonSpaceCode(nextCode);
        const openTouchesCjk = directCjk || (
          !nextIsSpace &&
          nextIsPunct &&
          end + 1 < len &&
          isCjkNonSpaceCode(src.charCodeAt(end + 1))
        );
        const closeTouchesCjk = directCjk || (
          !prevIsSpace &&
          prevIsPunct &&
          i >= 2 &&
          isCjkNonSpaceCode(src.charCodeAt(i - 2))
        );
        if (openTouchesCjk && !canOpen && !nextIsSpace && !isClosingPunctCode(nextCode)) {
          canOpen = true;
        }
        if (closeTouchesCjk && !canClose && !prevIsSpace && !isOpeningPunctCode(prevCode)) {
          canClose = true;
        }
      }

      if (canOpen || canClose) {
        runs.push({
          start: i,
          end: end,
          len: runLen,
          origLen: runLen,
          canOpen: canOpen,
          canClose: canClose,
          trimLeft: 0,
          trimRight: 0
        });
      }
      i = end;
    }

    if (runs.length < 2) return src;

    for (let c = 0; c < runs.length; c++) {
      const closer = runs[c];
      if (!closer.canClose || closer.len <= 0) continue;
      for (let o = c - 1; o >= 0 && closer.len > 0; o--) {
        const opener = runs[o];
        if (!opener.canOpen || opener.len <= 0) continue;
        if (
          (opener.canClose || closer.canOpen) &&
          (opener.origLen + closer.origLen) % 3 === 0 &&
          (opener.origLen % 3 !== 0 || closer.origLen % 3 !== 0)
        ) {
          continue;
        }
        const useLen = (opener.len >= 2 && closer.len >= 2) ? 2 : 1;
        opener.len -= useLen;
        opener.trimRight += useLen;
        closer.len -= useLen;
        closer.trimLeft += useLen;
        // Delimiters strictly inside a matched span cannot pair outside it.
        for (let m = o + 1; m < c; m++) {
          runs[m].len = 0;
        }
        if (closer.len > 0) {
          // Re-check from the same opener (e.g. ___bold italic___).
          o++;
        }
      }
    }

    let out = '';
    let cursor = 0;
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r];
      if (run.trimLeft === 0 && run.trimRight === 0) continue;
      const keepStart = run.start + run.trimLeft;
      const keepEnd = run.end - run.trimRight;
      out += src.slice(cursor, run.start);
      if (keepEnd > keepStart) {
        out += src.slice(keepStart, keepEnd);
      }
      cursor = run.end;
    }
    if (cursor === 0) return src;
    out += src.slice(cursor);
    return out;
  }

  function stripInlineMarkdown(raw) {
    let s = String(raw || '');
    const placeholders = [];
    let sentinel = '\uE000';
    while (s.indexOf(sentinel) !== -1) {
      sentinel += '\uE000';
    }
    const openMark = sentinel + '\uE001';
    const closeMark = '\uE002' + sentinel;
    const placeholderCode = 0xE000;
    function stash(text) {
      const idx = placeholders.length;
      placeholders.push(text);
      return openMark + idx + closeMark;
    }

    // 1. Protect inline code spans before link/emphasis/escape stripping
    s = protectCodeSpans(s, stash);
    // 2. Protect backslash-escaped ASCII punctuation so escaped delimiters are never stripped
    s = s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, function (_, ch) {
      return stash(ch);
    });
    // 3. Images: ![alt](url) -> alt
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // 4. Inline links: [text](url) -> text
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // 5. Reference links: [text][ref] -> text
    s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
    // 6. Bold / italic / strikethrough markers (*, **, ~~)
    s = s.replace(/(\*\*|~~)(.*?)\1/g, '$2');
    s = s.replace(/(\*)(.*?)\1/g, '$2');
    // 7. Underscore emphasis (_, __) with CommonMark & CJK flanking checks
    s = stripUnderscoreEmphasis(s, placeholderCode);
    // 8. Restore protected code spans and unescaped punctuation
    if (placeholders.length > 0) {
      let restored = '';
      let pos = 0;
      while (pos < s.length) {
        const openIdx = s.indexOf(openMark, pos);
        if (openIdx === -1) {
          restored += s.slice(pos);
          break;
        }
        const closeIdx = s.indexOf(closeMark, openIdx + openMark.length);
        if (closeIdx === -1) {
          restored += s.slice(pos);
          break;
        }
        restored += s.slice(pos, openIdx);
        const idx = Number(s.slice(openIdx + openMark.length, closeIdx));
        restored += placeholders[idx];
        pos = closeIdx + closeMark.length;
      }
      s = restored;
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  const HeadingSlug =
    global.HeadingSlug ||
    (typeof globalThis !== 'undefined' && globalThis.HeadingSlug) ||
    (typeof require === 'function' ? require('./heading_slug.js') : null);
  if (!HeadingSlug || typeof HeadingSlug.slugifyHeading !== 'function' || typeof HeadingSlug.createSlugger !== 'function') {
    throw new Error('heading_slug.js must be loaded before doc_outline.js');
  }
  const slugifyHeading = HeadingSlug.slugifyHeading;
  const createSlugger = HeadingSlug.createSlugger;

  function stripAtxClosingHashes(text) {
    // CommonMark: optional closing sequence of #s preceded by spaces/tabs and followed only by spaces/tabs.
    return text.replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '').trim();
  }

  function isSetextCandidateLine(line) {
    if (!line || !line.trim()) return false;
    // Indented code block (4+ leading spaces or tab)
    if (/^(?: {4}|\t)/.test(line)) return false;
    // Blockquote, list item, thematic break, ATX heading
    if (/^ {0,3}>/.test(line)) return false;
    if (/^ {0,3}(?:[-+*][ \t]+|\d{1,9}[.)][ \t]+)/.test(line)) return false;
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) return false;
    if (/^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line)) return false;
    return true;
  }

  // Extract ATX (#..######) and Setext (===/---) headings outside fenced code blocks and HTML comments.
  // Returns [{ level, text, rawText, line, offset, slug }].
  function parseHeadings(markdown) {
    const src = String(markdown || '');
    if (!src) return [];

    const headings = [];
    const slugger = createSlugger();

    let openFenceChar = '';
    let openFenceLen = 0;
    let inHtmlComment = false;
    let inFrontmatter = false;

    // Track previous non-empty candidate line for Setext headings
    let prevCandidate = null; // { line, offset, text }

    let pos = 0;
    let lineNum = 0;
    const len = src.length;

    while (pos <= len) {
      if (pos === len) break;
      lineNum++;
      const lineStart = pos;
      let lineEnd = src.indexOf('\n', pos);
      let nextPos;
      if (lineEnd === -1) {
        lineEnd = len;
        nextPos = len;
      } else {
        nextPos = lineEnd + 1;
      }
      let line = src.slice(lineStart, lineEnd);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      pos = nextPos;

      // 0. YAML frontmatter at top of file (--- ... --- or ...)
      if (lineNum === 1 && /^---[ \t]*$/.test(line)) {
        // Only treat as frontmatter if a closing --- or ... exists later
        const rest = src.slice(pos);
        if (/^(?:---|\.\.\.)[ \t]*$/m.test(rest)) {
          inFrontmatter = true;
          prevCandidate = null;
          continue;
        }
      }
      if (inFrontmatter) {
        if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
          inFrontmatter = false;
        }
        prevCandidate = null;
        continue;
      }

      // 1. Inside fenced code block
      if (openFenceChar) {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeMatch && closeMatch[1][0] === openFenceChar && closeMatch[1].length >= openFenceLen) {
          openFenceChar = '';
          openFenceLen = 0;
        }
        prevCandidate = null;
        continue;
      }

      // 2. Inside multi-line HTML comment
      if (inHtmlComment) {
        const closeIdx = line.indexOf('-->');
        if (closeIdx === -1) {
          prevCandidate = null;
          continue;
        }
        inHtmlComment = false;
        line = line.slice(closeIdx + 3);
        if (!line.trim()) {
          prevCandidate = null;
          continue;
        }
      }

      // 3. Strip inline/multi-line HTML comments starting on this line (outside code fences)
      if (line.indexOf('<!--') !== -1) {
        let cleaned = '';
        let cursor = 0;
        while (cursor < line.length) {
          const openIdx = line.indexOf('<!--', cursor);
          if (openIdx === -1) {
            cleaned += line.slice(cursor);
            break;
          }
          cleaned += line.slice(cursor, openIdx);
          const closeIdx = line.indexOf('-->', openIdx + 4);
          if (closeIdx === -1) {
            inHtmlComment = true;
            break;
          }
          cursor = closeIdx + 3;
        }
        line = cleaned;
        if (!line.trim()) {
          prevCandidate = null;
          continue;
        }
      }

      // 4. Opening fenced code block
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const info = fenceMatch[2] || '';
        if (!(marker[0] === '`' && info.indexOf('`') !== -1)) {
          openFenceChar = marker[0];
          openFenceLen = marker.length;
          prevCandidate = null;
          continue;
        }
      }

      // 5. Setext heading underline (=== or ---) immediately following a valid paragraph line
      if (prevCandidate) {
        const setextMatch = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
        if (setextMatch) {
          const level = setextMatch[1][0] === '=' ? 1 : 2;
          const rawText = prevCandidate.text.trim();
          const displayText = stripInlineMarkdown(rawText);
          if (displayText) {
            headings.push({
              level: level,
              text: displayText,
              rawText: rawText,
              line: prevCandidate.line,
              offset: prevCandidate.offset,
              slug: slugger(displayText)
            });
          }
          prevCandidate = null;
          continue;
        }
      }

      // 6. ATX heading (# through ######)
      const atxMatch = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
      if (atxMatch) {
        const level = atxMatch[1].length;
        const rawText = stripAtxClosingHashes(atxMatch[2] || '');
        const displayText = stripInlineMarkdown(rawText);
        if (displayText) {
          headings.push({
            level: level,
            text: displayText,
            rawText: rawText,
            line: lineNum,
            offset: lineStart,
            slug: slugger(displayText)
          });
        }
        prevCandidate = null;
        continue;
      }

      // 7. Track potential Setext heading line
      if (isSetextCandidateLine(line)) {
        prevCandidate = { line: lineNum, offset: lineStart, text: line };
      } else {
        prevCandidate = null;
      }
    }

    return headings;
  }

  // Filter headings by case-insensitive substring match against heading text or slug.
  function filterHeadings(headings, query) {
    if (!Array.isArray(headings)) return [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) return headings.slice();
    return headings.filter(function (h) {
      return (h.text && h.text.toLowerCase().indexOf(q) !== -1) ||
        (h.slug && h.slug.toLowerCase().indexOf(q) !== -1);
    });
  }

  // ---- Lazy Pinnable Outline Drawer Controller ---------------------------------------------

  const api = {
    stripInlineMarkdown: stripInlineMarkdown,
    slugifyHeading: slugifyHeading,
    createSlugger: createSlugger,
    parseHeadings: parseHeadings,
    filterHeadings: filterHeadings
  };

  global.DocOutline = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
