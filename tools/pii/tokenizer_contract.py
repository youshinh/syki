#!/usr/bin/env python3
"""
Step 1B Tokenizer Contract & UTF-8 Canonical Offset Utilities (SPEC_SYKI_PII.md v0.3 §5.2).
Canonical offset unit is UTF-8 byte offset [start, end).
Provides verified conversions between UTF-8 bytes, Python code points, and JS UTF-16 code units.
"""

import json
from pathlib import Path
from typing import Dict, List, Tuple


def build_byte_to_codepoint_map(text: str) -> Dict[int, int]:
    """Map every valid UTF-8 character boundary byte index -> Python code point index."""
    mapping = {0: 0}
    byte_pos = 0
    for cp_idx, ch in enumerate(text):
        byte_pos += len(ch.encode("utf-8"))
        mapping[byte_pos] = cp_idx + 1
    return mapping


def build_codepoint_to_byte_map(text: str) -> List[int]:
    """Return list of length len(text)+1 mapping Python code point index -> UTF-8 byte index."""
    out = [0] * (len(text) + 1)
    byte_pos = 0
    for cp_idx, ch in enumerate(text):
        byte_pos += len(ch.encode("utf-8"))
        out[cp_idx + 1] = byte_pos
    return out


def build_byte_to_utf16_map(text: str) -> Dict[int, int]:
    """Map every valid UTF-8 character boundary byte index -> JS UTF-16 code unit index."""
    mapping = {0: 0}
    byte_pos = 0
    u16_pos = 0
    for ch in text:
        byte_pos += len(ch.encode("utf-8"))
        u16_pos += len(ch.encode("utf-16-le")) // 2
        mapping[byte_pos] = u16_pos
    return mapping


def utf8_span_to_utf16(text: str, byte_start: int, byte_end: int) -> Tuple[int, int]:
    """Convert UTF-8 byte span [start, end) to UTF-16 code units, failing on invalid boundaries."""
    b2u16 = build_byte_to_utf16_map(text)
    if byte_start not in b2u16 or byte_end not in b2u16:
        raise ValueError(f"Invalid UTF-8 character boundary: [{byte_start}, {byte_end})")
    return (b2u16[byte_start], b2u16[byte_end])


GOLDEN_CASES = [
    "株式会社テストの山田太郎様へ送付",
    "絵文字🚀サロゲートペアと株式会社ABC",
    "ﾊﾝｶｸｶﾅとｶﾞｷﾞｸﾞｹﾞｺﾞの連絡先",
    "CRLF\r\n改行と\tタブ\r\n佐藤花子",
    "結合文字か\u3099き\u3099く\u3099け\u3099こ\u3099",
    "ZWJ家族絵文字👨‍👩‍👧‍👦と田中",
    "\ufeffBOM付きテキスト090-1234-5678",
    "   ",
    "",
]


def generate_golden_jsonl(tokenizer, out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    lines = []
    for idx, text in enumerate(GOLDEN_CASES):
        enc = tokenizer(text, return_offsets_mapping=True, add_special_tokens=False)
        cp2b = build_codepoint_to_byte_map(text)
        b2u16 = build_byte_to_utf16_map(text)
        byte_offsets = []
        utf16_offsets = []
        for s_cp, e_cp in enc["offset_mapping"]:
            b_s, b_e = cp2b[s_cp], cp2b[e_cp]
            byte_offsets.append([b_s, b_e])
            utf16_offsets.append([b2u16[b_s], b2u16[b_e]])
        lines.append(
            json.dumps(
                {
                    "id": idx,
                    "text": text,
                    "input_ids": enc["input_ids"],
                    "utf8_byte_offsets": byte_offsets,
                    "utf16_offsets": utf16_offsets,
                },
                ensure_ascii=False,
            )
        )
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    from transformers import AutoTokenizer

    tok_dir = Path("tools/pii/artifacts/smoke/tokenizer")
    tok_src = str(tok_dir) if tok_dir.exists() else "sbintuitions/modernbert-ja-130m"
    tok = AutoTokenizer.from_pretrained(tok_src)
    golden_path = Path("tools/pii/golden_tokenizer.jsonl")
    generate_golden_jsonl(tok, golden_path)
    print(f"Generated {golden_path} ({len(GOLDEN_CASES)} cases)")
