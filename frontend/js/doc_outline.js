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
      (code >= 0xAC00 && code <= 0xD7AF) ||
      (code >= 0x20000 && code <= 0x2EE5F) ||
      (code >= 0x2F800 && code <= 0x2FA1F) ||
      (code >= 0x30000 && code <= 0x323AF)
    );
  }

  function codePointAt(str, pos, posMax) {
    const limit = typeof posMax === 'number' ? Math.min(posMax, str.length) : str.length;
    if (pos < 0 || pos >= limit) return { code: 0x20, size: 0 };
    const first = str.charCodeAt(pos);
    if (first >= 0xD800 && first <= 0xDBFF && pos + 1 < limit) {
      const second = str.charCodeAt(pos + 1);
      if (second >= 0xDC00 && second <= 0xDFFF) {
        return {
          code: ((first - 0xD800) << 10) + (second - 0xDC00) + 0x10000,
          size: 2
        };
      }
    }
    return { code: first, size: 1 };
  }

  function codePointBefore(str, pos) {
    if (pos <= 0 || pos > str.length) return { code: 0x20, size: 0 };
    const last = str.charCodeAt(pos - 1);
    if (last >= 0xDC00 && last <= 0xDFFF && pos >= 2) {
      const prev = str.charCodeAt(pos - 2);
      if (prev >= 0xD800 && prev <= 0xDBFF) {
        return {
          code: ((prev - 0xD800) << 10) + (last - 0xDC00) + 0x10000,
          size: 2
        };
      }
    }
    return { code: last, size: 1 };
  }

  function isSpaceCode(code) {
    return (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0A ||
      code === 0x0B ||
      code === 0x0C ||
      code === 0x0D ||
      code === 0xA0 ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x200A) ||
      code === 0x202F ||
      code === 0x205F ||
      code === 0x3000
    );
  }

  function isAsciiPunctChar(ch) {
    return ch.length === 1 && RE_ASCII_PUNCT.test(ch);
  }

  function isPunctCode(code, placeholderCode) {
    if (code === placeholderCode) return true;
    const ch = String.fromCodePoint(code);
    return RE_ASCII_PUNCT.test(ch) || RE_UNICODE_PUNCT.test(ch);
  }

  function isOpeningPunctCode(code) {
    return RE_OPENING_PUNCT.test(String.fromCodePoint(code));
  }

  function isClosingPunctCode(code) {
    return RE_CLOSING_PUNCT.test(String.fromCodePoint(code));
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

  function hasCjkAcrossPunctBefore(src, pos, placeholderCode) {
    let p = pos;
    while (p > 0) {
      const cp = codePointBefore(src, p);
      if (cp.size === 0) break;
      if (isCjkNonSpaceCode(cp.code)) return true;
      if (isSpaceCode(cp.code) || !isPunctCode(cp.code, placeholderCode)) return false;
      p -= cp.size;
    }
    return false;
  }

  function hasCjkAcrossPunctAfter(src, pos, posMax, placeholderCode) {
    let p = pos;
    while (p < posMax) {
      const cp = codePointAt(src, p, posMax);
      if (cp.size === 0) break;
      if (isCjkNonSpaceCode(cp.code)) return true;
      if (isSpaceCode(cp.code) || !isPunctCode(cp.code, placeholderCode)) return false;
      p += cp.size;
    }
    return false;
  }

  function getUnmatchedOpenerRuns(runs, marker) {
    const stack = [];
    let open = 0;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (r.marker !== marker) continue;
      const runLen = r.origLen;
      if (r.canClose && open > 0) {
        let used = Math.min(runLen, open);
        open -= used;
        const remaining = runLen - used;
        while (used > 0 && stack.length > 0) {
          const top = stack[stack.length - 1];
          if (top.count <= used) {
            used -= top.count;
            stack.pop();
          } else {
            top.count -= used;
            used = 0;
          }
        }
        if (r.canOpen && remaining > 0) {
          open += remaining;
          stack.push({ count: remaining, start: r.start, end: r.end });
        }
      } else if (r.canOpen) {
        open += runLen;
        stack.push({ count: runLen, start: r.start, end: r.end });
      }
    }
    return stack;
  }

  function countOpenerRuns(runs) {
    let total = 0;
    for (let i = 0; i < runs.length; i++) {
      total += runs[i].count;
    }
    return total;
  }

  function hasCjkOpenerRun(unmatchedRuns, src, len, placeholderCode) {
    for (let i = unmatchedRuns.length - 1; i >= 0; i--) {
      const r = unmatchedRuns[i];
      if (
        hasCjkAcrossPunctBefore(src, r.start, placeholderCode) ||
        hasCjkAcrossPunctAfter(src, r.end, len, placeholderCode)
      ) {
        return true;
      }
    }
    return false;
  }

  function hasLaterClosingCandidate(src, fromPos, posMax, marker, minLen) {
    let pos = fromPos;
    while (pos < posMax) {
      if (src.charCodeAt(pos) === marker) {
        let runEnd = pos;
        while (runEnd < posMax && src.charCodeAt(runEnd) === marker) {
          runEnd++;
        }
        const runLen = runEnd - pos;
        if (runLen >= minLen && pos > fromPos) {
          const prevCode = codePointBefore(src, pos).code;
          const prevIsSpace = isSpaceCode(prevCode);
          const nextCode = runEnd < posMax ? codePointAt(src, runEnd, posMax).code : 0x20;
          const underscoreMidWord = marker === 0x5F && isAsciiWordCode(nextCode);
          if (!prevIsSpace && !isOpeningPunctCode(prevCode) && !underscoreMidWord) {
            return true;
          }
        }
        pos = runEnd;
        continue;
      }
      pos++;
    }
    return false;
  }

  function hasPairedCjkClosingCandidate(src, fromPos, posMax, marker, minLen, placeholderCode) {
    let pos = fromPos;
    while (pos < posMax) {
      if (src.charCodeAt(pos) === marker) {
        let runEnd = pos;
        while (runEnd < posMax && src.charCodeAt(runEnd) === marker) {
          runEnd++;
        }
        const runLen = runEnd - pos;
        const lengthMatches = marker === 0x7E ? runLen === minLen : runLen >= minLen;
        if (lengthMatches && pos > fromPos) {
          const prevCode = codePointBefore(src, pos).code;
          const prevIsSpace = isSpaceCode(prevCode);
          const nextCode = runEnd < posMax ? codePointAt(src, runEnd, posMax).code : 0x20;
          const underscoreMidWord =
            marker === 0x5F && (isAsciiWordCode(prevCode) || isAsciiWordCode(nextCode));
          if (!prevIsSpace && !isOpeningPunctCode(prevCode) && !underscoreMidWord) {
            return (
              hasCjkAcrossPunctBefore(src, pos, placeholderCode) ||
              hasCjkAcrossPunctAfter(src, runEnd, posMax, placeholderCode)
            );
          }
        }
        pos = runEnd;
        continue;
      }
      pos++;
    }
    return false;
  }

  // Unified flanking-aware delimiter pass for `*`, `_`, and `~` mirroring
  // preview_markdown.js installCjkEmphasisRules and CommonMark / markdown-it pairing.
  function stripEmphasisAndStrikethrough(src, placeholderCode) {
    if (src.indexOf('*') === -1 && src.indexOf('_') === -1 && src.indexOf('~') === -1) {
      return src;
    }
    const len = src.length;
    const runs = [];
    let i = 0;
    while (i < len) {
      const marker = src.charCodeAt(i);
      if (marker !== 0x2A && marker !== 0x5F && marker !== 0x7E) {
        i++;
        continue;
      }
      let end = i;
      while (end < len && src.charCodeAt(end) === marker) end++;
      const runLen = end - i;
      const prevCode = i > 0 ? codePointBefore(src, i).code : 0x20;
      const nextCode = end < len ? codePointAt(src, end, len).code : 0x20;
      const prevIsSpace = isSpaceCode(prevCode);
      const nextIsSpace = isSpaceCode(nextCode);
      const prevIsPunct = !prevIsSpace && isPunctCode(prevCode, placeholderCode);
      const nextIsPunct = !nextIsSpace && isPunctCode(nextCode, placeholderCode);

      const leftFlanking = !nextIsSpace && (!nextIsPunct || prevIsSpace || prevIsPunct);
      const rightFlanking = !prevIsSpace && (!prevIsPunct || nextIsSpace || nextIsPunct);

      const isUnderscore = marker === 0x5F;
      let canOpen = isUnderscore
        ? leftFlanking && (!rightFlanking || prevIsPunct)
        : leftFlanking;
      let canClose = isUnderscore
        ? rightFlanking && (!leftFlanking || nextIsPunct)
        : rightFlanking;

      // Mirror preview_markdown.js installCjkEmphasisRules: never relax `_` when either
      // adjacent character is an ASCII word character so snake_case identifiers stay intact.
      if (!isUnderscore || (!isAsciiWordCode(prevCode) && !isAsciiWordCode(nextCode))) {
        const origCanOpen = canOpen;
        const origCanClose = canClose;
        const directOrPunctCjk =
          hasCjkAcrossPunctBefore(src, i, placeholderCode) ||
          hasCjkAcrossPunctAfter(src, end, len, placeholderCode);

        let openTouchesCjk = directOrPunctCjk;
        let closeTouchesCjk = directOrPunctCjk;

        if (!openTouchesCjk && !origCanOpen && !nextIsSpace && nextIsPunct && !isClosingPunctCode(nextCode)) {
          openTouchesCjk = hasPairedCjkClosingCandidate(src, end, len, marker, runLen, placeholderCode);
        }

        let unmatchedRuns = null;
        if (!closeTouchesCjk && !origCanClose && !prevIsSpace && prevIsPunct && !isOpeningPunctCode(prevCode)) {
          unmatchedRuns = getUnmatchedOpenerRuns(runs, marker);
          closeTouchesCjk = hasCjkOpenerRun(unmatchedRuns, src, len, placeholderCode);
        }

        if (openTouchesCjk || closeTouchesCjk) {
          if (!unmatchedRuns) {
            unmatchedRuns = getUnmatchedOpenerRuns(runs, marker);
          }
          const unmatchedOpen = countOpenerRuns(unmatchedRuns);

          if (!origCanOpen && !nextIsSpace && !isClosingPunctCode(nextCode) && openTouchesCjk) {
            canOpen = true;
            if (unmatchedOpen === 0) {
              canClose = false;
            }
          }
          if (!origCanClose && !prevIsSpace && !isOpeningPunctCode(prevCode) && closeTouchesCjk) {
            if (origCanOpen || unmatchedOpen > 0 || runs.length > 0) {
              canClose = true;
              if (
                origCanOpen &&
                unmatchedOpen > 0 &&
                isClosingPunctCode(prevCode) &&
                !hasLaterClosingCandidate(src, end, len, marker, runLen)
              ) {
                canOpen = false;
              }
            }
          }
        }
      }

      if (canOpen || canClose) {
        runs.push({
          marker: marker,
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
      const isTilde = closer.marker === 0x7E;
      if (isTilde && closer.len < 2) continue;
      for (let o = c - 1; o >= 0 && closer.len > 0 && (!isTilde || closer.len >= 2); o--) {
        const opener = runs[o];
        if (opener.marker !== closer.marker) continue;
        if (!opener.canOpen || opener.len <= 0) continue;
        if (isTilde) {
          if (opener.len < 2) continue;
        } else if (
          (opener.canClose || closer.canOpen) &&
          (opener.origLen + closer.origLen) % 3 === 0 &&
          (opener.origLen % 3 !== 0 || closer.origLen % 3 !== 0)
        ) {
          continue;
        }
        const useLen = isTilde ? 2 : ((opener.len >= 2 && closer.len >= 2) ? 2 : 1);
        opener.len -= useLen;
        opener.trimRight += useLen;
        closer.len -= useLen;
        closer.trimLeft += useLen;
        // Delimiters strictly inside a matched span cannot pair outside it.
        for (let m = o + 1; m < c; m++) {
          runs[m].len = 0;
        }
        if (closer.len > 0 && (!isTilde || closer.len >= 2)) {
          // Re-check from the same opener (e.g. ___bold italic___ or ~~~~double strike~~~~).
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
    // 6. Bold / italic / strikethrough markers (*, **, _, __, ~~) with CommonMark & CJK flanking checks
    s = stripEmphasisAndStrikethrough(s, placeholderCode);
    // 7. Restore protected code spans and unescaped punctuation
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
    return s.replace(/[ \t\r\n\f\v]+/g, ' ').replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, '');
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
