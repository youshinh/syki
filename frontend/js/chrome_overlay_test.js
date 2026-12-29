// Tests for chrome_overlay.js: the geometry of the overlay bars (insets) and the auto-hide state machine, run against a fake document.
const assert = require('assert');
const { createMockClassList } = require('../../tests/helpers/mock_dom.js');
const CO = require('./chrome_overlay.js');

console.log('=== chrome_overlay.js ===');

// ---- a tiny fake document: classes, attributes, containment, listeners with their options ----
function makeDom() {
  let tick = 1000;
  const listeners = {};
  const observers = [];
  const timers = [];

  function el(name) {
    const attrs = new Map();
    const node = {
      name: name,
      children: [],
      classList: createMockClassList(),
      setAttribute: (k, v) => attrs.set(k, v),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      contains: (n) => n === node || node.children.some((c) => c === n || (c.contains && c.contains(n))),
      focused: 0,
      focus() { node.focused++; doc.activeElement = node; },
      disabled: false,
      offsetParent: {},
      pinned: new Set(), // selectors that "match" inside this node
      querySelector: (sel) => (node.pinned.has(sel) ? { sel: sel } : (node.byId && node.byId[sel]) || null),
      querySelectorAll: () => node.focusables || []
    };
    return node;
  }

  const header = el('header');
  const footer = el('status-bar');
  const editor = el('editor');
  const editor2 = el('editor-secondary');
  const preview = el('preview-pane');
  const preview2 = el('secondary-preview-pane');
  const gutter = el('line-numbers');
  const findInput = el('find-input');
  const tab = el('tab'); header.children.push(tab);
  const helpBtn = el('btn-help'); header.children.push(helpBtn);
  const chip = el('stat-gitsync'); footer.children.push(chip);
  header.focusables = [helpBtn];
  footer.focusables = [chip];
  header.byId = { '.tab-item.active, [role="tab"][aria-selected="true"]': tab };
  const message = el('stat-message'); footer.children.push(message);
  footer.byId = { '#stat-message': message };

  const doc = {
    body: el('body'),
    documentElement: el('html'),
    activeElement: editor,
    addEventListener(type, fn, opts) { (listeners[type] = listeners[type] || []).push({ fn: fn, opts: opts }); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((l) => l.fn !== fn); },
    getElementById(id) { return ({ header: header, 'status-bar': footer })[id] || null; },
    count() { return Object.keys(listeners).reduce((n, k) => n + listeners[k].length, 0); },
    types() { return Object.keys(listeners).filter((k) => listeners[k].length).sort(); },
    fire(type, props) {
      tick += 10;
      const e = Object.assign({ type: type, isTrusted: true, timeStamp: tick }, props);
      (listeners[type] || []).slice().forEach((l) => l.fn(e));
      return e;
    },
    advance(ms) { tick += ms; }
  };
  class FakeObserver {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this); }
    observe(t, cfg) { this.targets.push([t, cfg]); }
    disconnect() { this.disconnected = true; }
  }
  return { doc, header, footer, editor, editor2, preview, preview2, gutter, findInput, message, observers, timers, FakeObserver, helpBtn, chip, tab };
}

function setup(extra) {
  const d = makeDom();
  const noteFocus = [];
  const c = CO.create(Object.assign({
    doc: d.doc, win: { MutationObserver: d.FakeObserver },
    body: d.doc.body, header: d.header, footer: d.footer,
    isEditor: (n) => n === d.editor || n === d.editor2,
    scrollers: () => [d.editor, d.editor2, d.preview, d.preview2],
    focusNote: () => { noteFocus.push(1); d.editor.focus(); },
    setTimeout: (fn) => { d.timers.push(fn); return d.timers.length; }
  }, extra || {}));
  const faded = () => d.doc.body.classList.contains('chrome-faded');
  const runTimers = () => { while (d.timers.length) d.timers.shift()(); };
  return Object.assign({ c, faded, runTimers, noteFocus }, d);
}

// 1. Nothing listens until it is switched on, and nothing when it is switched off
{
  const s = setup();
  assert.strictEqual(s.c.listenerCount(), 0, 'created but not configured: no listener');
  assert.strictEqual(s.doc.count(), 0);
  s.c.configure({ autoHide: false });
  assert.strictEqual(s.doc.count(), 0, 'autoHide false: still no listener');
  s.doc.fire('input', { target: s.editor });
  assert.ok(!s.faded(), 'and typing hides nothing');
  s.c.configure({ autoHide: true });
  assert.deepStrictEqual(s.doc.types(), ['compositionstart', 'input', 'keydown', 'pointerdown', 'pointermove', 'scroll', 'wheel'], 'switched on: the writing / scrolling listeners, and the spot of the pointer');
  assert.strictEqual(s.c.listenerCount(), 7);
  assert.strictEqual(s.doc.count(), 7, 'the counter is the real number of listeners');
  s.c.configure({ autoHide: false });
  assert.strictEqual(s.doc.count(), 0, 'switched off again: all removed');
  assert.strictEqual(s.c.listenerCount(), 0);
  console.log('PASS: no listener unless auto-hide is on; switching it off removes them all.');
}

// 2. Typing hides the bars; the listeners swap; the mouse brings them back only after real travel from where it was
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('pointermove', { clientX: 100, clientY: 100 }); // seen while the bars are shown
  s.doc.fire('input', { target: s.editor });
  assert.ok(s.faded(), 'a trusted input in the editor hides the bars');
  assert.ok(s.c.isAway());
  assert.deepStrictEqual(s.doc.types(), ['focusout', 'pointerdown', 'pointermove'], 'while away only the pointer and the focus are listened to (typing costs nothing)');
  s.doc.fire('pointermove', { clientX: 100, clientY: 100 }); // the browser's own "same spot" move after a layout change
  assert.ok(s.faded(), 'a move that goes nowhere does nothing');
  s.doc.fire('pointermove', { clientX: 102, clientY: 101 });
  assert.ok(s.faded(), 'a tremble of 3px stays hidden');
  s.doc.fire('pointermove', { clientX: 103, clientY: 106 });
  assert.ok(!s.faded(), '9px away from where it was: the bars are back');
  assert.deepStrictEqual(s.doc.types(), ['compositionstart', 'input', 'keydown', 'pointerdown', 'pointermove', 'scroll', 'wheel'], 'and typing is listened to again');
  s.doc.fire('input', { target: s.editor });
  assert.ok(s.faded(), 'the next keystroke hides them again');
  s.doc.fire('pointermove', { clientX: 105, clientY: 106 });
  assert.ok(s.faded(), 'the anchor is where the pointer was when they came back (103, 106), not where it was before: 2px is nothing');
  s.doc.fire('pointermove', { clientX: 125, clientY: 106 });
  assert.ok(!s.faded());
  // a pointer that jumps in from far away after the bars are away: the spot noted is the old one
  s.doc.fire('pointermove', { clientX: 10, clientY: 10 });
  s.doc.fire('input', { target: s.editor });
  s.doc.fire('pointermove', { clientX: 500, clientY: 300 });
  assert.ok(!s.faded(), 'a real move from far away is enough at once (the mouseMoved a test sends before a click too)');
  // a pointer never seen: the first move is a real one
  const u = setup();
  u.c.configure({ autoHide: true });
  u.doc.fire('input', { target: u.editor });
  u.doc.fire('pointermove', { clientX: 40, clientY: 40 });
  assert.ok(!u.faded(), 'no spot noted yet (the first move since the page opened): the bars come back');
  // a touch (no moves before it) brings them back for the touch itself; the mouse button alone does not
  s.doc.fire('input', { target: s.editor });
  s.doc.fire('pointerdown', { target: s.editor, pointerType: 'mouse' });
  assert.ok(s.faded(), 'a mouse press that was not preceded by a move leaves them away (the pointer is on the text)');
  s.doc.fire('pointerdown', { target: s.editor, pointerType: 'touch' });
  assert.ok(!s.faded(), 'a touch brings them back');
  console.log('PASS: typing hides, the mouse (after the 6px dead zone from where it was) brings back, and the listeners swap.');
}

// 3. What does not hide the bars
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('input', { target: s.editor, isTrusted: false });
  assert.ok(!s.faded(), 'an input event made by script (an RPC write, a programmatic edit) does not');
  s.doc.fire('input', { target: s.findInput });
  assert.ok(!s.faded(), 'typing in the find box, the ask bar or a dialog is not typing in the note');
  s.doc.fire('keydown', { target: s.editor, key: 'Process' });
  assert.ok(!s.faded(), 'a Japanese IME key press alone (key "Process") is not typing yet');
  s.doc.fire('compositionstart', { target: s.editor });
  assert.ok(s.faded(), 'but the composition starting is');
  const t = setup();
  t.c.configure({ autoHide: true });
  t.doc.fire('compositionstart', { target: t.editor2, isTrusted: false });
  assert.ok(!t.faded(), 'a composition made by script does not');
  t.doc.fire('input', { target: t.editor2 });
  assert.ok(t.faded(), 'the second pane counts as the note');
  console.log('PASS: only a trusted input / composition in a note editor hides the bars.');
}

// 4. Scrolling hides them only when the person scrolled
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(!s.faded(), 'a scroll by script (switching tabs, a jump to a search hit) with no wheel / key / press before it');
  s.doc.fire('pointerdown', { target: s.tab });
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(!s.faded(), 'a press on a tab in the header, then the tab scrolling the note by script');
  s.doc.fire('keydown', { target: s.editor, key: 'n', ctrlKey: true });
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(!s.faded(), 'a shortcut (Ctrl+N) is not a scrolling key');
  s.doc.fire('wheel', { target: s.helpBtn });
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(!s.faded(), 'a wheel over the header does not scroll the note');
  s.doc.fire('wheel', { target: s.editor });
  s.doc.fire('scroll', { target: s.gutter });
  assert.ok(!s.faded(), 'the line numbers following the note are not a scroll of the note');
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(s.faded(), 'a wheel on the note, then the note scrolling');
  s.doc.fire('pointermove', { clientX: 50, clientY: 50 });
  assert.ok(!s.faded());

  s.doc.fire('wheel', { target: s.editor });
  s.doc.advance(CO.INTENT_MS + 50);
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(!s.faded(), 'a scroll more than 300ms after the wheel is not caused by it');

  s.doc.fire('keydown', { target: s.editor, key: 'PageDown' });
  s.doc.fire('scroll', { target: s.editor });
  assert.ok(s.faded(), 'PageDown, then the note scrolling');
  s.c.show();
  s.doc.fire('pointerdown', { target: s.preview.contains ? s.preview : s.preview });
  s.doc.fire('scroll', { target: s.preview });
  assert.ok(s.faded(), 'a press on the preview (or its scrollbar), then the preview scrolling');
  s.c.show();
  assert.ok(!s.faded(), 'show() brings them back');
  s.c.scrolled();
  assert.ok(s.faded(), 'scrolled(): an HTML page scrolled inside its iframe');
  console.log('PASS: a scroll hides the bars only after the person\'s wheel, navigation key or press on the text.');
}

// 5. What keeps the status bar (and a header menu) in view while the bars are away
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('input', { target: s.editor });
  assert.ok(!s.footer.hasAttribute('data-pin') && !s.header.hasAttribute('data-pin'), 'nothing to say: both away');
  assert.strictEqual(s.observers.length, 1, 'the watcher exists while away');
  const targets = s.observers[0].targets.map((t) => t[0].name);
  assert.deepStrictEqual(targets.sort(), ['header', 'stat-message', 'status-bar'], 'it watches the two bars and the message');
  s.footer.pinned.add('#stat-tasks:not(.hidden)');
  s.observers[0].cb([]);
  assert.ok(s.footer.hasAttribute('data-pin'), 'a running task pins the status bar');
  assert.ok(!s.header.hasAttribute('data-pin'));
  s.footer.pinned.delete('#stat-tasks:not(.hidden)');
  s.observers[0].cb([]);
  assert.ok(!s.footer.hasAttribute('data-pin'), 'and when it is done the bar goes');
  s.header.pinned.add('[aria-expanded="true"]');
  s.observers[0].cb([]);
  assert.ok(s.header.hasAttribute('data-pin'), 'an open menu pins the header');
  s.doc.fire('pointermove', { clientX: 60, clientY: 0 });
  assert.ok(!s.faded());
  assert.ok(s.observers[0].disconnected, 'back to shown: the watcher is gone');
  assert.ok(!s.header.hasAttribute('data-pin') && !s.footer.hasAttribute('data-pin'), 'and so are the pins');

  // pins that are already true when the bars go away
  const t = setup();
  t.footer.pinned.add('#stat-ai[aria-expanded="true"]');
  t.c.configure({ autoHide: true });
  t.doc.fire('input', { target: t.editor });
  assert.ok(t.footer.hasAttribute('data-pin'), 'the AI popover is open: the status bar is pinned from the start');

  // the list
  assert.deepStrictEqual(CO.FOOTER_PINS, [
    '#stat-message:not(:empty):not([data-quiet]):not([data-toast-active])',
    '#stat-llm-indicator:not(.hidden)',
    '#stat-tasks:not(.hidden)',
    '#stat-recording:not(.hidden)',
    '#stat-ai[aria-expanded="true"]',
    '#stat-overflow-btn[aria-expanded="true"]',
    '#stat-zoom[aria-expanded="true"]',
    '#stat-encoding[aria-expanded="true"]'
  ], 'the eight things the status bar says; a quiet message or toast-mirrored message is not one');
  // status overflow popover open pins the footer
  const ov = setup();
  ov.footer.pinned.add('#stat-overflow-btn[aria-expanded="true"]');
  ov.c.configure({ autoHide: true });
  ov.doc.fire('input', { target: ov.editor });
  assert.ok(ov.footer.hasAttribute('data-pin'), 'the status overflow popover is open: the status bar is pinned');
  console.log('PASS: the status bar and the header stay while they have something to say; the watcher exists only while away.');
}

// 6. Focus
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('input', { target: s.editor });
  s.doc.activeElement = s.findInput;
  s.doc.fire('focusout', { target: s.editor });
  assert.ok(s.faded(), 'the check waits for the focus change to settle');
  s.runTimers();
  assert.ok(!s.faded(), 'focus went to something that is not a note editor: the bars are back');

  s.doc.fire('input', { target: s.editor });
  s.doc.activeElement = s.editor2;
  s.doc.fire('focusout', { target: s.editor });
  s.runTimers();
  assert.ok(s.faded(), 'moving to the other pane does not bring them back');

  s.doc.activeElement = s.editor2;
  s.doc.fire('focusout', { target: s.editor2 }); // the window lost focus: the editor is still the active element
  s.runTimers();
  assert.ok(s.faded(), 'the window losing focus (the editor stays the active element) does not');
  s.doc.fire('focusout', { target: s.findInput });
  s.runTimers();
  assert.ok(s.faded(), 'only the note editors count');
  console.log('PASS: focus leaving the note brings the bars back, a move between panes or a window blur does not.');
}

// 7. F6 goes round the note, the header and the status bar; Esc comes back
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('input', { target: s.editor });
  s.doc.activeElement = s.editor;
  assert.strictEqual(s.c.focusBar(1), 'header');
  assert.ok(!s.faded(), 'the bars come back for it');
  assert.strictEqual(s.helpBtn.focused, 1, 'the first control of the header takes the focus');
  assert.ok(s.c.focusInBar());
  assert.strictEqual(s.c.focusBar(1), 'footer');
  assert.strictEqual(s.chip.focused, 1);
  assert.strictEqual(s.c.focusBar(1), 'note');
  assert.strictEqual(s.noteFocus.length, 1);
  assert.ok(!s.c.focusInBar());
  assert.strictEqual(s.c.focusBar(-1), 'footer', 'Shift+F6 goes the other way round');
  assert.strictEqual(s.c.focusBar(-1), 'header');
  assert.strictEqual(s.c.focusBar(-1), 'note');
  s.c.focusBar(1);
  assert.strictEqual(s.c.leaveBar(), true, 'Esc in a bar');
  assert.strictEqual(s.noteFocus.length, 3, 'puts the focus back in the note');
  assert.strictEqual(s.c.leaveBar(), false, 'and Esc in the note is not for the bars');
  // a bar with nothing focusable is skipped, and so is a control that does not take the focus
  const t = setup();
  t.header.focusables = []; t.header.byId = {};
  t.doc.activeElement = t.editor;
  assert.strictEqual(t.c.focusBar(1), 'footer', 'an empty header is skipped');
  const u = setup();
  u.helpBtn.focus = function () { u.helpBtn.focused++; }; // a control that refuses the focus (not focusable)
  u.doc.activeElement = u.editor;
  assert.strictEqual(u.c.focusBar(1), 'footer', 'a header whose controls cannot take the focus is skipped too');
  console.log('PASS: F6 / Shift+F6 go round the note, the header and the status bar; Esc comes back.');
}

// 7b. F6 stops at the strips of the index tabs, between the header and the status bar (docs/design/v2-plan-P3.md)
{
  // a strip is a node with a roving tab stop (the selected tab, found by [tabindex="0"]) and a foot button; a hidden one cannot take the focus
  const stripNode = (dom, name, side, opts) => {
    const strip = (function () {
      const node = { name: name, children: [], focused: 0, disabled: false, offsetParent: {}, pinned: new Set(), byId: {}, attrs: { 'data-side': side } };
      node.classList = { add() {}, remove() {}, contains: () => false };
      node.setAttribute = (k, v) => { node.attrs[k] = v; };
      node.getAttribute = (k) => (k in node.attrs ? node.attrs[k] : null);
      node.hasAttribute = (k) => k in node.attrs;
      node.contains = (n) => n === node || node.children.some((c) => c === n);
      node.focus = () => {};
      node.querySelector = () => null;
      return node;
    })();
    const row = { name: name + '-tab', focused: 0, disabled: false, offsetParent: {}, focus() { if (opts && opts.refuses) return; row.focused++; dom.doc.activeElement = row; } };
    strip.children.push(row);
    strip.querySelectorAll = () => [row];
    return { strip, row };
  };
  const s = setup();
  const left = stripNode(s, 'left', 'left');
  const right = stripNode(s, 'right', 'right');
  let present = [left.strip];
  const c = CO.create({
    doc: s.doc, win: { MutationObserver: s.FakeObserver }, body: s.doc.body, header: s.header, footer: s.footer,
    isEditor: (n) => n === s.editor, scrollers: () => [s.editor],
    focusNote: () => { s.noteFocus.push(1); s.editor.focus(); },
    strips: () => present,
    setTimeout: (fn) => { s.timers.push(fn); return s.timers.length; }
  });
  s.doc.activeElement = s.editor;
  assert.strictEqual(c.focusBar(1), 'header');
  assert.strictEqual(c.focusBar(1), 'strip-left', 'F6 from the header stops at the strip of the left page');
  assert.strictEqual(left.row.focused, 1, 'on its roving tab stop (the selected tab)');
  assert.ok(c.focusInBar(), 'and the focus is in a bar for Esc');
  assert.strictEqual(c.focusBar(1), 'footer', 'then the status bar');
  assert.strictEqual(c.focusBar(1), 'note');
  assert.strictEqual(c.focusBar(-1), 'footer', 'Shift+F6 goes back the same way');
  assert.strictEqual(c.focusBar(-1), 'strip-left');
  assert.strictEqual(c.focusBar(-1), 'header');
  assert.strictEqual(c.focusBar(-1), 'note');
  c.focusBar(1); c.focusBar(1); // the strip
  assert.strictEqual(c.leaveBar(), true, 'Esc in a strip takes the focus back to the note');
  assert.strictEqual(s.noteFocus.length, 3, 'the round came back to the note twice, and Esc is the third');
  // two pages: the left strip, then the right one
  present = [left.strip, right.strip];
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1, 1, 1].map(() => c.focusBar(1)), ['header', 'strip-left', 'strip-right', 'footer', 'note']);
  assert.deepStrictEqual([1, 1, 1, 1, 1].map(() => c.focusBar(-1)), ['footer', 'strip-right', 'strip-left', 'header', 'note']);
  // the divider between two pages is a stop of its own after the strips (the editors keep Tab, so F6 is how the keyboard gets to it): a node that
  // is itself the tab stop, with nothing inside it, named by its data-stop
  const dividerNode = (shown) => {
    const node = { focused: 0, disabled: false, offsetParent: shown ? {} : null, attrs: { tabindex: '0', 'data-stop': 'divider' } };
    node.getAttribute = (k) => (k in node.attrs ? node.attrs[k] : null);
    node.contains = (n) => n === node;
    node.querySelectorAll = () => [];
    node.focus = () => { node.focused++; s.doc.activeElement = node; };
    return node;
  };
  const divider = dividerNode(true);
  present = [left.strip, right.strip, divider];
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1, 1, 1, 1].map(() => c.focusBar(1)), ['header', 'strip-left', 'strip-right', 'divider', 'footer', 'note'], 'F6 reaches the divider after the strips');
  assert.strictEqual(divider.focused, 1, 'and puts the focus on the divider itself');
  assert.deepStrictEqual([1, 1, 1, 1, 1, 1].map(() => c.focusBar(-1)), ['footer', 'divider', 'strip-right', 'strip-left', 'header', 'note'], 'Shift+F6 the other way');
  c.focusBar(1); c.focusBar(1); c.focusBar(1); c.focusBar(1); // header, left, right, divider
  assert.strictEqual(s.doc.activeElement, divider);
  assert.ok(c.focusInBar(), 'the focus on the divider counts as being in a bar (the bars stay up)');
  assert.strictEqual(c.leaveBar(), true, 'Esc on the divider takes the focus back to the note');
  present = [left.strip, divider];
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1, 1].map(() => c.focusBar(1)), ['header', 'strip-left', 'divider', 'footer'], 'the divider does not need the right strip to be there');
  present = [left.strip, dividerNode(false)];
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1, 1].map(() => c.focusBar(1)), ['header', 'strip-left', 'footer', 'note'], 'a divider that is not on screen (one page) is passed over');
  const unnamed = dividerNode(true);
  unnamed.attrs = { tabindex: '0' };
  present = [unnamed];
  s.doc.activeElement = s.editor;
  assert.strictEqual(c.focusBar(1), 'header');
  assert.strictEqual(c.focusBar(1), 'strip', 'a stop with no name is just a strip');
  // a strip that is not there (the preview alone: no element, or a hidden one that cannot take the focus) is passed over
  present = [];
  assert.deepStrictEqual([1, 1, 1].map(() => c.focusBar(1)), ['header', 'footer', 'note'], 'no strip: the old round');
  const hidden = stripNode(s, 'hidden', 'left', { refuses: true });
  present = [hidden.strip];
  assert.deepStrictEqual([1, 1, 1].map(() => c.focusBar(1)), ['header', 'footer', 'note'], 'a strip that refuses the focus (Zen mode, no strip in this view) is skipped');
  present = [null, undefined];
  assert.strictEqual(c.focusBar(1), 'header', 'and so are missing elements');
  // without the option at all it is the old round
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1].map(() => s.c.focusBar(1)), ['header', 'footer', 'note']);
  console.log('PASS: F6 / Shift+F6 stop at the strips of the index tabs (left page, then right page) between the header and the status bar; a strip that cannot take the focus is skipped; Esc leaves a strip.');
}

// 8. Switching off while the bars are away brings them back
{
  const s = setup();
  s.c.configure({ autoHide: true });
  s.doc.fire('input', { target: s.editor });
  s.c.configure({ autoHide: false });
  assert.ok(!s.faded());
  assert.strictEqual(s.doc.count(), 0);
  assert.strictEqual(s.c.listenerCount(), 0);
  assert.ok(s.observers[0].disconnected);
  s.c.away();
  assert.ok(!s.faded(), 'with auto-hide off, away() does nothing');
  console.log('PASS: switching auto-hide off while away shows the bars and removes everything.');
}

// 9. Pure helpers
{
  assert.strictEqual(CO.movedFar(null, 5, 5), false);
  assert.strictEqual(CO.movedFar({ x: 10, y: 10 }, 13, 12), false);
  assert.strictEqual(CO.movedFar({ x: 10, y: 10 }, 13, 13), true, '|dx| + |dy| = 6 counts');
  assert.strictEqual(CO.movedFar({ x: 10, y: 10 }, 10, 10, 0), true);
  for (const key of ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']) assert.strictEqual(CO.isNavigationKey({ key: key }), true, key);
  assert.strictEqual(CO.isNavigationKey({ key: 'End', ctrlKey: true }), true, 'Ctrl+End');
  assert.strictEqual(CO.isNavigationKey({ key: 'ArrowDown', ctrlKey: true }), false, 'Ctrl+Down is not scrolling by itself');
  assert.strictEqual(CO.isNavigationKey({ key: 'ArrowUp', altKey: true }), false, 'Alt+Up moves a line');
  assert.strictEqual(CO.isNavigationKey({ key: 'a' }), false);
  assert.strictEqual(CO.isNavigationKey({ key: 'PageDown', metaKey: true }), false);
  console.log('PASS: the dead zone and the navigation keys.');
}

// 10. insets: how much of the box the bars cover
{
  const box = (top, bottom) => ({ top: top, bottom: bottom });
  assert.deepStrictEqual(CO.coverage(box(0, 720), box(0, 38), box(696, 720)), { top: 38, bottom: 24 }, 'the first pane: under both bars');
  assert.deepStrictEqual(CO.coverage(box(70, 720), box(0, 38), box(696, 720)), { top: 0, bottom: 24 }, 'the second pane starts below its own strip: only the status bar');
  assert.deepStrictEqual(CO.coverage(box(0, 720), box(0, 0), box(720, 720)), { top: 0, bottom: 0 }, 'Zen mode: the bars have no height');
  assert.deepStrictEqual(CO.coverage(box(38, 696), box(0, 38), box(696, 720)), { top: 0, bottom: 0 }, 'a box between the bars (the bars not floating)');
  assert.deepStrictEqual(CO.coverage(null, box(0, 38), box(696, 720)), { top: 0, bottom: 0 });
  assert.deepStrictEqual(CO.coverage(box(0, 10), box(0, 38), box(696, 720)), { top: 10, bottom: 0 }, 'never more than the box itself');
  const rect = (r) => ({ getBoundingClientRect: () => r });
  const doc = { getElementById: (id) => (id === 'header' ? rect(box(0, 38)) : id === 'status-bar' ? rect(box(696, 720)) : null) };
  assert.deepStrictEqual(CO.insets(rect(box(0, 720)), doc), { top: 38, bottom: 24 });
  assert.deepStrictEqual(CO.insets(rect(box(0, 720)), { getElementById: () => null }), { top: 0, bottom: 0 }, 'a page without the bars');
  assert.deepStrictEqual(CO.insets(null, doc), { top: 0, bottom: 0 }, 'no element');
  assert.deepStrictEqual(CO.insets({ getBoundingClientRect() { throw new Error('boom'); } }, doc), { top: 0, bottom: 0 }, 'never throws');
  console.log('PASS: insets are read from where the bars are.');
}


// ---- Zen mode (P2b): the same away state, for good, with a narrow way back ----------------------------------------------------------------

// A harness with timers that know their delay and can be cancelled, a window 720 tall, and bars that have a place (header 0-38, status 696-720).
function setupZen(extra) {
  const d = makeDom();
  const noteFocus = [];
  const timers = [];
  d.header.getBoundingClientRect = () => ({ top: 0, bottom: 38, left: 0, right: 1050 });
  d.footer.getBoundingClientRect = () => ({ top: 696, bottom: 720, left: 0, right: 1050 });
  const c = CO.create(Object.assign({
    doc: d.doc, win: { MutationObserver: d.FakeObserver, innerHeight: 720 },
    body: d.doc.body, header: d.header, footer: d.footer,
    isEditor: (n) => n === d.editor || n === d.editor2,
    scrollers: () => [d.editor, d.editor2, d.preview, d.preview2],
    focusNote: () => { noteFocus.push(1); d.editor.focus(); },
    setTimeout: (fn, ms) => { const t = { fn: fn, ms: ms, live: true }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; }
  }, extra || {}));
  const faded = () => d.doc.body.classList.contains('chrome-faded');
  const live = (ms) => timers.filter((t) => t.live && (ms === undefined || t.ms === ms));
  const fire = (ms) => { const t = live(ms)[0]; assert.ok(t, 'a timer of ' + ms + ' ms is waiting'); t.live = false; t.fn(); };
  const move = (y, x) => d.doc.fire('pointermove', { clientX: x === undefined ? 500 : x, clientY: y });
  const pinned = (bar) => bar.hasAttribute('data-pin');
  return Object.assign({ c, faded, live, fire, move, pinned, noteFocus, timers }, d);
}

// Z1. The pure helper and the constants the owner decided
{
  assert.strictEqual(CO.HOT_ZONE, 6, 'a 6px band');
  assert.strictEqual(CO.HOT_DWELL_MS, 150, 'the pointer has to stay 150 ms');
  assert.strictEqual(CO.HOT_LEAVE_MS, 700, 'and the bar goes 700 ms after the pointer left it');
  assert.strictEqual(CO.hotZoneOf(0, 720), 'top');
  assert.strictEqual(CO.hotZoneOf(5, 720), 'top');
  assert.strictEqual(CO.hotZoneOf(6, 720), null, 'the band is 6px: rows 0 to 5');
  assert.strictEqual(CO.hotZoneOf(300, 720), null);
  assert.strictEqual(CO.hotZoneOf(713, 720), null);
  assert.strictEqual(CO.hotZoneOf(714, 720), 'bottom');
  assert.strictEqual(CO.hotZoneOf(719, 720), 'bottom');
  assert.strictEqual(CO.hotZoneOf(-1, 720), null, 'above the window');
  assert.strictEqual(CO.hotZoneOf(100, 0), null, 'a window of no height has no bottom');
  assert.strictEqual(CO.hotZoneOf(undefined, 720), null);
  assert.deepStrictEqual(CO.ZEN_FOOTER_PINS, [
    '#stat-message[data-important]:not(:empty):not([data-toast-active])',
    '#stat-recording:not(.hidden)',
    '#stat-ai[aria-expanded="true"]',
    '#stat-overflow-btn[aria-expanded="true"]',
    '#stat-zoom[aria-expanded="true"]',
    '#stat-encoding[aria-expanded="true"]'
  ], 'in Zen mode only a non-toast failure, a recording and an open status popover keep the status bar');
  console.log('PASS: the hot zone is the 6px band at the top and the bottom; 150 ms, 700 ms; the Zen pins.');
}

// Z2. Entering Zen mode: away for good, only the Zen listeners, with or without auto-hide
for (const autoHide of [true, false]) {
  const s = setupZen();
  s.c.configure({ autoHide: autoHide });
  s.c.setZen(true);
  assert.ok(s.c.isZen());
  assert.ok(s.faded(), 'Zen mode: the bars are away (autoHide ' + autoHide + ')');
  assert.deepStrictEqual(s.doc.types(), ['pointermove', 'pointerout'], 'only the pointer is listened to: nothing about typing or scrolling');
  assert.strictEqual(s.c.listenerCount(), 2);
  assert.strictEqual(s.live().length, 0, 'no timer exists until the pointer is at an edge');
  s.doc.fire('input', { target: s.editor });
  s.move(300); s.move(320, 700); s.move(100, 10);
  assert.ok(s.faded() && !s.pinned(s.header) && !s.pinned(s.footer), 'moving the mouse about does not bring the bars back');
  s.c.show();
  assert.ok(s.faded(), 'show() (what the screenshot tool calls) does not leave Zen mode');
  s.c.scrolled(); s.c.away();
  assert.ok(s.faded());
  s.c.configure({ autoHide: !autoHide });
  assert.ok(s.faded() && s.c.isZen(), 'switching auto-hide in Zen mode changes nothing on screen');
  assert.deepStrictEqual(s.doc.types(), ['pointermove', 'pointerout'], 'and adds no listener');
  s.c.setZen(false);
  assert.ok(!s.c.isZen());
  assert.ok(!s.faded(), 'leaving Zen mode brings the bars back');
  assert.strictEqual(s.doc.count(), !autoHide ? 7 : 0, 'and the listeners follow the (switched) auto-hide setting: ' + s.doc.types().join());
  s.c.setZen(false);
  assert.ok(!s.faded(), 'leaving twice is nothing');
}
console.log('PASS: Zen mode keeps the bars away whatever the mouse does, with or without auto-hide; leaving it restores the setting.');

// Z3. The top edge: 150 ms in the band calls the header only; it stays while the pointer is on it, goes 700 ms after it left
{
  const s = setupZen();
  s.c.setZen(true);
  s.move(2);
  assert.strictEqual(s.live(150).length, 1, 'the pointer reached the band: a dwell timer starts');
  assert.ok(!s.pinned(s.header), 'not yet');
  s.move(3, 520);
  assert.strictEqual(s.live(150).length, 1, 'moving inside the band does not start it again');
  s.fire(150);
  assert.ok(s.pinned(s.header) && !s.pinned(s.footer), 'the header is called back, the status bar is not');
  assert.ok(s.faded(), 'the class stays: the bar shows by its pin, as a bar with something to say does');
  s.move(20);
  assert.strictEqual(s.live(700).length, 0, 'on the header (below the band, above its bottom edge): it stays');
  s.move(37);
  assert.strictEqual(s.live(700).length, 0);
  s.move(40);
  assert.strictEqual(s.live(700).length, 1, 'off the header: it will go in 700 ms');
  s.move(2);
  assert.strictEqual(s.live(700).length, 0, 'back in the band before that: the goodbye is cancelled');
  s.move(300);
  assert.strictEqual(s.live(700).length, 1);
  s.move(310, 200);
  assert.strictEqual(s.live(700).length, 1, 'one goodbye timer, not one per move');
  s.fire(700);
  assert.ok(!s.pinned(s.header), '700 ms later the header goes');
  assert.strictEqual(s.live().length, 0, 'and no timer is left');
  assert.deepStrictEqual(s.doc.types(), ['pointermove', 'pointerout'], 'still only the Zen listeners');
  console.log('PASS: Zen: 150 ms at the top edge calls the header; it stays while the pointer is on it and goes 700 ms after.');
}

// Z4. A pass through the band is nothing; the bottom edge calls the status bar, not the header
{
  const s = setupZen();
  s.c.setZen(true);
  s.move(1);
  s.move(200);
  assert.strictEqual(s.live(150).length, 0, 'the pointer left the band before 150 ms: the dwell timer is cancelled');
  s.timers.forEach((t) => { if (t.live) { t.live = false; t.fn(); } });
  assert.ok(!s.pinned(s.header) && !s.pinned(s.footer), 'nothing was called');
  s.move(717);
  s.fire(150);
  assert.ok(s.pinned(s.footer) && !s.pinned(s.header), 'the bottom edge calls the status bar only');
  s.move(710);
  assert.strictEqual(s.live(700).length, 0, 'on the status bar: it stays');
  s.move(690);
  assert.strictEqual(s.live(700).length, 1);
  s.fire(700);
  assert.ok(!s.pinned(s.footer));
  // both edges in turn
  s.move(0); s.fire(150);
  s.move(719);
  s.fire(150);
  assert.ok(s.pinned(s.header) && s.pinned(s.footer), 'each edge calls its own bar');
  console.log('PASS: Zen: a pass through the band calls nothing; the bottom edge calls the status bar.');
}

// Z5. The pointer leaving the window; only a pointer the browser really made counts
{
  const s = setupZen();
  s.c.setZen(true);
  s.move(2);
  s.doc.fire('pointerout', { relatedTarget: null });
  assert.strictEqual(s.live(150).length, 0, 'out of the window before 150 ms: nothing is called');
  s.move(2); s.fire(150);
  assert.ok(s.pinned(s.header));
  s.doc.fire('pointerout', { relatedTarget: { nodeName: 'DIV' } });
  assert.strictEqual(s.live(700).length, 0, 'moving from one element to another is not leaving');
  s.doc.fire('pointerout', { relatedTarget: null });
  assert.strictEqual(s.live(700).length, 1, 'leaving the window starts the goodbye');
  s.fire(700);
  assert.ok(!s.pinned(s.header));
  s.doc.fire('pointermove', { clientX: 5, clientY: 1, isTrusted: false });
  assert.strictEqual(s.live().length, 0, "a pointer move made by script is not the person's");
  console.log("PASS: Zen: leaving the window starts the goodbye; a script's pointer is ignored.");
}

// Z6. What calls the status bar in Zen mode: a failure, a recording, its popover; not a message, a task, the AI indicator
{
  const s = setupZen();
  s.c.setZen(true);
  assert.strictEqual(s.observers.length, 1, 'the watcher exists in Zen mode');
  const targets = s.observers[0].targets.map((t) => t[0].name).sort();
  assert.deepStrictEqual(targets, ['header', 'stat-message', 'status-bar'], 'it watches the two bars and the message');
  const attrs = s.observers[0].targets.find((t) => t[0].name === 'status-bar')[1].attributeFilter;
  assert.ok(attrs.includes('data-important'), 'and the failure mark');
  assert.ok(attrs.includes('data-toast-active'), 'and the floating-toast active mark');
  const sync = () => s.observers[0].cb([]);
  for (const sel of ['#stat-message:not(:empty):not([data-quiet]):not([data-toast-active])', '#stat-llm-indicator:not(.hidden)', '#stat-tasks:not(.hidden)']) {
    s.footer.pinned.add(sel); sync();
    assert.ok(!s.pinned(s.footer), 'in Zen mode this does not call the status bar: ' + sel);
    s.footer.pinned.delete(sel);
  }
  for (const sel of ['#stat-message[data-important]:not(:empty):not([data-toast-active])', '#stat-recording:not(.hidden)', '#stat-ai[aria-expanded="true"]']) {
    s.footer.pinned.add(sel); sync();
    assert.ok(s.pinned(s.footer), 'in Zen mode this calls the status bar: ' + sel);
    s.footer.pinned.delete(sel); sync();
    assert.ok(!s.pinned(s.footer), 'and it goes with it: ' + sel);
  }
  s.header.pinned.add('[aria-expanded="true"]'); sync();
  assert.ok(s.pinned(s.header), 'an open menu of the header keeps the header');
  s.header.pinned.delete('[aria-expanded="true"]'); sync();
  assert.ok(!s.pinned(s.header));
  // a failure that is already there when Zen mode starts
  const t = setupZen();
  t.footer.pinned.add('#stat-message[data-important]:not(:empty):not([data-toast-active])');
  t.c.setZen(true);
  assert.ok(t.pinned(t.footer), 'a failure on the status line when Zen mode starts is not hidden');
  // outside Zen mode the ordinary pins are back
  t.footer.pinned.delete('#stat-message[data-important]:not(:empty):not([data-toast-active])');
  t.footer.pinned.add('#stat-tasks:not(.hidden)');
  t.c.configure({ autoHide: true });
  t.c.setZen(false);
  t.doc.fire('input', { target: t.editor });
  assert.ok(t.pinned(t.footer), 'out of Zen mode a running task keeps the status bar again');
  console.log('PASS: Zen: a failure, a recording and the open popover call the status bar; a message, a task and the AI indicator do not.');
}

// Z7. Entering Zen from the "away" state of auto-hide swaps the listeners, and leaving brings the shown state back
{
  const s = setupZen();
  s.c.configure({ autoHide: true });
  s.doc.fire('input', { target: s.editor });
  assert.deepStrictEqual(s.doc.types(), ['focusout', 'pointerdown', 'pointermove']);
  s.c.setZen(true);
  assert.deepStrictEqual(s.doc.types(), ['pointermove', 'pointerout'], 'the mouse-brings-it-back listeners are gone');
  s.move(300); s.move(380, 800);
  assert.ok(s.faded(), 'the mouse does not bring the bars back');
  s.doc.fire('pointerdown', { target: s.editor, pointerType: 'touch' });
  assert.ok(s.faded(), 'nor a touch');
  s.c.setZen(false);
  assert.ok(!s.faded());
  assert.deepStrictEqual(s.doc.types(), ['compositionstart', 'input', 'keydown', 'pointerdown', 'pointermove', 'scroll', 'wheel'], 'auto-hide listens again');
  s.doc.fire('input', { target: s.editor });
  assert.ok(s.faded(), 'and the next keystroke hides the bars as before');
  console.log('PASS: Zen from the away state and back to the shown state.');
}

// Z8. Leaving Zen mode cancels the timers and clears what Zen called back
{
  const s = setupZen();
  s.c.setZen(true);
  s.move(2); s.fire(150);
  s.move(300);
  assert.strictEqual(s.live(700).length, 1, 'the goodbye is waiting');
  s.c.setZen(false);
  assert.strictEqual(s.live().length, 0, 'no timer survives Zen mode');
  assert.ok(!s.pinned(s.header) && !s.pinned(s.footer), 'no pin survives it');
  assert.ok(s.observers[0].disconnected, 'and the watcher is gone');
  assert.strictEqual(s.doc.count(), 0, 'no listener (auto-hide was never on)');
  s.c.setZen(true);
  assert.ok(!s.pinned(s.header), 'a bar that was called back in the last Zen session is not still called back in the next');
  s.move(2);
  assert.strictEqual(s.live(150).length, 1, 'a dwell timer is waiting');
  s.c.setZen(false);
  assert.strictEqual(s.live().length, 0, 'a dwell timer is cancelled with it too');
  s.c.setZen(true);
  s.move(2); s.fire(150);
  assert.ok(s.pinned(s.header));
  s.c.setZen(false);
  s.c.setZen(true);
  assert.ok(!s.pinned(s.header) && !s.pinned(s.footer), 'the bar called back before is not called back by the next Zen mode');
  s.move(2);
  s.fire(150);
  assert.ok(s.pinned(s.header), 'and the edge still works the second time');
  console.log('PASS: leaving Zen mode leaves no timer, no pin, no watcher.');
}

// Z9. F6 and Esc in Zen mode: focus in a bar shows it (CSS :focus-within), nothing takes the class off
{
  const s = setupZen();
  s.c.setZen(true);
  s.doc.activeElement = s.editor;
  assert.strictEqual(s.c.focusBar(1), 'header');
  assert.strictEqual(s.helpBtn.focused, 1);
  assert.ok(s.faded(), 'the class stays: it is :focus-within that shows the header');
  assert.ok(s.c.focusInBar());
  assert.strictEqual(s.c.focusBar(1), 'footer');
  assert.strictEqual(s.c.focusBar(1), 'note');
  s.c.focusBar(1);
  assert.strictEqual(s.c.leaveBar(), true, 'Esc in a bar goes back to the note');
  assert.ok(s.c.isZen() && s.faded(), 'and does not leave Zen mode');
  console.log('PASS: F6 goes round in Zen mode; the bar shows by focus, the class stays.');
}

// Z10. Without a body (a page without the bars) Zen is nothing
{
  const c = CO.create({ doc: { addEventListener() {}, removeEventListener() {}, getElementById() { return null; }, body: null }, body: null });
  c.setZen(true);
  assert.strictEqual(c.isZen(), false);
  console.log('PASS: no body, no Zen.');
}

// Z11. Top tabs (body.tabs-top) in Zen mode: unified top-edge hover-peek, combined peekEdge.top, menu pin, and stale-pin cleanup
{
  const attrs = new Map();
  const topTabs = {
    name: 'tab-index-left',
    setAttribute: (k, v) => attrs.set(k, v),
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
    getBoundingClientRect: () => ({ top: 38, bottom: 72, left: 0, right: 1050 })
  };
  const s = setupZen({ topTabs });
  s.doc.body.classList.add('tabs-top');
  s.c.setZen(true);
  assert.ok(!s.pinned(s.header) && !s.pinned(topTabs), 'entering Zen mode with tabs-top leaves both header and top tabs unpinned');

  // Top-edge dwell pins both #header and #tab-index-left and extends peekEdge.top to 72px
  s.move(2);
  s.fire(150);
  assert.ok(s.pinned(s.header) && s.pinned(topTabs), 'top-edge peek pins both #header and #tab-index-left');
  s.move(50);
  assert.strictEqual(s.live(700).length, 0, 'pointer over #tab-index-left (y=50 < 72) keeps both bars pinned');
  s.move(71);
  assert.strictEqual(s.live(700).length, 0, 'pointer at bottom edge of #tab-index-left (y=71 < 72) stays pinned');
  s.move(72);
  assert.strictEqual(s.live(700).length, 1, 'pointer below #tab-index-left (y=72) starts the goodbye timer');
  s.move(50);
  assert.strictEqual(s.live(700).length, 0, 'moving back onto #tab-index-left cancels the goodbye timer');
  s.move(200);
  s.fire(700);
  assert.ok(!s.pinned(s.header) && !s.pinned(topTabs), 'after HOT_LEAVE_MS both #header and #tab-index-left unpin');

  // Opening a header menu in Zen mode pins both #header and #tab-index-left under tabs-top
  s.header.pinned.add('[aria-expanded="true"]');
  s.observers[0].cb([]);
  assert.ok(s.pinned(s.header) && s.pinned(topTabs), 'open header menu keeps both #header and #tab-index-left pinned in Zen tabs-top');
  s.header.pinned.delete('[aria-expanded="true"]');
  s.observers[0].cb([]);
  assert.ok(!s.pinned(s.header) && !s.pinned(topTabs), 'closing header menu unpins both');

  // Toggling tabs-top off while Zen peek is active clears stale data-pin on #tab-index-left and shrinks peekEdge.top to #header
  s.move(2);
  s.fire(150);
  assert.ok(s.pinned(s.header) && s.pinned(topTabs));
  s.doc.body.classList.remove('tabs-top');
  s.observers[0].cb([]);
  assert.ok(s.pinned(s.header) && !s.pinned(topTabs), 'toggling tabs-top off clears stale data-pin on #tab-index-left immediately');
  s.move(50);
  assert.strictEqual(s.live(700).length, 1, 'with tabs-top off, y=50 is below header (38px) and starts the goodbye timer');
  s.fire(700);
  assert.ok(!s.pinned(s.header) && !s.pinned(topTabs));

  // Default side-strip Zen mode (without tabs-top) never pins #tab-index-left
  s.move(2);
  s.fire(150);
  assert.ok(s.pinned(s.header) && !s.pinned(topTabs), 'without tabs-top, top-edge peek pins only #header');

  // Leaving Zen mode clears pin on #tab-index-left when tabs-top is active
  s.doc.body.classList.add('tabs-top');
  s.observers[0].cb([]);
  assert.ok(s.pinned(topTabs));
  s.c.setZen(false);
  assert.ok(!s.pinned(s.header) && !s.pinned(topTabs), 'leaving Zen mode clears data-pin on #tab-index-left');
  console.log('PASS: Zen tabs-top: unified top-edge peek, combined peekEdge.top, menu pin, and stale-pin cleanup.');
}

// Z12. Live --ov-live-top custom property in Zen mode: hover-peek, menu-pin, focus-within/F6/Escape, tabs-top toggle, resize, and Zen exit cleanup
{
  const rootProps = new Map();
  const winListeners = {};
  const win = {
    innerHeight: 720,
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener(type, fn) { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
    fire(type, evt) { (winListeners[type] || []).slice().forEach((fn) => fn(evt || {})); },
    listenerCount() { return Object.keys(winListeners).reduce((n, k) => n + winListeners[k].length, 0); }
  };

  const tabAttrs = new Map();
  let topTabsBottom = 72;
  let headerBottom = 38;
  const topTabBtn = { name: 'top-tab-btn', focused: 0, disabled: false, offsetParent: {} };
  const topTabs = {
    name: 'tab-index-left',
    setAttribute: (k, v) => tabAttrs.set(k, v),
    hasAttribute: (k) => tabAttrs.has(k),
    removeAttribute: (k) => tabAttrs.delete(k),
    contains: (n) => n === topTabs || n === topTabBtn,
    querySelectorAll: () => [topTabBtn],
    getBoundingClientRect: () => ({ top: headerBottom, bottom: topTabsBottom, left: 0, right: 1050 })
  };

  const d = makeDom();
  d.doc.documentElement.style = {
    setProperty(k, v) { rootProps.set(k, v); },
    getPropertyValue(k) { return rootProps.get(k) || ''; }
  };
  d.header.getBoundingClientRect = () => ({ top: 0, bottom: headerBottom, left: 0, right: 1050 });
  d.footer.getBoundingClientRect = () => ({ top: 696, bottom: 720, left: 0, right: 1050 });
  topTabBtn.focus = () => { topTabBtn.focused++; d.doc.activeElement = topTabBtn; };

  const timers = [];
  const c = CO.create({
    doc: d.doc,
    win: Object.assign(win, { MutationObserver: d.FakeObserver }),
    body: d.doc.body,
    header: d.header,
    footer: d.footer,
    topTabs: topTabs,
    isEditor: (n) => n === d.editor,
    scrollers: () => [d.editor],
    focusNote: () => { d.editor.focus(); },
    strips: () => [topTabs],
    setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; }
  });
  const live = (ms) => timers.filter((t) => t.live && (ms === undefined || t.ms === ms));
  const fire = (ms) => { const t = live(ms)[0]; assert.ok(t, 'expected timer ' + ms); t.live = false; t.fn(); };
  const move = (y) => d.doc.fire('pointermove', { clientX: 500, clientY: y });
  const liveTop = () => rootProps.get('--ov-live-top');

  assert.strictEqual(CO.LIVE_TOP_PROP, '--ov-live-top', 'exports LIVE_TOP_PROP');
  assert.strictEqual(win.listenerCount(), 0, 'no window listeners before Zen mode');

  // Side-tab Zen hover-peek: 0px -> 38px -> 0px
  c.setZen(true);
  assert.strictEqual(liveTop(), '0px', 'Zen entry initializes --ov-live-top to 0px');
  assert.strictEqual(rootProps.has('--ov-inset-top'), false, 'never mutates --ov-inset-top');
  assert.strictEqual(rootProps.has('--ov-top'), false, 'never mutates --ov-top');
  assert.strictEqual(win.listenerCount(), 2, 'attaches focusin and focusout on window in Zen mode (no duplicate resize listener)');

  move(2);
  fire(150);
  assert.strictEqual(liveTop(), '38px', 'side-tab Zen top-edge peek sets --ov-live-top to 38px');
  move(200);
  fire(700);
  assert.strictEqual(liveTop(), '0px', 'leaving top chrome resets --ov-live-top to 0px');

  // tabs-top Zen hover-peek: 0px -> 72px -> 0px
  d.doc.body.classList.add('tabs-top');
  d.observers[0].cb([]);
  assert.strictEqual(liveTop(), '0px', 'tabs-top without active reveal keeps --ov-live-top at 0px');
  move(2);
  fire(150);
  assert.strictEqual(liveTop(), '72px', 'tabs-top Zen top-edge peek sets --ov-live-top to 72px');

  // Toggling tabs-top off during active Zen peek updates --ov-live-top immediately from 72px to 38px and back
  d.doc.body.classList.remove('tabs-top');
  d.observers[0].cb([]);
  assert.strictEqual(liveTop(), '38px', 'toggling tabs-top off during active peek shrinks --ov-live-top to 38px');
  d.doc.body.classList.add('tabs-top');
  d.observers[0].cb([]);
  assert.strictEqual(liveTop(), '72px', 'toggling tabs-top back on during active peek expands --ov-live-top to 72px');

  // Window resize during active peek recalculates --ov-live-top via bottomLayout's single resize listener
  const bl = CO.createBottomLayout({ doc: d.doc, win, footer: d.footer, header: d.header, ResizeObserver: null });
  bl.start();
  assert.strictEqual((winListeners.resize || []).length, 1, 'single window resize listener shared with bottomLayout');
  topTabsBottom = 76;
  win.fire('resize');
  assert.strictEqual(liveTop(), '76px', 'window resize recalculates --ov-live-top during active Zen peek');
  topTabsBottom = 72;
  win.fire('resize');
  assert.strictEqual(liveTop(), '72px');
  bl.stop();

  move(200);
  fire(700);
  assert.strictEqual(liveTop(), '0px', 'unpinning after peek resets --ov-live-top to 0px');

  // Open header menu (data-pin) sets --ov-live-top and resets when closed
  d.header.pinned.add('[aria-expanded="true"]');
  d.observers[0].cb([]);
  assert.strictEqual(liveTop(), '72px', 'open header menu in tabs-top Zen sets --ov-live-top to 72px');
  d.header.pinned.delete('[aria-expanded="true"]');
  d.observers[0].cb([]);
  assert.strictEqual(liveTop(), '0px', 'closing header menu resets --ov-live-top to 0px');

  // Keyboard focus into #header and #tab-index-left (focusin/focusout + F6/Escape)
  d.doc.activeElement = d.helpBtn;
  win.fire('focusin', { target: d.helpBtn });
  assert.strictEqual(liveTop(), '72px', 'focusin inside #header in tabs-top Zen sets --ov-live-top to 72px');
  // Moving focus from #header to #tab-index-left keeps --ov-live-top active without dropping to 0px
  d.doc.activeElement = topTabBtn;
  win.fire('focusout', { target: d.helpBtn, relatedTarget: topTabBtn });
  assert.strictEqual(liveTop(), '72px', 'focus moving from #header to #tab-index-left keeps --ov-live-top at 72px');
  // Focusing back to editor resets --ov-live-top to 0px
  d.doc.activeElement = d.editor;
  win.fire('focusout', { target: topTabBtn, relatedTarget: d.editor });
  assert.strictEqual(liveTop(), '0px', 'focus leaving top chrome to editor resets --ov-live-top to 0px');

  // Side-tab Zen: focusing #tab-index-left (left strip, not top chrome) keeps --ov-live-top at 0px; focusing #header sets 38px
  d.doc.body.classList.remove('tabs-top');
  d.observers[0].cb([]);
  d.doc.activeElement = topTabBtn;
  win.fire('focusin', { target: topTabBtn });
  assert.strictEqual(liveTop(), '0px', 'side-tab Zen focus in left tab strip keeps --ov-live-top at 0px');
  d.doc.activeElement = d.editor;
  assert.strictEqual(c.focusBar(1), 'header');
  assert.strictEqual(liveTop(), '38px', 'F6 into #header in side-tab Zen sets --ov-live-top to 38px');
  assert.strictEqual(c.leaveBar(), true);
  assert.strictEqual(liveTop(), '0px', 'Escape (leaveBar) resets --ov-live-top to 0px');

  // Exiting Zen mode while peeked resets --ov-live-top to 0px and removes window listeners
  d.doc.body.classList.add('tabs-top');
  d.observers[0].cb([]);
  move(2);
  fire(150);
  assert.strictEqual(liveTop(), '72px');
  c.setZen(false);
  assert.strictEqual(liveTop(), '0px', 'leaving Zen mode resets --ov-live-top to 0px');
  assert.strictEqual(win.listenerCount(), 0, 'leaving Zen mode removes all window listeners');
  console.log('PASS: Zen --ov-live-top tracks hover-peek, menu-pin, focus-within/F6/Escape, tabs-top toggle, resize, and Zen exit.');
}

// ============================================================================================================================
// Bottom-edge overlay layout registry tests
// ============================================================================================================================

function makeLayoutEl(id, rect, hidden) {
  const classes = new Set(hidden ? ['hidden'] : []);
  const props = new Map();
  const attrs = new Map();
  let curRect = Object.assign({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }, rect || {});
  const el = {
    id,
    isConnected: true,
    style: {
      bottom: '',
      maxHeight: '',
      paddingTop: '',
      display: '',
      setProperty(k, v) { props.set(k, v); },
      getPropertyValue(k) { return props.get(k) || ''; }
    },
    classList: createMockClassList(classes),
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    getBoundingClientRect() { return curRect; },
    setRect(r) { curRect = Object.assign({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }, r); }
  };
  return el;
}

// 1. Live --ov-live-bottom measurement via ResizeObserver, narrow wrap, and hidden statusbar (0px)
{
  const rootProps = new Map();
  const statusBar = makeLayoutEl('status-bar', { left: 0, right: 1280, top: 696, bottom: 720, width: 1280, height: 24 }, false);
  const header = makeLayoutEl('header', { left: 0, right: 1280, top: 0, bottom: 38, width: 1280, height: 38 }, false);
  let roCallback = null;
  let observedTarget = null;
  class FakeRO {
    constructor(cb) { roCallback = cb; }
    observe(target) { observedTarget = target; }
    disconnect() { observedTarget = null; }
  }
  const winListeners = new Map();
  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type) { winListeners.delete(type); }
  };
  const doc = {
    documentElement: {
      style: {
        setProperty(k, v) { rootProps.set(k, v); },
        getPropertyValue(k) { return rootProps.get(k) || ''; }
      }
    },
    getElementById(id) {
      if (id === 'status-bar') return statusBar;
      if (id === 'header') return header;
      return null;
    }
  };

  const bl = CO.createBottomLayout({ doc, win, ResizeObserver: FakeRO });
  bl.start();
  assert.strictEqual(observedTarget, statusBar, 'ResizeObserver observes #status-bar');
  assert.strictEqual(rootProps.get('--ov-live-bottom'), '24px', 'initial --ov-live-bottom matches 24px bar');
  assert.strictEqual(rootProps.has('--ov-bottom'), false, 'never mutates --ov-bottom');
  assert.strictEqual(rootProps.has('--ov-inset-bottom'), false, 'never mutates --ov-inset-bottom');

  // Narrow viewport wrapping status bar to 52px
  statusBar.setRect({ left: 0, right: 500, top: 668, bottom: 720, width: 500, height: 52 });
  roCallback();
  assert.strictEqual(rootProps.get('--ov-live-bottom'), '52px', 'tracks wrapped #status-bar height');

  // Mini-note mode hides status bar with display: none -> 0px
  statusBar.style.display = 'none';
  statusBar.setRect({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  winListeners.get('resize')();
  assert.strictEqual(rootProps.get('--ov-live-bottom'), '0px', 'resolves to 0px when status bar is hidden');
  bl.stop();
  assert.strictEqual(observedTarget, null, 'stop disconnects ResizeObserver');
  console.log('PASS: bottomLayout measures live #status-bar height (normal, wrapped, hidden 0px) without mutating --ov-bottom.');
}

// 2. Lifting #floating-toast above bottom-docked #inline-prompt-bar (>= 8px gap), ignoring top-docked bar
{
  const statusBar = makeLayoutEl('status-bar', { left: 0, right: 1280, top: 696, bottom: 720, width: 1280, height: 24 }, false);
  const header = makeLayoutEl('header', { left: 0, right: 1280, top: 0, bottom: 38, width: 1280, height: 38 }, false);
  const inlineBar = makeLayoutEl('inline-prompt-bar', { left: 360, right: 920, top: 594, bottom: 680, width: 560, height: 86 }, false);
  inlineBar.classList.add('panel-dock-bottom');
  const toast = makeLayoutEl('floating-toast', { left: 540, right: 740, top: 650, bottom: 684, width: 200, height: 34 }, false);
  const els = { 'status-bar': statusBar, header, 'inline-prompt-bar': inlineBar, 'floating-toast': toast };
  const doc = {
    documentElement: { style: { setProperty() {} } },
    getElementById(id) { return els[id] || null; }
  };
  const win = { innerWidth: 1280, innerHeight: 720 };
  const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

  bl.recalculate();
  // inlineBar top is 594 -> 720 - 594 = 126px from bottom; toast gap is 10px -> 136px
  assert.strictEqual(toast.style.bottom, '136px', 'toast lifts above bottom-docked inline-prompt-bar with >= 8px gap');
  const toastTopEdgeFromBottom = 136;
  const inlineTopFromBottom = 720 - 594;
  assert.ok(toastTopEdgeFromBottom - inlineTopFromBottom >= 8, 'gap between toast and inline-prompt-bar is at least 8px');

  // When inline-prompt-bar docks back to top (no .panel-dock-bottom), toast returns to CSS default
  inlineBar.classList.remove('panel-dock-bottom');
  inlineBar.setRect({ left: 360, right: 920, top: 54, bottom: 140, width: 560, height: 86 });
  bl.recalculate();
  assert.strictEqual(toast.style.bottom, '', 'toast resets to CSS default when inline-prompt-bar is top-docked');
  console.log('PASS: bottomLayout lifts #floating-toast above bottom-docked #inline-prompt-bar and ignores top-docked bars.');
}

// 3. Right-column popover mutual exclusion + shifting .voice-rescue-pill and #floating-toast at 800x600
{
  const statusBar = makeLayoutEl('status-bar', { left: 0, right: 800, top: 576, bottom: 600, width: 800, height: 24 }, false);
  const header = makeLayoutEl('header', { left: 0, right: 800, top: 0, bottom: 38, width: 800, height: 38 }, false);
  const tasksPanel = makeLayoutEl('running-tasks-panel', { left: 404, right: 784, top: 310, bottom: 570, width: 380, height: 260 }, false);
  const aiPop = makeLayoutEl('status-ai-pop', { left: 464, right: 784, top: 370, bottom: 570, width: 320, height: 200 }, true);
  const rescuePill = makeLayoutEl('voice-rescue-pill', { left: 484, right: 784, top: 472, bottom: 516, width: 300, height: 44 }, false);
  const toast = makeLayoutEl('floating-toast', { left: 300, right: 500, top: 530, bottom: 564, width: 200, height: 34 }, false);
  const els = {
    'status-bar': statusBar,
    header,
    'running-tasks-panel': tasksPanel,
    'status-ai-pop': aiPop,
    'voice-rescue-pill': rescuePill,
    'floating-toast': toast
  };
  const doc = {
    documentElement: { style: { setProperty() {} } },
    getElementById(id) { return els[id] || null; }
  };
  const win = { innerWidth: 800, innerHeight: 600 };
  const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

  let tasksClosed = 0;
  bl.register('running-tasks-panel', {
    priority: 20,
    group: 'right-popover',
    getEl: () => tasksPanel,
    isOpen: () => !tasksPanel.classList.contains('hidden'),
    close: () => { tasksClosed++; tasksPanel.classList.add('hidden'); }
  });
  bl.register('status-ai-pop', {
    priority: 20,
    group: 'right-popover',
    getEl: () => aiPop,
    isOpen: () => !aiPop.classList.contains('hidden'),
    close: () => { aiPop.classList.add('hidden'); }
  });

  bl.notifyOpen('running-tasks-panel');
  const rescueBottom = parseInt(rescuePill.style.bottom, 10);
  const toastBottom = parseInt(toast.style.bottom, 10);
  assert.ok(rescueBottom >= 290 + 8, `rescue pill (${rescueBottom}px) clears tasksPanel top (290px from bottom)`);
  assert.ok(toastBottom >= rescueBottom + 44 + 10, `toast (${toastBottom}px) clears rescue pill (${rescueBottom + 44}px from bottom)`);
  assert.ok(600 - toastBottom - 34 >= 46, 'toast remains inside viewport below header');

  // Opening status-ai-pop closes competing running-tasks-panel
  aiPop.classList.remove('hidden');
  bl.notifyOpen('status-ai-pop');
  assert.strictEqual(tasksClosed, 1, 'opening status-ai-pop closes competing running-tasks-panel');
  assert.strictEqual(tasksPanel.classList.contains('hidden'), true, 'running-tasks-panel is now hidden');
  const rescueBottomAfter = parseInt(rescuePill.style.bottom, 10);
  assert.ok(rescueBottomAfter >= 230 + 8 && rescueBottomAfter < rescueBottom, 'rescue pill settles above shorter aiPop');
  console.log('PASS: bottomLayout coordinates right-column popovers, .voice-rescue-pill, and #floating-toast with mutual exclusion.');
}

// 4. zoom-popover and encoding-popover: bottom-docked bar stacking, mutual exclusion, toast/rescue lift, computeFloatingToastBottom, and status-bar pins
{
  const statusBar = makeLayoutEl('status-bar', { left: 0, right: 1024, top: 696, bottom: 720, width: 1024, height: 24 }, false);
  const header = makeLayoutEl('header', { left: 0, right: 1024, top: 0, bottom: 38, width: 1024, height: 38 }, false);
  const inlineBar = makeLayoutEl('inline-prompt-bar', { left: 232, right: 792, top: 594, bottom: 680, width: 560, height: 86 }, false, ['panel-dock-bottom']);
  const cliBar = makeLayoutEl('cli-filter-bar', { left: 232, right: 792, top: 616, bottom: 680, width: 560, height: 64 }, true);
  const zoomPop = makeLayoutEl('zoom-popover', { left: 660, right: 860, top: 630, bottom: 690, width: 200, height: 60 }, true);
  const encodingPop = makeLayoutEl('encoding-popover', { left: 640, right: 840, top: 530, bottom: 690, width: 200, height: 160 }, true);
  const overflowPop = makeLayoutEl('status-overflow-menu', { left: 680, right: 920, top: 510, bottom: 690, width: 240, height: 180 }, false);
  const rescuePill = makeLayoutEl('voice-rescue-pill', { left: 660, right: 960, top: 640, bottom: 684, width: 300, height: 44 }, false);
  const toast = makeLayoutEl('floating-toast', { left: 560, right: 760, top: 650, bottom: 684, width: 200, height: 34 }, false);
  const els = {
    'status-bar': statusBar,
    header,
    'inline-prompt-bar': inlineBar,
    'cli-filter-bar': cliBar,
    'zoom-popover': zoomPop,
    'encoding-popover': encodingPop,
    'status-overflow-menu': overflowPop,
    'voice-rescue-pill': rescuePill,
    'floating-toast': toast
  };
  const doc = {
    documentElement: { style: { setProperty() {} } },
    getElementById(id) { return els[id] || null; }
  };
  const win = { innerWidth: 1024, innerHeight: 720 };
  const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

  let overflowClosed = 0;
  let zoomClosed = 0;
  let encodingClosed = 0;
  bl.register('status-overflow-menu', {
    priority: 20,
    group: 'right-popover',
    getEl: () => overflowPop,
    isOpen: () => !overflowPop.classList.contains('hidden'),
    close: () => { overflowClosed++; overflowPop.classList.add('hidden'); },
    baseBottom: (liveBottom) => liveBottom + 6
  });
  bl.register('zoom-popover', {
    priority: 20,
    group: 'right-popover',
    getEl: () => zoomPop,
    isOpen: () => !zoomPop.classList.contains('hidden'),
    close: () => { zoomClosed++; zoomPop.classList.add('hidden'); },
    baseBottom: (liveBottom) => liveBottom + 6
  });
  bl.register('encoding-popover', {
    priority: 20,
    group: 'right-popover',
    getEl: () => encodingPop,
    isOpen: () => !encodingPop.classList.contains('hidden'),
    close: () => { encodingClosed++; encodingPop.classList.add('hidden'); },
    baseBottom: (liveBottom) => liveBottom + 6
  });

  // Opening zoom-popover closes competing status-overflow-menu, lifts above bottom-docked inline-prompt-bar,
  // and lifts rescue pill + floating toast above zoom-popover.
  zoomPop.classList.remove('hidden');
  bl.notifyOpen('zoom-popover');
  assert.strictEqual(overflowClosed, 1, 'opening zoom-popover closes competing status-overflow-menu');
  assert.strictEqual(overflowPop.classList.contains('hidden'), true);
  // inlineBar top is 594 -> 720 - 594 = 126px from bottom; OVERLAY_GAP = 8 -> 134px
  assert.strictEqual(zoomPop.style.bottom, '134px', 'zoom-popover lifts above bottom-docked inline-prompt-bar');
  const rescueAboveZoom = parseInt(rescuePill.style.bottom, 10);
  assert.strictEqual(rescueAboveZoom, 134 + 60 + 8, 'voice-rescue-pill lifts above zoom-popover');
  const toastAboveZoom = parseInt(toast.style.bottom, 10);
  assert.strictEqual(toastAboveZoom, rescueAboveZoom + 44 + 10, 'floating-toast lifts above rescue pill and zoom-popover');

  // Switch docked bar to cli-filter-bar and open encoding-popover: closes zoom-popover and stacks above cli-filter-bar
  inlineBar.classList.add('hidden');
  cliBar.classList.remove('hidden');
  encodingPop.classList.remove('hidden');
  bl.notifyOpen('encoding-popover');
  assert.strictEqual(zoomClosed, 1, 'opening encoding-popover closes competing zoom-popover');
  assert.strictEqual(zoomPop.classList.contains('hidden'), true);
  // cliBar top is 616 -> 720 - 616 = 104px from bottom; OVERLAY_GAP = 8 -> 112px
  assert.strictEqual(encodingPop.style.bottom, '112px', 'encoding-popover lifts above bottom-docked cli-filter-bar');
  const rescueAboveEncoding = parseInt(rescuePill.style.bottom, 10);
  assert.strictEqual(rescueAboveEncoding, 112 + 160 + 8, 'voice-rescue-pill lifts above encoding-popover');
  const toastAboveEncoding = parseInt(toast.style.bottom, 10);
  assert.strictEqual(toastAboveEncoding, rescueAboveEncoding + 44 + 10, 'floating-toast lifts above rescue pill and encoding-popover');

  // computeFloatingToastBottom accounts for zoom-popover and encoding-popover directly
  cliBar.classList.add('hidden');
  rescuePill.classList.add('hidden');
  encodingPop.setRect({ left: 640, right: 840, top: 530, bottom: 690, width: 200, height: 160 });
  assert.strictEqual(bl.computeFloatingToastBottom(toast), (720 - 530) + 10, 'computeFloatingToastBottom lifts above encoding-popover');

  zoomPop.classList.remove('hidden');
  zoomPop.setRect({ left: 660, right: 860, top: 630, bottom: 690, width: 200, height: 60 });
  bl.notifyOpen('zoom-popover');
  assert.strictEqual(encodingClosed, 1, 're-opening zoom-popover closes encoding-popover');
  assert.strictEqual(bl.computeFloatingToastBottom(toast), (720 - 630) + 10, 'computeFloatingToastBottom lifts above zoom-popover');

  // Auto-hide (body.chrome-faded) and Zen mode (body.zen-mode) pin #status-bar for #stat-zoom and #stat-encoding
  for (const sel of ['#stat-zoom[aria-expanded="true"]', '#stat-encoding[aria-expanded="true"]']) {
    assert.ok(CO.FOOTER_PINS.includes(sel), 'FOOTER_PINS includes ' + sel);
    assert.ok(CO.ZEN_FOOTER_PINS.includes(sel), 'ZEN_FOOTER_PINS includes ' + sel);

    // Auto-hide mode
    const ah = setup();
    ah.c.configure({ autoHide: true });
    ah.doc.fire('input', { target: ah.editor });
    assert.ok(ah.faded() && !ah.footer.hasAttribute('data-pin'), 'auto-hide starts unpinned for ' + sel);
    ah.footer.pinned.add(sel);
    ah.observers[0].cb();
    assert.ok(ah.footer.hasAttribute('data-pin'), 'auto-hide pins #status-bar while ' + sel);
    ah.footer.pinned.delete(sel);
    ah.observers[0].cb();
    assert.ok(!ah.footer.hasAttribute('data-pin'), 'auto-hide unpins #status-bar when ' + sel + ' closes');

    // Zen mode
    const zen = setupZen();
    zen.c.setZen(true);
    assert.ok(zen.faded() && !zen.pinned(zen.footer), 'Zen mode starts unpinned for ' + sel);
    zen.footer.pinned.add(sel);
    zen.observers[0].cb();
    assert.ok(zen.pinned(zen.footer), 'Zen mode pins #status-bar while ' + sel);
    zen.footer.pinned.delete(sel);
    zen.observers[0].cb();
    assert.ok(!zen.pinned(zen.footer), 'Zen mode unpins #status-bar when ' + sel + ' closes');
  }

  console.log('PASS: zoom-popover and encoding-popover coordinate with bottomLayout, toast offsets, and auto-hide/Zen status bar pins.');
}

// 5. Modal-aware top anchoring, top safe clearance on short viewports, computeFloatingToastBottom consistency, and MutationObserver transitions
{
  const statusBar = makeLayoutEl('status-bar', { left: 0, right: 800, top: 576, bottom: 600, width: 800, height: 24 }, false);
  const header = makeLayoutEl('header', { left: 0, right: 800, top: 0, bottom: 38, width: 800, height: 38 }, false);
  const inlineBar = makeLayoutEl('inline-prompt-bar', { left: 120, right: 680, top: 500, bottom: 568, width: 560, height: 68 }, false);
  inlineBar.classList.add('panel-dock-bottom');
  const toast = makeLayoutEl('floating-toast', { left: 260, right: 540, top: 446, bottom: 490, width: 280, height: 44 }, false);

  const settingsCard = makeLayoutEl('settings-card', { left: 120, right: 680, top: 36, bottom: 564, width: 560, height: 528 }, false);
  settingsCard.classList.add('modal-card');
  const settingsModal = makeLayoutEl('settings-modal', { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 }, true);
  settingsModal.classList.add('modal-backdrop');
  settingsModal.querySelector = (sel) => (sel === '.modal-card' ? settingsCard : null);

  const shortCard = makeLayoutEl('confirm-card', { left: 210, right: 590, top: 200, bottom: 400, width: 380, height: 200 }, false);
  shortCard.classList.add('modal-card');
  const confirmModal = makeLayoutEl('confirm-modal', { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 }, true);
  confirmModal.classList.add('modal-backdrop');
  confirmModal.querySelector = (sel) => (sel === '.modal-card' ? shortCard : null);

  const a11yDialog = makeLayoutEl('mermaid-overlay', { left: 40, right: 760, top: 40, bottom: 560, width: 720, height: 520 }, true);
  a11yDialog.setAttribute('data-a11y-dialog', 'true');

  const allDialogs = [settingsModal, confirmModal, a11yDialog];
  const observers = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, cfg) { this.targets.push({ target, cfg }); }
    disconnect() { this.disconnected = true; }
  }

  const body = { id: 'body' };
  const win = { innerWidth: 800, innerHeight: 600, addEventListener() {}, removeEventListener() {} };
  const doc = {
    body,
    documentElement: { style: { setProperty() {} } },
    getElementById(id) {
      return ({ 'status-bar': statusBar, header, 'inline-prompt-bar': inlineBar, 'floating-toast': toast })[id] || null;
    },
    querySelectorAll(sel) {
      if (sel.includes(':not(.hidden)')) {
        return allDialogs.filter((d) => !d.classList.contains('hidden'));
      }
      if (sel.includes('.modal-backdrop')) {
        return allDialogs;
      }
      return [];
    }
  };

  const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null, MutationObserver: FakeMO });
  bl.start();
  assert.strictEqual(observers.length, 2, 'start() attaches dialog class observer and body childList observer');

  // No modal open: toast stacks above bottom-docked inlineBar (600 - 500 + 10 = 110px)
  bl.recalculate();
  assert.strictEqual(toast.getAttribute('data-modal-anchor'), null, 'no top anchor when no modal is open');
  assert.strictEqual(toast.style.bottom, '110px', 'toast stacks above docked bar when no modal is open');
  assert.strictEqual(bl.computeFloatingToastBottom(toast), 110, 'computeFloatingToastBottom matches bottom stacking');

  // Opening #settings-modal while toast is already visible triggers MutationObserver -> immediate top anchor + top clearance
  settingsModal.classList.remove('hidden');
  observers[0].cb([{ target: settingsModal, attributeName: 'class' }]);
  assert.strictEqual(toast.getAttribute('data-modal-anchor'), 'top', 'open .modal-backdrop switches toast to top anchor immediately');
  assert.strictEqual(toast.style.bottom, '', 'top-anchored toast clears inline bottom override');
  assert.strictEqual(bl.computeFloatingToastBottom(toast), null, 'computeFloatingToastBottom returns null while modal is open');
  // neededTop = 12 (top) + 44 (height) + 8 (gap) = 64px > settingsCard.top (36px)
  assert.strictEqual(settingsModal.getAttribute('data-toast-clearance'), 'top', 'tall modal card receives top clearance on 800x600');
  assert.strictEqual(settingsModal.style.paddingTop, '64px', 'modal backdrop reserves exact top clearance');

  // Repeated recalculate after card shifts down to y=64 does not oscillate or drop clearance
  settingsCard.setRect({ left: 120, right: 680, top: 64, bottom: 584, width: 560, height: 520 });
  bl.recalculate();
  assert.strictEqual(settingsModal.getAttribute('data-toast-clearance'), 'top', 'clearance stays stable after modal card shifts');
  assert.strictEqual(settingsModal.style.paddingTop, '64px', 'paddingTop stays stable without oscillation');

  // Closing #settings-modal via MutationObserver restores bottom-center stacking and clears backdrop clearance
  settingsModal.classList.add('hidden');
  observers[0].cb([{ target: settingsModal, attributeName: 'class' }]);
  assert.strictEqual(toast.getAttribute('data-modal-anchor'), null, 'closing modal clears data-modal-anchor');
  assert.strictEqual(toast.style.bottom, '110px', 'closing modal restores bottom stacking above docked bar');
  assert.strictEqual(settingsModal.getAttribute('data-toast-clearance'), null, 'closing modal clears data-toast-clearance');
  assert.strictEqual(settingsModal.style.paddingTop, '', 'closing modal clears inline paddingTop');
  assert.strictEqual(bl.computeFloatingToastBottom(toast), 110, 'computeFloatingToastBottom resumes numeric offset after modal closes');

  // Short modal card (top=200 >= 64) still top-anchors toast without shifting the modal backdrop
  confirmModal.classList.remove('hidden');
  observers[0].cb([{ target: confirmModal, attributeName: 'class' }]);
  assert.strictEqual(toast.getAttribute('data-modal-anchor'), 'top', 'short modal still top-anchors toast');
  assert.strictEqual(confirmModal.getAttribute('data-toast-clearance'), null, 'non-intersecting short modal needs no top clearance');
  assert.strictEqual(confirmModal.style.paddingTop, '', 'non-intersecting short modal keeps default paddingTop');
  confirmModal.classList.add('hidden');
  observers[0].cb([{ target: confirmModal, attributeName: 'class' }]);

  // Non-backdrop [data-a11y-dialog="true"]:not(.hidden) also switches toast to top anchor
  a11yDialog.classList.remove('hidden');
  observers[0].cb([{ target: a11yDialog, attributeName: 'class' }]);
  assert.strictEqual(toast.getAttribute('data-modal-anchor'), 'top', 'data-a11y-dialog="true" switches toast to top anchor');
  assert.strictEqual(bl.computeFloatingToastBottom(toast), null, 'computeFloatingToastBottom returns null for data-a11y-dialog');
  a11yDialog.classList.add('hidden');
  observers[0].cb([{ target: a11yDialog, attributeName: 'class' }]);
  assert.strictEqual(toast.getAttribute('data-modal-anchor'), null);

  // stop() disconnects both modal observers
  bl.stop();
  assert.strictEqual(observers[0].disconnected, true, 'stop() disconnects modal class observer');
  assert.strictEqual(observers[1].disconnected, true, 'stop() disconnects body dialog observer');
  console.log('PASS: bottomLayout top-anchors #floating-toast above open modals, reserves safe clearance on short viewports, and reacts to modal open/close transitions.');
}

// 6. Compact viewports (960x640, 800x500, 640x480): body.tabs-top topSafe clearance, clamp-aware stacking above bottom-docked bars, and #status-ai-pop maxHeight reset on hide
{
  const viewports = [
    { width: 960, height: 640 },
    { width: 800, height: 500 },
    { width: 640, height: 480 }
  ];

  // 6a. body.tabs-top includes visible #tab-index-left (34px) in topSafe (38 + 34 + 8 = 80px) for both recalculate() and computeFloatingToastBottom()
  {
    const vh = 500;
    const vw = 800;
    const statusBar = makeLayoutEl('status-bar', { left: 0, right: vw, top: vh - 24, bottom: vh, width: vw, height: 24 }, false);
    const header = makeLayoutEl('header', { left: 0, right: vw, top: 0, bottom: 38, width: vw, height: 38 }, false);
    const tabIndexLeft = makeLayoutEl('tab-index-left', { left: 0, right: vw, top: 38, bottom: 72, width: vw, height: 34 }, false);
    const tasksPanel = makeLayoutEl('running-tasks-panel', { left: vw - 396, right: vw - 16, top: vh - 30 - 463, bottom: vh - 30, width: 380, height: 463 }, false);
    const toast = makeLayoutEl('floating-toast', { left: 300, right: 500, top: vh - 36 - 34, bottom: vh - 36, width: 200, height: 34 }, true);
    const body = { classList: createMockClassList(['tabs-top']) };
    const els = {
      'status-bar': statusBar,
      header,
      'tab-index-left': tabIndexLeft,
      'running-tasks-panel': tasksPanel,
      'floating-toast': toast
    };
    const doc = {
      body,
      documentElement: { style: { setProperty() {} } },
      getElementById(id) { return els[id] || null; }
    };
    const win = { innerWidth: vw, innerHeight: vh };
    const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

    bl.recalculate();
    // baseBottom = 24 + 6 = 30; topSafe = 38 + 34 + 8 = 80 -> maxHeight = 500 - 30 - 80 = 390px
    assert.strictEqual(tasksPanel.style.maxHeight, '390px', 'tabs-top topSafe resolves to 80px (72 + 8) in recalculate()');

    // Verify computeFloatingToastBottom() also respects 80px topSafe when a tall obstacle pushes toast toward the top
    tasksPanel.setRect({ left: 300, right: 680, top: 80, bottom: 470, width: 380, height: 390 });
    toast.classList.remove('hidden');
    const toastBottomTabsTop = bl.computeFloatingToastBottom(toast);
    // maxBottom = floor(500 - 80 - 34) = 386
    assert.strictEqual(toastBottomTabsTop, 386, 'computeFloatingToastBottom() respects 80px topSafe in body.tabs-top');
    assert.ok(vh - toastBottomTabsTop - 34 >= 80, 'toast top clears #tab-index-left by at least 8px');

    // When #tab-index-left is hidden, topSafe falls back to 46px (38 + 8)
    toast.classList.add('hidden');
    tabIndexLeft.classList.add('hidden');
    bl.recalculate();
    assert.strictEqual(tasksPanel.style.maxHeight, '424px', 'hidden #tab-index-left falls back to 46px topSafe (500 - 30 - 46)');

    // When body.tabs-top is removed (vertical side strip), #tab-index-left is ignored
    tabIndexLeft.classList.remove('hidden');
    tabIndexLeft.setRect({ left: 0, right: 32, top: 38, bottom: 476, width: 32, height: 438 });
    body.classList.remove('tabs-top');
    bl.recalculate();
    assert.strictEqual(tasksPanel.style.maxHeight, '424px', 'side-strip #tab-index-left is ignored when body.tabs-top is inactive');
  }

  // 6b. Tall #running-tasks-panel (463px) and #status-ai-pop above bottom-docked #inline-prompt-bar (86px) and #cli-filter-bar at 960x640, 800x500, and 640x480
  for (const vp of viewports) {
    const vh = vp.height;
    const vw = vp.width;
    const statusBar = makeLayoutEl('status-bar', { left: 0, right: vw, top: vh - 24, bottom: vh, width: vw, height: 24 }, false);
    const header = makeLayoutEl('header', { left: 0, right: vw, top: 0, bottom: 38, width: vw, height: 38 }, false);
    const tabIndexLeft = makeLayoutEl('tab-index-left', { left: 0, right: vw, top: 38, bottom: 72, width: vw, height: 34 }, false);
    const inlineBarWidth = Math.min(560, vw - 32);
    const inlineBarLeft = Math.floor((vw - inlineBarWidth) / 2);
    const inlineBarTop = vh - 40 - 86;
    const inlineBar = makeLayoutEl('inline-prompt-bar', {
      left: inlineBarLeft,
      right: inlineBarLeft + inlineBarWidth,
      top: inlineBarTop,
      bottom: vh - 40,
      width: inlineBarWidth,
      height: 86
    }, false);
    inlineBar.classList.add('panel-dock-bottom');

    const cliBarTop = vh - 40 - 64;
    const cliBar = makeLayoutEl('cli-filter-bar', {
      left: inlineBarLeft,
      right: inlineBarLeft + inlineBarWidth,
      top: cliBarTop,
      bottom: vh - 40,
      width: inlineBarWidth,
      height: 64
    }, true);
    cliBar.classList.add('panel-dock-bottom');

    const tasksPanel = makeLayoutEl('running-tasks-panel', {
      left: vw - 396,
      right: vw - 16,
      top: vh - 30 - 463,
      bottom: vh - 30,
      width: 380,
      height: 463
    }, false);
    const aiPop = makeLayoutEl('status-ai-pop', {
      left: vw - 336,
      right: vw - 16,
      top: vh - 30 - 380,
      bottom: vh - 30,
      width: 320,
      height: 380
    }, true);
    const rescuePill = makeLayoutEl('voice-rescue-pill', {
      left: vw - 316,
      right: vw - 16,
      top: vh - 36 - 44,
      bottom: vh - 36,
      width: 300,
      height: 44
    }, true);
    const toast = makeLayoutEl('floating-toast', {
      left: Math.floor((vw - 200) / 2),
      right: Math.floor((vw - 200) / 2) + 200,
      top: vh - 36 - 34,
      bottom: vh - 36,
      width: 200,
      height: 34
    }, true);

    const body = { classList: createMockClassList(['tabs-top']) };
    const els = {
      'status-bar': statusBar,
      header,
      'tab-index-left': tabIndexLeft,
      'inline-prompt-bar': inlineBar,
      'cli-filter-bar': cliBar,
      'running-tasks-panel': tasksPanel,
      'status-ai-pop': aiPop,
      'voice-rescue-pill': rescuePill,
      'floating-toast': toast
    };
    const doc = {
      body,
      documentElement: { style: { setProperty() {} } },
      getElementById(id) { return els[id] || null; }
    };
    const win = { innerWidth: vw, innerHeight: vh };
    const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

    // Running tasks panel (463px) above bottom-docked #inline-prompt-bar (86px)
    bl.recalculate();
    const expectedTasksBottom = (vh - inlineBarTop) + 8; // 134px
    const expectedTasksMaxH = Math.min(480, Math.max(120, Math.floor(vh - expectedTasksBottom - 80)));
    assert.strictEqual(tasksPanel.style.bottom, expectedTasksBottom + 'px', `${vw}x${vh}: running-tasks-panel clears #inline-prompt-bar by 8px`);
    assert.strictEqual(tasksPanel.style.maxHeight, expectedTasksMaxH + 'px', `${vw}x${vh}: running-tasks-panel clamps maxHeight to fit below #tab-index-left`);
    const tasksTop = vh - expectedTasksBottom - Math.min(463, expectedTasksMaxH);
    const tasksBottomEdge = vh - expectedTasksBottom;
    assert.ok(inlineBarTop - tasksBottomEdge >= 8, `${vw}x${vh}: running-tasks-panel clears #inline-prompt-bar by >= 8px`);
    assert.ok(tasksTop - 72 >= 8, `${vw}x${vh}: running-tasks-panel top (${tasksTop}px) clears #tab-index-left (72px) by >= 8px`);

    // With .voice-rescue-pill and #floating-toast visible, finalRect uses clamped height so both stack cleanly above the clamped popover
    rescuePill.classList.remove('hidden');
    toast.classList.remove('hidden');
    bl.recalculate();
    const clampedWithReserve = parseInt(tasksPanel.style.maxHeight, 10);
    const rescueBottom = parseInt(rescuePill.style.bottom, 10);
    const toastBottom = parseInt(toast.style.bottom, 10);
    assert.strictEqual(rescueBottom, expectedTasksBottom + clampedWithReserve + 8, `${vw}x${vh}: rescue pill stacks directly above clamped running-tasks-panel`);
    assert.ok(toastBottom >= rescueBottom + 44 + 10 || vh - toastBottom - 34 >= 80, `${vw}x${vh}: floating toast stacks cleanly above clamped popover and stays below #tab-index-left`);
    assert.ok(vh - rescueBottom - 44 >= 80, `${vw}x${vh}: rescue pill stays below #tab-index-left`);

    // Switch to bottom-docked #cli-filter-bar and tall #status-ai-pop
    rescuePill.classList.add('hidden');
    toast.classList.add('hidden');
    inlineBar.classList.add('hidden');
    tasksPanel.classList.add('hidden');
    cliBar.classList.remove('hidden');
    aiPop.classList.remove('hidden');
    bl.recalculate();

    assert.strictEqual(tasksPanel.style.maxHeight, '', `${vw}x${vh}: hidden running-tasks-panel clears inline maxHeight`);
    const expectedAiBottom = (vh - cliBarTop) + 8; // 112px
    const expectedAiMaxH = Math.min(480, Math.max(120, Math.floor(vh - expectedAiBottom - 80)));
    assert.strictEqual(aiPop.style.bottom, expectedAiBottom + 'px', `${vw}x${vh}: status-ai-pop clears #cli-filter-bar by 8px`);
    assert.strictEqual(aiPop.style.maxHeight, expectedAiMaxH + 'px', `${vw}x${vh}: status-ai-pop clamps maxHeight to fit below #tab-index-left`);
    const aiTop = vh - expectedAiBottom - Math.min(380, expectedAiMaxH);
    assert.ok(cliBarTop - (vh - expectedAiBottom) >= 8, `${vw}x${vh}: status-ai-pop clears #cli-filter-bar by >= 8px`);
    assert.ok(aiTop - 72 >= 8, `${vw}x${vh}: status-ai-pop top (${aiTop}px) clears #tab-index-left (72px) by >= 8px`);

    // Hiding #status-ai-pop and calling recalculate() resets style.maxHeight to ''
    aiPop.classList.add('hidden');
    bl.recalculate();
    assert.strictEqual(aiPop.style.maxHeight, '', `${vw}x${vh}: hidden status-ai-pop resets inline maxHeight to ''`);
  }

  console.log('PASS: compact viewports (960x640, 800x500, 640x480) respect tabs-top topSafe, clamp-aware stacking above docked bars, and status-ai-pop maxHeight reset on hide.');
}

// 19. F6 / Shift+F6 visits interactive #floating-toast when visible and skips it when hidden or non-interactive
{
  const s = setup();
  const makeToast = () => {
    const classes = new Set(['floating-toast', 'floating-toast-interactive']);
    const attrs = { 'aria-hidden': 'false' };
    const btn = {
      name: 'toast-action',
      focused: 0,
      disabled: false,
      offsetParent: {},
      getAttribute: () => null,
      focus() { btn.focused++; s.doc.activeElement = btn; }
    };
    const toast = {
      id: 'floating-toast',
      hidden: false,
      offsetParent: {},
      classList: createMockClassList(classes),
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      contains: (n) => n === toast || n === btn,
      querySelectorAll: () => [btn]
    };
    return { toast, btn };
  };
  const { toast, btn } = makeToast();
  const c = CO.create({
    doc: s.doc, win: { MutationObserver: s.FakeObserver }, body: s.doc.body, header: s.header, footer: s.footer,
    toast: () => toast,
    isEditor: (n) => n === s.editor, scrollers: () => [s.editor],
    focusNote: () => { s.noteFocus.push(1); s.editor.focus(); },
    setTimeout: (fn) => { s.timers.push(fn); return s.timers.length; }
  });

  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1, 1].map(() => c.focusBar(1)), ['header', 'footer', 'toast', 'note'], 'F6 visits interactive toast after footer');
  assert.strictEqual(btn.focused, 1, 'toast stop focuses the first interactive toast button');

  assert.strictEqual(c.focusBar(-1), 'toast', 'Shift+F6 from note jumps directly to active interactive toast');
  assert.strictEqual(c.focusInBar(), true, 'focusInBar recognizes focus inside active interactive toast');
  assert.deepStrictEqual([-1, -1, -1].map(() => c.focusBar(-1)), ['footer', 'header', 'note']);

  // Hidden toast is skipped
  toast.classList.add('hidden');
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1].map(() => c.focusBar(1)), ['header', 'footer', 'note'], 'hidden toast is skipped by F6');

  // Non-interactive visible toast is skipped
  toast.classList.remove('hidden');
  toast.classList.remove('floating-toast-interactive');
  s.doc.activeElement = s.editor;
  assert.deepStrictEqual([1, 1, 1].map(() => c.focusBar(1)), ['header', 'footer', 'note'], 'non-interactive toast is skipped by F6');
  assert.strictEqual(c.focusInBar(), false);
  console.log('PASS: F6 / Shift+F6 visits active interactive #floating-toast and skips hidden or non-interactive toasts.');
}

// 20. Deferred production boot & synchronous dev idempotency in app.js
(async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const appSrc = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

  function sliceBetween(startMarker, endMarker, label) {
    const start = appSrc.indexOf(startMarker);
    const end = appSrc.indexOf(endMarker, start);
    assert.ok(start > 0 && end > start, `should locate ${label} in app.js`);
    return appSrc.slice(start, end);
  }

  const stateAndAppearanceSrc = sliceBetween(
    '  let chromeOverlay = null;',
    '\n  // The Dock\'s magnification',
    'chromeOverlay state & applyAppearance'
  );
  const deferredInitSrc = sliceBetween(
    '  let deferredBootJsPromise = null;',
    '\n  // 35 on-demand idle feature scripts',
    'onDeferredBootScriptsLoaded & ensureDeferredBootScripts'
  );
  const overlayInitAndZenSrc = sliceBetween(
    '  function initChromeOverlay() {',
    '\n  // --- Pinned Index Tabs:',
    'initChromeOverlay, initBottomLayout, toggleZenMode'
  );
  const matchShortcutSrc = sliceBetween(
    '  const shortcutParseCache = new Map();',
    '\n  function updateShortcutLabels()',
    'matchShortcut & matchFocusChromeShortcut'
  );
  const escapeAndF6Src = sliceBetween(
    '      const ov = chromeOverlay || (typeof initChromeOverlay === \'function\' ? initChromeOverlay() : null);\n      if (ov && ov.leaveBar()) {',
    '    // Full screen (F11 by default).',
    'Escape leaveBar & F6 focusChrome handler'
  );
  const statusOverflowSrc = sliceBetween(
    '  let statusOverflowController = null;',
    '\n  // External Agent / Slot config management',
    'statusOverflowController & positionStatusOverflow'
  );

  function createAppHarness(opts) {
    const deferred = !!(opts && opts.deferred);
    const d = makeDom();
    d.doc.documentElement.style = { setProperty() {} };
    d.doc.body.classList.toggle = (c) => {
      if (d.doc.body.classList.contains(c)) {
        d.doc.body.classList.remove(c);
        return false;
      }
      d.doc.body.classList.add(c);
      return true;
    };
    // Add closest() support on header focusable for early-Escape check
    d.helpBtn.closest = (sel) => (sel.includes('#header') ? d.header : null);
    d.editor.closest = () => null;

    const statusBarRect = { top: 564, bottom: 600, left: 0, right: 800, width: 800, height: 36 };
    d.footer.getBoundingClientRect = () => statusBarRect;
    d.header.getBoundingClientRect = () => ({ top: 0, bottom: 38, left: 0, right: 800, width: 800, height: 38 });

    const makeSimpleEl = (id, classes, rect) => {
      const attrs = new Map();
      return {
        id,
        style: {},
        hidden: false,
        offsetParent: {},
        classList: createMockClassList(classes || []),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        getBoundingClientRect: () => rect || { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }
      };
    };

    const floatingToast = makeSimpleEl('floating-toast', ['hidden']);
    const inlinePromptBar = makeSimpleEl('inline-prompt-bar', ['hidden', 'panel-dock-bottom']);
    const cliFilterBar = makeSimpleEl('cli-filter-bar', ['hidden']);
    const statOverflowBtn = makeSimpleEl('stat-overflow-btn', [], { top: 572, bottom: 594, left: 740, right: 790, width: 50, height: 22 });
    const statusOverflowMenu = makeSimpleEl('status-overflow-menu', ['hidden'], { top: 480, bottom: 560, left: 600, right: 792, width: 192, height: 80 });

    const origGetById = d.doc.getElementById;
    d.doc.getElementById = (id) => {
      if (id === 'floating-toast') return floatingToast;
      if (id === 'inline-prompt-bar') return inlinePromptBar;
      if (id === 'cli-filter-bar') return cliFilterBar;
      if (id === 'stat-overflow-btn') return statOverflowBtn;
      if (id === 'status-overflow-menu') return statusOverflowMenu;
      return origGetById(id);
    };

    let createCalls = 0;
    let startCalls = 0;
    const registeredIds = [];
    const notifyOpenCalls = [];
    const notifyCloseCalls = [];
    let loadScriptCalls = 0;
    let resolveDeferredLoad = null;

    function makeChromeOverlayGlobal() {
      const blRaw = CO.createBottomLayout({
        doc: d.doc,
        win: fakeWin,
        footer: d.footer,
        header: d.header,
        ResizeObserver: null
      });
      const blWrapped = Object.assign({}, blRaw, {
        start() {
          startCalls++;
          return blRaw.start();
        },
        register(id, cfg) {
          registeredIds.push(id);
          return blRaw.register(id, cfg);
        },
        notifyOpen(id) {
          notifyOpenCalls.push(id);
          return blRaw.notifyOpen(id);
        },
        notifyClose(id) {
          notifyCloseCalls.push(id);
          return blRaw.notifyClose(id);
        }
      });
      const apiObj = {
        current: null,
        bottomLayout: blWrapped,
        create(createOpts) {
          createCalls++;
          const ctrl = CO.create(Object.assign({
            doc: d.doc,
            win: fakeWin,
            body: d.doc.body,
            header: d.header,
            footer: d.footer,
            setTimeout: (fn) => { d.timers.push(fn); return d.timers.length; },
            clearTimeout: () => {}
          }, createOpts));
          apiObj.current = ctrl;
          return ctrl;
        }
      };
      return apiObj;
    }

    const fakeWin = {
      innerWidth: 500,
      innerHeight: 600,
      MutationObserver: d.FakeObserver,
      addEventListener() {},
      removeEventListener() {},
      Appearance: { apply: () => ({ font: false, boundary: false, look: false, accent: false, highContrast: false }) },
      __bootDeferredURL: deferred ? '/__boot_deferred.js?v=test' : '',
      __bootDeferredJSLoaded: false
    };

    if (!deferred) {
      fakeWin.ChromeOverlay = makeChromeOverlayGlobal();
    }

    const ctx = {
      window: fakeWin,
      document: d.doc,
      isMac: false,
      config: { shortcuts: { focusChrome: 'F6', zenMode: 'Shift+F11' } },
      editorEl: d.editor,
      editorSecondary: null,
      previewPane: d.preview,
      secondaryPreviewPane: null,
      floatingToast,
      inlinePromptBar,
      cliFilterBar,
      statOverflowBtn,
      statusOverflowMenu,
      NARROW_CHROME_BREAKPOINT: 720,
      appearancePreviewing: false,
      agentController: null,
      deferredMenusHydrated: false,
      renderHighContrastStatus() {},
      invalidateCharPixelMirrors() {},
      refreshEditorFontMetrics() {},
      refreshDiagramsForLook() {},
      syncQcThemeCacheIfNeeded() {},
      isInteractiveToastOpen: () => false,
      getActiveEditor: () => d.editor,
      initImmersiveExit() {},
      makeAskBarFade() {},
      makeCliBarFade() {},
      formatShortcutForDisplay: (s) => s || 'F6',
      getEffectiveShortcut: () => 'Shift+F11',
      showMessage() {},
      t: (k) => k,
      syncFloatingToastOffset() {},
      renderStatusOverflowMenu() {},
      isDialogOpen: () => false,
      loadScript() {
        loadScriptCalls++;
        return new Promise((resolve) => {
          resolveDeferredLoad = () => {
            fakeWin.ChromeOverlay = makeChromeOverlayGlobal();
            resolve();
          };
        });
      }
    };

    const harnessCode = [
      stateAndAppearanceSrc,
      deferredInitSrc,
      overlayInitAndZenSrc,
      matchShortcutSrc,
      statusOverflowSrc,
      'function handleEscapeKey(e) { (function () {\n      if (e.key === \'Escape\') {',
      escapeAndF6Src,
      '  })(); }',
      'this.__exports = {',
      '  applyAppearance,',
      '  onDeferredBootScriptsLoaded,',
      '  ensureDeferredBootScripts,',
      '  initChromeOverlay,',
      '  initBottomLayout,',
      '  toggleZenMode,',
      '  handleEscapeKey,',
      '  getChromeOverlay: () => chromeOverlay',
      '};'
    ].join('\n');

    vm.runInNewContext(harnessCode, ctx);
    return {
      d,
      win: fakeWin,
      floatingToast,
      statOverflowBtn,
      statusOverflowMenu,
      exports: ctx.__exports,
      getCreateCalls: () => createCalls,
      getStartCalls: () => startCalls,
      getRegisteredIds: () => registeredIds,
      getNotifyOpenCalls: () => notifyOpenCalls,
      getNotifyCloseCalls: () => notifyCloseCalls,
      getLoadScriptCalls: () => loadScriptCalls,
      finishDeferredLoad: async () => {
        if (!resolveDeferredLoad) {
          const p = ctx.__exports.ensureDeferredBootScripts();
          assert.ok(resolveDeferredLoad, 'ensureDeferredBootScripts should invoke loadScript');
          resolveDeferredLoad();
          await p;
        } else {
          resolveDeferredLoad();
          resolveDeferredLoad = null;
          await new Promise((r) => setImmediate(r));
        }
      }
    };
  }

  // 20a. Deferred production arrival replays autoHide: true, registers all bottom overlays, and reads live bottom inset
  {
    const h = createAppHarness({ deferred: true });
    assert.strictEqual(h.exports.getChromeOverlay(), null, 'chromeOverlay starts null before deferred boot scripts load');
    assert.strictEqual(h.win.ChromeOverlay, undefined);

    // Boot applies saved appearance before /__boot_deferred.js arrives
    h.exports.applyAppearance({ autoHide: true });
    assert.strictEqual(h.exports.getChromeOverlay(), null);

    // Deferred boot scripts arrive
    await h.finishDeferredLoad();
    assert.ok(h.win.ChromeOverlay && h.win.ChromeOverlay.current, 'window.ChromeOverlay.current is non-null after deferred load');
    assert.strictEqual(h.exports.getChromeOverlay(), h.win.ChromeOverlay.current);
    assert.strictEqual(h.win.ChromeOverlay.current.isEnabled(), true, 'saved autoHide: true is replayed on lazy init');
    h.d.doc.fire('input', { target: h.d.editor });
    assert.strictEqual(h.d.doc.body.classList.contains('chrome-faded'), true, 'auto-hide fades bars during typing after deferred init');

    // All 4 bottom overlays are registered and bottomLayout.start() ran once
    assert.strictEqual(h.getStartCalls(), 1, 'bottomLayout.start() called once');
    assert.deepStrictEqual(
      h.getRegisteredIds().slice().sort(),
      ['cli-filter-bar', 'floating-toast', 'inline-prompt-bar', 'status-overflow-menu'],
      'all 4 bottom overlays registered in bottomLayout'
    );

    // Opening status-overflow-menu reads live bottom inset dynamically
    h.statOverflowBtn.onclick({ stopPropagation() {} });
    assert.ok(h.getNotifyOpenCalls().includes('status-overflow-menu'), 'status-overflow-menu notifies bottomLayout on open');
    assert.strictEqual(h.statusOverflowMenu.style.bottom, '42px', 'positionStatusOverflow uses live bottom inset (36 + 6)');
  }

  // 20b. Deferred production arrival replays autoHide: false (zero listeners attached)
  {
    const h = createAppHarness({ deferred: true });
    h.exports.applyAppearance({ autoHide: false });
    await h.finishDeferredLoad();
    assert.strictEqual(h.win.ChromeOverlay.current.isEnabled(), false, 'saved autoHide: false is replayed');
    assert.strictEqual(h.win.ChromeOverlay.current.listenerCount(), 0, 'no listeners attached when autoHide is false');
  }

  // 20c. Early Zen mode toggle before deferred load triggers ensureDeferredBootScripts() and replays setZen(true)
  {
    const h = createAppHarness({ deferred: true });
    h.exports.toggleZenMode();
    assert.strictEqual(h.d.doc.body.classList.contains('zen-mode'), true);
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'early toggleZenMode triggers ensureDeferredBootScripts()');
    await h.finishDeferredLoad();
    assert.strictEqual(h.win.ChromeOverlay.current.isZen(), true, 'Zen state replayed into chromeOverlay on arrival');
    assert.strictEqual(h.d.doc.body.classList.contains('chrome-faded'), true, 'Zen mode hides bars permanently');
  }

  // 20d. Early Zen mode toggled ON then OFF before deferred load stays off after arrival
  {
    const h = createAppHarness({ deferred: true });
    h.exports.toggleZenMode();
    h.exports.toggleZenMode();
    assert.strictEqual(h.d.doc.body.classList.contains('zen-mode'), false);
    await h.finishDeferredLoad();
    assert.strictEqual(h.win.ChromeOverlay.current.isZen(), false, 'toggling Zen off before arrival leaves Zen off');
  }

  // 20e. Early F6 triggers deferred load and focuses header, Escape returns focus to editor via leaveBar()
  {
    const h = createAppHarness({ deferred: true });
    let prevented = false;
    h.exports.handleEscapeKey({ key: 'F6', code: 'F6', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() { prevented = true; } });
    assert.strictEqual(prevented, true, 'early F6 calls preventDefault');
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'early F6 triggers ensureDeferredBootScripts()');
    await h.finishDeferredLoad();
    assert.strictEqual(h.d.doc.activeElement, h.d.helpBtn, 'F6 focuses header after deferred load completes');

    // Subsequent F6 / Shift+F6 cycle across footer and header
    h.exports.handleEscapeKey({ key: 'F6', code: 'F6', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() {} });
    assert.strictEqual(h.d.doc.activeElement, h.d.chip, 'second F6 cycles focus to status bar');
    h.exports.handleEscapeKey({ key: 'F6', code: 'F6', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true, preventDefault() {} });
    assert.strictEqual(h.d.doc.activeElement, h.d.helpBtn, 'Shift+F6 cycles focus back to header');

    // Escape returns focus to editor via leaveBar()
    h.exports.handleEscapeKey({ key: 'Escape', code: 'Escape', preventDefault() {} });
    assert.strictEqual(h.d.doc.activeElement, h.d.editor, 'Escape returns focus to editor via chromeOverlay.leaveBar()');
  }

  // 20f. Early Escape while focus is in header triggers deferred load and returns focus to editor
  {
    const h = createAppHarness({ deferred: true });
    h.d.doc.activeElement = h.d.helpBtn;
    h.exports.handleEscapeKey({ key: 'Escape', code: 'Escape', preventDefault() {} });
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'early Escape in bar triggers ensureDeferredBootScripts()');
    await h.finishDeferredLoad();
    assert.strictEqual(h.d.doc.activeElement, h.d.editor, 'early Escape in bar returns focus to editor once loaded');
  }

  // 20g. Early status-overflow-menu open before deferred load triggers ensureDeferredBootScripts() and repositions on arrival
  {
    const h = createAppHarness({ deferred: true });
    h.statOverflowBtn.onclick({ stopPropagation() {} });
    assert.strictEqual(h.getLoadScriptCalls(), 1, 'early status-overflow-menu open triggers ensureDeferredBootScripts()');
    assert.strictEqual(h.statusOverflowMenu.classList.contains('hidden'), false, 'menu opens immediately');
    await h.finishDeferredLoad();
    assert.ok(h.getNotifyOpenCalls().includes('status-overflow-menu'), 'notifyOpen runs once deferred scripts arrive');
    assert.strictEqual(h.statusOverflowMenu.style.bottom, '42px', 'menu repositions using live bottom inset once loaded');
  }

  // 20h. Synchronous dev serving is strictly idempotent (no duplicate create/start/register calls)
  {
    const h = createAppHarness({ deferred: false });
    assert.strictEqual(h.getCreateCalls(), 1, 'ChromeOverlay.create called once at boot in dev mode');
    assert.strictEqual(h.getStartCalls(), 1, 'bottomLayout.start called once at boot in dev mode');
    assert.strictEqual(h.getRegisteredIds().length, 4, '4 overlays registered at boot in dev mode');
    h.exports.applyAppearance({ autoHide: true });
    const countBefore = h.win.ChromeOverlay.current.listenerCount();
    h.exports.onDeferredBootScriptsLoaded();
    h.exports.initChromeOverlay();
    h.exports.initBottomLayout();
    assert.strictEqual(h.getCreateCalls(), 1, 'idempotent: ChromeOverlay.create never called twice');
    assert.strictEqual(h.getStartCalls(), 1, 'idempotent: bottomLayout.start never called twice');
    assert.strictEqual(h.getRegisteredIds().length, 4, 'idempotent: bottomLayout.register never called twice');
    assert.strictEqual(h.win.ChromeOverlay.current.listenerCount(), countBefore, 'idempotent: no duplicate listeners');
  }

  console.log('PASS: app.js lazy ChromeOverlay & bottomLayout initialization (deferred boot, early Zen/F6/Escape/overflow, and dev idempotency).');

  // 21. ChromeOverlay.createTopLayout: measures visible voice bars, stacks recovery bar, watches ResizeObserver/resize, and resets cleanly when closed
  {
    const cssProps = {};
    const resizeListeners = [];
    const roInstances = [];

    function makeVoiceNode(id, height) {
      let h = height;
      let rectCalls = 0;
      const cl = createMockClassList(['hidden']);
      return {
        id,
        classList: cl,
        style: {},
        isConnected: true,
        setHeight(nextH) { h = nextH; },
        getRectCalls: () => rectCalls,
        getBoundingClientRect() {
          rectCalls++;
          if (cl.contains('hidden')) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
          return { left: 200, right: 640, top: 38, bottom: 38 + h, width: 440, height: h };
        }
      };
    }

    const banner = makeVoiceNode('voice-inline-banner', 39);
    const recovery = makeVoiceNode('voice-recovery-bar', 46);
    const fakeDoc = {
      documentElement: {
        style: {
          setProperty(k, v) { cssProps[k] = v; }
        }
      },
      getElementById(id) {
        if (id === 'voice-inline-banner') return banner;
        if (id === 'voice-recovery-bar') return recovery;
        return null;
      }
    };
    const fakeWin = {
      addEventListener(type, fn) { if (type === 'resize') resizeListeners.push(fn); },
      removeEventListener(type, fn) {
        if (type === 'resize') {
          const idx = resizeListeners.indexOf(fn);
          if (idx >= 0) resizeListeners.splice(idx, 1);
        }
      }
    };
    class FakeRO {
      constructor(cb) { this.cb = cb; this.observed = []; this.disconnected = false; roInstances.push(this); }
      observe(el) { this.observed.push(el); }
      disconnect() { this.disconnected = true; }
    }

    const tl = CO.createTopLayout({ doc: fakeDoc, win: fakeWin, ResizeObserver: FakeRO });

    // Hidden at startup: zero getBoundingClientRect calls, zero observers, zero resize listeners
    const r0 = tl.recalculate();
    assert.deepStrictEqual(r0, { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0, findBarHeight: 0 });
    assert.strictEqual(banner.getRectCalls(), 0, 'hidden voice banner must not trigger getBoundingClientRect');
    assert.strictEqual(recovery.getRectCalls(), 0, 'hidden voice recovery bar must not trigger getBoundingClientRect');
    assert.strictEqual(roInstances.length, 0, 'no ResizeObserver created while voice bars are hidden');
    assert.strictEqual(resizeListeners.length, 0, 'no window resize listener attached while voice bars are hidden');
    assert.strictEqual(cssProps['--ov-top-banner-h'], '0px');
    assert.strictEqual(cssProps['--ov-voice-banner-h'], '0px');
    assert.strictEqual(cssProps['--ov-find-bar-h'], '0px');

    // Show #voice-inline-banner alone
    banner.classList.remove('hidden');
    const r1 = tl.notifyOpen();
    assert.deepStrictEqual(r1, { bannerHeight: 39, recoveryHeight: 0, topBannerHeight: 39, findBarHeight: 0 });
    assert.strictEqual(cssProps['--ov-voice-banner-h'], '39px');
    assert.strictEqual(cssProps['--ov-top-banner-h'], '39px');
    assert.strictEqual(cssProps['--ov-find-bar-h'], '0px');
    assert.strictEqual(roInstances.length, 1);
    assert.deepStrictEqual(roInstances[0].observed, [banner]);
    assert.strictEqual(resizeListeners.length, 1);

    // Show #voice-recovery-bar simultaneously -> stacks below banner with OVERLAY_GAP (8px)
    recovery.classList.remove('hidden');
    const r2 = tl.notifyOpen();
    assert.deepStrictEqual(r2, { bannerHeight: 39, recoveryHeight: 46, topBannerHeight: 39 + CO.OVERLAY_GAP + 46, findBarHeight: 0 });
    assert.strictEqual(cssProps['--ov-voice-banner-h'], '39px');
    assert.strictEqual(cssProps['--ov-top-banner-h'], `${39 + CO.OVERLAY_GAP + 46}px`);
    assert.strictEqual(roInstances[0].disconnected, true, 'previous observer disconnected when target set changes');
    assert.deepStrictEqual(roInstances[1].observed, [banner, recovery]);

    // Simulate multi-line wrap of #voice-inline-banner at 640x480 via ResizeObserver
    banner.setHeight(78);
    roInstances[1].cb();
    assert.strictEqual(cssProps['--ov-voice-banner-h'], '78px');
    assert.strictEqual(cssProps['--ov-top-banner-h'], `${78 + CO.OVERLAY_GAP + 46}px`);

    // Simulate viewport resize changing #voice-recovery-bar height
    recovery.setHeight(72);
    resizeListeners[0]();
    assert.strictEqual(cssProps['--ov-top-banner-h'], `${78 + CO.OVERLAY_GAP + 72}px`);

    // Hide #voice-inline-banner while #voice-recovery-bar stays open
    banner.classList.add('hidden');
    const r3 = tl.notifyClose();
    assert.deepStrictEqual(r3, { bannerHeight: 0, recoveryHeight: 72, topBannerHeight: CO.OVERLAY_GAP + 72, findBarHeight: 0 });
    assert.strictEqual(cssProps['--ov-voice-banner-h'], '0px');
    assert.strictEqual(cssProps['--ov-top-banner-h'], `${CO.OVERLAY_GAP + 72}px`);
    assert.deepStrictEqual(roInstances[2].observed, [recovery]);

    // Hide #voice-recovery-bar -> resets CSS vars to 0px and detaches observer & resize listener
    recovery.classList.add('hidden');
    const r4 = tl.notifyClose();
    assert.deepStrictEqual(r4, { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0, findBarHeight: 0 });
    assert.strictEqual(cssProps['--ov-voice-banner-h'], '0px');
    assert.strictEqual(cssProps['--ov-top-banner-h'], '0px');
    assert.strictEqual(cssProps['--ov-find-bar-h'], '0px');
    assert.strictEqual(roInstances[2].disconnected, true, 'ResizeObserver disconnected when all voice bars close');
    assert.strictEqual(resizeListeners.length, 0, 'window resize listener removed when all voice bars close');

    console.log('PASS: ChromeOverlay.createTopLayout measures visible voice bars, stacks dynamically, and detaches watchers when closed.');
  }

  // Test: createTopLayout() measures #find-replace-bar clearance into --ov-find-bar-h (open, replace expand, wrap resize, voice banner combo, Zen mode, close)
  {
    const cssProps = {};
    const roInstances = [];
    const resizeListeners = [];
    const bodyClasses = createMockClassList([]);
    let computedInsetTop = '38px';
    let computedLiveTop = '0px';

    function makeNode(id, top, height) {
      let t = top;
      let h = height;
      let rectCalls = 0;
      const cl = createMockClassList(['hidden']);
      return {
        id,
        classList: cl,
        style: {},
        isConnected: true,
        setRect(nextTop, nextH) { t = nextTop; h = nextH; },
        getRectCalls: () => rectCalls,
        getBoundingClientRect() {
          rectCalls++;
          if (cl.contains('hidden')) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
          return { left: 200, right: 640, top: t, bottom: t + h, width: 440, height: h };
        }
      };
    }

    const banner = makeNode('voice-inline-banner', 38, 39);
    const findBar = makeNode('find-replace-bar', 78, 42);
    let findBarHydrated = false;

    const fakeDoc = {
      body: { classList: bodyClasses },
      documentElement: {
        style: {
          setProperty(k, v) { cssProps[k] = v; }
        }
      },
      getElementById(id) {
        if (id === 'voice-inline-banner') return banner;
        if (id === 'find-replace-bar') return findBarHydrated ? findBar : null;
        return null;
      }
    };
    const fakeWin = {
      getComputedStyle(el) {
        return {
          display: 'flex',
          visibility: 'visible',
          getPropertyValue(prop) {
            if (prop === '--ov-inset-top') return computedInsetTop;
            if (prop === '--ov-live-top') return computedLiveTop;
            return '';
          }
        };
      },
      addEventListener(type, fn) { if (type === 'resize') resizeListeners.push(fn); },
      removeEventListener(type, fn) {
        if (type === 'resize') {
          const idx = resizeListeners.indexOf(fn);
          if (idx >= 0) resizeListeners.splice(idx, 1);
        }
      }
    };
    class FakeRO {
      constructor(cb) { this.cb = cb; this.observed = []; this.disconnected = false; roInstances.push(this); }
      observe(el) { this.observed.push(el); }
      disconnect() { this.disconnected = true; }
    }

    const tl = CO.createTopLayout({ doc: fakeDoc, win: fakeWin, ResizeObserver: FakeRO });

    // Unhydrated #find-replace-bar at startup: zero rect calls, zero watchers, --ov-find-bar-h: 0px
    const r0 = tl.recalculate();
    assert.deepStrictEqual(r0, { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0, findBarHeight: 0 });
    assert.strictEqual(cssProps['--ov-find-bar-h'], '0px');
    assert.strictEqual(roInstances.length, 0);
    assert.strictEqual(resizeListeners.length, 0);

    // Hydrated but hidden: still zero rect calls and zero watchers
    findBarHydrated = true;
    tl.recalculate();
    assert.strictEqual(findBar.getRectCalls(), 0, 'hidden #find-replace-bar must not trigger getBoundingClientRect');
    assert.strictEqual(roInstances.length, 0);

    // Open #find-replace-bar (top=78, h=42, bottom=120; baseline=38 -> clearance=82)
    findBar.classList.remove('hidden');
    const r1 = tl.notifyOpen();
    assert.deepStrictEqual(r1, { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0, findBarHeight: 82 });
    assert.strictEqual(cssProps['--ov-find-bar-h'], '82px');
    assert.strictEqual(tl.getLastFindBarHeight(), 82);
    assert.strictEqual(roInstances.length, 1);
    assert.deepStrictEqual(roInstances[0].observed, [findBar]);
    assert.strictEqual(resizeListeners.length, 1);

    // Expand replace row (top=78, h=84, bottom=162 -> clearance=124)
    findBar.setRect(78, 84);
    const r2 = tl.notifyChange();
    assert.strictEqual(r2.findBarHeight, 124);
    assert.strictEqual(cssProps['--ov-find-bar-h'], '124px');

    // Narrow-viewport wrap triggers ResizeObserver (top=78, h=112, bottom=190 -> clearance=152)
    findBar.setRect(78, 112);
    roInstances[0].cb();
    assert.strictEqual(cssProps['--ov-find-bar-h'], '152px');
    assert.strictEqual(tl.getLastFindBarHeight(), 152);

    // Open #voice-inline-banner simultaneously (bannerH=39; findBar shifts to top=117, bottom=229; baseline=38+39=77 -> clearance=152)
    banner.classList.remove('hidden');
    findBar.setRect(117, 112);
    const r3 = tl.notifyOpen();
    assert.deepStrictEqual(r3, { bannerHeight: 39, recoveryHeight: 0, topBannerHeight: 39, findBarHeight: 152 });
    assert.strictEqual(cssProps['--ov-top-banner-h'], '39px');
    assert.strictEqual(cssProps['--ov-find-bar-h'], '152px');
    assert.deepStrictEqual(roInstances[1].observed, [banner, findBar]);

    // Zen mode with peeked top chrome (--ov-live-top=38px, banner hidden, findBar top=78, h=42, bottom=120 -> clearance=82)
    banner.classList.add('hidden');
    bodyClasses.add('zen-mode');
    computedInsetTop = '0px';
    computedLiveTop = '38px';
    findBar.setRect(78, 42);
    const r4 = tl.recalculate();
    assert.deepStrictEqual(r4, { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0, findBarHeight: 82 });
    assert.strictEqual(cssProps['--ov-find-bar-h'], '82px');

    // Close #find-replace-bar -> resets --ov-find-bar-h to 0px and detaches watchers
    findBar.classList.add('hidden');
    const r5 = tl.notifyClose();
    assert.deepStrictEqual(r5, { bannerHeight: 0, recoveryHeight: 0, topBannerHeight: 0, findBarHeight: 0 });
    assert.strictEqual(cssProps['--ov-find-bar-h'], '0px');
    assert.strictEqual(tl.getLastFindBarHeight(), 0);
    assert.strictEqual(roInstances[2].disconnected, true, 'ResizeObserver disconnected when #find-replace-bar closes');
    assert.strictEqual(resizeListeners.length, 0, 'window resize listener removed when #find-replace-bar closes');

    console.log('PASS: ChromeOverlay.createTopLayout measures #find-replace-bar clearance into --ov-find-bar-h and resets on close.');
  }

  console.log('\nAll chrome_overlay tests PASSED!');

  // 9. Palette dialogs (.quick-pick-modal inside #quick-pick-modal / #scraps-search-modal): top-toast clearance, resize wrap recalculation, and cleanup on toast dismiss
  {
    const statusBar = makeLayoutEl('status-bar', { left: 0, right: 1280, top: 696, bottom: 720, width: 1280, height: 24 }, false);
    const header = makeLayoutEl('header', { left: 0, right: 1280, top: 0, bottom: 38, width: 1280, height: 38 }, false);
    const toast = makeLayoutEl('floating-toast', { left: 480, right: 800, top: 12, bottom: 46, width: 320, height: 34 }, false);

    // #quick-pick-modal in Zen mode (natural top = 15px)
    const quickPickDialog = makeLayoutEl('quick-pick-dialog', { left: 360, right: 920, top: 15, bottom: 315, width: 560, height: 300 }, false);
    const quickPickModal = makeLayoutEl('quick-pick-modal', { left: 0, right: 1280, top: 0, bottom: 720, width: 1280, height: 720 }, true);
    quickPickModal.classList.add('modal-backdrop');
    quickPickModal.querySelector = (sel) => (sel === '.quick-pick-modal' ? quickPickDialog : null);

    // #scraps-search-modal in normal mode (natural top = 54px)
    const scrapsDialog = makeLayoutEl('scraps-search-dialog', { left: 40, right: 600, top: 54, bottom: 414, width: 560, height: 360 }, false);
    const scrapsModal = makeLayoutEl('scraps-search-modal', { left: 0, right: 640, top: 0, bottom: 480, width: 640, height: 480 }, true);
    scrapsModal.classList.add('modal-backdrop');
    scrapsModal.querySelector = (sel) => (sel === '.quick-pick-modal' ? scrapsDialog : null);

    const allDialogs = [quickPickModal, scrapsModal];
    const resizeListeners = [];
    const win = {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener(type, fn) { if (type === 'resize') resizeListeners.push(fn); },
      removeEventListener(type, fn) {
        if (type === 'resize') {
          const idx = resizeListeners.indexOf(fn);
          if (idx >= 0) resizeListeners.splice(idx, 1);
        }
      }
    };
    const doc = {
      body: { id: 'body' },
      documentElement: { style: { setProperty() {} } },
      getElementById(id) {
        return ({ 'status-bar': statusBar, header, 'floating-toast': toast })[id] || null;
      },
      querySelectorAll(sel) {
        if (sel.includes(':not(.hidden)')) return allDialogs.filter((d) => !d.classList.contains('hidden'));
        if (sel.includes('.modal-backdrop')) return allDialogs;
        return [];
      }
    };

    const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null, MutationObserver: null });
    bl.start();

    // Open #quick-pick-modal in Zen mode: neededTop = 12 + 34 + 8 = 54px > 15px
    quickPickModal.classList.remove('hidden');
    bl.recalculate();
    assert.strictEqual(toast.getAttribute('data-modal-anchor'), 'top', 'quick-pick-modal top-anchors toast');
    assert.strictEqual(quickPickModal.getAttribute('data-toast-clearance'), 'top', 'quick-pick-modal receives top toast clearance');
    assert.strictEqual(quickPickModal.style.getPropertyValue('--toast-top-clearance'), '54px', 'quick-pick-modal sets --toast-top-clearance to neededTop');
    assert.strictEqual(quickPickModal.style.paddingTop, '', 'quick-pick-modal does not mutate flex paddingTop');

    // Repeated recalculate after CSS shifts palette down to top=54 stays stable (no oscillation)
    quickPickDialog.setRect({ left: 360, right: 920, top: 54, bottom: 354, width: 560, height: 300 });
    bl.recalculate();
    assert.strictEqual(quickPickModal.getAttribute('data-toast-clearance'), 'top', 'palette clearance stays stable after shifting down');
    assert.strictEqual(quickPickModal.style.getPropertyValue('--toast-top-clearance'), '54px', '--toast-top-clearance stays stable without oscillation');

    // Resize to narrow 640x480 with a two-line wrapped toast (height=50 -> neededTop=70)
    win.innerWidth = 640;
    win.innerHeight = 480;
    toast.setRect({ left: 160, right: 480, top: 12, bottom: 62, width: 320, height: 50 });
    quickPickDialog.setRect({ left: 40, right: 600, top: 54, bottom: 354, width: 560, height: 300 });
    assert.strictEqual(resizeListeners.length, 1, 'start() registers window resize listener');
    resizeListeners[0]();
    assert.strictEqual(quickPickModal.getAttribute('data-toast-clearance'), 'top', 'resize keeps clearance active for wrapped toast');
    assert.strictEqual(quickPickModal.style.getPropertyValue('--toast-top-clearance'), '70px', 'resize updates --toast-top-clearance for wrapped two-line toast');

    // Toast hides -> clearance and custom property are cleaned up immediately
    toast.classList.add('hidden');
    bl.recalculate();
    assert.strictEqual(quickPickModal.getAttribute('data-toast-clearance'), null, 'hiding toast removes data-toast-clearance');
    assert.strictEqual(quickPickModal.style.getPropertyValue('--toast-top-clearance'), '', 'hiding toast removes --toast-top-clearance');

    // Switch to #scraps-search-modal at 640x480 normal mode (natural top = 54px)
    quickPickModal.classList.add('hidden');
    scrapsModal.classList.remove('hidden');
    toast.classList.remove('hidden');
    // Two-line wrapped toast (height=50 -> neededTop=70 > 54) triggers clearance
    bl.recalculate();
    assert.strictEqual(scrapsModal.getAttribute('data-toast-clearance'), 'top', 'scraps-search-modal receives clearance for wrapped toast at 640x480');
    assert.strictEqual(scrapsModal.style.getPropertyValue('--toast-top-clearance'), '70px', 'scraps-search-modal sets --toast-top-clearance to 70px');

    // Toast shrinks back to single line (height=34 -> neededTop=54 <= natural top 54) -> clearance removed
    toast.setRect({ left: 160, right: 480, top: 12, bottom: 46, width: 320, height: 34 });
    scrapsDialog.setRect({ left: 40, right: 600, top: 54, bottom: 414, width: 560, height: 360 });
    bl.recalculate();
    assert.strictEqual(scrapsModal.getAttribute('data-toast-clearance'), null, 'non-overlapping toast clears data-toast-clearance');
    assert.strictEqual(scrapsModal.style.getPropertyValue('--toast-top-clearance'), '', 'non-overlapping toast clears --toast-top-clearance');

    // Closing #scraps-search-modal while cleared also cleans up
    toast.setRect({ left: 160, right: 480, top: 12, bottom: 62, width: 320, height: 50 });
    bl.recalculate();
    assert.strictEqual(scrapsModal.getAttribute('data-toast-clearance'), 'top');
    scrapsModal.classList.add('hidden');
    bl.recalculate();
    assert.strictEqual(scrapsModal.getAttribute('data-toast-clearance'), null, 'closing scraps-search-modal clears data-toast-clearance');
    assert.strictEqual(scrapsModal.style.getPropertyValue('--toast-top-clearance'), '', 'closing scraps-search-modal clears --toast-top-clearance');

    bl.stop();
    console.log('PASS: bottomLayout offsets .quick-pick-modal dialogs below active top-anchored toasts, recalculates on resize, and cleans up on dismiss.');
  }

  // Unified default-on right-popover clamping, custom minHeight clearance, clampTopPopoverMaxHeight, and close cleanup
  {
    // A. #encoding-popover at 1024x220 stays below #header (0px overlap) and clears maxHeight on hide
    {
      const statusBar = makeLayoutEl('status-bar', { left: 0, right: 1024, top: 196, bottom: 220, width: 1024, height: 24 }, false);
      const header = makeLayoutEl('header', { left: 0, right: 1024, top: 0, bottom: 38, width: 1024, height: 38 }, false);
      const encodingPop = makeLayoutEl('encoding-popover', { left: 850, right: 1006, top: 20, bottom: 190, width: 156, height: 170 }, false);
      const customPop = makeLayoutEl('custom-right-pop', { left: 800, right: 1000, top: 10, bottom: 190, width: 200, height: 180 }, true);
      const optOutPop = makeLayoutEl('optout-right-pop', { left: 800, right: 1000, top: 10, bottom: 190, width: 200, height: 180 }, true);
      const els = { 'status-bar': statusBar, header, 'encoding-popover': encodingPop, 'custom-right-pop': customPop, 'optout-right-pop': optOutPop };
      const doc = { documentElement: { style: { setProperty() {} } }, getElementById(id) { return els[id] || null; } };
      const win = { innerWidth: 1024, innerHeight: 220 };
      const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

      bl.register('encoding-popover', { priority: 20, group: 'right-popover', minHeight: 72, getEl: () => encodingPop, isOpen: () => !encodingPop.classList.contains('hidden'), baseBottom: (lb) => lb + 6 });
      bl.register('custom-right-pop', { priority: 20, group: 'right-popover', minHeight: 72, getEl: () => customPop, isOpen: () => !customPop.classList.contains('hidden') });
      bl.register('optout-right-pop', { priority: 20, group: 'right-popover', clampHeight: false, getEl: () => optOutPop, isOpen: () => !optOutPop.classList.contains('hidden') });

      bl.recalculate();
      // vh=220, baseBottom=30, topSafe=38+8=46 -> maxHeight = 220 - 30 - 46 = 144px
      assert.strictEqual(encodingPop.style.maxHeight, '144px', 'encoding-popover clamps to 144px at 1024x220');
      assert.ok(220 - 30 - 144 >= 38, 'encoding-popover top clears #header at 1024x220');

      // Hiding encoding-popover clears inline maxHeight
      encodingPop.classList.add('hidden');
      bl.recalculate();
      assert.strictEqual(encodingPop.style.maxHeight, '', 'hiding encoding-popover clears inline maxHeight');

      // Dynamically registered right-popover clamps by default without allowlist edits
      customPop.classList.remove('hidden');
      bl.recalculate();
      assert.strictEqual(customPop.style.maxHeight, '144px', 'newly registered right-popover clamps by default');
      customPop.classList.add('hidden');
      bl.recalculate();
      assert.strictEqual(customPop.style.maxHeight, '', 'hiding custom right-popover clears inline maxHeight');

      // clampHeight: false opts out of clamping
      optOutPop.classList.remove('hidden');
      bl.recalculate();
      assert.strictEqual(optOutPop.style.maxHeight || '', '', 'clampHeight: false skips maxHeight clamping');
    }

    // B. #status-overflow-menu with minHeight: 72 above #inline-prompt-bar at 640x300 and 500x280
    for (const vp of [{ w: 640, h: 300, barH: 86 }, { w: 500, h: 280, barH: 96 }]) {
      const statusBar = makeLayoutEl('status-bar', { left: 0, right: vp.w, top: vp.h - 24, bottom: vp.h, width: vp.w, height: 24 }, false);
      const header = makeLayoutEl('header', { left: 0, right: vp.w, top: 0, bottom: 38, width: vp.w, height: 38 }, false);
      const barTop = vp.h - 40 - vp.barH;
      const inlineBar = makeLayoutEl('inline-prompt-bar', { left: 16, right: vp.w - 16, top: barTop, bottom: vp.h - 40, width: vp.w - 32, height: vp.barH }, false, ['panel-dock-bottom']);
      const overflowPop = makeLayoutEl('status-overflow-menu', { left: vp.w - 236, right: vp.w - 8, top: vp.h - 30 - 200, bottom: vp.h - 30, width: 228, height: 200 }, false);
      const els = { 'status-bar': statusBar, header, 'inline-prompt-bar': inlineBar, 'status-overflow-menu': overflowPop };
      const doc = { documentElement: { style: { setProperty() {} } }, getElementById(id) { return els[id] || null; } };
      const win = { innerWidth: vp.w, innerHeight: vp.h };
      const bl = CO.createBottomLayout({ doc, win, ResizeObserver: null });

      bl.register('status-overflow-menu', { priority: 20, group: 'right-popover', minHeight: 72, getEl: () => overflowPop, isOpen: () => !overflowPop.classList.contains('hidden'), baseBottom: (lb) => lb + 6 });
      bl.recalculate();

      const expectedBottom = (vp.h - barTop) + 8;
      const expectedMaxH = Math.max(72, Math.floor(vp.h - expectedBottom - 46));
      assert.strictEqual(overflowPop.style.bottom, expectedBottom + 'px', `${vp.w}x${vp.h}: status-overflow-menu lifts above #inline-prompt-bar with 0px overlap`);
      assert.strictEqual(overflowPop.style.maxHeight, expectedMaxH + 'px', `${vp.w}x${vp.h}: status-overflow-menu clamps maxHeight below #header`);
      assert.ok(barTop - (vp.h - expectedBottom) >= 8, `${vp.w}x${vp.h}: status-overflow-menu clears #inline-prompt-bar`);
      assert.ok(vp.h - expectedBottom - expectedMaxH >= 46, `${vp.w}x${vp.h}: status-overflow-menu top clears #header`);

      overflowPop.classList.add('hidden');
      bl.recalculate();
      assert.strictEqual(overflowPop.style.maxHeight, '', `${vp.w}x${vp.h}: hiding status-overflow-menu clears inline maxHeight`);
    }

    // C. ChromeOverlay.clampTopPopoverMaxHeight on short (800x280, 1024x240) and wrapped status-bar (320x256) viewports
    for (const tc of [
      { label: '800x280', vh: 280, barH: 24, topPx: 44, expected: 204 },
      { label: '1024x240', vh: 240, barH: 24, topPx: 44, expected: 164 },
      { label: '320x256 wrapped status-bar', vh: 256, barH: 48, topPx: 44, expected: 156 }
    ]) {
      const statusBar = makeLayoutEl('status-bar', { left: 0, right: 320, top: tc.vh - tc.barH, bottom: tc.vh, width: 320, height: tc.barH }, false);
      const helpMenu = makeLayoutEl('help-menu', { left: 48, right: 312, top: tc.topPx, bottom: tc.topPx + 220, width: 264, height: 220 }, false);
      const doc = { getElementById(id) { return id === 'status-bar' ? statusBar : null; } };
      const win = { innerWidth: 320, innerHeight: tc.vh };
      const clamped = CO.clampTopPopoverMaxHeight(helpMenu, tc.topPx, { doc, win });
      assert.strictEqual(clamped, tc.expected, `${tc.label}: clampTopPopoverMaxHeight returns ${tc.expected}px`);
      assert.strictEqual(helpMenu.style.maxHeight, tc.expected + 'px', `${tc.label}: sets inline maxHeight`);
      assert.ok(tc.topPx + clamped <= tc.vh - tc.barH - 8, `${tc.label}: bottom clears #status-bar by >= 8px`);
    }

    console.log('PASS: unified popover clamping covers default-on right-popovers, compact minHeight clearance, clampTopPopoverMaxHeight, and close cleanup.');
  }

  console.log('\nAll chrome_overlay tests PASSED!');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
