# `syki-decision-aot` (`aot-llm` Sidecar for `syki-decision-v2`)

Dedicated `aot-llm` (`--lib static --sidecar`) loopback sidecar for `syki-decision-v2` (`Qwen3-0.6B` 16L / 24k vocab / `Q4_K_M`, Apache 2.0).

## Why `--lib static --sidecar` instead of CLI `--choices`?

1. **Exact side-effect safety gate parity**: `crates/syki-win/src/decision.rs` requires per-choice `top_logprobs` (`n_probs: 16`) for temperature-scaled calibration (`T=1.5`, `threshold=0.75`). The `aot-llm` C API (`aot_eval` + `aot_logits`) exposes raw logits directly so `syki-decision-aot.exe` returns `llama.cpp`-compatible `completion_probabilities`.
2. **Windows compatibility**: `--sidecar` avoids ELF-only `.incbin` directives in `aot-codegen`, and keeping the sidecar resident in memory avoids repeated full-file `std::fs::read` copies in `aot-kernels`'s non-Unix fallback.
3. **Zero `syki.exe` bloat**: This crate is intentionally outside the root Cargo workspace so `syki.exe` stays under its 8.3 MB budget and `cargo build --locked --workspace` requires no new crates.

## Build & Verify (Windows x64, Rust >= 1.98)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/aot-decision/build_windows_sidecar.ps1 `
  -ModelGguf "$env:APPDATA\syki\decision\syki-decision-v2-16l-Q4_K_M.gguf" `
  -InstallToAppData `
  -RunE2e
```

## Runtime Toggle & Rollback

- Default (`SYKI_DECISION_BACKEND` unset or `llama`): uses existing `llama-server.exe`.
- Opt-in (`SYKI_DECISION_BACKEND=aot`): launches `syki-decision-aot.exe` + `syki-decision-v2-16l-Q4_K_M.weights` from trusted app-owned directories (`<exe_dir>/decision`, `<data_dir>/decision`).
- Auto (`SYKI_DECISION_BACKEND=auto`): uses `aot` when both files exist in trusted directories, otherwise falls back to `llama-server.exe`.
