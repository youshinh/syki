// syki::sok Per-Tab Undo / Redo History Manager:
// Maintains independent, bounded, delta-based undo and redo stacks per tab ID so
// switching tabs or editing in split panes never erases Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y history.
//
// Pure vanilla JS IIFE with window.TabUndoHistory and CommonJS module.exports.
(function (global) {
  'use strict';

  const DEFAULT_MAX_ENTRIES = 200;
  const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB per tab
  const DEFAULT_COALESCE_MS = 600;
  const ENTRY_OVERHEAD_BYTES = 64;

  function isHighSurrogate(code) {
    return code >= 0xD800 && code <= 0xDBFF;
  }

  function isLowSurrogate(code) {
    return code >= 0xDC00 && code <= 0xDFFF;
  }

  function regionsSampleEqual(a, aStart, b, bStart, len) {
    if (len <= 0) return true;
    if (len <= 32) {
      for (let i = 0; i < len; i++) {
        if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) return false;
      }
      return true;
    }
    for (let i = 0; i < 8; i++) {
      if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) return false;
      if (a.charCodeAt(aStart + len - 1 - i) !== b.charCodeAt(bStart + len - 1 - i)) return false;
    }
    const step = len >> 3;
    for (let i = step; i < len - 8; i += step) {
      if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) return false;
    }
    return true;
  }

  function regionsEqualExact(a, aStart, b, bStart, len) {
    if (len <= 0) return true;
    if (a.charCodeAt(aStart) !== b.charCodeAt(bStart)) return false;
    if (len > 1 && a.charCodeAt(aStart + len - 1) !== b.charCodeAt(bStart + len - 1)) return false;
    if (len > 2 && a.charCodeAt(aStart + (len >> 1)) !== b.charCodeAt(bStart + (len >> 1))) return false;
    if (len <= 256) {
      for (let i = 1; i < len - 1; i++) {
        if (a.charCodeAt(aStart + i) !== b.charCodeAt(bStart + i)) return false;
      }
      return true;
    }
    const CHUNK = 4096;
    for (let off = 0; off < len; off += CHUNK) {
      const end = off + CHUNK < len ? off + CHUNK : len;
      if (a.slice(aStart + off, aStart + end) !== b.slice(bStart + off, bStart + end)) return false;
    }
    return true;
  }

  // Surrogate-safe minimal changed span between two strings (matches app.js changedSpan):
  // text.substring(from, oldEnd) became next.substring(from, newEnd).
  function changedSpan(text, next, selBefore, selAfter, trustedHint) {
    const a = String(text == null ? '' : text);
    const b = String(next == null ? '' : next);
    const aLen = a.length;
    const bLen = b.length;

    // Fast path using selection hints (zero-allocation O(1) verification for trusted single-edit
    // beforeinput/input hints; exact bounded-chunk verification otherwise).
    if (selBefore && selAfter && typeof selBefore.start === 'number' && typeof selAfter.start === 'number') {
      let from = Math.max(0, Math.min(selBefore.start, selAfter.start, aLen, bLen));
      if (from > 0 && isHighSurrogate(a.charCodeAt(from - 1))) from--;
      const maxTail = Math.min(aLen - from, bLen - from);
      let tail = 0;
      if (typeof selBefore.end === 'number' && typeof selAfter.end === 'number') {
        tail = Math.max(0, Math.min(aLen - selBefore.end, bLen - selAfter.end, maxTail));
        if (tail > 0 && isLowSurrogate(a.charCodeAt(aLen - tail))) tail--;
      }
      const checkRegion = trustedHint === true ? regionsSampleEqual : regionsEqualExact;
      if (
        checkRegion(a, 0, b, 0, from) &&
        checkRegion(a, aLen - tail, b, bLen - tail, tail)
      ) {
        // Trim any extra common prefix/suffix inside the hinted window (usually <= a few chars).
        const innerMax = Math.min(aLen - tail, bLen - tail);
        while (from < innerMax && a.charCodeAt(from) === b.charCodeAt(from)) from++;
        while (tail < maxTail && from < aLen - tail && from < bLen - tail &&
          a.charCodeAt(aLen - 1 - tail) === b.charCodeAt(bLen - 1 - tail)) {
          tail++;
        }
        if (from > 0 && isHighSurrogate(a.charCodeAt(from - 1))) from--;
        if (tail > 0 && isLowSurrogate(a.charCodeAt(aLen - tail))) tail--;
        return { from: from, oldEnd: aLen - tail, newEnd: bLen - tail };
      }
    }

    const max = Math.min(aLen, bLen);
    let from = 0;
    while (from + 16384 <= max && a.slice(from, from + 16384) === b.slice(from, from + 16384)) from += 16384;
    while (from + 2048 <= max && a.slice(from, from + 2048) === b.slice(from, from + 2048)) from += 2048;
    while (from + 256 <= max && a.slice(from, from + 256) === b.slice(from, from + 256)) from += 256;
    while (from + 32 <= max && a.slice(from, from + 32) === b.slice(from, from + 32)) from += 32;
    while (from < max && a.charCodeAt(from) === b.charCodeAt(from)) from++;
    let tail = 0;
    const rem = max - from;
    while (tail + 16384 <= rem && a.slice(aLen - tail - 16384, aLen - tail) === b.slice(bLen - tail - 16384, bLen - tail)) tail += 16384;
    while (tail + 2048 <= rem && a.slice(aLen - tail - 2048, aLen - tail) === b.slice(bLen - tail - 2048, bLen - tail)) tail += 2048;
    while (tail + 256 <= rem && a.slice(aLen - tail - 256, aLen - tail) === b.slice(bLen - tail - 256, bLen - tail)) tail += 256;
    while (tail + 32 <= rem && a.slice(aLen - tail - 32, aLen - tail) === b.slice(bLen - tail - 32, bLen - tail)) tail += 32;
    while (tail < rem && a.charCodeAt(aLen - 1 - tail) === b.charCodeAt(bLen - 1 - tail)) tail++;
    if (from > 0 && isHighSurrogate(a.charCodeAt(from - 1))) from--;
    if (tail > 0 && isLowSurrogate(a.charCodeAt(aLen - tail))) tail--;
    return { from: from, oldEnd: aLen - tail, newEnd: bLen - tail };
  }

  function isWhitespaceChar(ch) {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\u3000';
  }

  function estimateEntryBytes(removed, inserted) {
    return ENTRY_OVERHEAD_BYTES + (removed.length + inserted.length) * 2;
  }

  function normalizeSelection(sel, fallbackStart, fallbackEnd) {
    if (sel && typeof sel.start === 'number' && typeof sel.end === 'number') {
      return { start: Math.max(0, sel.start), end: Math.max(0, sel.end) };
    }
    return { start: Math.max(0, fallbackStart), end: Math.max(0, fallbackEnd) };
  }

  function clamp(n, min, max) {
    if (typeof n !== 'number' || isNaN(n)) return min;
    return n < min ? min : (n > max ? max : n);
  }

  function createManager(options) {
    const opts = options || {};
    const maxEntries = typeof opts.maxEntries === 'number' && opts.maxEntries > 0 ? Math.floor(opts.maxEntries) : DEFAULT_MAX_ENTRIES;
    const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : DEFAULT_MAX_BYTES;
    const coalesceMs = typeof opts.coalesceMs === 'number' && opts.coalesceMs >= 0 ? opts.coalesceMs : DEFAULT_COALESCE_MS;
    const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;

    const tabs = new Map();

    function ensureState(tabId, initialText) {
      let st = tabs.get(tabId);
      if (!st) {
        const initStr = typeof initialText === 'string' ? initialText : '';
        st = {
          undoStack: [],
          redoStack: [],
          lastText: initStr,
          expectedLen: initStr.length,
          pendingDeltas: [],
          hasBaseline: typeof initialText === 'string',
          batchOpen: false,
          totalBytes: 0,
        };
        tabs.set(tabId, st);
      }
      return st;
    }

    function materializeLastText(st) {
      if (!st || !st.pendingDeltas || st.pendingDeltas.length === 0) return;
      let text = st.lastText;
      const deltas = st.pendingDeltas;
      for (let i = 0; i < deltas.length; i++) {
        const d = deltas[i];
        if (d.pos < 0 || d.pos + d.removedLen > text.length) {
          st.pendingDeltas.length = 0;
          return;
        }
        text = text.slice(0, d.pos) + d.inserted + text.slice(d.pos + d.removedLen);
      }
      st.lastText = text;
      st.expectedLen = text.length;
      st.pendingDeltas.length = 0;
    }

    function appendPendingDelta(st, pos, removedLen, inserted) {
      const list = st.pendingDeltas;
      if (list.length > 0 && removedLen === 0 && inserted.length > 0) {
        const last = list[list.length - 1];
        if (last.removedLen === 0 && pos === last.pos + last.inserted.length) {
          last.inserted += inserted;
          return;
        }
      }
      list.push({ pos: pos, removedLen: removedLen, inserted: inserted });
    }

    function clearRedo(st) {
      if (st.redoStack.length === 0) return;
      for (let i = 0; i < st.redoStack.length; i++) {
        st.totalBytes -= st.redoStack[i].bytes;
      }
      st.redoStack.length = 0;
      if (st.totalBytes < 0) st.totalBytes = 0;
    }

    function enforceBounds(st) {
      while (st.undoStack.length > maxEntries || (st.undoStack.length > 1 && st.totalBytes > maxBytes)) {
        const dropped = st.undoStack.shift();
        if (dropped) {
          st.totalBytes -= dropped.bytes;
        }
      }
      while (st.redoStack.length > maxEntries || (st.redoStack.length > 1 && st.totalBytes > maxBytes)) {
        const dropped = st.redoStack.shift();
        if (dropped) {
          st.totalBytes -= dropped.bytes;
        }
      }
      if (st.totalBytes < 0) st.totalBytes = 0;
    }

    function clearStacks(st) {
      st.undoStack.length = 0;
      st.redoStack.length = 0;
      st.pendingDeltas.length = 0;
      st.totalBytes = 0;
      st.batchOpen = false;
    }

    function syncBaseline(tabId, text) {
      if (!tabId) return;
      const str = typeof text === 'string' ? text : '';
      const st = ensureState(tabId, str);
      materializeLastText(st);
      if (!st.hasBaseline) {
        st.lastText = str;
        st.expectedLen = str.length;
        st.hasBaseline = true;
        st.batchOpen = false;
      } else if (st.lastText !== str) {
        clearStacks(st);
        st.lastText = str;
        st.expectedLen = str.length;
        st.hasBaseline = true;
      }
    }

    function reset(tabId, text) {
      if (!tabId) return;
      const str = typeof text === 'string' ? text : '';
      const st = ensureState(tabId, str);
      clearStacks(st);
      st.lastText = str;
      st.expectedLen = str.length;
      st.hasBaseline = true;
    }

    function flush(tabId) {
      if (!tabId) return;
      const st = tabs.get(tabId);
      if (st) st.batchOpen = false;
    }

    function canCoalesceInsert(prev, pos, removed, inserted, ts) {
      if (prev.removed.length !== 0 || prev.inserted.length === 0) return false;
      if (removed.length !== 0 || inserted.length !== 1) return false;
      if (ts - prev.ts > coalesceMs) return false;
      if (pos !== prev.pos + prev.inserted.length) return false;
      // Break coalescing on newlines and whitespace boundaries
      const ch = inserted.charAt(0);
      if (ch === '\n' || ch === '\r') return false;
      const prevLast = prev.inserted.charAt(prev.inserted.length - 1);
      if (prevLast === '\n' || prevLast === '\r') return false;
      if (isWhitespaceChar(ch) !== isWhitespaceChar(prevLast)) return false;
      return true;
    }

    function canCoalesceDelete(prev, pos, removed, inserted, ts) {
      if (prev.inserted.length !== 0 || prev.removed.length === 0) return false;
      if (inserted.length !== 0 || removed.length !== 1) return false;
      if (ts - prev.ts > coalesceMs) return false;
      const ch = removed.charAt(0);
      if (ch === '\n' || ch === '\r') return false;
      // Backspace: deleting immediately before prev.pos
      if (pos + removed.length === prev.pos) {
        const prevFirst = prev.removed.charAt(0);
        if (prevFirst === '\n' || prevFirst === '\r') return false;
        if (isWhitespaceChar(ch) !== isWhitespaceChar(prevFirst)) return false;
        return 'backward';
      }
      // Forward delete: deleting at prev.pos
      if (pos === prev.pos) {
        const prevLast = prev.removed.charAt(prev.removed.length - 1);
        if (prevLast === '\n' || prevLast === '\r') return false;
        if (isWhitespaceChar(ch) !== isWhitespaceChar(prevLast)) return false;
        return 'forward';
      }
      return false;
    }

    function pushDelta(st, pos, removed, inserted, selBefore, selAfter, scrollTop, ts, atomic) {
      clearRedo(st);

      const top = st.undoStack.length > 0 ? st.undoStack[st.undoStack.length - 1] : null;
      let coalesced = false;

      if (!atomic && st.batchOpen && top) {
        if (canCoalesceInsert(top, pos, removed, inserted, ts)) {
          const oldBytes = top.bytes;
          top.inserted += inserted;
          top.selAfter = selAfter;
          top.scrollTop = scrollTop;
          top.ts = ts;
          top.bytes = estimateEntryBytes(top.removed, top.inserted);
          st.totalBytes += (top.bytes - oldBytes);
          coalesced = true;
        } else {
          const delDir = canCoalesceDelete(top, pos, removed, inserted, ts);
          if (delDir === 'backward') {
            const oldBytes = top.bytes;
            top.pos = pos;
            top.removed = removed + top.removed;
            top.selAfter = selAfter;
            top.scrollTop = scrollTop;
            top.ts = ts;
            top.bytes = estimateEntryBytes(top.removed, top.inserted);
            st.totalBytes += (top.bytes - oldBytes);
            coalesced = true;
          } else if (delDir === 'forward') {
            const oldBytes = top.bytes;
            top.removed = top.removed + removed;
            top.selAfter = selAfter;
            top.scrollTop = scrollTop;
            top.ts = ts;
            top.bytes = estimateEntryBytes(top.removed, top.inserted);
            st.totalBytes += (top.bytes - oldBytes);
            coalesced = true;
          }
        }
      }

      if (!coalesced) {
        const bytes = estimateEntryBytes(removed, inserted);
        st.undoStack.push({
          pos: pos,
          removed: removed,
          inserted: inserted,
          selBefore: selBefore,
          selAfter: selAfter,
          scrollTop: scrollTop,
          ts: ts,
          bytes: bytes,
        });
        st.totalBytes += bytes;
      }

      // Atomic edits (paste, Tab indent, Find/Replace, IME commit, BulkInsert) never coalesce with next typing.
      // Single-char typing/deletion opens a batch unless it was a newline.
      if (atomic) {
        st.batchOpen = false;
      } else if ((removed.length === 0 && inserted.length === 1 && inserted !== '\n' && inserted !== '\r') ||
                 (inserted.length === 0 && removed.length === 1 && removed !== '\n' && removed !== '\r')) {
        st.batchOpen = true;
      } else {
        st.batchOpen = false;
      }

      enforceBounds(st);
    }

    function recordDelta(tabId, delta, recordOpts) {
      if (!tabId || !delta || typeof delta.pos !== 'number') return false;
      const pos = Math.floor(delta.pos);
      const removed = typeof delta.removed === 'string' ? delta.removed : '';
      const inserted = typeof delta.inserted === 'string' ? delta.inserted : '';
      if (removed.length === 0 && inserted.length === 0) return false;
      const st = tabs.get(tabId);
      if (!st || !st.hasBaseline) return false;
      if (pos < 0 || pos + removed.length > st.expectedLen) return false;

      const o = recordOpts || {};
      const ts = typeof o.now === 'number' ? o.now : nowFn();
      const atomic = !!o.atomic;
      const scrollTop = typeof o.scrollTop === 'number' && !isNaN(o.scrollTop) ? o.scrollTop : 0;

      const oldEnd = pos + removed.length;
      const newEnd = pos + inserted.length;
      const defaultBeforeStart = (removed.length === 1 && inserted.length === 0) ? oldEnd : pos;
      const selBefore = normalizeSelection(o.selBefore || delta.selBefore, defaultBeforeStart, oldEnd);
      const selAfter = normalizeSelection(o.selAfter || delta.selAfter, newEnd, newEnd);

      pushDelta(st, pos, removed, inserted, selBefore, selAfter, scrollTop, ts, atomic);
      appendPendingDelta(st, pos, removed.length, inserted);
      st.expectedLen += inserted.length - removed.length;
      return true;
    }

    function record(tabId, nextText, recordOpts) {
      if (!tabId || typeof nextText !== 'string') return false;
      const o = recordOpts || {};
      const st = ensureState(tabId, typeof o.prevText === 'string' ? o.prevText : '');
      materializeLastText(st);
      const prevText = typeof o.prevText === 'string' ? o.prevText : st.lastText;

      if (prevText === nextText) {
        st.lastText = nextText;
        st.expectedLen = nextText.length;
        st.hasBaseline = true;
        return false;
      }

      const span = changedSpan(prevText, nextText, o.selBefore, o.selAfter, !!o.trustedHint);
      const pos = span.from;
      const removed = prevText.substring(span.from, span.oldEnd);
      const inserted = nextText.substring(span.from, span.newEnd);
      const ts = typeof o.now === 'number' ? o.now : nowFn();
      const atomic = !!o.atomic;
      const scrollTop = typeof o.scrollTop === 'number' && !isNaN(o.scrollTop) ? o.scrollTop : 0;

      // Default selection before/after if caller did not capture them explicitly
      const defaultBeforeStart = (removed.length === 1 && inserted.length === 0) ? span.oldEnd : span.from;
      const defaultBeforeEnd = span.oldEnd;
      const selBefore = normalizeSelection(o.selBefore, defaultBeforeStart, defaultBeforeEnd);
      const selAfter = normalizeSelection(o.selAfter, span.newEnd, span.newEnd);

      pushDelta(st, pos, removed, inserted, selBefore, selAfter, scrollTop, ts, atomic);

      st.lastText = nextText;
      st.expectedLen = nextText.length;
      st.pendingDeltas.length = 0;
      st.hasBaseline = true;
      return true;
    }

    function undo(tabId, currentText) {
      if (!tabId) return null;
      const st = tabs.get(tabId);
      if (!st || st.undoStack.length === 0) return null;
      st.batchOpen = false;
      materializeLastText(st);

      const text = typeof currentText === 'string' ? currentText : st.lastText;
      const entry = st.undoStack[st.undoStack.length - 1];

      // Guard against unexpected external text drift
      if (text !== st.lastText ||
          entry.pos > text.length ||
          text.slice(entry.pos, entry.pos + entry.inserted.length) !== entry.inserted) {
        clearStacks(st);
        st.lastText = text;
        st.expectedLen = text.length;
        st.hasBaseline = true;
        return null;
      }

      st.undoStack.pop();
      const restoredText = text.slice(0, entry.pos) + entry.removed + text.slice(entry.pos + entry.inserted.length);
      st.redoStack.push(entry);
      st.lastText = restoredText;
      st.expectedLen = restoredText.length;
      st.hasBaseline = true;
      enforceBounds(st);

      return {
        text: restoredText,
        pos: entry.pos,
        oldEnd: entry.pos + entry.inserted.length,
        replacement: entry.removed,
        selStart: clamp(entry.selBefore.start, 0, restoredText.length),
        selEnd: clamp(entry.selBefore.end, 0, restoredText.length),
        scrollTop: entry.scrollTop,
      };
    }

    function redo(tabId, currentText) {
      if (!tabId) return null;
      const st = tabs.get(tabId);
      if (!st || st.redoStack.length === 0) return null;
      st.batchOpen = false;
      materializeLastText(st);

      const text = typeof currentText === 'string' ? currentText : st.lastText;
      const entry = st.redoStack[st.redoStack.length - 1];

      // Guard against unexpected external text drift
      if (text !== st.lastText ||
          entry.pos > text.length ||
          text.slice(entry.pos, entry.pos + entry.removed.length) !== entry.removed) {
        clearStacks(st);
        st.lastText = text;
        st.expectedLen = text.length;
        st.hasBaseline = true;
        return null;
      }

      st.redoStack.pop();
      const restoredText = text.slice(0, entry.pos) + entry.inserted + text.slice(entry.pos + entry.removed.length);
      st.undoStack.push(entry);
      st.lastText = restoredText;
      st.expectedLen = restoredText.length;
      st.hasBaseline = true;
      enforceBounds(st);

      return {
        text: restoredText,
        pos: entry.pos,
        oldEnd: entry.pos + entry.removed.length,
        replacement: entry.inserted,
        selStart: clamp(entry.selAfter.start, 0, restoredText.length),
        selEnd: clamp(entry.selAfter.end, 0, restoredText.length),
        scrollTop: entry.scrollTop,
      };
    }

    function canUndo(tabId) {
      const st = tabs.get(tabId);
      return !!(st && st.undoStack.length > 0);
    }

    function canRedo(tabId) {
      const st = tabs.get(tabId);
      return !!(st && st.redoStack.length > 0);
    }

    function getLastText(tabId) {
      const st = tabs.get(tabId);
      if (!st || !st.hasBaseline) return undefined;
      materializeLastText(st);
      return st.lastText;
    }

    function getStats(tabId) {
      const st = tabs.get(tabId);
      if (!st) return { undoCount: 0, redoCount: 0, totalBytes: 0, hasTab: false };
      return {
        undoCount: st.undoStack.length,
        redoCount: st.redoStack.length,
        totalBytes: st.totalBytes,
        hasTab: true,
      };
    }

    function shiftOffsetForTransient(off, pos, removedLen, insertedLen, maxLen) {
      if (typeof off !== 'number' || isNaN(off)) return 0;
      const delta = insertedLen - removedLen;
      let next;
      if (off <= pos) {
        next = off;
      } else if (off >= pos + removedLen) {
        next = off + delta;
      } else {
        next = pos + insertedLen;
      }
      return clamp(next, 0, maxLen);
    }

    function shiftStackForTransient(stack, pos, removedLen, insertedLen, maxLen, isRedo) {
      const delta = insertedLen - removedLen;
      for (let i = 0; i < stack.length; i++) {
        const entry = stack[i];
        const spanLen = isRedo ? entry.removed.length : entry.inserted.length;
        if (pos + removedLen <= entry.pos && !(pos === entry.pos && removedLen === 0 && spanLen === 0)) {
          entry.pos = clamp(entry.pos + delta, 0, maxLen);
        }
        if (entry.selBefore) {
          entry.selBefore = {
            start: shiftOffsetForTransient(entry.selBefore.start, pos, removedLen, insertedLen, maxLen),
            end: shiftOffsetForTransient(entry.selBefore.end, pos, removedLen, insertedLen, maxLen),
          };
        }
        if (entry.selAfter) {
          entry.selAfter = {
            start: shiftOffsetForTransient(entry.selAfter.start, pos, removedLen, insertedLen, maxLen),
            end: shiftOffsetForTransient(entry.selAfter.end, pos, removedLen, insertedLen, maxLen),
          };
        }
      }
    }

    // Applies a transient in-document edit (inserting, updating, or removing an AI/voice
    // waiting marker) without creating an undo entry or clearing redo history. Shifts
    // existing undo/redo coordinates so prior and subsequent user edits stay valid.
    function applyTransientEdit(tabId, pos, removedLen, inserted) {
      if (!tabId || typeof pos !== 'number') return false;
      const st = tabs.get(tabId);
      if (!st || !st.hasBaseline) return false;
      materializeLastText(st);
      const start = Math.floor(pos);
      const remLen = typeof removedLen === 'number' && removedLen > 0 ? Math.floor(removedLen) : 0;
      const ins = typeof inserted === 'string' ? inserted : '';
      if (start < 0 || start + remLen > st.lastText.length) return false;

      const nextText = st.lastText.slice(0, start) + ins + st.lastText.slice(start + remLen);
      st.lastText = nextText;
      st.expectedLen = nextText.length;
      st.pendingDeltas.length = 0;
      st.batchOpen = false;

      if (remLen !== 0 || ins.length !== 0) {
        shiftStackForTransient(st.undoStack, start, remLen, ins.length, nextText.length, false);
        shiftStackForTransient(st.redoStack, start, remLen, ins.length, nextText.length, true);
      }
      return true;
    }

    // Replaces a transient waiting marker at [pos, pos + markerLen) with the final delivered
    // text as ONE atomic undo step whose reverse restores `originalText` (never the marker).
    // If `replacementText === originalText`, removes the marker transiently with no undo entry.
    function commitTransientReplacement(tabId, pos, markerLen, originalText, replacementText, recordOpts) {
      if (!tabId || typeof pos !== 'number') return false;
      const orig = typeof originalText === 'string' ? originalText : '';
      const repl = typeof replacementText === 'string' ? replacementText : '';
      const start = Math.floor(pos);
      const mLen = typeof markerLen === 'number' && markerLen > 0 ? Math.floor(markerLen) : 0;
      if (!applyTransientEdit(tabId, start, mLen, orig)) return false;
      if (orig === repl) return false;

      const st = tabs.get(tabId);
      const o = Object.assign({}, recordOpts, { atomic: true });
      if (o.selBefore && typeof o.selBefore.start === 'number' && typeof o.selBefore.end === 'number' && st) {
        const cleanLen = st.lastText.length;
        o.selBefore = {
          start: shiftOffsetForTransient(o.selBefore.start, start, mLen, orig.length, cleanLen),
          end: shiftOffsetForTransient(o.selBefore.end, start, mLen, orig.length, cleanLen),
        };
      }
      const recorded = recordDelta(tabId, {
        pos: start,
        removed: orig,
        inserted: repl,
      }, o);
      if (st) materializeLastText(st);
      return recorded;
    }

    function deleteTab(tabId) {
      if (!tabId) return false;
      return tabs.delete(tabId);
    }

    function clear() {
      tabs.clear();
    }

    return {
      syncBaseline: syncBaseline,
      reset: reset,
      flush: flush,
      record: record,
      recordDelta: recordDelta,
      applyTransientEdit: applyTransientEdit,
      commitTransientReplacement: commitTransientReplacement,
      undo: undo,
      redo: redo,
      canUndo: canUndo,
      canRedo: canRedo,
      getLastText: getLastText,
      getStats: getStats,
      deleteTab: deleteTab,
      clear: clear,
    };
  }

  const defaultManager = createManager();

  const api = {
    DEFAULT_MAX_ENTRIES: DEFAULT_MAX_ENTRIES,
    DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES,
    DEFAULT_COALESCE_MS: DEFAULT_COALESCE_MS,
    changedSpan: changedSpan,
    createManager: createManager,
    syncBaseline: defaultManager.syncBaseline,
    reset: defaultManager.reset,
    flush: defaultManager.flush,
    record: defaultManager.record,
    recordDelta: defaultManager.recordDelta,
    applyTransientEdit: defaultManager.applyTransientEdit,
    commitTransientReplacement: defaultManager.commitTransientReplacement,
    undo: defaultManager.undo,
    redo: defaultManager.redo,
    canUndo: defaultManager.canUndo,
    canRedo: defaultManager.canRedo,
    getLastText: defaultManager.getLastText,
    getStats: defaultManager.getStats,
    deleteTab: defaultManager.deleteTab,
    clear: defaultManager.clear,
  };

  global.TabUndoHistory = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
