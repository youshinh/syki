import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

export function parseHistoryArgs(argv, defaults = {}) {
  const args = Array.isArray(argv) ? argv : process.argv.slice(2);
  const opt = (name, def = '') => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  return {
    inFile: opt('--in'),
    jsonlFile: opt('--jsonl', defaults.jsonl || ''),
    mdFile: opt('--md', defaults.md || ''),
    summaryFile: opt('--summary', defaults.summary || ''),
  };
}

export function readJsonStripBom(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

export function requireJsonInput(inFile, missingMessage) {
  if (!inFile || !fs.existsSync(inFile)) {
    console.error(missingMessage);
    process.exit(1);
  }
  return readJsonStripBom(inFile);
}

export function git(cmd, fallback = 'unknown') {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || fallback;
  } catch {
    return fallback;
  }
}

export function getGitMeta() {
  const commit = (process.env.GITHUB_SHA || git('git rev-parse --short HEAD')).slice(0, 7);
  const ref = process.env.GITHUB_REF_NAME || git('git rev-parse --abbrev-ref HEAD');
  const runner = process.env.RUNNER_OS
    ? `${process.env.RUNNER_OS}-${process.env.RUNNER_ARCH || 'X64'}`
    : `${process.platform}-${process.arch}`;
  return { commit, ref, runner };
}

export function appendAndReadJsonl(jsonlFile, entry) {
  fs.mkdirSync(path.dirname(path.resolve(jsonlFile)), { recursive: true });
  fs.appendFileSync(jsonlFile, JSON.stringify(entry) + '\n', 'utf8');
  return fs
    .readFileSync(jsonlFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function writeMarkdownFile(mdFile, content) {
  fs.mkdirSync(path.dirname(path.resolve(mdFile)), { recursive: true });
  fs.writeFileSync(mdFile, content, 'utf8');
}

export function appendSummaryFile(summaryFile, content) {
  if (!summaryFile) return;
  fs.appendFileSync(summaryFile, content, 'utf8');
}

export const fmt = (v, unit = '') => (v === null || v === undefined ? '-' : `${v}${unit}`);

export const delta = (cur, prev, unit = '') => {
  if (cur == null || prev == null) return '';
  const d = Math.round((cur - prev) * 100) / 100;
  return d === 0 ? ' (±0)' : ` (${d > 0 ? '+' : ''}${d}${unit})`;
};

export const formatUtcTimestamp = (ts) => String(ts || '').slice(0, 19).replace('T', ' ');
