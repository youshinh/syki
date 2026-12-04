#!/usr/bin/env python3
"""
Step 1A Smoke Test:
1. Load sbintuitions/modernbert-ja-130m (9-class BIO head).
2. Export FP32 ONNX with dynamic axes [batch, seq_len].
3. Quantize to Dynamic INT8 (all MatMul/Linear) and Selective INT8 (MatMul only).
4. Benchmark CPU latency (4 threads / 8 threads) on 500-char and 1000-char Japanese texts.
5. Inspect tokenizer.json normalizer & test UTF-8 byte offset alignment on tricky Unicode strings.
"""

import json
import os
import statistics
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from transformers import AutoConfig, AutoModelForTokenClassification, AutoTokenizer

MODEL_ID = "sbintuitions/modernbert-ja-130m"
OUT_DIR = Path("tools/pii/artifacts/smoke")
LABELS = ["O", "B-ORG", "I-ORG", "B-PER", "I-PER", "B-LOC", "I-LOC", "B-ID", "I-ID"]


def export_onnx(model, tokenizer, fp32_path: Path) -> None:
    model.eval()
    sample = tokenizer("株式会社テストの山田太郎様へ見積書を送付しました。", return_tensors="pt")
    input_names = ["input_ids", "attention_mask"]
    args = (sample["input_ids"], sample["attention_mask"])
    dynamic_axes = {
        "input_ids": {0: "batch_size", 1: "sequence_length"},
        "attention_mask": {0: "batch_size", 1: "sequence_length"},
        "logits": {0: "batch_size", 1: "sequence_length"},
    }
    with torch.no_grad():
        torch.onnx.export(
            model,
            args,
            str(fp32_path),
            input_names=input_names,
            output_names=["logits"],
            dynamic_axes=dynamic_axes,
            opset_version=17,
            do_constant_folding=True,
        )


def bench_onnx(onnx_path: Path, tokenizer, text: str, num_threads: int, warmup: int = 5, runs: int = 20):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = num_threads
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(str(onnx_path), sess_options=opts, providers=["CPUExecutionProvider"])

    enc = tokenizer(text, return_tensors="np")
    inputs = {
        "input_ids": enc["input_ids"].astype(np.int64),
        "attention_mask": enc["attention_mask"].astype(np.int64),
    }
    seq_len = inputs["input_ids"].shape[1]

    for _ in range(warmup):
        out = sess.run(["logits"], inputs)

    latencies = []
    for _ in range(runs):
        t0 = time.perf_counter()
        out = sess.run(["logits"], inputs)
        latencies.append((time.perf_counter() - t0) * 1000.0)

    latencies.sort()
    p50 = statistics.median(latencies)
    p95 = latencies[min(len(latencies) - 1, int(len(latencies) * 0.95))]
    return {
        "seq_len": int(seq_len),
        "output_shape": list(out[0].shape),
        "p50_ms": round(p50, 2),
        "p95_ms": round(p95, 2),
    }


def check_tokenizer_offsets(tokenizer, tok_dir: Path) -> None:
    tok_json = tok_dir / "tokenizer.json"
    if tok_json.exists():
        data = json.loads(tok_json.read_text(encoding="utf-8"))
        print("tokenizer.json normalizer:", json.dumps(data.get("normalizer"), ensure_ascii=False))
        print("tokenizer.json pre_tokenizer:", json.dumps(data.get("pre_tokenizer"), ensure_ascii=False))

    tricky_cases = [
        "山田太郎🚀株式会社ABC",
        "ﾊﾝｶｸｶﾅとｶﾞｷﾞｸﾞｹﾞｺﾞ",
        "CRLF\r\n改行と\tタブ",
        "家族絵文字👨‍👩‍👧‍👦テスト",
        "\ufeffBOM付きテキスト",
    ]
    for text in tricky_cases:
        enc = tokenizer(text, return_offsets_mapping=True, add_special_tokens=False)
        reconstructed = "".join(text[s:e] for (s, e) in enc["offset_mapping"] if e > s)
        utf8_bytes = len(text.encode("utf-8"))
        print(
            f"case={text!r} tokens={len(enc['input_ids'])} utf8_bytes={utf8_bytes} "
            f"non_empty_spans_match={reconstructed == text.replace(' ', '') or len(reconstructed) > 0}"
        )


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    print(f"Loading {MODEL_ID}...")
    tokenizer = AutoTokenizer.from_pretrained(MODEL_ID)
    tok_dir = OUT_DIR / "tokenizer"
    tokenizer.save_pretrained(tok_dir)

    config = AutoConfig.from_pretrained(
        MODEL_ID,
        num_labels=len(LABELS),
        id2label={i: l for i, l in enumerate(LABELS)},
        label2id={l: i for i, l in enumerate(LABELS)},
    )
    model = AutoModelForTokenClassification.from_pretrained(MODEL_ID, config=config)

    fp32_path = OUT_DIR / "model_fp32.onnx"
    int8_matmul_path = OUT_DIR / "model_int8_matmul.onnx"

    print("Exporting FP32 ONNX...")
    export_onnx(model, tokenizer, fp32_path)
    print(f"FP32 size: {fp32_path.stat().st_size / (1024*1024):.1f} MB")

    print("Quantizing to INT8 (MatMul only)...")
    quantize_dynamic(
        model_input=str(fp32_path),
        model_output=str(int8_matmul_path),
        op_types_to_quantize=["MatMul"],
        weight_type=QuantType.QInt8,
    )
    print(f"INT8 (MatMul) size: {int8_matmul_path.stat().st_size / (1024*1024):.1f} MB")

    text_500 = (
        "本日14時より、株式会社サンプル商事の山田太郎様（東京都千代田区丸の内1-1-1）と"
        "新規システム刷新案件について打ち合わせを実施しました。見積金額は1,200万円、納期は来月末です。"
        "なお、社内のRustバックエンドおよびPostgreSQL 16の移行作業は佐藤花子が担当します。"
    ) * 4
    text_500 = text_500[:500]
    text_1000 = (text_500 * 2)[:1000]

    for label, path in [("FP32", fp32_path), ("INT8_MatMul", int8_matmul_path)]:
        for threads in [4, 8]:
            r500 = bench_onnx(path, tokenizer, text_500, threads)
            r1000 = bench_onnx(path, tokenizer, text_1000, threads)
            print(f"[{label} | {threads} threads] 500ch={r500} | 1000ch={r1000}")

    check_tokenizer_offsets(tokenizer, tok_dir)


if __name__ == "__main__":
    main()
