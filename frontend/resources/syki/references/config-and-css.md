# config.json 設定 ＆ user.css / レスポンシブ / 印刷カスタム完全ガイド

## 1. `config.json` の場所と主要設定手順

- **配置場所**: `%APPDATA%\syki-sok\config.json`（環境変数 `SYKI_DATA_DIR` 指定時はその配下）
- CLI での確認・設定: `syki-cli config get [key]` / `syki-cli config set <key> <value>` / `syki-cli info`

### 設定例（3-Tier テキスト LLM ＋ ローカル `syki-decision-v2` ＋ `syki-ghost` ＋ PII 保護 ＋ 意味検索）
```json
{
  "text": {
    "provider": "gemini",
    "baseUrl": "https://generativelanguage.googleapis.com",
    "model": "gemini-3.8-flash",
    "apiKey": ""
  },
  "textFast": {
    "provider": "syki-lite",
    "baseUrl": "syki-lite://local",
    "model": "syki-lite-v5-qwen3-Q4_K_M.gguf"
  },
  "textThinking": {
    "provider": "gemini",
    "baseUrl": "https://generativelanguage.googleapis.com",
    "model": "gemini-3.8-pro",
    "apiKey": ""
  },
  "action": {
    "enabled": true,
    "intentRouter": true,
    "baseUrl": "syki-decision://local",
    "model": "syki-decision-v2",
    "apiKey": ""
  },
  "autocomplete": {
    "enabled": true,
    "baseUrl": "syki-ghost://local",
    "model": "syki-ghost",
    "delayMs": 500,
    "maxTokens": 30
  },
  "piiMask": {
    "enabled": true,
    "key": true,
    "entities": true,
    "contact": true,
    "id": true,
    "fin": true
  },
  "scraps": {
    "scrapDir": "",
    "maxPipeSizeMB": 10
  },
  "semantic": {
    "enabled": true
  }
}
```
> **セキュリティ推奨**: `apiKey` は `config.json` に平文で書かず、空欄のまま環境変数（`GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`）で渡すことを推奨します。`GEMINI_API_KEY` 設定時は自動で `gemini-3.8-flash`、`OPENAI_API_KEY` 設定時は `gpt-6.1-sol` が既定補完されます。

### ローカルモデル（マネージド・オフライン・待機時 0 MB スリープ）とクラウド設定
- **ローカルインライン補完 (`syki-ghost` / クラウド・他ローカル指定可)**:
  - `autocomplete.baseUrl`: `"syki-ghost://local"` / `autocomplete.model`: `"syki-ghost"`（v4.7, 178 MB GGUF, MIT, SHA-256 検証, confidence gate + boundary debounce, 180 秒アイドルで自動スリープ）。
  - 別のローカルモデル（Ollama `http://localhost:11434` や raw `/completions`）やクラウド API（`https://generativelanguage.googleapis.com` 等・自動 PII マスク適用）へも `autocomplete.baseUrl` / `autocomplete.model` / `autocomplete.apiKey` で切り替え可能。
- **ローカルルーティング判定 (`syki-decision` / クラウド・他ローカル指定可)**:
  - `action.baseUrl`: `"syki-decision://local"` / `action.model`: `"syki-decision-v2"`（164 MB GGUF, Qwen3-0.6B 派生 Apache 2.0, 動的 GBNF UI マスク + 副作用セーフフォールバックガード, 300 秒アイドルで自動スリープ）。
  - クラウド Decision モデル（例: `https://generativelanguage.googleapis.com` + `gemini-decisions` 系 / OpenAI 互換 API）や別のローカルモデル（Ollama `http://127.0.0.1:11434` 等）も `action.baseUrl` / `action.model` / `action.apiKey` で指定可能。`action` 未設定時は `text` へフォールバックし、両方未設定でも `flow.decide` は `rule` → `fallback` で安全動作します。
- **ローカルテキスト実行 (`syki-lite`)**:
  - `text.baseUrl`（または `textFast.baseUrl`）: `"syki-lite://local"`（`syki-lite-v5-qwen3-Q4_K_M.gguf`, ~2.3 GB, Apache 2.0, ローカル完結・外部 PII 送信ゼロ, 300 秒アイドルで自動スリープ）。
- **多層 PII 保護 (`secret_strip` + `piiMask` + `syki-filter`)**:
  - クラウド LLM / 画像生成への送信時に、Layer 0（シークレット不可逆マスク）→ Layer 1（正規表現＋カスタム辞書の可逆仮名化）→ Layer 2（`youshinh/syki-filter` v1.1 バイリンガル ONNX INT8, 133 MB, MIT, `ORG`/`PER`/`LOC`/`ID` 抽出, Fail-Closed）の多層ガードが動作し、応答受信後にメモリ内復元テーブルで元の表記へ戻します。
  - ローカル実行先（`syki-lite://`, `syki-ghost://`, `syki-decision://`, `localhost`, `127.0.0.1`）はクラウドマスク対象から除外されます。

---

## 2. `user.css` カスタム完全ガイド

- **配置場所**: `<syki.exe の隣>/user.css`（最優先） または `%APPDATA%\syki-sok\user.css`
- **0ms デフォルト起動**: `user.css` が存在しない環境では fetch 0 回・DOM 操作 0 回。存在する環境のみ初期描画時に即適用（FOUC ゼロ）され、保存時にホットリロード可能。
- **外部読み込み制限**: 厳格な CSP により `@import url("https://...")` 等の外部通信は 403 遮断される。ローカルインストール済みフォント名指定のみ使用すること。

### 公式 CSS フック契約（`data-syki-part` / プラグイン属性）
- **領域属性 (`data-syki-part`, 全 10 箇所)**:
  `toolbar`, `tabs`, `statusbar`, `editor`, `preview`, `terminal`, `inline-bar`, `find-bar`, `running-tasks`, `settings`
- **プラグイン生成要素**:
  - ツールバー／ステータスバーボタン: `.syki-plugin-btn`, `[data-plugin-action="<id>"]`, `.syki-plugin-badge`
  - マウント済みパネル: `.syki-plugin-panel-host`, `[data-syki-plugin-slot="side-panel|floating|modal"]`
- **保護領域**: セキュリティ承認ダイアログと緊急リセット UI は closed Shadow DOM / ネイティブダイアログで隔離されており、`user.css` で隠せない。

### 主要セマンティック変数（`tokens.css`）
- **背景**: `--bg-main`, `--bg-header`, `--bg-editor`, `--bg-modal`, `--bg-field`, `--bg-input`, `--bg-btn`, `--bg-btn-hover`, `--bg-preview`, `--bg-statusbar`
- **文字**: `--text-main`, `--text-muted`, `--text-active`, `--text-editor`, `--text-on-accent`, `--text-ok`, `--text-warn-orange`, `--text-error`
- **アクセント・装飾**: `--accent-color`, `--accent-hover`, `--accent-label`, `--border-color`, `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-pill`

### Win32 Quick Capture への自動色同期
`user.css` で `--bg-modal`, `--bg-field`, `--border-color`, `--bg-btn`, `--accent-color`, `--text-main`, `--text-on-accent`, `--text-muted` を変更すると、`ext_theme_sync.js` が解決済み `#rrggbb` を `<data_dir>/qc-theme-cache.json` へ自動保存し、Win32 ネイティブ Quick Capture にも `<0.1ms` で反映される。

---

## 3. 実用 `user.css` スニペット集

### A. ウィンドウ幅に応じた「ミニ付箋モード」＆「ワイド設定モーダル」
```css
/* 幅 560px 未満: 画面端に寄せたミニメモモード */
@media (max-width: 560px) {
  [data-syki-part="statusbar"],
  [data-syki-part="tabs"] {
    display: none;
  }
}

/* 設定モーダルを広く2カラム風に */
[data-syki-part="settings"] .modal-content {
  max-width: 920px;
}
```

### B. 印刷・CDP PDF 出力専用スタイル（`@media print`）
```css
@media print {
  @page { size: A4; margin: 18mm; }
  [data-syki-part="toolbar"],
  [data-syki-part="tabs"],
  [data-syki-part="statusbar"],
  [data-syki-part="terminal"] {
    display: none !important;
  }
  [data-syki-part="preview"] h2 {
    break-before: page; /* 見出しごとに改ページして資料化 */
  }
}
```
