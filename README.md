# syki

<p align="center">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square&color=71717a&labelColor=3f3f46" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows-71717a?style=flat-square&labelColor=3f3f46" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/privacy-local--first-71717a?style=flat-square&labelColor=3f3f46" alt="Local-First Privacy">
</p>

An instant, featherweight Markdown scratchpad for Windows. &nbsp;[日本語](README.ja.md)

<p align="center">
  <img src="img/poster_icon.svg" width="440" alt="syki">
  <img src="img/poster_spec.svg" width="440" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/EKQ3n2gvK8s">
    <img src="img/video_thumb_en.png" width="720" alt="Watch syki product film">
  </a>
</p>

---

### Why syki?

- **Zero lock-in:** Plain `.md` files — a lightweight membrane, not a closed vault.
- **Extreme speed:** ~300 ms warm start, ~10 ms tray wake (~1 ms Quick Capture), ~1 MB detached idle.
- **Hackable:** Rust core with customizable `user.css` and `plugins/`.

---

### Features

- **Instant Capture** — Win32 popup, screen grab, WASAPI + Cloud/Local STT, Vision OCR
- **Markdown Studio** — Split tabs, IME Guardian, KaTeX / Mermaid, PDF export, PTY
- **Hybrid Search** — Full-text + `mmap` SIMD semantic search
- **Hybrid AI** — Local/Cloud inline rewrite, autocomplete, Vision OCR, Gemini image gen
- **CLI & Extensibility** — `syki-cli` pipes & RPC, `user.css`, `window.syki` JS plugins

---

### Quick Start

1. **Run:** Download and unzip `syki-*-windows-x64.zip` from [Releases](https://github.com/youshinh/syki/releases/latest), then launch `syki.exe`.
2. **Connect AI:** Add `skills/syki/SKILL.md` to your AI agent to configure, style, or extend `syki` via natural language.

<details>
<summary>Verify release downloads (SHA-256 & Attestation)</summary>

```powershell
# Compare against SHA256SUMS.txt from the same release
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt

# Optional: verify GitHub Actions build provenance
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```
</details>

---

### Local Models

Offline GGUF / ONNX · SHA-256 verified · 0 MB idle sleep.

| Model | Role | Size | License | Demo |
| :--- | :--- | :--- | :--- | :--- |
| **[`syki-ghost`](https://huggingface.co/youshinh/syki-ghost)** | Inline autocomplete | 178 MB | [MIT](LICENSE) | — |
| **[`syki-decision`](https://huggingface.co/youshinh/syki-decision)** | Route classifier | 172 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-decision-demo) |
| **[`syki-filter`](https://huggingface.co/youshinh/syki-filter)** | Local PII filter | 133 MB | [MIT](LICENSE) | [Live Demo](https://huggingface.co/spaces/youshinh/syki-filter-demo) |
| **[`syki-diagram`](https://huggingface.co/youshinh/syki-diagram)** | Diagram conversion | 510 MB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |
| **[`syki-lite`](https://huggingface.co/youshinh/syki-lite)** | Local assistant | 2.3 GB | [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0) | — |

<p align="center">
  <img src="img/routing.svg" width="440" alt="syki routing">
</p>

---

### License

[MIT](LICENSE)
