// Incremental Markdown section rendering and string-stage VS Code path linkification.
//
// Splits preprocessed Markdown into stable top-level sections outside fenced code blocks
// and block math delimiters, caches rendered section HTML per content signature, patches
// only changed section DOM elements, and linkifies VS Code file paths (file.ext:line) on
// the HTML string before DOM insertion (zero post-mount el.innerHTML reads or DOM walks).
(function (global) {
  'use strict';

  const MAX_CACHE_ENTRIES = 2000;

  // Match preview_markdown.js VSCODE_PATH_REGEX exactly.
  const VSCODE_PATH_REGEX = /(?:^|[\s\(\[\'"])((?:[a-zA-Z]:[\\\/]|\/|\.\/|\.\.\/)?(?:[\w\.\-\_\\\/]+?\.[a-zA-Z][a-zA-Z0-9]*)):(\d+)(?::(\d+))?/g;

  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr'
  ]);

  const SKIP_TAGS = new Set(['a', 'svg', 'math', 'script', 'style']);

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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
        let absPath = cleanPath;
        const isWindowsAbs = /^[a-zA-Z]:[\\\/]/.test(cleanPath);
        const isUnixAbs = cleanPath.startsWith('/');
        if (!isWindowsAbs && !isUnixAbs && normalizedBase) {
          absPath = normalizedBase + '/' + cleanPath.replace(/\\/g, '/');
        }

        const vscodeUri = 'vscode://file/' + absPath.replace(/\\/g, '/') + ':' + line;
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

  // Splits preprocessed Markdown into stable top-level sections outside fenced code blocks
  // and block math ($$...$$) delimiters, while detecting global footnote and reference link definitions.
  function splitMarkdownSections(markdown) {
    const text = String(markdown || '');
    if (!text) {
      return { sections: [], hasGlobalDefs: false, globalSignature: '' };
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
        if (/^\[\^([^\s\]]+)\]:\s*(.*)$/.test(line)) {
          globalDefs.push('fn:' + line);
          continue;
        }
      }

      // Detect CommonMark reference link definitions: up to 3 spaces, [label]: dest
      if (/^ {0,3}\[(?!\^)([^\]\n]+)\]:/.test(line)) {
        const refM = /^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(.*)$/.exec(line);
        if (refM && refM[1].trim() !== '') {
          const rest = refM[2];
          if (rest !== '' || (i + 1 < lineCount && lines[i + 1].trim() !== '')) {
            globalDefs.push('ref:' + line + (rest === '' && i + 1 < lineCount ? '\n' + lines[i + 1] : ''));
          }
        }
      }
    }

    const hasGlobalDefs = globalDefs.length > 0;
    const globalSignature = hasGlobalDefs ? globalDefs.join('\n') : '';

    // Second pass: split into stable top-level sections outside fences and block math.
    const sections = [];
    let start = 0;
    let sectionHasContent = false;
    let activeList = null; // { type, marker } when current section contains a top-level list

    let i = 0;
    while (i < lineCount) {
      const line = lines[i];

      if (inFenceOrMath[i]) {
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
          }
          start = j;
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
        }
        start = i;
        sectionHasContent = true;
        activeList = null;
        i++;
        continue;
      }

      if (!sectionHasContent) {
        activeList = parseListMarker(line);
      } else if (!activeList && !line.startsWith(' ') && !line.startsWith('\t')) {
        const lm = parseListMarker(line);
        if (lm) activeList = lm;
      }

      sectionHasContent = true;
      i++;
    }

    if (start < lineCount) {
      const tail = lines.slice(start).join('\n');
      if (tail.trim() !== '') {
        sections.push(tail);
      }
    }

    return {
      sections: sections,
      hasGlobalDefs: hasGlobalDefs,
      globalSignature: globalSignature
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

  function createEmptyState() {
    return {
      mode: 'none', // 'none' | 'incremental' | 'full'
      entries: [],  // Array<{ key: string, el: Element }>
      htmlCache: new Map(),
      baseDir: '',
      noteDir: '',
      lastFullText: null,
      lastFullFirstChild: null
    };
  }

  function resetPaneState(container) {
    if (!container) return;
    if (paneStates) {
      const st = paneStates.get(container);
      if (st) {
        st.mode = 'none';
        st.entries = [];
        st.lastFullText = null;
        st.lastFullFirstChild = null;
      }
      return;
    }
    for (let i = 0; i < fallbackStateList.length; i++) {
      if (fallbackStateList[i].container === container) {
        const st = fallbackStateList[i].state;
        st.mode = 'none';
        st.entries = [];
        st.lastFullText = null;
        st.lastFullFirstChild = null;
        return;
      }
    }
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

  function isIncrementalDomIntact(container, entries) {
    if (entries.length === 0) {
      // Container should only have 0 children or a single .preview-large-notice
      const kids = container.childNodes;
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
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

  function renderSectionHtml(sectionText, mdInstance, baseDir, cache) {
    const cacheKey = baseDir + '\0' + sectionText;
    const cached = cacheGet(cache, cacheKey);
    if (cached !== undefined) {
      return { html: cached, hit: true };
    }
    const rawHtml = mdInstance.render(sectionText);
    const linkedHtml = linkifyVsCodePathsHtml(rawHtml, baseDir);
    cacheSet(cache, cacheKey, linkedHtml);
    return { html: linkedHtml, hit: false };
  }

  // Renders rawText into container using incremental section patching when safe, or
  // full-document rendering when global Markdown constructs (footnotes / ref links) are present.
  function renderPane(container, rawText, options) {
    const opts = options || {};
    const mdInstance = opts.mdInstance;
    const baseDir = opts.baseDir || '';
    const noteDir = opts.noteDir || '';
    const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const st = getOrCreatePaneState(container);

    const split = splitMarkdownSections(rawText);

    // Fallback to full-document render when global constructs (footnotes / reference links) exist
    if (split.hasGlobalDefs) {
      if (
        st.mode === 'full' &&
        st.lastFullText === rawText &&
        st.baseDir === baseDir &&
        st.noteDir === noteDir &&
        container.firstChild &&
        container.firstChild === st.lastFullFirstChild
      ) {
        return {
          mode: 'full',
          dirtyElements: [],
          totalSections: 1,
          renderedSections: 0,
          reusedSections: 1,
          fullFallback: true
        };
      }

      const fullHtml = linkifyVsCodePathsHtml(mdInstance.render(rawText), baseDir);
      container.innerHTML = fullHtml;
      st.mode = 'full';
      st.entries = [];
      st.baseDir = baseDir;
      st.noteDir = noteDir;
      st.lastFullText = rawText;
      st.lastFullFirstChild = container.firstChild || null;

      return {
        mode: 'full',
        dirtyElements: [container],
        totalSections: 1,
        renderedSections: 1,
        reusedSections: 0,
        fullFallback: true
      };
    }

    const nextSections = split.sections;
    const nextKeys = nextSections.map(function (s) { return baseDir + '\0' + s; });

    // If baseDir or noteDir changed, or pane was not in incremental mode, or external code mutated DOM, rebuild sections cleanly
    const canPatch =
      st.mode === 'incremental' &&
      st.baseDir === baseDir &&
      st.noteDir === noteDir &&
      isIncrementalDomIntact(container, st.entries);

    if (!canPatch) {
      const frag = doc.createDocumentFragment();
      const newEntries = new Array(nextSections.length);
      const dirtyElements = [];
      let renderedSections = 0;

      for (let i = 0; i < nextSections.length; i++) {
        const res = renderSectionHtml(nextSections[i], mdInstance, baseDir, st.htmlCache);
        if (!res.hit) renderedSections++;
        const el = doc.createElement('div');
        el.className = 'md-section';
        el.innerHTML = res.html;
        frag.appendChild(el);
        newEntries[i] = { key: nextKeys[i], el: el };
        dirtyElements.push(el);
      }

      container.innerHTML = '';
      container.appendChild(frag);
      st.mode = 'incremental';
      st.entries = newEntries;
      st.baseDir = baseDir;
      st.noteDir = noteDir;
      st.lastFullText = null;
      st.lastFullFirstChild = null;

      return {
        mode: 'incremental',
        dirtyElements: dirtyElements,
        totalSections: nextSections.length,
        renderedSections: renderedSections,
        reusedSections: nextSections.length - renderedSections,
        fullFallback: false
      };
    }

    // Incremental diff against existing section entries
    const prevEntries = st.entries;
    const prevKeys = prevEntries.map(function (e) { return e.key; });
    const diff = diffSectionKeys(prevKeys, nextKeys);

    const prevMidLen = diff.prevMidEnd - diff.prevMidStart;
    const nextMidLen = diff.nextMidEnd - diff.nextMidStart;

    if (prevMidLen === 0 && nextMidLen === 0) {
      return {
        mode: 'incremental',
        dirtyElements: [],
        totalSections: nextSections.length,
        renderedSections: 0,
        reusedSections: nextSections.length,
        fullFallback: false
      };
    }

    const dirtyElements = [];
    let renderedSections = 0;
    const updatedMidEntries = new Array(nextMidLen);
    const reuseCount = Math.min(prevMidLen, nextMidLen);

    // 1. Update overlapping middle section elements in place
    for (let k = 0; k < reuseCount; k++) {
      const prevEntry = prevEntries[diff.prevMidStart + k];
      const nextIdx = diff.nextMidStart + k;
      const res = renderSectionHtml(nextSections[nextIdx], mdInstance, baseDir, st.htmlCache);
      if (!res.hit) renderedSections++;
      prevEntry.el.innerHTML = res.html;
      updatedMidEntries[k] = { key: nextKeys[nextIdx], el: prevEntry.el };
      dirtyElements.push(prevEntry.el);
    }

    // 2. Insert any additional new sections before the suffix anchor (or before .preview-large-notice)
    if (nextMidLen > prevMidLen) {
      const anchor = diff.prevMidEnd < prevEntries.length
        ? prevEntries[diff.prevMidEnd].el
        : findNoticeElement(container);
      const frag = doc.createDocumentFragment();
      for (let k = reuseCount; k < nextMidLen; k++) {
        const nextIdx = diff.nextMidStart + k;
        const res = renderSectionHtml(nextSections[nextIdx], mdInstance, baseDir, st.htmlCache);
        if (!res.hit) renderedSections++;
        const el = doc.createElement('div');
        el.className = 'md-section';
        el.innerHTML = res.html;
        frag.appendChild(el);
        updatedMidEntries[k] = { key: nextKeys[nextIdx], el: el };
        dirtyElements.push(el);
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
        const oldEl = prevEntries[diff.prevMidStart + k].el;
        if (oldEl && oldEl.parentNode === container) {
          container.removeChild(oldEl);
        }
      }
    }

    const nextEntries = prevEntries
      .slice(0, diff.prefix)
      .concat(updatedMidEntries, prevEntries.slice(diff.prevMidEnd));

    st.entries = nextEntries;

    return {
      mode: 'incremental',
      dirtyElements: dirtyElements,
      totalSections: nextSections.length,
      renderedSections: renderedSections,
      reusedSections: nextSections.length - dirtyElements.length,
      fullFallback: false
    };
  }

  const api = {
    splitMarkdownSections: splitMarkdownSections,
    linkifyVsCodePathsHtml: linkifyVsCodePathsHtml,
    diffSectionKeys: diffSectionKeys,
    renderPane: renderPane,
    resetPaneState: resetPaneState
  };

  global.PreviewIncremental = api;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
