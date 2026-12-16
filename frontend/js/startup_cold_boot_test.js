// Regression tests for post-paint background startup sync deferral and
// deferred post-paint plugin discovery via backend.listPlugins().
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_JS_PATH = path.join(__dirname, 'app.js');
const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');

function extractBlock(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `Could not find start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `Could not find end marker: ${endMarker}`);
  return src.slice(start, end);
}

// 1. Verify app.js no longer uses the dead `document.readyState === 'loading'` guard
//    around `runBackgroundStartupSync`, and schedules it via rAF + setTimeout(backgroundSyncDelayMs).
{
  const syncScheduleBlock = extractBlock(
    appSrc,
    '    // 2. Background Asynchronous Verification & Sync:',
    '    if (!isSecondaryWindow) {'
  );
  assert.ok(
    !syncScheduleBlock.includes("document.readyState === 'loading'"),
    'runBackgroundStartupSync must not guard on document.readyState === "loading" (always false in <script defer>)'
  );
  assert.ok(
    syncScheduleBlock.includes('requestAnimationFrame'),
    'runBackgroundStartupSync must schedule after first paint via requestAnimationFrame'
  );
  assert.ok(
    syncScheduleBlock.includes('setTimeout(runBackgroundStartupSync, BOOT_POLICY.backgroundSyncDelayMs)'),
    'runBackgroundStartupSync must defer by BOOT_POLICY.backgroundSyncDelayMs'
  );

  // Execute the extracted scheduling snippet with document.readyState = 'interactive' (defer bundle state)
  const tailIdx = syncScheduleBlock.lastIndexOf('if (typeof requestAnimationFrame');
  assert.ok(tailIdx > 0, 'Expected requestAnimationFrame scheduling tail');
  const scheduleSnippet = syncScheduleBlock.slice(tailIdx);

  const rafQueue = [];
  const timerQueue = [];
  let syncCalls = 0;
  const ctx = {
    document: { readyState: 'interactive' },
    BOOT_POLICY: { backgroundSyncDelayMs: 60 },
    runBackgroundStartupSync: () => { syncCalls += 1; },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); },
    setTimeout: (fn, ms) => { timerQueue.push({ fn, ms }); },
  };
  vm.runInNewContext(scheduleSnippet, ctx);

  assert.equal(syncCalls, 0, 'runBackgroundStartupSync must NOT run synchronously during initial script evaluation');
  assert.equal(rafQueue.length, 1, 'Expected one requestAnimationFrame callback');
  assert.equal(timerQueue.length, 0, 'setTimeout must not be armed before first paint rAF fires');

  rafQueue.shift()();
  assert.equal(syncCalls, 0, 'runBackgroundStartupSync must wait for backgroundSyncDelayMs after rAF');
  assert.equal(timerQueue.length, 1, 'Expected one setTimeout callback after rAF');
  assert.equal(timerQueue[0].ms, 60, 'Expected configured backgroundSyncDelayMs delay');

  timerQueue.shift().fn();
  assert.equal(syncCalls, 1, 'runBackgroundStartupSync should run once after rAF + backgroundSyncDelayMs');
}

// 2. Verify deferred plugin discovery via window.backend.listPlugins() after pluginBootDelayMs,
//    safe-mode suppression, and hasPlugins=false zero-RPC behavior.
(async () => {
  const pluginBootSrc = extractBlock(
    appSrc,
    '  let pluginBootPromise = null;',
    '  function syncQcThemeCacheIfNeeded()'
  );

  function buildPluginBootHarness({ preloadExt, listPluginsImpl }) {
    const timers = [];
    const loadedEntries = [];
    let listPluginsCalls = 0;
    let ensurePlatformCalls = 0;
    const platform = {
      pluginManager: {
        async loadAll(entries) {
          loadedEntries.push(entries);
          return entries.map((e) => ({ id: e.id, status: 'active' }));
        },
        getStatus() {
          return loadedEntries.flat().map((e) => ({ id: e.id, status: 'active' }));
        },
      },
    };
    const ctx = {
      console: { warn: () => {}, error: () => {}, log: () => {} },
      Array,
      Boolean,
      Error,
      Promise,
      String,
      Date,
      BOOT_POLICY: { pluginBootDelayMs: 120 },
      window: {
        __sykiPreload: { ext: preloadExt },
        backend: {
          async listPlugins() {
            listPluginsCalls += 1;
            return listPluginsImpl ? await listPluginsImpl() : [];
          },
        },
      },
      document: { getElementById: () => null },
      pluginPlatformState: null,
      bindPluginStatusPillOnce: () => {},
      updatePluginStatusPill: () => {},
      refreshPluginsHub: async () => {},
      ensurePluginPlatform: async () => {
        ensurePlatformCalls += 1;
        ctx.pluginPlatformState = { platform, registeredCommands: new Map() };
        return ctx.pluginPlatformState;
      },
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); },
    };
    vm.runInNewContext(pluginBootSrc + '\ninitPluginPlatform();', ctx);
    return {
      ctx,
      timers,
      loadedEntries,
      getListPluginsCalls: () => listPluginsCalls,
      getEnsurePlatformCalls: () => ensurePlatformCalls,
    };
  }

  // 2a. Deferred discovery: hasPlugins=true with empty preload plugins schedules listPlugins after pluginBootDelayMs
  {
    const h = buildPluginBootHarness({
      preloadExt: { safeMode: false, hasPlugins: true, plugins: [] },
      listPluginsImpl: async () => [{ id: 'demo-plugin', url: '/__ext/r/1/plugins/demo-plugin/plugin.js' }],
    });
    assert.equal(h.getListPluginsCalls(), 0, 'listPlugins must not run synchronously during initPluginPlatform');
    assert.equal(h.timers.length, 1, 'Expected delayed plugin boot timer');
    assert.equal(h.timers[0].ms, 120, 'Expected BOOT_POLICY.pluginBootDelayMs delay');

    h.timers[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.getListPluginsCalls(), 1, 'listPlugins should be called once after pluginBootDelayMs');
    assert.equal(h.getEnsurePlatformCalls(), 1, 'ensurePluginPlatform should initialize once');
    assert.equal(h.loadedEntries.length, 1);
    assert.equal(h.loadedEntries[0][0].id, 'demo-plugin');
  }

  // 2b. Safe mode: never schedules timer or calls listPlugins
  {
    const h = buildPluginBootHarness({
      preloadExt: { safeMode: true, hasPlugins: true, plugins: [] },
      listPluginsImpl: async () => [{ id: 'blocked-in-safe-mode' }],
    });
    assert.equal(h.timers.length, 0, 'Safe mode must not schedule plugin boot');
    assert.equal(h.getListPluginsCalls(), 0, 'Safe mode must not call listPlugins');
    const listed = await h.ctx.window.__sykiPlugins.list();
    assert.deepEqual(Array.from(listed), []);
    assert.equal(h.getListPluginsCalls(), 0, 'Safe mode __sykiPlugins.list must not call listPlugins');
  }

  // 2c. No plugins dir (hasPlugins=false): zero timers and zero RPCs
  {
    const h = buildPluginBootHarness({
      preloadExt: { safeMode: false, hasPlugins: false, plugins: [] },
      listPluginsImpl: async () => [],
    });
    assert.equal(h.timers.length, 0, 'hasPlugins=false must not schedule plugin boot');
    assert.equal(h.getListPluginsCalls(), 0, 'hasPlugins=false must not call listPlugins');
  }

  // 2d. Early __sykiPlugins.list() before timer fires triggers deduplicated deferred discovery once
  {
    const h = buildPluginBootHarness({
      preloadExt: { safeMode: false, hasPlugins: true, plugins: [] },
      listPluginsImpl: async () => [{ id: 'early-cli-plugin', url: '/__ext/r/1/plugins/early-cli-plugin/plugin.js' }],
    });
    const statuses = await h.ctx.window.__sykiPlugins.list();
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].id, 'early-cli-plugin');
    assert.equal(h.getListPluginsCalls(), 1);
    // Firing the scheduled timer afterward must be a no-op (deduplicated)
    h.timers[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.getListPluginsCalls(), 1, 'Deferred boot timer must not re-run listPlugins after early discovery');
  }

  console.log('PASS: startup_cold_boot_test (post-paint sync deferral + deferred listPlugins discovery + safe-mode gating)');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
