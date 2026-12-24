import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from './_lib.mjs';

function checkJsSyntax(repoRoot) {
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
  {
    id: 'inline makeEl / makeDomEl / makeStubNode / createEl',
    re: /\b(?:function\s+(?:makeEl|makeDomEl|makeStubNode|createEl)\b|(?:const|let|var)\s+(?:makeEl|makeDomEl|makeStubNode|createEl)\s*=)/,
    hint: 'use tests/helpers/mock_dom.js (createMockNode)',
  },
  {
    id: 'inline makeClassList',
    re: /\b(?:function\s+makeClassList\b|(?:const|let|var)\s+makeClassList\s*=)/,
    hint: 'use tests/helpers/mock_dom.js (createMockClassList)',
  },
  {
    id: 'inline classList object literal',
    re: /\bclassList\s*:\s*\{/,
    hint: 'use tests/helpers/mock_dom.js (createMockClassList)',
  },
  {
    id: 'inline I18N[...] loader',
    re: /\bI18N\s*\[/,
    // Exempt i18n*_test.js suites, which directly assert against locale dictionary objects.
    exemptFileRe: /^i18n.*_test\.js$/i,
    hint: 'use tests/helpers/vm_harness.js (loadI18n / createTranslator)',
  },
  {
    id: 'inline class *Recorder',
    re: /\bclass\s+\w*Recorder\b/,
    hint: 'use tests/helpers/mock_dom.js (createMockMediaRecorder)',
  },
];

export function findDisallowedTestHelperBoilerplate(src, fileName = '') {
  const baseName = fileName ? path.basename(fileName) : '';
  const hits = [];
  for (const rule of DISALLOWED_TEST_HELPER_PATTERNS) {
    if (rule.exemptFileRe && baseName && rule.exemptFileRe.test(baseName)) {
      continue;
    }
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
    const hits = findDisallowedTestHelperBoilerplate(src, path.basename(p));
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


export function run(repoRoot) {
  return {
    'frontend.js_syntax': checkJsSyntax(repoRoot),
    'frontend.test_helper_contract': checkFrontendTestHelperContract(repoRoot),
    'plugins.js_syntax': checkPluginJsSyntax(repoRoot),
    'scripts.js_syntax': checkScriptsJsSyntax(repoRoot),
  };
}
