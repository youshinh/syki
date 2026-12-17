# ADR-0002: Boot Membrane（即時ネイティブ描画＆先行入力エコー）と単一サブリソース起動クリティカルパス

- **ステータス**: Accepted
- **日付**: 2026-12-17
- **対象**: `syki-lite`（`crates/syki-win`, `crates/syki-gui`）

## 1. Context（背景と物理制約）
プロファイル実測（Warm `app_ready = 260.5 ms` / 外部 `warmAppReadyMedianMs = 304.4 ms`、Cold `397.5 ms` / 外部 `446.2 ms`）により、起動時間の内訳が以下の通り判明した。

1. `0 → 11.2 ms` (`window_shown`): Win32 フレームが表示されるが、`EarlyStartupInput` でフォーカスと先行キー入力を保持するため WebView2 コントローラは `app_ready` まで `SetIsVisible(false)` に保たれる。結果として約 `250〜390 ms` の間、`#1e1e1e` 単色の空白ウィンドウが表示され、先行タイピング中も文字が画面に一切エコーされない体感遅延が生じていた。
2. `16.3 → 194.7 ms` (`+178.4 ms`, 全体の 68.5%): Microsoft Edge WebView2 ランタイム内部の `CreateCoreWebView2Controller`（ブラウザ／GPU／レンダラプロセス群の起動）が占める OS・ランタイム固定床であり、常駐プロセスなしでは JS 最適化単独で `<= 150 ms`（2倍速）に到達できない。
3. `196.3 → 229.1 ms` (`+32.8 ms`, うち `html_req → js_req` が `22.5 ms`): コンパイル時バンドル後の `/index.html` に同期 `<script src="/__boot_head.js">` と `<script src="/js/boot_look.js">` が残っていたため、HTML パーサが STA UI スレッド上の `WebResourceRequested` COM 往復で 2 回直列ブロックされ、メインの `/__boot_bundle.js` 取得が遅延していた。さらに CLI / ハーネスからの `eval_js_rpc` 待機が `15 ms` スリープポーリングであったため、外部観測 `app_ready` に最大 `+15〜30 ms` の量子化遅延が加算されていた。

## 2. Decision（決定事項）
常駐デーモンや OS 自動起動登録などの外部副作用を持ち込まずに体感起動を `~12 ms`（20倍速以上）へ短縮しつつ実測 `app_ready` WR も更新するため、以下のハイブリッド構成を採用する。

1. **Boot Membrane（Win32 GDI 即時骨格描画＋ライブ先行入力エコー）**:
   - `!frontend_ready` の期間に限り、Win32 ホストウィンドウの `WM_PAINT`（ダブルバッファ GDI）で保存済みテーマ配色（Ink / Paper およびアクセント別ステータスバー色）、ヘッダーノート名、行番号ガター、復元対象ノート（起動引数ファイルまたは直近セッションのアクティブバッファ先頭）およびキャレットを `window_shown`（`~11〜12 ms`）時点で即座に描画する。
   - `WM_CHAR` による `EarlyStartupInput` への文字追加・バックスペース・改行のたびにクライアント領域を再描画し、`< 1 ms` で画面上にリアルタイムエコー表示する。
   - `app_ready` 到達時に WebView2 コントローラを `SetIsVisible(true)` で前面化し、`startup:early_input` イベントでバッファ文字列をエディタ末尾へ引き継ぐ。`frontend_ready == true` 以降は `WM_PAINT` のカスタム描画を行わずメモリ・CPU オーバーヘッドをゼロに戻す。
2. **単一ブート JS サブリソース化（CSP 厳格維持）とイベント駆動 Ready 通知**:
   - `crates/syki-win/build.rs` が生成する埋め込み用 `/index.html` では、`/__boot_head.js`（`ext_css`・`early_key_hook`）および `/js/boot_look.js` の内容を `/__boot_bundle.js` 先頭へ統合し、ブート時の JS リクエストを `/__boot_bundle.js` 1 本に集約する。
   - 厳格な CSP（`script-src` に `'unsafe-inline'` を含めない）および既存の単体アセット解決契約・ブラウザ直接配信（`frontend/index.html`）との互換性を維持するため、埋め込み `/index.html` にはインライン `<script>` を一切追加せず、`/__boot_head.js` と `/js/boot_look.js` も単体 `EMBEDDED_ASSETS` エントリとして保持する。
   - `HostHandle::eval_js_rpc` の `frontend_ready` 待機を `15 ms` ポーリングから `Condvar` 即時起床へ置き換え、IPC パイプサーバをウィンドウ表示直後（WebView2 環境生成前）に起動することで外部 CLI 連携時の待機オーバーヘッドを排除する。

## 3. Consequences（帰結・トレードオフ）
- **利点**: コールド起動・ウォーム起動・Detached 再アタッチのすべてで空白ウィンドウ時間が事実上ゼロ（`~12 ms` でノート表示・即タイピング可視）となり、実測 `warmAppReadyMedianMs` / `coldAppReadyMs` / `reattachWakeMs` も改善する。
- **制約と不変条件**:
  - Boot Membrane の背景色・ヘッダー高（`38px`）・ステータスバー高（`24px`）・ガター幅・エディタ余白は `frontend/css/tokens.css` および `frontend/css/chrome.css` の DPI スケーリング値と一致させ、`app_ready` 切替時の視覚ジャンプを防ぐ。
  - Detached 遷移時は `frontend_ready = false` かつ `EarlyStartupInput` クリア状態に戻るため、再アタッチ時も同じ Boot Membrane 経路が一貫して機能する。
