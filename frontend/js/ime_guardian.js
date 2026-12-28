// syki::sok IME Guardian & Romaji Converter
(function (global) {
  'use strict';

  const ROMAJI_TABLE = Object.fromEntries(
    "kya:きゃ kyu:きゅ kyo:きょ sha:しゃ shu:しゅ sho:しょ shi:し cha:ちゃ chu:ちゅ cho:ちょ chi:ち nya:にゃ nyu:にゅ nyo:にょ hya:ひゃ hyu:ひゅ hyo:ひょ mya:みゃ myu:みゅ myo:みょ rya:りゃ ryu:りゅ ryo:りょ gya:ぎゃ gyu:ぎゅ gyo:ぎょ ja:じゃ ju:じゅ jo:じょ ji:じ bya:びゃ byu:びゅ byo:びょ pya:ぴゃ pyu:ぴゅ pyo:ぴょ tsu:つ dzu:づ dji:ぢ ka:か ki:き ku:く ke:け ko:こ sa:さ si:し su:す se:せ so:そ ta:た ti:ち tu:つ te:て to:と na:な ni:に nu:ぬ ne:ね no:の ha:は hi:ひ fu:ふ hu:ふ he:へ ho:ほ ma:ま mi:み mu:む me:め mo:も ya:や yu:ゆ yo:よ ra:ら ri:り ru:る re:れ ro:ろ wa:わ wo:を nn:ん n':ん ga:が gi:ぎ gu:ぐ ge:げ go:ご za:ざ zi:じ zu:ず ze:ぜ zo:ぞ da:だ di:ぢ du:づ de:で do:ど ba:ば bi:び bu:ぶ be:べ bo:ぼ pa:ぱ pi:ぴ pu:ぷ pe:ぺ po:ぽ fa:ふぁ fi:ふぃ fe:ふぇ fo:ふぉ a:あ i:い u:う e:え o:お -:ー"
      .split(' ')
      .map(p => p.split(':'))
  );

  function romajiToHiragana(input) {
    let res = '';
    let i = 0;
    const s = input.toLowerCase();

    while (i < s.length) {
      if (i + 1 < s.length && s[i] === s[i + 1] && s[i] >= 'a' && s[i] <= 'z' && s[i] !== 'n' && !'aeiou'.includes(s[i])) {
        res += 'っ'; i++; continue;
      }
      if (i + 2 < s.length && s[i] === 'n' && s[i + 1] === 'n' && 'aeiouy'.includes(s[i + 2])) {
        res += 'ん'; i++; continue;
      }
      let matched = false;
      for (let n = 3; n >= 1; n--) {
        const hit = i + n <= s.length && ROMAJI_TABLE[s.substring(i, i + n)];
        if (hit) { res += hit; i += n; matched = true; break; }
      }
      if (matched) continue;
      const sub1 = s.charAt(i);
      if (sub1 === 'n' && (i + 1 === s.length || !'aeiouy'.includes(s[i + 1]))) {
        res += 'ん'; i++; continue;
      }
      res += sub1; i++;
    }
    return res;
  }

  function normalizeZenkakuCode(input) {
    if (!input) return input;
    let res = '';
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i);
      if (c >= 0xFF01 && c <= 0xFF5E) res += String.fromCharCode(c - 0xFEE0);
      else if (c === 0x3000) res += ' ';
      else if (c === 0x201C || c === 0x201D) res += '"';
      else if (c === 0x2018 || c === 0x2019) res += "'";
      else if (c === 0xFFE5 || c === 0x00A5) res += '\\';
      else if (c === 0x301C) res += '~';
      else res += input[i];
    }
    return res;
  }

  const JAPANESE_KANA_KANJI_RE = /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]/;

  function isInLineCommentOrString(linePrefix, opts) {
    if (!linePrefix) return false;
    const allowBacktickQuote = !opts || opts.allowBacktickQuote !== false;
    let quote = '';
    for (let i = 0; i < linePrefix.length; i++) {
      const ch = linePrefix.charAt(i);
      if (quote) {
        if (ch === '\\' && i + 1 < linePrefix.length) { i++; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || (allowBacktickQuote && ch === '`')) { quote = ch; continue; }
      if (ch === '#') return true;
      if ((ch === '/' || ch === '-') && i + 1 < linePrefix.length && linePrefix.charAt(i + 1) === ch) return true;
    }
    return quote !== '';
  }

  function shouldSkipCodeZenkakuNormalization(beforeCommit, committed, opts) {
    if (committed && JAPANESE_KANA_KANJI_RE.test(committed)) return true;
    if (isInLineCommentOrString(beforeCommit, opts)) return true;
    return !!(committed && isInLineCommentOrString((beforeCommit || '') + committed, opts));
  }

  function normalizeZenkakuMarkdownPrefix(prefix) {
    if (!prefix) return prefix;
    let m = prefix.match(/^([ \t]*)｀｀｀([0-9a-zA-Z０-９ａ-ｚＡ-Ｚ]*)$/);
    if (m) return m[1] + '```' + m[2].replace(/[０-９ａ-ｚＡ-Ｚ]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
    m = prefix.match(/^([ \t]*)('{3}|"{3})([a-zA-Z0-9]*)$/);
    if (m) return m[1] + '```' + m[3];
    m = prefix.match(/^([ \t]*)@{3}([a-zA-Z0-9]*)$/);
    if (m) return m[1] + '```' + m[2];
    if (/^[ \t]*｜/.test(prefix)) return prefix.replace(/｜/g, '|');
    m = prefix.match(/^([ \t]*)([ー－―*＊_＿]{3,})$/);
    if (m) return m[1] + '---';
    let cur = prefix;
    m = cur.match(/^([ \t]*)[・ー－―＊＋][ \t　](.*)$/);
    if (m) cur = m[1] + '- ' + m[2];
    else {
      m = cur.match(/^([ \t]*)([-*+])　(.*)$/);
      if (m) cur = m[1] + m[2] + ' ' + m[3];
    }
    m = cur.match(/^([ \t]*[-*+][ \t]+)(［([xXｘＸ 　])］|\[[ 　]\])[ \t　]?(.*)$/);
    if (m) return m[1] + (/[xXｘＸ]/.test(m[3] || '') ? '[x] ' : '[ ] ') + (m[4] || '');
    if (cur !== prefix) return cur;
    m = prefix.match(/^([ \t]*)(＃+)[ \t　](.*)$/);
    if (m) return m[1] + '#'.repeat(m[2].length) + ' ' + m[3];
    m = prefix.match(/^([ \t]*)(#{1,6})　(.*)$/);
    if (m) return m[1] + m[2] + ' ' + m[3];
    m = prefix.match(/^([ \t]*)([0-9０-９]+)[\.．][ \t　](.*)$/);
    if (m) return m[1] + m[2].replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0)) + '. ' + m[3];
    m = prefix.match(/^([ \t]*\d+\.)　(.*)$/);
    if (m) return m[1] + ' ' + m[2];
    m = prefix.match(/^([ \t]*)(?:＞|(?:＞[ \t　]|>　)(.*))$/);
    if (m) return m[1] + '> ' + (m[2] || '');
    return prefix;
  }

  const WHITESPACE_RE = /\s/;

  class IMEGuardian {
    constructor(callbacks) {
      this.callbacks = callbacks || {};
      this.vowels = new Set('aeiou');
      this.invalidateFenceCache();

      this.englishWords = new Set(
        'the and for are but not you all any can had her was one our out day get has him his how man new now old see two way who boy did its let put say she too use dad mom this that with from they here have more will make like time just know take into year your good some them then look only come over think also back after even want give most inter comp comm cont prog func const string mark git type class node code file text view wind import export return requ resp handl route async await break case catch defer pack struct chan select switch while true false null unde state props hook disp event click list array object proto super self init main test build serve clean debug error warn info trace width height color style table border margin padding auto area menu page item title icon input button'.split(' ')
      );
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

    applySimpleEdit(newText, editPos, removedCount, insertedText, version) {
      const fail = () => (this.invalidateFenceCache(), false);
      const ins = typeof insertedText === 'string' ? insertedText : '';
      if (this._isLineBuffer(newText)) {
        const buffer = newText;
        if (this._fenceBuffer !== buffer || this._fenceEnds === null) return false;
        const removedStr = typeof removedCount === 'string' ? removedCount : null;
        const delLen = removedStr !== null ? removedStr.length : (typeof removedCount === 'number' ? removedCount : -1);
        const nextVersion = typeof version === 'number' ? version : buffer.version;
        const nextTotalLen = typeof buffer.totalLength === 'number' ? buffer.totalLength : -1;

        if (
          typeof editPos !== 'number' || delLen < 0 || editPos < 0 ||
          editPos + delLen > this._fenceLength ||
          nextTotalLen !== this._fenceLength - delLen + ins.length
        ) return fail();
        if (delLen === 0 && ins.length === 0) return nextVersion === this._fenceVersion ? true : fail();
        if (
          nextVersion !== this._fenceVersion + 1 ||
          (delLen > 0 && ins.length > 0) ||
          ins.indexOf('`') !== -1 ||
          (delLen > 0 && (removedStr === null || removedStr.indexOf('`') !== -1)) ||
          typeof buffer.slice !== 'function' ||
          (ins.length > 0 && buffer.slice(editPos, editPos + ins.length) !== ins)
        ) return fail();
        const rightIdx = editPos + ins.length;
        if (
          editPos > 0 && buffer.slice(editPos - 1, editPos) === '`' &&
          rightIdx < nextTotalLen && buffer.slice(rightIdx, rightIdx + 1) === '`'
        ) return fail();

        this._shiftFenceEnds(editPos, ins.length - delLen);
        this._fenceVersion = nextVersion;
        this._fenceLength = nextTotalLen;
        return true;
      }

      if (this._fenceText === null || this._fenceEnds === null) return false;
      const oldText = this._fenceText;
      if (
        typeof newText !== 'string' || typeof editPos !== 'number' || typeof removedCount !== 'number' ||
        editPos < 0 || removedCount < 0 || editPos + removedCount > oldText.length ||
        newText.length !== oldText.length - removedCount + ins.length
      ) return fail();
      if (removedCount === 0 && ins.length === 0) return newText === oldText ? true : fail();
      if (
        (removedCount > 0 && ins.length > 0) ||
        ins.indexOf('`') !== -1 ||
        (ins.length > 0 && newText.slice(editPos, editPos + ins.length) !== ins)
      ) return fail();
      for (let i = editPos; i < editPos + removedCount; i++) {
        if (oldText.charCodeAt(i) === 96) return fail();
      }
      const rightIdx = editPos + removedCount;
      if (
        editPos > 0 && oldText.charCodeAt(editPos - 1) === 96 &&
        rightIdx < oldText.length && oldText.charCodeAt(rightIdx) === 96
      ) return fail();

      this._shiftFenceEnds(editPos, ins.length - removedCount);
      this._fenceText = newText;
      return true;
    }

    _shiftFenceEnds(editPos, delta) {
      const ends = this._fenceEnds;
      if (delta === 0 || !ends || ends.length === 0) return;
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
      if (!text || cursor <= 0) return false;
      if (this.isInsideCodeBlock(text, cursor)) return true;
      let str = text;
      let start = 0;
      let end = cursor;
      if (this._isLineBuffer(text)) {
        const lc = text.offsetToLineCol(cursor);
        str = text.getLine(lc.line);
        end = lc.col;
      } else {
        start = text.lastIndexOf('\n', cursor - 1) + 1;
      }
      let backtickCount = 0;
      for (let i = start; i < end; i++) {
        if (str.charCodeAt(i) === 96) backtickCount++;
      }
      return (backtickCount & 1) !== 0;
    }

    isInsideCodeOrUrl(text, cursor) {
      if (cursor <= 0) return false;
      if (this.isInsideCode(text, cursor)) return true;
      const lineStart = text.lastIndexOf('\n', cursor - 1) + 1;
      let wordStart = cursor;
      while (wordStart > lineStart && !WHITESPACE_RE.test(text.charAt(wordStart - 1))) wordStart--;
      if (wordStart < cursor) {
        const head = text.substring(wordStart, Math.min(cursor, wordStart + 8));
        if (/^(https?:\/\/|ftp:\/\/|file:\/\/|www\.)/i.test(head) || head.charAt(0) === '<') return true;
      }
      return false;
    }

    isLikelyJapaneseRomaji(word) {
      if (!word || word.length < 3) return false;
      const lower = word.toLowerCase();
      if (this.englishWords.has(lower)) return false;
      for (const pfx of this.englishWords) {
        if (pfx.length >= 4 && lower.startsWith(pfx)) return false;
      }
      if (/[a-zA-Z]/.test(romajiToHiragana(lower))) return false;
      let vowelCount = 0;
      for (let i = 0; i < lower.length; i++) {
        if (this.vowels.has(lower[i])) vowelCount++;
      }
      if (vowelCount / lower.length < 0.28) return false;
      for (let i = 0; i < lower.length - 1; i++) {
        const c1 = lower[i], c2 = lower[i + 1];
        if (!this.vowels.has(c1) && !this.vowels.has(c2)) {
          if (!((c1 === c2 && c1 !== 'n') || c1 === 'n' || c2 === 'y' ||
            (c1 === 's' && c2 === 'h') || (c1 === 'c' && c2 === 'h') || (c1 === 't' && c2 === 's'))) {
            return false;
          }
        }
      }
      return true;
    }

    getRomajiSuggestion(fullText, cursor, isEnabled) {
      if (!isEnabled || cursor <= 0) return null;
      let tokenStart = cursor;
      while (tokenStart > 0) {
        const c = fullText.charCodeAt(tokenStart - 1);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) tokenStart--;
        else break;
      }
      if (cursor - tokenStart < 3) return null;
      const word = fullText.substring(tokenStart, cursor);
      if (!this.isLikelyJapaneseRomaji(word) || this.isInsideCodeOrUrl(fullText, cursor)) return null;
      return { word, hiragana: romajiToHiragana(word.toLowerCase()), startPos: cursor - word.length, endPos: cursor };
    }

    reset() {
      this.invalidateFenceCache();
    }
  }

  function planImeRetypeFallback(value, pos, romaji, cursor) {
    if (value.slice(pos, pos + romaji.length) === romaji && cursor === pos + romaji.length) {
      return { start: pos, end: pos + romaji.length };
    }
    return cursor === pos ? { start: pos, end: pos } : null;
  }

  function newImeKeyLog() {
    return { text: '', valid: true, spaced: false };
  }

  function resetImeKeyLog(log) {
    log.text = ''; log.valid = true; log.spaced = false;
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

  function englishRetypeCandidate(keys, committed) {
    if (!keys || keys.length < 4 || keys.length > 32 || !/^[A-Za-z]+$/.test(keys)) return null;
    if (!committed || committed === keys || !/[^\x00-\x7f]/.test(committed)) return null;
    return /[a-z]/.test(romajiToHiragana(keys.toLowerCase())) ? keys : null;
  }

  Object.assign(global, {
    IMEGuardian,
    romajiToHiragana,
    planImeRetypeFallback,
    newImeKeyLog,
    resetImeKeyLog,
    imeKeyLogPush,
    englishRetypeCandidate,
    normalizeZenkakuCode,
    normalizeZenkakuMarkdownPrefix,
    isInLineCommentOrString,
    shouldSkipCodeZenkakuNormalization
  });
})(typeof window !== 'undefined' ? window : this);