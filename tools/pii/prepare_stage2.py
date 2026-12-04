#!/usr/bin/env python3
"""
Step 3 Stage 2 Domain Adaptation Dataset Generator (SPEC_SYKI_PII.md v0.3 §4.1, §6).
Generates 1,500 syki-domain synthetic memos (bullets, voice-transcript colloquial,
Markdown tables/headings, code blocks + real PII, Japanese abbreviations/honorifics,
context-dependent IDs) and mixes with 1,500 replay samples from Stage 1 (50:50).
Also expands dev_memo / test_memo / test_hard_neg? No, keeps existing dev/test untouched for fair comparison.
"""

import json
import random
from pathlib import Path
from typing import Dict, List, Tuple

from prepare_data import TECH_TERMS, build_from_parts, load_dataset

DATA_DIR = Path("tools/pii/data")

# Richer, strictly train-only entity pools (disjoint from DEV_* and TEST_* in prepare_data.py)
S2_ORGS = [
    "株式会社さくらテクノ", "日本海運ロジスティクス", "あおば建設株式会社", "K社", "M商事",
    "東京中央クリニック", "関西電力ソリューションズ", "株式会社ネクスト・ワン", "北陸精密工業",
    "第一開発部", "法人営業二課", "情報システム室", "みらい薬局", "国立環境研究所",
    "株式会社ベータ・デザイン", "横浜ポートサービス", "九州バイオテック", "信州食品株式会社",
]
S2_PERS = [
    "鈴木一郎", "鈴木", "佐藤", "田中", "高橋健", "伊藤美穂", "渡辺", "小林",
    "加藤剛", "吉田明子", "山本", "中村", "松本", "井上", "木村", "林",
    "山口", "佐々木", "山田花子", "森", "岡田", "長谷川", "石井", "前田",
]
S2_HONORIFICS = ["様", "さん", "氏", "殿", "部長", "課長", "先生", ""]
S2_LOCS = [
    "東京都千代田区大手町1-9-2", "大阪府北区梅田3-1-3 ノースゲートビル12F",
    "愛知県豊田市トヨタ町1番地 本社工場", "神奈川県川崎市中原区小杉町1-403",
    "福岡県福岡市中央区天神2-14-8 福岡天神センタービル", "札幌市中央区大通西3-6",
    "品川区東品川4-12-8 シーフォートスクエア", "つくば市千現2-1-1 筑波研究センター",
]
S2_IDS = [
    "EMP-20491", "EMP-99102", "CUST-44810", "CUST-10293", "ORD-2026-8812",
    "ORD-99120-A", "ACC-4810293", "90128475", "ID-77412", "SUB-330192",
]


def make_syki_memo(rng: random.Random, is_negative: bool = False) -> Dict:
    tech1 = rng.choice(TECH_TERMS)
    tech2 = rng.choice(TECH_TERMS)

    if is_negative:
        kind = rng.randint(0, 3)
        if kind == 0:
            text, spans = build_from_parts([
                (f"### {tech1} デバッグメモ\n", "O"),
                (f"- エラーコード: `ERR_TIMEOUT_504` / ステータス `200 OK`\n", "O"),
                (f"- 東京都内のサーバーではなく {tech2}（Cloudflare）上で動作\n", "O"),
                (f"- バージョン: v2.4.1（ビルド番号 #1042）\n", "O"),
                ("担当者への連絡は不要、一般公開ドキュメントに追記済み。", "O"),
            ])
        elif kind == 1:
            text, spans = build_from_parts([
                (f"えー、今日の {tech1} の定例なんですけど、{tech2} のレイテンシが 45ms くらいまで落ちてます。\n", "O"),
                ("特に設定ファイルや環境変数の変更はなしで、キャッシュが効いてる感じです。", "O"),
            ])
        elif kind == 2:
            text, spans = build_from_parts([
                ("| 項目 | 値 | 備考 |\n|---|---|---|\n", "O"),
                (f"| エンジン | {tech1} | MIT License |\n", "O"),
                (f"| ポート | 8080 | ローカル専用 |\n", "O"),
                (f"| DB | {tech2} | テストデータのみ |\n", "O"),
            ])
        else:
            text, spans = build_from_parts([
                (f"```ts\nconst config = {{\n  provider: '{tech1}',\n  retries: 3,\n  region: 'ap-northeast-1'\n}};\n```\n", "O"),
                ("上記の通り、日本国内の一般リージョン設定のみ記載しています。", "O"),
            ])
        return {"text": text, "spans": spans, "source": "stage2_syki_neg"}

    org = rng.choice(S2_ORGS)
    per = rng.choice(S2_PERS)
    hon = rng.choice(S2_HONORIFICS)
    loc = rng.choice(S2_LOCS)
    eid = rng.choice(S2_IDS)

    kind = rng.randint(0, 5)
    if kind == 0:
        # Bullet memo with honorifics (honorifics MUST be outside PER span)
        parts = [
            (f"# 定例議事録 ({tech1} 導入)\n- 取引先: ", "O"),
            (org, "ORG"),
            ("\n- 先方担当: ", "O"),
            (per, "PER"),
            (f"{hon}\n- 訪問場所: ", "O"),
            (loc, "LOC"),
            (f"\n- 関連ID: 受注番号 ", "O"),
            (eid, "ID"),
            (f"\n- 技術メモ: {tech2} の設定を見直す。", "O"),
        ]
    elif kind == 1:
        # Voice-transcript colloquial
        parts = [
            (f"あの、さっき ", "O"),
            (org, "ORG"),
            (" の ", "O"),
            (per, "PER"),
            (f"{hon}から電話あって、", "O"),
            (loc, "LOC"),
            (" の拠点で ", "O"),
            (tech1, "O"),
            (" が動かないって話で。顧客ID ", "O"),
            (eid, "ID"),
            (f" のログを {tech2} で確認してほしいそうです。", "O"),
        ]
    elif kind == 2:
        # Markdown table + mixed tech
        parts = [
            (f"## 案件管理表 ({tech1})\n| 企業名 | 担当者 | 識別番号 | 拠点 |\n|---|---|---|---|\n| ", "O"),
            (org, "ORG"),
            (" | ", "O"),
            (per, "PER"),
            (f"{hon} | ", "O"),
            (eid, "ID"),
            (" | ", "O"),
            (loc, "LOC"),
            (" |\n", "O"),
        ]
    elif kind == 3:
        # Code block with PII inside comments/strings + non-PII tech outside
        parts = [
            (f"```json\n{{\n  \"client\": \"", "O"),
            (org, "ORG"),
            ("\",\n  \"contact\": \"", "O"),
            (per, "PER"),
            ("\",\n  \"account_id\": \"", "O"),
            (eid, "ID"),
            (f"\"\n}}\n```\n上記の {tech1} 連携設定を {tech2} 環境へ反映する。", "O"),
        ]
    elif kind == 4:
        # Context-dependent ID focus (employee_id / order_id / account_number)
        parts = [
            ("社内申請メモ：社員番号 ", "O"),
            (eid, "ID"),
            ("（", "O"),
            (per, "PER"),
            (f"{hon} / ", "O"),
            (org, "ORG"),
            ("）の端末セットアップ。配送先: ", "O"),
            (loc, "LOC"),
            (f"（{tech1} プリインストール済み）。", "O"),
        ]
    else:
        # Short memo with multiple entities and Layer 1 overlap context
        parts = [
            ("至急：", "O"),
            (org, "ORG"),
            (" ", "O"),
            (per, "PER"),
            (f"{hon}宛ての見積（¥1,500,000）を ", "O"),
            (loc, "LOC"),
            (" へ送付。管理番号 ", "O"),
            (eid, "ID"),
            (f"。（{tech1} 経由）", "O"),
        ]

    text, spans = build_from_parts(parts)
    return {"text": text, "spans": spans, "source": "stage2_syki_pos"}


def main():
    rng = random.Random(2026)
    stage1_train_path = DATA_DIR / "stage1_train.jsonl"
    stage1_rows = [json.loads(line) for line in stage1_train_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    # Sample 1,500 replay rows from Stage 1
    rng.shuffle(stage1_rows)
    replay_rows = stage1_rows[:1500]

    # Generate 1,500 syki-domain samples (1,100 positive + 400 hard-negative)
    syki_pos = [make_syki_memo(rng, is_negative=False) for _ in range(1100)]
    syki_neg = [make_syki_memo(rng, is_negative=True) for _ in range(400)]

    stage2_train = replay_rows + syki_pos + syki_neg
    rng.shuffle(stage2_train)

    out_path = DATA_DIR / "stage2_train.jsonl"
    with out_path.open("w", encoding="utf-8") as f:
        for r in stage2_train:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    print(f"Saved {out_path}: total={len(stage2_train)} (replay={len(replay_rows)}, syki_pos={len(syki_pos)}, syki_neg={len(syki_neg)})")


if __name__ == "__main__":
    main()
