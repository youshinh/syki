// Frontend HTML, JS reference, asset manifest, syntax, backend proxy, and test helper checks.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  collectFrontendHtmlFiles,
  escapeRegExp,
  walkFiles,
} from './common.mjs';

export function checkHtmlAssetsResolve(repoRoot) {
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
  const featuresDir = path.join(jsDir, 'features');
  if (fs.existsSync(featuresDir)) {
    for (const ent of fs.readdirSync(featuresDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.js') && !ent.name.endsWith('_test.js')) {
        prodFiles.push(`features/${ent.name}`);
      }
    }
    prodFiles.sort();
  }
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

export function checkJsSyntax(repoRoot) {
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  if (!fs.existsSync(jsDir)) return { ok: false, status: 'fail', detail: 'frontend/js missing' };
  const files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort();
  const bad = [];
  for (const f of files) {
    const res = spawnSync(process.execPath, ['--check', path.join(jsDir, f)], { encoding: 'utf8' });
    if (res.status !== 0) bad.push(`${f}: ${(res.stderr || '').trim().split('\n')[0]}`);
  }
  return {
    ok: bad.length === 0,
    status: bad.length === 0 ? 'pass' : 'fail',
    detail: bad.length === 0 ? `${files.length} JS file(s) pass node --check` : `syntax errors: ${bad.join('; ')}`,
  };
}

export function checkPluginJsSyntax(repoRoot) {
  const pluginsDir = path.join(repoRoot, 'examples', 'plugins');
  if (!fs.existsSync(pluginsDir)) {
    return { ok: false, status: 'fail', detail: 'examples/plugins missing' };
  }
  const files = walkFiles(pluginsDir, (n) => n.endsWith('.js')).sort();
  if (files.length === 0) {
    return { ok: false, status: 'fail', detail: 'no .js files found under examples/plugins' };
  }
  const bad = [];
  for (const filePath of files) {
    const res = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
    if (res.status !== 0) {
      const rel = path.relative(repoRoot, filePath).replace(/\\/g, '/');
      bad.push(`${rel}: ${(res.stderr || '').trim().split('\n')[0]}`);
    }
  }
  return {
    ok: bad.length === 0,
    status: bad.length === 0 ? 'pass' : 'fail',
    detail: bad.length === 0
      ? `${files.length} bundled plugin JS file(s) pass node --check`
      : `syntax errors: ${bad.join('; ')}`,
  };
}

const SCRIPT_SYNTAX_DIRS = ['tools', 'tests', 'evals'];
const SCRIPT_SYNTAX_SKIP_DIRS = new Set(['node_modules', 'target', '.git']);

export function checkScriptsJsSyntax(repoRoot) {
  const missingDirs = SCRIPT_SYNTAX_DIRS.filter((dir) => !fs.existsSync(path.join(repoRoot, dir)));
  if (missingDirs.length > 0) {
    return {
      ok: false,
      status: 'fail',
      detail: `missing script director${missingDirs.length === 1 ? 'y' : 'ies'}: ${missingDirs.join(', ')}`,
    };
  }
  const files = SCRIPT_SYNTAX_DIRS
    .flatMap((dir) => walkFiles(
      path.join(repoRoot, dir),
      (n) => n.endsWith('.js') || n.endsWith('.mjs'),
      SCRIPT_SYNTAX_SKIP_DIRS,
    ))
    .sort();
  if (files.length === 0) {
    return {
      ok: false,
      status: 'fail',
      detail: 'no .js/.mjs files found under tools/, tests/, evals/',
    };
  }
  const bad = [];
  for (const filePath of files) {
    const res = spawnSync(process.execPath, ['--check', filePath], { encoding: 'utf8' });
    if (res.status !== 0) {
      const rel = path.relative(repoRoot, filePath).replace(/\\/g, '/');
      const firstLine = (res.stderr || res.error?.message || '').trim().split(/\r?\n/)[0];
      bad.push(`${rel}: ${firstLine}`);
    }
  }
  return {
    ok: bad.length === 0,
    status: bad.length === 0 ? 'pass' : 'fail',
    detail: bad.length === 0
      ? `${files.length} script JS/MJS file(s) under tools/, tests/, evals/ pass node --check`
      : `syntax errors: ${bad.join('; ')}`,
  };
}

export function checkBackendProxyPresent(repoRoot) {
  const proxyPath = path.join(repoRoot, 'frontend', 'js', 'backend_proxy.js');
  const htmlPath = path.join(repoRoot, 'frontend', 'index.html');
  if (!fs.existsSync(proxyPath)) {
    return { ok: false, status: 'fail', detail: 'frontend/js/backend_proxy.js not created yet (#04)' };
  }
  const src = fs.readFileSync(proxyPath, 'utf8');
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
  const idxProxy = html.indexOf('js/backend_proxy.js');
  const idxPlatform = html.indexOf('js/platform.js');
  const hasPostMessage = /postMessage|webview\.postMessage/i.test(src);
  const ok = idxProxy >= 0 && idxPlatform > idxProxy && hasPostMessage;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    detail: ok ? 'backend_proxy.js present and ordered before platform.js' : `proxyOrder=${idxProxy}<${idxPlatform}, hasPostMessage=${hasPostMessage}`,
  };
}

const DISALLOWED_TEST_HELPER_PATTERNS = [
  {
    id: 'inline extractFunction',
    re: /\b(?:function\s+extractFunction\b|(?:const|let|var)\s+extractFunction\s*=)/,
    hint: 'use tests/helpers/source_extract.js (extractFunctionSource)',
  },
  {
    id: 'inline extractSlice',
    re: /\b(?:function\s+extractSlice\b|(?:const|let|var)\s+extractSlice\s*=)/,
    hint: 'use tests/helpers/source_extract.js (extractSlice)',
  },
  {
    id: 'inline createGuardTracker',
    re: /\b(?:function\s+createGuardTracker\b|(?:const|let|var)\s+createGuardTracker\s*=)/,
    hint: 'use tests/helpers/vm_harness.js (createGuardTracker)',
  },
  {
    id: 'inline richEl',
    re: /\b(?:function\s+richEl\b|(?:const|let|var)\s+richEl\s*=)/,
    hint: 'use tests/helpers/mock_dom.js (createMockNode)',
  },
  {
    id: 'inline fakeEditor with setRangeText',
    re: /\b(?:function\s+fakeEditor\b|(?:const|let|var)\s+fakeEditor\s*=)/,
    extraRe: /\bsetRangeText\s*\(/,
    hint: 'use tests/helpers/mock_dom.js (createMockTextarea)',
  },
  {
    id: 'inline class MockClassList',
    re: /\bclass\s+MockClassList\b/,
    hint: 'use tests/helpers/mock_dom.js (createMockClassList)',
  },
  {
    id: 'standalone class MockElement',
    re: /\bclass\s+MockElement\s*\{/,
    hint: 'use tests/helpers/mock_dom.js (createMockNode)',
  },
];

export function findDisallowedTestHelperBoilerplate(src) {
  const hits = [];
  for (const rule of DISALLOWED_TEST_HELPER_PATTERNS) {
    if (rule.re.test(src) && (!rule.extraRe || rule.extraRe.test(src))) {
      hits.push(`${rule.id} (${rule.hint})`);
    }
  }
  return hits;
}

export function checkFrontendTestHelperContract(repoRoot) {
  const jsDir = path.join(repoRoot, 'frontend', 'js');
  if (!fs.existsSync(jsDir)) {
    return { ok: false, status: 'fail', detail: 'frontend/js missing' };
  }
  const testFiles = walkFiles(jsDir, (n) => n.endsWith('_test.js')).sort();
  const offending = [];
  for (const p of testFiles) {
    const src = fs.readFileSync(p, 'utf8');
    const hits = findDisallowedTestHelperBoilerplate(src);
    if (hits.length > 0) {
      const rel = path.relative(repoRoot, p).replace(/\\/g, '/');
      offending.push(`${rel}: ${hits.join(', ')}`);
    }
  }
  return {
    ok: offending.length === 0,
    status: offending.length === 0 ? 'pass' : 'fail',
    detail: offending.length === 0
      ? `0 disallowed inline test helper clones across ${testFiles.length} frontend/js/*_test.js file(s)`
      : `disallowed test helper boilerplate in ${offending.length} file(s): ${offending.join('; ')}`,
  };
}
