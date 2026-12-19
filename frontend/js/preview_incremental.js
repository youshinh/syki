// Incremental Markdown section rendering and string-stage VS Code path linkification.
//
// Splits preprocessed Markdown into stable top-level sections outside fenced code blocks
// and block math delimiters, caches rendered section HTML per content signature, patches
// only changed section DOM elements, and linkifies VS Code file paths (file.ext:line) on
// the HTML string before DOM insertion (zero post-mount el.innerHTML reads or DOM walks).
(function (global) {
  'use strict';

  const MAX_CACHE_ENTRIES = 2000;
  const DEFAULT_INITIAL_MIN_SECTIONS = 12;
  const DEFAULT_INITIAL_MAX_SECTIONS = 20;
  const DEFAULT_INITIAL_BUDGET_MS = 8;
  const DEFAULT_CHUNK_BUDGET_MS = 8;

  function nowMs() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
      ? performance.now()
      : Date.now();
  }

  function getDefaultScheduleFrame() {
    if (typeof global !== 'undefined' && typeof global.requestAnimationFrame === 'function') {
      return function (cb) { return global.requestAnimationFrame(cb); };
    }
    if (typeof requestAnimationFrame === 'function') {
      return function (cb) { return requestAnimationFrame(cb); };
    }
    return null;
  }

  function getDefaultCancelFrame() {
    if (typeof global !== 'undefined' && typeof global.cancelAnimationFrame === 'function') {
      return function (id) { return global.cancelAnimationFrame(id); };
    }
    if (typeof cancelAnimationFrame === 'function') {
      return function (id) { return cancelAnimationFrame(id); };
    }
    return null;
  }

  // Match preview_markdown.js VSCODE_PATH_REGEX exactly.
  const VSCODE_PATH_REGEX = /(?:^|[\s\(\[\'"])((?:[a-zA-Z]:[\\\/]|\/|\.\/|\.\.\/)?(?:[\w\.\-\_\\\/]+?\.[a-zA-Z][a-zA-Z0-9]*)):(\d+)(?::(\d+))?/g;

  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
  ]);

  const SKIP_TAGS = new Set(['a', 'svg', 'math', 'script', 'style']);

  const _platform = (global && global.SykiPlatform) || (typeof require === 'function' && typeof module !== 'undefined' && module.exports ? require('./platform.js') : null);

  function escapeHtml(str) {
    return _platform && typeof _platform.escapeHtml === 'function' ? _platform.escapeHtml(str) : String(str || '');
  }

  function decodeBasicEntities(str) {
    if (str.indexOf('&') === -1) return str;
    return str
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x27;/gi, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  // ---- 1. String-stage VS Code Path Linkification ------------------------------------------

  function hasClassToken(attrStr, token) {
    if (!attrStr) return false;
    const m = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrStr);
    if (!m) return false;
    const cls = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]);
    if (!cls) return false;
    const parts = cls.split(/\s+/);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === token) return true;
    }
    return false;
  }

  function linkifyTextSegment(rawHtmlText, normalizedBase) {
    if (!rawHtmlText || rawHtmlText.indexOf(':') === -1) return rawHtmlText;

    const decoded = decodeBasicEntities(rawHtmlText);
    VSCODE_PATH_REGEX.lastIndex = 0;
    let match = VSCODE_PATH_REGEX.exec(decoded);
    if (!match) return rawHtmlText;

    let out = '';
    let lastIndex = 0;
    let changed = false;

    while (match !== null) {
      const fullMatch = match[0];
      const filePath = match[1];
      const line = match[2];
      const cleanPath = filePath.trim();
      if (!cleanPath.startsWith('http:') && !cleanPath.startsWith('https:')) {
        const resolved = _platform.resolveVscodeFileLink(cleanPath, line, normalizedBase);
        const absPath = resolved.absPath;
        const vscodeUri = resolved.vscodeUri;
        const prefixLen = fullMatch.indexOf(filePath);
        const beforeText = decoded.slice(lastIndex, match.index + prefixLen);
        if (beforeText) {
          out += escapeHtml(beforeText);
        }

        const title = 'Open in VS Code (' + absPath + ':' + line + ')';
        const label = filePath + ':' + line;
        out += '<a href="' + escapeHtml(vscodeUri) + '" class="vscode-jump-link" title="' + escapeHtml(title) + '">' + escapeHtml(label) + '</a>';

        lastIndex = match.index + fullMatch.length;
        changed = true;
      }
      match = VSCODE_PATH_REGEX.exec(decoded);
    }

    if (!changed) return rawHtmlText;
    if (lastIndex < decoded.length) {
      out += escapeHtml(decoded.slice(lastIndex));
    }
    return out;
  }

  // Linkify VS Code file paths (file.ext:line) directly on an HTML string before DOM insertion.
  // Only transforms text runs inside p, li, td, blockquote, or pre > code, while skipping
  // tags/attributes and ancestors matching a, .katex, svg, math, script, style, code.language-mermaid.
  function linkifyVsCodePathsHtml(html, baseDir) {
    const src = String(html || '');
    if (!src || src.indexOf(':') === -1) return src;

    const normalizedBase = baseDir ? String(baseDir).replace(/\\/g, '/') : '';
    const len = src.length;
    let pos = 0;
    let out = '';

    // Stack of open elements: { tag, isSkip }
    const stack = [];
    let pDepth = 0;
    let liDepth = 0;
    let tdDepth = 0;
    let bqDepth = 0;
    let preDepth = 0;
    let codeDepth = 0;
    let skipDepth = 0;

    function pushTag(tag, isSkip) {
      stack.push({ tag: tag, isSkip: isSkip });
      if (tag === 'p') pDepth++;
      else if (tag === 'li') liDepth++;
      else if (tag === 'td') tdDepth++;
      else if (tag === 'blockquote') bqDepth++;
      else if (tag === 'pre') preDepth++;
      else if (tag === 'code') codeDepth++;
      if (isSkip) skipDepth++;
    }

    function popToTag(tag) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) {
          while (stack.length > i) {
            const top = stack.pop();
            if (top.tag === 'p') pDepth--;
            else if (top.tag === 'li') liDepth--;
            else if (top.tag === 'td') tdDepth--;
            else if (top.tag === 'blockquote') bqDepth--;
            else if (top.tag === 'pre') preDepth--;
            else if (top.tag === 'code') codeDepth--;
            if (top.isSkip) skipDepth--;
          }
          return;
        }
      }
    }

    while (pos < len) {
      const lt = src.indexOf('<', pos);
      if (lt === -1) {
        const textChunk = src.slice(pos);
        const eligible = skipDepth === 0 && (pDepth > 0 || liDepth > 0 || tdDepth > 0 || bqDepth > 0 || (preDepth > 0 && codeDepth > 0));
        out += eligible ? linkifyTextSegment(textChunk, normalizedBase) : textChunk;
        break;
      }

      if (lt > pos) {
        const textChunk = src.slice(pos, lt);
        const eligible = skipDepth === 0 && (pDepth > 0 || liDepth > 0 || tdDepth > 0 || bqDepth > 0 || (preDepth > 0 && codeDepth > 0));
        out += eligible ? linkifyTextSegment(textChunk, normalizedBase) : textChunk;
      }

      // HTML comment: emit verbatim
      if (src.startsWith('<!--', lt)) {
        const endComment = src.indexOf('-->', lt + 4);
        const endPos = endComment === -1 ? len : endComment + 3;
        out += src.slice(lt, endPos);
        pos = endPos;
        continue;
      }

      // Scan tag end, respecting quoted attribute values
      let gt = lt + 1;
      let quote = 0;
      while (gt < len) {
        const ch = src.charCodeAt(gt);
        if (quote) {
          if (ch === quote) quote = 0;
        } else if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
          quote = ch;
        } else if (ch === 0x3E /* > */) {
          break;
        }
        gt++;
      }

      if (gt >= len) {
        out += src.slice(lt);
        break;
      }

      const rawTag = src.slice(lt, gt + 1);
      out += rawTag;
      pos = gt + 1;

      const inner = rawTag.slice(1, -1).trim();
      if (!inner || inner.charCodeAt(0) === 0x21 /* ! */ || inner.charCodeAt(0) === 0x3F /* ? */) {
        continue;
      }

      if (inner.charCodeAt(0) === 0x2F /* / */) {
        const closeMatch = /^\/\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(inner);
        if (closeMatch) {
          popToTag(closeMatch[1].toLowerCase());
        }
        continue;
      }

      const openMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/.exec(inner);
      if (!openMatch) continue;
      const tagName = openMatch[1].toLowerCase();
      const attrPart = openMatch[2] || '';
      const selfClosing = VOID_TAGS.has(tagName) || /\/\s*$/.test(inner);
      if (selfClosing) continue;

      const isSkip =
        SKIP_TAGS.has(tagName) ||
        hasClassToken(attrPart, 'katex') ||
        (tagName === 'code' && hasClassToken(attrPart, 'language-mermaid'));

      pushTag(tagName, isSkip);
    }

    return out;
  }

  // ---- 2. Markdown Section Splitting & Global Construct Detection --------------------------

  function parseListMarker(line) {
    const ul = /^ {0,3}([-+*])(?:[ \t]+|$)/.exec(line);
    if (ul) return { type: 'ul', marker: ul[1] };
    const ol = /^ {0,3}\d{1,9}([.)])(?:[ \t]+|$)/.exec(line);
    if (ol) return { type: 'ol', marker: ol[1] };
    return null;
  }

  function isAtxHeading(line) {
    return /^#{1,6}(?:[ \t]|$)/.test(line);
  }

  const HEADING_TAG_REGEX = /<h[1-6][\s>]/i;
  const EMPTY_IDS = Object.freeze([]);

  function htmlHasHeading(html) {
    return !!(html && HEADING_TAG_REGEX.test(html));
  }

  // Splits preprocessed Markdown into stable top-level sections outside fenced code blocks
  // and block math ($$...$$) delimiters, while detecting global footnote and reference link definitions.
  function splitMarkdownSections(markdown) {
    const text = String(markdown || '');
    if (!text) {
      return { sections: [], sectionRanges: [], lineCount: 0, hasGlobalDefs: false, globalSignature: '', refDefs: [], footnoteDefs: [] };
    }

    const rawLines = text.split('\n');
    const lineCount = rawLines.length;
    const lines = new Array(lineCount);
    for (let i = 0; i < lineCount; i++) {
      const l = rawLines[i];
      lines[i] = l.endsWith('\r') ? l.slice(0, -1) : l;
    }

    // First pass: track fenced code blocks, block math, and global definitions per line.
    const inFenceOrMath = new Uint8Array(lineCount);
    let openFenceChar = '';
    let openFenceLen = 0;
    let inMathBlock = false;
    const globalDefs = [];
    const refDefs = [];
    const footnoteDefs = [];

    for (let i = 0; i < lineCount; i++) {
      const line = lines[i];

      if (openFenceChar) {
        inFenceOrMath[i] = 1;
        const closeM = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeM && closeM[1][0] === openFenceChar && closeM[1].length >= openFenceLen) {
          openFenceChar = '';
          openFenceLen = 0;
        }
        continue;
      }

      if (inMathBlock) {
        inFenceOrMath[i] = 1;
        const closeIdx = line.indexOf('$$');
        if (closeIdx !== -1 && line.slice(closeIdx + 2).trim() === '') {
          inMathBlock = false;
        }
        continue;
      }

      // Check opening fenced code block (0-3 leading spaces)
      const fenceM = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceM) {
        const marker = fenceM[1];
        const info = fenceM[2];
        if (!(marker[0] === '`' && info.indexOf('`') !== -1)) {
          openFenceChar = marker[0];
          openFenceLen = marker.length;
          inFenceOrMath[i] = 1;
          continue;
        }
      }

      // Check opening block math ($$...$$, 0-3 leading spaces)
      const mathM = /^ {0,3}\$\$(.*)$/.exec(line);
      if (mathM) {
        const rest = mathM[1];
        const closeIdx = rest.indexOf('$$');
        if (closeIdx !== -1 && rest.slice(closeIdx + 2).trim() === '' && rest.slice(0, closeIdx).trim() !== '') {
          // Single-line math block: stays self-contained on this line
          inFenceOrMath[i] = 1;
          continue;
        }
        if (closeIdx === -1) {
          // Verify there is a closing $$ later in the document (matches preview_markdown.js math_block rule)
          let foundClose = false;
          for (let j = i + 1; j < lineCount; j++) {
            const cIdx = lines[j].indexOf('$$');
            if (cIdx !== -1 && lines[j].slice(cIdx + 2).trim() === '') {
              foundClose = true;
              break;
            }
          }
          if (foundClose) {
            inMathBlock = true;
            inFenceOrMath[i] = 1;
            continue;
          }
        }
      }

      // Detect footnote definitions (column 0, matching preview_markdown.js footnote_def)
      if (line.charCodeAt(0) === 0x5B /* [ */ && line.charCodeAt(1) === 0x5E /* ^ */) {
        const fnM = /^\[\^([^\s\]]+)\]:\s*(.*)$/.exec(line);
        if (fnM) {
          globalDefs.push('fn:' + line);
          footnoteDefs.push({ id: fnM[1], body: fnM[2] });
          continue;
        }
      }

      // Detect CommonMark reference link definitions: up to 3 spaces, [label]: dest
      if (/^ {0,3}\[(?!\^)([^\]\n]+)\]:/.test(line)) {
        const refM = /^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(.*)$/.exec(line);
        if (refM && refM[1].trim() !== '') {
          const rest = refM[2];
          if (rest !== '' || (i + 1 < lineCount && lines[i + 1].trim() !== '')) {
            let rawRef = line;
            let nextIdx = i + 1;
            if (rest === '' && nextIdx < lineCount) {
              rawRef += '\n' + lines[nextIdx];
              nextIdx++;
            }
            if (nextIdx < lineCount && /^[ \t]*(?:"[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/.test(lines[nextIdx])) {
              rawRef += '\n' + lines[nextIdx];
            }
            globalDefs.push('ref:' + rawRef);
            refDefs.push(rawRef);
          }
        }
      }
    }

    const hasGlobalDefs = globalDefs.length > 0;
    const globalSignature = hasGlobalDefs ? globalDefs.join('\n') : '';

    // Second pass: split into stable top-level sections outside fences and block math.
    const sections = [];
    const sectionRanges = [];
    let start = 0;
    let sectionStart = -1;
    let sectionEnd = -1;
    let sectionHasContent = false;
    let activeList = null; // { type, marker } when current section contains a top-level list

    let i = 0;
    while (i < lineCount) {
      const line = lines[i];

      if (inFenceOrMath[i]) {
        if (!sectionHasContent) sectionStart = i;
        sectionEnd = i;
        sectionHasContent = true;
        i++;
        continue;
      }

      const trimmed = line.trim();

      if (trimmed === '') {
        // Consume consecutive blank lines outside fences/math
        let j = i + 1;
        while (j < lineCount && !inFenceOrMath[j] && lines[j].trim() === '') {
          j++;
        }

        if (!sectionHasContent) {
          i = j;
          continue;
        }

        if (j >= lineCount) {
          // Trailing blank lines stay with the last section
          i = j;
          break;
        }

        const nextLine = lines[j];
        const nextStartsWithSpace = nextLine.length > 0 && (nextLine.charCodeAt(0) === 0x20 || nextLine.charCodeAt(0) === 0x09);
        const nextList = parseListMarker(nextLine);
        const continuesList = !!(activeList && (
          nextStartsWithSpace ||
          (nextList && nextList.type === activeList.type && nextList.marker === activeList.marker)
        ));
        const indentedContinuation = nextStartsWithSpace && !isAtxHeading(nextLine);

        if (!continuesList && !indentedContinuation) {
          const chunk = lines.slice(start, i).join('\n');
          if (chunk.trim() !== '') {
            sections.push(chunk);
            sectionRanges.push({
              startLine: sectionStart >= 0 ? sectionStart : start,
              endLine: sectionEnd >= 0 ? sectionEnd : Math.max(start, i - 1)
            });
          }
          start = j;
          sectionStart = -1;
          sectionEnd = -1;
          sectionHasContent = false;
          activeList = null;
        }

        i = j;
        continue;
      }

      // Unindented ATX heading starts a new section if the current section already has content
      if (sectionHasContent && isAtxHeading(line)) {
        const chunk = lines.slice(start, i).join('\n');
        if (chunk.trim() !== '') {
          sections.push(chunk);
          sectionRanges.push({
            startLine: sectionStart >= 0 ? sectionStart : start,
            endLine: sectionEnd >= 0 ? sectionEnd : Math.max(start, i - 1)
          });
        }
        start = i;
        sectionStart = i;
        sectionEnd = i;
        sectionHasContent = true;
        activeList = null;
        i++;
        continue;
      }

      if (!sectionHasContent) {
        sectionStart = i;
        activeList = parseListMarker(line);
      } else if (!activeList && !line.startsWith(' ') && !line.startsWith('\t')) {
        const lm = parseListMarker(line);
        if (lm) activeList = lm;
      }

      sectionEnd = i;
      sectionHasContent = true;
      i++;
    }

    if (start < lineCount) {
      const tail = lines.slice(start).join('\n');
      if (tail.trim() !== '') {
        sections.push(tail);
        sectionRanges.push({
          startLine: sectionStart >= 0 ? sectionStart : start,
          endLine: sectionEnd >= 0 ? sectionEnd : Math.max(start, lineCount - 1)
        });
      }
    }

    return {
      sections: sections,
      sectionRanges: sectionRanges,
      lineCount: lineCount,
      hasGlobalDefs: hasGlobalDefs,
      globalSignature: globalSignature,
      refDefs: refDefs,
      footnoteDefs: footnoteDefs
    };
  }

  // ---- 3. Section Diffing ------------------------------------------------------------------

  // Computes common prefix and common suffix lengths between prevKeys and nextKeys.
  function diffSectionKeys(prevKeys, nextKeys) {
    const prevLen = prevKeys.length;
    const nextLen = nextKeys.length;

    let prefix = 0;
    const minLen = Math.min(prevLen, nextLen);
    while (prefix < minLen && prevKeys[prefix] === nextKeys[prefix]) {
      prefix++;
    }

    let suffix = 0;
    while (
      suffix < (prevLen - prefix) &&
      suffix < (nextLen - prefix) &&
      prevKeys[prevLen - 1 - suffix] === nextKeys[nextLen - 1 - suffix]
    ) {
      suffix++;
    }

    return {
      prefix: prefix,
      suffix: suffix,
      prevMidStart: prefix,
      prevMidEnd: prevLen - suffix,
      nextMidStart: prefix,
      nextMidEnd: nextLen - suffix
    };
  }

  // ---- 4. Per-Pane Incremental Renderer ----------------------------------------------------

  const paneStates = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  const fallbackStateList = [];

  function getOrCreatePaneState(container) {
    if (paneStates) {
      let st = paneStates.get(container);
      if (!st) {
        st = createEmptyState();
        paneStates.set(container, st);
      }
      return st;
    }
    for (let i = 0; i < fallbackStateList.length; i++) {
      if (fallbackStateList[i].container === container) return fallbackStateList[i].state;
    }
    const st = createEmptyState();
    fallbackStateList.push({ container: container, state: st });
    return st;
  }

  function getPaneState(container) {
    if (!container) return null;
    if (paneStates) {
      return paneStates.get(container) || null;
    }
    for (let i = 0; i < fallbackStateList.length; i++) {
      if (fallbackStateList[i].container === container) return fallbackStateList[i].state;
    }
    return null;
  }

  function createEmptyState() {
    return {
      mode: 'none', // 'none' | 'incremental' | 'full'
      entries: [],  // Array<{ key: string, el: Element, hasHeading: boolean, footnoteIds: string[] }>
      htmlCache: new Map(),
      baseDir: '',
      noteDir: '',
      globalSignature: '',
      parsedReferences: null,
      footnoteDefs: null,
      footnoteOrder: [],
      footnoteTailEl: null,
      lastFullText: null,
      lastFullFirstChild: null,
      renderGen: 0,
      complete: false,
      pendingMount: null
    };
  }

  function cancelPendingMountState(st, bumpGen) {
    if (!st) return false;
    const hadPending = !!st.pendingMount;
    if (st.pendingMount) {
      const pending = st.pendingMount;
      st.pendingMount = null;
      if (pending.frameId !== null && pending.frameId !== undefined && typeof pending.cancelFrame === 'function') {
        try { pending.cancelFrame(pending.frameId); } catch (_) {}
      }
      pending.frameId = null;
    }
    if (bumpGen) {
      st.renderGen = (st.renderGen || 0) + 1;
    }
    return hadPending;
  }

  function clearPaneStateFields(st) {
    cancelPendingMountState(st, true);
    st.mode = 'none';
    st.entries = [];
    st.globalSignature = '';
    st.parsedReferences = null;
    st.footnoteDefs = null;
    st.footnoteOrder = [];
    st.footnoteTailEl = null;
    st.lastFullText = null;
    st.lastFullFirstChild = null;
    st.complete = false;
  }

  function resetPaneState(container) {
    const st = getPaneState(container);
    if (st) {
      clearPaneStateFields(st);
    }
  }

  function cancelPendingMount(container) {
    const st = getPaneState(container);
    if (!st) return false;
    return cancelPendingMountState(st, true);
  }

  function hasPendingMount(container) {
    const st = getPaneState(container);
    return !!(st && st.pendingMount);
  }

  function isPaneReusable(container) {
    const st = getPaneState(container);
    if (!st) return false;
    return (
      st.mode === 'incremental' &&
      st.complete === true &&
      !st.pendingMount &&
      isIncrementalDomIntact(container, st.entries, st.footnoteTailEl)
    );
  }

  function cacheGet(cache, key) {
    if (!cache.has(key)) return undefined;
    const val = cache.get(key);
    // Refresh LRU order
    cache.delete(key);
    cache.set(key, val);
    return val;
  }

  function cacheSet(cache, key, val) {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, val);
  }

  function isIncrementalDomIntact(container, entries, footnoteTailEl) {
    if (footnoteTailEl && footnoteTailEl.parentNode !== container) {
      return false;
    }
    if (entries.length === 0) {
      // Container should only have 0 children or a single .preview-large-notice
      const kids = container.childNodes;
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
        if (child === footnoteTailEl) continue;
        if (child.nodeType === 1 && child.className && String(child.className).indexOf('preview-large-notice') !== -1) {
          continue;
        }
        return false;
      }
      return true;
    }
    for (let i = 0; i < entries.length; i++) {
      if (!entries[i].el || entries[i].el.parentNode !== container) {
        return false;
      }
    }
    return true;
  }

  function findNoticeElement(container) {
    if (!container || !container.childNodes) return null;
    for (let i = container.childNodes.length - 1; i >= 0; i--) {
      const child = container.childNodes[i];
      if (child && child.nodeType === 1 && child.className && String(child.className).indexOf('preview-large-notice') !== -1) {
        return child;
      }
    }
    return null;
  }

  function parseReferenceDefs(refDefs, mdInstance) {
    if (!refDefs || refDefs.length === 0 || !mdInstance || typeof mdInstance.parse !== 'function') {
      return null;
    }
    const env = {};
    mdInstance.parse(refDefs.join('\n\n'), env);
    return env.references || null;
  }

  function buildFootnoteDefsMap(footnoteDefs) {
    if (!footnoteDefs || footnoteDefs.length === 0) return null;
    const map = new Map();
    for (let i = 0; i < footnoteDefs.length; i++) {
      map.set(footnoteDefs[i].id, footnoteDefs[i].body);
    }
    return map;
  }

  function dedupeIds(ids) {
    if (!ids || ids.length === 0) return EMPTY_IDS;
    const seen = new Set();
    const out = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  }

  function computeDocumentFootnoteOrder(entries) {
    const seen = new Set();
    const order = [];
    for (let i = 0; i < entries.length; i++) {
      const ids = entries[i].footnoteIds;
      if (!ids || ids.length === 0) continue;
      for (let j = 0; j < ids.length; j++) {
        const id = ids[j];
        if (!seen.has(id)) {
          seen.add(id);
          order.push(id);
        }
      }
    }
    return order;
  }

  function arraysEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function renderFootnoteTailHtml(footnoteOrder, footnoteDefs, mdInstance, baseDir) {
    if (!footnoteOrder || footnoteOrder.length === 0 || !footnoteDefs || footnoteDefs.size === 0) {
      return '';
    }
    const footnotes = [];
    for (let i = 0; i < footnoteOrder.length; i++) {
      const id = footnoteOrder[i];
      if (footnoteDefs.has(id)) {
        footnotes.push({ id: id, body: footnoteDefs.get(id) });
      }
    }
    if (footnotes.length === 0) return '';
    let rawTail = '';
    if (
      mdInstance &&
      mdInstance.renderer &&
      mdInstance.renderer.rules &&
      typeof mdInstance.renderer.rules.footnote_section === 'function'
    ) {
      rawTail = mdInstance.renderer.rules.footnote_section([{ meta: { footnotes: footnotes } }], 0);
    } else {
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
      rawTail = '<section class="footnotes"><hr class="footnotes-sep"><ol class="footnotes-list">' + items + '</ol></section>\n';
    }
    return linkifyVsCodePathsHtml(rawTail, baseDir);
  }

  function updateFootnoteTailElement(container, st, doc, nextOrder, mdInstance, baseDir) {
    const tailHtml = renderFootnoteTailHtml(nextOrder, st.footnoteDefs, mdInstance, baseDir);
    if (!tailHtml) {
      if (st.footnoteTailEl && st.footnoteTailEl.parentNode === container) {
        container.removeChild(st.footnoteTailEl);
      }
      st.footnoteTailEl = null;
      return null;
    }
    if (st.footnoteTailEl && st.footnoteTailEl.parentNode === container) {
      st.footnoteTailEl.innerHTML = tailHtml;
      return st.footnoteTailEl;
    }
    const el = doc.createElement('div');
    el.className = 'md-section md-footnotes-tail';
    el.innerHTML = tailHtml;
    const notice = findNoticeElement(container);
    if (notice && notice.parentNode === container) {
      container.insertBefore(el, notice);
    } else {
      container.appendChild(el);
    }
    st.footnoteTailEl = el;
    return el;
  }

  function renderSectionHtml(sectionText, mdInstance, baseDir, cache, globalCtx) {
    const ctx = globalCtx || null;
    const globalSig = ctx ? (ctx.globalSignature || '') : '';
    const hasFnDefs = !!(ctx && ctx.footnoteDefs && ctx.footnoteDefs.size > 0);
    const hasFnSyntax = hasFnDefs && sectionText.indexOf('[^') !== -1;
    const useSharedFn = !!(hasFnSyntax && ctx && ctx.sharedFnState);

    let cacheKey = null;
    if (!useSharedFn) {
      const fnOrderKey = hasFnSyntax ? (ctx.footnoteOrderKey || '') : '';
      cacheKey = baseDir + '\0' + globalSig + '\0' + (hasFnSyntax ? fnOrderKey + '\0' : '') + sectionText;
      const cached = cacheGet(cache, cacheKey);
      if (cached !== undefined) {
        return { html: cached.html, footnoteIds: cached.footnoteIds, hit: true };
      }
    }

    let rawHtml;
    let footnoteIds = EMPTY_IDS;
    if (ctx && (ctx.parsedReferences || hasFnDefs)) {
      const env = {};
      if (ctx.parsedReferences) {
        env.references = Object.assign({}, ctx.parsedReferences);
      }
      if (hasFnDefs) {
        if (useSharedFn) {
          ctx.sharedFnState.usedIds = [];
          env.__sykiFootnotes = ctx.sharedFnState;
        } else {
          const order = [];
          const indexById = new Map();
          const fnOrder = ctx.footnoteOrder || [];
          for (let i = 0; i < fnOrder.length; i++) {
            const id = fnOrder[i];
            if (ctx.footnoteDefs.has(id)) {
              order.push({ id: id, body: ctx.footnoteDefs.get(id) });
              indexById.set(id, order.length);
            }
          }
          env.__sykiFootnotes = {
            defs: new Map(ctx.footnoteDefs),
            order: order,
            indexById: indexById,
            usedIds: [],
            suppressTail: true
          };
        }
      }
      rawHtml = mdInstance.render(sectionText, env);
      if (env.__sykiFootnotes && env.__sykiFootnotes.usedIds && env.__sykiFootnotes.usedIds.length > 0) {
        footnoteIds = dedupeIds(env.__sykiFootnotes.usedIds);
      }
    } else {
      rawHtml = mdInstance.render(sectionText);
    }

    const linkedHtml = linkifyVsCodePathsHtml(rawHtml, baseDir);
    if (cacheKey !== null) {
      cacheSet(cache, cacheKey, { html: linkedHtml, footnoteIds: footnoteIds });
    }
    return { html: linkedHtml, footnoteIds: footnoteIds, hit: false };
  }

  function applySectionLineAttrs(el, range) {
    if (!el || !range || typeof el.setAttribute !== 'function') return;
    const startStr = String(range.startLine);
    const endStr = String(range.endLine);
    if (typeof el.getAttribute === 'function') {
      if (el.getAttribute('data-source-line') !== startStr) {
        el.setAttribute('data-source-line', startStr);
      }
      if (el.getAttribute('data-source-line-end') !== endStr) {
        el.setAttribute('data-source-line-end', endStr);
      }
    } else {
      el.setAttribute('data-source-line', startStr);
      el.setAttribute('data-source-line-end', endStr);
    }
  }

  function appendFragmentBeforeNotice(container, frag) {
    const notice = findNoticeElement(container);
    if (notice && notice.parentNode === container) {
      container.insertBefore(frag, notice);
    } else {
      container.appendChild(frag);
    }
  }

  function mountSectionBatch(container, st, doc, job, minCount, maxEnd, budgetMs, isInitial) {
    const nextSections = job.nextSections;
    const nextRanges = job.nextRanges;
    const nextKeys = job.nextKeys;
    const total = nextSections.length;
    const hardEnd = Math.min(total, maxEnd);
    const frag = doc.createDocumentFragment();
    const dirtyElements = [];
    let renderedSections = 0;
    let headingsChanged = false;
    let mountedInBatch = 0;
    const startMs = budgetMs > 0 ? nowMs() : 0;

    let i = job.nextIndex;
    while (i < hardEnd) {
      const res = renderSectionHtml(nextSections[i], job.mdInstance, job.baseDir, st.htmlCache, job.globalCtx);
      if (!res.hit) renderedSections++;
      const hasHeading = htmlHasHeading(res.html);
      if (hasHeading) headingsChanged = true;
      const el = doc.createElement('div');
      el.className = 'md-section';
      applySectionLineAttrs(el, nextRanges ? nextRanges[i] : null);
      el.innerHTML = res.html;
      frag.appendChild(el);
      st.entries.push({ key: nextKeys[i], el: el, hasHeading: hasHeading, footnoteIds: res.footnoteIds });
      dirtyElements.push(el);
      i++;
      mountedInBatch++;
      if (budgetMs > 0 && mountedInBatch >= minCount && i < hardEnd && (nowMs() - startMs) >= budgetMs) {
        break;
      }
    }
    job.nextIndex = i;

    const done = i >= total;
    if (done) {
      const nextFootnoteOrder = job.sharedFnState
        ? job.sharedFnState.order.map(function (fn) { return fn.id; })
        : [];
      let nextFootnoteTailEl = null;
      if (nextFootnoteOrder.length > 0) {
        const tailHtml = renderFootnoteTailHtml(nextFootnoteOrder, job.footnoteDefs, job.mdInstance, job.baseDir);
        if (tailHtml) {
          nextFootnoteTailEl = doc.createElement('div');
          nextFootnoteTailEl.className = 'md-section md-footnotes-tail';
          nextFootnoteTailEl.innerHTML = tailHtml;
          frag.appendChild(nextFootnoteTailEl);
          dirtyElements.push(nextFootnoteTailEl);
        }
      }
      st.footnoteOrder = nextFootnoteOrder;
      st.footnoteTailEl = nextFootnoteTailEl;
      st.complete = true;
    }

    if (isInitial) {
      container.innerHTML = '';
      container.appendChild(frag);
    } else if (dirtyElements.length > 0) {
      appendFragmentBeforeNotice(container, frag);
    }

    return {
      dirtyElements: dirtyElements,
      renderedSections: renderedSections,
      headingsChanged: headingsChanged,
      done: done,
      mountedSections: st.entries.length,
      totalSections: total
    };
  }

  function scheduleNextMountChunk(container, st, doc, job) {
    job.frameId = job.scheduleFrame(function () {
      job.frameId = null;
      if (st.pendingMount !== job || st.renderGen !== job.gen) {
        return;
      }
      const batch = mountSectionBatch(container, st, doc, job, 1, job.nextSections.length, job.chunkBudgetMs, false);
      if (batch.done) {
        st.pendingMount = null;
      }
      if (typeof job.onBatch === 'function') {
        job.onBatch({
          dirtyElements: batch.dirtyElements,
          headingsChanged: batch.headingsChanged,
          done: batch.done,
          gen: job.gen,
          mountedSections: batch.mountedSections,
          totalSections: batch.totalSections
        });
      }
      if (!batch.done && st.pendingMount === job && st.renderGen === job.gen) {
        scheduleNextMountChunk(container, st, doc, job);
      }
    });
  }

  function flushPendingMount(container) {
    const st = getPaneState(container);
    if (!st || !st.pendingMount) {
      return { flushed: false, dirtyElements: [], headingsChanged: false, mountedSections: st ? st.entries.length : 0, totalSections: st ? st.entries.length : 0 };
    }
    const job = st.pendingMount;
    st.pendingMount = null;
    if (job.frameId !== null && job.frameId !== undefined && typeof job.cancelFrame === 'function') {
      try { job.cancelFrame(job.frameId); } catch (_) {}
    }
    job.frameId = null;
    const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const batch = mountSectionBatch(container, st, doc, job, job.nextSections.length, job.nextSections.length, 0, false);
    if (typeof job.onBatch === 'function') {
      job.onBatch({
        dirtyElements: batch.dirtyElements,
        headingsChanged: batch.headingsChanged,
        done: true,
        gen: job.gen,
        mountedSections: batch.mountedSections,
        totalSections: batch.totalSections
      });
    }
    return {
      flushed: true,
      dirtyElements: batch.dirtyElements,
      headingsChanged: batch.headingsChanged,
      mountedSections: batch.mountedSections,
      totalSections: batch.totalSections
    };
  }

  // Renders rawText into container using incremental section patching. Keeps incremental
  // patching active when global constructs (footnotes / reference links) are present and
  // globalSignature is unchanged, rebuilding sections cleanly when globalSignature changes.
  // On full rebuilds, mounts an initial viewport-first batch synchronously and schedules
  // remaining sections in time-budgeted animation-frame chunks when chunked mode is active.
  function renderPane(container, rawText, options) {
    const opts = options || {};
    const mdInstance = opts.mdInstance;
    const baseDir = opts.baseDir || '';
    const noteDir = opts.noteDir || '';
    const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const st = getOrCreatePaneState(container);
    const hadPending = cancelPendingMountState(st, true);
    const gen = st.renderGen;

    const split = splitMarkdownSections(rawText);
    const nextSections = split.sections;
    const nextRanges = split.sectionRanges;
    const sectionKeyPrefix = baseDir + '\0' + split.globalSignature + '\0';
    const nextKeys = nextSections.map(function (s) { return sectionKeyPrefix + s; });

    // If baseDir, noteDir, or globalSignature changed, or pane was not in incremental mode,
    // or a previous chunked mount was incomplete, or external code mutated DOM, rebuild sections cleanly.
    const canPatch =
      !hadPending &&
      st.complete === true &&
      st.mode === 'incremental' &&
      st.baseDir === baseDir &&
      st.noteDir === noteDir &&
      st.globalSignature === split.globalSignature &&
      isIncrementalDomIntact(container, st.entries, st.footnoteTailEl);

    if (!canPatch) {
      const prevHadHeading = st.entries.some(function (e) { return !!e.hasHeading; });
      const parsedReferences = split.hasGlobalDefs ? parseReferenceDefs(split.refDefs, mdInstance) : null;
      const footnoteDefs = split.hasGlobalDefs ? buildFootnoteDefsMap(split.footnoteDefs) : null;
      const sharedFnState = (footnoteDefs && footnoteDefs.size > 0)
        ? {
          defs: new Map(footnoteDefs),
          order: [],
          indexById: new Map(),
          usedIds: [],
          suppressTail: true
        }
        : null;

      const globalCtx = split.hasGlobalDefs
        ? {
          globalSignature: split.globalSignature,
          parsedReferences: parsedReferences,
          footnoteDefs: footnoteDefs,
          footnoteOrder: [],
          footnoteOrderKey: '',
          sharedFnState: sharedFnState
        }
        : null;

      st.mode = 'incremental';
      st.entries = [];
      st.baseDir = baseDir;
      st.noteDir = noteDir;
      st.globalSignature = split.globalSignature;
      st.parsedReferences = parsedReferences;
      st.footnoteDefs = footnoteDefs;
      st.footnoteOrder = [];
      st.footnoteTailEl = null;
      st.lastFullText = null;
      st.lastFullFirstChild = null;
      st.complete = false;

      const scheduleFrame = typeof opts.scheduleFrame === 'function' ? opts.scheduleFrame : getDefaultScheduleFrame();
      const cancelFrame = typeof opts.cancelFrame === 'function' ? opts.cancelFrame : getDefaultCancelFrame();
      const useChunked = opts.sync !== true && opts.chunked !== false && typeof scheduleFrame === 'function';
      const initialMin = opts.initialMinSections > 0 ? opts.initialMinSections : DEFAULT_INITIAL_MIN_SECTIONS;
      const initialMax = opts.initialMaxSections > 0 ? opts.initialMaxSections : DEFAULT_INITIAL_MAX_SECTIONS;
      const initialBudgetMs = opts.initialBudgetMs > 0 ? opts.initialBudgetMs : DEFAULT_INITIAL_BUDGET_MS;
      const chunkBudgetMs = opts.chunkBudgetMs > 0 ? opts.chunkBudgetMs : DEFAULT_CHUNK_BUDGET_MS;

      const job = {
        gen: gen,
        frameId: null,
        nextIndex: 0,
        nextSections: nextSections,
        nextRanges: nextRanges,
        nextKeys: nextKeys,
        mdInstance: mdInstance,
        baseDir: baseDir,
        globalCtx: globalCtx,
        sharedFnState: sharedFnState,
        footnoteDefs: footnoteDefs,
        onBatch: typeof opts.onBatch === 'function' ? opts.onBatch : null,
        scheduleFrame: scheduleFrame,
        cancelFrame: cancelFrame,
        chunkBudgetMs: chunkBudgetMs
      };

      const shouldSplitInitial = useChunked && nextSections.length > initialMin;
      const batch = shouldSplitInitial
        ? mountSectionBatch(container, st, doc, job, initialMin, Math.min(nextSections.length, initialMax), initialBudgetMs, true)
        : mountSectionBatch(container, st, doc, job, nextSections.length, nextSections.length, 0, true);

      const headingsChanged = prevHadHeading || batch.headingsChanged;
      const pending = !batch.done;
      if (pending) {
        st.pendingMount = job;
        scheduleNextMountChunk(container, st, doc, job);
      }

      return {
        mode: 'incremental',
        dirtyElements: batch.dirtyElements,
        totalSections: nextSections.length,
        mountedSections: batch.mountedSections,
        renderedSections: batch.renderedSections,
        reusedSections: batch.mountedSections - batch.renderedSections,
        fullFallback: false,
        headingsChanged: headingsChanged,
        pending: pending,
        isRebuild: true,
        gen: gen
      };
    }

    // Incremental diff against existing section entries
    const prevEntries = st.entries;
    const prevKeys = prevEntries.map(function (e) { return e.key; });
    const diff = diffSectionKeys(prevKeys, nextKeys);

    const prevMidLen = diff.prevMidEnd - diff.prevMidStart;
    const nextMidLen = diff.nextMidEnd - diff.nextMidStart;

    if (prevMidLen === 0 && nextMidLen === 0) {
      for (let i = 0; i < prevEntries.length; i++) {
        applySectionLineAttrs(prevEntries[i].el, nextRanges[i]);
      }
      return {
        mode: 'incremental',
        dirtyElements: [],
        totalSections: nextSections.length,
        mountedSections: nextSections.length,
        renderedSections: 0,
        reusedSections: nextSections.length,
        fullFallback: false,
        headingsChanged: false,
        pending: false,
        isRebuild: false,
        gen: gen
      };
    }

    const globalCtx = split.hasGlobalDefs
      ? {
        globalSignature: split.globalSignature,
        parsedReferences: st.parsedReferences,
        footnoteDefs: st.footnoteDefs,
        footnoteOrder: st.footnoteOrder,
        footnoteOrderKey: st.footnoteOrder.length > 0 ? st.footnoteOrder.join('\x1f') : '',
        sharedFnState: null
      }
      : null;

    const dirtyElements = [];
    const dirtySet = new Set();
    let renderedSections = 0;
    let headingsChanged = false;
    const updatedMidEntries = new Array(nextMidLen);
    const reuseCount = Math.min(prevMidLen, nextMidLen);

    // 1. Update overlapping middle section elements in place
    for (let k = 0; k < reuseCount; k++) {
      const prevEntry = prevEntries[diff.prevMidStart + k];
      const nextIdx = diff.nextMidStart + k;
      const res = renderSectionHtml(nextSections[nextIdx], mdInstance, baseDir, st.htmlCache, globalCtx);
      if (!res.hit) renderedSections++;
      const hasHeading = htmlHasHeading(res.html);
      if (prevEntry.hasHeading || hasHeading) headingsChanged = true;
      applySectionLineAttrs(prevEntry.el, nextRanges[nextIdx]);
      prevEntry.el.innerHTML = res.html;
      updatedMidEntries[k] = { key: nextKeys[nextIdx], el: prevEntry.el, hasHeading: hasHeading, footnoteIds: res.footnoteIds };
      dirtyElements.push(prevEntry.el);
      dirtySet.add(prevEntry.el);
    }

    // 2. Insert any additional new sections before the suffix anchor (or before footnote tail / .preview-large-notice)
    if (nextMidLen > prevMidLen) {
      const anchor = diff.prevMidEnd < prevEntries.length
        ? prevEntries[diff.prevMidEnd].el
        : (st.footnoteTailEl && st.footnoteTailEl.parentNode === container
          ? st.footnoteTailEl
          : findNoticeElement(container));
      const frag = doc.createDocumentFragment();
      for (let k = reuseCount; k < nextMidLen; k++) {
        const nextIdx = diff.nextMidStart + k;
        const res = renderSectionHtml(nextSections[nextIdx], mdInstance, baseDir, st.htmlCache, globalCtx);
        if (!res.hit) renderedSections++;
        const hasHeading = htmlHasHeading(res.html);
        if (hasHeading) headingsChanged = true;
        const el = doc.createElement('div');
        el.className = 'md-section';
        applySectionLineAttrs(el, nextRanges[nextIdx]);
        el.innerHTML = res.html;
        frag.appendChild(el);
        updatedMidEntries[k] = { key: nextKeys[nextIdx], el: el, hasHeading: hasHeading, footnoteIds: res.footnoteIds };
        dirtyElements.push(el);
        dirtySet.add(el);
      }
      if (anchor && anchor.parentNode === container) {
        container.insertBefore(frag, anchor);
      } else {
        container.appendChild(frag);
      }
    }

    // 3. Remove any surplus old sections
    if (prevMidLen > nextMidLen) {
      for (let k = reuseCount; k < prevMidLen; k++) {
        const oldEntry = prevEntries[diff.prevMidStart + k];
        if (oldEntry && oldEntry.hasHeading) headingsChanged = true;
        const oldEl = oldEntry && oldEntry.el;
        if (oldEl && oldEl.parentNode === container) {
          container.removeChild(oldEl);
        }
      }
    }

    const nextEntries = prevEntries
      .slice(0, diff.prefix)
      .concat(updatedMidEntries, prevEntries.slice(diff.prevMidEnd));

    // Refresh source-line anchor attributes on reused prefix/suffix sections without touching innerHTML
    for (let i = 0; i < diff.prefix; i++) {
      applySectionLineAttrs(nextEntries[i].el, nextRanges[i]);
    }
    for (let i = diff.nextMidEnd; i < nextEntries.length; i++) {
      applySectionLineAttrs(nextEntries[i].el, nextRanges[i]);
    }

    let dirtySectionCount = dirtyElements.length;

    // 4. If footnote definitions exist, verify document-wide footnote reference order.
    //    If references were added, removed, or reordered, re-render affected sections and update the tail.
    if (st.footnoteDefs && st.footnoteDefs.size > 0) {
      const nextFootnoteOrder = computeDocumentFootnoteOrder(nextEntries);
      if (!arraysEqual(st.footnoteOrder, nextFootnoteOrder)) {
        const renumberCtx = {
          globalSignature: split.globalSignature,
          parsedReferences: st.parsedReferences,
          footnoteDefs: st.footnoteDefs,
          footnoteOrder: nextFootnoteOrder,
          footnoteOrderKey: nextFootnoteOrder.length > 0 ? nextFootnoteOrder.join('\x1f') : '',
          sharedFnState: null
        };
        for (let i = 0; i < nextEntries.length; i++) {
          const entry = nextEntries[i];
          if (!entry.footnoteIds || entry.footnoteIds.length === 0) continue;
          const res = renderSectionHtml(nextSections[i], mdInstance, baseDir, st.htmlCache, renumberCtx);
          if (!res.hit) renderedSections++;
          const hasHeading = htmlHasHeading(res.html);
          if (entry.hasHeading || hasHeading) headingsChanged = true;
          entry.el.innerHTML = res.html;
          entry.hasHeading = hasHeading;
          entry.footnoteIds = res.footnoteIds;
          if (!dirtySet.has(entry.el)) {
            dirtyElements.push(entry.el);
            dirtySet.add(entry.el);
            dirtySectionCount++;
          }
        }
        const tailEl = updateFootnoteTailElement(container, st, doc, nextFootnoteOrder, mdInstance, baseDir);
        if (tailEl && !dirtySet.has(tailEl)) {
          dirtyElements.push(tailEl);
          dirtySet.add(tailEl);
        }
        st.footnoteOrder = nextFootnoteOrder;
      }
    }

    st.entries = nextEntries;

    return {
      mode: 'incremental',
      dirtyElements: dirtyElements,
      totalSections: nextSections.length,
      mountedSections: nextSections.length,
      renderedSections: renderedSections,
      reusedSections: Math.max(0, nextSections.length - dirtySectionCount),
      fullFallback: false,
      headingsChanged: headingsChanged,
      pending: false,
      isRebuild: false,
      gen: gen
    };
  }

  // ---- 5. Section-Anchor Piecewise-Linear Scroll Interpolation -----------------------------

  // Builds a monotonic array of { editorY, previewY } anchor points from section source lines
  // and their measured preview top offsets (relative to the preview pane's content origin).
  function buildScrollAnchors(sectionOffsets, editorLineHeight, maxEditorScroll, maxPreviewScroll) {
    if (!sectionOffsets || sectionOffsets.length === 0 || !(editorLineHeight > 0) || !(maxEditorScroll > 0) || !(maxPreviewScroll > 0)) {
      return null;
    }
    const anchors = [{ editorY: 0, previewY: 0 }];
    let lastE = 0;
    let lastP = 0;
    for (let i = 0; i < sectionOffsets.length; i++) {
      const item = sectionOffsets[i];
      if (!item || !Number.isFinite(item.startLine) || !Number.isFinite(item.previewY)) continue;
      const e = item.startLine * editorLineHeight;
      const p = item.previewY < 0 ? 0 : item.previewY;
      if (e <= 0 && p <= 0) continue;
      if (e >= maxEditorScroll || p >= maxPreviewScroll) break;
      if (e <= lastE) continue;
      const clampedP = p < lastP ? lastP : p;
      anchors.push({ editorY: e, previewY: clampedP });
      lastE = e;
      lastP = clampedP;
    }
    if (lastE < maxEditorScroll || lastP < maxPreviewScroll) {
      anchors.push({ editorY: maxEditorScroll, previewY: maxPreviewScroll });
    }
    return anchors;
  }

  // Piecewise-linear interpolation along a monotonic anchor table from `fromKey` to `toKey`.
  function interpolateScroll(anchors, value, fromKey, toKey) {
    if (!anchors || anchors.length === 0) return 0;
    const first = anchors[0];
    const last = anchors[anchors.length - 1];
    if (!(value > first[fromKey])) return first[toKey];
    if (value >= last[fromKey]) return last[toKey];

    let lo = 0;
    let hi = anchors.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid][fromKey] <= value) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const a = anchors[lo];
    const b = anchors[hi];
    const span = b[fromKey] - a[fromKey];
    if (!(span > 0)) return a[toKey];
    const t = (value - a[fromKey]) / span;
    return a[toKey] + t * (b[toKey] - a[toKey]);
  }

  const api = {
    splitMarkdownSections: splitMarkdownSections,
    linkifyVsCodePathsHtml: linkifyVsCodePathsHtml,
    diffSectionKeys: diffSectionKeys,
    renderPane: renderPane,
    resetPaneState: resetPaneState,
    cancelPendingMount: cancelPendingMount,
    hasPendingMount: hasPendingMount,
    flushPendingMount: flushPendingMount,
    isPaneReusable: isPaneReusable,
    buildScrollAnchors: buildScrollAnchors,
    interpolateScroll: interpolateScroll
  };

  global.PreviewIncremental = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
