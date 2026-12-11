// Pure, zero-DOM Markdown editing engine for syki.
//
// Every operation returns either `null` (no-op / let default behavior run) or an edit descriptor:
//   { start, end, replacement, selStart, selEnd, noop? }
//
// Applying [start, end) -> replacement via replaceRangeWithUndo / insertTextWithUndo keeps each
// formatting toggle, list continuation, list indent/outdent, and selection auto-pair as a single
// native browser undo step (Ctrl+Z / Cmd+Z).
(function (global) {
  'use strict';

  const AUTO_PAIR_MAP = {
    '*': ['*', '*'],
    '_': ['_', '_'],
    '`': ['`', '`'],
    '[': ['[', ']'],
    '(': ['(', ')'],
    '~': ['~', '~']
  };

  function str(v) {
    return v == null ? '' : String(v);
  }

  function clamp(v, len) {
    const n = typeof v === 'number' && isFinite(v) ? Math.floor(v) : 0;
    return n < 0 ? 0 : n > len ? len : n;
  }

  function normalizeRange(text, selStart, selEnd) {
    const t = str(text);
    const len = t.length;
    const a = clamp(selStart, len);
    const b = clamp(selEnd, len);
    return a <= b ? { text: t, start: a, end: b } : { text: t, start: b, end: a };
  }

  function lineStartOf(text, pos) {
    return pos <= 0 ? 0 : text.lastIndexOf('\n', pos - 1) + 1;
  }

  function lineEndOf(text, pos) {
    const nl = text.indexOf('\n', pos);
    return nl === -1 ? text.length : nl;
  }

  function countConsecutiveBackward(text, endPos, ch) {
    let count = 0;
    for (let i = endPos - 1; i >= 0 && text.charAt(i) === ch; i--) count++;
    return count;
  }

  function countConsecutiveForward(text, startPos, ch) {
    let count = 0;
    for (let i = startPos; i < text.length && text.charAt(i) === ch; i++) count++;
    return count;
  }

  // Returns true if [a, b) is directly wrapped by `marker` on the outside.
  // Disambiguates single '*' (italic) from '**' (bold) while allowing '***' (bold+italic).
  function isWrappedOutside(text, a, b, marker) {
    const mLen = marker.length;
    if (a < mLen || b + mLen > text.length) return false;
    if (text.slice(a - mLen, a) !== marker || text.slice(b, b + mLen) !== marker) return false;
    if (marker === '*') {
      const before = countConsecutiveBackward(text, a, '*');
      const after = countConsecutiveForward(text, b, '*');
      return (before % 2 === 1) && (after % 2 === 1);
    }
    return true;
  }

  // Returns true if the selected substring itself starts and ends with `marker`.
  function isWrappedInside(selected, marker) {
    const mLen = marker.length;
    if (selected.length < mLen * 2) return false;
    if (!selected.startsWith(marker) || !selected.endsWith(marker)) return false;
    if (marker === '*') {
      const lead = countConsecutiveForward(selected, 0, '*');
      const trail = countConsecutiveBackward(selected, selected.length, '*');
      return (lead % 2 === 1) && (trail % 2 === 1);
    }
    return true;
  }

  function toggleInlineWrap(rawText, rawStart, rawEnd, marker) {
    if (!marker || typeof marker !== 'string') return null;
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    const mLen = marker.length;

    if (start === end) {
      if (isWrappedOutside(text, start, end, marker)) {
        return {
          start: start - mLen,
          end: end + mLen,
          replacement: '',
          selStart: start - mLen,
          selEnd: start - mLen
        };
      }
      return {
        start: start,
        end: end,
        replacement: marker + marker,
        selStart: start + mLen,
        selEnd: start + mLen
      };
    }

    const selected = text.slice(start, end);
    if (isWrappedOutside(text, start, end, marker)) {
      return {
        start: start - mLen,
        end: end + mLen,
        replacement: selected,
        selStart: start - mLen,
        selEnd: end - mLen
      };
    }
    if (isWrappedInside(selected, marker)) {
      const unwrapped = selected.slice(mLen, selected.length - mLen);
      return {
        start: start,
        end: end,
        replacement: unwrapped,
        selStart: start,
        selEnd: start + unwrapped.length
      };
    }

    return {
      start: start,
      end: end,
      replacement: marker + selected + marker,
      selStart: start + mLen,
      selEnd: end + mLen
    };
  }

  function insertLink(rawText, rawStart, rawEnd) {
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    if (start === end) {
      return {
        start: start,
        end: end,
        replacement: '[](url)',
        selStart: start + 1,
        selEnd: start + 1
      };
    }
    const selected = text.slice(start, end);
    const trimmed = selected.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const rep = '[](' + trimmed + ')';
      return {
        start: start,
        end: end,
        replacement: rep,
        selStart: start + 1,
        selEnd: start + 1
      };
    }
    const rep = '[' + selected + '](url)';
    const urlStart = start + 1 + selected.length + 2;
    return {
      start: start,
      end: end,
      replacement: rep,
      selStart: urlStart,
      selEnd: urlStart + 3
    };
  }

  // Collects the line range touched by [start, end]. If end > start and end sits at
  // column 0 of a new line, that trailing line is excluded (matches comment_toggle.js).
  function getTouchedBlock(text, start, end) {
    const blockStart = lineStartOf(text, start);
    let effectiveEnd = end;
    if (end > start && text.charAt(end - 1) === '\n') {
      effectiveEnd = end - 1;
    }
    const blockEnd = lineEndOf(text, effectiveEnd);
    const blockText = text.slice(blockStart, blockEnd);
    const lines = blockText.split('\n');
    return { blockStart, blockEnd, blockText, lines };
  }

  function splitLineEnding(line) {
    if (line.endsWith('\r')) {
      return { body: line.slice(0, -1), cr: '\r' };
    }
    return { body: line, cr: '' };
  }

  function toggleHeading(rawText, rawStart, rawEnd, level) {
    const lvl = Math.max(1, Math.min(6, Math.floor(Number(level) || 1)));
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    const { blockStart, blockEnd, lines } = getTouchedBlock(text, start, end);
    const targetHashes = '#'.repeat(lvl);
    const headingRe = /^([ \t]*)(#{1,6})(?:([ \t]+)(.*)|([ \t]*))$/;

    const parsed = lines.map((rawLine) => {
      const { body, cr } = splitLineEnding(rawLine);
      const m = headingRe.exec(body);
      if (m) {
        return {
          indent: m[1],
          hashes: m[2],
          rest: m[4] !== undefined ? m[4] : '',
          cr: cr,
          isTarget: m[2].length === lvl
        };
      }
      const lead = /^([ \t]*)(.*)$/.exec(body);
      return {
        indent: lead[1],
        hashes: '',
        rest: lead[2],
        cr: cr,
        isTarget: false
      };
    });

    const nonEmpty = parsed.filter((p) => p.rest.length > 0 || p.hashes.length > 0);
    const allTarget = (nonEmpty.length > 0 ? nonEmpty : parsed).every((p) => p.isTarget);

    let firstDelta = 0;
    let totalDelta = 0;
    const outLines = parsed.map((p, idx) => {
      const oldLen = lines[idx].length;
      let newBody;
      if (allTarget) {
        newBody = p.indent + p.rest;
      } else if (lines.length > 1 && p.rest.length === 0 && p.hashes.length === 0) {
        newBody = p.indent;
      } else {
        newBody = p.indent + targetHashes + ' ' + p.rest;
      }
      const newLine = newBody + p.cr;
      const delta = newLine.length - oldLen;
      if (idx === 0) firstDelta = delta;
      totalDelta += delta;
      return newLine;
    });

    const replacement = outLines.join('\n');
    let newSelStart;
    let newSelEnd;
    if (start === end) {
      newSelStart = Math.max(blockStart, start + firstDelta);
      newSelEnd = newSelStart;
    } else {
      newSelStart = Math.max(blockStart, start + firstDelta);
      newSelEnd = Math.max(newSelStart, end + totalDelta);
    }

    return {
      start: blockStart,
      end: blockEnd,
      replacement: replacement,
      selStart: newSelStart,
      selEnd: newSelEnd
    };
  }

  const TASK_PREFIX_RE = /^([ \t]*)([-*+])[ \t]+\[([ xX])\]([ \t]+)(.*)$/;
  const TASK_EMPTY_RE = /^([ \t]*)([-*+])[ \t]+\[([ xX])\]([ \t]*)$/;
  const BULLET_PREFIX_RE = /^([ \t]*)([-*+])([ \t]+)(.*)$/;
  const ORDERED_PREFIX_RE = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/;

  function parseListLine(body) {
    let m = TASK_PREFIX_RE.exec(body);
    if (m) return { type: 'task', indent: m[1], rest: m[5] };
    m = TASK_EMPTY_RE.exec(body);
    if (m) return { type: 'task', indent: m[1], rest: '' };
    m = BULLET_PREFIX_RE.exec(body);
    if (m) return { type: 'bullet', indent: m[1], rest: m[4] };
    m = ORDERED_PREFIX_RE.exec(body);
    if (m) return { type: 'ordered', indent: m[1], rest: m[4] };
    const lead = /^([ \t]*)(.*)$/.exec(body);
    return { type: 'none', indent: lead[1], rest: lead[2] };
  }

  function toggleList(rawText, rawStart, rawEnd, listType) {
    if (listType !== 'bullet' && listType !== 'ordered' && listType !== 'task') return null;
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    const { blockStart, blockEnd, lines } = getTouchedBlock(text, start, end);

    const parsed = lines.map((rawLine) => {
      const { body, cr } = splitLineEnding(rawLine);
      const info = parseListLine(body);
      return {
        type: info.type,
        indent: info.indent,
        rest: info.rest,
        cr: cr,
        isBlank: info.type === 'none' && info.rest.length === 0
      };
    });

    const candidates = lines.length === 1 ? parsed : parsed.filter((p) => !p.isBlank);
    const allMatch = candidates.length > 0 && candidates.every((p) => p.type === listType);

    let firstDelta = 0;
    let totalDelta = 0;
    let orderNum = 1;

    const outLines = parsed.map((p, idx) => {
      const oldLen = lines[idx].length;
      let newBody;
      if (lines.length > 1 && p.isBlank) {
        newBody = p.indent;
      } else if (allMatch) {
        newBody = p.indent + p.rest;
      } else if (listType === 'bullet') {
        newBody = p.indent + '- ' + p.rest;
      } else if (listType === 'ordered') {
        newBody = p.indent + orderNum + '. ' + p.rest;
        orderNum++;
      } else {
        newBody = p.indent + '- [ ] ' + p.rest;
      }
      const newLine = newBody + p.cr;
      const delta = newLine.length - oldLen;
      if (idx === 0) firstDelta = delta;
      totalDelta += delta;
      return newLine;
    });

    const replacement = outLines.join('\n');
    let newSelStart;
    let newSelEnd;
    if (start === end) {
      newSelStart = Math.max(blockStart, start + firstDelta);
      newSelEnd = newSelStart;
    } else {
      newSelStart = Math.max(blockStart, start + firstDelta);
      newSelEnd = Math.max(newSelStart, end + totalDelta);
    }

    return {
      start: blockStart,
      end: blockEnd,
      replacement: replacement,
      selStart: newSelStart,
      selEnd: newSelEnd
    };
  }

  function computeEnterContinuation(rawText, rawStart, rawEnd) {
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    if (start !== end) return null;

    const lineStart = lineStartOf(text, start);
    const lineEnd = lineEndOf(text, start);
    const rawLine = text.slice(lineStart, lineEnd);
    const { body } = splitLineEnding(rawLine);
    const caretCol = start - lineStart;

    // 1. Task list: "- [ ] text", "- [x] done", "* [X] item"
    let m = TASK_PREFIX_RE.exec(body);
    if (m) {
      const indent = m[1];
      const bullet = m[2];
      const spaceAfter = m[4];
      const content = m[5];
      const markerEndCol = body.length - content.length;
      if (caretCol < markerEndCol) return null;
      if (content.trim().length === 0) {
        return {
          start: lineStart,
          end: lineEnd,
          replacement: '',
          selStart: lineStart,
          selEnd: lineStart
        };
      }
      const insertion = '\n' + indent + bullet + ' [ ]' + spaceAfter;
      return {
        start: start,
        end: start,
        replacement: insertion,
        selStart: start + insertion.length,
        selEnd: start + insertion.length
      };
    }

    m = TASK_EMPTY_RE.exec(body);
    if (m) {
      if (caretCol < body.length) return null;
      return {
        start: lineStart,
        end: lineEnd,
        replacement: '',
        selStart: lineStart,
        selEnd: lineStart
      };
    }

    // 2. Unordered bullet list: "- item", "* item", "+ item"
    m = BULLET_PREFIX_RE.exec(body);
    if (m) {
      const indent = m[1];
      const bullet = m[2];
      const spaceAfter = m[3];
      const content = m[4];
      const markerEndCol = indent.length + bullet.length + spaceAfter.length;
      if (caretCol < markerEndCol) return null;
      if (content.trim().length === 0) {
        return {
          start: lineStart,
          end: lineEnd,
          replacement: '',
          selStart: lineStart,
          selEnd: lineStart
        };
      }
      const insertion = '\n' + indent + bullet + spaceAfter;
      return {
        start: start,
        end: start,
        replacement: insertion,
        selStart: start + insertion.length,
        selEnd: start + insertion.length
      };
    }

    // 3. Ordered list: "1. item", "12. item"
    m = ORDERED_PREFIX_RE.exec(body);
    if (m) {
      const indent = m[1];
      const numStr = m[2];
      const spaceAfter = m[3];
      const content = m[4];
      const markerEndCol = indent.length + numStr.length + 1 + spaceAfter.length;
      if (caretCol < markerEndCol) return null;
      if (content.trim().length === 0) {
        return {
          start: lineStart,
          end: lineEnd,
          replacement: '',
          selStart: lineStart,
          selEnd: lineStart
        };
      }
      const nextNum = parseInt(numStr, 10) + 1;
      const insertion = '\n' + indent + nextNum + '.' + spaceAfter;
      return {
        start: start,
        end: start,
        replacement: insertion,
        selStart: start + insertion.length,
        selEnd: start + insertion.length
      };
    }

    return null;
  }

  const ANY_LIST_LINE_RE = /^[ \t]*(?:[-*+][ \t]+\[[ xX]\][ \t]*|[-*+][ \t]+|\d+\.[ \t]+)/;

  function computeListTabIndent(rawText, rawStart, rawEnd, isShift) {
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    if (start !== end) return null;

    const lineStart = lineStartOf(text, start);
    const lineEnd = lineEndOf(text, start);
    const rawLine = text.slice(lineStart, lineEnd);
    const { body } = splitLineEnding(rawLine);

    if (!ANY_LIST_LINE_RE.test(body)) return null;

    const tabSpaces = '    ';
    if (!isShift) {
      return {
        start: lineStart,
        end: lineStart,
        replacement: tabSpaces,
        selStart: start + tabSpaces.length,
        selEnd: start + tabSpaces.length
      };
    }

    let count = 0;
    if (body.startsWith(tabSpaces)) count = 4;
    else if (body.startsWith('\t')) count = 1;
    else if (body.startsWith(' ')) count = Math.min(body.search(/\S|$/), 4);

    if (count === 0) {
      return {
        start: lineStart,
        end: lineStart,
        replacement: '',
        selStart: start,
        selEnd: start,
        noop: true
      };
    }

    const newPos = Math.max(lineStart, start - count);
    return {
      start: lineStart,
      end: lineStart + count,
      replacement: '',
      selStart: newPos,
      selEnd: newPos
    };
  }

  function computeSelectionAutoPair(rawText, rawStart, rawEnd, key) {
    if (!key || !Object.prototype.hasOwnProperty.call(AUTO_PAIR_MAP, key)) return null;
    const { text, start, end } = normalizeRange(rawText, rawStart, rawEnd);
    if (start === end) return null;
    const pair = AUTO_PAIR_MAP[key];
    const open = pair[0];
    const close = pair[1];
    const selected = text.slice(start, end);
    return {
      start: start,
      end: end,
      replacement: open + selected + close,
      selStart: start + open.length,
      selEnd: end + open.length
    };
  }

  function applyFormatAction(action, text, selStart, selEnd) {
    switch (action) {
      case 'formatBold': return toggleInlineWrap(text, selStart, selEnd, '**');
      case 'formatItalic': return toggleInlineWrap(text, selStart, selEnd, '*');
      case 'formatStrikethrough': return toggleInlineWrap(text, selStart, selEnd, '~~');
      case 'formatInlineCode': return toggleInlineWrap(text, selStart, selEnd, '`');
      case 'formatLink': return insertLink(text, selStart, selEnd);
      case 'formatHeading1': return toggleHeading(text, selStart, selEnd, 1);
      case 'formatHeading2': return toggleHeading(text, selStart, selEnd, 2);
      case 'formatHeading3': return toggleHeading(text, selStart, selEnd, 3);
      case 'formatHeading4': return toggleHeading(text, selStart, selEnd, 4);
      case 'formatHeading5': return toggleHeading(text, selStart, selEnd, 5);
      case 'formatHeading6': return toggleHeading(text, selStart, selEnd, 6);
      case 'formatBulletList': return toggleList(text, selStart, selEnd, 'bullet');
      case 'formatOrderedList': return toggleList(text, selStart, selEnd, 'ordered');
      case 'formatTaskList': return toggleList(text, selStart, selEnd, 'task');
      default: return null;
    }
  }

  const api = {
    AUTO_PAIR_MAP: AUTO_PAIR_MAP,
    toggleInlineWrap: toggleInlineWrap,
    insertLink: insertLink,
    toggleHeading: toggleHeading,
    toggleList: toggleList,
    computeEnterContinuation: computeEnterContinuation,
    computeListTabIndent: computeListTabIndent,
    computeSelectionAutoPair: computeSelectionAutoPair,
    applyFormatAction: applyFormatAction
  };

  global.MarkdownEditing = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
