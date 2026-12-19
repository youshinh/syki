// Shared filesystem helpers for static contract rules.
import fs from 'node:fs';
import path from 'node:path';

export const BINARY_FILE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp',
  '.wav', '.mp3', '.ogg', '.flac',
  '.bin', '.exe', '.dll', '.so', '.dylib', '.pdb', '.lib',
  '.pdf', '.zip', '.gz', '.tar', '.7z',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
]);

export function stripCssCommentsPreserveLines(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

export function walkFiles(dir, extFilter, skipDirs = null) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory() && skipDirs && skipDirs.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p, extFilter, skipDirs));
    else if (!extFilter || extFilter(ent.name)) out.push(p);
  }
  return out;
}

export function walkNonBinaryFiles(dir, excludePaths, options = {}) {
  const { skipDirs = null, skipFile = null } = options;
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'target' || ent.name === '.git') continue;
    if (ent.isDirectory() && skipDirs && skipDirs.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkNonBinaryFiles(p, excludePaths, options));
    } else {
      if (excludePaths.has(path.resolve(p))) continue;
      if (skipFile && skipFile(ent.name, p)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (BINARY_FILE_EXTS.has(ext)) continue;
      out.push(p);
    }
  }
  return out;
}
