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

---

### Local Models

Offline GGUF · SHA-256 verified · 0 MB idle sleep.

- **[`syki-ghost`](https://huggingface.co/youshinh/syki-ghost)** — Inline autocomplete (`178 MB`, [MIT](LICENSE))
- **[`syki-decision`](https://huggingface.co/youshinh/syki-decision)** — Route classifier (`58 MB`, [Gemma](https://ai.google.dev/gemma/terms))
- **[`syki-lite`](https://huggingface.co/youshinh/syki-lite)** — Local assistant (`2.3 GB`, [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0))

```mermaid
%%{init: {
  'theme': 'base',
  'themeVariables': {
    'background': '#0a0a0a',
    'primaryColor': '#141414',
    'primaryTextColor': '#e5e5e5',
    'primaryBorderColor': '#2a2a2a',
    'lineColor': '#444444',
    'secondaryColor': '#141414',
    'tertiaryColor': '#141414',
    'edgeLabelBackground': '#0a0a0a',
    'fontFamily': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    'fontSize': '12px'
  },
  'flowchart': {
    'curve': 'basis',
    'nodeSpacing': 20,
    'rankSpacing': 36
  }
}}%%

flowchart TD
    IN([Input]) --> PLAN[syki-decision / rules]

    PLAN -->|lite| LITE[syki-lite]
    PLAN -->|fast · std · think| GATE{Target}

    GATE -->|Local| LOC[Local LLM]
    GATE -->|Cloud| PII{PII}

    PII -->|high + filter| L2[L1+L2 · Cloud]
    PII -->|high| L1W[L1 · Confirm · Cloud]
    PII -->|low| L1F[L1 · Cloud]

    classDef base fill:#141414,stroke:#2e2e2e,stroke-width:1px,color:#d4d4d4
    classDef term fill:#1a1a1a,stroke:#525252,stroke-width:1px,color:#ffffff
    classDef gate fill:#0f0f0f,stroke:#3a3a3a,stroke-width:1px,color:#a3a3a3

    class IN,PLAN base
    class GATE,PII gate
    class LITE,LOC,L2,L1W,L1F term
```

---

### License

[MIT](LICENSE)

[`syki-decision`](https://huggingface.co/youshinh/syki-decision) is derived from Google's Gemma 3 (FunctionGemma 270M) and is provided under and subject to the Gemma Terms of Use (https://ai.google.dev/gemma/terms).
