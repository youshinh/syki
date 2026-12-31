// Unit tests for non-interactive important toast protection, independent expiry timers,
// close-path synchronization (non-floating hide + btnStatClearMsg), and duplicate coalescing.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createToastDomFixture } = require('../../tests/helpers/mock_dom.js');
const { extractFunctionSource } = require('../../tests/helpers/source_extract.js');
const { loadI18n, createTranslator } = require('../../tests/helpers/vm_harness.js');

const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const deferredLlmSrc = fs.readFileSync(path.join(__dirname, 'deferred_llm_bars.js'), 'utf8');

const toastBlockStart = appSrc.indexOf('  const NARROW_CHROME_BREAKPOINT = 900;');
const toastBlockEnd = appSrc.indexOf('\n  window.showMessage = showMessage;', toastBlockStart);
assert.ok(toastBlockStart > 0 && toastBlockEnd > toastBlockStart, 'should locate showMessage block in app.js');
const toastBlockSrc = appSrc.slice(toastBlockStart, toastBlockEnd);

const clearMsgStart = appSrc.indexOf("    const btnStatClearMsg = document.getElementById('stat-ctx-clear-message');");
const clearMsgEnd = appSrc.indexOf("\n    const btnStatOpenTasks =", clearMsgStart);
assert.ok(clearMsgStart > 0 && clearMsgEnd > clearMsgStart, 'should locate btnStatClearMsg handler in app.js');
const clearMsgBlockSrc = appSrc.slice(clearMsgStart, clearMsgEnd);

function createToastHarness({ innerWidth = 1280, initialNow = 10000, zenMode = false } = {}) {
  let now = initialNow;
  const timers = [];
  const notifyCloseCalls = [];
  const recalculateCalls = [];
  const announcements = [];
  let hideAllContextMenusCalls = 0;
  let openModals = [];

  const fixture = createToastDomFixture({
    extraElements: { 'stat-ctx-clear-message': 'button' },
  });
  const { doc, body, documentElement, editorEl, statMessage, floatingToast } = fixture;
  if (zenMode) body.classList.add('zen-mode');
  const btnStatClearMsg = fixture.extras['stat-ctx-clear-message'];
  const createFixtureEl = (tagName, id) => {
    const el = doc.createElement(tagName);
    if (id) doc.registerElement(id, el);
    return el;
  };
  const getVisibleModals = () =>
    openModals.filter((m) => m && !(m.classList && m.classList.contains('hidden')));
  const origQuerySelector = doc.querySelector ? doc.querySelector.bind(doc) : () => null;
  const origQuerySelectorAll = doc.querySelectorAll ? doc.querySelectorAll.bind(doc) : () => [];
  doc.querySelector = (sel) => {
    if (sel === '.modal-backdrop:not(.hidden)') return getVisibleModals()[0] || null;
    return origQuerySelector(sel);
  };
  doc.querySelectorAll = (sel) => {
    if (sel && sel.includes('.modal-backdrop:not(.hidden)')) return getVisibleModals();
    return origQuerySelectorAll(sel);
  };

  const win = {
    innerWidth,
    innerHeight: 800,
    A11y: {
      announce(msg, politeness) { announcements.push({ msg, politeness }); }
    },
    ChromeOverlay: {
      bottomLayout: {
        notifyClose(id) { notifyCloseCalls.push(id); },
        recalculate() { recalculateCalls.push(true); },
      }
    }
  };

  const FakeDate = Object.assign(function FakeDate(...args) {
    return new Date(...args);
  }, {
    now: () => now,
  });

  const sandbox = {
    Date: FakeDate,
    document: doc,
    window: win,
    floatingToast,
    statMessage,
    getActiveEditor: () => editorEl,
    hideAllContextMenus: () => { hideAllContextMenusCalls++; },
    t: (k) => k,
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, scheduledAt: now, fireAt: now + ms, ran: false };
      timers.push(entry);
      return timers.length;
    },
  };

  vm.runInNewContext(
    toastBlockSrc + '\n' + clearMsgBlockSrc +
    '\nthis.showMessage = showMessage;\nthis.dismissFloatingToast = dismissFloatingToast;\nthis.isInteractiveToastOpen = isInteractiveToastOpen;\nthis.isImportantToastOpen = isImportantToastOpen;',
    sandbox
  );

  function advanceTo(targetNow) {
    now = targetNow;
    for (const entry of timers) {
      if (!entry.ran && entry.fireAt <= now) {
        entry.ran = true;
        entry.fn();
      }
    }
  }

  return {
    sandbox,
    doc,
    win,
    body,
    statMessage,
    floatingToast,
    btnStatClearMsg,
    timers,
    notifyCloseCalls,
    recalculateCalls,
    announcements,
    makeEl: createFixtureEl,
    setOpenModal: (m) => { openModals = m ? [m] : []; },
    getHideAllContextMenusCalls: () => hideAllContextMenusCalls,
    setNow: (v) => { now = v; },
    advanceBy: (ms) => advanceTo(now + ms),
    advanceTo,
  };
}

test('important non-interactive toast is protected from routine and quiet overwrites and expires on its own timer', () => {
  const h = createToastHarness();

  h.sandbox.showMessage('Save failed: disk full', 5000, { important: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
  assert.strictEqual(h.floatingToast.textContent, 'Save failed: disk full');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);
  assert.strictEqual(h.sandbox.isImportantToastOpen(), true);

  // Quiet status update arrives at +1000ms
  h.advanceBy(1000);
  h.sandbox.showMessage('Saved', 1500, { quiet: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'quiet message must not hide important toast');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
  assert.strictEqual(h.floatingToast.textContent, 'Save failed: disk full');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true, 'data-toast-active must stay set during quiet update');
  assert.strictEqual(h.notifyCloseCalls.length, 0);

  // Routine status update arrives at +1500ms (total 2500ms -> quiet timer expires at 2500ms, then routine runs)
  h.advanceBy(1500);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'quiet timer expiry must not hide important toast');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true, 'quiet timer expiry must keep data-toast-active while important toast is open');
  assert.strictEqual(h.notifyCloseCalls.length, 0);

  h.sandbox.showMessage('Copied to clipboard', 1000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'routine message must not hide important toast');
  assert.strictEqual(h.floatingToast.textContent, 'Save failed: disk full');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);

  // Routine timer expires at +1000ms (total 3500ms) -> important toast still open
  h.advanceBy(1000);
  assert.strictEqual(h.statMessage.textContent, '');
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'routine timer expiry must not hide important toast');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true, 'routine timer expiry must preserve data-toast-active');
  assert.strictEqual(h.notifyCloseCalls.length, 0);

  // Important toast's own 5000ms timer expires at +1500ms (total 5000ms)
  h.advanceBy(1500);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'important toast must auto-dismiss on its own timer');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), false);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false, 'important toast expiry must clear data-toast-active');
  assert.strictEqual(h.sandbox.isImportantToastOpen(), false);
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);
});

test('important toast expiring before a longer routine message clears floating toast and reveals routine status', () => {
  const h = createToastHarness();

  h.sandbox.showMessage('Sync error', 3000, { important: true });
  h.advanceBy(1000);
  h.sandbox.showMessage('Indexing workspace...', 6000);

  // At +2000ms (total 3000ms), important toast expires while routine message still has 4000ms left
  h.advanceBy(2000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
  assert.strictEqual(h.statMessage.textContent, 'Indexing workspace...');
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);

  // At +4000ms (total 7000ms), routine message expires cleanly
  h.advanceBy(4000);
  assert.strictEqual(h.statMessage.textContent, '');
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);
});

test('newer important toast and interactive toast cleanly replace an active important toast', () => {
  const h = createToastHarness();

  h.sandbox.showMessage('First error', 4000, { important: true });
  h.advanceBy(1000);
  h.sandbox.showMessage('Second error', 5000, { important: true });
  assert.strictEqual(h.floatingToast.textContent, 'Second error');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);

  // First error's stale timer at 4000ms must not dismiss Second error
  h.advanceBy(3000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.floatingToast.textContent, 'Second error');
  assert.strictEqual(h.notifyCloseCalls.length, 0);

  // Interactive toast replaces Second error
  let actionClicked = false;
  h.sandbox.showMessage('Tab closed', 9000, {
    action: { label: 'Undo', onClick: () => { actionClicked = true; } }
  });
  assert.strictEqual(h.sandbox.isImportantToastOpen(), false);
  assert.strictEqual(h.sandbox.isInteractiveToastOpen(), true);
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-interactive'), true);
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), false);

  // Second error's stale timer at 6000ms must not dismiss the interactive toast
  h.advanceBy(2500);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.sandbox.isInteractiveToastOpen(), true);

  h.floatingToast.querySelector('.floating-toast-action').click();
  assert.strictEqual(actionClicked, true);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
});

test('non-floating branch of showMessage notifies bottomLayout once when hiding a previously visible floating toast', () => {
  const h = createToastHarness({ innerWidth: 800 });

  // Narrow viewport: routine message floats
  h.sandbox.showMessage('Narrow notice', 5000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.notifyCloseCalls.length, 0);

  // Viewport widens to desktop: next routine message takes non-floating branch and hides #floating-toast
  h.win.innerWidth = 1280;
  h.sandbox.showMessage('Desktop notice', 2500);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);

  // Another routine desktop message while #floating-toast is already hidden must not fire notifyClose again
  h.sandbox.showMessage('Another desktop notice', 2500);
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);
});

test('btnStatClearMsg.onclick dismisses active important and interactive floating toasts and clears all statMessage state', () => {
  const h = createToastHarness();

  // Case 1: Active important toast
  h.sandbox.showMessage('Save failed', 5000, { important: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);

  h.btnStatClearMsg.onclick();
  assert.strictEqual(h.getHideAllContextMenusCalls(), 1);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.sandbox.isImportantToastOpen(), false);
  assert.strictEqual(h.statMessage.textContent, '');
  assert.strictEqual(h.statMessage.title, '');
  assert.strictEqual(h.statMessage.hasAttribute('data-quiet'), false);
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);

  // Case 2: Active interactive toast
  h.sandbox.showMessage('Undo delete?', 9000, {
    action: { label: 'Undo', onClick: () => {} }
  });
  assert.strictEqual(h.sandbox.isInteractiveToastOpen(), true);
  assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'off');

  h.btnStatClearMsg.onclick();
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.sandbox.isInteractiveToastOpen(), false);
  assert.strictEqual(h.statMessage.textContent, '');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
  assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'polite', 'clearing interactive toast must restore aria-live');
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast', 'floating-toast']);
});

test('duplicate non-interactive messages within 1500ms coalesce without rewriting DOM and extend expiry timer', () => {
  const h = createToastHarness();

  // 1. Important floating toast coalescing
  h.sandbox.showMessage('Network timeout', 4000, { important: true });
  const statWritesAfterFirst = h.statMessage.textSetCount;
  const toastWritesAfterFirst = h.floatingToast.textSetCount;

  h.advanceBy(800);
  h.sandbox.showMessage('Network timeout', 4000, { important: true });
  assert.strictEqual(h.statMessage.textSetCount, statWritesAfterFirst, 'coalesced message must not rewrite statMessage.textContent');
  assert.strictEqual(h.floatingToast.textSetCount, toastWritesAfterFirst, 'coalesced message must not rewrite floatingToast.textContent');

  // Original expiry (4000ms) must not clear the extended toast (extended to 4800ms)
  h.advanceBy(3200);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'original timer must not clear coalesced toast');
  assert.strictEqual(h.statMessage.textContent, 'Network timeout');

  // Extended expiry (4800ms) clears both
  h.advanceBy(800);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.statMessage.textContent, '');
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);

  // 2. Non-floating routine message coalescing
  h.sandbox.showMessage('Saved', 2000, { quiet: true });
  const quietWrites1 = h.statMessage.textSetCount;
  h.advanceBy(1000);
  h.sandbox.showMessage('Saved', 2000, { quiet: true });
  assert.strictEqual(h.statMessage.textSetCount, quietWrites1, 'coalesced quiet message must not rewrite statMessage.textContent');

  // At +1000ms (total 2000ms from first, 1000ms from second), still active
  h.advanceBy(1000);
  assert.strictEqual(h.statMessage.textContent, 'Saved');

  // At +1000ms (total 2000ms from second), cleared
  h.advanceBy(1000);
  assert.strictEqual(h.statMessage.textContent, '');

  // 3. Different priority flags or >= 1500ms gap are NOT coalesced
  h.sandbox.showMessage('Saved', 3000, { quiet: true });
  const quietWrites2 = h.statMessage.textSetCount;
  h.advanceBy(200);
  h.sandbox.showMessage('Saved', 3000); // quiet: false differs from quiet: true
  assert.strictEqual(h.statMessage.textSetCount, quietWrites2 + 1, 'different quiet flag must not coalesce');
  assert.strictEqual(h.statMessage.hasAttribute('data-quiet'), false);

  const routineWrites = h.statMessage.textSetCount;
  h.advanceBy(1500); // exactly 1500ms >= TOAST_COALESCE_MS
  h.sandbox.showMessage('Saved', 3000);
  assert.strictEqual(h.statMessage.textSetCount, routineWrites + 1, 'message at >= 1500ms must not coalesce');
});

test('interactive toasts are never coalesced so distinct callbacks and labels are preserved', () => {
  const h = createToastHarness();
  const calls = [];

  h.sandbox.showMessage('Item removed', 9000, {
    action: { label: 'Undo 1', onClick: () => calls.push('first') }
  });
  h.advanceBy(100);
  h.sandbox.showMessage('Item removed', 9000, {
    action: { label: 'Undo 2', onClick: () => calls.push('second') }
  });

  const btn = h.floatingToast.querySelector('.floating-toast-action');
  assert.strictEqual(btn.textContent, 'Undo 2', 'second interactive toast must replace first even within 1500ms');
  btn.click();
  assert.deepStrictEqual(calls, ['second'], 'second interactive toast callback must be invoked');
  assert.strictEqual(h.announcements.length, 2, 'interactive toasts must not be suppressed by coalescing');
});

test('non-quiet routine notice floats above open modal backdrop on desktop (1280px) and expires cleanly', () => {
  const h = createToastHarness({ innerWidth: 1280 });
  const modal = h.makeEl('div', 'settings-modal');
  modal.classList.add('modal-backdrop');
  h.setOpenModal(modal);

  h.sandbox.showMessage('Shortcut is reserved by the app', 4000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'non-quiet modal notice must float on desktop');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), false, 'routine modal notice must not gain important class');
  assert.strictEqual(h.floatingToast.textContent, 'Shortcut is reserved by the app');
  assert.strictEqual(h.statMessage.textContent, 'Shortcut is reserved by the app', 'screen reader status text must still be updated');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true, 'data-toast-active must be set while floating above modal');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);
  assert.strictEqual(h.recalculateCalls.length, 1);
  assert.strictEqual(h.notifyCloseCalls.length, 0);

  // Expiry restores hidden state and notifies ChromeOverlay.bottomLayout
  h.advanceBy(4000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.statMessage.textContent, '');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);
});

test('non-quiet routine notice floats above open modal backdrop in Zen mode without setting data-important', () => {
  const h = createToastHarness({ innerWidth: 1280, zenMode: true });
  const modal = h.makeEl('div', 'settings-modal');
  modal.classList.add('modal-backdrop');
  h.setOpenModal(modal);

  h.sandbox.showMessage('Model installed', 3000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'non-quiet modal notice must float in Zen mode');
  assert.strictEqual(h.floatingToast.textContent, 'Model installed');
  assert.strictEqual(h.statMessage.textContent, 'Model installed');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true, 'data-toast-active must stay set so Zen footer is not pinned');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);

  h.advanceBy(3000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
  assert.deepStrictEqual(h.notifyCloseCalls, ['floating-toast']);
});

test('quiet notices stay suppressed in floating toast while a modal is open on desktop and in Zen mode', () => {
  for (const zenMode of [false, true]) {
    const h = createToastHarness({ innerWidth: 1280, zenMode });
    const modal = h.makeEl('div', 'settings-modal');
    modal.classList.add('modal-backdrop');
    h.setOpenModal(modal);

    h.sandbox.showMessage('Saved', 1500, { quiet: true });
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, `quiet notice must not float while modal is open (zenMode=${zenMode})`);
    assert.strictEqual(h.statMessage.textContent, 'Saved');
    assert.strictEqual(h.statMessage.hasAttribute('data-quiet'), true);
    assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
    assert.strictEqual(h.notifyCloseCalls.length, 0);
  }
});

test('hidden modal backdrop does not cause routine desktop messages to float', () => {
  const h = createToastHarness({ innerWidth: 1280 });
  const modal = h.makeEl('div', 'settings-modal');
  modal.classList.add('modal-backdrop', 'hidden');
  h.setOpenModal(modal);

  h.sandbox.showMessage('Copied to clipboard', 2500);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'hidden modal must not trigger floating toast');
  assert.strictEqual(h.statMessage.textContent, 'Copied to clipboard');
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), false);
});

test('active important or interactive toast remains protected from routine modal notices', () => {
  const h = createToastHarness({ innerWidth: 1280 });
  const modal = h.makeEl('div', 'scraps-search-modal');
  modal.classList.add('modal-backdrop');
  h.setOpenModal(modal);

  h.sandbox.showMessage('Save failed: disk full', 5000, { important: true });
  h.advanceBy(500);
  h.sandbox.showMessage('No editor open', 3000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.floatingToast.textContent, 'Save failed: disk full', 'routine modal notice must not clobber active important toast');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
});

test('ensureAgentBridge showToast wrapper forwards opts to showMessage', () => {
  const h = createToastHarness();
  const bridgeLineMatch = appSrc.match(/showToast:\s*\(msg,\s*ms,\s*opts\)\s*=>\s*\{[^\n]+\}/);
  assert.ok(bridgeLineMatch, 'ensureAgentBridge must define showToast wrapper accepting opts');

  const wrapper = vm.runInNewContext(`({ ${bridgeLineMatch[0]} }).showToast`, {
    showMessage: h.sandbox.showMessage,
  });

  wrapper('Agent launch failed', 4500, { important: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'forwarded important toast must float on desktop');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
  assert.strictEqual(h.floatingToast.textContent, 'Agent launch failed');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), true, 'Zen mode visibility relies on data-important');
});

test('drawHelpers.showToast forwards ms and opts for important toasts and preserves 2500ms non-important default', () => {
  const previewSrc = fs.readFileSync(path.join(__dirname, 'deferred_preview.js'), 'utf8');
  const drawHelpersStart = previewSrc.indexOf('    const drawHelpers = {');
  const drawHelpersEnd = previewSrc.indexOf('    };', drawHelpersStart);
  assert.ok(drawHelpersStart > 0 && drawHelpersEnd > drawHelpersStart, 'should locate drawHelpers in deferred_preview.js');
  const drawHelpersBlock = previewSrc.slice(drawHelpersStart, drawHelpersEnd);
  const drawToastMatch = drawHelpersBlock.match(/showToast:\s*\(msg,\s*ms,\s*opts\)\s*=>[^\n]+/);
  assert.ok(drawToastMatch, 'drawHelpers must define showToast wrapper accepting (msg, ms, opts)');

  // 1. Important call on desktop and in Zen mode: floats, applies important styling/attribute, expires at 4000ms
  for (const zenMode of [false, true]) {
    const h = createToastHarness({ innerWidth: 1280, zenMode });
    const calls = [];
    const wrapper = vm.runInNewContext(`({ ${drawToastMatch[0]} }).showToast`, {
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
    });

    wrapper('Save failed: disk full', 4000, { important: true });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].ms, 4000);
    assert.deepStrictEqual({ ...calls[0].opts }, { important: true });
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, `important draw toast must float (zenMode=${zenMode})`);
    assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
    assert.strictEqual(h.floatingToast.textContent, 'Save failed: disk full');
    assert.strictEqual(h.statMessage.hasAttribute('data-important'), true, 'data-important must be set for Zen mode visibility');

    // Still visible at 2500ms, expires at 4000ms
    h.advanceBy(2500);
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'important draw toast must not expire at 2500ms');
    h.advanceBy(1500);
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'important draw toast must expire at 4000ms');
    assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);
  }

  // 2. Single-argument call stays non-important and defaults to 2500ms
  {
    const h = createToastHarness({ innerWidth: 1280 });
    const calls = [];
    const wrapper = vm.runInNewContext(`({ ${drawToastMatch[0]} }).showToast`, {
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
    });

    wrapper('Copied image to clipboard');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].ms, 2500);
    assert.strictEqual(calls[0].opts, undefined);
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'single-argument routine draw toast must not float on desktop');
    assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), false);
    assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);
    assert.strictEqual(h.statMessage.textContent, 'Copied image to clipboard');

    h.advanceBy(2499);
    assert.strictEqual(h.statMessage.textContent, 'Copied image to clipboard');
    h.advanceBy(1);
    assert.strictEqual(h.statMessage.textContent, '', 'single-argument draw toast must expire at 2500ms');
  }
});

test('showAgentMermaidOverlay invokes showMessage without important flag when no Mermaid block is found', async () => {
  const h = createToastHarness();
  const overlayStart = appSrc.indexOf('  async function showAgentMermaidOverlay() {');
  const overlayEnd = appSrc.indexOf('\n  function syncSecondaryPrintButton()', overlayStart);
  assert.ok(overlayStart > 0 && overlayEnd > overlayStart, 'should locate showAgentMermaidOverlay in app.js');

  const calls = [];
  const ctx = {
    ensureAgentController: () => ({ getLatestMermaids: () => [] }),
    secondaryAgentPane: {},
    clearMermaidFocusIfPending: () => {},
    t: (k, fallback) => fallback || k,
    showMessage: (msg, ms, opts) => {
      calls.push({ msg, ms, opts });
      h.sandbox.showMessage(msg, ms, opts);
    },
  };
  vm.runInNewContext(
    appSrc.slice(overlayStart, overlayEnd) + '\nthis.showAgentMermaidOverlay = showAgentMermaidOverlay;',
    ctx
  );

  await ctx.showAgentMermaidOverlay();
  assert.strictEqual(calls.length, 1, 'missing Mermaid notice must invoke showMessage');
  assert.strictEqual(calls[0].msg, 'No Mermaid block found in recent terminal output');
  assert.strictEqual(calls[0].ms, 3500);
  assert.strictEqual(Boolean(calls[0].opts && calls[0].opts.important), false, 'agentNoMermaidFound must stay non-important');
  assert.strictEqual(h.statMessage.textContent, 'No Mermaid block found in recent terminal output');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'routine Mermaid notice must not float on desktop');
});

test('single-file non-text drop rejections in openDroppedMediaBatch and drop handler pass { important: true }', async () => {
  const h = createToastHarness();
  const dropStart = appSrc.indexOf('  async function openDroppedMediaBatch(');
  const dropEnd = appSrc.indexOf('\n  // The very first start only (first_run.js;', dropStart);
  assert.ok(dropStart > 0 && dropEnd > dropStart, 'should locate drop handlers in app.js');

  const calls = [];
  const winListeners = {};
  const ctx = {
    window: {
      backend: {},
      addEventListener(type, fn) {
        (winListeners[type] = winListeners[type] || []).push(fn);
      },
    },
    DROP_CONFIRM_FILES: 10,
    getDropZones: () => null,
    editorUnderPointer: () => null,
    droppedMediaKind: () => '',
    looksLikeTextFile: async () => false,
    t: (k, p) => (p && p.name ? `${k}:${p.name}` : k),
    showMessage: (msg, ms, opts) => {
      calls.push({ msg, ms, opts });
      h.sandbox.showMessage(msg, ms, opts);
    },
    console,
  };
  vm.runInNewContext(
    appSrc.slice(dropStart, dropEnd) + '\nthis.openDroppedMediaBatch = openDroppedMediaBatch;',
    ctx
  );

  // 1. openDroppedMediaBatch without backend.processDroppedMedia (single rejected file)
  await ctx.openDroppedMediaBatch([{ file: { name: 'photo.png' }, kind: 'image' }], []);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].msg, 'dropNotTextFile:photo.png');
  assert.strictEqual(calls[0].ms, 4000);
  assert.deepStrictEqual({ ...calls[0].opts }, { important: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), true);

  // 2. window drop handler with a single non-text file
  assert.strictEqual((winListeners.drop || []).length, 1, 'window drop listener must be registered');
  await winListeners.drop[0]({
    dataTransfer: { files: [{ name: 'archive.bin' }] },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[1].msg, 'dropNotTextFile:archive.bin');
  assert.strictEqual(calls[1].ms, 4000);
  assert.deepStrictEqual({ ...calls[1].opts }, { important: true });
  assert.strictEqual(h.floatingToast.textContent, 'dropNotTextFile:archive.bin');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), true);
});

test('Zen mode floats important toasts and protects them from quiet autosave overwrites while keeping routine toasts hidden', () => {
  const h = createToastHarness({ innerWidth: 1280, zenMode: true });

  // Routine non-important message stays hidden in Zen mode
  h.sandbox.showMessage('Routine update', 3000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'non-important toast must stay hidden in Zen mode');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), false);

  // Important toast floats in Zen mode
  h.sandbox.showMessage('AI rollback alert', 4000, { important: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'important toast must float in Zen mode');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
  assert.strictEqual(h.floatingToast.textContent, 'AI rollback alert');
  assert.strictEqual(h.statMessage.hasAttribute('data-important'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);

  // Quiet autosave arrives while important toast is active
  h.advanceBy(1000);
  h.sandbox.showMessage('Saved', 1500, { quiet: true });
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, 'quiet autosave must not dismiss important toast in Zen mode');
  assert.strictEqual(h.floatingToast.textContent, 'AI rollback alert');
  assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
  assert.strictEqual(h.statMessage.hasAttribute('data-toast-active'), true);
});

test('deferred_llm_bars.js six failure/warning call sites pass { important: true }, float in Zen mode, and resist quiet autosave', async () => {
  const fnIsLlmConfigured = extractFunctionSource(appSrc, 'function isLlmConfigured(');
  const fnPreparePii = extractFunctionSource(deferredLlmSrc, 'async function preparePromptWithPiiMaskAsync(');
  const fnOnLlmResult = extractFunctionSource(deferredLlmSrc, 'window.__onLLMResult = function (');
  const fnExecuteInline = extractFunctionSource(deferredLlmSrc, 'async function executeInlinePromptQuery(');
  const fnGenerateAiCli = extractFunctionSource(deferredLlmSrc, 'async function generateAiCliCommand(');

  const assertImportantAndProtectedInZen = (h, calls, expectedMsg, label) => {
    assert.strictEqual(calls.length, 1, `${label}: expected exactly one showMessage call`);
    assert.strictEqual(calls[0].msg, expectedMsg, `${label}: expected message`);
    assert.strictEqual(Boolean(calls[0].opts && calls[0].opts.important), true, `${label}: must pass { important: true }`);
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, `${label}: must float in Zen mode`);
    assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true, `${label}: must have important styling`);
    assert.strictEqual(h.floatingToast.textContent, expectedMsg, `${label}: floating toast text must match`);
    assert.strictEqual(h.statMessage.hasAttribute('data-important'), true, `${label}: must set data-important`);

    // Quiet autosave must not overwrite the important toast
    h.advanceBy(500);
    h.sandbox.showMessage('Saved', 1500, { quiet: true });
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, `${label}: quiet autosave must not dismiss toast`);
    assert.strictEqual(h.floatingToast.textContent, expectedMsg, `${label}: quiet autosave must not overwrite toast text`);
  };

  // 1. isLlmConfigured(true) -> askLlmNotConfigured
  {
    const h = createToastHarness({ innerWidth: 1280, zenMode: true });
    const calls = [];
    const ctx = {
      config: { text: { baseUrl: '', model: '', apiKey: '' } },
      LLM_KEY_HOSTS: ['googleapis.com', 'openai.com'],
      t: (k) => k,
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
    };
    vm.runInNewContext(fnIsLlmConfigured + '\nthis.isLlmConfigured = isLlmConfigured;', ctx);
    assert.strictEqual(ctx.isLlmConfigured(true), false);
    assertImportantAndProtectedInZen(h, calls, 'askLlmNotConfigured', 'isLlmConfigured');
  }

  // 2. preparePromptWithPiiMaskAsync hashMismatch -> piiHashMismatch (+ nonInteractive suppression)
  {
    const h = createToastHarness({ innerWidth: 1280, zenMode: true });
    const calls = [];
    let hashStep = 0;
    const ctx = {
      isCloudEndpoint: () => true,
      getActivePiiMaskConfig: () => ({ settings: { enabled: true, confirmMode: 'auto' }, enabledCategories: ['EMAIL'] }),
      extractLayer2PiiSpansAsync: async () => ({ spans: [], ran: false }),
      computePayloadFnv1a64: () => (++hashStep === 1 ? 'hash-1' : 'hash-2'),
      t: (k) => k,
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
      window: {
        PiiMasker: {
          loadDictionary: () => [],
          maskText: () => ({ hitCount: 1, maskedText: '[[EMAIL_1]]', mappings: [{ token: '[[EMAIL_1]]', original: 'a@b.com', count: 1 }] }),
        },
        localStorage: {},
      },
    };
    vm.runInNewContext(fnPreparePii + '\nthis.preparePromptWithPiiMaskAsync = preparePromptWithPiiMaskAsync;', ctx);
    const res = await ctx.preparePromptWithPiiMaskAsync('a@b.com', { baseUrl: 'https://api.openai.com/v1' });
    assert.strictEqual(res.cancelled, true);
    assert.strictEqual(res.alreadyNotified, true);
    assertImportantAndProtectedInZen(h, calls, 'piiHashMismatch', 'preparePromptWithPiiMaskAsync hashMismatch');

    calls.length = 0;
    hashStep = 0;
    const silentRes = await ctx.preparePromptWithPiiMaskAsync('a@b.com', { baseUrl: 'https://api.openai.com/v1' }, { nonInteractive: true });
    assert.strictEqual(silentRes.cancelled, true);
    assert.strictEqual(silentRes.alreadyNotified, false);
    assert.strictEqual(calls.length, 0, 'nonInteractive hashMismatch must suppress toast');
  }

  // 3 & 4. window.__onLLMResult: isCorrection rollback, isRewrite empty-answer rollback without errorText,
  //        isRewrite errorText delegation to onFailure, and non-important success paths
  {
    const makeLlmResultRunner = () => {
      const h = createToastHarness({ innerWidth: 1280, zenMode: true });
      const calls = [];
      const pending = new Map();
      const ctx = {
        S: {
          pendingLLMRequests: pending,
          activeTabId: 'tab-1',
          isSplitMode: false,
          secondaryTabId: null,
          config: { general: {}, text: { model: 'gpt-4o' } },
        },
        window: {},
        redactLlmSecrets: (e) => e,
        clearPendingLLMTimer: () => {},
        updateLLMIndicator: () => {},
        recordAiActivity: () => {},
        getTab: () => ({ id: 'tab-1', title: 'Note' }),
        cleanAICorrectionResult: (s) => String(s || '').trim(),
        stripMarkdownCodeFences: (s) => String(s || '').trim(),
        llmConfigOf: () => ({ model: 'gpt-4o' }),
        getTabText: () => 'anchor',
        applyAnchorReplacement: () => {},
        finishLlmTask: () => {},
        plainLlmError: (e) => String(e || ''),
        t: (k) => k,
        showMessage: (msg, ms, opts) => {
          calls.push({ msg, ms, opts });
          h.sandbox.showMessage(msg, ms, opts);
        },
        console: { warn: () => {} },
      };
      vm.runInNewContext(fnOnLlmResult, ctx);
      return { h, calls, pending, onLLMResult: ctx.window.__onLLMResult };
    };

    // 3a. isCorrection rollback -> important
    {
      const { h, calls, pending, onLLMResult } = makeLlmResultRunner();
      pending.set('corr-1', { tabId: 'tab-1', anchorId: 'anchor', originalText: 'orig', isCorrection: true });
      onLLMResult('corr-1', '', 'timeout');
      assertImportantAndProtectedInZen(h, calls, 'aiCorrectionRestored', 'isCorrection rollback');
    }

    // 3b. isCorrection success -> non-important
    {
      const { h, calls, pending, onLLMResult } = makeLlmResultRunner();
      pending.set('corr-ok', { tabId: 'tab-1', anchorId: 'anchor', originalText: 'orig', isCorrection: true });
      onLLMResult('corr-ok', 'fixed text', '');
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].msg, 'aiCorrectionSuccess');
      assert.strictEqual(Boolean(calls[0].opts && calls[0].opts.important), false, 'isCorrection success must stay non-important');
      assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'isCorrection success must stay hidden in Zen mode');
    }

    // 4a. isRewrite empty-answer rollback without errorText -> skips onFailure, emits important aiCorrectionRestored
    {
      const { h, calls, pending, onLLMResult } = makeLlmResultRunner();
      let onFailureCalls = 0;
      pending.set('rw-empty', {
        tabId: 'tab-1',
        anchorId: 'anchor',
        originalText: 'orig',
        isRewrite: true,
        onFailure: () => { onFailureCalls++; return true; },
      });
      onLLMResult('rw-empty', '   ', '');
      assert.strictEqual(onFailureCalls, 0, 'empty-answer rollback without errorText must skip onFailure');
      assertImportantAndProtectedInZen(h, calls, 'aiCorrectionRestored', 'isRewrite empty-answer rollback');
    }

    // 4b. isRewrite with errorText delegates to onFailure when handled
    {
      const { calls, pending, onLLMResult } = makeLlmResultRunner();
      let onFailureErr = null;
      pending.set('rw-err', {
        tabId: 'tab-1',
        anchorId: 'anchor',
        originalText: 'orig',
        isRewrite: true,
        onFailure: (err) => { onFailureErr = err; return true; },
      });
      onLLMResult('rw-err', '', 'HTTP 500');
      assert.strictEqual(onFailureErr, 'HTTP 500');
      assert.strictEqual(calls.length, 0, 'handled onFailure must suppress fallback toast');
    }

    // 4c. isRewrite success -> non-important
    {
      const { h, calls, pending, onLLMResult } = makeLlmResultRunner();
      pending.set('rw-ok', { tabId: 'tab-1', anchorId: 'anchor', originalText: '', isRewrite: true });
      onLLMResult('rw-ok', 'rewritten text', '');
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].msg, 'rewriteSuccess');
      assert.strictEqual(Boolean(calls[0].opts && calls[0].opts.important), false, 'isRewrite success must stay non-important');
      assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'isRewrite success must stay hidden in Zen mode');
    }
  }

  // 5. executeInlinePromptQuery unknown /command -> askUnknownCommand
  {
    const h = createToastHarness({ innerWidth: 1280, zenMode: true });
    const calls = [];
    let focused = 0;
    const ctx = {
      S: {
        currentInlinePromptContext: { tabId: 'tab-1', target: { text: 'hello' } },
        inlinePromptInput: { value: '/nonexistent', focus: () => { focused++; } },
      },
      ensureFeature: async () => {},
      getTab: () => ({ id: 'tab-1', path: '' }),
      isJapanesePromptContext: () => false,
      INLINE_REWRITE_PRESETS: [],
      window: { backend: { getSkillInstruction: async () => '' } },
      t: (k, p) => (p && p.command ? `${k}:${p.command}` : k),
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
      console: { warn: () => {} },
    };
    vm.runInNewContext(fnExecuteInline + '\nthis.executeInlinePromptQuery = executeInlinePromptQuery;', ctx);
    await ctx.executeInlinePromptQuery();
    assert.strictEqual(focused, 1);
    assertImportantAndProtectedInZen(h, calls, 'askUnknownCommand:/nonexistent', 'executeInlinePromptQuery unknown command');
  }

  // 6. generateAiCliCommand warning -> important, while normal aiCliGenerated stays non-important
  {
    const runCliCase = async (valResult) => {
      const h = createToastHarness({ innerWidth: 1280, zenMode: true });
      const calls = [];
      const ctx = {
        isAiCliGenerating: false,
        activeAiCliGenReqId: null,
        S: {
          cliFilterInput: { value: 'list files', disabled: false, focus: () => {}, setSelectionRange: () => {}, scrollLeft: 0 },
          cliFilterPreview: null,
          cliBadgeVerdict: '',
          config: { text: { baseUrl: 'http://localhost:11434', model: 'qwen2.5:latest' }, cli: {} },
        },
        window: {
          __aiCliGenCallbacks: new Map(),
          backend: {
            generateCliCommandAsync: (reqId) => {
              const cb = ctx.window.__aiCliGenCallbacks.get(reqId);
              if (cb) cb('rm -rf ./tmp', '', valResult);
            },
          },
        },
        t: (k) => k,
        goErr: (e) => String(e || ''),
        genReqId: () => 'cli-1',
        getActiveTab: () => ({ path: '' }),
        getActiveEditor: () => null,
        borrowedApiKey: () => '',
        updateCliFilterBarModeUI: () => {},
        updateCliFilterPreview: () => {},
        setCliMode: () => {},
        resetCliFilterUI: () => {},
        preparePromptWithPiiMaskAsync: async (prompt) => ({ prompt, cancelled: false, mappings: null }),
        showMessage: (msg, ms, opts) => {
          calls.push({ msg, ms, opts });
          h.sandbox.showMessage(msg, ms, opts);
        },
      };
      vm.runInNewContext(fnGenerateAiCli + '\nthis.generateAiCliCommand = generateAiCliCommand;', ctx);
      await ctx.generateAiCliCommand();
      return { h, calls: calls.filter((c) => c.msg !== 'aiCliGenerating') };
    };

    // 6a. Warning verdict -> important
    {
      const { h, calls } = await runCliCase({ isSafe: true, isWarning: true, reason: 'Potentially destructive command' });
      assertImportantAndProtectedInZen(h, calls, 'Potentially destructive command', 'generateAiCliCommand warning');
    }

    // 6b. Safe verdict -> non-important aiCliGenerated
    {
      const { h, calls } = await runCliCase({ isSafe: true, isWarning: false });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].msg, 'aiCliGenerated');
      assert.strictEqual(Boolean(calls[0].opts && calls[0].opts.important), false, 'aiCliGenerated must stay non-important');
      assert.strictEqual(h.floatingToast.classList.contains('hidden'), true, 'aiCliGenerated must stay hidden in Zen mode');
    }
  }
});

test('showMessage integrates with ChromeOverlay.bottomLayout to top-anchor above open modals and restore on modal close', () => {
  const ChromeOverlay = require('./chrome_overlay.js');
  const h = createToastHarness({ innerWidth: 800 });
  h.win.innerHeight = 600;

  // Wire real ChromeOverlay.createBottomLayout into the toast harness
  const statusBar = h.makeEl('div', 'status-bar');
  statusBar.getBoundingClientRect = () => ({ left: 0, right: 800, top: 576, bottom: 600, width: 800, height: 24 });
  const header = h.makeEl('div', 'header');
  header.getBoundingClientRect = () => ({ left: 0, right: 800, top: 0, bottom: 38, width: 800, height: 38 });
  h.floatingToast.getBoundingClientRect = () => ({ left: 260, right: 540, top: 530, bottom: 564, width: 280, height: 34 });

  const modal = h.makeEl('div', 'settings-modal');
  modal.classList.add('modal-backdrop');
  modal.getBoundingClientRect = () => ({ left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 });
  const card = h.makeEl('div', 'settings-card');
  card.classList.add('modal-card');
  card.getBoundingClientRect = () => ({ left: 120, right: 680, top: 36, bottom: 564, width: 560, height: 528 });
  modal.querySelector = (sel) => (sel === '.modal-card' ? card : null);
  h.setOpenModal(modal);

  const bl = ChromeOverlay.createBottomLayout({
    doc: h.doc,
    win: h.win,
    footer: statusBar,
    header,
    ResizeObserver: null,
    MutationObserver: null,
  });
  h.win.ChromeOverlay.bottomLayout = bl;

  // Showing a routine in-modal notice floats it at the top anchor and reserves clearance
  h.sandbox.showMessage('Shortcut is reserved by the app', 4000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
  assert.strictEqual(h.floatingToast.getAttribute('data-modal-anchor'), 'top');
  assert.strictEqual(h.floatingToast.style.bottom, '');
  assert.strictEqual(modal.getAttribute('data-toast-clearance'), 'top');
  assert.strictEqual(modal.style.paddingTop, '54px');

  // Closing the modal and recalculating restores bottom-center placement and clears backdrop clearance
  modal.classList.add('hidden');
  bl.recalculate();
  assert.strictEqual(h.floatingToast.getAttribute('data-modal-anchor'), null);
  assert.strictEqual(modal.getAttribute('data-toast-clearance'), null);
  assert.strictEqual(modal.style.paddingTop, '');

  // Expiring the toast hides it cleanly
  h.advanceBy(4000);
  assert.strictEqual(h.floatingToast.classList.contains('hidden'), true);
});

test('five editor failure, fallback, and unsaved-conflict handlers pass { important: true }, float in Zen mode, and resist routine save overwrites', async () => {
  const fnRunResultAction = extractFunctionSource(appSrc, 'function runResultAction(');
  const fnExecuteToggleComment = extractFunctionSource(appSrc, 'function executeToggleComment(');
  const fnImeRetypeReasonText = extractFunctionSource(appSrc, 'function imeRetypeReasonText(');
  const fnFinishImeRetype = extractFunctionSource(appSrc, 'function finishImeRetype(');
  const fnGenerateImageFromMermaid = extractFunctionSource(appSrc, 'async function generateImageFromMermaid(');
  const fnOnScrapAppended = extractFunctionSource(appSrc, 'window.onScrapAppended = async function(');

  const assertImportantAndProtectedInZen = (h, calls, expectedMsg, label) => {
    assert.strictEqual(calls.length, 1, `${label}: expected exactly one showMessage call`);
    assert.strictEqual(calls[0].msg, expectedMsg, `${label}: expected message`);
    assert.strictEqual(Boolean(calls[0].opts && calls[0].opts.important), true, `${label}: must pass { important: true }`);
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, `${label}: must float in Zen mode`);
    assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true, `${label}: must have important styling`);
    assert.strictEqual(h.floatingToast.textContent, expectedMsg, `${label}: floating toast text must match`);
    assert.strictEqual(h.statMessage.hasAttribute('data-important'), true, `${label}: must set data-important`);

    // Subsequent non-important save toasts (both routine Ctrl+S and quiet autosave) must not overwrite the important toast
    h.advanceBy(300);
    h.sandbox.showMessage('Saved', 2500);
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, `${label}: routine save must not dismiss toast`);
    assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true, `${label}: routine save must keep important styling`);
    assert.strictEqual(h.floatingToast.textContent, expectedMsg, `${label}: routine save must not overwrite toast text`);

    h.advanceBy(300);
    h.sandbox.showMessage('Saved', 1500, { quiet: true });
    assert.strictEqual(h.floatingToast.classList.contains('hidden'), false, `${label}: quiet autosave must not dismiss toast`);
    assert.strictEqual(h.floatingToast.textContent, expectedMsg, `${label}: quiet autosave must not overwrite toast text`);
  };

  // 1. runResultAction: resultUnclosed -> important; routine notices stay non-important
  {
    const runResultCase = ({ block, body = '', action = 'resultCopy' }) => {
      const h = createToastHarness({ innerWidth: 1280, zenMode: true });
      const calls = [];
      const editor = { value: '<!-- syki:result -->\nbody', selectionStart: 0 };
      const ctx = {
        window: {
          ResultBlocks: {
            blockAt: () => block,
            bodyText: () => body,
          },
        },
        editorEl: editor,
        isPreviewMode: false,
        getActiveEditor: () => editor,
        t: (k) => k,
        showMessage: (msg, ms, opts) => {
          calls.push({ msg, ms, opts });
          h.sandbox.showMessage(msg, ms, opts);
        },
      };
      vm.runInNewContext(fnRunResultAction + '\nthis.runResultAction = runResultAction;', ctx);
      ctx.runResultAction(action);
      return { h, calls };
    };

    const unclosed = runResultCase({ block: { closed: false } });
    assertImportantAndProtectedInZen(unclosed.h, unclosed.calls, 'resultUnclosed', 'runResultAction resultUnclosed');

    const noneAtCaret = runResultCase({ block: null });
    assert.strictEqual(noneAtCaret.calls.length, 1);
    assert.strictEqual(noneAtCaret.calls[0].msg, 'resultNoneAtCaret');
    assert.strictEqual(Boolean(noneAtCaret.calls[0].opts && noneAtCaret.calls[0].opts.important), false, 'resultNoneAtCaret must stay non-important');
    assert.strictEqual(noneAtCaret.h.floatingToast.classList.contains('hidden'), true);

    const emptyBody = runResultCase({ block: { closed: true }, body: '' });
    assert.strictEqual(emptyBody.calls.length, 1);
    assert.strictEqual(emptyBody.calls[0].msg, 'resultEmptyBody');
    assert.strictEqual(Boolean(emptyBody.calls[0].opts && emptyBody.calls[0].opts.important), false, 'resultEmptyBody must stay non-important');
    assert.strictEqual(emptyBody.h.floatingToast.classList.contains('hidden'), true);
  }

  // 2. executeToggleComment: all refusal reasons -> important; skipped/nothing stay non-important
  {
    const refusalCases = [
      ['unclosed', 'commentToggleUnclosed'],
      ['terminator', 'commentToggleTerminator'],
      ['marker', 'commentToggleMarker'],
      ['overlap', 'commentToggleOverlap'],
      ['tags', 'commentToggleTags'],
      ['other', 'commentToggleUnsafe'],
    ];

    const runToggleCase = (toggleResult) => {
      const h = createToastHarness({ innerWidth: 1280, zenMode: true });
      const calls = [];
      const editor = {
        value: '<!-- unclosed\nhello',
        selectionStart: 14,
        selectionEnd: 19,
        focus: () => {},
        setSelectionRange: () => {},
      };
      const ctx = {
        config: { general: { commentStyle: 'line' } },
        window: {
          CommentToggle: {
            toggleComment: () => toggleResult,
          },
        },
        t: (k, p) => (p && p.lines ? `${k}:${p.lines}` : k),
        insertTextWithUndo: () => {},
        onEditorInput: () => {},
        hideCursorAura: () => {},
        triggerCursorAuraDebounced: () => {},
        showMessage: (msg, ms, opts) => {
          calls.push({ msg, ms, opts });
          h.sandbox.showMessage(msg, ms, opts);
        },
      };
      vm.runInNewContext(fnExecuteToggleComment + '\nthis.executeToggleComment = executeToggleComment;', ctx);
      ctx.executeToggleComment(editor);
      return { h, calls, ctx, editor };
    };

    for (const [reason, expectedKey] of refusalCases) {
      const { h, calls } = runToggleCase({ status: 'refused', reason, skipped: [] });
      assertImportantAndProtectedInZen(h, calls, expectedKey, `executeToggleComment refused (${reason})`);
    }

    // Routine notices must stay non-important
    const skipped = runToggleCase({ status: 'commented', start: 0, end: 5, replacement: '<!-- a -->', selStart: 0, selEnd: 10, skipped: [2] });
    assert.strictEqual(skipped.calls.length, 1);
    assert.strictEqual(skipped.calls[0].msg, 'commentToggleSkipped:2');
    assert.strictEqual(Boolean(skipped.calls[0].opts && skipped.calls[0].opts.important), false, 'commentToggleSkipped must stay non-important');
    assert.strictEqual(skipped.h.floatingToast.classList.contains('hidden'), true);

    const nothing = runToggleCase({ status: 'nothing', reason: '', skipped: [] });
    assert.strictEqual(nothing.calls.length, 1);
    assert.strictEqual(nothing.calls[0].msg, 'commentToggleNothing');
    assert.strictEqual(Boolean(nothing.calls[0].opts && nothing.calls[0].opts.important), false, 'commentToggleNothing must stay non-important');
    assert.strictEqual(nothing.h.floatingToast.classList.contains('hidden'), true);

    // Edge cases: rapid duplicate triggers coalesce without stacking, and important refusal replaces an open interactive toast cleanly
    {
      const { h, calls, ctx, editor } = runToggleCase({ status: 'refused', reason: 'unclosed', skipped: [] });
      assert.strictEqual(calls.length, 1);
      const timersBefore = h.timers.length;
      h.advanceBy(100);
      ctx.executeToggleComment(editor);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(h.floatingToast.classList.contains('hidden'), false);
      assert.strictEqual(h.floatingToast.textContent, 'commentToggleUnclosed');
      assert.strictEqual(h.floatingToast.children.length, 0, 'coalesced non-interactive toast must not stack child nodes');
      assert.ok(h.timers.length > timersBefore, 'coalesced duplicate should reschedule expiry timer');
    }

    {
      const h = createToastHarness({ innerWidth: 1280, zenMode: false });
      h.sandbox.showMessage('Interactive notice', 6000, {
        action: { label: 'Undo', onClick: () => {} },
      });
      assert.strictEqual(h.sandbox.isInteractiveToastOpen(), true);
      assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'off');

      const editor = { value: '<!-- unclosed\nhello', selectionStart: 14, selectionEnd: 19 };
      const ctx = {
        config: { general: { commentStyle: 'line' } },
        window: { CommentToggle: { toggleComment: () => ({ status: 'refused', reason: 'unclosed', skipped: [] }) } },
        t: (k) => k,
        showMessage: (msg, ms, opts) => h.sandbox.showMessage(msg, ms, opts),
      };
      vm.runInNewContext(fnExecuteToggleComment + '\nthis.executeToggleComment = executeToggleComment;', ctx);
      ctx.executeToggleComment(editor);

      assert.strictEqual(h.sandbox.isInteractiveToastOpen(), false, 'important refusal must replace open interactive toast');
      assert.strictEqual(h.sandbox.isImportantToastOpen(), true);
      assert.strictEqual(h.floatingToast.classList.contains('floating-toast-important'), true);
      assert.strictEqual(h.floatingToast.classList.contains('floating-toast-interactive'), false);
      assert.strictEqual(h.floatingToast.textContent, 'commentToggleUnclosed');
      assert.strictEqual(h.statMessage.getAttribute('aria-live'), 'polite', 'live region must be restored after replacing interactive toast');
    }
  }

  // 3. finishImeRetype: imeRetypeFellBack -> important
  {
    const h = createToastHarness({ innerWidth: 1280, zenMode: true });
    const calls = [];
    const pending = { id: 'ime-1', pos: 0, romaji: 'nihon', hiragana: 'にほん', timer: 1 };
    const ctx = {
      pendingImeRetype: pending,
      clearTimeout: () => {},
      editorEl: { value: 'nihon', selectionStart: 5, setSelectionRange: () => {} },
      planImeRetypeFallback: () => ({ start: 0, end: 5 }),
      insertTextWithUndo: () => {},
      onEditorInput: () => {},
      window: { backend: { setIMEMode: () => {} } },
      t: (k) => k,
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
    };
    vm.runInNewContext(
      fnImeRetypeReasonText + '\n' + fnFinishImeRetype + '\nthis.finishImeRetype = finishImeRetype;',
      ctx
    );
    ctx.finishImeRetype(pending, 'timeout');
    assertImportantAndProtectedInZen(h, calls, 'imeRetypeFellBack (imeRetypeReasonTimeout)', 'finishImeRetype');
  }

  // 4. generateImageFromMermaid: geminiKeyRequired -> important
  {
    const h = createToastHarness({ innerWidth: 1280, zenMode: true });
    const calls = [];
    const editor = { value: '```mermaid\ngraph TD; A-->B;\n```', selectionStart: 0, selectionEnd: 0 };
    const ctx = {
      clearGhostText: () => {},
      getActivePaneTarget: () => ({ editor, tab: { id: 'tab-1', content: editor.value }, previewPane: null }),
      extractMermaidAtCursor: () => 'graph TD; A-->B;',
      config: { image: {}, vision: {}, text: {} },
      borrowedApiKey: () => '',
      window: { backend: {} },
      t: (k) => k,
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
    };
    vm.runInNewContext(fnGenerateImageFromMermaid + '\nthis.generateImageFromMermaid = generateImageFromMermaid;', ctx);
    const res = await ctx.generateImageFromMermaid();
    assert.strictEqual(res, null);
    assertImportantAndProtectedInZen(h, calls, 'geminiKeyRequired', 'generateImageFromMermaid');
  }

  // 5. window.onScrapAppended: scrapKeptUnsavedEdits -> important; scrapAppended stays non-important
  {
    const runScrapCase = async (data) => {
      const h = createToastHarness({ innerWidth: 1280, zenMode: true });
      const calls = [];
      const tab = { id: 'tab-scrap', content: 'unsaved edits', isDirty: true };
      const ctx = {
        window: {},
        lastPipedCwd: '',
        activeTabId: 'tab-scrap',
        editorEl: { value: 'unsaved edits', scrollTop: 0, scrollHeight: 100 },
        tabUndoHistory: null,
        findTabByPath: () => tab,
        refreshTabFromDisk: async () => 'kept',
        selectTab: () => {},
        updateLineNumbers: () => {},
        saveSessionDebounced: () => {},
        setTimeout: () => {},
        t: (k, p) => (p && p.command ? `${k}:${p.command}` : k),
        showMessage: (msg, ms, opts) => {
          calls.push({ msg, ms, opts });
          h.sandbox.showMessage(msg, ms, opts);
        },
      };
      vm.runInNewContext(fnOnScrapAppended, ctx);
      await ctx.window.onScrapAppended(data);
      return { h, calls };
    };

    const kept = await runScrapCase({ filePath: '/tmp/scrap.md' });
    assertImportantAndProtectedInZen(kept.h, kept.calls, 'scrapKeptUnsavedEdits', 'onScrapAppended kept unsaved edits');

    const appended = await runScrapCase({ filePath: '/tmp/scrap.md', appendedEntry: 'new line', command: 'echo hi' });
    assert.strictEqual(appended.calls.length, 1);
    assert.strictEqual(appended.calls[0].msg, 'scrapAppended:echo hi');
    assert.strictEqual(Boolean(appended.calls[0].opts && appended.calls[0].opts.important), false, 'scrapAppended must stay non-important');
    assert.strictEqual(appended.h.floatingToast.classList.contains('hidden'), true);
  }
});

test('openFolder and loadWorkspaceFolder keep workspace state atomic on scan errors and handle quiet startup restore', async () => {
  const folderStart = appSrc.indexOf('  // Workspace Notes for Ambient Context & Search');
  const folderEnd = appSrc.indexOf('\n  async function openFile() {', folderStart);
  assert.ok(folderStart > 0 && folderEnd > folderStart, 'should locate workspace folder functions in app.js');
  const folderBlockSrc = appSrc.slice(folderStart, folderEnd);

  const i18n = loadI18n(__dirname);
  const makeT = (lang) => createTranslator(i18n, lang);

  const makeFolderHarness = ({ lang = 'en', openFolderImpl, scanFolderFilesImpl, initialRoot = '', initialNotes = [] } = {}) => {
    const h = createToastHarness({ innerWidth: 1280, zenMode: true });
    const calls = [];
    const warnings = [];
    const store = new Map();
    if (initialRoot) store.set('syki_workspace_folder', initialRoot);
    let ambientTriggerCount = 0;

    const ctx = {
      window: {
        backend: {
          openFolder: openFolderImpl || (async () => ''),
          scanFolderFiles: scanFolderFilesImpl,
        },
      },
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
      },
      withNativeDialog: async (fn) => fn(),
      goErr: (e) => String(e || ''),
      t: makeT(lang),
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
      triggerAmbientContextImmediate: () => { ambientTriggerCount++; },
      console: {
        warn: (...args) => warnings.push(args),
      },
    };

    vm.runInNewContext(
      folderBlockSrc +
        '\nthis.openFolder = openFolder;' +
        '\nthis.loadWorkspaceFolder = loadWorkspaceFolder;' +
        '\nthis.getState = () => ({ workspaceRootPath, workspaceNotes });' +
        '\nthis.setState = (root, notes) => { workspaceRootPath = root; workspaceNotes = notes; };',
      ctx
    );
    ctx.setState(initialRoot, initialNotes);
    return { h, ctx, calls, warnings, store, getAmbientTriggerCount: () => ambientTriggerCount };
  };

  // 1. openFolder when scanFolderFiles rejects: preserves prior state and shows important openError toast
  {
    const priorNotes = [{ title: 'Existing', snippet: 'old', relPath: 'existing.md' }];
    const fh = makeFolderHarness({
      lang: 'en',
      initialRoot: '/notes/existing',
      initialNotes: priorNotes,
      openFolderImpl: async () => '/notes/broken',
      scanFolderFilesImpl: async () => { throw new Error('permission denied'); },
    });

    await fh.ctx.openFolder();

    const state = fh.ctx.getState();
    assert.strictEqual(state.workspaceRootPath, '/notes/existing', 'workspaceRootPath must keep prior value on scan failure');
    assert.deepStrictEqual(state.workspaceNotes, priorNotes, 'workspaceNotes must keep prior value on scan failure');
    assert.strictEqual(fh.store.get('syki_workspace_folder'), '/notes/existing', 'localStorage must keep prior folder path on scan failure');
    assert.strictEqual(fh.getAmbientTriggerCount(), 0, 'ambient context must not retrigger on scan failure');
    assert.strictEqual(fh.warnings.length, 1, 'scan failure should still log a warning');

    assert.strictEqual(fh.calls.length, 1, 'openFolder must display openError toast');
    assert.strictEqual(fh.calls[0].msg, `${i18n.en.openError}permission denied`);
    assert.strictEqual(fh.calls[0].ms, 4000);
    assert.deepStrictEqual({ ...fh.calls[0].opts }, { important: true });
    assert.strictEqual(fh.h.floatingToast.classList.contains('hidden'), false, 'openError toast must float in Zen mode');
    assert.strictEqual(fh.h.floatingToast.classList.contains('floating-toast-important'), true);
    assert.strictEqual(fh.h.statMessage.hasAttribute('data-important'), true);

    // Quiet autosave must not overwrite openError toast
    fh.h.advanceBy(500);
    fh.h.sandbox.showMessage('Saved', 1500, { quiet: true });
    assert.strictEqual(fh.h.floatingToast.textContent, `${i18n.en.openError}permission denied`);
  }

  // 2. Quiet startup restore when scanFolderFiles rejects: resolves without rejection and does not commit failed path
  {
    const fh = makeFolderHarness({
      lang: 'ja',
      initialRoot: '',
      initialNotes: [],
      scanFolderFilesImpl: async () => { throw new Error('folder offline'); },
    });
    fh.store.set('syki_workspace_folder', '/notes/saved-offline');

    await assert.doesNotReject(() => fh.ctx.loadWorkspaceFolder('/notes/saved-offline', true));

    const state = fh.ctx.getState();
    assert.strictEqual(state.workspaceRootPath, '', 'quiet restore failure must not commit workspaceRootPath');
    assert.deepStrictEqual(state.workspaceNotes, [], 'quiet restore failure must leave workspaceNotes empty');
    assert.strictEqual(fh.calls.length, 0, 'quiet restore failure must not show a toast');
    assert.strictEqual(fh.warnings.length, 1, 'quiet restore failure should log a warning');
  }

  // 3. Successful scanFolderFiles commits workspaceRootPath, localStorage, and workspaceNotes
  {
    const fh = makeFolderHarness({
      lang: 'en',
      initialRoot: '/notes/old',
      initialNotes: [{ title: 'Old', snippet: '', relPath: 'old.md' }],
      openFolderImpl: async () => '/notes/new',
      scanFolderFilesImpl: async () => [{ title: 'Hello', snippet: 'World', relPath: 'hello.md' }],
    });

    await fh.ctx.openFolder();

    const state = fh.ctx.getState();
    assert.strictEqual(state.workspaceRootPath, '/notes/new');
    assert.strictEqual(fh.store.get('syki_workspace_folder'), '/notes/new');
    assert.strictEqual(state.workspaceNotes.length, 1);
    assert.strictEqual(state.workspaceNotes[0]._lowerTitle, 'hello');
    assert.strictEqual(fh.getAmbientTriggerCount(), 1);
    assert.strictEqual(fh.calls.length, 1);
    assert.strictEqual(fh.calls[0].msg, i18n.en.folderLoaded.replace('{count}', '1'));
  }
});

test('window drop handler and openDroppedMediaBatch report unreadable files via localized important toasts', async () => {
  const dropStart = appSrc.indexOf('  async function openDroppedMediaBatch(');
  const dropEnd = appSrc.indexOf('\n  // The very first start only (first_run.js;', dropStart);
  assert.ok(dropStart > 0 && dropEnd > dropStart, 'should locate drop handlers in app.js');
  const dropSrc = appSrc.slice(dropStart, dropEnd);

  const i18n = loadI18n(__dirname);
  const makeT = (lang) => createTranslator(i18n, lang);

  for (const lang of ['en', 'ja']) {
    const t = makeT(lang);
    assert.notStrictEqual(t('dropReadFailed'), 'dropReadFailed', `${lang}: dropReadFailed must be localized`);
    assert.ok(t('dropReadFailed', { name: 'sample.md' }).includes('sample.md'), `${lang}: dropReadFailed must interpolate {name}`);
    assert.notStrictEqual(t('dropReadFailedMany'), 'dropReadFailedMany', `${lang}: dropReadFailedMany must be localized`);
    assert.ok(t('dropReadFailedMany', { count: 3 }).includes('3'), `${lang}: dropReadFailedMany must interpolate {count}`);
  }

  const makeDropHarness = ({ lang = 'en', backend = { processDroppedMedia: () => {} }, zenMode = true } = {}) => {
    const h = createToastHarness({ innerWidth: 1280, zenMode });
    const calls = [];
    const createdTabs = [];
    const warnings = [];
    const winListeners = {};
    let resolveMedia = null;
    const mediaWait = new Promise((r) => { resolveMedia = r; });

    const ctx = {
      DROP_MEDIA_MAX_BYTES: 20 * 1024 * 1024,
      DROP_MEDIA_PARALLEL: 3,
      DROP_CONFIRM_FILES: 99,
      droppedMediaPending: new Map(),
      window: {
        backend,
        TaskManager: { addTask: () => {}, updateTask: () => {} },
        FileAnchor: null,
        addEventListener(type, fn) {
          (winListeners[type] = winListeners[type] || []).push(fn);
        },
      },
      genReqId: (p) => `${p}1`,
      readDroppedMedia: async () => {
        await mediaWait;
        return { text: 'ocr result' };
      },
      createTab: (title, content, filePath, encoding) => {
        const tab = { title, content, path: filePath || '', encoding: encoding || 'UTF-8' };
        createdTabs.push(tab);
        return tab;
      },
      armAutoSave: () => {},
      renderTabs: () => {},
      getDropZones: () => null,
      dropLinkEditor: () => null,
      editorUnderPointer: () => null,
      customConfirm: async () => true,
      droppedMediaKind: (file) => (/\.(png|jpg|mp3|wav)$/i.test(file.name) ? 'image' : ''),
      looksLikeTextFile: async (file) => !/\.(bin|zip|exe)$/i.test(file.name),
      resolveDroppedFilePath: async () => '',
      t: makeT(lang),
      showMessage: (msg, ms, opts) => {
        calls.push({ msg, ms, opts });
        h.sandbox.showMessage(msg, ms, opts);
      },
      console: {
        warn: (...args) => warnings.push(args),
      },
    };

    vm.runInNewContext(dropSrc + '\nthis.openDroppedMediaBatch = openDroppedMediaBatch;', ctx);
    return {
      h,
      ctx,
      calls,
      createdTabs,
      warnings,
      resolveMedia: () => resolveMedia && resolveMedia(),
      drop: (files) => winListeners.drop[0]({
        dataTransfer: { files },
        preventDefault() {},
        stopPropagation() {},
      }),
    };
  };

  const makeUnreadable = (name) => ({
    name,
    size: 0,
    text: async () => { throw new Error('NotReadableError'); },
  });
  const makeReadable = (name, content) => ({
    name,
    size: content.length,
    text: async () => content,
  });

  for (const lang of ['en', 'ja']) {
    const t = makeT(lang);

    // 1. Single unreadable file/folder -> single-item localized read-error toast with { important: true }
    {
      const dh = makeDropHarness({ lang });
      await dh.drop([makeUnreadable('dropped-folder')]);
      assert.strictEqual(dh.createdTabs.length, 0);
      assert.strictEqual(dh.calls.length, 1);
      assert.strictEqual(dh.calls[0].msg, t('dropReadFailed', { name: 'dropped-folder' }));
      assert.strictEqual(dh.calls[0].ms, 4000);
      assert.deepStrictEqual({ ...dh.calls[0].opts }, { important: true });
      assert.strictEqual(dh.h.floatingToast.classList.contains('hidden'), false);
      assert.strictEqual(dh.h.floatingToast.classList.contains('floating-toast-important'), true);
      assert.strictEqual(dh.h.statMessage.hasAttribute('data-important'), true);

      // Quiet autosave must not overwrite the important drop read-error toast
      dh.h.advanceBy(500);
      dh.h.sandbox.showMessage('Saved', 1500, { quiet: true });
      assert.strictEqual(dh.h.floatingToast.textContent, t('dropReadFailed', { name: 'dropped-folder' }));
    }

    // 2. Multiple unreadable items -> multi-item localized read-error toast with { important: true }
    {
      const dh = makeDropHarness({ lang });
      await dh.drop([makeUnreadable('folder-a'), makeUnreadable('locked.txt')]);
      assert.strictEqual(dh.createdTabs.length, 0);
      assert.strictEqual(dh.calls.length, 1);
      assert.strictEqual(dh.calls[0].msg, t('dropReadFailedMany', { count: 2 }));
      assert.deepStrictEqual({ ...dh.calls[0].opts }, { important: true });
    }

    // 3. Readable text file + unreadable item -> readable opens in tab and read-error toast reports failure
    {
      const dh = makeDropHarness({ lang });
      await dh.drop([makeReadable('ok.md', '# Hello'), makeUnreadable('locked.md')]);
      assert.strictEqual(dh.createdTabs.length, 1);
      assert.strictEqual(dh.createdTabs[0].title, 'ok.md');
      assert.strictEqual(dh.createdTabs[0].content, '# Hello');
      assert.strictEqual(dh.calls.length, 1);
      assert.strictEqual(dh.calls[0].msg, t('dropReadFailed', { name: 'locked.md' }));
      assert.deepStrictEqual({ ...dh.calls[0].opts }, { important: true });
    }

    // 4. Mixed batch: non-text + unreadable (no media) -> merged via dropBatchWarningJoin
    {
      const dh = makeDropHarness({ lang });
      await dh.drop([{ name: 'archive.bin', size: 10 }, makeUnreadable('locked.md')]);
      assert.strictEqual(dh.calls.length, 1);
      const expected = t('dropBatchWarningJoin', {
        first: t('dropNotTextFile', { name: 'archive.bin' }),
        second: t('dropReadFailed', { name: 'locked.md' }),
      });
      assert.strictEqual(dh.calls[0].msg, expected);
      assert.deepStrictEqual({ ...dh.calls[0].opts }, { important: true });
    }

    // 5. Mixed batch with media (readable + oversized) + non-text + unreadable -> all warnings merged into one important toast
    {
      const dh = makeDropHarness({ lang });
      await dh.drop([
        makeReadable('note.md', 'body'),
        { name: 'photo.png', size: 100 },
        { name: 'huge.png', size: 20 * 1024 * 1024 + 1 },
        { name: 'archive.zip', size: 10 },
        makeUnreadable('locked.md'),
      ]);
      assert.strictEqual(dh.createdTabs.length, 1, `${lang}: readable text file must still open`);
      assert.strictEqual(dh.calls.length, 1, `${lang}: mixed media drop emits one combined important toast`);
      assert.deepStrictEqual({ ...dh.calls[0].opts }, { important: true });
      assert.ok(dh.calls[0].msg.includes(t('dropMediaWorkingImage', { name: 'photo.png' })));
      assert.ok(dh.calls[0].msg.includes(t('dropMediaTooLarge', { name: 'huge.png' })));
      assert.ok(dh.calls[0].msg.includes(t('dropNotTextFile', { name: 'archive.zip' })));
      assert.ok(dh.calls[0].msg.includes(t('dropReadFailed', { name: 'locked.md' })));
      dh.resolveMedia();
    }
  }
});
