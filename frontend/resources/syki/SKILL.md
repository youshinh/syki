---
name: syki
description: Operate, configure, troubleshoot, reset, and extend syki (user.css, plugins/<id>/plugin.js, syki-cli, Named Pipe JSON-RPC, local AI/PII models). Load when answering syki usage/config questions, building custom UI/workflows, or controlling syki from an external AI agent.
---

# syki (Token-Lean Skill)

Windows-native (Rust + WebView2) fast-boot Markdown scratchpad & workflow platform with local-first AI models (`syki-ghost`, `syki-decision-v2`, `syki-lite`, `syki-filter`), 3-tier routing, and layered PII protection. Core stays fast; extensions load lazily via `user.css` and `plugins/<id>/plugin.js`.

## 1. Progressive Disclosure Routing (Read Only What's Needed)
| Intent | Load |
|---|---|
| Usage, 16 features, shortcuts, troubleshooting, **reset/recovery** | `references/usage-and-shortcuts.md` |
| `config.json` (`text`/`textFast`/`textThinking`, `action`/`syki-decision`, `autocomplete`/`syki-ghost`, `syki-lite`, `piiMask`/`syki-filter`, STT, semantic), `user.css`, `@media print`, `QcTheme` | `references/config-and-css.md` |
| `syki-cli` (10 subcommands incl. `ui hide`), Named Pipe JSON-RPC, `cat \| syki-cli`, `exec.shell` Allowlist | `references/cli-jsonrpc-pipeline.md` |
| Verified real-world plugin patterns (12 recipes + 4 official sample plugins) | `references/real-world-recipes.md` |
| Exact TypeScript contracts (`SykiAPI`, `SykiEventMap`, `ActionHandle`, `PolicyDecision`) | `syki-api.d.ts` |

## 2. Paths & Single-Source Precedence
1. **Portable (wins)**: `<exe_dir>/user.css`, `<exe_dir>/plugins/<id>/plugin.js` (+ optional Shadow-DOM-only `style.css`)
2. **User data**: `%APPDATA%\syki-sok\` (override: `SYKI_DATA_DIR`, instance: `SYKI_INSTANCE_ID`, default instance: `syki-sok-main`)
3. **Managed local models**: `<data_dir>/ghost/` (`syki-ghost` v4.7), `<data_dir>/decision/` (`syki-decision-v2`), `<data_dir>/models/` (`syki-lite`), `<data_dir>/pii/` (`syki-filter` ONNX INT8)

## 3. Public Extension Surface (`apiVersion: 1`)
- **CSS hooks**:
  - `data-syki-part` (10 parts): `toolbar|tabs|statusbar|editor|preview|terminal|inline-bar|find-bar|running-tasks|settings`
  - Plugin-mounted hooks: `.syki-plugin-btn`, `[data-plugin-action="<id>"]`, `.syki-plugin-badge`, `.syki-plugin-panel-host`, `[data-syki-plugin-slot]`
  - Use `tokens.css` semantic CSS vars only.
- **JS modules (`window.syki`)**: `editor`, `knowledge` (notes scoped to notes dir), `exec` (`llm` w/ `stripSecrets=true`, `shell(prog, args[])`, `pty`, `vision`, `generateImage`, `render.*`), `ui` (`registerAction` w/ `ActionHandle.update`, `mountPanel` Shadow DOM, `registerSettings`, `form`, `decide`, `review`, `diffConfirm`, `toast`, `getTheme`, `setToken`, `setChrome`), `flow` (`steps`, `parallel`, `decide` -> `syki-decision-v2` local, Ollama/local OpenAI-compatible, or cloud `gemini-decision-1`, `loop` max 10), `input` (`voice`, `meeting`, `captureScreen`), `sys` (`locale`, `on`, `registerCommand` w/ `exposeRpc`, `runCommand`, `stripSecrets`, `clipboard`, `pickFile`, `storage`).
- **Allowed `permissions`**: `llm`, `decision`, `voice`, `meeting`, `vision`, `image`, `semantic`, `pty`, `shell:<prog>`.

## 4. Hard Bans (Fail Static Check / Blocked at Runtime)
- Never access `chrome.webview` or `window.backend` directly.
- Never load external `http://` / `https://` / `ws://` / `wss://` resources or CDNs (CSP + 403 blocked).
- Never inject raw DOM into `toolbar`/`statusbar` (use `ui.registerAction`); custom UI belongs in `ui.mountPanel` Shadow DOM.
- Never call `exec.shell` without a matching `shell:<prog>` permission or `exec.llm` without `llm`. Never declare unknown `permissions` or CommonJS `module.exports`.
- Never hardcode raw hex/rgb/hsl colors (`#hex`, `rgb()`, `rgba()`, `hsl()`) in CSS/JS (emits `plugin check` warning; use `tokens.css` vars).

## 5. External Agent Control (CLI / JSON-RPC)
- If `syki-cli` is not on `PATH`, run `<repo>\target\release\syki-cli.exe` (or `<exe_dir>\syki-cli.exe`).
- Pipe stdin to daily scrap: `<cmd> | syki-cli`
- Window control: `syki-cli ui activate` / `syki-cli ui hide` / `syki-cli ui state` / `syki-cli ui set '{"preview":"side"}'`
- Invoke `exposeRpc: true` plugin command headlessly (auto-reattaches from `Detached` tray without stealing focus):
  `syki-cli plugin run <cmd-id> --args '{"k":"v"}'` (add `--show` to focus window)
- Direct Named Pipe JSON-RPC uses snake_case keys: `params: { "command_id": "...", "args": {...} }` for `plugin.run`, and `"plugin_id"` for `plugin.status` / `plugin.reload`.
- Dev hot-reload & health: `syki-cli plugin reload <id>` / `syki-cli plugin status [id]` / `syki-cli plugin list`
- Official sample plugins in `examples/plugins/`: `voice-to-diagram`, `translate-bar`, `local-rag-panel`, and `gemini-media` (PDF/Video/YouTube analysis, diarized transcription, and TTS via `gemini-api` CLI).

## 6. Mandatory Completion Gate (Before Handing Off Any Plugin)
```powershell
syki-cli plugin check <path/to/plugin.js>   # must exit 0, "ok": true, "errors": []
node --input-type=module --check < <path/to/plugin.js>  # must exit 0
```

## 7. Quick Reset / Recovery (Non-Destructive First)
- **Skip all extensions**: `syki.exe --safe-mode`
- **Reset CSS**: remove active `user.css` + `<data_dir>/qc-theme-cache.json`
- **Reset trust/permissions**: delete `<data_dir>/trust-registry.json`
- **Reset local model caches**: remove `<data_dir>/ghost/`, `<data_dir>/decision/`, `<data_dir>/models/`, or `<data_dir>/pii/` as needed
- **Full state reset (keep `scraps/`!)**: remove `config.json`, `session.json`, `semindex/`, or `webview2/` as needed (see `references/usage-and-shortcuts.md`).
