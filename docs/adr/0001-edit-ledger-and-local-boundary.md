# ADR-0001: 選好原簿（Edit Ledger）とモデル非依存ローカル境界アーキテクチャ

- **ステータス**: Accepted
- **日付**: 2026-12-03
- **対象**: `syki-lite`（`crates/syki-core`, `crates/syki-win`, `frontend/js`）

## 1. 背景と問題意識（2026〜2029年のモデル陳腐化前提）
ローカル LLM の重み・量子化・学習手法・プロンプトハックは半年〜1年で確実に陳腐化して入れ替わる。一方で、ローカル常駐アプリ（`syki`）において長期的に複利で価値が積み上がる資産は、特定のモデル重みではなく **「人間の意図と AI 出力のズレ（差分）を、ゼロ摩擦で捕捉・検証・還元するローカル境界の構造」** である。

## 2. 決定事項（4つの不変コア）
1. **選好原簿（Edit Ledger）の永続化**:
   - `window.__onLLMResult`（`Ctrl+K` リライト・AI 補正・インライン生成・Mermaid 生成など全 LLM テキスト着地経路）および将来の `ui.diffConfirm` において、オプトイン設定（`general.editLedger: true`、既定 `false`）が有効な場合に限り `<data_dir>/edit_ledger.jsonl` へ非ブロッキングで追記する。
   - **v1 スキーマ**:
     - `v` (1), `id` (一意ID), `ts` (ISO8601), `op` (`rewrite` | `correction` | `mermaid` | `task` | `ask` | `ocr`), `model_id`, `tab_kind` (`scrap` | `note` | `unsaved`), `context_hash` (`fnv1a64:` / `sha256:` 等の入力構造指紋), `prompt`, `input_text`, `ai_output`, `final_text`, `outcome` (`accepted` | `edited` | `undone` | `error_rollback`), `edit_ratio` (0.0..1.0), `settle_ms`, `telemetry_snap` (`null` 許容)。
   - `vision_` / `ocr_` 系のプロンプトは画面情報や巨大データを含むため `[redacted:vision]` として機密保護する。
2. **タイヤ交換の門番（Shadow Replay）**:
   - 新モデル（例: v4, 将来の 4B〜7B）導入時は、SNS ベンチマークではなく `edit_ledger.jsonl` の過去 `edited` / `undone` ケースを再生して勝率を検証する。
3. **学習ゼロ適応（地雷マップ）**:
   - 原簿の失敗パターン（`undone`, `edit_ratio` 0.1〜0.35）を `semindex` に隔離し、推論直前に 1〜2 行の回避ヒントとして注入可能にする。
4. **自動結晶化（大脳 → 小脳）と統一差分ゲート**:
   - `context_hash` で反復かつ `accepted` 率が高い定型変換を `plugins/<id>/plugin.js` へ結晶化し、`ui.diffConfirm` / `PolicyDecisionEngine` と同じ原簿・Undo 基盤へ統合する。

## 3. 制約・非目標
- Phase 0 ではエディタの応答速度を 1ms も落とさないため、JSONL 追記は fire-and-forget とし、失敗時はサイレントに握りつぶす。
- 既定値 `general.editLedger = false`（完全オプトイン・ローカル完結・外部送信なし）。
