// Unit tests for syki_diagram.js and syki_dsl_compiler.js integration:
// - ON/OFF toggle behavior (OFF: normal text model, ON: forced syki-diagram routing)
// - Deterministic syki-dsl v1 -> Mermaid + Markdown table compilation
// - Full edge operator & chained transition parsing (no trailing hyphens, inline & trailing labels)
// - Instant flow direction detection and rewriting (TD <-> LR)
const assert = require('node:assert/strict');

global.window = global;
const Compiler = require('./syki_dsl_compiler.js');
global.SykiDslCompiler = Compiler;
const SD = require('./syki_diagram.js');

// 1. Toggle OFF uses normal text generation model unchanged
(() => {
  const textCfg = {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.1-sol',
    apiKey: 'sk-test',
    systemPrompt: 'normal prompt'
  };
  const plan = SD.buildExecutionPlan({
    enabled: false,
    targetText: '障害発生時は一次切り分け後に復旧手順を実行する。',
    instruction: '要約して',
    textConfig: textCfg,
    defaultPrompt: 'DEFAULT_TEXT_PROMPT'
  });
  assert.equal(plan.mode, 'text');
  assert.equal(plan.forced, false);
  assert.deepEqual(plan.cfg, textCfg);
  assert.equal(plan.prompt, 'DEFAULT_TEXT_PROMPT');
})();

// 2. Toggle ON forces local syki-diagram model with exact system prompt and temperature 0.0
(() => {
  const plan = SD.buildExecutionPlan({
    enabled: true,
    targetText: 'ユーザー認証フローと権限比較表',
    instruction: '',
    textConfig: { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-4-argon' },
    defaultPrompt: 'IGNORED_DEFAULT_PROMPT',
    flowDirection: 'LR'
  });
  assert.equal(plan.mode, 'syki-diagram');
  assert.equal(plan.forced, true);
  assert.equal(plan.cfg.provider, 'syki-diagram');
  assert.equal(plan.cfg.baseUrl, 'syki-diagram://local');
  assert.equal(plan.cfg.model, 'syki-diagram');
  assert.equal(plan.cfg.temperature, 0.0);
  assert.equal(plan.cfg.maxTokens, 600);
  assert.equal(plan.cfg.apiKey, '');
  assert.ok(plan.cfg.systemPrompt.includes('syki-dsl v1'));
  assert.equal(plan.prompt, 'ユーザー認証フローと権限比較表');
  assert.equal(plan.flowDirection, 'LR');
})();

// 3. isEnabled helper handles missing/false/true cleanly
(() => {
  assert.equal(SD.isEnabled(null), false);
  assert.equal(SD.isEnabled({}), false);
  assert.equal(SD.isEnabled({ general: { sykiDiagramEnabled: false } }), false);
  assert.equal(SD.isEnabled({ general: { sykiDiagramEnabled: true } }), true);
})();

// 4. Deterministic syki-dsl v1 compilation (chained flowchart + labeled branches + table)
(() => {
  const rawDsl = [
    '<think>internal reasoning</think>',
    '```syki-dsl',
    '@F 障害対応フロー',
    '  n1:検知 -> n2:切り分け -> n3{緊急?} ->|はい| n4:即時復旧',
    '  n3 ->|いいえ| n5:計画対応',
    '@B 対応方針比較',
    '  項目 | 緊急対応 | 計画対応',
    '  目標時間 | 15分以内 | 翌営業日',
    '```'
  ].join('\n');

  const compiledTD = SD.compileOutput(rawDsl, { flowDirection: 'TD' });
  assert.equal(compiledTD.ok, true);
  assert.equal(compiledTD.blocks.length, 2);
  const flowCode = compiledTD.blocks[0].content;
  assert.ok(compiledTD.markdown.includes('```mermaid'));
  assert.ok(flowCode.includes('flowchart TD'));
  // Exact nodes (no trailing hyphens, decision diamond preserved, alias n3 reused)
  assert.ok(flowCode.includes('n1["検知"]'), flowCode);
  assert.ok(flowCode.includes('n2["切り分け"]'), flowCode);
  assert.ok(flowCode.includes('n3{"緊急?"}'), flowCode);
  assert.ok(flowCode.includes('n4["即時復旧"]'), flowCode);
  assert.ok(flowCode.includes('n5["計画対応"]'), flowCode);
  assert.ok(!flowCode.includes('検知 -'), flowCode);
  // All 4 edges including both labeled branches
  assert.ok(flowCode.includes('n1 --> n2'), flowCode);
  assert.ok(flowCode.includes('n2 --> n3'), flowCode);
  assert.ok(flowCode.includes('n3 -->|"はい"| n4'), flowCode);
  assert.ok(flowCode.includes('n3 -->|"いいえ"| n5'), flowCode);
  assert.ok(compiledTD.markdown.includes('| 項目 | 緊急対応 | 計画対応 |'));

  const compiledLR = SD.compileOutput(rawDsl, { flowDirection: 'LR' });
  assert.equal(compiledLR.ok, true);
  assert.ok(compiledLR.markdown.includes('flowchart LR'));
})();

// 4b. Edge operator variants (single ->, -->, -.->, ~>, canonical > and .>) and trailing labels with '>'
(() => {
  const dsl = [
    '@F 演算子バリエーション',
    '  開始 -> 処理',
    '  処理 --> 確認',
    '  確認 -.-> ログ | 補助記録',
    '  確認 ~> 通知 | x > 0',
    '  ?判定 > 完了 | OK',
    '  ?判定 .> 再試行 | NG',
    '@S 通信シーケンス',
    '  Client -> Server | x > 0',
    '  Server .> Client | 200 OK'
  ].join('\n');

  const res = SD.compileOutput(dsl, { flowDirection: 'TD' });
  assert.equal(res.ok, true);
  assert.equal(res.blocks.length, 2);
  const f = res.blocks[0].content;
  assert.ok(f.includes('n1["開始"]'), f);
  assert.ok(f.includes('n2["処理"]'), f);
  assert.ok(!f.includes('開始 -'), f);
  assert.ok(!f.includes('処理 -'), f);
  assert.ok(!f.includes('確認 -'), f);
  assert.ok(f.includes('n1 --> n2'), f);
  assert.ok(f.includes('n2 --> n3'), f);
  assert.ok(f.includes('n3 -.->|"補助記録"| n4'), f);
  assert.ok(f.includes('n3 -.->|"x > 0"| n5'), f);
  assert.ok(f.includes('n6{"判定"}'), f);
  assert.ok(f.includes('n6 -->|"OK"| n7'), f);
  assert.ok(f.includes('n6 -.->|"NG"| n8'), f);

  const s = res.blocks[1].content;
  assert.ok(!s.includes('Client -'), s);
  assert.ok(s.includes('p1->>p2: x 0'), s);
  assert.ok(s.includes('p2-->>p1: 200 OK'), s);
})();

// 5. Passthrough fallback if output is already fenced Mermaid
(() => {
  const existing = '```mermaid\nsequenceDiagram\n  A->>B: ping\n```';
  const res = SD.compileOutput(existing);
  assert.equal(res.ok, true);
  assert.equal(res.markdown, existing);
})();

// 6. Instant flow direction detection and rewriting (preserves frontmatter & init directives)
(() => {
  const srcWithInit = '%%{init: {"theme": "default"}}%%\nflowchart TD\n  A[Start] --> B[End]';
  assert.equal(SD.detectFlowDirection(srcWithInit), 'TD');
  const lr = SD.rewriteFlowDirection(srcWithInit, 'LR');
  assert.ok(lr.startsWith('%%{init: {"theme": "default"}}%%\nflowchart LR\n'));
  assert.equal(SD.detectFlowDirection(lr), 'LR');

  const seq = 'sequenceDiagram\n  Alice->>Bob: Hello';
  assert.equal(SD.detectFlowDirection(seq), null);
  assert.equal(SD.rewriteFlowDirection(seq, 'LR'), seq);
})();

// 7. Plain-language i18n: zero internal protocol jargon in EN and JA sykiDiagram* keys
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const i18nSrc = fs.readFileSync(path.join(__dirname, 'i18n.js'), 'utf8');
  const sandbox = { window: {}, globalThis: {} };
  sandbox.self = sandbox.window;
  vm.runInNewContext(i18nSrc + '\n;window.I18N = typeof I18N !== "undefined" ? I18N : window.I18N;', sandbox);
  const dict = sandbox.window.I18N;
  assert.ok(dict && dict.en && dict.ja, 'I18N.en and I18N.ja must exist');

  const enKeys = Object.keys(dict.en).filter((k) => k.startsWith('sykiDiagram')).sort();
  const jaKeys = Object.keys(dict.ja).filter((k) => k.startsWith('sykiDiagram')).sort();
  assert.deepEqual(enKeys, jaKeys, 'EN and JA sykiDiagram* keys must match');
  assert.ok(enKeys.length >= 20, 'Expected full set of sykiDiagram* keys');

  const forbidden = [/syki-dsl\s*v1/i, /compiled\s+deterministically/i, /\bforced\b/i, /決定論的/, /強制/];
  for (const lang of ['en', 'ja']) {
    for (const k of enKeys) {
      const val = String(dict[lang][k] || '');
      for (const re of forbidden) {
        assert.ok(!re.test(val), `Forbidden jargon ${re} in I18N.${lang}.${k}: ${val}`);
      }
    }
  }
})();

// 8. Settings modal placement & Ask Bar inline setup markup contracts
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const settingsHtml = fs.readFileSync(path.join(__dirname, '..', 'partials', 'settings-modal.html'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

  const paneModelStart = settingsHtml.indexOf('id="pane-model"');
  const paneMediaStart = settingsHtml.indexOf('id="pane-media"');
  const diagBoxIdx = settingsHtml.indexOf('id="syki-diagram-local-box"');
  assert.ok(paneModelStart !== -1 && paneMediaStart !== -1, 'pane-model and pane-media must exist');
  assert.ok(diagBoxIdx > paneModelStart && diagBoxIdx < paneMediaStart, '#syki-diagram-local-box must live inside #pane-model');

  const piiHeaderIdx = settingsHtml.indexOf('data-i18n="sectionPiiMask"');
  assert.ok(diagBoxIdx < piiHeaderIdx, '#syki-diagram-local-box must appear before collapsed sections in #pane-model');
  assert.ok(settingsHtml.includes('id="btn-diagram-install"'), 'Missing #btn-diagram-install');
  assert.ok(settingsHtml.includes('id="btn-diagram-cancel"'), 'Missing #btn-diagram-cancel');
  assert.ok(settingsHtml.includes('id="btn-diagram-remove"'), 'Missing #btn-diagram-remove');
  assert.match(settingsHtml, /id="diagram-local-status"[^>]*role="status"[^>]*aria-live="polite"/);

  assert.ok(indexHtml.includes('id="inline-prompt-diagram-scope"'), 'Missing #inline-prompt-diagram-scope');
  assert.ok(indexHtml.includes('id="inline-prompt-diagram-setup"'), 'Missing #inline-prompt-diagram-setup');
  assert.ok(indexHtml.includes('id="btn-inline-diagram-install"'), 'Missing #btn-inline-diagram-install');
  assert.ok(indexHtml.includes('id="btn-inline-diagram-dismiss"'), 'Missing #btn-inline-diagram-dismiss');
  assert.ok(indexHtml.includes('id="btn-inline-diagram-cancel"'), 'Missing #btn-inline-diagram-cancel');
  assert.ok(indexHtml.includes('id="inline-prompt-diagram-bar"'), 'Missing #inline-prompt-diagram-bar');
})();

// 9. Per-request Diagram chip & independent diagramDownloading contracts in app.js
(() => {
  const fs = require('node:fs');
  const path = require('node:path');
  const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

  const clickStart = appJs.indexOf("if (btnInlineDiagramMode) {");
  const clickEnd = appJs.indexOf("async function refreshDiagramLocalUi()", clickStart);
  assert.ok(clickStart !== -1 && clickEnd > clickStart, 'btnInlineDiagramMode handler must exist');
  const clickHandler = appJs.slice(clickStart, clickEnd);
  assert.ok(!clickHandler.includes('sykiDiagramEnabled'), 'Ask Bar Diagram chip must not mutate config.general.sykiDiagramEnabled');
  assert.ok(!clickHandler.includes('savePersistentConfig'), 'Ask Bar Diagram chip must not persist global config');

  const refreshEnd = appJs.indexOf("async function startDiagramInstallFromSettings()", clickEnd);
  const refreshFn = appJs.slice(clickEnd, refreshEnd);
  assert.ok(refreshFn.includes('diagramDownloading'), 'refreshDiagramLocalUi must track diagramDownloading');
  assert.ok(!refreshFn.includes('liteDownloading'), 'refreshDiagramLocalUi must not depend on liteDownloading');

  const proxy = require('./backend_proxy.js');
  assert.ok(proxy.KEPT_METHODS.includes('removeDiagram'), 'backend_proxy KEPT_METHODS must include removeDiagram');
})();

console.log('syki_diagram tests passed');
