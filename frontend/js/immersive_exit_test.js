// Unit tests for immersive_exit.js: top-center pointer zone, overlay/modal suppression,
// top-chrome pin/focus suppression, immediate retraction via MutationObserver/focusin/sync,
// and keyboard focus/exit behavior.
const assert = require('node:assert/strict');
const { createMockNode } = require('../../tests/helpers/mock_dom.js');
const ImmersiveExit = require('./immersive_exit.js');

console.log('=== immersive_exit.js ===');

function createHarness(opts = {}) {
  const winListeners = Object.create(null);
  const docListeners = Object.create(null);
  const observers = [];
  const timers = [];
  let nextTimerId = 1;

  const doc = {
    activeElement: null,
    createElement(tag) {
      return createMockNode(tag, doc);
    },
    addEventListener(type, fn) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
    },
    fire(type, event = {}) {
      (docListeners[type] || []).slice().forEach((fn) => fn(event));
    },
    getElementById(id) {
      return byId[id] || null;
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    },
    querySelector(sel) {
      const list = doc.querySelectorAll(sel);
      return list.length ? list[0] : null;
    },
  };

  const body = createMockNode('body', doc);
  const app = createMockNode('div', doc, { id: 'app' });
  const workspace = createMockNode('div', doc, { id: 'workspace' });
  const header = createMockNode('header', doc, { id: 'header' });
  const headerBtn = createMockNode('button', doc, { id: 'btn-open-folder' });
  header.appendChild(headerBtn);
  const topTabs = createMockNode('div', doc, { id: 'tab-index-left' });
  const tabBtn = createMockNode('button', doc, { className: 'tab-select' });
  topTabs.appendChild(tabBtn);
  app.appendChild(header);
  app.appendChild(topTabs);
  app.appendChild(workspace);
  body.appendChild(app);
  doc.body = body;

  const byId = {
    app,
    workspace,
    header,
    'tab-index-left': topTabs,
    'btn-open-folder': headerBtn,
  };

  const win = {
    innerWidth: opts.width || 1280,
    innerHeight: opts.height || 720,
    addEventListener(type, fn) {
      (winListeners[type] = winListeners[type] || []).push(fn);
    },
    fire(type, event = {}) {
      (winListeners[type] || []).slice().forEach((fn) => fn(event));
    },
    getComputedStyle(el) {
      return (el && el._computedStyle) || { display: 'block', visibility: 'visible' };
    },
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      observers.push(this);
    }
    observe(target, config) {
      this.observed.push({ target, config });
    }
    disconnect() {
      this.observed = [];
    }
  }

  function notifyObservers(target, type = 'attributes', attrName = null) {
    for (const obs of observers) {
      const matched = obs.observed.some((entry) => {
        if (entry.target !== target) return false;
        if (type === 'childList') return !!entry.config.childList;
        if (type === 'attributes') {
          if (!entry.config.attributes) return false;
          if (entry.config.attributeFilter && attrName) {
            return entry.config.attributeFilter.includes(attrName);
          }
          return true;
        }
        return false;
      });
      if (matched) {
        obs.cb([{ type, target, attributeName: attrName }]);
      }
    }
  }

  function fakeSetTimeout(fn, ms) {
    const id = nextTimerId++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  }

  function fakeClearTimeout(id) {
    const entry = timers.find((t) => t.id === id);
    if (entry) entry.cleared = true;
  }

  function flushTimers() {
    const pending = timers.splice(0, timers.length);
    for (const t of pending) {
      if (!t.cleared) t.fn();
    }
  }

  let exits = 0;
  const ctrl = ImmersiveExit.create({
    document: doc,
    window: win,
    label: 'Leave Zen mode / full screen',
    isImmersive: () => body.classList.contains('zen-mode') || body.classList.contains('is-fullscreen'),
    isSuppressed: opts.isSuppressed,
    onExit: () => { exits++; },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    MutationObserver: FakeMutationObserver,
  });

  const btn = ctrl.ensure();

  return {
    doc,
    win,
    body,
    app,
    workspace,
    header,
    headerBtn,
    topTabs,
    tabBtn,
    btn,
    ctrl,
    byId,
    observers,
    notifyObservers,
    flushTimers,
    exits: () => exits,
  };
}

// 1. Baseline pointer hover in Zen mode lowers button, leaving retracts after AWAY_DELAY_MS.
{
  const h = createHarness();
  assert.equal(h.btn.classList.contains('is-available'), false);
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');
  assert.equal(h.btn.classList.contains('is-available'), true);
  assert.equal(h.ctrl.isShown(), false);

  h.win.fire('pointermove', { clientX: 640, clientY: 16 });
  assert.equal(h.ctrl.isShown(), true);
  assert.equal(h.btn.classList.contains('is-down'), true);

  h.win.fire('pointermove', { clientX: 640, clientY: 300 });
  assert.equal(h.ctrl.isShown(), true, 'stays down until AWAY_DELAY_MS expires');
  h.flushTimers();
  assert.equal(h.ctrl.isShown(), false);
  assert.equal(h.btn.classList.contains('is-down'), false);
}

// 2. Open .modal-backdrop:not(.hidden) suppresses hover drop and retracts immediately on open.
{
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  // Lower button first
  h.win.fire('pointermove', { clientX: 640, clientY: 12 });
  assert.equal(h.ctrl.isShown(), true);

  // Lazily hydrate #settings-modal (initially hidden) into #app
  const settingsModal = createMockNode('div', h.doc, { id: 'settings-modal', className: 'modal-backdrop hidden' });
  h.app.appendChild(settingsModal);
  h.byId['settings-modal'] = settingsModal;
  h.notifyObservers(h.app, 'childList');
  assert.equal(h.ctrl.isShown(), true, 'hidden modal backdrop does not suppress');

  // Open #settings-modal by removing .hidden -> immediate retraction
  settingsModal.classList.remove('hidden');
  h.notifyObservers(settingsModal, 'attributes', 'class');
  assert.equal(h.ctrl.isShown(), false, 'opening settings modal retracts .immersive-exit immediately');
  assert.equal(h.btn.classList.contains('is-down'), false);

  // Pointer hover near top-center stays suppressed while modal is open
  h.win.fire('pointermove', { clientX: 640, clientY: 8 });
  assert.equal(h.ctrl.isShown(), false, 'hover remains suppressed while modal is open');

  // Closing modal restores pointer hover
  settingsModal.classList.add('hidden');
  h.notifyObservers(settingsModal, 'attributes', 'class');
  h.win.fire('pointermove', { clientX: 640, clientY: 8 });
  assert.equal(h.ctrl.isShown(), true, 'hover works again after modal closes');
}

// 3. Quick Pick modal: closed .modal-backdrop.hidden containing .quick-pick-modal does NOT suppress,
//    while opening it or a standalone visible .quick-pick-modal DOES suppress.
{
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  const qpBackdrop = createMockNode('div', h.doc, { id: 'quick-pick-modal', className: 'modal-backdrop hidden' });
  const qpInner = createMockNode('div', h.doc, { className: 'quick-pick-modal' });
  qpBackdrop.appendChild(qpInner);
  h.app.appendChild(qpBackdrop);
  h.notifyObservers(h.app, 'childList');

  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true, 'hidden quick-pick backdrop must not cause false-positive suppression');

  qpBackdrop.classList.remove('hidden');
  h.notifyObservers(qpBackdrop, 'attributes', 'class');
  assert.equal(h.ctrl.isShown(), false, 'opening quick-pick modal retracts immediately');

  qpBackdrop.classList.add('hidden');
  h.notifyObservers(qpBackdrop, 'attributes', 'class');
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true);

  // Standalone visible .quick-pick-modal suppresses as well
  const standaloneQp = createMockNode('div', h.doc, { className: 'quick-pick-modal' });
  h.body.appendChild(standaloneQp);
  h.notifyObservers(h.body, 'childList');
  assert.equal(h.ctrl.isShown(), false, 'standalone visible .quick-pick-modal retracts immediately');
}

// 4. Header pin (#header[data-pin]) suppresses hover and retracts immediately on pin.
{
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  h.win.fire('pointermove', { clientX: 640, clientY: 2 });
  assert.equal(h.ctrl.isShown(), true);

  // Header pins open via chrome_overlay.js
  h.header.setAttribute('data-pin', '');
  h.notifyObservers(h.header, 'attributes', 'data-pin');
  assert.equal(h.ctrl.isShown(), false, 'pinning #header retracts .immersive-exit immediately');
  assert.equal(h.btn.classList.contains('is-down'), false);

  h.win.fire('pointermove', { clientX: 640, clientY: 2 });
  assert.equal(h.ctrl.isShown(), false, 'hover stays suppressed while #header is pinned');

  // Unpin header -> hover works again
  h.header.removeAttribute('data-pin');
  h.notifyObservers(h.header, 'attributes', 'data-pin');
  h.win.fire('pointermove', { clientX: 640, clientY: 16 });
  assert.equal(h.ctrl.isShown(), true);
}

// 5. Top tabs pin/focus suppression only applies when body.tabs-top is active.
{
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  // Without tabs-top, #tab-index-left[data-pin] does not suppress
  h.topTabs.setAttribute('data-pin', '');
  h.notifyObservers(h.topTabs, 'attributes', 'data-pin');
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true, 'left-side tab strip pin does not suppress without body.tabs-top');

  // Enabling body.tabs-top retracts immediately
  h.body.classList.add('tabs-top');
  h.notifyObservers(h.body, 'attributes', 'class');
  assert.equal(h.ctrl.isShown(), false, 'body.tabs-top + #tab-index-left[data-pin] retracts immediately');

  // Removing data-pin allows hover; focusing inside #tab-index-left retracts via focusin
  h.topTabs.removeAttribute('data-pin');
  h.notifyObservers(h.topTabs, 'attributes', 'data-pin');
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true);

  h.doc.activeElement = h.tabBtn;
  h.doc.fire('focusin', { target: h.tabBtn });
  assert.equal(h.ctrl.isShown(), false, 'focus inside body.tabs-top #tab-index-left retracts immediately');
}

// 6. Keyboard focus inside #header retracts immediately; Tab focus on .immersive-exit works when unsuppressed.
{
  const h = createHarness();
  h.body.classList.add('is-fullscreen');
  h.notifyObservers(h.body, 'attributes', 'class');

  // Tab to .immersive-exit with no modal/pin active
  h.doc.activeElement = h.btn;
  h.btn.dispatchEvent({ type: 'focus' });
  assert.equal(h.ctrl.isShown(), true, 'focusing .immersive-exit reveals it in fullscreen');
  assert.equal(h.btn.classList.contains('is-down'), true);

  // Moving focus into #header retracts immediately
  h.doc.activeElement = h.headerBtn;
  h.doc.fire('focusin', { target: h.headerBtn });
  assert.equal(h.ctrl.isShown(), false, 'focusin inside #header retracts immediately');

  // Clear header focus, refocus .immersive-exit, and click to exit
  h.doc.activeElement = h.btn;
  h.btn.dispatchEvent({ type: 'focus' });
  assert.equal(h.ctrl.isShown(), true);
  h.btn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(h.exits(), 1);
  assert.equal(h.ctrl.isShown(), false);
}

// 7. Custom isSuppressed callback + sync() retracts immediately.
{
  let blocked = false;
  const h = createHarness({ isSuppressed: () => blocked });
  h.body.classList.add('zen-mode');
  h.ctrl.sync();
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true);

  blocked = true;
  h.ctrl.sync();
  assert.equal(h.ctrl.isShown(), false, 'sync() retracts immediately when custom isSuppressed turns true');
  assert.equal(h.btn.classList.contains('is-available'), true, 'is-available stays true in Zen mode');
}

// 8. Top floating bars lazily hydrated into #workspace retract immediately on open and suppress hover.
for (const barId of ['voice-inline-banner', 'voice-recovery-bar', 'inline-prompt-bar', 'cli-filter-bar']) {
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  // Lower button first
  h.win.fire('pointermove', { clientX: 640, clientY: 12 });
  assert.equal(h.ctrl.isShown(), true, `${barId}: button lowers before bar hydrates`);

  // Lazily hydrate bar (initially hidden) into #workspace
  const bar = createMockNode('div', h.doc, { id: barId, className: 'hidden' });
  h.workspace.appendChild(bar);
  h.byId[barId] = bar;
  h.notifyObservers(h.workspace, 'childList');
  assert.equal(h.ctrl.isShown(), true, `${barId}: hidden bar does not suppress`);

  // Opening bar retracts .immersive-exit immediately via class mutation observer
  bar.classList.remove('hidden');
  h.notifyObservers(bar, 'attributes', 'class');
  assert.equal(h.ctrl.isShown(), false, `${barId}: opening bar retracts .immersive-exit immediately`);
  assert.equal(h.btn.classList.contains('is-down'), false);

  // Pointer hover stays suppressed while bar is visible
  h.win.fire('pointermove', { clientX: 640, clientY: 8 });
  assert.equal(h.ctrl.isShown(), false, `${barId}: hover remains suppressed while bar is open`);

  // Closing bar restores pointer hover
  bar.classList.add('hidden');
  h.notifyObservers(bar, 'attributes', 'class');
  h.win.fire('pointermove', { clientX: 640, clientY: 8 });
  assert.equal(h.ctrl.isShown(), true, `${barId}: hover works again after bar closes`);
}

// 9. Lazily hydrating an already-visible bar into #workspace retracts immediately on childList.
{
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  h.win.fire('pointermove', { clientX: 640, clientY: 12 });
  assert.equal(h.ctrl.isShown(), true);

  const banner = createMockNode('div', h.doc, { id: 'voice-inline-banner', className: 'voice-inline-banner' });
  h.workspace.appendChild(banner);
  h.byId['voice-inline-banner'] = banner;
  h.notifyObservers(h.workspace, 'childList');
  assert.equal(h.ctrl.isShown(), false, 'visible bar hydrated into #workspace retracts immediately');
}

// 10. Bottom-docked #inline-prompt-bar and #cli-filter-bar do NOT suppress; undocking to top retracts immediately.
for (const barId of ['inline-prompt-bar', 'cli-filter-bar']) {
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  const bar = createMockNode('div', h.doc, { id: barId, className: 'inline-prompt-bar panel-dock-bottom' });
  h.workspace.appendChild(bar);
  h.byId[barId] = bar;
  h.notifyObservers(h.workspace, 'childList');

  // Bottom-docked bar does not suppress hover
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true, `${barId}: bottom-docked bar does not suppress`);

  // Switching to top dock retracts immediately via class mutation observer
  bar.classList.remove('panel-dock-bottom');
  h.notifyObservers(bar, 'attributes', 'class');
  assert.equal(h.ctrl.isShown(), false, `${barId}: removing .panel-dock-bottom retracts immediately`);

  // Switching back to bottom dock restores hover
  bar.classList.add('panel-dock-bottom');
  h.notifyObservers(bar, 'attributes', 'class');
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true, `${barId}: restoring .panel-dock-bottom allows hover again`);
}

// 11. Hidden bars (display: none or visibility: hidden) do NOT suppress.
for (const barId of ['voice-inline-banner', 'voice-recovery-bar', 'inline-prompt-bar', 'cli-filter-bar']) {
  const h = createHarness();
  h.body.classList.add('zen-mode');
  h.notifyObservers(h.body, 'attributes', 'class');

  const bar = createMockNode('div', h.doc, { id: barId });
  bar._computedStyle = { display: 'none', visibility: 'visible' };
  h.workspace.appendChild(bar);
  h.byId[barId] = bar;
  h.notifyObservers(h.workspace, 'childList');

  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true, `${barId}: display:none bar does not suppress`);

  bar._computedStyle = { display: 'block', visibility: 'hidden' };
  h.ctrl.sync();
  h.win.fire('pointermove', { clientX: 640, clientY: 10 });
  assert.equal(h.ctrl.isShown(), true, `${barId}: visibility:hidden bar does not suppress`);
}

// 12. Missing #workspace or #workspace === body/app does not throw or double-observe.
{
  const observedTargets = [];
  class RecordingObserver {
    observe(target, config) { observedTargets.push({ target, config }); }
    disconnect() {}
  }
  const body = createMockNode('body', null);
  const app = createMockNode('div', null, { id: 'app' });
  body.appendChild(app);
  const minimalDoc = {
    body,
    activeElement: null,
    createElement: (tag) => createMockNode(tag, null),
    addEventListener() {},
    getElementById: (id) => (id === 'app' || id === 'workspace' ? app : null),
  };
  const minimalWin = { innerWidth: 1280, innerHeight: 720, addEventListener() {} };
  ImmersiveExit.create({
    document: minimalDoc,
    window: minimalWin,
    label: 'Leave',
    isImmersive: () => true,
    onExit: () => {},
    MutationObserver: RecordingObserver,
  });
  const appObservations = observedTargets.filter((o) => o.target === app);
  assert.equal(appObservations.length, 1, 'identical #workspace and #app should not be observed twice');
}

console.log('immersive_exit_test.js: all assertions passed');
