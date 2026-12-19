# syki macOS 移植計画（Phase 0〜2）

基準コミット: `4eeb156`（`https://github.com/youshinh/syki`）  
作業ブランチ: `feat/macos-port-prep`  
対象環境: macOS 27.2.1 (`arm64` / Apple Silicon)

## 1. 現状の環境・検証結果

| 項目 | 状態 | 備考 |
| --- | --- | --- |
| macOS / Arch | 確認済み | macOS 27.2.1 (`arm64`) |
| Xcode Command Line Tools | 導入済み | `/Library/Developer/CommandLineTools` |
| Homebrew | 導入済み | `/opt/homebrew/bin/brew` |
| Git | 導入済み | `/usr/bin/git` |
| Node.js | 導入済み | `/opt/homebrew/bin/node` (`v25.6.0`) |
| Rust (`rustc` / `cargo` / `rustup`) | **未導入** | Homebrew (`brew install rust`) または `rustup` で導入が必要 |
| フロントエンドJSテスト | **120/122 PASS** | 失敗2件: `plugin_runtime_test.js`（Node 25の`localStorage`起因）、`smoke_infra_test.mjs`（サンドボックスの`127.0.0.1` bind制限） |

## 2. クレート別 Windows 依存の棚卸し
おはよう
### `crates/syki-core`（最小修正で macOS 対応可能）
- **`src/ipc.rs`（`windows::` 13箇所）**: Windows Named Pipe (`\\.\pipe\syki-<id>`)、`BCryptGenRandom`、`CurrentUserPipeSecurity`、`AllowSetForegroundWindow` を使用。
  - macOS 対応方針: `#[cfg(unix)]` で Unix Domain Socket (`UnixListener` / `UnixStream` + ソケットファイル権限 `0600` + CSPRNG トークン生成) に差し替える。`allow_set_foreground_for_pid` は Unix では no-op。
- **`src/policy.rs`**: 本体コードは OS 非依存。テスト内の `std::os::windows::fs::symlink_file` のみ `#[cfg(windows)]` で分岐済み。
- **`Cargo.toml`**: `windows` 依存を `[target.'cfg(windows)'.dependencies]` へ移動する。

### `crates/syki-cli`（`syki-core` 対応後すぐにネイティブ動作可能）
- **`Cargo.toml` / `build.rs`**: `winresource` を `#[cfg(target_os = "windows")]` ガードで囲み、`[target.'cfg(windows)'.build-dependencies]` へ移動する。

### `crates/syki-win`（32ファイル）
1. **OS 非依存（`windows::` / `webview2` 参照 0件、13ファイル）**
   - `assets.rs`, `decision.rs`, `ghost.rs`, `lib.rs`, `lite_sidecar.rs`, `llm.rs`, `model_installer.rs`, `pii.rs`, `pii_tokenizer.rs`, `printing.rs`, `test_http.rs`, `ui_locale.rs`, `verified_download.rs`
2. **軽量依存（1〜5件、12ファイル）**
   - `ext_store.rs` (1), `shell_pipe.rs` (1), `speech.rs` (1), `test_support.rs` (1)
   - `llama_sidecar.rs` (2), `assets_store.rs` (3), `http_client.rs` (3), `ime.rs` (3), `win_job.rs` (3)
   - `clipboard.rs` (4), `imgcap.rs` (5), `rpc_dispatch.rs` (5)
3. **重依存（7ファイル）**
   - `webview_host.rs` (35) → Phase 1 で `wry` + `tao` (`WKWebView`) ベースの最小ホストへ置換
   - `meeting_audio.rs` (15) → Phase 1 はスタブ、Phase 2 で CoreAudio / ScreenCaptureKit を検討
   - `quick_capture.rs` (14) → **Phase 1 はスタブ化**（後述）
   - `pty.rs` (13) → `portable-pty` または POSIX `openpty` / `forkpty` へ置換
   - `host_lifecycle.rs` (10) → AppKit / `NSWorkspace` / ライフサイクル抽象化
   - `dialogs.rs` (10) → `rfd` または AppKit `NSOpenPanel` / `NSSavePanel` / `NSAlert`
   - `pii_ort.rs` (7) → macOS 向け ONNX Runtime / `ort` 動的ロードへ対応

### `crates/syki-gui`
- `build.rs` / `Cargo.toml` の `winresource` を Windows 限定にする。
- `src/main.rs` のエントリポイントを `#[cfg(target_os = "windows")]` / `#[cfg(target_os = "macos")]` で分岐し、macOS 起動時は `syki-mac`（または共通化されたホスト層）を呼び出す。

## 3. クイックキャプチャの扱い（Phase 1: スタブ）

- **Phase 1（初期移植）**:
  - `open_quick_capture_popup` / `prewarm_quick_capture_popup` / `evict_hidden_quick_capture_popup` を macOS ではスタブ（no-op または未対応通知）にする。
  - 下書きステージング（`qc-pending-draft.json`）、トランザクション保存、日次 scrap 追記、並列 Vision OCR の OS 非依存ロジックは残し、将来再利用できる構造を保つ。
- **Phase 2（必要に応じて段階導入）**:
  - AppKit `NSPanel`（`NSVisualEffectView` + `NSTextView`、`hasMarkedText` で IME 変換中ガード）を実装。
  - 画面キャプチャは自前オーバーレイを作らず `/usr/sbin/screencapture -i` に委譲する案を優先（画面収録権限が必要）。
  - マイク録音は `AVAudioEngine` / CoreAudio（マイク権限が必要）。

## 4. 次の実装ステップ

1. **Rust ツールチェーン導入**
   - ユーザー環境で `brew install rust`（または `rustup`）を実行。
2. **`syki-core` / `syki-cli` の macOS ビルド・テスト通過**
   - `syki-core/Cargo.toml`、`syki-cli/Cargo.toml`、`syki-cli/build.rs` を Windows 限定化。
   - `syki-core/src/ipc.rs` に Unix Domain Socket 実装を追加し、`cargo test -p syki-core -p syki-cli` を通す。
3. **共有ロジック分離とスタブ配置**
   - `syki-win` の OS 非依存モジュール（13ファイル）および軽量依存モジュールを整理。
   - `quick_capture`・`meeting_audio`・`ime`・`imgcap` の macOS スタブを用意。
4. **macOS 最小 GUI ホスト疎通（`WKWebView`）**
   - `tao` + `wry` で既存 `frontend/` を読み込み、`rpc_dispatch` 経由で編集・保存・検索が動くことを確認。
