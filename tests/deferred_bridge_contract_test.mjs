// Unit tests for evals/checks/rules/09_deferred_bridge.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDeferredBridgeContract } from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function makeTempRepo(appJs, deferredFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-deferred-bridge-'));
  const jsDir = path.join(dir, 'frontend', 'js');
  fs.mkdirSync(jsDir, { recursive: true });
  fs.writeFileSync(path.join(jsDir, 'app.js'), appJs, 'utf8');
  for (const [name, content] of Object.entries(deferredFiles)) {
    fs.writeFileSync(path.join(jsDir, name), content, 'utf8');
  }
  return dir;
}

// 1. Real repository passes the deferred bridge contract
{
  const res = checkDeferredBridgeContract(REPO_ROOT);
  assert.equal(res.ok, true, `expected repo deferred bridge contract to pass, got: ${res.detail}`);
  assert.equal(res.status, 'pass');
  console.log('PASS: repo deferred bridge contract passes:', res.detail);
}

// 2. Unused key added to deferredHost must fail
{
  const dir = makeTempRepo(
    `
    const deferredHostState = {
      get count() { return count; }, set count(v) { count = v; },
      get cfg() { return cfg; },
    };
    var deferredHost = {
      state: deferredHostState,
      m: Object.create(null),
      register(name, factory) { return factory(deferredHost); },
      usedHelper,
      unusedExport,
    };
    `,
    {
      'deferred_sample.js': `
      function initDeferredSample(H) {
        const S = H.state;
        const { usedHelper } = H;
        S.count = (S.cfg && S.cfg.start) || 1;
        usedHelper();
      }
      `,
    }
  );
  try {
    const res = checkDeferredBridgeContract(dir);
    assert.equal(res.ok, false, 'unused deferredHost export must fail');
    assert.ok(res.detail.includes('unusedExport'), `expected unusedExport in detail: ${res.detail}`);
    console.log('PASS: unused deferredHost key fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3. Unused destructuring binding in deferred_*.js must fail
{
  const dir = makeTempRepo(
    `
    const deferredHostState = {
      get cfg() { return cfg; },
    };
    var deferredHost = {
      state: deferredHostState,
      m: Object.create(null),
      register(name, factory) { return factory(deferredHost); },
      usedHelper,
      staleBinding,
    };
    `,
    {
      'deferred_sample.js': `
      function initDeferredSample(H) {
        const S = H.state;
        const { usedHelper, staleBinding } = H;
        usedHelper(S.cfg);
      }
      `,
    }
  );
  try {
    const res = checkDeferredBridgeContract(dir);
    assert.equal(res.ok, false, 'unused destructuring binding must fail');
    assert.ok(res.detail.includes('deferred_sample.js:staleBinding'), `expected staleBinding in detail: ${res.detail}`);
    console.log('PASS: unused destructuring binding fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 4. Write-unused setter on deferredHostState must fail (nested mutation S.cfg.x = 1 does NOT count as a setter write)
{
  const dir = makeTempRepo(
    `
    const deferredHostState = {
      get cfg() { return cfg; }, set cfg(v) { cfg = v; },
    };
    var deferredHost = {
      state: deferredHostState,
      m: Object.create(null),
      register(name, factory) { return factory(deferredHost); },
      usedHelper,
    };
    `,
    {
      'deferred_sample.js': `
      function initDeferredSample(H) {
        const S = H.state;
        const { usedHelper } = H;
        S.cfg.nested = true;
        usedHelper(S.cfg);
      }
      `,
    }
  );
  try {
    const res = checkDeferredBridgeContract(dir);
    assert.equal(res.ok, false, 'write-unused setter must fail even when nested property is mutated');
    assert.ok(res.detail.includes('write-unused deferredHostState setters (1): cfg'), `expected cfg setter failure in detail: ${res.detail}`);
    console.log('PASS: write-unused deferredHostState setter fails contract');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 5. Computed bracket reads and writes are handled without false positives
{
  const dir = makeTempRepo(
    `
    const deferredHostState = {
      get flag() { return flag; }, set flag(v) { flag = v; },
    };
    var deferredHost = {
      state: deferredHostState,
      m: Object.create(null),
      register(name, factory) { return factory(deferredHost); },
      dynamicHelper,
    };
    `,
    {
      'deferred_sample.js': `
      function initDeferredSample(H) {
        const S = H.state;
        S['flag'] = true;
        H['dynamicHelper'](S['flag']);
      }
      `,
    }
  );
  try {
    const res = checkDeferredBridgeContract(dir);
    assert.equal(res.ok, true, `literal bracket reads/writes should pass, got: ${res.detail}`);
    console.log('PASS: literal bracket reads/writes pass without false positives');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 6. Object.defineProperties({}, { prop: _gs(...) }) form distinguishes read-only vs write-unused setter
{
  const dir = makeTempRepo(
    `
    const _gs = (get, set) => ({ get, set, enumerable: true, configurable: true });
    const deferredHostState = Object.defineProperties({}, {
      ro: _gs(() => ro),
      rw: _gs(() => rw, (v) => { rw = v; }),
      unusedSetter: _gs(() => unusedSetter, (v) => { unusedSetter = v; }),
    });
    var deferredHost = {
      state: deferredHostState,
      m: Object.create(null),
      register(name, factory) { return factory(deferredHost); },
      helper,
    };
    `,
    {
      'deferred_sample.js': `
      function initDeferredSample(H) {
        const S = H.state;
        const { helper } = H;
        S.rw = S.ro + S.unusedSetter;
        helper(S.rw);
      }
      `,
    }
  );
  try {
    const res = checkDeferredBridgeContract(dir);
    assert.equal(res.ok, false, 'write-unused _gs setter must fail');
    assert.ok(
      res.detail.includes('write-unused deferredHostState setters (1): unusedSetter'),
      `expected unusedSetter failure in detail: ${res.detail}`
    );
    console.log('PASS: Object.defineProperties(_gs) distinguishes read-only vs write-unused setter');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('All deferred_bridge_contract tests passed.');
