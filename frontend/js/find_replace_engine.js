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

  const WORD_CLASS_NONE = 0;
  const WORD_CLASS_OTHER = 1;
  const WORD_CLASS_HAN = 2;
  const WORD_CLASS_HIRAGANA = 3;
  const WORD_CLASS_KATAKANA = 4;
  const WORD_CLASS_HANGUL = 5;

  const UNICODE_WORD_RE = /[\p{L}\p{N}\p{M}_]/u;
  const UNICODE_MARK_RE = /\p{M}/u;
  const SEGMENTER_WINDOW_RADIUS = 128;

  let _wordSeg = null;
  let _wordSegCtor = null;

  function isAsciiWord(cp) {
    return (cp >= 97 && cp <= 122) || (cp >= 65 && cp <= 90) || (cp >= 48 && cp <= 57) || cp === 95;
  }

  function isCombiningMark(cp) {
    if (cp === undefined || cp < 0x0300) return false;
    return UNICODE_MARK_RE.test(String.fromCodePoint(cp));
  }

  function classifyCodePoint(cp) {
    if (cp === undefined) return WORD_CLASS_NONE;
    if (cp < 128) return isAsciiWord(cp) ? WORD_CLASS_OTHER : WORD_CLASS_NONE;
    if (
      (cp >= 0x4E00 && cp <= 0x9FFF) ||
      (cp >= 0x3400 && cp <= 0x4DBF) ||
      (cp >= 0xF900 && cp <= 0xFAFF) ||
      cp === 0x3005 ||
      (cp >= 0x20000 && cp <= 0x3FFFF)
    ) {
      return WORD_CLASS_HAN;
    }
    if ((cp >= 0x3041 && cp <= 0x3096) || (cp >= 0x309D && cp <= 0x309F)) {
      return WORD_CLASS_HIRAGANA;
    }
    if (
      (cp >= 0x30A1 && cp <= 0x30FA) ||
      (cp >= 0x30FC && cp <= 0x30FF) ||
      (cp >= 0x31F0 && cp <= 0x31FF) ||
      (cp >= 0xFF66 && cp <= 0xFF9F)
    ) {
      return WORD_CLASS_KATAKANA;
    }
    if (
      (cp >= 0xAC00 && cp <= 0xD7AF) ||
      (cp >= 0x1100 && cp <= 0x11FF) ||
      (cp >= 0x3130 && cp <= 0x318F)
    ) {
      return WORD_CLASS_HANGUL;
    }
    return UNICODE_WORD_RE.test(String.fromCodePoint(cp)) ? WORD_CLASS_OTHER : WORD_CLASS_NONE;
  }

  function codePointEndingAt(text, i) {
    if (i <= 0) return undefined;
    const unit = text.charCodeAt(i - 1);
    return (unit & 0xFC00) === 0xDC00 && i >= 2 && (text.charCodeAt(i - 2) & 0xFC00) === 0xD800
      ? text.codePointAt(i - 2)
      : unit;
  }

  function getWordSegmenter() {
    if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null;
    if (!_wordSeg || _wordSegCtor !== Intl.Segmenter) {
      try {
        _wordSeg = new Intl.Segmenter(undefined, { granularity: 'word' });
        _wordSegCtor = Intl.Segmenter;
      } catch (_) {
        _wordSeg = null;
        _wordSegCtor = null;
        return null;
      }
    }
    return _wordSeg;
  }

  function isSegmenterWordBoundary(text, pos) {
    const segmenter = getWordSegmenter();
    if (!segmenter) return false;
    const minStart = Math.max(0, pos - SEGMENTER_WINDOW_RADIUS);
    let winStart = pos;
    while (winStart > minStart) {
      const ch = text.charCodeAt(winStart - 1);
      if (ch === 10 || ch === 13) break;
      winStart--;
    }
    if (
      winStart > 0 &&
      (text.charCodeAt(winStart) & 0xFC00) === 0xDC00 &&
      (text.charCodeAt(winStart - 1) & 0xFC00) === 0xD800
    ) {
      winStart--;
    }
    const maxEnd = Math.min(text.length, pos + SEGMENTER_WINDOW_RADIUS);
    let winEnd = pos;
    while (winEnd < maxEnd) {
      const ch = text.charCodeAt(winEnd);
      if (ch === 10 || ch === 13) break;
      winEnd++;
    }
    if (
      winEnd < text.length &&
      winEnd > 0 &&
      (text.charCodeAt(winEnd - 1) & 0xFC00) === 0xD800 &&
      (text.charCodeAt(winEnd) & 0xFC00) === 0xDC00
    ) {
      winEnd++;
    }
    const target = pos - winStart;
    const slice = text.slice(winStart, winEnd);
    try {
      for (const seg of segmenter.segment(slice)) {
        if (seg.index === target) return true;
        if (seg.index > target) return false;
      }
    } catch (_) {
      return false;
    }
    return false;
  }

  function isWordBoundaryAt(text, pos) {
    if (pos <= 0 || pos >= text.length) return true;
    const leftCp = codePointEndingAt(text, pos);
    const rightCp = text.codePointAt(pos);
    if (leftCp < 128 && rightCp < 128) {
      return !(isAsciiWord(leftCp) && isAsciiWord(rightCp));
    }
    let leftClass = classifyCodePoint(leftCp);
    if (isCombiningMark(leftCp)) {
      let cursor = pos - (leftCp > 0xFFFF ? 2 : 1);
      while (cursor > 0) {
        const prevCp = codePointEndingAt(text, cursor);
        if (!isCombiningMark(prevCp)) {
          leftClass = classifyCodePoint(prevCp);
          break;
        }
        cursor -= (prevCp > 0xFFFF ? 2 : 1);
      }
    }
    if (isCombiningMark(rightCp)) {
      return leftClass === WORD_CLASS_NONE;
    }
    const rightClass = classifyCodePoint(rightCp);
    if (leftClass === WORD_CLASS_NONE || rightClass === WORD_CLASS_NONE) return true;
    if (leftClass !== rightClass) return true;
    if (leftClass === WORD_CLASS_OTHER) return false;
    return isSegmenterWordBoundary(text, pos);
  }

  function isWholeWordMatch(text, start, end) {
    if (end <= start) return false;
    return isWordBoundaryAt(text, start) && isWordBoundaryAt(text, end);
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
