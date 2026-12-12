// Pure vanilla JS Markdown document outline parser, deterministic slugger, and lazy pinnable drawer controller.
// Loaded on demand via FEATURE_SCRIPTS.outline in app.js (zero startup parse cost).
(function (global) {
  'use strict';

  function stripInlineMarkdown(raw) {
    let s = String(raw || '');
    // Images: ![alt](url) -> alt
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    // Inline links: [text](url) -> text
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // Reference links: [text][ref] -> text
    s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
    // Inline code spans: `code` -> code
    s = s.replace(/`+([^`]*?)`+/g, '$1');
    // Bold / italic / strikethrough markers (loop once for nested emphasis)
    s = s.replace(/(\*\*|__|~~)(.*?)\1/g, '$2');
    s = s.replace(/(\*|_)(.*?)\1/g, '$2');
    // Backslash escapes of ASCII punctuation
    s = s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
    return s.replace(/\s+/g, ' ').trim();
  }

  function slugifyHeading(text) {
    let s = String(text || '');
    if (typeof s.normalize === 'function') s = s.normalize('NFKC');
    s = s
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, '')
      .replace(/[\s]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    return s || 'section';
  }

  function createSlugger() {
    const used = new Set();
    const counts = new Map();
    return function slug(text) {
      const base = slugifyHeading(text);
      if (!used.has(base)) {
        used.add(base);
        counts.set(base, 1);
        return base;
      }
      let n = counts.get(base) || 1;
      let candidate = base + '-' + n;
      while (used.has(candidate)) {
        n++;
        candidate = base + '-' + n;
      }
      counts.set(base, n + 1);
      used.add(candidate);
      return candidate;
    };
  }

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

  // Binary search for the last heading whose 1-based line <= lineNumber. Returns -1 if none.
  function findActiveHeadingIndex(headings, lineNumber) {
    if (!Array.isArray(headings) || headings.length === 0) return -1;
    const ln = Number(lineNumber) || 1;
    let lo = 0;
    let hi = headings.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (headings[mid].line <= ln) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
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
    findActiveHeadingIndex: findActiveHeadingIndex,
    filterHeadings: filterHeadings
  };

  global.DocOutline = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
