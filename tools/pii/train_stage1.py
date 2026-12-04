#!/usr/bin/env python3
"""
Step 2 Stage 1 Training Script for syki-pii (SPEC_SYKI_PII.md v0.3 §5, §6).
Full fine-tuning of sbintuitions/modernbert-ja-130m (9-class BIO) on RTX 4070 (bf16).
Uses UTF-8 byte canonical offsets and boundary-snap subword alignment.
"""

import argparse
import json
from pathlib import Path
from typing import Dict, List

import numpy as np
import torch
from datasets import Dataset
from transformers import (
    AutoConfig,
    AutoModelForTokenClassification,
    AutoTokenizer,
    DataCollatorForTokenClassification,
    Trainer,
    TrainingArguments,
)

from tokenizer_contract import build_codepoint_to_byte_map

LABELS = ["O", "B-ORG", "I-ORG", "B-PER", "I-PER", "B-LOC", "I-LOC", "B-ID", "I-ID"]
LABEL2ID = {l: i for i, l in enumerate(LABELS)}
ID2LABEL = {i: l for i, l in enumerate(LABELS)}


def load_jsonl(path: Path) -> List[Dict]:
    rows = []
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def align_and_tokenize(rows: List[Dict], tokenizer, max_length: int = 512, stride: int = 128) -> Dataset:
    records = []
    total_spans = 0
    boundary_snapped = 0

    for row in rows:
        text = row["text"]
        spans = sorted(row.get("spans", []), key=lambda s: (s["start"], s["end"]))
        cp2b = build_codepoint_to_byte_map(text)

        enc = tokenizer(
            text,
            truncation=True,
            max_length=max_length,
            stride=stride,
            return_overflowing_tokens=True,
            return_offsets_mapping=True,
        )

        for win_idx in range(len(enc["input_ids"])):
            input_ids = enc["input_ids"][win_idx]
            attention_mask = enc["attention_mask"][win_idx]
            offsets_cp = enc["offset_mapping"][win_idx]
            labels = [-100] * len(input_ids)

            started_spans = set()
            for tok_i, (cp_s, cp_e) in enumerate(offsets_cp):
                if cp_e <= cp_s:
                    continue
                b_s, b_e = cp2b[cp_s], cp2b[cp_e]
                assigned = "O"
                for sp_idx, sp in enumerate(spans):
                    if b_e <= sp["start"] or b_s >= sp["end"]:
                        continue
                    if b_s < sp["start"] or b_e > sp["end"]:
                        boundary_snapped += 1
                    if sp_idx not in started_spans:
                        assigned = f"B-{sp['label']}"
                        started_spans.add(sp_idx)
                    else:
                        assigned = f"I-{sp['label']}"
                    break
                labels[tok_i] = LABEL2ID[assigned]

            records.append({
                "input_ids": input_ids,
                "attention_mask": attention_mask,
                "labels": labels,
            })
        total_spans += len(spans)

    snap_rate = (boundary_snapped / max(1, total_spans)) * 100.0
    print(f"Tokenized {len(rows)} docs -> {len(records)} windows (spans={total_spans}, boundary_snaps={boundary_snapped} / {snap_rate:.2f}%)")
    return Dataset.from_list(records)


def compute_metrics(eval_pred):
    logits, labels = eval_pred
    preds = np.argmax(logits, axis=-1)
    mask = labels != -100
    preds_flat = preds[mask]
    labels_flat = labels[mask]

    tp = int(np.sum((preds_flat == labels_flat) & (labels_flat != 0)))
    fp = int(np.sum((preds_flat != labels_flat) & (preds_flat != 0)))
    fn = int(np.sum((preds_flat != labels_flat) & (labels_flat != 0)))
    prec = tp / max(1, tp + fp)
    rec = tp / max(1, tp + fn)
    f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
    return {"non_o_prec": round(prec, 4), "non_o_rec": round(rec, 4), "non_o_f1": round(f1, 4)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model_id", default="sbintuitions/modernbert-ja-130m")
    parser.add_argument("--data_dir", default="tools/pii/data")
    parser.add_argument("--train_file", default="stage1_train.jsonl")
    parser.add_argument("--out_dir", default="tools/pii/artifacts/stage1_modernbert")
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--lr", type=float, default=4e-5)
    parser.add_argument("--batch_size", type=int, default=8)
    parser.add_argument("--grad_accum", type=int, default=4)
    parser.add_argument("--max_train", type=int, default=0, help="Optional cap for quick runs")
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    tokenizer = AutoTokenizer.from_pretrained(args.model_id)
    config = AutoConfig.from_pretrained(
        args.model_id,
        num_labels=len(LABELS),
        id2label=ID2LABEL,
        label2id=LABEL2ID,
    )
    model = AutoModelForTokenClassification.from_pretrained(args.model_id, config=config)

    train_rows = load_jsonl(data_dir / args.train_file)
    val_rows = load_jsonl(data_dir / "stage1_val.jsonl")
    if args.max_train > 0:
        train_rows = train_rows[:args.max_train]

    train_ds = align_and_tokenize(train_rows, tokenizer)
    val_ds = align_and_tokenize(val_rows, tokenizer)

    collator = DataCollatorForTokenClassification(tokenizer=tokenizer, pad_to_multiple_of=8)
    use_bf16 = torch.cuda.is_available() and torch.cuda.is_bf16_supported()

    training_args = TrainingArguments(
        output_dir=str(out_dir / "checkpoints"),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        per_device_eval_batch_size=args.batch_size * 2,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        weight_decay=0.01,
        warmup_ratio=0.1,
        lr_scheduler_type="cosine",
        bf16=use_bf16,
        fp16=not use_bf16 and torch.cuda.is_available(),
        eval_strategy="epoch",
        save_strategy="no",
        save_only_model=True,
        load_best_model_at_end=False,
        logging_steps=50,
        report_to="none",
        dataloader_num_workers=0,
    )

    trainer = Trainer(
        model=model,
        args=training_args,
        train_dataset=train_ds,
        eval_dataset=val_ds,
        processing_class=tokenizer,
        data_collator=collator,
        compute_metrics=compute_metrics,
    )

    trainer.train()
    eval_res = trainer.evaluate()
    print("Stage 1 Best Val Metrics:", eval_res)

    best_dir = out_dir / "best"
    trainer.save_model(str(best_dir))
    tokenizer.save_pretrained(str(best_dir))
    (out_dir / "val_metrics.json").write_text(json.dumps(eval_res, indent=2), encoding="utf-8")
    print(f"Saved best Stage 1 model to {best_dir}")


if __name__ == "__main__":
    main()
