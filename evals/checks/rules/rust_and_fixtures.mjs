// Compatibility fixture and Rust workspace static checks.
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from './common.mjs';

export function checkFixturesValid(repoRoot) {
  const fx = path.join(repoRoot, 'evals', 'fixtures');
  const probs = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(fx, 'config_v1_legacy.json'), 'utf8'));
    if (!cfg.general || !cfg.semantic || !cfg.ocr || !cfg.gitSync) probs.push('config_v1_legacy.json missing expected sections');

    const s17 = path.join(fx, 'scraps', '2026-09-17.md');
    const s15 = path.join(fx, 'scraps', '2026-09-15.md');
    if (!fs.existsSync(s17) || !fs.existsSync(s15)) probs.push('UTF-8 scrap fixtures missing');

    const sjis = fs.readFileSync(path.join(fx, 'scraps', 'shift_jis_note.md'));
    const decodedUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(sjis);
    if (!decodedUtf8.includes('\uFFFD')) probs.push('shift_jis_note.md unexpectedly valid UTF-8');

    const chunksPath = path.join(fx, 'semindex', 'chunks.jsonl');
    const vecsPath = path.join(fx, 'semindex', 'vectors.bin');
    const man = JSON.parse(fs.readFileSync(path.join(fx, 'semindex', 'manifest.json'), 'utf8'));
    const vecs = fs.readFileSync(vecsPath);
    if (vecs.subarray(0, 4).toString('ascii') !== 'MDSV') probs.push('vectors.bin bad magic');
    if (vecs.readUInt32LE(4) !== 1 || vecs.readUInt32LE(8) !== 4) probs.push('vectors.bin bad header');
    if (vecs.length !== 16 + man.vecs * man.dim * 4) probs.push('vectors.bin size mismatch');
    if (fs.statSync(chunksPath).size !== man.metas_bytes) probs.push('manifest.json metas_bytes mismatch');

    const ipc = JSON.parse(fs.readFileSync(path.join(fx, 'ipc_auth_vectors.json'), 'utf8'));
    if (!Array.isArray(ipc.cases) || ipc.cases.length < 8) probs.push('ipc_auth_vectors.json incomplete');

    const wav = fs.readFileSync(path.join(fx, 'audio', 'tone_44100_stereo.wav'));
    if (wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') probs.push('audio wav bad header');

    const png = fs.readFileSync(path.join(fx, 'images', 'sample_ocr.png'));
    if (!png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) probs.push('sample_ocr.png bad magic');
  } catch (err) {
    probs.push(err.message);
  }
  return {
    ok: probs.length === 0,
    status: probs.length === 0 ? 'pass' : 'fail',
    detail: probs.length === 0 ? 'all 7 fixture sets valid' : probs.join('; '),
  };
}

export function checkRustWorkspace(repoRoot) {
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

export function checkRustStaticPattern(repoRoot, pattern, label) {
  const cratesDir = path.join(repoRoot, 'crates');
  if (!fs.existsSync(cratesDir)) {
    return { ok: false, status: 'pending', detail: `crates/ not created yet (#01) for ${label}` };
  }
  const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs') || n === 'Cargo.toml');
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
