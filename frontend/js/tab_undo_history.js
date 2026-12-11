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

  // Surrogate-safe minimal changed span between two strings (matches app.js changedSpan):
  // text.substring(from, oldEnd) became next.substring(from, newEnd).
  function changedSpan(text, next) {
    const a = String(text == null ? '' : text);
    const b = String(next == null ? '' : next);
    const max = Math.min(a.length, b.length);
    let from = 0;
    while (from < max && a.charCodeAt(from) === b.charCodeAt(from)) from++;
    let tail = 0;
    while (tail < max - from && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail++;
    if (from > 0 && isHighSurrogate(a.charCodeAt(from - 1))) from--;
    if (tail > 0 && isLowSurrogate(a.charCodeAt(a.length - tail))) tail--;
    return { from: from, oldEnd: a.length - tail, newEnd: b.length - tail };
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
        st = {
          undoStack: [],
          redoStack: [],
          lastText: typeof initialText === 'string' ? initialText : '',
          hasBaseline: typeof initialText === 'string',
          batchOpen: false,
          totalBytes: 0,
        };
        tabs.set(tabId, st);
      }
      return st;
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

    function syncBaseline(tabId, text) {
      if (!tabId) return;
      const str = typeof text === 'string' ? text : '';
      const st = ensureState(tabId, str);
      if (!st.hasBaseline || st.lastText !== str) {
        st.lastText = str;
        st.hasBaseline = true;
        st.batchOpen = false;
      }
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

    function record(tabId, nextText, recordOpts) {
      if (!tabId || typeof nextText !== 'string') return false;
      const o = recordOpts || {};
      const st = ensureState(tabId, typeof o.prevText === 'string' ? o.prevText : '');
      const prevText = typeof o.prevText === 'string' ? o.prevText : st.lastText;

      if (prevText === nextText) {
        st.lastText = nextText;
        st.hasBaseline = true;
        return false;
      }

      const span = changedSpan(prevText, nextText);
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

      st.lastText = nextText;
      st.hasBaseline = true;
      enforceBounds(st);
      return true;
    }

    function undo(tabId, currentText) {
      if (!tabId) return null;
      const st = tabs.get(tabId);
      if (!st || st.undoStack.length === 0) return null;
      st.batchOpen = false;

      const text = typeof currentText === 'string' ? currentText : st.lastText;
      const entry = st.undoStack[st.undoStack.length - 1];

      // Guard against unexpected external text drift
      if (entry.pos > text.length || text.slice(entry.pos, entry.pos + entry.inserted.length) !== entry.inserted) {
        return null;
      }

      st.undoStack.pop();
      const restoredText = text.slice(0, entry.pos) + entry.removed + text.slice(entry.pos + entry.inserted.length);
      st.redoStack.push(entry);
      st.lastText = restoredText;
      st.hasBaseline = true;
      enforceBounds(st);

      return {
        text: restoredText,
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

      const text = typeof currentText === 'string' ? currentText : st.lastText;
      const entry = st.redoStack[st.redoStack.length - 1];

      if (entry.pos > text.length || text.slice(entry.pos, entry.pos + entry.removed.length) !== entry.removed) {
        return null;
      }

      st.redoStack.pop();
      const restoredText = text.slice(0, entry.pos) + entry.inserted + text.slice(entry.pos + entry.removed.length);
      st.undoStack.push(entry);
      st.lastText = restoredText;
      st.hasBaseline = true;
      enforceBounds(st);

      return {
        text: restoredText,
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
      return st && st.hasBaseline ? st.lastText : undefined;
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

    function deleteTab(tabId) {
      if (!tabId) return false;
      return tabs.delete(tabId);
    }

    function clear() {
      tabs.clear();
    }

    return {
      syncBaseline: syncBaseline,
      flush: flush,
      record: record,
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
    flush: defaultManager.flush,
    record: defaultManager.record,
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
