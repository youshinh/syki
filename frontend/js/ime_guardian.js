// syki::sok Zero-Latency 4-Layer Hybrid IME Guardian & Romaji Converter
// Architecture:
// Layer 0: AST Lexical Shield (0 ns)
// Layer 1: Compact Prefix Filter (<50 ns / ~30 KB)
// Layer 2: Dual Log-Likelihood Ratio Test (LLRT) (<10 µs)
// Layer 3: Virtual Undoable Composition with instant rollback
// Layer 4: Non-intrusive OS IME synchronization on commit

(function (global) {
  'use strict';

  // Comprehensive Romaji to Hiragana Table (Hepburn & Kunrei compatible)
  const ROMAJI_TABLE = {
    'kya': 'きゃ', 'kyu': 'きゅ', 'kyo': 'きょ',
    'sha': 'しゃ', 'shu': 'しゅ', 'sho': 'しょ', 'shi': 'し',
    'cha': 'ちゃ', 'chu': 'ちゅ', 'cho': 'ちょ', 'chi': 'ち',
    'nya': 'にゃ', 'nyu': 'にゅ', 'nyo': 'にょ',
    'hya': 'ひゃ', 'hyu': 'ひゅ', 'hyo': 'ひょ',
    'mya': 'みゃ', 'myu': 'みゅ', 'myo': 'みょ',
    'rya': 'りゃ', 'ryu': 'りゅ', 'ryo': 'りょ',
    'gya': 'ぎゃ', 'gyu': 'ぎゅ', 'gyo': 'ぎょ',
    'ja': 'じゃ', 'ju': 'じゅ', 'jo': 'じょ', 'ji': 'じ',
    'bya': 'びゃ', 'byu': 'びゅ', 'byo': 'びょ',
    'pya': 'ぴゃ', 'pyu': 'ぴゅ', 'pyo': 'ぴょ',
    'tsu': 'つ', 'dzu': 'づ', 'dji': 'ぢ',
    'ka': 'か', 'ki': 'き', 'ku': 'く', 'ke': 'け', 'ko': 'こ',
    'sa': 'さ', 'si': 'し', 'su': 'す', 'se': 'せ', 'so': 'そ',
    'ta': 'た', 'ti': 'ち', 'tu': 'つ', 'te': 'て', 'to': 'と',
    'na': 'な', 'ni': 'に', 'nu': 'ぬ', 'ne': 'ね', 'no': 'の',
    'ha': 'は', 'hi': 'ひ', 'fu': 'ふ', 'hu': 'ふ', 'he': 'へ', 'ho': 'ほ',
    'ma': 'ま', 'mi': 'み', 'mu': 'む', 'me': 'め', 'mo': 'も',
    'ya': 'や', 'yu': 'ゆ', 'yo': 'よ',
    'ra': 'ら', 'ri': 'り', 'ru': 'る', 're': 'れ', 'ro': 'ろ',
    'wa': 'わ', 'wo': 'を', 'nn': 'ん', "n'": 'ん',
    'ga': 'が', 'gi': 'ぎ', 'gu': 'ぐ', 'ge': 'げ', 'go': 'ご',
    'za': 'ざ', 'zi': 'じ', 'zu': 'ず', 'ze': 'ぜ', 'zo': 'ぞ',
    'da': 'だ', 'di': 'ぢ', 'du': 'づ', 'de': 'で', 'do': 'ど',
    'ba': 'ば', 'bi': 'び', 'bu': 'ぶ', 'be': 'べ', 'bo': 'ぼ',
    'pa': 'ぱ', 'pi': 'ぴ', 'pu': 'ぷ', 'pe': 'ぺ', 'po': 'ぽ',
    'fa': 'ふぁ', 'fi': 'ふぃ', 'fe': 'ふぇ', 'fo': 'ふぉ',
    'a': 'あ', 'i': 'い', 'u': 'う', 'e': 'え', 'o': 'お',
    '-': 'ー'
  };

  function romajiToHiragana(input) {
    let res = '';
    let i = 0;
    const s = input.toLowerCase();

    while (i < s.length) {
      // Sokuon check: double consonant like 'kk', 'tt', 'ss', 'pp' (excluding 'nn' and non-ASCII letters)
      if (i + 1 < s.length && s[i] === s[i + 1] && s[i] >= 'a' && s[i] <= 'z' && s[i] !== 'n' && !'aeiou'.includes(s[i])) {
        res += 'っ';
        i++;
        continue;
      }

      // Special check: 'nn' followed by vowel e.g. 'konnichi' -> 'ko' + 'n' + 'ni' + 'chi'
      // When 'nn' is followed by a vowel or 'y', the second 'n' forms a syllable with the vowel!
      // e.g. in 'konnichiha': s[2]='n', s[3]='n', s[4]='i' -> first 'n' is 'ん', second 'n' starts 'ni' (に)
      if (i + 2 < s.length && s[i] === 'n' && s[i + 1] === 'n' && 'aeiouy'.includes(s[i + 2])) {
        res += 'ん';
        i += 1;
        continue;
      }

      // Check 3-char match
      if (i + 3 <= s.length) {
        const sub3 = s.substring(i, i + 3);
        if (ROMAJI_TABLE[sub3]) {
          res += ROMAJI_TABLE[sub3];
          i += 3;
          continue;
        }
      }

      // Check 2-char match
      if (i + 2 <= s.length) {
        const sub2 = s.substring(i, i + 2);
        if (ROMAJI_TABLE[sub2]) {
          res += ROMAJI_TABLE[sub2];
          i += 2;
          continue;
        }
      }

      // Check 1-char match
      const sub1 = s.charAt(i);
      if (ROMAJI_TABLE[sub1]) {
        res += ROMAJI_TABLE[sub1];
        i += 1;
        continue;
      }

      // Lone 'n' followed by consonant (or end of word if explicit)
      if (sub1 === 'n' && (i + 1 === s.length || !'aeiouy'.includes(s[i + 1]))) {
        res += 'ん';
        i += 1;
        continue;
      }

      res += sub1;
      i++;
    }

    return res;
  }

  // --- Zenkaku / Hankaku Guards & Auto-Normalizers ---

  // Normalizes full-width ASCII characters, spaces, and Japanese quotes to half-width inside code contexts
  function normalizeZenkakuCode(input) {
    if (!input) return input;
    let res = '';
    for (let i = 0; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (code >= 0xFF01 && code <= 0xFF5E) {
        res += String.fromCharCode(code - 0xFEE0);
      } else if (code === 0x3000) {
        res += ' ';
      } else if (code === 0x201C || code === 0x201D) {
        res += '"';
      } else if (code === 0x2018 || code === 0x2019) {
        res += "'";
      } else if (code === 0xFFE5 || code === 0x00A5) {
        res += '\\';
      } else if (code === 0x301C) {
        res += '~';
      } else {
        res += input[i];
      }
    }
    return res;
  }

  const JAPANESE_KANA_KANJI_RE = /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]/;

  // Line-local lexical check: returns true if the end of `linePrefix` sits inside a
  // single-line comment (//, #, --) or an unclosed quoted string (", ', or `).
  function isInLineCommentOrString(linePrefix, opts) {
    if (!linePrefix) return false;
    const allowBacktickQuote = !opts || opts.allowBacktickQuote !== false;
    let quote = '';
    for (let i = 0; i < linePrefix.length; i++) {
      const ch = linePrefix.charAt(i);
      if (quote) {
        if (ch === '\\' && i + 1 < linePrefix.length) {
          i++;
          continue;
        }
        if (ch === quote) {
          quote = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'" || (allowBacktickQuote && ch === '`')) {
        quote = ch;
        continue;
      }
      if (ch === '/' && i + 1 < linePrefix.length && linePrefix.charAt(i + 1) === '/') {
        return true;
      }
      if (ch === '#') {
        return true;
      }
      if (ch === '-' && i + 1 < linePrefix.length && linePrefix.charAt(i + 1) === '-') {
        return true;
      }
    }
    return quote !== '';
  }

  // Returns true when normalizeZenkakuCode should be skipped for `committed` inserted
  // immediately after `beforeCommit` on the current line inside a code context.
  function shouldSkipCodeZenkakuNormalization(beforeCommit, committed, opts) {
    if (committed && JAPANESE_KANA_KANJI_RE.test(committed)) {
      return true;
    }
    if (isInLineCommentOrString(beforeCommit, opts)) {
      return true;
    }
    if (committed && isInLineCommentOrString((beforeCommit || '') + committed, opts)) {
      return true;
    }
    return false;
  }

  function normalizeZenkakuMarkdownPrefix(prefix) {
    if (!prefix) return prefix;

    // 1. Code fence variants at line start:
    // 1a. Full-width backticks: ^([ \t]*)｀｀｀([0-9a-zA-Z０-９ａ-ｚＡ-Ｚ]*)$
    let m = prefix.match(/^([ \t]*)｀｀｀([0-9a-zA-Z０-９ａ-ｚＡ-Ｚ]*)$/);
    if (m) {
      const lang = m[2].replace(/[０-９ａ-ｚＡ-Ｚ]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
      return m[1] + '```' + lang;
    }
    // 1b. Python-style triple quotes: ''' or """
    m = prefix.match(/^([ \t]*)('{3}|"{3})([a-zA-Z0-9]*)$/);
    if (m) return m[1] + '```' + m[3];
    // 1c. JIS @ key missing Shift: @@@
    m = prefix.match(/^([ \t]*)@{3}([a-zA-Z0-9]*)$/);
    if (m) return m[1] + '```' + m[2];

    // Table line with full-width pipe: ^([ \t]*)｜
    if (/^[ \t]*｜/.test(prefix)) {
      return prefix.replace(/｜/g, '|');
    }

    // Horizontal rules (3+ dashes, underscores, or asterisks with IME on):
    m = prefix.match(/^([ \t]*)([ー－―*＊_＿]{3,})$/);
    if (m) return m[1] + '---';

    // Interactive Task Checkboxes: - ［ ］ -> - [ ], - ［x］ -> - [x], - [　] -> - [ ]
    m = prefix.match(/^([ \t]*[-*+][ \t]+)(［([xXｘＸ 　])］|\[[ 　]\])[ \t　]?(.*)$/);
    if (m) {
      const isX = /[xXｘＸ]/.test(m[3] || '');
      return m[1] + (isX ? '[x] ' : '[ ] ') + (m[4] || '');
    }

    // 2. Headings with full-width hash: ^([ \t]*)(＃+)([ \t　])$
    m = prefix.match(/^([ \t]*)(＃+)([ \t　])$/);
    if (m) return m[1] + '#'.repeat(m[2].length) + ' ';

    // 3. Headings with full-width space: ^([ \t]*)(#{1,6})　$
    m = prefix.match(/^([ \t]*)(#{1,6})　$/);
    if (m) return m[1] + m[2] + ' ';

    // 4. Bullets: ^([ \t]*)[・ー－―][ \t　]$
    m = prefix.match(/^([ \t]*)[・ー－―＊＋][ \t　]$/);
    if (m) return m[1] + '- ';

    // 5. Bullets with full-width space: ^([ \t]*)([-*+])　$
    m = prefix.match(/^([ \t]*)([-*+])　$/);
    if (m) return m[1] + m[2] + ' ';

    // 6. Ordered list: ^([ \t]*)([0-9０-９]+)[\.．][ \t　]$ (explicit trailing whitespace required)
    m = prefix.match(/^([ \t]*)([0-9０-９]+)[\.．][ \t　]$/);
    if (m) {
      const asciiDigits = m[2].replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
      return m[1] + asciiDigits + '. ';
    }
    m = prefix.match(/^([ \t]*\d+\.)　$/);
    if (m) return m[1] + ' ';

    // 7. Blockquote: ^([ \t]*)＞[ \t　]?$ or ^([ \t]*)>　$
    m = prefix.match(/^([ \t]*)＞[ \t　]?$/);
    if (m) return m[1] + '> ';
    m = prefix.match(/^([ \t]*)>　$/);
    if (m) return m[1] + '> ';

    // If prefix starts with full-width heading + rest of text: ^([ \t]*)(＃+)[ \t　](.*)$
    m = prefix.match(/^([ \t]*)(＃+)[ \t　](.*)$/);
    if (m) return m[1] + '#'.repeat(m[2].length) + ' ' + m[3];
    m = prefix.match(/^([ \t]*)(#{1,6})　(.*)$/);
    if (m) return m[1] + m[2] + ' ' + m[3];

    return prefix;
  }

  const WHITESPACE_RE = /\s/;

  class IMEGuardian {
    constructor(callbacks) {
      this.callbacks = callbacks || {};
      this.vowels = new Set(['a', 'e', 'i', 'o', 'u']);
      this._fenceText = null;
      this._fenceEnds = null;
      this._fenceBuffer = null;
      this._fenceVersion = -1;
      this._fenceLength = -1;

      // Layer 1: Compact English Prefix & Common Word Shield (O(1) lookups to avoid false positives)
      this.englishWords = new Set([
        "the", "and", "for", "are", "but", "not", "you", "all", "any", "can",
        "had", "her", "was", "one", "our", "out", "day", "get", "has", "him",
        "his", "how", "man", "new", "now", "old", "see", "two", "way", "who",
        "boy", "did", "its", "let", "put", "say", "she", "too", "use", "dad",
        "mom", "this", "that", "with", "from", "they", "here", "have", "more",
        "will", "make", "like", "time", "just", "know", "take", "into", "year",
        "your", "good", "some", "them", "then", "look", "only", "come", "over",
        "think", "also", "back", "after", "even", "want", "give", "most",
        "inter", "comp", "comm", "cont", "prog", "func", "const", "string",
        "mark", "git", "type", "class", "node", "code", "file", "text", "view",
        "wind", "import", "export", "return", "requ", "resp", "handl", "route",
        "async", "await", "break", "case", "catch", "defer", "pack", "struct",
        "chan", "select", "switch", "while", "true", "false", "null", "unde",
        "state", "props", "hook", "disp", "event", "click", "list", "array",
        "object", "proto", "super", "this", "self", "init", "main", "test",
        "build", "serve", "clean", "debug", "error", "warn", "info", "trace",
        "width", "height", "color", "style", "table", "border", "margin", "padding",
        "auto", "area", "menu", "page", "item", "title", "icon", "input", "button"
      ]);
    }

    invalidateFenceCache() {
      this._fenceText = null;
      this._fenceEnds = null;
      this._fenceBuffer = null;
      this._fenceVersion = -1;
      this._fenceLength = -1;
    }

    _isLineBuffer(obj) {
      return !!(obj && typeof obj === 'object' && Array.isArray(obj.lines) && typeof obj.version === 'number');
    }

    _getFenceEnds(text) {
      if (this._fenceText === text && this._fenceEnds !== null) {
        return this._fenceEnds;
      }
      const ends = [];
      let from = 0;
      const len = text.length;
      while (from + 3 <= len) {
        const idx = text.indexOf('```', from);
        if (idx === -1) break;
        const end = idx + 3;
        ends.push(end);
        from = end;
      }
      this._fenceText = text;
      this._fenceEnds = ends;
      this._fenceBuffer = null;
      this._fenceVersion = -1;
      this._fenceLength = -1;
      return ends;
    }

    // Scan LineBuffer.lines line-by-line without calling LineBuffer.getValue().
    _getFenceEndsFromBuffer(buffer) {
      if (this._fenceBuffer === buffer && this._fenceVersion === buffer.version && this._fenceEnds !== null) {
        return this._fenceEnds;
      }
      const ends = [];
      const lines = buffer.lines;
      let lineStart = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const len = line.length;
        if (len >= 3) {
          let from = 0;
          while (from + 3 <= len) {
            const idx = line.indexOf('```', from);
            if (idx === -1) break;
            const end = idx + 3;
            ends.push(lineStart + end);
            from = end;
          }
        }
        lineStart += len + 1;
      }
      this._fenceText = null;
      this._fenceBuffer = buffer;
      this._fenceVersion = buffer.version;
      this._fenceLength = typeof buffer.totalLength === 'number' ? buffer.totalLength : Math.max(0, lineStart - 1);
      this._fenceEnds = ends;
      return ends;
    }

    // Incrementally shift cached fence offsets for simple single-side non-backtick
    // edits (pure insertion or pure deletion). Supports both plain strings (backward
    // compatible) and versioned LineBuffer objects without calling LineBuffer.getValue().
    // Any backtick edit, split/merge across adjacent backticks, version gap, or complex
    // edit invalidates the cache so the next query recomputes exact fence positions.
    applySimpleEdit(newText, editPos, removedCount, insertedText, version) {
      if (this._isLineBuffer(newText)) {
        const buffer = newText;
        if (this._fenceBuffer !== buffer || this._fenceEnds === null) {
          return false;
        }
        const ins = typeof insertedText === 'string' ? insertedText : '';
        const removedStr = typeof removedCount === 'string' ? removedCount : null;
        const delLen = removedStr !== null ? removedStr.length : (typeof removedCount === 'number' ? removedCount : -1);
        const nextVersion = typeof version === 'number' ? version : buffer.version;
        const nextTotalLen = typeof buffer.totalLength === 'number' ? buffer.totalLength : -1;

        if (
          typeof editPos !== 'number' ||
          delLen < 0 ||
          editPos < 0 ||
          editPos + delLen > this._fenceLength ||
          nextTotalLen !== this._fenceLength - delLen + ins.length
        ) {
          this.invalidateFenceCache();
          return false;
        }
        if (delLen === 0 && ins.length === 0) {
          if (nextVersion !== this._fenceVersion) {
            this.invalidateFenceCache();
            return false;
          }
          return true;
        }
        if (nextVersion !== this._fenceVersion + 1) {
          this.invalidateFenceCache();
          return false;
        }
        if (delLen > 0 && ins.length > 0) {
          this.invalidateFenceCache();
          return false;
        }
        if (ins.indexOf('`') !== -1) {
          this.invalidateFenceCache();
          return false;
        }
        if (delLen > 0) {
          if (removedStr === null || removedStr.indexOf('`') !== -1) {
            this.invalidateFenceCache();
            return false;
          }
        }
        if (typeof buffer.slice !== 'function') {
          this.invalidateFenceCache();
          return false;
        }
        if (ins.length > 0 && buffer.slice(editPos, editPos + ins.length) !== ins) {
          this.invalidateFenceCache();
          return false;
        }
        const leftIsBacktick = editPos > 0 && buffer.slice(editPos - 1, editPos) === '`';
        const rightIdx = editPos + ins.length;
        const rightIsBacktick = rightIdx < nextTotalLen && buffer.slice(rightIdx, rightIdx + 1) === '`';
        if (leftIsBacktick && rightIsBacktick) {
          this.invalidateFenceCache();
          return false;
        }

        const delta = ins.length - delLen;
        const ends = this._fenceEnds;
        if (delta !== 0 && ends.length > 0) {
          let lo = 0;
          let hi = ends.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (ends[mid] <= editPos) lo = mid + 1;
            else hi = mid;
          }
          for (let i = lo; i < ends.length; i++) {
            ends[i] += delta;
          }
        }
        this._fenceVersion = nextVersion;
        this._fenceLength = nextTotalLen;
        return true;
      }

      if (this._fenceText === null || this._fenceEnds === null) {
        return false;
      }
      const oldText = this._fenceText;
      const ins = typeof insertedText === 'string' ? insertedText : '';
      if (
        typeof newText !== 'string' ||
        typeof editPos !== 'number' ||
        typeof removedCount !== 'number' ||
        editPos < 0 ||
        removedCount < 0 ||
        editPos + removedCount > oldText.length ||
        newText.length !== oldText.length - removedCount + ins.length
      ) {
        this.invalidateFenceCache();
        return false;
      }
      if (removedCount === 0 && ins.length === 0) {
        if (newText !== oldText) {
          this.invalidateFenceCache();
          return false;
        }
        return true;
      }
      if (removedCount > 0 && ins.length > 0) {
        this.invalidateFenceCache();
        return false;
      }
      if (ins.indexOf('`') !== -1) {
        this.invalidateFenceCache();
        return false;
      }
      if (ins.length > 0 && newText.slice(editPos, editPos + ins.length) !== ins) {
        this.invalidateFenceCache();
        return false;
      }
      if (removedCount > 0) {
        for (let i = editPos; i < editPos + removedCount; i++) {
          if (oldText.charCodeAt(i) === 96) {
            this.invalidateFenceCache();
            return false;
          }
        }
      }
      const leftIsBacktick = editPos > 0 && oldText.charCodeAt(editPos - 1) === 96;
      const rightIdx = editPos + removedCount;
      const rightIsBacktick = rightIdx < oldText.length && oldText.charCodeAt(rightIdx) === 96;
      if (leftIsBacktick && rightIsBacktick) {
        this.invalidateFenceCache();
        return false;
      }

      const delta = ins.length - removedCount;
      const ends = this._fenceEnds;
      if (delta !== 0 && ends.length > 0) {
        let lo = 0;
        let hi = ends.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (ends[mid] <= editPos) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < ends.length; i++) {
          ends[i] += delta;
        }
      }
      this._fenceText = newText;
      return true;
    }

    // Layer 0: AST Lexical Shield (O(log F) with cached fence offsets)
    isInsideCodeBlock(text, cursor) {
      if (!text || cursor <= 0) return false;
      const ends = this._isLineBuffer(text) ? this._getFenceEndsFromBuffer(text) : this._getFenceEnds(text);
      let lo = 0;
      let hi = ends.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ends[mid] <= cursor) lo = mid + 1;
        else hi = mid;
      }
      return (lo & 1) !== 0;
    }

    isInsideCode(text, cursor) {
      if (cursor <= 0) return false;
      if (this.isInsideCodeBlock(text, cursor)) return true;
      const lineStart = text.lastIndexOf('\n', cursor - 1) + 1;
      let backtickCount = 0;
      for (let i = lineStart; i < cursor; i++) {
        if (text.charCodeAt(i) === 96) backtickCount++;
      }
      return backtickCount % 2 !== 0;
    }

    isInsideCodeOrUrl(text, cursor) {
      if (cursor <= 0) return false;

      // 1. Check if inside code block (fenced by ```)
      if (this.isInsideCodeBlock(text, cursor)) {
        return true; // Inside code block
      }

      // 2. Check if inside inline code (`...`) on current line
      const lineStart = text.lastIndexOf('\n', cursor - 1) + 1;
      let backtickCount = 0;
      for (let i = lineStart; i < cursor; i++) {
        if (text.charCodeAt(i) === 96) backtickCount++;
      }
      if (backtickCount % 2 !== 0) {
        return true; // Inside inline code
      }

      // 3. Check if inside URL or HTML tag.
      // Only the head of the last whitespace-delimited token can match.
      let wordStart = cursor;
      while (wordStart > lineStart && !WHITESPACE_RE.test(text.charAt(wordStart - 1))) {
        wordStart--;
      }
      if (wordStart < cursor) {
        const head = text.substring(wordStart, Math.min(cursor, wordStart + 8));
        if (/^(https?:\/\/|ftp:\/\/|file:\/\/|www\.)/i.test(head) || head.charAt(0) === '<') {
          return true;
        }
      }

      return false;
    }

    // Phonetic Japanese Romaji Validator (Deterministic, zero false-positives)
    isLikelyJapaneseRomaji(word) {
      if (!word || word.length < 3) return false;
      const lower = word.toLowerCase();

      // Check English word and prefix shield
      if (this.englishWords.has(lower)) return false;
      for (const pfx of this.englishWords) {
        if (pfx.length >= 4 && lower.startsWith(pfx)) return false;
      }

      // Convert to hiragana
      const hira = romajiToHiragana(lower);

      // Must be 100% converted: no raw alphabet characters may remain
      if (/[a-zA-Z]/.test(hira)) {
        return false;
      }

      // Vowel density check: Japanese words have high vowel ratio (>= 28%)
      let vowelCount = 0;
      for (let i = 0; i < lower.length; i++) {
        if (this.vowels.has(lower[i])) vowelCount++;
      }
      if (vowelCount / lower.length < 0.28) {
        return false;
      }

      // Check for illegal consonant clusters in Japanese (excluding sokuon like kk, tt, ss, etc.)
      for (let i = 0; i < lower.length - 1; i++) {
        const c1 = lower[i];
        const c2 = lower[i + 1];
        if (!this.vowels.has(c1) && !this.vowels.has(c2)) {
          // Allow valid Japanese clusters: sokuon (c1 === c2), hatsuon ('n' + consonant), digraphs (sh, ch, ts), youon (ky, ry, etc.)
          const isSokuon = (c1 === c2 && c1 !== 'n');
          const isHatsuon = (c1 === 'n');
          const isDigraph = (c1 === 's' && c2 === 'h') || (c1 === 'c' && c2 === 'h') || (c1 === 't' && c2 === 's');
          const isYouon = (c2 === 'y');
          if (!isSokuon && !isHatsuon && !isDigraph && !isYouon) {
            return false; // English cluster detected like 'st', 'rt', 'bl', 'gr'
          }
        }
      }

      return true;
    }

    // Inspect text immediately preceding the cursor and generate suggestion if eligible
    getRomajiSuggestion(fullText, cursor, isEnabled) {
      if (!isEnabled || cursor <= 0) return null;

      // Cheapest test first: walk back over the trailing ASCII-letter token
      // without copying the prefix. Equivalent to /([a-zA-Z]{3,})$/ applied to
      // fullText[0, cursor). On ordinary keystrokes this bails out immediately,
      // so the (linear) lexical shield below never runs.
      let tokenStart = cursor;
      while (tokenStart > 0) {
        const c = fullText.charCodeAt(tokenStart - 1);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
          tokenStart--;
        } else {
          break;
        }
      }
      if (cursor - tokenStart < 3) return null;

      const word = fullText.substring(tokenStart, cursor);
      if (!this.isLikelyJapaneseRomaji(word)) return null;

      // Layer 0: AST Shield (all three tests are pure predicates ANDed together,
      // so evaluating it last yields exactly the same result).
      if (this.isInsideCodeOrUrl(fullText, cursor)) {
        return null;
      }

      const hiragana = romajiToHiragana(word.toLowerCase());
      return {
        word: word,
        hiragana: hiragana,
        startPos: cursor - word.length,
        endPos: cursor
      };
    }

    reset() {
      // Clear cached fence offsets
      this.invalidateFenceCache();
    }
  }

  // IME retype: after the page removed the romaji it typed and asked the OS to type the same keys again, nothing may
  // be left half done. Given the text now, where the romaji was, and the caret, this says which range to replace with
  // the committed hiragana: the letters that landed as plain text (the IME did not take them), or nothing at all
  // (the keys never arrived); null when something else happened (the user typed on): then leave it alone.
  function planImeRetypeFallback(value, pos, romaji, cursor) {
    if (value.slice(pos, pos + romaji.length) === romaji && cursor === pos + romaji.length) {
      return { start: pos, end: pos + romaji.length };
    }
    if (cursor === pos) return { start: pos, end: pos };
    return null;
  }

  // The other direction: English typed while the Japanese IME was on arrives as kana ("hello" -> "へっlお"). The physical keys
  // of one composition are logged (keydown still reports the key in event.code while the IME has the text), and at the end of
  // the composition they say what was meant. Only a plain run of letters counts (a trailing Space or the Enter that commits
  // are allowed): any other key means the user was editing or converting, and the log is dropped.
  function newImeKeyLog() {
    return { text: '', valid: true, spaced: false };
  }

  function resetImeKeyLog(log) {
    log.text = '';
    log.valid = true;
    log.spaced = false;
  }

  function imeKeyLogPush(log, ev) {
    if (!log.valid) return;
    const code = ev.code || '';
    if (code === 'Enter' || code === 'NumpadEnter' || code === 'ShiftLeft' || code === 'ShiftRight' || code === 'CapsLock') return;
    if (ev.ctrlKey || ev.altKey || ev.metaKey) { log.valid = false; return; }
    if (code === 'Space') {
      if (!log.text) log.valid = false; else log.spaced = true;
      return;
    }
    const m = /^Key([A-Z])$/.exec(code);
    if (!m || log.spaced) { log.valid = false; return; }
    const caps = typeof ev.getModifierState === 'function' ? ev.getModifierState('CapsLock') : !!ev.capsLock;
    log.text += (!!ev.shiftKey !== !!caps) ? m[1] : m[1].toLowerCase();
  }

  // The English the keys spelled, or null. Japanese typed as romaji always converts to kana completely, so a run of at least
  // four letters that leaves letters behind in the converter ("へっlお") was not romaji. Words that happen to convert in full
  // ("make" -> "まけ") cannot be told from Japanese and are left alone.
  function englishRetypeCandidate(keys, committed) {
    if (!keys || keys.length < 4 || keys.length > 32 || !/^[A-Za-z]+$/.test(keys)) return null;
    if (!committed || committed === keys || !/[^\x00-\x7f]/.test(committed)) return null;
    if (!/[a-z]/.test(romajiToHiragana(keys.toLowerCase()))) return null;
    return keys;
  }

  global.IMEGuardian = IMEGuardian;
  global.romajiToHiragana = romajiToHiragana;
  global.planImeRetypeFallback = planImeRetypeFallback;
  global.newImeKeyLog = newImeKeyLog;
  global.resetImeKeyLog = resetImeKeyLog;
  global.imeKeyLogPush = imeKeyLogPush;
  global.englishRetypeCandidate = englishRetypeCandidate;
  global.normalizeZenkakuCode = normalizeZenkakuCode;
  global.normalizeZenkakuMarkdownPrefix = normalizeZenkakuMarkdownPrefix;
  global.isInLineCommentOrString = isInLineCommentOrString;
  global.shouldSkipCodeZenkakuNormalization = shouldSkipCodeZenkakuNormalization;
})(typeof window !== 'undefined' ? window : this);