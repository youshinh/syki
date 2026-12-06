# syki-cli・Named Pipe JSON-RPC・パイプライン統合リファレンス

外部の AI Agent・スクリプト・MCP サーバー・AutoHotkey・Stream Deck から `syki` をリアルタイムに読み書き・制御するための公式インターフェース仕様です。

---

## 1. `syki-cli.exe` 全 10 サブコマンド一覧（Rust ネイティブ `< 5 ms` バジェット ※Windows AV スキャン込みで ~15–30 ms）

| コマンド | 用途・代表例 |
|---|---|
| `syki-cli info` | 稼働インスタンスの `version` / `dataDir` / `instanceId` / `pipeName` / `ipcActive` を JSON 出力 |
| `syki-cli buffer get [tabId]` / `set <text\|-> [tabId]` / `append <text\|-> [tabId]` | アクティブ（または指定）タブのテキスト取得・置換・追記（`-` 指定で標準入力から読み込み） |
| `syki-cli tab list` / `new <title> [content]` / `open <path>` / `switch <tabId>` / `close [tabId] [--force]` / `pdf <outputPath>` | タブ一覧・新規作成・ファイルを開く・切替・閉じる・CDP PDF 出力（`outputPath` は `-` 開始不可） |
| `syki-cli ui activate` / `hide` / `new-tab` / `open <path>` / `state` / `set <json>` / `panel <name>` | ウィンドウ前面化・トレイ格納（`hide`）・新規タブ・ファイルを開く・UI 状態取得/変更・パネル表示 |
| `syki-cli scrap dir` / `append <text\|->` / `search <query>` | スクラップ保存先取得・追記（`-` またはパイプ可）・全文検索 |
| `syki-cli ocr run <image>`（エイリアス: `ocr <image>`） | Vision LLM による画像 AI OCR を同期実行し `{ "ok": true, "path": "...", "text": "..." }` を返却 |
| `syki-cli speech status` | ローカル STT（`speech.cpp` 等）の稼働・導入状態確認 |
| `syki-cli pty list` / `presets` | 組み込み ConPTY ターミナル一覧・利用可能プリセット取得 |
| `syki-cli config get [key]` / `set <key> <value>` | `config.json` の参照・更新（スキーマ検証あり。GUI 稼働中は `config:changed` を即時配信、停止中はディスクへ原子保存） |
| `syki-cli plugin check\|list\|status\|reload\|run ...` | プラグインの静的検査・一覧・状態確認・リロード・コマンド実行 |
| `<cmd> \| syki-cli` | 標準出力を日次スクラップへ直接パイプ投入（既定上限 `scraps.maxPipeSizeMB` = 10 MB、設定可能範囲 1–100 MB、超過時は切り詰めて警告） |

> **廃止済みサブコマンド**: `jev`, `slot`, `lesson`, `pack`, `drop`, `git` は 2.0 以降で削除されており、実行すると終了コード `2`（unknown）になります。

### `syki-cli ui` の詳細パラメータ
- `syki-cli ui set '<json>'`: 指定可能キーは `preview`（`"off" | "full" | "side"`）、`split`（`true | false`）、`zen`（`true | false`）のみ。
  - 注意: `preview: "full"` と `split: true` の同時指定、および `preview: "side"` と `split: false` の同時指定はエラーになります。
- `syki-cli ui panel <name>`: 指定可能パネル名は `find`, `replace`, `scraps_search`, `settings`, `shortcuts`, `all_tabs`, `command_palette`, `about` の 8 種。

### `syki-cli config set` の主な設定キー
`config.json` のキー体系は `text.*` / `textFast.*` / `textThinking.*` / `action.*` / `autocomplete.*` / `vision.*` / `image.*` / `voice.*` / `whisper.*` / `cli.*` / `semantic.*` / `general.*` / `appearance.*` / `scraps.*` / `shortcuts.*` です（`"llm.*"` は存在しません）。未知のキーや型不一致はスキーマ検証で拒否されます。API キーは `config.json` に書かず環境変数（`GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`）で渡すことを推奨します。

### `syki-cli plugin` サブコマンド詳細
```powershell
# 1. 静的契約検証（構文・apiVersion・権限・禁止パターン・生色コード警告を JSON 出力）
syki-cli plugin check path\to\plugin.js

# 2. 導入済みプラグイン一覧・状態（ロード時間 ms・直近エラー・開発モード）
syki-cli plugin list
syki-cli plugin status [plugin_id]

# 3. 開発モード有効化済みプラグインの実機ホットリロード
syki-cli plugin reload <plugin_id>

# 4. exposeRpc: true で公開された自作コマンドの実行（既定で headless: true 非表示実行）
syki-cli plugin run <command_id> --args '{"query":"syki architecture"}'
syki-cli plugin run <command_id> --show   # ウィンドウを前面表示して実行したい場合
```

---

## 2. Named Pipe JSON-RPC 直接呼び出しプロトコル

`syki.exe` 起動中（トレイ常駐 `SuspendedLowMem` / `Detached` 中も含む）、以下の Windows Named Pipe が待機しています：
- **Pipe 名**: `\\.\pipe\syki-<instance_id>`（既定 `instance_id` は `syki-sok-main` → `\\.\pipe\syki-syki-sok-main`。実行時は必ず `ipc-session.json` の `pipe_name` を参照）
- **認証情報ファイル**: `<data_dir>/ipc-session.json`（`{ "pid", "pipe_name", "token" }`）
- **フレーミング**: 1 行 1 JSON（末尾 `\n`、最大 12 MB）

### リクエスト（`IpcEnvelope`）
```json
{
  "id": "req-1",
  "auth": "<ipc-session.json の token>",
  "action": "",
  "method": "plugin.run",
  "params": { "command_id": "local-rag.ask", "args": { "query": "設計方針" } },
  "headless": true
}
```
> **パラメータ名注意（snake_case）**: `plugin.run` は `params.command_id`、`plugin.status` と `plugin.reload` は `params.plugin_id` を参照します（`commandId` / `pluginId` はエラーになります）。このほか GUI 側の実効設定を取得する `config.live` メソッドも利用可能です。

### レスポンス（`IpcReply`）
```json
{ "id": "req-1", "ok": true, "result": { "answer": "...", "sources": ["docs/SPEC.md"] } }
```

### プラグイン側で外部 JSON-RPC に機能を公開する方法
```js
syki.sys.registerCommand({
  id: 'my-rag.query',
  title: 'ローカルRAG検索',
  exposeRpc: true, // ← これを明示したコマンドのみ外部 JSON-RPC から呼べる
  async run(args) {
    const hits = await syki.knowledge.searchSemantic(args.query, { limit: 5 });
    const answer = await syki.exec.llm('過去メモを踏まえて回答して', {
      input: JSON.stringify(hits),
    });
    return { answer, sources: hits.map((h) => h.path) };
  },
});
```
- `Detached`（WebView2 解放・待機時 ~1 MB / total PWS `<= 15 MB`）に `headless: true` で呼ばれた場合、ウィンドウを表示せず（フォーカスを奪わず）裏で再アタッチ（`<= 900 ms`）→ 実行 → 結果返却 → 自動 `Detached` 復帰します。`SuspendedLowMem` からの通常復帰は ~10 ms（`<= 20 ms`）です。

---

## 3. シェルパイプライン ＆ Policy Decision セキュリティ

### プラグインから安全に外部 CLI を呼ぶ（`exec.shell`）
- コマンド文字列ではなく **プログラム名＋引数配列** で渡す（シェル経由しないためコマンドインジェクション不可）：
  ```js
  const res = await syki.exec.shell('git', ['diff', '--staged'], { signal });
  ```
- Rust 側 `PolicyDecisionEngine` が `allow` / `deny` / `ask` を判定：
  - 未承認プログラム → `POLICY_ASK` エラー（ユーザーが承認すると `trust-registry.json` の Allowlist に登録）
  - 危険シェルインタプリタ（`cmd.exe` 等）→ デフォルト `POLICY_DENIED`（`plugin check` でも広範なシェル権限に警告を出力）
  - すべての判定は最大 128 件の監査ログに記録（`getPolicyAuditLog` で確認可能）。

### 外部パイプ受信フック（`cat log.txt | syki-cli`）
```js
syki.sys.on('pipe:in', async ({ text, source }) => {
  const d = await syki.flow.decide({
    input: text,
    choices: [
      { id: 'normal', description: '通常ログ' },
      { id: 'critical', description: '致命的エラー・異常終了' },
    ],
    rule: (s) => (s.includes('FATAL') ? 'critical' : null),
    fallback: 'normal',
  });
  if (d.choiceId === 'critical') {
    syki.ui.toast('致命的ログを検出しました', 'error');
    return { handled: true, transformedText: `## [ALERT]\n${text}` };
  }
});
```
