// Safe Markdown preview extensions for syki:
//  1. KaTeX inline ($...$) and block ($$...$$) rules as markdown-it parser/renderer rules
//     (never post-processing serialized HTML strings).
//  2. Footnote definitions ([^id]: ...) and references ([^id]) as markdown-it parser/renderer rules
//     (never substituting placeholder tokens inside HTML attributes).
//  3. VS Code path linkification (file.ext:line) via DOM TreeWalker over text nodes,
//     skipping <a> and non-text elements so HTML attributes and tags are never re-parsed.
(function (global) {
  'use strict';

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isEscaped(src, pos) {
    let backslashes = 0;
    let i = pos - 1;
    while (i >= 0 && src.charCodeAt(i) === 0x5C /* \ */) {
      backslashes++;
      i--;
    }
    return (backslashes % 2) === 1;
  }

  function isWhitespaceChar(code) {
    return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D || code === 0x0C || code === 0x0B;
  }

  function isAsciiDigit(code) {
    return code >= 0x30 && code <= 0x39;
  }

  function renderKatexBlock(math, katexLib) {
    const k = katexLib || (typeof global.katex !== 'undefined' ? global.katex : null);
    try {
      if (k && typeof k.renderToString === 'function') {
        return '<div class="katex-block">' + k.renderToString(math.trim(), { displayMode: true, throwOnError: false }) + '</div>\n';
      }
      return '<div class="katex-block">$$' + escapeHtml(math) + '$$</div>\n';
    } catch (e) {
      return '<pre class="katex-error">' + escapeHtml(math) + '</pre>\n';
    }
  }

  function renderKatexInline(math, katexLib) {
    const k = katexLib || (typeof global.katex !== 'undefined' ? global.katex : null);
    try {
      if (k && typeof k.renderToString === 'function') {
        return k.renderToString(math.trim(), { displayMode: false, throwOnError: false });
      }
      return '$' + escapeHtml(math) + '$';
    } catch (e) {
      return '<code>' + escapeHtml(math) + '</code>';
    }
  }

  // ---- KaTeX markdown-it rules -------------------------------------------------------------

  function installMathRules(md, opts) {
    if (!md || !md.block || !md.inline || md.__sykiMathRules) return;
    md.__sykiMathRules = true;
    const katexLib = opts && opts.katex ? opts.katex : null;

    // Block math: $$...$$ (single-line or multi-line block)
    md.block.ruler.after('fence', 'math_block', function (state, startLine, endLine, silent) {
      const startPos = state.bMarks[startLine] + state.tShift[startLine];
      const maxPos = state.eMarks[startLine];
      if (state.sCount[startLine] - state.blkIndent >= 4) return false;
      if (startPos + 2 > maxPos) return false;
      if (state.src.charCodeAt(startPos) !== 0x24 || state.src.charCodeAt(startPos + 1) !== 0x24) {
        return false;
      }

      const firstLine = state.src.slice(startPos + 2, maxPos);
      const firstClose = firstLine.indexOf('$$');
      if (firstClose !== -1) {
        const afterClose = firstLine.slice(firstClose + 2).trim();
        const body = firstLine.slice(0, firstClose);
        if (afterClose !== '' || body.trim() === '') return false;
        if (silent) return true;
        const token = state.push('math_block', 'div', 0);
        token.block = true;
        token.content = body;
        token.map = [startLine, startLine + 1];
        token.markup = '$$';
        state.line = startLine + 1;
        return true;
      }

      let nextLine = startLine + 1;
      let found = false;
      let lastLineContent = '';
      while (nextLine < endLine) {
        const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
        const lineMax = state.eMarks[nextLine];
        const lineText = state.src.slice(lineStart, lineMax);
        const closeIdx = lineText.indexOf('$$');
        if (closeIdx !== -1 && lineText.slice(closeIdx + 2).trim() === '') {
          found = true;
          lastLineContent = lineText.slice(0, closeIdx);
          break;
        }
        nextLine++;
      }

      if (!found) return false;
      if (silent) return true;

      const parts = [];
      if (firstLine.trim() !== '') parts.push(firstLine);
      if (nextLine > startLine + 1) {
        const middle = state.getLines(startLine + 1, nextLine, state.tShift[startLine], false);
        if (middle) parts.push(middle);
      }
      if (lastLineContent.trim() !== '') parts.push(lastLineContent);

      const body = parts.join('\n');
      if (body.trim() === '') return false;

      const token = state.push('math_block', 'div', 0);
      token.block = true;
      token.content = body;
      token.map = [startLine, nextLine + 1];
      token.markup = '$$';
      state.line = nextLine + 1;
      return true;
    }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

    // Inline math: $...$ (and inline $$...$$)
    md.inline.ruler.after('backticks', 'math_inline', function (state, silent) {
      const src = state.src;
      const pos = state.pos;
      const max = state.posMax;
      if (src.charCodeAt(pos) !== 0x24 /* $ */) return false;

      // Inline display math: $$...$$
      if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) {
        let search = pos + 2;
        while (search < max - 1) {
          const idx = src.indexOf('$$', search);
          if (idx === -1 || idx >= max - 1) return false;
          if (!isEscaped(src, idx)) {
            const content = src.slice(pos + 2, idx);
            if (content.trim() === '') return false;
            if (!silent) {
              const token = state.push('math_block', 'div', 0);
              token.content = content;
              token.markup = '$$';
            }
            state.pos = idx + 2;
            return true;
          }
          search = idx + 2;
        }
        return false;
      }

      // Single-dollar inline math: $...$
      // Opening $ cannot be followed by whitespace, newline, or $.
      if (pos + 1 >= max) return false;
      const firstCode = src.charCodeAt(pos + 1);
      if (firstCode === 0x24 || isWhitespaceChar(firstCode)) return false;

      // Scan to the first unescaped $ on the same line.
      let closePos = -1;
      for (let i = pos + 1; i < max; i++) {
        const ch = src.charCodeAt(i);
        if (ch === 0x0A /* \n */) return false;
        if (ch === 0x24 /* $ */ && !isEscaped(src, i)) {
          closePos = i;
          break;
        }
      }
      if (closePos === -1 || closePos === pos + 1) return false;

      // Closing $ cannot be preceded by whitespace, and cannot be followed by a digit (avoids $100 - $200).
      if (isWhitespaceChar(src.charCodeAt(closePos - 1))) return false;
      if (closePos + 1 < max && isAsciiDigit(src.charCodeAt(closePos + 1))) return false;

      const content = src.slice(pos + 1, closePos);
      if (!silent) {
        const token = state.push('math_inline', 'span', 0);
        token.content = content;
        token.markup = '$';
      }
      state.pos = closePos + 1;
      return true;
    });

    md.renderer.rules.math_block = function (tokens, idx) {
      return renderKatexBlock(tokens[idx].content, katexLib);
    };
    md.renderer.rules.math_inline = function (tokens, idx) {
      return renderKatexInline(tokens[idx].content, katexLib);
    };
  }

  // ---- Footnote markdown-it rules ----------------------------------------------------------

  function getFootnoteState(env) {
    if (!env.__sykiFootnotes) {
      env.__sykiFootnotes = {
        defs: new Map(),
        order: [],
        indexById: new Map()
      };
    }
    return env.__sykiFootnotes;
  }

  function installFootnoteRules(md) {
    if (!md || !md.block || !md.inline || !md.core || md.__sykiFootnoteRules) return;
    md.__sykiFootnoteRules = true;

    // Block rule: [^id]: body
    md.block.ruler.before('reference', 'footnote_def', function (state, startLine, endLine, silent) {
      if (state.blkIndent !== 0 || state.sCount[startLine] !== 0) return false;
      const startPos = state.bMarks[startLine] + state.tShift[startLine];
      const maxPos = state.eMarks[startLine];
      if (startPos + 4 > maxPos) return false;
      if (state.src.charCodeAt(startPos) !== 0x5B /* [ */ || state.src.charCodeAt(startPos + 1) !== 0x5E /* ^ */) {
        return false;
      }

      const line = state.src.slice(startPos, maxPos);
      const m = /^\[\^([^\s\]]+)\]:\s*(.*)$/.exec(line);
      if (!m) return false;
      if (silent) return true;

      const fnState = getFootnoteState(state.env);
      fnState.defs.set(m[1], m[2]);
      state.line = startLine + 1;
      return true;
    }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });

    // Inline rule: [^id]
    md.inline.ruler.before('link', 'footnote_ref', function (state, silent) {
      const fnState = state.env && state.env.__sykiFootnotes;
      if (!fnState || fnState.defs.size === 0) return false;

      const pos = state.pos;
      const max = state.posMax;
      if (pos + 3 >= max) return false;
      if (state.src.charCodeAt(pos) !== 0x5B /* [ */ || state.src.charCodeAt(pos + 1) !== 0x5E /* ^ */) {
        return false;
      }

      const slice = state.src.slice(pos, Math.min(max, pos + 256));
      const m = /^\[\^([^\s\]]+)\]/.exec(slice);
      if (!m) return false;
      const id = m[1];
      if (!fnState.defs.has(id)) return false;

      if (!silent) {
        let num = fnState.indexById.get(id);
        if (num === undefined) {
          fnState.order.push({ id: id, body: fnState.defs.get(id) });
          num = fnState.order.length;
          fnState.indexById.set(id, num);
        }
        if (Array.isArray(fnState.usedIds)) {
          fnState.usedIds.push(id);
        }
        const token = state.push('footnote_ref', '', 0);
        token.meta = { id: id, num: num };
        token.content = '[' + num + ']';
      }
      state.pos += m[0].length;
      return true;
    });

    // Core rule: append rendered footnotes section after inline parsing completes
    md.core.ruler.after('inline', 'footnote_tail', function (state) {
      const fnState = state.env && state.env.__sykiFootnotes;
      if (!fnState || fnState.order.length === 0 || fnState.suppressTail) return;
      const token = new state.Token('footnote_section', 'section', 0);
      token.block = true;
      token.meta = { footnotes: fnState.order };
      state.tokens.push(token);
    });

    md.renderer.rules.footnote_ref = function (tokens, idx) {
      const num = tokens[idx].meta.num;
      return '<sup class="footnote-ref"><a href="#fn-' + num + '" id="fnref-' + num + '">[' + num + ']</a></sup>';
    };

    md.renderer.rules.footnote_section = function (tokens, idx) {
      const footnotes = tokens[idx].meta.footnotes || [];
      if (footnotes.length === 0) return '';
      const i18n = global.SykiI18n || (typeof require === 'function' ? (function () { try { return require('./i18n.js'); } catch (_) { return null; } })() : null);
      const items = footnotes.map(function (fn, i) {
        const n = i + 1;
        const bodyHtml = typeof md.renderInline === 'function'
          ? md.renderInline(fn.body, {})
          : escapeHtml(fn.body);
        const backrefLabel = (i18n && typeof i18n.translate === 'function')
          ? i18n.translate('footnoteBackrefLabel', {
            defaultLang: 'en',
            params: { n: n },
            fallback: 'Back to footnote reference {n}'
          })
          : ('Back to footnote reference ' + n);
        return '<li id="fn-' + n + '">' + bodyHtml + ' <a href="#fnref-' + n + '" class="footnote-backref" aria-label="' + escapeHtml(backrefLabel) + '">\u21A9</a></li>';
      }).join('');
      return '<section class="footnotes"><hr class="footnotes-sep"><ol class="footnotes-list">' + items + '</ol></section>\n';
    };
  }

  // ---- DOM Text-Node VS Code Path Linkification --------------------------------------------

  // Require an alphabetic-leading file extension (avoids misclassifying versions like v1.2.3:45 or IPs like 127.0.0.1:8080).
  const VSCODE_PATH_REGEX = /(?:^|[\s\(\[\'"])((?:[a-zA-Z]:[\\\/]|\/|\.\/|\.\.\/)?(?:[\w\.\-\_\\\/]+?\.[a-zA-Z][a-zA-Z0-9]*)):(\d+)(?::(\d+))?/g;
  const SKIP_ANCESTOR_SELECTOR = 'a, .katex, svg, math, script, style, code.language-mermaid';

  function shouldSkipTextNode(textNode) {
    const parent = textNode && textNode.parentElement;
    if (!parent) return true;
    if (typeof parent.closest === 'function') {
      return !!parent.closest(SKIP_ANCESTOR_SELECTOR);
    }
    let cur = parent;
    while (cur) {
      const tag = cur.tagName ? cur.tagName.toUpperCase() : '';
      if (tag === 'A' || tag === 'SVG' || tag === 'MATH' || tag === 'SCRIPT' || tag === 'STYLE') {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function linkifyVsCodePaths(container, baseDir) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createTreeWalker !== 'function') return;

    const showText = (typeof NodeFilter !== 'undefined' && NodeFilter.SHOW_TEXT) ? NodeFilter.SHOW_TEXT : 4;
    const elementsToProcess = container.querySelectorAll('p, li, td, blockquote, pre code');
    const visited = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
    const textNodes = [];

    elementsToProcess.forEach(function (el) {
      if (el.querySelector && el.querySelector('.vscode-jump-link')) return;
      const walker = doc.createTreeWalker(el, showText, null);
      let node;
      while ((node = walker.nextNode())) {
        if (visited) {
          if (visited.has(node)) continue;
          visited.add(node);
        }
        const text = node.nodeValue;
        if (!text || text.indexOf(':') === -1) continue;
        if (shouldSkipTextNode(node)) continue;
        textNodes.push(node);
      }
    });

    const normalizedBase = baseDir ? String(baseDir).replace(/\\/g, '/') : '';

    for (let i = 0; i < textNodes.length; i++) {
      const textNode = textNodes[i];
      if (!textNode.parentNode) continue;
      if (shouldSkipTextNode(textNode)) continue;

      const text = textNode.nodeValue;
      const frag = doc.createDocumentFragment();
      let lastIndex = 0;
      let changed = false;

      VSCODE_PATH_REGEX.lastIndex = 0;
      let match;
      while ((match = VSCODE_PATH_REGEX.exec(text)) !== null) {
        const fullMatch = match[0];
        const filePath = match[1];
        const line = match[2];
        const cleanPath = filePath.trim();
        if (cleanPath.startsWith('http:') || cleanPath.startsWith('https:')) continue;

        let absPath = cleanPath;
        const isWindowsAbs = /^[a-zA-Z]:[\\\/]/.test(cleanPath);
        const isUnixAbs = cleanPath.startsWith('/');
        if (!isWindowsAbs && !isUnixAbs && normalizedBase) {
          absPath = normalizedBase + '/' + cleanPath.replace(/\\/g, '/');
        }

        const vscodeUri = 'vscode://file/' + absPath.replace(/\\/g, '/') + ':' + line;
        const prefixLen = fullMatch.indexOf(filePath);
        const beforeText = text.slice(lastIndex, match.index + prefixLen);
        if (beforeText) {
          frag.appendChild(doc.createTextNode(beforeText));
        }

        const link = doc.createElement('a');
        link.setAttribute('href', vscodeUri);
        link.setAttribute('class', 'vscode-jump-link');
        link.setAttribute('title', 'Open in VS Code (' + absPath + ':' + line + ')');
        link.textContent = filePath + ':' + line;
        frag.appendChild(link);

        lastIndex = match.index + fullMatch.length;
        changed = true;
      }

      if (changed) {
        if (lastIndex < text.length) {
          frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
        }
        textNode.parentNode.replaceChild(frag, textNode);
      }
    }
  }

  // ---- Deterministic Heading Anchor Rules --------------------------------------------------

  const HeadingSlug =
    global.HeadingSlug ||
    (typeof globalThis !== 'undefined' && globalThis.HeadingSlug) ||
    (typeof require === 'function' ? require('./heading_slug.js') : null);
  if (!HeadingSlug || typeof HeadingSlug.slugifyHeading !== 'function' || typeof HeadingSlug.createSlugger !== 'function') {
    throw new Error('heading_slug.js must be loaded before preview_markdown.js');
  }
  const slugifyHeading = HeadingSlug.slugifyHeading;
  const createSlugger = HeadingSlug.createSlugger;

  function extractInlinePlainText(inlineToken) {
    if (!inlineToken) return '';
    const children = inlineToken.children;
    if (!Array.isArray(children) || children.length === 0) {
      return inlineToken.content || '';
    }
    let out = '';
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (!child) continue;
      if (child.type === 'text' || child.type === 'code_inline') {
        out += child.content || '';
      } else if (child.type === 'softbreak' || child.type === 'hardbreak') {
        out += ' ';
      } else if (child.type === 'image') {
        out += extractInlinePlainText(child) || child.content || '';
      }
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function installHeadingAnchorRules(md) {
    if (!md || !md.core || md.__sykiHeadingAnchorRules) return;
    md.__sykiHeadingAnchorRules = true;

    md.core.ruler.after('inline', 'heading_anchors', function (state) {
      const tokens = state.tokens;
      if (!Array.isArray(tokens) || tokens.length === 0) return;
      const slugger = (state.env && typeof state.env.__sykiSlugger === 'function')
        ? state.env.__sykiSlugger
        : createSlugger();

      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok && tok.type === 'heading_open') {
          const inlineTok = tokens[i + 1];
          const text = (inlineTok && inlineTok.type === 'inline')
            ? extractInlinePlainText(inlineTok)
            : '';
          const id = slugger(text);
          tok.attrSet('id', id);
        }
      }
    });
  }

  // Ensures heading IDs across incrementally rendered sections are deduplicated in document order.
  function deduplicateHeadingIds(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6');
    if (!headings || headings.length === 0) return;
    const slugger = createSlugger();
    for (let i = 0; i < headings.length; i++) {
      const h = headings[i];
      const nextId = slugger(h.textContent || '');
      if (h.id !== nextId) {
        h.id = nextId;
      }
    }
  }

  // ---- CJK-friendly emphasis (* / **) rules ------------------------------------------------
  // CommonMark's strict flanking-delimiter rules prevent `**` / `*` from opening or closing when
  // adjacent to CJK punctuation (e.g. `あいう**テスト（括弧）**えお`, `あいう**「テスト」**えお`,
  // `あいう**テスト。**えお`). Relax only `*` delimiters touching non-space CJK characters while
  // preserving whitespace guards so `2 * 3 * 4` and code spans stay untouched.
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

  function installCjkEmphasisRules(md) {
    if (!md || !md.inline || !md.inline.State || !md.inline.State.prototype) return;
    const proto = md.inline.State.prototype;
    if (proto.__sykiCjkEmphasisRules) return;
    proto.__sykiCjkEmphasisRules = true;

    const origScanDelims = proto.scanDelims;
    const isSpace = md.utils && typeof md.utils.isWhiteSpace === 'function'
      ? md.utils.isWhiteSpace
      : function (c) { return c === 0x20 || c === 0x09 || c === 0x3000; };

    proto.scanDelims = function (start, canSplitWord) {
      const res = origScanDelims.call(this, start, canSplitWord);
      if (!canSplitWord || !res || res.length <= 0) return res;
      if (this.src.charCodeAt(start) !== 0x2A) return res;

      const lastChar = start > 0 ? this.src.charCodeAt(start - 1) : 0x20;
      const nextPos = start + res.length;
      const nextChar = nextPos < this.posMax ? this.src.charCodeAt(nextPos) : 0x20;
      const lastIsSpace = isSpace(lastChar) || lastChar === 0x0A || lastChar === 0x0D;
      const nextIsSpace = isSpace(nextChar) || nextChar === 0x0A || nextChar === 0x0D;

      if (!res.can_open && !nextIsSpace && (isCjkNonSpaceCode(lastChar) || isCjkNonSpaceCode(nextChar))) {
        res.can_open = true;
      }
      if (!res.can_close && !lastIsSpace && (isCjkNonSpaceCode(lastChar) || isCjkNonSpaceCode(nextChar))) {
        res.can_close = true;
      }
      return res;
    };
  }

  const api = {
    installMathRules: installMathRules,
    installFootnoteRules: installFootnoteRules,
    installHeadingAnchorRules: installHeadingAnchorRules,
    installCjkEmphasisRules: installCjkEmphasisRules,
    deduplicateHeadingIds: deduplicateHeadingIds,
    slugifyHeading: slugifyHeading,
    createSlugger: createSlugger,
    linkifyVsCodePaths: linkifyVsCodePaths
  };

  global.PreviewMarkdown = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
