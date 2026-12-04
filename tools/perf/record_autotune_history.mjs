#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name, def = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const inFile = opt('--in');
const jsonlFile = opt('--jsonl', 'docs/autotune-history.jsonl');
const mdFile = opt('--md', 'docs/AUTOTUNE_HISTORY.md');
const summaryFile = opt('--summary', '');

if (!inFile || !fs.existsSync(inFile)) {
  console.error('Missing --in <autotune.json>');
  process.exit(1);
}

const raw = fs.readFileSync(inFile, 'utf8').replace(/^\uFEFF/, '');
const bench = JSON.parse(raw);

function git(cmd, fallback = 'unknown') {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || fallback;
  } catch {
    return fallback;
  }
}

const commit = (process.env.GITHUB_SHA || git('git rev-parse --short HEAD')).slice(0, 7);
const ref = process.env.GITHUB_REF_NAME || git('git rev-parse --abbrev-ref HEAD');
const runner = process.env.RUNNER_OS
  ? `${process.env.RUNNER_OS}-${process.env.RUNNER_ARCH || 'X64'}`
  : `${process.platform}-${process.arch}`;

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

fs.mkdirSync(path.dirname(path.resolve(jsonlFile)), { recursive: true });
fs.appendFileSync(jsonlFile, JSON.stringify(entry) + '\n', 'utf8');

const rows = fs
  .readFileSync(jsonlFile, 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const fmt = (v, unit = '') => (v === null || v === undefined ? '-' : `${v}${unit}`);
const delta = (cur, prev, unit = '') => {
  if (cur == null || prev == null) return '';
  const d = Math.round((cur - prev) * 100) / 100;
  return d === 0 ? ' (±0)' : ` (${d > 0 ? '+' : ''}${d}${unit})`;
};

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
  const dateStr = String(r.timestamp || '').slice(0, 19).replace('T', ' ');
  lines.push(
    `| ${dateStr} | \`${r.commit}\` | ${r.ref} | ${r.runner} | ${fmt(r.composite)} | ${fmt(r.typingP95Ms)}${prev ? delta(r.typingP95Ms, prev.typingP95Ms) : ''} | ${fmt(r.heartbeatMaxMs)} | ${fmt(r.bulkInsertMs)}${prev ? delta(r.bulkInsertMs, prev.bulkInsertMs) : ''} | ${fmt(r.vadOvershootMs)} | ${fmt(r.findMs)} | ${fmt(r.scriptMs)}${prev ? delta(r.scriptMs, prev.scriptMs) : ''} | ${fmt(r.heapMb)} |`
  );
}

fs.mkdirSync(path.dirname(path.resolve(mdFile)), { recursive: true });
fs.writeFileSync(mdFile, lines.join('\n') + '\n', 'utf8');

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
  fs.appendFileSync(summaryFile, summary, 'utf8');
}

console.log(`Recorded autotune history entry for ${entry.commit} -> ${jsonlFile}, ${mdFile}`);
