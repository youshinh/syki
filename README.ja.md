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

**リリースの検証**（SHA-256 ＆ GitHub ビルドプロベナンス）:

```powershell
# 同じリリースの SHA256SUMS.txt とハッシュを照合
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt

# 任意: GitHub Actions のビルドプロベナンスを検証
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```

---

### ローカルモデル

オフライン GGUF / ONNX · SHA-256 検証 · 待機時 0 MB。

- **[`syki-ghost`](https://huggingface.co/youshinh/syki-ghost)** — インライン補完（`178 MB`, [MIT](LICENSE)）
- **[`syki-decision`](https://huggingface.co/youshinh/syki-decision)** — ルーティング判定（`172 MB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)）
- **[`syki-filter`](https://huggingface.co/youshinh/syki-filter)** — ローカル PII フィルタ（`133 MB`, [MIT](LICENSE)）
- **[`syki-diagram`](https://huggingface.co/youshinh/syki-diagram)** — ローカル図解変換（`510 MB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)）
- **[`syki-lite`](https://huggingface.co/youshinh/syki-lite)** — ローカル実行（`2.3 GB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)）

<p align="center">
  <img src="img/routing-ja.svg" width="440" alt="syki ルーティング">
  <br>
  <sub>
    <a href="https://huggingface.co/spaces/youshinh/syki-decision-demo">syki-decision — Live Demo</a> ·
    <a href="https://huggingface.co/spaces/youshinh/syki-filter-demo">syki-filter — Live Demo</a>
  </sub>
</p>

---

### ライセンス

[MIT](LICENSE)
