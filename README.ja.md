# syki

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows | macOS">
</p>

Windows & macOS 向けの超軽量・即起動 Markdown スクラッチパッド。 &nbsp;[English](README.md)

<p align="center">
  <img src="img/poster_icon.gif?v=3" width="500" alt="syki">
  <img src="img/poster_spec.svg" width="500" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/Oflt-sd5Lps">
    <img src="img/video_thumb_ja.png" width="836" alt="syki 紹介動画を見る">
  </a>
</p>

---

### なぜ syki か

- **ロックインゼロ:** プレーンな `.md` ファイル — 保管庫ではなく「膜」。
- **高速:** Warm ~300 ms、復帰 ~10 ms、解放待機 ~1 MB（Windows）。
- **拡張可能:** Rust コア、`user.css`、`plugins/`。

<p align="center">
  <img src="img/startup_race.gif" width="288" alt="syki 起動時間比較アニメーション">
</p>

---

### クイックスタート

[Releases](https://github.com/youshinh/syki/releases/latest) からダウンロードして起動。

<details>
<summary>Windows</summary>

`syki-v<ver>-windows-x64.zip` を解凍し、`syki.exe` を実行。

```powershell
# SHA-256 検証
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```
</details>

<details>
<summary>macOS (Apple Silicon)</summary>

`syki-v<ver>-macos-arm64.zip` を解凍し、`syki.app` を `/Applications` に移動してから起動します（ソースビルド: `bash scripts/build_mac.sh`）。

> **注意:** 配布中の macOS 版は ad-hoc 署名のみで Apple の公証（notarization）が未対応です。ブラウザ経由でダウンロードした際に「“syki.app”は壊れているため開けません。ゴミ箱に入れる必要があります。」と表示された場合は、ターミナルで以下のコマンドを初回のみ実行してから起動してください（別の場所に置いた場合はパスを読み替えてください）。
>
> ```bash
> xattr -cr /Applications/syki.app
> open /Applications/syki.app
> ```

- ローカル STT（**`Haas-ja`** / `speech.cpp` Metal）は `nyosegawa/speech.cpp` が必要（任意: `brew install ffmpeg`）。
- Windows 固有機能（グローバルホットキーポップアップ、システムトレイ常駐、WASAPI 会議録音）は未対応。

```bash
# SHA-256 検証
shasum -a 256 -c SHA256SUMS-macos-arm64.txt
gh attestation verify syki-v<ver>-macos-arm64.zip --repo youshinh/syki
```
</details>

---

### ローカルモデル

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
  <img src="img/routing-ja.svg" width="440" alt="syki ルーティング">
</p>

---

### ライセンス

[MIT](LICENSE)
