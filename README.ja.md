# syki

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows | macOS">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square&color=2563eb&labelColor=3f3f46&label=download" alt="最新版をダウンロード"></a>
</p>

<p align="center">
  <strong>オフライン・ローカル AI 対応の超軽量・即起動 Markdown スクラッチパッド。</strong><br>
  まずは普通に <code>.md</code> で書き、必要なときだけローカルモデルで補完・PII マスク・図解変換が使えます。 &nbsp;<a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://youtu.be/Oflt-sd5Lps">
    <img src="img/video_thumb_ja.png" width="720" alt="syki 紹介動画を見る">
  </a>
</p>

---

### できること

- **即起動:** Warm ~300 ms、復帰 ~10 ms、解放待機 ~1 MB（Windows）。
- **ローカルで文章補完:** Ghost Text の候補を `Tab` で確定。完全オフラインで動作。
- **機密メモも安心:** ローカル PII フィルタ（`syki-filter`）とオフライン GGUF/ONNX。クラウド送信は必須ではありません。
- **ロックインゼロ:** プレーンな `.md` ファイル。`user.css` と `plugins/` で自由に拡張可能。

<p align="center">
  <img src="img/ghost-inline-completion-demo.gif" width="700" alt="Ghost Text インライン補完デモ">
</p>

<p align="center">
  <img src="img/startup-speed-race.gif" width="720" alt="syki 起動時間比較アニメーション">
</p>

<p align="center">
  <img src="img/ctrl-l-ai-bar-demo.gif" width="720" alt="Ctrl+L ローカル AI バー操作デモ">
</p>

<details>
<summary>さらにデモを見る（PII マスク・コンセプト）</summary>

<p align="center">
  <img src="img/pii-masking-demo.gif" width="720" alt="syki-filter ローカル PII マスクデモ">
</p>

<p align="center">
  <img src="img/poster_icon.gif?v=3" width="680" alt="syki">
</p>

<p align="center">
  <img src="img/poster_spec.svg" width="720" alt="syki primitives">
</p>
</details>

### 他のツールとの違い

| | syki | Obsidian / Notion | 普通のメモ帳 | クラウド AI エディタ |
| :--- | :--- | :--- | :--- | :--- |
| **起動と待機** | ~300 ms / 待機 ~1 MB | 重め（保管庫前提） | 即起動 | 重め / ブラウザ |
| **ローカル AI** | 必要なときだけオフライン追加 | プラグイン次第 | なし | クラウド中心 |
| **プライバシー** | `.md` + ローカル PII フィルタ | ローカル / クラウド | ローカル | 外部送信あり |
| **向いている用途** | 思いつき・下書き・議事録・開発メモ | 長期の知識管理 | 単純なメモ | 重厚なクラウド作業 |

---

### クイックスタート

**[最新版を Releases からダウンロード](https://github.com/youshinh/syki/releases/latest)** — モデルを入れなくても即起動します。ローカル AI 機能は必要なときだけアプリ内から追加できます。

**Windows**
1. `syki-v<ver>-windows-x64.zip` をダウンロードして解凍します。
2. `syki.exe` を実行します。

**macOS (Apple Silicon)**
1. `syki-v<ver>-macos-arm64.zip` をダウンロード・解凍し、`syki.app` を `/Applications` に移動します（ソースビルド: `bash scripts/build_mac.sh`）。
2. 配布中の macOS 版は ad-hoc 署名のみで Apple の公証（notarization）が未対応です。ブラウザ経由でダウンロードした際に「“syki.app”は壊れているため開けません。ゴミ箱に入れる必要があります。」と表示された場合は、初回のみ以下を実行してください。
   ```bash
   xattr -cr /Applications/syki.app
   open /Applications/syki.app
   ```
- Windows と macOS のローカル STT の既定モデルは **Chibi ASR v2**（約29MB）です。Windows では音声設定から `speech.cpp` v0.21.0 を必要時にダウンロードします。Apple Silicon Mac では `nyosegawa/speech.cpp` **v0.21.0 以上**を手動でインストール／更新してください（任意: `brew install ffmpeg`）。Haas-ja など他のモデルも音声設定から選べます。
- Windows 固有機能（グローバルホットキーポップアップ、システムトレイ常駐、WASAPI 会議録音）は未対応。

**最初の 30 秒で試す**
1. `syki` を起動して Markdown でそのまま書き始めます。
2. （任意）設定から `syki-ghost` を追加し、`Tab` でインライン補完を試します。
3. （任意）必要に応じて `syki-filter`（PII マスク）や `syki-diagram`（図解変換）を追加します。

<details>
<summary>ダウンロードファイルの検証（SHA-256 / attestation）</summary>

**Windows**
```powershell
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```

**macOS**
```bash
shasum -a 256 -c SHA256SUMS-macos-arm64.txt
gh attestation verify syki-v<ver>-macos-arm64.zip --repo youshinh/syki
```
</details>

---

### ローカルモデル（任意）

オフライン GGUF / ONNX · SHA-256 検証 · 待機時 0 MB。

| モデル | 役割 | サイズ | ライセンス | デモ |
| :--- | :--- | :--- | :--- | :--- |
| **[`ghost`](https://huggingface.co/youshinh/syki-ghost)** | インライン補完 | 178 MB | [MIT](LICENSE) | — |
| **[`decision`](https://huggingface.co/youshinh/syki-decision)** | ルーティング判定 | 172 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-decision-demo) |
| **[`filter`](https://huggingface.co/youshinh/syki-filter)** | ローカル PII フィルタ<sup>*</sup> | 133 MB | [MIT](LICENSE) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-filter-demo) |
| **[`diagram`](https://huggingface.co/youshinh/syki-diagram)** | 図解変換 | 510 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`lite`](https://huggingface.co/youshinh/syki-lite)** | ローカルアシスタント | — | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`small`](https://huggingface.co/youshinh/syki-small)** | ローカル推論アシスタント (8B) | 4.94 GB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |

<sub><sup>*</sup> 定型のメール・電話・API キー等はルール層（正規表現）が高速処理し、`syki-filter` は人名・組織名・住所・文脈依存 ID の抽出に専念します。</sub>

<p align="center">
  <img src="img/routing-ja.svg" width="560" alt="syki ルーティング">
</p>

---

### ライセンス

[MIT](LICENSE)
