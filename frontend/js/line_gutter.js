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

  // The few characters that are several em wide on their own: the two- and three-em dashes and the Arabic ligatures
  // (U+FDFD is about seven em). The one-em rule above does not hold for them, so each counts as WIDE_EXTRA more units
  // (over-counting only costs a measurement), or 40 of them on a short line wrapped without the gutter noticing.
  const WIDE_CHARS = /[\u{2E3A}\u{2E3B}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}]/gu;
  const WIDE_EXTRA = 7;

  // Characters whose layout cannot be reliably predicted by additive Canvas 2D glyph advances:
  // WIDE_CHARS, Unicode combining marks, RTL/bidi scripts & controls, surrogate pairs (emoji/astral),
  // ZWJ / ZWNJ / variation selectors, and complex shaping scripts (Indic, Thai, Lao, Khmer, Myanmar, Tibetan).
  const COMPLEX_LINE_RE = /[\u{2E3A}\u{2E3B}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}\u0590-\u08FF\u0900-\u109F\u1780-\u17FF\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFE00-\uFE0F\u{10000}-\u{10FFFF}]|\p{M}/u;

  // CJK / fullwidth characters that allow line breaking before and after (subject to Kinsoku rules).
  function isCjkCode(code) {
    return (
      (code >= 0x3040 && code <= 0x30FF) || // Hiragana, Katakana
      (code >= 0x3400 && code <= 0x4DBF) || // CJK Unified Ideographs Ext A
      (code >= 0x4E00 && code <= 0x9FFF) || // CJK Unified Ideographs
      (code >= 0xF900 && code <= 0xFAFF) || // CJK Compatibility Ideographs
      (code >= 0xFF00 && code <= 0xFFEF) || // Halfwidth & Fullwidth Forms
      (code >= 0x3000 && code <= 0x303F) || // CJK Symbols & Punctuation
      (code >= 0xAC00 && code <= 0xD7AF)    // Hangul Syllables
    );
  }

  // Fullwidth CJK / Kana / Hangul / fullwidth-punctuation ranges that share a uniform fullwidth
  // advance in monospace fonts. Explicitly excludes halfwidth katakana/Hangul (0xFF61..0xFFDC)
  // and halfwidth symbol variants (0xFFE8..0xFFEE) which have half-em advances.
  function isFullwidthCjkCode(code) {
    return (
      (code >= 0x3000 && code <= 0x30FF) || // CJK Symbols & Punctuation, Hiragana, Katakana
      (code >= 0x3400 && code <= 0x4DBF) || // CJK Unified Ideographs Ext A
      (code >= 0x4E00 && code <= 0x9FFF) || // CJK Unified Ideographs
      (code >= 0xAC00 && code <= 0xD7AF) || // Hangul Syllables
      (code >= 0xF900 && code <= 0xFAFF) || // CJK Compatibility Ideographs
      (code >= 0xFF01 && code <= 0xFF60) || // Fullwidth ASCII & brackets
      (code >= 0xFFE0 && code <= 0xFFE6)    // Fullwidth symbol variants
    );
  }

  // Kinsoku: characters that should not start a wrapped line (no break before).
  const NO_BREAK_BEFORE = new Set(Array.from(
    '、。，．・：；？！゛゜ゝゞヽヾ々ー）〕］｝〉》」』】ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ.,;:!?)]}'
  ));

  // Kinsoku: opening brackets that should not end a wrapped line (no break after).
  const NO_BREAK_AFTER = new Set(Array.from('（〔［｛〈《「『【([{'));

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

  let sharedCanvasCtx = null;
  let sharedCanvasDoc = null;

  function getCanvasCtx() {
    // Only probe canvas when a browser Canvas constructor is present so Node DOM mocks that
    // ignore createElement tag names keep using the synchronous DOM mirror fallback.
    if (typeof global.HTMLCanvasElement !== 'function' && typeof global.OffscreenCanvas !== 'function') {
      return null;
    }
    if (sharedCanvasDoc === global.document && sharedCanvasCtx) return sharedCanvasCtx;
    sharedCanvasDoc = global.document;
    sharedCanvasCtx = null;
    try {
      if (global.document && typeof global.document.createElement === 'function') {
        const c = global.document.createElement('canvas');
        if (c && typeof c.getContext === 'function') {
          const ctx = c.getContext('2d');
          if (ctx && typeof ctx.measureText === 'function') {
            sharedCanvasCtx = ctx;
            return sharedCanvasCtx;
          }
        }
      }
      if (typeof global.OffscreenCanvas === 'function') {
        const oc = new global.OffscreenCanvas(1, 1);
        const ctx = oc && typeof oc.getContext === 'function' ? oc.getContext('2d') : null;
        if (ctx && typeof ctx.measureText === 'function') {
          sharedCanvasCtx = ctx;
          return sharedCanvasCtx;
        }
      }
    } catch (e) {
      sharedCanvasCtx = null;
    }
    return sharedCanvasCtx;
  }

  function resetCanvasCache(st) {
    st.canvasSig = '';
    st.asciiWidths = null;
    if (st.glyphWidths) st.glyphWidths.clear();
    st.spaceWidth = 0;
    st.isMonospace = false;
    st.cjkFullwidthWidth = 0;
    st.hasUniformCjkWidth = false;
    st.cjkProbed = false;
  }

  function ensureCanvasFont(ctx, st, style, sig) {
    if (st.canvasSig === sig && st.asciiWidths) return;
    const fontStyle = style.fontStyle || 'normal';
    const fontWeight = style.fontWeight || '400';
    const fontSize = style.fontSize || '14px';
    const fontFamily = style.fontFamily || 'monospace';
    ctx.font = fontStyle + ' ' + fontWeight + ' ' + fontSize + ' ' + fontFamily;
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
    st.cjkFullwidthWidth = 0;
    st.hasUniformCjkWidth = false;
    st.cjkProbed = false;
    if (st.isMonospace) {
      for (let c = 0x20; c <= 0x7E; c++) {
        st.asciiWidths[c] = st.spaceWidth;
      }
    }
  }

  // Lazily probe uniform CJK fullwidth advance on the first fullwidth CJK glyph encountered
  // so ASCII-only notes (including initial startup) never trigger CJK fallback font loading.
  function ensureCjkProbe(ctx, st) {
    if (st.cjkProbed || !st.isMonospace) return;
    st.cjkProbed = true;
    const wHira = ctx.measureText('あ').width;
    const wKanji = ctx.measureText('漢').width;
    const wPunct = ctx.measureText('。').width;
    st.glyphWidths.set('あ', wHira);
    st.glyphWidths.set('漢', wKanji);
    st.glyphWidths.set('。', wPunct);
    if (
      wHira > 0 &&
      Math.abs(wHira - wKanji) < 0.05 &&
      Math.abs(wKanji - wPunct) < 0.05 &&
      Math.abs(wHira - wPunct) < 0.05
    ) {
      st.cjkFullwidthWidth = wHira;
      st.hasUniformCjkWidth = true;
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
    if (st.isMonospace && isFullwidthCjkCode(code)) {
      if (!st.cjkProbed) ensureCjkProbe(ctx, st);
      if (st.hasUniformCjkWidth) return st.cjkFullwidthWidth;
    }
    let w = st.glyphWidths.get(ch);
    if (w === undefined) {
      w = ctx.measureText(ch).width;
      if (st.glyphWidths.size < 4096) st.glyphWidths.set(ch, w);
    }
    return w;
  }

  // Measures wrapped visual row count for a single logical line using Canvas 2D metrics.
  // Matches CSS `white-space: pre-wrap; overflow-wrap: break-word; word-break: normal`.
  // Returns { rows, uncertain } where `uncertain` is true when any row lands close to contentWidth.
  function measureLineCanvas(line, ctx, st, style, contentWidth) {
    if (!(contentWidth > 0) || line.length === 0) return { rows: 1, uncertain: false };
    const tabSize = style.tabSizeNum > 0 ? style.tabSizeNum : 4;
    const spaceW = st.spaceWidth > 0 ? st.spaceWidth : (style.fontSizeNum * 0.6);
    const tabStopPx = tabSize * spaceW;
    const stdEps = st.isMonospace ? 0.5 : Math.max(1.2, contentWidth * 0.004);
    const uniformEps = 1e-2;
    const limit = contentWidth + 1e-4;
    const asciiWidths = st.asciiWidths;
    const isMono = !!st.isMonospace;
    let hasUniformCjk = !!st.hasUniformCjkWidth;
    let cjkW = st.cjkFullwidthWidth;

    let rows = 1;
    let x = 0;
    let nearStdEdge = false;
    let nearUniformEdge = false;
    let allUniform = !!st.isMonospace;
    const len = line.length;
    let i = 0;

    function checkEdge(val) {
      const dist = Math.abs(val - contentWidth);
      if (dist <= stdEps) {
        nearStdEdge = true;
        if (dist <= uniformEps) nearUniformEdge = true;
      }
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
      let segEnd = i + 1;
      const firstCjk = isCjkCode(code);
      if (firstCjk) {
        // Opening bracket attaches to following char.
        while (segEnd < len && NO_BREAK_AFTER.has(line.charAt(segEnd - 1))) {
          const nc = line.charCodeAt(segEnd);
          if (nc === 32 || nc === 9) break;
          segEnd++;
        }
        // Closing punctuation / small kana attaches to preceding char.
        while (segEnd < len && NO_BREAK_BEFORE.has(line.charAt(segEnd))) {
          segEnd++;
        }
      } else {
        while (segEnd < len) {
          const nc = line.charCodeAt(segEnd);
          if (nc === 32 || nc === 9) break;
          const nch = line.charAt(segEnd);
          if (isCjkCode(nc) && !NO_BREAK_BEFORE.has(nch) && !NO_BREAK_AFTER.has(line.charAt(segEnd - 1))) {
            break;
          }
          segEnd++;
          // Break opportunity after hyphen if followed by non-closing char.
          if (nc === 45 && segEnd < len && !NO_BREAK_BEFORE.has(line.charAt(segEnd))) {
            break;
          }
        }
      }

      // Measure the segment width.
      let segW = 0;
      for (let j = i; j < segEnd; j++) {
        const jc = line.charCodeAt(j);
        if (jc < 128) {
          if (jc < 0x20 || jc === 0x7F) allUniform = false;
          const aw = asciiWidths[jc];
          segW += aw >= 0 ? aw : charWidth(ctx, st, line.charAt(j), jc);
        } else if (isMono && isFullwidthCjkCode(jc)) {
          if (!st.cjkProbed) {
            ensureCjkProbe(ctx, st);
            hasUniformCjk = !!st.hasUniformCjkWidth;
            cjkW = st.cjkFullwidthWidth;
          }
          if (hasUniformCjk) {
            segW += cjkW;
          } else {
            allUniform = false;
            segW += charWidth(ctx, st, line.charAt(j), jc);
          }
        } else {
          allUniform = false;
          segW += charWidth(ctx, st, line.charAt(j), jc);
        }
      }

      if (x > 0 && x + segW > limit) {
        checkEdge(x + segW);
        rows++;
        x = 0;
      }

      if (segW <= limit) {
        x += segW;
        checkEdge(x);
      } else {
        // Segment itself is wider than contentWidth -> break character-by-character (overflow-wrap: break-word).
        for (let j = i; j < segEnd; j++) {
          const jc = line.charCodeAt(j);
          let cw;
          if (jc < 128) {
            const aw = asciiWidths[jc];
            cw = aw >= 0 ? aw : charWidth(ctx, st, line.charAt(j), jc);
          } else if (hasUniformCjk && isFullwidthCjkCode(jc)) {
            cw = cjkW;
          } else {
            cw = charWidth(ctx, st, line.charAt(j), jc);
          }
          if (x > 0 && x + cw > limit) {
            checkEdge(x + cw);
            rows++;
            x = cw;
          } else {
            x += cw;
            checkEdge(x);
          }
        }
      }

      i = segEnd;
    }

    return { rows: rows, uncertain: allUniform ? nearUniformEdge : nearStdEdge };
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
        lastWidth: -1,
        lastFontSize: '',
        lastRows: null,
        unwrappedLines: 0,
        lineCheckpoints: null,
        lastMaxChars: MAX_CHARS,
        wrappedCount: 0,
        metricsDirty: true,
        cachedWidth: 0,
        cachedFontSizeInline: '',
        cachedStyle: null,
        canvasSig: '',
        asciiWidths: null,
        glyphWidths: new Map(),
        spaceWidth: 0,
        isMonospace: false,
        cjkFullwidthWidth: 0,
        hasUniformCjkWidth: false,
        cjkProbed: false,
        reconcileGen: 0,
        reconcileRaf: 0,
        reconcileTimer: 0,
        pendingDeferred: null,
        reconcileListeners: null
      };
      states.set(editor, st);
    }
    return st;
  }

  function cancelPendingReconcile(st) {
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
    cancelPendingReconcile(st);
    st.pendingDeferred = null;
    st.metricsDirty = true;
    st.cachedWidth = 0;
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

  function scheduleReconcile(editor, st, style, width, lineHeight, text, sig, deferred) {
    cancelPendingReconcile(st);
    const gen = st.reconcileGen;
    st.pendingDeferred = deferred;

    function runReconcile() {
      st.reconcileRaf = 0;
      st.reconcileTimer = 0;
      if (st.reconcileGen !== gen || st.metricsDirty || st.sig !== sig || st.lastText !== text || editor.value !== text) {
        return;
      }
      const items = st.pendingDeferred;
      st.pendingDeferred = null;
      if (!items || items.length === 0 || !st.lastRows) return;

      // Measure uncached items with DOM mirror after paint.
      const toMeasure = [];
      for (let k = 0; k < items.length; k++) {
        if (!st.cache.has(items[k].s)) toMeasure.push(items[k]);
      }
      if (toMeasure.length > 0) {
        measure(editor, st, style, width, lineHeight, toMeasure, null);
      }

      // Check whether any line's row count actually changed from st.lastRows.
      let changed = false;
      for (let k = 0; k < items.length; k++) {
        const idx = items[k].i;
        const r = st.cache.get(items[k].s);
        if (r !== undefined && idx < st.lastRows.length && st.lastRows[idx] !== r) {
          changed = true;
          break;
        }
      }
      if (!changed) return;

      const nextRows = new Uint32Array(st.lastRows);
      let wrappedCount = st.wrappedCount;
      for (let k = 0; k < items.length; k++) {
        const idx = items[k].i;
        const r = st.cache.get(items[k].s);
        if (r !== undefined && idx < nextRows.length) {
          const prev = nextRows[idx];
          if (prev !== r) {
            if (prev > 1 && r <= 1) wrappedCount--;
            else if (prev <= 1 && r > 1) wrappedCount++;
            nextRows[idx] = r;
          }
        }
      }
      st.lastRows = nextRows;
      st.wrappedCount = wrappedCount;
      if (st.reconcileListeners && text.length <= MAX_CHARS) {
        st.reconcileListeners.forEach(function (fn) {
          try { fn(editor, nextRows); } catch (e) { /* listener error must not break gutter */ }
        });
      }
    }

    if (typeof global.requestAnimationFrame === 'function' && typeof global.setTimeout === 'function') {
      st.reconcileRaf = global.requestAnimationFrame(function () {
        st.reconcileRaf = 0;
        if (st.reconcileGen !== gen) return;
        st.reconcileTimer = global.setTimeout(runReconcile, 0);
      });
    } else if (typeof global.setTimeout === 'function') {
      st.reconcileTimer = global.setTimeout(runReconcile, 0);
    }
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
    const text = editor.value;
    const fontSizeInline = (editor.style && editor.style.fontSize) || '';
    const st = stateOf(editor);
    const limit = (typeof maxChars === 'number' && maxChars > 0) ? maxChars : MAX_CHARS;
    if (limit > st.lastMaxChars) st.lastMaxChars = limit;
    if (typeof text !== 'string' || text.length === 0) {
      cancelPendingReconcile(st);
      st.pendingDeferred = null;
      st.lastText = text;
      st.lastWidth = -1;
      st.lastFontSize = fontSizeInline;
      st.lastRows = null;
      st.unwrappedLines = 0;
      st.lineCheckpoints = null;
      st.wrappedCount = 0;
      return null;
    }
    if (text.length > limit) {
      // If a caller previously requested a higher limit (e.g. exactRowsFor up to
      // CHAR_MIRROR_FULL_LIMIT), let default MAX_CHARS gutter queries return null without
      // discarding the incremental cache for 120k-150k notes.
      if (maxChars === undefined && text.length <= st.lastMaxChars) {
        return null;
      }
      cancelPendingReconcile(st);
      st.pendingDeferred = null;
      st.lastText = text;
      st.lastWidth = -1;
      st.lastFontSize = fontSizeInline;
      st.lastRows = null;
      st.unwrappedLines = 0;
      st.lineCheckpoints = null;
      st.wrappedCount = 0;
      return null;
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
    if (!st.metricsDirty && st.lastText === text && st.lastWidth === width && st.lastFontSize === fontSizeInline) {
      return st.lastRows;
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

    let asciiUnits = units;
    if (contentWidth > 0 && isZeroLetterSpacing(style.letterSpacing)) {
      const ctx = getCanvasCtx();
      if (ctx) {
        ensureCanvasFont(ctx, st, style, sig);
        if (st.isMonospace && st.spaceWidth > 0) {
          const monoUnits = Math.floor((contentWidth - 2) / st.spaceWidth);
          if (monoUnits > asciiUnits) asciiUnits = monoUnits;
        }
      }
    }

    // Incremental path: reuse unchanged prefix/suffix rows when signature and previous state match.
    if (!sigChanged && st.lastText !== null && (st.lastRows !== null || st.unwrappedLines > 0)) {
      const prevTextLen = st.lastText.length;
      const prevTotalLines = st.lastRows !== null ? st.lastRows.length : st.unwrappedLines;
      const diff = diffChangedRangeInternal(st.lastText, text, prevTotalLines, st.lineCheckpoints);
      const changedSlice = text.slice(diff.editStart, diff.nextEditEnd);
      const scan = findLongLines(changedSlice, units, style.tabSizeNum, asciiUnits);
      const newChangedLines = scan.lines;
      const totalLines = diff.startLine + newChangedLines + diff.suffixLineCount;
      const lineDelta = newChangedLines - diff.prevChangedLines;

      if (st.lastRows === null && scan.long.length === 0) {
        cancelPendingReconcile(st);
        st.pendingDeferred = null;
        updateLineCheckpoints(st, text, diff, newChangedLines, text.length - prevTextLen);
        st.lastText = text;
        st.lastWidth = width;
        st.lastFontSize = fontSizeInline;
        st.unwrappedLines = totalLines;
        st.wrappedCount = 0;
        return null;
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

      // Remap any previously pending deferred items outside the edited range so rapid typing
      // elsewhere does not drop reconciliation for an earlier complex line.
      const mergedDeferred = [];
      if (st.pendingDeferred && st.pendingDeferred.length > 0) {
        for (let k = 0; k < st.pendingDeferred.length; k++) {
          const item = st.pendingDeferred[k];
          if (item.i < diff.startLine) {
            mergedDeferred.push(item);
          } else if (item.i >= diff.suffixStartPrev) {
            mergedDeferred.push({ i: item.i + lineDelta, s: item.s });
          }
        }
      }
      for (let k = 0; k < newDeferredLocal.length; k++) {
        mergedDeferred.push({ i: newDeferredLocal[k].i + diff.startLine, s: newDeferredLocal[k].s });
      }

      // Compute updated wrappedCount in O(changed lines).
      let prevChangedWrapped = 0;
      if (st.lastRows !== null) {
        const prevEndLine = Math.min(st.lastRows.length, diff.suffixStartPrev);
        for (let i = diff.startLine; i < prevEndLine; i++) {
          if (st.lastRows[i] > 1) prevChangedWrapped++;
        }
      }
      let newChangedWrapped = 0;
      for (let i = 0; i < newChangedLines; i++) {
        if (changedRows[i] > 1) newChangedWrapped++;
      }
      const wrappedCount = Math.max(0, st.wrappedCount - prevChangedWrapped + newChangedWrapped);

      if (wrappedCount === 0 && mergedDeferred.length === 0 && scan.long.length === 0) {
        cancelPendingReconcile(st);
        st.pendingDeferred = null;
        updateLineCheckpoints(st, text, diff, newChangedLines, text.length - prevTextLen);
        st.lastText = text;
        st.lastWidth = width;
        st.lastFontSize = fontSizeInline;
        st.lastRows = null;
        st.unwrappedLines = totalLines;
        st.wrappedCount = 0;
        return null;
      }

      let result;
      if (st.lastRows !== null && totalLines === st.lastRows.length) {
        let same = true;
        for (let i = 0; i < newChangedLines; i++) {
          if (st.lastRows[diff.startLine + i] !== changedRows[i]) { same = false; break; }
        }
        if (same) {
          result = st.lastRows;
        }
      }
      if (!result) {
        result = new Uint32Array(totalLines);
        if (st.lastRows !== null) {
          if (diff.startLine > 0) result.set(st.lastRows.subarray(0, diff.startLine), 0);
          result.set(changedRows, diff.startLine);
          if (diff.suffixLineCount > 0) {
            result.set(st.lastRows.subarray(diff.suffixStartPrev, diff.suffixStartPrev + diff.suffixLineCount), diff.startLine + newChangedLines);
          }
        } else {
          result.fill(1);
          result.set(changedRows, diff.startLine);
        }
      }

      updateLineCheckpoints(st, text, diff, newChangedLines, text.length - prevTextLen);
      st.lastText = text;
      st.lastWidth = width;
      st.lastFontSize = fontSizeInline;
      st.lastRows = result;
      st.unwrappedLines = 0;
      st.wrappedCount = wrappedCount;

      if (mergedDeferred.length > 0) {
        scheduleReconcile(editor, st, style, width, lineHeight, text, sig, mergedDeferred);
      } else {
        cancelPendingReconcile(st);
        st.pendingDeferred = null;
      }
      return result;
    }

    // Full-scan fallback (first call, signature/width/style change, or previous state was unwrapped).
    cancelPendingReconcile(st);
    st.pendingDeferred = null;
    const scan = findLongLines(text, units, style.tabSizeNum, asciiUnits);
    if (scan.long.length === 0) {
      st.lastText = text;
      st.lastWidth = width;
      st.lastFontSize = fontSizeInline;
      st.lastRows = null;
      st.unwrappedLines = scan.lines;
      st.lineCheckpoints = buildLineCheckpoints(text, 0, 0, null);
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
    const deferred = missing.length
      ? measureLines(editor, st, style, width, contentWidth, lineHeight, sig, missing, rows)
      : [];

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
    st.lastText = text;
    st.lastWidth = width;
    st.lastFontSize = fontSizeInline;
    st.lastRows = result;
    st.lineCheckpoints = buildLineCheckpoints(text, 0, 0, null);
    st.wrappedCount = wrappedCount;

    if (deferred.length > 0) {
      scheduleReconcile(editor, st, style, width, lineHeight, text, sig, deferred);
    }
    return result;
  }

  // Like rowsFor(editor, maxChars), but synchronously reconciles any pending deferred DOM
  // measurements (Canvas-uncertain, CJK Kinsoku, wide-character, or complex-script lines) so
  // callers such as getCharPixelCoords get exact row counts immediately. When `beforeLine` is
  // provided, only deferred lines strictly before `beforeLine` are reconciled synchronously.
  function exactRowsFor(editor, maxChars, beforeLine) {
    const rows = rowsFor(editor, maxChars);
    if (!rows) return null;
    const st = states.get(editor);
    if (!st || !st.pendingDeferred || st.pendingDeferred.length === 0 || !st.lastRows) {
      return rows;
    }

    const filterByLine = typeof beforeLine === 'number';
    const toReconcile = [];
    const remaining = [];
    for (let k = 0; k < st.pendingDeferred.length; k++) {
      const item = st.pendingDeferred[k];
      if (!filterByLine || item.i < beforeLine) toReconcile.push(item);
      else remaining.push(item);
    }
    if (toReconcile.length === 0) return rows;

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

    let changed = false;
    for (let k = 0; k < toReconcile.length; k++) {
      const idx = toReconcile[k].i;
      const r = st.cache.get(toReconcile[k].s);
      if (r !== undefined && idx < st.lastRows.length && st.lastRows[idx] !== r) {
        changed = true;
        break;
      }
    }

    if (changed) {
      const nextRows = new Uint32Array(st.lastRows);
      let wrappedCount = st.wrappedCount;
      for (let k = 0; k < toReconcile.length; k++) {
        const idx = toReconcile[k].i;
        const r = st.cache.get(toReconcile[k].s);
        if (r !== undefined && idx < nextRows.length) {
          const prev = nextRows[idx];
          if (prev !== r) {
            if (prev > 1 && r <= 1) wrappedCount--;
            else if (prev <= 1 && r > 1) wrappedCount++;
            nextRows[idx] = r;
          }
        }
      }
      st.lastRows = nextRows;
      st.wrappedCount = wrappedCount;
      if (st.reconcileListeners && typeof st.lastText === 'string' && st.lastText.length <= MAX_CHARS) {
        st.reconcileListeners.forEach(function (fn) {
          try { fn(editor, nextRows); } catch (e) { /* listener error must not break gutter */ }
        });
      }
    }

    if (remaining.length === 0) {
      cancelPendingReconcile(st);
      st.pendingDeferred = null;
    } else {
      st.pendingDeferred = remaining;
    }

    return st.lastRows;
  }

  function unwrappedLineCount(editor) {
    if (!editor) return 0;
    const st = states.get(editor);
    if (!st || st.lastRows !== null || !(st.unwrappedLines > 0)) return 0;
    return st.lastText === editor.value ? st.unwrappedLines : 0;
  }

  global.LineGutter = {
    rowsFor: rowsFor,
    exactRowsFor: exactRowsFor,
    unwrappedLineCount: unwrappedLineCount,
    gutterBlockText: gutterBlockText,
    invalidate: invalidate,
    onReconcile: onReconcile
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      wrapUnits: wrapUnits,
      findLongLines: findLongLines,
      diffChangedRange: diffChangedRange,
      isComplexLine: isComplexLine,
      isFullwidthCjkCode: isFullwidthCjkCode,
      measureLineCanvas: measureLineCanvas,
      gutterBlockText: gutterBlockText,
      rowsFor: rowsFor,
      exactRowsFor: exactRowsFor,
      unwrappedLineCount: unwrappedLineCount,
      invalidate: invalidate,
      onReconcile: onReconcile
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
