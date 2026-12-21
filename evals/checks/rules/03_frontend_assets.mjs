import fs from 'node:fs';
import path from 'node:path';
import { walkFiles, collectFrontendHtmlFiles, escapeRegExp } from './_lib.mjs';

function checkHtmlAssetsResolve(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const html = fs.readFileSync(htmlPath, 'utf8');
  const refs = [];
  const tagRe = /<(?:script|link)\b[^>]*(?:\bsrc|\bhref)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const raw = m[1];
    if (!raw || /^(?:https?:|data:|mailto:|#|\/)/i.test(raw)) continue;
    const clean = raw.split(/[?#]/)[0];
    refs.push(clean);
  }
  const missing = [...new Set(refs)].filter((rel) => !fs.existsSync(path.join(repoRoot, 'frontend', rel)));
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'pass' : 'fail',
    detail: missing.length === 0 ? `all ${refs.length} local asset refs resolve` : `missing assets (${missing.length}): ${missing.join(', ')}`,
  };
}

export function checkHtmlDivBalance(repoRoot) {
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(htmlPath)) return { ok: false, status: 'fail', detail: 'frontend/index.html missing' };
  const htmlFiles = collectFrontendHtmlFiles(repoRoot);
  const unbalanced = [];
  for (const p of htmlFiles) {
    const html = fs.readFileSync(p, 'utf8');
    const stripped = html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
    let depth = 0;
    let minDepth = 0;
    const divRe = /<\/?div\b[^>]*>/gi;
    let m;
    while ((m = divRe.exec(stripped))) {
      if (m[0].startsWith('</')) {
        depth--;
        if (depth < minDepth) minDepth = depth;
      } else if (!m[0].endsWith('/>')) {
        depth++;
      }
    }
    if (depth !== 0 || minDepth < 0) {
      const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
      unbalanced.push(`${rel} (finalDepth=${depth}, minDepth=${minDepth})`);
    }
  }
  const ok = unbalanced.length === 0;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    detail: ok
      ? `balanced <div> tags across ${htmlFiles.length} HTML file(s)`
      : `unbalanced <div> tags in ${unbalanced.length} file(s): ${unbalanced.join('; ')}`,
  };
}

const IGNORED_FRONTEND_JS_FILES = new Set(['.DS_Store', 'Thumbs.db']);


export function checkFrontendJsReferences(repoRoot) {
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  if (!fs.existsSync(jsDir)) {
    return { ok: false, status: 'fail', detail: 'frontend/js missing' };
  }
  const prodFiles = fs.readdirSync(jsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && !ent.name.endsWith('_test.js') && !IGNORED_FRONTEND_JS_FILES.has(ent.name))
    .map((ent) => ent.name)
    .sort();
  if (prodFiles.length === 0) {
    return { ok: true, status: 'pass', detail: '0 non-test files in frontend/js' };
  }

  const filePatterns = new Map(
    prodFiles.map((name) => [name, new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(name)}(?![A-Za-z0-9_.-])`)])
  );

  const rootFiles = [];
  const indexHtml = path.join(repoRoot, 'frontend', 'index.html');
  if (fs.existsSync(indexHtml)) rootFiles.push(indexHtml);
  const partialsDir = path.join(repoRoot, 'frontend', 'partials');
  if (fs.existsSync(partialsDir)) {
    for (const f of fs.readdirSync(partialsDir).filter((n) => n.endsWith('.html')).sort()) {
      rootFiles.push(path.join(partialsDir, f));
    }
  }
  const cratesDir = path.join(repoRoot, 'crates');
  if (fs.existsSync(cratesDir)) {
    rootFiles.push(...walkFiles(cratesDir, (n) => n.endsWith('.rs'), new Set(['target', 'tests'])));
  }

  const reachable = new Set();
  const queue = [];

  const scanText = (text, selfName = null) => {
    for (const name of prodFiles) {
      if (name === selfName || reachable.has(name)) continue;
      if (filePatterns.get(name).test(text)) {
        reachable.add(name);
        queue.push(name);
      }
    }
  };

  for (const rf of rootFiles) {
    scanText(fs.readFileSync(rf, 'utf8'));
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    const curPath = path.join(jsDir, cur);
    const buf = fs.readFileSync(curPath);
    if (buf.includes(0)) continue;
    scanText(buf.toString('utf8'), cur);
  }

  const unreferenced = prodFiles.filter((name) => !reachable.has(name));
  return {
    ok: unreferenced.length === 0,
    status: unreferenced.length === 0 ? 'pass' : 'fail',
    detail: unreferenced.length === 0
      ? `all ${prodFiles.length} non-test frontend/js file(s) referenced in production`
      : `unreferenced frontend/js file(s) (${unreferenced.length}): ${unreferenced.join(', ')}`,
  };
}

const SYNC_BODY_BOOT_JS = new Set(['js/boot_look.js']);

function stripRustCfgTest(src) {
  const idx = src.search(/^[ \t]*#\[cfg\(test\)\]/m);
  return idx >= 0 ? src.slice(0, idx) : src;
}

function collectInlinedHtmlAssets(html) {
  const inlined = new Set();
  const linkRe = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = linkRe.exec(html))) {
    const rel = m[1].split(/[?#]/)[0];
    if (rel.startsWith('css/')) inlined.add(rel);
  }
  const scriptRe = /<script\b[^>]*src=["'](js\/[^"']+)["'][^>]*>\s*<\/script>/gi;
  while ((m = scriptRe.exec(html))) {
    const rel = m[1].split(/[?#]/)[0];
    if (!SYNC_BODY_BOOT_JS.has(rel)) inlined.add(rel);
  }
  return inlined;
}

export function checkFrontendAssetManifest(repoRoot) {
  const frontendDir = path.join(repoRoot, 'frontend');
  const manifestPath = path.join(frontendDir, 'asset_manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/asset_manifest.json missing' };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, status: 'fail', detail: `invalid frontend/asset_manifest.json: ${err.message}` };
  }

  const issues = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 'fail', detail: 'frontend/asset_manifest.json root must be an object' };
  }
  if (parsed.version !== 1) {
    issues.push(`unsupported manifest version: ${JSON.stringify(parsed.version)} (expected 1)`);
  }
  if (!Array.isArray(parsed.assets)) {
    return { ok: false, status: 'fail', detail: 'frontend/asset_manifest.json missing assets array' };
  }

  const manifestEntries = [];
  const manifestSet = new Set();
  const invalidEntries = [];
  const duplicateEntries = [];
  const missingOnDisk = [];

  for (const item of parsed.assets) {
    if (typeof item !== 'string' || item.length === 0) {
      invalidEntries.push(String(item));
      continue;
    }
    if (
      item.startsWith('/') ||
      item.includes('\\') ||
      item.includes('"') ||
      item.split('/').some((seg) => !seg || seg === '.' || seg === '..') ||
      item.endsWith('_test.js')
    ) {
      invalidEntries.push(item);
      continue;
    }
    if (manifestSet.has(item)) {
      duplicateEntries.push(item);
      continue;
    }
    manifestSet.add(item);
    manifestEntries.push(item);
    const fullPath = path.join(frontendDir, item);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      missingOnDisk.push(item);
    }
  }

  if (invalidEntries.length > 0) {
    issues.push(`invalid manifest path(s) (${invalidEntries.length}): ${invalidEntries.slice(0, 8).join(', ')}`);
  }
  if (duplicateEntries.length > 0) {
    issues.push(`duplicate manifest path(s) (${duplicateEntries.length}): ${duplicateEntries.slice(0, 8).join(', ')}`);
  }
  if (missingOnDisk.length > 0) {
    issues.push(`missing on disk (${missingOnDisk.length}): ${missingOnDisk.slice(0, 8).join(', ')}`);
  }

  const sortedEntries = [...manifestEntries].sort();
  if (manifestEntries.some((entry, idx) => entry !== sortedEntries[idx])) {
    issues.push('manifest assets array must be sorted lexicographically');
  }

  const indexHtmlPath = path.join(frontendDir, 'index.html');
  const indexHtml = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : '';
  const inlinedAssets = collectInlinedHtmlAssets(indexHtml);

  const alreadyInlined = manifestEntries.filter((rel) => inlinedAssets.has(rel));
  if (alreadyInlined.length > 0) {
    issues.push(`already inlined by index.html (${alreadyInlined.length}): ${alreadyInlined.slice(0, 8).join(', ')}`);
  }

  // Collect all candidate non-test files on disk under frontend/
  const allFrontendFiles = walkFiles(
    frontendDir,
    (name) => !name.endsWith('_test.js') && !IGNORED_FRONTEND_JS_FILES.has(name),
    new Set(['node_modules', '.git']),
  )
    .map((abs) => path.relative(frontendDir, abs).replace(/\\/g, '/'))
    .filter((rel) => rel !== 'index.html' && rel !== 'asset_manifest.json' && !rel.startsWith('resources/'))
    .sort();

  const candidateSet = new Set(allFrontendFiles);
  const candidatePatterns = new Map(
    allFrontendFiles.map((rel) => {
      const token = rel.startsWith('js/') && !rel.slice(3).includes('/') ? rel.slice(3) : rel;
      return [rel, new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(token)}(?![A-Za-z0-9_.-])`)];
    })
  );

  const visited = new Set();
  const queue = [];
  const reachableStandalone = new Set();

  const markReachable = (rel) => {
    if (!candidateSet.has(rel)) return;
    if (!inlinedAssets.has(rel)) {
      reachableStandalone.add(rel);
    }
    if (!visited.has(rel)) {
      visited.add(rel);
      queue.push(rel);
    }
  };

  const scanText = (text, selfRel = null) => {
    for (const rel of allFrontendFiles) {
      if (rel === selfRel || visited.has(rel)) continue;
      if (candidatePatterns.get(rel).test(text)) {
        markReachable(rel);
      }
    }
  };

  const scanCssUrls = (cssText, cssRel) => {
    const baseDir = path.posix.dirname(cssRel);
    const urlRe = /url\(\s*['"]?([^'")]+)['"]?\s*\)/gi;
    let m;
    while ((m = urlRe.exec(cssText))) {
      const raw = m[1].trim();
      if (!raw || /^(?:data:|https?:|#)/i.test(raw)) continue;
      const clean = raw.split(/[?#]/)[0];
      const resolved = path.posix.normalize(path.posix.join(baseDir, clean));
      markReachable(resolved);
    }
  };

  if (indexHtml) {
    scanText(indexHtml);
  }

  const cratesDir = path.join(repoRoot, 'crates');
  if (fs.existsSync(cratesDir)) {
    const rsFiles = walkFiles(cratesDir, (n) => n.endsWith('.rs'), new Set(['target', 'tests']));
    for (const rf of rsFiles) {
      const prodRust = stripRustCfgTest(fs.readFileSync(rf, 'utf8'));
      scanText(prodRust);
    }
  }

  while (queue.length > 0) {
    const curRel = queue.shift();
    const curPath = path.join(frontendDir, curRel);
    const ext = path.extname(curRel).toLowerCase();
    if (!['.js', '.mjs', '.html', '.css'].includes(ext)) continue;
    const buf = fs.readFileSync(curPath);
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    scanText(text, curRel);
    if (ext === '.css') {
      scanCssUrls(text, curRel);
    }
  }

  const missingFromManifest = [...reachableStandalone].filter((rel) => !manifestSet.has(rel)).sort();
  if (missingFromManifest.length > 0) {
    issues.push(`production asset(s) missing from manifest (${missingFromManifest.length}): ${missingFromManifest.slice(0, 8).join(', ')}`);
  }

  const unreferencedInManifest = manifestEntries.filter(
    (rel) => !missingOnDisk.includes(rel) && !alreadyInlined.includes(rel) && !reachableStandalone.has(rel)
  );
  if (unreferencedInManifest.length > 0) {
    issues.push(`unreferenced manifest asset(s) (${unreferencedInManifest.length}): ${unreferencedInManifest.slice(0, 8).join(', ')}`);
  }

  return {
    ok: issues.length === 0,
    status: issues.length === 0 ? 'pass' : 'fail',
    detail: issues.length === 0
      ? `asset_manifest.json v1 valid (${manifestEntries.length} standalone asset(s) aligned with production references)`
      : issues.join('; '),
  };
}


const MAX_INDEX_SYNC_SCRIPTS = 35;
const MAX_INDEX_SCRIPT_BYTES = 2_150_000;

function checkFrontendStartupBudget(repoRoot) {
  const indexPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(indexPath)) {
    return { ok: false, status: 'fail', detail: 'missing frontend/index.html' };
  }
  const html = fs.readFileSync(indexPath, 'utf8');
  const scriptRe = /<script\b([^>]*)src=["']([^"']+)["'][^>]*>/gi;
  let syncCount = 0;
  let totalBytes = 0;
  let m;
  while ((m = scriptRe.exec(html))) {
    const attrs = m[1] || '';
    const rawSrc = (m[2] || '').split('?')[0];
    if (!/\b(?:defer|async)\b/i.test(attrs)) syncCount += 1;
    const assetPath = path.join(repoRoot, 'frontend', rawSrc);
    if (fs.existsSync(assetPath)) {
      totalBytes += fs.statSync(assetPath).size;
    }
  }
  const problems = [];
  if (syncCount > MAX_INDEX_SYNC_SCRIPTS) {
    problems.push(`sync <script> count ${syncCount} > ${MAX_INDEX_SYNC_SCRIPTS} (defer new scripts into /__boot_deferred.js or lazy load)`);
  }
  if (totalBytes > MAX_INDEX_SCRIPT_BYTES) {
    problems.push(`startup JS total ${totalBytes} bytes > ${MAX_INDEX_SCRIPT_BYTES} bytes`);
  }
  if (problems.length > 0) {
    return { ok: false, status: 'fail', detail: problems.join('; ') };
  }
  return { ok: true, status: 'pass', detail: `${syncCount}/${MAX_INDEX_SYNC_SCRIPTS} sync <script> tag(s), ${totalBytes}/${MAX_INDEX_SCRIPT_BYTES} bytes` };
}

export function run(repoRoot) {
  return {
    'frontend.html_assets_resolve': checkHtmlAssetsResolve(repoRoot),
    'frontend.startup_budget': checkFrontendStartupBudget(repoRoot),
    'frontend.js_referenced': checkFrontendJsReferences(repoRoot),
    'frontend.asset_manifest': checkFrontendAssetManifest(repoRoot),
    'frontend.html_div_balance': checkHtmlDivBalance(repoRoot),
  };
}
