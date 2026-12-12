// Unit tests for syki_diagram.js and syki_dsl_compiler.js integration:
// - ON/OFF toggle behavior (OFF: normal text model, ON: forced syki-diagram routing)
// - Deterministic syki-dsl v1 -> Mermaid + Markdown table compilation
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

// 4. Deterministic syki-dsl v1 compilation (flowchart + table) with <think> & fence stripping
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
  assert.ok(compiledTD.markdown.includes('```mermaid'));
  assert.ok(compiledTD.markdown.includes('flowchart TD'));
  assert.ok(compiledTD.markdown.includes('| 項目 | 緊急対応 | 計画対応 |'));

  const compiledLR = SD.compileOutput(rawDsl, { flowDirection: 'LR' });
  assert.equal(compiledLR.ok, true);
  assert.ok(compiledLR.markdown.includes('flowchart LR'));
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

console.log('syki_diagram tests passed');
