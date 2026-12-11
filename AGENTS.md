# AGENTS.md — syki-lite 開発・性能検証ルール（並行開発エージェント共通）

このリポジトリ（`syki-lite`）でコード改修・PR 作成を行うすべてのエージェントは、以下の品質・性能ゲートを遵守すること。

## 1. 絶対禁止事項（ゲート改変の禁止）
- **CI ゲートやベンチマークの閾値を緩めてパスさせてはならない**（例: `20ms` を `2000ms` に緩める等）。
- 回帰が発生した場合は、計測スクリプトを緩めるのではなく**アプリ本体の原因を特定して修正**する。
- 計測仕様を変更する必要がある場合（例: Suspended と Detached の分離）は、既存の厳しいゲートを維持したまま新指標を追加する。
- CI が赤のまま `main` へマージしない。

## 2. PR 作成前のローカル必須チェック（順番に実行）

CI（`.github/workflows/ci.yml`）は 2 つの読み取り専用ジョブに分離されており、並列実行される:
- `node-checks`（`ubuntu-latest`）: 静的契約チェック（`evals/checks/static_contract.mjs`）と JS ユニットテスト（`tools/run_js_tests.mjs`）
- `build-and-test`（`windows-latest`）: Rust テスト、リリースビルド、スモークテスト、CLI/性能プローブ（`evals/rust_and_perf_eval.ps1 -Json -SkipCargoTest`）、および各種ベンチマーク

```powershell
# 1. 静的契約 & JS ユニットテスト（CI: node-checks）
node evals/checks/static_contract.mjs
node tools/run_js_tests.mjs

# 2. Rust テスト & リリースビルド（CI: build-and-test）
cargo test --workspace
cargo build --release --workspace

# 3. 起動速度・CLI 速度・プローブ検証（全項目 pass 必須）
#    直前に cargo test --workspace を実行済みの場合は -SkipCargoTest で重複実行を省略可能（CI と同等）
powershell -NoProfile -ExecutionPolicy Bypass -File evals/rust_and_perf_eval.ps1
# 重複スキップ時:
# powershell -NoProfile -ExecutionPolicy Bypass -File evals/rust_and_perf_eval.ps1 -SkipCargoTest

# 4. ネイティブ起動・メモリベンチ（WebView2 含む）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/native_load_bench.ps1

# 5. UI 応答性・処理速度ベンチ
node tools/perf/autotune_bench.mjs --mode browser
```

CI の `build-and-test` では `evals/rust_and_perf_eval.ps1 -Json -SkipCargoTest` を実行し、`perf.hotkey_wake_ms` / `perf.detached_ram_mb` / `perf.zero_powershell_runtime` に加えて、3 つの CLI チェック（`cli.cold_start_ms` / `cli.kept_subcommands` / `cli.pruned_subcommands_rejected`）のすべてをゲートとして強制する。

## 3. 性能・省メモリバジェット（回帰させてはならない基準）
- **CLI 起動・契約**: `cli.cold_start_ms < 5 ms`、`cli.kept_subcommands` / `cli.pruned_subcommands_rejected` すべて pass（CI 強制）
- **GUI 起動**:
  - `warmAppReadyMedianMs`: `<= 650 ms`（目標 `~350 ms` 台）
  - `coldAppReadyMs`: 回帰させない（ローカル `< 1000 ms`、CI 上で悪化傾向を監視）
- **復帰速度**:
  - Suspended（トレイ常駐・WebView2 保持）からの復帰: `<= 20 ms`（CI の `syki-cli` 経由ラウンドトリップ計測は `<= 100 ms`）
  - Detached（WebView2 破棄）からの再アタッチ: `<= 900 ms`
- **省メモリ**:
  - `attached.appPwsMb <= 15 MB`、`detached.appPwsMb <= 12 MB`
  - `attached.totalPwsMb`（WebView2 含む）を不要に増やさないこと（ベースライン `~105 MB`、CI 上限 `<= 140 MB`）
  - `detached` 遷移後は WebView2 プロセスおよび作業セットが解放されること（`detached.procs <= 1`, `detached.totalPwsMb <= 15 MB`）
- **バイナリサイズ (`syki.exe`)**: `<= 8.5 MB`（現状 `8.04 MB` のため依存クレート・埋め込みアセット追加時は要注意）
- **処理速度 / 応答性**:
  - `typingP95Ms <= 45 ms`（目標 `<= 30 ms`）
  - `heartbeatMaxMs <= 50 ms`
  - `bulkInsertMs <= 120 ms`
  - `findMs <= 5 ms`
  - `onEditorInput` や `scroll` 等の高頻度イベント内に同期レイアウト計測・重い DOM 操作・同期 IPC を追加しない。

## 4. 設計・TDD・レビュー規約
- **用語と設計判断の即時固定**: 新規用語・概念の採用時は即座に `GLOSSARY.md` を更新し、不可逆・複数案比較・アーキテクチャ変更・外部契約変更を伴う場合は 3 条件 ADR（Context / Decision / Consequences）を `docs/adr/` に記録する。
- **垂直スライス Tracer-Bullet TDD**: 水平レイヤー単位のテスト後回しを禁止し、1 機能・1 変更ごとに End-to-End の薄い垂直スライスでテスト→実装→リファクタを回す。
- **コンテキスト分離型 2 軸レビュー**: 実装と同一コンテキストでの自己レビューを禁止し、Standards 準拠軸と Spec/ADR 整合軸を独立した観点（別サブエージェントまたはクリーンセッション）で監査する。
