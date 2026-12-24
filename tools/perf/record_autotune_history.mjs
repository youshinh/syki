#!/usr/bin/env node
import {
  appendAndReadJsonl,
  appendSummaryFile,
  delta,
  fmt,
  formatUtcTimestamp,
  getGitMeta,
  parseHistoryArgs,
  requireJsonInput,
  writeMarkdownFile,
} from './_history_lib.mjs';

const { inFile, jsonlFile, mdFile, summaryFile } = parseHistoryArgs(process.argv.slice(2), {
  jsonl: 'docs/autotune-history.jsonl',
  md: 'docs/AUTOTUNE_HISTORY.md',
  summary: '',
});

const bench = requireJsonInput(inFile, 'Missing --in <autotune.json>');
const { commit, ref, runner } = getGitMeta();

const kb = bench.browser?.keyboard || {};
const voice = bench.browser?.voice || {};
const proc = bench.browser?.processing || {};
const scores = bench.scores || {};
const traceAppReady = bench.native?.trace?.app_ready?.warmMedianMs ?? null;

const entry = {
  timestamp: new Date().toISOString(),
  commit,
  ref,
  runner,
  composite: scores.composite ?? null,
  typingMedianMs: kb.typingMedianMs ?? null,
  typingP95Ms: kb.typingP95Ms ?? null,
  heartbeatMaxMs: kb.heartbeatMaxMs ?? null,
  bulkInsertMs: kb.bulkInsertMs ?? null,
  vadOvershootMs: voice.vadOvershootMs ?? null,
  anchorRoundtripMs: voice.anchorRoundtripMs ?? null,
  scriptMs: proc.scriptMs ?? null,
  layoutMs: proc.layoutMs ?? null,
  taskMs: proc.taskMs ?? null,
  findMs: proc.findMs ?? null,
  heapMb: proc.heapMb ?? null,
  traceAppReadyWarmMs: traceAppReady,
};

const rows = appendAndReadJsonl(jsonlFile, entry);

const lines = [
  '# syki Multi-Axis Processing Speed History',
  '',
  'リリース / CI ごとに記録したタイピング・一括挿入・音声 VAD・ノート検索・スクリプト処理負荷の履歴です。',
  '',
  '| Date (UTC) | Commit | Ref | Runner | Composite | Typing P95 (ms) | Heartbeat Max (ms) | Bulk 1500L (ms) | VAD Overshoot (ms) | Find 1500L (ms) | Script (ms) | Heap (MB) |',
  '|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
];

for (let i = rows.length - 1; i >= 0; i--) {
  const r = rows[i];
  const prev = i > 0 ? rows[i - 1] : null;
  const dateStr = formatUtcTimestamp(r.timestamp);
  lines.push(
    `| ${dateStr} | \`${r.commit}\` | ${r.ref} | ${r.runner} | ${fmt(r.composite)} | ${fmt(r.typingP95Ms)}${prev ? delta(r.typingP95Ms, prev.typingP95Ms) : ''} | ${fmt(r.heartbeatMaxMs)} | ${fmt(r.bulkInsertMs)}${prev ? delta(r.bulkInsertMs, prev.bulkInsertMs) : ''} | ${fmt(r.vadOvershootMs)} | ${fmt(r.findMs)} | ${fmt(r.scriptMs)}${prev ? delta(r.scriptMs, prev.scriptMs) : ''} | ${fmt(r.heapMb)} |`
  );
}

writeMarkdownFile(mdFile, lines.join('\n') + '\n');

if (summaryFile) {
  const latest = rows[rows.length - 1];
  const prev = rows.length > 1 ? rows[rows.length - 2] : null;
  const summary = [
    '### syki Multi-Axis Processing Speed',
    `- **Typing P95**: **${fmt(latest.typingP95Ms, ' ms')}**${prev ? delta(latest.typingP95Ms, prev.typingP95Ms, ' ms') : ''} (median: ${fmt(latest.typingMedianMs, ' ms')}, heartbeatMax: ${fmt(latest.heartbeatMaxMs, ' ms')})`,
    `- **Bulk Insert (1500 lines)**: **${fmt(latest.bulkInsertMs, ' ms')}**${prev ? delta(latest.bulkInsertMs, prev.bulkInsertMs, ' ms') : ''}`,
    `- **Find (1500 lines)**: **${fmt(latest.findMs, ' ms')}** | **Script**: ${fmt(latest.scriptMs, ' ms')} | **Heap**: ${fmt(latest.heapMb, ' MB')}`,
    `- **VAD Overshoot**: ${fmt(latest.vadOvershootMs, ' ms')} | **Anchor Roundtrip**: ${fmt(latest.anchorRoundtripMs, ' ms')}`,
    '',
  ].join('\n');
  appendSummaryFile(summaryFile, summary);
}

console.log(`Recorded autotune history entry for ${entry.commit} -> ${jsonlFile}, ${mdFile}`);
