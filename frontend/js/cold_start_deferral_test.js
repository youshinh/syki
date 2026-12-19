const { readAppSources } = require('../../tests/helpers/source_extract');
// Regression tests for post-paint background startup sync deferral and
// post-paint plugin discovery via backend.listPlugins().
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_JS_PATH = path.join(REPO_ROOT, 'frontend', 'js', 'app.js');
const { KEPT_METHODS } = require('./backend_proxy.js');

const appSrc = readAppSources(path.dirname(APP_JS_PATH));

function extractBraceBlock(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start !== -1, `Could not locate "${signature}" in app.js`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart !== -1, `Could not locate opening brace for "${signature}"`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unclosed brace block for "${signature}"`);
}

(async () => {
  // 1. backend_proxy.js exposes listPlugins and openPluginsFolder for deferred plugin discovery & folder access
  assert.ok(
    KEPT_METHODS.includes('listPlugins'),
    'backend_proxy.js KEPT_METHODS must include listPlugins'
  );
  assert.ok(
    KEPT_METHODS.includes('openPluginsFolder'),
    'backend_proxy.js KEPT_METHODS must include openPluginsFolder'
  );

  // 2. app.js does not use the broken document.readyState === 'loading' guard
  //    and schedules runBackgroundStartupSync after first paint + backgroundSyncDelayMs
  assert.ok(
    !appSrc.includes("document.readyState === 'loading'"),
    'app.js must not gate runBackgroundStartupSync on document.readyState === "loading" (always false in <script defer>)'
  );
  const schedBlock = extractBraceBlock(appSrc, 'const scheduleBackgroundStartupSync = () =>');
  {
    const events = [];
    const rafQueue = [];
    const timerQueue = [];
    let syncCalls = 0;
    const ctx = {
      document: { readyState: 'interactive' },
      BOOT_POLICY: { backgroundSyncDelayMs: 75 },
      runBackgroundStartupSync: () => {
        syncCalls += 1;
        events.push('sync');
      },
      requestAnimationFrame: (cb) => {
        events.push('raf_scheduled');
        rafQueue.push(cb);
      },
      setTimeout: (cb, ms) => {
        events.push(`timer_scheduled:${ms}`);
        timerQueue.push({ cb, ms });
      },
    };
    vm.runInNewContext(`${schedBlock};\nscheduleBackgroundStartupSync();`, ctx);

    // Must never execute synchronously during initial deferred script evaluation
    assert.equal(syncCalls, 0, 'runBackgroundStartupSync must not run synchronously');
    assert.deepEqual(events, ['raf_scheduled']);
    assert.equal(timerQueue.length, 0, 'delay timer must wait for first paint rAF');

    // Fire first paint rAF -> schedules setTimeout with backgroundSyncDelayMs
    rafQueue.shift()();
    assert.equal(syncCalls, 0, 'runBackgroundStartupSync must wait for backgroundSyncDelayMs after rAF');
    assert.deepEqual(events, ['raf_scheduled', 'timer_scheduled:75']);

    // Fire timer -> runs background sync
    timerQueue.shift().cb();
    assert.equal(syncCalls, 1);
    assert.deepEqual(events, ['raf_scheduled', 'timer_scheduled:75', 'sync']);
  }

  // 3. Fallback when requestAnimationFrame is unavailable still defers asynchronously
  {
    let syncCalls = 0;
    const timerQueue = [];
    const ctx = {
      document: { readyState: 'complete' },
      BOOT_POLICY: { backgroundSyncDelayMs: 60 },
      runBackgroundStartupSync: () => { syncCalls += 1; },
      setTimeout: (cb, ms) => { timerQueue.push({ cb, ms }); },
    };
    vm.runInNewContext(`${schedBlock};\nscheduleBackgroundStartupSync();`, ctx);
    assert.equal(syncCalls, 0);
    assert.equal(timerQueue.length, 1);
    assert.equal(timerQueue[0].ms, 60);
    timerQueue[0].cb();
    assert.equal(syncCalls, 1);
  }

  // 4. Post-paint plugin discovery via backend.listPlugins()
  const hasPotBlock = extractBraceBlock(appSrc, 'function hasPotentialPlugins()');
  const bootOnceBlock = extractBraceBlock(appSrc, 'function bootPluginsOnce()');

  function makePluginBootHarness(preloadExt, listPluginsImpl) {
    let listCalls = 0;
    let ensureCalls = 0;
    let loadedEntries = null;
    let pillStatuses = null;
    const ctx = {
      Array,
      Promise,
      window: {
        __sykiPreload: { ext: preloadExt },
        backend: {
          listPlugins: async () => {
            listCalls += 1;
            return await listPluginsImpl();
          },
        },
      },
      document: { getElementById: () => null },
      ensurePluginPlatform: async () => {
        ensureCalls += 1;
        return {
          platform: {
            pluginManager: {
              loadAll: async (entries) => {
                loadedEntries = entries;
                return entries.map((e) => ({ id: e.id, status: 'active' }));
              },
            },
          },
        };
      },
      updatePluginStatusPill: (st) => { pillStatuses = st; },
      refreshPluginsHub: () => {},
    };
    vm.runInNewContext(`let pluginBootPromise = null;\n${hasPotBlock}\n${bootOnceBlock}`, ctx);
    return {
      ctx,
      stats: () => ({ listCalls, ensureCalls, loadedEntries, pillStatuses }),
    };
  }

  // 4a. Deferred discovery when hasPlugins=true and preload plugins=[]
  {
    const discovered = [{ id: 'demo-plugin', url: '/__ext/r/1/plugins/demo-plugin/plugin.js', grantedPermissions: ['llm'] }];
    const h = makePluginBootHarness(
      { safeMode: false, hasPlugins: true, plugins: [] },
      async () => discovered
    );
    assert.equal(h.ctx.hasPotentialPlugins(), true);
    const [r1, r2] = await Promise.all([h.ctx.bootPluginsOnce(), h.ctx.bootPluginsOnce()]);
    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
    const s = h.stats();
    assert.equal(s.listCalls, 1, 'concurrent bootPluginsOnce calls must deduplicate listPlugins RPC');
    assert.equal(s.ensureCalls, 1);
    assert.deepEqual(s.loadedEntries, discovered);
    assert.equal(s.pillStatuses.length, 1);
  }

  // 4b. Safe mode suppresses plugin discovery and platform init with zero RPCs
  {
    const h = makePluginBootHarness(
      { safeMode: true, hasPlugins: true, plugins: [] },
      async () => [{ id: 'should-not-run' }]
    );
    assert.equal(h.ctx.hasPotentialPlugins(), false);
    const res = await h.ctx.bootPluginsOnce();
    assert.deepEqual(Array.from(res), []);
    const s = h.stats();
    assert.equal(s.listCalls, 0);
    assert.equal(s.ensureCalls, 0);
  }

  // 4c. Empty plugins directory (listPlugins returns []) skips ensurePluginPlatform
  {
    const h = makePluginBootHarness(
      { safeMode: false, hasPlugins: true, plugins: [] },
      async () => []
    );
    const res = await h.ctx.bootPluginsOnce();
    assert.deepEqual(Array.from(res), []);
    const s = h.stats();
    assert.equal(s.listCalls, 1);
    assert.equal(s.ensureCalls, 0);
  }

  // 4d. No plugins directory (hasPlugins=false) skips listPlugins completely
  {
    const h = makePluginBootHarness(
      { safeMode: false, hasPlugins: false, plugins: [] },
      async () => [{ id: 'unexpected' }]
    );
    assert.equal(h.ctx.hasPotentialPlugins(), false);
    const res = await h.ctx.bootPluginsOnce();
    assert.deepEqual(Array.from(res), []);
    const s = h.stats();
    assert.equal(s.listCalls, 0);
    assert.equal(s.ensureCalls, 0);
  }

  console.log('PASS: cold_start_deferral_test (post-paint sync deferral + deferred plugin discovery)');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
