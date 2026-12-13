# syki

<p align="center">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/privacy-local--first-71717a?style=flat-square&labelColor=3f3f46" alt="Local-First Privacy">
</p>

Windows 向けの超軽量・即起動 Markdown スクラッチパッド。 &nbsp;[English](README.md)

<p align="center">
  <img src="img/poster_icon.svg" width="440" alt="syki">
  <img src="img/poster_spec.svg" width="440" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/Oflt-sd5Lps">
    <img src="img/video_thumb_ja.png" width="720" alt="syki 紹介動画を見る">
  </a>
</p>

---

### なぜ syki か

- **ロックインゼロ:** プレーンな `.md` ファイル — 閉じた保管庫ではなく軽量の「膜」。
- **圧倒的な速さ:** Warm 起動 ~300 ms、トレイ復帰 ~10 ms（Quick Capture ~1 ms）、解放待機時 ~1 MB。
- **拡張可能:** Rust コアに `user.css` と `plugins/` で自在にカスタマイズ。

---

### 主な機能

- **即時キャプチャ** — Win32 ポップアップ、画面切り抜き、WASAPI + クラウド/ローカル STT、Vision OCR
- **Markdown スタジオ** — 分割タブ、IME Guardian、KaTeX / Mermaid、PDF エクスポート、内蔵 PTY
- **ハイブリッド検索** — 全文検索 + `mmap` SIMD 意味検索
- **ハイブリッド AI** — ローカル/クラウド インライン書き換え、補完、Vision OCR、Gemini 画像生成
- **CLI & 拡張性** — `syki-cli` パイプ & RPC、`user.css`、`window.syki` JS プラグイン

---

### クイックスタート

1. **起動:** [Releases](https://github.com/youshinh/syki/releases/latest) から `syki-*-windows-x64.zip` をダウンロードして解凍し、`syki.exe` を実行。
2. **AI 連携:** `skills/syki/SKILL.md` を AI エージェントに追加し、自然言語で `syki` の設定・スタイル・拡張を指示。

<details>
<summary>リリースの検証（SHA-256 & Attestation）</summary>

```powershell
# 同じリリースの SHA256SUMS.txt とハッシュを照合
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt

# 任意: GitHub Actions のビルドプロベナンスを検証
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```
</details>

---

### ローカルモデル

オフライン GGUF / ONNX · SHA-256 検証 · 待機時 0 MB。

| モデル | 役割 | サイズ | ライセンス | デモ |
| :--- | :--- | :--- | :--- | :--- |
| **[`syki-ghost`](https://huggingface.co/youshinh/syki-ghost)** | インライン補完 | 178 MB | [MIT](LICENSE) | — |
| **[`syki-decision`](https://huggingface.co/youshinh/syki-decision)** | ルーティング判定 | 172 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-decision-demo) |
| **[`syki-filter`](https://huggingface.co/youshinh/syki-filter)** | ローカル PII フィルタ | 133 MB | [MIT](LICENSE) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-filter-demo) |
| **[`syki-diagram`](https://huggingface.co/youshinh/syki-diagram)** | 図解変換 | 510 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`syki-lite`](https://huggingface.co/youshinh/syki-lite)** | ローカルアシスタント | 2.3 GB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |

<p align="center">
  <img src="img/routing-ja.svg" width="440" alt="syki ルーティング">
</p>

---

### ライセンス

[MIT](LICENSE)
