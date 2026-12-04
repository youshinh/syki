#!/usr/bin/env python3
"""
Step 1D Data Preparation Pipeline for syki-pii (SPEC_SYKI_PII.md v0.3 §4).
1. Streams/loads nvidia/Nemotron-PII-Japan and deterministically maps labels -> ORG/PER/LOC/ID.
2. Merges adjacent last_name+first_name -> PER and prefecture+city+street_address -> LOC.
3. Generates zero-PII technical hard negatives and Mixed Hard Negatives (code/Markdown + real PII).
4. Performs Entity-Disjoint Train/Val/Test split and creates real-memo-style dev (50) & test (100) holdouts.
Outputs JSONL files under tools/pii/data/ with UTF-8 byte offsets [start, end).
"""

import json
import random
from collections import Counter, defaultdict
from pathlib import Path
from typing import Dict, List, Set, Tuple

from datasets import load_dataset

OUT_DIR = Path("tools/pii/data")

LABEL_MAP = {
    # ORG
    "company_name": "ORG",
    "domestic_company_name": "ORG",
    "bank_name": "ORG",
    "branch_name": "ORG",
    "medical_institution_name": "ORG",
    "public_body_name": "ORG",
    "school_name": "ORG",
    "university_name": "ORG",
    "organization_name": "ORG",
    "hospital_name": "ORG",
    # PER
    "first_name": "PER",
    "last_name": "PER",
    "full_name": "PER",
    "name": "PER",
    "user_name": "PER",
    # LOC (prefecture alone is O unless merged with city/street_address)
    "street_address": "LOC",
    "city": "LOC",
    "address": "LOC",
    "building_name": "LOC",
    "facility_name": "LOC",
    # ID (context-dependent IDs; email/phone/ip/postcode are Layer 1)
    "account_number": "ID",
    "customer_id": "ID",
    "employee_id": "ID",
    "medical_record_number": "ID",
    "health_insurance_card_symbol_number": "ID",
    "health_insurer_number": "ID",
    "public_expense_payer_number": "ID",
    "unique_id": "ID",
    "bank_code": "ID",
    "branch_code": "ID",
    "swift_bic": "ID",
    "cvv": "ID",
    "pin": "ID",
    "my_number": "ID",
    "passport_number": "ID",
    "driver_license_number": "ID",
    "credit_card_number": "ID",
    "tax_id": "ID",
}

LOC_JOINABLE = {"prefecture", "city", "street_address", "building_name", "facility_name", "address"}


def cp_spans_to_utf8_bytes(text: str, spans: List[Dict]) -> List[Dict]:
    cp2b = [0] * (len(text) + 1)
    b = 0
    for i, ch in enumerate(text):
        b += len(ch.encode("utf-8"))
        cp2b[i + 1] = b
    out = []
    for s in spans:
        out.append({
            "start": cp2b[s["start"]],
            "end": cp2b[s["end"]],
            "label": s["label"],
            "text": text[s["start"]:s["end"]],
        })
    return out


def map_and_merge_nemotron_spans(text: str, raw_spans: List[Dict], label_stats: Counter) -> List[Dict]:
    if not raw_spans:
        return []
    sorted_spans = sorted(raw_spans, key=lambda x: (x["start"], x["end"]))

    # First pass: merge adjacent PER parts (last_name + optional space + first_name)
    # and adjacent LOC parts (prefecture + city + street_address).
    merged_raw: List[Dict] = []
    i = 0
    while i < len(sorted_spans):
        cur = sorted_spans[i]
        lbl = cur.get("label", "")
        label_stats[lbl] += 1

        if lbl in ("last_name", "first_name"):
            end = cur["end"]
            j = i + 1
            while j < len(sorted_spans):
                nxt = sorted_spans[j]
                gap = text[end:nxt["start"]]
                if nxt.get("label") in ("last_name", "first_name") and gap in ("", " ", "\u3000"):
                    label_stats[nxt.get("label", "")] += 1
                    end = max(end, nxt["end"])
                    j += 1
                else:
                    break
            merged_raw.append({"start": cur["start"], "end": end, "label": "PER"})
            i = j
            continue

        if lbl in LOC_JOINABLE:
            end = cur["end"]
            has_specific = lbl != "prefecture"
            j = i + 1
            while j < len(sorted_spans):
                nxt = sorted_spans[j]
                gap = text[end:nxt["start"]]
                if nxt.get("label") in LOC_JOINABLE and gap in ("", " ", "\u3000"):
                    label_stats[nxt.get("label", "")] += 1
                    if nxt.get("label") != "prefecture":
                        has_specific = True
                    end = max(end, nxt["end"])
                    j += 1
                else:
                    break
            if has_specific:
                merged_raw.append({"start": cur["start"], "end": end, "label": "LOC"})
            i = j
            continue

        mapped = LABEL_MAP.get(lbl)
        if mapped:
            merged_raw.append({"start": cur["start"], "end": cur["end"], "label": mapped})
        i += 1

    # Resolve any remaining overlaps deterministically (longer span wins)
    merged_raw.sort(key=lambda x: (x["start"], -(x["end"] - x["start"])))
    non_overlap: List[Dict] = []
    for s in merged_raw:
        if s["end"] <= s["start"]:
            continue
        if non_overlap and s["start"] < non_overlap[-1]["end"]:
            continue
        non_overlap.append(s)

    return cp_spans_to_utf8_bytes(text, non_overlap)


def build_from_parts(parts: List[Tuple[str, str]]) -> Tuple[str, List[Dict]]:
    """Build text and UTF-8 byte spans from [(chunk_text, label_or_O), ...]."""
    text_chunks = []
    spans = []
    byte_pos = 0
    for chunk, lbl in parts:
        b_len = len(chunk.encode("utf-8"))
        if lbl != "O" and b_len > 0:
            spans.append({
                "start": byte_pos,
                "end": byte_pos + b_len,
                "label": lbl,
                "text": chunk,
            })
        text_chunks.append(chunk)
        byte_pos += b_len
    return "".join(text_chunks), spans


TECH_TERMS = [
    "GitHub", "Rust", "Windows", "PostgreSQL", "ONNX Runtime", "TypeScript",
    "React", "Docker", "Kubernetes", "WebView2", "Cargo.toml", "Node.js",
    "Python", "Google Cloud", "Gemini API", "MIT License", "SQLite", "DuckDB",
    "Cloudflare Workers", "ModernBERT", "Apache 2.0", "FastAPI", "Redis",
]

ZERO_PII_TEMPLATES = [
    lambda rng: build_from_parts([
        (f"# {rng.choice(TECH_TERMS)} 移行メモ\n\n- 対象: {rng.choice(TECH_TERMS)} / {rng.choice(TECH_TERMS)}\n", "O"),
        (f"- バージョン: v{rng.randint(1,5)}.{rng.randint(0,9)}.{rng.randint(0,9)}\n", "O"),
        (f"```rust\nfn init_runtime() {{\n    // {rng.choice(TECH_TERMS)} 初期化\n    let threads = {rng.choice([4, 8])};\n}}\n```\n", "O"),
        ("進捗は予定通りで、来週までにベンチマークを完了します。", "O"),
    ]),
    lambda rng: build_from_parts([
        (f"## 障害調査ログ ({rng.choice(TECH_TERMS)})\n", "O"),
        (f"| コンポーネント | 状態 | 備考 |\n|---|---|---|\n", "O"),
        (f"| {rng.choice(TECH_TERMS)} | OK | レイテンシ 42ms |\n", "O"),
        (f"| {rng.choice(TECH_TERMS)} | WARN | キャッシュ再構築中 |\n", "O"),
        ("※外部公開済みのOSSライブラリのみ使用しており機密情報は含まれません。", "O"),
    ]),
    lambda rng: build_from_parts([
        (f"{rng.choice(TECH_TERMS)} と {rng.choice(TECH_TERMS)} を連携する際の設定手順。\n", "O"),
        ("1. 環境変数 `APP_ENV=production` を確認する。\n", "O"),
        ("2. `cargo build --release` を実行してバイナリを生成する。\n", "O"),
        ("3. 出力先は `./dist/app.exe` となる。", "O"),
    ]),
]

# Disjoint entity pools for train/mixed vs dev vs test
TRAIN_ORGS = [
    "株式会社アオイシステム", "北日本テクノス株式会社", "みどり総合病院", "東都銀行 新宿支店",
    "株式会社クレスト物産", "第一フロンティア工業", "さくら医療センター", "新星ロジスティクス",
    "株式会社KLabソリューションズ", "大和製薬株式会社", "中央情報サービス", "株式会社ネクサス企画",
]
TRAIN_PERS = [
    "高橋健太", "伊藤美咲", "渡辺直樹", "小林由美", "加藤誠", "吉田優子",
    "山本大輔", "中村絵里", "松本和也", "井上彩香", "木村拓海", "林真由美",
]
TRAIN_LOCS = [
    "東京都港区芝公園4-2-8", "大阪府大阪市中央区本町2-5-7", "愛知県名古屋市中村区名駅3-10-1",
    "福岡県福岡市博多区博多駅前1-15-20", "神奈川県横浜市西区みなとみらい2-2-1",
    "北海道札幌市中央区北三条西4-1", "宮城県仙台市青葉区中央1-3-1",
]
TRAIN_IDS = ["EMP-88412", "CUST-30921", "ORD-2026-441", "ACC-771029", "PRJ-9012-X"]

DEV_ORGS = ["株式会社星野製作所", "みなと信用金庫 横浜支店", "青葉メディカル", "株式会社富士データ", "東亜精密工業"]
DEV_PERS = ["斎藤隆", "清水奈々", "森田浩二", "池田千尋", "阿部俊介"]
DEV_LOCS = ["東京都品川区大崎1-11-2", "京都府京都市下京区四条通烏丸東入", "兵庫県神戸市中央区三宮町1-5-1"]
DEV_IDS = ["EMP-55109", "CUST-91822", "ORD-2026-773"]

TEST_ORGS = ["株式会社銀河ソフト", "西日本重工株式会社", "あさひ法律事務所", "株式会社マルイ物流", "日本橋クリニック", "株式会社アルファ・テック"]
TEST_PERS = ["藤原拓也", "村上さくら", "近藤健一", "坂本美穂", "遠藤亮", "青木真司"]
TEST_LOCS = ["東京都渋谷区道玄坂1-12-1", "広島県広島市中区基町9-32", "埼玉県さいたま市大宮区桜木町1-7-5", "静岡県静岡市葵区追手町9-6"]
TEST_IDS = ["EMP-10294", "CUST-66401", "ORD-2026-998", "ACC-339104"]


def generate_mixed_sample(rng: random.Random, orgs, pers, locs, ids, include_pii: bool = True) -> Dict:
    if not include_pii:
        text, spans = rng.choice(ZERO_PII_TEMPLATES)(rng)
        return {"text": text, "spans": spans, "source": "zero_pii_tech"}

    org = rng.choice(orgs)
    per = rng.choice(pers)
    loc = rng.choice(locs)
    eid = rng.choice(ids)
    tech1 = rng.choice(TECH_TERMS)
    tech2 = rng.choice(TECH_TERMS)

    pattern = rng.randint(0, 3)
    if pattern == 0:
        parts = [
            (f"```python\n# {tech1} 連携バッチ\nclient = \"", "O"),
            (org, "ORG"),
            ("\"\nowner = \"", "O"),
            (per, "PER"),
            ("\"\n```\nデプロイ先は ", "O"),
            (tech2, "O"),
            (" 上で稼働します。社員番号 ", "O"),
            (eid, "ID"),
            (" 宛てに通知してください。", "O"),
        ]
    elif pattern == 1:
        parts = [
            (f"## {tech1} 導入打ち合わせメモ\n- 取引先: ", "O"),
            (org, "ORG"),
            ("\n- 担当者: ", "O"),
            (per, "PER"),
            ("様\n- 訪問先: ", "O"),
            (loc, "LOC"),
            (f"\n- 使用技術: {tech2} / {rng.choice(TECH_TERMS)}\n", "O"),
        ]
    elif pattern == 2:
        parts = [
            ("| 項目 | 内容 |\n|---|---|\n| 顧客名 | ", "O"),
            (org, "ORG"),
            (" |\n| 窓口 | ", "O"),
            (per, "PER"),
            (f" |\n| 環境 | {tech1} + {tech2} |\n| 受注ID | ", "O"),
            (eid, "ID"),
            (" |\n", "O"),
        ]
    else:
        parts = [
            (f"えーと、明日の {tech1} の件なんですけど、", "O"),
            (org, "ORG"),
            ("の", "O"),
            (per, "PER"),
            ("さんから連絡あって、", "O"),
            (loc, "LOC"),
            ("の拠点で ", "O"),
            (eid, "ID"),
            (f" の {tech2} 設定を確認してほしいとのことです。", "O"),
        ]
    text, spans = build_from_parts(parts)
    return {"text": text, "spans": spans, "source": "mixed_pii"}


def write_jsonl(path: Path, rows: List[Dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def main():
    rng = random.Random(42)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    print("Streaming nvidia/Nemotron-PII-Japan (26,500 rows)...")
    ds = load_dataset("nvidia/Nemotron-PII-Japan", split="train", streaming=True)
    label_stats = Counter()
    nemotron_rows = []
    for i, row in enumerate(ds):
        text = row["text"]
        if not text or len(text) > 4000:
            continue
        spans = map_and_merge_nemotron_spans(text, row["spans"], label_stats)
        if not spans:
            continue
        nemotron_rows.append({"text": text, "spans": spans, "source": "nemotron"})
        if len(nemotron_rows) >= 26500:
            break

    print(f"Loaded {len(nemotron_rows)} Nemotron rows with target spans.")
    print("Top raw Nemotron labels:", label_stats.most_common(25))

    # Entity-Disjoint split: assign each doc to train/val/test_nemotron by primary entity surface hash
    train_nem, val_nem, test_nem = [], [], []
    used_entities_test: Set[str] = set()
    used_entities_val: Set[str] = set()

    for r in nemotron_rows:
        ents = {s["text"] for s in r["spans"] if len(s["text"]) >= 2}
        if len(test_nem) < 500 and not (ents & used_entities_val):
            test_nem.append(r)
            used_entities_test.update(ents)
        elif len(val_nem) < 1000 and not (ents & used_entities_test):
            val_nem.append(r)
            used_entities_val.update(ents)
        elif not (ents & used_entities_test) and not (ents & used_entities_val):
            train_nem.append(r)
        if len(train_nem) >= 25000:
            break

    # Generate hard negatives (zero PII: 4500, mixed PII: 4000) for Stage 1 training
    zero_neg_train = [generate_mixed_sample(rng, TRAIN_ORGS, TRAIN_PERS, TRAIN_LOCS, TRAIN_IDS, include_pii=False) for _ in range(4500)]
    mixed_pos_train = [generate_mixed_sample(rng, TRAIN_ORGS, TRAIN_PERS, TRAIN_LOCS, TRAIN_IDS, include_pii=True) for _ in range(4000)]

    train_all = train_nem + zero_neg_train + mixed_pos_train
    rng.shuffle(train_all)

    # Validation mixed set (200 zero-PII + 200 mixed)
    val_neg = [generate_mixed_sample(rng, DEV_ORGS, DEV_PERS, DEV_LOCS, DEV_IDS, include_pii=False) for _ in range(200)]
    val_mix = [generate_mixed_sample(rng, DEV_ORGS, DEV_PERS, DEV_LOCS, DEV_IDS, include_pii=True) for _ in range(200)]
    val_all = val_nem + val_neg + val_mix
    rng.shuffle(val_all)

    # Real-memo-style dev (50) and test (100) holdouts
    dev_holdout = [
        generate_mixed_sample(rng, DEV_ORGS, DEV_PERS, DEV_LOCS, DEV_IDS, include_pii=(i % 5 != 0))
        for i in range(50)
    ]
    test_holdout = [
        generate_mixed_sample(rng, TEST_ORGS, TEST_PERS, TEST_LOCS, TEST_IDS, include_pii=(i % 5 != 0))
        for i in range(100)
    ]
    test_hard_neg = (
        [generate_mixed_sample(rng, TEST_ORGS, TEST_PERS, TEST_LOCS, TEST_IDS, include_pii=False) for _ in range(150)]
        + [generate_mixed_sample(rng, TEST_ORGS, TEST_PERS, TEST_LOCS, TEST_IDS, include_pii=True) for _ in range(150)]
    )

    write_jsonl(OUT_DIR / "stage1_train.jsonl", train_all)
    write_jsonl(OUT_DIR / "stage1_val.jsonl", val_all)
    write_jsonl(OUT_DIR / "test_nemotron.jsonl", test_nem)
    write_jsonl(OUT_DIR / "dev_memo.jsonl", dev_holdout)
    write_jsonl(OUT_DIR / "test_memo.jsonl", test_holdout)
    write_jsonl(OUT_DIR / "test_hard_neg.jsonl", test_hard_neg)

    print(
        f"Saved datasets: train={len(train_all)}, val={len(val_all)}, "
        f"test_nem={len(test_nem)}, dev_memo={len(dev_holdout)}, "
        f"test_memo={len(test_holdout)}, test_hard_neg={len(test_hard_neg)}"
    )


if __name__ == "__main__":
    main()
