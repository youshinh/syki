import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from './_lib.mjs';

function checkRustWorkspace(repoRoot) {
  const cargoPath = path.join(repoRoot, 'Cargo.toml');
  if (!fs.existsSync(cargoPath)) {
    return { ok: false, status: 'pending', detail: 'Cargo.toml not created yet (#01)' };
  }
  const txt = fs.readFileSync(cargoPath, 'utf8');
  const needed = ['syki-core', 'syki-win', 'syki-gui', 'syki-cli'];
  const missing = needed.filter((c) => !txt.includes(c));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0 ? 'Cargo workspace defines all 4 crates' : `missing crates: ${missing.join(', ')}`,
  };
}

function checkRustStaticPattern(repoRoot, pattern, label, excludePrefixes = []) {
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: `crates/ not created yet (#01) for ${label}` };
  }
  const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs') || n === 'Cargo.toml').filter((p) => {
    const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
    return !excludePrefixes.some((prefix) => rel.startsWith(prefix));
  });
  const hits = [];
  for (const p of rsFiles) {
    const txt = fs.readFileSync(p, 'utf8');
    if (pattern.test(txt)) hits.push(path.relative(repoRoot, p));
  }
  return {
    ok: hits.length === 0,
    status: hits.length === 0 ? 'pass' : 'fail',
    detail: hits.length === 0 ? `0 ${label} occurrences across ${rsFiles.length} Rust file(s)` : `${label} found in: ${hits.join(', ')}`,
  };
}

// Dynamically constructed translation keys verified in runtime callers.
// Keep this allowlist minimal and cite the caller for every entry.

export function run(repoRoot) {
  return {
    'rust.workspace_present': checkRustWorkspace(repoRoot),
    'rust.zero_powershell_static': checkRustStaticPattern(repoRoot, /powershell(?:\.exe)?/i, 'powershell'),
    'rust.zero_macos_static': checkRustStaticPattern(repoRoot, /target_os\s*=\s*"macos"|\b(?:objc|cocoa|core_foundation)\b/i, 'macOS/objc', ['crates/syki-mac/']),
  };
}
