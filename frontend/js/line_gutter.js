// syki::sok line-number gutter, wrapped lines. The gutter used to list 1..N one number per screen row,
// so as soon as a line wrapped every number below it sat next to the wrong line. This works out how
// many screen rows each logical line takes, so app.js can put its number on the line's first row and
// leave the wrapped rows blank.
//
// A textarea cannot be asked where it wrapped, so the rows are measured on a hidden copy of the long
// lines laid out like the textarea (same font, padding and width). Only lines that can possibly wrap
// are measured, and each result is remembered by the line's text, so typing re-measures the one line
// being edited. Nothing is created until a note has a line that can wrap.
(function (global) {
  'use strict';

  // Notes bigger than this keep the plain 1..N numbering: measuring means laying out a copy of the
  // long lines. Measured: about 0.1 ms per long line (0.8 ms per 1,000 characters of them), once - the
  // result is remembered per line - so a note at this size costs on the order of 100 ms to open or
  // to re-wrap after a resize, and one keystroke costs about 1 ms.
  const MAX_CHARS = 120000;
  const MAX_CACHE = 20000;

  // ---- pure helpers (exported for Node tests) -----------------------------------------------

  // A UTF-16 unit is at most one em wide (a full-width character is exactly 1em; an emoji is two
  // units for about 1.5em), so a line of at most this many units fits on one row.
  function wrapUnits(contentWidth, fontSize) {
    if (!(contentWidth > 0) || !(fontSize > 0)) return 0;
    return Math.floor(contentWidth / fontSize);
  }

  const _tw = (global && global.SykiTextWrap) || (typeof require === 'function' ? require('./text_wrap.js') : null);
  const WIDE_CHARS = _tw.WIDE_CHARS;
  const NO_BREAK_BEFORE = _tw.NO_BREAK_BEFORE;
  const NO_BREAK_AFTER = _tw.NO_BREAK_AFTER;
  const isCjkCode = _tw.isCjkCode;
  const isSurrogatePairAt = _tw.isSurrogatePairAt;
  const fallbackGlyphWidth = _tw.fallbackGlyphWidth;
  const scanNonCjkWordRun = _tw.scanNonCjkWordRun;

  // The few characters that are several em wide on their own: the two- and three-em dashes and the Arabic ligatures
  // (U+FDFD is about seven em). The one-em rule above does not hold for them, so each counts as WIDE_EXTRA more units
  // (over-counting only costs a measurement), or 40 of them on a short line wrapped without the gutter noticing.
  const WIDE_EXTRA = 7;

  // Characters whose layout cannot be reliably predicted by additive Canvas 2D glyph advances:
  // WIDE_CHARS, Unicode combining marks, RTL/bidi scripts & controls, surrogate pairs (emoji/astral),
  // ZWJ / ZWNJ / variation selectors, and complex shaping scripts (Indic, Thai, Lao, Khmer, Myanmar, Tibetan).
  const COMPLEX_LINE_RE = /[\u{2E3A}\u{2E3B}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}\u0590-\u08FF\u0900-\u109F\u1780-\u17FF\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFE00-\uFE0F\u{10000}-\u{10FFFF}]|\p{M}/u;

  // Unicode script buckets for fullwidth CJK / Kana / Hangul / fullwidth-ASCII glyphs.
  // Each bucket is probed independently in ensureCanvasFont so mixed fallback fonts
  // (e.g. Consolas + BIZ UDGothic / Meiryo where Hiragana and Kanji have different uniform widths)
  // stay on the O(1) uniform fast path. Explicitly excludes halfwidth katakana/Hangul
  // (0xFF61..0xFFDC) and halfwidth symbol variants (0xFFE8..0xFFEE).
  const CJK_BUCKET_PROBES = [
    ['。', '、'], // 0: CJK Symbols and Punctuation (0x3000..0x303F)
    ['あ', 'ん'], // 1: Hiragana (0x3040..0x309F)
    ['ア', 'ン'], // 2: Katakana (0x30A0..0x30FF)
    ['漢', '字'], // 3: CJK Unified Ideographs (0x3400..0x4DBF, 0x4E00..0x9FFF, 0xF900..0xFAFF)
    ['한', '글'], // 4: Hangul Syllables (0xAC00..0xD7AF)
    ['Ａ', '０']  // 5: Fullwidth ASCII & symbols (0xFF01..0xFF60, 0xFFE0..0xFFE6)
  ];

  function cjkScriptBucket(code) {
    if (code >= 0x3000 && code <= 0x303F) return 0;
    if (code >= 0x3040 && code <= 0x309F) return 1;
    if (code >= 0x30A0 && code <= 0x30FF) return 2;
    if (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    ) {
      return 3;
    }
    if (code >= 0xAC00 && code <= 0xD7AF) return 4;
    if ((code >= 0xFF01 && code <= 0xFF60) || (code >= 0xFFE0 && code <= 0xFFE6)) return 5;
    return -1;
  }

  function isFullwidthCjkCode(code) {
    return cjkScriptBucket(code) >= 0;
  }

  function isZeroLetterSpacing(ls) {
    if (!ls || ls === 'normal' || ls === '0px' || ls === '0') return true;
    const n = parseFloat(ls);
    return !isNaN(n) && n === 0;
  }

  function isComplexLine(line, style) {
    if (style) {
      if (!isZeroLetterSpacing(style.letterSpacing)) return true;
      if (style.whiteSpace && style.whiteSpace !== 'pre-wrap') return true;
      if (style.wordBreak && style.wordBreak !== 'normal') return true;
      if (style.overflowWrap && style.overflowWrap !== 'break-word' && style.overflowWrap !== 'anywhere') return true;
    }
    return COMPLEX_LINE_RE.test(line);
  }

  const CHECKPOINT_STRIDE = 64;

  function countNewlinesInRange(text, from, to) {
    let count = 0;
    for (let i = text.indexOf('\n', from); i !== -1 && i < to; i = text.indexOf('\n', i + 1)) count++;
    return count;
  }

  function buildLineCheckpoints(text, startLine, startOffset, checkpoints) {
    const out = checkpoints || [0];
    if (out.length === 0) out.push(0);
    let line = startLine || 0;
    let pos = startOffset || 0;
    for (let nl = text.indexOf('\n', pos); nl !== -1; nl = text.indexOf('\n', nl + 1)) {
      line++;
      if ((line % CHECKPOINT_STRIDE) === 0) {
        out.push(nl + 1);
      }
    }
    return out;
  }

  function resolveStartLine(text, editStart, checkpoints) {
    if (editStart <= 0) return 0;
    if (!checkpoints || checkpoints.length === 0) {
      return countNewlinesInRange(text, 0, editStart);
    }
    let lo = 0;
    let hi = checkpoints.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (checkpoints[mid] <= editStart) lo = mid;
      else hi = mid - 1;
    }
    const baseLine = lo * CHECKPOINT_STRIDE;
    const baseOffset = checkpoints[lo];
    if (baseOffset === editStart) return baseLine;
    return baseLine + countNewlinesInRange(text, baseOffset, editStart);
  }

  function updateLineCheckpoints(st, nextText, diff, newChangedLines, charDelta) {
    const cps = st.lineCheckpoints;
    if (!cps || cps.length === 0) {
      st.lineCheckpoints = buildLineCheckpoints(nextText, 0, 0, null);
      return;
    }
    const lineDelta = newChangedLines - diff.prevChangedLines;
    const startBucket = Math.floor(diff.startLine / CHECKPOINT_STRIDE);
    const endLine = newChangedLines > 0 ? (diff.startLine + newChangedLines - 1) : diff.startLine;
    const endBucket = Math.floor(endLine / CHECKPOINT_STRIDE);
    if (lineDelta === 0 && startBucket === endBucket) {
      if (charDelta !== 0) {
        for (let k = startBucket + 1; k < cps.length; k++) {
          cps[k] += charDelta;
        }
      }
      return;
    }
    const keepCount = Math.min(cps.length, startBucket + 1);
    cps.length = keepCount;
    const lastIdx = keepCount - 1;
    buildLineCheckpoints(nextText, lastIdx * CHECKPOINT_STRIDE, cps[lastIdx], cps);
  }

  function isPureAsciiRange(text, start, end) {
    for (let i = start; i < end; i++) {
      if (text.charCodeAt(i) >= 128) return false;
    }
    return true;
  }

  // Computes the minimal logical-line range that differs between `prevText` and `nextText`
  // using binary-searched common prefix and common suffix comparison.
  function diffChangedRangeInternal(prevText, nextText, prevTotalLines, checkpoints) {
    const prevLen = prevText.length;
    const nextLen = nextText.length;
    const minLen = prevLen < nextLen ? prevLen : nextLen;

    let lo = 0;
    let hi = minLen;
    while (hi - lo > 64) {
      if (prevText.charCodeAt(lo) !== nextText.charCodeAt(lo)) {
        hi = lo;
        break;
      }
      const mid = (lo + hi) >>> 1;
      if (prevText.slice(lo, mid) === nextText.slice(lo, mid)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    let prefixLen = lo;
    while (prefixLen < hi && prevText.charCodeAt(prefixLen) === nextText.charCodeAt(prefixLen)) {
      prefixLen++;
    }

    const maxSuffix = minLen - prefixLen;
    let sLo = 0;
    let sHi = maxSuffix;
    while (sHi - sLo > 64) {
      if (prevText.charCodeAt(prevLen - 1 - sLo) !== nextText.charCodeAt(nextLen - 1 - sLo)) {
        sHi = sLo;
        break;
      }
      const mid = (sLo + sHi) >>> 1;
      if (
        prevText.slice(prevLen - mid, prevLen - sLo) ===
        nextText.slice(nextLen - mid, nextLen - sLo)
      ) {
        sLo = mid;
      } else {
        sHi = mid;
      }
    }
    let suffixLen = sLo;
    while (
      suffixLen < sHi &&
      prevText.charCodeAt(prevLen - 1 - suffixLen) === nextText.charCodeAt(nextLen - 1 - suffixLen)
    ) {
      suffixLen++;
    }

    const lastNlBeforePrefix = prefixLen > 0 ? nextText.lastIndexOf('\n', prefixLen - 1) : -1;
    const editStart = lastNlBeforePrefix + 1;
    const startLine = resolveStartLine(nextText, editStart, checkpoints);

    const prevEditEndRaw = prevLen - suffixLen;
    const nextEditEndRaw = nextLen - suffixLen;
    const nlInNext = nextText.indexOf('\n', nextEditEndRaw);
    let nextEditEnd;
    let prevEditEnd;
    if (nlInNext === -1) {
      nextEditEnd = nextLen;
      prevEditEnd = prevLen;
    } else {
      const tailOffset = nlInNext - nextEditEndRaw;
      nextEditEnd = nlInNext;
      prevEditEnd = prevEditEndRaw + tailOffset;
    }

    const prevChangedLines = countNewlinesInRange(prevText, editStart, prevEditEnd) + 1;
    const suffixStartPrev = startLine + prevChangedLines;
    const suffixLineCount = Math.max(0, prevTotalLines - suffixStartPrev);

    return {
      editStart: editStart,
      nextEditEnd: nextEditEnd,
      startLine: startLine,
      prevChangedLines: prevChangedLines,
      suffixStartPrev: suffixStartPrev,
      suffixLineCount: suffixLineCount
    };
  }

  function diffChangedRange(prevText, nextText, prevTotalLines) {
    return diffChangedRangeInternal(prevText, nextText, prevTotalLines, null);
  }

  // Walks the lines of `text` once. Returns { lines, long } where lines is the number of logical
  // lines and long lists the ones that might wrap - { i: 0-based line, s: its text }. A tab counts as
  // tabSize units. When `asciiUnits` > `units` (monospace font with zero letter-spacing), pure-ASCII
  // tab-free lines up to `asciiUnits` are skipped because they are guaranteed to fit on one row.
  function findLongLines(text, units, tabSize, asciiUnits) {
    const long = [];
    let lines = 0;
    let start = 0;
    let nextTab = text.indexOf('\t');
    const tabExtra = (tabSize > 1 ? tabSize : 4) - 1;
    const effectiveAsciiUnits = (typeof asciiUnits === 'number' && asciiUnits > units) ? asciiUnits : units;
    const useAsciiFastPath = effectiveAsciiUnits > units;
    WIDE_CHARS.lastIndex = 0;
    const hasWide = WIDE_CHARS.test(text);
    for (;;) {
      let end = text.indexOf('\n', start);
      if (end === -1) end = text.length;
      let len = end - start;
      let hasTab = false;
      if (nextTab !== -1 && nextTab < start) nextTab = text.indexOf('\t', start);
      if (nextTab !== -1 && nextTab < end) {
        hasTab = true;
        for (let p = nextTab; p !== -1 && p < end; p = text.indexOf('\t', p + 1)) len += tabExtra;
      }
      if (hasWide) {
        const wide = text.slice(start, end).match(WIDE_CHARS);
        if (wide) len += wide.length * WIDE_EXTRA;
      }
      if (len > units) {
        if (!(useAsciiFastPath && !hasTab && len <= effectiveAsciiUnits && isPureAsciiRange(text, start, end))) {
          long.push({ i: lines, s: text.slice(start, end) });
        }
      }
      lines++;
      if (end >= text.length) break;
      start = end + 1;
    }
    return { lines: lines, long: long };
  }

  // Scans logical lines `lines[startLine .. startLine + count - 1]` directly from a LineBuffer
  // array without joining the document into a single string. Returns `{ lines, long }` where
  // each entry in `long` has a 0-based index relative to `startLine`.
  function findLongLinesInBuffer(lines, startLine, count, units, tabSize, asciiUnits) {
    const long = [];
    const tabExtra = (tabSize > 1 ? tabSize : 4) - 1;
    const effectiveAsciiUnits = (typeof asciiUnits === 'number' && asciiUnits > units) ? asciiUnits : units;
    const useAsciiFastPath = effectiveAsciiUnits > units;
    const start = startLine > 0 ? startLine : 0;
    const endLine = Math.min(lines.length, start + count);
    for (let idx = start; idx < endLine; idx++) {
      const line = lines[idx];
      let len = line.length;
      if (len === 0) continue;
      let hasTab = false;
      const nextTab = line.indexOf('\t');
      if (nextTab !== -1) {
        hasTab = true;
        for (let p = nextTab; p !== -1; p = line.indexOf('\t', p + 1)) len += tabExtra;
      }
      WIDE_CHARS.lastIndex = 0;
      if (WIDE_CHARS.test(line)) {
        const wide = line.match(WIDE_CHARS);
        if (wide) len += wide.length * WIDE_EXTRA;
      }
      if (len > units) {
        if (!(useAsciiFastPath && !hasTab && len <= effectiveAsciiUnits && isPureAsciiRange(line, 0, line.length))) {
          long.push({ i: idx - start, s: line });
        }
      }
    }
    return { lines: Math.max(0, endLine - start), long: long };
  }

  function getVirtualEditor(editor) {
    const ve = editor && editor.__sykiVirtualEditor;
    if (ve && ve.buffer && Array.isArray(ve.buffer.lines) && typeof ve.buffer.totalLength === 'number' && typeof ve.buffer.version === 'number') {
      return ve;
    }
    return null;
  }

  // The gutter text of logical lines from..to-1 (0-based): each number, then one blank row for every
  // extra screen row the line takes. Ends with a newline, which does not add a row.
  function gutterBlockText(from, to, rows) {
    let s = '';
    for (let i = from; i < to; i++) {
      s += (i + 1) + '\n';
      for (let k = rows[i]; k > 1; k--) s += '\n';
    }
    return s;
  }

  // ---- Canvas 2D measurement -------------------------------------------------------------------

  let _cachedPlatform = null;
  function resolvePlatform() {
    if (global && global.SykiPlatform) return global.SykiPlatform;
    if (!_cachedPlatform && typeof require === 'function') {
      try { _cachedPlatform = require('./platform.js'); } catch (_) { _cachedPlatform = null; }
    }
    return _cachedPlatform;
  }

  function getCanvasCtx() {
    const platform = resolvePlatform();
    if (platform && typeof platform.getMeasureCanvasCtx === 'function') {
      return platform.getMeasureCanvasCtx(global);
    }
    return null;
  }

  function resetCanvasCache(st) {
    st.canvasSig = '';
    st.canvasFont = '';
    st.asciiWidths = null;
    if (st.glyphWidths) st.glyphWidths.clear();
    st.spaceWidth = 0;
    st.isMonospace = false;
    st.cjkBucketWidths = null;
  }

  function ensureCanvasFont(ctx, st, style, sig) {
    if (st.canvasSig === sig && st.asciiWidths) {
      if (st.canvasFont && ctx.font !== st.canvasFont) {
        ctx.font = st.canvasFont;
      }
      return;
    }
    const fontStyle = style.fontStyle || 'normal';
    const fontWeight = style.fontWeight || '400';
    const fontSize = style.fontSize || '14px';
    const fontFamily = style.fontFamily || 'monospace';
    const fontSpec = fontStyle + ' ' + fontWeight + ' ' + fontSize + ' ' + fontFamily;
    ctx.font = fontSpec;
    st.canvasFont = fontSpec;
    st.canvasSig = sig;
    st.asciiWidths = new Float64Array(128).fill(-1);
    if (!st.glyphWidths) st.glyphWidths = new Map();
    else st.glyphWidths.clear();
    const sw = ctx.measureText(' ').width;
    const iw = ctx.measureText('i').width;
    const mw = ctx.measureText('m').width;
    st.asciiWidths[32] = sw;
    st.asciiWidths[105] = iw;
    st.asciiWidths[109] = mw;
    st.spaceWidth = sw > 0 ? sw : (style.fontSizeNum * 0.6);
    st.isMonospace = sw > 0 && Math.abs(iw - mw) < 0.05 && Math.abs(mw - sw) < 0.05;
    st.cjkBucketWidths = new Float64Array(CJK_BUCKET_PROBES.length);
    if (st.isMonospace) {
      for (let c = 0x20; c <= 0x7E; c++) {
        st.asciiWidths[c] = st.spaceWidth;
      }
      for (let b = 0; b < CJK_BUCKET_PROBES.length; b++) {
        const pair = CJK_BUCKET_PROBES[b];
        const w1 = ctx.measureText(pair[0]).width;
        const w2 = ctx.measureText(pair[1]).width;
        st.glyphWidths.set(pair[0], w1);
        st.glyphWidths.set(pair[1], w2);
        if (w1 > 0 && w2 > 0 && Math.abs(w1 - w2) < 0.05) {
          st.cjkBucketWidths[b] = w1 === w2 ? w1 : (w1 + w2) * 0.5;
        }
      }
    }
  }

  function charWidth(ctx, st, ch, code) {
    if (code < 128) {
      let w = st.asciiWidths[code];
      if (w < 0) {
        w = ctx.measureText(ch).width;
        st.asciiWidths[code] = w;
      }
      return w;
    }
    const buckets = st.cjkBucketWidths;
    if (buckets) {
      const b = cjkScriptBucket(code);
      if (b >= 0) {
        const bw = buckets[b];
        if (bw > 0) return bw;
      }
    }
    let w = st.glyphWidths.get(ch);
    if (w === undefined) {
      w = ctx.measureText(ch).width;
      if (st.glyphWidths.size < 4096) st.glyphWidths.set(ch, w);
    }
    return w;
  }

  // Core soft-wrap layout shared by LineGutter (`measureLineCanvas`) and VirtualEditor (`measureLineSegments`).
  // Matches CSS `white-space: pre-wrap; overflow-wrap: break-word; word-break: normal`.
  // When `collectSegments` is false, allocates no segment array and returns `{ rows, uncertain }`.
  // When `collectSegments` is true, returns `{ rows, uncertain, segments }` where each segment is
  // `{ startCol, endCol, width }`.
  function layoutLineCanvas(line, ctx, st, style, contentWidth, collectSegments) {
    const len = typeof line === 'string' ? line.length : 0;
    if (!(contentWidth > 0) || len === 0) {
      if (collectSegments) {
        return { rows: 1, uncertain: false, segments: [{ startCol: 0, endCol: len, width: 0 }] };
      }
      return { rows: 1, uncertain: false };
    }
    const fontSizeNum = (style && style.fontSizeNum > 0) ? style.fontSizeNum : 14;
    const tabSize = (style && style.tabSizeNum > 0) ? style.tabSizeNum : 4;
    let state = st;
    if (ctx && (!state || !state.asciiWidths)) {
      const sw = ctx.measureText(' ').width;
      state = {
        asciiWidths: new Float64Array(128).fill(-1),
        glyphWidths: new Map(),
        spaceWidth: sw > 0 ? sw : (fontSizeNum * 0.6),
        isMonospace: false,
        cjkBucketWidths: null
      };
      state.asciiWidths[32] = sw;
    }
    const spaceW = (state && state.spaceWidth > 0) ? state.spaceWidth : (fontSizeNum * 0.6);
    const tabStopPx = tabSize * spaceW;
    const isMono = !!(state && state.isMonospace);
    const stdEps = isMono ? 0.5 : Math.max(1.2, contentWidth * 0.004);
    const uniformEps = 1e-2;
    const limit = contentWidth + 1e-4;
    const asciiWidths = state ? state.asciiWidths : null;
    const buckets = state ? state.cjkBucketWidths : null;

    let rows = 1;
    let x = 0;
    let rowStart = 0;
    let nearStdEdge = false;
    let nearUniformEdge = false;
    let allUniform = isMono;
    const segments = collectSegments ? [] : null;
    let i = 0;

    function checkEdge(val) {
      const dist = Math.abs(val - contentWidth);
      if (dist <= stdEps) {
        nearStdEdge = true;
        if (dist <= uniformEps) nearUniformEdge = true;
      }
    }

    function measureGlyph(idx, step) {
      const jc = line.charCodeAt(idx);
      if (!ctx) {
        allUniform = false;
        return fallbackGlyphWidth(jc, step, fontSizeNum, spaceW);
      }
      if (step === 2) {
        allUniform = false;
        const pair = line.slice(idx, idx + 2);
        let w = state.glyphWidths.get(pair);
        if (w === undefined) {
          w = ctx.measureText(pair).width;
          if (state.glyphWidths.size < 4096) state.glyphWidths.set(pair, w);
        }
        return w;
      }
      if (jc < 128) {
        if (jc < 0x20 || jc === 0x7F) allUniform = false;
        const aw = asciiWidths[jc];
        return aw >= 0 ? aw : charWidth(ctx, state, line.charAt(idx), jc);
      }
      const b = buckets ? cjkScriptBucket(jc) : -1;
      const bw = b >= 0 ? buckets[b] : 0;
      if (bw > 0) return bw;
      allUniform = false;
      return charWidth(ctx, state, line.charAt(idx), jc);
    }

    while (i < len) {
      const code = line.charCodeAt(i);

      // Whitespace run (' ' or '\t'): preserved in pre-wrap; trailing spaces hang at end of line.
      if (code === 32 || code === 9) {
        if (code === 32) {
          x += spaceW;
        } else {
          x = (Math.floor((x + 1e-6) / tabStopPx) + 1) * tabStopPx;
        }
        if (x > limit) {
          // Spaces/tabs beyond contentWidth hang on the current row; if followed by non-space,
          // that token will wrap to the next row. Mark uncertain if right near the edge.
          checkEdge(x - (code === 32 ? spaceW : 0));
        }
        i++;
        continue;
      }

      // Collect one unbreakable segment (word, hyphen-terminated word, or CJK cluster with Kinsoku).
      let segEnd = i + (isSurrogatePairAt(line, i, len) ? 2 : 1);
      const firstCjk = isCjkCode(code);
      if (firstCjk) {
        // Opening bracket attaches to following char; if that char starts a non-CJK/Latin word,
        // absorb the complete following word instead of only its first character.
        let attachedNonCjk = false;
        while (segEnd < len && NO_BREAK_AFTER.has(line.charAt(segEnd - 1))) {
          const nc = line.charCodeAt(segEnd);
          if (nc === 32 || nc === 9) break;
          const step = isSurrogatePairAt(line, segEnd, len) ? 2 : 1;
          segEnd += step;
          if (!isCjkCode(nc)) {
            attachedNonCjk = true;
            break;
          }
        }
        if (attachedNonCjk) {
          segEnd = scanNonCjkWordRun(line, segEnd, len);
        }
        // Closing punctuation / small kana attaches to preceding char.
        while (segEnd < len && NO_BREAK_BEFORE.has(line.charAt(segEnd))) {
          segEnd++;
        }
      } else {
        segEnd = scanNonCjkWordRun(line, segEnd, len);
      }

      // Measure the segment width.
      let segW = 0;
      for (let j = i; j < segEnd; ) {
        const step = isSurrogatePairAt(line, j, segEnd) ? 2 : 1;
        segW += measureGlyph(j, step);
        j += step;
      }

      if (x > 0 && x + segW > limit) {
        checkEdge(x + segW);
        if (segments) {
          segments.push({ startCol: rowStart, endCol: i, width: Math.min(contentWidth, x) });
        }
        rowStart = i;
        rows++;
        x = 0;
      }

      if (segW <= limit) {
        x += segW;
        checkEdge(x);
      } else {
        // Segment itself is wider than contentWidth -> break character-by-character (overflow-wrap: break-word).
        for (let j = i; j < segEnd; ) {
          const step = isSurrogatePairAt(line, j, segEnd) ? 2 : 1;
          const cw = measureGlyph(j, step);
          if (x > 0 && x + cw > limit) {
            checkEdge(x + cw);
            if (segments) {
              segments.push({ startCol: rowStart, endCol: j, width: Math.min(contentWidth, x) });
            }
            rowStart = j;
            rows++;
            x = cw;
          } else {
            x += cw;
            checkEdge(x);
          }
          j += step;
        }
      }

      i = segEnd;
    }

    if (segments && (rowStart < len || segments.length === 0)) {
      segments.push({ startCol: rowStart, endCol: len, width: Math.min(contentWidth, x) });
    }

    const uncertain = allUniform ? nearUniformEdge : nearStdEdge;
    return segments ? { rows: rows, uncertain: uncertain, segments: segments } : { rows: rows, uncertain: uncertain };
  }

  // Measures wrapped visual row count for a single logical line using Canvas 2D metrics.
  // Matches CSS `white-space: pre-wrap; overflow-wrap: break-word; word-break: normal`.
  // Returns { rows, uncertain } where `uncertain` is true when any row lands close to contentWidth.
  function measureLineCanvas(line, ctx, st, style, contentWidth) {
    return layoutLineCanvas(line, ctx, st, style, contentWidth, false);
  }

  // Shared pure wrap-layout helper returning visual row slices ({ startCol, endCol, width })
  // using the exact same Canvas 2D metrics, Kinsoku sets, and space-based tab stops as measureLineCanvas.
  function measureLineSegments(line, ctx, st, style, contentWidth) {
    return layoutLineCanvas(line, ctx, st, style, contentWidth, true);
  }

  const CHUNK_MAX_LINES = 128;
  const CHUNK_TIME_BUDGET_MS = 4;
  const VIEWPORT_MIN_OVERSCAN = 30;

  function nowMs() {
    if (global.performance && typeof global.performance.now === 'function') {
      return global.performance.now();
    }
    return Date.now();
  }

  function estimateOffscreenRows(line, units) {
    if (!line || !(units > 0)) return 1;
    return Math.max(1, Math.ceil(line.length / units));
  }

  function computeViewportWindow(scrollTop, clientHeight, rows, lineHeight) {
    const total = rows ? rows.length : 0;
    if (total === 0 || !(clientHeight > 0) || !(lineHeight > 0)) {
      return { start: 0, end: total };
    }
    const top = scrollTop > 0 ? scrollTop : 0;
    const bottom = top + clientHeight;
    let visStart = -1;
    let visEnd = total;
    let cumY = 0;
    for (let i = 0; i < total; i++) {
      const r = rows[i] > 0 ? rows[i] : 1;
      const nextY = cumY + r * lineHeight;
      if (visStart === -1 && nextY > top) {
        visStart = i;
      }
      if (cumY >= bottom) {
        visEnd = i;
        break;
      }
      cumY = nextY;
    }
    if (visStart === -1) visStart = Math.max(0, total - 1);
    const visibleRows = Math.ceil(clientHeight / lineHeight);
    const overscan = Math.max(VIEWPORT_MIN_OVERSCAN, visibleRows);
    return {
      start: Math.max(0, visStart - overscan),
      end: Math.min(total, visEnd + overscan)
    };
  }

  function prioritizeChunkForViewport(items, winStart, winEnd) {
    if (!items || items.length <= 1) return items;
    const inWin = [];
    const below = [];
    const above = [];
    for (let k = 0; k < items.length; k++) {
      const item = items[k];
      if (item.i >= winStart && item.i < winEnd) {
        inWin.push(item);
      } else if (item.i >= winEnd) {
        below.push(item);
      } else {
        above.push(item);
      }
    }
    // Order: inside viewport window first, then lines below viewport, then lines above (closest to viewport first).
    if (above.length > 1) above.reverse();
    return inWin.concat(below, above);
  }

  // ---- measuring -------------------------------------------------------------------------------

  const states = new WeakMap(); // editor -> state

  function stateOf(editor) {
    let st = states.get(editor);
    if (!st) {
      st = {
        mirror: null,
        cache: new Map(),
        sig: '',
        mirrorSig: '',
        lastText: null,
        lastVersion: -1,
        lastWidth: -1,
        lastFontSize: '',
        lastRows: null,
        unwrappedLines: 0,
        lineCheckpoints: null,
        lastMaxChars: MAX_CHARS,
        wrappedCount: 0,
        metricsDirty: true,
        cachedWidth: 0,
        cachedClientHeight: 0,
        cachedFontSizeInline: '',
        cachedStyle: null,
        canvasSig: '',
        asciiWidths: null,
        glyphWidths: new Map(),
        spaceWidth: 0,
        isMonospace: false,
        cjkBucketWidths: null,
        reconcileGen: 0,
        reconcileRaf: 0,
        reconcileTimer: 0,
        pendingDeferred: null,
        pendingChunk: null,
        pendingChunkCtx: null,
        lastChunkScrollTop: 0,
        scrollListener: null,
        scrollTarget: null,
        reconcileListeners: null
      };
      states.set(editor, st);
    }
    return st;
  }

  function detachScrollListener(st) {
    if (st.scrollListener && st.scrollTarget && typeof st.scrollTarget.removeEventListener === 'function') {
      st.scrollTarget.removeEventListener('scroll', st.scrollListener);
    }
    st.scrollListener = null;
    st.scrollTarget = null;
  }

  function cancelPendingTimers(st) {
    st.reconcileGen++;
    if (st.reconcileRaf && typeof global.cancelAnimationFrame === 'function') {
      global.cancelAnimationFrame(st.reconcileRaf);
    }
    st.reconcileRaf = 0;
    if (st.reconcileTimer && typeof global.clearTimeout === 'function') {
      global.clearTimeout(st.reconcileTimer);
    }
    st.reconcileTimer = 0;
  }

  function cancelPendingReconcile(st) {
    cancelPendingTimers(st);
    detachScrollListener(st);
  }

  function onReconcile(editor, fn) {
    if (!editor || typeof fn !== 'function') return;
    const st = stateOf(editor);
    if (!st.reconcileListeners) st.reconcileListeners = new Set();
    st.reconcileListeners.add(fn);
  }

  function invalidate(editor) {
    if (!editor) return;
    const st = states.get(editor);
    if (!st) return;
    const hadPendingChunk = !!(st.pendingChunk && st.pendingChunk.length > 0);
    cancelPendingReconcile(st);
    st.pendingDeferred = null;
    st.pendingChunk = null;
    st.pendingChunkCtx = null;
    if (hadPendingChunk) {
      st.lastText = null;
      st.lastVersion = -1;
      st.lastRows = null;
      st.unwrappedLines = 0;
      st.wrappedCount = 0;
    }
    st.metricsDirty = true;
    st.cachedWidth = 0;
    st.cachedClientHeight = 0;
    st.cachedStyle = null;
    resetCanvasCache(st);
  }

  function readStyleMetrics(editor) {
    const cs = global.getComputedStyle(editor);
    const fontSizeNum = parseFloat(cs.fontSize) || 14;
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const tabSizeNum = parseInt(cs.tabSize, 10) || 4;
    const lineHeightNum = parseFloat(cs.lineHeight) || fontSizeNum * 1.6;
    const fontStyle = cs.fontStyle || 'normal';
    const styleSig = [
      cs.fontFamily, cs.fontSize, cs.fontWeight, fontStyle, cs.lineHeight, cs.letterSpacing,
      cs.tabSize, cs.padding, cs.whiteSpace, cs.wordBreak, cs.overflowWrap
    ].join('|');
    return {
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      fontStyle: fontStyle,
      lineHeight: cs.lineHeight,
      letterSpacing: cs.letterSpacing,
      padding: cs.padding,
      tabSize: cs.tabSize,
      whiteSpace: cs.whiteSpace,
      wordBreak: cs.wordBreak,
      overflowWrap: cs.overflowWrap,
      fontSizeNum: fontSizeNum,
      padX: padX,
      tabSizeNum: tabSizeNum,
      lineHeightNum: lineHeightNum,
      styleSig: styleSig
    };
  }

  function makeMirror() {
    const m = global.document.createElement('div');
    m.setAttribute('aria-hidden', 'true');
    const s = m.style;
    s.position = 'absolute';
    s.visibility = 'hidden';
    s.pointerEvents = 'none';
    s.top = '0';
    s.left = '-99999px';
    s.height = 'auto';
    s.overflow = 'visible';
    s.boxSizing = 'border-box';
    s.contain = 'layout style';
    global.document.body.appendChild(m);
    return m;
  }

  // Lays the missing lines out at the textarea's width and reads back how many rows each took.
  function measure(editor, st, cs, width, lineHeight, missing, rows) {
    if (!st.mirror) st.mirror = makeMirror();
    const m = st.mirror;
    if (st.mirrorSig !== st.sig) {
      const s = m.style;
      s.width = width + 'px';
      s.fontFamily = cs.fontFamily;
      s.fontSize = cs.fontSize;
      s.fontWeight = cs.fontWeight;
      if (cs.fontStyle) s.fontStyle = cs.fontStyle;
      s.lineHeight = cs.lineHeight;
      s.letterSpacing = cs.letterSpacing;
      s.padding = cs.padding;
      s.tabSize = cs.tabSize;
      s.whiteSpace = cs.whiteSpace;
      s.wordBreak = cs.wordBreak;
      s.overflowWrap = cs.overflowWrap;
      st.mirrorSig = st.sig;
    }
    m.textContent = '';
    const frag = global.document.createDocumentFragment();
    for (let k = 0; k < missing.length; k++) {
      const div = global.document.createElement('div');
      div.textContent = missing[k].s;
      frag.appendChild(div);
    }
    m.appendChild(frag);
    const kids = m.children;
    for (let k = 0; k < missing.length; k++) {
      const r = Math.max(1, Math.round(kids[k].getBoundingClientRect().height / lineHeight));
      if (rows) rows[missing[k].i] = r;
      st.cache.set(missing[k].s, r);
    }
    m.textContent = '';
  }

  function applyRowUpdates(editor, st, updates, textLen) {
    if (!updates || updates.length === 0 || !st.lastRows) return false;
    let changed = false;
    for (let k = 0; k < updates.length; k++) {
      const u = updates[k];
      if (u.i < st.lastRows.length && st.lastRows[u.i] !== u.r) {
        changed = true;
        break;
      }
    }
    if (!changed) return false;

    const nextRows = new Uint32Array(st.lastRows);
    let wrappedCount = st.wrappedCount;
    for (let k = 0; k < updates.length; k++) {
      const u = updates[k];
      if (u.i < nextRows.length) {
        const prev = nextRows[u.i];
        if (prev !== u.r) {
          if (prev > 1 && u.r <= 1) wrappedCount--;
          else if (prev <= 1 && u.r > 1) wrappedCount++;
          nextRows[u.i] = u.r;
        }
      }
    }
    st.lastRows = nextRows;
    st.wrappedCount = wrappedCount;
    if (st.reconcileListeners && typeof textLen === 'number' && textLen <= st.lastMaxChars) {
      st.reconcileListeners.forEach(function (fn) {
        try { fn(editor, nextRows); } catch (e) { /* listener error must not break gutter */ }
      });
    }
    return true;
  }

  function isBackgroundStateCurrent(editor, st, sig, text, version) {
    if (st.metricsDirty || st.sig !== sig) return false;
    if (typeof version === 'number' && version >= 0) {
      const ve = getVirtualEditor(editor);
      return !!(ve && st.lastVersion === version && ve.buffer.version === version);
    }
    return st.lastText === text && editor.value === text;
  }

  function scheduleBackgroundWork(editor, st, style, width, contentWidth, lineHeight, text, sig, deferred, chunk, version, textLen) {
    cancelPendingReconcile(st);
    const resolvedLen = typeof textLen === 'number' ? textLen : (typeof text === 'string' ? text.length : 0);
    const resolvedVer = typeof version === 'number' ? version : -1;
    st.pendingDeferred = (deferred && deferred.length > 0) ? deferred : null;
    st.pendingChunk = (chunk && chunk.length > 0) ? chunk : null;
    st.pendingChunkCtx = st.pendingChunk
      ? { style: style, width: width, contentWidth: contentWidth, lineHeight: lineHeight, text: text, sig: sig, version: resolvedVer, textLen: resolvedLen }
      : null;
    if (!st.pendingDeferred && !st.pendingChunk) return;

    function queueNext(gen) {
      if (typeof global.requestAnimationFrame === 'function' && typeof global.setTimeout === 'function') {
        st.reconcileRaf = global.requestAnimationFrame(function () {
          st.reconcileRaf = 0;
          if (st.reconcileGen !== gen) return;
          st.reconcileTimer = global.setTimeout(function () { runStep(gen); }, 0);
        });
      } else if (typeof global.setTimeout === 'function') {
        st.reconcileTimer = global.setTimeout(function () { runStep(gen); }, 0);
      }
    }

    function runStep(gen) {
      st.reconcileRaf = 0;
      st.reconcileTimer = 0;
      if (st.reconcileGen !== gen || !isBackgroundStateCurrent(editor, st, sig, text, resolvedVer)) {
        detachScrollListener(st);
        return;
      }

      // 1) Process a time-sliced chunk of unmeasured off-screen lines first.
      if (st.pendingChunk && st.pendingChunk.length > 0) {
        const items = st.pendingChunk;
        const ctx = getCanvasCtx();
        const updates = [];
        let processed = 0;
        if (!ctx) {
          const batch = items.slice(0, CHUNK_MAX_LINES);
          const toMeasure = [];
          for (let k = 0; k < batch.length; k++) {
            if (!st.cache.has(batch[k].s)) toMeasure.push(batch[k]);
          }
          if (toMeasure.length > 0) {
            measure(editor, st, style, width, lineHeight, toMeasure, null);
          }
          for (let k = 0; k < batch.length; k++) {
            const r = st.cache.get(batch[k].s);
            if (r !== undefined) updates.push({ i: batch[k].i, r: r });
          }
          processed = batch.length;
        } else {
          ensureCanvasFont(ctx, st, style, sig);
          const units = Math.max(1, wrapUnits(contentWidth, style.fontSizeNum));
          const deadline = nowMs() + CHUNK_TIME_BUDGET_MS;
          const maxCount = Math.min(items.length, CHUNK_MAX_LINES);
          for (; processed < maxCount; processed++) {
            if (processed > 0 && (processed & 15) === 0 && nowMs() >= deadline) break;
            const item = items[processed];
            const hit = st.cache.get(item.s);
            if (hit !== undefined) {
              updates.push({ i: item.i, r: hit });
              continue;
            }
            const complex = isComplexLine(item.s, style);
            if (complex) {
              const est = measureLineCanvas(item.s, ctx, st, style, contentWidth);
              const estRows = Math.max(1, est.rows, Math.ceil(item.s.length / units));
              updates.push({ i: item.i, r: estRows });
              if (!st.pendingDeferred) st.pendingDeferred = [];
              st.pendingDeferred.push(item);
            } else {
              const res = measureLineCanvas(item.s, ctx, st, style, contentWidth);
              updates.push({ i: item.i, r: res.rows });
              if (res.uncertain) {
                if (!st.pendingDeferred) st.pendingDeferred = [];
                st.pendingDeferred.push(item);
              } else {
                st.cache.set(item.s, res.rows);
              }
            }
          }
        }

        if (processed >= items.length) {
          st.pendingChunk = null;
          st.pendingChunkCtx = null;
          detachScrollListener(st);
        } else {
          st.pendingChunk = items.slice(processed);
        }

        applyRowUpdates(editor, st, updates, resolvedLen);

        if (st.reconcileGen !== gen) return;
        if ((st.pendingChunk && st.pendingChunk.length > 0) || (st.pendingDeferred && st.pendingDeferred.length > 0)) {
          queueNext(gen);
        }
        return;
      }

      // 2) Reconcile any remaining complex or borderline lines via DOM mirror.
      const items = st.pendingDeferred;
      st.pendingDeferred = null;
      if (!items || items.length === 0 || !st.lastRows) return;

      const toMeasure = [];
      for (let k = 0; k < items.length; k++) {
        if (!st.cache.has(items[k].s)) toMeasure.push(items[k]);
      }
      if (toMeasure.length > 0) {
        measure(editor, st, style, width, lineHeight, toMeasure, null);
      }

      const updates = [];
      for (let k = 0; k < items.length; k++) {
        const r = st.cache.get(items[k].s);
        if (r !== undefined) updates.push({ i: items[k].i, r: r });
      }
      applyRowUpdates(editor, st, updates, resolvedLen);
    }

    // Attach a temporary passive scroll listener while off-screen chunks are pending so
    // scrolling immediately cancels stale work and re-prioritizes the new viewport window.
    if (st.pendingChunk && typeof editor.addEventListener === 'function') {
      const onScroll = function () {
        if (!st.pendingChunk || st.pendingChunk.length === 0 || !isBackgroundStateCurrent(editor, st, sig, text, resolvedVer)) {
          detachScrollListener(st);
          return;
        }
        const curScrollTop = Math.max(0, editor.scrollTop || 0);
        if (Math.abs(curScrollTop - st.lastChunkScrollTop) < 1) return;
        st.lastChunkScrollTop = curScrollTop;
        const ch = st.cachedClientHeight > 0 ? st.cachedClientHeight : (editor.clientHeight || 0);
        if (ch > 0 && st.lastRows) {
          const win = computeViewportWindow(curScrollTop, ch, st.lastRows, lineHeight);
          st.pendingChunk = prioritizeChunkForViewport(st.pendingChunk, win.start, win.end);
        }
        cancelPendingTimers(st);
        queueNext(st.reconcileGen);
      };
      st.scrollListener = onScroll;
      st.scrollTarget = editor;
      editor.addEventListener('scroll', onScroll, { passive: true });
    }

    queueNext(st.reconcileGen);
  }

  // Measures `missing` lines using Canvas 2D when available, returning any lines that need
  // deferred DOM mirror reconciliation. Falls back to synchronous DOM `measure` when Canvas 2D is absent.
  function measureLines(editor, st, style, width, contentWidth, lineHeight, sig, missing, rows) {
    const ctx = getCanvasCtx();
    if (!ctx) {
      measure(editor, st, style, width, lineHeight, missing, rows);
      return [];
    }
    ensureCanvasFont(ctx, st, style, sig);
    const deferred = [];
    const units = Math.max(1, wrapUnits(contentWidth, style.fontSizeNum));
    for (let k = 0; k < missing.length; k++) {
      const item = missing[k];
      const complex = isComplexLine(item.s, style);
      let estRows;
      if (complex) {
        // Fast conservative estimate without flushing DOM layout; exact count reconciled after paint.
        const est = measureLineCanvas(item.s, ctx, st, style, contentWidth);
        estRows = Math.max(1, est.rows, Math.ceil(item.s.length / units));
        rows[item.i] = estRows;
        deferred.push(item);
      } else {
        const res = measureLineCanvas(item.s, ctx, st, style, contentWidth);
        rows[item.i] = res.rows;
        if (res.uncertain) {
          deferred.push(item);
        } else {
          st.cache.set(item.s, res.rows);
        }
      }
    }
    return deferred;
  }

  // Rows per logical line (Uint32Array, one entry per line) for `editor`'s text as it is laid out now,
  // or null when the plain 1..N numbering is already right: no line can wrap, the note is too big,
  // or the editor is not on screen.
  function rowsFor(editor, maxChars) {
    if (!editor || !global.document || typeof global.getComputedStyle !== 'function') return null;
    const ve = getVirtualEditor(editor);
    const fontSizeInline = (editor.style && editor.style.fontSize) || '';
    const st = stateOf(editor);
    const limit = (typeof maxChars === 'number' && maxChars > 0) ? maxChars : MAX_CHARS;
    if (limit > st.lastMaxChars) st.lastMaxChars = limit;
    function resetGutterWrapState() {
      cancelPendingReconcile(st);
      st.pendingDeferred = null;
      st.pendingChunk = null;
      st.pendingChunkCtx = null;
      st.lastText = null;
      st.lastVersion = -1;
      st.lastWidth = -1;
      st.lastFontSize = fontSizeInline;
      st.lastRows = null;
      st.unwrappedLines = 0;
      st.lineCheckpoints = null;
      st.wrappedCount = 0;
      return null;
    }

    let text = null;
    let bufLines = null;
    let bufVersion = -1;
    let textLen = 0;
    if (ve) {
      bufLines = ve.buffer.lines;
      bufVersion = ve.buffer.version;
      textLen = ve.buffer.totalLength;
      if (textLen === 0) {
        if (typeof ve.consumeGutterPatch === 'function') ve.consumeGutterPatch(-1);
        return resetGutterWrapState();
      }
      if (textLen > limit) {
        if (maxChars === undefined && textLen <= st.lastMaxChars) {
          return null;
        }
        if (typeof ve.consumeGutterPatch === 'function') ve.consumeGutterPatch(-1);
        return resetGutterWrapState();
      }
    } else {
      text = editor.value;
      if (typeof text !== 'string' || text.length === 0) {
        return resetGutterWrapState();
      }
      textLen = text.length;
      if (textLen > limit) {
        // If a caller previously requested a higher limit (e.g. exactRowsFor up to
        // CHAR_MIRROR_FULL_LIMIT), let default MAX_CHARS gutter queries return null without
        // discarding the incremental cache for 120k-150k notes.
        if (maxChars === undefined && textLen <= st.lastMaxChars) {
          return null;
        }
        return resetGutterWrapState();
      }
    }

    const hasResizeObserver = typeof global.ResizeObserver === 'function';
    let width;
    if (!hasResizeObserver || st.metricsDirty || !(st.cachedWidth > 0)) {
      width = editor.clientWidth;
      st.cachedWidth = width;
    } else {
      width = st.cachedWidth;
    }
    if (!(width > 0)) return null;
    const contentMatches = ve ? (st.lastVersion === bufVersion) : (st.lastText === text);
    if (!st.metricsDirty && contentMatches && st.lastWidth === width && st.lastFontSize === fontSizeInline) {
      // If background chunking is still in flight and the viewport scrolled, cancel stale
      // work, measure the newly visible viewport window synchronously, and re-prioritize.
      if (st.pendingChunk && st.pendingChunk.length > 0 && st.pendingChunkCtx && st.lastRows) {
        const curScrollTop = Math.max(0, editor.scrollTop || 0);
        if (Math.abs(curScrollTop - st.lastChunkScrollTop) >= 1) {
          st.lastChunkScrollTop = curScrollTop;
          const pctx = st.pendingChunkCtx;
          const ch = st.cachedClientHeight > 0 ? st.cachedClientHeight : (editor.clientHeight || 0);
          const win = computeViewportWindow(curScrollTop, ch, st.lastRows, pctx.lineHeight);
          const inWin = [];
          const rest = [];
          for (let k = 0; k < st.pendingChunk.length; k++) {
            const item = st.pendingChunk[k];
            if (item.i >= win.start && item.i < win.end) inWin.push(item);
            else rest.push(item);
          }
          if (inWin.length > 0) {
            const tmpRows = new Uint32Array(st.lastRows);
            const missingWin = [];
            for (let k = 0; k < inWin.length; k++) {
              const hit = st.cache.get(inWin[k].s);
              if (hit !== undefined) tmpRows[inWin[k].i] = hit;
              else missingWin.push(inWin[k]);
            }
            const newDef = missingWin.length
              ? measureLines(editor, st, pctx.style, pctx.width, pctx.contentWidth, pctx.lineHeight, pctx.sig, missingWin, tmpRows)
              : [];
            if (newDef.length > 0) {
              if (!st.pendingDeferred) st.pendingDeferred = newDef;
              else st.pendingDeferred = st.pendingDeferred.concat(newDef);
            }
            const updates = [];
            for (let k = 0; k < inWin.length; k++) {
              updates.push({ i: inWin[k].i, r: tmpRows[inWin[k].i] });
            }
            applyRowUpdates(editor, st, updates, pctx.textLen);
          }
          const prioritized = prioritizeChunkForViewport(rest, win.start, win.end);
          scheduleBackgroundWork(editor, st, pctx.style, pctx.width, pctx.contentWidth, pctx.lineHeight, pctx.text, pctx.sig, st.pendingDeferred, prioritized, pctx.version, pctx.textLen);
        }
      }
      return st.lastRows;
    }
    let clientHeight;
    if (!hasResizeObserver || st.metricsDirty || !(st.cachedClientHeight > 0)) {
      clientHeight = editor.clientHeight > 0 ? editor.clientHeight : 0;
      st.cachedClientHeight = clientHeight;
    } else {
      clientHeight = st.cachedClientHeight;
    }
    let style = st.cachedStyle;
    if (!style || st.metricsDirty || st.cachedFontSizeInline !== fontSizeInline) {
      style = readStyleMetrics(editor);
      st.cachedStyle = style;
      st.cachedFontSizeInline = fontSizeInline;
      st.metricsDirty = false;
    }

    const contentWidth = width - style.padX;
    const units = wrapUnits(contentWidth, style.fontSizeNum);
    const lineHeight = style.lineHeightNum;
    const sig = style.styleSig + '|' + width;
    const sigChanged = st.sig !== sig;
    if (sigChanged || st.cache.size > MAX_CACHE) {
      st.cache.clear();
      if (sigChanged) resetCanvasCache(st);
      st.sig = sig;
    }

    let scanUnits = units;
    let asciiUnits = units;
    const canvasCtx = getCanvasCtx();
    if (contentWidth > 0 && isZeroLetterSpacing(style.letterSpacing) && canvasCtx) {
      ensureCanvasFont(canvasCtx, st, style, sig);
      if (st.cjkBucketWidths) {
        let maxBucketW = style.fontSizeNum;
        for (let b = 0; b < st.cjkBucketWidths.length; b++) {
          if (st.cjkBucketWidths[b] > maxBucketW) maxBucketW = st.cjkBucketWidths[b];
        }
        if (maxBucketW > style.fontSizeNum) {
          const cjkUnits = Math.floor(contentWidth / maxBucketW);
          if (cjkUnits < scanUnits) scanUnits = cjkUnits;
        }
      }
      if (st.isMonospace && st.spaceWidth > 0) {
        const monoUnits = Math.floor((contentWidth - 2) / st.spaceWidth);
        if (monoUnits > asciiUnits) asciiUnits = monoUnits;
      }
    }

    // Incremental path: reuse unchanged prefix/suffix rows when signature and previous state match.
    const canTryIncremental = !sigChanged && (st.lastRows !== null || st.unwrappedLines > 0) &&
      (ve ? st.lastVersion >= 0 : st.lastText !== null);
    let vePatch = null;
    if (ve) {
      const rawPatch = typeof ve.consumeGutterPatch === 'function'
        ? ve.consumeGutterPatch(canTryIncremental ? st.lastVersion : -1)
        : null;
      if (canTryIncremental && rawPatch) {
        const prevTotalLines = st.lastRows !== null ? st.lastRows.length : st.unwrappedLines;
        if (
          rawPatch.startLine >= 0 &&
          rawPatch.removedLineCount >= 0 &&
          rawPatch.insertedLineCount >= 0 &&
          rawPatch.startLine + rawPatch.removedLineCount <= prevTotalLines &&
          prevTotalLines - rawPatch.removedLineCount + rawPatch.insertedLineCount === bufLines.length
        ) {
          vePatch = rawPatch;
        }
      }
    }

    if (canTryIncremental && (!ve || vePatch !== null)) {
      const prevTotalLines = st.lastRows !== null ? st.lastRows.length : st.unwrappedLines;
      let diff = null;
      let prevTextLen = 0;
      let startLine;
      let prevChangedLines;
      let newChangedLines;
      let suffixStartPrev;
      let suffixLineCount;
      let scan;
      if (ve) {
        startLine = vePatch.startLine;
        prevChangedLines = vePatch.removedLineCount;
        newChangedLines = vePatch.insertedLineCount;
        suffixStartPrev = startLine + prevChangedLines;
        suffixLineCount = Math.max(0, prevTotalLines - suffixStartPrev);
        scan = findLongLinesInBuffer(bufLines, startLine, newChangedLines, scanUnits, style.tabSizeNum, asciiUnits);
      } else {
        prevTextLen = st.lastText.length;
        diff = diffChangedRangeInternal(st.lastText, text, prevTotalLines, st.lineCheckpoints);
        startLine = diff.startLine;
        prevChangedLines = diff.prevChangedLines;
        suffixStartPrev = diff.suffixStartPrev;
        suffixLineCount = diff.suffixLineCount;
        const changedSlice = text.slice(diff.editStart, diff.nextEditEnd);
        scan = findLongLines(changedSlice, scanUnits, style.tabSizeNum, asciiUnits);
        newChangedLines = scan.lines;
      }
      const totalLines = startLine + newChangedLines + suffixLineCount;
      const lineDelta = newChangedLines - prevChangedLines;

      function commitUnwrappedGutterState(clearLastRows) {
        cancelPendingReconcile(st);
        st.pendingDeferred = null;
        st.pendingChunk = null;
        st.pendingChunkCtx = null;
        if (ve) {
          st.lastText = null;
          st.lastVersion = bufVersion;
          st.lineCheckpoints = null;
        } else {
          updateLineCheckpoints(st, text, diff, newChangedLines, text.length - prevTextLen);
          st.lastText = text;
          st.lastVersion = -1;
        }
        st.lastWidth = width;
        st.lastFontSize = fontSizeInline;
        if (clearLastRows) st.lastRows = null;
        st.unwrappedLines = totalLines;
        st.wrappedCount = 0;
        return null;
      }

      if (st.lastRows === null && scan.long.length === 0) {
        return commitUnwrappedGutterState(false);
      }

      // Build changed-range row counts (defaults to 1).
      const changedRows = new Uint32Array(newChangedLines).fill(1);
      const missing = [];
      for (let k = 0; k < scan.long.length; k++) {
        const entry = scan.long[k];
        const hit = st.cache.get(entry.s);
        if (hit !== undefined) {
          changedRows[entry.i] = hit;
        } else {
          missing.push({ i: entry.i, s: entry.s });
        }
      }
      const newDeferredLocal = missing.length
        ? measureLines(editor, st, style, width, contentWidth, lineHeight, sig, missing, changedRows)
        : [];

      // Remap any previously pending deferred and off-screen chunk items outside the edited range
      // so edits cancel stale in-flight chunks without dropping unmeasured off-screen lines.
      const mergedDeferred = [];
      if (st.pendingDeferred && st.pendingDeferred.length > 0) {
        for (let k = 0; k < st.pendingDeferred.length; k++) {
          const item = st.pendingDeferred[k];
          if (item.i < startLine) {
            mergedDeferred.push(item);
          } else if (item.i >= suffixStartPrev) {
            mergedDeferred.push({ i: item.i + lineDelta, s: item.s });
          }
        }
      }
      for (let k = 0; k < newDeferredLocal.length; k++) {
        mergedDeferred.push({ i: newDeferredLocal[k].i + startLine, s: newDeferredLocal[k].s });
      }

      const mergedChunk = [];
      if (st.pendingChunk && st.pendingChunk.length > 0) {
        for (let k = 0; k < st.pendingChunk.length; k++) {
          const item = st.pendingChunk[k];
          if (item.i < startLine) {
            mergedChunk.push(item);
          } else if (item.i >= suffixStartPrev) {
            mergedChunk.push({ i: item.i + lineDelta, s: item.s });
          }
        }
      }

      // Compute updated wrappedCount in O(changed lines).
      let prevChangedWrapped = 0;
      if (st.lastRows !== null) {
        const prevEndLine = Math.min(st.lastRows.length, suffixStartPrev);
        for (let i = startLine; i < prevEndLine; i++) {
          if (st.lastRows[i] > 1) prevChangedWrapped++;
        }
      }
      let newChangedWrapped = 0;
      for (let i = 0; i < newChangedLines; i++) {
        if (changedRows[i] > 1) newChangedWrapped++;
      }
      const wrappedCount = Math.max(0, st.wrappedCount - prevChangedWrapped + newChangedWrapped);

      if (wrappedCount === 0 && mergedDeferred.length === 0 && mergedChunk.length === 0 && scan.long.length === 0) {
        return commitUnwrappedGutterState(true);
      }

      let result;
      if (st.lastRows !== null && totalLines === st.lastRows.length) {
        let same = true;
        for (let i = 0; i < newChangedLines; i++) {
          if (st.lastRows[startLine + i] !== changedRows[i]) { same = false; break; }
        }
        if (same) {
          result = st.lastRows;
        }
      }
      if (!result) {
        result = new Uint32Array(totalLines);
        if (st.lastRows !== null) {
          if (startLine > 0) result.set(st.lastRows.subarray(0, startLine), 0);
          result.set(changedRows, startLine);
          if (suffixLineCount > 0) {
            result.set(st.lastRows.subarray(suffixStartPrev, suffixStartPrev + suffixLineCount), startLine + newChangedLines);
          }
        } else {
          result.fill(1);
          result.set(changedRows, startLine);
        }
      }

      if (ve) {
        st.lastText = null;
        st.lastVersion = bufVersion;
        st.lineCheckpoints = null;
      } else {
        updateLineCheckpoints(st, text, diff, newChangedLines, text.length - prevTextLen);
        st.lastText = text;
        st.lastVersion = -1;
      }
      st.lastWidth = width;
      st.lastFontSize = fontSizeInline;
      st.lastRows = result;
      st.unwrappedLines = 0;
      st.wrappedCount = wrappedCount;

      if (mergedDeferred.length > 0 || mergedChunk.length > 0) {
        scheduleBackgroundWork(editor, st, style, width, contentWidth, lineHeight, text, sig, mergedDeferred, mergedChunk, bufVersion, textLen);
      } else {
        cancelPendingReconcile(st);
        st.pendingDeferred = null;
        st.pendingChunk = null;
        st.pendingChunkCtx = null;
      }
      return result;
    }

    // Full-scan fallback (first call, signature/width/style change, coalesced edits, or wholesale replacement).
    cancelPendingReconcile(st);
    st.pendingDeferred = null;
    st.pendingChunk = null;
    st.pendingChunkCtx = null;
    const scan = ve
      ? findLongLinesInBuffer(bufLines, 0, bufLines.length, scanUnits, style.tabSizeNum, asciiUnits)
      : findLongLines(text, scanUnits, style.tabSizeNum, asciiUnits);
    if (scan.long.length === 0) {
      st.lastText = ve ? null : text;
      st.lastVersion = ve ? bufVersion : -1;
      st.lastWidth = width;
      st.lastFontSize = fontSizeInline;
      st.lastRows = null;
      st.unwrappedLines = scan.lines;
      st.lineCheckpoints = ve ? null : buildLineCheckpoints(text, 0, 0, null);
      st.wrappedCount = 0;
      return null;
    }

    const rows = new Uint32Array(scan.lines).fill(1);
    const missing = [];
    for (let k = 0; k < scan.long.length; k++) {
      const hit = st.cache.get(scan.long[k].s);
      if (hit !== undefined) rows[scan.long[k].i] = hit;
      else missing.push(scan.long[k]);
    }

    let deferred = [];
    let pendingChunk = [];
    if (missing.length > 0) {
      const canChunkViewport = !!(canvasCtx && clientHeight > 0);
      if (canChunkViewport) {
        // Fill unmeasured long lines with fast O(1) length-based estimates first so the
        // viewport window maps accurately even when scrolled down a wrapped document.
        const estUnits = Math.max(1, units);
        for (let k = 0; k < missing.length; k++) {
          rows[missing[k].i] = estimateOffscreenRows(missing[k].s, estUnits);
        }
        const curScrollTop = Math.max(0, editor.scrollTop || 0);
        st.lastChunkScrollTop = curScrollTop;
        const win = computeViewportWindow(curScrollTop, clientHeight, rows, lineHeight);
        const syncMissing = [];
        const offscreen = [];
        for (let k = 0; k < missing.length; k++) {
          const item = missing[k];
          if (item.i >= win.start && item.i < win.end) syncMissing.push(item);
          else offscreen.push(item);
        }
        if (syncMissing.length > 0) {
          deferred = measureLines(editor, st, style, width, contentWidth, lineHeight, sig, syncMissing, rows);
        }
        if (offscreen.length > 0) {
          pendingChunk = prioritizeChunkForViewport(offscreen, win.start, win.end);
        }
      } else {
        deferred = measureLines(editor, st, style, width, contentWidth, lineHeight, sig, missing, rows);
      }
    }

    let wrappedCount = 0;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] > 1) wrappedCount++;
    }

    let result = rows;
    if (st.lastRows && st.lastRows.length === rows.length) {
      let same = true;
      for (let i = 0; i < rows.length; i++) {
        if (st.lastRows[i] !== rows[i]) { same = false; break; }
      }
      if (same) result = st.lastRows;
    }
    st.lastText = ve ? null : text;
    st.lastVersion = ve ? bufVersion : -1;
    st.lastWidth = width;
    st.lastFontSize = fontSizeInline;
    st.lastRows = result;
    st.lineCheckpoints = ve ? null : buildLineCheckpoints(text, 0, 0, null);
    st.wrappedCount = wrappedCount;

    if (deferred.length > 0 || pendingChunk.length > 0) {
      scheduleBackgroundWork(editor, st, style, width, contentWidth, lineHeight, text, sig, deferred, pendingChunk, bufVersion, textLen);
    }
    return result;
  }

  // Like rowsFor(editor, maxChars), but synchronously flushes any unmeasured off-screen chunks
  // and pending deferred DOM measurements (Canvas-uncertain, CJK Kinsoku, wide-character, or
  // complex-script lines) so callers such as getCharPixelCoords get exact row counts immediately.
  // When `beforeLine` is provided, only lines strictly before `beforeLine` are flushed synchronously.
  function exactRowsFor(editor, maxChars, beforeLine) {
    const rows = rowsFor(editor, maxChars);
    if (!rows) return null;
    const st = states.get(editor);
    const hasPendingChunk = !!(st && st.pendingChunk && st.pendingChunk.length > 0);
    const hasPendingDeferred = !!(st && st.pendingDeferred && st.pendingDeferred.length > 0);
    if (!st || (!hasPendingChunk && !hasPendingDeferred) || !st.lastRows) {
      return rows;
    }

    const filterByLine = typeof beforeLine === 'number';
    const updates = [];

    // 1) Synchronously measure any unmeasured off-screen chunk items before `beforeLine`.
    if (hasPendingChunk) {
      const chunkToMeasure = [];
      const chunkRemaining = [];
      for (let k = 0; k < st.pendingChunk.length; k++) {
        const item = st.pendingChunk[k];
        if (!filterByLine || item.i < beforeLine) chunkToMeasure.push(item);
        else chunkRemaining.push(item);
      }
      if (chunkToMeasure.length > 0) {
        const style = st.cachedStyle || readStyleMetrics(editor);
        const width = st.lastWidth > 0 ? st.lastWidth : editor.clientWidth;
        const contentWidth = width - style.padX;
        const lineHeight = style.lineHeightNum;
        const sig = st.sig || (style.styleSig + '|' + width);
        const uncached = [];
        const tmpRows = new Uint32Array(st.lastRows);
        for (let k = 0; k < chunkToMeasure.length; k++) {
          const item = chunkToMeasure[k];
          const hit = st.cache.get(item.s);
          if (hit !== undefined) tmpRows[item.i] = hit;
          else uncached.push(item);
        }
        if (uncached.length > 0 && width > 0) {
          const newDef = measureLines(editor, st, style, width, contentWidth, lineHeight, sig, uncached, tmpRows);
          if (newDef.length > 0) {
            if (!st.pendingDeferred) st.pendingDeferred = newDef;
            else st.pendingDeferred = st.pendingDeferred.concat(newDef);
          }
        }
        for (let k = 0; k < chunkToMeasure.length; k++) {
          updates.push({ i: chunkToMeasure[k].i, r: tmpRows[chunkToMeasure[k].i] });
        }
        st.pendingChunk = chunkRemaining.length > 0 ? chunkRemaining : null;
        if (!st.pendingChunk) {
          st.pendingChunkCtx = null;
          detachScrollListener(st);
        }
      }
    }

    // 2) Synchronously reconcile any pending deferred DOM mirror items before `beforeLine`.
    if (st.pendingDeferred && st.pendingDeferred.length > 0) {
      const toReconcile = [];
      const remaining = [];
      for (let k = 0; k < st.pendingDeferred.length; k++) {
        const item = st.pendingDeferred[k];
        if (!filterByLine || item.i < beforeLine) toReconcile.push(item);
        else remaining.push(item);
      }
      if (toReconcile.length > 0) {
        const toMeasure = [];
        for (let k = 0; k < toReconcile.length; k++) {
          if (!st.cache.has(toReconcile[k].s)) toMeasure.push(toReconcile[k]);
        }
        if (toMeasure.length > 0) {
          const style = st.cachedStyle || readStyleMetrics(editor);
          const width = st.lastWidth > 0 ? st.lastWidth : editor.clientWidth;
          if (width > 0) {
            measure(editor, st, style, width, style.lineHeightNum, toMeasure, null);
          }
        }
        for (let k = 0; k < toReconcile.length; k++) {
          const r = st.cache.get(toReconcile[k].s);
          if (r !== undefined) updates.push({ i: toReconcile[k].i, r: r });
        }
        st.pendingDeferred = remaining.length > 0 ? remaining : null;
      }
    }

    if (updates.length > 0) {
      const ve = getVirtualEditor(editor);
      const curLen = ve ? ve.buffer.totalLength : (typeof st.lastText === 'string' ? st.lastText.length : 0);
      applyRowUpdates(editor, st, updates, curLen);
    }

    if ((!st.pendingChunk || st.pendingChunk.length === 0) && (!st.pendingDeferred || st.pendingDeferred.length === 0)) {
      cancelPendingReconcile(st);
      st.pendingDeferred = null;
      st.pendingChunk = null;
      st.pendingChunkCtx = null;
    }

    return st.lastRows;
  }

  function unwrappedLineCount(editor) {
    if (!editor) return 0;
    const st = states.get(editor);
    if (!st || st.lastRows !== null || !(st.unwrappedLines > 0)) return 0;
    const ve = getVirtualEditor(editor);
    if (ve) {
      return st.lastVersion === ve.buffer.version ? st.unwrappedLines : 0;
    }
    return st.lastText === editor.value ? st.unwrappedLines : 0;
  }

  // Returns visual row slices ({ startCol, endCol, width }) for a single logical line in `editor`
  // using the same cached Canvas 2D metrics, Kinsoku sets, and space-based tab stops as rowsFor.
  function wrapLine(editor, line, contentWidth) {
    if (typeof line !== 'string' || line.length === 0) {
      return [{ startCol: 0, endCol: 0, width: 0 }];
    }
    const st = editor ? stateOf(editor) : null;
    let style = st && st.cachedStyle && !st.metricsDirty ? st.cachedStyle : null;
    if (!style && editor && typeof global.getComputedStyle === 'function') {
      style = readStyleMetrics(editor);
      if (st) st.cachedStyle = style;
    }
    if (!style) {
      style = { fontSizeNum: 14, tabSizeNum: 4, padX: 0, styleSig: '' };
    }
    let cw = contentWidth;
    if (!(typeof cw === 'number' && cw > 0) && editor) {
      const w = (st && st.cachedWidth > 0 && !st.metricsDirty) ? st.cachedWidth : (editor.clientWidth || 0);
      cw = w - (style.padX || 0);
    }
    if (!(cw > 0)) {
      return [{ startCol: 0, endCol: line.length, width: 0 }];
    }
    const ctx = getCanvasCtx();
    if (ctx && st) {
      const sig = st.sig || (style.styleSig + '|' + (cw + (style.padX || 0)));
      ensureCanvasFont(ctx, st, style, sig);
    }
    return measureLineSegments(line, ctx, st, style, cw).segments;
  }

  global.LineGutter = {
    rowsFor: rowsFor,
    exactRowsFor: exactRowsFor,
    unwrappedLineCount: unwrappedLineCount,
    gutterBlockText: gutterBlockText,
    measureLineSegments: measureLineSegments,
    wrapLine: wrapLine,
    invalidate: invalidate,
    onReconcile: onReconcile
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      wrapUnits: wrapUnits,
      findLongLines: findLongLines,
      diffChangedRange: diffChangedRange,
      isComplexLine: isComplexLine,
      cjkScriptBucket: cjkScriptBucket,
      isFullwidthCjkCode: isFullwidthCjkCode,
      measureLineCanvas: measureLineCanvas,
      measureLineSegments: measureLineSegments,
      wrapLine: wrapLine,
      gutterBlockText: gutterBlockText,
      rowsFor: rowsFor,
      exactRowsFor: exactRowsFor,
      unwrappedLineCount: unwrappedLineCount,
      invalidate: invalidate,
      onReconcile: onReconcile
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
