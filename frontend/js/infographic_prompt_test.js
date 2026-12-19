const { readAppSources } = require('../../tests/helpers/source_extract');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const InfoPrompt = require('./infographic_prompt.js');

console.log('=== InfographicPrompt Tests ===');

// 1. Style Prompts & fallback
assert.ok(InfoPrompt.getInfographicStylePrompt('material').includes('Material Design 3'));
assert.ok(InfoPrompt.getInfographicStylePrompt('sketchy').includes('Whiteboard'));
assert.ok(InfoPrompt.getInfographicStylePrompt('editorial').includes('Swiss style'));
assert.ok(InfoPrompt.getInfographicStylePrompt('terminal').includes('terminal'));
assert.ok(InfoPrompt.getInfographicStylePrompt('ink').includes('sumi-ink'));
assert.strictEqual(InfoPrompt.getInfographicStylePrompt('unknown-style'), InfoPrompt.CLEAN_INFOGRAPHIC_STYLE);
assert.strictEqual(InfoPrompt.getInfographicStylePrompt(''), InfoPrompt.CLEAN_INFOGRAPHIC_STYLE);
assert.strictEqual(InfoPrompt.getInfographicStylePrompt(undefined), InfoPrompt.CLEAN_INFOGRAPHIC_STYLE);
assert.strictEqual(InfoPrompt.getInfographicStylePrompt('toString'), InfoPrompt.CLEAN_INFOGRAPHIC_STYLE);

// 2. Flow direction extraction
assert.strictEqual(InfoPrompt.extractFlowDirectionText('flowchart LR\nA-->B'), 'from left to right');
assert.strictEqual(InfoPrompt.extractFlowDirectionText('graph TD\nA-->B'), 'from top to bottom');
assert.strictEqual(InfoPrompt.extractFlowDirectionText('classDiagram\nclass A'), 'with a clear directional flow');

// 3. Title derivation (including localized fallbacks)
assert.strictEqual(InfoPrompt.deriveDiagramTitle('title: System Overview\nflowchart TD'), 'System Overview');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('flowchart TD', '# Note Heading\nsome text'), 'Note Heading');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('flowchart TD', ''), 'プロセス構造図');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('flowchart TD', '', 'ja'), 'プロセス構造図');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('flowchart TD', '', 'en'), 'Process Diagram');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('flowchart TD', '', 'en-US'), 'Process Diagram');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('title: Explicit Title\nflowchart TD', '', 'en'), 'Explicit Title');
assert.strictEqual(InfoPrompt.deriveDiagramTitle('flowchart TD', '# Explicit Heading', 'en'), 'Explicit Heading');

// 4. Prompt builder & preset coherence (all 5 styles)
const prompt = InfoPrompt.buildInfographicImagePrompt('flowchart TD\nA-->B', '# Arch', 'material');
assert.ok(prompt.includes('Arch'));
assert.ok(prompt.includes('from top to bottom'));
assert.ok(prompt.includes('Material Design 3'));
assert.ok(prompt.includes('28px rounded corners'));
assert.ok(prompt.includes('Action Blue'));
assert.ok(prompt.includes('Google Material Symbols Outlined'));
assert.ok(prompt.includes(InfoPrompt.CLEAN_INFOGRAPHIC_NEGATIVES));

const NON_MATERIAL_STYLES = [
  { name: 'sketchy', mustInclude: 'Whiteboard', mustExclude: ['Material Design 3', '28px rounded corners', 'Action Blue', 'Google Material Symbols Outlined', 'No hand-drawn or sketchy style'] },
  { name: 'editorial', mustInclude: 'Swiss editorial grid', mustExclude: ['Material Design 3', '28px rounded corners', 'Action Blue', 'Google Material Symbols Outlined'] },
  { name: 'terminal', mustInclude: 'dark CLI window', mustExclude: ['Material Design 3', '28px rounded corners', 'Action Blue', 'Google Material Symbols Outlined', 'No neon, no dark cyberpunk', 'crisp white cards'] },
  { name: 'ink', mustInclude: 'sumi-ink', mustExclude: ['Material Design 3', '28px rounded corners', 'Action Blue', 'Google Material Symbols Outlined'] }
];

for (const spec of NON_MATERIAL_STYLES) {
  const mermaidPrompt = InfoPrompt.buildInfographicImagePrompt('flowchart LR\nA-->B', '', spec.name, undefined, 'en');
  const textPrompt = InfoPrompt.buildInfographicFromTextPrompt('- Step 1\n- Step 2', '', spec.name, undefined, 'en');

  for (const built of [mermaidPrompt, textPrompt]) {
    assert.ok(built.includes(spec.mustInclude), `${spec.name} prompt should include '${spec.mustInclude}'`);
    assert.ok(built.includes("'Process Diagram'"), `${spec.name} English prompt should use localized 'Process Diagram' title`);
    assert.ok(!built.includes('プロセス構造図'), `${spec.name} English prompt must not fall back to Japanese title`);
    assert.ok(built.includes('No gibberish text.'), `${spec.name} prompt must keep shared text-quality guard`);
    assert.ok(built.includes('Do NOT render any prompt meta labels'), `${spec.name} prompt must keep shared meta-label guard`);
    for (const forbidden of spec.mustExclude) {
      assert.ok(!built.includes(forbidden), `${spec.name} prompt must not contain contradictory clause: ${forbidden}`);
    }
  }
}

// Japanese fallback preserved when lang is 'ja' or omitted
const jaMermaidPrompt = InfoPrompt.buildInfographicImagePrompt('flowchart LR\nA-->B', '', 'terminal', undefined, 'ja');
assert.ok(jaMermaidPrompt.includes("'プロセス構造図'"));
const defaultLangTextPrompt = InfoPrompt.buildInfographicFromTextPrompt('- Step 1\n- Step 2', '', 'editorial');
assert.ok(defaultLangTextPrompt.includes("'プロセス構造図'"));

// Unknown style falls back cleanly to material
const unknownStylePrompt = InfoPrompt.buildInfographicImagePrompt('flowchart TD\nA-->B', '# Arch', 'nonexistent', undefined, 'en');
assert.ok(unknownStylePrompt.includes('Material Design 3'));
assert.ok(unknownStylePrompt.includes(InfoPrompt.CLEAN_INFOGRAPHIC_NEGATIVES));

// 5. Input classification (mermaid / infographic / free)
assert.strictEqual(InfoPrompt.classifyImageInput('flowchart LR\n  A --> B'), 'mermaid');
assert.strictEqual(InfoPrompt.classifyImageInput('```mermaid\nsequenceDiagram\n  A->>B: Hi\n```'), 'mermaid');
assert.strictEqual(InfoPrompt.classifyImageInput('- 項目1\n- 項目2'), 'infographic');
assert.strictEqual(InfoPrompt.classifyImageInput('入力 → 処理 → 出力'), 'infographic');
assert.strictEqual(InfoPrompt.classifyImageInput('認証の仕組み'), 'infographic');
assert.strictEqual(InfoPrompt.classifyImageInput('夕暮れの海辺のカフェの写真'), 'free');
assert.strictEqual(InfoPrompt.classifyImageInput('水彩画風の柴犬のイラスト'), 'free');

// 7. Unified buildImagePrompt
const mRes = InfoPrompt.buildImagePrompt('```mermaid\nflowchart TD\nA-->B\n```', '# Title', 'material');
assert.strictEqual(mRes.kind, 'mermaid');
assert.ok(mRes.prompt.includes('DIAGRAM FIDELITY'));

const mResEn = InfoPrompt.buildImagePrompt('```mermaid\nflowchart TD\nA-->B\n```', '', undefined, 'terminal', 'en');
assert.strictEqual(mResEn.kind, 'mermaid');
assert.ok(mResEn.prompt.includes('dark CLI window'));
assert.ok(mResEn.prompt.includes("'Process Diagram'"));
assert.ok(!mResEn.prompt.includes('Material Design 3'));

const iRes = InfoPrompt.buildImagePrompt('- Step 1\n- Step 2', '# Plan', 'sketchy');
assert.strictEqual(iRes.kind, 'infographic');
assert.ok(iRes.prompt.includes('Whiteboard'));
assert.ok(iRes.prompt.includes('CONTENT FIDELITY'));
assert.ok(!iRes.prompt.includes('No hand-drawn or sketchy style'));
assert.ok(!iRes.prompt.includes('28px rounded corners'));

const fRes = InfoPrompt.buildImagePrompt('夕暮れの海辺のカフェの写真', '# Note', 'material');
assert.strictEqual(fRes.kind, 'free');
assert.ok(fRes.prompt.includes('夕暮れの海辺のカフェの写真'));
assert.ok(fRes.prompt.includes('Photography direction:'));
assert.ok(fRes.prompt.includes('No unintended text'));

const illusRes = InfoPrompt.buildImagePrompt('水彩画風の柴犬', '# Note', 'material');
assert.strictEqual(illusRes.kind, 'free');
assert.ok(illusRes.prompt.includes('水彩画風の柴犬'));
assert.ok(illusRes.prompt.includes('Illustration direction:'));
assert.ok(illusRes.prompt.includes('paper-and-ink aesthetic'));

// 8. app.js generateImagePromptFromMermaid does not hardcode Material Design 3
const appSrc = readAppSources(__dirname);
const genPromptMatch = appSrc.match(/async\s+function\s+generateImagePromptFromMermaid\s*\([\s\S]*?\n  \}/);
assert.ok(genPromptMatch, 'generateImagePromptFromMermaid should exist in app.js');
assert.ok(!genPromptMatch[0].includes('Material Design 3'), 'generateImagePromptFromMermaid must not hardcode Material Design 3');
assert.ok(!genPromptMatch[0].includes('Action Blue'), 'generateImagePromptFromMermaid must not hardcode Action Blue');
assert.ok(genPromptMatch[0].includes('activeLang'), 'generateImagePromptFromMermaid must pass active language');

console.log('All InfographicPrompt tests passed.');
