// syki::sok: putting a long, many-line text into a note without freezing the window.
//
//   BulkInsert.wanted(text, noteText) -> boolean   is the plain insert too slow for this text in this note?
//   BulkInsert.exec(editor, text) -> boolean       inserts `text` at the selection of the focused editor, in one step
//
// Why. Every insertion that must stay one Ctrl+Z step (an AI answer, an agent or command result, a pasted table, a write over the
// JSON-RPC port) goes through document.execCommand('insertText'). Chromium applies that command one line at a time, and each
// line costs a pass over the whole textarea plus its own `input` event (which the app answers each time): the time grows with
// (new lines) x (lines already in the note). Measured in Edge: 2,000 lines into an empty note ~2.2 s (~5.8 s in the app, where
// every event runs the app's handlers), 100 lines into a 20,000-line note ~2 s, 4,000 lines ~20 s, 100,000 lines never ends.
// The 'insertHTML' command with the text escaped inserts the very same characters as ONE editing step: a native undo entry, no
// per-line work (2,000 lines ~25 ms, 100,000 lines ~0.9 s), and ONE input event.
//
// A short text, or a long one into a short note, keeps the plain command (wanted() says no): that path is the proven one and is
// already instant, and typing never comes here. The callers still compare the note with what it must be afterwards and set
// it directly if the command changed a character, exactly as they do for 'insertText'.
//
// Pure apart from exec(); nothing runs until a long text is inserted, so it costs nothing at start-up.
(function (global) {
  'use strict';

  // Fewer new lines than this never count as "long", whatever the size of the note (a Tab, an Enter, a pasted sentence).
  const MIN_NEWLINES = 8;
  const __perfKb = (typeof window !== 'undefined' && window.__sykiPreload && window.__sykiPreload.perf && window.__sykiPreload.perf.keyboard) || {};
  // The plain command's cost is about newlines x (lines in the note + newlines) microseconds (see above); this is ~20 ms of it.
  const WORK_LIMIT = (__perfKb.bulkInsertWorkLimit >= 8000 && __perfKb.bulkInsertWorkLimit <= 40000)
    ? __perfKb.bulkInsertWorkLimit
    : 20000;

  function countNewlines(text) {
    let n = 0;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
    return n;
  }

  // text: what is about to be inserted; noteText: what the editor holds now (before the insertion).
  function wanted(text, noteText) {
    if (typeof text !== 'string' || text.length < MIN_NEWLINES) return false;
    const added = countNewlines(text);
    if (added < MIN_NEWLINES) return false;
    return added * (countNewlines(String(noteText || '')) + added) >= WORK_LIMIT;
  }

  // Text -> the HTML that reads back as exactly that text. Line breaks stay as they are: the editor keeps them (white-space: pre-wrap),
  // and this way the command needs no <br> elements to unwrap.
  function escapeHtml(text) {
    if (typeof text !== 'string') text = String(text == null ? '' : text);
    if (text.indexOf('&') === -1 && text.indexOf('<') === -1 && text.indexOf('>') === -1) return text;
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Replaces the selection of `editor` with `text`. On a focused editable textarea, attempts
  // document.execCommand('insertHTML', false, escapeHtml(text)) so Chromium patches the shadow DOM
  // incrementally in one step instead of rebuilding every line node. Verifies exact text fidelity,
  // deduplicates native `input` events, and falls back cleanly to setRangeText or .value slicing.
  function exec(editor, text, opts) {
    if (typeof text !== 'string' || !editor || editor.disabled || editor.readOnly) {
      return false;
    }
    const hasSetRangeText = typeof editor.setRangeText === 'function';
    const hasVal = typeof editor.value === 'string';
    if (!hasSetRangeText && !hasVal) {
      return false;
    }
    const before = hasVal ? editor.value : '';
    const len = before.length;
    let start = typeof editor.selectionStart === 'number' && !isNaN(editor.selectionStart) ? editor.selectionStart : len;
    let end = typeof editor.selectionEnd === 'number' && !isNaN(editor.selectionEnd) ? editor.selectionEnd : start;
    if (start < 0) start = 0;
    if (hasVal && start > len) start = len;
    if (end < start) end = start;
    if (hasVal && end > len) end = len;

    const o = opts || {};
    const selBefore = (o.selBefore && typeof o.selBefore.start === 'number' && typeof o.selBefore.end === 'number')
      ? { start: o.selBefore.start, end: o.selBefore.end }
      : { start: start, end: end };
    const expected = hasVal ? before.slice(0, start) + text + before.slice(end) : null;
    const ve = editor.__sykiVirtualEditor;
    if (ve && typeof ve.applyTransaction === 'function') {
      editor.__sykiBulkInsertAtomic = true;
      editor.__sykiBulkInsertSelBefore = selBefore;
      try {
        ve.applyTransaction(start, end, text, {
          selAfter: o.selAfter,
          dispatchInput: o.dispatchInput !== false,
          inputType: 'insertText'
        });
      } finally {
        editor.__sykiBulkInsertAtomic = false;
        editor.__sykiBulkInsertSelBefore = null;
      }
      return true;
    }

    const doc = editor.ownerDocument || global.document;
    const canExec = !!(doc && typeof doc.execCommand === 'function' && doc.activeElement === editor);

    editor.__sykiBulkInsertAtomic = true;
    editor.__sykiBulkInsertSelBefore = selBefore;
    try {
      let seen = false;
      let usedExec = false;

      if (canExec) {
        const mark = function () { seen = true; };
        const canListen = typeof editor.addEventListener === 'function' && typeof editor.removeEventListener === 'function';
        if (canListen) editor.addEventListener('input', mark, true);
        let ok = false;
        try {
          ok = !!doc.execCommand('insertHTML', false, escapeHtml(text));
        } catch (_) {
          ok = false;
        } finally {
          if (canListen) editor.removeEventListener('input', mark, true);
        }
        if (ok && (!hasVal || editor.value === expected)) {
          usedExec = true;
        }
      }

      if (!usedExec) {
        if (hasSetRangeText && (!hasVal || editor.value === before)) {
          editor.setRangeText(text, start, end, 'end');
        } else if (hasVal) {
          editor.value = expected;
        }
      }

      const nextLen = typeof editor.value === 'string' ? editor.value.length : (start + text.length);
      let afterStart = start + text.length;
      let afterEnd = afterStart;
      if (o.selAfter && typeof o.selAfter.start === 'number' && typeof o.selAfter.end === 'number') {
        afterStart = Math.max(0, Math.min(nextLen, o.selAfter.start));
        afterEnd = Math.max(afterStart, Math.min(nextLen, o.selAfter.end));
      } else {
        afterStart = Math.max(0, Math.min(nextLen, afterStart));
        afterEnd = afterStart;
      }

      if (o.selAfter || !hasSetRangeText || editor.selectionStart !== afterStart || editor.selectionEnd !== afterEnd) {
        if (typeof editor.setSelectionRange === 'function') {
          editor.setSelectionRange(afterStart, afterEnd);
        } else {
          editor.selectionStart = afterStart;
          editor.selectionEnd = afterEnd;
        }
      }

      if (!seen && o.dispatchInput !== false && typeof editor.dispatchEvent === 'function') {
        const Ev = typeof global.InputEvent === 'function' ? global.InputEvent : global.Event;
        if (typeof Ev === 'function') {
          editor.dispatchEvent(new Ev('input', { bubbles: true, inputType: 'insertText' }));
        }
      }
    } finally {
      editor.__sykiBulkInsertAtomic = false;
      editor.__sykiBulkInsertSelBefore = null;
    }
    return true;
  }

  const api = { wanted: wanted, exec: exec, escapeHtml: escapeHtml, MIN_NEWLINES: MIN_NEWLINES, WORK_LIMIT: WORK_LIMIT };
  global.BulkInsert = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
