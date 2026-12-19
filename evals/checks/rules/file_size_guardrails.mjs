// Automated file-size guardrails to prevent monolith regrowth after vertical domain splits.
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from './common.mjs';

export const FILE_SIZE_GUARDRAILS = [
  {
    id: 'rpc_dispatch',
    kind: 'dir',
    relPath: 'crates/syki-win/src/rpc_dispatch',
    ext: '.rs',
    maxLines: 1500,
  },
  {
    id: 'webview_host',
    kind: 'dir',
    relPath: 'crates/syki-win/src/webview_host',
    ext: '.rs',
    maxLines: 1500,
  },
  {
    id: 'frontend_app_js',
    kind: 'file',
    relPath: 'frontend/js/app.js',
    maxLines: 5000,
  },
  {
    id: 'frontend_style_css',
    kind: 'file',
    relPath: 'frontend/css/style.css',
    maxLines: 2500,
  },
  {
    id: 'frontend_i18n_domains',
    kind: 'dir',
    relPath: 'frontend/js/i18n',
    ext: '.js',
    maxLines: 800,
  },
  {
    id: 'static_contract_entrypoint',
    kind: 'file',
    relPath: 'evals/checks/static_contract.mjs',
    maxLines: 500,
  },
];

export function countFileLines(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  if (src.length === 0) return 0;
  return src.split(/\r?\n/).length;
}

export function checkFileSizeGuardrails(repoRoot, guardrails = FILE_SIZE_GUARDRAILS) {
  const violations = [];
  let checkedFiles = 0;

  for (const rule of guardrails) {
    const absTarget = path.join(repoRoot, rule.relPath);
    if (rule.kind === 'file') {
      if (!fs.existsSync(absTarget)) {
        violations.push(`${rule.relPath} missing`);
        continue;
      }
      checkedFiles++;
      const lines = countFileLines(absTarget);
      if (lines > rule.maxLines) {
        violations.push(`${rule.relPath}: ${lines} lines > ${rule.maxLines} max`);
      }
    } else if (rule.kind === 'dir') {
      if (!fs.existsSync(absTarget)) {
        violations.push(`${rule.relPath}/ missing`);
        continue;
      }
      const files = walkFiles(absTarget, (n) => !rule.ext || n.endsWith(rule.ext)).sort();
      if (files.length === 0) {
        violations.push(`${rule.relPath}/ contains 0 matching files`);
        continue;
      }
      for (const f of files) {
        checkedFiles++;
        const lines = countFileLines(f);
        if (lines > rule.maxLines) {
          const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
          violations.push(`${rel}: ${lines} lines > ${rule.maxLines} max`);
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    status: violations.length === 0 ? 'pass' : 'fail',
    detail: violations.length === 0
      ? `${checkedFiles} guarded file(s) within line-count ceilings across ${guardrails.length} rule(s)`
      : `${violations.length} file-size violation(s): ${violations.join('; ')}`,
  };
}
