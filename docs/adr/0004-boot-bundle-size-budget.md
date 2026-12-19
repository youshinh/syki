# ADR-0004: `/__boot_bundle.js` サイズ予算の再設定（868,963 → 880,000 バイト）

- **ステータス**: Accepted
- **日付**: 2026-12-20
- **対象**: `syki-lite`（`crates/syki-win/src/assets.rs` のテスト `bundled_index_html_requests_only_single_deferred_boot_bundle_script`）
- **関連**: ADR-0002（Boot Membrane と単一サブリソース起動クリティカルパス）

## 1. Context
- 起動クリティカルパスの `/__boot_bundle.js` には「基準 1,448,272 バイトから 40% 以上削減（`<= 868,963` バイト）」というゲートがあった。
- main は 2026-12-19 に `2c234a2`（#492、a11y テキストエリア proxy）で上限を約 3 KB 超過し、その後 #482 / #481 / #480 / #474 で約 874,006 バイトまで増加した。複数 PR が各々ブランチ上では通過したまま積み上がり、main の CI が連続して赤になった。
- 超過分は a11y 入力ミラー、IME・OS 音声入力の差分検出、ファイルアンカー、ステータス表示などの実機能であり、重複・未使用コードではないことを確認した。
  - 英語辞書の未使用キーは 1,745 件中 4 件（約 0.3 KB）のみ。
  - `build.rs` の `minify_js` は既に `mangle` + `CompressOptions::smallest()` で最大圧縮。
- 遅延ロード化（`DEFERRED_BOOT_JS` への移動）は、`app.js` が `window.ImmersiveExit` / `NoteHash` / `SecretStrip` / `PanelFade` / `LineGutter` を初期化時に同期参照しているため、`app.js` の初期化再設計を伴う（別 PR 課題）。

## 2. Decision
- 上限を `868,963` から **`880,000` バイト**（基準比 約 39.2% 削減）へ引き上げる。現状 874,006 バイトに対し約 6 KB の余裕とする。
- 本 ADR は、ゲートの黙示的な緩和ではなく、判断者（リポジトリ所有者）の明示承認による正式な基準変更である。
- 他のゲート（単一 `<script>`、事前描画フックの除外、ja 辞書の除外、起動時間バジェット `warmAppReadyMedianMs <= 600 ms`）は一切緩めない。
- 再度の緩和を防ぐため、今後は `/__boot_bundle.js` の増分を伴う PR で、増加量を PR 説明に記載する。

## 3. Consequences
- main の Rust ワークスペーステストが再び緑になる。
- 約 6 KB の余裕の範囲でバンドルがさらに増える余地が生まれるため、次の増加は遅延ロード化（`app.js` 初期化の再設計、別 PR）で相殺することを推奨する。
- `warmAppReadyMedianMs` の超過（664〜675 ms）は本変更の対象外であり、別途原因調査が必要。
- 基準値 `1,448,272` と「40% 削減」の目標自体は、遅延ロード化の完了後に再び目標へ戻すことを検討する。
