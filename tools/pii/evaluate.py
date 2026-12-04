#!/usr/bin/env python3
"""
Step 1D Evaluation Suite for syki-pii (SPEC_SYKI_PII.md v0.3 §6, §8.1).
Computes:
- BIO transition repair (isolated I-X -> B-X)
- Character Leakage Rate + Wilson 95% CI upper bound
- Entity Leakage Rate (strict vs partial breakdown) + Wilson 95% CI upper bound
- Exact Span Precision / Recall / F1
- Document-level False Positive Rate on zero-PII negative docs
"""

import math
from typing import Dict, List, Tuple


def wilson_ci(k: int, n: int, z: float = 1.959963984540054) -> Tuple[float, float]:
    """Return (lower, upper) of Wilson score interval for proportion k/n."""
    if n <= 0:
        return (0.0, 1.0)
    p = k / n
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + (z * z) / (4.0 * n)) / n)) / denom
    return (max(0.0, center - half), min(1.0, center + half))


def repair_bio_sequence(tags: List[str]) -> List[str]:
    """Promote isolated I-X (preceded by O or different label) to B-X."""
    repaired = []
    prev_label = None
    for tag in tags:
        if tag == "O" or "-" not in tag:
            repaired.append("O")
            prev_label = None
            continue
        prefix, label = tag.split("-", 1)
        if prefix == "I" and prev_label != label:
            repaired.append(f"B-{label}")
        elif prefix in ("B", "I"):
            repaired.append(f"{prefix}-{label}")
        else:
            repaired.append("O")
            label = None
        prev_label = label
    return repaired


PER_HONORIFICS = ("様", "さん", "氏", "殿", "先生", "部長", "課長", "社長", "くん", "ちゃん")


def trim_span_whitespace_and_honorifics(spans: List[Dict], text: str) -> List[Dict]:
    """Strip leading/trailing whitespace (Metaspace artifacts) and PER honorifics (UTF-8 byte offsets)."""
    raw_bytes = text.encode("utf-8")
    out: List[Dict] = []
    for sp in spans:
        s, e, lbl = sp["start"], sp["end"], sp["label"]
        if e <= s or e > len(raw_bytes):
            continue
        sub = raw_bytes[s:e].decode("utf-8", errors="ignore")
        # Trim leading/trailing whitespace
        lstrip_sub = sub.lstrip(" \t\r\n\u3000")
        if not lstrip_sub:
            continue
        s += len(sub.encode("utf-8")) - len(lstrip_sub.encode("utf-8"))
        sub = lstrip_sub.rstrip(" \t\r\n\u3000")
        if not sub:
            continue
        e = s + len(sub.encode("utf-8"))

        if lbl == "PER" and e > s:
            changed = True
            while changed and sub:
                changed = False
                for h in PER_HONORIFICS:
                    if sub.endswith(h) and len(sub) > len(h):
                        sub = sub[: -len(h)]
                        e -= len(h.encode("utf-8"))
                        changed = True
                        break
        if e > s:
            nsp = dict(sp)
            nsp["start"] = s
            nsp["end"] = e
            out.append(nsp)
    return out


def decode_token_probs_to_spans(
    probs: List[List[float]],
    offsets: List[Tuple[int, int]],
    id2label: Dict[int, str],
    tau: float = 0.5,
    text: str = "",
) -> List[Dict]:
    """
    Decode per-token probabilities [seq_len, num_labels] into character/byte spans.
    Uses S = 1 - P(O) >= tau to gate non-O tokens, selects conditional best label,
    repairs invalid BIO transitions, merges contiguous B/I spans, and trims PER honorifics.
    """
    o_id = next((idx for idx, lbl in id2label.items() if lbl == "O"), 0)
    raw_tags: List[str] = []
    non_o_scores: List[float] = []

    for tok_probs in probs:
        s_non_o = 1.0 - float(tok_probs[o_id])
        non_o_scores.append(s_non_o)
        if s_non_o < tau:
            raw_tags.append("O")
            continue
        best_id = max((i for i in range(len(tok_probs)) if i != o_id), key=lambda i: tok_probs[i])
        raw_tags.append(id2label[best_id])

    tags = repair_bio_sequence(raw_tags)
    spans: List[Dict] = []
    cur = None

    for tag, (start, end), score in zip(tags, offsets, non_o_scores):
        if end <= start:
            if cur is not None:
                spans.append(cur)
                cur = None
            continue
        if tag == "O":
            if cur is not None:
                spans.append(cur)
                cur = None
            continue
        prefix, label = tag.split("-", 1)
        if prefix == "B" or cur is None or cur["label"] != label:
            if cur is not None:
                spans.append(cur)
            cur = {"start": start, "end": end, "label": label, "score": round(score, 4), "min_score": score}
        else:
            cur["end"] = max(cur["end"], end)
            cur["min_score"] = min(cur["min_score"], score)
            cur["score"] = round(cur["min_score"], 4)

    if cur is not None:
        spans.append(cur)
    if text:
        spans = trim_span_whitespace_and_honorifics(spans, text)
    return spans


def evaluate_predictions(
    gold_docs: List[List[Dict]],
    pred_docs: List[List[Dict]],
    target_labels: Tuple[str, ...] = ("ORG", "PER", "LOC", "ID"),
) -> Dict:
    """
    Evaluate predicted spans against gold spans per document.
    Each span dict has {"start": int, "end": int, "label": str}.
    """
    total_gold_chars = 0
    leaked_chars = 0
    total_gold_entities = 0
    leaked_entities = 0
    partial_entities = 0
    exact_tp = 0
    total_pred_entities = 0

    zero_pii_docs = 0
    zero_pii_fp_docs = 0

    per_label = {lbl: {"gold_chars": 0, "leaked_chars": 0, "gold_ent": 0, "leaked_ent": 0} for lbl in target_labels}

    for golds, preds in zip(gold_docs, pred_docs):
        golds_f = [g for g in golds if g["label"] in target_labels and g["end"] > g["start"]]
        preds_f = [p for p in preds if p["label"] in target_labels and p["end"] > p["start"]]

        total_pred_entities += len(preds_f)
        if len(golds_f) == 0:
            zero_pii_docs += 1
            if len(preds_f) > 0:
                zero_pii_fp_docs += 1

        # Build covered mask positions for char-level leakage (union of predicted spans)
        for g in golds_f:
            g_len = g["end"] - g["start"]
            total_gold_chars += g_len
            total_gold_entities += 1
            per_label[g["label"]]["gold_chars"] += g_len
            per_label[g["label"]]["gold_ent"] += 1

            covered = [False] * g_len
            exact_hit = False
            for p in preds_f:
                if p["start"] == g["start"] and p["end"] == g["end"] and p["label"] == g["label"]:
                    exact_hit = True
                ov_s = max(g["start"], p["start"])
                ov_e = min(g["end"], p["end"])
                if ov_e > ov_s:
                    for pos in range(ov_s - g["start"], ov_e - g["start"]):
                        covered[pos] = True

            if exact_hit:
                exact_tp += 1

            missed = g_len - sum(1 for c in covered if c)
            if missed > 0:
                leaked_chars += missed
                leaked_entities += 1
                per_label[g["label"]]["leaked_chars"] += missed
                per_label[g["label"]]["leaked_ent"] += 1
                if missed < g_len:
                    partial_entities += 1

    char_leak = leaked_chars / total_gold_chars if total_gold_chars else 0.0
    _, char_leak_upper = wilson_ci(leaked_chars, total_gold_chars)

    ent_leak = leaked_entities / total_gold_entities if total_gold_entities else 0.0
    _, ent_leak_upper = wilson_ci(leaked_entities, total_gold_entities)

    prec = exact_tp / total_pred_entities if total_pred_entities else 1.0
    rec = exact_tp / total_gold_entities if total_gold_entities else 1.0
    f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0

    fp_rate = zero_pii_fp_docs / zero_pii_docs if zero_pii_docs else 0.0

    return {
        "total_gold_chars": total_gold_chars,
        "leaked_chars": leaked_chars,
        "char_leakage_rate": round(char_leak, 6),
        "char_leakage_wilson_upper": round(char_leak_upper, 6),
        "total_gold_entities": total_gold_entities,
        "leaked_entities": leaked_entities,
        "partial_entities": partial_entities,
        "entity_leakage_rate": round(ent_leak, 6),
        "entity_leakage_wilson_upper": round(ent_leak_upper, 6),
        "exact_precision": round(prec, 6),
        "exact_recall": round(rec, 6),
        "exact_f1": round(f1, 6),
        "zero_pii_docs": zero_pii_docs,
        "zero_pii_fp_docs": zero_pii_fp_docs,
        "zero_pii_fp_rate": round(fp_rate, 6),
        "per_label": {
            lbl: {
                "char_leak": round(v["leaked_chars"] / v["gold_chars"], 6) if v["gold_chars"] else 0.0,
                "ent_leak": round(v["leaked_ent"] / v["gold_ent"], 6) if v["gold_ent"] else 0.0,
                **v,
            }
            for lbl, v in per_label.items()
        },
    }


def _self_test():
    assert repair_bio_sequence(["O", "I-PER", "I-PER", "I-ORG"]) == ["O", "B-PER", "I-PER", "B-ORG"]
    gold = [[{"start": 0, "end": 4, "label": "PER"}], []]
    pred_partial = [[{"start": 0, "end": 2, "label": "PER"}], [{"start": 1, "end": 3, "label": "ORG"}]]
    m = evaluate_predictions(gold, pred_partial)
    assert m["leaked_chars"] == 2
    assert m["leaked_entities"] == 1
    assert m["partial_entities"] == 1
    assert m["zero_pii_fp_rate"] == 1.0
    print("evaluate.py self-test: PASS", m)


if __name__ == "__main__":
    _self_test()
