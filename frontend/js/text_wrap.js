// syki::sok Shared Soft-Wrap Primitives
// -----------------------------------------------------------------------------
// Pure, dependency-free CJK/Kinsoku soft-wrap constants and word-run scanner
// shared between line_gutter.js and virtual_editor.js so both compute identical
// wrap boundaries on every edit and resize.
(function (global) {
  'use strict';

  // The few characters that are several em wide on their own: the two- and three-em dashes and the
  // Arabic ligatures (U+FDFD is about seven em). Uses /gu so callers can both `.match(WIDE_CHARS)`
  // and `.test(str)` (resetting `WIDE_CHARS.lastIndex = 0` before `.test()`).
  const WIDE_CHARS = /[\u{2E3A}\u{2E3B}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}]/gu;

  // Kinsoku: characters that should not start a wrapped line (no break before).
  const NO_BREAK_BEFORE = new Set(Array.from(
    '、。，．・：；？！゛゜ゝゞヽヾ々ー）〕］｝〉》」』】ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ' +
    '｡｣､･ｧｨｩｪｫｬｭｮｯｰﾞﾟ' +
    '.,;:!?)]}'
  ));

  // Kinsoku: opening brackets that should not end a wrapped line (no break after).
  const NO_BREAK_AFTER = new Set(Array.from('（〔［｛〈《「『【｢([{'));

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

  function isSurrogatePairAt(str, idx, end) {
    return (
      idx + 1 < end &&
      (str.charCodeAt(idx) & 0xFC00) === 0xD800 &&
      (str.charCodeAt(idx + 1) & 0xFC00) === 0xDC00
    );
  }

  function fallbackGlyphWidth(code, step, fontSize, spaceW) {
    if (step === 2) return fontSize;
    if (code >= 0xFF61 && code <= 0xFF9F) return spaceW;
    if (code >= 0xFF00 && code <= 0xFFEF && !(code >= 0xFF01 && code <= 0xFF60) && !(code >= 0xFFE0 && code <= 0xFFE6)) {
      return spaceW;
    }
    return code >= 0x1100 ? fontSize : spaceW;
  }

  // Advances `startIdx` across a contiguous non-CJK word run (stopping at space/tab,
  // breakable CJK boundary, or a hyphen break opportunity not followed by NO_BREAK_BEFORE).
  function scanNonCjkWordRun(str, startIdx, end) {
    let segEnd = startIdx;
    while (segEnd < end) {
      const nc = str.charCodeAt(segEnd);
      if (nc === 32 || nc === 9) break;
      const nch = str.charAt(segEnd);
      if (isCjkCode(nc) && !NO_BREAK_BEFORE.has(nch) && !NO_BREAK_AFTER.has(str.charAt(segEnd - 1))) {
        break;
      }
      const step = isSurrogatePairAt(str, segEnd, end) ? 2 : 1;
      segEnd += step;
      // Break opportunity after hyphen if followed by non-closing char.
      if (nc === 45 && segEnd < end && !NO_BREAK_BEFORE.has(str.charAt(segEnd))) {
        break;
      }
    }
    return segEnd;
  }

  const api = {
    WIDE_CHARS: WIDE_CHARS,
    NO_BREAK_BEFORE: NO_BREAK_BEFORE,
    NO_BREAK_AFTER: NO_BREAK_AFTER,
    isCjkCode: isCjkCode,
    isSurrogatePairAt: isSurrogatePairAt,
    fallbackGlyphWidth: fallbackGlyphWidth,
    scanNonCjkWordRun: scanNonCjkWordRun
  };

  global.SykiTextWrap = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
