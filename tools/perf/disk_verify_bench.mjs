#!/usr/bin/env node
// Repeatable before-and-after benchmark for restored-tab disk verification (30 x 100 KB tabs).
// Measures IPC call count, serialized bytes transferred, main-thread DiskSync.sum calls, and wall-clock latency.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DiskSync = require('../../frontend/js/disk_sync.js');
const { createPostMessageBackendProxy } = require('../../frontend/js/backend_proxy.js');

const appSrc = fs.readFileSync(path.join(__dirname, '../../frontend/js/app.js'), 'utf8');

function extractSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start === -1) throw new Error(`start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end === -1) throw new Error(`end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

const reconcileSrc = extractSlice(appSrc, '  function reconcileWithDisk(', '  // slot_agent.js');
const verifySrc = extractSlice(
  appSrc,
  '  let diskVerifyInFlight = false;',
  '  // True when a tab holds text that is not in its file:'
);

function buildFixture(tabCount, noteBytes, mode) {
  const line = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. 0123456789\n';
  const baseBody = line.repeat(Math.ceil(noteBytes / line.length)).slice(0, noteBytes);
  const disk = new Map();
  const diskSigs = new Map();
  const tabs = [];

  for (let i = 0; i < tabCount; i++) {
    const filePath = `C:\\notes\\note_${String(i).padStart(2, '0')}.md`;
    const tabContent = `# Note ${i}\n` + baseBody;
    const tabSig = DiskSync.sum(tabContent);
    let onDisk = tabContent;
    let isDirty = false;
    if (mode === 'mixed' && i === 3) {
      // Clean tab modified externally -> should reload
      onDisk = `# Note ${i} (edited externally)\n` + baseBody;
    } else if (mode === 'mixed' && i === 7) {
      // Unsaved tab modified externally -> should flag conflict without fetching body
      onDisk = `# Note ${i} (conflict on disk)\n` + baseBody;
      isDirty = true;
    }
    disk.set(filePath, onDisk);
    diskSigs.set(filePath, DiskSync.sum(onDisk));
    tabs.push({
      id: `tab-${i}`,
      title: `note_${String(i).padStart(2, '0')}.md`,
      path: filePath,
      content: tabContent,
      diskSig: tabSig,
      isDirty,
      diskConflict: false,
      needsDiskHydration: false,
      cursorPos: 0
    });
  }
  return { tabs, disk, diskSigs };
}

async function runCase({ mode, impl }) {
  const { tabs, disk, diskSigs } = buildFixture(30, 100 * 1024, mode);
  let ipcCalls = 0;
  let bytesTransferred = 0;
  let sumCalls = 0;
  let bodyBytesTransferred = 0;
  const messages = [];
  const conflicts = [];
  const reloaded = [];

  const handlers = new Set();
  const webview = {
    postMessage(msg) {
      ipcCalls++;
      const reqStr = JSON.stringify(msg);
      bytesTransferred += Buffer.byteLength(reqStr, 'utf8');
      // Simulate asynchronous IPC round-trip over WebView2 postMessage
      setImmediate(() => {
        let resp;
        if (msg.method === 'readFileByPath') {
          const p = msg.params[0];
          const content = disk.get(p) || '';
          bodyBytesTransferred += Buffer.byteLength(content, 'utf8');
          const result = impl === 'before'
            ? { path: p, title: path.win32.basename(p), content, encoding: 'UTF-8' }
            : { path: p, title: path.win32.basename(p), content, encoding: 'UTF-8', sig: diskSigs.get(p) };
          resp = { id: msg.id, ok: true, result };
        } else if (msg.method === 'checkFilesDiskSig') {
          const paths = msg.params[0] || [];
          const result = paths.map((p) => ({
            path: p,
            sig: diskSigs.get(p) || '',
            ok: diskSigs.has(p)
          }));
          resp = { id: msg.id, ok: true, result };
        } else {
          resp = { id: msg.id, ok: false, error: `unexpected method: ${msg.method}` };
        }
        const respStr = JSON.stringify(resp);
        bytesTransferred += Buffer.byteLength(respStr, 'utf8');
        for (const fn of Array.from(handlers)) {
          fn({ data: respStr });
        }
      });
    },
    addEventListener(type, fn) { if (type === 'message') handlers.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') handlers.delete(fn); }
  };

  const proxy = createPostMessageBackendProxy({ webview, targetWindow: {} });
  const backend = impl === 'before'
    ? { readFileByPath: proxy.readFileByPath }
    : proxy;

  const instrumentedDiskSync = Object.assign({}, DiskSync, {
    sum(text) {
      sumCalls++;
      return DiskSync.sum(text);
    }
  });

  const ctx = {
    tabs,
    activeTabId: tabs[0].id,
    secondaryTabId: null,
    isSplitMode: false,
    isPreviewMode: false,
    editorEl: { value: tabs[0].content, selectionStart: 0, selectionEnd: 0 },
    tabUndoHistory: null,
    cachedLineCount: 0,
    window: {
      DiskSync: instrumentedDiskSync,
      backend
    },
    getTab(id) { return tabs.find((t) => t.id === id) || null; },
    tabHasUnsavedText(tab) { return !!tab.isDirty; },
    rememberDiskText(tab, text) {
      tab.diskSig = instrumentedDiskSync.sum(text);
      tab.diskConflict = false;
    },
    adoptDiskText(tab, text) {
      if (tab.content === text) return 'unchanged';
      tab.content = text;
      tab.diskSig = diskSigs.get(tab.path);
      reloaded.push(tab.id);
      return 'refreshed';
    },
    flagDiskConflict(tab) {
      if (tab.diskConflict) return;
      tab.diskConflict = true;
      conflicts.push(tab.id);
    },
    renderTabs() {},
    updateLineNumbers() {},
    updateStatusBar() {},
    renderPreview() {},
    updateSecondaryPane() {},
    showMessage(msg) { messages.push(msg); },
    t(key, params) { return `${key}:${JSON.stringify(params || {})}`; }
  };

  vm.runInNewContext(
    `${reconcileSrc}\n${verifySrc}\nthis.__verify = verifyRestoredTabsAgainstDisk;`,
    ctx
  );

  const t0 = performance.now();
  await ctx.__verify();
  const wallMs = Number((performance.now() - t0).toFixed(2));
  proxy.__dispose();

  return {
    mode,
    impl,
    ipcCalls,
    bytesTransferred,
    bodyBytesTransferred,
    diskSyncSumCalls: sumCalls,
    wallMs,
    reloadedCount: reloaded.length,
    conflictCount: conflicts.length
  };
}

async function main() {
  const results = [];
  for (const mode of ['unchanged', 'mixed']) {
    results.push(await runCase({ mode, impl: 'before' }));
    results.push(await runCase({ mode, impl: 'after' }));
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  console.log('Disk Verification Benchmark (30 tabs x 100 KB):');
  console.log('| Scenario | Impl | IPC calls | Total bytes | Body bytes | DiskSync.sum | Wall (ms) | Reloaded | Conflicts |');
  console.log('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of results) {
    console.log(
      `| ${r.mode} | ${r.impl} | ${r.ipcCalls} | ${r.bytesTransferred} | ${r.bodyBytesTransferred} | ${r.diskSyncSumCalls} | ${r.wallMs} | ${r.reloadedCount} | ${r.conflictCount} |`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
