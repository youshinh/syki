// Isolated Edge launcher and a minimal Chrome DevTools Protocol client (Node 24: global WebSocket/fetch).
//
// The browser is started with its own temporary --user-data-dir, so it never touches the user's
// browser profile or any running syki::sok. Input is sent through CDP only (never OS-level keyboard or
// mouse). Paste shortcuts are deliberately NOT sent as real key events: Blink would execute a native
// paste from the real clipboard.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

export function findEdge() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('msedge.exe not found (set EDGE_PATH)');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { sleep };

// The media features the harness may force (--media), with the values the engine knows. Emulation.setEmulatedMedia ignores a name it does
// not know without saying so, so the list is closed: a typo is an error here, not a quietly unchanged picture.
export const MEDIA_FEATURES = {
  'forced-colors': ['active', 'none'],
  'prefers-contrast': ['more', 'less', 'custom', 'no-preference'],
  'prefers-reduced-motion': ['reduce', 'no-preference'],
  'prefers-reduced-transparency': ['reduce', 'no-preference'],
  'prefers-color-scheme': ['dark', 'light'],
  'prefers-reduced-data': ['reduce', 'no-preference']
};

// 'forced-colors:active,prefers-reduced-motion:reduce' -> [{ name: 'forced-colors', value: 'active' }, ...]. Short names are accepted:
// 'forced' = forced-colors:active, 'contrast' = prefers-contrast:more, 'reduce-motion' = prefers-reduced-motion:reduce.
export function parseMedia(spec) {
  const SHORT = { forced: 'forced-colors:active', contrast: 'prefers-contrast:more', 'reduce-motion': 'prefers-reduced-motion:reduce', 'reduce-transparency': 'prefers-reduced-transparency:reduce' };
  const out = [];
  for (const raw of String(spec || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [name, value] = (SHORT[raw] || raw).split(':').map((s) => s.trim());
    if (!MEDIA_FEATURES[name]) throw new Error(`--media: unknown feature "${name}" (known: ${Object.keys(MEDIA_FEATURES).join(', ')})`);
    if (!MEDIA_FEATURES[name].includes(value)) throw new Error(`--media: "${name}" takes ${MEDIA_FEATURES[name].join(' | ')}, not "${value}"`);
    if (out.some((f) => f.name === name)) throw new Error(`--media: "${name}" is given twice`);
    out.push({ name, value });
  }
  return out;
}

// ---- launcher -----------------------------------------------------------------------------------
export async function launchEdge({ url, width, height, x = 40, y = 40 }) {
  const edge = findEdge();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docshot-profile-'));
  const args = [
    `--user-data-dir=${profileDir}`,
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
    `--window-position=${x},${y}`,
    `--window-size=${width},${height}`,
    `--app=${url}`,
  ];
  const child = spawn(edge, args, { stdio: 'ignore', windowsHide: false });
  const handle = { edge, args, child, pid: child.pid, profileDir, debugPort: null };

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(portFile)) {
      try {
        const lines = fs.readFileSync(portFile, 'utf8').split('\n');
        if (lines[0]) { handle.debugPort = Number(lines[0]); break; }
      } catch (err) {
        if (!err || !['EBUSY', 'EACCES', 'EPERM', 'ENOENT'].includes(err.code)) throw err;
      }
    }
    await sleep(250);
  }
  if (!handle.debugPort) {
    await shutdownEdge(handle);
    throw new Error('Edge did not open its DevTools port');
  }
  return handle;
}

// Kills only the browser this harness started: its process tree, then anything still carrying its
// unique profile folder name on the command line. Never kills by image name.
export async function shutdownEdge(handle) {
  if (!handle) return;
  try { if (handle.pid) spawnSync('taskkill', ['/PID', String(handle.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
  const marker = path.basename(handle.profileDir);
  try {
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
  } catch { /* nothing left */ }
  await sleep(800);
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(handle.profileDir, { recursive: true, force: true }); } catch { /* still locked */ }
    if (!fs.existsSync(handle.profileDir)) break;
    await sleep(500);
  }
}

export function leftoverProcesses(handle) {
  const marker = path.basename(handle.profileDir);
  const ps = `(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'msedge*' -and $_.CommandLine -like '*${marker}*' } | Measure-Object).Count`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  return Number((r.stdout || '0').trim()) || 0;
}

// ---- CDP client ---------------------------------------------------------------------------------
export const DEFAULT_CDP_TIMEOUT_MS = 20000;

function removeListener(map, method, cb) {
  const arr = map.get(method);
  if (!arr) return;
  const next = arr.filter((f) => f !== cb);
  if (next.length) map.set(method, next);
  else map.delete(method);
}

function createOnceWaiter(owner, method, opts = {}) {
  const timeoutMs = typeof opts === 'number' ? opts : (opts && opts.timeoutMs ? opts.timeoutMs : 0);
  if (owner.closed) {
    const p = Promise.reject(owner.closeError || new Error(`CDP is closed (cannot wait for ${method})`));
    p.cancel = () => {};
    return p;
  }
  let waiter = null;
  const promise = new Promise((resolve, reject) => {
    const cleanup = () => {
      if (!waiter) return;
      if (waiter.timer) clearTimeout(waiter.timer);
      removeListener(owner.listeners, method, waiter.cb);
      owner.waiters.delete(waiter);
      waiter = null;
    };
    const cb = (params) => {
      cleanup();
      resolve(params);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          cleanup();
          reject(new Error(`CDP event "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : null;
    waiter = { method, cb, reject, timer, cleanup };
    owner.waiters.add(waiter);
    owner.listeners.set(method, [...(owner.listeners.get(method) || []), cb]);
  });
  promise.cancel = () => {
    if (waiter) waiter.cleanup();
  };
  return promise;
}

export class CDPSession {
  constructor(parent, sessionId) {
    this.parent = parent;
    this.sessionId = sessionId;
    this.listeners = new Map();
    this.waiters = new Set();
    this.closed = false;
    this.closeError = null;
  }

  send(method, params = {}, opts = {}) {
    if (this.closed) {
      return Promise.reject(this.closeError || new Error(`CDP session closed (cannot send ${method})`));
    }
    return this.parent.send(method, params, { ...opts, sessionId: this.sessionId });
  }

  once(method, opts = {}) {
    return createOnceWaiter(this, method, opts);
  }

  _dispatchEvent(method, params) {
    const cbs = this.listeners.get(method);
    if (!cbs || !cbs.length) return;
    for (const cb of [...cbs]) cb(params);
  }

  _onDisconnect(err) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    for (const [id, entry] of [...this.parent.pending.entries()]) {
      if (entry.sessionId === this.sessionId) {
        if (entry.timer) clearTimeout(entry.timer);
        this.parent.pending.delete(id);
        entry.reject(err);
      }
    }
    for (const waiter of [...this.waiters]) {
      waiter.cleanup();
      waiter.reject(err);
    }
    this.waiters.clear();
    this.listeners.clear();
    this.parent.sessions.delete(this.sessionId);
  }

  close() {
    this._onDisconnect(new Error('CDP session closed'));
  }
}

export class CDP {
  constructor(ws, { timeoutMs = DEFAULT_CDP_TIMEOUT_MS } = {}) {
    this.ws = ws;
    this.id = 0;
    this.defaultTimeoutMs = timeoutMs;
    this.pending = new Map();
    this.listeners = new Map();
    this.waiters = new Set();
    this.sessions = new Map();
    this.closed = false;
    this.closeError = null;

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        if (msg.sessionId) {
          const sess = this.sessions.get(msg.sessionId);
          if (sess) sess._dispatchEvent(msg.method, msg.params);
        } else {
          if (msg.method === 'Target.detachedFromTarget' && msg.params && msg.params.sessionId) {
            const sess = this.sessions.get(msg.params.sessionId);
            if (sess) sess._onDisconnect(new Error(`CDP target detached (${msg.params.sessionId})`));
          }
          const cbs = this.listeners.get(msg.method);
          if (cbs && cbs.length) {
            for (const cb of [...cbs]) cb(msg.params);
          }
        }
      }
    });

    ws.addEventListener('close', (ev) => {
      const code = ev && ev.code ? ` (code ${ev.code})` : '';
      const reason = ev && ev.reason ? `: ${ev.reason}` : '';
      this._failAll(new Error(`CDP websocket closed${code}${reason}`));
    });

    ws.addEventListener('error', (ev) => {
      const detail = ev && ev.message ? `: ${ev.message}` : '';
      this._failAll(new Error(`CDP websocket error${detail}`));
    });
  }

  _failAll(err) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    for (const waiter of [...this.waiters]) {
      waiter.cleanup();
      waiter.reject(err);
    }
    this.waiters.clear();
    for (const sess of [...this.sessions.values()]) {
      sess._onDisconnect(err);
    }
    this.sessions.clear();
  }

  static async connect(wsUrl, { timeoutMs = 15000, commandTimeoutMs = DEFAULT_CDP_TIMEOUT_MS } = {}) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
        fn(arg);
      };
      const onOpen = () => done(resolve);
      const onError = () => done(reject, new Error('CDP websocket error'));
      const onClose = () => done(reject, new Error('CDP websocket closed during connect'));
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            try { ws.close(); } catch { /* closed */ }
            done(reject, new Error(`CDP websocket connect timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
      ws.addEventListener('close', onClose, { once: true });
    });
    return new CDP(ws, { timeoutMs: commandTimeoutMs });
  }

  createSession(sessionId) {
    const sess = new CDPSession(this, sessionId);
    this.sessions.set(sessionId, sess);
    return sess;
  }

  send(method, params = {}, opts = {}) {
    if (this.closed || (this.ws.readyState !== undefined && this.ws.readyState !== 1)) {
      return Promise.reject(this.closeError || new Error(`CDP websocket is closed (cannot send ${method})`));
    }
    const id = ++this.id;
    const timeoutMs = opts && opts.timeoutMs !== undefined ? opts.timeoutMs : this.defaultTimeoutMs;
    const sessionId = opts && opts.sessionId ? opts.sessionId : undefined;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (!this.pending.has(id)) return;
            this.pending.delete(id);
            reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, timer, sessionId });
      try {
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`CDP websocket send failed for ${method}: ${err && err.message ? err.message : err}`));
      }
    });
  }

  once(method, opts = {}) {
    if (this.closed || (this.ws.readyState !== undefined && this.ws.readyState !== 1)) {
      const p = Promise.reject(this.closeError || new Error(`CDP websocket is closed (cannot wait for ${method})`));
      p.cancel = () => {};
      return p;
    }
    return createOnceWaiter(this, method, opts);
  }

  close() {
    this._failAll(new Error('CDP connection closed'));
    try { this.ws.close(); } catch { /* closed */ }
  }
}

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  End: { key: 'End', code: 'End', vk: 35 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  F11: { key: 'F11', code: 'F11', vk: 122 },
  ',': { key: ',', code: 'Comma', vk: 188 },
  '\\': { key: '\\', code: 'Backslash', vk: 220 },
};

function keyInfo(name) {
  if (KEYS[name]) return KEYS[name];
  if (/^[a-zA-Z]$/.test(name)) return { key: name, code: 'Key' + name.toUpperCase(), vk: name.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(name)) return { key: name, code: 'Digit' + name, vk: name.charCodeAt(0) };
  throw new Error('unsupported key: ' + name);
}

export class Page {
  constructor(cdp, windowId) {
    this.cdp = cdp;
    this.windowId = windowId;
  }

  // `media`: media features to force for the whole run, [{ name, value }] (see parseMedia). The one the harness always sets is
  // prefers-reduced-motion: no-preference (below); a feature of the same name in `media` replaces it.
  static async attach(debugPort, titleToken, media = []) {
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && String(t.title).includes(titleToken)) || null;
      } catch { /* not up yet */ }
      if (!target) await sleep(250);
    }
    if (!target) throw new Error('page target not found');
    const cdp = await CDP.connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    // The window is not the foreground window while it is driven: behave as focused (active selection
    // colour, focus rings, blinking caret) like the real app does when a user works in it.
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // A remote or "reduce animations" Windows session reports prefers-reduced-motion: reduce, and the app then (rightly) skips its
    // fades. The pictures and recordings show the app as it looks with animations on.
    const page = new Page(cdp, null);
    await page.setMedia(media);
    const w = await cdp.send('Browser.getWindowForTarget');
    page.windowId = w.windowId;
    return page;
  }

  static async attachTarget(browserCdp, targetId, media = []) {
    const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: true });
    const session = browserCdp.createSession(sessionId);
    try {
      await session.send('Page.enable');
      await session.send('Runtime.enable');
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      const page = new Page(session, null);
      page.targetId = targetId;
      page.sessionId = sessionId;
      await page.setMedia(media);
      try {
        const w = await browserCdp.send('Browser.getWindowForTarget', { targetId });
        page.windowId = w.windowId;
      } catch { /* windowId optional in headless target contexts */ }
      return page;
    } catch (err) {
      session.close();
      throw err;
    }
  }

  // Emulation.setEmulatedMedia REPLACES the whole list each time it is called, so this always sends the base feature plus `media`.
  // The setting belongs to the browser tab, not to a document: it stays across navigations.
  async setMedia(media = []) {
    const features = [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
      .filter((f) => !media.some((m) => m.name === f.name))
      .concat(media);
    await this.cdp.send('Emulation.setEmulatedMedia', { features });
    this.media = features;
    return features;
  }

  // What the page itself says about the features that were forced: [{ name, value, matches }]. A feature the engine does not know makes
  // matchMedia answer "not all" (matches false) for any value, which is how a silently ignored feature shows up.
  async mediaReport() {
    const q = JSON.stringify((this.media || []).map((f) => ({ name: f.name, value: f.value })));
    return this.eval(`${q}.map(function (f) { return { name: f.name, value: f.value, matches: matchMedia('(' + f.name + ': ' + f.value + ')').matches }; })`);
  }

  async eval(expression) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('page eval failed: ' + ((d.exception && d.exception.description) || d.text) + '\n' + expression.slice(0, 200));
    }
    return r.result.value;
  }

  async navigate(url, { timeoutMs = DEFAULT_CDP_TIMEOUT_MS } = {}) {
    const loaded = this.cdp.once('Page.loadEventFired', { timeoutMs });
    loaded.catch(() => {});
    let res;
    try {
      res = await this.cdp.send('Page.navigate', { url }, { timeoutMs });
    } catch (err) {
      loaded.cancel?.();
      throw err;
    }
    if (res && res.errorText) {
      loaded.cancel?.();
      throw new Error(`Page.navigate failed: ${res.errorText} (${url})`);
    }
    await loaded;
  }

  async setInnerSize(w, h) {
    let cur = await this.eval('({iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight})');
    let width = w + (cur.ow - cur.iw);
    let height = h + (cur.oh - cur.ih);
    for (let i = 0; i < 4; i++) {
      await this.cdp.send('Browser.setWindowBounds', { windowId: this.windowId, bounds: { windowState: 'normal', width, height } });
      await sleep(400);
      cur = await this.eval('({iw: innerWidth, ih: innerHeight, ow: outerWidth, oh: outerHeight})');
      if (cur.iw === w && cur.ih === h) return cur;
      width += w - cur.iw;
      height += h - cur.ih;
    }
    return cur;
  }

  async setPosition(x, y) {
    await this.cdp.send('Browser.setWindowBounds', { windowId: this.windowId, bounds: { windowState: 'normal', left: x, top: y } });
  }

  // name: 'k', 'Enter', ...; mods: { ctrl, alt, shift }
  async key(name, mods = {}) {
    const info = keyInfo(name);
    const modifiers = (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.shift ? 8 : 0);
    const base = { modifiers, key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
    const printable = !mods.ctrl && !mods.alt && (info.text || info.key.length === 1);
    const text = printable ? (info.text || (mods.shift ? info.key.toUpperCase() : info.key)) : undefined;
    await this.cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async type(text) {
    await this.cdp.send('Input.insertText', { text });
  }

  async mouseMove(x, y) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  }

  async click(x, y, { button = 'left', clickCount = 1 } = {}) {
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
  }

  async screenshot() {
    const r = await this.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    return Buffer.from(r.data, 'base64');
  }

  async waitFor(expression, { timeout = 8000, interval = 100, label = expression } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        if (await this.eval(expression)) return true;
      } catch (err) {
        if (this.cdp.closed || (this.cdp.parent && this.cdp.parent.closed)) throw err;
        /* page still loading */
      }
      await sleep(interval);
    }
    throw new Error('timed out waiting for: ' + label);
  }

  close() { this.cdp.close(); }
}
