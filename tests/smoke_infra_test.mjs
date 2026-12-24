// Unit and contract tests for shared eval HTTP server, hardened CDP client,
// launcherPid teardown, and transient infrastructure error classification.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { startServer } from '../tools/eval_server/server.mjs';
import { CDP, Page } from '../tools/eval_server/cdp.mjs';
import { isTransientInfraError, shouldRecycleBrowserError, stopBrowser } from '../tools/explore/kit.mjs';
import { click, clickSelector, wakeOffsetPoint } from './smoke/lib.mjs';

class FakeWebSocket extends EventTarget {
  constructor() {
    super();
    this.readyState = 1; // OPEN
    this.sent = [];
    this.onSend = null;
  }
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (this.onSend) this.onSend(msg);
  }
  emitMessage(obj) {
    const ev = new Event('message');
    ev.data = JSON.stringify(obj);
    this.dispatchEvent(ev);
  }
  emitClose(code = 1006, reason = 'abnormal') {
    this.readyState = 3; // CLOSED
    const ev = new Event('close');
    ev.code = code;
    ev.reason = reason;
    this.dispatchEvent(ev);
  }
  emitError(message = 'socket reset') {
    const ev = new Event('error');
    ev.message = message;
    this.dispatchEvent(ev);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok - ${name}`);
}

// 1. Shared HTTP server: per-flow title/query params, no-store on /, cacheable static assets, awaited close()
await test('shared server accepts per-flow title and boot query params with no-store, and caches static assets', async () => {
  const srv = await startServer({ title: 'default-title' });
  const base = `http://127.0.0.1:${srv.port}`;
  try {
    const r1 = await fetch(`${base}/?lang=ja&title=FLOW-ONE&fresh=1`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    const html1 = await r1.text();
    assert.match(html1, /<title>FLOW-ONE<\/title>/);
    assert.match(html1, /"lang":"ja"/);
    assert.match(html1, /"fresh":"1"/);

    const r2 = await fetch(`${base}/?lang=en&title=FLOW-TWO`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('cache-control'), 'no-store');
    const html2 = await r2.text();
    assert.match(html2, /<title>FLOW-TWO<\/title>/);
    assert.match(html2, /"lang":"en"/);

    const asset1 = await fetch(`${base}/asset_manifest.json`);
    assert.equal(asset1.status, 200);
    assert.match(asset1.headers.get('cache-control') || '', /max-age=/);
    const body1 = await asset1.text();
    assert.ok(body1.length > 0);

    const mockJs = await fetch(`${base}/__eval/mock.js`);
    assert.equal(mockJs.status, 200);
    assert.match(mockJs.headers.get('cache-control') || '', /max-age=/);
  } finally {
    await srv.close();
  }
  await assert.rejects(() => fetch(`${base}/`), /fetch failed|ECONNREFUSED/i);
});

// 2. Page.navigate rejects immediately on errorText without waiting for loadEventFired or timeout
await test('Page.navigate rejects immediately on result.errorText', async () => {
  const ws = new FakeWebSocket();
  const cdp = new CDP(ws, { timeoutMs: 5000 });
  const page = new Page(cdp, 1);
  ws.onSend = (msg) => {
    if (msg.method === 'Page.navigate') {
      queueMicrotask(() => ws.emitMessage({ id: msg.id, result: { frameId: 'f1', errorText: 'net::ERR_NO_BUFFER_SPACE' } }));
    }
  };
  const t0 = Date.now();
  await assert.rejects(
    () => page.navigate('http://127.0.0.1:12345/', { timeoutMs: 5000 }),
    /Page\.navigate failed: net::ERR_NO_BUFFER_SPACE/
  );
  assert.ok(Date.now() - t0 < 500, 'should reject immediately without waiting for timeout');
  assert.equal(cdp.waiters.size, 0, 'Page.loadEventFired waiter should be cleaned up');
  cdp.close();
});

// 3. Closing WebSocket mid-command rejects pending send() and once() waiters immediately
await test('CDP rejects in-flight send() and once() immediately on WebSocket close', async () => {
  const ws = new FakeWebSocket();
  const cdp = new CDP(ws, { timeoutMs: 10000 });
  const pendingCmd = cdp.send('Runtime.evaluate', { expression: '1+1' });
  const pendingEvt = cdp.once('Page.loadEventFired', { timeoutMs: 10000 });
  const t0 = Date.now();
  ws.emitClose(1006, 'browser crashed');
  await assert.rejects(() => pendingCmd, /CDP websocket closed/);
  await assert.rejects(() => pendingEvt, /CDP websocket closed/);
  assert.ok(Date.now() - t0 < 500, 'should reject immediately on disconnect');
  await assert.rejects(() => cdp.send('Page.enable'), /CDP websocket closed/);
});

// 4. WebSocket error event rejects pending send() and once() waiters immediately
await test('CDP rejects in-flight send() and once() immediately on WebSocket error', async () => {
  const ws = new FakeWebSocket();
  const cdp = new CDP(ws, { timeoutMs: 10000 });
  const pendingCmd = cdp.send('Page.enable');
  const pendingEvt = cdp.once('Page.loadEventFired');
  ws.emitError('WSAENOBUFS');
  await assert.rejects(() => pendingCmd, /CDP websocket error/);
  await assert.rejects(() => pendingEvt, /CDP websocket error/);
});

// 5. CDP.send per-command timeout and CDP.once timeout
await test('CDP.send and CDP.once honor timeouts', async () => {
  const ws = new FakeWebSocket();
  const cdp = new CDP(ws, { timeoutMs: 60 });
  await assert.rejects(() => cdp.send('Runtime.evaluate', { expression: '1' }), /CDP command "Runtime\.evaluate" timed out/);
  await assert.rejects(() => cdp.once('Page.loadEventFired', { timeoutMs: 60 }), /CDP event "Page\.loadEventFired" timed out/);
  cdp.close();
});

// 6. Flattened CDPSession routes commands/events by sessionId and fails on detach/disconnect
await test('CDPSession routes by sessionId and rejects on Target.detachedFromTarget', async () => {
  const ws = new FakeWebSocket();
  const browserCdp = new CDP(ws, { timeoutMs: 5000 });
  const sess = browserCdp.createSession('S-1');
  ws.onSend = (msg) => {
    if (msg.method === 'Runtime.evaluate' && msg.sessionId === 'S-1') {
      queueMicrotask(() => ws.emitMessage({ id: msg.id, sessionId: 'S-1', result: { result: { value: 42 } } }));
    }
  };
  const res = await sess.send('Runtime.evaluate', { expression: '42' });
  assert.equal(res.result.value, 42);

  const waitEvt = sess.once('Page.loadEventFired', { timeoutMs: 5000 });
  ws.emitMessage({ method: 'Page.loadEventFired', sessionId: 'S-1', params: { timestamp: 1 } });
  const evt = await waitEvt;
  assert.equal(evt.timestamp, 1);

  const hungCmd = sess.send('Page.captureScreenshot');
  const hungEvt = sess.once('Page.loadEventFired');
  ws.emitMessage({ method: 'Target.detachedFromTarget', params: { sessionId: 'S-1' } });
  await assert.rejects(() => hungCmd, /CDP target detached/);
  await assert.rejects(() => hungEvt, /CDP target detached/);
  browserCdp.close();
});

// 7. stopBrowser terminates handle.launcherPid when handle.pid is null and removes profileDir quickly
await test('stopBrowser kills launcherPid when pid is null and cleans profile without 4.5s lock loop', async () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-browser-test-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  const handle = { pid: null, launcherPid: child.pid, profileDir, browserCdp: null };
  const t0 = Date.now();
  const res = await stopBrowser(handle);
  const elapsed = Date.now() - t0;
  assert.equal(res.processGone, true, 'launcherPid process should be terminated');
  assert.equal(res.profileGone, true, 'profileDir should be removed');
  assert.ok(elapsed < 3000, `stopBrowser should not stall in a 4.5s lock loop (took ${elapsed}ms)`);
});

// 8. Transient infrastructure error classification never retries assertions or console errors
await test('isTransientInfraError classifies infra faults and excludes assertions/console errors', async () => {
  assert.equal(isTransientInfraError(new Error('Page.navigate failed: net::ERR_NO_BUFFER_SPACE (http://127.0.0.1:1/)')), true);
  assert.equal(isTransientInfraError(new Error('connect WSAENOBUFS 127.0.0.1:9222')), true);
  assert.equal(isTransientInfraError(new Error('CDP websocket closed (code 1006)')), true);
  assert.equal(isTransientInfraError(new Error('headless Edge did not open its DevTools port')), true);
  assert.equal(isTransientInfraError(new Error('CDP command "Page.navigate" timed out after 20000ms')), true);
  assert.equal(isTransientInfraError(new Error('Target.createBrowserContext failed')), true);

  let assertionErr;
  try { assert.equal(1, 2, 'boom'); } catch (e) { assertionErr = e; }
  assert.equal(isTransientInfraError(assertionErr), false);
  assert.equal(
    isTransientInfraError(new Error('the page logged errors:\n  network: Failed to load resource: net::ERR_NO_BUFFER_SPACE (http://127.0.0.1:1/js/app.js)')),
    true
  );
  assert.equal(
    isTransientInfraError(new Error(
      'the page logged errors:\n' +
      '  network: Failed to load resource: net::ERR_NO_BUFFER_SPACE (http://127.0.0.1:1/js/app.js)\n' +
      '  network: Failed to load resource: net::ERR_CONNECTION_RESET (http://127.0.0.1:1/css/style.css)'
    )),
    true
  );
  assert.equal(isTransientInfraError(new Error('the page logged errors:\n  TypeError: cannot read property')), false);
  assert.equal(
    isTransientInfraError(new Error(
      'the page logged errors:\n' +
      '  network: Failed to load resource: net::ERR_NO_BUFFER_SPACE (http://127.0.0.1:1/js/app.js)\n' +
      '  TypeError: cannot read property'
    )),
    false
  );
  assert.equal(isTransientInfraError(new Error('the page logged errors:')), false);
  assert.equal(isTransientInfraError(new Error('the page logged errors:\n  \n   ')), false);
  assert.equal(isTransientInfraError(new Error('page eval failed: ReferenceError: x is not defined')), false);
  assert.equal(isTransientInfraError(new Error('timed out waiting for: #editor')), false);
  assert.equal(isTransientInfraError(new Error('msedge.exe not found (set EDGE_PATH)')), false);

  assert.equal(shouldRecycleBrowserError(new Error('CDP websocket closed')), true);
  assert.equal(shouldRecycleBrowserError(new Error('CDP target detached (S-1)')), true);
  assert.equal(shouldRecycleBrowserError(assertionErr), false);
});

// 9. Teardown contracts: kit.mjs always closes server in finally with bounded browser grace timeout,
//    and autotune_bench.mjs flushes stdout and exits cleanly via process.exit(0).
await test('kit.mjs closes server in finally and autotune_bench.mjs flushes stdout and exits cleanly', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const kitSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'explore', 'kit.mjs'), 'utf8');
  const closeIdx = kitSrc.indexOf('s.close = async function close()');
  assert.ok(closeIdx >= 0, 'kit.mjs must define s.close');
  const closeBlock = kitSrc.slice(closeIdx, closeIdx + 1800);
  assert.match(closeBlock, /withGraceTimeout\(\s*stopBrowser\(browser\)/, 's.close must bound stopBrowser with a grace timeout');
  assert.match(closeBlock, /finally\s*\{\s*if\s*\(ownsServer\)\s*await\s+closeServer\(server\);\s*\}/, 's.close must always call closeServer(server) in finally');

  const benchSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'perf', 'autotune_bench.mjs'), 'utf8');
  assert.match(benchSrc, /process\.stdout\.write\(jsonStr \+ '\\n', resolve\)/, 'autotune_bench.mjs must flush stdout before exiting');
  assert.match(benchSrc, /process\.exit\(0\);/, 'autotune_bench.mjs must exit cleanly with code 0 after teardown');
});

// Helper: simulated page session that executes the actual expressions generated by tests/smoke/lib.mjs
// against a minimal DOM implementing chrome_overlay.js's 6 px DEAD_ZONE wake semantics.
function createFakeClickSession({
  vw = 1120,
  vh = 720,
  rect = { left: 843, top: 3, width: 32, height: 32 },
  faded = false,
  zen = false,
  lastPointer = null,
  hitMode = 'self', // 'self' | 'child' | 'occluded'
  occluder = { tagName: 'DIV', id: 'editor', className: '' },
  wakeDelayPolls = 0,
  allowWake = true,
} = {}) {
  const classes = new Set();
  if (faded) classes.add('chrome-faded');
  if (zen) classes.add('zen-mode');

  const child = { tagName: 'SPAN', id: '', className: 'icon' };
  const target = {
    tagName: 'BUTTON',
    id: 'btn-toggle-split',
    className: 'icon-btn',
    scrollIntoView() {},
    getBoundingClientRect() { return { ...rect }; },
    contains(node) { return node === target || node === child; },
  };
  const editorNode = {
    tagName: occluder.tagName || 'DIV',
    id: occluder.id || '',
    className: occluder.className || '',
  };

  let anchor = null;
  let last = lastPointer ? { ...lastPointer } : null;
  let pendingWakePolls = 0;
  let wakeTriggered = false;
  const moves = [];
  const clicks = [];

  const document = {
    body: {
      classList: {
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
      },
    },
    getElementById(id) { return id === target.id ? target : null; },
    querySelector(sel) { return sel === '.btn-toggle-split' || sel === `#${target.id}` ? target : null; },
    elementFromPoint() {
      if (classes.has('zen-mode') || classes.has('chrome-faded')) return editorNode;
      if (hitMode === 'occluded') return editorNode;
      if (hitMode === 'child') return child;
      return target;
    },
  };

  const sandbox = {
    document,
    window: { innerWidth: vw, innerHeight: vh },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    setTimeout,
  };
  const ctx = vm.createContext(sandbox);

  const s = {
    moves,
    clicks,
    classes,
    ev(expr) {
      return Promise.resolve(vm.runInContext(expr, ctx));
    },
    async waitFor(expr, { timeout = 2000, interval = 10 } = {}) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (wakeTriggered && pendingWakePolls > 0) {
          pendingWakePolls -= 1;
          if (pendingWakePolls === 0) classes.delete('chrome-faded');
        }
        if (vm.runInContext(expr, ctx)) return true;
        await new Promise((r) => setTimeout(r, Math.min(interval, 10)));
      }
      throw new Error(`timed out waiting for: ${expr}`);
    },
    page: {
      async mouseMove(x, y) {
        moves.push({ x, y });
        if (!classes.has('chrome-faded') || classes.has('zen-mode') || !allowWake) return;
        if (!anchor) {
          if (!last) {
            last = { x, y };
            wakeTriggered = true;
            if (wakeDelayPolls <= 0) classes.delete('chrome-faded');
            else pendingWakePolls = wakeDelayPolls;
            return;
          }
          anchor = { ...last };
        }
        // Mirror chrome_overlay.js movedFar() with DEAD_ZONE = 6.
        if (Math.abs(x - anchor.x) + Math.abs(y - anchor.y) >= 6) {
          last = { x, y };
          wakeTriggered = true;
          if (wakeDelayPolls <= 0) classes.delete('chrome-faded');
          else pendingWakePolls = wakeDelayPolls;
        }
      },
      async click(x, y) {
        clicks.push({ x, y });
      },
    },
  };
  return s;
}

// 9. Smoke click helpers: direct hit-test pass (self and descendant) clicks without extra wake moves
await test('click and clickSelector pass directly when element or descendant is hit-testable', async () => {
  const sSelf = createFakeClickSession({ hitMode: 'self' });
  const r1 = await click(sSelf, 'btn-toggle-split');
  assert.deepEqual(sSelf.moves, [], 'direct hit should not dispatch wake mouseMoves');
  assert.deepEqual(sSelf.clicks, [{ x: r1.x, y: r1.y }]);

  const sChild = createFakeClickSession({ hitMode: 'child' });
  const r2 = await clickSelector(sChild, '.btn-toggle-split');
  assert.deepEqual(sChild.moves, [], 'descendant hit should not dispatch wake mouseMoves');
  assert.deepEqual(sChild.clicks, [{ x: r2.x, y: r2.y }]);
});

// 10. Smoke click helpers: chrome-faded wakes across the 6 px dead zone, including clamped viewport edges
await test('click wakes chrome-faded across 6px dead zone with viewport-clamped offset moves', async () => {
  // Prior pointer parked right at the target center (859, 19); wake completes after 2 waitFor polls.
  const s = createFakeClickSession({
    faded: true,
    lastPointer: { x: 859, y: 19 },
    wakeDelayPolls: 2,
  });
  const r = await click(s, 'btn-toggle-split');
  assert.equal(s.moves.length, 2, 'should dispatch offset mouseMove then target mouseMove');
  const dist = Math.abs(s.moves[0].x - r.x) + Math.abs(s.moves[0].y - r.y);
  assert.ok(dist >= 10, `offset move should be at least 10px away (got ${dist})`);
  assert.deepEqual(s.moves[1], { x: r.x, y: r.y });
  assert.equal(s.classes.has('chrome-faded'), false, 'chrome-faded should be cleared before click');
  assert.deepEqual(s.clicks, [{ x: r.x, y: r.y }]);

  // Controls near top-left and top-right edges stay clamped inside viewport bounds and still clear DEAD_ZONE.
  const topLeft = wakeOffsetPoint(2, 2, 1120, 720);
  assert.ok(topLeft.x >= 0 && topLeft.x <= 1119 && topLeft.y >= 0 && topLeft.y <= 719);
  assert.ok(Math.abs(topLeft.x - 2) + Math.abs(topLeft.y - 2) >= 10);

  const topRight = wakeOffsetPoint(1118, 2, 1120, 720);
  assert.ok(topRight.x >= 0 && topRight.x <= 1119 && topRight.y >= 0 && topRight.y <= 719);
  assert.ok(Math.abs(topRight.x - 1118) + Math.abs(topRight.y - 2) >= 10);

  const sEdge = createFakeClickSession({
    faded: true,
    rect: { left: 0, top: 0, width: 4, height: 4 },
    lastPointer: { x: 2, y: 2 },
  });
  await clickSelector(sEdge, '.btn-toggle-split');
  assert.equal(sEdge.moves.length, 2);
  assert.ok(sEdge.moves[0].x >= 0 && sEdge.moves[0].y >= 0);
  assert.equal(sEdge.clicks.length, 1);
});

// 11. Smoke click helpers: persistent occlusion and zen-mode fail with clear assertion errors
await test('click fails clearly on persistent occlusion and does not bypass zen-mode', async () => {
  const sOccluded = createFakeClickSession({
    hitMode: 'occluded',
    occluder: { tagName: 'DIV', id: 'modal-backdrop', className: 'overlay active' },
  });
  await assert.rejects(
    () => click(sOccluded, 'btn-toggle-split'),
    (err) => err instanceof assert.AssertionError
      && /#btn-toggle-split/.test(err.message)
      && /DIV#modal-backdrop\.overlay\.active/.test(err.message)
  );
  assert.deepEqual(sOccluded.moves, [], 'non-faded occlusion should not dispatch wake moves');
  assert.deepEqual(sOccluded.clicks, [], 'occluded element must not be clicked');

  const sZen = createFakeClickSession({
    faded: true,
    zen: true,
    occluder: { tagName: 'DIV', id: 'editor', className: '' },
  });
  await assert.rejects(
    () => clickSelector(sZen, '.btn-toggle-split'),
    (err) => err instanceof assert.AssertionError
      && /\.btn-toggle-split/.test(err.message)
      && /DIV#editor/.test(err.message)
      && /zen-mode/.test(err.message)
  );
  assert.deepEqual(sZen.moves, [], 'zen-mode must not dispatch wake moves');
  assert.deepEqual(sZen.clicks, [], 'zen-mode occluded element must not be clicked');
});

console.log(`\nsmoke_infra_test: ${passed} passed`);
