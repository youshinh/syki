# syki

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows | macOS">
</p>

Instant, featherweight Markdown scratchpad for Windows & macOS. &nbsp;[日本語](README.ja.md)

<p align="center">
  <img src="img/poster_icon.gif?v=3" width="500" alt="syki">
  <img src="img/poster_spec.svg" width="500" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/EKQ3n2gvK8s">
    <img src="img/video_thumb_en.png" width="836" alt="Watch syki product film">
  </a>
</p>

---

### Why syki?

- **Zero lock-in:** Plain `.md` files — a membrane, not a vault.
- **Fast:** ~300 ms warm start, ~10 ms wake, ~1 MB detached idle (Windows).
- **Hackable:** Rust core, `user.css`, and `plugins/`.

<p align="center">
  <img src="img/startup_race.gif" width="288" alt="syki startup time comparison animation">
</p>

---

### Quick Start

Download from [Releases](https://github.com/youshinh/syki/releases/latest) and launch.

<details>
<summary>Windows</summary>

Download `syki-v<ver>-windows-x64.zip`, unzip, and run `syki.exe`.

```powershell
# Verify SHA-256
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```
</details>

<details>
<summary>macOS (Apple Silicon)</summary>

Download `syki-v<ver>-macos-arm64.zip`, unzip it, move `syki.app` to `/Applications`, and launch (or build with `bash scripts/build_mac.sh`).

> **Note:** Prebuilt macOS releases are ad-hoc signed and not yet Apple-notarized. If macOS shows *"syki.app is damaged and can't be opened. You should move it to the Trash."* after downloading via a browser, remove the quarantine attribute once and launch:
>
> ```bash
> xattr -cr /Applications/syki.app
> open /Applications/syki.app
> ```

- Local STT (**`Haas-ja`** via `speech.cpp` Metal) requires `nyosegawa/speech.cpp` (optional: `brew install ffmpeg`).
- Windows-only features (global hotkey popup, Win32 tray, WASAPI meeting audio) are not included in `syki-mac`.

```bash
# Verify SHA-256
shasum -a 256 -c SHA256SUMS-macos-arm64.txt
gh attestation verify syki-v<ver>-macos-arm64.zip --repo youshinh/syki
```
</details>

---

### Local Models

Offline GGUF / ONNX · 0 MB idle sleep.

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
  <img src="img/routing.svg" width="440" alt="syki routing">
</p>

---

### License

[MIT](LICENSE)
