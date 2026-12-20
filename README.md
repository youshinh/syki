# syki

<p align="center">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/privacy-local--first-71717a?style=flat-square&labelColor=3f3f46" alt="Local-First Privacy">
</p>

An instant, featherweight Markdown scratchpad for Windows & macOS (Apple Silicon). &nbsp;[日本語](README.ja.md)

<p align="center">
  <img src="img/poster_icon.gif?v=3" width="525" alt="syki">&nbsp;<img src="img/poster_spec.svg" width="305" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/EKQ3n2gvK8s">
    <img src="img/video_thumb_en.png" width="836" alt="Watch syki product film">
  </a>
</p>

---

### Why syki?

- **Zero lock-in:** Plain `.md` files — a membrane, not a vault.
- **Extreme speed:** ~300 ms warm start, ~10 ms tray wake (~1 ms QuickCap), ~1 MB detached idle on Windows; ~1.5 s cold WKWebView shell launch on macOS.
- **Hackable:** Rust core with customizable `user.css` and `plugins/`.

---

### Quick Start

1. **Windows:** Download `syki-v<ver>-windows-x64.zip` from Releases, then launch `syki.exe`.
2. **macOS (Apple Silicon):** Download `syki-v<ver>-macos-arm64.zip` from Releases, unzip `syki.app`, and launch it (build from source with `bash scripts/build_mac.sh`).
   - Because releases are ad-hoc signed (not Apple notarized), if macOS reports that `syki.app` is "damaged and can't be opened", remove the quarantine attribute once: `xattr -cr /Applications/syki.app` (adjust the path if stored elsewhere).
   - Built-in editor mic input and local STT (**`Haas-ja`** via `speech.cpp` Metal) are supported. For local transcription, install `nyosegawa/speech.cpp` and optionally `brew install ffmpeg`.
   - Windows-only features (global hotkey Quick Capture popup, Win32 tray, WASAPI meeting audio) are not included yet in the macOS shell (`syki-mac`).
3. **Connect AI:** Add `skills/syki/SKILL.md` to your Agent to configure or extend `syki` via natural language.

<details>
<summary>Verify release downloads (SHA-256 & Attestation)</summary>

```powershell
# Windows: compare against SHA256SUMS.txt from the same release
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt

# Optional: verify GitHub Actions build provenance
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```

```bash
# macOS (Apple Silicon)
shasum -a 256 syki-v<ver>-macos-arm64.zip
grep macos-arm64 SHA256SUMS.txt
```
</details>

---

### Local Models

Offline GGUF / ONNX · 0 MB idle sleep.

| Model | Role | Size | License | Demo |
| :--- | :--- | :--- | :--- | :--- |
| **[`ghost`](https://huggingface.co/youshinh/syki-ghost)** | Inline autocomplete | 178 MB | [MIT](LICENSE) | — |
| **[`decision`](https://huggingface.co/youshinh/syki-decision)** | Route classifier | 172 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-decision-demo) |
| **[`filter`](https://huggingface.co/youshinh/syki-filter)** | Local PII filter | 133 MB | [MIT](LICENSE) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-filter-demo) |
| **[`diagram`](https://huggingface.co/youshinh/syki-diagram)** | Diagram conversion | 510 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`lite`](https://huggingface.co/youshinh/syki-lite)** | Local assistant | 2.3 GB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |

<p align="center">
  <img src="img/routing.svg" width="440" alt="syki routing">
</p>

---

### License

[MIT](LICENSE)
