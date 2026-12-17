// Unit tests for frontend.asset_manifest in evals/checks/static_contract.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkFrontendAssetManifest,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// 1. Repository passes frontend.asset_manifest and runStaticChecks registers it.
{
  const res = checkFrontendAssetManifest(REPO_ROOT);
  assert.equal(res.ok, true, `repo frontend.asset_manifest must pass: ${res.detail}`);
  assert.match(res.detail, /asset_manifest\.json v1 valid \(\d+ standalone asset\(s\) aligned with production references\)/);

  const all = runStaticChecks(REPO_ROOT);
  assert.ok('frontend.asset_manifest' in all.checks, 'runStaticChecks must include frontend.asset_manifest');
  assert.equal(all.checks['frontend.asset_manifest'].ok, true, all.checks['frontend.asset_manifest'].detail);
  console.log('PASS: repo passes frontend.asset_manifest and runStaticChecks registers it');
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-asset-manifest-'));
  fs.mkdirSync(path.join(dir, 'frontend', 'css'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frontend', 'js'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frontend', 'partials'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'frontend', 'vendor', 'fonts'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'frontend', 'index.html'),
    [
      '<link rel="stylesheet" href="css/style.css">',
      '<script src="js/boot_look.js"></script>',
      '<script src="js/app.js"></script>',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'frontend', 'css', 'style.css'), 'body { color: #fff; }\n');
  fs.writeFileSync(path.join(dir, 'frontend', 'js', 'boot_look.js'), 'window.__look = 1;\n');
  fs.writeFileSync(
    path.join(dir, 'frontend', 'js', 'app.js'),
    [
      `loadScript('js/lazy_feature.js');`,
      `loadPartial('partials/dialog.html');`,
      `loadStylesheet('vendor/katex.min.css');`,
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'frontend', 'js', 'lazy_feature.js'), 'window.lazy = true;\n');
  fs.writeFileSync(path.join(dir, 'frontend', 'partials', 'dialog.html'), '<div id="dialog"></div>\n');
  fs.writeFileSync(
    path.join(dir, 'frontend', 'vendor', 'katex.min.css'),
    '@font-face { src: url(fonts/KaTeX_Main-Regular.woff2); }\n',
  );
  fs.writeFileSync(path.join(dir, 'frontend', 'vendor', 'fonts', 'KaTeX_Main-Regular.woff2'), 'woff2');
  fs.writeFileSync(
    path.join(dir, 'frontend', 'asset_manifest.json'),
    JSON.stringify({
      version: 1,
      assets: [
        'js/boot_look.js',
        'js/lazy_feature.js',
        'partials/dialog.html',
        'vendor/fonts/KaTeX_Main-Regular.woff2',
        'vendor/katex.min.css',
      ],
    }, null, 2),
  );
  return dir;
}

// 2. Clean synthetic repo passes (including undeclared draft file on disk that is not in manifest).
{
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'draft_experiment.js'), 'console.log("draft");\n');
    const res = checkFrontendAssetManifest(dir);
    assert.equal(res.ok, true, `clean synthetic repo must pass: ${res.detail}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: clean synthetic repo passes checkFrontendAssetManifest');
}

// 3. Missing file on disk fails.
{
  const dir = makeTempRepo();
  try {
    fs.rmSync(path.join(dir, 'frontend', 'partials', 'dialog.html'));
    const res = checkFrontendAssetManifest(dir);
    assert.equal(res.ok, false, 'missing manifest asset on disk must fail');
    assert.match(res.detail, /missing on disk \(1\): partials\/dialog\.html/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: missing manifest asset on disk fails');
}

// 4. Production-referenced asset omitted from manifest fails.
{
  const dir = makeTempRepo();
  try {
    const manifestPath = path.join(dir, 'frontend', 'asset_manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.assets = manifest.assets.filter((a) => a !== 'js/lazy_feature.js');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = checkFrontendAssetManifest(dir);
    assert.equal(res.ok, false, 'undeclared production asset must fail');
    assert.match(res.detail, /production asset\(s\) missing from manifest \(1\): js\/lazy_feature\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: production asset missing from manifest fails');
}

// 5. Unreferenced manifest entry fails (even if referenced in *_test.js).
{
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'orphan_mod.js'), 'window.orphan = 1;\n');
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'orphan_mod_test.js'), `require('./orphan_mod.js');\n`);
    const manifestPath = path.join(dir, 'frontend', 'asset_manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.assets.push('js/orphan_mod.js');
    manifest.assets.sort();
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = checkFrontendAssetManifest(dir);
    assert.equal(res.ok, false, 'unreferenced manifest asset must fail');
    assert.match(res.detail, /unreferenced manifest asset\(s\) \(1\): js\/orphan_mod\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: unreferenced manifest asset fails even with test-only reference');
}

// 6. Test files, duplicates, and already-inlined assets in manifest fail.
{
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'frontend', 'js', 'app_test.js'), '// test\n');
    const manifestPath = path.join(dir, 'frontend', 'asset_manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.assets.push('js/app.js', 'js/app_test.js', 'js/lazy_feature.js');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = checkFrontendAssetManifest(dir);
    assert.equal(res.ok, false, 'invalid/duplicate/inlined manifest entries must fail');
    assert.match(res.detail, /invalid manifest path\(s\)/);
    assert.match(res.detail, /duplicate manifest path\(s\)/);
    assert.match(res.detail, /already inlined by index\.html/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('PASS: invalid, duplicate, and already-inlined manifest entries fail');
}
