# syki

<p align="center">
  <a href="https://github.com/youshinh/syki/releases/latest"><img src="https://img.shields.io/github/v/release/youshinh/syki?style=flat-square" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/youshinh/syki?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows-blue?style=flat-square" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/privacy-local--first-brightgreen?style=flat-square" alt="Local-First Privacy">
</p>

An instant, featherweight Markdown scratchpad. &nbsp;[日本語](README.ja.md)

<p align="center">
  <img src="img/poster_icon.gif?v=2" width="440" alt="syki">
  <img src="img/poster_spec.svg" width="440" alt="syki primitives">
</p>

<p align="center">
  <a href="https://youtu.be/EKQ3n2gvK8s">
    <img src="img/video_thumb_en.png" width="720" alt="Watch syki product film">
  </a>
</p>

---

### Core Concept

- **Membrane, not a vault.** Plain `.md`, zero lock-in.
- **Fast & light.** ~300 ms warm start, ~10 ms suspended tray wake (~1 ms Quick Capture), ~1 MB detached idle.
- **Fast core, lazy skin.** Rust core; extend via `user.css` & `plugins/`.

---

### Capabilities

| # | Capability | Scope |
| :--- | :--- | :--- |
| **01** | **Instant Capture** | Native Win32 popup, screen grab, WASAPI + Cloud/Local STT, Vision OCR |
| **02** | **Markdown Studio** | Split tabs, IME Guardian, KaTeX / Mermaid, PDF, PTY |
| **03** | **Hybrid Search** | Full-text + `mmap` SIMD semantic search |
| **04** | **Hybrid AI (Local / Cloud)** | Inline rewrite, autocomplete, Vision OCR, Gemini image gen |
| **05** | **CLI & Plugins** | `syki-cli` pipes & RPC, `user.css`, `window.syki` plugins |

---

### Quick Start

1. **Download** — Unzip `syki-*-windows-x64.zip` from [Releases](https://github.com/youshinh/syki/releases/latest) and run `syki.exe`.
2. **Load Skill** — Add `skills/syki/SKILL.md` to your AI agent.
3. **Ask & Extend** — Ask your agent how to use, configure, style, or extend `syki`.

**Verify release downloads** (SHA-256 & GitHub build provenance):

```powershell
# Compare against SHA256SUMS.txt from the same release
Get-FileHash .\syki-v<ver>-windows-x64.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt

# Optional: verify GitHub Actions build provenance
gh attestation verify .\syki-v<ver>-windows-x64.zip --repo youshinh/syki
```

---

### Local Models

Offline GGUF / ONNX · SHA-256 verified · 0 MB idle sleep.

- **[`syki-ghost`](https://huggingface.co/youshinh/syki-ghost)** — Inline autocomplete (`178 MB`, [MIT](LICENSE))
- **[`syki-decision`](https://huggingface.co/youshinh/syki-decision)** — Route classifier (`172 MB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0))
- **[`syki-filter`](https://huggingface.co/youshinh/syki-filter)** — Local PII filter (`133 MB`, [MIT](LICENSE))
- **[`syki-diagram`](https://huggingface.co/youshinh/syki-diagram)** — Local diagram conversion (`510 MB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0))
- **[`syki-lite`](https://huggingface.co/youshinh/syki-lite)** — Local assistant (`2.3 GB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0))

<p align="center">
  <img src="img/routing.svg" width="440" alt="syki routing">
  <br>
  <sub>
    <a href="https://huggingface.co/spaces/youshinh/syki-decision-demo">syki-decision — Live Demo</a> ·
    <a href="https://huggingface.co/spaces/youshinh/syki-filter-demo">syki-filter — Live Demo</a>
  </sub>
</p>

---

### License

[MIT](LICENSE)
