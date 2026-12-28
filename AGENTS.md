# AGENTS.md — syki-lite 開発・性能検証ルール（並行開発エージェント共通）

このリポジトリ（`syki-lite`）でコード改修・PR 作成を行うすべてのエージェントは、以下の品質・性能ゲートを遵守すること。

## 1. 絶対禁止事項（ゲート改変の禁止）
- **CI ゲートやベンチマークの閾値を緩めてパスさせてはならない**（例: `20ms` を `2000ms` に緩める等）。
- 回帰が発生した場合は、計測スクリプトを緩めるのではなく**アプリ本体の原因を特定して修正**する。
- 計測仕様を変更する必要がある場合（例: Suspended と Detached の分離）は、既存の厳しいゲートを維持したまま新指標を追加する。
- CI が赤のまま `main` へマージしない。

## 2. PR 作成前のローカル必須チェック（順番に実行）

### 初回クローン時の pre-commit フック有効化（1 回のみ実行）
Git はセキュリティ上クローン時にフックを自動有効化しないため、クローン直後に以下を 1 回実行してバージョン管理された `.githooks/pre-commit` を有効化すること（Windows / Linux 共通・追加ランタイム不要）。

```powershell
# ローカルの core.hooksPath を .githooks に設定（POSIX 環境では実行権限 0755 も付与）
node tools/install_hooks.mjs
```

有効化後は `git commit` ごとに `.githooks/pre-commit` が `node evals/checks/static_contract.mjs`、`node tools/run_js_tests.mjs`、`node evals/checks/plugin_scenarios_random20_test.mjs`、および `.rs` ファイルがステージされている場合は `cargo fmt --all -- --check` を自動実行し、いずれかが失敗するとコミットを中止する（Windows 専用・低速な Rust ビルドやベンチマークは含まない）。`git commit --no-verify` 等でフックをバイパスする行為は「1. 絶対禁止事項（ゲート改変の禁止）」に違反するため禁止する。

```powershell
# 1. 静的契約（frontend/js/*.js, examples/plugins/**/*.js, tools/tests/evals 配下の全 .js/.mjs の node --check を含む）& JS ユニットテスト & プラグイン基本シナリオ (20件)（pre-commit フックでも自動実行）& フロントエンド評価 (160件) & PII 自己テスト
node evals/checks/static_contract.mjs
node tools/run_js_tests.mjs
node evals/checks/plugin_scenarios_random20_test.mjs
node evals/checks/bug_hunt_round3_converge.mjs
python3 tools/pii/evaluate.py  # Windows で python3 未設定の場合は py -3 tools/pii/evaluate.py

# 1b. Python / PowerShell スクリプト構文チェック（外部依存なし・各ランタイム標準パーサ）
#     Linux / macOS (bash): python3 -m py_compile tools/pii/*.py
Get-ChildItem -Path tools/pii -Recurse -Filter *.py -File | ForEach-Object {
  python -m py_compile $_.FullName
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
Get-ChildItem -Path evals, tools -Recurse -Filter *.ps1 -File | ForEach-Object {
  $tokens = $null; $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$tokens, [ref]$errors)
  if ($errors.Count -gt 0) {
    $errors | ForEach-Object { Write-Error "$($_.Extent.File):$($_.Extent.StartLineNumber): $($_.Message)" }
    exit 1
  }
}

# 2. Rust フォーマット（.rs ステージ時は pre-commit フックでも自動実行）・Clippy・テスト（lean syki-core / 単体 syki-cli 含む）・分離リリースビルド & パッケージ検証
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo clippy --locked -p syki-core --no-default-features --all-targets -- -D warnings
cargo test --locked -p syki-core --no-default-features
cargo clippy --locked -p syki-cli --all-targets -- -D warnings
cargo test --locked -p syki-cli
# macOS のみ（syki-mac）:
cargo clippy --locked -p syki-mac --all-targets -- -D warnings
cargo test --locked -p syki-mac
cargo build --locked --release -p syki-gui
cargo build --locked --release -p syki-cli
powershell -NoProfile -ExecutionPolicy Bypass -File tools/ci/package_release.ps1 -SkipBuild

# 3. 同梱プラグイン契約検証 & プラグイン E2E スイート (25件)
Get-ChildItem examples/plugins/*/plugin.js | ForEach-Object {
  target/release/syki-cli.exe plugin check $_.FullName
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
$env:SYKI_CLI_PATH = "target/release/syki-cli.exe"
node evals/checks/plugin_scenarios_e2e_test.mjs
node evals/checks/plugin_scenarios_gap10_test.mjs

# 4. 起動速度・CLI 速度・プローブ検証（全項目 pass 必須）
#    CI の perf-and-cli-gates では rust-lint-and-test での重複実行を避けるため `-SkipCargoTest` を付与して実行する
powershell -NoProfile -ExecutionPolicy Bypass -File evals/rust_and_perf_eval.ps1

# 5. ネイティブ起動・メモリベンチ（WebView2 含む）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/perf/native_load_bench.ps1

# 6. UI 応答性・処理速度ベンチ
node tools/perf/autotune_bench.mjs --mode browser

# 7. フロントエンド スモークテスト（ヘッドレス Edge・モックバックエンド）
node tests/smoke/run.mjs
```

### CI 5 ジョブ並列検証構成（`.github/workflows/ci.yml`）
PR / push ではワークフロー単位の `concurrency` で古い PR 実行を即時キャンセルしつつ、以下の読み取り専用 5 ジョブが独立したチェックステータスを報告し、すべて成功した場合のみ後続の `commit-perf-history` / `publish-release`（いずれも `ubuntu-latest`）が実行される。通常のブランチ push ではコミットメッセージに `[skip ci]` が含まれるとルートジョブ（`node-checks` / `rust-lint-and-test` / `build-release` / `smoke-tests`）をスキップするが、`v*` リリースタグ push および手動実行（`workflow_dispatch`）は `[skip ci]` コミット上でも 5 つの検証ジョブすべてを必ず実行する。
- `node-checks` (`ubuntu-latest`): `static_contract.mjs`（`frontend/js/*.js`、`examples/plugins/**/*.js`、および `tools/`・`tests/`・`evals/` 配下の全 `.js`/`.mjs` の `node --check` を含む）、`python3 -m py_compile` による `tools/pii/*.py` の構文チェック、`run_js_tests.mjs`、`plugin_scenarios_random20_test.mjs`、`bug_hunt_round3_converge.mjs`、`tools/pii/evaluate.py` を即時実行。
- `rust-lint-and-test` (`windows-latest`): Rust ビルドより前に `evals/`・`tools/` 配下の全 `.ps1` を `[System.Management.Automation.Language.Parser]::ParseFile` で構文検証し、続いて `cargo fmt --all -- --check`、`cargo clippy --locked --workspace --all-targets -- -D warnings`、`cargo nextest run --locked --workspace --profile ci`（CI あたり 1 回のみ）、lean `syki-core`（`cargo clippy --locked -p syki-core --no-default-features --all-targets -- -D warnings` / `cargo test --locked -p syki-core --no-default-features`）および単体 `syki-cli`（`cargo clippy --locked -p syki-cli --all-targets -- -D warnings` / `cargo test --locked -p syki-cli`）の検証、および PII ゴールデン契約を実行（`Swatinem/rust-cache` に `cache-on-failure: true` を設定）。
- `build-release` (`windows-latest`): `rust-lint-and-test` と並列に feature unification を避ける分離リリースビルド（`cargo build --locked --release -p syki-gui` および `cargo build --locked --release -p syki-cli`）、リリースバイナリ（`syki.exe`, `syki-cli.exe`）のアーティファクト共有、および全 CI 実行での `tools/ci/package_release.ps1 -SkipBuild` によるパッケージングと `SHA256SUMS.txt` 検証（`v*` タグ push 時のみ `-Version` 指定と `release-zip-*` アーティファクトのアップロードを実施）を実行（`Swatinem/rust-cache` に `cache-on-failure: true` を設定）。
- `build-macos` (`macos-latest`): `dtolnay/rust-toolchain` に `components: clippy` を導入し、`cargo clippy --locked -p syki-mac --all-targets -- -D warnings`、`cargo test --locked -p syki-mac`、および `scripts/build_mac.sh` による macOS アプリバンドル（`dist/syki.app`）のビルド・ZIP パッケージングと `SHA256SUMS-macos-arm64.txt` 生成を実行（`Swatinem/rust-cache` に `cache-on-failure: true` を設定、`v*` タグ push 時のみアーティファクトをアップロード）。
- `smoke-tests` (`windows-latest`): `rust-lint-and-test` や `build-release` の完了を待たずに即時実行し、モックバックエンド上のヘッドレス Edge で `node tests/smoke/run.mjs` を検証。
- `perf-and-cli-gates` (`windows-latest`, `needs: build-release`): `rust-lint-and-test` の成否に依存せずダウンロード済みの `target/release/syki-cli.exe` で全 `examples/plugins/*/plugin.js` に対する `syki-cli plugin check` と `plugin_scenarios_e2e_test.mjs` / `plugin_scenarios_gap10_test.mjs`（`SYKI_CLI_PATH=target/release/syki-cli.exe`）を実行した上で、`evals/rust_and_perf_eval.ps1 -Json -SkipCargoTest` で CLI 2 項目（`cli.kept_subcommands`, `cli.pruned_subcommands_rejected`）とプローブ 3 項目（`perf.hotkey_wake_ms`, `perf.detached_ram_mb`, `perf.zero_powershell_runtime`）の全 5 ゲートを強制（`cli.cold_start_ms` は OS プロセス生成オーバーヘッドのため情報出力のみ）し、`native_load_bench.ps1` / `autotune_bench.mjs` を検証。
- Bot PR 自動配信（`commit-perf-history` / `weekly-autotune.yml` の `commit-autotune`、いずれも `ubuntu-latest`）: `GITHUB_TOKEN` による `pull_request` トリガー抑止を回避するため、まず `check-app-creds` プリフライトステップでリポジトリ変数またはシークレット `BOT_APP_ID` とシークレット `BOT_APP_PRIVATE_KEY` の両方（非空）が設定されているかを検証する。いずれかが未設定の場合は `GITHUB_TOKEN` へフォールバックせず、`::warning::` アノテーションと `GITHUB_STEP_SUMMARY` に設定案内を出力してトークン発行・PR 作成ステップを安全にスキップする（CI はグリーンを維持）。両方設定されている場合は SHA 固定の `actions/create-github-app-token` で `contents: write` / `pull-requests: write` にスコープした短期 GitHub App トークンを発行し、`actions/checkout` と `GH_TOKEN` に渡して `chore/perf-history` / `chore/weekly-autotune` の PR 作成・更新および `gh pr merge --auto --squash`（リポジトリ設定で `allow_auto_merge: true` が必要）を行う。`commit-perf-history` はジョブ単位の `concurrency`（`group: perf-history-branch`, `cancel-in-progress: false`）で直列化され、`[skip ci]` を付与せずにコミットして必須チェック（`rust-lint-and-test` / `build-release` 等）を自動起動する一方、`push` イベントの変更が `docs/perf-history.jsonl` / `docs/PERF_HISTORY.md` / `docs/autotune-history.jsonl` / `docs/AUTOTUNE_HISTORY.md` のみの場合は PR 作成をスキップするループ防止ガードを備える。

## 3. 性能・省メモリバジェット（回帰させてはならない基準）
- **CLI 起動 (`cli.cold_start_ms`)**: `< 5 ms`（OS/Defender のプロセス生成負荷を含む環境では情報出力扱い）
- **GUI 起動**:
  - `warmAppReadyMedianMs`: `<= 600 ms`（目標 `~350 ms` 台・WR `296.7 ms`、単発最速 `295.7 ms`）
  - `coldAppReadyMs`: 回帰させない（ローカル `< 600 ms`・WR `437.6 ms`、CI 上で悪化傾向を監視）
- **復帰速度**:
  - Suspended（トレイ常駐・WebView2 保持）からの復帰: `<= 20 ms`（内部 `perf.hotkey_wake_ms = 0 ms`、CI の `syki-cli` 経由ラウンドトリップ計測は `<= 100 ms`）
  - Detached（WebView2 破棄）からの再アタッチ: `<= 600 ms`（現在ベースライン `~340 ms`・WR `130.8 ms`、単発最速 `120.6 ms`）
- **省メモリ**:
  - `attached.appPwsMb <= 15 MB`、`detached.appPwsMb <= 5 MB`（WR `0.51 MB`）
  - `attached.totalPwsMb`（WebView2 含む）を不要に増やさないこと（ベースライン `~105 MB`、CI 上限 `<= 140 MB`）
  - `detached` 遷移後は WebView2 プロセスおよび作業セットが解放されること（`detached.procs <= 1`, `detached.totalPwsMb <= 15 MB`）
- **バイナリサイズ (`syki.exe`)**: `<= 8.3 MB`（現状・WR `3.64 MB` のため余裕あり、依存クレート・埋め込みアセット追加時は要注意）
- **処理速度 / 応答性**:
  - `typingP95Ms <= 30 ms`（目標 `<= 20 ms`・WR `17.50 ms`、現行 `18.69 ms`）
  - `heartbeatMaxMs <= 50 ms`（WR `18 ms`）
  - `bulkInsertMs <= 90 ms`（目標 `<= 50 ms`・WR `31.30 ms`）
  - `findMs <= 2 ms`（WR `0.11 ms`）
  - `autotune` 総合指標: `composite` WR `0.51`、`anchorRoundtripMs` WR `0.5 ms`（`scriptMs` / `taskMs` はタイピング 40 回＋ウォームアップ 3 回の現行計測基準で評価し、`vadOvershootMs` は `perf_params.json` 下限に基づく `65.0 ms` を基準とする）
  - `onEditorInput` や `scroll` 等の高頻度イベント内に同期レイアウト計測・重い DOM 操作・同期 IPC を追加しない。

## 4. 設計・TDD・レビュー規約
- **用語と設計判断の即時固定**: 新規用語・概念の採用時は即座に `GLOSSARY.md` を更新し、不可逆・複数案比較・アーキテクチャ変更・外部契約変更を伴う場合は 3 条件 ADR（Context / Decision / Consequences）を `docs/adr/` に記録する。
- **垂直スライス Tracer-Bullet TDD**: 水平レイヤー単位のテスト後回しを禁止し、1 機能・1 変更ごとに End-to-End の薄い垂直スライスでテスト→実装→リファクタを回す。
- **コンテキスト分離型 2 軸レビュー**: 実装と同一コンテキストでの自己レビューを禁止し、Standards 準拠軸と Spec/ADR 整合軸を独立した観点（別サブエージェントまたはクリーンセッション）で監査する。
