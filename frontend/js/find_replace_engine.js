// Pure find, regex building, unicode boundary matching, and replacement expansion engine.
(function (global) {
  'use strict';

  function buildFindRegex(query, useRegex, caseSensitive) {
    const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flags = 'gm' + (caseSensitive ? '' : 'i');
    try {
      return new RegExp(pattern, flags + 'u');
    } catch (e) {
      return new RegExp(pattern, flags);
    }
  }

  function isWholeWordMatch(text, start, end) {
    if (end <= start) return false;
    const isWord = (cp) => {
      if (cp === undefined) return false;
      if (cp < 128) return (cp >= 97 && cp <= 122) || (cp >= 65 && cp <= 90) || (cp >= 48 && cp <= 57) || cp === 95;
      return /[\p{L}\p{N}\p{M}_]/u.test(String.fromCodePoint(cp));
    };
    const endingAt = (i) => {
      if (i <= 0) return undefined;
      const unit = text.charCodeAt(i - 1);
      return (unit & 0xFC00) === 0xDC00 && i >= 2 && (text.charCodeAt(i - 2) & 0xFC00) === 0xD800 ? text.codePointAt(i - 2) : unit;
    };
    return !(isWord(endingAt(start)) && isWord(text.codePointAt(start))) && !(isWord(endingAt(end)) && isWord(text.codePointAt(end)));
  }

  function scanFindMatches(text, regex, wholeWord, onMatch) {
    const stepPast = (i) => ((text.charCodeAt(i) & 0xFC00) === 0xD800 && (text.charCodeAt(i + 1) & 0xFC00) === 0xDC00 ? i + 2 : i + 1);
    let m;
    while ((m = regex.exec(text)) !== null) {
      if (wholeWord && !isWholeWordMatch(text, m.index, m.index + m[0].length)) {
        regex.lastIndex = stepPast(m.index);
        continue;
      }
      onMatch(m);
      if (m[0].length === 0) regex.lastIndex = stepPast(m.index);
    }
  }

  function expandReplacement(tpl, m, text) {
    return tpl.replace(/\$(\$|&|`|'|\d\d?|<[^>]*>)/g, (all, tok) => {
      if (tok === '$') return '$';
      if (tok === '&') return m[0];
      if (tok === '`') return text.substring(0, m.index);
      if (tok === "'") return text.substring(m.index + m[0].length);
      if (tok[0] === '<') return m.groups ? (m.groups[tok.slice(1, -1)] || '') : all;
      const captures = m.length - 1;
      const two = parseInt(tok, 10);
      if (tok.length === 2 && two >= 1 && two <= captures) return m[two] || '';
      const one = parseInt(tok[0], 10);
      return one >= 1 && one <= captures ? (m[one] || '') + tok.slice(1) : all;
    });
  }

  const SKIP_PREVIEW_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED',
    'TEXTAREA', 'SELECT', 'OPTION', 'AUDIO', 'VIDEO', 'CANVAS', 'SVG', 'MATH'
  ]);

  function isSkippedPreviewElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_PREVIEW_TAGS.has(String(el.tagName || '').toUpperCase())) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return true;
    if (el.classList && (
      el.classList.contains('hidden') ||
      el.classList.contains('visually-hidden') ||
      el.classList.contains('sr-only') ||
      el.classList.contains('katex-mathml')
    )) {
      return true;
    }
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) {
      return true;
    }
    return false;
  }

  function collectPreviewTextNodes(root) {
    const out = [];
    if (!root) return out;
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.nodeValue) out.push(node);
        return;
      }
      if (node.nodeType === 1) {
        if (node !== root && isSkippedPreviewElement(node)) return;
        const children = node.childNodes;
        if (!children) return;
        for (let i = 0; i < children.length; i++) {
          walk(children[i]);
        }
      }
    }
    walk(root);
    return out;
  }

  function clearPreviewHighlights(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    const marks = root.querySelectorAll('mark.preview-find-match');
    if (!marks || marks.length === 0) return 0;
    const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return 0;
    const parents = new Set();
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i];
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(doc.createTextNode(mark.textContent || ''), mark);
      parents.add(parent);
    }
    parents.forEach((parent) => {
      if (typeof parent.normalize === 'function') parent.normalize();
    });
    return marks.length;
  }

  const BLOCK_PREVIEW_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI',
    'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY',
    'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
  ]);

  const previewMatchSegments = new WeakMap();
  const activePreviewMatchByList = new WeakMap();

  function collectPreviewTextRuns(root) {
    const runs = [];
    if (!root) return runs;
    let currentRun = [];
    function flush() {
      if (currentRun.length > 0) {
        runs.push(currentRun);
        currentRun = [];
      }
    }
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.nodeValue) currentRun.push(node);
        return;
      }
      if (node.nodeType === 1) {
        if (node !== root && isSkippedPreviewElement(node)) return;
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BR') {
          flush();
          return;
        }
        const isBlock = node !== root && BLOCK_PREVIEW_TAGS.has(tag);
        if (isBlock) flush();
        const children = node.childNodes;
        if (children) {
          for (let i = 0; i < children.length; i++) {
            walk(children[i]);
          }
        }
        if (isBlock) flush();
      }
    }
    walk(root);
    flush();
    return runs;
  }

  function highlightPreviewMatches(root, query, opts) {
    const options = opts || {};
    if (!options.skipClear) {
      clearPreviewHighlights(root);
    }
    if (!root || !query) return [];
    const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];
    const regex = buildFindRegex(query, !!options.useRegex, !!options.caseSensitive);
    const wholeWord = !!options.wholeWord;
    const textRuns = collectPreviewTextRuns(root);
    const marks = [];
    let nextMatchIndex = 0;

    for (let rIdx = 0; rIdx < textRuns.length; rIdx++) {
      const run = textRuns[rIdx];
      let offset = 0;
      const segments = [];
      let runText = '';
      for (let i = 0; i < run.length; i++) {
        const textNode = run[i];
        const val = textNode.nodeValue || '';
        if (!val) continue;
        segments.push({ node: textNode, text: val, start: offset, end: offset + val.length });
        runText += val;
        offset += val.length;
      }
      if (!runText) continue;

      regex.lastIndex = 0;
      const matches = [];
      scanFindMatches(runText, regex, wholeWord, (m) => {
        if (m[0].length > 0) {
          matches.push({
            start: m.index,
            end: m.index + m[0].length,
            matchIndex: nextMatchIndex++,
            marks: []
          });
        }
      });
      if (matches.length === 0) continue;

      let mIdx = 0;
      for (let sIdx = 0; sIdx < segments.length; sIdx++) {
        const seg = segments[sIdx];
        const parent = seg.node.parentNode;
        if (!parent) continue;

        while (mIdx < matches.length && matches[mIdx].end <= seg.start) {
          mIdx++;
        }
        if (mIdx >= matches.length || matches[mIdx].start >= seg.end) continue;

        const frag = doc.createDocumentFragment();
        let cursor = 0;
        let touched = false;
        for (let k = mIdx; k < matches.length && matches[k].start < seg.end; k++) {
          const match = matches[k];
          const localStart = Math.max(match.start, seg.start) - seg.start;
          const localEnd = Math.min(match.end, seg.end) - seg.start;
          if (localEnd > localStart) {
            if (localStart > cursor) {
              frag.appendChild(doc.createTextNode(seg.text.slice(cursor, localStart)));
            }
            const mark = doc.createElement('mark');
            mark.className = 'preview-find-match';
            if (typeof mark.setAttribute === 'function') {
              mark.setAttribute('data-match-index', String(match.matchIndex));
            }
            mark.textContent = seg.text.slice(localStart, localEnd);
            frag.appendChild(mark);
            if (match.marks.length === 0) {
              marks.push(mark);
              previewMatchSegments.set(mark, match.marks);
            }
            match.marks.push(mark);
            cursor = localEnd;
            touched = true;
          }
          if (match.end <= seg.end) {
            mIdx = k + 1;
          } else {
            mIdx = k;
            break;
          }
        }
        if (touched) {
          if (cursor < seg.text.length) {
            frag.appendChild(doc.createTextNode(seg.text.slice(cursor)));
          }
          parent.replaceChild(frag, seg.node);
        }
      }
    }

    return marks;
  }

  function setPreviewMatchSegmentActive(mark, isActive) {
    if (!mark || !mark.classList) return;
    const segments = previewMatchSegments.get(mark) || [mark];
    for (let j = 0; j < segments.length; j++) {
      const seg = segments[j];
      if (!seg || !seg.classList) continue;
      seg.classList.toggle('active', isActive);
      if (typeof seg.setAttribute === 'function' && typeof seg.removeAttribute === 'function') {
        if (isActive) seg.setAttribute('aria-current', 'true');
        else seg.removeAttribute('aria-current');
      }
    }
  }

  function setActivePreviewMatch(marks, activeIndex) {
    if (!marks || !marks.length) return null;
    const prevMark = activePreviewMatchByList.get(marks) || null;
    const nextMark = (Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < marks.length)
      ? marks[activeIndex]
      : null;
    if (prevMark && prevMark !== nextMark) {
      setPreviewMatchSegmentActive(prevMark, false);
    }
    if (!nextMark || !nextMark.classList) {
      activePreviewMatchByList.delete(marks);
      return null;
    }
    setPreviewMatchSegmentActive(nextMark, true);
    activePreviewMatchByList.set(marks, nextMark);
    return nextMark;
  }

  const api = {
    buildFindRegex: buildFindRegex,
    isWholeWordMatch: isWholeWordMatch,
    scanFindMatches: scanFindMatches,
    expandReplacement: expandReplacement,
    isSkippedPreviewElement: isSkippedPreviewElement,
    collectPreviewTextNodes: collectPreviewTextNodes,
    clearPreviewHighlights: clearPreviewHighlights,
    highlightPreviewMatches: highlightPreviewMatches,
    setActivePreviewMatch: setActivePreviewMatch
  };

  global.FindReplaceEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
