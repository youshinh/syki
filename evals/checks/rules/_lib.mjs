import fs from 'node:fs';
import path from 'node:path';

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


export function collectFrontendHtmlFiles(repoRoot) {
  const htmlFiles = [];
  const indexHtml = path.join(repoRoot, 'frontend', 'index.html');
  if (fs.existsSync(indexHtml)) htmlFiles.push(indexHtml);
  const partialsDir = path.join(repoRoot, 'frontend', 'partials');
  if (fs.existsSync(partialsDir)) {
    const partialFiles = fs.readdirSync(partialsDir)
      .filter((f) => f.endsWith('.html'))
      .sort()
      .map((f) => path.join(partialsDir, f));
    htmlFiles.push(...partialFiles);
  }
  return htmlFiles;
}


export function stripCssCommentsPreserveLines(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

export function stripJsCommentsPreserveLines(jsText) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < jsText.length) {
    const ch = jsText[i];
    const next = jsText[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < jsText.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < jsText.length && jsText[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < jsText.length && !(jsText[i] === '*' && jsText[i + 1] === '/')) {
        out += jsText[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < jsText.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}


export function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BINARY_FILE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.svg', '.webp', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.wav', '.mp3', '.ogg', '.flac', '.webm', '.bin', '.onnx', '.gguf',
  '.zip', '.tar', '.gz', '.7z', '.exe', '.dll', '.so', '.dylib', '.pdb', '.lib', '.pdf', '.lock',
]);

export function walkNonBinaryFiles(dir, excludePaths, options = {}) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const skipDirs = options.skipDirs || null;
  const skipFile = options.skipFile || null;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'target' || ent.name === '.git' || ent.name === 'vendor') continue;
    if (ent.isDirectory() && skipDirs && skipDirs.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (excludePaths.has(path.resolve(p))) continue;
    if (ent.isDirectory()) {
      out.push(...walkNonBinaryFiles(p, excludePaths, options));
    } else {
      if (skipFile && skipFile(ent.name, p)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (BINARY_FILE_EXTS.has(ext)) continue;
      out.push(p);
    }
  }
  return out;
}
