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
    '、。，．・：；？！\u3099\u309A゛゜ゝゞヽヾ々ー）〕］｝〉》」』】ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ' +
    '｡｣､･ｧｨｩｪｫｬｭｮｯｰﾞﾟ' +
    '.,;:!?)]}'
  ));

  // Kinsoku: opening brackets that should not end a wrapped line (no break after).
  const NO_BREAK_AFTER = new Set(Array.from('（〔［｛〈《「『【｢([{'));

  // Fast integer lookup tables (avoid per-character str.charAt allocations in hot wrap loops).
  const NO_BREAK_BEFORE_ASCII = new Uint8Array(128);
  const NO_BREAK_BEFORE_CODES = new Set();
  for (const ch of NO_BREAK_BEFORE) {
    const c = ch.charCodeAt(0);
    if (c < 128) NO_BREAK_BEFORE_ASCII[c] = 1;
    else NO_BREAK_BEFORE_CODES.add(c);
  }
  const NO_BREAK_AFTER_ASCII = new Uint8Array(128);
  const NO_BREAK_AFTER_CODES = new Set();
  for (const ch of NO_BREAK_AFTER) {
    const c = ch.charCodeAt(0);
    if (c < 128) NO_BREAK_AFTER_ASCII[c] = 1;
    else NO_BREAK_AFTER_CODES.add(c);
  }

  function isNoBreakBeforeCode(cp) {
    if (cp < 128) return NO_BREAK_BEFORE_ASCII[cp] === 1;
    if (cp <= 0xFFFF) return NO_BREAK_BEFORE_CODES.has(cp) || isCombiningOrVariationCode(cp);
    return isCombiningOrVariationCode(cp);
  }

  function isNoBreakAfterCode(cp) {
    if (cp < 128) return NO_BREAK_AFTER_ASCII[cp] === 1;
    return cp <= 0xFFFF && NO_BREAK_AFTER_CODES.has(cp);
  }

  // Zero-width combining marks and variation selectors (BMP + astral IVS) that attach to their base glyph.
  function isCombiningOrVariationCode(cp) {
    if (cp < 0x0300) return false;
    return (
      cp === 0x3099 || cp === 0x309A ||         // Combining Katakana-Hiragana Voiced/Semi-Voiced Sound Marks
      (cp >= 0xFE00 && cp <= 0xFE0F) ||         // Variation Selectors
      (cp >= 0xE0100 && cp <= 0xE01EF) ||       // Variation Selectors Supplement (IVS)
      (cp >= 0x0300 && cp <= 0x036F) ||         // Combining Diacritical Marks
      (cp >= 0x1AB0 && cp <= 0x1AFF) ||         // Combining Diacritical Marks Extended
      (cp >= 0x1DC0 && cp <= 0x1DFF) ||         // Combining Diacritical Marks Supplement
      (cp >= 0x20D0 && cp <= 0x20FF) ||         // Combining Diacritical Marks for Symbols
      (cp >= 0xFE20 && cp <= 0xFE2F)            // Combining Half Marks
    );
  }

  // CJK / fullwidth characters that allow line breaking before and after (subject to Kinsoku rules).
  function isCjkCode(code) {
    if (code < 0x3000) return false;
    return (
      (code >= 0x3040 && code <= 0x30FF && code !== 0x3099 && code !== 0x309A) || // Hiragana, Katakana (excl. combining sound marks)
      (code >= 0x3400 && code <= 0x4DBF) || // CJK Unified Ideographs Ext A
      (code >= 0x4E00 && code <= 0x9FFF) || // CJK Unified Ideographs
      (code >= 0xF900 && code <= 0xFAFF) || // CJK Compatibility Ideographs
      (code >= 0xFF00 && code <= 0xFFEF) || // Halfwidth & Fullwidth Forms
      (code >= 0x3000 && code <= 0x303F) || // CJK Symbols & Punctuation
      (code >= 0xAC00 && code <= 0xD7AF) || // Hangul Syllables
      (code >= 0x20000 && code <= 0x2FA1F) || // Astral CJK Extensions B-F/I & Compatibility Supplement
      (code >= 0x30000 && code <= 0x3FFFF)    // Astral CJK Extensions G-H (TIP)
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
    if (isCombiningOrVariationCode(code)) return 0;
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
      const c1 = str.charCodeAt(segEnd);
      if (c1 === 32 || c1 === 9) break;
      let step = 1;
      let cp = c1;
      if ((c1 & 0xFC00) === 0xD800 && segEnd + 1 < end) {
        const c2 = str.charCodeAt(segEnd + 1);
        if ((c2 & 0xFC00) === 0xDC00) {
          step = 2;
          cp = ((c1 - 0xD800) << 10) + (c2 - 0xDC00) + 0x10000;
        }
      }
      if (
        cp >= 0x3000 &&
        isCjkCode(cp) &&
        !isNoBreakBeforeCode(cp) &&
        !(segEnd > 0 && isNoBreakAfterCode(str.charCodeAt(segEnd - 1)))
      ) {
        break;
      }
      segEnd += step;
      // Break opportunity after hyphen if followed by non-closing char.
      if (cp === 45 && segEnd < end) {
        const nc1 = str.charCodeAt(segEnd);
        let nextCp = nc1;
        if ((nc1 & 0xFC00) === 0xD800 && segEnd + 1 < end) {
          const nc2 = str.charCodeAt(segEnd + 1);
          if ((nc2 & 0xFC00) === 0xDC00) {
            nextCp = ((nc1 - 0xD800) << 10) + (nc2 - 0xDC00) + 0x10000;
          }
        }
        if (!isNoBreakBeforeCode(nextCp)) {
          break;
        }
      }
    }
    return segEnd;
  }

  // Collects one unbreakable soft-wrap segment starting at non-whitespace `startIdx`
  // (CJK cluster with Kinsoku/combining/variation marks, or non-CJK word run).
  function scanWrapSegment(str, startIdx, end) {
    if (startIdx >= end) return end;
    const fc1 = str.charCodeAt(startIdx);
    let firstStep = 1;
    let firstCp = fc1;
    if ((fc1 & 0xFC00) === 0xD800 && startIdx + 1 < end) {
      const fc2 = str.charCodeAt(startIdx + 1);
      if ((fc2 & 0xFC00) === 0xDC00) {
        firstStep = 2;
        firstCp = ((fc1 - 0xD800) << 10) + (fc2 - 0xDC00) + 0x10000;
      }
    }
    let segEnd = startIdx + firstStep;
    if (firstCp >= 0x3000 && isCjkCode(firstCp)) {
      // Opening bracket attaches to following char; if that char starts a non-CJK/Latin word,
      // absorb the complete following word instead of only its first character.
      let attachedNonCjk = false;
      while (segEnd < end && isNoBreakAfterCode(str.charCodeAt(segEnd - 1))) {
        const c1 = str.charCodeAt(segEnd);
        if (c1 === 32 || c1 === 9) break;
        let step = 1;
        let cp = c1;
        if ((c1 & 0xFC00) === 0xD800 && segEnd + 1 < end) {
          const c2 = str.charCodeAt(segEnd + 1);
          if ((c2 & 0xFC00) === 0xDC00) {
            step = 2;
            cp = ((c1 - 0xD800) << 10) + (c2 - 0xDC00) + 0x10000;
          }
        }
        segEnd += step;
        if (cp < 0x3000 || !isCjkCode(cp)) {
          attachedNonCjk = true;
          break;
        }
      }
      if (attachedNonCjk) {
        segEnd = scanNonCjkWordRun(str, segEnd, end);
      }
      // Combining marks, variation selectors, and closing punctuation / small kana attach to preceding char.
      while (segEnd < end) {
        const c1 = str.charCodeAt(segEnd);
        let step = 1;
        let cp = c1;
        if ((c1 & 0xFC00) === 0xD800 && segEnd + 1 < end) {
          const c2 = str.charCodeAt(segEnd + 1);
          if ((c2 & 0xFC00) === 0xDC00) {
            step = 2;
            cp = ((c1 - 0xD800) << 10) + (c2 - 0xDC00) + 0x10000;
          }
        }
        if (isNoBreakBeforeCode(cp)) {
          segEnd += step;
        } else {
          break;
        }
      }
      return segEnd;
    }
    return scanNonCjkWordRun(str, segEnd, end);
  }

  const api = {
    WIDE_CHARS: WIDE_CHARS,
    NO_BREAK_BEFORE: NO_BREAK_BEFORE,
    NO_BREAK_AFTER: NO_BREAK_AFTER,
    isCombiningOrVariationCode: isCombiningOrVariationCode,
    isCjkCode: isCjkCode,
    isSurrogatePairAt: isSurrogatePairAt,
    fallbackGlyphWidth: fallbackGlyphWidth,
    scanNonCjkWordRun: scanNonCjkWordRun,
    scanWrapSegment: scanWrapSegment
  };

  global.SykiTextWrap = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
