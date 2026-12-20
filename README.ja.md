# syki

<p align="center">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/privacy-local--first-71717a?style=flat-square&labelColor=3f3f46" alt="Local-First Privacy">
</p>

Windows & macOS (Apple Silicon) 向けの超軽量・即起動 Markdown スクラッチパッド。 &nbsp;[English](README.md)

<p align="center">
  <img src="img/poster_icon.gif?v=3" width="525" alt="syki">&nbsp;<img src="img/poster_spec.svg" width="305" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/Oflt-sd5Lps">
    <img src="img/video_thumb_ja.png" width="836" alt="syki 紹介動画を見る">
  </a>
</p>

---

### なぜ syki か

- **ロックインゼロ:** プレーンな `.md` ファイル — 閉じた保管庫ではなく軽量の「膜」。
- **圧倒的な速さ:** Windows で Warm 起動 ~300 ms、トレイ復帰 ~10 ms（Quick Capture ~1 ms）、解放待機時 ~1 MB。macOS でも WKWebView シェルで ~1.5 s 起動。
- **拡張可能:** Rust コアに `user.css` と `plugins/` で自在にカスタマイズ。

---

### 主な機能

- **即時キャプチャ** — Win32 ポップアップ、画面切り抜き、WASAPI + クラウド/ローカル STT、Vision OCR
- **Markdown スタジオ** — 分割タブ、IME Guardian、KaTeX / Mermaid、PDF エクスポート、内蔵 PTY（Windows ConPTY / macOS POSIX PTY）
- **ハイブリッド検索** — 全文検索 + `mmap` SIMD 意味検索
- **ハイブリッド AI** — ローカル/クラウド インライン書き換え、補完、Vision OCR、Gemini 画像生成
- **macOS 対応 (`syki-mac`)** — WKWebView シェル、POSIX PTY、Finder 連携、エディタ内マイク入力 + ローカル STT（**`Haas-ja`** / `speech.cpp` Metal）
- **CLI & 拡張性** — `syki-cli` パイプ & RPC、`user.css`、`window.syki` JS プラグイン

---

### クイックスタート

1. **Windows:** Releases から `syki-v<ver>-windows-x64.zip` をダウンロードして解凍し、`syki.exe` を実行。
2. **macOS (Apple Silicon):** Releases から `syki-v<ver>-macos-arm64.zip` をダウンロードして解凍し、`syki.app` を起動（ソースからのビルドは `bash scripts/build_mac.sh`）。
   - リリース版は Apple の公証（Notarization）なしのアドホック署名のため、「壊れているため開けません」と表示された場合は初回のみ `xattr -cr /Applications/syki.app` を実行してください（配置場所に合わせてパスを変更）。
   - ローカル音声認識（`Haas-ja`）を使う場合は `nyosegawa/speech.cpp` をインストールし、WebM/M4A 変換用に `brew install ffmpeg` を入れてください。
   - Quick Capture グローバルホットキーポップアップ、システムトレイ常駐、WASAPI 会議録音などの Windows 固有機能は macOS 版では未対応です。
3. **AI 連携:** `skills/syki/SKILL.md` を AI エージェントに追加し、自然言語で `syki` の設定・スタイル・拡張を指示。

<details>
<summary>リリースの検証（SHA-256 & Attestation）</summary>

```powershell
# Windows: 同じリリースの SHA256SUMS.txt とハッシュを照合
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt

# 任意: GitHub Actions のビルドプロベナンスを検証
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```

```bash
# macOS (Apple Silicon)
shasum -a 256 syki-v<ver>-macos-arm64.zip
grep macos-arm64 SHA256SUMS.txt
```
</details>

---

### ローカルモデル

オフライン GGUF / ONNX · SHA-256 検証 · 待機時 0 MB。

| モデル | 役割 | サイズ | ライセンス | デモ |
| :--- | :--- | :--- | :--- | :--- |
| **[`ghost`](https://huggingface.co/youshinh/syki-ghost)** | インライン補完 | 178 MB | [MIT](LICENSE) | — |
| **[`decision`](https://huggingface.co/youshinh/syki-decision)** | ルーティング判定 | 172 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-decision-demo) |
| **[`filter`](https://huggingface.co/youshinh/syki-filter)** | ローカル PII フィルタ | 133 MB | [MIT](LICENSE) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-filter-demo) |
| **[`diagram`](https://huggingface.co/youshinh/syki-diagram)** | 図解変換 | 510 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`lite`](https://huggingface.co/youshinh/syki-lite)** | ローカルアシスタント | 2.3 GB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |

<p align="center">
  <img src="img/routing-ja.svg" width="440" alt="syki ルーティング">
</p>

---

### ライセンス

[MIT](LICENSE)
