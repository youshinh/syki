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
  jsonl: 'docs/perf-history.jsonl',
  md: 'docs/PERF_HISTORY.md',
  summary: '',
});

const bench = requireJsonInput(inFile, 'Missing --in <bench.json>');
const { commit, ref, runner } = getGitMeta();

const entry = {
  timestamp: new Date().toISOString(),
  commit,
  ref,
  runner,
  sykiExeMb: bench.sykiExeMb ?? null,
  sykiCliExeMb: bench.sykiCliExeMb ?? null,
  coldAppReadyMs: bench.coldAppReadyMs ?? null,
  warmAppReadyMedianMs: bench.warmAppReadyMedianMs ?? null,
  attachedPwsMb: bench.attached?.totalPwsMb ?? null,
  attachedWsMb: bench.attached?.totalWsMb ?? null,
  suspendedPwsMb: bench.suspendedLowMem?.totalPwsMb ?? null,
  detachedPwsMb: bench.detached?.totalPwsMb ?? null,
  appOnlyPwsMb: bench.detached?.appPwsMb ?? bench.attached?.appPwsMb ?? null,
  suspendedWakeMs: bench.suspendedWakeMs ?? null,
  reattachWakeMs: bench.reattachWakeMs ?? null,
};

const rows = appendAndReadJsonl(jsonlFile, entry);

const lines = [
  '# syki Performance & Memory History',
  '',
  'CI / デプロイごとに同一指標で記録した起動速度・省メモリ・バイナリサイズの履歴です。',
  '',
  '| Date (UTC) | Commit | Ref | Runner | Warm `app_ready` (ms) | Cold `app_ready` (ms) | Attached PWS (MB) | Detached PWS (MB) | `syki.exe` (MB) |',
  '|---|---|---|---|---:|---:|---:|---:|---:|',
];

for (let i = rows.length - 1; i >= 0; i--) {
  const r = rows[i];
  const prev = i > 0 ? rows[i - 1] : null;
  const dateStr = formatUtcTimestamp(r.timestamp);
  lines.push(
    `| ${dateStr} | \`${r.commit}\` | ${r.ref} | ${r.runner} | ${fmt(r.warmAppReadyMedianMs)}${prev ? delta(r.warmAppReadyMedianMs, prev.warmAppReadyMedianMs) : ''} | ${fmt(r.coldAppReadyMs)} | ${fmt(r.attachedPwsMb)}${prev ? delta(r.attachedPwsMb, prev.attachedPwsMb) : ''} | ${fmt(r.detachedPwsMb)} | ${fmt(r.sykiExeMb)} |`
  );
}

writeMarkdownFile(mdFile, lines.join('\n') + '\n');

if (summaryFile) {
  const latest = rows[rows.length - 1];
  const prev = rows.length > 1 ? rows[rows.length - 2] : null;
  const summary = [
    '### syki Deploy Perf & Memory Gate',
    `- **Commit**: \`${latest.commit}\` (${latest.ref})`,
    `- **Warm \`app_ready\`**: **${fmt(latest.warmAppReadyMedianMs, ' ms')}**${prev ? delta(latest.warmAppReadyMedianMs, prev.warmAppReadyMedianMs, ' ms') : ''}`,
    `- **Cold \`app_ready\`**: ${fmt(latest.coldAppReadyMs, ' ms')}`,
    `- **Attached PWS**: **${fmt(latest.attachedPwsMb, ' MB')}**${prev ? delta(latest.attachedPwsMb, prev.attachedPwsMb, ' MB') : ''}`,
    `- **Detached PWS**: ${fmt(latest.detachedPwsMb, ' MB')} (app-only: ${fmt(latest.appOnlyPwsMb, ' MB')})`,
    `- **Binary size**: \`syki.exe\` ${fmt(latest.sykiExeMb, ' MB')} / \`syki-cli.exe\` ${fmt(latest.sykiCliExeMb, ' MB')}`,
    '',
  ].join('\n');
  appendSummaryFile(summaryFile, summary);
}

console.log(`Recorded perf history entry for ${entry.commit} -> ${jsonlFile}, ${mdFile}`);
