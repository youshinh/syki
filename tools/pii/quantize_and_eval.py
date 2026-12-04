#!/usr/bin/env python3
"""
Step 2 Quantization & Evaluation Script for syki-pii (SPEC_SYKI_PII.md v0.3 §6, §8).
Exports Stage 1 PyTorch model -> FP32 ONNX, produces INT8 variants (MatMul-only and Full MatMul+Gather),
calibrates tau on dev_memo.jsonl, and evaluates Model Quality on test_nemotron, test_memo, and test_hard_neg.
"""

import argparse
import json
import statistics
import time
from pathlib import Path
from typing import Dict, List

import numpy as np
import onnx
import onnxruntime as ort
import torch
from onnx import TensorProto, helper, numpy_helper
from onnxruntime.quantization import QuantType, quantize_dynamic
from transformers import AutoModelForTokenClassification, AutoTokenizer

from evaluate import decode_token_probs_to_spans, evaluate_predictions
from tokenizer_contract import build_codepoint_to_byte_map


def softmax(x: np.ndarray, axis: int = -1) -> np.ndarray:
    e = np.exp(x - np.max(x, axis=axis, keepdims=True))
    return e / np.sum(e, axis=axis, keepdims=True)


def load_jsonl(path: Path) -> List[Dict]:
    rows = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def export_fp32_onnx(model_dir: Path, fp32_path: Path) -> None:
    tokenizer = AutoTokenizer.from_pretrained(str(model_dir))
    model = AutoModelForTokenClassification.from_pretrained(str(model_dir))
    model.eval()
    sample = tokenizer("株式会社テストの山田太郎様へ見積書を送付しました。", return_tensors="pt")
    dynamic_axes = {
        "input_ids": {0: "batch_size", 1: "sequence_length"},
        "attention_mask": {0: "batch_size", 1: "sequence_length"},
        "logits": {0: "batch_size", 1: "sequence_length"},
    }
    with torch.no_grad():
        torch.onnx.export(
            model,
            (sample["input_ids"], sample["attention_mask"]),
            str(fp32_path),
            input_names=["input_ids", "attention_mask"],
            output_names=["logits"],
            dynamic_axes=dynamic_axes,
            opset_version=17,
            do_constant_folding=True,
        )


def predict_doc_probs(sess: ort.InferenceSession, tokenizer, text: str, max_length: int = 512, stride: int = 128):
    """
    Run ONNX inference (single window if <=512 tokens, else sliding window with center-weighted logit merge).
    Returns per-token probabilities aligned to UTF-8 byte offsets of original text.
    """
    cp2b = build_codepoint_to_byte_map(text)
    enc = tokenizer(
        text,
        truncation=True,
        max_length=max_length,
        stride=stride,
        return_overflowing_tokens=True,
        return_offsets_mapping=True,
    )

    num_windows = len(enc["input_ids"])
    if num_windows == 1:
        inputs = {
            "input_ids": np.array([enc["input_ids"][0]], dtype=np.int64),
            "attention_mask": np.array([enc["attention_mask"][0]], dtype=np.int64),
        }
        logits = sess.run(["logits"], inputs)[0][0]
        probs = softmax(logits, axis=-1).tolist()
        byte_offsets = [(cp2b[s], cp2b[e]) if e > s else (0, 0) for (s, e) in enc["offset_mapping"][0]]
        return probs, byte_offsets

    # Multi-window: merge logits per unique UTF-8 byte span (center-weighted)
    span_logits: Dict[tuple, tuple] = {}
    ordered_keys: List[tuple] = []
    for win_i in range(num_windows):
        ids = enc["input_ids"][win_i]
        mask = enc["attention_mask"][win_i]
        offsets_cp = enc["offset_mapping"][win_i]
        inputs = {
            "input_ids": np.array([ids], dtype=np.int64),
            "attention_mask": np.array([mask], dtype=np.int64),
        }
        logits = sess.run(["logits"], inputs)[0][0]
        win_len = len(ids)
        center = win_len / 2.0
        for tok_i, (cp_s, cp_e) in enumerate(offsets_cp):
            if cp_e <= cp_s:
                continue
            key = (cp2b[cp_s], cp2b[cp_e])
            dist = abs(tok_i - center)
            weight = max(0.1, 1.0 - dist / max(1.0, center))
            if key not in span_logits:
                ordered_keys.append(key)
                span_logits[key] = (logits[tok_i] * weight, weight)
            else:
                acc_l, acc_w = span_logits[key]
                span_logits[key] = (acc_l + logits[tok_i] * weight, acc_w + weight)

    ordered_keys.sort()
    merged_probs = []
    for k in ordered_keys:
        acc_l, acc_w = span_logits[k]
        merged_probs.append(softmax(acc_l / acc_w, axis=-1).tolist())
    return merged_probs, ordered_keys


def create_session(onnx_path: Path, threads: int = 8) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(onnx_path), sess_options=opts, providers=["CPUExecutionProvider"])


def evaluate_model_on_splits(sess, tokenizer, id2label, data_dir: Path, tau: float):
    results = {}
    for name, fname in [
        ("test_nemotron", "test_nemotron.jsonl"),
        ("test_memo", "test_memo.jsonl"),
        ("test_hard_neg", "test_hard_neg.jsonl"),
    ]:
        rows = load_jsonl(data_dir / fname)
        gold_docs = [r["spans"] for r in rows]
        pred_docs = []
        for r in rows:
            probs, offsets = predict_doc_probs(sess, tokenizer, r["text"])
            spans = decode_token_probs_to_spans(probs, offsets, id2label, tau=tau, text=r["text"])
            pred_docs.append(spans)
        results[name] = evaluate_predictions(gold_docs, pred_docs)
    return results


def calibrate_tau(sess, tokenizer, id2label, dev_rows: List[Dict]) -> float:
    gold_docs = [r["spans"] for r in dev_rows]
    cached = [predict_doc_probs(sess, tokenizer, r["text"]) for r in dev_rows]
    best_tau = 0.5
    best_score = -1e9
    for tau in [0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85]:
        pred_docs = [
            decode_token_probs_to_spans(p, o, id2label, tau=tau, text=r["text"])
            for (p, o), r in zip(cached, dev_rows)
        ]
        m = evaluate_predictions(gold_docs, pred_docs)
        # Prioritize low char leakage while keeping FP rate <= 0.05
        fp_penalty = 10.0 * max(0.0, m["zero_pii_fp_rate"] - 0.05)
        score = -m["char_leakage_rate"] - 0.5 * m["entity_leakage_rate"] - fp_penalty
        if score > best_score:
            best_score = score
            best_tau = tau
    return best_tau


def bench_latency(sess, tokenizer, text: str, warmup: int = 5, runs: int = 20):
    enc = tokenizer(text, return_tensors="np")
    inputs = {
        "input_ids": enc["input_ids"].astype(np.int64),
        "attention_mask": enc["attention_mask"].astype(np.int64),
    }
    for _ in range(warmup):
        sess.run(["logits"], inputs)
    lats = []
    for _ in range(runs):
        t0 = time.perf_counter()
        sess.run(["logits"], inputs)
        lats.append((time.perf_counter() - t0) * 1000.0)
    lats.sort()
    return {
        "p50_ms": round(statistics.median(lats), 2),
        "p95_ms": round(lats[min(len(lats) - 1, int(len(lats) * 0.95))], 2),
    }


def quantize_embeddings_int8(src_onnx: Path, dst_onnx: Path) -> None:
    """
    Quantize large 2D embedding weight initializers (>10MB, e.g. vocab x hidden)
    used by Gather nodes into per-row symmetric INT8 + scale, reducing ~300MB -> ~75MB.
    """
    model = onnx.load(str(src_onnx))
    init_map = {init.name: init for init in model.graph.initializer}
    target_gathers = []
    for node in model.graph.node:
        if node.op_type == "Gather" and node.input[0] in init_map:
            init = init_map[node.input[0]]
            if init.data_type == TensorProto.FLOAT and len(init.dims) == 2 and init.dims[0] >= 10000:
                target_gathers.append((node, init))

    if not target_gathers:
        onnx.save(model, str(dst_onnx))
        return

    new_nodes = []
    for node in model.graph.node:
        matched = [g for g in target_gathers if g[0] is node]
        if not matched:
            new_nodes.append(node)
            continue
        _, init = matched[0]
        w = numpy_helper.to_array(init)
        max_abs = np.maximum(np.max(np.abs(w), axis=1, keepdims=True), 1e-8)
        scale = (max_abs / 127.0).astype(np.float32)
        w_q = np.clip(np.round(w / scale), -127, 127).astype(np.int8)

        q_name = init.name + "_int8"
        s_name = init.name + "_scale"
        model.graph.initializer.remove(init)
        model.graph.initializer.append(numpy_helper.from_array(w_q, name=q_name))
        model.graph.initializer.append(numpy_helper.from_array(scale, name=s_name))

        g_q_out = node.output[0] + "_q"
        g_cast_out = node.output[0] + "_f32"
        g_s_out = node.output[0] + "_s"

        new_nodes.append(helper.make_node("Gather", [q_name, node.input[1]], [g_q_out], axis=0))
        new_nodes.append(helper.make_node("Cast", [g_q_out], [g_cast_out], to=TensorProto.FLOAT))
        new_nodes.append(helper.make_node("Gather", [s_name, node.input[1]], [g_s_out], axis=0))
        new_nodes.append(helper.make_node("Mul", [g_cast_out, g_s_out], [node.output[0]]))

    del model.graph.node[:]
    model.graph.node.extend(new_nodes)
    onnx.save(model, str(dst_onnx))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model_dir", default="tools/pii/artifacts/stage1_modernbert/best")
    parser.add_argument("--data_dir", default="tools/pii/data")
    parser.add_argument("--out_dir", default="tools/pii/artifacts/stage1_modernbert/onnx")
    args = parser.parse_args()

    model_dir = Path(args.model_dir)
    data_dir = Path(args.data_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    tokenizer = AutoTokenizer.from_pretrained(str(model_dir))
    cfg = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))
    id2label = {int(k): v for k, v in cfg["id2label"].items()}

    fp32_path = out_dir / "model_fp32.onnx"
    int8_matmul_path = out_dir / "model_int8_matmul.onnx"
    int8_full_path = out_dir / "model_int8_full.onnx"

    if not fp32_path.exists():
        print("Exporting FP32 ONNX...")
        export_fp32_onnx(model_dir, fp32_path)

    if not int8_matmul_path.exists():
        print("Quantizing INT8 (MatMul excluding classifier)...")
        fp32_model = onnx.load(str(fp32_path))
        exclude_nodes = [
            n.name for n in fp32_model.graph.node
            if n.name and "classifier" in n.name.lower()
        ]
        print(f"Excluding classifier nodes from INT8: {exclude_nodes}")
        quantize_dynamic(
            model_input=str(fp32_path),
            model_output=str(int8_matmul_path),
            op_types_to_quantize=["MatMul"],
            nodes_to_exclude=exclude_nodes,
            weight_type=QuantType.QInt8,
        )

    print("Quantizing Embedding -> per-row INT8 (int8_full)...")
    quantize_embeddings_int8(int8_matmul_path, int8_full_path)

    dev_rows = load_jsonl(data_dir / "dev_memo.jsonl")
    sample_500 = (
        "本日14時より、株式会社サンプル商事の山田太郎様（東京都千代田区丸の内1-1-1）と"
        "新規システム刷新案件について打ち合わせを実施しました。見積金額は1,200万円、納期は来月末です。"
        "なお、社内のRustバックエンドおよびPostgreSQL 16の移行作業は佐藤花子が担当します。"
    ) * 4
    sample_500 = sample_500[:500]

    report = {}
    for name, path in [
        ("fp32", fp32_path),
        ("int8_matmul", int8_matmul_path),
        ("int8_full", int8_full_path),
    ]:
        size_mb = round(path.stat().st_size / (1024 * 1024), 2)
        sess8 = create_session(path, threads=8)
        sess4 = create_session(path, threads=4)
        tau = calibrate_tau(sess8, tokenizer, id2label, dev_rows)
        metrics = evaluate_model_on_splits(sess8, tokenizer, id2label, data_dir, tau=tau)
        lat8 = bench_latency(sess8, tokenizer, sample_500)
        lat4 = bench_latency(sess4, tokenizer, sample_500)
        report[name] = {
            "size_mb": size_mb,
            "calibrated_tau": tau,
            "latency_500ch_8t": lat8,
            "latency_500ch_4t": lat4,
            "splits": metrics,
        }
        print(f"\n=== {name} ({size_mb} MB, tau={tau}) ===")
        print(f"  Latency 500ch: 8t={lat8}, 4t={lat4}")
        for sp_name, sp_m in metrics.items():
            print(
                f"  {sp_name}: char_leak={sp_m['char_leakage_rate']*100:.2f}% (upper={sp_m['char_leakage_wilson_upper']*100:.2f}%), "
                f"ent_leak={sp_m['entity_leakage_rate']*100:.2f}% (upper={sp_m['entity_leakage_wilson_upper']*100:.2f}%), "
                f"exact_f1={sp_m['exact_f1']*100:.2f}%, zero_fp={sp_m['zero_pii_fp_rate']*100:.2f}%"
            )

    (out_dir / "quantization_eval_report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved report to {out_dir / 'quantization_eval_report.json'}")


if __name__ == "__main__":
    main()
