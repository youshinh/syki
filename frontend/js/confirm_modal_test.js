// Regression tests for the shared confirm-modal lifecycle in frontend/js/app.js
// (openConfirmModal, confirmSaveDialog, customConfirm, confirmDiskConflict).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractSlice } = require('../../tests/helpers/source_extract.js');
const APP_JS_PATH = path.join(__dirname, 'app.js');
const APP_SRC = fs.readFileSync(APP_JS_PATH, 'utf8');

const CONFIRM_CORE_SRC = extractSlice(
  APP_SRC,
  '// Custom In-App Confirm Dialog (lazy — hydrated on first open)',
  '// --- Non-Intrusive Tab-Based IME Guardian'
);

const DISK_CONFLICT_SRC = extractSlice(
  APP_SRC,
  'async function confirmDiskConflict(title) {',
  '// "Load the file":'
);

const SAVE_FAILURE_SRC = extractSlice(
  APP_SRC,
  '// Maps a tab\'s failed save error to a clear recovery message in the active UI language.',
  '// Opens recovery for the first failed dirty tab'
);

class FakeClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) { names.forEach((n) => this._set.add(n)); }
  remove(...names) { names.forEach((n) => this._set.delete(n)); }
  contains(name) { return this._set.has(name); }
  replace(oldName, newName) {
    if (!this._set.has(oldName)) return false;
    this._set.delete(oldName);
    this._set.add(newName);
    return true;
  }
}

class FakeElement {
  constructor(doc, id, classes = []) {
    this.doc = doc;
    this.id = id;
    this.classList = new FakeClassList(classes);
    this.style = { display: '', whiteSpace: '' };
    this.textContent = '';
    this.onclick = null;
    this.children = [];
    this.parentNode = null;
    this._className = classes.join(' ');
  }
  get className() {
    return this._className;
  }
  set className(val) {
    this._className = String(val || '');
    this.classList = new FakeClassList(this._className.split(/\s+/).filter(Boolean));
  }
  appendChild(child) {
    if (child.parentNode && Array.isArray(child.parentNode.children)) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx !== -1) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  focus() {
    this.doc.activeElement = this;
  }
  click() {
    if (typeof this.onclick === 'function') this.onclick();
  }
}

function createHarness(opts = {}) {
  const includeDom = opts.includeDom !== false;
  let now = opts.initialNow || 10000;
  const timers = [];
  const keyListeners = [];
  let hydrateCalls = 0;

  const doc = {
    activeElement: null,
    _els: new Map(),
    getElementById(id) {
      return this._els.get(id) || null;
    },
    createElement(tag) {
      const el = new FakeElement(doc, '');
      el.tagName = String(tag).toUpperCase();
      return el;
    },
  };

  function populateDom() {
    const modal = new FakeElement(doc, 'confirm-modal', ['modal-backdrop', 'hidden']);
    const footer = new FakeElement(doc, 'confirm-modal-footer', ['modal-footer']);
    const cancel = new FakeElement(doc, 'confirm-modal-cancel', ['btn-secondary']);
    const dontSave = new FakeElement(doc, 'confirm-modal-dontsave', ['btn-secondary']);
    const save = new FakeElement(doc, 'confirm-modal-save', ['btn-primary']);
    const ok = new FakeElement(doc, 'confirm-modal-ok', ['btn-primary', 'hidden']);
    if (opts.includeFooter !== false) {
      footer.appendChild(cancel);
      footer.appendChild(dontSave);
      footer.appendChild(save);
      footer.appendChild(ok);
      modal.appendChild(footer);
    }
    doc._els.set('confirm-modal', modal);
    doc._els.set('confirm-modal-footer', footer);
    doc._els.set('confirm-modal-message', new FakeElement(doc, 'confirm-modal-message'));
    doc._els.set('confirm-modal-diff', new FakeElement(doc, 'confirm-modal-diff', ['confirm-diff', 'hidden']));
    doc._els.set('confirm-modal-save', save);
    doc._els.set('confirm-modal-dontsave', dontSave);
    doc._els.set('confirm-modal-ok', ok);
    doc._els.set('confirm-modal-cancel', cancel);
    doc._els.set('confirm-modal-close', new FakeElement(doc, 'confirm-modal-close', ['btn-icon']));
  }

  let hydrateImpl = opts.ensureModalHydrated || (async () => {
    if (includeDom && doc._els.size === 0) populateDom();
  });

  const win = {
    DiskSync: require('./disk_sync.js'),
    addEventListener(type, fn, capture) {
      if (type === 'keydown') keyListeners.push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture) {
      const cap = Boolean(capture);
      const idx = keyListeners.findIndex((l) => l.fn === fn && l.capture === cap);
      if (idx !== -1) keyListeners.splice(idx, 1);
    },
  };

  const sandbox = {
    document: doc,
    window: win,
    Date: { now: () => now },
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    t(key, vars) {
      return vars ? `${key}:${JSON.stringify(vars)}` : key;
    },
    async ensureModalHydrated(id, partialPath) {
      hydrateCalls++;
      assert.equal(id, 'confirm-modal');
      assert.equal(partialPath, 'partials/confirm-modal.html');
      return hydrateImpl(id, partialPath);
    },
  };

  vm.createContext(sandbox);
  const exportsObj = vm.runInContext(
    `(function () {\n${CONFIRM_CORE_SRC}\n${DISK_CONFLICT_SRC}\n${SAVE_FAILURE_SRC}\nreturn {\n` +
      `  openConfirmModal,\n` +
      `  confirmSaveDialog,\n` +
      `  customConfirm,\n` +
      `  confirmDiskConflict,\n` +
      `  confirmSaveFailure,\n` +
      `  saveFailureMessage,\n` +
      `  confirmModalTaken,\n` +
      `  CONFIRM_KEY_GRACE_MS,\n` +
      `  getState: () => ({ confirmModalHydrating, hasRelease: confirmModalRelease !== null }),\n` +
      `  triggerRelease: () => { if (confirmModalRelease) confirmModalRelease(); }\n` +
      `};\n})()`,
    sandbox
  );

  function pressKey(init) {
    const ev = Object.assign(
      {
        key: '',
        keyCode: 0,
        isComposing: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        repeat: false,
        defaultPrevented: false,
        stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
      },
      init
    );
    keyListeners.slice().forEach((l) => l.fn(ev));
    return ev;
  }

  function flushTimers() {
    const pending = timers.splice(0, timers.length);
    pending.forEach((t) => t.fn());
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  return {
    ...exportsObj,
    doc,
    el: (id) => doc.getElementById(id),
    pressKey,
    flushTimers,
    flushMicrotasks,
    advanceTime: (ms) => { now += ms; },
    keyListenerCount: () => keyListeners.length,
    getHydrateCalls: () => hydrateCalls,
    setHydrateImpl: (fn) => { hydrateImpl = fn; },
    populateDom,
  };
}

let queue = Promise.resolve();
let passed = 0;
function test(name, fn) {
  queue = queue.then(async () => {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  });
}

test('re-entrancy rejection returns distinct busyResult while modal is open', async () => {
  const h = createHarness();
  const first = h.confirmSaveDialog('draft.md');
  await h.flushMicrotasks();

  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false);
  assert.equal(await h.confirmSaveDialog('other.md'), 'cancel');
  assert.equal(await h.customConfirm('Overwrite?'), false);
  assert.equal(await h.confirmDiskConflict('other.md'), 'cancel');
  assert.equal(h.keyListenerCount(), 1, 'no stacked keydown listeners');

  h.el('confirm-modal-save').click();
  assert.equal(await first, 'save');
  assert.equal(h.keyListenerCount(), 0);
  assert.equal(h.getState().hasRelease, false);
});

test('re-entrancy rejection during hydration and hydrating flag reset on error', async () => {
  let rejectHydrate;
  const h = createHarness({
    ensureModalHydrated: () => new Promise((_, reject) => { rejectHydrate = reject; }),
  });

  const first = h.customConfirm('Wait for hydration');
  await h.flushMicrotasks();
  assert.equal(h.getState().confirmModalHydrating, true);

  // Second request while hydrating is immediately rejected with its busyResult
  assert.equal(await h.confirmSaveDialog('busy.md'), 'cancel');
  assert.equal(await h.customConfirm('busy'), false);
  assert.equal(await h.confirmDiskConflict('busy.md'), 'cancel');

  // Failing hydration must reset confirmModalHydrating via finally
  rejectHydrate(new Error('network fail'));
  await assert.rejects(first, /network fail/);
  assert.equal(h.getState().confirmModalHydrating, false);
  assert.equal(h.confirmModalTaken(), false);

  // Subsequent call succeeds once hydration recovers
  h.setHydrateImpl(async () => { h.populateDom(); });
  const recovered = h.customConfirm('Recovered');
  await h.flushMicrotasks();
  h.el('confirm-modal-ok').click();
  assert.equal(await recovered, true);
});

test('missing-DOM fallbacks preserve distinct return values per dialog', async () => {
  const h = createHarness({ includeDom: false });
  assert.equal(await h.confirmSaveDialog('note.md'), 'dontsave');
  assert.equal(await h.customConfirm('Proceed?'), true);
  assert.equal(await h.confirmDiskConflict('note.md'), 'cancel');
  assert.equal(h.keyListenerCount(), 0);
  assert.equal(h.getState().hasRelease, false);
});

test('IME composition guard blocks keys across customConfirm, confirmSaveDialog, and confirmDiskConflict', async () => {
  const h = createHarness();

  // customConfirm (previously lacked IME guard)
  const p1 = h.customConfirm('Confirm?');
  await h.flushMicrotasks();
  h.pressKey({ key: 'Enter', isComposing: true });
  h.pressKey({ key: 'Enter', keyCode: 229 });
  h.pressKey({ key: 'Escape', isComposing: true });
  h.pressKey({ key: 'Escape', keyCode: 229 });
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false, 'IME events must not close customConfirm');
  h.pressKey({ key: 'Escape' });
  assert.equal(await p1, false);

  // confirmSaveDialog
  const p2 = h.confirmSaveDialog('note.md');
  await h.flushMicrotasks();
  h.advanceTime(h.CONFIRM_KEY_GRACE_MS + 50);
  h.pressKey({ key: 'Enter', isComposing: true });
  h.pressKey({ key: 'Enter', keyCode: 229 });
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false, 'IME events must not close confirmSaveDialog');
  h.el('confirm-modal-dontsave').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p2, 'dontsave');

  // confirmDiskConflict
  const p3 = h.confirmDiskConflict('note.md');
  await h.flushMicrotasks();
  h.flushTimers();
  h.pressKey({ key: 'Enter', isComposing: true });
  h.pressKey({ key: 'Escape', keyCode: 229 });
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false, 'IME events must not close confirmDiskConflict');
  h.pressKey({ key: 'Enter' });
  assert.equal(await p3, 'saveas');
});

test('whiteSpace is cleaned up after multiline customConfirm before subsequent dialog opens', async () => {
  const h = createHarness();

  const p1 = h.customConfirm('Line 1\nLine 2', { multiline: true, okLabel: 'Proceed' });
  await h.flushMicrotasks();
  assert.equal(h.el('confirm-modal-message').style.whiteSpace, 'pre-line');
  assert.equal(h.el('confirm-modal-ok').textContent, 'Proceed');
  h.el('confirm-modal-cancel').click();
  assert.equal(await p1, false);
  assert.equal(h.el('confirm-modal-message').style.whiteSpace, '', 'whiteSpace must reset on close');

  const p2 = h.confirmSaveDialog('next.md');
  await h.flushMicrotasks();
  assert.equal(h.el('confirm-modal-message').style.whiteSpace, '', 'subsequent confirmSaveDialog sees clean whiteSpace');
  h.el('confirm-modal-close').click();
  assert.equal(await p2, 'cancel');
});

test('confirmDiskConflict toggles confirm-stacked and btn-secondary and restores on close', async () => {
  const h = createHarness();

  const p1 = h.confirmDiskConflict('conflict.md');
  await h.flushMicrotasks();
  const modal = h.el('confirm-modal');
  const okBtn = h.el('confirm-modal-ok');
  assert.equal(modal.classList.contains('confirm-stacked'), true);
  assert.equal(okBtn.classList.contains('btn-secondary'), true);
  assert.equal(okBtn.classList.contains('btn-primary'), false);
  assert.equal(h.el('confirm-modal-message').style.whiteSpace, 'pre-line');

  h.flushTimers();
  assert.equal(h.doc.activeElement, h.el('confirm-modal-save'));

  h.el('confirm-modal-dontsave').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p1, 'reload');

  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(modal.classList.contains('confirm-stacked'), false);
  assert.equal(okBtn.classList.contains('btn-primary'), true);
  assert.equal(okBtn.classList.contains('btn-secondary'), false);
  assert.equal(h.el('confirm-modal-message').style.whiteSpace, '');
  for (const id of ['confirm-modal-save', 'confirm-modal-dontsave', 'confirm-modal-ok', 'confirm-modal-cancel', 'confirm-modal-close']) {
    assert.equal(h.el(id).onclick, null, `${id}.onclick cleared`);
  }
});

test('confirmSaveDialog ignores bare d/n/s keys and enforces grace period for Enter while Escape works immediately', async () => {
  const h = createHarness();

  const p1 = h.confirmSaveDialog('grace.md');
  await h.flushMicrotasks();
  // Inside grace window: Enter is swallowed without resolving
  const evEnter = h.pressKey({ key: 'Enter' });
  assert.equal(evEnter.defaultPrevented, true);
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false);
  // Escape works immediately
  h.pressKey({ key: 'Escape' });
  assert.equal(await p1, 'cancel');

  // After grace window: bare letter keys d/D/n/N/s/S and modified Enter are ignored
  const p2 = h.confirmSaveDialog('grace2.md');
  await h.flushMicrotasks();
  h.advanceTime(h.CONFIRM_KEY_GRACE_MS + 1);
  for (const key of ['d', 'D', 'n', 'N', 's', 'S']) {
    const ev = h.pressKey({ key });
    assert.equal(ev.defaultPrevented, false, `bare ${key} must not be hijacked`);
    assert.equal(h.el('confirm-modal').classList.contains('hidden'), false, `bare ${key} must not resolve confirmSaveDialog`);
  }
  h.pressKey({ key: 'Enter', ctrlKey: true });
  h.pressKey({ key: 'Enter', altKey: true });
  h.pressKey({ key: 'Enter', metaKey: true });
  h.pressKey({ key: 'Enter', repeat: true });
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false);

  h.el('confirm-modal-save').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p2, 'save');
});

test('customConfirm respects focused Cancel/Close on Enter and ignores modified or repeated Enter', async () => {
  const h = createHarness();

  // Enter while Cancel is focused resolves false
  const p1 = h.customConfirm('Delete item?');
  await h.flushMicrotasks();
  h.flushTimers();
  assert.equal(h.doc.activeElement, h.el('confirm-modal-ok'));

  // Modified and repeated Enter are ignored
  h.pressKey({ key: 'Enter', ctrlKey: true });
  h.pressKey({ key: 'Enter', altKey: true });
  h.pressKey({ key: 'Enter', metaKey: true });
  h.pressKey({ key: 'Enter', repeat: true });
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false);

  h.el('confirm-modal-cancel').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p1, false);

  // Enter while Close button is focused resolves false
  const p2 = h.customConfirm('Delete item 2?');
  await h.flushMicrotasks();
  h.el('confirm-modal-close').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p2, false);

  // Enter while OK is focused resolves true
  const p3 = h.customConfirm('Delete item 3?');
  await h.flushMicrotasks();
  h.el('confirm-modal-ok').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p3, true);

  // Enter when focus sits outside buttons resolves true (default action)
  const p4 = h.customConfirm('Delete item 4?');
  await h.flushMicrotasks();
  h.doc.activeElement = null;
  h.pressKey({ key: 'Enter' });
  assert.equal(await p4, true);
});

test('confirmDiskConflict aligns footer DOM button order with stacked visual order and restores on close', async () => {
  const h = createHarness();
  const footerOrder = () => h.el('confirm-modal-footer').children.map((c) => c.id);

  // Close via Escape
  const p1 = h.confirmDiskConflict('conflict-esc.md');
  await h.flushMicrotasks();
  assert.deepEqual(footerOrder(), [
    'confirm-modal-save',
    'confirm-modal-dontsave',
    'confirm-modal-ok',
    'confirm-modal-cancel',
  ]);
  h.pressKey({ key: 'Escape' });
  assert.equal(await p1, 'cancel');
  assert.deepEqual(footerOrder(), [
    'confirm-modal-cancel',
    'confirm-modal-dontsave',
    'confirm-modal-save',
    'confirm-modal-ok',
  ]);

  // Close via confirmModalRelease
  const p2 = h.confirmDiskConflict('conflict-release.md');
  await h.flushMicrotasks();
  assert.deepEqual(footerOrder(), [
    'confirm-modal-save',
    'confirm-modal-dontsave',
    'confirm-modal-ok',
    'confirm-modal-cancel',
  ]);
  h.triggerRelease();
  assert.equal(await p2, 'cancel');
  assert.deepEqual(footerOrder(), [
    'confirm-modal-cancel',
    'confirm-modal-dontsave',
    'confirm-modal-save',
    'confirm-modal-ok',
  ]);

  // Safe no-op when buttons have no .modal-footer parent in minimal stubs
  const stub = createHarness({ includeFooter: false });
  const p3 = stub.confirmDiskConflict('conflict-stub.md');
  await stub.flushMicrotasks();
  stub.pressKey({ key: 'Escape' });
  assert.equal(await p3, 'cancel');
});

test('customConfirm safeDefault focuses cancel and guards Enter', async () => {
  const h = createHarness();

  const p1 = h.customConfirm('Dangerous?', { safeDefault: true });
  await h.flushMicrotasks();
  h.flushTimers();
  assert.equal(h.doc.activeElement, h.el('confirm-modal-cancel'));

  // Ctrl+Enter / repeat ignored in safeDefault
  h.pressKey({ key: 'Enter', ctrlKey: true });
  h.pressKey({ key: 'Enter', repeat: true });
  assert.equal(h.el('confirm-modal').classList.contains('hidden'), false);

  // Plain Enter while Cancel is focused resolves false
  h.pressKey({ key: 'Enter' });
  assert.equal(await p1, false);

  // Plain Enter while OK is focused resolves true
  const p2 = h.customConfirm('Dangerous 2?', { safeDefault: true });
  await h.flushMicrotasks();
  h.el('confirm-modal-ok').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p2, true);
});

test('hidden modal behind owner back is released cleanly by confirmModalTaken and settled prevents double release', async () => {
  const h = createHarness();

  const p1 = h.confirmSaveDialog('orphan.md');
  await h.flushMicrotasks();
  // Simulate external code hiding the modal directly
  h.el('confirm-modal').classList.add('hidden');
  assert.equal(h.confirmModalTaken(), false, 'confirmModalTaken releases orphaned owner');
  assert.equal(await p1, 'cancel');
  assert.equal(h.keyListenerCount(), 0);
  // Triggering release again is a safe no-op
  h.triggerRelease();
  assert.equal(h.getState().hasRelease, false);
});

test('confirmSaveFailure sets up Save as / Retry / Cancel, focuses Save as, and returns busy when modal is taken', async () => {
  const h = createHarness();

  const p1 = h.confirmSaveFailure({ title: 'notes.md', saveError: '[permission_denied] read-only' });
  await h.flushMicrotasks();
  const modal = h.el('confirm-modal');
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(modal.classList.contains('confirm-save-failure'), true);
  assert.equal(h.el('confirm-modal-message').textContent, 'saveFailureMessagePermission:{"title":"notes.md"}');
  assert.equal(h.el('confirm-modal-save').textContent, 'saveFailureSaveAs');
  assert.equal(h.el('confirm-modal-dontsave').textContent, 'saveFailureRetry');
  assert.equal(h.el('confirm-modal-cancel').textContent, 'btnCancel');
  assert.equal(h.el('confirm-modal-ok').classList.contains('hidden'), true);

  // Re-entrancy returns 'busy' so callers can fall back to an important toast
  assert.equal(await h.confirmSaveFailure({ title: 'other.md', saveError: '[io] err' }), 'busy');

  h.flushTimers();
  assert.equal(h.doc.activeElement, h.el('confirm-modal-save'));

  // Enter while Retry is focused resolves 'retry'
  h.el('confirm-modal-dontsave').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p1, 'retry');
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(modal.classList.contains('confirm-save-failure'), false);

  // Clicking Save as resolves 'saveas'
  const p2 = h.confirmSaveFailure({ title: 'locked.md', saveError: '[locked] in use' });
  await h.flushMicrotasks();
  assert.equal(h.el('confirm-modal-message').textContent, 'saveFailureMessageLocked:{"title":"locked.md"}');
  h.el('confirm-modal-save').click();
  assert.equal(await p2, 'saveas');

  // Escape resolves 'cancel'
  const p3 = h.confirmSaveFailure({ title: 'full.md', saveError: '[disk_full] no space' });
  await h.flushMicrotasks();
  assert.equal(h.el('confirm-modal-message').textContent, 'saveFailureMessageDiskFull:{"title":"full.md"}');
  h.pressKey({ key: 'Escape' });
  assert.equal(await p3, 'cancel');
});

test('confirmSaveFailure offers Save as UTF-8 / Save as / Cancel for encoding_lossy errors', async () => {
  const h = createHarness();

  const p1 = h.confirmSaveFailure({
    title: 'legacy.md',
    encoding: 'Shift_JIS',
    saveError: '[encoding_lossy] saveFileChecked write failed: encoding error',
  });
  await h.flushMicrotasks();
  const modal = h.el('confirm-modal');
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(modal.classList.contains('confirm-save-failure'), true);
  assert.equal(
    h.el('confirm-modal-message').textContent,
    'saveFailureMessageEncodingLossy:{"title":"legacy.md","encoding":"Shift_JIS"}'
  );
  assert.equal(h.el('confirm-modal-save').textContent, 'saveFailureSaveUtf8');
  assert.equal(h.el('confirm-modal-dontsave').textContent, 'saveFailureSaveAs');
  assert.equal(h.el('confirm-modal-cancel').textContent, 'btnCancel');
  assert.equal(h.el('confirm-modal-ok').classList.contains('hidden'), true);

  h.flushTimers();
  assert.equal(h.doc.activeElement, h.el('confirm-modal-save'));

  // Enter on primary button resolves 'save_utf8'
  h.pressKey({ key: 'Enter' });
  assert.equal(await p1, 'save_utf8');
  assert.equal(modal.classList.contains('hidden'), true);

  // Clicking secondary button resolves 'saveas'
  const p2 = h.confirmSaveFailure({
    title: 'legacy.md',
    encoding: 'EUC-JP',
    saveError: '[encoding_lossy] saveFile failed: encoding error',
  });
  await h.flushMicrotasks();
  h.el('confirm-modal-dontsave').click();
  assert.equal(await p2, 'saveas');

  // Escape resolves 'cancel'
  const p3 = h.confirmSaveFailure({
    title: 'legacy.md',
    encoding: 'Shift_JIS',
    saveError: '[encoding_lossy] saveFile failed: encoding error',
  });
  await h.flushMicrotasks();
  h.pressKey({ key: 'Escape' });
  assert.equal(await p3, 'cancel');
});

test('confirmSaveFailure enforces DOM button order matching visual order and restores default order on cleanup', async () => {
  const h = createHarness();
  const footerOrder = () => h.el('confirm-modal-footer').children.map((c) => c.id);

  // Hydrate first via a quick confirm, then scramble footer order to simulate prior reordering.
  const p0 = h.confirmSaveFailure({ title: 'a.md', saveError: 'EACCES' });
  await h.flushMicrotasks();
  h.el('confirm-modal-cancel').click();
  await p0;

  const footer = h.el('confirm-modal-footer');
  footer.appendChild(h.el('confirm-modal-save'));
  footer.appendChild(h.el('confirm-modal-cancel'));
  footer.appendChild(h.el('confirm-modal-ok'));
  footer.appendChild(h.el('confirm-modal-dontsave'));
  assert.deepEqual(footerOrder(), [
    'confirm-modal-save',
    'confirm-modal-cancel',
    'confirm-modal-ok',
    'confirm-modal-dontsave',
  ]);

  const p1 = h.confirmSaveFailure({
    title: 'report.md',
    saveError: 'EACCES: permission denied',
  });
  await h.flushMicrotasks();
  assert.deepEqual(footerOrder(), [
    'confirm-modal-cancel',
    'confirm-modal-dontsave',
    'confirm-modal-save',
    'confirm-modal-ok',
  ]);

  h.el('confirm-modal-cancel').click();
  assert.equal(await p1, 'cancel');
  assert.deepEqual(footerOrder(), [
    'confirm-modal-cancel',
    'confirm-modal-dontsave',
    'confirm-modal-save',
    'confirm-modal-ok',
  ]);
});

test('confirmDiskConflict renders compact diff summary and cleans it up on close', async () => {
  const h = createHarness();
  const diff = {
    addedLines: 4,
    removedLines: 2,
    charDelta: 118,
    previewLines: [
      { type: 'remove', text: 'old line' },
      { type: 'add', text: 'new line 1' },
      { type: 'add', text: 'new line 2' },
    ],
  };

  const p1 = h.confirmDiskConflict('release.md', diff);
  await h.flushMicrotasks();
  const diffEl = h.el('confirm-modal-diff');
  assert.equal(diffEl.classList.contains('hidden'), false);
  assert.equal(diffEl.children.length, 2, 'header + preview list');
  assert.equal(diffEl.children[0].children[0].textContent, 'diskConflictDiffTitle');
  assert.equal(diffEl.children[0].children[1].textContent, 'diskConflictDiffStats:{"added":4,"removed":2,"chars":"+118"}');
  assert.equal(diffEl.children[1].children.length, 3);
  assert.equal(diffEl.children[1].children[0].textContent, '- old line');
  assert.equal(diffEl.children[1].children[1].textContent, '+ new line 1');

  h.el('confirm-modal-cancel').click();
  assert.equal(await p1, 'cancel');
  assert.equal(diffEl.classList.contains('hidden'), true);
  assert.equal(diffEl.textContent, '');
});

test('confirmDiskConflict in close context renders Discard and close, keeps Save as focused, and resolves discard', async () => {
  const h = createHarness();
  const footerOrder = () => h.el('confirm-modal-footer').children.map((c) => c.id);

  // Clicking Discard and close resolves 'discard'
  const p1 = h.confirmDiskConflict('conflict.md', null, { closing: true });
  await h.flushMicrotasks();
  assert.equal(h.el('confirm-modal-message').textContent, 'diskConflictCloseMessage:{"title":"conflict.md"}');
  assert.equal(h.el('confirm-modal-save').textContent, 'diskConflictSaveAs');
  assert.equal(h.el('confirm-modal-dontsave').textContent, 'diskConflictDiscardClose');
  assert.equal(h.el('confirm-modal-ok').textContent, 'diskConflictOverwrite');
  assert.equal(h.el('confirm-modal-cancel').textContent, 'btnCancel');
  assert.deepEqual(footerOrder(), [
    'confirm-modal-save',
    'confirm-modal-dontsave',
    'confirm-modal-ok',
    'confirm-modal-cancel',
  ]);

  h.flushTimers();
  assert.equal(h.doc.activeElement, h.el('confirm-modal-save'), 'Save as must stay initial focus');

  h.el('confirm-modal-dontsave').click();
  assert.equal(await p1, 'discard');
  assert.deepEqual(footerOrder(), [
    'confirm-modal-cancel',
    'confirm-modal-dontsave',
    'confirm-modal-save',
    'confirm-modal-ok',
  ]);

  // Keyboard Enter while Discard and close is focused resolves 'discard'
  const p2 = h.confirmDiskConflict('conflict.md', null, { closing: true });
  await h.flushMicrotasks();
  h.flushTimers();
  h.el('confirm-modal-dontsave').focus();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p2, 'discard');

  // Default Enter while Save as is focused resolves 'saveas' (never destroys edits)
  const p3 = h.confirmDiskConflict('conflict.md', null, { closing: true });
  await h.flushMicrotasks();
  h.flushTimers();
  h.pressKey({ key: 'Enter' });
  assert.equal(await p3, 'saveas');

  // Explicit save context (closing: false) preserves Load the file and 'reload'
  const p4 = h.confirmDiskConflict('conflict.md', null, { closing: false });
  await h.flushMicrotasks();
  assert.equal(h.el('confirm-modal-message').textContent, 'diskConflictMessage:{"title":"conflict.md"}');
  assert.equal(h.el('confirm-modal-dontsave').textContent, 'diskConflictReload');
  h.el('confirm-modal-dontsave').click();
  assert.equal(await p4, 'reload');
});

queue.then(() => {
  console.log(`PASS: confirm_modal_test (${passed} tests)`);
}).catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
