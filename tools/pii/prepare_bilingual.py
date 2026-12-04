#!/usr/bin/env python3
"""
Build Bilingual (JA + EN) Training and Evaluation Datasets for syki-filter.
- Streams nvidia/Nemotron-PII (English, CC BY 4.0) using the same 4-label mapper.
- Generates English syki-domain memos (email, bullets, Markdown tables, code+PII, zero-PII tech).
- Mixes Japanese replay (6,000 rows from stage1/stage2) + English (6,000 rows) -> bilingual_train.jsonl.
- Saves Entity-Disjoint dev_en.jsonl (50) and test_en.jsonl (100).
"""

import ast
import json
import random
from collections import Counter
from pathlib import Path
from typing import Dict, List, Set

from datasets import load_dataset
from prepare_data import TECH_TERMS, build_from_parts, map_and_merge_nemotron_spans, write_jsonl

DATA_DIR = Path("tools/pii/data")

EN_TRAIN_ORGS = [
    "Horizon Systems Inc.", "BlueRidge Biotech", "Summit Financial Group", "Vertex Robotics",
    "Cascade Cloud Corp", "Redwood Logistics LLC", "Pacific Medical Center", "Silverline Partners",
    "Ironclad Security", "Crestview Manufacturing", "Oakridge Solutions", "Vanguard Labs",
]
EN_TRAIN_PERS = [
    "James Wilson", "Olivia Martinez", "Liam Anderson", "Emma Thompson", "Noah Davis",
    "Sophia Garcia", "Lucas White", "Ava Harris", "Ethan Clark", "Mia Lewis", "Mason Walker", "Isabella Hall",
]
EN_TRAIN_LOCS = [
    "350 Fifth Avenue, New York, NY", "400 Broad Street, Seattle, WA",
    "101 California Street, San Francisco, CA", "200 Clarendon Street, Boston, MA",
    "10 Downing Street, London", "500 Congress Avenue, Austin, TX",
]
EN_TRAIN_IDS = ["EMP-31042", "CUST-88219", "ORD-2026-310", "ACC-551902", "SUB-44102"]

EN_DEV_ORGS = ["Cobalt Dynamics", "Maple Leaf Logistics", "Harborview Clinic", "Beacon Data Corp"]
EN_DEV_PERS = ["Daniel Kim", "Hannah Brooks", "Benjamin Foster", "Chloe Bennett"]
EN_DEV_LOCS = ["700 Market Street, Philadelphia, PA", "88 King Street, Toronto", "1200 Peachtree St, Atlanta, GA"]
EN_DEV_IDS = ["EMP-77103", "CUST-20491", "ORD-2026-618"]

EN_TEST_ORGS = [
    "Acme Corporation", "Cyberdyne Systems", "Globex Holdings", "Wayne Enterprises",
    "Stark Industries", "Northstar Logistics", "BlueSky Analytics", "Umbrella BioTech",
]
EN_TEST_PERS = [
    "John Smith", "Sarah Connor", "Michael Jordan", "Alice Cooper",
    "Tony Stark", "Emily Watson", "David Miller", "Robert Brown",
]
EN_TEST_LOCS = [
    "742 Evergreen Terrace, Springfield", "1600 Amphitheatre Parkway, Mountain View",
    "221B Baker Street, London", "10880 Malibu Point, Malibu",
]
EN_TEST_IDS = ["ORD-2026-551", "EMP-90421", "ACC-884120", "CUST-77123"]


def make_en_sample(rng: random.Random, orgs, pers, locs, ids, include_pii: bool = True) -> Dict:
    t1, t2 = rng.choice(TECH_TERMS), rng.choice(TECH_TERMS)
    if not include_pii:
        kind = rng.randint(0, 3)
        if kind == 0:
            text, spans = build_from_parts([
                (f"Deploying {t1} and {t2} on Windows 11 with 8 CPU threads (p50 = 55ms).\n", "O"),
                ("All dependencies use MIT License or Apache 2.0.", "O"),
            ])
        elif kind == 1:
            text, spans = build_from_parts([
                (f"## {t1} Migration Checklist\n- Upgrade {t2} to v2.4.1\n", "O"),
                ("- Check `ERR_TIMEOUT_504` in local logs\n- No customer data included.", "O"),
            ])
        elif kind == 2:
            text, spans = build_from_parts([
                (f"```rust\n// {t1} worker config\nlet port = 8080;\nlet engine = \"{t2}\";\n```\n", "O"),
                ("Run `cargo test --workspace` before release.", "O"),
            ])
        else:
            text, spans = build_from_parts([
                (f"| Component | Stack | Status |\n|---|---|---|\n| Core | {t1} | OK |\n| DB | {t2} | Ready |\n", "O"),
            ])
        return {"text": text, "spans": spans, "source": "en_zero_pii_tech"}

    org = rng.choice(orgs)
    per = rng.choice(pers)
    loc = rng.choice(locs)
    eid = rng.choice(ids)
    kind = rng.randint(0, 4)
    if kind == 0:
        parts = [
            ("Hi ", "O"), (per, "PER"), (", please send the contract to ", "O"),
            (org, "ORG"), (" at ", "O"), (loc, "LOC"), (f" (ref: {t1}).", "O"),
        ]
    elif kind == 1:
        parts = [
            (f"Meeting with ", "O"), (per, "PER"), (" from ", "O"), (org, "ORG"),
            (" regarding order ", "O"), (eid, "ID"), (f" on {t1} / {t2} backend.", "O"),
        ]
    elif kind == 2:
        parts = [
            ("Client: ", "O"), (org, "ORG"), ("\nContact: ", "O"), (per, "PER"),
            ("\nAddress: ", "O"), (loc, "LOC"), ("\nEmployee ID: ", "O"), (eid, "ID"),
        ]
    elif kind == 3:
        parts = [
            (f"```json\n{{\n  \"owner\": \"", "O"), (per, "PER"),
            ("\",\n  \"company\": \"", "O"), (org, "ORG"),
            ("\",\n  \"account_id\": \"", "O"), (eid, "ID"),
            (f"\"\n}}\n```\nDeploy via {t1} and {t2}.", "O"),
        ]
    else:
        parts = [
            ("Invoice for ", "O"), (org, "ORG"), (" (Customer ", "O"), (eid, "ID"),
            (") handled by ", "O"), (per, "PER"), (" at ", "O"), (loc, "LOC"), (".", "O"),
        ]
    text, spans = build_from_parts(parts)
    return {"text": text, "spans": spans, "source": "en_mixed_pii"}


def main():
    rng = random.Random(2027)
    print("Streaming nvidia/Nemotron-PII (English, 6,000 rows)...")
    ds = load_dataset("nvidia/Nemotron-PII", split="train", streaming=True)
    stats = Counter()
    en_nem = []
    for row in ds:
        text = row.get("text", "")
        if not text or len(text) > 3500:
            continue
        raw_spans = row.get("spans", [])
        if isinstance(raw_spans, str):
            try:
                raw_spans = json.loads(raw_spans)
            except Exception:
                raw_spans = ast.literal_eval(raw_spans)
        spans = map_and_merge_nemotron_spans(text, raw_spans, stats)
        if not spans:
            continue
        en_nem.append({"text": text, "spans": spans, "source": "en_nemotron"})
        if len(en_nem) >= 6000:
            break

    print(f"Loaded {len(en_nem)} English Nemotron rows.")

    # Entity-Disjoint split for English Nemotron
    en_nem_train, en_nem_test = [], []
    test_ents: Set[str] = set()
    for r in en_nem:
        ents = {s["text"] for s in r["spans"] if len(s["text"]) >= 2}
        if len(en_nem_test) < 300:
            en_nem_test.append(r)
            test_ents.update(ents)
        elif not (ents & test_ents):
            en_nem_train.append(r)
        if len(en_nem_train) >= 4000:
            break

    # English synthetic + hard negatives (train: 1,200 pos + 800 zero-PII tech)
    en_syn_pos = [make_en_sample(rng, EN_TRAIN_ORGS, EN_TRAIN_PERS, EN_TRAIN_LOCS, EN_TRAIN_IDS, True) for _ in range(1200)]
    en_syn_neg = [make_en_sample(rng, EN_TRAIN_ORGS, EN_TRAIN_PERS, EN_TRAIN_LOCS, EN_TRAIN_IDS, False) for _ in range(800)]

    # Japanese replay (all 3,000 from stage2_train + 3,000 from stage1_train)
    s2_rows = [json.loads(l) for l in (DATA_DIR / "stage2_train.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    s1_rows = [json.loads(l) for l in (DATA_DIR / "stage1_train.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    rng.shuffle(s1_rows)
    ja_replay = s2_rows + s1_rows[:3000]

    bilingual_train = ja_replay + en_nem_train + en_syn_pos + en_syn_neg
    rng.shuffle(bilingual_train)

    dev_en = [
        make_en_sample(rng, EN_DEV_ORGS, EN_DEV_PERS, EN_DEV_LOCS, EN_DEV_IDS, include_pii=(i % 4 != 0))
        for i in range(50)
    ]
    test_en = [
        make_en_sample(rng, EN_TEST_ORGS, EN_TEST_PERS, EN_TEST_LOCS, EN_TEST_IDS, include_pii=(i % 4 != 0))
        for i in range(100)
    ]

    write_jsonl(DATA_DIR / "bilingual_train.jsonl", bilingual_train)
    write_jsonl(DATA_DIR / "dev_en.jsonl", dev_en)
    write_jsonl(DATA_DIR / "test_en.jsonl", test_en)
    write_jsonl(DATA_DIR / "test_en_nemotron.jsonl", en_nem_test)

    print(
        f"Saved bilingual_train={len(bilingual_train)} (JA={len(ja_replay)}, EN={len(en_nem_train)+len(en_syn_pos)+len(en_syn_neg)}), "
        f"dev_en={len(dev_en)}, test_en={len(test_en)}, test_en_nemotron={len(en_nem_test)}"
    )


if __name__ == "__main__":
    main()
