// Safe Markdown preview extensions for syki:
//  1. KaTeX inline ($...$) and block ($$...$$) rules as markdown-it parser/renderer rules
//     (never post-processing serialized HTML strings).
//  2. Footnote definitions ([^id]: ...) and references ([^id]) as markdown-it parser/renderer rules
//     (never substituting placeholder tokens inside HTML attributes).
//  3. VS Code path linkification (file.ext:line) via DOM TreeWalker over text nodes,
//     skipping <a> and non-text elements so HTML attributes and tags are never re-parsed.
(function (global) {
  'use strict';

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);

  function escapeHtml(str) {
    return _platform && typeof _platform.escapeHtml === 'function' ? _platform.escapeHtml(str) : String(str || '');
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
    return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D || code === 0x0C || code === 0x0B || code === 0x3000;
  }

  function isDigitChar(code) {
    return (code >= 0x30 && code <= 0x39) || (code >= 0xFF10 && code <= 0xFF19);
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
    const isSpace = md.utils && typeof md.utils.isWhiteSpace === 'function'
      ? md.utils.isWhiteSpace
      : isWhitespaceChar;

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
      if (firstCode === 0x24 || isSpace(firstCode)) return false;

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
      if (isSpace(src.charCodeAt(closePos - 1))) return false;
      if (closePos + 1 < max && isDigitChar(src.charCodeAt(closePos + 1))) return false;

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
      return renderFootnoteSectionHtml(footnotes, md);
    };
  }

  function renderFootnoteSectionHtml(footnotes, mdInstance) {
    if (!Array.isArray(footnotes) || footnotes.length === 0) return '';
    const i18n = global.SykiI18n || (typeof require === 'function' ? (function () { try { return require('./i18n.js'); } catch (_) { return null; } })() : null);
    const items = footnotes.map(function (fn, i) {
      const n = i + 1;
      const bodyHtml = (mdInstance && typeof mdInstance.renderInline === 'function')
        ? mdInstance.renderInline(fn.body, {})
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

        const resolved = _platform.resolveVscodeFileLink(cleanPath, line, normalizedBase);
        const absPath = resolved.absPath;
        const vscodeUri = resolved.vscodeUri;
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
      if (child.type === 'text' || child.type === 'text_special' || child.type === 'code_inline') {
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

  // ---- CJK-friendly emphasis (* / _ / ~) rules ---------------------------------------------
  // CommonMark's strict flanking-delimiter rules prevent `*`, `_`, and `~` from opening or closing
  // when adjacent to CJK punctuation (e.g. `あいう**テスト（括弧）**えお`, `あいう~~「取消」~~えお`,
  // `あいう__「太字」__えお`, `English**(補足)**日本語`). Relax delimiters touching non-space CJK
  // characters (or looking past one punctuation char into a CJK span) while preserving whitespace
  // guards (`2 * 3 * 4`, `**　スペース　**`), ASCII snake_case (`foo_bar_baz`, `日本語_foo_bar_日本語`),
  // and pure ASCII spans (`foo*(bar)*baz`).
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

  function isAsciiWordCode(code) {
    return (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5A) ||
      (code >= 0x61 && code <= 0x7A)
    );
  }

  const RE_OPENING_PUNCT = /[\p{Ps}\p{Pi}]/u;
  const RE_CLOSING_PUNCT = /[\p{Pe}\p{Pf}]/u;

  function isOpeningPunct(code) {
    return RE_OPENING_PUNCT.test(String.fromCodePoint(code));
  }

  function isClosingPunct(code) {
    return RE_CLOSING_PUNCT.test(String.fromCodePoint(code));
  }

  function getUnmatchedOpenerRuns(delimiters, marker) {
    if (!delimiters || delimiters.length === 0) return [];
    const stack = [];
    let open = 0;
    let i = 0;
    while (i < delimiters.length) {
      const d = delimiters[i];
      if (d.marker !== marker) {
        i++;
        continue;
      }
      // Group consecutive delimiter entries belonging to the same scanned run so a run
      // that is both open and close cannot cancel itself.
      let runLen = 1;
      while (
        i + runLen < delimiters.length &&
        delimiters[i + runLen].marker === marker &&
        delimiters[i + runLen].token === delimiters[i + runLen - 1].token + 1
      ) {
        runLen++;
      }
      const firstToken = d.token;
      const lastToken = delimiters[i + runLen - 1].token;
      if (d.close && open > 0) {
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
        if (d.open && remaining > 0) {
          open += remaining;
          stack.push({ count: remaining, firstToken: firstToken, lastToken: lastToken });
        }
      } else if (d.open) {
        open += runLen;
        stack.push({ count: runLen, firstToken: firstToken, lastToken: lastToken });
      }
      i += runLen;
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

  function installCjkEmphasisRules(md) {
    if (!md || !md.inline || !md.inline.State || !md.inline.State.prototype) return;
    const proto = md.inline.State.prototype;
    if (proto.__sykiCjkEmphasisRules) return;
    proto.__sykiCjkEmphasisRules = true;

    const origScanDelims = proto.scanDelims;
    const isSpace = md.utils && typeof md.utils.isWhiteSpace === 'function'
      ? md.utils.isWhiteSpace
      : function (c) { return c === 0x20 || c === 0x09 || c === 0x3000; };
    const isSpaceOrNewline = function (c) {
      return isSpace(c) || c === 0x0A || c === 0x0D;
    };
    const isAsciiPunct = md.utils && typeof md.utils.isMdAsciiPunct === 'function'
      ? md.utils.isMdAsciiPunct
      : function () { return false; };
    const isUnicodePunct = md.utils && typeof md.utils.isPunctChar === 'function'
      ? md.utils.isPunctChar
      : function () { return false; };
    const isPunct = function (code) {
      return isAsciiPunct(code) || isUnicodePunct(String.fromCodePoint(code));
    };

    function hasCjkAcrossPunctBefore(src, pos) {
      let p = pos;
      while (p > 0) {
        const cp = codePointBefore(src, p);
        if (cp.size === 0) break;
        if (isCjkNonSpaceCode(cp.code)) return true;
        if (isSpaceOrNewline(cp.code) || !isPunct(cp.code)) return false;
        p -= cp.size;
      }
      return false;
    }

    function hasCjkAcrossPunctAfter(src, pos, posMax) {
      let p = pos;
      while (p < posMax) {
        const cp = codePointAt(src, p, posMax);
        if (cp.size === 0) break;
        if (isCjkNonSpaceCode(cp.code)) return true;
        if (isSpaceOrNewline(cp.code) || !isPunct(cp.code)) return false;
        p += cp.size;
      }
      return false;
    }

    function openerRunTouchesCjk(tokens, pending, firstToken, lastToken) {
      if (tokens) {
        let idx = firstToken - 1;
        while (idx >= 0) {
          const tok = tokens[idx];
          if (!tok || (tok.type !== 'text' && tok.type !== 'text_special')) break;
          const content = tok.content || '';
          let p = content.length;
          let stopped = false;
          while (p > 0) {
            const cp = codePointBefore(content, p);
            if (cp.size === 0) break;
            if (isCjkNonSpaceCode(cp.code)) return true;
            if (isSpaceOrNewline(cp.code) || !isPunct(cp.code)) {
              stopped = true;
              break;
            }
            p -= cp.size;
          }
          if (stopped) break;
          idx--;
        }

        let nextIdx = lastToken + 1;
        let stoppedAfter = false;
        while (nextIdx < tokens.length) {
          const tok = tokens[nextIdx];
          if (!tok || (tok.type !== 'text' && tok.type !== 'text_special')) {
            stoppedAfter = true;
            break;
          }
          const content = tok.content || '';
          let p = 0;
          while (p < content.length) {
            const cp = codePointAt(content, p, content.length);
            if (cp.size === 0) break;
            if (isCjkNonSpaceCode(cp.code)) return true;
            if (isSpaceOrNewline(cp.code) || !isPunct(cp.code)) {
              stoppedAfter = true;
              break;
            }
            p += cp.size;
          }
          if (stoppedAfter) break;
          nextIdx++;
        }
        if (!stoppedAfter && pending) {
          if (hasCjkAcrossPunctAfter(pending, 0, pending.length)) {
            return true;
          }
        }
      }
      return false;
    }

    function hasCjkOpenerRun(runs, tokens, pending) {
      for (let i = runs.length - 1; i >= 0; i--) {
        if (openerRunTouchesCjk(tokens, pending, runs[i].firstToken, runs[i].lastToken)) {
          return true;
        }
      }
      return false;
    }

    function skipCodeSpan(src, pos, posMax) {
      let tickEnd = pos;
      while (tickEnd < posMax && src.charCodeAt(tickEnd) === 0x60) {
        tickEnd++;
      }
      const tickLen = tickEnd - pos;
      let scan = tickEnd;
      let closedAt = -1;
      while (scan < posMax) {
        if (src.charCodeAt(scan) === 0x60) {
          let closeEnd = scan;
          while (closeEnd < posMax && src.charCodeAt(closeEnd) === 0x60) {
            closeEnd++;
          }
          if (closeEnd - scan === tickLen) {
            closedAt = closeEnd;
            break;
          }
          scan = closeEnd;
        } else {
          scan++;
        }
      }
      return closedAt !== -1 ? closedAt : tickEnd;
    }

    function skipInlineMath(src, pos, posMax) {
      // Inline display math: $$...$$
      if (pos + 1 < posMax && src.charCodeAt(pos + 1) === 0x24) {
        let search = pos + 2;
        while (search < posMax - 1) {
          const idx = src.indexOf('$$', search);
          if (idx === -1 || idx >= posMax - 1) return pos + 1;
          if (!isEscaped(src, idx)) {
            if (src.slice(pos + 2, idx).trim() === '') return pos + 1;
            return idx + 2;
          }
          search = idx + 2;
        }
        return pos + 1;
      }

      // Single-dollar inline math: $...$
      if (pos + 1 >= posMax) return pos + 1;
      const firstCode = src.charCodeAt(pos + 1);
      if (firstCode === 0x24 || isWhitespaceChar(firstCode)) return pos + 1;

      let closePos = -1;
      for (let i = pos + 1; i < posMax; i++) {
        const c = src.charCodeAt(i);
        if (c === 0x0A) return pos + 1;
        if (c === 0x24 && !isEscaped(src, i)) {
          closePos = i;
          break;
        }
      }
      if (closePos === -1 || closePos === pos + 1) return pos + 1;
      if (isWhitespaceChar(src.charCodeAt(closePos - 1))) return pos + 1;
      if (closePos + 1 < posMax && isAsciiDigit(src.charCodeAt(closePos + 1))) return pos + 1;
      return closePos + 1;
    }

    function skipLinkDestination(src, pos, posMax) {
      let i = pos + 2;
      while (i < posMax) {
        const ws = src.charCodeAt(i);
        if (ws === 0x20 || ws === 0x09) {
          i++;
        } else {
          break;
        }
      }
      if (i < posMax && src.charCodeAt(i) === 0x3C /* < */) {
        i++;
        let closedAngle = false;
        while (i < posMax) {
          const c = src.charCodeAt(i);
          if (c === 0x0A || c === 0x0D || c === 0x3C) return pos + 1;
          if (c === 0x5C && i + 1 < posMax) {
            const nextC = src.charCodeAt(i + 1);
            if (nextC === 0x0A || nextC === 0x0D) return pos + 1;
            i += 2;
            continue;
          }
          if (c === 0x3E /* > */) {
            i++;
            closedAngle = true;
            break;
          }
          i++;
        }
        if (!closedAngle) return pos + 1;
      }

      let depth = 1;
      while (i < posMax) {
        const c = src.charCodeAt(i);
        if (c === 0x0A || c === 0x0D) return pos + 1;
        if (c === 0x5C && i + 1 < posMax) {
          const nextC = src.charCodeAt(i + 1);
          if (nextC === 0x0A || nextC === 0x0D) return pos + 1;
          i += 2;
          continue;
        }
        if (c === 0x28 /* ( */) {
          depth++;
          i++;
          continue;
        }
        if (c === 0x29 /* ) */) {
          depth--;
          i++;
          if (depth === 0) return i;
          continue;
        }
        i++;
      }
      return pos + 1;
    }

    function hasLaterClosingCandidate(src, fromPos, posMax, marker, minLen) {
      let pos = fromPos;
      while (pos < posMax) {
        const ch = src.charCodeAt(pos);
        if (ch === 0x5C && pos + 1 < posMax) {
          pos += 1 + codePointAt(src, pos + 1, posMax).size;
          continue;
        }
        if (ch === 0x60) {
          pos = skipCodeSpan(src, pos, posMax);
          continue;
        }
        if (ch === 0x24) {
          pos = skipInlineMath(src, pos, posMax);
          continue;
        }
        if (ch === 0x5D && pos + 1 < posMax && src.charCodeAt(pos + 1) === 0x28) {
          pos = skipLinkDestination(src, pos, posMax);
          continue;
        }
        if (ch === marker) {
          let runEnd = pos;
          while (runEnd < posMax && src.charCodeAt(runEnd) === marker) {
            runEnd++;
          }
          const runLen = runEnd - pos;
          if (runLen >= minLen && pos > fromPos) {
            const prevCode = codePointBefore(src, pos).code;
            const prevIsSpace = isSpaceOrNewline(prevCode);
            const nextCode = runEnd < posMax ? codePointAt(src, runEnd, posMax).code : 0x20;
            const underscoreMidWord = marker === 0x5F && isAsciiWordCode(nextCode);
            if (!prevIsSpace && !isOpeningPunct(prevCode) && !underscoreMidWord) {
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

    function hasPairedCjkClosingCandidate(src, fromPos, posMax, marker, minLen) {
      let pos = fromPos;
      let innerOpen = 0;
      while (pos < posMax) {
        const ch = src.charCodeAt(pos);
        if (ch === 0x5C && pos + 1 < posMax) {
          pos += 1 + codePointAt(src, pos + 1, posMax).size;
          continue;
        }
        if (ch === 0x60) {
          pos = skipCodeSpan(src, pos, posMax);
          continue;
        }
        if (ch === 0x24) {
          pos = skipInlineMath(src, pos, posMax);
          continue;
        }
        if (ch === 0x5D && pos + 1 < posMax && src.charCodeAt(pos + 1) === 0x28) {
          pos = skipLinkDestination(src, pos, posMax);
          continue;
        }
        if (ch === marker) {
          let runEnd = pos;
          while (runEnd < posMax && src.charCodeAt(runEnd) === marker) {
            runEnd++;
          }
          const runLen = runEnd - pos;
          const lengthMatches = marker === 0x7E ? runLen === minLen : runLen >= minLen;
          const prevCode = pos > 0 ? codePointBefore(src, pos).code : 0x20;
          const prevIsSpace = isSpaceOrNewline(prevCode);
          const nextCode = runEnd < posMax ? codePointAt(src, runEnd, posMax).code : 0x20;
          const nextIsSpace = isSpaceOrNewline(nextCode);
          const underscoreMidWord =
            marker === 0x5F && (isAsciiWordCode(prevCode) || isAsciiWordCode(nextCode));
          const canCloseHere =
            pos > fromPos && !prevIsSpace && !isOpeningPunct(prevCode) && !underscoreMidWord;
          const canOpenHere = !nextIsSpace && !isClosingPunct(nextCode) && !underscoreMidWord;
          const affectsInner = marker === 0x7E ? runLen === minLen : true;

          if (canCloseHere && lengthMatches) {
            if (
              hasCjkAcrossPunctBefore(src, pos) ||
              hasCjkAcrossPunctAfter(src, runEnd, posMax)
            ) {
              return true;
            }
          }

          if (canCloseHere && innerOpen > 0 && affectsInner) {
            const used = Math.min(runLen, innerOpen);
            innerOpen -= used;
            const remaining = runLen - used;
            if (remaining === 0) {
              pos = runEnd;
              continue;
            }
            const remMatches = marker === 0x7E ? remaining === minLen : remaining >= minLen;
            if (remMatches) {
              return false;
            }
            if (canOpenHere) {
              innerOpen += remaining;
            }
            pos = runEnd;
            continue;
          }

          if (canCloseHere && lengthMatches) {
            return false;
          }

          if (canOpenHere && !canCloseHere && affectsInner) {
            innerOpen += runLen;
          }
          pos = runEnd;
          continue;
        }
        pos++;
      }
      return false;
    }

    proto.scanDelims = function (start, canSplitWord) {
      const res = origScanDelims.call(this, start, canSplitWord);
      if (!res || res.length <= 0) return res;

      const marker = this.src.charCodeAt(start);
      const isUnderscore = marker === 0x5F;
      if (marker === 0x2A || marker === 0x7E) {
        if (!canSplitWord) return res;
      } else if (!isUnderscore) {
        return res;
      }

      const lastChar = start > 0 ? codePointBefore(this.src, start).code : 0x20;
      const nextPos = start + res.length;
      const nextChar = nextPos < this.posMax ? codePointAt(this.src, nextPos, this.posMax).code : 0x20;

      // For `_`, never relax when either adjacent character is an ASCII word character
      // so snake_case identifiers like `foo_bar_baz` and `日本語_foo_bar_日本語` stay untouched.
      if (isUnderscore && (isAsciiWordCode(lastChar) || isAsciiWordCode(nextChar))) {
        return res;
      }

      const lastIsSpace = isSpaceOrNewline(lastChar);
      const nextIsSpace = isSpaceOrNewline(nextChar);

      const origCanOpen = res.can_open;
      const origCanClose = res.can_close;

      const directOrPunctCjk =
        hasCjkAcrossPunctBefore(this.src, start) ||
        hasCjkAcrossPunctAfter(this.src, nextPos, this.posMax);

      let openTouchesCjk = directOrPunctCjk;
      let closeTouchesCjk = directOrPunctCjk;

      if (!openTouchesCjk && !origCanOpen && !nextIsSpace && isPunct(nextChar) && !isClosingPunct(nextChar)) {
        openTouchesCjk = hasPairedCjkClosingCandidate(this.src, nextPos, this.posMax, marker, res.length);
      }

      let unmatchedRuns = null;
      if (!closeTouchesCjk && !origCanClose && !lastIsSpace && isPunct(lastChar) && !isOpeningPunct(lastChar)) {
        unmatchedRuns = getUnmatchedOpenerRuns(this.delimiters, marker);
        closeTouchesCjk = hasCjkOpenerRun(unmatchedRuns, this.tokens, this.pending);
      }

      if (!openTouchesCjk && !closeTouchesCjk) return res;

      if (!unmatchedRuns) {
        unmatchedRuns = getUnmatchedOpenerRuns(this.delimiters, marker);
      }
      const unmatchedOpen = countOpenerRuns(unmatchedRuns);

      if (!origCanOpen && !nextIsSpace && !isClosingPunct(nextChar) && openTouchesCjk) {
        res.can_open = true;
        // When opening on CJK punctuation (e.g. `あ**「テスト」*い`) with no unmatched opener,
        // clear `can_close` so CommonMark's multiple-of-3 rule does not block asymmetric runs.
        if (unmatchedOpen === 0) {
          res.can_close = false;
        }
      }
      if (!origCanClose && !lastIsSpace && !isOpeningPunct(lastChar) && closeTouchesCjk) {
        if (origCanOpen || unmatchedOpen > 0 || (this.delimiters && this.delimiters.length > 0)) {
          res.can_close = true;
          // If `can_open` came from closing punctuation before the delimiter (e.g. `」*い`),
          // clear it when closing an active opener so asymmetric runs like `あ**「テスト」*い`
          // pair cleanly, while keeping `「テスト」**強調**` (where unmatchedOpen === 0) and inner
          // openers after terminal punctuation like `。` working as openers.
          if (
            origCanOpen &&
            unmatchedOpen > 0 &&
            isClosingPunct(lastChar) &&
            !hasLaterClosingCandidate(this.src, nextPos, this.posMax, marker, res.length)
          ) {
            res.can_open = false;
          }
        }
      }
      return res;
    };
  }

  const api = {
    installMathRules: installMathRules,
    installFootnoteRules: installFootnoteRules,
    renderFootnoteSectionHtml: renderFootnoteSectionHtml,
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
