# syki

<p align="center">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows-blue?style=flat-square" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/privacy-local--first-brightgreen?style=flat-square" alt="Local-First Privacy">
</p>

超軽量・即起動 Markdown スクラッチパッド。 &nbsp;[English](README.md)

<p align="center">
  <img src="img/poster_icon.gif?v=2" width="440" alt="syki">
  <img src="img/poster_spec.svg" width="440" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/Oflt-sd5Lps">
    <img src="img/video_thumb_ja.png" width="720" alt="syki 紹介動画を見る">
  </a>
</p>

---

### コアコンセプト

- **保管庫ではなく「膜」。** プレーン `.md`、ロックインゼロ。
- **即起動・省メモリ。** Warm 起動 ~300 ms、休止トレイ復帰 ~10 ms（Quick Capture ~1 ms）、解放待機時 ~1 MB。
- **高速な核、遅延ロードの皮。** Rust コア、`user.css` ＆ `plugins/` で拡張。

---

### 主な機能

| # | 機能 | 内容 |
| :--- | :--- | :--- |
| **01** | **即時キャプチャ** | ネイティブ Win32 ポップアップ、画面切り抜き、WASAPI ＋ クラウド/ローカル STT、Vision OCR |
| **02** | **Markdown スタジオ** | 分割タブ、IME Guardian、KaTeX / Mermaid、PDF、内蔵 PTY |
| **03** | **ハイブリッド検索** | 全文検索 ＋ `mmap` SIMD 意味検索 |
| **04** | **ハイブリッド AI（ローカル / クラウド）** | インライン書き換え、補完、Vision OCR、Gemini 画像生成 |
| **05** | **CLI ＆ プラグイン** | `syki-cli` パイプ ＆ RPC、`user.css`、`window.syki` プラグイン |

---

### クイックスタート

1. **ダウンロード** — [Releases](https://github.com/youshinh/syki/releases/latest) の `syki-*-windows-x64.zip` を解凍し `syki.exe` を起動。
2. **スキル登録** — 同梱 `skills/syki/SKILL.md` を AI エージェントへ追加。
3. **聞く＆拡張** — 使い方・設定・カスタマイズはすべてエージェントに指示。

---

### ローカルモデル

オフライン GGUF · SHA-256 検証 · 待機時 0 MB。

- **[`syki-ghost`](https://huggingface.co/youshinh/syki-ghost)** — インライン補完（`178 MB`, [MIT](LICENSE)）
- **[`syki-decision`](https://huggingface.co/youshinh/syki-decision)** — ルーティング判定（`58 MB`, [Gemma](https://ai.google.dev/gemma/terms)）
- **[`syki-lite`](https://huggingface.co/youshinh/syki-lite)** — ローカル実行（`2.3 GB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)）

```mermaid
%%{init: {
  'theme': 'base',
  'themeVariables': {
    'background': '#0a0a0a',
    'primaryColor': '#141414',
    'primaryTextColor': '#e5e5e5',
    'primaryBorderColor': '#2a2a2a',
    'lineColor': '#444444',
    'secondaryColor': '#141414',
    'tertiaryColor': '#141414',
    'edgeLabelBackground': '#0a0a0a',
    'fontFamily': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    'fontSize': '12px'
  },
  'flowchart': {
    'curve': 'basis',
    'nodeSpacing': 20,
    'rankSpacing': 36
  }
}}%%

flowchart TD
    IN([入力]) --> PLAN[syki-decision / ルール]

    PLAN -->|lite| LITE[syki-lite]
    PLAN -->|fast · std · think| GATE{送信先}

    GATE -->|Local| LOC[ローカル LLM]
    GATE -->|Cloud| PII{PII}

    PII -->|high + filter| L2[L1+L2 · Cloud]
    PII -->|high| L1W[L1 · 確認 · Cloud]
    PII -->|low| L1F[L1 · Cloud]

    classDef base fill:#141414,stroke:#2e2e2e,stroke-width:1px,color:#d4d4d4
    classDef term fill:#1a1a1a,stroke:#525252,stroke-width:1px,color:#ffffff
    classDef gate fill:#0f0f0f,stroke:#3a3a3a,stroke-width:1px,color:#a3a3a3

    class IN,PLAN base
    class GATE,PII gate
    class LITE,LOC,L2,L1W,L1F term
```

---

### ライセンス

[MIT](LICENSE)

[`syki-decision`](https://huggingface.co/youshinh/syki-decision) is derived from Google's Gemma 3 (FunctionGemma 270M) and is provided under and subject to the Gemma Terms of Use (https://ai.google.dev/gemma/terms).
