# syki

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows | macOS">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square&color=2563eb&labelColor=3f3f46&label=download" alt="Download latest release"></a>
</p>

<p align="center">
  <strong>Instant, featherweight Markdown scratchpad with optional offline local AI.</strong><br>
  Write first, keep plain <code>.md</code> files, and let local models handle autocomplete, PII filtering, and diagrams. &nbsp;<a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="https://youtu.be/EKQ3n2gvK8s">
    <img src="img/video_thumb_en.png" width="720" alt="Watch syki product film">
  </a>
</p>

<p align="center">
  <img src="img/poster_icon.gif?v=3" width="680" alt="syki">
</p>

<p align="center">
  <img src="img/poster_spec.svg" width="720" alt="syki primitives">
</p>

---

### What you can do

- **Open instantly:** ~300 ms warm start, ~10 ms wake, ~1 MB detached idle (Windows).
- **Write with local autocomplete:** Accept inline Ghost Text suggestions with `Tab` — runs fully offline.
- **Keep sensitive notes private:** Local PII filtering (`syki-filter`) and offline GGUF/ONNX models — no mandatory cloud.
- **Own your files:** Plain `.md` files with zero lock-in. Extend with `user.css` and `plugins/`.

### How it compares

| | syki | Obsidian / Notion | Plain Notepad | Cloud AI Editors |
| :--- | :--- | :--- | :--- | :--- |
| **Start & idle** | ~300 ms / ~1 MB idle | Heavy vault/workspace | Instant | Heavy / browser |
| **Local AI** | Optional offline GGUF/ONNX | Via plugins | None | Cloud-first |
| **Privacy** | Plain `.md` + local PII filter | Local or cloud | Local | Prompts sent out |
| **Best for** | Quick capture, drafts, dev notes | Long-term knowledge base | Raw text only | Heavy cloud workflows |

---

### Quick Start

**[Download the latest release](https://github.com/youshinh/syki/releases/latest)** — no model download required to start. Add local AI models later inside the app only when you need them.

**Windows**
1. Download `syki-v<ver>-windows-x64.zip` and unzip it.
2. Run `syki.exe`.

**macOS (Apple Silicon)**
1. Download `syki-v<ver>-macos-arm64.zip`, unzip it, and move `syki.app` to `/Applications` (or build with `bash scripts/build_mac.sh`).
2. Prebuilt macOS releases are ad-hoc signed and not yet Apple-notarized. If macOS shows *"syki.app is damaged and can't be opened. You should move it to the Trash."*, remove the quarantine attribute once and launch:
   ```bash
   xattr -cr /Applications/syki.app
   open /Applications/syki.app
   ```
- Local STT defaults to **Chibi ASR v2** (~29 MB) on Windows and macOS. Windows downloads the `speech.cpp` v0.21.0 runtime on demand from Speech Settings; Apple Silicon Mac users must install/update `nyosegawa/speech.cpp` **v0.21.0 or later** (optional: `brew install ffmpeg`). Other models, including Haas-ja, remain selectable in Speech Settings.
- Windows-only features (global hotkey popup, Win32 tray, WASAPI meeting audio) are not included in `syki-mac`.

**Try in 30 seconds**
1. Launch `syki` and start typing a note in Markdown.
2. Optional: install `syki-ghost` from Settings and press `Tab` to accept inline completions.
3. Optional: install `syki-filter` or `syki-diagram` when you need local PII masking or diagram conversion.

<details>
<summary>Verify download checksums (SHA-256 / attestation)</summary>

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

### Local Models (Optional)

Offline GGUF / ONNX · SHA-256 verified · 0 MB idle sleep.

| Model | Role | Size | License | Demo |
| :--- | :--- | :--- | :--- | :--- |
| **[`ghost`](https://huggingface.co/youshinh/syki-ghost)** | Inline autocomplete | 178 MB | [MIT](LICENSE) | — |
| **[`decision`](https://huggingface.co/youshinh/syki-decision)** | Route classifier | 172 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-decision-demo) |
| **[`filter`](https://huggingface.co/youshinh/syki-filter)** | Local PII filter<sup>*</sup> | 133 MB | [MIT](LICENSE) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-filter-demo) |
| **[`diagram`](https://huggingface.co/youshinh/syki-diagram)** | Diagram conversion | 510 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`lite`](https://huggingface.co/youshinh/syki-lite)** | Local assistant | — | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`small`](https://huggingface.co/youshinh/syki-small)** | Local reasoning assistant (8B) | 4.94 GB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |

<sub><sup>*</sup> Deterministic patterns (emails, phone numbers, API keys) are handled by regex rule layers so `syki-filter` focuses on context-dependent names, organizations, addresses, and IDs.</sub>

<p align="center">
  <img src="img/routing.svg" width="560" alt="syki routing">
</p>

---

### License

[MIT](LICENSE)
