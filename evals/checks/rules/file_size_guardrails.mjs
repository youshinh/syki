// Automated line-count guardrails to prevent monolith regrowth in split domains.
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from './shared.mjs';

export const FILE_SIZE_LIMITS = {
  singleFiles: [
    { rel: 'frontend/js/app.js', maxLines: 5000 },
    { rel: 'frontend/css/style.css', maxLines: 2500 },
    { rel: 'evals/checks/static_contract.mjs', maxLines: 500 },
  ],
  directories: [
    { rel: 'crates/syki-win/src/rpc_dispatch', ext: '.rs', maxLines: 1500 },
    { rel: 'crates/syki-win/src/webview_host', ext: '.rs', maxLines: 1500 },
    { rel: 'frontend/js/i18n', ext: '.js', maxLines: 800 },
  ],
};

function countLines(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  if (text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

export function checkFileSizeGuardrails(repoRoot, limits = FILE_SIZE_LIMITS) {
  const violations = [];
  let checkedCount = 0;

  for (const rule of limits.singleFiles || []) {
    const abs = path.join(repoRoot, rule.rel);
    if (!fs.existsSync(abs)) continue;
    checkedCount++;
    const lines = countLines(abs);
    if (lines > rule.maxLines) {
      violations.push(`${rule.rel}: ${lines} lines > max ${rule.maxLines}`);
    }
  }

  for (const dirRule of limits.directories || []) {
    const absDir = path.join(repoRoot, dirRule.rel);
    if (!fs.existsSync(absDir)) continue;
    const files = walkFiles(absDir, (name) => name.endsWith(dirRule.ext)).sort();
    for (const filePath of files) {
      checkedCount++;
      const lines = countLines(filePath);
      if (lines > dirRule.maxLines) {
        const rel = path.relative(repoRoot, filePath).replace(/\\/g, '/');
        violations.push(`${rel}: ${lines} lines > max ${dirRule.maxLines}`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    status: violations.length === 0 ? 'pass' : 'fail',
    detail: violations.length === 0
      ? `all ${checkedCount} guarded file(s) within line-count limits`
      : `file-size guardrail exceeded (${violations.length}): ${violations.slice(0, 8).join('; ')}`,
  };
}
