// syki::sok: telling whether a note's file still holds the text the tab came from, and keeping a file's own line endings.
//
//   DiskSync.sum(text)               fingerprint of a note's text (line endings do not count); identical to pkg/textsig.Sum in Go
//   DiskSync.detectEol(text)         'crlf' when the file used CRLF for most of its line breaks, else 'lf'
//   DiskSync.applyEol(text, eol)     the text as it is written to a file with that line ending
//   DiskSync.planExternalChange(o)   what to do when the file is seen changed on disk: 'ignore' | 'reload' | 'conflict'
//
// Why. A tab holds a text; the file on disk can change without the tab knowing (another editor, a Git pull, a sync client, an agent,
// the file changing while the app was closed). The next save wrote the tab's text over it and the other change was gone. Each tab
// now remembers the fingerprint of the text it last read from, or wrote to, its file (tab.diskSig); a save sends it along and the
// Go side refuses to write when the file's text no longer matches (SaveFileChecked), so the person is asked instead.
//
// And the textarea hands back LF whatever the file used, so a CRLF file was silently rewritten with LF after one edit (every line
// shows as changed in Git). The tab remembers the file's line ending (tab.eol) and a save writes it back.
//
// Pure functions; nothing runs until a note with a file is opened or saved.
(function (global) {
  'use strict';

  function lf(text) {
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  }

  // cyrb53 over UTF-16 code units, two 32-bit lanes (the same arithmetic, in uint32, as pkg/textsig.Sum).
  function sum(text) {
    const s = lf(text);
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    const value = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    return s.length.toString(16) + '-' + value.toString(16);
  }

  // The file's own line ending, from its text as read (before the editor turned it into LF).
  function detectEol(text) {
    const s = String(text == null ? '' : text);
    let crlf = 0;
    let bare = 0;
    for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) {
      if (i > 0 && s.charCodeAt(i - 1) === 13) crlf++;
      else bare++;
    }
    return crlf > bare ? 'crlf' : 'lf';
  }

  function applyEol(text, eol) {
    if (eol !== 'crlf' || typeof text !== 'string') return text;
    if (text.indexOf('\n') === -1) return text;
    return lf(text).replace(/\n/g, '\r\n');
  }

  // o: { tabSig, diskSig, hasUnsavedText }. tabSig is what the tab last knew of the file ('' when it never knew), diskSig what the
  // file holds now.
  //   ignore    the file is what the tab knows: the app's own save, or a touch that changed nothing
  //   reload    the tab has nothing unsaved: show the file as it is now
  //   conflict  the tab has unsaved text AND the file changed under it: do not write until the person chooses
  function planExternalChange(o) {
    const tabSig = (o && o.tabSig) || '';
    const diskSig = (o && o.diskSig) || '';
    if (!diskSig) return 'ignore';
    if (tabSig && tabSig === diskSig) return (o && o.diskConflict) ? 'clear' : 'ignore';
    if (!(o && o.hasUnsavedText)) return 'reload';
    return tabSig ? 'conflict' : 'ignore'; // unsaved text and no memory of the file: nothing to compare, the old behaviour
  }

  // Classifies a backend save error string into a structured kind for recovery UI:
  // 'encoding_lossy' | 'permission_denied' | 'locked' | 'not_found' | 'disk_full' | 'io'.
  // Prefers stable bracketed tags emitted by rpc_dispatch.rs, with message fallback.
  function classifySaveError(errorText) {
    const raw = String(errorText == null ? '' : errorText);
    const tagged = raw.match(/\[(encoding_lossy|permission_denied|locked|not_found|disk_full|io)\]/i);
    if (tagged) {
      return { kind: tagged[1].toLowerCase(), raw: raw };
    }
    if (/cannot be represented losslessly|encoding_lossy|file_encoding_lossy|文字コードで表現できない|文字化け/i.test(raw)) {
      return { kind: 'encoding_lossy', raw: raw };
    }
    if (/sharing violation|lock violation|used by another process|being used by another|file is locked|resource busy|would block|別のプロセスが使用中|ロック/i.test(raw)) {
      return { kind: 'locked', raw: raw };
    }
    if (/permission denied|access is denied|read[- ]?only|\beacces\b|\beperm\b|アクセスが拒否|読み取り専用|権限/i.test(raw)) {
      return { kind: 'permission_denied', raw: raw };
    }
    if (/no such file|cannot find the path|cannot find the file|path not found|not found|\benoent\b|見つかりません|存在しません/i.test(raw)) {
      return { kind: 'not_found', raw: raw };
    }
    if (/disk full|no space left|not enough space|\benospc\b|ディスクの空き容量|空き容量が不足/i.test(raw)) {
      return { kind: 'disk_full', raw: raw };
    }
    return { kind: 'io', raw: raw };
  }

  function splitDiffLines(text) {
    if (!text) return [];
    return text.split('\n');
  }

  function trimPreviewLine(line) {
    const s = String(line == null ? '' : line);
    return s.length > 160 ? s.slice(0, 159) + '\u2026' : s;
  }

  // Summarizes how diskText differs from localText without external dependencies:
  // returns { addedLines, removedLines, charDelta, previewLines } with up to 3 changed preview lines.
  function summarizeDiff(localText, diskText) {
    const local = lf(localText);
    const disk = lf(diskText);
    const charDelta = disk.length - local.length;
    if (local === disk) {
      return { addedLines: 0, removedLines: 0, charDelta: 0, previewLines: [] };
    }

    const a = splitDiffLines(local);
    const b = splitDiffLines(disk);

    // Trim unchanged prefix and suffix lines first (O(N)).
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
      endA--;
      endB--;
    }

    const midA = a.slice(start, endA + 1);
    const midB = b.slice(start, endB + 1);
    const m = midA.length;
    const n = midB.length;
    const MAX_PREVIEW = 3;
    const previewLines = [];

    if (m === 0) {
      for (let j = 0; j < n && previewLines.length < MAX_PREVIEW; j++) {
        previewLines.push({ type: 'add', text: trimPreviewLine(midB[j]) });
      }
      return { addedLines: n, removedLines: 0, charDelta: charDelta, previewLines: previewLines };
    }
    if (n === 0) {
      for (let i = 0; i < m && previewLines.length < MAX_PREVIEW; i++) {
        previewLines.push({ type: 'remove', text: trimPreviewLine(midA[i]) });
      }
      return { addedLines: 0, removedLines: m, charDelta: charDelta, previewLines: previewLines };
    }

    // Exact LCS DP for bounded changed regions; frequency fallback for very large scattered diffs.
    if (m * n <= 250000) {
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i--) {
        const row = i * cols;
        const nextRow = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[row + j] = dp[nextRow + j + 1] + 1;
          } else {
            const down = dp[nextRow + j];
            const right = dp[row + j + 1];
            dp[row + j] = down >= right ? down : right;
          }
        }
      }
      const lcsLen = dp[0];
      const removedLines = m - lcsLen;
      const addedLines = n - lcsLen;

      // Walk forward to collect the first changed lines in order (removals before additions per hunk).
      let i = 0;
      let j = 0;
      while ((i < m || j < n) && previewLines.length < MAX_PREVIEW) {
        if (i < m && j < n && midA[i] === midB[j]) {
          i++;
          j++;
        } else if (i < m && (j === n || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
          previewLines.push({ type: 'remove', text: trimPreviewLine(midA[i]) });
          i++;
        } else {
          previewLines.push({ type: 'add', text: trimPreviewLine(midB[j]) });
          j++;
        }
      }
      return {
        addedLines: addedLines,
        removedLines: removedLines,
        charDelta: charDelta,
        previewLines: previewLines
      };
    }

    // O(M + N) multiset fallback for huge diffs.
    const counts = new Map();
    for (let i = 0; i < m; i++) {
      counts.set(midA[i], (counts.get(midA[i]) || 0) + 1);
    }
    let common = 0;
    for (let j = 0; j < n; j++) {
      const c = counts.get(midB[j]) || 0;
      if (c > 0) {
        counts.set(midB[j], c - 1);
        common++;
      }
    }
    if (m > 0 && previewLines.length < MAX_PREVIEW) {
      previewLines.push({ type: 'remove', text: trimPreviewLine(midA[0]) });
    }
    for (let j = 0; j < n && previewLines.length < MAX_PREVIEW; j++) {
      previewLines.push({ type: 'add', text: trimPreviewLine(midB[j]) });
    }
    return {
      addedLines: n - common,
      removedLines: m - common,
      charDelta: charDelta,
      previewLines: previewLines
    };
  }

  const api = {
    sum: sum,
    lf: lf,
    detectEol: detectEol,
    applyEol: applyEol,
    planExternalChange: planExternalChange,
    classifySaveError: classifySaveError,
    summarizeDiff: summarizeDiff
  };
  global.DiskSync = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
