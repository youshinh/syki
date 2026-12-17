# ADR 0003: Opt-in `aot-llm` Resident Sidecar Backend for `syki-decision-v2`

- **Status**: Proposed (Opt-in behind `SYKI_DECISION_BACKEND`)
- **Date**: 2026-12-18

## Context

`syki-decision-v2` (`Qwen3-0.6B` 16L, 24k vocab, `Q4_K_M`, 163.88 MiB, Apache 2.0) currently runs inside a managed `llama-server.exe` process via `crates/syki-win/src/llama_sidecar.rs`. We want to evaluate replacing `llama-server.exe` with `p10node/aot-llm` to remove third-party server bundling while preserving:

1. Exact `syki-decision-v2` side-effect safety gate semantics (`T=1.5`, `threshold=0.75`, `SIDE_EFFECT_SECOND_CHOICE_MIN_PROB=0.45`, 41/41 E2E parity).
2. `syki.exe` binary size budget (`<= 8.3 MB`) and `--locked` workspace builds.
3. Windows x64 MSVC compatibility despite `aot-llm`'s Unix-focused `.incbin` and `mmap` assumptions.
4. Scope exclusion of `syki-filter` (`youshinh/syki-filter`, ONNX Runtime ModernBERT encoder) and `syki-ghost` (`IQ3_XXS`, unsupported by `aot-llm` without re-quantization).

## Decision

1. Add a `DecisionBackend` selector (`LlamaServer` default, `AotSidecar` opt-in via `SYKI_DECISION_BACKEND=aot|auto`) to `crates/syki-win/src/decision.rs`, confining `syki-decision-aot.exe` and `syki-decision-v2-16l-Q4_K_M.weights` to the same trusted app-owned directories (`<exe_dir>/decision`, `<data_dir>/decision`) and reusing `LlamaSidecar` lifecycle management (Job Object, `SidecarLease`, idle reaping).
2. Implement `tools/aot-decision/` as a standalone, zero-dependency Rust crate outside the root Cargo workspace that links the static library from `aot-llm compile --lib static --sidecar` and serves `GET /health` + `POST /completion` with exact `top_logprobs` derived from `aot_logits()`.
3. Keep `LlamaServer` as the default backend until Windows AVX2 benchmarks (`warm_p50 <= 50 ms`) and full `decision_lite_scenarios_e2e` (41/41) / `eval_hard15` (15/15) parity are confirmed on target hardware.

## Consequences

- **Positive**: Zero impact on `syki.exe` size, zero new root workspace dependencies, instant rollback (`SYKI_DECISION_BACKEND=llama`), avoids ELF `.incbin` on Windows via `--sidecar`, and avoids per-call `std::fs::read` overhead by keeping the sidecar resident.
- **Negative / Trade-offs**: Building `syki-decision-aot.exe` requires Rust `>= 1.98` and `p10node/aot-llm` on Windows; `syki-ghost` remains on `llama-server.exe` until a `Q4_K_M` re-quantization is evaluated separately.
