// syki::sok Custom Virtualized Editor Viewport
(function (global) {
  'use strict';

  const _max = Math.max, _min = Math.min, _floor = Math.floor, _round = Math.round;

  const OVERSCAN_LINES = 8;
  const DEFAULT_LINE_HEIGHT = 22.4;
  const DEFAULT_FONT_SIZE = 14;
  const DEFAULT_TAB_SIZE = 4;
  const MAX_WRAP_SLICE_CACHE = 128;
  const MIRROR_FULL_MAX_CHARS = 32768;
  const MIRROR_WINDOW_RADIUS_LINES = 20;
  const MIRROR_MAX_WINDOW_CHARS = 65536;
  const COMPOSITION_RESET_EVENT = 'compositionreset';

  const _tw = (global && global.SykiTextWrap) || (typeof require === 'function' ? require('./text_wrap.js') : null);
  const WIDE_CHARS = _tw.WIDE_CHARS;
  const WIDE_CHARS_TEST = /[\u2E3A\u2E3B\uFB50-\uFDFF\uFE70-\uFEFF]/;
  const isCombiningOrVariationCode = _tw.isCombiningOrVariationCode;
  const isSurrogatePairAt = _tw.isSurrogatePairAt;
  const fallbackGlyphWidth = _tw.fallbackGlyphWidth;
  const scanWrapSegment = _tw.scanWrapSegment;

  function isPureAsciiNoTab(str) {
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 128 || c === 9) return false;
    }
    return true;
  }

  const __perfKb = (typeof global !== 'undefined' && global.__sykiPreload && global.__sykiPreload.perf && global.__sykiPreload.perf.keyboard) || {};
  const LINK_MARK_MAX_CHARS = (__perfKb.linkMarkMaxChars >= 50000 && __perfKb.linkMarkMaxChars <= 150000)
    ? __perfKb.linkMarkMaxChars
    : 150000;

  function normalizeEol(str) {
    if (typeof str !== 'string') str = String(str == null ? '' : str);
    if (str.indexOf('\r') === -1) return str;
    return str.replace(/\r\n?/g, '\n');
  }

  function clamp(n, min, max) {
    if (typeof n !== 'number' || isNaN(n)) return min;
    return n < min ? min : (n > max ? max : n);
  }

  const HIGH_SURROGATE_RE = /[\uD800-\uDBFF]/;
  function countSurrogatePairsInStr(str) {
    if (!str || str.length < 2 || !HIGH_SURROGATE_RE.test(str)) return 0;
    let pairs = 0;
    for (let i = 0; i < str.length - 1; i++) {
      if ((str.charCodeAt(i) & 0xFC00) === 0xD800 && (str.charCodeAt(i + 1) & 0xFC00) === 0xDC00) {
        pairs++;
        i++;
      }
    }
    return pairs;
  }

  const SYNTAX_MARKER_RE = /[<\-!>`~]/;

  class LineBuffer {
    constructor(initialText) {
      this.lines = [''];
      this.lineStarts = [0];
      this._dirtyFrom = 1;
      this.totalLength = 0;
      this._cachedValue = '';
      this._surrogatePairs = 0;
      this.version = 0;
      if (typeof initialText === 'string' && initialText.length > 0) {
        this.setValue(initialText);
      }
    }

    getLineCount() {
      return this.lines.length;
    }

    getLine(index) {
      return index >= 0 && index < this.lines.length ? this.lines[index] : '';
    }

    getValue() {
      if (this._cachedValue === null) {
        this._cachedValue = this.lines.join('\n');
      }
      return this._cachedValue;
    }

    setValue(raw) {
      const text = normalizeEol(raw);
      if (this._cachedValue === text) return false;
      this.lines = text.length === 0 ? [''] : text.split('\n');
      this.totalLength = text.length;
      this._cachedValue = text;
      this._surrogatePairs = -1;
      this.lineStarts.length = this.lines.length;
      this.lineStarts[0] = 0;
      this._dirtyFrom = 1;
      this.version++;
      return true;
    }

    getCharCount() {
      if (this._surrogatePairs < 0) {
        let pairs = 0;
        const lines = this.lines;
        for (let i = 0; i < lines.length; i++) {
          pairs += countSurrogatePairsInStr(lines[i]);
        }
        this._surrogatePairs = pairs;
      }
      return this.totalLength - this._surrogatePairs;
    }

    charAt(index) {
      const idx = _floor(Number(index));
      if (isNaN(idx) || idx < 0 || idx >= this.totalLength) return '';
      if (this._cachedValue !== null) return this._cachedValue.charAt(idx);
      const lc = this.offsetToLineCol(idx);
      const line = this.lines[lc.line];
      return lc.col === line.length ? '\n' : line.charAt(lc.col);
    }

    charCodeAt(index) {
      const idx = _floor(Number(index));
      if (isNaN(idx) || idx < 0 || idx >= this.totalLength) return NaN;
      if (this._cachedValue !== null) return this._cachedValue.charCodeAt(idx);
      const lc = this.offsetToLineCol(idx);
      const line = this.lines[lc.line];
      return lc.col === line.length ? 10 : line.charCodeAt(lc.col);
    }

    _ensureStarts(upToLine) {
      const target = _min(upToLine, this.lines.length - 1);
      if (this._dirtyFrom > target) return;
      const lines = this.lines;
      const starts = this.lineStarts;
      if (starts.length < lines.length) starts.length = lines.length;
      let i = this._dirtyFrom;
      if (i <= 0) {
        starts[0] = 0;
        i = 1;
      }
      let acc = starts[i - 1] + lines[i - 1].length + 1;
      for (; i <= target; i++) {
        starts[i] = acc;
        acc += lines[i].length + 1;
      }
      this._dirtyFrom = target + 1;
    }

    getLineStart(lineIndex) {
      const idx = clamp(lineIndex, 0, this.lines.length - 1);
      this._ensureStarts(idx);
      return this.lineStarts[idx];
    }

    offsetToLineCol(offset) {
      const pos = clamp(_floor(offset), 0, this.totalLength);
      const count = this.lines.length;
      if (count === 1) return { line: 0, col: pos };
      const starts = this.lineStarts;
      if (starts.length < count) starts.length = count;
      let hi = _min(this._dirtyFrom, count) - 1;
      if (hi < 0) {
        starts[0] = 0;
        hi = 0;
      }
      let next = starts[hi] + this.lines[hi].length + 1;
      if (pos >= next) {
        while (++hi < count) {
          starts[hi] = next;
          next += this.lines[hi].length + 1;
          if (pos < next) {
            this._dirtyFrom = hi + 1;
            return { line: hi, col: pos - starts[hi] };
          }
        }
        this._dirtyFrom = count;
        hi = count - 1;
      }
      let lo = 0;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (starts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      return { line: lo, col: pos - starts[lo] };
    }

    lineColToOffset(line, col) {
      const l = clamp(line, 0, this.lines.length - 1);
      const start = this.getLineStart(l);
      const maxCol = this.lines[l].length;
      return start + clamp(col, 0, maxCol);
    }

    replaceRange(start, end, rawReplacement) {
      const s = clamp(_floor(start), 0, this.totalLength);
      const e = clamp(_floor(end), s, this.totalLength);
      const norm = normalizeEol(rawReplacement);
      if (s === e && norm.length === 0) {
        return { startLine: this.offsetToLineCol(s).line, removedLineCount: 0, insertedLineCount: 0, normText: '' };
      }

      const startLC = this.offsetToLineCol(s);
      const endLC = e === s ? startLC : this.offsetToLineCol(e);
      const prefix = this.lines[startLC.line].slice(0, startLC.col);
      const suffix = this.lines[endLC.line].slice(endLC.col);
      const removedLineCount = endLC.line - startLC.line + 1;

      let newLines;
      if (norm.indexOf('\n') === -1) {
        newLines = [prefix + norm + suffix];
      } else {
        const parts = norm.split('\n');
        parts[0] = prefix + parts[0];
        parts[parts.length - 1] = parts[parts.length - 1] + suffix;
        newLines = parts;
      }

      let prevPairs = 0;
      const trackPairs = this._surrogatePairs >= 0;
      if (trackPairs) {
        for (let i = 0; i < removedLineCount; i++) {
          prevPairs += countSurrogatePairsInStr(this.lines[startLC.line + i]);
        }
      }

      if (newLines.length <= 10000) {
        this.lines.splice(startLC.line, removedLineCount, ...newLines);
      } else {
        const head = this.lines.slice(0, startLC.line);
        const tail = this.lines.slice(startLC.line + removedLineCount);
        this.lines = head.concat(newLines, tail);
      }

      if (trackPairs) {
        let nextPairs = 0;
        for (let i = 0; i < newLines.length; i++) {
          nextPairs += countSurrogatePairsInStr(newLines[i]);
        }
        this._surrogatePairs = _max(0, this._surrogatePairs - prevPairs + nextPairs);
      }

      this.totalLength += norm.length - (e - s);
      this._cachedValue = null;
      this.lineStarts.length = this.lines.length;
      if (this._dirtyFrom > startLC.line + 1) {
        this._dirtyFrom = startLC.line + 1;
      }
      this.version++;
      return {
        startLine: startLC.line,
        removedLineCount: removedLineCount,
        insertedLineCount: newLines.length,
        normText: norm
      };
    }

    slice(start, end) {
      const s = clamp(_floor(start), 0, this.totalLength);
      const e = clamp(_floor(end), s, this.totalLength);
      if (s === e) return '';
      if (this._cachedValue !== null) return this._cachedValue.slice(s, e);
      const a = this.offsetToLineCol(s);
      const b = this.offsetToLineCol(e);
      if (a.line === b.line) return this.lines[a.line].slice(a.col, b.col);
      const out = [this.lines[a.line].slice(a.col)];
      for (let i = a.line + 1; i < b.line; i++) out.push(this.lines[i]);
      out.push(this.lines[b.line].slice(0, b.col));
      return out.join('\n');
    }
  }

  function getMeasureCtx() {
    let p = global && global.SykiPlatform;
    if (!p && typeof require === 'function') { try { p = require('./platform.js'); } catch (_) {} }
    return p && typeof p.getMeasureCanvasCtx === 'function' ? p.getMeasureCanvasCtx(global) : null;
  }

  function isWordChar(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return (
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 95 ||
      c >= 0x3040
    );
  }

  let _wordSeg = null, _wordSegCtor = null;
  const WS_ONLY_RE = /^\s+$/;
  const FB_WORD_RE = /\s+|[0-9A-Za-z_]+|[\u3040-\u309F]+|[\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]+|[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u3005\u{20000}-\u{3FFFF}]+|[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]+|[\u{10000}-\u{10FFFF}]/gu;
  function segmentLineWords(line) {
    if (!line) return [];
    const out = [];
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === "function") {
      try {
        if (!_wordSeg || _wordSegCtor !== Intl.Segmenter) {
          _wordSeg = new Intl.Segmenter(undefined, { granularity: 'word' });
          _wordSegCtor = Intl.Segmenter;
        }
        for (const p of _wordSeg.segment(line)) {
          const s = p.segment;
          if (!s) continue;
          const ws = WS_ONLY_RE.test(s);
          const punct = !ws && !p.isWordLike;
          const prev = out.length ? out[out.length - 1] : null;
          if (prev && punct && prev[3] && prev[4] === s[0]) {
            prev[1] = p.index + s.length;
          } else {
            out.push([p.index, p.index + s.length, ws, punct, s[0]]);
          }
        }
        if (out.length) return out;
      } catch (_) { out.length = 0; }
    }
    let last = 0, m;
    FB_WORD_RE.lastIndex = 0;
    while ((m = FB_WORD_RE.exec(line))) {
      if (m.index > last) out.push([last, m.index, false]);
      last = m.index + m[0].length;
      out.push([m.index, last, WS_ONLY_RE.test(m[0])]);
    }
    if (last < line.length) out.push([last, line.length, false]);
    return out;
  }

  function findWordBoundaryLeft(buffer, pos) {
    const p = clamp(_floor(pos), 0, buffer.totalLength);
    if (p <= 0) return 0;
    let lc = buffer.offsetToLineCol(p);
    let li = lc.line;
    let col = lc.col;
    while (li >= 0) {
      const line = buffer.getLine(li);
      const ls = buffer.getLineStart(li);
      const segs = segmentLineWords(line);
      let i = segs.length - 1;
      while (i >= 0 && segs[i][0] >= col) i--;
      while (i >= 0 && segs[i][2]) i--;
      if (i >= 0) return ls + segs[i][0];
      if (li === 0) return 0;
      li--;
      col = buffer.getLine(li).length;
    }
    return 0;
  }

  function findWordBoundaryRight(buffer, pos) {
    const len = buffer.totalLength;
    const p = clamp(_floor(pos), 0, len);
    if (p >= len) return len;
    const lineCount = buffer.getLineCount();
    let lc = buffer.offsetToLineCol(p);
    let li = lc.line;
    let col = lc.col;
    while (li < lineCount) {
      const line = buffer.getLine(li);
      const ls = buffer.getLineStart(li);
      const segs = segmentLineWords(line);
      let i = 0;
      while (i < segs.length && segs[i][1] <= col) i++;
      while (i < segs.length && segs[i][2]) i++;
      if (i < segs.length) return ls + segs[i][1];
      if (li + 1 >= lineCount) return len;
      li++;
      col = 0;
    }
    return len;
  }

  function findWordRangeAt(buffer, pos) {
    const lc = buffer.offsetToLineCol(clamp(_floor(pos), 0, buffer.totalLength));
    const line = buffer.getLine(lc.line), ls = buffer.getLineStart(lc.line);
    if (!line.length) return { start: ls, end: ls };
    const segs = segmentLineWords(line);
    if (!segs.length) return { start: ls, end: ls + line.length };
    let i = segs.length - 1;
    if (lc.col < line.length) {
      i = 0;
      while (i < segs.length - 1 && segs[i][1] <= lc.col) i++;
    }
    let lo = i, hi = i;
    if (segs[i][2]) {
      while (lo > 0 && segs[lo - 1][2]) lo--;
      while (hi + 1 < segs.length && segs[hi + 1][2]) hi++;
    }
    return { start: ls + segs[lo][0], end: ls + segs[hi][1] };
  }

  class ViewportRenderer {
    constructor() { this.linePool = []; this.activeLines = new Map(); this.freeLines = []; }
    getRenderedLineEl(i) { return this.activeLines.get(i) || null; }
    getRenderedLineIndices() { return Array.from(this.activeLines.keys()); }
    destroy() { this.activeLines.clear(); this.freeLines.length = 0; }
  }
  class SelectionOverlay {
    constructor() { this.selPool = []; }
    destroy() { this.selPool.length = 0; }
  }
  class FindOverlay {
    constructor() { this.findPool = []; this.matches = []; this.activeIndex = -1; this.range = null; }
    setMatches(r, i) { this.matches = Array.isArray(r) ? r : []; this.activeIndex = typeof i === 'number' && i >= 0 && i < this.matches.length ? _floor(i) : -1; }
    resolveLineEl(v, l) { return v ? v.getRenderedLineEl(l) : null; }
    destroy() { this.findPool.length = 0; this.matches = []; this.activeIndex = -1; this.range = null; }
  }
  class InputSink {
    constructor(el) { this.inputEl = el; }
    destroy() { this.inputEl = null; }
  }

  class VirtualEditorInstance {
    constructor(host, inputEl, options) {
      this.host = host;
      this.inputEl = inputEl;
      this.options = options || {};
      this.doc = host.ownerDocument || global.document;
      this.win = (this.doc && this.doc.defaultView) || global;

      this.buffer = new LineBuffer(this.options.initialValue || '');
      this._selStart = 0;
      this._selEnd = 0;
      this._selDir = 'none';
      this._desiredCol = -1;
      this._desiredX = -1;
      this._focused = false;
      this._disabled = !!this.options.disabled;
      this._readOnly = !!this.options.readOnly;
      this._placeholder = String(this.options.placeholder || '');

      this._isComposing = false;
      this._compStart = 0;
      this._compEnd = 0;
      this._compText = '';
      this._compPrefixLen = 0;
      this._compSuffixLen = 0;
      this._compDedupActive = false;
      this._compDedupText = '';
      this._compDedupToken = 0;

      this._mirrorStart = 0;
      this._mirrorEnd = 0;
      this._mirrorText = '';
      this._mirrorSelStart = 0;
      this._mirrorSelEnd = 0;
      this._mirrorSelDir = 'none';
      this._mirrorDirty = false;

      this._metricsValid = false;
      this._metricsRevision = 0;
      this._rowsRevision = 0;
      this._lineHeight = DEFAULT_LINE_HEIGHT;
      this._fontSize = DEFAULT_FONT_SIZE;
      this._fontSpec = '400 14px monospace';
      this._charWidth = 8.4;
      this._isMonospace = false;
      this._tabSize = DEFAULT_TAB_SIZE;
      this._padTop = 0;
      this._padBottom = 0;
      this._padLeft = 0;
      this._padRight = 0;
      this._clientWidth = 0;
      this._clientHeight = 0;

      this._rows = null;         // Uint32Array | null (null => all lines are 1 visual row)
      this._br = null;
      this._rowOffsets = null;   // Int32Array | null (visual row index of start of each logical line)
      this._totalRows = this.buffer.getLineCount();
      this._rowsVersion = -1;
      this._rowsWidth = -1;
      this._crd = false;
      this._crl = -1;
      this._cre = -1;
      this._crc = 0;
      this._lastSpacerHeight = -1;
      this._wrapSliceCache = new Map();
      this._wrapSliceKey = '';
      this._reconcileBound = false;
      this._destroyed = false;

      this.viewport = new ViewportRenderer();
      this.selectionOverlay = new SelectionOverlay();
      this.findOverlay = new FindOverlay();
      this.inputSink = new InputSink(inputEl);
      this._linePool = this.viewport.linePool;
      this._activeLines = this.viewport.activeLines;
      this._freeLines = this.viewport.freeLines;
      this._selPool = this.selectionOverlay.selPool;
      this._findPool = this.findOverlay.findPool;
      this._findMatches = this.findOverlay.matches;
      this._findActiveIndex = this.findOverlay.activeIndex;
      this._viewportListeners = new Set();
      this._viewportState = null;
      this._linkMarkVersion = 0;
      this._rafId = 0;
      this._dirty = true;
      this._dirtyRows = true;
      this._pendingScrollTop = null;
      this._pendingEnsureCaret = false;
      this._cachedScrollTop = 0;
      this._scrollTopSynced = false;
      this._lastEdit = null;
      this._lastEditConsumed = true;
      this._estRows = null;
      this._estMeta = null;
      this._estDirtyLine = -2;
      this._estPatch = null;
      this._gPatch = null;
      this._gActive = false;
      this._roDirty = 0;
      this._syntaxVersion = 0;
      this._lineStructureVersion = 0;
      this._dragging = false;
      this._dragAnchor = 0;
      this._dragClientX = 0;
      this._dragClientY = 0;
      this._dragScrollRafId = 0;

      this._buildDom();
      this.inputEl.disabled = this._disabled;
      this.inputEl.readOnly = this._readOnly;
      this._syncMirror(true);
      this._bindEvents();
      this._installFacade();
      this.scheduleRender();
    }

    _buildDom() {
      const mk = (cls) => {
        const el = this.doc.createElement('div');
        el.className = 'syki-ve-' + cls;
        el.setAttribute('aria-hidden', 'true');
        this.host.appendChild(el);
        return el;
      };
      this.spacerEl = mk('spacer');
      this.findLayerEl = mk('find-matches');
      this.selLayerEl = mk('selection');
      this.linesEl = mk('lines');
      this.caretEl = mk('caret');
      this.placeholderEl = mk('placeholder');
      this.placeholderEl.textContent = this._placeholder;
      this._shadowRoot = null;
      this.host.appendChild(this.inputEl);
    }

    _deferMirror() {
      this._mirrorDirty = true;
      this.scheduleRender();
    }

    _syncMirror(force) {
      this._mirrorDirty = false;
      if (!this.inputEl || this._isComposing) return;
      const totalLen = this.buffer.totalLength;
      let winStart = 0;
      let winEnd = totalLen;
      let text = '';

      if (totalLen <= MIRROR_FULL_MAX_CHARS) {
        text = totalLen > 0 ? this.buffer.slice(0, totalLen) : '';
      } else {
        const caretOffset = this._selDir === 'backward' ? this._selStart : this._selEnd;
        const caretLC = this.buffer.offsetToLineCol(caretOffset);
        const lineCount = this.buffer.getLineCount();
        const firstL = _max(0, caretLC.line - MIRROR_WINDOW_RADIUS_LINES);
        const lastL = _min(lineCount - 1, caretLC.line + MIRROR_WINDOW_RADIUS_LINES);
        winStart = this.buffer.getLineStart(firstL);
        winEnd = this.buffer.getLineStart(lastL) + this.buffer.getLine(lastL).length;
        if (winEnd - winStart > MIRROR_MAX_WINDOW_CHARS) {
          const half = MIRROR_FULL_MAX_CHARS >> 1;
          winStart = _max(0, caretOffset - half);
          winEnd = _min(totalLen, caretOffset + half);
          if (winStart > 0) {
            const c = this.buffer.charCodeAt(winStart);
            if (c >= 0xDC00 && c <= 0xDFFF) winStart--;
          }
          if (winEnd < totalLen && winEnd > 0) {
            const c = this.buffer.charCodeAt(winEnd - 1);
            if (c >= 0xD800 && c <= 0xDBFF) winEnd++;
          }
        }
        text = this.buffer.slice(winStart, winEnd);
      }

      const localStart = clamp(this._selStart - winStart, 0, text.length);
      const localEnd = clamp(this._selEnd - winStart, localStart, text.length);
      const localDir = (this._selDir === 'forward' || this._selDir === 'backward') ? this._selDir : 'none';

      let valueChanged = false;
      if (force || this.inputEl.value !== text) {
        this.inputEl.value = text;
        valueChanged = true;
      }

      const needSelSync =
        valueChanged ||
        force ||
        this.inputEl.selectionStart !== localStart ||
        this.inputEl.selectionEnd !== localEnd ||
        (this.inputEl.selectionDirection || 'none') !== localDir;

      if (needSelSync) {
        if (typeof this.inputEl.setSelectionRange === 'function') {
          try {
            this.inputEl.setSelectionRange(localStart, localEnd, localDir);
          } catch (_) {
            try {
              this.inputEl.selectionStart = localStart;
              this.inputEl.selectionEnd = localEnd;
            } catch (__) {}
          }
        } else {
          this.inputEl.selectionStart = localStart;
          this.inputEl.selectionEnd = localEnd;
          this.inputEl.selectionDirection = localDir;
        }
      }

      this._mirrorStart = winStart;
      this._mirrorEnd = winEnd;
      this._mirrorText = text;
      this._mirrorSelStart = localStart;
      this._mirrorSelEnd = localEnd;
      this._mirrorSelDir = localDir;
    }

    _extractCompTextFromInput() {
      const raw = normalizeEol(this.inputEl ? (this.inputEl.value || '') : '');
      const prefixLen = clamp(this._compPrefixLen, 0, raw.length);
      const suffixLen = clamp(this._compSuffixLen, 0, raw.length - prefixLen);
      return raw.slice(prefixLen, raw.length - suffixLen);
    }

    _diffMirrorInput(nextRaw) {
      const prev = this._mirrorText;
      const next = normalizeEol(nextRaw);
      if (next === prev) return null;

      const selS = clamp(this._mirrorSelStart, 0, prev.length);
      const selE = clamp(this._mirrorSelEnd, selS, prev.length);
      const crossWindowSel =
        this._selStart < this._selEnd &&
        (this._selStart < this._mirrorStart || this._selEnd > this._mirrorEnd);
      const suffixLen = prev.length - selE;
      if (
        next.length >= selS + suffixLen &&
        next.slice(0, selS) === prev.slice(0, selS) &&
        (suffixLen === 0 || next.slice(next.length - suffixLen) === prev.slice(selE))
      ) {
        let start = this._mirrorStart + selS;
        let end = this._mirrorStart + selE;
        if (crossWindowSel) {
          start = _min(this._selStart, start);
          end = _max(this._selEnd, end);
        }
        return {
          start,
          end,
          inserted: next.slice(selS, next.length - suffixLen)
        };
      }

      const minLen = _min(prev.length, next.length);
      let prefix = 0;
      while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
        prefix++;
      }
      let suffix = 0;
      const maxSuffix = minLen - prefix;
      while (
        suffix < maxSuffix &&
        prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
      ) {
        suffix++;
      }

      const localCaret = (this.inputEl && typeof this.inputEl.selectionEnd === 'number')
        ? this.inputEl.selectionEnd
        : -1;
      if (localCaret >= 0 && localCaret < prefix) {
        const shift = prefix - localCaret;
        if (
          next.length - suffix - shift >= 0 &&
          prev.slice(localCaret, prefix) === next.slice(next.length - suffix - shift, next.length - suffix)
        ) {
          prefix -= shift;
          suffix += shift;
        }
      }

      let diffLocalEnd = prev.length - suffix;
      let start = this._mirrorStart + prefix;
      let end = this._mirrorStart + diffLocalEnd;
      if (crossWindowSel && prefix <= selE && diffLocalEnd >= selS) {
        if (this._selStart < this._mirrorStart) {
          prefix = _min(prefix, selS);
        }
        if (this._selEnd > this._mirrorEnd) {
          suffix = _min(suffix, prev.length - selE);
          diffLocalEnd = prev.length - suffix;
        }
        start = _min(this._selStart, this._mirrorStart + prefix);
        end = _max(this._selEnd, this._mirrorStart + diffLocalEnd);
      }

      return {
        start,
        end,
        inserted: next.slice(prefix, next.length - suffix)
      };
    }

    _readMetrics() {
      if (this._metricsValid) return;
      const host = this.host;
      let cs = null;
      try {
        if (typeof this.win.getComputedStyle === 'function') {
          cs = this.win.getComputedStyle(host);
        }
      } catch (_) {
        cs = null;
      }
      const fs = cs ? (parseFloat(cs.fontSize) || DEFAULT_FONT_SIZE) : DEFAULT_FONT_SIZE;
      const lhRaw = cs && cs.lineHeight;
      const lhRawNum = (lhRaw && /px$/.test(lhRaw)) ? (parseFloat(lhRaw) || fs * 1.6) : (fs * 1.6);
      const lh = lhRawNum > 0 ? (_floor(lhRawNum * 64) / 64) : DEFAULT_LINE_HEIGHT;
      this._fontSize = fs;
      this._lineHeight = lh > 0 ? lh : DEFAULT_LINE_HEIGHT;
      this._padTop = cs ? (parseFloat(cs.paddingTop) || 0) : 0;
      this._padBottom = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
      this._padLeft = cs ? (parseFloat(cs.paddingLeft) || 0) : 0;
      this._padRight = cs ? (parseFloat(cs.paddingRight) || 0) : 0;
      this._tabSize = cs ? (parseInt(cs.tabSize, 10) || DEFAULT_TAB_SIZE) : DEFAULT_TAB_SIZE;
      const fontStyle = (cs && cs.fontStyle) || 'normal';
      const fontWeight = (cs && cs.fontWeight) || '400';
      const fontFamily = (cs && cs.fontFamily) || 'monospace';
      this._fontSpec = fontStyle + ' ' + fontWeight + ' ' + fs + 'px ' + fontFamily;

      const ctx = getMeasureCtx();
      if (ctx) {
        if (ctx.font !== this._fontSpec) ctx.font = this._fontSpec;
        const w = ctx.measureText(' ').width;
        this._charWidth = w > 0 ? w : fs * 0.6;
        const iw = ctx.measureText('i').width;
        const mw = ctx.measureText('m').width;
        this._isMonospace = w > 0 && Math.abs(iw - w) < 0.01 && Math.abs(mw - w) < 0.01;
      } else {
        this._charWidth = fs * 0.6;
        this._isMonospace = false;
      }

      this._clientWidth = host.clientWidth || 0;
      this._clientHeight = host.clientHeight || 0;
      if (!this._scrollTopSynced) {
        this._cachedScrollTop = this._getNativeScrollTop();
        this._scrollTopSynced = true;
      }
      this._metricsValid = true;
    }

    invalidateMetrics() {
      this._metricsValid = false;
      this._metricsRevision = (this._metricsRevision || 0) + 1;
      this._dirtyRows = true;
      this._lastSpacerHeight = -1;
      this._estDirtyLine = -2;
      this._estPatch = null;
      this._gPatch = null;
      this._roDirty = 0;
      this._scrollTopSynced = false;
      this._wrapSliceCache.clear();
      this._wrapSliceKey = '';
      this.scheduleRender();
    }

    _getContentWidth() {
      if (!(this._clientWidth > 0)) return 0;
      return _max(1, this._clientWidth - this._padLeft - this._padRight);
    }

    _estimateSingleLineRows(line, contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, wrapBudget) {
      const len = line.length;
      if (len === 0) return 1;
      if (!(len > maxSafeChars || line.indexOf('\t') !== -1 || WIDE_CHARS_TEST.test(line))) return 1;
      if (useFastEstimate) {
        let estW = 0;
        for (let j = 0; j < len; ) {
          const c = line.charCodeAt(j);
          if (c === 9) {
            estW = (_floor((estW + 1e-6) / tabPx) + 1) * tabPx;
            j++;
          } else {
            const step = isSurrogatePairAt(line, j, len) ? 2 : 1;
            const cp = step === 2 ? line.codePointAt(j) : c;
            estW += fallbackGlyphWidth(cp, step, this._fontSize, avgCharW);
            j += step;
          }
        }
        return estW > contentWidth ? _max(2, Math.ceil(estW / wrapBudget)) : 1;
      }
      return this._getLineWrapSlices(line, contentWidth).length;
    }

    _estimateWrappedRows(contentWidth) {
      const lines = this.buffer.lines;
      const lineCount = lines.length;
      if (!(contentWidth > 0) || lineCount === 0) return null;
      const avgCharW = this._charWidth > 0 ? this._charWidth : (this._fontSize * 0.6);
      const maxCharW = _max(this._fontSize * 1.15, avgCharW);
      const maxSafeChars = _max(1, _floor(contentWidth / maxCharW));
      const useFastEstimate = this.buffer.totalLength > 150000;
      const tabPx = this._tabSize * avgCharW;
      const wrapBudget = _max(1, contentWidth * 0.94);

      const meta = this._estMeta;
      const baseMetaMatch = meta &&
        meta.contentWidth === contentWidth &&
        meta.avgCharW === avgCharW &&
        meta.maxSafeChars === maxSafeChars &&
        meta.useFastEstimate === useFastEstimate &&
        meta.tabPx === tabPx;

      if (baseMetaMatch && this._estDirtyLine === -3 && this._estPatch) {
        const p = this._estPatch;
        if (meta.lineCount - p.removedLineCount + p.insertedLineCount === lineCount) {
          this._estPatch = null;
          this._estDirtyLine = -1;
          const oldLen = meta.lineCount;
          const nextRows = new Uint32Array(lineCount);
          const tailOldStart = p.startLine + p.removedLineCount;
          const tailNewStart = p.startLine + p.insertedLineCount;
          const oldRows = this._estRows;
          let anyWrapped = false;
          if (oldRows) {
            if (p.startLine > 0) nextRows.set(oldRows.subarray(0, p.startLine), 0);
            if (tailOldStart < oldLen) nextRows.set(oldRows.subarray(tailOldStart, oldLen), tailNewStart);
            for (let i = 0; i < p.startLine; i++) {
              if (nextRows[i] > 1) { anyWrapped = true; break; }
            }
            if (!anyWrapped) {
              for (let i = tailNewStart; i < lineCount; i++) {
                if (nextRows[i] > 1) { anyWrapped = true; break; }
              }
            }
          } else {
            nextRows.fill(1, 0, p.startLine);
            if (tailNewStart < lineCount) nextRows.fill(1, tailNewStart, lineCount);
          }
          for (let i = 0; i < p.insertedLineCount; i++) {
            const idx = p.startLine + i;
            const r = this._estimateSingleLineRows(lines[idx], contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, wrapBudget);
            nextRows[idx] = r;
            if (r > 1) anyWrapped = true;
          }
          this._estRows = anyWrapped ? nextRows : null;
          this._estMeta = { lineCount, contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, candIndices: null, candMinSafe: 0 };
          return this._estRows;
        }
      }

      if (
        meta &&
        meta.lineCount === lineCount &&
        meta.avgCharW === avgCharW &&
        meta.useFastEstimate === useFastEstimate &&
        meta.tabPx === tabPx &&
        meta.contentWidth !== contentWidth &&
        this._estDirtyLine === -1 &&
        meta.candIndices &&
        maxSafeChars >= meta.candMinSafe
      ) {
        const cands = meta.candIndices;
        let rows = this._estRows;
        if (rows) rows.fill(1);
        let anyWrapped = false;
        for (let k = 0, cn = cands.length; k < cn; k++) {
          const i = cands[k];
          const r = this._estimateSingleLineRows(lines[i], contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, wrapBudget);
          if (r > 1) {
            if (!rows) {
              rows = new Uint32Array(lineCount);
              rows.fill(1);
            }
            rows[i] = r;
            anyWrapped = true;
          }
        }
        this._estRows = anyWrapped ? rows : null;
        this._estMeta = { lineCount, contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, candIndices: cands, candMinSafe: meta.candMinSafe };
        return this._estRows;
      }

      const metaMatch = baseMetaMatch && meta.lineCount === lineCount;

      if (metaMatch && this._estDirtyLine === -1) {
        return this._estRows;
      }
      if (metaMatch && this._estDirtyLine >= 0 && this._estDirtyLine < lineCount) {
        const li = this._estDirtyLine;
        const r = this._estimateSingleLineRows(lines[li], contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, wrapBudget);
        this._estDirtyLine = -1;
        meta.candIndices = null;
        meta.candMinSafe = 0;
        if (r > 1) {
          if (!this._estRows) {
            this._estRows = new Uint32Array(lineCount);
            this._estRows.fill(1);
          }
          this._estRows[li] = r;
          return this._estRows;
        }
        if (this._estRows && this._estRows[li] !== 1) {
          this._estRows[li] = 1;
          for (let i = 0; i < lineCount; i++) {
            if (this._estRows[i] > 1) return this._estRows;
          }
          this._estRows = null;
        }
        return this._estRows;
      }

      let rows = null;
      let anyWrapped = false;
      const trackCands = useFastEstimate && lineCount >= 1000;
      const candMinSafe = trackCands ? _max(1, maxSafeChars - 8) : 0;
      const candLimit = trackCands ? _floor(lineCount * 0.4) : 0;
      let candArr = trackCands ? [] : null;
      for (let i = 0; i < lineCount; i++) {
        const line = lines[i];
        const len = line.length;
        const mayWrapNow = len > 0 && (len > maxSafeChars || line.indexOf('\t') !== -1 || WIDE_CHARS_TEST.test(line));
        if (candArr && (mayWrapNow || len > candMinSafe)) {
          if (candArr.length < candLimit) candArr.push(i);
          else candArr = null;
        }
        const r = mayWrapNow ? this._estimateSingleLineRows(line, contentWidth, avgCharW, maxSafeChars, useFastEstimate, tabPx, wrapBudget) : 1;
        if (r > 1) {
          if (!rows) {
            rows = new Uint32Array(lineCount);
            rows.fill(1, 0, i);
          }
          rows[i] = r;
          anyWrapped = true;
        } else if (rows) {
          rows[i] = 1;
        }
      }
      this._estRows = anyWrapped ? rows : null;
      this._estMeta = {
        lineCount,
        contentWidth,
        avgCharW,
        maxSafeChars,
        useFastEstimate,
        tabPx,
        candIndices: candArr ? Uint32Array.from(candArr) : null,
        candMinSafe: candArr ? candMinSafe : 0
      };
      this._estDirtyLine = -1;
      return this._estRows;
    }

    getViewportState() {
      return this._viewportState;
    }

    onViewportChange(fn) {
      if (typeof fn === 'function') this._viewportListeners.add(fn);
    }

    offViewportChange(fn) {
      if (typeof fn === 'function') this._viewportListeners.delete(fn);
    }

    refreshLinks() {
      this._linkMarkVersion++;
      this.scheduleRender();
    }

    getVisibleLinkSpans() {
      const out = [];
      this._activeLines.forEach((el) => {
        if (!el._hidden && el._linkSpans && el._linkSpans.length > 0) {
          for (let i = 0; i < el._linkSpans.length; i++) {
            out.push(el._linkSpans[i]);
          }
        }
      });
      return out;
    }

    _acquireLineEl() {
      if (this._freeLines.length > 0) {
        return this._freeLines.pop();
      }
      const el = this.doc.createElement('div');
      el.className = 'syki-ve-line';
      el._lastText = null;
      el._hadComp = false;
      el._hadLinks = false;
      el._linkSpans = null;
      el._linkVersion = -1;
      el._lineIdx = -1;
      el._hidden = false;
      this._linePool.push(el);
      return el;
    }

    _renderLineContent(el, lineIdx, text, isCompLine, compLC, compEndLC, allowLinks) {
      if (isCompLine) {
        const before = text.slice(0, compLC.col);
        const after = compEndLC
          ? (compEndLC.line === lineIdx ? text.slice(compEndLC.col) : this.buffer.getLine(compEndLC.line).slice(compEndLC.col))
          : '';
        el.textContent = '';
        if (before) el.appendChild(this.doc.createTextNode(before));
        const span = this.doc.createElement('span');
        span.className = 'syki-ve-comp';
        span.textContent = this._compText;
        el.appendChild(span);
        if (after) el.appendChild(this.doc.createTextNode(after));
        el._lastText = null;
        el._hadComp = true;
        el._hadLinks = false;
        el._linkSpans = null;
        el._linkVersion = -1;
        return;
      }

      const targetLinkVersion = allowLinks ? this._linkMarkVersion : -2;
      if (!el._hadComp && el._lastText === text && el._linkVersion === targetLinkVersion) {
        return;
      }

      if (
        allowLinks &&
        (text.indexOf('](') !== -1 || text.indexOf('://') !== -1) &&
        global.FileAnchor &&
        typeof global.FileAnchor.scanLinks === 'function' &&
        typeof global.FileAnchor.segmentText === 'function'
      ) {
        const links = global.FileAnchor.scanLinks(text);
        if (links && links.length > 0) {
          const parts = global.FileAnchor.segmentText(text, links);
          const useFrag = typeof this.doc.createDocumentFragment === 'function';
          const container = useFrag ? this.doc.createDocumentFragment() : el;
          const spans = [];
          if (!useFrag) el.textContent = '';
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (part.link < 0) {
              container.appendChild(this.doc.createTextNode(part.text));
              continue;
            }
            const link = links[part.link];
            const span = this.doc.createElement('span');
            span.className = link.isImage && !link.remote ? 'lnk lnk-img' : 'lnk';
            span.textContent = part.text;
            container.appendChild(span);
            spans.push({ el: span, link: link, lineIdx: lineIdx });
          }
          if (useFrag) {
            el.textContent = '';
            el.appendChild(container);
          }
          el._lastText = text;
          el._hadComp = false;
          el._hadLinks = true;
          el._linkSpans = spans;
          el._linkVersion = targetLinkVersion;
          return;
        }
      }

      const display = text.length === 0 ? '\u200b' : text;
      if (
        !el._hadComp &&
        !el._hadLinks &&
        el.firstChild &&
        el.firstChild.nodeType === 3 &&
        el.childNodes &&
        el.childNodes.length === 1
      ) {
        if (el.firstChild.nodeValue !== display) {
          el.firstChild.nodeValue = display;
        }
      } else {
        el.textContent = display;
      }
      el._lastText = text;
      el._hadComp = false;
      el._hadLinks = false;
      el._linkSpans = null;
      el._linkVersion = targetLinkVersion;
    }

    _cState() {
      const s = this.buffer.offsetToLineCol(this._compStart);
      const e = this.buffer.offsetToLineCol(this._compEnd);
      const t = this.buffer.getLine(s.line);
      const endLine = e ? e.line : s.line;
      const tail = e ? (e.line === s.line ? t.slice(e.col) : this.buffer.getLine(e.line).slice(e.col)) : '';
      return {
        line: s.line,
        endLine: endLine,
        endCol: s.col + this._compText.length,
        text: t.slice(0, s.col) + this._compText + tail
      };
    }

    _syncRowLayout() {
      const lineCount = this.buffer.getLineCount();
      const needBase = this._dirtyRows || this._rowsVersion !== this.buffer.version || this._rowsWidth !== this._clientWidth;
      if (!needBase && !this._crd) return;

      let baseRows;
      let skipSame = false;
      const prevCompLine = this._crl;
      const wasCompActive = prevCompLine >= 0;

      if (needBase) {
        const widthChanged = this._rowsWidth !== this._clientWidth;
        if (widthChanged) this._roDirty = 0;
        if (wasCompActive) this._roDirty = _min(this._roDirty, prevCompLine);
        this._rowsVersion = this.buffer.version;
        this._rowsWidth = this._clientWidth;
        this._dirtyRows = false;

        const lg = global.LineGutter;
        baseRows = null;
        let fromLg = false;
        if (this.buffer.totalLength <= 150000) {
          if (this._clientWidth > 0 && lg && typeof lg.rowsFor === 'function') {
            if (!this._reconcileBound && typeof lg.onReconcile === 'function') {
              this._reconcileBound = true;
              lg.onReconcile(this.host, () => {
                if (this._destroyed) return;
                this._dirtyRows = true;
                this._rowsRevision = (this._rowsRevision || 0) + 1;
                this._gPatch = null;
                this._roDirty = 0;
                this._wrapSliceCache.clear();
                this.scheduleRender();
              });
            }
            try {
              this._gActive = true;
              const computed = lg.rowsFor(this.host, 150000);
              if (computed && computed.length === lineCount) {
                baseRows = computed;
                fromLg = true;
              }
            } catch (_) {
              baseRows = null;
            }
          }
        } else {
          this._gPatch = null;
          if (this._gActive && lg && typeof lg.rowsFor === 'function') {
            this._gActive = false;
            try { lg.rowsFor(this.host, 150000); } catch (_) { /* ignore */ }
          }
        }

        if (!baseRows) {
          const cw = this._getContentWidth();
          if (cw > 0) baseRows = this._estimateWrappedRows(cw);
        }
        this._br = baseRows;
        skipSame = fromLg && !widthChanged && !wasCompActive;
      } else {
        baseRows = (this._br && this._br.length === lineCount) ? this._br : null;
      }

      this._crd = false;
      let rows = baseRows;
      if (this._isComposing) {
        const c = this._cState();
        const cw = this._getContentWidth();
        const cr = cw > 0 ? this._getLineWrapSlices(c.text, cw).length : 1;
        const hasMultiLine = c.endLine > c.line;
        if (cr !== (baseRows ? (baseRows[c.line] || 1) : 1) || hasMultiLine) {
          if (!needBase && prevCompLine === c.line && this._cre === c.endLine && this._crc === cr) return;
          this._roDirty = _min(this._roDirty, wasCompActive ? _min(prevCompLine, c.line) : c.line);
          rows = baseRows ? new Uint32Array(baseRows) : new Uint32Array(lineCount).fill(1);
          rows[c.line] = cr;
          for (let i = c.line + 1; i <= c.endLine && i < lineCount; i++) {
            rows[i] = 0;
          }
          this._crl = c.line;
          this._cre = c.endLine;
          this._crc = cr;
          skipSame = false;
        }
      }
      if (rows === baseRows) {
        if (!needBase && !wasCompActive) return;
        if (wasCompActive) this._roDirty = _min(this._roDirty, prevCompLine);
        this._crl = -1;
        this._cre = -1;
        this._crc = 0;
      }

      this._rowsRevision = (this._rowsRevision || 0) + 1;
      if (!rows) {
        this._rows = null;
        this._rowOffsets = null;
        this._totalRows = lineCount;
        this._roDirty = 0;
        return;
      }

      const prevRows = this._rows;
      this._rows = rows;
      let offsets = this._rowOffsets;
      if (skipSame && rows === prevRows && offsets && offsets.length === lineCount) {
        this._roDirty = lineCount;
        return;
      }
      let startIdx = 0;
      const dirtyFrom = this._roDirty;
      if (!offsets || offsets.length !== lineCount) {
        const prevOffsets = offsets;
        offsets = new Int32Array(lineCount);
        if (prevOffsets && dirtyFrom > 0 && dirtyFrom <= prevOffsets.length && dirtyFrom <= lineCount) {
          offsets.set(prevOffsets.subarray(0, dirtyFrom), 0);
          startIdx = dirtyFrom;
        }
        this._rowOffsets = offsets;
      } else if (dirtyFrom > 0) {
        startIdx = dirtyFrom < lineCount ? dirtyFrom : lineCount;
      }
      const prevRow = startIdx > 0 ? rows[startIdx - 1] : 0;
      let acc = startIdx > 0 ? (offsets[startIdx - 1] + (typeof prevRow === 'number' ? prevRow : 1)) : 0;
      for (let i = startIdx; i < lineCount; i++) {
        offsets[i] = acc;
        const r = rows[i];
        acc += typeof r === 'number' ? r : 1;
      }
      this._totalRows = acc;
      this._roDirty = lineCount;
    }

    _lineTopPx(lineIndex) {
      const l = clamp(lineIndex, 0, this.buffer.getLineCount() - 1);
      const row = this._rowOffsets ? this._rowOffsets[l] : l;
      return row * this._lineHeight;
    }

    getLineTopPx(lineIndex) {
      if (this._metricsValid && this.host) {
        const curWidth = this.host.clientWidth || 0;
        if (curWidth !== this._clientWidth) {
          this._clientWidth = curWidth;
          this._dirtyRows = true;
        }
      }
      this._readMetrics();
      this._syncRowLayout();
      return this._lineTopPx(lineIndex);
    }

    getLayoutRevision() {
      return (this._metricsRevision || 0) + ':' + (this._rowsRevision || 0) + ':' + this.buffer.version + ':' + this._lineHeight + ':' + this._rowsWidth;
    }

    _lineRowCount(lineIndex) {
      if (this._rows && lineIndex >= 0 && lineIndex < this._rows.length) {
        const r = this._rows[lineIndex];
        return typeof r === 'number' ? r : 1;
      }
      return 1;
    }

    _visualRowToLine(targetRow) {
      const count = this.buffer.getLineCount();
      if (count <= 1) return 0;
      const r = clamp(_floor(targetRow), 0, _max(0, this._totalRows - 1));
      if (!this._rowOffsets) return clamp(r, 0, count - 1);
      const offsets = this._rowOffsets;
      let lo = 0;
      let hi = count - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (offsets[mid] <= r) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    }

    _measurePrefixWidth(lineText, col) {
      if (col <= 0 || !lineText) return 0;
      const sub = col >= lineText.length ? lineText : lineText.slice(0, col);
      if (this._isMonospace && this._charWidth > 0 && isPureAsciiNoTab(sub)) {
        return sub.length * this._charWidth;
      }
      const ctx = getMeasureCtx();
      if (!ctx) {
        let w = 0;
        const tabPx = this._tabSize * this._charWidth;
        for (let i = 0; i < sub.length; ) {
          const c = sub.charCodeAt(i);
          if (c === 9) {
            w = (_floor((w + 1e-6) / tabPx) + 1) * tabPx;
            i++;
          } else {
            const step = isSurrogatePairAt(sub, i, sub.length) ? 2 : 1;
            const cp = step === 2 ? sub.codePointAt(i) : c;
            w += fallbackGlyphWidth(cp, step, this._fontSize, this._charWidth);
            i += step;
          }
        }
        return w;
      }
      if (ctx.font !== this._fontSpec) ctx.font = this._fontSpec;
      if (sub.indexOf('\t') === -1) {
        return ctx.measureText(sub).width;
      }
      const tabPx = this._tabSize * this._charWidth;
      let x = 0;
      let start = 0;
      for (;;) {
        const ti = sub.indexOf('\t', start);
        if (ti === -1) {
          if (start < sub.length) x += ctx.measureText(sub.slice(start)).width;
          break;
        }
        if (ti > start) x += ctx.measureText(sub.slice(start, ti)).width;
        x = (_floor((x + 1e-6) / tabPx) + 1) * tabPx;
        start = ti + 1;
      }
      return x;
    }

    _xToCol(lineText, targetX) {
      if (!lineText || targetX <= 0) return 0;
      const len = lineText.length;
      let lo = 0;
      let hi = len;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (this._measurePrefixWidth(lineText, mid) <= targetX) lo = mid;
        else hi = mid - 1;
      }
      if (
        lo > 0 &&
        lo < len &&
        (lineText.charCodeAt(lo) & 0xFC00) === 0xDC00 &&
        (lineText.charCodeAt(lo - 1) & 0xFC00) === 0xD800
      ) {
        const wStart = this._measurePrefixWidth(lineText, lo - 1);
        const wEnd = this._measurePrefixWidth(lineText, lo + 1);
        return (targetX - wStart > (wEnd - wStart) * 0.5) ? (lo + 1) : (lo - 1);
      }
      if (lo < len) {
        const step = isSurrogatePairAt(lineText, lo, len) ? 2 : 1;
        const w0 = this._measurePrefixWidth(lineText, lo);
        const w1 = this._measurePrefixWidth(lineText, lo + step);
        if (targetX - w0 > (w1 - w0) * 0.5) lo += step;
      }
      return lo;
    }

    _measureSubstrWidth(str) {
      if (!str) return 0;
      return this._measurePrefixWidth(str, str.length);
    }

    _cacheWrapSlices(lineText, slices) {
      if (this._wrapSliceCache.size >= MAX_WRAP_SLICE_CACHE) {
        const oldestKey = this._wrapSliceCache.keys().next().value;
        this._wrapSliceCache.delete(oldestKey);
      }
      this._wrapSliceCache.set(lineText, slices);
      return slices;
    }

    _getLineWrapSlices(lineText, contentWidth) {
      if (!lineText) return [{ start: 0, end: 0, startCol: 0, endCol: 0, width: 0 }];
      const cw = typeof contentWidth === 'number' ? contentWidth : this._getContentWidth();
      if (!(cw > 0)) {
        const w = this._measureSubstrWidth(lineText);
        return [{ start: 0, end: lineText.length, startCol: 0, endCol: lineText.length, width: w }];
      }

      const key = this._fontSpec + '|' + this._charWidth + '|' + this._tabSize + '|' + cw;
      if (this._wrapSliceKey !== key) {
        this._wrapSliceCache.clear();
        this._wrapSliceKey = key;
      }
      const cached = this._wrapSliceCache.get(lineText);
      if (cached) {
        this._wrapSliceCache.delete(lineText);
        this._wrapSliceCache.set(lineText, cached);
        return cached;
      }

      if (global.LineGutter && typeof global.LineGutter.wrapLine === 'function') {
        try {
          const sharedSegs = global.LineGutter.wrapLine(this.host, lineText, cw);
          if (sharedSegs && sharedSegs.length > 0) {
            const slices = new Array(sharedSegs.length);
            for (let k = 0; k < sharedSegs.length; k++) {
              const s = sharedSegs[k];
              slices[k] = {
                start: s.startCol,
                end: s.endCol,
                startCol: s.startCol,
                endCol: s.endCol,
                width: s.width
              };
            }
            return this._cacheWrapSlices(lineText, slices);
          }
        } catch (_) {
        }
      }

      const fullW = this._measureSubstrWidth(lineText);
      if (fullW <= cw + 1e-4) {
        return this._cacheWrapSlices(lineText, [{
          start: 0,
          end: lineText.length,
          startCol: 0,
          endCol: lineText.length,
          width: fullW
        }]);
      }

      const slices = [];
      const len = lineText.length;
      const limit = cw + 1e-4;
      const spaceW = this._charWidth > 0 ? this._charWidth : (this._fontSize * 0.6);
      const tabPx = this._tabSize * spaceW;
      let rowStart = 0;
      let x = 0;
      let i = 0;

      while (i < len) {
        const code = lineText.charCodeAt(i);

        if (code === 32 || code === 9) {
          if (code === 32) {
            x += spaceW;
          } else {
            x = (_floor((x + 1e-6) / tabPx) + 1) * tabPx;
          }
          i++;
          continue;
        }

        const segEnd = scanWrapSegment(lineText, i, len);

        const segStr = lineText.slice(i, segEnd);
        const segW = this._measureSubstrWidth(segStr);

        if (x > 0 && x + segW > limit) {
          const w = _min(cw, x);
          slices.push({ start: rowStart, end: i, startCol: rowStart, endCol: i, width: w });
          rowStart = i;
          x = 0;
        }

        if (segW <= limit) {
          x += segW;
        } else {
          let j = i;
          while (j < segEnd) {
            const step = isSurrogatePairAt(lineText, j, segEnd) ? 2 : 1;
            const cp = step === 2 ? lineText.codePointAt(j) : lineText.charCodeAt(j);
            const chW = isCombiningOrVariationCode(cp) ? 0 : this._measureSubstrWidth(lineText.slice(j, j + step));
            if (x > 0 && chW > 0 && x + chW > limit) {
              const w = _min(cw, x);
              slices.push({ start: rowStart, end: j, startCol: rowStart, endCol: j, width: w });
              rowStart = j;
              x = chW;
            } else {
              x += chW;
            }
            j += step;
          }
        }

        i = segEnd;
      }

      if (rowStart < len || slices.length === 0) {
        const w = _min(cw, x);
        slices.push({ start: rowStart, end: len, startCol: rowStart, endCol: len, width: w });
      }

      return this._cacheWrapSlices(lineText, slices);
    }

    _colToWrapRow(slices, col) {
      if (!slices || slices.length <= 1) return 0;
      for (let r = 0; r < slices.length; r++) {
        if (col < slices[r].end || r === slices.length - 1) {
          return r;
        }
      }
      return slices.length - 1;
    }

    _lcCoords(line, col, lineText) {
      const cw = this._getContentWidth();
      if (
        cw > 0 &&
        this._isMonospace &&
        this._charWidth > 0 &&
        lineText.length * this._charWidth <= cw &&
        isPureAsciiNoTab(lineText)
      ) {
        let x = col * this._charWidth;
        if (x > cw) x = cw;
        return { top: _round(this._padTop + this._lineTopPx(line)), left: _round(this._padLeft + x) };
      }
      const slices = this._getLineWrapSlices(lineText, cw);
      const wrapRow = this._colToWrapRow(slices, col);
      const prefix = lineText.slice(slices[wrapRow].start, col);
      let x = this._measurePrefixWidth(prefix, prefix.length);
      if (cw > 0 && x > cw) x = cw;
      return { top: _round(this._padTop + this._lineTopPx(line) + wrapRow * this._lineHeight), left: _round(this._padLeft + x) };
    }

    _computeCharPixelCoordsSynced(charIndex) {
      const lc = this.buffer.offsetToLineCol(charIndex);
      return this._lcCoords(lc.line, lc.col, this.buffer.getLine(lc.line));
    }

    _caretCoords() {
      if (this._isComposing) {
        const c = this._cState();
        return this._lcCoords(c.line, c.endCol, c.text);
      }
      return this._computeCharPixelCoordsSynced(this._selDir === 'backward' ? this._selStart : this._selEnd);
    }

    getCharPixelCoords(charIndex) {
      this._readMetrics();
      this._syncRowLayout();
      return this._computeCharPixelCoordsSynced(charIndex);
    }

    _scrollHeightPx() {
      return _max(
        this._clientHeight,
        _round(this._padTop + this._totalRows * this._lineHeight + this._padBottom)
      );
    }

    _flushSpacerHeight() {
      const contentH = this._totalRows * this._lineHeight;
      if (contentH !== this._lastSpacerHeight) {
        this.spacerEl.style.height = contentH + 'px';
        this._lastSpacerHeight = contentH;
      }
    }

    scheduleRender() {
      this._dirty = true;
      if (this._rafId) return;
      const raf = typeof this.win.requestAnimationFrame === 'function'
        ? this.win.requestAnimationFrame.bind(this.win)
        : (typeof global.requestAnimationFrame === 'function' ? global.requestAnimationFrame : null);
      if (raf) {
        this._rafId = raf(() => {
          this._rafId = 0;
          this.renderNow();
        });
      } else {
        this.renderNow();
      }
    }

    renderNow() {
      if (this._rafId) {
        const caf = typeof this.win.cancelAnimationFrame === 'function'
          ? this.win.cancelAnimationFrame.bind(this.win)
          : (typeof global.cancelAnimationFrame === 'function' ? global.cancelAnimationFrame : null);
        if (caf) caf(this._rafId);
        this._rafId = 0;
      }
      if (!this._dirty) return;
      this._dirty = false;

      this._readMetrics();
      this._syncRowLayout();
      this._getCachedScrollTop();
      this._flushSpacerHeight();

      if (this._pendingScrollTop !== null) {
        const target = this._pendingScrollTop;
        this._pendingScrollTop = null;
        this._setNativeScrollTop(target);
        this._cachedScrollTop = _max(0, Number(target) || 0);
        this._scrollTopSynced = true;
      }

      let cachedCaretCoords = null;
      if (this._pendingEnsureCaret) {
        this._pendingEnsureCaret = false;
        cachedCaretCoords = this._caretCoords();
        this.ensureCaretVisible(cachedCaretCoords);
      }

      const buf = this.buffer;
      const linesEl = this.linesEl;
      const activeLines = this._activeLines;
      const freeLines = this._freeLines;
      const lineCount = buf.getLineCount();
      const lh = this._lineHeight;
      const viewHeight = this._clientHeight > 0 ? this._clientHeight : 600;
      const scrollTop = this._getCachedScrollTop();
      const visibleTop = _max(0, scrollTop - this._padTop);
      const firstVisualRow = _floor(visibleTop / lh);
      const lastVisualRow = Math.ceil((visibleTop + viewHeight) / lh);

      const visFirstLine = this._visualRowToLine(firstVisualRow);
      const visLastLine = this._visualRowToLine(lastVisualRow);
      const firstLine = _max(0, visFirstLine - OVERSCAN_LINES);
      const lastLine = _min(lineCount - 1, visLastLine + OVERSCAN_LINES);

      const padL = this._padLeft + 'px';
      const padR = this._padRight + 'px';
      const linesStyle = linesEl.style;
      if (linesEl._padL !== padL) {
        linesStyle.left = padL;
        linesEl._padL = padL;
      }
      if (linesEl._padR !== padR) {
        linesStyle.right = padR;
        linesEl._padR = padR;
      }
      const containerY = this._padTop + this._lineTopPx(firstLine);
      if (linesEl._lastY !== containerY) {
        linesStyle.transform = 'translate3d(0,' + containerY + 'px,0)';
        linesEl._lastY = containerY;
      }

      let firstKeptIdx = -1;
      let lastKeptIdx = -1;
      activeLines.forEach((el, idx) => {
        if (idx < firstLine || idx > lastLine) {
          activeLines.delete(idx);
          el._lineIdx = -1;
          el._linkSpans = null;
          freeLines.push(el);
        } else {
          if (firstKeptIdx === -1 || idx < firstKeptIdx) firstKeptIdx = idx;
          if (idx > lastKeptIdx) lastKeptIdx = idx;
        }
      });

      const isComp = this._isComposing;
      const compLC = isComp ? buf.offsetToLineCol(this._compStart) : null;
      const compEndLC = isComp ? buf.offsetToLineCol(this._compEnd) : null;
      const allowLinks =
        buf.totalLength > 0 &&
        buf.totalLength <= LINK_MARK_MAX_CHARS &&
        !!(global.FileAnchor && typeof global.FileAnchor.scanLinks === 'function');
      const canInsertBefore = typeof linesEl.insertBefore === 'function';
      const useFrag = canInsertBefore && typeof this.doc.createDocumentFragment === 'function';

      const renderLineInto = (el, lineIdx) => {
        if (isComp && compLC && compEndLC && lineIdx > compLC.line && lineIdx <= compEndLC.line) {
          if (!el._hidden) {
            el.style.display = 'none';
            el._hidden = true;
          }
          el._linkSpans = null;
          el._linkVersion = -1;
          return;
        }
        if (el._hidden) {
          el.style.display = '';
          el._hidden = false;
        }
        const text = buf.getLine(lineIdx);
        const isCompLine = !!(isComp && compLC && lineIdx === compLC.line);
        this._renderLineContent(el, lineIdx, text, isCompLine, compLC, compEndLC, allowLinks);
      };
      const acquireAndRenderLine = (lineIdx) => {
        const el = this._acquireLineEl();
        renderLineInto(el, lineIdx);
        el._lineIdx = lineIdx;
        activeLines.set(lineIdx, el);
        return el;
      };
      const mountRange = (fromIdx, toIdx, refNode) => {
        const frag = useFrag ? this.doc.createDocumentFragment() : null;
        for (let lineIdx = fromIdx; lineIdx <= toIdx; lineIdx++) {
          const el = acquireAndRenderLine(lineIdx);
          if (frag) {
            frag.appendChild(el);
          } else if (canInsertBefore && refNode) {
            linesEl.insertBefore(el, refNode);
          } else if (canInsertBefore || el.parentNode !== linesEl) {
            linesEl.appendChild(el);
          }
        }
        if (frag) {
          if (refNode && refNode.parentNode === linesEl) linesEl.insertBefore(frag, refNode);
          else linesEl.appendChild(frag);
        }
      };

      if (firstKeptIdx !== -1) {
        const firstKeptEl = activeLines.get(firstKeptIdx);
        if (firstLine < firstKeptIdx) {
          mountRange(firstLine, firstKeptIdx - 1, firstKeptEl);
        }

        for (let lineIdx = firstKeptIdx; lineIdx <= lastKeptIdx; lineIdx++) {
          const el = activeLines.get(lineIdx);
          if (el) renderLineInto(el, lineIdx);
        }

        if (lastKeptIdx < lastLine) {
          const lastKeptEl = activeLines.get(lastKeptIdx);
          const nextSib = lastKeptEl && lastKeptEl.parentNode === linesEl ? lastKeptEl.nextSibling : null;
          mountRange(lastKeptIdx + 1, lastLine, nextSib);
        }
      } else {
        mountRange(firstLine, lastLine, null);
      }

      for (let i = 0; i < freeLines.length; i++) {
        const el = freeLines[i];
        if (!el._hidden) {
          el.style.display = 'none';
          el._hidden = true;
        }
        el._linkSpans = null;
      }

      const ph = this.placeholderEl;
      const showPlaceholder = buf.totalLength === 0 && !isComp && this._placeholder.length > 0;
      if (ph._shown !== showPlaceholder) {
        ph.style.display = showPlaceholder ? '' : 'none';
        ph._shown = showPlaceholder;
      }
      if (showPlaceholder) {
        const phStyle = ph.style;
        phStyle.top = this._padTop + 'px';
        phStyle.left = padL;
        phStyle.right = padR;
      }

      if (this._mirrorDirty) {
        this._mirrorDirty = false;
        this._syncMirror();
      }

      this._renderCaretAndSelection(firstLine, lastLine, cachedCaretCoords);

      const vp = {
        firstLine,
        lastLine,
        visFirstLine,
        visLastLine,
        lineCount,
        lineHeight: lh,
        padTop: this._padTop,
        padBottom: this._padBottom,
        scrollTop,
        clientHeight: this._clientHeight,
        rows: this._rows,
        rowsRevision: this._rowsRevision || 0,
        rowOffsets: this._rowOffsets,
        totalRows: this._totalRows,
        containerY,
        bufferVersion: buf.version
      };
      this._viewportState = vp;
      if (this._viewportListeners.size > 0) {
        this._viewportListeners.forEach((fn) => {
          try { fn(vp); } catch (_) {}
        });
      }
    }

    _renderCaretAndSelection(firstLine, lastLine, precomputedCoords) {
      const caretCoords = precomputedCoords || this._caretCoords();
      const lh = this._lineHeight;
      const pos = (el) => {
        if (el._lastLeft !== caretCoords.left || el._lastTop !== caretCoords.top) {
          el.style.transform = 'translate3d(' + caretCoords.left + 'px,' + caretCoords.top + 'px,0)';
          el._lastLeft = caretCoords.left;
          el._lastTop = caretCoords.top;
        }
        if (el._lastHeight !== lh) {
          el.style.height = lh + 'px';
          el._lastHeight = lh;
        }
      };
      pos(this.inputEl);

      const caretEl = this.caretEl;
      const showCaret = this._focused && this._selStart === this._selEnd && !this._isComposing && !this._disabled;
      if (this.caretEl._shown !== showCaret) {
        this.caretEl.style.display = showCaret ? '' : 'none';
        this.caretEl._shown = showCaret;
      }
      if (showCaret) pos(this.caretEl);

      const selPool = this._selPool;
      let selPoolIdx = 0;
      if (this._selStart !== this._selEnd && !this._isComposing) {
        const buf = this.buffer;
        const startLC = buf.offsetToLineCol(this._selStart);
        const endLC = buf.offsetToLineCol(this._selEnd);
        const fromL = _max(firstLine, startLC.line);
        const toL = _min(lastLine, endLC.line);
        const contentWidth = this._getContentWidth() || _max(20, this._clientWidth - this._padLeft - this._padRight);

        for (let l = fromL; l <= toL; l++) {
          const lineText = buf.getLine(l);
          const colA = l === startLC.line ? startLC.col : 0;
          const colB = l === endLC.line ? endLC.col : lineText.length;
          if (colA === colB && l === endLC.line) continue;

          this._forEachLineSliceRect(l, lineText, colA, colB, l < endLC.line, contentWidth, Infinity, (leftPx, topPx, widthPx, h) => {
            let rectEl = selPool[selPoolIdx];
            if (!rectEl) {
              rectEl = this.doc.createElement('div');
              rectEl.className = 'syki-ve-sel-rect';
              this.selLayerEl.appendChild(rectEl);
              selPool.push(rectEl);
            }
            const st = rectEl.style;
            st.display = '';
            st.transform = 'translate3d(' + _round(leftPx) + 'px,' + _round(topPx) + 'px,0)';
            st.width = _round(widthPx) + 'px';
            st.height = h + 'px';
            selPoolIdx++;
          });
        }
      }
      for (; selPoolIdx < selPool.length; selPoolIdx++) {
        selPool[selPoolIdx].style.display = 'none';
      }

      this._renderFindMatches(firstLine, lastLine);
    }

    getRenderedLineEl(i) { return this.viewport.getRenderedLineEl(i); }

    setSearchMatches(ranges, activeIndex) {
      this.findOverlay.setMatches(ranges, activeIndex);
      this._findMatches = this.findOverlay.matches;
      this._findActiveIndex = this.findOverlay.activeIndex;
      this._dirty = true;
      this.renderNow();
    }

    _forEachLineSliceRect(lineIdx, lineText, colA, colB, extendsToNextLine, contentWidth, maxRows, onRect) {
      const slices = this._getLineWrapSlices(lineText, contentWidth);
      const lineTopPx = this._padTop + this._lineTopPx(lineIdx);
      const lh = this._lineHeight;
      let count = 0;
      for (let r = 0; r < slices.length && count < maxRows; r++) {
        const slice = slices[r];
        const isLastSlice = r === slices.length - 1;
        if (colB < slice.start) break;
        if (colA > slice.end) continue;
        if (colA === slice.end && !isLastSlice) continue;
        if (colB === slice.start && colA < colB) break;

        const rowStartCol = _max(colA, slice.start);
        const rowEndCol = _min(colB, slice.end);
        const rowText = lineText.slice(slice.start, slice.end);
        const startX = _min(contentWidth, this._measurePrefixWidth(rowText, rowStartCol - slice.start));
        let widthPx;
        if (extendsToNextLine && isLastSlice) {
          widthPx = _max(this._charWidth, contentWidth - startX);
        } else {
          const endX = _min(contentWidth, this._measurePrefixWidth(rowText, rowEndCol - slice.start));
          widthPx = _max(2, endX - startX);
        }
        if (startX + widthPx > contentWidth) widthPx = _max(0, contentWidth - startX);
        onRect(this._padLeft + startX, lineTopPx + r * lh, widthPx, lh);
        count++;
      }
      return count;
    }

    _resolveLineTextRange(lineEl, colA, colB) {
      if (!lineEl || colA < 0 || colB <= colA) return null;
      if (!lineEl._hadLinks) {
        const first = lineEl.firstChild;
        if (first && first.nodeType === 3) {
          const val = first.nodeValue;
          if (typeof val === 'string' && colB <= val.length) {
            return { startNode: first, startOffset: colA, endNode: first, endOffset: colB };
          }
        }
        return null;
      }

      const children = lineEl.childNodes;
      if (!children || !children.length) return null;

      let pos = 0;
      let startNode = null;
      let startOffset = 0;
      let endNode = null;
      let endOffset = 0;

      const visitTextNode = (node) => {
        const val = node.nodeValue;
        const len = typeof val === 'string' ? val.length : 0;
        if (len <= 0) return false;
        const nextPos = pos + len;
        if (!startNode && colA < nextPos) {
          startNode = node;
          startOffset = colA - pos;
        }
        if (startNode && colB <= nextPos) {
          endNode = node;
          endOffset = colB - pos;
          return true;
        }
        pos = nextPos;
        return false;
      };

      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (!child) continue;
        if (child.nodeType === 3) {
          if (visitTextNode(child)) {
            return { startNode, startOffset, endNode, endOffset };
          }
        } else if (child.nodeType === 1 && child.childNodes && child.childNodes.length) {
          const sub = child.childNodes;
          for (let j = 0; j < sub.length; j++) {
            const subNode = sub[j];
            if (subNode && subNode.nodeType === 3 && visitTextNode(subNode)) {
              return { startNode, startOffset, endNode, endOffset };
            }
          }
        }
      }

      return null;
    }

    _renderFindMatches(firstLine, lastLine) {
      const collected = [];
      const ranges = this._findMatches;
      if (ranges && ranges.length > 0 && lastLine >= firstLine) {
        const buf = this.buffer;
        const host = this.host;
        const lh = this._lineHeight;
        const contentWidth = this._getContentWidth() || _max(20, this._clientWidth - this._padLeft - this._padRight);
        const firstLineStartOffset = buf.lineColToOffset(firstLine, 0);
        const lastLineEndOffset = buf.lineColToOffset(lastLine, buf.getLine(lastLine).length);
        const maxRowsPerMatch = 60;

        let lo = 0;
        let hi = ranges.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const m = ranges[mid];
          if (m && (m.end > firstLineStartOffset || (m.end === m.start && m.start >= firstLineStartOffset))) {
            hi = mid;
          } else {
            lo = mid + 1;
          }
        }

        const pushRect = (leftPx, topPx, widthPx, heightPx, isActive) => {
          collected.push({ left: _round(leftPx), top: _round(topPx), width: _round(widthPx), height: _round(heightPx), isActive });
        };

        const canUseRange = !!(
          this.doc &&
          typeof this.doc.createRange === 'function' &&
          typeof host.getBoundingClientRect === 'function'
        );
        let findRange = null;
        let hostRect = null;
        let scrollTop = 0;
        let scrollLeft = 0;
        let clientLeft = 0;
        let clientTop = 0;

        // Read pass: collect all visible match rectangles before mutating the DOM.
        for (let i = lo; i < ranges.length; i++) {
          const m = ranges[i];
          if (!m) continue;
          if (m.start > lastLineEndOffset) break;
          if (m.end < firstLineStartOffset) continue;
          const startOff = clamp(m.start, 0, buf.totalLength);
          const endOff = clamp(m.end, startOff, buf.totalLength);
          const startLC = buf.offsetToLineCol(startOff);
          const endLC = buf.offsetToLineCol(endOff);
          const fromL = _max(firstLine, startLC.line);
          const toL = _min(lastLine, endLC.line);
          const isActive = i === this._findActiveIndex;
          let emittedRows = 0;

          for (let l = fromL; l <= toL && emittedRows < maxRowsPerMatch; l++) {
            const lineText = buf.getLine(l);
            const colA = l === startLC.line ? startLC.col : 0;
            const colB = l === endLC.line ? endLC.col : lineText.length;
            if (colA === colB && l === endLC.line && startLC.line < endLC.line) continue;

            let usedDomRects = false;
            if (canUseRange && colB > colA) {
              const lineEl = this.findOverlay.resolveLineEl(this.viewport, l);
              const domRange = lineEl && !lineEl._hidden && !lineEl._hadComp
                ? this._resolveLineTextRange(lineEl, colA, colB)
                : null;
              if (domRange) {
                if (!findRange) {
                  findRange = this._findRange || (this._findRange = this.doc.createRange());
                  hostRect = host.getBoundingClientRect();
                  scrollTop = this._getCachedScrollTop();
                  scrollLeft = host.scrollLeft || 0;
                  clientLeft = host.clientLeft || 0;
                  clientTop = host.clientTop || 0;
                }
                if (hostRect && (hostRect.width > 0 || hostRect.height > 0)) {
                  try {
                    findRange.setStart(domRange.startNode, domRange.startOffset);
                    findRange.setEnd(domRange.endNode, domRange.endOffset);
                    const rects = typeof findRange.getClientRects === 'function' ? findRange.getClientRects() : null;
                    if (rects && rects.length > 0) {
                      let emittedDom = 0;
                      for (let ri = 0; ri < rects.length && emittedRows < maxRowsPerMatch; ri++) {
                        const r = rects[ri];
                        if (r.width <= 0 && r.height <= 0) continue;
                        const leftPx = r.left - hostRect.left - clientLeft + scrollLeft;
                        const topPx = r.top - hostRect.top - clientTop + scrollTop;
                        pushRect(leftPx, topPx, _max(2, r.width), r.height || lh, isActive);
                        emittedRows++;
                        emittedDom++;
                      }
                      if (emittedDom > 0) usedDomRects = true;
                    }
                  } catch (_) {
                  }
                }
              }
            }
            if (usedDomRects) continue;

            emittedRows += this._forEachLineSliceRect(
              l,
              lineText,
              colA,
              colB,
              l < endLC.line,
              contentWidth,
              maxRowsPerMatch - emittedRows,
              (leftPx, topPx, widthPx, h) => pushRect(leftPx, topPx, widthPx, h, isActive)
            );
          }
        }
      }

      const pool = this._findPool;
      let poolIdx = 0;
      const useFrag = !!(this.doc && typeof this.doc.createDocumentFragment === 'function');
      let frag = null;
      for (let i = 0; i < collected.length; i++) {
        const item = collected[i];
        let rectEl = pool[poolIdx];
        if (!rectEl) {
          rectEl = this.doc.createElement('div');
          rectEl.className = 'syki-ve-find-rect';
          rectEl._hidden = false;
          if (useFrag) {
            if (!frag) frag = this.doc.createDocumentFragment();
            frag.appendChild(rectEl);
          } else {
            this.findLayerEl.appendChild(rectEl);
          }
          pool.push(rectEl);
        }
        const cls = item.isActive ? 'syki-ve-find-rect syki-ve-find-rect-active find-match-rect' : 'syki-ve-find-rect';
        if (rectEl.className !== cls) rectEl.className = cls;
        const st = rectEl.style;
        if (rectEl._hidden) { st.display = ''; rectEl._hidden = false; }
        if (rectEl._lastLeft !== item.left) { st.left = item.left + 'px'; rectEl._lastLeft = item.left; }
        if (rectEl._lastTop !== item.top) { st.top = item.top + 'px'; rectEl._lastTop = item.top; }
        if (rectEl._lastWidth !== item.width) { st.width = item.width + 'px'; rectEl._lastWidth = item.width; }
        if (rectEl._lastHeight !== item.height) { st.height = item.height + 'px'; rectEl._lastHeight = item.height; }
        poolIdx++;
      }
      if (frag) this.findLayerEl.appendChild(frag);
      for (; poolIdx < pool.length; poolIdx++) {
        const rectEl = pool[poolIdx];
        if (!rectEl._hidden) { rectEl.style.display = 'none'; rectEl._hidden = true; }
        if (rectEl.className !== 'syki-ve-find-rect') rectEl.className = 'syki-ve-find-rect';
      }
    }

    _getNativeScrollTop() {
      if (this._nativeScrollTopDesc && typeof this._nativeScrollTopDesc.get === 'function') {
        return this._nativeScrollTopDesc.get.call(this.host) || 0;
      }
      return this.host._veScrollTop || 0;
    }

    _getCachedScrollTop() {
      if (!this._nativeScrollTopDesc) {
        return this.host._veScrollTop || 0;
      }
      if (!this._scrollTopSynced) {
        this._cachedScrollTop = this._getNativeScrollTop();
        this._scrollTopSynced = true;
      }
      return this._cachedScrollTop;
    }

    _setNativeScrollTop(val) {
      const clamped = _max(0, Number(val) || 0);
      if (this._nativeScrollTopDesc && typeof this._nativeScrollTopDesc.set === 'function') {
        this._nativeScrollTopDesc.set.call(this.host, clamped);
        this._scrollTopSynced = false;
      } else {
        this.host._veScrollTop = clamped;
        this._cachedScrollTop = clamped;
        this._scrollTopSynced = true;
      }
    }

    ensureCaretVisible(precomputedCoords) {
      let coords = precomputedCoords;
      if (!coords) {
        this._readMetrics();
        this._syncRowLayout();
        this._flushSpacerHeight();
        coords = this._caretCoords();
      }
      const scrollTop = this._getCachedScrollTop();
      const vh = this._clientHeight || 0;
      if (vh <= 0) return;
      const topMargin = this._padTop;
      const bottomMargin = _min(this._padBottom, vh * 0.35);
      const maxScroll = _max(0, this._scrollHeightPx() - vh);
      if (coords.top < scrollTop + topMargin) {
        const nextTop = clamp(coords.top - topMargin, 0, maxScroll);
        this._setNativeScrollTop(nextTop);
        this._cachedScrollTop = nextTop;
        this._scrollTopSynced = true;
      } else if (coords.top + this._lineHeight > scrollTop + vh - bottomMargin) {
        const nextTop = clamp(coords.top + this._lineHeight - (vh - bottomMargin), 0, maxScroll);
        this._setNativeScrollTop(nextTop);
        this._cachedScrollTop = nextTop;
        this._scrollTopSynced = true;
      }
    }

    getLength() {
      return this.buffer.totalLength;
    }

    getLineCount() {
      return this.buffer.getLineCount();
    }

    getCharCount() {
      return this.buffer.getCharCount();
    }

    getLine(lineIndex) {
      return this.buffer.getLine(lineIndex);
    }

    getLineStart(lineIndex) {
      return this.buffer.getLineStart(lineIndex);
    }

    slice(start, end) {
      return this.buffer.slice(start, end);
    }

    charAt(index) {
      return this.buffer.charAt(index);
    }

    charCodeAt(index) {
      return this.buffer.charCodeAt(index);
    }

    offsetToLineCol(offset) {
      return this.buffer.offsetToLineCol(offset);
    }

    getVersion() {
      return this.buffer.version;
    }

    getLastEdit() {
      if (this._lastEdit && this._lastEdit.version === this.buffer.version) {
        return this._lastEdit;
      }
      return null;
    }

    consumeLastEdit() {
      if (this._lastEdit && !this._lastEditConsumed && this._lastEdit.version === this.buffer.version) {
        this._lastEditConsumed = true;
        return this._lastEdit;
      }
      return null;
    }

    consumeGutterPatch(expectedBaseVersion) {
      const p = this._gPatch;
      this._gPatch = null;
      return (p && p.baseVersion === expectedBaseVersion) ? p : null;
    }

    getCachedRows() {
      if (!this._isComposing && this._crl < 0 && !this._crd && !this._dirtyRows && this._rowsVersion === this.buffer.version && this._rowsWidth === this._clientWidth) {
        return { rows: this._rows, lineCount: this.buffer.getLineCount() };
      }
      return null;
    }

    applyTransaction(start, end, replacement, opts) {
      if (this._disabled || this._readOnly) return false;
      const o = opts || {};
      const buf = this.buffer;
      const len = buf.totalLength;
      const s = clamp(typeof start === 'number' && !isNaN(start) ? start : this._selStart, 0, len);
      const e = clamp(typeof end === 'number' && !isNaN(end) ? end : this._selEnd, s, len);
      const prevSelStart = this._selStart;
      const prevSelEnd = this._selEnd;
      const removed = s < e ? buf.slice(s, e) : '';
      const prevVersion = buf.version;
      let prevEditedLineText = null;
      if (this._wrapSliceCache.size > 0 && removed.indexOf('\n') === -1) {
        prevEditedLineText = buf.getLine(buf.offsetToLineCol(s).line);
      }
      const res = buf.replaceRange(s, e, replacement);
      if (buf.version !== prevVersion) {
        this._gPatch = this._gPatch === null ? {
          baseVersion: prevVersion,
          startLine: res.startLine,
          removedLineCount: res.removedLineCount,
          insertedLineCount: res.insertedLineCount
        } : null;
      }
      if (res.removedLineCount === 1 && res.insertedLineCount === 1 && (this._estDirtyLine === -1 || this._estDirtyLine === res.startLine)) {
        this._estDirtyLine = res.startLine;
        this._estPatch = null;
      } else if (this._estMeta && this._estDirtyLine === -1) {
        this._estDirtyLine = -3;
        this._estPatch = {
          startLine: res.startLine,
          removedLineCount: res.removedLineCount,
          insertedLineCount: res.insertedLineCount
        };
      } else {
        this._estDirtyLine = -2;
        this._estPatch = null;
      }
      const nextLen = buf.totalLength;

      let nextStart = s + res.normText.length;
      let nextEnd = nextStart;
      if (o.selAfter && typeof o.selAfter.start === 'number' && typeof o.selAfter.end === 'number') {
        nextStart = clamp(o.selAfter.start, 0, nextLen);
        nextEnd = clamp(o.selAfter.end, nextStart, nextLen);
      } else if (o.selectMode === 'select') {
        nextStart = s;
        nextEnd = s + res.normText.length;
      } else if (o.selectMode === 'start') {
        nextStart = nextEnd = s;
      } else if (o.selectMode === 'preserve') {
        const delta = res.normText.length - (e - s);
        const map = (p) => (p <= s ? p : (p >= e ? p + delta : s + res.normText.length));
        nextStart = clamp(map(this._selStart), 0, nextLen);
        nextEnd = clamp(map(this._selEnd), nextStart, nextLen);
      }

      this._selStart = nextStart;
      this._selEnd = nextEnd;
      this._selDir = o.direction || 'none';
      this._desiredCol = this._desiredX = -1;
      const inputType = o.inputType || (res.normText.length > 0 ? 'insertText' : 'deleteContentBackward');
      this._lastEdit = {
        pos: s, oldEnd: e, newEnd: s + res.normText.length,
        removed, inserted: res.normText,
        selBefore: { start: prevSelStart, end: prevSelEnd },
        selAfter: { start: nextStart, end: nextEnd },
        inputType, version: buf.version
      };
      this._lastEditConsumed = false;
      if (this._findMatches.length > 0) {
        const delta = res.normText.length - (e - s);
        const prevMatches = this._findMatches;
        const prevActive = this._findActiveIndex;
        const nextMatches = [];
        let nextActive = -1;
        for (let i = 0; i < prevMatches.length; i++) {
          const m = prevMatches[i];
          if (!m) continue;
          const isZeroLen = m.end === m.start;
          if (isZeroLen ? m.end < s : m.end <= s) {
            if (i === prevActive) nextActive = nextMatches.length;
            nextMatches.push({ start: m.start, end: m.end });
          } else if (isZeroLen ? m.start > e : m.start >= e) {
            if (i === prevActive) nextActive = nextMatches.length;
            nextMatches.push({ start: m.start + delta, end: m.end + delta });
          }
        }
        this._findMatches = nextMatches;
        this._findActiveIndex = nextActive;
      }
      if (SYNTAX_MARKER_RE.test(res.normText) || (removed.length > 0 && SYNTAX_MARKER_RE.test(removed))) {
        this._syntaxVersion++;
      }
      if ((res.removedLineCount !== 0 || res.insertedLineCount !== 0) && (res.removedLineCount !== 1 || res.insertedLineCount !== 1)) {
        this._lineStructureVersion++;
      }
      if (this._wrapSliceCache.size > 0) {
        if (res.removedLineCount === 1 && res.insertedLineCount === 1) {
          if (prevEditedLineText !== null) this._wrapSliceCache.delete(prevEditedLineText);
        } else {
          this._wrapSliceCache.clear();
        }
      }
      const contentWidth = this._getContentWidth();
      const editedLine = buf.getLine(res.startLine);
      const prevRows = this._lineRowCount(res.startLine);
      const hasTab = editedLine.indexOf('\t') !== -1;
      const isPureAscii = !hasTab && isPureAsciiNoTab(editedLine);
      const hasWide = !isPureAscii && WIDE_CHARS_TEST.test(editedLine);
      const staysSingleRow =
        !this._dirtyRows &&
        this._crl < 0 &&
        !this._crd &&
        res.removedLineCount === 1 &&
        res.insertedLineCount === 1 &&
        prevRows === 1 &&
        contentWidth > 0 &&
        !hasTab &&
        !hasWide &&
        (editedLine.length === 0 ||
          (isPureAscii && editedLine.length * this._fontSize < contentWidth) ||
          (this._measurePrefixWidth(editedLine, editedLine.length) + this._fontSize < contentWidth));
      if (staysSingleRow) {
        this._rowsVersion = buf.version;
      } else {
        this._dirtyRows = true;
        if (buf.version !== prevVersion && res.startLine < this._roDirty) {
          this._roDirty = res.startLine;
        }
      }

      if (o.ensureCaretVisible) this._pendingEnsureCaret = true;
      const inp = this.inputEl;
      if (this._isComposing) {
        this._resetCompositionState();
      } else if (o.syncMirrorFromInputEl && inp) {
        const raw = inp.value;
        const winEnd = this._mirrorStart + raw.length;
        const fullBufferMatches =
          nextLen > MIRROR_FULL_MAX_CHARS ||
          (this._mirrorStart === 0 && winEnd === nextLen);
        const localStart = clamp(this._selStart - this._mirrorStart, 0, raw.length);
        const localEnd = clamp(this._selEnd - this._mirrorStart, localStart, raw.length);
        const localDir = (this._selDir === 'forward' || this._selDir === 'backward') ? this._selDir : 'none';
        const curDir = inp.selectionDirection || 'none';
        const selMatches =
          inp.selectionStart === localStart &&
          inp.selectionEnd === localEnd &&
          (localStart === localEnd || curDir === localDir);
        if (fullBufferMatches && selMatches) {
          this._mirrorDirty = false;
          this._mirrorEnd = winEnd;
          this._mirrorText = raw;
          this._mirrorSelStart = localStart;
          this._mirrorSelEnd = localEnd;
          this._mirrorSelDir = localStart === localEnd ? curDir : localDir;
        } else {
          this._syncMirror();
        }
      } else {
        this._syncMirror();
      }
      this.scheduleRender();

      if (o.dispatchInput !== false) this._dispatchInput('input', inputType, res.normText);
      return true;
    }

    _dispatchInput(type, inputType, data, cancelable) {
      const Ev = typeof this.win.InputEvent === 'function' ? this.win.InputEvent : (typeof global.InputEvent === 'function' ? global.InputEvent : global.Event);
      if (typeof Ev !== 'function') return true;
      const init = { bubbles: true, inputType: inputType, data: data == null ? null : data };
      if (cancelable) init.cancelable = true;
      return this.host.dispatchEvent(new Ev(type, init));
    }

    _applyEdit(start, end, text, inputType) {
      this._dispatchInput('beforeinput', inputType, text || null, true);
      this.applyTransaction(start, end, text, { inputType: inputType, dispatchInput: true, ensureCaretVisible: true });
    }

    _dispatchSimpleEvent(type, bubbles) {
      const Ev = typeof this.win.Event === 'function' ? this.win.Event : global.Event;
      if (typeof Ev !== 'function') return;
      this.host.dispatchEvent(new Ev(type, { bubbles: !!bubbles }));
    }

    _bindEvents() {
      const host = this.host;
      const inputEl = this.inputEl;
      const stopEv = (e) => {
        if (!e) return;
        if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
      };
      const copySel = (e) => {
        if (this._mirrorDirty) this._syncMirror();
        if (this._selStart === this._selEnd) return false;
        if (e.clipboardData && typeof e.clipboardData.setData === 'function') {
          e.clipboardData.setData('text/plain', this.buffer.slice(this._selStart, this._selEnd));
          e.preventDefault();
        }
        return true;
      };

      const fireFocus = (type) => {
        const FocusEv = typeof this.win.FocusEvent === 'function' ? this.win.FocusEvent : this.win.Event;
        if (typeof FocusEv === 'function') host.dispatchEvent(new FocusEv(type, { bubbles: false }));
      };

      inputEl.addEventListener('focus', () => {
        this._focused = true;
        host.classList.add('syki-ve-focused');
        this._syncMirror();
        this.scheduleRender();
        fireFocus('focus');
      });

      inputEl.addEventListener('blur', () => {
        this._focused = this._dragging = false;
        this._stopDragAutoScroll();
        this._resetCompositionState();
        host.classList.remove('syki-ve-focused');
        this.scheduleRender();
        fireFocus('blur');
      });

      host.addEventListener('scroll', () => {
        this._cachedScrollTop = this._getNativeScrollTop();
        this._scrollTopSynced = true;
        this.scheduleRender();
      }, { passive: true });

      inputEl.addEventListener('compositionstart', () => {
        this._syncMirror();
        this._isComposing = true;
        this._compStart = this._selStart;
        this._compEnd = this._selEnd;
        this._compText = '';
        this._compPrefixLen = this._mirrorSelStart;
        this._compSuffixLen = _max(0, this._mirrorText.length - this._mirrorSelEnd);
        this._crd = true;
        this._clearCompDedup();
        this._pendingEnsureCaret = true;
        this.scheduleRender();
      });

      inputEl.addEventListener('compositionupdate', (e) => {
        if (!this._isComposing) return;
        this._compText = (e && typeof e.data === 'string') ? e.data : this._extractCompTextFromInput();
        this._crd = true;
        this._pendingEnsureCaret = true;
        this.scheduleRender();
      });

      inputEl.addEventListener('compositionend', (e) => {
        if (!this._isComposing) {
          stopEv(e);
          if (this._crl >= 0) this._crd = true;
          this._clearCompDedup();
          this._syncMirror(true);
          this.scheduleRender();
          return;
        }
        const committed = (e && typeof e.data === 'string') ? e.data : this._extractCompTextFromInput();
        const cStart = this._compStart;
        const cEnd = this._compEnd;
        this._isComposing = false;
        this._compText = '';
        this._compPrefixLen = 0;
        this._compSuffixLen = 0;
        this._crd = true;
        if (!this._disabled && !this._readOnly) {
          this._armCompDedupGuard(committed);
          this.applyTransaction(cStart, cEnd, committed, {
            dispatchInput: false,
            ensureCaretVisible: true
          });
        } else {
          this._clearCompDedup();
          this._syncMirror(true);
          this.scheduleRender();
        }
      });

      inputEl.addEventListener('compositioncancel', () => {
        if (!this._isComposing && this._crl < 0) return;
        this._resetCompositionState();
        this.scheduleRender();
      });

      inputEl.addEventListener('beforeinput', () => {
        if (this._mirrorDirty) {
          this._syncMirror();
        }
      });

      inputEl.addEventListener('input', (e) => {
        stopEv(e);
        if (this._isComposing || (e && e.isComposing)) return;
        const inputType = (e && typeof e.inputType === 'string') ? e.inputType : '';
        if (inputType === 'insertFromComposition') {
          this._clearCompDedup();
          this._syncMirror(true);
          return;
        }
        if (this._disabled || this._readOnly) {
          this._syncMirror(true);
          return;
        }
        const diff = this._diffMirrorInput(inputEl.value);
        if (!diff) {
          if (this._compDedupActive) this._clearCompDedup();
          this._syncMirror();
          return;
        }
        if (this._compDedupActive) {
          const lastCommitted = this._compDedupText;
          this._clearCompDedup();
          if (diff.inserted === lastCommitted && inputType !== 'insertText') {
            this._syncMirror(true);
            return;
          }
        }
        const rawVal = inputEl.value;
        const canSkipMirrorSync =
          !this._isComposing &&
          !this._mirrorDirty &&
          rawVal.length <= MIRROR_MAX_WINDOW_CHARS &&
          rawVal.indexOf('\r') === -1 &&
          diff.start >= this._mirrorStart &&
          diff.end <= this._mirrorEnd &&
          (this._mirrorEnd - this._mirrorStart) - (diff.end - diff.start) + diff.inserted.length === rawVal.length;
        this.applyTransaction(diff.start, diff.end, diff.inserted, {
          inputType: inputType || (diff.inserted.length > 0 ? 'insertText' : 'deleteContentBackward'),
          dispatchInput: true,
          ensureCaretVisible: true,
          syncMirrorFromInputEl: canSkipMirrorSync
        });
      });

      inputEl.addEventListener('copy', (e) => { copySel(e); });

      inputEl.addEventListener('cut', (e) => {
        if (!copySel(e)) return;
        if (!this._disabled && !this._readOnly) {
          this._applyEdit(this._selStart, this._selEnd, '', 'deleteByCut');
        }
      });

      const parent = host.parentElement || this.doc;
      if (parent && typeof parent.addEventListener === 'function') {
        this._onDefaultKeyDown = (e) => {
          if (e.defaultPrevented || this._isComposing || e.isComposing || e.keyCode === 229) return;
          if (e.target !== inputEl && e.target !== host) return;
          this._clearCompDedup();
          this._handleDefaultKeyDown(e);
          if (!e.defaultPrevented && this._mirrorDirty && e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            this._syncMirror();
          }
        };
        this._onDefaultPaste = (e) => {
          if (e.defaultPrevented || this._disabled || this._readOnly) return;
          if (e.target !== inputEl && e.target !== host) return;
          const text = e.clipboardData && typeof e.clipboardData.getData === 'function'
            ? e.clipboardData.getData('text/plain')
            : '';
          if (typeof text === 'string' && text.length > 0) {
            e.preventDefault();
            this._applyEdit(this._selStart, this._selEnd, text, 'insertFromPaste');
          }
        };
        parent.addEventListener('keydown', this._onDefaultKeyDown);
        parent.addEventListener('paste', this._onDefaultPaste);
      }

      host.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const offset = this._hitTestClient(e.clientX, e.clientY);
        const detail = e.detail || 1;
        const buf = this.buffer;
        this._focusInput();
        if (this._isComposing) this._resetCompositionState();
        if (detail >= 3) {
          const lc = buf.offsetToLineCol(offset);
          const lineStart = buf.getLineStart(lc.line);
          const lineEnd = lineStart + buf.getLine(lc.line).length;
          this._setSel(lineStart, _min(buf.totalLength, lineEnd + 1), 'forward');
          this._dragging = false;
        } else if (detail === 2) {
          const range = findWordRangeAt(this.buffer, offset);
          this._setSel(range.start, range.end, 'forward');
          this._dragging = false;
        } else if (e.shiftKey) {
          const anchor = this._selDir === 'backward' ? this._selEnd : this._selStart;
          this._setSelectionBetween(anchor, offset);
          this._dragAnchor = anchor;
          this._dragging = true;
        } else {
          this._setSel(offset, offset, 'none');
          this._dragAnchor = offset;
          this._dragging = true;
        }
        e.preventDefault();
      });

      this._onMouseMove = (e) => {
        if (!this._dragging) return;
        this._dragClientX = e.clientX;
        this._dragClientY = e.clientY;
        const offset = this._hitTestClient(e.clientX, e.clientY);
        this._setSelectionBetween(this._dragAnchor, offset);
        if (this._dragScrollDeltaY(e.clientY) !== 0) {
          this._scheduleDragAutoScroll();
        } else {
          this._stopDragAutoScroll();
        }
      };

      const stopDrag = () => { this._dragging = false; this._stopDragAutoScroll(); };
      this._onMouseUp = stopDrag;

      this._onWindowBlur = () => {
        this._dragging = false;
        this._stopDragAutoScroll();
        if (this._isComposing || this._compText || this._compDedupActive || this._crl >= 0) {
          this._resetCompositionState();
          this.scheduleRender();
        }
      };

      if (this.win && typeof this.win.addEventListener === 'function') {
        this.win.addEventListener('mousemove', this._onMouseMove);
        this.win.addEventListener('mouseup', this._onMouseUp);
        this.win.addEventListener('blur', this._onWindowBlur);
      }

      if (typeof this.win.ResizeObserver === 'function') {
        this._ro = new this.win.ResizeObserver(() => {
          this.invalidateMetrics();
        });
        this._ro.observe(host);
      }
    }

    _dragScrollDeltaY(clientY) {
      const rect = typeof this.host.getBoundingClientRect === 'function'
        ? this.host.getBoundingClientRect()
        : null;
      if (!rect) return 0;
      const topEdge = rect.top || 0;
      const bottomEdge = typeof rect.bottom === 'number'
        ? rect.bottom
        : (topEdge + (rect.height || this._clientHeight || 0));
      if (!(bottomEdge > topEdge)) return 0;
      if (clientY < topEdge) {
        const dist = topEdge - clientY;
        return -_min(48, _max(4, _round(dist * 0.35 + 4)));
      }
      if (clientY > bottomEdge) {
        const dist = clientY - bottomEdge;
        return _min(48, _max(4, _round(dist * 0.35 + 4)));
      }
      return 0;
    }

    _scheduleDragAutoScroll() {
      if (this._dragScrollRafId || !this._dragging) return;
      const raf = typeof this.win.requestAnimationFrame === 'function'
        ? this.win.requestAnimationFrame.bind(this.win)
        : (typeof global.requestAnimationFrame === 'function' ? global.requestAnimationFrame : null);
      if (!raf) return;
      this._dragScrollRafId = raf(() => {
        this._stepDragAutoScroll();
      });
    }

    _stopDragAutoScroll() {
      if (this._dragScrollRafId) {
        const caf = typeof this.win.cancelAnimationFrame === 'function'
          ? this.win.cancelAnimationFrame.bind(this.win)
          : (typeof global.cancelAnimationFrame === 'function' ? global.cancelAnimationFrame : null);
        if (caf) caf(this._dragScrollRafId);
        this._dragScrollRafId = 0;
      }
    }

    _stepDragAutoScroll() {
      this._dragScrollRafId = 0;
      if (!this._dragging) return;
      const deltaY = this._dragScrollDeltaY(this._dragClientY);
      if (deltaY === 0) return;

      this._readMetrics();
      this._syncRowLayout();
      const vh = this._clientHeight || 0;
      const maxScroll = _max(0, this._scrollHeightPx() - vh);
      const curScroll = this._getNativeScrollTop();
      const nextScroll = clamp(curScroll + deltaY, 0, maxScroll);
      if (nextScroll !== curScroll) {
        this._setNativeScrollTop(nextScroll);
        const offset = this._hitTestClient(this._dragClientX, this._dragClientY);
        this._setSelectionBetween(this._dragAnchor, offset);
        this.scheduleRender();
        if (this._dragging && this._dragScrollDeltaY(this._dragClientY) !== 0) {
          this._scheduleDragAutoScroll();
        }
      }
    }

    _hitTestClient(clientX, clientY) {
      this._readMetrics();
      this._syncRowLayout();
      const rect = typeof this.host.getBoundingClientRect === 'function'
        ? this.host.getBoundingClientRect()
        : { top: 0, left: 0 };
      const scrollTop = this._getNativeScrollTop();
      const localY = (clientY - rect.top) + scrollTop - this._padTop;
      if (localY < -this._padTop) {
        return 0;
      }
      const localX = (clientX - rect.left) - this._padLeft;
      const visualRow = _max(0, _floor(localY / this._lineHeight));
      if (visualRow >= this._totalRows) {
        return this.buffer.totalLength;
      }
      const lineIdx = this._visualRowToLine(visualRow);
      const lineText = this.buffer.getLine(lineIdx);
      const rowInLine = _max(0, visualRow - (this._rowOffsets ? this._rowOffsets[lineIdx] : lineIdx));
      const contentWidth = this._getContentWidth();
      const slices = this._getLineWrapSlices(lineText, contentWidth);
      const sliceIdx = clamp(rowInLine, 0, slices.length - 1);
      const slice = slices[sliceIdx];
      const sliceText = lineText.slice(slice.start, slice.end);
      let colInSlice = this._xToCol(sliceText, _max(0, localX));
      if (sliceIdx < slices.length - 1 && colInSlice >= sliceText.length && sliceText.length > 0) {
        colInSlice = sliceText.length - 1;
        if (
          colInSlice > 0 &&
          (sliceText.charCodeAt(colInSlice) & 0xFC00) === 0xDC00 &&
          (sliceText.charCodeAt(colInSlice - 1) & 0xFC00) === 0xD800
        ) {
          colInSlice--;
        }
      }
      const col = slice.start + colInSlice;
      return this.buffer.lineColToOffset(lineIdx, col);
    }

    _setSel(start, end, dir, syncImmediate) {
      const len = this.buffer.totalLength;
      const s = clamp(start, 0, len);
      const e = clamp(end, s, len);
      const changed = s !== this._selStart || e !== this._selEnd;
      this._selStart = s;
      this._selEnd = e;
      this._selDir = dir || 'none';
      this._desiredCol = -1;
      this._desiredX = -1;
      if (syncImmediate) {
        this._syncMirror();
        this.scheduleRender();
      } else {
        this._deferMirror();
      }
      if (changed && s !== e) {
        this._dispatchSimpleEvent('select', true);
      }
    }

    _setSelectionBetween(anchor, focus) {
      if (focus >= anchor) {
        this._setSel(anchor, focus, focus > anchor ? 'forward' : 'none');
      } else {
        this._setSel(focus, anchor, 'backward');
      }
    }

    _handleDefaultKeyDown(e) {
      const key = e.key;
      const mod = !!(e.ctrlKey || e.metaKey);
      const shift = !!e.shiftKey;
      const buf = this.buffer;

      if (mod && !e.altKey && (key === 'a' || key === 'A')) {
        e.preventDefault();
        this._setSel(0, buf.totalLength, 'forward');
        return;
      }

      if (key === 'Enter' && !mod && !e.altKey) {
        if (this._disabled || this._readOnly) return;
        e.preventDefault();
        this._applyEdit(this._selStart, this._selEnd, '\n', 'insertLineBreak');
        return;
      }

      if (key === 'Backspace' && !e.altKey) {
        if (this._disabled || this._readOnly) return;
        e.preventDefault();
        let from = this._selStart;
        const to = this._selEnd;
        if (from === to) {
          if (from === 0) return;
          if (mod) {
            from = findWordBoundaryLeft(buf, from);
          } else {
            from--;
            const c = buf.charCodeAt(from);
            if (from > 0 && c >= 0xDC00 && c <= 0xDFFF) from--;
          }
        }
        this._applyEdit(from, to, '', 'deleteContentBackward');
        return;
      }

      if (key === 'Delete' && !e.altKey) {
        if (this._disabled || this._readOnly) return;
        e.preventDefault();
        const from = this._selStart;
        let to = this._selEnd;
        if (from === to) {
          if (to >= buf.totalLength) return;
          if (mod) {
            to = findWordBoundaryRight(buf, to);
          } else {
            const c = buf.charCodeAt(from);
            to++;
            if (to < buf.totalLength && c >= 0xD800 && c <= 0xDBFF) to++;
          }
        }
        this._applyEdit(from, to, '', 'deleteContentForward');
        return;
      }

      if (
        key === 'ArrowLeft' || key === 'ArrowRight' ||
        key === 'ArrowUp' || key === 'ArrowDown' ||
        key === 'Home' || key === 'End' ||
        key === 'PageUp' || key === 'PageDown'
      ) {
        if (e.altKey) return;
        e.preventDefault();
        const len = buf.totalLength;
        const anchor = shift ? (this._selDir === 'backward' ? this._selEnd : this._selStart) : -1;
        let focus = this._selDir === 'backward' ? this._selStart : this._selEnd;

        if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End') {
          if (key === 'ArrowLeft') {
            if (!shift && this._selStart !== this._selEnd) {
              focus = this._selStart;
            } else if (mod) {
              focus = findWordBoundaryLeft(buf, focus);
            } else if (focus > 0) {
              focus--;
              const c = buf.charCodeAt(focus);
              if (focus > 0 && c >= 0xDC00 && c <= 0xDFFF) {
                const prev = buf.charCodeAt(focus - 1);
                if (prev >= 0xD800 && prev <= 0xDBFF) focus--;
              }
            }
          } else if (key === 'ArrowRight') {
            if (!shift && this._selStart !== this._selEnd) {
              focus = this._selEnd;
            } else if (mod) {
              focus = findWordBoundaryRight(buf, focus);
            } else if (focus < len) {
              const c = buf.charCodeAt(focus);
              focus++;
              if (focus < len && c >= 0xD800 && c <= 0xDBFF) {
                const next = buf.charCodeAt(focus);
                if (next >= 0xDC00 && next <= 0xDFFF) focus++;
              }
            }
          } else if (key === 'Home') {
            focus = mod ? 0 : buf.getLineStart(buf.offsetToLineCol(focus).line);
          } else {
            if (mod) {
              focus = len;
            } else {
              const lc = buf.offsetToLineCol(focus);
              focus = buf.getLineStart(lc.line) + buf.getLine(lc.line).length;
            }
          }
          this._desiredCol = -1;
          this._desiredX = -1;
        } else if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'PageUp' || key === 'PageDown') {
          this._readMetrics();
          this._syncRowLayout();
          const lc = buf.offsetToLineCol(focus);
          const contentWidth = this._getContentWidth();
          const curLineText = buf.getLine(lc.line);
          const curSlices = this._getLineWrapSlices(curLineText, contentWidth);
          const curRowInLine = this._colToWrapRow(curSlices, lc.col);
          const curSlice = curSlices[curRowInLine];
          const targetX = this._desiredX >= 0
            ? this._desiredX
            : this._measurePrefixWidth(curLineText.slice(curSlice.start, lc.col), lc.col - curSlice.start);

          const lineCount = buf.getLineCount();
          let targetLine = lc.line;
          let targetRowInLine = curRowInLine;
          let targetSlices = curSlices;

          if (key === 'ArrowUp') {
            if (curRowInLine > 0) {
              targetRowInLine = curRowInLine - 1;
            } else if (lc.line > 0) {
              targetLine = lc.line - 1;
              targetSlices = this._getLineWrapSlices(buf.getLine(targetLine), contentWidth);
              targetRowInLine = targetSlices.length - 1;
            }
          } else if (key === 'ArrowDown') {
            if (curRowInLine < curSlices.length - 1) {
              targetRowInLine = curRowInLine + 1;
            } else if (lc.line < lineCount - 1) {
              targetLine = lc.line + 1;
              targetSlices = this._getLineWrapSlices(buf.getLine(targetLine), contentWidth);
              targetRowInLine = 0;
            }
          } else {
            const pageRows = _max(1, _floor((this._clientHeight || 400) / this._lineHeight) - 1);
            const delta = key === 'PageUp' ? -pageRows : pageRows;
            const curBaseRow = this._rowOffsets ? this._rowOffsets[lc.line] : lc.line;
            const targetVisualRow = clamp(curBaseRow + curRowInLine + delta, 0, _max(0, this._totalRows - 1));
            targetLine = this._visualRowToLine(targetVisualRow);
            const targetBaseRow = this._rowOffsets ? this._rowOffsets[targetLine] : targetLine;
            targetSlices = targetLine === lc.line ? curSlices : this._getLineWrapSlices(buf.getLine(targetLine), contentWidth);
            targetRowInLine = clamp(targetVisualRow - targetBaseRow, 0, targetSlices.length - 1);
          }

          const targetLineText = targetLine === lc.line ? curLineText : buf.getLine(targetLine);
          const targetSlice = targetSlices[clamp(targetRowInLine, 0, targetSlices.length - 1)];
          const sliceText = targetLineText.slice(targetSlice.start, targetSlice.end);
          let colInSlice = this._xToCol(sliceText, targetX);
          if (targetRowInLine < targetSlices.length - 1 && colInSlice >= sliceText.length && sliceText.length > 0) {
            colInSlice = sliceText.length - 1;
            if (
              colInSlice > 0 &&
              (sliceText.charCodeAt(colInSlice) & 0xFC00) === 0xDC00 &&
              (sliceText.charCodeAt(colInSlice - 1) & 0xFC00) === 0xD800
            ) {
              colInSlice--;
            }
          }
          focus = buf.lineColToOffset(targetLine, targetSlice.start + colInSlice);
          this._desiredX = targetX;
          this._desiredCol = targetSlice.start + colInSlice;
        }

        const savedDesired = this._desiredCol;
        const savedDesiredX = this._desiredX;
        if (shift) {
          this._setSelectionBetween(anchor, focus);
        } else {
          this._setSel(focus, focus, 'none');
        }
        this._desiredCol = savedDesired;
        this._desiredX = savedDesiredX;
        this.ensureCaretVisible();
      }
    }

    _focusInput() {
      try {
        this.inputEl.focus({ preventScroll: true });
      } catch (_) {
        try { this.inputEl.focus(); } catch (__) {}
      }
    }

    _installFacade() {
      const self = this;
      const host = this.host;
      const proto = typeof global.Element === 'function' ? global.Element.prototype : null;
      this._nativeScrollTopDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'scrollTop') : null;

      host.__sykiVirtualEditor = this;

      const prop = (get, set) => (set ? { configurable: true, enumerable: true, get, set } : { configurable: true, enumerable: true, get });
      const setSelEdge = (isStart, v) => {
        const n = clamp(_floor(Number(v) || 0), 0, self.buffer.totalLength);
        if (isStart) { self._selStart = n; if (self._selEnd < n) self._selEnd = n; }
        else { self._selEnd = n; if (self._selStart > n) self._selStart = n; }
        self._desiredCol = self._desiredX = -1;
        self._syncMirror();
        self.scheduleRender();
      };
      const flagProp = (field, domProp) => prop(
        () => self[field],
        (v) => { self[field] = self.inputEl[domProp] = !!v; self.scheduleRender(); }
      );
      Object.defineProperties(host, {
        value: prop(
          () => self.buffer.getValue(),
          (val) => {
            self.buffer.setValue(normalizeEol(val));
            self._selStart = self._selEnd = self.buffer.totalLength;
            self._selDir = 'none';
            self._desiredCol = self._desiredX = -1;
            self._dirtyRows = true;
            self._estDirtyLine = -2;
            self._estPatch = self._gPatch = self._lastEdit = null;
            self._roDirty = 0;
            self._wrapSliceCache.clear();
            self._scrollTopSynced = false;
            self._lastEditConsumed = true;
            if (self._findMatches.length > 0) { self._findMatches = []; self._findActiveIndex = -1; }
            self._syntaxVersion++;
            self._lineStructureVersion++;
            self._resetCompositionState();
            self.scheduleRender();
          }
        ),
        selectionStart: prop(() => self._selStart, (v) => setSelEdge(true, v)),
        selectionEnd: prop(() => self._selEnd, (v) => setSelEdge(false, v)),
        selectionDirection: prop(
          () => self._selDir,
          (v) => { self._selDir = (v === 'forward' || v === 'backward') ? v : 'none'; self._syncMirror(); }
        ),
        disabled: flagProp('_disabled', 'disabled'),
        readOnly: flagProp('_readOnly', 'readOnly'),
        placeholder: prop(
          () => self._placeholder,
          (v) => { self._placeholder = self.placeholderEl.textContent = String(v == null ? '' : v); self.scheduleRender(); }
        ),
        scrollTop: prop(
          () => (self._pendingScrollTop !== null ? self._pendingScrollTop : self._getNativeScrollTop()),
          (v) => {
            const target = _max(0, Number(v) || 0);
            if (self._dirtyRows || self._crd || self._dirty) {
              self._readMetrics();
              self._syncRowLayout();
              self._flushSpacerHeight();
            }
            self._pendingScrollTop = null;
            self._setNativeScrollTop(target);
            self.scheduleRender();
          }
        ),
        scrollHeight: prop(() => { self._readMetrics(); self._syncRowLayout(); return self._scrollHeightPx(); }),
        isComposing: prop(() => self._isComposing)
      });

      Object.assign(host, {
        setSelectionRange(start, end, direction) {
          const len = self.buffer.totalLength;
          const s = clamp(_floor(Number(start) || 0), 0, len);
          self._selStart = s;
          self._selEnd = clamp(_floor(Number(end) || 0), s, len);
          self._selDir = (direction === 'forward' || direction === 'backward') ? direction : 'none';
          self._desiredCol = self._desiredX = -1;
          self._syncMirror();
          self.scheduleRender();
        },
        select() { self._setSel(0, self.buffer.totalLength, 'forward', true); },
        setRangeText(replacement, start, end, selectMode) {
          self.applyTransaction(
            typeof start === 'number' ? start : self._selStart,
            typeof end === 'number' ? end : self._selEnd,
            replacement,
            { selectMode: selectMode || 'preserve', dispatchInput: false }
          );
        },
        focus() { self._focusInput(); },
        blur() { try { self.inputEl.blur(); } catch (_) {} },
        applyTransaction(start, end, replacement, opts) { return self.applyTransaction(start, end, replacement, opts); },
        setSearchMatches(ranges, activeIndex) { return self.setSearchMatches(ranges, activeIndex); }
      });
    }

    get isComposing() {
      return this._isComposing;
    }

    _resetCompositionState() {
      const was = this._isComposing;
      const had = was || this._crl >= 0 || this._cre >= 0;
      this._isComposing = false;
      this._compStart = this._compEnd = this._compPrefixLen = this._compSuffixLen = 0;
      this._compText = '';
      this._cre = -1;
      if (had) this._crd = true;
      this._clearCompDedup();
      this._syncMirror(true);
      if (was) this._dispatchSimpleEvent(COMPOSITION_RESET_EVENT, false);
      if (had && !this._destroyed) this.scheduleRender();
    }

    _clearCompDedup() {
      this._compDedupActive = false;
      this._compDedupText = '';
      this._compDedupToken++;
    }

    _armCompDedupGuard(committed) {
      if (!committed) {
        this._clearCompDedup();
        return;
      }
      this._compDedupActive = true;
      this._compDedupText = committed;
      const token = ++this._compDedupToken;
      const clearIfCurrent = () => {
        if (this._compDedupToken === token) {
          this._compDedupActive = false;
          this._compDedupText = '';
        }
      };
      const qm = (this.win && typeof this.win.queueMicrotask === 'function')
        ? this.win.queueMicrotask.bind(this.win)
        : (typeof queueMicrotask === 'function' ? queueMicrotask : null);
      if (qm) {
        qm(clearIfCurrent);
      } else {
        Promise.resolve().then(clearIfCurrent);
      }
    }

    destroy() {
      this._destroyed = true;
      this._dragging = false;
      this._stopDragAutoScroll();
      this._resetCompositionState();
      if (this._rafId && typeof this.win.cancelAnimationFrame === 'function') {
        this.win.cancelAnimationFrame(this._rafId);
        this._rafId = 0;
      }
      this._wrapSliceCache.clear();
      this._wrapSliceKey = '';
      if (this._ro) {
        this._ro.disconnect();
        this._ro = null;
      }
      if (this.win && typeof this.win.removeEventListener === 'function') {
        this.win.removeEventListener('mousemove', this._onMouseMove);
        this.win.removeEventListener('mouseup', this._onMouseUp);
        if (this._onWindowBlur) this.win.removeEventListener('blur', this._onWindowBlur);
      }
      const parent = this.host.parentElement || this.doc;
      if (parent && typeof parent.removeEventListener === 'function') {
        if (this._onDefaultKeyDown) parent.removeEventListener('keydown', this._onDefaultKeyDown);
        if (this._onDefaultPaste) parent.removeEventListener('paste', this._onDefaultPaste);
      }
      this._viewportListeners.clear();
      this.viewport.destroy();
      this.selectionOverlay.destroy();
      this.findOverlay.destroy();
      this.inputSink.destroy();
    }
  }

  function mount(textareaEl) {
    if (!textareaEl) return null;
    if (textareaEl.__sykiVirtualEditor) return textareaEl;
    const doc = textareaEl.ownerDocument || global.document;
    if (!doc || typeof doc.createElement !== 'function' || !textareaEl.parentNode) {
      return textareaEl;
    }

    const host = doc.createElement('div');
    if (textareaEl.id) host.id = textareaEl.id;
    host.className = (textareaEl.className ? textareaEl.className + ' ' : '') + 'syki-ve';

    const hostCopyAttrs = ['data-i18n-placeholder', 'placeholder', 'spellcheck'];
    for (let i = 0; i < hostCopyAttrs.length; i++) {
      const attr = hostCopyAttrs[i];
      const val = textareaEl.getAttribute(attr);
      if (val !== null) host.setAttribute(attr, val);
    }

    const inputEl = doc.createElement('textarea');
    inputEl.className = 'syki-ve-input';
    const inputAttrs = [
      ['wrap', 'off'], ['tabindex', '0'], ['spellcheck', 'false'],
      ['autocomplete', 'off'], ['autocorrect', 'off'], ['autocapitalize', 'off'],
      ['aria-multiline', 'true']
    ];
    for (let i = 0; i < inputAttrs.length; i++) inputEl.setAttribute(inputAttrs[i][0], inputAttrs[i][1]);

    const ariaCopyAttrs = ['aria-describedby', 'aria-label', 'aria-labelledby'];
    for (let i = 0; i < ariaCopyAttrs.length; i++) {
      const attr = ariaCopyAttrs[i];
      const val = textareaEl.getAttribute(attr);
      if (val !== null && val !== '') inputEl.setAttribute(attr, val);
    }

    if (textareaEl.id && typeof doc.querySelector === 'function') {
      const label = doc.querySelector('label[for="' + textareaEl.id + '"]');
      if (label) {
        let labelId = label.id || (typeof label.getAttribute === 'function' ? label.getAttribute('id') : '') || '';
        if (!labelId) {
          labelId = textareaEl.id + '-label';
          if (typeof label.setAttribute === 'function') label.setAttribute('id', labelId);
          else label.id = labelId;
        }
        const existing = String(inputEl.getAttribute('aria-labelledby') || '').trim();
        const tokens = existing ? existing.split(/\s+/).filter(Boolean) : [];
        if (tokens.indexOf(labelId) === -1) tokens.push(labelId);
        inputEl.setAttribute('aria-labelledby', tokens.join(' '));
      }
    }

    const initialValue = typeof textareaEl.value === 'string' ? textareaEl.value : '';
    const placeholder = textareaEl.getAttribute('placeholder') || '';
    const disabled = !!textareaEl.disabled;
    const readOnly = !!textareaEl.readOnly;

    textareaEl.parentNode.replaceChild(host, textareaEl);

    const instance = new VirtualEditorInstance(host, inputEl, { initialValue, placeholder, disabled, readOnly });

    const origSetAttribute = host.setAttribute.bind(host);
    host.setAttribute = function (name, val) {
      if (ariaCopyAttrs.indexOf(name) !== -1) {
        inputEl.setAttribute(name, val);
        return;
      }
      origSetAttribute(name, val);
      if (name === 'placeholder') {
        instance._placeholder = String(val == null ? '' : val);
        instance.placeholderEl.textContent = instance._placeholder;
        instance.scheduleRender();
      }
    };
    if (typeof host.removeAttribute === 'function') {
      const origRemoveAttribute = host.removeAttribute.bind(host);
      host.removeAttribute = function (name) {
        if (ariaCopyAttrs.indexOf(name) !== -1) {
          inputEl.removeAttribute(name);
          return;
        }
        origRemoveAttribute(name);
      };
    }

    return host;
  }

  const getVe = (el) => el && el.__sykiVirtualEditor;
  const rawVal = (el) => (el && typeof el.value === 'string' ? el.value : '');

  function isVirtualEditor(el) {
    return !!getVe(el);
  }

  function resolveEditorElement(node) {
    if (!node) return null;
    if (getVe(node)) return node;
    if (typeof node.closest === 'function') {
      const host = node.closest('.syki-ve');
      if (getVe(host)) return host;
    }
    return null;
  }

  function getLastEdit(el) {
    const ve = getVe(el);
    return ve ? ve.getLastEdit() : null;
  }

  function slice(el, start, end) {
    const ve = getVe(el);
    return ve ? ve.slice(start, end) : rawVal(el).slice(start, end);
  }

  function charAt(el, index) {
    const ve = getVe(el);
    return ve ? ve.charAt(index) : rawVal(el).charAt(index);
  }

  function charCodeAt(el, index) {
    const ve = getVe(el);
    return ve ? ve.charCodeAt(index) : rawVal(el).charCodeAt(index);
  }

  function getLineCount(el) {
    const ve = getVe(el);
    if (ve) return ve.getLineCount();
    const v = rawVal(el);
    if (!v) return 1;
    let count = 1;
    for (let i = v.indexOf('\n'); i !== -1; i = v.indexOf('\n', i + 1)) count++;
    return count;
  }

  function getLength(el) {
    const ve = getVe(el);
    return ve ? ve.getLength() : rawVal(el).length;
  }

  function getCharCount(el) {
    const ve = getVe(el);
    if (ve) return ve.getCharCount();
    const v = rawVal(el);
    return v.length - countSurrogatePairsInStr(v);
  }

  function offsetToLineCol(el, offset) {
    const ve = getVe(el);
    if (ve) return ve.offsetToLineCol(offset);
    const v = rawVal(el);
    const pos = clamp(_floor(offset), 0, v.length);
    let line = 0;
    let lastNl = -1;
    for (let i = v.indexOf('\n'); i !== -1 && i < pos; i = v.indexOf('\n', i + 1)) {
      line++;
      lastNl = i;
    }
    return { line, col: pos - lastNl - 1 };
  }

  const getLineTopPx = (el, lineIndex) => { const ve = getVe(el); return ve ? ve.getLineTopPx(lineIndex) : NaN; };
  const getLayoutRevision = (el) => { const ve = getVe(el); return ve ? ve.getLayoutRevision() : null; };

  const api = {
    OVERSCAN_LINES, MIRROR_FULL_MAX_CHARS, MIRROR_WINDOW_RADIUS_LINES, COMPOSITION_RESET_EVENT,
    LineBuffer, ViewportRenderer, SelectionOverlay, FindOverlay, InputSink, VirtualEditorInstance,
    mount, isVirtualEditor, resolveEditorElement, getLastEdit, slice, charAt, charCodeAt,
    getLineCount, getLength, getCharCount, offsetToLineCol, getLineTopPx, getLayoutRevision
  };

  global.VirtualEditor = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
