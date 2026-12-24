// Exploration kit: drives frontend/ (served by tools/eval_server/server.mjs with mock_backend.js) in a
// HEADLESS Edge instance managed by PID and unique profile directory.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../eval_server/server.mjs';
import { CDP, findEdge, Page, shutdownEdge, sleep } from '../eval_server/cdp.mjs';

export { sleep };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOKS_SOURCE = fs.readFileSync(path.join(HERE, 'page_hooks.js'), 'utf8');

// ---- keys ----
const NAMED = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Insert: { key: 'Insert', code: 'Insert', vk: 45 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
};
for (let i = 1; i <= 12; i++) NAMED['F' + i] = { key: 'F' + i, code: 'F' + i, vk: 111 + i };
const ALIASES = { Esc: 'Escape', Return: 'Enter', Space: ' ', Del: 'Delete', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', PgUp: 'PageUp', PgDn: 'PageDown' };

const SHIFTED = { '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`' };
const SHIFT_OF = Object.fromEntries(Object.entries(SHIFTED).map(([shifted, base]) => [base, shifted]));
const CODES = { '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192] };

function modifierBits(m) { return (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0); }

export function keyEvents(name, mods = {}) {
  const wanted = ALIASES[name] || name;
  let base;
  let printable = null;
  let shift = !!mods.shift;
  if (NAMED[wanted]) {
    const n = NAMED[wanted];
    base = { key: n.key, code: n.code, vk: n.vk };
    printable = n.text || null;
  } else if (typeof wanted === 'string' && Array.from(wanted).length === 1) {
    const isLetter = /^[a-zA-Z]$/.test(wanted);
    const shiftedSymbol = Object.prototype.hasOwnProperty.call(SHIFTED, wanted);
    shift = shift || (isLetter && wanted !== wanted.toLowerCase()) || shiftedSymbol;
    let key = wanted;
    if (isLetter) key = shift ? wanted.toUpperCase() : wanted.toLowerCase();
    else if (mods.shift && !shiftedSymbol && SHIFT_OF[wanted]) key = SHIFT_OF[wanted];
    const lookup = SHIFTED[key] || key;
    let code = '';
    let vk = 0;
    if (/^[a-zA-Z]$/.test(lookup)) { code = 'Key' + lookup.toUpperCase(); vk = lookup.toUpperCase().charCodeAt(0); }
    else if (/^[0-9]$/.test(lookup)) { code = 'Digit' + lookup; vk = lookup.charCodeAt(0); }
    else if (CODES[lookup]) { code = CODES[lookup][0]; vk = CODES[lookup][1]; }
    base = { key, code, vk };
    printable = key;
  } else {
    throw new Error('unsupported key: ' + JSON.stringify(name));
  }
  const modifiers = modifierBits({ ...mods, shift });
  const common = { modifiers, key: base.key, code: base.code, windowsVirtualKeyCode: base.vk, nativeVirtualKeyCode: base.vk };
  const text = !mods.ctrl && !mods.alt && !mods.meta ? printable : null;
  const down = text ? { type: 'keyDown', ...common, text, unmodifiedText: text } : { type: 'rawKeyDown', ...common };
  return [down, { type: 'keyUp', ...common }];
}

export function clipboardAction(name, mods = {}) {
  const k = String(name).length === 1 ? String(name).toLowerCase() : (ALIASES[name] || name);
  const mod = !!(mods.ctrl || mods.meta);
  if (mod && !mods.alt && (k === 'v' || k === 'c' || k === 'x')) return k === 'v' ? 'paste' : (k === 'c' ? 'copy' : 'cut');
  if (k === 'Insert' && mods.shift && !mod) return 'paste';
  if (k === 'Insert' && mod) return 'copy';
  if (k === 'Delete' && mods.shift && !mod) return 'cut';
  return null;
}

const isAsciiPrintable = (ch) => ch.length === 1 && ch >= ' ' && ch <= '~';

// ---- browser ----
const live = new Set();
let exitHooked = false;

export function closeServer(server) {
  if (!server) return Promise.resolve();
  server.closeAllConnections?.();
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function withGraceTimeout(promise, ms, fallback) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function browserPids(handle) {
  if (!handle) return [];
  return [...new Set([handle.pid, handle.launcherPid].filter((p) => Number.isInteger(p) && p > 0))];
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

function sweepByProfile(profileDir) {
  if (!profileDir || process.platform !== 'win32') return;
  const marker = path.basename(profileDir);
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try { spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore' }); } catch { /* nothing left */ }
}

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  const sweep = () => {
    for (const b of live) {
      const pids = browserPids(b);
      if (pids.length) {
        for (const pid of pids) killTree(pid);
      } else {
        sweepByProfile(b.profileDir);
      }
      try { fs.rmSync(b.profileDir, { recursive: true, force: true }); } catch { /* locked */ }
    }
  };
  process.on('exit', sweep);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { sweep(); process.exit(130); });
}

async function launchHeadless({ width, height }) {
  const edge = findEdge();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'explore-profile-'));
  const args = [
    `--user-data-dir=${profileDir}`,
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--force-device-scale-factor=1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-translate',
    '--disable-features=CalculateNativeWinOcclusion,Translate,msEdgeSync,msEdgeShopping',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--hide-crash-restore-bubble',
    '--lang=en-US',
    `--window-size=${width},${height}`,
    'about:blank',
  ];
  const child = spawn(edge, args, { stdio: 'ignore', windowsHide: true });
  let spawnError = null;
  child.on('error', (e) => { spawnError = e; });
  const handle = { edge, args, launcherPid: child.pid, pid: null, profileDir, debugPort: null, browserCdp: null };
  live.add(handle);
  hookExit();
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let browserPath = '';
  for (let i = 0; i < 200 && !spawnError; i++) {
    if (fs.existsSync(portFile)) {
      try {
        const [portLine, pathLine] = fs.readFileSync(portFile, 'utf8').split('\n');
        if (portLine && pathLine) { handle.debugPort = Number(portLine); browserPath = pathLine.trim(); break; }
      } catch (err) {
        if (!err || !['EBUSY', 'EACCES', 'EPERM', 'ENOENT'].includes(err.code)) throw err;
      }
    }
    await sleep(100);
  }
  try {
    if (!handle.debugPort) throw new Error('headless Edge did not open its DevTools port' + (spawnError ? ': ' + spawnError.message : ''));
    handle.browserCdp = await CDP.connect(`ws://127.0.0.1:${handle.debugPort}${browserPath}`);
    const info = await handle.browserCdp.send('SystemInfo.getProcessInfo');
    const main = (info.processInfo || []).find((p) => p.type === 'browser');
    handle.pid = main ? main.id : null;
  } catch (err) {
    await stopBrowser(handle);
    throw err;
  }
  return handle;
}

const pidAlive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

export async function stopBrowser(handle) {
  if (!handle) return { processGone: true, profileGone: true };
  live.delete(handle);
  const pids = browserPids(handle);
  if (handle.browserCdp) {
    try { await Promise.race([handle.browserCdp.send('Browser.close', {}, { timeoutMs: 1500 }), sleep(1500)]); } catch { /* already closing */ }
    handle.browserCdp.close();
    for (let i = 0; i < 20 && pids.some(pidAlive); i++) await sleep(100);
  }
  for (const pid of pids) {
    if (pidAlive(pid)) killTree(pid);
  }
  for (let i = 0; i < 10 && pids.some(pidAlive); i++) await sleep(100);
  if (handle.profileDir) {
    for (let i = 0; i < 30; i++) {
      try { fs.rmSync(handle.profileDir, { recursive: true, force: true }); } catch { /* still locked */ }
      if (!fs.existsSync(handle.profileDir)) break;
      await sleep(150);
    }
    if (fs.existsSync(handle.profileDir) && process.platform === 'win32') {
      await shutdownEdge({ ...handle, pid: handle.pid || handle.launcherPid });
    }
  }
  return {
    processGone: !pids.some(pidAlive),
    profileGone: !handle.profileDir || !fs.existsSync(handle.profileDir),
  };
}

const TRANSIENT_NETWORK_RE =
  /net::ERR_|WSAENOBUFS|ENOBUFS|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EADDRINUSE|EADDRNOTAVAIL|socket hang up|fetch failed/i;

export function isTransientInfraError(err) {
  if (!err) return false;
  if (err.code === 'ERR_ASSERTION' || err.name === 'AssertionError') return false;
  const msg = String(err.message || err);
  const pageErrorsMatch = /the page logged errors:/i.exec(msg);
  if (pageErrorsMatch) {
    const lines = msg
      .slice(pageErrorsMatch.index + pageErrorsMatch[0].length)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.length > 0 && lines.every((line) => TRANSIENT_NETWORK_RE.test(line));
  }
  if (/page eval failed:/i.test(msg)) return false;
  if (/timed out waiting for:/i.test(msg)) return false;
  if (/msedge\.exe not found/i.test(msg)) return false;
  return (
    /headless Edge did not open its DevTools port|Edge did not open its DevTools port|page target not found|spawn (?:EBUSY|EACCES|EPERM)/i.test(msg) ||
    TRANSIENT_NETWORK_RE.test(msg) ||
    /CDP websocket|CDP connection closed|CDP session closed|CDP target detached|CDP is closed|CDP command "[^"]+" timed out|CDP event "Page\.loadEventFired" timed out|Target closed|Session closed|Inspected target navigated or closed|Browser has been closed|WebSocket is not open|Target\.(?:createBrowserContext|createTarget|attachToTarget|disposeBrowserContext)/i.test(msg)
  );
}

export function shouldRecycleBrowserError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  return (
    /headless Edge did not open its DevTools port|Edge did not open its DevTools port|page target not found/i.test(msg) ||
    /CDP websocket|CDP connection closed|CDP session closed|CDP target detached|CDP is closed|CDP command "[^"]+" timed out|Target closed|Session closed|Inspected target navigated or closed|Browser has been closed|WebSocket is not open|Target\.(?:createBrowserContext|createTarget|attachToTarget|disposeBrowserContext)/i.test(msg)
  );
}

export function createBrowserWorker({ viewport = { w: 1120, h: 720 } } = {}) {
  let browser = null;
  let launchCount = 0;
  const leftovers = [];

  const isHealthy = () => Boolean(
    browser &&
    browser.browserCdp &&
    !browser.browserCdp.closed &&
    browserPids(browser).some(pidAlive)
  );

  async function recycle() {
    if (!browser) return { processGone: true, profileGone: true };
    const b = browser;
    browser = null;
    live.delete(b);
    const res = await stopBrowser(b);
    if (!res.processGone || !res.profileGone) {
      leftovers.push(`browser left behind: ${JSON.stringify(res)}`);
    }
    return res;
  }

  async function ensureBrowser(size = viewport) {
    if (isHealthy()) return browser;
    if (browser) await recycle();
    const w = (size && size.w) || viewport.w || 1120;
    const h = (size && size.h) || viewport.h || 720;
    browser = await launchHeadless({ width: w, height: h });
    launchCount += 1;
    live.add(browser);
    hookExit();
    return browser;
  }

  async function close() {
    const res = await recycle();
    return {
      processGone: res.processGone && leftovers.length === 0,
      profileGone: res.profileGone && leftovers.length === 0,
      leftovers: leftovers.slice(),
    };
  }

  return {
    ensureBrowser,
    recycle,
    close,
    isHealthy,
    get launchCount() { return launchCount; },
    get leftovers() { return leftovers.slice(); },
  };
}

function formatConsoleArgs(args) {
  return (args || []).map((a) => {
    if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
    return a.description || a.type;
  }).join(' ');
}

export async function startExplore(opts = {}) {
  const lang = opts.lang === 'ja' ? 'ja' : 'en';
  const viewport = { w: 1120, h: 720, ...(opts.viewport || {}) };
  const title = opts.title || ('EXPLORE-' + Math.random().toString(16).slice(2, 8));
  const worker = opts.worker || null;
  const ownsBrowser = !worker;
  const ownsServer = !opts.base && !opts.server;

  let server = null;
  let base = opts.base || '';
  if (ownsServer) {
    const started = await startServer({ title });
    server = started.server;
    base = `http://127.0.0.1:${started.port}`;
  } else if (!base && opts.server) {
    base = `http://127.0.0.1:${opts.server.port}`;
  }

  let browser = null;
  let browserContextId = null;
  let page = null;
  try {
    if (worker) {
      browser = await worker.ensureBrowser(viewport);
      const ctx = await browser.browserCdp.send('Target.createBrowserContext', {});
      browserContextId = ctx.browserContextId;
      const tgt = await browser.browserCdp.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
        width: viewport.w,
        height: viewport.h,
      });
      page = await Page.attachTarget(browser.browserCdp, tgt.targetId);
    } else {
      browser = await launchHeadless({ width: viewport.w, height: viewport.h });
      live.add(browser);
      hookExit();
      page = await Page.attach(browser.debugPort, 'about:blank');
    }
  } catch (err) {
    try {
      if (page) { try { page.close(); } catch { /* closed */ } }
      if (worker) {
        let disposeFailed = false;
        if (browser && browserContextId && browser.browserCdp && !browser.browserCdp.closed) {
          try { await browser.browserCdp.send('Target.disposeBrowserContext', { browserContextId }, { timeoutMs: 5000 }); } catch { disposeFailed = true; }
        }
        if (disposeFailed || shouldRecycleBrowserError(err) || !worker.isHealthy()) {
          try { await withGraceTimeout(worker.recycle(), 5000, { processGone: false, profileGone: false, timedOut: true }); } catch { /* best effort */ }
        }
      } else if (browser) {
        live.delete(browser);
        const stopRes = await withGraceTimeout(stopBrowser(browser), 5000, { processGone: false, profileGone: false, timedOut: true });
        if (stopRes.timedOut) live.add(browser);
      }
    } finally {
      if (ownsServer) await closeServer(server);
    }
    throw err;
  }

  const cdp = page.cdp;
  const consoleErrors = [];
  const consoleWarnings = [];
  const on = (method, cb) => cdp.listeners.set(method, [...(cdp.listeners.get(method) || []), cb]);
  const isNoise = (text) => /favicon/i.test(text);
  on('Runtime.consoleAPICalled', (p) => {
    const text = formatConsoleArgs(p.args);
    if (p.type === 'error' && !isNoise(text)) consoleErrors.push(text);
    else if (p.type === 'warning') consoleWarnings.push(text);
  });
  on('Runtime.exceptionThrown', (p) => {
    const d = p.exceptionDetails || {};
    consoleErrors.push('Uncaught: ' + ((d.exception && d.exception.description) || d.text || 'exception'));
  });
  on('Log.entryAdded', (p) => {
    const e = p.entry || {};
    const text = `${e.source || 'log'}: ${e.text || ''}${e.url ? ' (' + e.url + ')' : ''}`;
    if (e.level === 'error' && !isNoise(text)) consoleErrors.push(text);
  });

  const s = { lang, viewport, title, base, page, _browser: browser, _browserContextId: browserContextId };
  let closed = null;

  s.close = async function close() {
    if (closed) return closed;
    closed = (async () => {
      let res = { processGone: false, profileGone: false };
      try {
        try { page.close(); } catch { /* closed */ }
        if (ownsBrowser) {
          live.delete(browser);
          res = await withGraceTimeout(
            stopBrowser(browser),
            5000,
            { processGone: false, profileGone: false, timedOut: true }
          );
          if (res.timedOut) live.add(browser);
        } else {
          let contextDisposed = false;
          if (browser && browserContextId && browser.browserCdp && !browser.browserCdp.closed) {
            try {
              await browser.browserCdp.send('Target.disposeBrowserContext', { browserContextId }, { timeoutMs: 5000 });
              contextDisposed = true;
            } catch {
              contextDisposed = false;
            }
          }
          if (!contextDisposed || !worker.isHealthy()) {
            const rec = await withGraceTimeout(
              worker.recycle(),
              5000,
              { processGone: false, profileGone: false, timedOut: true }
            );
            res = { processGone: rec.processGone, profileGone: rec.profileGone, contextDisposed, recycled: true };
          } else {
            res = { processGone: true, profileGone: true, contextDisposed: true, recycled: false };
          }
        }
      } finally {
        if (ownsServer) await closeServer(server);
      }
      return res;
    })();
    return closed;
  };

  try {
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport.w, height: viewport.h, deviceScaleFactor: 1, mobile: false });
    const init = { notes: opts.notes !== undefined ? opts.notes : (opts.fresh ? [] : undefined), config: opts.config, llm: opts.llm };
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__EXPLORE_INIT = ${JSON.stringify(init)};\n${HOOKS_SOURCE}` });
    const navParams = new URLSearchParams({ lang });
    if (!ownsServer) navParams.set('title', title);
    if (opts.fresh) navParams.set('fresh', '1');
    await page.navigate(`${base}/?${navParams.toString()}`);
    await page.waitFor('window.__docshot && window.__docshot.isReady()', { timeout: 30000, label: 'the app to be ready' });
    if (!(await page.eval('!!(window.backend && window.backend.__exploreWrapped && window.__explore)'))) {
      throw new Error('the exploration hooks are not active: did tools/eval_server/mock_backend.js change how it installs window.backend or __DOCSHOT_BOOT?');
    }
    if (opts.backend) await page.eval(`window.__explore.setBackend(${JSON.stringify(opts.backend)})`);
    await page.eval('window.__explore.reset()');
  } catch (err) {
    if (worker && shouldRecycleBrowserError(err)) {
      try { page.close(); } catch { /* closed */ }
      try { await worker.recycle(); } catch { /* best effort */ }
    }
    await s.close();
    throw err;
  }

  s.key = async function key(name, mods = {}) {
    const action = clipboardAction(name, mods);
    if (action) return page.eval(`window.__explore.clipKey(${JSON.stringify(action)}, ${JSON.stringify(mods)})`);
    const [down, up] = keyEvents(name, mods);
    await cdp.send('Input.dispatchKeyEvent', down);
    await cdp.send('Input.dispatchKeyEvent', up);
    return undefined;
  };

  s.type = async function type(text, { delayMs = 0, insert = false } = {}) {
    const clean = String(text).replace(/\r\n?/g, '\n');
    if (insert) { await cdp.send('Input.insertText', { text: clean }); return; }
    for (const ch of Array.from(clean)) {
      if (ch === '\n') await s.key('Enter');
      else if (ch === '\t') await s.key('Tab');
      else if (isAsciiPrintable(ch)) await s.key(ch);
      else await cdp.send('Input.insertText', { text: ch });
      if (delayMs) await sleep(delayMs);
    }
  };

  s.ev = (expr) => page.eval(expr);

  s.waitFor = async function waitFor(cond, { timeout = 8000, interval = 50 } = {}) {
    try {
      return await page.waitFor(cond, { timeout, interval });
    } catch (err) {
      let where = '';
      try {
        const st = await page.eval('window.__explore.state()');
        const open = Object.keys(st.panels).filter((k) => st.panels[k]);
        where = ` | status: ${JSON.stringify(st.statusText)}, toasts: ${JSON.stringify(st.toasts.slice(-3))}, open panels: [${open.join(', ')}], pending LLM: ${st.pendingLlm}`;
      } catch { /* page gone */ }
      throw new Error(err.message + where);
    }
  };

  s.state = async function state() {
    const st = await page.eval('window.__explore.state()');
    st.consoleErrors = consoleErrors.slice();
    st.consoleWarnings = consoleWarnings.slice();
    return st;
  };

  s.shot = async function shot(file) {
    const out = path.resolve(file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, await page.screenshot());
    return out;
  };

  s.setLlm = (spec) => page.eval(`window.__explore.setLlm(${JSON.stringify(spec || {})})`);
  s.setBackend = (overrides) => page.eval(`window.__explore.setBackend(${JSON.stringify(overrides || {})})`);

  return s;
}
